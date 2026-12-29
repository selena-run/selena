// 网关账号「内置」接入方式的模型目录:按 Anthropic 兼容接口 `GET /v1/models` 去拉。MAIN PROCESS ONLY.
//
// 账号选了插件的接入方式时不走这里(`account-ipc.ts` 的 `fetchCatalogFor`)。内置这套只认公开协议:
// 一个网关既然声称「Anthropic 兼容」,`/v1/models` 就是它该有的那条;各家网关自己的管理接口(价格、
// 上下文窗口、预算)由对应的插件去拉。内置**不查用量** —— Anthropic 兼容接口里没有这个端点。
//
// 形状:`{ data: [{ id, … }], has_more, last_id }`,翻页用 `after_id`。只认 `data[].id`(OpenAI 兼容的
// `/v1/models` 也是这个形状,两种网关都能用);`max_input_tokens` 有就带上,没有不编。

import type { AccountModelCatalogItem } from '../shared/account'
import { gatewayGetJson, joinGatewayUrl, type FetchResult } from '../shared/gateway-http'
import { PROVIDER_CATALOG_MAX, sanitizeCatalog } from './account-providers'

const FETCH_TIMEOUT_MS = 8_000
const PAGE_LIMIT = 1000
/** 翻页上限。目录本身封顶 `PROVIDER_CATALOG_MAX` 条,页数再封一道,防一台 `has_more` 恒真的网关把这里拖成死循环。 */
const MAX_PAGES = 5

export async function fetchAnthropicModels(baseUrl: string, token: string): Promise<FetchResult<AccountModelCatalogItem[]>> {
  const rows: unknown[] = []
  let after = ''
  for (let page = 0; page < MAX_PAGES && rows.length < PROVIDER_CATALOG_MAX; page++) {
    const url = joinGatewayUrl(baseUrl, `v1/models?limit=${PAGE_LIMIT}${after ? `&after_id=${encodeURIComponent(after)}` : ''}`)
    if (!url) return { ok: false, message: '服务地址不是一个合法的网址。' }
    const r = await gatewayGetJson(url, token, FETCH_TIMEOUT_MS, {
      'anthropic-version': '2023-06-01'
    })
    if (!r.ok) return r
    const body = (r.value && typeof r.value === 'object' ? r.value : {}) as Record<string, unknown>
    const data = Array.isArray(body['data']) ? (body['data'] as unknown[]) : null
    if (!data)
      return {
        ok: false,
        message: '网关回的不是模型列表(没有 data 数组)—— 这个地址可能不是 Anthropic 兼容接口。'
      }
    for (const row of data) {
      if (!row || typeof row !== 'object') continue
      const o = row as Record<string, unknown>
      rows.push({ id: o['id'], contextWindow: o['max_input_tokens'] })
    }
    const next = typeof body['last_id'] === 'string' ? body['last_id'] : ''
    if (body['has_more'] !== true || !next || next === after) break
    after = next
  }
  return { ok: true, value: sanitizeCatalog(rows) }
}

/**
 * openai 协议账号(Codex 用的)的模型目录:`GET <baseUrl>/models`。和上面差在路径 —— Codex 的
 * `base_url` 约定**带** `/v1`(它在后面接 `/responses`,OpenAI 官方就是 `https://api.openai.com/v1`),
 * 再拼 `v1/models` 就成了 `/v1/v1/models`。OpenAI 的 `/models` 不翻页,一次全给;只认 `data[].id`。
 */
export async function fetchOpenAiModels(baseUrl: string, token: string): Promise<FetchResult<AccountModelCatalogItem[]>> {
  const url = joinGatewayUrl(baseUrl, 'models')
  if (!url) return { ok: false, message: '服务地址不是一个合法的网址。' }
  const r = await gatewayGetJson(url, token, FETCH_TIMEOUT_MS)
  if (!r.ok) return r
  const body = (r.value && typeof r.value === 'object' ? r.value : {}) as Record<string, unknown>
  const data = Array.isArray(body['data']) ? (body['data'] as unknown[]) : null
  if (!data)
    return {
      ok: false,
      message: '网关回的不是模型列表(没有 data 数组)—— 检查服务地址是不是带了 /v1(OpenAI 官方是 https://api.openai.com/v1)。'
    }
  const rows = data
    .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
    .map((o) => ({ id: o['id'] }))
  return { ok: true, value: sanitizeCatalog(rows) }
}
