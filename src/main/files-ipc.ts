// ─────────────────────────────────────────────────────────────────────────────
// Arbitrary-file intake for the composer (「从电脑上传」+ 拖进输入框) — MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// Unlike fs-ipc (confined to the current project), these files live ANYWHERE the
// user picks via the OS dialog. The renderer never sees an absolute path: we read
// each file here and hand back a self-contained {@link PickedFile}:
//   - image → base64 (routed into the existing pending-images pipeline on the UI side)
//   - text  → inlined content, capped (the agent can't Read outside the project sandbox)
//   - anything binary / oversized → flagged unsupported (with a 大白话 reason)
// Nothing is persisted here; the dialog is a one-shot picker.
//
// 两个入口、一个分类器(2026-08-18 加拖入时定的):
//   · `files:pick` —— 系统对话框选的路径,由主进程自己产生;
//   · `files:read` —— **渲染层给的绝对路径**,来自一次真实的 OS 拖放(preload 用
//     `webUtils.getPathForFile` 从 File 对象取出来的)。
// 渲染层给路径这件事不是这次新开的口子:fs-ipc 的 `readFile`/`readAbsoluteFile` 早就收
// 绝对路径,闸门也一样(只读、realpath、必须是普通文件、有上限)。这里额外只做一件事:
// 路径落在**当前项目**里时归成 `project-file` —— 不内联内容,交给 AI 自己 Read。
//
// ── 文件在哪台机器上(2026-08-26,设计文档 §3.6)────────────────────────────────
// 上面那句「这些文件在项目沙箱之外」有一个**过期的前提**:路径 = 这台 mac 上的路径。绑在远程
// harness 上的项目,它的文件在 VM 里,`statSync` 在 mac 上直接抛 —— 于是从文件树拖一行进
// 输入框,得到的是一句「无法读取这个文件」,而文件好端端躺在 VM 里。这是主进程里**最后一处**
// 还在假设"路径 = 本机路径"的读取入口(fs-ipc / git-run / session-repo / terminal / run-ipc 早就
// 收到 `targetFor` / `remoteTargetForPath` 那两把判据上了)。
//
// 现在的语义,以及它为什么**不取字节**:远程项目的会话进程跑在 VM 里,cwd 就是 VM 里的项目根。
// 所以给她**一句路径**、她自己 `Read` —— 拿到的是第一手、完整、不受 64KB 内联上限截断的文件。
// 把字节先拉到 mac 再随消息体送回 VM 是一次纯粹多余的往返(同一份内容过两趟隧道,还顺带被截断
// 和 base64 膨胀)。所以远程那一支是**零 RPC、零字节、零 fs 调用**,连图片也一样(SDK 的 Read
// 本来就读图,多模态是在 VM 那一侧组装的)。

import { readFileSync, realpathSync, statSync } from 'fs'
import { basename, extname, isAbsolute, relative, sep } from 'path'
import { BrowserWindow, dialog, ipcMain } from 'electron'
import type { PickedFile } from '../shared/fs'
import { dirForRequest, remoteTargetForPath } from './projects'
// 远程判据只有一份,住在 fs 层那个"唯一的分流点"旁边(见那两个函数各自的 ★)。
import { relForRemote, remoteProjectTarget } from './fs-ipc'
import { harnessRecord } from './harness-store'
import { CH } from '../shared/api/channels'

const IMG_MEDIA: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}
const IMG_MAX_BYTES = 20 * 1024 * 1024 // matches images.ts saveImages cap
const TEXT_INLINE_CAP = 64 * 1024 // 64 KB — larger text files are inlined truncated
/** 非图片文件先看大小再读:超过这个数直接判"太大",一个字节都不读(见 readPicked 里的 ⚠️)。 */
const READ_MAX_BYTES = 20 * 1024 * 1024

/** NUL byte in the first 8 KB → treat as binary (best-effort, mirrors fs-ipc). */
function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0)
}

/**
 * 这个绝对路径落在 `root` 里面吗?落在里面就回它的**项目相对路径**,否则回 null。
 *
 * 两头都先 realpath:软链接、`/tmp` → `/private/tmp` 这种(macOS 上拖出来的临时文件正是
 * 这形状)不处理的话,同一个文件会被判成"项目外"。判据用路径段边界,不是前缀 ——
 * `~/work/selena-old` 不能被 `~/work/selena` 吃掉。
 */
function relativeInside(abs: string, root: string | null): string | null {
  if (!root) return null
  let real: string
  try {
    real = realpathSync(abs)
  } catch {
    return null
  }
  const rel = relative(root, real)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return rel
}

/** 当前请求指名的那个项目的 realpath 根;没指名(或指了个不认识的 id)就是 null ——
 *  **不回退到"当前项目"**:拖文件是个一次性动作,猜错项目会把一份别的仓库的相对路径
 *  写进对话,而 AI 读不到那个路径时只会说"文件不存在",没人猜得到是归类错了。 */
function projectRoot(projectId?: unknown): string | null {
  if (typeof projectId !== 'string' || !projectId) return null
  const dir = dirForRequest(projectId)
  if (!dir) return null
  try {
    return realpathSync(dir)
  } catch {
    return null
  }
}

/**
 * 这条绝对路径在**这台 mac** 上真的有东西吗?—— 只当"存在性探针"用,不拿它的结果去算路径。
 *
 * ★ 为什么远程项目还需要这一问:`files:read` 这一条通道上**两种拖法汇在一起** ——
 *   ① 从应用内的文件树拖(载荷是 VM 里的路径),② 从访达/资源管理器拖(载荷是**这台 mac 上的**
 *   路径,由 preload 的 `webUtils.getPathForFile` 取出)。远程项目里 ② 一样合法(把桌面上一份
 *   日志拖给她看),而对它来说挂路径是错的:那条路径在 VM 里不存在。所以项目根之外的路径要
 *   再问一句"在不在本机" —— 在,就还是老路(内联字节,它随消息体过去,读得到);不在,才是
 *   VM 里项目根之外的文件。
 */
function existsLocally(abs: string): boolean {
  try {
    statSync(abs)
    return true
  } catch {
    return false
  }
}

/** 引擎的显示名(设置页里那个名字);查不到就退回 id —— 空着不如给个能对照的 id。 */
function engineLabel(harnessId: string): string {
  return harnessRecord(harnessId)?.name ?? harnessId
}

/**
 * 远程那一支:**一个字节都不读**,把路径本身交给她。null = 这条路径与远程无关,走本机老路。
 *
 * 三种命中:
 *   · 请求的项目在远程引擎上 + 路径落在项目根内 ⇒ `project-file` + **相对路径**(和 @ 引用同一档);
 *   · 同上但落在项目根外、且本机也没有这个文件 ⇒ `project-file` + **绝对路径**(VM 坐标系里有效;
 *     她读不到时由她自己报错 —— 和本机项目拖项目外文件的处境一致);
 *   · 路径归某台远程引擎,但**请求方不在那儿**(秘书 `projectId` 恒 undefined,她的进程在 mac 上)
 *     ⇒ 说实话,并且说清它在哪台引擎上。比原来那句「无法读取这个文件」强的地方是:它不会把人
 *     支去找一个没丢的文件(§8.2 记的"误导比缺功能贵")。
 */
function remotePicked(abs: string, projectId?: unknown): PickedFile | null {
  const name = basename(abs)
  // ⚠️ **没指名项目就不许回退到「当前项目」** —— 和上面 `projectRoot` 第一行同一条纪律、
  //    同一个理由,而这一支 2026-08-26 加进来时漏了它(`remoteProjectTarget` 底下的
  //    `dirForRequest(undefined)` 是会退到当前项目的)。
  //    症状:秘书(她的 `projectId` 恒 undefined,因为她不在任何项目里)那儿拖一个 VM 里的
  //    文件,而电脑此刻正停在那个远程项目上 ⇒ 走进 `mine` 那一支,她收到的是一句**项目相对
  //    路径**。可她的会话跑在这台 mac 上、没有那个落点 —— 界面上附件挂得好好的,她却说找不到
  //    文件(用户 2026-08-27 报的 2.5)。少了这一句,下面那条"说清它在哪台引擎上"的话永远
  //    走不到。
  const mine = typeof projectId === 'string' && projectId ? remoteProjectTarget(projectId) : null
  if (mine) {
    const rel = relForRemote(mine.root, abs)
    if (rel !== null) return { kind: 'project-file', name, path: rel }
    if (!existsLocally(abs)) return { kind: 'project-file', name, path: abs }
    return null // 访达拖进来的本机文件 —— 老路(内联),见 existsLocally 的 ★
  }
  // 手上没有"这个项目在哪台引擎上"时的兜底判据:按路径前缀问。和 git-run / terminal /
  // readAbsoluteFileAnywhere 手上只有一个 cwd 时用的是同一把(`projects.ts:remoteTargetForPath`)。
  const other = remoteTargetForPath(abs)
  if (!other) return null
  return {
    kind: 'unsupported',
    name,
    reason: `这个文件在「${engineLabel(other.harnessId)}」里,这边读不到它`
  }
}

function readPicked(path: string, root: string | null = null): PickedFile {
  const name = basename(path)
  const ext = extname(path).slice(1).toLowerCase()
  const media = IMG_MEDIA[ext]
  try {
    const st = statSync(path)
    // 拖文件夹是很常见的手滑(尤其从 Finder)。**明说**,别装作什么都没发生 ——
    // 也别自作聪明去递归:一个 node_modules 拖进来就是几万个文件。
    if (st.isDirectory()) return { kind: 'unsupported', name, reason: '是个文件夹,拖里面的文件试试' }
    const size = st.size
    if (media) {
      if (size > IMG_MAX_BYTES) return { kind: 'unsupported', name, reason: '图片超过 20MB' }
      return { kind: 'image', name, mediaType: media, dataBase64: readFileSync(path).toString('base64') }
    }
    // 图片之后、读内容之前判项目内:项目里的 png 仍该当图片看(多模态比一句路径有用),
    // 而项目里的源码文件不必内联 —— 一句相对路径 + AI 自己 Read,省的是上下文。
    const rel = relativeInside(path, root)
    if (rel) return { kind: 'project-file', name, path: rel }
    // ⚠️ 先看 size 再 readFileSync:拖进来的可能是一个 4GB 的录屏,而这是主进程 ——
    //    把它整个读进 Buffer 只是为了嗅探头 8KB,足够让整个应用卡死或 OOM。
    //    (对话框那条路以前没这道闸,是因为选文件的人多半知道自己选了什么;拖没有这个前提。)
    if (size > READ_MAX_BYTES) return { kind: 'unsupported', name, reason: `文件 ${Math.round(size / 1024 / 1024)}MB,太大了` }
    const buf = readFileSync(path)
    if (looksBinary(buf)) return { kind: 'unsupported', name, reason: '不是文本文件,暂不支持' }
    const truncated = buf.length > TEXT_INLINE_CAP
    const content = buf.subarray(0, TEXT_INLINE_CAP).toString('utf8')
    return { kind: 'text', name, content, truncated }
  } catch {
    return { kind: 'unsupported', name, reason: '无法读取这个文件' }
  }
}

/** 一批里最多读几个 —— 一次多选 / 一次全选拖进来不该变成几百次读盘。 */
const BATCH_CAP = 20

/** Register the files:* IPC handlers. Called once from registerIpcHandlers(). */
export function registerFilesHandlers(): void {
  ipcMain.handle(CH.files.pick, async (event, projectId?: unknown): Promise<PickedFile[]> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return []
    const result = await dialog.showOpenDialog(win, {
      title: '选择要添加的文件',
      properties: ['openFile', 'multiSelections']
    })
    if (result.canceled || result.filePaths.length === 0) return []
    const root = projectRoot(projectId)
    // Cap the batch so a stray multi-select can't read hundreds of files at once.
    return result.filePaths.slice(0, BATCH_CAP).map((p) => readPicked(p, root))
  })

  // 拖进输入框的那批文件。入参是**绝对路径**(preload 的 `webUtils.getPathForFile` 从
  // 拖放事件的 File 对象里取的,渲染层自己造不出来),同 fs-ipc 收绝对路径的那两条一样只读。
  //
  // ⚠️ 远程判据加在**这个 handler 这一层**,刻意不塞进 `readPicked` 里面去:塞进去就把
  //    `files:pick`(系统对话框)那条一起污染了 —— 对话框选的永远是**这台 mac 上**的文件,
  //    哪怕当前项目是远程的。两条通道的路径来源不同,判据不能共用。
  ipcMain.handle(CH.files.read, async (_event, paths: unknown, projectId?: unknown): Promise<PickedFile[]> => {
    if (!Array.isArray(paths)) return []
    const abs = paths.filter((p): p is string => typeof p === 'string' && isAbsolute(p))
    if (!abs.length) return []
    // 远程项目上 `projectRoot()` 恒 null(`realpathSync(VM 里的路径)` 在 mac 上抛),所以它
    // **只服务本机那一支** —— 远程那一支自己拿 `mine.root` 做减法,不经这里。
    const root = projectRoot(projectId)
    return abs.slice(0, BATCH_CAP).map((p) => remotePicked(p, projectId) ?? readPicked(p, root))
  })
}
