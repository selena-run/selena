// ─────────────────────────────────────────────────────────────────────────────
// 「记忆」那一档的只读文件通道 —— MAIN PROCESS ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 右侧面板那一档读的是 **agent 替这个项目攒的那份笔记**:
// `<harness 家目录>/projects/<slug>/memory/*.md`。路径怎么算只有一处
// (`transcript-dir.ts` 的 `notesDirFor`),这里只管「问哪台机器」和「闸」。
//
// ⚠️ 和 `main/memory.ts` 不是一回事。那个是 Selena 自己的长期记忆库
//    (`userData/memory.json`,设置 → 记忆,条目会被拼进系统提示);这里是 harness 自己写在
//    磁盘上的 markdown,我们只读、连格式都不解析。界面上两处都叫「记忆」,代码里按
//    `notes` / `memory` 分 —— 2026-10-13 差点用同名通道把设置页那套整个盖掉(`memory:list`
//    一字不差),整段在 shared/notes.ts。
//
// ── 为什么单开一个命名空间(同 verify-ipc.ts)──────────────────────────────────
//   `FsApi` 有 18 个方法、其中 7 个写盘。加一个 scope 参数等于在那 7 处各记得补一句
//   「非 project scope 一律拒」。这里只导出 3 个读方法,**写入类方法压根不存在** ——
//   只读是结构性的,不靠纪律维持。这一档尤其需要:那份笔记是她工作时**正在改**的东西,
//   多一条写入路径就多一种"我存的和她正在写的撞车",而那种撞车不报错。
//
// ── 两台机器 ─────────────────────────────────────────────────────────────────
//   远程项目的记忆在 **VM 里**(节点用户的 `~/.claude` 下,沙箱根之外),所以:
//     · 目录在哪 —— 必须问节点(`notes.dir`);控制面算不出它的 home,硬猜会指到别人家目录;
//     · 内容 —— 走节点的只读 `ext.list` / `ext.read`,那组 op 认的根由**节点自己**声明
//       (`harness/node/rpc.ts:extReadRoots`)。
//   本机项目则一路走 fs-core,`claudeHomeDir()` 在这个进程里是 `userData/claude-home`
//   (`initClaudeConfigDir` 钉的),于是同一个 `notesDirFor` 两边各自给出对的那台机器的答案。
//
// ── 刻意不缓存 ───────────────────────────────────────────────────────────────
//   每次 list/read 都先问一次 `notes.dir`(远程项目因此是两趟 RPC)。缓存能省掉那一趟,
//   但省下来的是**几毫秒的本地隧道往返**,换来的是一类"换了节点/换了 home 之后还按旧路径读"
//   的陈旧 bug —— 而这个面板一次会话只开几次。不值。

import { ipcMain } from 'electron'
import { existsSync, realpathSync } from 'fs'
import { CH } from '../shared/api/channels'
import type { FsEntry, FsReadResult } from '../shared/fs'
import type { NotesState } from '../shared/notes'
import { dirForRequest } from './projects'
import { remoteProjectTarget } from './fs-ipc'
import { remoteFs } from './harness/remote-fs'
import { notesDirFor } from './transcript-dir'
import { listDirIn, readFileIn } from './fs-core'

/** 「没有记忆这回事」。`dir` 为 null 时 `exists` 恒 false(见 NotesState)。 */
const NONE: NotesState = { dir: null, exists: false }

/**
 * 请求里那个名字 → 记忆目录里的一个文件名;不合规一律 null。
 *
 * ⚠️ 这道闸**必须在这一层**,不能留给 fs-core 去判:`readFileIn` 对**绝对** rel 会先分流到
 *    `resolveExternalFile`(那条路不认任何根,是给「打开对话里提到的项目外文件」留的口子),
 *    根本走不到 `safeResolve`。放进来的话 `notes.read('/Users/x/.ssh/id_rsa')` 就能读这台 mac
 *    上的任何文件 —— 一个只该看自己笔记的面板变成全盘读取器,而且不报错。
 *    (和 verify-ipc.ts 的 `relInMirror` 是同一条,理由逐字相同。)
 *
 * ⚠️ 连子目录一起拒(不只是 `..`):这一档的契约是**平铺一层**(见 shared/api/notes.ts),
 *    收了 `a/b.md` 就等于默许将来有人往里递 `../../x`,而那时挡住它的只剩 fs-core 一道。
 */
function plainName(name: unknown): string | null {
  if (typeof name !== 'string' || !name) return null
  if (name.includes('/') || name.includes('\\')) return null
  if (name === '.' || name === '..') return null
  return name
}

/** 这个项目的记忆在哪台机器的哪个目录、此刻存在吗。**这是本文件唯一的分流点。** */
async function stateFor(pid?: unknown): Promise<NotesState> {
  const dir = dirForRequest(pid)
  if (!dir) return NONE
  const remote = remoteProjectTarget(pid)
  // 远端:路径里有节点用户的 home,只有它自己算得出(整段在 harness-fs.ts 的 `notes.dir`)。
  // 读不到(旧节点 / 隧道断了)回 NONE —— 面板会说「没有这回事」,而不是画一张空清单。
  if (remote) return (await remoteFs(remote.harnessId, { op: 'notes.dir', cwd: remote.root })) ?? NONE
  const raw = notesDirFor(dir)
  const exists = existsSync(raw)
  // realpath 一下再往下传:safeResolve(fs-core.ts)拿到 root 之后自己会 realpath 再比对,
  // 这儿不解析的话,凡是 root 落在符号链接下面(macOS 的 /tmp、同步盘之类)list/read 就会
  // 把合法路径当成越界,静默吞成空结果——和 fs-ipc.ts 的 rootFor() 保持同一条规矩。
  // 不存在时没法 realpath,原样把 raw 报给 UI(「还没写过」要显示的就是这条路径)。
  const local = exists ? realpathSync(raw) : raw
  return { dir: local, exists }
}

async function list(pid?: unknown): Promise<FsEntry[]> {
  const st = await stateFor(pid)
  // `!exists` 时直接空手回:面板那一档画的是「还没写过」那句话,不是一棵空树(见 NotesState)。
  if (!st.dir || !st.exists) return []
  const remote = remoteProjectTarget(pid)
  if (remote) return (await remoteFs(remote.harnessId, { op: 'ext.list', path: st.dir })) ?? []
  return listDirIn(st.dir, '.')
}

async function read(name: unknown, pid?: unknown): Promise<FsReadResult | null> {
  const n = plainName(name)
  if (n === null) return null
  const st = await stateFor(pid)
  if (!st.dir) return null
  const remote = remoteProjectTarget(pid)
  // 分隔符写死 `/`:这条路径属于**那台机器**(Linux),不属于跑这行代码的这台。同 relForRemote。
  if (remote) return await remoteFs(remote.harnessId, { op: 'ext.read', path: `${st.dir}/${n}` })
  return readFileIn(st.dir, n)
}

export function registerNotesIpc(): void {
  ipcMain.handle(CH.notes.state, (_e, pid) => stateFor(pid))
  ipcMain.handle(CH.notes.list, (_e, pid) => list(pid))
  ipcMain.handle(CH.notes.read, (_e, name, pid) => read(name, pid))
}

/** 单测用 —— 不经 ipcMain。 */
export const _internals = { plainName, stateFor, list, read }
