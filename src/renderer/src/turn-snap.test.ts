import { describe, expect, it } from 'vitest'
import type { ChatItem, UserChatItem } from './chat-types'
import { attachTurnSnap, turnDiffRange } from './turn-snap'

const u = (id: number, extra: Partial<UserChatItem> = {}): UserChatItem => ({ id, kind: 'user', text: `q${id}`, ...extra })
const a = (id: number): ChatItem => ({ id, kind: 'assistant', text: `a${id}` }) as ChatItem
const users = (items: ChatItem[] | null): UserChatItem[] => (items ?? []).filter((it): it is UserChatItem => it.kind === 'user')

describe('attachTurnSnap', () => {
  it('start 按 echoId 认气泡,哪怕后面已经有了更新的一条', () => {
    // 连发两句、第一句的快照才到:按"最后一条"挂就挂反了。
    const items: ChatItem[] = [u(1, { echoId: 'e1' }), a(2), u(3, { echoId: 'e3' })]
    const out = users(attachTurnSnap(items, { kind: 'turn-snapshot', runId: 't', edge: 'start', sha: 'S1', echoId: 'e1' }))
    expect(out[0].snap).toEqual({ sha: 'S1' })
    expect(out[1].snap).toBeUndefined()
  })

  it('start 认不出 echoId(别的屏发来的)⇒ 落在最后一条用户气泡上', () => {
    const items: ChatItem[] = [u(1), a(2), u(3)]
    const out = users(attachTurnSnap(items, { kind: 'turn-snapshot', runId: 't', edge: 'start', sha: 'S', echoId: 'phone-9' }))
    expect(out[1].snap).toEqual({ sha: 'S' })
    expect(out[0].snap).toBeUndefined()
  })

  it('★ 老会话:前面全是没快照的气泡、最后一条已经有了 ⇒ 这张不要,绝不往回挂到旧气泡上', () => {
    const items: ChatItem[] = [u(1), a(2), u(3), a(4), u(5, { snap: { sha: 'S5' } })]
    expect(attachTurnSnap(items, { kind: 'turn-snapshot', runId: 't', edge: 'start', sha: 'X' })).toBeNull()
  })

  it('end 落在最后一条,后来的盖掉先来的(一轮中途也会有 busy:false)', () => {
    let items: ChatItem[] = [u(1, { snap: { sha: 'S1' } }), a(2)]
    items = attachTurnSnap(items, { kind: 'turn-snapshot', runId: 't', edge: 'end', sha: 'MID' }) ?? items
    items = attachTurnSnap(items, { kind: 'turn-snapshot', runId: 't', edge: 'end', sha: 'END', skipped: 2 }) ?? items
    expect(users(items)[0].snapEnd).toEqual({ sha: 'END', skipped: 2 })
    expect(users(items)[0].snap).toEqual({ sha: 'S1' })
  })

  it('error 照挂(界面要说"没拍成"),一条用户气泡都没有 ⇒ null', () => {
    const out = users(attachTurnSnap([u(1)], { kind: 'turn-snapshot', runId: 't', edge: 'start', error: '超时' }))
    expect(out[0].snap).toEqual({ error: '超时' })
    expect(attachTurnSnap([a(1)], { kind: 'turn-snapshot', runId: 't', edge: 'end', sha: 'S' })).toBeNull()
  })

  it('不改原数组', () => {
    const items: ChatItem[] = [u(1)]
    attachTurnSnap(items, { kind: 'turn-snapshot', runId: 't', edge: 'start', sha: 'S' })
    expect((items[0] as UserChatItem).snap).toBeUndefined()
  })
})

describe('turnDiffRange', () => {
  it('没有 start ⇒ null(入口不出现)', () => {
    expect(turnDiffRange(u(1), undefined, false)).toBeNull()
  })

  it('终点优先用自己的 end,没有就借下一句的 start', () => {
    expect(turnDiffRange(u(1, { snap: { sha: 'A' }, snapEnd: { sha: 'B', skipped: 3 } }), u(2, { snap: { sha: 'C' } }), false)).toEqual({
      ok: true,
      from: 'A',
      to: 'B',
      skipped: 3
    })
    expect(turnDiffRange(u(1, { snap: { sha: 'A' } }), u(2, { snap: { sha: 'C' } }), false)).toEqual({
      ok: true,
      from: 'A',
      to: 'C',
      skipped: 0
    })
  })

  it('最后一段还在跑 ⇒ pending,哪怕中途已经有了一张 end', () => {
    const r = turnDiffRange(u(1, { snap: { sha: 'A' }, snapEnd: { sha: 'MID' } }), undefined, true)
    expect(r).toMatchObject({ ok: false, pending: true })
  })

  it('不是最后一段时 running 不算数(running 说的是标签,不是这一段)', () => {
    expect(turnDiffRange(u(1, { snap: { sha: 'A' } }), u(2, { snap: { sha: 'C' } }), true)).toMatchObject({ ok: true })
  })

  it('两头任一没拍成 / 没拍到:说出是哪一头', () => {
    expect(turnDiffRange(u(1, { snap: { error: 'boom' } }), undefined, false)).toMatchObject({ ok: false, why: expect.stringContaining('开始时') })
    expect(turnDiffRange(u(1, { snap: { sha: 'A' } }), undefined, false)).toMatchObject({ ok: false, why: expect.stringContaining('结束时') })
    expect(turnDiffRange(u(1, { snap: { sha: 'A' }, snapEnd: { error: 'x' } }), undefined, false)).toMatchObject({
      ok: false,
      why: expect.stringContaining('结束时没拍成')
    })
  })
})
