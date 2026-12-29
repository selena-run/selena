// 网关账号「内置」接入方式的模型目录:Anthropic 兼容的 GET /v1/models。全程 mock 全局 fetch。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchAnthropicModels, fetchOpenAiModels } from './gateway-catalog'

const originalFetch = global.fetch
afterEach(() => {
  global.fetch = originalFetch
})

function mockPages(pages: unknown[]): { urls: string[]; inits: RequestInit[] } {
  const seen = { urls: [] as string[], inits: [] as RequestInit[] }
  let i = 0
  global.fetch = vi.fn(async (u: string | URL, init?: RequestInit) => {
    seen.urls.push(String(u))
    seen.inits.push(init ?? {})
    const body = pages[Math.min(i++, pages.length - 1)]
    return {
      ok: true,
      status: 200,
      json: async () => body
    } as unknown as Response
  }) as unknown as typeof fetch
  return seen
}

describe('fetchAnthropicModels', () => {
  it('★ 打 v1/models,带 anthropic-version 和 Bearer;剪出 id,max_input_tokens 有就带', async () => {
    const seen = mockPages([
      {
        data: [
          {
            type: 'model',
            id: 'claude-opus-5',
            display_name: 'Opus 5',
            max_input_tokens: 1_000_000
          },
          { type: 'model', id: 'claude-haiku-5' }
        ],
        has_more: false
      }
    ])
    const r = await fetchAnthropicModels('https://gw.example.com/anthropic', 'sk-x')
    expect(r).toEqual({
      ok: true,
      value: [{ id: 'claude-opus-5', contextWindow: 1_000_000 }, { id: 'claude-haiku-5' }]
    })
    expect(seen.urls[0]).toBe('https://gw.example.com/anthropic/v1/models?limit=1000')
    expect(seen.inits[0].headers).toMatchObject({
      Authorization: 'Bearer sk-x',
      'anthropic-version': '2023-06-01'
    })
  })

  it('OpenAI 兼容形状({object:list,data:[{id,owned_by}]})也认', async () => {
    mockPages([
      {
        object: 'list',
        data: [{ id: 'gpt-x', object: 'model', owned_by: 'someone' }]
      }
    ])
    const r = await fetchAnthropicModels('https://gw', 'sk')
    expect(r).toEqual({ ok: true, value: [{ id: 'gpt-x' }] })
  })

  it('★ has_more 翻页,用上一页的 last_id 做 after_id', async () => {
    const seen = mockPages([
      { data: [{ id: 'a' }], has_more: true, last_id: 'a' },
      { data: [{ id: 'b' }], has_more: false, last_id: 'b' }
    ])
    const r = await fetchAnthropicModels('https://gw', 'sk')
    expect(r.ok && r.value.map((x) => x.id)).toEqual(['a', 'b'])
    expect(seen.urls[1]).toContain('after_id=a')
  })

  it('★ has_more 恒真的网关也会停(last_id 不动 / 页数封顶)', async () => {
    const stuck = mockPages([{ data: [{ id: 'same' }], has_more: true, last_id: 'same' }])
    await fetchAnthropicModels('https://gw', 'sk')
    expect(stuck.urls.length).toBe(2)
    let n = 0
    global.fetch = vi.fn(async () => {
      n++
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: `m${n}` }],
          has_more: true,
          last_id: `m${n}`
        })
      } as unknown as Response
    }) as unknown as typeof fetch
    const r = await fetchAnthropicModels('https://gw', 'sk')
    expect(n).toBe(5)
    expect(r.ok && r.value.length).toBe(5)
  })

  it('没有 data 数组 → 说不是 Anthropic 兼容接口', async () => {
    mockPages([{ hello: 'world' }])
    const r = await fetchAnthropicModels('https://gw', 'sk')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('Anthropic 兼容')
  })

  it('401 → 令牌的话', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 401 }) as Response) as unknown as typeof fetch
    const r = await fetchAnthropicModels('https://gw', 'bad')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('令牌不对')
  })

  it('不合法的 baseUrl → 拒,不发请求', async () => {
    global.fetch = vi.fn() as unknown as typeof fetch
    expect((await fetchAnthropicModels('not a url', 'sk')).ok).toBe(false)
    expect(global.fetch).not.toHaveBeenCalled()
  })
})

describe('fetchOpenAiModels(openai 协议账号,Codex 用)', () => {
  it('★ base_url 带 /v1 ⇒ 打 <base>/models(不是 /v1/v1/models),Bearer、不带 anthropic-version', async () => {
    const seen = mockPages([{ object: 'list', data: [{ id: 'gpt-5.5', object: 'model' }, { id: 'gpt-5.5-mini' }] }])
    const r = await fetchOpenAiModels('https://api.openai.com/v1', 'sk-o')
    expect(r).toEqual({ ok: true, value: [{ id: 'gpt-5.5' }, { id: 'gpt-5.5-mini' }] })
    expect(seen.urls).toEqual(['https://api.openai.com/v1/models'])
    expect(seen.inits[0].headers).toEqual({ Authorization: 'Bearer sk-o' })
  })

  it('尾巴带斜杠也一样;不翻页(只打一次)', async () => {
    const seen = mockPages([{ data: [{ id: 'a' }], has_more: true, last_id: 'a' }])
    await fetchOpenAiModels('https://gw.example.com/v1/', 'k')
    expect(seen.urls).toEqual(['https://gw.example.com/v1/models'])
  })

  it('没有 data 数组 ⇒ 报错,提示检查 /v1', async () => {
    mockPages([{ error: 'nope' }])
    const r = await fetchOpenAiModels('https://api.openai.com', 'k')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('/v1')
  })

  it('地址不合法 ⇒ 不发请求', async () => {
    const seen = mockPages([{ data: [] }])
    const r = await fetchOpenAiModels('not a url', 'k')
    expect(r.ok).toBe(false)
    expect(seen.urls).toEqual([])
  })
})
