// 真起一个 HTTPS + WebSocket 服务,然后攻击它。
//
// 为什么值得这么测:安全代码"看着对"和"真的对"差得很远。Host 检查写没写在鉴权之前、
// 令牌校验是不是真的挡得住升级、配对码能不能重放 —— 这些只有真发一个请求才知道。
// phone-server.ts 刻意不 import electron(依赖全注入)就是为了让这件事只花几行。

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import https from 'node:https'
import { connect as netConnect } from 'node:net'
import { randomBytes } from 'node:crypto'
import WebSocket from 'ws'
import { EventRing } from './event-ring'
import type { TLSSocket } from 'node:tls'
import { caFingerprint, ensureCert, ensureRelayLeaf } from './phone-cert'
import { hashToken } from './phone-auth'
import { OpRefusal } from './phone-op-error'
import { GzipLru, __resetGzipCacheForTest, startRemoteServer, staticCache, type RemoteDeps, type ServerHandle } from './phone-server'
import * as fsMod from 'node:fs'

// 透传的 readFileSync —— 只为数「发静态文件有没有在主线程上同步读」(P10)。
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return { ...real, readFileSync: vi.fn(real.readFileSync) }
})
import { MAX_VOICE_BYTES, MAX_WS_FRAME, VOICE_FRAME_BYTES, type RemoteDevice } from '../shared/remote'

const ADDR = '127.0.0.1'
// ⚠️ 端口按进程号散开,**不能写死**:写死的话两轮测试同时跑就撞端口,而 vitest 会把整个
// 文件报成 **skipped** —— 34 条静静地不跑,总数看着还挺像回事(2026-08-03 真遇到一次,
// 差点当成"这批测试没写进去")。
const PORT = 47317 + (process.pid % 300)
/** 中继(L4 透传那一档)。带 443:顺带钉住"中继按它自己的端口比"和"443 可省端口"。 */
const RELAY = 'relay.test.cn:443'
/** 中继的主机名 —— 走中继的连接 TLS 握手里 SNI 就是它(中继机靠它分流)。 */
const RELAY_HOST = 'relay.test.cn'
const IFACES = { lo0: [{ address: ADDR, family: 'IPv4', internal: false }] }

let dir = ''
let handle: ServerHandle
/** beforeAll 里那份依赖 —— 「关服务」那组要另起一台,共用它。 */
let sharedDeps: RemoteDeps
let ca = ''
const audits: string[] = []
// 就地增删(push / delete),整轮不重置 —— 用例之间刻意共享这份注册表(`devices.at(-1)`)。
const devices: RemoteDevice[] = []
const hashes: Record<string, string> = {}
const peers: string[] = []
/** 登记进扇出的 peer 对象 —— 测"推送真发到了哪几条 socket"要拿它。 */
const peerObjs = new Map<string, { send(c: string, p: unknown, seq: number): void; alive(): boolean }>()
const PEPPER = Buffer.alloc(32, 3)
/** 一张形状合法的预览票(`p-` + 32 hex)—— 形状不对的话路由在解析那一步就拒了。 */
const PREVIEW_TICKET = `p-${'a'.repeat(32)}`
/** 真的环 —— 补齐那条路必须走真实现,桩掉就是自问自答。 */
const ring = new EventRing()
/** 还在等人答的卡 —— 测「后来上线的屏幕也收得到」。 */
let live: Array<{ channel: string; payload: unknown }> = []

/** 带 CA 的请求 —— 顺带证明服务端真是 TLS。 */
function req(
  path: string,
  opts: { method?: string; body?: string | Buffer; host?: string; headers?: Record<string, string> } = {}
): Promise<{ code: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const r = https.request(
      // servername 必须显式给,否则 Node 会拿 Host 头去校验证书、请求还没发出去就自己拒了。
      // 给 '' 而不是 ADDR:ADDR 是 IP,Node 26 起 SNI 填 IP 直接抛(之前只是 DEP0123 警告);
      // '' = 不发 SNI,证书校验落回 `host`(还是 ADDR),和原来等价。
      { host: ADDR, servername: '', port: PORT, path, method: opts.method ?? 'GET', ca, headers: { host: opts.host ?? `${ADDR}:${PORT}`, ...opts.headers } },
      (res) => {
        let s = ''
        res.on('data', (d) => (s += d))
        res.on('end', () => resolve({ code: res.statusCode ?? 0, body: s, headers: res.headers }))
      }
    )
    r.on('error', reject)
    if (opts.body) r.write(opts.body)
    r.end()
  })
}

/** 用某个令牌开一条 WS。返回关闭码或 'open'。 */
function connect(token: string | null): Promise<string> {
  return new Promise((resolve) => {
    const protocols = token ? ['selena.v1', `tok.${token}`] : ['selena.v1']
    const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, protocols, { ca })
    const done = (v: string): void => {
      try { ws.close() } catch { /* ignore */ }
      resolve(v)
    }
    ws.on('message', (m) => {
      const o = JSON.parse(String(m)) as { t?: string }
      if (o.t === 'welcome') ws.send(JSON.stringify({ t: 'hello', proto: 1 }))
      if (o.t === 'resumed') done('open')
    })
    ws.on('unexpected-response', (_q, res) => done(`http-${res.statusCode}`))
    ws.on('error', (e) => done(`err-${(e as NodeJS.ErrnoException).code ?? e.message}`))
    setTimeout(() => done('timeout'), 4000)
  })
}

/**
 * 拿**原始字节**取一份静态资源 —— gzip 那几条只能这么测。
 *
 * 不复用上面的 `req`:它是 `s += d`,把 Buffer 按 utf8 拼起来。压过的字节里全是非法序列,
 * 那一步会静静地换成 U+FFFD,再解压就报 "incorrect header check" —— 报错指向 zlib,
 * 而真正的错在测试自己的收字节那一行。
 */
function raw(
  path: string,
  headers: Record<string, string> = {}
): Promise<{ code: number; body: Buffer; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const r = https.request(
      { host: ADDR, servername: '', port: PORT, path, ca, headers: { host: `${ADDR}:${PORT}`, ...headers } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (d: Buffer) => chunks.push(d))
        res.on('end', () => resolve({ code: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }))
      }
    )
    r.on('error', reject)
    r.end()
  })
}

/** 每次 transcribe 收到的 PCM —— 断言"手机送上来的字节原样到了识别那一步"。 */
const heard: Buffer[] = []
/** 每次 saveImage 收到的东西 —— 上传那条路要断言"没鉴权时一个字节都没往下走"。 */
const saved: Array<{ mediaType: string; bytes: string }> = []

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'selena-srv-'))
  const cert = await ensureCert(dir, [ADDR])
  ca = cert.caPem
  const deps: RemoteDeps = (sharedDeps = {
    pepper: PEPPER,
    // 和 phone-ipc 一样两张一起给:中继那张只签中继主机名(去掉端口)。
    cert: { ...cert, relay: await ensureRelayLeaf(dir, [RELAY_HOST]) },
    tokenHashes: () => hashes,
    addDevice: (d, h) => {
      devices.push(d)
      hashes[d.id] = h
      return true
    },
    touchDevice: () => undefined,
    deviceLabel: (id) => devices.find((d) => d.id === id)?.label ?? '手机',
    audit: (decision) => audits.push(decision),
    addPeer: (p) => {
      peers.push(p.id)
      peerObjs.set(p.id, p)
    },
    removePeer: (id) => {
      const i = peers.indexOf(id)
      if (i >= 0) peers.splice(i, 1)
      peerObjs.delete(id)
    },
    backlogSince: (after, channels) => ring.since(after, channels),
    livePrompts: () => live,
    readImage: (id) => (id === 'ok.png' ? { bytes: Buffer.from('PNGDATA'), mediaType: 'image/png' } : null),
    // 真闸门(白名单 + 尺寸 + 原子写)在 images.ts,它要 electron 的 userData,这儿起不来。
    // 这个替身只回答"路由把什么递了下来" —— 而 `null` 那一支正是格式不认的那条路。
    saveImage: (bytes, mediaType) => {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(mediaType)) return null
      saved.push({ mediaType, bytes: bytes.toString('utf8') })
      return `fake.${mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice(6)}`
    },
    // 真闸门在 phone-ipc 的 readPreviewFile(它要 electron,这儿起不来)。这个替身只负责
    // 让路由跑起来,好断言**响应头** —— 那四条才是这条路上最容易写错、且错了看不出来的东西。
    // async 是真实签名(远程引擎上的票要走一次节点 RPC 才拿到字节),所以替身也得是 ——
    // 用同步替身的话,「路由有没有正确 await」这件事就永远测不出来。
    readPreview: async (ticket, rest) => {
      // 模拟远程引擎那一跳 RPC 炸了(断线 / 超时)—— 和"票不对"回 null 是两种失败。
      if (ticket === PREVIEW_TICKET && rest === 'rpc-boom.html') throw new Error('节点 RPC 断了')
      return ticket === PREVIEW_TICKET && rest === 'ok.html'
        ? { bytes: Buffer.from('<h1>hi</h1>'), mediaType: 'text/html; charset=utf-8' }
        : null
    },
    // `arg.boom` 造两种失败:phone-ops 自己写的拒绝(`OpRefusal`),和下游冒上来、原文带路径的异常。
    runOp: async (op, arg) => {
      const boom = (arg as { boom?: string } | undefined)?.boom
      if (boom === 'refusal') throw new OpRefusal('这个项目里找不到这个文件。')
      if (boom === 'raw') throw new Error("ENOENT: no such file or directory, open '/Users/someone/secret.txt'")
      return { echoed: op }
    },
    transcribe: async (pcm) => {
      heard.push(pcm)
      return { ok: true, text: `听到 ${pcm.length} 字节` }
    }
  })
  handle = await startRemoteServer({ enabled: true, address: ADDR, hostnames: [], relayHosts: [RELAY], port: PORT, idleMinutes: 0, pauseOnLock: false }, IFACES, deps)
  expect(handle.state).toBe('running')
}, 60_000)

afterAll(async () => {
  await handle?.stop()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('HTTP 表面', () => {
  it('/health 通,而且不泄露任何指纹', async () => {
    const r = await req('/health')
    expect(r.code).toBe(200)
    expect(r.body).toBe('{"ok":true}')
    expect(r.body).not.toMatch(/selena|version/i)
  })

  it('CSP 响应头在,且不含 unsafe-inline / 通配 ws:', async () => {
    const r = await new Promise<Record<string, unknown>>((res) => {
      https.get({ host: ADDR, port: PORT, path: '/health', ca }, (x) => res(x.headers as Record<string, unknown>))
    })
    const csp = String(r['content-security-policy'])
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('unsafe-inline;')
    expect(csp).not.toMatch(/connect-src[^;]*\bws:\s/)
    // 手机直连火山识别语音要放行这一个 host。**只这一个** —— 这是整份策略里唯一一处出网,
    // 写宽了(比如 https:)就等于把"这个页面能往哪儿发数据"交给以后的自己去猜。
    const connect = /connect-src ([^;]*)/.exec(csp)?.[1] ?? ''
    expect(connect).toContain('https://openspeech.bytedance.com')
    expect(connect.match(/https:\/\/\S+/g) ?? [], '除了火山不该有别的 https 出口').toEqual([
      'https://openspeech.bytedance.com'
    ])
    expect(r['x-content-type-options']).toBe('nosniff')
    // 结构性防 CSRF:一个 cookie 都不发。
    expect(r['set-cookie']).toBeUndefined()
    expect(Object.keys(r).some((k) => k.startsWith('access-control-allow'))).toBe(false)
  })

  it('CA 证书下得到(手机第一次就靠它)', async () => {
    const r = await req('/ca.crt')
    expect(r.code).toBe(200)
    expect(r.body).toContain('BEGIN CERTIFICATE')
  })

  // ★ 防 DNS rebinding:把绑定地址当子串包进去也必须拒。
  it('Host 头不对一律 403,而且在鉴权之前', async () => {
    for (const bad of ['evil.com', `evil-${ADDR}.attacker.com:${PORT}`, `${ADDR}:1`, ADDR]) {
      expect((await req('/health', { host: bad })).code).toBe(403)
    }
  })

  // ★ 中继是 L4 透传:手机拨的是 `relay:443`,到这儿 Host 头原样是那一串。认它,但只认逐字那一串。
  it('中继的 Host 头放行,CSP 里也有它', async () => {
    expect((await req('/health', { host: RELAY })).code).toBe(200)
    expect((await req('/health', { host: 'relay.test.cn' })).code).toBe(200) // 443 省端口
    for (const bad of [`relay.test.cn:${PORT}`, 'relay.test.cn.evil.com:443', 'x.relay.test.cn:443']) {
      expect((await req('/health', { host: bad })).code).toBe(403)
    }
    const r = await new Promise<Record<string, unknown>>((res) => {
      https.get({ host: ADDR, port: PORT, path: '/health', ca }, (x) => res(x.headers as Record<string, unknown>))
    })
    expect(String(r['content-security-policy'])).toContain('wss://relay.test.cn:443')
  })

  it('没有的路径 404', async () => {
    expect((await req('/nope')).code).toBe(404)
  })
})

// ★ 中继把这个端口推上了公网(中继机按 SNI 做 L4 透传)。走中继进来的连接:证书只给中继域名那张,
//   路由只放 iOS 真会用的几条(2026-11-07,RS-1 / Q1)。判据是 **SNI**,所以下面故意把 Host 头
//   写成直连名字 —— 公网访客从旧证书里读得到它,拿 Host 判的话这一招就绕过去了。
describe('中继入口收窄(按 SNI)', () => {
  let token = ''
  beforeAll(async () => {
    const offer = handle.mintPairing()!
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '中继机' }) })
    token = (JSON.parse(r.body) as { token: string }).token
  })

  /** SNI 可选的请求。`agent:false`:每次新握手,不复用别的 SNI 留下的连接。返回对端证书的 SAN。 */
  function tls(
    servername: string,
    path: string,
    opts: { method?: string; body?: string | Buffer; host?: string; headers?: Record<string, string> } = {}
  ): Promise<{ code: number; body: string; san: string; headers: import('node:http').IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      const r = https.request(
        {
          host: ADDR, port: PORT, path, servername, ca, agent: false,
          method: opts.method ?? 'GET',
          headers: { host: opts.host ?? `${ADDR}:${PORT}`, ...opts.headers }
        },
        (res) => {
          const san = (res.socket as TLSSocket).getPeerCertificate().subjectaltname ?? ''
          let s = ''
          res.on('data', (d) => (s += d))
          res.on('end', () => resolve({ code: res.statusCode ?? 0, body: s, san, headers: res.headers }))
        }
      )
      r.on('error', reject)
      if (opts.body) r.write(opts.body)
      r.end()
    })
  }
  const relay = (path: string, opts?: Parameters<typeof tls>[2]): ReturnType<typeof tls> => tls(RELAY_HOST, path, opts)
  const bearer = (): Record<string, string> => ({ authorization: `Bearer ${token}` })

  // 握手能过本身就说明拿到的是中继那张:Node 按 servername 校主机名,直连那张不含 relay.test.cn。
  it('中继 SNI 上拿到的证书只含中继域名,同一个 CA 签的;直连那张不含中继', async () => {
    const r = await relay('/auth/check', { headers: bearer() })
    expect(r.san).toBe(`DNS:${RELAY_HOST}`)
    const direct = await req('/health')
    expect(direct.code).toBe(200)
    const directSan = await tls('localhost', '/health')
    expect(directSan.san).toContain('IP Address:127.0.0.1')
    expect(directSan.san).not.toContain(RELAY_HOST)
  })

  it('不鉴权的、配对的、PWA 的路由在中继上一律 404 —— Host 写成直连名字也一样', async () => {
    for (const host of [`${ADDR}:${PORT}`, RELAY]) {
      for (const p of ['/health', '/ca.crt', '/', '/boot.js', '/index.html', '/nope']) {
        expect((await relay(p, { host })).code, `${host} ${p}`).toBe(404)
      }
    }
  })

  // 越界用例让别的条件全成立:码是真的、直连兑换得了 —— 404 只能是中继闸给的,而且没有副作用。
  it('拿一个有效的配对码走中继兑换 → 404,不加设备、不记失败;同一个码走直连照样能兑', async () => {
    const offer = handle.mintPairing()!
    const before = devices.length
    const auditsBefore = audits.length
    const viaRelay = await relay('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '公网来的' }) })
    expect(viaRelay.code).toBe(404)
    expect(devices.length).toBe(before)
    expect(audits.slice(auditsBefore)).toEqual([])
    const direct = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '直连' }) })
    expect(direct.code).toBe(200)
  })

  it('iOS 在中继上要用的几条照常通:/auth/check、取图、传图、预览', async () => {
    expect((await relay('/auth/check')).code).toBe(401) // 走到了鉴权那一步,不是被闸挡在门外
    expect((await relay('/auth/check', { headers: bearer() })).code).toBe(200)
    expect((await relay('/img/ok.png', { headers: bearer() })).code).toBe(200)
    const savedBefore = saved.length
    const up = await relay('/img', { method: 'POST', body: 'PNGBYTES', headers: { ...bearer(), 'content-type': 'image/png' } })
    expect(up.code).toBe(200)
    expect(saved.length).toBe(savedBefore + 1)
    // `saved` 是整轮共享的,后面「图片」那组断言过它从空开始 —— 还原,别把这条漏给它。
    saved.splice(savedBefore)
    expect((await relay(`/preview/${PREVIEW_TICKET}/ok.html`)).code).toBe(200)
  })

  it('WebSocket 走中继:带令牌连得上,不带 401', async () => {
    // `servername` 会原样透传给 tls.connect(ws 的 tlsConnect),只是 @types/ws 的 ClientOptions 没写它 ——
    // 先放进一个变量再传,绕开对象字面量的多余属性检查。
    const tlsOpts = { ca, servername: RELAY_HOST }
    const ws = (tok: string | null): Promise<string> =>
      new Promise((resolve) => {
        const s = new WebSocket(`wss://${ADDR}:${PORT}/ws`, tok ? ['selena.v1', `tok.${tok}`] : ['selena.v1'], tlsOpts)
        const done = (v: string): void => {
          try { s.close() } catch { /* ignore */ }
          resolve(v)
        }
        s.on('message', (m) => {
          const o = JSON.parse(String(m)) as { t?: string }
          if (o.t === 'welcome') s.send(JSON.stringify({ t: 'hello', proto: 1 }))
          if (o.t === 'resumed') done('open')
        })
        s.on('unexpected-response', (_q, res) => done(`http-${res.statusCode}`))
        s.on('error', (e) => done(`err-${(e as NodeJS.ErrnoException).code ?? e.message}`))
        setTimeout(() => done('timeout'), 4000)
      })
    expect(await ws(token)).toBe('open')
    expect(await ws(null)).toBe('http-401')
  })

  // 证书藏住了直连名字,响应头不能再还回去。三档都钉:被闸拒的 404、放行路由上的 401/200、Host 不对的 403 ——
  // 而且对照组(直连)确实带着直连名字,证明这条断言不是因为 CSP 里压根没名字才绿的。
  it('中继上的响应头里没有直连名字:被拒的 404 不带安全头,其余的 CSP 只列中继', async () => {
    const all = (h: import('node:http').IncomingHttpHeaders): string => JSON.stringify(h)
    const denied = await relay('/health')
    expect(denied.code).toBe(404)
    expect(denied.headers['content-security-policy']).toBeUndefined()
    expect(all(denied.headers)).not.toContain(ADDR)
    for (const r of [
      await relay('/auth/check'),
      await relay('/auth/check', { headers: bearer() }),
      await relay('/auth/check', { host: 'evil.example:443' })
    ]) {
      expect([401, 200, 403]).toContain(r.code)
      expect(r.headers['content-security-policy'], String(r.code)).toContain(`wss://${RELAY}`)
      expect(all(r.headers), String(r.code)).not.toContain(ADDR)
    }
    const direct = await tls('localhost', '/health')
    expect(direct.headers['content-security-policy']).toContain(`wss://${ADDR}:${PORT}`)
  })

  it('直连 SNI 不受影响:同样这几条直连上照旧(/health、/ca.crt 200)', async () => {
    expect((await tls('localhost', '/health')).code).toBe(200)
    expect((await tls('localhost', '/ca.crt')).code).toBe(200)
  })
})

describe('图片', () => {
  let token = ''
  beforeAll(async () => {
    const offer = handle.mintPairing()!
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '图机' }) })
    token = (JSON.parse(r.body) as { token: string }).token
  })

  // ★ 这条路是**唯一**能把对话里的内容按需拉出去的 HTTP 端点 —— 不带令牌就必须 401,
  //   而且要在读盘之前拒。
  it('不带令牌 → 401,带了才给', async () => {
    expect((await req('/img/ok.png')).code).toBe(401)
    expect((await req('/img/ok.png', { headers: { authorization: 'Bearer ' + 'x'.repeat(43) } })).code).toBe(401)
    const ok = await req('/img/ok.png', { headers: { authorization: `Bearer ${token}` } })
    expect(ok.code).toBe(200)
    expect(ok.body).toBe('PNGDATA')
  })

  // ★ 边车文件被 gc 掉了 / 从没存过 —— 404,不是 500,更不是一片空白
  it('没有这张图 → 404', async () => {
    expect((await req('/img/nope.png', { headers: { authorization: `Bearer ${token}` } })).code).toBe(404)
  })

  // ── 上传(手机往电脑发图那条路)────────────────────────────────────────────
  // ★ 这是**整个远程通道上唯一一条往本机写字节的路**,所以三关都要真发一个请求验:
  //   令牌、Origin、体积。
  it('不带令牌 → 401,而且一个字节都没落盘', async () => {
    const r = await req('/img', { method: 'POST', body: Buffer.from('PNG'), headers: { 'content-type': 'image/png' } })
    expect(r.code).toBe(401)
    expect(saved).toHaveLength(0)
  })

  it('带令牌 → 回 content-id,字节和声明的类型原样到了存储那一步', async () => {
    const r = await req('/img', {
      method: 'POST',
      body: Buffer.from('IMAGEBYTES'),
      headers: { 'content-type': 'image/jpeg', authorization: `Bearer ${token}` }
    })
    expect(r.code).toBe(200)
    expect(JSON.parse(r.body)).toEqual({ id: 'fake.jpg' })
    expect(saved.at(-1)).toEqual({ mediaType: 'image/jpeg', bytes: 'IMAGEBYTES' })
  })

  // ★ `content-type: image/png; charset=x` 这种带参数的形式必须认得出来 —— 认不出就是
  //   "选了图、按了发送、回一句发不了",而原因藏在一个分号后面。
  it('content-type 带参数照样认', async () => {
    const r = await req('/img', {
      method: 'POST',
      body: Buffer.from('X'),
      headers: { 'content-type': 'image/PNG; charset=binary', authorization: `Bearer ${token}` }
    })
    expect(r.code).toBe(200)
    expect(saved.at(-1)?.mediaType).toBe('image/png')
  })

  // ★ 写路径要查 Origin。凭据是 `Authorization` 头、跨站带不上,这条是纵深 ——
  //   但它必须真的在,否则以后有人把凭据改成 cookie 就直接是个 CSRF 洞。
  it('Origin 不是自己 → 403', async () => {
    const r = await req('/img', {
      method: 'POST',
      body: Buffer.from('X'),
      headers: { 'content-type': 'image/png', authorization: `Bearer ${token}`, origin: 'https://evil.example' }
    })
    expect(r.code).toBe(403)
  })

  // ★ 存不下(格式不认)→ 415,不是 500;手机据此说"这个格式发不了"。
  it('存储拒了 → 415', async () => {
    const r = await req('/img', {
      method: 'POST',
      body: Buffer.from('<svg/>'),
      headers: { 'content-type': 'image/svg+xml', authorization: `Bearer ${token}` }
    })
    expect(r.code).toBe(415)
  })

  // ★ 超上限要**当场掐断**,不能把剩下的字节读完再拒 —— 那正是"我拒绝了,但内存已经吃满了"。
  //   连接被 destroy 时客户端拿到的是 ECONNRESET,那也算通过(重点是没落盘)。
  it('超过 8MB → 拒,而且没落盘', async () => {
    const before = saved.length
    const big = Buffer.alloc(9 * 1024 * 1024, 1)
    const code = await req('/img', {
      method: 'POST',
      body: big,
      headers: { 'content-type': 'image/png', authorization: `Bearer ${token}` }
    })
      .then((r) => r.code)
      .catch(() => 0)
    expect(code === 413 || code === 0).toBe(true)
    expect(saved).toHaveLength(before)
  })
})

// 手机上看会话里那些 .html 长什么样。这条路**故意没有 Authorization**(iframe 和它的子资源
// 都设不了请求头),凭据是 URL 里那张短期票。
//
// ★ 这一组的重点是**响应头**,不是路由通不通:四条头里任何一条写成应用那份的值,表现都是
//   「iframe 一片空白 / 主文档出来了但样式全没了」,而控制台要么只有一条含糊的 CSP 违规、
//   要么什么都没有。这类"错了看不出来"的东西只能靠断言钉住。
describe('HTML 预览', () => {
  const url = `/preview/${PREVIEW_TICKET}/ok.html`

  it('票对 → 给内容;票不对 / 文件不在 → 一律 404', async () => {
    const ok = await req(url)
    expect(ok.code).toBe(200)
    expect(ok.body).toBe('<h1>hi</h1>')
    // 票形状合法但不是签发过的那张
    expect((await req(`/preview/p-${'b'.repeat(32)}/ok.html`)).code).toBe(404)
    // 票形状不合法 —— 在解析那一步就该拒,压根不该走到 readPreview
    expect((await req('/preview/not-a-ticket/ok.html')).code).toBe(404)
    // 越界 / 不存在的文件:和"票不对"**同一个 404**,不分开说(分开说等于给一个探测本机
    // 文件系统的口子)
    expect((await req(`/preview/${PREVIEW_TICKET}/../../etc/passwd`)).code).toBe(404)
  })

  // R4:RPC 抛了对外仍是 404(不挂着、不分开说),但本机日志里得查得到「是 RPC 炸了」——
  // 不然手机上一个 404,分不清是票过期(常态)还是节点断了(要修)。
  it('读预览的 RPC 抛了 ⇒ 对外 404,本机日志留一条 remote:preview-read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect((await req(`/preview/${PREVIEW_TICKET}/rpc-boom.html`)).code).toBe(404)
      const logged = warn.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
      expect(logged).toContain('[remote:preview-read]')
      expect(logged).toContain('节点 RPC 断了')
    } finally {
      warn.mockRestore()
    }
  })

  // ★ `x-frame-options: DENY` 和 `frame-ancestors 'none'` 是应用那份头上的两条,照发的话
  //   同源父页面也框不了它 —— 表现就是一片空白。
  it('框得住:frame-ancestors 是 self,而且不发 x-frame-options', async () => {
    const r = await req(url)
    expect(String(r.headers['content-security-policy'])).toContain("frame-ancestors 'self'")
    expect(r.headers['x-frame-options']).toBeUndefined()
  })

  // ★ iframe 是 `sandbox="allow-scripts"` 且不带 allow-same-origin(否则页面里的脚本能读走
  //   localStorage 里的长期令牌)⇒ 它跑在**不透明源**里 ⇒ `CORP: same-origin` 会把它的
  //   css/图/字体逐个拦掉,而那些请求在 Network 里看着是成功的。
  it('子资源取得到:CORP 是 cross-origin', async () => {
    expect((await req(url)).headers['cross-origin-resource-policy']).toBe('cross-origin')
  })

  // ★ 应用那份 CSP 是 `default-src 'none'` + `script-src 'self'`,套在被预览的稿子上,它那些
  //   内联 <script> 一行都不会跑 —— 而 dev 下因为放宽过,它**看着是好的**,打包之后才坏。
  it('稿子的内联脚本跑得起来,但出不了网', async () => {
    const csp = String((await req(url)).headers['content-security-policy'])
    expect(csp).toContain("'unsafe-inline'")
    expect(csp).not.toContain("default-src 'none'")
    expect(csp).toContain("connect-src 'none'")
  })

  // 预览是"看"。别的动词一律 405 —— 而且不能让它掉进后面的静态资源分支。
  it('只认 GET/HEAD', async () => {
    expect((await req(url, { method: 'POST' })).code).toBe(405)
    expect((await req(url, { method: 'DELETE' })).code).toBe(405)
    expect((await req(url, { method: 'HEAD' })).code).toBe(200)
  })

  // 头部那颗刷新、和她改完文件之后重新看 —— 都靠重新发这个请求拿到新内容。
  it('不许缓存', async () => {
    expect((await req(url)).headers['cache-control']).toBe('no-store')
  })
})

// ★ 静态资源的传输。起因是手机端支持了 mermaid:一张流程图要拉 790kB 的 chunk,
//   而这台服务器此前**既不压也不许缓存**(见 phone-server.ts 的 `staticCache` 注释)。
//   隔着 ZeroTier,这两条各自都是"每次开有图的页面等几十秒"。
//
//   ⚠️ 测试环境里的静态根是 `src/mobile/`(DEFAULT_MOBILE_DIR = `__dirname/../mobile`,这些用例不传 mobileDir),
//      不是构建产物 out/mobile —— 所以下面拿的是源码目录里那几个真文件。
describe('静态资源:gzip 与缓存', () => {
  // 111KB 的 CSS,压缩比看得见;真产物里对应的是那个 683kB 的 mermaid 核心 chunk。
  const CSS = '/src/style.css'

  it('认 gzip 的客户端拿到压过的字节,解出来和文件逐字一样', async () => {
    const r = await raw(CSS, { 'accept-encoding': 'gzip, deflate, br' })
    expect(r.code).toBe(200)
    expect(r.headers['content-encoding']).toBe('gzip')
    // 逐字相等 —— "压坏了"这种错在浏览器里只表现成一片空白样式,回不到这一行。
    const want = readFileSync(join(__dirname, '../mobile/src/style.css'))
    expect(gunzipSync(r.body).equals(want)).toBe(true)
    // 真的省下了东西才算数(不然这条测试只是在证明"gzip 这个函数存在")。
    expect(r.body.length).toBeLessThan(want.length / 2)
  })

  // ⚠️ 少了 vary,一个不认 gzip 的客户端可能从中间缓存里拿到别人那份压过的字节 ——
  //    表现是满屏乱码,而且只在有代理的网络上复现。
  it('压过的响应带 vary: accept-encoding', async () => {
    expect(String((await raw(CSS, { 'accept-encoding': 'gzip' })).headers['vary'])).toBe('accept-encoding')
    // 没压的那次也要带:分岔是按请求头分的,和这一次压没压无关。
    expect(String((await raw(CSS, { 'accept-encoding': 'identity' })).headers['vary'])).toBe('accept-encoding')
  })

  it('不认 gzip 的客户端拿到原样字节', async () => {
    const r = await raw(CSS, { 'accept-encoding': 'identity' })
    expect(r.headers['content-encoding']).toBeUndefined()
    expect(r.body.equals(readFileSync(join(__dirname, '../mobile/src/style.css')))).toBe(true)
  })

  // 646 字节的 manifest:压完省不下一个 TLS 记录,却要烧一次 CPU。
  it('太小的不压', async () => {
    const r = await raw('/public/manifest.webmanifest', { 'accept-encoding': 'gzip' })
    expect(r.code).toBe(200)
    expect(r.headers['content-encoding']).toBeUndefined()
  })

  // PNG 已经是压好的,再压一遍只会变大一点点。
  it('图片不压,也不必分岔', async () => {
    const r = await raw('/public/icon-192.png', { 'accept-encoding': 'gzip' })
    expect(r.code).toBe(200)
    expect(r.headers['content-encoding']).toBeUndefined()
    expect(r.headers['vary']).toBeUndefined()
    expect(r.headers['cache-control']).toBe('public, max-age=3600')
  })

  // 反复压同一个 683kB 的 chunk 会一直占 zlib 的线程池,而这是主进程 —— 手机那条 WS 也在
  // 这儿。缓存命中的判据只能是"第二次拿到的字节和第一次一模一样"(没有别的可观测面)。
  it('压过的结果会被重用', async () => {
    const a = await raw(CSS, { 'accept-encoding': 'gzip' })
    const b = await raw(CSS, { 'accept-encoding': 'gzip' })
    expect(b.body.equals(a.body)).toBe(true)
  })

  // P10:三条分岔(不压 / 太小或不认 gzip / 压)都不许在主线程上同步读文件。
  it('★ 发静态文件不走 readFileSync(三条分岔都算)', async () => {
    // 先清缓存:不清的话「压」那一支命中前面用例的缓存、根本不读文件,这条就测不到它。
    __resetGzipCacheForTest()
    const spy = vi.mocked(fsMod.readFileSync)
    spy.mockClear()
    expect((await raw(CSS, { 'accept-encoding': 'gzip' })).code).toBe(200)
    expect((await raw(CSS, { 'accept-encoding': 'identity' })).code).toBe(200)
    expect((await raw('/public/icon-192.png', {})).code).toBe(200)
    const staticReads = spy.mock.calls.filter((c) => /[\\/]mobile[\\/]/.test(String(c[0])))
    expect(staticReads).toEqual([])
  })

  // P10:原先满了就整个 clear() —— 重建一次、新旧两版各拉一遍(实测够格的 92 个 ×2 > 128)
  // 就会把当前这版正在用的那批一起扔掉。
  describe('gzip 缓存逐出最久没用过的,而不是整个清空', () => {
    const b = (n: number): Buffer => Buffer.alloc(n, 1)

    it('★ 条数满了:扔最久没碰过的那一条,刚用过的留下', () => {
      const c = new GzipLru(3, 1 << 30)
      c.set('a', b(1))
      c.set('b', b(1))
      c.set('c', b(1))
      c.get('a') // a 刚用过 ⇒ 最旧的变成 b
      c.set('d', b(1))
      expect(c.size).toBe(3)
      expect(c.has('a')).toBe(true)
      expect(c.has('b')).toBe(false)
      expect(c.has('c')).toBe(true)
      expect(c.has('d')).toBe(true)
    })

    it('总字节超了也按同一个序逐出;单条超限的照留(只是挤不进别人)', () => {
      const c = new GzipLru(100, 10)
      c.set('a', b(4))
      c.set('b', b(4))
      c.set('c', b(4)) // 12 > 10 ⇒ 扔 a
      expect(c.has('a')).toBe(false)
      expect(c.bytes).toBe(8)
      c.set('huge', b(50))
      expect(c.size).toBe(1)
      expect(c.has('huge')).toBe(true)
      expect(c.bytes).toBe(50)
    })

    it('同一个键重放不重复计字节', () => {
      const c = new GzipLru(10, 100)
      c.set('a', b(30))
      c.set('a', b(20))
      expect(c.bytes).toBe(20)
      expect(c.size).toBe(1)
    })
  })

  // ★ 缓存头。纯函数直接测(phone-server.ts 里那段注释解释了为什么导出它)。
  describe('cache-control', () => {
    it('带内容哈希的构建产物 → immutable', () => {
      // 内容一变文件名就变,所以"永久"是字面真相,不是赌运气。
      expect(staticCache('/assets/index-BGSC_Q0H.js')['cache-control']).toBe('public, max-age=31536000, immutable')
      expect(staticCache('/assets/index-1VPyVodS.css')['cache-control']).toBe('public, max-age=31536000, immutable')
      // mermaid 那批按需 chunk 在子目录里,名字里还多一段 rollup 自己的后缀。
      expect(staticCache('/assets/vendor/flowDiagram-4HSFHLVR-CaVFEMOx.js')['cache-control']).toBe(
        'public, max-age=31536000, immutable'
      )
    })

    // ⚠️ 这一条是整节里最要紧的:index.html 是唯一那个名字固定、内容会变的文件。
    //    把它缓存住的表现是"我明明重新构建了,手机上还是老界面",刷新也不管用。
    it('index.html 一个字节都不许缓存', async () => {
      expect(staticCache('/index.html')['cache-control']).toBeUndefined()
      expect((await raw('/index.html')).headers['cache-control']).toBe('no-store')
      expect((await raw('/')).headers['cache-control']).toBe('no-store')
    })

    it('名字里没有哈希的就不敢当 immutable', () => {
      expect(staticCache('/assets/index.js')['cache-control']).toBeUndefined()
      // 哈希得是 8 位的那种;`-v2` 这类人手写的后缀不算。
      expect(staticCache('/assets/index-v2.js')['cache-control']).toBeUndefined()
      // 只有 assets/ 底下的才是 vite 出的产物;别处同名不作数。
      expect(staticCache('/src/index-BGSC_Q0H.js')['cache-control']).toBeUndefined()
    })

    it('图标和 manifest 还是那一小时', () => {
      expect(staticCache('/icon-192.png')['cache-control']).toBe('public, max-age=3600')
      expect(staticCache('/manifest.webmanifest')['cache-control']).toBe('public, max-age=3600')
    })
  })
})

// ★ 手机端拿这条路把「网断了」和「我被吊销了」分开 —— WS 握手的 401 在浏览器里只是 1006,
//   没有它,一台已经被吊销的手机会永远退避重连、屏幕上一句「断开了」。
describe('/auth/check(令牌还认不认)', () => {
  let token = ''
  let deviceId = ''
  beforeAll(async () => {
    const offer = handle.mintPairing()!
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '查机' }) })
    const got = JSON.parse(r.body) as { token: string; deviceId: string }
    token = got.token
    deviceId = got.deviceId
  })

  it('不带令牌 / 乱猜的令牌 → 401;带对的 → 200', async () => {
    expect((await req('/auth/check')).code).toBe(401)
    expect((await req('/auth/check', { headers: { authorization: 'Bearer ' + 'x'.repeat(43) } })).code).toBe(401)
    const ok = await req('/auth/check', { headers: { authorization: `Bearer ${token}` } })
    expect(ok.code).toBe(200)
    expect(ok.body).toBe('{"ok":true}')
  })

  // ★ 这条就是"手机不在场时被吊销"那一半:它回来时**必须**能问出 401,否则只能永远重连。
  it('设备被吊销之后,同一张令牌 → 401', async () => {
    delete hashes[deviceId]
    expect((await req('/auth/check', { headers: { authorization: `Bearer ${token}` } })).code).toBe(401)
  })

  it('Host 头不对时不回答(和别的端点同一条围栏)', async () => {
    expect((await req('/auth/check', { host: 'evil.com', headers: { authorization: `Bearer ${token}` } })).code).toBe(403)
  })
})

describe('配对', () => {
  it('还没生成码时,兑换端点等于不存在(404,没什么好探的)', async () => {
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: 'X'.repeat(20) }) })
    expect(r.code).toBe(404)
  })

  it('GET 兑换端点 405', async () => {
    expect((await req('/pair/claim')).code).toBe(405)
  })

  // ★ 码里那段 `&f=` 必须是**这台服务起用的那张 CA** 的指纹。
  //   拿错一张(比如叶证书、或者另一个目录下的 ca.crt)时,所有形状断言照样过,
  //   而手机那边每一次配对都会报「证书对不上」—— 和真被中间人了的现场一模一样。
  //   所以这里不比形状,直接和 `/ca.crt` 真发出去的那份字节对。
  it('二维码里的指纹 = /ca.crt 真发出去的那张证书', async () => {
    const offer = handle.mintPairing()!
    const served = (await req('/ca.crt')).body
    expect(offer.url).toContain(`&f=${caFingerprint(served).slice(0, 16)}`)
  })

  it('生成码 → 兑换拿到令牌 → 同一个码不能再用', async () => {
    const offer = handle.mintPairing()!
    expect(offer.url).toContain('/#p=')
    expect(offer.url).not.toContain('?')

    const ok = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: 'iPhone' }) })
    expect(ok.code).toBe(200)
    const { token, deviceId } = JSON.parse(ok.body) as { token: string; deviceId: string }
    expect(token).toHaveLength(43)
    expect(deviceId).toMatch(/^d-[0-9a-f]{12}$/)
    // ★ 服务端只留哈希 —— 明文令牌在这一次响应之后哪儿都不存在。
    expect(Object.values(hashes)).toContain(hashToken(token, PEPPER))
    expect(JSON.stringify(hashes)).not.toContain(token)

    const replay = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code }) })
    expect(replay.code).toBe(404)
  })

  // ★ 原生客户端的赛马种子:它要能对 LAN 和 ZeroTier 两个地址同时握手,而那份候选名单
  //   只能从这儿拿到第一份(之后由 welcome.hosts 刷新)。少了它,原生端只认配对时那一个
  //   地址 —— 换个网络就要重新配对,而那正是赛马要治的事。
  it('兑换回包里带着对外名字清单(原生端赛马的种子)', async () => {
    const offer = handle.mintPairing()!
    const ok = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '赛马机' }) })
    const { hosts, relayHosts } = JSON.parse(ok.body) as { hosts: string[]; relayHosts: string[] }
    // ★ 中继**单独**一个字段,不混进 hosts —— 混进去它就和直连同时起跑,不再是备用。
    expect(hosts).toEqual([ADDR])
    expect(relayHosts).toEqual([RELAY])
  })

  it('审计里记了配对,但绝不记码本身', async () => {
    expect(audits).toContain('remote-paired')
    expect(audits.join(',')).not.toMatch(/[0-9A-HJKMNP-TV-Z]{20}/)
  })
})

describe('WebSocket 鉴权', () => {
  let token = ''

  /** 连上并走完握手(**接进扇出发生在 `resumed` 之后**,不是 welcome 之后)。 */
  function helloed(since = 0): Promise<WebSocket> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca })
      ws.on('message', (m) => {
        const o = JSON.parse(String(m)) as { t?: string }
        if (o.t === 'welcome') ws.send(JSON.stringify({ t: 'hello', proto: 1, since }))
        if (o.t === 'resumed') resolve(ws)
      })
    })
  }

  beforeAll(async () => {
    const offer = handle.mintPairing()!
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '测试机' }) })
    token = (JSON.parse(r.body) as { token: string }).token
  })

  it('拿着令牌连得上', async () => {
    expect(await connect(token)).toBe('open')
  })

  // ★ 和 `/pair/claim` 里那份是同一个清单,但这一份是**每次连上都刷新**的 —— 原生端的
  //   候选地址靠它跟着网络变。配对时那一份只是种子:LAN 换了网段之后它就赛不动了。
  it('welcome 里带着当前的对外名字清单', async () => {
    const got = await new Promise<{ hosts?: string[]; relayHosts?: string[] }>((resolve) => {
      const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca })
      ws.on('message', (m) => {
        const o = JSON.parse(String(m)) as { t?: string; hosts?: string[]; relayHosts?: string[] }
        if (o.t === 'welcome') {
          ws.close()
          resolve(o)
        }
      })
    })
    expect(got.hosts).toEqual([ADDR])
    expect(got.relayHosts).toEqual([RELAY])
  })

  // ★ 鉴权在 upgrade 里做完才 handleUpgrade —— 没过连 WebSocket 对象都不创建。
  it('不给令牌 → 401', async () => {
    expect(await connect(null)).toBe('http-401')
  })

  it('乱猜的令牌 → 401', async () => {
    expect(await connect('x'.repeat(43))).toBe('http-401')
  })

  it('连上之后进了扇出;断开就摘掉', async () => {
    const ws = await helloed()
    expect(peers.length).toBeGreaterThan(0)
    // 报的是**设备 id**,不只是个数 —— 界面上"哪一行正连着"靠它(见 ServerHandle)。
    expect(handle.connectedDevices()).toEqual([devices.at(-1)!.id])
    ws.close()
    await new Promise((r) => setTimeout(r, 300))
    expect(peers).toHaveLength(0)
    expect(handle.connectedDevices()).toEqual([])
  })

  // ★ 只删记录不断线 = "看着吊销了其实还连着"。
  it('吊销时在线的连接被立刻掐断', async () => {
    const ws = await helloed()
    const closed = new Promise<number>((res) => ws.on('close', (c) => res(c)))
    handle.dropDevice(devices.at(-1)!.id)
    expect(await closed).toBe(4001)
    expect(peers).toHaveLength(0)
  })
})

describe('命令通道', () => {
  let token = ''
  beforeAll(async () => {
    const offer = handle.mintPairing()!
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '命令机' }) })
    token = (JSON.parse(r.body) as { token: string }).token
  })

  /** 连上、发一条、收一条。 */
  function ask(msg: unknown): Promise<Record<string, unknown>[]> {
    return new Promise((resolve) => {
      const got: Record<string, unknown>[] = []
      const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca })
      ws.on('message', (m) => {
        const o = JSON.parse(String(m)) as Record<string, unknown>
        if (o['t'] === 'welcome') return ws.send(JSON.stringify(msg))
        got.push(o)
        ws.close()
        resolve(got)
      })
      ws.on('error', () => resolve(got))
      setTimeout(() => { try { ws.close() } catch { /* ignore */ } ; resolve(got) }, 3000)
    })
  }

  it('ping → pong,而且 id 原样回(服务端从不自己发明 id)', async () => {
    const [r] = await ask({ t: 'ping', id: 'abc123' })
    expect(r).toEqual({ t: 'pong', id: 'abc123' })
  })

  it('白名单内的 op 能跑', async () => {
    const [r] = await ask({ t: 'req', id: 'q1', op: 'tasks.list' })
    expect(r).toMatchObject({ t: 'res', id: 'q1', ok: true, data: { echoed: 'tasks.list' } })
  })

  // phone-ops 里写给人看的那句要到手机上(原来一律被换成兜底句,iOS 上点文件打不开永远只有
  // 「这个操作没能完成。」);下游异常原文带路径,仍然不许过网。两条放一起,缺哪条都不算修好。
  it('OpRefusal 原样回,别的异常只回兜底句', async () => {
    const [a] = await ask({ t: 'req', id: 'q3', op: 'files.open', arg: { boom: 'refusal' } })
    expect(a).toEqual({ t: 'res', id: 'q3', ok: false, error: '这个项目里找不到这个文件。' })
    const [b] = await ask({ t: 'req', id: 'q4', op: 'files.open', arg: { boom: 'raw' } })
    expect(b).toEqual({ t: 'res', id: 'q4', ok: false, error: '这个操作没能完成。' })
    expect(JSON.stringify(b)).not.toContain('/Users')
  })

  // ★ 默认拒绝:不在白名单里的一律不理(不是回错误 —— 连"这个 op 存在过"都不透露)
  it('白名单外的 op 被静默丢弃', async () => {
    const got = await ask({ t: 'req', id: 'q2', op: 'tasks.remove' })
    expect(got).toEqual([])
  })

  it('相关性 id 形状不对(带路径穿越)也丢弃', async () => {
    const got = await ask({ t: 'req', id: '../../etc', op: 'tasks.list' })
    expect(got).toEqual([])
  })

  it('压根不是 JSON 也不会把服务打挂', async () => {
    const got = await ask('not json at all')
    expect(got).toEqual([])
    // 服务还活着
    expect((await req('/health')).code).toBe(200)
  })
})

describe('一台设备开了两条连接', () => {
  let token = ''
  beforeAll(async () => {
    const offer = handle.mintPairing()!
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '双连机' }) })
    token = (JSON.parse(r.body) as { token: string }).token
  })

  /** 连上并走完握手 —— **接进扇出发生在 `resumed` 之后**,不是 welcome 之后。 */
  function open(): Promise<WebSocket> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca })
      ws.on('message', (m) => {
        const o = JSON.parse(String(m)) as { t?: string }
        if (o.t === 'welcome') ws.send(JSON.stringify({ t: 'hello', proto: 1 }))
        if (o.t === 'resumed') resolve(ws)
      })
    })
  }

  /**
   * ★ peer 按**设备身份**登记(刷新页面不算换人),而一台设备可能同时有两个 Safari 标签页。
   *   原来是"一条连接一次 addPeer/removePeer" ⇒ 后来的顶掉先来的、后来的一关就把整台设备
   *   从扇出里摘了:手机还连着,却再也收不到任何推送,一点声响都没有。
   */
  it('推送发给这台设备的每一条连接;关掉一条,另一条照收', async () => {
    const a = await open()
    const b = await open()
    const id = `r:${devices.at(-1)!.id}`
    expect(peerObjs.has(id)).toBe(true)
    expect(peers.filter((p) => p === id)).toHaveLength(1) // 同一台设备只登记一次

    const got: string[] = []
    a.on('message', (m) => got.push(`a:${String(m)}`))
    b.on('message', (m) => got.push(`b:${String(m)}`))
    peerObjs.get(id)!.send('tasks:event', { kind: 'change' }, 1)
    await new Promise((r) => setTimeout(r, 250))
    expect(got.filter((x) => x.startsWith('a:'))).toHaveLength(1)
    expect(got.filter((x) => x.startsWith('b:'))).toHaveLength(1)

    // 关掉一条 —— 这台设备**仍然**在扇出里
    b.close()
    await new Promise((r) => setTimeout(r, 300))
    expect(peerObjs.has(id)).toBe(true)
    expect(peerObjs.get(id)!.alive()).toBe(true)
    got.length = 0
    peerObjs.get(id)!.send('tasks:event', { kind: 'change' }, 1)
    await new Promise((r) => setTimeout(r, 250))
    expect(got.filter((x) => x.startsWith('a:'))).toHaveLength(1)

    // 最后一条也关掉,才摘
    a.close()
    await new Promise((r) => setTimeout(r, 300))
    expect(peerObjs.has(id)).toBe(false)
  }, 20_000)

  // ★ 白名单不只管补齐 —— **实时那一路同样要筛**。2026-09-05 之前 peer.send 是全转发,
  //   `memory:event`(全量长期记忆)真的漏上过 wire,而手机端对它零消费,纯白送出门;
  //   shared/remote.ts 的 REMOTE_CHANNELS 注释里"默认拒绝"的门槛对实时路径等于没立。
  //   变异验证(已实跑核对):删掉 phone-server.ts peer.send 里那句 REMOTE_CHANNELS 判断
  //   → 本条变红(收到 3 帧而不是 1 帧)。
  it('实时推送按 REMOTE_CHANNELS 筛:白名单外的一帧都不上 wire', async () => {
    const ws = await open()
    const id = `r:${devices.at(-1)!.id}`
    const got: string[] = []
    ws.on('message', (m) => {
      const o = JSON.parse(String(m)) as { t?: string; channel?: string }
      if (o.t === 'ev') got.push(o.channel!)
    })
    peerObjs.get(id)!.send('memory:event', { kind: 'change', items: [] }, 7)
    peerObjs.get(id)!.send('run:runs-changed', { projectId: 'p', running: [] }, 8)
    peerObjs.get(id)!.send('agent:event', { kind: 'notice', runId: 't', text: 'x' }, 9)
    await new Promise((r) => setTimeout(r, 250))
    expect(got).toEqual(['agent:event'])
    ws.close()
    await new Promise((r) => setTimeout(r, 300))
  }, 20_000)
})

describe('断线重连的补齐', () => {
  let token = ''
  beforeAll(async () => {
    const offer = handle.mintPairing()!
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '重连机' }) })
    token = (JSON.parse(r.body) as { token: string }).token
  })

  /** 连上、报游标、收完补齐 —— 返回补到的 ev 和那条 resumed。 */
  function resume(since: number): Promise<{ evs: Array<Record<string, unknown>>; resumed: Record<string, unknown>; ws: WebSocket }> {
    return new Promise((resolve) => {
      const evs: Array<Record<string, unknown>> = []
      const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca })
      ws.on('message', (m) => {
        const o = JSON.parse(String(m)) as Record<string, unknown>
        if (o['t'] === 'welcome') return ws.send(JSON.stringify({ t: 'hello', proto: 1, since }))
        if (o['t'] === 'ev') return void evs.push(o)
        // 收完就关 —— 同一台设备的连接留着会让后面那条"上线计数"的断言读到旧的
        // (peer 按设备身份登记,第二条连接不会再 addPeer 一次)。
        if (o['t'] === 'resumed') {
          ws.close()
          resolve({ evs, resumed: o, ws })
        }
      })
    })
  }

  it('补的是游标之后那些,按序号顺序,一条不重', async () => {
    ring.reset()
    for (let i = 1; i <= 5; i++) ring.push('agent:event', { kind: 'notice', runId: 't', text: `第${i}条` })
    const { evs, resumed } = await resume(2)
    expect(evs.map((e) => e['seq'])).toEqual([3, 4, 5])
    expect(resumed).toMatchObject({ t: 'resumed', seq: 5, gap: false, count: 3 })
  })

  // ★ 首连不铺历史 —— 环里那点尾巴是半截,完整历史归冷底稿
  it('首连(since 0)一条都不补,只给起点', async () => {
    ring.reset()
    for (let i = 0; i < 3; i++) ring.push('agent:event', {})
    const { evs, resumed } = await resume(0)
    expect(evs).toEqual([])
    expect(resumed).toMatchObject({ seq: 3, count: 0, gap: false })
  })

  // ★ 这条最值钱:少画几条没人会发现,而"以为看到了全部"是这里最坏的失效
  it('那一段已经被挤掉了 → gap 为真,界面必须说出来', async () => {
    ring.reset()
    for (let i = 0; i < 3000; i++) ring.push('agent:event', {})
    const { resumed } = await resume(1)
    expect(resumed['gap']).toBe(true)
  }, 20_000)

  // ★ 白名单:扇出上跑的不止这几种,"默认转发一切"会让任何新加的内部广播自动流到网络那头
  it('不在白名单里的通道不补给手机', async () => {
    ring.reset()
    ring.push('agent:event', {})
    ring.push('selena:internal', { secret: 1 })
    ring.push('tasks:event', {})
    const { evs } = await resume(0 + 1)
    expect(evs.map((e) => e['channel'])).toEqual(['tasks:event'])
  })

  // ★ agent 可能在这台手机连上来**之前**就已经卡在一张卡上了 —— 只推"之后发生的事"的话
  //   它永远等不到那张卡,而界面上什么异常都没有(设计文档 记着的「后台项目弹卡永久停摆」
  //   就是这个形状)。
  it('还在等人答的卡,连上就补投一份', async () => {
    ring.reset()
    live = [{ channel: 'agent:permission-request', payload: { requestId: 'waiting-1', summary: '要不要跑这个命令' } }]
    const { evs } = await resume(0)
    live = []
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ channel: 'agent:permission-request', payload: { requestId: 'waiting-1' } })
  })

  // ★ 补齐和实时**不能交叉**(applyEvent 不幂等)。补完之前这条连接不该在扇出里。
  it('补齐没结束就不接进扇出', async () => {
    ring.reset()
    await new Promise((r) => setTimeout(r, 300)) // 等上面那些连接的 close 落地
    const before = peers.length
    const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca })
    await new Promise<void>((r) => {
      ws.on('message', (m) => {
        if ((JSON.parse(String(m)) as { t?: string }).t === 'welcome') r()
      })
    })
    expect(peers.length).toBe(before) // 只 welcome 过,还没说 hello ⇒ 还没上线
    ws.send(JSON.stringify({ t: 'hello', proto: 1, since: 0 }))
    await new Promise((r) => setTimeout(r, 300))
    expect(peers.length).toBe(before + 1)
    ws.close()
    await new Promise((r) => setTimeout(r, 300))
  })
})

describe('语音通道', () => {
  let token = ''
  beforeAll(async () => {
    const offer = handle.mintPairing()!
    const r = await req('/pair/claim', { method: 'POST', body: JSON.stringify({ code: offer.code, label: '语音机' }) })
    token = (JSON.parse(r.body) as { token: string }).token
  })

  /** 开一段 → 发若干二进制帧 → 收尾,拿回那条 res。 */
  function say(frames: Buffer[], id = 'v1', endId = id, ms = 4000): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca })
      ws.on('message', (m, isBinary) => {
        if (isBinary) return
        const o = JSON.parse(String(m)) as Record<string, unknown>
        if (o['t'] === 'welcome') {
          ws.send(JSON.stringify({ t: 'voice-begin', id }))
          for (const f of frames) ws.send(f)
          ws.send(JSON.stringify({ t: 'voice-end', id: endId }))
          return
        }
        ws.close()
        resolve(o)
      })
      ws.on('error', () => resolve(null))
      ws.on('close', (c) => resolve(c === 1000 ? null : { t: 'closed', code: c }))
      setTimeout(() => { try { ws.close() } catch { /* ignore */ } ; resolve(null) }, ms)
    })
  }

  it('一段录音原样到达识别那一步', async () => {
    const before = heard.length
    const r = await say([Buffer.alloc(2000, 1), Buffer.alloc(2000, 2)])
    expect(r).toMatchObject({ t: 'res', id: 'v1', ok: true, data: { text: '听到 4000 字节' } })
    // ★ 分帧发的必须拼回一整段,而且顺序不能乱 —— 拼错了识别出来是噪音,人只会觉得"它听不懂中文"
    const pcm = heard[before]!
    expect(pcm).toHaveLength(4000)
    expect(pcm[0]).toBe(1)
    expect(pcm[3999]).toBe(2)
  })

  // ★ 太短八成是误触(手指划过推话键),回一句人话比送去识别再回空字符串强
  it('太短 → 明说没录到,而且不去打扰识别', async () => {
    const before = heard.length
    const r = await say([Buffer.alloc(100)], 'v2')
    expect(r).toMatchObject({ t: 'res', id: 'v2', ok: false })
    expect(String(r!['error'])).toContain('太短')
    expect(heard).toHaveLength(before)
  })

  it('对不上的 id 不会把另一段录音的结果安给它', async () => {
    const r = await say([Buffer.alloc(4000)], 'v3', 'v4')
    expect(r).toMatchObject({ t: 'res', id: 'v4', ok: false })
  })

  // ★ 忘了松手不该变成"语音坏了" —— 停止累积但继续接,收尾时如实说
  it('超长 → 停止累积,end 时说"太长了",服务不受影响', async () => {
    const before = heard.length
    // 帧大小卡在 ws 的 maxPayload 之下 —— 超了会掐断整条连接,那是另一回事(见下一条)
    const big = Buffer.alloc(200 * 1024)
    const n = Math.ceil(MAX_VOICE_BYTES / big.length) + 1
    const r = await say(Array.from({ length: n }, () => big), 'v5', 'v5', 30_000)
    expect(r).toMatchObject({ t: 'res', id: 'v5', ok: false })
    expect(String(r!['error'])).toContain('太长')
    expect(heard).toHaveLength(before)
    expect((await req('/health')).code).toBe(200)
  }, 40_000)

  // ★ 单帧超过 maxPayload 会掐断整条连接 —— 所以手机必须按 VOICE_FRAME_BYTES 切,
  //    这条钉住"那个常量真的在安全线以下",而不是靠人记得。
  it('分帧大小的约定在安全线以下', () => {
    expect(VOICE_FRAME_BYTES).toBeLessThan(MAX_WS_FRAME)
  })

  // ★ 没开始就发二进制:丢掉。别猜它想干嘛,更别当成一段录音的开头
  it('没在录音时来的二进制被丢弃', async () => {
    const before = heard.length
    const got = await new Promise<Record<string, unknown>[]>((resolve) => {
      const out: Record<string, unknown>[] = []
      const ws = new WebSocket(`wss://${ADDR}:${PORT}/ws`, ['selena.v1', `tok.${token}`], { ca })
      ws.on('message', (m) => {
        const o = JSON.parse(String(m)) as Record<string, unknown>
        if (o['t'] === 'welcome') {
          ws.send(Buffer.alloc(4000))
          setTimeout(() => { ws.close(); resolve(out) }, 400)
          return
        }
        out.push(o)
      })
      ws.on('error', () => resolve(out))
    })
    expect(got).toEqual([])
    expect(heard).toHaveLength(before)
  })
})

describe('起不来的时候要说人话', () => {
  it('ZeroTier 没上线(地址不在网卡上)→ waiting-network,不是 error', async () => {
    const h = await startRemoteServer(
      { enabled: true, address: '172.20.99.99', hostnames: [], relayHosts: [], port: PORT + 1, idleMinutes: 0, pauseOnLock: false },
      IFACES,
      {} as RemoteDeps
    )
    expect(h.state).toBe('waiting-network')
    expect(h.message).toContain('ZeroTier')
  })

  it('没选地址 → error 且说清要去干嘛', async () => {
    const h = await startRemoteServer(
      { enabled: true, address: '', hostnames: [], relayHosts: [], port: PORT + 2, idleMinutes: 0, pauseOnLock: false },
      IFACES,
      {} as RemoteDeps
    )
    expect(h.state).toBe('error')
    expect(h.message).toContain('地址')
  })
})

// ★ 2026-11-30:`stop()` 等一条不肯走的连接等了一个多小时,phone-ipc 的网卡巡检被它的锁永久卡死,
//   换网后手机一直绕中继。这组钉「不管谁赖着,stop() 都在宽限期附近返回」,而且赖着的那条真被断了。
//   旧写法下:裸 TCP 那条要等 TLS 握手超时(120s),WS 那条要等 ws 的 closeTimeout(30s)——
//   都远超下面的上限,所以这两条在旧代码上是红的(超时),不是"恰好也绿"。
describe('关服务', () => {
  const PORT2 = PORT + 300
  /** 宽限期(STOP_GRACE_MS = 2s)+ 掐断后的余量。 */
  const LIMIT_MS = 4_000

  async function boot(): Promise<ServerHandle> {
    const h = await startRemoteServer(
      { enabled: true, address: ADDR, hostnames: [], relayHosts: [], port: PORT2, idleMinutes: 0, pauseOnLock: false },
      IFACES,
      sharedDeps
    )
    expect(h.state).toBe('running')
    return h
  }

  async function timedStop(h: ServerHandle): Promise<number> {
    const t0 = Date.now()
    await h.stop()
    return Date.now() - t0
  }

  it('只连上 TCP、一个字节都不发的连接,不拖住 stop()', async () => {
    const h = await boot()
    const sock = netConnect(PORT2, ADDR)
    await new Promise((r) => sock.once('connect', r))
    const gone = new Promise((r) => sock.once('close', r))
    sock.on('error', () => undefined)
    expect(await timedStop(h)).toBeLessThan(LIMIT_MS)
    await gone // 不只是 stop() 返回了 —— 那条连接真被服务端断了
  }, 15_000)

  it('不回关闭帧的 WebSocket,不拖住 stop()', async () => {
    const h = await boot()
    const token = randomBytes(32).toString('base64url')
    hashes['dev-stop-probe'] = hashToken(token, PEPPER)
    try {
      const ws = new WebSocket(`wss://${ADDR}:${PORT2}/ws`, ['selena.v1', `tok.${token}`], { ca })
      ws.on('error', () => undefined)
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('unexpected-response', (_q, res) => reject(new Error(`升级被拒 ${res.statusCode}`)))
      })
      const gone = new Promise((r) => ws.once('close', r))
      // 读侧停住:服务端的关闭帧收不到,也就永远不回 —— 等价于「对端已经不在了」。
      ;(ws as unknown as { _socket: import('node:net').Socket })._socket.pause()
      expect(await timedStop(h)).toBeLessThan(LIMIT_MS)
      ;(ws as unknown as { _socket: import('node:net').Socket })._socket.resume()
      await gone
    } finally {
      delete hashes['dev-stop-probe']
    }
  }, 15_000)
})
