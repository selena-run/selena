// Dock 角标的接线(UX-1 复核返工,2026-11-07):`badge:set` 只报 🔔,Dock 上的数由**主进程**
// 合成 = 🔔 + 停在卡上等你的对话条数(从 pending 表现数)。
//
// 钉的是复核实测出来的那个洞:第一版让渲染层把"等你的标签数"加进 badge:set 再发过来,于是
// **最后一扇窗关掉之后**(macOS 上应用还活着),卡在手机上答掉 / 被中断时没有渲染层再报一次,
// Dock 一直挂着那个 1 —— 一个点进去什么都没有的数。这里整条走真路:真 pending 表(登记 / 手机
// 答掉 / 中断都是生产代码那几个函数),真 system-ipc 的 badge:set 处理器;只桩掉 electron
// (`app.setBadgeCount` 就是系统那一头,读它的最后一个值 = Dock 上显示的数)。
// **全程没有任何窗口、没有渲染层**:这正是那个洞所在的那一格。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── 桩:electron(只关心 ipcMain 的处理器表和 app 的角标)──────────────────────────
const onHandlers = new Map<string, (...args: unknown[]) => void>()
const badgeCalls: number[] = []
vi.mock('electron', () => ({
  app: {
    setBadgeCount: (n: number) => {
      badgeCalls.push(n)
      return true
    },
    getPath: () => '/tmp/selena-test',
    dock: undefined
  },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  clipboard: {},
  nativeImage: {},
  ipcMain: {
    on: (channel: string, fn: (...args: unknown[]) => void) => onHandlers.set(channel, fn),
    handle: () => undefined
  }
}))

// ── 桩:system-ipc 的其余依赖(注册时不碰,只是模块加载要过)──────────────────────
vi.mock('./browser', () => ({ openInBrowser: () => undefined }))
vi.mock('./build-stamp', () => ({ buildStamp: () => null }))
vi.mock('./notify', () => ({ dismissBanner: () => undefined, systemNotify: () => false }))
vi.mock('./notify-ack', () => ({ ackEvent: () => undefined }))
vi.mock('./nav', () => ({ flushPendingNav: () => undefined }))
vi.mock('./open-with', () => ({ listOpenWithApps: () => [], openExternalUrl: () => undefined, openUrlWith: () => undefined }))
vi.mock('./images', () => ({ pickBackgroundImage: () => null, saveImages: () => [] }))
vi.mock('./audit', () => ({ readAudit: () => [] }))
vi.mock('./crash-log', () => ({ reportRendererError: () => undefined }))
vi.mock('./model-config', () => ({ gatewayConfigured: () => false }))
vi.mock('./claude-auth', () => ({ claudeAuthStatus: () => ({}), loginCommand: () => '' }))
vi.mock('./transcript-dir', () => ({ claudeHomeDir: () => '/tmp/selena-test' }))
vi.mock('./claude-home-migrate', () => ({ migrateClaudeHome: () => ({}), planClaudeHomeMigration: () => ({}) }))
vi.mock('./user-data', () => ({ DEV_USER_DATA_DIR: 'Selena-dev' }))
vi.mock('./suggestions', () => ({ getDailySuggestions: async () => [] }))

import { registerSystemHandlers } from './system-ipc'
import { dropPending, registerPending, resolvePending, __resetPendingForTest, type Principal } from './pending'

const PHONE: Principal = { kind: 'remote', deviceId: 'd-phone' }

/** 渲染层报 🔔 的数(App.tsx 的 `setBadge(unreadBadge)`)。参数是 unknown:IPC 那头来什么都可能。 */
function rendererReportsBell(n: unknown): void {
  const h = onHandlers.get('badge:set')
  if (!h) throw new Error('system-ipc 没挂 badge:set')
  h({}, n)
}

/** Dock 上此刻显示的数 = `app.setBadgeCount` 的最后一个值(一次都没写过 = 0,系统默认没有角标)。 */
function dock(): number {
  return badgeCalls.length ? badgeCalls[badgeCalls.length - 1] : 0
}

/** 照 park 的写法登记一张卡:投递体就是渲染层 / 手机收到的那份(带 `runId` = 标签 id)。 */
function parkCard(requestId: string, kind: 'perm' | 'ask' | 'askpass', runId: string): void {
  const channel = kind === 'perm' ? 'agent:permission-request' : kind === 'ask' ? 'agent:question' : 'sudo-askpass:request'
  registerPending(requestId, kind, 'everyone', () => undefined, { channel, payload: { requestId, runId } })
}

let registered = false
beforeEach(() => {
  __resetPendingForTest()
  badgeCalls.length = 0
  if (!registered) {
    registerSystemHandlers()
    registered = true
  }
  rendererReportsBell(0)
})
afterEach(() => __resetPendingForTest())

describe('Dock 角标 = 🔔 + 停在卡上等你的对话数(主进程合成,不靠渲染层)', () => {
  it('★ 窗口全关:卡来了 Dock 亮 1;卡在手机上答掉 → 回到 🔔 的数,不留幽灵', () => {
    parkCard('t1:perm:1:aa', 'perm', 't1')
    expect(dock(), '卡在等时(没有任何渲染层在报)').toBe(1)
    expect(resolvePending('t1:perm:1:aa', 'perm', PHONE, { behavior: 'allow' })).toBe('ok')
    expect(dock(), '手机答掉之后').toBe(0)
  })

  it('★ 中断(点「停一下」/ 会话被拆,走 dropPending)也一样回落;🔔 那部分原样保留', () => {
    rendererReportsBell(2)
    expect(dock(), '只有 🔔').toBe(2)
    parkCard('t1:ask:1:bb', 'ask', 't1')
    expect(dock(), '🔔 2 + 一条对话在等').toBe(3)
    expect(dropPending('t1:ask:1:bb')).toBe(true)
    expect(dock(), '中断之后').toBe(2)
  })

  it('按对话数不按卡数:同一条对话两张卡算 1,另一条对话再 +1;逐张结掉逐步回落', () => {
    parkCard('t1:perm:1:a', 'perm', 't1')
    parkCard('t1:perm:2:b', 'perm', 't1') // 同一条对话又一张(方案确认在主进程里也是一张 perm)
    expect(dock(), '一条对话两张卡').toBe(1)
    parkCard('t2:ask:1:c', 'ask', 't2')
    expect(dock(), '两条对话').toBe(2)
    dropPending('t1:perm:1:a')
    expect(dock(), 't1 还剩一张').toBe(2)
    dropPending('t1:perm:2:b')
    expect(dock(), 't1 清空').toBe(1)
    dropPending('t2:ask:1:c')
    expect(dock(), '全清').toBe(0)
  })

  it('渲染层后来再报 🔔 时,等你的那部分不会被它盖掉(反过来也一样)', () => {
    parkCard('t1:perm:1:z', 'perm', 't1')
    rendererReportsBell(4)
    expect(dock(), '🔔 4 + 1 条在等').toBe(5)
    rendererReportsBell(0)
    expect(dock(), '🔔 清零,卡还在').toBe(1)
  })

  it('sudo 密码卡不计(UX-1 只覆盖权限卡 / 提问 / 方案确认三种,横幅也不为它叫)', () => {
    parkCard('t1:askpass:1:p', 'askpass', 't1')
    expect(dock()).toBe(0)
    // 对照:同一条对话换成权限卡就计 —— 只差卡的种类
    parkCard('t1:perm:1:q', 'perm', 't1')
    expect(dock()).toBe(1)
  })

  it('认不出是哪条对话的卡各算一条:宁可多亮,也不让一张真卡在角标上隐身', () => {
    registerPending('x:perm:1:a', 'perm', 'everyone', () => undefined) // 没有投递体
    registerPending('x:perm:2:b', 'perm', 'everyone', () => undefined, { channel: 'agent:permission-request', payload: null })
    expect(dock()).toBe(2)
  })

  it('badge:set 是跨进程来的:不是正数一律当 0,大数封顶 999(和改动之前同一条规则)', () => {
    rendererReportsBell(Number.NaN)
    expect(dock()).toBe(0)
    rendererReportsBell(-3)
    expect(dock()).toBe(0)
    rendererReportsBell('5')
    expect(dock()).toBe(0)
    rendererReportsBell(2.7)
    expect(dock()).toBe(2)
    rendererReportsBell(5000)
    expect(dock()).toBe(999)
    parkCard('t1:perm:1:cap', 'perm', 't1')
    expect(dock(), '加上等你的也不越过封顶').toBe(999)
  })
})
