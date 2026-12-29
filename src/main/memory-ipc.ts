// 长期记忆的 IPC —— main 拥有 sidecar,渲染层只发意图。全部入参 UNTRUSTED(store 侧 coerce)。
//
// 刻意**没有** `list-feedback`:裁决信号是喂给判断提示的内部数据,界面上没有它的位置,
// 暴露出去只会多一条要维护的契约。要看就看 userData/memory.json。

import { ipcMain } from 'electron'
import { indexRecent, indexState, pruneIndex, setRetention } from './episodic'
import { compactIndex } from './episodic-compact'
import { addMemory, editMemory, listMemories, removeMemory, setMemoryPinned, setMemoryStatus } from './memory'
import { CH } from '../shared/api/channels'

export function registerMemoryHandlers(): void {
  ipcMain.handle(CH.memory.list, () => listMemories())

  // 用户在设置里手打的 → source:'user',直接生效(pending 是给"她自己推断的"用的)。
  ipcMain.handle(CH.memory.add, (_e, text: unknown, scope: unknown) => {
    const res = addMemory({ text: typeof text === 'string' ? text : '', scope: scope as never, source: 'user' }, false)
    return res.item ?? null
  })

  ipcMain.handle(CH.memory.edit, (_e, id: unknown, text: unknown) => editMemory(id, text))
  ipcMain.handle(CH.memory.approve, (_e, id: unknown) => setMemoryStatus(id, 'active'))
  ipcMain.handle(CH.memory.archive, (_e, id: unknown) => setMemoryStatus(id, 'archived'))
  ipcMain.handle(CH.memory.remove, (_e, id: unknown) => removeMemory(id))
  ipcMain.handle(CH.memory.pin, (_e, id: unknown, pinned: unknown) => setMemoryPinned(id, pinned))

  // ── 历史索引(episodic 层)────────────────────────────────────────────────────
  // 状态要能看见:一个只有开关的后台索引,坏了和空着长得一样(同 lark-error vs 0 条那条纪律)。
  ipcMain.handle(CH.memory.indexState, () => indexState())
  ipcMain.handle(CH.memory.indexNow, async () => {
    await indexRecent()
    // 手动那一下也顺带清一次 —— 否则刚改完策略的人得等最多 30 分钟才看得到效果,
    // 会以为策略没生效。两边都有墙钟预算,加起来仍然是秒级。
    await pruneIndex()
    return indexState()
  })
  // 入参 UNTRUSTED:`setRetention` 自己 coerce(坏值在这里会变成"删多了",不能只靠类型)。
  ipcMain.handle(CH.memory.indexRetention, (_e, next: unknown) => {
    setRetention(next)
    return indexState()
  })
  // 十几秒级的重活,真正的 VACUUM 在子进程里(见 episodic-compact.ts 文件头)。
  ipcMain.handle(CH.memory.indexCompact, () => compactIndex())
}
