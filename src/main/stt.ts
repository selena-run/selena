// ─────────────────────────────────────────────────────────────────────────────
// 火山引擎(豆包)录音文件识别 —— **主进程这一端的传输**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 协议本身在 `@shared/asr-auc`(两端共用)。这个文件只解一个问题:**怎么把包发出去**。
//
// Why here (not the renderer): production loads the renderer via file:// under a
// strict CSP (connect-src 'self'), which forbids the outbound request AND keeps the
// API key out of the page. The main process is Node — no CSP — so the HTTP call +
// credentials both live here. The renderer only ships 16k mono PCM.
//
// (手机 PWA 是另一回事:它有自己的 origin、而火山接口原生支持 CORS,所以它**直连**火山,
//  只从这台电脑取一次凭据。见 src/mobile/src/asr.ts —— 那条路正是为了绕开下面这一整套
//  出口轮换:用户的手机网络本来就干净,不该为电脑的 VPN 买单。)
//
// 网络韧性:有些 VPN 会**间歇性黑洞掉**去 openspeech.bytedance.com 的路由(坏窗口里
// traceroute 到 VPN 内网第 3 跳之后全丢、TCP/443 直接超时,而同一时刻 baidu 正常)。
// 解药是**换出口**:macOS 的 scoped routing 让 bind 到物理网卡地址就能绕开 VPN 抢走的路由。
// 见 physicalAddresses / bindPlan;重试时逐个出口轮换。
// 复测工具:`npx electron .stt-e2e/egress.cjs 3`(各出口通不通)、
//          `npx electron .stt-e2e/auc.cjs <wav>`(接口形状与识别效果 A/B)、
//          `BIND=<en0 地址> npx electron .stt-e2e/browser-shape.cjs`(手机直连那条路的形状)。

import { request as httpsRequest } from 'https'
import { networkInterfaces } from 'os'
import { AUC_HOST, recognizeOnce, worthAnotherRoute, type AucReply, type AucTransport } from '../shared/asr-auc'
import { pcmToWav } from '../shared/wav'
import { getSttConfig, getSttCredentials } from './stt-secrets'

const DEBUG = Boolean(process.env['SELENA_DEBUG'] || process.env['SELENA_STT_DEBUG'])
function log(...a: unknown[]): void {
  if (DEBUG) console.error('[stt]', ...a)
}

export interface TranscribeOptions {
  /**
   * 覆盖这一段用的热词。不传就用设置页存的那份(getSttConfig)——渲染层通常不用管。
   * 传空数组 = 这一段明确不要热词(和"不传"不是一回事,所以下面用 `??` 而不是 `||`)。
   */
  hotwords?: string[]
}

export interface TranscribeResult {
  ok: boolean
  text: string
  error?: string
}

/** 10 分钟的兜底上限。不是产品限制(渲染层不硬停,只提醒),是防跑飞:忘了按停止的话,
 *  一小时录音会变成 100MB+ 的 base64 塞进一次 POST。 */
const MAX_PCM_BYTES = 16000 * 2 * 600
/**
 * 单次 HTTP 请求的**整体**超时。submit 要上传整段录音,长录音在慢网络上确实要几十秒,
 * 所以给得宽。
 */
const HTTP_TIMEOUT_MS = 30000
/**
 * 但**连接阶段**单独给 1.5s —— 这两个超时必须分开,不然坏窗口下的体验会崩。
 *
 * 路由被黑洞的时候 TCP 根本连不上,而整体超时是按"socket 无活动"算的,于是要白等满 30 秒
 * 才认输、再换出口重试。实测过:一次识别 33.1 秒,其中 30 秒纯粹在等一条永远连不上的连接。
 * 连接成功时实测只要一两百毫秒,所以 1.5s 是很宽的窗口 —— 到点还没连上,基本就是这条路
 * 现在不通,该立刻换下一个出口。
 */
const CONNECT_TIMEOUT_MS = 1500

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 不能当出口的网卡名前缀:
 *   utun/ipsec/ppp/tun/tap/gpd/wg —— VPN 与隧道口,绕开 VPN 就是要**不**从这里出去;
 *   feth/vmenet/bridge/awdl/llw/anpi —— 容器、虚拟机、隔空投送、内部总线,永远不是上网出口。
 * 排掉后者不是为了正确性(它们本来就会失败),是因为重试只有三次,不能让必死的候选占名额 ——
 * 实测 feth1959 是 EHOSTUNREACH,7ms 就拒,但那也是一次浪费掉的机会。
 */
const TUNNEL_IFACE = /^(utun|ipsec|ppp|tun|tap|gpd|wg|feth|vmenet|bridge|awdl|llw|anpi)/i

/**
 * 物理网卡的 IPv4 地址,给 `localAddress` 用。
 *
 * 这是「全局模式 VPN 下直连」的抓手。有些 VPN 是**路由型**的(utun 口 + 一组比 default
 * 更具体的 /1 /2 /3… 前缀,把全部流量抢过去),系统代理是关的。macOS 默认开着 scoped routing:
 * `bind()` 到某张网卡的地址之后,路由查找会被限定在那张网卡的作用域里 —— 于是 VPN 抢来的那
 * 几条路由就绕过去了。实测有效:默认出口 61.48.41.154,绑 en0 出口 123.123.41.35,两个不同
 * 的公网 IP。(Linux 上没有这条,那边得靠 SO_BINDTODEVICE;这个应用只发 macOS。)
 *
 * en* 排在前面:那通常是真正上网的那张网卡。别的(桥接、虚拟机、只连内网的第二张口)排后面
 * —— 它们经常是死路。所以只把它们当候选,靠"连不上就换下一个"筛,不做任何猜测。
 */
function physicalAddresses(): string[] {
  const en: string[] = []
  const other: string[] = []
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (!addrs || TUNNEL_IFACE.test(name)) continue
    for (const a of addrs) {
      if (a.internal || a.family !== 'IPv4') continue
      ;(name.startsWith('en') ? en : other).push(a.address)
    }
  }
  return [...en, ...other]
}

/**
 * 上一次成功时用的出口(null = 系统默认路由,也就是走 VPN;undefined = 还没有经验)。
 * 记住它是因为坏窗口会**持续几分钟**:一旦发现 VPN 那条路不通、物理口通,后面每一段都该
 * 直接从物理口开始,而不是每次都先去撞一次超时。
 */
let lastGoodBind: string | null | undefined = undefined

/** 这一次识别按什么顺序试出口:先默认(VPN),再逐个物理网卡;上次成功的提到最前面。 */
function bindPlan(): Array<string | null> {
  const plan: Array<string | null> = [null, ...physicalAddresses()]
  const i = lastGoodBind === undefined ? -1 : plan.indexOf(lastGoodBind)
  if (i > 0) {
    plan.splice(i, 1)
    plan.unshift(lastGoodBind as string | null)
  }
  return plan
}

function post(pathname: string, headers: Record<string, string>, body: string, localAddress: string | null): Promise<AucReply> {
  return new Promise((resolve) => {
    const req = httpsRequest(
      {
        host: AUC_HOST,
        port: 443,
        path: pathname,
        method: 'POST',
        // family:4 把 DNS 查询限死在 A 记录 —— 用户 VPN 无 IPv6,而 Node 的双栈探测会把
        // AAAA 那条腿一直挂到超时。
        family: 4,
        ...(localAddress ? { localAddress } : {}),
        timeout: HTTP_TIMEOUT_MS,
        headers: { 'Content-Type': 'application/json', ...headers, 'Content-Length': Buffer.byteLength(body) }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            code: String(res.headers['x-api-status-code'] ?? ''),
            message: String(res.headers['x-api-message'] ?? ''),
            logId: String(res.headers['x-tt-logid'] ?? ''),
            body: Buffer.concat(chunks).toString('utf8')
          })
        )
      }
    )
    // 连接阶段的独立超时(见 CONNECT_TIMEOUT_MS)。Node 没有现成的 connectTimeout,
    // 只能自己在拿到 socket 时判一下:还在 connecting 就起个表,连上了就撤。
    req.on('socket', (socket) => {
      if (!socket.connecting) return // 复用的连接,早就连上了
      const timer = setTimeout(() => req.destroy(new Error('连接超时')), CONNECT_TIMEOUT_MS)
      const clear = (): void => clearTimeout(timer)
      socket.once('connect', clear)
      socket.once('error', clear)
      socket.once('close', clear)
    })
    // 这几个回调必须都在:没人接的 error 就是未捕获异常崩主进程。
    req.on('timeout', () => {
      req.destroy()
      resolve({ status: 0, code: '', message: '请求超时', logId: '', body: '' })
    })
    req.on('error', (e) => resolve({ status: 0, code: '', message: e.message, logId: '', body: '' }))
    req.end(body)
  })
}

/** 绑定到某个出口的传输。base64 走 Buffer 的零拷贝视图 —— 19MB 的录音不该再复制一遍。 */
function transportVia(bind: string | null): AucTransport {
  return {
    post: (pathname, headers, body) => post(pathname, headers, body, bind),
    base64: (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
    log
  }
}

/**
 * 识别一段语音(16kHz/16-bit/mono little-endian PCM)。永不 reject —— 错误以
 * {ok:false, error} 返回。
 *
 * 重试三次,**每次换一个出口**(见 bindPlan):第一次照常走系统路由,不行就绑物理网卡地址
 * 绕开全局 VPN。因为失败的主因是 VPN 那条路被黑洞掉了 —— 同一条死路上重试三遍,退避多久
 * 都没用。鉴权错误和"这段没有语音"都不重试(前者是密钥填错了,后者是明确结论)。
 */
export async function transcribe(pcm: Buffer, opts: TranscribeOptions = {}): Promise<TranscribeResult> {
  const creds = getSttCredentials()
  if (!creds) return { ok: false, text: '', error: '还没有配置火山引擎语音密钥(设置 → 输入 → 语音输入)。' }
  if (!pcm || pcm.length < 3200) return { ok: false, text: '', error: '没有录到声音,请再说一次。' }
  const audio = pcm.length > MAX_PCM_BYTES ? pcm.subarray(0, MAX_PCM_BYTES) : pcm
  // 热词直接在主进程从配置里取 —— 渲染层一行都不用改,用户在设置页填的那几个词就生效了。
  const { resourceId, hotwords: configured } = getSttConfig()
  const hotwords = opts.hotwords ?? configured
  const input = { creds, resourceId, wav: pcmToWav(audio), hotwords }

  const plan = bindPlan()
  let lastError = ''
  for (let attempt = 1; attempt <= 3; attempt++) {
    // 出口按 plan 轮换;候选不足 3 个就绕回来重来一遍(网络是会自己恢复的)。
    const bind = plan[(attempt - 1) % plan.length] ?? null
    const r = await recognizeOnce(transportVia(bind), input)
    if (r.kind === 'ok') {
      // 成功的出口记下来 —— 坏窗口会持续几分钟,下一段别再从头撞一遍。
      lastGoodBind = bind
      return { ok: true, text: r.text }
    }
    lastError = r.error
    // 换条路也没希望的(密钥错、这段确实没有语音)立刻回,别让用户白等几轮。
    if (!worthAnotherRoute(r.kind)) return { ok: false, text: '', error: r.error }
    log('attempt', attempt, 'via', bind ?? 'default', 'failed:', r.kind, lastError)
    if (attempt < 3) await sleep(1000 * attempt)
  }
  return { ok: false, text: '', error: lastError || '连不上语音服务。录音还留着,点「重试」再试一次。' }
}
