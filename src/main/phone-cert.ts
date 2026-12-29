// 手机远程的自签证书 —— CA 装一次,叶证书自动续。
//
// ── 为什么必须有 HTTPS ────────────────────────────────────────────────────────
// **不是为了保密**(ZeroTier 自己就是端到端加密的),是因为 `getUserMedia` 要求
// **安全上下文**,而 `http://10.144.8.222` 在 Safari 里不是(只有 localhost 和 https 是)。
// 语音是这个功能的主输入方式,没有 HTTPS 它根本起不来。
//
// ── 为什么是 CA + 叶证书两层,而不是直接一张自签 ──────────────────────────────
// 手机上装的是 **CA**(十年),叶证书由它签、≤398 天、到期自动换。这样手机只装一次、
// 永远不用再碰。直接用一张自签服务器证书的话,每次续签都要在手机上重装一遍。
//
// 这个两层结构后来还多担了一件事:叶证书的 SAN 里装的是**一整份对外名字清单**(域名 +
// 探测到的本机地址),而那份清单会随网络变 —— 于是"换个 WiFi"只是让叶证书重签一次
// (两百毫秒、无感),手机上那张 CA 一动不动。一层自签的话每换一次网络都要重装。
//
// ── 苹果对服务器证书的硬要求(照着来,不然装了也不信)──────────────────────────
//  · 必须有 SAN,**CN 早就不看了**;IP 地址要写成 `IP:` 形式
//  · EKU 必须含 serverAuth
//  · SHA-256 起步,RSA ≥2048
//  · 有效期 ≤398 天(该限制只对系统根有强制力,但照做零成本)
//
// 全部走 `execFile` 参数数组,绝不拼 shell 字符串(全仓通例)。

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { coerceAddress } from '../shared/remote'
import { writeFileAtomic, writeJsonAtomic } from './store-file'

const run = promisify(execFile)

/** 叶证书有效期。苹果的上限是 398 天,留一点余量。 */
const LEAF_DAYS = 397
/** 还剩这么多天就提前换 —— 别等到过期那天服务突然起不来。 */
const RENEW_BEFORE_DAYS = 30
const CA_DAYS = 3650

export interface CertBundle {
  /** 给 `https.createServer` 的。 */
  key: string
  cert: string
  /** 要装到手机上的那张。 */
  caPem: string
  caPath: string
  leafExpiresAt: string
  caExpiresAt: string
}

interface LeafMeta {
  /** 这张叶证书是按哪份名字清单签的。次序无关,所以比对前排序。 */
  names: string[]
  expiresAt: string
}

/**
 * 叶证书有两张,同一个 CA 签:
 *  · `leaf`  —— 直连那张,SAN = 直连名字 + localhost/127.0.0.1。没带 SNI 的连接(拿 IP 连)也给它。
 *  · `relay-leaf` —— **只给中继 SNI 上的连接**,SAN 里只有中继域名(2026-11-07,RS-1 / Q1)。
 *    理由:中继把入口推上了公网,而 TLS 握手里的证书谁都读得到 —— 一张列着 ZT IP 和局域网域名的
 *    证书等于把内网地址簿递给任何知道中继域名的人。分开签之后,公网那一跳只看得到它自己的名字
 *    (响应头那一份也得跟着收,见 phone-server 的 `relayOnlyOrigins`;前提是中继机只精确转中继域名,
 *    见 phone-net 的 isRelayServername)。
 * 手机钉的是 CA,不是叶证书,所以多一张叶证书手机那头零改动。
 */
type LeafStem = 'leaf' | 'relay-leaf'

const paths = (dir: string, stem: LeafStem = 'leaf'): Record<string, string> => ({
  ca: join(dir, 'ca.crt'),
  caKey: join(dir, 'ca.key'),
  leaf: join(dir, `${stem}.crt`),
  leafKey: join(dir, `${stem}.key`),
  meta: join(dir, `${stem}.json`),
  csr: join(dir, `${stem}.csr`),
  ext: join(dir, `${stem}.ext`)
})

/**
 * CA 的 SHA-256 指纹,小写十六进制 64 字符。
 *
 * **在 DER 上算,不是在 PEM 上算。** 这不是品味问题:`openssl x509 -fingerprint -sha256`、
 * iOS 的 `SHA256.hash(data: der)`、浏览器里证书详情显示的那一串 —— 全都是 DER 的摘要。
 * 对着 PEM 文本(带 BEGIN 行、带换行)算出来的是另一个值,和任何一边都对不上,
 * 而症状是"手机说指纹不符",那时现场看起来和真被中间人了一模一样。
 *
 * 剥壳规则要和 iOS 那边 `PinnedTrust.der(fromPEM:)` **逐条一致**:只认第一张证书、
 * 去掉 base64 里的所有空白、不做 `ignoreUnknownCharacters` 式的宽容解析。
 *
 * 用处有两个,都在 {@link pairingUrl} 那段注释里写着:二维码里带前 16 个字符让手机自己核,
 * 全长 64 字符显示在设置页上给人用眼睛核。
 */
export function caFingerprint(caPem: string): string {
  const begin = '-----BEGIN CERTIFICATE-----'
  const end = '-----END CERTIFICATE-----'
  const a = caPem.indexOf(begin)
  const b = a < 0 ? -1 : caPem.indexOf(end, a + begin.length)
  if (a < 0 || b < 0) throw new Error('caFingerprint: 这不是一张 PEM 证书')
  const b64 = caPem.slice(a + begin.length, b).replace(/\s+/g, '')
  const der = Buffer.from(b64, 'base64')
  // ⚠️ Node 的 base64 解码**不会**对垃圾字符报错,它只是跳过 —— 所以空值要自己挡。
  if (der.length === 0) throw new Error('caFingerprint: PEM 里没有内容')
  return createHash('sha256').update(der).digest('hex')
}

/** openssl 在不在 —— macOS 自带,但装了奇怪 PATH 的机器上可能没有。 */
export async function opensslAvailable(): Promise<boolean> {
  try {
    await run('openssl', ['version'])
    return true
  } catch {
    return false
  }
}

/** 从证书里读到期时间。读不出来就当作"该换了"。 */
async function notAfter(certPath: string): Promise<Date | null> {
  try {
    const { stdout } = await run('openssl', ['x509', '-in', certPath, '-noout', '-enddate'])
    const raw = stdout.trim().replace(/^notAfter=/, '')
    const d = new Date(raw)
    return Number.isFinite(d.getTime()) ? d : null
  } catch {
    return null
  }
}

async function makeCa(dir: string): Promise<void> {
  const p = paths(dir)
  await run('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256',
    '-days', String(CA_DAYS),
    '-nodes',
    '-keyout', p['caKey']!,
    '-out', p['ca']!,
    // ASCII only —— 非 ASCII 的 CN 在某些解析器上会变成乱码,而这行字会显示在
    // iPhone 的「证书信任设置」里,必须能读。
    '-subj', '/CN=Selena Remote CA',
    '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign'
  ])
}

async function makeLeaf(dir: string, names: string[], stem: LeafStem): Promise<void> {
  const p = paths(dir, stem)
  const csr = p['csr']!
  const ext = p['ext']!
  // SAN:全部对外名字 + localhost/127.0.0.1(桌面自测和 e2e 走这两个)。
  // 中继那张**不加**这两个:它只在中继 SNI 上出现,不会有人拿 localhost 去连它,
  // 多写一条就是多一条"这张证书还认什么"的噪声。
  //
  // ⚠️ **IP 必须写成 `IP:`,域名必须写成 `DNS:`,不能混。** 苹果对 IP 只认 `IP:` 形式 ——
  // 把 IP 写成 `DNS:1.2.3.4` 的后果是证书装了也不信,而那个报错长得像"证书没装",
  // 离真正的原因差三层。分流的判据借 `coerceAddress`(它对非 IP 回空串),不自己再写一个正则:
  // 同一条规矩两处真值就一定会有一处先烂掉。
  //
  // 去重 —— 名字里恰好含 127.0.0.1 时会写出重复条目,严格的校验器可能不高兴。
  const local = stem === 'leaf'
  const ips = [...new Set([...names.filter((n) => coerceAddress(n)), ...(local ? ['127.0.0.1'] : [])])].map((ip) => `IP:${ip}`)
  const dns = [...new Set([...names.filter((n) => !coerceAddress(n)), ...(local ? ['localhost'] : [])])].map((d) => `DNS:${d}`)
  // 空 SAN 签出来的证书没有任何人认得,而 openssl 对 `subjectAltName=` 的报错离原因很远。
  if (!ips.length && !dns.length) throw new Error(`${stem}: 没有可签的名字`)
  // 落盘走 store-file 的原子写(全仓通例:裸 writeFileSync 会先截断,中途死掉留半截文件)。
  // ⚠️ 它**不抛、只回 false**,而这份 ext 是下面签发那步的输入 —— 写没写下去必须自己看:
  // 不看的话 openssl 会拿一个空/半截的扩展文件去签,签出来的证书没有 SAN,而"没有 SAN"在
  // iPhone 上的表现是「证书装了但仍然不信」—— 离真正的原因(磁盘写失败)差了三层。
  if (
    !writeFileAtomic(
      ext,
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
        `subjectAltName=${[...ips, ...dns].join(',')}`,
        ''
      ].join('\n')
    )
  )
    throw new Error(`证书扩展文件写不下去:${ext}(磁盘满或没权限?)`)
  try {
    await run('openssl', [
      'req', '-new', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', p['leafKey']!,
      '-out', csr,
      // CN 只是给人看的(苹果早就只看 SAN 了),给 primary 那个名字最有用:
      // 「钥匙串里这张是谁」和「手机地址栏里那个」对得上。清单空了给个不会误导的占位。
      '-subj', `/CN=${names[0] ?? 'selena-remote'}`
    ])
    await run('openssl', [
      'x509', '-req', '-in', csr,
      '-CA', p['ca']!, '-CAkey', p['caKey']!, '-CAcreateserial',
      '-out', p['leaf']!,
      '-days', String(LEAF_DAYS),
      '-sha256',
      '-extfile', ext
    ])
  } finally {
    // CSR 和 ext 是中间产物,留着只会让目录里多两个看不懂的文件。
    for (const f of [csr, ext]) rmSync(f, { force: true })
  }
}

/**
 * ⚠️ 旧版本的 `leaf.json` 里是 `address: string`,没有 `names`。那种读出来就是 `null`
 * ⇒ `leafNeedsRenew` 回 true ⇒ 重签一张。**升级路径就靠这个自愈,不需要写迁移代码。**
 */
function readMeta(path: string): LeafMeta | null {
  try {
    const o = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const raw = Array.isArray(o['names']) ? o['names'] : []
    const names = raw.filter((n): n is string => typeof n === 'string' && !!n)
    const expiresAt = typeof o['expiresAt'] === 'string' ? o['expiresAt'] : ''
    return names.length && expiresAt ? { names, expiresAt } : null
  } catch {
    return null
  }
}

/**
 * 名字清单的规范形式 —— 比对用。次序不影响证书内容,所以排序后比,免得白重签。
 *
 * 导出给 `phone-ipc.ts` 的开屏重连检查复用:"这一刻探测到的名单和证书上那份是不是同一份"
 * 和"要不要重签"问的是同一个问题,不必另写一份比较逻辑。
 */
export function nameKey(names: string[]): string {
  return [...new Set(names)].sort().join(',')
}

/**
 * 叶证书要不要重签。三种情况:没有、**名字清单变了**、快过期。
 *
 * "名字清单变了"这条容易漏:SAN 里写死了那几个名字,换一个而不重签,浏览器会报
 * `ERR_CERT_COMMON_NAME_INVALID` —— 而那个报错长得很像"证书没装",会把人引到错的方向。
 *
 * ⚠️ 绑 `0.0.0.0` 时清单含**探测到的本机地址**,所以换个 WiFi 就会触发一次重签。那是对的
 * (SAN 得跟上),而且便宜(openssl 两百毫秒)。真正贵的那件事 —— origin 变了要重新配对 ——
 * 恰恰不会发生:域名排在清单最前面,primary 不动。
 */
export function leafNeedsRenew(meta: LeafMeta | null, names: string[], now: number): boolean {
  if (!meta) return true
  if (nameKey(meta.names) !== nameKey(names)) return true
  const exp = Date.parse(meta.expiresAt)
  if (!Number.isFinite(exp)) return true
  return exp - now < RENEW_BEFORE_DAYS * 86_400_000
}

/**
 * 保证 `dir` 下有一套可用的证书,返回给 https server 用的那几段。
 * CA 只在第一次(或被删掉)时生成 —— 重签 CA 意味着手机要重装,不能随便做。
 */
export async function ensureCert(dir: string, names: string[], now: number = Date.now()): Promise<CertBundle> {
  const p = await ensureLeaf(dir, names, 'leaf', now)
  const caExp = await notAfter(p['ca']!)
  const leafExp = await notAfter(p['leaf']!)
  return {
    key: readFileSync(p['leafKey']!, 'utf8'),
    cert: readFileSync(p['leaf']!, 'utf8'),
    caPem: readFileSync(p['ca']!, 'utf8'),
    caPath: p['ca']!,
    leafExpiresAt: (leafExp ?? new Date(0)).toISOString(),
    caExpiresAt: (caExp ?? new Date(0)).toISOString()
  }
}

/**
 * 中继那张叶证书(见 {@link LeafStem})。`names` 是中继的**主机名**(不带端口,SAN 里没有端口)。
 * 和 {@link ensureCert} 共用同一个 CA、同一套续签规则,只是文件名和 SAN 不同。
 * 名单空了不该调它 —— 没有中继就没有这张证书。
 */
export async function ensureRelayLeaf(
  dir: string,
  names: string[],
  now: number = Date.now()
): Promise<{ key: string; cert: string }> {
  if (!names.length) throw new Error('ensureRelayLeaf: 没有中继名字')
  const p = await ensureLeaf(dir, names, 'relay-leaf', now)
  return { key: readFileSync(p['leafKey']!, 'utf8'), cert: readFileSync(p['leaf']!, 'utf8') }
}

async function ensureLeaf(dir: string, names: string[], stem: LeafStem, now: number): Promise<Record<string, string>> {
  mkdirSync(dir, { recursive: true })
  const p = paths(dir, stem)

  if (!existsSync(p['ca']!) || !existsSync(p['caKey']!)) await makeCa(dir)

  const meta = readMeta(p['meta']!)
  if (leafNeedsRenew(meta, names, now) || !existsSync(p['leaf']!) || !existsSync(p['leafKey']!)) {
    await makeLeaf(dir, names, stem)
    const exp = await notAfter(p['leaf']!)
    // 这一份写坏了不致命(读不出来 = `readMeta` 回 null = 下次重签一张),所以只落盘不拦 ——
    // 但仍然要原子写:半截的 leaf.json 会让 `leafNeedsRenew` 每次启动都重签一张新叶证书。
    writeJsonAtomic(p['meta']!, {
      names,
      expiresAt: (exp ?? new Date(now + LEAF_DAYS * 86_400_000)).toISOString()
    })
  }
  return p
}
