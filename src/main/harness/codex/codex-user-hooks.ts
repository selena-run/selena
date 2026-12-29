// ─────────────────────────────────────────────────────────────────────────────
// 用户自定义 hook 在 Codex 会话里怎么跑(12-23)
// ─────────────────────────────────────────────────────────────────────────────
//
// 和 Claude 那边同一份配置、同一个约定(main/hook-shell.ts):命令打印的东西作为一句旁白给模型看,**拦不了任何操作**。
// 所以不把用户的命令直接登记成 Codex 的 hook —— Codex 的原生 hook 退出码 2 / permissionDecision 都能拦,那就越权了。
// 登记的是 Selena 自己的脚本(codex-secrets.ts 的 hook host,`user` 通道),事件送到主进程,由这里挑出该跑的命令执行,
// 只把 stdout 包成 `additionalContext` 还回去。
//
// 实测依据(0.180.0,GPT 和 DeepSeek,.selena-out/codex-run/steps-al-{hooks,g}.mjs):
//   · 下面九个事件都真触发。SessionStart 在第一轮开头才来(晚于 thread/start 的回包,登记来得及)。
//   · `additionalContext` 只在 CONTEXT_EVENTS 那五个里进模型,别的事件带了会被 Codex 当成格式错误。
//   · 改文件是 `apply_patch`,一次可以带好几个文件,`tool_input.command` 是补丁全文;派子代理是 `collaborationspawn_agent`。
//     用户的 matcher 写的是 Claude 的工具名(`Edit|Write`、`Agent`),这里换成那一套再比。
//   · 子代理里的事件 `session_id` 仍是父线程的,另带 `agent_id` / `agent_type`。
//
// R7:不许 import electron。真正执行命令的函数由 codex-local 注入。

import { resolve } from 'node:path'
import type { CodexHookHandler, CodexHookHost, CodexHookInput, CodexHookOutput } from './codex-secrets'

export interface CodexUserHook {
  event: string
  matcher?: string
  command: string
}

export interface CodexSessionUserHooks {
  host: CodexHookHost
  list: readonly CodexUserHook[]
  /** 跑一条命令(stdin = `inputJson`),回 stdout。失败就抛,这里当它没跑过。 */
  run: (command: string, cwd: string, inputJson: string, signal: AbortSignal) => Promise<string>
}

/** Codex 有、而且会送到这里的事件。SessionEnd 不在内:线程退订后 Codex 不发,由会话结束时 Selena 自己跑。 */
export const CODEX_HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact', 'PostCompact', 'SubagentStart', 'SubagentStop'] as const

const CONTEXT_EVENTS: ReadonlySet<string> = new Set(['PreToolUse', 'PostToolUse', 'SessionStart', 'UserPromptSubmit', 'SubagentStart'])
/** 同时跑几条(一个大补丁 × 几条 hook,别一口气起几十个进程)。 */
const PARALLEL = 8
/** 一次事件攒的旁白最多多少字(单条 4000 字的上限在 hook-shell.ts)。 */
const CONTEXT_CAP = 12_000

/** 这段会话要请 Codex 送过来的事件(去重,固定顺序 —— 受信 hash 按这份标定)。 */
export function codexHookEventsOf(list: readonly CodexUserHook[]): string[] {
  return CODEX_HOOK_EVENTS.filter((e) => list.some((h) => h.event === e && h.command.trim()))
}

/** matcher 的规矩同 Claude Code:空 / `*` = 全部;只有字母数字、下划线、`|` = 按名字精确比;否则当正则。写坏了的正则谁也不中。 */
export function hookMatches(matcher: string | undefined, names: readonly string[]): boolean {
  if (!matcher || matcher === '*') return true
  if (/^[\w|]+$/.test(matcher)) return matcher.split('|').some((m) => names.includes(m))
  try {
    const re = new RegExp(matcher)
    return names.some((n) => re.test(n))
  } catch {
    return false
  }
}

const PATCH_FILE_RE = /^\*\*\* (Add|Update|Delete) File: (.+)$/

/** apply_patch 的补丁 → 每个文件一次 Edit / Write(和工具卡、审批卡同一套叫法)。认不出文件就回空。 */
export function patchCalls(patch: string, cwd: string): Array<{ tool: 'Edit' | 'Write'; input: Record<string, unknown> }> {
  const parts: Array<{ tool: 'Edit' | 'Write'; file: string; lines: string[] }> = []
  for (const line of patch.split('\n')) {
    const m = PATCH_FILE_RE.exec(line)
    if (m) parts.push({ tool: m[1] === 'Add' ? 'Write' : 'Edit', file: resolve(cwd, m[2].trim()), lines: [] })
    if (line !== '*** End Patch') parts.at(-1)?.lines.push(line)
  }
  return parts.map((p) => ({ tool: p.tool, input: { file_path: p.file, patch: p.lines.join('\n').trimEnd() } }))
}

/** 一次 Codex 事件 → 按 Claude 的说法是哪几次(补丁会拆开),各自拿什么名字去比 matcher。 */
function occurrences(input: CodexHookInput, originalCommand: (itemId: string, command: string) => string): Array<{ names: string[]; input: CodexHookInput }> {
  const raw = input as CodexHookInput & Record<string, unknown>
  const ev = input.hook_event_name
  if (ev !== 'PreToolUse' && ev !== 'PostToolUse') {
    const field = ev === 'SessionStart' ? raw['source'] : ev === 'PreCompact' || ev === 'PostCompact' ? raw['trigger'] : ev === 'SubagentStart' || ev === 'SubagentStop' ? raw['agent_type'] : undefined
    return [{ names: typeof field === 'string' ? [field] : [], input }]
  }
  const tool = input.tool_name ?? ''
  const command = input.tool_input?.['command']
  if (tool === 'apply_patch' && typeof command === 'string') {
    const calls = patchCalls(command, input.cwd ?? '/')
    if (calls.length > 0) return calls.map((c) => ({ names: [c.tool, tool], input: { ...input, tool_name: c.tool, tool_input: c.input } }))
  }
  if (tool === 'Bash' && typeof command === 'string' && input.tool_use_id) {
    // 引用了密钥 / 带 sudo 的命令被 Selena 包过一层:给用户的 hook 看模型写的那句。
    return [{ names: [tool], input: { ...input, tool_input: { ...input.tool_input, command: originalCommand(input.tool_use_id, command) } } }]
  }
  if (tool.endsWith('spawn_agent')) return [{ names: ['Agent', 'Task', tool], input: { ...input, tool_name: 'Agent' } }]
  return [{ names: [tool], input }]
}

async function pooled<T, R>(items: readonly T[], run: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await run(items[i])
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker))
  return out
}

export interface CodexUserHookLane {
  handle: CodexHookHandler
  /** 会话结束:SessionEnd 的那几条。不等结果。 */
  sessionEnd(sessionId: string): void
}

export function createCodexUserHooks(opts: Pick<CodexSessionUserHooks, 'list' | 'run'> & { cwd: string; originalCommand?: (itemId: string, command: string) => string }): CodexUserHookLane {
  const original = opts.originalCommand ?? ((_id: string, c: string) => c)

  async function runAll(input: CodexHookInput, signal: AbortSignal): Promise<string[]> {
    const hooks = opts.list.filter((h) => h.event === input.hook_event_name && h.command.trim())
    if (hooks.length === 0) return []
    const jobs = occurrences(input, original).flatMap((o) => hooks.filter((h) => hookMatches(h.matcher, o.names)).map((h) => ({ command: h.command, input: o.input })))
    // 坏脚本(不存在、超时、非零退出)不能让会话卡住:当它没跑过。
    const outs = await pooled(jobs, (j) => opts.run(j.command, j.input.cwd || opts.cwd, JSON.stringify(j.input), signal).catch(() => ''))
    return outs.map((s) => s.trim()).filter(Boolean)
  }

  return {
    async handle(input, signal): Promise<CodexHookOutput> {
      const said = await runAll(input, signal)
      if (said.length === 0 || !CONTEXT_EVENTS.has(input.hook_event_name)) return {}
      return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: said.join('\n').slice(0, CONTEXT_CAP) } }
    },
    sessionEnd(sessionId) {
      void runAll({ hook_event_name: 'SessionEnd', session_id: sessionId, cwd: opts.cwd, reason: 'other' } as CodexHookInput, new AbortController().signal)
    }
  }
}
