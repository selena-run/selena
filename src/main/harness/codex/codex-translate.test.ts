import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../shared/agent'
import type { TurnError } from './codex-protocol.gen'
import { codexLimitHit, createCodexTranslator, friendlyCodexError, parseUnifiedHunks, unwrapShellCommand } from './codex-translate'

// fixtures/ 是 12-22 用 codex 0.179.0 + litellm(deepseek-v4-flash)真录的会话,已脱敏、
// 连着的 delta 已用 scripts/compact-codex-fixture.mjs 合并。每行 {dir:'in'|'out'|'stderr', m}。
const FIX = join(__dirname, 'fixtures')

function replay(name: string): { events: AgentEvent[]; unknown: string[] } {
  const unknown: string[] = []
  const t = createCodexTranslator({ runId: 'r', onUnknown: (m) => unknown.push(m) })
  const events: AgentEvent[] = []
  for (const line of readFileSync(join(FIX, `codex-0.179.0-${name}.jsonl`), 'utf8').split('\n')) {
    if (!line.trim()) continue
    const x = JSON.parse(line) as { dir: string; m?: { id?: unknown; method?: string; params?: unknown } }
    // 只喂服务端通知(没有 id 的 in);服务端请求(审批)归 driver 管。
    if (x.dir !== 'in' || !x.m?.method || x.m.id !== undefined) continue
    events.push(...t.translate(x.m.method, x.m.params))
  }
  return { events, unknown }
}

type ToolEv = Extract<AgentEvent, { kind: 'tool' }>
const tools = (evs: AgentEvent[]): ToolEv[] => evs.filter((e): e is ToolEv => e.kind === 'tool')
const kinds = (evs: AgentEvent[]): string[] => evs.map((e) => e.kind)

/** 每个工具 start 后面恰好一个同 id 的 done,且 done 不先于 start。 */
function expectToolsPaired(evs: AgentEvent[]): void {
  const open = new Set<string>()
  for (const e of tools(evs)) {
    if (e.status === 'start') {
      expect(open.has(e.toolUseId)).toBe(false)
      open.add(e.toolUseId)
    } else {
      expect(open.delete(e.toolUseId)).toBe(true)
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

describe('codex-translate:真录回放', () => {
  it.each(['pong', 'tools-accept', 'decline-continue', 'cancel-interrupts', 'edit-delete'])('%s:工具 / 推理成对,没有认不得的通知', (name) => {
    const { events, unknown } = replay(name)
    expect(unknown).toEqual([])
    expectToolsPaired(events)
    expectThinkingPaired(events)
    // 每一轮都以 usage 收尾(成功轮不出 result 气泡)
    expect(events.filter((e) => e.kind === 'usage')).toHaveLength(1)
    expect(events.some((e) => e.kind === 'result')).toBe(false)
  })

  it('pong:正文流式 + 定稿,usage 按累计算', () => {
    const { events } = replay('pong')
    const deltas = events.filter((e): e is Extract<AgentEvent, { kind: 'assistant-delta' }> => e.kind === 'assistant-delta')
    const text = events.find((e): e is Extract<AgentEvent, { kind: 'assistant-text' }> => e.kind === 'assistant-text')
    expect(text?.text).toBe(deltas.map((d) => d.text).join(''))
    expect(text?.uuid).toBeTruthy()
    const usage = events.find((e) => e.kind === 'usage')
    expect(usage).toMatchObject({ kind: 'usage', turnTokens: 8793, sessionTokens: 8793, contextTokens: 8789, turnCostUsd: 0 })
    expect(events.find((e) => e.kind === 'context-ceiling')).toMatchObject({ ceiling: 258400, autoCompact: true })
  })

  it('tools-accept:命令解包成里面那条,有输出带 output,文件新建是 Write 带全文', () => {
    const ts = tools(replay('tools-accept').events)
    const starts = ts.filter((e) => e.status === 'start')
    expect(starts.map((e) => [e.tool, e.detail])).toEqual([
      ['Bash', 'ls -la'],
      ['Bash', 'cat a.txt'],
      ['Bash', 'mkdir sub'],
      ['Bash', 'mv a.txt sub/b.txt'],
      ['Write', '/work/ws/note.md']
    ])
    const cat = ts.find((e) => e.status === 'done' && e.toolUseId === starts[1]?.toolUseId)
    expect(cat).toMatchObject({ output: 'hello\n', label: expect.stringMatching(/✓$/) })
    expect(cat?.isError).toBeUndefined()
    const write = starts[4]
    expect(write?.change).toMatchObject({ filePath: '/work/ws/note.md', created: true, hunks: [{ oldText: '' }] })
    expect(write?.change?.hunks[0]?.newText.length).toBeGreaterThan(0)
  })

  it('decline-continue:被拒的命令是 ✗ + 拒绝说明,后面的照常 ✓', () => {
    const done = tools(replay('decline-continue').events).filter((e) => e.status === 'done')
    expect(done.map((e) => [e.isError ?? false, e.output ?? ''])).toEqual([
      [true, '用户拒绝了这条命令。'],
      [false, ''],
      [false, 'ok\n']
    ])
  })

  it('cancel-interrupts:中断轮出「已停止。」,在 usage 之后', () => {
    const ev = replay('cancel-interrupts').events
    const k = kinds(ev)
    expect(k[k.length - 1]).toBe('notice')
    expect(ev[ev.length - 1]).toMatchObject({ level: 'info', text: '已停止。' })
    expect(k.lastIndexOf('usage')).toBe(k.length - 2)
  })

  it('edit-delete:update 拆成 hunk,delete 是 Edit「删除文件」旧全文 → 空', () => {
    const starts = tools(replay('edit-delete').events).filter((e) => e.status === 'start' && e.tool === 'Edit')
    expect(starts).toHaveLength(2)
    const [upd, del] = starts as [ToolEv, ToolEv]
    expect(upd.label).toBe('修改文件…')
    expect(upd.change?.created).toBeUndefined()
    expect(upd.change?.hunks).toEqual([{ oldText: 'line one\nhi there\nline three\n', newText: 'line one\nhello there\nline three\n' }])
    expect(del.label).toBe('删除文件…')
    expect(del.change).toEqual({ filePath: '/work/ws/old.md', hunks: [{ oldText: 'bye\n', newText: '' }] })
  })
})

// ─── 合成用例:录不到 / 录不稳的分支 ───

function tr(): { t: ReturnType<typeof createCodexTranslator>; unknown: string[] } {
  const unknown: string[] = []
  return { t: createCodexTranslator({ runId: 'r', onUnknown: (m) => unknown.push(m) }), unknown }
}

const usage = (total: number, last: number, input: number, reasoning = 0, lastReasoning = 0, win: number | null = 1000): unknown => ({
  threadId: 't',
  turnId: 'u',
  tokenUsage: {
    total: { totalTokens: total, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: reasoning },
    last: { totalTokens: last, inputTokens: input, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: lastReasoning },
    modelContextWindow: win
  }
})
const turnDone = (status: string, error: unknown = null): unknown => ({ threadId: 't', turn: { id: 'u', status, error, items: [] } })

describe('codex-translate:合成', () => {
  it('认不得的条目类型画成通用工具行,started / completed 配对,detail 截 500 字', () => {
    const { t } = tr()
    const item = { type: 'brandNewItem', id: 'i1', blob: 'x'.repeat(2000) }
    const [s] = t.translate('item/started', { item })
    expect(s).toMatchObject({ kind: 'tool', status: 'start', tool: 'codex:brandNewItem', toolUseId: 'i1', label: 'Codex:brandNewItem…' })
    expect((s as ToolEv).detail?.length).toBe(501)
    expect(t.translate('item/completed', { item })).toEqual([
      { kind: 'tool', runId: 'r', toolUseId: 'i1', tool: 'codex:brandNewItem', status: 'done', label: 'Codex:brandNewItem ✓' }
    ])
  })

  it('认不得的通知:不出事件,每个方法只报一次;看过不要的不报', () => {
    const { t, unknown } = tr()
    expect(t.translate('thread/brandNew', {})).toEqual([])
    expect(t.translate('thread/brandNew', {})).toEqual([])
    expect(t.translate('turn/diff/updated', {})).toEqual([])
    expect(unknown).toEqual(['thread/brandNew'])
  })

  it('只来了 completed:先补一条 start', () => {
    const { t } = tr()
    const ev = t.translate('item/completed', {
      item: { type: 'commandExecution', id: 'c1', command: "/bin/zsh -lc 'false'", cwd: '/w', processId: null, source: 'agent', status: 'failed', commandActions: [], aggregatedOutput: null, exitCode: 1, durationMs: 1 }
    })
    expect(ev.map((e) => [(e as ToolEv).status, (e as ToolEv).isError ?? false, (e as ToolEv).output ?? (e as ToolEv).detail])).toEqual([
      ['start', false, 'false'],
      ['done', true, '退出码 1']
    ])
  })

  it('一个 fileChange 改多个文件:一个文件一条,id 带序号;declined 是 ✗', () => {
    const { t } = tr()
    const item = {
      type: 'fileChange',
      id: 'f',
      status: 'inProgress',
      changes: [
        { path: '/w/a', kind: { type: 'add' }, diff: 'A\n' },
        { path: '/w/b', kind: { type: 'update', move_path: '/w/c' }, diff: '@@ -1 +1 @@\n-x\n+y\n' }
      ]
    }
    const s = tools(t.translate('item/started', { item }))
    expect(s.map((e) => [e.toolUseId, e.tool, e.change?.filePath])).toEqual([
      ['f#0', 'Write', '/w/a'],
      ['f#1', 'Edit', '/w/c']
    ])
    const d = tools(t.translate('item/completed', { item: { ...item, status: 'declined' } }))
    expect(d.map((e) => [e.toolUseId, e.status, e.isError, e.output])).toEqual([
      ['f#0', 'done', true, '用户拒绝了这次改动。'],
      ['f#1', 'done', true, '用户拒绝了这次改动。']
    ])
  })

  it('MCP:工具名是 mcp__server__tool,结果文本进 output', () => {
    const { t } = tr()
    const item = { type: 'mcpToolCall', id: 'm', server: 'gh', tool: 'search', status: 'completed', arguments: { q: 'x' }, result: { content: [{ type: 'text', text: 'hit' }] }, error: null, durationMs: 1 }
    const [s, d] = tools([...t.translate('item/started', { item }), ...t.translate('item/completed', { item })])
    expect(s).toMatchObject({ tool: 'mcp__gh__search', status: 'start' })
    expect(d).toMatchObject({ tool: 'mcp__gh__search', status: 'done', output: 'hit' })
    expect(d?.isError).toBeUndefined()
  })

  it('turn/plan/updated → todos,状态名对齐', () => {
    const { t } = tr()
    expect(
      t.translate('turn/plan/updated', {
        plan: [
          { step: 'a', status: 'completed' },
          { step: 'b', status: 'inProgress' },
          { step: 'c', status: 'pending' }
        ]
      })
    ).toEqual([
      {
        kind: 'todos',
        runId: 'r',
        todos: [
          { content: 'a', status: 'completed' },
          { content: 'b', status: 'in_progress' },
          { content: 'c', status: 'pending' }
        ]
      }
    ])
  })

  it('第二轮的 turnTokens 只算本轮,context-ceiling 只在窗口变化时出', () => {
    const { t } = tr()
    expect(kinds(t.translate('thread/tokenUsage/updated', usage(100, 100, 90, 5, 5)))).toEqual(['context-ceiling'])
    t.translate('turn/completed', turnDone('completed'))
    // 第二轮:第一条请求自己用了 150 / 推理 7,所以本轮基线是 100 / 5
    expect(t.translate('thread/tokenUsage/updated', usage(250, 150, 140, 12, 7))).toEqual([])
    expect(t.translate('thread/tokenUsage/updated', usage(400, 150, 145, 15, 3))).toEqual([])
    const [u] = t.translate('turn/completed', turnDone('completed'))
    expect(u).toMatchObject({ kind: 'usage', turnTokens: 300, thinkingTokens: 10, sessionTokens: 400, contextTokens: 145 })
  })

  it('★ 别的回合的用量(接回对话时重报的):不算进这一轮,本轮从它的累计往后算', () => {
    const { t } = tr()
    expect(kinds(t.translate('thread/tokenUsage/updated', usage(1000, 400, 390, 50, 20), true))).toEqual(['context-ceiling'])
    t.translate('thread/tokenUsage/updated', usage(1100, 100, 90, 53, 3))
    const [u] = t.translate('turn/completed', turnDone('completed'))
    expect(u).toMatchObject({ kind: 'usage', turnTokens: 100, thinkingTokens: 3, sessionTokens: 1100 })
  })

  it('一轮里没来 tokenUsage(请求前就中断):本轮记 0,不把上一轮的累计再算一遍', () => {
    const { t } = tr()
    t.translate('thread/tokenUsage/updated', usage(100, 100, 90, 4, 4))
    t.translate('turn/completed', turnDone('completed'))
    const [u] = t.translate('turn/completed', turnDone('interrupted'))
    expect(u).toMatchObject({ kind: 'usage', turnTokens: 0, thinkingTokens: 0, sessionTokens: 100 })
  })

  it('status 是 completed 但退出码非 0:照样是 ✗;空 delta 不出事件', () => {
    const { t } = tr()
    const ev = tools(t.translate('item/completed', {
      item: { type: 'commandExecution', id: 'c2', command: "/bin/bash -lc 'grep x y'", cwd: '/w', processId: null, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: '', exitCode: 2, durationMs: 1 }
    }))
    expect(ev[1]).toMatchObject({ status: 'done', isError: true, output: '退出码 2' })
    expect(t.translate('item/agentMessage/delta', { delta: '' })).toEqual([])
    expect(t.translate('item/reasoning/textDelta', { delta: '' })).toEqual([])
  })

  it('中断时还开着的推理块补 stop', () => {
    const { t } = tr()
    t.translate('item/started', { item: { type: 'reasoning', id: 'th', summary: [], content: [] } })
    expect(kinds(t.translate('turn/completed', turnDone('interrupted')))).toEqual(['thinking-stop', 'notice'])
  })

  it('error willRetry:每轮只提示一次;最终 failed 出 result,unauthorized 再出 auth-required', () => {
    const { t } = tr()
    const err = { message: "We're currently experiencing high demand", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } }, additionalDetails: null }
    const n1 = t.translate('error', { error: err, willRetry: true, threadId: 't', turnId: 'u' })
    expect(n1).toEqual([{ kind: 'notice', runId: 'r', level: 'warn', text: '上游模型服务出错(HTTP 502),原因见原始日志。 正在自动重试。', detail: err.message }])
    expect(t.translate('error', { error: err, willRetry: true, threadId: 't', turnId: 'u' })).toEqual([])
    // 不重试的 error 不出事件,由 turn/completed 出 result(turn.error 为空时用记下的那条)
    const auth = { message: '401', codexErrorInfo: 'unauthorized', additionalDetails: null }
    expect(t.translate('error', { error: auth, willRetry: false, threadId: 't', turnId: 'u' })).toEqual([])
    expect(t.translate('turn/completed', turnDone('failed'))).toEqual([
      { kind: 'result', runId: 'r', ok: false, summary: friendlyCodexError(auth as never).summary },
      { kind: 'auth-required', runId: 'r', runtime: 'codex' }
    ])
    // 下一轮重新可以提示
    expect(t.translate('error', { error: err, willRetry: true, threadId: 't', turnId: 'u' })).toHaveLength(1)
  })

  it('warning 是 warn,configWarning 是 info,都带 Codex:前缀', () => {
    const { t } = tr()
    expect(t.translate('warning', { message: 'w' })).toEqual([{ kind: 'notice', runId: 'r', level: 'warn', text: 'Codex:w' }])
    expect(t.translate('configWarning', { summary: 's', details: 'd' })).toEqual([{ kind: 'notice', runId: 'r', level: 'info', text: 'Codex:s', detail: 'd' }])
  })
})

describe('codex-translate:订阅账号上才见得到的条目(形状取自 12-23 真录,0.180.0)', () => {
  it('联网搜索:开始时没有查询词,不画成空的「搜索」;完成时给查询词和标题 / 链接(去重、最多 8 条)', () => {
    const { t } = tr()
    const [s] = t.translate('item/started', { item: { type: 'webSearch', id: 'w', query: '', action: null, results: null } })
    expect(s).toMatchObject({ kind: 'tool', tool: 'WebSearch', status: 'start', label: '联网搜索…' })
    const hit = (n: number): Record<string, unknown> => ({ type: 'text_result', domain: 'nodejs.org', ref_id: `r${n}`, snippet: '…', title: `标题${n}`, url: `https://nodejs.org/${n}` })
    const [d] = t.translate('item/completed', { item: { type: 'webSearch', id: 'w', query: 'node lts', action: { type: 'search', query: 'node lts', queries: null }, results: [hit(0), hit(0), ...Array.from({ length: 9 }, (_, i) => hit(i + 1))] } })
    const out = (d as ToolEv).output ?? ''
    expect(out.split('\n').slice(0, 3)).toEqual(['搜索:node lts', '标题0', '  https://nodejs.org/0'])
    expect(out.match(/https:/g)).toHaveLength(8)
    expect(out).toContain('另有 2 条')
  })

  it('打开网页(没有查询词):用网址', () => {
    const { t } = tr()
    const evs = t.translate('item/completed', { item: { type: 'webSearch', id: 'w', query: '', action: { type: 'openPage', url: 'https://a.b/c' }, results: null } })
    expect((evs[1] as ToolEv).output).toBe('搜索:https://a.b/c')
  })

  it('评审:进入时说一声,退出那条不画(结论随后还有一条同文的 agentMessage)', () => {
    const { t, unknown } = tr()
    const enter = { type: 'enteredReviewMode', id: 'e', review: 'current changes' }
    const exit = { type: 'exitedReviewMode', id: 'x', review: '结论' }
    const evs = [
      ...t.translate('item/started', { item: enter }),
      ...t.translate('item/completed', { item: enter }),
      ...t.translate('item/started', { item: exit }),
      ...t.translate('item/completed', { item: exit })
    ]
    expect(evs).toEqual([expect.objectContaining({ kind: 'notice', level: 'info', text: expect.stringContaining('只读沙箱') })])
    expect(unknown).toEqual([])
  })

  it('生成图片:卡片里给存哪了、画的是什么,绝不带 base64;失败说原因', () => {
    const { t } = tr()
    const base = { type: 'imageGeneration', id: 'g', revisedPrompt: null, result: '', transparentBackground: null, failure: null, generationId: null }
    const evs = [
      ...t.translate('item/started', { item: { ...base, status: 'in_progress' } }),
      ...t.translate('item/completed', { item: { ...base, status: 'completed', revisedPrompt: 'a red circle', result: 'iVBORw0'.repeat(100), savedPath: '/h/.codex/generated_images/x.png' } })
    ]
    expectToolsPaired(evs)
    expect(tools(evs)[1]?.output).toBe('/h/.codex/generated_images/x.png\n画的是:a red circle')
    expect(JSON.stringify(evs)).not.toContain('iVBORw0')
    const bad = t.translate('item/completed', { item: { ...base, id: 'g2', status: 'failed', failure: { type: 'usageLimitExceeded' } } })
    expect(bad[1]).toMatchObject({ isError: true, output: '图片生成的额度用完了。' })
  })

  it('看图 = 读那个文件;sleep = 等待;都成对', () => {
    const { t, unknown } = tr()
    const view = { type: 'imageView', id: 'v', path: '/w/a.png' }
    const nap = { type: 'sleep', id: 's', durationMs: 2000 }
    const evs = [view, nap].flatMap((item) => [...t.translate('item/started', { item }), ...t.translate('item/completed', { item })])
    expectToolsPaired(evs)
    expect(tools(evs)[0]).toMatchObject({ tool: 'Read', fileRef: { filePath: '/w/a.png' } })
    expect(tools(evs)[2]?.label).toContain('等待')
    expect(unknown).toEqual([])
  })
})

const te = (codexErrorInfo: string, message: string): TurnError => ({ message, codexErrorInfo, additionalDetails: null, misalignment: null }) as TurnError

describe('friendlyCodexError', () => {
  it('高需求(5xx)不照抄原文;没有 http 码时说 5xx 或连接中断', () => {
    expect(friendlyCodexError(te('serverOverloaded', 'high demand')).summary).toBe('上游模型服务出错(5xx 或连接中断),原因见原始日志。')
    expect(friendlyCodexError(te('other', 'boom'))).toEqual({ summary: 'boom', auth: false })
    expect(friendlyCodexError(null).auth).toBe(false)
  })
  it('有 misalignment 解释时用解释(协议要求续跑前必须给人看)', () => {
    const e = { ...te('other', 'blocked'), misalignment: { errorType: null, detailedExplanation: '因为某某原因被拦下', steer: null } } as TurnError
    expect(friendlyCodexError(e).summary).toBe('因为某某原因被拦下')
  })
})

describe('撞额度 → rate-limited(0-8)', () => {
  const win = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null) => ({ usedPercent, windowDurationMins, resetsAt })
  const snap = (primary: unknown, secondary: unknown) => ({ limitId: 'codex', limitName: null, normalModelSlug: null, primary, secondary, credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null }) as never

  it('usageLimitExceeded 那一轮:按引擎缓存的额度发一条带 cutTurn 的 rate-limited(五小时档 → five_hour)', () => {
    let limits: unknown = snap(win(100, 300, 1797950000), win(40, 10080, 1798400000))
    const t = createCodexTranslator({ runId: 'r', rateLimits: () => limits as never })
    const out = t.translate('turn/completed', turnDone('failed', te('usageLimitExceeded', 'quota')))
    expect(out.filter((e) => e.kind === 'rate-limited')).toEqual([{ kind: 'rate-limited', runId: 'r', window: 'five_hour', resetsAt: 1797950000, cutTurn: true }])
    expect(out.some((e) => e.kind === 'result')).toBe(true) // 给人看的那句照旧
    // 别的失败 / 没有额度快照:不发
    expect(t.translate('turn/completed', turnDone('failed', te('serverOverloaded', 'x'))).some((e) => e.kind === 'rate-limited')).toBe(false)
    limits = null
    expect(t.translate('turn/completed', turnDone('failed', te('usageLimitExceeded', 'q'))).some((e) => e.kind === 'rate-limited')).toBe(false)
  })

  it('codexLimitHit:两档都满挑重置最晚的;都没报满挑用得最多的;API key 会话(全 null)回 null', () => {
    expect(codexLimitHit(snap(win(100, 300, 100), win(100, 10080, 900)))).toEqual({ window: 'seven_day', resetsAt: 900 })
    expect(codexLimitHit(snap(win(97, 300, 100), win(20, 10080, 900)))).toEqual({ window: 'five_hour', resetsAt: 100 })
    expect(codexLimitHit(snap(win(100, 60, 50), null))).toEqual({ window: 'codex_60m', resetsAt: 50 })
    expect(codexLimitHit(snap(null, null))).toBeNull()
    expect(codexLimitHit(snap(win(100, 300, null), null))).toBeNull()
    expect(codexLimitHit(null)).toBeNull()
  })
})

describe('unwrapShellCommand', () => {
  it.each([
    ["/bin/bash -lc 'ls -la'", 'ls -la'],
    ["/bin/zsh -lc 'echo hi && pwd'", 'echo hi && pwd'],
    ["bash -c 'x'", 'x'],
    ["/opt/homebrew/bin/bash -lc 'a'", 'a'],
    ["/bin/bash -lc 'echo '\\''q'\\'''", "echo 'q'"],
    ["/bin/bash -lc 'a\nb'", 'a\nb'],
    ["/bin/bash -lc ''", ''],
    // shlex 拼接的其它段型(codex-acp 2.16.1 实录过):双引号段、裸安全字符、拼起来的
    ['/bin/bash -lc "printf \'hi\' > hello.txt"', "printf 'hi' > hello.txt"],
    ['/bin/bash -lc ls', 'ls'],
    ['/bin/bash -lc "x"', 'x'],
    ['/bin/bash -lc "rg -g \'"\'!.git\'"\' ."', "rg -g '!.git' ."],
    ['/bin/bash -lc "say \\"hi\\" \\\\ ok"', 'say "hi" \\ ok'],
    ["/bin/bash -lc a\\'b", "a'b"]
  ])('%s → %s', (input, out) => {
    expect(unwrapShellCommand(input)).toBe(out)
  })

  it.each([
    'ls -la',
    "/bin/bash -lc 'a' ; rm -rf /",
    "/bin/bash -lc 'unterminated",
    "/tmp/evil/bash -lc 'x'",
    '/bin/bash -lc "echo $HOME"',
    '/bin/bash -lc "echo `id`"',
    '/bin/bash -lc "a\\nb"',
    '/bin/bash -lc "unterminated',
    '/bin/bash -lc ls -la',
    '/bin/bash -lc a;b',
    '/bin/bash -lc *',
    "/bin/fish -c 'x'",
    "/bin/bash -x -lc 'x'"
  ])('认不出的形状 → null:%s', (input) => {
    expect(unwrapShellCommand(input)).toBeNull()
  })
})

describe('parseUnifiedHunks', () => {
  it('多个 @@ 各一块,上下文两边都有,忽略 \\ No newline', () => {
    expect(parseUnifiedHunks('@@ -1,2 +1,2 @@\n a\n-b\n+B\n@@ -9 +9 @@\n-x\n\\ No newline at end of file\n+y\n')).toEqual([
      { oldText: 'a\nb\n', newText: 'a\nB\n' },
      { oldText: 'x\n', newText: 'y\n' }
    ])
  })
  it('没有 @@ 时整段当新内容', () => {
    expect(parseUnifiedHunks('raw text')).toEqual([{ oldText: '', newText: 'raw text' }])
  })
})
