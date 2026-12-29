/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
// 代码库管理 (Git) panel subsystem — extracted from editor/index.tsx as part of the pure
// code split. Depends on the graph pieces (./git-graph), Monaco diff (./monaco-views),
// and dependency-light ui-shared helpers.
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { startSashDrag } from '../sash'
import { baseName, CopyButton, dirName, focusSoon, menuNavKeyDown, PopoverPortal } from '../ui-shared'
import { isActivateKey } from '../activate-key'
import { message } from '../echo'
import { openHelm } from '../helm'
import { reportEach, stageFilesSource } from '../helm-ls-git'
import { listNavKey, moveRowCursor, pageRowIndex, rowNavKey } from '../list-nav'
import { pageScreenDir, pageSpan, useEmacsPaging } from '../emacs-scroll'
import { emacsCommandFor } from '../emacs-keys'
import { takeArg, takeOptionalArg } from '../prefix-arg'
import { CANCEL_LEVEL, useCancelable } from '../cancel-stack'
import { useDismiss } from '../use-dismiss'
import { leavePanel } from '../focus-return'
import { useKeymap } from '../use-keymap'
import {
  IconArrowDownGlyph,
  IconArrowUpGlyph,
  IconBranchGlyph,
  IconCaretDownGlyph,
  IconDotsGlyph,
  IconFetchGlyph,
  IconFolderGlyph,
  IconKeyboardGlyph,
  IconListGlyph,
  IconPullGlyph,
  IconPushGlyph,
  IconTreeGlyph
} from '../glyphs'
import {
  ancestorDirs,
  buildFileTree,
  flattenVisible,
  parentOf,
  treeFileName,
  type GitTreeDir,
  type GitTreeRow
} from './git-file-tree'
import {
  GIT_ROW_H_FALLBACK,
  GIT_VIEWPORT_H_FALLBACK,
  GIT_VIRTUALIZE_MIN,
  gitScrollToIndex,
  gitWindow
} from './git-rows'
import {
  GRAPH_X0,
  GraphRowSvg,
  laneColor,
  laneX,
  headTrunk,
  layoutGraph,
  railLanes,
  readGraphCurve
} from './git-graph'
import { MonacoDiffHost, undiffableNote } from './monaco-views'
import { useProjectFs, useProjectGit } from './project-scope'
import type { GitCommand } from '../../../shared/store'
import type {
  GitBranchList,
  GitCommitDetail,
  GitCommitFile,
  GitCommitFileDiff,
  GitLogCommit,
  GitOpResult,
  GitRemoteList,
  GitRepoStatus,
  GitRewriteResult,
  GitStashEntry,
  GitStatusFile,
  GitTagList,
  GitWorktree
} from '../../../shared/git'
import { toProjectPath } from '../../../shared/git'

// ── 代码库管理 (source-control) panel: working-tree changes + commit graph ────
//
// Lives inside the editor (代码 tab) as the third left-column mode「Git」. VSCode
// SCM-style split: the LEFT column stacks the uncommitted changes list on top and
// the commit graph below it (draggable splitter between them); the MAIN area only
// ever shows details — a file's working diff, one commit's details, or one file
// inside a commit. Everything is read-only — committing stays with the AI.

/** What the main area shows while the left column is in Git mode. */
type GitSel =
  | { view: 'none' }
  | { view: 'commit'; hash: string }
  // `from` = reached via 文件历史, so ← goes back there instead of the commit.
  | { view: 'commitFile'; hash: string; file: GitCommitFile; from?: { view: 'fileHistory'; path: string } }
  | { view: 'working'; file: GitStatusFile }
  | { view: 'fileHistory'; path: string }

// 与 magit buffer 共用的那些件都在 ./git-shared —— 抄一份的代价在**第二次改动**时才出现,
// 而那时已经没人记得有两份了(见那个文件的头注释)。
import {
  commitSubHint,
  GIT_STATUS_LABEL,
  gitUndo,
  gitWarn,
  mergeRefBadges,
  SEQ_ACT_LABEL,
  sequencerLabel,
  timeAgo,
  useGitOps,
  willRewritePublished
} from './git-shared'
import type { GitRepoState } from '../../../shared/git-state'
// 只借类型 —— 「⋯」里「交给 magit」那一组送的就是这个 id,写成 string 的话拼错要等到运行时
// 才发现(而表现是"点了没反应")。

// ── 右键菜单(VSCode SCM 的那套)────────────────────────────────────────────
//
// 面板上每一行都有一张自己的单子:改动文件、分组标题、放一边的改动、分支、标签、远端、
// 工作树、提交历史的一行。八处共用**同一个壳**(ScmMenu)和**同一套条目**(ScmRow),
// 理由和 git-shared 那份是一样的:分开写的话"两步确认""贴边翻转""Esc 收起"必然有几处漏掉,
// 而漏掉的那几处不报错 —— 它们只是行为不一样。
//
// 条目本身**在 render 时才算**(不是右键那一刻算好存进 state):`confirmKey`、`opBusy`、
// 文件的暂存状态都会在菜单开着的时候变,存下来的那份会是过期的 —— 表现是"点了没反应"。

/** 一条右键菜单条目。`danger` 给了就走两步确认(与面板里每颗危险按钮同一套 confirmKey)。 */
type ScmRow = {
  /** 稳定 id:两步确认的键、探针认人用的 `data-act`。 */
  key: string
  label: string
  run: () => void
  disabled?: boolean
  /** 确认时那句话 —— 说后果、带对象(见 git-shared 的 gitWarn)。 */
  danger?: string
  title?: string
  /**
   * 点完**不关**这张单子。
   *
   * ⚠️ 只有「…」那几条(就地起名的表单)是这样:表单长在同一张单子里,先关再跑的话
   * `openForm` 的 setMenu 拿到的是 null —— 表现是"点了『在此新建分支…』什么都没发生"。
   */
  keepOpen?: boolean
}

/** 改动列表的两组。已暂存 / 未暂存的界限贯穿这块面板(每一行、每张单子都属于其中一组)。 */
type GitGroup = 'staged' | 'unstaged'

/** 右键点在**什么**上 —— 菜单的条目由它算出来(见 GitChangesPanel 里的 menuGroups)。 */
type ScmTarget =
  | { kind: 'file'; file: GitStatusFile }
  /**
   * 树状视图里的一个**目录行**。`files` 是这棵子树下的全部改动(含子孙),目录级的
   * 暂存/撤销就是逐个走它们 —— 见 dirRow 那段注释里"为什么不直接 `git add -- <dir>`"。
   */
  | { kind: 'dir'; group: GitGroup; path: string; label: string; files: GitStatusFile[] }
  | { kind: 'section'; group: GitGroup }
  | { kind: 'stash'; entry: GitStashEntry }
  | { kind: 'branch'; name: string; remote: boolean }
  | { kind: 'tag'; name: string }
  | { kind: 'remote'; name: string; url: string }
  | { kind: 'worktree'; path: string; branch: string; primary: boolean }
  | { kind: 'commit'; hash: string; subject: string }
  /** 提交按钮旁那颗 ▾(VSCode 的分裂按钮):提交并推送 / 并同步 / 修补上一条…… */
  | { kind: 'commitOpts' }

/** 菜单里那几个「就地起个名」的表单。id 决定回车之后跑哪一条(见 submitForm)。 */
type ScmFormId = 'branch-at' | 'tag-at' | 'stash-branch' | 'rename-branch' | 'rename-remote'

type ScmMenuState = {
  x: number
  y: number
  target: ScmTarget
  /** 开着表单时菜单条目让位给一个输入框(和原先「在此新建分支…」是同一个做法)。 */
  form?: { id: ScmFormId; value: string }
}

/** 表单那一行的提示语 —— 说清**要填的是什么**(「名字」对着五个不同的表单等于没说)。 */
const FORM_PLACEHOLDER: Record<ScmFormId, string> = {
  'branch-at': '新分支名',
  'tag-at': '标签名,如 v1.2.0',
  'stash-branch': '新分支名',
  'rename-branch': '分支的新名字',
  'rename-remote': '远端的新名字'
}

const FORM_SUBMIT: Record<ScmFormId, string> = {
  'branch-at': '创建',
  'tag-at': '打上',
  'stash-branch': '创建',
  'rename-branch': '改名',
  'rename-remote': '改名'
}

/**
 * 右键菜单的壳:portal 出去 + 贴边翻转 + 点外面收起。
 *
 * ⚠️ PopoverPortal:开壁纸时 `.pane--preview` 的 backdrop-filter 会成为 `position: fixed`
 * 的包含块,菜单于是按面板左上角定位、飞到窗口外 —— 表现是"右键没反应"(见 ui-shared)。
 * ⚠️ 贴边翻转要**量完再定位**:条目数各不相同(4 条到 12 条),按估算的高度贴边,底部那几张
 * 会有一半在屏幕外。所以先按原点画一帧、量到真实尺寸再夹回来(useLayoutEffect,不闪)。
 */
function ScmMenu({
  x,
  y,
  head,
  headTitle,
  onClose,
  children
}: {
  x: number
  y: number
  head: string
  headTitle?: string
  onClose: () => void
  children: ReactNode
}) {
  // 点外面 / Esc 收起 —— 统一走 use-dismiss.ts 的 useDismiss(P2-3)。
  // coversPreview:false —— 这张菜单只在代码库管理面板里开(GitChangesPanel 挂在
  // treeMode === 'git' 时,那时 codeActive 为真,原生预览本来就不显示,见 App.tsx 的
  // previewVisible = … && !codeActive),没有什么可让位的。
  // ⚠️ 事件名从 mousedown 改成 pointerdown、监听阶段照旧是捕获(菜单里那些行自己会
  // stopPropagation,冒泡阶段挂的话点到面板别处收不起来)。
  // ⚠️ ScmMenu 只在打开时才挂载(父组件按 `menu &&` 条件渲染),active 恒为 true;
  // 关掉动作交回父组件的 onClose —— Escape 现在也走这条(原来 Escape 是父组件另一条
  // useCancelable 单独收的,和这里是同一个 setMenu(null),已经并过去,见下方 GitChangesPanel)。
  const ref = useDismiss<HTMLDivElement>(true, onClose)
  const [pos, setPos] = useState({ left: x, top: y })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({
      left: Math.max(6, Math.min(x, window.innerWidth - r.width - 6)),
      top: Math.max(6, Math.min(y, window.innerHeight - r.height - 6))
    })
  }, [x, y])
  return (
    <PopoverPortal>
      <div
        className="gitmenu"
        role="menu"
        ref={ref}
        style={{ left: pos.left, top: pos.top }}
        // ↑↓ 在条目之间走 —— 和「⋯」那张单子、分支菜单同一个 helper。
        onKeyDown={(e) => menuNavKeyDown(e, [{ sel: '.gitmenu__item:not(:disabled)', axis: 'col' }], { trapTab: false })}
      >
        <div className="gitmenu__head" title={headTitle ?? head}>
          {head}
        </div>
        {children}
      </div>
    </PopoverPortal>
  )
}

/** Last dragged height (px) of the commit-graph section, or the default. */
function storedGraphH(): number {
  const v = Number(localStorage.getItem('selena.gitGraphH'))
  return Number.isFinite(v) && v >= 80 ? v : 240
}

/**
 * 点提交历史的一行时,要不要在那一行下面就地展开改动文件列表。
 *
 * 默认**关**:点一行主区已经会出提交详情(里面就有同一张文件表),左列再展开一份是重复,
 * 还把下面的提交整段往下推。想要 VSCode 那种就地展开的,在「提交历史」标题右边的开关打开,
 * 这一下会被记住(和 `selena.gitView` 同一套做法)。
 */
function storedInlineFiles(): boolean {
  return localStorage.getItem('selena.gitInlineFiles') === '1'
}

/** The changed-files list of one commit — shared by the inline graph expansion and
 *  the main-area commit detail. Clicking a file opens its before/after diff. */
function CommitFileList({
  files,
  selectedPath,
  onOpen,
  className
}: {
  files: GitCommitFile[]
  selectedPath?: string | null
  onOpen: (f: GitCommitFile) => void
  className?: string
}) {
  return (
    <ul className={`gitdetail__files${className ? ` ${className}` : ''}`}>
      {files.map((f) => (
        <li key={f.path}>
          <button
            type="button"
            className={`gitfile${selectedPath === f.path ? ' is-selected' : ''}`}
            title={f.renamedFrom ? `${f.renamedFrom} → ${f.path}` : f.path}
            onClick={() => onOpen(f)}
          >
            <span className={`gitfile__badge gitfile__badge--${f.status}`} aria-label={GIT_STATUS_LABEL[f.status]}>
              {f.status}
            </span>
            <span className="gitfile__name">{baseName(f.path)}</span>
            {/* 子模块那一行右边写"从哪换到哪"而不是目录名 —— 子模块几乎都在仓库根上,
                那个位置本来就是空的,而这两个 sha 正是人在这一行要判断的东西。 */}
            <span className="gitfile__dir">{commitSubHint(f) ?? dirName(f.path)}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}

/** 左列里那三段「东西的清单」:标签 / 远端 / 工作树。 */
type RefSectId = 'tags' | 'remotes' | 'worktrees'

/** 哪几段是展开的 —— 记在本地,下次打开面板还是上次那个样子。 */
function storedSects(): Record<RefSectId, boolean> {
  const off = { tags: false, remotes: false, worktrees: false }
  try {
    const v = JSON.parse(localStorage.getItem('selena.gitSects') ?? 'null')
    return v && typeof v === 'object' ? { ...off, ...v } : off
  } catch {
    // 存坏了(手改过 / 旧版本写的)时**回到默认**,不是崩掉一整块面板。
    return off
  }
}

// ── 改动列表的视图偏好(列表 / 树状)────────────────────────────────────────────

/** 改动列表怎么画。`list` = 一直以来那张扁平表;`tree` = 按目录分组的树。 */
type GitFileView = 'list' | 'tree'

/**
 * 上次用的是哪个视图 —— **面板级的一个偏好**,和 `selena.gitSects` 同一套做法。
 *
 * ⚠️ 默认 `list`:老用户打开面板时看到的东西不该因为一次升级就变样。想要树状的自己点一下,
 *    这一下会被记住。**刻意不做"文件多了自动切树"**:列表会在某个阈值上突然重排,而人
 *    没做任何操作。
 */
function storedGitView(): GitFileView {
  return localStorage.getItem('selena.gitView') === 'tree' ? 'tree' : 'list'
}

/**
 * 树状视图里折起来的目录 —— **按组分开记**:同一个路径在已暂存和未暂存里是两行,
 * 折上面那一行不该把下面那一行也折起来。
 *
 * 默认全展开(空数组),新出现的目录也是展开的 —— "改了什么"是这块面板的全部内容,
 * 默认藏起来等于每次都要先点开。
 */
function storedTreeCollapsed(): Record<GitGroup, string[]> {
  const off: Record<GitGroup, string[]> = { staged: [], unstaged: [] }
  try {
    const v = JSON.parse(localStorage.getItem('selena.gitTreeCollapsed') ?? 'null')
    if (!v || typeof v !== 'object') return off
    // 逐字段核 —— 存坏了(手改过 / 旧版本写的)时回到默认,而不是让 `new Set(undefined)` 炸在渲染里。
    return {
      staged: Array.isArray(v.staged) ? v.staged.filter((s: unknown) => typeof s === 'string') : [],
      unstaged: Array.isArray(v.unstaged) ? v.unstaged.filter((s: unknown) => typeof s === 'string') : []
    }
  } catch {
    return off
  }
}

/**
 * 一段折得起来的清单(标签 / 远端 / 工作树)。
 *
 * 三条设计,都不是省事:
 *  ① **默认折起**。左列只有 ~230px,而这三样一天用不到一次 —— 常驻三个标题行会把真正天天
 *    看的「改动」挤下去。计数画在标题上,所以折着也答得出"有没有、有几个"。
 *  ② **展开才去读**。折着时一次 git 都不跑;不然每 300ms 一次的刷新会白白多三条命令,
 *    而绝大多数人从不展开它们。
 *  ③ **读失败要单独说**。空列表和"读不到"长得一模一样,而后者会让人照着「你没有标签」
 *    这个错结论往下做(同 stash 那一段的理由)。
 */
function RefSection({
  title,
  count,
  open,
  onToggle,
  error,
  loading,
  addLabel,
  onAdd,
  children
}: {
  title: string
  /** null = 还没读过(折着的时候)。那时标题上不画数字,而不是画一个 0。 */
  count: number | null
  open: boolean
  onToggle: () => void
  error: string
  loading: boolean
  /** 给了才画那颗「+」。 */
  addLabel?: string
  onAdd?: () => void
  children: ReactNode
}) {
  return (
    <>
      <div className="gitpanel__section gitpanel__section--sticky">
        <button
          type="button"
          className="gitpanel__sectbtn"
          aria-expanded={open}
          onClick={onToggle}
          title={open ? '收起' : '展开'}
        >
          <span className="gitpanel__sectcaret" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          <span>
            {title}
            {count !== null ? ` · ${count}` : ''}
          </span>
        </button>
        {loading && <span className="gitpanel__busy">…</span>}
        {open && onAdd && addLabel && (
          <button type="button" className="gitpanel__secact" title={addLabel} aria-label={addLabel} onClick={onAdd}>
            +
          </button>
        )}
      </div>
      {open && error !== '' && (
        <div className="gitpanel__error" role="alert" title={error}>
          读不到{title}:{error}
        </div>
      )}
      {open && children}
    </>
  )
}

/**
 * 一条改动行(树状/扁平视图共用)。
 *
 * 抽成独立组件 + `memo`:`GitChangesPanel` 跟着 fs-watch tick(300ms)整体重渲(哪怕这次
 * tick 内容没变——见 `git.status()` 每次都给一份新对象),原来 `fileRow` 只是组件体内的
 * 普通闭包,没有 memo 边界,每一行每 300ms 都要重新走一遍。
 *
 * ⚠️ 自定义比较:`file` 本身的引用也不稳定(扁平视图下它直接来自 `status.files`,树状视图
 * 下来自按内容签名 memo 过的 `trees`,但两条路径都可能在"内容没变"时仍是新对象),所以按
 * `path/status/staged/renamedFrom` 这几个值比较,而不是比引用。几个回调 prop 是父组件每次
 * 渲染现造的闭包(捕获的是当次的 `f`/`runOp`/`git` 等),但只要上面几个值没变,新造的闭包
 * 行为和上一个完全一样——所以比较时刻意不看它们,只看值,才能真的命中 memo。
 */
const FileRow = memo(
  function FileRow({
    file: f,
    depth,
    selected,
    confirmDiscard,
    onRowClick,
    onRowContextMenu,
    onUnstage,
    onStage,
    onDiscardClick
  }: {
    file: GitStatusFile
    depth?: number
    selected: boolean
    /** 这一行是否处在「确认撤销」二次确认态(面板级共享同一把 `confirmKey`,同时只有一行会是 true)。 */
    confirmDiscard: boolean
    onRowClick: () => void
    onRowContextMenu: (e: React.MouseEvent) => void
    onUnstage: () => void
    onStage: () => void
    onDiscardClick: () => void
  }) {
    return (
      <li key={`${f.staged ? 's' : 'w'}:${f.path}`} role="none">
        {/* A div, not a button — the row hosts nested action buttons.
            无障碍(U6):只补 role + aria-selected,不补 tabIndex/按键。键盘走的是外层
            `.gitpanel__scroll` 那一层(焦点停在容器上,↑↓ / ⌃N⌃P / ←→ 挪的是 `sel`/`dirCursor`
            这把虚拟光标)——行自己进 Tab 序列的话,改动一多 Tab 就走不出这一列,还和容器各管一半。
            扁平视图是 listbox 里的 option,树状视图是 tree 里的 treeitem(外层 ul 跟着换)。 */}
        <div
          className={`gitfile${selected ? ' is-selected' : ''}`}
          role={depth === undefined ? 'option' : 'treeitem'}
          aria-selected={selected}
          aria-level={depth === undefined ? undefined : depth + 1}
          // 显式名字:按内容算会把行尾那几颗按钮(加入暂存区 / 撤销…)也拼进来。
          aria-label={`${f.path}(${GIT_STATUS_LABEL[f.status]})`}
          style={depth === undefined ? undefined : ({ '--git-depth': depth } as React.CSSProperties)}
          title={`${f.renamedFrom ? `${f.renamedFrom} → ${f.path}` : f.path}\n(右键更多操作)`}
          onClick={onRowClick}
          // 右键也算选中(VSCode 就是这样)—— 否则菜单说的是这一行,而右边的对比还停在别的文件上。
          onContextMenu={onRowContextMenu}
        >
          {/* 树状下补一个和小三角同宽的占位 —— 否则同一层的文件名和目录名对不齐。 */}
          {depth !== undefined && <span className="gitfile-sp" aria-hidden="true" />}
          <span className={`gitfile__badge gitfile__badge--${f.status}`} aria-label={GIT_STATUS_LABEL[f.status]}>
            {f.status}
          </span>
          <span className="gitfile__name">{depth === undefined ? baseName(f.path) : treeFileName(f)}</span>
          {depth === undefined && <span className="gitfile__dir">{dirName(f.path)}</span>}
          {f.staged ? (
            <button
              type="button"
              className="gitfile__act"
              title="移出暂存区(不改动文件内容)"
              aria-label="移出暂存区"
              onClick={(e) => {
                e.stopPropagation()
                onUnstage()
              }}
            >
              −
            </button>
          ) : (
            <>
              <button
                type="button"
                className="gitfile__act"
                title={f.status === 'C' ? '标记为已解决并暂存' : '加入暂存区(git add)'}
                aria-label={f.status === 'C' ? '标记为已解决并暂存' : '加入暂存区'}
                onClick={(e) => {
                  e.stopPropagation()
                  onStage()
                }}
              >
                +
              </button>
              <button
                type="button"
                className={`gitfile__discard${confirmDiscard ? ' is-confirm' : ''}`}
                title={f.status === 'U' ? '撤销:删除这个新文件' : '撤销未暂存的改动(回到已暂存/上次提交的样子)'}
                // 平时只画一枚 ↺ —— 读屏念不出它是什么;二次确认态画的是字,名字跟着字走。
                aria-label={confirmDiscard ? '确认撤销' : f.status === 'U' ? '撤销:删除这个新文件' : '撤销未暂存的改动'}
                onClick={(e) => {
                  e.stopPropagation()
                  onDiscardClick()
                }}
              >
                {confirmDiscard ? '确认撤销' : '↺'}
              </button>
            </>
          )}
        </div>
      </li>
    )
  },
  (prev, next) =>
    prev.file.path === next.file.path &&
    prev.file.status === next.file.status &&
    prev.file.staged === next.file.staged &&
    prev.file.renamedFrom === next.file.renamedFrom &&
    prev.depth === next.depth &&
    prev.selected === next.selected &&
    prev.confirmDiscard === next.confirmDiscard
)

/** 一个**目录行**(树状视图):小三角 + 文件夹 + 名字 + 这层几个文件(悬停时换成 ＋ / ↺)。
 *  抽成独立组件 + `memo` 的理由同 `FileRow`。 */
const DirRow = memo(
  function DirRow({
    dir: d,
    group,
    depth,
    isCollapsed,
    isCursor,
    confirmDiscard,
    onRowClick,
    onRowContextMenu,
    onUnstageAll,
    onStageAll,
    onDiscardClick
  }: {
    dir: GitTreeDir
    group: GitGroup
    depth: number
    isCollapsed: boolean
    isCursor: boolean
    confirmDiscard: boolean
    onRowClick: () => void
    onRowContextMenu: (e: React.MouseEvent) => void
    onUnstageAll: () => void
    onStageAll: () => void
    onDiscardClick: () => void
  }) {
    // 压缩过的目录链:前缀走灰、末段走正常字色 —— 被省略号切掉的是前缀,而"这一行的身份"是末段。
    const cut = d.label.lastIndexOf('/')
    return (
      <li key={`${group === 'staged' ? 's' : 'w'}:dir:${d.path}`} role="none">
        {/* 无障碍(U6):同 FileRow —— 键盘路由在外层容器上,这里只补语义。 */}
        <div
          className={`gitdir${isCollapsed ? ' is-collapsed' : ''}${isCursor ? ' is-cursor' : ''}`}
          role="treeitem"
          aria-level={depth + 1}
          aria-expanded={!isCollapsed}
          aria-selected={isCursor}
          aria-label={`${d.path}/ · ${d.count} 个改动`}
          style={{ '--git-depth': depth } as React.CSSProperties}
          title={`${d.path}/ · ${d.count} 个改动\n(点击折叠 / 展开,右键更多操作)`}
          onClick={onRowClick}
          onContextMenu={onRowContextMenu}
        >
          <span className="gitdir__caret" aria-hidden="true">
            <IconCaretDownGlyph size={12} />
          </span>
          <span className="gitdir__ico" aria-hidden="true">
            <IconFolderGlyph size={14} />
          </span>
          <span className="gitdir__name">
            {cut < 0 ? d.label : <><span className="gitdir__pre">{d.label.slice(0, cut + 1)}</span>{d.label.slice(cut + 1)}</>}
          </span>
          <span className="gitdir__n">{d.count}</span>
          {group === 'staged' ? (
            <button
              type="button"
              className="gitdir__act"
              title={`把这个目录下的 ${d.count} 个改动全部移出暂存区(不改动文件内容)`}
              aria-label={`把这个目录下的 ${d.count} 个改动全部移出暂存区`}
              onClick={(e) => {
                e.stopPropagation()
                onUnstageAll()
              }}
            >
              −
            </button>
          ) : (
            <>
              <button
                type="button"
                className="gitdir__act"
                title={`把这个目录下的 ${d.count} 个改动全部加入暂存区`}
                aria-label={`把这个目录下的 ${d.count} 个改动全部加入暂存区`}
                onClick={(e) => {
                  e.stopPropagation()
                  onStageAll()
                }}
              >
                +
              </button>
              <button
                type="button"
                className={`gitdir__act gitdir__act--danger${confirmDiscard ? ' is-confirm' : ''}`}
                title={`撤销这个目录下的 ${d.count} 个改动 —— ${gitWarn.discardFiles(d.count)}`}
                aria-label={confirmDiscard ? `确认撤销 ${d.count} 个` : `撤销这个目录下的 ${d.count} 个改动`}
                onClick={(e) => {
                  e.stopPropagation()
                  onDiscardClick()
                }}
              >
                {confirmDiscard ? `确认撤销 ${d.count} 个` : '↺'}
              </button>
            </>
          )}
        </div>
      </li>
    )
  },
  (prev, next) =>
    prev.dir.path === next.dir.path &&
    prev.dir.count === next.dir.count &&
    prev.dir.label === next.dir.label &&
    prev.group === next.group &&
    prev.depth === next.depth &&
    prev.isCollapsed === next.isCollapsed &&
    prev.isCursor === next.isCursor &&
    prev.confirmDiscard === next.confirmDiscard
)

/** Left column in Git mode, VSCode SCM-style: branch header + uncommitted changes
 *  on top, the commit graph below, a draggable splitter between them. Clicking a
 *  change or a commit selects what the main area's detail view shows. The log lives
 *  here so selections never lose the loaded pages. */
function GitChangesPanel({
  refreshKey,
  sel,
  onSelect,
  cmdRef,
  pendingCommand,
  onOpenMagit,
  onOpenFile,
  projectDir,
  engineRemote
}: {
  refreshKey: number
  sel: GitSel
  onSelect: (s: GitSel) => void
  /** 右键菜单里的「在编辑器中打开」。没给就不画那一行(而不是画一条按下去没反应的)。
   *  收项目相对路径;项目目录之外的文件给的是**绝对路径**(编辑器按外部文件打开)。 */
  onOpenFile?: (path: string) => void
  /** 项目根的绝对路径 —— 只为「复制完整路径」那一行;空的时候那行退成复制相对路径。 */
  projectDir?: string
  /** 灰掉「用系统默认应用打开」/「在访达中显示」—— 见 editor/index 的 EditorPaneProps.engineRemote。 */
  engineRemote?: boolean
  /**
   * 重新打开 magit 那一层(住在 App 根上,editor/magit-overlay.tsx)。
   *
   * ⚠️ 给了才画那颗按钮 —— 不给(单测里的挂法)时画一颗按下去什么都不发生的按钮比没有更糟。
   *
   * `menu` 给了就顺手把 magit 的那张 transient 打开 —— 「⋯」里「交给 magit」那一组走这条。
   * 不给 = 照常停在状态视图(⌨ 那颗按钮)。
   */
  onOpenMagit?: (menu?: string) => void
  /** 前缀键 g 组那七条命令的落点(挂载期间登记,卸载时摘掉)。见 editor/index 的 sendGitCommand。 */
  cmdRef: { current: ((command: GitCommand) => void) | null }
  /** 这块面板挂载之前就到了的那一条命令。 */
  pendingCommand: { current: GitCommand | null }
}) {
  const git = useProjectGit()
  // 右键菜单里那四行「在访达中显示 / 用系统默认应用打开」用它 —— 和文件树右键是同一条路。
  const fs = useProjectFs()
  const [status, setStatus] = useState<GitRepoStatus | null>(null)
  const [log, setLog] = useState<{ isRepo: boolean; commits: GitLogCommit[]; hasMore: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  // 写操作的执行体 + 两步确认 —— 与 magit buffer 共用同一条路径(见 ./git-shared)。
  // 解构出来是刻意的:下面几百行里的 `opBusy` / `runOp` / `setConfirmKey` 一个字都不用改,
  // 而抽件这一步本身就该是"行为完全不变"的。
  const {
    opBusy,
    opError,
    opNote,
    forceOffer,
    retrackOffer,
    conflictBranch,
    confirmKey,
    tick,
    bump,
    setOpNote,
    setConflictBranch,
    setConfirmKey,
    runOp,
    runNet
  } = useGitOps()
  // Graph section height (px) — the sash drags it, persisted across sessions. A ref, not
  // state: the drag writes the DOM directly (see onSplitDown), and rendering FROM the ref
  // means a re-render landing mid-drag (a refresh tick, say) can't snap the section back.
  const graphHRef = useRef(0)
  if (!graphHRef.current) graphHRef.current = storedGraphH()
  const rootRef = useRef<HTMLDivElement>(null)
  // The graph section's DOM node — the sash resizes it imperatively while dragging.
  const graphRef = useRef<HTMLDivElement>(null)
  const countRef = useRef(0)
  // Write-operation UI: branch menu, commit message.
  // (in-flight/error state 与两步确认都在上面那个 useGitOps 里 —— 见 ./git-shared。)
  const [branches, setBranches] = useState<GitBranchList | null>(null)
  const [branchMenu, setBranchMenu] = useState(false)
  /** 「⋯」那张单子开着没有。和分支菜单**互斥**(见下面 openMore/openBranchMenu)。 */
  const [moreMenu, setMoreMenu] = useState(false)
  const [newBranch, setNewBranch] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  /**
   * 仓库的完整状态 —— **只为中间态那一段读**(rebase / merge / cherry-pick / revert / am /
   * bisect 停在半路)。
   *
   * ⚠️ 为什么多读一次,而不是把整块面板迁到 `repoState()`:那一次调用确实比
   * `status + branches + stashList` 三次更全也更省,但它给的是 porcelain v2 的两位状态字
   * (同一个文件可以**同时**在已暂存和未暂存两侧),而这块面板的每一行是一个 `staged: boolean`。
   * 迁过去等于把改动列表整段重写 —— 那是另一件事,不该混在"补上中间态"里做。
   *
   * ⚠️ **不能自己从 status 猜**「是不是在 rebase 中间」:能不能 继续/跳过/放弃 由
   * `sequencerActions` 说了算,而那是主进程从 `.git/` 里那几个文件推出来的(见
   * GitSequencerActions 的注释)。界面猜错的表现是按钮亮着、按下去撞一句 git 的拒绝。
   */
  const [repo, setRepo] = useState<GitRepoState | null>(null)
  // ── 标签 / 远端 / 工作树:折得起来、展开才读(见 RefSection 的注释)────────────
  const [sects, setSects] = useState<Record<RefSectId, boolean>>(storedSects)
  const toggleSect = (id: RefSectId): void =>
    setSects((s) => {
      const next = { ...s, [id]: !s[id] }
      localStorage.setItem('selena.gitSects', JSON.stringify(next))
      return next
    })
  // ── 改动列表:列表 / 树状 ──────────────────────────────────────────────────
  const [fileView, setFileView] = useState<GitFileView>(storedGitView)
  const [collapsed, setCollapsed] = useState<Record<GitGroup, string[]>>(storedTreeCollapsed)
  /**
   * 键盘停在**哪个目录行**上(null = 停在某个文件行上,那由 `sel` 说)。
   *
   * ⚠️ 为什么要第二个游标,而不是把目录也塞进 `sel`:`sel` 的语义是"主区在显示什么",
   *    而目录行**没有 diff 可显示**。塞进去的话每个读 `sel` 的地方(主区、文件历史、
   *    提交后清空)都要多一条"如果是目录就……"。两个游标、互斥,由 moveCursor 保证。
   */
  const [dirCursor, setDirCursor] = useState<{ group: GitGroup; path: string } | null>(null)
  const [tags, setTags] = useState<GitTagList | null>(null)
  const [remotes, setRemotes] = useState<GitRemoteList | null>(null)
  const [worktrees, setWorktrees] = useState<{ ok: boolean; items: GitWorktree[]; error: string } | null>(null)
  /** 就地起名的那三个表单(null = 没在起名)。 */
  const [newTag, setNewTag] = useState<string | null>(null)
  const [newRemote, setNewRemote] = useState<{ name: string; url: string } | null>(null)
  const [newWorktree, setNewWorktree] = useState<{ path: string; branch: string } | null>(null)
  // 「放一边的改动」(stash)。
  const [stashes, setStashes] = useState<GitStashEntry[]>([])
  /** `git stash list` 自己失败了。空列表 + 空这条 = 真的没有 stash。 */
  const [stashErr, setStashErr] = useState('')
  /** 右键菜单(八种落点共用一张 —— 见 ScmTarget)。null = 没开。 */
  const [menu, setMenu] = useState<ScmMenuState | null>(null)
  // 点外面 / Esc 收起 —— 统一走 useDismiss(P2-3)。coversPreview:false,理由同 ScmMenu
  // (这块面板只在 codeActive 时挂载,那时原生预览本来就不显示)。⚠️ 原来这里只处理"点外面"、
  // 没有 Escape(按 Esc 没反应);现在跟其它下拉一致,免费多了这一条。
  const branchWrapRef = useDismiss<HTMLDivElement>(branchMenu, () => setBranchMenu(false))

  // ── 进取消链(2026-08-14)────────────────────────────────────────────────
  // 原先这里在 input 的 onKeyDown 里收 Escape。收编进统一的链之后由层级决定顺序(就地起名
  // 是 INLINE)。**带守卫**(没开时返回 false)—— 恒返回 true 会让这块面板一挂载就把 Esc
  // 吃掉,而它是常驻的。
  // (右键菜单 `menu` 的 Escape 原来在这儿单独收一遍、和 ScmMenu 内部的点外面判定分成两处
  // 手写实现——现在 ScmMenu 换成 useDismiss 之后 Escape 也并进了那一份,这里不用再收一遍。)
  useCancelable(CANCEL_LEVEL.INLINE, () => {
    if (newBranch === null) return false
    setNewBranch(null)
    return true
  })
  // 走行、翻屏、折叠还是列表自己接着(要滚虚拟列表);这儿只补上和别的列表共用的那几记单键。
  const keymap = useKeymap('git', { 'quit-panel': () => leavePanel() })
  /** 提交说明框 —— `⌥M g c` 的落点(提交这件事必须先有一句话,所以那条命令是"聚焦"不是"执行")。*/
  const msgRef = useRef<HTMLTextAreaElement>(null)
  /**
   * 收到了但还没执行的那一条 git 命令。
   *
   * 为什么要排队而不是当场跑:仓库状态(status / branches)是异步读回来的,而命令几乎**总是**
   * 先到 —— 挂载那一帧 status 还是 null,那时执行任何一条都只能是空操作,表现就是
   * 「按了 ⌥M g p,什么都没发生」。所以先存下来,等 status 到了再跑(见下面那个 effect)。
   */
  const [queuedCmd, setQueuedCmd] = useState<GitCommand | null>(null)
  /** 真正的执行体。它要用 staged / unstaged / runOp 这些在早退之后才算得出来的东西,
   *  而 hooks 不能写在早退后面 —— 所以放进 ref,由上面那个 effect 隔着一层调。 */
  const runCmdRef = useRef<(command: GitCommand) => void>(() => {})
  useEffect(() => {
    cmdRef.current = (command) => setQueuedCmd(command)
    // 挂载之前就到的那一条(⌥M g p 时这块面板还没渲染过)。
    const pend = pendingCommand.current
    pendingCommand.current = null
    if (pend) setQueuedCmd(pend)
    return () => {
      cmdRef.current = null
    }
  }, [cmdRef, pendingCommand])
  useEffect(() => {
    // status 还没读回来:**什么都不做,也不清队列** —— 它到了之后这个 effect 会再跑一次。
    if (!queuedCmd || !status) return
    setQueuedCmd(null)
    // 不是 git 仓库时只是丢掉:面板上那句「当前项目还不是 git 仓库」已经在眼前了,
    // 再补一条错误提示是同一件事说两遍。
    if (status.isRepo) runCmdRef.current(queuedCmd)
  }, [queuedCmd, status])
  useEffect(() => {
    let alive = true
    void git.status().then((s) => {
      if (alive) setStatus(s)
    })
    void git.branches().then((b) => {
      if (alive) setBranches(b)
    })
    void git.repoState().then((s) => {
      if (alive) setRepo(s)
    })
    void git.stashList().then((s) => {
      if (!alive) return
      // 「读不到」不能退化成「一条都没有」:这一段是空就整个不画的,于是一次失败长得和
      // 「你没有 stash」一模一样,而人会照着那个结论去切分支(见 GitStashList 的注释)。
      setStashes(s.entries)
      setStashErr(s.ok ? '' : s.error)
    })
    return () => {
      alive = false
    }
  }, [refreshKey, tick])
  // 展开哪一段就读哪一段(折着时一次 git 都不跑 —— 见 RefSection ②)。刷新 tick 变了也重读:
  // 打了标签 / 加了远端之后那一段必须当场对得上,否则人会以为没成功而再来一遍。
  useEffect(() => {
    let alive = true
    if (sects.tags) void git.tags().then((r) => alive && setTags(r))
    if (sects.remotes) void git.remotes().then((r) => alive && setRemotes(r))
    if (sects.worktrees) void git.worktrees().then((r) => alive && setWorktrees(r))
    return () => {
      alive = false
    }
  }, [git, sects.tags, sects.remotes, sects.worktrees, refreshKey, tick])
  // (右键菜单的「点外面收起」搬进了 ScmMenu —— 八张单子共用同一条,现在是 useDismiss。)
  // (「没确认的危险按钮过一会儿自己回弹」那条 effect 搬进了 useGitOps —— 见 ./git-shared,
  //  连"焦点停在按钮上时不回弹"那一条也一起,两套界面共用同一个手感。)
  // (分支菜单的「点外面收起」也并进了 useDismiss —— 见上面 branchWrapRef 那一行。)
  useEffect(() => {
    let alive = true
    setBusy(true)
    // Refresh keeps the already-loaded depth (capped at the backend's 500/page).
    const limit = Math.min(500, Math.max(GIT_PAGE, countRef.current))
    void git.log(0, limit).then((r) => {
      if (!alive) return
      countRef.current = r.commits.length
      setLog(r)
      setBusy(false)
    })
    return () => {
      alive = false
    }
  }, [refreshKey, tick])
  async function loadMore(): Promise<void> {
    if (!log || busy) return
    setBusy(true)
    const r = await git.log(log.commits.length, GIT_PAGE)
    const commits = [...log.commits, ...r.commits]
    countRef.current = commits.length
    setLog({ isRepo: log.isRepo, commits, hasMore: r.hasMore })
    setBusy(false)
  }
  // (runOp / runNet 搬进了 useGitOps —— 见 ./git-shared。它们与 magit buffer 共用同一条
  //  路径:那里面有几条只在特定失败下才看得见的行为(强制推送的提示、冲突分支的快捷按钮),
  //  各写一份的话必然有一套漏掉,而漏掉的那套不会报错。)

  /** 推送要先跑的本地检查 —— 没有钩子时是 undefined(那时别拿一句多余的话占地方)。 */
  const pushSlowNote = branches?.prePushHook ? '这个仓库装了 pre-push 钩子,先在本地跑一遍检查,可能要一两分钟' : undefined

  /** 推送按钮的 tooltip / 确认文案 —— 必须说出**推到哪儿、几个提交**(不说清就是让你信息不全地点「是」)。 */
  function pushLabel(): string {
    // 「会先跑一两分钟检查」和"推几个提交"一样属于点下去之前该知道的事。
    const slow = pushSlowNote ? `\n⚠️ ${pushSlowNote}` : ''
    if (!branches?.hasUpstream) return `推送(这个分支还没有上游,会同时设为上游)${slow}`
    if (branches.ahead === 0) return `推送 —— 上次取回时远端已经是最新的,大概没什么要推${slow}`
    return `推送 ${branches.ahead} 个提交到上游(${branches.current})${slow}`
  }

  /** Checkout with the「先放一边再切换」affordance on dirty-conflict failures.
   *  `remote` targets are refs like 'origin/main' — checkoutRemote lands on a local
   *  tracking branch instead of a detached HEAD. */
  async function doCheckout(target: string, remote = false): Promise<void> {
    const r = await runOp(
      () => (remote ? git.checkoutRemote(target) : git.checkout(target)),
      () => setBranchMenu(false)
    )
    if (r && !r.ok && /would be overwritten|local changes/i.test(r.error))
      setConflictBranch({ name: target, remote })
  }
  const rows = useMemo(() => layoutGraph(log?.commits ?? []), [log])
  // 当前分支那条主干线 —— 切分支时这张图的拓扑一个字都不会变(它画的是全部 ref 的全局拓扑),
  // 唯一会变的就是这条线落在哪儿。空 map = HEAD 不在这批提交里,那时一根都不压暗。
  // ⚠️ 必须 useMemo:`GraphRowSvg` 是 memo 的,每次渲染现算会让 `trunk` 每行都是新对象,
  //    fs-watch 那个 300ms tick 就会把整屏的 svg 全部重画一遍(见那边 memo 的注释)。
  const trunk = useMemo(() => headTrunk(rows), [rows])
  // 图列宽度跟着**看得见的那几行**走,不是全表最宽那行。从前取的是已加载全部提交里的最大
  // 泳道数 —— 底下某段分支多的地方有十来条泳道,于是顶上只用两三条泳道的行也一律留出近百
  // px 的空白,标题被挤得只剩半截。代价(用户认过的):滚动时一旦宽行进出视口,标题起点会
  // 左右挪一下。
  // ⚠️ 展开区(`.gitrow__files`)也带 data-gi:行头滚出去了、展开区还在视口里时,里面那几条
  //    续接线(`railLanes`)的泳道号 ≤ 这一行的 width,照样要给它们留够宽度,不然线压在文件名上。
  // ⚠️ 量的是 DOM 不是按行高算:展开区高度不定,算行号会错位。行按顺序排,出了视口底边就停。
  const graphListRef = useRef<HTMLDivElement>(null)
  const [visLanes, setVisLanes] = useState<number | null>(null)
  const lanesRafRef = useRef(0)
  const measureVisLanes = (): void => {
    const list = graphListRef.current
    if (!list) return
    const box = list.getBoundingClientRect()
    let m = 0
    for (const el of list.querySelectorAll<HTMLElement>('[data-gi]')) {
      const r = el.getBoundingClientRect()
      if (r.top >= box.bottom) break
      if (r.bottom <= box.top) continue
      const row = rows[Number(el.dataset.gi)]
      if (row) m = Math.max(m, row.width)
    }
    const next = m > 0 ? m : null
    setVisLanes((cur) => (cur === next ? cur : next))
  }
  const measureVisLanesRef = useRef(measureVisLanes)
  measureVisLanesRef.current = measureVisLanes
  const onGraphScroll = (): void => {
    if (lanesRafRef.current) return
    lanesRafRef.current = requestAnimationFrame(() => {
      lanesRafRef.current = 0
      measureVisLanesRef.current()
    })
  }
  // 拖分隔条 / 窗口缩放会改视口高度,多露出来的行可能更宽。
  useLayoutEffect(() => {
    const list = graphListRef.current
    if (!list) return
    const ro = new ResizeObserver(() => measureVisLanesRef.current())
    ro.observe(list)
    return () => {
      ro.disconnect()
      cancelAnimationFrame(lanesRafRef.current)
      lanesRafRef.current = 0
    }
  }, [])
  const laneCount = visLanes ?? rows.reduce((m, r) => Math.max(m, r.width), 1)
  const graphW = laneX(laneCount - 1) + 7
  // Relative dot sizing: min/max of log1p(changed) across the loaded commits (reduce,
  // not Math.min(...spread), to stay safe as「加载更多」grows the list).
  const changeScale = useMemo(() => {
    let lo = Infinity
    let hi = -Infinity
    for (const c of log?.commits ?? []) {
      const v = Math.log1p(Math.max(0, c.changed))
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
    return { lo, hi }
  }, [log])
  // 曲线/直线——只读一次 `--graph-curve`,不引入 skinId。
  const graphCurve = useMemo(() => readGraphCurve(), [])
  const selHash = sel.view === 'commit' || sel.view === 'commitFile' ? sel.hash : null
  // Inline expansion (VSCode-style): the commit whose changed-files list is shown
  // right under its graph row, plus an immutable per-hash cache of those files
  // (a commit's file set never changes, so we keep it across refreshes).
  const [expanded, setExpanded] = useState<string | null>(null)
  const [filesCache, setFilesCache] = useState<Record<string, GitCommitFile[] | 'loading'>>({})
  // 图列宽度(见上面 `visLanes`):换数据 / 展开收起 / 文件列表加载完都会挪动行的位置。
  // layout effect 在画出来之前量完,第一帧就是窄的那版。
  useLayoutEffect(() => measureVisLanesRef.current(), [rows, expanded, filesCache])
  const [inlineFiles, setInlineFiles] = useState(storedInlineFiles)
  const switchInlineFiles = (): void => {
    const next = !inlineFiles
    setInlineFiles(next)
    localStorage.setItem('selena.gitInlineFiles', next ? '1' : '0')
    // 关掉时把已经展开的那条也收起来 —— 否则开关显示"关"、列表里却还挂着一份。
    if (!next) setExpanded(null)
  }
  /** Row click: select the commit (main area shows its detail) and — only when the
   *  「文件」开关打开 — toggle the inline file list, fetching it on first open. */
  function toggleCommit(hash: string): void {
    onSelect({ view: 'commit', hash })
    if (!inlineFiles) return
    setExpanded((cur) => (cur === hash ? null : hash))
    if (!filesCache[hash]) {
      setFilesCache((c) => ({ ...c, [hash]: 'loading' }))
      void git.commitDetail(hash).then((d) => {
        setFilesCache((c) => ({ ...c, [hash]: d ? d.files : [] }))
      })
    }
  }
  /** VSCode-style sash: drag to resize the graph section (up = taller graph).
   *  The drag writes the height STRAIGHT to the DOM node (one write per animation frame) and
   *  only persists on release: a setState per move re-rendered the whole commit graph
   *  (an SVG per row), which dropped frames and made the sash visibly lag the cursor.
   *  拖拽本身走 startSashDrag(pointer capture + 拖时关掉 iframe 命中),见 ../sash.ts。 */
  function onSplitDown(e: ReactPointerEvent<HTMLElement>): void {
    const startY = e.clientY
    const startH = graphHRef.current
    const maxH = Math.max(120, (rootRef.current?.clientHeight ?? 600) - 160)
    let raf = 0
    const paint = (): void => {
      raf = 0
      if (graphRef.current) graphRef.current.style.height = `${graphHRef.current}px`
    }
    startSashDrag(e, {
      cursor: 'row-resize',
      onMove: (ev) => {
        graphHRef.current = Math.min(maxH, Math.max(80, startH + (startY - ev.clientY)))
        if (!raf) raf = requestAnimationFrame(paint)
      },
      onEnd: () => {
        if (raf) cancelAnimationFrame(raf)
        paint()
        localStorage.setItem('selena.gitGraphH', String(Math.round(graphHRef.current)))
      }
    })
  }
  // ── 两种视图,同一张**可见行表**要用到的建树 ────────────────────────────────
  //
  // ⚠️ 必须放在下面 `if (!status) return …` 那两处早退**之前**:`useMemo` 是 hook,
  //    hooks 不能写在条件 return 之后(见上面 `runCmdRef` 那条注释,这块面板已经因为同一条
  //    规矩把别的东西 ref 过一次了)。所以这里不用还没声明的 `staged`/`unstaged`,直接从
  //    `status?.files` 取,`status` 为 null 时建出两棵空树——反正那两种情况都会在早退里
  //    直接返回,这两棵空树不会被用到,只是为了满足"hook 必须无条件调用"。
  //
  // memo 建树:`git.status()` 每 300ms 一轮,不管内容有没有变都会返回一份**全新**的
  // `status.files`(见上面那个 effect),直接拿 `status.files` 当依赖等于没 memo。这里改成
  // 按"路径+暂存态+状态字母+改名来源"这份内容签名做依赖:大仓库(几百~几千变更文件)时,
  // 真正没变的那 300ms 跳过建树+排序,只有内容真变了才重建。签名必须把 `status`/`renamedFrom`
  // 也算进去 —— 漏了的话同路径从 M 变成 D 这种"不换 staged 位但换状态字母"的情况会被误判成
  // "没变",吃到一份内容过时的树。
  const filesSig = (status?.files ?? [])
    .map((f) => `${f.staged ? 1 : 0}:${f.status}:${f.path}:${f.renamedFrom ?? ''}`)
    .join('|')
  const trees: Record<GitGroup, ReturnType<typeof buildFileTree>> = useMemo(
    () => ({
      staged: buildFileTree((status?.files ?? []).filter((f) => f.staged)),
      unstaged: buildFileTree((status?.files ?? []).filter((f) => !f.staged))
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- filesSig 是 status.files 的内容投影,内容不变就不重建
    [filesSig]
  )
  // ── 改动列表虚拟滚动(仅超大列表启用,见 git-rows.ts 的 GIT_VIRTUALIZE_MIN)────────
  //
  // 行高:`.gitfile`/`.gitdir` 不像 magit 那样有 `--magit-row-h` 这种 CSS 变量可读,这里用一个
  // 不可见的探针行量。用探针而不是量一行「真实」内容:虚拟化开启时,当前滚动到的那一段完全
  // 可能一行真实内容都没挂载(比如 staged 很大、正滚在 unstaged 那一段),探针脱离滚动位置,
  // 恒定挂着,量出来的行高才不会因为「这一刻哪段可见」而忽有忽无。
  // ⚠️ 两个测量都用 `useLayoutEffect`(不是 `useEffect`):第一次挂载时(refs 还没就绪)
  //    `windowOf` 会先全量渲染一次(和改造前一样),`useEffect` 要等浏览器画完这一帧才跑,
  //    大列表会先闪一下"全部行"再收窄成窗口化那几行;`useLayoutEffect` 在同一帧画出来
  //    之前就跑完测量 + 触发这次收窄的重渲染,浏览器实际画出来的就已经是窗口化之后那版。
  const [rowH, setRowH] = useState(GIT_ROW_H_FALLBACK)
  const probeRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = probeRef.current
    if (!el) return
    const measure = (): void => {
      const h = el.getBoundingClientRect().height
      if (h > 0) setRowH((cur) => (Math.abs(cur - h) > 0.5 ? h : cur))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // 视口高度:板块可能因为分屏拖动 / 折叠标签段 / 窗口缩放而改变,只挂载时量一次会导致
  // 「窗口变高之后下面一截永远不渲染」。
  const [viewportH, setViewportH] = useState(GIT_VIEWPORT_H_FALLBACK)
  const scrollBoxRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = scrollBoxRef.current
    if (!box) return
    const measure = (): void => setViewportH(box.clientHeight)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, [])
  // 滚动本身不改任何 React state——加一个只为触发重渲染的计数器,用 rAF 合并同一帧内的
  // 多次 scroll 事件(浏览器可能一帧触发好几次),避免虚拟滚动本身反而变成新的滚动卡顿源。
  const [, setScrollTick] = useState(0)
  const scrollRafRef = useRef(0)
  const onGitScroll = (): void => {
    if (scrollRafRef.current) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0
      setScrollTick((t) => (t + 1) % 1_000_000)
    })
  }
  useEffect(() => () => {
    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current)
  }, [])
  const stagedUlRef = useRef<HTMLUListElement>(null)
  const unstagedUlRef = useRef<HTMLUListElement>(null)
  /**
   * ⌃V / ⌃⇧V 在这块面板里**属于这块面板**。
   *
   * 下面那个 onKeyDown 已经在有行可走时自己接了(`pageDir` 那段),这一条登记补的是没有行
   * 可走那半 —— `navRows.length === 0`(工作区干净)时它开头就 return 了,那一记会冒到
   * window 上,被 `pick()` 的兜底判给**背后那条对话**。人在一块空的改动面板里按 ⌃V,翻走的
   * 是聊天记录:不报错,也没人会把它当成 bug 报。
   *
   * ⚠️ `focusWithin` 传的是同一个 ref:这是一块**并排**的常驻面板,不是盖上来的层,不给
   *    这个参数它就会去抢 overlay 的"最近挂载者接管"名额(理由全文见 emacs-scroll.ts 的
   *    `pick`,和 tasks.tsx 那处同一条)。
   */
  useEmacsPaging(scrollBoxRef, true, scrollBoxRef)
  /**
   * 这一段(staged 或 unstaged)相对**它自己**顶端的滚动量——不是整个滚动容器的 scrollTop。
   * 两段共享同一个物理滚动容器,`getBoundingClientRect` 的差值已经把当前滚动位置算在内了,
   * 不需要再叠一次 `box.scrollTop`。行数不到阈值时**完全不读 DOM、不进这条路径**。
   */
  const windowOf = (
    ulRef: React.RefObject<HTMLUListElement | null>,
    count: number,
    keep: number
  ): { from: number; to: number; padTop: number; padBottom: number } | null => {
    if (count < GIT_VIRTUALIZE_MIN) return null
    const ul = ulRef.current
    const box = scrollBoxRef.current
    if (!ul || !box) return null // 首帧 ref 还没挂上——这一帧全量渲染，下一帧起才窗口化
    const local = box.getBoundingClientRect().top - ul.getBoundingClientRect().top
    return gitWindow(count, rowH, local, viewportH, keep)
  }
  if (!status) return <div className="gitpanel" />
  if (!status.isRepo) {
    return (
      <div className="gitpanel">
        <div className="gitpanel__empty empty-state">当前项目还不是 git 仓库,没有版本记录。可以让 AI「把项目初始化成 git 仓库」。</div>
      </div>
    )
  }
  const staged = status.files.filter((f) => f.staged)
  const unstaged = status.files.filter((f) => !f.staged)
  // After a commit, the just-committed file leaves the changes list — drop any working
  // selection so the detail pane doesn't linger on a now-empty diff (P3-17).
  const afterCommit = (): void => {
    setMsg('')
    if (sel.view === 'working') onSelect({ view: 'none' })
  }
  const isSel = (f: GitStatusFile): boolean =>
    sel.view === 'working' && sel.file.path === f.path && sel.file.staged === f.staged
  const collapsedSet = (g: GitGroup): Set<string> => new Set(collapsed[g])
  const rowsOf = (g: GitGroup): GitTreeRow[] =>
    fileView === 'tree'
      ? flattenVisible(trees[g], collapsedSet(g))
      : (g === 'staged' ? staged : unstaged).map((file) => ({ node: { kind: 'file', file }, depth: 0 }))
  const secRows: Record<GitGroup, GitTreeRow[]> = { staged: rowsOf('staged'), unstaged: rowsOf('unstaged') }
  /** 两组拼起来的那一串(带上"这一行属于哪组、在组里第几个")—— 键盘走的就是它。 */
  const navRows: { group: GitGroup; at: number; row: GitTreeRow }[] = (['staged', 'unstaged'] as const).flatMap((g) =>
    secRows[g].map((row, at) => ({ group: g, at, row }))
  )
  /** 光标此刻在这串里的第几个(-1 = 还没落在任何一行上)。 */
  const cursorAt = (): number =>
    navRows.findIndex(({ group, row }) =>
      row.node.kind === 'dir'
        ? dirCursor !== null && dirCursor.group === group && dirCursor.path === row.node.path
        : dirCursor === null && isSel(row.node.file)
    )
  /** 光标在 `group` 这一段里的下标(不是 `group` 就是 -1)——虚拟滚动的 `keep` 用它,
   *  保证光标/选中行不管窗口怎么滚都不会被裁没(见 virtual-rows.ts 里 `keep` 的注释)。 */
  const cursorAtIn = (group: GitGroup): number => {
    const hit = navRows[cursorAt()]
    return hit && hit.group === group ? hit.at : -1
  }
  /** 把光标落在第 i 行上:文件行 = 选中它(主区跟着显示 diff),目录行 = 只挪游标。 */
  const moveCursor = (i: number): void => {
    const hit = navRows[i]
    if (!hit) return
    if (hit.row.node.kind === 'file') {
      setDirCursor(null)
      onSelect({ view: 'working', file: hit.row.node.file })
    } else {
      setDirCursor({ group: hit.group, path: hit.row.node.path })
    }
  }
  const toggleDir = (g: GitGroup, path: string): void =>
    setCollapsed((c) => {
      const has = c[g].includes(path)
      const next = { ...c, [g]: has ? c[g].filter((p) => p !== path) : [...c[g], path] }
      localStorage.setItem('selena.gitTreeCollapsed', JSON.stringify(next))
      return next
    })
  /**
   * 换视图。
   *
   * 切到树状时把**当前选中文件的祖先目录全部展开** —— 否则上一次折起来的那几层会把刚才
   * 还看得见的那一行藏掉,而人只按了一下切换键(表现是"切过去之后我选的文件不见了")。
   */
  const switchView = (): void => {
    const next: GitFileView = fileView === 'tree' ? 'list' : 'tree'
    setFileView(next)
    localStorage.setItem('selena.gitView', next)
    setDirCursor(null)
    if (next !== 'tree' || sel.view !== 'working') return
    const g: GitGroup = sel.file.staged ? 'staged' : 'unstaged'
    const open = new Set(ancestorDirs(trees[g], sel.file.path))
    if (open.size === 0) return
    setCollapsed((c) => {
      const kept = c[g].filter((p) => !open.has(p))
      if (kept.length === c[g].length) return c
      const nextC = { ...c, [g]: kept }
      localStorage.setItem('selena.gitTreeCollapsed', JSON.stringify(nextC))
      return nextC
    })
  }
  /**
   * 目录级的写操作:**逐个文件**走和单行完全相同的那条路,撞到第一个失败就停。
   *
   * ⚠️ 为什么不直接把目录当 pathspec 交给 git(`git add -- <dir>` 是成立的):
   *  · 撤销那条会**悄悄漏掉一半** —— 单个文件的 discard 要先判"在不在索引里"(在 → checkout,
   *    不在 → clean;见主进程的 discardChanges)。一个既有改动文件、又有新建文件的目录,
   *    `checkout -- <dir>` 只还原前者,后者一个不删,而按钮上写的是"整个目录撤销";
   *  · 取消暂存那条对**改名**不成立:改名要连旧路径一起 reset,而旧路径可能在别的目录下。
   * 逐个走的代价是 N 次 IPC,和「全部撤销」(discardAll)同一个取舍 —— 那一处的注释里
   * 有同一句话。
   */
  const runEachFile = (files: readonly GitStatusFile[], op: (f: GitStatusFile) => Promise<GitOpResult>, after?: () => void): void => {
    const targets = [...files]
    void runOp(async () => {
      for (const f of targets) {
        const r = await op(f)
        if (!r.ok) return r
      }
      return { ok: true, error: '' }
    }, after)
  }
  /** 挑好的那几个逐个暂存。成没成都在底栏说:问的那块面板已经收了,只改列表的话看不出这一下动了谁。 */
  const stageFiles = async (files: readonly GitStatusFile[]): Promise<void> => {
    const r = await runOp(async () => {
      await reportEach(files, (f) => f.path, '暂存了', (f) => git.stage(f.path))
      return { ok: true, error: '' }
    })
    if (!r) message('上一步还没做完,这次什么都没暂存')
  }
  /** 目录级操作之后:主区停在的那个文件正好在这个目录下的话,把它放掉。 */
  const dropSelIn = (files: readonly GitStatusFile[]) => (): void => {
    if (sel.view === 'working' && files.some((f) => f.path === sel.file.path)) onSelect({ view: 'none' })
  }

  // ── 右键菜单:开 / 条目 / 表单 ──────────────────────────────────────────────
  //
  // ⚠️ 条目在 render 时才算(menuGroups 是个函数,不是存进 state 的数组):菜单开着的时候
  //    `confirmKey`、`opBusy`、这个文件是不是还在未暂存那一侧都会变,存下来的那份会过期,
  //    而过期的表现是"点了没反应"。

  /** 右键:选中这一行(和 VSCode 一样,右键也算选中)并开菜单。 */
  const openMenu = (e: React.MouseEvent, target: ScmTarget): void => {
    e.preventDefault()
    // 外层还有一层右键(提交历史那一行、面板空白处),不停下来会被后开的那张盖掉。
    e.stopPropagation()
    setConfirmKey(null)
    setMenu({ x: e.clientX, y: e.clientY, target })
  }
  /** 从一颗按钮上开菜单(提交按钮旁那颗 ▾)—— 贴着按钮左下角。 */
  const openMenuAt = (el: HTMLElement, target: ScmTarget): void => {
    const r = el.getBoundingClientRect()
    setConfirmKey(null)
    setMenu({ x: r.left, y: r.bottom + 2, target })
  }
  const closeMenu = (): void => setMenu(null)
  const copyAndClose = (text: string): void => {
    window.api.clipboard.writeText(text)
    closeMenu()
  }
  /**
   * 改动列表里的路径(仓库根相对,git 通道的约定)→ 项目相对;null = 不在项目目录里。
   *
   * ⚠️ 编辑器和 `fs.*` 只认项目相对的。子目录项目(monorepo 里的 `pkg/web`)里两者差一截前缀,
   *    原样递过去,「在编辑器中打开」仓库根那份 README.md 打开的是项目里的同名文件(B9 同族)。
   */
  const projRelOf = (repoRel: string): string | null => toProjectPath(status?.prefix ?? '', repoRel)
  /** 不在项目目录里的那几行,「在访达中显示」/「用系统默认应用打开」为什么灰着。
   *  ⚠️ 不写「打不开」:那是取舍不是事实(fs-ipc 的 absForShell 收绝对路径)。没接的理由:
   *     「用系统默认应用打开」是**执行**语义,那条 handler 的边界注释写的是「路径必须落在这个项目里」,
   *     这一下不在这儿顺手放宽。要看内容走「在编辑器中打开」(外部文件)。 */
  const OUTSIDE_PROJECT = '在项目目录之外(这个项目只是仓库里的一个子目录)—— 这一条只接了项目目录里的文件;要看它,用「在编辑器中打开」'
  /** 同上,文件夹那一行(「在编辑器中打开」对文件夹不适用,别把人往那儿指)。 */
  const OUTSIDE_PROJECT_DIR = '在项目目录之外(这个项目只是仓库里的一个子目录)—— 这一条只接了项目目录里的文件夹'
  /**
   * 「在编辑器中打开」要递给编辑器的路径:项目里的给项目相对;项目目录之外的给**绝对路径**
   * `${repo.root}/${path}` —— 编辑器按「外部文件」打开它(fs-ipc 的 isAbsolute → resolveExternalFile,
   * 列进编辑器的「外部」那一栏;和聊天里点开项目外的文件是同一条口子、同一种读写语义)。
   *
   * null(打开不了)的两种情况,各有一句实话(`openOutsideWhy`):
   *  · 远程项目:repo.root 是执行节点上的路径,项目目录之外那一截只能经节点的只读 `ext.read`
   *    (认的根由节点自己定)读,写回走不通 —— 没接;
   *  · 仓库状态还没回来 / 读失败:不知道仓库根,拼不出绝对路径。
   */
  const openPathOf = (repoRel: string): string | null => {
    const rel = projRelOf(repoRel)
    if (rel !== null) return rel
    if (engineRemote || !repo?.root) return null
    return `${repo.root}/${repoRel}`
  }
  const openOutsideWhy = (): string =>
    engineRemote
      ? '远程项目里,项目目录之外的文件这里没接(它们在执行节点上,编辑器只按项目目录读写)'
      : !repo?.root
        ? '还没读到仓库根的位置,拼不出这个文件的完整路径 —— 稍后再试'
        : '在项目目录之外(这个项目只是仓库里的一个子目录)—— 按外部文件打开,列在编辑器的「外部」那一栏'
  /** 改动列表里的路径 → 绝对路径。仓库根知道就按它拼(这份路径本来就相对它);不知道时按项目目录
   *  拼,再不行退回相对(总比复制一个假的绝对路径好)。 */
  const fullPath = (repoRel: string): string => {
    if (repo?.root) return `${repo.root}/${repoRel}`
    const rel = projRelOf(repoRel)
    return projectDir && rel !== null ? `${projectDir}/${rel}` : repoRel
  }
  /** 打开菜单里那个就地起名的表单(菜单不关 —— 输入框长在同一张单子里)。 */
  const openForm = (id: ScmFormId, value = ''): void => setMenu((m) => (m ? { ...m, form: { id, value } } : m))

  /**
   * 提交(可选:提交完接着推 / 接着同步)。
   *
   * ⚠️ 「提交并同步」是**一条** runNet 里的 pull → push,不是两条排队:拉取失败时必须**不推**,
   *    分成两条的话第二条照样跑,人看到的是一句"推送失败:non-fast-forward",而真正的原因
   *    (拉取被拒)已经被后一句话冲掉了。
   */
  const doCommit = (opts: { then?: 'push' | 'sync'; noVerify?: boolean } = {}): void => {
    const stagedOnly = staged.length > 0
    void runOp(
      () => git.commit(msg, { stagedOnly, ...(opts.noVerify ? { noVerify: true } : {}) }),
      afterCommit
    ).then((r) => {
      if (!r?.ok || !opts.then) return
      const setUpstream = !branches?.hasUpstream
      if (opts.then === 'push') {
        void runNet(() => git.push({ setUpstream }), '推送', pushSlowNote ? { slow: pushSlowNote } : undefined)
        return
      }
      void runNet(
        async () => {
          const p = await git.pull()
          return p.ok ? git.push({ setUpstream }) : p
        },
        '同步',
        pushSlowNote ? { slow: pushSlowNote } : undefined
      )
    })
  }

  /**
   * 「全部撤销」—— 一个一个 discard,**撞到第一个失败就停**并把那条错误交出去。
   *
   * ⚠️ 不用 `reset --hard`:那条连**已暂存**的改动一起回退、而未跟踪的新文件反倒留着 ——
   *    和这一行的字面意思("把未暂存的那些改动丢掉")是两件事。逐个走的代价是 N 次 IPC,
   *    而这一列本来就不长(超过几十个的时候人也不会用右键菜单来清)。
   */
  const discardAll = (): void => {
    const targets = [...unstaged]
    void runOp(
      async () => {
        for (const f of targets) {
          const r = await git.discard(f.path)
          if (!r.ok) return r
        }
        return { ok: true, error: '' }
      },
      () => {
        if (sel.view === 'working') onSelect({ view: 'none' })
      }
    )
  }

  /** 菜单里那个表单按回车之后跑哪一条。名字空着时按钮是灰的,所以这里不再判一次。 */
  const submitForm = (id: ScmFormId, value: string, t: ScmTarget): void => {
    const name = value.trim()
    if (id === 'branch-at' && t.kind === 'commit') void runOp(() => git.createBranchAt(name, t.hash), closeMenu)
    else if (id === 'tag-at' && t.kind === 'commit') void runOp(() => git.tagCreate(name, { at: t.hash }), closeMenu)
    else if (id === 'stash-branch' && t.kind === 'stash')
      void runOp(() => git.stashBranch(name, t.entry.index), closeMenu)
    else if (id === 'rename-branch' && t.kind === 'branch') void runOp(() => git.renameBranch(t.name, name), closeMenu)
    else if (id === 'rename-remote' && t.kind === 'remote') void runOp(() => git.remoteRename(t.name, name), closeMenu)
  }

  /** 菜单标题那一行(说清这张单子是关于**哪一个**东西的)。 */
  const menuHead = (t: ScmTarget): string => {
    switch (t.kind) {
      case 'file':
        return t.file.path
      case 'dir':
        return `${t.path}/ · ${t.files.length} 个改动`
      case 'section':
        return t.group === 'staged' ? `已暂存 · ${staged.length}` : `改动 · ${unstaged.length}`
      case 'stash':
        return t.entry.message
      case 'branch':
        return t.name
      case 'tag':
        return `标签 ${t.name}`
      case 'remote':
        return `${t.name} · ${t.url}`
      case 'worktree':
        return t.path
      case 'commit':
        return `${t.hash.slice(0, 8)} · ${t.subject}`
      case 'commitOpts':
        return '提交方式'
    }
  }

  /** 一张单子的条目,按组分(空组会被下面的渲染丢掉,不会留下两条挨着的分隔线)。 */
  const menuGroups = (t: ScmTarget): ScmRow[][] => {
    switch (t.kind) {
      case 'file': {
        const f = t.file
        const gone = f.status === 'D'
        const rel = projRelOf(f.path)
        const openPath = openPathOf(f.path)
        return [
          [
            // 项目目录之外的那条按外部文件打开(绝对路径);打开不了时照样列出来,灰着说为什么 ——
            // 悄悄少一行,人会以为菜单坏了。
            ...(onOpenFile && !gone && !f.isDir
              ? [
                  {
                    key: 'open',
                    label: '在编辑器中打开',
                    disabled: openPath === null,
                    title: rel === null ? openOutsideWhy() : undefined,
                    run: () => {
                      if (openPath !== null) onOpenFile(openPath)
                      closeMenu()
                    }
                  }
                ]
              : []),
            { key: 'diff', label: '看这个文件的改动', run: () => { onSelect({ view: 'working', file: f }); closeMenu() } },
            // 未跟踪的文件没有历史可看(git log 对它是空的)——列一条必然空手而归的入口比没有更糟。
            ...(f.status === 'U' || f.isDir
              ? []
              : [{ key: 'history', label: '这个文件的历史', run: () => { onSelect({ view: 'fileHistory', path: f.path }); closeMenu() } }])
          ],
          f.staged
            ? [{ key: 'unstage', label: '移出暂存区', title: '不改动文件内容', run: () => void runOp(() => git.unstage(f.path, f.renamedFrom)) }]
            : [
                {
                  key: 'stage',
                  label: f.status === 'C' ? '标记为已解决并暂存' : '加入暂存区',
                  run: () => void runOp(() => git.stage(f.path))
                },
                {
                  key: 'discard',
                  label: f.status === 'U' ? '删掉这个新文件' : '撤销这个文件的改动',
                  danger: f.status === 'U' ? `删掉「${baseName(f.path)}」(它还没被 git 记过,删了就没了)` : gitWarn.discardFiles(1),
                  run: () =>
                    void runOp(
                      () => git.discard(f.path),
                      () => {
                        if (sel.view === 'working' && sel.file.path === f.path) onSelect({ view: 'none' })
                      }
                    )
                }
              ],
          [
            // 未跟踪的文件本来就没被跟踪,`git rm --cached` 会被拒绝(回 nothing-to-do)。
            ...(f.status === 'U' || f.isDir
              ? []
              : [{ key: 'untrack', label: '不再跟踪,但文件留着', title: gitWarn.untrack(f.path), run: () => void runOp(() => git.untrack(f.path)) }]),
            {
              key: 'ignore',
              label: '加进 .gitignore',
              title: `往仓库根的 .gitignore 追加一行「${f.path}」(不重写你原来的内容)`,
              run: () => void runOp(() => git.ignoreAdd(f.path))
            }
          ],
          [
            { key: 'cp-rel', label: '复制相对路径', run: () => copyAndClose(f.path) },
            { key: 'cp-abs', label: '复制完整路径', run: () => copyAndClose(fullPath(f.path)) },
            // 文件已经被删掉时这两条必然失败(而且是**静默**失败 —— reveal/openInApp 没有回执)。
            ...(gone
              ? []
              : [
                  {
                    key: 'reveal',
                    label: window.api.platform === 'darwin' ? '在访达中显示' : '在文件管理器中显示',
                    // 远程项目:文件在执行节点上,这台 mac 打不开它 —— 灰掉比"点了没反应"强
                    // (main/fs-ipc.ts 的 absForShell 对远程项目一律 null)。
                    // 项目目录之外:这一条只接了项目相对路径(理由见 OUTSIDE_PROJECT),灰着说原因。
                    disabled: engineRemote || rel === null,
                    title: engineRemote ? '远程项目的文件在执行节点上,这台机器打不开它' : rel === null ? OUTSIDE_PROJECT : undefined,
                    run: () => {
                      if (rel !== null) fs.reveal(rel)
                      closeMenu()
                    }
                  },
                  {
                    key: 'open-app',
                    label: '用系统默认应用打开',
                    disabled: engineRemote || rel === null,
                    title: engineRemote ? '远程项目的文件在执行节点上,这台机器打不开它' : rel === null ? OUTSIDE_PROJECT : undefined,
                    run: () => {
                      if (rel !== null) fs.openInApp(rel)
                      closeMenu()
                    }
                  }
                ])
          ]
        ]
      }
      // 目录行:能做的就是"把这一整棵子树怎么样",外加路径那几条。
      // ⚠️ 没有「加进 .gitignore」—— 一个目录进了 ignore 之后连**已跟踪**的文件也会从列表里消失
      //    (ignore 不影响已跟踪文件的跟踪状态,但这一屏会变得和 git 的实际状态对不上),
      //    而这一下不可逆到"要手改 .gitignore 才回得来"。要 ignore 就在单个文件上做。
      case 'dir': {
        const n = t.files.length
        const collapsedNow = collapsed[t.group].includes(t.path)
        return [
          t.group === 'staged'
            ? [
                {
                  key: 'dir-unstage',
                  label: `把这 ${n} 个移出暂存区`,
                  title: '不改动文件内容',
                  run: () => runEachFile(t.files, (f) => git.unstage(f.path, f.renamedFrom))
                }
              ]
            : [
                { key: 'dir-stage', label: `把这 ${n} 个加入暂存区`, run: () => runEachFile(t.files, (f) => git.stage(f.path)) },
                {
                  key: 'dir-discard',
                  label: `撤销这 ${n} 个的改动`,
                  danger: gitWarn.discardFiles(n),
                  run: () => runEachFile(t.files, (f) => git.discard(f.path), dropSelIn(t.files))
                }
              ],
          [
            {
              key: 'dir-fold',
              label: collapsedNow ? '展开' : '折叠',
              run: () => {
                toggleDir(t.group, t.path)
                closeMenu()
              }
            }
          ],
          [
            { key: 'dir-cp-rel', label: '复制相对路径', run: () => copyAndClose(t.path) },
            { key: 'dir-cp-abs', label: '复制完整路径', run: () => copyAndClose(fullPath(t.path)) },
            {
              key: 'dir-reveal',
              label: window.api.platform === 'darwin' ? '在访达中显示' : '在文件管理器中显示',
              disabled: engineRemote || projRelOf(t.path) === null,
              title: engineRemote
                ? '远程项目的文件在执行节点上,这台机器打不开它'
                : projRelOf(t.path) === null
                  ? OUTSIDE_PROJECT_DIR
                  : undefined,
              run: () => {
                const rel = projRelOf(t.path)
                if (rel !== null) fs.reveal(rel)
                closeMenu()
              }
            }
          ]
        ]
      }
      case 'section':
        return t.group === 'staged'
          ? [
              [{ key: 'unstage-all', label: '全部移出暂存区', disabled: staged.length === 0, run: () => void runOp(() => git.unstageAll()) }],
              [{ key: 'refresh-s', label: '刷新', run: () => { bump(); closeMenu() } }]
            ]
          : [
              [
                { key: 'stage-all', label: '全部加入暂存区', disabled: unstaged.length === 0, run: () => void runOp(() => git.stageAll()) },
                {
                  key: 'discard-all',
                  label: '全部撤销',
                  disabled: unstaged.length === 0,
                  danger: gitWarn.discardFiles(unstaged.length),
                  run: discardAll
                }
              ],
              [
                {
                  key: 'stash-all',
                  label: '全部放一边',
                  title: '工作区回到干净状态,之后可随时取回',
                  disabled: status.files.length === 0,
                  run: () =>
                    void runOp(
                      () => git.stashPush(),
                      () => {
                        if (sel.view === 'working') onSelect({ view: 'none' })
                      }
                    )
                },
                {
                  key: 'snapshot',
                  label: '存个快照(工作区不动)',
                  disabled: status.files.length === 0,
                  run: () => void runOp(() => git.stashSnapshot(), () => setOpNote('存了一份快照,工作区没动。'))
                }
              ],
              [{ key: 'refresh-w', label: '刷新', run: () => { bump(); closeMenu() } }]
            ]
      case 'stash': {
        const s = t.entry
        return [
          [
            { key: 'pop', label: '取回(并从列表里删掉)', run: () => void runOp(() => git.stashPop(s.index, s.hash)) },
            // apply 与 pop 的差别只有"取回之后这条还在不在" —— 试探性地取回时要的正是它。
            { key: 'apply', label: '取回,但这条留着', run: () => void runOp(() => git.stashApply(s.index, s.hash)) },
            { key: 'stash-branch', label: '以它新建一个分支…', keepOpen: true, run: () => openForm('stash-branch') }
          ],
          [
            {
              key: 'stash-patch',
              label: '导出成 .patch',
              run: () => {
                void runOp(() => git.stashFormatPatch(s.index)).then((r) => {
                  // 落点必须说出来 —— 不说的话"成功了"和"什么都没发生"长得一样。
                  const p = (r as (GitOpResult & { path?: string }) | null)?.path
                  if (r?.ok) setOpNote(`导出到 ${p ?? '仓库根目录'}。`)
                })
              }
            },
            { key: 'cp-sha', label: '复制它的 sha', disabled: !s.hash, run: () => copyAndClose(s.hash) }
          ],
          [
            {
              key: 'drop',
              label: '丢掉',
              danger: gitWarn.dropStash(`「${s.message}」`),
              run: () =>
                void runOp(
                  () => git.stashDrop(s.index, s.hash),
                  () => setOpNote(`丢掉了「${s.message}」。${gitUndo.stash(s.hash.slice(0, 10))}`)
                )
            }
          ]
        ]
      }
      case 'branch': {
        const isCur = t.name === branches?.current
        const local = t.remote ? t.name.slice(t.name.indexOf('/') + 1) : t.name
        return [
          [
            {
              key: 'checkout',
              label: t.remote ? `切换到本地的 ${local}` : '切换到这个分支',
              disabled: isCur || (t.remote && local === branches?.current),
              run: () => { closeMenu(); void doCheckout(t.name, t.remote) }
            },
            ...(t.remote
              ? []
              : [{ key: 'rename-branch', label: '重命名…', keepOpen: true, run: () => openForm('rename-branch', t.name) }])
          ],
          [{ key: 'cp-branch', label: '复制分支名', run: () => copyAndClose(t.name) }],
          ...(t.remote || isCur
            ? []
            : [
                [
                  {
                    key: 'del-branch',
                    label: '删除这个分支',
                    danger: `删掉分支 ${t.name}(没合并的会被 git 拒绝)`,
                    run: () => void runOp(() => git.deleteBranch(t.name))
                  }
                ]
              ])
        ]
      }
      case 'tag':
        return [
          [
            {
              key: 'tag-checkout',
              label: '切到这个标签(只是回去看看)',
              title: '会离开当前分支,停在游离 HEAD 上;随时可从分支菜单切回来',
              run: () => { closeMenu(); void doCheckout(t.name) }
            },
            { key: 'cp-tag', label: '复制标签名', run: () => copyAndClose(t.name) }
          ],
          [
            {
              key: 'del-tag',
              label: '删除这个标签',
              danger: gitWarn.deleteTag(t.name),
              run: () => void runOp(() => git.tagDelete(t.name))
            }
          ]
        ]
      case 'remote':
        return [
          [
            { key: 'cp-url', label: '复制地址', run: () => copyAndClose(t.url) },
            { key: 'rename-remote', label: '重命名…', keepOpen: true, run: () => openForm('rename-remote', t.name) }
          ],
          [
            {
              key: 'prune',
              label: '清理已经没有的分支记录',
              title: `git remote prune ${t.name} —— 要联网`,
              run: () => { closeMenu(); void runNet(() => git.remotePrune(t.name), `清理 ${t.name}`) }
            },
            {
              key: 'fetch-remote',
              label: '从这里取回',
              title: '只更新远端分支的记录,不动你的工作区',
              run: () => { closeMenu(); void runNet(() => git.fetch(), '取回') }
            }
          ],
          [
            {
              key: 'del-remote',
              label: '删掉这个远端',
              danger: gitWarn.removeRemote(t.name),
              run: () => void runOp(() => git.remoteRemove(t.name))
            }
          ]
        ]
      case 'worktree':
        return [
          [
            { key: 'cp-wt', label: '复制目录路径', run: () => copyAndClose(t.path) },
            ...(t.branch ? [{ key: 'cp-wt-branch', label: '复制分支名', run: () => copyAndClose(t.branch) }] : [])
          ],
          // ⚠️ 主工作树不给移除 —— git 自己也会拒绝,而一颗按下去必然失败的条目比没有更糟。
          ...(t.primary
            ? []
            : [
                [
                  {
                    key: 'del-wt',
                    label: '移除这个工作树',
                    danger: gitWarn.removeWorktree(t.path),
                    run: () => void runOp(() => git.worktreeRemove(t.path))
                  }
                ]
              ])
        ]
      case 'commit':
        return [
          [
            { key: 'detail', label: '看这个提交的详情', run: () => { onSelect({ view: 'commit', hash: t.hash }); closeMenu() } },
            { key: 'cp-hash', label: '复制完整 hash', run: () => copyAndClose(t.hash) },
            { key: 'cp-line', label: '复制「hash + 标题」', run: () => copyAndClose(`${t.hash.slice(0, 8)} ${t.subject}`) }
          ],
          [
            { key: 'branch-at', label: '在此新建分支…', keepOpen: true, run: () => openForm('branch-at') },
            { key: 'tag-at', label: '在此打个标签…', keepOpen: true, run: () => openForm('tag-at') },
            {
              key: 'checkout-commit',
              label: '切到这个提交(只是回去看看)',
              title: '离开当前分支,把项目文件切到这个提交的样子(随时可从分支菜单切回来)',
              run: () => { closeMenu(); void doCheckout(t.hash) }
            }
          ],
          // 变基 / 拣选 / 回滚 / 重置**不在这里执行** —— 参数多的那几条统一交给 magit 的菜单,
          // 这边再做一套默认值等于第二个执行器(理由见下面「⋯」那张单子的注释)。
          ...(onOpenMagit
            ? [
                [
                  { key: 'magit-reset', label: '重置到这里…(magit)', run: () => { closeMenu(); onOpenMagit('reset') } },
                  { key: 'magit-cherry', label: '拣选到当前分支…(magit)', run: () => { closeMenu(); onOpenMagit('cherry') } },
                  { key: 'magit-revert', label: '回滚这个提交…(magit)', run: () => { closeMenu(); onOpenMagit('revert') } }
                ]
              ]
            : [])
        ]
      case 'commitOpts': {
        const noMsg = !msg.trim()
        const nothing = status.files.length === 0
        return [
          [
            {
              key: 'commit-push',
              label: '提交并推送',
              disabled: noMsg || nothing,
              title: branches?.hasUpstream ? '提交完接着推到上游' : '这个分支还没有上游,推的时候会同时设为上游',
              run: () => { closeMenu(); doCommit({ then: 'push' }) }
            },
            {
              key: 'commit-sync',
              label: '提交并同步(先拉后推)',
              disabled: noMsg || nothing,
              title: '提交 → 拉取(只允许快进)→ 推送。拉取被拒时**不会**接着推。',
              run: () => { closeMenu(); doCommit({ then: 'sync' }) }
            }
          ],
          [
            {
              key: 'commit-noverify',
              label: '提交(跳过钩子)',
              disabled: noMsg || nothing,
              title: 'git commit --no-verify —— 不跑 pre-commit / commit-msg 钩子',
              run: () => { closeMenu(); doCommit({ noVerify: true }) }
            },
            {
              key: 'amend-msg',
              label: '用这段说明修补上一条',
              disabled: noMsg || status.unborn,
              title: `amend —— 说明换成上面这段,暂存区里的东西一起并进去。${
                lastIsPublished ? `⚠️ ${gitWarn.amendPublished}` : ''
              }`,
              ...(lastIsPublished ? { danger: gitWarn.amendPublished } : {}),
              run: () => {
                closeMenu()
                void runOp(() => git.amend({ message: msg }), afterCommit).then((r) => {
                  if (r?.ok) setOpNote(`并进上一条了。${gitUndo.reset((r as GitRewriteResult).previous)}`)
                })
              }
            }
          ]
        ]
      }
    }
  }

  /**
   * 前缀键 g 组那七条命令的执行体(⌥M g s / g S / g c / g p / g l / g f / g b)。
   *
   * **一律走鼠标那条路上的同一个函数**(runOp / runNet / setConfirmKey),不另开一套:
   * 分开写的话「点推送」和「⌥M g p」迟早变成两件不完全一样的事 —— 最典型的是两步确认、
   * 和失败时那颗「强制推送」漏在其中一边(同 main 里 fireAction 抽出来共用的理由)。
   *
   * 四条刻意**不直接执行**的:
   *  · git-stage —— 只把焦点放到改动列表上,不碰暂存区(和 magit 那边的 ⌥M g s 同一个意思:
   *    打开来看。暂存哪几行,到了列表上再动手);
   *  · git-stage-files —— 先问暂存哪几个文件(magit-stage-files),答了才动手;
   *  · 提交 —— 提交必须先有一句说明,所以这条命令是把焦点送进说明框(打完 ⌘Enter 就提交,
   *    那条既有的键位不用改);
   *  · 分支 —— 展开菜单并把焦点放到第一个能点的分支上,之后 Tab / Enter 走完剩下的。
   *    一条"直接切分支"的命令没有意义:切到**哪个**分支才是这件事的全部内容。
   */
  runCmdRef.current = (command: GitCommand): void => {
    switch (command) {
      case 'git-stage':
        scrollBoxRef.current?.focus()
        return
      case 'git-stage-files': {
        // 先把焦点放到列表上:面板收起时焦点还给它打开前的地方,于是问完就在列表上接着走。
        scrollBoxRef.current?.focus()
        if (unstaged.length === 0) return message('没有可以暂存的改动')
        // 光标停在目录上时 `sel` 还是先前选着的那个文件,拿它当默认的话,回车暂存的是别处的。
        const at = dirCursor ? unstaged.find((f) => f.path.startsWith(`${dirCursor.path}/`)) : sel.view === 'working' ? sel.file : undefined
        void openHelm({
          name: '暂存文件',
          // 单子是这一刻的改动:过后再「恢复上次那块」开回来,列的是已经暂存掉的东西。
          ask: true,
          placeholder: '暂存哪几个文件',
          ...(at ? { initialAt: at.path } : {}),
          sources: [stageFilesSource(unstaged, stageFiles)]
        })
        return
      }
      case 'git-commit':
        msgRef.current?.focus()
        return
      case 'git-push':
        // 与那颗按钮**同一个两步确认**:第一下把它填成"确认",第二下才真的推。
        if (confirmKey === 'push') {
          void runNet(() => git.push({ setUpstream: !branches?.hasUpstream }), '推送', { slow: pushSlowNote })
          return
        }
        setConfirmKey('push')
        // 焦点跟到那颗按钮上,于是**第二下就是回车**。不这么做的话唯一的确认方式是再走一遍
        // 整套 ⌥M g p —— 而 confirmKey 3 秒就回弹(见上面那个 effect),一套前缀键按下来
        // 正好卡在边上,表现成"确认了个寂寞,又变回推送了"。
        focusSoon('.gitpanel__syncbtn.is-confirm', 2000)
        return
      case 'git-pull':
        void runNet(() => git.pull(), '拉取')
        return
      case 'git-fetch':
        void runNet(() => git.fetch(), '取回')
        return
      case 'git-branch':
        setBranchMenu(true)
        // 菜单是这一帧才渲染的,所以焦点要等下一帧。当前分支那一行是 disabled 的,
        // :not(:disabled) 让焦点直接落在第一个**切得过去**的分支上。
        requestAnimationFrame(() => {
          // 认 __name 不认裸 button:后者会把某一行的删除按钮也算进来(排在同一行的名字后面),
          // 而落点必须和方向键走的是同一串,否则第一记 ↓ 会从"删除"跳去别的分支名。
          branchWrapRef.current?.querySelector<HTMLElement>('.gitbranches__name:not(:disabled)')?.focus()
        })
        return
    }
  }
  /**
   * One change row (staged: − unstage;unstaged: + stage / ↺ discard-with-confirm).
   *
   * `depth` 给了 = 树状视图里的一行:缩进走 `--git-depth`,**那半截路径不画**(它就是上面几行目录行
   * 说的事),于是文件名吃掉剩下的宽(见 styles.css 里 `.gittree .gitfile__name` 那段)。
   */
  const fileRow = (f: GitStatusFile, depth?: number): ReactNode => (
    <FileRow
      key={`${f.staged ? 's' : 'w'}:${f.path}`}
      file={f}
      depth={depth}
      selected={isSel(f)}
      confirmDiscard={confirmKey === `discard:${f.path}`}
      onRowClick={() => {
        setDirCursor(null)
        onSelect({ view: 'working', file: f })
      }}
      // 右键也算选中(VSCode 就是这样)—— 否则菜单说的是这一行,而右边的对比还停在别的文件上。
      onRowContextMenu={(e) => {
        setDirCursor(null)
        onSelect({ view: 'working', file: f })
        openMenu(e, { kind: 'file', file: f })
      }}
      onUnstage={() => void runOp(() => git.unstage(f.path, f.renamedFrom))}
      onStage={() => void runOp(() => git.stage(f.path))}
      onDiscardClick={() => {
        if (confirmKey === `discard:${f.path}`)
          void runOp(
            () => git.discard(f.path),
            () => {
              if (sel.view === 'working' && sel.file.path === f.path) onSelect({ view: 'none' })
            }
          )
        else setConfirmKey(`discard:${f.path}`)
      }}
    />
  )

  /**
   * 树状视图里的一个**目录行**:小三角 + 文件夹 + 名字 + 这层几个文件(悬停时换成 ＋ / ↺)。
   *
   * 三条:
   *  · 点整行 = 折叠/展开(和文件树同一个手势),**不改主区** —— 目录没有 diff 可看;
   *  · 计数和 ＋/↺ 占同一块地方(见 `.gitdir:hover .gitdir__n { display: none }`):
   *    240px 的列里既放计数又放两颗按钮,名字就没了;
   *  · ↺ 走**两步确认**,键是 `discard:dir:<path>` —— 和文件行的 `discard:<path>` 刻意不同前缀,
   *    否则一个和目录同名的文件会和它抢同一把钥匙(表现是"武装了另一行")。
   */
  const dirRow = (group: GitGroup, row: GitTreeRow): ReactNode => {
    if (row.node.kind !== 'dir') return null
    const d = row.node
    const isCollapsed = collapsed[group].includes(d.path)
    const isCursor = dirCursor !== null && dirCursor.group === group && dirCursor.path === d.path
    const confirm = `discard:dir:${d.path}`
    return (
      <DirRow
        key={`${group === 'staged' ? 's' : 'w'}:dir:${d.path}`}
        dir={d}
        group={group}
        depth={row.depth}
        isCollapsed={isCollapsed}
        isCursor={isCursor}
        confirmDiscard={confirmKey === confirm}
        onRowClick={() => {
          setDirCursor({ group, path: d.path })
          toggleDir(group, d.path)
        }}
        onRowContextMenu={(e) => {
          setDirCursor({ group, path: d.path })
          openMenu(e, { kind: 'dir', group, path: d.path, label: d.label, files: d.files })
        }}
        onUnstageAll={() => runEachFile(d.files, (f) => git.unstage(f.path, f.renamedFrom))}
        onStageAll={() => runEachFile(d.files, (f) => git.stage(f.path))}
        onDiscardClick={() => {
          if (confirmKey === confirm) runEachFile(d.files, (f) => git.discard(f.path), dropSelIn(d.files))
          else setConfirmKey(confirm)
        }}
      />
    )
  }

  /** 一行,不区分虚拟滚动窗口内外——单独抽出来给 sectionRows 两条路径(全量/窗口化)共用。 */
  const oneRow = (group: GitGroup, row: GitTreeRow): ReactNode =>
    row.node.kind === 'dir' ? dirRow(group, row) : fileRow(row.node.file, fileView === 'tree' ? row.depth : undefined)
  /**
   * 一组的行:树状下是「目录行 + 文件行」混着,扁平下就是原来那串文件行。
   *
   * 行数不到 `GIT_VIRTUALIZE_MIN` 时和改造前完全一样——原样 `.map` 全量渲染,不读任何 DOM、
   * 不进 `windowOf`。只有超大列表(几百~几千个改动文件)才会真的裁掉视口外的行,用两个
   * `<li>` 垫片撑出正确的滚动条长度(算术见 git-rows.ts 的 gitWindow)。
   */
  const sectionRows = (group: GitGroup): ReactNode[] => {
    const rows = secRows[group]
    const win = windowOf(group === 'staged' ? stagedUlRef : unstagedUlRef, rows.length, cursorAtIn(group))
    if (!win) return rows.map((row) => oneRow(group, row))
    const out: ReactNode[] = []
    if (win.padTop > 0) out.push(<li key="v-pad-top" style={{ height: win.padTop }} aria-hidden="true" />)
    for (let i = win.from; i < win.to; i++) out.push(oneRow(group, rows[i]))
    if (win.padBottom > 0) out.push(<li key="v-pad-bottom" style={{ height: win.padBottom }} aria-hidden="true" />)
    return out
  }
  /** 缩进与竖引导线都挂在 ul 上(`--indent` + 背景 gradient),所以两种视图差的就是这个 class。 */
  const filesUlClass = `gitpanel__files${fileView === 'tree' ? ' gittree has-guides' : ''}`
  /** 无障碍(U6):行是 option 还是 treeitem 跟着视图走(见 FileRow 那段),容器也得跟着换。 */
  const filesUlRole = fileView === 'tree' ? 'tree' : 'listbox'

  // ── 「⋯」那张单子 ─────────────────────────────────────────────────────────
  //
  // 分两组,而分组的判据是**这一下按下去会不会再问你**:
  //  · 上面一组:**没有参数**的一次性动作 —— 按下去就发生。它们走 `runOp` / `runNet`,和鼠标
  //    那条路上的每一颗按钮同一个执行体。
  //  · 下面一组:**参数多**的那几条(变基往哪儿挪、合并用什么策略、拣选哪几条)。它们**不在
  //    这里执行**,而是把 magit 对应的那张菜单打开。
  //
  // ⚠️ 第二组刻意不在这边"简化一下做个默认值":那等于**第二个执行器**。同一件事有两套关于
  //    "这一下会发生什么"的判断,一定会漂 —— 而漂掉的那一边不报错,它只是少警告了一句。
  //    这条约束和 gitWarn/gitUndo 那一份是同一个决定的两半。
  //
  // 「撤销上一条提交」要有**上一条**可回:根提交没有父,`HEAD~1` 会被 git 直接拒绝,而那句
  // 拒绝是英文的、来得比灰掉晚得多。`hasMore` 也算进去 —— 首屏只取了一页,不看它的话一个
  // 提交数正好等于页长的仓库会被误判成"只有这些"。
  const canUndoCommit = !status.unborn && ((log?.commits.length ?? 0) > 1 || log?.hasMore === true)
  /** 上一条已经推上去了 ⇒ 动它就是改写已发布的历史。判据与 magit 那边**同一个函数**。 */
  const lastIsPublished = willRewritePublished({
    hasUpstream: !!branches?.hasUpstream,
    ahead: branches?.ahead ?? 0
  })

  /** 一条「⋯」条目。`danger` 填了就走两步确认(和文件行的 ↺、分支的 × 同一套手感)。 */
  type MoreAct = {
    id: string
    label: string
    hint: string
    danger?: string
    disabled?: boolean
    run: () => void
  }

  /** reset 三档共用的那一下 —— 差别只在 mode 和事后那句话。 */
  const undoLastCommit = (mode: 'soft' | 'mixed' | 'hard', done: string): void => {
    void runOp(() =>
      git.reset({ mode, ref: 'HEAD~1', ...(mode === 'hard' ? { confirmDestructive: true } : {}) })
    ).then((r) => {
      // `previous` 是动手之前 HEAD 的 sha —— **唯一的退路**,所以一定要打出来。
      if (r?.ok) setOpNote(`${done}。${gitUndo.reset((r as GitRewriteResult).previous)}`)
    })
  }

  const moreActs: MoreAct[] = [
    {
      id: 'undo-soft',
      label: '撤销上一条提交,改动留在暂存区',
      hint: `reset --soft HEAD~1 —— 提交没了,改动原样躺在暂存区,改完说明再提交一次。${
        lastIsPublished ? `⚠️ ${gitWarn.amendPublished}` : ''
      }`,
      disabled: !canUndoCommit,
      run: () => undoLastCommit('soft', '撤销了上一条提交(改动还在暂存区)')
    },
    {
      id: 'undo-mixed',
      label: '撤销上一条提交,改动回到工作区',
      hint: `reset --mixed HEAD~1 —— 提交和暂存一起解开,改动回到"还没 add"的样子。${
        lastIsPublished ? `⚠️ ${gitWarn.amendPublished}` : ''
      }`,
      disabled: !canUndoCommit,
      run: () => undoLastCommit('mixed', '撤销了上一条提交(改动回到工作区)')
    },
    {
      id: 'undo-hard',
      label: '撤销上一条提交,连改动一起丢',
      hint: gitWarn.resetHard('HEAD~1'),
      danger: gitWarn.resetHard('HEAD~1'),
      disabled: !canUndoCommit,
      run: () => undoLastCommit('hard', '回退到上一条提交')
    },
    {
      id: 'amend',
      label: '把暂存的改动并进上一条提交',
      // 说明不改(--no-edit)—— 要改说明得有个输入框,那是 magit 的 commit 菜单在做的事。
      hint: `amend --no-edit —— 说明不变,暂存区里的东西并进上一条。${
        lastIsPublished ? `⚠️ ${gitWarn.amendPublished}` : ''
      }`,
      ...(lastIsPublished ? { danger: gitWarn.amendPublished } : {}),
      disabled: status.unborn || staged.length === 0,
      run: () => {
        void runOp(() => git.amend({ noEdit: true })).then((r) => {
          if (r?.ok) setOpNote(`并进上一条了。${gitUndo.reset((r as GitRewriteResult).previous)}`)
        })
      }
    },
    {
      id: 'snapshot',
      label: '存个快照(工作区不动)',
      // ⚠️ 和「收起改动」(stashPush)的区别就是**做完之后工作区还在不在** —— 那正是"存个档
      //    继续干"和"先收起来"的全部差别,所以这句话必须写在标签上而不是藏在 tooltip 里。
      hint: '在 stash 里留一份此刻的样子,工作区一个字节不变 —— 想大改之前先存个档。',
      disabled: staged.length === 0 && unstaged.length === 0,
      run: () => {
        void runOp(() => git.stashSnapshot(), () => setOpNote('存了一份快照,工作区没动。'))
      }
    }
  ]

  /**
   * 交给 magit 的那几条 —— **只开菜单,不执行**。
   *
   * ⚠️ `onOpenMagit` 没给(简洁/标准档)时整组不画:那些档下 magit 根本不挂载,画一条按下去
   *    没反应的入口比没有更糟。这不是两个判断,是同一个可选回调。
   */
  const handoffs: { id: string; label: string; hint: string }[] = [
    { id: 'magit-rebase', label: '变基…', hint: '把当前分支挪到别处 —— 挪到哪儿、怎么挪,在 magit 的 rebase 菜单里选' },
    { id: 'magit-merge', label: '合并…', hint: '合并另一条分支 —— 策略、要不要 squash,在 magit 的 merge 菜单里选' },
    { id: 'magit-cherry-pick', label: '拣选…', hint: '把别处的提交搬过来 —— 搬哪几条、要不要改说明' },
    { id: 'magit-revert', label: '回滚…', hint: '造一条反向提交撤掉某次改动(已经推出去的只能这么撤)' },
    { id: 'magit-reset', label: '重置到…', hint: '回到任意一条提交 —— 五档(soft/mixed/hard/keep/index)在菜单里选' },
    { id: 'magit-patch', label: '补丁…', hint: 'format-patch / apply —— 导出成 .patch 或把别人给的补丁打上' }
  ]

  return (
    <div className="gitpanel" ref={rootRef}>
      <div className="gitpanel__changes">
        <div className="gitpanel__branchwrap" ref={branchWrapRef}>
          <div className="gitpanel__branch">
            <button
              type="button"
              className="gitpanel__branch-btn"
              title={`当前分支:${status.branch} — 点击切换 / 管理分支`}
              // ⚠️ 互斥。两张单子都是**就地展开**的(不是浮层),同时开着的话下面的提交框会被
              //    顶出可视区,而人只按了一下。
              onClick={() => {
                setMoreMenu(false)
                setBranchMenu((v) => !v)
              }}
            >
              {/* ⚠️ 这四枚(⎇ ▾ ⌨ ⋯ ↻)原来全是**文字字符**,而同一行下面那三颗按钮里已经是
                  16 网格 / 1px 描边的 SVG —— 一个头部里并着三套字形体系,`⌨` 在 macOS 上还被
                  渲染成一个又宽又淡的键盘图案(截图里最脏的一段)。字体字形的粗细、基线、宽度
                  这边一点都控制不了,只能全换成 SVG。 */}
              <span className="gitpanel__branch-ico" aria-hidden="true">
                <IconBranchGlyph size={14} />
              </span>
              <span className="gitpanel__branch-name">{status.branch}</span>
              <span className="gitpanel__branch-caret" aria-hidden="true">
                <IconCaretDownGlyph size={14} />
              </span>
            </button>
            {/* 列表 / 树状。**一颗**,图标画的是**当前**视图(现在是列表就画列表;2026-10-29 统一成画当前状态)。
                ⚠️ 刻意不做成两颗并排(那样"当前是哪个"能直接看见):这一行右边每多一颗 22px 的
                   按钮,分支名就少 22 + 4px —— 实测(比稿页的 3.3
                   自己量的)一颗时分支名剩 100px、两颗时只剩 80px,`m1-agent-chat-ux` 当场少三个
                   字符。这一行 2026-08-05 才因为"分支名被压成 m…"改过一次(见下面那段注释)。 */}
            <button
              type="button"
              className={`editor__treemode-btn gitpanel__viewmode${fileView === 'tree' ? ' is-active' : ''}`}
              title={
                fileView === 'tree'
                  ? '切回列表视图:一行一个文件,右边带那一截路径'
                  : '切到树状视图:按目录分组、可折叠,目录行上能整个目录暂存/撤销'
              }
              aria-label={fileView === 'tree' ? '切回列表视图' : '切到树状视图'}
              onClick={switchView}
            >
              {fileView === 'tree' ? <IconTreeGlyph size={14} /> : <IconListGlyph size={14} />}
            </button>
            {onOpenMagit && (
              <button
                type="button"
                className="editor__treemode-btn gitpanel__magit"
                title="打开 magit(键盘优先的那一套;q 关掉)"
                aria-label="打开 magit"
                // ⚠️ 包一层,**不能**直接把 onOpenMagit 当 handler:它现在收一个可选的菜单 id,
                //    直接接上去的话 React 会把 MouseEvent 塞进那个位置,于是每次点 ⌨ 都开一张
                //    莫名其妙的菜单。(tsc 挡得住这一条 —— 改回去会当场报 TS2322。)
                onClick={() => onOpenMagit()}
              >
                <IconKeyboardGlyph size={14} />
              </button>
            )}
            <button
              type="button"
              className={`editor__treemode-btn gitpanel__more${moreMenu ? ' is-open' : ''}`}
              title="更多操作 —— 撤销上一条提交、并进上一条、快照,以及交给 magit 的那几条"
              aria-label="更多 git 操作"
              aria-expanded={moreMenu}
              onClick={() => {
                setBranchMenu(false)
                setMoreMenu((v) => !v)
              }}
            >
              <IconDotsGlyph size={14} />
            </button>
            {/* ⚠️ 这一行原来最右边还有一颗 ↻(2026-08-18 去掉)。它**不是坏的** —— `bump()`
                会把 status / branches / repoState / stash / log 全重取一遍。去掉是因为
                它承诺的那件事早就自动发生了:这块面板跟着编辑器的 fs-watch tick
                (`refreshKey`,`git:changed` 每 300ms 一发)重读,点它没有任何可见变化、
                也没有转圈反馈,于是长得和一颗死按钮一模一样(用户 2026-08-18 报的正是
                "点击没有反应")。手动重读的入口仍在:段标题右键单子里的「刷新」
                (`refresh-w` / `refresh-s`,走的是同一个 `bump`)—— 从**外面**改了 `.git`
                (reset / stash / rebase,fs-watch 未必看得到)时要的就是它。 */}
          </div>
          {/* 联网那三条自成一行。**不能塞进分支行** —— 那一行本来就窄(左列 ~230px),挤进三颗
              按钮 + ↑↓ 计数之后分支名被压成「m…」,而分支名是那一行最重要的信息(2026-08-05 截图
              实测)。单独一行还顺带解决了另一半:有地方写文字了 —— 三个箭头图标在 14px 上几乎
              认不出差别,而这三个动作的后果差得很远(取回不动工作区 / 拉取会改你的文件 / 推送
              别人马上看得到)。 */}
          <div className="gitpanel__syncrow">
            {/* 领先 / 落后。⚠️ 读的是**上次 fetch 留下的** remote-tracking ref、**不联网** ——
                所以「↓0」不等于"我是最新的",只等于"上次取回来时没落后"。tooltip 里说了这句。
                ⚠️ 箭头也换成了 SVG,而且和取回/推送那两枚**刻意不同形**:这两枚是光杆箭头(状态),
                   那两枚是"箭头 + 一条线"(动作)。同一行里既有"欠了几个"又有"点它会联网",形状
                   得分得开 —— 否则 ↑ 看着就像一颗能按的推送键。 */}
            {branches?.hasUpstream && (branches.ahead > 0 || branches.behind > 0) && (
              <>
                <span
                  className="gitpanel__sync"
                  title={`相对上游:领先 ${branches.ahead} 个、落后 ${branches.behind} 个。这是上次「取回」时的样子 —— 不联网算不出更新的,先点一次取回。`}
                >
                  {branches.ahead > 0 && (
                    <span className="gitpanel__sync-n is-ahead">
                      <IconArrowUpGlyph size={11} />
                      {branches.ahead}
                    </span>
                  )}
                  {branches.behind > 0 && (
                    <span className="gitpanel__sync-n">
                      <IconArrowDownGlyph size={11} />
                      {branches.behind}
                    </span>
                  )}
                </span>
                {/* 状态和动作之间劈一刀。原来「↓395」和「取回」只隔 8px,而三颗按钮彼此也是 8px
                    —— 于是一行五段等距,"我欠了多少"和"我能做什么"糊成一片。 */}
                <span className="gitpanel__syncsep" aria-hidden="true" />
              </>
            )}
            {/* 三颗联网动作合成一组(共一圈描边、中缝一条线)。之前它们是三块无边无底的灰字,
                和旁边的计数长得一样 —— 而其中一颗是推送。 */}
            <div className="gitpanel__syncgroup" role="group" aria-label="与远端同步">
              <button
                type="button"
                className="gitpanel__syncbtn"
                title="取回远端(fetch --prune)—— 只更新远端分支的记录,不动你的工作区"
                aria-label="取回远端"
                disabled={opBusy}
                onClick={() => void runNet(() => git.fetch(), '取回')}
              >
                <IconFetchGlyph size={14} />
                取回
              </button>
              <button
                type="button"
                className="gitpanel__syncbtn"
                title="拉取(只允许快进)—— 两边各有新提交时会拒绝,那时去终端按你的习惯 merge / rebase"
                aria-label="拉取"
                disabled={opBusy}
                onClick={() => void runNet(() => git.pull(), '拉取')}
              >
                <IconPullGlyph size={14} />
                拉取
              </button>
              {/* 推送是**难撤销**的(别人马上就能拉到),所以两步确认 —— 而确认那一下要说出推到哪儿、
                  几个提交(见 pushLabel)。它也是这一组里唯一常驻着色的一颗:一行三颗同色的话,
                  最难撤销的那个和最无害的「取回」在眼睛里是平级的。 */}
              {/* ⚠️ 确认态是「图标 + 确认」而**不是**「确认推送」:换文案不许换尺寸 —— 一颗你正
                  盯着、手指还悬在上面等第二下的按钮,自己长胖两个字就等于目标移位。两个字对两个
                  字、图标照旧,这一态一个像素都不多占(于是也不必再去挤另外两颗的图标)。
                  丢掉的「推送」二字由**留在原地的推送图标**和 title 里的 pushLabel() 接着说。 */}
              <button
                type="button"
                className={`gitpanel__syncbtn gitpanel__syncbtn--push${confirmKey === 'push' ? ' is-confirm' : ''}`}
                title={pushLabel()}
                aria-label="推送"
                disabled={opBusy}
                onClick={() => {
                  if (confirmKey === 'push')
                    void runNet(() => git.push({ setUpstream: !branches?.hasUpstream }), '推送', { slow: pushSlowNote })
                  else setConfirmKey('push')
                }}
              >
                <IconPushGlyph size={14} />
                {confirmKey === 'push' ? '确认' : '推送'}
              </button>
            </div>
          </div>
          {branchMenu && (
            // ⌥M g b 把焦点送到第一个切得过去的分支上,方向键接着在分支之间走(本地和远程
            // 排在同一串里 —— 它们在屏幕上就是连着的一列,分成两组会让 ↓ 在中间莫名卡住)。
            // 当前分支那颗是 disabled 的,选择器把它排除:焦点停在一个按不动的行上等于卡住。
            //
            // ⚠️ trapTab:false —— 这个菜单长在左侧面板里,不是浮在最上面的下拉。Tab 走出去
            // 是页面后面的元素而不是窗口外,不需要锁;真锁上反而会把每行的删除按钮和
            // 「+ 新建分支…」关在圈外(它们没写进 groups),那两颗就再也 Tab 不到了。
            <div
              className="gitbranches"
              onKeyDown={(e) =>
                menuNavKeyDown(e, [{ sel: '.gitbranches__name:not(:disabled)', axis: 'col' }], { trapTab: false })
              }
            >
              {(branches?.branches ?? []).map((b) => {
                const isCur = b === branches?.current
                return (
                  <div
                    key={b}
                    className={`gitbranches__row${isCur ? ' is-current' : ''}`}
                    onContextMenu={(e) => openMenu(e, { kind: 'branch', name: b, remote: false })}
                  >
                    <button
                      type="button"
                      className="gitbranches__name"
                      disabled={isCur || opBusy}
                      title={isCur ? `当前分支:${b}` : `切换到 ${b}`}
                      onClick={() => void doCheckout(b)}
                    >
                      <span className="gitbranches__cur" aria-hidden="true">{isCur ? '✓' : ''}</span>
                      <span className="gitbranches__label">{b}</span>
                    </button>
                    {!isCur && (
                      <button
                        type="button"
                        className={`gitbranches__del${confirmKey === `delbr:${b}` ? ' is-confirm' : ''}`}
                        title="删除这个分支(已合并的才能删)"
                        aria-label={confirmKey === `delbr:${b}` ? '确认删除' : `删除分支 ${b}`}
                        onClick={() => {
                          if (confirmKey === `delbr:${b}`) void runOp(() => git.deleteBranch(b))
                          else setConfirmKey(`delbr:${b}`)
                        }}
                      >
                        {confirmKey === `delbr:${b}` ? '确认删除' : '×'}
                      </button>
                    )}
                  </div>
                )
              })}
              {branches && branches.branches.length === 0 && (
                <div className="gitpanel__empty empty-state">还没有分支(先做一次提交)。</div>
              )}
              {newBranch === null ? (
                <button className="gitbranches__new" type="button" onClick={() => setNewBranch('')}>
                  + 新建分支…
                </button>
              ) : (
                <form
                  className="gitbranches__form"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void runOp(
                      () => git.createBranch(newBranch),
                      () => {
                        setNewBranch(null)
                        setBranchMenu(false)
                      }
                    )
                  }}
                >
                  <input
                    className="gitbranches__input"
                    autoFocus
                    value={newBranch}
                    placeholder="新分支名"
                    onChange={(e) => setNewBranch(e.target.value)}
                  />
                  <button className="pane__header-btn" type="submit" disabled={!newBranch.trim() || opBusy}>
                    创建
                  </button>
                </form>
              )}
              {/* Remote-tracking branches: what the last fetch left in refs/remotes.
                  Selena never fetches (不做清单), so this is a snapshot, not live state.
                  Clicking one lands on a LOCAL branch of the same name (existing, or a
                  new tracking branch) — never a detached HEAD. */}
              {(branches?.remotes.length ?? 0) > 0 && (
                <>
                  <div className="gitbranches__sect" title="上次从远程同步下来的记录(Selena 不会自己联网拉取)">
                    远程分支
                  </div>
                  {(branches?.remotes ?? []).map((r) => {
                    const local = r.slice(r.indexOf('/') + 1)
                    const hasLocal = branches?.branches.includes(local) ?? false
                    const isCur = hasLocal && local === branches?.current
                    return (
                      <div
                        key={`r:${r}`}
                        className={`gitbranches__row${isCur ? ' is-current' : ''}`}
                        onContextMenu={(e) => openMenu(e, { kind: 'branch', name: r, remote: true })}
                      >
                        <button
                          type="button"
                          className="gitbranches__name"
                          disabled={isCur || opBusy}
                          title={
                            isCur
                              ? `已经在 ${local} 上`
                              : hasLocal
                                ? `切换到本地的 ${local}`
                                : `以 ${r} 为起点新建本地分支 ${local} 并切换过去`
                          }
                          onClick={() => void doCheckout(r, true)}
                        >
                          <span className="gitbranches__cur" aria-hidden="true">{isCur ? '✓' : ''}</span>
                          <span className="gitbranches__label">{r}</span>
                        </button>
                      </div>
                    )
                  })}
                </>
              )}
            </div>
          )}
          {/* ── 「⋯」更多操作 ──────────────────────────────────────────────────
              和分支菜单**同一张壳**:挂在 `.gitpanel__branchwrap`(position: relative)下面,
              贴着面板宽度往下展开。⚠️ 锚必须是面板里的这一层 —— 换成 fixed 或者指望更外面
              那层当包含块,开壁纸时 `.pane--preview` 的 backdrop-filter 会把包含块抢走
              (magit 弹窗刚被这一条坑过,见 ui-shared 的 PanesPortal)。 */}
          {moreMenu && (
            <div
              className="gitmore"
              role="menu"
              aria-label="更多 git 操作"
              onKeyDown={(e) => menuNavKeyDown(e, [{ sel: '.gitmore__item:not(:disabled)', axis: 'col' }], { trapTab: false })}
            >
              {moreActs.map((a) => {
                const armed = confirmKey === `more:${a.id}`
                return (
                  <button
                    key={a.id}
                    type="button"
                    role="menuitem"
                    // 给探针认人用 —— 标签是会改的中文长句,按文字找条目等于把测试钉在文案上。
                    data-act={a.id}
                    className={`gitmore__item${a.danger ? ' gitmore__item--danger' : ''}${armed ? ' is-confirm' : ''}`}
                    disabled={a.disabled || opBusy}
                    title={a.hint}
                    onClick={() => {
                      // 会丢东西的那几条要按两下 —— 第一下只把这颗按钮武装起来(3 秒没动自己
                      // 回弹,见 useGitOps)。不危险的直接跑。
                      if (a.danger && !armed) {
                        setConfirmKey(`more:${a.id}`)
                        return
                      }
                      setMoreMenu(false)
                      a.run()
                    }}
                  >
                    {armed ? `确认:${a.danger}` : a.label}
                  </button>
                )
              })}
              {onOpenMagit && (
                <>
                  <div className="gitmore__sect" title="这几条参数多,交给 magit 的菜单去问——这边不另做一套">
                    交给 magit
                  </div>
                  {handoffs.map((h) => (
                    <button
                      key={h.id}
                      type="button"
                      role="menuitem"
                      data-act={`magit:${h.id}`}
                      className="gitmore__item gitmore__item--handoff"
                      title={h.hint}
                      onClick={() => {
                        setMoreMenu(false)
                        onOpenMagit(h.id)
                      }}
                    >
                      {h.label}
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
        {/* ── 停在半路时的横幅 ────────────────────────────────────────────────
            rebase / merge / cherry-pick / revert / am / bisect 中途停下来时,这块面板从前
            **一个字都不说** —— 屏幕上只有一堆冲突文件,而"我现在在一次 rebase 里、解完要按
            继续"这件事只有 magit 那边看得到。于是用鼠标停在这块面板上的人卡在这儿只能去终端。

            ⚠️ 四颗按钮**画不画由 `sequencerActions` 决定**,不是自己按 kind 猜:同一种中间态
            里也不是每条都能做(见 GitSequencerActions)。猜错的表现是按钮亮着、按下去撞一句
            git 的拒绝 —— 而拒绝来得比灰掉晚得多。
            ⚠️ 说的话与 magit 那一段**同一份**(sequencerLabel / SEQ_ACT_LABEL /
            gitWarn.sequencerAbort,都在 ./git-shared)。 */}
        {repo && repo.sequencer.kind !== 'none' && (
          <div className="gitseq" role="status">
            <div className="gitseq__what">
              <span className="gitseq__title">{sequencerLabel(repo.sequencer)}</span>
              {(repo.sequencer.kind === 'rebase' || repo.sequencer.kind === 'am') && (
                <span className="gitseq__step">
                  {repo.sequencer.step}/{repo.sequencer.total}
                </span>
              )}
            </div>
            <div className="gitseq__acts">
              {repo.sequencerActions.canContinue && (
                <button
                  type="button"
                  className="gitseq__act gitseq__act--go"
                  disabled={opBusy}
                  title="冲突都解完、该暂存的都暂存了之后,接着往下做"
                  onClick={() => void runOp(() => git.sequencer('continue'))}
                >
                  {SEQ_ACT_LABEL.continue}
                </button>
              )}
              {repo.sequencerActions.canSkip && (
                <button
                  type="button"
                  className="gitseq__act"
                  disabled={opBusy}
                  title="不要这一条了,直接做下一条"
                  onClick={() => void runOp(() => git.sequencer('skip'))}
                >
                  {SEQ_ACT_LABEL.skip}
                </button>
              )}
              {repo.sequencerActions.canAbort && (
                // 两步确认:它把这次已经解掉的冲突全部作废,而那些可能是半小时的活儿。
                <button
                  type="button"
                  className={`gitseq__act gitseq__act--danger${confirmKey === 'seq-abort' ? ' is-confirm' : ''}`}
                  disabled={opBusy}
                  title={gitWarn.sequencerAbort}
                  onClick={() => {
                    if (confirmKey === 'seq-abort') void runOp(() => git.sequencer('abort'))
                    else setConfirmKey('seq-abort')
                  }}
                >
                  {confirmKey === 'seq-abort' ? '确认放弃' : SEQ_ACT_LABEL.abort}
                </button>
              )}
              {repo.sequencerActions.canQuit && (
                <button
                  type="button"
                  className="gitseq__act"
                  disabled={opBusy}
                  title="只丢掉中间态,已经做完的那几条留着"
                  onClick={() => void runOp(() => git.sequencer('quit'))}
                >
                  {SEQ_ACT_LABEL.quit}
                </button>
              )}
            </div>
          </div>
        )}
        <div className="gitcommit">
          <textarea
            className="gitcommit__msg"
            ref={msgRef}
            rows={2}
            placeholder="提交说明,如「完成首页排版」"
            value={msg}
            disabled={opBusy}
            onChange={(e) => setMsg(e.target.value)}
            onKeyDown={(e) => {
              // ⌘Enter 和那颗按钮**同一个执行体**(doCommit)—— 分开写的话两条路迟早不一样。
              if (!(e.metaKey || e.ctrlKey) || e.key !== 'Enter') return
              e.preventDefault()
              if (!msg.trim()) message('先写提交说明')
              else if (status.files.length === 0) message('没有改动可以提交')
              else doCommit()
            }}
          />
          {/* 分裂按钮(VSCode SCM 的那颗):左边是"就提交",右边 ▾ 是"提交完还要做什么"。
              ⚠️ 「提交并推送」不做成默认的那一下 —— 推送是别人马上看得到的、难撤销的一步,
              它该是一次显式的选择,而不是提交顺手带出去的副作用。 */}
          <div className="gitcommit__row">
            <button
              className="gitcommit__btn"
              type="button"
              disabled={opBusy || !msg.trim() || status.files.length === 0}
              title={
                staged.length > 0 ? '提交已暂存的改动(git commit)' : '暂存全部改动并提交(git add -A + git commit)'
              }
              onClick={() => doCommit()}
            >
              {opBusy
                ? '处理中…'
                : staged.length > 0
                  ? `✓ 提交已暂存(${staged.length})`
                  : `✓ 提交全部改动${unstaged.length > 0 ? `(${unstaged.length})` : ''}`}
            </button>
            <button
              className="gitcommit__more"
              type="button"
              aria-label="更多提交方式"
              aria-expanded={menu?.target.kind === 'commitOpts'}
              title="提交并推送 / 提交并同步 / 跳过钩子 / 修补上一条"
              onClick={(e) => openMenuAt(e.currentTarget, { kind: 'commitOpts' })}
            >
              ▾
            </button>
          </div>
        </div>
        {/* 联网成功的回执。**必须有** —— fetch 成功时工作区一个字都不变,不说话和"点了没反应"
            长得一模一样(而那正是用户报过的那种坏)。 */}
        {opNote && !opError && <div className="gitpanel__note">{opNote}</div>}
        {opError && (
          <div className="gitpanel__error">
            <span>{opError}</span>
            {/* 「强制推送」**只在被远端拒绝之后**出现,平时不摆在那儿 —— 那一下是覆盖历史,
                不该是随手可点的。默认档是 `--force-with-lease`:远端有你没见过的提交时它会拒绝,
                这是"我只想覆盖我自己那次"的正确工具。裸 --force 要再点一次,并写明会覆盖别人的。 */}
            {forceOffer && (
              <>
                <button
                  type="button"
                  className="gitpanel__erract"
                  title="强制推送(--force-with-lease):如果远端又有了你没见过的提交,它会拒绝而不是覆盖"
                  disabled={opBusy}
                  onClick={() => void runNet(() => git.push({ force: 'lease' }), '强制推送', { slow: pushSlowNote })}
                >
                  强制推送(安全档)
                </button>
                <button
                  type="button"
                  className={`gitpanel__erract${confirmKey === 'force-hard' ? ' is-confirm' : ''}`}
                  title={`裸 --force:${gitWarn.forcePushHard}。真的确定再点第二下。`}
                  disabled={opBusy}
                  onClick={() => {
                    if (confirmKey === 'force-hard') void runNet(() => git.push({ force: 'hard' }), '强制推送', { slow: pushSlowNote })
                    else setConfirmKey('force-hard')
                  }}
                >
                  {confirmKey === 'force-hard' ? '确认:会覆盖别人的提交' : '硬覆盖…'}
                </button>
              </>
            )}
            {/* upstream 指歪了(常见于 `checkout -b feat/x origin/master`):改跟踪 + 重拉合成一下。
                改跟踪是本地一步、随时能改回去,所以不要两步确认;重拉还是 --ff-only,
                分叉的话照旧会被拒并说清楚,不会替人 merge。 */}
            {retrackOffer && (
              <button
                type="button"
                className="gitpanel__erract"
                title={`git branch --set-upstream-to=${retrackOffer.to} ${retrackOffer.branch},然后再拉取一次`}
                disabled={opBusy}
                onClick={() => {
                  const t = retrackOffer
                  void runOp(() => git.setUpstream(t.branch, t.to)).then((r) => {
                    if (r?.ok) void runNet(() => git.pull(), `改为跟踪 ${t.to} 后拉取`)
                  })
                }}
              >
                改为跟踪 {retrackOffer.to} 并拉取
              </button>
            )}
            {conflictBranch && (
              <button
                type="button"
                className="gitpanel__erract"
                onClick={() => {
                  const b = conflictBranch
                  setConflictBranch(null)
                  void runOp(
                    async () => {
                      const s = await git.stashPush()
                      if (!s.ok) return s
                      return b.remote ? git.checkoutRemote(b.name) : git.checkout(b.name)
                    },
                    () => setBranchMenu(false)
                  )
                }}
              >
                先放一边,再切到 {conflictBranch.name}
              </button>
            )}
          </div>
        )}
        {/* 前缀键 ⌥M j g 的落点。锚在**滚动容器**上而不是某一个 ul —— 改动分「已暂存 /
            未暂存」两组,键盘要能一路走下去,这儿是它们唯一的共同父元素。
            tabIndex={-1}:可编程聚焦,但不进 Tab 序列(它是个容器,不是控件)。

            ↑↓ 与 ⌃N/⌃P 走的是**两组拼起来的那张可见行表**(navRows),顺序和屏幕上一致 ——
            用户看到的是一列行,不该在跨组的时候卡住,树状视图下折起来的目录里那些行也不该
            走进去。选中文件即显示 diff(这个面板的 sel 就是这个语义),所以不需要再按一次 Enter;
            走到目录行上只挪 dirCursor(目录没有 diff 可显示)。

            ←→ / ⌃B⌃F 只在树状视图下有意义 —— 见下面那段。 */}
        <div
          className="gitpanel__scroll"
          ref={scrollBoxRef}
          onScroll={onGitScroll}
          data-focus-region="git"
          tabIndex={-1}
          onKeyDown={(e) => {
            // `q` `?`,还有 ⌃U 和它后面的数字。排在空列表那道闸前面:一处改动都没有也得离得开。
            keymap.onKeyDown(e)
            if (e.defaultPrevented || navRows.length === 0) return
            // ⚠️ 同步就把容器抓在手里:React 在事件处理结束后会把 currentTarget 置空,
            // 到了下面那个 rAF 回调里读它是 null —— 表现是"选中变了但列表不滚",没有报错。
            const box = e.currentTarget
            // 选中的行可能在视野外(尤其跨组那一下)。焦点在容器上,浏览器不会替我们滚。
            //
            // ⚠️ 虚拟滚动开着时目标行可能根本没挂载,`querySelector` 会静默查不到(这正是
            // magit 那边从"查 DOM 再 scrollIntoView"改成纯算术 `scrollToIndex` 要避免的问题,
            // 见 virtual-rows.ts 的头注释)。所以这段先看这一组的行数有没有过阈值:过了就用
            // `gitScrollToIndex` 直接算新 scrollTop 写回去(不用等 rAF,反正不查 DOM);
            // 没过阈值(绝大多数情况)原样走 `querySelector` + `scrollIntoView`,和改造前一样。
            const reveal = (): void => {
              const cur = cursorAt()
              const hit = navRows[cur]
              if (hit) {
                const rows = secRows[hit.group]
                if (rows.length >= GIT_VIRTUALIZE_MIN) {
                  const ul = hit.group === 'staged' ? stagedUlRef.current : unstagedUlRef.current
                  if (ul) {
                    // local = box.scrollTop − ul 在滚动内容里的固定偏移;新 scrollTop 就是
                    // 把这个固定偏移加回去:(box.scrollTop − local) + next。
                    const local = box.getBoundingClientRect().top - ul.getBoundingClientRect().top
                    const next = gitScrollToIndex(rows.length, rowH, local, viewportH, hit.at)
                    if (next !== null) box.scrollTop = box.scrollTop - local + next
                    return
                  }
                }
              }
              requestAnimationFrame(() => {
                box.querySelector('.gitfile.is-selected, .gitdir.is-cursor')?.scrollIntoView({ block: 'nearest' })
              })
            }
            // ⌃V / ⌃⇧V —— 翻一屏,**连带把光标挪过去**(2026-09-20)。
            //
            // 在这之前这一记键根本不属于这块面板:下面几支都不认它,于是它冒到 window 上
            // `emacs-scroll.ts` 那道监听里,`pick()` 的兜底把它判给背后那条对话。
            //
            // ⚠️ 这里的"行位置"是**算**出来的(`i * rowH`),不是量出来的 —— 这块列表过了
            //    `GIT_VIRTUALIZE_MIN` 就窗口化,屏幕外的行根本没挂载,`getBoundingClientRect`
            //    量不到(同 virtual-rows.ts 头注那条纪律)。行等高,算出来的和量出来的一样准;
            //    两段之间那个分组抬头会让它差半行,而 `reveal()` 紧接着会把落点滚进视野,
            //    所以差的那半行看不出来。
            const pageDir = pageScreenDir(e.nativeEvent)
            if (pageDir) {
              e.preventDefault()
              e.stopPropagation()
              const cur = cursorAt()
              const n = takeOptionalArg() // ⌃U N ⌃V 是 N 行,不是 N 屏
              const tops = navRows.map((_, i) => i * rowH)
              moveCursor(
                n === null
                  ? pageRowIndex(tops, cur >= 0 ? cur : 0, pageDir, pageSpan(box))
                  : moveRowCursor(cur, -1, pageDir === 1 ? 'next' : 'prev', navRows.length, n)
              )
              reveal()
              return
            }

            // `M-<` / `M->` —— 跳到列表的第一行 / 最后一行。
            //
            // ⚠️ magit 那边由它自己的键位表接同一记,所以两档界面里都得在 —— 只接一边的话
            //    表现是"切成经典视图之后这个键没了",而那是最难被当成 bug 报的一类。
            // ⚠️ 问的是层系统而不是判具体哪记键:`emacsCommandFor` 内部按 `layersOf` 过滤,
            //    于是光标族里只有 POINT_EDGE_OK 那几条在 git 层返回得出来(细账在
            //    shared/store.ts 的 POINT_EDGE_OK)。用户改绑之后这儿跟着变。
            const emacs = emacsCommandFor(e.nativeEvent, 'git')
            if (emacs === 'beginning-of-buffer' || emacs === 'end-of-buffer') {
              e.preventDefault()
              moveCursor(emacs === 'beginning-of-buffer' ? 0 : navRows.length - 1)
              reveal()
              return
            }
            const nav = listNavKey(e.nativeEvent)
            if (nav) {
              e.preventDefault()
              // 还没落在任何一行时(cursorAt 给 -1):↓ 从第一条起,↑ 从最后一条起。
              moveCursor(moveRowCursor(cursorAt(), -1, nav, navRows.length, takeArg()))
              reveal()
              return
            }
            // ── ←→:文件树那套折叠手势 ────────────────────────────────────────
            // 目录行:→ 展开(已展开则进第一个子行)、← 折起(已折起则跳到父目录)。
            // 文件行:← 跳到**父目录行**并把它折起来 —— 这是"我看完这个目录了"最顺的一下;
            //         → 在文件行上没有下一层可去,不拦(留给别处)。
            const row = rowNavKey(e.nativeEvent)
            if (row === null || fileView !== 'tree') return
            const cur = cursorAt()
            if (cur < 0) return
            const hit = navRows[cur]
            const isCollapsed = (path: string): boolean => collapsed[hit.group].includes(path)
            if (hit.row.node.kind === 'dir') {
              const { path } = hit.row.node
              e.preventDefault()
              if (row === 'next') {
                if (isCollapsed(path)) toggleDir(hit.group, path)
                else moveCursor(cur + 1) // 展开着 → 进第一个子行(navRows 里紧跟着的就是它)
              } else if (isCollapsed(path)) {
                const up = parentOf(secRows[hit.group], hit.at)
                if (up !== null) setDirCursor({ group: hit.group, path: up })
              } else {
                toggleDir(hit.group, path)
              }
              reveal()
              return
            }
            if (row !== 'prev') return
            const up = parentOf(secRows[hit.group], hit.at)
            if (up === null) return
            e.preventDefault()
            setDirCursor({ group: hit.group, path: up })
            if (!isCollapsed(up)) toggleDir(hit.group, up)
            reveal()
          }}
        >
          {/* 行高探针(见上面 rowH 那个 effect)——只有真的会启用虚拟滚动的量级才挂它,
              常规改动数(绝大多数情况)一个额外 DOM 节点都不多。位置定死不占任何布局空间,
              量的是「一行的高度」这个恒定值,不代表哪一条真实改动。 */}
          {(staged.length >= GIT_VIRTUALIZE_MIN || unstaged.length >= GIT_VIRTUALIZE_MIN) && (
            <div
              ref={probeRef}
              aria-hidden="true"
              style={{ position: 'absolute', top: 0, left: 0, visibility: 'hidden', pointerEvents: 'none' }}
            >
              <div className="gitfile">
                <span className="gitfile__badge gitfile__badge--M">M</span>
                <span className="gitfile__name">x</span>
              </div>
            </div>
          )}
          {staged.length > 0 && (
            <>
              <div
                className="gitpanel__section gitpanel__section--sticky"
                title="右键:全部移出暂存区"
                onContextMenu={(e) => openMenu(e, { kind: 'section', group: 'staged' })}
              >
                <span>已暂存 · {staged.length}</span>
                <button
                  type="button"
                  className="gitpanel__secact"
                  disabled={opBusy}
                  title="全部移出暂存区(不改动文件内容)"
                  onClick={() => void runOp(() => git.unstageAll())}
                >
                  全部取消
                </button>
              </div>
              <ul ref={stagedUlRef} className={filesUlClass} role={filesUlRole} aria-label="已暂存">
                {sectionRows('staged')}
              </ul>
            </>
          )}
          <div
            className="gitpanel__section gitpanel__section--sticky"
            title="右键:全部暂存 / 全部撤销 / 放一边 / 快照"
            onContextMenu={(e) => openMenu(e, { kind: 'section', group: 'unstaged' })}
          >
            <span>改动 · {unstaged.length}</span>
            {unstaged.length > 0 && (
              <button
                type="button"
                className="gitpanel__secact"
                disabled={opBusy}
                title="全部加入暂存区(git add -A)"
                onClick={() => void runOp(() => git.stageAll())}
              >
                全部暂存
              </button>
            )}
            {status.files.length > 0 && (
              <button
                type="button"
                className="gitpanel__secact"
                disabled={opBusy}
                title="把当前全部改动(含未跟踪文件)先收起来,工作区回到干净状态;之后可随时「取回」"
                onClick={() =>
                  void runOp(
                    () => git.stashPush(),
                    () => {
                      if (sel.view === 'working') onSelect({ view: 'none' })
                    }
                  )
                }
              >
                放一边
              </button>
            )}
          </div>
          {status.files.length === 0 ? (
            <div className="gitpanel__empty empty-state">{status.unborn ? '还没有任何提交。' : '工作区干净,没有未提交的改动。'}</div>
          ) : (
            unstaged.length > 0 && (
              <ul ref={unstagedUlRef} className={filesUlClass} role={filesUlRole} aria-label="改动">
                {sectionRows('unstaged')}
              </ul>
            )
          )}
          {/* 读失败要**单独画一条** —— 它和「一条都没有」不是同一件事,而下面那段是空就不画的。 */}
          {stashErr !== '' && (
            <div className="gitpanel__error" role="alert" title={stashErr}>
              读不到「放一边的改动」：{stashErr}
            </div>
          )}
          {stashes.length > 0 && (
            <>
              <div className="gitpanel__section gitpanel__section--sticky">
                <span>放一边的改动 · {stashes.length}</span>
              </div>
              <ul className="gitpanel__files">
                {stashes.map((s) => (
                  <li key={s.hash || s.index}>
                    <div
                      className="gitstash"
                      title={`${s.message}\n${new Date(s.date * 1000).toLocaleString()}\n(右键:只应用不删 / 以它建分支 / 导出补丁)`}
                      onContextMenu={(e) => openMenu(e, { kind: 'stash', entry: s })}
                    >
                      <span className="gitstash__msg">{s.message}</span>
                      <button
                        type="button"
                        className="gitpanel__secact"
                        disabled={opBusy}
                        title="把这份改动取回工作区(有冲突时会提示)"
                        onClick={() => void runOp(() => git.stashPop(s.index))}
                      >
                        取回
                      </button>
                      {/* 「丢掉」不给一步到位:它没有回收站,而这一列里每条长得都差不多(全是
                          「WIP on <分支>: …」),点错行的代价是别人的半天。两步 + 3s 回弹,
                          和文件行的 ↺ 撤销、分支的 × 删除同一套手感。 */}
                      <button
                        type="button"
                        className={`gitpanel__secact gitpanel__drop${confirmKey === `drop:${s.hash}` ? ' is-confirm' : ''}`}
                        disabled={opBusy}
                        title="彻底丢掉这份改动(不会碰工作区)。丢之前会先核对是不是你看到的这条。"
                        onClick={() => {
                          if (confirmKey !== `drop:${s.hash}`) {
                            setConfirmKey(`drop:${s.hash}`)
                            return
                          }
                          void runOp(
                            () => git.stashDrop(s.index, s.hash),
                            // 丢掉之后**必须**把 sha 说出来:git 只是解了引用,提交本身还在,
                            // 下次 gc 之前 `git stash apply <sha>` 就能整份捞回来 —— 不说的话
                            // 用户只会以为它没了(本仓真发生过一次,靠这条路复原的)。
                            // ⚠️ 这句话与 magit 那边**同一份**(见 ./git-shared 的 gitUndo)——
                            // 两边各写的话措辞会漂成"看起来是两种不同的保证"。
                            () => setOpNote(`丢掉了「${s.message}」。${gitUndo.stash(s.hash.slice(0, 10))}`)
                          )
                        }}
                      >
                        {confirmKey === `drop:${s.hash}` ? '确认丢掉' : '丢掉'}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
          {/* ── 标签 ────────────────────────────────────────────────────────
              新建就是「在 HEAD 上打一个」——**不给 `-f`**:强制打标签会把一个已经推出去的
              名字指到别处,而别人手上那份还指着旧的,对不上时没有任何提示。要覆盖去 magit
              的 `t` 菜单(那里 `-f` 是个看得见的开关)。 */}
          <RefSection
            title="标签"
            count={sects.tags ? (tags?.tags.length ?? null) : null}
            open={sects.tags}
            onToggle={() => toggleSect('tags')}
            error={tags && !tags.ok ? tags.error : ''}
            loading={sects.tags && tags === null}
            addLabel={`在当前 HEAD(${status.branch})上打一个标签`}
            onAdd={() => setNewTag('')}
          >
            <ul className="gitpanel__files">
              {(tags?.tags ?? []).map((t) => (
                <li key={`tag:${t}`}>
                  <div
                    className="gitref-row"
                    title={`${t}\n(右键:切过去看看 / 复制 / 删除)`}
                    onContextMenu={(e) => openMenu(e, { kind: 'tag', name: t })}
                  >
                    <span className="gitref gitref--tag">{t}</span>
                    <button
                      type="button"
                      className={`gitpanel__secact${confirmKey === `deltag:${t}` ? ' is-confirm' : ''}`}
                      disabled={opBusy}
                      title={gitWarn.deleteTag(t)}
                      aria-label={confirmKey === `deltag:${t}` ? '确认删除' : `删掉标签 ${t}`}
                      onClick={() => {
                        if (confirmKey === `deltag:${t}`) void runOp(() => git.tagDelete(t))
                        else setConfirmKey(`deltag:${t}`)
                      }}
                    >
                      {confirmKey === `deltag:${t}` ? '确认删除' : '×'}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            {tags?.ok && tags.tags.length === 0 && <div className="gitpanel__empty empty-state">还没有标签。</div>}
            {newTag !== null && (
              <form
                className="gitbranches__form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void runOp(
                    () => git.tagCreate(newTag),
                    () => setNewTag(null)
                  )
                }}
              >
                <input
                  className="gitbranches__input"
                  autoFocus
                  value={newTag}
                  placeholder="标签名,如 v1.2.0"
                  onChange={(e) => setNewTag(e.target.value)}
                />
                <button className="pane__header-btn" type="submit" disabled={!newTag.trim() || opBusy}>
                  打上
                </button>
              </form>
            )}
          </RefSection>
          {/* ── 远端 ────────────────────────────────────────────────────────
              「清理」是 `remote prune`:**要联网**,所以走 runNet(它会说"正在…"并在成功时
              给一句回执 —— 不说话的话工作区一个字不变,和"点了没反应"一模一样)。 */}
          <RefSection
            title="远端"
            count={sects.remotes ? (remotes?.remotes.length ?? null) : null}
            open={sects.remotes}
            onToggle={() => toggleSect('remotes')}
            error={remotes && !remotes.ok ? remotes.error : ''}
            loading={sects.remotes && remotes === null}
            addLabel="添加一个远端"
            onAdd={() => setNewRemote({ name: '', url: '' })}
          >
            <ul className="gitpanel__files">
              {(remotes?.remotes ?? []).map((r) => (
                <li key={`rmt:${r.name}`}>
                  <div
                    className="gitref-row"
                    title={`${r.name}\n${r.url}\n(右键:复制地址 / 重命名 / 取回 / 删除)`}
                    onContextMenu={(e) => openMenu(e, { kind: 'remote', name: r.name, url: r.url })}
                  >
                    <span className="gitref gitref--remote">{r.name}</span>
                    <span className="gitfile__dir">{r.url}</span>
                    <button
                      type="button"
                      className="gitpanel__secact"
                      disabled={opBusy}
                      title={`清掉那些远端已经没有的分支记录(git remote prune ${r.name})—— 要联网`}
                      onClick={() => void runNet(() => git.remotePrune(r.name), `清理 ${r.name}`)}
                    >
                      清理
                    </button>
                    <button
                      type="button"
                      className={`gitpanel__secact${confirmKey === `delrmt:${r.name}` ? ' is-confirm' : ''}`}
                      disabled={opBusy}
                      title={gitWarn.removeRemote(r.name)}
                      aria-label={confirmKey === `delrmt:${r.name}` ? '确认删除' : `删掉远端 ${r.name}`}
                      onClick={() => {
                        if (confirmKey === `delrmt:${r.name}`) void runOp(() => git.remoteRemove(r.name))
                        else setConfirmKey(`delrmt:${r.name}`)
                      }}
                    >
                      {confirmKey === `delrmt:${r.name}` ? '确认删除' : '×'}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            {remotes?.ok && remotes.remotes.length === 0 && <div className="gitpanel__empty empty-state">还没有配远端。</div>}
            {newRemote !== null && (
              <form
                className="gitbranches__form gitbranches__form--stack"
                onSubmit={(e) => {
                  e.preventDefault()
                  const n = newRemote
                  // ⚠️ 走 runNet 而不是 runOp:`remoteAdd` 的返回是 GitNetResult(带 `--fetch`
                  //    时它真的会联网)。**只在成功时**收表单 —— 失败多半只是打错一个字母,
                  //    收了的话名字和地址一起没了。
                  void runNet(() => git.remoteAdd(n.name, n.url), `添加远端 ${n.name}`, {
                    after: () => setNewRemote(null)
                  })
                }}
              >
                <input
                  className="gitbranches__input"
                  autoFocus
                  value={newRemote.name}
                  placeholder="名字,如 origin"
                  onChange={(e) => setNewRemote({ ...newRemote, name: e.target.value })}
                />
                <input
                  className="gitbranches__input"
                  value={newRemote.url}
                  placeholder="地址,如 git@github.com:me/repo.git"
                  onChange={(e) => setNewRemote({ ...newRemote, url: e.target.value })}
                />
                <button
                  className="pane__header-btn"
                  type="submit"
                  disabled={!newRemote.name.trim() || !newRemote.url.trim() || opBusy}
                >
                  添加
                </button>
              </form>
            )}
          </RefSection>
          {/* ── 工作树 ──────────────────────────────────────────────────────
              同一个仓库同时开在几个目录上。
              ⚠️ 主工作树(列表第一条)**不给删** —— git 自己也会拒绝,但一颗按下去必然失败的
              按钮比没有更糟。删除**不带 `--force`**(见 worktreeRemove 的注释):里面有没提交
              的东西时 git 会拒绝,而那道拒绝正是要的。 */}
          <RefSection
            title="工作树"
            count={sects.worktrees ? (worktrees?.items.length ?? null) : null}
            open={sects.worktrees}
            onToggle={() => toggleSect('worktrees')}
            error={worktrees && !worktrees.ok ? worktrees.error : ''}
            loading={sects.worktrees && worktrees === null}
            addLabel="把这个仓库再开一份到别的目录(新建分支)"
            onAdd={() => setNewWorktree({ path: '', branch: '' })}
          >
            <ul className="gitpanel__files">
              {(worktrees?.items ?? []).map((w, i) => (
                <li key={`wt:${w.path}`}>
                  <div
                    className="gitref-row"
                    title={`${w.path}\n${w.branch || w.head}\n(右键:复制路径 / 移除)`}
                    onContextMenu={(e) =>
                      openMenu(e, { kind: 'worktree', path: w.path, branch: w.branch, primary: i === 0 })
                    }
                  >
                    <span className="gitfile__name">{baseName(w.path)}</span>
                    <span className="gitref gitref--branch">{w.branch || w.head.slice(0, 7)}</span>
                    {w.locked && (
                      <span className="gitfile__dir" title="被锁住了(git worktree lock)">
                        🔒
                      </span>
                    )}
                    {i > 0 && (
                      <button
                        type="button"
                        className={`gitpanel__secact${confirmKey === `delwt:${w.path}` ? ' is-confirm' : ''}`}
                        disabled={opBusy}
                        title={gitWarn.removeWorktree(w.path)}
                        aria-label={confirmKey === `delwt:${w.path}` ? '确认移除' : `移除工作树 ${w.path}`}
                        onClick={() => {
                          if (confirmKey === `delwt:${w.path}`) void runOp(() => git.worktreeRemove(w.path))
                          else setConfirmKey(`delwt:${w.path}`)
                        }}
                      >
                        {confirmKey === `delwt:${w.path}` ? '确认移除' : '×'}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            {newWorktree !== null && (
              <form
                className="gitbranches__form gitbranches__form--stack"
                onSubmit={(e) => {
                  e.preventDefault()
                  const w = newWorktree
                  void runOp(
                    () => git.worktreeAdd(w.path, { newBranch: w.branch }),
                    () => setNewWorktree(null)
                  )
                }}
              >
                <input
                  className="gitbranches__input"
                  autoFocus
                  value={newWorktree.path}
                  placeholder="目录,如 ../repo-hotfix"
                  onChange={(e) => setNewWorktree({ ...newWorktree, path: e.target.value })}
                />
                <input
                  className="gitbranches__input"
                  value={newWorktree.branch}
                  placeholder="在那儿新建的分支名"
                  onChange={(e) => setNewWorktree({ ...newWorktree, branch: e.target.value })}
                />
                <button
                  className="pane__header-btn"
                  type="submit"
                  disabled={!newWorktree.path.trim() || !newWorktree.branch.trim() || opBusy}
                >
                  开一份
                </button>
              </form>
            )}
          </RefSection>
        </div>
      </div>
      <div
        className="gitpanel__split"
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整提交历史区域大小"
        title="拖动调整大小"
        onPointerDown={onSplitDown}
      />
      <div className="gitpanel__graph" ref={graphRef} style={{ height: graphHRef.current }}>
        <div className="gitpanel__section gitpanel__section--graph">
          <span>提交历史{log ? ` · ${log.commits.length}${log.hasMore ? '+' : ''}` : ''}</span>
          {busy && <span className="gitpanel__busy">…</span>}
          {/* 可访问名取自按钮里那两个可见字「文件」,不另给 aria-label(同 project-toolbar 那枚开关)。 */}
          <button
            type="button"
            role="switch"
            aria-checked={inlineFiles}
            className={`mcprow__sw gitpanel__inlinesw${inlineFiles ? ' is-on' : ''}`}
            title={
              inlineFiles
                ? '关掉:点提交只在右边看详情,不在这一行下面展开改动文件'
                : '打开:点提交时在这一行下面就地展开改动文件'
            }
            onClick={switchInlineFiles}
          >
            <span>文件</span>
            <span className="mcprow__sw-track" aria-hidden="true">
              <span className="mcprow__sw-knob" />
            </span>
          </button>
        </div>
        <div className="gitgraph__list" ref={graphListRef} onScroll={onGraphScroll}>
          {log?.isRepo && rows.length === 0 && !busy && <div className="gitpanel__empty empty-state">还没有任何提交。</div>}
          {rows.map((r, gi) => {
            const isOpen = expanded === r.commit.hash
            const cached = filesCache[r.commit.hash]
            const tr = trunk.get(r.commit.hash)
            return (
              <Fragment key={r.commit.hash}>
                {/* 无障碍(U6):提交历史在 `.gitpanel__scroll`(data-focus-region="git")**外面**,
                    没有任何容器级键盘路由 —— 所以这一行自己补 role=button + tabIndex=0 + ⏎/空格。
                    名字显式给 subject:不给的话会从内容算,把 ref 徽章全念一遍。 */}
                <div
                  role="button"
                  tabIndex={0}
                  aria-expanded={inlineFiles ? isOpen : undefined}
                  aria-label={r.commit.subject}
                  onKeyDown={(e) => {
                    if (!isActivateKey(e)) return
                    e.preventDefault()
                    toggleCommit(r.commit.hash)
                  }}
                  data-gi={gi}
                  className={`gitrow${selHash === r.commit.hash ? ' is-selected' : ''}`}
                  title={`${r.commit.subject}\n${r.commit.hash}\n${r.commit.author} · ${new Date(r.commit.date * 1000).toLocaleString()}${
                    r.commit.changed ? ` · 改动 ${r.commit.changed} 行` : ''
                  }${r.commit.refs.length ? `\n${r.commit.refs.join(', ')}` : ''}\n(${inlineFiles ? '点击展开改动文件' : '点击看详情'} · 右键更多操作)`}
                  onClick={() => toggleCommit(r.commit.hash)}
                  onContextMenu={(e) => openMenu(e, { kind: 'commit', hash: r.commit.hash, subject: r.commit.subject })}
                >
                  <GraphRowSvg
                    row={r}
                    width={graphW}
                    lo={changeScale.lo}
                    hi={changeScale.hi}
                    curve={graphCurve}
                    trunk={tr}
                    dimOthers={trunk.size > 0}
                  />
                  {/* 短 hash,同 git log --oneline 的 7 位。完整 hash 在悬停提示里。 */}
                  <span className="gitrow__hash">{r.commit.hash.slice(0, 7)}</span>
                  {r.commit.refs.length > 0 && (
                    <span className="gitrow__refs">
                      {mergeRefBadges(r.commit.refs).map((b, i) =>
                        b.kind === 'merged' ? (
                          <span key={i} className={`gitref gitref--merged gitref--${b.nameKind}`}>
                            <span className="gitref__ns">{b.ns}</span>
                            <span className="gitref__name">{b.name}</span>
                          </span>
                        ) : (
                          <span key={i} className={`gitref gitref--${b.kind}`}>
                            {b.label}
                          </span>
                        )
                      )}
                    </span>
                  )}
                  <span className="gitrow__subject">{r.commit.subject}</span>
                </div>
                {isOpen && (
                  <div className="gitrow__files" data-gi={gi} style={{ ['--git-indent' as string]: `${GRAPH_X0 + graphW + 6}px` }}>
                    {/* Continue the commit's lane line(s) through the expanded region so
                        the graph reads as unbroken (VSCode-style). */}
                    {railLanes(r).map((l) => (
                      <span
                        key={l.lane}
                        /* 主干在这一行往下续的那条泳道 —— `railLanes` 收的是 passes ∪ bottoms,
                           所以这里两边都要查,不然展开一个主干上的提交、那条线会在展开区里变淡
                           一截再接回去。 */
                        className={`gitrail__line${
                          tr && (tr.bottoms.has(l.lane) || tr.passes.has(l.lane))
                            ? ' is-trunk'
                            : trunk.size > 0
                              ? ' is-off'
                              : ''
                        }`}
                        style={{ left: GRAPH_X0 + laneX(l.lane), background: laneColor(l.color) }}
                      />
                    ))}
                    {cached === 'loading' || cached === undefined ? (
                      <div className="gitrow__files-note">加载改动…</div>
                    ) : cached.length === 0 ? (
                      <div className="gitrow__files-note">这个提交没有文件改动。</div>
                    ) : (
                      <CommitFileList
                        files={cached}
                        selectedPath={
                          sel.view === 'commitFile' && sel.hash === r.commit.hash ? sel.file.path : null
                        }
                        onOpen={(f) => onSelect({ view: 'commitFile', hash: r.commit.hash, file: f })}
                      />
                    )}
                  </div>
                )}
              </Fragment>
            )
          })}
          {log?.hasMore && (
            <div className="gitgraph__morewrap">
              <button className="pane__header-btn" type="button" disabled={busy} onClick={() => void loadMore()}>
                {busy ? '加载中…' : '加载更多'}
              </button>
            </div>
          )}
        </div>
      </div>
      {/* ── 右键菜单(八种落点共用这一张)────────────────────────────────────
          条目在这里才算(menuGroups)—— 存进 state 的那份会过期,见上面那段注释。
          空组会被丢掉,所以隐掉一条不会留下两条挨着的分隔线(照抄文件树右键的做法)。 */}
      {menu && (
        <ScmMenu x={menu.x} y={menu.y} head={menuHead(menu.target)} onClose={closeMenu}>
          {menu.form ? (
            <form
              className="gitbranches__form gitmenu__form"
              onSubmit={(e) => {
                e.preventDefault()
                const f = menu.form
                if (f) submitForm(f.id, f.value, menu.target)
              }}
            >
              <input
                className="gitbranches__input"
                autoFocus
                value={menu.form.value}
                placeholder={FORM_PLACEHOLDER[menu.form.id]}
                onChange={(e) =>
                  setMenu((m) => (m?.form ? { ...m, form: { ...m.form, value: e.target.value } } : m))
                }
              />
              <button className="pane__header-btn" type="submit" disabled={!menu.form.value.trim() || opBusy}>
                {FORM_SUBMIT[menu.form.id]}
              </button>
            </form>
          ) : (
            menuGroups(menu.target)
              .filter((g) => g.length > 0)
              .map((g, i) => (
                <Fragment key={g[0].key}>
                  {i > 0 && <div className="gitmenu__sep" role="separator" />}
                  {g.map((row) => {
                    const armed = confirmKey === `menu:${row.key}`
                    return (
                      <button
                        key={row.key}
                        type="button"
                        role="menuitem"
                        // 探针认人用 —— 标签是会改的中文长句,按文字找条目等于把测试钉在文案上。
                        data-act={row.key}
                        className={`gitmenu__item${row.danger ? ' gitmenu__item--danger' : ''}${armed ? ' is-confirm' : ''}`}
                        disabled={row.disabled}
                        title={armed ? `再点一下就真的做了:${row.danger}` : (row.title ?? row.label)}
                        onClick={() => {
                          // 会丢东西的那几条按两下 —— 第一下只把这一条武装起来(3 秒没动自己回弹,
                          // 见 useGitOps),和面板里每颗危险按钮同一套手感。
                          if (row.danger && !armed) {
                            setConfirmKey(`menu:${row.key}`)
                            return
                          }
                          // ⚠️ 菜单**先关再跑**:runOp 是异步的,跑完那一帧列表已经变了(文件离开
                          // 未暂存组、stash 没了),菜单还挂在原地说的就是一件不存在的事。
                          if (!row.keepOpen) closeMenu()
                          row.run()
                        }}
                      >
                        {armed ? `确认:${row.danger}` : row.label}
                      </button>
                    )
                  })}
                </Fragment>
              ))
          )}
        </ScmMenu>
      )}
    </div>
  )
}

const GIT_PAGE = 120

/** Main area in Git mode — details only (VSCode style): a working-tree diff, one
 *  commit's details, one file inside a commit, or a file's history. Picking happens
 *  in the left column (or the editor bar's「历史」button). */
function GitPane({
  sel,
  onSelect,
  refreshKey,
  repoPrefix = null,
  onOpenFile
}: {
  sel: GitSel
  onSelect: (s: GitSel) => void
  refreshKey: number
  /** GitRepoStatus.prefix(项目目录相对仓库根)。`sel` 里的路径都是仓库根相对的,交给 `fs.*` /
   *  编辑器之前要换算回项目相对。null = 编辑器还没拿到那一帧 status,用到时自己问一次。 */
  repoPrefix?: string | null
  /** 「在编辑器中打开」— jump from a working diff into the real editor (P1-10a). 收项目相对路径;
   *  项目目录之外的文件给**绝对路径**(编辑器按外部文件打开)。 */
  onOpenFile?: (path: string) => void
}) {
  if (sel.view === 'working')
    return <WorkingDiffView file={sel.file} refreshKey={refreshKey} repoPrefix={repoPrefix} onOpenFile={onOpenFile} />
  if (sel.view === 'commitFile')
    return (
      <CommitFileDiffView
        hash={sel.hash}
        file={sel.file}
        repoPrefix={repoPrefix}
        backLabel={sel.from ? '文件历史' : '提交详情'}
        onBack={() => onSelect(sel.from ?? { view: 'commit', hash: sel.hash })}
      />
    )
  if (sel.view === 'commit')
    return (
      <CommitDetailView
        hash={sel.hash}
        onOpenCommit={(h) => onSelect({ view: 'commit', hash: h })}
        onOpenFile={(f) => onSelect({ view: 'commitFile', hash: sel.hash, file: f })}
      />
    )
  if (sel.view === 'fileHistory')
    return (
      <FileHistoryView
        path={sel.path}
        onOpenFileAt={(hash) =>
          onSelect({ view: 'commitFile', hash, file: { path: sel.path, status: 'M' }, from: sel })
        }
        onOpenCommit={(h) => onSelect({ view: 'commit', hash: h })}
      />
    )
  return <div className="editor__empty">在左侧点击一个改动文件或提交,这里显示对比和详情。</div>
}

/** One file's commit history (git log --follow). Click a row → that commit's version
 *  of the file;「详情」→ the full commit. Note: for commits before a rename the diff
 *  looks up the CURRENT path (kept simple —「详情」covers the renamed cases). */
function FileHistoryView({
  path,
  onOpenFileAt,
  onOpenCommit
}: {
  path: string
  onOpenFileAt: (hash: string) => void
  onOpenCommit: (hash: string) => void
}) {
  const git = useProjectGit()
  const [log, setLog] = useState<{ commits: GitLogCommit[]; hasMore: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let alive = true
    setBusy(true)
    setLog(null)
    void git.fileLog(path, 0, GIT_PAGE).then((r) => {
      if (!alive) return
      setLog({ commits: r.commits, hasMore: r.hasMore })
      setBusy(false)
    })
    return () => {
      alive = false
    }
  }, [path])
  async function loadMore(): Promise<void> {
    if (!log || busy) return
    setBusy(true)
    const r = await git.fileLog(path, log.commits.length, GIT_PAGE)
    setLog({ commits: [...log.commits, ...r.commits], hasMore: r.hasMore })
    setBusy(false)
  }
  return (
    <div className="gitdetail">
      <div className="editor__bar">
        <span className="gitgraph__title">文件历史</span>
        <span className="editor__path" title={path}>
          {path}
        </span>
        <span className="editor__spacer" />
        <span className="editor__note">{log ? `${log.commits.length}${log.hasMore ? '+' : ''} 次提交` : ''}</span>
      </div>
      <div className="gitgraph__list">
        {log && log.commits.length === 0 && !busy && (
          <div className="editor__empty">这个文件还没有提交记录(可能是新文件)。</div>
        )}
        {(log?.commits ?? []).map((c) => (
          // 无障碍(U6):文件历史这一列没有键盘路由,行是"打开这个版本"的入口 → role=button +
          // tabIndex=0 + ⏎/空格。行里嵌着「详情」真按钮:isActivateKey 只认落在行自己身上的那一记,
          // 焦点在「详情」上按 ⏎ 不会顺手把这一行也打开。
          <div
            key={c.hash}
            className="githist"
            role="button"
            tabIndex={0}
            aria-label={`${c.hash.slice(0, 8)} ${c.subject}`}
            onClick={() => onOpenFileAt(c.hash)}
            onKeyDown={(e) => {
              if (!isActivateKey(e)) return
              e.preventDefault()
              onOpenFileAt(c.hash)
            }}
            title={c.subject}
          >
            <span className="githist__hash">{c.hash.slice(0, 8)}</span>
            <span className="githist__subject">{c.subject}</span>
            <span className="githist__meta">
              {c.author} · {timeAgo(c.date)}
            </span>
            <button
              type="button"
              className="gitpanel__secact githist__detail"
              title="查看整个提交"
              onClick={(e) => {
                e.stopPropagation()
                onOpenCommit(c.hash)
              }}
            >
              详情
            </button>
          </div>
        ))}
        {log?.hasMore && (
          <div className="gitgraph__morewrap">
            <button className="pane__header-btn" type="button" disabled={busy} onClick={() => void loadMore()}>
              {busy ? '加载中…' : '加载更多'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/** One commit: full message, meta, parents (clickable), changed files (click → diff). */
function CommitDetailView({
  hash,
  onOpenCommit,
  onOpenFile
}: {
  hash: string
  onOpenCommit: (hash: string) => void
  onOpenFile: (f: GitCommitFile) => void
}) {
  const git = useProjectGit()
  const [detail, setDetail] = useState<GitCommitDetail | null>(null)
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    let alive = true
    setDetail(null)
    setMissing(false)
    void git.commitDetail(hash).then((d) => {
      if (!alive) return
      if (d) setDetail(d)
      else setMissing(true)
    })
    return () => {
      alive = false
    }
  }, [hash])
  const subject = detail ? detail.message.split('\n')[0] : ''
  const body = detail ? detail.message.split('\n').slice(1).join('\n').trim() : ''
  return (
    <div className="gitdetail">
      <div className="editor__bar">
        <span className="gitgraph__title">提交详情</span>
        <span className="editor__path">{hash.slice(0, 8)}</span>
        <CopyButton className="gitdetail__copy" getText={() => hash} />
        <span className="editor__spacer" />
        {detail && <span className="editor__note">{timeAgo(detail.date)}</span>}
      </div>
      {missing && <div className="editor__empty">找不到这个提交(可能已被清理)。</div>}
      {detail && (
        <div className="gitdetail__body">
          <h3 className="gitdetail__subject">{subject}</h3>
          <div className="gitdetail__meta">
            <span>{detail.author}{detail.email ? ` <${detail.email}>` : ''}</span>
            <span>{new Date(detail.date * 1000).toLocaleString()}</span>
            {detail.parents.length > 0 && (
              <span className="gitdetail__parents">
                上一个提交:
                {detail.parents.map((p) => (
                  <button key={p} className="gitdetail__parent" type="button" onClick={() => onOpenCommit(p)}>
                    {p.slice(0, 8)}
                  </button>
                ))}
              </span>
            )}
          </div>
          {body && <pre className="gitdetail__msg">{body}</pre>}
          <div className="gitpanel__section">改动的文件 · {detail.files.length}</div>
          {detail.files.length === 0 ? (
            <div className="gitpanel__empty empty-state">这个提交没有文件改动(可能是空提交或合并)。</div>
          ) : (
            <CommitFileList files={detail.files} onOpen={onOpenFile} />
          )}
        </div>
      )}
    </div>
  )
}

/** One file inside one commit: before (parent) vs after (commit), read-only. */
function CommitFileDiffView({
  hash,
  file,
  repoPrefix,
  onBack,
  backLabel = '提交详情'
}: {
  hash: string
  file: GitCommitFile
  repoPrefix: string | null
  onBack: () => void
  backLabel?: string
}) {
  const git = useProjectGit()
  const [diff, setDiff] = useState<GitCommitFileDiff | null>(null)
  useEffect(() => {
    let alive = true
    setDiff(null)
    void git.commitFileDiff(hash, file.path, file.renamedFrom).then((d) => {
      if (alive) setDiff(d)
    })
    return () => {
      alive = false
    }
  }, [hash, file])
  return (
    <div className="gitdetail">
      <div className="editor__bar">
        <button className="pane__header-btn" type="button" onClick={onBack}>
          ← {backLabel}
        </button>
        <span className={`gitfile__badge gitfile__badge--${file.status}`}>{file.status}</span>
        <span className="editor__path" title={file.path}>
          {file.renamedFrom ? `${file.renamedFrom} → ${file.path}` : file.path}
        </span>
        <span className="editor__spacer" />
        <span className="editor__note">{hash.slice(0, 8)} 中的改动</span>
      </div>
      {diff && diff.ok && !diff.truncated ? (
        <MonacoDiffHost
          before={diff.before}
          after={diff.after}
          path={file.path}
          place={repoPrefix === null ? null : toProjectPath(repoPrefix, file.path)}
        />
      ) : (
        <div className="editor__empty">
          {diff === null ? '读取中…' : diff.truncated ? '这个文件太大或是二进制,无法显示对比。' : '读取这个文件的改动失败。'}
        </div>
      )}
    </div>
  )
}

/** 未跟踪的**文件夹**那条(见 GitStatusFile.isDir)—— 它根本不是文件,和二进制/超限不是一回事。 */
function untrackedDirNote(path: string): string {
  return `「${path}」整个文件夹都还没跟踪 —— 在你把它加进来之前 git 只把它算作一条改动,所以没有"上一版"可比。里面有哪些文件去左边的文件树看;点「＋」会把里面的文件全部暂存。`
}

/** 子目录项目里,仓库根上(项目目录之外)的改动 —— 按绝对路径(外部文件那条口子)**没读到**它的
 *  当前内容时那句话。读到了就照常画对比,走不到这里。
 *  `rootKnown` = 有没有拿到仓库根:没拿到时是"没去读",拿到了没读到是"读了没读到",两句话不一样。
 *  ⚠️ 不写「打不开」:没读到的原因这里分辨不出来(文件刚被删 / 远程节点不认那条路径 / 仓库状态读
 *     失败),只说发生了什么。 */
function outsideProjectNote(path: string, rootKnown: boolean): string {
  return rootKnown
    ? `「${path}」在项目目录之外(这个项目只是仓库里的一个子目录),按完整路径没读到它现在的内容,这里画不出对比。暂存、丢弃这些操作照常可用。`
    : `「${path}」在项目目录之外(这个项目只是仓库里的一个子目录),这次没读到仓库根的位置,拼不出它的完整路径,这里画不出对比。暂存、丢弃这些操作照常可用。`
}

/** A working-tree file vs its last committed version (from the changes list).
 *  `refreshKey` (the editor's fs-watch tick) keeps the diff live while the AI edits. */
function WorkingDiffView({
  file,
  refreshKey,
  repoPrefix = null,
  onOpenFile
}: {
  file: GitStatusFile
  refreshKey: number
  repoPrefix?: string | null
  onOpenFile?: (path: string) => void
}) {
  const fs = useProjectFs()
  const git = useProjectGit()
  // Carries the path it was read for, so a file switch shows 读取中… instead of the PREVIOUS
  // file's diff under the new file's name (which would then swap content in place = a flash).
  // `note` ≠ '' ⇒ 这个文件比不了,画那句话而不是一个空 Monaco(见 undiffableNote)。
  // `openPath` = 「在编辑器打开」递给编辑器的路径:项目里的是项目相对;项目目录之外的是这次**确实读到了**
  //   的那条绝对路径(读到了 ⇒ 编辑器走同一条 fs.read 也读得到);null = 不给这颗按钮。
  const [d, setD] = useState<{ path: string; before: string; after: string; note: string; openPath: string | null } | null>(
    null
  )
  useEffect(() => {
    let alive = true
    // 未跟踪的**文件夹**那条一个 IPC 都不用发:`fs.read` 读它必然 EISDIR,`git show` 也没有它。
    if (file.isDir) {
      setD({ path: file.path, before: '', after: '', note: untrackedDirNote(file.path), openPath: null })
      return
    }
    // ⚠️ `file.path` 是仓库根相对的(git 通道的约定),`fs.read` 收的是项目相对的。子目录项目
    //    (monorepo 里的 `pkg/web`)两者差一截前缀;原样递过去,读到的是**项目里的同名文件** ——
    //    仓库根那份 README.md 的对比右半边会是 `pkg/web/README.md` 的内容,看着完全正常(B9)。
    // `?? ''`:旧主进程不回这一格(dev 下只热更了渲染层),同 editor/index.tsx 那条。
    const prefix = repoPrefix !== null ? Promise.resolve(repoPrefix) : git.status().then((s) => s.prefix ?? '')
    void prefix.then(async (p) => {
      const projRel = toProjectPath(p, file.path)
      // 项目目录之外、又不是删除:按**绝对路径** `${repo.root}/${path}` 读 —— fs-ipc 收绝对路径时走
      // resolveExternalFile(外部文件那条口子),不按项目目录解析,所以读到的是仓库根那份、不是项目里
      // 的同名文件(B9)。仓库根要问一次 repoState(status 那一帧不带它)。
      // 删除的那条照常画 —— 它的右半边本来就是空的,读不读都一样。
      const outside = projRel === null && file.status !== 'D'
      let readPath = projRel
      let rootKnown = true
      if (outside) {
        const rs = await git.repoState().catch(() => null)
        rootKnown = !!(rs?.isRepo && rs.root)
        readPath = rootKnown && rs ? `${rs.root}/${file.path}` : null
      }
      // HEAD side: for renames the committed version lives at the OLD path. Worktree
      // side: fs.read → null for a deleted file (that's an expected empty side).
      const [g, r] = await Promise.all([
        git.fileDiff(file.renamedFrom ?? file.path),
        readPath === null ? Promise.resolve(null) : fs.read(readPath)
      ])
      if (!alive) return
      // 项目目录之外又没读到:不拿空串当右半边画一张「整个文件都被删了」的假对比,说实话。
      if (outside && !r) {
        setD({ path: file.path, before: '', after: '', note: outsideProjectNote(file.path, rootKnown), openPath: null })
        return
      }
      setD({
        path: file.path,
        before: g.tracked ? g.head : '',
        after: r?.content ?? '',
        note: undiffableNote(g, r),
        openPath: readPath
      })
    })
    return () => {
      alive = false
    }
  }, [file, refreshKey, repoPrefix])
  // 「在编辑器打开」:项目里的给项目相对(前缀已知就不等读完);项目目录之外的给读到了的那条绝对路径,
  // 编辑器按外部文件打开(列进「外部」那一栏)。没读到 ⇒ 没有这颗按钮。
  const inProject = repoPrefix !== null ? toProjectPath(repoPrefix, file.path) : null
  const openRel = inProject ?? (d && d.path === file.path ? d.openPath : null)
  const openExternal = openRel !== null && openRel.startsWith('/')
  return (
    <div className="gitdetail">
      <div className="editor__bar">
        <span className={`gitfile__badge gitfile__badge--${file.status}`}>{file.status}</span>
        <span className="editor__path" title={file.path}>
          {file.renamedFrom ? `${file.renamedFrom} → ${file.path}` : file.path}
        </span>
        <span className="editor__spacer" />
        {onOpenFile && file.status !== 'D' && openRel !== null && (
          <button
            className="pane__header-btn"
            type="button"
            title={
              openExternal
                ? '这个文件在项目目录之外 —— 按外部文件打开,列在编辑器的「外部」那一栏'
                : '在代码编辑器中打开这个文件'
            }
            onClick={() => onOpenFile(openRel)}
          >
            在编辑器打开
          </button>
        )}
        <span className="editor__note">{GIT_STATUS_LABEL[file.status]} · 与上次提交对比</span>
      </div>
      {/* Same path → the host stays mounted and updates its models in place (no blink while
          the AI edits); a new path remounts it, masked until that diff has been computed. */}
      {d && d.path === file.path ? (
        d.note ? (
          <div className="editor__empty">{d.note}</div>
        ) : (
          <MonacoDiffHost before={d.before} after={d.after} path={file.path} place={openRel} />
        )
      ) : (
        <div className="editor__empty">读取中…</div>
      )}
    </div>
  )
}

export { GitChangesPanel, GitPane }
export type { GitSel }
