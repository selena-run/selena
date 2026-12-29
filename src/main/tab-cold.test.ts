// 每个 tab 的聊天记录(tab-cold/)—— 文件名、读回核对、GC、tabId 复用。
//
// 真读真写一个临时 userData(不桩 fs):这一层要守的恰恰是"盘上那份长什么样",桩掉 fs 的话
// 文件名逃出目录、删掉的文件被定时器写回来这两件事都测不出来。
//
// 迁移脚本那一侧(scripts/migrate-state-split.mjs)的崩溃/幂等在它自己的测试里;这里只钉
// **两边必须一致**的那部分:同一批怪 id 算出同一个文件名,脚本写下的文件应用读得回来。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

const { COLD_DIR, COLD_VERSION, coldFileName, coldLog, loadAllColdLogs, putColdLogs, gcColdLogs, __resetTabColdForTest } =
  await import('./tab-cold')
const { flushAllStores, resetStoreRegistry, setStoreErrorReporter } = await import('./store-file')
// @ts-expect-error -- 没有 .d.ts 的一次性脚本。刻意 import:文件名规则 / 写出的文件两边必须一致。
const script = await import('../../scripts/migrate-state-split.mjs')

const coldDir = (): string => join(userData, COLD_DIR)
const fileOf = (id: string): string => join(coldDir(), coldFileName(id))
const readFile = (id: string): { v: number; tabId: string; log: unknown[] } => JSON.parse(readFileSync(fileOf(id), 'utf8'))
const live = (...ids: string[]): Set<string> => new Set(ids)
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 文件名能出事的那几类:路径分隔、`..`、非 ASCII、超长、替换后撞前缀、空串。 */
const ODD_IDS = [
  'tab-1',
  'tab-r-abc123',
  '../../etc/passwd',
  '..',
  '/abs/path',
  'a/b\\c',
  'a_b', // 和下面那个替换后都是 a_b
  'a/b',
  '中文标签',
  '😀',
  'x'.repeat(300),
  'x'.repeat(299) + 'y', // 截到 40 位后和上面同前缀
  ' ',
  ''
]

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'selena-tabcold-'))
  __resetTabColdForTest()
  resetStoreRegistry()
  setStoreErrorReporter(() => {})
})
afterEach(() => {
  __resetTabColdForTest()
  rmSync(userData, { recursive: true, force: true })
})

describe('文件名(坑①:tabId 不是安全的文件名)', () => {
  it('★ 和迁移脚本逐字一致 —— 同一批怪 id 两边算出同一个文件名', () => {
    for (const id of ODD_IDS) expect(coldFileName(id), JSON.stringify(id)).toBe(script.coldFileName(id))
    expect(COLD_DIR).toBe(script.COLD_DIR)
    expect(COLD_VERSION).toBe(script.COLD_VERSION)
  })

  it('全部落在 tab-cold/ 里面,没有分隔符、没有 `..` 段;替换/截断后撞前缀的也互不相同', () => {
    const names = ODD_IDS.map(coldFileName)
    for (const n of names) {
      expect(n).toMatch(/^[A-Za-z0-9_-]{0,40}\.[0-9a-f]{10}\.json$/)
      expect(dirname(join(coldDir(), n))).toBe(coldDir())
    }
    expect(new Set(names).size).toBe(names.length)
  })

  it('★ 非法 id 真写一遍:文件在 tab-cold/ 里,userData 下没有别的东西冒出来;读回一字不差', () => {
    const ids = ['../../etc/passwd', '/abs/path', 'a/b\\c', '..']
    putColdLogs(
      ids.map((id) => ({ id, log: [{ id: 1, kind: 'user', text: id }] })),
      live(...ids)
    )
    flushAllStores()
    expect(readdirSync(userData)).toEqual([COLD_DIR])
    expect(readdirSync(coldDir()).sort()).toEqual(ids.map(coldFileName).sort())
    __resetTabColdForTest() // 丢掉缓存,逼它读盘
    for (const id of ids) expect(coldLog(id)).toEqual([{ id: 1, kind: 'user', text: id }])
  })
})

describe('读', () => {
  it('★ 迁移脚本写下的文件,应用两条读路(同步 coldLog / 并行 loadAllColdLogs)都读得回来', async () => {
    const tabs = ODD_IDS.filter(Boolean).map((id, i) => ({ id, title: `t${i}`, log: [{ id: i, kind: 'user', text: `第${i}句` }] }))
    writeFileSync(join(userData, script.STATE_FILE), JSON.stringify({ version: 1, tabs }))
    expect(script.migrateUserData(userData, { backup: false, checkRunning: false }).status).toBe('migrated')
    for (const t of tabs) expect(coldLog(t.id), t.id).toEqual(t.log)
    __resetTabColdForTest()
    const all = await loadAllColdLogs(tabs.map((t) => t.id))
    for (const t of tabs) expect(all.get(t.id), t.id).toEqual(t.log)
  })

  it('文件里的 tabId 对不上 ⇒ 当不存在(两条读路一样)', async () => {
    mkdirSync(coldDir(), { recursive: true })
    writeFileSync(fileOf('a'), JSON.stringify({ v: 1, tabId: 'b', log: [{ id: 1, kind: 'user', text: '别人的' }] }))
    expect(coldLog('a')).toEqual([])
    __resetTabColdForTest()
    expect((await loadAllColdLogs(['a'])).get('a')).toEqual([])
  })

  it('没有文件 / 坏文件 / log 不是数组 ⇒ 空日志,不抛', async () => {
    mkdirSync(coldDir(), { recursive: true })
    writeFileSync(fileOf('bad'), '{"v":1,"tabId":"bad","log":[{"id"')
    writeFileSync(fileOf('str'), JSON.stringify({ v: 1, tabId: 'str', log: '一段字' }))
    for (const id of ['none', 'bad', 'str']) expect(coldLog(id), id).toEqual([])
    __resetTabColdForTest()
    const all = await loadAllColdLogs(['none', 'bad', 'str'])
    expect([...all.values()]).toEqual([[], [], []])
  })

  it('loadAllColdLogs 在途时 store:save 写进了新的一版 ⇒ 不拿盘上的旧的盖回去', async () => {
    putColdLogs([{ id: 'a', log: ['旧'] }], live('a'))
    flushAllStores()
    __resetTabColdForTest()
    const p = loadAllColdLogs(['a'])
    putColdLogs([{ id: 'a', log: ['新'] }], live('a')) // readFile 还没回来
    expect((await p).get('a')).toEqual(['新'])
    expect(coldLog('a')).toEqual(['新'])
  })
})

describe('写', () => {
  it('putColdLogs:缓存立刻是新的;去抖后落盘,格式 {v, tabId, log},紧凑 JSON', async () => {
    const log = [{ id: 1, kind: 'user', text: '你好' }]
    putColdLogs([{ id: 'tab-1', log }], live('tab-1'))
    expect(coldLog('tab-1')).toBe(log)
    expect(existsSync(fileOf('tab-1'))).toBe(false) // 还在去抖窗口里
    await sleep(400)
    expect(readFile('tab-1')).toEqual({ v: COLD_VERSION, tabId: 'tab-1', log })
    expect(readFileSync(fileOf('tab-1'), 'utf8')).not.toMatch(/\n/)
  })

  it('★ 只认 liveIds 里的 id;非数组 log、坏条目、整个不是数组 —— 都不写、不改缓存', () => {
    putColdLogs([{ id: 'a', log: ['原来的'] }], live('a'))
    putColdLogs(
      [
        { id: 'ghost', log: ['不在 tabs[] 里'] },
        { id: 'a', log: '不是数组' },
        null,
        'junk',
        { log: [] },
        { id: 7, log: [] }
      ],
      live('a')
    )
    putColdLogs({ id: 'a', log: ['不是数组包着的'] }, live('a'))
    putColdLogs(undefined, live('a'))
    flushAllStores()
    expect(readdirSync(coldDir())).toEqual([coldFileName('a')])
    expect(coldLog('a')).toEqual(['原来的'])
  })

  it('同一个 tab 连存几次:去抖合并,盘上是最后那版', async () => {
    for (let i = 1; i <= 5; i++) putColdLogs([{ id: 'a', log: [i] }], live('a'))
    await sleep(400)
    expect(readFile('a').log).toEqual([5])
  })
})

describe('GC(坑②:tabId 会被重复发放)', () => {
  it('keep 以外的文件删掉、缓存清掉;keep 里的原样', () => {
    putColdLogs([{ id: 'a', log: ['A'] }, { id: 'b', log: ['B'] }], live('a', 'b'))
    flushAllStores()
    gcColdLogs(live('a'))
    expect(readdirSync(coldDir())).toEqual([coldFileName('a')])
    expect(coldLog('a')).toEqual(['A'])
    expect(coldLog('b')).toEqual([]) // 缓存也没了:重新读盘,盘上也没了
  })

  it('★ 删的时候还有一份排着的写:作废,不会在删掉之后被定时器写回来', async () => {
    putColdLogs([{ id: 'b', log: ['还没落盘'] }], live('b'))
    gcColdLogs(live())
    flushAllStores() // 退出时那一下也不能把它写出来
    await sleep(400)
    expect(existsSync(fileOf('b'))).toBe(false)
  })

  it('★ tabId 复用:关掉的 tab-3 被 GC 之后,新开的 tab-3 是空的,写下去的只有新内容', async () => {
    putColdLogs([{ id: 'tab-3', log: [{ id: 1, kind: 'user', text: '上一段对话' }] }], live('tab-3'))
    flushAllStores()
    gcColdLogs(live()) // tab-3 关掉了,state 落盘之后
    expect(coldLog('tab-3')).toEqual([])
    putColdLogs([{ id: 'tab-3', log: [{ id: 1, kind: 'user', text: '新的一段' }] }], live('tab-3'))
    await sleep(400)
    expect(readFile('tab-3').log).toEqual([{ id: 1, kind: 'user', text: '新的一段' }])
  })

  it('认文件名不认缓存:这个进程从没碰过的孤儿文件(上次崩溃留下的)也清掉', () => {
    mkdirSync(coldDir(), { recursive: true })
    writeFileSync(fileOf('orphan'), JSON.stringify({ v: 1, tabId: 'orphan', log: [] }))
    writeFileSync(fileOf('kept'), JSON.stringify({ v: 1, tabId: 'kept', log: [] }))
    gcColdLogs(live('kept'))
    expect(readdirSync(coldDir())).toEqual([coldFileName('kept')])
  })

  it('不是 *.json 的不碰(中转文件、.corrupt);目录不存在不抛', () => {
    expect(() => gcColdLogs(live())).not.toThrow()
    mkdirSync(coldDir(), { recursive: true })
    const others = [`${coldFileName('x')}.123.tmp`, `${coldFileName('y')}.corrupt`]
    for (const n of others) writeFileSync(join(coldDir(), n), '')
    gcColdLogs(live())
    expect(readdirSync(coldDir()).sort()).toEqual(others.sort())
  })

  it('怪 id 的 keep 也按同一个文件名规则认 —— 不会把活着的怪 id 当孤儿删掉', () => {
    const ids = ['../../etc/passwd', '中文标签', 'x'.repeat(300)]
    putColdLogs(
      ids.map((id) => ({ id, log: [id.length] })),
      live(...ids)
    )
    flushAllStores()
    gcColdLogs(live(...ids))
    expect(readdirSync(coldDir()).length).toBe(3)
  })
})
