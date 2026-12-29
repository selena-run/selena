import { describe, expect, it } from 'vitest'
import { EngineRpcError } from '../engine-connection'
import type { CodexEngine } from './codex-engine'
import { CODEX_THREAD_BUSY, codexTranscriptOf, createCodexStore } from './codex-store'
import { expandUserCommand } from './codex-commands'
import { wrapWithSecretEnv } from './codex-secrets'
import { codexSubagentStopNotice } from './codex-subagents'
import type { ThreadListEntry } from './codex-protocol.gen'

type Handler = (params: Record<string, unknown>) => unknown

function fakeEngine(handlers: Record<string, Handler>) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const engine = {
    request: async (method: string, params?: unknown) => {
      const p = (params ?? {}) as Record<string, unknown>
      calls.push({ method, params: p })
      const h = handlers[method]
      if (!h) throw new EngineRpcError(method, -32601, 'no handler')
      return h(p)
    }
  } as unknown as CodexEngine
  return { engine, calls }
}

/** 最小可用的 Thread(只填 store 读的字段)。updatedAt 是秒。 */
const thread = (id: string, updatedAt: number, over: Record<string, unknown> = {}) => ({ id, updatedAt, createdAt: updatedAt - 10, preview: `prompt ${id}`, name: null, cwd: '/w', path: `/h/rollout-${id}.jsonl`, ...over })

const page = (data: unknown[], nextCursor: string | null = null) => ({ data, nextCursor, backwardsCursor: null, readStates: null })

describe('codex-store:列表 / 索引', () => {
  it('list:按 cwd、updated_at 倒序;秒 → 毫秒;summary 取 name,没有就取首行;之后 owns / pathOf 认得', async () => {
    const { engine, calls } = fakeEngine({
      'thread/list': () => page([thread('a', 200, { name: '起个名' }), thread('b', 100, { preview: 'first line\nsecond' })])
    })
    const s = createCodexStore({ engine: () => engine })
    expect(s.owns('/w', 'a')).toBe(false)
    expect(await s.list('/w', 10)).toEqual([
      { sessionId: 'a', lastModified: 200_000, summary: '起个名', firstPrompt: 'prompt a' },
      { sessionId: 'b', lastModified: 100_000, summary: 'first line', firstPrompt: 'first line\nsecond' }
    ])
    expect(calls[0]).toEqual({ method: 'thread/list', params: { sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [], cwd: '/w', limit: 10 } })
    expect(s.owns('/anything', 'a')).toBe(true)
    expect(s.pathOf('/w', 'b')).toBe('/h/rollout-b.jsonl')
    expect(s.pathOf('/w', 'zzz')).toBeNull()
  })

  it('翻页:跟着 nextCursor 走,limit 按剩余条数缩;够了就不再要下一页', async () => {
    const pages: Record<string, ReturnType<typeof page>> = {
      '': page([thread('1', 9), thread('2', 8)], 'c1'),
      c1: page([thread('3', 7), thread('4', 6)], 'c2'),
      c2: page([thread('5', 5)], null)
    }
    const { engine, calls } = fakeEngine({ 'thread/list': (p) => pages[(p['cursor'] as string) ?? ''] })
    const s = createCodexStore({ engine: () => engine })
    expect((await s.list('/w', 3)).map((r) => r.sessionId)).toEqual(['1', '2', '3'])
    expect(calls.map((c) => [c.params['cursor'] ?? null, c.params['limit']])).toEqual([
      [null, 3],
      ['c1', 1]
    ])
    expect(await s.count('/w')).toBe(5)
  })

  it('list(cwd, 0):一个请求都不发(limit:0 对面照样可能回 nextCursor)', async () => {
    const { engine, calls } = fakeEngine({ 'thread/list': () => page([], 'more') })
    const s = createCodexStore({ engine: () => engine })
    expect(await s.list('/w', 0)).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('count 有封顶(maxScan)', async () => {
    const { engine } = fakeEngine({ 'thread/list': (p) => page(Array.from({ length: p['limit'] as number }, (_, i) => thread(`t${i}`, 100 - i)), 'more') })
    const s = createCodexStore({ engine: () => engine, maxScan: 250 })
    expect(await s.count('/w')).toBe(250)
  })

  it('recentIn:倒序翻到第一条早于 since 就停,不再要下一页', async () => {
    const { engine, calls } = fakeEngine({
      'thread/list': (p) => (p['cursor'] ? page([thread('x', 1)]) : page([thread('new', 300), thread('old', 50)], 'c1'))
    })
    const s = createCodexStore({ engine: () => engine })
    expect(await s.recentIn('/w', 100_000)).toEqual([{ sessionId: 'new', mtimeMs: 300_000 }])
    expect(calls).toHaveLength(1)
  })

  it('recentEverywhere:不带 cwd,每条带上线程自己的 cwd', async () => {
    const { engine, calls } = fakeEngine({ 'thread/list': () => page([thread('a', 300, { cwd: '/p1' }), thread('b', 200, { cwd: '/p2' })]) })
    const s = createCodexStore({ engine: () => engine })
    expect(await s.recentEverywhere(0)).toEqual([
      { sessionId: 'a', mtimeMs: 300_000, cwd: '/p1' },
      { sessionId: 'b', mtimeMs: 200_000, cwd: '/p2' }
    ])
    expect('cwd' in (calls[0]?.params ?? {})).toBe(false)
  })

  it('mtimes:按 includedThreadIds 每 100 个一批', async () => {
    const { engine, calls } = fakeEngine({ 'thread/list': (p) => page((p['includedThreadIds'] as string[]).map((id, i) => thread(id, 1000 + i))) })
    const s = createCodexStore({ engine: () => engine })
    const ids = Array.from({ length: 150 }, (_, i) => `id${i}`)
    const m = await s.mtimes('/w', ids)
    expect(m.size).toBe(150)
    expect(m.get('id0')).toBe(1_000_000)
    expect(calls.map((c) => (c.params['includedThreadIds'] as string[]).length)).toEqual([100, 50])
    expect(calls.every((c) => JSON.stringify(c.params['modelProviders']) === '[]')).toBe(true) // 默认只列当前账号那个 provider 的
    expect(s.owns('/w', 'id149')).toBe(true)
  })

  it('warm:拉一次进索引;codex 起不来不抛;noteThread 直接记', async () => {
    const ok = fakeEngine({ 'thread/list': () => page([thread('w1', 5)]) })
    const s = createCodexStore({ engine: () => ok.engine })
    await s.warm()
    expect(s.owns('/w', 'w1')).toBe(true)
    const bad = createCodexStore({
      engine: () => {
        throw new Error('spawn codex ENOENT')
      }
    })
    await expect(bad.warm()).resolves.toBeUndefined()
    bad.noteThread('n1', '/w', '/h/n1.jsonl')
    expect(bad.owns('/w', 'n1')).toBe(true)
    expect(bad.pathOf('/w', 'n1')).toBe('/h/n1.jsonl')
  })
})

describe('codex-store:单条', () => {
  it('info:读到 → row;对面说没有(RPC 错)→ null;进程起不来 → 抛(不能说成「没有这段」)', async () => {
    const { engine } = fakeEngine({
      'thread/read': (p) => {
        if (p['threadId'] === 'a') return { thread: thread('a', 7), readState: null }
        throw new EngineRpcError('thread/read', -32600, 'thread not loaded: x')
      }
    })
    const s = createCodexStore({ engine: () => engine })
    expect(await s.info('/w', 'a')).toMatchObject({ sessionId: 'a', lastModified: 7000 })
    expect(s.owns('/w', 'a')).toBe(true)
    expect(await s.info('/w', 'gone')).toBeNull()
    const dead = createCodexStore({
      engine: () =>
        ({
          request: async () => {
            throw new Error('engine crashed')
          }
        }) as unknown as CodexEngine
    })
    await expect(dead.info('/w', 'a')).rejects.toThrow('engine crashed')
  })

  it('remove:被分叉引用着删不掉 → 归档,也算删了、出索引', async () => {
    const { engine, calls } = fakeEngine({
      'thread/delete': () => {
        throw new EngineRpcError('thread/delete', -32600, 'cannot delete thread a: forked history still references it')
      },
      'thread/archive': () => ({})
    })
    const s = createCodexStore({ engine: () => engine })
    s.noteThread('a', '/w')
    expect(await s.remove('/w', 'a')).toBe(true)
    expect(calls.map((c) => [c.method, c.params['threadId']])).toEqual([
      ['thread/delete', 'a'],
      ['thread/archive', 'a']
    ])
    expect(s.owns('/w', 'a')).toBe(false)
  })

  it('remove:另一个 codex 进程占着 → 抛出原因,不归档、索引不动', async () => {
    const { engine, calls } = fakeEngine({
      'thread/delete': () => {
        throw new EngineRpcError('thread/delete', -32600, 'thread a already has an active writer')
      }
    })
    const s = createCodexStore({ engine: () => engine })
    s.noteThread('a', '/w')
    await expect(s.remove('/w', 'a')).rejects.toThrow(CODEX_THREAD_BUSY)
    expect(calls.map((c) => c.method)).toEqual(['thread/delete'])
    expect(s.owns('/w', 'a')).toBe(true)
  })

  it('↩ 分叉另一个账号开的线程:直接落到现在的账号上;同一个账号不带', async () => {
    const forked = { 'thread/fork': () => ({ thread: thread('F', 300), model: 'm' }), 'thread/unsubscribe': () => ({}), 'config/read': () => ({ config: { model_provider: 'selena' } }) }
    const other = fakeEngine({ ...forked, 'thread/read': () => ({ thread: thread('A', 1, { modelProvider: 'openai' }) }) })
    await createCodexStore({ engine: () => other.engine }).fork('/w', 'A', 't1')
    expect(other.calls.find((c) => c.method === 'thread/fork')?.params).toMatchObject({ lastTurnId: 't1', modelProvider: 'selena' })
    const same = fakeEngine({ ...forked, 'thread/read': () => ({ thread: thread('A', 1, { modelProvider: 'selena' }) }) })
    await createCodexStore({ engine: () => same.engine }).fork('/w', 'A', 't1')
    expect(same.calls.find((c) => c.method === 'thread/fork')?.params).not.toHaveProperty('modelProvider')
  })

  it('remove:thread/delete 成功 → true 且出索引;RPC 错 → false', async () => {
    const { engine, calls } = fakeEngine({
      'thread/delete': (p) => {
        if (p['threadId'] === 'bad') throw new EngineRpcError('thread/delete', -32600, 'nope')
        return {}
      }
    })
    const s = createCodexStore({ engine: () => engine })
    s.noteThread('a', '/w')
    expect(await s.remove('/w', 'a')).toBe(true)
    expect(s.owns('/w', 'a')).toBe(false)
    expect(calls[0]).toEqual({ method: 'thread/delete', params: { threadId: 'a' } })
    expect(await s.remove('/w', 'bad')).toBe(false)
    // 进程起不来不是「删不掉」:照实抛,别让调用方以为对面拒了
    const dead = createCodexStore({ engine: () => ({ request: async () => Promise.reject(new Error('engine crashed')) }) as unknown as CodexEngine })
    await expect(dead.remove('/w', 'a')).rejects.toThrow('engine crashed')
  })

  it('transcript:翻页读完;第一页就被拒 → null;读到一半出错 → 有多少给多少', async () => {
    const e = (id: string, text: string): ThreadListEntry => ({ turnId: 't', item: { type: 'agentMessage', id, text } as never, startedAtMs: 1, completedAtMs: 1 })
    const ok = fakeEngine({ 'thread/items/list': (p) => (p['cursor'] ? page([e('m2', 'two')]) : page([e('m1', 'one')], 'c')) })
    const s = createCodexStore({ engine: () => ok.engine })
    expect((await s.transcript('/w', 'a', {}))?.map((i) => (i as { text: string }).text)).toEqual(['one', 'two'])
    // 图片换成引用:不带这一项,一张大图就是几 MB 的 base64
    expect(ok.calls[0]?.params).toEqual({ threadId: 'a', limit: 200, deferImages: true })

    const missing = fakeEngine({
      'thread/items/list': () => {
        throw new EngineRpcError('thread/items/list', -32600, 'thread not loaded')
      }
    })
    expect(await createCodexStore({ engine: () => missing.engine }).transcript('/w', 'x', {})).toBeNull()

    const half = fakeEngine({
      'thread/items/list': (p) => {
        if (p['cursor']) throw new EngineRpcError('thread/items/list', -32000, 'boom')
        return page([e('m1', 'one')], 'c')
      }
    })
    expect(await createCodexStore({ engine: () => half.engine }).transcript('/w', 'x', {})).toEqual([{ kind: 'assistant', text: 'one', at: 1 }])

    // 读到一半进程没了(不是 RPC 错):抛,不拿半截冒充整段
    const crash = fakeEngine({
      'thread/items/list': (p) => {
        if (p['cursor']) throw new Error('engine crashed')
        return page([e('m1', 'one')], 'c')
      }
    })
    await expect(createCodexStore({ engine: () => crash.engine }).transcript('/w', 'x', {})).rejects.toThrow('engine crashed')
  })

  it('transcript 有封顶(maxItems):limit 按剩余条数缩,够了就不再要下一页', async () => {
    const e = (id: string): ThreadListEntry => ({ turnId: 't', item: { type: 'agentMessage', id, text: id } as never, startedAtMs: 1, completedAtMs: 1 })
    let n = 0
    const { engine, calls } = fakeEngine({ 'thread/items/list': (p) => page(Array.from({ length: p['limit'] as number }, () => e(`m${n++}`)), 'more') })
    const out = await createCodexStore({ engine: () => engine, maxItems: 250 }).transcript('/w', 'a', {})
    expect(out).toHaveLength(250)
    expect(calls.map((c) => c.params['limit'])).toEqual([200, 50])
  })

})

describe('codex-store:分叉 / 回退(历史标签)', () => {
  const turns = (ids: string[]) => () => page(ids.map((id) => ({ id, items: [], itemsView: 'notLoaded', status: 'completed' })))
  const forked = { 'thread/fork': () => ({ thread: thread('F', 300, { path: '/h/rollout-F.jsonl' }), model: 'm' }), 'thread/name/set': () => ({}), 'thread/unsubscribe': () => ({}) }

  it('↩ 分叉:lastTurnId = 这一轮(含)、带 cwd + excludeTurns;起名、退订;新线程记进索引', async () => {
    const { engine, calls } = fakeEngine(forked)
    const s = createCodexStore({ engine: () => engine })
    expect(await s.fork('/w', 'A', 't2', '分支')).toEqual({ ok: true, sessionId: 'F' })
    expect(calls.map((c) => c.method)).toEqual(['config/read', 'thread/read', 'thread/fork', 'thread/name/set', 'thread/unsubscribe'])
    calls.splice(0, 2)
    expect(calls[0].params).toEqual({ threadId: 'A', lastTurnId: 't2', cwd: '/w', excludeTurns: true })
    expect(calls[1].params).toEqual({ threadId: 'F', name: '分支' })
    expect(calls[2].params).toEqual({ threadId: 'F' })
    expect(s.owns('/w', 'F')).toBe(true)
  })

  it('✎ before:切到前一轮;它是第一轮 ⇒ fresh(不分叉);找不到 ⇒ 报错、不退回「含这一轮」', async () => {
    const a = fakeEngine({ 'thread/turns/list': turns(['t1', 't2', 't3']), ...forked })
    expect(await createCodexStore({ engine: () => a.engine }).fork('/w', 'A', 't3', undefined, true)).toEqual({ ok: true, sessionId: 'F' })
    expect(a.calls[0].params).toMatchObject({ threadId: 'A', sortDirection: 'asc', itemsView: 'notLoaded' })
    expect(a.calls.find((c) => c.method === 'thread/fork')?.params['lastTurnId']).toBe('t2')

    const b = fakeEngine({ 'thread/turns/list': turns(['t1', 't2']), ...forked })
    expect(await createCodexStore({ engine: () => b.engine }).fork('/w', 'A', 't1', undefined, true)).toEqual({ ok: true, fresh: true })
    expect(b.calls.some((c) => c.method === 'thread/fork')).toBe(false)

    const c = fakeEngine({ 'thread/turns/list': turns(['t1', 't2']), ...forked })
    expect(await createCodexStore({ engine: () => c.engine }).fork('/w', 'A', 'zz', undefined, true)).toMatchObject({ ok: false, error: expect.stringContaining('没找到') })
    expect(c.calls.some((x) => x.method === 'thread/fork')).toBe(false)
  })

  it('✎ before:前一轮在第二页上也找得到(翻页)', async () => {
    let n = 0
    const { engine, calls } = fakeEngine({
      'thread/turns/list': () => (n++ === 0 ? page([{ id: 't1' }, { id: 't2' }], 'c2') : page([{ id: 't3' }])),
      ...forked
    })
    expect(await createCodexStore({ engine: () => engine }).fork('/w', 'A', 't3', undefined, true)).toMatchObject({ ok: true })
    expect(calls[1].params['cursor']).toBe('c2')
    expect(calls.find((c) => c.method === 'thread/fork')?.params['lastTurnId']).toBe('t2')
  })

  it('Codex 拒了(turn not found / 回合还在跑)⇒ ok:false 带原话,不抛', async () => {
    const { engine } = fakeEngine({
      'thread/fork': () => {
        throw new EngineRpcError('thread/fork', -32600, 'turn not found: zz')
      }
    })
    expect(await createCodexStore({ engine: () => engine }).fork('/w', 'A', 'zz')).toMatchObject({ ok: false, error: expect.stringContaining('turn not found') })
  })

  it('回退:交给回退点表(按 turnId,dryRun 原样传);没装表 ⇒ 照实说接不上', async () => {
    const seen: Array<[string, boolean]> = []
    const checkpoints = {
      snap: async () => ({ sha: 'x' }),
      note: () => {},
      rewind: async (t: string, dry: boolean) => {
        seen.push([t, dry])
        return { canRewind: true, filesChanged: ['a.txt'], insertions: 1, deletions: 2 }
      }
    }
    const s = createCodexStore({ engine: () => fakeEngine({}).engine, checkpoints })
    expect(await s.rewind('/w', 'A', 't2', true)).toEqual({ canRewind: true, filesChanged: ['a.txt'], insertions: 1, deletions: 2 })
    await s.rewind('/w', 'A', 't2', false)
    expect(seen).toEqual([['t2', true], ['t2', false]])
    expect(await createCodexStore({ engine: () => fakeEngine({}).engine }).rewind('/w', 'A', 't2', true)).toMatchObject({ canRewind: false })
  })
})

describe('codexTranscriptOf', () => {
  const ent = (item: Record<string, unknown>, at: number | null = 10): ThreadListEntry => ({ turnId: 't1', item: item as never, startedAtMs: at, completedAtMs: at })

  it('用户 / 推理 / 命令 / 正文 / 改文件:和实时同一套名字、摘要、diff', () => {
    const out = codexTranscriptOf([
      ent({ type: 'userMessage', id: 'u', clientId: null, content: [{ type: 'text', text: 'hi', text_elements: [] }, { type: 'image', url: 'data:x' }] }, 1),
      ent({ type: 'reasoning', id: 'r', summary: ['think'], content: [] }, 2),
      ent({ type: 'commandExecution', id: 'c', command: "/bin/bash -lc 'ls -la'", cwd: '/w', processId: null, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: 'a\nb', exitCode: 0, durationMs: 3 }, 3),
      ent({ type: 'commandExecution', id: 'c2', command: "/bin/bash -lc 'false'", cwd: '/w', processId: null, source: 'agent', status: 'failed', commandActions: [], aggregatedOutput: '', exitCode: 1, durationMs: 3 }, 4),
      ent({ type: 'fileChange', id: 'f', status: 'completed', changes: [{ path: '/w/a.txt', kind: { type: 'add' }, diff: 'hello\n' }] }, 5),
      ent({ type: 'agentMessage', id: 'm', text: 'done' }, null)
    ])
    expect(out).toEqual([
      { kind: 'user', text: 'hi', images: 1, rewindUuid: 't1', at: 1 },
      { kind: 'thinking', text: 'think', at: 2 },
      expect.objectContaining({ kind: 'tool', toolUseId: 'c', tool: 'Bash', output: 'a\nb', at: 3 }),
      expect.objectContaining({ kind: 'tool', toolUseId: 'c2', tool: 'Bash', output: '退出码 1', isError: true, at: 4 }),
      expect.objectContaining({ kind: 'tool', toolUseId: 'f', tool: 'Write', change: expect.objectContaining({ filePath: '/w/a.txt' }), at: 5 }),
      { kind: 'assistant', text: 'done' }
    ])
    const bash = out[2] as { argSummary?: string; isError?: boolean }
    expect(bash.argSummary).toBe('ls -la') // 剥掉了 /bin/bash -lc 外壳
    expect(bash.isError).toBeUndefined()
  })

  it('图片没内联、只给引用(deferImages):照样数得出几张', () => {
    const content = [{ type: 'text', text: '看图', text_elements: [] }, { type: 'image', imageRef: 'r1' }, { type: 'image', imageRef: 'r2' }]
    expect(codexTranscriptOf([ent({ type: 'userMessage', id: 'u', clientId: null, content })])[0]).toMatchObject({ text: '看图', images: 2 })
  })

  it('锚点 = turnId,一轮只给第一句(插话和开这一轮的那句同一个 turnId);没有 turnId 不挂', () => {
    const u = (turnId: string, text: string): ThreadListEntry => ({ turnId, item: { type: 'userMessage', id: text, clientId: null, content: [{ type: 'text', text, text_elements: [] }] } as never, startedAtMs: 1, completedAtMs: 1 })
    const out = codexTranscriptOf([u('t1', 'a'), u('t1', 'steer'), u('t2', 'b'), u('', 'c')])
    expect(out.map((x) => (x as { rewindUuid?: string }).rewindUuid)).toEqual(['t1', undefined, 't2', undefined])
  })

  it('待办清单接在它那一轮的末尾;没留底的轮不出;自定义命令还原成他打的那句', () => {
    const u = (turnId: string, text: string): ThreadListEntry => ({ turnId, item: { type: 'userMessage', id: text, clientId: null, content: [{ type: 'text', text, text_elements: [] }] } as never, startedAtMs: 1, completedAtMs: 1 })
    const todos = [{ content: '一', status: 'completed' as const }]
    const out = codexTranscriptOf([u('t1', expandUserCommand({ slug: 'ship', description: '', body: '发版' }, '1.2')), u('t2', 'b'), u('t3', 'c')], { of: (id) => (id === 't2' ? null : (todos as never)) })
    expect(out.map((x) => (x.kind === 'user' ? x.text : x.kind))).toEqual(['/ship 1.2', 'todos', 'b', 'c', 'todos'])
  })

  it('密钥 / sudo 那条路改写过的命令:历史里显示模型写的原文(B7)', () => {
    const wrapped = wrapWithSecretEnv('echo "$SELENA_SECRET_TOK"', '/tmp/selena-sv-1/cx/ab', '/ud/selena-codex-env.sh')
    const [t] = codexTranscriptOf([ent({ type: 'commandExecution', id: 'c', command: `/bin/bash -lc '${wrapped.replace(/'/g, `'"'"'`)}'`, cwd: '/w', processId: null, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: '«secret:TOK»', exitCode: 0, durationMs: 1 })])
    expect((t as { argSummary?: string }).argSummary).toBe('echo "$SELENA_SECRET_TOK"')
  })

  it('Bash 摘要和 Claude 历史同一口径:压空白、截 80 字', () => {
    const long = `echo  a\n\t${'x'.repeat(100)}`
    const [t] = codexTranscriptOf([ent({ type: 'commandExecution', id: 'c', command: long, cwd: '/w', processId: null, source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: '', exitCode: 0, durationMs: 1 })])
    expect((t as { argSummary?: string }).argSummary).toBe(`echo a ${'x'.repeat(100)}`.slice(0, 80))
  })

  it('v2 子代理被停时 Selena 插进父那一轮的那句不画成用户说的话;spawn(subAgentActivity started)画成 Agent 卡,回执不画', () => {
    const v2 = (kind: string, id: string) => ent({ type: 'subAgentActivity', model: null, reasoningEffort: null, id, kind, agentThreadId: 'C1', agentPath: '/root/pong', startedAtMs: 1, completedAtMs: 1 })
    const out = codexTranscriptOf([
      ent({ type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: '派个子代理', text_elements: [] }] }),
      v2('started', 'call_1'),
      ent({ type: 'userMessage', id: 'u2', clientId: null, content: [{ type: 'text', text: codexSubagentStopNotice('pong', 'C1'), text_elements: [] }] }),
      v2('completed', 'subagent-completed-CT1'),
      ent({ type: 'agentMessage', id: 'm', text: '停了' })
    ])
    expect(out.map((x) => [x.kind, (x as { text?: string; tool?: string }).text ?? (x as { tool?: string }).tool])).toEqual([
      ['user', '派个子代理'],
      ['tool', 'Agent'],
      ['assistant', '停了']
    ])
  })

  it('评审里的 userMessage 是 Codex 自己写的评审提示,不画成他说的话;评审被停掉(没有 exited)之后他说的话照画', () => {
    const inTurn = (turnId: string, item: Record<string, unknown>): ThreadListEntry => ({ turnId, item: item as never, startedAtMs: null, completedAtMs: null })
    const said = (turnId: string, id: string, text: string) => inTurn(turnId, { type: 'userMessage', id, clientId: null, content: [{ type: 'text', text, text_elements: [] }] })
    const out = codexTranscriptOf([
      said('t1', 'u1', '前面说的'),
      inTurn('t2', { type: 'enteredReviewMode', id: 'e', review: 'current changes' }),
      said('t2', 'u2', 'Review the current code changes'),
      inTurn('t2', { type: 'exitedReviewMode', id: 'x', review: '结论' }),
      inTurn('t2', { type: 'agentMessage', id: 'm', text: '结论' }),
      said('t3', 'u3', '改掉它'),
      inTurn('t4', { type: 'enteredReviewMode', id: 'e2', review: 'current changes' }),
      said('t4', 'u4', 'Review the current code changes'),
      said('t5', 'u5', '停了之后说的')
    ])
    expect(out.filter((x) => x.kind === 'user' || x.kind === 'assistant').map((x) => (x as { text: string }).text)).toEqual(['前面说的', '结论', '改掉它', '停了之后说的'])
  })

  it('技能输入:`$名字` 写回他打的 `/名字`;正文里自己写的 $ 不动', () => {
    const [a, b] = codexTranscriptOf([
      ent({ type: 'userMessage', id: 'u', clientId: null, content: [{ type: 'skill', name: 'tidy', path: '/s' }, { type: 'text', text: '$tidy 一下', text_elements: [] }] }),
      ent({ type: 'userMessage', id: 'u2', clientId: null, content: [{ type: 'text', text: '$HOME 是什么', text_elements: [] }] })
    ])
    expect([a, b].map((x) => (x as { text: string }).text)).toEqual(['/tidy 一下', '$HOME 是什么'])
  })

  it('空的用户消息不出条目;认不得的条目类型照实时画成通用工具行', () => {
    const out = codexTranscriptOf([ent({ type: 'userMessage', id: 'u', clientId: null, content: [] }), ent({ type: 'brandNew', id: 'z' })])
    expect(out).toEqual([expect.objectContaining({ kind: 'tool', tool: 'codex:brandNew' })])
  })
})
