// 节点侧「按整台机器问一次」的用量扫描:Codex 和 Cursor 共用。和 rpc.ts 的 `usageScan`(Claude Code 那份,按项目问)是
// 同一件事,差别只在日志不按项目放,归属看每份日志自己的启动目录。
//
// 只报启动目录落在沙箱根之内的会话。这台机器上在别处手工跑过的不归 Selena 管,报上去就等于让控制面
// 看见沙箱外的目录名 —— 和 `usage.scan` 只认沙箱内的 cwd 是同一道闸。没记启动目录的也不报:分不清在哪儿跑的。

import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { UsageDigest } from '../../../shared/usage-detail'
import type { NodeUsageFile, NodeUsageScan } from '../../harness-fs'
import { absWithin } from './root-guard'

/** 一次最多处理几份、每扫几份让一次事件循环 —— 都和 rpc.ts 的 `USAGE_CAP` / `USAGE_YIELD_EVERY` 同一个数。 */
const CAP = 4000
const YIELD_EVERY = 8

/** `cwd` 有值 = 启动目录记在日志外面;没有就用摘要里的。 */
interface LogFile {
  path: string
  cwd?: string
  mtimeMs: number
  size: number
}

export interface MachineUsageSource {
  /** 只用在日志里。 */
  op: string
  list: () => Promise<LogFile[]>
  scan: (text: string) => UsageDigest
}

/**
 * `known` 的含义同 `usage.scan`:控制面缓存里已经有的那些,对得上就回 `digest:null`。
 * 对得上的不用再过一遍沙箱闸 —— 它进得了那张表,就是因为上一次过了闸、从这里报出去的。
 */
export function machineUsageScanner(src: MachineUsageSource): (cwdRoot: string, sinceMs: number, known: Record<string, string>) => Promise<NodeUsageScan> {
  /**
   * 扫过、但不该报的那些(沙箱外的、没记目录的):路径 → `"<mtimeMs>:<size>"`。
   * 控制面不知道它们存在,`known` 里自然也不会有,不记下来就是每次刷新都把它们重读一遍。
   */
  let skipped = new Map<string, string>()

  return async (cwdRoot, sinceMs, known) => {
    const found = (await src.list()).filter((f) => f.mtimeMs >= sinceMs)
    // 新的在前 —— 真撞上上限时,留下的该是最近的那些。
    found.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const dropped = Math.max(0, found.length - CAP)
    if (dropped > 0) console.error(`[rpc] ${src.op}: 有 ${found.length} 份落在窗口内,只扫最新的 ${CAP} 份`)

    // 根本身可能是条软链:引擎记下来的目录是哪种写法都有可能,两种都认。
    let realRoot = cwdRoot
    try {
      realRoot = realpathSync(cwdRoot)
    } catch {
      /* 根不在了 —— 那就只按原样比 */
    }

    const files: NodeUsageFile[] = []
    const stillSkipped = new Map<string, string>()
    let unreadable = 0
    let scanned = 0
    for (const { path, cwd, mtimeMs, size } of found.slice(0, CAP)) {
      const stamp = `${mtimeMs}:${size}`
      if (known[path] === stamp) {
        files.push({ path, mtimeMs, size, digest: null })
        continue
      }
      if (skipped.get(path) === stamp) {
        stillSkipped.set(path, stamp)
        continue
      }
      try {
        const got = src.scan(await readFile(path, 'utf8'))
        const digest = cwd ? { ...got, cwd } : got
        if (absWithin(cwdRoot, digest.cwd) !== null || absWithin(realRoot, digest.cwd) !== null) files.push({ path, mtimeMs, size, digest })
        else stillSkipped.set(path, stamp)
      } catch {
        // 不报这一条,只记个数:报 `digest:null` 会被控制面当成「用你缓存里那份」,而它可能根本没有。
        unreadable++
      }
      // 节点这一个进程同时在服务会话的 `/ws` 和文件树,一口气扫完会把所有会话的输出都卡住。
      if (++scanned % YIELD_EVERY === 0) await new Promise<void>((r) => setImmediate(r))
    }
    skipped = stillSkipped
    return { files, dropped, unreadable }
  }
}
