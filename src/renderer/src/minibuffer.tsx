// **minibuffer** —— 「问一句话、拿一个答案」的**唯一**入口。
//
// emacs 里 minibuffer 是"很多插件的基础",不是因为它长得特别,而是因为每个功能问问题时
// 用的都是它:于是补全、历史、取消、焦点归属这四件事**只被解决了一次**。
//
// 本仓在这之前是反过来的 —— 四份互不相认的实现:
//   · magit 自己的一套提问
//   · overlays.tsx 的 `QuickOpen`
//   · command-palette.tsx
//   · 两处原生 `window.prompt`(App.tsx 的宏起名 / 重放次数)
// 于是「Esc 归谁」「翻不翻得到上次输的」「中文能不能拼音筛」各写各的,而且每加一处就多一份。
//
// ── 命令式、可 await:这才是"设施"的那个性质 ────────────────────────────────
// `const name = await readString({ prompt: '分支名' })` —— 调用方不需要持有一个
// `promptOpen` 状态、不需要写 onSubmit/onCancel 两条回调、不需要管焦点还给谁。
// 一个功能要问三句话时,那是三行顺序代码,不是三层嵌套回调。
//
// ── 比 emacs 现代的三处(他要的「更现代一些」)─────────────────────────────
// ① **候选实时排序 + 拼音**:复用 renderer/emacs/minibuffer.ts 的 rankCandidates
//    (它又复用 ⌘P 那套 rankPath + shared/pinyin.ts)。中文提示能用首字母筛。
// ② **每类提示各自的历史环**(`historyKey`),⌥P / ⌥N 翻、⌥R 搜(emacs 的 M-p / M-n / M-r),
//    而且**只在这一层生效**。没有候选的一行框里,↑ ↓ / ⌃P ⌃N 也是翻历史。
// ③ **一次性进取消链**(CANCEL_LEVEL.MINIBUFFER,最内一档),不再各写各的 Escape。
//
// ── ⚠️ 分层:transparent **和** push,两件事都要做 ─────────────────────────
// 根节点带 `data-layer-transparent`(焦点进来时**不替换**你来的那一层 —— emacs 的 M-x
// 是在你来的那个 buffer 里执行命令的),**同时** `pushLayer('minibuffer')` 往栈上**叠**
// 一层。两者缺一不可:
//   · 只有 transparent ⇒ 主进程看不见 minibuffer 层 ⇒ 问分支名时按 ⌘P 弹出文件搜索框。
//   · 只有 push ⇒ 焦点一进输入框,底座塌成 ['global'] ⇒ 你来的那层的命令全失效。
// 这个配对现在由 `useFloater({ layer: { kind: 'push', … } })` 一次给全(floater.ts),
// 不再靠谁记得两处都写 —— 上面那两行"只有一半"的坏法已经没有写法可以表达了。
//
// ── 具名边界(不是漏做)────────────────────────────────────────────────────
// **没有 `yesOrNo`。** 计划里列过,但**一个调用方都没有** —— 而一个没有调用方的分支等于一段
// 没被跑过的代码,它会在第一个真用它的人手里出问题。需要时再加,那时连着调用方一起加。
//
// 「读一个字」是 `oneChar`,不是读一记按键:⌥Z 的目标常常是汉字,得等输入法上屏。

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { shouldSwallowAltGlyph } from './alt-glyph-guard'
import { CANCEL_LEVEL } from './cancel-stack'
import { clearMessage, message, onMessage } from './echo'
import { consumeArgDigit, emacsCommandFor, runEmacsInField } from './emacs-keys'
import { useFloater } from './floater'
import { pageScreenDir, pageSpan } from './emacs-scroll'
import { listNavKey, moveActive, pageRowIndex } from './list-nav'
import { takeOptionalArg, usedArg } from './prefix-arg'
import { boundKeyLabel, eventSignature, kbRef, markHits } from './ui-shared'
import { nextGrapheme } from './emacs/word'
import {
  candidateHits,
  capRings,
  parseCount,
  pushHistory,
  rankCandidates,
  stepHistory,
  type HistoryRings,
  type ReadStringOptions
} from './emacs/minibuffer'

// ── 请求 ────────────────────────────────────────────────────────────────────

// `ReadStringOptions` 的**定义**住在 ./emacs/minibuffer(纯逻辑叶子),这儿只是把它
// 原样递出去 —— 调用方照旧 `from './minibuffer'`。搬家的理由写在那边的定义头上:
// kill-ring 这类底层模块要说清注入点的形状,但不该为此连上一条通向 React 的静态边。
export type { ReadStringOptions }

export interface ReadNumberOptions {
  prompt: string
  hint?: string
  initial?: number
  historyKey?: string
  min: number
  max: number
}

interface Request extends Required<Omit<ReadStringOptions, 'candidates' | 'historyKey' | 'meta' | 'def'>> {
  candidates: readonly string[] | null
  historyKey: string | null
  def: string | null
  meta: ((candidate: string) => string) | null
  /** 数字档:提交前过 parseCount,拿不到数就不让提交。 */
  numeric: { min: number; max: number } | null
  resolve: (v: string | null) => void
}

// ── 模块级的那一格 ──────────────────────────────────────────────────────────
//
// ⚠️ **一次只问一句**。emacs 默认也不许递归 minibuffer(`enable-recursive-minibuffers`
// 默认 nil),而这里更要紧:两条提示叠在同一条底栏上,后来的会把前一条**盖掉**,
// 于是用户打了一半的字连同那条 Promise 一起消失,调用方还在 await。
// 所以第二条请求**当场以 null 落地**并在回显区说一句 —— 拒绝是看得见的,盖掉不是。

let current: Request | null = null
const subs = new Set<() => void>()

function notify(): void {
  for (const cb of subs) cb()
}

/** 关掉当前这条并落地。**先清 current 再 resolve** —— 调用方的 `.then` 里常常紧跟着
 *  下一次提问,清晚了那一次会被自己挡掉。 */
function settle(value: string | null): void {
  const req = current
  if (!req) return
  current = null
  notify()
  req.resolve(value)
}

/** 底栏此刻开着吗 —— 给"开着就别画状态条"那类判断用。 */
export function minibufferOpen(): boolean {
  return current !== null
}

/**
 * 订阅"开着没有"。返回退订;订阅时立刻收到一次当前值。
 *
 * 唯一的消费者是 App 那条**回显区**:emacs 里 echo area 和 minibuffer 是同一条物理线,
 * 两个一起出现就是两条贴底的横条互相压着。
 */
export function onMinibufferOpen(cb: (open: boolean) => void): () => void {
  const fn = (): void => cb(current !== null)
  subs.add(fn)
  fn()
  return () => {
    subs.delete(fn)
  }
}

/** 问一句话。取消 = `null`(**不是**空串:空串是"他真的提交了空",两者要分得开)。 */
export function readString(opts: ReadStringOptions): Promise<string | null> {
  return open(opts, null)
}

/**
 * 从一批候选里选一个(emacs 的 `completing-read`)。
 *
 * 和 `readString` 是同一条路 —— 分开导出只是为了让调用处读起来是句人话
 * (「从分支列表里选一个」而不是「问一句话,顺便给点候选」)。
 */
export function completingRead(
  opts: ReadStringOptions & { candidates: readonly string[] }
): Promise<string | null> {
  return open(opts, null)
}

/** 问一个数字。收不到合法数字就不让提交(见 renderer/emacs/minibuffer.ts 的 parseCount)。 */
export async function readNumber(opts: ReadNumberOptions): Promise<number | null> {
  const v = await open(
    {
      prompt: opts.prompt,
      hint: opts.hint,
      initial: opts.initial === undefined ? '' : String(opts.initial),
      historyKey: opts.historyKey,
      okLabel: '好'
    },
    { min: opts.min, max: opts.max }
  )
  return v === null ? null : parseCount(v, opts.min, opts.max)
}

function open(
  opts: ReadStringOptions,
  numeric: { min: number; max: number } | null
): Promise<string | null> {
  if (current) {
    // 看得见的拒绝。**别静默丢掉** —— 调用方那条 await 照样会落地(null),
    // 但人得知道为什么什么都没弹出来。
    message('已经在问一句话了 —— 先把底栏那条答完或按 Esc 取消')
    return Promise.resolve(null)
  }
  return new Promise<string | null>((resolve) => {
    current = {
      prompt: opts.prompt,
      initial: opts.initial ?? '',
      hint: opts.hint ?? '',
      multiline: opts.multiline ?? false,
      okLabel: opts.okLabel ?? '好',
      candidates: (opts.oneChar ? null : opts.candidates) ?? null,
      requireMatch: opts.requireMatch ?? false,
      historyKey: opts.historyKey ?? null,
      allowEmpty: opts.allowEmpty ?? false,
      meta: opts.meta ?? null,
      def: opts.def ?? null,
      takeTop: opts.takeTop ?? false,
      multi: opts.multi ?? false,
      typed: opts.typed ?? '',
      oneChar: opts.oneChar ?? false,
      numeric,
      resolve
    }
    notify()
  })
}

// ── 历史环 ──────────────────────────────────────────────────────────────────
//
// 落 `selena-state.json`(跨窗口跨重启的用户数据),不是 localStorage —— 同 recentCommands
// 的理由。状态住模块级是因为写它的人是 `settle`(非组件),读它的人是持久化那条 effect。

let rings: HistoryRings = {}
const NO_HISTORY: readonly string[] = []
const ringSubs = new Set<(r: HistoryRings) => void>()

/** 启动时把存档里那份灌进来(App 的 hydrate 那一段调)。 */
export function loadMinibufferHistory(loaded: HistoryRings): void {
  rings = loaded
  for (const cb of ringSubs) cb(rings)
}

/** 订阅历史环的变化(App 拿它触发持久化)。返回退订;订阅时立刻收到一次当前值。 */
export function onMinibufferHistory(cb: (r: HistoryRings) => void): () => void {
  ringSubs.add(cb)
  cb(rings)
  return () => {
    ringSubs.delete(cb)
  }
}

function noteHistory(key: string, value: string): void {
  const before = rings[key] ?? []
  const after = pushHistory(before, value)
  if (after === before) return // 和上次输的一模一样 —— 不写盘
  rings = capRings({ ...rings, [key]: after })
  for (const cb of ringSubs) cb(rings)
}

/** 单测用。 */
export function resetMinibuffer(): void {
  current = null
  rings = {}
  subs.clear()
  ringSubs.clear()
}

// ── 组件 ────────────────────────────────────────────────────────────────────

/**
 * 底栏本体。**App 里挂一次就够**,平时不渲染任何东西。
 *
 * `key={…}` 那一笔很重要:一条提示答完、下一条紧接着弹出来时,组件要**整个重建** ——
 * 不然 `value` 那个 state 会带着上一条的答案进入下一条(magit 里"切分支"紧接着
 * "起个名字"就是这种连问)。
 */
export function Minibuffer(): React.JSX.Element | null {
  const [, forceRender] = useState(0)
  useEffect(() => {
    const cb = (): void => forceRender((n) => n + 1)
    subs.add(cb)
    return () => {
      subs.delete(cb)
    }
  }, [])
  const req = current
  if (!req) return null
  // 每一条提示一个新实例 —— 见上面那段。用提示语 + 预填当身份:同一条提示反复弹
  // (⌥M k n 连按两次)时不重建是**对的**,那时它本来就该是同一个框。
  return <Prompt key={`${req.prompt}::${req.initial}`} req={req} />
}

/** 提示后面补冒号;`--author=` 这种参数提示照 emacs 原样,不补。 */
const colon = (p: string): string => (p.endsWith('=') ? p : `${p}:`)

function Prompt({ req }: { req: Request }): React.JSX.Element {
  const [value, setValue] = useState(req.initial + req.typed)
  const [active, setActive] = useState(0)
  /**
   * 人**主动**在候选列表里挪过高亮了吗(↑↓ / ⌃N ⌃P)。
   *
   * ⚠️ 这个标志守的是一个**会静默改掉语义**的坑。helm 里回车取的是高亮那条,但这里的候选
   * 大多只是**建议**:magit 问「甩成哪条新分支」时给了现有分支列表,而答案通常是一个
   * **新**名字。回车无条件取高亮 = 你打了 `feat-x`,它却切去了列表里排第一的那条分支 ——
   * 一次没有任何提示的误操作,而且是对仓库的写操作。
   *
   * 所以规则是:**没挪过高亮 ⇒ 回车提交你打的字**;挪过 ⇒ 提交高亮那条。
   * 一打字就复位(你在打新东西,不是在挑)。
   */
  const pickedRef = useRef(false)
  /** 历史翻到第几条。`-1` = 还没开始翻(框里是你自己打的那版),`-2` = 默认值。见 stepHistory。 */
  const [histIdx, setHistIdx] = useState(-1)
  /** 开始翻历史之前你打的那版 —— 翻回头(⌥N 到底)要还给你。 */
  const draftRef = useRef(req.initial + req.typed)
  /**
   * ⌥R 搜历史:列表换成历史环,框里的字当筛选词。值 = 进来之前框里的字,没挑就退出时还回去;
   * null = 没在搜。挑中的**只填回框里,不提交** —— emacs 的 M-r 也是这样,而且捞出来的是旧话
   * (上回的提交说明、分支名),得先看一眼。
   */
  const [seek, setSeek] = useState<string | null>(null)
  /** 进搜历史之前翻到第几条。筛选词一打字 `histIdx` 就归 -1,不另存的话退出来再按 ⌥P,草稿会被那条旧话顶掉。 */
  const seekFromRef = useRef(-1)
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const mac = window.api?.platform === 'darwin'

  const ring = rings[req.historyKey ?? ''] ?? NO_HISTORY
  const pool = seek === null ? req.candidates : ring
  /** 多选时最后一个逗号之后才是正在打的那一段。 */
  const segAt = req.multi && seek === null ? value.lastIndexOf(',') + 1 : 0
  const query = value.slice(segAt)
  const withPick = (c: string): string => value.slice(0, segAt) + c
  const results = useMemo(
    () => (pool ? rankCandidates(query, pool) : []),
    [query, pool]
  )
  /**
   * 回显区借这一行说的那句话(`[没有更早的了]`,方括号是 emacs 的写法)。
   *
   * 这就是 2026-08-16 修掉的那个失效的另一半:App 那条 `.echobar` 在底栏开着时不画,
   * 而**这个组件自己发的四句话全都只在底栏开着时发出** —— 以前它们一句都显示不出来。
   *
   * 挂载时先 `clearMessage()`,两个理由缺一不可:
   *  ① 上文留下的那句话会作为"这条提示的反馈"出现在提示行右端 —— 误读;
   *  ② `message()` **有去重**(同一句话再发一次不通知订阅者)。上一条提示留下的
   *     「没有更早的了」还挂在模块格子里时,这一条再按 ⌥P 翻到头就**什么都不会发生** ——
   *     表现正是"按了没反应",而那是最难查的一类。
   */
  const [echo, setEcho] = useState('')
  useEffect(() => {
    clearMessage()
    return onMessage(setEcho)
  }, [])
  useEffect(() => setActive(0), [value, seek])
  useEffect(() => {
    listRef.current?.querySelector('.minibuf__row.is-active')?.scrollIntoView({ block: 'nearest' })
  }, [active, results])

  /**
   * **这一块浮层的四件事**,一次登记完(floater.ts)。
   *
   * ⚠️ `kind: 'push'` = **叠一层,而不是换一层**(见文件头那段):层栈变成
   * `[…你来的那层, minibuffer]`,`data-layer-transparent` 和 `pushLayer` 两样由它一起给。
   *
   * 顺序上它必须在焦点进输入框**之前**就叠好:主进程按最后一次上报的层栈路由,而焦点那记
   * focusin 会紧接着来。hook 内部的 effect 先于下面那个 focus effect 跑,所以这一行写在
   * 组件体靠前处不是排版偏好 —— 是 effect 顺序。
   *
   * 焦点归还走默认(开着 = true):emacs 退出 minibuffer 是回到你来的那个 buffer 的;
   * 不还的话焦点掉到 body 上,后面所有局部键位一起失灵(e2e 的 C12 抓到过同一件事)。
   * 这条底栏**卸载即结束**,所以 open 恒 true,卸载兜底就是它的正常时机。
   *
   * 不要 `front`:它铺在屏幕最下面那一行,z 序由 CSS 定死,进动态 z 序只会让它莫名沉下去。
   */
  const fl = useFloater({
    id: 'minibuffer',
    open: true,
    layer: { kind: 'push', layer: 'minibuffer' },
    // 取消链的**最内一档**。挂载 = 开着,恒返回 true。
    cancel: {
      level: CANCEL_LEVEL.MINIBUFFER,
      run: () => {
        if (seek !== null) leaveSeek()
        else settle(null)
        return true
      }
    }
  })

  // 焦点抢两次:`autoFocus` 只在提交那一帧生效,而这条底栏常常是从一块会把焦点抢回去的
  // 地方叫出来的(xterm / Monaco 在自己的 focusout 里重新 focus)。理由同 command-palette。
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    // 预填整段选中:多数时候人是要重写它(amend 的提交说明),不是在末尾续写。
    if (req.initial && !req.multi && !req.typed) el.select()
    else el.setSelectionRange(el.value.length, el.value.length)
    const id = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [req.initial, req.multi, req.typed])

  const canSubmit = useMemo(() => {
    const v = value.trim()
    if (!v && req.def !== null) return true
    if (!v && !req.allowEmpty) return false
    if (req.numeric && parseCount(value, req.numeric.min, req.numeric.max) === null) return false
    if (req.requireMatch && req.candidates && !req.candidates.includes(v)) return false
    return true
  }, [value, req])

  const submit = useCallback(() => {
    const v = !value.trim() && req.def !== null ? req.def : req.allowEmpty ? value : value.trim()
    if (!canSubmit) {
      // **说出来为什么不让提交**。什么都不做的表现是"回车没反应",而那是最难查的一类。
      message(
        req.numeric
          ? `要一个 ${req.numeric.min}–${req.numeric.max} 之间的整数`
          : req.requireMatch
            ? '要从列表里选一条'
            : '不能是空的'
      )
      return
    }
    if (req.historyKey) noteHistory(req.historyKey, v)
    settle(v)
  }, [canSubmit, req, value])

  /** 只问一个字的那种:字一落定就答完。 */
  const tookChar = (v: string): void => {
    if (req.oneChar && v) settle(v.slice(0, nextGrapheme(v, 0)))
  }

  /** 历史里没东西时那句话。null = 有。 */
  const noHistory = !req.historyKey ? '这条提示不记历史' : ring.length === 0 ? '这条提示还没有历史' : null

  /** 翻历史。`dir = +1` 往更早翻(⌥P);`n` = 翻几条,负数反着翻,不够就停在头上。 */
  const browse = (dir: 1 | -1, n = 1): void => {
    if (n === 0) return
    if (n < 0) return browse(dir === 1 ? -1 : 1, -n)
    // 第一次往回翻之前把你打的那版存下来 —— ⌥N 一路翻回来时要还给你。
    if (histIdx === -1) draftRef.current = value
    let next = histIdx
    for (let i = 0; i < n; i++) next = stepHistory(ring.length, next, dir, req.def !== null)
    if (next === histIdx) {
      message(histIdx === -2 ? '已经是最新的了' : (noHistory ?? (dir === 1 ? '没有更早的了' : '已经是最新的了')))
      return
    }
    pickedRef.current = false // 框里换了一句,之前挑的那条不算了
    setHistIdx(next)
    setValue(next === -2 ? (req.def ?? '') : next === -1 ? draftRef.current : ring[next])
  }

  /** 没挑就退出搜历史:框里的字还原。 */
  const leaveSeek = (): void => {
    pickedRef.current = false
    setValue(seek ?? '')
    setHistIdx(seekFromRef.current)
    setSeek(null)
  }

  const enterSeek = (): void => {
    if (noHistory) return message(noHistory)
    if (histIdx === -1) draftRef.current = value
    seekFromRef.current = histIdx
    pickedRef.current = false
    setSeek(value)
    // 预填的那段不是人打的,拿它筛只会筛出它自己。
    if (value === req.initial) setValue('')
  }

  /** 取这一条候选(回车或点它)。 */
  const take = (c: string): void => {
    if (seek !== null) {
      pickedRef.current = false
      setSeek(null)
      setHistIdx(ring.indexOf(c)) // ⌥P 接着从这一条往前翻
      setValue(c)
      inputRef.current?.focus() // 点的是列表里的一行,焦点在那颗按钮上
      return
    }
    const pick = withPick(c)
    if (req.historyKey) noteHistory(req.historyKey, pick)
    settle(pick)
  }

  const onKey = (e: KeyboardEvent<HTMLElement>): void => {
    // ⚠️ 一律 stopPropagation:这条底栏可能长在别的键盘界面上方(magit 的 buffer 是纯裸键的),
    //    不拦的话每一个字母都会**同时**触发一次那边的裸键。
    e.stopPropagation()
    // 组字中的键全归输入法:↑↓ 在选候选词,回车是"确认候选词"不是"提交"。
    if (e.nativeEvent.isComposing) return
    // Escape 走统一的取消链(上面那个 useCancelable),不在这儿收。
    // ⌃5 / ⌃-:后面那一记重复几次。裸数字只在已经攒着的时候才算参数,平时照旧是答案里的字。
    if (consumeArgDigit(e.nativeEvent, 'minibuffer')) {
      e.preventDefault()
      return
    }
    /** 这一记带着几。上面那一句已经把它收走了(翻屏和就地编辑的那些除外,它们自己收)。 */
    const times = usedArg()?.n ?? 1
    const kb = kbRef.current
    const sig = eventSignature(e.nativeEvent)
    const hist =
      sig && (sig === kb['minibuffer-history-prev'] ? 'prev' : sig === kb['minibuffer-history-next'] ? 'next' : null)
    if (hist && seek === null) {
      e.preventDefault()
      browse(hist === 'prev' ? 1 : -1, times)
      return
    }
    if (sig && sig === kb['minibuffer-history-search']) {
      e.preventDefault()
      if (seek === null) enterSeek()
      else leaveSeek()
      return
    }
    const nav = listNavKey(e.nativeEvent) // ↑↓ 或 ⌃N/⌃P
    if (pool) {
      // ⌃V / ⌃⇧V:翻一屏候选 —— 挪的是**高亮**,不是滚动条(2026-09-20 补)。
      //
      // 这一记键此前在这条底栏上**完全没有反应**,而且是最难查的那种没反应:上面开头那句
      // `e.stopPropagation()`(它本身是对的,理由见那段注释)连 `nativeEvent` 一起停了,
      // 于是 `emacs-scroll.ts` 挂在 window 上那道监听根本收不到;这儿自己又不接。
      // helm.tsx 的 onKey 当初踩的是同一个坑,那边补了、这边漏了。
      //
      // ⚠️ 和 helm 一样**翻高亮而不是翻滚动条**:只推 `scrollTop` 的话 `active` 原地不动,
      //    翻下去再按一记 ⌃N,高亮从第 1 条变第 2 条、上面那个 scrollIntoView 把列表拽回
      //    顶部(整段理由在 list-nav.ts 的 `pageRowIndex`)。
      const pageDir = pageScreenDir(e.nativeEvent)
      if (pageDir && listRef.current) {
        e.preventDefault()
        pickedRef.current = true // 同下面那条:翻过之后回车取的是高亮那条
        const rows = takeOptionalArg() // 带着参数是挪几行,不是几屏
        if (rows !== null) {
          setActive((i) => moveActive(i, pageDir === 1 ? 'next' : 'prev', results.length, rows))
          return
        }
        const box = listRef.current
        const tops = [...box.querySelectorAll<HTMLElement>('.minibuf__row')].map(
          (r) => r.getBoundingClientRect().top
        )
        const span = pageSpan(box)
        setActive((i) => pageRowIndex(tops, i, pageDir, span))
        return
      }
      // 正搜着历史的时候 ⌥P / ⌥N 也只能是挪高亮:列出来的就是那条历史。
      const step = nav ?? hist
      if (step) {
        e.preventDefault()
        pickedRef.current = true // 从这一刻起回车取高亮那条,见 pickedRef 上那段
        setActive((i) => moveActive(i, step, results.length, times))
        return
      }
      if (sig && (sig === kb['beginning-of-buffer'] || sig === kb['end-of-buffer'])) {
        e.preventDefault()
        pickedRef.current = true
        setActive(sig === kb['beginning-of-buffer'] ? 0 : Math.max(0, results.length - 1))
        return
      }
      // Tab = 补全到当前选中那条(emacs 的 minibuffer-complete)。补完之后框里就是那条字,
      // 所以**不**置 pickedRef —— 回车提交的正是你眼前看见的那串。
      if (e.key === 'Tab' && results[active]) {
        e.preventDefault()
        setValue(withPick(results[active]))
        setHistIdx(-1)
        return
      }
    } else if (nav && !req.multiline && !e.shiftKey && !e.metaKey && !e.altKey) {
      // 一行的框没有上下行,这两个键就是翻历史(emacs 的 next-line-or-history-element)。
      // 带修饰的 ↑ ↓ 不算:⇧↑ 选字、⌘↑ 到头是系统的。
      e.preventDefault()
      browse(nav === 'prev' ? 1 : -1, times)
      return
    }
    // 多行的提交键是 ⌘/⌃+Enter —— 提交说明的正文本来就要换行。搜历史时框里只是一行筛选词,
    // 照单行算。单行还认 ⌃J(emacs 里它和回车是同一个 exit-minibuffer)。
    const enter = e.key === 'Enter'
    if (req.multiline && seek === null ? enter && (e.metaKey || e.ctrlKey) : (enter && !e.shiftKey) || sig === 'ctrl+j') {
      e.preventDefault()
      // **挪过高亮**才取高亮那条,否则一律提交你打的字(见 pickedRef 上那段)。
      const top = req.takeTop && !canSubmit
      if ((pickedRef.current || top || seek !== null) && results[active]) return take(results[active])
      if (seek !== null) return message('没有匹配的')
      submit()
      return
    }
    // ── emacs 的单行编辑键 + ⌥ 字形收尾 ──────────────────────────────────────
    // ⚠️ 这两件事**必须写在这个 handler 里**,不能指望 window 上那道 `useAltGlyphGuard`:
    //    上面开头那记 `e.stopPropagation()` 会连 `nativeEvent.stopPropagation()` 一起做,
    //    而 React 17+ 的事件挂在**根容器**上 —— 停在这儿就再也冒不到 window。
    //    也就是说这一层是 emacs 键和字形闸的**共同尽头**,谁都替不了。
    // 这里传的层是 `minibuffer`,`layersOf` 会自己按 `text-line` 那条家谱放行该放的那几条
    // (⌃F/⌃B/⌃A/⌃E/⌥F/⌥B、⌃D、⌃T/⌥T、⌥U/⌥L/⌥C、⌃W/⌥W/⌃Y…),多行档也走同一条。
    const el = e.currentTarget
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      const cmd = emacsCommandFor(e.nativeEvent, 'minibuffer')
      if (cmd && runEmacsInField(cmd, el)) {
        e.preventDefault()
        return
      }
    }
    // 上面所有人都没接住的 ⌥ 键:吞掉合成字形(理由见 alt-glyph-guard.ts 文件头)。
    if (shouldSwallowAltGlyph(e.nativeEvent, kbRef.current)) e.preventDefault()
  }

  /**
   * 「不匹配」当场就说,不等回车。
   *
   * `requireMatch` 的老行为是**回车才拒**:你打完一整个名字、按下回车,才知道这条提示
   * 根本不收新名字。而这件事从你打第一个字起就是已知的。
   * ⚠️ 空串不算 bad —— 那是"还没开始打",不是"打错了"。
   */
  const bad = !!(
    seek === null &&
    req.requireMatch &&
    req.candidates &&
    value.trim() &&
    !req.candidates.includes(value.trim()) &&
    !(req.takeTop && results.length > 0)
  )

  /**
   * 右端那个计数(`3/17 · 共 214`)。
   *
   * emacs 那边 vertico / ivy 都在提示行上给这个数,而它回答的是一个具体问题:
   * **「我要找的那条到底在不在列表里」** —— 列表只画得下几行,滚动条的长度说不清
   * 「筛剩 3 条」和「筛剩 300 条」的差别。
   * `· 共 N` 只在**筛过**(结果 ≠ 全部)时才出现:没筛的时候那两个数一样,写两遍是噪音。
   */
  const counter = !pool
    ? ''
    : results.length === 0
      ? '没有匹配的'
      : `${active + 1}/${results.length}${
          results.length === pool.length ? '' : ` · 共 ${pool.length}`
        }`

  const histKeys = req.historyKey
    ? [
        boundKeyLabel(kbRef.current['minibuffer-history-prev'], mac),
        boundKeyLabel(kbRef.current['minibuffer-history-next'], mac),
        boundKeyLabel(kbRef.current['minibuffer-history-search'], mac)
      ]
    : null
  // 页脚只装**这一条提示真有的**那几件事。三样都没有就整条不画 —— 单行无候选无历史时
  // 底栏就是干净的两行(提示行 + 输入),这是它该有的样子。
  const hasFoot = !!(req.candidates || histKeys || req.multiline)
  const label = colon(seek === null ? req.prompt : `搜历史(${req.prompt})`)

  return (
    <div
      ref={fl.rootRef}
      className="minibuf"
      role="dialog"
      aria-label={req.prompt}
      // ⚠️ 这儿展开的是 **`data-layer-transparent`** —— 焦点进来时不替换你来的那一层
      //    (见文件头)。叠加那一半(pushLayer)由同一个 useFloater 给,两者缺一不可,
      //    现在也不再有"只写了一半"这个可能。
      {...fl.anchorProps}
    >
      {/* 有候选列表 ⇒ 高度写死(见 styles.css 的 .minibuf__box--list):候选筛少了盒子
          不许缩,不然正在打字的那一行会跟着往下窜。没候选的那一档仍是内容高。 */}
      <div className={`minibuf__box${pool ? ' minibuf__box--list' : ''}`}>
        {/* ── 提示与输入**同一行**(emacs 就是这样的:`Switch to branch: ▌`)────────
            以前是提示一行、输入一行、候选一片、页脚一行,四层约 150px。而 minibuffer 的
            全部要义是「屏幕最下面那一行」—— 它一变成一个四层的框,就不再是 mini 的了。
            ⚠️ 多行档(提交说明)不能并行:正文本来就要换行,提示只能待在上面。 */}
        {req.multiline ? (
          <>
            <div className="minibuf__line">
              <span className="minibuf__prompt">{label}</span>
              {req.hint ? <span className="minibuf__hint">{req.hint}</span> : null}
              {echo ? <span className="minibuf__echo">[{echo}]</span> : null}
            </div>
            <textarea
              ref={inputRef as React.RefObject<HTMLTextAreaElement>}
              className="minibuf__input minibuf__input--multi"
              value={value}
              spellCheck={false}
              onChange={(e) => {
                setValue(e.target.value)
                setHistIdx(-1)
                pickedRef.current = false // 在打新东西,不是在挑
              }}
              onKeyDown={onKey}
            />
          </>
        ) : (
          <>
            <div className="minibuf__line">
              <span className="minibuf__prompt">{label}</span>
              <input
                ref={inputRef as React.RefObject<HTMLInputElement>}
                className={`minibuf__input${bad ? ' is-bad' : ''}`}
                value={value}
                spellCheck={false}
                autoComplete="off"
                inputMode={req.numeric ? 'numeric' : undefined}
                onChange={(e) => {
                  setValue(e.target.value)
                  setHistIdx(-1)
                  pickedRef.current = false // 在打新东西,不是在挑
                  if (!(e.nativeEvent as InputEvent).isComposing) tookChar(e.target.value)
                }}
                // 组字上屏的那次 input 还算在组字里,要到这儿才定。
                onCompositionEnd={(e) => tookChar(e.currentTarget.value)}
                onKeyDown={onKey}
              />
              {bad ? (
                <span className="minibuf__bad">要从列表里选一条</span>
              ) : counter ? (
                <span className="minibuf__count">{counter}</span>
              ) : null}
              {/* 回显区借的那一格 —— 见上面 echo 那段。它排在最右,因为它是**一闪而过**的,
                  而计数是常驻的:会走的东西排在不走的东西外面,布局才不跳。 */}
              {echo ? <span className="minibuf__echo">[{echo}]</span> : null}
            </div>
            {req.hint ? <div className="minibuf__hint minibuf__hint--own">{req.hint}</div> : null}
          </>
        )}
        {pool ? (
          <div className="minibuf__list" ref={listRef}>
            {results.length === 0 ? (
              <div className="minibuf__empty empty-state empty-state--sm">没有匹配的</div>
            ) : (
              results.map((c, i) => (
                <button
                  key={c}
                  type="button"
                  className={`minibuf__row${i === active ? ' is-active' : ''}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => take(c)}
                >
                  {/* 命中的字加粗 —— 和 ⌘P、M-x 是同一个 markHits(见 ui-shared)。 */}
                  <span className="minibuf__cand">{markHits(c, candidateHits(query, c))}</span>
                  {req.meta && seek === null ? <span className="minibuf__meta">{req.meta(c)}</span> : null}
                </button>
              ))
            )}
          </div>
        ) : null}
        {hasFoot ? (
          <div className="minibuf__foot">
            {/* 「好」按钮**只有多行档留着**:那一档的提交键是 ⌘↩(反常识,光写键帽不够),
                而单行档的回车提交是所有输入框的通识 —— 为它摆一颗按钮,等于在告诉用户
                "这里的回车可能不管用"。 */}
            {req.multiline ? (
              <button type="button" className="btn btn--sm minibuf__ok" disabled={!canSubmit || seek !== null} onClick={submit}>
                {req.okLabel}
              </button>
            ) : null}
            <span className="minibuf__keys">
              {req.multiline ? (
                <>
                  {/* `↩︎` 带 U+FE0E:裸 U+21A9 会被回退到彩色 emoji 字体,键帽里尤其突兀。
                      详见 md-block-edit.tsx 那条注释。 */}
                  <span className="kbd kbd--wide">⌘↩︎</span> 提交
                </>
              ) : null}
              {req.candidates ? (
                <>
                  <span className="kbd">⇥</span> 补全
                </>
              ) : null}
              {histKeys ? (
                <>
                  <span className="kbd">{histKeys[0]}</span>
                  <span className="kbd">{histKeys[1]}</span> 翻历史
                  <span className="kbd">{histKeys[2]}</span> 搜历史
                </>
              ) : null}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  )
}
