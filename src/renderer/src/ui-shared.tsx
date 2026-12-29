// Cross-domain UI helpers shared by App.tsx (chat) and editor/ (code tab).
// Kept dependency-light (NO monaco/xterm imports) so importing them never pulls the
// editor's heavy deps into the main bundle — that separation is what lets editor/ be
// lazy-loaded (设计文档 P3-15/16).
import {
  Children,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import DOMPurify from 'dompurify'
import { parseMarkdown } from '../../shared/markdown-desktop'
import { diffLines, type DiffHunk, type DiffRowT } from '../../shared/diff-lines'
import type { TodoItem } from '../../shared/agent'
import { defaultKeybindings, keySignature, type KeybindAction } from '../../shared/store'
import { liveDirectAliases } from '../../shared/key-aliases'
import { leaderCrumbs, liveLeaderAliases, reachableHere } from '../../shared/leader'
import type { MatchRange } from '../../shared/path-match'
import { looksLikeDiagram } from '../../shared/svgbob-normalize'
import { LAYOUTS, type LayoutId } from '../../shared/layouts'
import { PANEL_IDS, type PanelId } from '../../shared/panels'
import { layoutLinesVector } from './layout-glyph'
// ⚠️ 只取类型 —— `import type` 编译后整条消失,`./mermaid-blocks` 该动态加载还是动态加载。
import type { MermaidResult } from './mermaid-blocks'
import { hasDiagramFence } from './diagram-langs'
import { colorAnsiBlocks } from './ansi'
import type { GlyphName } from '../../shared/glyph-slots'
import { listNavKey, moveActive, rowNavKey, type ListNav } from './list-nav'
import { MdToc } from './md-toc'
import { taskMarks, toggleTaskMark } from './md-task-toggle'
import { useBlockEdit } from './md-block-edit'
import { useMdImages, type MdImageReader, type MdRemoteImageReader } from './md-images'
// 只引类型:diagram-blocks 本体是懒加载的(带着 DOMPurify)
import type { DiagramTextReader } from './diagram-blocks'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { CommentableRows, ReviewKeyCtx, type ReviewRow } from './review-ui'
import { isTypingTarget } from './typing-heartbeat'

/**
 * Mount a click-point popover (right-click menu — anything positioned from clientX/clientY
 * with `position: fixed`) on `document.body` instead of where it sits in the component tree.
 *
 * WHY this must be a mechanism and not "remember to do it": `position: fixed` is only
 * relative to the VIEWPORT while no ancestor establishes a containing block, and
 * 壁纸模式 gives `.pane--chat` / `.pane--preview` a `backdrop-filter` — which does exactly
 * that. Measured (1280×800, blur 16px): the file-tree menu asked for (897, 746) and landed
 * at (1658, 804) — displaced by the preview pane's own top-left (761, 58), i.e. off-window.
 * The symptom is the worst kind: 右键"没反应" (the menu renders, just nowhere you can see it).
 * The same property also traps the menu inside the pane's stacking context, so no z-index
 * can lift it over a drawer/overlay. On body, both problems are structurally impossible.
 *
 * Ref-based outside-click dismissal keeps working (a ref points at the real DOM node), and
 * React events still bubble along the component tree, not the DOM tree.
 */
function PopoverPortal({ children }: { children: ReactNode }): React.JSX.Element {
  return createPortal(children, document.body)
}

/**
 * 把一层「盖住标题栏以下那整块」的浮层挂到 `.panes` 上,而不是它在组件树里待的地方。
 *
 * 同一个坑的第三次:上面 PopoverPortal 那段讲的是 `position: fixed`,这里是 **`absolute`** ——
 * `backdrop-filter` 建立的包含块对两者**一视同仁**。壁纸模式给 `.pane--chat` /
 * `.pane--preview` / `.sidebar` 都加了 `backdrop-filter`(即使模糊半径被滑到 0,那条
 * `saturate(1.3)` 一直在),于是长在 `.editor` 里的 `absolute; inset:0` 会贴着**右侧面板**
 * 而不是 `.panes` 铺开 —— 表现就是"弹窗只占右半屏"(用户 2026-08-14 报的)。
 * 症状恶心在**不报错**,而且**只在开了壁纸的机器上才出现**:关掉壁纸怎么看都是对的。
 *
 * 为什么落 `.panes` 而不是 body:`.panes` 的盒子恰好就是"标题栏下面那整块",一个魔数都不用;
 * 落 body 就得把标题栏高度(47px,由徽章高度反推出来的)抄第二份,而那个数一改就烂。
 * 标题栏必须够得着 —— 上面挂着项目切换和用量药丸。
 *
 * ⚠️ 代价:节点离开了 `.editor`,于是"非活跃项目整棵 display:none ⇒ 浮层跟着隐藏"这条白拿的
 * 性质没了。调用方**必须**自己带上 `active` 判断,否则切到别的项目时这一层还赖在屏幕上。
 */
function PanesPortal({ children }: { children: ReactNode }): React.JSX.Element {
  // 查询放在**渲染时**而不是 mount 时的 useMemo:调用方是 `.panes` 的后代,首次 mount 的渲染
  // 阶段那个节点还没进文档,useMemo 会把 null 永久缓存下来。
  return createPortal(children, document.querySelector('.panes') ?? document.body)
}

/** 浮层打开后多久之内的焦点变动不算"去了别处"(见 AnchoredPopover 里 onFocusIn 那段)。 */
const FOCUS_SETTLE_MS = 300

/**
 * {@link AnchoredPopover} 为什么收起 —— 原样交给调用方的 `onClose`。
 *
 *  · `'focus-out'`     焦点已经去了浮层和锚点按钮之外(⌥M b s 开草稿纸、开 helm、快捷键切面板)
 *  · `'outside-click'` 鼠标在浮层和锚点按钮之外按下
 *  · `'cancel'`        取消链(Esc / ⌃G,见 cancel-stack.ts)
 *  · `'resize'`        窗口尺寸变了(定位是打开那一刻量的,变了就作废)
 *
 * 为什么要把原因交出去(B7,2026-11-07):有的调用方收起时会把焦点还给锚点按钮(键盘用户
 * 按 Esc / 选完一项之后要能接着走),而 `'focus-out'` 那一刻焦点**已经**落在人去的地方了 ——
 * 照样还的话,就是"开着预览配色菜单按 ⌥M b s:草稿纸开了,焦点被拽回按钮,打的字一个都进不去"。
 * 「为什么关」只有这里确切知道。排掉的另一条路:让调用方在 close() 里自己看
 * `document.activeElement` 在不在外面 —— Esc / 选中一项那一拍焦点还在浮层**里面**,而浮层
 * 根节点(boxRef)调用方拿不到,分不出"在浮层里"和"在别处";要么再往外递一个 ref,要么学
 * tasks.tsx 的 `useReturnFocusOnClose` 挪到卸载之后再判(焦点掉回 body 才还)—— 两条都比
 * 递一个原因绕,后者还把回焦从同步挪进了卸载后的 effect,时序上的改动面大得多。
 * 不关心焦点的调用方照旧写 `() => setOpen(false)`,多出来的参数忽略即可。
 */
type PopoverCloseReason = 'focus-out' | 'outside-click' | 'cancel' | 'resize'

/**
 * 挂在某个按钮下面的浮层外壳:portal 到 body、按锚点定位、clamp 进视口、点外面/Esc/焦点去了别处关掉。
 *
 * ⚠️ 两条都是踩出来的,别自己重写一遍:
 *  ① **必须 portal** —— 壁纸模式给面板加了 `backdrop-filter`,那让面板成为 `position:fixed`
 *    的包含块**和**层叠上下文:不 portal 的浮层会按面板左上角定位(实测偏出窗口 897→1658),
 *    而且 z-index 再高也压不过秘书抽屉与弹窗(文件树右键菜单栽过一次);
 *  ② 关闭听 **mousedown 的捕获阶段**,不听 click —— 浮层里翻月/切筛选会重建按钮,被点的节点
 *    在 click 冒泡到 document 之前就已脱离文档,`closest` 沿一棵已分离的子树永远找不到祖先,
 *    "点在自己身上"会被判成"点在外面",浮层当场关掉(表现是"一翻月日历就没了")。
 *
 * 定位先渲染到屏外再量真实尺寸(所以第一帧不会闪一下)。when-picker.tsx 里有一份更早的同类
 * 实现(它还带打字栏的焦点管理),新的浮层请用这个壳。
 */
function AnchoredPopover({
  anchor,
  onClose,
  className,
  align = 'left',
  role,
  children
}: {
  anchor: HTMLElement
  /** `reason` 见 {@link PopoverCloseReason}。收起时要把焦点还给按钮的调用方,`'focus-out'` 时别还。 */
  onClose: (reason: PopoverCloseReason) => void
  className: string
  /**
   * 'right' = 浮层右缘对齐按钮右缘(靠窗口右侧的按钮该往左展开)。
   * 'beside-left' = 整个浮层放在锚点**左外侧**、顶对齐(不往下盖)—— 给"浮层里悬停一行,锚点里
   * 对应那块要亮给你看"的用法:往下展开会正好盖住要亮的东西(时间栏的「核对秘书猜的」,2026-11-17)。
   */
  align?: 'left' | 'right' | 'beside-left'
  /** 传给浮层根节点的 `role`(如 `"menu"`)。可选 —— 大多数调用方不需要。 */
  role?: string
  children: ReactNode
}): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  // 挂载时刻,不随下面那个 effect 重跑(onClose 换引用就会重跑)而刷新。
  const [openedAt] = useState(() => performance.now())

  // 落在锚点下方还是上方。**粘住**:定下一边之后,只有那一边放不下了才换边 —— 否则收起一行
  // 变矮了就从上面跳回下面,人的鼠标正对着的那一行瞬间跑没了。
  const sideRef = useRef<'below' | 'above' | null>(null)
  // 落位**那一刻**在哪一边 —— 只定一次,之后换边也不改。它是入场动画的选择器
  // (`data-anchored-enter`,见 styles.css ⑤b):落在上方的纯淡入,其余照旧上滑。
  // 不直接渲染 sideRef:换边会改 animation-name,而 animation-name 一变动画就**重播一遍**,
  // 用着用着浮层忽然又淡入一次。
  const [enterSide, setEnterSide] = useState<'below' | 'above' | 'beside' | null>(null)

  // ⚠️ 不能只在挂载时量一次(2026-11-22,「记忆」浮层底部被窗口切掉)。内容异步到货的浮层
  //    (ContextBreakdownView 挂载时只有一行「正在逐类计数…」,几秒后才换成十几行分项)
  //    按矮的那版定了位:锚点在窗口底部 ⇒ 落到上方、`top` 按矮高度算死 ⇒ 内容到货后往**下**长,
  //    直接长出窗口;摊开一行同理。所以盯住浮层自己的尺寸,变了就按新尺寸重新落位。
  //    只改 left/top、不改尺寸,ResizeObserver 不会自激。
  useLayoutEffect(() => {
    const place = (): void => {
      const r = anchor.getBoundingClientRect()
      const box = boxRef.current?.getBoundingClientRect()
      const w = box?.width ?? 300
      const h = box?.height ?? 320
      let next: { left: number; top: number }
      let at: 'below' | 'above' | 'beside' = 'beside'
      if (align === 'beside-left') {
        next = { left: Math.max(6, r.left - w - 6), top: Math.max(6, Math.min(r.top, window.innerHeight - h - 6)) }
      } else {
        const want = align === 'right' ? r.right - w : r.left
        const left = Math.max(6, Math.min(want, window.innerWidth - w - 6))
        const below = r.bottom + 6
        const fitsBelow = below + h <= window.innerHeight - 6
        const fitsAbove = r.top - h - 6 >= 6
        let side = sideRef.current
        if (side === null) side = fitsBelow ? 'below' : 'above'
        else if (side === 'below' && !fitsBelow) side = 'above'
        else if (side === 'above' && !fitsAbove && fitsBelow) side = 'below'
        sideRef.current = side
        at = side
        next = { left, top: side === 'below' ? below : Math.max(6, r.top - h - 6) }
      }
      setEnterSide((s) => s ?? at)
      // ⚠️ 先直接写 DOM,再 setPos(2026-12-22,「记忆」浮层打开时按钮下面闪一道黑边)。
      //    ResizeObserver 回调跑在这一帧的 layout 之后、paint 之前,而在这里 setPos 拿到的是
      //    DefaultLane —— React 把那次渲染排进下一个宏任务,**这一帧已经按旧 top 画出去了**:
      //    分项到货、浮层长高,上沿却还在矮版本算的位置 ⇒ 整块往下长,下沿连阴影一起盖在记忆表
      //    和输入框那排按钮上,下一帧才跳回去。直接改 style 是同步的,同一帧就落在新位置。
      //    setPos 照样要 —— 之后任何一次重渲染都按 state 写 style,state 不跟上会把它写回旧值。
      //    挂载那一次(layout effect 里)本来就是同步渲染,这里多写一次无害。
      const el = boxRef.current
      if (el) {
        el.style.left = `${next.left}px`
        el.style.top = `${next.top}px`
      }
      setPos((p) => (p && p.left === next.left && p.top === next.top ? p : next))
    }
    place()
    const box = boxRef.current
    if (!box || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(place)
    ro.observe(box)
    return () => ro.disconnect()
  }, [anchor, align])

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement | null
      if (t && (boxRef.current?.contains(t) || anchor.contains(t))) return
      onClose('outside-click')
    }
    // ⚠️ **Escape 不在这儿收了**(2026-08-14)—— 走统一的取消链(renderer/cancel-stack.ts),
    // 见下面那句 useCancelable。原先这里自己听 keydown 并 stopPropagation,那正是当初
    // 「18 处各管各的 Escape」里最典型的一处:每个浮层各拦各的,谁先挂上谁赢,
    // 而"一记 Esc 到底关掉了几层"没有任何一处说得清。
    //
    // **焦点去了别处也关**(2026-11-03,用户报:点开右下角「本对话文件」后按 M-s,草稿纸弹出来了,
    // 那张清单还浮在草稿纸上面)。只听 mousedown 的话,键盘把人带去别的地方(M-s 草稿纸、
    // ⌥M 开 helm、快捷键切面板)浮层一概不知道 —— 而它的层级(--z-anchored)比那些都高,
    // 于是盖在新开的东西上面。浮层是"挂在按钮上的一次性小菜单",人去干别的了它就该收。
    // 判据和上面一样:落在浮层里或锚点按钮上不算(浮层自己 focus 搜索框 / 当前项、关闭时把焦点
    // 还给按钮,都落在这两处)。焦点掉到 body 不会派发 focusin,所以"点了浮层里一块不可聚焦的
    // 空白"不会误关。
    // ⚠️ 刚打开的那 {@link FOCUS_SETTLE_MS} 不算:开浮层这一下自己会带出焦点变动,那不是"人去干
    //    别的了"。实测(toolbar-probe T13,约一半几率):点「全部」开 runpop 后 6ms,底部终端坞
    //    那棵 Suspense 子树重新显示、终端的挂载 effect 重跑,11ms 后 autoFocus 把焦点拿走 ——
    //    没有这个窗口,浮层一闪就没。人在 300ms 内开完再去按别的键是做不到的。
    // ⚠️ 这一路报的是 `'focus-out'`,不是光秃秃的 onClose()(B7,2026-11-07):这一刻焦点已经
    //    在人去的地方了,会回焦的调用方(PreviewThemeButton / SettingsPicker)原来照样
    //    `btnRef.focus()`,把草稿纸刚拿到的焦点拽回按钮。见 PopoverCloseReason。
    const onFocusIn = (e: FocusEvent): void => {
      if (performance.now() - openedAt < FOCUS_SETTLE_MS) return
      const t = e.target as Node | null
      if (t && (boxRef.current?.contains(t) || anchor.contains(t))) return
      onClose('focus-out')
    }
    // 原来是 `addEventListener('resize', onClose)` —— 调用方的 onClose 会收到一个 Event 对象
    // 当参数。有了 reason 之后那就是一个"不属于任何一种原因"的值,所以包一层。
    const onResize = (): void => onClose('resize')
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      window.removeEventListener('resize', onResize)
    }
  }, [anchor, onClose, openedAt])

  // 进取消链。挂载 = 开着,所以恒返回 true(「我处理了」)。
  // 收编在**这一个公共原语**里,所有用 AnchoredPopover 的浮层一起进链 —— 这是整批收编里
  // 杠杆最大的一处。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    onClose('cancel')
    return true
  })

  return (
    <PopoverPortal>
      {/* ⚠️ `data-anchored="placed"` 是**入场动画的钩子**,不是样式开关。它必须等 `pos` 算出来
          才挂上 —— 上面那个 layout effect 先把浮层渲染到屏外(-9999)量真实尺寸,再定位。
          把动画直接挂在这个 div 上的话,那 0.12s 全在屏外播完了,落位那一下反而是硬切
          (而"第一帧不会闪"正是那个两阶段结构换来的,别把它白白浪费掉)。
          规则在 styles.css 的「谁用哪个词」那一段;`runpop` / 月历 / 筛选面板一起受益。 */}
      <div
        className={className}
        role={role}
        data-anchored={pos ? 'placed' : undefined}
        data-anchored-enter={enterSide ?? undefined}
        ref={boxRef}
        style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
      >
        {children}
      </div>
    </PopoverPortal>
  )
}

// Render markdown → sanitized HTML for dangerouslySetInnerHTML surfaces (the Plan-Mode
// 「方案」tab and the code tab's Markdown preview). marked has no built-in sanitizer, so
// DOMPurify is MANDATORY (Selena deliberately avoids raw-HTML injection elsewhere).
// Lives here — not App.tsx — so editor/ can reuse it without a static import of App
// (which would collapse the lazy split). marked/DOMPurify are already in the main bundle.
//
// 解析那一步(marked 的 gfm/breaks 配置)搬去了 `shared/markdown.ts`,手机端用的是同一份
// —— 不然同一条回话在两块屏上换行都不一样。**过滤这一步留在各端**:手机那边买不起
// DOMPurify 的体积,改成解析前把 `<` 转义掉(见那个文件的头注释)。
/** 模块级 = 引用稳定(useMdImages 拿它当缓存身份)。测试环境没有 window.api,当拉不到。 */
const fetchRemoteImage: MdRemoteImageReader = (url) =>
  window.api?.fs?.fetchRemoteImage ? window.api.fs.fetchRemoteImage(url) : Promise.resolve(null)

function renderMarkdown(md: string, source = false): string {
  return DOMPurify.sanitize(parseMarkdown(md, source))
}

/**
 * 一块渲染好的 markdown。**所有 dangerouslySetInnerHTML 的正文面板都必须走它**,
 * 不要再自己写 `<div dangerouslySetInnerHTML={{ __html: renderMarkdown(x) }} />`。
 *
 * 理由是一个能吞掉用户选区的坑(2026-08-05 用户报「秘书的回答复制不了」):
 *
 *  * `{{ __html: … }}` 是**每次渲染新建的对象字面量**,而 React 19 的 updateProperties
 *    对 props 只做**引用比较**(`lastProp !== nextProp`)—— 引用永远不等,于是每一次
 *    重渲染都会无条件 `setInnerHTML`,**哪怕 HTML 字符串一个字都没变**(React 18 还会
 *    比一次字符串,19 没了)。实测:MutationObserver 记到同一个 <div> 的 <p> 被移除又
 *    加回,而前后 innerHTML 完全相同。
 *  * innerHTML 一重写,落在里面的 Selection 就被折叠成一个点(rangeCount 仍是 1、
 *    toString() 变空)。用户拖好选区正要按 ⌘C,面板里任何一处无关的状态更新(简报到货、
 *    计时器跳一秒、按一下 ⌘)都会让他复制到一片空气 —— 不报错、不留痕。
 *
 * `memo` 才是解药:文本没变就**连渲染都不进**,React 自然碰不到那段 DOM。仅仅把
 * renderMarkdown 用 useMemo 包起来是**不够**的(对象字面量照样是新的)。
 *
 * @param path 这份 markdown 是磁盘上的**哪个文件**(项目相对路径)。它同时喂三件事:
 *   · `data-md-base`(= 这个文件所在的目录):正文里的相对链接(`[比稿](design-mockups/x.html)`)
 *     点下去才落到项目里的那个文件 —— 不传的话浏览器按**页面自己的 base URL** 解析,打包版
 *     解析成 `file://…/out/renderer/…` 然后被链接策略拒掉(点了一动不动),dev 版解析成
 *     localhost 摊进右侧预览。解析在 md-links.ts,接线在 link-open.tsx。
 *   · `data-doc-path`(= 这个文件本身):跳转栈的采集点靠它认出"我此刻在看哪份文档"
 *     (jump-sites.ts 的 currentSite)。
 *     ⚠️ 这个属性**不只这一处挂**:html 预览那层外壳(`.editor__htmlzoom`,两块面板)
 *     2026-09-08 起也挂它,好让 ←→ 在 html 文档上也走得动。所以它的语义是「这块面板
 *     正在看的那份文件」,不是「这里有一份 markdown 正文」—— 谁要按它去找 markdown 的
 *     正文(比如想 querySelector 标题),得自己再判一次那到底是哪一种预览。
 *     html 那层外壳上还会多出 `data-doc-anchor` / `data-doc-scroll`(iframe 里那座桥报
 *     上来的位置,见 editor/html-doc-bridge.ts);**这块 markdown 上永远没有那两个** ——
 *     采集正是靠"有没有那两个属性"来分这两种预览的(jump-sites.ts 的 currentSite)。
 *   · 软折行要不要当 `<br>`(见 shared/markdown.ts 里 `source` 的注释)。
 *
 *   ⚠️ **一个 prop 喂两个属性是刻意的。** 2026-09-07 之前这儿收的是 `baseDir`,调用方各写
 *   一次 `dirName(path)`;而跳转栈要的是文件本身,于是要么再加一个 prop(两个 prop 说同
 *   一件事,能对不上 —— 表现是"目录对了但跳转栈记的是另一个文件"),要么就在这儿收全的
 *   那一个、自己派生出目录。选后者。
 *
 *   没有确定文件的面板(方案 tab、秘书那块)**就别传**:那儿的正文不是某个文件的内容。
 *
 * @param toc 右缘那条**悬浮目录**(默认收起成一列刻度,光标移上去才展开)。只给**文件预览**开
 *   (2026-08-31 用户要的就是那儿):方案 tab 和秘书那块的正文是几段话,给它们挂目录只是
 *   在右缘多一条竖线。开它会在外面多包一层不滚的壳(见下面 `mdview-wrap` 那段),所以
 *   **不开时 DOM 一个字不变** —— 那三处面板的样式和既有单测都不该因为这个功能动一下。
 *
 * @param zoom 正文的缩放倍率(1 = 原大)。给了它才会在滚动容器**里面**多包一层承 transform 的
 *   div;**不给的话 DOM 一个字不变**(同 `toc` 那条纪律,方案 tab / 秘书那块不该因此变形)。
 *
 *   为什么是 `transform: scale()` 而不是 CSS 的 `zoom`:`zoom` 会**重排**,而正文里那些图
 *   (`.md-mermaid svg`)带着 `max-width: 100%` —— 重排后它们会照新的容器宽度**重新压一次**,
 *   净效果是"字大了、图一样糊",正好把这个功能要解决的事抵消掉。`transform` 不重排,是把
 *   排好的版整个放大:内联 SVG 是矢量的,浏览器按最终尺寸光栅化 ⇒ 放大后是**真清晰**。
 *
 *   ⚠️ transform 不参与布局尺寸,所以放大后溢出的部分要靠**祖先**的 `overflow: auto` 才滚得到
 *   —— 这里那个祖先就是调用方给的 `className`(`.editor__mdview` 自己就是 overflow:auto)。
 *   同 `.editor__htmlzoom` 那套,理由逐字相同(见 editor/preview-zoom.tsx 的文件头)。
 *
 * @param onEdit 这块预览**可以改源文件**(2026-09-24,「预览页可编辑」的阶段 0)。收到的是改过
 *   之后的**整份源文本**,调用方自己决定怎么落盘(编辑器那边 = setContent + setDirty,剩下的
 *   交给现成的 auto-save)。**不传 = 只读,DOM 一个字不变** —— 同 `toc` / `zoom` 那两条纪律:
 *   方案 tab、秘书那块、右侧那个「只读预览」共用这个组件,它们不该因为这个功能多出任何东西。
 *
 *   两档能力,都只改**源文本里的那一段**、不把 HTML 反推回 markdown(整段取舍在
 *   md-task-toggle.ts 的文件头):
 *     · 单击**任务框** → 翻那一个字符(阶段 0);
 *     · 双击**任何一块**(段落/标题/列表/引用/代码块/表格/分隔线)→ 就地开一个框改它的原始
 *       markdown,⌘↩ 保存、Esc 取消、点到别处也保存(阶段 1,见 md-blocks.ts)。
 *       双击链接和任务框**不**开框 —— 那两下本来就有各自的含义。
 *
 *   ⚠️ **必须传一个引用稳定的函数**(`useCallback`)。每次渲染新建一个箭头函数会让外面那层
 *   `memo` 恒不命中 ⇒ 每次重渲染都重写一遍 innerHTML ⇒ 正是上面那段长注释在防的"选区被折叠、
 *   ⌘C 复制到一片空气"。
 */
const MarkdownView = memo(function MarkdownView({
  text,
  className,
  path,
  toc = false,
  zoom,
  onEdit,
  editMode = false,
  commitRef,
  colorMode,
  readImage,
  readText
}: {
  text: string
  className?: string
  path?: string
  toc?: boolean
  zoom?: number
  onEdit?: (next: string) => void
  /**
   * 正文里**相对路径的图**(`![](img/x.svg)`)怎么读(2026-11-12)。给了它,那些 `<img>` 才会按这份
   * md 所在的目录读出来换成 data URL;不给 = 原样不动(浏览器按页面 base 解析 ⇒ 裂图)。整段
   * 为什么、以及它为什么不影响就地编辑,见 md-images.ts 的文件头。只有传了 `path` 才有意义。
   *
   * ⚠️ 同 `onEdit`:**必须是引用稳定的函数**(项目绑好的那份 `fs.readImage`,或 useCallback)。
   *    新建的箭头函数会让外面那层 `memo` 恒不命中,而且每次都清掉图的缓存重读一遍。
   */
  readImage?: MdImageReader
  /**
   * ```plotly 里 `"src":"data/x.csv"` 那种**相对路径的数据文件**怎么读(2026-12-17 P2,
   * diagram-blocks.ts 的 resolvePlotlySrc)。规矩同 `readImage`:只有传了 `path` 才有意义、
   * **必须引用稳定**(项目绑好的 `fs.read`,或 useCallback)—— 换引用 = 清掉已读的文件重读。
   */
  readText?: DiagramTextReader
  /**
   * 正文被**钉成**哪一档明暗(2026-10-28,「md 预览配色」的浅色纸面 / 深色两档)。不传 = 跟皮肤
   * 走,DOM 和行为一个字不变(同 `toc` / `zoom` 那条纪律)。
   *
   * 正文的颜色**不在这儿管** —— 那是调用方在外层容器上盖 `data-md-theme`、由 styles.css 在那棵
   * 子树里重定义一整套 token 完成的(见 editor/preview-theme.tsx 的文件头)。这个 prop 只为一件
   * CSS 够不着的事存在:mermaid 的配色是**烤进 SVG** 的,它得知道该按哪档画,而且钉了档就**不吃
   * 皮肤调色板**(皮肤的 `--mmd-*` 是给皮肤底色配的,放到一张 GitHub 白纸上是另一套色相)。
   */
  colorMode?: 'light' | 'dark'
  /**
   * 编辑模式(2026-09-30,「预览页可编辑」阶段 2):开着的时候**单击**任意一块就直接进块编辑,
   * 不必先双击;链接跳转、任务框打勾这两个原有的单击语义暂时失效——由这个组件把触发事件从
   * `dblclick` 换成 `click`,并放开 `useBlockEdit` 里"点在链接/任务框上不开框"那道排除。
   * 链接那半(导航)不归这个组件管——见 link-open.tsx 的 `data-md-edit-mode` 判据。
   * 只有 `onEdit` 也传了才有意义;不传 `onEdit` 时这个开关不产生任何效果。
   */
  editMode?: boolean
  /** 改块的框开着时放着「现在就收框、把字写回去」,见 md-block-edit.tsx 的 @param commitRef。 */
  commitRef?: MutableRefObject<(() => void) | null>
}): React.JSX.Element {
  // `path !== undefined` 就是「这段 markdown 是**磁盘上一个 .md 文件**的内容」——
  // 上面那段 @param 已经把这条定死了(方案 tab、秘书那块一律不传,因为那儿的正文不是
  // 某个文件)。软折行要不要当 `<br>` 正好按同一条线分,所以直接复用它,不再加第二个
  // 布尔参数让调用方两处都得记着。见 shared/markdown.ts 里 `source` 的注释。
  //
  // 根下的 md 的目录是**空串**,而空串是个合法值(= 项目根)—— 所以这里必须判
  // `undefined`,不能写 `path ? … : undefined`(那会把根下所有 md 的相对链接又弄回坏的)。
  const baseDir = path === undefined ? undefined : dirName(path)
  const html = useMemo(() => renderMarkdown(text, path !== undefined), [text, path])
  const hostRef = useRef<HTMLDivElement>(null)
  /**
   * **真正在滚的那一层**(= 调用方给的 `className`,`.editor__mdview` 自己就是
   * `overflow: auto`)。只有 `zoom` 有值时它和 `hostRef` 才是两个不同的元素。
   *
   * 它存在的理由只有一个:悬浮目录要问「此刻停在哪一节」,而那个问题只有**滚动容器**答得
   * 出来。2026-09-04 加捏合缩放时在滚动容器**里面**多包了一层 `.mdview-zoom` 承 transform,
   * `hostRef` 跟着正文进了那一层 —— 于是 MdToc 收到的是个**不滚**的元素:
   *   · `addEventListener('scroll')` 挂在它上面永远不触发(scroll 不冒泡);
   *   · 标题相对它的偏移是**常量**(它自己跟着内容一起被滚上去),于是高亮恒定停在第一条。
   * 两个加起来的表现是"那列刻度不跟着我走",而且没有任何报错。跳转栈采集当前节走的是同一
   * 条链路(jump-sites.ts 的 currentSite → md-toc.ts 的 activeHeadingId),所以这一层是
   * 两个功能共同的地基。
   */
  const scrollRef = useRef<HTMLDivElement>(null)
  // 主题变了要重画 mermaid —— 它的配色是烤进 SVG 的,改 CSS 变量救不回来。
  // 和 monaco-views 用的是同一对信号:OS 跟随靠 matchMedia,手动切换靠 selena:themechange。
  const [themeTick, setThemeTick] = useState(0)
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const bump = (): void => setThemeTick((n) => n + 1)
    mq?.addEventListener?.('change', bump)
    window.addEventListener('selena:themechange', bump)
    return () => {
      mq?.removeEventListener?.('change', bump)
      window.removeEventListener('selena:themechange', bump)
    }
  }, [])
  // 「这一帧该按哪套配色出图」的完整身份:全局主题信号 + 本块被钉的档(`colorMode`)。下面三处
  // 依赖表(mermaid、svgbob、`inner`)认的都是它而不是裸 `themeTick` —— 工具栏上给这个文件
  // 换一档,和切全局主题是同一件事:innerHTML 写回原始 `<pre>`,图按新档重画。
  const themeKey = `${themeTick}|${colorMode ?? ''}`
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    // 便宜的前置判断:99% 的 markdown 里没有图,不该为它们付一次 dynamic import 的钱
    // (import() 即使不 await 也会去拉那 2.8 MB 的 chunk)。
    if (!html.includes('language-mermaid')) return
    let live = true
    void import('./mermaid-blocks').then(({ renderMermaidBlocks }) =>
      renderMermaidBlocks(
        host,
        colorMode ? colorMode === 'dark' : isDarkTheme(),
        () => live && host.isConnected,
        !colorMode
      )
    )
    return () => {
      live = false
    }
    // themeTick 进依赖是**故意**的:它一变,上面那个 `inner` 就换一个新对象 ⇒ React 把
    // innerHTML 重写回原始的 `<pre>`,所以这儿看到的又是没渲染过的代码块,不需要自己去清理
    // 上一轮插进去的 SVG。
    // ⚠️ 这条以前靠的是"每次渲染都无条件重写",2026-09-24 那个前提**没有了**(`inner` 改成
    //    了稳定引用)。现在 `inner` 和这个 effect 依赖的是**同一对** [html, themeKey] ——
    //    改其中一处而不改另一处,表现就是"切主题后图的配色停在旧主题上"。
  }, [html, themeKey, colorMode])
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    // 同样的前置判断,但闸门比 mermaid 那条**宽得多**:除了显式的 ```svgbob,没声明语言的
    // 代码块里也可能藏着一张 ASCII 图(真实世界的图基本不标语言,见 svgbob-blocks.ts 的
    // `MAYBE`),而那种代码块在 HTML 里的特征就只有一个 `<pre`。
    //
    // 于是「有代码块的 markdown」都会拉一次这个 chunk。能接受是因为这条路的 chunk 小得多
    // —— 引擎那 458 KB 的 wasm 在**主进程**,这边只有缓存 + DOM 操作 + 一张宽度表。真正贵的
    // 是 IPC,而那一步由 `looksLikeDiagram` 在渲染层先挡掉(纯字符串运算,不过 IPC)。
    if (!html.includes('<pre')) return
    let live = true
    void import('./svgbob-blocks').then(({ renderSvgbobBlocks }) =>
      renderSvgbobBlocks(host, () => live && host.isConnected)
    )
    return () => {
      live = false
    }
    // themeTick 在这儿**只是为了补上被 React 抹掉的 DOM**,不是为了换配色 —— svgbob 那串
    // SVG 深浅两色通用(配色在 styles.css 里走 currentColor),重跑一遍全部命中缓存,
    // 一趟 IPC 都不会发。
  }, [html, themeKey])
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    // 公式(math-render.ts,KaTeX 懒加载)。前置判断同 mermaid:没有 `language-math` 就不拉那个 chunk。
    // 依赖同 svgbob:主题一变 innerHTML 被写回原始代码块,得重新排一遍(命中缓存,不重算)。
    if (!html.includes('language-math')) return
    let live = true
    void import('./math-render').then(({ renderMathIn }) => renderMathIn(host, () => live && host.isConnected))
    return () => {
      live = false
    }
  }, [html, themeKey])
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    // ```dot / ```graphviz / ```vega-lite / ```vega / ```d2(diagram-blocks.ts)。前置判断同 mermaid。
    // 依赖带 themeKey 两层用意:同 svgbob(innerHTML 被写回原始代码块,要补画);Vega 的配色烤在
    // SVG 里,换皮 / 钉纸面时要按新配色重画(缓存键里带着配色,不会拿旧图)。
    if (!hasDiagramFence(html)) return
    let live = true
    // 只有 md 文件预览给 files(有所在目录 + 读文件的口),```plotly 的 src 才读得到
    const files = baseDir !== undefined && readText ? { baseDir, read: readText } : undefined
    void import('./diagram-blocks').then(({ renderDiagramBlocks }) =>
      renderDiagramBlocks(host, () => live && host.isConnected, files)
    )
    return () => {
      live = false
    }
  }, [html, themeKey, baseDir, readText])
  // ```ansi 终端输出上色(ansi.ts)。纯字符串处理、几 KB,不值得动态加载。依赖带 themeKey 同上:
  // 换皮时 innerHTML 会被写回原始代码块,得补一遍(colorAnsiBlocks 幂等)。
  useEffect(() => {
    if (hostRef.current && html.includes('class="language-ansi"')) colorAnsiBlocks(hostRef.current)
  }, [html, themeKey])
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    // 语法高亮(code-highlight.ts)。前置判断同上:没有声明了语言的代码块就不拉 shiki。
    // 依赖 [html, themeKey] 不是为了换配色(span 上写的是 var(--hl-*),换皮自己跟着变),
    // 而是同 svgbob 那条:主题一变 `inner` 换引用 ⇒ innerHTML 被写回素色,得重新着一遍。
    if (!html.includes('class="language-')) return
    let live = true
    void import('./code-highlight').then(({ highlightCodeIn }) =>
      highlightCodeIn(host, () => live && host.isConnected)
    )
    return () => {
      live = false
    }
  }, [html, themeKey])
  // ── 任务框点一下改源文件(只有 `onEdit` 传了才活,整段 why 在上面的 @param onEdit)──
  //
  // ⚠️ **故意不写依赖数组** —— 每次渲染后都重跑。正文的 innerHTML 会在 [html, themeKey] 任一
  //    变化时被**整片重写**(见 `inner`),把这儿改出来的 `disabled=false` / `data-task-src`
  //    一起抹掉;而这个 effect 自己还要读 `text` / `zoom` / `onEdit`。维护那张依赖表迟早会漏
  //    一项,漏掉的表现是"某个操作之后框就点不动了",而且不报任何错。成本是一次 querySelectorAll
  //    + 一次行扫描,和它前面那趟 marked + DOMPurify 比可以忽略,而且没有任务框的文档在第一个
  //    判断就返回了。
  //
  // 用 layout effect 而不是 `useEffect`:innerHTML 刚被重写的那一帧里框是**灰的**(marked 出的
  // 就是 `<input disabled>`),paint 之后才去掉的话,每点一下都会闪一记灰。
  const onEditRef = useRef(onEdit)
  onEditRef.current = onEdit
  const textRef = useRef(text)
  textRef.current = text
  /**
   * 正文那一层的 innerHTML props —— **必须是个稳定引用**,不能写成 `{{ __html: html }}` 字面量。
   *
   * React 19 对这个 prop 只做**引用比较**(`lastProp !== nextProp`,字符串比较在 18 之后
   * 去掉了),所以每次渲染新建对象 = 每次渲染无条件 `setInnerHTML`。上面 memo 那段长注释讲的
   * "读者拖好的选区被折叠"就是这么来的,而 `memo` 原本挡住了它 —— 可**阶段 1 在组件内部开了
   * 一个 state**(`edit`),memo 管不到自家的 setState,那个洞又漏了。
   *
   * 不只是选区:innerHTML 一重写,mermaid / svgbob 后处理插进去的 SVG 全被抹回原始 `<pre>`,
   * 于是"双击一块开个编辑框"会让**整篇的图重画一遍**(真机上看得见地闪一下)。
   *
   * ⚠️ `themeKey`(= themeTick + colorMode)必须进依赖:换主题时**就是要**把 innerHTML 写回原始的 `<pre>`,好让下面
   *    那两个后处理 effect 拿到没渲染过的代码块重画一遍(整段在 mermaid 那个 effect 的末尾)。
   *    少了它,切主题后图的配色就停在旧主题上 —— 它的颜色是烤进 SVG 的,改 CSS 变量救不回来。
   */
  // eslint-disable-next-line react-hooks/exhaustive-deps -- themeKey 是**刻意**多出来的一项
  const inner = useMemo(() => ({ __html: html }), [html, themeKey])
  // ↑ eslint 说它"没用到" —— 对,它不参与算值,进来就是为了**换一个新对象引用**,好让 React
  //   重写 innerHTML。删掉它 lint 会安静,切主题后图的配色停在旧主题上(见上面那段 ⚠️)。
  // 相对路径的图:依赖 `inner` —— 它换引用 ⇔ innerHTML 被重写 ⇔ `<img>` 的 src 又变回了相对路径。
  // 远程图只给 md 文件预览(readImage 在 ⇔ 是文件预览),见 md-images.ts 头注「远程图」那段。
  useMdImages(hostRef, inner, baseDir, readImage, readImage ? fetchRemoteImage : undefined)
  /** 双击一块就地改(阶段 1)。整摊在 md-block-edit.tsx —— 这里只留两个接口。 */
  const { onDblClick, overlay, undoBar } = useBlockEdit({ onEdit, editMode, textRef, hostRef, scrollRef, zoom, path, commitRef })
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!onEdit || !host) return
    // 编辑模式下链接判定要用到这个标记(见 link-open.tsx 的 `data-md-edit-mode` 判据)——挂在
    // 这块正文自己身上,不挂在 hostRef 的祖先上:多份 MarkdownView 同屏时(会话 + 右侧预览)
    // 各自的开关不该互相影响。
    host.dataset.mdEditMode = editMode ? '1' : ''
    // ── 单击/双击一块 → 就地开框(阶段 1,整摊在 md-block-edit.tsx)── 编辑模式换成单击,
    // 平时是双击(整段取舍见上面 @param editMode)。
    // 跟着这个 effect 每次渲染重挂一次:handler 的闭包里有 `zoom`,挂一次就会停在旧倍率上。
    const triggerEvt = editMode ? 'click' : 'dblclick'
    host.addEventListener(triggerEvt, onDblClick)
    const offDbl = (): void => host.removeEventListener(triggerEvt, onDblClick)
    // ── 任务框(阶段 0)—— 编辑模式下整个不接,单击任务框走上面那条块编辑,不是打勾 ──
    if (editMode || !html.includes('type="checkbox"')) return offDbl
    const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    const marks = taskMarks(text)
    // 两道闸,任何一道不过就**整篇保持只读**(框仍是 marked 给的 `disabled`,点不动)。
    // 宁可"这份文件的框点不动",也不要"点了一下改到别处去" —— 后者是静默写坏用户的文件。
    //  ① 数量:源文本里扫出来的,必须和 DOM 里的 checkbox 一样多。正文内嵌的
    //     `<input type="checkbox">`(DOMPurify 放行)、或者扫描器保守跳过的一行,都会让这条不过。
    //  ② 勾没勾:逐个比对。这条挡的是数量凑巧相等但**顺序错位**的情形 —— 光数数看不出来。
    if (boxes.length !== marks.length) return offDbl
    if (!marks.every((at, i) => boxes[i].checked === (text[at] !== ' '))) return offDbl
    boxes.forEach((box, i) => {
      box.disabled = false
      box.dataset.taskSrc = String(marks[i])
    })
    const onClick = (e: Event): void => {
      const box = (e.target as HTMLElement | null)?.closest?.('input[type="checkbox"]')
      if (!(box instanceof HTMLInputElement) || box.dataset.taskSrc === undefined) return
      // 点下去的这一刻**浏览器已经把视觉状态翻过去了**。源文本翻不了(最后那道自检没过)就得
      // 还回去 —— 否则屏幕上勾着、文件里是空的,而且要等下一次重渲染才露馅。
      const next = toggleTaskMark(textRef.current, Number(box.dataset.taskSrc))
      if (next === null) {
        box.checked = !box.checked
        return
      }
      onEditRef.current?.(next)
    }
    host.addEventListener('click', onClick)
    return () => {
      offDbl()
      host.removeEventListener('click', onClick)
    }
  })
  // 根下的 md 的 baseDir 是**空串**,而空串是个合法值(= 项目根)—— 只有 undefined 才
  // 不渲染这个属性(React 对 undefined 就是不渲染)。见上面 baseDir 那行的注释。
  //
  // ⚠️ `onEdit` 也要走**多包一层**那个分支:就地编辑的那个框必须是正文的**兄弟**,不能是它的
  //    子节点 —— 正文那一层是 `dangerouslySetInnerHTML` 直出的,塞进去的任何东西都会被下一次
  //    渲染整片抹掉(MdToc 踩过同一个坑,见下面那段)。只有分成两层,外层才腾得出位置。
  const view =
    zoom === undefined && !onEdit ? (
      <div
        ref={hostRef}
        className={className}
        data-md-base={baseDir}
        data-doc-path={path}
        // ⌘F 的锚点(2026-09-14)。属性而不是类名 —— 同 `data-find-input` /
        // `data-focus-region` 那一套契约,理由见 find-doc.ts 文件头。
        data-find-doc=""
        dangerouslySetInnerHTML={inner}
      />
    ) : (
      // 接了缩放:className(= 滚动容器 + `.markdown-body` 那套排版)留在**外层**,里面
      // 多一层只承 transform 的 div。
      //  · `.markdown-body h1` 那批后代选择器照样命中(正文仍是它的后代),排版一点没变;
      //  · `data-md-base` / `data-doc-path` 也留外层 —— 链接委托和跳转栈采集都是从底下
      //    `closest()` 上查的(见 link-open.tsx / jump-sites.ts);
      //  · `hostRef` 跟着**正文**走(mermaid/svgbob 的后处理在它里面 querySelector);
      //  · `scrollRef` 留外层 —— 目录/跳转栈要问"停在哪一节",那只有滚动容器答得出来
      //    (整段理由在 scrollRef 的声明处)。
      // ⚠️ scale 为 1 时不写 style:一个恒等 transform 会凭空造出层叠上下文 + 合成层,
      //    而 99% 的时间它就是 1(同 editor/index.tsx 里 imgZoom / htmlZoom 那两处的写法)。
      <div
        ref={scrollRef}
        className={className}
        data-md-base={baseDir}
        data-doc-path={path}
        // 就地编辑那个框的定位参照(`position: relative`,见 styles.css)。只有可编辑的面板
        // 有这个属性 —— 另外三处共用 MarkdownView 的面板不该因为这个功能多出一个层叠上下文。
        data-md-editable={onEdit ? '' : undefined}
      >
        <div
          ref={hostRef}
          className="mdview-zoom"
          data-zoom-layer=""
          // ⌘F 的锚点 —— 和上面那个分支一样挂在**正文那一层**(不是外面的滚动容器):
          // clipperOf 的循环以 scope 为界,正文层在里面意味着滚动容器永远不会被误判成
          // "把命中裁掉的折叠卡"。滚动本身不受影响,revealPoint 走的是 scrollerOf(scope),
          // 它自己会往上找真正在滚的那个祖先。
          data-find-doc=""
          style={zoom !== undefined && zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: '0 0' } : undefined}
          dangerouslySetInnerHTML={inner}
        />
        {overlay}
        {/* 撤销浮条和 overlay 并排、**同一个定位参照**(滚动容器)—— 它现在贴着刚动过的那一块,
            用的就是 overlay 那套 left/top。2026-09-25 从外面那层 `.mdview-wrap` 挪进来的,
            整段理由在 md-block-edit.tsx 的 undoBar 注释里。 */}
        {undoBar}
      </div>
    )
  // ⓘ 这里的 `!onEdit` 原本是**撤销浮条要的**:它当时钉在面板右下角,需要一个不跟着正文滚的
  //    参照。2026-09-25 浮条挪进滚动容器、改成贴着改动处之后,这层壳对可编辑面板已经没有
  //    功能了 —— 但条件**故意留着**:去掉它会让"可编辑且没目录"的面板少一层 div,而这层壳还
  //    接着调用方的 flex 拉伸(见下面那条 ⚠️)。为一个空壳去动布局不值,留档在这儿。
  //    只读的那三块面板不传 onEdit,结构一点没变。
  if (!toc && !onEdit) return view
  // 目录必须住在**滚动容器外面**:调用方给的那个 className 才是滚动容器(`.editor__mdview`
  // 是 `overflow: auto`),放进去它会跟着正文滚走。而 `position: sticky` 在这儿也救不回来 ——
  // 那块正文是 dangerouslySetInnerHTML 直出的,塞进去的 DOM 会被下一次渲染整片抹掉。
  //
  // ⚠️ 这层壳自己**不滚**,只负责给目录一个定位参照(`position: relative`),并把调用方
  //    原本吃到的 flex 拉伸接住(见 styles.css 里 `.mdview-wrap`)。
  return (
    <div className="mdview-wrap">
      {view}
      {/* ⚠️ 目录要的是**滚动容器**,不是正文那一层。`zoom` 没值时两者本来就是同一个元素
          (那时只画一层 div),有值时才分家 —— 一律传 scrollRef 也行,但那要给上面那个
          分支也挂一个 ref,而"一个元素两个 ref"得写回调 ref、每次渲染换一个引用。
          按 zoom 分派是这里唯一不引入新写法的选法。整段理由在 scrollRef 的声明处。 */}
      {toc && <MdToc hostRef={zoom === undefined ? hostRef : scrollRef} html={html} />}
    </div>
  )
})

/**
 * **这段 markdown 还在一个 token 一个 token 地长出来吗。**
 *
 * `MermaidFigure` / `SvgbobFigure` 拿它决定「画不出来」这件事要不要说给人听:
 *  · 流式中(`true`)—— 一个字都不说。`flowchart LR\n  A --` 这种残缺中间态每个 token 都会
 *    经过一次,那时挂提示只会看到一行字在闪,而且说的全是假故障(下一个 token 就好了)。
 *  · 封口后(`false`)—— 该说就说。源码不会再变了,这时候不说,人看到的就只是"图没出来",
 *    没有任何线索(2026-10-12 我自己写的一张图里 `tabs[].log` 的裸方括号挂了 parse,
 *    界面上一个字的提示都没有,只能靠 jsdom 跑 `mermaid.parse()` 才查出来)。
 *
 * ⚠️ 默认是 `false`(= 会报错)。新开一处 `<ReactMarkdown components={MD_COMPONENTS}>` 时,
 *    **只有确实可能在流式的那几处**才需要套 Provider;静态文本(子代理摘要、result 卡)
 *    不套就是对的。反过来漏套会怎样:流式那一屏退化成闪字,看得见,不是静默失效。
 */
export const MdStreaming = createContext(false)

/**
 * 一张由 ```mermaid 画出来的图,给**聊天时间线**用(那儿不走 MarkdownView,是 react-markdown
 * + App.tsx 的 MD_COMPONENTS)。md 文件预览走的是另一条路 —— mermaid-blocks.ts 的 DOM 后处理。
 *
 * 和预览那条路的**唯一实质差别是流式**:她一边写你一边收,`flowchart LR\n  A --` 这种残缺
 * 中间态每个 token 都会经过一次。所以这里
 *   ① 画不出来时退回代码块,**报不报错看 `MdStreaming`** —— 流式中闭嘴,封口后挂一行红字
 *      (文案/类名和预览那条路 `mermaid-blocks.ts` 逐字一样,两条路说的是同一句话);
 *   ② 画成过一次之后,后续失败**保住上一张图**不闪回代码块 —— 也就不会去报那个错。
 * 两条都是为了让流式过程看起来是"图在长",而不是红字和代码块在打架。
 */
/**
 * `./mermaid-blocks` 的**同步**查询口,第一次动态 import 回来之后存在这儿。
 *
 * 为什么要这么绕:那个模块是 `import()` 进来的(mermaid 本体几百 kB,不能进主 chunk),所以
 * 组件**渲染期**没法直接调它。但重新挂载的那一帧要的恰恰是"这张图画出来有多高",等不起
 * `import().then()` 的那一拍 —— 等一拍就意味着这一帧先按 fallback(原样的代码块)布局,
 * 下一帧再撑成图,高度当场变一次。整段账在 shared/mermaid.ts 的 `ready` 头注里。
 *
 * 不存在"还没 import 就想查"的窘境:查得中说明这张图画过,画过就说明模块早加载了。
 */
let mermaidReadySync: ((src: string, dark: boolean) => MermaidResult | null) | null = null

/**
 * **人正按着鼠标拖选** —— 这段时间里,屏幕上已经摆好的东西一律不许再自己改变高度。
 *
 * 为什么需要这么一条全局规矩(2026-09-25 第三轮):拖选时浏览器是按**当前这一帧的布局**
 * 去算 focus 落在哪儿的。只要锚点上方有任何东西在这期间长高,当帧的 focus 就落到了别的内容
 * 上 —— 人往下划,选中的却是上面那一段。事后把 `scrollTop` 补回来救不了,因为 focus 已经
 * 按错的布局算过了(实测:补偿的 rAF 循环、甚至绘制前才跑的 ResizeObserver 都只能把 10 次
 * 采样里的 3 次坏点压小一点,压不掉)。唯一有效的做法是**那一段时间根本别让布局动**。
 *
 * 眼下 mermaid、svgbob 认这个标志(2026-09-30 补上 svgbob——两个都是"挂载时矮、异步画完
 * 才撑到几百上千像素"的东西)。图片和 ClampBody 也有类似的迟一拍,真撞上了照这个样子接进来就行。
 *
 * ⚠️ 冻的是**渲染**,不是显示:已经画好的图照常显示(`mermaidSvgReady` 那条同步路),冻住的
 *   只是"这一帧还没画的,别在这会儿画完撑起来"。所以人看到的画面是完整的,只是拖选这几秒里
 *   不再长出新的图;松手时派发 `selena:dragselect-end`,该画的接着画。
 */
export const dragSelecting = { on: false }
/** 松手了 —— 冻结期间没画的图收到这个再补画。 */
export const DRAG_SELECT_END = 'selena:dragselect-end'

function MermaidFigure({ src, fallback }: { src: string; fallback: ReactNode }): React.JSX.Element {
  const [svg, setSvg] = useState('')
  /** 最后一次**失败**的原因(单行,mermaid.ts 已经 `.split('\n')[0]` 过了)。见 `MdStreaming`。 */
  const [err, setErr] = useState('')
  const streaming = useContext(MdStreaming)
  const [themeTick, setThemeTick] = useState(0)
  useEffect(() => {
    const bump = (): void => setThemeTick((n) => n + 1)
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    mq?.addEventListener?.('change', bump)
    window.addEventListener('selena:themechange', bump)
    return () => {
      mq?.removeEventListener?.('change', bump)
      window.removeEventListener('selena:themechange', bump)
    }
  }, [])
  /** 拖选期间跳过的那次渲染,松手后靠它重来一遍(见 `dragSelecting`)。 */
  const [thawTick, setThawTick] = useState(0)
  useEffect(() => {
    let live = true
    let deferredOff: (() => void) | null = null
    // 人正按着鼠标拖选 ⇒ 这一帧别去画:画完会把这一行撑高几百像素,而他的 focus 就是按
    // **当前这一帧的布局**算的。等松手(`DRAG_SELECT_END`)再补上。整段账在 `dragSelecting`。
    if (dragSelecting.on) {
      const thaw = (): void => setThawTick((n) => n + 1)
      window.addEventListener(DRAG_SELECT_END, thaw, { once: true })
      return () => window.removeEventListener(DRAG_SELECT_END, thaw)
    }
    void import('./mermaid-blocks').then(({ mermaidSvg, mermaidSvgReady }) => {
      mermaidReadySync ??= mermaidSvgReady
      return mermaidSvg(src, isDarkTheme()).then((r) => {
        if (!live) return
        if (r.err) {
          // ⚠️ 只记下来,**这儿不判断要不要显示** —— 那是渲染期按 `MdStreaming` 决定的事。
          //   流式中途每个残缺 token 都会走到这儿,记是便宜的(一次 setState),闪才是贵的。
          setErr(r.err)
          return
        }
        // 按类型这儿 `svg` 必有值,但 TS narrow 不到(空串也是 string)。保守起见照旧闭嘴。
        if (!r.svg) return
        // 起跑时没在拖,不代表画完时也没在拖 —— 画的这几百毫秒里人随时可能按下去。
        // 同一条账,补到画完这一刻再查一遍。
        if (dragSelecting.on) {
          const thaw = (): void => {
            setSvg(r.svg)
            setErr('')
          }
          window.addEventListener(DRAG_SELECT_END, thaw, { once: true })
          deferredOff = () => window.removeEventListener(DRAG_SELECT_END, thaw)
          return
        }
        setSvg(r.svg)
        setErr('')
      })
    })
    return () => {
      live = false
      deferredOff?.()
    }
  }, [src, themeTick, thawTick])
  // 自己的 state 里没有(刚挂载/刚换主题)时,先问一下"这张图是不是早就画过了"——画过就
  // **这一帧**直接用,不留那个会让高度跳一下的中间态。只在 state 空时才查:命中一次要走
  // 12 次 getComputedStyle 取调色板,已经有图的组件没必要每次渲染都付这笔。
  const shown = svg || (mermaidReadySync?.(src, isDarkTheme())?.svg ?? '')
  // ⚠️ 退回代码块时**红字挂在代码块上面**,和 md 预览那条路同一个位置(`mermaid-blocks.ts`
  //   把 tip `insertBefore(pre)`)—— 一上来就说"这不是一张画不出来的图",别让人先读半屏源码
  //   才在末尾看到原因。`shown` 有值时一个字都不挂:图在那儿摆着,旧的失败不是现在的事(②)。
  if (!shown)
    return (
      <>
        {err && !streaming && <div className="md-mermaid-err">mermaid 画不出来:{err}</div>}
        {fallback}
      </>
    )
  return <div className="md-mermaid" data-mermaid-src={src} dangerouslySetInnerHTML={{ __html: shown }} />
}

/**
 * 一张由 ```svgbob 画出来的 ASCII 图,给**聊天时间线**用。
 *
 * 和 `MermaidFigure` 的形状一样,但少了主题那一路:svgbob 的配色在 styles.css 里
 * (见 svgbob-blocks.ts 的缓存那段),换主题不用重画,所以这儿没有 `themeTick`。
 *
 * 画不出来时原样显示代码块,提示要不要挂看**两个**条件(比 mermaid 那边多一条):
 *  ① 流式中不挂(`MdStreaming`)—— `+---` 这种残缺中间态每个 token 都会经过一次,
 *    那时挂提示只会看到一行灰字在闪;
 *  ② `declared === false` 时**永远不挂**。那是作者根本没声明语言、我们自己拿
 *    `looksLikeDiagram` 探出来当图试画的(见 `svgbobSourceOf`)——自作主张失败时挂一行
 *    "这张图没画成",等于对着一段本来就该是代码块的文本报一个不存在的故障。
 *    这条判据和 md 预览那条路的 `auto` 逐字同源,见 svgbob-blocks.ts。
 *
 * 灰字不是红字:svgbob 画不成多半是"它画不了这种东西"(目录树、内容比框宽),源码本身没错 ——
 * 和 mermaid 的**语法错**(写的人得改)不是一回事。同样照 svgbob-blocks.ts。
 */
function SvgbobFigure({
  src,
  declared,
  fallback
}: {
  src: string
  /** 作者自己写了 ```svgbob / ```bob 吗。`false` = 我们探出来的,失败时闭嘴(见上面 ②)。 */
  declared: boolean
  fallback: ReactNode
}): React.JSX.Element {
  const [svg, setSvg] = useState('')
  /** 最后一次没画成的原因。`svgbobSvg` 永不抛,失败走 `skip`。 */
  const [skip, setSkip] = useState('')
  const streaming = useContext(MdStreaming)
  /** 拖选期间跳过的那次渲染,松手后靠它重来一遍(见 `dragSelecting`)。 */
  const [thawTick, setThawTick] = useState(0)
  useEffect(() => {
    let live = true
    let deferredOff: (() => void) | null = null
    // 和 MermaidFigure 同一条账:这一行也是「挂载时矮、画完撑高」的东西,拖选期间不许长高。
    if (dragSelecting.on) {
      const thaw = (): void => setThawTick((n) => n + 1)
      window.addEventListener(DRAG_SELECT_END, thaw, { once: true })
      return () => window.removeEventListener(DRAG_SELECT_END, thaw)
    }
    void import('./svgbob-blocks').then(({ svgbobSvg }) =>
      svgbobSvg(src).then((r) => {
        if (!live) return
        if (r.skip) {
          // 同 MermaidFigure:只记,显不显示是渲染期的事。
          setSkip(r.skip)
          return
        }
        if (!r.svg) return
        if (dragSelecting.on) {
          const thaw = (): void => {
            setSvg(r.svg)
            setSkip('')
          }
          window.addEventListener(DRAG_SELECT_END, thaw, { once: true })
          deferredOff = () => window.removeEventListener(DRAG_SELECT_END, thaw)
          return
        }
        setSvg(r.svg)
        setSkip('')
      })
    )
    return () => {
      live = false
      deferredOff?.()
    }
  }, [src, thawTick])
  if (!svg)
    return (
      <>
        {skip && declared && !streaming && <div className="md-svgbob-skip">这张图没画成:{skip}</div>}
        {fallback}
      </>
    )
  return <div className="md-svgbob" data-svgbob-src={src} dangerouslySetInnerHTML={{ __html: svg }} />
}

/**
 * `children` 是不是一个 ```<lang> 代码块?是就给出源码。
 * 形状是 react-markdown 给 `pre` 的那一个 `<code className="language-xxx">源码</code>`。
 *
 * @param bare 连**没有** className 的也收(裸 ``` 围栏)。默认不收。
 */
export function fencedSourceOf(
  children: ReactNode,
  langs: readonly string[],
  bare = false
): string | null {
  const arr = Children.toArray(children)
  if (arr.length !== 1) return null
  const only = arr[0]
  if (!isValidElement(only)) return null
  const p = only.props as { className?: string; children?: ReactNode }
  const cls = p.className ?? ''
  const hit = bare && !cls.trim() ? true : langs.some((l) => new RegExp(`(^|\\s)language-${l}(\\s|$)`).test(cls))
  if (!hit) return null
  const inner = Children.toArray(p.children)
  const src = inner.map((c) => (typeof c === 'string' ? c : '')).join('')
  return src.trim() ? src : null
}

const mermaidSourceOf = (children: ReactNode): string | null => fencedSourceOf(children, ['mermaid'])

/** `$$` 公式块 / ```math 代码块(两者都是 `language-math`,见 shared/md-math.ts)→ TeX 源码。 */
const mathSourceOf = (children: ReactNode): string | null => {
  const src = fencedSourceOf(children, ['math'])
  return src === null ? null : src.replace(/\n$/, '')
}

/** 「这就是一段纯文本」的几种写法,语义上和不写语言一样。和 svgbob-blocks.ts 的 `MAYBE` 同步。 */
const PLAIN_LANGS = ['text', 'txt', 'plain', 'plaintext', 'ascii'] as const

/**
 * ```svgbob / ```bob(`bob` 是 svgbob 上游文档里的惯用写法),**外加**没声明语言的代码块里
 * 那些看着像框图的 —— 判据和降级策略见 svgbob-blocks.ts 的 `MAYBE`,两条路必须一致,不然
 * 同一段 markdown 在聊天里和在 md 预览里会长得不一样。
 *
 * 探测是**同步**的纯字符串运算,所以能放在这儿决定"要不要包成图"。流式过程里它每个 token
 * 都会跑一次:残缺的中间态多半探测不过(柱子行凑不够两行),那时照常显示代码块,等图长完整
 * 了再变成图 —— 正好是我们想要的"图在长"的观感。
 *
 * ⚠️ 返回里**必须带上 `declared`**,不能只给源码:画砸了要不要吭声全看这一位
 *   (作者声明的才吭声,我们探出来的闭嘴 —— 理由在 `SvgbobFigure` 的 ②)。
 */
const svgbobSourceOf = (children: ReactNode): { src: string; declared: boolean } | null => {
  const declared = fencedSourceOf(children, ['svgbob', 'bob'])
  if (declared) return { src: declared, declared: true }
  const plain = fencedSourceOf(children, PLAIN_LANGS, true)
  return plain && looksLikeDiagram(plain) ? { src: plain, declared: false } : null
}

export { MermaidFigure, mermaidSourceOf, mathSourceOf, SvgbobFigure, svgbobSourceOf }

/**
 * 图标按钮的公共外壳 —— **16 网格、16px、线宽 1**,照 VSCode 的图标语言。
 *
 * ⚠️ 三个数字是一套,别单独改任何一个(尤其别改回 lucide 的 24 网格 / 15px / 线宽 2):
 * 线宽 1 CSS px 的描边只在**线心落在 .5 的整数倍**时才落满整数个物理像素 —— viewBox 与
 * 渲染尺寸都是 16 时,图里写的 `.5` 就正好是屏幕上的 `.5`。24 网格缩到 15/16px 是 ×0.625/0.667,
 * 线宽变 1.25/1.33 CSS px、坐标全成分数,一条线于是摊在 2 个(Retina 上 4 个)半透明像素里 ——
 * 用户对着 VSCode 的截图报的"显得浅、不清晰"就是这个(实测:每条线的最深像素只到底色差 7,
 * 改后满墨)。**尺寸只能是 16 的整数倍**:12/13/14/15px 都会让 `.5` 落回分数。
 *
 * 画法约定(照此加新图标):
 *  * 结构线(边框、分隔、长线)一律 `.5` 坐标,外缘对称落在 `1.5/14.5`、`2.5/13.5` 这些对儿上;
 *  * 只有**居中的短竖/短横**(2-4px 的柄、"i" 的那一竖)才允许用整数坐标 —— 16px 的盒子里
 *    1px 的线不可能既居中又落满像素,取"整数"意味着 DPR≥2(Retina 的常态)满墨、DPR 1 略淡;
 *    要真居中又满墨,就把整枚图标的中心定在 8.5(如 `IconPlus`/`IconMic`/`IconBell`),
 *    代价是相对 16 的盒子偏右下半像素 —— 看不出来;
 *  * 圆/斜线本来就会抗锯齿,别为它们迁就网格;
 *  * 有机形状(闪电)用**填充**而不是描边:1px 勾边在 16px 上撑不起来。
 *
 * **不用操心宿主盒子把图标推到半像素上**(我一开始以为要操心,实测证伪):Chromium 会把 svg 的
 * 绘制原点吸附到整数像素 —— 标题栏那排的 svg 实测 `top: 20.5`(58px 的标题栏里居中 26px 的按钮
 * 再居中 16px 的图标,奇偶不匹配),而铃铛底线照样是**一行满墨**、上下两行一点墨都没有。
 * 所以按钮尺寸的奇偶、flex 分出来的 543.56 这种小数位置,都不影响图标本身的清晰度。
 */
/**
 * 16 网格图标的壳。插件皮按 `glyph` / `variant`(落成 `data-glyph` / `data-glyph-variant`)换图,
 * 名字表在 `shared/glyph-slots.ts`;核心这边只画矢量那一份。
 *
 * `underlay`:在矢量组底下垫一份同形的 `.glyph--mk`(见下面 `Multi`)。只有**原来就有各皮专属画法**
 * 的那批图标带它 —— 保持手账皮下哪些图标有马克笔底和迁成插件之前一模一样。
 */
function Svg({
  children,
  underlay,
  size = 16,
  glyph,
  variant
}: {
  children: ReactNode
  underlay?: boolean
  size?: number
  /** 图形槽位名(`shared/glyph-slots.ts`),落成 `data-glyph`。插件皮按它换图。 */
  glyph?: GlyphName
  /** 状态变体,落成 `data-glyph-variant`;空串 / 不给 = 不带这个属性。 */
  variant?: string
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1}
      strokeLinejoin="round"
      aria-hidden="true"
      data-glyph={glyph}
      data-glyph-variant={variant || undefined}
    >
      {underlay ? <Multi v={children} /> : children}
    </svg>
  )
}

/**
 * 「错位马克笔底」:`Multi` 在矢量组**前面**垫一份同形的 `.glyph--mk`,错位 .7 格,后面是矢量组
 * `.glyph--v`。默认 `display:none`(styles.css),插件皮自己决定要不要亮出来、怎么着色(手账皮:
 * 加粗到 2.6、着粉彩)。机械套用,不逐枚重画 —— 走的是描边,开放路径不会被闭合成一坨。
 *
 * 颜色按**语义**分(警告=黄油、停止=玫瑰…),表在 glyphs.tsx(barrel)里,经这个 context
 * 递进来、落成 `data-tone`;没登记的 = 不带属性 = 桃色(CSS 默认)。放 context 而不是给
 * `Multi` 加 prop:80 处调用点一处不用动,颜色决策集中在一张表上。
 */
export type GlyphTone = 'lav' | 'butter' | 'mint' | 'cyan' | 'rose'
export const GlyphToneContext = createContext<GlyphTone | undefined>(undefined)

function Multi({ v }: { v: ReactNode }) {
  const tone = useContext(GlyphToneContext)
  return (
    <>
      <g className="glyph--mk" data-tone={tone} transform="translate(.7 .7)">
        {v}
      </g>
      <g className="glyph--v">{v}</g>
    </>
  )
}

function IconCopy() {
  return (
    <Svg glyph="copy" underlay>
      {/* 前页(右下)+ 后页露出的那个 L 形轮廓(左上) */}
      <rect x="5.5" y="5.5" width="9" height="9" rx="1" />
      <path d="M10.5 5.5v-3a1 1 0 0 0-1-1h-7a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h3" />
    </Svg>
  )
}

function IconCheck() {
  return (
    <Svg glyph="check-large" underlay>
      <path d="M2.5 8.5 6 12l7.5-8" />
    </Svg>
  )
}

function CopyButton({ getText, className }: { getText: () => string; className?: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className={`${className ?? ''}${copied ? ' is-copied' : ''}`}
      title={copied ? '已复制' : '复制'}
      aria-label={copied ? '已复制' : '复制'}
      onClick={() => {
        window.api.clipboard.writeText(getText())
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      }}
    >
      {/* Non-modal feedback: the copy glyph swaps to a checkmark on success (no popup). */}
      {copied ? <IconCheck /> : <IconCopy />}
    </button>
  )
}

/**
 * 待办「完成」勾选键 —— **待办清单行与秘书抽屉的今天行共用这一枚**(2026-08-01 用户在
 * 比稿台上从三个方案里挑的「方案 A」,比过稿)。
 *
 * 之前是两处各画各的:清单里一枚 17px 空心圆(完成态填满绿 + 白色**文本字形** ✓),秘书里
 * 连圈都没有、就一个裸的文本 ✓ 且**恒显**(读起来像"已完成",实际语义是"点我完成")。
 * 同一个动作两个形状,读者会当成两种东西 —— 所以抽成一枚组件,这是这次最该修的一条。
 *
 * 三条几何纪律(与全应用的图标同一套,理由见本文件 `Svg` 的注释):
 *  * 勾是 **SVG 几何图形**,不是文本字形 `✓` —— 字形的粗细/基线由字体决定,12px 上发虚发歪;
 *  * 16 网格 = 渲染 16px(旧的 17px 不在网格上,和同行的来源图标/图章/计时键差 1px,肉眼看得出);
 *  * 完成态**不填满**:圈与勾都转绿,只有线是绿的。"已完成 40"展开是四十枚轻描的绿圈,
 *    而不是四十块盖过标题的绿油漆。
 *
 * `className` 排在共用类**前面**:两处的 e2e 都按 `className.split(' ')[0]` 认这一格
 * (`tv-check` / `butler__today-check`),顺序反了那两条就红。
 */
function TaskCheck({ className, done, label, onClick }: {
  className: string
  done: boolean
  label: string
  onClick: (e: React.MouseEvent) => void
}) {
  return (
    <button
      type="button"
      className={`${className} taskcheck${done ? ' is-done' : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={done}
      onClick={onClick}
    >
      <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true">
        <circle className="taskcheck__ring" cx="8" cy="8" r="6.4" />
        <path className="taskcheck__tick" d="M5.1 8.3 7 10.2 11 5.9" />
      </svg>
    </button>
  )
}

/**
 * agent 那份任务清单(SDK TodoWrite)每一条前面的三态记号:**方框和记号画在同一个 SVG 里**,
 * 不是「CSS border 画框 + 里面塞一个 svg」。
 *
 * ⚠️ 这是**只读状态**记号(pending / in_progress / completed 三态),和上面那枚 `TaskCheck`
 *    **不是**一回事:后者是个 `<button>`,语义是"点我完成"。形状也刻意不同(方框 vs 圆圈),
 *    免得读者把一个能点的和一个不能点的当成同类。
 *
 * 三处共用它(2026-08-19 统一):会话时间线的「更新步骤清单」块、置顶条「○ 进度」那格摊开的
 * 浮层(这两处走 App.tsx 的 `TodoList`)、以及秘书抽屉时间线里的 `ButlerTodos`
 * (`settings.tsx`)。秘书那处原先是**文本字形** `✓ / ✱ / ○` 且连方框都没有 —— 同一份数据
 * 画成两个形状,和 `TaskCheck` 头注里记的那次是同一个病,所以一并收进来。
 *
 * ── 为什么合成一个(2026-08-19)────────────────────────────────────────────────────
 * 旧写法是 `<span class=todochk>`(13px 见方 + `border: 1.2px` + flex 居中)包一个 9.5px 的
 * `<svg>`。框和记号于是活在**两套坐标系**里,各自独立走一遍设备像素对齐:
 *   · 边框 1.2px 在 2x 屏上是 2.4 个物理像素 —— Chromium 画边框会 snap(`getComputedStyle`
 *     那时报的就已经是 `1px`),四条边落在哪一侧是舍入的结果;
 *   · 记号盒子 9.5px 放在 10.6px 的内容框里 flex 居中,每边余 0.55px,也要 snap。
 * 两次舍入互不知情 ⇒ 记号在框里偏半个物理像素,而且随 DPR、页面缩放、主题(边框色一变
 * 重新合成)漂。在 13px 这个尺寸上,半个物理像素就是肉眼可见的「没居中」。
 * 合进一个 viewBox 之后,「记号在框正中」变成几何常量,浏览器只做一次变换。
 *
 * ── 坐标怎么定的 ───────────────────────────────────────────────────────────────
 * 外层 `viewBox="0 0 13 13"`:1 用户单位 = 1 CSS px,所以下面每个数都能直接对着旧 CSS 读。
 *   · 方框 `rect` 的 x/y = 0.6 = 半个笔宽 ⇒ 描边**外沿**正好落在 0 和 13,占满 13×13,
 *     和旧的 `border-box` 一致。`rx = 3.4` 而不是 4:`--r-xs: 4px` 说的是外半径,而 rect
 *     的 rx 量的是**笔画中线**的半径,差一个 0.6。
 *   · 记号走**嵌套 `<svg>`** 保留原来的 `0 0 24 24` 坐标系 —— 于是两个 path 一个字都不用
 *     改,`stroke-width: 3` 被内层 viewBox 缩成 3 × 9.5/24 = 1.19px,和改造前逐像素相同。
 *     `x/y = 1.75`、`width/height = 9.5` 就是旧 CSS flex 算出来的那个位置和尺寸
 *     (13 − 2×1.2 = 10.6 的内框里居中放 9.5 ⇒ 每边 0.55,加边框 1.2 ⇒ 1.75)。
 *
 * ⚠️ 记号一律画成**几何图形,不用字形**(`✓` / `✱`):字形的墨迹坐在自己的 baseline 上,
 *    把它的行盒居中之后墨迹本身还是浮在高处 —— 星号尤其明显。
 * ⚠️ 两个 path 的 ink 中心都必须**正好**是 (12,12),否则外面居不居中都白搭。对勾这条曾经
 *    写的是 `M20 6 9 17l-4-4`:ink bbox 是 x 5..20 / y 6..17,中心 **(12.5, 11.5)**,
 *    往右上偏了 0.5 用户单位(缩放后 0.198px)—— 这跟像素舍入无关,任何尺寸下都偏。
 *    改动就是整条平移 (−0.5, +0.5)。改这两个 d 之前先跑 `node e2e/labs/_todochk-shot.mjs`,
 *    它会量出 ink 中心相对方框内框中心的偏移,并出一张 24 倍放大图(带参考十字)。
 * ℹ️ 三处容器都写了 `align-items: flex-start`,但那是**为了写明意图**,不是保命的:svg 上的
 *    `width/height` 属性等价于非 `auto` 的 CSS 尺寸,所以 flex 默认的 `stretch` 拉不动它
 *    (`_todochk-compare.mjs` 里专门摆了一组去掉 flex-start 的对照,两组逐像素相同 ——
 *    我原先在这行写"必须,否则方框会被拉成竖长条",被那张图推翻了)。真正会出事的改法是
 *    把尺寸从属性挪进 CSS 并写成 `height: auto`,那时 stretch 才真的拉伸。
 */
function TodoMark({ status }: { status: TodoItem['status'] }) {
  return (
    <svg className={`todochk is-${status}`} viewBox="0 0 13 13" width="13" height="13" fill="none" aria-hidden="true">
      <rect className="todochk__box" x="0.6" y="0.6" width="11.8" height="11.8" rx="3.4" strokeWidth={1.2} />
      {status !== 'pending' && (
        <svg x="1.75" y="1.75" width="9.5" height="9.5" viewBox="0 0 24 24">
          {status === 'completed' ? (
            <path d="M19.5 6.5 8.5 17.5l-4-4" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" />
          ) : (
            // 六臂星:三笔全部穿过 (12,12),两两夹角 60°(斜臂 atan(7/12.2) ≈ 30°)。
            <path d="M12 5v14M5.9 15.5 18.1 8.5M5.9 8.5 18.1 15.5" stroke="currentColor" strokeWidth={3} strokeLinecap="round" />
          )}
        </svg>
      )}
    </svg>
  )
}

/**
 * 一条待办该显示的文字——进行中的那条如果带着 `activeForm`(进行时描述,比如「读取
 * App.tsx」而不是待办本身的「读取 App.tsx」),用它顶替静态的 `content`。
 *
 * 主对话的 `TodoList` 和秘书抽屉的 `ButlerTodos` 各画一份待办清单(见 chat-views.tsx /
 * butler-hub.tsx 里两处的头注:两边的外层容器不一样——前者是 `<ul>/<li>`,后者是两层
 * `<div>`,这层差异是 420px 抽屉 vs 全宽对话各自的排版约束,不是能合并的重复),但"该显示
 * 哪句话"这条判断逻辑之前各写了一遍。挪到这儿(和它俩共用的 `TodoMark` 挨着)之后两处都
 * 改口调用,不再各自维护一份同样的三元表达式。
 */
function todoText(t: TodoItem): string {
  return t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content
}

/**
 * 面板开合的三枚图标(左侧栏 / 右侧面板 / 底部终端),照 VSCode 的图标语言重绘。
 * 实心 = 那块面板正开着(与 VSCode 一致);左右两枚刻意**互为镜像**(同一族的兄弟)。
 *
 * ⚠️ **必须画在 16 的网格上、线宽 1、坐标落在 .5** —— 别改回 lucide 那套 24 网格:24 的图形
 * 缩到 16px 是 ×0.667,线宽 2 变成 1.33 CSS px、坐标全成分数,于是一条线摊在 2.67 个物理像素
 * 上、两侧都是半透明过渡色 —— 读起来就是"糊 + 浅"(用户报的正是这个:"vscode 的图标是黑色
 * 比较清晰,我们的显得浅")。16 网格 + 1px 线 + .5 偏移:1 倍屏正好 1 个物理像素、2 倍屏正好
 * 2 个,两档都不产生抗锯齿。同理**别给它加 rx**:圆角要么落在分数坐标上发糊、要么让实心块的
 * 直角戳出框外;四个角改用 1px 斜切(VSCode 也是这么假装圆角的),斜切只有 4 段极短的斜线。
 *
 * 三处共用一套几何(左/右在标题栏、底部在编辑器抽屉)—— 各画一版必然长出细微差别,
 * 读者就会以为它们是三件不同的东西。
 */
const PANEL_BOX = 'M2.5 1.5H13.5L14.5 2.5V13.5L13.5 14.5H2.5L1.5 13.5V2.5Z'
const PANEL_GEOM = {
  // split = 关着时的那道分隔线(线心落在 .5);band = 开着时的实心块,
  // 它的内缘取整(= 分隔线的外缘),这样开/关两态的实心边界落在同一处、1 倍屏上也不发虚。
  left: { split: 'M5.5 1.5V14.5', band: 'M2.5 1.5H6V14.5H2.5L1.5 13.5V2.5Z' },
  right: { split: 'M10.5 1.5V14.5', band: 'M10 1.5H13.5L14.5 2.5V13.5L13.5 14.5H10Z' },
  bottom: { split: 'M1.5 10.5H14.5', band: 'M1.5 10H14.5V13.5L13.5 14.5H2.5L1.5 13.5Z' },
  // 顶部工具条 —— bottom 的**精确镜像**(y 各自 16-y),连那两处 1px 斜切也对称。
  // 两枚放在标题栏里紧挨着,差一个像素就读得出来。
  top: { split: 'M1.5 5.5H14.5', band: 'M2.5 1.5H13.5L14.5 2.5V6H1.5V2.5Z' }
} as const

function IconPanel({ side, filled }: { side: keyof typeof PANEL_GEOM; filled: boolean }) {
  const g = PANEL_GEOM[side]
  return (
    <svg data-glyph={`panel-${side}`} data-glyph-variant={filled ? 'filled' : undefined} width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} aria-hidden="true">
      <Multi
        v={
          <>
            <path d={PANEL_BOX} />
            {/* 实心时不再画分隔线:它整条都埋在实心块里,只会在这块的边缘多叠一层半像素。 */}
            {filled ? <path d={g.band} fill="currentColor" stroke="none" /> : <path d={g.split} />}
          </>
        }
      />
    </svg>
  )
}

function IconPanelBottom({ filled }: { filled: boolean }) {
  return <IconPanel side="bottom" filled={filled} />
}

function IconPanelTop({ filled }: { filled: boolean }) {
  return <IconPanel side="top" filled={filled} />
}

/**
 * 布局图标 —— 画**分隔线**,不是 `IconPanel` 那种"填实一条边"。理由:一张图里同时有好几块
 * 面板,填色块会糊成一片,画线直接复刻"屏幕此刻分成几块",图标本身就是预览。
 *
 * 2026-11-04 起它按**四块面板的实际开合**现算(几何与规则在 ./layout-glyph.ts),不再只认
 * 三条预设:标题栏那七枚(三预设 + 四开关)合成了一颗 `LayoutPicker`,按钮上画的就是这张图,
 * 「自定」状态也必须画得准。三条预设代进去逐字还原成改之前写死的三张(layout-glyph.test.ts)。

 * 插件皮按 `data-glyph-variant`(开着的面板 id,空格分隔)逐个组合换图。
 */
function IconLayout({ open }: { open: Record<PanelId, boolean> }) {
  return (
    <Svg glyph="layout" variant={PANEL_IDS.filter((p) => open[p]).join(' ')} underlay>
      <path d={PANEL_BOX} />
      {layoutLinesVector(open).map((d) => (
        <path key={d} d={d} />
      ))}
    </Svg>
  )
}

/** 三条预设各自那张图 = 把预设的开合代进 `IconLayout`(浮层里每一行前面那枚)。 */
function IconLayoutPreset({ id }: { id: LayoutId }) {
  const l = LAYOUTS.find((x) => x.id === id)
  return l ? <IconLayout open={l.open} /> : null
}

function isDarkTheme(): boolean {
  const forced = document.documentElement.dataset.theme
  if (forced === 'dark') return true
  if (forced === 'light') return false
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

/** Effective dark/light for file-change diffs (timeline blocks AND the diff popup).
 *  Follows the diff-theme preference: data-diff-theme 'dark'/'light' pins it; 'auto'
 *  (attribute absent) falls back to the app theme. Keeps the Monaco diff popup in step
 *  with the chat's inline diff palette (which defaults to dark). */
function isDiffDark(): boolean {
  const d = document.documentElement.dataset.diffTheme
  if (d === 'dark') return true
  if (d === 'light') return false
  return isDarkTheme()
}

const kbRef: { current: Record<KeybindAction, string> } = {
  current: defaultKeybindings(window.api.platform)
}

/**
 * 设置里的快捷键**录制器正在听键**吗?(与主进程的 `shortcutCapture` 同一件事,这边是渲染层
 * 自己的那份。)模块级、不走 props —— 读它的地方(tab-numbers 那个吞键的捕获监听)和写它的
 * 地方(ShortcutSettings)隔着三层组件树。
 *
 * 谁在乎:录「⌘1-9」这一族时,按下的 ⌘2 必须原封不动送到录制器手里;而正常状态下同一个 ⌘2
 * 会被 tab-numbers 在捕获阶段吞掉(免得 ⌥2 在输入框里打出个「™」)。少了这个开关,那一族
 * 就再也录不进去。
 */
const shortcutCaptureRef = { current: false }

// ── Monaco display prefs (设置 → 代码编辑器) ──────────────────────────────────
// Module-level like kbRef, not props: every Monaco surface (the code editor, the
// side-by-side diffs, the chat's tool-detail viewer) reads the SAME value without
// prop-drilling through three component trees, and open editors re-apply live on the
// event. Persisted in localStorage (pure UI state — never the cross-process store).
const EDITOR_FONT_MIN = 10
const EDITOR_FONT_MAX = 22
const EDITOR_FONT_DEFAULT = 13
/** Event fired when the prefs change; Monaco hosts listen and updateOptions(). */
const EDITOR_PREFS_EVENT = 'selena:editorprefs'

function clampEditorFont(v: number): number {
  if (!Number.isFinite(v)) return EDITOR_FONT_DEFAULT
  return Math.min(EDITOR_FONT_MAX, Math.max(EDITOR_FONT_MIN, Math.round(v)))
}

/** Read the persisted prefs — the initial value AND what App seeds its state from. */
function loadEditorPrefs(): { fontSize: number; wordWrap: boolean } {
  const raw = localStorage.getItem('selena.editorFontSize')
  return {
    fontSize: raw === null ? EDITOR_FONT_DEFAULT : clampEditorFont(Number(raw)),
    wordWrap: localStorage.getItem('selena.editorWordWrap') === '1'
  }
}

// Initialized from storage so the lazily-loaded editor chunk is correct on first paint,
// even before App's effect runs.
const editorPrefs = loadEditorPrefs()

/** Apply + persist new prefs and wake every open Monaco instance. */
function setEditorPrefs(next: { fontSize: number; wordWrap: boolean }): void {
  editorPrefs.fontSize = clampEditorFont(next.fontSize)
  editorPrefs.wordWrap = next.wordWrap
  try {
    localStorage.setItem('selena.editorFontSize', String(editorPrefs.fontSize))
    localStorage.setItem('selena.editorWordWrap', editorPrefs.wordWrap ? '1' : '0')
  } catch {
    /* ignore (private mode / quota) — the in-memory value still applies this session */
  }
  window.dispatchEvent(new Event(EDITOR_PREFS_EVENT))
}

/**
 * 一记 keydown 的规范签名;只按着修饰键时给 null(录制器靠它继续等真正的那一记)。
 *
 * 拼法本身在 shared/store.ts 的 keySignature —— **主进程的路由器调的是同一个函数**。
 * 以前两边各写一份、靠注释维持一致,结果 `meta+shift+/` 整整一个版本没响应过(两边都忘了
 * Shift+/ 的 key 是 `?`)。这里只剩字段适配和「纯修饰键给 null」这一条渲染层专属的语义。
 */
/**
 * 把焦点送进一块**区域** —— 前缀键 j 组(跳到…)的落点。见 shared/leader.ts。
 *
 * 认的是 `data-focus-region="<id>"` 这个显式锚点,不是 CSS 类名:类名会因为改样式而改,
 * 而「这里是键盘跳得进来的地方」是一条**契约**,该写成契约的样子。加一块新区域 = 给它的容器
 * 加一个属性 + 一个 tabIndex={-1},不用回来改这个函数。
 *
 * ⚠️ 容器必须带 `tabIndex`(通常是 -1:可编程聚焦、但不进 Tab 序列)——
 * 不带的话 `focus()` 是**静默失效**的,表现成「面板切出来了,可键盘还是没进去」。
 *
 * 为什么要重试:目的地常常是**刚刚**才被打开的(开面板 → React 渲染 → 面板内部还要挂载、
 * 有时还要等一次数据回来),同步查 DOM 查不到。
 *
 * ⚠️ 上限按**时间**算,不按帧数。一开始写的是「重试 12 帧」,实测直接把待办那条跳转跳没了:
 * 12 帧 ≈ 200ms,而右侧面板从开到里面那层挂出来要久得多 —— 表现是「面板出来了,焦点没进去」,
 * 而且**没有任何报错**。帧数还有个坑:rAF 在窗口不可见时会降到 1Hz 甚至停掉,同样的帧数
 * 对应的真实时间能差两个数量级。
 *
 * 找不到就安静放弃:跳转是尽力而为(那块面板可能这个项目根本没有 —— 比如非 git 仓库里
 * 压根没有改动列表),为它弹一句错误更吵。
 */
function focusRegion(region: string, timeoutMs = 1500): void {
  const deadline = performance.now() + timeoutMs
  const tick = (): void => {
    const el = document.querySelector<HTMLElement>(`[data-focus-region="${region}"]`)
    if (el) {
      el.focus()
      // 跳进来之后如果这块区域有"当前项",把它滚进视野 —— 焦点落在一个看不见的行上,
      // 和没跳进来一样让人困惑。
      // `.is-cursor` 是 magit buffer 的光标行 —— 它和另外两个类名是同一件事的三种叫法
      // (「这块区域的当前项」),漏掉哪一个,跳进去之后落点就在屏幕外。
      el.querySelector('.is-selected, .is-active, .is-cursor')?.scrollIntoView({ block: 'nearest' })
      return
    }
    if (performance.now() < deadline) requestAnimationFrame(tick)
  }
  tick()
}

/**
 * **右面板那份文档的焦点锚点** —— 挂它的元素同时要写 `data-focus-region="doc"`。
 *
 * 为什么非有这一步:⌘F 该搜哪一块是**主进程**按层栈判的(shared/store.ts 的 findScopeFor),
 * 而层栈来自 `document.activeElement` 往上找 `data-focus-region`。一块只能看不能聚焦的
 * `<div>` 永远不会成为 activeElement —— 于是层栈塌成 `['global']`,判据落到默认那条
 * `chat`,表现就是用户 2026-09-14 报的「在预览页按 ⌘F,查找框弹在会话面板上」。
 * 光加 `data-focus-region` 是**不够的**,焦点得真进得去。
 *
 * 两件事:
 *  ① 调用处写 `tabIndex={-1}`(可编程聚焦、不进 Tab 序列)—— 同 focusRegion 的前置条件。
 *     有了它,**人点一下正文**浏览器就会把焦点落到这个容器上(点击会聚焦最近的可聚焦祖先)。
 *  ② 这个 ref 在节点**头一次挂进 DOM** 那下主动 focus 一次 —— 不然"开个 md 标签、看着它
 *     按 ⌘F"仍然会落空(焦点还在刚才点的那枚标签按钮上,那里没有区域锚点)。
 *
 * ⚠️ 用**回调 ref** 而不是 `useEffect(..., [])`:md 那一档是读盘回来之后才渲染的,组件挂载
 *    那一刻 DOM 里还是「载入中…」,挂载时的 effect 抓不到节点。回调 ref 是节点真的接上了
 *    才调。
 *
 * ⚠️ **正在打字就不抢**。她给出方案时会自动摊开「方案」标签(openPlanDoc)—— 那一下人很
 *    可能正在输入框里写下一句话,把光标抢走是实打实的打断。判据写成"activeElement 是不是
 *    一个能打字的地方",而不是"是不是 composer":秘书输入框、minibuffer、重命名框都算。
 *
 * ⚠️ `preventScroll`:容器本来就在视野里,focus 默认那下 scrollIntoView 会把已经滚到一半的
 *    长文档拽回顶上。
 *
 * @param key 「换了一份文档」的标记(通常就是那份文件的路径)。**它不是优化,是正确性**:
 *   「代码」tab 里那块 md 预览是**常驻**的 —— 从一份 md 换到另一份时 React 只换 `text`,
 *   容器节点原地不动、回调 ref 一次都不会再被调。不带 key 的话"每个 hook 实例只抢一次"
 *   就退化成"每个项目一辈子只抢一次",表现是**开第二份 md 时 ⌘F 又落回会话面板**。
 *   key 变了 → 这个回调的身份跟着变 → React 拿新的再调一遍(先 null 后 el)→ 重新武装。
 *   传 `null` = 「这一档不是文档」(比如切到了源码视图),不抢。
 * @param grab `false` = 这一份只是给人看一眼(文件树上按空格),不抢。照样记账,所以看完再正式
 *   打开同一份时算「换了一份」,焦点进得去。
 */
function useDocRegion<T extends HTMLElement>(key: string | null, grab = true): (el: T | null) => void {
  const armed = useRef<string | null>(null)
  return useCallback(
    (el: T | null) => {
      if (!el || key === null) return
      const now = `${grab}:${key}`
      if (armed.current === now) return
      armed.current = now
      if (!grab) return
      const a = document.activeElement
      if (a instanceof HTMLElement && a.closest('input, textarea, [contenteditable="true"]')) return
      el.focus({ preventScroll: true })
    },
    [key, grab]
  )
}

/**
 * 「点界面上那颗按钮,再把焦点送进它打开的东西」—— 前缀键 m 组与 c 组的共同实现。
 *
 * ⚠️ 这一族命令**刻意不自己实现动作**,一律去点那颗真实存在的按钮。理由和主进程里
 * fireAction 抽出来给直接键与前缀键共用是同一条:分开写的话,「点模型下拉」和「⌥M m m」
 * 迟早变成两件不完全一样的事 —— 最典型的是两步确认、埋点、以及"点完要不要关面板"这类
 * 只写在其中一处的收尾动作。
 *
 * `openSel` 找不到就**什么都不做**(返回 false):这几颗按钮都可能不在场(空对话没有回答可复制),
 * 而为一个本来就不该有的按钮弹一句错误更吵。
 *
 * `focusSel` 是可选的第二步。菜单是点完那一帧才渲染的,所以要等 —— 上限按时间算不按帧数,
 * 理由同 focusRegion(rAF 在窗口不可见时会降到 1Hz)。找不到同样安静放弃:按钮已经点了,
 * 那才是这条命令的主体,焦点没跟过去至少东西是摆出来了。
 */
function clickAndFocus(openSel: string | HTMLElement, focusSel?: string, timeoutMs = 1500): boolean {
  const btn = typeof openSel === 'string' ? document.querySelector<HTMLElement>(openSel) : openSel
  if (!btn) return false
  btn.click()
  if (focusSel) focusSoon(focusSel, timeoutMs)
  return true
}

/**
 * 「等它出现,然后把焦点放上去」。`clickAndFocus` 的第二步,单独导出是因为**有些确认态
 * 没有可点的第一步** —— 比如 ⌥M g p 只是把推送按钮翻成「确认」,那颗按钮一直在,
 * 变的是它的文案,而焦点必须跟过去(否则"再按一次"就只能再走一遍整套前缀键)。
 *
 * 上限按时间不按帧数,理由同 focusRegion。找不到安静放弃。
 */
function focusSoon(sel: string, timeoutMs = 1500): void {
  const deadline = performance.now() + timeoutMs
  const tick = (): void => {
    const el = document.querySelector<HTMLElement>(sel)
    if (el) {
      el.focus()
      el.scrollIntoView({ block: 'nearest' })
      return
    }
    if (performance.now() < deadline) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

/** menuNavKeyDown 的一组:一片同轴、可聚焦的项。 */
type MenuGroup = { sel: string; axis: 'col' | 'row' }

/**
 * 菜单里的竖方向:listNavKey 那两套,外加裸 `n` / `p`(菜单里没有字可打,和文件树、Git 面板同一手)。
 * 焦点在菜单自带的输入框里时那是在打字(模型单子的筛选框),不算。
 */
function menuColKey(e: KeyboardEvent): ListNav {
  const nav = listNavKey(e)
  if (nav || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return nav
  if (e.key !== 'n' && e.key !== 'p') return null
  if (isTypingTarget(document.activeElement)) return null
  return e.key === 'n' ? 'next' : 'prev'
}

/**
 * 弹出菜单里的键盘导航 + **Tab 焦点陷阱**。挂在弹层的**根**上(要连触发按钮一起罩住,
 * 这样鼠标点开、焦点还留在触发按钮上时,按一下 ↓ 也能走进菜单)。
 *
 * ⚠️ Tab 陷阱不是锦上添花,是**必须的**:菜单里的选项是文档流末尾的一批 button,Tab 走到
 * 最后一颗之后下一站是窗口外面(Electron 里就是"焦点凭空消失,键盘从此不响应")——
 * 用户 2026-08-11 报的就是这一条。所以 Tab / ⇧Tab 一律 preventDefault,在组内循环。
 *
 * `trapTab: false` 给的是**长在面板里的那种菜单**(比如 Git 的分支列表):它后面还有正常的
 * 页面元素,Tab 走出去是件对的事;而锁上会把没写进 groups 的按钮(删除、新建…)一起锁在
 * 圈外 —— 那不是"多一层保护",是**把它们变成键盘够不着的**。默认仍然是锁,
 * 因为浮在最上面的下拉菜单是多数,而漏一个的代价是键盘整个失灵。
 *
 * 轴由调用方按组声明,不猜:竖菜单认 ↑↓ / ⌃N ⌃P / n p(menuColKey),横排轨道认 ←→ / ⌃F ⌃B
 * (rowNavKey)。
 *
 * **跨组只走竖方向,而且两个方向都通** —— 这是这块东西唯一一条要背下来的规则:
 *   · 竖列表里走到头,再按一次同方向 → 进相邻那一组;
 *   · 横排轨道里按 ↑↓ / ⌃N ⌃P → 直接离开这一组。
 * 「只走竖方向」是因为 **groups 必须按屏幕上从上到下的顺序声明**(两个调用点都是这样:
 * 模型单子在上、用心程度那条轨在下),←→ 跨组在屏幕上说不通。
 * 「两个方向都通」是被用户 2026-08-11 打回来的:一开始只写了"从横排组出去",结果
 * ⌥M m m 之后 ⌃N 到底也进不了轨道、⌃P 出去了又回不来 —— 有去无回不是设计,是漏了一半。
 *
 * **移动永远只是移动,Enter 才生效** —— 每一组都一样,没有例外。曾经给用心程度那条轨开过
 * 一个 `apply` 档(挪一格就切一档,滑块语义),用户 2026-08-11 要求撤掉:两组长在同一张
 * 面板上,一组"挪就改"、另一组"挪完还要按回车",手记不住这种区别。
 * 生效不用写代码 —— 组里的项都是真 `<button>`,Enter / Space 原生就点它。
 *
 * ⚠️ 接管一记按键时 preventDefault **和 stopPropagation 一起给**。只给前者的话事件照样
 * 往上冒 —— 分叉菜单坐在 .chat__section 里、后者又坐在 .chat__log 里,而 .chat__log 的
 * 消息光标认的也是 ↑↓:一记 ↓ 会先把菜单里的焦点挪对,再被上面那层拽回某一轮身上,
 * 净效果是"菜单里的方向键不好使"(e2e 的 W21 抓到的正是这个)。
 */
function menuNavKeyDown(
  e: ReactKeyboardEvent<HTMLElement>,
  groups: readonly MenuGroup[],
  opts: { trapTab?: boolean } = {}
): void {
  const root = e.currentTarget
  const items = groups.map((g) => [...root.querySelectorAll<HTMLElement>(g.sel)])
  const flat = items.flat()
  if (flat.length === 0) return // 菜单没开(或这一版没渲染任何项)—— 别碰这记按键
  const active = document.activeElement as HTMLElement | null

  if (e.key === 'Tab' && opts.trapTab !== false) {
    e.preventDefault()
    e.stopPropagation()
    const at = active ? flat.indexOf(active) : -1
    // 焦点还在触发按钮上(at < 0):Tab 读作"走进菜单",落在第一项。
    const to = at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + flat.length) % flat.length
    flat[to].focus()
    flat[to].scrollIntoView({ block: 'nearest' })
    return
  }

  /**
   * 走进第 `from` 组相邻的那一组(`from < 0` = 从组外走进第一组)。空组要跳过 ——
   * 确认视图和菜单视图共用一个根,同一时刻只有一组在场。
   *
   * ⚠️ 落点优先是那一组**现在选中的那个**(`.is-current` / `.is-active`),不是最近的那一头 ——
   * 和 ⌥M m m / m e 自己的落点同一条规则(见 runUiCommand)。用心程度停在第 4 档、⌃P 出去
   * 看了眼模型、⌃N 再回来,落在第 0 档的话:焦点在 0、`is-current` 在 4,而你以为"我还在
   * 第 4 档",随手一记回车就把它按到最低档了。
   *
   * ⚠️ 进组**不点**:跨组是"走过去看看",不是"选中"。整块东西只有 Enter 会改值。
   */
  const enterGroup = (from: number, dir: 'next' | 'prev'): void => {
    const step = dir === 'next' ? 1 : -1
    for (let j = from + step; j >= 0 && j < items.length; j += step) {
      const g = items[j]
      if (g.length === 0) continue
      const cur = g.find((el) => el.classList.contains('is-current') || el.classList.contains('is-active'))
      const el = cur ?? (step > 0 ? g[0] : g[g.length - 1])
      el.focus()
      el.scrollIntoView({ block: 'nearest' })
      return
    }
  }

  const gi = active ? items.findIndex((g) => g.includes(active)) : -1
  if (gi < 0) {
    // 还没进菜单:任何一个方向键都读作"进去"。
    if (!menuColKey(e.nativeEvent) && !rowNavKey(e.nativeEvent)) return
    e.preventDefault()
    e.stopPropagation()
    enterGroup(-1, 'next')
    return
  }

  const group = groups[gi]
  const own = group.axis === 'col' ? menuColKey(e.nativeEvent) : rowNavKey(e.nativeEvent)
  if (own) {
    e.preventDefault()
    e.stopPropagation()
    const at = items[gi].indexOf(active as HTMLElement)
    const to = moveActive(at, own, items[gi].length)
    if (to !== at) {
      const el = items[gi][to]
      el.focus()
      el.scrollIntoView({ block: 'nearest' })
      return
    }
    // 已经在这一组的尽头。竖列表**顺势跨到相邻那一组**,横排轨道到此为止 ——
    // 组是竖着摞的,所以跨组走的永远是竖方向,←→ 跨组在屏幕上说不通。
    if (group.axis === 'col') enterGroup(gi, own)
    return
  }
  // 横排组里的竖方向 = 离开这一组。它和上面那条合起来才**对称**:竖方向在任意一组里,
  // 走到头都通向相邻的组 —— 用户 2026-08-11 报的正是这条缺了一半(从轨道 ⌃P 出得去,
  // 从列表 ⌃N 进不来,于是有去无回)。
  if (group.axis !== 'row') return
  const cross = menuColKey(e.nativeEvent)
  if (!cross) return
  e.preventDefault()
  e.stopPropagation()
  enterGroup(gi, cross)
}

function eventSignature(e: KeyboardEvent): string | null {
  const key = e.key.toLowerCase()
  if (key === 'meta' || key === 'control' || key === 'alt' || key === 'shift') return null
  return keySignature({
    key: e.key,
    code: e.code,
    meta: e.metaKey,
    ctrl: e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey
  })
}

function formatSignature(sig: string, mac: boolean): string {
  const parts = sig.split('+').map((p) => {
    switch (p) {
      case 'meta':
        return mac ? '⌘' : 'Win'
      case 'ctrl':
        return mac ? '⌃' : 'Ctrl'
      case 'alt':
        return mac ? '⌥' : 'Alt'
      case 'shift':
        return mac ? '⇧' : 'Shift'
      case 'num':
        return '1-9'
      case 'enter':
        return 'Enter'
      case 'tab':
        return mac ? '⇥' : 'Tab'
      case 'arrowleft':
        return '←'
      case 'arrowright':
        return '→'
      case 'arrowup':
        return '↑'
      case 'arrowdown':
        return '↓'
      // ⌃⎵ = set-mark。`⎵`(U+2423 OPEN BOX)是 macOS 键位表里空格的通用画法;
      // 不能落到下面 default 的 `p.toUpperCase()` —— 那会画出一个**看不见的**空格,
      // 于是 `⌃⎵` 在设置页和 which-key 里长得就是 `⌃`,和"没绑"分不开。
      case 'space':
        return mac ? '⎵' : 'Space'
      case 'escape':
        return 'Esc'
      case 'backspace':
        return mac ? '⌫' : 'Backspace'
      case 'pagedown':
        return 'PgDn'
      case 'pageup':
        return 'PgUp'
      default:
        return p.toUpperCase()
    }
  })
  return parts.join(mac ? '' : '+')
}

/** Shift + 这个键打出来的字符(US 布局,签名里的标点本来就按它取,见 keySignature 的 CODE_PUNCT)。 */
const SHIFTED: Readonly<Record<string, string>> = {
  '`': '~', '-': '_', '=': '+', '[': '{', ']': '}', '\\': '|', ';': ':', "'": '"', ',': '<', '.': '>', '/': '?'
}

/** 命令的直接键画成一句话里的词。设置里可以把键清空,那就写「未绑定」—— 别留一对空括号、一个空键帽。 */
const boundKeyLabel = (sig: string, mac: boolean): string => formatSignature(sig, mac) || '未绑定'

/**
 * 前缀路径里**一记**的画法。和上面那个的分歧在**单按 Shift 的那一档**:
 *
 *   `'g'`       → `g`   —— 小写照原样,**不** toUpperCase
 *   `'shift+g'` → `G`   —— emacs 的写法(`SPC g` 和 `SPC G` 是两条不同的路径)
 *   `'shift+/'` → `?`   —— 同理,写打出来的那个字符
 *
 * 其余一概原样转发给 formatSignature:带别的修饰键的(`ctrl+d`)、`num`、数字、标点、具名键。
 *
 * ⚠️ **为什么不直接改 formatSignature**:它是全局的(设置页那张长表、冲突提示、C-h k 都在用)。
 *    在直接键那个空间里 `shift` 必须画出来 —— 改了之后 `meta+shift+w` 会画成 `⌘W`,
 *    和 `meta+w`(关标签)**分不开**,正是本仓最怕的那种"面板撒谎"。
 *    前缀空间里没有这个风险:裸大写 `'G'` 和裸 `'?'` 都是非法步(leader.ts 的 LEADER_STEP_RE,
 *    leader.test.ts 有断言钉着),所以路径里画出来的 `G` **只可能**来自 `shift+g`。
 *
 * ⚠️ 这个函数是「前缀键大小写敏感」(用户 2026-08-15 要的)在**界面上**的全部兑现。状态机那边
 *    早就分得开(resolveLeaderKey 是精确字符串比较),但两条路径在面板上都画成 `G` 的话,
 *    用户看到的是一模一样的两行 —— 能力等于没做。which-key.test.tsx 有一条测护着这件事。
 */
function formatLeaderStep(sig: string, mac: boolean): string {
  if (/^[a-z]$/.test(sig)) return sig
  const shifted = /^shift\+(.)$/.exec(sig)?.[1] ?? ''
  if (/[a-z]/.test(shifted)) return shifted.toUpperCase()
  return SHIFTED[shifted] ?? formatSignature(sig, mac)
}

/** 一整串(`['ctrl+x', 'g']` → `⌃X g`)。打头的是唤醒键,按完整签名画;后面每一记按路径画。 */
function formatLeaderPath(steps: readonly string[], mac: boolean): string {
  return steps.map((s, i) => (i === 0 ? formatSignature(s, mac) : formatLeaderStep(s, mac))).join(' ')
}

/** 键位表里存的一条路径,连同打头那记键一起画:`t w` → `⌥M t w`,`ctrl+x k` → `⌃X k`。没配前缀键就按不出来,给空串。 */
function formatStoredPath(path: string, leaderSig: string, mac: boolean): string {
  // `⌃X …` 那一族自己就是根,前面**不加** ⌥M —— 加了就成了一串按不出来的键。
  const crumbs = leaderCrumbs(leaderSig, path.split(' '))
  return crumbs.head ? formatLeaderPath([crumbs.head, ...crumbs.rest], mac) : ''
}

/**
 * 这条命令**此刻还算数**的附加键(shared/key-aliases.ts),画好的:直接键在前,路径在后。
 * 被用户改的键占走的那几条不在里面 —— 列一个按下去是别的命令的键,比不列更坏。
 */
function aliasKeyLabels(
  action: KeybindAction,
  k: { bindings: Record<KeybindAction, string>; leaderKeys: Partial<Record<KeybindAction, string>> | null },
  mac: boolean
): string[] {
  return [
    // ⌘ 那几个只在 mac 上说:别的平台上它是 Win 键,列出来没人会去按。
    ...liveDirectAliases(k.bindings, action)
      .filter((a) => mac || !a.key.startsWith('meta+'))
      .map((a) => formatSignature(a.key, mac)),
    ...(k.leaderKeys ? liveLeaderAliases(k.leaderKeys, action) : [])
      .filter((a) => reachableHere(a.path, mac))
      .map((a) => formatStoredPath(a.path, k.bindings['leader'], mac))
  ].filter(Boolean)
}

/**
 * 这条命令此刻的**全部**键,画好的:直接键、前缀路径、附加键,同一个不重复。按不出来的不在里面 ——
 * `leaderKeys` 给 null = 前缀键关着,走前缀的那几条一条都不列。
 */
function commandKeyLabels(
  action: KeybindAction,
  k: { bindings: Record<KeybindAction, string>; leaderKeys: Partial<Record<KeybindAction, string>> | null },
  mac: boolean
): string[] {
  const direct = k.bindings[action]
  const path = k.leaderKeys?.[action]
  return [
    ...new Set([
      direct ? formatSignature(direct, mac) : '',
      path ? formatStoredPath(path, k.bindings['leader'], mac) : '',
      ...aliasKeyLabels(action, k, mac)
    ])
  ].filter(Boolean)
}

// ⚠️ `moveByWord` 曾经住在这儿(C5,给两个输入框的词移动用)。**2026-08-14 删掉了**:
//    那两记成了正经命令(`backward-word` / `forward-word`),执行器搬去
//    `renderer/point.ts` 的 wordEdge,和同族另外十几条待在一起。两个调用点(主对话输入框、
//    秘书输入框)现在都只做一件事:认出命令,交给 point.ts —— 于是它们不可能再走散。
//    留这条注释是因为「ui-shared 里为什么没有词移动」这个问题会有人再问一次。

function baseName(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function dirName(p: string): string {
  const i = p.lastIndexOf('/')
  return i === -1 ? '' : p.slice(0, i)
}

/** A valid stored-image content-id (matches images.ts / main store); validated before
 *  it's ever interpolated into a CSS url(), so a malformed persisted value can't inject. */
const IMAGE_ID_RE = /^[a-f0-9]{64}\.(png|jpg|webp|gif|svg)$/
/** The selena-img: URL for a stored image id (empty string for an invalid/absent id). */
function imageIdUrl(id: string): string {
  return IMAGE_ID_RE.test(id) ? `selena-img://i/${id}` : ''
}

// ── VS Code CC-style inline file diff (red/green rows) ───────────────────────
// Lives here (not App.tsx) so both the chat timeline AND the permission card (④, in
// overlays.tsx) can render the same diff without a circular App↔overlays import.
//
// 算法**不在这儿** —— 它在 `shared/diff-lines.ts`(连 `DiffRowT`/`DiffHunk` 一起),因为它
// 必须能被单测直接喂字符串:那一层算错了不会崩、不会报错,只会让人以为我删了他的代码。
// 这里只负责画,并把两个类型转手 re-export 给已有的调用点。

const DIFF_SIGN: Record<DiffRowT['t'], string> = { add: '+', del: '-', ctx: ' ', gap: ' ' }

/**
 * `review`:这张卡能不能逐行评论(见 review-ui.tsx)。**只有时间线里的 Edit 卡传**,而且还要
 * 外面有会话(`ReviewKeyCtx` 非空)才真的开 —— 权限卡上那张不传:她正卡着等你批这次改动,
 * 那时候该做的是批 / 拒,攒一条"下一条消息再说"的评论只会让人以为已经告诉她了。
 * Edit 的改动片段里**没有文件行号**,所以评论只带路径 + 原文,让 AI 自己定位。
 */
function DiffCard({ hunks, review }: { hunks: DiffHunk[]; review?: { anchorBase: string; path: string } }) {
  const reviewKey = useContext(ReviewKeyCtx)
  return (
    <div className="diffcard">
      <div className="diffcard__body">
        {hunks.map((h, i) => (
          <div key={i} className="diffcard__hunk">
            {review && reviewKey ? (
              <CommentableRows
                rows={h.rows.map(
                  (r): ReviewRow => ({ cls: r.t, sign: DIFF_SIGN[r.t], text: r.text, num: null, commentable: r.t !== 'gap' })
                )}
                anchorBase={`${review.anchorBase}#${i}`}
                path={review.path}
                numbers={false}
                storeKey={reviewKey}
              />
            ) : (
              h.rows.map((r, j) => (
                <div key={j} className={`diffrow diffrow--${r.t}`}>
                  <span className="diffrow__sign" aria-hidden="true">
                    {DIFF_SIGN[r.t]}
                  </span>
                  <span className="diffrow__text">{r.text || ' '}</span>
                </div>
              ))
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * 把命中的片段包成 `<b class="hit">` —— **三处候选列表共用的那一个**
 * (⌘P 快速打开 / M-x / minibuffer 的 completing-read)。
 *
 * 在这之前只有 ⌘P 有高亮,而且渲染函数是它自己私有的(`markRanges` + `.qopen__hit`)。
 * 各画各的直接后果是「同一个查询在三块面板上亮出三种样子」,而更糟的是**另外两处压根
 * 不亮** —— 于是"为什么这条排第一"在那两处是看不见的。
 *
 * @param offset 这段文字在**打分用的那个原串**里的起点。⌘P 把一条路径拆成
 *   `name` 与 `dir` 两段分别渲染,而 ranges 是落在整条路径上的下标 —— 少了这个位移
 *   就会亮到隔壁那半截去。候选是整串渲染的地方传 0。
 */
function markHits(text: string, ranges: readonly MatchRange[], offset = 0): ReactNode {
  if (!ranges.length) return text
  const out: ReactNode[] = []
  let at = 0
  for (const [start, end] of ranges) {
    const a = Math.max(0, start - offset)
    const b = Math.min(text.length, end - offset)
    if (b <= a) continue // 这一段命中不在本段文字里
    if (a > at) out.push(text.slice(at, a))
    out.push(
      <b className="hit" key={a}>
        {text.slice(a, b)}
      </b>
    )
    at = b
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

export { Svg, Multi, IconCopy, IconCheck, CopyButton, TaskCheck, TodoMark, todoText, IconPanel, IconPanelBottom, IconPanelTop, IconLayout, IconLayoutPreset, PopoverPortal, PanesPortal, AnchoredPopover, isDarkTheme, isDiffDark, kbRef, shortcutCaptureRef, eventSignature, focusRegion, useDocRegion, clickAndFocus, focusSoon, menuNavKeyDown, formatSignature, boundKeyLabel, formatLeaderStep, formatLeaderPath, formatStoredPath, aliasKeyLabels, commandKeyLabels, baseName, dirName, renderMarkdown, MarkdownView, IMAGE_ID_RE, imageIdUrl, diffLines, DiffCard, markHits }
export {
  editorPrefs,
  setEditorPrefs,
  loadEditorPrefs,
  clampEditorFont,
  EDITOR_PREFS_EVENT,
  EDITOR_FONT_DEFAULT,
  EDITOR_FONT_MIN,
  EDITOR_FONT_MAX
}
export type { DiffRowT, DiffHunk, PopoverCloseReason }
