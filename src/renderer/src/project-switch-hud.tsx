// `<ProjectSwitchHUD/>` —— ⌘/ ⌘⇧/ 预览态的浮层。
//
// 第一版画的是一个独立浮在标签条下方的卡片,自己列一遍项目名——用户反馈这多出来一份视觉,
// 他要的是仿 macOS Cmd+Tab 更贴身的效果:**直接在原来那条标签条上**画一个跟着挪的选择框,
// 不另起一份列表。所以这版只画**一个高亮矩形**,它的位置/宽高不是自己算的虚拟布局,而是
// 量的**真实 DOM 里那个标签**的 `getBoundingClientRect()`——选中「日常」就量
// `.ptabs__tab--daily`,选中别的项目就量 `[data-flip="<id>"]`(标签条本来就给每个非日常
// 标签打了这个属性,`useFlip` 那套 FLIP 动画在用,这里顺手复用,不用另发明一套定位方式)。
//
// 没有 props(该画什么是自己订阅的 module-level 状态,见 `project-switch.ts`),包一层 memo,
// 于是 App 每次渲染连它的渲染函数都不会进(空 props 恒等浅比较相等)。

import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { usePreviewPopoverWhile } from './preview-popover'
import { useProjectSwitchView, type ProjectSwitchView } from './project-switch'
import { PopoverPortal } from './ui-shared'

function rectOfTab(p: { id: string; kind: string } | undefined): DOMRect | null {
  if (!p) return null
  const el =
    p.kind === 'general'
      ? document.querySelector<HTMLElement>('.ptabs__tab--daily')
      : document.querySelector<HTMLElement>(`.ptabs [data-flip="${CSS.escape(p.id)}"]`)
  return el ? clippedRect(el) : null
}

function clippedRect(el: HTMLElement): DOMRect {
  const r = el.getBoundingClientRect()
  // 横向裁到标签条的可视范围里。标签条装不下时会横滚(App.tsx 的 ProjectTabs),预览项可能
  // 正在滚进来的半路上 —— 不裁的话框照着标签的真实坐标画在条外面,压在「+」和右侧用量那一簇上
  // (2026-12-21 用户截图就是这个样子)。整个都在条外(还没滚到)就收成贴边的 0 宽,
  // 随着标签滚进来再长开 —— width 本来就有 transition,看起来是从边上滑出来的。
  const box = el.closest('.ptabs__scroll')?.getBoundingClientRect()
  if (!box) return r
  const left = Math.min(Math.max(r.left, box.left), box.right)
  const right = Math.max(Math.min(r.right, box.right), box.left)
  return new DOMRect(left, r.top, right - left, r.height)
}

/** 标签在屏上的位置一动,框就得重新量。两种动法:
 *  · 标签条自己滚 —— 预览项滚进视野的那 ~300ms 里标签在动(scroll 事件);
 *  · 整条被挤着挪 —— `.ptabs` 在标题栏里居中,两侧任何一块变宽变窄它都跟着平移。
 *    实测:预览中途右侧用量 pill 收起(86px → 0),整条右移 43px,框留在原坐标,
 *    偏出半个标签(e2e/project-switch-probe.mjs PS2)。位置变化本身没有事件可听,
 *    改听"标题栏这一行里谁的尺寸变了"—— ResizeObserver 挂在 `.ptabs` 的父元素和它的每个孩子上。
 *  两路都 rAF 合并:smooth 滚动每帧都发 scroll,一帧量一次就够。 */
function useFollowStripMoves(active: boolean, remeasure: () => void): void {
  const fn = useRef(remeasure)
  fn.current = remeasure
  useEffect(() => {
    if (!active) return undefined
    const strip = document.querySelector<HTMLElement>('.ptabs__scroll')
    if (!strip) return undefined
    let raf = 0
    const onMove = (): void => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        fn.current()
      })
    }
    strip.addEventListener('scroll', onMove, { passive: true })
    const row = strip.closest('.ptabs')?.parentElement
    // observe() 之后会立刻补发一次"初始尺寸"(所有被挂的元素合在同一次回调里)——那不是变化,
    // 而且会抢在 useTabAnchorRect 的"先摆当前标签、下一帧再滑过去"之前把框直接量到目标上,
    // 第一下的滑入就没了。吞掉这一次。
    let primed = false
    const ro = row
      ? new ResizeObserver(() => {
          if (primed) onMove()
          primed = true
        })
      : null
    if (row && ro) {
      ro.observe(row)
      for (const c of row.children) ro.observe(c)
    }
    return () => {
      strip.removeEventListener('scroll', onMove)
      ro?.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [active])
}

/** 当前预览选中的那个标签,在真实标签条里的矩形——`position: fixed` 直接照抄这份坐标,
 *  不用另外换算相对容器的 left/top。量不到(理论上不会,标签条常驻;拖拽/关闭中间态除外)
 *  就返回 `null`,调用方据此不画,免得叠在 (0,0)。
 *
 *  **首次进入预览态要从"当前真正生效的标签"动画过去,不能凭空出现在第一个预览格上**——
 *  用户反馈过这一点:连按的第 2/3 下框会滑,但第 1 下是直接出现在目标格,像"少了一节"。
 *  原因是 CSS transition 只对"已存在的元素属性变化"生效,元素刚挂载的那一帧没有旧值可
 *  过渡。所以第一次激活时分两步:这一帧先把框摆到 `.ptabs .is-active`(当前生效的标签)
 *  上——没有 transition 但反正它和视觉上"现在选中的就是它"完全重合,肉眼看不出来是
 *  "摆上去"还是"一直在那";下一帧(rAF,已经过一次绘制)再挪到第一个预览目标,这次
 *  框已经在 DOM 里了,transform 变化正常触发过渡。 */
function useTabAnchorRect(view: ProjectSwitchView | null): DOMRect | null {
  const [rect, setRect] = useState<DOMRect | null>(null)
  const wasActive = useRef(false)
  useLayoutEffect(() => {
    if (!view) {
      wasActive.current = false
      setRect(null)
      return undefined
    }
    const targetRect = rectOfTab(view.order.find((x) => x.id === view.selectedId))
    if (!wasActive.current) {
      wasActive.current = true
      const originEl = document.querySelector<HTMLElement>('.ptabs .is-active')
      setRect(originEl ? clippedRect(originEl) : targetRect)
      const raf = requestAnimationFrame(() => setRect(targetRect))
      return () => cancelAnimationFrame(raf)
    }
    setRect(targetRect)
    return undefined
    // `view?.phase` 也放进依赖:切到 fading 那一刻目标项目刚渲染完(is-active 状态换到它
    // 身上,字重/图标颜色可能变,理论上宽度也可能跟着抖一点)——借这次重渲染顺手再量一次,
    // 淡出前框贴的是"渲染完毕之后"的真实矩形,不是提交前那一帧的旧尺寸。
  }, [view?.selectedId, view?.order, view?.phase])
  // 滚动期间逐帧重量。框身上那条 0.12s 的 transform/width transition 会让它略微追着标签走,
  // 滚停之后最后一次量到的就是落点 —— 不需要预先算滚动终点。
  useFollowStripMoves(view != null, () => {
    if (!view) return
    setRect(rectOfTab(view.order.find((x) => x.id === view.selectedId)))
  })
  return rect
}

export const ProjectSwitchHUD = memo(function ProjectSwitchHUD(): React.JSX.Element {
  const view = useProjectSwitchView()
  const active = view != null
  // 原生预览是 WebContentsView,永远画在窗口 HTML 之上(见 preview-popover.ts 头注)——
  // 高亮框贴着标签条,几何上够不到预览区,但成本几乎为零,无脑加这一行换一份保险。
  usePreviewPopoverWhile(active)
  const rect = useTabAnchorRect(view)
  const selectedName = view ? (view.order.find((p) => p.id === view.selectedId)?.name ?? '') : ''
  return (
    <PopoverPortal>
      {/* 读屏那一句 —— 同 TabNum / which-key 的做法:真正报出去的是这一句摘要,不是让读屏
          逐字念标签条。role="status" 的元素必须常驻 DOM 才可靠播报。 */}
      <span className="projswitch__sr" role="status">
        {view ? `预览切换到 ${selectedName}` : ''}
      </span>
      {view && rect && (
        <div
          className="projswitch"
          style={{
            width: rect.width,
            height: rect.height,
            transform: `translate(${rect.left}px, ${rect.top}px)`,
            // `fading` 阶段目标项目已经真正渲染完了(见 project-switch.ts 的 commit()),
            // 这一下才把 opacity 拉到 0 —— CSS 那条 transition 负责"逐步"淡出的观感,
            // 多久之后真的从 DOM 消失由状态机的 FADE_MS 计时器管,两边时长要对得上。
            opacity: view.phase === 'fading' ? 0 : 1
          }}
          aria-hidden="true"
        />
      )}
    </PopoverPortal>
  )
})
