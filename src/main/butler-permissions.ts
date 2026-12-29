// ─────────────────────────────────────────────────────────────────────────────
// 秘书权限判定 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 秘书会话的「能不能用这个工具」全部在这里决定,不再写死在 butler-session.ts /
// butler-ipc.ts 里。设计取舍:
//
//   * 秘书**没有确认弹窗**。抽屉里弹一个「AI 想…要不要允许?」就是打扰,而秘书的价值恰恰是
//     "交给她别管了"。所以判定只有两种结果:allow / deny —— 档位内的直接做,档位外的直接拒
//     (并把"去哪儿放开"写进拒绝理由,让模型能如实转告用户)。
//   * `deny` 名单优先级最高(压过 full 档),是任何档位下的逃生阀。
//   * 灾难命令红线(sudo / rm -rf / / curl|sh …)复用主对话那套 {@link isRedlineBash},
//     全权档下**仍然生效**(可在设置里关掉,但默认开)。它不提问、只拦几条注定后悔的命令。
//
// 判定顺序(短路):始终禁 → deny 名单 → 红线 → allow 名单 → 零副作用工具 → 档位。
// (主对话的名单管线按同一次序实现,见 MODEL-CONFIG-BACKLOG §2/§5 —— deny 先于红线只影响
//  拒绝理由的文案,allow 仍然放不开红线。)
//
// 档位是**工具粒度**判定,不是 server 粒度:'readonly' 只放行读工具,连 selena 自己和集成的
// 写工具(建待办、建日程)都拒 —— 否则「只看不动」名不副实(BUTLER-BACKLOG G0)。

import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk'
import type { ButlerPermissions } from '../shared/butler'
import { BUTLER_PERM_LEVELS, DEFAULT_BUTLER_PERMISSIONS } from '../shared/butler'
import { getMcpServerMeta } from './mcp'
import { integrationButlerWrite, integrationToolClass } from './integrations/registry'
import { selenaToolMeta } from './butler-tools/meta'
import { isRedlineBash, matchesAnyToolRule, matchesToolRule, parseMcpToolName } from './permission'

// 名单匹配器住在 permission.ts(主对话的名单也用它,见 MODEL-CONFIG-BACKLOG §5 C1);
// 这里 re-export,好让秘书侧的调用方与既有测试继续从本模块拿。
export { matchesToolRule }

/** 秘书自己的执行面:Selena 进程内工具(待办/待裁决/提醒/查会话)。「全权」「只用自己的工具」两档放行。
 *  已接入的消息与日历走的是集成(插件),在 decideButlerTool 里按工具读写先判掉了,不经过这里;
 *  用户 MCP 表里的外部服务不管叫什么名字都不算她自己的,「只用自己的工具」档要用就进放行名单。 */
const SELF_PREFIX = 'mcp__selena__'

/** 只读联网两件套:不碰文件、不起进程。任何档位都放行(天气/资料离了它只能瞎编)。 */
const NET_TOOLS = new Set(['WebSearch', 'WebFetch'])

/** 零副作用的进程内工具:只动 SDK 自己内存里的步骤清单(驱动秘书面板里的「更新步骤清单」块)。
 *  任何档位都放行,否则每次调用都变成一张红色失败卡。 */
const HARMLESS_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList'])

/** 只读本机文件的内置工具('readonly' 档放行)。 */
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'NotebookRead', 'LS'])

/**
 * 外部 MCP 工具名末段的只读动词。IM 的 MCP 服务这类,工具名是
 * `{domain}_{version}_{resource}_{verb}` 机器生成的,末段就是动词:
 * `calendar_v4_calendarEvent_list` 读 / `..._create` 写 / `vc_v1_reserve_apply` 写 /
 * `docx_builtin_import` 写 / `wiki_v2_space_getNode` 读。
 *
 * 用约定判而不是穷举:工具集随用户给那个 MCP 服务的 `-t` 配置变化,穷举必然过期。**未知动词按写处理
 * (拒)** —— 失败方向是安全的,且拒绝理由会告诉她去哪儿放开。
 */
const READ_VERBS = new Set(['list', 'get', 'search', 'primary', 'rawcontent', 'getnode', 'listbyno', 'query', 'batchget'])

/** 这个 MCP 工具算不算"只读"('readonly' 档要用)。非 MCP 工具一律 false。 */
function isReadOnlyMcpTool(name: string): boolean {
  const parsed = parseMcpToolName(name)
  if (!parsed) return false
  // 自有 server:名字是我们自己的,按工具自带的 class 判(butler-tools/meta/<域>.ts;没登记 = 写)。
  //   档位是**工具粒度**:selena 一个 server 里读写混住,按 server 放行「只看不动」就名存实亡(BUTLER-BACKLOG G0)。
  if (parsed.server === 'selena') return selenaToolMeta(parsed.tool)?.class === 'read'
  // 整个服务被标为「只读档」→ 里面的工具都不写(信任 MCP 表的分级)。
  if (getMcpServerMeta(parsed.server, parsed.tool)?.trustTier === 'readonly') return true
  const verb = parsed.tool.split('_').filter(Boolean).pop() ?? ''
  return READ_VERBS.has(verb.toLowerCase())
}

/**
 * 永不放行,与档位无关:
 *  - AskUserQuestion:秘书抽屉没有选项向导 UI,放行只会让回合卡死等一个永不到来的答案
 *    (秘书要问就用大白话在对话里问)。
 *  - ExitPlanMode:秘书不跑 plan 模式,同理没有对应的确认 UI。
 */
const NEVER_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

/** 判定结果。message 只在 deny 时有,会原样回给模型(它据此转告用户)。 */
export interface ButlerDecision {
  allow: boolean
  message?: string
}

/** 该工具是否落在档位的放行范围内(不含名单与红线)。 */
function levelAllows(name: string, level: ButlerPermissions['level']): boolean {
  if (level === 'full') return true
  // 只读联网:两档都放行(天气/资料离了它只能瞎编)。
  if (NET_TOOLS.has(name)) return true
  // 「只用自己的工具」:她的地盘(待办/待裁决/提醒)全权,碰不到你的文件和终端。
  if (level === 'minimal') return name.startsWith(SELF_PREFIX)
  // 「只看不动」:只放行**读** —— 本机只读工具,加上自有/外部 MCP 里的只读工具。
  // 注意这里不整片放行 selena:她自己的写工具(建待办、立规矩)在本档下也拒。
  return READ_TOOLS.has(name) || isReadOnlyMcpTool(name)
}

const LEVEL_DENY_MSG: Record<ButlerPermissions['level'], string> = {
  full: '这个工具被安全策略挡下了。',
  readonly:
    '助理现在是「只看不动」权限:能查看文件、联网、查消息和待办,但什么都不能改(连待办清单也只读)。要让她动手,请到 设置→助理→权限 选「只用自己的工具」或「全权」。',
  minimal:
    '助理现在是「只用自己的工具」权限:只有待办/提醒/待裁决、已接入的消息与日历和联网搜索。要放开,请到 设置→助理→权限 调档。'
}

const LEVEL_SET = new Set<string>(BUTLER_PERM_LEVELS.map((l) => l.id))

/** 取一份可用的权限配置(容错:缺字段/坏字段回落默认)。butler.ts 的 coerce 已经把住了落盘
 *  与 IPC 两条入口,这里只是最后一道防线——口径与 coerce 保持一致(未知档位 → 默认档)。 */
function normalize(perms: ButlerPermissions | null | undefined): ButlerPermissions {
  return {
    level: perms?.level && LEVEL_SET.has(perms.level) ? perms.level : DEFAULT_BUTLER_PERMISSIONS.level,
    allow: Array.isArray(perms?.allow) ? perms.allow : [],
    deny: Array.isArray(perms?.deny) ? perms.deny : [],
    redlines: perms?.redlines !== false
  }
}

/**
 * 秘书会话里某个工具调用是否放行。`input` 只用于 Bash 的红线检查。
 * 每次调用都读**当时**的配置(调用方传入),所以设置一改立刻生效,不必重开对话。
 */
export function decideButlerTool(
  name: string,
  input: Record<string, unknown> | undefined,
  perms: ButlerPermissions | null | undefined
): ButlerDecision {
  const p = normalize(perms)

  if (NEVER_TOOLS.has(name)) {
    return { allow: false, message: '助理这边没有这种交互界面;有话直接在对话里问用户就行。' }
  }
  if (matchesAnyToolRule(name, p.deny)) {
    return { allow: false, message: `「${name}」被用户在设置里列入了「永不使用」,不能调用。` }
  }
  if (p.redlines && name === 'Bash') {
    const command = typeof input?.['command'] === 'string' ? (input['command'] as string) : ''
    const redline = command ? isRedlineBash(command) : { blocked: false as const }
    if (redline.blocked) return { allow: false, message: redline.reason ?? '这条命令被安全红线拦下了。' }
  }
  // 外部集成(integrations/,插件都挂在这里):按工具判,先于放行名单和档位 —— 秘书没有确认界面,写工具
  // 默认在任何档(含全权、含手打的放行名单)都拒;她的会话里本来也不挂(bridge 的 toolsFor),这里是第二道。
  // 例外:作者点名开放给秘书的写工具(插件工具的 `butler: true`,比如建日历会议)—— 「全权」「只用自己的工具」
  // 两档放行,「只看不动」照拒(放行名单也救不回来,和别的写工具同一个口径)。
  // 读和「起草」放行:起草只挂草稿,真正写还要他在确认单上点。
  const parsedInteg = name.startsWith('mcp__') ? parseMcpToolName(name) : null
  const integClass = parsedInteg ? integrationToolClass(parsedInteg.server, parsedInteg.tool) : undefined
  if (integClass === 'write') {
    if (parsedInteg && integrationButlerWrite(parsedInteg.server, parsedInteg.tool)) {
      return p.level === 'readonly' ? { allow: false, message: LEVEL_DENY_MSG.readonly } : { allow: true }
    }
    return { allow: false, message: '助理不能直接改外部系统(会以用户的身份写进去,而这边没有确认界面)。要排进去,请用起草工具挂一份草稿让用户确认。' }
  }
  if (integClass) return { allow: true }
  if (matchesAnyToolRule(name, p.allow)) return { allow: true }
  if (HARMLESS_TOOLS.has(name)) return { allow: true }
  if (levelAllows(name, p.level)) return { allow: true }
  return { allow: false, message: LEVEL_DENY_MSG[p.level] }
}

/**
 * 兜底层:PreToolUse hook。canUseTool 已经是主闸门,但 SDK 的六步管线里 hook 跑在最前面、
 * 且它的 deny 在任何模式下都成立 —— 灾难命令值得这一层保险(万一某个工具被上游规则预批准
 * 而绕过 canUseTool)。只做红线,名单/档位仍由 canUseTool 负责。
 */
export function makeButlerRedlineHook(getPerms: () => ButlerPermissions) {
  return async function butlerPreToolUse(raw: unknown): Promise<HookJSONOutput> {
    const hook = raw as { hook_event_name?: string; tool_name?: string; tool_input?: unknown }
    if (hook.hook_event_name !== 'PreToolUse' || hook.tool_name !== 'Bash') return { continue: true }
    if (!normalize(getPerms()).redlines) return { continue: true }
    const ti = (hook.tool_input as Record<string, unknown> | undefined) ?? {}
    const command = typeof ti['command'] === 'string' ? (ti['command'] as string) : ''
    if (!command) return { continue: true }
    const redline = isRedlineBash(command)
    if (!redline.blocked) return { continue: true }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: redline.reason ?? '该命令被安全红线禁止。'
      }
    }
  }
}

/**
 * 把当前权限翻成给秘书自己看的几行说明(拼进系统提示)。**必须准确**:说她没有终端她就
 * 不会去试(白烧回合 + 一串红色失败卡),说她有终端她才会真动手。
 */
export function describeButlerPowers(
  perms: ButlerPermissions | null | undefined,
  dirs: { work: string; home: string }
): string[] {
  const p = normalize(perms)
  const lines: string[] = []
  if (p.level === 'full') {
    lines.push(
      '**你有本机的完整操作权限**:可以用终端(Bash)、读写文件、调用所有已接入的 MCP 工具。用户已经明确授权你直接动手,不需要逐步征求许可——想清楚了就做,做完汇报结果。',
      // Read/Write/Edit 不做 `~` 展开(把 '~/x' 当字面路径),所以直接把真实 home 告诉她。
      `你的默认工作目录是 Selena 的数据目录(${dirs.work});用户的主目录是 ${dirs.home} —— 动用户自己的文件时用**绝对路径**(文件类工具不会展开 ~)。`,
      '但仍要有分寸:删除大量文件、发布/推送、花钱、给别人发消息这类不可逆的事,动手前先用一句话说明你要做什么。'
    )
    if (p.redlines) lines.push('极少数灾难命令(sudo、rm -rf /、把网上脚本管道给 shell、格式化磁盘)会被系统直接拦下,别去试。')
  } else if (p.level === 'readonly') {
    lines.push(
      '你现在是**只看不动**:可以查看本机文件(Read/Glob/Grep)、联网、查消息和待办清单;但**什么都不能改** —— 不能写文件、不能跑命令,也**不能新建/修改待办、不能建日程**(调了会被拒)。要改东西时,把该怎么改讲清楚让用户自己动手,或请用户把你的权限调成「只用自己的工具」(能记事、能约会议)或「全权」。'
    )
  } else {
    lines.push(
      '你**没有终端、没有文件系统**:Bash、Read、Write、Grep 这类工具一律不可用,调了也会被拒绝,别去尝试。需要查系统信息时依据上下文或联网查;查不到就如实说。',
      '但你自己的工具照常可用:待办/提醒/待裁决、已接入的消息与日历(查会话、查建日程、约会议)、联网搜索 —— 这些事你可以直接办。'
    )
  }
  if (p.deny.length) lines.push(`用户明确禁用了这些工具,永远不要调用:${p.deny.join('、')}。`)
  if (p.allow.length) lines.push(`此外用户额外放行了:${p.allow.join('、')}。`)
  lines.push('(权限可能被用户随时调整,以工具的实际调用结果为准;被拒绝时如实转告原因,不要反复重试。)')
  return lines
}
