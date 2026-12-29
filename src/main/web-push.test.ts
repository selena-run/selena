// Web Push 的密码学那一半。
//
// ━━ 这套测试证得了什么、证不了什么(重要,别被绿色骗了)━━
//
// 下面那个 `decrypt` 是**按 RFC 8291 的正文另写的一份**,不是从 `encryptPayload` 抄过来的。
// 这个区别有实测支撑:把加密端 `key_info` 的两个公钥顺序对调,round-trip 那条**当场红**
// (2026-08-10 变异验证)。所以它对**单边手误**(顺序、长度、少一个 0x00)是真有效的。
//
// 它证不了的只剩一种:**两边同时基于同一个错误理解**。也就是说,如果我从一开始就把
// `key_info` 记成了 `as || ua`,加密和这份解密会一起错,测试照样全绿 —— 而**手机上什么都
// 不会弹**(苹果不看正文,它会照常回 201)。
//
// 所以规范符合性的最终判据只有一个:**真机上那条通知真的弹出来了**
// (`npm run push:send` 的那一趟)。真机不弹而这里全绿时,按这个顺序查 ——
// 它们全都属于"两边会一起错"的那一类:
//   ① `key_info` 的拼接顺序(RFC 8291 §3.4:`ua_public || as_public`);
//   ② 正文末尾那个分隔符(必须是 **0x02**;0x00 表示"还有后续记录",手机会一直等下一块);
//   ③ CEK/nonce 那两个 info 串结尾的 `0x00`。
// 别去查别处 —— 布局和 VAPID 那两半已经被下面的用例硬钉住了。
//
// ━━ 能证的部分 ━━
//
// · **VAPID 那一半是硬的**:签名用私钥做、验签用公钥做,`verify` 是标准算法,没有自洽陷阱。
//   `dsaEncoding` 写错(DER 而不是 raw)会在这儿当场红 —— 那正是"苹果 401 但看不出为什么"
//   的那个坑。
// · **字节布局是硬的**:salt(16) || rs(4) || idlen(1) || as_public(65) || 密文。这四段的长度和
//   位置由 RFC 8291 §4 钉死,不依赖我对派生过程的理解。

import { describe, it, expect } from 'vitest'
import { createECDH, createDecipheriv, createHmac, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto'
import { b64url, encryptPayload, mintVapidKeys, unb64url, vapidAuthHeader, type PushSubscription } from './web-push'

/** 假一台手机:它自己生成一对 P-256 和一个 16 字节的 auth secret(浏览器就是这么做的)。 */
function fakePhone(): { sub: PushSubscription; uaPrivate: Buffer; authSecret: Buffer } {
  const ua = createECDH('prime256v1')
  ua.generateKeys()
  const authSecret = randomBytes(16)
  return {
    sub: { endpoint: 'https://web.push.apple.com/QRSTUV', keys: { p256dh: b64url(ua.getPublicKey()), auth: b64url(authSecret) } },
    uaPrivate: ua.getPrivateKey(),
    authSecret
  }
}

const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, len: number): Buffer => {
  const prk = createHmac('sha256', salt).update(ikm).digest()
  return createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, len)
}

/** 手机那一侧该做的事 —— 按 RFC 8291 反着走一遍。见文件头关于自洽性的那段。 */
function decrypt(body: Buffer, uaPrivate: Buffer, authSecret: Buffer): string {
  const salt = body.subarray(0, 16)
  const idlen = body[20]!
  const asPublic = body.subarray(21, 21 + idlen)
  const ciphertext = body.subarray(21 + idlen)
  const ua = createECDH('prime256v1')
  ua.setPrivateKey(uaPrivate)
  const ecdhSecret = ua.computeSecret(asPublic)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info'), Buffer.from([0]), ua.getPublicKey(), asPublic])
  const ikm = hkdf(authSecret, ecdhSecret, keyInfo, 32)
  const cek = hkdf(salt, ikm, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm'), Buffer.from([0])]), 16)
  const nonce = hkdf(salt, ikm, Buffer.concat([Buffer.from('Content-Encoding: nonce'), Buffer.from([0])]), 12)
  const d = createDecipheriv('aes-128-gcm', cek, nonce)
  d.setAuthTag(ciphertext.subarray(ciphertext.length - 16))
  const plain = Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - 16)), d.final()])
  // 末尾那个分隔符要剥掉(0x02 = 最后一条记录)。
  expect(plain[plain.length - 1]).toBe(2)
  return plain.subarray(0, plain.length - 1).toString('utf8')
}

describe('VAPID 密钥', () => {
  it('公钥是 65 字节的未压缩点、私钥 32 字节', () => {
    const k = mintVapidKeys()
    const pub = unb64url(k.publicKey)
    expect(pub.length).toBe(65)
    expect(pub[0]).toBe(0x04) // 未压缩点的标志字节
    expect(unb64url(k.privateKey).length).toBe(32)
  })

  it('base64url 里不许出现 + / = —— 它要进 HTTP 头和 URL', () => {
    for (let i = 0; i < 20; i++) {
      const k = mintVapidKeys()
      expect(k.publicKey).not.toMatch(/[+/=]/)
      expect(k.privateKey).not.toMatch(/[+/=]/)
    }
  })

  it('每次都是新的一对', () => {
    expect(mintVapidKeys().publicKey).not.toBe(mintVapidKeys().publicKey)
  })
})

describe('VAPID 的 Authorization 头', () => {
  const keys = mintVapidKeys()
  const EP = 'https://web.push.apple.com/QRSTUV/abcdef?x=1'
  const SUB = 'mailto:a@b.com'

  it('形状是 `vapid t=<jwt>, k=<公钥>`,而 k 就是订阅用的那把公钥', () => {
    const h = vapidAuthHeader(EP, keys, SUB)
    const m = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(h)
    expect(m).not.toBeNull()
    expect(m![2]).toBe(keys.publicKey)
  })

  // ★★ 这一条守的是"苹果 401 但错误信息看不出为什么"那个坑:node 默认签出 DER 包着的签名,
  //    而 JWS 的 ES256 要**裸的 r||s**。`verify` 这边也指定 ieee-p1363,所以签错了就验不过。
  it('签名是能用公钥验过的 ES256(而且是 raw r||s,64 字节)', () => {
    const h = vapidAuthHeader(EP, keys, SUB)
    const jwt = /t=([^,]+)/.exec(h)![1]!
    const [head, claims, sig] = jwt.split('.')
    expect(unb64url(sig!).length).toBe(64) // DER 的话会是 70 上下、而且长度不固定
    const pub = unb64url(keys.publicKey)
    const pubKey = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) },
      format: 'jwk'
    })
    const ok = cryptoVerify('sha256', Buffer.from(`${head}.${claims}`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, unb64url(sig!))
    expect(ok).toBe(true)
  })

  // ★ `aud` 给整条 URL 会被苹果 400,而那条错误信息里不会告诉你是这个原因。
  it('aud 是端点的**源**,不是整条 URL', () => {
    const h = vapidAuthHeader(EP, keys, SUB)
    const claims = JSON.parse(unb64url(/t=[^.]+\.([^.]+)\./.exec(h)![1]!).toString()) as { aud: string; sub: string; exp: number }
    expect(claims.aud).toBe('https://web.push.apple.com')
    expect(claims.sub).toBe(SUB)
  })

  it('exp 在 12 小时上下,而且**不超过**规范的 24 小时上限', () => {
    const now = 1_700_000_000_000
    const h = vapidAuthHeader(EP, keys, SUB, now)
    const { exp } = JSON.parse(unb64url(/t=[^.]+\.([^.]+)\./.exec(h)![1]!).toString()) as { exp: number }
    expect(exp).toBe(Math.floor(now / 1000) + 12 * 3600)
    expect(exp - Math.floor(now / 1000)).toBeLessThan(24 * 3600)
  })

  it('header 声明的就是 ES256', () => {
    const h = vapidAuthHeader(EP, keys, SUB)
    expect(JSON.parse(unb64url(/t=([^.]+)\./.exec(h)![1]!).toString())).toEqual({ typ: 'JWT', alg: 'ES256' })
  })
})

describe('内容加密(aes128gcm)', () => {
  it('字节布局:salt(16) || rs=4096(4) || idlen=65(1) || as_public(65) || 密文', () => {
    const { sub } = fakePhone()
    const body = encryptPayload(sub, 'x')
    expect(body.subarray(0, 16).length).toBe(16)
    expect(body.readUInt32BE(16)).toBe(4096)
    expect(body[20]).toBe(65)
    expect(body[21]).toBe(0x04) // as_public 也是未压缩点
    // 密文 = 明文(1) + 分隔符(1) + GCM tag(16) = 18
    expect(body.length).toBe(16 + 4 + 1 + 65 + 18)
  })

  it('每条推送的 salt 和临时公钥都是新的(复用等于两条共享 CEK)', () => {
    const { sub } = fakePhone()
    const a = encryptPayload(sub, 'same text')
    const b = encryptPayload(sub, 'same text')
    expect(a.subarray(0, 16).equals(b.subarray(0, 16))).toBe(false) // salt
    expect(a.subarray(21, 86).equals(b.subarray(21, 86))).toBe(false) // as_public
    expect(a.equals(b)).toBe(false)
  })

  // 自洽性检查 —— 见文件头那段"证不了什么"。
  it('手机那一侧解得回原文(中文、emoji、长正文都要过)', () => {
    for (const text of ['hi', '她想改一个文件,要不要允许?', '🍉'.repeat(50), JSON.stringify({ kind: 'permission', tool: 'Edit', n: 3 }), 'x'.repeat(3000)]) {
      const { sub, uaPrivate, authSecret } = fakePhone()
      expect(decrypt(encryptPayload(sub, text), uaPrivate, authSecret)).toBe(text)
    }
  })

  it('注入同样的 salt 和临时私钥 ⇒ 输出逐字节可复现(不然上面那条布局用例只是碰巧)', () => {
    const { sub } = fakePhone()
    const as = createECDH('prime256v1')
    as.generateKeys()
    const inject = { salt: Buffer.alloc(16, 7), asPrivate: as.getPrivateKey() }
    const a = encryptPayload(sub, 'deterministic', inject)
    const b = encryptPayload(sub, 'deterministic', inject)
    expect(a.equals(b)).toBe(true)
    expect(a.subarray(0, 16).equals(Buffer.alloc(16, 7))).toBe(true)
  })

  // 订阅里那两个值是**手机交上来的**,形状不能假定 —— 长度不对时必须当场说清楚是哪个字段,
  // 而不是让 AES 在几十行之后抛一句 "Invalid key length"。
  it('p256dh / auth 长度不对 ⇒ 报错点名那个字段', () => {
    const { sub } = fakePhone()
    expect(() => encryptPayload({ ...sub, keys: { ...sub.keys, p256dh: b64url(Buffer.alloc(32)) } }, 'x')).toThrow(/p256dh.*65.*32/)
    expect(() => encryptPayload({ ...sub, keys: { ...sub.keys, auth: b64url(Buffer.alloc(8)) } }, 'x')).toThrow(/auth.*16.*8/)
  })
})
