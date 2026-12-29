// ─────────────────────────────────────────────────────────────────────────────
// 节点侧的 `POST /rpc` —— 「控制面想对这台机器上的文件/仓库做点什么」。  (§8.2 / H7)
// ─────────────────────────────────────────────────────────────────────────────
//
// 它是 entry.ts 那个 http 服务上的第三条路(`/health` 免鉴权、`/ls` 要令牌、`/rpc` 要令牌),
// **不走 `/ws`**:ws 上那套 ControlMsg 每条都以「哪段会话」为前提,而这里全是节点级的一次性
// 问答,为它捏一个假 runId 是纯粹的谎(理由写在 main/harness-fs.ts 顶注)。
//
// ── 这一层只做三件事 ──────────────────────────────────────────────────────────
//  1. **coerce**:入站一律 UNTRUSTED。形状不对就 `{ok:false}`,**不补默认值** —— 补出来的
//     空 root 会变成「对沙箱根干这件事」,那正是最不该猜的一次。
//  2. **闸**:每一个路径都得落在 `cwdRoot` 之内。判据用 root-guard.ts 的 `isWithinRoot`(和会话
//     cwd 守卫同一份),项目内的相对路径再由 fs-core 的 `safeResolve` 关第二道。
//  3. **转调**:干活的是 `fs-core.ts` / `git-sequencer.ts` —— 和控制面本机跑的**同一份代码**。
//     这里一行业务逻辑都不许有,写了就是第二份实现,而两份分叉的表现是「同一个项目电脑上
//     看到的树和 VM 里的不一样」,且没有任何报错。
//
// ── 关于绝对路径 ─────────────────────────────────────────────────────────────
// fs-core 的 `readFileIn`/`writeFileIn`/`readImageIn` 认绝对路径,并走「项目外那道闸」
// (`resolveExternalFile`)—— 那是给本机上「打开 agent 在对话里提到的 ~/.claude/plans/xxx」
// 用的。**在节点这一侧那条口子必须关死**:沙箱根是这个进程唯一的硬不变式(entry.ts 顶注第 3 条),
// 为了少数几个越界文件把它打开,等于把守卫降级成建议。所以 `fs.*` 收相对路径(`relInRoot`)、
// `raw.*` 收沙箱根内的绝对路径(`absWithin`),两道闸一个字没动过。
//
// ── 2026-10-13:`ext.*` —— 沙箱根之外唯一的一组口子,而且只读 ───────────────────
// 上面那段原本还带一句「已知代价:VM 里 `~/.claude/…` 的文件在编辑器里打不开」。那句代价
// 在真实使用里被反复撞上:harness 按项目写的东西(会话记录、计划、**记忆**)全住在
// `~/.claude/projects/<slug>/` 下,而沙箱根是 `$HOME/selena-node/work` —— 于是「另一个会话
// 写了个文件」在界面上是一句「这个路径在本项目里不存在」,而文件好端端躺在那儿。
//
// 补的是 `ext.list` / `ext.read` / `ext.image` 三条。它们**不是把上面那道闸放宽了**:
//   ① 只读。没有 `ext.write` 这种东西,而且认不出的 op 走 default 那句,不会悄悄办;
//   ② 认的根由**节点自己**现算(`extReadRoots`),控制面报什么路径都改不了这组根 ——
//      多出来的面是节点声明的,不是入参撑开的;
//   ③ 一律走 `extTarget` → `fs-core` 的 `(root, rel)` 两段式,软链逃逸交给 `safeResolve`。
//
// ── 2026-10-22:第三个根 `claudeTmpDir()` ────────────────────────────────────
// 上面那句「已知代价」里举的例子之一(`/tmp/x`)在真实使用里就是**天天撞**的那一类:Bash
// 后台任务的输出落在 `<os.tmpdir()>/claude-<uid>/<slug>/<会话 id>/tasks/<handle>.output`,
// 那条绝对路径原样出现在工具卡上(「Read b0ev4qof8.output」),点一下得到的却是
// 「这个路径在本项目里不存在」—— 而文件好端端躺在节点上。判据照旧是**节点自己算**的
// (`claudeTmpDir()` 读的是这个进程的 uid / TMPDIR),第②条一个字没动。
//
// ⚠️ 剩下的代价仍然如实记在这:这三个根**之外**的绝对路径(`/etc/hosts`、`/tmp/别的东西`)
//    依旧读不到。要覆盖它们就只能由控制面把路径报进来当授权,那正好推翻第②条,所以刻意不做。

import { execFile } from 'node:child_process'
import {
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { absWithin, relInRoot, rootWithin, withinAnyRoot } from './root-guard'
import {
  classifyWatchPath,
  copyEntryIn,
  createEntryIn,
  fileIndexStatus,
  findDirsIn,
  findFilesIn,
  indexFiles,
  invalidateFileIndex,
  listDirIn,
  readFileIn,
  readImageIn,
  renameEntryIn,
  searchIn,
  trashIntoDir,
  writeFileIn
} from '../../fs-core'
import { GIT_SAFE_CONFIG } from '../../git-safe-config'
import { readSequencer } from '../../git-sequencer'
import { sdkLatest } from './npm-latest'
import { nodeSessionCount, nodeSessionList, nodeSessionMtimes, nodeSessionRecent, nodeStoreFor, nodeUndoRewind } from './node-sessions'
import { engineAccount, nodeEngineStatus } from './engine-account'
import { installEngine } from './engine-cli'
import { sdkInstall, sdkInstallStatus } from './sdk-install'
import { usageScanCodex } from './usage-scan-codex'
import { usageScanCursor } from './usage-scan-cursor'
import { nodeVersions } from './versions'
import {
  coerceExtraIds,
  coerceGates,
  nodeDefinition,
  nodeHover,
  nodeLspDiagnostics,
  nodeLspDispose,
  nodeLspDocClose,
  nodeLspDocSync,
  nodeLspInstall,
  nodeLspInstallStatus,
  nodeLspStatus,
  nodePrepareRename,
  nodeReferences,
  nodeRename,
  nodeSymbols
} from './lsp'
import { scanTranscript } from '../../usage-scan'
import {
  claudeHomeDir,
  claudeTmpDir,
  notesDirFor,
  SAFE_SESSION_ID,
  transcriptDirFor
} from '../../transcript-dir'
import type {
  NodeFsTick,
  NodeGitRun,
  NodeRawStat,
  NodeRpcResponse,
  NodeSessionRow,
  NodeUsageFile,
  NodeUsageScan
} from '../../harness-fs'
import type { SearchFlags } from '../../../shared/fs'
import { isRewindUndo, type ForkResult, type RewindPreview } from '../../../shared/agent'
import type { NotesState } from '../../../shared/notes'

/** 多久没人 `fs.poll` 就把 watcher 收掉。控制面正常是 ~1.2s 一次 —— 静默这么久 = 它没了。 */
const WATCH_LEASE_MS = 30_000
/** 租约巡检间隔。定时器 unref,不因为它而让节点进程赖着不退。 */
const SWEEP_MS = 10_000
/** 问引擎的服务端要额度最多等多久(控制面那头等 15 秒)。 */
const ENGINE_ASK_MS = 10_000
/** 同时最多监视几个项目根。到顶就不再收新的(`watching:false`),不是静默丢弃。 */
const MAX_WATCHED_ROOTS = 16
/** 一次 `git.run` 最长跑多久的兜底上限 —— 控制面报的 timeoutMs 也是 UNTRUSTED 的。 */
const GIT_TIMEOUT_CAP_MS = 10 * 60_000
/** 一次 `git.run` 的 stdout/stderr 上限兜底(同上,控制面报的数不能无条件信)。 */
const GIT_MAX_BUFFER_CAP = 64 * 1024 * 1024
/**
 * `usage.scan` 一次最多处理几份 —— 和控制面 `usage-ledger.ts` 的 `MAX_FILES_PER_RUN` 同一个数,
 * 两侧对「一次扫描的天花板」说同一句话。超出的报进 `dropped`,不静默扔掉。
 */
const USAGE_CAP = 4000
/** 每真扫这么多份让出一次事件循环。同 usage-ledger 的 `YIELD_EVERY`,理由见下面 `usageScan`。 */
const USAGE_YIELD_EVERY = 8

// ── coerce(入站 UNTRUSTED)────────────────────────────────────────────────────

const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const asNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** SearchFlags:三个布尔必须都在(缺一个就说明发的人和这里对不上,别猜),dir、files 可选。 */
function asFlags(v: unknown): SearchFlags | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.caseSensitive !== 'boolean' || typeof o.wholeWord !== 'boolean' || typeof o.regex !== 'boolean')
    return null
  // `hidden` 也是"给了就必须对形状"(和 dir 同一条纪律):给个 'true' 字符串被当成 true,
  // 会让一条只该扫可见文件的搜索悄悄多翻半棵树;给个 1 被当成没给,则是反过来的沉默。
  if (o.hidden !== undefined && typeof o.hidden !== 'boolean') return null
  if (o.files !== undefined && !(Array.isArray(o.files) && o.files.every((x) => typeof x === 'string'))) return null
  const base = {
    caseSensitive: o.caseSensitive,
    wholeWord: o.wholeWord,
    regex: o.regex,
    ...(o.hidden === undefined ? {} : { hidden: o.hidden }),
    ...(o.files === undefined ? {} : { files: o.files as string[] })
  }
  if (o.dir === undefined) return base
  const dir = asStr(o.dir)
  return dir === null ? null : { ...base, dir }
}

/** `env`:只收 string→string 的平表。有一个值不是字符串就整条判废(局部丢弃 = 静默换了行为)。 */
function asEnv(v: unknown): Record<string, string> | null | undefined {
  if (v === undefined) return undefined
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val !== 'string') return null
    out[k] = val
  }
  return out
}

/** `argv`:必须是纯字符串数组。 */
function asArgv(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null
  return v.every((x) => typeof x === 'string') ? (v as string[]) : null
}

/**
 * 这个项目下每份会话日志的用量摘要。
 *
 * ⚠️ **一定要让出事件循环**:节点这一个进程同时在服务会话的 `/ws`、文件树的 `fs.*`。整份
 *    291 MB 的 `readFileSync` + `JSON.parse` 在控制面实测 1.49 秒 —— 在这里同步跑完,那 1.5 秒
 *    里 VM 上所有会话的输出都不流动。所以每扫 8 份让一次(和 usage-ledger 同一个数)。
 * ⚠️ 只扫 `transcriptDirFor(cwd)` **这一个**目录,不扫 `~/.claude/projects/*` 整棵树。同
 *    `sessions.recent` 的理由:cwd 已经给了(而且过了沙箱闸),多扫别的目录就是一条越权路径,
 *    而且会把 VM 里手工 `claude` 过、没登记成 Selena 项目的目录也算进账。
 */
async function usageScan(cwd: string, sinceMs: number, known: Record<string, string>): Promise<NodeUsageScan> {
  const dir = transcriptDirFor(cwd)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { files: [], dropped: 0, unreadable: 0 } // 这个项目在这台机器上还没聊过
  }
  const found: Array<{ path: string; mtimeMs: number; size: number }> = []
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue
    const id = n.slice(0, -6)
    // 同 node-sessions.ts 列会话时那两道闸。这里的 `path` 会被控制面当缓存键原样存下来,
    // 让一个奇形怪状的名字进去只会让缓存里多一条永远不命中的垃圾。
    if (!SAFE_SESSION_ID.test(id) || id.includes('..')) continue
    const path = join(dir, n)
    try {
      const st = statSync(path)
      if (st.mtimeMs >= sinceMs) found.push({ path, mtimeMs: st.mtimeMs, size: st.size })
    } catch {
      /* 刚被删掉 / 读不了 stat —— 这一份根本没进候选,不算 unreadable */
    }
  }
  // 新的在前 —— 真撞上上限时,留下的该是最近的那些(账单看的是这 7 天)。
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const dropped = Math.max(0, found.length - USAGE_CAP)
  if (dropped > 0) {
    console.error(`[rpc] usage.scan: ${cwd} 有 ${found.length} 份落在窗口内,只扫最新的 ${USAGE_CAP} 份`)
  }
  const files: NodeUsageFile[] = []
  let unreadable = 0
  let scanned = 0
  for (const f of found.slice(0, USAGE_CAP)) {
    // 控制面缓存里那份还新鲜(会话文件只追加,mtime+size 一致就是同一份内容)⇒ 不重扫。
    if (known[f.path] === `${f.mtimeMs}:${f.size}`) {
      files.push({ ...f, digest: null })
      continue
    }
    try {
      const digest = scanTranscript(readFileSync(f.path, 'utf8'))
      files.push({ ...f, digest })
    } catch {
      // **不报这一条**:`digest:null` 的意思是"用你缓存里那份",而它缓存里可能什么都没有。
      // 只记个数,由控制面并进它自己那句「这份账是偏小的」。
      unreadable++
    }
    if (++scanned % USAGE_YIELD_EVERY === 0) await new Promise<void>((r) => setImmediate(r))
  }
  return { files, dropped, unreadable }
}

// ── 闸 ───────────────────────────────────────────────────────────────────────
//
// 闸本身(`rootWithin` / `relInRoot`,连同它们底下的 `absWithin` / `isWithinRoot`)
// 2026-09-21 整族搬去了 `./root-guard` —— 原先 `isWithinRoot` 住在 entry.ts,本文件为了
// 拿它得反向 import,`entry → rpc → entry` 成环。现在本文件、`entry.ts`、`file-route.ts`
// 都只单向依赖那个叶子。**别把任何一个搬回来,也别在任何一边抄一份**(理由写在那边)。

// ── 改动通知:节点侧 watcher + 控制面轮询 ──────────────────────────────────────
//
// ★ 为什么是**轮询**而不是把事件推回控制面:推事件要一条长连接,而 fs 事件在一次 `npm i`
//   里是几万条 —— 那会把隧道打满,而控制面对这几万条的反应只有一个:重读一次树。所以节点侧
//   只维护两个**单调计数器**,控制面每 ~1.2s 问一次「变没变」,变了才刷。天然合并,零风暴。
//
// ★ 租约:控制面可能是崩了、关了项目、或者隧道断了。没有租约的话,VM 里会永远挂着一个
//   recursive watcher(inotify 句柄按目录数算,一个大仓能吃掉上千个)。

interface RootWatch {
  watcher: FSWatcher | null
  fs: number
  git: number
  watching: boolean
  lastPoll: number
}

const watched = new Map<string, RootWatch>()
let sweeper: NodeJS.Timeout | null = null

function sweep(): void {
  const now = Date.now()
  for (const [root, w] of watched) {
    if (now - w.lastPoll > WATCH_LEASE_MS) {
      try {
        w.watcher?.close()
      } catch {
        /* ignore */
      }
      watched.delete(root)
      invalidateFileIndex(root)
    }
  }
  if (watched.size === 0 && sweeper) {
    clearInterval(sweeper)
    sweeper = null
  }
}

function ensureSweeper(): void {
  if (sweeper) return
  sweeper = setInterval(sweep, SWEEP_MS)
  sweeper.unref?.()
}

function tickOf(w: RootWatch): NodeFsTick {
  return { fs: w.fs, git: w.git, watching: w.watching }
}

function startWatch(root: string): NodeFsTick {
  const existing = watched.get(root)
  if (existing) {
    existing.lastPoll = Date.now()
    return tickOf(existing)
  }
  if (watched.size >= MAX_WATCHED_ROOTS) {
    // 说实话:控制面看到 watching:false 会停掉轮询并提示「要手点 ↻」,而不是以为一切正常。
    return { fs: 0, git: 0, watching: false }
  }
  const w: RootWatch = { watcher: null, fs: 0, git: 0, watching: false, lastPoll: Date.now() }
  try {
    // recursive 在 Linux 上要 Node ≥20(节点按 node22 打包)。起不来就 watching:false,
    // 绝不假装在看着。
    w.watcher = watch(root, { recursive: true, persistent: false }, (_evt, name) => {
      const kind = classifyWatchPath(typeof name === 'string' ? name : '')
      if (kind === 'skip') return
      if (kind === 'git') w.git++
      else {
        w.fs++
        invalidateFileIndex(root) // 树变了 ⇒ ⌘P 的索引作废(和本机 fs-ipc 同一条规矩)
      }
    })
    w.watcher.on('error', () => {
      w.watching = false
      try {
        w.watcher?.close()
      } catch {
        /* ignore */
      }
      w.watcher = null
    })
    w.watching = true
  } catch {
    w.watching = false
  }
  watched.set(root, w)
  ensureSweeper()
  return tickOf(w)
}

function pollWatch(root: string): NodeFsTick {
  const w = watched.get(root)
  if (!w) return startWatch(root) // 租约过期后控制面还在问 ⇒ 重新挂上,别让它一直读到 0
  w.lastPoll = Date.now()
  return tickOf(w)
}

function stopWatch(root: string): { ok: boolean } {
  const w = watched.get(root)
  if (!w) return { ok: true }
  try {
    w.watcher?.close()
  } catch {
    /* ignore */
  }
  watched.delete(root)
  invalidateFileIndex(root)
  if (watched.size === 0 && sweeper) {
    clearInterval(sweeper)
    sweeper = null
  }
  return { ok: true }
}

/** 进程收摊时把 watcher 全关掉(测试也用它,免得跨用例互相污染)。 */
export function stopAllNodeWatches(): void {
  for (const root of [...watched.keys()]) stopWatch(root)
}

// ── git ──────────────────────────────────────────────────────────────────────

/**
 * 在节点上跑一条 git。**env 直接 merge 进 `process.env`**,不做白名单。
 *
 * 理由:这台 VM 本身就是信任边界 —— 同一枚令牌开出来的会话可以让 claude-code 跑任意 bash,
 * 而 git 本来就能跑仓库里的钩子(= 任意代码)。在 env 上设白名单挡不住任何人,只会让
 * `GIT_SEQUENCE_EDITOR` / `GIT_AUTHOR_DATE` 这些必需项在某天悄悄失效。真正的边界是
 * **cwd 必须在沙箱根内** —— 那一条在下面硬判。
 */
function runGit(
  cwd: string,
  argv: string[],
  stdin: string | undefined,
  env: Record<string, string> | undefined,
  timeoutMs: number,
  maxBuffer: number
): Promise<NodeGitRun> {
  return new Promise((done) => {
    const child = execFile(
      'git',
      [...GIT_SAFE_CONFIG, ...argv],
      {
        cwd,
        timeout: Math.max(1, Math.min(timeoutMs, GIT_TIMEOUT_CAP_MS)),
        maxBuffer: Math.max(1, Math.min(maxBuffer, GIT_MAX_BUFFER_CAP)),
        env: { ...process.env, ...(env ?? {}) },
        encoding: 'utf8'
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null
        // 判据逐字对齐控制面 git-run.ts 的 runOnce —— 两边对"这次算超时还是算失败"
        // 必须说同一句话,否则同一条命令在本机和远程会得到两种解释。
        const bufferOverflow = e?.code === 'ENOBUFS' || e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        return done({
          code: typeof e?.code === 'number' ? e.code : err ? null : 0,
          signal: e?.signal ?? null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          timedOut: !!e && e.killed === true && !bufferOverflow,
          bufferOverflow
        })
      }
    )
    // ⚠️ 真机上就是这一行把节点打死过:`git --version` 不读 stdin,它先退出、管道关闭,
    // 我们的 end() 撞上 `EPIPE`;stdin 是 Socket,没有 'error' 监听就是 Unhandled 'error'
    // event ⇒ **整个 harness 节点进程退出**,此后控制面的每一次 fs/git 都是 ECONNREFUSED。
    // 单测抓不到:那里 runGit 整个被桩掉,execFile 从没真跑过。判据逐字同 git-run.ts。
    child.stdin?.on('error', () => {})
    child.stdin?.end(stdin ?? '')
  })
}

// ── 会话历史(干活的在 ./node-sessions.ts)─────────────────────────────────────

/** SDK 回来的一行 → 我们协议里的一行。多余字段一概不带(协议是收窄的,见 NodeSessionRow)。 */
function sessionRow(s: { sessionId: string; lastModified: number; summary?: string; firstPrompt?: string }): NodeSessionRow {
  return {
    sessionId: s.sessionId,
    lastModified: s.lastModified,
    ...(s.summary !== undefined ? { summary: s.summary } : {}),
    ...(s.firstPrompt !== undefined ? { firstPrompt: s.firstPrompt } : {})
  }
}

// ── raw fs(补 git 那些绕过 run() 直接摸盘的地方)───────────────────────────────

function rawStat(abs: string): NodeRawStat {
  try {
    const st = statSync(abs)
    let executable = false
    try {
      executable = st.isFile() && (st.mode & constants.S_IXUSR) !== 0
    } catch {
      /* ignore */
    }
    return { exists: true, file: st.isFile(), dir: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs, executable }
  } catch {
    return { exists: false, file: false, dir: false, size: 0, mtimeMs: 0, executable: false }
  }
}

/**
 * `ext.*` 这组**只读** op 认的根 —— 这一组是**节点自己声明的**,控制面改不了。
 *
 * ① `cwdRoot`:沙箱根本身。放进来不多开任何面(`fs.*` 早就能读它),但让控制面那侧的
 *    回退分支只有一条路,不必先自己判"这条在不在根内"—— 判据抄第二份的失效是静默的。
 * ② `claudeHomeDir()`:harness 按项目写的那批文件住在这儿(`projects/<slug>/` 下的会话
 *    记录、**记忆**、计划)。它是节点用户的 `~/.claude`,**在沙箱根之外** —— 这正是
 *    「另一个会话写了个文件,我却打不开」的全部原因(沙箱根是 `$HOME/selena-node/work`)。
 * ③ `claudeTmpDir()`:CLI 给这个 uid 开的临时目录。Bash 后台任务的输出
 *    (`<slug>/<会话 id>/tasks/<handle>.output`)落在这儿,而那条路径会原样出现在工具卡上
 *    让人去点。Windows 上这个函数回 `null`,于是这一档根本不存在(而不是一个瞎拼的目录)。
 *
 * ⚠️ 为什么不是「会话里出现过的任意绝对路径」:那个集合在节点这一侧验不了(事件流在控制
 *    面),于是只能由控制面报进来 —— 那就等于**入参撑开了面**,`harness-fs.ts` 顶注第 1 条
 *    的那句「不是入参撑开的」当场作废。已知代价如实记在这:这三个根之外的绝对路径
 *    (`/etc/hosts`、`/tmp/` 下别的东西)在编辑器里仍然打不开,会得到「读不到」。
 *
 * ⚠️ 根一律 realpath 过再给出去 —— 这不是洁癖,是 mac 上的硬需求:`/tmp` 是 `/private/tmp`
 *    的软链、`os.tmpdir()` 给的 `/var/folders/…` 是 `/private/var/folders/…` 的软链。根取
 *    词法形式的话,`withinAnyRoot` 放行之后 `safeResolve` 那第二道会拿 realpath 过的文件去比
 *    一个没 realpath 的根,当场把自己拒掉 —— 表现是「加了根还是打不开」,且不报错。
 *    入参那一侧由 {@link extTarget} 归一,两头必须用同一种形式。
 */
function extReadRoots(cwdRoot: string): string[] {
  return [cwdRoot, claudeHomeDir(), claudeTmpDir()].filter((r): r is string => !!r).map(realOf)
}

/** 软链跟到底;路径还不存在就原样回(那时候读出来一定是 null,由 fs-core 说这句话)。 */
function realOf(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * `ext.*` 三条共用的闸:绝对路径 → 落在哪个声明根里的 `{root, rel}`,一个都不沾回 `null`。
 *
 * ⚠️ `isAbsolute` 这道判在 `realOf` **之前**,顺序不能倒:`realpathSync('memory/x.md')` 会拿
 *    **进程 cwd** 去解析,那个文件恰好存在时相对路径就被悄悄升成了绝对路径 —— 等于「相对
 *    路径一律拒」这条当场破掉,而且破得无声无息。
 *
 * ⚠️ 入参 realpath 只会让面更**窄**,不会更宽:软链指到根外的,在这儿就被判出去了(原来是
 *    放行到 `safeResolve` 再拦)。真正的理由见 {@link extReadRoots} 末尾那段 —— 根和入参得
 *    是同一种形式。
 */
function extTarget(cwdRoot: string, p: unknown): { root: string; rel: string } | null {
  const s = asStr(p)
  if (s === null || !isAbsolute(s)) return null
  return withinAnyRoot(extReadRoots(cwdRoot), realOf(s))
}

/**
 * `notes.dir` 的答案 —— 路径本身在 {@link notesDirFor}(控制面本机那支 import 的是同一份),
 * 这里只补上"它此刻存在吗"。
 *
 * 那个目录落在 `extReadRoots` 的第二个根 `claudeHomeDir()` **里面**,所以读它不需要再开
 * 任何面 —— 这也是这条 op 只回路径、内容照走 `ext.list` / `ext.read` 的原因。
 */
function notesState(cwd: string): NotesState {
  const dir = notesDirFor(cwd)
  return { dir, exists: existsSync(dir) }
}

// ── 分发 ─────────────────────────────────────────────────────────────────────

const ok = (value: unknown): NodeRpcResponse => ({ ok: true, value })
const bad = (reason: string): NodeRpcResponse => ({ ok: false, reason })

/**
 * 处理一条节点 RPC。
 *
 * `cwdRoot` 由 entry.ts 传进来(env 里的 `SELENA_NODE_CWD_ROOT`)。返回值一定是
 * `NodeRpcResponse`:**不抛**。抛出去的话 http 层只能回 500,而控制面分不清"这条不支持"
 * 和"这台机器炸了"。
 */
export async function handleNodeRpc(raw: unknown, cwdRoot: string): Promise<NodeRpcResponse> {
  if (!raw || typeof raw !== 'object') return bad('请求不是对象')
  const r = raw as Record<string, unknown>
  const op = asStr(r.op)
  if (!op) return bad('缺少 op')

  try {
    switch (op) {
      // ── 项目文件 ──────────────────────────────────────────────────────────
      case 'fs.list': {
        const root = rootWithin(cwdRoot, r.root)
        const rel = relInRoot(r.path)
        if (!root || rel === null) return bad('路径越界或形状不对')
        return ok(listDirIn(root, rel))
      }
      case 'fs.read': {
        const root = rootWithin(cwdRoot, r.root)
        const rel = relInRoot(r.path)
        if (!root || rel === null) return bad('路径越界或形状不对')
        return ok(readFileIn(root, rel))
      }
      case 'fs.write': {
        const root = rootWithin(cwdRoot, r.root)
        const rel = relInRoot(r.path)
        const content = asStr(r.content)
        const expect = asNum(r.expectMtime)
        if (!root || rel === null || content === null || expect === null) return bad('路径越界或形状不对')
        return ok(writeFileIn(root, rel, content, expect))
      }
      case 'fs.create': {
        const root = rootWithin(cwdRoot, r.root)
        const rel = relInRoot(r.path)
        if (!root || rel === null || typeof r.isDir !== 'boolean') return bad('路径越界或形状不对')
        return ok(createEntryIn(root, rel, r.isDir))
      }
      case 'fs.rename': {
        const root = rootWithin(cwdRoot, r.root)
        const from = relInRoot(r.from)
        const to = relInRoot(r.to)
        if (!root || from === null || to === null) return bad('路径越界或形状不对')
        return ok(renameEntryIn(root, from, to))
      }
      case 'fs.copy': {
        const root = rootWithin(cwdRoot, r.root)
        const from = relInRoot(r.from)
        const toDir = relInRoot(r.toDir)
        if (!root || from === null || toDir === null) return bad('路径越界或形状不对')
        return ok(copyEntryIn(root, from, toDir))
      }
      case 'fs.trash': {
        const root = rootWithin(cwdRoot, r.root)
        const rel = relInRoot(r.path)
        if (!root || rel === null) return bad('路径越界或形状不对')
        return ok(trashIntoDir(root, rel))
      }
      case 'fs.search': {
        const root = rootWithin(cwdRoot, r.root)
        const query = asStr(r.query)
        const flags = asFlags(r.flags)
        if (!root || query === null || !flags) return bad('路径越界或形状不对')
        return ok(searchIn(root, query, flags))
      }
      case 'fs.image': {
        const root = rootWithin(cwdRoot, r.root)
        const rel = relInRoot(r.path)
        if (!root || rel === null) return bad('路径越界或形状不对')
        return ok(readImageIn(root, rel))
      }
      case 'fs.findFiles': {
        const root = rootWithin(cwdRoot, r.root)
        const query = asStr(r.query)
        const limit = asNum(r.limit)
        if (!root || query === null || limit === null) return bad('路径越界或形状不对')
        return ok(findFilesIn(root, query, limit))
      }
      case 'fs.findDirs': {
        const root = rootWithin(cwdRoot, r.root)
        const query = asStr(r.query)
        const limit = asNum(r.limit)
        if (!root || query === null || limit === null) return bad('路径越界或形状不对')
        return ok(findDirsIn(root, query, limit))
      }
      case 'fs.listAll': {
        const root = rootWithin(cwdRoot, r.root)
        if (!root) return bad('路径越界或形状不对')
        return ok(indexFiles(root))
      }
      case 'fs.indexStatus': {
        const root = rootWithin(cwdRoot, r.root)
        if (!root) return bad('路径越界或形状不对')
        // 先 indexFiles:紧跟在 fs.listAll 后面问时命中 5s 缓存,问的就是同一次建出来的那份;
        // 单独问也有答案,而不是一句"还没建过"。
        indexFiles(root)
        return ok(fileIndexStatus(root))
      }

      // ── 改动通知 ──────────────────────────────────────────────────────────
      case 'fs.watch': {
        const root = rootWithin(cwdRoot, r.root)
        if (!root) return bad('路径越界或形状不对')
        return ok(startWatch(root))
      }
      case 'fs.poll': {
        const root = rootWithin(cwdRoot, r.root)
        if (!root) return bad('路径越界或形状不对')
        return ok(pollWatch(root))
      }
      case 'fs.unwatch': {
        const root = rootWithin(cwdRoot, r.root)
        if (!root) return bad('路径越界或形状不对')
        return ok(stopWatch(root))
      }

      // ── git ───────────────────────────────────────────────────────────────
      case 'git.run': {
        const cwd = absWithin(cwdRoot, r.cwd)
        const argv = asArgv(r.argv)
        const timeoutMs = asNum(r.timeoutMs)
        const maxBuffer = asNum(r.maxBuffer)
        const env = asEnv(r.env)
        const stdin = r.stdin === undefined ? undefined : asStr(r.stdin)
        if (!cwd || !argv || timeoutMs === null || maxBuffer === null || env === null) return bad('路径越界或形状不对')
        if (r.stdin !== undefined && stdin === null) return bad('stdin 形状不对')
        return ok(await runGit(cwd, argv, stdin ?? undefined, env, timeoutMs, maxBuffer))
      }
      case 'git.sequencer': {
        const gitDir = absWithin(cwdRoot, r.gitDir)
        if (!gitDir) return bad('路径越界或形状不对')
        return ok(readSequencer(gitDir))
      }

      // ── 会话历史 ──────────────────────────────────────────────────────────
      case 'sessions.list': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const limit = asNum(r.limit)
        if (!cwd || limit === null || limit <= 0) return bad('路径越界或形状不对')
        // limit 是 UNTRUSTED 的:一个 1e9 会让节点把整棵 projects 树 parse 一遍再经隧道回来。
        return ok((await nodeSessionList(cwd, Math.min(Math.floor(limit), 500))).map(sessionRow))
      }
      case 'sessions.info': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const sid = asStr(r.sessionId)
        if (!cwd || !sid || !SAFE_SESSION_ID.test(sid) || sid.includes('..')) return bad('路径越界或形状不对')
        const info = await (await nodeStoreFor(cwd, sid))?.info(cwd, sid)
        return ok(info ? sessionRow(info) : null)
      }
      case 'sessions.count': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        if (!cwd) return bad('路径越界或形状不对')
        return ok(await nodeSessionCount(cwd))
      }
      case 'sessions.transcript': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const sid = asStr(r.sessionId)
        if (!cwd || !sid || !SAFE_SESSION_ID.test(sid) || sid.includes('..')) return bad('路径越界或形状不对')
        // `null` = 这台机器上没有这个 id(合法答案,不是「读不到」)。
        return ok((await (await nodeStoreFor(cwd, sid))?.transcript(cwd, sid, {})) ?? null)
      }
      case 'sessions.delete': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const sid = asStr(r.sessionId)
        if (!cwd || !sid || !SAFE_SESSION_ID.test(sid) || sid.includes('..')) return bad('路径越界或形状不对')
        return ok({ ok: (await (await nodeStoreFor(cwd, sid))?.remove(cwd, sid)) ?? false })
      }
      case 'sessions.fork': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const sid = asStr(r.sessionId)
        const upTo = asStr(r.upToMessageId)
        const title = r.title === undefined ? undefined : asStr(r.title)
        if (!cwd || !sid || !SAFE_SESSION_ID.test(sid) || sid.includes('..')) return bad('路径越界或形状不对')
        // `upToMessageId` 是必给的:它决定抄到哪一条为止。`undefined` 在 SDK 那边是"抄全部",
        // 和"控制面漏传了一格"长得一模一样 —— 后者的表现是分叉出来的会话莫名其妙带着后面
        // 那几轮,而没有任何报错。所以这里宁可判废。
        if (!upTo) return bad('路径越界或形状不对')
        if (r.title !== undefined && title === null) return bad('title 形状不对')
        // `before` 只认真布尔(或不给)。猜成 false 就是退回"含原提问"那个分叉 —— ✎ 改写重发
        // 最想修掉的那种坏,而且不报错。
        if (r.before !== undefined && typeof r.before !== 'boolean') return bad('before 形状不对')
        try {
          const store = await nodeStoreFor(cwd, sid)
          if (!store) return ok({ ok: false, error: '这个项目里没有这段对话。' } satisfies ForkResult)
          return ok(await store.fork(cwd, sid, upTo, title ?? undefined, r.before === true))
        } catch (err) {
          // 回 `ok(...)` 而不是 `bad(...)`:这一趟 RPC **办成了**(节点收到了、试过了),
          // 只是分叉本身没成。两者在控制面是两句不同的话 —— `bad` 会被说成"读不到那台引擎"。
          return ok({ ok: false, error: err instanceof Error ? err.message : String(err) } satisfies ForkResult)
        }
      }
      case 'sessions.rewind': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const sid = asStr(r.sessionId)
        const uid = asStr(r.userMessageId)
        if (!cwd || !sid || !SAFE_SESSION_ID.test(sid) || sid.includes('..')) return bad('路径越界或形状不对')
        if (!uid) return bad('路径越界或形状不对')
        // ⚠️⚠️ `dryRun` **只认真布尔**,不许补默认值。这一格是"点了预览"和"真的把 VM 上的文件
        //      改了"之间的唯一区别,而两者在界面上长得一模一样(见 main/harness-fs.ts 那段 ⚠️⚠️)。
        //      所以形状不对就判废 —— 猜成 false 是在替用户按下那个不可撤销的按钮。
        if (typeof r.dryRun !== 'boolean') return bad('dryRun 形状不对')
        // 失败翻成 `error` 字段,回 `ok(...)`:这一趟 RPC **办成了**,只是回退本身可能没成 —— `bad` 会被控制面
        // 说成"读不到那台引擎"。
        if (isRewindUndo(uid)) return ok(await nodeUndoRewind(cwd, sid, uid, r.dryRun))
        const store = await nodeStoreFor(cwd, sid)
        if (!store) {
          return ok({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '这个项目里没有这段对话。' } satisfies RewindPreview)
        }
        return ok(await store.rewind(cwd, sid, uid, r.dryRun))
      }
      case 'sessions.mtimes': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const ids = asArgv(r.ids)
        if (!cwd || !ids) return bad('路径越界或形状不对')
        // 上限和 sessions.list 同一条理由:ids 是 UNTRUSTED 的,一万个 id 就是一万次 stat。
        const safe = ids.slice(0, 500).filter((id) => SAFE_SESSION_ID.test(id) && !id.includes('..'))
        return ok(await nodeSessionMtimes(cwd, safe))
      }
      case 'sessions.recent': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const sinceMs = asNum(r.sinceMs)
        if (!cwd || sinceMs === null) return bad('路径越界或形状不对')
        return ok(await nodeSessionRecent(cwd, sinceMs))
      }
      case 'usage.scan': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        const sinceMs = asNum(r.sinceMs)
        const known = asEnv(r.known)
        // `known` **必须给**(空表就写 `{}`):`undefined` 和 `{}` 在这里差一整轮全量重扫,
        // 把前者当后者猜的话,控制面某天漏传这一格会变成"每次刷新都重扫几百份",没人看得出来。
        if (!cwd || sinceMs === null || known === null || known === undefined) return bad('路径越界或形状不对')
        return ok(await usageScan(cwd, sinceMs, known))
      }
      case 'usage.scanCodex':
      case 'usage.scanCursor': {
        // 没有路径入参:扫哪个目录、哪些能报,都由节点自己定。`known` 必须给,理由同上。
        const sinceMs = asNum(r.sinceMs)
        const known = asEnv(r.known)
        if (sinceMs === null || known === null || known === undefined) return bad('形状不对')
        return ok(await (r.op === 'usage.scanCursor' ? usageScanCursor : usageScanCodex)(cwdRoot, sinceMs, known))
      }

      // ── raw fs ────────────────────────────────────────────────────────────
      case 'raw.read': {
        const p = absWithin(cwdRoot, r.path)
        if (!p) return bad('路径越界或形状不对')
        try {
          return ok(readFileSync(p, 'utf8'))
        } catch {
          return ok(null) // 不存在 / 读不动 —— 对调用方是同一件事(本机那侧也是这么写的)
        }
      }
      case 'raw.write': {
        // ⚠️ 只做词法判断,最后一段是软链照样跟出去 —— B3(2026-11-07)只收了 `fs.write` 那条
        //    (fs-core 的 writeLandsIn),这条更宽的原语刻意没收,理由见那段注释末尾。
        const p = absWithin(cwdRoot, r.path)
        const content = asStr(r.content)
        const mode = r.mode === undefined ? undefined : asNum(r.mode)
        if (!p || content === null || (r.mode !== undefined && mode === null)) return bad('路径越界或形状不对')
        try {
          writeFileSync(p, content, mode === null || mode === undefined ? 'utf8' : { encoding: 'utf8', mode })
          return ok({ ok: true })
        } catch {
          return ok({ ok: false })
        }
      }
      case 'raw.unlink': {
        const p = absWithin(cwdRoot, r.path)
        if (!p) return bad('路径越界或形状不对')
        try {
          unlinkSync(p)
          return ok({ ok: true })
        } catch {
          return ok({ ok: false })
        }
      }
      case 'raw.readdir': {
        const p = absWithin(cwdRoot, r.path)
        if (!p) return bad('路径越界或形状不对')
        try {
          return ok(readdirSync(p))
        } catch {
          return ok(null)
        }
      }
      case 'raw.stat': {
        const p = absWithin(cwdRoot, r.path)
        if (!p) return bad('路径越界或形状不对')
        return ok(rawStat(p))
      }
      case 'raw.mkdtemp': {
        const prefix = absWithin(cwdRoot, r.prefix)
        if (!prefix) return bad('路径越界或形状不对')
        try {
          return ok(mkdtempSync(prefix))
        } catch {
          return ok(null)
        }
      }
      // ── ext:沙箱根之外的**只读**访问(见 extReadRoots)────────────────────
      //
      // 三条都走 `extTarget` → `fs-core` 的两段式调用。没有第四条,也没有任何写方法 ——
      // 只读在这儿是**结构性**的,不是靠"记得别加"维持的(同 main/verify-ipc.ts 顶注)。
      case 'ext.list': {
        const t = extTarget(cwdRoot, r.path)
        if (!t) return bad('路径越界或形状不对')
        return ok(listDirIn(t.root, t.rel))
      }
      case 'ext.read': {
        const t = extTarget(cwdRoot, r.path)
        if (!t) return bad('路径越界或形状不对')
        return ok(readFileIn(t.root, t.rel))
      }
      case 'ext.image': {
        const t = extTarget(cwdRoot, r.path)
        if (!t) return bad('路径越界或形状不对')
        return ok(readImageIn(t.root, t.rel))
      }
      // 「你认哪几个根」。**只读、无入参**,所以它不可能是一道闸的入口 —— 它说出来的正是
      // 上面三条已经在用的那组根,控制面拿它回答「这条绝对路径归哪台机器读」(见
      // `main/harness-fs.ts` 这条 op 的注释,以及 `fs-ipc.ts:remoteExtTargetForPath`)。
      case 'ext.roots':
        return ok(extReadRoots(cwdRoot))
      // ── lsp:语言服务(§12)────────────────────────────────────────────────
      //
      // ⚠️ 闸和 `fs.read` 是**同一套,一个不许少**:`rootWithin` + `relInRoot` 在这儿,
      //    第三道 `safeResolve` 在 `node/lsp.ts` 的 `siteFor` 里。
      //    2026-10-21 之前这行写的是"同一**对**……不需要任何新的守卫代码" —— 那句话
      //    漏掉了第三道,于是 `path: '../outside/evil.ts'` 能让节点在沙箱根外真 spawn
      //    一个 server(实测可复现)。`relInRoot` 从来只挡绝对路径,`..` 归 `safeResolve` 管。
      //
      // ⚠️ **控制面报的是 `serverId`,不是 argv。** 命令由节点自己查 catalog 解析
      //    (`lsp.ts` 顶注第 3 条)。开了 argv 这个口,节点就是一个任意命令执行端点,
      //    而鉴权只有一个 Bearer 令牌 —— 这正是 §12.5 否掉「瘦节点」方案的理由。
      //
      // ⚠️ 这四条**不处理"问谁"之外的任何策略**:去重、排序、截断、preview 全在
      //    `lsp/ask.ts` 里,和控制面本机跑的是同一份。这儿写第二份的表现是
      //    「同一个项目在 VM 里结果不一样」,而且不报错。
      case 'lsp.definition':
      case 'lsp.references':
      case 'lsp.hover': {
        const line = asNum(r.line)
        const column = asNum(r.column)
        const text = asStr(r.text)
        if (line === null || column === null || text === null) return bad('形状不对')
        const a = {
          root: r.root,
          path: r.path,
          line,
          column,
          text,
          gates: coerceGates(r.gates),
          extraIds: coerceExtraIds(r.extraIds),
          ...(typeof r.includeDeclaration === 'boolean' ? { includeDeclaration: r.includeDeclaration } : {})
        }
        const d = { rootWithin, relInRoot }
        const res =
          op === 'lsp.definition'
            ? await nodeDefinition(cwdRoot, a, d)
            : op === 'lsp.references'
              ? await nodeReferences(cwdRoot, a, d)
              : await nodeHover(cwdRoot, a, d)
        // null = **只有闸没过**(路径越界 / 形状不对)。**不是空结果** ——
        // 空结果会被读成「这里没有定义」,而真相是"压根没问"(§11 要消灭的正是这种)。
        //
        // ⚠️ 2026-10-22 之前这句话还带着「或者这个后缀在这台机器上没有条目」。那一种
        //    现在**不走这条路**了:`node/lsp.ts` 的 `siteFor` 把它单独回成一条
        //    `no-spec` problem(见那儿的 `SiteResult` 注释)。三件事一句话的代价是
        //    VM 项目里打开 `.f90` 会说「引擎拒绝了这趟请求」,而本机档说的是
        //    「`.f90` 还没有配语言服务」—— 同一个文件两句话,远程那句还是错的。
        if (!res) return bad('路径越界或形状不对')
        return ok(res)
      }
      // 改名那两条。闸和上面三条**一模一样**(rootWithin + relInRoot,第三道在 siteFor 里),
      // 入参多一个 `newName`。
      //
      // ⚠️ `newName` **只验"是个非空字符串"**,不验它是不是合法标识符。合法性是每种语言
      //    各自的事(Rust 的 `r#match`、Scala 的反引号),在节点上写一套"通用规则"会把
      //    合法的改名拒掉,而那条拒绝会以「引擎拒绝了这趟请求」的名义出现 —— 一句让人
      //    去查隧道的假话。真不认的话 server 自己会回 error,那条照原样回到控制面。
      //
      // ⚠️ 空串**在这儿拒**:空串的 `WorkspaceEdit` 是一份"把这个符号的每一处都删掉"
      //    的清单,不是一次改名。
      case 'lsp.prepareRename':
      case 'lsp.rename': {
        const line = asNum(r.line)
        const column = asNum(r.column)
        const text = asStr(r.text)
        if (line === null || column === null || text === null) return bad('形状不对')
        const newName = op === 'lsp.rename' ? asStr(r.newName) : ''
        if (op === 'lsp.rename' && !newName) return bad('形状不对')
        const a = {
          root: r.root,
          path: r.path,
          line,
          column,
          text,
          newName: newName ?? '',
          gates: coerceGates(r.gates),
          extraIds: coerceExtraIds(r.extraIds)
        }
        const d = { rootWithin, relInRoot }
        const res =
          op === 'lsp.prepareRename' ? await nodePrepareRename(cwdRoot, a, d) : await nodeRename(cwdRoot, a, d)
        // 同上面三条:null = **只有闸没过**。`no-spec` 已经由 `siteFor` 单独回成一条 problem。
        if (!res) return bad('路径越界或形状不对')
        return ok(res)
      }
      case 'lsp.symbols': {
        const text = asStr(r.text)
        if (text === null) return bad('形状不对')
        const res = await nodeSymbols(
          cwdRoot,
          { root: r.root, path: r.path, text, gates: coerceGates(r.gates), extraIds: coerceExtraIds(r.extraIds) },
          { rootWithin, relInRoot }
        )
        // 同上:`no-spec` 已经由 `siteFor` 单独回成一条 problem,这儿只剩闸。
        if (!res) return bad('路径越界或形状不对')
        return ok(res)
      }
      // ── 诊断那三条(§17.4)────────────────────────────────────────────────
      //
      // 闸和上面七条**同一套**:`rootWithin` + `relInRoot` 在这儿,第三道 `safeResolve`
      // 在 `node/lsp.ts` 的 `siteFor` 里(`docClose` 那条只走前两道,理由写在它那儿)。
      //
      // ⚠️ `lsp.diagnostics` 是**只读 + 续租约**的一条。它不许顺手把一个 root 种进表里 ——
      //    那张表的全部意义是"有人正在看这些文件",凭一条轮询建条目等于种一个空租约。
      case 'lsp.docSync': {
        const text = asStr(r.text)
        const version = asNum(r.version)
        if (text === null || version === null) return bad('形状不对')
        const res = await nodeLspDocSync(
          cwdRoot,
          {
            root: r.root,
            path: r.path,
            text,
            version,
            gates: coerceGates(r.gates),
            extraIds: coerceExtraIds(r.extraIds)
          },
          { rootWithin, relInRoot }
        )
        if (!res) return bad('路径越界或形状不对')
        return ok(res)
      }
      case 'lsp.docClose': {
        const res = await nodeLspDocClose(cwdRoot, { root: r.root, path: r.path }, { rootWithin, relInRoot })
        if (!res) return bad('路径越界或形状不对')
        return ok(res)
      }
      case 'lsp.diagnostics': {
        const since = asNum(r.since)
        const res = await nodeLspDiagnostics(
          cwdRoot,
          { root: r.root, ...(since === null ? {} : { since }) },
          rootWithin
        )
        if (!res) return bad('路径越界或形状不对')
        return ok(res)
      }
      case 'lsp.status': {
        const res = await nodeLspStatus(cwdRoot, r.root, rootWithin, coerceExtraIds(r.extraIds))
        if (!res) return bad('路径越界或形状不对')
        return ok(res)
      }
      case 'lsp.dispose': {
        // serverId 可以缺席 = 全收(关了项目总开关)。这条**没有路径闸** ——
        // 它不碰任何文件,只是杀自己起的进程。
        await nodeLspDispose(asStr(r.serverId) ?? undefined)
        return ok({ disposed: true })
      }
      // 装一个 server(§4 + §12.3 ①)。`root` 走和上面同一道 `rootWithin` —— 它是为了
      // 读项目层 `.selena/lsp.json`,所以同样得是沙箱根里的路径。
      //
      // ⚠️ **立刻回**,不等 npm 装完:`/rpc` 是一问一答,阻塞 ~21s(慢网络几分钟)的话
      //    一次隧道抖动就会被控制面读成失败,用户再点一次 —— 两个 npm 并发写同一个
      //    node_modules 是随机损坏。进度靠下面那条轮询。
      case 'lsp.install': {
        const res = await nodeLspInstall(cwdRoot, r.root, r.serverId, rootWithin, coerceExtraIds(r.extraIds))
        if (!res) return bad('路径越界或形状不对')
        return ok(res)
      }
      case 'lsp.installStatus': {
        // 没有路径闸:它只按 serverId 查一张进程内的表,不碰文件。
        // null 是**合法回包**(= 这台机器上没有这个任务的记录,多半是节点重启过),
        // 不是失败 —— 读成失败的话,控制面会说"装失败了",而真相是"不知道装没装"。
        return ok(nodeLspInstallStatus(r.serverId))
      }
      // ── 这台节点自己是什么版本 ────────────────────────────────────────────
      // 没有路径闸也没有入参:它不碰文件,而且问的是"你是什么版本"—— 控制面没有任何
      // 东西可以报给它。判断留在控制面(见 node/versions.ts 文件头)。
      case 'node.versions': {
        return ok(await nodeVersions())
      }
      // ── 这台节点能从它自己的 registry 装到什么 ─────────────────────────────
      // 同样没闸没入参。为什么是节点问而不是控制面问:装包走的是**这台机器**的 registry
      // (实测是 npmmirror 镜像),控制面那边问出来的 latest 可能根本装不到。
      // 见 node/npm-latest.ts 文件头。
      case 'node.sdkLatest': {
        return ok(await sdkLatest())
      }
      // ── 把这台节点的 SDK 装到指定版本 ──────────────────────────────────────
      // ⚠️ 没有路径闸,但有一道**比路径闸更要紧**的:`r.version` 是不可信输入,
      //    `isExactVersion` 只放行三段数字。`npm install <包名>@<spec>` 的 spec 可以是
      //    tarball URL / git 仓库,放行任意串 = 让节点下载并执行任意东西。
      //    闸在 `sdkInstall` 里面(它自己回 failed 状态,而不是 `bad(...)`)—— 这样
      //    "被闸拦了"和"npm 装失败了"在界面上是同一条通路上的两句不同的话。
      case 'node.sdkInstall': {
        return ok(sdkInstall(r.version))
      }
      case 'node.sdkInstallStatus': {
        // null 是**合法回包**(这台机器上没有记录),不是失败。同 lsp.installStatus。
        return ok(sdkInstallStatus())
      }
      // ── 外部引擎(Codex)在这台机器上 ──────────────────────────────────────
      // 入参只有引擎名,查不到 = null。装什么包、跑哪条命令都写在节点自己的表里。
      case 'engine.status':
        return ok(await nodeEngineStatus(asStr(r.runtime) ?? ''))
      case 'engine.install':
        return ok(installEngine(asStr(r.runtime) ?? ''))
      case 'engine.usage':
        return ok((await engineAccount(asStr(r.runtime) ?? '')?.usage(AbortSignal.timeout(ENGINE_ASK_MS))) ?? null)
      case 'engine.usageDays':
        return ok((await engineAccount(asStr(r.runtime) ?? '')?.usageDays(AbortSignal.timeout(ENGINE_ASK_MS))) ?? null)
      case 'engine.models': {
        const account = engineAccount(asStr(r.runtime) ?? '')
        return account ? ok(await account.models()) : bad('这台节点上的这个引擎报不出模型')
      }
      // 「记忆」在哪 —— 只回路径,内容走上面那组 ext.*(闸只有一道,不另开)。
      // 闸是 `rootWithin`:入参是**项目目录**,和 sessions.* 那一族同一条判据。
      case 'notes.dir': {
        const cwd = rootWithin(cwdRoot, r.cwd)
        if (!cwd) return bad('路径越界或形状不对')
        return ok(notesState(cwd))
      }
      default:
        // ⚠️ 这句是**跨版本协议**:控制面按「不认识的 op」这个前缀认出"节点比我旧",
        //    从而告诉人「断开重连一次」而不是笼统的「读不到」(见 remote-fs.ts 的
        //    UNKNOWN_OP_PREFIX)。而认这个前缀的意义全在**老**节点身上 —— 它们发的就是
        //    这个串,已经烧进 VM 里那份 bundle 了。所以这里只允许在后面追加,前缀动不了。
        return bad(`不认识的 op:${op}`)
    }
  } catch (e) {
    // 兜底:节点内部抛了。把话说全 —— 控制面那侧会原样落进日志,含糊一句就查不下去了。
    return bad(`节点内部错误:${e instanceof Error ? e.message : String(e)}`)
  }
}
