// 一次性迁移脚本:selena-state.json 内联的 tabs[].log → tab-cold/。
//
// 要钉的不变式只有一条:**脚本抛出的任何时刻,selena-state.json 都是原样的旧文件**;再跑一遍就能
// 迁完,一条日志不丢。崩溃用 onStep 回调里抛错来造 —— 每一步之后都可以"断电"。
// 应用那一侧能不能读回脚本写的文件,在 src/main/tab-cold.test.ts。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BACKUP_SUFFIX,
  COLD_DIR,
  COLD_VERSION,
  SPLIT_STORE_VERSION,
  STATE_FILE,
  coldFileName,
  migrateUserData,
  selenaRunningIn
} from './migrate-state-split.mjs'

let dir = ''
const statePath = () => join(dir, STATE_FILE)
const backupPath = () => statePath() + BACKUP_SUFFIX
const coldDir = () => join(dir, COLD_DIR)
const readCold = (id) => JSON.parse(readFileSync(join(coldDir(), coldFileName(id)), 'utf8'))
const allFiles = (d = dir) =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? allFiles(join(d, e.name)).map((f) => `${e.name}/${f}`) : [e.name]))

/** 一份像样的旧格式 state:几个怪 id、一个空日志、一个没有 log 的、顶层别的字段。 */
const OLD = {
  version: 1,
  activeTabId: '中文标签',
  keybindings: { 'toggle-preview': 'cmd+shift+p' },
  recentFiles: ['/a/b.md'],
  tabs: [
    { id: 'tab-1', title: '第一段', projectId: 'p1', sessionId: 's1', log: [{ id: 1, kind: 'user', text: '你好' }, { id: 2, kind: 'assistant', text: '在' }] },
    { id: '../../etc/passwd', title: '怪 id', log: [{ id: 1, kind: 'user', text: '越界?' }] },
    { id: '中文标签', title: null, log: [{ id: 1, kind: 'tool', toolUseId: 'u', tool: 'Bash', label: 'run', done: false }] },
    { id: 'tab-empty', title: '空的', log: [] },
    { id: 'tab-nolog', title: '本来就没有 log' }
  ]
}
const seed = (obj = OLD, pretty = true) => {
  const text = JSON.stringify(obj, null, pretty ? 2 : 0)
  writeFileSync(statePath(), text)
  return text
}
const opts = { checkRunning: false }

/** 迁完之后的终态:每个带 log 的 tab 一个冷文件、内容一字不差;state 去掉 log、其余原样。 */
function expectMigrated(orig = OLD) {
  const st = JSON.parse(readFileSync(statePath(), 'utf8'))
  expect(st.version).toBe(SPLIT_STORE_VERSION)
  expect(st.tabs.some((t) => 'log' in t)).toBe(false)
  const { version: _v1, tabs: t1, ...rest1 } = st
  const { version: _v2, tabs: t2, ...rest2 } = orig
  expect(rest1).toEqual(rest2)
  expect(t1).toEqual(t2.map(({ log: _l, ...meta }) => meta))
  for (const t of orig.tabs) {
    if (!Array.isArray(t.log)) {
      expect(existsSync(join(coldDir(), coldFileName(t.id)))).toBe(false)
      continue
    }
    expect(readCold(t.id)).toEqual({ v: COLD_VERSION, tabId: t.id, log: t.log })
  }
  expect(allFiles().filter((f) => f.includes('.tmp'))).toEqual([])
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'selena-migrate-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('正常迁移', () => {
  it('★ 日志进 tab-cold/、state 去掉 log 只剩元数据、顶层别的字段原样;备份是原文件逐字节', () => {
    const orig = seed()
    const r = migrateUserData(dir, opts)
    expect(r).toMatchObject({ status: 'migrated', tabs: 4 })
    expect(r.bytes).toBeGreaterThan(0)
    expectMigrated()
    expect(readFileSync(backupPath(), 'utf8')).toBe(orig)
  })

  it('怪 id 的文件也在 tab-cold/ 里:userData 下只有 state、备份、tab-cold/', () => {
    seed()
    migrateUserData(dir, opts)
    expect(readdirSync(dir).sort()).toEqual([COLD_DIR, STATE_FILE, STATE_FILE + BACKUP_SUFFIX].sort())
    expect(readdirSync(coldDir()).sort()).toEqual(['tab-1', '../../etc/passwd', '中文标签', 'tab-empty'].map(coldFileName).sort())
  })

  it('迁完的 state 是紧凑 JSON(和应用自己写的一样)', () => {
    seed()
    migrateUserData(dir, opts)
    expect(readFileSync(statePath(), 'utf8')).not.toMatch(/\n/)
  })

  it('没工具卡封口、没字段清洗 —— 日志原样搬(done:false 留给应用读盘时封)', () => {
    seed()
    migrateUserData(dir, opts)
    expect(readCold('中文标签').log[0]).toMatchObject({ done: false })
  })

  it('id 不是非空字符串的 tab:不写冷文件(应用读不回来),但它的 log 键照样从 state 里去掉', () => {
    const orig = { tabs: [{ log: [1] }, { id: '', log: [2] }, { id: 5, log: [3] }, { id: 'ok', log: [4] }] }
    seed(orig)
    expect(migrateUserData(dir, opts)).toMatchObject({ status: 'migrated', tabs: 1 })
    expect(readdirSync(coldDir())).toEqual([coldFileName('ok')])
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).tabs.some((t) => 'log' in t)).toBe(false)
  })

  it('backup:false 不留备份(e2e harness 用)', () => {
    seed()
    migrateUserData(dir, { ...opts, backup: false })
    expect(existsSync(backupPath())).toBe(false)
    expectMigrated()
  })
})

describe('幂等 / 无事可做', () => {
  it('★ 迁完再跑:already,state 和备份一个字节都不动', () => {
    seed()
    migrateUserData(dir, opts)
    const st = readFileSync(statePath(), 'utf8')
    const bk = readFileSync(backupPath(), 'utf8')
    expect(migrateUserData(dir, opts).status).toBe('already')
    expect(readFileSync(statePath(), 'utf8')).toBe(st)
    expect(readFileSync(backupPath(), 'utf8')).toBe(bk)
  })

  it('没有 selena-state.json:absent,什么都不建', () => {
    expect(migrateUserData(dir, opts).status).toBe('absent')
    expect(readdirSync(dir)).toEqual([])
  })

  it('没有任何 tab 带 log:already,不建 tab-cold/、不留备份', () => {
    seed({ tabs: [{ id: 'a' }], keybindings: {} })
    expect(migrateUserData(dir, opts).status).toBe('already')
    expect(readdirSync(dir)).toEqual([STATE_FILE])
  })

  it('★ 已有的备份不覆盖(留最早那份):第二次迁移旧版又写回来的内联 log 时也一样', () => {
    const first = seed()
    migrateUserData(dir, opts)
    // 迁完之后又被旧版 Selena 开了一次、写回了内联 log 的 state
    seed({ ...OLD, tabs: [{ id: 'tab-1', log: [{ id: 9, kind: 'user', text: '旧版又写的' }] }] })
    expect(migrateUserData(dir, opts).status).toBe('migrated')
    expect(readFileSync(backupPath(), 'utf8')).toBe(first)
    expect(readCold('tab-1').log).toEqual([{ id: 9, kind: 'user', text: '旧版又写的' }])
  })
})

describe('★ 中途崩溃:state 原样,再跑一遍迁完、一条不丢', () => {
  // 每一个可能断电的位置。'cold' 带 n:写完第 n 个冷文件之后。
  const POINTS = [
    { at: 'backup' },
    { at: 'cold', n: 1 },
    { at: 'cold', n: 3 },
    { at: 'cold', n: 4 },
    { at: 'verified' }
  ]
  for (const p of POINTS) {
    it(`崩在 ${p.at}${p.n ? ` #${p.n}` : ''} 之后`, () => {
      const orig = seed()
      let coldSeen = 0
      const onStep = (name) => {
        if (name === 'cold') coldSeen++
        if (name === p.at && (p.n === undefined || coldSeen === p.n)) throw new Error('断电')
      }
      expect(() => migrateUserData(dir, { ...opts, onStep })).toThrow('断电')
      // 不变式:提交点之前崩,state 一个字节都没变
      expect(readFileSync(statePath(), 'utf8')).toBe(orig)
      // 再跑一遍:迁完,终态和一次跑完的一样
      expect(migrateUserData(dir, opts).status).toBe('migrated')
      expectMigrated()
      expect(readFileSync(backupPath(), 'utf8')).toBe(orig)
    })
  }

  it('崩在提交之后(committed):已经是新格式,再跑是 already', () => {
    seed()
    expect(() =>
      migrateUserData(dir, {
        ...opts,
        onStep: (n) => {
          if (n === 'committed') throw new Error('断电')
        }
      })
    ).toThrow('断电')
    expectMigrated()
    expect(migrateUserData(dir, opts).status).toBe('already')
  })

  it('★ 冷文件写下去的字节不对(读回核对失败):抛,state 不动', () => {
    const orig = seed()
    const onStep = (name, info) => {
      if (name === 'cold' && info.tabId === '中文标签') {
        writeFileSync(join(coldDir(), coldFileName('中文标签')), JSON.stringify({ v: 1, tabId: '中文标签', log: [] }))
      }
    }
    expect(() => migrateUserData(dir, { ...opts, onStep })).toThrow(/读回核对失败/)
    expect(readFileSync(statePath(), 'utf8')).toBe(orig)
    migrateUserData(dir, opts)
    expectMigrated()
  })

  it('上一趟写到一半留下的中转文件(任何 pid 的)会被清掉 —— 应用的 GC 只认 *.json,不会替它清', () => {
    seed()
    mkdirSync(coldDir(), { recursive: true })
    const stale = [join(coldDir(), `${coldFileName('tab-1')}.migrate-99999.tmp`), `${statePath()}.migrate-99999.tmp`]
    for (const f of stale) writeFileSync(f, '{"半截')
    migrateUserData(dir, opts)
    for (const f of stale) expect(existsSync(f)).toBe(false)
    expectMigrated()
  })
})

describe('拒绝的情况:抛错,什么都不动', () => {
  it('state 是坏 JSON:抛 SyntaxError,不留备份、不建 tab-cold/', () => {
    writeFileSync(statePath(), '{"tabs":[{"id":"a","log":[{')
    expect(() => migrateUserData(dir, opts)).toThrow(SyntaxError)
    expect(readdirSync(dir)).toEqual([STATE_FILE])
  })

  it('★ 这个 userData 有个 Selena 正开着(SingletonLock 指向活着的 pid):拒绝', () => {
    const orig = seed()
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, 'SingletonLock'))
    expect(selenaRunningIn(dir)).toBe(true)
    expect(() => migrateUserData(dir)).toThrow(/正在运行/)
    expect(readFileSync(statePath(), 'utf8')).toBe(orig)
    expect(existsSync(coldDir())).toBe(false)
    expect(existsSync(backupPath())).toBe(false)
  })

  it('SingletonLock 指向已经退出的进程(上次崩了留下的):不挡', () => {
    seed()
    const dead = spawnSync(process.execPath, ['-e', '0']).pid
    symlinkSync(`${hostname()}-${dead}`, join(dir, 'SingletonLock'))
    expect(selenaRunningIn(dir)).toBe(false)
    expect(migrateUserData(dir).status).toBe('migrated')
  })

  it('没有 SingletonLock / 格式认不出:判作没在跑', () => {
    expect(selenaRunningIn(dir)).toBe(false)
    symlinkSync('没有pid', join(dir, 'SingletonLock'))
    expect(selenaRunningIn(dir)).toBe(false)
  })
})
