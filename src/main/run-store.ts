// 项目命令的扫盘与落盘 —— MAIN PROCESS ONLY.
//
// 两件事:
//   ① **扫盘** —— 在项目目录里找 Makefile / justfile / package.json / 根上的可执行 *.sh,
//      把文本交给 shared/run-discover 的纯解析器。带 mtime 缓存(见下)。
//   ② **落盘** —— `userData/project-commands.json`,按 projectId 分组存用户配置
//      (排序 / 钉住 / 隐藏 / 改名 / 自定义命令 / 哪条是预览命令)。
//
// ## 为什么配置在 userData 而不是项目目录里
//
// 往项目里写 `.selena/run.json` 要回答一串问题:别人的只读仓库怎么办、要不要自己写
// .gitignore、被 AI 的 `git add -A` 带进提交怎么办、`git checkout .` 把它回滚掉怎么办 ——
// 换来的是"团队共享按钮顺序",**而按钮顺序是个人偏好,本来就不该共享**。全仓至今零个
// `.selena` 目录,这个先例的成本不是一个文件。
//
// 也**不能**放 `selena-state.json`:那个 blob 的唯一写入口是渲染层的 `store:save`(整块覆写),
// 而这份配置必须由主进程拥有(扫盘在这儿、`run:start` 也从这儿取 exec)。main 写进去会被渲染层
// 的下一次覆写抹掉 —— 和 memory.ts 搬出来是同一个理由。
//
// ## mtime 缓存
//
// 重新发现挂在 `fs:changed` 上,而那个事件很吵(编辑器每保存一次就来一发)。所以走两步:
// 先只 readdir+stat 出候选文件的"路径+mtime+size"指纹,指纹没变就直接还上次的数组,**一个
// 字节的文件内容都不读**。真正贵的是读文件和解析,不是 readdir。
//
// ⚠️ size 必须进指纹,光靠 mtime 不够:文件系统的时间戳粒度分不开同一个时钟 tick 内的两次写。
// 实测(这台机器的 /tmp,ext4,tick ≈ 1ms):背靠背改同一个文件 200 轮,`mtimeMs` 有 94% 拿到
// **完全相同**的值 —— 而且换 `statSync(p, { bigint: true }).mtimeNs` 也一样撞,不是浮点毫秒
// 精度的问题,是 inode 时间戳本身就没有更细的刻度。同一批 200 轮里 size 是 0 次相同。
// 少了 size,「写完立刻重扫」就会假命中缓存、还上一份旧命令单(run-store.test.ts 里
// 「改了文件就重新解析」那条测试因此抖动过,红绿各占一半)。

import { app } from 'electron'
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { join, relative, sep } from 'path'
import { createWriter, readJson } from './store-file'
import {
  coerceRunStore,
  emptyProjectConfig,
  mergeCommands,
  type MergedCommand,
  type ProjectRunConfig,
  type RunStoreFile
} from '../shared/run-commands'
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

// ── 扫盘 ──────────────────────────────────────────────────────────────────────
//
// ⚠️ 口径(往下几层、跳过哪些目录、Makefile 有哪几个名字、文件读多大)全在
//    `shared/run-discover.ts` 里,**远程那条路(run-remote.ts)用的是同一份** —— 见那边的注释。

/** 走访目录的上限 —— 防一个巨大的 monorepo 把 fs:changed 的去抖窗口撑爆。 */
const MAX_DIRS = 240

interface Candidate {
  /** 绝对路径。 */
  abs: string
  /** 相对项目根的目录(根是 '')。 */
  cwdRel: string
  kind: 'make' | 'just' | 'pkg' | 'sh'
  mtimeMs: number
  /** 字节数。和 mtimeMs 一起进指纹 —— 同一个时钟 tick 内的改动只有它认得出来(见文件头)。 */
  size: number
  /** 同目录下的文件名,给 detectPackageManager 认锁文件用。 */
  siblings?: string[]
}

/** 只 readdir + stat,不读内容 —— 这一步要便宜到能挂在 fs:changed 上。 */
function scanCandidates(dir: string): Candidate[] {
  const out: Candidate[] = []
  let visited = 0
  const walk = (abs: string, depth: number): void => {
    if (visited >= MAX_DIRS) return
    visited += 1
    let names: string[]
    try {
      names = readdirSync(abs)
    } catch {
      return // 权限 / 符号链接断了 —— 跳过这一层,不影响别处
    }
    const cwdRel = abs === dir ? '' : relative(dir, abs).split(sep).join('/')
    const nameSet = new Set(names)
    const stamp = (p: string): { mtimeMs: number; size: number } => {
      try {
        const st = statSync(p)
        return { mtimeMs: st.mtimeMs, size: st.size }
      } catch {
        return { mtimeMs: 0, size: 0 }
      }
    }

    if (nameSet.has('package.json')) {
      const p = join(abs, 'package.json')
      out.push({ abs: p, cwdRel, kind: 'pkg', ...stamp(p), siblings: names })
    }
    // Makefile / justfile / 可执行 *.sh **只在项目根上找**:functree 的 scripts/ 里 13 个 .sh
    // 全是 Makefile 目标的实现,列出来是把同一件事说两遍。
    if (abs === dir) {
      for (const n of MAKEFILE_NAMES) {
        if (nameSet.has(n)) {
          out.push({ abs: join(abs, n), cwdRel, kind: 'make', ...stamp(join(abs, n)) })
          break // 一个项目只认一份
        }
      }
      for (const n of JUSTFILE_NAMES) {
        if (nameSet.has(n)) {
          out.push({ abs: join(abs, n), cwdRel, kind: 'just', ...stamp(join(abs, n)) })
          break
        }
      }
      for (const n of names) {
        if (!n.endsWith('.sh')) continue
        const p = join(abs, n)
        try {
          const st = statSync(p)
          if (!st.isFile() || (st.mode & 0o111) === 0) continue // 没有可执行位 = 不是给人跑的
          out.push({ abs: p, cwdRel, kind: 'sh', mtimeMs: st.mtimeMs, size: st.size })
        } catch {
          /* 读不到就当没有 */
        }
      }
    }

    if (depth >= SCAN_MAX_DEPTH) return
    for (const n of names) {
      if (n.startsWith('.') || SCAN_SKIP_DIRS.has(n)) continue
      const child = join(abs, n)
      try {
        if (!statSync(child).isDirectory()) continue
      } catch {
        continue
      }
      walk(child, depth + 1)
    }
  }
  walk(dir, 0)
  // 路径排序,让指纹与结果都不依赖 readdir 的返回顺序。
  return out.sort((a, b) => (a.abs < b.abs ? -1 : a.abs > b.abs ? 1 : 0))
}

/** 候选集的指纹:路径 + mtime + size。变了才值得重新读文件。size 不能省,理由见文件头。 */
function fingerprint(cands: readonly Candidate[]): string {
  return cands.map((c) => `${c.abs}@${c.mtimeMs}@${c.size}`).join('\n')
}

function readCapped(abs: string): string {
  try {
    const st = statSync(abs)
    if (st.size > SCAN_MAX_FILE_BYTES) return ''
    return readFileSync(abs, 'utf8')
  } catch {
    return ''
  }
}

function parseCandidates(cands: readonly Candidate[]): DiscoveredCommand[] {
  const out: DiscoveredCommand[] = []
  const shFiles: { name: string; head: string }[] = []
  for (const c of cands) {
    if (c.kind === 'make') out.push(...parseMakefile(readCapped(c.abs), c.cwdRel))
    else if (c.kind === 'just') out.push(...parseJustfile(readCapped(c.abs), c.cwdRel))
    else if (c.kind === 'pkg') {
      const text = readCapped(c.abs)
      if (text) out.push(...parsePackageScripts(text, c.cwdRel, detectPackageManager(text, c.siblings ?? [])))
    } else {
      shFiles.push({ name: c.abs.slice(c.abs.lastIndexOf('/') + 1), head: readCapped(c.abs).slice(0, 800) })
    }
  }
  out.push(...parseShScripts(shFiles))
  return out
}

interface ScanCache {
  stamp: string
  commands: DiscoveredCommand[]
}
/**
 * 扫盘结果的缓存。**本机与远程共用这一张表** —— 一个项目只可能走其中一条路
 * (`dir` 在不在这台机器上是确定的),而共用一张表买到的是:`removeProjectRunConfig` 与
 * `__resetRunStoreForTest` 各清一处就够,不会漏掉另一条路上那份还活着的旧答案。
 */
const scanCache = new Map<string, ScanCache>()

/** 缓存里那份还作数吗?`stamp` 对不上(或 `force`)回 null,调用方自己去读文件。 */
export function cachedScan(projectId: string, stamp: string, force = false): DiscoveredCommand[] | null {
  if (force) return null
  const hit = scanCache.get(projectId)
  return hit && hit.stamp === stamp ? hit.commands : null
}

/** 存一份新的扫盘结果,并把它原样回给调用方(省一次 `return commands`)。 */
export function putScan(projectId: string, stamp: string, commands: DiscoveredCommand[]): DiscoveredCommand[] {
  scanCache.set(projectId, { stamp, commands })
  return commands
}

/**
 * 缓存里这个项目最后一次的扫盘结果(**不问新鲜与否**)。
 *
 * 只给「改完配置要重列一次表」用:改个名字、钉一下、调个顺序 —— 那些都只动配置,发现结果
 * 一个字都没变。本机那侧重扫一次是几毫秒,无所谓;远程那侧是三个隧道往返,为一次改名去发
 * 三趟 RPC 是把「点一下就好」变成「点一下转两秒」。
 */
export function lastScan(projectId: string): DiscoveredCommand[] | null {
  return scanCache.get(projectId)?.commands ?? null
}

/** 这个项目现在有哪些命令。`force` 忽略缓存(用户点「重新扫描」)。 */
export function discoverForProject(projectId: string, dir: string, force = false): DiscoveredCommand[] {
  if (!dir || !existsSync(dir)) return []
  const cands = scanCandidates(dir)
  const stamp = fingerprint(cands)
  return cachedScan(projectId, stamp, force) ?? putScan(projectId, stamp, parseCandidates(cands))
}

// ── 落盘 ──────────────────────────────────────────────────────────────────────

let snapshot: RunStoreFile | null = null

function storePath(): string {
  return join(app.getPath('userData'), 'project-commands.json')
}

function load(): RunStoreFile {
  if (!snapshot) snapshot = readJson(storePath(), coerceRunStore)
  return snapshot
}

const writer = createWriter(storePath, () => snapshot)

/** 这个项目的配置(没有就现造一份并挂进去 —— 调用方拿到的永远是**可写的那一份**)。 */
export function configFor(projectId: string): ProjectRunConfig {
  const s = load()
  let cfg = s.byProject[projectId]
  if (!cfg) {
    cfg = emptyProjectConfig()
    s.byProject[projectId] = cfg
  }
  return cfg
}

/** 就地改一个项目的配置并排一次去抖写。 */
export function updateConfig(projectId: string, fn: (cfg: ProjectRunConfig) => void): void {
  fn(configFor(projectId))
  writer.schedule()
}

/** 项目被移出列表时顺手清掉它那一节,免得 sidecar 里攒下永远用不上的死条目。 */
export function removeProjectRunConfig(projectId: string): void {
  const s = load()
  if (!(projectId in s.byProject)) return
  delete s.byProject[projectId]
  scanCache.delete(projectId)
  writer.schedule()
}

// ── 对外的成品 ────────────────────────────────────────────────────────────────

/**
 * 工具条要画的东西:发现结果 × 用户配置,已经并好、已经算过中文名。
 *
 * **合并只在这一处做**,渲染层拿的是成品 —— 否则 main 与渲染层对"这个项目有哪些命令、
 * 各自叫什么"会有两种答案。
 */
export function catalogFor(projectId: string, dir: string, force = false): MergedCommand[] {
  return mergeFor(projectId, discoverForProject(projectId, dir, force))
}

/**
 * 发现结果 × 用户配置 → 工具条要画的东西。**远程那条路(run-remote.ts)走的是同一个出口** ——
 * 命令从哪台机器上扫出来的,不该改变「这个按钮叫什么、钉没钉住、点下去要不要先确认」。
 */
export function mergeFor(projectId: string, discovered: DiscoveredCommand[]): MergedCommand[] {
  return mergeCommands(discovered, configFor(projectId)).list
}

/** 这一轮新冒出来的 id(浮层上那枚小圆点)。 */
export function newIdsFor(projectId: string, dir: string): string[] {
  return mergeCommands(discoverForProject(projectId, dir), configFor(projectId)).newIds
}

// ⚠️ 这里原先有 `previewExecFor`(「实时预览」该跑哪条命令 → exec + cwdRel)。**I4 删了**
//    —— 它唯一的消费者是主进程那个 DevServerManager,而现在起服务走的就是普通的
//    `run:start`:同一份命令表、同一条 pty、同一套停止按钮。

/** 单测用:把模块状态清干净(缓存 + 快照)。 */
export function __resetRunStoreForTest(): void {
  snapshot = null
  scanCache.clear()
}
