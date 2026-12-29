// **焦点栈** —— 「一块浮层收起来之后,焦点回到叫它出来的那个地方」。
//
// 这不是一个新机制,是把已经各写了一遍的同一段话收到一处:helm.tsx 和 minibuffer.tsx 里
// 那两段 `cameFrom` **逐字相同**(连注释都一样),而草稿纸压根没有 —— 于是
// 「待办搜索框里打字 → ⌥M b s 开草稿纸 → Esc 收起」之后焦点掉在 body 上,层栈塌成
// `['global']`,`⌘F` 按 `findScopeFor` 的默认分支去开对话查找栏,而不是回到待办那个搜索框
// (用户 2026-09-21 报的)。少一处就是一个这样的洞,而且**没有任何报错**。
//
// ── 为什么它就是"栈",不需要一个全局数组 ─────────────────────────────────────
// 每块浮层各自记住"我出生那一刻焦点在谁身上",退场时还给他。浮层套浮层时,内层记的是
// 外层的输入框、外层记的是更底下那块面板 —— 一层层还回去,行为就是一个栈,而它天然跟着
// 组件的挂载/卸载走,不会出现"栈里留了一条永远弹不掉的记录"那种状态泄漏。
// (cancel-stack.ts 那边要真的维护一个数组,因为 Esc 是**一记外部事件**,得有人回答
//  "这一下该派给谁";而焦点归还是各自的退场动作,没有这个分发问题。)
//
// ── 与 isearch.ts 的那一份 ──────────────────────────────────────────────────
// isearch 的 `prevFocus` **不收编**:它还的是一个自己 new 出来、塞进搜索区域里的隐形
// input(输入法落脚点),生死不跟 React 组件走,而且要带 `preventScroll`。形状像,但那是
// 另一件事 —— 硬套进这个 hook 只会让两边都别扭。

import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { message } from './echo'

/** 此刻拿着焦点的那个元素(不是元素就当没有)。 */
function focusedNow(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null
}

/**
 * **焦点此刻无家可归吗** —— 「还不回原处时该不该停靠一个兜底落点」的准入条件。
 *
 * 判据是「不在任何一个还挂在文档上的实体元素身上」:掉到 `body`、或者停在一个已经被卸载的
 * 节点上(后者 `document.activeElement` 通常会读回 body,`isConnected` 那一半留着是因为
 * 不同实现/时序下两种都见过)。
 *
 * ⚠️ 反过来说,**焦点要是已经落在别的实体元素上就一律别抢** —— 和下面 `returnFocusTo` 的
 *    第二条闸是同一句话,这里只是把它单独拿出来给"还不回去时的兜底"用。没有这道闸的话,
 *    "点浮层外面把它关掉"会变成"光标被拽进清单里"。
 */
export function focusHomeless(): boolean {
  const el = document.activeElement
  return !(el instanceof HTMLElement && el !== document.body && el.isConnected)
}

/**
 * 把焦点还给 `back`。返回真的还了没有。
 *
 * 两条闸,缺一条都会出事:
 *
 * ① **`back` 还在文档里吗** —— 这段时间那块面板可能已经被卸载了(切项目、关面板)。
 *    对着游离节点 `focus()` 是**静默无效**的,表现是焦点掉在 body 上,和没还一样。
 *
 * ② **此刻的焦点还是"我的"吗** —— 这一条是这次新加的(helm / minibuffer 原来那两份没有)。
 *    判据是「焦点在 `within` 里面,或者已经掉到 body 上了」:前者是"人还在这块浮层里,
 *    收起它当然该把焦点交还回去",后者是"浮层已经被拆了,焦点无家可归"。
 *    反过来说,**焦点要是已经落在别的实体元素上,就别抢** —— 草稿纸没有遮罩,人可以点到
 *    底下的待办里去再回头关掉这张纸;那一刻把光标从他正在打字的地方拽走,比不还更糟。
 *
 * `within` 给 null = 不做第二条的"在里面"那半句,只认 body。卸载后才调用的场景(浮层已经
 * 从 DOM 上拆了)本来就只会命中 body 那一半,传不传都一样。
 */
export function returnFocusTo(back: HTMLElement | null, within: HTMLElement | null): boolean {
  if (!back || !back.isConnected) return false
  const now = focusedNow()
  const mine = now === null || now === document.body || (within?.contains(now) ?? false)
  if (!mine) return false
  back.focus()
  return true
}

/**
 * 记住「我是从哪儿被叫出来的」,收起时把焦点还回去。
 *
 * ```tsx
 * useFocusReturn(rootRef)              // 挂载即开、卸载即关的浮层(minibuffer / helm)
 * useFocusReturn(stageRef, tasksOpen)  // 常驻挂载、靠开关显示的(待办);也覆盖退场动画
 * ```
 *
 * @param withinRef 这块浮层的最外层容器 —— 只用来回答 `returnFocusTo` 第 ② 条那半句
 *   「焦点还在我里面吗」。
 * @param open **此刻看得见、并且算数吗**。默认 true = 「挂载就是打开」。
 *   传了它的话,`false → true` 那一拍重新记一次来处、`true → false` 那一拍当场还回去 ——
 *   后者对**有退场动画**的浮层很重要:等卸载的话,淡出那 0.18s 里焦点一直悬在 body 上,
 *   期间按任何局部键位都是哑的。
 * @returns 手动还一次。**成功之后幂等**:真还成了就记账,再调是空操作,所以"自动还 +
 *   卸载兜底"两条路同时存在是安全的,不会在退场动画演到一半时又抢回来一次。
 *   没还成则不记账 —— 下一次(卸载兜底)还会再试,见实现里那段。
 *
 * ⚠️ **来处是在 render 阶段读的**,不是在 effect / layout effect 里。这一条是被时序逼出来的:
 *    React 处理 `autoFocus` 是在 commit 阶段,**早于** `useLayoutEffect`;等到任何一种 effect
 *    里再去读 `document.activeElement`,读到的多半已经是浮层自己的输入框了 —— 那时候记下的
 *    "来处"是它自己,还回去等于没还。render 阶段 DOM 还没 commit,焦点必然还在来处身上。
 *    (代价是在 render 里写 ref:并发渲染下这次渲染若被丢弃,最坏是漏记一次 / 记成旧值,
 *     后果是"没还"或"还错人",不会崩;本仓没有用并发特性,这笔账是划得来的。)
 */
export function useFocusReturn(withinRef?: RefObject<HTMLElement | null>, open = true): () => boolean {
  const cameFrom = useRef<HTMLElement | null>(open ? focusedNow() : null)
  const wasOpen = useRef(open)
  /** 还过了没有 —— 一开一关之间只还一次。没开着的时候当作"已经还完",省掉一个额外的状态。 */
  const spent = useRef(!open)
  // 见上面那条 ⚠️:这一段**必须**在 render 阶段跑。
  if (open && !wasOpen.current) {
    cameFrom.current = focusedNow()
    spent.current = false
  }
  wasOpen.current = open

  const back = useCallback((): boolean => {
    if (spent.current) return false
    const done = returnFocusTo(cameFrom.current, withinRef?.current ?? null)
    // ⚠️ **只有真的还成了才记账。** 没还成有两种原因,两种都该留着后面那次机会:
    //  · 闸②判了"焦点是别人的" —— 收起那一拍焦点常常还在这块浮层自己里面(它还在演退场),
    //    而没给 `withinRef` 的调用方在这一步一律会被判成别人的。记了账的话卸载那次兜底会
    //    被 `spent` 挡住,于是**一次都不还** —— 2026-09-21 这个 hook 刚落地时,
    //    设置 / 技术信息 / 关窗确认 / 登录 / 新建项目五处都是这么静默失效的。
    //  · 闸①判了"来处已经不在文档里" —— 那更是没有理由把机会用掉。
    // 反过来"焦点真的被人挪到浮层外面去了"这种情况不会因此被抢:卸载那次再判一遍,
    // 焦点还在那个实体元素上,闸②照旧拦住。
    if (done) spent.current = true
    return done
  }, [withinRef])

  // 收起那一拍还。`open` 恒为 true 的用法(挂载即开)走不到这儿,由下面的卸载兜底接住。
  useEffect(() => {
    if (!open) back()
  }, [open, back])
  // 卸载兜底。**依赖数组空着是故意的** —— 这个 effect 一辈子只该跑一次;放东西进去的话
  // 依赖一变就会跑一次 cleanup,那等于在浮层还开着的时候把焦点还回去。
  useEffect(() => {
    // 一块浮层直接换成下一块(连着答两张卡):画之前记下的来处长在上一块里面,已经跟着它拆了。上一块
    // 刚把焦点还回去(它的收尾先跑),那个地方就是这一块的来处 —— 不接过来的话答完最后一张焦点掉在 body 上。
    if (cameFrom.current && !cameFrom.current.isConnected && !focusHomeless()) cameFrom.current = focusedNow()
    return () => void back()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return back
}

// ── 常驻面板的来处(`q`)─────────────────────────────────────────────────────
//
// 上面那套跟着「打开 / 收起」走,而文件树、文档预览、对话历史是一直摆在那儿的 —— 没有哪一拍
// 能记「从哪儿来」。所以另记一份行踪:每块区域里最后拿着焦点的是谁,最近待过的排最后。
// 离开一块 = 回到在它之前最近待过、现在还站得住的那一块。

const trail = new Map<Element, HTMLElement>()

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (e) => {
    const el = e.target
    if (!(el instanceof HTMLElement)) return
    // 不在任何一块区域里的(标题栏按钮、菜单项)不算来处:从那儿叫出来的面板,该回的是更早那块。
    const region = el.closest('[data-focus-region]')
    if (!region) return
    for (const r of trail.keys()) if (!r.isConnected) trail.delete(r)
    trail.delete(region) // 重新排到最后
    trail.set(region, el)
  })
}

/** 藏着的、已经拆掉的元素 `focus()` 不报错也不生效 —— 只有真落上去了才算。 */
function lands(el: HTMLElement): boolean {
  el.focus({ preventScroll: true })
  return document.activeElement === el
}

/** 焦点回到当前对话的输入框。每个标签都渲染着一个,`data-active` 只在看得见的那个上。 */
export function focusComposer(): void {
  const input = document.querySelector<HTMLElement>('textarea.chat__input[data-active="true"]')
  if (!input || !lands(input)) message('没有别的地方可回')
}

/**
 * 离开焦点所在的这块面板,回到来处;来处不在了就回输入框。面板收不收起由调用方自己做。
 *
 * `panel`:这块面板的最外层。区域锚点就在面板容器上的不用给;锚点挂在一行一行上的(诊断列表)
 * 要给,不然「这块」只认到当前那一行,回去的是同一张列表里的上一行。
 */
export function leavePanel(panel?: Element | null): void {
  const from = panel ?? document.activeElement?.closest('[data-focus-region]') ?? null
  // 离开的这块(连同长在它里面的)从行踪里划掉。不划的话「树 → 文档 → q 回树 → q」又回到文档,两块来回跳。
  for (const r of trail.keys()) if (from?.contains(r)) trail.delete(r)
  for (const [region, el] of [...trail].reverse()) {
    // 锚点摘掉了 = 那块此刻不算数(切到后台的标签);套在这块外面的(文件树外面的整列)也不是
    // 来处 —— 回到那儿等于没离开。
    if (!region.hasAttribute('data-focus-region') || region.contains(from)) continue
    if (lands(el) || (region instanceof HTMLElement && lands(region))) return
  }
  focusComposer()
}
