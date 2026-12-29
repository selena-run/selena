import { describe, expect, it, vi } from 'vitest'
import type { CodexHookInput } from './codex-secrets'
import { codexHookEventsOf, createCodexUserHooks, hookMatches, patchCalls, type CodexUserHook } from './codex-user-hooks'

const live = (): AbortSignal => new AbortController().signal
const PATCH = '*** Begin Patch\n*** Add File: new.md\n+hi\n*** Update File: /abs/old.ts\n@@\n-a\n+b\n*** End Patch'
const ev = (over: Record<string, unknown>): CodexHookInput => ({ hook_event_name: 'PreToolUse', session_id: 'T1', cwd: '/w', ...over }) as CodexHookInput

function lane(list: CodexUserHook[], out: (c: string) => string = () => '', originalCommand?: (id: string, c: string) => string) {
  const ran: Array<{ command: string; cwd: string; input: Record<string, unknown> }> = []
  const run = vi.fn(async (command: string, cwd: string, json: string) => {
    ran.push({ command, cwd, input: JSON.parse(json) as Record<string, unknown> })
    return out(command)
  })
  return { ran, lane: createCodexUserHooks({ list, run, cwd: '/w', ...(originalCommand ? { originalCommand } : {}) }) }
}

describe('matcher', () => {
  it.each([
    [undefined, ['X'], true],
    ['*', [], true],
    ['Edit|Write', ['Edit', 'apply_patch'], true],
    ['Edit', ['MultiEdit'], false], // 纯名字按整个名字比
    ['mcp__.*', ['mcp__a__b'], true],
    ['Bash(', ['Bash'], false] // 写坏的正则谁也不中,也不抛
  ])('%s vs %j → %s', (m, names, want) => expect(hookMatches(m as string | undefined, names as string[])).toBe(want))
})

it('只登记 Codex 有的事件、去重、空命令不算;SessionEnd 不在内', () => {
  expect(codexHookEventsOf([{ event: 'Stop', command: 'a' }, { event: 'Stop', command: 'b' }, { event: 'SessionEnd', command: 'c' }, { event: 'Notification', command: 'd' }, { event: 'PreCompact', command: ' ' }])).toEqual(['Stop'])
})

describe('改文件', () => {
  it('补丁按文件拆,相对路径按 cwd 补全', () => {
    expect(patchCalls(PATCH, '/w')).toEqual([
      { tool: 'Write', input: { file_path: '/w/new.md', patch: '*** Add File: new.md\n+hi' } },
      { tool: 'Edit', input: { file_path: '/abs/old.ts', patch: '*** Update File: /abs/old.ts\n@@\n-a\n+b' } }
    ])
  })

  it('`Edit` 只跑到改的那个,`Edit|Write` 两个都跑;给命令的是 Claude 那套字段', async () => {
    const { lane: l, ran } = lane([
      { event: 'PostToolUse', matcher: 'Edit', command: 'e' },
      { event: 'PostToolUse', matcher: 'Edit|Write', command: 'ew' }
    ])
    await l.handle(ev({ hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: PATCH } }), live())
    expect(ran.map((r) => `${r.command} ${r.input['tool_name']} ${(r.input['tool_input'] as { file_path: string }).file_path}`).sort()).toEqual(['e Edit /abs/old.ts', 'ew Edit /abs/old.ts', 'ew Write /w/new.md'])
  })
})

it('派子代理按 `Agent` 比;SessionStart 按 source、SubagentStop 按 agent_type', async () => {
  const { lane: l, ran } = lane([
    { event: 'PreToolUse', matcher: 'Agent', command: 'a' },
    { event: 'SessionStart', matcher: 'resume', command: 's' },
    { event: 'SubagentStop', matcher: 'checker', command: 'c' }
  ])
  await l.handle(ev({ tool_name: 'collaborationspawn_agent', tool_input: {} }), live())
  await l.handle(ev({ hook_event_name: 'SessionStart', source: 'startup' }), live())
  await l.handle(ev({ hook_event_name: 'SessionStart', source: 'resume' }), live())
  await l.handle(ev({ hook_event_name: 'SubagentStop', agent_type: 'other' }), live())
  await l.handle(ev({ hook_event_name: 'SubagentStop', agent_type: 'checker' }), live())
  expect(ran.map((r) => r.command)).toEqual(['a', 's', 'c'])
})

it('被 Selena 改写过的命令:用户的 hook 看到的是原文', async () => {
  const { lane: l, ran } = lane([{ event: 'PostToolUse', matcher: 'Bash', command: 'b' }], undefined, (id, c) => (id === 'c1' ? 'echo 原文' : c))
  await l.handle(ev({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'c1', tool_input: { command: '. /ud/env.sh; echo 原文' } }), live())
  expect(ran[0].input['tool_input']).toEqual({ command: 'echo 原文' })
})

describe('输出只当旁白,拦不了', () => {
  it('打印了拒绝的 JSON 也只是一段字;不收旁白的事件回 {}', async () => {
    const deny = '{"hookSpecificOutput":{"permissionDecision":"deny"}}'
    const { lane: l } = lane([{ event: 'PreToolUse', command: 'x' }, { event: 'Stop', command: 'x' }], () => deny)
    expect(await l.handle(ev({ tool_name: 'Bash', tool_input: { command: 'ls' } }), live())).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: deny } })
    expect(await l.handle(ev({ hook_event_name: 'Stop' }), live())).toEqual({})
  })

  it('失败的当没跑过,别的照收;什么都没说 → {}', async () => {
    const { lane: l } = lane([{ event: 'UserPromptSubmit', command: 'bad' }, { event: 'UserPromptSubmit', command: 'ok' }], (c) => {
      if (c === 'bad') throw new Error('退出码 2')
      return ' 记得跑测试 \n'
    })
    expect(await l.handle(ev({ hook_event_name: 'UserPromptSubmit' }), live())).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '记得跑测试' } })
    const quiet = lane([{ event: 'UserPromptSubmit', command: 'q' }])
    expect(await quiet.lane.handle(ev({ hook_event_name: 'UserPromptSubmit' }), live())).toEqual({})
  })
})

it('大补丁不会一口气起几十个进程', async () => {
  let now = 0
  let peak = 0
  const patch = ['*** Begin Patch', ...Array.from({ length: 30 }, (_, i) => `*** Delete File: f${i}`), '*** End Patch'].join('\n')
  const run = async (): Promise<string> => {
    peak = Math.max(peak, ++now)
    await new Promise((r) => setTimeout(r, 1))
    now--
    return ''
  }
  await createCodexUserHooks({ list: [{ event: 'PreToolUse', command: 'x' }], run, cwd: '/w' }).handle(ev({ tool_name: 'apply_patch', tool_input: { command: patch } }), live())
  expect(peak).toBe(8)
})
