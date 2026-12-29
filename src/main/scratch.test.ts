// 草稿纸的闸。
//
// 重点在**那几条容易被"顺手改反"的语义**上:
//   · recovery 是崩溃保险不是文档 —— 正常退出要清掉、读过一次就不再报
//   · 草稿清空时 recovery 也要清 —— 否则下次启动会把用户刚删掉的东西端回来
//   · 存成 junk 之后草稿要清空 —— 「这张纸我要留着」的意思就是它不再是草稿了
//
// `app.getPath` 与文件系统都打了桩:这块逻辑不该为了跑一条断言就去起 Electron。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const files = new Map<string, string>()
const dirs = new Set<string>()

vi.mock('electron', () => ({
  app: { getPath: () => '/ud' }
}))

vi.mock('node:os', () => ({ homedir: () => '/home/u' }))

vi.mock('node:fs', () => ({
  existsSync: (p: string) => files.has(p),
  readFileSync: (p: string) => {
    if (!files.has(p)) throw new Error('ENOENT')
    return files.get(p)
  },
  rmSync: (p: string) => {
    files.delete(p)
  },
  mkdirSync: (p: string) => {
    dirs.add(p)
  }
}))

/** 写盘失败的开关 —— `writeFileAtomic` 的失败是**返回 false**,不是抛。 */
let writeFails = false
vi.mock('./store-file', () => ({
  writeFileAtomic: (p: string, data: string) => {
    if (writeFails) return false
    files.set(p, data)
    return true
  }
}))

const REC = '/ud/scratch-recovery.txt'

// 每个用例都要一份干净的模块状态(正文是模块级变量)。
async function load() {
  vi.resetModules()
  return await import('./scratch')
}

beforeEach(() => {
  files.clear()
  dirs.clear()
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('崩溃恢复', () => {
  it('★ 上次没退干净:内容捡回来,而且**只报一次**', async () => {
    files.set(REC, '没写完的一段')
    const s = await load()
    s.initScratch()

    const first = s.getScratch()
    expect(first.text).toBe('没写完的一段')
    expect(first.recovered, '第一次该说这是恢复来的').toBe(true)

    const second = s.getScratch()
    expect(second.text).toBe('没写完的一段')
    expect(second.recovered, '第二次不该再报 —— 提示语不能每次打开都跳').toBe(false)
  })

  it('★ 捡完就把 recovery 文件删掉(否则下次启动会再恢复一遍)', async () => {
    files.set(REC, '内容')
    const s = await load()
    s.initScratch()
    expect(files.has(REC)).toBe(false)
  })

  it('没有 recovery 文件 = 上次正常退出,不是错误', async () => {
    const s = await load()
    expect(() => s.initScratch()).not.toThrow()
    expect(s.getScratch()).toEqual({ text: '', recovered: false })
  })

  it('recovery 里只有空白 → 当作没有', async () => {
    files.set(REC, '   \n  ')
    const s = await load()
    s.initScratch()
    expect(s.getScratch()).toEqual({ text: '', recovered: false })
  })
})

describe('落盘时机', () => {
  it('★ 去抖:改完不立刻写,过了窗口才写', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('一句话')
    expect(files.has(REC), '刚改完不该已经落盘').toBe(false)
    vi.advanceTimersByTime(5000)
    expect(files.get(REC)).toBe('一句话')
  })

  it('★ 存的是**纯文本**,不是 JSON —— 崩溃后人要能直接读', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('第一行\n第二行')
    vi.advanceTimersByTime(5000)
    expect(files.get(REC)).toBe('第一行\n第二行')
    expect(files.get(REC)?.startsWith('"'), 'JSON 化了就说明用错了写手').toBe(false)
  })

  it('★★ 草稿被清空时 recovery 也要清 —— 否则下次启动会把删掉的东西端回来', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('先写点')
    vi.advanceTimersByTime(5000)
    expect(files.has(REC)).toBe(true)
    s.setScratch('')
    expect(files.has(REC), '清空之后 recovery 该立刻没了').toBe(false)
  })

  it('★★ 正常退出是**删**recovery,不是再写一次', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('内容')
    vi.advanceTimersByTime(5000)
    expect(files.has(REC)).toBe(true)
    s.onQuitScratch()
    expect(files.has(REC), '正常退出不该留痕 —— 留了下次启动会误报"上次没退干净"').toBe(false)
  })

  it('退出时把待写的定时器也掐掉', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('内容')
    s.onQuitScratch()
    vi.advanceTimersByTime(10000)
    expect(files.has(REC), '退出后那个定时器不该再把内容写回去').toBe(false)
  })
})

describe('存成 junk 文件(open-junk-file)', () => {
  const NOW = new Date('2026-08-14T09:05:07').getTime()

  it('★ 落在用户找得到的地方,名字带到秒', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('一段笔记')
    const r = s.saveScratchAsJunk(NOW)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.path).toBe('/home/u/Documents/selena-junk/20260814-090507.md')
    expect(files.get(r.path)).toBe('一段笔记')
  })

  it('★★ 同一秒里存两次:后一份另起名字,不盖掉前一份', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('第一份')
    s.saveScratchAsJunk(NOW)
    s.setScratch('第二份')
    const second = s.saveScratchAsJunk(NOW)
    s.setScratch('第三份')
    const third = s.saveScratchAsJunk(NOW)
    const at = (tail: string): string | undefined => files.get(`/home/u/Documents/selena-junk/20260814-090507${tail}.md`)
    expect([at(''), at('-2'), at('-3')]).toEqual(['第一份', '第二份', '第三份'])
    expect(second.ok && second.path, '回执里说的是真的那个名字').toMatch(/-2\.md$/)
    expect(third.ok && third.path).toMatch(/-3\.md$/)
  })

  it('★ 存完草稿纸清空 —— 「我要留着」的意思就是它不再是草稿', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('一段笔记')
    s.saveScratchAsJunk(NOW)
    expect(s.getScratch().text).toBe('')
  })

  it('★ 存完 recovery 也清掉', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('一段笔记')
    vi.advanceTimersByTime(5000)
    s.saveScratchAsJunk(NOW)
    expect(files.has(REC)).toBe(false)
  })

  it('★ 空草稿明确拒绝,而不是写一个空文件', async () => {
    const s = await load()
    s.initScratch()
    const r = s.saveScratchAsJunk(NOW)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain('空')
  })

  it('★★ 写失败要说清楚,而且**草稿不能被清掉** —— "存了但其实没存"是最坏的失效', async () => {
    const s = await load()
    s.initScratch()
    s.setScratch('一段笔记')
    writeFails = true
    try {
      const r = s.saveScratchAsJunk(NOW)
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error).toContain('写不进')
      expect(s.getScratch().text, '存失败时草稿绝不能被清掉').toBe('一段笔记')
    } finally {
      writeFails = false
    }
  })
})
