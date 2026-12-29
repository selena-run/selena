// 设置页「检测」一个外部引擎 CLI 的结果(多引擎 R3,§4.5)。两端共用的纯类型。
// `hint` 是给人看的整句话(含安装 / 升级命令),渲染层原样显示,不自己拼。

export type EngineDetect =
  /** 没找到二进制。 */
  | { state: 'missing'; hint: string }
  /** 找到了,但 `--version` 跑不起来或输出认不出。 */
  | { state: 'broken'; path: string; error: string }
  /** 版本低于最低要求:不让开会话。 */
  | { state: 'old'; path: string; version: string; min: string; hint: string }
  | { state: 'ok'; path: string; version: string }

/**
 * 外部引擎 CLI **自己的**登录状态(多引擎方案 §4.7)。只问 CLI,不读它的凭据文件。
 * 登录归 CLI 管,Selena 只显示状态、代跑它的登录命令。
 */
export type EngineLogin =
  /** 命令行没装,谈不上登录。`hint` 同 EngineDetect 的 missing。 */
  | { state: 'no-cli'; hint: string }
  | { state: 'out' }
  /** `subscription` = 订阅登录;false = 登着,但是 API key 之类(按量计费,不是订阅额度)。`via` 给人看。 */
  | { state: 'in'; via: string; subscription: boolean }
  /** 没问出来(跑不起来 / 输出认不出)。不许猜成「没登录」。 */
  | { state: 'unknown'; error: string }

/** 代跑一次登录命令的结果。`login` 是跑完之后重新问的状态 —— 成没成只看它,不看终端的退出码。 */
export interface EngineLoginRun {
  message: string
  login: EngineLogin
}

/** 执行节点上装一个引擎的命令行:进行中 / 最近一次。 */
export type EngineInstall = { phase: 'installing' } | { phase: 'done'; version: string } | { phase: 'failed'; error: string }

/** 执行节点上一种引擎的命令行现在什么样(节点 RPC `engine.status`)。登录说的是**那台机器上**的登录。 */
export interface NodeEngineStatus {
  detect: EngineDetect
  login: EngineLogin
  /** 在那台机器的终端里跑哪条命令登录;没装 → null。 */
  loginCommand: string[] | null
  /** 节点这次启动以来装过没有;没装过 → null。 */
  install: EngineInstall | null
}

/** 问一台执行节点上那个引擎的状态 / 让它装的回答。问不到时是一句能照着查的话。 */
export type NodeEngineAnswer =
  | { ok: true; status: NodeEngineStatus }
  /** `offline` = 节点没连着(只看一眼的那种问法不会去把它叫起来)。 */
  | { ok: false; why: string; offline?: true }
