import { describe, it, expect, vi } from 'vitest'
import { AUC_QUERY_PATH, AUC_SUBMIT_PATH, recognizeOnce, worthAnotherRoute, type AucReply, type AucTransport } from './asr-auc'

// 这一层是两端共用的协议。它错了的样子不是崩,而是"识别偶尔没结果"、"密钥填错了还白等三轮" ——
// 全都查不出来。所以把每一条约定单独钉住。

const CREDS = { appId: 'app', accessToken: 'tok' }
const INPUT = { creds: CREDS, resourceId: 'volc.seedasr.auc', wav: new Uint8Array([1, 2, 3]), hotwords: ['中继'] }

/** 一个把每次请求都记下来的假传输。`replies` 按调用顺序出,用完重复最后一条。 */
function fakeTransport(replies: Partial<AucReply>[]): AucTransport & { calls: Array<{ path: string; headers: Record<string, string>; body: string }> } {
  const calls: Array<{ path: string; headers: Record<string, string>; body: string }> = []
  let i = 0
  return {
    calls,
    base64: (b) => `b64:${b.length}`,
    post: (path, headers, body) => {
      calls.push({ path, headers, body })
      const r = replies[Math.min(i++, replies.length - 1)] ?? {}
      return Promise.resolve({ status: 200, code: '', message: '', logId: '', body: '', ...r })
    }
  }
}

const done = (text: string): Partial<AucReply> => ({ code: '20000000', body: JSON.stringify({ result: { text } }) })
const OK = { code: '20000000' }
const PROCESSING = { code: '20000001', body: '{}' }

describe('recognizeOnce', () => {
  it('submit 与 query 用同一个 request-id —— 它就是任务 id', async () => {
    const t = fakeTransport([OK, done('你好')])
    await recognizeOnce(t, INPUT)
    expect(t.calls[0]!.path).toBe(AUC_SUBMIT_PATH)
    expect(t.calls[1]!.path).toBe(AUC_QUERY_PATH)
    const id = t.calls[0]!.headers['X-Api-Request-Id']
    expect(id, 'submit 得带一个 id').toBeTruthy()
    expect(t.calls[1]!.headers['X-Api-Request-Id'], 'query 必须是同一个,不能新生成').toBe(id)
  })

  it('query 不带 X-Tt-Logid —— 火山的 CORS allow-headers 里没有它,浏览器会直接拦掉', async () => {
    const t = fakeTransport([{ ...OK, logId: 'LOG123' }, done('你好')])
    await recognizeOnce(t, INPUT)
    const keys = Object.keys(t.calls[1]!.headers).map((k) => k.toLowerCase())
    expect(keys, '不许把 submit 回来的 logid 塞进 query').not.toContain('x-tt-logid')
  })

  it('鉴权/资源头一个不少,X-Api-Sequence 是 -1', async () => {
    const t = fakeTransport([OK, done('x')])
    await recognizeOnce(t, INPUT)
    expect(t.calls[0]!.headers).toMatchObject({
      'X-Api-App-Key': 'app',
      'X-Api-Access-Key': 'tok',
      'X-Api-Resource-Id': 'volc.seedasr.auc',
      'X-Api-Sequence': '-1'
    })
  })

  it('音频内联进 body(audio.data),热词进 corpus.context', async () => {
    const t = fakeTransport([OK, done('x')])
    await recognizeOnce(t, INPUT)
    const body = JSON.parse(t.calls[0]!.body) as Record<string, never>
    expect(body['audio']).toEqual({ data: 'b64:3', format: 'wav' })
    // corpus.context 是一段 JSON **文本** —— 传对象服务端报 expected type:STRING。
    const ctx = (body['request'] as Record<string, Record<string, string>>)['corpus']!['context']
    expect(typeof ctx).toBe('string')
    expect(JSON.parse(ctx!)).toEqual({ hotwords: [{ word: '中继' }] })
  })

  it('processing 就继续轮,拿到文字才收工', async () => {
    const t = fakeTransport([OK, PROCESSING, PROCESSING, done('部署好了')])
    const r = await recognizeOnce(t, INPUT)
    expect(r).toEqual({ kind: 'ok', text: '部署好了' })
    expect(t.calls.length, '1 次 submit + 3 次 query').toBe(4)
  })

  it('任务完成但没文字 = empty(明确结论,换条路也一样)', async () => {
    const r = await recognizeOnce(fakeTransport([OK, { code: '20000000', body: '{}' }]), INPUT)
    expect(r.kind).toBe('empty')
    expect(worthAnotherRoute(r.kind), '重试无用').toBe(false)
  })

  it('密钥无效 = auth,而且不值得换路(以前这里是拿中文文案做正则)', async () => {
    for (const bad of [{ status: 401 }, { status: 403 }, { code: '45000030' }, { code: '45000000' }]) {
      const r = await recognizeOnce(fakeTransport([bad]), INPUT)
      expect(r.kind, JSON.stringify(bad)).toBe('auth')
      expect(worthAnotherRoute(r.kind)).toBe(false)
    }
  })

  it('status:0(根本没连上)= transport,值得换条路', async () => {
    const r = await recognizeOnce(fakeTransport([{ status: 0, message: '连接超时' }]), INPUT)
    expect(r.kind).toBe('transport')
    expect(worthAnotherRoute(r.kind)).toBe(true)
    if (r.kind === 'transport') expect(r.error).toContain('连接超时')
  })

  it('其它业务码 = server,也值得换条路(服务端偶发 5xx 是真事)', async () => {
    const r = await recognizeOnce(fakeTransport([{ status: 500, code: '55000031', message: 'busy' }]), INPUT)
    expect(r.kind).toBe('server')
    expect(worthAnotherRoute(r.kind)).toBe(true)
  })

  it('submit 成功但一直 processing → timeout,不会永远轮下去', async () => {
    vi.useFakeTimers()
    try {
      const t = fakeTransport([OK, PROCESSING])
      const p = recognizeOnce(t, INPUT)
      // 轮询之间是 setTimeout,推进假时钟直到超过 QUERY_TIMEOUT_MS(60s)。
      await vi.advanceTimersByTimeAsync(70_000)
      const r = await p
      expect(r.kind).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('没有热词时 corpus 整个键都不出现(发空的有踩 unmarshal 失败的风险)', async () => {
    const t = fakeTransport([OK, done('x')])
    await recognizeOnce(t, { ...INPUT, hotwords: [] })
    const req = (JSON.parse(t.calls[0]!.body) as Record<string, Record<string, unknown>>)['request']!
    expect('corpus' in req).toBe(false)
  })
})
