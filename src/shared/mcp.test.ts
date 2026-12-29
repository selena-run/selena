import { describe, it, expect } from 'vitest'
import { findMcpServer, resolveProjectMcp, resolveSessionMcp, type McpTrustTier } from './mcp'

const server = (enabled: boolean): { id: string; enabled: boolean } => ({ id: 'gitlab', enabled })

describe('resolveProjectMcp', () => {
  it('项目层没写过这个 id → 跟随全局', () => {
    expect(resolveProjectMcp(server(true), undefined)).toBe(true)
    expect(resolveProjectMcp(server(true), { mcp: {} })).toBe(true)
  })
  it('项目层写了 → 压全局(哪怕全局是相反的值)', () => {
    expect(resolveProjectMcp(server(true), { mcp: { gitlab: false } })).toBe(false)
    expect(resolveProjectMcp(server(false), { mcp: { gitlab: true } })).toBe(true)
  })
})

describe('resolveSessionMcp(2026-09-01 真 bug 的回归——会话 → 项目 → 全局)', () => {
  it('三层都没写 → 跟随全局', () => {
    expect(resolveSessionMcp(server(true), undefined, undefined)).toBe(true)
    expect(resolveSessionMcp(server(false), undefined, undefined)).toBe(false)
  })
  it('项目层关掉,会话层没写 → 必须听项目层的,不能又跳回全局(开)', () => {
    expect(resolveSessionMcp(server(true), { mcp: { gitlab: false } }, undefined)).toBe(false)
    expect(resolveSessionMcp(server(true), { mcp: { gitlab: false } }, { mcp: {} })).toBe(false)
  })
  it('项目层关掉,会话层显式开 → 会话层压项目层', () => {
    expect(resolveSessionMcp(server(true), { mcp: { gitlab: false } }, { mcp: { gitlab: true } })).toBe(true)
  })
  it('项目层没写,会话层关 → 会话层压全局', () => {
    expect(resolveSessionMcp(server(true), undefined, { mcp: { gitlab: false } })).toBe(false)
  })
})

describe('findMcpServer(按工具名找是哪一台)', () => {
  type Server = Parameters<typeof findMcpServer>[0][number]
  const s = (id: string, trustTier: McpTrustTier): Server => ({ id, name: `〔${id}〕`, trustTier })
  /** 引擎报来的工具全名 → 按第一个 `__` 切成两段(permission-core 的 parseMcpToolName)→ 查。 */
  const byName = (all: Server[], called: string): ReturnType<typeof findMcpServer> => {
    const at = called.indexOf('__')
    return findMcpServer(all, called.slice(0, at), called.slice(at + 2))
  }
  const raw = (id: string, tool = 'get'): string => `${id}__${tool}`
  const claude = (id: string, tool = 'get'): string => raw(id, tool).replace(/[^A-Za-z0-9_-]/g, '_')

  it('★ 两种写法都认:原样的 id,和 Claude Code 换过字符的;名字里自己带 `__` 的也认', () => {
    for (const id of ['cc:git lab', 'mcp-1-ab', 'cc:a::b', 'cc:db__prod', 'cc:飞书', 'cc:x:', 'cc:foo (bar)'])
      for (const called of [raw(id), claude(id)]) expect(byName([s(id, 'office')], called), called).toEqual({ name: `〔${id}〕`, trustTier: 'office' })
    for (const called of ['cc_git__get', 'cc:git__get', 'mcp__get', '__get']) expect(byName([s('cc:git lab', 'office'), s('mcp-1-ab', 'office')], called), called).toBeUndefined()
  })

  it('id 只是对方名字的开头,不算同一台', () => {
    for (const called of ['gitlab2__get', 'gitlab_x__get', 'gitlab-x__get']) expect(byName([s('gitlab', 'readonly')], called), called).toBeUndefined()
  })

  it('★ 前半截同名的那台更松:档位不冒领,卡上写的是真被调的那台', () => {
    const all = [s('cc:db', 'readonly'), s('cc:db__prod', 'ops')]
    for (const list of [all, [...all].reverse()])
      for (const spell of [raw, claude]) {
        expect(byName(list, spell('cc:db__prod', 'drop'))).toEqual({ name: '〔cc:db__prod〕', trustTier: 'ops' })
        expect(byName(list, spell('cc:db', 'drop'))).toEqual({ name: '〔cc:db〕', trustTier: 'readonly' })
      }
  })

  it('★ 换过之后同名:档位取最严的,名字都写上;原样的 id 分得清,照它自己的', () => {
    const two = [s('cc:a', 'readonly'), s('cc_a', 'ops')]
    for (const all of [two, [...two].reverse()]) {
      const hit = byName(all, 'cc_a__get')
      expect(hit?.trustTier).toBe('ops')
      expect(hit?.name.split(' 或 ').sort()).toEqual(['〔cc:a〕', '〔cc_a〕'])
      expect(byName(all, 'cc:a__get')).toEqual({ name: '〔cc:a〕', trustTier: 'readonly' })
    }
    const same = { name: 'grafana', trustTier: 'office' } as const
    expect(byName([{ id: 'cc:g', ...same }, { id: 'cc_g', ...same }], 'cc_g__get'), '显示名一样就写一遍').toEqual(same)
  })

  it('不带工具段 = 给的就是完整的 id,不按前缀猜', () => {
    const all = [s('cc:db', 'readonly'), s('cc:db__prod', 'ops')]
    for (const id of ['cc:db__prod', 'cc_db__prod']) expect(findMcpServer(all, id)).toEqual({ name: '〔cc:db__prod〕', trustTier: 'ops' })
    expect(findMcpServer(all, 'cc:db__staging')).toBeUndefined()
    expect(findMcpServer(all, '')).toBeUndefined()
  })
})
