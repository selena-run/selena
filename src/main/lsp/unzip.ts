// ─────────────────────────────────────────────────────────────────────────────
// 自带的 zip 解包 —— **控制面和执行节点跑的是这同一份**(同 `install.ts` / `ask.ts`)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §16.3。
//
// ## 为什么不调 `unzip`
//
// 它**不是一个能假设存在的命令**。2026-10-22 实测:本仓这台 Linux 沙箱(和 colima 里那个
// 节点同族的最小镜像)`command -v unzip` 是空的;mac 上有,但那只是 mac。A 档十条里有四条
// 是 zip(clangd / clojure / nim 的 mac 档 / terraform-ls),靠外部命令的话这四条会在
// 「装进 VM」那一档整体失败,而失败信息是 `spawn unzip ENOENT` —— 和"这个 server 装不上"
// 看起来毫无关系。
//
// `tar` 不同:mac 自带 bsdtar、所有 Linux 发行版自带 GNU tar,而且两边都认 `.gz`/`.xz`。
// 那一档照旧走外部命令(见 `install.ts`)。
//
// ## 顺带得到的:zip-slip 是**结构性**杜绝的,不是靠检查
//
// 条目名里带 `../` 或绝对路径的 zip 可以把文件写到解包目录之外(CVE-2018-1002200 那一族)。
// 这里不是"先拼路径再判在不在目录里"——而是**根本不用条目名拼路径**:名字先过
// `safeEntryName()` 剁成一串干净的 segment,`..`/绝对路径/盘符/NUL 一律当坏条目**拒绝整个包**
// (不是跳过那一条 —— 一个会往你 `~/.ssh` 里写东西的包,剩下的部分也不值得信)。
//
// ## 不支持的
//
//  · **zip64**。认出来就报错退出,不猜着解(猜错的表现是解出一堆截断的文件,而退出码是 0)。
//    A 档那四个包最大 112MB,离 4GB 远得很。
//  · deflate 以外的压缩法(bzip2/lzma/zstd 的 zip 变体)。同样是认出来就报错。

import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, open, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createInflateRaw } from 'node:zlib'

/** 中央目录里的一条。`mode` 是从 external attributes 高 16 位取的 unix 权限位,取不到是 0。 */
export interface ZipEntry {
  /** 已经过 `safeEntryName` 清洗的相对路径(分隔符一律 `/`)。 */
  name: string
  isDir: boolean
  mode: number
  method: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
}

const SIG_EOCD = 0x06054b50
const SIG_CEN = 0x02014b50
const SIG_LOC = 0x04034b50
const SIG_EOCD64_LOC = 0x07064b50

/**
 * 把一个条目名剁成**安全的相对路径**,不安全就回 null。
 *
 * ⚠️ 回 null 的调用方必须**整包拒绝**,不是跳过这一条。见文件头。
 */
export function safeEntryName(raw: string): string | null {
  // NUL:C 那侧的路径在这里截断,`a\0/../../x` 过了 JS 的检查、落到 syscall 上是别的东西。
  if (raw.includes('\u0000')) return null
  // 反斜杠也当分隔符:Windows 打出来的 zip 用它,只认 `/` 的话 `..\..\x` 会被当成一个文件名
  // 整体放过去 —— 在 Windows 上那就是逃逸(我们不跑 Windows,但别留一个"换个平台就坏"的洞)。
  const parts = raw.split(/[/\\]/)
  const out: string[] = []
  for (const p of parts) {
    if (p === '' || p === '.') continue // 开头的 `/`、中间的 `//`、`./` —— 都只是噪音
    if (p === '..') return null
    // `C:` 这种盘符段。单独判是因为它不含分隔符,上面那些都拦不住。
    if (/^[A-Za-z]:$/.test(p)) return null
    out.push(p)
  }
  return out.length > 0 ? out.join('/') : null
}

/** 读文件尾部找 EOCD。comment 最长 65535,所以最多回看 65557 字节。 */
async function findEocd(fd: Awaited<ReturnType<typeof open>>, size: number): Promise<Buffer> {
  const want = Math.min(size, 65557)
  const buf = Buffer.alloc(want)
  await fd.read(buf, 0, want, size - want)
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return buf.subarray(i)
  }
  throw new Error('不是一个 zip(找不到 EOCD 记录)')
}

/**
 * 列出包里有哪些条目。**只读中央目录**,不碰内容。
 *
 * 清单生成器拿它核「可执行文件在包里的哪条路径上」—— 那个值必须是**量出来的**,
 * 不是照着 README 抄的。
 */
export async function listZip(zipPath: string): Promise<ZipEntry[]> {
  const fd = await open(zipPath, 'r')
  try {
    const { size } = await fd.stat()
    const eocd = await findEocd(fd, size)

    // zip64:EOCD 前面会有一条 locator。认出来就退,别拿 32 位的字段去读一个 64 位的包。
    if (eocd.readUInt16LE(10) === 0xffff || eocd.readUInt32LE(16) === 0xffffffff) {
      throw new Error('这是个 zip64 包,本解包器不支持')
    }
    const count = eocd.readUInt16LE(10)
    const cenSize = eocd.readUInt32LE(12)
    const cenOff = eocd.readUInt32LE(16)
    if (cenOff + cenSize > size) throw new Error('zip 的中央目录偏移越界 —— 包是坏的或被截断了')

    const cen = Buffer.alloc(cenSize)
    await fd.read(cen, 0, cenSize, cenOff)

    const out: ZipEntry[] = []
    let p = 0
    for (let i = 0; i < count; i++) {
      if (p + 46 > cen.length || cen.readUInt32LE(p) !== SIG_CEN) {
        throw new Error(`zip 中央目录第 ${i + 1} 条的签名不对 —— 包是坏的`)
      }
      const method = cen.readUInt16LE(p + 10)
      const compressedSize = cen.readUInt32LE(p + 20)
      const uncompressedSize = cen.readUInt32LE(p + 24)
      const nameLen = cen.readUInt16LE(p + 28)
      const extraLen = cen.readUInt16LE(p + 30)
      const commentLen = cen.readUInt16LE(p + 32)
      const external = cen.readUInt32LE(p + 38)
      const localOffset = cen.readUInt32LE(p + 42)
      const rawName = cen.subarray(p + 46, p + 46 + nameLen).toString('utf8')
      p += 46 + nameLen + extraLen + commentLen

      // 目录条目的判据是**原始名字**以 `/` 收尾 —— 清洗过的名字把尾 `/` 吃掉了。
      const isDir = rawName.endsWith('/') || rawName.endsWith('\\')
      const name = safeEntryName(rawName)
      if (name === null) {
        if (isDir && /^[/\\.]*$/.test(rawName.replace(/[/\\]/g, ''))) continue // 纯 `./` 这种空目录条目,无害
        throw new Error(`zip 里有一条不安全的路径「${rawName}」—— 整包拒绝`)
      }
      out.push({
        name,
        isDir,
        mode: (external >>> 16) & 0o7777,
        method,
        compressedSize,
        uncompressedSize,
        localOffset
      })
    }
    return out
  } finally {
    await fd.close()
  }
}

/**
 * 解到 `destDir`。回解出来的相对路径清单。
 *
 * ⚠️ `destDir` 必须是调用方自己建的一个**空目录**。这里不做"目录非空就拒绝"的检查 ——
 *    那是调用方的事(`install.ts` 每次装都建一个全新的 scratch)。
 */
export async function unzipTo(zipPath: string, destDir: string): Promise<string[]> {
  const entries = await listZip(zipPath)
  const written: string[] = []

  const fd = await open(zipPath, 'r')
  try {
    for (const e of entries) {
      // 拼路径用的是**清洗过**的 name,且 `safeEntryName` 已经保证它没有 `..`/绝对路径,
      // 所以 join 的结果必然在 destDir 之内 —— 这是结构性的,不是事后判出来的。
      const abs = join(destDir, ...e.name.split('/'))
      if (e.isDir) {
        await mkdir(abs, { recursive: true })
        continue
      }
      await mkdir(dirname(abs), { recursive: true })

      // 本地头的 name/extra 长度和中央目录里的**可以不一样**(extra 字段常常不同),
      // 所以数据的起点必须现读这一条的本地头,不能拿中央目录那两个长度去算。
      const lh = Buffer.alloc(30)
      await fd.read(lh, 0, 30, e.localOffset)
      if (lh.readUInt32LE(0) !== SIG_LOC) {
        throw new Error(`zip 条目「${e.name}」的本地头签名不对 —— 包是坏的`)
      }
      const dataStart = e.localOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28)

      if (e.compressedSize === 0 && e.uncompressedSize === 0) {
        // 空文件。开一个 [start, start-1] 区间的读流会出奇怪的事,直接落个空文件。
        await writeFile(abs, '')
      } else {
        // ⚠️ 这里**另开一个 fd**,不复用上面那个 FileHandle。共用一个 fd 的读流要靠
        //    `autoClose:false` + 外层管生命周期,而一旦哪条 pipeline 提前出错,那个 fd
        //    的状态就说不清了。条目数最多几百(clangd 那个包含 lib/clang 的头文件),
        //    多开几百次 open 换一个不用推理的生命周期,划算。
        // ⚠️ 压缩法必须在建读流**之前**判:读流的 open 是惰性的,先建流再 throw,这条流就没人
        //    pipe 也没人 destroy —— 调用方随后删掉 scratch 目录,它迟到的 open 报 ENOENT,
        //    没有 error 监听器 → 进程级 uncaught exception(2026-10-31 全量单测在负载下撞到过)。
        if (e.method !== 0 && e.method !== 8) {
          throw new Error(`zip 条目「${e.name}」用了不认识的压缩法 ${e.method}(只支持 store/deflate)`)
        }
        const src = createReadStream(zipPath, { start: dataStart, end: dataStart + e.compressedSize - 1 })
        if (e.method === 0) {
          await pipeline(src, createWriteStream(abs))
        } else {
          await pipeline(src, createInflateRaw(), createWriteStream(abs))
        }
      }
      // 权限位:zip 里存了就照着给(不然 clangd 解出来是 0644,跑不起来而且报错是
      // "Permission denied",看着像沙箱问题)。没存(Windows 打的包)就不动,
      // 由上层对真正要跑的那个文件 chmod。
      if (e.mode) await chmod(abs, e.mode)
      written.push(e.name)
    }
    return written
  } finally {
    await fd.close()
  }
}

/** 单测要的内部件。 */
export const __testing = { SIG_EOCD, SIG_CEN, SIG_LOC, SIG_EOCD64_LOC }
