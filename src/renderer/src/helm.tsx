// **helm 面板** —— 那一层框架的界面半边。数据半边在 `renderer/emacs/helm.ts`(纪律也写在那儿)。
//
// ── 命令式、可 await,同 minibuffer ──────────────────────────────────────────
// `await openHelm({ name: '⌘P', sources: [fileSource(pid)] })` —— 调用方不持有 open 状态、
// 不写 onPick/onClose 两条回调、不管焦点还给谁。这条形态是从 minibuffer.tsx 抄来的,
// 抄得越像越好:两块面板叠在同一个位置、行为不一致的话没有任何报错。
//
// ── ⚠️ 分层:transparent **和** push,两件事都要做 ─────────────────────────
// 逐字同 minibuffer:
//   · 只有 transparent ⇒ 主进程看不见 helm 层 ⇒ 面板开着时 ⌘P 会再弹一个自己出来;
//   · 只有 push ⇒ 焦点一进输入框,活跃层栈塌成 ['global'] ⇒ 背后那层的命令全失效,
//     而"这一条能对它做什么"常常取决于你从哪儿把这块面板叫出来的。
//
// ── 高度写死,不是上限 ──────────────────────────────────────────────────────
// `.helm__box` 是 `height`,不是 `max-height`(2026-08-17 用户报的毛病)。贴底 + 按内容
// 收缩 = 每筛掉几条候选,正在打字的那一行就往下窜一截。原生 helm 不跳是因为它的窗口高度
// 写死(helm-display-buffer-height),候选不够就空着。代价是留白,买的是输入行不动。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent
} from 'react'
import { shouldSwallowAltGlyph } from './alt-glyph-guard'
import { CANCEL_LEVEL, cancelledBy } from './cancel-stack'
import { clearMessage, message, onMessage } from './echo'
import { consumeArgDigit, emacsCommandFor, isSetMarkAltKey, runEmacsInField } from './emacs-keys'
import { useFloater } from './floater'
import { pageScreenDir, pageSpan } from './emacs-scroll'
import { useIconTheme } from './icons'
import { listNavKey, moveActive, pageRowIndex } from './list-nav'
import { dropUsedArg, takeFullArg, usedArg } from './prefix-arg'
import { eventSignature, formatSignature, kbRef, markHits } from './ui-shared'
import { pushHistory, rankCandidates, stepHistory } from './emacs/minibuffer'
import {
  actionEnabled,
  actionOffReason,
  assertSource,
  flattenGroups,
  indexOfOwn,
  lineInSource,
  nextGroupStart,
  nextMarked,
  nextSourceStart,
  picksFor,
  wholePicksFor,
  type HelmAction,
  type HelmEntry,
  type HelmGroup,
  type HelmSource,
  type HelmStep
} from './emacs/helm'

/** 动作键帽。两段的(`ctrl+c ctrl+e`)一段一段画。 */
const chordLabel = (c: string, mac: boolean): string =>
  c.split(' ').map((k) => formatSignature(k, mac)).join(' ')

/** 一个源的类型参数在这一层已经无从谈起(一个会话里几个源各是各的 T)。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyHelmSource = HelmSource<any>

export interface HelmSession {
  /** 常驻在输入行最左的那个名字(「找文件」/ `M-x` / `helm-mini`)。**不是 placeholder** ——
   *  placeholder 一打字就没了,而"我现在开的是哪一块面板"在打字之后照样要答得出来。 */
  name: string
  sources: readonly AnyHelmSource[]
  /**
   * **源集合要等一趟异步的活才知道**(helm-ag:每个查询串一趟全仓搜索)。给了它,上面那个
   * `sources` 就只是"还没打字时摆的那一屏"。
   *
   * ⚠️ **它回来的源必须是同步源**:活已经在这个函数里干完了,源的 `candidates` 只是把命中
   * 还回来。让它们再各自异步一次 = 一次搜索 N 趟 IPC。
   * ⚠️ 在飞的那一份**不留旧结果**:上一次查询串的命中留在屏幕上,回车就跳到一个和你正在
   * 打的字无关的位置去了(现版 swoop 的第五条毛病)。所以搜索期间列表是空的 + 一句「正在找…」。
   */
  sourcesFor?: (q: string) => Promise<readonly AnyHelmSource[]>
  initial?: string
  /** 预填的那几个字**整段选中**:直接打字就是换掉它。预填是猜的(swoop 的光标处那个词)才给。 */
  initialSelect?: boolean
  placeholder?: string
  /**
   * 查询串还空着、一条候选都没有时画的那句话。默认「这儿什么都没有」。
   *
   * 给这个口子是因为那句默认话对 helm-ag 是**错的**:它不打字就不搜 —— 那不是"什么都没有",
   * 是"还没开始找"。两种情形长一样的话,人会以为这个项目是空的。给函数的话按查询串现问
   * (「再打一个字」和「没有匹配的」是两句话);回空串 = 用默认那句。
   */
  idleHint?: string | ((q: string) => string)
  /** 取消时(Esc / ⌃G / 点面板外)才调。执行了动作**不**调 —— 那不是取消。 */
  onCancel?: () => void
  /** 一开面板就停在这一条上({@link HelmSource.keyOf} 给的那个身份)。找不到就停第一条。 */
  initialAt?: string
  /**
   * ⌃L(以及 ←):往上走一级 —— 找文件是上一级目录,helm-ag 是把搜索目录放大一级。
   * 不给 = 这块面板没有"上一级"。给了它,→ 也跟着变成 ⇥ 那一记(原版 find-files 就是这样)。
   */
  up?: (q: string, cur: unknown) => HelmStep | null
  /**
   * 换了查询串之后停在第几条。默认第一条;swoop 要的是**离上次选中最近的那条**。
   * `last` = 换之前高亮的那条(中途筛到一条不剩也还记着),刚开面板时是 null。
   */
  settleAt?: (entries: readonly HelmEntry[], last: HelmEntry | null, q: string) => number
  /** 每次开起来(含 resume)先叫一声 —— 源自己存了东西的(找文件的目录列表)在这儿扔掉。 */
  onOpen?: () => void
  /** 这块是在**问一句话**(「要移走的这几个,对吗」),不是一次查找:⌥M r l 不恢复它。 */
  ask?: boolean
  /** 输入历史记在哪一环上。默认用 `name`;helm-ag 的名字里带目录,得另给一个定值。 */
  historyKey?: string
}

// ── 模块级的那一格 ──────────────────────────────────────────────────────────
//
// ⚠️ **一次只开一块**。理由同 minibuffer:两块面板叠在同一条底栏上,后来的把前一条盖掉,
// 于是打了一半的查询串连同那条 Promise 一起消失,调用方还在 await。第二次请求当场落地
// 并在回显区说一句 —— 拒绝是看得见的,盖掉不是。

interface Live extends HelmSession {
  resolve: (ran: boolean) => void
  /** 第几次开(React key)。同名、同初值的两块接连开时,后一块不能接着用前一块的 state。 */
  seq: number
}

let seq = 0

let current: Live | null = null
const subs = new Set<() => void>()

/**
 * 上一次开的那块(helm-resume 用)。**只在内存,不落盘。**
 *
 * 重启之后恢复一份指向已改文件的结果集,那是撒谎 —— 而这块面板最贵的就是"它列出来的
 * 东西此刻真的在那儿"。所以它活在进程里,进程没了就没了。
 */
let last: { session: HelmSession; query: string; at?: string } | null = null

/**
 * ⌥P / ⌥N 翻的输入历史,一块面板一环。**只在内存** —— 理由同上面 `last`:helm 的历史里
 * 躺着的是路径和搜索词,重启之后翻出来的多半已经不成立。
 */
const histories = new Map<string, readonly string[]>()

function notify(): void {
  for (const cb of subs) cb()
}

/**
 * 落地:卸载面板、把那条 Promise 答掉。
 *
 * `after` 是「这次落地是因为跑了一个动作」时要跑的那个动作。它**必须在 resolve 之前跑完**:
 * 调用方 `await openHelm(...)` 之后第一句话看见的世界,应该是动作已经干过活的世界。
 *
 * ⚠️ 这个顺序曾经是反的,而且**两边都不报错**:`resolve()` 同步调掉 ⇒ 调用方早就挂上去的
 *    `.then()` 排成微任务 ①,动作排成微任务 ②,FIFO ⇒ 旗子永远是"先读后写"。表现是改名
 *    预览按回车什么也不发生(confirm 恒 false,一刀都不下,也不报错)。
 */
function settle(ran: boolean, after?: () => void): void {
  const live = current
  if (!live) return
  current = null
  // 同步 notify:面板这一帧就卸载,焦点先还回"你来的那个地方" —— 下面那个微任务里动作
  // 再去抢焦点才抢得住(顺序反了的话动作抢到的焦点当场被还掉)。
  notify()
  if (!after) {
    live.resolve(ran)
    return
  }
  void Promise.resolve().then(() => {
    after()
    live.resolve(ran)
  })
}

/** 此刻开着吗 —— 给「开着就别画回显条」那类判断用(同 minibufferOpen)。 */
export function helmOpen(): boolean {
  return current !== null
}

/**
 * 订阅「开着没有」。返回退订;订阅时立刻收到一次当前值。
 *
 * ⚠️ 这不是给回显区用的,是给 App 那个 `modalUp` 用的,而那条是**必须**的:右侧预览是
 * 原生 WebContentsView,它永远画在 DOM 之上 —— 不把它请下去的话,这块贴底面板会被一块
 * 网页整个盖住,表现是"⌘P 按了没反应"。⌘P 变成 helm 之前那条判断写的是 `quickOpen != null`。
 */
export function onHelmOpen(cb: (open: boolean) => void): () => void {
  const fn = (): void => cb(current !== null)
  subs.add(fn)
  fn()
  return () => {
    subs.delete(fn)
  }
}

/**
 * 开一块 helm。落地 = 面板关掉(执行了动作、或取消)。
 *
 * 动作的结果**不从这条 Promise 回来** —— 动作自己就是干活的地方(`run` 里打开文件、
 * 把路径 @ 进对话)。让它回一个"选中的东西"就等于回到"只有一种回车"的老形态。
 *
 * 回来的只有一个布尔:**跑了动作(true)还是取消了(false)**。这一格是必须的 —— 「确认
 * 类」的单子(改名预览)要的正是"他答应了没有",而两种落地在屏幕上长得一样。调用方自己
 * 在闭包里立个旗子由动作翻起来是**错的**:旗子被读到的时机早于被翻的时机(见 settle)。
 * 拒掉(已经开着一块)也算 false —— 没人答应过任何事。
 */
export function openHelm(session: HelmSession): Promise<boolean> {
  if (current) {
    message('已经开着一块 helm 了 —— 先把它答完或按 Esc')
    return Promise.resolve(false)
  }
  for (const s of session.sources) assertSource(s)
  return new Promise<boolean>((resolve) => {
    current = { ...session, resolve, seq: ++seq }
    if (!session.ask) last = { session, query: session.initial ?? '' }
    session.onOpen?.()
    notify()
  })
}

/**
 * helm-resume:把上一块原样开回来(查询串和选中的那一条一起)。
 *
 * ⚠️ 它重新问一遍候选,而不是把上次那份结果缓存着摆出来 —— 上次那份可能已经不对了
 * (文件被删、命令因为层栈变了不再可执行)。resume 恢复的是**你打到一半的那次搜索**,
 * 不是那次搜索的结果。
 */
export function resumeHelm(): Promise<boolean> {
  if (!last) {
    message('还没有可恢复的 helm')
    return Promise.resolve(false)
  }
  return openHelm({ ...last.session, initial: last.query, initialSelect: false, initialAt: last.at })
}

/**
 * 此刻这块面板的**顶边**在视口的哪一行(没开着就是 `Infinity`)。
 *
 * 给「预览要让位」用:面板贴着窗口下缘、遮住正文下半截,所以预览要把命中送到
 * **面板上方那块**的正中,而不是滚动容器的正中(那个点在面板底下 —— 表现就是
 * 「选中了,原文没动」,现版 swoop 最致命的那条毛病)。
 *
 * ⚠️ 每次预览**现问一次**,不缓存:面板高度是写死的,但窗口会变、缩放会变,而这个数
 * 一旦过期,错的方式是"预览悄悄偏了半屏",没有任何报错。
 */
export function helmPanelTop(): number {
  const box = document.querySelector('.helm__box')
  return box ? box.getBoundingClientRect().top : Number.POSITIVE_INFINITY
}

/** 单测用。 */
export function resetHelm(): void {
  current = null
  last = null
  histories.clear()
  subs.clear()
}

// ── 组件 ────────────────────────────────────────────────────────────────────

/** App 里挂一次就够,平时不渲染任何东西(同 `<Minibuffer />`)。 */
export function Helm(): React.JSX.Element | null {
  const [, force] = useState(0)
  useEffect(() => {
    const cb = (): void => force((n) => n + 1)
    subs.add(cb)
    return () => {
      subs.delete(cb)
    }
  }, [])
  const live = current
  if (!live) return null
  // 每次开一个新实例 —— 上一次的查询串 / 标记不能漏进下一次。
  return <Panel key={live.seq} live={live} />
}

/**
 * 这一记是不是「某组修饰键 + 某个字母」。`mods` 用 `C`(⌃)`M`(⌥)`S`(⇧)拼,**精确匹配** ——
 * ⌘ 恒不许在场(⌘Z 是撤销,不是动作菜单)。
 *
 * ⚠️ 认 `code` 也认 `key`:mac 上 ⌥ + 字母的 `key` 是合成出来的字形(⌥O → `ø`),只认 key
 *    就永远匹配不上;只认 code 则换一种键盘布局就错位。
 */
function chord(ev: globalThis.KeyboardEvent, mods: string, letter: string): boolean {
  return (
    !ev.metaKey &&
    ev.ctrlKey === mods.includes('C') &&
    ev.altKey === mods.includes('M') &&
    ev.shiftKey === mods.includes('S') &&
    (ev.code === `Key${letter.toUpperCase()}` || ev.key.toLowerCase() === letter)
  )
}

/** 只认物理键的那几记:⌥⇧, 首条、⌥⇧. 末条、⌥⇧9 / ⌥⇧0 上下一个已标记的。 */
function metaShift(ev: globalThis.KeyboardEvent, code: string): boolean {
  return ev.altKey && ev.shiftKey && !ev.ctrlKey && !ev.metaKey && ev.code === code
}

/**
 * 候选多过这个数就只画看得见的那一段(swoop 空着时列的是整条对话,动辄几千行)。
 * 少的时候一律全画:列宽是按画出来的行算的,开了窗口滚动时列边会微微地动。
 */
const WINDOW_OVER = 400
/** 窗口上下各多画几行。也顺带盖住分组抬头带来的几行误差。 */
const OVERSCAN = 40
/** 窗口起点按这个步子取整 —— 不取整的话滚一个像素就重画一次。 */
const WIN_STEP = 20

function Panel({ live }: { live: Live }): React.JSX.Element {
  const { name, sources } = live
  const [q, setQ] = useState(live.initial ?? '')
  const [active, setActive] = useState(0)
  const [marks, setMarks] = useState<ReadonlySet<string>>(() => new Set())
  /** `list` = 在挑候选;`actions` = 按过 ⌃Z,列表整块换成了这一条的动作。 */
  const [mode, setMode] = useState<'list' | 'actions'>('list')
  /** 动作态里输入框里的字。和 `q` 分开存 —— 退回候选时查询串要原样在那儿。 */
  const [aq, setAq] = useState('')
  const [actionAt, setActionAt] = useState(0)
  /** 默认折着的那些源(foldByDefault)此刻被人展开了吗。⌃⌥E 翻这个。 */
  const [unfolded, setUnfolded] = useState(false)
  /** ⌃C ⌃F 翻过没有。null = 没翻过,听源自己的 `followAuto`。 */
  const [followOn, setFollowOn] = useState<boolean | null>(null)
  const [echo, setEcho] = useState('')

  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const iconTheme = useIconTheme()

  // ── 候选 ────────────────────────────────────────────────────────────────
  //
  // 同步源当场出结果,异步源先画「正在找…」。`token` 守的是**回来晚了的那一份**:
  // 打字快的时候第 2 个字的结果可能比第 1 个字先回来,不认 token 就会把旧的盖上去。
  const [groups, setGroups] = useState<readonly HelmGroup[]>([])
  /** 源集合本身正在算(只有 `sourcesFor` 那种会话才会为真)—— 空列表画的是「正在找…」
   *  而不是「没有匹配的」。两句话差着一个"要不要再等等"。 */
  const [searching, setSearching] = useState(false)
  const tokenRef = useRef(0)
  const sourcesFor = live.sourcesFor

  /** 折叠是**画的时候**决定的,不写进 groups —— 不然 ⌃⌥E 要去改那份异步回来的东西。 */
  const fold = useCallback(
    (gs: readonly HelmGroup[], open: boolean): HelmGroup[] =>
      gs.map((g) => ({ ...g, folded: !!g.source.foldByDefault && !open })),
    []
  )
  const shown = useMemo(() => fold(groups, unfolded), [fold, groups, unfolded])
  const entries = useMemo(() => flattenGroups(shown), [shown])
  const total = useMemo(() => shown.reduce((n, g) => n + g.items.length, 0), [shown])
  const hasFoldable = useMemo(() => shown.some((g) => g.source.foldByDefault), [shown])
  const cur = entries[active] as HelmEntry | undefined

  // ── 高亮停在哪一条 ──────────────────────────────────────────────────────
  //
  // ⚠️ 位置**和候选在同一次提交里定下来**。分两步(先落第一条、再挪过去)的话,swoop 会先
  //    把原文滚到第一条再滚回来 —— 每打一个字正文就闪一下。
  const groupsRef = useRef<readonly HelmGroup[]>([])
  const unfoldedRef = useRef(false)
  /** 此刻高亮的那条(每次渲染刷新)。异步源回来晚了、展开折叠时按它的身份找回原位。 */
  const curRef = useRef<HelmEntry | undefined>(undefined)
  curRef.current = cur
  /** 最后一次真的高亮过的那条。中途筛到一条不剩也不清 —— settleAt 要拿它量远近。 */
  const lastCurRef = useRef<HelmEntry | null>(null)
  if (cur) lastCurRef.current = cur
  /** 换完查询串要停的那条(源内身份)。找到为止;源都回齐了还没有就作废。 */
  const wantRef = useRef<string | null>(live.initialAt ?? null)
  /** 这一轮里人自己挪过高亮没有。挪过就跟着那条走,没挪过才按规则停。 */
  const movedRef = useRef(false)
  /** 换查询串那一刻的「上一条」。整轮用同一份 —— 这一轮自己停过的位置不能反过来当依据。 */
  const baseRef = useRef<HelmEntry | null>(null)
  const settleAt = live.settleAt

  const commit = useCallback(
    (next: readonly HelmGroup[], forQ: string): void => {
      groupsRef.current = next
      const es = flattenGroups(fold(next, unfoldedRef.current))
      const at = ((): number => {
        if (movedRef.current && curRef.current) {
          const key = curRef.current.key
          const i = es.findIndex((e) => e.key === key)
          if (i >= 0) return i
        }
        if (wantRef.current !== null) {
          const i = indexOfOwn(es, wantRef.current)
          if (i >= 0 || next.every((g) => !g.pending)) wantRef.current = null
          if (i >= 0) {
            movedRef.current = true // 停准了 —— 后面晚到的源不许再把它挤走
            return i
          }
        }
        return settleAt ? settleAt(es, baseRef.current, forQ) : 0
      })()
      const to = Math.max(0, Math.min(at, es.length - 1))
      // 两个异步源常在同一拍里先后回来,中间没有渲染 —— 不在这儿记下,第二次提交就不知道
      // 第一次停在哪,又落回第一条。
      curRef.current = es[to]
      setGroups(next)
      setActive(to)
    },
    [fold, settleAt]
  )

  useEffect(() => {
    const token = ++tokenRef.current
    movedRef.current = false
    baseRef.current = lastCurRef.current
    // 源集合要等一趟异步的活(helm-ag)。它回来的源一律当同步源用 —— 活在 sourcesFor 里就
    // 干完了(见 HelmSession.sourcesFor)。**在飞期间列表清空**:留着上一个查询串的命中,
    // 回车会跳到一个和正在打的字无关的位置去。
    if (sourcesFor) {
      setSearching(true)
      setGroups([])
      void sourcesFor(q)
        .then((srcs) => {
          if (tokenRef.current !== token) return
          for (const s of srcs) assertSource(s)
          commit(
            srcs.map((s) => {
              const r = s.candidates(q)
              // 这里**不**兜底成 Promise:回来的源必须是同步的,是就是不是就当场看得见。
              const items = r instanceof Promise ? [] : r
              return { source: s, items, pending: false, overflow: s.overflow }
            }),
            q
          )
          setSearching(false)
        })
        .catch(() => {
          if (tokenRef.current !== token) return
          setGroups([])
          setSearching(false)
        })
      return
    }
    const base: HelmGroup[] = sources.map((s) => ({ source: s, items: [], pending: true }))
    const late = (i: number, g: Partial<HelmGroup>): void => {
      if (tokenRef.current !== token) return
      commit(
        groupsRef.current.map((x, j) => (j === i ? { ...x, ...g, pending: false } : x)),
        q
      )
    }
    sources.forEach((s, i) => {
      let r: readonly unknown[] | Promise<readonly unknown[]>
      try {
        r = s.candidates(q)
      } catch {
        // 一个源炸了不该把整块面板炸掉 —— 它空着,别的源照常。
        base[i] = { source: s, items: [], pending: false }
        return
      }
      // `overflow` 在**调完 candidates 的当下**抄一份(见 HelmSource.overflow):它是源写在
      // 自己身上的可变字段,晚一拍读就会被下一个查询串的那次调用覆盖掉。
      if (r instanceof Promise) {
        void r.then((items) => late(i, { items, overflow: s.overflow })).catch(() => late(i, { items: [] }))
      } else {
        base[i] = { source: s, items: r, pending: false, overflow: s.overflow }
      }
    })
    commit(base, q)
  }, [q, sources, sourcesFor, commit])

  /** 人自己把高亮挪走(键盘或鼠标)。 */
  const go = useCallback((i: number | ((at: number) => number)): void => {
    movedRef.current = true
    setActive(i)
  }, [])

  // ── 长列表只画看得见的那一段 ────────────────────────────────────────────
  const windowed = mode === 'list' && entries.length > WINDOW_OVER
  /** 窗口起点(第几条),按 WIN_STEP 取整。 */
  const [winTop, setWinTop] = useState(0)
  /** 一行多高。画出来第一行就量,量之前先猜一个。 */
  const rowH = useRef(28)
  /** 高亮那条刚才不在窗口里:窗口已经挪过去了,等它画出来再精确滚到位。 */
  const reveal = useRef(false)
  const viewRows = Math.ceil((listRef.current?.clientHeight ?? 600) / rowH.current)
  const from = windowed ? Math.max(0, winTop - OVERSCAN) : 0
  const to = windowed ? Math.min(entries.length, winTop + viewRows + OVERSCAN + WIN_STEP) : entries.length

  const syncWindow = (): void => {
    const box = listRef.current
    if (!box || !windowed) return
    const first = Math.floor(box.scrollTop / rowH.current)
    setWinTop(Math.floor(first / WIN_STEP) * WIN_STEP)
  }

  useLayoutEffect(() => {
    const box = listRef.current
    if (!box) return
    const h = box.querySelector<HTMLElement>('.helm__row')?.offsetHeight
    if (h) rowH.current = h
    // 两种模式各有各的行类名 —— ⌃V 也翻动作的高亮,不认的话就是"高亮跑出屏幕外"。
    const el = box.querySelector('.helm__row.is-active, .helm__act.is-active')
    if (el) {
      reveal.current = false
      el.scrollIntoView({ block: 'nearest' })
      return
    }
    if (!windowed) return
    // 高亮那条没画出来:先把滚动条大致推过去(窗口跟着挪),下一次渲染再对准。
    reveal.current = true
    const at = Math.max(0, active - Math.floor(viewRows / 2))
    box.scrollTop = at * rowH.current
    setWinTop(Math.floor(at / WIN_STEP) * WIN_STEP)
    // `viewRows` 只在真要挪窗口时读一次,不该因为窗口高度变了就把视口拽回高亮那条。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, actionAt, entries, mode, windowed])
  useLayoutEffect(() => {
    if (!reveal.current) return
    reveal.current = false
    listRef.current?.querySelector('.helm__row.is-active')?.scrollIntoView({ block: 'center' })
  }, [winTop])

  // ── follow(看一眼不关)────────────────────────────────────────────────
  // 只有声明了 followAuto 的源才自动跟:swoop **要**(选哪条原文就滚到哪条,那是它存在
  // 的理由),找文件**不能**(上下走一遍等于把十个文件依次打开)。⌃C ⌃F 可以当场翻过来。
  useEffect(() => {
    if (!cur) return
    const s = shown[cur.si]?.source
    if (s?.follow && (followOn ?? !!s.followAuto)) s.follow(cur.item)
  }, [cur, shown, followOn])

  // ── 回显 ────────────────────────────────────────────────────────────────
  // 挂载先清一次:上文留下的那句话会被读成"这块面板的反馈",而 message() 有去重 ——
  // 同一句话还挂在模块格子里时再发一次是**静默无事发生**。理由逐字同 minibuffer。
  useEffect(() => {
    clearMessage()
    return onMessage(setEcho)
  }, [])

  /** 按过 ⌃C、在等第二记。 */
  const ctrlC = useRef(false)

  /**
   * 关掉。`cancelled` = 是取消,不是执行完动作 —— 只有取消才回调 onCancel(还原滚动那类)。
   * `after` = 这次是因为跑动作而关的,那个动作本身(由 settle 排在 resolve 前面跑)。
   */
  const close = useCallback(
    (cancelled: boolean, after?: () => void): void => {
      if (last && !live.ask) {
        last.query = q
        const c = curRef.current
        const s = c && groupsRef.current[c.si]?.source
        last.at = c && s ? s.keyOf(c.item) : undefined
      }
      if (cancelled) live.onCancel?.()
      settle(!cancelled, after)
    },
    [live, q]
  )

  /**
   * **这一块浮层的四件事**,一次登记完(floater.ts)。
   *
   * ⚠️ `kind: 'push'` = **叠一层,不换一层**:`data-layer-transparent` 和 `pushLayer('helm')`
   * 两样一起给。顺序上必须在焦点进输入框**之前**叠好(主进程按最后一次上报的层栈路由,
   * 而 focusin 紧接着就来),所以这一行写在下面那个 focus effect 前面 —— 也正是为了这个,
   * `close` 被提到了这里而不是留在下面。
   *
   * 焦点归还走默认:不还的话焦点掉到 body 上,后面所有局部键位一起失灵。这块面板卸载即
   * 结束、没有退场动画,所以 `open` 恒 true,卸载兜底就是它的正常时机。
   */
  const fl = useFloater({
    id: 'helm',
    open: true,
    layer: { kind: 'push', layer: 'helm' },
    // ⌃G 照原版:动作菜单里也是**整块关掉**。Esc 在 Emacs 里不是取消键,这里留着"退一步"
    // 的手感 —— "我刚才选的是哪一条"不该被一记 Esc 连同面板一起丢掉。
    cancel: {
      level: CANCEL_LEVEL.OVERLAY,
      run: () => {
        if (ctrlC.current) {
          ctrlC.current = false
          clearMessage()
          return true
        }
        if (mode === 'actions' && cancelledBy() !== 'bound') {
          setMode('list')
          return true
        }
        close(true)
        return true
      }
    }
  })

  // 焦点抢两次:autoFocus 只在提交那一帧生效,而这块面板常常是从会把焦点抢回去的地方
  // (xterm / Monaco 在自己的 focusout 里重新 focus)叫出来的。
  useEffect(() => {
    inputRef.current?.focus()
    if (live.initialSelect) inputRef.current?.select()
    const id = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [])

  // ── 动作 ────────────────────────────────────────────────────────────────
  const picks = useMemo(() => picksFor(entries, marks, active), [entries, marks, active])
  /** 这条动作吃哪几条 —— `whole` 的在没标记时吃整个源。 */
  const picksOf = (a: HelmAction<unknown>): readonly HelmEntry[] =>
    a.whole ? wholePicksFor(entries, marks, active) : picks
  const curSource = cur ? shown[cur.si]?.source : undefined
  const actions = (curSource?.actions ?? []) as readonly HelmAction<unknown>[]
  /** 动作菜单里筛剩的那几条,带着它原来是第几个(F1–F12 认的是原来的号,筛不筛都一样)。 */
  const actionRows = useMemo(() => {
    const all = actions.map((a, n) => ({ a, n }))
    if (!aq.trim()) return all
    return rankCandidates(aq, actions.map((a) => a.label)).flatMap((l) => all.filter((x) => x.a.label === l))
  }, [actions, aq])

  const histKey = live.historyKey ?? name
  const histAt = useRef(-1)
  const draft = useRef('')

  const run = useCallback(
    (a: HelmAction<unknown>, on: readonly HelmEntry[]): void => {
      const n = on.length
      if (!actionEnabled(a, n)) {
        // **说出来为什么不动**。什么都不做的表现是"按了没反应",最难查的一类。
        message(actionOffReason(a, n))
        return
      }
      if (n === 0) return
      const items = on.map((e) => e.item)
      histories.set(histKey, pushHistory(histories.get(histKey) ?? [], q))
      // 关掉(同步卸载)之后再跑:动作里常常要抢焦点(打开文件、聚焦输入框),而这块面板的
      // 卸载会把焦点还给"你来的那个地方" —— 顺序反了的话动作抢到的焦点当场被还掉。
      // 动作交给 settle 去排,它保证**动作跑在那条 Promise 答掉之前**。
      close(false, () => void a.run(items))
    },
    [close, histKey, q]
  )

  /** 走一步,面板不关(见 HelmStep)。 */
  const step = (s: HelmStep): void => {
    if ('say' in s) {
      // 同一句话再来一次 = 收起来。M-x 的 ⇥「显示 / 收起说明」就是这一句。
      if (echo === s.say) clearMessage()
      else message(s.say)
      return
    }
    if ('reopen' in s) {
      settle(false, s.reopen)
      return
    }
    if (s.q === q) {
      const i = s.at === undefined ? -1 : indexOfOwn(entries, s.at)
      if (i >= 0) go(i)
      return
    }
    wantRef.current = s.at ?? null
    setQ(s.q)
  }

  /** 回车 / 点一下。没标记时先问源要不要「往里走」,不要才跑第一条动作(纪律 ②)。 */
  const activate = (i: number): void => {
    const e = entries[i]
    if (!e) return
    const src = shown[e.si]?.source
    const marked = marks.size > 0 && entries.some((x) => marks.has(x.key))
    const into = marked ? null : src?.enter?.(e.item, q)
    if (into) {
      step(into)
      return
    }
    const a = src?.actions[0] as HelmAction<unknown> | undefined
    if (a) run(a, picksFor(entries, marks, i))
  }

  /** ⇥ / ⌃J:看一眼 / 走一步,面板不关。源两样都没有就回 false。 */
  const persist = (): boolean => {
    if (!cur || !curSource) return false
    const s = curSource.persist?.(cur.item, q)
    if (s) {
      step(s)
      return true
    }
    if (!curSource.follow) return false
    curSource.follow(cur.item)
    return true
  }

  const openActions = (): void => {
    setAq('')
    setActionAt(0)
    setMode('actions')
  }

  const toggleMark = (advance: boolean, n = 1): void => {
    if (!cur) return
    const s = shown[cur.si]?.source
    if (s && s.markable === false) {
      message(`「${s.title}」这一档不能标记`)
      return
    }
    // 带参数是从这一条起连着标几条(负数往上),碰上不能标的就跳过。
    const on = Array.from({ length: Math.abs(n) }, (_, k) => entries[active + (n < 0 ? -k : k)]).filter(
      (en) => en && shown[en.si]?.source.markable !== false
    )
    setMarks((prev) => {
      const next = new Set(prev)
      for (const en of on) {
        if (next.has(en.key)) next.delete(en.key)
        else next.add(en.key)
      }
      return next
    })
    // ⌃⎵ 标完自动走到下一条(helm 的 C-SPC),连标三条是三下同一个键;⌃@ 停在原地。
    if (advance) go((i) => moveActive(i, 'next', entries.length, n))
  }

  /** ⌃C 之后的第二记。 */
  const afterCtrlC = (ev: globalThis.KeyboardEvent): void => {
    const own = actions.find((a) => a.chord === `ctrl+c ${eventSignature(ev) ?? ''}`)
    if (own) {
      run(own, picksOf(own))
      return
    }
    const letter = ['f', 'y', 'k'].find((l) => chord(ev, 'C', l) || chord(ev, '', l))
    if (letter === 'f') {
      if (!curSource?.follow) {
        message('这一条没有可以跟着看的东西')
        return
      }
      const next = !(followOn ?? !!curSource.followAuto)
      setFollowOn(next)
      message(next ? '跟随:开' : '跟随:关')
      return
    }
    if (!letter || !cur || !curSource) {
      const more = actions.filter((a) => a.chord?.startsWith('ctrl+c ')).map((a) => `、${chordLabel(a.chord!, true)} ${a.label}`)
      message(`⌃C 后面接 ⌃F 跟随、⌃Y 填进输入框、⌃K 复制并退出${more.join('')}`)
      return
    }
    const text = curSource.fill?.(cur.item) ?? curSource.render(cur.item, q).main
    if (letter === 'y') {
      clearMessage()
      setQ(text)
      return
    }
    close(true)
    window.api.clipboard.writeText(text)
    message(`复制了 ${text}`)
  }

  const onKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    // 一律 stopPropagation:这块面板可能长在一块纯裸键的界面上方(magit),
    // 不拦的话每一个字母都会同时触发那边的裸键。
    e.stopPropagation()
    const ev = e.nativeEvent
    const inActions = mode === 'actions'
    // 按住修饰键那一记不算"第二记"—— ⌃C ⌃F 中间一定会有一记单独的 ⌃。
    const bareMod = ['Control', 'Shift', 'Alt', 'Meta'].includes(ev.key)

    if (ctrlC.current && !bareMod) {
      ctrlC.current = false
      e.preventDefault()
      afterCtrlC(ev)
      return
    }

    // ⌃5 / ⌃-:后面那一记重复几次。裸数字只在已经攒着的时候才算参数,平时照旧是查询里的字。
    // 剩下的这一记带着几,由 `usedArg()` 说;认不了数字的那些(翻屏、开菜单)当它没有。
    if (consumeArgDigit(ev, 'helm')) {
      e.preventDefault()
      return
    }

    // ⌃V/⌥V:翻这块列表(page-down/page-up)。**不能指望它冒泡到 window** ——
    // 上面那记 `e.stopPropagation()` 连 `nativeEvent.stopPropagation()` 一起做了,而
    // `useEmacsPaging` 挂的正是 window 上那道监听,冒不过去(同 minibuffer.tsx 的 emacs
    // 键那段是一个道理)。所以在这儿自己翻。
    //
    // 翻的是**高亮**,不是滚动条(2026-09-20 改;原先是 `pageBy(listRef)`,只推 `scrollTop`)。
    // 只推滚动条的话 `active` 原地不动,于是翻下去几屏再按一记 ⌃N,高亮从第 1 条变成第 2 条、
    // 下面那个 scrollIntoView 把视口整个拽回顶部 —— ⌃V 和 ⌃N 各记着一份"当前在哪儿"。
    //
    // ⚠️ 两种模式(候选 / 动作)**要分别判断**:容器还是同一个,但各自的高亮是两个 state,
    //    而且行的类名不同。
    const pageDir = pageScreenDir(ev)
    if (pageDir && listRef.current) {
      e.preventDefault()
      takeFullArg() // helm 翻页不认数字,但得收走,不然下一记打的数字还算参数
      const box = listRef.current
      const span = pageSpan(box)
      if (windowed) {
        // 只画了一段,量不出后面那些行的位置;行是等高的,直接按行数跨。
        const n = Math.max(1, Math.floor(span / rowH.current))
        go((i) => Math.max(0, Math.min(entries.length - 1, i + pageDir * n)))
        return
      }
      const sel = inActions ? '.helm__act' : '.helm__row'
      const tops = [...box.querySelectorAll<HTMLElement>(sel)].map((r) => r.getBoundingClientRect().top)
      if (inActions) setActionAt((i) => pageRowIndex(tops, i, pageDir, span))
      else go((i) => pageRowIndex(tops, i, pageDir, span))
      return
    }

    // F1–F12:直接执行第 N 个动作,候选态和菜单里一样(helm 的 helm-execute-selection-action-at-nth)。
    const fkey = /^F(\d{1,2})$/.exec(ev.key)
    if (fkey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
      e.preventDefault()
      const a = actions[Number(fkey[1]) - 1]
      if (a) run(a, picksOf(a))
      else message(`这一条没有第 ${fkey[1]} 个动作`)
      return
    }
    // 动作自带的组合键(⌥⇧D 删除那类),两种模式都认。
    const sig = eventSignature(ev)
    const direct = sig ? actions.find((a) => a.chord === sig) : undefined
    if (direct) {
      e.preventDefault()
      run(direct, picksOf(direct))
      return
    }
    // ⌃K:**整条清空**,不是从光标删到行尾(helm-delete-minibuffer-contents)。
    if (chord(ev, 'C', 'k')) {
      e.preventDefault()
      if (inActions) setAq('')
      else setQ('')
      return
    }

    const nav = listNavKey(ev)
    if (nav) {
      e.preventDefault()
      const by = usedArg()?.n ?? 1
      if (inActions) setActionAt((i) => moveActive(i, nav, actionRows.length, by))
      else go((i) => moveActive(i, nav, entries.length, by))
      return
    }

    if (inActions) {
      // ── 动作态 ──────────────────────────────────────────────────────────
      // 照原版:**打字是筛动作**,回车执行高亮那条。(2026-12-25 前是一记字母直接执行。)
      if (e.key === 'Enter' && !ev.isComposing) {
        e.preventDefault()
        const a = actionRows[actionAt]?.a
        if (a) run(a, picksOf(a))
        return
      }
      // 再按一次 ⌃Z 退回候选 —— 同一记键进来、同一记键出去。⇥ 也退。
      if (e.key === 'Tab' || chord(ev, 'C', 'z')) {
        e.preventDefault()
        setMode('list')
        return
      }
    } else if (onListKey(e, ev)) {
      return
    }

    // ── emacs 的单行编辑键 + ⌥ 字形收尾 ──────────────────────────────────────
    // ⚠️ 这两件事**必须写在这个 handler 里**:开头那记 `e.stopPropagation()` 会连
    //    `nativeEvent` 一起停,而 React 17+ 的事件挂在**根容器**上 —— 停在这儿就再也
    //    冒不到 window,`useAltGlyphGuard` 那道收尾闸根本见不到这些键。
    // ⚠️ 排在**所有 helm 自己的键之后**:面板自己的键位优先(⌥U 那一条就是当事人,
    //    理由写在它上面)。这里只捡没人要的那些。
    const el = e.currentTarget
    const cmd = emacsCommandFor(ev, 'helm')
    // 没选中的 ⌃W 不剪:别处那是「往回剪一个词」,而 helm 自己的 ⌃W 是另一个意思。
    // 要在这儿收下,光不接不行 —— 没人 preventDefault 的话,emacs-field-fallback 会替它剪掉。
    if (cmd === 'kill-region' && el.selectionStart === el.selectionEnd) {
      e.preventDefault()
      message('没选中,没有剪')
      return
    }
    if (cmd && runEmacsInField(cmd, el)) {
      e.preventDefault()
      return
    }
    if (shouldSwallowAltGlyph(ev, kbRef.current)) e.preventDefault()
  }

  /** 候选态自己的键。处理了就回 true。 */
  const onListKey = (e: KeyboardEvent<HTMLInputElement>, ev: globalThis.KeyboardEvent): boolean => {
    const took = (): true => {
      e.preventDefault()
      return true
    }
    // ⌃O 下一个源,⌥O(和 ⌃⇧O)上一个,两头绕回。和 ⌃N 的分工照 helm —— ⌃N 跨源边界
    // 连续走,⌃O 才是"整段跳过去"。
    const srcDir = chord(ev, 'C', 'o') ? 1 : chord(ev, 'M', 'o') || chord(ev, 'CS', 'o') ? -1 : 0
    if (srcDir) {
      go((i) => nextSourceStart(entries, i, srcDir))
      return took()
    }
    // ← / →:分段的源是上 / 下一段(helm-ag 按文件跳 —— 它也有「上一级」,但那是 ⌃L);有「上一级」
    // 的面板是上一级 / ⇥;否则是上 / 下一个源。
    // 三样都没有才留给输入框挪插入点(⌃B / ⌃F 恒是挪插入点)。
    if ((ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') && !ev.isComposing) {
      if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return false
      const dir = ev.key === 'ArrowRight' ? 1 : -1
      const by = curSource?.groupOf
      if (by) {
        go((i) => nextGroupStart(entries, i, dir, by))
        return took()
      }
      if (live.up) {
        if (dir === 1) persist()
        else goUp()
        return took()
      }
      if (srcCount < 2) return false
      go((i) => nextSourceStart(entries, i, dir))
      return took()
    }
    // ⌃L:上一级。
    if (chord(ev, 'C', 'l') && live.up) {
      goUp()
      return took()
    }
    // ⌃⌥E:展开/收起那些默认折着的源(swoop 的「工具输出」)。高亮跟着原来那条走。
    if (chord(ev, 'CM', 'e') && hasFoldable) {
      unfoldedRef.current = !unfoldedRef.current
      setUnfolded(unfoldedRef.current)
      movedRef.current = true
      commit(groupsRef.current, q)
      return took()
    }
    // ⌥⇧, / ⌥⇧.:第一条 / 最后一条(helm 的 M-< / M->)。
    if (metaShift(ev, 'Comma')) {
      go(0)
      return took()
    }
    if (metaShift(ev, 'Period')) {
      go(Math.max(0, entries.length - 1))
      return took()
    }
    // ⌃⎵ 标记并下移;⌃@ 只标记、停在原地。**不撞 set-mark**:它属于 `text` 那一档,而 helm
    // 认的父是 `text-line` —— 单行框里"选区的另一端"本来就没什么用。
    if (isSetMarkAltKey(ev)) {
      toggleMark(false)
      return took()
    }
    if (ev.ctrlKey && !ev.metaKey && !ev.altKey && (e.key === ' ' || e.code === 'Space')) {
      toggleMark(true, usedArg()?.n ?? 1)
      return took()
    }
    // ⌥⇧9 / ⌥⇧0(helm 的 M-( / M-)):上 / 下一条已标记的。
    if (metaShift(ev, 'Digit9') || metaShift(ev, 'Digit0')) {
      if (marks.size === 0) message('还没有标记过的')
      else go((i) => nextMarked(entries, marks, i, ev.code === 'Digit0' ? 1 : -1))
      return took()
    }
    // ⌥A:本源全标。
    if (chord(ev, 'M', 'a')) {
      if (!cur) return took()
      if (curSource?.markable === false) {
        message(`「${curSource.title}」这一档不能标记`)
        return took()
      }
      const si = cur.si
      setMarks((prev) => {
        const next = new Set(prev)
        for (const en of entries) if (en.si === si) next.add(en.key)
        return next
      })
      return took()
    }
    // ⚠️ ⌥U 和 `upcase-word` **真的撞了**(默认键位就是 `alt+u`),而这儿排在 emacs 键之前
    //    ⇒ **helm 自己的「全不标」赢**,在这块面板里 ⌥U 变不了大写。有意的取舍:helm 的
    //    输入框是一行查询串,把词变大写几乎没有用处。原版的键是 ⌥⇧U,两个都认。
    if (chord(ev, 'M', 'u') || chord(ev, 'MS', 'u')) {
      setMarks(new Set())
      return took()
    }
    // ⌥P / ⌥N:翻这块面板的输入历史。-1 = 你自己打的那一版,翻回来它还在。
    const hist = chord(ev, 'M', 'p') ? 1 : chord(ev, 'M', 'n') ? -1 : 0
    if (hist) {
      const ring = histories.get(histKey) ?? []
      const next = stepHistory(ring.length, histAt.current, hist)
      if (next === histAt.current) {
        message(hist === 1 ? '没有更早的了' : '已经是最新的了')
        return took()
      }
      if (histAt.current === -1) draft.current = q
      histAt.current = next
      setQ(next === -1 ? draft.current : ring[next])
      return took()
    }
    // ⌃C 是前缀(helm 的 C-c)。非 mac 上选着字时让路 —— 那是复制。
    if (chord(ev, 'C', 'c')) {
      const el = e.currentTarget
      if (window.api.platform !== 'darwin' && el.selectionStart !== el.selectionEnd) return false
      ctrlC.current = true
      message('⌃C-')
      return took()
    }
    // ⌃J:看一眼不关。没有可预览的东西就说一句 —— 别装作按了有效。
    if (chord(ev, 'C', 'j')) {
      if (!persist()) message('这一条没有可以先看一眼的东西')
      return took()
    }
    // ⌃Z:这一条还能怎么用(动作菜单)。键位照 Spacemacs —— 原版 helm 里菜单在 TAB 上,
    // Spacemacs 把 TAB 换成了"看一眼"、菜单挪到 C-z(2026-11-11 用户要的是后一套手感)。
    if (chord(ev, 'C', 'z')) {
      if (actions.length === 0) message('这一条没有可以选的动作')
      else openActions()
      return took()
    }
    // ⇥ = ⌃J(Spacemacs 的 helm-execute-persistent-action)。
    //
    // 看不了也走不动的源(历史对话、项目 …)退一步:只有一种用法就把它填进框里,多种用法
    // 就摆菜单 —— 不改成一句"没东西可看"。
    if (e.key === 'Tab') {
      if (persist()) return took()
      if (actions.length > 1) openActions()
      else if (cur && curSource) setQ(curSource.fill?.(cur.item) ?? curSource.render(cur.item, q).main)
      return took()
    }
    // IME 组合中的回车是"确认候选词",不是"就选这条"。
    if (e.key === 'Enter' && !ev.isComposing) {
      activate(active)
      return took()
    }
    return false
  }

  const goUp = (): void => {
    const s = live.up?.(q, cur?.item)
    if (s) step(s)
  }

  // ── 画 ──────────────────────────────────────────────────────────────────

  const counter = q ? `${entries.length} / 共 ${total}` : `${entries.length} 条`
  const srcCount = shown.filter((g) => g.items.length > 0).length
  const mac = window.api.platform === 'darwin'
  const idle = typeof live.idleHint === 'function' ? live.idleHint(q) : q ? '' : live.idleHint
  const peek = curSource?.persistHint ?? (curSource?.follow ? '看一眼不关' : '')

  /**
   * 鼠标真的动过没有。列表在**静止的**鼠标下面滚动时 Chromium 照样发 mousemove / mouseenter ——
   * 认了的话,⌃N 每走一步高亮都会被拽回鼠标底下那条。
   */
  const mouseAt = useRef<{ x: number; y: number } | null>(null)
  const mouseMoved = (e: ReactMouseEvent): boolean => {
    const p = mouseAt.current
    mouseAt.current = { x: e.clientX, y: e.clientY }
    return p !== null && (p.x !== e.clientX || p.y !== e.clientY)
  }

  let base = 0
  return (
    <div
      ref={fl.rootRef}
      className="helm"
      role="dialog"
      aria-modal="true"
      aria-label={name}
      // ⚠️ 这儿展开的是 **`data-layer-transparent`** —— 焦点进来时**不替换**你来的那一层。
      //    叠加那一半(pushLayer)由同一个 useFloater 给,两者缺一不可(见文件头)。
      {...fl.anchorProps}
      onMouseDown={() => close(true)}
    >
      <div className="helm__box" onMouseDown={(e) => e.stopPropagation()}>
        <div className="helm__line">
          <span className="helm__prompt">{mode === 'actions' ? '选动作' : name}</span>
          <input
            ref={inputRef}
            className="helm__input"
            type="text"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            placeholder={mode === 'actions' ? '打字筛动作' : (live.placeholder ?? '')}
            value={mode === 'actions' ? aq : q}
            onChange={(e) => {
              if (mode === 'actions') {
                setAq(e.target.value)
                setActionAt(0)
                return
              }
              histAt.current = -1
              wantRef.current = null
              setQ(e.target.value)
            }}
            onKeyDown={onKey}
          />
          {echo ? <span className="helm__echo">[{echo}]</span> : null}
          <span className="helm__count">
            {counter}
            {srcCount > 1 ? ` · ${srcCount} 源` : ''}
          </span>
        </div>

        {mode === 'actions' ? (
          <>
            {/* 你正在对哪一条(哪几条)选动作 —— 位置不动、列表整块换掉。弹二级菜单的话它会
                盖在候选上,而"我刚才选的是哪一条"必须一直看得见。 */}
            <div className="helm__actline">
              对{' '}
              <b>
                {picks.length > 1
                  ? `已标的 ${picks.length} 条`
                  : picks[0]
                    ? shown[picks[0].si]?.source.render(picks[0].item, q).main
                    : ''}
              </b>{' '}
              做什么
            </div>
            <div className="helm__list" ref={listRef}>
              {actionRows.length === 0 ? (
                <div className="helm__empty empty-state empty-state--sm">没有匹配的动作</div>
              ) : null}
              {actionRows.map(({ a, n }, i) => {
                const off = !actionEnabled(a, picksOf(a).length)
                return (
                  <button
                    key={a.key}
                    type="button"
                    className={`helm__act${i === actionAt ? ' is-active' : ''}${off ? ' is-off' : ''}`}
                    onMouseMove={(e) => {
                      if (mouseMoved(e)) setActionAt(i)
                    }}
                    onClick={() => {
                      dropUsedArg()
                      run(a, picksOf(a))
                    }}
                  >
                    <span className="ak">{n < 12 ? `F${n + 1}` : ''}</span>
                    <span className="an">{a.label}</span>
                    {/* 不成立的动作画灰**还要给理由** —— 灰着不说话的按钮是本仓一直在拆的东西。 */}
                    <span className="ad">{off ? actionOffReason(a, picksOf(a).length) : (a.hint ?? '')}</span>
                    <span className={a.chord ? 'kbd' : undefined}>
                      {a.chord ? chordLabel(a.chord, mac) : ''}
                    </span>
                  </button>
                )
              })}
            </div>
          </>
        ) : (
          <div className="helm__list" ref={listRef} onScroll={windowed ? syncWindow : undefined}>
            {entries.length === 0 && shown.every((g) => !g.pending && !(g.folded && g.items.length > 0)) ? (
              <div className="helm__empty empty-state empty-state--sm">
                {/* 「正在找…」和「没有匹配的」差着一个"要不要再等等" —— 异步源在飞的时候
                    写后者是句假话,而人看到它就不会再等了。 */}
                {idle || (searching ? '正在找…' : q ? '没有匹配的' : '这儿什么都没有')}
              </div>
            ) : (
              shown.map((g) => {
                const n = g.folded ? 0 : g.items.length
                const start = base
                base += n
                if (n === 0 && !g.pending && !(g.folded && g.items.length > 0)) return null
                // 这一源里落在窗口内的那一段;前后省掉的各垫一块等高的空白。
                const a = Math.min(Math.max(from, start), start + n)
                const b = Math.max(a, Math.min(to, start + n))
                return (
                  <div className="helm__group" key={g.source.id}>
                    {/* 源抬头。右端那个数是有用的:「文件 4」告诉你"再打一个字"还是"就这几条"。 */}
                    <div className="helm__src">
                      <span className="nm">{g.source.title}</span>
                      <span className="ln" />
                      {/* 截掉的那几条**要说出来**(见 HelmSource.overflow)—— 光画 100
                          等于说"就这些了",而那是句假话。 */}
                      <span className="n">
                        {g.pending
                          ? '正在找…'
                          : g.folded
                            ? `${g.items.length} 条,折着`
                            : g.overflow
                              ? `${n} · 还有 ${g.overflow} 条没列`
                              : n}
                      </span>
                    </div>
                    {g.folded ? <div className="helm__folded">⌃⌥E 展开</div> : null}
                    {a > start ? <div className="helm__pad" style={{ height: (a - start) * rowH.current }} /> : null}
                    {entries.slice(a, b).map((e, k) => (
                      <Row
                        key={e.key}
                        e={e}
                        on={a + k === active}
                        marked={marks.has(e.key)}
                        q={q}
                        source={g.source}
                        icon={iconTheme}
                        onMove={(ev) => {
                          if (mouseMoved(ev)) go(a + k)
                        }}
                        onPick={() => {
                          go(a + k)
                          dropUsedArg()
                          activate(a + k)
                        }}
                      />
                    ))}
                    {b < start + n ? (
                      <div className="helm__pad" style={{ height: (start + n - b) * rowH.current }} />
                    ) : null}
                  </div>
                )
              })
            )}
          </div>
        )}

        {/* 页脚。**标记态下必须把数字写出来** —— 那时回车的语义变了(对 3 条执行),
            而这块面板在标记态下唯一的安全绳就是这个数。 */}
        <div className="helm__foot">
          {/* helm 状态行的 `L3 M2`:本源里第几条、一共标了几条。 */}
          <span className="helm__lm">
            L{lineInSource(entries, active)}
            {marks.size > 0 ? ` M${marks.size}` : ''}
          </span>
          {marks.size > 0 ? (
            <span className="helm__marked">对已标的 {marks.size} 条执行</span>
          ) : null}
          <span className="kbd">⌃N</span>
          <span className="kbd">⌃P</span> 上下
          {srcCount > 1 ? (
            <>
              <span className="kbd">⌃O</span> 下一个源
            </>
          ) : null}
          {curSource?.groupOf ? (
            <>
              <span className="kbd">←</span>
              <span className="kbd">→</span> 上下一个文件
            </>
          ) : null}
          {live.up ? (
            <>
              <span className="kbd">⌃L</span> 上一级
            </>
          ) : null}
          {actions.length > 1 ? (
            <>
              <span className="kbd">⌃Z</span> 这一条还能怎么用
            </>
          ) : null}
          {curSource?.markable === false ? null : (
            <>
              <span className="kbd kbd--wide">⌃⎵</span> 标记
            </>
          )}
          <span className="helm__spacer" />
          {hasFoldable ? (
            <>
              <span className="kbd">⌃⌥E</span> {unfolded ? '折起' : '展开'}
            </>
          ) : null}
          {peek ? (
            <>
              <span className="kbd kbd--wide">⇥</span> {peek}
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/** 一行。拆出来只为让上面那段 JSX 读得动 —— 它没有自己的状态。 */
function Row({
  e,
  on,
  marked,
  q,
  source,
  icon,
  onMove,
  onPick
}: {
  e: HelmEntry
  on: boolean
  marked: boolean
  q: string
  source: AnyHelmSource
  icon: ReturnType<typeof useIconTheme>
  onMove: (ev: ReactMouseEvent) => void
  onPick: () => void
}): React.JSX.Element {
  const row = source.render(e.item, q)
  const keys = [row.key || []].flat()
  const cls = ['helm__row', on ? 'is-active' : '', marked ? 'is-marked' : ''].filter(Boolean).join(' ')
  return (
    // ⚠️ **五格恒画满**(空的也画)。少画一格 subgrid 就会把后面的列往左顶,于是
    //    「有图标的源」和「没图标的源」在同一张列表里对不齐 —— 而列对齐正是 subgrid 的
    //    全部用途。`.kbd` 那个类只在真有字时才加:空的 kbd 会画出一个空框。
    <button type="button" className={cls} title={row.title ?? row.main} onMouseMove={onMove} onClick={onPick}>
      {/* 标记槽**恒占位**(那一列恒在,只是平时透明)—— 不占位的话标一条整个列表横跳一格。 */}
      <span className="helm__mk">●</span>
      <span className="helm__icon">
        {row.icon ? (row.iconDir ? icon.folder(row.icon, false) : icon.file(row.icon)) : null}
      </span>
      <span className={row.mainProse ? 'helm__main is-prose' : 'helm__main'}>
        {markHits(row.main, row.mainHits ?? [], row.mainOffset ?? 0)}
      </span>
      <span className="helm__meta">{row.meta ? markHits(row.meta, row.metaHits ?? [], row.metaOffset ?? 0) : ''}</span>
      {/* ⚠️ `keyProse` 的行(「12 分钟前」)**不加 .kbd**,换 `is-prose` —— 那一格默认按
          键帽画,给一句中文加上就是屏幕上一个写着「12 分钟前」的按键(见 HelmRow.keyProse)。 */}
      <span className={row.keyProse && keys.length > 0 ? 'helm__key is-prose' : 'helm__key'}>
        {row.keyProse ? keys : keys.map((k) => <span className="kbd" key={k}>{k}</span>)}
      </span>
    </button>
  )
}
