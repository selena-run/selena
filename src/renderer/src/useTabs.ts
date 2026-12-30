// 会话标签(P3-1 从 App() 拆出来的第 4 簇)。管的是 `tabs` 这份**跨项目共用的单一扁平数组**
// 本身:开新标签 / 按 id 改一条标签 / 排序 / 切标签 / 步进标签 / 应答权限与提问,以及
// "标签集合跟当前项目保持一致"的那条纠正 effect。
//
// ⚠️ **这一簇也没有整簇搬完**,原因和 useProjects.ts 一模一样——一个 `Tab` 对象天生是好几个
// 簇的合体(`chat-types.ts` 的 `Tab`:`items`/`perms`/`asks`/`running` 是标签簇自己的字段,
// `rightTabs`/`activeRightId`/`plan` 是右侧面板簇的字段)。留在 App.tsx、没有跟着搬的:
//   · `closeTab`/`reopenTab`/`reopenClosedTab`/`restoreClosedAt`/`closedTabsRef`(⌘⇧T 的撤销
//     栈)—— 它们要把 `draftsRef`/`scrollMemoRef`(composer 簇/聊天滚动簇的状态,还没拆出来,
//     且声明在 App.tsx 里"输入区/滚动记忆"那一大片互相靠着的 ref 群里,不该为了这一簇被
//     单独摘出来搬家)存进/取出撤销栈。把它们搬进这个 hook 意味着要么这个 hook 反过来接收
//     composer 簇的两个 ref 当参数(可以做,但把"关标签"和"输入区草稿"焊在一个签名里,
//     不如等 composer 簇真正拆出来的那天一起决定它们该怎么分),要么把那两个 ref 也一起搬
//     (违反"机会主义小步,一次一簇一 PR"的纪律)。
//   · `sendTurn`/`compactMemory`/`cycleMode` —— 发消息/整理记忆/切模式,严格说只碰
//     `patchTab`+IPC,但语义上属于"发一轮消息"而不是"标签管理"。
//   · `decidePlan`/`openPlanDoc`/`restoreCheckpoint`/`forkFromHere`/`forkAndRewind`/
//     `startEdit`/`resendEdited` —— 右侧面板簇 / 回退分叉簇(P3-1 还没拆的另外两簇),
//     它们经这个 hook 拿到的 `patchTab`/`idCounter`/`resumeSessionInNewTab` 只是借用。
//   · `removeProjectFromStrip`/`closeProject`(项目管理簇,`useProjects.ts` 留在 App.tsx 的
//     那两个)—— 同时清 tabs + 右侧面板 + 编辑器驻留 + 终端,四个簇的交汇点,原地不动。
//   · 键盘快捷键 / agent-event 两个大 effect —— 全应用路由表,调这个 hook 返回的
//     `newTab`/`selectTab`/… 但本体不属于任何一簇。
//
// `patchTab`(以及它依赖的 `setTabs`)**跟着这一簇走并对外导出**——它是"按 id 改一条标签"
// 这件事本身,天然属于标签簇,右侧面板簇/回退分叉簇/`closeTab` 只是***借用***这个返回值,
// 不因为借用就该把 `patchTab` 挪去别处或者反过来让这个 hook 依赖它们。
//
// ⚠️ **调用位置**:App.tsx 里这个 hook必须在 `useProjects()` 之后调用(需要它返回的 `pid`),
// 但很早就有代码要读 `activeId`/`tabs`(比如跳转栈采集)——所以 App.tsx
// 把 `useProjects()`(连同它依赖的 `harnesses`/`harnessCaps`)挪到了 `App()` 函数体最前面,
// 见那边的调用点注释。

import { useEffect, useRef, useState } from 'react'
import type { AgentAnswer, AgentQuestion, PermissionDecision, PermissionRequest } from '../../shared/agent'
import type { TabPast } from '../../shared/api/agent'
import type { Project } from '../../shared/project'
import type { TabStep } from '../../shared/store'
import { emptyTab, transcriptToChatItems } from './chat-log'
import type { ChatItem, Tab } from './chat-types'
import { fillTints } from './tab-tint'
import { focusSoon } from './ui-shared'

export interface UseTabsResult {
  tabs: Tab[]
  setTabs: React.Dispatch<React.SetStateAction<Tab[]>>
  activeId: string
  setActiveId: React.Dispatch<React.SetStateAction<string>>
  /** 聊天条目 id 计数器——全局唯一,重启后要推过已恢复的最大 id(见 App.tsx 的 hydrate effect)。 */
  idCounter: React.RefObject<number>
  /** `tab-N` 这个 id 本身的计数器,和 `idCounter` 是两件不同的事,不要混用。 */
  tabSeq: React.RefObject<number>
  /** 按 id 改一条标签——右侧面板簇/回退分叉簇/App.tsx 的 `closeTab` 也借用它,见文件头注释。 */
  patchTab: (id: string, fn: (t: Tab) => Tab) => void
  reorderTabsForProject: (projectId: string, orderedIds: readonly string[]) => void
  newTab: () => void
  /** `sessionId: null` = 开一个**空白**标签(仍按 `inherit` 继承设置),见函数本体注释。 */
  resumeSessionInNewTab: (
    sessionId: string | null,
    title: string,
    opts?: {
      inherit?: string
      after?: (tabId: string) => void
    }
  ) => void
  /** 手机上接回来的历史会话落成标签后,把旧记录补在最前面(见函数本体注释)。 */
  loadTabPast: (tabId: string, projectId: string, past: TabPast) => void
  selectTab: (oneBased: number) => void
  stepTab: (step: TabStep, n?: number) => void
  answer: (
    tabId: string,
    requests: readonly PermissionRequest[],
    behavior: 'allow' | 'allow-always' | 'allow-all' | 'allow-persist' | 'deny',
    message?: string
  ) => void
  answerQuestion: (tabId: string, question: AgentQuestion, reply: AgentAnswer) => void
}

/**
 * 会话标签管理。`pid`/`projects` 是当前项目 id + 项目注册表(来自 `useProjects()`,只读——
 * 项目管理和标签管理是两个簇,这里不反过来碰项目状态本身)。
 */
export function useTabs(pid: string, projects: readonly Project[]): UseTabsResult {
  const tabSeq = useRef(1)
  const idCounter = useRef(1)
  const [tabs, setTabs] = useState<Tab[]>(() => fillTints([emptyTab('tab-1')]))
  const [activeId, setActiveId] = useState('tab-1')

  // 这个 hook 自己的"最新值"镜像——只服务本文件内部那几个会被**注册一次**的调用点读取,
  // 免于陈旧闭包(参见 App.tsx 顶层那份 `stateRef`,道理完全一样)。
  const liveRef = useRef({ tabs, activeId, pid })
  liveRef.current = { tabs, activeId, pid }

  const patchTab = (id: string, fn: (t: Tab) => Tab): void =>
    setTabs((prev) => prev.map((t) => (t.id === id ? fn(t) : t)))

  // 空白标签那一支的 `after`:要等新标签**提交进 state 之后**再跑。`sendTurn(…, intoTabId)` 是从
  // App 的 stateRef 里按 id 现找标签的,而 stateRef 在 App 渲染时才更新 —— 同步调过去找不到,
  // 那句话就静默地没发出去。effect 跑在提交之后,那时 stateRef 已经是新的了。
  const pendingAfter = useRef<{ id: string; fn: (tabId: string) => void }[]>([])
  useEffect(() => {
    if (pendingAfter.current.length === 0) return
    const ready = pendingAfter.current.filter((p) => tabs.some((t) => t.id === p.id))
    if (ready.length === 0) return
    pendingAfter.current = pendingAfter.current.filter((p) => !ready.includes(p))
    for (const p of ready) p.fn(p.id)
  }, [tabs])

  /** 会话标签拖拽排序:`tabs` 是**跨项目共用的单一扁平数组**,不能像 ChatTabbar 收到的
   *  `visibleTabs` 那样直接整体替换 —— 要把这个项目占的那些槽位原地换成新顺序,其他项目的
   *  标签一个字节都不能动(它们不在这次拖拽的可见范围里)。`orderedIds` 和这个项目现有的
   *  标签对不上(理论不该发生)就整体放弃,不能吞会话。 */
  const reorderTabsForProject = (projectId: string, orderedIds: readonly string[]): void => {
    setTabs((prev) => {
      const mine = new Map(prev.filter((t) => t.projectId === projectId).map((t) => [t.id, t]))
      const queue = orderedIds.map((id) => mine.get(id)).filter((t): t is Tab => !!t)
      if (queue.length !== mine.size) return prev
      let i = 0
      return prev.map((t) => (t.projectId === projectId ? queue[i++] : t))
    })
  }

  function newTab(): void {
    const id = `tab-${(tabSeq.current += 1)}`
    // New conversations belong to the current project.
    setTabs((prev) => fillTints([...prev, emptyTab(id, liveRef.current.pid)]))
    setActiveId(id)
  }

  /** Open a NEW tab that resumes a past session (history browser「继续」). The stored
   *  sessionId makes the tab's first turn pass resume=<id> (restores the AI context);
   *  we ALSO load the past transcript and render it, so the user SEES the prior
   *  conversation instead of a blank tab. */
  function resumeSessionInNewTab(
    sessionId: string | null,
    title: string,
    opts: {
      /** 从这条会话继承模型/档位/模式(分叉、改写重发都该延续原对话的设置)。 */
      inherit?: string
      /** 历史**载完之后**才跑 —— 载入那一步是整片替换 items 的,早一步追加的东西会被抹掉。 */
      after?: (tabId: string) => void
    } = {}
  ): void {
    const id = `tab-${(tabSeq.current += 1)}`
    const base = emptyTab(id, liveRef.current.pid)
    // 分支/改写出来的标签延续原对话的模型与档位。不继承的话它静默掉回默认档 ——
    // 「同一个问题重问一遍,答得却不一样」是最难自己看出来的那种坏。
    const src = opts.inherit ? liveRef.current.tabs.find((x) => x.id === opts.inherit) : undefined
    const t = src ? { ...base, model: src.model, effort: src.effort, mode: src.mode, projectId: src.projectId, ...(src.fast ? { fast: true } : {}) } : base
    // `null`:✎ 改写的恰好是第一条提问 —— 切到它之前什么都不剩,没有可续的会话,也没有历史可载。
    //  开一个继承了设置的空白标签,`after` 照常跑(把改写后的那句问出去)。
    if (sessionId === null) {
      setTabs((prev) => fillTints([...prev, { ...t, title: title || '新对话' }]))
      setActiveId(id)
      if (opts.after) pendingAfter.current.push({ id, fn: opts.after })
      return
    }
    setTabs((prev) => fillTints([...prev, { ...t, sessionId, title: title || '继续对话', items: [pastLoadingItem()] }]))
    setActiveId(id)
    void readPast(() => window.api.agent.sessionTranscript(sessionId)).then((items) => {
      patchTab(id, (tab) => ({ ...tab, items }))
      // 历史没载进来不影响"把新问题问出去"—— 会话上下文在 SDK 那头,和这边画不画得出来无关。
      opts.after?.(id)
    })
  }

  /** `progress` = 正在做、做完就过去了 ⇒ 轨上是空心慢脉冲点。它下一刻就会被 `readPast` 的结果整条
   *  换掉,所以这里该读作"还在转",而不是一条与别的通知等重的记录。 */
  function pastLoadingItem(): ChatItem {
    return { id: idCounter.current++, kind: 'notice', level: 'info', noticeKind: 'progress', text: '正在载入这次对话的历史…' }
  }

  /** 读一段旧会话的记录,折成放进标签页的条目:开头一句说明 + 旧内容。读不到也给一句话,**不抛**。 */
  function readPast(read: () => ReturnType<typeof window.api.agent.sessionTranscript>, upTo?: number): Promise<ChatItem[]> {
    return read()
      .then((r): ChatItem[] => {
        const past = r.items ? transcriptToChatItems(r.items.slice(0, upTo), idCounter) : []
        // ⚠️ 三句话对三种情况,别再合成一句。原来只有「没找到这次对话的历史记录」,而对远程
        //    项目那句是**假的** —— 记录就在节点那台机器上躺着,只是控制面读不到(见 §5.6)。
        const intro: ChatItem = {
          id: idCounter.current++,
          kind: 'notice',
          level: r.error ? 'warn' : 'info',
          text: r.error
            ? `${r.error} 历史正文没能载入,但你可以直接继续聊 —— 会话上下文在节点那头。`
            : past.length
              ? '以下是这次对话的历史记录 —— 继续输入就能接着聊,我记得之前的内容。'
              : '没找到这次对话的历史记录,不过你可以直接继续聊,我仍保有之前的上下文。'
        }
        return [intro, ...past]
      })
      .catch((): ChatItem[] => [
        { id: idCounter.current++, kind: 'notice', level: 'info', text: '历史记录没能载入,但你可以直接继续聊。' }
      ])
  }

  /**
   * 手机上接回来的那段落成标签后,补出它的旧记录。
   *
   * 和上面不同,这条标签可能已经在跑新的一轮(手机接回来就问了一句),所以:
   *  · 只换掉自己放的那条 loading,后面的实时内容原样留着;
   *  · 只取接回来那一刻的前 `past.items` 条 —— 之后说的那些已经从实时那条路来了,再取就重复。
   */
  function loadTabPast(tabId: string, projectId: string, past: TabPast): void {
    const loading = pastLoadingItem()
    patchTab(tabId, (tab) => ({ ...tab, items: [loading, ...tab.items] }))
    void readPast(() => window.api.agent.sessionTranscript(past.sessionId, projectId), past.items).then((items) =>
      patchTab(tabId, (tab) => ({ ...tab, items: tab.items.flatMap((it) => (it.id === loading.id ? items : [it])) }))
    )
  }

  function selectTab(oneBased: number): void {
    const { tabs: cur, pid: curPid } = liveRef.current
    const visible = cur.filter((t) => t.projectId === curPid)
    if (visible.length === 0) return
    const i = Math.min(Math.max(oneBased, 1), visible.length) - 1
    setActiveId(visible[i].id)
  }

  /**
   * ⌘⇧] / ⌘⇧[ — 往右 / 往左走一格,**走到头绕回去**。
   *
   * 三处和 selectTab 不同,都不是随手写的:
   *  ① **绕回去**(取模)。它不是 clamp —— 走到最后一个还按得动,正是这条键位相对 ⌘1–9
   *    的全部价值(不然第 10 个之后的标签仍然键盘到不了)。
   *  ② **只在同项目的可见标签里走**。`visible` 的算法和 selectTab 逐字一样:标签是每项目
   *    一份的,跨项目步进等于按一下就换了工作区,那是 ⌘/ 的事。
   *  ③ 少于两个标签直接返回 —— 一个标签时"绕回自己"会白白触发一次 setActiveId,
   *    而那会让下面挂着的滚动/焦点副作用跑一遍空转。
   *
   * ⚠️ `at < 0`(当前活跃标签不在这个项目的可见列表里)时从 0 起步:那是刚切完项目、
   *    activeId 还指着上一个项目那条的瞬间。退回第一个比什么都不做好 —— 后者表现为
   *    "按了没反应",而这是本仓一直在防的那种没有报错的失效。
   *
   * `n` 是 ⌃U 的参数:一次算到位,不是走 n 下 —— 中间那几个标签不该闪过去,也不该算「看过」。
   */
  function stepTab(step: TabStep, n = 1): void {
    const { tabs: cur, pid: curPid, activeId: act } = liveRef.current
    const visible = cur.filter((t) => t.projectId === curPid)
    if (visible.length < 2) return
    const at = visible.findIndex((t) => t.id === act)
    const delta = step === 'next-tab' ? n : -n
    const len = visible.length
    const next = ((((at < 0 ? 0 : at) + delta) % len) + len) % len
    setActiveId(visible[next].id)
  }

  /**
   * ⚠️ 收 `requests` 而不是一条:B3 的「全部允许(N 项)」要一次答完一批,而分 N 次调用
   *    会做 N 次 patchTab —— 每次都基于上一次的结果,中间任何一次被 React 批处理合并掉
   *    都会漏掉一条(留下一条永远答不掉的僵尸请求)。一次过滤一整批才是原子的。
   */
  function answer(
    tabId: string,
    requests: readonly PermissionRequest[],
    behavior: 'allow' | 'allow-always' | 'allow-all' | 'allow-persist' | 'deny',
    message?: string
  ): void {
    // A denial may carry a plain-language redirect ("do this instead"); other behaviors don't.
    const decision: PermissionDecision =
      behavior === 'deny' && message?.trim() ? { behavior: 'deny', message: message.trim() } : { behavior }
    const ids = new Set(requests.map((r) => r.requestId))
    for (const id of ids) window.api.agent.respondPermission(id, decision)
    // 焦点交还输入框 —— **只在焦点本来就在卡里时**。卡一被答掉就从 DOM 上消失,焦点会掉回
    // `<body>`,那之后连 ⌥M / n / p 都是死的(它们都靠焦点在某一层里)。这不是锦上添花:
    // 用键盘答完一张卡之后整个界面对键盘失联,是最难自己看出来的那种坏。
    if (document.activeElement?.closest('.perm-inline')) focusSoon('.chat__input[data-active="true"]', 800)
    patchTab(tabId, (t) => ({ ...t, perms: t.perms.filter((p) => !ids.has(p.requestId)) }))
  }

  /**
   * 答掉一条 AskUserQuestion(选好答案或跳过)。
   *
   * 同 `answer()` 一模一样的理由(2026-08-20 一并内联化):`tabId` 是参数而不是 `activeId` ——
   * 卡从 App 顶层的单例变成了长在每条会话时间线里的东西,「这条问题属于谁」不再等于「此刻
   * 哪个标签是活跃的」。`reply` 直接收 SDK 那个 tagged union(`{kind:'answer',answers}` 或
   * `{kind:'cancel'}`),答案本身已经在 QuestionCard 里用 `answersForQuestions` 拼好了 ——
   * 这儿不用再关心"选的是哪几项、打没打自定义文字"那套细节。
   */
  function answerQuestion(tabId: string, question: AgentQuestion, reply: AgentAnswer): void {
    window.api.agent.respondQuestion(question.requestId, reply)
    if (document.activeElement?.closest('.perm-inline')) focusSoon('.chat__input[data-active="true"]', 800)
    patchTab(tabId, (t) => ({ ...t, asks: t.asks.filter((a) => a.requestId !== question.requestId) }))
  }

  /**
   * 每个项目**上次停在哪条对话**。切回来时回到那一条,而不是这个项目的第一条。
   *
   * ⚠️ 记的判据是「activeId 那个 tab 自己的 projectId」,**不是当前 pid** —— 切项目那一帧
   * pid 已经换了、activeId 还是旧项目的那条,拿 pid 记就会把旧项目的 tab 记到新项目名下
   * (表现:来回切两次之后两个项目都停在同一条上,而且看不出为什么)。
   *
   * ref 而不是 state:没有任何东西**渲染**它,它只在下面那个纠正 effect 里被读一次。
   * 也刻意**不落盘** —— 存档里那个 `activeTabId` 是全局一个(见 App.tsx 的 saveState),
   * 要做成每项目一份是一次 store 形状变更;而这条要修的是"这次会话里来回切"那个毛病。
   */
  const lastTabByProject = useRef<Record<string, string>>({})

  // Keep conversation tabs consistent with the current project: adopt legacy tabs (no
  // projectId) into the current project, ensure each project has ≥1 tab, and keep
  // activeId pointing at a visible (current-project) tab.
  useEffect(() => {
    if (!pid) return
    // 先记账再纠正:此刻的 activeId 仍是**切走前**那个项目的那一条(见上面 ref 的注释)。
    const cur = tabs.find((t) => t.id === activeId)
    if (cur?.projectId) lastTabByProject.current[cur.projectId] = cur.id
    // Only act once the registry is loaded AND `pid` is a project it knows: during a
    // project REMOVAL the id lingers for one render (projectList updates when the IPC
    // returns), and补-ing a tab for a project that is going away would mint one that is
    // then invisible and unreachable forever — while still being persisted.
    if (!projects.some((p) => p.id === pid)) return
    if (tabs.some((t) => !t.projectId)) {
      // 色签是在「无项目」那一组里分的,挂进 pid 之后要按 pid 的同伴重分(去掉旧值再 fillTints)。
      setTabs((prev) => fillTints(prev.map((t) => (t.projectId ? t : (({ tint: _, ...r }) => ({ ...r, projectId: pid }))(t)))))
      return
    }
    const visible = tabs.filter((t) => t.projectId === pid)
    if (visible.length === 0) {
      const nid = `tab-${(tabSeq.current += 1)}`
      setTabs((prev) => fillTints([...prev, emptyTab(nid, pid)]))
      setActiveId(nid)
    } else if (!visible.some((t) => t.id === activeId)) {
      // 切回这个项目 ⇒ 回到**切走前**那一条。它可能已经被关掉(或是上一次运行留下的 id),
      // 所以必须回读一遍 visible —— 落回第一条是兜底,不是常态。
      const back = lastTabByProject.current[pid]
      setActiveId(visible.some((t) => t.id === back) ? back : visible[0].id)
    }
  }, [pid, tabs, activeId, projects])

  return {
    tabs,
    setTabs,
    activeId,
    setActiveId,
    idCounter,
    tabSeq,
    patchTab,
    reorderTabsForProject,
    newTab,
    resumeSessionInNewTab,
    loadTabPast,
    selectTab,
    stepTab,
    answer,
    answerQuestion
  }
}
