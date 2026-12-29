// ─────────────────────────────────────────────────────────────────────────────
// mac 侧的 ws 承载层 —— 把一条真 WebSocket 连接接到 RemoteHarnessClient 的 ControlTransport 上。
// MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// remote-client.ts 刻意**不拥有**连接:它只要一个 `transport.send`,并要有人把入站帧喂给
// `handle(raw)`、断线时喊一声 `dispose()`。这个文件就是那「有人」——真正拨出去的 ws 客户端:
//
//   · 先跑 `connect()` 拿到 `{url, token}`(colima 那条是「起 SSH 隧道 + 等节点 health」,**异步**);
//     拿到后拨 `ws://<url>` 带 `Authorization: Bearer <token>`(节点侧 entry.ts 握手就认这一步)。
//   · connect 还没落定之前发出的 ControlMsg **先缓冲**(buildDriver 同步返回 driver、调用方立刻
//     背靠背发 create/send,而隧道/连接是异步的);ws open 后一次性 flush,之后直发。
//   · 每条入站帧 `JSON.parse` 后喂 `client.handle`(认不出的由 client 内部丢弃)。
//   · connect 失败 / close / error → `client.dispose()`(每段会话 fail-closed:notice+busy:false+
//     endSession)+ 通知调用方 `onDead`(让 registry 驱逐缓存,下次惰性重连)。只跑一次。
//
// 应用层永远是 HTTP/WS;这条 ws 底下是走 SSH 隧道(colima-node.ts)还是直连(colima 网络地址),
// 本文件**完全不知道**——它只认 `connect()` 吐出来的 `url`。换承载方式不改这里(设计文档 H4g)。

import { WebSocket as WsClient } from 'ws'
import { createRemoteHarnessClient } from './remote-client'
import type { ControlMsg } from './transport'
import { HarnessConnectError, type HarnessDriver } from './driver'
import type { Harness, HarnessCaps } from '../../shared/harness'
import type { HostExecRunner, HostRunController, HostSyncPhase, HostTermIo, HostTermTab } from './host-exec'

/** ws 客户端的最小面(真 `ws` 满足;测试可塞假的驱动 open/message/close/error)。 */
export interface WsLike {
  on(event: 'open' | 'message' | 'close' | 'error', listener: (arg?: unknown) => void): void
  send(data: string): void
  close(): void
}

/** 按 url+token 造一条 ws 客户端。默认用真 `ws`;单测注入假的。 */
export type WsFactory = (url: string, token: string) => WsLike

const defaultWsFactory: WsFactory = (url, token) =>
  new WsClient(url, { headers: { Authorization: `Bearer ${token}` } }) as unknown as WsLike

/** connectRemoteHarness 的产物:注册用 driver + 主动断开。 */
export interface RemoteConnection {
  /** 注册进 registry 的 driver —— 对调用方等价于就地 driver。连接异步起、buildDriver 同步拿。 */
  driver: HarnessDriver
  /** 主动断开(app 退出 / 驱逐时调):关 ws + 每段会话 fail-closed。幂等。 */
  close: () => void
}

export function connectRemoteHarness(opts: {
  harness: Harness
  /** 这台远程 harness 的能力矩阵(如 COLIMA_NODE_CAPS)。 */
  caps: HarnessCaps
  /**
   * 拿到承载地址 + 令牌。**异步**:colima 那条要先起 SSH 隧道并等节点 health。
   * 抛错 = 连不上,统一走 fail-closed(缓冲的 create 对应会话被 notice+busy:false 收尾)。
   */
  connect: () => Promise<{ url: string; token: string }>
  /** 连接彻底断开 / 连不上时回调(registry 据此驱逐缓存 → 下次惰性重连)。只调一次。 */
  onDead?: () => void
  /** 注入 ws 工厂(单测用);缺省用真 `ws`。 */
  wsFactory?: WsFactory
  /** 这条记录此刻的名字(改名不断连接)。原样透传给 client。 */
  harnessName?: () => string | undefined
  /** 宿主执行通道的 runner。原样透传给 client;缺席 = 这条通道不存在(见 remote-client 那处注释)。 */
  hostExec?: HostExecRunner
  /** 查/停后台那一路。原样透传;和 `hostExec` 同进同出。 */
  hostRunCtl?: HostRunController
  /** 宿主执行的输出落点(底部终端面板)。原样透传;缺席 ⇒ runner 降级到 child_process。 */
  hostTerm?: HostTermIo
  /** 多了一路 pty 时叫一声。原样透传。 */
  announceHostTab?: (tab: HostTermTab) => void
  /** 同步那一步的进展(pty 起来之前那段黑洞)。原样透传。 */
  announceHostSync?: (info: HostSyncPhase & { runId: string; command: string }) => void
  /** 宿主执行的流式输出(降级路径那一半)。原样透传。 */
  onHostExecOutput?: (info: { runId: string; requestId: string; chunk: string }) => void
}): RemoteConnection {
  const {
    harness,
    caps,
    connect,
    onDead,
    wsFactory = defaultWsFactory,
    harnessName,
    hostExec,
    hostRunCtl,
    hostTerm,
    announceHostTab,
    announceHostSync,
    onHostExecOutput
  } = opts

  let open = false
  let gone = false
  let ws: WsLike | null = null
  // ws open 之前的出站帧先攒着(create/send 同步先到,隧道/连接还没就绪)。
  const outbuf: ControlMsg[] = []

  const rawSend = (msg: ControlMsg): void => {
    const w = ws
    if (open && w) {
      try {
        w.send(JSON.stringify(msg))
      } catch {
        // 发失败(连接正在塌)→ 由 close/error 走 onGone 收尾,这里静默。
      }
    } else {
      outbuf.push(msg)
    }
  }

  const client = createRemoteHarnessClient({
    harness,
    caps,
    transport: { send: rawSend },
    ...(harnessName ? { harnessName } : {}),
    ...(hostExec ? { hostExec } : {}),
    ...(hostRunCtl ? { hostRunCtl } : {}),
    ...(hostTerm ? { hostTerm } : {}),
    ...(announceHostTab ? { announceHostTab } : {}),
    ...(announceHostSync ? { announceHostSync } : {}),
    ...(onHostExecOutput ? { onHostExecOutput } : {})
  })

  // 连接彻底没了(connect 失败 / close / error;ws 会先 error 再 close,故加 gone 闸门只跑一次)。
  //
  // `reason` 只有 `connect()` 那条路给得出(它手上有"为什么连不上");ws 半路 close/error 那两条
  // 没有,照旧只能说"断开了"。
  const onGone = (reason?: { text: string; detail?: string }): void => {
    if (gone) return
    gone = true
    client.dispose(reason) // 每段会话:notice(error)+busy:false+endSession + 拒在飞调用
    onDead?.()
  }

  // 先起承载(异步),再拨 ws。connect 抛 = 连不上 → fail-closed。
  connect()
    .then(({ url, token }) => {
      if (gone) return // 还没连上就已被 close():别再拨
      const w = wsFactory(url, token)
      ws = w
      w.on('open', () => {
        open = true
        for (const m of outbuf.splice(0)) {
          try {
            w.send(JSON.stringify(m))
          } catch {
            // 同 rawSend:塌了就等 onGone。
          }
        }
      })
      w.on('message', (data) => {
        let msg: unknown
        try {
          msg = JSON.parse(String(data))
        } catch {
          return // 非 JSON:丢(节点只会发 JSON;脏字节不猜)
        }
        client.handle(msg)
      })
      // ⚠️ 包一层,别把 close/error 的事件参数当成 `reason` 递进去 —— 那会让一条 ws 错误对象
      //    冒充"给人看的那句话",直接印进对话里。
      w.on('close', () => onGone())
      w.on('error', () => onGone())
    })
    .catch((err: unknown) => {
      // 起隧道 / 等 health 失败。**原因要送到人眼前**,不能只进日志 —— 2026-09-03 用户实测:
      // colima VM 停着时,对话里只有一句「与执行节点的连接断开了。」,而"去把那台 VM 启动"
      // 这个唯一的下一步躺在 console.error 里没人看得见。
      const e = err instanceof Error ? err : new Error(String(err))
      console.error('[harness] 连不上执行节点:', e.message)
      onGone(
        e instanceof HarnessConnectError
          ? // 我们自己写的那句人话(含点名到台的修法)——原样进对话正文。
            { text: e.message, ...(e.detail ? { detail: e.detail } : {}) }
          : // 机器串:人话归 text、原文归 detail(agent-events.ts 上那段的分工)。
            { text: '连不上这台节点,这段会话没起来 —— 原话在「详情」里。', detail: e.message }
      )
    })

  const close = (): void => {
    // 先标 gone,免得 ws.close() 触发的 close 事件又跑一遍 dispose(dispose 幂等,但省一趟);
    // 也让还没落定的 connect().then 看到 gone 后不再拨 ws。
    const already = gone
    gone = true
    try {
      ws?.close()
    } catch {
      // 忽略:要的是尽量关掉。
    }
    if (!already) client.dispose()
  }

  return { driver: client.driver, close }
}
