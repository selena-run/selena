// 插件认领的 Claude Code MCP 服务器名(`tools.supersede`)。同步时怎么跳过在 mcp.test.ts。
import { beforeEach, describe, expect, it } from 'vitest'
import { SUPERSEDE_NAMES_MAX, resetSupersedeForTest, setSupersededServers, supersederOf } from './mcp-supersede'

beforeEach(() => resetSupersedeForTest())

describe('mcp-supersede', () => {
  it('★ 子串、不分大小写;没人认领回 null', () => {
    setSupersededServers('lark', '飞书', ['Lark', 'feishu'], '插件自带飞书工具')
    expect(supersederOf('my-LARK-mcp')).toEqual({ by: '飞书', reason: '插件自带飞书工具' })
    expect(supersederOf('Feishu')).toEqual({ by: '飞书', reason: '插件自带飞书工具' })
    expect(supersederOf('github')).toBeNull()
  })

  it('★ 太短的名字不收(「a」会吃掉几乎所有服务器);条数封顶;空 = 撤掉', () => {
    setSupersededServers('p', 'P', ['a', 'mc', '  '], 'r')
    expect(supersederOf('anything-mcp')).toBeNull()
    setSupersededServers('p', 'P', Array.from({ length: SUPERSEDE_NAMES_MAX + 5 }, (_, i) => `name${String(i).padStart(2, '0')}`), 'r')
    expect(supersederOf(`name${SUPERSEDE_NAMES_MAX - 1}`)).not.toBeNull()
    expect(supersederOf(`name${SUPERSEDE_NAMES_MAX}`)).toBeNull()
    setSupersededServers('p', 'P', [], '')
    expect(supersederOf('name00')).toBeNull()
  })

  it('整份替换:按 owner 分开,一个撤掉不影响另一个', () => {
    setSupersededServers('a', 'A', ['alpha'], 'ra')
    setSupersededServers('b', 'B', ['beta'], 'rb')
    setSupersededServers('a', 'A', ['gamma'], 'ra')
    expect(supersederOf('alpha')).toBeNull()
    expect(supersederOf('gamma')?.by).toBe('A')
    setSupersededServers('a', 'A', [], '')
    expect(supersederOf('beta')?.by).toBe('B')
  })
})
