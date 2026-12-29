// 手机远程的 HTTPS + WebSocket 服务。
//
// ⚠️ 这个模块**只在用户打开开关时才被 import**(phone-ipc.ts 里是 `await import()`)。
// 从没打开过的人不该加载 ws 的服务端代码、不该有任何定时器 —— "关掉就彻底不存在"
// 要是可验证的事实,不是修辞。
//
// 零新依赖:`node:https` + 已经在用的 `ws`(stt.ts 用的是它的客户端那一半)。
//
// ── 分工 ──────────────────────────────────────────────────────────────────────
//   phone-net.ts    纯:该绑哪儿、Host/Origin 对不对、绑失败怎么说人话
//   phone-auth.ts   纯:配对码、令牌哈希、限速
//   phone-cert.ts   证书(真跑 openssl)
//   phone-store.ts  落盘
//   这里            只做:拉起 / 拆掉 / 路由 / 把上面几层接起来
//
// ── 这一期(第 2 期)只到"认证跑通" ────────────────────────────────────────────
// WS 连上来之后目前只回 hello,业务命令是第 3 期的事。先把最难证伪的一关(证书 + 手机
// 真能连上)立住,后面全压在它上面。

import { createServer as createHttpsServer, request as httpsRequest, type Server as HttpsServer } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createSecureContext, type TLSSocket } from 'node:tls'
import { randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  claimPairingCode,
  mintDeviceId,
  mintPairingCode,
  mintToken,
  hashToken,
  newPairingState,
  pairingUrl,
  verifyToken,
  type PairingState
} from './phone-auth'
import { caFingerprint } from './phone-cert'
import {
  addressIsUp,
  checkHostWithRelay,
  checkOriginWithRelay,
  describeBindError,
  expectedOrigin,
  isLoopback,
  isRelayServername,
  primaryName,
  publicNames,
  relayCertNames,
  relayOrigins,
  relayRouteAllowed,
  remoteUrl
} from './phone-net'
// 纯模块(只 import node:crypto)—— 顶层引它不会把 electron 拉回来。
import { clearPreviewTickets, parsePreviewPath } from './preview-tickets'
import { swallow } from './swallow'
import { wireJson } from './wire-json'
import { opErrorText } from './phone-op-error'
import { AUC_ORIGIN } from '../shared/asr-auc'
import {
  BIND_ALL,
  coerceAddress,
  coerceClientMsg,
  MAX_VOICE_BYTES,
  MAX_WS_FRAME,
  REMOTE_CHANNELS,
  REMOTE_PROTO,
  type RemoteOp,
  coerceDeviceLabel,
  deviceKindFromUa,
  type PairingOffer,
  type RemoteConfig,
  type RemoteDevice,
  type RemoteRunState
} from '../shared/remote'
import { CH } from '../shared/api/channels'

/**
 * 移动端 bundle 静态根的**缺省值** —— 只有单测在用(源码树里 = `src/mobile/`)。
 *
 * ⚠️ 正式路径由 phone-ipc 经 {@link RemoteDeps.mobileDir} 传进来(`app.getAppPath()/out/mobile`),
 * **不能靠这里的 `__dirname`**:phone-ipc 是 `await import('./phone-server')` 懒加载的,打包后这个模块
 * 落在 `out/main/chunks/phone-server-*.js`,`__dirname/../mobile` 是不存在的 `out/main/mobile` ——
 * 手机拿到的永远是占位页,配不上对。二分定位到 4f9544fb(12-19):为加 plugin-host 给 main 显式写了
 * `rollupOptions.input`,chunk 从 out/main/ 挪进了 out/main/chunks/;只删 plugin-host 那行、input 仍显式写着,
 * 照样落在 chunks/ —— 起因是「显式写了 input」不是「多一个入口」。remote-probe 因此 34 条红(M1 页面上是占位页)。
 */
const DEFAULT_MOBILE_DIR = join(__dirname, '../mobile')

const MAX_BODY = 64 * 1024
/**
 * 上传一张图的字节上限(**只对 `POST /img` 生效**,不动 {@link MAX_BODY})。
 *
 * 手机那边压完通常是几百 KB(长边 1568、JPEG),8MB 是留给"没压成、原图直传"那条兜底路。
 * 再往上没意义:`images.ts` 的边车上限是 20MB,而模型收的是 base64(×1.37),
 * 8MB 的原图 base64 之后 ~10.7MB,正好卡在 agent-ipc 那道 14MB 之下。
 */
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024
const MAX_SOCKETS = 128

/**
 * `stop()` 给在场连接自己收尾的时间;到点还没走的,按原始 socket 一律掐掉。
 *
 * ⚠️ **`stop()` 必须有界。** 2026-11-30 实测:`server.close()` 等一条不肯走的连接等了一个多小时
 * (审计日志里 17:27 之后只有 remote-start、再没有 remote-stop)。而 phone-ipc 的
 * `reconcileAfterWake` 是带着 `reconciling` 锁去 await 它的 —— 一次卡住,之后每一拍网卡巡检、
 * 每一次唤醒复查都在入口被锁挡回去,换了网也永远不重签:手机直连地址进不了白名单,只能绕中继。
 * 是哪一类连接赖着没查实(`closeAllConnections` 只管 HTTP 那层登记过的;升级走的 WS、
 * 还没握完手的 TLS 都不在里面),所以这里不按类型补,而是兜底:所有进过 `'connection'` 的
 * 原始 socket 都记账,宽限期一过全部 destroy。
 */
const STOP_GRACE_MS = 2_000

/** `p` 在 `ms` 内落定了吗(落定 = true,超时 = false)。超时也不取消 `p`,只是不再等它。 */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let t: NodeJS.Timeout | undefined
  return Promise.race([
    p.then(() => true),
    new Promise<boolean>((resolve) => {
      t = setTimeout(() => resolve(false), ms)
    })
  ]).finally(() => clearTimeout(t))
}
/** WS 帧上限。业务是小 JSON;语音走二进制,单帧也不该超过这个。 */
const MAX_PAYLOAD = MAX_WS_FRAME

const SUBPROTOCOL = 'selena.v1'
const TOKEN_PREFIX = 'tok.'

/**
 * 服务端需要的一切外部能力,全部注入。
 *
 * 这样做的**唯一目的**是让这个模块不 import electron —— 于是 Host 检查、令牌校验、
 * 配对重放这些安全判断可以在纯 node 里起一个真服务器来验,不用 mock 一整个 Electron。
 * 安全代码"看着对"和"真的对"之间的差距,只有真跑才补得上。
 */
export interface RemoteDeps {
  pepper: Buffer
  /** 手机网页(out/mobile)的绝对路径。不给 = {@link DEFAULT_MOBILE_DIR}(只给单测用,见那边的注释)。 */
  mobileDir?: string
  /**
   * `relay`:中继 SNI 上给的那张叶证书(SAN 只有中继域名,见 phone-cert 的 LeafStem)。
   * 配了中继却没给它 ⇒ 中继 SNI 上落回直连那张,而直连那张不含中继域名,手机校主机名会拒掉
   * 握手。那是调用方漏传,phone-ipc 总是两张一起给。
   */
  cert: { key: string; cert: string; caPem: string; relay?: { key: string; cert: string } }
  tokenHashes(): Record<string, string>
  addDevice(device: RemoteDevice, tokenHash: string): boolean
  touchDevice(id: string): void
  deviceLabel(id: string): string
  audit(decision: string, title: string, danger?: 'normal' | 'irreversible'): void
  addPeer(peer: { id: string; send(channel: string, payload: unknown, seq: number): void; alive(): boolean }): void
  removePeer(id: string): void
  /**
   * 执行一条**白名单内**的只读操作。实现在 phone-ipc.ts —— 这个模块刻意不 import
   * tasks/butler,否则 electron 又被拉回来、纯 node 里就起不了真服务器测了。
   */
  /** 按 content-id 读一张图。id 的校验在实现里(readImageById),这里只管转发。 */
  readImage(id: string): { bytes: Buffer; mediaType: string } | null
  /**
   * 手机传上来的一张图 → 边车文件的 content-id(`<sha256>.<ext>`);存不下就 null。
   *
   * `mediaType` 是**客户端自称的**,白名单在实现里(saveImageBytes)—— 这一层只管把字节
   * 和它一起递过去,不猜、也不嗅探。
   */
  saveImage(bytes: Buffer, mediaType: string): string | null
  /**
   * 核销一张预览票 → 该给的文件字节。`rest` 是 URL 里**还没解码**的相对路径。
   *
   * 闸门整个在实现那边(phone-ipc):票的根目录 + `safeResolve`(realpath + 前缀)。
   * 放在那儿而不是这儿的原因和 `runOp` 一样 —— 这个模块不 import electron/fs-ipc,
   * 否则纯 node 里就起不了真服务器来测了。
   *
   * 异步是因为**远程引擎上的那些票**要走一次节点 RPC 才拿得到字节(§8.2 / H7)。本机那支
   * 依然是同步读盘,只是被包在 Promise 里 —— 这条路由本来就已经为上传走过 `.then`,不多一种形状。
   */
  readPreview(ticket: string, rest: string): Promise<{ bytes: Buffer; mediaType: string } | null>
  /** 此刻还在等人答的那些卡 —— 后来上线的屏幕要补投。 */
  livePrompts(): Array<{ channel: string; payload: unknown }>
  /** `after` 之后错过的广播(见 event-ring 的 `since`,尤其 `gap` 的含义)。 */
  backlogSince(after: number, channels?: ReadonlySet<string>): { entries: Array<{ seq: number; channel: string; payload: unknown }>; latest: number; gap: boolean }
  /** `deviceId` 是**服务端从令牌认出来的**,不是客户端自称的 —— 权限回答要靠它定身份。 */
  runOp(op: RemoteOp, arg: unknown, deviceId: string): Promise<unknown>
  /** 一段 16kHz/16-bit/mono PCM → 文字。实现在 phone-ipc.ts(转给主进程现成的 stt)。 */
  transcribe(pcm: Buffer): Promise<{ ok: boolean; text: string; error?: string }>
}

export interface ServerHandle {
  state: RemoteRunState
  /** 最近一次"连上了但没成"的原因 —— 设置页显示它。 */
  lastIssue?: () => string | undefined
  message?: string
  url: string
  /**
   * 此刻连着的**设备 id**(按设备去重:一台手机开两个标签页算一台)。
   *
   * 返回 id 而不是个数,是因为界面要标出"这一行是不是正连着的那台" —— 而个数只是
   * `.length`。给两个方法就等于给两处真值,那两处一定会漂移。
   */
  connectedDevices(): string[]
  mintPairing(): PairingOffer | null
  stop(): Promise<void>
  /** 吊销某台设备时把它在线的连接立刻掐掉 —— 只删记录不断线就是"看着吊销了其实还连着"。 */
  dropDevice(deviceId: string): void
}

interface Client {
  ws: WebSocket
  deviceId: string
  peerId: string
  /** 上一轮心跳之后回过 pong 吗 —— 见 {@link HEARTBEAT_MS}。 */
  alive: boolean
}

/**
 * 心跳间隔。**这条是为了让「此刻连着几台」说的是真话。**
 *
 * 手机不在时最常见的断法**不发 FIN**:iOS 挂起后台标签页、ZeroTier 掉线、人走出 Wi-Fi ——
 * 服务端这边那个 socket 就那么挂着,`close` 事件要等 TCP 自己放弃(在安静的链路上可以是
 * 十几分钟,甚至一直不来)。于是电脑上写着「手机 1」,而手机早就在兜里睡着了。
 *
 * 所以按 ws 协议级的 ping/pong 主动探:一轮没回 pong 就 terminate(不是 close ——
 * close 要等对端回四次挥手,而对端已经不在了)。
 */
const HEARTBEAT_MS = 15_000

/**
 * 响应头。移动端文档的 CSP 也在这儿 —— **刻意不在 index.html 里放一份 meta**:
 * 桌面那边要 meta 是因为它经 `file://` 加载、响应头不一定生效;移动端永远走 HTTP,
 * 头一定生效。再放一份就是又造一处会漂移的副本(全仓已经有两份 PROD_CSP 要对齐了)。
 */
function securityHeaders(origins: string[]): Record<string, string> {
  return {
    'content-security-policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      // 装到主屏要读 manifest —— 少了这条 iOS 拿不到图标和 display 模式。
      "manifest-src 'self'",
      "font-src 'self'",
      // 同源的 wss:// 理论上被 'self' 覆盖,但 WebKit 历史上并不总是这么实现 ——
      // 这里显式带上确切的 origin,不用通配的 `ws:`。
      //
      // ⚠️ **要列出全部对外名字,不能只放 primary。** 页面是从哪个名字打开的,它的 WS 就要连
      // 那个名字(`net.ts` 用的是 `location`)。只放 primary 的后果:用第二个名字打开的那台
      // 手机页面能加载、能鉴权,但 WS 被 CSP 拦掉 —— 症状是"一直连不上"而服务端一行日志都没有。
      //
      // 末尾那个 openspeech 是**手机直连火山识别语音**要用的(接口原生支持 CORS)。
      // 只放这一个确切的 host:这是整份策略里唯一一处出网,写宽了就等于把这个页面
      // 能往哪儿发数据这件事交给了以后的自己去猜。
      `connect-src 'self' ${origins.map((o) => o.replace('https://', 'wss://')).join(' ')} ${AUC_ORIGIN}`,
      "media-src 'self' blob:",
      // 会话里那些 .html 的预览 —— 手机端把它塞进一枚 iframe(见下面的 `/preview/` 路由)。
      // ⚠️ **必须显式给**:`default-src 'none'` 会一路兜到 frame-src,少了这条 iframe 压根
      // 加载不了,而控制台只有一条 CSP 违规,没人会往"父页面的策略"上想。
      "frame-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "worker-src 'self'"
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'x-frame-options': 'DENY',
    // ⚠️ `camera=(self)` 而不是 `camera=()`:配对页要扫电脑上那张二维码,而 `()` 是
    // **谁都不许**(包括本页面)—— 那样 `getUserMedia({video})` 会被浏览器直接拒掉,而报错
    // 长得像"用户没允许",能查很久。麦克风没列在这儿,走的是默认的 `self`(语音输入靠它)。
    'permissions-policy': 'camera=(self), geolocation=(), payment=(), usb=()',
    'cache-control': 'no-store'
  }
}

/**
 * 预览响应的头 —— **和 {@link securityHeaders} 是两份,不能复用**。这四条差异每一条都是
 * "写错了就一片空白、而且看不出为什么",所以逐条写明白:
 *
 * ① **CSP 换成宽松的一份。** 应用那份是 `default-src 'none'` + `script-src 'self'`,套在被
 *    预览的页面上,它那些内联 `<script>`/`<style>` 一行都不会跑 —— 而比稿那批
 *    稿子全都带内联脚本。这正是 html-preview.ts 头上那个坑的 HTTP 版本:
 *    **dev 下因为放宽过看着是好的,打包之后才坏**。
 *
 * ② **不发 `x-frame-options`。** 应用那份是 `DENY` —— 它和 `frame-ancestors` 是两套机制,
 *    一发出去连同源父页面都框不了。CSP 里给 `frame-ancestors 'self'` 才是那条有效的。
 *
 * ③ **CORP 必须是 `cross-origin`,不能是 `same-origin`。** 手机那边的 iframe 带
 *    `sandbox="allow-scripts"` 且**刻意不带 `allow-same-origin`**(带了的话页面里的脚本
 *    `localStorage.getItem` 一行就把长期令牌拿走了)—— 于是它跑在一个**不透明源**里,而
 *    `same-origin` 的 CORP 要求同源,不透明源不满足,页面里的 css/图/字体会被逐个拦掉。
 *    最坏的表现:主文档出来了、样式全没了,而 Network 面板里那些请求看着是成功的。
 *
 * ④ **`no-store` 保留。** 同 html-preview.ts:手机上下拉刷新要能看到她刚改完的那一版。
 */
function previewHeaders(): Record<string, string> {
  return {
    'content-security-policy': [
      // 被预览的稿子要能跑自己的脚本/样式/内联图 —— 这一屏的意义就是"看它真实的样子"。
      "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
      // 但**不许出网**。sandbox 的不透明源已经让它够不到我们的 API,这条挡的是另一件事:
      // 别让一个稿子里的 `fetch('https://…')` 把你屏幕上的东西发到外面去。
      "connect-src 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'"
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'cross-origin',
    'cache-control': 'no-store'
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json'
}

function send(res: ServerResponse, code: number, body: string | Buffer, headers: Record<string, string>): void {
  res.writeHead(code, headers)
  res.end(body)
}

/** 读请求体,超上限直接掐 —— 不引 body-parser,也就没有它那些意外的默认值。 */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let n = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      n += c.length
      if (n > MAX_BODY) {
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

/**
 * 读一段**二进制**请求体(上传图片那条路)。
 *
 * 和 {@link readBody} 分开写而不是加个参数:那个转 utf8、上限是给小 JSON 定的 64KB,
 * 而图片两条都不成立 —— 把它俩合并的代价是以后有人调宽 `MAX_BODY` 时,顺手把配对
 * 那个端点也一起放大了。
 *
 * 超上限**立刻 destroy**,不把剩下的字节读完再拒:那正是"我拒绝了,但内存已经吃满了"。
 */
function readBinaryBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let n = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      n += c.length
      if (n > max) {
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => resolve(null))
  })
}

/** 静态资源:限死在 `root`(手机网页的静态根)之内(同 fs-ipc 的围栏做法)。 */
function staticFile(root: string, urlPath: string): { path: string; type: string } | null {
  const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.[/\\])+/, '')
  const abs = join(root, rel)
  if (abs !== root && !abs.startsWith(root + sep)) return null
  if (!existsSync(abs)) return null
  return { path: abs, type: MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream' }
}

/**
 * 图标和 manifest 的缓存头 —— **只有这两类**从 `securityHeaders` 的 `no-store` 里放出来。
 *
 * 为什么放:`no-store` 的字面意思是"任何缓存都不许存下这份响应"。而"装到主屏"这件事,
 * iOS 恰恰是要把图标**存进书签库**(那就是一个 store)—— 装完之后网页早就关了,系统重画
 * 主屏时不会再回来取一次。`no-store` 会不会真的挡掉这一步,**我没有从 Mac 这边证到**
 * (真机上那个取图的动作不在 Safari 里,拿不到日志);但这个头对它们的安全收益是 **0** ——
 * 图标和 manifest 不含任何私密内容,能连上这个端口的人本来就能 GET 到,而对话里的图走的是
 * 上面 `/img/` 那条带鉴权的路、不经这儿。**零收益的头挡住了一件确实要"存"的事,就该去掉**,
 * 顺带省掉每次开页面重下 130KB 图标(隔着 ZeroTier 不便宜)。
 *
 * ⚠️ **只放 cache-control,不动 CORP/CSP 那几条。** 一度想把
 * `cross-origin-resource-policy` 也一起放开(万一是它挡的),但那是在没有判据的情况下削弱
 * 安全头 —— 和第五版那次"在拿不到确定判据的时刻做纠正动作"是同一个错。
 *
 * `max-age` 给 1 小时而不是 immutable:文件名没带内容哈希(`icon-192.png` 是固定名,
 * apple-touch-icon 的 `href` 也得是固定的),重做图标之后总得有个自己会过期的窗口。
 *
 * ── `assets/**` 那批(2026-08-23 加,起因是手机端要下 mermaid)────────────────────
 * 这儿原先写着"应用代码仍然走 no-store,不在这次的范围里"。手机端支持 mermaid 之后那句
 * 站不住了:一张流程图要拉 core + flowDiagram + layout + dagre ≈ 790kB,`no-store` 意味着
 * **每次开一个有图的页面都从头下一遍**(隔着 ZeroTier 是几十秒的事)。
 *
 * 放开的判据是 {@link HASHED}:文件名里带 vite 的内容哈希 ⇒ **内容一变文件名就变**,
 * 那份缓存永远不会"过期成错的",`immutable` 是它的字面真相而不是赌运气。
 * 反过来 `index.html` **必须留在 `no-store`** —— 它是唯一那个名字固定、内容会变的文件,
 * 新版本能不能顶掉旧的全靠它每次都重新取。哈希版本一旦缓存住 index.html,
 * 表现是"我明明重新构建了,手机上还是老界面",而且刷新也不管用。
 */
const HASHED = /^\/assets\/(?:[\w.-]+\/)*[\w.-]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/i

/**
 * ⚠️ **导出只为单测。** 这条判据要真跑一遍 HTTP 才验的话,得先在 `src/mobile/assets/` 底下
 * 造一个带哈希名的假文件(测试环境的静态根就是源码目录)—— 往源码树里写文件、还指望
 * afterAll 一定跑得到,比多导出一个纯函数糟得多。
 */
export function staticCache(urlPath: string): Record<string, string> {
  if (HASHED.test(urlPath)) return { 'cache-control': 'public, max-age=31536000, immutable' }
  const ext = extname(urlPath).toLowerCase()
  if (ext === '.png' || ext === '.webmanifest') return { 'cache-control': 'public, max-age=3600' }
  return {}
}

/**
 * 这类扩展名值得压。**判据是扩展名不是 MIME**:`MIME` 表里认不出的一律
 * `application/octet-stream`,而那正是"不知道是什么"——不知道就别压。
 *
 * 名单里没有 `.png`(已经是压好的,再压一遍只会变大一点点、白烧一次 CPU)。
 */
const GZIP_EXT = new Set(['.html', '.js', '.css', '.json', '.svg', '.webmanifest'])
/** 比这还小的不压:gzip 头尾 + 一次 TLS 记录的开销,把它压成"更慢的同样大"。 */
const GZIP_MIN = 2048

const gzipAsync = promisify(gzip)

/**
 * 压好的字节,键是 `路径:mtime:大小`。
 *
 * 为什么要缓存:mermaid 那个核心 chunk 是 683kB,压一次几十毫秒。**不缓存的代价不是慢,
 * 是每来一个请求就占一次 zlib 线程池**,而这是主进程 —— 手机连着的那条 WS 也在这儿。
 *
 * 键里带 mtime 和大小:重新构建之后旧条目自然失配(带哈希的文件本来就换了名字,但
 * `index.html` 这种固定名的也得跟着更新,少了 mtime 就会永远发旧的那份)。
 *
 * 满了逐出**最久没用过的**(P10,2026-10-30)。原先是满了整个 `clear()`,注释的理由是
 * 「真撑到上限说明连着重建了很多次,整盘丢掉重压比写一套 LRU 划算」—— 那条低估了 bundle
 * 的条数:out/mobile 里够格压的(GZIP_EXT 且 ≥ GZIP_MIN)实测 92 个,**重建一次**、手机把
 * 新旧两版各拉一遍就是 184 > 128,于是当前这版正在用的 92 份和旧版的一起被扔掉、全部重压。
 * 用 Map 的插入序做 LRU 只要几行,旧版的条目因为再也没人要,自然排在最前面先被逐出。
 * 另加一条总字节上限,防的是将来静态根里多出几个大文件把主进程内存撑起来。
 */
const GZIP_CACHE_MAX = 128
const GZIP_CACHE_MAX_BYTES = 32 * 1024 * 1024

/**
 * 条数 + 总字节双上限的 LRU(Map 的迭代序就是"最近一次用"的序)。
 *
 * ⚠️ **导出只为单测** —— 走 HTTP 去撑满 128 条要先往静态根里造 129 个文件。
 */
export class GzipLru {
  private readonly m = new Map<string, Buffer>()
  private total = 0
  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number
  ) {}
  get(key: string): Buffer | undefined {
    const v = this.m.get(key)
    if (v) {
      // 碰一下就挪到末尾 = 标成"刚用过"。
      this.m.delete(key)
      this.m.set(key, v)
    }
    return v
  }
  set(key: string, value: Buffer): void {
    const old = this.m.get(key)
    if (old) {
      this.total -= old.length
      this.m.delete(key)
    }
    this.m.set(key, value)
    this.total += value.length
    // 至少留住刚放进去的这一条 —— 单个超过字节上限的文件也照发,只是不会挤掉别人之后还留不住。
    while ((this.m.size > this.maxEntries || this.total > this.maxBytes) && this.m.size > 1) {
      const first = this.m.entries().next().value
      if (!first) break
      this.m.delete(first[0])
      this.total -= first[1].length
    }
  }
  has(key: string): boolean {
    return this.m.has(key)
  }
  get size(): number {
    return this.m.size
  }
  get bytes(): number {
    return this.total
  }
}

let gzipCache = new GzipLru(GZIP_CACHE_MAX, GZIP_CACHE_MAX_BYTES)

/** 单测用:让「压」那一支真的去读一次文件,而不是命中前面用例留下的缓存。 */
export function __resetGzipCacheForTest(): void {
  gzipCache = new GzipLru(GZIP_CACHE_MAX, GZIP_CACHE_MAX_BYTES)
}

/**
 * 发一份静态资源。**只有这一条路会 gzip** —— 别的响应都是几百字节的 JSON,压了是负收益。
 *
 * 异步(`promisify(gzip)` 走 zlib 的线程池)而不是 `gzipSync`:这是 Electron 的主进程,
 * 同步压 683kB 会把整个 UI 连同所有手机的 WS 一起卡住那几十毫秒。
 *
 * **永不抛** —— 调用方是 `server.on('request')` 里的同步分支,`void` 掉这个 Promise 之后
 * 一次 reject 就是 unhandledRejection(而这个模块整个是"用户打开开关才存在"的,崩在这儿
 * 只会表现成手机端某个文件偶尔取不到)。
 */
async function sendStatic(
  req: IncomingMessage,
  res: ServerResponse,
  file: { path: string; type: string },
  urlPath: string,
  H: Record<string, string>
): Promise<void> {
  const head: Record<string, string> = { ...H, 'content-type': file.type, ...staticCache(urlPath) }
  try {
    // 读文件一律异步(P10):主进程同步读一个 683kB 的 chunk,卡住的是整个 UI 加所有手机的 WS。
    // 读完之后对面可能已经走了 —— `send` 之前的那道 writableEnded/destroyed 判据照样要过。
    const gone = (): boolean => res.writableEnded || res.destroyed
    if (!GZIP_EXT.has(extname(urlPath).toLowerCase())) {
      const raw = await readFile(file.path)
      if (gone()) return
      send(res, 200, raw, head)
      return
    }
    // ⚠️ 压不压是**按请求头分的岔**,所以任何中间缓存都必须按这个头分开存 ——
    // 少了它,一个不认 gzip 的客户端可能拿到别人那份压过的字节(表现是一堆乱码)。
    head['vary'] = 'accept-encoding'
    const st = await stat(file.path)
    if (st.size < GZIP_MIN || !/\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))) {
      const raw = await readFile(file.path)
      if (gone()) return
      send(res, 200, raw, head)
      return
    }
    const key = `${file.path}:${st.mtimeMs}:${st.size}`
    let buf = gzipCache.get(key)
    if (!buf) {
      buf = await gzipAsync(await readFile(file.path))
      gzipCache.set(key, buf)
    }
    // 压完这一路是异步的,期间对面可能已经走了(手机切到后台就会断)。
    if (gone()) return
    send(res, 200, buf, { ...head, 'content-encoding': 'gzip' })
  } catch {
    if (res.writableEnded || res.destroyed) return
    send(res, 500, '', H)
  }
}

/** 第 3 期之前的占位页。也顺手证明"证书这一关过了" —— 手机上能看见它就说明 TLS 通了。 */
function placeholderPage(): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Selena</title><style>
:root{color-scheme:light dark}
body{margin:0;min-height:100svh;display:grid;place-items:center;
  font:16px/1.6 -apple-system,BlinkMacSystemFont,system-ui,"PingFang SC",sans-serif;
  padding:max(24px,env(safe-area-inset-top)) 24px max(24px,env(safe-area-inset-bottom))}
main{max-width:30em;text-align:center}
h1{font-size:1.35rem;margin:0 0 .6em}
p{margin:.5em 0;opacity:.75}
code{font-size:.9em;opacity:.6}
</style></head><body><main>
<h1>连上了 ✓</h1>
<p>证书和网络这一关已经通了。手机端界面还在做,做好之后打开这个地址就是它。</p>
<p><code id="s"></code></p>
</main><script src="./boot.js"></script></body></html>`
}

/** 占位页那一行诊断。**外链而不是 inline** —— CSP 里没有 'unsafe-inline'。 */
function bootScript(): string {
  return `document.getElementById('s').textContent =
  '安全上下文 ' + (isSecureContext ? '✓（语音可用）' : '✗（语音起不来）') + ' · ' + location.host;`
}

export async function startRemoteServer(
  config: RemoteConfig,
  ifaces: NodeJS.Dict<Array<{ address: string; family: string; internal: boolean }>>,
  deps: RemoteDeps
): Promise<ServerHandle> {
  const { address, port } = config
  /**
   * **对外名字清单**,启动时算一次就固定(理由在 phone-net 的文件头):域名在前、本机地址在后。
   * Host 白名单、Origin 白名单、CSP、二维码、证书 SAN 全部以它为准 —— 而 `address` 从这里
   * 开始**只**用来决定 socket 绑在哪儿。这两件事在这一行分道。
   */
  const names = publicNames(address, config.hostnames, ifaces)
  const url = remoteUrl(primaryName(names), port)
  /**
   * 中继名字(备用那一档)。**只进白名单,不进 `names`** —— `names` 还要当 primary、当下发给
   * 手机的第一档 `hosts`,混进去中继就和直连同时起跑了。见 RemoteConfig.relayHosts。
   */
  const relays = config.relayHosts
  /** 每个对外名字对应的 origin —— CSP 的 connect-src 要全覆盖,不能只放 primary。 */
  const origins = [...names.map((n) => expectedOrigin(n, port)), ...relayOrigins(relays, port)]
  /**
   * 中继连接上的响应头只列中继自己的 origin。上面那份 `origins` 里是全部直连名字(ZT IP、局域网
   * 域名)—— 中继单独签一张证书就是为了不把它们递给公网,不能在 CSP 里再原样还回去
   * (2026-11-07 复核抓到:证书藏住了,随便一个 401 的响应头又把它们全列了出来)。
   */
  const relayOnlyOrigins = relayOrigins(relays, port)

  const fail = (state: RemoteRunState, message: string): ServerHandle => ({
    state,
    message,
    url,
    connectedDevices: () => [],
    mintPairing: () => null,
    stop: async () => undefined,
    dropDevice: () => undefined
  })

  if (!address) return fail('error', '还没选服务地址,在下面选一个(多半是 ZeroTier 那个)。')

  // ZeroTier 没上线时这个地址压根不存在 —— 先判一次,免得拿一个 EADDRNOTAVAIL 去猜。
  if (!addressIsUp(address, ifaces)) {
    return fail('waiting-network', `${address} 现在不在这台电脑上 —— 多半是 ZeroTier 还没连上。`)
  }

  // ⚠️ 绑 0.0.0.0 且**一个对外名字都没有**时(没配域名、且一块非回环网卡都没有):绑得上,
  // 但 Host 白名单是空的 ⇒ 每个请求都 403。那是"服务在撒谎"的又一种形态,所以在这儿就拦住,
  // 而不是让人对着一屏 403 去猜。
  if (!names.length) {
    return fail('waiting-network', '这台电脑现在没有可对外服务的地址 —— 连上网络,或者在下面填一个对外域名。')
  }

  const { pepper } = deps
  const bundle = deps.cert

  const pairing: PairingState = newPairingState()
  const clients = new Map<WebSocket, Client>()

  // ⚠️ 握手失败此前是**完全不可见**的:TCP 通、TLS 一个字节都收不到,而日志里什么都没有。
  // 排查一次要几十分钟(实测)。现在每一种"连上了但没成"都留痕,设置页直接显示。
  let lastIssue: string | undefined
  const note = (why: string): void => {
    lastIssue = `${new Date().toLocaleTimeString('zh-CN')} ${why}`
    console.warn('[remote]', why)
  }

  /**
   * 中继入口收窄(2026-11-07,RS-1 / Q1)。中继是一台按 SNI 分流的 L4 透传,把这个端口推上了
   * 公网 —— 于是"从中继进来的连接"要单独对待,两件事:
   *  ① 握手时给另一张证书(SAN 只有中继域名),别把直连名字递给公网;
   *  ② 只放行 {@link relayRouteAllowed} 那几条,`request` 和 `upgrade` 两处都判;
   *  ③ 响应头里的 CSP 只列中继 origin(见 `relayOnlyOrigins`),被拒的那个 404 不带安全头。
   * 判据是 SNI 不是 Host,理由和它依赖的中继机前提都在 {@link isRelayServername}。
   */
  const relayNames = relayCertNames(relays, port)
  const relayCtx = bundle.relay && relayNames.length ? createSecureContext({ key: bundle.relay.key, cert: bundle.relay.cert }) : null
  const fromRelay = (req: IncomingMessage): boolean => isRelayServername((req.socket as TLSSocket).servername, relayNames)

  const server: HttpsServer = createHttpsServer({
    key: bundle.key,
    cert: bundle.cert,
    // 回 `undefined` = 用上面那张默认证书(Node 的 loadSNI:没给 context 就不换)。
    SNICallback: (servername, cb) => cb(null, relayCtx && isRelayServername(servername, relayNames) ? relayCtx : undefined)
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 15_000
  server.keepAliveTimeout = 30_000
  server.maxHeadersCount = 64

  // slow-loris:一堆半开连接。硬上限 + headersTimeout 两条一起。
  let sockets = 0
  /** 所有在场的原始 socket —— 只给 `stop()` 兜底掐断用,见 {@link STOP_GRACE_MS}。 */
  const rawSockets = new Set<import('node:net').Socket>()
  server.on('connection', (s: import('node:net').Socket) => {
    if (++sockets > MAX_SOCKETS) {
      // 静默 destroy 的代价:客户端看到的是"读到 0 字节"的 TLS EOF,和证书错、
      // 网络不通长得一模一样。所以宁可吵一点。
      note(`同时连接数超过 ${MAX_SOCKETS},新连接被拒`)
      s.destroy()
      sockets--
      return
    }
    s.setNoDelay(true)
    rawSockets.add(s)
    s.on('close', () => {
      sockets--
      rawSockets.delete(s)
    })
  })

  // 客户端不信任证书、TLS 版本谈不拢、握手中途放弃 —— 全从这儿出来。
  // 「手机说连不上」十有八九能在这一行里找到答案。
  server.on('tlsClientError', (err: Error & { code?: string }) => {
    note(`TLS 握手没成:${err.code ?? ''} ${err.message}`.trim())
  })
  server.on('clientError', (err: Error & { code?: string }) => {
    note(`请求没读完:${err.code ?? ''} ${err.message}`.trim())
  })

  /** 每台设备当前活着的 WebSocket。**推送发给全部**,peer 只登记一次。 */
  const liveSockets = new Map<string, Set<WebSocket>>()

  function registerSocket(peerId: string, ws: WebSocket): void {
    let set = liveSockets.get(peerId)
    if (!set) {
      set = new Set()
      liveSockets.set(peerId, set)
      deps.addPeer({
        id: peerId,
        send: (channel, payload, seq) => {
          // ⚠️ 实时转发也按 REMOTE_CHANNELS 筛。白名单原本只在断线补齐(backlogSince)生效,
          //    实时这一路是全转发 —— 任何新加的内部广播都会自动流到手机那头,实测漏出去的
          //    有 `memory:event`(全量长期记忆,手机端零消费,纯白送出门)。筛在**上 wire 的
          //    最后一步**而不是 fanout:扇出层的 Peer 抽象刻意不知道"谁能收什么"。2026-09-05 修。
          if (!REMOTE_CHANNELS.has(channel)) return
          const msg = wireJson({ t: 'ev', channel, payload, seq })
          for (const s of liveSockets.get(peerId) ?? []) if (s.readyState === s.OPEN) s.send(msg)
        },
        // 一条都不活着了才算这个 peer 死了 —— 否则一台设备的某个标签页关掉,
        // 整台设备就被扇出摘掉。
        alive: () => [...(liveSockets.get(peerId) ?? [])].some((s) => s.readyState === s.OPEN)
      })
    }
    set.add(ws)
  }

  function unregisterSocket(peerId: string, ws: WebSocket): void {
    const set = liveSockets.get(peerId)
    if (!set) return
    set.delete(ws)
    if (set.size > 0) return // 还有别的连接活着,这台设备仍在扇出里
    liveSockets.delete(peerId)
    deps.removePeer(peerId)
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD,
    // 压缩攻击者可影响的输入是内存放大的经典脚,而这些都是小 JSON。
    perMessageDeflate: false,
    // ⚠️ 只能回选 selena.v1。回选 `tok.<token>` 就把凭据写进响应头了。
    handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false)
  })

  const clientIp = (req: IncomingMessage): string => {
    // X-Forwarded-* 一律不信:直连是 ZeroTier(L3),中继是 L4 透传(只看 SNI、
    // 不碰 HTTP)—— 两条路上都没有会写这个头的反向代理,出现了就是客户端自己写的。信了就等于
    // 任何人都能伪造来源、拿到一个全新的限速桶 —— 也就是没有限速。
    // ⚠️ 中继进来的连接 remoteAddress 全是中继机那一个地址(共用一个限速桶)。眼下唯一按 IP
    // 限速的是 `/pair/claim`,而它在中继上根本不放行(relayRouteAllowed),所以这件事没有后果;
    // 以后要给中继上放行的路由加按 IP 的限速,先想清楚这一条。
    return req.socket.remoteAddress ?? '?'
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const relay = fromRelay(req)
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    // 中继上默认拒绝,放在**一切**之前(Host 白名单也在它后面)—— 以后加的新路由默认就不在中继上出现。
    // 回 404 不回 403:对公网那头,"这条路不存在"比"有这条路但不让你进"少说一句话。同一个理由,
    // 这个 404 是**光的**,不带下面那套安全头:那套头的形状(CSP 指令集、openspeech、permissions-policy)
    // 本身就认得出是谁,而一个空的 404 页面上没有任何东西要它们保护。
    if (relay && !relayRouteAllowed(req.method, path)) {
      send(res, 404, '', {})
      return
    }
    const H = securityHeaders(relay ? relayOnlyOrigins : origins)
    // Host 白名单:防 DNS rebinding。放在路由和鉴权**之前**。
    if (!checkHostWithRelay(req.headers.host, names, relays, port)) {
      send(res, 403, '', H)
      return
    }

    if (path === '/health') {
      // 内容为空 —— 隧道要健康检查,但指纹不在交易范围内。
      send(res, 200, '{"ok":true}', { ...H, 'content-type': 'application/json' })
      return
    }

    // ── 图片 ──────────────────────────────────────────────────────────────
    // 对话里的图。**必须带 Authorization** —— 而 `<img src>` 设不了请求头,所以手机端是
    // `fetch` 拿到之后转 blob URL(见 mobile/src/img.ts)。
    //
    // 为什么不走 WS:一张 300KB 的图 base64 之后 400KB,**超过 `MAX_WS_FRAME` 就会掐断
    // 整条连接**(不是丢一帧)—— 那比看不到图糟得多。
    // 为什么不用作用域 cookie(计划里原本那条):blob 这条路不需要新的凭据面,少一处要吊销的东西。
    // ── 上传一张图 ────────────────────────────────────────────────────────
    // `POST /img`,body 就是**原始字节**,`content-type` 说它是什么。回一个 content-id,
    // 手机拿着这个 id 走 `chat.send` / `butler.send`(见 shared/remote.ts 上那两条 op)。
    //
    // **为什么不把 base64 塞进 `chat.send` 的 JSON**:那是 WS 上的一帧,而一张 300KB 的图
    // base64 之后 400KB —— 超过 `MAX_WS_FRAME` 会**掐断整条连接**(下面 GET 那条为同一件事
    // 解释过一遍)。分成"先传字节、再发 id"之后,WS 上跑的还是小 JSON。
    // 顺带两个白拿的好处:内容寻址 ⇒ 同一张图重发不会再传一遍;上传和发送分开 ⇒ 你可以
    // 先选图、慢慢打字,发送那一下是即时的。
    if (path === '/img' && req.method === 'POST') {
      const auth = String(req.headers['authorization'] ?? '')
      const tok = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      const deviceId = verifyToken(tok, deps.tokenHashes(), pepper)
      if (!deviceId) {
        send(res, 401, '', H)
        return
      }
      // ⚠️ **写路径要查 Origin**(GET 那条不查:它没有副作用)。凭据是 `Authorization` 头、
      //    不是 cookie,所以跨站根本带不上 —— 这条是纵深,不是唯一防线。
      if (!checkOriginWithRelay(req.headers.origin, names, relays, port)) {
        send(res, 403, '', H)
        return
      }
      // `image/png; charset=binary` 这种带参数的形式也要认得出来 —— 认不出就是"选了图、
      // 按了发送、回一句发不了",而原因藏在一个分号后面。
      const mediaType = (String(req.headers['content-type'] ?? '').split(';')[0] ?? '').trim().toLowerCase()
      void readBinaryBody(req, MAX_UPLOAD_BYTES).then((bytes) => {
        const jsonH = { ...H, 'content-type': 'application/json; charset=utf-8' }
        if (!bytes) {
          send(res, 413, '{"error":"这张图太大了。"}', jsonH)
          return
        }
        // 存不下的两种原因(格式不认 / 字节不对)对手机是同一件事:这张图用不了。
        // 分开说没有可操作性,而"415 还是 400"只会让手机端多一条分支。
        const id = deps.saveImage(bytes, mediaType)
        if (!id) {
          send(res, 415, '{"error":"这个格式的图发不了。"}', jsonH)
          return
        }
        deps.touchDevice(deviceId)
        send(res, 200, JSON.stringify({ id }), jsonH)
      })
      return
    }

    if (path.startsWith('/img/')) {
      // 令牌走 `Authorization: Bearer` —— 不用 cookie,CSRF 结构上不成立(同 WS 那条)。
      const auth = String(req.headers['authorization'] ?? '')
      const tok = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      if (!verifyToken(tok, deps.tokenHashes(), pepper)) {
        send(res, 401, '', H)
        return
      }
      const got = deps.readImage(decodeURIComponent(path.slice(5)))
      if (!got) {
        send(res, 404, '', H)
        return
      }
      send(res, 200, got.bytes, {
        ...H,
        'content-type': got.mediaType,
        // 内容寻址(id 是 sha256),所以可以放心长缓存;`private` 是因为它是你的对话内容。
        'cache-control': 'private, max-age=86400, immutable'
      })
      return
    }

    // ── HTML 预览 ─────────────────────────────────────────────────────────
    // `/preview/<票>/<相对路径>`。**这条路没有 Authorization** —— iframe 和它的子资源都设
    // 不了请求头(`/img/` 头上为同一件事解释过一遍),所以凭据就是 URL 里那张票:随机、
    // 五分钟、只覆盖一个根目录,签发走 WS(那儿有令牌)。判定不在这儿:票 → 真实文件
    // 由 `deps.readPreview` 说了算(它在 main 侧,能 import fs;这个模块刻意不 import
    // electron,见 RemoteDeps 上的注释)。
    if (path.startsWith('/preview/')) {
      // 预览是"看",不该有任何别的动词。
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(res, 405, '', previewHeaders())
        return
      }
      const parsed = parsePreviewPath(path)
      if (!parsed) {
        send(res, 404, '', previewHeaders())
        return
      }
      // 远程引擎上的票要走一次节点 RPC ⇒ 这一步是异步的(见 `RemoteDeps.readPreview`)。
      // `.catch` 不能省:RPC 抛出去的话这条请求就永远挂着,而挂着的表现和"图很大在转"
      // 一模一样 —— 手机上永远转不完,比 404 难查得多。
      // 对外仍是 404(理由见下),但**本机日志里要分得出**「票过期」(回 null,常态)和
      // 「RPC 炸了」(抛,异常)—— 后者不留痕的话,手机上的 404 就永远查不到是哪一种。
      void deps
        .readPreview(parsed.ticket, parsed.rest)
        .catch(swallow('remote:preview-read', null))
        .then((got) => {
          if (!got) {
            // 票过期 / 越界 / 文件没了 / 那台引擎够不着 —— **一律 404,不分开说**。分开说
            // 等于给网络那头一个探测文件系统的口子(「这个路径存不存在」本身就是信息)。
            send(res, 404, '', previewHeaders())
            return
          }
          send(res, 200, req.method === 'HEAD' ? '' : got.bytes, { ...previewHeaders(), 'content-type': got.mediaType })
        })
      return
    }

    // ── 「我这张令牌还认不认」─────────────────────────────────────────────────
    // 存在的**唯一**理由:WebSocket 握手被 401 拒掉时,浏览器里看到的是
    // `CloseEvent{code:1006}` —— 和"网线断了""电脑睡了"一模一样,HTTP 状态码规范上就
    // **不暴露给页面**。于是一台已经被吊销的手机会永远退避重连,屏幕上只写「断开了」。
    // 手机端拿这条路把那两件事分开:401 = 别再试了,回配对页;连不上 = 继续退避。
    //
    // 不额外限速:暴露面和 `/img/` 完全一样(一个 256 位随机令牌的 Bearer 校验),
    // 猜不出来;而**被吊销的手机重连时必须每次都问得到**,给它上限速等于自己造一个
    // "有时候判不出来"的分支。
    if (path === '/auth/check') {
      const auth = String(req.headers['authorization'] ?? '')
      const tok = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      const deviceId = verifyToken(tok, deps.tokenHashes(), pepper)
      if (!deviceId) {
        send(res, 401, '', H)
        return
      }
      // 刻意**不** touchDevice:这只是一次"还认不认"的问询,不是这台设备在办事 ——
      // 拿它去更新「最近一次在线」会让一台在兜里反复重连的手机看着像一直在用。
      send(res, 200, '{"ok":true}', { ...H, 'content-type': 'application/json' })
      return
    }

    // CA 证书下载。手机第一次来的时候证书还没被信任,Safari 会先弹警告页,点过去就能下。
    if (path === '/ca.crt') {
      send(res, 200, bundle.caPem, {
        ...H,
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="selena-ca.crt"'
      })
      return
    }

    if (path === '/pair/claim') {
      if (req.method !== 'POST') {
        send(res, 405, '', H)
        return
      }
      void handleClaim(req, res, H)
      return
    }

    if (path === '/boot.js') {
      send(res, 200, bootScript(), { ...H, 'content-type': 'text/javascript; charset=utf-8' })
      return
    }

    const file = staticFile(deps.mobileDir ?? DEFAULT_MOBILE_DIR, path)
    if (file) {
      // `void`:`sendStatic` 自己吞掉所有异常(见它头上那段),这儿不需要 catch。
      void sendStatic(req, res, file, path, H)
      return
    }
    if (path === '/') {
      send(res, 200, placeholderPage(), { ...H, 'content-type': 'text/html; charset=utf-8' })
      return
    }
    send(res, 404, '', H)
  })

  async function handleClaim(req: IncomingMessage, res: ServerResponse, H: Record<string, string>): Promise<void> {
    const json = (code: number, body: unknown): void =>
      send(res, code, wireJson(body), { ...H, 'content-type': 'application/json; charset=utf-8' })

    const raw = await readBody(req)
    if (raw === null) {
      json(413, { error: '请求太大了。' })
      return
    }
    let parsed: Record<string, unknown> = {}
    try {
      const o: unknown = JSON.parse(raw)
      if (o && typeof o === 'object') parsed = o as Record<string, unknown>
    } catch {
      /* 下面按"码不对"处理 */
    }

    const ip = clientIp(req)
    const result = claimPairingCode(pairing, parsed['code'], ip, Date.now())
    if (!result.ok) {
      if (result.reason === 'locked') {
        deps.audit('remote-pair-lockout', '反复配对失败,已暂停', 'irreversible')
        json(429, { error: '尝试太多次了,过一会儿再试。' })
        return
      }
      deps.audit('remote-pair-fail', '配对码不对或已过期')
      // no-offer 回 404:没有生成过码时,这个端点等于不存在,没什么好探的。
      json(result.reason === 'no-offer' ? 404 : 400, { error: '配对码不对或已过期,请在电脑上重新生成。' })
      return
    }

    const token = mintToken(randomBytes)
    const device = {
      id: mintDeviceId(randomBytes),
      label: coerceDeviceLabel(parsed['label']),
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      kind: deviceKindFromUa(req.headers['user-agent'])
    }
    if (!deps.addDevice(device, hashToken(token, pepper))) {
      json(507, { error: '配对过的手机太多了,先在电脑上吊销几台。' })
      return
    }
    deps.audit('remote-paired', `新设备已配对:${device.label}`)
    // ★ 明文令牌只在这一次响应里出现过,之后哪儿都没有(我们只存哈希)。
    //
    // `hosts` 是给**原生客户端**的候选地址种子(之后由 `welcome.hosts` 持续刷新,见那儿的注释)。
    // ⚠️ 它不是秘密:这几个名字已经印在配对二维码里、也写在证书 SAN 里。而且走到这一行时
    //    配对码已经核过了 —— 猜不出码的人根本到不了这儿。
    json(200, { token, deviceId: device.id, hosts: names, relayHosts: relays })
  }

  // ── WebSocket 升级 ─────────────────────────────────────────────────────────
  // 鉴权在 `upgrade` 里做完再 handleUpgrade —— 没过就连 WebSocket 对象都不创建。
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const deny = (code: number, reason: string): void => {
      socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n\r\n`)
      socket.destroy()
    }
    const path = (req.url ?? '').split('?')[0] ?? ''
    // 中继判在前:今天升级路径只有 `/ws`,这一行看着多余 —— 它防的是以后加第二条升级路径时
    // 忘了中继(同 request 那边的默认拒绝)。
    if (fromRelay(req) && !relayRouteAllowed(req.method, path, true)) return deny(404, 'Not Found')
    if (path !== '/ws') return deny(404, 'Not Found')
    if (!checkHostWithRelay(req.headers.host, names, relays, port)) return deny(403, 'Forbidden')
    if (!checkOriginWithRelay(req.headers.origin, names, relays, port)) return deny(403, 'Forbidden')

    // 浏览器改不了 upgrade 的请求头,所以令牌走 subprotocol —— 它是**头**,不进 URL,
    // 也就不会落进任何反向代理的访问日志(query 参数那条路正是因此被否掉的)。
    const offered = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((s) => s.trim())
    const token = offered.find((p) => p.startsWith(TOKEN_PREFIX))?.slice(TOKEN_PREFIX.length) ?? ''
    const deviceId = verifyToken(token, deps.tokenHashes(), pepper)
    if (!deviceId) return deny(401, 'Unauthorized')

    wss.handleUpgrade(req, socket, head, (ws) => {
      const peerId = `r:${deviceId}`
      clients.set(ws, { ws, deviceId, peerId, alive: true })
      // 协议级的 pong 是**网络栈**回的,不需要页面里的 JS 活着 —— 正好:我们要探的是
      // "这条连接还通不通",不是"那个标签页醒着没有"。
      ws.on('pong', () => {
        const c = clients.get(ws)
        if (c) c.alive = true
      })
      deps.touchDevice(deviceId)
      // ⚠️ peer 按**设备身份**登记(刷新页面不算换人),而一台设备可能同时有**好几条**连接
      // (两个 Safari 标签页;e2e 里也会临时另开一条)。所以这里登记的是"这台设备"这个 peer,
      // 推送时**发给它当前所有活着的 socket**;摘除也只在最后一条断掉时才做。
      //
      // 原来是"一条连接一次 addPeer / 一次 removePeer",而 id 相同 ⇒ 后来的顶掉先来的、
      // 后来的一关就把整台设备从扇出里摘了:手机还连着,却再也收不到任何推送,一点声响都没有
      // (2026-08-03 被 e2e 抓到 —— 另开一条连接测越权之后,后面那条"桌面发一句手机收得到"
      // 就再也不成立了)。
      const label = deps.deviceLabel(deviceId)
      const reply = (m: unknown): void => {
        if (ws.readyState === ws.OPEN) ws.send(wireJson(m))
      }
      // `hosts` 给原生客户端刷新它的候选地址名单(赛马用)—— 见 remote.ts 上 welcome 那段。
      // 网页端拿到也用不了(它只连得上地址栏那一个 origin),无害。
      // `relayHosts` 同理,原生端放进赛马第二档;**空数组也照发** —— 那是"中继被删了"的信号,
      // 不发的话手机上那份旧的永远清不掉。
      reply({ t: 'welcome', proto: REMOTE_PROTO, device: label, seq: deps.backlogSince(0).latest, hosts: names, relayHosts: relays })

      // ⚠️ **补齐和实时之间不能交叉。** `applyEvent` 不幂等(重放一条 tool start 会多一张卡),
      // 而"先接进扇出再补历史"必然让两者交错。所以这条连接**要等 `hello` 说出游标、把该补的
      // 补完,才接进扇出** —— `resumed` 就是那个交接点。
      //
      // 兜底:2 秒还没说 hello 就直接上线(不说 hello 的客户端不该收不到任何推送;
      // 它只是拿不到补齐,而那本来也是它自己没要)。
      let online = false
      const goOnline = (): void => {
        if (online || ws.readyState !== ws.OPEN) return
        online = true
        registerSocket(peerId, ws)
      }
      const onlineFallback = setTimeout(goOnline, 2000)

      // 一条连接同时只有一段录音 —— 归属由 begin/end 之间的位置决定,所以二进制帧不带 id。
      let voice: { id: string; chunks: Buffer[]; bytes: number; overflow: boolean } | null = null

      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          if (!voice) return // 没在录音时来的二进制:丢掉(不猜它想干嘛)
          const b = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
          // 超上限就**停止累积但继续接**,end 时如实说"太长了" —— 直接断连的话
          // 用户看到的是"语音坏了",而真相是他忘了松手。
          if (voice.bytes + b.length > MAX_VOICE_BYTES) {
            voice.overflow = true
            return
          }
          voice.chunks.push(b)
          voice.bytes += b.length
          return
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(String(data))
        } catch {
          return
        }
        const msg = coerceClientMsg(parsed)
        if (!msg) return // 形状不对一律不理(fail closed,不猜)
        if (msg.t === 'hello') {
          clearTimeout(onlineFallback)
          if (online) return // 重复 hello:忽略(第二次补齐会重复画)
          // **首连不铺历史**:环里那点尾巴拼不出一段完整对话,补了反而是半截 ——
          // 历史归冷底稿(chat.open)。这条规则属于这里,不属于事件环。
          const since = msg.since ?? 0
          const { entries, latest, gap } = since ? deps.backlogSince(since, REMOTE_CHANNELS) : { entries: [], latest: deps.backlogSince(0).latest, gap: false }
          for (const e of entries) reply({ t: 'ev', channel: e.channel, payload: e.payload, seq: e.seq })
          // 还在等人答的卡:补投一份。agent 可能在这台手机连上来之前就已经卡在那儿了,
          // 只推"之后发生的事"的话它永远等不到 —— 而界面上什么异常都没有。
          // (界面按 requestId 去重,所以和上面回放来的那份重了也无妨。)
          for (const p of deps.livePrompts()) reply({ t: 'ev', channel: p.channel, payload: p.payload, seq: latest })
          reply({ t: 'resumed', seq: latest, gap, count: entries.length })
          goOnline()
          return
        }
        if (msg.t === CH.ping) return reply({ t: 'pong', id: msg.id })
        if (msg.t === 'voice-begin') {
          voice = { id: msg.id, chunks: [], bytes: 0, overflow: false }
          return
        }
        if (msg.t === 'voice-end') {
          const v = voice
          voice = null
          if (!v || v.id !== msg.id) return reply({ t: 'res', id: msg.id, ok: false, error: '这段录音没对上。' })
          if (v.overflow) return reply({ t: 'res', id: msg.id, ok: false, error: '这段录音太长了,分几次说。' })
          if (v.bytes < 3200) return reply({ t: 'res', id: msg.id, ok: false, error: '太短了,没录到东西。' })
          deps.touchDevice(deviceId)
          deps
            .transcribe(Buffer.concat(v.chunks))
            .then((r) =>
              reply(r.ok ? { t: 'res', id: msg.id, ok: true, data: { text: r.text } } : { t: 'res', id: msg.id, ok: false, error: r.error ?? '没识别出来。' })
            )
            .catch(() => reply({ t: 'res', id: msg.id, ok: false, error: '识别没跑成。' }))
          return
        }
        if (msg.t !== 'req') return
        deps.touchDevice(deviceId)
        deps
          .runOp(msg.op, msg.arg, deviceId)
          .then((data) => reply({ t: 'res', id: msg.id, ok: true, data }))
          // 只有 phone-ops 自己写的那些话(`OpRefusal`)原样回;别的异常原文可能带着路径/
          // 内部结构,不该过网,一律换成兜底那句。理由见 phone-op-error.ts 文件头。
          .catch((err: unknown) => reply({ t: 'res', id: msg.id, ok: false, error: opErrorText(err) }))
      })

      ws.on('close', () => {
        clearTimeout(onlineFallback)
        voice = null // 断线就把半截录音丢掉,别让它挂在内存里
        clients.delete(ws)
        unregisterSocket(peerId, ws)
      })
      ws.on('error', () => {
        clients.delete(ws)
        unregisterSocket(peerId, ws)
      })
    })
  })

  // ── 绑定 ───────────────────────────────────────────────────────────────────
  const bound = await new Promise<{ ok: true } | { ok: false; err: unknown }>((resolve) => {
    const onError = (err: unknown): void => resolve({ ok: false, err })
    server.once('error', onError)
    server.listen(port, address, () => {
      server.off('error', onError)
      resolve({ ok: true })
    })
  })

  /**
   * 绑上了 ≠ 连得上 —— 所以真发一个请求给自己。
   *
   * ⚠️ 这一条是排查一次真事故之后加的。macOS 的**应用防火墙**(系统设置 → 网络 → 防火墙)
   * 拦掉一个 app 的入站连接时:回环照常工作,而**任何非回环地址上的连接全部收不到**
   * (accept 得到 socket,但它没有对端,读就是 ENOTCONN / 对端 RST)。此时 `listen()` 成功、
   * 端口也在 LISTEN,界面于是显示「✅ 正在服务」—— 而手机怎么都连不上。
   * 那是这个功能最坏的一种失效:**它在撒谎**。
   *
   * 实测矩阵(macOS 26):Electron 绑回环 ✓、绑 WiFi ✗、绑 ZeroTier ✗;同样的代码用系统
   * 的 `node` 跑则三个全 ✓ —— 因为 `socketfilterfw --listapps` 里 node 是
   * `Allow incoming connections`,而那个 Electron 是 `Block incoming connections`
   * (用户点过一次「拒绝」)。**别再怀疑「隐私与安全性 → 本地网络」,实测改它没用。**
   * 所以判据只能是"真连一次"。
   */
  async function selfCheck(): Promise<string | null> {
    if (isLoopback(address)) return null // 回环豁免这条权限,自检没有意义
    /**
     * 绑 0.0.0.0 时**不能拿 `0.0.0.0` 去连自己**:那个地址连得上(内核当本机),但
     * ① 发出去的 Host 头是 `0.0.0.0:<port>`,不在白名单里 ⇒ 拿到 403 而不是 200,自检会
     *    报一个和防火墙毫无关系的假故障;② 证书 SAN 里也没有它 ⇒ TLS 先挂。
     * 所以挑清单里第一个 IP 形态的名字 —— 它一定是本机某块网卡的地址,SAN 和白名单都覆盖了。
     */
    const host = address === BIND_ALL ? names.find((n) => coerceAddress(n) && !isLoopback(n)) : address
    // 一个非回环地址都没有 ⇒ 没有"入站"这回事可测。跳过,而不是报一个测不出来的故障。
    if (!host) return null
    return new Promise<string | null>((resolve) => {
      const req = httpsRequest(
        { host, port, path: '/health', ca: bundle.caPem, timeout: 4000 },
        (res) => {
          res.resume()
          resolve(res.statusCode === 200 ? null : `自检拿到 HTTP ${res.statusCode}`)
        }
      )
      req.on('timeout', () => {
        req.destroy()
        resolve('自检连不上(超时)')
      })
      req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message))
      req.end()
    })
  }

  if (!bound.ok) {
    const d = describeBindError(bound.err, address)
    try {
      server.close()
    } catch {
      /* 没绑上,关不关都行 */
    }
    return fail(d.state, d.message)
  }

  /**
   * 自检不通过**不拆服务** —— 这是想清楚之后改的。
   *
   * 自检测的是"我能不能连上我自己",而手机连进来走的是**另一条路**(自连是本机路由,
   * 手机是真正的网卡入站)。macOS 完全可能挡出站却放行入站。拿一次自连失败就把服务器
   * 拆掉,等于可能亲手毁掉一个本来能用的服务 —— 而手机才是真正的裁判。
   *
   * 所以:照常 running,把自检结果作为**警告**摆在设置页第一屏。宁可让人多试一次手机,
   * 也不要替他判死刑。
   */
  const selfIssue = await selfCheck()
  if (selfIssue) {
    const blocked = selfIssue === 'ENOTCONN' || selfIssue === 'ECONNRESET' || selfIssue === 'EPIPE'
    // ⚠️ 指向 **网络 → 防火墙**,不是「隐私与安全性 → 本地网络」。
    // 这两个面板长得像、名字也像,但管的是两回事,而拦掉入站连接的是前者:
    // macOS 的**应用防火墙**会弹「是否允许 X 接受传入网络连接?」,点一次拒绝就
    // 永久记成 `Block incoming connections`(命令行 `socketfilterfw --listapps` 看得到)。
    // 「本地网络」那一条我实测过,改它没有任何作用 —— 别再把人往那儿指(排查一次花了几小时)。
    // 另注:ad-hoc 签名的 app **不被自动放行**(防火墙只自动放行"由可信机构签名"的),
    // 而且在 MDM 托管的 Mac 上连提示都不弹、命令行也改不了 —— 只能在图形界面里手动加。
    note(
      blocked && process.platform === 'darwin'
        ? `自检没通过(${selfIssue}):多半是 macOS 的**应用防火墙**挡了入站连接。` +
          '到 系统设置 → 网络 → 防火墙 → 选项…,把 Selena 改成「允许传入连接」' +
          '(名单里没有它就点「+」手动加 —— ad-hoc 签名的 app 不会被自动放行)。' +
          '服务照常开着,可以先拿手机试一下。'
        : `自检没通过(${selfIssue})。服务照常开着,先拿手机试试。`
    )
  }

  deps.audit('remote-start', `手机远程已开启(${url})`)

  /**
   * 心跳:一轮没回 pong 的连接直接掐掉(为什么必须有它,见 {@link HEARTBEAT_MS})。
   *
   * ⚠️ `terminate()` 而不是 `close()` —— 对端已经不在了,close 要等它回挥手,而这条 socket
   * 只要还留在 `clients` 里,「此刻连着几台」就还在说谎。
   *
   * 起在这儿(绑定成功之后)而不是上面:绑不上时会提前 `return fail(...)`,那条路上没人
   * 会来清这个定时器。
   */
  const heartbeat = setInterval(() => {
    for (const [ws, c] of clients) {
      if (!c.alive) {
        clients.delete(ws)
        unregisterSocket(c.peerId, ws)
        try {
          ws.terminate()
        } catch {
          /* 已经烂了 */
        }
        continue
      }
      c.alive = false
      try {
        ws.ping()
      } catch {
        /* 发不出去 = 下一轮就会被上面那段收掉 */
      }
    }
  }, HEARTBEAT_MS)

  return {
    state: 'running',
    url,
    lastIssue: () => lastIssue,
    // ⚠️ 去重到**设备**,不是 socket。一台手机可能同时有好几条连接(两个 Safari 标签页;
    // e2e 里也会临时另开一条),而界面上那句话是「几台手机连着」—— 拿 socket 数去回答它,
    // 一台手机就能显示成「手机 3」。
    connectedDevices: () => Array.from(new Set(Array.from(clients.values(), (c) => c.deviceId))),
    mintPairing: () => {
      const { code, expiresAt } = mintPairingCode(pairing, Date.now(), randomBytes)
      deps.audit('remote-pair-offer', '生成了配对二维码')
      // ★ 审计里绝不记码本身,连前缀都不记。
      // 指纹现算 —— 一张证书一次 SHA-256,几十微秒,没必要为它在 CertBundle 上开字段
      // (那条路要穿过 ensureCert / certInfo / 测试里所有手搓的 bundle,收益为零)。
      return { url: pairingUrl(url, code, caFingerprint(bundle.caPem)), code, expiresAt: new Date(expiresAt).toISOString() }
    },
    dropDevice: (deviceId) => {
      for (const [ws, c] of clients) {
        if (c.deviceId === deviceId) {
          unregisterSocket(c.peerId, ws)
          clients.delete(ws)
          try {
            ws.close(4001, 'revoked')
          } catch {
            /* 已经断了 */
          }
        }
      }
    },
    stop: async () => {
      clearInterval(heartbeat)
      // 票是进程内的,不该活过一次"关掉远程" —— 否则关掉再打开,上一次那几张还能读五分钟。
      clearPreviewTickets()
      for (const [ws, c] of clients) {
        unregisterSocket(c.peerId, ws)
        try {
          ws.close(1001, 'stopped')
        } catch {
          /* ignore */
        }
        clients.delete(ws)
      }
      wss.close()
      // ⚠️ `server.close()` 只是停止接受新连接,**会一直等已有连接自己结束**。
      // 浏览器的 keep-alive 连接能挂 30 秒甚至更久 —— 那期间"关掉开关"看起来就是卡住,
      // 而端口还在。所以先把在场的连接全掐掉,再 close。
      server.closeAllConnections?.()
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      // 先礼后兵:正常情况上面几行已经让它在几十毫秒内关完;宽限期过了还有连接在,就逐条 destroy。
      // 第二段等待也封顶 —— 监听已经停了,剩下的只是"等计数归零"这个回调,不值得为它再卡一次。
      if (!(await settlesWithin(closed, STOP_GRACE_MS))) {
        note(`关服务时还有 ${rawSockets.size} 条连接没走,已强制断开`)
        for (const s of rawSockets) s.destroy()
        await settlesWithin(closed, 1_000)
      }
      deps.audit('remote-stop', '手机远程已关闭')
    }
  }
}
