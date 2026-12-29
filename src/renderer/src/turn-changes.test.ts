import { describe, expect, it } from 'vitest'
import { samePath, turnChanges } from './turn-changes'
import type { ChatItem } from './chat-types'

let seq = 0
const tool = (filePath: string, hunks: Array<[string, string]>, extra: Partial<ChatItem> = {}): ChatItem =>
  ({
    id: (seq += 1),
    kind: 'tool',
    toolUseId: `tu-${seq}`,
    label: 'Edit',
    tool: 'Edit',
    done: true,
    change: { filePath, hunks: hunks.map(([oldText, newText]) => ({ oldText, newText })) },
    ...extra
  }) as ChatItem
const ckpt = (fileCount: number, files?: string[]): ChatItem =>
  ({ id: (seq += 1), kind: 'checkpoint', uuid: `u-${seq}`, fileCount, ...(files ? { files } : {}) }) as ChatItem

describe('samePath', () => {
  it('绝对路径和相对路径指的是同一个文件', () => {
    expect(samePath('/home/me/p/src/a.ts', 'src/a.ts')).toBe(true)
    expect(samePath('src/a.ts', '/home/me/p/src/a.ts')).toBe(true)
    expect(samePath('/p/a.ts', '/p/a.ts')).toBe(true)
  })
  it('★ 后缀必须落在 / 边界上 —— 否则 foo.ts 会认领 bar-foo.ts', () => {
    // 不加这条边界判断,一轮里同时改了这两个文件时,清单会把它们并成一行。
    expect(samePath('/p/src/bar-foo.ts', 'foo.ts')).toBe(false)
    expect(samePath('/p/src/afoo.ts', '/p/src/foo.ts')).toBe(false)
  })
  it('空串不认领任何东西', () => {
    expect(samePath('/p/a.ts', '')).toBe(false)
  })
})

describe('turnChanges', () => {
  it('一张 Edit 卡:老文本的行数算移除,新文本的行数算新增', () => {
    const r = turnChanges([tool('/p/a.ts', [['一\n二\n三', '甲\n乙']])])
    expect(r.files).toEqual([{ path: '/p/a.ts', insertions: 2, deletions: 3, created: false, carded: true }])
    expect(r).toMatchObject({ insertions: 2, deletions: 3, total: 1 })
  })

  it('末尾那个换行不该多算出一行', () => {
    expect(turnChanges([tool('/p/a.ts', [['', '一\n二\n']])]).insertions).toBe(2)
  })

  it('Write 出来的新文件:0 移除,created', () => {
    const w = tool('/p/new.ts', [['', 'x\ny']], { tool: 'Write', label: 'Write' })
    ;(w as { change: { created?: boolean } }).change.created = true
    const r = turnChanges([w])
    expect(r.files[0]).toMatchObject({ created: true, insertions: 2, deletions: 0 })
  })

  it('同一个文件被改了三次 —— 并成一行,行数相加', () => {
    const r = turnChanges([
      tool('/p/a.ts', [['一', '甲']]),
      tool('/p/b.ts', [['x', 'y']]),
      tool('/p/a.ts', [['二\n三', '乙']])
    ])
    expect(r.files.map((f) => f.path)).toEqual(['/p/a.ts', '/p/b.ts'])
    expect(r.files[0]).toMatchObject({ insertions: 2, deletions: 3 })
    expect(r.total).toBe(2)
  })

  it('★ 失败的 Edit 不算 —— 那个文件根本没被改过', () => {
    const bad = tool('/p/never.ts', [['找不到的那段', '新的']], { isError: true })
    expect(turnChanges([bad, tool('/p/a.ts', [['一', '甲']])]).files.map((f) => f.path)).toEqual(['/p/a.ts'])
  })

  it('★ 检查点补上只有它知道的文件(Bash 改的),那几行不带行数', () => {
    const r = turnChanges([tool('/p/a.ts', [['一', '甲']]), ckpt(2, ['/p/a.ts', '/p/gen.json'])])
    expect(r.files).toEqual([
      { path: '/p/a.ts', insertions: 1, deletions: 1, created: false, carded: true },
      { path: '/p/gen.json', insertions: 0, deletions: 0, created: false, carded: false }
    ])
    // 行数只来自有卡的那个 —— 没卡就没有 old→new 文本可数。
    expect(r).toMatchObject({ insertions: 1, deletions: 1, total: 2 })
  })

  it('★ 检查点报的是绝对路径、卡上是相对路径 —— 不能列成两行', () => {
    const r = turnChanges([tool('src/a.ts', [['一', '甲']]), ckpt(1, ['/home/me/p/src/a.ts'])])
    expect(r.files).toHaveLength(1)
    expect(r.files[0]).toMatchObject({ path: 'src/a.ts', carded: true })
    expect(r.total).toBe(1)
  })

  it('★ 老会话的检查点没有 files:名单不全,条数以它自报的为准', () => {
    // 这正是 2026-08-18 之前存下来的形状。列得出来的只有卡上那一个,但这一轮实际碰了 5 个。
    const r = turnChanges([tool('/p/a.ts', [['一', '甲']]), ckpt(5)])
    expect(r.files).toHaveLength(1)
    expect(r.total).toBe(5)
  })

  it('名单被截断过(files 比 fileCount 短)也按自报的数', () => {
    expect(turnChanges([ckpt(300, ['/p/a.ts', '/p/b.ts'])]).total).toBe(300)
  })

  it('★ 一段里两条检查点碰了同一个文件 —— 名单全时按并集,不是把 fileCount 相加', () => {
    // 自动压缩会把一轮从中间切开,两半各落一次盘。相加的话这里会报 3。
    const r = turnChanges([ckpt(2, ['/p/a.ts', '/p/b.ts']), ckpt(1, ['/p/a.ts'])])
    expect(r.files.map((f) => f.path)).toEqual(['/p/a.ts', '/p/b.ts'])
    expect(r.total).toBe(2)
  })

  it('还没落盘(会话在跑)时只能按卡数', () => {
    expect(turnChanges([tool('/p/a.ts', [['一', '甲']])]).total).toBe(1)
  })

  it('什么都没改的一轮:空清单,不是崩', () => {
    const r = turnChanges([{ id: 1, kind: 'assistant', text: '看了一遍,不用改。' }])
    expect(r).toEqual({ files: [], insertions: 0, deletions: 0, total: 0 })
  })

  it('顺序 = 第一次出现的顺序,不按行数排', () => {
    // 人翻这份清单是为了对上刚才看过的那几张卡,重排就对不上了。
    const r = turnChanges([
      tool('/p/small.ts', [['一', '甲']]),
      tool('/p/big.ts', [['1\n2\n3\n4\n5', 'a\nb\nc\nd\ne\nf']])
    ])
    expect(r.files.map((f) => f.path)).toEqual(['/p/small.ts', '/p/big.ts'])
  })
})
