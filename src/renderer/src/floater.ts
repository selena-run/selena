// **浮层登记处** —— 一块「浮在主界面上、能拿到焦点、可以被 Esc 收起」的东西,注册一次,
// 四件事一起接上。
//
// ── 它解决的是"漏接"这一类 bug ───────────────────────────────────────────────
// 在它之前,这四件事是**四套各自独立的注册**,每加一块浮层都要记得四处都写一遍:
//
//   ① **键位层** —— DOM 上挂 `data-focus-region`,layer-report.ts 把它翻成活跃层栈;
//   ② **Esc 的顺序** —— cancel-stack.ts 的 `useCancelable(level, …, region)`;
//   ③ **谁盖在谁上面** —— floater-front.ts 的 `useFrontZIndex`;
//   ④ **收起后焦点还给谁** —— focus-return.ts 的 `useFocusReturn`。
//
// 漏掉任何一条都**没有报错**,表现只是"某个键在某块面板里有时候不好使":
//   · 漏 ① → 层栈塌成 `['global']`,局部键位全哑,`⌘F` 按默认分支去搜对话记录
//     (2026-09-14 那条"在预览页按 ⌘F,查找框弹在会话面板上");
//   · 漏 ② → Esc 要么关错那一层,要么被更内层吃掉;
//   · 漏 ③ → 后开的浮层被先开的盖住(2026-09-20 草稿纸盖住待办);
//   · 漏 ④ → 收起后焦点掉在 body 上,层栈同样塌成 `['global']`
//     (2026-09-21 用户报的:待办搜索框 → 开草稿纸 → Esc → ⌘F 弹错地方)。
//
// 四条症状不同,根子是同一个:**"一块浮层"这个概念在代码里没有落点**,只有四份零件。
// 这个文件就是那个落点。新增一块浮层时,类型会逼着把四个问题一次答完 —— 答案可以是
// "不参与"(传 null / 不传),但**不能是"忘了"**。
//
// ── 为什么 `layer` 的类型是 ConcreteLayerId ─────────────────────────────────
// 不是随手收窄。`shared/layers.ts` 里那句话是「加一层就要回答:渲染层怎么知道它此刻活着」——
// 写在这儿的 `layer: 'scratch'` 就是那个答案。新浮层想报一个还不存在的层,TypeScript 当场
// 拦下,而不是等到运行时被 `isConcreteLayer` 悄悄丢掉、退回全局层。
//
// ── 不做的事 ────────────────────────────────────────────────────────────────
// **不接管渲染,不画任何 DOM。** 它返回几样要挂到调用方自己节点上的东西(ref / zIndex /
// 锚点属性),各块浮层的结构差得太远(有遮罩的、没遮罩的、锚点在内层 box 上的),
// 统一成一个 `<Floater>` 组件只会逼出一堆 `variant` 开关。

import { useEffect, useRef, type RefObject } from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { useFrontZIndex } from './floater-front'
import { useFocusReturn } from './focus-return'
import { pushLayer } from './layer-report'
import type { ConcreteLayerId } from '../../shared/layers'

/** 这块浮层和**活跃层栈**的关系 —— 三种,全在这儿说死。 */
export type FloaterLayer =
  /**
   * **换一层**:焦点进来时活跃层就是它(`data-focus-region`)。草稿纸 / 待办 / magit 这类
   * "可以长时间待着、有自己一套局部键位"的地方。
   *
   * `anchorInChild: true` = **锚点不由我挂**,由内层那个真正装内容的子组件自己写死
   * (待办的 `.tv-body` 在 tasks.tsx、magit 的在 magit.tsx)。这时 `anchorProps` 恒为空,
   * useFloater 只登记身份那一半(取消链的 region 标 / z 序 / 焦点归还)。
   *
   * ⚠️ 这不是"两种写法随便挑"。子组件挂锚点意味着**锚点的生命周期不归这个开关管** ——
   * `open` 变 false 时锚点不会跟着摘掉,退场那 0.18s 里那一层还报着自己。
   * 能接受是因为这两处都没有退场动画(卸载即消失);**新浮层一律把锚点挂在自己身上**,
   * 除非那个拿焦点的节点确实在另一个文件里。
   */
  | { kind: 'region'; layer: ConcreteLayerId; anchorInChild?: true }
  /**
   * **叠一层**:层栈变成 `[global, 你来的那层, 它]`。minibuffer / helm —— emacs 的语义是
   * `M-x` 在**你来的那个 buffer** 里执行命令,所以"你来的那层"不能被换掉。
   *
   * ⚠️ 叠加层要 `data-layer-transparent` **和** `pushLayer` 两样一起,缺一不可
   *    (理由在 minibuffer.tsx 文件头);这里一次给全,不再靠调用方记得配对。
   */
  | { kind: 'push'; layer: ConcreteLayerId }
  /**
   * **不动层栈**:一问就走的浮层(确认框、菜单),焦点进来时活跃层仍然是你来的那一层。
   * 只挂 `data-layer-transparent`,不叠也不换。
   */
  | { kind: 'transparent' }

export interface FloaterSpec {
  /**
   * 身份。z 序表的 key、取消链里的 `region` 标都用它。
   *
   * ⚠️ 取消链那个标要和 `data-focus-region` **是同一套名字**(cancel-stack.ts 的
   * `promoteFocusedRegion` 拿 DOM 上的锚点去比),所以 `region` 型浮层的 id 就直接取层名 ——
   * 不给调用方留一个"这两个字符串要对上"的机会。
   */
  id: string
  /**
   * **此刻看得见、并且算数吗**。不是"挂载着没有"。
   *
   * 退场动画那 0.18s 里这里要传 false:那时纸还在屏幕上淡出,但它已经不该是一层、不该再
   * 吃 Esc、不该再占 z 序(三条原来分别写在 scratch.tsx 的三处注释里,现在是同一个开关)。
   */
  open: boolean
  /** 和活跃层栈的关系。不参与分层的浮层传 `null`(比如纯展示的提示框)。 */
  layer: FloaterLayer | null
  /**
   * Esc / ⌃G 收起时干什么。`run` 返回 true = 我处理了这一记,链条到此为止。
   * 不进取消链的浮层不传(它自己管 Esc,magit 就是这种)。
   */
  cancel?: { level: number; run: () => boolean }
  /**
   * 参与"谁盖在谁上面"的动态 z 序吗。默认 **false** —— 只有那几块"铺满主区、可能同时开着"
   * 的浮窗需要(草稿纸 / 待办 / magit);给一个弹出菜单也上动态 z 序只会让它莫名其妙地
   * 沉到别人下面去。
   */
  front?: boolean
  /**
   * 收起后把焦点还给叫它出来的地方。默认 **true** —— 这是"焦点栈"的那一半,而且默认值
   * 刻意选的是"还",因为漏掉它的代价(层栈塌成 global、局部键位全哑)远大于多还一次。
   */
  focusReturn?: boolean
}

export interface Floater {
  /** 挂到浮层**最外层容器**上。z 序和"焦点还在不在我里面"都认它。 */
  rootRef: RefObject<HTMLDivElement | null>
  /**
   * 直接喂给 `style.zIndex`。没要动态 z 序(`front` 没开)时是 `undefined` ——
   * 这时 z 分级由 CSS 自己说了算,别往 style 上写死一个值把样式表架空。
   */
  zIndex: string | undefined
  /**
   * 展开到**真正拿焦点的那个节点**上(常常不是最外层容器:草稿纸的锚点在 `.scratch__box`
   * 上,因为最外层是铺满屏幕的定位壳)。
   *
   * `open` 为 false 时它是空的 —— 退场那 0.18s 里锚点必须摘掉,否则那张正在消失的纸还
   * 报着自己那一层,它的局部键位会多活一瞬。
   *
   * `anchorInChild` 的那两处它**恒为空**(锚点由子组件自己写),展开上去是合法的空操作。
   */
  anchorProps: { 'data-focus-region'?: string; 'data-layer-transparent'?: string }
  /**
   * 手动把焦点还回去一次(幂等)。**一般不用调** —— `open` 变 false 时自动还。
   * 留这个口子是给"关掉的同时要把焦点送去第三个地方"那种情况:先调它、再 focus 别处。
   */
  backToCaller: () => boolean
}

/**
 * 登记一块浮层。
 *
 * ```tsx
 * const fl = useFloater({
 *   id: 'scratch',
 *   open: !leaving,
 *   layer: { kind: 'region', layer: 'scratch' },
 *   cancel: { level: CANCEL_LEVEL.PANEL, run: () => (onClose(), true) },
 *   front: true
 * })
 * <div ref={fl.rootRef} className="scratch" style={{ zIndex: fl.zIndex }}>
 *   <div className="scratch__box" {...fl.anchorProps}>…</div>
 * </div>
 * ```
 */
export function useFloater(spec: FloaterSpec): Floater {
  const { id, open, layer, cancel, front = false, focusReturn = true } = spec
  const rootRef = useRef<HTMLDivElement>(null)

  // ── ① 键位层 ──────────────────────────────────────────────────────────────
  // 叠加层(push)必须在焦点进来**之前**叠好:主进程按最后一次上报的层栈路由,而焦点那记
  // focusin 紧接着就来。调用方的 autoFocus / focus() 都在它们自己的 effect 里,而 hook 的
  // effect 先于调用方组件体里后声明的 effect 跑 —— 这个顺序是 useFloater 写在组件最前面
  // 的理由之一。
  const push = layer?.kind === 'push' ? layer.layer : null
  useEffect(() => {
    if (!push || !open) return
    return pushLayer(push)
  }, [push, open])

  // 每次渲染现造一个对象,不 useMemo:它只有两个字面量字段,而它是**展开到 DOM 上**的 ——
  // React 比的是属性值本身,不是这个对象的身份,记住它一点好处都没有。
  const anchorProps: Floater['anchorProps'] =
    !layer || !open
      ? {}
      : layer.kind === 'region'
        ? // 锚点在子组件里的那两处,这里交白卷 —— 挂两遍会让层栈里出现两条同名 region,
          // layer-report 取的是**最内**那一条,多出来的外层那条只会在"焦点恰好落在两者
          // 之间"时静默改掉结果。
          layer.anchorInChild
          ? {}
          : { 'data-focus-region': layer.layer }
        : // push 与 transparent 都要「对分层透明」:前者是"叠上去、别把你来的那层换掉",
          // 后者是"压根别动层栈" —— 两者在 DOM 上是同一个标记,差别在上面那个 pushLayer。
          { 'data-layer-transparent': '' }

  // ── ② Esc 的顺序 ─────────────────────────────────────────────────────────
  // region 型浮层顺手把 id 当成取消链的 `region` 标:两块浮层同时开着时,该被这一记 Esc
  // 收起的是**人正在看的那个**,不是数字表判定"更内"的那个(cancel-stack.ts 的
  // promoteFocusedRegion)。叠加层 / 透明层不打标 —— 它们本来就只有一个开着。
  const cancelRegion = layer?.kind === 'region' ? id : undefined
  // ⚠️ `useCancelable` 的登记是**条件性的**(enabled),但 hook 本身必须无条件调用 ——
  // 没有 cancel 的浮层用一个恒 false 的实现占位,不能把这一行包在 if 里。
  useCancelable(cancel?.level ?? 0, () => cancel?.run() ?? false, open && cancel != null, cancelRegion)

  // ── ③ 谁盖在谁上面 ────────────────────────────────────────────────────────
  // 同上:hook 无条件调用,不要它的时候把结果丢掉。`front` 为假时返回 undefined,让 CSS
  // 里原来的分级继续说了算。
  const z = useFrontZIndex(id, front && open, rootRef)

  // ── ④ 焦点还给谁 ──────────────────────────────────────────────────────────
  // 把 `open` 交给它:**收起那一拍**就还,不等卸载 —— 有退场动画的浮层还要在屏幕上多活
  // 0.18s,那段时间焦点悬在 body 上,期间按任何局部键位都是哑的。
  // `focusReturn: false` 时传一个恒假的 open:hook 照常调用(不能条件性调用),但它从头到尾
  // 认为自己"没开过",一次都不会还。
  const backToCaller = useFocusReturn(rootRef, focusReturn && open)

  return { rootRef, zIndex: front ? z : undefined, anchorProps, backToCaller }
}

/**
 * `.perm-overlay` 那族模态(设置 / 技术信息)的**浮层壳** —— 名字只说了 Esc,
 * 但它管的是一块浮层的全部:**Esc 收起** 和 **收起之后焦点还给谁**。
 *
 * **2026-08-14 起 Esc 只是取消链的一层**(renderer/cancel-stack.ts):名字和调用处一个字没改,
 * 但 Escape 不再由它自己听 —— 于是「一记 Esc 到底关掉了几层」有了唯一一处说得清的地方,
 * 而 ⌃G 也顺带在所有这些 hub 上生效(以前只有 Esc)。
 *
 * **2026-09-21 底座换成上面的 `useFloater`,人也从 settings.tsx 搬到了这儿**:这个 hook 从此
 * 是那个统一壳的一层**具名皮** —— 它替这一族答了四个问题里的三个(不分层、不进动态 z 序、
 * 焦点要还),只把「Esc 了之后干什么」留给调用方。
 * ⚠️ 搬家不是整理癖:它住在 settings.tsx 时,通知中心要**从设置页 import 一个 hook**
 *    (那个模块加载期就读 window.api,单测得专门桩掉),而且 floater-registry 那条
 *    "登记成接了的、源码里真有那行调用"被它骗过一次 —— settings.tsx 里有这个 hook 的
 *    **定义**、两块模态却各写各的 useCancelable,一处都没调它。定义和调用同在一个文件里,
 *    按名字查永远是绿的。
 * 同一天的另一半是焦点归还本身:
 * 挂在这一处,三块模态一起有,**以后新加的模态只要用了这个 hook 就自动有** ——
 * 而漏接的代价是焦点掉在 body 上、层栈塌成 `['global']`,回到底下那块面板之后局部键位
 * 一记都不认(得先拿鼠标点一下)。
 * ⚠️ 焦点归还自带一条闸:焦点要是已经被送到浮层外面的别的实体元素上(模态里点了"打开项目"
 *    那类动作),它**不会**抢回来,见 focus-return.ts 的 `returnFocusTo`。
 *    **正因为有这条闸,返回的 ref 必须挂上** —— 见下面 @returns。
 *
 * ⚠️ 原先这里写着「用它的组件都是**挂载 = 开着**,所以恒返回 true」—— **2026-08-14 起不成立了**:
 *    这些模态加了退场动画,关掉之后还要多挂 0.18s 演完(App 的 useLeave)。那段时间里它们
 *    **挂着但已经不是一层了**,继续占着取消链的话:按 Esc 关掉设置、紧接着再按一次(想关底下
 *    那层),第二记会被这块正在消失的东西吃掉、而它只会再调一次已经调过的 onClose ——
 *    表现是「Esc 按了没反应」。所以有一个 `open` 参数,退场期间传 false。
 *    焦点归还读的是同一个 `open`:退场那一拍就还,不等卸载。
 *
 * @param id 这块模态的名字。今天它只是个身份标签(这一族 `layer: null`、不进动态 z 序,
 *   useFloater 用不到它);要它是因为**反过来会静默出事**:哪天某块模态真需要分层或者
 *   动态 z 序,三块模态共用一个匿名 id 会在 z 序表里撞在一起,而那种撞法没有任何报错。
 *   一个名字现在写下来是零成本的。
 * @returns 挂到这块模态**根节点**上的 ref。**不挂等于焦点归还不生效** ——
 *   `returnFocusTo` 的「焦点还是我的吗」那条闸拿它判:归还发生在 `open` 变 false 那一拍,
 *   而那时模态还在屏幕上演退场、焦点**还在它自己里面**,没有这个 ref 就一律被判成
 *   "焦点是别人的,别抢"、一次都不还。
 *   (2026-09-21 这里原来写着"这一族没人接 ref,退场之后焦点本来就掉在 body 上,body 那一半
 *   就够用了" —— 那句话说的是**卸载**那一刻,而归还比它早 0.18s。focus-return.test.tsx 里
 *   「收起之后焦点还给来处」那条当场红,才把这个差价照出来。)
 */
export function useEscClose(id: string, onClose: () => void, open = true): RefObject<HTMLDivElement | null> {
  const fl = useFloater({
    id,
    open,
    // 不分层:这一族是铺满屏幕的模态,焦点进去时层栈就该是 `['global']`(它们没有自己的
    // 局部键位)。**不是漏填** —— 想给某块模态一层,那块就该自己调 useFloater。
    layer: null,
    cancel: {
      level: CANCEL_LEVEL.OVERLAY,
      run: () => {
        onClose()
        return true
      }
    }
    // front 不开:`.perm-overlay` 的 z 分级由样式表定死(它盖住整屏,没有"谁盖谁"可言);
    // 进动态 z 序只会让它莫名其妙地沉到主区那三块浮层下面去。
  })
  return fl.rootRef
}
