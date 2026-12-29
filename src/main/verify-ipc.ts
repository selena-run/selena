// ─────────────────────────────────────────────────────────────────────────────
// 验证镜像的只读文件通道 —— MAIN PROCESS ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 「验证文件」那一档读的是宿主执行的镜像目录(`~/workspace/<项目名>-verify`)。它和
// `fs-ipc.ts` 的区别只有一个:**根不一样**。干活的逻辑一行都不重写 —— `fs-core` 的
// `listDirIn` / `readFileIn` / `readImageIn` / `findFilesIn` 本来就收显式 `root`,这里
// 只是喂另一个根。
//
// ── 为什么单开一个命名空间,而不是给 `fs:*` 加一个 scope 参数 ────────────────────
//   `FsApi` 有 18 个方法,其中 7 个会写盘(write/create/rename/copy/trash/…)。加 scope
//   等于要在那 7 处各记得补一句「非 project scope 一律拒」—— 判据抄七份,改了一处不改
//   另外六处的失效是**静默**的(fs-ipc.ts 顶注反复说的就是这件事)。
//   这里只导出 5 个读方法,**写入类方法压根不存在**:只读是结构性的,不靠纪律维持。
//
// ── `findFiles` 是补的一个洞,不是原设计就有 ───────────────────────────────────
//   正文里点文件名那条路(`App.tsx` 的 `openFileMentionAt`)一直只问 `fs.findFiles`
//   (项目索引),从没问过这边——于是只存在于镜像里的产物(截图、条带图……)点了必然报
//   「本项目里不存在」,哪怕它真的躺在 `verify.read` 够得着的地方。2026-10-16 补上,
//   接线见 App.tsx 那段注释。
//
// ── ⚠️ 绝对路径在这一层一律拒 ───────────────────────────────────────────────────
//   `readFileIn` / `readImageIn` 对**绝对** rel 会走 `resolveExternalFile`,那条路不认
//   任何根(它是给「打开 agent 在对话里提到的项目外文件」用的刻意口子)。放进来的话,
//   `verify.read('/Users/x/.ssh/id_rsa')` 就能读这台 mac 上的任何文件 —— 一个本来只该
//   看自己产物的面板变成全盘读取器,而且没有任何报错。闸在 {@link relInMirror}。
//
// ── 镜像不存在 ≠ 镜像是空的 ─────────────────────────────────────────────────────
//   从没跑过 `run_on_host` 的项目没有镜像目录。那时候 `list` 回空数组,画出来是一棵空树,
//   读起来像「跑过了但什么都没产出」。所以多一个 {@link VerifyState}:面板据它说实话
//   (「还没有镜像,跑一次宿主执行就有了」),而不是拿空目录冒充。

import { ipcMain } from 'electron'
import { isAbsolute } from 'path'
import { existsSync } from 'fs'
import { CH } from '../shared/api/channels'
import type { FsEntry, FsImage, FsReadResult } from '../shared/fs'
import type { VerifyState } from '../shared/verify'
import { dirForRequest, harnessForRequest } from './projects'
import { harnessRecord, isRemoteHarness } from './harness-store'
import { verifyDirFor } from './harness/host-exec'
import { findFilesIn, listDirIn, readImageIn, readFileIn, safeResolve } from './fs-core'
import { allowRootForPreview, previewUrlFor } from './html-preview'
import { fileKind, needsPreviewTicket } from '../shared/file-kind'

/**
 * 这个项目的验证镜像在哪,null = 它根本没有镜像这回事。
 *
 * 三个判据缺一不可,而且**这里是唯一一处**(同 `fs-ipc.targetFor` 的纪律:分流点只能有一份):
 *   ① 项目认得出来(`dirForRequest` 对未知 id fail-closed);
 *   ② 绑的是远程 harness —— 本机项目的代码就在这台 mac 上,没有镜像一说;
 *   ③ 那台 harness 的宿主执行通道开着 —— 判据和 `registry.ts:108` 的 `hostExecEnabled`
 *      **逐字相同**(`?.hostExec === true`)。两边分叉的表现是「工具能跑但面板说没有镜像」,
 *      或者反过来,而且都不报错。
 *
 * ⚠️ 镜像路径是**控制面本机**的路径(`~/workspace/…`),不是节点上的。整个文件都在这个
 *    坐标系里,所以这里 realpath / existsSync 都是对的 —— 和 fs-ipc 远程那支正相反。
 */
function mirrorRootFor(pid?: unknown): string | null {
  const nodeDir = dirForRequest(pid)
  if (!nodeDir) return null
  const harnessId = harnessForRequest(pid)
  if (!isRemoteHarness(harnessId)) return null
  if (harnessRecord(harnessId)?.hostExec !== true) return null
  try {
    return verifyDirFor(nodeDir)
  } catch {
    // verifyDirFor 对取不出 basename 的路径抛 —— 对调用方就是"这个项目没有镜像"。
    return null
  }
}

/**
 * 请求里那条路径 → 镜像内的相对路径,越界/绝对一律 null。
 *
 * ⚠️ 绝对路径**在这里拒掉**,不是留给 fs-core 去判 —— 见文件头那段。`safeResolve` 只防
 *    `..` 和软链逃逸,它对绝对路径的处理是"剥掉开头的斜杠当相对路径用",而 `readFileIn`
 *    在调 `safeResolve` **之前**就把绝对路径分流走了。闸必须在那条分流之前。
 */
function relInMirror(rel: unknown): string | null {
  if (typeof rel !== 'string') return null
  if (isAbsolute(rel)) return null
  return rel
}

/** 面板要说实话用的三态:没有镜像这回事 / 有但还没跑过 / 有。 */
function stateFor(pid?: unknown): VerifyState {
  const dir = mirrorRootFor(pid)
  if (!dir) return { dir: null, exists: false }
  return { dir, exists: existsSync(dir) }
}

/**
 * 在镜像里模糊搜文件名——`fs-ipc.ts` 的 `findFiles` 逐字同构,只是换根。
 *
 * 服务的是正文里点文件名那条路(`App.tsx` 的 `openFileMentionAt`):项目索引一条都没搜到时,
 * 才会问到这儿——所以镜像不存在就老实回空数组,不必是错误。
 */
function findFiles(rawQuery: unknown, pid?: unknown, rawLimit?: unknown): string[] {
  const root = mirrorRootFor(pid)
  if (!root) return []
  return findFilesIn(root, typeof rawQuery === 'string' ? rawQuery : '', rawLimit)
}

function list(rel: unknown, pid?: unknown): FsEntry[] {
  const root = mirrorRootFor(pid)
  const inner = relInMirror(rel)
  if (!root || inner === null) return []
  return listDirIn(root, inner)
}

function read(rel: unknown, pid?: unknown): FsReadResult | null {
  const root = mirrorRootFor(pid)
  const inner = relInMirror(rel)
  if (!root || inner === null) return null
  return readFileIn(root, inner)
}

function readImage(rel: unknown, pid?: unknown): FsImage | null {
  const root = mirrorRootFor(pid)
  const inner = relInMirror(rel)
  if (!root || inner === null) return null
  return readImageIn(root, inner)
}

/**
 * 预览票(html / pdf / 音视频)。
 *
 * 和 `fs-ipc.previewUrl` 本机那支同一个形状:先过闸拿到绝对路径,**之后**才把根登记进
 * 协议白名单 —— 登记发生在放行之后,所以白名单里不会出现一个没通过闸的根。
 */
function previewUrl(rel: unknown, pid?: unknown): string | null {
  if (typeof rel !== 'string' || !needsPreviewTicket(fileKind(rel))) return null
  const root = mirrorRootFor(pid)
  const inner = relInMirror(rel)
  if (!root || inner === null) return null
  const abs = safeResolve(inner, true, root)
  if (!abs) return null
  allowRootForPreview(abs, root)
  return previewUrlFor(abs)
}

export function registerVerifyIpc(): void {
  ipcMain.handle(CH.verify.state, (_e, pid) => stateFor(pid))
  ipcMain.handle(CH.verify.findFiles, (_e, query, pid, limit) => findFiles(query, pid, limit))
  ipcMain.handle(CH.verify.list, (_e, rel, pid) => list(rel, pid))
  ipcMain.handle(CH.verify.read, (_e, rel, pid) => read(rel, pid))
  ipcMain.handle(CH.verify.readImage, (_e, rel, pid) => readImage(rel, pid))
  ipcMain.handle(CH.verify.previewUrl, (_e, rel, pid) => previewUrl(rel, pid))
}

/** 单测用 —— 不经 ipcMain。 */
export const _internals = { mirrorRootFor, relInMirror, stateFor, findFiles, list, read, readImage, previewUrl }
