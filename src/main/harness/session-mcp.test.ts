import { describe, it, expect, vi } from 'vitest'

// butler-permissions → ./mcp 在模块作用域 require('electron');同 butler-permissions.test.ts 的桩。
vi.mock('../mcp', () => ({ getMcpServerMeta: () => undefined, opsModeEnabled: () => false }))
// 造一个外部集成 cal:create 是写、list 是读。
vi.mock('../integrations/registry', async (orig) => ({
  ...(await orig<object>()),
  integrationToolClass: (server: string, tool: string) => (server === 'cal' ? (tool === 'create' ? 'write' : 'read') : undefined),
  integrationButlerWrite: () => false
}))

import { brokerAuthorize, type SessionMcpDecision } from './session-mcp'
import { butlerBroker } from '../butler-engine'
import { decideButlerTool } from '../butler-permissions'
import { DEFAULT_BUTLER_PERMISSIONS } from '../../shared/butler'

// bridge 的 authorize:Broker 不批时把**原话**交给模型(12-23 A5)。

const live = () => new AbortController().signal

describe('brokerAuthorize', () => {
  it('批了 ⇒ ok;工具名是 mcp__<server>__<tool>', async () => {
    const seen: string[] = []
    const a = brokerAuthorize(async (tool) => (seen.push(tool), { behavior: 'allow' }))
    expect(await a({ server: 'selena', tool: 'recall', args: {}, signal: live() })).toEqual({ ok: true })
    expect(seen).toEqual(['mcp__selena__recall'])
  })

  it('不批 ⇒ 原话原样给模型(去首尾空白)', async () => {
    const a = brokerAuthorize(async () => ({ behavior: 'deny', message: '  助理不能直接改外部系统。 ' }))
    expect(await a({ server: 'cal', tool: 'create', args: {}, signal: live() })).toEqual({ ok: false, message: '助理不能直接改外部系统。' })
  })

  it('原话为空 / 缺 ⇒ 退回泛泛那句', async () => {
    for (const d of [{ behavior: 'deny' }, { behavior: 'deny', message: '  ' }] as SessionMcpDecision[]) {
      const a = brokerAuthorize(async () => d)
      expect(await a({ server: 'x', tool: 'y', args: {}, signal: live() })).toEqual({ ok: false, message: '用户没有允许调用 mcp__x__y。' })
    }
  })

  it('调用被停止 ⇒ 说已取消,不管 Broker 给了什么话', async () => {
    const ac = new AbortController()
    ac.abort()
    const a = brokerAuthorize(async () => ({ behavior: 'deny', message: '已停止。' }))
    expect(await a({ server: 'x', tool: 'y', args: {}, signal: ac.signal })).toEqual({ ok: false, message: '这次调用已取消。' })
  })

  it('秘书整条链:butlerBroker(decideButlerTool) 的拒绝原话到得了 bridge', async () => {
    const broker = butlerBroker((tool, input) => decideButlerTool(tool, input, DEFAULT_BUTLER_PERMISSIONS))
    const a = brokerAuthorize((tool, input, signal) => broker.decide({ tool, input, mode: 'edit', signal }))
    const v = await a({ server: 'cal', tool: 'create', args: {}, signal: live() })
    expect(v.ok).toBe(false)
    expect(v.ok === false && v.message).toContain('助理不能直接改外部系统')
    expect(await a({ server: 'cal', tool: 'list', args: {}, signal: live() })).toEqual({ ok: true })
  })
})
