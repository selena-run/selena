import { describe, expect, it } from 'vitest'
import { formatIpLookupResponse } from './ip-lookup'

describe('formatIpLookupResponse(纯函数,不发真实请求)', () => {
  it('正常响应:拼成一行「ip:地区 · 运营商 · ASN」', () => {
    const r = formatIpLookupResponse('8.8.8.8', {
      success: true,
      country: '美国',
      region: '加利福尼亚',
      city: '山景城',
      connection: { isp: 'Google LLC', asn: 15169 }
    })
    expect(r.ok).toBe(true)
    expect(r.value).toBe('8.8.8.8:美国 加利福尼亚 山景城 · Google LLC · AS15169')
  })

  it('connection.isp 缺失时退回 connection.org', () => {
    const r = formatIpLookupResponse('1.2.3.4', {
      success: true,
      country: 'X国',
      connection: { org: 'Some Org' }
    })
    expect(r.ok).toBe(true)
    expect(r.value).toBe('1.2.3.4:X国 · Some Org')
  })

  it('success:false 带 message 时把话带出来', () => {
    const r = formatIpLookupResponse('0.0.0.0', {
      success: false,
      message: 'invalid IP address'
    })
    expect(r.ok).toBe(false)
    expect(r.error).toBe('查不到 —— invalid IP address')
  })

  it('success:false 且没有 message 时给个默认话术', () => {
    const r = formatIpLookupResponse('0.0.0.0', { success: false })
    expect(r.ok).toBe(false)
    expect(r.error).toBe('查不到 —— 这个 IP 没有归属信息')
  })

  it('字段全空(既没地区也没运营商)当查不到处理', () => {
    const r = formatIpLookupResponse('1.1.1.1', { success: true })
    expect(r.ok).toBe(false)
  })

  it('畸形响应(非对象)不抛,归一成 ok:false', () => {
    expect(formatIpLookupResponse('1.1.1.1', null).ok).toBe(false)
    expect(formatIpLookupResponse('1.1.1.1', 'not json').ok).toBe(false)
    expect(formatIpLookupResponse('1.1.1.1', 42).ok).toBe(false)
  })

  it('只有地区没有运营商时,也算查到了', () => {
    const r = formatIpLookupResponse('2.2.2.2', { success: true, country: 'Y国' })
    expect(r.ok).toBe(true)
    expect(r.value).toBe('2.2.2.2:Y国')
  })
})
