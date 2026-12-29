// 真跑 openssl、真起一个 https 握手。
//
// 为什么不桩掉 openssl:被测的东西**就是**"生成出来的证书 iPhone 认不认"。桩掉 openssl
// 之后剩下的只是"我有没有按我以为的顺序拼参数",而那恰恰不是会出问题的地方 —— 会出问题的
// 是 SAN 写法、EKU 缺失、有效期超 398 天这类**苹果的硬要求**,只有真证书能验。
// (同本仓 git 那批测试的做法:起临时仓库跑真 git。)

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import https from 'node:https'
import { caFingerprint, ensureCert, ensureRelayLeaf, leafNeedsRenew, opensslAvailable, type CertBundle } from './phone-cert'

const ADDR = '10.144.8.222'
const HOST = 'lan.example.com'
/** 真实形状:配了对外域名、又绑 0.0.0.0 ⇒ 域名在前、本机地址在后。 */
const NAMES = [HOST, ADDR]
let dir = ''
let bundle: CertBundle
let leafText = ''
let caText = ''

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'selena-cert-test-'))
  bundle = await ensureCert(dir, NAMES)
  leafText = execFileSync('openssl', ['x509', '-in', join(dir, 'leaf.crt'), '-noout', '-text']).toString()
  caText = execFileSync('openssl', ['x509', '-in', join(dir, 'ca.crt'), '-noout', '-text']).toString()
}, 60_000)

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('环境', () => {
  it('openssl 在(macOS 自带)', async () => {
    expect(await opensslAvailable()).toBe(true)
  })
})

describe('苹果对服务器证书的硬要求 —— 少一条手机就不认', () => {
  it('SAN 里有 ZeroTier 地址,写成 IP 形式(CN 早就不看了)', () => {
    expect(leafText).toContain(`IP Address:${ADDR}`)
  })

  it('SAN 里有对外域名,写成 DNS 形式', () => {
    expect(leafText).toContain(`DNS:${HOST}`)
  })

  // ★ 变异闸:把 IP 和域名混着写(全 DNS: 或全 IP:)的后果是**证书装了也不信**,
  //   而那个报错长得像"证书没装" —— 离真正的原因差三层。所以两个方向都钉:
  //   IP 不能出现在 DNS: 里,域名不能出现在 IP Address: 里。
  it('IP 绝不写成 DNS 形式,域名绝不写成 IP 形式', () => {
    expect(leafText).not.toContain(`DNS:${ADDR}`)
    expect(leafText).not.toContain('DNS:127.0.0.1')
    expect(leafText).not.toContain(`IP Address:${HOST}`)
  })

  it('SAN 里还有 127.0.0.1 和 localhost —— 桌面自测和 e2e 走这条', () => {
    expect(leafText).toContain('IP Address:127.0.0.1')
    expect(leafText).toContain('DNS:localhost')
  })

  it('CN 是 primary(那个域名)—— 钥匙串里认得出是谁', () => {
    expect(leafText).toMatch(new RegExp(`CN\\s*=\\s*${HOST.replace(/\./g, '\\.')}`))
  })

  it('EKU 含 serverAuth', () => {
    expect(leafText).toContain('TLS Web Server Authentication')
  })

  it('SHA-256 + RSA 2048', () => {
    expect(leafText).toMatch(/Signature Algorithm: sha256WithRSAEncryption/)
    expect(leafText).toContain('Public-Key: (2048 bit)')
  })

  it('叶证书有效期 ≤398 天', () => {
    const days = (Date.parse(bundle.leafExpiresAt) - Date.now()) / 86_400_000
    expect(days).toBeLessThanOrEqual(398)
    expect(days).toBeGreaterThan(390)
  })

  it('叶证书不是 CA', () => {
    expect(leafText).toMatch(/CA:FALSE/)
  })
})

describe('CA —— 手机上装的是这一张,装一次管十年', () => {
  it('十年有效', () => {
    expect((Date.parse(bundle.caExpiresAt) - Date.now()) / 86_400_000).toBeGreaterThan(3600)
  })

  it('CA:TRUE + keyCertSign', () => {
    expect(caText).toMatch(/CA:TRUE/)
    expect(caText).toMatch(/Certificate Sign/)
  })

  // 这行字会显示在 iPhone 的「设置→通用→关于→证书信任设置」里,必须能读。
  it('名字是 ASCII', () => {
    expect(caText).toMatch(/CN\s*=\s*Selena Remote CA/)
  })

  it('叶证书确实由它签出来的', () => {
    expect(() =>
      execFileSync('openssl', ['verify', '-CAfile', join(dir, 'ca.crt'), join(dir, 'leaf.crt')], { stdio: 'pipe' })
    ).not.toThrow()
  })
})

// 中继那张叶证书(2026-11-07,RS-1 / Q1):同一个 CA、自己一套文件。独立目录,不和上面共用状态。
describe('中继叶证书 —— 只签中继域名,和直连那张互不覆盖', () => {
  const RELAY_HOST = 'selena-relay.example.com'
  let rdir = ''
  afterAll(() => {
    if (rdir) rmSync(rdir, { recursive: true, force: true })
  })

  it('SAN 只有中继域名(没有 localhost/127.0.0.1、没有直连名字),同一个 CA 签的', async () => {
    rdir = mkdtempSync(join(tmpdir(), 'selena-cert-relay-'))
    await ensureCert(rdir, NAMES)
    await ensureRelayLeaf(rdir, [RELAY_HOST])
    const text = execFileSync('openssl', ['x509', '-in', join(rdir, 'relay-leaf.crt'), '-noout', '-ext', 'subjectAltName']).toString()
    expect(text.split('\n').slice(1).join('').trim()).toBe(`DNS:${RELAY_HOST}`)
    expect(() =>
      execFileSync('openssl', ['verify', '-CAfile', join(rdir, 'ca.crt'), join(rdir, 'relay-leaf.crt')], { stdio: 'pipe' })
    ).not.toThrow()
  })

  // ★ 两张共用一份 meta / 一个文件名的话,每次启动两边轮流判"名单变了"、轮流重签 —— 而服务端那层
  //   测试抓不到(它在签完那一刻就把证书读进内存了)。
  it('两张来回调用都不重签,直连那张也没被中继覆盖', async () => {
    const d1 = await ensureCert(rdir, NAMES)
    const r1 = await ensureRelayLeaf(rdir, [RELAY_HOST])
    const d2 = await ensureCert(rdir, NAMES)
    const r2 = await ensureRelayLeaf(rdir, [RELAY_HOST])
    expect(d2.cert).toBe(d1.cert)
    expect(r2.cert).toBe(r1.cert)
    expect(r1.cert).not.toBe(d1.cert)
    const direct = execFileSync('openssl', ['x509', '-in', join(rdir, 'leaf.crt'), '-noout', '-text']).toString()
    expect(direct).toContain(`DNS:${HOST}`)
    expect(direct).not.toContain(RELAY_HOST)
  })

  it('没有中继名字就拒绝签(空 SAN 的证书谁都不认)', async () => {
    await expect(ensureRelayLeaf(rdir, [])).rejects.toThrow()
  })
})

describe('续签判据', () => {
  it('已经有一套时不重签(否则每次启动都换证书,手机侧会不断报警)', async () => {
    const again = await ensureCert(dir, NAMES)
    expect(again.cert).toBe(bundle.cert)
  })

  // ★ 变异闸:次序不影响证书内容。按 `join(',')` 比对的实现会在这条上重签一张 ——
  //   而绑 0.0.0.0 时清单里的本机地址次序会随网卡枚举漂,那就是每次启动白签一张。
  it('只是次序不同 ⇒ 不重签', async () => {
    const reordered = await ensureCert(dir, [ADDR, HOST])
    expect(reordered.cert).toBe(bundle.cert)
  })

  // ★ 这条最容易漏:证书 SAN 里写死了那几个名字,换一个却不重签,浏览器报的是
  //   ERR_CERT_COMMON_NAME_INVALID —— 长得很像"证书没装",会把人引到错的方向。
  it('名字清单变了要重签,但 CA 不动(手机不用重装)', async () => {
    const moved = await ensureCert(dir, [HOST, '10.20.30.228'])
    expect(moved.cert).not.toBe(bundle.cert)
    expect(moved.caPem).toBe(bundle.caPem)
    const text = execFileSync('openssl', ['x509', '-in', join(dir, 'leaf.crt'), '-noout', '-text']).toString()
    expect(text).toContain('IP Address:10.20.30.228')
    // ★ 这就是整个改动买到的东西:换了 IP,而域名(= origin)一动不动 ⇒ 手机不用重新配对。
    expect(text).toContain(`DNS:${HOST}`)
  })

  it('leafNeedsRenew:没有 / 换名字 / 快过期 → 要;好好的(含只换次序)→ 不要', () => {
    const now = Date.now()
    const far = new Date(now + 300 * 86_400_000).toISOString()
    expect(leafNeedsRenew(null, NAMES, now)).toBe(true)
    expect(leafNeedsRenew({ names: ['10.0.0.1'], expiresAt: far }, NAMES, now)).toBe(true)
    // 少一个也算变了 —— SAN 里多出来的那个名字虽然无害,但"清单和证书不一致"这件事本身
    // 就是以后排查的噪音源。
    expect(leafNeedsRenew({ names: [HOST], expiresAt: far }, NAMES, now)).toBe(true)
    expect(leafNeedsRenew({ names: NAMES, expiresAt: new Date(now + 10 * 86_400_000).toISOString() }, NAMES, now)).toBe(true)
    expect(leafNeedsRenew({ names: NAMES, expiresAt: far }, NAMES, now)).toBe(false)
    expect(leafNeedsRenew({ names: [ADDR, HOST], expiresAt: far }, NAMES, now)).toBe(false) // 次序无关
    // 元数据坏了当作"该换" —— 宁可多签一次,也不要拿一张读不懂的证书去起服务
    expect(leafNeedsRenew({ names: NAMES, expiresAt: 'not-a-date' }, NAMES, now)).toBe(true)
  })
})

describe('真握手', () => {
  it('装了 CA 的客户端连得上;没装的被拒', async () => {
    const b = await ensureCert(dir, NAMES)
    const server = https.createServer({ key: b.key, cert: b.cert }, (_q, r) => {
      r.writeHead(200)
      r.end('hi')
    })
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
    const port = (server.address() as { port: number }).port

    try {
      const body = await new Promise<string>((res, rej) => {
        https
          .get({ host: '127.0.0.1', port, path: '/', ca: b.caPem }, (r) => {
            let s = ''
            r.on('data', (d) => (s += d))
            r.on('end', () => res(s))
          })
          .on('error', rej)
      })
      expect(body).toBe('hi')

      // 不给 CA 就必须失败 —— 证明这条真是 TLS,不是悄悄退化成明文。
      const code = await new Promise<string>((res) => {
        https.get({ host: '127.0.0.1', port, path: '/' }, () => res('no-error')).on('error', (e: NodeJS.ErrnoException) => res(e.code ?? '?'))
      })
      expect(code).not.toBe('no-error')
    } finally {
      server.close()
    }
  }, 30_000)
})

// ── CA 指纹 ───────────────────────────────────────────────────────────────────
//
// 这一组**必须对着 openssl 核**,不能自己 sha256 一遍自己。自己算自己是个恒真测试:
// 真正会错的地方只有一个 —— 算在 PEM 文本上还是 DER 上。算错了照样出 64 个十六进制字符,
// 本地怎么比都一致,只有和 iOS / openssl / 浏览器证书详情页比才看得出来。
// 而那时的现场症状是"手机说指纹不符",和真被中间人了长得一模一样。
describe('CA 指纹', () => {
  /** `SHA256 Fingerprint=AB:CD:…` → `abcd…` */
  const viaOpenssl = (path: string): string =>
    execFileSync('openssl', ['x509', '-in', path, '-noout', '-fingerprint', '-sha256'])
      .toString()
      .trim()
      .replace(/^.*Fingerprint=/, '')
      .replace(/:/g, '')
      .toLowerCase()

  it('★ 和 `openssl x509 -fingerprint -sha256` 逐字相同(= 算在 DER 上,不是 PEM 上)', () => {
    expect(caFingerprint(bundle.caPem)).toBe(viaOpenssl(join(dir, 'ca.crt')))
  })

  it('64 个小写十六进制字符', () => {
    expect(caFingerprint(bundle.caPem)).toMatch(/^[0-9a-f]{64}$/)
  })

  // ★ 变异闸:PEM 是按 64 列折行的,剥壳时必须把换行去掉。留着的话 base64 解码会
  //   得到一份**不同**的 DER(Node 的解码器跳过非法字符,不报错),指纹就悄悄变了。
  it('换行/缩进怎么改都不影响结果', () => {
    const squashed = bundle.caPem.replace(/\n(?!-)/g, '')
    expect(caFingerprint(squashed)).toBe(caFingerprint(bundle.caPem))
  })

  it('叶证书和 CA 的指纹不一样 —— 别拿错了那张', () => {
    const leafPem = readFileSync(join(dir, 'leaf.crt'), 'utf8')
    expect(caFingerprint(leafPem)).not.toBe(caFingerprint(bundle.caPem))
    expect(caFingerprint(leafPem)).toBe(viaOpenssl(join(dir, 'leaf.crt')))
  })

  it('不是证书就抛,不是悄悄返回一个看起来像指纹的东西', () => {
    expect(() => caFingerprint('hello')).toThrow()
    expect(() => caFingerprint('-----BEGIN CERTIFICATE-----\n\n-----END CERTIFICATE-----')).toThrow()
  })
})
