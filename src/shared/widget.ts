// ─────────────────────────────────────────────────────────────────────────────
// 通知中心小组件 ↔ 主进程的线协议 —— 两边(TypeScript / Swift)唯一的一份约定。
// ─────────────────────────────────────────────────────────────────────────────
//
// ── 为什么是回环 HTTP,不是 App Group ─────────────────────────────────────────
// 原本最顺的通道是 App Group 共享容器(主进程写一个 json,小组件直接读)。走不了:
// `com.apple.security.application-groups` 的值必须是 `<TeamID>.<name>`,而 TeamID 只有
// 苹果签发的证书才有(见 scripts/make-signing-cert.sh 第 12-14 行 —— 自签证书的 OU 写什么
// codesign 都当 `TeamIdentifier=not set`)。免费 personal team 拿得到证书,但拿不到能在
// 两个 bundle 之间共享的 group 权限。
//
// 于是退到沙盒小组件**唯一**还剩的对外通道:`com.apple.security.network.client` + 127.0.0.1。
//
// ── 写权威仍然在主进程 ───────────────────────────────────────────────────────
// 小组件只读 `GET /today`、只提交 `POST /act`,不碰 tasks.json 一个字节。这是刻意的:
// 待办引擎是主进程独占写的(见 shared/tasks.ts 文件头 —— 渲染层整块覆写 selena-state.json,
// 多写者必然互相抹),多一个进程直接写盘就是把那个坑重新挖开。
//
// ── 没有令牌,靠的是这两条 ───────────────────────────────────────────────────
// 沙盒小组件读不到 ~/Library/Application Support/Selena 下的任何文件,所以"主进程写个
// 密钥文件、小组件读走"这条常规做法在这里是断的(它只看得见自己的容器)。替代防线:
//   ① 必须带 `X-Selena-Widget: 1` —— 这不是 CORS 简单请求头,浏览器发跨源请求前会先打
//      preflight,而我们对 OPTIONS 一律 405 且从不回 CORS 头,于是网页顺路打过来的
//      `fetch('http://127.0.0.1:45217/act')` 在浏览器那一侧就被挡死了;
//   ② 带了 `Origin` 头的一律 403 —— 原生客户端不会带它,带了就说明来自网页上下文。
// 剩下的风险面是"本机上另一个进程故意来调" —— 单用户 macOS 上那等于对方已经能直接改
// tasks.json,这道门不是最短的那块板。写在这里是为了别哪天被当成"忘了做鉴权"。

/** 依次试这几个口:被占了就往下挪一个,小组件那边也照这个顺序探。 */
export const WIDGET_BRIDGE_PORTS = [45217, 45218, 45219] as const

/** 必带的请求头(小写;node 的 headers 是小写的)。见文件头第 ① 条。 */
export const WIDGET_BRIDGE_HEADER = 'x-selena-widget'

/** 协议版本。小组件拿到对不上的 proto 就只显示"请更新 Selena",别去猜字段。 */
export const WIDGET_PROTO = 1

/**
 * 一次最多发几条。**不是**一屏放几行 —— 那个数在小组件自己那边(rowLimit,large 最多 5 行)。
 *
 * 刻意给得比屏上放得下的多很多:底下那句「还有 N 件」是拿"收到的条数 − 画出来的条数"算的,
 * 发 8 条的时候它最大只能说「还有 1 件」,哪怕今天其实排了 15 件 —— 一个**会低报的计数**
 * 比没有计数更坏(medium 正是因为"3 行容易被误解成只有 3 个"才砍掉的)。
 * 24 条 JSON 也就几 KB,走回环,不值得为此省。
 */
export const WIDGET_ITEM_LIMIT = 24

// ⚠️ 往 WidgetPayload 里**加**字段:Swift 那边(Bridge.swift)一律声明成 Optional。
//    `let x: Int` 这种非可选字段一旦主进程不发,`JSONDecoder` 整份解码失败 → payload = nil
//    → 卡上显示「Selena 没在运行」,而它明明开着。而 appex 是随 package.sh 单独装进
//    /Applications/Selena.app/Contents/PlugIns 的,主进程每次 build 都新、appex 不会 ——
//    「新主进程 + 旧 appex」是这台机器上的常态,不是边角情况。
//    **删**字段更没有退路:proto 号也救不了(解码在读到 proto 之前就炸了),
//    只能改完立刻重装 appex(scripts/widget-try.sh)。2026-09-16 删 `overdue` 就是这么办的。

export interface WidgetItem {
  id: string
  title: string
  state: string
  /** 本地时刻的显示串:今天的给 `HH:mm`,不在今天的给 `M/D HH:mm`。没排时间就没有这个字段。 */
  at?: string
  /**
   * 今天已经计到的秒数 —— **只含已经收掉的那些段**。正在跑的那一段刻意不算进来:
   * 小组件拿 `running.startedAt` 交给 `Text(timerInterval:)` 让系统自己走秒,
   * 那是 WidgetKit 里唯一不烧刷新预算的走秒方式(timeline 刷新一天就那么几十次)。
   * 所以正在跑那条的"今天总计" = `todaySec` + (now - startedAt),由小组件自己合。
   */
  todaySec: number
  /** 「等别人」——它是旗标不是状态(见 shared/tasks.ts 的 OrgTask.waiting)。 */
  waiting: boolean
  running: boolean
}

export interface WidgetPayload {
  proto: number
  /** 服务端生成的时刻(ISO)。小组件用它判断手里这份有多旧。 */
  generatedAt: string
  /** 此刻在跑的那段计时(单一全局时钟,见 main/tasks.ts clockIn)。 */
  running: { taskId: string; title: string; startedAt: string } | null
  /**
   * **只有今天排了时间的那批**(外加正在计时的那条,见 main/widget-view.ts 的挑选顺序)。
   * 不含「随时」(未排期)、不含逾期 —— 2026-09-16 用户指定:这块屏就说今天,别的地方去 app 里看。
   */
  items: WidgetItem[]
}

/** 小组件那三个按钮能提交的全部动作。新增待办不在这儿 —— WidgetKit 没有文本输入控件,
 *  `+` 是 `selena://task/new`,把焦点交回 app 自己那个输入框。 */
export type WidgetAction =
  | { kind: 'clock-in'; taskId: string }
  | { kind: 'clock-out' }
  | { kind: 'complete'; taskId: string }

export interface WidgetActionResult {
  ok: boolean
  /** 失败时的机器可读原因(小组件只用来决定要不要提示,不展示原文)。 */
  reason?: 'bad-action' | 'not-found' | 'no-clock'
  /** 动作执行完之后的新快照 —— 顺手带回去,省掉小组件再打一次 `GET /today`
   *  (交互式小组件按下按钮到重画之间那一下,少一个来回就少一次闪)。 */
  payload: WidgetPayload
}
