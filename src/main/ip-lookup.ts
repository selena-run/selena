// IP 归属查询 —— MAIN PROCESS ONLY。见 shared/api/ip-lookup.ts 文件头讲的「为什么走 IPC」。
//
// 数据源:ipwho.is(https://ipwho.is/{ip}),匿名只读、不带 key —— 挑它是因为三点:
//  ① 免费档不用注册/不用 key(不想为了一个草稿小工具引入密钥管理);
//  ② 免费档支持 HTTPS(同类的 ip-api.com 免费档只给 HTTP,明文查询别人的 IP 不太体面);
//  ③ 字段够用:国家/省/市/运营商/ASN,一个「归属地」工具要的都有。
// 和 recommend-repos.ts 同一条约定:网络错误/畸形响应一律吞成 null,不把上游措辞透给用户。

const REQUEST_TIMEOUT_MS = 8_000

export interface IpLookupResult {
  ok: boolean
  value?: string
  error?: string
}

/** ipwho.is 响应体里我们要用到的字段,其余的一律当 unknown 忽略。 */
interface IpWhoIsResponse {
  success?: unknown
  message?: unknown
  ip?: unknown
  country?: unknown
  region?: unknown
  city?: unknown
  connection?: {
    isp?: unknown
    org?: unknown
    asn?: unknown
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * 纯函数:把 ipwho.is 的原始响应(可能是畸形的)整理成一行人话。不发请求,方便单测。
 */
export function formatIpLookupResponse(ip: string, raw: unknown): IpLookupResult {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, error: '查不到 —— 对方返回的不是预期的数据' }
  }
  const r = raw as IpWhoIsResponse
  if (r.success === false) {
    const msg = str(r.message)
    return { ok: false, error: msg ? `查不到 —— ${msg}` : '查不到 —— 这个 IP 没有归属信息' }
  }
  const country = str(r.country)
  const region = str(r.region)
  const city = str(r.city)
  const isp = str(r.connection?.isp) || str(r.connection?.org)
  const asn = r.connection?.asn
  const place = [country, region, city].filter(Boolean).join(' ')
  if (!place && !isp) {
    return { ok: false, error: '查不到 —— 对方没返回可用的字段' }
  }
  const parts = [place || '(未知地区)']
  if (isp) parts.push(isp)
  if (typeof asn === 'number' || typeof asn === 'string') parts.push(`AS${asn}`)
  return { ok: true, value: `${ip}:${parts.join(' · ')}` }
}

/** 真正发请求。网络错误/超时/非 200 一律归一成 `ok:false`,不抛。 */
export async function lookupIp(ip: string): Promise<IpLookupResult> {
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) {
      return { ok: false, error: `查不到 —— 对方服务返回了 ${res.status}` }
    }
    const raw: unknown = await res.json()
    return formatIpLookupResponse(ip, raw)
  } catch {
    return { ok: false, error: '查不到 —— 网络请求失败或超时' }
  }
}
