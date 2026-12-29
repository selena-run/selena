import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { dirname, basename } from 'path'

// ─────────────────────────────────────────────────────────────────────────────
// P0 · 端到端复现 `gap:true`,以及证明新日志那条路结构性地不会落进这个坑。
// ─────────────────────────────────────────────────────────────────────────────
//
// 设计文档 §4(P0,"第一刀,不许跳过")。
// 和 phone-chat.test.ts 不一样 —— 那份把 `./fanout` 整个 mock 掉,直接摆弄 `ring.gap`,
// 测的是"openChat 拿到 gap:true 之后反应对不对"。这份走**真实的**
// `fanout.broadcast()` → `EventRing.push()` → `tab-log.ts` 的 `noteTabBroadcast` 这条链路,
// 真的塞够 `RING_CAP`(1500)条广播,让 `gap:true` 从真实的代码路径里长出来 —— 不是手动
// 把 `ring.gap` 设成 `true`。
//
// 只 mock 两类东西:`electron`(这些模块的 `app.getPath`/`BrowserWindow`/`WebContentsView`
// 在测试环境里不存在)和 `fs`(让 `tab-log.ts`/`butler-log.ts` 的落盘落在内存里,不碰真磁盘),
// 以及 `./store`/`./phone-tabs` 这两个和"冷底稿/手机专属状态"有关、不是这份方案要验的部分。

const USER_DATA = '/tmp/selena-e2e-test'

const disk = new Map<string, string>()
const scratch = new Map<string, string>()
const fdPath = new Map<number, string>()
let nextFd = 1

vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  openSync: (p: string) => {
    const fd = nextFd++
    fdPath.set(fd, p)
    scratch.set(p, '')
    return fd
  },
  writeSync: (fd: number, data: string) => {
    scratch.set(fdPath.get(fd) ?? '', String(data))
    return String(data).length
  },
  fsyncSync: () => undefined,
  closeSync: () => undefined,
  renameSync: (from: string, to: string) => {
    disk.set(to, scratch.get(from) ?? '')
    scratch.delete(from)
  },
  rmSync: () => undefined,
  existsSync: (p: string) => disk.has(p),
  unlinkSync: (p: string) => {
    disk.delete(p)
  },
  copyFileSync: () => undefined,
  readFileSync: (p: string) => {
    if (!disk.has(p)) throw new Error('ENOENT')
    return disk.get(p)
  },
  readdirSync: (d: string) => [...disk.keys()].filter((p) => dirname(p) === d).map((p) => basename(p))
}))

vi.mock('electron', () => ({
  app: { getPath: () => USER_DATA },
  BrowserWindow: { getAllWindows: () => [] },
  WebContentsView: class {},
  nativeTheme: { shouldUseDarkColors: false }
}))

const state = { tabs: [] as Array<{ id: string; log: unknown[] }> }
vi.mock('./store', () => ({ loadState: () => state }))

let fresh: string | null = null
vi.mock('./phone-tabs', () => ({
  recentRemoteTab: (id: string) => (id === fresh ? { projectId: 'p', projectName: '沙丘' } : null),
  isTabClosing: () => false,
  pruneClosingTabs: () => {},
  closeRemoteTab: () => {},
  pendingTabIds: () => new Set<string>(),
  pendingTabMeta: () => undefined,
  unclaimedRemoteTabIds: () => []
}))

// 真实的那一整条链路:broadcast → ring.push → noteTabBroadcast/noteButlerBroadcast →
// tab-log.ts/butler-log.ts 落盘。`run-busy`/`bg-work`/`session-files` 也是真的 ——
// 它们都不碰 electron/fs,挂在 `broadcast()` 里纯属陪跑,不用单独 mock。
const { broadcast, noteStateSaved, __resetPeersForTest } = await import('./fanout')
const { openChat } = await import('./phone-chat')
const { RING_CAP } = await import('./event-ring')

beforeEach(() => {
  disk.clear()
  scratch.clear()
  fdPath.clear()
  state.tabs = []
  fresh = null
  __resetPeersForTest()
  vi.useFakeTimers()
})
afterEach(() => {
  // 理由同 tab-log.test.ts:不把待定的去抖写走完,`timer` 会一直非空,吃掉下个用例的 schedule()。
  vi.advanceTimersByTime(400)
  vi.useRealTimers()
})

/** 灌水 —— 跟手机/这段对话都无关,纯粹为了把环撑过 `RING_CAP`。 */
function flood(n: number): void {
  for (let i = 0; i < n; i++) broadcast('agent:event', { runId: 'filler', kind: 'busy', busy: i % 2 === 0 })
}

describe('P0 · gap:true 是真实存在的(没被这份日志覆盖到的 tab)', () => {
  it('老对话(日志从没见过它)撞见环溢出,还是会报 gap:true —— 这正是改之前的老毛病', () => {
    state.tabs = [{ id: 'tab-legacy', log: [] }]
    // 这一刻水位线 = 0(还没发生过任何广播)。
    noteStateSaved()
    // 塞够 RING_CAP + 1 条,把水位线之前(此刻就是"从没有过")的那一截挤出环。
    flood(RING_CAP + 1)
    const got = openChat('tab-legacy')
    // ★ 这条不是手动摆出来的 —— 是真的塞了 1501 条广播之后,EventRing.since() 自己算出来的。
    expect(got.gap).toBe(true)
  })
})

describe('P0 · 权威日志那条路,gap 从结构上不会出现', () => {
  it('同样撞见环溢出,但这段对话走日志那条路 ⇒ gap 恒为 false,内容也没丢', () => {
    state.tabs = [{ id: 'tab-new', log: [] }]
    // 这段对话自己的两条广播 —— 真实序号由 ring 自己分配,不是手摆的。
    broadcast('agent:event', { runId: 'tab-new', kind: 'user', text: '帮我查一下这个 bug' })
    broadcast('agent:event', { runId: 'tab-new', kind: 'assistant-text', text: '找到了,是第三方库的问题' })
    noteStateSaved()
    // 水位线之后,环被别的事件冲得连这段对话自己那两条都被挤出去了。
    flood(RING_CAP + 1)

    const got = openChat('tab-new')
    // ★ 内容没有因为环溢出而丢:这正是"main 同时是广播和日志的作者"换来的——
    //   冷底稿 + 环尾巴那条老路此刻肯定是空的(两条都被冲出环了),而日志那条路还在。
    expect(got.lines).toEqual([
      { who: 'me', text: '帮我查一下这个 bug' },
      { who: 'her', text: '找到了,是第三方库的问题' }
    ])
    expect(got.gap).toBe(false)
    // ★ 日志自己的接缝(这段对话最后一条广播的序号,=2),不是环的 latest(灌水之后是一个
    //   大得多的数)—— 给 latest 的话,手机按 `seq > 回包的 seq` 筛重放时会把"水位线和灌水
    //   之间如果还有这段对话自己的事件"误判成"已经在历史里"而吞掉(方案 §6)。
    expect(got.seq).toBe(2)
  })

  it('灌水之后这段对话还在继续说话,新内容照样跟得上(不是只对历史那一截免疫)', () => {
    state.tabs = [{ id: 'tab-new', log: [] }]
    broadcast('agent:event', { runId: 'tab-new', kind: 'user', text: '继续' })
    noteStateSaved()
    flood(RING_CAP + 1)
    // 灌水**之后**这段对话又说了一句 —— 真实场景里这是用户一直在等回复、环被别的 tab 冲爆。
    broadcast('agent:event', { runId: 'tab-new', kind: 'assistant-text', text: '好,继续办' })

    const got = openChat('tab-new')
    expect(got.lines).toEqual([
      { who: 'me', text: '继续' },
      { who: 'her', text: '好,继续办' }
    ])
    expect(got.gap).toBe(false)
  })
})
