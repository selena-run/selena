// slot-bindings-ipc 的口子:list / patch(按字段合并,不整层替换)/ clear。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { LayerSettings } from '../shared/settings-bindings'

const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn) }
}))

let table: Partial<Record<string, LayerSettings>> = {}
const setCalls: Array<{ slot: string; layer: unknown }> = []
vi.mock('./slot-bindings', () => ({
  listSlotBindings: () => table,
  slotLayer: (slot: string) => table[slot],
  setSlotLayer: (slot: string, layer: unknown) => {
    setCalls.push({ slot, layer })
    if (layer === null) delete table[slot]
    else table[slot] = layer as LayerSettings
    return table[slot]
  }
}))

async function loadModule() {
  vi.resetModules()
  handlers.clear()
  const mod = await import('./slot-bindings-ipc')
  mod.registerSlotBindingsHandlers()
}
function call(channel: string, ...args: unknown[]): unknown {
  const h = handlers.get(channel)
  if (!h) throw new Error(`no handler for ${channel}`)
  return h({}, ...args)
}

beforeEach(async () => {
  table = {}
  setCalls.length = 0
  await loadModule()
})

describe('slot-bindings:list / patch / clear', () => {
  it('list 回当下那张表', () => {
    table = { scan: { accountId: 'x' } }
    expect(call('slot-bindings:list')).toEqual({ scan: { accountId: 'x' } })
  })

  it('未知/main 槽位一律拒(main 没有 bySlot 这一层)', () => {
    expect(call('slot-bindings:patch', 'main', { accountId: 'x' })).toBeNull()
    expect(call('slot-bindings:patch', 'ghost', { accountId: 'x' })).toBeNull()
    expect(setCalls).toHaveLength(0)
  })

  it('★ patch 只改传的那几个字段,原有的不动(不是整层替换)', () => {
    table = { scan: { accountId: 'gw-1', compactWindow: 200_000 } }
    call('slot-bindings:patch', 'scan', { accountId: 'gw-2' })
    expect(setCalls[0]).toEqual({ slot: 'scan', layer: { accountId: 'gw-2', compactWindow: 200_000 } })
  })

  it('槽位原本没有覆盖时,patch 从空对象开始合并', () => {
    call('slot-bindings:patch', 'butler', { compactWindow: 300_000 })
    expect(setCalls[0]).toEqual({ slot: 'butler', layer: { compactWindow: 300_000 } })
  })

  it('clear 传 null 给 store(恢复跟随 = 整层删掉)', () => {
    table = { scan: { accountId: 'x' } }
    call('slot-bindings:clear', 'scan')
    expect(setCalls[0]).toEqual({ slot: 'scan', layer: null })
    expect(table['scan']).toBeUndefined()
  })

  it('clear 未知/main 槽位一律无操作', () => {
    call('slot-bindings:clear', 'main')
    call('slot-bindings:clear', 'ghost')
    expect(setCalls).toHaveLength(0)
  })
})
