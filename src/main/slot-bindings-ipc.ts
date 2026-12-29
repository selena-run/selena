// 槽位层(bySlot)IPC —— 设置页「各处用哪个模型」那 8 格的账号覆盖读写(§2.3/§5.1)。
// `main` 不在这里(它没有 bySlot 这一层,见 slot-bindings.ts 文件头)。

import { ipcMain } from 'electron'
import { MODEL_SLOTS } from '../shared/model-config'
import type { SlotLayer } from '../shared/engine-binding'
import { ENGINES, isHarnessRuntime } from '../shared/engines'
import { ensureLocalHarness } from './harness-store'
import { forgetHarnessRuntime } from './harness/registry'
import { listSlotBindings, setSlotLayer, slotLayer, type BackgroundSlot } from './slot-bindings'
import { CH } from '../shared/api/channels'

const BACKGROUND_SLOT_SET = new Set<string>(MODEL_SLOTS.filter((s) => s !== 'main'))

function isBackgroundSlot(v: unknown): v is BackgroundSlot {
  return typeof v === 'string' && BACKGROUND_SLOT_SET.has(v)
}

export function registerSlotBindingsHandlers(): void {
  ipcMain.handle(CH.slotBindings.list, () => listSlotBindings())

  // 只改传进来的那几个字段,其余原样保留 —— 同 HarnessLayer/AccountPatch 的"按字段合并"
  // 惯例(整份替换会让"只想改账号"连带把已经设过的压缩窗口/名单钉死在这一刻的旧值上)。
  ipcMain.handle(CH.slotBindings.patch, (_event, slot: unknown, patch: unknown) => {
    if (!isBackgroundSlot(slot)) return null
    const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
    const cur = (slotLayer(slot) ?? {}) as SlotLayer
    const merged: Record<string, unknown> = { ...cur }
    if ('accountId' in p) merged['accountId'] = p['accountId']
    if ('runtime' in p) {
      const runtime = p['runtime']
      if (!isHarnessRuntime(runtime) || !ENGINES[runtime].implemented) return slotLayer(slot) ?? null
      // 选了就得能跑:本机还没有这个引擎的节点就登记一台。
      const node = ensureLocalHarness(runtime)
      if (!node.ok) return slotLayer(slot) ?? null
      if (runtime !== 'claude-code') forgetHarnessRuntime(node.harness.id)
      merged['runtime'] = runtime
      // 引擎和账号是一对:换引擎没带账号 = 用它自己的登录,旧引擎的账号不能留着。
      if (!('accountId' in p)) delete merged['accountId']
    }
    if ('compactWindow' in p) merged['compactWindow'] = p['compactWindow']
    if ('permissions' in p) merged['permissions'] = p['permissions']
    return setSlotLayer(slot, merged) ?? null
  })

  // `null` = 恢复跟随(清掉整层)。
  ipcMain.handle(CH.slotBindings.clear, (_event, slot: unknown) => {
    if (!isBackgroundSlot(slot)) return
    setSlotLayer(slot, null)
  })
}
