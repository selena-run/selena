// ─────────────────────────────────────────────────────────────────────────────
// 用户在 Selena 里配的子代理、工具开关 → Cursor 开会话时的选项
// ─────────────────────────────────────────────────────────────────────────────
//
// 工具开关的名字是 Claude 的。Cursor 有同类工具的走 `disallowedTools`(从模型手里拿走);只禁某些命令、MCP 工具这类
// 写得更细的,进这段会话的「永不允许」名单,在审批那一步拒。
//
// ⚠️ `disallowedTools` 只管主代理,而联网、搜索、读工作区里的文件引擎从不来问。所以关了其中任何一个,就连派子代理
//    一起关掉 —— 否则它派个子代理照样能用,开关等于没关。
//
// R7:不许 import electron。纯函数。

import type { ToolPolicy } from '../../../shared/tool-policy'
import type { CursorAgentDef } from './cursor-protocol'

export interface CursorUserAgent {
  name: string
  description: string
  prompt: string
  model?: string
  tools?: string[]
  disallowedTools?: string[]
}

export interface CursorUserSetup {
  agents?: Record<string, CursorAgentDef>
  disallowedTools: string[]
  /** 并进「永不允许」名单。 */
  deny: string[]
  /** 提问工具被关了。 */
  noAsk: boolean
}

/** 画一张图存成文件。引擎替用户点了同意,不来问。 */
const IMAGE = 'generateImage'

/**
 * Claude 的工具名(任何一个被点名禁了就算关)→ Cursor 的。`deny` = 会来问的,关掉时也进「永不允许」;
 * `silent` = 从不来问的。
 */
const MAP: ReadonlyArray<{ claude: string[]; cursor: string[]; deny?: string[]; silent?: true }> = [
  { claude: ['Bash'], cursor: ['shell'], deny: ['Bash'] },
  { claude: ['Read'], cursor: ['read', 'ls', 'readLints'], silent: true },
  { claude: ['Grep'], cursor: ['grep', 'semSearch'], silent: true },
  { claude: ['Glob'], cursor: ['glob'], silent: true },
  { claude: ['Edit', 'Write', 'MultiEdit'], cursor: ['edit', 'delete', 'applyAgentDiff', IMAGE], deny: ['Edit', 'Write', 'MultiEdit'] },
  { claude: ['WebSearch'], cursor: ['webSearch'], silent: true },
  { claude: ['WebFetch'], cursor: ['webFetch'], silent: true },
  { claude: ['TodoWrite', 'TaskCreate'], cursor: ['updateTodos', 'readTodos'] },
  { claude: ['Agent', 'Task'], cursor: ['task'] }
]

/**
 * 一直拿走的两样:
 *  · 引擎自己的提问工具:在 SDK 里一律被拒,留着只会让模型白试一次。提问走 Selena 的(cursor-ask-tool.ts)。
 *  · 往后台命令里喂输入:既不来问,也不报出来。批准过一个 `bash` 或 `ssh`,它就能在里面随便跑别的。
 */
const ALWAYS_OFF = ['askQuestion', 'writeShellStdin']

const CLAUDE_MODEL_RE = /^inherit$|(^|[/.\-_])(claude|sonnet|opus|haiku|fable|opusplan)/i
const base = (rule: string): string => rule.split('(')[0].trim()

export function cursorUserSetup(policy: ToolPolicy, agents: readonly CursorUserAgent[] = []): CursorUserSetup {
  const blocked = new Set((policy.disallowedTools ?? []).filter((r) => !r.includes('(')))
  const allowed = policy.tools ? new Set(policy.tools.map(base)) : null
  const off = (names: string[]): boolean => names.some((n) => blocked.has(n)) || (allowed !== null && !names.some((n) => allowed.has(n)))

  const disallowed = new Set<string>(ALWAYS_OFF)
  const deny = new Set((policy.disallowedTools ?? []).filter((r) => r.includes('(') || r.startsWith('mcp__')))
  for (const m of MAP) {
    if (!off(m.claude)) continue
    for (const t of m.cursor) disallowed.add(t)
    // 子代理手里还有这些工具,但它们会来问:在名单上拒。
    for (const d of m.deny ?? []) deny.add(d)
    if (m.silent) disallowed.add('task')
  }
  const defs = disallowed.has('task') ? [] : agents
  return {
    ...(defs.length ? { agents: Object.fromEntries(defs.map((a) => [a.name, agentDef(a)])) } : {}),
    disallowedTools: [...disallowed],
    deny: [...deny],
    noAsk: off(['AskUserQuestion'])
  }
}

/** SDK 的自定义子代理没有自己的工具单子:用户给它限了工具的,只能写进说明里。 */
function agentDef(a: CursorUserAgent): CursorAgentDef {
  const own = cursorUserSetup({ ...(a.tools ? { tools: a.tools } : {}), ...(a.disallowedTools ? { disallowedTools: a.disallowedTools } : {}) })
  const limits = [
    ...(own.disallowedTools.includes('shell') ? ['不要运行命令。'] : []),
    ...(own.disallowedTools.includes('edit') ? ['不要新建、修改或删除任何文件。'] : []),
    ...(own.disallowedTools.includes('webSearch') || own.disallowedTools.includes('webFetch') ? ['不要联网搜索或抓取网页。'] : [])
  ]
  return {
    description: a.description,
    prompt: limits.length ? `${a.prompt}\n\n${limits.join('\n')}` : a.prompt,
    // 填的多半是 Claude 的模型名,Cursor 的编号不一样:跟着主对话走。
    model: a.model && !CLAUDE_MODEL_RE.test(a.model) ? { id: a.model } : 'inherit'
  }
}

/**
 * 秘书会话要从模型手里拿走的工具。`allows` = 秘书此刻的权限准不准这个(Claude 名字的)工具。
 * 只看引擎**不来问**的那几样:跑命令、改文件每次都会来问,当场按最新的权限判,不用在这儿拿走。
 */
export function cursorButlerDisallowed(allows: (claudeTool: string) => boolean): string[] {
  const out = new Set<string>(ALWAYS_OFF)
  for (const m of MAP) if (!m.deny && !m.claude.some(allows)) for (const t of m.cursor) out.add(t)
  if (!allows('Write')) out.add(IMAGE)
  // 子代理不受这份单子管(理由见文件头)。
  if (out.size > ALWAYS_OFF.length) out.add('task')
  return [...out]
}
