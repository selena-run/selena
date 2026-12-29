// **分级取消** —— emacs 的 `C-g`。
//
// `C-g` 在 emacs 里不是"关弹层",是一条**分级链**:先撤最内层的 minibuffer / 前缀等待态,
// 再中断正在跑的命令。它的价值不在某一档,而在那条不变式:
//
//   **任何时候按它,都回到一个已知的安全状态。**
//
// 本仓在这之前:`Escape` 散在 **18 个文件**里各管各的(magit / overlays / avy-jump /
// when-picker / run-popover / history-sidebar / link-open / settings / editor…),
// 而「停录音」是另外的按钮 —— 也就是说,「我现在想中止手上这件事」这个念头,在界面上没有
// 一个统一的落点。
//
// ⚠️ **不停 AI 的回答**:这是随手就按的一键,停回答要单独说(⌃C ⌃K,`stop-answer`)。
//
// ── 形态照 emacs-scroll.ts 的**栈式注册** ─────────────────────────────────────
// 那个文件先于本文件存在,做的是同一件事的另一半(最近挂载的滚动容器接管翻屏)。
// 本仓已有的先例就用它,别另发明一套。
//
// ── ⚠️ 这个文件**只做分发,不定义"取消"是什么意思** ──────────────────────────
// 每个注册方自己说清它的 cancel 干什么。最容易搞反的一处已经发生过:草稿纸的 cancel 是
// 「**收起并保留内容**」,不是丢弃 —— Esc 在别处是"取消/放弃",在那儿是"收起"。
// 谁哪天想"统一语义"把它改成清空,那就是把用户写了一半的东西删了。

import { useEffect, useRef } from 'react'
import { composingKey } from './leader-ime'

/**
 * 取消的层级,**小的在外、大的在内**。按下时从最内层开始试。
 *
 * 数字之间刻意留了空隙:以后要在两档之间塞一档,不用回来给所有人重新编号。
 */
export const CANCEL_LEVEL = {
  /**
   * 回显区那句话(echo area,`⌃G 知道了`那颗)。**比 RUNNING 还外** —— 它只是一句
   * 说完就完的提示,任何正在跑的活儿 / 打开的面板都比它更该先被这一下 `⌃G` 处理掉;
   * 只有当那些都没什么可取消时,才轮到它把上一句话收掉。
   */
  ECHO: 5,
  /** 正在跑的活儿:录音、正在放的宏。比 ECHO 内一档 —— 它是"最后才该被中断"的东西。AI 的回答不在这条链上(停它是 ⌃C ⌃K)。 */
  RUNNING: 10,
  /**
   * 你**正处在的一个临时模式** —— 待粘贴的剪切、待确认的危险操作那种。
   *
   * 比正在跑的活儿内(它更"当下"),但比任何浮层都外:开着一个菜单时按 Esc,
   * 该先关菜单,而不是把你剪切了一半的文件给取消掉。
   */
  MODE: 15,
  /**
   * `⌃U` 的等待态 —— 下一记按键要变意思的那种。
   * ⚠️ 前缀键(⌥M / ⌃X)按了一半**不在这条链上**:它的取消键由主进程先认、先吞。
   */
  LEADER: 20,
  /** 一块可以长时间待着的面板:草稿纸、magit 的 transient 菜单。 */
  PANEL: 30,
  /**
   * **面板里嵌着的另一块子视图** —— 待办的详情面板那种:比外层面板(PANEL)更内
   * (该先收起它,面板本身留着),比面板里的浮层(OVERLAY,月历/筛选那种弹出层)更外
   * (弹出层开着时该先关那个,详情本身再等下一记 Esc)。
   *
   * 目前只有待办详情用到 —— 谁的面板将来也长出"选中一条就地展开详情"这个形状,
   * 直接复用这一档,别新起一个数字。
   */
  SUBPANEL: 35,
  /**
   * 浮层:lightbox / 时间选择器 / M-x / 各种弹出菜单。
   *
   * ⚠️ 权限卡**不在**这一档(2026-11-26 撤掉):登记在这条链上 = 焦点在哪都抢 Esc,而它的
   *    Esc 当时是「拒绝」—— 误触太多,同日连 Esc 答卡本身也撤了:现在 Esc / ⌃G 不答这张卡,
   *    拒绝只能按 `n` 或「拒绝」按钮。见 overlays.tsx 的 PermissionCard。
   */
  OVERLAY: 40,
  /**
   * **就地编辑** —— 重命名一个文件 / 一条会话、给分支起名、改一条项目命令。
   *
   * 比浮层还内:这类东西常常**开在浮层里**(在一个弹出菜单里改一条命令的名字),
   * 那时 Esc 该先撤掉这次编辑、再按一次才关掉那个菜单。
   */
  INLINE: 50,
  /**
   * **minibuffer**(底栏问你一句话)。**最内的一档。**
   *
   * 比就地编辑还内,理由和 INLINE 比 OVERLAY 内是同一条:它常常**开在别的东西上面** ——
   * 在 magit 的 transient 菜单里按 `b` 会弹出来问分支名,那时 Esc 该先撤掉这次提问、
   * 再按一次才退菜单一级。
   *
   * avy 也在这一档:它和 minibuffer 一样在读接下来的键,而且不拿焦点 —— 得先于底下那个框自己的。
   *
   * ⚠️ 它撤销时 `readString` 那条 Promise 以 **null** 落地,不是永远挂着 ——
   * 一个 await 不回来的 Promise 会把调用方那条链整个卡死,而且没有任何报错。
   */
  MINIBUFFER: 60
} as const

export type CancelLevel = (typeof CANCEL_LEVEL)[keyof typeof CANCEL_LEVEL]

interface Entry {
  level: number
  /** 返回 true = 我处理了,链条到此为止;false = 我此刻没什么可取消的,继续往外找。 */
  cancel: () => boolean
  /** 排序用的登记序号 —— 同一层里**后挂载的先取消**(它盖在上面)。 */
  seq: number
  /**
   * **这一条属于哪个"浮窗"** —— 取值和 `data-focus-region` 是同一套名字。可选,
   * 只给待办(`'tasks'`)、草稿纸(`'scratch'`)这类"可能好几个同时开着、靠数字表分不出
   * 谁该先被 Esc 关"的登记方用,见下面 `fireCancel` 里"聚焦优先"那一段。
   *
   * ⚠️ **magit 不打这个标**(2026-09-20 用户决定):它的 Esc 从来不走"整块面板关掉"这条
   * 路 —— 点外面才关、Esc 只驱动它自己那条独立的三级退出链(见 magit-overlay.tsx 的
   * "为什么不用 useDismiss"那段)。给它的 OVERLAY/MODE 登记打上 region 只会让"聚焦优先"
   * 那段逻辑去抢它自己已经调好的内部顺序,复现那段注释警告过的坑。
   */
  region?: string
}

const stack: Entry[] = []
let seqCounter = 0

/**
 * 按一次取消。**从最内层往外找第一个说"我处理了"的**,但如果当前焦点落在某个打了
 * `region` 标的浮窗里,先把**那个浮窗自己的登记**挪到最前面试(仍按它们原来的层级/
 * 先后排),都不处理才落回全局的层级顺序。
 *
 * 这解决的是:待办详情(SUBPANEL=35)和草稿纸(PANEL=30)如果同时开着,原来的数字表
 * 不管谁在跟人交互,一律先试 SUBPANEL——草稿纸如果正被聚焦,Esc 却先把待办详情关了。
 * "聚焦落在哪个浮窗里"是比数字表更诚实的信号(同一个坑 emacs-scroll.ts 的 `pick()`
 * 也用"聚焦优先、挂载顺序兜底"解过一次,这里是同一个思路的另一种落地)。
 *
 * ⚠️ 没打 `region` 的登记方(ECHO/RUNNING/MODE/LEADER/OVERLAY/INLINE/MINIBUFFER 的
 * 大多数、magit 的全部)完全不受影响 —— 见下面 `promoteFocusedRegion` 的注释,
 * 它们**原地不动**,不会被这套逻辑往前挪也不会被往后压。
 *
 * `from` 只问这一档和更里面的 —— ⌃C ⌃K 放弃的是正在写的那一份,不能一路问出去把整块面板收了。
 * `to` 是问到哪一档为止:宏放着的时候最里面挂着「停下这段宏」,而宏里录下的 ⌃C ⌃K 说的是那份草稿。
 * `by` 是这一次怎么来的,登记方经 {@link cancelledBy} 问得到。
 */
export function fireCancel(from = 0, to = Infinity, by: CancelVia | null = null): boolean {
  const outer = via
  via = by
  try {
    return fireChain(from, to)
  } finally {
    via = outer
  }
}

function fireChain(from: number, to: number): boolean {
  const focusedRegion = document.activeElement?.closest<HTMLElement>('[data-focus-region]')?.getAttribute('data-focus-region') ?? null
  // 同一层里后挂载的先来(它盖在上面);层高的先来(它更内)。
  const base = stack.filter((e) => e.level >= from && e.level <= to).sort((a, b) => (a.level !== b.level ? b.level - a.level : b.seq - a.seq))
  const ordered = focusedRegion ? promoteFocusedRegion(base, focusedRegion) : base
  for (const e of ordered) {
    try {
      if (e.cancel()) return true
    } catch {
      // 一个注册方炸了不该让整条链断掉 —— 继续往外找,那正是"总能回到已知状态"的意思。
    }
  }
  return false
}

/**
 * 把命中当前聚焦的那个 region 挪到更前面 —— 但**只准跳过"打了别的 region 标、
 * 没命中"的登记方**,绝不准跳到任何一条**没打标**的登记前面。
 *
 * ⚠️ 这条边界不是随手定的,是被一个真实的三元环逼出来的:待办的 INLINE=50
 * (打了 `'tasks'`)、magit 的 transient 菜单挂在 OVERLAY=40(没打标)、草稿纸挂在
 * PANEL=30(打了 `'scratch'`)。焦点在草稿纸里时,若用一个 comparator 让"命中的
 * region 无视数字表排到最前",会得到:草稿纸赢 INLINE(命中优先)、INLINE 按数字赢
 * magit(50>40)、但 magit 按数字又赢草稿纸(40>30)—— 三条两两比较各自成立,
 * 摆在一起却是个环,交给 `Array.sort` 的结果是不可预期的。这里改成显式的两遍扫描,
 * 不存在"comparator 要求的传递性"这回事,天然没有环。
 *
 * 算法:沿着数字表原有顺序走一遍,命中的先攒进 `held`、打了别的标但没命中的攒进
 * `otherTagged`;每碰到一条**没打标**的,就先把 `held`(命中的)、再把 `otherTagged`
 * (陪跑的)倒出来、然后放这条没打标的进去 —— 没打标的那条,前后紧邻着谁,和它在
 * 原始数组里的名次完全一样,一步都没挪动。
 */
function promoteFocusedRegion(base: Entry[], focusedRegion: string): Entry[] {
  const result: Entry[] = []
  const held: Entry[] = []
  const otherTagged: Entry[] = []
  for (const e of base) {
    if (e.region === focusedRegion) {
      held.push(e)
    } else if (e.region == null) {
      result.push(...held, ...otherTagged, e)
      held.length = 0
      otherTagged.length = 0
    } else {
      otherTagged.push(e)
    }
  }
  result.push(...held, ...otherTagged)
  return result
}

/**
 * 登记一个可取消的东西。返回注销函数。给非 React 的调用方用;组件用下面那个 hook。
 *
 * **栈从空变非空时自动挂上 window 监听,空了再摘掉** —— 照 renderer/emacs-scroll.ts 的
 * 先例(那儿的翻屏也是"一个模块级监听 + 一个注册栈")。
 *
 * ⚠️ 这条是**改过一次**的:最初要求调用方(App)显式 `startCancelRouting()` 才有监听,
 * 结果是**组件单测里 Escape 直接失灵**(project-toolbar 那两条当场红:测试只挂了
 * 那一个组件,没有 App)。而"取消"这件事不该依赖谁记得去挂 —— 自挂之后,
 * 任何一个用 useCancelable 的组件单独渲染出来,Esc 就是好使的。
 */
export function registerCancel(level: number, cancel: () => boolean, region?: string): () => void {
  const entry: Entry = { level, cancel, seq: ++seqCounter, region }
  stack.push(entry)
  if (stack.length === 1) attach()
  return () => {
    const i = stack.indexOf(entry)
    if (i >= 0) stack.splice(i, 1)
    if (stack.length === 0) detach()
  }
}

/**
 * 组件版。`cancel` 每次渲染都可能是新函数,所以**存进 ref 再登记** ——
 * 把它放进依赖里会让每次渲染都重新登记一遍,而重新登记会改变 seq(= 改变同层内的先后)。
 */
export function useCancelable(level: number, cancel: () => boolean, enabled = true, region?: string): void {
  // 每次渲染刷新实现,但**登记只做一次** —— 把 cancel 放进依赖数组会让每次渲染都重新登记,
  // 而重新登记会拿到一个新的 seq,也就是**同层内的先后会随渲染乱跳**。
  const ref = useRef(cancel)
  ref.current = cancel
  useEffect(() => {
    if (!enabled) return
    return registerCancel(level, () => ref.current(), region)
  }, [level, enabled, region])
}

/**
 * 挂上全局监听:**Esc 与 ⌃G 走同一条链**。返回取消订阅。
 *
 * ── 为什么是两个键、一条链 ────────────────────────────────────────────────
 * Esc 是平台惯例(而且设置页的录制器依赖它),⌃G 是他二十年的手指记忆。
 * 两个入口、**一套实现** —— 各写一套的话它们迟早在某个浮层上行为不一致,
 * 而那种不一致没有任何报错。
 *
 * ── 捕获阶段 ──────────────────────────────────────────────────────────────
 * 挂在捕获阶段,**但只在有人登记时才拦**(fireCancel 返回 false 就放行)。这样:
 *  · 没有任何浮层开着时,Esc 照它本来的意思走(IME 收候选框、原生控件自己的行为);
 *  · 有浮层开着时,最内层那个先吃掉,不会一路穿到底把三层一起关了 ——
 *    那正是收编之前那 18 处各管各的 Escape 时最常见的坏法。
 *
 * ⚠️ **录制中让路**:设置页录快捷键时在捕获阶段吞掉所有键,那时 Esc 是"取消录制"。
 * 这里读 `shortcutCaptureRef`(ui-shared 里那个,主进程那侧也读同一个概念)。
 */
/**
 * ⌃G 那条的配置。**Esc 不需要配** —— 它是平台惯例,恒生效。
 *
 * 由 App 在启动时调一次。没调过时只有 Esc 生效(组件单测就是这种情况),
 * 而那正是一个安全的降级:Esc 是这条链的主入口,⌃G 是给他手指记忆的第二个。
 */
let routingOpts: {
  signatureOf: () => string
  signatureFor: (e: KeyboardEvent) => string | null
  capturing: () => boolean
} | null = null

export function configureCancelRouting(opts: NonNullable<typeof routingOpts>): void {
  routingOpts = opts
}

/** 正在处理的这一次取消是怎么来的(不在处理中 = null)。见 {@link cancelledBy}。 */
export type CancelVia = 'esc' | 'bound' | 'discard'
let via: CancelVia | null = null

/**
 * 登记方在自己的 `cancel()` 里问:这一次是 Esc、⌃G,还是 ⌃C ⌃K(`discard`,「这份不要了」)?
 *
 * 绝大多数登记方**不该问** —— 两个键一条链就是为了让它们处处等价。要问的只有手感确实不同的几处:
 * helm 的动作菜单(原版里 `C-g` 在菜单里是**整块关掉**,而 Esc 在 Emacs 里根本不是取消键,这里留着
 * 「退一步」的手感),和收起时会留着草稿的框(待办录入:Esc 收起留稿,⌃C ⌃K 连稿一起不要)。
 */
export function cancelledBy(): CancelVia | null {
  return via
}

const onKey = (e: KeyboardEvent): void => {
  if (routingOpts?.capturing()) return
  // ⚠️ **输入法组合中的 Escape 是"收掉候选框",不是"取消我这层"**。
  // 拦掉它的话,中文输入到一半按 Esc 会把整个浮层关掉、而候选框还留在屏幕上 ——
  // 这个坑本仓在别处栽过(对话输入框的回车、⌘P 的回车都专门判过 isComposing)。
  if (composingKey(e)) return
  const isEsc = e.key === 'Escape'
  // 签名为 null(纯修饰键)时不能和绑定比 —— 绑定也可能是空串(用户把 cancel 解绑了),
  // `null === ''` 虽然是假,但让这两种"没有"撞在一起是迟早出事的写法。
  const sig = isEsc || !routingOpts ? null : routingOpts.signatureFor(e)
  const bound = routingOpts?.signatureOf() ?? ''
  const isCancelKey = !!sig && !!bound && sig === bound
  if (!isEsc && !isCancelKey) return
  if (!fireCancel(0, Infinity, isEsc ? 'esc' : 'bound')) return // 没人处理 → 放行,让这一记按它本来的意思走
  e.preventDefault()
  e.stopPropagation()
}

function attach(): void {
  window.addEventListener('keydown', onKey, true)
}
function detach(): void {
  window.removeEventListener('keydown', onKey, true)
}

// DEV ONLY:模块级监听在热更新后会留下**上一份**模块的监听(闭包着旧的 stack)。
// 卸载时摘掉。生产构建会把这段剥掉。同 renderer/emacs-scroll.ts 的处理。
if (import.meta.hot) {
  import.meta.hot.dispose(() => detach())
}

/** 此刻栈里有几层 —— 只给调试与单测用。 */
export function cancelStackDepth(): number {
  return stack.length
}

/** 清空(单测用)。顺带把监听摘掉,免得用例之间互相串。 */
export function resetCancelStack(): void {
  stack.length = 0
  seqCounter = 0
  routingOpts = null
  detach()
}
