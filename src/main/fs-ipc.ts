// ─────────────────────────────────────────────────────────────────────────────
// Project file access for the editor drawer — MAIN PROCESS ONLY.  (S5 / §8.2)
// ─────────────────────────────────────────────────────────────────────────────
//
// The renderer's file tree / editor read & write files through here. EVERY path is
// treated as relative to ONE project's dir and confined to it (realpath + prefix), so a
// compromised renderer — or a `../` / symlink — can never escape the project (plan §3.1).
// Reads are size-capped; writes create parent dirs within the project only. A recursive
// watcher (one per window × project) pushes `fs:changed` so the tree/editor refresh, and
// `git:changed` for what happens inside `.git`(见 {@link classifyWatchPath})。
//
// WHICH project is a per-request parameter (`pid`), not the global "current" one: with
// resident editor panes for several projects, a background pane's auto-save flush can
// land after the user switched, and resolving its relative path against whatever is
// current now would write A's content into B's tree. Callers that mutate or hold state
// MUST pass the id; `dirForRequest` fails closed on an unknown one.
//
// ── 文件在哪台机器上(§8.2 / H7)────────────────────────────────────────────────
// 绑在**远程 harness**(colima)上的项目,它的 `dir` 是执行节点里的绝对路径,mac 上根本不存在。
// 所以这一层现在做两件事而不是一件:
//   ① `targetFor(pid)` 先判「本机还是远端」(整个 fs 层**唯一**的分流点);
//   ② 干活的逻辑住在 `fs-core.ts`(零 electron)—— 本机直接调,远端由 VM 里的节点 import
//      **同一个文件**后调,经 `harness/remote-fs.ts` 走隧道往返。一份代码两处跑,不会漂。
//
// ⚠️ 远程那支**不在控制面 realpath**:软链要在文件真正所在的那台机器上解析。控制面对远端路径
//    做任何本机语义的解析都是错的。

import { appendFileSync, realpathSync, watch, type FSWatcher } from 'fs'
import { homedir } from 'os'
import { isAbsolute, sep } from 'path'
import { ipcMain, shell, type WebContents } from 'electron'
import { dirForRequest, harnessForRequest, idForRequest, remoteTargetForPath } from './projects'
// gitdir 的解析与 git-state 共用同一处 —— 「同一件事两处各算一遍」正是这一层反复在躲的。
import { repoLayout } from './git-state'
import {
  type FileIndexStatus,
  type FsCopyResult,
  type FsEntry,
  type FsImage,
  type FsOpResult,
  type FsReadResult,
  type FsWriteResult,
  type SearchFlags,
  type SearchResult
} from '../shared/fs'
import { fileKind, needsPreviewTicket } from '../shared/file-kind'
import type { RewriteIo } from './path-rewrite'
import { isRemoteHarness, listHarnessRecords } from './harness-store'
import { machineKeyOf } from './machine-key'
import { allowPreviewRoot, allowRootForPreview, previewUrlFor } from './html-preview'
// 「拿到一个根之后怎么办」整份住在 fs-core(零 electron)—— 远程项目由 VM 内的节点 import
// **同一个文件**来干同一件事,两侧不会漂(见 fs-core 顶注)。
import {
  COPY_FAIL,
  FS_FAIL,
  WRITE_FAIL,
  classifyGitDirPath,
  classifyWatchPath,
  copyEntryIn,
  createEntryIn,
  findDirsIn,
  findFilesIn,
  invalidateFileIndex,
  listDirIn,
  // 本机那一支要**在这个文件里调**它(下面 readAbsoluteFileAnywhere),所以除了第 72 行那句
  // 转出去的 `export {...} from`,这儿还得真的 import 进作用域 —— 前者只搭桥、不进作用域。
  readAbsoluteFile,
  readFileIn,
  readImageIn,
  renameEntryIn,
  resolveExternalFile,
  safeResolve,
  searchInAsync,
  warmFileIndex,
  warmFileIndexStatus,
  writeFileIn
} from './fs-core'
import { remoteFs, remoteFsPoll, remoteFsUnwatch, remoteFsWatch } from './harness/remote-fs'
import { CH } from '../shared/api/channels'
import { fetchRemoteImage } from './remote-image'

export { readAbsoluteFile, safeResolve } from './fs-core'
// 这两条判据搬去了 fs-core(节点侧要用同一份),但**导出名留在这儿** —— 它们是被单测直接钉住的
// 那两条,而"住在哪个文件"不该让测试跟着改。
export { classifyGitDirPath, classifyWatchPath } from './fs-core'

/**
 * 一条请求指向的项目 —— 以及它的文件**在哪台机器上**(§8.2 / H7)。
 *
 * ★ 这是整个 fs 层唯一决定「本机还是远端」的地方。远程 harness 上的项目,`dir` 是执行节点里的
 *   绝对路径,**mac 上不存在** —— 原来这里无脑 `realpathSync(dir)`,一抛就返回 null,于是 12 个
 *   handler 齐刷刷回空数组/null:文件树是空的、点文件说「这个路径在本项目里不存在」。文件明明
 *   好端端躺在 VM 里,人却先被支去 VM 里 `ls` 确认自己没疯 —— 误导比缺功能贵得多,所以这一层
 *   现在**先问这个项目绑在哪台 harness 上**,再决定走哪条路。
 *
 * ⚠️ 远程那支**不 realpath**:软链解析必须发生在文件真正所在的那台机器上,由节点自己做
 *   (`fs-core.safeResolve` 在 VM 里跑)。控制面对远端路径做任何本机语义的解析都是错的。
 */
type FsTarget = { remote: false; root: string } | { remote: true; harnessId: string; root: string }

function targetFor(pid?: unknown): FsTarget | null {
  const dir = dirForRequest(pid)
  if (!dir) return null
  const harnessId = harnessForRequest(pid)
  if (isRemoteHarness(harnessId)) return { remote: true, harnessId, root: dir }
  try {
    return { remote: false, root: realpathSync(dir) }
  } catch {
    return null
  }
}

/** The realpath'd root of the project a request names, or null (unknown / vanished /
 *  **在别的机器上**). 只给还需要本机绝对路径的那几处(reveal / open-in-app / preview / watch)。 */
function rootFor(pid?: unknown): string | null {
  const t = targetFor(pid)
  return t && !t.remote ? t.root : null
}

/**
 * 这次请求的项目在**别的机器上**吗?在的话回 `{harnessId, root}`,本机 / 未知一律 null。
 *
 * ★ 为什么开这个出口:`files-ipc`(拖进输入框的那批文件)也要问同一个问题,而它原来压根没问 ——
 *   于是远程项目里拖一个文件进输入框,得到的是一句「无法读取这个文件」(`statSync` 在 mac 上抛),
 *   而文件好端端躺在 VM 里。它必须用**这一份**判据:文件头那句「`targetFor` 是 fs 层唯一的分流点」
 *   说的就是不许各处再各判一遍 —— 判据抄第二份的失效是**静默**的(改了一处不改另一处)。
 *
 * ⚠️ 判据是**项目**,不是路径前缀。两者不等价:远程项目里那些**项目根之外**的绝对路径
 *    (agent 在对话里提到的 `/etc/hosts`)按前缀判不出归属,却同样属于 VM 的坐标系。
 *    `remoteTargetForPath` 那把判据是给"手上只有一条路径"的调用方用的兜底,不是这里的首选。
 */
export function remoteProjectTarget(pid?: unknown): { harnessId: string; root: string } | null {
  const t = targetFor(pid)
  return t?.remote ? { harnessId: t.harnessId, root: t.root } : null
}

/**
 * 远程项目上的一条路径 → 节点认得的**项目内相对路径**;认不了回 null。
 *
 * **项目之内**的绝对路径要认:agent 在 VM 里报的路径全是绝对的(`/home/x/…/proj/a.ts`),
 * 一律拒掉的话,「点开 AI 刚改的那个文件」在远程项目上就是坏的。
 *
 * ⚠️ 返回 null 的意思是「这条不在项目里」,**不是**「读不了」。项目之外的那些(VM 里的
 *    `~/.claude/projects/<slug>/memory/xxx.md`)由调用方改走节点的只读 `ext.*` ——
 *    见 {@link readFile} 绝对路径那一支。那组 op 的面由**节点自己**声明
 *    (`harness/node/rpc.ts:extReadRoots`),不是这里放宽出来的,`relInRoot` 一个字没动。
 *
 * ⚠️ 分隔符写死 `/`:远端是 Linux。用 `path.sep` 会在将来某个 Windows 控制面上悄悄错掉 ——
 *    这条路径的语义属于**那台机器**,不属于跑这行代码的这台。
 *
 * ★ 导出给 `files-ipc`(拖进输入框那条路)用 —— 它要把同一条 VM 绝对路径减成同一条相对路径。
 *   **不许在那边抄一份**:一份判定写两遍,改了一处不改另一处的失效是静默的。
 */
export function relForRemote(root: string, rel: string): string | null {
  if (!isAbsolute(rel)) return rel
  if (rel === root) return '.'
  return rel.startsWith(root + '/') ? rel.slice(root.length + 1) : null
}

/**
 * 一条请求路径 → 交给操作系统的绝对路径,越界/不存在给 null。
 *
 * 「在访达中显示」和「用系统默认应用打开」共用这一道:两者都把路径递给系统去动,闸门不能
 * 比读文件那条松。绝对路径走 resolveExternalFile(只认真实存在的文件,软链跟到底),相对
 * 路径按项目根解析;`.` 是"项目根目录本身"的既定写法(listDir 也是这么用的),移出项目的
 * 那个确认框就靠它 reveal 整个项目文件夹。
 *
 * ⚠️ 远程项目一律 null:访达和「用默认应用打开」都是**这台 mac 上**的动作,而那个路径在
 *    这台机器上不存在。渲染层按 caps 把这两项菜单藏掉(harness-caps.ts),这里是第二道。
 */
function absForShell(path: string, pid: unknown): string | null {
  if (isAbsolute(path)) return resolveExternalFile(path)
  const root = rootFor(pid)
  if (!root) return null
  return path === '.' ? root : safeResolve(path, true, root)
}

// ── 12 个 handler 的实现:一律「先问在哪台机器,再决定调哪一份」────────────────────
//
// 每一条都长成同一个样子,这是刻意的:
//   const t = targetFor(pid)
//   if (!t) return <失败值>
//   if (t.remote) return (await remoteFs(...)) ?? <失败值>
//   return <fs-core 的本机调用>
// `?? 失败值` 那一步是纪律:remoteFs 回 null 的意思是「读不到」,而**不是**「那儿是空的」。
// 两者在屏幕上长得一样,但只有前者值得去看隧道 —— 所以差别写在日志里(remote-fs 那侧打),
// 界面上按同一个"读不到"处理。

async function listDir(rel: string, pid?: unknown): Promise<FsEntry[]> {
  const t = targetFor(pid)
  if (!t) return []
  if (t.remote) {
    const path = relForRemote(t.root, rel || '.')
    if (path === null) return []
    return (await remoteFs(t.harnessId, { op: 'fs.list', root: t.root, path })) ?? []
  }
  return listDirIn(t.root, rel || '.')
}

/**
 * 绝对路径 = 项目外那道口子。本机 root 传 `''` 让 fs-core 走 resolveExternalFile;
 * 远端分两段 —— 项目**之内**的减成相对路径走 `fs.read`,项目**之外**的走节点的只读
 * `ext.read`(它认的根由节点自己声明,见 `harness/node/rpc.ts:extReadRoots`)。
 *
 * ★ 这第二段是「另一个会话在 VM 里写了个文件,我却打不开」的修复:那个文件躺在
 *   `~/.claude/projects/<slug>/memory/` 下,而沙箱根是 `$HOME/selena-node/work` ——
 *   `relForRemote` 当然减不出相对路径,于是整条路原来就在这儿断成一句
 *   「这个路径在本项目里不存在」,而文件好端端在那儿。
 */
async function readFile(rel: string, pid?: unknown): Promise<FsReadResult | null> {
  if (isAbsolute(rel)) {
    const t = targetFor(pid)
    if (t?.remote) {
      const path = relForRemote(t.root, rel)
      if (path === null) return await remoteFs(t.harnessId, { op: 'ext.read', path: rel })
      return await remoteFs(t.harnessId, { op: 'fs.read', root: t.root, path })
    }
    return readFileIn('', rel)
  }
  const t = targetFor(pid)
  if (!t) return null
  if (t.remote) return await remoteFs(t.harnessId, { op: 'fs.read', root: t.root, path: rel })
  return readFileIn(t.root, rel)
}

/**
 * 一条**绝对路径**的读取,手上没有 projectId —— 手机端「点开会话里那个文件」走的就是这条。
 *
 * ★ 为什么不能复用上面 `readFile` 的绝对路径那一支:那一支靠 `pid` 找项目(于是能问出引擎),
 *   而手机那条 op 的入参**只有一个 path**,而且这是刻意的 —— 授权集合是「事件流里出现过的那些
 *   绝对路径」,压根不读"当前项目"(理由见 `session-files.ts` 顶注,那是 `REMOTE_OPS` 三条门槛
 *   里的第①条)。为了拿引擎去给它加一个 projectId 入参,等于把那三条门槛拆了。
 *
 * ★ 所以判据换成**路径前缀**(`remoteTargetForPath`)—— 和 `git-run.ts` / `session-repo.ts` /
 *   `terminal.ts` 手上只有一个 cwd 时用的是同一条判据、同一份实现。它成立的前提写在
 *   `projects.ts:remoteHarnessForPath` 上:远程项目的 `dir` 是 VM 内的路径,mac 上不存在。
 *
 * 这**不违反**文件头那句「`targetFor` 是唯一的分流点」的用意:那句说的是那 12 个拿 pid 的
 * handler 不许各自判一遍。这里是 pid 拿不到时的另一把判据,只有这一处,而且和上面那批共用
 * `relForRemote` 做减法。
 *
 * 为什么要回 `engine` / `outside` 而不只回内容:三种失败在屏幕上必须是三句不同的话 ——
 *   · 本机读不到 ⇒ 文件多半被删了/改名了;
 *   · 远端读不到 ⇒ **文件很可能好端端躺在 VM 里**,该去看隧道,而不是去找那个文件(原来这里
 *     一律说前者那句,人被支去 VM 里 `ls` 确认自己没疯 —— 这正是 §8.2 记的那种"误导比缺功能贵");
 *   · 远端但在项目根之外 ⇒ 节点的沙箱根就是这么定的,不是坏了(见 `relForRemote` 顶注)。
 */
export async function readAbsoluteFileAnywhere(abs: string): Promise<{
  file: FsReadResult | null
  /** 这条路径归哪台**远程**引擎。本机项目、以及项目之外的路径都是 null。 */
  engine: string | null
  /** 归远程引擎,但落在那个项目根之外 ⇒ 节点不会读它。 */
  outside: boolean
}> {
  if (typeof abs !== 'string' || !isAbsolute(abs)) return { file: null, engine: null, outside: false }
  const t = remoteTargetForPath(abs)
  // 本机(含"不属于任何远程项目"的绝对路径 —— `~/.claude/plans/xxx` 那个刻意留的口子)。
  // 补 `mtime: 0` 是因为 `readAbsoluteFile` 不 stat 出它(它服务的调用方没有保存那一步),
  // 而 0 在 `FsReadResult` 上的既定语义就是"不知道,别拿它做冲突检查"。
  if (!t) {
    const got = readAbsoluteFile(abs)
    if (got) return { file: { ...got, mtime: 0 }, engine: null, outside: false }
    // 本机没有这条路径 ⇒ 它可能是某台节点上**项目根之外**的文件(另一个会话写的记忆、
    // 后台任务的 `tasks/*.output`)。判据交给节点自己(见 {@link remoteExtTargetForPath})。
    //
    // ⚠️ 顺序是**先本机、读不到才问远程**。不是为了省那一两条 RPC(虽然也省了):本机项目
    //    天天打开项目外的计划/记忆,把那条常见路径挂到隧道上去,等于让一个本来不依赖网络的
    //    操作开始看网络脸色。反过来也不会错判 —— 能被远程 ext 根认走的那些路径
    //    (`/home/<节点用户>/…`)在这台 mac 上根本不存在。
    const engine = await remoteExtTargetForPath(abs)
    if (!engine) return { file: null, engine: null, outside: false }
    return { file: await remoteFs(engine, { op: 'ext.read', path: abs }), engine, outside: false }
  }
  const path = relForRemote(t.root, abs)
  // ⚠️ 2026-10-13 查明:这一支**到不了**。`remoteTargetForPath` 只会回一个 root 是 `abs`
  //    前缀的目标(projects.ts:991 那句 `abs !== p.dir && !abs.startsWith(p.dir + '/')` 直接
  //    continue),而 `relForRemote` 恰好认的就是这种。留着是因为它是条忠实的兜底,删掉等于
  //    让这个函数的类型承诺依赖另一个文件里的一行 continue。
  if (path === null) return { file: null, engine: t.harnessId, outside: true }
  return { file: await remoteFs(t.harnessId, { op: 'fs.read', root: t.root, path }), engine: t.harnessId, outside: false }
}

/**
 * 这条绝对路径落在**哪台远程引擎自己声明的只读根**里 ⇒ `{harnessId, roots}`,一台都不沾回 null。
 *
 * ★ 2026-10-22 补的那条缺口(上面 `remoteTargetForPath` 那一句的下半截):节点上**项目根之外**
 *   的路径 —— `~/.claude/projects/<slug>/memory/*.md`、`<tmpdir>/claude-<uid>/<slug>/<会话 id>/
 *   tasks/*.output —— 不是任何项目根的前缀,于是 `remoteTargetForPath` 回 null,整条路当本机读,
 *   在这台 mac 上 realpath 一抛,手机上得到「多半是刚才被删掉或改名了」。而那是句假话。
 *
 * ★ 判据**不是我们猜的**:直接问节点 `ext.roots`,它报的就是 `ext.read` 当场在用的那组根
 *   (`harness/node/rpc.ts:extReadRoots`)。所以这里永远不会出现「判给了它、它又不肯读」。
 *
 * ⚠️ 两台机器都认这条路径时**不猜**,回 null —— 同 `projects.ts:remoteTargetForPath` 那条
 *   B9 纪律。VM 的 home 路径天生长得一样(`/home/vmuser/.claude/…`),这不是理论风险;而猜错
 *   的表现是「手机上打开的是另一台机器上的同名文件」,内容像模像样,没人看得出来。
 *
 * ⚠️ 不缓存。一次点击多问一两条 RPC(几十毫秒),换的是"引擎换了机器/换了用户之后这张表
 *   还对"——缓存失效判据(instanceId?重连?)比这点开销贵得多,而且失效错了是静默的。
 *
 * ⚠️ 老节点不认 `ext.roots`,`remoteFs` 回 null ⇒ 当作这台不认这条路径 ⇒ 退回今天的行为。
 *   这正是想要的降级:节点没升级,手机端就还是打不开,但不会报一句新的错。
 */
async function remoteExtTargetForPath(abs: string): Promise<string | null> {
  // 按**机器**问,不按记录:同一台 VM 上可以有几条记录(一个引擎一条),它们是同一块盘,各问一遍会把
  // 同一台数成两台、于是「不猜」,那台上的文件就全打不开了。
  const remotes = new Map<string | null, string>()
  for (const h of listHarnessRecords()) {
    if (!isRemoteHarness(h.id)) continue
    const machine = machineKeyOf(h.id)
    if (!remotes.has(machine)) remotes.set(machine, h.id)
  }
  const hits: string[] = []
  for (const id of remotes.values()) {
    const roots = await remoteFs(id, { op: 'ext.roots' })
    if (roots?.some((r) => abs === r || abs.startsWith(r.endsWith('/') ? r : r + '/'))) hits.push(id)
  }
  return hits.length === 1 ? (hits[0] ?? null) : null
}

async function writeFile(rel: string, content: string, expectMtime: number, pid?: unknown): Promise<FsWriteResult> {
  const t = targetFor(pid)
  if (isAbsolute(rel) && !t?.remote) return writeFileIn('', rel, content, expectMtime)
  if (!t) return WRITE_FAIL // unknown/removed project — never guess a root for a WRITE
  if (t.remote) {
    const path = relForRemote(t.root, rel)
    if (path === null) return WRITE_FAIL
    return (await remoteFs(t.harnessId, { op: 'fs.write', root: t.root, path, content, expectMtime })) ?? WRITE_FAIL
  }
  return writeFileIn(t.root, rel, content, expectMtime)
}

async function createEntry(rel: string, isDir: boolean, pid?: unknown): Promise<FsOpResult> {
  const t = targetFor(pid)
  if (!t) return FS_FAIL
  if (t.remote) {
    const path = relForRemote(t.root, rel)
    if (path === null) return FS_FAIL
    return (await remoteFs(t.harnessId, { op: 'fs.create', root: t.root, path, isDir })) ?? FS_FAIL
  }
  return createEntryIn(t.root, rel, isDir)
}

async function renameEntry(from: string, to: string, pid?: unknown): Promise<FsOpResult> {
  const t = targetFor(pid)
  if (!t) return FS_FAIL
  if (t.remote) {
    const a = relForRemote(t.root, from)
    const b = relForRemote(t.root, to)
    if (a === null || b === null) return FS_FAIL
    return (await remoteFs(t.harnessId, { op: 'fs.rename', root: t.root, from: a, to: b })) ?? FS_FAIL
  }
  return renameEntryIn(t.root, from, to)
}

async function copyEntry(from: string, toDir: string, pid?: unknown): Promise<FsCopyResult> {
  const t = targetFor(pid)
  if (!t) return COPY_FAIL
  if (t.remote) {
    const a = relForRemote(t.root, from)
    const b = relForRemote(t.root, toDir)
    if (a === null || b === null) return COPY_FAIL
    return (await remoteFs(t.harnessId, { op: 'fs.copy', root: t.root, from: a, toDir: b })) ?? COPY_FAIL
  }
  return copyEntryIn(t.root, from, toDir)
}

/**
 * Delete = move to the OS trash (recoverable) — NEVER a hard rm.
 *
 * 远端没有「系统回收站」这回事(`shell.trashItem` 是 electron 的,而节点是纯 Node;Linux 上
 * 也没有一个能指望的等价物)。所以远端那支移进 `<项目根>/.selena-trash/<时间戳-随机>/`,
 * 仍然**可恢复**、仍然在沙箱内 —— 见 fs-core 的 `trashIntoDir`。硬 rm 一次都不许出现。
 */
async function trashEntry(rel: string, pid?: unknown): Promise<FsOpResult> {
  const t = targetFor(pid)
  if (!t) return FS_FAIL
  if (t.remote) {
    const path = relForRemote(t.root, rel)
    if (path === null) return FS_FAIL
    return (await remoteFs(t.harnessId, { op: 'fs.trash', root: t.root, path })) ?? FS_FAIL
  }
  const abs = safeResolve(rel, true, t.root)
  if (!abs || abs === t.root) return FS_FAIL // never trash the project root itself
  try {
    await shell.trashItem(abs)
    invalidateFileIndex(t.root)
    return { ok: true, error: '' }
  } catch {
    return { ok: false, error: '移到回收站失败' }
  }
}

async function searchProject(rawQuery: string, flags: SearchFlags, pid?: unknown): Promise<SearchResult> {
  const t = targetFor(pid)
  if (!t) return { hits: [], truncated: false }
  // ⚠️ 远端**整个搜索在 VM 里跑**,回来的是成品 `SearchResult`。不能经隧道逐个 readdir ——
  //    一个中等仓库就是几千次往返,那不是"慢",是不可用。
  if (t.remote)
    return (
      (await remoteFs(t.harnessId, { op: 'fs.search', root: t.root, query: rawQuery, flags })) ?? {
        hits: [],
        truncated: false,
        error: '搜索没能送到执行节点'
      }
    )
  // 本机这支走异步版:途中让出事件循环,4000 个文件的搜索不再一口气占住主进程(见 fs-core)。
  return searchInAsync(t.root, rawQuery, flags)
}

/**
 * B5b(路径引用扫描/改写)要的那三件事,按「这个项目的文件在哪台机器上」接好 —— 项目不认识就
 * 给 null。
 *
 * ★ 为什么住在这个文件里:文件头那句「`targetFor` 是整个 fs 层**唯一**决定本机还是远端的地方」
 *   是条硬纪律。B5b 自己再判一次 `isRemoteHarness` 就是第二个判断点,而两个判断点迟早会分叉
 *   (B5a 之后的绑定切换就发生在这两句之间)。所以扫描逻辑住在 `path-rewrite.ts`(零 fs)、
 *   "去哪台机器"这一位由这里给。
 *
 * ⚠️ 调用时机是**搬完之后**:那时项目的 `dir` 和 harness 绑定都已经是新的了(`projects.ts` 的
 *    顺序是"先落绑定、再搬文件"),所以这里拿到的正是要改写的那一份文件所在的地方。
 */
export function rewriteIoFor(pid: unknown): RewriteIo | null {
  const t = targetFor(pid)
  if (!t) return null
  if (!t.remote) {
    return {
      search: (query, flags) => searchInAsync(t.root, query, flags),
      read: async (rel) => readFileIn(t.root, rel),
      write: async (rel, content, expectMtime) => writeFileIn(t.root, rel, content, expectMtime)
    }
  }
  return {
    search: async (query, flags) =>
      (await remoteFs(t.harnessId, { op: 'fs.search', root: t.root, query, flags })) ?? {
        hits: [],
        truncated: false,
        error: '搜索没能送到执行节点'
      },
    read: async (rel) => await remoteFs(t.harnessId, { op: 'fs.read', root: t.root, path: rel }),
    write: async (rel, content, expectMtime) =>
      (await remoteFs(t.harnessId, { op: 'fs.write', root: t.root, path: rel, content, expectMtime })) ?? WRITE_FAIL
  }
}

async function readImage(rel: string, pid?: unknown): Promise<FsImage | null> {
  const t = targetFor(pid)
  if (isAbsolute(rel) && !t?.remote) return readImageIn('', rel)
  if (!t) return null
  if (t.remote) {
    const path = relForRemote(t.root, rel)
    // 项目之外 ⇒ 节点的只读 ext 通道(同 {@link readFile})。一张躺在 `~/.claude/…` 下的
    // 截图,和一份躺在那儿的 md,没有道理一个打得开一个打不开。
    if (path === null) return await remoteFs(t.harnessId, { op: 'ext.image', path: rel })
    return await remoteFs(t.harnessId, { op: 'fs.image', root: t.root, path })
  }
  return readImageIn(t.root, rel)
}

/** `@` 的文件夹源。和 findFiles 逐行同构 —— 两条路(本机 / 远程)都要有,否则远程引擎上
 *  「@ 文件」有候选而「@ 文件夹」永远是空的,而那种不对称在界面上读不出来。 */
async function findDirs(rawQuery: string, pid?: unknown, rawLimit?: unknown): Promise<string[]> {
  const t = targetFor(pid)
  if (!t) return []
  if (t.remote) {
    const limit = typeof rawLimit === 'number' && rawLimit > 0 ? rawLimit : 0
    return (await remoteFs(t.harnessId, { op: 'fs.findDirs', root: t.root, query: rawQuery, limit })) ?? []
  }
  // 先异步把索引备好(缓存新鲜就是空转),下面的同步打分命中的就是它 —— 走树不占住主进程。
  await warmFileIndex(t.root)
  return findDirsIn(t.root, rawQuery, rawLimit)
}

async function findFiles(rawQuery: string, pid?: unknown, rawLimit?: unknown): Promise<string[]> {
  const t = targetFor(pid)
  if (!t) return []
  if (t.remote) {
    // limit 的钳位规则住在 fs-core 的 findFilesIn(两侧同一份)。0 = 用它的默认。
    const limit = typeof rawLimit === 'number' && rawLimit > 0 ? rawLimit : 0
    return (await remoteFs(t.harnessId, { op: 'fs.findFiles', root: t.root, query: rawQuery, limit })) ?? []
  }
  await warmFileIndex(t.root) // 同 findDirs
  return findFilesIn(t.root, rawQuery, rawLimit)
}

/** ⌘P 用:一次拿走全量索引,之后每次按键在渲染进程本地打分(零 IPC、零防抖)。
 *  上限就是索引本身的 FIND_MAX_FILES —— 5 万条路径 ≈ 3–5MB(实测 Orbit 那种深路径),
 *  structured clone 过 IPC 几十毫秒,只在打开面板时发生一次。 */
async function listAllFiles(pid?: unknown): Promise<string[]> {
  const t = targetFor(pid)
  if (!t) return []
  if (t.remote) return (await remoteFs(t.harnessId, { op: 'fs.listAll', root: t.root })) ?? []
  return warmFileIndex(t.root)
}

/** 那份索引满没满(⌘P 标题上的提示)。null = 说不清:没有项目 / 节点比控制面旧、不认这条 op。 */
async function indexStatus(pid?: unknown): Promise<FileIndexStatus | null> {
  const t = targetFor(pid)
  if (!t) return null
  if (t.remote) return remoteFs(t.harnessId, { op: 'fs.indexStatus', root: t.root })
  return warmFileIndexStatus(t.root)
}

/**
 * 编辑器的「预览」:把一个路径换成 iframe / `<video>` / `<audio>` 能读的 `selena-preview://`
 * URL,null = 不给预览(这个后缀没有预览这回事 / 越界 / 不存在)。
 *
 * 放在 fs-ipc 而不是 html-preview.ts,是为了让它走**同一道**闸门 —— rootFor +
 * safeResolve(项目内)/ resolveExternalFile(会话里点开的项目外文件),和 fs:read 一字不差。
 * 授权登记(allowRootForPreview)只在这道闸门放行之后发生,所以协议那头的 allowedRoots
 * 里永远不会出现渲染层读不到的目录。
 *
 * 准不准发票由 `needsPreviewTicket` 说 —— **和手机那条 `preview.grant` 是同一张表**
 * (phone-ops.ts)。原来这里写死 `isHtmlPath`,于是电脑上点开一个 .pdf 是走 fs:read 拿回
 * 一屏乱码("二进制文件,已只读"),而同一份 pdf 在手机上早就画得出来 —— 那种不一致就是
 * 两处各写一条判据的必然结果。
 *
 * ── 远程项目(2026-08-27,§3.5(B))────────────────────────────────────────────
 * 这里原来写着「远程一律 null」,理由是 handler 只会 `readFileSync` 本机盘,而"代码不落宿主
 * 盘"是把项目搬进 VM 的全部理由。**那条理由一个字都没变,变的是 handler**:它现在认得远程根,
 * 走隧道上的 `GET /file` 把字节**以流的形式**接给 iframe,不在 mac 上留副本(见 html-preview.ts
 * 顶注的「远程项目」一段)。所以这里改成:本机走本机那道闸,远程走远程那道。
 *
 * ⚠️ 远程这一支**不 realpath、不 stat**(同 `targetFor` 的 ⚠️):那条路径属于 VM,任何本机
 *    语义的解析都是错的。它只做一件 mac 上做得准的事 —— 把绝对路径减成项目内相对路径
 *    (`relForRemote`,和 fs:read / files:read 同一把)。真闸在节点侧 `file-route.ts`。
 * ⚠️ 远程项目**没有**「项目外的绝对路径」这个口子:节点的沙箱根是它唯一的硬不变式
 *    (`harness/node/rpc.ts` 顶注)。所以远程分支里 `relForRemote` 认不下来的一律 null。
 */
function previewUrl(rel: unknown, pid?: unknown): string | null {
  if (typeof rel !== 'string' || !needsPreviewTicket(fileKind(rel))) return null
  const remote = remoteProjectTarget(pid)
  if (remote) {
    const inner = relForRemote(remote.root, rel)
    if (inner === null || inner === '.') return null
    // 登记的是**项目根 + 这台引擎**,子资源(`./assets/x.css`)才解析得回同一台机器。
    allowPreviewRoot(remote.root, remote.harnessId)
    return previewUrlFor(remote.root + '/' + inner)
  }
  const external = isAbsolute(rel)
  const root = external ? '' : rootFor(pid)
  if (root === null) return null
  const abs = external ? resolveExternalFile(rel) : safeResolve(rel, true, root)
  if (!abs) return null
  allowRootForPreview(abs, external ? null : root)
  return previewUrlFor(abs)
}

// ── 改动通知 ─────────────────────────────────────────────────────────────────
//
// One recursive watcher per window × PROJECT (resident editor panes each watch their
// own project), debounced, keyed `${senderId}:${projectId}`. Keying by sender alone
// meant a second pane's `fs:watch` silently closed its sibling's watcher.
//
// 远程项目走**另一条**:节点侧起 watcher 并只维护两个单调计数器,控制面每 ~1.2s 问一次
// 「变没变」。理由见 `harness/node/rpc.ts` —— 把几万条 fs 事件推过隧道是把它打满,而控制面
// 对这几万条的反应只有一个:重读一次树。
const watchers = new Map<
  string,
  {
    w: FSWatcher
    /**
     * 盯 gitdir 的**第二个** watcher(见 startGitDirWatch)。
     *
     * ⚠️ 它和上面那个是**同生共死**的:都挂在 `${senderId}:${projectId}` 这一个 entry 上,
     * stopWatch 一起关。分开存两张表的话,`fs-ipc.ts:432` 那条教训(按 sender 单键会静默
     * 关掉兄弟面板的 watcher)会以另一种形式重演。
     */
    gw: FSWatcher | null
    /**
     * 盯 gitdir **顶层**的第三个 watcher —— **非递归**,而且这一点是它存在的全部理由。
     *
     * ⚠️ **Linux 上 `fs.watch(dir, {recursive:true})` 看不见"被 rename 覆盖"的文件改动。**
     * inotify 的 watch 绑在 **inode** 上;git 写 `.git/index` 的方式是"写 index.lock 再
     * rename 覆盖",每写一次 inode 就换一个,于是 libuv 给老 inode 建的那个 watch 当场失效,
     * 而它**不会**为新 inode 重建 —— 表现是:第一次 `git add` 收得到,**从第二次起永远收不到**。
     * 2026-09-21 实测(20 轮 `git add` 只有第 0 轮报了 `.git/index`,其余 19 轮一个事件都没有)。
     * macOS 的 FSEvents 按**路径**投递,不受影响 —— 这就是这条一直只在 Linux 上犯的原因。
     *
     * 目录的 inode 不会因为里面的文件被 rename 而改变,所以**非递归**地盯住 gitdir 这一层,
     * rename 覆盖会稳定地报成 `rename <name>`。已验证连续 5 次 rename 覆盖全部收到。
     *
     * 💭 为什么不干脆把主 watcher 也改成非递归:那需要自己递归建表、自己处理新建/删除目录,
     * 等于重写 libuv 已经做的事。只有 `.git` 这一层有"同一个文件名被反复 rename 覆盖"的写法,
     * 所以只给它补一个。工作区那边 `commit` / `checkout` 有 `.git/logs/*`(**append 写**,
     * inode 不变)兜底,实测一直收得到 —— 缺口精确地只有"只写 index 不写 reflog"那类操作
     * (`git add` / `git reset`)。
     */
    iw: FSWatcher | null
    timer: ReturnType<typeof setTimeout> | null
    /** ⚠️ 三个 watcher **共用这一个** —— 各自一个防抖 = 一次 rebase 出三倍刷新。 */
    gitTimer: ReturnType<typeof setTimeout> | null
  }
>()

/** 远程项目的轮询表。键和 `watchers` 同一套(`${senderId}:${projectId}`),两张表**互斥**:
 *  一个项目要么在本机被 watch,要么在远端被 poll。stopWatch 一起清。 */
const remoteWatchers = new Map<
  string,
  { harnessId: string; root: string; fs: number; git: number; timer: ReturnType<typeof setInterval> | null }
>()

/**
 * 远程轮询的间隔。
 *
 * 1.2s 是这么来的:本机 watcher 的防抖是 150ms(fs)/300ms(git),而人对"AI 写完文件到树上
 * 出现"的容忍度大约在一秒上下。再快没有意义 —— 每一拍都是一次隧道往返,而计数器不变时那一趟
 * 完全白跑;再慢就开始像"卡了"。
 */
const REMOTE_POLL_MS = 1200

/** `.git` 里的动静单独防抖。比文件那 150ms 长一点:一次 commit 会连着写 index → objects →
 *  logs → refs,300ms 足够把它们并成一跳,而"提交完面板要多久才自己变"人是感觉不到 300ms 的。 */
const GIT_DEBOUNCE_MS = 300
// Cheap guard against unbounded recursive FSEvents watchers if a renderer ever loops:
// resident panes are capped at RESIDENT_EDITOR_CAP (4) + 日常.
// ⚠️ 数的是 **entry 数(= 项目数)**,不是 FSWatcher 数 —— 一个项目现在可能占两个(工作区 +
// gitdir)。按 watcher 数算的话,四个 worktree 项目就会撞上限,而那是完全正常的用法。
const WATCH_MAX_PER_SENDER = 8

function watchKey(senderId: number, projectId: string): string {
  return `${senderId}:${projectId}`
}

/**
 * 临时诊断:把 watch/unwatch 的每一跳按时间顺序落到一个文件里。
 *
 * 只有设了 `SELENA_FS_WATCH_TRACE=<文件路径>` 才写,平时零开销(一次 env 读 + 短路)。
 * 为什么不用 console.log:主进程的 stdout 在 playwright 的 `electron.launch` 下不会被
 * 探针转发(`e2e/harness.mjs:291` 只挂了渲染层的 `page.on('console')`),事后拿不回来。
 *
 * 查的是 设计文档:渲染层两个计数器都是 0 ⇒ watcher 不在。
 * 要分清三种"不在":压根没调 startWatch、调了但早退(三个静默 return)、建立了又被谁关掉。
 */
const WATCH_TRACE = process.env.SELENA_FS_WATCH_TRACE || ''
function trace(what: string, detail: Record<string, unknown>): void {
  if (!WATCH_TRACE) return
  try {
    appendFileSync(WATCH_TRACE, `${JSON.stringify({ t: Date.now(), what, ...detail })}\n`)
  } catch {
    /* 诊断写不进去不该影响被诊断的东西 */
  }
}

function stopWatch(key: string): void {
  trace('stopWatch', { key, hadLocal: watchers.has(key), hadRemote: remoteWatchers.has(key) })
  const remote = remoteWatchers.get(key)
  if (remote) {
    if (remote.timer) clearInterval(remote.timer)
    remoteWatchers.delete(key)
    // 告诉节点「不用再盯了」。失败无所谓 —— 它那侧还有 30s 租约兜底。
    remoteFsUnwatch(remote.harnessId, remote.root)
  }
  const entry = watchers.get(key)
  if (!entry) return
  if (entry.timer) clearTimeout(entry.timer)
  if (entry.gitTimer) clearTimeout(entry.gitTimer)
  for (const w of [entry.w, entry.gw, entry.iw]) {
    try {
      w?.close()
    } catch {
      /* ignore */
    }
  }
  watchers.delete(key)
}

/** Stop every watcher for one window (its webContents went away). */
function stopWatchesForSender(senderId: number): void {
  const prefix = `${senderId}:`
  for (const key of [...watchers.keys(), ...remoteWatchers.keys()]) if (key.startsWith(prefix)) stopWatch(key)
}

/** Stop every window's watcher on one project — used when a project is removed. */
export function stopWatchForProject(projectId: string): void {
  if (!projectId) return
  const suffix = `:${projectId}`
  for (const key of [...watchers.keys(), ...remoteWatchers.keys()]) if (key.endsWith(suffix)) stopWatch(key)
  // 项目被移出:它的 root 已经查不到了(rootFor 会返回 null),按 root 精确删不了 —— 全清。
  invalidateFileIndex()
}

/** 这个窗口现在占了几个 entry(本机 + 远程一起数,上限是同一个)。 */
function liveWatchCount(senderId: number): number {
  const prefix = `${senderId}:`
  let live = 0
  for (const k of watchers.keys()) if (k.startsWith(prefix)) live++
  for (const k of remoteWatchers.keys()) if (k.startsWith(prefix)) live++
  return live
}

function startWatch(sender: WebContents, pid?: unknown): void {
  // An explicit id is required (see the header): a watch started as "current" and later
  // unwatched as something else would leak the FSWatcher.
  const projectId = idForRequest(pid)
  if (!projectId) {
    trace('startWatch:bail', { why: 'no-projectId', senderId: sender.id, pid: String(pid) })
    return
  }
  const key = watchKey(sender.id, projectId)
  trace('startWatch:enter', { key, had: watchers.has(key) })
  stopWatch(key)
  const t = targetFor(projectId)
  if (!t) {
    trace('startWatch:bail', { why: 'no-target', key })
    return
  }
  if (liveWatchCount(sender.id) >= WATCH_MAX_PER_SENDER) {
    trace('startWatch:bail', { why: 'cap', key, live: liveWatchCount(sender.id) })
    return
  }
  if (t.remote) {
    void startRemotePoll(key, sender, projectId, t.harnessId, t.root)
    return
  }
  const dir = t.root
  try {
    const w = watch(dir, { recursive: true }, (_event, filename) => {
      const name = typeof filename === 'string' ? filename : ''
      // Skip noise from ignored dirs (recursive watch reports paths with separators).
      const kind = classifyWatchPath(name)
      trace('raw', { key, name, kind, live: watchers.has(key) })
      if (kind === 'skip') return
      const entry = watchers.get(key)
      if (!entry) return
      if (kind === 'git') {
        // 自成一条:git 的动静不该重读文件树、也不该重读打开的文件(commit 根本没碰它们)。
        // 也**不**动文件名索引 —— `.git` 里的东西从来没进过那个索引。
        if (entry.gitTimer) clearTimeout(entry.gitTimer)
        entry.gitTimer = setTimeout(() => {
          if (!sender.isDestroyed()) sender.send(CH.git.changed, projectId)
        }, GIT_DEBOUNCE_MS)
        return
      }
      // 外部改动(git checkout、命令行 mv、另一个编辑器)也要让文件名索引失效 —— 这里
      // 不等 150ms 防抖,标脏是纯内存操作,而下一次 ⌘P 可能就在这 150ms 里发生。
      invalidateFileIndex(dir)
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = setTimeout(() => {
        // The projectId rides along so a resident pane can ignore other projects' churn
        // (otherwise every pane re-reads its open file + re-runs git status on any tick).
        if (!sender.isDestroyed()) sender.send(CH.fs.changed, projectId)
      }, 150)
    })
    watchers.set(key, { w, gw: null, iw: null, timer: null, gitTimer: null })
    trace('startWatch:ok', { key, dir })
    // ⚠️ `sender.id` **在回调外面取**:`destroyed` 烧到时对象已销毁,再读属性是抛
    //    `Object has been destroyed` —— onceWrapper 里没人接,直接 app.exit(1)。
    const senderId = sender.id
    sender.once('destroyed', () => stopWatchesForSender(senderId))
    // gitdir 不在这棵树里的四种情形,再起一个盯它(异步,不挡住工作区那个)。
    void startGitDirWatch(key, dir, sender, projectId)
  } catch (e) {
    // ⚠️ 这个 catch 是**静默降级**:recursive watch 起不来,整个项目就没有自动刷新,而且
    //    界面上没有任何痕迹。Linux 特有的两种失败都从这儿无声消失 ——
    //    ① 老 Node 的 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM(recursive 曾经只有 mac/win 有);
    //    ② inotify 的 ENOSPC(`fs.inotify.max_user_watches` 用满,和机器负载/并发进程相关)。
    trace('startWatch:throw', { key, dir, err: String(e) })
    /* recursive watch may be unsupported on some platforms — degrade to no live refresh */
  }
}

/**
 * 远程项目:让节点盯住那棵树,然后每 REMOTE_POLL_MS 问一次两个计数器变没变。
 *
 * ⚠️ **占位 entry 先进表再 await**:`remoteFsWatch` 要过一趟隧道(慢的时候是秒级),这期间
 *    用户完全可能切走项目 / 关窗口 —— 回来后按对象**同一性**判自己是不是已经被换掉了,
 *    否则会起一个没人关得掉的 interval(键已被别人占,stopWatch 清不到它)。
 *
 * ⚠️ 节点说 `watching:false`(recursive watch 起不来 / 到了根数上限)就**不轮询** —— 那两个
 *    计数器永远不会变,每秒问一次是纯粹的空转。代价是这个项目的树不会自动刷新,得手点 ↻。
 *
 * ⚠️ 已知缺口:远程这条**没有**本机那个 gitdir-在树外 的第二个 watcher(linked worktree /
 *    submodule / --separate-git-dir / 项目是仓库子目录)。那四种情形下远程项目的 Git 面板
 *    收不到自动刷新。记在 设计文档 §8.2 的已知缺口里,不是忘了。
 */
async function startRemotePoll(
  key: string,
  sender: WebContents,
  projectId: string,
  harnessId: string,
  root: string
): Promise<void> {
  const entry = { harnessId, root, fs: 0, git: 0, timer: null as ReturnType<typeof setInterval> | null }
  remoteWatchers.set(key, entry)
  const senderId = sender.id // 同上:回调里不许再碰 sender(那时它已经销毁)。
  sender.once('destroyed', () => stopWatchesForSender(senderId))
  const first = await remoteFsWatch(harnessId, root)
  if (remoteWatchers.get(key) !== entry) return // 期间被 stopWatch / 重新 watch 了
  if (!first || !first.watching) {
    remoteWatchers.delete(key)
    console.error(`[fs-ipc] 执行节点没能监视 ${root} —— 这个项目的树要手点 ↻ 才刷新`)
    return
  }
  entry.fs = first.fs
  entry.git = first.git
  entry.timer = setInterval(() => {
    void (async () => {
      const cur = remoteWatchers.get(key)
      if (cur !== entry) return
      const tick = await remoteFsPoll(harnessId, root)
      if (remoteWatchers.get(key) !== entry) return
      // 一次没问到不算数(隧道抖一下 / 节点正忙):下一拍再说。**不**当成"没变化",
      // 也**不**当成"变了" —— 前者会漏,后者会让整棵树每 1.2s 白刷一次。
      if (!tick) return
      if (!tick.watching) {
        stopWatch(key)
        console.error(`[fs-ipc] 执行节点停止了对 ${root} 的监视 —— 改成手点 ↻`)
        return
      }
      if (tick.fs !== entry.fs) {
        entry.fs = tick.fs
        if (!sender.isDestroyed()) sender.send(CH.fs.changed, projectId)
      }
      if (tick.git !== entry.git) {
        entry.git = tick.git
        if (!sender.isDestroyed()) sender.send(CH.git.changed, projectId)
      }
    })()
  }, REMOTE_POLL_MS)
}

/**
 * 盯**真正的 gitdir** —— 补上 `.git` 不在被监视那棵树里的四种情形。
 *
 * 1. linked worktree(`.git` 是文件,真 gitdir 在 `<主仓>/.git/worktrees/<name>`);
 * 2. submodule(在 `<超级仓>/.git/modules/<path>`);
 * 3. `--separate-git-dir`;
 * 4. **项目目录是仓库的子目录**(monorepo 里开 `packages/app`)—— `.git` 完全在树**之外**。
 *    ⚠️ 第四种旧注释里没提,而且比前三种常见得多。
 *
 * 这四种下 `git:changed` 一次都收不到:提交完面板纹丝不动,而 magit 的"你正停在一次 rebase
 * 中间"更是完全活在 gitdir 里。这是**现存 bug 的修复**,不是新功能。
 *
 * ⚠️ 共用 entry 上那**同一个** `gitTimer` —— 各自防抖会让一次 rebase 出双倍刷新。
 *
 * ── 2026-09-21:这里还要再补一个**非递归**的顶层 watcher ──────────────────────
 * 下面那个 `inTree` 早退写着「在被监视的树里 ⇒ 上面那个 watcher 已经覆盖」。**那句话在
 * Linux 上不成立**:递归 watcher 看不见"被 rename 覆盖"的文件(inotify 的 watch 绑 inode,
 * git 每写一次 `.git/index` 就换一个 inode),于是第二次起的 `git add` 一个事件都不报。
 * 完整机制和实测数据写在 watchers 表 `iw` 那个字段上。所以现在是:
 *   · gitdir **不在**树里 → 照旧起递归的 `gw`(补那四种情形),**外加**非递归的 `iw`;
 *   · gitdir **在**树里   → 不重复起 `gw`(递归那半确实已经被覆盖),但仍要起 `iw`。
 */
/**
 * gitdir **顶层**的非递归 watcher(`iw`)。存在的理由、实测数据见 watchers 表上 `iw` 的注释。
 *
 * 只盯这一层是够的:被 rename 覆盖、且**没有别的东西陪着一起动**的,只有 `.git/index`
 * (`git add` / `git reset`)。`refs/heads/*` 也是 rename 覆盖,但写它的操作(commit /
 * checkout / branch)必然同时往 `.git/logs/**` **追加**一行 —— append 不换 inode,递归
 * watcher 稳定收得到,2026-09-21 连跑 4 轮 commit + 3 轮 checkout 全部命中。
 *
 * 判据复用 `classifyGitDirPath`:`*.lock` 要挡掉(那是"操作刚开始",此刻去读会读到一个
 * 做了一半的仓库),`objects/**` 在这一层根本不会出现(非递归)。
 */
function startGitTopWatch(key: string, gitDir: string, sender: WebContents, projectId: string): void {
  try {
    const iw = watch(gitDir, (_e, filename) => {
      const name = typeof filename === 'string' ? filename : ''
      trace('rawTop', { key, name, kind: classifyGitDirPath(name) })
      if (classifyGitDirPath(name) === 'skip') return
      const cur = watchers.get(key)
      if (!cur) return
      if (cur.gitTimer) clearTimeout(cur.gitTimer)
      cur.gitTimer = setTimeout(() => {
        if (!sender.isDestroyed()) sender.send(CH.git.changed, projectId)
      }, GIT_DEBOUNCE_MS)
    })
    const cur = watchers.get(key)
    if (cur) cur.iw = iw
    else iw.close() // 这期间被 stopWatch 了 —— 别泄漏
  } catch (e) {
    trace('startGitTopWatch:throw', { key, gitDir, err: String(e) })
    /* 起不来就退化成原来的行为(只写 index 的操作要手点 ↻),不该连累主 watcher */
  }
}

async function startGitDirWatch(key: string, dir: string, sender: WebContents, projectId: string): Promise<void> {
  const layout = await repoLayout(dir)
  if (!layout) return
  const entry = watchers.get(key)
  if (!entry || entry.gw || entry.iw) return // 期间被 stopWatch 了,或者已经有了
  // gitdir 顶层那一层:index / HEAD / ORIG_HEAD / MERGE_HEAD 全在这儿,而它们都是
  // rename 覆盖式的写。**非递归**才能持续收到(目录 inode 不随里面的文件 rename 改变)。
  startGitTopWatch(key, layout.gitDir, sender, projectId)
  // 在被监视的树里 ⇒ 上面那个递归 watcher 已经覆盖(新建/删除/原地写这几类它是好的)。
  const inTree = (p: string): boolean => p === dir || p.startsWith(dir + sep)
  if (inTree(layout.gitDir)) return
  try {
    const gw = watch(layout.gitDir, { recursive: true }, (_e, filename) => {
      const name = typeof filename === 'string' ? filename : ''
      if (classifyGitDirPath(name) === 'skip') return
      const cur = watchers.get(key)
      if (!cur) return
      if (cur.gitTimer) clearTimeout(cur.gitTimer)
      cur.gitTimer = setTimeout(() => {
        if (!sender.isDestroyed()) sender.send(CH.git.changed, projectId)
      }, GIT_DEBOUNCE_MS)
    })
    const cur = watchers.get(key)
    if (cur) cur.gw = gw
    else
      try {
        gw.close() // 解析 layout 期间这个 watch 被停了 —— 别泄漏
      } catch {
        /* ignore */
      }
  } catch {
    /* 平台不支持递归监视 —— 退化成"手点 ↻ 才刷新",和之前一样 */
  }
}

/** Register the fs:* IPC handlers. Called once from registerIpcHandlers().
 *  The trailing `pid` on each channel names the project (see the file header): required
 *  for anything that writes or holds state, optional for one-shot reads. */
export function registerFsHandlers(): void {
  ipcMain.handle(CH.fs.list, (_event, path: unknown, pid: unknown): Promise<FsEntry[]> =>
    listDir(typeof path === 'string' ? path : '.', pid)
  )
  ipcMain.handle(CH.fs.read, (_event, path: unknown, pid: unknown): Promise<FsReadResult | null> =>
    typeof path === 'string' ? readFile(path, pid) : Promise.resolve(null)
  )
  // 走 targetFor(pid) 而不是无脑 homedir():项目绑在远端 harness 上时,"这台机器的 home"
  // 问的应该是 VM 的 home,不是 mac 的 ——答错一台机器比答不出来更误导(同本文件头那条
  // "先问这个项目绑在哪台 harness 上"的规矩)。远端目前没有对应的 RPC(ext.* 的根本来就钉死
  // 在 [cwdRoot, claudeHomeDir()],回了 VM home 也展不开 ~/workspace/这类同级项目路径,见
  // harness/node/rpc.ts 的 extReadRoots 注释),所以老实回空串,交回调用方"拿不到就原样返回"
  // 的兜底,而不是拼一条 mac 路径送去 VM 换一句更费解的「越界」。
  ipcMain.handle(CH.fs.homeDir, (_event, pid: unknown): string => {
    const t = targetFor(pid)
    if (t?.remote) return ''
    return homedir()
  })
  ipcMain.handle(
    CH.fs.write,
    (_event, path: unknown, content: unknown, expectMtime: unknown, pid: unknown): Promise<FsWriteResult> =>
      typeof path === 'string' && typeof content === 'string'
        ? writeFile(path, content, typeof expectMtime === 'number' && expectMtime > 0 ? expectMtime : 0, pid)
        : Promise.resolve(WRITE_FAIL)
  )
  ipcMain.handle(CH.fs.search, (_event, query: unknown, flags: unknown, pid: unknown): Promise<SearchResult> => {
    if (typeof query !== 'string') return Promise.resolve({ hits: [], truncated: false })
    const f = (flags ?? {}) as Partial<SearchFlags>
    // 当成没给就是去搜整个项目,和点名那几个是两回事。
    if (f.files !== undefined && !(Array.isArray(f.files) && f.files.every((x) => typeof x === 'string')))
      return Promise.resolve({ hits: [], truncated: false, error: '要搜的文件单子形状不对' })
    return searchProject(
      query,
      {
        caseSensitive: f.caseSensitive === true,
        wholeWord: f.wholeWord === true,
        regex: f.regex === true,
        dir: typeof f.dir === 'string' ? f.dir : undefined,
        ...(f.files ? { files: f.files } : {})
      },
      pid
    )
  })
  ipcMain.handle(CH.fs.create, (_event, path: unknown, isDir: unknown, pid: unknown): Promise<FsOpResult> =>
    typeof path === 'string' ? createEntry(path, isDir === true, pid) : Promise.resolve(FS_FAIL)
  )
  ipcMain.handle(CH.fs.rename, (_event, from: unknown, to: unknown, pid: unknown): Promise<FsOpResult> =>
    typeof from === 'string' && typeof to === 'string' ? renameEntry(from, to, pid) : Promise.resolve(FS_FAIL)
  )
  ipcMain.handle(CH.fs.copy, (_event, from: unknown, toDir: unknown, pid: unknown): Promise<FsCopyResult> =>
    typeof from === 'string' && typeof toDir === 'string' ? copyEntry(from, toDir, pid) : Promise.resolve(COPY_FAIL)
  )
  ipcMain.handle(CH.fs.trash, (_event, path: unknown, pid: unknown): Promise<FsOpResult> =>
    typeof path === 'string' ? trashEntry(path, pid) : Promise.resolve(FS_FAIL)
  )
  ipcMain.handle(CH.fs.reveal, (_event, path: unknown, pid: unknown): boolean => {
    const abs = typeof path === 'string' ? absForShell(path, pid) : null
    if (abs) shell.showItemInFolder(abs)
    return abs !== null
  })
  // 「用系统默认应用打开」= 树右键那一行。等价于在访达里双击它:.html 交给浏览器、.png 交给
  // 预览、文件夹开一个访达窗口 —— 内嵌预览不趁手时的出口。
  //
  // ⚠️ openPath 是**执行**语义:指到 .app / .command / .sh 上,系统会去运行它。这里不额外拦,
  // 因为触发它的是用户在自己项目里的一次显式右键,和双击同一个文件没有区别;拦了反而会让
  // 「打开不了」变得莫名其妙。真正的边界仍然是下面那道 —— 路径必须落在这个项目里。
  ipcMain.on(CH.fs.openInApp, (_event, path: unknown, pid: unknown): void => {
    if (typeof path !== 'string') return
    const abs = absForShell(path, pid)
    if (abs) void shell.openPath(abs)
  })
  ipcMain.handle(CH.fs.readImage, (_event, path: unknown, pid: unknown): Promise<FsImage | null> =>
    typeof path === 'string' ? readImage(path, pid) : Promise.resolve(null)
  )
  ipcMain.handle(CH.fs.fetchRemoteImage, (_event, url: unknown): Promise<FsImage | null> => fetchRemoteImage(url))
  ipcMain.handle(CH.fs.findFiles, (_event, query: unknown, pid: unknown, limit: unknown): Promise<string[]> =>
    findFiles(typeof query === 'string' ? query : '', pid, limit)
  )
  ipcMain.handle(CH.fs.findDirs, (_event, query: unknown, pid: unknown, limit: unknown): Promise<string[]> =>
    findDirs(typeof query === 'string' ? query : '', pid, limit)
  )
  ipcMain.handle(CH.fs.listAllFiles, (_event, pid: unknown): Promise<string[]> => listAllFiles(pid))
  ipcMain.handle(CH.fs.indexStatus, (_event, pid: unknown): Promise<FileIndexStatus | null> => indexStatus(pid))
  ipcMain.handle(CH.fs.previewUrl, (_event, path: unknown, pid: unknown): string | null => previewUrl(path, pid))
  ipcMain.on(CH.fs.watch, (event, pid: unknown): void => startWatch(event.sender, pid))
  ipcMain.on(CH.fs.unwatch, (event, pid: unknown): void => {
    const projectId = idForRequest(pid)
    trace('ipc:unwatch', { senderId: event.sender.id, projectId, pid: String(pid) })
    if (projectId) stopWatch(watchKey(event.sender.id, projectId))
  })
}
