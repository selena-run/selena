// 渲染层拿到「当前这个标签绑的 harness 能给什么控制能力」的口子(§5.1 #3:UI 按 capabilities() 降级)。
//
// 为什么用 Context 而不是层层 prop:回退/分叉这类控件(RewindMenu)埋在 TurnHud / UserTurnBubble
// 深处,而它们各自属于哪个标签(→哪个项目→哪台 harness)只有 App 顶层知道。把每个标签的 caps 从挂载
// 点用 Provider 送下去,控件 useContext 取,中间那些 memo 层一个 prop 都不用加。
//
// ⚠️ 这是 harness 的**控制能力矩阵**(harness:caps),不是 SDK init 的 Capabilities(工具/技能清单)——
//    shared/harness.ts 顶注解释过两者是两回事,别混。

import { createContext } from 'react'
import type { HarnessCaps } from '../../shared/api'
import { LOCAL_CLAUDE_HARNESS_ID, type HarnessRuntime } from '../../shared/harness'

/**
 * 默认全绿 —— 本机 Claude 就长这样,也是「caps 还没异步取回来」那一瞬的安全底:宁可和今天一样全显,
 * 绝不在加载态里先把控件藏了、取回来又冒出来(闪一下)。任何在 Provider 之外的控件也会拿到它,
 * 所以「忘了包 Provider」的退化行为 = 今天的行为,而不是「控件全没了」。
 */
export const DEFAULT_HARNESS_CAPS: HarnessCaps = {
  resume: true,
  fork: true,
  rewind: true,
  setModel: true,
  setEffort: true,
  setMode: true,
  thinking: true,
  perToolApproval: true,
  images: true,
  usage: true,
  supportedModels: true,
  sideQuestion: true,
  stopTask: true,
  fileRead: true,
  fileWrite: true,
  vcs: true,
  terminal: true,
  run: true,
  preview: true,
  // 就地引擎里技能恒 true(见 shared/harness.ts skills 的注释);和其余控件一样，
  // 默认全绿 = "caps 还没取回来那一瞬，宁可和今天一样全显"。
  skills: true,
  // ⚠️ 这一位**不跟着"默认全绿"走**。上面那些全绿是「caps 还没取回来那一瞬,宁可和今天一样全显」;
  // 而 hostExec 全绿的含义是「先假定这台节点可以往我的桌面上打命令」—— 加载态里的乐观默认在
  // 别处是少一次闪烁,在这里是把一条默认关着的通道默认开着。所以它 fail-closed。
  hostExec: false,
  // 同样是"乐观默认,别闪烁"那一类:真值是拿去跟"总共配了几个 MCP 服务器"比出差值的
  // (§6.6④),这一瞬两个数都还没取回来,写 0 会在还没查到真数据前先亮一下假的"能力受限"。
  // 正无穷保证这个差值算出来恒不小于 0,真数据一到就立刻换成实际数字。
  mcpUsable: Number.POSITIVE_INFINITY
}

/** 当前正在渲染的这个标签(项目)绑定的 harness 的能力矩阵。控件据它显隐。 */
export const HarnessCapsContext = createContext<HarnessCaps>(DEFAULT_HARNESS_CAPS)

/**
 * 一个 projectId → 它绑的 harness id。**缺席 = `'local'`**,这是全仓统一的那条口径
 * (projects.json 里不留默认值:unset == local 是唯一真相,见 `projects.ts`)。
 *
 * 单独export 是因为工具条那颗节点药丸(§6)也要这一句 —— 抄一份的下场是某天有一处忘了兜底,
 * 而症状是「这个项目看起来没绑节点」。
 */
export function harnessIdForProject(
  projectId: string | undefined,
  projects: ReadonlyArray<{ id: string; harnessId?: string }>
): string {
  return projects.find((p) => p.id === projectId)?.harnessId ?? LOCAL_CLAUDE_HARNESS_ID
}

/**
 * 一个 projectId → 它绑定的 harness 的 caps 的纯解析。App 顶层拿它给每个标签算 Provider 的值。
 * 抽成纯函数是为了能单测:给定项目表 + 已取到的 caps 表,某个项目该拿哪份 caps 是确定的,
 * 且「项目没绑 / harness 的 caps 还没到手」一律回落到全绿(= 今天),永不返回 undefined。
 */
export function capsForProject(
  projectId: string | undefined,
  projects: ReadonlyArray<{ id: string; harnessId?: string }>,
  capsByHarness: Readonly<Record<string, HarnessCaps>>
): HarnessCaps {
  return capsByHarness[harnessIdForProject(projectId, projects)] ?? DEFAULT_HARNESS_CAPS
}

/** 合好的能力表按两份原表记住:`<Composer>` 是 memo 的,每次渲染给一个新对象等于没 memo。 */
const mixed = new WeakMap<HarnessCaps, WeakMap<HarnessCaps, HarnessCaps>>()

/**
 * 一个标签该按哪份能力显隐控件。项目那份({@link capsForProject})管的是**下一段**会话;侧问和单独停子代理作用在
 * **这一段**上 —— 项目换了引擎,已经开着的对话还在原来的引擎上跑(见 useEngineSwitch 那句),这两位得按它的来。
 *
 * `running` = 这段对话活着的会话在哪个引擎上(live-engines.ts 问来的);没有活会话(刚重启、新标签)就按项目的来。
 */
export function capsForTab(
  projectId: string,
  running: HarnessRuntime | undefined,
  projects: ReadonlyArray<{ id: string; harnessId?: string }>,
  harnesses: ReadonlyArray<{ id: string; runtime: HarnessRuntime }>,
  capsByHarness: Readonly<Record<string, HarnessCaps>>
): HarnessCaps {
  const next = capsForProject(projectId, projects, capsByHarness)
  if (!running || running === runtimeForHarness(harnessIdForProject(projectId, projects), harnesses)) return next
  const here = harnesses.find((h) => h.runtime === running && capsByHarness[h.id])
  const live = here && capsByHarness[here.id]
  if (!live || (live.sideQuestion === next.sideQuestion && live.stopTask === next.stopTask)) return next
  let byLive = mixed.get(next)
  if (!byLive) mixed.set(next, (byLive = new WeakMap()))
  let out = byLive.get(live)
  if (!out) byLive.set(live, (out = { ...next, sideQuestion: live.sideQuestion, stopTask: live.stopTask }))
  return out
}

/**
 * 一台 harness 的运行时。**找不到 = claude-code**:harness 列表还没取回来那一瞬、或者项目绑的
 * id 已经被删了 —— 和上面 caps 的「缺席回落到今天」是同一条口径,今天就是 Claude。
 *
 * 为什么按 harness 而不是按标签上盖的 `Tab.runtime`:模式选择器管的是**下一句话**怎么跑,
 * 而下一段会话由主进程 `makeSession` 按 harness 的 runtime 组(换了引擎的标签会开新会话,
 * 见 ipc-context 的 sessResume)。`Tab.runtime` 记的是**上一段**会话是谁跑的,拿它判会和
 * 主进程说两个版本。换了引擎、会话却还开着的那段是例外,先过 live-engines.ts 的 `engineOfNextTurn`。
 */
export function runtimeForHarness(
  harnessId: string,
  harnesses: ReadonlyArray<{ id: string; runtime: HarnessRuntime }>
): HarnessRuntime {
  return harnesses.find((h) => h.id === harnessId)?.runtime ?? 'claude-code'
}
