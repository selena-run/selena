// The left conversation-history sidebar, extracted from App() (P-step 10). Owns its width
// (persisted + drag sash) and the session list — reloaded on mount, when the sidebar opens,
// whenever the active tab acquires a session id (a new conversation just became resumable),
// and whenever the current project changes (the session list is project-scoped in main), so
// the list stays current.
//
// 开合**不归它管**:那是 usePanels 的事(历史栏只是三块窗口面板之一,和右侧面板、底部终端
// 共用一套快捷键与持久化)。这里只把 `historyOpen` 当入参收下,用来决定要不要刷新列表。
//
// `currentSessionId` is the active tab's sessionId, passed in so the list refreshes when
// it changes without the hook needing to know about App's tab model. `currentProjectId` is
// the active project, passed in so the list re-fetches the new project's sessions on switch.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction
} from 'react'
import { clampHistoryWidth } from './pane-resize'
import { startSashDrag } from './sash'
import type { SessionSummary } from '../../shared/agent'

export interface HistorySidebarState {
  historyWidth: number
  resizeHistory: (w: number) => void
  /** The sessions to show — filtered by `tagFilter` when one is active. */
  sessions: SessionSummary[]
  /** The full session list (before `tagFilter`), for reconciling open-tab titles against
   *  their authoritative history title regardless of the active filter. */
  allSessions: SessionSummary[]
  /**
   * 「这份列表**读不到**」时的那句人话(null = 这一份是完整的)。
   *
   * ⚠️ 它和「列表是空的」是**两件事**:空 + 无错 = 这个项目真的还没聊过;空 + 有错 =
   *    记录躺在另一台机器上而我们够不着。侧栏必须画成两样,否则后者会被读成前者。
   */
  sessionsError: string | null
  /** 有一个引擎的记录没读到、其余照列时的那句话(null = 没有这种事)。 */
  sessionsPartial: string | null
  /** All distinct tags present across the (unfiltered) list, for the filter chips. */
  allTags: string[]
  /** Active tag filter (null = show all). */
  tagFilter: string | null
  setTagFilter: Dispatch<SetStateAction<string | null>>
  /** Reload the past-session list now (used by App after actions that change it). */
  loadSessions: () => void
  /**
   * `false` = 这份列表可能还没到底(最后一批攒满了 `limit`,磁盘上大概率还有更早的)。
   * `true` = 已经拿到了磁盘上全部(最后一批没攒满),「加载更多」按钮该收起。
   * 读不到(`sessionsError` 非空)时恒 `false` —— 那时「还有没有更多」本来就答不出来,
   * 不该顺手说一句「没有更多了」把它读成「这个项目就这些」。
   */
  historyDone: boolean
  /** 把取数的 limit 调大一档(+30)、立即重拉整份列表 —— 同手机端 `listHistory` 的翻页
   *  口径(phone-chat.ts `loadHistory`):协议只认「给我最近 N 条」,不是 offset 分页。 */
  loadMore: () => void
  /** Rename a past session (empty title reverts to the auto title). Optimistic + persisted. */
  renameSession: (id: string, title: string) => void
  /** Replace a past session's tags (optimistic + persisted). */
  retagSession: (id: string, tags: string[]) => void
  /** Permanently delete a past session (optimistically drops it from the list). */
  deleteSession: (id: string) => void
  /** Start a drag on the sidebar's right-edge sash (persists the new width on release). */
  onHistorySashDown: (e: ReactPointerEvent<HTMLElement>) => void
}

export function useHistory(
  currentSessionId: string | null | undefined,
  currentProjectId: string | null | undefined,
  /** 侧栏此刻是否展开(usePanels 持有)—— 只用来决定「一展开就刷新列表」。 */
  historyOpen: boolean
): HistorySidebarState {
  const [historyWidth, setHistoryWidth] = useState<number>(() => {
    const n = Number(localStorage.getItem('selena:historyW'))
    return n >= 180 && n <= 420 ? n : 240
  })
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [sessionsPartial, setSessionsPartial] = useState<string | null>(null)
  const [tagFilter, setTagFilter] = useState<string | null>(null)
  const [historyDone, setHistoryDone] = useState(false)
  // 取数的 limit——「加载更多」每按一次 +30、重拉整份列表(同手机端 `listHistory` 的翻页,
  // 不是 offset 分页)。放 ref 不放 state:它只被 `loadSessions`/`loadMore` 读写,不直接
  // 驱动渲染 —— 放 state 的话 `loadSessions` 的 identity 会跟着它变,而 `historyOpen` /
  // `currentProjectId` 那几个 effect 都把 `loadSessions` 收进了依赖数组,一次「加载更多」
  // 就会被那几个 effect 重复触发,变成四五趟重复 IPC。项目切换时要归零,见下面那个 effect。
  const historyLimitRef = useRef(30)
  /** 只认最后发出去的那一次:远程项目的列表回来得慢,切走之后才到的那份是上一个项目的。 */
  const loadSeq = useRef(0)
  const loadSessions = useCallback((limitOverride?: number): void => {
    const limit = limitOverride ?? historyLimitRef.current
    const mine = ++loadSeq.current
    // ⚠️ `error` 必须落进状态、由侧栏说出口:一个空列表在屏幕上就是「暂无历史对话」,而远程
    //    项目读不到时那句话是**假的**(记录在 VM 里躺着)。见 §5.6 / B4.5。IPC 本身 reject
    //    (主进程炸了)也走同一条:总之不许静默变成"这个项目没聊过"。
    void window.api.agent
      .sessions(limit)
      .then((r) => {
        if (mine !== loadSeq.current) return
        setSessions(r.sessions)
        setSessionsError(r.error ?? null)
        setSessionsPartial(r.partial ?? null)
        // 要到的比要的少 ⇒ 磁盘上已经没有更早的了。读不到时这件事本来就答不出来,
        // 不能顺手说"没有更多了"——那会被读成"这个项目就这些"。
        setHistoryDone(!r.error && r.sessions.length < limit)
      })
      .catch((e: unknown) => {
        if (mine !== loadSeq.current) return
        setSessions([])
        setSessionsPartial(null)
        setSessionsError(e instanceof Error ? e.message : '读不到历史会话。')
        setHistoryDone(false)
      })
  }, [])

  const loadMore = useCallback((): void => {
    historyLimitRef.current += 30
    loadSessions(historyLimitRef.current)
  }, [loadSessions])

  const renameSession = useCallback((id: string, title: string): void => {
    const t = title.trim().slice(0, 80)
    if (!t) return
    // Optimistic: reflect the new title immediately, then persist in main. A user rename IS
    // a real title, so flag it — the reconcile effect adopts it onto the open tab, and the
    // sidebar's tab-title overlay leaves it untouched (never clobbered by the tab placeholder).
    setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title: t, realTitle: true } : s)))
    void window.api.agent.renameSession(id, t).catch(() => {})
  }, [])

  const retagSession = useCallback((id: string, tags: string[]): void => {
    setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, tags } : s)))
    void window.api.agent.retagSession(id, tags).catch(() => {})
  }, [])

  const deleteSession = useCallback(
    (id: string): void => {
      setSessions((prev) => prev.filter((s) => s.id !== id))
      // ⚠️ 乐观删除必须能**收回来**:记录在跑这段会话的机器上,节点够不着时那个文件还在。
      //    原来这里把失败整个吞掉 ⇒ 侧栏那条消失、下次刷新又回来,而人以为自己删掉了。
      void window.api.agent
        .deleteSession(id)
        .then((r) => {
          if (r.ok) return
          setSessionsError(r.error ?? '这段历史没能删掉。')
          loadSessions() // 把那条放回去 —— 它还在
        })
        .catch((e: unknown) => {
          setSessionsError(e instanceof Error ? e.message : '这段历史没能删掉。')
          loadSessions()
        })
    },
    [loadSessions]
  )

  // Filter chips reflect the tags actually present; a filter that no longer exists shows all.
  // ⚠️ 两者都 useMemo(optimization-review §4 P4):HistorySidebar 是 memo 的,这两个数组每次
  //    渲染新造一份的话,流式期间每帧都会把它击穿。
  const allTags = useMemo(() => [...new Set(sessions.flatMap((s) => s.tags))].sort(), [sessions])
  const filtered = useMemo(
    () => (tagFilter ? sessions.filter((s) => s.tags.includes(tagFilter)) : sessions),
    [sessions, tagFilter]
  )

  useEffect(() => {
    if (historyOpen) loadSessions()
  }, [historyOpen, loadSessions])
  // A new conversation acquires its session id the moment its first turn starts. Reload
  // now so it shows in history right away — but the session's JSONL may not be listable
  // at that exact instant (it's still being written), so schedule one more reload shortly
  // after to catch it, instead of waiting for the turn to finish or a manual tab switch.
  useEffect(() => {
    if (!currentSessionId) return
    loadSessions()
    const t = setTimeout(loadSessions, 1500)
    return () => clearTimeout(t)
  }, [currentSessionId, loadSessions])
  // Project switch: the session list is scoped to the current project's dir in main, so
  // re-fetch whenever the active project changes (otherwise the list keeps showing the
  // previous project's sessions). limit 也归零 —— 上一个项目「加载更多」攒出来的 limit
  // 对这个项目没有意义,留着只会让新项目一上来就多要一批用不上的行。
  useEffect(() => {
    historyLimitRef.current = 30
    loadSessions(30)
  }, [currentProjectId, loadSessions])

  /** 用键盘调的那一路(⌥M w [ ])。每按一下就落盘 —— 没有「松手」那一刻可等。 */
  const resizeHistory = useCallback((w: number): void => {
    setHistoryWidth(w)
    localStorage.setItem('selena:historyW', String(Math.round(w)))
  }, [])

  // useCallback 同上(侧栏 memo)。身份只在宽度变了时换 —— 拖动期间本来就要重渲侧栏。
  const onHistorySashDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>): void => {
      const startX = e.clientX
      const startW = historyWidth
      let w = startW
      startSashDrag(e, {
        cursor: 'col-resize',
        onMove: (ev) => {
          w = clampHistoryWidth(startW + (ev.clientX - startX))
          setHistoryWidth(w)
        },
        onEnd: () => localStorage.setItem('selena:historyW', String(Math.round(w)))
      })
    },
    [historyWidth]
  )

  return {
    historyWidth,
    resizeHistory,
    sessions: filtered,
    allSessions: sessions,
    sessionsError,
    sessionsPartial,
    allTags,
    tagFilter,
    setTagFilter,
    loadSessions,
    historyDone,
    loadMore,
    renameSession,
    retagSession,
    deleteSession,
    onHistorySashDown
  }
}
