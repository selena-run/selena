// 运行日志的 IPC —— 设置→日志那一页的唯一数据来源。
//
// 刻意**只读 + 一个清空**,没有"打开/关闭某类日志"的开关:日志的产生在代码里,能不能看是
// 这一页的事,两者混在一起的话「我关掉了所以没记」和「压根没人写这行日志」就分不开了 ——
// 而那正是这一页要回答的问题。
//
// 为什么是拉取(invoke)而不是推送:日志页平时是关着的,推送等于给一个没人看的界面持续
// 发 IPC;而且日志**不能进 fanout** —— 那条扇出会把每条广播压进事件环并同步给手机,
// 日志量级会把环冲干净(环是断线重连补历史用的,冲掉就等于手机丢历史)。

import { ipcMain, shell } from 'electron'
import { clearLogs, listLogs, logsFilePath } from './log-bus'
import { CH } from '../shared/api/channels'

export function registerLogsHandlers(): void {
  // 参数一律当 UNTRUSTED:渲染层是沙箱里的,但类型在这里已经不存在了。
  ipcMain.handle(CH.logs.list, (_e, opts: unknown) => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    const since = num(o['since'])
    const limit = num(o['limit'])
    // 认不出的 scope 一律当 undefined(= 全量),不猜。
    const scope = o['scope'] === 'boot' || o['scope'] === 'all' ? (o['scope'] as 'boot' | 'all') : undefined
    return listLogs({
      ...(since !== undefined ? { since } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(scope !== undefined ? { scope } : {})
    })
  })

  ipcMain.handle(CH.logs.clear, () => clearLogs())

  /** 日志文件的绝对路径 —— 界面把它原样显示出来(他要的就是路径本身,不是"某个位置")。 */
  ipcMain.handle(CH.logs.path, () => logsFilePath())

  /** 在访达/资源管理器里选中这个文件。文件还不存在时 showItemInFolder 会什么都不做,所以回一个布尔。 */
  ipcMain.handle(CH.logs.reveal, () => {
    const p = logsFilePath()
    shell.showItemInFolder(p)
    return p
  })
}
