// 外部集成的 IPC。主进程启动时调 startIntegrations() 一次(registerIpcHandlers 之后)。
//
// 外部集成都以插件形态来,由 plugins/bridge.ts 往 registry 登记代理、接提示条和关注条目;这里只管 IPC 和「要重拉」。
// 渲染层只认 CH.integrations.* 和 shared/integrations.ts 的视图模型,不认具体哪一家。

import { ipcMain } from 'electron'
import { CH } from '../../shared/api/channels'
import type { IntegActionRequest, IntegBulkAction, IntegLayer } from '../../shared/integrations'
import { broadcast } from '../fanout'
import {
  allBadges,
  getIntegration,
  integrationInfos,
  integrations,
  runIntegrationAction,
  sectionsFor
} from './registry'

let changedTimer: ReturnType<typeof setTimeout> | null = null
/** 这一拍里变了的集成;null = 说不清是谁(全部重拉)。 */
let changedIds: Set<string> | null = new Set()
/**
 * 「要重拉」合并一下:一次回读可能连着改十几条关联。插件形态的集成(plugins/bridge.ts)也走这里。
 * 带上 id,渲染层的设置卡只重拉自己那一家 —— 别家的变化不该把你正在填的表单换掉。
 */
export function changedSoon(integrationId?: string): void {
  if (integrationId === undefined) changedIds = null
  else changedIds?.add(integrationId)
  if (changedTimer) return
  changedTimer = setTimeout(() => {
    changedTimer = null
    const ids = changedIds ? [...changedIds] : null
    changedIds = new Set()
    broadcast(CH.integrations.changed, ids)
  }, 150)
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

function registerIpc(): void {
  ipcMain.handle(CH.integrations.list, () => integrationInfos())
  ipcMain.handle(CH.integrations.badges, () => allBadges())
  ipcMain.handle(CH.integrations.section, (_e, taskId: unknown) => (typeof taskId === 'string' && taskId ? sectionsFor(taskId) : []))
  ipcMain.handle(CH.integrations.settings, async (_e, id: unknown) => {
    const i = typeof id === 'string' ? getIntegration(id) : undefined
    if (!i) return null
    try {
      return await i.settings()
    } catch (e) {
      return { integrationId: i.id, id: 'settings', title: i.name, glyph: i.glyph, blocks: [{ kind: 'note', text: (e as Error).message, tone: 'bad' }], buttons: [] }
    }
  })
  ipcMain.handle(CH.integrations.layer, async (_e, start: unknown, end: unknown): Promise<IntegLayer[]> => {
    if (typeof start !== 'string' || typeof end !== 'string' || !DAY_RE.test(start) || !DAY_RE.test(end)) return []
    const out: IntegLayer[] = []
    for (const i of integrations()) {
      if (!i.layerOn()) continue
      try {
        out.push(await i.layer(start, end))
      } catch (e) {
        out.push({ integrationId: i.id, name: i.name, glyph: i.glyph, bars: [], error: (e as Error).message })
      }
    }
    return out
  })
  ipcMain.handle(CH.integrations.bulkActions, (): IntegBulkAction[] => integrations().flatMap((i) => (i.connected() ? i.bulkActions() : [])))
  ipcMain.handle(CH.integrations.runAction, (_e, req: unknown) => {
    const r = req as Partial<IntegActionRequest> | null
    if (!r || typeof r.integrationId !== 'string' || typeof r.actionId !== 'string') return { kind: 'error', message: '请求不完整' }
    return runIntegrationAction({
      integrationId: r.integrationId,
      actionId: r.actionId,
      ...(typeof r.taskId === 'string' ? { taskId: r.taskId } : {}),
      ...(typeof r.dialogId === 'string' ? { dialogId: r.dialogId } : {}),
      ...(r.values && typeof r.values === 'object' ? { values: r.values } : {}),
      ...(r.input && typeof r.input === 'object' ? { input: r.input } : {})
    })
  })
}

let started = false

export function startIntegrations(): void {
  if (started) return
  started = true
  registerIpc()
}
