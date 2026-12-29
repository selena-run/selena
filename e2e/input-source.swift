// 读/切 macOS 当前键盘输入源 —— 发真键那几支(realkeys.mjs)的前提保证工具。
//
// 为什么需要它:那支探针量的是「⌥U 产生的 `¨` 有没有漏进输入框」,而 `¨` 是
// **macOS 的拉丁布局**才有的东西。系统输入法是中文(Rime / 拼音 / 五笔)时,⌥U 根本
// 不产生死键 —— 探针会全绿,而那是假绿:量到的是"这台机器此刻不产生死键"。
// 2026-08-17 就踩过一次:九条里五绿四红,绿的假、红的也假(红的是中文输入法的编码区
// 在吞无修饰字母,连 before-input-event 都收不到)。
//
// 只用公开的 Carbon TIS API,不写偏好文件。exit code 非 0 即失败,调用方必须看。
//
//   swiftc -O -o <out> e2e/input-source.swift
//   <out> current              打印当前输入源 id
//   <out> select <id>          切过去(未启用则先 enable),打印 ok
//   <out> enabled <id>         它启用着没有,打印 yes / no(还原时只关掉自己打开的那个)
//   <out> disable <id>         停用(还原用)
//   <out> alt <keyCode>        ⌥+该键在**当前布局**下翻译成什么,打印 `dead` 或字形
//                              (UCKeyTranslate 纯查询,不发键、无副作用)
//
// ⚠️ `disable` 之后 TIS 在**本次登录会话内**仍把它报成 enabled(HIToolbox 进程内缓存),
//    但持久化的 AppleEnabledInputSources 偏好确实已经不含它了,注销即消失。
//    所以还原的验收标准是「current 回到原来那个」,不是「list 里它消失了」。

import Carbon
import Foundation

func strProp(_ src: TISInputSource, _ key: CFString) -> String {
  guard let p = TISGetInputSourceProperty(src, key) else { return "" }
  return Unmanaged<CFString>.fromOpaque(p).takeUnretainedValue() as String
}

func boolProp(_ src: TISInputSource, _ key: CFString) -> Bool {
  guard let p = TISGetInputSourceProperty(src, key) else { return false }
  return CFBooleanGetValue(Unmanaged<CFBoolean>.fromOpaque(p).takeUnretainedValue())
}

func find(_ id: String) -> TISInputSource? {
  guard
    let list = TISCreateInputSourceList(nil, true)?.takeRetainedValue() as? [TISInputSource]
  else { return nil }
  return list.first { strProp($0, kTISPropertyInputSourceID) == id }
}

func die(_ msg: String, _ code: Int32) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(code)
}

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : "current"

switch cmd {
case "current":
  guard let cur = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else {
    die("no current keyboard input source", 2)
  }
  print(strProp(cur, kTISPropertyInputSourceID))

case "select":
  guard args.count > 2 else { die("usage: select <id>", 1) }
  guard let src = find(args[2]) else { die("no such input source: \(args[2])", 2) }
  if !boolProp(src, kTISPropertyInputSourceIsEnabled) {
    let e = TISEnableInputSource(src)
    if e != noErr { die("enable failed: \(e)", 3) }
  }
  let r = TISSelectInputSource(src)
  if r != noErr { die("select failed: \(r)", 4) }
  print("ok")

case "enabled":
  guard args.count > 2 else { die("usage: enabled <id>", 1) }
  guard let src = find(args[2]) else { die("no such input source: \(args[2])", 2) }
  print(boolProp(src, kTISPropertyInputSourceIsEnabled) ? "yes" : "no")

case "disable":
  guard args.count > 2 else { die("usage: disable <id>", 1) }
  guard let src = find(args[2]) else { die("no such input source: \(args[2])", 2) }
  let r = TISDisableInputSource(src)
  if r != noErr { die("disable failed: \(r)", 5) }
  print("ok")

case "alt":
  // 探针的对照组:不发任何键,直接问系统「当前布局下 ⌥<key> 是什么」。
  // 死键(⌥U/⌥N/⌥E/⌥I)返回空串且 deadKeyState 非 0 → 打印 `dead`;
  // 合字(⌥C → ç)返回字形本身;中文输入法当道时布局是 ABC 的底座,拿到的仍是死键 ——
  // 所以这条只证明**布局**对,不证明输入法没在上面盖一层,两者要合起来看。
  guard args.count > 2, let keyCode = UInt16(args[2]) else { die("usage: alt <keyCode>", 1) }
  guard let cur = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
    let layoutPtr = TISGetInputSourceProperty(cur, kTISPropertyUnicodeKeyLayoutData)
  else { die("no unicode key layout for current source", 6) }
  let layoutData = Unmanaged<CFData>.fromOpaque(layoutPtr).takeUnretainedValue() as Data
  var deadState: UInt32 = 0
  var length = 0
  var chars = [UniChar](repeating: 0, count: 8)
  let status = layoutData.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> OSStatus in
    let layout = raw.baseAddress!.assumingMemoryBound(to: UCKeyboardLayout.self)
    return UCKeyTranslate(
      layout, keyCode, UInt16(kUCKeyActionDown), 0x08 /* optionKey >> 8 */,
      UInt32(LMGetKbdType()), 0, &deadState, chars.count, &length, &chars)
  }
  if status != noErr { die("UCKeyTranslate failed: \(status)", 7) }
  if length == 0 && deadState != 0 {
    print("dead")
  } else {
    print(String(utf16CodeUnits: chars, count: length))
  }

default:
  die("usage: current | select <id> | enabled <id> | disable <id> | alt <keyCode>", 1)
}
