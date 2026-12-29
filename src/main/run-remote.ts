// ─────────────────────────────────────────────────────────────────────────────
// 远程项目的命令发现 —— MAIN PROCESS ONLY.  (§8.2 / H7)
// ─────────────────────────────────────────────────────────────────────────────
//
// run-store.ts 那套扫盘是 `readdirSync`/`readFileSync` —— 项目在 VM 里的时候,那些路径在
// 这台 mac 上**根本不存在**,于是 `catalogFor` 回一个空数组,工具条上一个按钮都没有。
// 那正是「VM 项目顶部工具栏构建按钮不可用」的根因:不是按钮点不动,是命令表本来就是空的。
//
// ## 和本机扫盘的关系:同一份口径,不同的读法
//
// 「往下找几层、跳过哪些目录、Makefile 有哪几个名字、一个文件读多大」全部从
// `shared/run-discover.ts` 里取(SCAN_*/MAKEFILE_NAMES/JUSTFILE_NAMES),解析器也是那边
// 那四个纯函数 —— 一个字都没有重写。各写一份的后果是**同一个项目搬进 VM 之后悄悄少几个
// 按钮**,而屏幕上和「它本来就只有这几条」一模一样。
//
// ## 三趟往返,不是 N 趟
//
// 本机扫盘的成本是 syscall,远程的成本是**往返**(一条 ssh 隧道 + 一个 JSON 回合)。所以
// 逐个文件 stat 一次、再逐个读一次的写法在这里是几十秒。这里压成三趟,每趟内部 `Promise.all`:
//   ① 结构 —— 逐层 `fs.list`(同一层的目录并发列)。外加根目录一条 `raw.readdir`,
//      只为补上 `fs.list` 看不见的点文件(`.justfile` 是唯一会被漏掉的候选)。
//   ② 指纹 —— 候选文件并发 `raw.stat`。这一趟同时买到两样:mtime(缓存判据)和
//      **可执行位**(`fs.list` 的 FsEntry 里没有这一格,而"没有可执行位的 .sh 不是给人跑的"
//      是本机那侧就有的规矩)。
//   ③ 正文 —— 指纹变了才发,并发 `raw.read`,大小上限用 ② 拿到的 size 先卡一道。
//
// ## 「读不到」不写成「没有命令」
//
// 任何一趟的关键一步失败(根目录列不出来)就整趟回 `null`,**并且不写缓存**。这条是硬的:
// 把读不到写成空数组,人看到的是一个没有按钮的工具条 —— 和「这个项目确实没有 Makefile」
// 完全一样,而前者是隧道断了、该去重连引擎。同一条理由在 remote-fs.ts 的文件头写过一遍。

import { remoteFs } from './harness/remote-fs'
import { cachedScan, mergeFor, putScan } from './run-store'
import {
  JUSTFILE_NAMES,
  MAKEFILE_NAMES,
  SCAN_MAX_DEPTH,
  SCAN_MAX_FILE_BYTES,
  SCAN_SKIP_DIRS,
  detectPackageManager,
  parseJustfile,
  parseMakefile,
  parsePackageScripts,
  parseShScripts,
  type DiscoveredCommand
} from '../shared/run-discover'
import type { MergedCommand } from '../shared/run-commands'
import type { FsEntry } from '../shared/fs'

/**
 * 走访目录的上限。比本机那条(240)紧得多 —— 单位不一样:那边一个目录是一次 `readdirSync`
 * (微秒),这边是一次隧道往返。80 个目录在 depth≤2 上足够覆盖正常的仓库布局,而真撞上
 * 一个巨型 monorepo 时,少列几个二级目录远好过工具条转十几秒。
 */
const MAX_DIRS = 80

interface Candidate {
  /** 相对项目根的路径,分隔符恒为 `/`(那是**执行节点**上的路径,不是这台 mac 上的)。 */
  rel: string
  /** 相对项目根的目录(根是 '')。 */
  cwdRel: string
  kind: 'make' | 'just' | 'pkg' | 'sh'
  /** 同目录下的文件名,给 detectPackageManager 认锁文件用。 */
  siblings: string[]
}

/** 拼节点上的绝对路径。写死 `/`:分隔符属于那台机器(Linux),不属于跑这行代码的这台。 */
function abs(root: string, rel: string): string {
  return rel ? `${root}/${rel}` : root
}

/** 第 ① 趟:逐层列目录。回 `cwdRel → 这一层的条目`;根目录列不出来就整趟判废。 */
async function walk(harnessId: string, root: string): Promise<Map<string, FsEntry[]> | null> {
  const dirs = new Map<string, FsEntry[]>()
  let level = ['']
  for (let depth = 0; depth <= SCAN_MAX_DEPTH && level.length > 0; depth += 1) {
    const got = await Promise.all(level.map((p) => remoteFs(harnessId, { op: 'fs.list', root, path: p })))
    const next: string[] = []
    for (let i = 0; i < level.length; i += 1) {
      const entries = got[i]
      // 根目录读不到 = 这台引擎此刻够不着,整趟判废(见文件头最后一节)。
      // 子目录读不到只丢那一层:它顶多让一个二级 package.json 缺席,而整趟判废会让
      // **整个工具条**因为某个权限不足的子目录而空掉。
      if (!entries) {
        if (depth === 0) return null
        continue
      }
      const cwdRel = level[i]!
      dirs.set(cwdRel, entries)
      if (depth >= SCAN_MAX_DEPTH) continue
      for (const e of entries) {
        if (e.type !== 'dir' || e.name.startsWith('.') || SCAN_SKIP_DIRS.has(e.name)) continue
        if (dirs.size + next.length >= MAX_DIRS) break
        next.push(cwdRel ? `${cwdRel}/${e.name}` : e.name)
      }
    }
    level = next
  }
  return dirs
}

/** 结构 → 候选文件。和 run-store 的 `scanCandidates` 是同一套规矩(见那边的注释)。 */
function candidatesFrom(dirs: Map<string, FsEntry[]>, rootNames: readonly string[]): Candidate[] {
  const out: Candidate[] = []
  for (const [cwdRel, entries] of dirs) {
    const names = entries.map((e) => e.name)
    const fileSet = new Set(entries.filter((e) => e.type === 'file').map((e) => e.name))
    if (fileSet.has('package.json')) {
      out.push({ rel: cwdRel ? `${cwdRel}/package.json` : 'package.json', cwdRel, kind: 'pkg', siblings: names })
    }
    if (cwdRel !== '') continue
    // Makefile / justfile / 可执行 *.sh **只在项目根上找**(理由同 run-store)。
    // 根这一层的名字取自 `rootNames`:它是 fs.list ∪ raw.readdir,点文件也在里面。
    const rootSet = new Set(rootNames)
    for (const n of MAKEFILE_NAMES) {
      if (rootSet.has(n)) {
        out.push({ rel: n, cwdRel, kind: 'make', siblings: names })
        break // 一个项目只认一份
      }
    }
    for (const n of JUSTFILE_NAMES) {
      if (rootSet.has(n)) {
        out.push({ rel: n, cwdRel, kind: 'just', siblings: names })
        break
      }
    }
    for (const n of rootNames) {
      if (n.endsWith('.sh')) out.push({ rel: n, cwdRel, kind: 'sh', siblings: names })
    }
  }
  // 路径排序,让指纹与结果都不依赖 readdir 的返回顺序(同 run-store)。
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
}

/** ② + ③ 的产物:活下来的候选,各带自己的正文。 */
interface Loaded {
  cand: Candidate
  text: string
}

/**
 * 一趟完整的远程发现。回 `null` = **读不到**(不是"没有命令"),调用方据此保住上一次的答案。
 */
async function discoverRemote(
  projectId: string,
  root: string,
  harnessId: string,
  force: boolean
): Promise<DiscoveredCommand[] | null> {
  const [dirs, rootExtra] = await Promise.all([
    walk(harnessId, root),
    // 只为补点文件。读不到不算失败:它顶多让 `.justfile` 缺席,而 walk 那条已经判过"够不着"了。
    remoteFs(harnessId, { op: 'raw.readdir', path: root })
  ])
  if (!dirs) return null
  const rootNames = [...new Set([...(dirs.get('') ?? []).map((e) => e.name), ...(rootExtra ?? [])])]
  const cands = candidatesFrom(dirs, rootNames)

  // ② 指纹 —— 顺带拿可执行位。stat 不上的、不是文件的、没有可执行位的 .sh 一律出局。
  const stats = await Promise.all(cands.map((c) => remoteFs(harnessId, { op: 'raw.stat', path: abs(root, c.rel) })))
  const alive: Array<{ cand: Candidate; mtimeMs: number; size: number }> = []
  for (let i = 0; i < cands.length; i += 1) {
    const st = stats[i]
    const c = cands[i]!
    if (!st || !st.exists || !st.file) continue
    if (c.kind === 'sh' && !st.executable) continue // 没有可执行位 = 不是给人跑的
    alive.push({ cand: c, mtimeMs: st.mtimeMs, size: st.size })
  }

  const stamp = alive.map((a) => `${abs(root, a.cand.rel)}@${a.mtimeMs}`).join('\n')
  const hit = cachedScan(projectId, stamp, force)
  if (hit) return hit

  // ③ 正文。超过上限的当它不是给人看的(同本机那侧,`readCapped`)。
  const texts = await Promise.all(
    alive.map((a) =>
      a.size > SCAN_MAX_FILE_BYTES
        ? Promise.resolve('')
        : remoteFs(harnessId, { op: 'raw.read', path: abs(root, a.cand.rel) })
    )
  )
  const loaded: Loaded[] = alive.map((a, i) => ({ cand: a.cand, text: texts[i] ?? '' }))
  return putScan(projectId, stamp, parseLoaded(loaded))
}

/** 解析。逐条对应 run-store 的 `parseCandidates` —— 解析器本身是 shared 里那四个纯函数。 */
function parseLoaded(loaded: readonly Loaded[]): DiscoveredCommand[] {
  const out: DiscoveredCommand[] = []
  const shFiles: { name: string; head: string }[] = []
  for (const { cand, text } of loaded) {
    if (cand.kind === 'make') out.push(...parseMakefile(text, cand.cwdRel))
    else if (cand.kind === 'just') out.push(...parseJustfile(text, cand.cwdRel))
    else if (cand.kind === 'pkg') {
      if (text) out.push(...parsePackageScripts(text, cand.cwdRel, detectPackageManager(text, cand.siblings)))
    } else {
      shFiles.push({ name: cand.rel.slice(cand.rel.lastIndexOf('/') + 1), head: text.slice(0, 800) })
    }
  }
  out.push(...parseShScripts(shFiles))
  return out
}

/**
 * 同一个项目**同时只跑一趟**。
 *
 * 不是省流量:重新发现挂在 `fs:changed` 上,而那个事件很吵。本机那侧一次扫盘是毫秒级、
 * 撞不上;远程一趟是三个往返,后一发必然压在前一发身上。没有这道锁的话,一次保存能排出
 * 十几趟同样的扫描,每趟都在隧道上抢同一条队。
 */
const inflight = new Map<string, Promise<DiscoveredCommand[] | null>>()

/**
 * 远程项目的工具条内容。回 `null` = 读不到那台引擎(**不是**"没有命令")。
 *
 * ⚠️ 和 `catalogFor` 的返回值形状刻意不同(那边是裸数组):这两句话在工具条上必须分得开 ——
 *    见文件头最后一节。
 */
export async function catalogRemote(
  projectId: string,
  dir: string,
  harnessId: string,
  force = false
): Promise<MergedCommand[] | null> {
  if (!dir) return null
  // force 不合流:用户点「重新扫描」要的就是"别用刚才那一趟的答案"。
  const key = projectId
  const running = force ? undefined : inflight.get(key)
  const p = running ?? discoverRemote(projectId, dir, harnessId, force)
  if (!running) inflight.set(key, p)
  let found: DiscoveredCommand[] | null
  try {
    found = await p
  } finally {
    if (inflight.get(key) === p) inflight.delete(key)
  }
  return found ? mergeFor(projectId, found) : null
}

/** 单测用:把在飞的那几趟忘掉。 */
export function __resetRunRemoteForTest(): void {
  inflight.clear()
}
