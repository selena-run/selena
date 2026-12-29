// **⌘F 的那条查找栏** —— 一个输入框、`3/17`、↑↓ 走命中、Esc 收起。浏览器里那条。
//
// ── 一条栏,两块容器,两套底层机制 ──────────────────────────────────────────
// 它同时长在**对话记录**和**预览容器**上,而这两块底下完全不是一回事:
//   · 对话记录 —— 渲染层自己在 DOM 上找(find-chat.ts),战果**同步**就有;
//   · 预览容器 —— 那份文档在另一个进程里,只能请 Chromium 的 `findInPage` 去找,
//     战果**异步**从 `preview:found` 回来。
// 差别收在 `FindDriver` 这一个接口后面:`run` 返回 `null` 就表示"战果稍后到,看 `tally`"。
// 不这么收的话就是两条栏、两套键盘处理、两处 `3/17` —— 而那两处迟早会长得不一样。
//
// ── 为什么预览那条**不能**画在预览视图上面 ──────────────────────────────────
// `WebContentsView` 是原生视图,**恒画在 DOM 之上**(preview.ts 文件头)。查找栏若摆在
// `.preview-site__host` 里,它会整条被那块网页盖住 —— 而且是"元素在、看不见"的那种,
// devtools 里一切正常。所以它挂在 host **外面**、工具条下面那一行:那儿是 DOM 的地盘,
// 而且它一出现,host 变矮 ⇒ ResizeObserver ⇒ 主进程重新 setBounds,网页自己让开。
//
// ── 焦点 ────────────────────────────────────────────────────────────────────
// 打开时 `autoFocus` 把光标送进输入框。⌘F 从**原生预览视图**里按下来时,主进程那条
// `focusFirst` 已经先把键盘焦点抢回渲染层了(KEYBIND_CHANNELS 里 find-in-page 那行),
// 否则这个 autoFocus 是**静默失效**的:栏出来了,字全打进网页里。

import { useEffect, useRef, useState } from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { IconArrowDownGlyph, IconArrowUpGlyph, IconSearchGlyph, IconXGlyph } from './glyphs'
import type { FindTally } from './find-chat'
import type { FindScope } from '../../shared/store'

/**
 * 「这一屏怎么找」—— 两块容器各给一份实现,栏本身不知道底下是 DOM 还是另一个进程。
 *
 * ⚠️ `run` 是**幂等的重跑**,不是"往下走一步":每次都带着完整的 `(query, index)` 叫,
 *    驱动那头不许自己记游标。记游标的话,输入法一次组合里的连续几次调用会把游标推走,
 *    表现是"打完一个中文词,跳到了第五个命中"。
 */
export interface FindDriver {
  /**
   * 找一次,停在第 `index` 个命中上(**0 起**,允许越界 —— 环形取模由驱动自己做)。
   * `forward` 只有预览那条路用得上(Chromium 的 findNext 认方向,不认序号)。
   *
   * 返回战果;**返回 `null` = 这一路的战果是异步的**,由 `tally` 那个 prop 给。
   */
  run: (query: string, index: number, forward: boolean) => FindTally | null
  /** 收工:摘掉高亮 / 清掉页面上的选区。幂等。 */
  stop: () => void
}

interface Props {
  /** 搜的是哪一块容器。只用来写文案与 aria —— 真正的分歧全在 driver 里。 */
  scope: FindScope
  driver: FindDriver
  /** 异步回来的战果(预览容器那条路)。同步驱动传 null。 */
  tally: FindTally | null
  /**
   * 「再按一次 ⌘F」的信号 —— 变一次就把焦点抢回输入框、**并把里面的字全选**。
   *
   * 少了它的话,栏已经开着时再按 ⌘F 是**什么都不发生**(状态没变 ⇒ React 不重渲染),
   * 而浏览器里那一记是"重新开始搜一个词"。全选而不是清空:上一个词常常只差一两个字。
   */
  focusNonce: number
  onClose: () => void
}

const ZERO: FindTally = { total: 0, at: 0 }

/**
 * 打字之后隔多久才真的去找。
 *
 * 不是为了省 CPU,是为了**输入法**:打「重构」要经过 c-h-o-n-g-g-o-u 八次 change,而
 * 每一次都是一趟全量扫描 + 上百个 Range(swoop 第一版栽的就是这个,见 swoop.ts 的 ①)。
 * 120ms 比人连续击键的间隔长、比"打完一个词停下来"短 —— 停手就出结果,连打不重算。
 * ⚠️ **只有打字这条路防抖**:↑↓ 与回车必须当场响应,那是"我已经想好了"的动作。
 */
const TYPE_DEBOUNCE_MS = 120

export function FindBar({ scope, driver, tally, focusNonce, onClose }: Props): React.JSX.Element {
  const [query, setQuery] = useState('')
  /** 停在第几个命中(0 起,**可以越界** —— 取模在驱动那头做,见 FindDriver.run)。 */
  const idxRef = useRef(0)
  /** 同步驱动(对话记录)最后一次报的战果。异步那条恒为 null,由 `tally` 顶上。 */
  const [local, setLocal] = useState<FindTally | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  // driver 每次渲染都是新对象(App 里 useMemo 也拦不住 viewId 变化),放进依赖数组会让
  // 下面那个 effect 每帧重跑一次查找。同 useCancelable 里那格 ref 的理由。
  const driverRef = useRef(driver)
  driverRef.current = driver

  const go = (q: string, index: number, forward: boolean): void => {
    idxRef.current = index
    setLocal(driverRef.current.run(q, index, forward))
  }

  // 打字 → 防抖 → 从**第一个**命中重新开始(查询串变了,"接着上一个往下"没有意义)。
  //
  // ⚠️ 依赖**只有 `query`**,`go` 不进去(它每帧都是新函数,进去等于每帧重跑一次查找)。
  //    今天不用写 eslint-disable —— exhaustive-deps 追不到 `go` 这种在组件体里直接声明的
  //    函数;规则哪天变严了,这里会亮一条 warning,该做的是把 `go` 包进 useCallback,
  //    **不是**把它加进依赖数组。
  useEffect(() => {
    const t = setTimeout(() => go(query, 0, true), TYPE_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [query])

  // 收起时一定要 stop:对话那边是摘掉 CSS 高亮,预览那边是让 Chromium 清掉页面上的黄块。
  // 漏掉这一句的表现是"栏关了,页面上还黄着一片",而人会去点那块黄的看看它是什么。
  useEffect(() => {
    return () => driverRef.current.stop()
  }, [])

  // 再按一记 ⌘F:焦点回来 + 全选(见 focusNonce)。挂 nonce 而不是挂 `scope`/`query` ——
  // 那两个变的时候不该抢焦点(人可能正在预览里点东西)。
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [focusNonce])

  // Esc / ⌃G —— 走取消链,不自己挂一个 keydown(本仓那 18 处各管各的 Escape 就是这么来的)。
  // PANEL 这一档:比浮层外、比"正在跑的活儿"内 —— 权限卡开着时按 Esc 该先关卡,
  // 而查找栏开着时按 Esc 不该把她正在跑的那一轮掐掉。
  //
  // ⚠️ 第四参 `'find-bar'` 是 region 标(cancel-stack.ts 的 `promoteFocusedRegion`)——
  // 查找栏和待办详情(SUBPANEL=35 > PANEL=30)如果同时开着,没有这个标时数字表会一律先试
  // 待办详情,不管此刻焦点是不是在查找栏里。打上标之后,焦点落在 `data-focus-region="find-bar"`
  // (见下面根节点)时这一条会被优先试到。见 设计文档。
  useCancelable(
    CANCEL_LEVEL.PANEL,
    () => {
      onClose()
      return true
    },
    true,
    'find-bar'
  )

  const shown = local ?? tally ?? ZERO
  const empty = query.trim().length > 0 && shown.total === 0

  const step = (delta: number): void => {
    if (shown.total === 0) return
    go(query, idxRef.current + delta, delta >= 0)
  }

  // 文案按容器分三档。`tasks` 不会走到这儿(那一档根本不开栏,见 App 的 onFindInPage),
  // 所以只分 preview / doc / chat 三支 —— 一句"在对话里找"出现在 md 预览上,人会以为按错了。
  const hint = scope === 'preview' ? '在这个页面里找' : scope === 'doc' ? '在这份文档里找' : '在这条对话里找'

  return (
    // `data-focus-region="find-bar"` 喂给上面的 useCancelable 第四参(见那条注释)。
    <div className="findbar" role="search" aria-label={hint} data-focus-region="find-bar">
      <span className="findbar__icon" aria-hidden="true">
        <IconSearchGlyph />
      </span>
      <input
        ref={inputRef}
        className={`findbar__input${empty ? ' is-empty' : ''}`}
        type="text"
        autoFocus
        spellCheck={false}
        value={query}
        placeholder={hint}
        aria-label={hint}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          // ⏎ / ⇧⏎ = 下一个 / 上一个(浏览器惯例),⌃N/⌃P 那两记同样给上 ——
          // 手在这条栏里的时候不该为了走一个命中把手挪去方向键。
          // ⚠️ 输入法组合中的回车**不算**:那是在选候选词(同 composer 里 handleSend 那条)。
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            step(e.shiftKey ? -1 : 1)
            return
          }
          if (e.ctrlKey && (e.key === 'n' || e.key === 'p')) {
            e.preventDefault()
            step(e.key === 'n' ? 1 : -1)
          }
        }}
      />
      {/* 数字这一格**恒占位**(空查询串时是个 `·`),不然每打一个字整条栏的按钮会左右横跳。 */}
      <span className={`findbar__count${empty ? ' is-empty' : ''}`} aria-live="polite">
        {!query.trim() ? '·' : shown.total === 0 ? '没找到' : `${shown.at}/${shown.total}`}
      </span>
      {/* ⚠️⚠️ **这一格是"命中在折叠里"那一档唯一的反馈,不是装饰。**
          工具卡的 IN/OUT 裁到 214px、长提问裁到三行 —— 命中落在被裁掉那半截时,卡片本身
          常常整个就在眼前,于是**没有任何地方可滚**,按 ⏎ 走下一个时界面纹丝不动。
          用户 2026-09-04 报的「跳转下一个功能失效了」就是它。滚动那边已经尽力(落点退到
          那张卡、卡上打 data-find-folded 描一圈边),但真正把这件事说清楚的是这三个字。
          摘掉它 = 那一档退回"看起来完全没动"。分档理由见 reveal-fold.ts 的文件头。
          ⚠️ 只在真折叠时才占位(不像左边那格恒占位):它出现得不频繁,恒占位等于每条栏上
             永远留一块空白,而它一出现整条栏本来就该被注意到。 */}
      {shown.folded ? (
        <span
          className="findbar__folded"
          title="这一个在折叠起来的内容里(工具卡的输出 / 收起来的长提问)—— 卡片上的「展开全部」能看到完整内容"
        >
          在折叠里
        </span>
      ) : null}
      <button
        type="button"
        className="findbar__btn"
        title="上一个(⇧⏎)"
        aria-label="上一个"
        disabled={shown.total === 0}
        // ⚠️ mousedown 里 preventDefault:不拦的话点这颗会把焦点从输入框上抢走,
        //    于是"点两下↓再接着改词"变成"点完还得回去点一下输入框"(同 composer 那颗角标)。
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => step(-1)}
      >
        <IconArrowUpGlyph />
      </button>
      <button
        type="button"
        className="findbar__btn"
        title="下一个(⏎)"
        aria-label="下一个"
        disabled={shown.total === 0}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => step(1)}
      >
        <IconArrowDownGlyph />
      </button>
      <button
        type="button"
        className="findbar__btn findbar__btn--close"
        title="收起(Esc)"
        aria-label="收起查找"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onClose}
      >
        <IconXGlyph />
      </button>
    </div>
  )
}
