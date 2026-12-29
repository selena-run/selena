// ─────────────────────────────────────────────────────────────────────────────
// 用量账本 —— 近 7 天的 token 明细。MAIN PROCESS ONLY(要读文件系统)。
// ─────────────────────────────────────────────────────────────────────────────
//
// **为什么要自己扫日志**:顶栏那颗 pill 的百分比来自各引擎的额度接口,而它们**只给百分比,
// 没有任何 token 明细** —— 想回答「这周的额度花在哪」就只能自己算。数据源是引擎自己写的会话日志:
//  · Claude Code:`<claude 家目录>/projects/<项目>/<会话>.jsonl`,每条 assistant 消息都带完整的
//    `usage`(input / output / cache_read / cache_creation,而且 cache_creation 里还分 1h 和 5m 档);
//  · Codex:`<CODEX_HOME>/sessions/年/月/日/rollout-*.jsonl` 和归档的 `archived_sessions/`;
//  · Cursor:SDK 自己存的那份没有公开格式,读的是 Selena 记的会话记录(`<userData>/cursor/store/<会话>/log.ndjson`),
//    所以只有在 Selena 里聊的那些。
// 顺带的好处是**一装上就有 7 天历史**,不用从今天开始攒。
//
// 各家各算各的({@link READERS} 每个来源一份:去哪列文件、怎么扫、缓存存哪),下面的汇总只有一份。
//
// 三条实测出来的纪律:
//
// ① **不能同步扫**。全量 742 个文件 / 291 MB,`readFileSync` + `JSON.parse` 实测 1.49 秒 ——
//    同步跑就是主进程卡死 1.5 秒(窗口不刷新、IPC 不响应)。episodic.ts 在这件事上踩过更狠的:
//    第一版索引跑了 **53 秒**。所以这里全程 `fs/promises`,而且每读完一个文件就让出一次事件
//    循环(见 `yieldToLoop`)。
//
// ② **去重只需在单文件内做**。实测 3.2 万条带 usage 的消息里有 1.46 万条是重复的(同一条
//    assistant 消息在流式和最终态各写了一次),但**全局去重和单文件去重的结果一模一样,差 0** ——
//    重复从不跨文件。这条是文件级缓存能成立的前提:否则缓存里还得存一份全局 id 集合。
//
// ③ **缓存到文件为止,不做 offset 增量**。会话文件只追加,理论上可以只读新增那一段;但重复消息
//    可能跨在 offset 边界两侧(前半段在旧数据里、新增部分那条不知道之前见过),那就会重复计数。
//    45% 的消息都是重复的,这个坑踩下去数字直接翻倍。所以:mtime/size 没变就整份用缓存,变了就
//    整个文件重扫。历史文件全部命中,只有今天在写的那几十个要重扫。
//
// ④ **每台引擎的日志只在那台机器上扫**(B4.5 那条分流纪律的延伸)。远程项目的 jsonl 躺在 VM 里,
//    本机 `~/.claude/projects` 下**一份都没有** —— 不问那台节点的话,那些项目的花费在这份账里
//    干脆不存在(而且是静默的:图照画、总数照给,只是少了一块)。所以扫描分两半:本机自己列文件自己扫,
//    远程让那台节点扫(`usage.scan` / `usage.scanCodex`,跑的是同一份 usage-scan.ts,只把几百字节的
//    摘要报回来)。哪台读不到就把那句话放进 `unreachableEngines`,界面上必须说出口。
//
// ⑤ **远程按机器算,不按引擎记录算**。一台 VM 上可以有好几条记录(Claude Code 一条、Codex 一条),它们
//    看见的是同一块盘。缓存键、分组、去重都用机器键(machine-key.ts):按记录 id 的话,同一份日志会从两条
//    记录各来一遍、算两遍钱;项目换个引擎,整台机器的缓存也跟着作废重扫。

import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'
import { writeJsonAtomic } from './store-file'
import {
  CONTEXT_BUCKETS,
  USAGE_SOURCES,
  WINDOW_DAYS,
  addBucket,
  addParts,
  cacheSavedUsd,
  emptyBucket,
  emptyHabits,
  emptyParts,
  partsOf,
  homePath,
  pathLabel,
  percentilesFrom,
  projectLabel,
  projectPathHint,
  type CostParts,
  type FileHabit,
  type LedgerRow,
  type UsageBucket,
  type UsageDetail,
  type UsageDay,
  type UsageDigest,
  type UsageHabits,
  type UsageSlice,
  type UsageSource
} from '../shared/usage-detail'
import type { Harness } from '../shared/harness'
import { codexHomeDir, listCodexRollouts } from './codex-rollouts'
import { listCursorLogs } from './cursor-logs'
import type { NodeUsageFile } from './harness-fs'
import { cachedShellEnv } from './shell-env'
import { claudeHomeDir } from './transcript-dir'
import { scanCodexRollout, scanCursorLog, scanTranscript } from './usage-scan'

/**
 * 项目表 / 引擎表 / 远程读取都**惰性**拿 —— 同 `session-repo.ts` 的 `rfs()`/`local()`。
 *
 * 理由:`./projects` 一路 import 到 Electron 的 `app`、`./harness/remote-fs` 背后是
 * registry → driver → Agent SDK 整条链。静态 import 会让**每一份** import 本文件的单测在
 * 加载期就去摸这些东西。本文件的 `projectNames()` 原本就是这么写的,这里只是把同一条规矩
 * 用在另外两个出口上。
 */
async function projectsMod(): Promise<typeof import('./projects')> {
  return await import('./projects')
}
async function harnessesOf(vmKey: string): Promise<Harness[]> {
  return (await import('./harness-store')).harnessesOnVm(vmKey)
}
async function machineOf(harnessId: string): Promise<string | null> {
  return (await import('./machine-key')).machineKeyOf(harnessId)
}
async function rfs(): Promise<typeof import('./harness/remote-fs')> {
  return await import('./harness/remote-fs')
}

/**
 * 一个文件的缓存条目 —— 就是 {@link UsageDigest} 外加「这份文件当时多大、什么时候动过」。
 *
 * 缓存键的形状见 `remoteKey()`:本机是绝对路径,远程是 `<机器键>:<那台机器上的路径>`。
 */
interface FileEntry extends Omit<UsageDigest, 'habit'> {
  mtimeMs: number
  size: number
  /** 老缓存(v3)里没有 —— 但 CACHE_VERSION 已经跳到 4,整份丢弃重扫,读到时不会缺。 */
  habit?: FileHabit
}

interface LedgerCache {
  /** 缓存格式版本 —— 改了行结构就 +1,老缓存整份丢弃重扫。 */
  version: number
  files: Record<string, FileEntry>
}

/** v6:OpenAI 的模型也按 prompt 长度分档了(`longPrompt`),老缓存里没分,必须重扫。 */
const CACHE_VERSION = 6
/** 一次扫描最多处理多少文件。超出就先给结果 —— 但会**说明**只覆盖了一部分(见 `truncated`)。 */
const MAX_FILES_PER_RUN = 4000
/** 每处理这么多文件让出一次事件循环。太小了 setImmediate 本身成为开销,太大了会看得出掉帧。 */
const YIELD_EVERY = 8

/** 一份本机日志。`group` 缺席 = 目录名看不出是哪个项目,扫完用日志里的 cwd 分组。 */
interface LocalLog {
  path: string
  group?: string
  /** 启动目录记在日志外面的来源(Cursor)在这里给;其余的扫日志才知道。 */
  cwd?: string
  mtimeMs: number
  size: number
}

/** 一个来源怎么读:日志在哪、怎么列、怎么扫、缓存存哪。 */
interface SourceReader {
  /** 各存各的:各家的扫描时机不同,合成一份就会互相把对方的条目当「这一轮没见过」清掉。 */
  cacheFile: string
  baseDir: () => string
  list: (base: string) => Promise<LocalLog[]>
  scan: (text: string) => UsageDigest
  /** 远程那些机器上的这个来源怎么问。 */
  remote: (mtimeFloor: number, cached: Readonly<Record<string, FileEntry>>) => Promise<RemoteTargets>
  /** 这个来源的日志采不采用法习惯。 */
  habits: boolean
}

const READERS: Readonly<Record<UsageSource, SourceReader>> = {
  'claude-code': {
    cacheFile: 'usage-ledger.json',
    baseDir: () => join(claudeHomeDir(), 'projects'),
    list: listTranscripts,
    scan: scanTranscript,
    remote: remoteTranscripts,
    habits: true
  },
  codex: {
    cacheFile: 'usage-ledger-codex.json',
    // 和起 codex 时同一份环境(登录 shell 的),不是主进程自己的:从 Dock 启动时后者没有用户 rc 里的变量。
    baseDir: () => codexHomeDir(cachedShellEnv() ?? process.env),
    list: listCodexRollouts,
    scan: scanCodexRollout,
    remote: (floor, cached) => remoteByMachine('codex', 'usage.scanCodex', floor, cached),
    habits: false
  },
  cursor: {
    cacheFile: 'usage-ledger-cursor.json',
    // 和 harness/cursor-local.ts 里会话记录的根是同一个目录。
    baseDir: () => join(app.getPath('userData'), 'cursor', 'store'),
    list: listCursorLogs,
    scan: scanCursorLog,
    remote: (floor, cached) => remoteByMachine('cursor', 'usage.scanCursor', floor, cached),
    habits: false
  }
}

const caches = new Map<UsageSource, LedgerCache>()
/** 同一个来源同一时刻只跑一次扫描 —— 面板和设置页可能同时来要。 */
const inflight = new Map<UsageSource, Promise<UsageDetail>>()

function ledgerPath(source: UsageSource): string {
  return join(app.getPath('userData'), READERS[source].cacheFile)
}

/** 让出一次事件循环。`setImmediate` 排在 I/O 回调之后,比 `setTimeout(0)` 更贴合这里的用法。 */
function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function loadCache(source: UsageSource): Promise<LedgerCache> {
  const hit = caches.get(source)
  if (hit) return hit
  let c: LedgerCache = { version: CACHE_VERSION, files: {} }
  try {
    const raw = JSON.parse(await readFile(ledgerPath(source), 'utf8')) as LedgerCache
    if (raw && raw.version === CACHE_VERSION && raw.files && typeof raw.files === 'object') c = raw
  } catch {
    /* 没有 / 读不动 / 版本对不上 —— 当没有,重扫一次就有了 */
  }
  caches.set(source, c)
  return c
}

function saveCache(source: UsageSource, c: LedgerCache): void {
  // P4-9:换成 writeJsonAtomic(tmp → fsync → rename)—— 原来是裸 writeFile,进程在写的
  // 中途被杀(崩溃 / 强制退出)会留下一份半截的 json,下次 loadCache 解析失败,而
  // JSON.parse 的报错读起来像"文件坏了"而不是"没写完"。writeJsonAtomic 自己内部做
  // mkdirSync,不用先手动建目录;它也**永不抛**,失败只调 setStoreErrorReporter,
  // 所以这里不需要 try/catch —— 那句"存不下就算了"的容忍度现在由它内部兜底。
  writeJsonAtomic(ledgerPath(source), c)
}

/** `projects` 下所有 `<项目>/<会话>.jsonl`,附 mtime/size。读不到目录就返回空。 */
async function listTranscripts(base: string): Promise<LocalLog[]> {
  let slugs: string[]
  try {
    slugs = await readdir(base)
  } catch {
    return []
  }
  const out: LocalLog[] = []
  for (const slug of slugs) {
    let names: string[]
    try {
      names = await readdir(join(base, slug))
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const path = join(base, slug, name)
      try {
        const st = await stat(path)
        out.push({ path, group: slug, mtimeMs: st.mtimeMs, size: st.size })
      } catch {
        /* 刚被删掉 / 权限不够 —— 跳过 */
      }
    }
  }
  return out
}

/** 日志里没记启动目录的那些会话归到这一组。不是合法路径,不会和真目录撞。 */
const NO_CWD_GROUP = '(no-cwd)'

/**
 * 文件缓存键。
 *
 * ⚠️ 远程那批**必须带机器前缀**:它们的 path 是 VM 里的路径,而两台 colima VM 上的路径长得
 * 一模一样(`/home/…/.claude/projects/<slug>/<id>.jsonl` 每台都这样)。不带前缀就会互相覆盖,
 * 表现是「两台机器的账加起来只有一台的量」——数字看着正常,少的那半没有任何痕迹。
 *
 * 本机那批就是**裸路径**,不走这个函数。
 */
const remoteKey = (machine: string, path: string): string => `${machine}:${path}`

/**
 * 一份待汇总的会话日志。本机和远程两条来源统一成这一个形状 —— 下面那一大段汇总因此只有一份代码。
 */
interface ScanTarget {
  /** 缓存键:本机是裸路径,远程见 {@link remoteKey}。 */
  key: string
  /**
   * 项目分组键:本机是日志目录名 slug,远程是 `<机器键>:<slug>`(不同机器上的同名项目不能撞)。
   * Codex 的日志按日期放,目录名看不出项目 —— 本机的先空着,扫完补成日志里的启动目录;远程的是
   * `<机器键>:<启动目录>`,回包里就带着。
   */
  group: string
  mtimeMs: number
  size: number
  /** 本机文件:去哪儿读。远程那批没有这一格 —— 它的内容早在那台机器上算完了。 */
  localPath?: string
  /** 见 {@link LocalLog.cwd}。 */
  localCwd?: string
  /** 远程那批:节点刚算好的摘要。缺席 = 节点说「你缓存里那份还新鲜」。 */
  digest?: UsageDigest
}

interface RemoteTargets {
  targets: ScanTarget[]
  /** 分组键 → 它在哪台机器上(`harnessId` 给界面上那行路径提示用),以及摘掉机器前缀之后的那半截。 */
  groups: Map<string, { harnessId: string; name: string }>
  /** 整台读不到的,记 harness id —— 一台机器只记一次。 */
  unreachable: string[]
  dropped: number
  unreadable: number
}

const noRemote = (): RemoteTargets => ({ targets: [], groups: new Map(), unreachable: [], dropped: 0, unreadable: 0 })

/** 一台有已登记项目的远程机器。 */
interface RemoteMachine {
  /** 机器键,见 machine-key.ts。 */
  key: string
  /** 拿哪条记录去问、界面上报哪个名字。同一台机器上优先选跑这个来源的那个引擎的记录。 */
  harnessId: string
  /** 这台机器上有没有跑这个来源的引擎记录。 */
  hasEngine: boolean
  /** 已登记项目的目录,去过重。 */
  dirs: Set<string>
}

/**
 * 远程项目按机器归拢。同一个目录可能在两条记录下各登记过(同一台 VM 上的 Claude Code 和 Codex),
 * 归到机器上就是一个 —— 问两遍会把同一份日志算两遍钱。
 */
async function remoteMachines(source: UsageSource): Promise<RemoteMachine[]> {
  const placed: Array<{ dir: string; harnessId: string }> = []
  try {
    const { listProjects, isRemoteProjectPath } = await projectsMod()
    for (const p of listProjects().projects) {
      // B9:「是不是远程」用只回是非的那一位(歧义时仍算远程),「是哪一台」直接取项目记录上的
      // `harnessId` —— 不按路径反查,那在两台机器撞同名路径时会指错机器。
      if (p.dir && p.harnessId && isRemoteProjectPath(p.dir)) placed.push({ dir: p.dir, harnessId: p.harnessId })
    }
  } catch {
    /* 没有项目表 —— 那就只有本机这一半(同 projectNames 的理由) */
  }
  const out = new Map<string, RemoteMachine>()
  for (const { dir, harnessId } of placed) {
    const key = await machineOf(harnessId)
    if (key === null) continue
    let m = out.get(key)
    if (!m) {
      const own = (await harnessesOf(key)).find((h) => h.runtime === source)
      out.set(key, (m = { key, harnessId: own?.id ?? harnessId, hasEngine: !!own, dirs: new Set() }))
    }
    m.dirs.add(dir)
  }
  return [...out.values()]
}

/** 「我已经有这些了」:缓存里属于这台机器的那些,键上的机器前缀摘掉 —— 那一侧只认它自己的路径。 */
function knownOn(machine: string, cached: Readonly<Record<string, FileEntry>>): Record<string, string> {
  const out: Record<string, string> = {}
  const prefix = remoteKey(machine, '')
  for (const [key, e] of Object.entries(cached)) {
    if (key.startsWith(prefix)) out[key.slice(prefix.length)] = `${e.mtimeMs}:${e.size}`
  }
  return out
}

const targetOf = (machine: string, group: string, f: NodeUsageFile): ScanTarget => ({
  key: remoteKey(machine, f.path),
  group,
  mtimeMs: f.mtimeMs,
  size: f.size,
  ...(f.digest ? { digest: f.digest } : {})
})

/**
 * 远程机器上那些项目的 Claude Code 用量 —— **按已登记项目逐个问**它所在的那台机器。
 *
 * ⚠️ 这里和本机那一半是**不对称**的,刻意的:本机扫**整棵** `~/.claude/projects/` 树(在终端里
 *    随手 `claude` 过的目录也算钱,漏掉它们这份账就是错的),远程只按 `listProjects()` 里登记
 *    过的项目问。理由是节点那侧只认 cwd(见 `usage.scan` 的顶注):要它把整棵树报上来,就会
 *    把 VM 里没登记成项目的目录也算进来,而那些在界面上根本点不开。
 * ⚠️ 项目现在绑的是哪个引擎不影响问不问:换到别的引擎之后,之前用 Claude Code 花掉的仍然是花掉了。
 * ⚠️ 哪台机器读不到就把它记进 `unreachable` —— **整台缺席是这份账里最大的一种偏小**,
 *    而它和"这台机器上没花钱"在屏幕上长得一模一样。
 */
async function remoteTranscripts(mtimeFloor: number, cached: Readonly<Record<string, FileEntry>>): Promise<RemoteTargets> {
  const out = noRemote()
  const machines = await remoteMachines('claude-code')
  if (machines.length === 0) return out
  const { remoteFsTry } = await rfs()
  for (const m of machines) {
    const known = knownOn(m.key, cached)
    for (const dir of m.dirs) {
      const r = await remoteFsTry(m.harnessId, { op: 'usage.scan', cwd: dir, sinceMs: mtimeFloor, known })
      if (!r.ok || !r.value) {
        // 四种失败(不通 / 节点旧 / 被拒 / 形状不对)对这份账是同一件事:这台的钱看不见了。
        // 具体是哪一种 remote-fs 已经各自打了日志,这里只管把「少了一整台」说出口。
        if (!out.unreachable.includes(m.harnessId)) out.unreachable.push(m.harnessId)
        continue
      }
      const name = dir.replace(/[^a-zA-Z0-9]/g, '-')
      const group = remoteKey(m.key, name)
      out.groups.set(group, { harnessId: m.harnessId, name })
      out.dropped += r.value.dropped
      out.unreadable += r.value.unreadable
      for (const f of r.value.files) out.targets.push(targetOf(m.key, group, f))
    }
  }
  return out
}

/**
 * 远程机器上的 Codex / Cursor 用量 —— **每台机器问一次**(它们的日志不分项目),按启动目录分组。
 *
 * 只问登记过这个引擎的那些机器。没登记的多半根本没装,而去问一台还没更新的节点会得到「不认识的 op」,于是
 * 从没在 VM 上用过它的人也会看见一句「这份账偏小」。代价:删掉那条节点,它那台机器上的账就不再计入,
 * 用量页的数据源那一行写明了只算登记着的节点。
 * 读不到(含节点太旧、不认识这个 op)和 Claude Code 那份走同一个出口:记进 `unreachable`,不当成 0。
 */
async function remoteByMachine(source: UsageSource, op: 'usage.scanCodex' | 'usage.scanCursor', mtimeFloor: number, cached: Readonly<Record<string, FileEntry>>): Promise<RemoteTargets> {
  const out = noRemote()
  const machines = (await remoteMachines(source)).filter((m) => m.hasEngine)
  if (machines.length === 0) return out
  const { remoteFsTry } = await rfs()
  for (const m of machines) {
    const r = await remoteFsTry(m.harnessId, { op, sinceMs: mtimeFloor, known: knownOn(m.key, cached) })
    if (!r.ok || !r.value) {
      out.unreachable.push(m.harnessId)
      continue
    }
    out.dropped += r.value.dropped
    out.unreadable += r.value.unreadable
    for (const f of r.value.files) {
      // `digest:null` = 用缓存里那份,启动目录也从那份里取。
      const name = (f.digest ?? cached[remoteKey(m.key, f.path)])?.cwd ?? NO_CWD_GROUP
      const group = remoteKey(m.key, name)
      out.groups.set(group, { harnessId: m.harnessId, name })
      out.targets.push(targetOf(m.key, group, f))
    }
  }
  return out
}

/**
 * 已注册项目的名字,两份索引:按真实目录、按日志目录名(slug)。
 *
 * 优先按 **cwd 真实路径**查 —— 日志每条消息都带 cwd,这是确定的。slug 那份只兜「一条 cwd 都没
 * 读到」的残缺日志:slug 是 cwd 把所有非字母数字换成 `-` 得到的,反解有歧义,但**正推**是确定的
 * (和 transcript.ts 的 `transcriptDirFor` 同一个算法),所以拿已知的 dir 正推出 slug 来配。
 *
 * 拿不到项目表(测试环境里没有 electron 的 app)就返回空表 —— 不该因此让统计失败。
 */
async function projectNames(): Promise<{ byDir: Map<string, string>; bySlug: Map<string, string> }> {
  const byDir = new Map<string, string>()
  const bySlug = new Map<string, string>()
  try {
    const { listProjects } = await import('./projects')
    for (const p of listProjects().projects) {
      if (!p.dir) continue
      byDir.set(p.dir, p.name)
      bySlug.set(p.dir.replace(/[^a-zA-Z0-9]/g, '-'), p.name)
    }
  } catch {
    /* 没有项目表 —— 退回从路径末段取名 */
  }
  return { byDir, bySlug }
}

/**
 * Selena 自己跑的后台会话(告警过滤、起标题、助理那类),启动目录是 userData。认它们就靠这个目录:
 * 日志里的 `entrypoint` 分不出来 —— 主对话也是经 SDK 起的,记的一样是 `sdk-ts`。
 *
 * 它不是「一个项目」,叫 `selena` 会和真的工作区撞名 —— 那正是这块之前出的岔子:排行榜上并排
 * 两行 `selena`,一行是 `~/workspace/selena`,一行是这里。
 */
const BACKGROUND_LABEL = 'Selena 后台'

function backgroundDir(): string {
  try {
    return app.getPath('userData')
  } catch {
    return ''
  }
}

/**
 * 把一个会话的习惯并进总账。
 *
 * ★ 后台会话(Selena 自己跑的告警过滤那类)**只记个数,别的一概不并** —— 它们占了会话数的 82%
 *   却几乎没有交互,并进去的话「平均一轮就结束」「几乎不 compact」这些结论全是它们的形状,
 *   和真人怎么用没有关系。
 */
function addHabit(into: UsageHabits, f: FileHabit, background: boolean): void {
  if (background) {
    into.backgroundSessions += 1
    return
  }
  into.sessions += 1
  into.toolUses += f.toolUses
  into.toolErrors += f.toolErrors
  into.errBash += f.errBash
  into.errEdit += f.errEdit
  into.toolBatches += f.toolBatches
  into.toolsInBatches += f.toolsInBatches
  into.shellGrep += f.shellGrep
  into.shellEditSrc += f.shellEditSrc
  into.shellCat += f.shellCat
  into.grepTool += f.grepTool
  into.readTool += f.readTool
  into.rereads += f.rereads
  into.apiErrors += f.apiErrors
  if (f.compacted) into.compacted += 1
  if (f.turns > 0) into.turns.push(f.turns)
  for (const [h, n] of Object.entries(f.hours)) into.hours[h] = (into.hours[h] ?? 0) + n
  for (const [e, n] of Object.entries(f.effort)) into.effort[e] = (into.effort[e] ?? 0) + n
}

/** 一格 bucket + 三段美元,汇总时到处要用。 */
type Cell = UsageBucket & CostParts

function emptyCell(): Cell {
  return { ...emptyBucket(), ...emptyParts() }
}

function addRow(cell: Cell, row: LedgerRow): void {
  const t = {
    input: row.input,
    output: row.output,
    cacheRead: row.cacheRead,
    cacheWrite1h: row.cacheWrite1h,
    cacheWrite5m: row.cacheWrite5m
  }
  // 价格未知的行:token 照计,钱一分不折,单独记下请求数 —— 界面据此说「价格未知」或「至少」。
  const parts = partsOf(row.model, t, row.longPrompt === true)
  addBucket(cell, {
    ...t,
    requests: row.requests,
    usd: parts ? parts.usdOutput + parts.usdCacheWrite + parts.usdCacheRead : 0,
    unpricedRequests: parts ? 0 : row.requests
  })
  if (parts) addParts(cell, parts)
}

/**
 * 算一份近 7 天的用量详情。
 *
 * `baseDir` 只有测试会传 —— 生产读这个来源自己的目录({@link READERS})。
 */
export async function computeUsageDetail(source: UsageSource, baseDir?: string): Promise<UsageDetail> {
  const started = Date.now()
  const reader = READERS[source]
  const base = baseDir ?? reader.baseDir()
  const logsDir = homePath(base, homedir())

  // 窗口起点:今天往前数 WINDOW_DAYS-1 天的 00:00(本地)。文件按 mtime 粗筛时多留一天 ——
  // 时区和"文件写完但内容属于昨天"都可能让边界差一点,宁可多扫一个文件也别漏一天的数。
  const startOfToday = new Date()
  startOfToday.setHours(0, 0, 0, 0)
  const windowStart = startOfToday.getTime() - (WINDOW_DAYS - 1) * 86_400_000
  const mtimeFloor = windowStart - 86_400_000

  // ★ 缓存要在问远程**之前**加载:那一侧的 `known` 就是从它算的(省掉重扫)。
  const c = await loadCache(source)
  const local = await reader.list(base)
  const remote = await reader.remote(mtimeFloor, c.files)
  const files: ScanTarget[] = [
    ...local.map((f) => ({ key: f.path, group: f.group ?? '', mtimeMs: f.mtimeMs, size: f.size, localPath: f.path, ...(f.cwd ? { localCwd: f.cwd } : {}) })),
    ...remote.targets
  ]
  if (files.length === 0) {
    return {
      source,
      logsDir,
      available: false,
      // 「本机一份都没有」和「远程那台读不到」是两句不同的话:后者不是"你还没用过",是"去把
      // 那台引擎连上"。合在一句里说的话,用户会去找一个根本不存在的本机历史目录。
      detail:
        remote.unreachable.length > 0
          ? `读不到任何会话日志:本机 ${logsDir} 下没有,节点「${remote.unreachable.join('」「')}」也读不到(没连上?)。`
          : `本机还没有 ${USAGE_SOURCES[source].label} 的会话日志(${logsDir})—— 可能还没用它跑过对话。`,
      days: [],
      total: emptyCell(),
      models: [],
      projects: [],
      context: { p50: 0, p75: 0, p90: 0, p99: 0 },
      savedUsd: 0,
      computedAt: new Date().toISOString(),
      scannedFiles: 0,
      droppedFiles: 0,
      unreadableFiles: 0,
      ...(remote.unreachable.length > 0 ? { unreachableEngines: remote.unreachable } : {}),
      elapsedMs: Date.now() - started
    }
  }

  const fresh: Record<string, FileEntry> = {}
  let scanned = 0
  let processed = 0

  // ⚠️ **这里有两处会让数字偏小,而它们此前都是静默的。**
  //  · `slice` 把超过 MAX_FILES_PER_RUN 的候选直接扔掉 —— 那些会话的花费一分钱都不会出现在报告里;
  //  · 下面 catch 里跳过的读失败同理。
  // 本仓的纪律:「我不会只挑前几条给你,那样得出的结论可能是反的」。
  // 用量这边不能直接报错(有一份偏小的账仍然比没有账有用),但**必须把偏了多少说出来**:
  // 「这周花了 X」和「这周至少花了 X」是两个不同的结论。
  //  · 远程那侧同样的两种偏小(它自己的上限、它读不了的份数)由 `usage.scan` 报回来,
  //    并进同两个计数 —— 屏幕上只该有一句「这份账偏小了多少」,不该分本机/远程两套说法。
  const eligible = files.filter((f) => f.mtimeMs >= mtimeFloor)
  const droppedFiles = Math.max(0, eligible.length - MAX_FILES_PER_RUN) + remote.dropped
  let unreadableFiles = remote.unreadable
  let firstUnreadable = ''
  const candidates = eligible.slice(0, MAX_FILES_PER_RUN)
  for (const f of candidates) {
    const hit = c.files[f.key]
    if (f.digest) {
      // 远程刚算好的一份 —— 那台机器上真扫了,所以计进 `scanned`(它就是"这一轮扫了几份")。
      const { rows, hist, cwd, habit } = f.digest
      fresh[f.key] = { mtimeMs: f.mtimeMs, size: f.size, rows, hist, habit, ...(cwd ? { cwd } : {}) }
      scanned++
    } else if (hit && hit.mtimeMs === f.mtimeMs && hit.size === f.size) {
      fresh[f.key] = hit
    } else if (f.localPath) {
      try {
        const text = await readFile(f.localPath, 'utf8')
        const { rows, hist, habit, ...got } = reader.scan(text)
        const cwd = got.cwd ?? f.localCwd
        fresh[f.key] = { mtimeMs: f.mtimeMs, size: f.size, rows, hist, habit, ...(cwd ? { cwd } : {}) }
        scanned++
      } catch (err) {
        // 跳过这一个(别让整份统计失败),但**记下来**:这一份的花费不在报告里了。
        unreadableFiles++
        if (!firstUnreadable) firstUnreadable = `${f.localPath}: ${err instanceof Error ? err.message : String(err)}`
      }
    } else {
      // 远程报了「你缓存里那份还新鲜」,可缓存里没有它 —— 只可能是节点没照 `known` 说的办
      // (或者两边缓存不同步)。当成读不到,**别静默跳过**:那一份的钱会凭空消失。
      unreadableFiles++
      if (!firstUnreadable) firstUnreadable = `${f.key}: 节点说这份没变,但本机缓存里没有它`
    }
    if (++processed % YIELD_EVERY === 0) await yieldToLoop()
  }

  if (droppedFiles > 0 || unreadableFiles > 0 || remote.unreachable.length > 0) {
    console.warn(
      `[usage] 这份账是偏小的:${eligible.length} 份候选里,超上限没扫 ${droppedFiles} 份(上限 ${MAX_FILES_PER_RUN})、` +
        `读不了 ${unreadableFiles} 份${firstUnreadable ? `(第一个:${firstUnreadable})` : ''}` +
        // 整台引擎缺席和"少几个文件"不是一个量级 —— 那台机器上所有项目的花费都不在这份账里。
        (remote.unreachable.length > 0 ? `;节点「${remote.unreachable.join('」「')}」整台读不到` : '')
    )
  }

  // 缓存只保留这一轮见过的文件 —— 否则删掉的会话会永远躺在缓存里,文件越滚越大。
  c.files = fresh
  saveCache(source, c)

  for (const f of files) if (!f.group) f.group = fresh[f.key]?.cwd ?? NO_CWD_GROUP

  // ── 汇总 ────────────────────────────────────────────────────────────────────
  const dayCells = new Map<string, Cell>()
  const modelCells = new Map<string, Cell>()
  const projectCells = new Map<string, Cell>()
  const total = emptyCell()
  const hist = new Array<number>(CONTEXT_BUCKETS.length).fill(0)
  /** 模型 + 是否长 prompt 档 → 缓存读 token。分档模型两档单价不同,省下的钱得分开算。 */
  const readByModel = new Map<string, { id: string; longPrompt: boolean; cacheRead: number }>()
  const habits = emptyHabits()
  const bgDir = backgroundDir()

  // 窗口内的日期,提前铺好 —— **没跑过的那天要画成 0,不能从图上消失**,不然「周末没干活」
  // 看起来会像「那天的数据丢了」。
  const dayKeys: string[] = []
  for (let i = 0; i < WINDOW_DAYS; i++) {
    const d = new Date(windowStart + i * 86_400_000)
    const p = (n: number): string => String(n).padStart(2, '0')
    const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    dayKeys.push(key)
    dayCells.set(key, emptyCell())
  }
  const inWindow = new Set(dayKeys)

  for (const f of files) {
    const entry = fresh[f.key]
    if (!entry) continue
    let anyInWindow = false
    for (const row of entry.rows) {
      if (!inWindow.has(row.day)) continue
      anyInWindow = true
      addRow(dayCells.get(row.day)!, row)
      addRow(total, row)
      let mc = modelCells.get(row.model)
      if (!mc) modelCells.set(row.model, (mc = emptyCell()))
      addRow(mc, row)
      let pc = projectCells.get(f.group)
      if (!pc) projectCells.set(f.group, (pc = emptyCell()))
      addRow(pc, row)
      const rk = `${row.model}${row.longPrompt ? '\u0000long' : ''}`
      const r = readByModel.get(rk) ?? { id: row.model, longPrompt: row.longPrompt === true, cacheRead: 0 }
      r.cacheRead += row.cacheRead
      readByModel.set(rk, r)
    }
    // ⚠️ 直方图是**整个文件**的,没法按天切 —— 所以只在这个文件对窗口有贡献时才并进来。
    // 代价:一个横跨窗口边界的会话,它窗口外那部分的上下文也会进分位数。可以接受(分位数问的是
    // 「我的上下文一般多大」,不是「这 7 天精确的分布」),但**不能**因此把它说成精确值。
    if (anyInWindow) for (let i = 0; i < hist.length; i++) hist[i]! += entry.hist[i] ?? 0
    // 习惯统计同理(整文件粒度),而且**只算人机会话** —— 后台会话单独记个数就够。
    // 只有本机的才可能是后台会话:Selena 不在远程那台上起它们。
    if (anyInWindow && entry.habit) addHabit(habits, entry.habit, !!f.localPath && !!bgDir && entry.cwd === bgDir)
  }
  habits.turns.sort((a, b) => a - b)

  const names = await projectNames()
  /** 分组键 → 这个会话的启动目录。同一组下所有文件的第一条 cwd 必然一致(slug 就是它算出来的)。 */
  const cwdOf = new Map<string, string>()
  for (const f of files) {
    const e = fresh[f.key]
    if (e?.cwd && !cwdOf.has(f.group)) cwdOf.set(f.group, e.cwd)
  }

  /**
   * slug → 界面上叫什么。
   *
   * ★ 关键的一条:**注册项目的真名必须一起参与撞名检测**。之前它们是直接定名就出局的,只有猜出
   *   来的那些互相比 —— 于是「注册名 `selena`」和「从 `~/Library/Application Support/selena`
   *   取出的 `selena`」谁也没发现对方,排行榜上并排两行一模一样的名字(这就是用户看到的那个 bug)。
   *
   * 撞了就往前多带一段路径再比,最多 4 段;还撞就认了(总好过名字一直加长)。
   */
  /**
   * 分组键 → 日志目录名。远程那批的键带着机器前缀,退回"从 slug 猜名字"这条路时
   * 必须先把前缀摘掉,否则界面上会出现 `colima:default:-home-selena-work` 这种东西。
   */
  const slugOf = (group: string): string => remote.groups.get(group)?.name ?? group

  function labelProjects(slugs: string[]): Map<string, string> {
    const out = new Map<string, string>()
    const taken = new Set<string>()
    const claim = (slug: string, label: string): void => {
      out.set(slug, label)
      taken.add(label)
    }
    const pending = slugs.filter((s) => {
      const cwd = cwdOf.get(s)
      const real = (cwd ? names.byDir.get(cwd) : undefined) ?? names.bySlug.get(slugOf(s))
      if (real) claim(s, real)
      else if (cwd && bgDir && cwd === bgDir) claim(s, BACKGROUND_LABEL)
      return !out.has(s)
    })
    // 有真路径就按路径分段(`ops-mcp` 就是 `ops-mcp`),没有才退回从 slug 猜(会把它拆成 `mcp`)。
    const labelAt = (s: string, depth: number): string => {
      if (s === NO_CWD_GROUP) return '未记录目录'
      const cwd = cwdOf.get(s)
      return cwd ? pathLabel(cwd, depth) : projectLabel(slugOf(s), depth)
    }
    let rest = pending
    for (let depth = 1; depth <= 4 && rest.length > 0; depth++) {
      const byLabel = new Map<string, string[]>()
      for (const s of rest) {
        const l = labelAt(s, depth)
        byLabel.set(l, [...(byLabel.get(l) ?? []), s])
      }
      const still: string[] = []
      for (const [label, group] of byLabel) {
        // 组内多于一个 = 互撞;`taken` 里已有 = 撞上了已经定名的(注册真名也在里面)。
        if (group.length === 1 && !taken.has(label)) claim(group[0]!, label)
        else if (depth === 4) for (const s of group) claim(s, labelAt(s, depth))
        else still.push(...group)
      }
      rest = still
    }
    return out
  }

  const projectLabels = labelProjects([...projectCells.keys()])
  /**
   * 路径提示:有 cwd 就是真路径(不再是「猜的」),没有才退回从 slug 反解。
   *
   * 远程那批**要把引擎名说出来**:那是 VM 里的路径,在这台 mac 上不存在。不说的话,排行榜上
   * 会有一行指着一个本机根本没有的目录 —— 而 `~` 缩写还会让它看起来像本机的。
   */
  const hintOf = (group: string): string => {
    if (group === NO_CWD_GROUP) return '日志里没记启动目录'
    const cwd = cwdOf.get(group)
    const path = cwd ? homePath(cwd, homedir()) : projectPathHint(slugOf(group))
    const h = remote.groups.get(group)?.harnessId
    return h ? `${path} · 节点 ${h}` : path
  }

  const toSlices = (
    m: Map<string, Cell>,
    label: (k: string) => string,
    hint?: (k: string) => string
  ): UsageSlice[] =>
    [...m.entries()]
      .map(([key, cell]) => ({ key, label: label(key), ...(hint ? { hint: hint(key) } : {}), ...cell }))
      // 价格未知的那几行 usd 都是 0,彼此之间按请求数排 —— 否则顺序就是 Map 插入顺序,每次刷新乱跳。
      .sort((a, b) => b.usd - a.usd || b.requests - a.requests)

  const days: UsageDay[] = dayKeys.map((date) => ({ date, ...dayCells.get(date)! }))

  return {
    source,
    logsDir,
    available: true,
    days,
    total,
    models: toSlices(modelCells, (k) => k),
    projects: toSlices(projectCells, (g) => projectLabels.get(g) ?? projectLabel(slugOf(g)), hintOf),
    context: percentilesFrom(hist),
    ...(reader.habits ? { habits } : {}),
    savedUsd: cacheSavedUsd([...readByModel.values()]),
    computedAt: new Date().toISOString(),
    scannedFiles: scanned,
    droppedFiles,
    unreadableFiles,
    ...(remote.unreachable.length > 0 ? { unreachableEngines: remote.unreachable } : {}),
    elapsedMs: Date.now() - started
  }
}

/** IPC 入口 —— 同一个来源并发的请求共用同一次扫描。 */
export function usageDetail(source: UsageSource): Promise<UsageDetail> {
  const running = inflight.get(source)
  if (running) return running
  const p = computeUsageDetail(source).finally(() => inflight.delete(source))
  inflight.set(source, p)
  return p
}

/** 测试用:把进程内缓存清掉。 */
export function resetLedgerCacheForTests(): void {
  caches.clear()
  inflight.clear()
}
