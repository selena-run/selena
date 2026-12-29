// ─────────────────────────────────────────────────────────────────────────────
// 火山引擎(豆包)录音文件识别 2.0 —— **协议层**。两端共用:主进程 Node,和手机 PWA。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这里只有"和服务端怎么说话":一次录音 = 一次 `submit` + 轮询 `query`。
// **传输**由调用方注入(`AucTransport`),因为两端要解的问题完全不同:
//   · 主进程 —— 有些 VPN 会间歇性黑洞掉去 openspeech 的路由,所以要绑物理网卡换出口、
//     要把连接超时和整体超时拆开。见 `src/main/stt.ts`。
//   · 手机浏览器 —— 网络本来就干净,一个 `fetch` + `AbortController` 就够;但它没有 Buffer、
//     也不能自己选出口。见 `src/mobile/src/asr.ts`。
//
// **为什么要抽出来**:这条链路上每一个常数都是踩坑换来的(`X-Api-Sequence: -1`、submit 与
// query 共用同一个 request-id 当任务 id、业务码在响应头里、热词是 JSON-in-string)。这种知识
// 只能有一份 —— 两端各抄一遍,迟早出现"手机上识别得出、电脑上识别不出"而没人说得清哪个对。
//
// 音频**内联**在请求体里(base64 的 WAV),不走官方示例那个 `audio.url` —— 那要求一个公网可
// 访问的地址,而用户说的话不该先传上公网再识别。实测 `audio.data` 可用。

import { buildAucRequest } from './stt-config'

export const AUC_HOST = 'openspeech.bytedance.com'
export const AUC_ORIGIN = `https://${AUC_HOST}`
export const AUC_SUBMIT_PATH = '/api/v3/auc/bigmodel/submit'
export const AUC_QUERY_PATH = '/api/v3/auc/bigmodel/query'

/** 服务端把业务状态放在响应头 `X-Api-Status-Code` 里,HTTP 状态码只说传输层。 */
export const CODE_OK = '20000000'
/** 任务还在跑 —— 继续轮询。 */
export const CODE_PROCESSING = new Set(['20000001', '20000002'])

/** 一次提交后最多等多久。批处理实测 1~3s,给到 60s 是留给长录音和慢网络的余量。 */
export const QUERY_TIMEOUT_MS = 60_000
const POLL_MS = 500

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export interface AucCredentials {
  appId: string
  accessToken: string
}

/** 一次 POST 的结果。**永不 throw** —— 连不上用 `status: 0` 表示,上层要靠这个区分
 *  "换条路再试"和"服务端明确拒了",throw 会把这两种混成一个 catch。 */
export interface AucReply {
  /** 传输层状态;0 = 根本没连上(超时 / 路由不通 / 被浏览器拦了)。 */
  status: number
  /** 业务状态码(`X-Api-Status-Code`)。 */
  code: string
  message: string
  logId: string
  body: string
}

export interface AucTransport {
  post(pathname: string, headers: Record<string, string>, body: string): Promise<AucReply>
  /** base64 编码。主进程用 Buffer,手机端要分块 btoa(整段一次 `String.fromCharCode` 会爆栈)。 */
  base64(bytes: Uint8Array): string
  /** 可选的调试日志。 */
  log?(...args: unknown[]): void
}

/**
 * 一次识别的结局。
 *
 * 刻意做成**带 kind 的联合类型**,而不是只回一句错误文本:调用方要据此决定"值不值得重试"
 * (主进程换出口、手机端回落到中继),而以前那份代码是拿正则去匹配中文错误文案的
 * (`/密钥无效/`)—— 那等于把用户可见的措辞变成了控制流的一部分,改一个字就静默失效。
 */
export type AucOutcome =
  | { kind: 'ok'; text: string }
  /** 任务完成但一个字都没有 = 这段录音里没有可识别的语音。**明确结论,重试无用**。 */
  | { kind: 'empty'; error: string }
  /** 密钥无效 / 没开通这个套餐。**重试无用**,别让用户白等几轮。 */
  | { kind: 'auth'; error: string }
  /** 服务端明确拒了(其它业务码)。 */
  | { kind: 'server'; error: string }
  /** 根本没连上:超时、路由不通、被浏览器拦下。**换条路才有意义**。 */
  | { kind: 'transport'; error: string }
  /** 提交成功了,但轮询等到头还没算完。 */
  | { kind: 'timeout'; error: string }

/** 这种结局换条路(换出口 / 回落到另一端)还有希望吗? */
export function worthAnotherRoute(kind: AucOutcome['kind']): boolean {
  return kind === 'transport' || kind === 'timeout' || kind === 'server'
}

/** 从 query 的响应体里取识别文本。 */
export function textOf(body: string): string {
  try {
    const j = JSON.parse(body) as { result?: { text?: unknown } }
    return typeof j.result?.text === 'string' ? j.result.text : ''
  } catch {
    return ''
  }
}

function isAuthFailure(r: AucReply): boolean {
  return r.status === 401 || r.status === 403 || r.code === '45000030' || r.code === '45000000'
}

/** 把服务端的业务码翻译成给用户看的话。 */
export function friendlyError(r: AucReply): string {
  if (isAuthFailure(r)) {
    return `语音密钥无效或未开通该服务(${r.message || r.code})。请检查设置里的密钥与 Resource ID。`
  }
  if (r.status === 0) return `语音服务连接中断:${r.message || '连不上'}`
  return `火山语音服务返回错误(${r.code || r.status}${r.message ? ' ' + r.message : ''})。`
}

function failureOf(r: AucReply): AucOutcome {
  const error = friendlyError(r)
  if (isAuthFailure(r)) return { kind: 'auth', error }
  if (r.status === 0) return { kind: 'transport', error }
  return { kind: 'server', error }
}

export interface AucInput {
  creds: AucCredentials
  resourceId: string
  /** 完整的 WAV(头 + PCM)。用 `@shared/wav` 的 `pcmToWav` 包。 */
  wav: Uint8Array
  hotwords?: readonly string[]
}

/**
 * 一次完整的提交 + 轮询。**只走给定的这一条传输,自己不重试** —— 重试策略是两端各自的事
 * (主进程要换出口,手机端要回落到中继),放在这里就没法分别表达。
 */
export async function recognizeOnce(t: AucTransport, input: AucInput): Promise<AucOutcome> {
  // submit 与 query 靠**同一个 X-Api-Request-Id** 关联 —— 它就是任务 id,不能每次新生成。
  const taskId = crypto.randomUUID()
  const headers: Record<string, string> = {
    'X-Api-App-Key': input.creds.appId,
    'X-Api-Access-Key': input.creds.accessToken,
    'X-Api-Resource-Id': input.resourceId,
    'X-Api-Request-Id': taskId,
    'X-Api-Sequence': '-1'
  }
  const body = JSON.stringify({
    user: { uid: 'selena' },
    audio: { data: t.base64(input.wav), format: 'wav' },
    request: buildAucRequest(input.hotwords ?? [])
  })

  const sub = await t.post(AUC_SUBMIT_PATH, headers, body)
  if (sub.code !== CODE_OK) {
    t.log?.('submit failed', sub.status, sub.code, sub.message)
    return failureOf(sub)
  }
  t.log?.('submitted', taskId, 'logid', sub.logId)

  // ⚠️ query **不带 X-Tt-Logid**。火山的 CORS 预检 `allow-headers` 里没有这个头,浏览器会
  //    直接把带它的请求拦掉;而实测不带也照样查得到结果(.stt-e2e/browser-shape.cjs)。
  //    两端共用同一套请求头是刻意的 —— 差异是这条链路上最贵的东西。
  const deadline = Date.now() + QUERY_TIMEOUT_MS
  // 第一次**不等**就查:短录音提交完往往已经算好了,先睡 500ms 是白送的延迟。
  let first = true
  while (Date.now() < deadline) {
    if (first) first = false
    else await sleep(POLL_MS)
    const q = await t.post(AUC_QUERY_PATH, headers, '{}')
    const text = textOf(q.body)
    if (text) {
      t.log?.('done, chars =', text.length)
      return { kind: 'ok', text }
    }
    if (q.code === CODE_OK) {
      t.log?.('done, empty')
      return { kind: 'empty', error: '没有识别到文字,请再说一次。' }
    }
    if (!CODE_PROCESSING.has(q.code)) {
      t.log?.('query failed', q.status, q.code, q.message)
      return failureOf(q)
    }
  }
  return { kind: 'timeout', error: '识别超时,请重试。' }
}
