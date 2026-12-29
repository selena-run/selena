import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../shared/agent'
import type { AcpToolCall } from './acp-protocol'
import { canonCallsOf, createAcpTranslator, type AcpTranslator } from './acp-translate'

// fixtures/ 是 12-22 用 codex-acp 2.16.1 + litellm(deepseek-v4-flash)真录的会话,已脱敏、连着的
// 文字块已用 scripts/compact-acp-fixture.mjs 合并。每行 {dir:'in'|'out', m}。
const FIX = join(__dirname, 'fixtures')

interface Replay {
  events: AgentEvent[]
  unknown: string[]
  /** 每轮 finish 之前的事件条数(切轮用)。 */
  turnEnds: number[]
}

/**
 * 按 acp-session 的用法喂:session/update → update;request_permission → seed(选了 cancel 的再
 * noteDenied);session/prompt 的响应 → finish。`fromLine` 之前的行不喂(session/load 期间翻译是关着的)。
 */
function replay(name: string, fromLine = 0): Replay {
  const unknown: string[] = []
  const t = createAcpTranslator({ runId: 'r', onUnknown: (m) => unknown.push(m) })
  const events: AgentEvent[] = []
  const turnEnds: number[] = []
  const permIds = new Map<unknown, string>()
  const lines = readFileSync(join(FIX, `codex-acp-2.16.1-${name}.jsonl`), 'utf8').split('\n')
  lines.forEach((line, i) => {
    if (!line.trim() || i + 1 < fromLine) return
    const x = JSON.parse(line) as { dir: string; m: Record<string, any> }
    const m = x.m
    if (x.dir === 'in' && m.method === 'session/update') events.push(...t.update(m.params.update))
    else if (x.dir === 'in' && m.method === 'session/request_permission') {
      t.seed(m.params.toolCall)
      permIds.set(m.id, m.params.toolCall.toolCallId)
    } else if (x.dir === 'out' && m.result?.outcome && permIds.has(m.id)) {
      if (m.result.outcome.optionId === 'cancel') t.noteDenied(permIds.get(m.id)!, '你拒绝了这条命令。')
    } else if (x.dir === 'in' && m.result && 'stopReason' in m.result) {
      turnEnds.push(events.length)
      events.push(...t.finish(m.result.stopReason, m.result.usage))
    }
  })
  return { events, unknown, turnEnds }
}

type ToolEv = Extract<AgentEvent, { kind: 'tool' }>
const tools = (evs: AgentEvent[]): ToolEv[] => evs.filter((e): e is ToolEv => e.kind === 'tool')
const ofKind = <K extends AgentEvent['kind']>(evs: AgentEvent[], k: K): Array<Extract<AgentEvent, { kind: K }>> =>
  evs.filter((e): e is Extract<AgentEvent, { kind: K }> => e.kind === k)

function expectToolsPaired(evs: AgentEvent[]): void {
  const open = new Set<string>()
  for (const e of tools(evs)) {
    if (e.status === 'start') {
      expect(open.has(e.toolUseId), `重复 start ${e.toolUseId}`).toBe(false)
      open.add(e.toolUseId)
    } else {
      expect(open.delete(e.toolUseId), `孤立 done ${e.toolUseId}`).toBe(true)
    }
  }
  expect([...open]).toEqual([])
}

function expectThinkingPaired(evs: AgentEvent[]): void {
  let depth = 0
  for (const e of evs) {
    if (e.kind === 'thinking-start') depth++
    if (e.kind === 'thinking-stop') depth--
    expect(depth === 0 || depth === 1).toBe(true)
  }
  expect(depth).toBe(0)
}

/** 每个 assistant-text 都等于它前面那串 delta 拼起来(渲染层 finalizeStream 拿它替换流式气泡)。 */
function expectTextMatchesDeltas(evs: AgentEvent[]): void {
  let acc = ''
  for (const e of evs) {
    if (e.kind === 'assistant-delta') acc += e.text
    if (e.kind === 'assistant-text') {
      expect(e.text).toBe(acc)
      acc = ''
    }
  }
  expect(acc).toBe('')
}

describe('acp-translate:真录回放', () => {
  it.each([
    ['basic', 0],
    ['perm', 0],
    ['load', 24],
    ['load', 0], // 连 session/load 的历史回放一起喂,也不能留下开着的行
    ['plan', 0]
  ] as const)('%s(从第 %d 行):工具 / 思考成对、正文等于 delta 之和、没有认不得的类型', (name, from) => {
    const { events, unknown } = replay(name, from)
    expect(unknown).toEqual([])
    expectToolsPaired(events)
    expectThinkingPaired(events)
    expectTextMatchesDeltas(events)
    // 认得的 kind 都归一到了规范名,没有降级成通用行。
    expect(tools(events).filter((e) => e.tool.startsWith('acp:'))).toEqual([])
  })

  it('basic:标成 read 但没 rawInput 的 ls 画成「查看文件」,细节是 agent 的 title;命令解掉外壳', () => {
    const { events } = replay('basic')
    const starts = tools(events).filter((e) => e.status === 'start')
    expect(starts.map((e) => [e.tool, e.detail])).toEqual([
      ['Read', 'List files'],
      ['Bash', "printf 'hi' > hello.txt"]
    ])
    expect(starts[0].argSummary).toBeUndefined()
    expect(ofKind(events, 'title').map((e) => e.title)).toHaveLength(1)
    expect(ofKind(events, 'context-ceiling')).toEqual([{ kind: 'context-ceiling', runId: 'r', ceiling: 258400, autoCompact: false }])
    expect(ofKind(events, 'usage')).toEqual([
      { kind: 'usage', runId: 'r', turnTokens: 29719, thinkingTokens: 39, sessionTokens: 29719, turnCostUsd: 0, sessionCostUsd: 0, contextTokens: 10034 }
    ])
    // 成功轮不出 result / notice。
    expect(ofKind(events, 'result')).toEqual([])
    expect(ofKind(events, 'notice')).toEqual([])
  })

  it('perm:拒了的命令 done 带拒绝原话;取消的两轮出「已停止。」;取消前流到一半的正文照样封口', () => {
    const { events, turnEnds } = replay('perm')
    const dones = tools(events).filter((e) => e.status === 'done')
    expect(dones[0]).toMatchObject({ tool: 'Bash', isError: true, output: '你拒绝了这条命令。', label: '运行一个命令 ✗' })
    expect(dones[1]).toMatchObject({ tool: 'Bash', label: '运行一个命令 ✓' })
    expect(dones[1].isError).toBeUndefined()
    // Read 不带输出(同 Claude:只有命令 / MCP / 出错的带)。
    expect(dones[2]).toMatchObject({ tool: 'Read' })
    expect(dones[2].output).toBeUndefined()
    expect(ofKind(events, 'notice').map((e) => e.text)).toEqual(['已停止。', '已停止。'])
    // 第三轮:取消时论文写了一半,assistant-text 出在「已停止。」之前。
    const last = events.slice(turnEnds[2])
    expect(last.map((e) => e.kind)).toEqual(['assistant-text', 'notice'])
    expect((last[0] as { text: string }).text.startsWith('# The History of the Shell')).toBe(true)
    // usage 只在有 usage 的那轮出(取消轮 usage 是 null)。
    expect(ofKind(events, 'usage').map((e) => [e.turnTokens, e.sessionTokens])).toEqual([[29433, 29433]])
  })

  it('load:edit 的 diff 画成 diff 卡;审批请求只带 locations,合并后仍是 Edit', () => {
    const { events } = replay('load', 24)
    const edit = tools(events).find((e) => e.tool === 'Edit' && e.status === 'start')!
    expect(edit.change).toEqual({ filePath: '/work/ws/README.md', hunks: [{ oldText: '# demo\n', newText: '# demo\nbye\n' }] })
    expect(edit.detail).toBe('/work/ws/README.md')
  })

  it('plan:双引号拼接的命令解对;plan-review 经 seed 画成「查看执行方案」;两轮 token 累计', () => {
    const { events } = replay('plan')
    const bash = tools(events).filter((e) => e.tool === 'Bash' && e.status === 'start').map((e) => e.detail)
    expect(bash).toContain(`ls -la && rg -l -i "license|copyright" --hidden -g '!.git' . | head -20`)
    const plan = tools(events).filter((e) => e.tool === 'ExitPlanMode')
    expect(plan.map((e) => [e.status, e.label])).toEqual([
      ['start', '查看执行方案…'],
      ['done', '查看执行方案 ✓']
    ])
    expect(plan[0].detail).toMatch(/^\*\*Add MIT LICENSE file\*\*/)
    expect(ofKind(events, 'usage').map((e) => [e.turnTokens, e.sessionTokens])).toEqual([
      [61807, 61807],
      [131191, 192998]
    ])
    // 失败的命令(git log 在空仓库退出码非 0)标错并带输出。
    const failed = tools(events).filter((e) => e.status === 'done' && e.isError).map((e) => e.output ?? '')
    expect(failed).toHaveLength(2)
    expect(failed[0]).toContain("'@@' is not a valid hunk header")
    expect(failed[1]).toContain('does not have any commits yet')
  })
})

// ── 合成 ──────────────────────────────────────────────────────────────────

const tc = (x: Partial<AcpToolCall> & { toolCallId?: string }): AcpToolCall => ({ toolCallId: 't1', ...x })
const up = (sessionUpdate: string, x: Record<string, unknown> = {}): { sessionUpdate: string; [k: string]: unknown } => ({ sessionUpdate, ...x })
const run = (t: AcpTranslator, ...us: Array<{ sessionUpdate: string; [k: string]: unknown }>): AgentEvent[] => us.flatMap((u) => t.update(u))

describe('canonCallsOf', () => {
  it('带 rawInput.command 的一律当 Bash,不看 kind(标成 read 的 rm 也不能当 Read 放掉)', () => {
    expect(canonCallsOf(tc({ kind: 'read', rawInput: { command: "/bin/bash -lc 'rm -rf x'" } }))).toEqual([{ tool: 'Bash', input: { command: 'rm -rf x' } }])
    expect(canonCallsOf(tc({ kind: 'search', locations: [{ path: '/a' }], rawInput: { command: 'rg foo' } }))).toEqual([{ tool: 'Bash', input: { command: 'rg foo' } }])
  })

  it('解不开的外壳按原文给闸(fail-closed,不当成空命令)', () => {
    expect(canonCallsOf(tc({ kind: 'execute', rawInput: { command: '/bin/bash -lc "echo $HOME"' } }))).toEqual([{ tool: 'Bash', input: { command: '/bin/bash -lc "echo $HOME"' } }])
  })

  it('数组形式的命令:[sh,-lc,x] 取 x;其它数组按 shell 引号拼', () => {
    expect(canonCallsOf(tc({ kind: 'execute', rawInput: { command: ['/bin/zsh', '-lc', 'ls -la'] } }))).toEqual([{ tool: 'Bash', input: { command: 'ls -la' } }])
    expect(canonCallsOf(tc({ kind: 'execute', rawInput: { command: ['rm', '-f', 'a b'] } }))).toEqual([{ tool: 'Bash', input: { command: "rm -f 'a b'" } }])
  })

  it('有副作用但信息不够 → null(审批时拒)', () => {
    expect(canonCallsOf(tc({ kind: 'execute', title: 'run' }))).toBeNull()
    expect(canonCallsOf(tc({ kind: 'execute', rawInput: { command: 42 } }))).toBeNull()
    expect(canonCallsOf(tc({ kind: 'edit', title: 'Edit files' }))).toBeNull()
    expect(canonCallsOf(tc({ kind: 'delete' }))).toBeNull()
    expect(canonCallsOf(tc({ kind: 'move', locations: [{ path: '/a' }] }))).toBeNull()
  })

  it('edit:有旧文 → Edit,没旧文 → Write;一个 diff 一条', () => {
    expect(
      canonCallsOf(
        tc({
          kind: 'edit',
          content: [
            { type: 'diff', path: '/w/a', oldText: 'x', newText: 'y' },
            { type: 'diff', path: '/w/b', oldText: null, newText: 'new' },
            { type: 'diff', path: '/w/c', oldText: '', newText: 'n2' }
          ]
        })
      )
    ).toEqual([
      { tool: 'Edit', input: { file_path: '/w/a', old_string: 'x', new_string: 'y' } },
      { tool: 'Write', input: { file_path: '/w/b', content: 'new' } },
      { tool: 'Write', input: { file_path: '/w/c', content: 'n2' } }
    ])
  })

  it('edit 只有 locations(codex-acp 的审批请求就是这样)→ 按路径的 Edit,闸照样判项目内外', () => {
    expect(canonCallsOf(tc({ kind: 'edit', locations: [{ path: '/etc/hosts' }] }))).toEqual([{ tool: 'Edit', input: { file_path: '/etc/hosts', old_string: '', new_string: '' } }])
  })

  it('delete → rm,move → mv(路径带引号)', () => {
    expect(canonCallsOf(tc({ kind: 'delete', locations: [{ path: '/w/my file' }] }))).toEqual([{ tool: 'Bash', input: { command: "rm -- '/w/my file'" } }])
    expect(canonCallsOf(tc({ kind: 'delete', content: [{ type: 'diff', path: '/w/a', oldText: 'x', newText: '' }] }))).toEqual([{ tool: 'Bash', input: { command: 'rm -- /w/a' } }])
    expect(canonCallsOf(tc({ kind: 'move', locations: [{ path: '/w/a' }, { path: "/w/it's" }] }))).toEqual([{ tool: 'Bash', input: { command: `mv -- /w/a '/w/it'\\''s'` } }])
  })

  it('read / search / fetch / switch_mode', () => {
    expect(canonCallsOf(tc({ kind: 'read', locations: [{ path: '/w/a' }] }))).toEqual([{ tool: 'Read', input: { file_path: '/w/a' } }])
    expect(canonCallsOf(tc({ kind: 'search', title: 'TODO', locations: [{ path: '/w' }] }))).toEqual([{ tool: 'Grep', input: { pattern: 'TODO', path: '/w' } }])
    expect(canonCallsOf(tc({ kind: 'fetch', rawInput: { url: 'https://x.dev' } }))).toEqual([{ tool: 'WebFetch', input: { url: 'https://x.dev' } }])
    expect(canonCallsOf(tc({ kind: 'fetch', title: 'https://y.dev/p' }))).toEqual([{ tool: 'WebFetch', input: { url: 'https://y.dev/p' } }])
    expect(canonCallsOf(tc({ kind: 'fetch', title: 'docs' }))?.[0].tool).toBe('acp:fetch')
    expect(canonCallsOf(tc({ kind: 'switch_mode', rawInput: { plan: '# p' } }))).toEqual([{ tool: 'ExitPlanMode', input: { plan: '# p' } }])
    expect(canonCallsOf(tc({ kind: 'switch_mode', title: 'x' }))?.[0].tool).toBe('acp:switch_mode')
  })

  it('认不得的 kind → acp:<kind>;profile 映射只作用于非标准 kind', () => {
    expect(canonCallsOf(tc({ kind: 'think', title: 't' }))).toEqual([{ tool: 'acp:think', input: { title: 't', rawInput: null } }])
    expect(canonCallsOf(tc({ kind: 'grep_files', title: 'foo' }))?.[0].tool).toBe('acp:grep_files')
    expect(canonCallsOf(tc({ kind: 'grep_files', title: 'foo' }), { grep_files: 'search' })).toEqual([{ tool: 'Grep', input: { pattern: 'foo' } }])
    // 标准 kind 不被映射盖掉(profile 不能把 edit 改成 read 来躲闸)。
    expect(canonCallsOf(tc({ kind: 'edit', locations: [{ path: '/a' }] }), { edit: 'read' })?.[0].tool).toBe('Edit')
  })
})

describe('acp-translate:合成', () => {
  it('只来 update 没来 tool_call:补一条 start 再 done;退出码非 0 标错、带输出', () => {
    const t = createAcpTranslator({ runId: 'r' })
    const evs = run(
      t,
      up('tool_call_update', { toolCallId: 'a', kind: 'execute', title: 'x', rawInput: { command: 'false' }, _meta: { terminal_output_delta: { data: 'oops\n' } } }),
      up('tool_call_update', { toolCallId: 'a', status: 'completed', _meta: { terminal_exit: { exit_code: 1 } } })
    )
    expect(tools(evs).map((e) => [e.status, e.tool])).toEqual([
      ['start', 'Bash'],
      ['done', 'Bash']
    ])
    expect(tools(evs)[1]).toMatchObject({ isError: true, output: 'oops\n', label: '运行一个命令 ✗' })
  })

  it('终端输出按块追加;没有终端流时用 content 文字 / rawOutput 字符串', () => {
    const t = createAcpTranslator({ runId: 'r' })
    const a = run(
      t,
      up('tool_call', { toolCallId: 'a', kind: 'execute', rawInput: { command: 'ls' }, status: 'in_progress' }),
      up('tool_call_update', { toolCallId: 'a', _meta: { terminal_output_delta: { data: 'a\n' } } }),
      up('tool_call_update', { toolCallId: 'a', _meta: { terminal_output_delta: { data: 'b\n' } } }),
      up('tool_call_update', { toolCallId: 'a', status: 'completed', rawOutput: { exit_code: 0 } })
    )
    expect(tools(a)[1]).toMatchObject({ output: 'a\nb\n' })
    expect(tools(a)[1].isError).toBeUndefined()
    const b = run(
      t,
      up('tool_call', { toolCallId: 'b', kind: 'execute', rawInput: { command: 'ls' } }),
      up('tool_call_update', { toolCallId: 'b', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'from-content' } }] })
    )
    expect(tools(b)[1].output).toBe('from-content')
    const c = run(t, up('tool_call', { toolCallId: 'c', kind: 'execute', rawInput: { command: 'ls' } }), up('tool_call_update', { toolCallId: 'c', status: 'failed', rawOutput: 'boom' }))
    expect(tools(c)[1]).toMatchObject({ output: 'boom', isError: true })
  })

  it('已收口的 id 再来 update 不复活;seed 不出事件、也不并审批里的 pending 状态', () => {
    const t = createAcpTranslator({ runId: 'r' })
    run(t, up('tool_call', { toolCallId: 'a', kind: 'read', locations: [{ path: '/a' }], status: 'completed' }))
    expect(run(t, up('tool_call_update', { toolCallId: 'a', _meta: { terminal_exit: { exit_code: null } } }))).toEqual([])
    t.seed({ toolCallId: 'p', kind: 'switch_mode', status: 'pending', title: 'Implement?', rawInput: { plan: '# p' } })
    expect(t.toolCall('p')?.status).toBeUndefined()
    expect(t.toolCall('p')?.kind).toBe('switch_mode')
    // seed 之后 finish(只是 seed 过、没开始的不收口出事件)
    expect(tools(t.finish('end_turn'))).toEqual([])
  })

  it('正文按 messageId 切段;思考中插进正文先封思考;tool_call 前封正文', () => {
    const t = createAcpTranslator({ runId: 'r' })
    const text = (s: string) => ({ type: 'text', text: s })
    const evs = run(
      t,
      up('agent_thought_chunk', { messageId: 'th1', content: text('hmm ') }),
      up('agent_thought_chunk', { messageId: 'th1', content: text('ok') }),
      up('agent_message_chunk', { messageId: 'm1', content: text('A') }),
      up('agent_message_chunk', { messageId: 'm2', content: text('B') }),
      up('tool_call', { toolCallId: 'x', kind: 'read', locations: [{ path: '/a' }] })
    )
    expect(evs.map((e) => e.kind)).toEqual(['thinking-start', 'thinking-delta', 'thinking-delta', 'thinking-stop', 'thinking', 'assistant-delta', 'assistant-text', 'assistant-delta', 'assistant-text', 'tool'])
    expect(ofKind(evs, 'thinking')[0]).toEqual({ kind: 'thinking', runId: 'r', text: 'hmm ok', uuid: 'th1' })
    expect(ofKind(evs, 'assistant-text').map((e) => [e.text, e.uuid])).toEqual([
      ['A', 'm1'],
      ['B', 'm2']
    ])
  })

  it('finish(null)= 请求失败:收口思考和工具(标错),不出 notice / result(错误气泡归 session)', () => {
    const t = createAcpTranslator({ runId: 'r' })
    run(t, up('agent_thought_chunk', { content: { type: 'text', text: 'x' } }), up('tool_call', { toolCallId: 'a', kind: 'execute', rawInput: { command: 'sleep 9' } }))
    const evs = t.finish(null)
    expect(evs.map((e) => e.kind)).toEqual(['tool'])
    expect(tools(evs)[0]).toMatchObject({ status: 'done', isError: true, output: '这一轮出错中断了。' })
    // 思考在 tool_call 到来时就已封口了;再开一段思考后失败:
    run(t, up('agent_thought_chunk', { content: { type: 'text', text: 'y' } }))
    expect(t.finish(null).map((e) => e.kind)).toEqual(['thinking-stop', 'thinking'])
  })

  it('取消时开着的工具标「已停止。」;refusal 出 result;max_tokens / max_turn_requests 出 warn', () => {
    const t = createAcpTranslator({ runId: 'r' })
    run(t, up('tool_call', { toolCallId: 'a', kind: 'execute', rawInput: { command: 'sleep 9' } }))
    const c = t.finish('cancelled')
    expect(tools(c)[0]).toMatchObject({ isError: true, output: '已停止。' })
    expect(ofKind(c, 'notice')).toEqual([{ kind: 'notice', runId: 'r', level: 'info', text: '已停止。' }])
    expect(ofKind(t.finish('refusal'), 'result')).toEqual([{ kind: 'result', runId: 'r', ok: false, summary: '模型拒绝继续这个请求。' }])
    expect(ofKind(t.finish('max_tokens'), 'notice')[0].level).toBe('warn')
    expect(ofKind(t.finish('max_turn_requests'), 'notice')[0].level).toBe('warn')
    // 正常结束时开着的工具按成功收口(agent 没补终态就结束了这一轮)。
    run(t, up('tool_call', { toolCallId: 'b', kind: 'read', locations: [{ path: '/a' }] }))
    const ok = tools(t.finish('end_turn'))[0]
    expect(ok.isError).toBeUndefined()
  })

  it('plan → todos(未知状态当 pending);title 不重复报;usage 累计、size 不变不重报', () => {
    const t = createAcpTranslator({ runId: 'r' })
    const evs = run(
      t,
      up('plan', { entries: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'weird' }, { nope: 1 }] }),
      up('session_info_update', { title: 'T' }),
      up('session_info_update', { title: 'T' }),
      up('session_info_update', { title: '  ' }),
      up('usage_update', { used: 10, size: 100 }),
      up('usage_update', { used: 20, size: 100 })
    )
    expect(ofKind(evs, 'todos')[0].todos).toEqual([
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'in_progress' },
      { content: 'c', status: 'pending' }
    ])
    expect(ofKind(evs, 'title')).toHaveLength(1)
    expect(ofKind(evs, 'context-ceiling')).toHaveLength(1)
    const u1 = ofKind(t.finish('end_turn', { totalTokens: 5 }), 'usage')[0]
    const u2 = ofKind(t.finish('end_turn', { totalTokens: 7, thoughtTokens: 2 }), 'usage')[0]
    expect([u1.sessionTokens, u1.contextTokens, u1.thinkingTokens]).toEqual([5, 20, undefined])
    expect([u2.sessionTokens, u2.thinkingTokens]).toEqual([12, 2])
  })

  it('认不得的 sessionUpdate 只报一次、不出事件;看过不要的不报', () => {
    const seen: string[] = []
    const t = createAcpTranslator({ runId: 'r', onUnknown: (m) => seen.push(m) })
    expect(run(t, up('mystery'), up('mystery'), up('available_commands_update'), up('user_message_chunk', { content: { type: 'text', text: 'hi' } }))).toEqual([])
    expect(seen).toEqual(['mystery'])
  })

  it('认不得的 kind 画成通用行:类目用 agent 的 title,detail 带原始入参', () => {
    const t = createAcpTranslator({ runId: 'r' })
    const [s] = tools(run(t, up('tool_call', { toolCallId: 'a', kind: 'think', title: '想一想', rawInput: { q: 1 } })))
    expect(s).toMatchObject({ tool: 'acp:think', label: '想一想…' })
    expect(s.detail).toContain('"q":1')
    // 信息不够的 execute(canon 为 null)也降级成通用行,不崩。
    const [n] = tools(run(t, up('tool_call', { toolCallId: 'b', kind: 'execute', title: 'run it' })))
    expect(n).toMatchObject({ tool: 'acp:execute', label: 'run it…' })
  })

  it('多文件 edit:一条工具行,diff 卡带全部块,detail 列出每个文件', () => {
    const t = createAcpTranslator({ runId: 'r' })
    const [s] = tools(
      run(
        t,
        up('tool_call', {
          toolCallId: 'a',
          kind: 'edit',
          content: [
            { type: 'diff', path: '/w/a', oldText: '1', newText: '2' },
            { type: 'diff', path: '/w/b', oldText: '3', newText: '4' }
          ]
        })
      )
    )
    expect(s.tool).toBe('Edit')
    expect(s.change?.hunks).toEqual([
      { oldText: '1', newText: '2' },
      { oldText: '3', newText: '4' }
    ])
    expect(s.detail).toBe('/w/a\n/w/b')
  })
})

describe('acp-translate:边角(变异测试补的)', () => {
  it('数组命令 [任意路径的 sh, -c, x] 也取 x(unwrapShellCommand 只认常见路径,argv 形式不用猜)', () => {
    expect(canonCallsOf(tc({ kind: 'execute', rawInput: { command: ['/nix/store/x-bash/bin/bash', '-c', 'ls -la'] } }))).toEqual([{ tool: 'Bash', input: { command: 'ls -la' } }])
  })

  it('攒到了终端流,收口时 content 里的摘要文字不覆盖它', () => {
    const t = createAcpTranslator({ runId: 'r' })
    const evs = run(
      t,
      up('tool_call', { toolCallId: 'a', kind: 'execute', rawInput: { command: 'ls' } }),
      up('tool_call_update', { toolCallId: 'a', _meta: { terminal_output_delta: { data: 'real\n' } } }),
      up('tool_call_update', { toolCallId: 'a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'summary' } }] })
    )
    expect(tools(evs)[1].output).toBe('real\n')
  })

  it('被拒的工具:done 的输出是拒绝原话,哪怕 agent 也给了别的文字', () => {
    const t = createAcpTranslator({ runId: 'r' })
    run(t, up('tool_call', { toolCallId: 'a', kind: 'execute', rawInput: { command: 'rm x' }, content: [{ type: 'content', content: { type: 'text', text: 'agent says' } }] }))
    t.noteDenied('a', '你没批')
    const evs = run(t, up('tool_call_update', { toolCallId: 'a', status: 'failed' }))
    expect(tools(evs)[0]).toMatchObject({ output: '你没批', isError: true })
  })

  it('两个都没旧文的 diff 不算「新建文件」;delete 的块新文一律空', () => {
    const t = createAcpTranslator({ runId: 'r' })
    const [two] = tools(
      run(
        t,
        up('tool_call', {
          toolCallId: 'a',
          kind: 'edit',
          content: [
            { type: 'diff', path: '/w/a', newText: '1' },
            { type: 'diff', path: '/w/b', newText: '2' }
          ]
        })
      )
    )
    expect(two.change?.created).toBeUndefined()
    const [del] = tools(run(t, up('tool_call', { toolCallId: 'b', kind: 'delete', content: [{ type: 'diff', path: '/w/c', oldText: 'gone', newText: 'gone' }] })))
    expect(del.change?.hunks).toEqual([{ oldText: 'gone', newText: '' }])
  })

  it('tool_call_update 里的 null 字段不抹掉已知值(只有完整的 tool_call 才按 null 覆盖)', () => {
    const t = createAcpTranslator({ runId: 'r' })
    run(t, up('tool_call', { toolCallId: 'a', kind: 'execute', title: 'ls', rawInput: { command: 'ls' } }))
    run(t, up('tool_call_update', { toolCallId: 'a', title: null, rawInput: null }))
    expect(t.toolCall('a')).toMatchObject({ title: 'ls', rawInput: { command: 'ls' } })
  })
})

describe('acp-translate:MCP 工具调用(P3)', () => {
  const mcpRun = (rawOutput: unknown, status = 'completed'): AgentEvent | undefined => {
    const t = createAcpTranslator({ runId: 'r' })
    t.update({ sessionUpdate: 'tool_call', toolCallId: 'm1', kind: 'execute', title: 'selena: note', status: 'in_progress', rawInput: { server: 'selena', tool: 'note', arguments: { text: 'a' } } })
    return t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'm1', status, rawOutput }).find((e) => e.kind === 'tool')
  }
  it('rawOutput {result: {content}} 的文字当输出;工具回 isError / error 非空 = 失败(原话照给)', () => {
    expect(mcpRun({ result: { content: [{ type: 'text', text: 'saved' }], structuredContent: null, _meta: null }, error: null })).toMatchObject({ tool: 'mcp__selena__note', status: 'done', output: 'saved' })
    expect(mcpRun({ result: { content: [{ type: 'text', text: 'saved' }] }, error: null })).not.toHaveProperty('isError')
    expect(mcpRun({ result: { content: [{ type: 'text', text: '用户没有允许' }], isError: true }, error: null })).toMatchObject({ output: '用户没有允许', isError: true })
    expect(mcpRun({ result: null, error: 'boom' }, 'failed')).toMatchObject({ output: 'boom', isError: true })
    expect(mcpRun({ result: null, error: { message: 'bad' } })).toMatchObject({ output: 'bad', isError: true })
  })

  it('rawInput {server, tool, arguments} → mcp__<server>__<tool>,参数是 arguments', () => {
    expect(canonCallsOf({ toolCallId: 'x', kind: 'execute', rawInput: { server: 'selena', tool: 'ping', arguments: { text: 'a' } } })).toEqual([{ tool: 'mcp__selena__ping', input: { text: 'a' } }])
    expect(canonCallsOf({ toolCallId: 'x', kind: 'other', rawInput: { server: 's', tool: 't' } })).toEqual([{ tool: 'mcp__s__t', input: {} }])
  })
  it('带命令的按命令判;带 diff 的按改文件判;server / tool 不是非空字符串的不认', () => {
    expect(canonCallsOf({ toolCallId: 'x', kind: 'execute', rawInput: { server: 's', tool: 't', command: 'rm -rf /' } })).toEqual([{ tool: 'Bash', input: { command: 'rm -rf /' } }])
    expect(canonCallsOf({ toolCallId: 'x', kind: 'edit', rawInput: { server: 's', tool: 't' }, content: [{ type: 'diff', path: '/w/a', newText: 'n' }] })).toEqual([{ tool: 'Write', input: { file_path: '/w/a', content: 'n' } }])
    expect(canonCallsOf({ toolCallId: 'x', kind: 'execute', rawInput: { server: '', tool: 't' } })).toBeNull()
    expect(canonCallsOf({ toolCallId: 'x', kind: 'execute', rawInput: { server: 's', tool: 1 } })).toBeNull()
  })
})
