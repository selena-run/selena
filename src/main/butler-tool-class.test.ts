// Selena 自有工具的读写分类(butler-tools/meta/<域>.ts)→ 秘书「只看不动」档的放行范围。
//
// 两条各钉一件事:
//   ① 接线:readonly 档下,meta 标 read 的全放、标 write 的全拒(没登记的也拒)。butler-permissions
//      哪天不再读 meta,这条就红。
//   ② 分类本身:读工具名单**刻意在这里再写一遍**。改一个工具的 class = 改「只看不动」档能做什么,
//      这种改动该被看见 —— 2026-12-20 把分类从中央表挪进各域时做过变异:把 list_tasks 改成 write,
//      当时整个 src/main 的 8156 条测试**一条都没红**。改这里之前先读那一行上写的理由。
import { describe, expect, it, vi } from 'vitest'

vi.mock('./mcp', () => ({ getMcpServerMeta: () => undefined, opsModeEnabled: () => false }))

import { DEFAULT_BUTLER_PERMISSIONS } from '../shared/butler'
import { decideButlerTool } from './butler-permissions'
import { selenaToolMeta, selenaToolNames } from './butler-tools/meta'

const READONLY = { ...DEFAULT_BUTLER_PERMISSIONS, level: 'readonly' as const }

describe('selena 工具的读写分类', () => {
  it('readonly 档:标 read 的放行,标 write 的拒;没登记的按写拒', () => {
    for (const n of selenaToolNames()) {
      const want = selenaToolMeta(n)!.class === 'read'
      expect([n, decideButlerTool(`mcp__selena__${n}`, {}, READONLY).allow]).toEqual([n, want])
    }
    expect(decideButlerTool('mcp__selena__not_registered_anywhere', {}, READONLY).allow).toBe(false)
  })

  it('读工具名单(改了就是改「只看不动」档的范围)', () => {
    expect(selenaToolNames().filter((n) => selenaToolMeta(n)!.class === 'read').sort()).toEqual(
      [
        'current_task',
        'list_inbox',
        'list_recent_sessions',
        'list_tasks',
        'list_watches',
        'recall',
        'reconnect_tools',
        'search_history'
      ].sort()
    )
  })
})
