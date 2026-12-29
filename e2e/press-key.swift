// 像真键盘那样按一记 —— 发真键那几支(realkeys.mjs)用它,不用 System Events 的 `key code … using {…}`。
//
// 差在哪儿:System Events 只在那一记上标着「⇧ 按着」,从没有真的按下过 ⇧。鼠须管看到的是一次修饰键变化、
// 键码是 0,而 0 正是字母 A:它就当人打了个 a,开始组字,⌘⇧]、⇧⇥ 全被吞掉(2026-12-26 真机对照过,
// 换成这样发就都到了)。所以这里一个个按下修饰键、按键、再倒着松开。
//
//   swiftc -O -o <out> e2e/press-key.swift
//   <out> <进程号> <键码> [修饰键的键码…]     55 = ⌘  56 = ⇧  58 = ⌥  59 = ⌃
//
// 键是发给前台应用的,所以按之前自己再看一眼:前台不是那个进程就一记不发,报 `front:<它的进程号>` 退出。
// realkeys.mjs 那道闸问完之后,起这个进程、按修饰键还要几十毫秒,那当中人可能已经点到别的窗口去了。
// 修饰键按下之后、按主键之前再看一次;不对就只松开修饰键。
//
// ⚠️ 没有「辅助功能」权限时系统把这些事件悄悄丢掉、不报错,所以先问一句,没有就非零退出。

import AppKit
import Foundation

func die(_ msg: String, _ code: Int32) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(code)
}

let flags: [CGKeyCode: CGEventFlags] = [55: .maskCommand, 56: .maskShift, 58: .maskAlternate, 59: .maskControl]
let pid = pid_t(CommandLine.arguments.dropFirst().first ?? "")
let codes = CommandLine.arguments.dropFirst(2).map { CGKeyCode($0) }
guard let pid, let key = codes.first ?? nil, codes.dropFirst().allSatisfy({ $0 != nil && flags[$0!] != nil }) else {
  die("usage: <pid> <keyCode> [55|56|58|59 …]", 1)
}
let mods = codes.dropFirst().map { $0! }
guard CGPreflightPostEventAccess() else { die("not allowed to post keys (Accessibility)", 3) }

// 方向键、Home / End、F 键在真键盘上还带着这两个标记;⌃← 这类系统热键认它们。
let extra: CGEventFlags =
  (123...126).contains(key) ? [.maskNumericPad, .maskSecondaryFn] : [99, 106, 115, 118, 119].contains(key) ? .maskSecondaryFn : []
let source = CGEventSource(stateID: .hidSystemState)
var held: CGEventFlags = []

func post(_ code: CGKeyCode, down: Bool, _ more: CGEventFlags = []) {
  guard let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
  e.flags = held.union(more)
  e.post(tap: .cghidEventTap)
  usleep(15_000)
}

/// 前台是别人就回它的进程号。`frontmostApplication` 要事件循环转过才会更新,先转一下。
func stranger() -> pid_t? {
  RunLoop.current.run(until: Date())
  let front = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  return front == pid ? nil : front
}

if let other = stranger() { die("front:\(other)", 9) }
// 一记一共不到 0.2 秒。中途被杀的话修饰键就一直按着,人接下来打的字全成了快捷键 —— 按完再退。
for s in [SIGINT, SIGTERM, SIGHUP] { signal(s, SIG_IGN) }
for m in mods {
  held.insert(flags[m]!)
  post(m, down: true)
}
let late = mods.isEmpty ? nil : stranger()
if late == nil {
  post(key, down: true, extra)
  post(key, down: false, extra)
}
for m in mods.reversed() {
  held.remove(flags[m]!)
  post(m, down: false)
}
if let late { die("front:\(late)", 9) }
