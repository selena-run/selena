// 通知中心里的「Selena 待办」—— 看今天的事项 + 一按启停 + 勾掉完成。
//
// ── 三件事是怎么分的 ─────────────────────────────────────────────────────────
//   Bridge.swift   怎么跟主进程说话(端口、协议、解码)
//   这里           长什么样(View) + 按钮按下去发生什么(AppIntent)
//   主进程         **唯一的写者**。这边一个字节都不碰 tasks.json,见 shared/widget.ts 文件头。
//
// ── 没有「快速新增一条」的输入框,这不是偷懒 ──────────────────────────────────
// WidgetKit 只有 Button / Toggle 两种交互控件,**没有任何文本输入**(到 macOS 26 仍然没有)。
// 所以 `+` 只能是 `selena://task/new` —— 把 app 唤到前台、焦点落进它自己那个输入框。
//
// ── 走秒为什么用 Text(_:style:.timer) ────────────────────────────────────────
// 小组件不是一直在跑的进程,它只在系统给的 timeline 时刻被重画,一天的刷新预算就几十次。
// 自己起 Timer 走秒等于把预算一分钟烧光,然后剩下一整天是死的。`style: .timer` 是系统在
// 渲染层自己走字,**不消耗任何刷新预算** —— 这是唯一正确的做法。

import WidgetKit
import SwiftUI
import AppIntents
import os

/// ⚠️ 一律用 `.notice`(default 级),**别用 `.info` / `.debug`** —— 那两级事后 `log show`
/// 取不回来,只能全程挂着 `log stream`,而通知中心/图库那几屏没法用脚本打开,
/// 根本没法"全程挂着"。取证方式:`log show --last 5m --predicate 'process == "SelenaWidget"'`。
///
/// 留着不删:这个扩展最难查的一直是「改了没生效」和「改了没用」在屏幕上长得一模一样
/// (chronod 会保活复用扩展进程、缓存 descriptor、从磁盘恢复归档的 timeline)。
/// 每行都带 `buildTag`(见下),这是**唯一**还能分辨这件事的手段 —— 卡面上那个版本戳
/// 2026-09-17 按用户要求拿掉了。
private let plog = Logger(subsystem: "com.selena.app.widget", category: "provider")

/// 跑在通知中心里的那份**到底是不是我刚编的**。读 appex 自己的 CFBundleVersion,
/// 所以只要 Info.plist 那一个地方改了就会跟着变 —— 不用记得两处同步。
///
/// 每一行 provider 日志都带着它:chronod 会保活复用扩展进程、缓存 descriptor、从磁盘恢复
/// 归档的 timeline,「改了没生效」和「改了没用」在屏幕上长得一模一样,没有这个戳只能靠猜。
/// 2026-09-17 之前它是画在卡的标题上的,用户要求拿掉 —— 挪到日志里,能力一点没少。
private let buildTag = "v" + ((Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "?")

// ── Timeline ─────────────────────────────────────────────────────────────────

struct SelenaEntry: TimelineEntry {
  let date: Date
  /// nil = 这一趟没拉到(Selena 没开,或端口不通)。界面要如实说,别显示一份过期的假清单。
  let payload: BridgePayload?
}

/// 「编辑小组件」图库里那张样张。
///
/// ⚠️ 2026-09-17 之前 `placeholder` 返回的是 `payload: nil`,于是图库里走的是空状态
///    「Selena 没在运行 / 点一下打开」两行小字,系统再按 `.redacted(.placeholder)` 把它压成
///    两条灰杠 —— 整张卡看上去就是白的,用户直接问"为什么显示是这样的"。
///    图库要回答的是**"它长什么样"**,不是"此刻 Selena 开没开"。
///
/// 内容刻意造得像真的(有时刻、有「在等别人」、有已经计过时间的那一条),这样他在图库里
/// 就能判断这张卡值不值得加;但 id 全是 `sample-*`,点不到任何真待办上。
private extension BridgePayload {
  static var sample: BridgePayload {
    BridgePayload(
      proto: Bridge.proto,
      generatedAt: "",
      running: nil,
      items: [
        BridgeItem(id: "sample-1", title: "写周报", state: "TODO",
                   at: "09:30", todaySec: 1500, waiting: false, running: false),
        BridgeItem(id: "sample-2", title: "和 A 对齐口径", state: "NEXT",
                   at: "11:00", todaySec: 0, waiting: true, running: false),
        BridgeItem(id: "sample-3", title: "修那个 flaky 用例", state: "TODO",
                   at: "14:00", todaySec: 0, waiting: false, running: false),
        BridgeItem(id: "sample-4", title: "过一遍设计稿", state: "TODO",
                   at: "16:30", todaySec: 0, waiting: false, running: false)
      ]
    )
  }
}

struct SelenaProvider: TimelineProvider {
  func placeholder(in context: Context) -> SelenaEntry {
    plog.notice("\(buildTag) placeholder family=\(String(describing: context.family)) preview=\(context.isPreview)")
    return SelenaEntry(date: Date(), payload: .sample)
  }

  func getSnapshot(in context: Context, completion: @escaping (SelenaEntry) -> Void) {
    plog.notice("\(buildTag) snapshot family=\(String(describing: context.family)) preview=\(context.isPreview)")
    // 图库那一屏(isPreview)**立刻**给样张,不打网络:那里的渲染预算很紧,而我们顺着探
    // 三个口最坏要 1.5s×3;超时的话它只会拿到一张"拉不到"的空卡,比样张更没用。
    if context.isPreview {
      completion(SelenaEntry(date: Date(), payload: .sample))
      return
    }
    Task {
      completion(SelenaEntry(date: Date(), payload: await Bridge.today()))
    }
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<SelenaEntry>) -> Void) {
    Task {
      let payload = await Bridge.today()
      let now = Date()
      plog.notice("\(buildTag) timeline family=\(String(describing: context.family)) preview=\(context.isPreview) items=\(payload?.items.count ?? -1)")
      // 刷新节奏:正在计时的时候勤一点(那一屏在动),闲着就疏一点;拉不到就更疏 ——
      // Selena 没开的时候每 10 分钟醒一次去撞一个没人听的端口,纯属白烧预算。
      //
      // 真正让它「跟手」的不是这个节奏,是主进程那边的 widget-poke
      // (清单一变就 reloadAllTimelines,见 src/main/widget-bridge.ts)。这里只是兜底。
      let after: TimeInterval = payload == nil ? 1800 : (payload?.running != nil ? 600 : 1200)
      completion(Timeline(entries: [SelenaEntry(date: now, payload: payload)],
                          policy: .after(now.addingTimeInterval(after))))
    }
  }
}

// ── 按钮按下去发生什么 ───────────────────────────────────────────────────────
//
// 三个 intent 形状一样:提交 → 让系统重画。`reloadAllTimelines` 那一句不能省 —— 交互式
// 小组件在 `perform()` 返回后会重画一次,但那一次拿的仍可能是旧 timeline。

struct SelenaClockInIntent: AppIntent {
  static var title: LocalizedStringResource = "开始计时"

  @Parameter(title: "任务") var taskId: String

  init() {}
  init(taskId: String) { self.taskId = taskId }

  func perform() async throws -> some IntentResult {
    _ = await Bridge.act(["kind": "clock-in", "taskId": taskId])
    WidgetCenter.shared.reloadAllTimelines()
    return .result()
  }
}

struct SelenaClockOutIntent: AppIntent {
  static var title: LocalizedStringResource = "停止计时"

  init() {}

  func perform() async throws -> some IntentResult {
    // 不带 taskId:单一全局时钟,停的永远是"现在开着的那一条"(见 main/tasks.ts clockOut)。
    _ = await Bridge.act(["kind": "clock-out"])
    WidgetCenter.shared.reloadAllTimelines()
    return .result()
  }
}

struct SelenaCompleteIntent: AppIntent {
  static var title: LocalizedStringResource = "标记完成"

  @Parameter(title: "任务") var taskId: String

  init() {}
  init(taskId: String) { self.taskId = taskId }

  func perform() async throws -> some IntentResult {
    _ = await Bridge.act(["kind": "complete", "taskId": taskId])
    WidgetCenter.shared.reloadAllTimelines()
    return .result()
  }
}

// ── 界面 ─────────────────────────────────────────────────────────────────────

/// 新建待办的落点。scheme 的注册在 src/main/index.ts。
private let newTaskURL = URL(string: "selena://task/new")!
private let openURL = URL(string: "selena://open")!

// ── 配色 ─────────────────────────────────────────────────────────────────────
//
// 比稿里整张卡是**白字压深色玻璃**。玻璃做不到 ——
// 分水岭是苹果私有的 `preferredBackgroundStyle`,已结案,证据在文件尾 containerBackground
// 那一大段。所以这里退而求其次:**把比稿那张卡的实际像素算出来,固化成不透明色**。
//
//     深蓝壁纸 ≈ (27,58,92)
//   → 通知中心拉开时压的暗化层 rgba(8,20,34,.42) → (19,42,68)
//   → 卡片那层白 .13(顶)/.085(底)                → 顶 (50,70,92) / 底 (39,60,84)
//
// 所以它是**偏蓝的深色**,不是中性炭灰 —— 因为比稿里那份"深"本来就是他的壁纸透上来的。
// 想要中性炭灰,只改下面两个常数,别的一个字都不用动。
//
// ⚠️ 代价说在前面:这张卡从此**不跟系统浅色/深色走**,浅色模式下它是通知中心里
//    唯一一块深色积木。这是"照比稿"的必然结果 —— 比稿只画了深色一版。
//    要它跟系统走,去掉文件尾那句 `.environment(\.colorScheme, .dark)`,
//    再给这两个常数各配一套浅色值。
private let cardTop = Color(.sRGB, red: 50 / 255, green: 70 / 255, blue: 92 / 255, opacity: 1)
private let cardBottom = Color(.sRGB, red: 39 / 255, green: 60 / 255, blue: 84 / 255, opacity: 1)

/// 比稿的 `#ffd699`。**刻意不是饱和橙**:走秒那一行一直亮着,饱和橙压在深底上会一直抢视线,
/// 而它只是个状态,不是警报。
private let amber = Color(.sRGB, red: 1.0, green: 214 / 255, blue: 153 / 255, opacity: 1)

/// 「已计 25 分」/「已计 1 小时 12 分」/ 没到一分钟就不显示 —— 秒级数字在这块屏上只是噪声。
///
/// 2026-09-17 从 `1h12m` / `48m` 改成中文量词,照比稿页走:
/// 第二行现在是 ` · ` 串起来的一句话(`09:30 · 已计 25 分`),里头混着 `25m` 这种缩写会
/// 读成两种语言。
private func clockedLabel(_ sec: Int) -> String? {
  if sec < 60 { return nil }
  let m = sec / 60
  return m >= 60 ? "已计 \(m / 60) 小时 \(m % 60) 分" : "已计 \(m) 分"
}

/// 行与行之间那条发丝线。0.5pt、压到一成透明度 —— 比稿三选一里定的是 B(电池小组件就是这个)。
///
/// ⚠️ 上下那 8pt 留白是**线的一部分**,不是随手加的:比稿 `.hair { margin: 8px 0 }`。
///    这块卡的呼吸感大半来自它(每行之间因此有 16pt 空档)。想找地方多塞一行的话,
///    这里是第一个会被盯上的数 —— 动之前先想清楚:
///    2026-09-16 压行高塞第 8 行,真机上一句话判了「挤」。
///
/// ⚠️ 不用 `Divider()`:它自带左右内边距、颜色跟着系统分隔符走(在 widget 的材质底上偏重),
///    而且会把 VStack 的 spacing 一起吃掉。要 0.5pt 和这个淡度只能自己画。
private struct Hairline: View {
  var body: some View {
    Rectangle()
      .fill(.white.opacity(0.18))
      // ⚠️ 1pt,不是比稿那个 0.5pt。2026-09-17 用户报「两行才一条分隔线」,而代码里画的
      //    就是相邻两行各一条(`idx > 0`),4 行该出 3 条 —— 也就是说**有几条根本没画出来**。
      //    没能重现是哪几条(通知中心没法用脚本打开,量不到像素),所以这里不猜原因,
      //    直接把两个可能的亚像素成因一起堵掉:
      //      ① 高度 0.5pt 在非整数倍缩放的屏上会被摊进两个物理像素,各剩一半 alpha ≈ 看不见;
      //      ② 行距原来是 45 + 0.5 + 16 = 61.5pt(非整数),相邻两条线的亚像素相位交替 ——
      //         正好能解释"隔一条丢一条"。现在 45 + 16 = 61,整数。
      //    淡度也从比稿的 .14 提到 .18:比稿是画在纯色 div 上的,这里叠在系统的材质底上,
      //    同一个 alpha 实际观感更淡(这跟"偏低调那一档"不冲突 —— 看不见的线不是低调,是没有)。
      .frame(height: 1)
      // 7.5 → 6(2026-09-17):"行内容更紧密"这件事一半是靠收这里,不是光压行高。
      // 节距仍然是整数(38 + 13 = 51),别改成让它带小数的值 —— 见上面 ② 那条。
      .padding(.vertical, 6)
  }
}

/// 勾选圈。比稿 `.ck`:直径 18、1.5pt 内描边。
///
/// ⚠️ 别再往小改。上一版是 13pt 的 `Image(systemName: "circle")`,在真机上点不准 ——
///    小组件里点错一次的代价是一次完整往返(拉起 Selena、执行、重算 timeline、重画),
///    比"圈画大了两像素"贵得多。
///
/// 刻意是空心圈而不是方框 checkbox:一按就没了,不存在"勾上等确认"那个中间态。
private struct CheckRing: View {
  /// 已完成的那条给实心绿勾(比稿 `.ck.on`)。只有"在跑的那条已经被标完成"才会走到这儿。
  let done: Bool

  var body: some View {
    ZStack {
      if done {
        Circle().fill(Color(.sRGB, red: 48 / 255, green: 209 / 255, blue: 88 / 255, opacity: 1))
        Image(systemName: "checkmark")
          .font(.system(size: 10, weight: .bold))
          .foregroundStyle(.black.opacity(0.75))
      } else {
        Circle().strokeBorder(.white.opacity(0.42), lineWidth: 1.5) // 比稿 `.ck`
      }
    }
    .frame(width: 18, height: 18)
  }
}

/// 启停/停止那个小胶囊。比稿 `.btn`:高 22、最窄 22、圆角 11、左右内边距 9。
/// 不用实心填充 —— 那会把整张卡的层次压过去(比稿 §2 的判断)。
///
/// ⚠️ `padding` 必须在 `frame(minWidth:minHeight:)` **之前**:反过来的话 22 是内容框,
///    padding 加在外面,单图标那颗按钮会变成 40pt 宽。
private struct PillButton<Content: View>: View {
  /// 在跑那条给暖色(比稿 `.btn.run`),其余是中性的(`.btn`)。
  let warm: Bool
  @ViewBuilder let label: () -> Content

  var body: some View {
    label()
      .font(.system(size: 10.5, weight: .semibold))
      .foregroundStyle(warm ? amber : .white.opacity(0.88))
      .padding(.horizontal, 9)
      .frame(minWidth: 22, minHeight: 22)
      .background(
        Capsule().fill(warm ? Color.orange.opacity(0.26) : Color.white.opacity(0.14))
      )
      .overlay(
        Capsule().strokeBorder(warm ? Color.orange.opacity(0.32) : Color.white.opacity(0.18),
                               lineWidth: 0.5)
      )
  }
}

private struct RowView: View {
  let item: BridgeItem
  let startedAt: Date?

  private var done: Bool { item.state == "DONE" }

  /// 第二行。比稿是 ` · ` 串起来的**一句话**,不是几个各管各的小标签:
  ///   `09:30 · 已计 25 分` · `14:00 · 等别人` · 一段都没有时才是 `没排时间`。
  ///
  /// ⚠️ 必须拼成一个 `Text`(用 `+`),不能用 HStack:在跑那条要塞
  ///    `Text(start, style: .timer)` —— 它本身是 `Text`,能参与拼接,而系统在渲染层自己走秒,
  ///    是 WidgetKit 里唯一不烧刷新预算的走秒方式(见 shared/widget.ts 对 todaySec 的注释)。
  ///    拆成 HStack 的话分隔点要自己摆,`· ` 会跟着 Spacer 漂。
  private var meta: Text {
    var parts: [Text] = []
    if let at = item.at { parts.append(Text(at)) }
    if item.waiting { parts.append(Text("等别人")) }
    if item.running, let start = startedAt {
      // 口径 = **本次这一段**,和 Selena 标题栏那个计时对齐(2026-09-16 用户指定)。
      // 别再往前挪 todaySec 去凑"今天的总计":两块屏上同一件事显示两个数,
      // 谁都不知道该信哪个 —— 一致性比多给一个信息值钱。
      parts.append(Text(start, style: .timer))
    } else if let d = clockedLabel(item.todaySec) {
      parts.append(Text(d))
    }
    guard let first = parts.first else { return Text("没排时间") }
    return parts.dropFirst().reduce(first) { $0 + Text(" · ") + $1 }
  }

  var body: some View {
    HStack(spacing: 10) {
      Button(intent: SelenaCompleteIntent(taskId: item.id)) {
        CheckRing(done: done)
      }
      .buttonStyle(.plain)

      VStack(alignment: .leading, spacing: 2) {
        Text(item.title)
          .font(.system(size: 12.5))
          .lineLimit(1)
          .strikethrough(done)
          .foregroundStyle(.white.opacity(done ? 0.40 : 0.92))
        meta
          .font(.system(size: 10.5))
          .monospacedDigit() // 比稿的 tabular-nums:走秒的时候整行不许左右抖
          .foregroundStyle(.white.opacity(0.52)) // 比稿 `.row .t2`
          .lineLimit(1)
      }

      Spacer(minLength: 4)

      if item.running {
        Button(intent: SelenaClockOutIntent()) {
          PillButton(warm: true) { Image(systemName: "stop.fill") }
        }
        .buttonStyle(.plain)
      } else if !done {
        Button(intent: SelenaClockInIntent(taskId: item.id)) {
          PillButton(warm: false) { Image(systemName: "play.fill") }
        }
        .buttonStyle(.plain)
      }
    }
    // 两行字本身占 31(12.5pt 行高约 16 + spacing 2 + 10.5pt 约 13),所以 38 = 上下各留 3.5。
    //
    // 这个数被来回判过三次,记下来免得再绕:
    //   27  → 2026-09-16 真机上判「挤」
    //   45  → 照比稿 `.row { padding: 7px 0 }` 给的,2026-09-17 判「太松,行内容再紧一点」
    //   38  ← 现在。注意"紧"的观感一半在行**距**不在行**高**:
    //         Hairline 的上下留白同时从 8 收到 6,每行的节距 61 → 51(-16%)。
    // ⚠️ 改这个数要回去改 rowLimit(那边是按它 + Hairline 的 13 倒推的),
    //    否则最后一行会被压出容器,而 WidgetKit **不滚动**,压出去就是没了。
    .frame(height: 38)
  }
}

private struct EmptyStateView: View {
  let text: String
  let hint: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Spacer(minLength: 0)
      Text(text).font(.system(size: 12)).foregroundStyle(.white.opacity(0.55))
      if let hint {
        Text(hint).font(.system(size: 10)).foregroundStyle(.white.opacity(0.38))
      }
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct SelenaWidgetView: View {
  var entry: SelenaEntry

  /// ⚠️ 这两个数字是**按行高倒推的**,不是拍的:
  ///     每多一行要 51pt = RowView 的 38 + Hairline 连上下留白的 13(1 + 6×2)。
  ///     large 345 − 自己加的上下留白 12 − 表头 16 − 底栏 22 − 两道 spacing 16 = 279
  ///       无横条:5×38 + 4×13 = 242 ≤ 279 ✓(6 行要 293,溢出)
  ///     立了横条再减(走秒那一条 28 + 它下面的发丝线 13 + 多一道 spacing 8)= 49 → 230
  ///       有横条:4×38 + 3×13 = 191 ≤ 230 ✓(5 行要 242,溢出)
  ///     余量刻意留得比上一版足:2026-09-17 这一轮同时动了三个尺寸,算错一个的代价是
  ///     最后一行**静默**消失(不报错、不滚动),不值得为多挤一行去啃那点余量。
  /// 改行高或改 Hairline 的留白就得回来改这里,否则最后一行会被压出容器
  /// (WidgetKit **不滚动**,压出去就是没了)。
  ///
  /// 2026-09-17 从 7/6 降到 5/4,是照比稿页改样式的代价:
  /// 行高 32→45、行间从 0 变成 16。少的那两行有底下「还有 N 件」兜着 ——
  /// 他两次都判过「宁可少一行也别挤」,这次是同一把尺子。
  /// 想换回密度,只动这两个常数 + RowView 的 frame + Hairline 的 padding 三处。
  private var rowLimit: Int { showsRunningBar ? 4 : 5 }

  private var startedAt: Date? {
    guard let iso = entry.payload?.running?.startedAt else { return nil }
    return Bridge.parseISO(iso)
  }

  /// 在跑的那条单独立一条横条(大号走秒 + 一个停)。
  private var showsRunningBar: Bool {
    entry.payload?.running != nil && startedAt != nil
  }

  /// 要显示的行。立了横条就把在跑的那条从清单里摘掉 —— 否则同一件事出现两次。
  private var rows: [BridgeItem] {
    Array(listable.prefix(rowLimit))
  }

  /// 该进清单的(= 全部减去已经立在横条上的那条)。
  private var listable: [BridgeItem] {
    let all = entry.payload?.items ?? []
    return showsRunningBar ? all.filter { !$0.running } : all
  }

  /// 一屏放不下、被截掉的件数。
  private var hiddenCount: Int { max(0, listable.count - rows.count) }

  var body: some View {
    // spacing 8 而不是 6:和行高一起放宽的,见 rowLimit 那段注释里的倒推。
    VStack(alignment: .leading, spacing: 8) {
      header
      runningBar
      content
      footer
    }
    // ⚠️ 上下各 6pt 是**我们自己加的**,不是系统给的。WidgetKit 在 macOS 上给的默认
    //    content margins 左右够、上下几乎没有 —— 表头那一行和底栏那一行是贴着卡边的,
    //    2026-09-17 用户判「太靠近边缘,不美观」。
    //    左右不加:系统那份已经够了,再加会让每行的正文比勾选圈缩得更进去。
    //    这 12pt 是从行高里挪出来的(45 → 38,见 RowView),所以行数没掉。改任一边
    //    都要回去核 rowLimit 的倒推。
    .padding(.vertical, 6)
  }

  /// 顶部那条走秒:大号橙色计时 + 一个停。
  ///
  /// 在跑那条的**标题去了表头**(比稿图 1:`● 正在跑 · 修那个 flaky 用例`),这里只剩数字和按钮 ——
  /// 表头那一行本来只写死了两个字「今天」,白占一整行。
  /// 计时口径 = **本次这一段**,和 Selena 标题栏对齐(和行内那个同口径)。
  @ViewBuilder private var runningBar: some View {
    if showsRunningBar, let start = startedAt {
      HStack(spacing: 8) {
        Text(start, style: .timer)
          .font(.system(size: 19, weight: .medium))
          .monospacedDigit()
          .foregroundStyle(amber)
        Spacer(minLength: 4)
        Button(intent: SelenaClockOutIntent()) {
          PillButton(warm: true) {
            HStack(spacing: 4) { Image(systemName: "stop.fill"); Text("停") }
          }
        }
        .buttonStyle(.plain)
      }
      .padding(.top, 4) // 比稿 `.row { padding-top: 4px }`
      Hairline()
    }
  }

  /// 表头。比稿 `.ttl`:11.5pt / semibold / 次级色 / 字距 0.3。
  ///
  /// 在跑的时候整行让给「● 正在跑 · 标题」(比稿图 1),否则是「今天 · N 件」。
  /// **件数写在这儿是刻意的**:一屏放不下的时候,不看底下那句「还有 N 件」也知道今天一共几件 ——
  /// 一块说不清总量的待办屏,他的判词是"还不如不放"(见 medium 被砍掉那次)。
  ///
  /// ⚠️ 这里曾经并着一个 `v19` 版本戳(2026-09-17 用户要求去掉)。它解决的问题是真的:
  /// chronod 会保活复用扩展进程、缓存 descriptor、从磁盘恢复归档的 timeline,所以
  /// 「改了没生效」和「改了没用」在屏幕上长得一模一样。但那是**我**排查时要的,
  /// 不该占着他每天要看的那块屏。同一件事现在由日志承担,一个字都没丢:`buildTag` 进了
  /// SelenaProvider 每一行 `.notice`,取证方式见文件头那个 Logger 的注释。
  private var header: some View {
    HStack(spacing: 6) {
      if showsRunningBar {
        Circle()
          .fill(Color(.sRGB, red: 1.0, green: 159 / 255, blue: 10 / 255, opacity: 1))
          .frame(width: 6, height: 6)
        Text("正在跑 · " + (entry.payload?.running?.title ?? ""))
      } else if let payload = entry.payload, payload.proto == Bridge.proto {
        Text("今天 · \(payload.items.count) 件")
      } else {
        // 拉不到/版本对不上:件数是假的,一个字都别说(见 shared/widget.ts 的口径注释)。
        Text("今天")
      }
      Spacer(minLength: 4)
    }
    // 13 而不是比稿的 11.5:2026-09-17 用户在真机上判「太小」。
    // 这一行在跑的时候放的是**任务标题**,不是装饰性的表头 —— 它和行内标题(12.5)同一个量级
    // 才讲得通,比稿把它当 caption 是画在 329px 的静态图上得出的结论。
    .font(.system(size: 13, weight: .semibold))
    .foregroundStyle(.white.opacity(0.66)) // 比稿 `.ttl`
    .lineLimit(1)
    .kerning(0.3)
  }

  @ViewBuilder private var content: some View {
    if let payload = entry.payload {
      if payload.proto != Bridge.proto {
        EmptyStateView(text: "请更新 Selena", hint: "小组件和主程序的版本对不上")
      } else if payload.items.isEmpty {
        // 空卡不是故障,它本身就是一条信息(今天没排事)—— 别再拿"随时"那批来补位,
        // 那次的教训写在 main/widget-view.ts 文件头 ①。文案照比稿。
        EmptyStateView(text: "今天清空了", hint: "按右下角的 + 加一条")
      } else if rows.isEmpty {
        // 只有一条在跑:那条已经在横条上了,清单是空的。别显示"今天没有排期"。
        EmptyStateView(text: "今天就这一件", hint: nil)
      } else {
        // spacing 0:行距由 RowView 自己的 frame(height:) 给,发丝线夹在中间。
        // 走 enumerated 是为了"第一行前面不画线" —— 这条线是**分隔**不是**边框**。
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(rows.enumerated()), id: \.element.id) { idx, item in
            if idx > 0 { Hairline() }
            RowView(item: item, startedAt: startedAt)
          }
          Spacer(minLength: 0)
        }
      }
    } else {
      // 如实说"拉不到",不显示一份可能已经过期的旧清单 —— 一个显示着错事项的待办小组件
      // 比一个空的更坏。
      EmptyStateView(text: "Selena 没在运行", hint: "点一下打开")
    }
  }

  /// 底栏:左边"这一屏没放下的件数",右边那颗 `+`。
  ///
  /// `+` 从表头搬到了这儿(比稿也在这儿):表头那一行在跑的时候要放「正在跑 · 标题」,
  /// 再挤一颗按钮进去只会把标题截得更短,而标题才是那一行的全部意义。
  ///
  /// ⚠️ 2026-09-16 去掉了左边那句"另有 N 件逾期"(用户指定:这块屏只说今天)。主进程那边
  /// 连 `overdue` 字段一起删了,别想当然地以为 `payload.overdue` 还在。
  /// ⚠️ 件数不能写 `items.count - rowLimit`:立了横条的时候在跑那条是**显示了**的,
  ///    只是不在清单里,那样算会多报一件 —— 所以用 `hiddenCount`。
  private var footer: some View {
    HStack(spacing: 8) {
      if let payload = entry.payload, payload.proto == Bridge.proto, hiddenCount > 0 {
        Text("还有 \(hiddenCount) 件")
          // 12 而不是比稿的 10.5(2026-09-17 用户判「太小」)。这句是**这一屏唯一说得清
          // "还有多少没看见"的地方**,看不清等于没有 —— 不能按装饰性文字的字号给。
          .font(.system(size: 12))
          .foregroundStyle(.white.opacity(0.62))
      }
      Spacer(minLength: 4)
      // 新增一条只能是这个形状 —— WidgetKit 没有文本输入(见文件头)。
      // 比稿 `.plus`:22×22 圆钮。
      Link(destination: newTaskURL) {
        Image(systemName: "plus")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(.white.opacity(0.80))
          .frame(width: 22, height: 22)
          .background(Circle().fill(.white.opacity(0.14)))
          .overlay(Circle().strokeBorder(.white.opacity(0.18), lineWidth: 0.5))
      }
    }
  }
}

struct SelenaWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "SelenaTasks", provider: SelenaProvider()) { entry in
      SelenaWidgetView(entry: entry)
        .widgetURL(openURL) // 点空白处 = 打开 Selena
        // ⚠️ 必须**强制**深色。卡是我们自己画成深的(见 cardTop/cardBottom 那段),
        //    但语义色(`.primary` / `.secondary` / `.tertiary`)跟的是**系统外观** ——
        //    浅色模式下它们会解析成黑色系,于是黑字压深蓝底,一个字都看不清。
        //    所以这句和那两个常数是**一对**,要改一起改。
        //    (界面里绝大多数颜色已经写成显式的 `.white.opacity(x)` 去对比稿了,
        //     这句兜住剩下那些由 SwiftUI 自己挑色的地方:按钮高亮、系统打的占位符码等。)
        .environment(\.colorScheme, .dark)
        // macOS 14 起这一句是**必须**的(不写会被运行时抱怨)。
        //
        // ══════ 结案:通知中心里的玻璃效果,第三方小组件做不到(2026-09-16)══════
        // 分水岭是 chronod 描述符里的一个字段,不是我们写什么背景:
        //     preferredBackgroundStyle    我们 = 0    苹果那几个透明的 = 2
        // 这台机器上 267 条 widget 描述符里只有 22 条是 2,归属正好五个 bundle:
        //     时钟 WorldClockWidget · 快捷指令 · 通讯录 PeopleWidget · 电池 · 家庭
        // ——跟用户凭肉眼点出来的"只有电池、家庭、通讯录这些是透明的"一字不差。
        // 其余字段(supportsVibrantContent / supportsAccentedContent / backgroundRemovable /
        // sdkVersion / spatialSurface=glass / 环境里的 renderingMode=fullColor +
        // backgroundViewPolicy=Include)我们和电池**逐字相同**。
        //
        // 设这个字段的 API 在 WidgetKit 的 dylib 里确实存在,但不在公开 SDK 里:
        //     enum WidgetKit.WidgetBackgroundStyle { opaque, blur, transparent }
        //     (extension in WidgetKit) WidgetConfiguration.preferredBackgroundStyle(_:) -> some
        //     (extension in WidgetKit) WidgetConfiguration.backgroundStyle(_:) -> some
        //     (extension in WidgetKit) View.widgetBackgroundStyle(Color/LinearGradient) -> some
        // 符号在 WidgetKit.tbd 里,声明在 WidgetKit.swiftinterface 里**一个都没有**
        // (整份接口 `@_spi` 出现 0 次,SDK 也不附 .private.swiftinterface)。
        // 实编 `.preferredBackgroundStyle(.transparent)` 的报错:
        //     value of type 'StaticConfiguration<some View>' has no member 'preferredBackgroundStyle'
        // 所以这跟 Team ID、签名、免费 Apple ID 都没关系 —— 换成 99 美元的开发者账号也一样。
        //
        // ⚠️ 别再往这里塞半透明色或材质去"盖掉"白底。2026-09-16 用**版本戳 + 像素解方程**
        //    重测了一轮(前几轮是脏的:run_on_host 传了 sync:reuse,跑的是没同步的旧码,
        //    那批结论全作废)。干净的那一轮数据:
        //        不透明红 / 半透明红(0.5) → 反解画布 C = 2×half − opaque
        //        浅色: (238,97,87) / (243,170,168) → C=(248,243,249) ≈ 白
        //        深色: (238,104,95) / (134,67,63)  → C=(30,30,31)   ≈ 近黑
        //    两种外观下画布都是**跟着系统外观走的不透明纯色**,跟壁纸(浅色 (44,69,110) /
        //    深色 (11,27,56))毫无关系 —— alpha 在我们这条路上从来没活过。
        //    `.clear` → (254,254,254),`.ultraThinMaterial` → (246,246,246):材质确实画进去了
        //    (值不同),但被压平了,不会留成 vibrancy 层。
        //    ⚠️⚠️ 但**别**由此推出"Include 就不可能透":同一个通知中心里,电池拿到的也是
        //    `fullColor/Include`,它却是真玻璃(深色下量到 (62,62,66),比壁纸还亮)。
        //    Include 只是"把开发者的背景画进去",不等于垫白底。
        //
        // 已经用版本戳验过、确实生效、结果都是白卡的六种写法(别再重测):
        //   `.clear` → 254 · `.ultraThinMaterial` → 246 · `Color.red` → 238,97,87 ·
        //   `Color.red.opacity(0.5)` → 243,170,168(=叠白) · 强制 `.colorScheme(.dark)` ·
        //   **整句不写**(v11,落到 WidgetKit 默认背景)→ 一样 254。
        // 另外两条也验过、也没用,别重来:
        //   v13 补 Assets.car + Info.plist 的 NSWidgetBackgroundColorName(全透明 colorset)
        //       —— 这是电池那个 appex 唯一比我们多写的外观键,加了照样实心。
        //   v14 把 minos 和 LSMinimumSystemVersion 一起顶到 27.0(试"新外观按构建年份发")
        //       —— 照样实心,而且代价是 appex 只能装 macOS 27,已回退。
        //   `.widgetTexture(.glass)` 在 macOS 上根本不存在:WidgetTexture 标着
        //       `@available(macOS, unavailable)`,只给 visionOS。
        // ── 2026-09-17:既然透不了,那就**自己把卡画成深色的** ────────────────────
        // 上面那张清单里有一条常被误读:`Color.red` 量到 (238,97,87)。它说明的是
        // **不透明色确实画进去了**(差值是色彩管理,不是被垫白),只有 alpha 活不下来。
        // 所以"照比稿"这件事里,唯一做不到的是**透**,颜色是做得到的。
        //
        // 四层里我们只能留两层(① backdrop 模糊、④ 外阴影都归系统管):
        //   ② 那层渐变 —— 用比稿在他那张深蓝壁纸上的**实际像素**(见 cardTop/cardBottom)
        //   ③ 顶边 1pt 内高光 + 整圈 0.5pt 淡边,也就是玻璃的"厚度"。
        //      圈用 `ContainerRelativeShape`:小组件的圆角半径由宿主决定,写死多少都会错位。
        .containerBackground(for: .widget) {
          ZStack(alignment: .top) {
            LinearGradient(colors: [cardTop, cardBottom], startPoint: .top, endPoint: .bottom)
            ContainerRelativeShape().strokeBorder(.white.opacity(0.16), lineWidth: 0.5)
            Rectangle().fill(.white.opacity(0.26)).frame(height: 1)
          }
        }
    }
    // 声明"我的背景可以被移除"。**不写这句,Remove 这条策略压根不会出现在宿主给的
    // supportedRenderSchemes 里**(参数默认是 true,但**默认值 ≠ 已调用**)。
    //
    // ⚠️ 但它只是**必要条件**,不是充分条件 —— 写了也未必透。通知中心里的实例拿到的
    // 一直是 `[fullColor/Include]`,也就是系统垫了一张不透明白画布。
    // ⚠️⚠️ 别按**尺寸**去解释这件事。我曾经写过"large 拿不到 Remove、苹果电池 large
    // 也一样、所以 large 不可能透" —— **是错的**,推翻它的是用户截图:电池那块就是 large,
    // 而且它是透的。错因是我对日志做了去重,把 `color=` 那一列的差异合并掉了,于是只剩
    // 尺寸这一个变量看起来相关。抓日志的时候**每一列都要原样打印**。
    .containerBackgroundRemovable(true)
    .configurationDisplayName("Selena 待办")
    .description("今天的事项,能直接启停计时、勾掉完成。")
    // ⚠️ **只给 large,别把 medium 加回来**(2026-09-17 用户指定)。
    // medium 在通知中心里只有 155pt 高,减掉 header/footer/spacing 剩 107pt,按行高 32 只放
    // 得下 3 行 —— 他的原话是「还不如不放,容易被误解成只有 3 个」。那张卡不是"少显示几件",
    // 是**在说一件假话**:一屏 3 行看不出后面还有没有,而这块屏的全部用处就是"今天有几件"。
    // 压行高到 26.5 能塞 4 行,但 27 那一版已经判过「挤」,不走这条路。
    // ══════ ⚠️⚠️ 从这个数组里**删掉**一个尺寸,代价比你想的大得多(2026-09-17 亲历)══════
    // 删掉 .systemMedium 之后,他桌面上那个**早就摆着的 medium 实例**每次刷新都会要
    // `SelenaTasks:systemMedium`,而扩展已经不认这个 family 了:
    //     Request ended for SelenaTasks:systemMedium - error: CHSErrorDomain Code=1100
    //         "No matching descriptor was found for the kind and family specified."
    //     Batch end - failure: Code=1100
    //     Task [16] [.:SelenaTasks] Reload failed; 0 retries remaining: Code=1050 timelineReloadFailed
    // ⚠️ 关键在最后一行:失败是记在 **kind 这一层**的,不是那一个 family 上。于是**通知中心里
    //    那张好好的 systemLarge 也拿不到 timeline**,`.../com.apple.chrono/timelines/` 一直是空的,
    //    卡就永远停在被 `.redacted(.placeholder)` 打码的占位骨架上 —— 屏幕上看起来就是
    //    "小组件没有内容",跟数据、跟渲染、跟端口通不通**都没关系**,极难往这个方向想。
    // 真相是我们的 provider 其实跑成功了(日志里 `timeline preview=false items=8`),
    // 只是结果被同一批里 medium 那一路整批拖废。
    //
    // 所以:**要减 family,必须先确认没有任何一个该尺寸的实例还摆在桌面/通知中心里**。
    // 怎么查(不用开通知中心,窗口名就是小组件名):
    //     python3 -c "import Quartz; [print(w.get('kCGWindowOwnerName'), w['kCGWindowBounds'],
    //       w.get('kCGWindowName')) for w in Quartz.CGWindowListCopyWindowInfo(
    //       Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID)]"
    //     360x180 = medium · 360x360 = large
    // 加 family 没有这个问题,只有减有。
    .supportedFamilies([.systemLarge])
  }
}

@main
struct SelenaWidgetBundle: WidgetBundle {
  var body: some Widget {
    SelenaWidget()
  }
}
