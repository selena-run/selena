// 小组件这一侧的数据通道 —— 和 src/shared/widget.ts 是同一份约定的两半。
//
// ⚠️ 改这个文件之前先看 src/shared/widget.ts 的文件头:端口、那个必带的头、为什么不是
// App Group、为什么没有令牌,全在那儿。这边只负责照着打。
//
// 为什么是"每次都现拉"而不缓存:小组件的进程是系统按需拉起、随时杀掉的,进程内的缓存活不过
// 一次刷新。唯一值得记住的是**上次通的是哪个口**(UserDefaults,在自己的沙盒容器里),
// 省掉每次两次必然失败的连接。

import Foundation

// ── 线上的那几个形状(对应 shared/widget.ts 的 WidgetPayload / WidgetActionResult) ──

struct BridgeItem: Decodable, Identifiable {
  let id: String
  let title: String
  let state: String
  /// 今天的给 `HH:mm`,不在今天的给 `M/D HH:mm`;没排时间就是 nil。
  let at: String?
  /// 今天已经计到的秒数 —— **不含正在跑的那一段**(那段由 `Text(…, style: .timer)` 现走)。
  let todaySec: Int
  let waiting: Bool
  let running: Bool
}

struct BridgeRunning: Decodable {
  let taskId: String
  let title: String
  /// ISO8601,带小数秒(JS 的 toISOString)。
  let startedAt: String
}

/// ⚠️ 新加字段一律写成 Optional。`JSONDecoder` 对缺失的非可选字段是**整份失败**,
/// 于是"主进程比 appex 新一点"就会在卡上显示成「Selena 没在运行」—— 而 appex 是随
/// package.sh 单独装进 PlugIns 的,主进程每次 build 都新、它不会,这个错位是常态。
/// (2026-09-16 删 `overdue` 时踩的就是这条的反面:删字段没有退路,只能改完立刻重装 appex。)
struct BridgePayload: Decodable {
  let proto: Int
  let generatedAt: String
  let running: BridgeRunning?
  /// **只有今天排了时间的那批**(外加正在计时的那条)。不含「随时」、不含逾期 ——
  /// 口径在主进程那边定,见 src/main/widget-view.ts 文件头。
  let items: [BridgeItem]
}

struct BridgeActionResult: Decodable {
  let ok: Bool
  let reason: String?
  let payload: BridgePayload
}

enum Bridge {
  /// 和 shared/widget.ts 的 `WIDGET_BRIDGE_PORTS` 逐字对应。
  static let ports = [45217, 45218, 45219]
  static let header = "X-Selena-Widget"
  /// 和 `WIDGET_PROTO` 对应。对不上就别去猜字段,直接在界面上说"请更新 Selena"。
  static let proto = 1

  /// 1.5 秒。小组件的 timeline 回调有系统给的硬时限,三个口顺着试也得留得下。
  private static let timeout: TimeInterval = 1.5

  private static let lastPortKey = "selena.bridge.lastPort"

  private static var session: URLSession {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = timeout
    cfg.timeoutIntervalForResource = timeout
    cfg.waitsForConnectivity = false
    // 回环不该走任何代理 —— 系统代理配置里一条通配规则就能把这一下劫走。
    cfg.connectionProxyDictionary = [:]
    return URLSession(configuration: cfg)
  }

  /// 上次通的那个口排在最前,其余按原顺序补在后面。
  private static func candidatePorts() -> [Int] {
    let last = UserDefaults.standard.integer(forKey: lastPortKey)
    guard last != 0, ports.contains(last) else { return ports }
    return [last] + ports.filter { $0 != last }
  }

  private static func request(port: Int, path: String, body: Data?) -> URLRequest {
    var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    req.setValue("1", forHTTPHeaderField: header)
    if let body {
      req.httpMethod = "POST"
      req.httpBody = body
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    return req
  }

  private static func call<T: Decodable>(_ type: T.Type, path: String, body: Data?) async -> T? {
    for port in candidatePorts() {
      do {
        let (data, resp) = try await session.data(for: request(port: port, path: path, body: body))
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { continue }
        let decoded = try JSONDecoder().decode(T.self, from: data)
        UserDefaults.standard.set(port, forKey: lastPortKey)
        return decoded
      } catch {
        continue // 这个口没人听 / 超时 —— 试下一个
      }
    }
    return nil
  }

  /// 今天那一屏。拿不到(Selena 没开、或三个口都不通)回 nil。
  static func today() async -> BridgePayload? {
    await call(BridgePayload.self, path: "/today", body: nil)
  }

  /// 提交一个动作。回来的结果里自带执行后的新快照 —— 交互式小组件按下按钮到重画之间
  /// 少一个来回就少一次闪。
  static func act(_ payload: [String: String]) async -> BridgeActionResult? {
    guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
    return await call(BridgeActionResult.self, path: "/act", body: body)
  }

  /// JS 的 `toISOString()` 带毫秒,`ISO8601DateFormatter` 默认不认小数秒 —— 得显式开。
  static func parseISO(_ s: String) -> Date? {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: s) { return d }
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: s)
  }
}
