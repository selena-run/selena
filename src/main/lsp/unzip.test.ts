// unzip.ts 的单测 —— 自带的 zip 解包器(见该文件头:本沙箱没有 `unzip` 命令,所以自己写的)。
//
// 本机没有 `zip` 命令(`which zip` 是空的),所以这里的 zip 都是自己用 Buffer 拼出来的
// 最小合法 zip(本地头 + 数据 + 中央目录 + EOCD)。CRC32 字段这里一律写 0 —— `unzip.ts`
// 本身不校验 CRC(只认 method/size/签名),拼一个真 CRC 对测试这个文件没有任何额外价值。
//
// 覆盖两种压缩法:method 0(store,数据原样抄)和 method 8(deflate,用 `zlib.deflateRawSync`
// 压、解开后用 `zlib.inflateRawSync` 反向核对 —— 这是本测试唯一会用到真实压缩算法的地方)。

import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { listZip, safeEntryName, unzipTo } from './unzip'

// ─────────────────────────────────────────────────────────────────────────────
// 手搓最小合法 zip
// ─────────────────────────────────────────────────────────────────────────────

interface RawEntry {
  /** 以 `/` 收尾 = 目录条目(和真实 zip 工具的约定一致,`unzip.ts` 就是靠这个判 isDir)。 */
  name: string
  data?: Buffer
  method?: 0 | 8 | number
  /** unix 权限位,**含文件类型位**(比如普通文件 `0o100755`)—— 和真实 zip 工具存的东西一样,
   *  `unzip.ts` 自己会用 `& 0o7777` 把类型位滤掉。缺省 0 = 不写(模拟 Windows 打的包)。 */
  mode?: number
}

/** 拼一个只含 `entries` 的合法 zip,回 Buffer。不追求通用,只覆盖这份测试要用到的字段。 */
function buildZip(entries: RawEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const rawData = e.data ?? Buffer.alloc(0)
    const method = e.method ?? 0
    const compData = method === 8 ? deflateRawSync(rawData) : rawData

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0, 6) // flags
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10) // mod time
    localHeader.writeUInt16LE(0, 12) // mod date
    localHeader.writeUInt32LE(0, 14) // crc32(不校验,见文件头)
    localHeader.writeUInt32LE(compData.length, 18)
    localHeader.writeUInt32LE(rawData.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28) // extra length

    const localOffset = offset
    localParts.push(localHeader, nameBuf, compData)
    offset += localHeader.length + nameBuf.length + compData.length

    // ⚠️ 不能直接写 `(e.mode ?? 0) << 16`:JS 的 `<<` 先把操作数转成 **有符号** Int32 再移位,
    // mode 一旦带上文件类型位(比如 `0o100644`)左移 16 位会越过 2^31,被解释成负数,
    // 下面 `writeUInt32LE` 直接 RangeError。`>>> 0` 把同一串比特重新解释成无符号 32 位。
    const external = ((e.mode ?? 0) << 16) >>> 0
    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4) // version made by
    centralHeader.writeUInt16LE(20, 6) // version needed
    centralHeader.writeUInt16LE(0, 8) // flags
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(0, 12) // mod time
    centralHeader.writeUInt16LE(0, 14) // mod date
    centralHeader.writeUInt32LE(0, 16) // crc32
    centralHeader.writeUInt32LE(compData.length, 20)
    centralHeader.writeUInt32LE(rawData.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30) // extra length
    centralHeader.writeUInt16LE(0, 32) // comment length
    centralHeader.writeUInt16LE(0, 34) // disk number start
    centralHeader.writeUInt16LE(0, 36) // internal attrs
    centralHeader.writeUInt32LE(external, 38)
    centralHeader.writeUInt32LE(localOffset, 42)

    centralParts.push(centralHeader, nameBuf)
  }

  const centralStart = offset
  const central = Buffer.concat(centralParts)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(centralStart, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, central, eocd])
}

const dirsToClean: string[] = []
afterEach(() => {
  for (const d of dirsToClean.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirsToClean.push(d)
  return d
}

function writeZip(entries: RawEntry[]): string {
  const dir = tmpDir('lsp-unzip-src-')
  const p = join(dir, 'a.zip')
  writeFileSync(p, buildZip(entries))
  return p
}

// ─────────────────────────────────────────────────────────────────────────────
// safeEntryName —— zip-slip 结构性杜绝的核心
// ─────────────────────────────────────────────────────────────────────────────

describe('safeEntryName', () => {
  it('★★ `..` 出现在任何位置都拒绝(直接在开头、夹在中间、反斜杠分隔的 windows 写法)', () => {
    expect(safeEntryName('../x')).toBeNull()
    expect(safeEntryName('a/../../x')).toBeNull()
    // 反斜杠也要当分隔符认:只认 `/` 的话,这整串会被当成**一个文件名**放过去,
    // 在 Windows 上那就是真的逃逸(见文件头 ⚠️ 注释)。
    expect(safeEntryName('a\\..\\..\\x')).toBeNull()
  })

  it('绝对路径 `/abs/x` 不拒绝,但把开头的 `/` 当噪音抹掉,归一成相对路径 `abs/x`', () => {
    // ⚠️ 这不是漏判:`join(destDir, 'abs/x')` 永远落在 destDir 之内,和 `abs/x` 本身
    // 没有任何区别 —— 真正危险的是 `..`,不是这一条。分辨力:如果实现把它当成"绝对路径
    // 直接拒绝"(回 null),这条断言会失败,逼着我把这句注释和实现对一遍再下结论。
    expect(safeEntryName('/abs/x')).toBe('abs/x')
  })

  it('★ windows 盘符段 `C:` 整条拒绝 —— 但只在它**独占一个 segment** 的时候', () => {
    // `C:\x` 按分隔符切开是 ['C:', 'x'],'C:' 单独成一段,精确匹配 `/^[A-Za-z]:$/` → 拒绝。
    expect(safeEntryName('C:\\x')).toBeNull()
    // `C:x` 中间没有分隔符,整个是**一个** segment「C:x」,不等于「C:」,正则要求整段匹配
    // (`^...$`),所以它不触发这条规则 —— 这是和上一行唯一的差异点,用来确认判据真的是
    // "这一段是不是恰好等于盘符",而不是"这一段里有没有冒号"。
    expect(safeEntryName('C:x')).toBe('C:x')
  })

  it('★★ 名字里含 NUL 一律拒绝 —— C 那侧的字符串会在这里截断,`a\\0/../../x` 能骗过前面的检查', () => {
    expect(safeEntryName('a\u0000/../../x')).toBeNull()
    expect(safeEntryName('ok\u0000')).toBeNull()
  })

  it('空名字、纯 `.`、纯 `/` 都归一成"无内容"(null),而不是报出一个看起来正常的路径', () => {
    expect(safeEntryName('')).toBeNull()
    expect(safeEntryName('.')).toBeNull()
    expect(safeEntryName('/')).toBeNull()
    expect(safeEntryName('./')).toBeNull()
  })

  it('正常的相对路径原样通过,中间的噪音(`./`、重复 `/`)被滤掉', () => {
    expect(safeEntryName('a/b/c.txt')).toBe('a/b/c.txt')
    expect(safeEntryName('./a//b/./c.txt')).toBe('a/b/c.txt')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// listZip / unzipTo —— 真造 zip 来测,覆盖 store(0)和 deflate(8)两种压缩法
// ─────────────────────────────────────────────────────────────────────────────

describe('listZip', () => {
  it('回出来的每条 ZipEntry 形状都对:isDir、method、两个 size、mode', async () => {
    const zip = writeZip([
      { name: 'sub/', method: 0 },
      { name: 'sub/file.txt', data: Buffer.from('hello'), method: 0, mode: 0o100644 },
      { name: 'no-mode.txt', data: Buffer.from('x'), method: 0 } // 不写 mode,模拟 windows 打的包
    ])
    const entries = await listZip(zip)
    expect(entries).toHaveLength(3)

    const dir = entries.find((e) => e.name === 'sub')!
    expect(dir.isDir).toBe(true)

    const file = entries.find((e) => e.name === 'sub/file.txt')!
    expect(file.isDir).toBe(false)
    expect(file.method).toBe(0)
    expect(file.uncompressedSize).toBe(5)
    // ⚠️ 存的是 `0o100644`(含文件类型位),读回来的 `mode` 已经被 `& 0o7777` 滤掉类型位 ——
    // 这正是"权限位照抄、文件类型位自己扔掉"这条规则真的生效了的证据,不是巧合为 0。
    expect(file.mode).toBe(0o644)

    const noMode = entries.find((e) => e.name === 'no-mode.txt')!
    // 没写 external attrs 的包,mode 必须是 0(调用方靠这个判断"这条不用 chmod")。
    expect(noMode.mode).toBe(0)
  })

  it('★★ 一条不安全的路径 ⇒ 整个 listZip 调用失败,报的是「不安全的路径」而不是「zip 坏了」', async () => {
    const zip = writeZip([{ name: '../evil.txt', data: Buffer.from('x') }])
    await expect(listZip(zip)).rejects.toThrow(/不安全的路径/)
  })

  it('zip64 认出来就报错退出,不猜着解 —— 错误里点名"zip64"', async () => {
    const buf = buildZip([{ name: 'a.txt', data: Buffer.from('x') }])
    // EOCD 固定是文件最后 22 字节(这里没有 comment)。条目数字段在 EOCD 内偏移 10 ——
    // 把它改成 0xffff,伪造出"这是 zip64"的信号(真实 zip64 包里这个字段就是哨兵值)。
    buf.writeUInt16LE(0xffff, buf.length - 22 + 10)
    const dir = tmpDir('lsp-unzip-zip64-')
    const p = join(dir, 'a.zip')
    writeFileSync(p, buf)
    await expect(listZip(p)).rejects.toThrow(/zip64/)
  })
})

describe('unzipTo', () => {
  it('store(method 0):目录条目、嵌套目录、普通文件、空文件,解出来内容和结构都对', async () => {
    const zip = writeZip([
      { name: 'top.txt', data: Buffer.from('top level'), method: 0 },
      { name: 'sub/', method: 0 },
      { name: 'sub/dir/', method: 0 },
      { name: 'sub/dir/nested.txt', data: Buffer.from('nested content'), method: 0 },
      { name: 'empty.bin', data: Buffer.alloc(0), method: 0 }
    ])
    const dest = tmpDir('lsp-unzip-dest-store-')
    const written = await unzipTo(zip, dest)

    expect(written.sort()).toEqual(['empty.bin', 'sub/dir/nested.txt', 'top.txt'].sort())
    expect(readFileSync(join(dest, 'top.txt'), 'utf-8')).toBe('top level')
    expect(readFileSync(join(dest, 'sub', 'dir', 'nested.txt'), 'utf-8')).toBe('nested content')
    expect(statSync(join(dest, 'empty.bin')).size).toBe(0)
    // 目录条目本身也要真的建出来(靠它下面的文件能落盘不能反推目录条目被处理过)。
    expect(statSync(join(dest, 'sub', 'dir')).isDirectory()).toBe(true)
  })

  it('deflate(method 8):解出来的内容和压缩前完全一致 —— 真的跑了 inflate,不是蒙对的', async () => {
    const original = Buffer.from('deflate me '.repeat(200), 'utf-8') // 有重复,压缩后明显变短
    const zip = writeZip([{ name: 'deflated.txt', data: original, method: 8 }])
    const dest = tmpDir('lsp-unzip-dest-deflate-')
    await unzipTo(zip, dest)
    const got = readFileSync(join(dest, 'deflated.txt'))
    expect(got.equals(original)).toBe(true)
  })

  it('权限位:zip 里存了 unix mode 就照着 chmod,这是"clangd 解出来不是 0644"那条规律的正面验证', async () => {
    const zip = writeZip([{ name: 'run.sh', data: Buffer.from('#!/bin/sh\necho hi\n'), method: 0, mode: 0o100755 }])
    const dest = tmpDir('lsp-unzip-dest-mode-')
    await unzipTo(zip, dest)
    const mode = statSync(join(dest, 'run.sh')).mode & 0o777
    expect(mode).toBe(0o755)
  })

  it('★★ zip-slip:一条坏条目(`../evil.txt`)出现在一条好条目之后,整包都不解,好条目也不落盘', async () => {
    // ⚠️ 顺序是故意的:好条目排在前面。如果实现是"边列目录边写文件、碰到坏的才中止",
    // `good.txt` 会先被写出去,只有 `evil.txt` 没写 —— 那不是文件头承诺的"整包拒绝"。
    // `unzip.ts` 的设计是先把整本中央目录读完、校验完,再开始写 —— 所以这里不该有任何
    // 文件落盘,这条断言专门钉死这一点。
    const zip = writeZip([
      { name: 'good.txt', data: Buffer.from('should never land'), method: 0 },
      { name: '../evil.txt', data: Buffer.from('zip slip'), method: 0 }
    ])
    const dest = tmpDir('lsp-unzip-dest-slip-')
    await expect(unzipTo(zip, dest)).rejects.toThrow()
    expect(existsSync(join(dest, 'good.txt'))).toBe(false)
    // 逃逸的目标(dest 的上一级)也绝不该出现 evil.txt —— 双重确认"整包没碰"。
    expect(existsSync(join(dest, '..', 'evil.txt'))).toBe(false)
  })

  it('★ 压缩法不是 store/deflate ⇒ 报"说得出缘由"的错(点名方法号和文件名),不是静默跳过或写出乱码', async () => {
    const zip = writeZip([{ name: 'weird.bin', data: Buffer.from('whatever'), method: 99 }])
    const dest = tmpDir('lsp-unzip-dest-badmethod-')
    await expect(unzipTo(zip, dest)).rejects.toThrow(/不认识的压缩法 99/)
    // 没有半成品文件残留(抛错之前就已经决定不写它)。
    expect(existsSync(join(dest, 'weird.bin'))).toBe(false)
  })

  // 读 /proc/self/fd 数"还指着这个文件的 fd" —— 只有 Linux 有;mac 上跳过(CI 跑在 Linux)。
  it.skipIf(!existsSync('/proc/self/fd'))(
    '★ 压缩法不认识而抛错时,不留下悬空的读流(不漏 fd)',
    async () => {
      // 回归:原先先建读流再判压缩法,throw 之后那条流没人 pipe 也没人 destroy。
      // 平时它的惰性 open 赶在 fd.close() 之前完成 → **漏一个 fd**;负载下 open 迟到、
      // 调用方已经删了目录 → ENOENT 没有监听器 → 进程级 uncaught(2026-10-31 全量单测撞到过)。
      // 后者靠时序撞,判不稳;前者是同一个病的稳态表现,判这个。
      const zip = writeZip([{ name: 'weird.bin', data: Buffer.from('whatever'), method: 99 }])
      const dest = tmpDir('lsp-unzip-dest-badmethod-fd-')
      await expect(unzipTo(zip, dest)).rejects.toThrow(/不认识的压缩法 99/)
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 10))
      const fdsOnZip = readdirSync('/proc/self/fd').filter((n) => {
        try {
          return readlinkSync(`/proc/self/fd/${n}`) === zip
        } catch {
          return false
        }
      })
      expect(fdsOnZip).toEqual([])
    },
  )
})
