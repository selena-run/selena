// The left conversation-history sidebar (presentational), extracted from App.tsx
// (ARCH-BACKLOG ① step 2). Pure props — lists past sessions, click resumes in a tab.
// State/effects for open/width/session-list live in useHistory (P-step 10).
//
// VS Code-style row actions: hovering a session reveals「标签」(tag) /「重命名」(pencil) /
//「删除」(trash). They *reveal* on hover but no longer *reserve* space for it — the hidden
// box used to be a flex sibling, so every row paid 74px of title width for something that is
// invisible almost always. They now float at the row's right edge (vertically centred across
// both lines) and simply cover whatever text runs under them when they appear, which leaves
// the title — and the time/tag line — the full row width. Rename edits the title inline
// (Enter commits, Esc / blur cancels); delete asks for an inline confirm first (no scary
// native dialog).

import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import type { SessionSummary } from '../../shared/agent'
import { matchesPinyin } from '../../shared/pinyin'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { message } from './echo'
import { isearchCommandFor } from './emacs-keys'
import { pageScreenDir, pageSpan } from './emacs-scroll'
import { focusHomeless, leavePanel, returnFocusTo } from './focus-return'
import { listNavKey, moveRowCursor, pageRowIndex, type ListNav } from './list-nav'
import { useFlip } from './motion'
import { takeArg, takeOptionalArg } from './prefix-arg'
import { shouldYield, useKeymap } from './use-keymap'

// 16 网格 / 线宽 1 / 16px —— 与全应用统一(理由见 ui-shared 的 `Svg` 注释)。
function IconTag() {
  return (
    <svg data-glyph="tag" width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 1.5h6.4l6.2 6.2a1 1 0 0 1 0 1.4l-5 5a1 1 0 0 1-1.4 0L1.5 7.9z" />
      <circle cx="4.8" cy="4.8" r=".9" fill="currentColor" stroke="none" />
    </svg>
  )
}

function IconPencil() {
  return (
    <svg data-glyph="rename" width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
      <path d="M8.5 13.5h6" />
      <path d="M11 1.9a1.6 1.6 0 0 1 2.3 2.3L4.6 12.8l-3 .7.7-3z" />
    </svg>
  )
}
function IconTrash() {
  return (
    <svg data-glyph="trash" width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 3.5h13" />
      <path d="M5.5 3.5v-1a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1" />
      <path d="M3.5 3.5v10a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-10" />
      <path d="M6.5 6.5v5M9.5 6.5v5" />
    </svg>
  )
}

/** Relative "N 分钟前" (renderer-side; Date.now is fine here). Exported — 预览工具条的
 *  html 候选列表也按这个格式报时间,两处不该各写一套。 */
export function relTime(ms: number): string {
  const d = (Date.now() - ms) / 1000
  if (d < 60) return '刚刚'
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} 天前`
  return `${Math.floor(d / 86400 / 7)} 周前`
}

/** 行上画出来的名字。筛选和渲染共用这一处 —— 两边各写一遍,「看得见却搜不到」就是这么来的。 */
function sessionName(s: { title?: string | null }): string {
  return s.title || '未命名对话'
}

/** 已经兑现过的那次 `jump`。放在组件外面:侧栏收起就卸载,记在里面的话用鼠标再打开时会把上一次的跳转又做一遍。 */
let servedJump = 0

/** Left conversation-history sidebar (surfaces the high-frequency history browser outside
 *  the buried 秘书 hub). Lists past sessions of the current project; click → resume in a tab
 *  (which now renders the prior transcript). The Chrome-style tabs still manage OPEN tabs.
 *
 *  `memo`(2026-10-30,optimization-review §4 P4):侧栏开着时,以前 App 每次 flush 它都跟着
 *  重渲 + 重算过滤和 FLIP key。memo 要生效,App/useHistory 递进来的每个 prop 都得是稳定引用
 *  (那一侧的写法:useHistory 里 allTags/sessions useMemo、onHistorySashDown useCallback;
 *  App 里 onOpen/onNew/onDelete 走 ref-sink)。
 *  ⚠️ 行上的「N 分钟前」以前是"App 碰巧重渲"顺手刷新的,memo 之后没了这个便车 ——
 *     所以组件里自己挂了一个每分钟走一格的 tick(见 setMinuteTick)。 */
const HistorySidebar = memo(function HistorySidebar({
  sessions,
  sessionsError,
  sessionsPartial,
  activeSessionId,
  width,
  allTags,
  tagFilter,
  onTagFilter,
  presetTags,
  onRetag,
  onOpen,
  onNew,
  onRename,
  onDelete,
  onSashDown,
  historyDone,
  onLoadMore,
  jump = 0,
  onClose
}: {
  sessions: SessionSummary[]
  /** 「这份列表读不到」时的那句人话(null = 完整)。见 useHistory 的同名字段。 */
  sessionsError: string | null
  /** 有一个引擎的记录没读到、其余照列(null = 没有这种事)。 */
  sessionsPartial: string | null
  activeSessionId: string | null
  width: number
  allTags: string[]
  tagFilter: string | null
  onTagFilter: (tag: string | null) => void
  presetTags: string[]
  onRetag: (id: string, tags: string[]) => void
  onOpen: (id: string, title: string) => void
  onNew: () => void
  onRename: (id: string, title: string) => void
  onDelete: (id: string) => void
  onSashDown: (e: ReactPointerEvent<HTMLElement>) => void
  /** 这个项目磁盘上的历史是不是已经全取到了 —— 见 useHistory 的同名字段。 */
  historyDone: boolean
  onLoadMore: () => void
  /** ⌥M j h 按了第几次。变一次就把焦点送进列表一次。 */
  jump?: number
  /** `q`:收起侧栏。引用要稳定(见上面 memo 那段)。 */
  onClose: () => void
}) {
  // Which row is being renamed inline, which shows its delete-confirm, which its tag editor.
  const [editingId, setEditingId] = useState<string | null>(null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [taggingId, setTaggingId] = useState<string | null>(null)
  /** `confirmId` 那一行问的是不是「标记的全删」。 */
  const [confirmMarked, setConfirmMarked] = useState(false)
  /** 标了记号的会话 id。⚠️ 别直接拿它去删 —— 里面可能有被筛选藏起来的,要用下面的 `marked`。 */
  const [marks, setMarks] = useState<ReadonlySet<string>>(new Set())
  // Client-side title/tag search — layers on top of the tag filter applied upstream.
  const [query, setQuery] = useState('')
  // Set when Esc cancels an edit, so the resulting blur discards instead of committing.
  const cancelRef = useRef(false)
  /** 正在改名那一行的输入框 —— 取消时要 blur 它(blur 会走 discard 那条路)。 */
  const editInputRef = useRef<HTMLInputElement | null>(null)
  // 行上的「N 分钟前」(relTime)自己每分钟走一格。加 memo 之前它是搭 App 重渲的便车刷新的,
  // memo 之后 props 不变就不重渲,侧栏开着一小时会一直停在「3 分钟前」。侧栏只在打开时挂载
  // (App 里 `historyOpen &&`),收起时这个定时器不在。
  const [, setMinuteTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setMinuteTick((n) => n + 1), 60_000)
    return () => clearInterval(t)
  }, [])

  // ── 进取消链(2026-08-14)────────────────────────────────────────────────
  // 三条,层级各不相同 —— 原先它们只有改名那条收 Escape,删除确认和标签编辑器压根**没有
  // 键盘退路**(只能用鼠标点别处)。收编顺带把那两条补上了。
  //
  // ⚠️ 改名这条**必须走 blur 而不是直接 setEditingId(null)**:提交/丢弃的判定写在 onBlur 里
  // (读 cancelRef),绕开它就等于把刚打的名字直接提交上去 —— 和用户按 Esc 的意思正好相反。
  useCancelable(CANCEL_LEVEL.INLINE, () => {
    if (editingId === null) return false
    cancelRef.current = true
    editInputRef.current?.blur()
    return true
  })
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (taggingId === null) return false
    setTaggingId(null)
    return true
  })
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (confirmId === null) return false
    setConfirmId(null)
    return true
  })

  const q = query.trim().toLowerCase()
  // 标题基本都是她自动起的中文,所以拼音这一档在这儿用得最多(打 `zhb` 找「周报那次对话」)。
  // 兜底语义见 shared/pinyin.ts:只扩大命中,英文关键词的结果与以前逐条一致。
  // useMemo:拼音匹配不便宜,侧栏自己的 state(行内态开合)变一下不该把整份重筛一遍。
  // 按**屏幕上画出来的那个名字**筛(2026-12-04):没标题的行画的是「未命名对话」(见下面
  // `const name`),之前却拿空串去比 —— 看得见那几个字、打进去一条都搜不出来。
  const shown = useMemo(
    () =>
      q
        ? sessions.filter((s) => {
            const name = sessionName(s)
            return (
              name.toLowerCase().includes(q) ||
              s.tags.some((t) => t.toLowerCase().includes(q)) ||
              matchesPinyin(name, q) ||
              s.tags.some((t) => matchesPinyin(t, q))
            )
          })
        : sessions,
    [sessions, q]
  )
  /** 标着、而且此刻列在屏幕上的那些。显示的条数和 `d` 要删的是同一份 —— 看不见的不跟着一起没。 */
  const marked = shown.filter((s) => marks.has(s.id)).map((s) => s.id)
  const flipKey = useMemo(() => shown.map((s) => s.id).join('|'), [shown])
  /** 会话行的 FLIP(约定见 motion.ts 的 `useFlip`)。 */
  const rowFlip = useFlip<HTMLUListElement>(flipKey)

  // ── 键盘操作(2026-08-17 新增)──────────────────────────────────────────────
  //
  // ⚠️ **这块面板此前一条键盘路径都没有** —— 全文只有一处 onKeyDown,还是重命名输入框上的
  //    Enter。也就是说它此前只能用鼠标,而它旁边的待办、文件树早就能用 ↑↓ 走行了。
  //    同一个手势在其中一处不成立就是坑(list-nav.ts 文件头那句)。
  //
  // 行导航从 `list` 层继承(n/p/↑↓/g/⇧G/⏎),这里只写它自己那四条。
  // `a` / `r` / `d` 与文件树、待办**故意同键**:新建 / 改名 / 删除。
  // 行容器直接复用 FLIP 那个 ref —— 它指的就是这个 <ul>,再存一份只会多一个能不同步的东西。
  const rowsOf = (): HTMLElement[] => [
    ...(rowFlip.current?.querySelectorAll<HTMLElement>('.sidebar__item-main[data-sid]') ?? [])
  ]
  const focusRow = (to: number, rows: HTMLElement[]): void => {
    rows[to].focus()
    rows[to].scrollIntoView({ block: 'nearest' })
  }
  /** `toSearch`:到了第一条再往上是不是进搜索框。只有 ↑ / ⌃P 可以 —— `p` 是个字,按住它往上走的话,进了框
   *  后面几个 p 会把搜索词顶掉。 */
  const moveRow = (nav: Exclude<ListNav, null>, n: number, toSearch = false): void => {
    const rows = rowsOf()
    if (rows.length === 0) return
    const at = rows.indexOf(document.activeElement as HTMLElement)
    if (at === 0 && nav === 'prev' && n > 0) return toSearch ? focusSearch() : message('已经是第一条了,按 / 进搜索框')
    // 还没落在任何一行上(刚跳进来):从**当前打开的那次对话**起步,没有就按方向取两端。
    const open = rows.findIndex((r) => r.dataset.sid === activeSessionId)
    focusRow(moveRowCursor(at, open, nav, rows.length, n), rows)
  }
  /**
   * ⌃V / ⌃⇧V:翻一屏 —— 挪的是**焦点所在那一行**(2026-09-20)。
   *
   * 在这之前这一记键不属于这块侧栏:下面那个 onKeyDown 里 `listNavKey` 不认就原样 return,
   * 它冒到 window 上 `emacs-scroll.ts` 那道监听里,`pick()` 的兜底把它判给背后那条对话 ——
   * 人在会话列表里按 ⌃V,翻走的是聊天记录。会话攒到几百条时这一记正是最该有的那个键。
   *
   * ⚠️ 按行的实际位置算(`pageRowIndex`):会话行**不等高** —— 带标签的那种比光秃秃的高
   *    一截,改名态还会换成一个输入框。"一屏几行"在这块列表上没有一个成立的值。
   */
  const pageRow = (dir: 1 | -1): void => {
    const rows = rowsOf()
    const box = rowFlip.current
    if (rows.length === 0 || !box) return
    const at = rows.indexOf(document.activeElement as HTMLElement)
    const cur = rows.findIndex((r) => r.dataset.sid === activeSessionId)
    const from = at >= 0 ? at : cur >= 0 ? cur : 0
    const tops = rows.map((r) => r.getBoundingClientRect().top)
    focusRow(pageRowIndex(tops, from, dir, pageSpan(box)), rows)
  }
  // ── 搜索框 ⇄ 列表(同文件树的过滤框)──
  const searchRef = useRef<HTMLInputElement>(null)
  /** 进框之前停在哪条上 —— Esc 回到那儿。 */
  const beforeSearch = useRef<string | null>(null)
  const focusSearch = (): void => {
    searchRef.current?.focus()
    searchRef.current?.select()
  }
  /** 从搜索框下到结果里。一条都没有就说一声,焦点留在框里好改词。 */
  const intoResults = (go: (rows: HTMLElement[]) => void): void => {
    const rows = rowsOf()
    if (rows.length === 0) message(q ? '没有匹配的对话' : '还没有历史对话')
    else go(rows)
  }
  /** 焦点落到 `sids` 里头一个还列着的那条,都不在就第一条。 */
  const focusSid = (rows: HTMLElement[], ...sids: (string | null)[]): void => {
    const at = sids.map((sid) => rows.findIndex((r) => r.dataset.sid === sid)).find((i) => i >= 0)
    focusRow(at ?? 0, rows)
  }
  // ⌥M j h。列表是打开那一刻才去读的,常常还没到:先把焦点停在列表上,读到了再落到那一行。
  const jumping = useRef(false)
  useEffect(() => {
    if (jump !== servedJump) {
      servedJump = jump
      jumping.current = true
      rowFlip.current?.focus()
    }
    if (!jumping.current) return
    const rows = rowsOf()
    // 等的这一会儿人已经去了别处(比如搜索框),就别再拽回来。
    if (rows.length > 0 && document.activeElement === rowFlip.current) focusSid(rows, activeSessionId)
    if (rows.length > 0) jumping.current = false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, flipKey])

  /** 光标此刻落在哪次会话上。不在任何一行上给 null —— 那时 r / d / t 都该放行。 */
  const rowSid = (): string | null => {
    const el = document.activeElement
    if (!(el instanceof HTMLElement)) return null
    return rowsOf().includes(el) ? (el.dataset.sid ?? null) : null
  }
  /** `m` / `u`:改这一行的记号,往下走一行(已经在最后一行就停着,不绕回顶上)。 */
  const setMark = (on: boolean): void => {
    const sid = rowSid()
    if (!sid) return message('先走到一条对话上(n / p)')
    if (!on && !marks.has(sid)) return message('这条没标')
    setMarks((prev) => {
      const next = new Set(prev)
      if (on) next.add(sid)
      else next.delete(sid)
      return next
    })
    const rows = rowsOf()
    const below = rows.findIndex((r) => r.dataset.sid === sid) + 1
    if (below < rows.length) focusRow(below, rows)
  }
  /** 三种行内态互斥(改名 / 删除确认 / 标签编辑器)—— 开一个就把另外两个关掉,同鼠标那三处。
   *  `delete-marked` 是删除确认的另一问:还开在 `sid` 那一行上,问的是标记的全部。 */
  const openInline = (which: 'rename' | 'delete' | 'delete-marked' | 'tag', sid: string): void => {
    setEditingId(which === 'rename' ? sid : null)
    setConfirmId(which === 'delete' || which === 'delete-marked' ? sid : null)
    setConfirmMarked(which === 'delete-marked')
    setTaggingId(which === 'tag' ? sid : null)
    if (which === 'rename') cancelRef.current = false
  }

  // ── 行内态的焦点契约(2026-09-25 用户报的「选中标签后还是失焦,n 走不了下一个」)──────
  //
  // 病灶在这块列表的形状上:行内态是**把那一行的 `<button>` 整个换掉**,不是盖在它上面。
  // 于是开的那一拍,拿着焦点的正是被换走的那个节点 —— 焦点当场掉到 `body` 上。而下面
  // `.sidebar__list` 那个 onKeyDown 是**冒泡** handler,焦点在 body 时按键根本到不了它,
  // 层栈(来自 `activeElement.closest('[data-focus-region]')`)也塌成 `['global']`。
  // 表现就是"标签打完了,整块面板哑了",而且**一声不吭** —— 三种行内态全中,不止标签那条。
  //
  // 两头都要接:**开的时候把焦点送进去,关的时候按 sid 重新找回那一行**。
  // ⚠️ 记的是 sid 不是元素 —— 那个 `<button>` 在这期间被卸载了,对着游离节点 `focus()` 是
  //    静默无效的(focus-return.ts 的闸①)。
  const inlineSid = editingId ?? confirmId ?? taggingId
  const inlineBack = useRef<string | null>(null)
  useEffect(() => {
    const box = rowFlip.current
    if (!box) return
    if (inlineSid !== null) {
      inlineBack.current = inlineSid
      // 改名那条自己有 autoFocus,别再抢一次 —— 抢了会把 onFocus 里那记 `select()` 的
      // 选区清掉,于是"按 r 直接重打一个名字"变成"得先自己全选"。
      if (editingId !== null) return
      const li = [...box.children].find((el) => (el as HTMLElement).dataset.flip === inlineSid)
      // 删除确认落在**「取消」**上而不是「删除」——「键盘不该比鼠标更容易误删」(同 openInline
      // 上面那条)。`.sidebar__confirm-no` 两处共用,标签编辑器那边它就是「完成」,
      // 所以这一句同时也是"presetTags 为空时"的兜底落点。
      li?.querySelector<HTMLElement>('.sidebar__tagchip, .sidebar__confirm-no')?.focus()
      return
    }
    const sid = inlineBack.current
    if (sid === null) return
    inlineBack.current = null
    const row = rowsOf().find((r) => r.dataset.sid === sid) ?? null
    // 那一行可能已经不在了(刚被 d 删掉,或者搜索词把它筛走了)→ 退回列表容器本身:
    // 焦点不落在具体哪一行,但**层还在**,接着按 n 照旧走得动。
    // 焦点要是已经被挪到别的实体元素上就别抢(同 returnFocusTo 的闸②)。
    if (!returnFocusTo(row, box) && focusHomeless()) box.focus()
    // rowsOf / rowFlip 都是稳定引用(前者每次现查 DOM),进依赖数组只会让这个 effect 每帧重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlineSid, editingId])

  // ⚠️ 行内态开着时**整块裸键表下线**(`enabled`)。不下线的话:焦点在标签 chip 上按 `n`
  //    会冒到下面那个 onKeyDown 上,把光标甩到另一行去,而标签编辑器还开在原地 —— 比失焦
  //    更难懂。`enabled=false` 同时把这一层从层栈里摘掉,于是全局分发的 `M-<` / `M->`
  //    也不会绕过冒泡这条路把焦点拽走(那两条是按层栈派发的,见 use-keymap 里那段)。
  //    改名那条的 Enter / Esc 不受影响:它们挂在 input 自己的 onKeyDown 上。
  const keymap = useKeymap('history', {
    'next-row': (n) => moveRow('next', n),
    'prev-row': (n, _given, key) => moveRow('prev', n, key === 'ArrowUp'),
    'first-row': () => {
      const rows = rowsOf()
      if (rows.length > 0) focusRow(0, rows)
    },
    'last-row': () => {
      const rows = rowsOf()
      if (rows.length > 0) focusRow(rows.length - 1, rows)
    },
    // 「恢复这次对话」。焦点不在任何一行上时放行 —— 那时 Enter 该落给它本来的去处
    // (比如「＋ 新对话」那个按钮)。
    'open-row': () => {
      const el = document.activeElement
      if (!(el instanceof HTMLElement) || !rowsOf().includes(el)) return false
      el.click()
      return true
    },
    // 先还焦点再收 —— 侧栏卸载之后就认不出是从哪块离开的了。
    'quit-panel': () => {
      leavePanel()
      onClose()
    },
    // `a` 不需要光标落在哪一行上 —— 它是"再开一个",与选中哪条无关。
    'new-item': () => onNew(),
    'find-in-panel': focusSearch,
    'rename-item': () => {
      const sid = rowSid()
      if (!sid) return false
      openInline('rename', sid)
      return true
    },
    'delete-item': () => {
      const sid = rowSid()
      if (marked.length > 0) {
        openInline('delete-marked', sid ?? marked[0])
        return true
      }
      if (!sid) return false
      // 走**确认态**而不是直接删 —— 键盘不该比鼠标更容易误删。鼠标那条路也是先确认。
      openInline('delete', sid)
      return true
    },
    'tag-item': () => {
      const sid = rowSid()
      if (!sid) return false
      openInline('tag', sid)
      return true
    },
    'mark-row': () => setMark(true),
    'unmark-row': () => setMark(false),
    'unmark-all': () => {
      if (marks.size === 0) message('一条都没标')
      setMarks(new Set())
    }
  }, inlineSid === null)

  const onKeyDown = (e: ReactKeyboardEvent): void => {
    // ⌃S / ⌃R = `/`。在搜索框里再按一次是把词选中重打。行内态(改名、打标签)开着时不接:焦点一走就等于提交了。
    if (inlineSid === null && e.keyCode !== 229 && isearchCommandFor(e.nativeEvent, 'history')) {
      e.preventDefault()
      e.stopPropagation()
      focusSearch()
      return
    }
    // ① 裸键(n/p/g/⇧G/⏎ 从 list 继承,a/r/d/t 是它自己的)。
    //    搜索框、重命名输入框里一律让路 —— 那道闸在分发器里。
    keymap.onKeyDown(e)
    if (e.defaultPrevented) return
    // 行内态开着时下面两条也一起下线 —— 理由同上面 useKeymap 那个 `enabled`:
    // 在标签编辑器里按 ⌃N 把光标甩到另一行去,编辑器还开在原地。
    // 搜索框里也不接:那儿的 ↓ ⏎ Esc 它自己认。
    if (inlineSid !== null || shouldYield(e.target)) return
    // ② ⌃V / ⌃⇧V 翻一屏。⚠️ `stopPropagation` 不能省:不拦的话它还会冒到 window 上
    //    那道监听里,把背后那条对话也翻一屏(见 pageRow 的头注)。
    const pageDir = pageScreenDir(e.nativeEvent)
    if (pageDir) {
      e.preventDefault()
      e.stopPropagation()
      const n = takeOptionalArg() // ⌃U N ⌃V 是 N 行,不是 N 屏
      if (n === null) pageRow(pageDir)
      else moveRow(pageDir === 1 ? 'next' : 'prev', n)
      return
    }
    // ③ ⌃N / ⌃P 那半边:带修饰键,进不了裸键表,但和 n / p 是同一件事。
    const nav = listNavKey(e.nativeEvent)
    if (!nav) return
    e.preventDefault()
    moveRow(nav, takeArg(), true)
  }

  return (
    // 层的锚点挂在整条侧栏上(不只列表):焦点在搜索框、标签筛选上时,⌃S / n / q 也归这块。
    // tabIndex 不能少 —— 少了它 focus() 静默失效,⌥, 跳回来时键盘还在别处。
    <aside className="sidebar" style={{ width }} data-focus-region="history" tabIndex={-1} onKeyDown={onKeyDown}>
      <div className="sidebar__head">
        <span className="sidebar__title">对话历史</span>
        {marked.length > 0 && <span className="sidebar__marks">已标记 {marked.length} 条</span>}
      </div>
      <div className="sidebar__search">
        <input
          className="sidebar__search-input"
          ref={searchRef}
          type="search"
          value={query}
          placeholder="搜索对话…"
          aria-label="搜索对话"
          onFocus={(e) => {
            // 不是从行上来的(鼠标点进来、再按一次 ⌃S)就留着上一次记的。
            const from = e.relatedTarget?.getAttribute('data-sid')
            if (from) beforeSearch.current = from
          }}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            const go =
              e.key === 'Escape'
                ? // 只是回列表,词留着(同文件树的过滤框)。
                  (rows: HTMLElement[]) => focusSid(rows, beforeSearch.current, activeSessionId)
                : e.key === 'Enter'
                  ? (rows: HTMLElement[]) => {
                      focusRow(0, rows)
                      rows[0].click()
                    }
                  : listNavKey(e.nativeEvent) === 'next'
                    ? (rows: HTMLElement[]) => focusRow(0, rows)
                    : null
            if (!go) return
            // Esc 拦默认行为还有一层用处:浏览器会顺手把 type=search 清空。
            e.preventDefault()
            e.stopPropagation()
            if (e.key === 'Enter' && !q) message('先敲几个字,再按 ⏎ 打开第一条')
            else intoResults(go)
          }}
        />
      </div>
      {allTags.length > 0 && (
        <div className="sidebar__filter" role="group" aria-label="按标签筛选">
          <button
            type="button"
            className={`sidebar__filter-chip${tagFilter === null ? ' is-active' : ''}`}
            onClick={() => onTagFilter(null)}
          >
            全部
          </button>
          {allTags.map((t) => (
            <button
              key={t}
              type="button"
              className={`sidebar__filter-chip${tagFilter === t ? ' is-active' : ''}`}
              onClick={() => onTagFilter(tagFilter === t ? null : t)}
            >
              {t}
            </button>
          ))}
        </div>
      )}
      <button className="sidebar__new" type="button" onClick={onNew}>
        ＋ 新对话
      </button>
      {/* 删掉/重排一条会话时,下面那些行**滑**上来(约定见 motion.ts 的 `useFlip`)。
          ⚠️ 计划里记着「行内四态是四个不同的 `<li>` 子树」这个坑 —— 那条只挡**行内容的
             morph**。FLIP 挡不着:四个分支返回的都是 `<li key={s.id}>`,同 key 同标签,
             React 复用的是**同一个 li 元素**,`data-flip` 跟着它跨状态活下来。 */}
      {/* 焦点不在哪一行上时的落点(刚跳进来、那一行刚被删掉)。tabIndex 不能少,理由同最外层。 */}
      <ul className="sidebar__list" tabIndex={-1} ref={rowFlip}>
        {shown.map((s) => {
          const name = sessionName(s)
          if (editingId === s.id) {
            return (
              <li key={s.id} data-flip={s.id}>
                <input
                  className="sidebar__edit"
                  ref={editInputRef}
                  defaultValue={name}
                  autoFocus
                  maxLength={80}
                  aria-label="重命名对话"
                  onFocus={(e) => e.currentTarget.select()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      e.currentTarget.blur()
                    }
                    // Escape 走取消链(见上面那三条 useCancelable)—— 它同样是
                    // 「置 cancelRef + blur」,提交/丢弃的判定仍然只有 onBlur 一处。
                  }}
                  onBlur={(e) => {
                    const t = e.currentTarget.value.trim()
                    const canceled = cancelRef.current
                    cancelRef.current = false
                    setEditingId(null)
                    if (!canceled && t && t !== name) onRename(s.id, t)
                  }}
                />
              </li>
            )
          }
          if (confirmId === s.id) {
            const doomed = confirmMarked ? marked : [s.id]
            return (
              <li key={s.id} data-flip={s.id}>
                <div className="sidebar__confirm">
                  <span className="sidebar__confirm-text">
                    {confirmMarked ? `删除标记的 ${doomed.length} 条?` : '删除这次对话?'}
                  </span>
                  <button
                    type="button"
                    className="btn btn--sm btn--confirm sidebar__confirm-yes"
                    onClick={() => {
                      setConfirmId(null)
                      setMarks((prev) => new Set([...prev].filter((id) => !doomed.includes(id))))
                      for (const id of doomed) onDelete(id)
                    }}
                  >
                    删除
                  </button>
                  <button type="button" className="btn btn--sm btn--ghost sidebar__confirm-no" onClick={() => setConfirmId(null)}>
                    取消
                  </button>
                </div>
              </li>
            )
          }
          if (taggingId === s.id) {
            const active = new Set(s.tags)
            return (
              <li key={s.id} data-flip={s.id}>
                <div className="sidebar__tagedit">
                  <div className="sidebar__tagedit-chips">
                    {presetTags.length === 0 && (
                      <span className="sidebar__tagedit-empty">先在 设置 → 待办 → 预设标签 里添加标签</span>
                    )}
                    {presetTags.map((t) => (
                      <button
                        key={t}
                        type="button"
                        className={`sidebar__tagchip${active.has(t) ? ' is-on' : ''}`}
                        onClick={() => onRetag(s.id, active.has(t) ? s.tags.filter((x) => x !== t) : [...s.tags, t])}
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                  <button type="button" className="btn btn--sm btn--ghost sidebar__confirm-no" onClick={() => setTaggingId(null)}>
                    完成
                  </button>
                </div>
              </li>
            )
          }
          return (
            <li key={s.id} data-flip={s.id}>
              <div
                className={`sidebar__item${activeSessionId === s.id ? ' is-active' : ''}${marks.has(s.id) ? ' is-marked' : ''}`}
              >
                {/* data-sid:键盘动作(r 改名 / d 删除 / t 打标签)靠它认出"光标此刻在哪条
                    会话上"。行本身是 <button>,天然可聚焦,所以焦点就是光标 —— 与待办、
                    文件树同一个契约(选中 ≠ 打开)。 */}
                <button
                  className="sidebar__item-main"
                  type="button"
                  data-sid={s.id}
                  onClick={() => onOpen(s.id, s.title)}
                  title={name}
                >
                  <span className="sidebar__item-title">{name}</span>
                  {/* Second line = time + tags, and it keeps its right end clear for the
                      action buttons that hover above it. */}
                  <span className="sidebar__item-meta">
                    <span className="sidebar__item-time">{relTime(s.mtime)}</span>
                    {s.tags.length > 0 && (
                      <span className="sidebar__item-tags">
                        {s.tags.map((t) => (
                          <span key={t} className="sidebar__tag">{t}</span>
                        ))}
                      </span>
                    )}
                  </span>
                </button>
                <div className="sidebar__item-actions">
                  <button
                    type="button"
                    className="sidebar__act"
                    title="标签"
                    aria-label="标签"
                    onClick={(e) => {
                      e.stopPropagation()
                      setEditingId(null)
                      setConfirmId(null)
                      setTaggingId(s.id)
                    }}
                  >
                    <IconTag />
                  </button>
                  <button
                    type="button"
                    className="sidebar__act"
                    title="重命名"
                    aria-label="重命名"
                    onClick={(e) => {
                      e.stopPropagation()
                      setConfirmId(null)
                      setTaggingId(null)
                      cancelRef.current = false
                      setEditingId(s.id)
                    }}
                  >
                    <IconPencil />
                  </button>
                  <button
                    type="button"
                    className="sidebar__act sidebar__act--danger"
                    title="删除"
                    aria-label="删除"
                    onClick={(e) => {
                      e.stopPropagation()
                      openInline('delete', s.id)
                    }}
                  >
                    <IconTrash />
                  </button>
                </div>
              </div>
            </li>
          )
        })}
        {shown.length === 0 &&
          // ⚠️ 三态,不是两态:「读不到」不许说成「暂无历史对话」—— 那句话在远程项目上是假的
          //    (记录躺在那台节点的磁盘里)。读不到时报原因 + 一句「不是这个项目没聊过」。
          (sessionsError || sessionsPartial ? (
            <li className="sidebar__empty sidebar__empty--error empty-state empty-state--panel">
              {sessionsError ?? sessionsPartial}
              <br />
              这不代表这个项目没聊过,读得到之后会重新出现。
            </li>
          ) : (
            <li className="sidebar__empty empty-state empty-state--panel">{q ? '没有匹配的对话' : '暂无历史对话'}</li>
          ))}
        {sessionsPartial && shown.length > 0 && <li className="sidebar__empty sidebar__empty--error empty-state empty-state--panel">{sessionsPartial}</li>}
        {/* 读不到时不出:那时「还有没有更多」答不出来,按钮点了也只会重复刚才那个错误。
            搜索/标签筛过滤掉了当前这一批不要紧——点它取的是磁盘上更早的整份列表,不受
            筛选影响,扩大之后筛选会在新的一批里重新跑一遍。 */}
        {!sessionsError && !historyDone && (
          <li className="sidebar__loadmore">
            <button type="button" className="sidebar__loadmore-btn" onClick={onLoadMore}>
              加载更多
            </button>
          </li>
        )}
      </ul>
      <div
        className="sidebar__sash"
        onPointerDown={onSashDown}
        aria-hidden="true"
      />
    </aside>
  )
})

export { HistorySidebar }
