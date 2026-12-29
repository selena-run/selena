import { describe, it, expect, beforeEach } from 'vitest'
import {
  claimPairingCode,
  hashToken,
  isLocked,
  mintDeviceId,
  mintPairingCode,
  mintToken,
  newPairingState,
  pairingUrl,
  verifyToken,
  type PairingState,
  type RandFn
} from './phone-auth'

/** 确定性的"随机":第 i 个字节 = seed + i。 */
const fakeRand =
  (seed: number): RandFn =>
  (n: number) =>
    Buffer.from(Array.from({ length: n }, (_, i) => (seed + i) % 256))

const PEPPER = Buffer.alloc(32, 7)
const T0 = 1_700_000_000_000

let st: PairingState
beforeEach(() => {
  st = newPairingState()
})

describe('令牌', () => {
  it('43 字符 base64url —— 要能放进 Sec-WebSocket-Protocol(RFC-7230 token)', () => {
    const t = mintToken(fakeRand(1))
    expect(t).toHaveLength(43)
    // ★ 这条钉的是"为什么是 base64url 而不是 base64":+ / = 在那个头里不合法。
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('哈希稳定、64 hex、换 pepper 就变', () => {
    const t = mintToken(fakeRand(1))
    const a = hashToken(t, PEPPER)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(hashToken(t, PEPPER)).toBe(a)
    expect(hashToken(t, Buffer.alloc(32, 9))).not.toBe(a)
  })

  it('verifyToken 认对的、拒错的,并且返回的是设备 id', () => {
    const t = mintToken(fakeRand(1))
    const hashes = { 'd-aabbccddeeff': hashToken(t, PEPPER) }
    expect(verifyToken(t, hashes, PEPPER)).toBe('d-aabbccddeeff')
    expect(verifyToken(mintToken(fakeRand(200)), hashes, PEPPER)).toBeNull()
  })

  // ★ timingSafeEqual 长度不同会**抛** —— 出示一个短令牌不能把服务打挂。
  it('长度不对的出示不抛,直接 null', () => {
    const hashes = { 'd-aabbccddeeff': hashToken(mintToken(fakeRand(1)), PEPPER) }
    for (const bad of ['', 'x', 'x'.repeat(200), undefined, null, 42, {}, []]) {
      expect(() => verifyToken(bad, hashes, PEPPER)).not.toThrow()
      expect(verifyToken(bad, hashes, PEPPER)).toBeNull()
    }
  })

  it('一台设备都没配对时,任何令牌都不认', () => {
    expect(verifyToken(mintToken(fakeRand(1)), {}, PEPPER)).toBeNull()
  })
})

describe('配对码', () => {
  it('20 字符(=100 位熵),字母表里没有易混的 I/L/O/U', () => {
    const { code } = mintPairingCode(st, T0, fakeRand(0))
    expect(code).toHaveLength(20)
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]+$/)
  })

  it('再生成一次会作废上一个 —— 屏幕上不许同时有两张有效二维码', () => {
    const first = mintPairingCode(st, T0, fakeRand(0)).code
    mintPairingCode(st, T0, fakeRand(50))
    expect(claimPairingCode(st, first, '1.1.1.1', T0).ok).toBe(false)
  })

  it('正确的码能兑换', () => {
    const { code } = mintPairingCode(st, T0, fakeRand(0))
    expect(claimPairingCode(st, code, '1.1.1.1', T0)).toEqual({ ok: true })
  })

  it('大小写和空格不计较(手输兜底那条路)', () => {
    const { code } = mintPairingCode(st, T0, fakeRand(0))
    expect(claimPairingCode(st, `  ${code.toLowerCase()} `, '1.1.1.1', T0).ok).toBe(true)
  })

  // ★ 变异闸:把成功路径上的作废去掉,这条变红。
  it('用完即焚 —— 同一个码第二次一定不行', () => {
    const { code } = mintPairingCode(st, T0, fakeRand(0))
    expect(claimPairingCode(st, code, '1.1.1.1', T0).ok).toBe(true)
    expect(claimPairingCode(st, code, '1.1.1.1', T0)).toEqual({ ok: false, reason: 'no-offer' })
  })

  // ★ 变异闸:删掉 `st.offer = offer` 那行(打错就烧码),这条变红。
  // 手输兜底是 20 个字符,打错是常态 —— 一个 typo 逼人走回电脑前重新生成,是真会发生的坏。
  it('打错一次不烧码,还能接着试;但要计入限速', () => {
    const { code } = mintPairingCode(st, T0, fakeRand(0))
    expect(claimPairingCode(st, 'WRONGWRONGWRONGWRONG', '1.1.1.1', T0)).toEqual({ ok: false, reason: 'wrong' })
    expect(claimPairingCode(st, code, '1.1.1.1', T0 + 1).ok).toBe(true)
  })

  it('过期的码不会被放回去', () => {
    mintPairingCode(st, T0, fakeRand(0))
    const { code } = st.offer!
    expect(claimPairingCode(st, code, '1.1.1.1', T0 + 181_000)).toEqual({ ok: false, reason: 'expired' })
    expect(claimPairingCode(st, code, '1.1.1.1', T0 + 181_001)).toEqual({ ok: false, reason: 'no-offer' })
  })

  it('179 秒还行,181 秒过期', () => {
    mintPairingCode(st, T0, fakeRand(0))
    const { code } = st.offer!
    expect(claimPairingCode(st, code, '1.1.1.1', T0 + 179_000).ok).toBe(true)

    mintPairingCode(st, T0, fakeRand(0))
    expect(claimPairingCode(st, code, '1.1.1.1', T0 + 181_000)).toEqual({ ok: false, reason: 'expired' })
  })

  it('没生成过码时,兑换端点等于不存在', () => {
    expect(claimPairingCode(st, 'WHATEVER', '1.1.1.1', T0)).toEqual({ ok: false, reason: 'no-offer' })
  })

  it('过期不计入限速 —— 走去拿手机慢了两分钟不该被锁', () => {
    for (let i = 0; i < 6; i++) {
      mintPairingCode(st, T0, fakeRand(i))
      claimPairingCode(st, st.offer!.code, '1.1.1.1', T0 + 200_000)
    }
    expect(isLocked(st, '1.1.1.1', T0 + 200_000)).toBe(false)
  })
})

describe('限速与锁定', () => {
  const wrong = (ip: string, t: number): void => {
    mintPairingCode(st, t, fakeRand(0))
    claimPairingCode(st, 'WRONGWRONGWRONGWRONG', ip, t)
  }

  it('同一来源 5 次错 → 锁,而且锁定期间连正确的码也拒', () => {
    for (let i = 0; i < 5; i++) wrong('1.1.1.1', T0 + i)
    expect(isLocked(st, '1.1.1.1', T0 + 10)).toBe(true)

    mintPairingCode(st, T0 + 10, fakeRand(0))
    expect(claimPairingCode(st, st.offer!.code, '1.1.1.1', T0 + 11)).toEqual({ ok: false, reason: 'locked' })
  })

  it('换个来源不受连坐', () => {
    for (let i = 0; i < 5; i++) wrong('1.1.1.1', T0 + i)
    expect(isLocked(st, '2.2.2.2', T0 + 10)).toBe(false)
  })

  // ★ 局域网/ZT 里换源地址是零成本的 —— 只有 per-IP 闸等于没有闸。
  it('换 10 个来源各错一次 → 全局闸落下', () => {
    for (let i = 0; i < 10; i++) wrong(`10.0.0.${i}`, T0 + i)
    expect(isLocked(st, '10.0.0.99', T0 + 20)).toBe(true)
  })

  it('十分钟窗口过去就解锁', () => {
    for (let i = 0; i < 5; i++) wrong('1.1.1.1', T0 + i)
    expect(isLocked(st, '1.1.1.1', T0 + 600_001)).toBe(false)
  })
})

describe('设备 id / 配对地址', () => {
  it('设备 id 形状 = d- + 12 hex(coerceDevice 按这个校验)', () => {
    expect(mintDeviceId(fakeRand(0))).toMatch(/^d-[0-9a-f]{12}$/)
  })

  const FP = 'a'.repeat(32) + 'b'.repeat(32)

  // ★ 码放 fragment 不放 query:fragment 根本不发给服务端,不进任何代理的访问日志。
  it('配对地址把码放在 # 后面,不是 ?', () => {
    const u = pairingUrl('https://10.144.8.222:7317', 'ABC', FP)
    expect(u).toBe(`https://10.144.8.222:7317/#p=ABC&f=${'a'.repeat(16)}`)
    expect(u).not.toContain('?')
  })

  // ★ 指纹**也**在 fragment 里 —— 和码同一个理由。它不是秘密(`/ca.crt` 不鉴权),
  //   但进了访问日志就等于给每一台中间代理留了一份"这台电脑长什么样"的记录,白给。
  it('指纹跟着进 fragment,只带前 16 个字符', () => {
    const u = pairingUrl('https://x:1', 'ABC', FP)
    expect(u.split('#')[1]).toBe(`p=ABC&f=${'a'.repeat(16)}`)
    expect(u).not.toContain('b'.repeat(16))
  })

  // ★ 大写进来也要变小写:iOS 那边 `CAFingerprint.full` 用 `%02x` 出的是小写,
  //   比对是逐字的。放过一个大写串的后果是每次配对都报「指纹不符」。
  it('大写指纹规范成小写', () => {
    expect(pairingUrl('https://x:1', 'A', FP.toUpperCase())).toContain(`&f=${'a'.repeat(16)}`)
  })

  // ★ 形状不对就抛。喂进来一个 PEM / 空串 / 冒号分隔的 openssl 输出时,
  //   悄悄拼进去的后果是手机那边报「证书对不上」—— 和真被中间人了的现场一模一样。
  it('指纹形状不对直接抛,不拼一个坏码出来', () => {
    expect(() => pairingUrl('https://x:1', 'A', '')).toThrow()
    expect(() => pairingUrl('https://x:1', 'A', 'a'.repeat(63))).toThrow()
    expect(() => pairingUrl('https://x:1', 'A', 'AB:CD:EF')).toThrow()
    expect(() => pairingUrl('https://x:1', 'A', `-----BEGIN CERTIFICATE-----${FP}`)).toThrow()
  })

  // ★ 整条串的长度决定二维码版本。`src/shared/qr.ts` 只做到版本 6 = 106 字节,
  //   超了直接抛 —— 症状是"点生成配对码,界面上什么都没出来"。最坏的纯 IPv4 情况钉在这儿。
  it('最坏的 IPv4 地址 + 20 位码 + 指纹 = 72 字符,二维码版本 6 装得下(上限 106)', () => {
    const u = pairingUrl('https://255.255.255.255:65535', 'A'.repeat(20), FP)
    expect(u.length).toBe(72)
    expect(u.length + 2).toBeLessThanOrEqual(106)
  })
})
