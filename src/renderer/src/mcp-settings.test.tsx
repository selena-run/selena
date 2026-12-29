// @vitest-environment jsdom
//
// MCP 服务器删除要两步确认(optimization-review-2026-12-22 0-12):以前「删除」点一下当场删,
// 连它存的密钥一起没了、找不回来。同 account-provider-ui.test.tsx:文件级 jsdom,不引
// @testing-library,桥在 import 之前立好。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { McpServerView } from '../../shared/mcp'

const server = (id: string, name: string, secretsSet: string[] = []): McpServerView => ({
  id,
  name,
  transport: 'stdio',
  command: 'npx',
  args: [],
  env: {},
  headers: {},
  url: '',
  secretEnvNames: secretsSet,
  secretsSet,
  trustTier: 'readonly',
  enabled: true
})
let servers: McpServerView[] = []
const api = {
  mcp: {
    list: vi.fn(async () => servers),
    secretsStatus: vi.fn(async () => ({ available: true })),
    getFlags: vi.fn(async () => ({ opsMode: false, skillsEnabled: false })),
    capabilities: vi.fn(async () => null),
    remove: vi.fn(async (id: string) => (servers = servers.filter((s) => s.id !== id)))
  }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { McpSettings } = await import('./mcp-settings')

let host: HTMLDivElement
let root: Root
beforeEach(async () => {
  servers = [server('gh', 'github', ['GITHUB_TOKEN']), server('cc:fs', 'fs')]
  api.mcp.remove.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root.render(<McpSettings />))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** 名字对得上的那一行;删掉之后是 undefined。 */
const row = (name: string): HTMLElement | undefined =>
  [...host.querySelectorAll<HTMLElement>('.mcp__row')].find((r) => r.querySelector('.mcp__name')?.textContent === name)
const click = async (el: Element | null | undefined): Promise<void> => {
  if (!el) throw new Error('没找到要点的元素')
  await act(async () => (el as HTMLElement).click())
}

describe('MCP 设置:删除两步确认(0-12)', () => {
  it('第一下只展开确认、不删;确认那颗才删,话里点名密钥会一起没', async () => {
    await click(row('github')?.querySelector('[data-mcp-del]'))
    expect(api.mcp.remove).not.toHaveBeenCalled()
    const ask = row('github')?.querySelector('[data-mcp-del-ask]')
    expect(ask?.textContent).toMatch(/github[\s\S]*1 个密钥会一起删掉/)
    await click(ask?.querySelector('[data-mcp-del-yes]'))
    expect(api.mcp.remove).toHaveBeenCalledWith('gh')
    expect(row('github')).toBeUndefined()
  })

  it('取消 / 再点一次「删除」都收起,不删;同步来的那条提示会被同步加回来', async () => {
    await click(row('fs')?.querySelector('[data-mcp-del]'))
    expect(row('fs')?.querySelector('[data-mcp-del-ask]')?.textContent).toMatch(/还会加回来/)
    await click([...(row('fs')?.querySelectorAll('[data-mcp-del-ask] button') ?? [])].find((b) => b.textContent === '取消'))
    expect(row('fs')?.querySelector('[data-mcp-del-ask]')).toBeNull()
    await click(row('fs')?.querySelector('[data-mcp-del]'))
    await click(row('fs')?.querySelector('[data-mcp-del]'))
    expect(row('fs')?.querySelector('[data-mcp-del-ask]')).toBeNull()
    expect(api.mcp.remove).not.toHaveBeenCalled()
  })
})
