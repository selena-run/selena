// ─────────────────────────────────────────────────────────────────────────────
// 有界的追加日志 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么有这个文件:2026-07-27 崩溃日志把自己写成了 **25 GB**(3780 万条同一份栈,把开发机
// 磁盘吃到 99%)。根因是 logFatal 的 stderr 写会异步失败 → 未处理的流 error 事件 = 又一次
// uncaughtException → 又一次 logFatal,每一圈都在生产下一圈的输入(见 设计文档 P0-1,
// 已在真 Electron 里复现:3003 条撞护栏 vs 修后 2 条)。
//
// 那个具体的环由 index.ts 里的一行 `process.stderr.on('error', …)` 修掉了。**这个文件不是为了
// 修它** —— 它是为了让「日志器没有能力搞垮磁盘」成为一条与任何具体 bug 无关的性质:今后再出
// 一个谁也没想到的写放大,代价上限是 maxBytes×2 而不是整块盘。
//
// 三条:①写前查大小,超限就滚一代(只留 .1,不留一串——留一串等于把上限乘以代数);
// ②同一份正文在窗口内重复出现只写一条 + 末尾补计数;③尾部反向读,不把整个文件读进内存
// (audit.jsonl 原先为了拿最后 200 行会 readFileSync 整个文件,那是主进程同步 IO)。

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync } from 'fs'
import { dirname } from 'path'

/** 单个日志文件的字节上限;超过就滚一代。总占用上限 ≈ 2×(当前 + .1)。 */
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

export interface AppendOptions {
  /** 超过这个字节数就滚一代。默认 8 MB。 */
  maxBytes?: number
  /**
   * 折叠窗口(毫秒)。窗口内**同一份** `dedupeKey` 只落盘一次,后续只累计次数,并在下一条
   * 不同内容(或窗口到期)时补一行「(上一条重复了 N 次)」。0 = 不折叠。
   */
  dedupeMs?: number
  /** 折叠判据。不给就用整条正文。 */
  dedupeKey?: string
}

// 折叠状态:每个文件一份。刻意按**文件**而不是全局 —— crash.log 的洪水不该压掉 audit 的记录。
interface Fold {
  key: string
  count: number
  since: number
}
const folds = new Map<string, Fold>()

/** 把 path 滚成 path.1(覆盖旧的那一代),失败就静默 —— 日志器永远不许抛。 */
function rotate(path: string): void {
  try {
    const old = `${path}.1`
    if (existsSync(old)) rmSync(old, { force: true })
    renameSync(path, old)
  } catch {
    // rename 失败(权限/跨卷/文件正被别人持有)时宁可继续追加,也不要让日志写入本身失败。
  }
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0 // 不存在 = 0
  }
}

/**
 * 往 `path` 追加一行,带轮转与重复折叠。**永不抛异常**。
 *
 * 返回是否真的落盘了(被折叠掉时返回 false)—— 调用方一般不关心,单测关心。
 */
export function appendBounded(path: string, text: string, opts: AppendOptions = {}): boolean {
  const { maxBytes = DEFAULT_MAX_BYTES, dedupeMs = 0, dedupeKey } = opts
  try {
    let line = text

    // ① 折叠:窗口内同一份内容只落一条。
    if (dedupeMs > 0) {
      const key = dedupeKey ?? text
      const now = Date.now()
      const prev = folds.get(path)
      if (prev && prev.key === key && now - prev.since < dedupeMs) {
        prev.count++
        return false // 已经有一条在盘上了,这一条只计数
      }
      // 内容变了(或窗口到期):先把上一条的重复数补上,再写新的。
      if (prev && prev.count > 1) {
        line = `[上一条重复了 ${prev.count} 次]\n${line}`
      }
      folds.set(path, { key, count: 1, since: now })
    }

    // ② 轮转:写之前看大小。放在写之前而不是之后 —— 之后判的话,一条超大正文能把文件顶到
    //    远超上限,而"上限"这个词就失去意义了。
    if (sizeOf(path) >= maxBytes) rotate(path)

    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, line, 'utf8')
    return true
  } catch {
    return false // best-effort:写日志失败绝不能变成一次新的异常(那正是 P0-1 的形状)
  }
}

/**
 * 读文件**尾部**最后 `limit` 行,不把整个文件读进内存。
 *
 * 为什么需要:audit.jsonl 只增不减,而原实现是 `readFileSync(整个文件).split('\n').slice(-200)`
 * —— 主进程同步 IO,文件涨到几十 MB 时每开一次「诊断」面板就是一次界面停顿。
 *
 * 返回顺序与文件一致(旧 → 新);调用方要"最新在前"自己 reverse。
 */
export function tailLines(path: string, limit: number): string[] {
  if (limit <= 0) return []
  let fd: number | null = null
  try {
    const size = sizeOf(path)
    if (size === 0) return []
    fd = openSync(path, 'r')

    const CHUNK = 64 * 1024
    let pos = size
    let buf = ''
    let lines: string[] = []

    // 从尾巴往前一块一块读,直到攒够 limit+1 行(+1 是因为最前面那行可能被切半)。
    while (pos > 0) {
      const len = Math.min(CHUNK, pos)
      pos -= len
      const chunk = Buffer.allocUnsafe(len)
      readSync(fd, chunk, 0, len, pos)
      buf = chunk.toString('utf8') + buf
      lines = buf.split('\n')
      if (lines.length > limit) break
    }

    // 头部那行只有在还没读到文件开头时才可能是半截的。
    if (pos > 0) lines = lines.slice(1)
    return lines.filter((l) => l.length > 0).slice(-limit)
  } catch {
    return []
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

/** 单测用:清掉折叠状态(否则同一路径的用例之间会互相影响)。 */
export function resetFolds(): void {
  folds.clear()
}
