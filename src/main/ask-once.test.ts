// `askOnce` 的**记账**那一半。
//
// 为什么专门给这几行写用例:它是后台八个槽位**唯一**的出口,记账挂在这儿才是全的 ——
// 而这种"少记了一笔"的坏法不会报错,只会让设置页里那一列数字悄悄偏小,然后被当成
// "这一格很便宜"的证据。2026-09-18 那次 7 倍的静默回归就是这么跑了两周的。

import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))
vi.mock('./model-config', () => ({
  modelFor: () => 'claude-m',
  sdkEnvOptions: () => ({}),
  backgroundTargetFor: () => ({ runtime: slotRuntime, accountId: '', pinned: false, harness: { id: 'h1', name: 'x', runtime: slotRuntime, location: 'local' } })
}))

const recorded: { slot: string; delta: Record<string, number> }[] = []
vi.mock('./background-spend', () => ({
  recordSpend: (slot: string, delta: Record<string, number>) => {
    recorded.push({ slot, delta })
  }
}))

/** 下一次 `query()` 要吐出来的消息;`throwAfter` = 吐完这些之后抛(模拟超时被 abort)。 */
let script: { messages: unknown[]; throwAfter?: boolean } = { messages: [] }
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (q: { options: Record<string, unknown> }) => (claudeCalls++, (lastOptions = q.options), {
    async *[Symbol.asyncIterator]() {
      for (const m of script.messages) yield m
      if (script.throwAfter) throw new Error('aborted')
    }
  })
}))

/** 这一格由哪个引擎跑(backgroundTargetFor 的答案):缺省本机 Claude。 */
let slotRuntime: 'claude-code' | 'codex' = 'claude-code'

/** Codex 那边的一次性问答:下一次返回 / 抛什么。 */
let codex: { text?: string; tokens?: number | null; throws?: Error } = {}
const codexCalls: Record<string, unknown>[] = []
class FakeAbort extends Error {}
vi.mock('./harness/codex/codex-one-shot', () => ({ CodexOneShotAbortError: FakeAbort }))
vi.mock('./harness/codex-local', () => ({
  codexEngineModels: async () => [],
  codexOneShotModel: (_h: unknown, slot: string) => `m-${slot}`,
  codexOneShotFor: () => async (req: Record<string, unknown>) => {
    codexCalls.push(req)
    if (codex.throws) throw codex.throws
    return { text: codex.text ?? '', tokens: codex.tokens ?? null }
  },
  codexOwnsThread: () => false,
  codexHarnessForThreads: () => undefined
}))

let claudeCalls = 0
let lastOptions: Record<string, unknown> = {}

const { askOnce, setAskOnceFallbackListener } = await import('./ask-once')
type AskOnceOpts = NonNullable<Parameters<typeof askOnce>[2]>
const { hasJsonObject } = await import('../shared/json-reply')

const result = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'result',
  subtype: 'success',
  result: 'ok',
  usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 5 },
  total_cost_usd: 0.004,
  ...over
})

beforeEach(() => {
  recorded.length = 0
  script = { messages: [] }
  slotRuntime = 'claude-code'
  codex = {}
  codexCalls.length = 0
  claudeCalls = 0
})

describe('askOnce · 后台花销记账', () => {
  it('记在调用方给的那个槽位上 —— 不是写死某一格', async () => {
    script = { messages: [result()] }
    await askOnce('tasktag', 'hi')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.slot).toBe('tasktag')
  })

  // input + output + 两档缓存全部算。⚠️ 这里**不能**照抄 agent-translate 走 `modelUsage`:
  // 那边是主对话、会派子 agent(实测 `usage` 漏掉 37.4%);这里 maxTurns:1,没有子 agent。
  it('token 是四项相加,钱照抄 total_cost_usd', async () => {
    script = { messages: [result()] }
    await askOnce('classify', 'hi')
    expect(recorded[0]!.delta.tokens).toBe(425)
    expect(recorded[0]!.delta.costUsd).toBe(0.004)
  })

  // ★★ 这是最容易被"照着 agent-translate 改一遍"改坏的地方:那边 total_cost_usd 是**会话累计**、
  //    必须取差值。这里每次都是新起的子进程,取差值会把第二次之后的每一笔都记成 0。
  it('两次调用各记各的全额,不是差值', async () => {
    script = { messages: [result({ total_cost_usd: 0.01 })] }
    await askOnce('greeting', 'a')
    script = { messages: [result({ total_cost_usd: 0.01 })] }
    await askOnce('greeting', 'b')
    expect(recorded.map((r) => r.delta.costUsd)).toEqual([0.01, 0.01])
  })

  it('模型没给成功结果(error subtype)也照记 —— 它一样烧了 token', async () => {
    script = { messages: [result({ subtype: 'error_max_turns', result: undefined })] }
    await askOnce('scan', 'hi')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.delta.tokens).toBe(425)
  })

  // ★★ 超时走的是 abort,**根本到不了 result 分支**。只记跑完的那些 = 一个会低报的计数,
  //    而它会被读成"这一格很便宜"。所以中断也要记一笔,只是 token 数记不了。
  it('中断(拿不到 result)记成 aborted,tokens 不瞎填', async () => {
    script = { messages: [], throwAfter: true }
    await expect(askOnce('reply', 'hi')).rejects.toThrow()
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.delta).toEqual({ aborted: 1 })
  })

  it('拿到了 result 就不会再补记一笔中断(一次调用只记一笔)', async () => {
    script = { messages: [result()] }
    await askOnce('alarm', 'hi')
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.delta.aborted).toBeUndefined()
  })

  it('usage 整个缺席时记 0,不是 NaN(NaN 进了台账就再也加不动了)', async () => {
    script = { messages: [result({ usage: undefined, total_cost_usd: undefined })] }
    await askOnce('suggestions', 'hi')
    expect(recorded[0]!.delta).toEqual({ tokens: 0, costUsd: 0 })
  })
})

// 没登录 / 网关拒绝时 CLI 发的是 `subtype: 'success'` + `is_error: true`,result 里是报错原文。
// 2026-12-21:未登录的 profile 打开秘书,问候语那一行显示成了 `Not logged in · Please run /login`。
describe('askOnce · success 上的 is_error', () => {
  const NOT_LOGGED_IN = 'Not logged in · Please run /login'

  it('is_error:true ⇒ 抛错,报错原文在 message 里 —— 不当成回答返回', async () => {
    script = { messages: [result({ is_error: true, result: NOT_LOGGED_IN })] }
    await expect(askOnce('greeting', 'hi')).rejects.toThrow(NOT_LOGGED_IN)
  })

  // 默认会退回 assistant 文本;CLI 遇到 API 报错时也会补一条带同样报错的 assistant 消息。
  // 只靠"result 不收"挡不住,得整个抛出去。
  it('有 assistant 文本可退也照样抛(不从 assistant 那条路漏回去)', async () => {
    script = {
      messages: [
        { type: 'assistant', message: { content: [{ type: 'text', text: NOT_LOGGED_IN }] } },
        result({ is_error: true, result: NOT_LOGGED_IN })
      ]
    }
    await expect(askOnce('classify', 'hi')).rejects.toThrow(NOT_LOGGED_IN)
  })

  it('抛之前已经记过账(报错那一轮也烧了钱),且只记一笔', async () => {
    script = { messages: [result({ is_error: true, result: NOT_LOGGED_IN })] }
    await expect(askOnce('scan', 'hi')).rejects.toThrow()
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.delta.tokens).toBe(425)
  })

  it('is_error:false 正常返回(对照组:闸不能把正常回答也拦掉)', async () => {
    script = { messages: [result({ is_error: false, result: '中午好' })] }
    await expect(askOnce('greeting', 'hi')).resolves.toBe('中午好')
  })

  // SDK 说明里的例外:auto mode 安全检查没跑而被拒的调用,is_error 也是 true,但 result 是正常回答。
  it('permission_denials 带 auto_mode_unchecked 的 is_error 不算报错', async () => {
    script = {
      messages: [
        result({
          is_error: true,
          result: '中午好',
          permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: {}, auto_mode_unchecked: 'nobody_to_ask' }]
        })
      ]
    }
    await expect(askOnce('greeting', 'hi')).resolves.toBe('中午好')
  })
})

describe('askOnce · 由这一格的引擎答', () => {
  it('这一格是 Claude:走 SDK,onEngine 报 claude-code', async () => {
    script = { messages: [result()] }
    const via: unknown[] = []
    expect(await askOnce('classify', 'hi', { onEngine: (v) => via.push(v) })).toBe('ok')
    expect(codexCalls).toHaveLength(0)
    expect(via).toEqual([{ runtime: 'claude-code', model: 'claude-m' }])
  })

  it('这一格是 Codex:走 Codex(cwd / 槽位模型 / 超时带过去),只记 token 不记钱,不碰 Claude', async () => {
    slotRuntime = 'codex'
    codex = { text: 'hello', tokens: 77 }
    const via: unknown[] = []
    expect(await askOnce('greeting', 'hi', { timeoutMs: 5, onEngine: (v) => via.push(v) })).toBe('hello')
    expect(codexCalls).toEqual([{ prompt: 'hi', cwd: '/tmp', model: 'm-greeting', light: true, timeoutMs: 5 }])
    expect(claudeCalls).toBe(0)
    expect(recorded).toEqual([{ slot: 'greeting', delta: { tokens: 77, costUsd: 0 } }])
    expect(via).toEqual([{ runtime: 'codex', model: 'm-greeting' }])
  })

  it('不是小活的格子(排期)不带轻量标记', async () => {
    slotRuntime = 'codex'
    codex = { text: 'hello', tokens: 1 }
    await askOnce('schedule', 'hi', {})
    expect(codexCalls).toMatchObject([{ light: false }])
  })

  it('要 JSON 的:Codex 答得合用 → 就用它,不碰 Claude', async () => {
    slotRuntime = 'codex'
    codex = { text: 'x {"k":2} y', tokens: 3 }
    const via: unknown[] = []
    expect(await askOnce('classify', 'hi', { accept: hasJsonObject, onEngine: (v) => via.push(v) })).toBe('x {"k":2} y')
    expect(claudeCalls).toBe(0)
    expect(via).toEqual([{ runtime: 'codex', model: 'm-classify' }])
  })

  it('要 JSON 的:Codex 答得不合用 → 这一次退回 Claude,两边都记账,onEngine 带原因', async () => {
    slotRuntime = 'codex'
    codex = { text: 'sorry, no json', tokens: 10 }
    script = { messages: [result({ result: '{"a":1}' })] }
    const via: unknown[] = []
    expect(await askOnce('classify', 'hi', { accept: hasJsonObject, onEngine: (v) => via.push(v) })).toBe('{"a":1}')
    expect(claudeCalls).toBe(1)
    expect(recorded.map((r) => r.delta.costUsd)).toEqual([0, 0.004])
    expect(via).toEqual([{ runtime: 'claude-code', model: 'claude-m', fallback: 'unusable' }])
  })

  it('要 JSON 的:Codex 出错 → 退回 Claude;超时 / 取消不退(照抛,只记一次中断)', async () => {
    slotRuntime = 'codex'
    codex = { throws: new Error('boom') }
    script = { messages: [result({ result: '{"a":1}' })] }
    const via: unknown[] = []
    expect(await askOnce('classify', 'hi', { accept: hasJsonObject, onEngine: (v) => via.push(v) })).toBe('{"a":1}')
    expect(via).toEqual([{ runtime: 'claude-code', model: 'claude-m', fallback: 'error' }])

    recorded.length = 0
    claudeCalls = 0
    codex = { throws: new FakeAbort('超时') }
    await expect(askOnce('classify', 'hi', { accept: hasJsonObject })).rejects.toBeInstanceOf(FakeAbort)
    expect(claudeCalls).toBe(0)
    expect(recorded).toEqual([{ slot: 'classify', delta: { aborted: 1 } }])
  })

  it('不要 JSON 的(没传 accept):Codex 出错照抛,不退回;答什么就是什么', async () => {
    slotRuntime = 'codex'
    codex = { throws: new Error('boom') }
    await expect(askOnce('greeting', 'hi')).rejects.toThrow('boom')
    expect(claudeCalls).toBe(0)
    codex = { text: 'not json at all' }
    expect(await askOnce('greeting', 'hi')).toBe('not json at all')
  })

  it('带图的 prompt(插件 llm.ask):Codex 这条路还不收,退回 Claude', async () => {
    slotRuntime = 'codex'
    script = { messages: [result()] }
    const via: unknown[] = []
    const withImages = (async function* () {})()
    expect(await askOnce('plugin', withImages as never, { onEngine: (v) => via.push(v) })).toBe('ok')
    expect(codexCalls).toHaveLength(0)
    expect(via).toEqual([{ runtime: 'claude-code', model: 'claude-m', fallback: 'images' }])
  })

  it('要工具的(canUseTool / 非空 allowedTools / 非空 mcpServers):Codex 这条路不带工具,退回 Claude;空的照走 Codex', async () => {
    slotRuntime = 'codex'
    script = { messages: [result()] }
    codex = { text: 'c' }
    const tools: AskOnceOpts[] = [{ canUseTool: async () => ({ behavior: 'deny', message: 'x' }) }, { allowedTools: ['Read'] }, { mcpServers: { s: { type: 'stdio', command: 'x' } } }]
    for (const t of tools) {
      const via: unknown[] = []
      expect(await askOnce('greeting', 'hi', { ...t, onEngine: (v) => via.push(v) })).toBe('ok')
      expect(via).toEqual([{ runtime: 'claude-code', model: 'claude-m', fallback: 'tools' }])
    }
    expect(codexCalls).toHaveLength(0)
    expect(await askOnce('greeting', 'hi', { allowedTools: [], mcpServers: {}, maxTurns: 1 })).toBe('c')
    expect(codexCalls).toHaveLength(1)
  })

  it('兜回 Claude 报给监听者(0-9):每种原因 × 成败每进程一次;只走 Codex 的不报;Claude 也失败报 ok:false 并照抛', async () => {
    const got: unknown[] = []
    setAskOnceFallbackListener((e) => got.push(e))
    try {
      slotRuntime = 'codex'
      codex = { text: 'c' }
      expect(await askOnce('greeting', 'hi')).toBe('c')
      expect(got).toEqual([])

      script = { messages: [result()] }
      await askOnce('greeting', 'hi', { allowedTools: ['Read'] })
      await askOnce('classify', 'hi', { allowedTools: ['Read'] })
      expect(got).toEqual([{ slot: 'greeting', runtime: 'codex', fallback: 'tools', ok: true }])

      codex = { text: 'no json' }
      await askOnce('classify', 'hi', { accept: hasJsonObject })
      expect(got).toHaveLength(2)
      expect(got[1]).toEqual({ slot: 'classify', runtime: 'codex', fallback: 'unusable', ok: true })

      script = { messages: [], throwAfter: true }
      await expect(askOnce('classify', 'hi', { accept: hasJsonObject })).rejects.toThrow('aborted')
      expect(got[2]).toEqual({ slot: 'classify', runtime: 'codex', fallback: 'unusable', ok: false, error: 'aborted' })
      await expect(askOnce('classify', 'hi', { accept: hasJsonObject })).rejects.toThrow('aborted')
      expect(got).toHaveLength(3)
    } finally {
      setAskOnceFallbackListener(null)
    }
  })

  it('hasJsonObject:和调用方解析器同口径(首个 { 到末个 }),数组 / 坏 JSON / 没有都算不合用', () => {
    expect(hasJsonObject('here: {"tags":["a"]} done')).toBe(true)
    expect(hasJsonObject('[1,2]')).toBe(false)
    expect(hasJsonObject('{"a":')).toBe(false)
    expect(hasJsonObject('} {')).toBe(false)
    expect(hasJsonObject('no json')).toBe(false)
    expect(hasJsonObject('{"a" 1}')).toBe(false)
    expect(hasJsonObject('null')).toBe(false)
  })
})

describe('tools / signal(agent.read 用的)', () => {
  it('点名的模型压过这一格的设置,报出来的也是它', async () => {
    script = { messages: [result()] }
    const onEngine = vi.fn()
    await askOnce('plugin', 'hi', { model: 'claude-opus-5-6', onEngine })
    expect(lastOptions.model).toBe('claude-opus-5-6')
    expect(onEngine).toHaveBeenCalledWith({ runtime: 'claude-code', model: 'claude-opus-5-6' })
  })

  it('tools 原样交给 SDK,不传就没有这个键;外面的 signal 接到会话的中止上', async () => {
    script = { messages: [result()] }
    await askOnce('plugin', 'hi')
    expect(lastOptions).not.toHaveProperty('tools')
    const ac = new AbortController()
    await askOnce('plugin', 'hi', { tools: [], signal: ac.signal })
    expect(lastOptions.tools).toEqual([])

    // 会话开着时从外面中止。askOnce 收尾时自己也会 abort,所以要在消息流里当场看。
    let during = false
    const live = result()
    script = {
      messages: [
        Object.defineProperty({ ...live }, 'type', {
          get: () => {
            ac.abort()
            during = (lastOptions.abortController as AbortController).signal.aborted
            return 'result'
          }
        })
      ]
    }
    await askOnce('plugin', 'hi', { signal: ac.signal })
    expect(during).toBe(true)
  })
})
