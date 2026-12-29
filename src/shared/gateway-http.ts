// 打网关 HTTP 接口的公共那一层:传输层失败 / HTTP 状态 → 大白话,带令牌 GET 一份 JSON。
//
// 两边在用:核心(`model-config.ts` 的探活、`gateway-catalog.ts` 的内置目录)和提供 `account.provider`
// 的插件(插件只许 import `plugin-api` 和 `shared/*`,所以放在这儿)。只依赖全局 `fetch`,没有 node / electron。
//
// ⚠️ 报错文案**绝不回显异常原文和响应体** —— 那里面可能带 URL、令牌或者网关的内部信息。

export type FetchResult<T> = { ok: true; value: T } | { ok: false; message: string }

/**
 * 传输层失败 → 大白话。`timeoutMs` 只用来把"超时"那句话里的秒数说对 —— 调用方各自用的超时不一样
 * (探活 5s,网关请求各有各的值),不能在这儿硬编码成某一处的值。
 */
export function describeGatewayError(err: unknown, timeoutMs = 5_000): string {
  const e = err as {
    name?: string
    code?: string
    cause?: {
      code?: string
      message?: string
      errors?: Array<{ code?: string }>
    }
  } | null
  // 多地址(IPv6+IPv4 都失败)时 undici 会把原因裹进 AggregateError.errors[],多看一层。
  const code = e?.cause?.code ?? e?.cause?.errors?.find((x) => x?.code)?.code ?? e?.code ?? ''
  // undici 有一张禁用端口表(9/19/25… 这些历史协议端口),命中时**根本不发起连接**,
  // 只抛一个没有 code 的 'bad port'。实测出来的,别当成"连不上"糊过去。
  if (typeof e?.cause?.message === 'string' && e.cause.message.includes('bad port')) {
    return '这个端口被浏览器内核禁用了(9、19、25 这类历史协议端口),换一个端口。'
  }
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
    return `连接超时(${Math.round(timeoutMs / 1000)} 秒没有响应)。地址可能不对,或者需要连上公司网络/VPN 才能访问。`
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '找不到这个域名。检查一下有没有拼错。'
  if (code === 'ECONNREFUSED') return '对方拒绝连接 —— 域名/IP 是通的,但那个端口上没有服务在听。'
  if (code === 'CERT_HAS_EXPIRED') return 'HTTPS 证书已过期,连接不安全。'
  if (typeof code === 'string' && code.startsWith('DEPTH_ZERO_SELF_SIGNED')) return '对方用的是自签名证书,连接无法验证。'
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'HTTPS 证书和这个域名不匹配。'
  return '连不上这个地址。检查地址是否正确、服务是否在运行、是否需要 VPN。'
}

/** 401/403 是"令牌不对",和 `describeGatewayError` 答的"传输层失败"是两类问题,分开报。 */
export function describeGatewayHttpStatus(status: number): string {
  if (status === 401 || status === 403) return `令牌不对或没权限(HTTP ${status})。检查一下账号卡上的访问令牌。`
  if (status === 404) return '网关返回了 HTTP 404 —— 这个地址上没有这条接口,可能接入方式选得不对。'
  return `网关返回了 HTTP ${status},不是预期的数据。`
}

/** `baseUrl` + 相对路径。`baseUrl` 带不带结尾的 `/` 都行(不带的话 `new URL` 会吃掉最后一段)。 */
export function joinGatewayUrl(baseUrl: string, pathAndQuery: string): URL | null {
  try {
    return new URL(pathAndQuery, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  } catch {
    return null
  }
}

/** 带令牌 GET 一份 JSON。`Authorization: Bearer` 和 CLI 走网关时用的是同一种(`ANTHROPIC_AUTH_TOKEN`)。 */
export async function gatewayGetJson(url: URL, token: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<FetchResult<unknown>> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: { ...headers, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (err) {
    return { ok: false, message: describeGatewayError(err, timeoutMs) }
  }
  if (!res.ok) return { ok: false, message: describeGatewayHttpStatus(res.status) }
  try {
    return { ok: true, value: await res.json() }
  } catch (err) {
    // 超时 / 中断发生在收 body 的过程中(头已经到了,`res.ok` 已经判过)时也会落进这个 catch ——
    // 那不是"格式不对",是"没收完",两句话不能混,不然会把"网关太慢"误诊成"网关不兼容"
    // (2026-09-25 实锤:一台网关的用量接口响应体近 1MB,9~10 秒才收完,就是这么被冤枉的)。
    const e = err as { name?: string } | null
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      return {
        ok: false,
        message: `等了 ${Math.round(timeoutMs / 1000)} 秒响应还没收完,这条接口比较慢或者网络不稳,超时了——不代表格式不对,过一会儿再试。`
      }
    }
    return {
      ok: false,
      message: '网关返回的不是合法 JSON —— 这个地址上可能不是预期的接口,或者接入方式选得不对。'
    }
  }
}
