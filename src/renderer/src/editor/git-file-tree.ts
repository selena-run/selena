// 改动列表的**树状视图**:从一串 GitStatusFile 建目录树,再摊平成"屏幕上看得见的那几行"。
// **纯函数,零 React 依赖** —— 折叠语义、单链压缩、排序这几条都能单测(见 git-file-tree.test.ts)。
//
// ## 为什么是「树 + 派生扁平表」,而不是嵌套渲染
//
// 和 magit 那边同一个理由(见 magit-tree.ts 的头注释):键盘 ↑↓、滚到可视区、"下一行是谁"
// 全部只跟**一张扁平的可见行表**打交道。嵌套渲染下这些答案要爬树,而爬树的结果和折叠状态
// 耦合,每加一种行都要再写一遍。
//
// ⚠️ 这里**不复用** magit-tree:那棵树的深度是固定的语义层级(group/file/hunk/hunkline),
//    这棵树的深度是**路径段数**,而且要做单链压缩。硬凑成一个的话两边都得带一堆
//    "如果是文件树就……"的分支。
//
// ## 目录行的 `path` 就是 pathspec
//
// 目录级的「＋ 全部暂存」「↺ 全部撤销」直接把 `path` 交给 `git add -- <path>` /
// 逐个文件 discard(理由见 git.tsx 里 dirRow 那段注释),所以 `path` **不带尾斜杠**、
// 是项目相对路径 —— 主进程的 safeRelPath 只放行这种。

import type { GitStatusFile } from '../../../shared/git'

/** 一个目录行。压缩过单链的话 `label` 是 `applications/monitoring` 这样的一串。 */
export type GitTreeDir = {
  kind: 'dir'
  /** 项目相对路径,不带尾斜杠 —— 目录级操作的 pathspec 就是它,也是折叠状态的键。 */
  path: string
  /** 这一行显示的字(压缩后可能含 `/`)。 */
  label: string
  /** 这棵子树里一共几个文件行 —— 目录行右侧那个计数。 */
  count: number
  /** 这棵子树里的全部文件(含子孙),按显示顺序。目录级操作和右键菜单要的就是它。 */
  files: GitStatusFile[]
  children: GitTreeNode[]
}

/** 一个文件行。`file` 原样带着,行的渲染/选中判断全走它(和扁平视图同一份数据)。 */
export type GitTreeFile = { kind: 'file'; file: GitStatusFile }

export type GitTreeNode = GitTreeDir | GitTreeFile

/** 摊平之后的一行:缩进层级在这儿算,不存进节点里(压缩会让节点的层级变,存了就有两份真相)。 */
export type GitTreeRow = { node: GitTreeNode; depth: number }

/** 建树时的中间态 —— 子目录用 Map 存,保住"先来后到"之外还能按名字查。 */
type Building = { dirs: Map<string, Building>; files: GitStatusFile[]; path: string }

const mkBuilding = (path: string): Building => ({ dirs: new Map(), files: [], path })

/**
 * 这一条在树里挂到哪几段目录下、显示成什么名字。
 *
 * ⚠️ 未跟踪的**整个目录**(`isDir`,`path` 带尾斜杠)当**叶子**处理:它在 git 眼里就是一条
 *    (`git status` 不带 `-uall` 时折出来的),点开也读不出内容(fs.read 会 EISDIR)。
 *    所以尾斜杠先去掉,末段当"文件名",前面的段照常当目录 —— 否则它会变成一个空目录行,
 *    而那个目录行点开里面什么都没有。
 */
function segmentsOf(f: GitStatusFile): { dirs: string[]; name: string } {
  const p = f.path.endsWith('/') ? f.path.slice(0, -1) : f.path
  const parts = p.split('/').filter((s) => s !== '')
  // 路径里没有斜杠(仓库根下的文件)—— dirs 为空,直接是顶层的一行。
  const name = parts.length > 0 ? parts[parts.length - 1] : p
  return { dirs: parts.slice(0, -1), name }
}

/**
 * 文件行的显示名(= 树里那一段)。渲染和排序共用,免得两处各切一次路径。
 *
 * ⚠️ 未跟踪的整个目录**带回尾斜杠**:那一行是叶子,不带斜杠的话它和一个同名文件在屏幕上
 *    长得一模一样,而点它的后果差得很远(整个目录 vs 一个文件)。扁平视图里也是这个样子 ——
 *    `baseName('src/junk/')` 切出来是空串,于是它退回整串路径(见 ui-shared)。
 */
export function treeFileName(f: GitStatusFile): string {
  const { name } = segmentsOf(f)
  return f.isDir === true ? `${name}/` : name
}

/**
 * 建目录树。
 *
 * `compact`(默认开)= VSCode 的 compact folders:一条只有一个子目录、自己没有文件的目录链
 * 合成一行。实测(比稿页自己量的)这份数据里只省一行 ——
 * 真正的收益是**缩进少一层**,每个文件行的名字多 11px 可用宽。
 *
 * 顺序:同一层里**目录在前、文件在后**,各自按 localeCompare。⚠️ 不保留 `git status` 的原序:
 * 那个序是按路径全串排的,压缩之后一层里既有目录又有文件,原序看着就是乱的。
 */
export function buildFileTree(files: readonly GitStatusFile[], opts?: { compact?: boolean }): GitTreeNode[] {
  const compact = opts?.compact !== false
  const root = mkBuilding('')
  for (const f of files) {
    const { dirs } = segmentsOf(f)
    let cur = root
    for (const seg of dirs) {
      const path = cur.path === '' ? seg : `${cur.path}/${seg}`
      let next = cur.dirs.get(seg)
      if (!next) {
        next = mkBuilding(path)
        cur.dirs.set(seg, next)
      }
      cur = next
    }
    cur.files.push(f)
  }
  return childrenOf(root, compact)
}

function childrenOf(b: Building, compact: boolean): GitTreeNode[] {
  const dirs: GitTreeDir[] = []
  for (const [seg, sub] of b.dirs) dirs.push(dirNode(seg, sub, compact))
  dirs.sort((a, z) => a.label.localeCompare(z.label))
  const files: GitTreeFile[] = b.files.map((file) => ({ kind: 'file', file }))
  files.sort((a, z) => treeFileName(a.file).localeCompare(treeFileName(z.file)))
  return [...dirs, ...files]
}

function dirNode(seg: string, b: Building, compact: boolean): GitTreeDir {
  let label = seg
  let cur = b
  // 单链压缩:自己没有文件、且只有一个子目录 —— 那一层单独占一行没有信息量。
  // ⚠️ 一层一层往下吃,不是只吃一层:`a/b/c/x.ts` 要压成一行 `a/b/c`。
  while (compact && cur.files.length === 0 && cur.dirs.size === 1) {
    const [childSeg, child] = [...cur.dirs][0]
    label = `${label}/${childSeg}`
    cur = child
  }
  const children = childrenOf(cur, compact)
  const files = collectFiles(children)
  return { kind: 'dir', path: cur.path, label, count: files.length, files, children }
}

function collectFiles(nodes: readonly GitTreeNode[]): GitStatusFile[] {
  const out: GitStatusFile[] = []
  for (const n of nodes) {
    if (n.kind === 'file') out.push(n.file)
    else out.push(...n.files)
  }
  return out
}

/**
 * 摊平成屏幕上那几行:折起来的目录,它的子孙一行都不出。
 *
 * `collapsed` 里放的是目录的 `path`。⚠️ 判据是**这个目录自己在不在集合里**,不是"祖先里有没有
 * 被折的" —— 后者要爬祖先链,而折叠是逐层的:折了 `a` 再展开 `a/b`,`a/b` 也不该冒出来。
 * 这里靠"折了就不往下递归"天然做到。
 */
export function flattenVisible(nodes: readonly GitTreeNode[], collapsed: ReadonlySet<string>): GitTreeRow[] {
  const out: GitTreeRow[] = []
  const walk = (list: readonly GitTreeNode[], depth: number): void => {
    for (const node of list) {
      out.push({ node, depth })
      if (node.kind === 'dir' && !collapsed.has(node.path)) walk(node.children, depth + 1)
    }
  }
  walk(nodes, 0)
  return out
}

/**
 * 某个文件在树里的**全部祖先目录**(自上而下)—— 切视图 / 用键盘选到一行时要把它们展开,
 * 否则"选中了但看不见"。
 *
 * ⚠️ 必须从**树**里找,不能拿 `path.split('/')` 硬拼:压缩过的目录行的 path 是链尾
 * (`applications/monitoring`),而 `applications` 这一段根本不存在于任何一行 ——
 * 拼出来的祖先里有一半是不存在的键,从 collapsed 里删它们等于什么也没删。
 */
export function ancestorDirs(nodes: readonly GitTreeNode[], filePath: string): string[] {
  const found: string[] = []
  const walk = (list: readonly GitTreeNode[], trail: string[]): boolean => {
    for (const node of list) {
      if (node.kind === 'file') {
        if (node.file.path === filePath) {
          found.push(...trail)
          return true
        }
        continue
      }
      if (walk(node.children, [...trail, node.path])) return true
    }
    return false
  }
  walk(nodes, [])
  return found
}

/** 这一行(不管是目录还是文件)的父目录 path;顶层的一行给 null。 */
export function parentOf(rows: readonly GitTreeRow[], at: number): string | null {
  const depth = rows[at]?.depth ?? 0
  if (depth === 0) return null
  for (let i = at - 1; i >= 0; i--) {
    const r = rows[i]
    if (r.depth === depth - 1 && r.node.kind === 'dir') return r.node.path
  }
  return null
}
