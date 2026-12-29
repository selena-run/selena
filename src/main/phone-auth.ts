// 手机远程的**认证纯层** —— 不 import electron,只用 node:crypto。可无 mock 单测。
//
// 时间和随机数都是注入的(`now` / `rand`),所以配对码过期、限速窗口、锁定这些"只有等到
// 那个时刻才会发生"的行为可以被确定性地测出来 —— 这类逻辑最容易写对一半。
//
// ── 威胁模型(写在这儿,改这个文件之前先读)────────────────────────────────────
// 配对成功的手机能驱动一个有全盘读写和终端权限的 AI。这比"登录一个 app"更接近"把没锁屏的
// 电脑递给别人"。所以按"手机会丢、会被借走、会被人从背后看屏幕"来设计。
// ZeroTier 网络成员资格是一层粗粒度授权,但**不够**:那个网络上的任何设备都够得到这个端口。
// ⚠️ 配了中继(`relayHosts`,2026-11-03 起)之后这层授权在中继那条路上**不存在**:中继机按 SNI
// 把公网域名 L4 透传到这个端口,任何人都够得到。那条路上的保密只靠 TLS + 手机钉自己的 CA,
// 准入只靠令牌(`/preview/` 靠 WS 上签发的五分钟票);配对(`/pair/claim`)和其余不鉴权的端点(`/ca.crt`、
// `/health`、PWA)在中继 SNI 上直接 404(phone-net 的 relayRouteAllowed,2026-11-07;前提是中继机只
// 精确转中继域名,见 isRelayServername)—— 所以下面这套配对限速在中继上碰不到,也就不用担心
// "中继进来的 remoteAddress 全是中继机那一个"把限速桶搅在一起。

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { PAIR_TTL_MS } from '../shared/remote'

/** 配对码用的字母表:Crockford base32 去掉易混的 I/L/O/U。手输兜底时不会把 0 打成 O。 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * 配对码 20 个字符。
 *
 * 一字符 5 位 ⇒ **100 位熵**(不是 20 字节 = 160 位:`encode32` 每个字节只留低 5 位,
 * 其余丢掉。写清楚免得下一个人按 160 位去算)。100 位已经把"猜"从威胁模型里彻底拿掉了,
 * 而真正的防线是 TTL 三分钟 + 用完即焚 + 限速;长度只是不让"猜"成为一个选项。
 * 再长就会把二维码推到更高的版本,隔着 30cm 扫电脑屏幕会明显变难。
 *
 * 取模无偏:256 是 32 的整数倍,所以 `b % 32` 在 0..31 上是均匀的。
 */
const CODE_CHARS = 20
/** 令牌 32 字节 = 256 位,base64url 43 字符。 */
const TOKEN_BYTES = 32

/** 限速:同一来源 10 分钟内 5 次失败就关门。 */
const FAIL_WINDOW_MS = 600_000
const FAIL_PER_IP = 5
/** 全局闸:局域网攻击者换源 IP 是零成本的,所以还要一个总数闸。 */
const FAIL_GLOBAL = 10

export type RandFn = (n: number) => Buffer

function encode32(buf: Buffer): string {
  let out = ''
  for (const b of buf) out += ALPHABET[b % 32]
  return out
}

// ── 令牌 ──────────────────────────────────────────────────────────────────────

/**
 * 存的是 `HMAC-SHA256(pepper, token)`,不是裸 SHA-256。
 *
 * 密码学上裸哈希也够(256 位均匀随机没法爆破),但 `userData` 任何以该用户身份运行的进程
 * 都读得到、而且会进 Time Machine 备份。加一个每次安装独有的 pepper,那份文件单独拿走就
 * 一文不值 —— 代价是一行代码。
 *
 * **刻意不用 bcrypt/scrypt/argon2**:输入不是密码。慢 KDF 对爆破 256 位随机数毫无帮助,
 * 却要在**每一次 WebSocket 升级**上花 100ms —— 而手机切后台会让那条路一小时走几十次。
 * 那是自己给自己做的 DoS。
 */
export function hashToken(token: string, pepper: Buffer): string {
  return createHmac('sha256', pepper).update(token, 'utf8').digest('hex')
}

export function mintToken(rand: RandFn = randomBytes): string {
  // base64url 而不是 base64:令牌要放进 `Sec-WebSocket-Protocol`,那是个 RFC-7230 token,
  // `+` `/` `=` 都不合法。
  return rand(TOKEN_BYTES).toString('base64url')
}

export function mintPepper(rand: RandFn = randomBytes): Buffer {
  return rand(32)
}

/** 定长比较。长度不等直接假 —— `timingSafeEqual` 长度不同会**抛**,不能让它抛。 */
function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8')
  const y = Buffer.from(b, 'utf8')
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * 拿出示的令牌找设备。任何形状不对的输入一律 null,绝不抛。
 * 返回 deviceId(不是索引)—— 调用方要拿它去查设备记录。
 */
export function verifyToken(presented: unknown, hashes: Record<string, string>, pepper: Buffer): string | null {
  if (typeof presented !== 'string' || !presented) return null
  // 长度先筛一道:省掉对每台设备算一次 HMAC。
  if (presented.length !== 43) return null
  const want = hashToken(presented, pepper)
  for (const [deviceId, h] of Object.entries(hashes)) {
    if (safeEq(want, h)) return deviceId
  }
  return null
}

// ── 配对 ──────────────────────────────────────────────────────────────────────

export interface PairingState {
  /** 同时只有一个有效 —— 不给你在屏幕上留五张二维码。 */
  offer: { code: string; expiresAt: number } | null
  /** 来源 → 失败时刻列表。 */
  fails: Map<string, number[]>
  globalFails: number[]
}

export function newPairingState(): PairingState {
  return { offer: null, fails: new Map(), globalFails: [] }
}

/** 生成一个配对码,作废上一个。 */
export function mintPairingCode(st: PairingState, now: number, rand: RandFn = randomBytes): { code: string; expiresAt: number } {
  const code = encode32(rand(CODE_CHARS))
  st.offer = { code, expiresAt: now + PAIR_TTL_MS }
  return st.offer
}

export function clearPairingOffer(st: PairingState): void {
  st.offer = null
}

function prune(list: number[], now: number): number[] {
  return list.filter((t) => now - t < FAIL_WINDOW_MS)
}

/** 限速状态。锁定期间**连正确的码也拒** —— 安全,因为真正的用户就站在电脑前,重新生成即可。 */
export function isLocked(st: PairingState, ip: string, now: number): boolean {
  st.globalFails = prune(st.globalFails, now)
  if (st.globalFails.length >= FAIL_GLOBAL) return true
  const mine = prune(st.fails.get(ip) ?? [], now)
  st.fails.set(ip, mine)
  return mine.length >= FAIL_PER_IP
}

function noteFail(st: PairingState, ip: string, now: number): void {
  st.globalFails = prune(st.globalFails, now).concat(now)
  st.fails.set(ip, prune(st.fails.get(ip) ?? [], now).concat(now))
}

export type ClaimResult =
  | { ok: true }
  | { ok: false; reason: 'no-offer' | 'expired' | 'wrong' | 'locked' }

/**
 * 兑换配对码。
 *
 * **先把 offer 摘下来,只在"打错了"时放回去。** 三条,分别对应三种结局:
 *
 *  · 兑换成功 → 码作废。用完即焚,这是最要紧的一条。
 *  · 过期 → 码作废,且**不计入限速**(走去拿手机慢了两分钟不是攻击)。
 *  · 打错 → **码放回去**,但计一次失败。手输兜底那条路是 20 个字符,打错是常态不是意外;
 *    一个 typo 就把码烧掉 = 每次都得走回电脑前重新生成。防线交给限速(5 次就锁)。
 *
 * ⚠️ 这里**不需要**也**没有**并发保护:整个函数是同步的,单线程事件循环上两个请求不可能
 * 交错进来。先摘后放只是让"成功/过期一定作废"这件事在结构上成立 —— 别在注释里把它写成
 * 抗并发(我第一版就是这么写的,变异验证当场证明那句话是空的)。真要改成 async,那时才
 * 需要一把锁,而且要重新想一遍。
 */
export function claimPairingCode(st: PairingState, presented: unknown, ip: string, now: number): ClaimResult {
  if (isLocked(st, ip, now)) return { ok: false, reason: 'locked' }
  const offer = st.offer
  if (!offer) return { ok: false, reason: 'no-offer' }
  st.offer = null

  if (now > offer.expiresAt) return { ok: false, reason: 'expired' }

  if (typeof presented !== 'string' || !safeEq(presented.trim().toUpperCase(), offer.code)) {
    st.offer = offer // 打错了,把码放回去 —— 别让一个 typo 逼人走回电脑前
    noteFail(st, ip, now)
    return { ok: false, reason: 'wrong' }
  }
  return { ok: true }
}

/** `d-` + 12 hex。 */
export function mintDeviceId(rand: RandFn = randomBytes): string {
  return `d-${rand(6).toString('hex')}`
}

/**
 * 二维码里带几个十六进制字符的 CA 指纹。
 *
 * 16 个字符 = **64 位**。定这个数的三条约束:
 *  ① 够不够:`/ca.crt` 是**不鉴权**的(`phone-server.ts` 的 `/ca.crt` 分支),所以攻击者能
 *    随时把真指纹拿到手、离线慢慢算。他要的是"造一张 CA,其指纹等于这个已知值" ——
 *    那是**第二原像**,不是碰撞,生日界用不上,64 位就是 2^64。碰撞攻击在这儿没有意义:
 *    碰撞要求他同时控制两份输入,而真 CA 是这台电脑自己生成的。
 *  ② 不能更长:全长 64 个字符会把串推到 `src/shared/qr.ts` 的版本上限之外
 *    (那边只做到版本 6,超了直接 throw)。16 个只让码长一档,扫得动。
 *  ③ 前缀比对是安全的:SHA-256 的任意固定位置子串都同样抗第二原像,取前 16 个纯粹是
 *    为了"和设置页上显示的那一串对得起来"。
 */
export const QR_FINGERPRINT_CHARS = 16

/**
 * 配对页地址。
 *
 * 码放在 **fragment**(`#p=`)不是 query:fragment 根本不会发给服务端,不进任何反向代理的
 * 访问日志、不进 Referer。手机拿到后立刻 `history.replaceState` 抹掉。
 * 而且必须是**完整 URL** —— iOS 相机 App 只有认出 URL 才会弹那个可点的横幅,
 * 而网页内扫码要 `getUserMedia`(配对时证书可能还没装,没有安全上下文)。
 *
 * ── `&f=` 是什么 ────────────────────────────────────────────────────────────
 * CA 指纹的前 {@link QR_FINGERPRINT_CHARS} 个字符。原生端第一次取 `/ca.crt` 时手上还没有
 * 锚,只能 TOFU(见 `ios/Selena/Net/Pairing.swift` 的文件头);有了这一段,那次取回来的
 * 证书就有东西可核,配对那 180 秒里在路径上的中间人也挡住了。
 *
 * ⚠️ 原生端是 **fail-closed** 的:码里没有 `f=` 就直接拒,不退回 TOFU。
 *    所以这个参数**不是可选的** —— 哪天有人为了方便给它加个默认值,手机端会当场全军覆没,
 *    而不是悄悄降级(那正是想要的:降级要是静默的,这段防护等于没有)。
 *    桌面和手机两端同时升级,没有兼容包袱。
 *    网页端 `readPairingQr` 不看这个参数 —— 它的正则是 `[#&]p=`,多一个 `&f=` 不碍事。
 */
export function pairingUrl(baseUrl: string, code: string, caSha256: string): string {
  const fp = caSha256.trim().toLowerCase()
  // 形状当场挡住。喂进来一个 PEM / 一个空串的后果是手机那边报「指纹不符」—— 看起来
  // 和真被中间人了一模一样,是最糟的一种误导。
  if (!/^[0-9a-f]{64}$/.test(fp)) throw new Error('pairingUrl: caSha256 得是 64 个十六进制字符')
  return `${baseUrl}/#p=${code}&f=${fp.slice(0, QR_FINGERPRINT_CHARS)}`
}
