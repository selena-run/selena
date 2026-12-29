// ─────────────────────────────────────────────────────────────────────────────
// 用户在 Selena 里配的东西 → Codex 逐线程的 config 和说明(12-23)
// ─────────────────────────────────────────────────────────────────────────────
//
// 自定义子代理、工具开关、自动整理的窗口、agent 用的 shell。Claude 那边是 SDK 的会话选项,Codex 没有一一对应的口子,
// 这里换成 `thread/start | resume | fork` 的 `config` 覆盖 + developerInstructions 里的几句话。
//
// 实测依据(0.180.0,GPT 和 DeepSeek 各跑过,.selena-out/codex-run/steps-al-*.mjs):
//   · 子代理 = `agents: { 名字: { description, config_file: 绝对路径.toml } }`,文件开线程之前就得在。角色文件里的
//     `web_search`、`features.shell_tool` 真的会把工具从子代理手里拿走;`sandbox_mode` 不生效(子线程沿用父线程的沙箱)。
//   · 只列出来不够:spawn_agent 自己的说明要求「用户明确要求才派」,所以说明里要写清这些是用户配好、同意派的。
//   · 计划工具默认**不给**:`tools.update_plan.enabled = true` 才有 `turn/plan/updated`(待办清单靠它)。
//   · `model_auto_compact_token_limit` 到了就自动整理。
//   · shell 没有配置键,只能要求它每次填 exec_command 的 `shell` 参数 —— 是请求,不是保证。
//
// R7:不许 import electron。纯函数;角色文件由 codex-local 写盘。

import { compactTriggerAt } from '../../../shared/model-config'
import type { ToolPolicy } from '../../../shared/tool-policy'
import { unwrapShellCommand } from './codex-translate'

export interface CodexUserAgent {
  name: string
  description: string
  prompt: string
  model?: string
  tools?: string[]
  disallowedTools?: string[]
}

/** 一段会话开线程时要带的那一份。 */
export interface CodexUserSetup {
  config: Record<string, unknown>
  /** 接在 developerInstructions 后面;没有要说的就是 undefined。 */
  instructions?: string
  /** 不许它用提问卡(AskUserQuestion 被关掉)。 */
  noAsk?: boolean
}

export interface CodexToolSetup {
  config: Record<string, unknown>
  /** 并进这段会话「永不允许」名单的条目(Broker 第 1 步,对所有模式都生效)。 */
  deny: string[]
  noAsk: boolean
  noAgents: boolean
}

const READS = ['Read', 'Grep', 'Glob']
const EDITS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
const base = (rule: string): string => rule.split('(')[0].trim()

/**
 * 工具开关(名字是 Claude 的)→ Codex。能整个拿走的走 config;拿不走的(改文件、只禁某些命令、MCP 工具)进名单,在审批那一步拒。
 *
 * Codex 读文件也是跑命令。所以禁了 Bash、但还允许 Read / Grep / Glob 时留着 shell、把 Bash 放进名单:它自己认定安全的
 * 只读命令照跑,别的一律拒。读也不许了才把 shell 整个拿走。
 */
export function codexToolSetup(policy: ToolPolicy): CodexToolSetup {
  const blocked = new Set((policy.disallowedTools ?? []).filter((r) => !r.includes('(')))
  const allowed = policy.tools ? new Set(policy.tools.map(base)) : null
  const off = (name: string): boolean => blocked.has(name) || (allowed !== null && !allowed.has(name))
  /** 几个 Claude 工具对应 Codex 的同一个:点名禁了任何一个,或者白名单里一个都没有,就算关。 */
  const groupOff = (names: string[]): boolean => names.some((n) => blocked.has(n)) || (allowed !== null && !names.some((n) => allowed.has(n)))

  const noAgents = groupOff(['Agent', 'Task'])
  const features: Record<string, boolean> = {}
  if (noAgents) features['multi_agent'] = false
  if (off('Bash') && READS.every(off)) features['shell_tool'] = false

  const deny = new Set((policy.disallowedTools ?? []).filter((r) => r.includes('(') || r.startsWith('mcp__')))
  for (const n of ['Bash', ...EDITS]) if (off(n)) deny.add(n)
  return {
    config: {
      tools: { update_plan: { enabled: !groupOff(['TodoWrite', 'TaskCreate']) } },
      ...(groupOff(['WebSearch', 'WebFetch']) ? { web_search: 'disabled' } : {}),
      ...(Object.keys(features).length > 0 ? { features } : {})
    },
    deny: [...deny],
    noAsk: groupOff(['AskUserQuestion']),
    noAgents
  }
}

/** TOML 基本字符串。和 JSON 字符串几乎一样,差两处:U+007F 要转义,孤立代理对没法写。 */
function tomlString(s: string): string {
  const wellFormed = s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
  return JSON.stringify(wellFormed).replace(/\x7f/g, '\\u007f')
}

/** 子代理里填的模型多半是 Claude 的(sonnet / haiku / inherit …),Codex 不认:跟着父对话的模型走。 */
const CLAUDE_MODEL_RE = /^inherit$|(^|[/.\-_])(claude|sonnet|opus|haiku|fable|opusplan)/i

/** 一个子代理的角色文件。 */
export function codexAgentToml(a: CodexUserAgent): string {
  const t = codexToolSetup({ ...(a.tools ? { tools: a.tools } : {}), ...(a.disallowedTools ? { disallowedTools: a.disallowedTools } : {}) })
  const features = t.config['features'] as Record<string, boolean> | undefined
  // 审批名单是整段会话共用的,拦不到单个子代理头上:拿不走的那几样只能写进它的说明里。
  const limits = [
    ...(t.deny.includes('Bash') && features?.['shell_tool'] !== false ? ['只运行读取类的命令,不运行会改动任何东西的命令。'] : []),
    ...(t.deny.includes('Edit') || t.deny.includes('Write') ? ['不要新建、修改或删除任何文件。'] : [])
  ]
  const prompt = limits.length > 0 ? `${a.prompt}\n\n${limits.join('\n')}` : a.prompt
  const lines = [`name = ${tomlString(a.name)}`, `description = ${tomlString(a.description)}`, `developer_instructions = ${tomlString(prompt)}`]
  if (a.model && !CLAUDE_MODEL_RE.test(a.model)) lines.push(`model = ${tomlString(a.model)}`)
  if (t.config['web_search']) lines.push('web_search = "disabled"')
  if (features) lines.push('', '[features]', ...Object.entries(features).map(([k, v]) => `${k} = ${v}`))
  return `${lines.join('\n')}\n`
}

export interface CodexUserSetupInput {
  policy: ToolPolicy
  agents: readonly CodexUserAgent[]
  /** 把角色文件写到盘上,回绝对路径;写不成回 null(那一个就不带)。 */
  writeAgentFile: (name: string, toml: string) => string | null
  /** 设置里「agent 命令用的 shell」解析出来的绝对路径。 */
  shell: string | null
  /** 设置里的压缩窗口(0 / 缺席 = 关,按 Codex 自己的规则)。 */
  compactWindow?: number
}

export function codexUserSetup(i: CodexUserSetupInput): CodexUserSetup {
  const tools = codexToolSetup(i.policy)
  const config: Record<string, unknown> = { ...tools.config }
  const notes: string[] = []

  const agents = tools.noAgents ? [] : i.agents.flatMap((a) => {
    const file = i.writeAgentFile(a.name, codexAgentToml(a))
    return file ? [{ a, file }] : []
  })
  if (agents.length > 0) {
    config['agents'] = Object.fromEntries(agents.map(({ a, file }) => [a.name, { description: a.description, config_file: file }]))
    notes.push(
      [
        '## 用户配好的子代理',
        '下面这些子代理是用户自己配的。任务符合某一个的说明时,就用 spawn_agent 派给它,`agent_type` 填它的名字 —— 用户配了它,就等于明确要求在合适的时候派。',
        ...agents.map(({ a }) => `- \`${a.name}\`:${a.description.replace(/\s+/g, ' ')}`)
      ].join('\n')
    )
  }

  const limit = i.compactWindow ? compactTriggerAt(i.compactWindow) : 0
  if (limit > 0) config['model_auto_compact_token_limit'] = limit

  // 审批那边只认得几个固定位置的外壳(unwrapShellCommand);别处的 shell 会让每条命令都解不开、全变成要批的,不如不提。
  if (i.shell && unwrapShellCommand(`${i.shell} -lc true`) === 'true') {
    notes.push(`## 命令用的 shell\n用户指定了 shell:每次用 exec_command 运行命令,\`shell\` 参数都填 \`${i.shell}\`。`)
  }
  if ((config['tools'] as { update_plan: { enabled: boolean } }).update_plan.enabled) {
    notes.push('## 待办清单\n上面说的 task-list tool,在这里就是 `update_plan`。')
  }
  return { config, ...(notes.length > 0 ? { instructions: notes.join('\n\n') } : {}), ...(tools.noAsk ? { noAsk: true } : {}) }
}
