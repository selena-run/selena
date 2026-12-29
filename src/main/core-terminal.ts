// 核心自己要弹的那块终端浮层(引擎 CLI 的登录)。通道就是插件 `terminal.open` 那条
// (plugins/terminal.ts:命令只留在主进程、cwd = 家目录),由 plugins/index.ts 启动时注入 ——
// 这样要用它的地方(harness-ipc)不用 import 整个插件系统。
import type { PluginTerminalResult } from './plugins/terminal'

export interface CoreTerminalRequest {
  title: string
  /** 整条 shell 命令,调用方负责引号。 */
  command: string
}

type Opener = (req: CoreTerminalRequest) => Promise<PluginTerminalResult>
let opener: Opener | null = null

export function setCoreTerminalOpener(fn: Opener): void {
  opener = fn
}

/** 弹终端跑一条命令;跑完 / 被关掉 / 起不来都会 resolve,没窗口或已经开着一路则 reject。 */
export function openCoreTerminal(req: CoreTerminalRequest): Promise<PluginTerminalResult> {
  return opener ? opener(req) : Promise.reject(new Error('终端还没准备好,稍等一下再点。'))
}
