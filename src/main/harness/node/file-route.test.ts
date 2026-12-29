import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseRangeHeader, resolveFileWithin, serveNodeFile } from './file-route'
import { FILE_ROUTE_MARK } from '../../harness-fs'

// ─────────────────────────────────────────────────────────────────────────────
// 节点侧 `GET /file`。这里测的是**闸门**和**Range 语义**两件事;鉴权与路由挂接在
// entry.test.ts 的 `/file` 那一组(那边有真令牌)。
// ─────────────────────────────────────────────────────────────────────────────

let sandbox = '' // 沙箱根(cwdRoot)
let proj = '' // 项目根,沙箱根之内
let outside = '' // 沙箱根**之外**的一棵树,用来验越界与软链

beforeAll(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'selena-fileroute-')))
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'selena-fileout-')))
  proj = join(sandbox, 'proj')
  mkdirSync(join(proj, 'assets'), { recursive: true })
  writeFileSync(join(proj, 'index.html'), '<h1>hi</h1>')
  writeFileSync(join(proj, 'assets', 'ten.bin'), '0123456789')
  writeFileSync(join(proj, 'empty.txt'), '')
  writeFileSync(join(outside, 'secret.txt'), 'nope')
  symlinkSync(join(outside, 'secret.txt'), join(proj, 'link.txt'))
})

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

describe('resolveFileWithin(三道闸)', () => {
  it('root 在沙箱内 + 相对路径 + 文件存在 → 绝对路径', () => {
    expect(resolveFileWithin(sandbox, proj, 'index.html')).toBe(join(proj, 'index.html'))
    expect(resolveFileWithin(sandbox, proj, 'assets/ten.bin')).toBe(join(proj, 'assets', 'ten.bin'))
  })

  it('root 越出沙箱根 → null(哪怕文件真在那儿)', () => {
    expect(resolveFileWithin(sandbox, outside, 'secret.txt')).toBeNull()
  })

  it('root 非绝对 / 非字符串 → null(不补默认值,更不当成沙箱根)', () => {
    expect(resolveFileWithin(sandbox, 'proj', 'index.html')).toBeNull()
    expect(resolveFileWithin(sandbox, null, 'index.html')).toBeNull()
    expect(resolveFileWithin(sandbox, 42, 'index.html')).toBeNull()
  })

  // ★ 绝对 path 必须拒:fs-core 会把它交给不认沙箱根的 `resolveExternalFile`
  //   (rpc.ts 顶注「关于绝对路径」)。这条塌了的表现不是报错,是 VM 里 /etc/passwd 能预览。
  it('path 是绝对路径 → null', () => {
    expect(resolveFileWithin(sandbox, proj, join(proj, 'index.html'))).toBeNull()
    expect(resolveFileWithin(sandbox, proj, '/etc/passwd')).toBeNull()
  })

  it('path 用 .. 爬出项目根 → null', () => {
    expect(resolveFileWithin(sandbox, proj, '../../etc/passwd')).toBeNull()
    expect(resolveFileWithin(sandbox, proj, '../nope.txt')).toBeNull()
  })

  // 纯字符串前缀比对会被软链带出沙箱 —— safeResolve 是 realpath 之后再比的,这条钉住它。
  it('项目内指向外面的软链 → null', () => {
    expect(resolveFileWithin(sandbox, proj, 'link.txt')).toBeNull()
  })

  it('目录 / 不存在 → null(目录不给列,也不自动找 index.html)', () => {
    expect(resolveFileWithin(sandbox, proj, 'assets')).toBeNull()
    expect(resolveFileWithin(sandbox, proj, '.')).toBeNull()
    expect(resolveFileWithin(sandbox, proj, 'ghost.html')).toBeNull()
  })
})

describe('parseRangeHeader', () => {
  it('没有 Range → null(发 200 整份)', () => {
    expect(parseRangeHeader(undefined, 10)).toBeNull()
    expect(parseRangeHeader('', 10)).toBeNull()
  })

  it('bytes=a-b / bytes=a- / bytes=-n', () => {
    expect(parseRangeHeader('bytes=2-5', 10)).toEqual({ start: 2, end: 5 })
    expect(parseRangeHeader('bytes=0-', 10)).toEqual({ start: 0, end: 9 })
    expect(parseRangeHeader('bytes=-3', 10)).toEqual({ start: 7, end: 9 })
    // 后缀比文件还长 → 就是整份,不是错。
    expect(parseRangeHeader('bytes=-999', 10)).toEqual({ start: 0, end: 9 })
  })

  it('末字节超出 → 夹到 size-1(合法请求,不是 416)', () => {
    expect(parseRangeHeader('bytes=5-999', 10)).toEqual({ start: 5, end: 9 })
  })

  // 语法非法一律 null → 当没有这个头发 200。RFC 7233 的原话,也比回 400 稳:
  // 一个 400 会让 <video> 直接放弃,而 200 整份至少能播。
  it('语法非法 → null', () => {
    expect(parseRangeHeader('bytes=5-3', 10)).toBeNull() // 末 < 首
    expect(parseRangeHeader('items=0-1', 10)).toBeNull() // 单位不是 bytes
    expect(parseRangeHeader('bytes=abc', 10)).toBeNull()
    expect(parseRangeHeader('bytes=1', 10)).toBeNull() // 没有横杠
    expect(parseRangeHeader('bytes=-x', 10)).toBeNull()
    expect(parseRangeHeader('bytes=1-x', 10)).toBeNull()
  })

  // 多段:multipart/byteranges 要自己拼 boundary,而没有浏览器会对预览发多段。当没有这个头。
  it('多段 → null(不装作支持)', () => {
    expect(parseRangeHeader('bytes=0-1,5-6', 10)).toBeNull()
  })

  it('语法对但要不到 → unsatisfiable(416)', () => {
    expect(parseRangeHeader('bytes=10-', 10)).toBe('unsatisfiable') // 起点 == size
    expect(parseRangeHeader('bytes=99-', 10)).toBe('unsatisfiable')
    expect(parseRangeHeader('bytes=-0', 10)).toBe('unsatisfiable') // 语法合法,要 0 个字节
    expect(parseRangeHeader('bytes=0-', 0)).toBe('unsatisfiable') // 空文件
  })
})

describe('serveNodeFile(裸 http,不含鉴权)', () => {
  let server: Server
  let port = 0

  beforeAll(async () => {
    server = createServer((req, res) => serveNodeFile(sandbox, req, res))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    port = (server.address() as AddressInfo).port
  })
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()))
  })

  const get = (rel: string, init?: RequestInit, root = proj) =>
    fetch(`http://127.0.0.1:${port}/file?root=${encodeURIComponent(root)}&path=${encodeURIComponent(rel)}`, init)

  it('200:全份字节 + content-type 来自那张共享表 + no-store', async () => {
    const res = await get('index.html')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('content-length')).toBe('11')
    expect(await res.text()).toBe('<h1>hi</h1>')
  })

  // ★ 这枚头是控制面分辨「文件没了」和「节点太旧」的**唯一**依据(老节点对 /file 回的是
  //   entry.ts 末尾那个光秃秃的 404)。所以每一个出口都得带,404 尤其。
  it('每个出口都带 x-selena-file 标记(200 / 206 / 404 / 416)', async () => {
    for (const res of [
      await get('index.html'),
      await get('assets/ten.bin', { headers: { range: 'bytes=0-1' } }),
      await get('ghost.html'),
      await get('assets/ten.bin', { headers: { range: 'bytes=99-' } })
    ]) {
      expect(res.headers.get(FILE_ROUTE_MARK)).toBe('1')
      await res.arrayBuffer() // 别把连接吊着
    }
  })

  it('206:Range 命中 → 部分字节 + content-range', async () => {
    const res = await get('assets/ten.bin', { headers: { range: 'bytes=2-5' } })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(res.headers.get('content-length')).toBe('4')
    expect(await res.text()).toBe('2345')
  })

  it('206:后缀式 bytes=-3 → 最后三字节', async () => {
    const res = await get('assets/ten.bin', { headers: { range: 'bytes=-3' } })
    expect(res.status).toBe(206)
    expect(await res.text()).toBe('789')
  })

  it('416:要不到的区间 → content-range: bytes */size,且不发字节', async () => {
    const res = await get('assets/ten.bin', { headers: { range: 'bytes=50-60' } })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */10')
    expect(await res.text()).toBe('')
  })

  it('语法非法的 Range → 当没有这个头,200 整份', async () => {
    const res = await get('assets/ten.bin', { headers: { range: 'bytes=xyz' } })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('0123456789')
  })

  it('HEAD → 只有头没有身体(Safari 播视频前爱先探一发)', async () => {
    const res = await get('assets/ten.bin', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('10')
    expect(await res.text()).toBe('')
  })

  it('空文件 → 200 + content-length: 0(不是 404)', async () => {
    const res = await get('empty.txt')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe('0')
  })

  // 越界和不存在合并报 404:分开说等于送对方一份免费的目录探测器(同 phone-server 那条)。
  it('越界 / 软链出界 / 不存在 → 一律 404,不分开说', async () => {
    expect((await get('secret.txt', undefined, outside)).status).toBe(404)
    expect((await get('link.txt')).status).toBe(404)
    expect((await get('ghost.html')).status).toBe(404)
    expect((await get('../../etc/passwd')).status).toBe(404)
  })

  it('POST → 405(这条路只读)', async () => {
    const res = await get('index.html', { method: 'POST' })
    expect(res.status).toBe(405)
  })
})
