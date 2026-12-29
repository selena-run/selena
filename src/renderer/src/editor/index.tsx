/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
// The 代码 tab's editor domain — file tree, search, Monaco code/diff editors, the
// integrated terminal (xterm), and the full 代码库管理 (Git) panel. Extracted from
// App.tsx (P3-16) and lazy-loaded (P3-15) so Monaco + xterm leave the main bundle.
// The heavy pieces live in sibling modules (./terminal, ./monaco-views, ./git,
// ./git-graph) so parallel work touches smaller files; this shell keeps the file
// tree, search panel, and the EditorPane that wires them together.
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { startSashDrag } from '../sash'
import { isActivateKey } from '../activate-key'
import { useIconTheme } from '../icons'
import {
  baseName,
  boundKeyLabel,
  dirName,
  eventSignature,
  formatSignature,
  kbRef,
  MarkdownView,
  menuNavKeyDown,
  PopoverPortal,
  useDocRegion
} from '../ui-shared'
import { DocCommentLayer } from '../doc-comment'
import { useDocKeys } from '../doc-keys'
import { useArrival, useSegIndicator } from '../motion'
import { takeArg, takeOptionalArg } from '../prefix-arg'
// md 预览工具条上那两颗 ←→(跳转环)。自己一个文件是因为它要用 glyphs.tsx,而 glyphs 反过来
// import 了 ui-shared —— 见 jump-nav.tsx 的文件头。
import { JumpNav, type JumpNavProps } from '../jump-nav'
import {
  IconEyeGlyph,
  IconCodeGlyph,
  IconPopoutGlyph,
  IconDiffGlyph,
  IconHistoryGlyph,
  IconSaveGlyph,
  IconRefreshGlyph,
  IconChatGlyph,
  IconEditModeGlyph
} from '../glyphs'
import { fmtBytes, READ_CAP, type FsEntry, type FsImage, type FsReadResult, type SearchHit } from '../../../shared/fs'
import type { VerifyState } from '../../../shared/verify'
// 「这个后缀该怎么看」**只有这一张表**,手机端那一屏读的是同一个纯函数(见 shared/file-kind.ts)。
import { fileKind, hasSource, isCsvPath, type FileKind } from '../../../shared/file-kind'
import { isContiguousMatch } from '../../../shared/path-match'
import type { GitCommand } from '../../../shared/store'
import { toProjectPath, toRepoPath } from '../../../shared/git'
import { listNavKey, moveRowCursor, pageRowIndex, type ListNav } from '../list-nav'
import { pageScreenDir, pageSpan, useEmacsPaging } from '../emacs-scroll'
// 文件树的一行拖进输入框 = 把这个文件挂成下一轮的附件。约定和收下端都在这份模块里。
import { absFilePath, startFileDrag } from '../file-drag'
import { useKeymap } from '../use-keymap'
import { focusHomeless, leavePanel } from '../focus-return'
import { message } from '../echo'
import { CANCEL_LEVEL, useCancelable } from '../cancel-stack'
import { isTypingTarget } from '../typing-heartbeat'
import { useDismiss } from '../use-dismiss'
import { TerminalPanel } from './terminal'
import { CodeEditor, DiffView } from './monaco-views'
import type { SaveTarget } from './save-report'
import { useSaveOnUnmount } from './save-on-unmount'
import type { OpenDoc } from '../write-file'
import { GitChangesPanel, GitPane, type GitSel } from './git'
import { usePreviewPaper } from './preview-paper'
import { PreviewThemeButton, usePreviewTheme } from './preview-theme'
import { useWheelZoom, ZoomBadge } from './preview-zoom'
import { DOC_FULL_CLASS, DocFullscreenButton, useDocFullscreen } from './doc-fullscreen'
import { ImageView } from './image-view'
import { CsvView } from './csv-view'
import { docLookAttrs, useHtmlDocBridge, type DocLook } from './html-doc-bridge'
// magit 不在这个文件里挂载(在 editor/magit-overlay.tsx + App 根,单独一个 lazy chunk)。
import { ProjectScopeProvider, useProjectFs, useProjectGit } from './project-scope'
import { editorExpandedKey, editorFileKey } from '../editor-local-keys'
import { baseOf, dirHint, forgetExternalFile, listExternalFiles, noteExternalFile } from './external-files'

function TreeChevron({ open }: { open: boolean }) {
  return (
    <svg
      className={`ftree__chevron${open ? ' is-open' : ''}`}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      {/* 线宽 1(全应用的图标画法,见 ui-shared 的 `Svg` 注释);1.4 在两档 DPR 上都留半透明边 */}
      <path d="M6 4.5l3.5 3.5L6 11.5" fill="none" stroke="currentColor" strokeWidth={1} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Inline name editor for tree create/rename (Enter/blur commits, Esc cancels). */
function TreeEditInput({
  defaultValue,
  onSubmit,
  onCancel
}: {
  defaultValue: string
  onSubmit: (name: string) => void
  onCancel: () => void
}) {
  // 就地改名进取消链(INLINE 层)。**挂载 = 正在改名**,所以恒返回 true。
  useCancelable(CANCEL_LEVEL.INLINE, () => {
    onCancel()
    return true
  })
  return (
    <input
      className="ftree__edit"
      autoFocus
      defaultValue={defaultValue}
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // 组字中的 ⏎ 是上屏,不是提交(中文名字打到一半会被当成改完了)。
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) onSubmit(e.currentTarget.value)
        // Escape 走取消链(见下面的 useCancelable)—— 这个组件**挂载 = 正在改名**。
      }}
      onBlur={(e) => onSubmit(e.currentTarget.value)}
    />
  )
}

/**
 * 文件状态色 —— 树行的文件名与状态字母都吃这一套,**和 SCM 面板的 badge 是同一套**
 * (`styles.css` 的 `--git-*`,那里有取值理由与实测对比度)。
 *
 * 原先这里是 6 个硬编码值(`#d29922` / `#3fb950` / `#e05661` / `#3f8cff`),三个问题:
 *   ① 那**整套就是 GitHub 暗色主题的调色板**,在白底上是 2.52–3.70 —— 而文件名是要读的
 *      正文文字(WCAG 1.4.3 要 4.5:1),浅色主题下这棵树本来就读不清;
 *   ② 浅色主题下树里的绿和 SCM 面板的绿完全不是一个绿(面板走 token,树走这里);
 *   ③ `A`(新增)和 `U`(未跟踪)是同一个值,颜色这一路编码等于白给。
 * 改成读 CSS 变量之后,两处只有一个出处,而且跟着主题翻。
 */
const GIT_TREE_COLORS: Record<string, string> = {
  M: 'var(--git-m)',
  A: 'var(--git-a)',
  U: 'var(--git-u)',
  D: 'var(--git-d)',
  R: 'var(--git-r)',
  // `C`(复制)刻意与 `D` 同色:git 只在显式打开 copy detection 时才报 C,默认不开。
  C: 'var(--git-d)'
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** A lazily-expanding, VSCode-style file tree rooted at `dir`. Expansion is CONTROLLED
 *  (single Set in EditorPane, persisted + programmable for reveal/create); rows carry
 *  git-status tints, a context menu, and the inline create/rename editor. */
/**
 * 树只需要「列一个目录」这一个能力。
 *
 * ★ 为什么是**注入**的,不是树自己 `useProjectFs()`:现在有两棵树喂不同的根 —— 项目树喂项目
 *   根,「验证」那一档喂宿主上的验证镜像(`window.api.verify`)。让树自己从 context 里取,第二棵
 *   树就会静默落回项目根:画出来是一棵**看着很正常、内容全错**的树,没有任何报错。
 */
interface TreeFs {
  list: (path: string) => Promise<FsEntry[]>
}

function FileTree({
  dir,
  depth,
  selected,
  refreshKey,
  expanded,
  gitMap,
  edit,
  cut,
  projectDir,
  fs,
  onToggle,
  onOpen,
  onMenu,
  onEditSubmit,
  onEditCancel
}: {
  dir: string
  depth: number
  selected: string | null
  refreshKey: number
  expanded: Set<string>
  gitMap: Map<string, string>
  edit: TreeEdit | null
  /** Path with a pending 剪切 — dimmed, like VSCode, so 剪切 doesn't look like a no-op. */
  cut: string | null
  /** 项目的绝对根 —— 只用来把行上的相对路径拼成绝对路径,好拖进输入框(见 file-drag.ts)。
   *  '' 时那些行拖不动(startFileDrag 会返回 false,dragstart 就地取消)。 */
  projectDir: string
  /** 这棵树读哪个根 —— 见 {@link TreeFs}。 */
  fs: TreeFs
  onToggle: (rel: string) => void
  onOpen: (rel: string) => void
  onMenu: (rel: string, isDir: boolean, x: number, y: number) => void
  onEditSubmit: (name: string) => void
  onEditCancel: () => void
}) {
  const [entries, setEntries] = useState<FsEntry[] | null>(null)
  const iconTheme = useIconTheme()
  useEffect(() => {
    let alive = true
    void fs
      .list(dir)
      .then((e) => {
        if (alive) setEntries(e)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
    // `fs` 进依赖表:换根(项目树 ⇄ 验证镜像)必须重列。两边都是 useMemo 出来的稳定引用,
    // 所以这一格不会每帧变。
  }, [dir, refreshKey, fs])
  if (!entries) return null
  // Indent one level (12px) per depth; the fixed chevron column keeps icons aligned.
  const indent = 6 + depth * 12
  const creatingHere = edit && edit.mode !== 'rename' && edit.parent === dir
  return (
    // 无障碍(U6):树的语义(tree / group / treeitem)。**只补语义,不动 tabIndex 也不加按键处理**:
    // 项目树的键盘光标就是焦点本身,由外层 `.editor__tree-files` 的 onTreeKeyDown 统一路由
    // (n/p/⏎/→←…,按 `.ftree__row[data-rel]` 认行)。行上再接一份 ⏎ 会和那边各触发一次 ——
    // 文件夹行上就是「展开又折回去」。`li` 给 role="none",否则 tree 和 treeitem 之间夹着一层 listitem。
    <ul className="ftree" role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? '文件' : undefined}>
      {creatingHere && (
        <li role="none">
          <div className="ftree__row" style={{ paddingLeft: indent }}>
            <span className="ftree__chevron ftree__chevron--spacer" aria-hidden="true" />
            {edit.mode === 'create-dir' ? iconTheme.folder('文件夹', false) : iconTheme.file('文件')}
            <TreeEditInput defaultValue="" onSubmit={onEditSubmit} onCancel={onEditCancel} />
          </div>
        </li>
      )}
      {entries.map((e) => {
        const rel = dir === '.' ? e.name : `${dir}/${e.name}`
        const renaming = edit?.mode === 'rename' && edit.rel === rel
        if (e.type === 'dir') {
          const open = expanded.has(rel)
          return (
            <li key={rel} role="none">
              <div
                className={`ftree__row ftree__row--dir${cut === rel ? ' is-cut' : ''}`}
                style={{ paddingLeft: indent }}
                title={e.name}
                data-rel={rel}
                role="treeitem"
                aria-level={depth + 1}
                aria-expanded={open}
                // 键盘光标就是**焦点本身**(见 EditorPaneInner 里 .editor__tree 的 onKeyDown)。
                // 树是递归 + 每层各自异步加载的,JS 这边没有一张"当前可见的行"的表 —— 而 DOM
                // 顺序恰恰就是眼睛看到的顺序。tabIndex=-1:能被 focus(),但不进 Tab 序列
                // (一棵几百行的树全进 Tab 序列,Tab 就再也走不出这一列了)。
                tabIndex={-1}
                onClick={() => {
                  if (!renaming) onToggle(rel)
                }}
                onContextMenu={(ev) => {
                  ev.preventDefault()
                  ev.stopPropagation()
                  onMenu(rel, true, ev.clientX, ev.clientY)
                }}
              >
                <TreeChevron open={open} />
                {iconTheme.folder(e.name, open)}
                {renaming ? (
                  <TreeEditInput defaultValue={e.name} onSubmit={onEditSubmit} onCancel={onEditCancel} />
                ) : (
                  <span className="ftree__name">{e.name}</span>
                )}
              </div>
              {open && (
                <FileTree
                  dir={rel}
                  depth={depth + 1}
                  selected={selected}
                  refreshKey={refreshKey}
                  expanded={expanded}
                  gitMap={gitMap}
                  edit={edit}
                  cut={cut}
                  projectDir={projectDir}
                  fs={fs}
                  onToggle={onToggle}
                  onOpen={onOpen}
                  onMenu={onMenu}
                  onEditSubmit={onEditSubmit}
                  onEditCancel={onEditCancel}
                />
              )}
            </li>
          )
        }
        const g = gitMap.get(rel)
        return (
          <li key={rel} role="none">
            <div
              className={`ftree__row${selected === rel ? ' is-selected' : ''}${cut === rel ? ' is-cut' : ''}`}
              style={{ paddingLeft: indent }}
              title={e.size !== undefined ? `${e.name} · ${fmtSize(e.size)}` : e.name}
              data-rel={rel}
              role="treeitem"
              aria-level={depth + 1}
              aria-selected={selected === rel}
              tabIndex={-1}
              // 拖一个文件到输入框 = 把它挂成这一轮的附件(2026-08-19)。**只有文件行能拖** ——
              // 文件夹拖过去只会换回一句「是个文件夹,拖里面的文件试试」,那不如拖不动。
              // 改名输入框开着时也不拖:那时人在打字,拖起来的会是那一行而不是文本选区。
              draggable={!renaming}
              onDragStart={(ev) => {
                if (!startFileDrag(ev.dataTransfer, [absFilePath(rel, projectDir)])) ev.preventDefault()
              }}
              onClick={() => {
                if (!renaming) onOpen(rel)
              }}
              onContextMenu={(ev) => {
                ev.preventDefault()
                ev.stopPropagation()
                onMenu(rel, false, ev.clientX, ev.clientY)
              }}
            >
              <span className="ftree__chevron ftree__chevron--spacer" aria-hidden="true" />
              {iconTheme.file(e.name)}
              {renaming ? (
                <TreeEditInput defaultValue={e.name} onSubmit={onEditSubmit} onCancel={onEditCancel} />
              ) : (
                <>
                  <span className="ftree__name" style={g ? { color: GIT_TREE_COLORS[g] } : undefined}>
                    {e.name}
                  </span>
                  {g && (
                    <span className="ftree__gitbadge" style={{ color: GIT_TREE_COLORS[g] }} aria-hidden="true">
                      {g}
                    </span>
                  )}
                </>
              )}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

/** One node of the FILTERED tree (built from flat paths, so it carries its own children
 *  rather than reading the disk). */
interface FilterNode {
  name: string
  /** Project-relative path — the same currency the tree menu / openFile speak. */
  rel: string
  dir: boolean
  children: FilterNode[]
}

/** Flat project-relative paths (`fs.findFiles`) → the tree that contains exactly them and
 *  their ancestor folders. Alphabetical, dirs first — the same order `fs:list` returns, so
 *  the filtered tree reads like the real one rather than like a ranked result list. */
function buildFilterTree(paths: string[]): FilterNode[] {
  const roots: FilterNode[] = []
  const byRel = new Map<string, FilterNode>()
  for (const p of paths) {
    const parts = p.split('/')
    let level = roots
    let prefix = ''
    for (let i = 0; i < parts.length; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]
      let node = byRel.get(prefix)
      if (!node) {
        node = { name: parts[i], rel: prefix, dir: i < parts.length - 1, children: [] }
        byRel.set(prefix, node)
        level.push(node)
      }
      level = node.children
    }
  }
  const sort = (list: FilterNode[]): void => {
    list.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
    for (const n of list) sort(n.children)
  }
  sort(roots)
  return roots
}

/**
 * The tree while the filter box has something in it: only matching files, with their
 * parent folders, all expanded.
 *
 * Deliberately NOT FileTree with a filter prop. That one is lazy (one `fs:list` per
 * expanded folder) and its expansion is the pane's persisted `expanded` set — exactly
 * backwards for a filter, where the whole point is "show me the hits without clicking
 * anything", and where a temporary query must not rewrite the state the 文件 mode goes
 * back to. Collapsing here is local and thrown away on the next query.
 */
function FilteredTree({
  paths,
  selected,
  gitMap,
  projectDir,
  onOpen,
  onMenu
}: {
  paths: string[]
  selected: string | null
  gitMap: Map<string, string>
  /** 同 FileTree 的那条:拼绝对路径用,拖进输入框靠它。 */
  projectDir: string
  onOpen: (rel: string) => void
  onMenu: (rel: string, isDir: boolean, x: number, y: number) => void
}) {
  const iconTheme = useIconTheme()
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const nodes = useMemo(() => buildFilterTree(paths), [paths])
  // A new result set is a new question — re-expand everything rather than carry over folds
  // the user made against the previous query. 渲染当场就清,不放进 effect:过滤框里按的 ⏎ 会在结果画出来的
  // 那一刻去数行(见 whenFiltered),那时还折着的话,要开的文件不在里面。
  const [foldsOf, setFoldsOf] = useState(paths)
  if (foldsOf !== paths) {
    setFoldsOf(paths)
    setCollapsed(new Set())
  }
  // 无障碍(U6):语义同 FileTree —— 也挂在 `.editor__tree-files` 那层键盘路由下面(行上有
  // `data-rel` + tabIndex),所以同样只补 role,不在行上另接按键。⏎ / →← 走的是行自己的 onClick,
  // 折的是这里的本地 `collapsed`,不碰 FileTree 那份持久化的展开集。
  const render = (list: FilterNode[], depth: number): React.JSX.Element => (
    <ul className="ftree" role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? '过滤结果' : undefined}>
      {list.map((n) => {
        const indent = 6 + depth * 12
        if (n.dir) {
          const open = !collapsed.has(n.rel)
          return (
            <li key={n.rel} role="none">
              <div
                className="ftree__row ftree__row--dir"
                style={{ paddingLeft: indent }}
                title={n.rel}
                data-rel={n.rel}
                role="treeitem"
                aria-level={depth + 1}
                aria-expanded={open}
                tabIndex={-1}
                onClick={() =>
                  setCollapsed((prev) => {
                    const next = new Set(prev)
                    if (open) next.add(n.rel)
                    else next.delete(n.rel)
                    return next
                  })
                }
                onContextMenu={(ev) => {
                  ev.preventDefault()
                  ev.stopPropagation()
                  onMenu(n.rel, true, ev.clientX, ev.clientY)
                }}
              >
                <TreeChevron open={open} />
                {iconTheme.folder(n.name, open)}
                <span className="ftree__name">{n.name}</span>
              </div>
              {open && render(n.children, depth + 1)}
            </li>
          )
        }
        const g = gitMap.get(n.rel)
        return (
          <li key={n.rel} role="none">
            <div
              className={`ftree__row${selected === n.rel ? ' is-selected' : ''}`}
              style={{ paddingLeft: indent }}
              title={n.rel}
              data-rel={n.rel}
              role="treeitem"
              aria-level={depth + 1}
              aria-selected={selected === n.rel}
              tabIndex={-1}
              // 同 FileTree 的文件行:拖进输入框 = 挂成这一轮的附件。
              draggable
              onDragStart={(ev) => {
                if (!startFileDrag(ev.dataTransfer, [absFilePath(n.rel, projectDir)])) ev.preventDefault()
              }}
              onClick={() => onOpen(n.rel)}
              onContextMenu={(ev) => {
                ev.preventDefault()
                ev.stopPropagation()
                onMenu(n.rel, false, ev.clientX, ev.clientY)
              }}
            >
              <span className="ftree__chevron ftree__chevron--spacer" aria-hidden="true" />
              {iconTheme.file(n.name)}
              <span className="ftree__name" style={g ? { color: GIT_TREE_COLORS[g] } : undefined}>
                {n.name}
              </span>
              {g && (
                <span className="ftree__gitbadge" style={{ color: GIT_TREE_COLORS[g] }} aria-hidden="true">
                  {g}
                </span>
              )}
            </div>
          </li>
        )
      })}
    </ul>
  )
  return render(nodes, 0)
}

/**
 * 「外部」—— 项目根**之外**、在这个项目里打开过的那些文件。表住在 editor/external-files.ts。
 *
 * ★ 为什么是文件树里的一个**虚拟节点**,不是第四/第五档:
 *   · 那排档位在 180px 最窄宽下四档就已经挤了(见下面「验证」那颗按钮的注释),而这一格
 *     多数时候是空的 —— 为一个空集合常占一档不划算;
 *   · 它要解决的问题是「看完找不回去」,所以得长在**人找文件的地方**,而不是另一个要先想起来
 *     去点的档。
 *
 * ⚠️ 行上**不挂 `data-rel`**,这是刻意的。外面那层 `.editor__tree-files` 挂着
 *    `data-focus-region="filetree"` + `onTreeKeyDown`,那套键盘层按 `data-rel` 认行,而且带着
 *    d(删除)、R(改名)、⌃V(粘贴)—— 全是这几行做不到的事。挂了的话,在一条
 *    `/etc/hosts` 上按 d,删的是**项目里**同名的那个文件(同「验证」那一档不复用这层的理由)。
 *    代价如实记着:这几行走不了 n/p,只能点。
 */
function ExternalNode({
  paths,
  open,
  selected,
  onToggle,
  onOpen,
  onForget
}: {
  paths: string[]
  open: boolean
  /** 当前打开的那个文件(绝对路径时才可能命中这里)。 */
  selected: string | null
  onToggle: () => void
  onOpen: (abs: string) => void
  onForget: (abs: string) => void
}): React.JSX.Element {
  const iconTheme = useIconTheme()
  return (
    <ul className="ftree">
      <li>
        {/* 无障碍(U6):这几行**刻意不在**上面那层键盘路由里(头注:不挂 data-rel),于是
            既点得动、键盘又够不着 —— 这种才自己补 role="button" + tabIndex={0} + ⏎/空格。
            按键 stopPropagation:不让这一记再冒到 `.editor__tree-files` 的 onTreeKeyDown 上。 */}
        <div
          className="ftree__row ftree__row--dir"
          style={{ paddingLeft: 6 }}
          title="这个项目里打开过的、项目根之外的文件。只是一张便签 —— 能不能读到由主进程判。"
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={onToggle}
          onKeyDown={(ev) => {
            if (!isActivateKey(ev)) return
            ev.preventDefault()
            ev.stopPropagation()
            onToggle()
          }}
        >
          <TreeChevron open={open} />
          {iconTheme.folder('外部', open)}
          <span className="ftree__name">外部</span>
        </div>
        {open && (
          <ul className="ftree">
            {paths.map((abs) => (
              <li key={abs}>
                <div
                  className={`ftree__row${selected === abs ? ' is-selected' : ''}`}
                  style={{ paddingLeft: 18 }}
                  /* 整条绝对路径在 title 里。行上只画得下名字 + 末两级目录(dirHint),
                     因为两个不同目录下的同名文件,光有名字是看不出区别的。 */
                  title={abs}
                  role="button"
                  tabIndex={0}
                  // 显式名字:按内容算会把末两级目录和里面那颗 × 的说明一起拼进来。
                  aria-label={`打开 ${baseOf(abs)}`}
                  onClick={() => onOpen(abs)}
                  onKeyDown={(ev) => {
                    if (!isActivateKey(ev)) return
                    ev.preventDefault()
                    ev.stopPropagation()
                    onOpen(abs)
                  }}
                >
                  <span className="ftree__chevron ftree__chevron--spacer" aria-hidden="true" />
                  {iconTheme.file(baseOf(abs))}
                  <span className="ftree__name">{baseOf(abs)}</span>
                  <span className="ftree__extdir" aria-hidden="true">
                    {dirHint(abs)}
                  </span>
                  <button
                    type="button"
                    className="search__scope-clear ftree__extforget"
                    title="从这张便签上划掉(不动文件本身)"
                    aria-label={`从「外部」里划掉 ${baseOf(abs)}`}
                    onClick={(ev) => {
                      ev.stopPropagation() // 否则这一下同时把它打开了
                      onForget(abs)
                    }}
                  >
                    ×
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </li>
    </ul>
  )
}

/** Project-wide search panel (in the editor's left column). Debounced; VSCode-style
 *  Aa/词/.* toggles; results grouped by file; click a hit to open at that line. */
function SearchPanel({
  scope,
  onClearScope,
  onOpen
}: {
  /** Sub-directory the search is limited to ('' = whole project), set by the tree's
   *  「在此文件夹中搜索」. Shown as a removable chip so the narrowed scope is never invisible. */
  scope: string
  onClearScope: () => void
  onOpen: (path: string, line: number) => void
}) {
  const fs = useProjectFs()
  const [q, setQ] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [regex, setRegex] = useState(false)
  const [hits, setHits] = useState<SearchHit[]>([])
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [ran, setRan] = useState(false)
  useEffect(() => {
    const query = q.trim()
    if (!query) {
      setHits([])
      setRan(false)
      setError('')
      // ⚠️ busy 也要收(B14):上一轮非空 effect 已经置了 busy,而它的 cleanup 取消了计时器、
      //    请求根本没出门 —— 不在这儿收,状态栏就一直挂着「搜索中…」,直到下一次查询回来。
      setBusy(false)
      return
    }
    // 上一次的报错属于上一个查询。状态栏是 `error ? error : busy ? '搜索中…' : …`,不在这里清,
    // 下面 catch 写进去的「搜索失败」会一直盖住新查询的「搜索中…」,直到新回包落地。
    // (顺带:正则写错时 r.error 那句在改正途中也换成「搜索中…」,不再一直挂到下一次回包。)
    setError('')
    setBusy(true)
    // ★ 过期回包一律丢(B6)。cleanup 只 clearTimeout 拦得住「还在去抖」的那次,拦不住**已经
    //   出门**的:50265f11 起主进程的 searchInAsync 途中让出事件循环,两次请求能交错跑完,
    //   回包顺序 ≠ 请求顺序,先打的窄查询(要遍历完全部文件)可能晚于后打的宽查询回来,把新结果
    //   盖掉(2026-11-06 复核拿真 searchInAsync 复现:Linux 沙盒热页缓存下要 ~1GB 文本才翻,
    //   512MB 不翻;现实里靠冷页缓存、4000 文件上限内的大文件、或主进程正忙。远程项目隔着隧道
    //   推测更容易翻,是推断、没量过)。
    //   换查询 / 换开关 / 换范围 / 删空 / 卸载都会先跑这一轮的 cleanup,所以一个本轮的 `stale`
    //   就够,不用另记全局序号。
    //   本机和远程项目(节点 RPC 的 fs.search)走的都是这同一个 `fs:search` invoke,一次请求
    //   一次回包,没有分批推送,所以守这一个 then/catch 就是全部。
    let stale = false
    const t = setTimeout(() => {
      void fs
        .search(query, { caseSensitive, wholeWord, regex, dir: scope || undefined })
        .then((r) => {
          if (stale) return
          setHits(r.hits)
          setTruncated(r.truncated)
          setError(r.error ?? '')
          setBusy(false)
          setRan(true)
        })
        .catch((e: unknown) => {
          if (stale) return
          // 原来这里只 `setBusy(false)`:失败是静默的,状态栏退回**上一次查询**的「N 处匹配」、
          // 列表也还是上一次的命中 —— 看着像这次搜完了。改成说出来、并清掉旧命中。
          setHits([])
          setError(`搜索失败:${e instanceof Error ? e.message : String(e)}`)
          setBusy(false)
        })
    }, 250)
    return () => {
      stale = true
      clearTimeout(t)
    }
    // `fs` 跟着 projectId 换(useProjectFs 按 pid memo);换了项目,上一个项目的回包同样算过期。
  }, [fs, q, caseSensitive, wholeWord, regex, scope])
  // Group hits by file (preserves walk order), VSCode-style.
  const groups = useMemo(() => {
    const m = new Map<string, SearchHit[]>()
    for (const h of hits) {
      const g = m.get(h.path)
      if (g) g.push(h)
      else m.set(h.path, [h])
    }
    return [...m.entries()]
  }, [hits])
  const flags = [
    { key: 'Aa', on: caseSensitive, set: setCaseSensitive, hint: '区分大小写' },
    { key: '词', on: wholeWord, set: setWholeWord, hint: '全词匹配' },
    { key: '.*', on: regex, set: setRegex, hint: '正则表达式' }
  ]
  return (
    <div className="search">
      <div className="search__inputrow">
        <input
          className="search__input"
          type="text"
          placeholder={scope ? `在「${baseName(scope)}」里搜索…` : '在当前项目里搜索…'}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
        />
        <span className="search__flags">
          {flags.map((f) => (
            <button
              key={f.key}
              type="button"
              className={`search__flag${f.on ? ' is-active' : ''}`}
              title={f.hint}
              aria-label={f.hint}
              aria-pressed={f.on}
              onClick={() => f.set((v: boolean) => !v)}
            >
              {f.key}
            </button>
          ))}
        </span>
      </div>
      {scope && (
        <div className="search__scope">
          <span className="search__scope-path" title={scope}>
            只搜 {scope}
          </span>
          <button type="button" className="search__scope-clear" title="搜整个项目" aria-label="搜整个项目" onClick={onClearScope}>
            ×
          </button>
        </div>
      )}
      <div className="search__meta">
        {error ? error : busy ? '搜索中…' : ran ? `${hits.length}${truncated ? '+' : ''} 处匹配` : ''}
      </div>
      <ul className="search__list">
        {groups.map(([path, group]) => (
          <li key={path}>
            <div className="search__file" title={path}>
              <span className="search__file-name">{baseName(path)}</span>
              <span className="search__file-dir">{dirName(path)}</span>
              <span className="search__file-count">{group.length}</span>
            </div>
            <ul className="search__group">
              {group.map((h, i) => (
                <li key={i}>
                  <button
                    className="search__hit"
                    type="button"
                    onClick={() => onOpen(h.path, h.line)}
                    title={`${h.path}:${h.line}`}
                  >
                    <span className="search__hit-line">
                      <em className="search__hit-ln">{h.line}</em>
                      {h.preview}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** What the tree is inline-editing: a rename, or a new file/folder under `parent`.
 *  `from` = 从哪一行叫出来的(光标那一行 / 右键的那一行;点空白处和全局键进来的没有)。 */
type TreeEdit =
  | { mode: 'create-file' | 'create-dir'; parent: string; from?: string }
  | { mode: 'rename'; rel: string }

/** 就地输入框收掉之后,焦点该回哪一行。建在根目录上又没记下光标的,没有行可回。 */
function editOrigin(ed: TreeEdit): string | null {
  if (ed.mode === 'rename') return ed.rel
  return ed.from ?? (ed.parent === '.' ? null : ed.parent)
}

/** All ancestor dirs of a relative path ('a/b/c.txt' → ['a', 'a/b']). */
function ancestorsOf(rel: string): string[] {
  const parts = rel.split('/')
  const out: string[] = []
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'))
  return out
}

// ⚠️ 这儿原来有三条自己的正则(IMAGE_PATH_RE / MARKDOWN_PATH_RE / HTML_PATH_RE),和
// shared/file-kind.ts 那张表逐字重复。2026-08-19 删掉,一律走 `fileKind()` —— 重复那阵子的
// 真实代价是 .pdf:手机端早就画得出来,电脑端却因为这边压根没这个分支而给一屏"二进制,已只读"。

/** 要向主进程换一张 `selena-preview://` 票才看得见的那几种(见 shared/api/fs 的 previewUrl)。
 *  svg 和位图不在里面:svg 用**当前编辑区里的正文**做 data URI(改一个字母立刻看得见,不用先存),
 *  位图走 fs:read-image 的 base64。 */
function needsPreviewSrc(kind: FileKind): boolean {
  return kind === 'html' || kind === 'pdf' || kind === 'video' || kind === 'audio'
}
// How many hits the tree filter asks for. Well above the 「+」popover's 50 (a tree showing
// 50 of 300 matches reads as the whole answer) and well under main's 500 ceiling.
const TREE_FILTER_MAX = 200
/** 「还没读过 / 读的不是文本」的那份读取结果(图片走 readImage,不经 fs.read)。 */
const UNREAD: Pick<FsReadResult, 'truncated' | 'binary' | 'bytes'> = { truncated: false, binary: false, bytes: 0 }
/** 验证树没有 git 角标。模块级常量 = 引用稳定,不会每帧给 FileTree 换一个新 Map。 */
const EMPTY_GIT_MAP: Map<string, string> = new Map()

/*
 * ── Git 界面两套并存 ────────────────────────────────────────────────────────────
 * 鼠标入口(左列那颗 Git、顶部状态条)**只切档,停在经典两栏面板**(这个文件里的 GitChangesPanel);
 * 键盘(`⌥M g s` / M-x)和经典面板上那颗 ⌨ / 「⋯」里那组「交给 magit」叫出 magit —— 它住在
 * App 根上(editor/magit-overlay.tsx),这里只经 `onMagit` 往上打一记。拿鼠标的人要的是点得动的
 * 界面,magit 是纯键盘 buffer。
 *
 * ── `localStorage['selena.gitUi'] === 'classic'` 逃生阀也删过(2026-08-16)────────
 * 它原本是「magit 磨合期某个操作还没实现时」的退路。删的理由是它名不副实:那条退路早就由
 * 鼠标入口提供了(一律停在经典面板),它唯一还在起作用的地方是把键盘那条路一票否决 —— 人按了
 * `⌥M g s` 得到的却是经典面板,而且它刻意不进设置页、不进 PersistedState,设上了就**永远查不出**
 * 为什么按不出 magit(用户 2026-08-16 报的正是这个)。**回归闸**:e2e/magit-leader-probe.mjs
 * 开头故意把那个键设上,而 L3 断言 `⌥M g s` 照样弹出 magit —— 有人把这条规则加回来,L3 当场红。
 */

interface EditorPaneProps {
  active: boolean
  autoSave: boolean
  projectId: string
  /** The project's absolute dir — display only (main is the authority on id→dir), used for
   *  the tree menu's 复制完整路径. '' when unknown: the row then copies the relative path. */
  projectDir: string
  /** 经典面板上那颗 ⌨(和「⋯」里那组「交给 magit」)按下去 —— **唯一的鼠标入口**。
   *  magit 那一层住在 App 根上(见 editor/magit-overlay.tsx),所以这里只能往上打一记。
   *  可选:不给就不画那颗按钮(单测里的挂法;见 GitChangesPanel 那处)。 */
  onMagit?: (menu?: string) => void
  /** 文件树右键菜单的「在新标签页中打开」—— 把这个文件摊到右侧标签条上的一个独立标签,
   *  而不是在这块「代码」tab 里切换选中项(见 App.tsx 的 `openFileAsTab`)。只给文件用,
   *  文件夹右键没有这一项。 */
  onOpenInNewTab?: (rel: string) => void
  /** 反方向的那半桥(P1-10b):工具条上「让 AI 改这个文件」按下去,把当前打开的这个项目内
   *  文件附加到主对话 —— 和「在编辑器打开」(cmdRef)正好反过来。插入/聚焦 composer 的能力
   *  由 App.tsx 独占(setValueSink/attachSink 那组 ref 桥接,只在那儿建),这块面板自己够不着,
   *  所以只往上打一记,同 onMagit / onOpenInNewTab 的路子。只给项目内文件用(`selected` 不以
   *  `/` 开头的那些)—— 外部文件不是这个项目的相对路径,attach 不上。 */
  onSendToChat?: (rel: string) => void
  /** The chat side's imperative「在编辑器打开」bridge (registered while mounted).
   *  `openGit` 把左列切到**经典** SCM 面板 —— 顶部工具条那条状态点下去的落点(App 的
   *  openGitFor);带上 `command` 时再往下递一层交给那块面板执行。
   *  ⚠️ 键盘那条路(前缀键 / M-x)**不走这里** —— 它在 App 的 openGitFor 里就被 openMagitFor
   *  截走了,那正是"叫 magit 不该展开右侧面板"的实现方式。 */
  cmdRef: {
    current: {
      openFile: (path: string, line?: number, endLine?: number, lines?: number[]) => void
      openGit: (command?: GitCommand) => void
      /** 在文件树里就地新建一个文件(⌘N / ⌥M f n)。见 newFileHere。 */
      newFile: () => void
      /** 保存当前文件,并报存的是哪个、有没有东西可存。见实现处的注释。 */
      save: SaveTarget
      /** 此刻开着的那份:复制路径、改名、删掉、交给 AI 看都要它。`root` 只有 Mac 上的验证镜像才有,那里的路径不从项目根写起。 */
      /** 把左列切到**验证**档,并(可选)摊开到某个目录 / 打开某个产物。
       *  `run_on_host` 工具卡上那颗按钮的落点,落点怎么推出来见 renderer/verify-target.ts。 */
      openVerify: (dir?: string, file?: string) => void
      /** 在文件树里摊开并定位到一个**目录**(正文里点了 `e2e/labs/` 这种目录写法)。 */
      revealDir: (rel: string) => void
      /** 在文件树中定位一个文件,焦点落到那一行(⌥M f t / ⌃X ⌃J)。见 revealFileInTree。 */
      revealFile: (rel: string) => void
      /** 把焦点送进左列(⌥M j e)。见 focusTreeColumn。 */
      focusTree: () => void
      /** 收起左列(⌃X 0,焦点在文件树里时)。 */
      collapseTree: () => void
      /** 此刻开着的那份文件,连同没存的改动。没开文件回 null。 */
      doc: () => OpenDoc | null
      /** 一个文件的提交历史(⌃X v l),焦点落到最近那次提交上。 */
      fileHistory: (rel: string) => void
      /** 盘上有东西被**这块面板之外**的人挪走了(helm 的改名 / 移到回收站 / 复制 / 新建)。
       *  `to` 给 null = 没了;`from` 给 null = 只是多了东西,树重列一遍就够。 */
      moved: (from: string | null, to: string | null) => void
    } | null
  }
  /** An open request that arrived before the first mount. 每条命令一种形状 —— 它们都可能
   *  先于挂载到达(第一次点、或者这个面板刚被 LRU 回收)。 */
  pendingOpen: {
    current:
      | { path: string; line?: number; endLine?: number; lines?: number[]; then?: 'reveal' | 'history' }
      | { git: true; command?: GitCommand }
      | { verify: true; dir?: string; file?: string }
      | { revealDir: string }
      | { focusTree: true }
      | null
  }
  /** Reports this pane's disposability to the LRU: a pane with unsaved edits is never
   *  evicted (eviction would silently drop the buffer — see App's cap). */
  onVitals?: (projectId: string, vitals: { dirty: boolean }) => void
  /** md 预览工具条上那两颗 ←→(跳转环的鼠标入口,见 jump-nav.tsx)。环住在 App 里,所以
   *  这一整包从上面递下来 —— 同 onMagit / onOpenInNewTab 的路子。可选:没给就不画。 */
  jump?: JumpNavProps
  /**
   * 「**人**在这块面板里打开了一个文件」(项目相对路径)—— 记进「最近打开」,`⌥M p f` 的
   * 第二档靠它(App.tsx 的 `noteFileOpened`)。
   *
   * 从 `doOpen` 那一个漏斗打出来,而且**只在不是 silent 的时候**(恢复上次那个文件不算人点的)。
   * 表住在 App 里(要落盘、要按项目分格),所以这里只往上打一记,同 onMagit 的路子。
   */
  onFileOpened?: (rel: string) => void
  /**
   * ⌘F 那条查找栏(**只画在 md 预览那一档**,见渲染处的 `.editor__doc`)。
   *
   * 和 jump / onMagit 同一个路子:栏要读 App 里那份全局唯一的 `find` / `findDriver` 状态
   * (同一时刻只有一块容器开着栏),所以节点从上面造好递下来,这块面板只负责**摆在哪儿**。
   * ⚠️ 摆的位置不是审美问题:它必须落在 `data-focus-region="doc"` 里面 —— 整段在 App.tsx
   *    的 `docFindBar` 上。
   */
  findBar?: ReactNode
  /**
   * 这个项目绑的 harness 是不是远程的(执行节点上,不是这台 mac)。
   *
   * 只用来灰掉树右键里「用系统默认应用打开」/「在访达中显示」两行 —— 那两个动作把路径递给
   * **这台机器**的 shell(main/fs-ipc.ts 的 absForShell 对远程项目一律返回 null),远程项目上
   * 点了是静默的空枪:菜单照常点得动,只是什么都没发生,用户会以为自己没点中。
   */
  engineRemote?: boolean
}

/** Publishes the pane's project so everything inside binds its fs/git calls to it —
 *  a component can't read a context its own body provides, hence the split.
 *
 *  `memo`(2026-10-30,optimization-review §4 P2):每个常驻项目一块,App 每渲染一次(流式每帧、
 *  计时每秒)以前都跟着整块重渲(文件树 + Tab 栏)。**memo 只有在 App 递进来的每个 prop 都是
 *  稳定引用时才省得下来** —— 那一侧的写法在 App.tsx 的 `editorCbsFor` / `jumpNav` 上:
 *  回调一律 ref-sink(渲染时钉 ref、身份恒定、调用时转发最新那一版闭包)。往这里加 prop
 *  时同样要稳定,内联箭头 / 对象字面量会让这层 memo 悄悄失效(不报错,只是又变回每帧重渲)。
 *  ⚠️ 已知一处会"晚一拍":保存钮的 title 读的是模块级 `kbRef`(不是 prop),改了保存键位之后
 *     要等这块面板因为自己的原因(dirty 变化、换文件)重渲一次才换上新键名。 */
const EditorPane = memo(function EditorPane(props: EditorPaneProps) {
  return (
    <ProjectScopeProvider value={props.projectId}>
      <EditorPaneInner {...props} />
    </ProjectScopeProvider>
  )
})

function EditorPaneInner({
  active,
  autoSave,
  projectId,
  projectDir,
  onMagit,
  onOpenInNewTab,
  onSendToChat,
  cmdRef,
  pendingOpen: pendingOpenRef,
  onVitals,
  jump,
  onFileOpened,
  findBar,
  engineRemote
}: EditorPaneProps) {
  const fs = useProjectFs()
  const git = useProjectGit()
  const [selected, setSelected] = useState<string | null>(null)
  const [content, setContent] = useState('')
  const [dirty, setDirty] = useState(false)
  // 打开的这份文件**是怎么读回来的**。原先只留一个 `truncated` 布尔 —— 编辑器自己只要知道
  // "别渲染、只读"确实够了,但只读提示和「对比改动」那句话得说清是**太大**还是**二进制**
  // (合成一个布尔,那两句话必然有一半时候在说假话)。见 FsReadResult.binary。
  const [read, setRead] = useState<Pick<FsReadResult, 'truncated' | 'binary' | 'bytes'>>(UNREAD)
  const truncated = read.truncated
  /**
   * 正文此刻装的是**哪个根**下的文件。和 `selected` 同生共死(只在 doOpen 里一起设)。
   *
   * ★ 这一格存在的理由是一条真 bug,不是整洁:`save()` 写的是 `fs.write(selected, …)`,而
   *   `fs` 恒绑项目根。打开验证镜像里的 `e2e/shots/a.png` 之后按一下保存,写进去的是
   *   **项目里**同名的那个文件 —— 一次静默的跨根覆盖。所以 verify 档一律只读,闸有两道:
   *   编辑器 `readOnly`(改不动 ⇒ 永远 dirty 不了)+ `save()` 第一行直接 return。
   */
  const [openSrc, setOpenSrc] = useState<'project' | 'verify'>('project')
  const [docVersion, setDocVersion] = useState(0)
  const [treeKey, setTreeKey] = useState(0)
  // 仓库状态的刷新计数,和 treeKey 分开。一次 commit **只动 `.git`**,工作区一个字节都不变 ——
  // 所以它换不到一个 treeKey,而 Git 面板要是只跟着 treeKey 走,提交完就还挂着刚提交掉的那些
  // 改动(用户报的就是这个)。反过来也不该合并:git 一动就重读整棵树 + 重读打开的文件是白干。
  const [gitKey, setGitKey] = useState(0)
  const [gotoLine, setGotoLine] = useState<number | undefined>(undefined)
  // End of a line span to SELECT on open (a Read's line range); undefined ⇒ just place the
  // caret at gotoLine. Set alongside gotoLine so the reveal effect can select the whole span.
  const [gotoEndLine, setGotoEndLine] = useState<number | undefined>(undefined)
  // 逗号写法(`:37,88`)落下来的那批**不连续**的行号 —— 全部高亮,但不是一段选区(和
  // gotoEndLine 那条不是一回事,两者可以同时为空)。同样只随 gotoSeq 跳转、不随磁盘重载动。
  const [gotoLines, setGotoLines] = useState<number[] | undefined>(undefined)
  // 「有人**要求**打开/跳转」的计数器,只在 doOpen 里 +1。CodeEditor 的跳转挂它,不挂
  // docVersion —— 后者也会被磁盘重载 bump,而 gotoLine 是粘住的:她改项目里任何一个文件都会
  // 让打开着的文件重读一次,照着 docVersion 跳转就等于每次都把光标拽回那一行、把选区重置、
  // 把焦点从聊天输入框抢走(抢走之后敲的字直接替换掉选中的那段代码,800ms 后自动保存落盘)。
  const [gotoSeq, setGotoSeq] = useState(0)
  // ⚠️ 换档**一律走下面的 `setTreeMode`**(和 fsErr 声明在一起),别直接调这个裸 setter ——
  //    换档要连带清掉报错条,理由在那儿。
  const [treeMode, setTreeModeOnly] = useState<'files' | 'search' | 'git' | 'verify'>('files')
  /** 三档之间那块高亮的滑动指示条(约定见 `motion.ts` 的 `useSegIndicator`)。 */
  const treeModeSeg = useSegIndicator<HTMLDivElement>(treeMode)
  /**
   * ⚠️ **magit 那一层已经不住在这个文件里了**(2026-08-17 搬到 App 根 + editor/magit-overlay.tsx)。
   *
   * 搬走的理由是用户报的那条:「⌥M g s 若右侧面板没有打开,会先打开右侧面板;我希望无论右侧
   * 面板是否打开都直接打开 magit 面板」。这块 EditorPane 长在 App 的 `{previewOpen && activeTab
   * && …}` 底下 —— 右侧面板收起时**整棵卸载**,所以只要 magit 挂在这里,叫它就必然连带
   * ①展开右侧面板 ②切到代码 tab ③把左列切成 git 档。三件在"magit 铺满整屏"之后一件都不该发生。
   *
   * 这里原本有五样东西,一起搬走了:`magitOpen`/`magitLeaving`(现在是 App 的 `magitFor` +
   * useLeaving 数据版)、"切走 git 档收掉"那个 effect(没有意义了:它和左列的档位再无关系)、
   * "点外面退出"那个 effect、两个 pending 槽。**别往回搬** —— 往回搬就是把上面那三条副作用
   * 一起搬回来。这个文件里剩下的只有经典 SCM 面板那一套。
   *
   * 经典面板上那颗 ⌨ 和「⋯」里那组「交给 magit」是**明写着**"我要 magit"的鼠标入口,
   * 走 `onMagit` 往上打一记。
   */
  // 代码库管理 (source control): what the main area shows while treeMode === 'git'.
  const [gitSel, setGitSel] = useState<GitSel>({ view: 'none' })
  // 递给改动面板的那一对桥 —— 和 App 递给这个面板的那一对**同一个形状、同一个理由**:
  // GitChangesPanel 只在 treeMode === 'git' 时挂载,所以「切到 git + 执行一条命令」这两件事
  // 里,第二件必然先于对方存在到达。轮询重试是另一条路,但这个应用里的跨组件命令一律走
  // 桥 + pending(见 App 的 editorRefsFor),不给它开第二种做法。
  const gitCmdRef = useRef<((command: GitCommand) => void) | null>(null)
  const gitPendingRef = useRef<GitCommand | null>(null)
  /**
   * 把一条 git 命令交给改动面板;它还没挂载就停进 pending 槽,由面板挂载时消费。
   *
   * ⚠️ 2026-08-17 之后这条**只服务经典面板**:magit 那一层搬到 App 根上、有自己的一对
   * ref(App 的 magitCmdRef / magitPendingCmdRef),原先那个 `toMagit` 分叉连同 magit 自己的
   * pending 槽一起删了。那个分叉当初存在的理由(两块界面抢同一个槽、消费顺序按渲染树)在
   * 两块界面各有一对 ref 之后自然消失。
   */
  const sendGitCommand = useCallback((command: GitCommand): void => {
    if (gitCmdRef.current) gitCmdRef.current(command)
    else gitPendingRef.current = command
  }, [])
  const [showDiff, setShowDiff] = useState(false)
  // Dirty-switch guard (auto-save OFF): the file the user asked to open while the
  // current one has unsaved edits — resolved by the banner's 保存/放弃/取消.
  //
  // ⚠️ `src` 是这一格的**一部分**,不是可选的附注(2026-11-07,B10)。从前这里只存路径,横幅
  //    那两颗按钮于是走 doOpen 的默认根(项目)—— 从「验证」档 / run_on_host 工具卡要打开的
  //    镜像文件 `out.txt`,点「不保存」之后开出来的是**项目里**同名的那个:可编辑、能存回项目,
  //    镜像路径还落进了「上次打开的文件」;项目里没有同名文件时则什么都不打开、脏改动留在屏幕
  //    上。界面上看不出来(镜像和项目的相对路径长得一模一样)。所以必填:漏传是编译错,不是
  //    一次静默退回项目根。
  const [pendingOpen, setPendingOpen] = useState<{
    rel: string
    line?: number
    endLine?: number
    lines?: number[]
    src: 'project' | 'verify'
  } | null>(null)
  // Save-conflict guard (P0-2): true after a save was refused because the file on disk
  // is newer than what we read — the AI edited it while the user was typing. Resolved by
  // the banner's 用我的覆盖 / 重新加载. Auto-save pauses while it's up.
  const [conflict, setConflict] = useState(false)
  // Image preview (P1-5): set when the selected file is an image; svgPreview toggles
  // the rendered view for (text-editable) SVGs. mdPreview does the same for Markdown.
  const [image, setImage] = useState<FsImage | null>(null)
  const [svgPreview, setSvgPreview] = useState(false)
  const [mdPreview, setMdPreview] = useState(false)
  // csv / tsv 的表格档(只读、点表头排序,见 csv-view.tsx)。和上面两个同一个模式:打开即进表格,
  // 那颗 眼睛/代码 按钮切回源码。不是一个 FileKind(理由见 shared/file-kind.ts 的 isCsvPath)。
  const [csvPreview, setCsvPreview] = useState(false)
  // 编辑模式(2026-09-30,「预览页可编辑」阶段 3):开着的时候 md 渲染档单击就能进块编辑,
  // 不必先双击;链接跳转 / 任务框打勾暂时失效。取舍与实现整段见 ui-shared.tsx 的
  // MarkdownView @param editMode——这颗开关只是把它接进「代码」tab 自己的工具条。
  const [editMode, setEditMode] = useState(false)
  // html / pdf / 音视频的预览源:非空 = 正在预览,值是主进程发的 selena-preview:// URL
  // (见 html-preview.ts)。pdf 和音视频**只有这一种看法**(没有源码可看),html 是两种。
  // 和 md 不同,它**不跟着输入实时变** —— iframe 只能整页重载,每敲一下就把滚动位置和页面里
  // 的 JS 状态(展开的面板、计时器)清零,比"看不到未保存的改动"烦人得多;视频更直接:
  // 每敲一下跳回第 0 秒。
  // 于是重载只有这几个时机:打开文件、从源码切回预览(切之前先落盘)、手点刷新、
  // **这个文件自己**在磁盘上变了(她改的 —— 按 mtime 判,见 refreshFromDisk)。
  // `previewKey` 一变就是换一枚新 iframe / 新播放器 = 一次干净的加载。
  // ⚠️ 上面这句"只有这几个时机"曾经**在背后被推翻过**:切一次项目预览就整份重跑一次(滚动
  //    位置、展开的面板、计时器全清零),而这里一个字都不知道 —— 成因在渲染顺序,不在这个
  //    文件(见 project-strip.ts 的 `residentRenderOrder`,2026-09-04 修)。守它的是
  //    e2e/preview-switch-flash-probe.mjs 的 PF8:切走再切回,子文档不许重新执行。
  const [previewSrc, setPreviewSrc] = useState('')
  const [previewKey, setPreviewKey] = useState(0)
  // 预览那张「纸」什么时候铺 —— 用户 2026-09-03 报的「切项目时右侧预览闪一下浅色」就是它,
  // 整段来龙去脉与取舍在 `preview-paper.ts` 的文件头。这块面板是**常驻**的(切走只是
  // `display:none`),所以第二个参数必须给 `active`。
  const paper = usePreviewPaper(`${previewKey}:${previewSrc}`, active)
  // 图片 / svg 那两档的缩放由 `ImageView` 自己持有(它连那条浮动工具条一起管,见
  // image-view.tsx);这里只剩 html 与 markdown 两份。换文件时在 doOpen 里归位,
  // 同文件重载(refreshFromDisk)不归位。
  const htmlZoom = useWheelZoom()
  /** 图片 / svg 的原图像素尺寸(`320×240`),`ImageView` load 完回报 —— 「这枚图标是 16 还是
   *  64」在图标预览里是首要信息。量不到(无固有尺寸的 svg)就是空串,那时 bar 上不显示。 */
  const [imgNatural, setImgNatural] = useState('')
  // markdown 预览的那一份(2026-09-04)。加它的**病因不是"屏幕不够大"**:正文里的图
  // (`.md-mermaid svg`)带着 `max-width: 100%`,一张 1400px 宽的架构图在半屏面板里被等比
  // 压到 52%,糊的是被缩掉的那部分。捏合放大走 transform ⇒ 内联 SVG 按最终尺寸光栅化 ⇒
  // 真清晰,而且**竖长的图**(sequenceDiagram)也一起解决了 —— 那类图把面板铺满也没用。
  const mdZoom = useWheelZoom()
  // ── ⌘F:这块面板里**渲染出来的那份 md** 也是「一份文档」(2026-09-14,第二轮)──────
  //
  // 第一轮只接了右侧那两种标签(md 文件标签 / 方案),用户随即报「代码查看里的预览还是不行」
  // —— 是同一条洞的另一半:这儿也没有 `data-focus-region`,层栈落到 `editor`,而
  // `findScopeFor` 里没有 editor 这一支 ⇒ 照样落到默认的 `chat`。
  //
  // ⚠️ 三个条件缺一不可,少哪个都是**安静失效**:
  //   ① `active` —— 每个项目一块常驻 EditorPane(不活跃的 display:none 藏着,**没卸载**)。
  //      不筛的话 DOM 里会同时存在好几个 `[data-focus-region="doc"]`,而 driver 与
  //      `focusRegion('doc')` 取的都是 querySelector 的**第一个** —— 高亮画在一块看不见的
  //      面板上,数字还在动。同 `.chat__log` 只给活跃那份挂锚点那条。
  //   ② 只有**渲染那一档**是文档:md 的渲染档(`mdPreview`)和 html 的预览档
  //      (`previewSrc` 非空)。源码档是 Monaco(它自己有查找)、diff 档不是一份可搜的正文。
  //      ⚠️ md 那格**只由 `mdPreview` 判**,不叠 `fileKind`:那个 `kind` 是渲染体里更靠下才
  //      声明的(TDZ,写在这儿编译不过),而 `mdPreview` 本来就只在 `kind === 'markdown'`
  //      时被置真(doOpen 里 `setMdPreview`)—— 叠第二道判据只会多一个会和它分岔的真值来源。
  //      html 那格没有对应的状态位,只能就地叫一次 `fileKind(selected)`(是**函数调用**,
  //      不碰那个 TDZ 的 `kind` 绑定):`previewSrc` 单独不够 —— pdf / 音视频也非空,而那几种
  //      没有可搜的正文,挂上锚点等于让 ⌘F 开出一条恒 0/0 的栏。
  //   ③ key 传 `selected` —— 这块面板是**常驻**的,换文件时容器节点原地不动,不靠 key
  //      重新武装的话第二份文档就抢不到焦点了(整段在 useDocRegion 的 @param key 上)。
  /** 眼前这份是从树上按空格预览来的(还没按 ⏎ 进去):人还在树里,正文不抢焦点。见 peekRef。 */
  const [peeked, setPeeked] = useState<string | null>(null)
  const docPreview = mdPreview || (!!previewSrc && !!selected && fileKind(selected) === 'html')
  const docRef = useDocRegion<HTMLDivElement>(active && docPreview ? selected : null, peeked !== selected)
  const docKeys = useDocKeys(active && docPreview)
  // html 预览那座桥的父侧(挂在下面那个 iframe 上)—— 「一份 html 内部的哪一节」靠它,
  // 整段在 html-doc-bridge.ts。不是 html 时这个 ref 压根没人接,hook 自己什么都不做。
  // 第二个参数 = 「iframe 里点了另一份文件 ⇒ **原地**换成它」。走这块面板自己的 doOpen:
  // 地址、文件树选中、源码/刷新/对比改动、跳转环一次全对上。**不能走 openFileMention** ——
  // 那条对 .html 会另开一个右侧文件标签,把这块面板整个藏起来(整段在 useHtmlDocBridge)。
  // 第三个参数:页面报上来的底色 / 字色,全屏阅读时工具条跟它走(见 `.editor__main` 那处)。
  const [htmlLook, setHtmlLook] = useState<DocLook | null>(null)
  const bridgeRef = useHtmlDocBridge(previewSrc, (rel) => void doOpen(rel), setHtmlLook)
  // refreshFromDisk 被 watcher 的 effect 以 ref 捕获,读 state 会读到挂载那一刻的旧值。
  const previewSrcRef = useRef('')
  previewSrcRef.current = previewSrc

  /** 正文换内容那一下的淡入 —— 和会话 / 右侧面板 / 切项目同一层机制(整段理由在 styles.css
   *  的「内容切出来的淡入(通用)」和 motion.ts 的 `useArrival`)。
   *
   *  key 要表达的是「`.editor__main` 里此刻装的是**哪一份内容**」,两件事都得拌进来:
   *    · 哪个文件(`selected`);
   *    · 哪一档(源码 / md 预览 / html·pdf·音视频预览 / svg / diff / 图片)—— 顶上那两颗
   *      切档按钮换的就是这一位,同一个文件在两档之间切也是整块换正文。
   *  git 面板单算一个 key:它和文件视图共用 `.editor__main`,左列三档切过去同样是整块换内容。
   *
   *  ⚠️ 这里**没有**"哪一档不能淡"的例外。右侧面板那边排除 site 标签是因为它是原生
   *     WebContentsView、压根不在 DOM 里画;而这儿的 html / pdf 预览是普通 `iframe`,
   *     祖先的 `opacity` 照样管得到。
   *
   *  ⓘ 换文件只演**一次**:doOpen 里那十来个 setState 全排在两次 await 之后,同一批提交 ——
   *    不会先 `path|src` 再 `path|pv` 连着演两遍。
   *
   *  ⓘ 和外面那层(`.preview__body`)撞不上:切项目 / 切右侧标签时这把 key 一动不动
   *    (还是那个文件那一档),只有外层演。唯一会叠在一起的是这块面板**第一次挂出来**
   *    那一下 —— 两层同时 280ms,叠起来是 opacity²,读作起步慢一点的同一条淡入,不是两段。 */
  const editorArrivalKey =
    treeMode === 'git'
      ? 'git'
      : !selected
        ? 'empty'
        : `${selected}|${
            image
              ? 'img'
              : svgPreview
                ? 'svg'
                : previewSrc
                  ? 'pv'
                  : mdPreview
                    ? 'md'
                    : csvPreview
                      ? 'csv'
                      : showDiff
                      ? 'diff'
                      : 'src'
          }`
  const editorArrivalCls = useArrival(editorArrivalKey)
  /** 全屏阅读(doc-fullscreen.tsx)。铺满的是 `.editor__main` —— 工具条跟着上来,进出同一颗按钮。
   *  能**进**的五档:md 渲染 / html 预览(合起来就是 `docPreview`)、pdf、svg 渲染、csv 表格。
   *  进去之后切到源码 / diff 不退出(就是一块大编辑器,没有理由赶人出来),按钮也一直在;只有
   *  这块面板被切走、换到 git 视图、或者没有文件了才自动退。 */
  //  2026-12-15 图片也能进(图片工具条补齐那次):svg 渲染档用的就是同一个 ImageView,铺满之后
  //  缩放 / 适配 / 底色那条浮条照常工作。
  const canDocFull =
    !!selected &&
    treeMode !== 'git' &&
    (image
      ? true
      : docPreview || svgPreview || (csvPreview && !truncated) || (!!previewSrc && fileKind(selected) === 'pdf'))
  const docFull = useDocFullscreen(active && !!selected && treeMode !== 'git', canDocFull)
  // Controlled tree expansion (P1-8a) — single source of truth, persisted per project.
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(editorExpandedKey(projectId))
      const arr: unknown = raw ? JSON.parse(raw) : []
      return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string').slice(0, 200) : [])
    } catch {
      return new Set()
    }
  })
  // Tree file-ops (P1-4): context menu, inline create/rename editor, error strip.
  const [treeMenu, setTreeMenu] = useState<{ rel: string; isDir: boolean; x: number; y: number } | null>(null)
  const [menuConfirm, setMenuConfirm] = useState(false)
  const [treeEdit, setTreeEdit] = useState<TreeEdit | null>(null)
  const [fsErr, setFsErr] = useState('')
  /**
   * 左列换档 —— 顺手把报错条(`fsErr`)清掉。**所有换档都走这里**(树头那四颗、桥上的
   * openFile/openGit/openVerify、没镜像时退回文件档的守卫……)。
   *
   * 报错条是**一格**,四档(文件 / 搜索 / Git / 验证)**都画**(2026-11-07,B15;画法见 render 里的
   * `fsErrBar`)。从前只画在文件档:验证档下打开一个镜像里已经没有的文件(rsync --delete 的下一趟
   * 清掉了),屏幕上什么都不变,切回文件档才冒出一条说的是另一档、早先那一次的报错。
   *
   * 「换档就清」而不是「各档各存一格」,这么选的理由:
   *  · 分开存,回到原来那一档时那条旧报错会原样再冒出来 —— 这正是要修的那种"过时的报错",
   *    只是换了个方向;
   *  · 分开存还有一格看不见:横幅等着的时候人换了档,再点「不保存」去开的那个文件打不开,
   *    报错会落进**另一档**那一格,眼前这一档什么都不变 —— 又是一次静默;
   *  · 一格 + 换档清 + 四档都画:报错落在人眼前这一档,而且只说**最近那一下**。
   * ⚠️ 「四档都画」是这条规则成立的**前提**,不是顺手。第一版只补了验证档,搜索档 / Git 档
   *    里打不开的那句话于是当场看不见、一换档又被这里清掉 —— 比修之前还糟(那时切回文件档
   *    至少还冒得出来)。以后加第五档,报错条要跟着画进去,否则这里会把它那一档的失败吞掉。
   * 唯一的例外是左列**收起**时(32px 窄轨,四档的内容都不画):那时报错留着不清,展开就看得见
   *    —— 收起/展开不走这里。
   * ⚠️ 清必须在换档**这一下同步地**清,不能写成"盯着 treeMode 的 effect":打开文件的 IPC
   *    可能比那次渲染先回来,effect 那时才跑,会把刚报出来的那句话当成旧的清掉。2026-11-07
   *    试过 effect 版:verify-open-dirty.test.tsx 里 B15 第一条当场红(IPC 桩是微任务,必然
   *    先回来;真 IPC 慢一些,但"一般赶不上"不是保证)。同步清的话,顺序永远是「清 → 读 → 报」。
   * 代价:点一下当前已经在的那一档也会清掉报错 —— 和点那条报错本身一样,都是"我看到了"。
   */
  const setTreeMode = useCallback((mode: 'files' | 'search' | 'git' | 'verify'): void => {
    setFsErr('')
    setTreeModeOnly(mode)
  }, [])
  // 键盘删除(`d`)已经上膛的那一行的 rel。菜单那条用的是 `menuConfirm` 布尔位,
  // 这里必须存**是哪一行**:按键会解除上膛(见 onTreeKeyDown),但**鼠标点到另一行不会**,
  // 那时若只存一个布尔位,第二记 d 删掉的会是刚点中的那一行 —— 而屏幕上的提示说的是上一行。
  const [delArm, setDelArm] = useState<string | null>(null)
  // 剪切/复制 clipboard. Deliberately PER PANE (= per project, panes are resident per
  // project): the fs IPC resolves ONE relative path inside ONE project, so "cut in A,
  // paste in B" isn't expressible on the wire — keeping the clipboard here makes that
  // impossible rather than merely wrong.
  const [clip, setClip] = useState<{ rel: string; isDir: boolean; cut: boolean } | null>(null)
  // Sub-directory the 搜索 tab is limited to (tree menu's 在此文件夹中搜索).
  const [searchScope, setSearchScope] = useState('')
  // 文件树顶部的过滤框:非空时树只显示命中的文件(见 FilteredTree)。刻意只按文件名/路径匹配
  // (fs.findFiles),内容搜索是隔壁那个 tab 的活。
  const [treeFilter, setTreeFilter] = useState('')
  const [filterHits, setFilterHits] = useState<string[]>([])
  const [filterBusy, setFilterBusy] = useState(false)
  /** 过滤框里按的 ↓ / ⏎ / Esc 赶在结果前面时先记在这儿,结果画出来再做(见 whenFiltered)。 */
  const filterThen = useRef<(() => void) | null>(null)
  /** 进过滤框之前光标在哪一行 —— Esc 回到那儿。 */
  const beforeFilter = useRef<string | null>(null)
  // Git status → tree coloring map (path → badge letter; unstaged wins) (P1-8c).
  const [gitMap, setGitMap] = useState<Map<string, string>>(new Map())
  // 项目目录相对仓库根的前缀(GitRepoStatus.prefix)。git 通道的路径一律仓库根相对,这棵树和
  // 编辑器手上的是项目相对 —— 子目录项目(monorepo 里的 `pkg/web`)两者差的就是它。
  // null = 第一帧 status 还没回来;用到它的地方要么等(对比视图),要么先问一次(文件历史)。
  const [gitPrefix, setGitPrefix] = useState<string | null>(null)
  // Left column width (P1-6) — sash-dragged, persisted globally like VSCode's sidebar.
  const [treeW, setTreeW] = useState(() => {
    const v = Number(localStorage.getItem('selena.editorTreeW'))
    return Number.isFinite(v) && v >= 180 && v <= 520 ? v : 240
  })
  // 左列收起(给右侧代码区腾地方)。收起时只留一条窄轨,轨上那颗按钮负责展开回来 ——
  // 和宽度一样持久化,下次打开这个项目还是收着的。不清 treeMode / 文件树的展开状态 / 滚动
  // 位置:收起只是不占宽度,不是"重置左列"。
  const [treeCollapsed, setTreeCollapsed] = useState(
    () => localStorage.getItem('selena.editorTreeCollapsed') === '1'
  )
  function toggleTreeCollapsed(): void {
    setTreeCollapsed((v) => {
      const next = !v
      localStorage.setItem('selena.editorTreeCollapsed', next ? '1' : '0')
      return next
    })
  }
  const treeCollapsedRef = useRef(treeCollapsed)
  treeCollapsedRef.current = treeCollapsed
  const dirtyRef = useRef(false)
  const selRef = useRef<string | null>(null)
  /** 这块 EditorPane 的根 —— 跳转环按它取「离开的那一处」(见 openFromTree)。 */
  const rootRef = useRef<HTMLDivElement | null>(null)
  /**
   * 「下一次 doOpen 的这个路径是人从列表里点开的,落地前记一笔跳转」。由 openFromTree 设、
   * doOpen 开头取走(无论成败都清掉)。
   *
   * 为什么不在点的那一刻直接记:那一刻还不知道这次会不会真的换过去 —— 读文件失败、脏缓冲区
   * 横幅点了「取消」、点的就是当前这个文件,三种都不该在环里留一条(留了就是一次"后退了但
   * 画面没变",正是用户报的「莫名不生效」那种手感)。记在 doOpen 读成功、setSelected 之前:
   * 那一刻 DOM 上还是**离开前**那份文档,采到的正是要回去的那一处。
   */
  const noteOpenRef = useRef<string | null>(null)
  /** 「下一次 doOpen 的这个路径是从树上按空格预览的」。设 / 取走的时机同 noteOpenRef。 */
  const peekRef = useRef<string | null>(null)
  /** `openSrc` 的 ref 镜像 —— `refreshFromDisk` 被 watcher 的 effect 以 ref 捕获,读 state
   *  会读到挂载那一刻的旧值(同 selRef/dirtyRef 的理由,见上面那段注释)。 */
  const openSrcRef = useRef<'project' | 'verify'>('project')
  const autoSaveRef = useRef(autoSave)
  // Read by the once-only watcher effect: a background pane defers its refresh (see below).
  const activeRef = useRef(active)
  const staleRef = useRef(false)
  // 同 staleRef,但记的是「后台时仓库变过」——两条要分开记,否则回到前台时一次 git 提交会顺带
  // 触发一遍文件重读(反之亦然)。
  const gitStaleRef = useRef(false)
  // Disk mtime of the open file as of the last read/write — the concurrency baseline
  // every save is checked against (P0-2). 0 = unknown, i.e. don't check.
  const mtimeRef = useRef(0)
  const contentRef = useRef(content)
  /** md 预览里改块的框开着时:「现在就收框、把字写回去」(见 md-block-edit.tsx 的 @param commitRef)。 */
  const mdCommitRef = useRef<(() => void) | null>(null)
  /** 正在路上的那次写盘。 */
  const writingRef = useRef<Promise<unknown> | null>(null)
  // 渲染端对 `fs:changed` 的去抖窗口(见下面那个 watcher effect)。主进程 watcher 自己已经
  // 有 150ms 去抖(见 fs-ipc),但那是**跨项目共用的一次**——AI 一口气改十几个文件时,这个
  // 项目的 onChanged 仍然会在几毫秒内连响十几次,每一次都拉一趟 `setTreeKey` + `fs.read`。
  // 这里再合一层:窗口内新来一次就重新起表,真正落地的永远是这串里最后那一次。
  const fsChangedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const treeBoxRef = useRef<HTMLDivElement>(null)
  /** "定位当前文件"的代次(见 whenTreeRow 的 gen)—— 每次开始等就 +1,等到时不是最新那次就不干活。 */
  const revealGen = useRef(0)
  /**
   * ⌃V / ⌃⇧V 在左列里**属于左列** —— `focusWithin` 那个参数就是为这件事存在的
   * (见 emacs-scroll.ts 的 `pick`:不给它的话这块常驻面板会去抢 overlay 的兜底名额)。
   *
   * 上面 `pageTreeRow` 已经在行上接了这一记,这一条登记补的是**焦点不在任何一行上**那半:
   * 点了树的空白处(或 ⌥M j e 停在 Git / 验证档)时焦点在 `.editor__tree` 自己身上,而
   * `onTreeKeyDown` 挂在它的子元素 `.editor__tree-files` 上(`display: contents`),那时的按键
   * 根本不经过那个 handler。
   * 少了这条,那一刻按 ⌃V 翻走的仍然是背后那条对话。
   *
   * ⚠️ git 档**不登记**:那一列换成了上下分栏、自己不滚(`.editor__tree--split`),而里头
   *    `.gitpanel__scroll` 有它自己的一份(见 git.tsx)。两份都登记的话谁赢取决于挂载
   *    顺序 —— 那是没有报错的不确定行为。
   */
  useEmacsPaging(treeBoxRef, treeMode !== 'git', treeBoxRef)
  dirtyRef.current = dirty
  contentRef.current = content
  selRef.current = selected
  openSrcRef.current = openSrc
  autoSaveRef.current = autoSave
  activeRef.current = active

  /** Re-read what the watcher says changed: tree, then the open file (unless the user
   *  has unsaved edits in it). Shared by the live tick and the reshow drain. */
  function refreshFromDisk(): void {
    setTreeKey((k) => k + 1)
    const p = selRef.current
    if (!p || dirtyRef.current) return
    // ⚠️ 正文装的是验证镜像里的文件时,这一跳**什么都不做**(树那下已经 bump 过了)。
    //    两个理由叠在一起:① `fs` 恒绑项目根,拿镜像里的相对路径(`e2e/shots/a.png`)去读
    //    会读到**项目里**同名的那个文件,然后静默把正文换掉 —— 和 save() 那条是同一类跨根
    //    事故,只是方向相反;② 这一跳的来源是**项目**的 watcher,它压根看不见宿主上的镜像,
    //    所以就算路由对了也是拿一个不相干的信号去刷新。镜像要刷新,跑一趟宿主执行自然会换到
    //    新的 treeKey。
    if (openSrcRef.current === 'verify') return
    if (fileKind(p) === 'image') {
      void fs.readImage(p).then((img) => {
        if (img) setImage(img)
      })
      return
    }
    void fs.read(p).then((r) => {
      // ⚠️ 上面那道 `dirtyRef` 是**发请求之前**查的,而 `fs.read` 是异步的 —— 请求在路上的
      //    这段时间里,人完全可能又改了一笔。那时候 `r` 装的是**上一次**的磁盘内容,
      //    `setContent(r.content)` 下去就把刚改的冲掉了,而 800ms 后自动保存再把被冲掉的
      //    版本写回磁盘 —— 表现是"改了,文件却一个字节没变",没有任何报错。
      //    (2026-09-24 e2e/md-block-ops-probe.mjs 的 MBO-6 就是这么红的:md 预览里点两下
      //     按钮就是连着两笔写,窗口撞得到;代码视图里人手速度下很难撞上,但同一条路。)
      //    `selRef` 那半是同类:请求在路上时人换了个文件,这一下会把**别的文件**的内容
      //    灌进当前缓冲区。两条都只是把"发请求之前成立的前提"在**拿到结果时再确认一遍**。
      if (r && selRef.current === p && !dirtyRef.current) {
        // 正开着的预览(html/pdf/音视频):只有**这个文件自己**变了才重载。`fs:changed` 是整个项目共用的
        // 一跳(她在 src/ 里改一个 .ts、跑一次构建,都会响),照着它无条件换 iframe 的话,
        // 预览就一直在闪 —— 而每闪一次,页面里的滚动位置和脚本状态就清零一次。
        // 代价:页面引用的 css/图/脚本变了不会自己重载(那些路径这一跳里看不见),
        // 要手点头上那颗「刷新」。
        if (previewSrcRef.current && r.mtime !== mtimeRef.current) setPreviewKey((k) => k + 1)
        setContent(r.content)
        setRead(r)
        // Adopt the new baseline: the reloaded buffer IS the disk version, so the next
        // save must not be flagged as a conflict.
        mtimeRef.current = r.mtime
        setConflict(false)
        setDocVersion((v) => v + 1)
      }
    })
  }

  // Live refresh: watch THIS project (onChanged is already filtered to it by the scope);
  // refresh the tree on change, and reload the open file if the user hasn't edited it
  // (don't clobber unsaved edits).
  //
  // While the pane is in the BACKGROUND it only records that it went stale: replaying
  // every tick in N resident panes means N tree reloads + N `git status` spawns for churn
  // nobody is looking at. The reshow effect below drains it.
  useEffect(() => {
    fs.watch()
    const off = fs.onChanged(() => {
      if (!activeRef.current) {
        staleRef.current = true
        return
      }
      // 去抖:窗口内再来一次就重新起表,只有连响的最后一次会真正落地成一次
      // `refreshFromDisk()`(见 fsChangedTimerRef 头上的注释)。
      if (fsChangedTimerRef.current) clearTimeout(fsChangedTimerRef.current)
      fsChangedTimerRef.current = setTimeout(() => {
        fsChangedTimerRef.current = null
        refreshFromDisk()
      }, 200)
    })
    // 仓库状态自成一条(同一个 watcher 喂的,见 fs-ipc 的 classifyWatchPath)。AI 在聊天里
    // 提交、你在终端里 `git add`、外面命令行切分支 —— 都走这儿,而这些**都不会**产生 fs 事件。
    const offGit = git.onChanged(() => {
      if (!activeRef.current) {
        gitStaleRef.current = true
        return
      }
      setGitKey((k) => k + 1)
    })
    return () => {
      off()
      offGit()
      fs.unwatch()
      if (fsChangedTimerRef.current) clearTimeout(fsChangedTimerRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Coming back to the front: drain a deferred tick so the tree/open file/git state are
  // current the moment the pane is visible again.
  useEffect(() => {
    if (!active) return
    if (staleRef.current) {
      staleRef.current = false
      refreshFromDisk()
    }
    if (gitStaleRef.current) {
      gitStaleRef.current = false
      setGitKey((k) => k + 1)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])
  // 过滤框 → 命中的文件列表. Debounced (120ms, same as the composer's file finder) and
  // re-run on treeKey so a file created/deleted while filtering shows up. Getting exactly
  // TREE_FILTER_MAX back means main capped us — said out loud below, because a silently
  // truncated tree reads as "that's all there is".
  useEffect(() => {
    const q = treeFilter.trim()
    if (!q) {
      setFilterHits([])
      setFilterBusy(false)
      return
    }
    setFilterBusy(true)
    let alive = true
    const t = setTimeout(() => {
      void fs
        .findFiles(q, TREE_FILTER_MAX)
        .then((r) => {
          if (!alive) return
          // 只留连续子串命中的 —— 树按字母重排、看不到分数,模糊子序列命中在这里只是噪音
          // (理由和「截断后再筛为什么不漏」见 isContiguousMatch)。
          setFilterHits(r.filter((p) => isContiguousMatch(q, p)))
          setFilterBusy(false)
        })
        .catch(() => {
          if (alive) setFilterBusy(false)
        })
    }, 120)
    return () => {
      alive = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeFilter, treeKey])
  useEffect(() => {
    if (filterBusy) return
    const then = filterThen.current
    filterThen.current = null
    // 等的时候人离开了那个框,就不再替他做。
    if (document.activeElement?.matches('.ftree__filter-input')) then?.()
  }, [filterBusy])
  // 「验证」那一档在不在 —— **判据只有这一个**。
  //
  // ★ 刻意不读 `HarnessCapsContext.hostExec`:那是另一条路算出来的同一件事,而两条路一旦
  //   分叉,症状是「档亮着但里面永远是空的」或者反过来「跑得了宿主执行却没有这一档」,
  //   两种都不报错。`verify.state` 本来就是**服务这些数据的那一处**(main/verify-ipc.ts
  //   的 mirrorRootFor),让它同时回答"有没有"是唯一真相,不是多一次 IPC 的浪费。
  //
  // treeKey 进依赖:跑完一次宿主执行、镜像从「还没有」变成「有了」,刷一下树就该跟上。
  //
  // ★ `null` = **还没取回来**,和「取回来了,这个项目没有镜像」是两件事。合成一个
  //   `{dir:null}` 初值的代价是条真 bug:工具卡的「在验证文件里打开」会在这块面板**刚挂载**
  //   的那一瞬调桥(`openEditorFor` 先 mount、命令随后到),那时这一格还是初值,下面那个
  //   守卫 effect 当场把档拨回 'files' —— 表现是点了一下,左列闪一下又回文件树。
  /**
   * 「外部」那个虚拟节点的内容 —— 这个项目里打开过的、项目根之外的绝对路径。
   *
   * 初值直接从 localStorage 读(不是先空着再 effect 补):这一格决定那个节点**画不画**,
   * 空一帧就是"开编辑器时它闪一下才出来"。`projectId` 进依赖是给常驻面板换项目兜底的。
   */
  const [externals, setExternals] = useState<string[]>(() => listExternalFiles(projectId))
  const [extOpen, setExtOpen] = useState(false)
  useEffect(() => {
    setExternals(listExternalFiles(projectId))
  }, [projectId])
  const [verify, setVerify] = useState<VerifyState | null>(null)
  useEffect(() => {
    let alive = true
    void window.api.verify
      .state(projectId)
      .then((s) => {
        if (alive) setVerify(s)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [projectId, treeKey])
  // 这个项目没有镜像这回事,却停在「验证」档上(换了项目 / 把宿主执行关掉了)——
  // 退回文件档。少了这一下,那一档的按钮没了、内容还占着左列,人点不回去。
  // ⚠️ `verify &&`:只有**取回来过**才判,理由见上面那颗 ★。
  // ⓘ 它走的是会清报错条的那个 `setTreeMode`(理由在它身上)。已知的一道缝:桥上的 openVerify
  //   落在一个**已知没镜像**的项目上、而 verify.read 的 IPC 又抢在这个 effect 之前回来时,刚报的
  //   「宿主镜像里没有它」会被这一下清掉。没改成裸 setter:那样反过来,在验证档留着的旧报错会被
  //   带进文件档(B15 要修的正是这个)。而那颗按钮在卡那头按 caps.hostExec 判了显隐,没镜像的
  //   项目上一般轮不到它(读代码推断,没实测)—— 两害取其轻,记在这儿。
  useEffect(() => {
    if (verify && !verify.dir && treeMode === 'verify') setTreeMode('files')
  }, [verify, treeMode, setTreeMode])
  /** 验证镜像那棵树的取数口 —— 和项目树同形状、不同根(见 {@link TreeFs})。 */
  const verifyFs = useMemo<TreeFs>(
    () => ({ list: (path: string) => window.api.verify.list(path, projectId) }),
    [projectId]
  )
  /** doOpen 读正文用的那三个口,验证镜像版。**没有 write** —— 见 {@link openSrc}。 */
  const verifyIo = useMemo(
    () => ({
      read: (p: string) => window.api.verify.read(p, projectId),
      readImage: (p: string) => window.api.verify.readImage(p, projectId),
      previewUrl: (p: string) => window.api.verify.previewUrl(p, projectId)
    }),
    [projectId]
  )
  // Git status → tree coloring (refreshes with the tree, P1-8c). gitKey 也在依赖里:提交完
  // 那些黄的绿的字母该退干净,而提交不动任何文件、换不到一个 treeKey。
  useEffect(() => {
    let alive = true
    void git.status().then((s) => {
      if (!alive) return
      const m = new Map<string, string>()
      // `?? ''`:新渲染层配旧主进程(dev 下只热更了渲染层、主进程没重启)时 prefix 是 undefined ——
      // 退回从前的原样路径,而不是拼出 `undefinedmain.ts` 这种谁都不认识的东西。下面几处同理。
      const prefix = s.isRepo ? (s.prefix ?? '') : ''
      // Plain iteration: per path the unstaged entry is pushed after the staged one,
      // so "last write wins" = worktree state (what the tree should reflect).
      // `f.path` 是仓库根相对的,树按项目相对查 —— 换算回来;项目目录之外的改动这棵树里
      // 没有它的行,丢掉(不丢的话仓库根那份 README.md 会把项目里的同名文件染色)。
      if (s.isRepo)
        for (const f of s.files) {
          const rel = toProjectPath(prefix, f.path)
          if (rel !== null) m.set(rel, f.status)
        }
      setGitMap(m)
      setGitPrefix(prefix)
    })
    return () => {
      alive = false
    }
  }, [treeKey, gitKey])
  // 「文件历史」:GitPane 那一侧拿这个路径去 fileLog / commitFileDiff,要仓库根相对的。
  // 前缀还没到(第一帧 status 没回来)就当场问一次 —— 不拿空串顶,子目录项目里空串查的是
  // 仓库根那份同名文件的历史。
  const showFileHistory = useCallback(
    async (rel: string) => {
      const prefix = gitPrefix ?? (await git.status()).prefix ?? ''
      mdCommitRef.current?.()
      setTreeMode('git')
      setGitSel({ view: 'fileHistory', path: toRepoPath(prefix, rel) })
    },
    [gitPrefix, git, setTreeMode]
  )
  /** 键盘来的那条(⌃X v l):历史列出来之后焦点落到头一条上,不然它要从左列一路 Tab 过去。 */
  const fileHistoryByKey = async (rel: string): Promise<void> => {
    if (!(await git.status()).isRepo) return message('这个项目没有用 git,没有提交历史')
    await showFileHistory(rel)
    const t0 = performance.now()
    const tick = (): void => {
      const row = rootRef.current?.querySelector<HTMLElement>('.githist')
      if (row) row.focus()
      else if (performance.now() - t0 < 1500) requestAnimationFrame(tick)
    }
    // 隔一帧再找:上一份历史还摆着的话,这一拍找到的是它马上要被换掉的那几行。
    requestAnimationFrame(tick)
  }
  const fileHistoryRef = useRef(fileHistoryByKey)
  fileHistoryRef.current = fileHistoryByKey
  // Tell App whether this pane is safe to evict: unsaved edits make it un-evictable,
  // because unmounting silently drops the buffer.
  //
  // 终端**不再是**这里的理由 —— 它搬去了整窗底部那块面板(App 持有,按项目常驻),编辑器
  // 被换掉不会再杀掉任何 pty。
  useEffect(() => {
    onVitals?.(projectId, { dirty })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, projectId])
  // Close the tree context menu on any outside click / Escape — unified via useDismiss
  // (P2-3). coversPreview:false —— 这棵树只在「代码」模式下可见(codeActive),而原生预览
  // 在 codeActive 时本来就不显示(见 App.tsx 的 previewVisible = … && !codeActive),没有
  // 什么可让位的。
  // ⚠️ 事件名从 mousedown 改成 pointerdown、监听阶段从冒泡改成捕获(同 useDismiss 的实现):
  // 捕获阶段是刻意的 —— 菜单里的行可能 stopPropagation,冒泡阶段挂的话点菜单外的别处收不起来
  // (同 git.tsx 的 ScmMenu 那句注释)。Esc / ⌃G 走它登记的那条取消链,而且和点外面**不同**:
  // 键盘收的要把焦点还给那一行,点外面收的不还(人已经点去别处了)。
  const treeMenuRef = useDismiss<HTMLDivElement>(
    !!treeMenu,
    () => {
      setTreeMenu(null)
      setMenuConfirm(false)
    },
    false,
    () => closeTreeMenu()
  )
  const openTreeMenu = (rel: string, isDir: boolean, x: number, y: number): void => {
    setTreeMenu({ rel, isDir, x, y })
    setMenuConfirm(false)
  }
  /**
   * 收起右键菜单,焦点还给叫它出来的那一行(`back` 可以另指一行)。
   *
   * 还是 returnTreeFocus 那条路:只在焦点无家可归时才还,所以「重命名…」的就地输入框、「在此文件夹中
   * 搜索」的搜索框照常拿走焦点。⚠️ 这一条不只是礼貌 —— 改名框失焦即提交,抢回来等于替人按了回车。
   */
  const closeTreeMenu = (back = treeMenu?.rel ?? '.'): void => {
    setTreeMenu(null)
    setMenuConfirm(false)
    if (back !== '.') returnTreeFocus(back)
    else treeBoxRef.current?.focus({ preventScroll: true }) // 空白处叫出来的:没有哪一行可还
  }
  // 打开就把焦点放进菜单第一项:↑↓ / n p 走菜单、⏎ 执行,都不再落到背后那棵树上。
  // 依赖是「哪一行的菜单」而不是 treeMenu 本身 —— 下面夹位置那次 setTreeMenu 不该把光标拉回第一项。
  const treeMenuRel = treeMenu?.rel
  useLayoutEffect(() => {
    if (treeMenuRel === undefined) return
    treeMenuRef.current?.querySelector<HTMLElement>('.gitmenu__item:not(:disabled)')?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeMenuRel])
  // Keep the menu inside the window. It's positioned at the click point, and now that it
  // has ~a dozen items a right-click near the bottom/right edge would render partly (or
  // wholly) outside. Measured in a layout effect and corrected via state, so React owns
  // the position and the clamped value is applied before paint (no visible jump); the
  // second pass sees x/y already in range and stops.
  useLayoutEffect(() => {
    const el = treeMenuRef.current
    if (!treeMenu || !el) return
    const r = el.getBoundingClientRect()
    const x = Math.max(4, Math.min(treeMenu.x, window.innerWidth - r.width - 4))
    const y = Math.max(4, Math.min(treeMenu.y, window.innerHeight - r.height - 4))
    if (x !== treeMenu.x || y !== treeMenu.y) setTreeMenu({ ...treeMenu, x, y })
  }, [treeMenu])
  // Escape cancels a pending 剪切 — without this the dimmed row has no way back.
  //
  // **MODE 层**:待粘贴的剪切是「你正处在的一个临时模式」,不是浮层。开着一个菜单时按 Esc
  // 该先关菜单,而不是把剪切了一半的文件取消掉 —— 这个先后由层级决定,不由谁先挂上决定。
  // (2026-08-14 从自己听 document keydown 改过来,见 renderer/cancel-stack.ts。)
  useCancelable(CANCEL_LEVEL.MODE, () => {
    if (!clip?.cut) return false
    setClip(null)
    return true
  })

  const persistExpanded = (s: Set<string>): void => {
    try {
      localStorage.setItem(editorExpandedKey(projectId), JSON.stringify([...s].slice(0, 200)))
    } catch {
      /* ignore */
    }
  }
  function toggleDir(rel: string): void {
    setExpanded((s) => {
      const n = new Set(s)
      if (n.has(rel)) n.delete(rel)
      else n.add(rel)
      persistExpanded(n)
      return n
    })
  }
  /**
   * 验证树自己的展开集 —— **不和项目树共用**。
   *
   * 镜像和项目的目录结构一模一样,相对路径因此长得完全一样(`e2e/shots`)。共用一个 Set 的
   * 症状是:在验证档展开 `e2e`,切回文件档发现项目树也跟着展开了;更糟的是 `persistExpanded`
   * 会把验证档的展开写进**项目**那把 localStorage 键里。
   *
   * 刻意**不持久化**:这一档是跑完一轮去看产出,不是常驻浏览。
   */
  const [verifyExpanded, setVerifyExpanded] = useState<Set<string>>(() => new Set())
  function toggleVerifyDir(rel: string): void {
    setVerifyExpanded((s) => {
      const n = new Set(s)
      if (n.has(rel)) n.delete(rel)
      else n.add(rel)
      return n
    })
  }
  function expandAncestors(rel: string): void {
    const anc = ancestorsOf(rel)
    if (anc.length === 0) return
    setExpanded((s) => {
      const n = new Set(s)
      anc.forEach((a) => n.add(a))
      persistExpanded(n)
      return n
    })
  }
  /**
   * 验证树里把 `dir` 这一支摊开(含它自己)。`''` = 镜像根,本来就是摊开的 ⇒ 什么都不做。
   *
   * `ancestorsOf` 给的是**严格祖先**,所以补一个假的末段把 `dir` 自己也算进去 —— 同
   * `newFileHere` 里那句 `expandAncestors(parent + '/x')`,写法刻意一致。
   */
  function expandVerifyTo(dir: string): void {
    if (!dir) return
    const anc = [...ancestorsOf(`${dir}/x`)]
    setVerifyExpanded((s) => {
      const n = new Set(s)
      anc.forEach((a) => n.add(a))
      return n
    })
  }

  /**
   * 读不到时那句话 —— **不许静默 return**。
   *
   * 这儿的调用方有一半不是文件树(正文里可点的文件名、工具卡的「在编辑器中打开」、⌘P),
   * 它们给的路径可能压根不存在。以前两条读取失败都是光秃秃的 `return`:点下去整个界面
   * 一动不动,而"点了没反应"是查不出原因的 —— 分不清是没接线、被拦了、还是文件不在。
   */
  function reportOpenFailed(rel: string, silent?: boolean, src: 'project' | 'verify' = 'project'): void {
    if (silent) return
    // ⚠️ 两个根要说两句**不同**的话。验证档上照搬"在本项目里不存在"是一句假话:那个文件
    //    在项目里存在得好好的,不在的是**镜像**里 —— 而两者的差别正是这一档存在的理由
    //    (镜像是 `rsync --delete` 的下游,上一趟跑完之后被下一趟清掉是常态)。
    if (src === 'verify') {
      setFsErr(`打不开「${rel}」—— 宿主镜像里没有它(上一趟同步可能已经把它清掉了)`)
      return
    }
    // 项目外的绝对路径(「外部」那张便签上的行、正文里点的绝对路径)。原来这里也说
    // "在本项目里不存在" —— 对绝对路径那是句假话,它本来就不在项目里。
    //
    // ★ 本机那条读取**没有任何根/白名单**(fs-core 的 resolveExternalFile 只做 realpath +
    //   是不是普通文件),所以读不到 = 文件真没了。最常见的是会话临时目录
    //   (`/private/tmp/claude-<uid>/<slug>/<会话>/scratchpad/…`):会话画完图、跑完脚本
    //   就把它删了,文件名还常被下一个会话复用。2026-11-19 实测那一行所在的 scratchpad/mmd
    //   已是空目录。于是这一行**当场从便签上划掉** —— 留着它就是一条永远点不开的行。
    //
    // ⚠️ 远程项目不划:读不到也可能是隧道断了,文件好端端在节点上,划掉就找不回来了。
    if (rel.startsWith('/')) {
      if (engineRemote) {
        setFsErr(`打不开「${rel}」—— 执行节点上读不到它(文件被删了,或者到节点的连接不通)`)
        return
      }
      // 读存档而不是 `externals`:doOpen 是 async,这里拿到的闭包可能是点击那一刻之前的旧表。
      const had = listExternalFiles(projectId).includes(rel)
      if (had) setExternals(forgetExternalFile(projectId, rel))
      setFsErr(
        `打不开「${rel}」—— 这个文件已经不在磁盘上了(会话临时目录里的文件常被会话自己清掉)` +
          (had ? ',已从「外部」里移除' : '')
      )
      return
    }
    setFsErr(`打不开「${rel}」—— 这个路径在本项目里不存在,或者读不了`)
  }

  /**
   * @param silent 恢复上次那个文件时传 true。**那一下不是人点的** —— 文件早被删掉时,
   *   一进「代码」tab 就迎面一条红字,而人根本没要求打开它。人点的那些一律要报。
   */
  async function doOpen(
    rel: string,
    line?: number,
    endLine?: number,
    silent?: boolean,
    lines?: number[],
    src: 'project' | 'verify' = 'project'
  ): Promise<void> {
    // ⚠️ `src` 排在最后且**有默认值**:十几个既有调用方一个字都不用改,而"忘了传"退化成
    //    今天的行为(项目根),不是一个会写错地方的未定义态。
    const io = src === 'verify' ? verifyIo : fs
    // 取走"这一跳要记"的标记(见 noteOpenRef)。点的就是眼前这个文件 ⇒ 不是一次跳转,
    // 除非点的是它里面的某一行(搜索命中)。
    const note = noteOpenRef.current === rel && (rel !== selRef.current || !!line)
    noteOpenRef.current = null
    const peek = peekRef.current === rel
    peekRef.current = null
    const noteLeave = (): void => {
      if (note && rootRef.current) jump?.noteFrom?.(rootRef.current)
    }
    setOpenSrc(src)
    setConflict(false) // a different file starts from a clean concurrency baseline
    setFsErr('') // 上一次的失败不该赖在这一次头上
    // 换文件把上一份页面缩坏的倍率还原 —— 不然打开下一个文件第一眼就是上次剩下的 300%。
    // (图片 / svg 那两档归位在 `ImageView` 自己的 `src` effect 里,连适配档一起清。)
    htmlZoom.reset()
    mdZoom.reset()
    const kind = fileKind(rel)
    if (kind === 'image') {
      const img = await io.readImage(rel)
      if (!img) return reportOpenFailed(rel, silent, src)
      noteLeave()
      mtimeRef.current = 0
      setSelected(rel)
      setImage(img)
      setContent('')
      setRead(UNREAD)
      setDirty(false)
      setShowDiff(false)
      setSvgPreview(false)
      setMdPreview(false)
      setCsvPreview(false)
      setEditMode(false)
      setPreviewSrc('')
    } else {
      // pdf / 音视频也走 fs.read —— 不是为了正文(那是空串:looksBinary 命中就只回
      // truncated+bytes+mtime,字节不过 IPC),是为了拿到**这一刻的 mtime**:预览要不要跟着
      // 磁盘重载全靠它比对(refreshFromDisk),少了这次 read,她重新生成一份 pdf 之后屏幕上
      // 还是旧的那一份,而"预览会自己跟着变"这条约定在 html 上已经成立了。
      const r = await io.read(rel)
      if (!r) return reportOpenFailed(rel, silent, src)
      // 有渲染出来的样子就直接进预览(md/html/svg/pdf/音视频一视同仁)。URL 必须在动 state
      // **之前**拿到:doOpen 的两次 await 都排在所有 setState 前面,快速连点两个文件时后到的
      // 那次覆盖前一次,不会出现"内容是 A、iframe 指着 B"的错配。拿不到(越界/刚被删)就退回
      // 源码视图 —— 对 pdf/音视频那就是一句"二进制文件,已只读",难看但不撒谎。
      const url = needsPreviewSrc(kind) ? ((await io.previewUrl(rel)) ?? '') : ''
      noteLeave()
      mtimeRef.current = r.mtime
      setPeeked(peek ? rel : null)
      setSelected(rel)
      setImage(null)
      setContent(r.content)
      setRead(r)
      setDirty(false)
      setShowDiff(false)
      // .svg 打开即渲染(2026-08-19 改)。原来它是唯一一个"有预览却默认停在源码"的格式,
      // 理由是"这边是编辑器、svg 是文本"—— 但点开一个 logo.svg 的人十次里九次是想看那个图标,
      // 而手机端那一屏从一开始就是默认渲染的(file-view.ts),两块屏不一致。
      setSvgPreview(kind === 'svg')
      // `line`/`lines` 指的是**源文件的行号**,渲染预览里没有行的概念 —— 带着行号目标打开
      // md 时必须落到源码视图,否则 gotoLine 传进去也没人接(CodeEditor 不挂载),表现是
      // "点了 `xxx.md:433` 跳进去,停在文档开头,行号目标被静默吞掉"。
      setMdPreview(kind === 'markdown' && line === undefined && lines === undefined)
      // 表格档同理:带行号打开(`data.csv:120`)落源码 —— 表格里的"行"是记录不是文件行
      // (引号里的换行会让两者错开),行号目标在这儿没有落点。超过读取上限时正文是空串,
      // 进表格档只会画出一张「空文件」,那是假话,所以也落源码(那边有"超过上限,已只读")。
      setCsvPreview(isCsvPath(rel) && !r.truncated && line === undefined && lines === undefined)
      setEditMode(false)
      setPreviewSrc(url)
      // 每次打开都换一枚新 iframe:同一个文件重新打开时,key 不动的话 React 会复用旧的那枚,
      // 于是看到的还是上次那份渲染(iframe 不会因为 src 没变就自己重载)。
      //
      // ⓘ 2026-09-09 试过收成"只有同一个文件才换"(想法是:换一枚全新的 frame 在子文档画出
      //   第一帧之前没有内容可显示,而只改 src 走的是同一枚 frame 的导航,也许能少一段空白)。
      //   **实测两者一模一样,所以退回去了** —— e2e/preview-nav-flash-probe.mjs 在深色主题下
      //   逐帧量:换元素和只改 src 都是「0 帧浅色」,那段空白露的都是面板自己的深底
      //   rgb(31,33,38)(iframe 的 background 是 transparent)。省下来的不是一段闪,只是一次
      //   frame 重建,而代价是让"打开一个文件 = 一次干净的加载"这条不变量多一个例外。
      //   ⚠️ 那次试验里发现的**真问题留下来了**:桥的父侧必须把这张票当依赖
      //   (`useHtmlDocBridge(previewSrc, …)`)—— 右侧那块 FilePreviewPane 换文件时**本来就**
      //   只改 src(它的 previewKey 只跟着 mtime 走),不换元素就没有新的 ref 回调。
      if (url) setPreviewKey((k) => k + 1)
      setGotoLine(line)
      setGotoEndLine(endLine)
      setGotoLines(lines)
      setDocVersion((v) => v + 1)
      // 这一次是**人要求的**(点了正文里的文件名 / 树上的文件 / 搜索命中 / 横幅的「保存并打开」),
      // 所以这一次才允许跳转。line 为空(普通打开、启动恢复上次那个文件)时 applyGoto 自己会
      // 空转,计数照样往前走 —— 同一个文件同一行再点一次也得能跳。
      setGotoSeq((s) => s + 1)
    }
    // An external file (absolute path, opened from the conversation) lives outside the
    // project, so it has no row in the tree and shouldn't be restored as the project's
    // last-open file — skip the reveal/persist that only make sense for in-project paths.
    //
    // ⚠️ 验证镜像里的文件同理,而且更要紧:它的相对路径和项目里的**长得一模一样**
    //    (`e2e/shots/a.png`)。落进「最近打开」/「上次打开的文件」的话,下次进编辑器会拿
    //    这条路径去项目根里恢复 —— 打开的是另一个文件,而且看不出来。
    if (src === 'verify') return
    if (rel.startsWith('/')) {
      // 项目外的绝对路径:记进「外部」那张便签。**这是它唯一的写入口** —— 埋在 doOpen 里
      // 和下面「最近打开」同一个理由(十几条打开路径的共同漏斗,埋在外面就是漏几处),
      // 而且埋在**失败那几个 return 之后**:打不开的路径不该留在清单上,否则这张便签会
      // 慢慢攒满点不开的行。
      //
      // ⚠️ 不筛 `silent`:绝对路径根本走不到 silent 那一支(它只来自"恢复上次那个文件",
      //    而那条路径是从 `editorFileKey` 读的,`lastOpenedFile` 把 `/` 开头的挡在外面)。
      //    多写一个永远为假的判断,是给以后的人留一个读不懂的条件。
      setExternals(noteExternalFile(projectId, rel))
      setExtOpen(true)
      return
    }
    // 「最近打开」记一笔 —— `⌥M p f` 的第二档靠它(App.tsx 的 noteFileOpened)。
    //
    // 埋在 doOpen 而不是各个调用方:这是所有打开路径的**漏斗**(树上点、正文里的文件名、
    // 工具卡的「在编辑器中打开」、⌘P、搜索命中……十几处),埋在外面就是漏几处。
    //
    // ⚠️ `!silent` 那道闸是这里的**判据**,不是顺手加的:silent = 进「代码」tab 时恢复上次
    // 那个文件,那一下**不是人点的**(见上面 doOpen 的 @param)。采了它的后果是每次开
    // 编辑器都把同一个文件顶到第一名 —— 这一档记的是"你的意图",不是"界面做过什么"。
    //
    // ⚠️ 排在上面那个 `rel.startsWith('/')` 之后,于是项目外的绝对路径天然进不来
    // (表里只放项目相对路径,理由见 renderer/frecency.ts 文件头)。
    if (!silent) onFileOpened?.(rel)
    // Reveal in the tree (P1-8b) + remember as this project's last-open file (P1-7).
    expandAncestors(rel)
    try {
      localStorage.setItem(editorFileKey(projectId), rel)
    } catch {
      /* ignore */
    }
    //
    // ⚠️ 要**等**那一行出现,不能只等一帧(2026-12-14 修)。上面 expandAncestors 摊开的每一层
    //    都要各自 `fs.list` 一次才长出下一层,路径有几层深就是几跳异步 —— 从前只等一个 rAF,
    //    深一点的文件那一刻行还不在 DOM 里,querySelector 落空,树一动不动。
    // ⚠️ 已经看得见就**不动**:在树上点一个文件也走这条漏斗,那时把树滚一下是在抢人的视线。
    //    看不见才滚,而且滚到正中 —— `nearest` 不认头上那条 sticky 的头条,会把行停在它底下。
    // ⚠️ 不切档:人在「搜索」档里一条条点命中时,不该被拽回文件档。手动那条才切(revealFileInTree)。
    whenTreeRow(rel, 3000, (el) => {
      if (!treeRowInView(el)) el.scrollIntoView({ block: 'center' })
    }, revealGen)
  }
  /** Open a file WITHOUT losing unsaved edits: auto-save flushes silently; with
   *  auto-save off, a banner asks (保存并打开 / 不保存 / 取消). (P0-2) */
  async function openFile(
    rel: string,
    line?: number,
    endLine?: number,
    silent?: boolean,
    lines?: number[],
    src: 'project' | 'verify' = 'project'
  ): Promise<void> {
    // ⚠️ 这道闸**不看路径变没变**。2026-10-21 之前它带着一句 `selRef.current !== rel`,
    //    于是「重新打开**当前这个**文件」整条分支恒假 —— 直接落到 `doOpen`,而 doOpen 不管
    //    是不是同一个路径都无条件 `setContent(磁盘内容)` + `setDirty(false)`,**把没保存的
    //    改动静默覆盖,一句提示都没有**。e2e/lsp-goto-probe.mjs 的 L4/L5 实测过:敲进去的
    //    标记文本从编辑器里消失、磁盘上也从没出现过、没有任何横幅,而且**自动保存开着也一样**
    //    (下面那句 `autoSaveRef` 的检查就写在这道闸里面,闸不开它就轮不到)。
    //    这条路走得到的人不止跳定义 —— 聊天正文里点 `当前这个文件.ts:12`、搜索命中落回
    //    当前文件,全是同一条。
    mdCommitRef.current?.()
    if (dirtyRef.current && selRef.current) {
      // Auto-save flushes the debounce window before switching. If that flush can't land
      // (the AI rewrote the file — conflict), fall through to the same 保存/不保存/取消
      // banner the auto-save-off path uses: the click must never be a silent no-op, and
      // switching regardless would drop edits the user hasn't decided about yet.
      if (!autoSaveRef.current || conflict || !(await save())) {
        // `src` 一起停进去 —— 横幅那两颗按钮照它打开,理由见 pendingOpen 的声明处。
        setPendingOpen({ rel, line, endLine, lines, src })
        // 停在横幅上了 ⇒ 这次点击还没换过去,标记不留给以后某次无关的 doOpen。
        // (横幅里点「保存并打开」那一跳因此不进跳转环 —— 只在自动保存关着时才有这条路,认了。)
        noteOpenRef.current = null
        peekRef.current = null
        return
      }
    }
    await doOpen(rel, line, endLine, silent, lines, src)
  }
  /**
   * 人从**列表**里点开一个文件(文件树 / 过滤结果 / 搜索命中 / Git 改动 / 项目外文件)——
   * 和 openFile 一样,只多一件事:落地前在跳转环里记下离开的那一处(见 noteOpenRef)。
   * 2026-12-09 之前这几条路一条都不记,文件树 a → b 之后后退回一句"没有更早的位置了"。
   */
  function openFromTree(rel: string, line?: number): void {
    noteOpenRef.current = rel
    void openFile(rel, line)
  }
  /**
   * 代码里敲了一笔、md 预览里点了一下任务框 → 改内存里这份源文本,**落盘什么都不用做**:下面那个 auto-save
   * 看到 `dirty` 就会在 800ms 后存,冲突横幅、保存按钮、脏点全是现成的。
   *
   * `truncated` 那一档故意不给(见下面的传参):那种文件 `save()` 第一行就 return,改了也不会
   * 落盘 —— 屏幕上勾着、磁盘上没变,是最坏的那种"看起来成功了"。
   *
   * ⚠️ `useCallback` 在这儿**不是优化是必需**:MarkdownView 是 memo 的,每次渲染新建一个箭头
   * 函数会让它恒不命中 ⇒ 每次重渲染都重写一遍正文的 innerHTML ⇒ 读者拖好的选区被折叠
   * (整段在 ui-shared.tsx 的 MarkdownView 上)。
   */
  const onEdit = useCallback((next: string): void => {
    // ref 当场就跟上:收框和存盘常在同一拍里,等不到下一次渲染(见 mdCommitRef;代码里的那种
    // 是单独改一个字符串,放回去紧接着就存)。
    contentRef.current = next
    dirtyRef.current = true
    setContent(next)
    setDirty(true)
  }, [])
  /** Save the open file. `force` skips the mtime check (「用我的覆盖」). Returns false
   *  only when the edits are still unsaved (conflict / write error) — callers use it to
   *  hold off on switching files. */
  async function save(force = false): Promise<boolean> {
    // ⚠️ `openSrc` 这一格是这里的**第二道闸**(第一道是编辑器的 readOnly)。验证镜像是
    //    rsync --delete 的下游、而且 `fs` 恒绑项目根 —— 真写下去是往**项目里**那个同名
    //    文件覆盖。两道都留着:readOnly 是"改不动所以 dirty 不了",这一条是"就算 dirty 了
    //    也不写"(比如将来有人加一条绕过编辑器直接 setContent 的路)。
    if (!selected || truncated || !dirtyRef.current || openSrc === 'verify') return true
    const text = contentRef.current
    const going = fs.write(selected, text, force ? 0 : mtimeRef.current)
    writingRef.current = going
    const r = await going
    if (r.ok) {
      mtimeRef.current = r.mtime
      // 写盘那一会儿里又敲了字的话,新敲的还没存。
      if (contentRef.current === text) {
        dirtyRef.current = false
        setDirty(false)
      }
      setConflict(false)
      return true
    }
    if (r.conflict) setConflict(true)
    return false
  }
  /** 开/关 .html 预览(只有 html 有这颗按钮:pdf/音视频没有源码那一侧可切)。开的时候必须
   *  重新问一次主进程要 URL —— 那个调用同时是授权动作(它把这个文件的根目录登记进
   *  selena-preview: 的白名单),见 shared/api/fs.ts。 */
  async function toggleHtmlPreview(): Promise<void> {
    if (previewSrc) {
      setPreviewSrc('')
      return
    }
    if (!selected) return
    // 先落盘再预览:iframe 看的是磁盘,不先存的话第一眼就是旧的。存不下去(冲突)就不进预览,
    // 让那条横幅去说话。
    if (dirty && !(await save())) return
    const url = await fs.previewUrl(selected)
    if (!url) return
    setShowDiff(false)
    setPreviewKey((k) => k + 1)
    setPreviewSrc(url)
  }
  // Auto-save: flush edits ~800ms after the last keystroke (the timer resets on each
  // content change). Blur saves too, via CodeEditor's onBlur below. Paused while a
  // conflict banner is up — retrying would just fail again until the user resolves it.
  useEffect(() => {
    if (!autoSave || !dirty || truncated || !selected || conflict) return
    const t = setTimeout(() => {
      void save()
    }, 800)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSave, dirty, content, conflict])
  // Chat↔editor bridge (P1-10a): register the imperative opener; consume a request
  // that arrived pre-mount, else restore the project's last-open file (P1-7). Reads
  // openFile via a ref so the command never captures a stale save() closure.
  const openFileRef = useRef(openFile)
  openFileRef.current = openFile
  // 同 openFileRef:桥上那个 effect 是空依赖的,直接闭包住 save 会永远停在首次渲染那一份
  // (它读 selected / dirty / content,停住就等于存的是老内容)。
  const saveRef = useRef<SaveTarget>(async () => null)
  saveRef.current = async () => {
    if (!selected) return null
    mdCommitRef.current?.()
    // 后两样是 save() 自己也会放过去的(什么都没写就回 true)—— 在这儿不能算「存了」。
    if (!dirtyRef.current || truncated || openSrc === 'verify') return { path: selected, result: 'clean' }
    return { path: selected, result: (await save()) ? 'saved' : 'failed' }
  }
  useSaveOnUnmount(async () => {
    await writingRef.current?.catch(() => {})
    return dirtyRef.current ? saveRef.current() : null
  }, mdCommitRef)
  // 同 saveRef。
  const openDocRef = useRef<() => OpenDoc | null>(() => null)
  openDocRef.current = () =>
    selected
      ? {
          path: selected,
          // 用到时才读:另存为先拿到这一份、再去问路径,而改块框里的字正是问的那一刻才写回来的。
          get text() {
            return image || truncated ? null : contentRef.current
          },
          dirty,
          root: openSrc === 'verify' ? (verify?.dir ?? '') : null,
          settled: () => {
            if (selRef.current !== selected) return
            dirtyRef.current = false
            setDirty(false)
          }
        }
      : null

  // ── 文件树的键盘操作(⌥M j e 跳进来之后)────────────────────────────────────
  //
  // 2026-08-17 从 `.editor__tree` 的内联 onKeyDown 搬到这里,换成**分层裸键表**驱动
  // (renderer/emacs/bare-keys.ts 的 `filetree` 层 + 继承来的 `list`)。逻辑一行没改,
  // 变的是这些动作从此**有名字** —— 于是 `?` 面板列得出来、`⌥M h m` 查得到。
  //
  // ⚠️ 光标是**焦点**,不是某个 state —— 与隔壁 Git 改动列表刻意不同,那边 ↑↓ 直接改
  //    `sel`(选中即显示 diff,便宜且正是你要看的),而这里"选中"等于**打开文件**:
  //    按住 ↓ 划过十行就是把十个文件挨个读进 Monaco、还会把上次的光标位置全冲掉。
  //    所以移动只动焦点,Enter 才真的打开 —— VSCode 的资源管理器也是这个契约。
  const treeRows = (): HTMLElement[] => [
    ...(treeBoxRef.current?.querySelectorAll<HTMLElement>('.ftree__row[data-rel]') ?? [])
  ]
  /** 光标此刻落在哪一行上,以及那一行是什么。没落在任何一行上给 null。 */
  const treeRowAt = (): { el: HTMLElement; rel: string; isDir: boolean } | null => {
    const rows = treeRows()
    const at = rows.indexOf(document.activeElement as HTMLElement)
    if (at < 0) return null
    const rel = rows[at].dataset.rel
    if (!rel) return null
    return { el: rows[at], rel, isDir: rows[at].classList.contains('ftree__row--dir') }
  }
  const focusTreeRow = (to: number, rows: HTMLElement[]): void => {
    rows[to].focus()
    rows[to].scrollIntoView({ block: 'nearest' })
  }
  /**
   * 等树上 `rel` 那一行出现再干活 —— 摊开触发的 `fs.list` 是异步的,而且**一层一跳**,所以
   * 按 rAF 轮询到它出现为止。上限按时间不按帧数(同 ui-shared 的 focusSoon:rAF 在窗口不可见
   * 时会降到 1Hz)。到点还没出现就放弃,什么都不做。
   *
   * `gen`:同一个代次计数器下,**后来的那次作废前面还在等的**。只有"定位当前文件"那两处
   *    (doOpen 末尾 + revealFileInTree)共用 revealGen —— 连着打开两个深层文件,前一个的
   *    fs.list 晚到时会把树拽回旧的那一个。不拿 selRef 比路径:doOpen 里 setSelected 还没
   *    提交、第一拍就找到行的时候,selRef 仍是上一个文件,会把这一次误判成过期。
   * ⚠️ returnTreeFocus 刻意**不**进这个代次:新建文件时它和 doOpen 的定位同时在等,共用一个
   *    就互相作废,焦点掉到 body(tree-inline-focus.test 的 ★a 当场红过)。
   *
   * `fn` 回 `false` = 这一刻还不能下结论,接着等(同一个上限)。
   *
   * `function` 声明而不是箭头:doOpen 写在这上面,而它要用这一个。
   */
  function whenTreeRow(
    rel: string,
    ms: number,
    fn: (el: HTMLElement) => false | void,
    gen?: { current: number }
  ): void {
    const deadline = performance.now() + ms
    const seq = gen ? ++gen.current : 0
    const tick = (): void => {
      if (gen && seq !== gen.current) return
      const el = treeBoxRef.current?.querySelector<HTMLElement>(`.ftree__row[data-rel="${CSS.escape(rel)}"]`)
      if (el && fn(el) !== false) return
      if (performance.now() < deadline) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }
  /**
   * 这一行是不是**整行**都在树的可视区里。上沿扣掉 sticky 的头条(.editor__tree-head)——
   * 行滚到它底下时 getBoundingClientRect 照样算"在盒子里",眼睛却看不见。
   */
  function treeRowInView(el: HTMLElement): boolean {
    const box = treeBoxRef.current
    if (!box) return false
    const b = box.getBoundingClientRect()
    const head = box.querySelector('.editor__tree-head')
    const top = head ? head.getBoundingClientRect().bottom : b.top
    const r = el.getBoundingClientRect()
    return r.top >= top && r.bottom <= b.bottom
  }
  /**
   * **行内态收尾之后,把焦点接回树里的某一行**(2026-09-25,顺着会话列表那条同类 bug 排出来的)。
   *
   * 没有它的后果:改完名字 / 新建完 / 删完一行,那个就地输入框(或那一行)被卸载,焦点掉到
   * `body`。而 `.editor__tree-files` 的 onKeyDown 是**冒泡** handler、层栈又来自
   * `activeElement.closest('[data-focus-region]')` —— 两条路同时断,整棵树从此哑掉,
   * n / p / r / d 一记都不响,**而且一声不吭**。四条路(r 提交 / r 取消 / a / d)全中。
   *
   * ⚠️ **必须等**,不能同步 focus:成功那几条都跟着 `setTreeKey(k+1)`,整棵树重建一遍,
   *    `fs.list` 是异步的 —— 这一拍那一行根本还不在 DOM 里。所以按 rAF 轮询到它出现为止
   *    (上限按时间不按帧数,同 ui-shared 的 focusSoon:rAF 在窗口不可见时会降到 1Hz)。
   * ⚠️ 判"抢不抢"要等**找到那一行的那一刻**再判,不能在进门时判:进门时焦点还在那个
   *    正要被卸载的输入框上,一律会被判成"别人的",于是一次都不还。
   */
  /**
   * 正文里点了一个目录(`e2e/labs/`)—— 切回文件档,把它连同祖先一起摊开,焦点落到那一行上。
   *
   * 和 returnTreeFocus 同样得**等**那一行出现(摊开触发的 `fs.list` 是异步的),但不判
   * focusHomeless:这一下就是人刚点的,焦点此刻在聊天里那颗按钮上,本来就该被接走。
   */
  const revealDirInTree = (rel: string): void => {
    setTreeMode('files')
    expandAncestors(`${rel}/x`)
    whenTreeRow(rel, 1500, (el) => {
      el.focus()
      el.scrollIntoView({ block: 'center' })
    })
  }
  const revealDirRef = useRef(revealDirInTree)
  revealDirRef.current = revealDirInTree

  /**
   * **在文件树中定位一个文件**(2026-12-14)—— 树头那颗准星、点编辑器顶栏的路径(都是当前文件)、
   * ⌥M f t / ⌃X ⌃J(右侧单独打开的文件标签也算,所以由那头给路径)都落在这一个函数上。
   *
   * 和 doOpen 末尾那次自动定位的区别,全是"这一下是人要的":
   *  · 切回「文件」档、左列收着就摊开 —— 自动那次不切,理由写在那边;
   *  · **清掉过滤词**:过滤态下画的是 FilteredTree(只有命中、而且有自己的本地折叠),
   *    人问的是"它在**这棵树**里哪儿",不是"它在不在这批命中里";
   *  · 不管看不看得见都滚到正中、焦点落到那一行(接着按 n/p 就是在它旁边走)、再闪一下 ——
   *    文件一多,"滚过来了"不等于"看见了"。
   *
   * 项目外的绝对路径(「外部」便签里的)和验证镜像里的文件不在这棵树上,直接不做:
   * 入口那头已经按同一个判据不画 / 不响应(canRevealInTree)。
   */
  const canRevealInTree = (rel: string | null): rel is string =>
    rel !== null && rel !== '' && !rel.startsWith('/') && openSrc === 'project'
  const revealFileInTree = (rel: string): void => {
    if (treeCollapsed) toggleTreeCollapsed()
    setTreeMode('files')
    setTreeFilter('')
    expandAncestors(rel)
    whenTreeRow(rel, 3000, (el) => {
      // preventScroll:focus 自带的那次滚动是 nearest,会先把树抖一下再被下面那句改到正中。
      el.focus({ preventScroll: true })
      el.scrollIntoView({ block: 'center' })
      // 闪一下。用 class + 定时摘,不用 animationend:动效关掉时时长是 0,不赌那一记事件。
      // 先摘再 reflow 再挂 —— 连按两次时第二次也得重新闪。
      el.classList.remove('is-located')
      void el.offsetWidth
      el.classList.add('is-located')
      window.setTimeout(() => el.classList.remove('is-located'), 1200)
    }, revealGen)
  }
  /**
   * 编辑器顶栏那段路径的属性 —— 点它 = 在文件树中定位(revealFileInTree 的第二个入口)。
   * 定位不了的(外部文件 / 验证镜像)保持原样:一段不响应的灰字,不挂手型。
   * 不改成 `<button>`:它是一段会被省略号截断的等宽路径,换成按钮要把整套按钮样式再摘掉一遍;
   * 键盘那条路是 ⌥M f t。
   */
  const pathRevealProps = (rel: string): React.HTMLAttributes<HTMLSpanElement> =>
    canRevealInTree(rel)
      ? {
          className: 'editor__path editor__path--reveal',
          title: `${rel}\n点击:在文件树中定位(⌥M f t)`,
          onClick: () => revealFileInTree(rel)
        }
      : { className: 'editor__path', title: rel }
  const revealFileRef = useRef(revealFileInTree)
  revealFileRef.current = revealFileInTree

  /**
   * ⌥M j e 的落点:左列里**接得住键的那一处**。文件档落在打开着的那一行(没有就第一行),接着按 n / p
   * 就在走;搜索档落搜索框;Git / 验证档落列容器。左列收着就先展开。
   *
   * ⚠️ 文件档不能停在列容器上:行导航挂在里层的 `filetree` 上,容器收到的键到不了那儿。也不写成
   *    "容器一拿到焦点就转给某一行" —— 点树的空白处同样会让容器拿焦点,那时不该跳行。
   *
   * 按 rAF 重试到真落上为止、按时间封顶(同 focusRegion):面板可能还藏着(那时 focus 静默失效)。
   * 树还没列出来(刚挂载 / 刚展开)时先停在容器上 —— 不然这一会儿敲的字全进了来处的输入框 ——
   * 等打开着的那一行长出来;800ms 还没有(文件没了)就落第一行。
   */
  const focusTreeColumn = (): void => {
    if (treeCollapsed) toggleTreeCollapsed()
    const t0 = performance.now()
    const want = selRef.current ?? localStorage.getItem(editorFileKey(projectId))
    const patience = want && !want.startsWith('/') && treeRows().length === 0 ? 800 : 0
    let parked = false
    const tick = (): void => {
      // 等的时候人自己走了(点回去打字、跳去别的面板)就不再抢。落在**这块**面板别处的不算走:
      // 正文里的 md 预览打开时自己会抢一次焦点。
      const here = document.activeElement
      if (parked && (isTypingTarget(here) || !(focusHomeless() || rootRef.current?.contains(here)))) return
      const age = performance.now() - t0
      const box = treeBoxRef.current
      const rows = treeMode === 'files' ? treeRows() : []
      const sel = rows.findIndex((r) => r.classList.contains('is-selected'))
      const at = sel < 0 && rows.length > 0 && age >= patience ? 0 : sel
      const to = at >= 0 ? rows[at] : ((treeMode === 'search' && box?.querySelector<HTMLElement>('.search__input')) || box)
      if (at >= 0) focusTreeRow(at, rows)
      else to?.focus({ preventScroll: true })
      const landed = to !== null && document.activeElement === to
      parked ||= landed
      if ((!landed || (treeMode === 'files' && at < 0)) && age < 1500) requestAnimationFrame(tick)
    }
    tick()
  }
  const focusTreeRef = useRef(focusTreeColumn)
  focusTreeRef.current = focusTreeColumn

  const returnTreeFocus = (rel: string | null, gone?: string): void => {
    if (!rel) return
    whenTreeRow(rel, 1500, (el) => {
      // 焦点还停在刚删掉的 `gone` 那一行上:列表没重读回来,它还没卸载。这时去问"焦点无家可归吗"只会
      // 得到"没有",于是一次都不还,等它卸载焦点就掉到 body —— 所以接着等,等它没了再问。
      const here = document.activeElement
      if (gone && gone !== rel && here instanceof HTMLElement && here.dataset.rel === gone) return false
      // 人在这期间自己点到别处去了就别抢(同 focus-return.ts 的闸②)。
      if (focusHomeless()) {
        el.focus()
        el.scrollIntoView({ block: 'nearest' })
      }
      return undefined
    })
  }
  /**
   * ⌃V / ⌃⇧V:翻一屏 —— 挪的是**焦点所在的那一行**(2026-09-20)。
   *
   * 在这之前这一记键根本不属于文件树:`onTreeKeyDown` 里 `listNavKey` 不认就原样 return,
   * 于是它冒到 window 上 `emacs-scroll.ts` 那道监听里,而 `pick()` 的第二遍兜底取的是
   * **最近挂载的那个没登记 focusWithin 的容器** —— 也就是背后那条对话。表现是"人在文件树里
   * 按 ⌃V,翻走的是聊天记录"。同一天在 helm / 待办 / magit 那几处修的是这件事的另一半
   * (键归对了但不动光标),这里是键压根没归对。
   *
   * ⚠️ 按行的实际位置算(`pageRowIndex`):树行等高,但**折叠状态一变行数就变**,而且搜索
   *    模式下那一列不是树。量出来的永远对,算出来的要跟着模式走。
   */
  const pageTreeRow = (dir: 1 | -1): void => {
    const rows = treeRows()
    const box = treeBoxRef.current
    if (rows.length === 0 || !box) return
    const at = rows.indexOf(document.activeElement as HTMLElement)
    const sel = rows.findIndex((r) => r.classList.contains('is-selected'))
    const from = at >= 0 ? at : sel >= 0 ? sel : 0
    const tops = rows.map((r) => r.getBoundingClientRect().top)
    focusTreeRow(pageRowIndex(tops, from, dir, pageSpan(box)), rows)
  }
  const moveTreeRow = (nav: Exclude<ListNav, null>, n: number): void => {
    const rows = treeRows()
    if (rows.length === 0) return
    const at = rows.indexOf(document.activeElement as HTMLElement)
    // 还没落在任何一行上(刚跳进来):从**打开着的那个文件**起步,没有就按方向取两端 ——
    // 「跳进来按一下 ↓ 却回到第一行」会读成"它把我弹走了"。
    const open = rows.findIndex((r) => r.classList.contains('is-selected'))
    focusTreeRow(moveRowCursor(at, open, nav, rows.length, n), rows)
  }
  /** 跳到所在目录的那一行。已经在最外层就说一声。 */
  const toParentRow = (rel: string): void => {
    const rows = treeRows()
    const at = rows.findIndex((r) => r.dataset.rel === dirName(rel))
    if (at < 0) message('已经在最上面一层了')
    else focusTreeRow(at, rows)
  }
  /** 打开给人看一眼,焦点留在这一行 —— 于是 n、空格、n、空格能一路看下去。 */
  const peekFromTree = (rel: string): void => {
    peekRef.current = rel
    openFromTree(rel)
  }
  const createHere = (mode: 'create-file' | 'create-dir'): void => {
    const row = treeRowAt()
    // 落点规则和右键菜单逐字相同:「新建 goes INTO a folder, or NEXT TO a file」。
    // 光标不在任何一行上时落在项目根 —— 那正是 `newFileHere` 在什么都没开时的行为。
    const parent = row ? (row.isDir ? row.rel : dirName(row.rel) || '.') : '.'
    setTreeFilter('') // 过滤态渲染的是 FilteredTree,输入框会长在一棵没挂载的树上
    setTreeEdit({ mode, parent, from: row?.rel })
    if (parent !== '.') expandAncestors(parent + '/x')
  }
  // ── 过滤框 ⇄ 树 ──
  const focusTreeFilter = (): void => {
    filterThen.current = null // 回来改词了,还没等到结果的那一记不算数了
    const input = treeBoxRef.current?.querySelector<HTMLInputElement>('.ftree__filter-input')
    input?.focus()
    input?.select()
  }
  /** 从过滤框往下走之前,先等眼前这个词的结果画出来 —— 不等的话落在上一批结果上,那一行转眼就没了。 */
  const whenFiltered = (go: (rows: HTMLElement[]) => void): void => {
    const run = (): void => {
      const rows = treeRows()
      if (rows.length === 0) message('没有匹配的文件')
      else go(rows)
    }
    if (filterBusy) filterThen.current = run
    else run()
  }
  /** Esc:回到进框之前那一行。它被过滤掉了就落打开着的那个文件,再不行第一行。 */
  const leaveTreeFilter = (): void =>
    whenFiltered((rows) => {
      const back = rows.findIndex((r) => r.dataset.rel === beforeFilter.current)
      const at = back >= 0 ? back : rows.findIndex((r) => r.classList.contains('is-selected'))
      focusTreeRow(Math.max(0, at), rows)
    })
  /** ⏎:打开第一个**文件**(第一行多半是它所在的目录),等于走到那一行再按 ⏎。 */
  const openFirstHit = (): void => {
    if (!treeFilter.trim()) return message('先敲文件名,再按 ⏎ 打开第一个')
    whenFiltered((rows) => {
      const at = rows.findIndex((r) => !r.classList.contains('ftree__row--dir'))
      focusTreeRow(Math.max(0, at), rows)
      rows[at]?.click() // 目录全折着就只走到第一行,不替他开
    })
  }
  /** 上一记 w 复制的是哪一行 —— 紧接着再按一次换成相对路径。 */
  const copiedPath = useRef<string | null>(null)
  const treeKeymap = useKeymap('filetree', {
    'next-row': (n) => moveTreeRow('next', n),
    'prev-row': (n) => moveTreeRow('prev', n),
    'first-row': () => {
      const rows = treeRows()
      if (rows.length > 0) focusTreeRow(0, rows)
    },
    'last-row': () => {
      const rows = treeRows()
      if (rows.length > 0) focusTreeRow(rows.length - 1, rows)
    },
    'open-row': () => {
      const row = treeRowAt()
      if (!row) return false
      // 开合和打开都点那一行自己:过滤态的文件夹有自己的一份折叠(FilteredTree),不是 `expanded`。
      row.el.click()
      return true
    },
    // → 只对文件夹有意义,而且**只在"还能往那个方向走"时才吞掉这一记** ——
    // 已经展开了还按 →,那一记该留给浏览器(容器本身还能横向滚动)。返回 false 就是在说这件事。
    // ← 没得收就往上走一层(treemacs / VSCode 都是这样),于是连按几下能从深处退出来。
    'expand-row': () => {
      const row = treeRowAt()
      if (!row?.isDir || row.el.getAttribute('aria-expanded') === 'true') return false
      row.el.click()
      return true
    },
    'collapse-row': () => {
      const row = treeRowAt()
      if (!row) return false
      if (row.el.getAttribute('aria-expanded') === 'true') row.el.click()
      else toParentRow(row.rel)
      return true
    },
    'parent-row': () => {
      const row = treeRowAt()
      if (!row) return false
      toParentRow(row.rel)
      return true
    },
    // 光标不在行上(「外部」那几行、框旁边的 ×)时 ⇥ / ⇧⇥ 还给浏览器,走得出去。
    'toggle-row': () => {
      const row = treeRowAt()
      if (!row) return false
      if (row.isDir) row.el.click()
      else peekFromTree(row.rel)
      return true
    },
    'collapse-all': () => {
      const row = treeRowAt()
      if (!row) return false
      const rows = treeRows()
      const open = rows.filter((r) => r.getAttribute('aria-expanded') === 'true')
      if (open.length === 0) message('没有展开着的文件夹')
      // 里层的行马上就没了,焦点先挪到它最外层那个目录上。
      const top = row.rel.split('/')[0]
      focusTreeRow(rows.findIndex((r) => r.dataset.rel === top), rows)
      if (treeFilter.trim()) {
        // 过滤结果的开合是 FilteredTree 自己的一份,不碰项目树记着的那份。
        for (const r of open) r.click()
      } else {
        setExpanded(new Set())
        persistExpanded(new Set())
      }
      return true
    },
    'preview-row': () => {
      const row = treeRowAt()
      if (!row) return false
      if (row.isDir) message('这是文件夹,按 ⇥ 展开')
      else peekFromTree(row.rel)
      return true
    },
    'find-in-panel': focusTreeFilter,
    'quit-panel': () => leavePanel(), // 树是常驻的一列,离开不收它
    'copy-path': () => {
      const row = treeRowAt()
      if (!row) return false
      const again = copiedPath.current === row.rel
      copiedPath.current = again ? null : row.rel
      const text = again || !projectDir ? row.rel : `${projectDir}/${row.rel}`
      window.api.clipboard.writeText(text)
      message(`已复制${again ? '相对路径' : ''}:${text}`)
      return true
    },
    // ── a / + / r / d / o ────────────────────────────────────────────────────
    //
    // 几记都**照抄右键菜单里已有的那几条**,共用同一批函数(startCreate 那段落点规则、
    // trashEntry、fs.reveal)。键盘另写一套的话,「新建建在哪儿」这种规则迟早两边漂开。
    'new-item': () => createHere('create-file'),
    'new-folder': () => createHere('create-dir'),
    'rename-item': () => {
      const row = treeRowAt()
      if (!row) return false
      setTreeFilter('')
      expandAncestors(row.rel)
      setTreeEdit({ mode: 'rename', rel: row.rel })
      return true
    },
    /**
     * 删除 —— **两步**,和右键菜单里那条(`menuConfirm`)是同一个契约:第一次按 d 只是
     * 把这一行"上膛",第二次才真删。
     *
     * 为什么不是弹一个确认框:这个仓库里没有确认框,菜单那条用的就是两步点击。为一记键
     * 引进第三种确认形状,代价是以后每处删除都要挑一种。
     *
     * ⚠️ 上膛必须**看得见**(下面那条 strip)。看不见的话第一次按 d 就是一记哑键,
     *    而用户的下一个动作是再按一次 —— 那正好把东西删了,还以为自己只按了一次。
     *    删除走系统回收站(fs.trash),不是硬删,所以最坏情况可恢复。
     */
    'delete-item': () => {
      const row = treeRowAt()
      if (!row) return false
      if (delArm === row.rel) {
        setDelArm(null)
        void trashEntry(row.rel)
      } else setDelArm(row.rel)
      return true
    },
    'reveal-item': () => {
      const row = treeRowAt()
      // 远程项目上这也是空枪(同树右键那两行的理由)—— 键位不消费,让上一层的默认行为接手,
      // 总比"按了跟没按一样"的死寂强。
      if (!row || engineRemote) return false
      fs.reveal(row.rel)
      return true
    },
    // mac 上系统不代劳这一记。光标不在行上时开的是项目根那份,同右键空白处。
    'open-menu': () => {
      const row = treeRowAt()
      const r = (row?.el ?? treeBoxRef.current!).getBoundingClientRect()
      openTreeMenu(row?.rel ?? '.', row?.isDir ?? true, r.left, r.bottom)
    }
  })
  const onTreeKeyDown = (e: React.KeyboardEvent): void => {
    // 上膛只对**紧接着的那一记 d** 有效。按了别的键(包括走到另一行)就解除 ——
    // 停在那儿的话,你走开又回来随手按个 d 就删了。
    if (delArm !== null && e.key !== 'd') setDelArm(null)
    if (e.key !== 'w') copiedPath.current = null
    // 组字中的键(过滤框、改名框里的 ↓ 是翻候选)一概不碰。
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    // ⌃S = `/`(列表里的「找」就是那个框)。在框里再按一次是把词选中重打。改名 / 新建那个框里不接:
    // 焦点一走就等于提交,名字才打了一半。
    const search = kbRef.current['isearch-forward']
    if (search && eventSignature(e.nativeEvent) === search && !(e.target as Element).matches('.ftree__edit')) {
      e.preventDefault()
      focusTreeFilter()
      return
    }
    // ① 裸键(⇧F10 右键菜单也在里面)。输入框让路在分发器里 —— 重命名和新建那个就地输入框归它自己(那是在移动文字光标)。
    treeKeymap.onKeyDown(e)
    if (e.defaultPrevented) return
    // ② ⌃V / ⌃⇧V 翻一屏。⚠️ `stopPropagation` 不能省:不拦的话这一记还会冒到 window 上
    //    那道监听里,把背后那条对话也翻一屏(见 pageTreeRow 的头注)。
    const pageDir = pageScreenDir(e.nativeEvent)
    if (pageDir) {
      e.preventDefault()
      e.stopPropagation()
      const n = takeOptionalArg() // ⌃U N ⌃V 是 N 行,不是 N 屏
      if (n === null) pageTreeRow(pageDir)
      else moveTreeRow(pageDir === 1 ? 'next' : 'prev', n)
      return
    }
    // ③ ⌃N / ⌃P 那半边:带修饰键,进不了裸键表,但和 n / p 是同一件事。
    const nav = listNavKey(e.nativeEvent)
    if (!nav) return
    e.preventDefault()
    moveTreeRow(nav, takeArg())
  }
  /**
   * ⌘N / ⌥M f n —— 在文件树里**就地**长出一个新文件的名字输入框。
   *
   * 落点规则和右键菜单那条 `startCreate` **必须一样**,所以两处写的是同一句话:
   * 「新建 goes INTO a folder, or NEXT TO a file」。快捷键这条只可能拿到 `selected`
   * (当前打开的那个文件,树里高亮的就是它),所以恒走"建在它旁边"那一半;什么都没开
   * 时落在项目根上。
   *
   * 三件收尾都不是可省的:
   *  · `setTreeMode('files')` —— 快捷键可能在 git 模式下按(右键菜单那条不可能),
   *    左列那时根本不是文件树,输入框会长在一棵没挂载的树上。
   *  · `setTreeFilter('')` —— 过滤态渲染的是 FilteredTree,同一个坑(见 leaveFilter 那句)。
   *  · `expandAncestors` —— 目标文件夹折叠着的话,那一行不在 DOM 里。
   *
   * 焦点不用管:那个 `<input autoFocus>` 挂载即聚焦(TreeEditInput)。
   */
  function newFileHere(): void {
    const parent = selected ? dirName(selected) || '.' : '.'
    setTreeMode('files')
    setTreeFilter('')
    setTreeEdit({ mode: 'create-file', parent })
    if (parent !== '.') expandAncestors(parent + '/x')
  }
  // 同 saveRef:桥上那个 effect 是空依赖的,直接闭包住 newFileHere 会永远停在首次渲染那一份
  // —— 它读 `selected`,停住就等于新文件永远建在项目根上。
  const newFileRef = useRef(newFileHere)
  newFileRef.current = newFileHere
  const movedRef = useRef<(from: string | null, to: string | null) => void>(() => {})
  // Guard the one-time initial open so StrictMode's mount→cleanup→mount double-invoke
  // doesn't run it twice: the 2nd run would see pending already consumed (null) and
  // restore the localStorage last-file OVER the file the user just clicked. Persists
  // across the strict double-invoke (same fiber) but resets on a REAL remount (project
  // switch / pane reopen), where re-consuming pending / restoring last-file is correct.
  const didInitRef = useRef(false)
  useEffect(() => {
    cmdRef.current = {
      openFile: (p, line, endLine, lines) => {
        setTreeMode('files')
        void openFileRef.current(p, line, endLine, undefined, lines)
      },
      // 把左列切到 git、停在**经典 SCM 面板**上。⚠️ 2026-08-17 起这条上没有 magit 的分叉了:
      // 键盘那条路(前缀键 / M-x)在 App 的 openGitFor 里就已经被 openMagitFor 截走,压根到
      // 不了这个桥 —— 而那正是"叫 magit 不该展开右侧面板"的实现方式(见那儿的注释)。
      openGit: (command) => {
        mdCommitRef.current?.()
        setTreeMode('git')
        if (command) sendGitCommand(command)
      },
      // 保存当前文件:主进程派下来的那几条路(⌘S、⌥M F S、⌃X ⌃S、M-x)都落在这儿。
      // Monaco 自己的 onKeyDown 也认 ⌘S(见 monaco-views.tsx)—— 两条路同时只会有一条真的跑:
      // 主进程按层解析到 save-file 时会 preventDefault,Monaco 那条就收不到这一记;
      // 万一层栈没报上去(尽力而为,见 layer-report.ts),主进程不认这一记、原样放行,
      // Monaco 那条接住。**两条都留着正是为了这个降级**,不是忘了删。
      save: () => saveRef.current(),
      // 新建文件(⌘N / ⌥M f n)。和 save 一样经 ref 取,理由见 newFileRef 那句。
      newFile: () => {
        newFileRef.current()
      },
      // 「在验证文件里打开」(`run_on_host` 工具卡上那颗)。落点三档,由卡那头从入参里的
      // artifacts glob 推出来(renderer/verify-target.ts):具体文件 → 展开并打开;一条
      // 可能命中好几个的 glob → 只把目录摊开,**不替他挑**;什么都没要 → 停在镜像根。
      //
      // ⚠️ 这块面板**没有镜像**时 `setTreeMode('verify')` 会被那个守卫 effect 当场拨回
      //    'files'(见 verify.dir 那段)。所以按钮的显隐在卡那头就按 `caps.hostExec` 判了 ——
      //    这里不是第二道闸,只是不会留下一个画得出来、点进去是空的档。
      openVerify: (dir, file) => {
        setTreeMode('verify')
        if (dir) expandVerifyTo(dir)
        if (file) void openFileRef.current(file, undefined, undefined, undefined, undefined, 'verify')
      },
      revealDir: (rel) => revealDirRef.current(rel),
      revealFile: (rel) => revealFileRef.current(rel),
      focusTree: () => focusTreeRef.current(),
      collapseTree: () => {
        if (!treeCollapsedRef.current) toggleTreeCollapsed()
      },
      doc: () => openDocRef.current(),
      fileHistory: (rel) => void fileHistoryRef.current(rel),
      moved: (from, to) => movedRef.current(from, to)
    }
    if (!didInitRef.current) {
      didInitRef.current = true
      const pend = pendingOpenRef.current
      pendingOpenRef.current = null
      // 「打开代码库管理」先于挂载到达(顶部状态条第一次被点)。它**不**代替恢复上次那个文件:
      // git 模式占的是左列 + 主区,而用户从这儿点回「文件」时主区不该是一片空白。treeMode
      // 也不会被恢复动作踢掉 —— 内部的 openFile 不碰它(只有桥上的 openFile 会切回 files)。
      if (pend && 'git' in pend) {
        setTreeMode('git')
        // 命令跟着一起来的(顶部状态条第一次被点时这块面板还没挂载)—— 再往下停一层,
        // 等经典面板挂载时消费。⚠️ 这里也没有 magit 的分叉了,理由同桥上那条 openGit。
        if (pend.command) sendGitCommand(pend.command)
      }
      if (pend && 'verify' in pend) {
        // 同 git 那条:切档归切档,主区该摊什么是另一件事 —— 带文件就开那个产物,没带就让
        // 下面的"恢复上次那个文件"接着跑(不然点进来主区是一片空白)。
        setTreeMode('verify')
        if (pend.dir) expandVerifyTo(pend.dir)
        if (pend.file) void openFileRef.current(pend.file, undefined, undefined, undefined, undefined, 'verify')
      }
      // 「这一记 pending 自己要打开一份正文吗」。git 档和"只切到验证档"都不要 —— 那时仍然
      // 恢复上次那个文件。⚠️ 两条都跑会是一次竞态:两个 await 谁后落地谁赢,而 `selected`
      //    连带 `openSrc` 一起被覆盖 ⇒ 正文是镜像的、标记写着项目(或者反过来)。
      // 定位目录 / 送焦点那两记同 git 档:不摊正文,主区照旧恢复上次那个文件。
      if (pend && 'revealDir' in pend) revealDirRef.current(pend.revealDir)
      if (pend && 'focusTree' in pend) focusTreeRef.current()
      const opensDoc = pend
        ? 'verify' in pend
          ? Boolean(pend.file)
          : !('git' in pend) && !('revealDir' in pend) && !('focusTree' in pend)
        : false
      if (pend && 'path' in pend) {
        const then = pend.then && { reveal: revealFileRef, history: fileHistoryRef }[pend.then]
        // 等它开完再定位:开文件自己也会去树里找那一行,后到的那次作数。
        void openFileRef.current(pend.path, pend.line, pend.endLine, undefined, pend.lines).then(() => then?.current(pend.path))
      } else if (!opensDoc) {
        const last = localStorage.getItem(editorFileKey(projectId))
        // ⚠️ `silent` —— 恢复上次那个文件不是人点的。它早被删掉时,一进「代码」tab 就迎面
        //    一条"打不开",而人根本没要求打开它。
        if (last) void openFileRef.current(last, undefined, undefined, true)
      }
    }
    return () => {
      cmdRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Conflict banner「重新加载」: throw away the local edits and take the disk version
   *  (what the AI just wrote), re-baselining the mtime. */
  async function reloadFromDisk(): Promise<void> {
    const p = selRef.current
    if (!p) return
    const r = await fs.read(p)
    if (!r) return
    mtimeRef.current = r.mtime
    setContent(r.content)
    setRead(r)
    setDirty(false)
    setConflict(false)
    setDocVersion((v) => v + 1)
  }

  /** Commit the tree's inline editor (create file/folder or rename). */
  async function submitTreeEdit(name: string): Promise<void> {
    const ed = treeEdit
    setTreeEdit(null)
    if (!ed) return
    // 收尾之后焦点该落回哪一行(见 returnTreeFocus)。起手指向"原地"(见 editOrigin),
    // 成功之后再改指向新名字。
    // ⚠️ `finally` 里还,所以**失败那几条也还**:名字非法 / 重名冲突时人还站在树里,
    //    焦点掉了他连重按一次 r 都做不到,只能先拿鼠标点一下树。
    const back = { rel: editOrigin(ed) }
    try {
      const n = name.trim()
      if (!n || n.includes('/') || n.includes('\\') || n === '.' || n === '..') return
      setFsErr('')
      if (ed.mode === 'rename') {
        const dir = dirName(ed.rel)
        const to = dir ? `${dir}/${n}` : n
        if (to === ed.rel) return
        const r = await fs.rename(ed.rel, to)
        if (!r.ok) {
          setFsErr(r.error)
          return
        }
        back.rel = to
        followMove(ed.rel, to) // the open file may BE it, or live inside it
        if (clip?.rel === ed.rel) setClip(null) // a clipboard entry that no longer exists
        setTreeKey((k) => k + 1)
      } else {
        const p = ed.parent === '.' ? n : `${ed.parent}/${n}`
        const r = await fs.create(p, ed.mode === 'create-dir')
        if (!r.ok) {
          setFsErr(r.error)
          return
        }
        back.rel = p
        setTreeKey((k) => k + 1)
        if (ed.mode === 'create-file') void openFileRef.current(p)
        else expandAncestors(p + '/x') // expand the new folder itself
      }
    } finally {
      returnTreeFocus(back.rel)
    }
  }
  /** Follow the open file through a move: it was the moved entry, or lives inside a
   *  moved folder. Same rule as rename — the editor must not keep showing a stale path. */
  function followMove(from: string, to: string): void {
    if (selRef.current === from) setSelected(to)
    else if (selRef.current?.startsWith(from + '/')) setSelected(to + selRef.current.slice(from.length))
  }
  /** 桥上那条 `moved` 的落点 —— 和树自己的改名 / 删除同一套善后。 */
  movedRef.current = (from, to) => {
    if (from && to) followMove(from, to)
    else if (from) dropIfGone(from)
    setTreeKey((k) => k + 1)
  }
  /** `rel` 从盘上没了:开着的正是它(或它里面的)就别再画一份幽灵。 */
  function dropIfGone(rel: string): void {
    if (selRef.current === rel || selRef.current?.startsWith(rel + '/')) {
      setSelected(null)
      setDirty(false)
    }
    if (clip && (clip.rel === rel || clip.rel.startsWith(rel + '/'))) setClip(null) // 粘贴到一半被删了
  }
  /** 粘贴 into `dir`: a cut moves (name clash fails loudly), a copy duplicates (main
   *  auto-uniquifies, so 复制→粘贴 into the same folder is the way to duplicate). */
  async function pasteInto(dir: string): Promise<void> {
    const c = clip
    closeTreeMenu()
    if (!c) return
    setFsErr('')
    if (c.cut) {
      const dest = dir === '.' ? baseName(c.rel) : `${dir}/${baseName(c.rel)}`
      if (dest === c.rel) {
        setClip(null) // 剪切后粘回原处 = 什么都没发生,别报一个"名字被占用"的错
        return
      }
      const r = await fs.rename(c.rel, dest)
      if (!r.ok) {
        setFsErr(r.error)
        return
      }
      followMove(c.rel, dest)
      setClip(null)
    } else {
      const r = await fs.copy(c.rel, dir)
      if (!r.ok) {
        setFsErr(r.error)
        return
      }
    }
    if (dir !== '.') expandAncestors(dir + '/x')
    setTreeKey((k) => k + 1)
  }
  /** 复制副本 — copy in place (next to the original). */
  async function duplicateEntry(rel: string): Promise<void> {
    closeTreeMenu()
    setFsErr('')
    const r = await fs.copy(rel, dirName(rel) || '.')
    if (!r.ok) {
      setFsErr(r.error)
      return
    }
    setTreeKey((k) => k + 1)
  }
  /** Tree context-menu delete (two-step confirmed): move to the OS trash. */
  async function trashEntry(rel: string): Promise<void> {
    // 删掉之后光标落在哪儿 —— **删之前**先把邻居记下来(删完那一行就没了,再问也问不到)。
    // 先看下一行,没有就看上一行;按 DOM 顺序取,也就是眼睛看到的顺序(同 treeRows 的口径)。
    // 失败时它指向的还是这一行本身,焦点原地还回去,正好。
    const rows = treeRows()
    const at = rows.findIndex((r) => r.dataset.rel === rel)
    const back = at < 0 ? null : ((rows[at + 1] ?? rows[at - 1] ?? rows[at]).dataset.rel ?? null)
    setTreeMenu(null)
    setMenuConfirm(false)
    setFsErr('')
    const r = await fs.trash(rel)
    if (!r.ok) {
      setFsErr(r.error)
      returnTreeFocus(rel)
      return
    }
    dropIfGone(rel)
    setTreeKey((k) => k + 1)
    returnTreeFocus(back, rel)
  }
  /** Left-column sash (P1-6): drag to resize, double-click resets, persisted.
   *  拖拽走 startSashDrag —— 这根条子右边就是 .html 预览的 iframe(下面那个 srcDoc),
   *  自己接 window 上的 mousemove/mouseup 会被子文档吃掉。见 ../sash.ts。 */
  function onTreeSashDown(e: ReactPointerEvent<HTMLElement>): void {
    const startX = e.clientX
    const startW = treeW
    let w = startW
    startSashDrag(e, {
      cursor: 'col-resize',
      onMove: (ev) => {
        w = Math.min(520, Math.max(180, startW + (ev.clientX - startX)))
        setTreeW(w)
      },
      onEnd: () => localStorage.setItem('selena.editorTreeW', String(Math.round(w)))
    })
  }

  // 打开着的这个文件「该怎么看」。没选文件时 'text' 只是个哑值,那一支渲染的是空态。
  const kind: FileKind = selected ? fileKind(selected) : 'text'
  // 预览配色:设置里的默认档 ?? 这个文件在工具栏上钉的那档(editor/preview-theme.tsx)。两份都
  // 无条件取(hook 不能按 kind 分支调),不是这一类文件时传空路径 = 恒等于默认档、不读覆盖表。
  const htmlTheme = usePreviewTheme(projectId, kind === 'html' && selected ? selected : '', 'html')
  const mdTheme = usePreviewTheme(projectId, kind === 'markdown' && selected ? selected : '', 'markdown')
  /**
   * 左列的报错条(打不开的那句话、改名/新建失败……)。**四档各画一份、是同一格**,换档时清掉 ——
   * 整段理由在 `setTreeMode` 上。抽成一个值是为了"四处长得一模一样"不靠抄。
   */
  const fsErrBar = fsErr ? (
    <div className="gitpanel__error" role="alert" title="点击关闭" onClick={() => setFsErr('')}>
      {fsErr}
    </div>
  ) : null

  return (
    // Resident: stays mounted while a site/doc tab shows (hidden, not unmounted) so unsaved
    // edits, tree/git state and the terminal survive; Monaco/xterm refit on reshow.
    // data-project: which project this pane belongs to. Panes are resident per project
    // and only one is visible, so tests (and anyone reading the DOM) need to tell them
    // apart — "is A's pane still mounted after switching to B?" is the whole point.
    // ⚠️ 隐藏走 `.is-hidden` 而**不是**行内 `style={{display:'none'}}`(2026-08-16 改)。
    // 右面板三档从前是三种机制(行内 style / class / 条件渲染),而"再次显示时 CSS animation
    // 会重跑"这条入场是挂在类名旁边那条规则上的 —— 行内 style 让这一块永远看不到那条规则。
    // ⚠️⚠️ 2026-09-04:那条规则**已经不是 `display: none`** 了。display:none 拆掉子树的布局,
    // 而预览 iframe 里那份文档的滚动偏移挂在布局上 —— 于是"切个项目,长稿翻到哪儿就没了"。
    // 现在是 `position:absolute + visibility:hidden + content-visibility:hidden`,而入场重播
    // 由同一条规则里的 `animation: none` 顶上(名字从 none 变回 overlay-in 会重新起一次)。
    // 四种藏法的实测表、以及为什么三样缺一不可,全在 styles.css 的 `.editor.is-hidden` 那段。
    <div ref={rootRef} className={`editor${active ? '' : ' is-hidden'}`} data-project={projectId}>
      <div className="editor__top">
      {/* ⚠️ 这里从前有个"magit 独占主区"的分叉:takeover 时左列和竖 sash 整段不渲染。
          2026-08-14 magit 改成弹窗之后**那个分叉没有了** —— 底下这层照常渲染,弹窗盖在上面。
          好处不只是好看:关掉 magit 时不用重建整棵左列(它带着展开状态和滚动位置)。 */}
      {/* --split (git mode): column-flex so the changes/graph split fills the height
          instead of scrolling the whole column. */}
      <div
        className={`editor__tree${treeMode === 'git' ? ' editor__tree--split' : ''}${treeCollapsed ? ' editor__tree--collapsed' : ''}`}
        style={{ width: treeCollapsed ? 32 : treeW }}
        ref={treeBoxRef}
        // ⌥M j e 在 Git / 验证档停在这儿,文件档等树列出来时也先停这儿(见 focusTreeColumn);
        // 跳转环回到这块面板时 focusRegion 找的也是它。tabIndex 不能少 —— 少了它 focus() 静默失效,
        // 表现成「面板切出来了,键盘却还在别处」。
        data-focus-region="editor"
        tabIndex={-1}
        // Right-click on empty tree space = the project-root menu (rows stopPropagation).
        onContextMenu={(e) => {
          if (treeMode !== 'files') return
          e.preventDefault()
          openTreeMenu('.', true, e.clientX, e.clientY)
        }}
        // ⚠️ 文件树的键盘处理不在这个容器上,在底下那个只在 files 模式渲染的
        //    `data-focus-region="filetree"` 上(onTreeKeyDown)—— 搜索 / Git 两档下挂着处理器的
        //    那个元素根本不存在,不用写 `if (treeMode !== 'files') return` 去筛。
      >
        <div className="editor__tree-head">
          {/* 三档之间**不做交叉淡入**(整列换内容),换成这条滑动指示条 —— 理由记在
              styles.css「视图切换」那段末尾:「文件」那一档是个没有根元素的 `<>` 片段,
              为了淡入套一层 div 会打乱 `.editor__tree--split` 给 Git 档用的那套 flex 纵列。
              收起时这一整段(三个模式的切换)不画 —— 32px 的窄轨放不下,留着也点不动。 */}
          {!treeCollapsed && (
            <div className="editor__treemode seg-track" ref={treeModeSeg}>
              <button
                type="button"
                className={`editor__treemode-btn${treeMode === 'files' ? ' is-active' : ''}`}
                {...(treeMode === 'files' ? { 'data-seg-on': '' } : {})}
                onClick={() => setTreeMode('files')}
              >
                文件
              </button>
              <button
                type="button"
                className={`editor__treemode-btn${treeMode === 'search' ? ' is-active' : ''}`}
                {...(treeMode === 'search' ? { 'data-seg-on': '' } : {})}
                // Clicking 搜索 itself means "search the project": a folder scope only ever
                // comes from the tree's 在此文件夹中搜索, and a sticky invisible narrowing is
                // how you end up believing a string isn't in the codebase.
                onClick={() => {
                  setSearchScope('')
                  setTreeMode('search')
                }}
              >
                搜索
              </button>
              <button
                type="button"
                className={`editor__treemode-btn${treeMode === 'git' ? ' is-active' : ''}`}
                {...(treeMode === 'git' ? { 'data-seg-on': '' } : {})}
                // ⚠️ 前缀是「代码库管理」不能动:e2e 那两条探针按 `title^=` 认这颗按钮。
                title="代码库管理 — 查看改动与提交历史(magit 走前缀键 j g 或 M-x)"
                // 鼠标进来**只切档,不弹 magit** —— 见 EditorPaneProps 上面「Git 界面两套并存」:
                // 拿鼠标的人要的是点得动的界面。要 magit 就按面板上那颗 ⌨,或者走键盘。
                onClick={() => setTreeMode('git')}
              >
                Git
              </button>
              {/* 「验证」—— 宿主执行把代码同步过去的那份镜像(`~/workspace/<项目>-verify`)。
                  ⚠️ `verify.dir` 为 null 时**整颗不渲染**,不是画一颗灰的:本机项目压根没有
                  镜像这回事,一颗按下去说"没有"的按钮比没有更糟。退回三档,180px 最窄宽也不挤
                  (四档 ~161px + 收起按钮已经超过 180 的可用宽)。 */}
              {verify?.dir && (
                <button
                  type="button"
                  className={`editor__treemode-btn${treeMode === 'verify' ? ' is-active' : ''}`}
                  {...(treeMode === 'verify' ? { 'data-seg-on': '' } : {})}
                  title={`验证文件 — 宿主上的镜像 ${verify.dir}(只读:它是 rsync --delete 的下游)`}
                  onClick={() => setTreeMode('verify')}
                >
                  验证
                </button>
              )}
            </div>
          )}
          {/* 终端的开关不在这儿了 —— 它是**整窗**的面板(标题栏那颗 + ⌘⌥B),和左右两块
              面板同级。留一颗只在代码 tab 下才看得见的第二入口,等于说"终端属于编辑器",
              而它已经不是了。 */}
          {/* 在文件树中定位当前文件(revealFileInTree)。放在**头条**而不是过滤框那一行:头条是
              sticky 的,树滚到哪儿它都在 —— 而"树滚丢了"正是要按它的时候。
              没有可定位的文件(没开 / 外部文件 / 验证镜像里的)时整颗不画,同「验证」那颗的规矩。
              窄宽下(三四档分段已经占满)由 styles.css 的容器查询藏掉,另两个入口(点顶栏路径、
              ⌥M f t)不受影响。 */}
          {!treeCollapsed && canRevealInTree(selected) && (
            <button
              type="button"
              className="editor__tree-collapse-btn editor__tree-locate-btn"
              title="在文件树中定位当前文件(⌥M f t)"
              aria-label="在文件树中定位当前文件"
              onClick={() => revealFileInTree(selected)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" strokeWidth={1} />
                <circle cx="8" cy="8" r="1.25" fill="currentColor" />
                <path d="M8 1.5v2.5M8 12v2.5M1.5 8H4M12 8h2.5" stroke="currentColor" strokeWidth={1} />
              </svg>
            </button>
          )}
          {/* 收起 / 展开左列 —— 腾地方给右边的代码区。放在头条最右端(收起时是窄轨里唯一的
              内容,自动居中);不清 treeMode 也不清任何面板的状态,纯粹是宽度开关。 */}
          <button
            type="button"
            className="editor__tree-collapse-btn"
            title={treeCollapsed ? '展开文件树' : '收起文件树'}
            aria-label={treeCollapsed ? '展开文件树' : '收起文件树'}
            aria-pressed={treeCollapsed}
            onClick={toggleTreeCollapsed}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2" y="2.5" width="12" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth={1} />
              <line x1="6.5" y1="2.5" x2="6.5" y2="13.5" stroke="currentColor" strokeWidth={1} />
            </svg>
          </button>
        </div>
        {/* 搜索档 / Git 档的报错条(搜索命中点下去、文件已经被删 / 挪走了;Git 改动列表右键
            「在编辑器中打开」时同理)。文件档、验证档那两份在各自分支里,紧挨着各自的头一行。
            ⚠️ 这两档从前不画。第一版 B15 只补了验证档,而「换档就清」套在**所有**换档上 ⇒ 这两档
               里打不开的那句话当场看不见、一换档又被清掉,彻底没了(HEAD 上切回文件档至少还冒得
               出来)—— 2026-11-07 复核抓到的,回归闸在 verify-open-dirty.test.tsx 最后那组。
            放在面板**上方**、不塞进 SearchPanel / GitChangesPanel 里:那两块是独立组件,要多开一个
            prop;写在分支外面也省得给两支各套一层片段。`.gitpanel__error` 自带 `flex: 0 0 auto`,
            Git 档 --split 的纵列里不挤下面那块(它本来就是 gitpanel 纵列里的一员)。 */}
        {!treeCollapsed && (treeMode === 'search' || treeMode === 'git') && fsErrBar}
        {!treeCollapsed && (treeMode === 'search' ? (
          <SearchPanel
            scope={searchScope}
            onClearScope={() => setSearchScope('')}
            onOpen={(rel, line) => openFromTree(rel, line)}
          />
        ) : treeMode === 'git' ? (
          /* 两数相加当一个 key 用:谁涨了都要重读(改文件 → treeKey;提交/暂存/切分支 → gitKey)。*/
          <GitChangesPanel
            refreshKey={treeKey + gitKey}
            sel={gitSel}
            onSelect={setGitSel}
            cmdRef={gitCmdRef}
            pendingCommand={gitPendingRef}
            // 右键菜单里的「在编辑器中打开」和「复制完整路径」——和文件树右键走的是同一条路。
            onOpenFile={(rel) => openFromTree(rel)}
            projectDir={projectDir}
            // 「用系统默认应用打开」/「在访达中显示」灰不灰 —— 同文件树右键那两行,见
            // EditorPaneProps.engineRemote 的注释。
            engineRemote={engineRemote}
            // ⚠️ 这一条**同时**决定 ⌨ 和「⋯」里那组「交给 magit」画不画:传下去的是同一个可选
            //    回调,所以不可能出现"列着一条打不开的入口"。
            // ⚠️ 2026-08-17:这一记往**上**打(App 的 openMagitFor),不再是本地 setState ——
            //    magit 那一层已经不住在这个文件里了。菜单 id 跟着一起递上去,pending 槽在那边
            //    (理由没变:点「变基…」的那一瞬间 magit 还没挂载,回调无处可打)。
            {...(onMagit ? { onOpenMagit: (menu?: string): void => onMagit(menu) } : {})}
          />
        ) : treeMode === 'verify' ? (
          /* 验证镜像。**刻意不复用上面那层 `editor__tree-files`**:那一层挂着
             `data-focus-region="filetree"` + `onTreeKeyDown`,而那套键盘层带着 n/p/Enter
             之外的 d(删除)、R(改名)、⌃V(粘贴)—— 全是这一档做不到的事。共用的话,按 d
             会去删**项目里**同名的那个文件。 */
          <div className="editor__tree-files" data-root={verify?.dir}>
            {/* 这一档最容易被误读成「项目里多了一棵树」。所以把话说在最上面:哪台机器、哪个
                路径、为什么只读。title 挂全路径 —— 「验证」两个字本身说不清它是个名词。 */}
            <div className="search__meta ftree__filter-meta" title={verify?.dir ?? ''}>
              宿主镜像 · 只读
            </div>
            {/* 打不开的那句话(「宿主镜像里没有它」)。和文件档那条是**同一格、同一个样式**,
                换档时清掉 —— 整段理由在 `setTreeMode` 上。从前这里不画:验证档下打开失败,
                屏幕上什么都不变,切回文件档才冒出来(B15)。 */}
            {fsErrBar}
            {!verify ? (
              /* 还在问 main(见上面那颗 ★)。这一瞬画「还没有镜像」是假话,而且是**会闪**的
                 那种假话 —— 工具卡那颗按钮进来时必然经过这一帧。 */
              <div className="search__meta ftree__filter-meta">正在查这个项目的镜像…</div>
            ) : verify.exists ? (
              <FileTree
                dir="."
                depth={0}
                selected={openSrc === 'verify' ? selected : null}
                refreshKey={treeKey}
                expanded={verifyExpanded}
                /* 镜像上没有 git(`.git` 本来就在 rsync 的 exclude 里),空表 = 一个角标都不画。 */
                gitMap={EMPTY_GIT_MAP}
                /* 这一档没有新建/改名/删除,所以没有"正在编辑的那一行",也没有剪切态。 */
                edit={null}
                cut={null}
                /* '' ⇒ 行拖不动(startFileDrag 返回 false)。镜像里的文件在**宿主**上,拖进
                   输入框给出的路径那台执行节点根本够不着 —— 拖得动才是骗人。 */
                projectDir=""
                fs={verifyFs}
                onToggle={toggleVerifyDir}
                onOpen={(rel) => void openFile(rel, undefined, undefined, undefined, undefined, 'verify')}
                /* 右键菜单整套是项目树的(新建/改名/删除/在此搜索),没有一条在这儿成立。 */
                onMenu={() => {}}
                onEditSubmit={() => {}}
                onEditCancel={() => {}}
              />
            ) : (
              /* 「还没跑过」和「跑过了但没产出」是两句话。画一棵空树等于说后者,而那是假话。 */
              <div className="search__meta ftree__filter-meta">还没有镜像 —— 跑一次宿主执行(run_on_host)就有了</div>
            )}
          </div>
        ) : (
          /* ⚠️ **这一层 div 只为挂锚点和键盘处理而存在**,`display: contents`(见 styles.css
              的 .editor__tree-files)——它不生成盒子,所以 .editor__tree 那套 flex 布局
              一点都不受影响,但 DOM 树里它在,`closest()` 找得到。

              为什么要单独一层而不是挂回外面那个 `.editor__tree`:文件树、搜索、Git 三种
              模式共用外面那个容器,挂在那儿就得靠 `if (treeMode !== 'files') return` 把另外
              两块筛掉 —— 而那种"反向规则"是看不见的。挂在这里,另外两块模式下它压根不渲染。

              它和 Git 面板那个 `data-focus-region="git"`(git.tsx)是**对称**的:
              两块都嵌在 `.editor__tree` 里面,谁渲染谁报自己的层。 */
          <div className="editor__tree-files" data-focus-region="filetree" onKeyDown={onTreeKeyDown}>
            {/* 按文件名过滤这棵树。放在树上方而不是做成第四个 mode:它过滤的就是眼前这棵树,
                切走了反而看不见自己在过滤什么。内容搜索仍在隔壁「搜索」。 */}
            <div className="ftree__filter">
              <input
                className="search__input ftree__filter-input"
                type="text"
                placeholder="按文件名过滤…"
                value={treeFilter}
                onFocus={(e) => {
                  // 键盘进来的、鼠标点进来的都算;不是从行上来的(旁边那颗 ×)留着上一次记的。
                  const from = e.relatedTarget?.getAttribute('data-rel')
                  if (from) beforeFilter.current = from
                }}
                onChange={(e) => {
                  filterThen.current = null // 又接着打字了:刚才那一记 ⏎ / ↓ 是对着上一个词按的
                  setTreeFilter(e.target.value)
                  // 当场就算「在过滤」,不等 effect:主线程忙时紧跟着的 ⏎ 会赶在它前面,开了上一个词的第一个。
                  setFilterBusy(e.target.value.trim() !== '')
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return
                  const go =
                    e.key === 'Escape'
                      ? leaveTreeFilter // 只是回树,词留着(同待办的搜索框);撤词按旁边那颗 ×
                      : e.key === 'Enter'
                        ? openFirstHit
                        : listNavKey(e.nativeEvent) === 'next'
                          ? () => whenFiltered((rows) => focusTreeRow(0, rows))
                          : null
                  if (!go) return
                  // Esc 不进取消链:它只在焦点停在这个框里时才算数,挂到全局那条上就得自己再判一遍焦点。
                  e.preventDefault()
                  e.stopPropagation()
                  go()
                }}
              />
              {treeFilter !== '' && (
                <button
                  type="button"
                  className="search__scope-clear ftree__filter-clear"
                  title="清空过滤"
                  aria-label="清空过滤"
                  onClick={() => {
                    setTreeFilter('')
                    focusTreeFilter() // 这颗按钮跟着没了,焦点别掉到页面上
                  }}
                >
                  ×
                </button>
              )}
            </div>
            {fsErrBar}
            {/* `d` 上膛之后的那句话。复用报错条的样式(红底)是**对的**:这一刻确实危险,
                而且它和报错一样是"这块面板此刻有话要说"。不新开一条 CSS 规则,顺带不动
                度量棘轮。role="alert" 让读屏软件也念得出来 —— 这条不念就等于没有。 */}
            {delArm !== null && (
              <div className="gitpanel__error" role="alert" title="点击取消" onClick={() => setDelArm(null)}>
                再按一次 d 删除「{baseName(delArm)}」(移到回收站,可恢复)
              </div>
            )}
            {/* 「外部」虚拟节点 —— 空的时候整个不画(一个永远空着的文件夹只会让人点进去确认
                一次"果然是空的")。过滤中也不画:那个框过滤的是**项目这棵树**,让一条不受它
                影响的节点继续挂在结果上方,读出来就是"这条也匹配"。 */}
            {externals.length > 0 && !treeFilter.trim() && (
              <ExternalNode
                paths={externals}
                open={extOpen}
                /* `openSrc` 一起判:验证档打开的文件路径是相对的,命不中这里,但判据写全
                   才不依赖"另一个根的路径恰好不以 / 开头"这种巧合。 */
                selected={openSrc === 'project' ? selected : null}
                onToggle={() => setExtOpen((v) => !v)}
                onOpen={(abs) => openFromTree(abs)}
                onForget={(abs) => setExternals(forgetExternalFile(projectId, abs))}
              />
            )}
            {treeFilter.trim() ? (
              <>
                <div className="search__meta ftree__filter-meta">
                  {filterBusy
                    ? '过滤中…'
                    : filterHits.length === 0
                      ? '没有匹配的文件'
                      : `${filterHits.length}${filterHits.length >= TREE_FILTER_MAX ? '+' : ''} 个文件`}
                </div>
                <FilteredTree
                  paths={filterHits}
                  selected={selected}
                  gitMap={gitMap}
                  projectDir={projectDir}
                  onOpen={(rel) => openFromTree(rel)}
                  onMenu={openTreeMenu}
                />
              </>
            ) : (
              <FileTree
                dir="."
                depth={0}
                selected={selected}
                refreshKey={treeKey}
                expanded={expanded}
                gitMap={gitMap}
                edit={treeEdit}
                cut={clip?.cut ? clip.rel : null}
                projectDir={projectDir}
                fs={fs}
                onToggle={toggleDir}
                onOpen={(rel) => openFromTree(rel)}
                onMenu={openTreeMenu}
                onEditSubmit={(name) => void submitTreeEdit(name)}
                onEditCancel={() => {
                  // 取消也要把焦点还回去(Esc 之后人多半是想接着按 n/p 走 —— 见 returnTreeFocus)。
                  setTreeEdit(null)
                  returnTreeFocus(treeEdit && editOrigin(treeEdit))
                }}
              />
            )}
          </div>
        ))}
      </div>
      {/* Vertical sash: drag to resize the left column (double-click resets). 收起时不画 ——
          32px 的窄轨没有宽度可调,留着这条 6px 抓手只会挡在收起按钮和主区之间。 */}
      {!treeCollapsed && (
      <div
        className="editor__vsash"
        role="separator"
        aria-orientation="vertical"
        title="拖动调整宽度(双击复位)"
        onPointerDown={onTreeSashDown}
        onDoubleClick={() => {
          setTreeW(240)
          localStorage.setItem('selena.editorTreeW', '240')
        }}
      />
      )}
      {/* `editorArrivalCls`:换文件 / 换档 / 文件↔git 那一下整块淡入,key 的算法在它的声明处。
          ⚠️ 挂在 `.editor__main` 上而**不是**更外面的 `.editor` —— 左列那棵文件树不该跟着淡:
             换文件时树是不动的(只是选中行的高亮挪一格),淡它等于告诉人"树也换了一棵"。 */}
      <div
        className={`editor__main${editorArrivalCls ? ` ${editorArrivalCls}` : ''}${docFull.full ? ` ${DOC_FULL_CLASS}` : ''}`}
        ref={docFull.ref}
        // 全屏阅读时整个窗口就是这份文档:md 钉了「浅色纸面 / 深色」就把同一档也盖到铺满的这层上,
        // 工具条(以及查找栏)跟纸走,而不是顶着一条皮肤色(2026-12-04)。不全屏时工具条是面板
        // 框架的一部分,继续跟皮。'skin' 档本来就同色,不盖。
        data-md-theme={
          docFull.full && kind === 'markdown' && mdPreview && mdTheme.effective !== 'skin'
            ? mdTheme.effective
            : undefined
        }
        // html 同理,只是颜色不是我们定的:由页面经桥报上来(html-doc-bridge.ts 的 docLookFrom)。
        // 「皮肤配色」档的 iframe 是和皮肤底色混合出来的,工具条本来就该跟皮,不盖。
        {...docLookAttrs(
          docFull.full && kind === 'html' && previewSrc && htmlTheme.effective !== 'skin' ? htmlLook : null
        )}
        // 毛玻璃顶条(2026-12-05):工具条浮在正文上,正文从它底下滚过去(styles.css `[data-doc-glass]`)。
        // md 渲染档:正文让出一个工具条高;html 预览:不让位,iframe 从最顶上铺起(同段 CSS 注释)。
        data-doc-glass={
          docFull.full && ((kind === 'markdown' && mdPreview) || (kind === 'html' && !!previewSrc)) ? '' : undefined
        }
      >
        {/* ⚠️ 从前这儿是"同一个 treeMode 下的两套 Git 界面"的分叉。现在两套**并存**:
            主区永远是代码库管理面板(VSCode 那种点得动的),magit 是盖在整个编辑器上的一层。 */}
        {treeMode === 'git' ? (
          <GitPane
            sel={gitSel}
            onSelect={setGitSel}
            refreshKey={treeKey + gitKey}
            repoPrefix={gitPrefix}
            onOpenFile={(p) => {
              setTreeMode('files')
              openFromTree(p)
            }}
          />
        ) : (
          <>
            {pendingOpen && selected && (
              <div className="editor__guard" role="alertdialog" aria-label="未保存的改动">
                <span className="editor__guard-text">「{baseName(selected)}」有未保存的改动</span>
                <button
                  className="pane__header-btn"
                  type="button"
                  onClick={() => {
                    const p = pendingOpen
                    setPendingOpen(null)
                    void (async () => {
                      // Only switch if the save actually landed — a conflict raises its
                      // own banner and the edits must stay on screen.
                      if ((await save()) && p) await doOpen(p.rel, p.line, p.endLine, undefined, p.lines, p.src)
                    })()
                  }}
                >
                  保存并打开
                </button>
                <button
                  className="pane__header-btn"
                  type="button"
                  onClick={() => {
                    const p = pendingOpen
                    setPendingOpen(null)
                    if (p) void doOpen(p.rel, p.line, p.endLine, undefined, p.lines, p.src)
                  }}
                >
                  不保存
                </button>
                <button className="pane__header-btn" type="button" onClick={() => setPendingOpen(null)}>
                  取消
                </button>
              </div>
            )}
            {conflict && selected && (
              <div className="editor__guard editor__guard--warn" role="alertdialog" aria-label="文件被改动">
                <span className="editor__guard-text">
                  AI 也改了「{baseName(selected)}」— 你的改动还没保存
                </span>
                <button className="pane__header-btn" type="button" onClick={() => void save(true)}>
                  用我的覆盖
                </button>
                <button className="pane__header-btn" type="button" onClick={() => void reloadFromDisk()}>
                  重新加载(丢弃我的改动)
                </button>
              </div>
            )}
            {selected && image ? (
              <>
                <div className="editor__bar">
                  <span {...pathRevealProps(selected)}>
                    {selected.startsWith('/') ? baseName(selected) : selected}
                  </span>
                  <span className="editor__spacer" />
                  {/* 2026-12-15 补齐成和文档那条同一个次序(用户:「右侧显示图片时,没有前后切换的
                      工具条」,比稿选的 B):
                      读数 · ← 🕘 → · 全屏 · 摊成标签 · 历史 · 附加到对话。图片和文档之间来回切时
                      按钮不跳位。读数去掉「图片 ·」(扩展名已经说了)、不折行,完整写法在 title 里。
                      ← → 采「当前位置」靠 ImageView 挂的 data-doc-path(见它的 @param docPath)。 */}
                  <span
                    className="editor__note editor__note--nowrap"
                    title={`图片${imgNatural ? ` · ${imgNatural}` : ''} · ${fmtSize(image.size)}${selected.startsWith('/') ? ' · 外部文件' : ''}`}
                  >
                    {imgNatural ? `${imgNatural} · ` : ''}
                    {fmtSize(image.size)}
                    {selected.startsWith('/') ? ' · 外部文件' : ''}
                  </span>
                  {jump && <JumpNav {...jump} />}
                  {(canDocFull || docFull.full) && (
                    <DocFullscreenButton
                      full={docFull.full}
                      onToggle={docFull.toggle}
                      keyHint={formatSignature(kbRef.current['doc-fullscreen'], window.api.platform === 'darwin')}
                    />
                  )}
                  {onOpenInNewTab && (
                    <button
                      className="pane__header-btn"
                      type="button"
                      title="单独摊开成右侧的一个标签页"
                      aria-label="单独摊开成右侧的一个标签页"
                      onClick={() => onOpenInNewTab(selected)}
                    >
                      <IconPopoutGlyph size={13} />
                    </button>
                  )}
                  {!selected.startsWith('/') && (
                    <button
                      className="pane__header-btn"
                      type="button"
                      title="查看这个文件的提交历史(git log --follow)"
                      aria-label="查看这个文件的提交历史(git log --follow)"
                      onClick={() => void showFileHistory(selected)}
                    >
                      <IconHistoryGlyph size={13} />
                    </button>
                  )}
                  {!selected.startsWith('/') && onSendToChat && (
                    <button
                      className="pane__header-btn"
                      type="button"
                      title="把这个文件附加到对话(接着打字说要怎么改)"
                      aria-label="把这个文件附加到对话"
                      onClick={() => onSendToChat(selected)}
                    >
                      <IconChatGlyph size={13} />
                    </button>
                  )}
                </div>
                <ImageView
                  src={`data:${image.mime};base64,${image.dataBase64}`}
                  alt={selected}
                  onNatural={setImgNatural}
                  docPath={selected}
                />
              </>
            ) : selected ? (
          <>
            <div className="editor__bar">
              <span {...pathRevealProps(selected)}>
                {selected.startsWith('/') ? baseName(selected) : selected}
                {dirty ? ' •' : ''}
              </span>
              {selected.startsWith('/') && <span className="editor__note">外部文件 · 项目目录之外</span>}
              <span className="editor__spacer" />
              {kind === 'svg' && (
                <button
                  className={`pane__header-btn${svgPreview ? '' : ' is-active'}`}
                  type="button"
                  title="SVG 渲染预览 / 代码编辑切换"
                  aria-label="SVG 渲染预览 / 代码编辑切换"
                  onClick={() => setSvgPreview((v) => !v)}
                >
                  {svgPreview ? <IconEyeGlyph size={13} /> : <IconCodeGlyph size={13} />}
                </button>
              )}
              {kind === 'markdown' && (
                <button
                  className={`pane__header-btn${mdPreview ? '' : ' is-active'}`}
                  type="button"
                  title="Markdown 渲染预览 / 源码编辑切换"
                  aria-label="Markdown 渲染预览 / 源码编辑切换"
                  onClick={() => {
                    setShowDiff(false)
                    setMdPreview((v) => !v)
                  }}
                >
                  {mdPreview ? <IconEyeGlyph size={13} /> : <IconCodeGlyph size={13} />}
                </button>
              )}
              {isCsvPath(selected) && !truncated && (
                <button
                  className={`pane__header-btn${csvPreview ? '' : ' is-active'}`}
                  type="button"
                  title="表格视图 / 源码编辑切换"
                  aria-label="表格视图 / 源码编辑切换"
                  onClick={() => {
                    setShowDiff(false)
                    setCsvPreview((v) => !v)
                  }}
                >
                  {csvPreview ? <IconEyeGlyph size={13} /> : <IconCodeGlyph size={13} />}
                </button>
              )}
              {kind === 'html' && (
                <button
                  className={`pane__header-btn${previewSrc ? '' : ' is-active'}`}
                  type="button"
                  title="在内嵌浏览器里渲染这个页面 / 回到源码。切进预览前会先保存,所以看到的就是你刚改完的样子"
                  aria-label="在内嵌浏览器里渲染这个页面 / 回到源码"
                  onClick={() => void toggleHtmlPreview()}
                >
                  {previewSrc ? <IconEyeGlyph size={13} /> : <IconCodeGlyph size={13} />}
                </button>
              )}
              {previewSrc && (
                <button
                  className="pane__header-btn"
                  type="button"
                  title={
                    kind === 'video' || kind === 'audio'
                      ? '重新加载(会从头开始播)'
                      : '重新加载预览(页面里的脚本状态会重置)'
                  }
                  aria-label={
                    kind === 'video' || kind === 'audio' ? '重新加载' : '重新加载预览'
                  }
                  onClick={() => setPreviewKey((k) => k + 1)}
                >
                  <IconRefreshGlyph size={13} />
                </button>
              )}
              {/* 预览配色(2026-10-28):只在**真的在看渲染**的那两档给 —— 源码 / diff 视图下没有
                  "预览"可配。pdf 不给:PDFium 那身阅读器自己管配色,这里的档位对它基本无效。 */}
              {((kind === 'html' && previewSrc) || (kind === 'markdown' && mdPreview)) && (
                <PreviewThemeButton projectId={projectId} path={selected} kind={kind} />
              )}
              {/* svg 渲染档的缩放读数在图上那条浮动工具条里(ImageView),这儿不再画角标。 */}
              {kind === 'svg' && svgPreview && imgNatural && (
                <span className="editor__note">{imgNatural}</span>
              )}
              {kind === 'html' && previewSrc && <ZoomBadge scale={htmlZoom.scale} reset={htmlZoom.reset} />}
              {kind === 'markdown' && mdPreview && <ZoomBadge scale={mdZoom.scale} reset={mdZoom.reset} />}
              {/* 跳转环那两颗 ←→。
                  ⚠️ 2026-09-08 把 **html 预览**也算进"读文档":md 正文里
                  `[比稿](design-mockups/x.html)` 这类相对链接跳进去之后,原先这两颗当场
                  消失 —— 而"刚跳进来、想退回刚才那份文档"恰好是最需要它的那一刻(键盘那条
                  ⌥, 一直是通的,只有鼠标入口不见了)。
                  ⚠️ 2026-10-01 把**源码视图**也算进来:原来这儿的判据是"只在渲染预览这一支
                  画,源码视图里跳来跳去用的是 Monaco 自己那套"——这个假设在纯代码文件(yaml
                  这一类,`hasSource` 里的 'text')上是错的:它们**没有**"渲染预览"那一支,
                  一直落在 CodeEditor 那个 else 分支,于是"从 md 里点进一份 yaml"从来没有
                  回退按钮,鼠标手势后退也无效(命中判定和这颗按钮共用同一张登记表,见
                  monaco-views.tsx 的 CodeEditor mount effect)。CodeEditor 现在接了位置桥
                  (同一处 mount effect),所以只要它是这一屏在画的内容 —— 不论是 `docPreview`
                  那两支,还是 else 分支的源码 —— 都该给。
                  ⚠️ 2026-12-15 svg 渲染档也给了:ImageView 挂上了 `data-doc-path`(图片工具条
                  补齐那次),跳转环认得出"眼前是这张图、滚到哪儿"。真正没有"位置"这回事的只剩
                  pdf/音视频(只有播放位置,不是文档位置)、diff 对比(`MonacoDiffHost` 没接这座桥),
                  各自的判据取反排除掉。 */}
              {(docPreview ||
                svgPreview ||
                (!previewSrc && !mdPreview && !csvPreview && !showDiff)) &&
                jump && <JumpNav {...jump} />}
              {/* 编辑模式(2026-09-30):同 monaco-views.tsx 那颗——箭头指针 + 小旗子
                  (`IconEditModeGlyph`),不是铅笔:这张工具条已经有铅笔样的图标在别处用,
                  两颗都画铅笔会被当成同一个按钮。只在真的在看 markdown 渲染(而不是
                  源码/diff)、而且真的改得了的时候画出来:和下面 onEdit 同一道闸。 */}
              {kind === 'markdown' && mdPreview && !truncated && openSrc !== 'verify' && (
                <button
                  className={`pane__header-btn${editMode ? ' is-active' : ''}`}
                  type="button"
                  title="编辑模式:开着时单击正文就能直接改,不必双击;链接和任务框暂时失效"
                  aria-label="编辑模式"
                  onClick={() => setEditMode((v) => !v)}
                >
                  <IconEditModeGlyph size={13} />
                </button>
              )}
              {/* 一键把这份正在渲染的文档摊成右侧的独立标签(同拖拽 / 右键「在新标签页中
                  打开」那条路,见 onOpenInNewTab 的头注)—— 只在**读文档**这一支给(判据同
                  上面 JumpNav 那颗,借用已经算好的 `docPreview`),源码/diff 那几档本来就是
                  「代码」tab 自己的正文,没有"摊成另一份"的意义。
                  2026-12-15 svg 渲染档也给(同图片那一支):右侧文件标签打开 svg 默认就是渲染图。 */}
              {(canDocFull || docFull.full) && (
                <DocFullscreenButton
                  full={docFull.full}
                  onToggle={docFull.toggle}
                  keyHint={formatSignature(kbRef.current['doc-fullscreen'], window.api.platform === 'darwin')}
                />
              )}
              {(docPreview || svgPreview) && onOpenInNewTab && (
                <button
                  className="pane__header-btn"
                  type="button"
                  title="单独摊开成右侧的一个标签页"
                  aria-label="单独摊开成右侧的一个标签页"
                  onClick={() => onOpenInNewTab(selected)}
                >
                  <IconPopoutGlyph size={13} />
                </button>
              )}
              {/* git-relative buttons only apply to in-project files; hide for external. */}
              {!selected.startsWith('/') && (
                <>
                  {/* 「对比改动」只对有源码的格式给 —— pdf/音视频的 git diff 是一句"二进制文件
                      不显示差异",一颗必然落在死胡同里的按钮。 */}
                  {hasSource(kind) && (
                    <button
                      className={`pane__header-btn${showDiff ? ' is-active' : ''}`}
                      type="button"
                      onClick={() => {
                        setSvgPreview(false)
                        setMdPreview(false)
                        setCsvPreview(false)
                        setEditMode(false)
                        setPreviewSrc('')
                        setShowDiff((v) => !v)
                      }}
                      title="对比自上次提交以来的改动(git)"
                      aria-label="对比自上次提交以来的改动(git)"
                    >
                      <IconDiffGlyph size={13} />
                    </button>
                  )}
                  <button
                    className="pane__header-btn"
                    type="button"
                    title="查看这个文件的提交历史(git log --follow)"
                    aria-label="查看这个文件的提交历史(git log --follow)"
                    onClick={() => void showFileHistory(selected)}
                  >
                    <IconHistoryGlyph size={13} />
                  </button>
                  {onSendToChat && (
                    <button
                      className="pane__header-btn"
                      type="button"
                      title="把这个文件附加到对话(接着打字说要怎么改)"
                      aria-label="把这个文件附加到对话"
                      onClick={() => onSendToChat(selected)}
                    >
                      <IconChatGlyph size={13} />
                    </button>
                  )}
                </>
              )}
              {previewSrc && !hasSource(kind) ? (
                // pdf/音视频:它**本来**就没有源码可看,所以这里不该出现那句"二进制文件,已只读"
                // —— 那话在 .zip 上是解释,在一份正渲染着的 PDF 旁边像是报错。给个体积就够了。
                <span className="editor__note">{fmtBytes(read.bytes)}</span>
              ) : truncated ? (
                // 说清是**哪一种**:「二进制」是这个文件的性质(调什么都没用),「太大」是我们这边
                // 的闸(那就是个数)。合成一句"过大或为二进制"对二者都不成立。
                <span className="editor__note">
                  {read.binary ? '二进制文件,已只读' : `${fmtBytes(read.bytes)},超过 ${fmtBytes(READ_CAP)} 读取上限,已只读`}
                </span>
              ) : autoSave && !dirty ? (
                <span className="editor__note">已自动保存</span>
              ) : (
                <button
                  className="pane__header-btn"
                  type="button"
                  disabled={!dirty}
                  title={`保存 (${boundKeyLabel(kbRef.current['save-file'], window.api.platform === 'darwin')})`}
                  aria-label={`保存 (${boundKeyLabel(kbRef.current['save-file'], window.api.platform === 'darwin')})`}
                  onClick={() => void save()}
                >
                  <IconSaveGlyph size={13} />
                </button>
              )}
            </div>
            {svgPreview ? (
              <ImageView
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`}
                alt={selected}
                onNatural={setImgNatural}
                docPath={selected}
              />
            ) : previewSrc ? (
              // 三路都靠 `key`:变一次 = 换一枚新元素 = 一次干净的重载。改 src 上的时间戳也行,
              // 但那会把 URL 弄脏,而 html 页面里的相对路径是顺着 pathname 解析的。
              kind === 'video' ? (
                <video key={previewKey} className="editor__mediaview" src={previewSrc} controls />
              ) : kind === 'audio' ? (
                <audio key={previewKey} className="editor__mediaview" src={previewSrc} controls />
              ) : kind === 'html' ? (
                // 内嵌浏览器。sandbox 给 `allow-scripts`:脚本能跑,但不给 allow-same-origin ——
                // 于是它是个不透明源,没法用 fetch 把工作区里别的文件读回 JS 里再发出去。代价:
                // 页面里碰 localStorage 会抛 SecurityError(不透明源没有存储),真需要存储的稿子
                // 得临时加上 allow-same-origin —— 那等于把这道墙拆了,别默认开。
                //
                // 外面套 .editor__htmlzoom:iframe 缩放靠 transform,不参与正常布局尺寸,得有个
                // overflow:auto 的外壳才滚得到放大后溢出的部分(见 preview-zoom.tsx / styles.css
                // 同名类的注释)。pdf 不套这层,见下面那个分支。
                //
                // `data-doc-path` = 跳转栈的采集点(jump-sites.ts 的 currentSite)。挂在**这层
                // 外壳**上,不是挂在 iframe 上:iframe 切源码/刷新时会连着卸载,而外壳是
                // 跳转环认得的那一层(它恰好又是缩放后真正在滚的那一个)。
                // 「一份 html **内部**的哪一节」由 `bridgeRef` 那条路补上 —— 主进程往 html
                // 响应里注了一段脚本,它自己报锚点和滚动量(html-doc-bridge.ts)。
                //
                // ⚠️ 这里只能用 `//` 行注释:三元的 `? (` 之后是**一个表达式**的位置,
                //    `{/* … */}`(JSX 子元素形式的注释)在这儿是对象字面量,当场语法错。
                //
                // 最外面那层 `.editor__doc` 是 ⌘F 的区域锚点 + 查找栏的落点,和上面 md 那一枝
                // 同一套(整段在 docRef 的声明处)。**只有 html 这一枝有** —— pdf / 音视频没有
                // "一份可搜的正文",挂上去只会让 ⌘F 开出一条恒 0/0 的栏。套在 `.editor__htmlzoom`
                // **外面**而不是替换它:`data-doc-path` 和缩放那个 ref 认的都是"真正在滚的那一
                // 层",挪一层两样都不对了。
                <div
                  className="editor__doc"
                  data-focus-region={active ? 'doc' : undefined}
                  tabIndex={active ? -1 : undefined}
                  ref={docRef}
                  onKeyDown={docKeys}
                >
                  {findBar}
                  <div
                    className="editor__htmlzoom"
                    ref={htmlZoom.containerRef}
                    data-doc-path={selected}
                    // 预览配色的落点(styles.css `[data-preview-theme]` 那几段)。
                    data-preview-theme={htmlTheme.effective}
                  >
                    <iframe
                      key={previewKey}
                      ref={bridgeRef}
                      // `is-paper` = 纸已经铺上(preview-paper.ts:纸等文档,不然切项目时会
                      // 露出一段空白的浅纸)。
                      className={`editor__htmlview${paper.paperOn ? ' is-paper' : ''}`}
                      src={previewSrc}
                      title={`预览 ${selected}`}
                      // allow-popups(2026-12-16):页面里的 window.open / 具名 target 开得出来,去哪由主进程
                      // 的路由表定(main/web-surfaces.ts)。**不给** allow-popups-to-escape-sandbox —— 子窗
                      // 继承这里的不透明源。file-peek 的缩略图刻意不加(那是一张图,不该开出窗来)。
                      sandbox="allow-scripts allow-popups"
                      onLoad={paper.onLoad}
                      data-zoom-layer=""
                      style={
                        htmlZoom.scale !== 1
                          ? { transform: `scale(${htmlZoom.scale})`, transformOrigin: '0 0' }
                          : undefined
                      }
                    />
                  </div>
                </div>
              ) : (
                // pdf **完全不带 sandbox**、也不接缩放。2026-08-19 四组实测(plugins × sandbox):
                // 只有 plugins:true 且 iframe 不带 sandbox 那一组渲得出来(截图角(6,6)=
                // rgb(53,53,53)的阅读器底色、中心=rgb(255,255,255)的纸面);带上
                // sandbox="allow-scripts" 那两组是纯白一片 —— Chromium 内建阅读器(PDFium)是个
                // 扩展页,自己要 same-origin + 插件通道,被 sandbox 掐掉后没有任何报错,只是不画。
                // 这里不给 sandbox 是安全的:PDF 不是我们的代码,它由 PDFium 解析,而 PDFium 本身
                // 跑在独立的沙箱进程里。不接缩放同理:PDFium 自己的阅读器已经有一套捏合缩放,
                // 叠一层我们自己的只会打架。
                // 纸等文档这条同样给 pdf(共用 `.editor__htmlview`)—— PDFium 自己那身深灰底
                // 画出来之前,原来看到的也是这张空白的浅纸。
                <iframe
                  key={previewKey}
                  className={`editor__htmlview${paper.paperOn ? ' is-paper' : ''}`}
                  src={previewSrc}
                  title={`预览 ${selected}`}
                  onLoad={paper.onLoad}
                  // pdf 没有 `.editor__htmlzoom` 那层壳,配色属性直接盖在自己身上;没有工具栏
                  // 按钮,所以只跟设置里的默认档(`htmlTheme` 对非 html 文件恒等于默认档)。
                  data-preview-theme={htmlTheme.effective}
                />
              )
            ) : mdPreview ? (
              /* 外面这层 `.editor__doc` 是 ⌘F 的区域锚点 + 那条查找栏的落点(**纯透传的
                 flex 纵列**,一个像素都不改变里面 `.editor__mdzoom` 的几何)。
                 ⚠️ 查找栏必须落在锚点**里面** —— 它自己的输入框一拿到焦点,层栈若掉出
                    doc,"再按一记 ⌘F"就会被判成 chat,表现是这条栏原地消失、会话面板上
                    另开一条(整段在 App.tsx 的 docFindBar 上)。所以不能把它摆到
                    `.editor__bar` 旁边去。
                 ⚠️ `data-focus-region` / `tabIndex` **只给活跃那块面板挂**,理由在上面
                    docRef 那处的 ① 上(常驻面板是 display:none 藏着的,没卸载)。 */
              <div
                className="editor__doc"
                data-focus-region={active ? 'doc' : undefined}
                tabIndex={active ? -1 : undefined}
                ref={docRef}
                onKeyDown={docKeys}
              >
                {findBar}
                {/* 这一层只做两件事:接住 flex 拉伸、给捏合缩放当**监听点**(wheel 会冒泡上来,
                    所以监听器不必挂在真正的滚动容器 `.editor__mdview` 上 —— 而那一个长在
                    MarkdownView 里面,拿不到 ref)。放大后溢出的部分由 `.editor__mdview` 自己的
                    overflow:auto 滚,transform 不参与布局尺寸这条见 preview-zoom.tsx 的文件头。 */}
                <div className="editor__mdzoom" ref={mdZoom.containerRef} data-md-theme={mdTheme.effective}>
                  {/* Sanitized (DOMPurify) render — same pipeline as the Plan「方案」view.
                      memo 那一层不是可选的:裸 dangerouslySetInnerHTML 会在**任何**一次重渲染时
                      重写 innerHTML,把读者刚拖好的选区折叠掉(见 MarkdownView 的注释)。

                      path = 这份 md 自己。正文里 `[比稿](design-mockups/x.html)` 这类相对链接是顺着
                      它所在的目录解析的 —— 不给的话浏览器拿页面 base 去解析,打包版点了一动不动、
                      dev 版摊进右侧预览(见 md-links.ts 的文件头);跳转栈也靠它认出"在看哪份
                      文档"(见 ui-shared.tsx 的 @param path)。 */}
                  <MarkdownView
                    className="editor__mdview markdown-body"
                    path={selected}
                    text={content}
                    // 右缘那条悬浮目录(默认收起)。只有**文件预览**开它 —— 见 MarkdownView 的 @param toc。
                    toc
                    zoom={mdZoom.scale}
                    // 预览里点任务框直接改源文件(阶段 0)。三块共用 MarkdownView 的面板里只有这一块
                    // 接得住:另外两块(方案 tab、秘书)的正文不是文件,右侧那个分栏预览是只读的。
                    // 验证镜像里的也不给:save() 不往那边写,改了只会被当成已经存上、悄悄丢掉。
                    onEdit={truncated || openSrc === 'verify' ? undefined : onEdit}
                    editMode={editMode}
                    commitRef={mdCommitRef}
                    colorMode={mdTheme.effective === 'skin' ? undefined : mdTheme.effective}
                    // 正文里相对路径的图从**这份 md 的来处**读:验证镜像里打开的 md,图也在镜像里。
                    // 两个都是按 projectId memo 的稳定引用(见 MarkdownView 的 @param readImage)。
                    readImage={openSrc === 'verify' ? verifyIo.readImage : fs.readImage}
                    // ```plotly 的 src(csv / json)同理,从同一个来处读
                    readText={openSrc === 'verify' ? verifyIo.read : fs.read}
                  />
                  {/* 选中一段就地评论(同会话里评回答)。验证镜像里的不给:那份的路径写出去和项目里
                      同名的那个文件分不开。 */}
                  <DocCommentLayer path={openSrc === 'verify' ? undefined : selected} text={content} />
                </div>
              </div>
            ) : csvPreview && !truncated ? (
              // 只读。`content` 是这份文件此刻的缓冲区 —— 切到源码改两笔再切回来,表格画的是改过的
              // 那份(和 md 渲染档同一条约定),磁盘刷新也走同一份。
              <CsvView text={content} path={selected} />
            ) : (
              // `data-focus-region="code"`:焦点在 Monaco 里时层栈报 `editor`(layer-report 的
              // REGION_TO_LAYER),于是 ⌥M f t / f s / f n 这些 editor 层命令在源码里也按得出来
              // (2026-12-14)。在此之前这儿没有锚点,一进 Monaco 层栈就塌成 ['global']。
              //
              // ⚠️ 区域名是 `code` **不是** `editor`,两条理由:
              //   · `focusRegion` 取的是 querySelector 的**第一个**锚点 —— 叫 `editor` 的话,
              //     ⌥, / ⌥. 跳回一处源码位置时(restoreSite 拿采集到的 region 去 focusRegion)
              //     焦点会被拽进左列文件树,而不是留在原地;
              //   · ⌥M j e 认的那个 `editor` 锚点(文件树那一列)不能被这儿分走。
              //   这个壳没有 tabIndex,所以 focusRegion('code') 是空操作 —— 和挂锚点之前
              //   region 为空串时一样,不抢焦点。
              // ⚠️ 只挂在**这一处**:CodeEditor / MonacoDiffHost 也长在右侧标签条的
              //    FilePreviewPane 和 git 面板里,那几处的"当前文件"不是这块面板的 selRef,
              //    报 editor 层会让 ⌥M f t 去定位一份不是眼前这份的文件。
              // ⚠️ `active`:常驻的后台 EditorPane 不挂(同 `.editor__doc` 那两处的 ①)。
              // `display: contents`(styles.css `.editor__code`):壳不进布局,`.editor__monaco`
              // 仍然是 `.editor__main` 的 flex 子项。
              <div className="editor__code" data-focus-region={active ? 'code' : undefined}>
              {showDiff ? (
              <DiffView path={selected} repoPrefix={gitPrefix} content={content} read={read} refreshKey={gitKey} />
            ) : (
              <CodeEditor
                path={selected}
                value={content}
                docVersion={docVersion}
                readOnly={truncated || openSrc === 'verify'}
                gotoLine={gotoLine}
                gotoEndLine={gotoEndLine}
                gotoLines={gotoLines}
                gotoSeq={gotoSeq}
                onChange={onEdit}
                onSave={() => void save()}
                onBlur={() => {
                  if (autoSaveRef.current) void save()
                }}
              />
            )}
              </div>
            )}
          </>
        ) : (
          <div className="editor__empty">从左侧选择一个文件查看 / 编辑</div>
        )}
          </>
        )}
      </div>
      </div>
      {/* Tree context menu. PopoverPortal because 壁纸模式 gives the pane a backdrop-filter,
          which makes it the containing block for `position: fixed` — the menu then renders
          at the pane's origin, off-window, and right-click looks like it does nothing.
          See PopoverPortal in ui-shared.tsx (measured numbers are in its comment). */}
      {treeMenu &&
        (() => {
          const rel = treeMenu.rel
          const isRoot = rel === '.'
          // 新建 goes INTO a folder, or NEXT TO a file — right-clicking a file used to offer
          // no way to create a sibling at all, which is where you most often want one.
          const parent = treeMenu.isDir ? rel : dirName(rel) || '.'
          const full = projectDir ? (isRoot ? projectDir : `${projectDir}/${rel}`) : rel
          const close = (): void => closeTreeMenu()
          // 内联的名字输入框长在 FileTree 里,而过滤态渲染的是 FilteredTree —— 不先退出过滤,
          // 「新建…」「重命名…」点下去就是什么都不发生(菜单关了、输入框在一棵没挂载的树上)。
          const leaveFilter = (): void => setTreeFilter('')
          const startCreate = (mode: 'create-file' | 'create-dir') => (): void => {
            leaveFilter()
            setTreeEdit({ mode, parent, from: isRoot ? undefined : rel })
            if (parent !== '.') expandAncestors(parent + '/x')
            close()
          }
          const copy = (text: string) => (): void => {
            window.api.clipboard.writeText(text)
            close()
          }
          type Row = { key: string; label: string; run: () => void; disabled?: boolean; danger?: boolean; title?: string }
          // Grouped like VSCode's explorer menu; empty groups drop out so a hidden item can
          // never leave two separators touching.
          const groups: Row[][] = [
            [
              { key: 'new-file', label: '新建文件…', run: startCreate('create-file') },
              { key: 'new-dir', label: '新建文件夹…', run: startCreate('create-dir') }
            ],
            [
              ...(isRoot
                ? []
                : [
                    { key: 'cut', label: '剪切', run: () => { setClip({ rel, isDir: treeMenu.isDir, cut: true }); close() } },
                    { key: 'copy', label: '复制', run: () => { setClip({ rel, isDir: treeMenu.isDir, cut: false }); close() } }
                  ]),
              {
                key: 'paste',
                // Pasting onto a FILE means "into its folder" — say so, or the row reads as
                // "replace this file".
                label: clip ? `粘贴「${baseName(clip.rel)}」到${treeMenu.isDir ? (isRoot ? '项目根目录' : `「${baseName(rel)}」`) : '这个文件夹'}` : '粘贴',
                run: () => void pasteInto(parent),
                disabled: !clip
              },
              ...(isRoot ? [] : [{ key: 'dup', label: '复制副本', run: () => void duplicateEntry(rel) }])
            ],
            isRoot
              ? []
              : [
                  { key: 'rename', label: '重命名…', run: () => { leaveFilter(); expandAncestors(rel); setTreeEdit({ mode: 'rename', rel }); close() } },
                  {
                    key: 'del',
                    label: menuConfirm ? '确认删除(移到回收站)' : '删除',
                    // Two-step: the second click is the one that acts (recoverable — it goes
                    // to the OS trash, never a hard rm).
                    run: () => (menuConfirm ? void trashEntry(rel) : setMenuConfirm(true)),
                    danger: menuConfirm
                  }
                ],
            [
              ...(isRoot ? [] : [{ key: 'cp-rel', label: '复制相对路径', run: copy(rel) }]),
              { key: 'cp-abs', label: '复制完整路径', run: copy(full) },
              ...(treeMenu.isDir && !isRoot
                ? [{ key: 'find', label: '在此文件夹中搜索', run: () => { setSearchScope(rel); setTreeMode('search'); close() } }]
                : []),
              // 只有文件有意义:「新标签页」摊开的是单个文件的正文,一个文件夹没有正文可摊。
              ...(!treeMenu.isDir && onOpenInNewTab
                ? [{ key: 'new-tab', label: '在新标签页中打开', run: () => { onOpenInNewTab(rel); close() } }]
                : []),
              {
                key: 'open-app',
                // 内嵌预览(html 那枚 iframe、图片那块)看得不趁手时的出口:交给系统关联的应用,
                // 和在访达里双击它是同一件事。措辞不写死成「浏览器」—— .html 的默认应用未必是
                // 浏览器,而这一行对任何文件都在。
                label: treeMenu.isDir ? '在系统中打开这个文件夹' : '用系统默认应用打开',
                // 远程项目:文件在执行节点上,这台 mac 打不开它 —— 点了是静默的空枪
                // (main/fs-ipc.ts 的 absForShell 对远程项目一律 null),灰掉比"点了没反应"强。
                disabled: engineRemote,
                title: engineRemote ? '远程项目的文件在执行节点上,这台机器打不开它' : undefined,
                run: () => {
                  fs.openInApp(rel)
                  close()
                }
              },
              {
                key: 'reveal',
                label: window.api.platform === 'darwin' ? '在访达中显示' : '在文件管理器中显示',
                disabled: engineRemote,
                title: engineRemote ? '远程项目的文件在执行节点上,这台机器打不开它' : undefined,
                run: () => {
                  fs.reveal(rel)
                  close()
                }
              }
            ],
            [
              { key: 'refresh', label: '刷新', run: () => { setTreeKey((k) => k + 1); close() } },
              {
                key: 'collapse',
                label: '全部折起',
                run: () => {
                  const empty = new Set<string>()
                  setExpanded(empty)
                  persistExpanded(empty)
                  closeTreeMenu(rel.split('/')[0]) // 里层的行跟着没了,焦点还给它最外层那个目录
                }
              }
            ]
          ]
          const shown = groups.filter((g) => g.length > 0)
          return (
            <PopoverPortal>
              {/* 走法和 Git 面板那份右键菜单同一套(menuNavKeyDown);Tab 锁在里面 —— 它浮在文档末尾,
                  走出去就是窗口外。q 在这儿收,Esc / ⌃G 不在这儿:那两记归取消链(treeMenuRef)。 */}
              <div
                className="gitmenu"
                role="menu"
                aria-label={isRoot ? '项目根目录' : rel}
                ref={treeMenuRef}
                style={{ left: treeMenu.x, top: treeMenu.y }}
                onKeyDown={(e) => {
                  menuNavKeyDown(e, [{ sel: '.gitmenu__item:not(:disabled)', axis: 'col' }])
                  if (e.key !== 'q' || e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return
                  e.preventDefault()
                  e.stopPropagation()
                  close()
                }}
              >
                <div className="gitmenu__head" title={isRoot ? full : rel}>
                  {isRoot ? '项目根目录' : rel}
                </div>
                {shown.map((g, i) => (
                  <Fragment key={g[0].key}>
                    {i > 0 && <div className="gitmenu__sep" role="separator" />}
                    {g.map((r) => (
                      <button
                        key={r.key}
                        type="button"
                        role="menuitem"
                        className={`gitmenu__item${r.danger ? ' gitmenu__item--danger' : ''}`}
                        title={r.title ?? r.label} // rows are single-line + ellipsized
                        disabled={r.disabled}
                        onClick={r.run}
                      >
                        {r.label}
                      </button>
                    ))}
                  </Fragment>
                ))}
              </div>
            </PopoverPortal>
          )
        })()}

      {/* ⚠️ magit 那一层从前在这儿(一个 PanesPortal + MagitBuffer),2026-08-17 整段搬到了
          **App 根**上 —— 见 editor/magit-overlay.tsx 的头注释。一句话:这块面板长在 App 的
          `{previewOpen && activeTab && …}` 底下,右侧面板收起时整棵卸载,所以 magit 挂在这里
          就必然要求"先展开右侧面板"(用户报的那条)。搬走之后连 PanesPortal 都不需要了:
          它现在是 `.panes` 的直接子节点,`backdrop-filter` 那个包含块的坑压根不成立。
          **别往回搬。** */}
    </div>
  )
}

export { EditorPane, TerminalPanel }
export { ToolDetailView, FilePreviewPane } from './monaco-views'
