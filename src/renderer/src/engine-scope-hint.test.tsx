import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

let creatable: string[] = []
vi.mock('../../shared/engines', () => ({ creatableRuntimes: () => creatable, engineLabel: (r: string) => ({ 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Grok Build' })[r] }))
const { EngineDiffHint, EngineScopeHint } = await import('./engine-scope-hint')

const textOf = (el: ReactElement): string => renderToStaticMarkup(el).replace(/<[^>]+>/g, '')

describe('设置项的引擎说明', () => {
  it('能选的引擎都接上了就不显示;还有没接上的,点名那一个', () => {
    creatable = ['claude-code', 'codex']
    expect(textOf(<EngineScopeHint also={['codex']} />)).toBe('')
    expect(textOf(<EngineScopeHint />)).toBe('只对 Claude Code 的对话生效。Codex 的对话不读这项设置。')
    creatable = ['claude-code', 'codex', 'cursor']
    expect(textOf(<EngineScopeHint also={['codex']} />)).toBe('只对 Claude Code、Codex 的对话生效。Grok Build 的对话不读这项设置。')
  })

  it('差异说明只在那个引擎能选时出现', () => {
    creatable = ['claude-code']
    expect(textOf(<EngineDiffHint runtime="codex">不一样</EngineDiffHint>)).toBe('')
    creatable = ['claude-code', 'codex']
    expect(textOf(<EngineDiffHint runtime="codex">不一样</EngineDiffHint>)).toBe('Codex 的对话:不一样')
  })
})
