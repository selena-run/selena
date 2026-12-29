// 模型与服务的 IPC handlers。渲染层给的一切都是 UNTRUSTED(coerce 在 model-config.ts);
// **令牌只进不出**:`model:set-token` 存,`model:status` 只回 `hasToken` 布尔值。

import { ipcMain } from 'electron'
import { readSpend } from './background-spend'
import { setDefaultEngine } from './default-engine'
import { engineModels } from './engine-models'
import { modelStatus, setGatewayToken, setModelConfig, testGateway } from './model-config'
import { CH } from '../shared/api/channels'

export function registerModelHandlers(): void {
  ipcMain.handle(CH.model.status, () => modelStatus())
  ipcMain.handle(CH.model.setConfig, (_e, patch: unknown) => setModelConfig(patch))
  ipcMain.handle(CH.model.setDefaultEngine, (_e, pick: unknown, accountOnly: unknown) => setDefaultEngine(pick, accountOnly === true))
  ipcMain.handle(CH.model.engineModels, (_e, pick: unknown) => engineModels(pick))
  ipcMain.handle(CH.model.setToken, (_e, token: unknown) => setGatewayToken(token))
  // 探活:地址填错时 SDK 只会静默重试(界面无限转圈),所以保存那一刻就要能验一下。
  ipcMain.handle(CH.model.testGateway, (_e, url: unknown) => testGateway(url))
  // 只读,没有对应的写入口 —— 记账是 `ask-once.ts` 自己的事,渲染层不该改得动一笔账。
  ipcMain.handle(CH.model.spend, () => readSpend())
}
