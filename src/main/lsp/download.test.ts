// download.ts 的单测 —— 下一个二进制包 + sha256 硬校验 + 解包 + 定位可执行文件
// (方案 设计文档 §16.3)。
//
// 全程不联网:`fetchImpl` 换成一个回真 `Response` 对象的假函数(`new Response(buf, {...})`,
// 这是 Node 内建的 WHATWG Response,`fetchAndUnpack` 读的 `.ok`/`.body`/`.headers` 都是
// 这个类真实支持的,不是我们自己拍脑袋拼的垫片)。
//
// tar.gz / tar.xz 这两档走真实 `tar` 命令(本机 `which tar` 有,GNU tar 1.35,`-xf` 能自己
// 认出 .gz/.xz),用 `execFileSync` 现造一份真 tarball 当夹具。zip 档复用 unzip.test.ts 里
// 同款"手搓最小合法 zip"的思路(本机没有 `zip` 命令)。

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { LspDownloadAsset } from '../../shared/lsp'
import { downloadWithResume, explainNetError, fetchAndUnpack, sha256File, thisPlatform } from './download'

const dirsToClean: string[] = []
afterEach(() => {
  for (const d of dirsToClean.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirsToClean.push(d)
  return d
}

// ─────────────────────────────────────────────────────────────────────────────
// 假 fetch —— 真 Response,只是不碰网络
// ─────────────────────────────────────────────────────────────────────────────

function fakeFetch(
  body: Buffer | null,
  opts: { status?: number; statusText?: string } = {}
): typeof fetch {
  return (async () =>
    new Response(body, { status: opts.status ?? 200, statusText: opts.statusText ?? 'OK' })) as unknown as typeof fetch
}

// ─────────────────────────────────────────────────────────────────────────────
// 手搓最小合法 zip(只用 store,method 0;压缩算法的正确性已经在 unzip.test.ts 验过,
// 这里只是把 fetchAndUnpack 的 zip 分支接到真解包器上,不重复测 inflate)。
// ─────────────────────────────────────────────────────────────────────────────

function buildZip(entries: { name: string; data: Buffer }[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // method 0 = store
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(0, 14) // crc(不校验)
    local.writeUInt32LE(e.data.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    const localOffset = offset
    localParts.push(local, nameBuf, e.data)
    offset += local.length + nameBuf.length + e.data.length

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(e.data.length, 20)
    central.writeUInt32LE(e.data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38) // external attrs:不写权限位,这份测不关心它
    central.writeUInt32LE(localOffset, 42)
    centralParts.push(central, nameBuf)
  }
  const centralStart = offset
  const central = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(centralStart, 16)
  return Buffer.concat([...localParts, central, eocd])
}

/** 用真 `tar` 现造一份 tarball(本机有 GNU tar,`-czf`/`-cJf` 两种都支持)。 */
function buildTarball(kind: 'tar.gz' | 'tar.xz', relPath: string, content: Buffer): Buffer {
  const srcRoot = tmpDir('lsp-dl-tarsrc-')
  const topDir = relPath.split('/')[0]!
  mkdirSync(dirname(join(srcRoot, relPath)), { recursive: true })
  writeFileSync(join(srcRoot, relPath), content)
  const outDir = tmpDir('lsp-dl-tarout-')
  const outFile = join(outDir, kind === 'tar.gz' ? 'out.tar.gz' : 'out.tar.xz')
  execFileSync('tar', [kind === 'tar.gz' ? 'czf' : 'cJf', outFile, '-C', srcRoot, topDir])
  return readFileSync(outFile)
}

// ─────────────────────────────────────────────────────────────────────────────
// thisPlatform —— 接受显式参数,不碰 process.platform
// ─────────────────────────────────────────────────────────────────────────────

describe('thisPlatform', () => {
  it('四种支持的组合原样认出', () => {
    expect(thisPlatform('darwin', 'arm64')).toBe('darwin-arm64')
    expect(thisPlatform('darwin', 'x64')).toBe('darwin-x64')
    expect(thisPlatform('linux', 'arm64')).toBe('linux-arm64')
    expect(thisPlatform('linux', 'x64')).toBe('linux-x64')
  })

  it('★ 不支持的平台/架构一律回 null,不是猜一个最接近的凑合', () => {
    expect(thisPlatform('win32', 'x64')).toBeNull()
    expect(thisPlatform('win32', 'arm64')).toBeNull()
    // mac 上的 32 位(早就没有了,但代码不该替它瞎猜成 x64/arm64 其中一个)
    expect(thisPlatform('darwin', 'ia32')).toBeNull()
    // Linux 32 位 arm(树莓派老型号这一类)
    expect(thisPlatform('linux', 'arm')).toBeNull()
    expect(thisPlatform('freebsd', 'x64')).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// sha256File —— 和 node:crypto 自己再算一遍比
// ─────────────────────────────────────────────────────────────────────────────

describe('sha256File', () => {
  it('流式算出来的摘要和 crypto 直接对 buffer 算的一致', async () => {
    const dir = tmpDir('lsp-dl-sha256file-')
    const content = Buffer.from('随便一些内容,足够跨好几个 chunk '.repeat(2000))
    const p = join(dir, 'f.bin')
    writeFileSync(p, content)
    const expected = createHash('sha256').update(content).digest('hex')
    expect(await sha256File(p)).toBe(expected)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// fetchAndUnpack
// ─────────────────────────────────────────────────────────────────────────────

describe('fetchAndUnpack —— HTTP 层的两种失败,各一句不同的话', () => {
  it('HTTP 非 2xx ⇒ 失败,错误里带着状态码', async () => {
    const asset: LspDownloadAsset = { url: 'https://example.invalid/x.bin', sha256: 'a'.repeat(64), unpack: 'raw' }
    // ⚠️ `sleepImpl` 是 2026-10-24 加重试之后**必须**带的:503 现在是"可重试",
    //    不抹掉退避的话这条用例要真等 2+6+15 秒,然后以超时的形式红 —— 看起来像产品坏了。
    const result = await fetchAndUnpack(asset, {
      scratchDir: tmpDir('lsp-dl-http-'),
      fetchImpl: fakeFetch(Buffer.from('error body'), { status: 503, statusText: 'Service Unavailable' }),
      sleepImpl: noSleep
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('503')
  })

  it('★ 没有回包体 ⇒ 失败,且和"HTTP 非 2xx"是两句不同的话(别合成一句"下载失败")', async () => {
    const asset: LspDownloadAsset = { url: 'https://example.invalid/x.bin', sha256: 'a'.repeat(64), unpack: 'raw' }
    const httpFail = await fetchAndUnpack(asset, {
      scratchDir: tmpDir('lsp-dl-http2-'),
      fetchImpl: fakeFetch(Buffer.alloc(0), { status: 500 }),
      sleepImpl: noSleep
    })
    const noBody = await fetchAndUnpack(asset, {
      scratchDir: tmpDir('lsp-dl-nobody-'),
      fetchImpl: fakeFetch(null)
    })
    expect(httpFail.ok).toBe(false)
    expect(noBody.ok).toBe(false)
    if (!httpFail.ok && !noBody.ok) {
      expect(noBody.error).toContain('没有回包体')
      expect(noBody.error).not.toBe(httpFail.error)
    }
  })
})

describe('fetchAndUnpack —— sha256 硬校验', () => {
  it('★★ 对得上 ⇒ ok,binAbs 指到真文件,内容原样(unpack: raw)', async () => {
    const content = Buffer.from('#!/bin/sh\necho ok\n')
    const sha256 = createHash('sha256').update(content).digest('hex')
    const asset: LspDownloadAsset = { url: 'https://example.invalid/tool-raw', sha256, unpack: 'raw' }
    const result = await fetchAndUnpack(asset, { scratchDir: tmpDir('lsp-dl-raw-'), fetchImpl: fakeFetch(content) })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(existsSync(result.binAbs)).toBe(true)
      expect(readFileSync(result.binAbs).equals(content)).toBe(true)
    }
  })

  it('★★ 对不上 ⇒ 整个失败,错误里同时有「期望值」「实得值」「url」—— 不是只说一句"校验失败"', async () => {
    const content = Buffer.from('totally real binary content, but not the pinned one')
    const realSha = createHash('sha256').update(content).digest('hex')
    const wrongSha = 'f'.repeat(64)
    const url = 'https://example.invalid/weird-name.bin'
    const asset: LspDownloadAsset = { url, sha256: wrongSha, unpack: 'raw' }
    const result = await fetchAndUnpack(asset, { scratchDir: tmpDir('lsp-dl-badsha-'), fetchImpl: fakeFetch(content) })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      // 分辨力:只断言 `ok === false` 的话,一个把"对不上"和"下载失败"合成一句话的
      // 实现照样能过。这三条必须**都**在,缺一个都意味着用户拿不到足够的信息去判断
      // "这是上游换了产物该升级,还是真被人动过该停手"。
      expect(result.error).toContain(wrongSha)
      expect(result.error).toContain(realSha)
      expect(result.error).toContain(url)
    }
  })
})

describe('fetchAndUnpack —— 五种 unpack', () => {
  it('gz:单文件 gzip,解开后内容和压缩前一致', async () => {
    const original = Buffer.from('gzipped content payload '.repeat(80))
    const gz = gzipSync(original)
    const sha256 = createHash('sha256').update(gz).digest('hex')
    const asset: LspDownloadAsset = { url: 'https://example.invalid/taplo.gz', sha256, unpack: 'gz' }
    const result = await fetchAndUnpack(asset, { scratchDir: tmpDir('lsp-dl-gz-'), fetchImpl: fakeFetch(gz) })
    expect(result.ok).toBe(true)
    if (result.ok) expect(readFileSync(result.binAbs).equals(original)).toBe(true)
  })

  it('zip:自带解包器,binAbs 落在 binPath 指的那条嵌套路径上', async () => {
    const toolContent = Buffer.from('#!/bin/sh\necho zip-tool\n')
    const zipBuf = buildZip([
      { name: 'readme.txt', data: Buffer.from('nothing to see here') },
      { name: 'bin/sub/tool', data: toolContent }
    ])
    const sha256 = createHash('sha256').update(zipBuf).digest('hex')
    const asset: LspDownloadAsset = {
      url: 'https://example.invalid/pkg.zip',
      sha256,
      unpack: 'zip',
      binPath: 'bin/sub/tool'
    }
    const result = await fetchAndUnpack(asset, { scratchDir: tmpDir('lsp-dl-zip-'), fetchImpl: fakeFetch(zipBuf) })
    expect(result.ok).toBe(true)
    if (result.ok) expect(readFileSync(result.binAbs).equals(toolContent)).toBe(true)
  })

  it('tar.gz:走真 tar -xf,binAbs 落在包内那条路径上', async () => {
    const content = Buffer.from('#!/bin/sh\necho tar-gz-tool\n')
    const tgz = buildTarball('tar.gz', 'pkgdir/bin/tool', content)
    const sha256 = createHash('sha256').update(tgz).digest('hex')
    const asset: LspDownloadAsset = {
      url: 'https://example.invalid/pkg.tar.gz',
      sha256,
      unpack: 'tar.gz',
      binPath: 'pkgdir/bin/tool'
    }
    const result = await fetchAndUnpack(asset, { scratchDir: tmpDir('lsp-dl-targz-'), fetchImpl: fakeFetch(tgz) })
    expect(result.ok).toBe(true)
    if (result.ok) expect(readFileSync(result.binAbs).equals(content)).toBe(true)
  })

  it('tar.xz:`-xf` 自己认出 xz,不用额外传 J —— 同一条 runTar 调用对两种压缩法都成立', async () => {
    const content = Buffer.from('#!/bin/sh\necho tar-xz-tool\n')
    const txz = buildTarball('tar.xz', 'pkgdir/bin/tool', content)
    const sha256 = createHash('sha256').update(txz).digest('hex')
    const asset: LspDownloadAsset = {
      url: 'https://example.invalid/pkg.tar.xz',
      sha256,
      unpack: 'tar.xz',
      binPath: 'pkgdir/bin/tool'
    }
    const result = await fetchAndUnpack(asset, { scratchDir: tmpDir('lsp-dl-tarxz-'), fetchImpl: fakeFetch(txz) })
    expect(result.ok).toBe(true)
    if (result.ok) expect(readFileSync(result.binAbs).equals(content)).toBe(true)
  })
})

describe('fetchAndUnpack —— 认哪个是可执行文件', () => {
  it('★★ binPath 指到解包目录外 ⇒ 拒绝,即便 sha256 真的对得上、包真的解开了', async () => {
    const scratch = tmpDir('lsp-dl-escape-')
    // ⚠️ 这是整条用例的关键:这个文件**真实存在**,而且就在 `pkg`(= scratch/pkg)的上一级。
    // 如果 fetchAndUnpack 里那道"解包目录之外"检查被删掉,`resolve(pkg, '../escape-target.txt')`
    // 会精确算到这个文件,`stat` 会成功,函数会**误判为成功**并把这个文件的路径当成可执行文件
    // 回出去 —— 这正是要挡的后门。换一个不存在的相对路径的话,删掉检查后下一步 `stat` 会
        // 自然 ENOENT,从而"闸删了也照样绿在走到了下一个错误上",测不出真正的问题。
    const outsideFile = join(scratch, 'escape-target.txt')
    writeFileSync(outsideFile, 'must never be reachable through binPath')

    const zipBuf = buildZip([{ name: 'bin/tool', data: Buffer.from('#!/bin/sh\necho hi\n') }])
    const sha256 = createHash('sha256').update(zipBuf).digest('hex')
    const asset: LspDownloadAsset = {
      url: 'https://example.invalid/pkg.zip',
      sha256,
      unpack: 'zip',
      binPath: '../escape-target.txt'
    }
    const result = await fetchAndUnpack(asset, { scratchDir: scratch, fetchImpl: fakeFetch(zipBuf) })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('解包目录之外')
  })

  it('binPath 在包里不存在 ⇒ 说"上游换了打包结构",不是一句模糊的"失败"', async () => {
    const zipBuf = buildZip([{ name: 'bin/tool', data: Buffer.from('ok') }])
    const sha256 = createHash('sha256').update(zipBuf).digest('hex')
    const asset: LspDownloadAsset = {
      url: 'https://example.invalid/pkg.zip',
      sha256,
      unpack: 'zip',
      binPath: 'bin/does-not-exist'
    }
    const result = await fetchAndUnpack(asset, {
      scratchDir: tmpDir('lsp-dl-missing-binpath-'),
      fetchImpl: fakeFetch(zipBuf)
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('上游换了打包结构')
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// 重试 + 断点续传 + 停表(2026-10-24,§16.11 ③ 的修)
//
// 起因是宿主 mac 上 kotlin 那趟:83.2MB 下到 20MB、780 秒之后吐出一句
// **「下载失败:terminated」**。三个缺口 —— 错误词是内部词、没有重试、断了从 0 开始。
//
// ⚠️ 这一组里**最该读的是「慢 ≠ 卡住」那一对**。原来那道闸是一个 20 分钟的总时长上限,
//    它在 26KB/s 的网上会把一个**正在正常前进**的下载掐掉,而掐出来的失败和真卡死
//    长得一模一样。所以下面那两条用的是**差不多的总时长、相反的结论** —— 这才是分辨力,
//    单测一条"卡住了会失败"是证明不了这件事的(总时长上限也能让它绿)。
// ═════════════════════════════════════════════════════════════════════════════

/**
 * 造一个**按脚本吐字节**的 Response。`chunks` 里每一项是「等 `afterMs` 毫秒,然后吐
 * `data`」;`data` 为 null 表示"吐完这一项就报错断开"(模拟对端掐连接)。
 */
function scriptedBody(
  chunks: { afterMs: number; data: Buffer | null }[],
  init: ResponseInit & { signal?: AbortSignal | null } = {}
): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of chunks) {
        await new Promise((r) => setTimeout(r, c.afterMs))
        // ⚠️ 这三行是这个假 fetch 里**最要紧**的部分。真 `fetch` 在 signal 一响时会把
        //    包体流一起掐掉;假的要是不管 signal,停表那道闸 `ac.abort()` 调了等于没调,
        //    于是「卡住」那条用例会**绿**——而绿的理由是夹具没模拟被测的那件事。
        //    (2026-10-24 第一版就是这么假绿的。)
        if (init.signal?.aborted) {
          controller.error(new DOMException('The operation was aborted', 'AbortError'))
          return
        }
        if (c.data === null) {
          controller.error(Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' }))
          return
        }
        controller.enqueue(new Uint8Array(c.data))
      }
      controller.close()
    }
  })
  return new Response(stream, { status: init.status ?? 200, headers: init.headers })
}

const noSleep = async (): Promise<void> => {}

describe('explainNetError —— 把内部词翻成能照着做事的话', () => {
  it("★ undici 的 `terminated` 不许原样吐给用户", () => {
    const out = explainNetError(new Error('terminated'))
    expect(out).not.toBe('terminated')
    expect(out).toContain('对端')
    // 分辨力:这不是"所有错都套一句模板"。认不出来的词要原样留着,
    // 因为那时候原话是唯一的线索。
    expect(explainNetError(new Error('某个我们没见过的错'))).toBe('某个我们没见过的错')
  })

  it('认 cause.code —— fetch 把真因藏在 cause 里', () => {
    const e = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    expect(explainNetError(e)).toContain('域名解析')
    const refused = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    expect(explainNetError(refused)).toContain('连不上对面')
    // 两句必须不一样:一个该去查 DNS/代理,一个该去查防火墙。
    expect(explainNetError(e)).not.toBe(explainNetError(refused))
  })
})

describe('downloadWithResume —— 断了从断点接着下', () => {
  it('★ 第一趟断在中间 ⇒ 第二趟带 Range,落盘的是完整内容', async () => {
    const dir = tmpDir('lsp-dl-resume-')
    const archive = join(dir, 'pkg.bin')
    const full = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    const head = full.subarray(0, 10)
    const tail = full.subarray(10)

    const seen: (string | null)[] = []
    let call = 0
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('range'))
      call++
      if (call === 1) {
        // 吐 10 个字节然后被对端掐断
        return scriptedBody([{ afterMs: 0, data: head }, { afterMs: 0, data: null }], {
          headers: { 'content-length': String(full.length) }
        })
      }
      // 206 + 只回尾巴。⚠️ 这里**刻意只回尾巴** —— 实现要是没认 206、拿 'w' 盖了文件,
      // 落盘的就只有尾巴,下面那条 equals 会红。
      return scriptedBody([{ afterMs: 0, data: tail }], {
        status: 206,
        headers: { 'content-range': `bytes 10-${full.length - 1}/${full.length}` }
      })
    }) as unknown as typeof fetch

    const r = await downloadWithResume('https://example.invalid/pkg.bin', archive, {
      fetchImpl,
      sleepImpl: noSleep
    })
    expect(r.ok).toBe(true)
    // 分辨力①:第二枪真的带了 Range,而且起点是**盘上真实的字节数**。
    expect(seen).toEqual([null, 'bytes=10-'])
    // 分辨力②:拼出来的是整包,不是尾巴、也不是头+整包。
    expect(readFileSync(archive)).toEqual(full)
  })

  it('★ 对面不认续传(发了 Range 却回 200)⇒ 从头盖掉,不许拼成双份', async () => {
    const dir = tmpDir('lsp-dl-no206-')
    const archive = join(dir, 'pkg.bin')
    const full = Buffer.from('ABCDEFGHIJ')
    let call = 0
    const notes: string[] = []
    const fetchImpl = (async () => {
      call++
      if (call === 1) return scriptedBody([{ afterMs: 0, data: full.subarray(0, 4) }, { afterMs: 0, data: null }])
      // 回 200 = 整个文件,忽略了我们的 Range
      return scriptedBody([{ afterMs: 0, data: full }])
    }) as unknown as typeof fetch

    const r = await downloadWithResume('https://example.invalid/pkg.bin', archive, {
      fetchImpl,
      sleepImpl: noSleep,
      onNote: (n) => notes.push(n)
    })
    expect(r.ok).toBe(true)
    // 这一条是**静默损坏**的防线:实现要是无脑 'a',落盘的是 `ABCD` + `ABCDEFGHIJ`,
    // 而那坨东西的表现不是"下载失败",是后面整包 sha256 莫名其妙对不上。
    expect(readFileSync(archive)).toEqual(full)
    expect(notes.some((n) => n.includes('不认断点续传'))).toBe(true)
  })

  it('★ 404 不重试,5xx 重试 —— 两种失败不是一回事', async () => {
    const dir = tmpDir('lsp-dl-retryability-')
    let hits = 0
    const r404 = await downloadWithResume('https://example.invalid/a.bin', join(dir, 'a.bin'), {
      fetchImpl: (async () => {
        hits++
        return new Response(null, { status: 404, statusText: 'Not Found' })
      }) as unknown as typeof fetch,
      sleepImpl: noSleep
    })
    expect(r404.ok).toBe(false)
    // 「这个东西就不对」重试多少次都一样,而每一趟都要等退避。
    expect(hits).toBe(1)

    let hits5 = 0
    const r500 = await downloadWithResume('https://example.invalid/b.bin', join(dir, 'b.bin'), {
      fetchImpl: (async () => {
        hits5++
        return new Response(null, { status: 503, statusText: 'Service Unavailable' })
      }) as unknown as typeof fetch,
      sleepImpl: noSleep
    })
    expect(r500.ok).toBe(false)
    // 分辨力:同一个函数、同一组 deps,只有状态码不同 ⇒ 次数必须不同。
    expect(hits5).toBe(4)
    if (!r500.ok) {
      expect(r500.error).toContain('重试 4 趟')
      expect(r500.error).toContain('一个字节都没下下来')
    }
  })

  it('重试到头的那句话要说出"最远下到哪儿"', async () => {
    const dir = tmpDir('lsp-dl-exhausted-')
    const archive = join(dir, 'pkg.bin')
    const fetchImpl = (async () =>
      scriptedBody([
        { afterMs: 0, data: Buffer.alloc(1048576 * 3) },
        { afterMs: 0, data: null }
      ])) as unknown as typeof fetch
    const r = await downloadWithResume('https://example.invalid/pkg.bin', archive, {
      fetchImpl,
      sleepImpl: noSleep
    })
    expect(r.ok).toBe(false)
    // 「失败了」和「失败了,但已经下到 12MB 了」对用户是两件事:后者说明网络是通的。
    if (!r.ok) expect(r.error).toMatch(/最远下到 \d+\.\dMB/)
  })

  it('外面取消 ⇒ 立刻停,不重试(那是用户自己按的)', async () => {
    const dir = tmpDir('lsp-dl-cancel-')
    const ac = new AbortController()
    let hits = 0
    const fetchImpl = (async () => {
      hits++
      ac.abort()
      return scriptedBody([{ afterMs: 5, data: null }])
    }) as unknown as typeof fetch
    const r = await downloadWithResume('https://example.invalid/c.bin', join(dir, 'c.bin'), {
      fetchImpl,
      sleepImpl: noSleep,
      signal: ac.signal
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('取消')
    expect(hits).toBe(1)
  })
})

describe('★★ 停表:「慢」和「卡住」必须分得开', () => {
  // ⚠️ 这一对是整组里唯一能证明"换掉总时长上限是对的"的东西。两条的**总时长差不多**
  //    (约 1.2s vs 约 0.7s),结论相反。原来那版 20 分钟总时长上限在这两条上会给出
  //    **同一个**结论(都成功 —— 因为都没到 20 分钟),也就是说它对这件事零分辨力;
  //    把它的阈值缩到这个量级的话,两条又会**一起红**。怎么调都分不开,这正是
  //    「量错了东西」的定义。
  const slowChunks = Array.from({ length: 12 }, () => ({ afterMs: 100, data: Buffer.from('x') }))

  it('每 100ms 来一个字节、一共跑 1.2 秒 ⇒ 成功(慢不是卡住)', async () => {
    const dir = tmpDir('lsp-dl-slow-')
    const archive = join(dir, 'slow.bin')
    const t0 = Date.now()
    const r = await downloadWithResume('https://example.invalid/slow.bin', archive, {
      fetchImpl: (async (_u: string, init?: RequestInit) =>
        scriptedBody(slowChunks, { signal: init?.signal })) as unknown as typeof fetch,
      sleepImpl: noSleep,
      stallMs: 200
    })
    expect(r.ok).toBe(true)
    expect(readFileSync(archive).length).toBe(12)
    // 钉死"它真的跑了比停表长得多的时间" —— 不然这条可能是在"根本没走到计时"上绿的。
    expect(Date.now() - t0).toBeGreaterThan(200)
  })

  it('开头来一下、然后 600ms 一个字节都没有 ⇒ 判成卡住', async () => {
    const dir = tmpDir('lsp-dl-stall-')
    const archive = join(dir, 'stall.bin')
    const r = await downloadWithResume('https://example.invalid/stall.bin', archive, {
      fetchImpl: (async (_u: string, init?: RequestInit) =>
        scriptedBody(
          [
            { afterMs: 0, data: Buffer.from('x') },
            { afterMs: 600, data: Buffer.from('y') }
          ],
          { signal: init?.signal }
        )) as unknown as typeof fetch,
      sleepImpl: noSleep,
      stallMs: 200
    })
    expect(r.ok).toBe(false)
    // 这句话要说出"停了多久",不是一句"超时" —— 前者能让他判断是不是自己断网了。
    if (!r.ok) expect(r.error).toContain('一个字节都没来')
  })
})
