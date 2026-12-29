/**
 * ApprovalBroker —— 弹卡之前的那条快放链,所有引擎共用一份(多引擎方案 §4.4,R1 + R2)。
 *
 * 之前这条链在 agent.ts(本机 canUseTool)和 harness/node/headless-query-driver.ts(VM 节点)各写一份,
 * 注释里互相写着「逐条对齐」,实际已经有刻意差异;Codex / Cursor 接进来会是第三份、第四份。现在
 * driver 只做翻译:把引擎的审批请求翻成 {@link CanonToolCall} 交进来,再把 {@link BrokerOutcome} 翻回去。
 *
 * ⚠️ **零 electron、零文件系统**:VM 节点也 import 这个文件。凡是要碰 electron / 设置 / 审计落盘的,
 *    一律从 {@link BrokerDeps} 注入(本机的绑定在 agent.ts,节点的在 headless-query-driver.ts)。
 *
 * 判定顺序(和今天 Claude 的实际效果对齐,不是重新设计):
 *
 * | 步 | 判什么 | 结论 |
 * |---|---|---|
 * | 0 | 已中断 | 拒「已停止。」 |
 * | 1 | 「永不允许」名单 | 拒 |
 * | 1′ | `runGate`:gateToolCall(Claude 由 PreToolUse hook 先跑过,这里不重复) | deny → 拒;ask → 记下 `mustAsk`,第 6 步不放 |
 * | 2 | 零副作用工具 + `extraFastAllow` | 放 |
 * | 2′ | `intercept`(driver 的引擎特有提问,如 AskUserQuestion) | driver 说了算 |
 * | 3 | `integrationRead`:外部集成只读工具 | 放 |
 * | 4 | Bash 红线二次判 | 硬拒 → 拒;forceAsk(裸 sudo)→ 记下,第 5、6 步不认它 |
 * | 4″ | `simulateModes`:只读、全落在会话目录里的命令(cat / grep / ls …),只在第 1′ 步是 pass 时生效;任何模式 | 放 |
 * | 4′ | `simulateModes` 且 plan:改文件 / 集成写(不看名单、不看 gate) | 拒 |
 * | 5 | 「额外放行」名单(forceAsk 和集成写工具除外) | 放 |
 * | 6 | `simulateModes` 且 edit:项目内改文件,只在第 1′ 步是 pass 时生效;`isProtectedPath` 的目录(`.git`、`.codex` 这类)除外 | 放 |
 * | 7 | 本次运行始终允许(`alwaysAllowed` 表) | 放 |
 * | 8 | 允许所有可撤销操作(`danger === 'normal'`) | 放 |
 * | 9 | 弹卡 | 按人的选择 |
 *
 * **留在 driver 里的**(引擎特有、或今天两边行为本来就不同,不收进来):
 *  - sudo 密码通道(askpass):本机只在卡片回 `allow` 时挂,节点四种 allow 档都挂 —— 这是两份代码
 *    原有的漂移,P1a 刻意保持原样,{@link BrokerOutcome} 把 `card` 和 `forceAsk` 原样交出去让 driver 判。
 *  - `ExitPlanMode` 批准后跟上 currentMode:同上(本机只认 `allow`,节点认四种)。
 *  - 会话级「全放行」开关:在控制面的卡片那一层(ipc-context 的 requestPermission),不在这儿。
 */
import type { AgentMode, PermissionDecision, PermissionRequest } from '../shared/agent'
import { fileChangeFor } from './agent-translate'
import { editModeBashAllowed } from './edit-mode-bash'
import { readOnlyBashAllowed } from './read-only-bash'
import {
  allowListCovers,
  denyListHits,
  describeToolCall,
  gateToolCall,
  isProtectedPath,
  isRedlineBash,
  parseMcpToolName,
  type CanonToolCall,
  type GatePerms,
  type GateVerdict,
  type McpGate,
  type ToolDescription
} from './permission-core'

/** 零副作用、驱动 Selena 实时清单的任务工具。所有引擎、所有位置都直接放。 */
const ZERO_SIDE_EFFECT: ReadonlySet<string> = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList'])

/**
 * edit 模式下 Selena 自己放行的工具(只在 gate 判 pass,也就是落在项目目录里时)。Bash 另判:只放
 * {@link editModeBashAllowed} 那个保守子集(对齐 acceptEdits 实测范围的一部分,P1a-4)。
 */
const EDIT_MODE_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit'])

/** plan 模式下 Selena 拒掉的工具。命令不在这儿:Codex 在 plan 下开 read-only 沙箱,写不了盘的命令由沙箱兜。 */
const PLAN_DENY_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/** 改 `isProtectedPath` 那几个目录里的文件时,卡片说明后面补的一句。 */
const GUARDED_WHY = '这里面的配置能让别的程序自动执行命令,所以编辑模式下也要问你。'

const filePathOf = (input: Record<string, unknown>): string => (typeof input['file_path'] === 'string' ? input['file_path'] : '')

/** 审计一条(脱敏:只有标题和危险级别,绝不带原始参数)。runId 由绑定方补。 */
export interface BrokerAudit {
  tool: string
  server?: string
  danger: 'normal' | 'irreversible'
  decision: string
  title: string
}

/** 交给 requestCard 的卡片:{@link PermissionRequest} 去掉 runId / requestId(那两个归 driver)。 */
export type BrokerCard = Omit<PermissionRequest, 'runId' | 'requestId'>

/** driver 的引擎特有拦截(第 2′ 步)。回 undefined = 不归我管,接着往下判。 */
export type BrokerIntercept = (
  call: CanonToolCall,
  signal: AbortSignal
) => Promise<{ behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string } | undefined>

export interface BrokerDeps {
  /** 每次调用现读 —— 改设置对开着的会话立即生效。 */
  getPerms: () => GatePerms
  /** MCP 档位 / 集成读写分类 / 卡片人话。本机给真 registry,节点给 wire 过来的(缺省就是 STRICT)。 */
  gate: McpGate
  /** 弹卡,等人答。中断时由实现方回 deny(fail-closed)。 */
  requestCard: (card: BrokerCard, signal: AbortSignal) => Promise<PermissionDecision>
  /** 审计落盘。节点没有(够不着 userData),缺席就不记 —— 和今天一致。 */
  audit?: (entry: BrokerAudit) => void
  /** 卡上的人话要先异步问一趟插件宿主(本机的外部集成)。只在是集成工具时调。 */
  prepareDescribe?: (tool: string, input: Record<string, unknown>) => Promise<void>
  /**
   * 「本次运行始终允许」那张表。本机注入控制面的表,在第 7 步查、卡片回 `allow-always` 时记。
   * 节点**不注入**(节点刻意无状态):第 7 步跳过,卡片带上 allowKey 由控制面在弹卡前查、点了之后记。
   */
  alwaysAllowed?: { has: (key: string) => boolean; add: (key: string) => void }
  /** 卡片回 `allow-persist` 时把规则写进设置。节点不注入(控制面写,再经 set-perms 推回来)。 */
  persistRules?: (rules: string[]) => void
  /** 第 2′ 步。 */
  intercept?: BrokerIntercept
  /**
   * 第 6 步:往这个路径写,真正落的地方是不是还在会话目录里、没穿进受保护的目录(软链,字面看不出来)。
   * 要碰盘,所以由绑定方给(fs-core 的 `editLandsClear`)。`simulateModes` 的绑定都要给;不给就只按字面判。
   */
  editLands?: (path: string) => boolean
}

export interface BrokerConfig {
  /** 会话目录:第 1′ 步判「改的文件在不在项目里」。 */
  cwd: string
  /**
   * 在 Broker 里跑 gateToolCall。Claude 为 false:PreToolUse hook 已经先跑过(而且 hook 的 deny
   * 在 SDK 的任何模式下都压得住,canUseTool 只看得到 hook 放过来的)。Codex / Cursor 为 true:
   * 它们没有 hook,第三层只能在这儿判。
   */
  runGate: boolean
  /**
   * 第 4″、6 步:Selena 自己模拟模式(R2)。Claude 为 false:模式由 SDK 的 permissionMode 执行
   * (edit = acceptEdits,项目内改动根本不进 canUseTool;只读命令 CLI 自己放,也不进来)。依赖第 1′ 步
   * 的结论,所以 `runGate` 为 false 时这两步什么也不放。
   */
  simulateModes: boolean
  /** 第 2 步额外快放的工具名。本机:request_secret;节点:宿主执行通道那三个。 */
  extraFastAllow?: ReadonlySet<string>
  /** 第 3 步:外部集成只读工具直接放。本机开;节点没有集成。 */
  integrationRead: boolean
  /** 卡片上带 allowKey,让控制面替无状态的一方记「本次运行始终允许」。节点开。 */
  cardCarriesAllowKey: boolean
}

export interface BrokerCall {
  tool: string
  input: Record<string, unknown>
  /** 这段会话**此刻**的 Selena 模式(第 6 步读)。 */
  mode: AgentMode
  /**
   * 命令不在会话目录里跑(引擎给的 cwd 不是会话 cwd)。第 4″、6 步的路径判断都是相对会话目录的,
   * 这时一律不放(driver 另外把 mode 压成 manual,这里再兜一层)。
   */
  foreignCwd?: boolean
  signal: AbortSignal
}

/** 进审计 / 给 driver 看的:是哪一步做的决定。 */
export type BrokerVia =
  | 'stopped'
  | 'deny-list'
  | 'gate-deny'
  | 'intercept'
  | 'redline'
  | 'read-only'
  | 'mode-plan'
  | 'fast'
  | 'integration-read'
  | 'allow-list'
  | 'mode-edit'
  | 'always'
  | 'allow-all'
  | 'card'

export type BrokerOutcome =
  | {
      behavior: 'allow'
      updatedInput: Record<string, unknown>
      via: BrokerVia
      /** 只在 `via === 'card'` 时有:人选的是哪一档。driver 据此决定挂不挂 askpass、跟不跟 ExitPlanMode。 */
      card?: Exclude<PermissionDecision, { behavior: 'deny' }>
      /** 第 4 步判出的裸 sudo(要不要挂 askpass 由 driver 定)。 */
      forceAsk: boolean
    }
  | { behavior: 'deny'; message: string; via: BrokerVia }

export interface ApprovalBroker {
  decide: (call: BrokerCall) => Promise<BrokerOutcome>
  /** 这段会话里人是否选过「允许所有可撤销操作」。只读,给测试和调试面板。 */
  readonly allowAllReversible: boolean
}

/** 一段会话一个 Broker:「允许所有可撤销操作」是会话级状态,跟着实例走。 */
export function createApprovalBroker(cfg: BrokerConfig, deps: BrokerDeps): ApprovalBroker {
  let allowAllReversible = false
  const audit = (e: BrokerAudit): void => deps.audit?.(e)

  async function decide({ tool, input, mode, signal, foreignCwd }: BrokerCall): Promise<BrokerOutcome> {
    if (signal.aborted) return { behavior: 'deny', message: '已停止。', via: 'stopped' }

    // 1. 「永不允许」压过这儿的一切 —— 零副作用快放之前、红线之前、任何弹卡之前。
    const perms = deps.getPerms()
    const bashCommand = tool === 'Bash' && typeof input['command'] === 'string' ? input['command'] : ''
    if (denyListHits(tool, perms.deny, bashCommand)) {
      audit({ tool, danger: 'normal', decision: 'deny-list', title: '被「永不允许」名单拦下' })
      return { behavior: 'deny', message: `「${tool}」在设置里被你列入了「永不允许」,所以我没有执行。`, via: 'deny-list' }
    }

    // 1′. 第三层闸(没有 hook 的引擎)。
    let verdict: GateVerdict | undefined
    if (cfg.runGate) {
      verdict = gateToolCall({ tool, input }, cfg.cwd, perms, deps.gate)
      if (verdict.kind === 'deny') {
        audit({ tool, server: serverOf(tool), danger: 'irreversible', decision: 'gate-deny', title: '被安全策略拦下' })
        return { behavior: 'deny', message: verdict.reason, via: 'gate-deny' }
      }
    }

    // 2. 零副作用。
    if (ZERO_SIDE_EFFECT.has(tool) || cfg.extraFastAllow?.has(tool)) return allow(input, 'fast', false)

    // 2′. 引擎特有的提问(不是 allow/deny,是请用户选)。
    if (deps.intercept) {
      const r = await deps.intercept({ tool, input }, signal)
      if (r) return r.behavior === 'allow' ? allow(r.updatedInput, 'intercept', false) : { behavior: 'deny', message: r.message, via: 'intercept' }
    }

    // 3. 外部集成:读直接放;写在第 5 步不认名单、每次都弹卡。
    const integParsed = tool.startsWith('mcp__') ? parseMcpToolName(tool) : null
    const integClass = integParsed ? deps.gate.toolClass?.(integParsed.server, integParsed.tool) : undefined
    if (cfg.integrationRead && integClass === 'read') {
      audit({ tool, server: integParsed?.server, danger: 'normal', decision: 'auto-allow', title: '外部集成只读工具' })
      return allow(input, 'integration-read', false)
    }

    // 4. Bash 红线二次判(纵深:hook / 第 1′ 步已判过一次)。
    let forceAsk = false
    if (tool === 'Bash') {
      const redline = isRedlineBash(bashCommand)
      if (redline.blocked) {
        if (!redline.forceAsk) {
          audit({ tool: 'Bash', danger: 'irreversible', decision: 'redline-deny', title: '危险命令被拦截' })
          return { behavior: 'deny', message: redline.reason ?? '该操作被安全策略禁止。', via: 'redline' }
        }
        forceAsk = true
      }
    }

    // 4″. 只读命令(R2 补):Claude 上这类命令 CLI 自己放、不进 canUseTool;模拟模式的引擎在这儿补齐。
    //     任何模式都放(plan 也是 —— 读不改东西);gate 的 ask(删除、项目外)和裸 sudo 压过它。
    if (
      cfg.simulateModes &&
      tool === 'Bash' &&
      verdict?.kind === 'pass' &&
      !forceAsk &&
      !foreignCwd &&
      readOnlyBashAllowed(bashCommand, cfg.cwd)
    ) {
      audit({ tool, danger: 'normal', decision: 'auto-allow-read-only', title: '只读命令直接放行' })
      return allow(input, 'read-only', false)
    }

    // 4′. plan 模式模拟的「拒」那半边(R2)。在名单之前、也不看 gate 结论:拒是收紧方向,名单里写了 `Write`
    //     或 gate 判 ask(项目外写、集成写)都不该让方案模式改东西。放行那半边在第 6 步,条件严得多。
    if (cfg.simulateModes && mode === 'plan' && (PLAN_DENY_TOOLS.has(tool) || integClass === 'write')) {
      audit({ tool, server: integParsed?.server, danger: 'normal', decision: 'mode-plan-deny', title: '方案模式下不执行改动' })
      return {
        behavior: 'deny',
        message: '现在是方案模式,我先不改文件。把方案写出来给用户看,等用户切到编辑模式再动手。',
        via: 'mode-plan'
      }
    }

    // 5. 「额外放行」= 永久版的「始终允许」。刻意在红线之后、跳过 forceAsk:放行 `Bash` 不等于开
    //    `sudo` / `rm -rf /` —— 那扇门不给配置自由(MODEL-CONFIG-BACKLOG §5 C5)。
    if (!forceAsk && integClass !== 'write' && allowListCovers(tool, perms.allow, bashCommand)) {
      audit({ tool, danger: 'normal', decision: 'allow-list', title: '「额外放行」名单直接放行' })
      return allow(input, 'allow-list', false)
    }

    // 6. 模式模拟的「放」那半边(R2)。只在 gate 明确 pass 时生效:gate 的 ask(项目外写文件、删除、裸 sudo)
    //    压过模式,同 Claude 上 hook 的 ask 压过 acceptEdits。`.git`、`.codex` 这类目录里的不算「改项目文件」:
    //    写进去的东西会被别的程序拿去执行(isProtectedPath),Claude 的 acceptEdits 对 `.git` 也是照样问。
    //    第 5、7、8 步不拦:那三样是人自己点过「以后都放」的,项目外的写同样归它们放。
    const lands = deps.editLands ?? (() => true)
    const guarded = EDIT_MODE_TOOLS.has(tool) && isProtectedPath(filePathOf(input), cfg.cwd)
    if (
      cfg.simulateModes &&
      verdict?.kind === 'pass' &&
      !forceAsk &&
      !foreignCwd &&
      mode === 'edit' &&
      (EDIT_MODE_TOOLS.has(tool)
        ? !guarded && lands(filePathOf(input))
        : tool === 'Bash' && editModeBashAllowed(bashCommand, cfg.cwd, lands))
    ) {
      audit({ tool, danger: 'normal', decision: 'auto-allow-mode', title: '编辑模式放行项目内改动' })
      return allow(input, 'mode-edit', false)
    }

    if (integClass) await deps.prepareDescribe?.(tool, input)
    const desc = describeToolCall(tool, input, deps.gate)
    const auditDesc = (d: ToolDescription, decision: string): void =>
      audit({ tool, server: serverOf(tool), danger: d.danger, decision, title: d.title })

    // 7. 本次运行始终允许。allowKey 存在 ≠ danger 是 normal(外部 MCP 的 ops/office 也带键),两件事分开判。
    const allowKey = typeof desc.allowKey === 'string' ? desc.allowKey : undefined
    if (allowKey !== undefined && deps.alwaysAllowed?.has(allowKey)) {
      auditDesc(desc, 'auto-allow')
      return allow(input, 'always', forceAsk)
    }

    // 8. 允许所有可撤销操作。不可逆的照样往下弹卡。
    if (allowAllReversible && desc.danger === 'normal') {
      auditDesc(desc, 'auto-allow-all')
      return allow(input, 'allow-all', forceAsk)
    }

    // 9. 弹卡。Edit/Write/MultiEdit 带上具体改动,卡上画真 diff。
    const change = fileChangeFor(tool, input)
    const card: BrokerCard = {
      tool,
      title: desc.title,
      // 编辑模式下别的改动都不问、单单问这一条,得说清为什么。
      summary: cfg.simulateModes && guarded ? `${desc.summary}${GUARDED_WHY}` : desc.summary,
      danger: desc.danger,
      technical: desc.technical,
      allowAlways: allowKey !== undefined,
      ...(cfg.cardCarriesAllowKey && allowKey !== undefined ? { allowKey } : {}),
      ...(desc.persistRule ? { persistRule: desc.persistRule } : {}),
      ...(desc.persistRules ? { persistRules: desc.persistRules } : {}),
      ...(change ? { change } : {})
    }
    const decision = await deps.requestCard(card, signal)
    switch (decision.behavior) {
      case 'allow':
        // 会话级「全放行」开关批的单独记一档:翻审计的人得分得清"人点了允许"和"开关开着、没问人"。
        auditDesc(desc, decision.via === 'session-allow-all' ? 'auto-allow-session' : 'allow')
        break
      case 'allow-always':
        if (allowKey !== undefined) deps.alwaysAllowed?.add(allowKey)
        auditDesc(desc, 'allow-always')
        break
      case 'allow-persist': {
        // 规则来自 desc(main 自己从这次调用算出来的),绝不来自渲染层。多段 Bash 一次写多条。
        const rules = desc.persistRules ?? (desc.persistRule ? [desc.persistRule] : [])
        if (rules.length > 0) deps.persistRules?.(rules)
        auditDesc(desc, 'allow-persist')
        break
      }
      case 'allow-all':
        allowAllReversible = true
        auditDesc(desc, 'allow-all')
        break
      default:
        auditDesc(desc, 'deny')
        return { behavior: 'deny', message: decision.message?.trim() || '用户暂时不允许这个操作。', via: 'card' }
    }
    return { behavior: 'allow', updatedInput: input, via: 'card', card: decision, forceAsk }
  }

  return {
    decide,
    get allowAllReversible() {
      return allowAllReversible
    }
  }
}

function allow(updatedInput: Record<string, unknown>, via: BrokerVia, forceAsk: boolean): BrokerOutcome {
  return { behavior: 'allow', updatedInput, via, forceAsk }
}

function serverOf(tool: string): string | undefined {
  return tool.startsWith('mcp__') ? parseMcpToolName(tool)?.server : undefined
}
