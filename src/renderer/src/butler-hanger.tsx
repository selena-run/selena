// 秘书面板的「吊挂装饰」—— 面板不是凭空浮着的,它被吊在标题栏那颗秘书按钮下面。
// 三种吊法(单孔单结 / 双孔穿绳 / 青藤铺满)+ 两种落法,由设置里选,见 shared/store.ts 的
// HangerChoice 与 styles.css 末尾「秘书面板 · 吊挂装饰」块。
//
// 这里只管**结构**,一个尺寸一个颜色都不写:全在 CSS 里。几段东西谁挂在哪儿很讲究 ——
//   HangerRig        孔口 + 绳结 → 面板的**子节点**(卡片一动它们就跟着动,不用另写动画)
//   HangerCord       绳身        → 面板的**兄弟**(面板 overflow:hidden,做子节点会被整根剪掉)
//   ButlerVine canopy 青藤顶篷   → 同上,而且垂到卡外的两条藤更要伸出去
// 孔本身不是画出来的:是 CSS 用 mask 从面板上真的扣掉的一个圆,所以孔里看到的是应用本身。
//
// ── 2026-10-04:一个进程主体 ───────────────────────────────────────────────────
// 用户的话是「绳子与面板放在一个进程主体中吧」。Stage 3e 之后这些装饰留在**主窗口**文档、
// 卡却在秘书自己的 WebContentsView 里 —— 两份文档就是两口动画时钟、两个合成器,中间还隔着
// 一趟 IPC,起跑时间天然差一两帧,读成「绳子和面板连不上」。现在绳身/顶篷/跨缝茎/联机线
// **全部搬进秘书自己的文档**(butler-standalone.tsx 里渲染,是 `.butler-drawer` 的真兄弟),
// 只有 `<ButlerVine part="crown">`(绕按钮那一株)留在主窗口 —— 它压在 30×26 的秘书按钮上,搬进去就
// 等于给按钮扣一块死点击区(原生 view 的命中测试不认像素透明度,见 main/butler-view.ts 的
// spike 记录③),而它恰好是**唯一不跟着卡动**的一件(CSS 里写死「它不跟着绳身那套 scaleY
// 拉伸」,退场只有 `bh-leave-fade`),留在外面零代价。
//
// 坐标系因此分了两套,别搞混:
//   · 主窗口这半边(`useHangerAnchor`)写的 `--bh-x`/`--bh-top` 是**主窗口视口**坐标,
//     唯一消费者是 `.bhang__crown`;
//   · 秘书那半边(`applyHangerLocal`)写的同名变量是**那块 view 自己的**视口坐标 ——
//     卡在它自己文档里的顶边是 `--butler-bleed-top`、左缘是出血的 left,按钮底边就是
//     `--butler-bleed-top − gap`。换算只差 `gap` 这一个数,由主窗口量好推过来。

import { useEffect, useRef } from 'react'
import { butlerBleedFor } from '../../shared/butler-bleed'
import type { HangerStyle, VineParams } from '../../shared/store'
import { runVinePhysics, trackFor, type VineAnim } from './butler-vine-physics'
import { prefersStill } from './motion'

/** 秘书按钮底边 → 卡顶边那道缝的兜底值(1280 窗口实测:58 − 41.5)。真值由主窗口量好、经
 *  `hangerSync` 推给秘书文档,见 channels.ts `hangerSync` 的 `gap` 那段。 */
export const BH_GAP_FALLBACK = 16.5
/** `--bh-hang` 的兜底值,和 styles.css `:root` 里那条保持一致。 */
const BH_HANG_FALLBACK = 301
/** 顶篷自己坐标系里「y 等于卡顶边」的那个常量(见 styles.css 顶篷那段的注释)。 */
const CANOPY_TOP_OFFSET = 16.5

/**
 * 把「秘书按钮在哪儿」量出来写进 CSS 变量(--bh-x / --bh-top / --bh-hang)。
 *
 * 为什么必须量:按钮的横坐标**不是常量** —— 标题栏右侧还有远程药丸、用量药丸、界面档位开关,
 * 它们出现与否会把按钮左右推。在 CSS 里写死,绳子就会吊在离按钮几十像素的地方。
 * `--bh-hang` 是同一个点换算到面板自己的坐标系(孔的位置、缩放/摆动的原点都用它)。
 */
/**
 * 跨缝那两根「要咬住面板顶边」的东西的入场关键帧 —— **算出来的,不是量出来的。**
 *
 * 两个客户,判据完全相同(下端始终咬住面板顶边),只是一个用缩放、一个用长度:
 *   · `.bhang__link-stem`(v3 青藤跨缝那段茎)→ `bh-{anim}-link`,scaleY
 *   · `.blink-cable`(像素 skin 的联机线)    → `bh-{anim}-cable`,height
 * 面板此刻的位移是 `ty(p)`,茎的静止长度是 `L0 = gap − 5`(那个 5 是它离开按钮圈的落点),
 * 于是 `scaleY = (L0 + ty) / L0`;联机线两端直接扣在按钮底边和面板顶边上,静止长度就是
 * 整道缝,于是 `height = gap + ty` —— 加法,不是除法,所以它**本来**也能纯 CSS 写。
 * 没那么做的理由和茎一样:`ty` 的那几个拐点(4 / −1.5 / 55% / 78%)已经在 styles.css 的
 * `bh-*-panel` 和 `trackFor()` 里各存了一份,再抄第三份就是第三处会漂的账。
 *
 * ⚠️ 联机线那组**必须配 `animation-timing-function: linear`**(见点阵皮插件的 CSS 里那条声明):
 *    `makeTrack` 复刻的就是 CSS「每段各套一次缓动」的语义,所以 `ty(p)` 给的是 p 这个
 *    **墙钟进度**上的真实位置 —— 采样点之间再套一次贝塞尔就是把缓动上了两遍。茎那组沿用
 *    历史写法(仍挂着 cubic-bezier),采样密度只有 5%,段内那点二次误差是它的旧账,没顺手
 *    改:茎和联机线是两个皮肤下的东西,同一轮里只动被投诉的那个。
 *
 * 为什么非得算不可 —— 写死的那套(0.247 / 1.349 / 0.869…)其实**只对一个窗口成立**:
 *   · L0 是从 `--bh-top`(秘书按钮底边,渲染层现量的)推出来的,按钮被标题栏右侧的药丸推一下
 *     它就变;e2e 里量到 L0=36,而 1280 窗口的兜底值算出来是 30.5;
 *   · 峰值 (L0+4)/L0 直接吃这个数:L0=36 → 1.111,L0=11.5 → 1.348。差着一倍多。
 *   · 2026-08-12 工具条那档让位之后 gap 更是**两态**的,一套写死的值连自家两个状态都盖不住。
 * 旧注释让人"改动画时机就重跑 e2e/tools/butler-hanger-frames.mjs 重新取数",那条路在这里到头了:
 * 取一次数只能钉死一个窗口。改成和面板读**同一个 track**,顺带把那条"两条曲线在关键帧之间
 * 插值不一样、差 2~3px"的老账一起销了 —— 现在压根是同一条曲线。
 *
 * ⚠️ styles.css 里那两个同名 @keyframes 留着**不是冗余**:这段 JS 落地之前(首帧)靠它兜底。
 *    同名后定义的胜出,而这里注入的 <style> 追加在 <head> 末尾,所以运行时以这份为准。
 */
function linkKeyframes(gap: number): string {
  const L0 = gap - 5
  const out: string[] = []
  for (const anim of ['bounce', 'sway'] as const) {
    const { ty, rot } = trackFor(anim, gap)
    // 淡入的时间点沿用原关键帧:bounce 到 35% 才全不透明,sway 32%(它落得更快)。
    const fade = anim === 'bounce' ? 0.35 : 0.32
    // ── 青藤那段茎:缝太窄(L0 ≤ 0)时它压根没地方长,整组不出,沿用 CSS 里的兜底 ──
    if (L0 > 0) {
      const frames: string[] = []
      for (let i = 0; i <= 20; i++) {
        const p = i / 20
        // 负值 = 面板还在按钮上方,茎该是收着的(不是反向拉伸)。
        const k = Math.max(0, (L0 + ty(p)) / L0)
        const r = rot(p)
        const op = Math.min(1, p / fade)
        const tf = r ? `scaleY(${k.toFixed(3)}) rotate(${r.toFixed(2)}deg)` : `scaleY(${k.toFixed(3)})`
        frames.push(`${i * 5}%{opacity:${op.toFixed(2)};transform:${tf}}`)
      }
      out.push(`@keyframes bh-${anim}-link{${frames.join('')}}`)
    }
    // ── 联机线:线长 = 缝 + 面板位移。夹到 0 是因为面板起手在按钮**上方**(ty = −gap),
    //    那时线是完全缩回插头里的,不是反向拉伸。
    //    采样 1% 而不是茎那样的 5%:插值在采样点之间是线性的(见上面那条 ⚠️),而 bounce
    //    起手极陡(头 5% 就走掉整道缝的三成),5% 的弦会在段内割出好几像素的偏差——这条线
    //    的验收判据恰恰就是"每一帧都咬住",偏差直接读成脱开。 ──
    const cable: string[] = []
    for (let i = 0; i <= 100; i++) {
      const p = i / 100
      const op = Math.min(1, p / fade)
      cable.push(`${i}%{opacity:${op.toFixed(2)};height:${Math.max(0, gap + ty(p)).toFixed(2)}px}`)
    }
    out.push(`@keyframes bh-${anim}-cable{${cable.join('')}}`)
  }
  return out.join('')
}

/**
 * 往 `<html>` 的内联样式写一条 CSS 变量,**值没变就不写**。
 *
 * ⚠️ 2026-12-21 trace:`:root` 上的自定义属性一改,整棵树(当时 18.8 万节点)都要重算继承,
 *    `useHangerAnchor` 的 measure 在 resize 里写完紧跟着读 computed style,一次被逼着同步
 *    重算 1.4s。比对读的是**内联**那份声明(`el.style.getPropertyValue`),不碰 computed
 *    style,不会触发重算;不依赖 Blink 自己对"同值写入"是否短路。
 */
function setRootVar(name: string, value: string): void {
  const s = document.documentElement.style
  if (s.getPropertyValue(name) !== value) s.setProperty(name, value)
}

/**
 * 跨缝那两根东西的**时长 + 关键帧**按当前这道缝落地到 `<head>`(两份文档各自调一次,见
 * 文件头「一个进程主体」那段 —— 秘书文档里长着真·跨缝茎和联机线,主窗口文档里长着设置页
 * 那台调参小舞台)。
 *
 * 两样都走 `trackFor()` 这同一个真源:
 *   · `--bh-cable-dur` —— 点阵皮插件的 CSS 里只写 `var(--bh-cable-dur)`,不写字面量:0.62 / 0.86
 *     在 styles.css 里已经各躺了六处,再抄一处就是第七处会漂的账。
 *   · `bh-{anim}-link` / `bh-{anim}-cable` —— 为什么非得算不可,见 `linkKeyframes` 的头注。
 */
function applyLinkTiming(gap: number, anim: VineAnim): void {
  setRootVar('--bh-cable-dur', `${trackFor(anim, gap).dur}s`)
  const css = linkKeyframes(gap)
  if (!css) return
  let st = document.getElementById('bh-link-kf')
  if (!st) {
    st = document.createElement('style')
    st.id = 'bh-link-kf'
    document.head.appendChild(st)
  }
  if (st.textContent !== css) st.textContent = css
}

/**
 * 秘书自己那份文档的局部坐标换算 —— **不是 hook**,在模块作用域和 `onHangerPush` 回调里
 * 直接调(butler-standalone.tsx)。故意不做成 effect:`useVinePhysics` 是子组件的 effect,
 * 比父组件的 effect 先跑,做成 effect 它第一帧读到的就是上一次的值(这正是旧版 `useVinePhysics`
 * 宁可自己现量按钮、也不读 `--bh-hang`/`--bh-gap` 的原因 —— 现在那条约束没了)。
 *
 * 换算只差 `gap` 这一个数(主窗口量好推过来,见 channels.ts `hangerSync` 的 `gap` 那段):
 *   卡在这份文档里的顶边 = `--butler-bleed-top`、左缘 = 出血的 left
 *   ⇒ 按钮底边(`--bh-top`)= 出血 top − gap
 *   ⇒ 悬挂点横坐标(`--bh-x`)= 出血 left + `--bh-hang`
 * 「卡的左缘恰好等于出血 left」不是巧合:view 的 bounds 就是卡的矩形往外放一圈出血
 * (main/butler-view.ts 的 `recompute()`),所以视口减掉出血剩下的正是卡本身。
 */
export function applyHangerLocal(style: string, anim: string, hang: number | null, gap: number): void {
  const bleed = butlerBleedFor(anim, style, gap)
  const s = document.documentElement.style
  document.documentElement.dataset.hanger = style
  document.documentElement.dataset.hangerAnim = anim
  // 出血:`.butler-drawer` 靠这两条往内缩,和 main 那边放大 view 的量严格抵消,
  // 整段理由在 shared/butler-bleed.ts。
  s.setProperty('--butler-bleed-top', `${bleed.top}px`)
  s.setProperty('--butler-bleed-right', `${bleed.right}px`)
  // hang 为 null = 主窗口那边这一拍量不出来(面板收着/view 还没建好),沿用上一次已经生效的
  // 值,不要把孔推到荒谬的位置 —— 和 `useHangerAnchor` 那半边同一个口径。
  const hangPx = hang ?? (parseFloat(s.getPropertyValue('--bh-hang')) || BH_HANG_FALLBACK)
  s.setProperty('--bh-hang', `${hangPx}px`)
  s.setProperty('--bh-gap', `${gap}px`)
  s.setProperty('--bh-top', `${(bleed.top - gap).toFixed(2)}px`)
  s.setProperty('--bh-x', `${(bleed.left + hangPx).toFixed(2)}px`)
  // 顶篷的下移量:它要钉在**卡顶边**上(减去它自己坐标系里那 16.5 的偏移),不是按钮底边。
  // 局部坐标下 = (出血 top − 16.5) − (出血 top − gap) = gap − 16.5,和主窗口那条
  // `--butler-top − 16.5 − --bh-top` 是同一个量,只是换了个坐标系表达。
  s.setProperty('--bh-canopy-off', `${(gap - CANOPY_TOP_OFFSET).toFixed(2)}px`)
  applyLinkTiming(gap, (anim as VineAnim) || 'bounce')
}

export function useHangerAnchor(open: boolean): void {
  // 秘书面板现在是独立 WebContentsView,这份文档(主窗口)里查不到 `.butler-drawer`——
  // x/y/宽度的真源在 main 进程(ButlerViewManager.recompute()),这里只订阅它推回来的结果,
  // 不重新推导「主窗口宽度 − 卡宽 − 右边距」这条公式(main 进程已经算过一遍)。
  const boundsRef = useRef<{ x: number; y: number; width: number; visible: boolean } | null>(null)
  useEffect(() => {
    const measure = (): void => {
      const btn = document.querySelector('.titlebar__butler-btn')
      if (!btn) return
      const b = btn.getBoundingClientRect()
      const cx = b.left + b.width / 2
      // ⚠️ 这两条写的是**主窗口视口**坐标,2026-10-04 起唯一的消费者是 `.bhang__crown`
      // (绕按钮那一株,只有它还留在这份文档里)。绳身/顶篷/联机线那边用的是同名但属于
      // 秘书 view 自己视口的另一套值,由 `applyHangerLocal` 写,别把两套混着读。
      // 走 setRootVar:ResizeObserver/MutationObserver/onBounds 多数触发时值根本没变。
      setRootVar('--bh-x', `${cx.toFixed(2)}px`)
      setRootVar('--bh-top', `${b.bottom.toFixed(2)}px`)
      const d = boundsRef.current
      // 收起时 visible 是 false —— 那时装饰本来也不显示,沿用上一次的值就行,
      // 否则 --bh-hang 会被写成一个荒谬的负数,下次打开的第一帧就是错的。
      const hang = d && d.visible && d.width > 0 ? cx - d.x : null
      if (hang !== null) setRootVar('--bh-hang', `${hang.toFixed(2)}px`)
      // ⚠️ 缝的真源是 main 报回来的**卡顶边 y**,不是 `--butler-top`:那条 CSS 变量有工具条
      // 两态(58/77),而 main 的 `TOP_MARGIN` 是常量 58、卡压根不跟着下去,照 CSS 算会得到
      // 35.5 这个屏幕上根本不存在的缝,绳子当场长出 19px(见 channels.ts `hangerSync` 的
      // `gap` 那段)。`d` 还没到(view 从没建过)时才退回 CSS 那条。
      // 这里**不能**拿抽屉的 rect 去减:入场动画期间它正被 transform 推着走,读到的是半路上
      // 的位置 —— 何况那块矩形现在根本不在这份文档里。
      // computed style 只在 `d` 还没到时才读:上面刚写过 `:root` 的变量,这一读会逼着整棵树
      // 同步重算(2026-12-21 trace 里 resize 一次 1.4s),而 `d` 到了之后这个数根本用不上。
      const gap = d
        ? d.y - b.bottom
        : (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--butler-top')) || 58) -
          b.bottom
      const anim = (document.documentElement.dataset.hangerAnim as VineAnim) || 'bounce'
      // `.butler-drawer` 自己的钻孔遮罩、`.bhang-rig`、以及 2026-10-04 整体搬过去的绳身/顶篷/
      // 联机线全都长在秘书自己的文档里,够不到这边刚算出来的这几个数——顺着 measure() 本来就会
      // 在 data-hanger/data-hanger-anim 变化时重跑(下面的 MutationObserver)这条路,把它们
      // 一起推过去,见 channels.ts `hangerSync` 那段头注。hang 为 null 时让秘书那边沿用上一次
      // 的值,不是不发——data-hanger 本身(k1→k3 这种切换)仍然要跟着发,否则样式切换在收起
      // 状态下不会生效,等打开时穿帮。
      const hangerStyle = document.documentElement.dataset.hanger
      if (hangerStyle) {
        window.api?.butlerView.hangerSync(
          hangerStyle,
          anim,
          hang,
          gap,
          document.documentElement.dataset.toolbar === '1'
        )
      }
      // 这份文档里还剩一个跨缝动画的客户:设置页那台调参小舞台(butler-settings.tsx 的
      // `<ButlerVine lab>`,1:1 复制真实布局再整体 scale)。秘书文档那边自己会再算一次
      // (`applyHangerLocal`),两边读同一个 `trackFor()`,不存在抄第二份的问题。
      applyLinkTiming(gap, anim)
    }
    measure()
    // 开抽屉那一下还要再量一次:面板刚从 display:none 出来,这一帧才有尺寸,
    // 而落下来的动画从第一帧就要用到 --bh-hang。
    const raf = requestAnimationFrame(measure)
    // 标题栏里的药丸是会动态出现的(远程一开就多一颗),所以盯着它的尺寸变化重量
    const ro = new ResizeObserver(measure)
    const tb = document.querySelector('.titlebar')
    if (tb) ro.observe(tb)
    window.addEventListener('resize', measure)
    // 工具条开合会把缝从 16.5 改成 35.5(data-toolbar → --butler-top),茎的关键帧得跟着重算。
    // 上面那个 ResizeObserver 盯的是标题栏,而工具条在它**外面**,尺寸一点没变 —— 观察不到。
    const mo = new MutationObserver(measure)
    // data-hanger-anim 也要盯:换落法会换时长(bounce 0.62 / sway 0.86),
    // `--bh-cable-dur` 不跟着改,联机线就会用另一版的时长跑这一版的关键帧。
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-toolbar', 'data-hanger-anim'] })
    // 秘书 view 的 x/宽度自己会变(主窗口 resize、面板内容撑高变宽都会触发 main 进程重算),
    // 推送一到就重新量一遍——这条和上面几个 DOM 观察者是并列的另一路触发源。
    const offBounds = window.api?.butlerView.onBounds((rect) => {
      boundsRef.current = rect
      measure()
    })
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      mo.disconnect()
      window.removeEventListener('resize', measure)
      offBounds?.()
    }
  }, [open])
}

/** 孔口 + 绳结:面板的**子节点**,跟着卡片一起动。青藤那版不打孔,整组不出场。 */
export function HangerRig({ style }: { style: HangerStyle }): React.JSX.Element | null {
  if (style === 'v3') return null
  const knot = (side: '' | ' bhang-rig__knot--r'): React.JSX.Element => (
    <span className={`bhang-rig__knot${side}`}>
      {/* 两根尾巴 —— 一根读不出「系过」,两根才行 */}
      <span className="bhang-rig__tail bhang-rig__tail--l" />
      <span className="bhang-rig__tail bhang-rig__tail--r" />
    </span>
  )
  return (
    <span className="bhang-rig" aria-hidden="true">
      <span className="bhang-rig__hole" />
      {style === 'k3' && <span className="bhang-rig__hole bhang-rig__hole--r" />}
      {knot('')}
      {/* 双孔那版一孔一结各自成对 —— 一个结吊在两孔之间会读成「谁都没系上」 */}
      {style === 'k3' && knot(' bhang-rig__knot--r')}
    </span>
  )
}

/**
 * 从按钮到面板的那一截 —— 面板的**兄弟**(必须排在面板后面,CSS 用的是 `~` 兄弟选择器)。
 * 绳版画绳身,藤版画一小截立柱:两者都是同一件事(把面板和按钮连起来),只是材质不同。
 *
 * `open` 为假时直接不渲染。别指望用 CSS 去藏:`.butler-drawer.is-hidden ~ …` 和
 * `:root[data-hanger=…] …` 的特异性一样高,谁写在后面谁赢 —— 面板收起来了藤还挂着,
 * 就是这么来的。不渲染最干净。
 */
export function HangerCord({ style, open }: { style: HangerStyle; open: boolean }): React.JSX.Element | null {
  // v3 走藤蔓:那一截连接茎和绕按钮是一整株,长在 ButlerVine 里,这里不出场
  if (!open || style === 'v3') return null
  return (
    <span className="bhang" aria-hidden="true">
      <span className="bhang__stud" />
      <span className="bhang__line" />
      <span className="bhang__v bhang__v--l" />
      <span className="bhang__v bhang__v--r" />
    </span>
  )
}

/**
 * 联机线(Link Cable)—— 给外观插件用的「按钮 → 面板」连接,§11 循环第 13 轮补的。
 *
 * 和上面 `HangerCord`/`ButlerVine`是**并列、不是二选一**:那两个按 `HangerChoice`
 * (k1/k3/v3)分岔,这个完全不看那份设置——像素 skin 下无论用户选哪种"吊法",挂的都是
 * 同一条线材(道理同头像/logo:像素 skin 下这几处不是"配色跟着走",是内容本身就换了)。
 * 默认整个隐藏,见 styles.css 里那条 `display: none`;它长什么样、用什么颜色,全部由
 * 插件皮的 CSS 定(当前只有像素那套用它)。
 *
 * 结构比 `.bhang` 更简单——没有"打孔穿绳"那件事(掌机不会在壳体上凿洞):
 *   .blink-cable__wire    线身,直接顶到球形按钮底部(按钮外沿再往上钻几像素,见点阵皮插件的 CSS)
 *   .blink-cable__socket  下接头,贴着面板顶边
 *
 * ⚠️ **2026-09-07 撤掉了上接头(plug)。** 原来这头也是个 14×9 的卡口方块,和 socket
 * 对称摆着——但按钮那头不是面板边框,是个 30×26 的盒子,18px 的头像图标居中摆,四周各
 * 留 4px 空当(styles.css `.titlebar__icon-btn` flex 居中)。卡口只钉在按钮外沿(原
 * `top: -3px`),够不到 4px 之外的球形按钮本体,读成一块悬在球下面的独立方块——用户截图
 * 圈的正是这个「脱节的节点」。socket 那头不用同样的手术:面板顶边就是容器底边,没有这道
 * 空当,继续用卡口方块合理。
 *
 * ⚠️ **2026-09-02 第 21 轮推翻重来。** 原来这里写的是:联机线是"两头卡口 + 定长线身"的硬件,
 * 不会被拉伸,所以不做茎那套物理 —— 线身用 `var(--bh-gap)` 钉死最终长度,靠"延时到面板落位
 * 以后再淡入"绕开对不齐。**那个绕法是错的**,两条都错:
 *   ① 「面板落位以后才显线」根本没生效。延时写在 `transition` 上,而这个组件是跟着面板一起
 *      **挂载**的 —— 新插入的元素第一次算样式不会触发 transition,于是线从第 0 帧就是全不透明。
 *   ② 就算生效了也只是把问题藏起来:插座钉在终点,面板还在半路,两者之间就是一道会走的缝。
 * 实测(e2e/labs/_cable-physics-probe.mjs)插座扎进面板的深度在入场那 0.62s 里从 44px 荡到 −1px,
 * **摆动 45px** —— 整条线在动画前半段完全脱开,用户截图圈的就是这个。
 *
 * 现在按用户给的物理模型重做:**两端插头钉死(上端咬按钮底边、下端咬面板顶边),线身可伸缩。**
 * 落地就是 `linkKeyframes` 里那组 `bh-{anim}-cable` —— 和茎读同一条 `ty` 曲线,线长恒等于
 * 「缝 + 面板此刻的位移」。插头(`top: -3px`)天然不动、插座(`bottom: -3px`)跟着容器底边走、
 * 线身(`top/bottom: 5px`)自动伸缩,三者都不用各自写动画。收起走那套皮自己的离场关键帧,和面板的
 * `bh-leave-panel` 同一个时长/曲线,同一段里 `height: gap→0` 与 `translateY: 0→−gap` 恒等。
 */
export function ButlerLinkCable({ open }: { open: boolean }): React.JSX.Element | null {
  if (!open) return null
  return (
    <span className="blink-cable" aria-hidden="true">
      <span className="blink-cable__wire" />
      <span className="blink-cable__socket" />
    </span>
  )
}

/**
 * 面板落下时给顶篷的藤加物理:横向主藤拱一下再恢复,两侧垂藤跟着甩。
 * 形变发生在**路径层**(每帧重算每条茎的 d),整幅的刚体平移仍归 CSS 管 —— 分工别搞混:
 * 只做整幅 transform 的话,藤是块刚性贴纸,横藤不会拱;只做路径形变的话,藤会和面板脱开。
 *
 * ⚠️ 2026-10-04 换了取数口径。旧版在这儿现量 `.titlebar__butler-btn`、再按 `--butler-top`
 * 推缝,理由是"`--bh-hang`/`--bh-gap` 由父组件的 effect 写,而子组件的 effect 先跑,读到的
 * 是上一次的值"。顶篷搬进秘书自己的文档之后两条前提都没了:
 *   ① 那份文档里**根本没有**秘书按钮可量(它长在主窗口的标题栏里);
 *   ② 这几个变量改由 `applyHangerLocal()` 在**模块作用域**和 IPC 回调里直接写,不是 effect,
 *      任何 effect 跑起来之前就已经落地了 —— 先后顺序那条约束不复存在。
 * 所以现在读 computed style,不查元素。`--bh-gap` 是 main 报回来的真缝(不是 `--butler-top`
 * 减出来的那个会在工具条开着时虚高 19px 的数),`--bh-x` 是悬挂点在**这份文档视口**里的 x。
 */
function useVinePhysics(ref: React.RefObject<SVGSVGElement | null>, on: boolean, vine?: VineParams): void {
  useEffect(() => {
    const canopy = ref.current
    if (!on || !canopy) return
    // 用户要求少动效时整套 CSS 动画已被置 none,藤自然也不该自己动起来。
    // `prefersStill()` 同时判系统的「减弱动态效果」和应用内 设置 → 外观 → 动效 那个三档
    // 开关(2026-09-02 前只判前者,后者压根拦不住这套物理——用户报的 bug)。
    if (prefersStill()) return
    const cs = getComputedStyle(document.documentElement)
    const anchorX = parseFloat(cs.getPropertyValue('--bh-x'))
    const hangPx = anchorX - canopy.getBoundingClientRect().left
    const gap = parseFloat(cs.getPropertyValue('--bh-gap')) || BH_GAP_FALLBACK
    if (!Number.isFinite(hangPx) || !Number.isFinite(gap) || gap <= 0) return
    const anim = (document.documentElement.dataset.hangerAnim as VineAnim) || 'bounce'
    return runVinePhysics(canopy, anim, hangPx, gap, vine)
    // vine 只在**开面板那一刻**取一次:动画跑到一半换参数没有意义(而且会把已经积起来的
    // 波打断)。设置里的小舞台是另开一台跑的,不受这条影响。
  }, [on, ref, vine])
}

/**
 * 叶片的三种形状。一种形状撒满一片会读成印花,所以要三形混用。
 *
 * 设置里的调参舞台会和秘书面板同时出现,于是文档里可能存在两份同名 defs —— 无害:
 * 两份内容完全一样,`href="#bh-lf1"` 取到哪一份画出来都一个样。(顶篷那段 SVG 是脚本
 * 生成的死路径,里面的 href 改不了,所以没法给 id 加后缀去重。)
 */
export function VineDefs(): React.JSX.Element {
  return (
    <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
      <defs>
        <path id="bh-lf1" d="M0 0 C2.6 -1.7 6.2 -1.5 7.6 0 C6.2 1.6 2.6 1.8 0 0 Z" />
        <path id="bh-lf2" d="M0 0 C2.2 -3 5.4 -2.6 6.4 0 C5.4 2.7 2.2 3 0 0 Z" />
        <path id="bh-lf3" d="M0 0 C3 -2.2 6.6 -2.4 7.9 -0.4 C6.4 2.1 2.6 2.4 0 0 Z" />
      </defs>
    </svg>
  )
}

/**
 * 青藤顶篷(style='v3'):不打孔,藤沿顶边铺满整条标题带,再从两侧垂下。
 *
 * 为什么是一大段死路径:藤要像活的,靠的是**不规则** —— 茎从粗到细收成尖(SVG 的 stroke
 * 只能等宽,所以每根茎都是按中心线两侧偏移、宽度按 (1-u)^0.75 收细而生成的闭合填充路径)、
 * 叶子三形随机大小角度、左右刻意不对称。右边还刻意比左边重:悬挂点在整宽的 72% 处偏右,
 * 当成真吊起来算力矩卡片天然往左偏,重量压在右侧才配平。
 *
 * ⚠️ 这些坐标是脚本生成的产物,**不要手改**。要调密度/长短/配平,改 e2e/tools/butler-vine-gen.py
 *    再把生成的 SVG 整段换掉。
 * 配色全走 CSS 变量,这里一个颜色都不写死。
 */
export function ButlerVine({
  style,
  open,
  vine,
  lab,
  svgRef,
  part = 'all',
}: {
  style: HangerStyle
  open: boolean
  vine?: VineParams
  /** 调参舞台模式:**不自己启动物理** —— 舞台要能反复重播,那台由 VineLab 自己开。
   *  绕头像那株和连接茎照出:它们正是「藤怎么挂上去」的那一段,少了就读不出来。
   *  舞台是真实布局的 1:1 复制再整体 scale,所以它们的 CSS 定位公式原样成立。 */
  lab?: boolean
  svgRef?: React.Ref<SVGSVGElement>
  /** 这一株画在哪份文档里(2026-10-04 拆的,理由见文件头「一个进程主体」那段):
   *   · `'crown'`  绕秘书按钮那一株 —— **主窗口**。它盖在按钮上,搬进秘书 view 会把按钮
   *     和标题栏拖拽区一起扣成死点击区;而它本来就不跟着卡动,留下零代价。
   *   · `'canopy'` 顶篷 + 跨缝茎 —— **秘书自己的文档**,和 `.butler-drawer` 做真兄弟。
   *   · `'all'`(默认)两株都画 —— 只给设置页那台调参小舞台(`lab`)用,它要 1:1 照出
   *     「藤怎么挂上去」的完整样子。 */
  part?: 'crown' | 'canopy' | 'all'
}): React.JSX.Element | null {
  const canopyRef = useRef<SVGSVGElement | null>(null)
  useVinePhysics(canopyRef, open && style === 'v3' && !lab && part !== 'crown', vine)
  if (!open || style !== 'v3') return null
  return (
    <>
      <VineDefs />
      {/* 青藤版:从面板搭上来、再绕**头像**兜一圈的一整株。
          绕的是**头像那个圆**(18×18 ⇒ 半径 9),不是按钮盒 —— 按钮 2026-08-06 幽灵化以后
          盒子看不见了,照着 30×26 去贴就成了「绕着一团空气转」(2026-08-07 修)。
          五件事是定过稿的,改之前先看清楚:
          ① 弧从**下巴**(≈6 点)兜过去、沿**左脸**爬到**头顶**(≈11 点收手),再分一小股
             短弧撑住**右下**(5 点 → 3 点半)。旧版只有 7 点→11 点这 140°、全在左半边,
             那不是「绕」,是「在她左边竖着长了一根」;
          ② 那颗红角标不在按钮里,它挂在右上角**外面**(15×15, top:-2/right:-2),
             正好压在贴外圈的线上,所以 12 点到 3 点整段让开;
          ③ 主茎的**内缘**离头像不得近于「呼吸峰值 + 余量」:她办事时头像 scale(1.1) ⇒
             半径 9→9.9,茎内缘现在最近 10.70。这条由生成器自检卡着,别手调坐标绕过它;
          ④ 立柱和主茎是**一条**连续路径、一次锥度成型(接缝转角 2.2°)——
             分两条画会在接点上差宽度、差切线,露出硬折角。切点钉在 y≈40(= .bhang__link
             那层的锚点,按钮底下方 5px),**不是**切在立柱与主茎的接点上;
          ⑤ 根部有个喇叭口(2.95 胀到 ≈4.85),和顶篷主藤的基宽 4.8 融上 ——
             细茎直接顶粗藤会读成一个硬 T 字接头。
          坐标是 e2e/tools/butler-crown-gen.py 生成的(沿顶边铺开的那一片是 e2e/tools/butler-vine-gen.py),
          **不要手改**;那边还留着被否掉的两版走位(ring / wrap)和它们被否的理由。
          ⚠️ 改茎脚横向偏移(FOOT_DX)别忘了顶篷的汇合点要移同样的距离,不然两株藤接不上。 */}
      {part !== 'canopy' && (
<svg className="bhang__crown" viewBox="0 0 56 54"><path className="bh-stem" d="M28.5,39.6 28.6,39.0 28.6,38.4 28.6,37.8 28.6,37.2 28.5,36.6 28.4,36.1 28.2,35.5 28.0,35.0 27.6,34.5 27.1,34.1 26.6,33.8 26.1,33.7 25.5,33.5 25.1,33.5 24.6,33.4 24.2,33.3 23.8,33.3 23.5,33.2 23.1,33.1 22.7,32.9 22.4,32.8 22.0,32.6 21.7,32.4 21.4,32.2 21.0,32.0 20.7,31.8 20.4,31.5 20.2,31.3 19.9,31.0 19.6,30.7 19.4,30.4 19.1,30.1 18.9,29.8 18.7,29.5 18.5,29.1 18.4,28.8 18.2,28.4 18.1,28.0 17.9,27.7 17.8,27.3 17.7,26.9 17.6,26.6 17.5,26.2 17.5,25.8 17.4,25.4 17.4,25.0 17.3,24.7 17.3,24.3 17.3,23.9 17.3,23.5 17.3,23.1 17.3,22.8 17.3,22.4 17.3,22.0 17.3,21.6 17.3,21.3 17.4,20.9 17.4,20.5 17.4,20.1 17.5,19.8 17.5,19.4 17.6,19.0 17.6,18.6 17.7,18.3 17.8,17.9 17.9,17.5 18.0,17.2 18.1,16.8 18.2,16.4 18.3,16.0 18.4,15.7 18.6,15.3 18.7,14.9 18.9,14.6 19.1,14.2 19.3,13.9 19.5,13.5 19.7,13.2 19.9,12.9 20.2,12.5 20.4,12.2 20.7,11.9 21.0,11.6 21.3,11.4 21.6,11.1 22.0,10.8 22.3,10.6 22.7,10.4 23.0,10.2 23.4,10.0 23.8,9.9 24.2,9.7 24.6,9.6 25.0,9.5 25.4,9.4 25.8,9.4 26.3,9.3 26.7,9.3 27.1,9.3 27.5,9.3 28.0,9.3 28.0,8.6 27.6,8.5 27.1,8.5 26.7,8.5 26.2,8.4 25.8,8.5 25.3,8.5 24.8,8.5 24.4,8.6 23.9,8.7 23.5,8.9 23.0,9.0 22.6,9.2 22.1,9.4 21.7,9.6 21.3,9.9 20.9,10.1 20.5,10.4 20.2,10.7 19.8,11.0 19.5,11.3 19.2,11.7 18.9,12.0 18.6,12.4 18.3,12.8 18.1,13.1 17.8,13.5 17.6,13.9 17.4,14.3 17.2,14.7 17.0,15.1 16.9,15.5 16.7,15.9 16.6,16.3 16.4,16.7 16.3,17.1 16.2,17.5 16.1,17.9 16.0,18.3 15.9,18.7 15.8,19.1 15.8,19.5 15.7,19.9 15.6,20.3 15.6,20.7 15.5,21.1 15.5,21.5 15.5,21.9 15.4,22.3 15.4,22.7 15.4,23.1 15.4,23.5 15.4,23.9 15.4,24.4 15.4,24.8 15.4,25.2 15.4,25.6 15.5,26.1 15.5,26.5 15.6,27.0 15.7,27.4 15.8,27.9 15.9,28.3 16.1,28.7 16.2,29.2 16.4,29.6 16.6,30.1 16.8,30.5 17.1,30.9 17.3,31.3 17.6,31.7 17.9,32.1 18.2,32.5 18.5,32.9 18.9,33.2 19.3,33.6 19.7,33.9 20.1,34.2 20.5,34.5 20.9,34.7 21.4,34.9 21.8,35.1 22.3,35.3 22.8,35.5 23.3,35.6 23.7,35.7 24.2,35.8 24.6,35.9 25.0,36.0 25.3,36.1 25.5,36.1 25.7,36.2 25.7,36.3 25.8,36.4 25.8,36.5 25.9,36.7 25.9,37.0 26.0,37.3 26.0,37.7 25.9,38.2 25.9,38.7 25.8,39.3Z"/><path className="bh-stem" d="M28.7,36.0 29.1,35.9 29.5,35.8 29.9,35.6 30.3,35.4 30.6,35.2 31.0,35.0 31.3,34.7 31.6,34.5 31.9,34.3 32.1,34.1 32.4,33.9 32.7,33.7 32.9,33.6 33.2,33.4 33.4,33.3 33.7,33.1 34.0,33.0 34.3,32.9 34.6,32.8 34.9,32.7 35.3,32.6 35.6,32.5 36.0,32.4 36.4,32.2 36.7,32.1 37.1,31.9 37.5,31.7 37.8,31.5 38.1,31.2 38.4,30.9 38.7,30.6 39.0,30.3 39.2,29.9 39.3,29.5 39.5,29.1 39.6,28.8 39.7,28.4 39.7,28.0 39.8,27.6 39.8,27.2 39.8,26.8 39.7,26.4 39.7,26.1 39.7,25.7 39.1,25.7 39.1,26.1 39.1,26.4 39.0,26.8 39.0,27.1 39.0,27.5 38.9,27.8 38.8,28.2 38.7,28.5 38.6,28.8 38.5,29.1 38.3,29.4 38.1,29.7 37.9,29.9 37.7,30.1 37.4,30.3 37.2,30.5 36.9,30.7 36.6,30.8 36.3,30.9 35.9,31.1 35.6,31.2 35.3,31.2 34.9,31.3 34.6,31.4 34.2,31.5 33.9,31.6 33.5,31.7 33.2,31.8 32.8,31.9 32.5,32.1 32.2,32.2 31.9,32.4 31.6,32.6 31.2,32.8 30.9,33.0 30.7,33.2 30.4,33.4 30.1,33.6 29.8,33.7 29.5,33.9 29.2,34.0 28.9,34.1 28.6,34.2 28.3,34.3Z"/><path className="bh-stem" d="M39.2,26.1 40.0,26.6 40.6,27.1 41.1,27.7 41.4,28.3 41.5,28.9 41.5,29.4 41.3,29.9 41.0,30.3 40.5,30.5 39.8,30.7 39.3,30.7 38.9,30.6 38.7,30.4 38.5,30.2 38.4,30.0 38.5,29.8 38.6,29.5 38.9,29.3 39.4,29.2 40.0,29.2 40.1,29.0 39.4,28.9 38.8,29.1 38.4,29.3 38.1,29.6 38.0,30.0 38.1,30.4 38.3,30.7 38.7,31.0 39.2,31.2 39.9,31.2 40.7,31.1 41.4,30.7 41.9,30.2 42.1,29.6 42.2,28.9 42.0,28.1 41.7,27.4 41.2,26.6 40.5,26.0 39.6,25.4Z"/><path className="bh-stem" d="M16.2,27.8 16.1,28.3 16.0,28.7 15.8,29.2 15.5,29.7 15.2,30.3 14.9,30.8 14.4,31.4 14.0,32.0 14.3,32.3 14.9,31.8 15.5,31.3 16.0,30.8 16.4,30.3 16.8,29.8 17.1,29.3 17.4,28.7 17.6,28.2Z"/><path className="bh-stem" d="M19.4,13.3 19.2,12.8 19.0,12.2 18.6,11.6 18.3,11.0 17.9,10.4 17.4,9.8 16.9,9.1 16.3,8.5 15.9,8.8 16.3,9.5 16.7,10.2 17.1,10.9 17.3,11.5 17.6,12.1 17.7,12.6 17.8,13.2 17.9,13.7Z"/><path className="bh-stem" d="M27.8,9.3 28.6,9.8 29.2,10.4 29.6,11.0 29.9,11.6 30.1,12.2 30.1,12.7 29.9,13.1 29.6,13.5 29.1,13.8 28.4,13.9 27.9,13.9 27.5,13.8 27.2,13.6 27.1,13.4 27.0,13.2 27.0,13.0 27.2,12.8 27.5,12.6 28.0,12.5 28.6,12.4 28.6,12.2 27.9,12.2 27.4,12.3 27.0,12.5 26.7,12.8 26.6,13.2 26.7,13.6 26.9,14.0 27.3,14.3 27.8,14.4 28.4,14.5 29.3,14.3 30.0,14.0 30.5,13.5 30.7,12.8 30.8,12.1 30.6,11.3 30.3,10.6 29.7,9.9 29.0,9.2 28.2,8.6Z"/><use href="#bh-lf3" className="bh-leaf" transform="translate(30.8 34.1) rotate(76) scale(0.56)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(35.4 31.9) rotate(86) scale(0.55)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(39.2 28.6) rotate(55) scale(0.57)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(23.1 34.4) rotate(111) scale(0.67)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(19.0 31.8) rotate(120) scale(0.64)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(16.8 27.6) rotate(129) scale(0.50)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(16.3 23.1) rotate(136) scale(0.73)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(16.7 18.9) rotate(-33) scale(0.71)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(18.0 14.6) rotate(-17) scale(0.57)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(20.9 10.9) rotate(-1) scale(0.57)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(25.4 8.9) rotate(19) scale(0.66)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(22.9 27.6) rotate(119) scale(0.52)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(20.8 22.5) rotate(128) scale(0.58)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(22.4 16.9) rotate(143) scale(0.52)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(15.6 30.5) rotate(105) scale(0.57)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(14.1 32.2) rotate(110) scale(0.56)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(17.5 10.6) rotate(-25) scale(0.52)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(16.1 8.6) rotate(-9) scale(0.54)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--seam" transform="translate(24.6 39.9) rotate(-11) scale(1.18)"/></svg>
      )}
      {part !== 'crown' && (
      <>
      <span className="bhang__link" aria-hidden="true"><svg className="bhang__link-stem" viewBox="6 40 44 11.5" preserveAspectRatio="none"><path className="bh-stem" d="M28.6,40.0 28.6,40.2 28.6,40.4 28.6,40.6 28.6,40.8 28.6,41.0 28.6,41.2 28.6,41.4 28.7,41.6 28.7,41.8 28.7,42.0 28.7,42.2 28.7,42.4 28.8,42.6 28.8,42.8 28.8,43.0 28.9,43.2 28.9,43.4 28.9,43.6 29.0,43.8 29.0,44.0 29.1,44.2 29.1,44.3 29.1,44.5 29.2,44.7 29.2,44.9 29.3,45.1 29.3,45.2 29.4,45.4 29.4,45.6 29.5,45.8 29.6,45.9 29.6,46.1 29.7,46.3 29.7,46.4 29.8,46.6 29.9,46.7 29.9,46.9 30.0,47.0 30.1,47.2 30.2,47.3 30.2,47.5 30.3,47.6 30.4,47.8 30.5,47.9 30.5,48.1 30.6,48.2 30.7,48.3 30.8,48.4 30.9,48.6 31.0,48.7 31.1,48.8 31.2,48.9 31.3,49.1 31.3,49.2 31.4,49.3 31.5,49.4 31.6,49.5 31.7,49.6 31.8,49.7 31.9,49.8 32.0,49.9 32.1,50.0 32.3,50.1 32.4,50.2 30.0,52.8 29.9,52.7 29.7,52.5 29.6,52.4 29.4,52.2 29.3,52.0 29.2,51.9 29.0,51.7 28.9,51.6 28.8,51.4 28.7,51.2 28.5,51.1 28.4,50.9 28.3,50.7 28.2,50.5 28.1,50.4 28.0,50.2 27.9,50.0 27.8,49.8 27.7,49.6 27.6,49.4 27.5,49.2 27.4,49.0 27.3,48.9 27.2,48.7 27.2,48.5 27.1,48.3 27.0,48.1 26.9,47.9 26.9,47.7 26.8,47.5 26.7,47.3 26.7,47.1 26.6,46.9 26.6,46.6 26.5,46.4 26.5,46.2 26.4,46.0 26.4,45.8 26.3,45.6 26.3,45.4 26.2,45.2 26.2,44.9 26.1,44.7 26.1,44.5 26.1,44.3 26.0,44.1 26.0,43.9 26.0,43.6 26.0,43.4 25.9,43.2 25.9,43.0 25.9,42.7 25.9,42.5 25.9,42.3 25.9,42.1 25.9,41.8 25.9,41.6 25.8,41.4 25.8,41.2 25.8,40.9 25.8,40.7 25.8,40.5 25.8,40.2 25.8,40.0Z"/></svg><svg className="bhang__link-leaf" viewBox="0 0 18 14"><path className="bh-stem" d="M8.7,8.0 C10.4,6.9 12.0,5.5 13.5,3.9 L14.2,4.5 C12.6,6.2 11.0,7.6 9.2,8.8 Z"/><path className="bh-stem" d="M8.5,7.2 C7.4,8.3 6.6,9.5 6.2,10.9 L6.9,11.1 C7.3,9.8 8.0,8.7 9.0,7.7 Z"/><use href="#bh-lf2" className="bh-leaf" transform="translate(13.9 4.0) rotate(-42) scale(1.15)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(6.4 11.0) rotate(108) scale(0.66)"/></svg></span>
      <svg ref={lab ? svgRef : canopyRef} className="bhang__canopy" viewBox="0 0 420 230" aria-hidden="true"><path className="bh-stem" d="M313.9,14.1 301.1,12.8 288.6,12.2 276.5,12.2 264.6,12.6 253.0,13.4 241.6,14.2 230.5,15.1 219.5,15.9 208.7,16.4 198.0,16.6 187.4,16.2 176.8,15.2 166.3,13.4 155.5,11.7 144.7,11.0 133.7,11.0 122.5,11.7 110.9,12.7 98.8,14.1 86.3,15.5 73.1,16.8 59.1,17.8 44.4,18.3 28.7,18.3 11.9,17.4 -5.9,15.6 -6.1,16.4 11.8,18.6 28.6,19.7 44.4,19.9 59.2,19.6 73.2,18.7 86.5,17.6 99.1,16.4 111.1,15.2 122.6,14.3 133.8,13.8 144.6,13.9 155.2,14.7 165.7,16.6 176.4,18.5 187.1,19.7 197.9,20.2 208.8,20.1 219.7,19.7 230.8,19.1 242.0,18.3 253.3,17.6 264.8,17.0 276.5,16.7 288.5,16.8 300.7,17.5 313.2,18.9Z"/><path className="bh-stem" d="M312.6,18.7 318.4,20.5 324.4,21.4 330.6,21.6 337.0,21.3 343.6,20.6 350.5,19.7 357.5,18.7 364.7,17.9 372.2,17.3 379.8,17.1 387.5,17.5 395.4,18.6 403.4,20.5 406.3,21.4 409.1,21.9 411.7,22.0 414.1,21.9 416.4,21.5 418.5,21.1 420.4,20.7 422.2,20.4 423.8,20.2 425.4,20.2 426.8,20.5 428.2,21.2 429.6,22.3 430.4,21.7 429.0,20.1 427.4,19.1 425.7,18.5 423.8,18.2 422.0,18.3 420.0,18.5 418.0,18.7 416.0,19.0 413.9,19.2 411.7,19.2 409.5,18.9 407.1,18.4 404.6,17.5 396.1,15.3 387.9,14.0 379.8,13.5 372.0,13.6 364.4,14.0 357.0,14.8 349.9,15.6 343.1,16.4 336.7,16.9 330.5,17.1 324.8,16.9 319.4,15.9 314.5,14.3Z"/><path className="bh-stem" d="M213.5,22.4 222.6,25.0 231.8,27.0 241.4,28.4 251.1,29.2 261.1,29.8 271.3,30.1 281.7,30.2 292.3,30.3 303.1,30.5 314.0,30.8 325.1,31.5 336.4,32.5 347.8,34.0 356.4,35.3 364.4,36.0 371.9,36.3 378.9,36.2 385.5,35.8 391.6,35.3 397.4,34.7 402.8,34.1 407.9,33.6 412.8,33.3 417.3,33.2 421.7,33.6 425.9,34.3 426.1,33.7 421.8,32.7 417.4,32.2 412.7,32.1 407.9,32.3 402.7,32.7 397.3,33.2 391.5,33.8 385.4,34.2 378.9,34.5 371.9,34.5 364.5,34.1 356.6,33.3 348.2,32.0 336.7,30.4 325.3,29.3 314.1,28.6 303.1,28.1 292.3,27.9 281.7,27.7 271.4,27.5 261.2,27.1 251.3,26.5 241.7,25.6 232.3,24.2 223.3,22.2 214.5,19.6Z"/><path className="bh-stem" d="M103.6,21.2 113.5,23.9 123.4,25.8 133.5,27.2 143.6,28.1 153.8,28.7 164.1,29.1 174.4,29.4 184.7,29.6 194.9,30.0 205.2,30.6 215.5,31.5 225.7,32.9 235.8,34.9 243.0,36.2 249.9,37.1 256.3,37.6 262.4,37.8 268.2,37.7 273.6,37.5 278.8,37.3 283.8,37.0 288.5,36.8 293.1,36.8 297.5,37.0 301.7,37.4 305.9,38.3 306.1,37.7 301.9,36.7 297.6,36.1 293.1,35.8 288.5,35.7 283.8,35.8 278.8,36.0 273.6,36.2 268.2,36.3 262.4,36.3 256.4,36.0 250.0,35.4 243.3,34.5 236.2,33.1 226.0,31.1 215.7,29.6 205.4,28.6 195.0,27.9 184.7,27.5 174.4,27.2 164.2,26.9 154.0,26.4 143.8,25.8 133.8,24.8 123.9,23.4 114.0,21.4 104.4,18.8Z"/><path className="bh-stem" d="M59.7,19.9 67.2,22.2 74.8,24.0 82.5,25.4 90.3,26.6 98.0,27.5 105.8,28.2 113.5,28.9 121.2,29.6 128.8,30.5 136.3,31.5 143.7,32.7 150.9,34.3 157.9,36.2 158.1,35.8 151.1,33.6 143.9,31.8 136.5,30.5 129.0,29.3 121.4,28.4 113.7,27.6 106.0,26.8 98.2,25.9 90.5,24.9 82.8,23.7 75.2,22.2 67.7,20.4 60.3,18.1Z"/><path className="bh-stem" d="M9.1,17.3 6.3,22.1 4.6,26.8 3.7,31.5 3.5,36.1 3.8,40.6 4.3,45.1 5.0,49.6 5.6,54.1 5.9,58.7 5.8,63.3 5.1,67.9 3.7,72.7 1.3,77.6 -0.4,81.4 -1.3,85.0 -1.5,88.4 -1.3,91.7 -0.7,94.8 0.1,97.8 1.0,100.5 1.9,103.1 2.5,105.6 2.9,107.8 2.8,109.9 2.1,111.9 0.8,113.8 1.2,114.2 2.8,112.2 3.6,110.1 3.8,107.8 3.5,105.4 2.9,102.8 2.1,100.2 1.3,97.4 0.5,94.5 0.0,91.5 -0.1,88.4 0.2,85.2 1.1,81.9 2.7,78.4 5.2,73.3 6.8,68.3 7.6,63.4 7.7,58.6 7.4,54.0 6.9,49.4 6.3,44.9 5.8,40.4 5.6,36.1 5.8,31.7 6.7,27.4 8.3,23.1 10.9,18.7Z"/><path className="bh-stem" d="M410.5,21.2 413.9,26.0 416.1,30.7 417.5,35.4 418.1,40.1 418.1,44.9 417.7,49.8 417.1,54.8 416.5,60.0 416.0,65.4 415.9,70.9 416.3,76.6 417.5,82.5 419.6,88.6 421.6,93.8 422.7,98.9 423.0,103.8 422.7,108.7 422.1,113.6 421.1,118.5 420.1,123.5 419.1,128.5 418.3,133.7 417.9,139.1 418.2,144.6 419.1,150.4 421.0,156.4 422.7,160.8 423.6,165.1 423.9,169.3 423.7,173.6 423.2,178.1 422.5,182.9 421.7,188.0 420.9,193.5 420.3,199.5 420.1,206.1 420.3,213.3 421.0,221.3 422.6,230.1 423.4,229.9 422.1,221.2 421.4,213.2 421.3,206.1 421.7,199.6 422.4,193.7 423.2,188.2 424.1,183.1 424.9,178.4 425.5,173.8 425.8,169.3 425.5,164.8 424.7,160.2 423.0,155.6 421.3,149.9 420.4,144.4 420.3,139.1 420.7,134.0 421.5,129.0 422.6,124.0 423.7,119.1 424.7,114.1 425.5,109.0 425.8,103.8 425.5,98.5 424.4,93.0 422.4,87.4 420.5,81.7 419.4,76.2 419.1,70.8 419.3,65.6 419.8,60.4 420.5,55.3 421.1,50.2 421.6,45.0 421.6,39.9 421.0,34.7 419.6,29.4 417.1,24.1 413.5,18.8Z"/><path className="bh-stem" d="M355.0,23.4 353.3,26.7 352.2,30.0 351.8,33.1 351.9,36.0 352.3,38.9 352.9,41.6 353.5,44.2 354.1,46.8 354.4,49.4 354.5,51.9 354.2,54.4 353.3,57.1 351.8,59.8 352.2,60.2 354.1,57.5 355.2,54.7 355.7,52.0 355.8,49.3 355.5,46.6 355.1,43.9 354.6,41.2 354.1,38.6 353.9,35.9 353.9,33.2 354.4,30.4 355.4,27.6 357.0,24.6Z"/><path className="bh-stem" d="M267.2,18.6 265.9,21.9 265.2,25.1 265.2,28.2 265.5,31.1 266.1,33.9 266.8,36.7 267.6,39.4 268.3,42.1 268.9,44.7 269.1,47.4 268.9,50.1 268.1,52.9 266.8,55.9 267.2,56.1 268.8,53.2 269.7,50.3 270.0,47.4 269.9,44.6 269.5,41.8 268.9,39.1 268.2,36.3 267.5,33.6 267.0,30.9 266.8,28.1 267.0,25.3 267.6,22.4 268.8,19.4Z"/><path className="bh-stem" d="M0.6,112.7 2.1,113.6 3.2,114.7 4.1,115.9 4.7,117.0 5.0,118.1 4.9,119.1 4.6,120.0 4.0,120.7 3.1,121.2 1.8,121.5 0.8,121.4 0.1,121.2 -0.5,120.9 -0.8,120.5 -0.9,120.1 -0.8,119.7 -0.5,119.3 0.0,118.9 0.9,118.7 2.2,118.6 2.2,118.2 0.9,118.2 -0.2,118.4 -1.0,118.8 -1.5,119.4 -1.7,120.1 -1.6,120.9 -1.1,121.6 -0.4,122.1 0.6,122.4 1.8,122.5 3.5,122.2 4.8,121.6 5.7,120.6 6.2,119.4 6.2,118.0 5.9,116.6 5.3,115.1 4.3,113.8 3.0,112.5 1.4,111.3Z"/><path className="bh-stem" d="M422.5,227.1 420.4,228.6 418.7,230.3 417.4,232.1 416.5,234.0 416.1,235.9 416.2,237.6 416.9,239.3 418.1,240.6 419.8,241.4 421.9,241.8 423.5,241.7 424.8,241.3 425.8,240.6 426.4,239.7 426.5,238.7 426.3,237.7 425.6,236.9 424.5,236.4 423.2,236.1 421.4,236.1 421.4,236.7 423.1,236.8 424.3,237.1 425.0,237.6 425.4,238.1 425.5,238.7 425.3,239.2 424.9,239.7 424.2,240.1 423.3,240.4 422.0,240.4 420.2,240.1 419.0,239.4 418.2,238.4 417.8,237.3 417.8,236.0 418.2,234.6 418.9,233.1 420.1,231.5 421.6,230.1 423.5,228.9Z"/><path className="bh-stem" d="M351.7,58.6 352.9,59.4 354.0,60.4 354.7,61.4 355.2,62.4 355.5,63.3 355.4,64.2 355.2,65.0 354.7,65.6 353.8,66.0 352.7,66.3 351.8,66.3 351.2,66.1 350.7,65.8 350.4,65.5 350.3,65.1 350.4,64.8 350.7,64.4 351.2,64.1 352.0,63.8 353.0,63.8 353.1,63.4 351.9,63.4 351.0,63.6 350.3,63.9 349.8,64.5 349.6,65.1 349.8,65.8 350.2,66.4 350.8,66.9 351.7,67.1 352.7,67.2 354.2,67.0 355.3,66.4 356.1,65.5 356.5,64.4 356.6,63.2 356.3,62.0 355.8,60.7 354.9,59.5 353.7,58.4 352.3,57.4Z"/><path className="bh-stem" d="M266.7,54.5 267.8,55.3 268.7,56.1 269.4,57.0 269.9,57.9 270.1,58.7 270.0,59.5 269.8,60.2 269.4,60.7 268.6,61.1 267.6,61.3 266.8,61.3 266.3,61.2 265.9,60.9 265.6,60.6 265.5,60.3 265.6,60.0 265.8,59.7 266.3,59.4 267.0,59.2 267.9,59.1 267.9,58.8 266.9,58.8 266.1,58.9 265.5,59.3 265.1,59.7 264.9,60.3 265.0,60.9 265.4,61.4 265.9,61.8 266.7,62.1 267.6,62.2 268.9,61.9 269.9,61.4 270.6,60.6 271.0,59.7 271.1,58.6 270.8,57.5 270.3,56.4 269.6,55.4 268.5,54.4 267.3,53.5Z"/><use href="#bh-lf2" className="bh-leaf" transform="translate(288.6 14.5) rotate(28) scale(0.80)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(253.1 15.5) rotate(91) scale(0.86)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(230.6 17.1) rotate(135) scale(1.13)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(198.0 18.4) rotate(-29) scale(0.95)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(166.0 15.0) rotate(42) scale(0.63)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(133.7 12.4) rotate(100) scale(0.63)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(122.5 13.0) rotate(145) scale(0.52)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(86.4 16.5) rotate(104) scale(0.50)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(59.2 18.7) rotate(146) scale(0.61)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(28.6 19.0) rotate(-12) scale(0.55)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(330.5 19.4) rotate(81) scale(1.04)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(336.8 19.1) rotate(32) scale(1.50)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(343.4 18.5) rotate(87) scale(1.09)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(357.3 16.7) rotate(40) scale(1.55)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(364.6 16.0) rotate(101) scale(1.23)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(372.1 15.4) rotate(33) scale(1.52)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(379.8 15.3) rotate(89) scale(1.42)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(387.7 15.8) rotate(39) scale(1.54)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(404.0 19.0) rotate(91) scale(1.52)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(406.7 19.9) rotate(39) scale(0.95)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(409.3 20.4) rotate(82) scale(1.32)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(411.7 20.6) rotate(40) scale(1.19)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(416.2 20.3) rotate(75) scale(1.50)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(418.3 19.9) rotate(42) scale(1.11)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(420.2 19.6) rotate(72) scale(1.21)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(422.1 19.3) rotate(39) scale(0.94)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(425.5 19.3) rotate(78) scale(1.23)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(427.1 19.8) rotate(56) scale(1.36)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(428.6 20.7) rotate(97) scale(0.94)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(232.1 25.6) rotate(97) scale(0.96)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(251.2 27.9) rotate(11) scale(1.12)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(281.7 29.0) rotate(84) scale(0.85)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(292.3 29.1) rotate(-5) scale(1.17)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(314.1 29.7) rotate(99) scale(1.03)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(325.2 30.4) rotate(7) scale(0.74)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(348.0 33.0) rotate(95) scale(0.69)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(364.4 35.1) rotate(2) scale(1.03)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(378.9 35.3) rotate(97) scale(0.75)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(385.4 35.0) rotate(8) scale(0.63)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(397.3 34.0) rotate(77) scale(0.60)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(407.9 32.9) rotate(21) scale(0.86)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(412.8 32.7) rotate(86) scale(0.50)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(421.8 33.1) rotate(9) scale(0.75)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(123.6 24.6) rotate(84) scale(1.06)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(143.7 26.9) rotate(13) scale(0.94)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(164.1 28.0) rotate(77) scale(0.98)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(184.7 28.6) rotate(-10) scale(1.12)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(205.3 29.6) rotate(87) scale(0.74)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(225.8 32.0) rotate(2) scale(0.98)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(243.2 35.4) rotate(87) scale(0.97)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(250.0 36.3) rotate(-4) scale(0.61)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(262.4 37.0) rotate(104) scale(0.70)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(278.8 36.6) rotate(14) scale(0.66)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(283.8 36.4) rotate(96) scale(0.66)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(293.1 36.3) rotate(4) scale(0.74)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(297.5 36.5) rotate(83) scale(0.57)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(67.5 21.3) rotate(104) scale(1.09)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(82.7 24.6) rotate(9) scale(1.31)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(90.4 25.7) rotate(99) scale(0.99)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(105.9 27.5) rotate(9) scale(1.05)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(121.3 29.0) rotate(78) scale(1.05)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(136.4 31.0) rotate(1) scale(0.93)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(143.8 32.3) rotate(82) scale(0.88)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(151.0 33.9) rotate(-2) scale(0.74)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(4.8 31.6) rotate(139) scale(1.07)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(5.3 45.0) rotate(49) scale(0.74)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(6.0 68.1) rotate(136) scale(0.63)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(0.3 81.6) rotate(54) scale(0.59)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(0.7 97.6) rotate(121) scale(0.60)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(2.4 103.0) rotate(27) scale(0.65)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(3.2 110.0) rotate(144) scale(0.67)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(419.8 40.0) rotate(136) scale(1.32)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(419.8 45.0) rotate(38) scale(1.24)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(418.8 55.0) rotate(146) scale(1.72)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(418.1 60.2) rotate(29) scale(1.21)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(417.5 70.9) rotate(133) scale(0.98)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(417.9 76.4) rotate(42) scale(1.47)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(419.0 82.1) rotate(140) scale(1.31)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(423.0 93.4) rotate(26) scale(1.05)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(424.1 98.7) rotate(130) scale(1.24)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(424.4 103.8) rotate(45) scale(1.58)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(424.1 108.9) rotate(154) scale(1.45)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(422.4 118.8) rotate(51) scale(1.36)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(421.3 123.7) rotate(164) scale(1.40)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(419.5 133.9) rotate(51) scale(1.09)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(419.1 139.1) rotate(141) scale(1.42)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(419.3 144.5) rotate(19) scale(1.01)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(422.0 156.0) rotate(138) scale(1.31)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(423.7 160.5) rotate(44) scale(1.50)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(424.8 169.3) rotate(156) scale(1.46)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(424.6 173.7) rotate(38) scale(1.37)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(424.1 178.2) rotate(148) scale(1.23)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(423.3 183.0) rotate(49) scale(0.86)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(421.6 193.6) rotate(135) scale(1.24)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(421.0 199.5) rotate(28) scale(1.28)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(420.7 206.1) rotate(151) scale(0.91)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(420.8 213.3) rotate(31) scale(1.13)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(354.3 27.2) rotate(164) scale(1.10)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(352.9 33.1) rotate(41) scale(1.00)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(352.9 33.1) rotate(140) scale(1.18)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(353.2 38.7) rotate(28) scale(0.87)"/><use href="#bh-lf2" className="bh-leaf" transform="translate(353.7 41.4) rotate(140) scale(1.10)"/><use href="#bh-lf1" className="bh-leaf bh-leaf--alt" transform="translate(354.3 44.1) rotate(26) scale(1.08)"/><use href="#bh-lf2" className="bh-leaf bh-leaf--alt" transform="translate(355.1 49.3) rotate(152) scale(0.99)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(355.1 51.9) rotate(32) scale(0.82)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(354.7 54.6) rotate(152) scale(0.85)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(353.7 57.3) rotate(54) scale(0.78)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(266.7 22.2) rotate(158) scale(0.88)"/><use href="#bh-lf1" className="bh-leaf" transform="translate(266.8 33.8) rotate(19) scale(0.82)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(268.2 39.2) rotate(139) scale(0.76)"/><use href="#bh-lf3" className="bh-leaf bh-leaf--alt" transform="translate(269.6 47.4) rotate(54) scale(0.68)"/><use href="#bh-lf3" className="bh-leaf" transform="translate(268.5 53.1) rotate(143) scale(0.62)"/><g className="bh-bloom" transform="translate(129.2 30.1) scale(1.05)"><circle cx="0" cy="0" r="2.5"/><circle cx="3.2" cy="1.7" r="1.7"/><circle cx="-2.8" cy="1.5" r="1.4"/></g><g className="bh-bloom" transform="translate(239.5 25.7) scale(0.92)"><circle cx="0" cy="0" r="2.5"/><circle cx="3.2" cy="1.7" r="1.7"/><circle cx="-2.8" cy="1.5" r="1.4"/></g><g className="bh-bloom" transform="translate(337.9 24.6) scale(0.96)"><circle cx="0" cy="0" r="2.5"/><circle cx="3.2" cy="1.7" r="1.7"/><circle cx="-2.8" cy="1.5" r="1.4"/></g><g className="bh-bloom" transform="translate(75.9 22.5) scale(1.06)"><circle cx="0" cy="0" r="2.5"/><circle cx="3.2" cy="1.7" r="1.7"/><circle cx="-2.8" cy="1.5" r="1.4"/></g><g className="bh-bloom" transform="translate(389.3 33.0) scale(0.88)"><circle cx="0" cy="0" r="2.5"/><circle cx="3.2" cy="1.7" r="1.7"/><circle cx="-2.8" cy="1.5" r="1.4"/></g></svg>
      </>
      )}
    </>
  )
}
