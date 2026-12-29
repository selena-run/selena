// 通知点击的落地。这里守的全是**静默失效**:每一条失败的表现都只是"点了没反应",
// 没有任何报错,而且只在用户真去点那张横幅时才发生 —— e2e 点不到 OS 横幅(同 notify.test.ts
// 文件头那句),所以这一层是它唯一的守卫。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const appFocus = vi.fn()
vi.mock('electron', () => ({
  app: { focus: (...a: unknown[]) => appFocus(...a) },
  BrowserWindow: class {}
}))

import { navigateTo, notifyAck, registerNavWindow, flushPendingNav, __resetNavForTest } from './nav'

/** 一扇假窗户。`closed()` 模拟用户把它关掉(macOS 上应用还活着)。 */
function fakeWindow(opts: { minimized?: boolean; visible?: boolean } = {}) {
  const sent: Array<{ channel: string; payload: unknown }> = []
  const calls: string[] = []
  let onClosed: (() => void) | null = null
  let destroyed = false
  const w = {
    sent,
    calls,
    isDestroyed: () => destroyed,
    isMinimized: () => opts.minimized ?? false,
    isVisible: () => opts.visible ?? true,
    restore: () => void calls.push('restore'),
    show: () => void calls.push('show'),
    focus: () => void calls.push('focus'),
    on: (ev: string, fn: () => void) => {
      if (ev === 'closed') onClosed = fn
    },
    webContents: { send: (channel: string, payload: unknown) => void sent.push({ channel, payload }) },
    /** 用户关掉了这扇窗(窗口对象随之作废)。 */
    closed: () => {
      destroyed = true
      onClosed?.()
    }
  }
  return w
}

type FakeWindow = ReturnType<typeof fakeWindow>
const reg = (w: FakeWindow): void => registerNavWindow(w as unknown as Parameters<typeof registerNavWindow>[0])

beforeEach(() => {
  __resetNavForTest()
  appFocus.mockClear()
})

describe('navigateTo', () => {
  it('① 把窗口叫到前台,并把去处送给渲染层', () => {
    const w = fakeWindow()
    reg(w)
    navigateTo({ kind: 'chat', tabId: 'tab-3' })
    expect(w.calls).toContain('focus')
    expect(w.sent).toEqual([{ channel: 'nav:goto', payload: { kind: 'chat', tabId: 'tab-3' } }])
  })

  it('② 最小化 / 隐藏的窗口先拉回来 —— 只 focus 一扇缩在 Dock 里的窗户等于什么都没发生', () => {
    const w = fakeWindow({ minimized: true, visible: false })
    reg(w)
    navigateTo({ kind: 'butler' })
    expect(w.calls).toEqual(['restore', 'show', 'focus'])
  })

  it('③ `app` 档只把窗口叫到前台,不发 nav:goto —— 界面刻意不动', () => {
    const w = fakeWindow()
    reg(w)
    navigateTo({ kind: 'app' })
    expect(w.calls).toContain('focus')
    expect(w.sent).toEqual([])
  })

  it('④ 窗口关着时不往空气里发,存下来等渲染层报到再补投(macOS 关窗不退应用)', () => {
    const w1 = fakeWindow()
    reg(w1)
    w1.closed()
    navigateTo({ kind: 'tasks', taskId: 't-9' })
    expect(w1.sent).toEqual([]) // 已销毁的那扇不该收到任何东西

    // 新窗口起来 → 渲染层挂好监听后报到 → 这一跳补上。
    const w2 = fakeWindow()
    reg(w2)
    flushPendingNav()
    expect(w2.sent).toEqual([{ channel: 'nav:goto', payload: { kind: 'tasks', taskId: 't-9' } }])
  })

  it('⑤ 补投只投一次 —— 取走即清(dev 期热更会反复报到,不清就每次热更弹一下界面)', () => {
    reg(fakeWindow()) // 先登记再关掉,制造"窗口没了"
    const gone = fakeWindow()
    reg(gone)
    gone.closed()
    navigateTo({ kind: 'butler' })
    const w = fakeWindow()
    reg(w)
    flushPendingNav()
    flushPendingNav()
    expect(w.sent).toHaveLength(1)
  })

  it('⑥ 窗口关着时连点两条,补投的是**后点的那条** —— 人要去的是最后点的地方', () => {
    const gone = fakeWindow()
    reg(gone)
    gone.closed()
    navigateTo({ kind: 'butler' })
    navigateTo({ kind: 'chat', tabId: 'tab-1' })
    const w = fakeWindow()
    reg(w)
    flushPendingNav()
    expect(w.sent).toEqual([{ channel: 'nav:goto', payload: { kind: 'chat', tabId: 'tab-1' } }])
  })

  it('⑦ 一条都没攒着时,报到是空操作', () => {
    const w = fakeWindow()
    reg(w)
    flushPendingNav()
    expect(w.sent).toEqual([])
  })

  it('⑧ 从没登记过窗口也不炸(通知点击永远是尽力而为)', () => {
    expect(() => navigateTo({ kind: 'butler' })).not.toThrow()
  })
})

// ack 走的是和跳转同一条路(同一扇窗、同一个 pending 补投),但语义不同:跳转是"人要去哪",
// ack 是"这件事我回应过了"。两者混起来的后果各是一种静默失效 —— 见每条用例自己的说明。
describe('notifyAck', () => {
  it('① 直接送给渲染层,和跳转**各走各的通道**(nav:goto 那条不该被它顶掉)', () => {
    const w = fakeWindow()
    reg(w)
    notifyAck('notice:mcp-down')
    expect(w.sent).toEqual([{ channel: 'notify:ack', payload: 'notice:mcp-down' }])
  })

  it('② 窗口关着时排队,报到后补投 —— 丢了的表现是"我明明点过横幅,角标还亮着"', () => {
    const gone = fakeWindow()
    reg(gone)
    gone.closed()
    notifyAck('k1')
    expect(gone.sent).toEqual([])

    const w = fakeWindow()
    reg(w)
    flushPendingNav()
    expect(w.sent).toEqual([{ channel: 'notify:ack', payload: 'k1' }])
  })

  it('③ ⚠️ 攒着的 ack **全都要补投**,不像跳转只留最后一条 —— 点过的每一件事都该变灰', () => {
    const gone = fakeWindow()
    reg(gone)
    gone.closed()
    notifyAck('k1')
    notifyAck('k2')
    const w = fakeWindow()
    reg(w)
    flushPendingNav()
    expect(w.sent.map((x) => x.payload)).toEqual(['k1', 'k2'])
  })

  it('④ 同一个 key 排两次只补投一次', () => {
    const gone = fakeWindow()
    reg(gone)
    gone.closed()
    notifyAck('k1')
    notifyAck('k1')
    const w = fakeWindow()
    reg(w)
    flushPendingNav()
    expect(w.sent).toHaveLength(1)
  })

  it('⑤ 补投只投一次(同跳转⑤:dev 热更会反复报到)', () => {
    const gone = fakeWindow()
    reg(gone)
    gone.closed()
    notifyAck('k1')
    const w = fakeWindow()
    reg(w)
    flushPendingNav()
    flushPendingNav()
    expect(w.sent).toHaveLength(1)
  })

  it('⑥ 空 key 直接丢掉,不占队列', () => {
    const w = fakeWindow()
    reg(w)
    notifyAck('')
    expect(w.sent).toEqual([])
  })

  it('⑦ ack 和跳转一起攒着时两条都补投,且**ack 先落账再切界面**', () => {
    const gone = fakeWindow()
    reg(gone)
    gone.closed()
    notifyAck('k1')
    navigateTo({ kind: 'butler' })
    const w = fakeWindow()
    reg(w)
    flushPendingNav()
    expect(w.sent.map((x) => x.channel)).toEqual(['notify:ack', 'nav:goto'])
  })
})
