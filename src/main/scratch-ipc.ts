// 草稿纸的 IPC。逻辑全在 ./scratch.ts,这里只做通道 + 收窄不可信入参。

import { ipcMain } from 'electron'
import { getScratch, saveScratchAsJunk, setScratch } from './scratch'
import { CH } from '../shared/api/channels'

export function registerScratchHandlers(): void {
  ipcMain.handle(CH.scratch.get, () => getScratch())

  // 单向(on 不是 handle):它跟着打字走,一记按键一趟往返是纯浪费。
  // 非字符串一律当空串 —— 渲染层送来的东西不可信,而这条通道没有回执可以报错。
  ipcMain.on(CH.scratch.set, (_event, raw: unknown) => {
    setScratch(typeof raw === 'string' ? raw : '')
  })

  // 时间戳在**主进程**取。渲染层传过来也行,但那样"文件叫什么名字"就取决于一个
  // 可以被伪造的入参,而这条会真的往用户家目录里写文件。
  ipcMain.handle(CH.scratch.saveAsJunk, () => saveScratchAsJunk(Date.now()))
}
