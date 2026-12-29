// Web Push —— 往手机上推一条通知。**手写,不引 web-push 包。**
//
// 为什么不引:那个包会带进 http_ece / jws / asn1 一串传递依赖,而我们要的东西 node:crypto
// 全都有(P-256 ECDH、HKDF、AES-128-GCM、ES256 签名)。这个文件 200 行、零依赖、能被 CLI
// 直接跑 —— 最后那条尤其要紧:验"苹果到底收不收"这件事不该先起一个 Electron。
//
// ⚠️ **刻意不 import electron。** 密钥的落盘在 phone-store.ts(safeStorage 加密,和 pepper
//    同一个范式),这儿只做纯计算和一次 HTTPS 请求。
//
// 两份 RFC,分工别记混:
//  · **RFC 8292(VAPID)** = "我是谁" —— 一个 ES256 签名的 JWT,证明这条推送来自我们这台机器。
//    它进 `Authorization` 头。没有它,苹果直接 401。
//  · **RFC 8291(内容加密)** = "内容只有那台手机能读" —— push service(苹果的服务器)是
//    中间人,规范要求正文对它不可读。加密用的是**订阅里那两个值**(`p256dh` / `auth`),
//    它们由手机上的浏览器生成、我们只拿到公开的一半。
//
// 也就是说:VAPID 错 → 401/403;加密错 → 苹果照样 200(它根本不看正文),而**手机上什么都
// 不会弹** —— 后一种失败是静默的,这是这个文件最容易踩的坑,所以 sendPush 的返回值里带上了
// 足够诊断的东西。

import { createECDH, createHmac, createPrivateKey, createCipheriv, randomBytes, sign as cryptoSign } from 'node:crypto'
import { request as httpsRequest } from 'node:https'

// ── base64url ────────────────────────────────────────────────────────────────

export function b64url(b: Buffer): string {
  return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function unb64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

// ── VAPID 密钥 ───────────────────────────────────────────────────────────────

export interface VapidKeys {
  /** base64url 的**未压缩** EC 点(0x04 || X || Y,65 字节)—— 这就是手机 subscribe 时要的 `applicationServerKey`。 */
  publicKey: string
  /** base64url 的私钥标量 d(32 字节)。**这是机密**,落盘要走 safeStorage。 */
  privateKey: string
}

/**
 * 生成一对 VAPID 密钥。
 *
 * ⚠️ 生成之后**必须持久化**:公钥是订阅的一部分,换了公钥,已有的订阅**全部失效**
 * (苹果会用 401 拒掉用新密钥签的请求)。所以它属于"装一次就不该再变"的东西,
 * 和 pepper 不同 —— pepper 轮换只是让旧令牌失效,而这个轮换会让所有手机静默收不到推送。
 */
export function mintVapidKeys(): VapidKeys {
  // 用 ECDH 只是为了拿一对 P-256 密钥 —— 它的 `getPublicKey()` 直接给未压缩点,
  // 省掉从 SPKI/JWK 里拼 0x04||X||Y 那一步。
  const ec = createECDH('prime256v1')
  ec.generateKeys()
  return { publicKey: b64url(ec.getPublicKey()), privateKey: b64url(ec.getPrivateKey()) }
}

/** 私钥标量(32B raw)→ node 的 KeyObject。走 JWK,省掉手搓 DER。 */
function privateKeyObject(keys: VapidKeys): ReturnType<typeof createPrivateKey> {
  const pub = unb64url(keys.publicKey)
  // 未压缩点:第一个字节是 0x04,后面 X(32)、Y(32)。
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error(`VAPID 公钥形状不对(${pub.length} 字节,首字节 0x${pub[0]?.toString(16)})—— 该是 65 字节的未压缩点`)
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64url(pub.subarray(1, 33)),
      y: b64url(pub.subarray(33, 65)),
      d: keys.privateKey
    },
    format: 'jwk'
  })
}

/**
 * `Authorization` 头的值(RFC 8292 的 vapid 方案)。
 *
 * `aud` 是**推送端点的源**,不是整条 URL —— 给整条会被苹果 400,而那条错误信息里不会告诉你
 * 是这个原因。
 *
 * `sub` 是"这条推送出问题时联系谁",规范要求 `mailto:` 或 `https:`。苹果会校验它的**形状**
 * (不校验能不能收到信),所以别填 `.invalid` 之类的假域名。
 */
export function vapidAuthHeader(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): string {
  const aud = new URL(endpoint).origin
  const header = b64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  // 12 小时。规范的上限是 24 小时,留一半余量:这台机器的钟可能比苹果快一点,
  // 而 `exp` 超上限同样是 400。
  const exp = Math.floor(now / 1000) + 12 * 3600
  const claims = b64url(Buffer.from(JSON.stringify({ aud, exp, sub: subject })))
  const signingInput = `${header}.${claims}`
  // ⚠️ **`dsaEncoding: 'ieee-p1363'` 不能省。** node 默认给 DER 包着的签名(0x30 …),
  //    而 JWS 的 ES256 要的是**裸的 r||s(64 字节)**。用默认值的话:签名长度不对、
  //    苹果 401,而报错只会说 token 无效 —— 从那句话反推不到这一行。
  const sig = cryptoSign('sha256', Buffer.from(signingInput), { key: privateKeyObject(keys), dsaEncoding: 'ieee-p1363' })
  return `vapid t=${signingInput}.${b64url(sig)}, k=${keys.publicKey}`
}

// ── 内容加密(RFC 8291,aes128gcm)────────────────────────────────────────────

/** 手机 subscribe 之后交上来的那份东西。`keys` 里两个值都由手机上的浏览器生成。 */
export interface PushSubscription {
  endpoint: string
  keys: {
    /** 手机的公钥,未压缩点(65B)的 base64url。 */
    p256dh: string
    /** 16 字节的共享 secret 的 base64url。 */
    auth: string
  }
}

/** HKDF 的一次 extract+expand(输出永远 ≤32B,所以 expand 只需一轮)。 */
function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, len: number): Buffer {
  const prk = createHmac('sha256', salt).update(ikm).digest()
  const out = createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest()
  return out.subarray(0, len)
}

/**
 * 把正文加密成 `aes128gcm` 的一整个消息体。
 *
 * 这里每一步的顺序和字节都由 RFC 8291 §3.1 钉死,**没有一处是可以"看着差不多"的** ——
 * 错一个字节的结果是:苹果 200(它不看正文)、手机上静默什么都不弹。所以逐块标了出处。
 */
export function encryptPayload(sub: PushSubscription, payload: string, inject?: { salt: Buffer; asPrivate: Buffer }): Buffer {
  const uaPublic = unb64url(sub.keys.p256dh)
  const authSecret = unb64url(sub.keys.auth)
  if (uaPublic.length !== 65) throw new Error(`订阅里的 p256dh 该是 65 字节,拿到 ${uaPublic.length}`)
  if (authSecret.length !== 16) throw new Error(`订阅里的 auth 该是 16 字节,拿到 ${authSecret.length}`)

  // 每条推送一对**临时**密钥(as = application server)。复用它就等于让两条推送共享 CEK。
  //
  // `inject` 只给测试用(同 `getPepper(mint)` 那个范式):这一整段的输出**每次都不一样**,
  // 不能注入随机源的话,能断言的就只剩"长度对不对" —— 而这里最容易错的恰恰是**字节顺序**。
  const as = createECDH('prime256v1')
  if (inject) as.setPrivateKey(inject.asPrivate)
  else as.generateKeys()
  const asPublic = as.getPublicKey()
  const ecdhSecret = as.computeSecret(uaPublic)

  const salt = inject?.salt ?? randomBytes(16)

  // ① IKM:用 auth_secret 当 salt,把 ECDH 结果拉伸一次。
  //    key_info = "WebPush: info" || 0x00 || ua_public || as_public —— **两个公钥的顺序不能反**。
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info'), Buffer.from([0]), uaPublic, asPublic])
  const ikm = hkdf(authSecret, ecdhSecret, keyInfo, 32)

  // ② 从 IKM 派生 CEK(16B)和 nonce(12B)。两个 info 串结尾都有一个 0x00。
  const cek = hkdf(salt, ikm, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0])]), 16)
  const nonce = hkdf(salt, ikm, Buffer.concat([Buffer.from('Content-Encoding: nonce'), Buffer.from([0])]), 12)

  // ③ 正文后面跟一个 **0x02** 的分隔符(表示"这是最后一个记录")。
  //    ⚠️ 是 0x02 不是 0x00:0x00 是"还有后续记录",手机那边会一直等下一块,于是什么都不弹。
  const plaintext = Buffer.concat([Buffer.from(payload, 'utf8'), Buffer.from([2])])
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])

  // ④ 头:salt(16) || rs(4,大端) || idlen(1) || as_public(65)。
  //    `rs` 是记录大小,取 4096 —— 我们只发一条记录,它只要**不小于**正文长度就行。
  const rs = Buffer.alloc(4)
  rs.writeUInt32BE(4096, 0)
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body])
}

// ── 发送 ─────────────────────────────────────────────────────────────────────

export interface PushResult {
  /** HTTP 状态码。201 = 收下了(苹果用 201,不是 200)。 */
  status: number
  /** 响应正文(苹果出错时这里有可读的原因)。 */
  body: string
  /**
   * ⚠️ **404 / 410 = 这个订阅死了**(用户删了 PWA、或系统换了 token)。调用方**必须**据此
   * 把它从订阅表里删掉 —— 留着的话每次推送都会往一个死端点发一遍。
   */
  gone: boolean
}

/**
 * 真发一条。
 *
 * `payload` 给 `null` 就是**不带内容**的推送(只有 VAPID,不加密)—— 手机那边 `event.data`
 * 是 null。留这条路是为了把"通路"和"加密"两件事分开诊断:通路通、带内容不弹,问题就在加密。
 *
 * `ttl` 是 push service 替你留多久(秒)。给 0 = "现在送不到就算了"。
 */
export async function sendPush(
  sub: PushSubscription,
  payload: string | null,
  keys: VapidKeys,
  subject: string,
  opts: { ttl?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high' } = {}
): Promise<PushResult> {
  const url = new URL(sub.endpoint)
  const headers: Record<string, string> = {
    authorization: vapidAuthHeader(sub.endpoint, keys, subject),
    ttl: String(opts.ttl ?? 60),
    // 权限卡那类"她卡在那儿等你"的推送该是 high —— 低优先级会被系统攒着晚点送。
    urgency: opts.urgency ?? 'normal'
  }
  let body: Buffer | undefined
  if (payload !== null) {
    body = encryptPayload(sub, payload)
    headers['content-encoding'] = 'aes128gcm'
    headers['content-type'] = 'application/octet-stream'
    headers['content-length'] = String(body.length)
  } else {
    headers['content-length'] = '0'
  }

  return new Promise<PushResult>((resolve) => {
    const req = httpsRequest(
      { method: 'POST', hostname: url.hostname, port: url.port || 443, path: url.pathname + url.search, headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const status = res.statusCode ?? 0
          resolve({ status, body: Buffer.concat(chunks).toString('utf8').slice(0, 2000), gone: status === 404 || status === 410 })
        })
      }
    )
    // 连不上苹果(VPN 掐路由这类)**不是"订阅死了"** —— 别据此删订阅,那是不可逆的。
    req.on('error', (e) => resolve({ status: 0, body: `发不出去:${e.message}`, gone: false }))
    if (body) req.write(body)
    req.end()
  })
}
