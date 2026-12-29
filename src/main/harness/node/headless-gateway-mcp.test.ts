// ─────────────────────────────────────────────────────────────────────────────
// P4(设计文档 §3/§6.5.3/§6.5.5/§8)——节点侧的**执行**证明:
// 网关账号 / MCP 定义真的过了 wire,变成 query() 收到的 Options.env / Options.mcpServers,
// 而不只是 SessionConfig 里躺着没人读的两个字段。
// ─────────────────────────────────────────────────────────────────────────────
//
// 打法照抄 headless-compact.test.ts:mock 掉 SDK 的 `query`,把它收到的 `options` 扣下来;
// 这份额外扣 `setMcpServers`/`toggleMcpServer` 的调用参数,用来证 `setMcp` 热切换真的调对了方法。

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { SessionConfig, WireMcpServer } from '../driver'

const box = vi.hoisted(() => ({
  options: null as unknown,
  setMcpServersCalls: [] as unknown[],
  toggleMcpServerCalls: [] as unknown[]
}))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const real = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...real,
    query: ({ options }: { options: unknown }) => {
      box.options = options
      return {
        [Symbol.asyncIterator]: async function* () {},
        interrupt: async () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        applyFlagSettings: async () => {},
        supportedModels: async () => [],
        setMcpServers: async (servers: unknown) => {
          box.setMcpServersCalls.push(servers)
        },
        toggleMcpServer: async (id: string, enabled: boolean) => {
          box.toggleMcpServerCalls.push({ id, enabled })
        }
      }
    }
  }
})

import { createHeadlessSession } from './headless-query-driver'

let CWD = ''
beforeAll(() => {
  CWD = mkdtempSync(join(tmpdir(), 'selena-headless-gw-mcp-'))
})
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true })
})

const HANDLERS = { onEvent: () => {}, requestPermission: async () => ({ behavior: 'deny' as const }), requestAnswer: async () => ({ kind: 'cancel' as const }) }

function start(config: Partial<SessionConfig> = {}) {
  box.options = null
  box.setMcpServersCalls = []
  box.toggleMcpServerCalls = []
  return createHeadlessSession({ cwd: CWD, runId: 'run-1', ...config }, HANDLERS)
}

describe('节点侧的网关账号(P4 §3)', () => {
  it('baseUrl + token 都在 → env 里 ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN 就位,API_KEY 被删', () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-should-be-deleted'
    try {
      const s = start({ gatewayAccount: { baseUrl: 'https://gw.example.com', token: 'gw-token' } })
      const env = (box.options as Options).env
      expect(env?.['ANTHROPIC_BASE_URL']).toBe('https://gw.example.com')
      expect(env?.['ANTHROPIC_AUTH_TOKEN']).toBe('gw-token')
      expect(env?.['ANTHROPIC_API_KEY']).toBeUndefined()
      s.end()
    } finally {
      delete process.env['ANTHROPIC_API_KEY']
    }
  })

  it('★ 令牌解不出来(safeStorage 不可用之类)→ 三个键都删,回落 VM 自己的订阅登录态', () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-should-be-deleted'
    process.env['ANTHROPIC_BASE_URL'] = 'https://stale.example.com'
    try {
      const s = start({ gatewayAccount: { baseUrl: 'https://gw.example.com', token: null } })
      const env = (box.options as Options).env
      expect(env?.['ANTHROPIC_BASE_URL']).toBeUndefined()
      expect(env?.['ANTHROPIC_AUTH_TOKEN']).toBeUndefined()
      expect(env?.['ANTHROPIC_API_KEY']).toBeUndefined()
      s.end()
    } finally {
      delete process.env['ANTHROPIC_API_KEY']
      delete process.env['ANTHROPIC_BASE_URL']
    }
  })

  it('没有 gatewayAccount 字段、compactWindow 也是 0 → 整个 env 键都不出现(逐字节等于 P4 之前)', () => {
    const s = start({})
    expect((box.options as Options).env).toBeUndefined()
    s.end()
  })
})

const PG_SERVER: WireMcpServer = {
  name: 'Postgres 只读',
  trustTier: 'readonly',
  config: { type: 'stdio', command: 'pg-mcp', args: [], env: { PGPASSWORD: 'secret' } }
}

describe('节点侧的 MCP 定义(P4 §6.5.3)', () => {
  it('config.mcpServers 原样进了 Options.mcpServers(含解密后的密钥)', () => {
    const s = start({ mcpServers: { pg: PG_SERVER } })
    expect((box.options as Options).mcpServers).toEqual({ pg: PG_SERVER.config })
    s.end()
  })

  it('没有 mcpServers、也没开宿主执行 → 整个 mcpServers 键都不出现(逐字节等于 P4 之前)', () => {
    const s = start({})
    expect((box.options as Options).mcpServers).toBeUndefined()
    s.end()
  })

  it('★ setMcp(开)→ 调 q.setMcpServers(全集),而不是 toggleMcpServer', async () => {
    const s = start({})
    await s.setMcp?.('pg', true, {}, { pg: PG_SERVER })
    expect(box.setMcpServersCalls).toEqual([{ pg: PG_SERVER.config }])
    expect(box.toggleMcpServerCalls).toEqual([])
    s.end()
  })

  it('★ setMcp(关)→ 调 q.toggleMcpServer(id,false),而不是 setMcpServers', async () => {
    const s = start({ mcpServers: { pg: PG_SERVER } })
    await s.setMcp?.('pg', false, {})
    expect(box.toggleMcpServerCalls).toEqual([{ id: 'pg', enabled: false }])
    expect(box.setMcpServersCalls).toEqual([])
    s.end()
  })
})
