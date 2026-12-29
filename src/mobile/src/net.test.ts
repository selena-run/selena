// @vitest-environment jsdom
//
// 接入层里**只有一件事**值得在这一层钉住:被吊销之后必须停下来。
//
// 为什么单独一条测试:重连在这个文件里是**一等路径**(iOS 挂起后台标签页、ZeroTier 掉线、
// 走出 Wi-Fi),所以"断了就退避重连"写得很坚决 —— 而一台已经被吊销的手机撞的正是这条路:
// WS 握手被 401 拒掉时,浏览器交给页面的是 `CloseEvent{code:1006}`,和网断了**一模一样**
// (HTTP 状态码规范上不暴露)。于是它会永远重连,屏幕上一句「断开了」,人以为是网不好。
//
// 反过来那一半同样要钉:探不通的时候**绝不能**猜成"被吊销了"。清掉令牌是不可逆的一下
// (要走回电脑前重新生成配对码),而"电脑睡了一觉"和"我被吊销了"必须分得清。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { connect, type ConnState } from './net'
import { isQueued, size as outboxSize, type FlushResult } from './outbox'

const AUTH = { origin: 'https://10.0.0.1:8443', token: 't'.repeat(43), deviceId: 'd-abcdef123456' }

/** 假 socket:只做"被构造出来了"和"我关了"这两件事 —— 这条测试要看的就是它被造了几次。 */
class FakeWs {
  // ⚠️ **四个常量都要有。** 被测代码用 `WebSocket.CONNECTING` 判"已经有一条在连了",
  //    而少了这个静态量时它是 `undefined` ⇒ 那道闸恒假,于是**假件让一个真 bug 测成绿的**
  //    (2026-09-02 实测:补上 CONNECTING 之前,"握手中回前台多造一条"那条测试是过的)。
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWs[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(
    readonly url: string,
    readonly protocols: string[]
  ) {
    FakeWs.instances.push(this)
  }
  /** 发出去过的每一帧(原文)—— 发件箱那几条要看的就是"什么时候发的、发了几条"。 */
  sent: string[] = []
  send(raw: string): void {
    this.sent.push(raw)
    // 服务端对每条 `req` 都回一个 `res`。**必须自动回** —— 不回的话 flush 里那次 await
    // 会一直等到 10 秒超时,而假时钟下那个超时不会自己走到。
    const m = JSON.parse(raw) as { t?: string; id?: string }
    if (m.t === 'req') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'res', id: m.id, ok: true, data: {} }) }))
  }
  /** 连上了。 */
  up(): void {
    this.readyState = FakeWs.OPEN
    this.onopen?.()
  }
  /** 投喂一条服务端消息。 */
  feed(m: unknown): void {
    this.onmessage?.({ data: JSON.stringify(m) })
  }
  /**
   * 发出去过的那几条 `req`(hello 那条不算),**只留 op 和 arg** —— `id` 是这一层自己发明的
   * 流水号,钉它等于把实现细节写进断言。
   */
  reqs(): Array<{ op: string; arg?: unknown }> {
    return this.sent
      .map((s) => JSON.parse(s) as { t: string; op: string; arg?: unknown })
      .filter((m) => m.t === 'req')
      .map((m) => ({ op: m.op, arg: m.arg }))
  }
  close(): void {
    this.readyState = 3
  }
  /** 握手被拒 / 网断了 —— 浏览器给页面的都是这一下。 */
  fail(code = 1006): void {
    this.readyState = 3
    this.onclose?.({ code })
  }
}

let states: ConnState[] = []
const sink = { state: (s: ConnState) => states.push(s), event: () => undefined }

/** 第 n 条被建出来的连接。没建出来就**说清是哪一条没建**,而不是一句 undefined。 */
function sock(i = 0): FakeWs {
  const w = FakeWs.instances[i]
  if (!w) throw new Error(`第 ${i + 1} 条连接还没建出来(一共 ${FakeWs.instances.length} 条)`)
  return w
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeWs.instances = []
  states = []
  localStorage.setItem('selena.remote.auth', JSON.stringify(AUTH))
  Object.defineProperty(globalThis, 'WebSocket', { value: FakeWs, configurable: true, writable: true })
})

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('被吊销之后不再重试', () => {
  it('握手被 401 拒(浏览器只给 1006)→ 问一次 /auth/check → 收摊,令牌清掉', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 })
    vi.stubGlobal('fetch', fetchMock)

    const conn = connect(AUTH, sink)
    sock().fail()

    // 探测是一次网络往返 —— 让它落地(这里是立即 resolve 的假 fetch)。
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]![0])).toContain('auth/check')
    expect(conn.state()).toBe('unauthorized')
    // 令牌留着也没用(那一头已经不认了),而且界面靠"没有令牌"落到配对页。
    expect(localStorage.getItem('selena.remote.auth')).toBeNull()

    // ★ 这条是这个文件存在的理由:退避重连必须**真的停了**,不是"慢了一点"。
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWs.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('回前台也不再连(锁屏十分钟再打开是最容易破这条的一下)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }))
    connect(AUTH, sink)
    sock().fail()
    await vi.advanceTimersByTimeAsync(0)

    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWs.instances).toHaveLength(1)
  })

  it('服务端当场吊销(4001)不用问也知道', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const conn = connect(AUTH, sink)
    sock().fail(4001)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(conn.state()).toBe('unauthorized')
    expect(fetchMock).not.toHaveBeenCalled() // 4001 已经是明确答案,别再多问一次
    expect(FakeWs.instances).toHaveLength(1)
  })
})

describe('探不通的时候不许猜成吊销', () => {
  it('电脑联系不上 → 照常退避重连,令牌一个字都不动', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const conn = connect(AUTH, sink)
    sock().fail()
    await vi.advanceTimersByTimeAsync(500)

    expect(conn.state()).not.toBe('unauthorized')
    expect(localStorage.getItem('selena.remote.auth')).not.toBeNull()
    expect(FakeWs.instances.length).toBeGreaterThan(1)
  })

  // 401 之外的任何 HTTP 结果都不是"被吊销"的证据(502、被谁挡了、返回了一坨 HTML)。
  it('探测拿到 503 → 也只当"这次没问出来"', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    const conn = connect(AUTH, sink)
    sock().fail()
    await vi.advanceTimersByTimeAsync(500)

    expect(conn.state()).not.toBe('unauthorized')
    expect(localStorage.getItem('selena.remote.auth')).not.toBeNull()
    expect(FakeWs.instances.length).toBeGreaterThan(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 发件箱那条接缝(2026-08-09)—— 白名单和过期那些规矩在 outbox.test.ts 里,
// 这儿只钉 net 这一层的三件事:断线时**走不走**队列、**什么时候**倒出去、倒完**报给谁**。
// ─────────────────────────────────────────────────────────────────────────────

describe('断线时说的话', () => {
  it('可排的 op ⇒ 进队列并 resolve QUEUED(不是 reject:话没丢,那不是失败)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const conn = connect(AUTH, sink)
    // 还没 up(),readyState 不是 OPEN —— 就是"还没连上"那一刻。
    const r = await conn.ask('butler.send', { text: '地铁里说的这句' })
    expect(isQueued(r)).toBe(true)
    expect(outboxSize()).toBe(1)
    expect(outboxSize('butler.send')).toBe(1)
  })

  it('不可排的 op ⇒ 照旧 reject,一个字节都不落盘', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const conn = connect(AUTH, sink)
    // ⚠️ 这儿原来写的是 `{ requestId: 'r1' }` —— 线上那个字段叫 `id`(prompt-sheet.ts 发的
    //    就是 `{ id: card.requestId }`)。这条用例只验"离线时 reject",入参写错**永远不会红**,
    //    于是一份错的形状在测试里躺着当样板。形状表接上 `ask()` 之后它当场被 tsc 揪出来。
    await expect(conn.ask('prompt.answer', { id: 'r1' })).rejects.toThrow('还没连上')
    await expect(conn.ask('tasks.list')).rejects.toThrow('还没连上')
    expect(outboxSize()).toBe(0)
  })

  // ★★ 时机是这一层唯一容易错的地方:`welcome` **不等于可以开始了** —— 服务端要等我们报完
  //     游标、把错过的补齐,才把这条连接接进扇出。在 welcome 就倒的话,那几句会插在补齐的
  //     历史**中间**,时间线的顺序就乱了(而且不报错)。
  it('倒出去的时机是 resumed,不是 welcome', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const conn = connect(AUTH, sink)
    await conn.ask('butler.send', { text: '排着的这句' })

    const w = sock()
    w.up()
    w.feed({ t: 'welcome', seq: 7 })
    await vi.advanceTimersByTimeAsync(0)
    expect(w.reqs()).toEqual([]) // ★ welcome 之后一条都还没发

    w.feed({ t: 'resumed', seq: 7, count: 0, gap: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(w.reqs()).toEqual([{ op: 'butler.send', arg: { text: '排着的这句' } }])
    // 发完了就不该再留着(不然下次连上会说第二遍)。
    expect(outboxSize()).toBe(0)
    expect(outboxSize()).toBe(0)
  })

  it('倒完了报一次 flushed —— 界面靠它把没发出去的那几条落回各自那一屏', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const flushed: FlushResult[] = []
    const conn = connect(AUTH, { ...sink, flushed: (r) => flushed.push(r) })
    await conn.ask('tasks.add', { title: '路上想起来的这件事' })

    const w = sock()
    w.up()
    w.feed({ t: 'resumed', seq: 1, count: 0, gap: false })
    await vi.advanceTimersByTimeAsync(0)

    expect(flushed).toEqual([{ sent: 1, dropped: [] }])
  })

  it('队列本来是空的 ⇒ 连上时不报 flushed(每次重连都来一句就成了噪音)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const flushed: FlushResult[] = []
    connect(AUTH, { ...sink, flushed: (r) => flushed.push(r) })
    const w = sock()
    w.up()
    w.feed({ t: 'resumed', seq: 1, count: 0, gap: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(flushed).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 一个页面只许一条 socket(2026-09-02)
//
// 为什么这一条值钱:服务端按 **deviceId** 记 peer,推送发给该设备**全部活着的 socket**
// (remote-server 的 `registerSocket` —— 那是对的:一台手机开两个标签页,关掉一个不该把
// 整台设备从扇出里摘掉)。于是"一个页面里活着两条"就等于同一条 `agent:event` 被
// `on.event` 喂两遍,而 `pushEvent` 不幂等 ⇒ 两条紫气泡、两句「已停止。」。
//
// ⚠️ 服务端的心跳救不了那条孤儿:它是**真活着**的 TCP 连接,协议级 pong 由手机的网络栈回,
//    不需要页面里的 JS 参与。所以踩上一次,那个页面此后每一条事件都是双份 —— 到刷页面为止。
//    这也是"偶尔"的由来。
//
// 这两条钉的是两条真实成因,各自都能单独长出第二条 socket。
// ─────────────────────────────────────────────────────────────────────────────

describe('一个页面只许一条 socket', () => {
  const openCount = (): number => FakeWs.instances.filter((w) => w.readyState === FakeWs.OPEN).length

  it('断线排了重连 + 用户回前台 ⇒ 到头来只有一条活着', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    connect(AUTH, sink)

    // 断一次 —— onclose 排下一次重连(300ms 后)。
    sock(0).fail()
    // 还没到 300ms,用户点亮屏幕回到前台 —— 立刻连,不等退避。
    document.dispatchEvent(new Event('visibilitychange'))
    sock(1).up()

    // 排着的那次到点了。★ 它可以醒,但**不许再造一条** —— 造出来的话第二条还开着,
    //   于是这台设备在服务端有两条 socket,而广播是发给全部的。
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWs.instances).toHaveLength(2)
    expect(openCount()).toBe(1)
  })

  it('还在握手(CONNECTING)时回前台 ⇒ 不另造一条', () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    connect(AUTH, sink)
    // 自签证书 + ZeroTier 上握手要几百毫秒,回前台那一下正好落在这个窗口里。
    expect(sock(0).readyState).toBe(FakeWs.CONNECTING)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(FakeWs.instances).toHaveLength(1)
  })

  it('换掉的那条 socket 再吐消息,一个字都不许进 on.event', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const got: number[] = []
    connect(AUTH, { ...sink, event: (_ch, _p, seq) => got.push(seq) })

    const dead = sock(0)
    dead.fail() // 断了 ⇒ 排一次重连
    await vi.advanceTimersByTimeAsync(400)
    sock(1).up()

    // ★ 这条 socket 已经不是当前那条了。真机上它可能还活着几秒(close 是异步的),
    //   而服务端此刻正把广播往这台设备的每一条 socket 上发。
    dead.feed({ t: 'ev', channel: 'agent:event', payload: { runId: 'tab-1', kind: 'user', text: '我的思路是…' }, seq: 42 })
    expect(got).toEqual([])

    // 当前那条照常收。
    sock(1).feed({ t: 'ev', channel: 'agent:event', payload: { runId: 'tab-1', kind: 'user', text: '我的思路是…' }, seq: 42 })
    expect(got).toEqual([42])
  })
})
