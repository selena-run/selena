// ─────────────────────────────────────────────────────────────────────────────
// 「外部」—— 这个项目里打开过的、**项目根之外**的那些文件。RENDERER ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 会话里时不时冒出一条项目外的绝对路径(另一个会话写的 `~/.claude/projects/<slug>/memory/
// xxx.md`、一份计划、`/etc/hosts`),点开能看,但**看完就找不回去了** —— 它不在文件树上,
// 「最近打开」又只收项目相对路径(renderer/frecency.ts 的文件头写死了这条)。于是每次都得回
// 对话里翻那条消息。这个表就是补这一格。
//
// ── 为什么是「打开过的」而不是「提到过的」─────────────────────────────────────
//   「提到过」那个集合在一段长会话里是几十上百条,大部分是她 Read 了一眼的东西 —— 全列出来
//   等于把这块地方变成第二条时间线。「打开过」是**人自己的动作**,一条就是一次真实意图,
//   数量天然收敛。(主进程那边另有一个按"事件流里出现过"授权的集合,那是手机端的授权依据,
//   `main/session-files.ts`;两者服务的问题不同,别合并。)
//
// ── 这个表不是闸 ─────────────────────────────────────────────────────────────
//   它只决定**画哪几行**。能不能真读到由主进程判:本机项目走 `resolveExternalFile`,远程
//   项目走节点的只读 `ext.*`(根由节点自己声明,见 harness/node/rpc.ts)。所以这里写进去
//   一条路径,不等于那条路径从此可读 —— 节点拒了照样是「打不开」,这是对的。
//
// ⚠️ 只收绝对路径。相对路径进来会在界面上和项目内文件长得一模一样,而点下去读的是另一个根。

import { editorExternalKey } from '../editor-local-keys'

/**
 * 一个项目最多记几条。
 *
 * 20 是照着「这块地方是一张便签,不是一条时间线」定的:超过一屏就得滚,而滚起来的清单
 * 和"回对话里翻"没有区别。丢最老的 —— 真要找很久以前那个文件,对话还在。
 */
export const EXTERNAL_MAX = 20

function read(projectId: string): string[] {
  if (!projectId) return []
  try {
    const raw = localStorage.getItem(editorExternalKey(projectId))
    if (!raw) return []
    const v: unknown = JSON.parse(raw)
    // 整条判废而不是逐项过滤:这一格是我们自己写的,形状不对说明有别的东西在动它,
    // 那时候"挑能用的留下"是拿一个不知道来历的表当真。
    return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.startsWith('/')) ? (v as string[]) : []
  } catch {
    return []
  }
}

function write(projectId: string, list: string[]): string[] {
  try {
    localStorage.setItem(editorExternalKey(projectId), JSON.stringify(list))
  } catch {
    /* 存不进去不该连累这一次打开 —— 表没了而已,文件照样开着 */
  }
  return list
}

/** 这个项目记下的那些外部文件,**新的在前**。 */
export function listExternalFiles(projectId: string): string[] {
  return read(projectId)
}

/**
 * 记一笔。已经在表里的会被提到最前(反复看的那个不该被挤掉),返回**新的整张表**。
 *
 * ⚠️ 返回整表而不是 void:调用方要拿它直接 `setState`。写完再读一次的话,
 *    localStorage 写失败时界面会悄悄退回旧表 —— 文件开着、清单里却没有它。
 */
export function noteExternalFile(projectId: string, abs: string): string[] {
  if (!projectId || typeof abs !== 'string' || !abs.startsWith('/')) return read(projectId)
  const next = [abs, ...read(projectId).filter((p) => p !== abs)].slice(0, EXTERNAL_MAX)
  return write(projectId, next)
}

/** 划掉一条(看完了,不想它一直占着)。返回新的整张表,理由同上。 */
export function forgetExternalFile(projectId: string, abs: string): string[] {
  if (!projectId) return []
  return write(
    projectId,
    read(projectId).filter((p) => p !== abs)
  )
}

/** `/a/b/c.md` → `c.md`。路径属于**那台机器**,一律按 `/` 切(远程项目是 Linux)。 */
export function baseOf(abs: string): string {
  const at = abs.lastIndexOf('/')
  return at < 0 ? abs : abs.slice(at + 1)
}

/** `/a/b/c.md` → `/a/b`;顶层的 `/c.md` → `/`。 */
export function dirOf(abs: string): string {
  const at = abs.lastIndexOf('/')
  return at <= 0 ? '/' : abs.slice(0, at)
}

/**
 * 画在文件名后面那一小截暗字:父目录的**末 `segs` 级**,截过的话带一个 `…/` 明示。
 *
 * ⚠️ 为什么不把整条目录交给 CSS 去截:`text-overflow: ellipsis` 从**尾部**截,而尾部
 *    (`…/memory`)正是区分两个同名文件的那一截 —— 截掉它剩下的是
 *    `/home/vmuser/.clau…`,每一行都长得一样。那不是"画少了",是画了一条会被误读的路径。
 *    整条路径在行的 `title` 里,要确认随时能看。
 */
export function dirHint(abs: string, segs = 2): string {
  const dir = dirOf(abs)
  if (dir === '/') return '/'
  const parts = dir.split('/').filter(Boolean)
  return parts.length <= segs ? dir : `…/${parts.slice(-segs).join('/')}`
}
