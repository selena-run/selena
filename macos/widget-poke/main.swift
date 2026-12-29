// 「去,让通知中心把小组件重画一下」—— 整支 CLI 就干这一件事。
//
// 为什么非得是一个独立的原生二进制:`WidgetCenter.shared.reloadAllTimelines()` 是把小组件
// 从外面推一下的**唯一** API,而它只在 WidgetKit(Swift)里有。Electron 主进程够不到它,
// 所以只能 spawn 一支。调用点在 src/main/widget-bridge.ts(清单一变就推,250ms 合并窗口)。
//
// 不推的话会怎样:小组件仍然能用,但你在 app 里点了「开始计时」之后,那块屏得等系统自己
// 下一次 timeline 到点才更新 —— 那是十几分钟级别的事(见 SelenaWidget.swift 的刷新节奏)。
//
// ⚠️⚠️ 这支二进制必须**自带 Info.plist**(嵌在 __TEXT,__info_plist 段里)才推得动小组件。
// `reloadAllTimelines()` 认的是 `Bundle.main.bundleIdentifier` —— 裸 Mach-O 可执行文件
// 没有 bundle,那个值是 nil,于是 WidgetKit 不知道该重载谁,消息投出去就没了。
// **不报错、不生效**,是这一整套里第二个"静默失败"的坑(第一个是入口点,见 build-widget.sh)。
// 段是 scripts/build-widget.sh 用 `-sectcreate` 塞的,那里有 otool 守卫盯着。
//
// 我原先在这儿写的是「跟着外层 app 一起被签就行」—— 那是错的:签名管身份校验,
// 不提供 bundle 归属。2026-09-16 真机上主进程每次改待办都 spawn 它、小组件纹丝不动,
// 才把这条挖出来。
//
// 落点仍然是 Selena.app/Contents/Resources/widget-poke,跟着外层 app 一起签(见 package.sh)。

import WidgetKit
import Foundation

// 不带参数 = 全部重画。给了 kind 就只重画那一种(目前只有 "SelenaTasks",留着是为了以后
// 加第二个小组件时不用改调用方)。
let kind = CommandLine.arguments.dropFirst().first

if let kind {
  WidgetCenter.shared.reloadTimelines(ofKind: kind)
} else {
  WidgetCenter.shared.reloadAllTimelines()
}

// reload* 是异步投递的。进程立刻退出会让那条 XPC 消息还没发出去就断 —— 睡一下再走。
// 100ms 是实测能稳定送达的下限的三倍余量;这支东西一天被 spawn 几十次,这点开销无所谓。
Thread.sleep(forTimeInterval: 0.1)
