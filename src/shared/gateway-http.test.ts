// gateway-http:传输层 / HTTP 状态 → 大白话,带令牌 GET JSON。核心探活、内置目录和 account.provider 插件共用。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { describeGatewayError, describeGatewayHttpStatus, gatewayGetJson, joinGatewayUrl } from './gateway-http'

const originalFetch = global.fetch
afterEach(() => {
  global.fetch = originalFetch
})

describe('describeGatewayError — 传输层失败翻成大白话(不回显异常原文)', () => {
  const cases: Array<[unknown, string]> = [
    [{ cause: { code: 'ENOTFOUND' } }, '找不到这个域名'],
    [{ cause: { code: 'EAI_AGAIN' } }, '找不到这个域名'],
    [{ cause: { code: 'ECONNREFUSED' } }, '拒绝连接'],
    [{ name: 'TimeoutError' }, '超时'],
    [{ cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }, '超时'],
    [{ cause: { code: 'CERT_HAS_EXPIRED' } }, '证书已过期'],
    [{ cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } }, '自签名证书'],
    [{ cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } }, '不匹配'],
    [{ cause: { errors: [{ code: 'ECONNREFUSED' }] } }, '拒绝连接'],
    [{ cause: { message: 'bad port' } }, '端口被浏览器内核禁用'],
    [new Error('secret-token-in-message'), '连不上这个地址']
  ]
  it.each(cases)('%o → %s', (err, fragment) => {
    expect(describeGatewayError(err)).toContain(fragment)
  })
  it('never echoes the raw error text (it can carry URLs / credential traces)', () => {
    expect(describeGatewayError(new Error('Bearer sk-abc123 at https://gw/x'))).not.toContain('sk-abc123')
  })
  it('never throws on junk', () => {
    for (const junk of [undefined, null, 'x', 7, {}]) expect(typeof describeGatewayError(junk)).toBe('string')
  })
})

describe('describeGatewayHttpStatus', () => {
  it('401 / 403 → 令牌的话;404 → 接口不在;别的 → 带状态码', () => {
    expect(describeGatewayHttpStatus(401)).toContain('令牌不对')
    expect(describeGatewayHttpStatus(403)).toContain('令牌不对')
    expect(describeGatewayHttpStatus(404)).toContain('接入方式')
    expect(describeGatewayHttpStatus(502)).toContain('502')
  })
})

describe('joinGatewayUrl', () => {
  it('baseUrl 带不带结尾 / 都不吃掉最后一段路径', () => {
    expect(String(joinGatewayUrl('https://gw/anthropic', 'v1/models'))).toBe('https://gw/anthropic/v1/models')
    expect(String(joinGatewayUrl('https://gw/anthropic/', 'v1/models'))).toBe('https://gw/anthropic/v1/models')
  })
  it('不合法 → null', () => {
    expect(joinGatewayUrl('not a url', 'x')).toBeNull()
  })
})

describe('gatewayGetJson', () => {
  it('带 Bearer 令牌和调用方给的头,回 JSON', async () => {
    let seen: RequestInit | undefined
    global.fetch = vi.fn(async (_u: string | URL, init?: RequestInit) => {
      seen = init
      return {
        ok: true,
        status: 200,
        json: async () => ({ a: 1 })
      } as unknown as Response
    }) as unknown as typeof fetch
    const r = await gatewayGetJson(new URL('https://gw/x'), 'sk-1', 1000, {
      'anthropic-version': '2023-06-01'
    })
    expect(r).toEqual({ ok: true, value: { a: 1 } })
    expect(seen?.headers).toMatchObject({
      Authorization: 'Bearer sk-1',
      'anthropic-version': '2023-06-01'
    })
  })

  it('调用方的头盖不掉 Authorization', async () => {
    let seen: RequestInit | undefined
    global.fetch = vi.fn(async (_u: string | URL, init?: RequestInit) => {
      seen = init
      return {
        ok: true,
        status: 200,
        json: async () => ({})
      } as unknown as Response
    }) as unknown as typeof fetch
    await gatewayGetJson(new URL('https://gw/x'), 'sk-1', 1000, {
      Authorization: 'Bearer evil'
    })
    expect((seen?.headers as Record<string, string>)['Authorization']).toBe('Bearer sk-1')
  })

  it('401 → 令牌的话,不读 body', async () => {
    const json = vi.fn()
    global.fetch = vi.fn(async () => ({ ok: false, status: 401, json }) as unknown as Response) as unknown as typeof fetch
    const r = await gatewayGetJson(new URL('https://gw/x'), 'bad', 1000)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('令牌不对')
    expect(json).not.toHaveBeenCalled()
  })

  it('★ 收 body 时超时 ≠ 格式不对,两句话分开说', async () => {
    global.fetch = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw Object.assign(new Error('t'), { name: 'TimeoutError' })
          }
        }) as unknown as Response
    ) as unknown as typeof fetch
    const r = await gatewayGetJson(new URL('https://gw/x'), 'sk', 20_000)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.message).toContain('20 秒')
      expect(r.message).not.toContain('不是合法 JSON')
    }
  })

  it('body 不是 JSON → 说格式不对', async () => {
    global.fetch = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('Unexpected token <')
          }
        }) as unknown as Response
    ) as unknown as typeof fetch
    const r = await gatewayGetJson(new URL('https://gw/x'), 'sk', 1000)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('不是合法 JSON')
  })

  it('传输层失败 → describeGatewayError 的话,超时秒数跟着调用方的值走', async () => {
    global.fetch = vi.fn(async () => {
      throw Object.assign(new Error('x'), { name: 'TimeoutError' })
    }) as unknown as typeof fetch
    const r = await gatewayGetJson(new URL('https://gw/x'), 'sk', 8_000)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('8 秒')
  })
})
