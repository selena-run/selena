// 问 CoreGraphics:某个 pid 名下有没有窗口**在屏幕上**。给 e2e/invisible-probe.mjs 当判据。
//
// 为什么不用 `screencapture` 截屏来比:取像素要「屏幕录制」权限,而跑测试的终端通常没有
// (实测直接 `could not create image from display`)—— 那条路会让证据时有时无。窗口列表的
// **元数据**不受那个权限约束(实测:142 个窗口里 36 个 onscreen=true,含别的应用),所以这条
// 判据在任何机器上都拿得到,也正好回答了要问的那句话:"我的桌面上有它吗"。
//
// 不带参数 = 全部窗口(用来证明这个工具本身有效:整机 onscreen 的总数应该 > 0)。
// 带一个 pid = 只看那个进程的窗口。
import CoreGraphics
import Foundation

let want = CommandLine.arguments.count > 1 ? Int(CommandLine.arguments[1]) : nil
guard let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] else {
  print("{\"err\":\"no window list\"}")
  exit(2)
}
var out: [String] = []
for w in list {
  guard let pid = w[kCGWindowOwnerPID as String] as? Int else { continue }
  if let want = want, pid != want { continue }
  let on = (w[kCGWindowIsOnscreen as String] as? Bool) ?? false
  let owner = ((w[kCGWindowOwnerName as String] as? String) ?? "?").replacingOccurrences(of: "\"", with: "'")
  let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
  let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
  let ww = (b["Width"] as? Double) ?? 0
  let hh = (b["Height"] as? Double) ?? 0
  out.append("{\"pid\":\(pid),\"onscreen\":\(on),\"owner\":\"\(owner)\",\"layer\":\(layer),\"w\":\(ww),\"h\":\(hh)}")
}
print("[" + out.joined(separator: ",") + "]")
