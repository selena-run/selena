// 手机端**直连**火山识别语音 —— 不再把录音传回电脑再由电脑去识别。
//
// 为什么要有这条路:电脑那一端要跟 VPN 搏斗(它会间歇性黑洞掉去 openspeech 的路由,
// 于是 main/stt.ts 里有一整套「绑物理网卡换出口 + 三次轮换」)。手机的网络本来就干净,
// 不该为电脑买单 —— 而且录音字节从"局域网传给电脑、电脑再上传公网"变成"直接上传"少了一跳。
//
// 火山的 auc 接口**原生支持 CORS**,这条路才成立。实测(.stt-e2e/browser-shape.cjs):
//   access-control-allow-origin: *
//   access-control-allow-headers: …X-Api-App-Key,X-Api-Access-Key,X-Api-Request-Id,X-Api-Resource-Id,X-Api-Sequence
//   access-control-expose-headers: X-Tt-Logid,X-Api-Status-Code,X-Api-Message
// 三条都是必需的,尤其第三条:**业务状态码在响应头里**,不 expose 就等于什么都判断不了。
//
// 三个浏览器特有的坑,都写在下面对应的位置:
//  ① `credentials: 'omit'` —— 服务端同时给了 `ACAO: *` 和 `Allow-Credentials: true`,
//     这个组合在带凭据的请求下是**非法**的,Safari 会直接拒。
//  ② query **不能带** `X-Tt-Logid`(不在 allow-headers 里,浏览器自己就拦了)——
//     这条约束已经落在 @shared/asr-auc 里,两端共用同一套请求头。
//  ③ base64 必须**分块**:`String.fromCharCode(...几十万个字节)` 会爆栈。
//
// 凭据只放**内存**。刷新页面就得重新去电脑取一次 —— 零功能损失:识别出来的字最终要走
// WebSocket 发回电脑,WS 断了直连也没有意义。落 localStorage 只会让长期密钥多一份在磁盘上。

import { AUC_ORIGIN, recognizeOnce, worthAnotherRoute, type AucCredentials, type AucOutcome, type AucReply } from '@shared/asr-auc'
import { pcmToWav } from '@shared/wav'

/** 电脑下发的那一份:凭据 + 非机密配置(热词必须一起来,否则识别结果和电脑上不一样)。 */
export interface AsrCreds extends AucCredentials {
  resourceId: string
  hotwords: string[]
}

/**
 * 单次请求的整体超时。
 *
 * 刻意**不**去模仿桌面端把连接超时和整体超时拆开的那套 —— 那是为了在死路上快速换出口,
 * 而浏览器既给不了这个粒度、也没有第二个出口可换。这里失败就直接回落到中继,一个超时够了。
 */
const HTTP_TIMEOUT_MS = 30_000

/** ③ 分块 base64。8KB 一段是随手取的安全值:够快,又远离参数个数上限。 */
function toBase64(bytes: Uint8Array): string {
  const CHUNK = 8192
  let s = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(s)
}

async function post(pathname: string, headers: Record<string, string>, body: string): Promise<AucReply> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), HTTP_TIMEOUT_MS)
  try {
    const res = await fetch(AUC_ORIGIN + pathname, {
      method: 'POST',
      // ① 见文件头。默认就是 same-origin,但这里必须写死 —— 谁顺手改成 include 就整条路失效。
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...headers },
      body,
      signal: ac.signal
    })
    return {
      status: res.status,
      // 靠 access-control-expose-headers 才读得到这三个头。
      code: res.headers.get('x-api-status-code') ?? '',
      message: res.headers.get('x-api-message') ?? '',
      logId: res.headers.get('x-tt-logid') ?? '',
      body: await res.text()
    }
  } catch (e) {
    // CORS 被拦、CSP 拦掉、断网、超时 —— 浏览器一律给一个信息量很低的 TypeError。
    // 全部归到 status:0(传输层失败),让上层去决定回落,**不 throw**:throw 会把
    // "连不上"和"服务端拒了"混成同一个 catch,而这两者的处置完全不同。
    const aborted = (e as Error)?.name === 'AbortError'
    return { status: 0, code: '', message: aborted ? '请求超时' : '连不上火山语音服务', logId: '', body: '' }
  } finally {
    clearTimeout(timer)
  }
}

const DEBUG = /[?&]sttdebug\b/.test(location.search)

/** 电脑那头下发的东西一律当**不可信**校验一遍:形状不对就当"没有直连能力",而不是崩在半路。 */
export function coerceCreds(v: unknown): AsrCreds | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const appId = typeof o['appId'] === 'string' ? o['appId'] : ''
  const accessToken = typeof o['accessToken'] === 'string' ? o['accessToken'] : ''
  const resourceId = typeof o['resourceId'] === 'string' ? o['resourceId'] : ''
  if (!appId || !accessToken || !resourceId) return null
  const hotwords = Array.isArray(o['hotwords']) ? o['hotwords'].filter((x): x is string => typeof x === 'string') : []
  return { appId, accessToken, resourceId, hotwords }
}

/** 直连识别一段 16kHz/16-bit/mono PCM。**永不 reject** —— 结局全在 AucOutcome 的 kind 里。 */
export function transcribeDirect(creds: AsrCreds, pcm: ArrayBuffer): Promise<AucOutcome> {
  return recognizeOnce(
    {
      post,
      base64: toBase64,
      ...(DEBUG ? { log: (...a: unknown[]) => console.log('[asr]', ...a) } : {})
    },
    {
      creds: { appId: creds.appId, accessToken: creds.accessToken },
      resourceId: creds.resourceId,
      wav: pcmToWav(new Uint8Array(pcm)),
      hotwords: creds.hotwords
    }
  )
}

export interface TranscribeHost {
  /** 去电脑取一次凭据。`null` = 电脑那边关了直连、或还没配密钥。 */
  creds(): Promise<AsrCreds | null>
  /** 老路:录音走 WebSocket 传回电脑,电脑识别完把文字传回来。 */
  relay(pcm: ArrayBuffer): Promise<string>
}

/**
 * 组装给 `pushToTalk` 用的那个 `transcribe`:**直连优先,失败回落中继**。
 *
 * 保留中继不是保守 —— 它让这次改动的回退成本是零:凭据还没取到、火山那边拒了、CORS 或 CSP
 * 哪天被改坏,任何一种情况下语音都还能用,而且能拿两条路对照着查。
 *
 * 三个刻意的取舍:
 *  · **凭据只取一次,缓存在内存**。取到 `null`(电脑关了直连)也缓存 —— 否则每说一句话都
 *    去问一遍。代价是在电脑上改了那个开关要**刷新一下手机页面**才生效,这个可以解释。
 *  · **不记"上次哪条路通"**。桌面端记(`lastGoodBind`),因为它的坏窗口会持续几分钟;手机
 *    正好相反,WiFi↔蜂窝之间来回切,记住的经验下一秒就过期了 —— 每次都先试直连更对。
 *  · **鉴权失败不回落**。中继那头用的是同一份密钥,回落只是让用户多等一轮再看到同一句错。
 *    顺手把缓存清掉:他大概正要去设置里改密钥。
 */
export function makeTranscriber(host: TranscribeHost): (pcm: ArrayBuffer) => Promise<string> {
  let cached: AsrCreds | null | undefined = undefined

  return async (pcm) => {
    if (cached === undefined) {
      // 取凭据本身失败(WS 刚断等)不该让这段话消失 —— 当作"没有直连能力",走中继。
      // 也**不缓存**这次失败:下一段话该再问一次。
      try {
        cached = await host.creds()
      } catch {
        return host.relay(pcm)
      }
    }
    if (!cached) return host.relay(pcm)

    const r = await transcribeDirect(cached, pcm)
    if (r.kind === 'ok') return r.text
    // 空文本用返回空串表达 —— pushToTalk 会说"这段没识别出内容"并把音频留着。
    if (r.kind === 'empty') return ''
    if (r.kind === 'auth') {
      cached = undefined
      throw new Error(r.error)
    }
    if (!worthAnotherRoute(r.kind)) throw new Error(r.error)
    // 直连这条路当下不通 —— 电脑那条路可能通(它有一整套换出口的招)。
    return host.relay(pcm)
  }
}
