// ─────────────────────────────────────────────────────────────────────────────
// RemoteHarnessClient —— 控制面侧的 driver:把「远程执行节点」伪装成一个就地 HarnessDriver。
// MAIN PROCESS ONLY(跑在 mac 控制面,不是 VM 里)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 它是 serve.ts(节点侧桥)的**严格镜像**,两半合起来就是 设计文档 §4 那条
// 「面向执行器的薄传输」:
//   · 本文件:把调用方对 `HarnessDriver`/`AgentSession` 的调用**编码成 ControlMsg** 发给节点,
//     把回来的 **NodeMsg 解码**成事件/返回值/状态,喂回调用方。
//   · serve.ts:反过来,把 ControlMsg 翻成对节点内真 driver 的调用,把结果编码成 NodeMsg 送回。
//
// 对调用方(agent-ipc / runTurn)而言,它和就地的 `ClaudeCodeDriver` **接口等价** —— 这正是
// §5.1 #2 那条硬前提的兑现:控制面只认 driver.ts 的中立接口,「会话在本机还是在 colima 里跑」
// 变成注册表里挑哪个 driver,主路径一行不改。
//
// ── 一条连接,多路复用多段会话 ─────────────────────────────────────────────────────
// 一个 RemoteHarnessClient = 一条到节点的 ws 连接,`createSession` 可开多段(每个 tab 一段),
// 全走这一条连接。所以:
//   · 会话状态按 `runId` 分桶(`sessions`);
//   · 异步调用的相关性 id `cid` 是**连接级**单调计数(result 只带 cid、不带 runId,见 transport.ts),
//     `pending` 也在连接级按 cid 配对,顺带记住它属于哪个 runId(会话结束时好把在飞的调用拒掉)。
//
// ── 同步 getter 靠缓存(跨进程只能这样)────────────────────────────────────────────
// sessionId()/currentEffort()/currentUltra()/currentMode()/rawLog() 是**同步**的,但真值在 VM 里。
// 节点主动推 `state`(diff 后的几个字段)和 `raw-log`(整份快照),本文件缓存下来,同步 getter
// 读缓存。初值从 `config` 播种(effort/ultra/mode 播 config 里的),让第一拍就有合理值,随后被
// 推送刷新。`state.mode` 还多做一件事:它变了就往渲染层广播一次 tab-options(见那个 case)。
//
// ── fail-closed 三处(和节点侧对称,安全红线)──────────────────────────────────────
//  1. 收到 `permission-request`:转给 `handlers.requestPermission`;它 resolve 就回该 decision,
//     **reject / 会话已 abort 就回 deny**。找不到会话也回 deny(别让节点那侧永远挂着等)。
//  2. 收到 `answer-request`:同理,异常路径回 `{kind:'cancel'}`。
//  3. `end()` / `dispose()`:abort 会话信号(在飞的权限卡 handler 收到 abort)、拒掉在飞的异步调用。
//
// ⚠️ 一个已知的**收窄**(非缺陷,记在这防误读):节点侧若因 VM 内**回合被打断**而放弃某张权限卡,
//    当前传输没有「撤回权限请求」的 NodeMsg —— 控制面这侧的对话框只会在**会话 end** 时随信号消失,
//    不会随单次 interrupt 消失。功能正确性与 fail-closed 不受影响(节点那侧早已本地 deny 并继续);
//    要做到「interrupt 即撤卡」需给 transport 加一条 permission-withdraw,归 H4e/后续细化。

import { coerceNodeMsg, type ControlMsg } from './transport'
import { askpassFromNode } from './wire-askpass'
import { AUTH_EXPIRED_TEXT, LOGIN_GUIDANCE, authExpiredTextForEngine, gatewayAuthText } from '../agent-helpers'
import { clearRunBusy } from '../run-busy'
import { clearBgWork } from '../bg-work'
// 「档位在渲染层之外被改了」的既有广播通道(手机远程改档位走的也是它)。远程会话里模型自己
// 调 EnterPlanMode/ExitPlanMode 换工作方式时,控制面靠它把新档位送到 composer 的选择器上。
import { noteRemoteTabOptions } from '../phone-tab-options'
import { isWritesLostNotice } from '../agent-translate'
import { notifyWritesLostAfterEnd } from '../writes-lost-notify'
import type { HostExecContext, HostExecRunner, HostRunController, HostSyncPhase, HostTermIo, HostTermTab } from './host-exec'
import type { HostAuditGuard, HostExecResult } from '../../shared/host-exec'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from './driver'
import type { AgentEvent } from '../../shared/agent-events'
import type {
  AccountUsage,
  ContextBreakdown,
  AgentAnswer,
  AgentEffort,
  AgentMode,
  ForkResult,
  ModelChoice,
  PermissionDecision,
  RawLogEntry,
  RewindPreview,
  RewindResult,
  SideAnswer
} from '../../shared/agent'
import type { Harness, HarnessCaps } from '../../shared/harness'
import { emptyPermRules } from '../../shared/perm-rules'
import type { GatePerms } from '../permission-core'

/** 控制面把一条(已 JSON-可序列化的)ControlMsg 送给节点。底层是 ws.send(JSON.stringify(msg))。 */
export interface ControlTransport {
  send: (msg: ControlMsg) => void
}

/** createRemoteHarnessClient 的产物:注册用的 driver + 喂入站 NodeMsg + 断线收尾。一条 ws 连接配一个。 */
export interface RemoteHarnessClient {
  /** 注册进 harness registry 的 driver —— 对调用方等价于就地 driver。 */
  driver: HarnessDriver
  /** 喂一条**已 JSON.parse** 的入站消息(来自节点)。内部 coerce,认不出即丢。 */
  handle: (raw: unknown) => void
  /**
   * 连接断开时调:所有会话 fail-closed 收尾(报错事件 + abort 信号 + 拒在飞调用)。
   *
   * `reason` = **为什么断的**,给得出就给(承载层从 `connect()` 抛的错里拿,见
   * `remote-connection.ts`)。给不出时那条 notice 只能说"断开了" —— 那句话既不说原因也不说
   * 下一步,是 2026-09-03「VM 没启动却报别的错」那件事里最后一段。`text` 是人话,`detail`
   * 是机器原文(分工见 shared/agent-events.ts 那段)。
   */
  dispose: (reason?: { text: string; detail?: string }) => void
}

interface RemoteSession {
  runId: string
  handlers: SessionHandlers
  /**
   * 节点上的项目路径(`config.cwd`)。**宿主执行通道派生验证镜像路径的唯一输入** ——
   * 刻意在这里记住,而不是让节点在 `host-exec-request` 里带上来:那条消息来自被 agent 直接
   * 驱动的一侧,让它自报 cwd 等于让 agent 挑要同步/要 `--delete` 的目录(§6.6)。
   */
  cwd: string
  /** 这段会话用的是网关账号时的服务地址(`config.gatewayAccount`)。认证出错的话据此改指那把密钥,见 stampEngine。 */
  gatewayUrl: string | undefined
  /** 这段会话属于哪个项目。只用来给底部面板那个 tab 归组,**不参与任何判定**。 */
  projectId: string
  /** 合好的工具名单:开会话那份,之后每次 `setPermissions` 换掉。节点收到的也是它。 */
  perms: GatePerms
  /** 会话级信号:end() 时 abort,让在飞的权限卡/提问 handler 收到 abort。 */
  abort: AbortController
  /**
   * 在飞的宿主执行,每条一把闸。**必须和会话信号分开**:界面上那个「停止」按钮走的是
   * `interrupt()`(停 VM 里的回合),而它**停不了跑在这台 mac 上的子进程** —— 不额外掐,
   * 一条 `npm run dev` 会一直跑到 15 分钟墙钟为止,人按了停止却看着风扇继续转(§6.4)。
   */
  hostExecAborts: Set<AbortController>
  /** 同步 getter 的缓存,由 `state` 推送 diff 更新;初值从 config 播种。 */
  state: { sessionId: string | null; effort: AgentEffort | undefined; ultra: boolean; mode: AgentMode | undefined }
  /** rawLog 缓存,由 `raw-log` 推送整份替换。 */
  rawLog: RawLogEntry[]
  /** 节点说那头的进程没了(`state.alive: false`)。这段会话从此只等着被重建。 */
  dead: boolean
  /** 建它时给的 resume:死了重建时,节点还没报过 session id 就接这一段。 */
  resume?: string
}

interface Pending {
  runId: string
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  /** 节点回了 `ack{cid}`:把超时放到 `CALL_ACK_EXTENDS_TO` 那一档。只有慢调用有。 */
  onAck?: () => void
}

// ── 控制请求的超时(2026-08-27,设计文档 §3.3 / P2 拍板项 3)────────────────────
//
// 在这之前 `call()` **一个计时器都没有**:发出去之后只等三件事之一 —— 节点回 `result`、
// 会话 end、连接 dispose。三件都不发生(节点里那段活卡住了、ws 半死不活但 OS 还没判定断开)
// 时,那个 promise **永远挂着**。表现是界面上那颗按钮一直转,而没有任何一条日志说出了什么事。
//
// 为什么现在才加:P2 之前 `call` 上最慢的一条也就是 `get-usage`,几百毫秒的量级;
// 回退接上之后,`rewind` 实测要 **7.7–8.4 秒**(大头在 CLI 算 diff,VM 里更慢),
// "还没回来"和"永远不会回来"第一次真的分不开了。
//
// ⚠️ 一个常数套住所有类型两头都错:定在 30s 会让一次正常的回退在 VM 慢一点时被判死,
//    定在 90s 会让一次 `set-model` 卡住时界面转一分半。所以按类型分。
/** 回退那一档:节点侧自己 60s abort(node/rewind.ts),这里留足余量在它之后。 */
const REWIND_CALL_MS = 90_000
/** 其余控制请求:换模型/换 effort/取用量这些,该在秒级回来。 */
const DEFAULT_CALL_MS = 30_000

/** 调用方自己 abort 掉的那一种拒绝 —— 和超时/节点报错分开认,界面不该把它画成失败。 */
class CallCancelled extends Error {
  constructor() {
    super('已取消。')
    this.name = 'CallCancelled'
  }
}

const CALL_TIMEOUT_MS: Partial<Record<ControlMsg['t'], number>> = {
  rewind: REWIND_CALL_MS,
  'rewind-preview': REWIND_CALL_MS
}

/**
 * 两段式超时的第二段:节点回了 `ack` 之后放到多长。第一段仍是上面那张表(缺省 30s)。
 *
 * 侧问为什么要两段:答一句要多久取决于模型和上下文(实测 haiku 0.6–1s,opus 带长上下文能到
 * 几十秒),CLI 自己的死线是 660s。一段式只能二选一 —— 定 30s 会把正常的慢回答判死;定 11 分钟
 * 则老节点(不认这条、整条丢掉)会让人对着转圈干等 11 分钟。ack 把这两件事分开问。
 */
const SIDE_ANSWER_MS = 690_000
const CALL_ACK_EXTENDS_TO: Partial<Record<ControlMsg['t'], number>> = {
  'side-question': SIDE_ANSWER_MS
}

// ── 技能内容分帧(A+B,2026-09-03)──────────────────────────────────────────────
//
// 两个上限一起管住一帧的大小,两个都必须留在 node/entry.ts 的 `MAX_PAYLOAD`(16 MiB)之下:
//  · 按字节:6 MiB base64 —— 留了 10 MiB 余量给 JSON 转义(base64 字母表里没有需要转义的字符,
//    所以实际膨胀只来自 `{"sha":"…","b64":"…"}` 那点框架开销,余量足够)。
//  · 按条数:512 块 —— 和 transport.ts 的 `MAX_BLOBS_PER_FRAME` 对齐。超了节点会**整帧丢掉**,
//    而那是静默的(这条帧没有 cid,回不了错),所以发送侧必须自己不越线。
const SKILLS_FRAME_B64_BYTES = 6 * 1024 * 1024
const SKILLS_FRAME_MAX_BLOBS = 512

/**
 * 超时时说什么。
 *
 * ⚠️⚠️ **绝不许说"回退失败了"** —— 我们不知道它失败没失败。超时只证明「这次没等到回话」,
 *      而节点那侧那个 CLI 很可能**已经把文件改回去了**(它自己 60s 才 abort,而且 abort 也
 *      拦不住已经落盘的那一半)。说成"失败"会让人再点一次,那是在一份已经被还原过的工作区上
 *      再还原一次。所以这里只说事实 + 下一步怎么确认。
 *
 * ⓘ `rewind-preview` 是干跑,它不写盘 —— 那一支照实说"没改任何东西",别跟着吓人。
 */
function callTimeoutMsg(t: ControlMsg['t'], harnessId: string, acked = false): string {
  if (t === 'side-question') {
    return acked
      ? `侧问等了 ${Math.round(SIDE_ANSWER_MS / 60_000)} 分钟没等到回答,已放弃。`
      : `节点「${harnessId}」没认这条侧问 —— 多半是它上面的节点程序版本旧了,重新部署节点包之后再试。`
  }
  if (t === 'rewind') {
    return `这次回退没等到节点「${harnessId}」的回话。VM 上的文件**可能已经改了** —— 刷一下文件树看看,再决定要不要重来。`
  }
  if (t === 'rewind-preview') {
    return `这次回退预览没等到节点「${harnessId}」的回话(预览是干跑,没改任何东西)。稍后再试一次。`
  }
  if (t === 'stop-task') {
    // 同 rewind 那条:超时 ≠ 没停。CLI 真停了会推一条 stopped,那一行自己会翻状态。
    return `停止请求没等到节点「${harnessId}」的回话 —— 任务可能已经停了,看那一行的状态有没有变。`
  }
  return `没等到节点「${harnessId}」的回话(${t})。`
}

export function createRemoteHarnessClient(opts: {
  harness: Harness
  /** 这个远程 harness 声明的能力矩阵(如 COLIMA_NODE_CAPS)。静态、按引擎,UI 据此降级。 */
  caps: HarnessCaps
  transport: ControlTransport
  /**
   * 这条记录**此刻**叫什么。改名不断连接,而 `harness` 是建连接那一刻的快照 —— 给人看的话里用快照
   * 会报一个设置页里已经找不到的名字。缺席 / 记录没了 ⇒ 退回快照上的名字。
   */
  harnessName?: () => string | undefined
  /**
   * 宿主执行通道的 runner(`main/harness/host-exec.ts`)。**缺席 = 这条通道整个不存在** ——
   * 发给节点的 `config.hostExec` 会是 false(它连工具都不注册),真收到请求也回 `caps-off`。
   *
   * 注入而不是在这里 new:runner 要知道 ssh 坐标和"这台 mac 上有哪些项目目录",那都是
   * registry 那一层的知识;remote-client 只管把 wire 请求接到它身上。
   */
  hostExec?: HostExecRunner
  /**
   * 查/停一路已经转到后台的宿主执行。**和 `hostExec` 同进同出** —— 缺席时节点侧那两个工具
   * 不注册(见 headless-query-driver 传给 createHostExecMcpServer 的第三个参数)。
   */
  hostRunCtl?: HostRunController
  /**
   * 宿主执行的输出落点:**底部那个终端面板**(`host-term.ts` 里的真身)。缺席 ⇒ runner
   * 降级到 child_process,人看不到实时输出,但命令照跑、结果照回。
   */
  hostTerm?: HostTermIo
  /** 底部面板多了一路时叫一声(渲染层照着 push 一条 dockRun)。 */
  announceHostTab?: (tab: HostTermTab) => void
  announceHostSync?: (info: HostSyncPhase & { runId: string; command: string }) => void
  /**
   * 宿主执行的**流式输出**(给人看的那一路,§4.3)。给 agent 的是 `code` + `tail`,不是这个。
   * 缺席 = 不往界面推(命令照跑,结果照回)。
   *
   * ⚠️ 走 pty 那条路**不会**用它 —— 输出直接进面板了,再广播一份是同一段字重复两遍。
   *    它今天只服务降级路径(没有窗口时)。
   */
  onHostExecOutput?: (info: { runId: string; requestId: string; chunk: string }) => void
}): RemoteHarnessClient {
  const { harness, caps, transport, harnessName, hostExec, hostRunCtl, hostTerm, announceHostTab, announceHostSync, onHostExecOutput } = opts
  const send = (msg: ControlMsg): void => transport.send(msg)

  const sessions = new Map<string, RemoteSession>()
  const pending = new Map<string, Pending>()
  /**
   * B(2026-09-03):**这条连接上**已经送过内容的技能 blob(sha256 小写 hex)。
   *
   * 它和节点侧那个进程级 blob 缓存(node/skill-blob-cache.ts)是**同一件事的两半**,生命期
   * 天然对齐 —— 这个 client 一个连接一份、节点进程一份,进程死了连接必断、这张表跟着这个
   * client 一起没。所以不需要任何握手或版本号来对账:
   *   · 第 1 段会话:archify 的 192 块全发一遍(≈ 9.24 MiB base64,切成几帧)
   *   · 第 2 段起  :一块都不发,`create` 里只有几十 KB 的清单
   *
   * 唯一会失准的方向是「我以为送过、节点其实没有」(/tmp 被清、LRU 淘汰、那一帧被 coerce 丢掉)。
   * 节点装配时发现缺块会回一条 `skills-missing`,我们据此把那些 sha 从这张表里划掉 —— 下一段
   * 会话自动补送。反方向(我以为没送、其实有)只是白发一遍,不会错。
   */
  const sentShas = new Set<string>()
  let cidSeq = 0
  // cid 必须过 transport 的 isCorrelationId(/^[A-Za-z0-9_-]{1,32}$/);`c<n>` 恒满足。
  const nextCid = (): string => `c${++cidSeq}`

  /**
   * 发一个异步方法并等 result(按 cid 配对)。会话不存在/已结束 → 立即拒,不发 wire。
   * 超时按消息类型分档(见上面 `CALL_TIMEOUT_MS`)。
   */
  const call = <T>(
    runId: string,
    make: (cid: string) => ControlMsg,
    /**
     * 调用方的取消把手。abort ⇒ 这边立即以 `CallCancelled` 拒掉,并把 `cancel(cid)` 造出的那条
     * 消息发给节点(让它也停下来,别替没人听的调用继续烧)。只有侧问用。
     */
    abort?: { signal: AbortSignal; cancel: (cid: string) => ControlMsg }
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (!sessions.has(runId)) {
        reject(new Error('会话已结束。'))
        return
      }
      if (abort?.signal.aborted) {
        reject(new CallCancelled())
        return
      }
      const cid = nextCid()
      const msg = make(cid)
      let acked = false
      const arm = (ms: number): ReturnType<typeof setTimeout> => {
        const t = setTimeout(() => {
          // ⚠️ **先把 pending 里那格摘掉**。不摘的话,晚到的 `result` 会去 resolve 一个已经被拒的
          //    promise —— 那一下本身是空操作(promise 只落定一次),但 `pending` 里留着的那格会一直
          //    占着 cid,而更糟的是下一个人看这段代码时会以为"晚到的回包还救得回来"。摘掉之后
          //    `case 'result'` 里那句 `if (!p) return` 就是唯一的、明确的答案:这一趟已经作废了。
          if (!pending.delete(cid)) return
          off()
          reject(new Error(callTimeoutMsg(msg.t, harness.id, acked)))
        }, ms)
        // 这把计时器不该拖着进程不退(Electron 退出时最长会被它按住 90 秒)。
        t.unref?.()
        return t
      }
      let timer = arm(CALL_TIMEOUT_MS[msg.t] ?? DEFAULT_CALL_MS)
      const onAbort = (): void => {
        if (!pending.delete(cid)) return
        clearTimeout(timer)
        reject(new CallCancelled())
        if (abort && sessions.has(runId)) send(abort.cancel(cid))
      }
      const off = (): void => abort?.signal.removeEventListener('abort', onAbort)
      abort?.signal.addEventListener('abort', onAbort, { once: true })
      const ext = CALL_ACK_EXTENDS_TO[msg.t]
      pending.set(cid, {
        runId,
        // ⚠️ 两条出口都得 clearTimeout:正常回包和 `endSession` 拒掉在飞调用,都从这儿走。
        resolve: (v: unknown) => {
          clearTimeout(timer)
          off()
          resolve(v as T)
        },
        reject: (err: Error) => {
          clearTimeout(timer)
          off()
          reject(err)
        },
        ...(ext
          ? {
              onAck: () => {
                if (acked) return
                acked = true
                clearTimeout(timer)
                timer = arm(ext)
              }
            }
          : {})
      })
      send(msg)
    })

  /** 拆一段会话:abort 信号、拒掉它在飞的异步调用、发 end 给节点。幂等。 */
  const endSession = (runId: string): void => {
    const s = sessions.get(runId)
    if (!s) return
    sessions.delete(runId)
    s.abort.abort()
    for (const ac of s.hostExecAborts) ac.abort()
    s.hostExecAborts.clear()
    for (const [cid, p] of pending) {
      if (p.runId === runId) {
        pending.delete(cid)
        p.reject(new Error('会话已结束。'))
      }
    }
    send({ t: 'end', runId })
    // ⚠️ 这条路**不止**被控制面主动拆会话时调到——节点报 fatal、连接断开 `dispose()` 一并
    //    收尾、重复 create 先清旧会话,这几条都只走这儿,不会经过 ipc-context.ts 那几处
    //    `session.end()` 调用点。没有任何活着的 Query 能再发 `busy:false`/空的 `bg-tasks`
    //    收尾了,这是唯一还能清掉控制面那两张全局表(手机「进行中」靠它们)的地方。
    clearRunBusy(runId)
    clearBgWork(runId)
  }

  /** 掐掉这段会话在这台 mac 上还没跑完的宿主执行(进程组会被 SIGTERM→SIGKILL)。 */
  const abortHostExecs = (s: RemoteSession): void => {
    for (const ac of s.hostExecAborts) ac.abort()
    s.hostExecAborts.clear()
  }

  /**
   * 宿主执行(以及查/停)那一侧要的上下文。两条入口共用,免得哪天只给其中一条加了字段 ——
   * 那种漂移的症状是"用 run_on_host 时输出进面板,用 check 时查不到",而根本不会有人往
   * "两处各写了一份 ctx"上想。
   *
   * `signal`:执行那条给的是**这一次执行自己的**闸(会话 end / interrupt 都掐得到它);
   * 查/停那条给会话级的 —— 它是一次读,没有要掐的东西。
   */
  const hostExecCtx = (s: RemoteSession, requestId: string, signal?: AbortSignal): HostExecContext => ({
    runId: s.runId,
    requestId,
    ask: (req) => s.handlers.requestPermission(req, s.abort.signal),
    signal: signal ?? s.abort.signal,
    perms: () => s.perms,
    nodeDir: s.cwd,
    projectId: s.projectId,
    ...(hostTerm ? { term: hostTerm } : {}),
    ...(announceHostTab ? { announceTab: announceHostTab } : {}),
    ...(announceHostSync ? { announceSync: announceHostSync } : {}),
    ...(onHostExecOutput
      ? { onOutput: (chunk: string) => onHostExecOutput({ runId: s.runId, requestId, chunk }) }
      : {}),
    // P3·B 族(§7.4):和 N 注入器(`node/headless-query-driver.ts` 那条 askpass 协议)共用
    // 同一个 `requestAskpassPassword` 控制面入口 —— 两边要的都是"向用户要一个密码",
    // 没有理由再接一条线。缺席(老客户端)= watchPty 的提示符探测检测到了也问不出去,
    // fail-silent,见 HostExecContext.requestAskpassPassword 的注释。
    ...(s.handlers.requestAskpassPassword ? { requestAskpassPassword: s.handlers.requestAskpassPassword } : {}),
    // 审计(§6.5)走 notice 事件:它**真的进这段会话的记录**,而且人当场看得见。
    // 不写 `s.rawLog`—— 那是节点推来的快照的缓存,下一条 `raw-log` 就把我们写的抹了。
    // ⚠️ 两个参数分工不同,别把它们合成一个:`line` 是给**日志**的机器串(命令全文、
    //    ISO 时间戳),`guard` 是给**人**的那一面(一句人话 + 几个字段)。给了 guard 就用它
    //    画一张 `noticeKind:'guard'` 的小卡,没给就退回原来那行纯文本 —— 后者现在只剩
    //    「不带结构的老调用方」这一种可能(host-exec 里该带的七处都带了)。
    audit: (line: string, guard?: HostAuditGuard) => {
      if (guard) console.log(line) // 结构化那档:机器串仍然留痕,只是不进时间线
      s.handlers.onEvent({
        kind: 'notice',
        runId: s.runId,
        level: guard?.level ?? 'info',
        text: guard?.what ?? line,
        ...(guard ? { noticeKind: 'guard' as const } : {}),
        ...(guard?.meta?.length ? { meta: guard.meta } : {})
      })
    }
  })

  const makeAgentSession = (s: RemoteSession): AgentSession => ({
    send: (prompt, images) => {
      if (!sessions.has(s.runId)) return // 已结束:丢弃(同本地 end 后 send 被忽略)
      send({ t: 'send', runId: s.runId, prompt, ...(images ? { images } : {}) })
    },
    interrupt: () => {
      // 先掐本机的,再去停 VM 里的回合:顺序无所谓对错,但**一个都不能漏**。
      abortHostExecs(s)
      return call<void>(s.runId, (cid) => ({ t: 'interrupt', runId: s.runId, cid }))
    },
    setModel: (model) =>
      call<void>(s.runId, (cid) => ({ t: 'set-model', runId: s.runId, cid, ...(model !== undefined ? { model } : {}) })),
    setEffort: (effort, ultracode) =>
      call<void>(s.runId, (cid) => ({ t: 'set-effort', runId: s.runId, cid, effort, ultracode })),
    setFast: (fast) => call<void>(s.runId, (cid) => ({ t: 'set-fast', runId: s.runId, cid, fast })),
    setMode: (mode) =>
      call<void>(s.runId, (cid) => ({ t: 'set-mode', runId: s.runId, cid, ...(mode !== undefined ? { mode } : {}) })),
    // 设置页改了工具名单 → 推给节点(它手里是 create 那一刻的快照)。本文件**保持纯净**:名单
    // 由调用方(ipc-context 的订阅)读 model-config 后传进来,这儿不 import 任何 electron/mac 存储。
    setPermissions: (rules) => {
      s.perms = rules
      return call<void>(s.runId, (cid) => ({ t: 'set-perms', runId: s.runId, cid, permissions: rules }))
    },
    // MCP 开关(P4,§6.5.3/§6.5.5)。本文件**保持纯净**——和 setPermissions 同一条纪律:
    // `wireServers` 由调用方(agent-ipc.ts)在 `enabled:true` 时现算好传进来(那边才够得着
    // main/mcp.ts 的密钥店),这儿只管把它原样塞进 wire,不 import 任何 electron/mac 存储。
    setMcp: (id, enabled, _allOverrides, wireServers) =>
      call<void>(s.runId, (cid) => ({ t: 'set-mcp', runId: s.runId, cid, id, enabled, ...(wireServers ? { servers: wireServers } : {}) })),
    // 控制面拿它决定"续轮还是重建"(见 agent-ipc 的 runTurn)。两种死法:
    //   · 表里没有:已经被 endSession 拆过(隧道断 → dispose、节点发来 fatal、或者调用方自己 end 过);
    //   · 还在表里、但节点说那头的进程没了(`state.alive`):连接通着,光看表看不出来。
    // 重建走同名 runId 的 createSession,旧的那份两头都会先拆掉。
    // ⚠️ 比的是**这一份** s,不是 runId:同名重建之后,旧对象不能因为新的那份在表里就算活着。
    isAlive: () => sessions.get(s.runId) === s && !s.dead,
    resumeId: () => s.state.sessionId ?? s.resume,
    sessionId: () => s.state.sessionId,
    currentEffort: () => s.state.effort,
    currentUltra: () => s.state.ultra,
    currentMode: () => s.state.mode,
    getUsage: () => call<AccountUsage | null>(s.runId, (cid) => ({ t: 'get-usage', runId: s.runId, cid })),
    supportedModels: () => call<ModelChoice[] | null>(s.runId, (cid) => ({ t: 'supported-models', runId: s.runId, cid })),
    // 契约是「绝不抛」:老节点不认这两条 → 丢弃 → 这边超时,翻成 null / 一句拒绝。
    getContextUsage: () =>
      call<ContextBreakdown | null>(s.runId, (cid) => ({ t: 'context-usage', runId: s.runId, cid })).catch((err: unknown) => {
        console.warn('[remote] 上下文分项没测到:', err instanceof Error ? err.message : String(err))
        return null
      }),
    stopTask: (taskId) =>
      call<{ ok: boolean; error?: string }>(s.runId, (cid) => ({ t: 'stop-task', runId: s.runId, cid, taskId })).catch(
        (err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) })
      ),
    askSide: (question, history, signal) =>
      call<SideAnswer>(
        s.runId,
        (cid) => ({ t: 'side-question', runId: s.runId, cid, question, ...(history.length ? { history } : {}) }),
        signal ? { signal, cancel: (cid) => ({ t: 'side-cancel', runId: s.runId, cid }) } : undefined
      ).catch(
        (err: unknown): SideAnswer =>
          err instanceof CallCancelled
            ? { ok: false, error: '已取消。', cancelled: true }
            : { ok: false, error: err instanceof Error ? err.message : String(err) }
      ),
    rawLog: () => s.rawLog,
    rewind: (userMessageId) =>
      call<RewindResult>(s.runId, (cid) => ({ t: 'rewind', runId: s.runId, cid, userMessageId })),
    rewindPreview: (userMessageId) =>
      call<RewindPreview>(s.runId, (cid) => ({ t: 'rewind-preview', runId: s.runId, cid, userMessageId })),
    fork: (upToMessageId, title, before) =>
      call<ForkResult>(s.runId, (cid) => ({
        t: 'fork',
        runId: s.runId,
        cid,
        upToMessageId,
        ...(title !== undefined ? { title } : {}),
        ...(before ? { before: true as const } : {})
      })),
    end: () => endSession(s.runId)
  })

  /**
   * 把这段会话要用、但**这条连接上还没送过**的技能内容切成 `skills-blobs` 帧发出去。
   *
   * 切帧的判据是 **base64 后的长度**,不是原始字节数 —— 撞上限的是 ws 帧,而 ws 帧上装的是
   * base64(见 node/entry.ts 的 `MAX_PAYLOAD`)。
   *
   * 一块比整帧预算还大的怎么办?**照发,自己占一帧**:这一层不做取舍。上游 mcp.ts 已经按
   * `SKILLS_WIRE_FILE_MAX_BYTES`(8 MiB 原始)把过秤,那儿是唯一该说"这个文件太大"的地方,
   * 而且它说了会记进 `skipped` 让人看见。在这儿再悄悄丢一次,就又变成本轮要修的那个病。
   */
  const sendSkillBlobs = (blobs: Record<string, string> | undefined): void => {
    if (!blobs) return
    let batch: Array<{ sha: string; b64: string }> = []
    let batchLen = 0
    const flush = (): void => {
      if (batch.length === 0) return
      send({ t: 'skills-blobs', blobs: batch })
      // 记账在**发出之后**:send 抛了就不记,下一段会话会重发(宁可多发一遍,不能记成已送)。
      for (const b of batch) sentShas.add(b.sha)
      batch = []
      batchLen = 0
    }
    for (const [sha, b64] of Object.entries(blobs)) {
      if (sentShas.has(sha)) continue
      // 先 flush 再放:保证"每帧至多一块超大的"而不是"超大的挤在别人后面把帧撑爆"。
      if (batch.length > 0 && (batchLen + b64.length > SKILLS_FRAME_B64_BYTES || batch.length >= SKILLS_FRAME_MAX_BLOBS)) flush()
      batch.push({ sha, b64 })
      batchLen += b64.length
    }
    flush()
  }

  const createSession = (config: SessionConfig, handlers: SessionHandlers): AgentSession => {
    const runId = config.runId
    // 撞同名 runId = 重启(和节点侧 openSession 对称):先拆旧的。
    if (sessions.has(runId)) endSession(runId)
    const s: RemoteSession = {
      runId,
      handlers,
      cwd: config.cwd,
      gatewayUrl: config.gatewayAccount?.baseUrl,
      projectId: config.projectId ?? '',
      perms: config.permissions ?? emptyPermRules(),
      abort: new AbortController(),
      hostExecAborts: new Set(),
      // mode 和 effort 同样从 config 播种 —— 这一条还额外承担去抖:节点开会话时会把 mode 全量
      // 推一次,播种过就 diff 得掉,不会在"什么都没变"时白广播一次 tab-options(见下面 `state`)。
      state: { sessionId: null, effort: config.effort, ultra: config.ultracode ?? false, mode: config.mode },
      rawLog: [],
      dead: false,
      ...(config.resume ? { resume: config.resume } : {})
    }
    sessions.set(runId, s)
    // ⚠️ **必须在 `create` 之前**:节点是按帧到达顺序处理的(ws over TCP,有序),把缺的 blob
    //    先灌进它的缓存,处理到 `create` 时装配才拿得到内容。这就是全部的时序保证 —— 没有握手、
    //    没有回执,因为加一次往返会把今天同步的 createSession 拖成异步(见 transport.ts 那段)。
    const { skillBlobs, ...rest } = config
    sendSkillBlobs(skillBlobs)
    // 宿主执行通道的**唯一开关判定点**:能力位开着 **且** 真注入了 runner。节点自己无从知道
    // 这台 mac 上的用户设置,所以结论必须由控制面在 create 时填进去(§6.7)。
    // 两个条件都要:能力位开着但没 runner 时,节点会注册一个必然回 `caps-off` 的工具 ——
    // 她会一直试、一直失败,而失败原因("没接上")在她那侧看不出来。
    //
    // `skillBlobs` 被解构掉了:内容走上面那几帧,`create` 里只留 `skills` 那份清单。留着的话
    // 一是白占 wire(几 MiB base64 会撞上 entry.ts 的 MAX_PAYLOAD),二是给了个"内容还能从这条
    // 路进来"的假出口 —— 节点侧压根不读它。
    send({ t: 'create', config: { ...rest, hostExec: caps.hostExec === true && hostExec !== undefined } })
    return makeAgentSession(s)
  }

  const driver: HarnessDriver = {
    harness,
    capabilities: () => caps,
    createSession
  }

  /**
   * 「这件事出在**哪台机器**上」—— 只有控制面答得出,所以在事件入口处补上。
   *
   * ── 为什么必须补 ────────────────────────────────────────────────────────────────
   * 节点侧的翻译层(`agent-translate.ts`,VM 里那份 bundle 跑的是同一份代码)不知道自己在这台
   * mac 的引擎表里叫什么 id,于是它发出来的 `auth-required` 和那句「我把登录窗口打开了」都是
   * **按本机口径**写的。控制面照原样往上送的后果是 2026-09-03 用户撞上的那一串:VM 里没登录
   * → 渲染层弹**这台 mac** 的登录框 → 那个框登的是 mac 那份凭据,登上了 VM 里的会话照旧失败;
   * 而当前项目在 VM 上时,那个框连启动都启动不了(见 terminal.ts 那段)。
   *
   * 两件事一起补,少一件都不够:
   *  · `auth-required` 盖上 `harnessId` —— 渲染层据此**不弹** mac 的登录框,只指路(agent-events.ts
   *    那一格上写了判据);
   *  · 那句正文换成点名到台的版本 —— 信号只决定弹什么,屏幕上那句话才是人真正读的东西。
   *
   * ⚠️ 正文的判据是**和常量逐字相等**,不是正则:那句话是我们自己发的一个常量
   *    (`AUTH_EXPIRED_TEXT`),相等就一定是它;模型自己写出来的话不会一字不差地撞上,
   *    所以这里不会误改模型说的内容(那正是 `isAuthExpiredText` 上面那段 ⚠️ 反复强调的口径)。
   *
   * 会话用的是网关账号(`gatewayUrl` 有值)时,被拒的是那把密钥,哪台机器的 Claude 登录都救不了:
   * 正文改指密钥,`auth-required` 不往上送(返回 null)。新版节点自己就这么做,这里兜的是还没更新的节点。
   * 只对 Claude 这么做:别的引擎不弹登录框,只在用那台节点的项目里挂一条横幅,点进去的节点卡上登录和密钥都能改。
   */
  const stampEngine = (event: AgentEvent, gatewayUrl: string | undefined): AgentEvent | null => {
    const authText = gatewayUrl ? gatewayAuthText(gatewayUrl) : authExpiredTextForEngine(harnessName?.() ?? harness.name)
    if (event.kind === 'auth-required') return gatewayUrl && (event.runtime ?? 'claude-code') === 'claude-code' ? null : { ...event, harnessId: harness.id }
    if (event.kind === 'assistant-text' && event.text === AUTH_EXPIRED_TEXT) return { ...event, text: authText }
    // 认证失败的另一种形态走的是 `result.summary`(错误进了 `result.errors`,见 agent-translate
    // 那两处)。同一个理由要换:那句话开头就是"你电脑上的 Claude Code"。
    if (event.kind === 'result' && event.summary === LOGIN_GUIDANCE)
      return { ...event, summary: authText }
    return event
  }

  const handle = (raw: unknown): void => {
    const msg = coerceNodeMsg(raw)
    if (!msg) return // 认不出:整条丢掉,不猜。

    switch (msg.t) {
      case 'event': {
        // 斜杠命令的冷启动兜底(commands-cache)已经挪到 ipc-context 的事件包装层统一按引擎 id 记(评审 2-1)。
        const owner = sessions.get(msg.event.runId)
        if (owner) {
          const stamped = stampEngine(msg.event, owner.gatewayUrl)
          if (stamped) owner.handlers.onEvent(stamped)
        }
        // 会话已经拆了(标签关了)节点才报上来的"会话记录没存下来":CLI 只在退出时说这件事
        // (见 agent-translate 的 session_writes_lost 那支),节点那边 abort 先给 2 秒让它自己退,
        // 所以这条会在 end 之后才到。对话里已经没处显示,改发通知 —— 其余迟到事件照旧丢掉。
        else if (isWritesLostNotice(msg.event)) notifyWritesLostAfterEnd(msg.event)
        return
      }
      case 'permission-request': {
        const req = msg.request
        const s = sessions.get(req.runId)
        const reply = (decision: PermissionDecision): void =>
          send({ t: 'permission-reply', runId: req.runId, requestId: req.requestId, decision })
        if (!s) {
          // 没有会话:fail-closed 回 deny,别让节点那侧永远挂着等回复。
          reply({ behavior: 'deny', message: '会话不存在。' })
          return
        }
        void s.handlers
          .requestPermission(req, s.abort.signal)
          .then((decision) => reply(decision))
          .catch(() => reply({ behavior: 'deny', message: '已停止。' }))
        return
      }
      case 'answer-request': {
        const q = msg.question
        const s = sessions.get(q.runId)
        const reply = (answer: AgentAnswer): void =>
          send({ t: 'answer-reply', runId: q.runId, requestId: q.requestId, answer })
        if (!s) {
          reply({ kind: 'cancel' })
          return
        }
        void s.handlers
          .requestAnswer(q, s.abort.signal)
          .then((answer) => reply(answer))
          .catch(() => reply({ kind: 'cancel' }))
        return
      }
      case 'askpass-request': {
        // P2(N 注入器):节点在 VM 里批了一条 Bash、真调了 SUDO_ASKPASS helper 要密码。
        // fail-closed 同 permission-request/answer-request:没有会话 / 没接这个 handler /
        // handler 异常,一律落回 `password: null`(= 这次 sudo 调用按用户取消处理),
        // 不让节点那侧的 socket 连接永远挂着等。
        //
        // 卡片画的是重建过的那份,不是节点发来的原样(理由见 wire-askpass.ts 文件头)。
        const info = askpassFromNode(msg.info, harness)
        const { runId, requestId } = msg.info
        const s = sessions.get(runId)
        const reply = (password: string | null): void =>
          send({ t: 'askpass-reply', runId, requestId, password })
        if (!info || !s || !s.handlers.requestAskpassPassword) {
          reply(null)
          return
        }
        void s.handlers
          .requestAskpassPassword(info, s.abort.signal)
          .then((password) => reply(password))
          .catch(() => reply(null))
        return
      }
      case 'host-exec-request': {
        // ⚠️ 这是**反方向**的一条:节点(被 agent 直接驱动)请这台 mac 动手。所以这里的每一步
        //    都按"对面不可信"写 —— 载荷里只取 `command`/`why`,cwd 用我们自己记的 `s.cwd`。
        const reply = (result: HostExecResult): void =>
          send({ t: 'host-exec-reply', runId: msg.runId, requestId: msg.requestId, result })
        const s = sessions.get(msg.runId)
        if (!s) {
          // 没有会话:fail-closed,别让节点那侧永远挂着等(同 permission-request 的处理)。
          reply({ ok: false, code: null, error: 'spawn-failed', tail: '会话不存在。' })
          return
        }
        if (!hostExec) {
          // 没注入 runner = 这条通道在这个控制面上根本没接。诚实报 caps-off,不假装在跑。
          reply({ ok: false, code: null, error: 'caps-off', tail: '这个控制面没有启用宿主执行通道。' })
          return
        }
        // 这一条自己的闸:会话 end 会 abort 它,界面上按「停止」(→ interrupt)也会。
        const hxAbort = new AbortController()
        if (s.abort.signal.aborted) hxAbort.abort()
        else s.abort.signal.addEventListener('abort', () => hxAbort.abort(), { once: true })
        s.hostExecAborts.add(hxAbort)
        const doneWith = (result: HostExecResult): void => {
          s.hostExecAborts.delete(hxAbort)
          reply(result)
        }
        void hostExec(
          {
            command: msg.command,
            ...(msg.why ? { why: msg.why } : {}),
            ...(msg.background === true ? { background: true } : {}),
            // 透传就好,**别在这儿判**:runner 那侧会 coerce 一次(认不出落回 refresh),
            // 而这条消息的形状已经过了 `coerceNodeMsg` 的信封校验。
            ...(msg.sync !== undefined ? { sync: msg.sync } : {}),
            ...(msg.artifacts?.length ? { artifacts: msg.artifacts } : {})
          },
          hostExecCtx(s, msg.requestId, hxAbort.signal)
        )
          .then((result) => doneWith(result))
          .catch((err: unknown) =>
            // runner 自己炸了也必须回一条 —— 不回,节点那侧的 tool_use 会挂到天荒地老
            // (§10.1:in-process MCP 工具调用被空闲钟豁免)。
            doneWith({
              ok: false,
              code: null,
              error: 'spawn-failed',
              tail: `宿主执行没能完成:${err instanceof Error ? err.message : String(err)}`
            })
          )
        return
      }
      case 'host-run-ctl': {
        // 查/停后台那一路。**刻意不进 `hostExecAborts`**:那张表是"这一回合被停时要掐掉的东西",
        // 而查一次输出根本没有要掐的进程;更要紧的是后台那一路的命根子在面板那边,不在这一回合。
        const reply = (result: HostExecResult): void =>
          send({ t: 'host-exec-reply', runId: msg.runId, requestId: msg.requestId, result })
        const s = sessions.get(msg.runId)
        if (!s) {
          reply({ ok: false, code: null, error: 'spawn-failed', tail: '会话不存在。' })
          return
        }
        if (!hostRunCtl) {
          reply({ ok: false, code: null, error: 'caps-off', tail: '这个控制面没有启用宿主执行通道。' })
          return
        }
        void hostRunCtl(msg.op, msg.handle, hostExecCtx(s, msg.requestId))
          .then((result) => reply(result))
          .catch((err: unknown) =>
            reply({
              ok: false,
              code: null,
              error: 'spawn-failed',
              tail: `没能查到那一路的状态:${err instanceof Error ? err.message : String(err)}`
            })
          )
        return
      }
      case 'ack':
        pending.get(msg.cid)?.onAck?.()
        return
      case 'result': {
        const p = pending.get(msg.cid)
        if (!p) return // 未知/已落定的 cid:丢
        pending.delete(msg.cid)
        if (msg.ok) p.resolve(msg.value)
        else p.reject(new Error(msg.error))
        return
      }
      case 'state': {
        const s = sessions.get(msg.runId)
        if (!s) return
        // 缺席 = 别动缓存(同节点侧 diff 推送的语义)。
        if (msg.sessionId !== undefined) s.state.sessionId = msg.sessionId
        if (msg.effort !== undefined) s.state.effort = msg.effort
        if (msg.ultra !== undefined) s.state.ultra = msg.ultra
        if (msg.alive === false) s.dead = true
        if (msg.mode !== undefined && msg.mode !== s.state.mode) {
          // 工作方式在**节点那侧**变了 —— 唯一会这样的是模型自己调 EnterPlanMode/ExitPlanMode
          // (用户点的那条路是控制面先发 `set-mode`,回来这一拍只是确认)。界面上那个选择器
          // 只认用户的点击,不补这一下就会一直显示旧档(用户 2026-10-04 报的就是这个)。
          //
          // 走 `noteRemoteTabOptions` 而不是自己 broadcast:那是"档位在渲染层之外被改了"
          // 既有的唯一通道(手机远程改档位走的也是它),连"没有窗口时攒存根、下次开窗认领"
          // 这半边行为都一并复用 —— 本机那条的落点见 agent.ts 的 canUseTool。
          s.state.mode = msg.mode
          noteRemoteTabOptions({ id: msg.runId, mode: msg.mode })
        }
        return
      }
      case 'raw-log': {
        const s = sessions.get(msg.runId)
        if (s) s.rawLog = msg.entries
        return
      }
      case 'fatal': {
        const s = sessions.get(msg.runId)
        if (!s) return
        // 没有对应的 AgentEvent:翻成一条 notice(error)让 UI 报人话,再 busy:false 解锁输入框。
        //
        // ⚠️ `msg.error` 是节点那侧 `errText(e)` 压出来的**机器串**(多半是英文),2026-08-29 之前
        //    它被原样当成 `text` 发出去 —— 于是对话里躺着一句没有上下文的英文,和用户那次
        //    「界面只有一句 Request timed out」是同一类。人话归 `text`,机器串归 `detail`
        //    (折叠在「详情」里),两者的分工见 agent-events.ts 上那段。
        s.handlers.onEvent({
          kind: 'notice',
          runId: msg.runId,
          level: 'error',
          text: '这段会话在执行节点那边出错了,已经断开 —— 再发一句会自动重连。',
          detail: msg.error
        })
        s.handlers.onEvent({ kind: 'busy', runId: msg.runId, busy: false, turnEnd: true })
        endSession(msg.runId)
        return
      }
      case 'skills-missing': {
        // 节点装配技能时发现缓存缺块。把这些 sha 从「本连接已送过」里划掉 —— **只改记账,
        // 不当场补发**:这段会话已经在跑了,补进去的内容它也不会再读(技能只在 create 那一刻
        // 装配一次)。下一段会话的 sendSkillBlobs 会自然把它们带上,这就是自愈的全部。
        for (const sha of msg.shas) sentShas.delete(sha)
        console.warn(`[harness] 执行节点报了 ${msg.shas.length} 块技能内容没收到,已标记为待补发。`)
        return
      }
      default: {
        // 穷尽 union:漏一种 case 编译期就红(同 serve.ts 的 never 兜底)。
        const _exhaustive: never = msg
        void _exhaustive
        return
      }
    }
  }

  const dispose = (reason?: { text: string; detail?: string }): void => {
    for (const runId of [...sessions.keys()]) {
      const s = sessions.get(runId)
      if (s) {
        s.handlers.onEvent({
          kind: 'notice',
          runId,
          level: 'error',
          text: reason?.text ?? '与执行节点的连接断开了。',
          ...(reason?.detail ? { detail: reason.detail } : {})
        })
        s.handlers.onEvent({ kind: 'busy', runId, busy: false, turnEnd: true })
      }
      endSession(runId)
    }
  }

  return { driver, handle, dispose }
}
