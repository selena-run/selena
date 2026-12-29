// 手机端的接入层:配对 → 长期令牌 → WebSocket。
//
// 三条刻意的设计,都写在这儿免得以后被"顺手简化"掉:
//  ① 配对码从 **fragment** 读(`#p=`),读完立刻 `history.replaceState` 抹掉 ——
//     fragment 根本不发给服务端,不进任何反向代理的访问日志;抹掉是防止它留在
//     浏览历史/分享出去。
//  ② 令牌按 **origin** 存。地址栏是 `https://<IP>:<端口>`,而 DHCP/ZeroTier 换个主机
//     之后同一个 IP:端口 可能是别人 —— 存进去的东西必须能认出"这不是我当初配对的那台"。
//  ③ 令牌走 **WebSocket 子协议**,不进 URL。浏览器不能给 upgrade 请求加头,而 query
//     参数会落进代理日志 —— 那是一条你永远不会知道已经泄漏的凭据。

import { REMOTE_PROTO, VOICE_FRAME_BYTES, type RemoteClientMsg, type RemoteOp, type RemoteServerMsg } from '@shared/remote'
import type { ArgOf, ResultOf } from '@shared/remote-proto'
import { enqueue, flush, queueable, QUEUED, type FlushResult, type QueueableOp } from './outbox'

const KEY = 'selena.remote.auth'

interface Auth {
  origin: string
  token: string
  deviceId: string
}

export function loadAuth(): Auth | null {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Auth | null
    // ② 换了源就当没有 —— 别把凭据发给一个恰好占了同一个 IP:端口 的陌生服务。
    return o && o.origin === location.origin && typeof o.token === 'string' ? o : null
  } catch {
    return null
  }
}

export function clearAuth(): void {
  localStorage.removeItem(KEY)
}

/**
 * 这张令牌电脑那边还认不认。
 *
 * **为什么需要它**:WebSocket 握手被 401 拒掉时,页面里拿到的是 `CloseEvent{code:1006}` ——
 * 规范上就**不把 HTTP 状态码交给 JS**。也就是说"我被吊销了"和"网断了/电脑睡了"在 ws 那条
 * 路上长得一模一样。而这两件事该做的正好相反:一个要立刻回配对页,另一个要接着退避重连。
 * 所以断线之后走一次普通 HTTPS 请求去问,那条路的状态码是看得见的。
 *
 * `'unknown'` 是**故意的第三种**:连不上时绝不能猜成"被吊销了"—— 那会在电脑只是睡了一觉的
 * 时候把本地令牌清掉,而重新配对得走回电脑前生成配对码。宁可多重连几次。
 */
export async function checkToken(token: string): Promise<'ok' | 'revoked' | 'unknown'> {
  try {
    const r = await fetch('./auth/check', { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
    if (r.status === 401) return 'revoked'
    return r.ok ? 'ok' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** URL 里带来的一次性配对码(读完就从地址栏抹掉)。 */
export function takePairingCode(): string | null {
  const m = /[#&]p=([0-9A-HJKMNP-TV-Z]+)/i.exec(location.hash)
  if (!m) return null
  history.replaceState(null, '', location.pathname + location.search)
  return m[1]!.toUpperCase()
}

export async function pair(code: string, label: string): Promise<{ ok: true } | { ok: false; error: string }> {
  let res: Response
  try {
    res = await fetch('./pair/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, label })
    })
  } catch {
    return { ok: false, error: '连不上电脑上的 Selena。确认它开着、而且 ZeroTier 通着。' }
  }
  const body = (await res.json().catch(() => ({}))) as { token?: string; deviceId?: string; error?: string }
  if (!res.ok || !body.token || !body.deviceId) {
    return { ok: false, error: body.error ?? '配对没成。' }
  }
  localStorage.setItem(KEY, JSON.stringify({ origin: location.origin, token: body.token, deviceId: body.deviceId }))
  return { ok: true }
}

export type ConnState = 'connecting' | 'open' | 'closed' | 'unauthorized'

/**
 * `ask(op)` 回什么 —— 形状由 `@shared/remote-proto` 的那张表说了算,**和 Swift 侧同源**
 * (`scripts/gen-swift-proto.mjs` 读的是同一张表)。
 *
 * ⚠️ 这是一个**断言,不是校验**:线上回来的是 untrusted JSON,这儿没有运行时检查。
 *    但它把原来散在 34 个调用点上的 `as X` 收成了一处 —— 而那 34 份各自为政的断言正是
 *    形状漂移的温床(`chat-view.ts` 里的 `Summary`/`Opened`/`Hist` 三份手抄件就是这么来的)。
 *    真正不信任回包的地方照旧写 `coerceX()`(`stt.creds`、`account.usage` 就是)。
 *
 * 能排队的那三条 op 多一档 `QUEUED`(断线时话存着了,**不是失败**)—— 用 `isQueued()` 收窄。
 */
export type Asked<O extends RemoteOp> = O extends QueueableOp ? ResultOf<O> | typeof QUEUED : ResultOf<O>

/**
 * 入参的位置。`arg: null` 的 op(`tasks.list` 这种不收参数的)**一个参数都不许给**,
 * 其余的**必须给** —— 写成 `arg?: ArgOf<O>` 的话,`ask('chat.open')` 漏掉 id 能编过,
 * 症状是服务端那头一句看不懂的报错。
 */
export type AskArgs<O extends RemoteOp> = ArgOf<O> extends null ? [] : [arg: ArgOf<O>]

export interface Conn {
  state(): ConnState
  /** 发一条请求并等回应(10 秒)。 */
  ask<O extends RemoteOp>(op: O, ...arg: AskArgs<O>): Promise<Asked<O>>
  /**
   * 同 `ask`,但等 60 秒。
   *
   * 给那些**本来就慢**的:翻历史会话要扫一遍 `~/.claude/projects`,那儿可能有几百个目录。
   * 拿 10 秒去等它,得到的只是一句"等超时了" —— 而它其实还在跑。
   */
  askSlow<O extends RemoteOp>(op: O, ...arg: AskArgs<O>): Promise<Asked<O>>
  /** 送一整段 16kHz/16-bit/mono PCM 去识别,拿回文字。 */
  transcribe(pcm: ArrayBuffer): Promise<string>
  close(): void
  // ⚠️ **刻意没有 `pending()`。** 发件箱是**这台设备本地**的东西(落在 localStorage 里,
  //    页面重建、换一条连接都还在),不是某条连接的属性 —— 挂在这儿就等于说"没连上时问不到
  //    还有几条没发",而那恰恰是唯一需要问的时候。要数就直接 `import { size } from './outbox'`
  //    (待办那一屏就是这么做的)。
}

export function connect(
  auth: Auth,
  on: {
    state(s: ConnState): void
    /**
     * 一条广播。`seq` 是它的**全局序号**(补齐用的那个游标就是它)。
     *
     * ⚠️ 上层需要它是因为「历史打底」和「实时事件」之间要有一道精确的接缝:`butler.history`
     *    回包里带着"历史到哪个序号为止",序号不比它大的实时事件必须丢掉 —— `pushEvent`
     *    不幂等,同一条 tool start 折两遍会多出一张卡。拿"文字一样就算重复"去猜是不行的:
     *    同一句话说两次是常事。
     */
    event(channel: string, payload: unknown, seq: number): void
    /**
     * 补齐结束。`gap` 为真 = **中间确实丢了东西而且不知道丢了多少** —— 界面必须说出来。
     * 少画几条卡没人会发现,而"以为看到了全部"是这里最坏的失效。
     *
     * `count` 是服务端补了几帧。**诊断用,别拿它写文案** —— 它数的是广播帧
     * (`agent:event` 每个 tool start/delta/end 各一帧),不是"几条消息",对人不可解释。
     * 理由的完整版在 main.ts 的 `resumed` 那儿。
     */
    resumed?(info: { count: number; gap: boolean }): void
    /**
     * 发件箱倒完了(只在真有东西可倒时叫一次)。
     *
     * **界面必须说出来** —— 尤其 `stale`/`failed` 那两个数:那几句话是**没发出去**的,
     * 而"我以为发出去了"是这条链路上最坏的失效(同 `gap` 那条的理由)。
     */
    flushed?(r: FlushResult): void
  }
): Conn {
  let ws: WebSocket | null = null
  let state: ConnState = 'connecting'
  let closedByUs = false
  /** 已经确定被吊销 —— 从此**一次都不再连**(见 giveUp)。 */
  let revoked = false
  /** 排着的那次重连。要能取消:探出"被吊销"时它可能已经在等着了。 */
  let retry: number | undefined
  let backoff = 300
  let seq = 0
  /**
   * 最后收到的那个广播序号。**重连是一等路径,不是错误处理** —— iOS 会丢弃后台标签页,
   * 锁屏十分钟再打开就是一个全新页面,而这期间 agent 可能干完了一整轮活。
   *
   * 存 sessionStorage 而不是内存:页面被丢弃重建时内存没了,而**同一个标签页**恢复回来时
   * 它还在。刻意不用 localStorage —— 那是跨标签页共享的,两个标签页各自的游标混在一起
   * 只会让两边都补错。
   */
  const CURSOR = `selena.remote.seq.${location.origin}`
  const readCursor = (): number => {
    const v = Number(sessionStorage.getItem(CURSOR) ?? '0')
    return Number.isInteger(v) && v >= 0 ? v : 0
  }
  const writeCursor = (v: number): void => {
    try {
      sessionStorage.setItem(CURSOR, String(v))
    } catch {
      /* 无痕模式之类 —— 补齐失效,但连接照常 */
    }
  }
  const waiting = new Map<string, { ok(v: unknown): void; fail(e: Error): void }>()

  const setState = (s: ConnState): void => {
    state = s
    on.state(s)
  }

  /**
   * 这台手机不再被认了 —— **收摊,不重试**。
   *
   * 这条路是终点:清掉令牌(留着也没用,而且它已经是别人不认的凭据了)、取消排着的重连、
   * 把状态置成 unauthorized 让界面切回配对页。`revoked` 一旦为真,`open()` 和
   * 回前台那条路都会直接掉头 —— 不然锁屏再打开又会开一条注定被 401 的连接。
   */
  function giveUp(): void {
    if (revoked) return
    revoked = true
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
    clearAuth()
    try {
      ws?.close()
    } catch {
      /* 早就断了 */
    }
    setState('unauthorized')
  }

  /**
   * 断线之后问一句"我还算数吗"。
   *
   * **在线被吊销**走的是 4001(服务端 `dropDevice` 会当场掐断),这里管的是另一半:
   * 手机不在场的时候被吊销 —— 它回来时重连,握手被 401 拒,而浏览器只给 1006。
   * 那种情况下没有这次问询就是**永远退避重连**,屏幕上一句「断开了」,人以为是网不好。
   */
  async function probeRevoked(): Promise<void> {
    if (revoked || closedByUs) return
    if ((await checkToken(auth.token)) !== 'revoked') return
    if (closedByUs) return
    giveUp()
  }

  /**
   * 接一条新连接。**这个页面同时只许有一条** —— 这句话是这个文件里最贵的一条不变式。
   *
   * ⚠️ 为什么不是"多一条也无所谓":服务端按 **deviceId** 记 peer,推送发给该设备**全部活着的
   *    socket**(remote-server 的 `registerSocket`,那是对的 —— 一台手机开两个标签页,关掉
   *    一个不该把整台设备从扇出里摘掉)。所以一个页面里活着两条 = 同一条 `agent:event`
   *    被 `on.event` 喂两遍,而 `pushEvent` 不幂等:两条紫气泡、两句「已停止。」、
   *    两张同样的回话卡(工具卡和思考点因为自带按 id/live 的去重反而看着正常 ——
   *    2026-09-02 用户那张截图就是这个指纹)。
   *
   * ⚠️ 心跳救不了那条孤儿:它是**真活着**的 TCP 连接,协议级 pong 由手机的网络栈回,
   *    不需要页面里的 JS 参与,所以服务端的 `terminate()` 永远轮不到它 —— 它会一直重复到
   *    人手动刷页面。这也是"偶尔"的由来:踩上一次,那个页面此后**每一条**事件都是双份。
   *
   * ① **已经有一条在连/连着 ⇒ 直接掉头。** 承重的就是这一条。原来两条真实成因都由它挡住:
   *    · `visibilitychange` 那条路的判据曾是 `readyState !== OPEN`,而 **CONNECTING(0) 也满足**
   *      —— 自签证书 + ZeroTier 上握手要几百毫秒,回前台那一下正好落在这个窗口里;
   *    · `onclose` 排下的那次重连(退避最长 10 秒)**没人取消**,回前台立刻连上之后它照样到点。
   *
   * ② 顺手取消排着的那次重连。**⚠️ 这一句不是闸,它挡不住任何东西** —— 变异验证:删掉它
   *    13 条测试全绿,因为那次醒来会被①当场掉头。留着只为不给 iOS 留一个白醒的定时器;
   *    别把它读成第二道防线,更别哪天以为"有它就够了"而把①删掉。
   *
   * ③ 换连接前把旧那条的 handler **摘干净再 close**。①之后走到这儿的只有"旧的已经死了"这一种,
   *    但 `close()` 是异步的、`onmessage` 在 CLOSING 期间照样会响 —— 摘掉引用是唯一能保证
   *    "旧闭包不再往 `on.event` 里灌东西"的做法(这一条有测试:变异掉就红)。
   */
  function open(): void {
    // 吊销之后就别再来了;主动关掉之后排着的那次重连也在这儿掉头。
    if (revoked || closedByUs) return
    // ① 一条就够。
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return
    // ② 排着的那次不用再来了 —— 我们现在就在连。**这一句挡不住东西**(见上面 ②)。
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
    // ③ 旧那条(已经关了或正在关)从此和上层无关。
    if (ws) {
      const old = ws
      old.onopen = null
      old.onmessage = null
      old.onclose = null
      old.onerror = null
      try {
        old.close()
      } catch {
        /* 早就断了 */
      }
    }
    setState('connecting')
    // 令牌走子协议 —— 是**头**,不进 URL(见文件头 ③)。
    const sock = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`, ['selena.v1', `tok.${auth.token}`])
    ws = sock

    // ⚠️ 下面四个 handler 一律认**捕获的这条 `sock`**,不认外层那个 `ws`。原来 `onerror` 写的是
    //    `ws?.close()` —— 那是个可变引用:换过连接之后,旧那条的一次 error 会去关**新**那条
    //    (而它可能正好着)。捕获之后每个闭包只管得着自己那条,这一类"越界"在结构上就没有了。
    sock.onopen = () => {
      backoff = 300
      sock.send(JSON.stringify({ t: 'hello', proto: REMOTE_PROTO, since: readCursor() } satisfies RemoteClientMsg))
    }
    sock.onmessage = (e) => {
      let m: RemoteServerMsg
      try {
        m = JSON.parse(String(e.data)) as RemoteServerMsg
      } catch {
        return
      }
      // ⚠️ **`welcome` 不等于可以开始了**:服务端要等我们报完游标、把错过的补齐,才把这条
      //    连接接进扇出。真正的起点是 `resumed`(补齐和实时之间不能交叉 —— applyEvent 不幂等)。
      if (m.t === 'welcome') {
        if (!readCursor()) writeCursor(m.seq)
        return
      }
      if (m.t === 'resumed') {
        writeCursor(m.seq)
        setState('open')
        on.resumed?.({ count: m.count, gap: m.gap })
        // 发件箱在这儿倒出去 —— **`resumed` 才是真正可用的起点**,不是 `welcome`
        // (见上面那条注释:服务端要等我们报完游标、把错过的补齐,才把这条连接接进扇出)。
        // 在 `welcome` 就发的话,那几句会插在补齐的历史**中间**,时间线的顺序就乱了。
        void flushOutbox()
        return
      }
      if (m.t === 'ev') {
        writeCursor(m.seq)
        return on.event(m.channel, m.payload, m.seq)
      }
      if (m.t === 'res') {
        const w = waiting.get(m.id)
        if (!w) return
        waiting.delete(m.id)
        return m.ok ? w.ok(m.data) : w.fail(new Error(m.error))
      }
    }
    sock.onclose = (e) => {
      // 不是当前那条了(已经被 open() 摘掉/换掉)⇒ 它的死活跟界面无关,别据此改状态、
      // 更别据此再排一次重连(那正是"排着的那次没人取消"长出第二条 socket 的老路)。
      if (ws !== sock) return
      // 4001 = 电脑那边当场吊销了这台设备。这不是网络问题,重连一万次也没用。
      if (e.code === 4001) return giveUp()
      if (closedByUs) return setState('closed')
      setState('closed')
      // iOS 会在切后台时挂起 socket,所以重连是**一等路径**,不是错误处理。
      retry = window.setTimeout(open, backoff)
      backoff = Math.min(backoff * 2, 10_000)
      // ⚠️ 剩下的关闭码里**混着两件事**:1006 既是"网断了",也是"握手被 401 拒了"
      //    (浏览器不把 HTTP 状态码交给页面)。所以一边照常退避,一边去问一次 ——
      //    问出"被吊销"就把上面那次重连取消掉。顺序刻意是先排后问:探测要走一次
      //    网络往返,不该让正常的重连等它。
      void probeRevoked()
    }
    sock.onerror = () => sock.close()
  }

  open()

  // 回前台立刻重连,不等退避 —— 那几秒的"死界面"正是最影响手感的地方。
  //
  // ⚠️ 「该不该连」的判断**只在 `open()` 里**(revoked / closedByUs / 已经有一条了,三条)。
  //    这儿曾经自己也查一遍,于是同一条规矩有两处真值 —— 而变异验证当场证明那两处里有一处是
  //    白写的(删掉任意一处,测试全绿)。闸门放在唯一入口上,以后新增的重连触发点自动受它管。
  //
  // ⚠️ 这儿原来还带着 `ws?.readyState !== WebSocket.OPEN` 这半句,而 **CONNECTING(0) 也满足它**
  //    —— 自签证书 + ZeroTier 上握手要几百毫秒,回前台那一下正好落在那个窗口里,于是当场
  //    多造一条 socket(2026-09-02 那两条紫气泡的两条成因之一)。判据搬进 `open()` 之后
  //    这半句连写都不该写:它是同一条规矩的第二份真值。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    // 退避归零:人正看着屏幕,不该让他等完一轮 10 秒的退避。
    backoff = 300
    open()
  })

  /**
   * 把断线期间攒的那几句发出去(见 outbox.ts)。
   *
   * ⚠️ 里面那次 `request` 走的是**已经 OPEN 的连接**,所以不会再排回队列里去 ——
   *    真要在 flush 途中又断了,那一条会 reject 成 `failed` 被报出来,**不会**变成一条
   *    永远重发的循环。这一点是这段代码唯一容易写出死循环的地方。
   */
  async function flushOutbox(): Promise<void> {
    const r = await flush((op, arg) => request(op, arg, 10_000), Date.now())
    if (r.sent > 0 || r.dropped.length > 0) on.flushed?.(r)
  }

  /** 挂一个等回应的槽位。id 由我们发明,服务端只负责原样回。 */
  function expect(id: string, ms: number): Promise<unknown> {
    return new Promise((ok, fail) => {
      waiting.set(id, { ok, fail })
      setTimeout(() => {
        if (waiting.delete(id)) fail(new Error('等超时了'))
      }, ms)
    })
  }

  function request(op: RemoteOp, arg: unknown, ms: number): Promise<unknown> {
    if (ws?.readyState !== WebSocket.OPEN) {
      // 断线了 —— 你说的话进发件箱,连上就发(白名单极窄,逐条理由在 outbox.ts 头上)。
      // 排不上(队列满了)就照旧走回错误路径:满了还说"留着了"就是把话丢了还骗人。
      if (queueable(op) && enqueue(op, arg, Date.now())) return Promise.resolve(QUEUED)
      return Promise.reject(new Error('还没连上'))
    }
    const id = `q${++seq}`
    const p = expect(id, ms)
    ws.send(JSON.stringify({ t: 'req', id, op, ...(arg !== undefined ? { arg } : {}) } satisfies RemoteClientMsg))
    return p
  }

  return {
    state: () => state,
    // ⚠️ 这两处的 `as` 是 `Conn` 那两个泛型签名唯一的落地点 —— `request()` 回的是 `unknown`
    //    (线上来的 JSON),类型系统帮不上忙。断言只写在这儿,别往调用点上搬。
    ask: ((op: RemoteOp, arg?: unknown) => request(op, arg, 10_000)) as Conn['ask'],
    askSlow: ((op: RemoteOp, arg?: unknown) => request(op, arg, 60_000)) as Conn['askSlow'],
    transcribe: async (pcm) => {
      if (ws?.readyState !== WebSocket.OPEN) throw new Error('还没连上,这段话先留着')
      const sock = ws
      const id = `v${++seq}`
      // 等回应的槽位要**先挂**再发 —— 反过来的话,一段短录音的结果可能比 for 循环还早到。
      const p = expect(id, 120_000)
      sock.send(JSON.stringify({ t: 'voice-begin', id } satisfies RemoteClientMsg))
      // ⚠️ 分帧不是为了流式,是因为**单帧超过 ws 的 maxPayload 会掐断整条连接**(不是丢一帧)。
      for (let off = 0; off < pcm.byteLength; off += VOICE_FRAME_BYTES) {
        sock.send(pcm.slice(off, off + VOICE_FRAME_BYTES))
      }
      sock.send(JSON.stringify({ t: 'voice-end', id } satisfies RemoteClientMsg))
      const data = (await p) as { text?: string }
      return typeof data?.text === 'string' ? data.text : ''
    },
    close: () => {
      closedByUs = true
      if (retry !== undefined) clearTimeout(retry)
      retry = undefined
      ws?.close()
    }
  }
}
