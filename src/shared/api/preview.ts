// Bridge contract fragment: the `preview` namespace of window.api. See ./index.ts.

import type { PreviewError, PreviewFindResult } from '../agent'

/** 预览里的页面开了一个同站标签(`target=_blank` / `window.open`),主进程已经把它收养成一块新视图。 */
export interface PreviewPopupOpened {
  /** 开它的那块视图(= 那个 site 标签的 id)。新标签插在它旁边、落在同一区。 */
  openerViewId: string
  /** 主进程铸的新视图 id(`pop-…`),渲染层直接拿来当新 site 标签的 id。 */
  viewId: string
  url: string
  /** ⌘点 / 中键开的(`background-tab`)—— 插进去但不切过去。 */
  background: boolean
}

/**
 * The embedded website previews — native WebContentsViews, ONE per right-side
 * "site" tab (`viewId`), all living at once in the main process. Only the active
 * conversation's active site tab is shown; the rest are kept hidden but alive.
 */
export interface PreviewApi {
  /** Show `viewId`'s view at the host rect (DIPs) and hide all others; `viewId=null` hides all. */
  sync: (
    viewId: string | null,
    rect: { x: number; y: number; width: number; height: number },
    visible: boolean
  ) => void
  /** Destroy a view when its tab (or conversation) closes. */
  close: (viewId: string) => void
  /**
   * 给 `viewId` 那一页拍一帧,回 JPEG data URL;视图不在 / 没加载过 / 拍出空图 ⇒ null。
   * 用途只有一个:「让位冻结帧」—— 原生视图要被浮层逼着藏起来之前,先拍下来铺进 DOM 里
   * 顶着(App.tsx 的 frozen 那段),浮层开着时右侧不再是一块空白。
   */
  capture: (viewId: string) => Promise<string | null>
  /** Load the newest HTML the agent built into `viewId`; resolves its filename or null. */
  loadLatest: (viewId: string, projectId?: string) => Promise<{ name: string } | null>
  /**
   * 最近改动的 N 个 html(项目相对路径 + mtime),新的在前 —— 「载入最新产物」旁边那颗
   * 下拉的数据源。**只是一张清单,不是通行证**:真加载还得过 {@link loadFile} 那道校验。
   * `limit` 上限 50,缺省 8。
   */
  listHtml: (projectId?: string, limit?: number) => Promise<Array<{ rel: string; mtimeMs: number }>>
  /**
   * 此刻在本机端口上听着、**进程 cwd 落在这个项目目录里**的服务 —— ▾ 端口选择器的第二个数据源
   * (第一个是 `terminal.list` 的 `TermInfo.url`,只认工具条起的 pty)。补的是 agent 后台起的、
   * 外部终端起的那些(2026-12-03)。判据与漏网见 main/listening-ports.ts。
   * 远程项目回空。和 {@link listHtml} 一样**只是清单,不是通行证**:加载仍过 openUrl 那道闸。
   */
  listPorts: (
    projectId?: string
  ) => Promise<Array<{ url: string; port: number; pid: number; command: string; cwdRel: string }>>
  /**
   * Load ONE named HTML file into `viewId` — 自动预览用的入口(AI 这一轮写完的那个文件),
   * 也是"指名道姓"和 {@link loadLatest} 的"扫最新"的区别所在。路径可相对项目根。
   * Resolves its project-relative name, or null when it isn't a loadable file inside
   * the workspace (不存在 / 软链跑出去了 / 没有这个项目)。
   */
  loadFile: (viewId: string, filePath: string, projectId?: string) => Promise<{ name: string } | null>
  /**
   * Load an arbitrary URL into `viewId` — used when the agent starts its OWN server
   * (e.g. `python -m http.server`) and shares a localhost link. Rejected unless it's a
   * localhost http(s) URL, so the right pane shows it instead of the external browser.
   */
  /**
   * `retries` 是给**刚起来的服务**留的:一个 dev server 打印出地址那一瞬间常常还没开始
   * accept,第一次加载必吃 ERR_CONNECTION_REFUSED —— 自动开的预览十有八九就停在
   * 「无法连接」那一页。缺省 0(用户手点链接时服务早在跑了,重试只会拖慢报错)。
   *
   * `keysToPage` = 载进来之后键盘跟进网页。只给亲手打的地址:那一格一载入就没了,人接下来要看的是网页。
   */
  openUrl: (viewId: string, url: string, projectId?: string, retries?: number, keysToPage?: boolean) => void
  /** Reload `viewId`'s current page. */
  reload: (viewId: string) => void
  /**
   * ⚠️ 这里原先还有 `startDev` / `stopDev` / `onDevStatus` —— 主进程自己 spawn 一个 dev
   * server 的那套。**2026-08-18(I4)整条删掉了**:它和「项目工具条」上那条 dev 命令是两个
   * 进程抢同一个端口,而现在带端口的命令跑起来会被 pty 嗅到地址、自动开一个预览标签
   * (run:url → App 的 openRunUrl),那条路径既知道命令是什么、也知道 cwd 在哪。
   * 要"起服务"就跑命令;这个命名空间只负责**把已有的地址装进哪块视图**。
   */
  /** Subscribe to preview runtime errors (console/load/crash) for the self-heal card. */
  onError: (callback: (err: PreviewError) => void) => () => void
  /**
   * ⌘F 在**预览容器**里找 —— 走 Chromium 自己的 `findInPage`(2026-09-04)。
   *
   * 为什么这一块非得过 IPC:那块 `WebContentsView` 里的文档**不在渲染进程里**。渲染层
   * 拿不到它的 DOM,既数不出命中也画不了高亮 —— 高亮是 Chromium 在那个页面上自己画的。
   * 这也正是 ⌃S / swoop 在预览里一个字都搜不到的原因,以及 ⌘F 这条命令存在的理由。
   *
   * 语义照浏览器的查找栏:
   *  · 查询串**变了** ⇒ 一次全新的搜索,从头找起(`forward` 此时无所谓)。
   *  · 查询串**没变** ⇒ 接着往下 / 往上走一个命中(`forward`)。
   *  · 空串 ⇒ 等同 {@link findStop},并且回一条 0/0(不回的话栏上那个数字会赖着不走)。
   *
   * 大小写走 **smart case**(全小写不分大小写,带大写就精确),和对话记录那半边同一条规矩。
   *
   * ⚠️ 回执是**异步的另一条通道**({@link onFound}),不是这个调用的返回值 ——
   *    Chromium 要扫完整页才数得出总数。
   */
  find: (viewId: string, query: string, forward?: boolean) => void
  /** 收起查找:清掉那个页面上的高亮与选区。幂等。 */
  findStop: (viewId: string) => void
  /** 查找战果(命中数 + 停在第几个,**从 1 数**)。查找栏上那个 `3/17` 就是它。 */
  onFound: (callback: (r: PreviewFindResult) => void) => () => void
  /**
   * 预览里的页面开了一个同站标签,主进程已经建好视图(规则见 main/web-surfaces.ts)。
   * 渲染层只负责插一个 site 标签 —— **不要再调 openUrl**,那块视图里页面已经在加载了。
   * 找不到 `openerViewId` 的归属(来源标签刚被关)⇒ 调 `close(viewId)` 把视图收掉。
   */
  onPopupOpened: (callback: (e: PreviewPopupOpened) => void) => () => void
  /** 视图里的页面自己 `window.close()` 了(只有被收养来的那种关得掉)—— 关掉对应的标签。 */
  onViewGone: (callback: (viewId: string) => void) => () => void
}
