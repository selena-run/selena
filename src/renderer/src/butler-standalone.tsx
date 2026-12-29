// ─────────────────────────────────────────────────────────────────────────────
// 秘书独立 WebContentsView 的渲染层入口 —— Stage 2。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是挂进 main/butler-view.ts 那块透明原生 view 里的整个 React 树,和 main.tsx 挂 <App>
// 是同一个模式(见 main.tsx 里 `boot?.view === 'butler'` 那条分支)。
//
// 2026-10-04 起这里挂的**不只是 <ButlerHub>**:吊挂装饰里"跟着卡动"的那几件(绳身
// <HangerCord>、顶篷 <ButlerVine part="canopy">、点阵皮的联机线 <ButlerLinkCable>)也搬进来了
// —— 用户的话是「绳子与面板放在一个进程主体中吧」。它们在这儿重新是 `.butler-drawer` 的真
// 兄弟节点:同一口动画时钟、同一个合成器、同一次 layout,不再是两份文档隔着一趟 IPC 各跑各的
// (那正是"绳子和面板连不上"的根)。只有绕按钮那一株 <ButlerVine part="crown"> 留在主窗口,
// 取舍写在 butler-hanger.tsx 的文件头「一个进程主体」那段。
//
// ⚠️ 装饰必须排在 <ButlerHub> **后面**:点阵皮插件的 CSS 里联机线那 6 条还是
// `.butler-drawer.is-open ~ .blink-cable` 的后续兄弟选择器(Stage 3e 漏改的一批,正好靠这次
// 搬家原地复活)。排到前面去,它们会静默失配,线恒 `opacity: 0`。
//
// **初始**的 data-skin / data-theme 不需要在这儿盖:main.tsx 顶层那段"开机配色"逻辑(治首帧
// 闪白的那段)对任何 `boot` 都无条件执行,不区分 view 是 'butler' 还是主窗口——`buildBoot()`
// 每次懒创建都现读一份最新的(见 main/butler-view.ts)。这里只补 main.tsx 没管的 data-motion,
// 以及 skin/theme 的**热更新**(Stage 3b,见下面的 `theme.onChange` 订阅 + theme-attrs.ts)——
// 秘书开着的时候用户在设置里换皮/换主题,得跟着变,不能等下次重开才生效。
//
// ⚠️ business-data IPC 不需要新写(ButlerHub 自己直接调 window.api.butler.* / window.api.
// tasks.* 等,见 butler-hub.tsx)。回调转 IPC(openTasks/openProject/openSettings/
// busyChange/holdChange)、真正的 open/leaving 状态(见下面 `onOpenPush` 订阅)都已经接上了
// 真实 IPC 往返,不再是 stub。

// 挂载(createRoot + StrictMode/ErrorBoundary)由 main.tsx 的 `view === 'butler'` 分支统一做,
// 和 `./App` 是同一个模式 —— 这个模块只导出组件本身,不自己摸 #root。

import { useEffect, useState } from 'react'
import { applyHangerLocal, BH_GAP_FALLBACK, ButlerLinkCable, ButlerVine, HangerCord } from './butler-hanger'
import { ButlerHub } from './butler-hub'
import { useFieldFallback } from './emacs-field-fallback'
import { useUndoRoutes } from './undo-routes'
import { configureCancelRouting } from './cancel-stack'
import { configureIsearch } from './isearch'
import { configureKillRingUi } from './kill-ring'
import { startLayerReporting } from './layer-report'
import { LinkLayer } from './link-open'
import { completingRead, Minibuffer } from './minibuffer'
import { onPrefixArg } from './prefix-arg'
import { queryReplace } from './query-replace'
import { applyThemeAttrs } from './theme-attrs'
import { eventSignature, kbRef, shortcutCaptureRef } from './ui-shared'
import { defaultKeybindings } from '../../shared/keybind-defaults'
import { DEFAULT_HANGER, DEFAULT_SKIN_ID, type HangerStyle, type KeybindAction, type SkinId } from '../../shared/store'

const boot = window.api?.boot

if (boot?.motion) document.documentElement.dataset.motion = boot.motion
// 这份文档独有的标记 —— styles.css 里那几条「局部坐标修正」靠它和主窗口区分开(顶篷的
// right/width 在这儿要吃出血和 `--butler-vw-ref`,不是窗口视口的 14px/92vw)。
document.documentElement.dataset.butlerDoc = '1'

// 吊挂装饰在这份文档里的全套锚点一次落地,见 butler-hanger.tsx 的 `applyHangerLocal`:
//   · `data-hanger`      驱动 `.butler-drawer` 的钻孔遮罩和 `.bhang-rig` 孔位
//   · `data-hanger-anim` 驱动两版落法的关键帧(卡**和**绳子现在跑的是同一组)
//   · `--butler-bleed-*` 出血(卡往内缩,抵消 main 那边放大的 view)
//   · `--bh-top`/`--bh-x`/`--bh-gap`/`--bh-canopy-off` 绳身/顶篷/联机线的局部坐标
// 这两条 data-* 以前整个漏盖过(2026-10-04 用户报「绳子与面板的动画连接不顺畅」):秘书文档
// 从没被盖过它们,那批选择器永远不匹配,卡退回老的 `butler-summon`(0.34s)在跑,而主窗口
// 那半边的绳身跑的是 `bh-bounce-cord`(0.62s,另一组关键帧)—— 时长差近一倍、曲线也不是一条。
//
// 初值里的 `gap` 只能用兜底值:boot 快照里没有它(主窗口还没量过按钮),真值等第一条
// `onHangerPush` 到。首帧按 16.5 画一下、随后被真值盖掉,比完全不画好。
applyHangerLocal(
  boot?.hanger?.style ?? DEFAULT_HANGER.style,
  boot?.hanger?.anim ?? DEFAULT_HANGER.anim,
  null,
  BH_GAP_FALLBACK
)

// `--butler-vw-ref`/`--butler-vh-ref`:styles.css 的 `.butler-drawer` 靠它们算宽高上限,
// 默认值(styles.css `:root`)是真的 `100vw`/`100vh`,主窗口 DOM 版秘书从不覆盖、行为不变。
// 这份文档必须覆盖成"主窗口内容区"的宽高而不是这块 view 自己的视口——否则 `reportSize()`
// → `recompute()` 收紧 view bounds → 下一次量 vw/vh 又变小,会一路塌缩到 0(死锁的完整
// 说明见 channels.ts `CH.butlerView.hostSize` 头注)。这里只设初值,resize 时的热更新见下面
// 的 `onHostSize` 订阅。
function applyHostSizeVars(width: number, height: number): void {
  document.documentElement.style.setProperty('--butler-vw-ref', `${width}px`)
  document.documentElement.style.setProperty('--butler-vh-ref', `${height}px`)
}
if (typeof boot?.hostWidth === 'number' && typeof boot?.hostHeight === 'number') {
  applyHostSizeVars(boot.hostWidth, boot.hostHeight)
}

// styles.css 的 `body { background: var(--bg) }` 是给主窗口那块**不透明**画布用的(整个方案
// 成立的前提是这块原生 view 自己透明,见 main/butler-view.ts 头注①)——主窗口的 body 铺实色
// 没问题,因为它上面盖着 `.app` 撑满整个视口;这份文档里 `#root` 只包一个 `<ButlerHub>`,
// 卡片之外大片区域如果不把 body 也剪成透明,秘书就变成了一整块矩形的实色玻璃,而不是"只有
// 抽屉那一小片挡光"。内联样式的优先级天然盖过样式表里那条规则,不需要新开一条 CSS 选择器。
document.body.style.background = 'transparent'

// 键位表和取消链都是**每份文档一份**的,主窗口配的那份管不到这儿:不配的话 ⌃G 什么都不取消,
// 设置里改过的键在秘书面板里还是出厂的那套。
function applyKeybindings(custom: Partial<Record<KeybindAction, string>> | undefined): void {
  kbRef.current = { ...defaultKeybindings(window.api.platform), ...custom }
}
applyKeybindings(boot?.keybindings)

export default function ButlerStandalone() {
  // Stage 3b:皮肤热更新——创建时的值来自 `boot`(main.tsx 顶层已经把它盖上 <html>,这里
  // 只需要一份 React state 让 <ButlerHub> 的 `skinId` prop 跟着变)。主题(data-theme)
  // 不进 ButlerHub 的 props,只需要重新盖属性,不需要 state。
  const [skinId, setSkinId] = useState<SkinId>(boot?.skinId ?? DEFAULT_SKIN_ID)
  // k1/k3/v3 不只是 CSS 属性选择器的事——`<HangerRig>`(butler-hanger.tsx)按这个值决定要不要
  // 多渲染一个孔/一个结(k3 双孔),是真正的 JSX 结构分支,所以必须是 state,不能只靠
  // document.documentElement.dataset.hanger 这条 CSS 专用的副作用。
  const [hangerStyle, setHangerStyle] = useState<HangerStyle>(boot?.hanger?.style ?? DEFAULT_HANGER.style)
  // Stage 3e 收尾补的坑(2026-10-04,真机探针 butler-summon-probe.mjs 抓到):view 只在
  // "要打开"时才懒创建(见 main/butler-view.ts 头注),所以首次渲染永远是 open=true/
  // leaving=false——退场态只会在面板已经开过、随后关掉的那条路上到达,靠下面的 `onOpenPush`
  // 订阅更新,不需要在这儿猜一个别的初值。
  // `selfOpened` 的初值取 false = "当你叫的"。这一位只决定抢不抢输入框的焦点,而首次渲染
  // 这一拍 main 那边还没给这块 view 键盘焦点(`focusOnShow` 走的是 `setVisible` 的上升沿),
  // 所以即便首开恰好是她自弹的,猜错的后果也只是 activeElement 落在框里而键盘并不在这边——
  // 不会从人手里抽走键盘。等 `onOpenPush` 来第一条就校正了。
  const [openState, setOpenState] = useState({ open: true, leaving: false, selfOpened: false })
  // ⌃U 的等待态会吃掉数字键,得看得见。主窗口的角标画在另一份文档里,这儿自己画一份。
  // 「没有可以撤销的改动了」那类话由 <ButlerHub> 画在卡片里。
  const [argHint, setArgHint] = useState('')
  useEffect(() => onPrefixArg(setArgHint), [])

  // 按键的收尾(没接 emacs 键的框、吞 ⌥ 字形),主窗口那份管不到这份文档。
  useFieldFallback()
  useUndoRoutes()

  // ⌃G 与 Esc 同一条取消链、第三记 ⌥Y 那张列表、搜到一半按 ⌥⇧5 —— 和 App.tsx 里那三句同一个写法。
  const [, setKeysRev] = useState(0)
  useEffect(() => {
    configureCancelRouting({
      signatureOf: () => kbRef.current['cancel'],
      signatureFor: (e) => eventSignature(e),
      capturing: () => shortcutCaptureRef.current
    })
    configureKillRingUi(completingRead)
    // 跳转环在主窗口那份文档里,这儿没有「来处」可记。
    configureIsearch({ siteNow: () => null, pushSite: () => {}, replace: () => queryReplace(false) })
    const offKeys = window.api?.butlerView.onKeybindings((custom) => {
      applyKeybindings(custom)
      setKeysRev((n) => n + 1) // 面板里印着的键帽是渲染时读的
    })
    return () => {
      offKeys?.()
    }
  }, [])

  useEffect(() => {
    return window.api?.butlerView.onOpenPush((open, leaving, selfOpened) => {
      setOpenState({ open, leaving, selfOpened })
    })
  }, [])

  // `data-butler-state`:驱动 styles.css 里那约 40 条 `:root[data-butler-state='X'] .bhang…`
  // (Stage 3e 从 `.butler-drawer.is-X ~ .bhang` 机械改写过来的那批)。装饰搬进这份文档之后
  // 这条属性也得跟着搬 —— 主窗口那边仍然自己盖一份(App.tsx),两边同源但各盖各的文档,
  // 因为主窗口还留着 `.bhang__crown` 要用它。判据和 `<ButlerHub>` 给 `<aside>` 定三态 class
  // 的那套一字不差。
  useEffect(() => {
    document.documentElement.dataset.butlerState = openState.open
      ? 'open'
      : openState.leaving
        ? 'leaving'
        : 'hidden'
  }, [openState])

  // Stage 4:秘书自己的 focus/blur 向主进程报层栈(shortcut-router.ts 的 `layersBySender`
  // 按发信方分桶接住,不会和主窗口的层报互相覆盖)。不传 onChange —— 那是给主窗口 M-x
  // 面板按层筛命令用的,秘书没有自己的命令面板。
  useEffect(() => startLayerReporting(), [])

  useEffect(() => {
    return window.api?.theme.onChange((nextSkinId, nextTheme) => {
      setSkinId(nextSkinId)
      applyThemeAttrs(nextSkinId, nextTheme)
    })
  }, [])

  useEffect(() => {
    return window.api?.butlerView.onHangerPush((style, anim, hang, gap, toolbarOpen) => {
      setHangerStyle(style as HangerStyle)
      // 吊法/落法/出血/局部坐标一次全盖(见上面那段和 butler-hanger.tsx 的 applyHangerLocal)。
      // main 那边收到同一条 `hangerSync` 时也会重算 view 的 bounds,两边是同一个事件的两只脚。
      applyHangerLocal(style, anim, hang, gap)
      // `--butler-h` 的公式要减 `--butler-top`(工具条两态 58/77px,styles.css:2824)——
      // 这份文档自己从没被盖过 data-toolbar,不搭这班车的话永远停在默认的 58px,工具条开着
      // 时卡的可用高度会多算出 19px(真机探针 butler-split-probe.mjs BS1/BS3 抓到)。
      document.documentElement.dataset.toolbar = toolbarOpen ? '1' : '0'
    })
  }, [])

  useEffect(() => {
    return window.api?.butlerView.onHostSize((width, height) => {
      applyHostSizeVars(width, height)
    })
  }, [])

  useEffect(() => {
    // 自动收起闸门 ②/⑤(2026-10-04,真机探针 butler-morph-probe.mjs BM3 抓到):
    // `useButlerAutoHide`(butler-autohide.ts)判"在用她"原来靠主窗口自己文档上的
    // focusin/pointerdown/keydown/wheel 监听 + 现读 `.butler-drawer:hover`——秘书挪进这份
    // 独立文档之后,主窗口那边永远看不到这些事件,计时器到点就把面板收走,不管用户是不是正
    // 盯着她打字。这里把同一批信号原样转发给主进程再转给主窗口,补回这两个闸门。
    //
    // `capture: true`:和 butler-autohide.ts 原来在主窗口文档上注册的方式一致——要在事件到达
    // 具体控件之前就拿到,不被某个子组件的 `stopPropagation()` 挡住。
    const ping = (): void => window.api?.butlerView.activityPing()
    document.addEventListener('focusin', ping, true)
    document.addEventListener('pointerdown', ping, true)
    document.addEventListener('keydown', ping, true)
    document.addEventListener('wheel', ping, { capture: true, passive: true })
    return () => {
      document.removeEventListener('focusin', ping, true)
      document.removeEventListener('pointerdown', ping, true)
      document.removeEventListener('keydown', ping, true)
      document.removeEventListener('wheel', ping, true)
    }
  }, [])

  useEffect(() => {
    // 同上,鼠标是否压在抽屉上——主窗口原来靠现读 `:hover` 问,这份文档只能靠事件镜像,
    // 所以额外挂一道 `blur` 兜底:失焦时(比如鼠标按住拖出了窗口、或者切到了别的 App)强制
    // 置 false,防止漏接 pointerleave 卡死在 true 上,把自动收起永久锁死。
    const el = document.querySelector<HTMLElement>('.butler-drawer')
    if (!el) return
    const enter = (): void => window.api?.butlerView.hoverChange(true)
    const leave = (): void => window.api?.butlerView.hoverChange(false)
    el.addEventListener('pointerenter', enter)
    el.addEventListener('pointerleave', leave)
    window.addEventListener('blur', leave)
    return () => {
      el.removeEventListener('pointerenter', enter)
      el.removeEventListener('pointerleave', leave)
      window.removeEventListener('blur', leave)
    }
  }, [])

  useEffect(() => {
    // Stage 3a:秘书自己的文档量出 `.butler-drawer` 的真实宽高上报给 main 进程——position
    // 依赖主窗口当前宽度(main 进程自己已经有,见 butler-view.ts 的 recompute()),但 size
    // 是内容驱动的(`max-height` 只是个上限,真实高度是 auto),只有这份文档自己量得出来。
    const el = document.querySelector<HTMLElement>('aside.butler-drawer')
    if (!el) return
    // ⚠️ 0 一律丢掉(2026-10-04 真机实测,别删):面板关上时 `.butler-drawer.is-hidden` 是
    // `display: none`,ResizeObserver 会当场报一次 0×0——可那会儿原生 view 已经隐藏、渲染
    // 生命周期冻结,这个回调被**压在队列里**;等下一次打开让 view 可见、生命周期解冻,它抢在
    // 新尺寸之前投递出来,把刚算好的 420×834 覆盖成 0×0,bounds 从此钉死在 0×0——症状是
    // "第一次能开,之后再也开不出来"。0×0 在这条链路上永远不是合法尺寸,只代表"卡此刻不显示",
    // 丢掉它等于沿用上一次的好值,正是重开那一瞬间想要的行为。
    const report = (w: number, h: number): void => {
      if (w <= 0 || h <= 0) return
      window.api?.butlerView.reportSize(w, h)
    }
    // ⚠️ 必须先**同步量一次**再挂 ResizeObserver(2026-10-04 真机踩的死锁,别删这一行):
    // main 进程在 size 到位之前把这块原生 view 一直 `setVisible(false)` 藏着(butler-view.ts
    // 的 attach()/recompute()),而 Chromium 对隐藏的 view **不跑渲染生命周期** —— CSS 动画
    // 停在第 0 帧、ResizeObserver 永不投递。于是"等量出 size 才显示"和"显示了才量得出 size"
    // 互相等死,面板永远不出现,而且**全链路零报错**:主窗口那半边的绳子照画(它在另一份
    // 文档里,不受影响),卡一点影子都没有。真机日志里的样子是 recompute() 一直 size=null。
    //
    // `offsetWidth/offsetHeight` 走的是强制同步 layout,这条路不受冻结影响。
    // ⚠️ **不能**换成 `getBoundingClientRect()`:它带 transform,而入场动画 `butler-summon`
    // 的起始帧是 `scale(0.9)`——冻结时量出来会小 10%(420 → 378),view 收到的宽度不够,
    // 卡会被 view 的边缘裁掉一截。
    report(el.offsetWidth, el.offsetHeight)
    const ro = new ResizeObserver((entries) => {
      const e = entries[0]
      if (!e) return
      // border-box 口径,和上面那次 offsetWidth 对齐——两头口径不同会在第一次 RO 回调时
      // 让卡横跳一下。今天 `.butler-drawer` 没有 padding/border、两者恰好相等,但别靠这个。
      const bb = e.borderBoxSize?.[0]
      if (bb) report(bb.inlineSize, bb.blockSize)
      else report(e.contentRect.width, e.contentRect.height)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return (
    <>
      <ButlerHub
        open={openState.open}
        leaving={openState.leaving}
        // 她自弹的那种不抢键盘(2026-08-04 用户拍板)。这位以前在主窗口那份 <ButlerHub> 上
        // 是本地 state,Stage 3e 摘进这份文档之后断了,一路默认 false ⇒ 她自弹时照抢。
        // 2026-10-04 经 `butler-view:sync` 接回来,和 main 那边的 `focusOnShow` 同源。
        selfOpened={openState.selfOpened}
        skinId={skinId}
        hanger={{ ...(boot?.hanger ?? DEFAULT_HANGER), style: hangerStyle }}
        onClose={() => window.api?.butlerView.closeRequest()}
        onOpenTasks={() => window.api?.butlerView.openTasks()}
        onOpenProject={(id) => window.api?.butlerView.openProject(id)}
        onOpenSettings={() => window.api?.butlerView.openSettings()}
        onBusyChange={(busy) => window.api?.butlerView.busyChange(busy)}
        onHoldChange={(hold) => window.api?.butlerView.holdChange(hold)}
      />
      {/* 吊挂装饰里"跟着卡动"的那几件 —— **必须排在 <ButlerHub> 后面**(文件头最后那条 ⚠️:
          点阵皮插件的 CSS 的联机线还靠 `.butler-drawer.is-open ~ .blink-cable` 这种后续兄弟选择器)。
          ⚠️ 跟着 `openState.open || openState.leaving` 而不是只看 open:卡演退场的那 0.24s 里
          绳子得还在,否则卡自己飘走、绳子先没了(和主窗口那边 `butlerMounted` 同一个口径)。
          绕按钮那一株(part='crown')不在这儿,它留在主窗口,见 App.tsx 那段。 */}
      <HangerCord style={hangerStyle} open={openState.open || openState.leaving} />
      <ButlerVine
        style={hangerStyle}
        open={openState.open || openState.leaving}
        vine={boot?.hanger?.vine}
        part="canopy"
      />
      <ButlerLinkCable open={openState.open || openState.leaving} />
      {/* link-open.tsx 文件头注释里说的"委托挂一份、哪儿都不用自己接管"——Stage 3e 把秘书消息
          摘进了这份独立文档,主窗口那份 <LinkLayer> 够不着这儿,裸 <a href> 会打回"静默点不开"
          的老路(见 channels.ts `CH.butlerView.openLink` 头注)。localhost 链接够不到这份文档
          拥有的右侧预览面板,转发给主窗口;web/mail 链接(含右键菜单)这份委托自己就能处理。 */}
      <LinkLayer onLocal={(url) => window.api?.butlerView.openLink(url)} />
      {argHint && (
        <div className="macrobar" role="status" aria-live="polite">
          <span className="macrobar__arg">{argHint}</span>
        </div>
      )}
      <Minibuffer />
    </>
  )
}
