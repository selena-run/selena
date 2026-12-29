// 主进程 ⇄ 插件宿主进程(utilityProcess)之间的线格式。两侧都 import 这一份。
//
// 只有两种往返:
//   · 宿主 → 主进程 `req`:插件调 Selena 的 API(`ctx.secrets.get(...)`)。**走这个插件自己的专线**
//     (`init` 时每个插件一条 MessagePort,见 PluginToMain),主进程按「从哪条线来的」认人、再按能力
//     判放不放(capabilities.ts),在同一条线上回 `res`。
//   · 主进程 → 宿主 `call`:主进程调插件(`host.ping`,以及第 2 期起插件注册的 handler:`tool.call`、
//     `integration.section` …,见下面 CALL_*)。宿主回 `res`。
// 两个方向各用各的 id 计数,不会撞:`res` 是回给**发起方**的,发起方只认自己发过的 id。
//
// 另有两种单向消息(主进程 → 宿主,不回):
//   · `event`:核心事件推给某个插件(第 2 期只有 `tasks.changed`,带新快照 —— 宿主里那份待办镜像靠它保鲜)。
//     **顺序有保证**:主进程在待办写盘的同一拍里发,早于那次 `tasks.update` 的 `res`,所以插件 await 完
//     update 时本地镜像已经是新的。
//   · `cancel`:撤销一个还没回的 `call`(会话里中止了工具调用)。宿主把那次调用的 AbortSignal 打掉。
//
// ⚠️ 身份:`req` 里**没有** plugin 字段,主进程只认专线。共用的 parentPort 上谁都能发(插件拿得到
//    `process.parentPort`),所以那上面只走宿主自己的控制消息(ready / activating / log / child …),
//    主进程收到 `req` 一律丢掉(optimization-review-2026-12-22 §2 的 0-2:以前按消息里自报的 id 认人,
//    一个插件一行 postMessage 就能借别的插件的能力、拿它 `secrets.get` 的明文)。
//    专线的另一端只在宿主的闭包里,插件按公开 API 够不着。**防不住的**:同一个进程里有意改写
//    EventEmitter / MessagePort 原型去截别人的端口 —— 那是蓄意的恶意代码,要防得一插件一进程;
//    这和「装了就是信任」一致(§4.3):能力闸约束的是按契约写的插件,不是沙箱。

import type { PluginCapability } from '../../shared/plugins'

/** 宿主要加载的一个插件。顺序 = 激活顺序(依赖在前),主进程排好。 */
export interface HostPluginSpec {
  id: string
  version: string
  /** 插件目录(绝对路径)。 */
  dir: string
  /** 入口(绝对路径)。 */
  main: string
  /** `userData/plugin-data/<id>/`,插件自己的落盘目录。卸载插件时**不删**。 */
  storagePath: string
  capabilities: PluginCapability[]
  /** 依赖。主进程已保证它们都排在前面;其中任何一个 activate 失败,宿主就跳过这一个(不连锁 require)。 */
  requires: string[]
}

export type MainToHost =
  /** 随消息转交 `plugins.length` 条专线的宿主端,顺序和 `plugins` 一一对应(见 HostProc.postInit)。 */
  | { t: 'init'; apiVersion: string; plugins: HostPluginSpec[] }
  /** 回 `activating`:主进程已经记下「正在加载谁」,宿主可以 require 了。 */
  | { t: 'go'; plugin: string }
  | { t: 'call'; id: number; plugin: string; method: string; params: unknown }
  | { t: 'event'; plugin: string; name: string; payload: unknown }
  | { t: 'cancel'; id: number }
  | { t: 'shutdown' }

export type HostToMain =
  | { t: 'ready' }
  /**
   * 马上要 require + activate 这个插件。宿主**等主进程回 `go` 才真加载**:postMessage 是异步的,
   * 插件在 require 当场 abort 的话,单向发出去的这条会跟着进程一起丢,崩溃就归不了因。
   * 多一个来回(本机 IPC,亚毫秒级)换「崩在谁身上一定知道」。
   */
  | { t: 'activating'; plugin: string }
  | { t: 'activated'; plugin: string; ok: true }
  | { t: 'activated'; plugin: string; ok: false; error: string; detail?: string }
  /** 这一轮 init 里的插件全部处理完(成功或失败)。 */
  | { t: 'settled' }
  | { t: 'res'; id: number; ok: true; value: unknown }
  | { t: 'res'; id: number; ok: false; error: string }
  | { t: 'log'; plugin: string | null; level: 'info' | 'warn' | 'error'; text: string }
  /** shutdown 处理完,马上退出。 */
  | { t: 'bye' }
  /** 插件起了一个子进程 / 它退了。主进程记账,宿主退出后收掉剩下的(host-children.ts)。 */
  | { t: 'child'; pid: number; group: boolean; plugin: string | null }
  | { t: 'child-exit'; pid: number }

/** 插件专线:宿主 → 主进程。没有 plugin 字段 —— 是谁由线决定。 */
export type PluginToMain = { t: 'req'; id: number; method: string; params: unknown }
/** 插件专线:主进程 → 宿主。 */
export type MainToPlugin = { t: 'res'; id: number; ok: true; value: unknown } | { t: 'res'; id: number; ok: false; error: string }

/** 专线的一端。生产是 MessagePortMain 包一层(host-process.ts / host-entry.ts),单测是进程内的假管道。 */
export interface LinePort<In, Out> {
  post(msg: Out): void
  onMessage(cb: (msg: In) => void): void
  close(): void
}

/** 宿主自己认的 `call` 方法(不进插件)。带 `host.` 前缀,和 IPC 通道名(CH)不是一回事。 */
export const HOST_PING = 'host.ping'

/** 主进程调插件注册的 handler(第 2 期)。宿主按方法名找那个插件注册过的函数,没注册就回错。 */
export const CALL_TOOL = 'tool.call'
export const CALL_TOOL_DESCRIBE = 'tool.describe'
export const CALL_SECTION = 'integration.section'
export const CALL_SETTINGS = 'integration.settings'
export const CALL_LAYER = 'integration.layer'
export const CALL_ACTION = 'integration.action'
/** 秘书简报那排快捷按钮里属于插件的一颗被点了(`ctx.actions.chips`)。 */
export const CALL_CHIP = 'chip.run'
/** 秘书调度器到点跑插件的一条后台任务(`ctx.jobs.register`)。 */
export const CALL_JOB = 'job.run'
/** 退出 Selena 前跑插件登记的 `ctx.onQuit` 回调。 */
export const CALL_QUIT = 'quit.run'
/** 插件登记的账号接入方式:拉目录 / 拉用量 / 登录(`ctx.accounts.register`)。 */
export const CALL_ACCOUNT = 'account.run'
/** 关注条目上一颗 `run` 按钮被按了:`{ run, item }`(item 是插件自己的原始条目 id)。回 `{ ok, error? }`。 */
export const CALL_ATTENTION_RUN = 'attention.run'
/** 按钮最长等多久 —— 人在等着看结果。 */
export const ATTENTION_RUN_TIMEOUT_MS = 20_000
/** 对账卡算之前现拉证据(`ctx.evidence.provide`):`{ from, to }`(ISO)。回 `{ items, notes }`。 */
export const CALL_EVIDENCE_PROVIDE = 'evidence.provide'
/** 单个插件最多等多久(核心那边所有提供者合计也是 8 秒封顶)。 */
export const EVIDENCE_PROVIDE_TIMEOUT_MS = 8_000
/** 活动采样器问前台是谁(`ctx.foreground.provide`):无参。回 `{ app, bundleId?, tab? }` 或 null。 */
export const CALL_FOREGROUND = 'foreground.sample'
/**
 * 最多等多久。正常一两秒内回来;第一次读某个浏览器时 macOS 弹「自动化」授权框,osascript 会挂到人点完 ——
 * 插件那头给 90 秒,这里多留 10 秒余量。等的时候采样器自己的 busy 闸让掉那几跳,不会堆积。
 */
export const FOREGROUND_TIMEOUT_MS = 100_000
/** 用户在面板里按了「发送」,核心把插件起草的那条草稿交回插件发:`{ draft, text }`。回 `{ ok, where?, hint?, error? }`。 */
export const CALL_DRAFT_SEND = 'drafts.send'
/** 发一条草稿最长等多久 —— 人按着按钮在等。 */
export const DRAFT_SEND_TIMEOUT_MS = 30_000
/** 拉目录 / 用量最长等多久(实测有网关的用量接口要 9~10 秒才收完一个近 1MB 的响应体)。 */
export const ACCOUNT_FETCH_TIMEOUT_MS = 30_000
/** 登录入口最长等多久 —— 插件多半在里面 `await terminal.open(…)`,人在终端里慢慢操作。 */
export const ACCOUNT_LOGIN_TIMEOUT_MS = 15 * 60_000
/** 一条插件后台任务最长跑多久(超时算失败;不然调度器那把「正在跑」的锁永远不放)。 */
export const JOB_RUN_TIMEOUT_MS = 10 * 60_000
/** 退出时等所有插件的 onQuit 合计最多多久 —— 和核心等模拟器关机同一个数。 */
export const QUIT_HOOKS_BUDGET_MS = 10_000
/**
 * 插件面板(`ctx.panels`)。都带 `panel`(面板 id);除 APPLIES 外还带 `instance`(`<面板 id>@<项目 id>`),
 * SHOW / RENDER / ACTION 另带 `project` —— 宿主里还没有这个实例就当场建(插件进程重启过的话它是空的)。
 */
/** `{ panel, project }` → `{ fit: 'yes' | 'no' | 'manual' | 'unknown', reason? }`。 */
export const CALL_PANEL_APPLIES = 'panel.applies'
/** 这三个不等插件的异步回调跑完就回。 */
export const CALL_PANEL_SHOW = 'panel.show'
export const CALL_PANEL_HIDE = 'panel.hide'
export const CALL_PANEL_CLOSE = 'panel.close'
/** → `{ card }`;上一次还没画完回 `{ busy: true }`。 */
export const CALL_PANEL_RENDER = 'panel.render'
/** `{ …, action, input: { dialogId?, values, input } }` → IntegActionResult。 */
export const CALL_PANEL_ACTION = 'panel.action'
/** 判断和取卡最长等多久。 */
export const PANEL_TIMEOUT_MS = 5_000
/** 停插件时等它的面板收尾(onHide / onClose)最多多久。整个宿主一共只有 3 秒,不能让一个插件占满。 */
export const PANEL_CLOSE_TIMEOUT_MS = 500
/** 一个插件最多几个面板。 */
export const PANELS_PER_PLUGIN = 4

/** 插件 chip 多久没回就判失败。音乐那类要连蓝牙耳机,脚本自己就给到 40s。 */
export const CHIP_TIMEOUT_MS = 60_000

/** 事件名(主进程 → 宿主的 `event`)。 */
export const EVENT_TASKS_CHANGED = 'tasks.changed'
/** 窗口焦点变了(`{focused}`)。只发给声明了 `events` 的插件。 */
export const EVENT_APP_FOCUS = 'app.focus'
/** 电脑锁屏 / 解锁(`{locked}`)。只发给声明了 `events` 的插件。 */
export const EVENT_SCREEN_LOCK = 'screen.lock'
/** `ctx.events.on` 认的事件名。加一个 = 一条公开 API(方案 §4.3),按插件实际要订阅的来加。 */
export const PLUGIN_EVENTS = [EVENT_TASKS_CHANGED, EVENT_APP_FOCUS, EVENT_SCREEN_LOCK] as const

/** `llm.ask` 的超时:缺省 / 上限。 */
export const LLM_ASK_DEFAULT_TIMEOUT_MS = 60_000
export const LLM_ASK_MAX_TIMEOUT_MS = 180_000

/** `agent.read` 的超时:缺省 / 上限。它要自己翻代码,比 `llm.ask` 长得多。 */
export const AGENT_READ_DEFAULT_TIMEOUT_MS = 5 * 60_000
export const AGENT_READ_MAX_TIMEOUT_MS = 15 * 60_000
/** 会话在看什么(`{ run, text }`),只发给开它的那个插件。不是公开事件,不进 PLUGIN_EVENTS。 */
export const EVENT_AGENT_PROGRESS = 'agent.progress'

/** activate() 多久没返回就判失败。宿主进程里一个插件卡住不能拖住后面的。 */
export const ACTIVATE_TIMEOUT_MS = 10_000
/** shutdown 时每个 deactivate() 最多等多久。退出不能被一个插件拖住。 */
export const DEACTIVATE_TIMEOUT_MS = 2_000
/** 主进程等宿主回一个 `call` 的上限。 */
export const CALL_TIMEOUT_MS = 30_000
