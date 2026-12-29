import { describe, expect, it } from 'vitest'
import { compactLines } from './compact-codex-fixture.mjs'

const d = (method, itemId, delta, extra = {}) => JSON.stringify({ dir: 'in', m: { method, params: { threadId: 't', turnId: 'u', itemId, delta, ...extra } } })

describe('compact-codex-fixture', () => {
  it('同一条目连着的 delta 拼成一条,其余行原样', () => {
    const other = JSON.stringify({ dir: 'in', m: { method: 'item/completed', params: { item: { id: 'a' } } } })
    const out = compactLines([d('item/agentMessage/delta', 'a', 'he'), d('item/agentMessage/delta', 'a', 'llo'), other, d('item/agentMessage/delta', 'a', '!')])
    expect(out.map((l) => JSON.parse(l).m.params.delta ?? null)).toEqual(['hello', null, '!'])
    expect(out[1]).toBe(other)
  })
  it('不同条目 / 不同 summaryIndex / 不同方法不合并;服务端请求(有 id)不碰', () => {
    const req = JSON.stringify({ dir: 'in', m: { id: 0, method: 'x/delta', params: { delta: 'q' } } })
    const out = compactLines([
      d('item/reasoning/summaryTextDelta', 'r', 'a', { summaryIndex: 0 }),
      d('item/reasoning/summaryTextDelta', 'r', 'b', { summaryIndex: 1 }),
      d('item/reasoning/textDelta', 'r', 'c'),
      d('item/reasoning/textDelta', 's', 'd'),
      req,
      req
    ])
    expect(out).toHaveLength(6)
  })
})
