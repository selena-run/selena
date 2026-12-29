// ─────────────────────────────────────────────────────────────────────────────
// 图片 / SVG 预览的那一块画面 + 浮在它上面的工具条(2026-09-24)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 四个挂点(editor/index.tsx 的图片档与 SVG 渲染档、monaco-views.tsx 的同两档)本来是四段
// 几乎一样的 `<div className="editor__imgview"><img …/></div>`,各自只有一颗「缩过才出现」
// 的百分比角标。工具条一加,那四段就得同步维护六颗按钮 + 一套比例状态 —— 收成这一个组件。
//
// ── 比例是怎么算的 ────────────────────────────────────────────────────────────
// 量纲与状态机在 image-fit.ts 的文件头(为什么不能接着用捏合那层的 scale)。这里只补
// **两层怎么合**:
//   · z(相对原图的真实比例)由这个组件持有,写成 `<img>` 的 width/height;
//   · s(捏合 / 双指轻点叠的那层)由 `useWheelZoom` 持有,写成 transform;
//   · 屏幕上 = z × s,读数照这个显示。
// 用户一动工具条,先 `zoom.settle()` 把 s 并进 z,再算新的 z —— 于是「点了 100%」之后屏幕上
// 就真的是 100%,不会是 100% 再乘一个捏出来的 1.8。
//
// ── 工具条为什么在滚动容器**外面** ───────────────────────────────────────────
// `.editor__imgview` 自己是 `overflow:auto` 的滚动容器。浮条放在它里面的话,`position:
// absolute` 的定位原点是**滚动坐标系** —— 图一放大能滚起来,浮条就跟着图一起滚走了。所以
// 外面套一层 `.editor__imgstage`(relative、不滚),浮条挂在这一层上。hover 判据也挂在 stage
// 上:鼠标停在图片区域任何一处(包括浮条自己)都算,不然指针一挪到浮条上它就消失了。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  canZoom,
  clampZ,
  displaySize,
  fitScale,
  fmtNatural,
  fmtPercent,
  initialMode,
  isFit,
  nextBg,
  nextFit,
  zoomStep,
  type FitMode,
  type PreviewBg,
  type Size
} from './image-fit'
import { useWheelZoom } from './preview-zoom'
import {
  IconBgCheckerGlyph,
  IconBgDarkGlyph,
  IconBgLightGlyph,
  IconFitHeightGlyph,
  IconFitWholeGlyph,
  IconFitWidthGlyph,
  IconMinus,
  IconPlus,
  IconSmoothGlyph,
  IconStairsGlyph
} from '../glyphs'

/** 手势改了倍率之后,浮条自己现身多久(毫秒)。 */
const AWAKE_MS = 1600

const FIT_LABEL: Record<FitMode, string> = {
  whole: '完整显示',
  width: '宽度占满',
  height: '高度占满',
  actual: '原图大小',
  free: '自由缩放'
}

const BG_LABEL: Record<PreviewBg, string> = {
  checker: '棋盘(看得见透明)',
  light: '浅底',
  dark: '深底'
}

const FIT_ICON: Record<'whole' | 'width' | 'height', typeof IconFitWholeGlyph> = {
  whole: IconFitWholeGlyph,
  width: IconFitWidthGlyph,
  height: IconFitHeightGlyph
}

const BG_ICON: Record<PreviewBg, typeof IconBgCheckerGlyph> = {
  checker: IconBgCheckerGlyph,
  light: IconBgLightGlyph,
  dark: IconBgDarkGlyph
}

/** 容器的**净**可用区(去掉 padding)。量不到就给 0,让上面那层照 `fitScale` 的约定回落。 */
function innerBox(el: HTMLElement): Size {
  const cs = getComputedStyle(el)
  const px = (v: string) => Number.parseFloat(v) || 0
  return {
    w: Math.max(0, el.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight)),
    h: Math.max(0, el.clientHeight - px(cs.paddingTop) - px(cs.paddingBottom))
  }
}

export interface ImageViewProps {
  src: string
  alt: string
  /**
   * 量到原图像素尺寸时回报一次(`320×240`),量不到就回空串。
   *
   * 给 bar 上那行小字用 —— 「这枚图标到底是 16 还是 64」在图标预览里是首要信息,而它只有
   * 图 load 完才知道。⚠️ 无固有尺寸的 SVG(只有 viewBox、没有 width/height)**不回报**:
   * 那种图的"原图像素"不存在,编一个数出来就是假的。
   */
  onNatural?: (text: string) => void
  /**
   * 给了就挂成滚动容器上的 `data-doc-path` —— 跳转环据此认出「眼前是哪份文件、滚到哪儿」
   * (jump-sites.ts 的 docHostNear / currentSiteAt / docHostFor,和 md / html / 代码同一套)。
   *
   * 2026-12-15 图片工具条补 ← 🕘 → 时加的:没有它,点按钮那一刻按焦点取「当前位置」取到的是
   * 空的一条(右侧标签页没有文件树可以兜),压进环里 ⌃⌥, 就落到空处。项目相对路径或外部文件的
   * 绝对路径,和打开它时用的那个串一致。
   */
  docPath?: string
}

export function ImageView({ src, alt, onNatural, docPath }: ImageViewProps) {
  const zoom = useWheelZoom()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [nat, setNat] = useState<Size>({ w: 0, h: 0 })
  /** 原图尺寸是**真的**(有固有尺寸)还是拿首帧渲染尺寸凑的 —— 见 onLoad 那段。 */
  const intrinsicRef = useRef(true)
  const [view, setView] = useState<Size>({ w: 0, h: 0 })
  const [mode, setMode] = useState<FitMode>('whole')
  const [z, setZ] = useState(1)
  const [bg, setBg] = useState<PreviewBg>('checker')
  const [pixelated, setPixelated] = useState(false)
  const [awake, setAwake] = useState(true)
  /** 这一份图有没有定过初始档 —— 换文件要重来一次(`src` 变就清)。 */
  const posedRef = useRef(false)
  /** 见 `apply`:改比例前视区中心对着的那个内容点(归一化),改完由 layout effect 滚回去。 */
  const anchorRef = useRef<{ cx: number; cy: number } | null>(null)
  /** z 的镜子 —— `apply` 是事件回调里的闭包,读 state 会读到上一轮的值。 */
  const zRef = useRef(1)
  zRef.current = z

  // 滚动容器的 DOM 既要给缩放 hook(它自己挂 wheel 监听 + 登记双指轻点),也要给这里算滚动
  // 锚点。⚠️ 转发清理函数:hook 的回调 ref 靠它在容器换掉时摘监听器(见 preview-zoom.tsx)。
  const setHost = useCallback(
    (el: HTMLDivElement | null) => {
      hostRef.current = el
      const off = zoom.containerRef(el)
      return () => {
        if (hostRef.current === el) hostRef.current = null
        off?.()
      }
    },
    [zoom]
  )

  // 换图:一切归位。⚠️ 必须连 `posedRef` 一起清,否则下一张图会沿用上一张的档位和倍率 ——
  // 打开一张 4000px 的图第一眼是 800% 的一角。
  // ⚠️ `useLayoutEffect`,不是 `useEffect` —— 这是**必须**的,不是习惯问题。`<img>` 换新
  // `src` 之后,浏览器解码 / 触发 `onLoad` 是**异步**的(哪怕是 data: URI,规范也是排一个任务,
  // 不会在插入 DOM 的同一个同步栈里跑完);而普通 `useEffect` 是**被动**效果,同样排在下一个
  // 任务/绘制之后才跑。两边谁先谁后于是完全看调度,是一场真正的竞态:2026-09-25 在「拖文件到
  // 预览标签条」那条路上被真机测出反着来过 —— `onLoad` 先跑、把 `nat` 填成了 `{2000,1200}`,
  // 这个 mount 重置效果**后**跑,把它按回 `{0,0}`;而这张图已经 `complete`,不会再有第二次
  // `onLoad` 补救,于是「适配」按钮此后怎么点都是无效果的 100%(`fitScale` 见 nat.w<=0 就回
  // 落 1)。「代码」tab 里点开同一张图从没翻过车,纯粹是那条路上重置效果每次都巧合跑得比
  // `onLoad` 早 —— 同一处代码,两条挂载路径只是恰好没有撞见过反过来的调度。
  // `useLayoutEffect` 保证在浏览器画下一帧**之前**、也就是**任何异步任务能跑之前**同步执行,
  // 于是「先清空、`onLoad` 后来居上」这个先后关系被钉死,不再是概率事件。
  useLayoutEffect(() => {
    posedRef.current = false
    intrinsicRef.current = true
    setNat({ w: 0, h: 0 })
    setMode('whole')
    setZ(1)
    zoom.settle()
    setAwake(true)
    const t = setTimeout(() => setAwake(false), AWAKE_MS)
    return () => clearTimeout(t)
    // `zoom` 每次 scale 变都换身份(它带着 scale state),放进依赖会让这段在捏合的每一帧重跑、
    // 把刚捏出来的倍率按回去 —— 同 monaco-views.tsx 那处 effect 的账。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src])

  // 面板拖宽 / 窗口缩放要重新量可用区。⚠️ jsdom 没有 ResizeObserver,测试里由各自的 setup
  // 立一个空壳(file-preview-pane.test.tsx:49),所以这里不能假设它一定存在。
  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    setView(innerBox(el))
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setView(innerBox(el)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [src])

  /**
   * 定初始档(整张放得下就 1:1,放不下才完整显示),以及之后跟着面板尺寸重算 —— 拖宽面板
   * 之后「宽度占满」还得是占满的。自由缩放与 1:1 不跟。
   *
   * ⚠️ 这两件事**必须在同一个 effect 里**,分成两个会互相打架:`setMode` 是异步的,而两个
   *    effect 在同一轮 flush 里接连跑 —— 第一个刚把 `posedRef` 置上、`mode` 还停在初值
   *    `'whole'`,第二个读到的就是那个旧值,于是把刚定好的 1:1 按成「完整显示」。症状是一枚
   *    16×16 的图标一打开就是 1600%(2026-09-24 被 image-view.test.tsx 当场抓住)。
   *    合成一个之后,定初始档那一支直接 `return`,轮不到下面那段。
   */
  useEffect(() => {
    if (nat.w <= 0 || view.w <= 0) return
    if (!posedRef.current) {
      posedRef.current = true
      const m = initialMode(nat, view)
      setMode(m)
      setZ(m === 'actual' ? 1 : fitScale(m, nat, view))
      return
    }
    if (mode === 'free' || mode === 'actual') return
    setZ(fitScale(mode, nat, view))
  }, [mode, nat, view])

  // 捏合 / 双指轻点改了倍率 ⇒ 把浮条叫出来一会儿。手势之后最想知道的就是"这一下缩到了
  // 多少",而浮条平时是藏着的(用户选的:浮在图上、鼠标进去才现)。
  // 首次挂载也会跑一遍 —— 那一下是**刻意**的:藏起来的工具条发现性差,开图时自己露一次脸
  // 是唯一的补偿,代价只是 1.6 秒。
  useEffect(() => {
    setAwake(true)
    const t = setTimeout(() => setAwake(false), AWAKE_MS)
    return () => clearTimeout(t)
  }, [zoom.scale])

  const live = clampZ(z * zoom.scale)

  /**
   * 换一个档 / 一个比例。
   *
   * 三步:①**先**把视区中心对着的内容点记成归一化坐标(改布局之前量,改完就量不到了);
   * ② `settle()` 把捏合那层并进来;③ 写新的 mode/z。滚回锚点那一步在下面的 layout effect
   * 里 —— 那时布局尺寸才真的生效。
   *
   * ⚠️ 锚点分母取 `max(内容, 视区)`:图比面板小的时候它是**居中**摆的、根本没有滚动区,
   *    此时 cx 恒等于 0.5,放大之后仍然居中 —— 正是想要的。拿内容宽当分母会在那种情形下
   *    除出一个大于 1 的数,放大后直接跳到右下角。
   */
  const apply = useCallback(
    (nextMode: FitMode, nextZ: number) => {
      const el = hostRef.current
      const cur = zRef.current * zoom.scale
      if (el && nat.w > 0) {
        const vw = el.clientWidth
        const vh = el.clientHeight
        const cw = Math.max(nat.w * cur, vw)
        const ch = Math.max(nat.h * cur, vh)
        anchorRef.current = { cx: (el.scrollLeft + vw / 2) / cw, cy: (el.scrollTop + vh / 2) / ch }
      }
      zoom.settle()
      setMode(nextMode)
      setZ(clampZ(nextZ))
    },
    [nat.w, nat.h, zoom]
  )

  // 布局尺寸换完,把视野滚回刚才盯着的那个内容点。`useLayoutEffect` 而不是 `useEffect`:
  // 晚一帧写 scrollTop 的话,那一帧画面已经画出来了 —— 眼睛看到的是"先跳一下,再滚回去"。
  useLayoutEffect(() => {
    const a = anchorRef.current
    const el = hostRef.current
    anchorRef.current = null
    if (!a || !el) return
    const vw = el.clientWidth
    const vh = el.clientHeight
    el.scrollLeft = Math.max(0, Math.min(a.cx * Math.max(nat.w * z, vw) - vw / 2, el.scrollWidth - vw))
    el.scrollTop = Math.max(0, Math.min(a.cy * Math.max(nat.h * z, vh) - vh / 2, el.scrollHeight - vh))
  }, [z, nat.w, nat.h])

  const onLoad = useCallback(
    (e: React.SyntheticEvent<HTMLImageElement>) => {
      const el = e.currentTarget
      const has = el.naturalWidth > 0 && el.naturalHeight > 0
      intrinsicRef.current = has
      // 无固有尺寸的 SVG(只有 viewBox)在 Chromium 里 naturalWidth 是 0。那种图没有"原图
      // 像素"可言,拿它**这一刻**的渲染尺寸当基准 —— 工具条因此照样全套可用(1:1 的含义
      // 退化成"打开时那么大"),只是不对外报那个尺寸(那个数会被读成原图尺寸,是假的)。
      const n = has
        ? { w: el.naturalWidth, h: el.naturalHeight }
        : { w: Math.round(el.offsetWidth) || 300, h: Math.round(el.offsetHeight) || 150 }
      setNat(n)
      onNatural?.(has ? fmtNatural(n) : '')
    },
    [onNatural]
  )

  const d = displaySize(nat, z)
  const sized = nat.w > 0
  const nextFitMode = nextFit(mode)
  // ⚠️ 图标画的是**当前**模式,不是点下去会变成什么 —— 三态循环按钮的通例(iOS 的重复模式、
  //    编辑器的换行开关都是这样)。"下一档是什么"有 title 兜着,"现在是哪一档"没有第二个地方
  //    能看;这颗要是去表达动作,整条浮条就再没有状态指示了。
  //    `actual`/`free` 不在三档里,见 image-fit.ts 的 isFit()。
  //    底色、插值那两颗同一个约定(2026-10-29 统一:原来画的是"点下去会变成什么")。
  const onFit = isFit(mode)
  const FitIcon = FIT_ICON[onFit ? mode : 'whole']
  const BgIcon = BG_ICON[bg]
  const atActual = Math.abs(live - 1) < 0.005

  return (
    <div className="editor__imgstage">
      <div
        className={`editor__imgview editor__imgview--${bg}${awake ? ' is-awake' : ''}`}
        ref={setHost}
        data-doc-path={docPath}
      >
        <img
          // `is-sized` = 布局尺寸已经由下面的 style 接管,CSS 里那条 `max-width: 100%` 要让开。
          className={`imgview__img${sized ? ' is-sized' : ''}${pixelated ? ' is-pixelated' : ''}`}
          src={src}
          alt={alt}
          data-zoom-layer=""
          // 尺寸没量到之前一个字都不写 —— 那一刻回落到 CSS 的 `object-fit: contain`,是这块
          // 面板一直以来的样子,不会先画一张 1px 的图再跳。
          style={{
            ...(sized ? { width: `${d.w}px`, height: `${d.h}px` } : null),
            ...(zoom.scale !== 1 ? { transform: `scale(${zoom.scale})`, transformOrigin: '0 0' } : null)
          }}
          onLoad={onLoad}
        />
      </div>
      {/* role=toolbar 让读屏把这六颗念成一组;`aria-label` 说明这组管的是什么。 */}
      <div className="imgtools" role="toolbar" aria-label="图片视图">
        <button
          className={`imgtools__btn${onFit ? ' is-active' : ''}`}
          type="button"
          title={`适配:现在是「${FIT_LABEL[mode]}」,点一下切到「${FIT_LABEL[nextFitMode]}」`}
          aria-label={`适配,现在是${FIT_LABEL[mode]},点一下切到${FIT_LABEL[nextFitMode]}`}
          aria-pressed={onFit}
          onClick={() => apply(nextFitMode, fitScale(nextFitMode, nat, view))}
        >
          <FitIcon size={16} />
        </button>
        <span className="imgtools__sep" aria-hidden="true" />
        <button
          className="imgtools__btn"
          type="button"
          title="缩小一档"
          aria-label="缩小"
          disabled={!canZoom(live, -1)}
          onClick={() => apply('free', zoomStep(live, -1))}
        >
          <IconMinus />
        </button>
        {/* 读数兼「原图大小」那颗按钮 —— 常见图片工具都是点百分比回 1:1。已经在 1:1 上时
            它切回「完整显示」,于是这一颗在两个最常用的档之间来回,不用再多一颗。 */}
        <button
          className="imgtools__pct"
          type="button"
          title={atActual ? '回到「完整显示」' : '按原图像素显示(1:1)'}
          aria-label={atActual ? '回到完整显示' : '按原图像素显示'}
          onClick={() =>
            atActual ? apply('whole', fitScale('whole', nat, view)) : apply('actual', 1)
          }
        >
          {fmtPercent(live)}
        </button>
        <button
          className="imgtools__btn"
          type="button"
          title="放大一档"
          aria-label="放大"
          disabled={!canZoom(live, 1)}
          onClick={() => apply('free', zoomStep(live, 1))}
        >
          <IconPlus />
        </button>
        <span className="imgtools__sep" aria-hidden="true" />
        <button
          className="imgtools__btn"
          type="button"
          title={`底色:现在是「${BG_LABEL[bg]}」,点一下切到「${BG_LABEL[nextBg(bg)]}」`}
          aria-label={`底色,现在是${BG_LABEL[bg]},点一下切到${BG_LABEL[nextBg(bg)]}`}
          onClick={() => setBg(nextBg(bg))}
        >
          <BgIcon size={16} />
        </button>
        <button
          className={`imgtools__btn${pixelated ? ' is-active' : ''}`}
          type="button"
          title={
            pixelated
              ? '放大:现在是「按像素画」,点一下切到「平滑插值」(看照片用)'
              : '放大:现在是「平滑插值」,点一下切到「按像素画」(看图标 / 像素图的 1px 描边用)'
          }
          aria-label={pixelated ? '放大,现在是按像素画,点一下切到平滑插值' : '放大,现在是平滑插值,点一下切到按像素画'}
          aria-pressed={pixelated}
          onClick={() => setPixelated((v) => !v)}
        >
          {pixelated ? <IconStairsGlyph size={16} /> : <IconSmoothGlyph size={16} />}
        </button>
      </div>
    </div>
  )
}
