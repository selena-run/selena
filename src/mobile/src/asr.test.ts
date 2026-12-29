// @vitest-environment jsdom
//
// 手机端直连火山 + 「**直连优先,失败回落中继**」那条策略。
//
// 为什么值得单独测:这里每条分支坏掉都不报错,只会变成一种沉默的退化 ——
//  · 该回落的不回落 ⇒ 出门在外语音直接不能用;
//  · 不该回落的回落了 ⇒ 密钥填错时要白等电脑那边三轮换出口才看到同一句错;
//  · 凭据缓存没生效 ⇒ 每说一句话都去电脑取一次长期密钥(那正是我们想少做的事)。
//
// 刻意**不** mock 掉 transcribeDirect,而是把 `fetch` 换掉 —— 于是这条路上浏览器特有的
// 三件事也一起被钉住了:`credentials: 'omit'`、业务码从响应头读、base64 分块。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { coerceCreds, makeTranscriber, transcribeDirect, type AsrCreds } from './asr'

const CREDS: AsrCreds = { appId: 'a', accessToken: 't', resourceId: 'volc.seedasr.auc', hotwords: ['中继'] }
const PCM = new ArrayBuffer(3200)

interface FakeReply {
  status?: number
  code?: string
  message?: string
  text?: string
  /** 让这次 fetch 直接抛(CORS 被拦 / 断网就是这样)。 */
  throws?: boolean
}

let replies: FakeReply[] = []
let calls: Array<{ url: string; init: RequestInit }> = []

/** 按调用顺序出 replies,用完重复最后一条。 */
function fakeFetch(url: unknown, init: RequestInit): Promise<Response> {
  calls.push({ url: String(url), init })
  const r = replies[Math.min(calls.length - 1, replies.length - 1)] ?? {}
  if (r.throws) return Promise.reject(new TypeError('Load failed'))
  const headers: Record<string, string> = {
    ...(r.code !== undefined ? { 'x-api-status-code': r.code } : {}),
    ...(r.message !== undefined ? { 'x-api-message': r.message } : {})
  }
  return Promise.resolve({
    status: r.status ?? 200,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    text: () => Promise.resolve(r.text ?? '')
  } as unknown as Response)
}

beforeEach(() => {
  replies = []
  calls = []
  vi.stubGlobal('fetch', vi.fn(fakeFetch))
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const OK: FakeReply = { code: '20000000', text: '{}' }
const DONE = (t: string): FakeReply => ({ code: '20000000', text: JSON.stringify({ result: { text: t } }) })

describe('transcribeDirect', () => {
  it('打到火山的 https origin,而且**不带凭据** —— ACAO:* 配 Allow-Credentials:true 时带凭据是非法的,Safari 会直接拒', async () => {
    replies = [OK, DONE('你好')]
    const r = await transcribeDirect(CREDS, PCM)
    expect(r).toEqual({ kind: 'ok', text: '你好' })
    expect(calls[0]!.url).toBe('https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit')
    expect(calls[1]!.url).toBe('https://openspeech.bytedance.com/api/v3/auc/bigmodel/query')
    expect(calls[0]!.init.credentials).toBe('omit')
  })

  it('业务码是从**响应头**读的(x-api-status-code),HTTP 200 不代表成功', async () => {
    // 200 但业务码是鉴权失败 —— 只看 HTTP 码会当成功。
    replies = [{ status: 200, code: '45000030', message: 'invalid', text: '' }]
    expect((await transcribeDirect(CREDS, PCM)).kind).toBe('auth')
  })

  it('fetch 抛了(CORS 被拦 / CSP 拦掉 / 断网)= transport,不是崩', async () => {
    replies = [{ throws: true }]
    const r = await transcribeDirect(CREDS, PCM)
    expect(r.kind).toBe('transport')
  })

  it('WAV 头 + 分块 base64:body 里的 audio.data 能解回 44 + PCM 字节', async () => {
    replies = [OK, DONE('x')]
    // 20 万字节:一次 String.fromCharCode(...) 就是爆栈量级,分块才过得去。
    await transcribeDirect(CREDS, new ArrayBuffer(200_000))
    const body = JSON.parse(String(calls[0]!.init.body)) as { audio: { data: string; format: string } }
    expect(body.audio.format).toBe('wav')
    const raw = atob(body.audio.data)
    expect(raw.length, '44 字节 WAV 头 + 原始 PCM').toBe(44 + 200_000)
    expect(raw.slice(0, 4)).toBe('RIFF')
  })
})

function host(creds: AsrCreds | null | (() => never) = CREDS) {
  const relay = vi.fn(async () => '中继识别的')
  const fetchCreds = vi.fn(async () => {
    if (typeof creds === 'function') creds()
    return creds as AsrCreds | null
  })
  return { relay, creds: fetchCreds, h: { relay, creds: fetchCreds } }
}

describe('makeTranscriber', () => {
  it('有凭据就直连,不碰中继', async () => {
    replies = [OK, DONE('直连识别的')]
    const { h, relay } = host()
    expect(await makeTranscriber(h)(PCM)).toBe('直连识别的')
    expect(relay).not.toHaveBeenCalled()
  })

  it('凭据只取一次 —— 后面每段话都复用内存里那份', async () => {
    replies = [OK, DONE('x')]
    const { h, creds } = host()
    const t = makeTranscriber(h)
    await t(PCM)
    await t(PCM)
    await t(PCM)
    expect(creds).toHaveBeenCalledTimes(1)
  })

  it('电脑关了直连(回 null)⇒ 一直走中继,而且不再反复去问', async () => {
    const { h, relay, creds } = host(null)
    const t = makeTranscriber(h)
    expect(await t(PCM)).toBe('中继识别的')
    await t(PCM)
    expect(relay).toHaveBeenCalledTimes(2)
    expect(creds).toHaveBeenCalledTimes(1)
    expect(fetch, '一次都不该往火山发').not.toHaveBeenCalled()
  })

  it('取凭据本身失败(WS 刚断)⇒ 走中继,但**不缓存**这次失败:下一段话再问一次', async () => {
    const { h, creds } = host(() => {
      throw new Error('还没连上')
    })
    const t = makeTranscriber(h)
    expect(await t(PCM)).toBe('中继识别的')
    await t(PCM)
    expect(creds, '失败不该被记成"没有直连能力"').toHaveBeenCalledTimes(2)
  })

  it('直连连不上 ⇒ 回落中继(电脑有一整套换出口的招,那边可能通)', async () => {
    replies = [{ throws: true }]
    const { h, relay } = host()
    expect(await makeTranscriber(h)(PCM)).toBe('中继识别的')
    expect(relay).toHaveBeenCalledOnce()
  })

  it('服务端拒了 ⇒ 也回落', async () => {
    replies = [{ status: 500, code: '55000031', message: 'busy' }]
    const { h, relay } = host()
    expect(await makeTranscriber(h)(PCM)).toBe('中继识别的')
    expect(relay).toHaveBeenCalledOnce()
  })

  it('这段确实没有语音 ⇒ 回空串,**不**再拿中继白跑一趟', async () => {
    replies = [OK, { code: '20000000', text: '{}' }]
    const { h, relay } = host()
    expect(await makeTranscriber(h)(PCM)).toBe('')
    expect(relay).not.toHaveBeenCalled()
  })

  it('密钥无效 ⇒ 直接抛错(中继用的是同一份密钥),并把缓存清掉等他改完再取', async () => {
    replies = [{ status: 401 }]
    const { h, relay, creds } = host()
    const t = makeTranscriber(h)
    await expect(t(PCM)).rejects.toThrow(/密钥无效/)
    expect(relay).not.toHaveBeenCalled()
    calls = []
    replies = [OK, DONE('改好了')]
    expect(await t(PCM), '缓存清了,所以会重新取一次凭据').toBe('改好了')
    expect(creds).toHaveBeenCalledTimes(2)
  })
})

describe('coerceCreds', () => {
  it('形状对的收下,热词里的非字符串筛掉', () => {
    expect(coerceCreds({ appId: 'a', accessToken: 't', resourceId: 'r', hotwords: ['x', 1, null] })).toEqual({
      appId: 'a',
      accessToken: 't',
      resourceId: 'r',
      hotwords: ['x']
    })
  })

  it('缺任何一个必填项就当"没有直连能力",不是崩在半路', () => {
    expect(coerceCreds(null)).toBeNull()
    expect(coerceCreds('nope')).toBeNull()
    expect(coerceCreds({})).toBeNull()
    expect(coerceCreds({ appId: 'a', accessToken: 't' }), '少 resourceId').toBeNull()
    expect(coerceCreds({ appId: '', accessToken: 't', resourceId: 'r' }), '空 appId').toBeNull()
  })

  it('没给热词就是空数组(不能是 undefined —— 下游会当"用默认那份")', () => {
    expect(coerceCreds({ appId: 'a', accessToken: 't', resourceId: 'r' })?.hotwords).toEqual([])
  })
})
