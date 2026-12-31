// ─────────────────────────────────────────────────────────────────────────────
// 引擎描述表(R4)—— 每种运行时一份**纯数据**描述,所有「这是哪个引擎」的入口都读这张表。
// ─────────────────────────────────────────────────────────────────────────────
//
// 来源:设计文档 §4.1。
//
// 为什么要一张表:加一个引擎原来要改 `HarnessRuntime` 联合类型、`registry.ts` 的 switch、
// `harnessWhere` 的文案、设置页 / 引擎药丸的三元表达式、`coerceHarness` 的白名单、账号协议过滤
// ——散在七八处,漏一处就是一个只在新引擎上才出现的 bug(比如 `coerceHarness` 不认新 runtime,
// 一条 codex 记录读盘时**整条静默丢掉**)。
//
// 分两半:
//  · 这里(shared)只放渲染层也要读的纯值 —— 显示名、协议族、账号协议、模式、是否已实现。
//    `Record<HarnessRuntime, …>` 保证联合类型加了成员却忘了在这登记,编译就报错。
//  · main 侧的那一半(建 driver、会话存储、oneShot、版本检测)在 `main/harness/engines.ts`,
//    按 runtime 对齐,同样是 `Record`。
//
// ⚠️ 这里**不放函数、不放能力矩阵**:能力矩阵由 driver 现算(`ClaudeCodeDriver.capabilities()`
//    里 mcpUsable 是现数的),描述表里再写一份默认值只会多一个和真值不一致的地方。

// ⚠️ 只从叶子 engine-types.ts 取类型,别改回 './harness' / './agent' / './account' —— 会成环(见 engine-types.ts 文件头)。
import type { AccountProtocol, AgentMode, HarnessRuntime } from './engine-types'

/** 和引擎对话用的是哪一族协议。同一族共用一套 driver(ACP 族的各家只差一份 profile 数据)。 */
export type EngineFamily = 'claude-sdk' | 'codex-app-server' | 'cursor-sdk' | 'acp'

export interface EngineInfo {
  runtime: HarnessRuntime
  /** 设置页、引擎药丸、`harnessWhere` 的显示名。 */
  label: string
  family: EngineFamily
  /**
   * 这个运行时**在本机**有没有能跑的 driver。false 的条目:记录能存、能读回(不丢)、
   * 能显示,但设置页「新建引擎」不给选,真去开会话时 registry 抛一句「还没接上」。
   *
   * ⚠️ 只说本机;能不能跑在远程执行节点上看 `remote`。
   */
  implemented: boolean
  /**
   * 这个运行时能不能跑在**远程执行节点**(VM)上:节点 bundle 里有没有它的 driver
   * (`main/harness/node/headless-driver.ts` 的分发表,单测钉着两边一致)。
   */
  remote: boolean
  /** 这个引擎能用哪几种账号协议(账号下拉按它过滤)。 */
  accountProtocols: readonly AccountProtocol[]
  /**
   * 不带任何账号记录也能跑(用它自己命令行里登录的那个账号)。true ⇒ 选账号的下拉里多一项
   * 「<哪家> 订阅」(见 `ownLoginName`)。Claude 是 false:它那份登录本来就有一条种子账号(「Claude 订阅」)代表。
   */
  ownLogin: boolean
  /** 官方登录登的是哪家的账号,界面上叫「<它> 官方登录」/「<它> 订阅」。缺席 = 这个引擎没有官方登录。 */
  loginService?: string
  /**
   * true = 它的本体是一个 SDK,在设置里点一下由 Selena 装进自己的目录(`ENGINE_MAIN.install`)。
   * 缺席 = 用用户自己装的命令行(Codex),或者随包附带(Claude)。界面据此叫它「组件」还是「命令行」。
   */
  selfInstall?: true
  /**
   * 这个引擎在 Selena 里提供哪几个权限模式(R2)。Claude 四个全有;别的引擎没有 `auto`
   * (那是 Claude 专有的模型分类器),由 Selena 的 ApprovalBroker 模拟 manual / edit / plan。
   */
  modes: readonly AgentMode[]
}

const ALL_MODES: readonly AgentMode[] = ['manual', 'edit', 'plan', 'auto']
const SIMULATED_MODES: readonly AgentMode[] = ['manual', 'edit', 'plan']

export const ENGINES: Readonly<Record<HarnessRuntime, EngineInfo>> = {
  'claude-code': {
    runtime: 'claude-code',
    label: 'Claude Code',
    family: 'claude-sdk',
    implemented: true,
    remote: true,
    accountProtocols: ['anthropic'],
    ownLogin: false,
    loginService: 'Claude',
    modes: ALL_MODES
  },
  // §5.1 预留的那一格,driver 一直没写。留着是为了盘上万一有这样的记录不被丢掉。
  deepseek: {
    runtime: 'deepseek',
    label: 'DeepSeek',
    family: 'acp',
    implemented: false,
    remote: false,
    accountProtocols: ['openai'],
    ownLogin: false,
    modes: SIMULATED_MODES
  },
  codex: {
    runtime: 'codex',
    label: 'Codex',
    family: 'codex-app-server',
    implemented: true, // 12-22 Linux / mac 端到端验收 6/6 后翻(方案 §5.6)
    remote: true, // 12-23(方案 P4)
    accountProtocols: ['openai'],
    ownLogin: true,
    loginService: 'ChatGPT',
    modes: SIMULATED_MODES
  },
  cursor: {
    // 产品已改名 Grok Build(原 Cursor),显示名跟着改。官方保留了 @cursor/sdk、CURSOR_API_KEY、.cursor/ 这些名字,
    // 所以 runtime 值、目录名和代码里的标识也不改(runtime 会存盘,改了旧记录就认不出来)。
    runtime: 'cursor',
    label: 'Grok Build',
    family: 'cursor-sdk',
    implemented: false, // 代码接完了,真账号测过再翻 true
    selfInstall: true,
    remote: false,
    accountProtocols: ['cursor'],
    ownLogin: true,
    loginService: 'Grok Build',
    modes: SIMULATED_MODES
  }
}

/** 磁盘 / IPC 来的值是不是一个认识的运行时。 */
export function isHarnessRuntime(v: unknown): v is HarnessRuntime {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(ENGINES, v)
}

/** 引擎显示名。 */
export function engineLabel(runtime: HarnessRuntime): string {
  return ENGINES[runtime].label
}

/** 官方登录那份额度的名字(「ChatGPT 订阅」)。没有账号记录时各处就显示它。 */
export function ownLoginName(runtime: HarnessRuntime): string {
  return `${ENGINES[runtime].loginService ?? ENGINES[runtime].label} 订阅`
}

/** 要续接的那段对话是另一个引擎写的(项目换过引擎)、只能开新对话时说的话。本机和执行节点共用。 */
export function engineSwitchedText(from: HarnessRuntime, to: HarnessRuntime): string {
  const [a, b] = [engineLabel(from), engineLabel(to)]
  return `这段对话之前是用 ${a} 聊的,${b} 读不到它的上下文,所以从这一句开始是一段新的对话。想接着原来的聊,把项目的引擎换回 ${a}。`
}

/** 这个引擎提供的模式。 */
export function engineModes(runtime: HarnessRuntime): readonly AgentMode[] {
  return ENGINES[runtime].modes
}

/**
 * 想要的模式在这个引擎上没有时,落到哪个(§4.4:项目默认 `auto`、会话开在 Codex 上 ⇒ 降到 `edit`)。
 * 有就原样返回。返回值一定在 `engineModes(runtime)` 里。
 */
export function modeForEngine(runtime: HarnessRuntime, want: AgentMode): AgentMode {
  return pickMode(ENGINES[runtime].modes, want)
}

/**
 * 同一条降级规则的「已经拿到模式列表」版本 —— 渲染层的模式选择器手里只有列表,
 * 主进程按 runtime 查表;两边必须落到同一档,否则输入框旁边显示的和真正跑的不是一回事。
 */
export function pickMode(modes: readonly AgentMode[], want: AgentMode): AgentMode {
  if (modes.includes(want)) return want
  return modes.includes('edit') ? 'edit' : (modes[0] ?? want)
}

/**
 * 「切模式」那记键的下一档:按 `order`(界面上的四档顺序)转,只停在引擎提供的档上;
 * 当前档不在里面时从实际会跑的那档(pickMode)起步。列表为空就原地不动。
 */
export function nextMode(modes: readonly AgentMode[], cur: AgentMode, order: readonly AgentMode[]): AgentMode {
  const list = order.filter((m) => modes.includes(m))
  if (list.length === 0) return cur
  const i = list.indexOf(pickMode(modes, cur))
  return list[(i + 1) % list.length]
}

/** 设置页「新建引擎」能选的运行时(只列本机已实现的)。 */
export function creatableRuntimes(): HarnessRuntime[] {
  return (Object.keys(ENGINES) as HarnessRuntime[]).filter((r) => ENGINES[r].implemented)
}

/** 能跑在远程执行节点(VM)上的运行时。 */
export function remoteRuntimes(): HarnessRuntime[] {
  return (Object.keys(ENGINES) as HarnessRuntime[]).filter((r) => ENGINES[r].remote)
}
