// 外部集成按工具判权限(设计文档 §8.4):
//   read  → 放行档,可以「始终允许」;
//   local → 同上(只改 Selena 这边);
//   write → 每次弹卡:irreversible + mustAsk,没有 allowKey / persistRule;PreToolUse 强制 ask,
//           用户手打的放行名单、auto / bypass 都放不过去;秘书一侧拒 —— 除非作者点名开放给秘书
//           (butlerWrite),那样「全权」「只用自己的工具」两档放行,「只看不动」照拒。
import { describe, expect, it, vi } from 'vitest'

vi.mock('../mcp', () => ({
  getMcpServerMeta: (key: string) => (key === 'fake_integ' ? { name: '假集成', trustTier: 'office' } : undefined),
  opsModeEnabled: () => false
}))

import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk'
import { emptyPermRules } from '../../shared/perm-rules'
import { describeToolCall, permissionOptions, type McpGate } from '../permission-core'
import { decideButlerTool } from '../butler-permissions'
import { DEFAULT_BUTLER_PERMISSIONS } from '../../shared/butler'
import { integrationToolClass, isIntegrationWriteTool, registerIntegration, type Integration } from './registry'

const CLASSES: Record<string, 'read' | 'write' | 'local'> = { list_it: 'read', change_it: 'write', link_it: 'local', book_it: 'write' }
registerIntegration({
  id: 'fake',
  name: '假集成',
  glyph: '假',
  mcpKey: 'fake_integ',
  connected: () => true,
  layerOn: () => false,
  mcpServer: () => ({}) as never,
  toolClass: (t) => CLASSES[t] ?? null,
  butlerWrite: (t) => t === 'book_it' || t === 'list_it',
  describeTool: (t) => (t === 'change_it' ? { title: '改一条', summary: '把 X 改成 Y' } : null),
  badges: () => ({}),
  section: async () => null,
  settings: async () => ({}) as never,
  layer: async () => ({}) as never,
  bulkActions: () => [],
  runAction: async () => ({ kind: 'close' }),
  start: () => {}
} satisfies Integration)

const gate: McpGate = {
  serverMeta: (s) => (s === 'fake_integ' ? { name: '假集成', trustTier: 'office' } : null),
  opsModeEnabled: () => false,
  toolClass: integrationToolClass,
  describeTool: (s, t) => (s === 'fake_integ' ? (t === 'change_it' ? { title: '改一条', summary: '把 X 改成 Y' } : null) : null)
}

const W = 'mcp__fake_integ__change_it'
const R = 'mcp__fake_integ__list_it'
const L = 'mcp__fake_integ__link_it'
const U = 'mcp__fake_integ__brand_new_tool'

describe('权限卡(describeToolCall)', () => {
  it('写:irreversible + mustAsk,没有 allowKey / persistRule', () => {
    const d = describeToolCall(W, { a: 1 }, gate)
    expect(d.danger).toBe('irreversible')
    expect(d.mustAsk).toBe(true)
    expect(d.allowKey).toBeUndefined()
    expect(d.persistRule).toBeUndefined()
    expect(d.title).toBe('改一条')
    expect(d.summary).toContain('每次都会问你')
  })
  it('读 / 本地:normal,带 allowKey', () => {
    for (const t of [R, L]) {
      const d = describeToolCall(t, {}, gate)
      expect(d.danger).toBe('normal')
      expect(d.allowKey).toMatch(/^integ:fake_integ:/)
      expect(d.mustAsk).toBeFalsy()
    }
  })
  it('集成没声明的新工具按写算(失败方向是多问)', () => {
    expect(integrationToolClass('fake_integ', 'brand_new_tool')).toBe('write')
    expect(describeToolCall(U, {}, gate).mustAsk).toBe(true)
    expect(isIntegrationWriteTool(U)).toBe(true)
    expect(isIntegrationWriteTool(R)).toBe(false)
    expect(isIntegrationWriteTool('mcp__other__x')).toBe(false)
  })
})

describe('PreToolUse hook', () => {
  type Out = HookJSONOutput & { hookSpecificOutput?: { permissionDecision?: string } }
  const run = async (tool: string, allow: string[] = []): Promise<Out> => {
    const opts = permissionOptions('/p', () => ({ ...emptyPermRules(), allow }), gate)
    const hook = opts.hooks?.PreToolUse?.[0]?.hooks?.[0] as (i: unknown) => Promise<unknown>
    return (await hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: {} })) as Out
  }
  it('写工具强制 ask —— 用户把整个 server 加进放行名单也一样', async () => {
    expect((await run(W)).hookSpecificOutput?.permissionDecision).toBe('ask')
    expect((await run(W, ['mcp__fake_integ__*', W])).hookSpecificOutput?.permissionDecision).toBe('ask')
  })
  it('读 / 本地不被 office 档的「外部服务都问」拦住', async () => {
    expect((await run(R)).hookSpecificOutput?.permissionDecision).toBeUndefined()
    expect((await run(L)).hookSpecificOutput?.permissionDecision).toBeUndefined()
  })
})

describe('秘书(decideButlerTool)', () => {
  const full = { ...DEFAULT_BUTLER_PERMISSIONS, level: 'full' as const, allow: [W, 'mcp__fake_integ__*'] }
  it('写:任何档都拒(含全权、含手打的放行名单)', () => {
    expect(decideButlerTool(W, {}, DEFAULT_BUTLER_PERMISSIONS).allow).toBe(false)
    expect(decideButlerTool(W, {}, full).allow).toBe(false)
    expect(decideButlerTool(U, {}, full).allow).toBe(false)
  })
  it('读 / 起草放行', () => {
    expect(decideButlerTool(R, {}, DEFAULT_BUTLER_PERMISSIONS).allow).toBe(true)
    expect(decideButlerTool(L, {}, DEFAULT_BUTLER_PERMISSIONS).allow).toBe(true)
  })
  // 「只用自己的工具」「只看不动」档里「已接入的消息与日历」就靠这一条:集成按工具读写判,不看档位的名字规则。
  it('读 / 起草在「只用自己的工具」「只看不动」两档也放行', () => {
    for (const level of ['minimal', 'readonly'] as const)
      for (const t of [R, L]) expect(decideButlerTool(t, {}, { ...DEFAULT_BUTLER_PERMISSIONS, level }).allow, `${level} ${t}`).toBe(true)
  })
  it('作者点名给秘书的写工具:全权 / 只用自己的工具放行,只看不动拒(放行名单也救不回),永不使用照样拒', () => {
    const B = 'mcp__fake_integ__book_it'
    const at = (level: 'full' | 'minimal' | 'readonly', extra: Partial<typeof DEFAULT_BUTLER_PERMISSIONS> = {}) =>
      decideButlerTool(B, {}, { ...DEFAULT_BUTLER_PERMISSIONS, level, ...extra })
    expect(at('full').allow).toBe(true)
    expect(at('minimal').allow).toBe(true)
    const ro = at('readonly', { allow: [B] })
    expect(ro.allow).toBe(false)
    expect(ro.message).toContain('只看不动')
    expect(at('full', { deny: [B] }).allow).toBe(false)
    // 同一个集成里没点名的写工具,全权下照旧拒
    expect(decideButlerTool(W, {}, { ...DEFAULT_BUTLER_PERMISSIONS, level: 'full' }).allow).toBe(false)
  })
})
