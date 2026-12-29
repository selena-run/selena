// ─────────────────────────────────────────────────────────────────────────────
// Butler panel as an independent, transparent WebContentsView — MAIN PROCESS.
// ─────────────────────────────────────────────────────────────────────────────
//
// 背景:秘书面板以前是主窗口 DOM 里的一块 fixed 浮层,而右侧站点预览是原生 `WebContentsView`
// (preview.ts)——原生视图永远画在 DOM 之上,跟 CSS z-index 无关,所以秘书没法真正叠在预览
// 上面,旧解法只能靠收窄预览的 bounds 让位。这里把秘书本身也做成一个原生 view:加载**同一份**
// renderer bundle(只挂 `<ButlerHub>`),背景透明,bounds 贴着抽屉的真实矩形走——这样它按
// `contentView.children` 的插入顺序天然叠在预览之上,不需要任何 z-index/裁剪技巧。
//
// 这条路的前提(透明背景合成、addChildView 重排语义)已经用一次性 spike 探针验证过,见
// e2e/labs/_butler-webcontentsview-spike-probe.mjs 文件头那段排雷记录 —— 简单说:
//   ① `setBackgroundColor('#00000000')` 之后,这块 view 自己 `capturePage()` 的结果里,
//      没画到的地方 alpha 精确为 0(真透明,不是背景色凑巧是白/黑)。
//   ② 对同一个 view 重复调用 `addChildView` 会把它移到 `contentView.children` 最后一位
//      (=画在最上面),不产生重复引用 —— `bringToFront()` 就是靠这条语义实现的。
//
// 和 preview.ts 的关键差异:
//   · 预览加载的是**不受信任的外部内容**(刚写的代码 / dev server),所以故意不带 preload、
//     用独立的非持久化分区隔离、拦 will-navigate/权限。秘书加载的是**我们自己的 app bundle**,
//     信任层级和主窗口一样,所以复用主窗口同一份 preload、同一个(默认)session —— 没有
//     "裁剪一份 preload" 的安全收益,徒增一套要维护的东西。
//   · 预览是"一个窗口 N 个 tab、每个 tab 一个 view"(PreviewRegistry),秘书是"一个窗口
//     最多一个 view",所以不需要 PreviewRegistry 那层按 viewId 分桶的注册表,ButlerViewManager
//     自己就是那唯一一个 view 的生命周期管理者。
//
// Stage 2:加载真正的 renderer bundle(带 `view: 'butler'` 的开机快照),不再是 Stage 1 的
// 内联占位页面。复用主窗口同一份 preload + 同一份 Vite 产物,靠 `SkinBoot.view` 分流成挂
// `<ButlerHub>` 而不是 `<App>`(见 shared/skin-boot.ts 和 renderer/src/main.tsx)。

import { WebContentsView, nativeTheme, type BaseWindow } from 'electron'
import { join } from 'path'
import { DEFAULT_HANGER, DEFAULT_MOTION, DEFAULT_SKIN_ID, type KeybindAction } from '../shared/store'
import { butlerBleedFor } from '../shared/butler-bleed'
import { SKIN_BOOT_ARG, type SkinBoot } from '../shared/skin-boot'
import { CH } from '../shared/api/channels'
import { loadState } from './store'

export interface ButlerViewRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ButlerViewSize {
  width: number
  height: number
}

/**
 * 贴着旧的 `.butler-drawer` CSS 走的固定右上边距(styles.css:`top: var(--butler-top)` /
 * `right: 14px`)。**只取 `--butler-top` 的基准态(58)**,不跟工具条开合的两态(58/77)走 ——
 * 那需要主窗口把 `toolbarOpen` 实时广播过来,而这纯粹是"工具条开着时卡矮 19px 还是贴题"这种
 * 装饰级的细节,不值得为它单开一条广播通道。计划里"低频字段只取一次值、不做热更新"的降级
 * 口径同样适用在这儿:v1 认这 19px 的账,想要两态再补。
 */
const RIGHT_MARGIN = 14
const TOP_MARGIN = 58

/**
 * 兜底闸门:文档加载完这么久还没报上尺寸,就用一块临时 bounds 先把 view 显出来
 * (见 `showProvisional()`)。正常路径上渲染层挂载那一刻就同步量了一次,这条永远不该触发。
 */
const SIZE_FALLBACK_MS = 1200

/**
 * 建 `SkinBoot` 快照,和 index.ts 建主窗口那段是同一套逻辑(取 loadState() + nativeTheme,
 * 见 shared/skin-boot.ts 头注)——秘书是懒创建、非启动路径,不需要那份"必须在第一帧之前"
 * 的紧迫性,但复用同一条 `additionalArguments` 通道免得再开一次 invoke 握手。
 */
function buildBoot(hostSize: ButlerViewSize): SkinBoot {
  const s = loadState()
  return {
    skinId: s.skinId ?? DEFAULT_SKIN_ID,
    theme: s.theme,
    dark: s.theme === 'dark' || (s.theme === 'auto' && nativeTheme.shouldUseDarkColors),
    view: 'butler',
    motion: s.motion ?? DEFAULT_MOTION,
    hanger: s.butlerHanger ?? DEFAULT_HANGER,
    hostWidth: hostSize.width,
    hostHeight: hostSize.height,
    keybindings: s.keybindings
  }
}

/**
 * 一个窗口最多一个秘书 view。构造这个类本身不占任何原生资源——真正建 `WebContentsView`
 * 要等 `attach()`,而 `attach()` 只应该在秘书**第一次真的要显示**时调用一次(懒创建,不是
 * 窗口一开就建):这台机器只有 7GB 内存(见 memory:machine-7gb-ram-node-heap-2g),不该让
 * 每扇窗口平白多背一个原生渲染进程,尤其秘书面板很多人整个会话都不一定打开一次。
 */
export class ButlerViewManager {
  private view: WebContentsView | null = null
  private host: BaseWindow | null = null
  private bounds: ButlerViewRect | null = null
  /** 主窗口经 `butler-view:sync` 报的"该不该显示"。真正调 `setVisible(true)` 还要等 `size`
   *  也到位(见 recompute())——不然会在正确尺寸测出来之前先露出一块 0×0 或上一次的旧矩形。 */
  private wantVisible = false
  /** 秘书自己的文档经 `butler-view:report-size` 报的 `.butler-drawer` 真实宽高(CSS px→DIP)。 */
  private size: ButlerViewSize | null = null
  /** 挂在 `win` 上的 resize 监听——x 由「窗口内容区宽度 − 卡宽 − 右边距」算,窗口一变宽/窄
   *  这个数就得跟着重算,不然卡会贴着上一次的窗口宽度停在半空或探出窗外。 */
  private onHostResize: (() => void) | null = null
  /** 秘书自己这块 webContents 此刻持不持有键盘焦点(Stage 4)。只给 `setVisible(false)` 那
   *  一支用——判断收起时要不要把焦点抢回主窗口,见那边的头注。 */
  private focused = false
  /** 这一次露面该不该把**键盘焦点**交给这块 view(2026-10-04 用户:「面板触发出来后焦点在
   *  输入框中」)。为什么要在 main 这边多一道:秘书文档里 `<ButlerHub>` 那个聚焦 effect 只
   *  能把**它自己文档的** activeElement 设成输入框,而这块 view 是独立的 webContents——
   *  OS 级键盘焦点还在主窗口上,于是光标看着在框里、打的字落进主对话。两头都要做。
   *  兑现时机在 `recompute()` 真正 `setVisible(true)` 之后:在那之前 view 还藏着,对藏着的
   *  view 调 `focus()` 是静默失效的(和 DOM 那边 display:none 不能 focus 是同一类坑)。 */
  private pendingFocus = false
  /** 主窗口报的「摊开着」。退场动画那一小段里它已经是假,而 `wantVisible` 还是真。 */
  private open = false
  /** 欠它一次键盘,到这个时刻为止(见 `takeKeyboard()`)。 */
  private owedUntil = 0
  /** 当前这版落法(`data-hanger-anim`)。只有一个消费者:`butlerBleedFor()` —— view 要留多大
   *  的出血余量(见 shared/butler-bleed.ts)。初值走 attach() 的 boot 快照,之后跟
   *  `pushHanger()` 更新。 */
  private anim: string = DEFAULT_HANGER.anim
  /** 当前这版吊法(`data-hanger`)。消费者同样只有 `butlerBleedFor()` —— v3 的顶篷会往卡的
   *  右缘外溢出一截藤,要多留一条出血。 */
  private hangerStyle: string = DEFAULT_HANGER.style
  /** 按钮底边 → 卡顶边那道缝的真值(`pushHanger()` 收的 `gap`,主窗口量好推过来的)。
   *  `butlerBleedFor()` 的 `top` 直接等于「这个数 + 4.5」(shared/butler-bleed.ts),真没量到
   *  (`attach()` 那一拍)才是 `undefined`,交给 `butlerBleedFor()` 自己退回兜底值 —— 2026-10-04
   *  那次回归就是这里原来**没有**存这个数,出血全靠一个写死的 21,缝比 16.5 宽的机器/皮肤
   *  (真机实测默认态就有,不是什么边角情况)直接把 stud/wire 露出出血区外,被 view 边缘裁掉。 */
  private gap: number | undefined = undefined

  /** 这个窗口的秘书 view 建好了吗(懒创建是否已经发生)。 */
  hasView(): boolean {
    return this.view !== null
  }

  /**
   * 主窗口自己的 webContents——Stage 3d 那五条「秘书发请求,main 转给主窗口执行」的目的地
   * (butler-view-ipc.ts 的 openTasks/openProject/openSettings/busyChange/holdChange)。
   * `host` 存的类型是 `BaseWindow`(建 view 只需要这一层,见 attach() 的入参),但这个仓库
   * 唯一的调用方(index.ts)传进来的永远是 `BrowserWindow` 实例——它才有 `webContents`。
   */
  hostWebContents(): Electron.WebContents | null {
    const w = this.host as unknown as { webContents?: Electron.WebContents }
    return w?.webContents ?? null
  }

  /** 按 `.webContents.id` 反查是哪个窗口的秘书 view 在报尺寸(`report-size` 的发送方是秘书
   *  自己的 webContents,不是主窗口——和 `butler-view:sync` 那条按 host id 查表是反过来的)。 */
  private static byContentsId = new Map<number, ButlerViewManager>()
  static forContentsId(id: number): ButlerViewManager | undefined {
    return ButlerViewManager.byContentsId.get(id)
  }

  /** 所有已经建好(懒创建已发生)的秘书 view——`fanout.ts` 的 `broadcast()` 用它把
   *  agent/tasks/butler/memory 事件也推进每一份已建好的秘书文档,见那边的头注。 */
  static all(): ButlerViewManager[] {
    return [...ButlerViewManager.byContentsId.values()]
  }

  /** 秘书自己这块 view 的 webContents(不是 `hostWebContents()` 那个主窗口的)。 */
  webContents(): Electron.WebContents | null {
    return this.view?.webContents ?? null
  }

  /** 建原生 view、加到窗口的 contentView 上(天然排在此刻已存在的其他 view 之后)。幂等。 */
  attach(win: BaseWindow): void {
    if (this.view) return
    this.host = win
    const hostBounds = win.getContentBounds()
    const boot = buildBoot({ width: hostBounds.width, height: hostBounds.height })
    // 出血余量按落法走(见 shared/butler-bleed.ts),初值和秘书文档那边读的是同一份 boot
    // 快照 —— 两边必须同一拍,否则卡会偏出血那么多。
    this.anim = boot.hanger?.anim ?? DEFAULT_HANGER.anim
    this.hangerStyle = boot.hanger?.style ?? DEFAULT_HANGER.style
    this.view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        // 复用主窗口同一份 preload —— 秘书加载的是我们自己的 bundle,信任层级和主窗口一样
        // (见文件头「和 preview.ts 的关键差异」),不裁剪一份专用 preload。
        preload: join(__dirname, '../preload/index.js'),
        // 开机快照:skin/theme/motion/hanger 创建那一刻的值 + `view: 'butler'` 这个路由标识,
        // 走 preload → `window.api.boot` → main.tsx 分流挂 `butler-standalone` 而不是 `App`。
        additionalArguments: [SKIN_BOOT_ARG + JSON.stringify(boot)]
        // ⚠️ 故意不给 partition —— 秘书加载的是我们自己的 bundle,该和主窗口共用同一个
        // (默认)session,不是像预览那样为隔离不受信任内容而给一个独立分区。
      }
    })
    // 透明背景是这整个方案成立的前提,见文件头。不开整窗 `transparent:true`,只对这一块
    // view 生效。
    this.view.setBackgroundColor('#00000000')
    // ⚠️ 破鸡生蛋死锁排雷记录(2026-10-01,真实 `shortcut:toggle-butler` 路径复现,直接
    // `ipcMain.emit` 的合成探针测不出来):`.butler-drawer` 的 CSS 原来用 `92vw`/`100vh`
    // 算宽高,而这两个单位在**这块 view 自己**头上指向的是它自己的 bounds——bounds 又是靠
    // 这份文档自己 `report-size` 报的内容尺寸反过来决定的(recompute()),两者互为因果:
    // 量出来多宽就把视口收多窄,越窄下一次量出来的 92vw/100vh 越小,一路塌缩到 0 并稳定
    // 停在那儿(不是单纯"冷启动时机不对",给多大的占位 bounds 都只是多拖几轮、最终照样收敛
    // 到 0)。真正的治法在 styles.css——`.butler-drawer` 的 92vw/100vh 换成了
    // `--butler-vw-ref`/`--butler-vh-ref` 两个变量,秘书文档把它们钉死成**主窗口**的真实
    // 宽高(见 buildBoot() 的 hostWidth/hostHeight + 下面 pushHostSize() 的 resize 实时推送),
    // 彻底切断这条因果环。
    // 这里仍然给一个非零的占位 bounds——不是为了解 vw/vh(已经跟 view 自己的 bounds 没关系
    // 了),纯粹是防"viewport 真的是 {0,0,0,0} 时 Chromium 索性不排版"这层更底层的不确定性,
    // 贴着窗口内容区给一个肯定非零的矩形最省心。这块占位不会被看见——可见性只看
    // `wantVisible && size`,和 bounds 是两件事,setVisible(false) 仍然生效。
    this.view.setBounds({
      x: 0,
      y: TOP_MARGIN,
      width: hostBounds.width,
      height: Math.max(0, hostBounds.height - TOP_MARGIN)
    })
    win.contentView.addChildView(this.view)
    this.view.setVisible(false) // bounds/内容都还没就位,先别露出一块空白矩形
    ButlerViewManager.byContentsId.set(this.view.webContents.id, this)
    // 这块原生 view 自己的键盘焦点状态——`setVisible(false)` 那一支要靠它判断收起时要不要
    // 把焦点抢回主窗口(见那边的头注),其余任何地方都不读这个字段。
    this.view.webContents.on('focus', () => {
      this.focused = true
    })
    this.view.webContents.on('blur', () => {
      this.focused = false
    })
    // 窗口宽度一变,x(= 窗口内容区宽度 − 卡宽 − 右边距)就得跟着重算——不看高度变化,那由
    // `report-size` 单独驱动。同时把新的主窗口宽高推给秘书自己的文档,让
    // `--butler-vw-ref`/`--butler-vh-ref` 跟着更新(不然窗口拉宽之后卡的 92%/100vh 上限
    // 还停在创建那一刻的旧值)——这一推会让秘书文档的 `.butler-drawer` 重新算一次尺寸、
    // 再报一次 `report-size`,和上面那段死锁排雷说的不是一回事:这次的因是**主窗口**宽高
    // 变了(外部事件),不是这块 view 自己的 bounds 追自己的尾巴。
    this.onHostResize = () => {
      this.recompute()
      this.pushHostSize()
    }
    win.on('resize', this.onHostResize)
    // electron-vite 惯例:dev 下 ELECTRON_RENDERER_URL 指向 Vite dev server(带 HMR),
    // build/preview 下未设置,走打包产物 —— 和 index.ts 建主窗口那段同一条判断。
    const rendererUrl = process.env['ELECTRON_RENDERER_URL']
    // ⚠️ 最后一道闸(2026-10-04,真机实测过的死锁,别删):size 到位之前这块 view 是藏着的,
    // 而藏着的 view 在 Chromium 里**不跑渲染生命周期** —— ResizeObserver 不投递、CSS 动画
    // 停在第 0 帧。而 size 恰恰只能由秘书文档里的 ResizeObserver 报上来,于是"等 size 才显示"
    // 和"显示了才量得出 size"互相等死,面板永远不出现,且全链路零报错(症状:主窗口那半边的
    // 绳子照画,卡一点影子都没有)。正常路径已经由渲染层挂载时那一次 `offsetWidth` 同步量
    // 解开(见 butler-standalone.tsx 里同日期那段),这里只是兜底:到点还没拿到真实尺寸,
    // 就用一块**视觉等价**的临时 bounds 先显出来。宁可短暂多吃一点点击,也不要一块静默消失
    // 的面板 —— 后者正是上面那次把人卡住一整轮的原因。
    this.view.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        if (!this.view || this.size || !this.wantVisible) return
        console.warn('[butler-view] 助理文档一直没上报尺寸,用临时 bounds 兜底显示')
        this.showProvisional()
      }, SIZE_FALLBACK_MS)
    })
    if (rendererUrl) {
      void this.view.webContents.loadURL(rendererUrl)
    } else {
      void this.view.webContents.loadFile(join(__dirname, '../renderer/index.html'))
    }
  }

  /**
   * 兜底显示:还没拿到真实尺寸时,用一块临时矩形把 view 显出来(只有 attach() 里那条
   * `SIZE_FALLBACK_MS` 定时器会调)。
   *
   * 卡在秘书自己这份文档里是 `position: fixed; top: 0; right: 0`(styles.css `.butler-drawer`
   * 那条 Stage 3e 的注释),所以把 view 的**右**边缘摆在「窗口宽 − RIGHT_MARGIN」、上边缘摆在
   * TOP_MARGIN,卡落到的屏幕位置和 `recompute()` 算出来的最终位置**逐像素相同** —— 真实尺寸
   * 随后到位、bounds 收紧时不会有任何跳动。
   */
  private showProvisional(): void {
    if (!this.view || !this.host) return
    const host = this.host.getContentBounds()
    // 出血要照 `recompute()` 同一份算(卡在文档里是 `top: --butler-bleed-top; right:
    // --butler-bleed-right`,不是 0/0)——不带的话这块临时矩形会把卡摆到偏出血那么多的位置,
    // 真实尺寸到位时跳一下,正好毁掉这条兜底想保住的东西。
    const bleed = butlerBleedFor(this.anim, this.hangerStyle, this.gap)
    this.view.setBounds({
      x: 0,
      y: TOP_MARGIN - bleed.top,
      width: Math.max(0, host.width - RIGHT_MARGIN + bleed.right),
      height: Math.max(0, host.height - TOP_MARGIN + bleed.top)
    })
    this.view.setVisible(true)
    this.redeemPendingFocus() // 兜底路径也得兑现,否则这一趟开出来的面板键盘焦点是空的
    // ⚠️ 故意**不**写 `this.bounds`、也不 `pushBounds()`:那份是给 `containsPoint()`(横扫
    // 手势按指针位置分派)和主窗口 `--bh-hang` 锚点用的**真·卡矩形**,拿这块铺满的临时矩形
    // 去喂它们,会让整个内容区吞掉手势、绳子的锚点瞬移到窗口最左边。保持 null 是安全的降级:
    // containsPoint 恒 false(手势照常给底下的人),主窗口那边收到 hang=null 会沿用上一次的值。
  }

  /**
   * 把秘书 view 挪到 `contentView.children` 最后一位(=画在最上面)。
   *
   * 什么时候需要:预览面板是"新开一个 site 标签页就建一个新的原生 view"(PreviewRegistry.
   * ensure),而秘书通常更早就建好了——一块**后建的**原生 view 天然排在秘书前面(=盖住秘书),
   * 除非秘书重新顶一下自己。调用方是 index.ts 里 PreviewRegistry 的 `onViewCreated` 回调。
   */
  bringToFront(): void {
    if (!this.view || !this.host) return
    this.host.contentView.addChildView(this.view)
  }

  /**
   * 皮肤/主题热更新(Stage 3b)——转给秘书自己的文档。只管 skin/theme 这两个字段,见
   * channels.ts `CH.theme` 那段头注(其余 data-* 字段只取创建时一次值,不做热更新)。
   */
  pushTheme(payload: { skinId: string; theme: string }): void {
    this.view?.webContents.send(CH.theme.push, payload)
  }

  /**
   * 吊挂装饰的样式 + 孔位热更新——转给秘书自己的文档,见 channels.ts `hangerSync` 那段头注。
   * 这个字段本来按 v1 范围划在"只取创建时一次值"里,但后来发现 `.butler-drawer` 自己的钻孔
   * 遮罩(`:root[data-hanger=...] .butler-drawer`)和 `.bhang-rig` 都长在这份文档上,不热更新
   * 的话,在设置里切换「吊挂装饰」时秘书这半边的孔/结完全不会跟着变,主窗口那半边(绳身/
   * 顶篷)倒是会——两半不一致,比"全不更新"更糟,所以这个字段单独破例。
   */
  pushHanger(payload: { style: string; anim: string; hang: number | null; gap: number; toolbarOpen: boolean }): void {
    // `anim`/`style`/`gap` 都决定这块 view 要留多大的出血(见 shared/butler-bleed.ts)——换落法/
    // 换吊法/缝宽变了(按钮被标题栏右侧的药丸推一下)都要立刻重算一次 bounds,不然新那版的
    // 动画和装饰会按旧那版的余量被裁。gap 用 0.5px 的阈值而不是严格不等:它是渲染层每次
    // `measure()`(resize/药丸增减/药丸 MutationObserver)都会重发的一个数,严格比较会让
    // 亚像素的量测噪声也触发一次 bounds 重算,白白多一帧跳动。
    const gapChanged = this.gap === undefined || Math.abs(payload.gap - this.gap) > 0.5
    if (payload.anim !== this.anim || payload.style !== this.hangerStyle || gapChanged) {
      this.anim = payload.anim
      this.hangerStyle = payload.style
      this.gap = payload.gap
      this.recompute()
    }
    this.view?.webContents.send(CH.butlerView.hangerPush, payload)
  }

  /** 设置里改了键位 —— 秘书的文档自己有一份键位表(取消键、翻历史……都读它),得跟着变。 */
  pushKeybindings(keybindings: Partial<Record<KeybindAction, string>>): void {
    this.view?.webContents.send(CH.butlerView.keybindingsPush, keybindings)
  }

  /**
   * `sync` 收到的 `{open, leaving}` 原样转发给秘书自己的文档——驱动 `<ButlerHub open leaving>`
   * 走它自己那三态 CSS。见 channels.ts `CH.butlerView.sync`/`openPush` 那段头注:原生可见性
   * (`setVisible`)和这两位是两件事,不要合并成一条——原生要等 `open || leaving` 才下线,
   * 文档里的 `open`/`leaving` 则要如实传,否则退场动画永远没有机会播放。
   */
  pushOpenState(payload: { open: boolean; leaving: boolean; selfOpened: boolean }): void {
    this.view?.webContents.send(CH.butlerView.openPush, payload)
  }

  /**
   * 把**主窗口**当前内容区宽高推给秘书自己的文档,用来钉死 `--butler-vw-ref`/
   * `--butler-vh-ref`(见 channels.ts `CH.butlerView.hostSize` 那段头注)。创建时的初值走
   * boot 快照(buildBoot() 的 hostWidth/hostHeight),这里只管窗口 resize 之后的实时更新。
   */
  private pushHostSize(): void {
    if (!this.view || !this.host) return
    const b = this.host.getContentBounds()
    this.view.webContents.send(CH.butlerView.hostSize, { width: b.width, height: b.height })
  }

  /**
   * 秘书自己的文档报的 `.butler-drawer` 真实宽高到了(整数 DIP,取整逻辑和 preview.ts 一致)。
   * x/y 不经这条路——见文件头 `RIGHT_MARGIN`/`TOP_MARGIN` 那段注释,这里只存宽高、交给
   * `recompute()` 统一算最终 bounds。
   */
  reportSize(size: ButlerViewSize): void {
    // ⚠️ 0 一律不收(和 butler-standalone.tsx 那半边是同一道闸,两头都挡是故意的——这边是
    // 权威方):0×0 只可能来自 `.butler-drawer.is-hidden` 的 `display: none`,而那一拍的
    // ResizeObserver 回调会被冻结的渲染生命周期压到**下一次打开**才投递,把刚算好的真实
    // 尺寸覆盖成 0,bounds 从此钉死(症状:第一次能开,之后再也开不出来)。
    if (size.width <= 0 || size.height <= 0) return
    this.size = { width: Math.round(size.width), height: Math.round(size.height) }
    this.recompute()
  }

  /**
   * 主窗口报的"该不该显示"。**不在这里直接 `setVisible`**——`size` 可能还没到(懒创建刚
   * `attach()` 完、秘书文档还在首次渲染的那一小段),先露出去只会闪一块 0×0 或上一次的旧矩形。
   * 真正的显隐由 `recompute()` 在"两个条件都满足"时统一拍板。
   */
  setVisible(visible: boolean, opts: { open: boolean; focusOnShow: boolean }): void {
    // ⚠️ 2026-10-04:只在 `wantVisible` 的**上升沿**记这一笔,不是每次 `setVisible(true)` 都记
    //    ——窗口 resize、切吊法、退场动画那几拍都会再调进来,每次都抢焦点等于用户点哪儿都会被
    //    秘书把键盘拽回去。`focusOnShow` 由 ipc 那层按 `open && !selfOpened` 算好(她自弹的
    //    不抢键盘,2026-08-04 用户拍板的规矩,见 butler-hub.tsx 那个聚焦 effect 的头注)。
    if (visible && !this.wantVisible && opts.focusOnShow) this.pendingFocus = true
    if (opts.open && !this.open) {
      if (Date.now() < this.owedUntil) this.pendingFocus = true
      this.owedUntil = 0
    }
    this.open = opts.open
    this.wantVisible = visible
    if (!visible) {
      this.pendingFocus = false
      // 这是一块独立的原生 view,`setVisible(false)` 不保证 Electron 会把键盘焦点自动交还
      // 给主窗口——如果用户是在秘书聊天框里按 Esc 把它关掉的,焦点很可能还"悬空"挂在这块
      // 已经隐藏的 view 上,表现是"关闭之后主窗口的快捷键短暂失灵",没有任何报错(Stage 4)。
      // 只在 `hadFocus` 为真时才抢——自动收起(闲置超时)发生时用户很可能根本不在秘书里,
      // 强制抢焦点反而会打断用户正在别处(比如编辑器)做的事。
      const hadFocus = this.focused
      this.view?.setVisible(false)
      this.pushBounds()
      if (hadFocus) this.hostWebContents()?.focus()
      return
    }
    this.recompute()
  }

  /**
   * 把秘书 view 当前的 x/y/宽度/可见性报回**主窗口**自己的文档——`useHangerAnchor` 算
   * `--bh-hang` 要用(见 channels.ts `bounds` 那段头注),x/width 的真源就是下面
   * `recompute()` 刚算出来的同一份 `this.bounds`,不在渲染层重新推导一遍。
   *
   * ⚠️ `y` 是 2026-10-04 补的:吊挂装饰搬进秘书自己的文档之后,那边要在**它自己的**局部
   * 坐标系里摆绳子,需要"按钮底边 → 卡顶边"那道缝的真值。而缝的真源在这儿,不在 CSS ——
   * `TOP_MARGIN` 是个常量,**不跟** `--butler-top` 的工具条两态(58/77)走(见那条常量的
   * 头注"v1 认这 19px 的账")。主窗口渲染层照 `--butler-top` 去减,工具条一开就会算出 35.5
   * 这个屏幕上根本不存在的缝,绳子当场长出 19px。
   */
  private pushBounds(): void {
    const host = this.hostWebContents()
    if (!host) return
    const b = this.bounds
    host.send(CH.butlerView.bounds, b ? { x: b.x, y: b.y, width: b.width, visible: this.wantVisible } : null)
  }

  /**
   * 把 `size`(秘书自己量的)+ `host` 当前窗口宽度(主进程随手就能拿到,不用问渲染层)合成
   * 最终 bounds,再按 `wantVisible` 决定要不要显出来。**两个输入到齐才显示**——见上面两条方法
   * 各自的 ⚠️。x 靠窗口宽度算,所以窗口 resize(见 attach() 里挂的监听)也会走到这儿。
   */
  private recompute(): void {
    if (!this.view || !this.host || !this.size) {
      return
    }
    const hostWidth = this.host.getContentBounds().width
    const b: ButlerViewRect = {
      x: Math.max(0, Math.round(hostWidth - this.size.width - RIGHT_MARGIN)),
      y: TOP_MARGIN,
      width: this.size.width,
      height: this.size.height
    }
    // ⚠️ `this.bounds` 存的永远是**卡自己**的矩形,不带出血 —— 它的两个消费者
    // (`containsPoint()` 的横扫手势分派、`pushBounds()` 喂给主窗口算 `--bh-hang` 的锚点)
    // 要的都是"卡画在哪儿",把出血算进去会让手势判定多吃一圈、绳子的锚点偏出血那么多。
    this.bounds = b
    // view 本身要比卡大一圈,开合动画才有地方走(整段理由见 shared/butler-bleed.ts)。
    // 文档那边用 `--butler-bleed-top/right` 把卡往内缩同样的量,两边抵消 ⇒ 卡落到屏幕上的
    // 位置和不带出血时逐像素相同。
    // ⚠️ x 故意**不夹到 0**:夹了就等于把卡往右推出血那么多。窗口窄到左缘探出去时宁可让
    // Electron 把 view 裁在窗口边上(卡本体仍在窗口内),也不要卡横跳。
    const bleed = butlerBleedFor(this.anim, this.hangerStyle, this.gap)
    this.view.setBounds({
      x: b.x - bleed.left,
      y: b.y - bleed.top,
      width: b.width + bleed.left + bleed.right,
      height: b.height + bleed.top + bleed.bottom
    })
    if (this.wantVisible) {
      this.view.setVisible(true)
      this.redeemPendingFocus()
    }
    this.pushBounds()
  }

  /**
   * 把键盘焦点交给这块 view——只在 `pendingFocus` 立着、且 view 刚刚真的显出来之后调
   * (见 `pendingFocus` 的头注)。一次性:兑现完就清掉,免得后面任何一次 resize/重算
   * 顺手又抢一遍。
   *
   * ⚠️ 这只给**原生**焦点。光标落进哪个框是秘书文档自己那个聚焦 effect 的事
   * (butler-hub.tsx,看板态给 bar 的输入框、对话态给大框),两件事各管一头、缺一不可。
   */
  private redeemPendingFocus(): void {
    if (!this.pendingFocus || !this.view) return
    this.pendingFocus = false
    this.view.webContents.focus()
  }

  /**
   * 键盘还给它:人是在它里面按的键,事也是它做的,只是中途借到主窗口去了(前缀键、命令单)。
   *
   * 正被命令单盖着的话,等它重新露面再给 —— 对藏着的页面要焦点,键盘哪边都不在。这一笔不能靠
   * 上面那个上升沿:手快的话单子收起时退场动画还没演完,这块 view 一直没藏过。
   * 单子一收它就回来了,过了这一会儿还没回来就作废,别让她下回自己弹出来时抢键盘。
   */
  takeKeyboard(): void {
    if (this.open) this.view?.webContents.focus()
    else this.owedUntil = Date.now() + 1000
  }

  /**
   * 窗口内容坐标系里的这个点,落在秘书 view 上吗——和 preview.ts 的 `containsPoint` 同一个
   * 判据、同一个用途(横扫手势按指针位置分派)。秘书 view 不透明的地方只有抽屉那一小块,
   * 但 bounds 命中测试不认像素透明度(见 spike 探针排雷记录③),所以这里仍然是矩形判定——
   * 只要 `setBounds` 贴着抽屉真实形状走(而不是给个大矩形靠透明蒙混),这个矩形本身就足够准。
   */
  containsPoint(x: number, y: number): boolean {
    const b = this.bounds
    if (!this.view || !b) return false
    return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height
  }

  /** 关窗/秘书彻底不再需要时的显式收尾——BaseWindow 关闭不会自动销毁子 view。 */
  destroy(): void {
    if (!this.view) return
    ButlerViewManager.byContentsId.delete(this.view.webContents.id)
    if (this.onHostResize) {
      try {
        this.host?.removeListener('resize', this.onHostResize)
      } catch {
        /* host 可能已经没了 */
      }
      this.onHostResize = null
    }
    try {
      this.host?.contentView.removeChildView(this.view)
    } catch {
      /* host 可能已经没了 */
    }
    try {
      this.view.webContents.close()
    } catch {
      /* 窗口销毁时子 webContents 可能已经先走了 */
    }
    this.view = null
    this.host = null
    this.bounds = null
    this.size = null
    this.wantVisible = false
  }
}
