import { describe, expect, it } from 'vitest'
import { cursorButlerDisallowed, cursorUserSetup } from './cursor-user-setup'

const agent = { name: 'rev', description: '评审', prompt: '看代码' }

describe('cursorUserSetup', () => {
  it('什么都没关:只拿走一直不给的那两样', () => {
    expect(cursorUserSetup({})).toEqual({ disallowedTools: ['askQuestion', 'writeShellStdin'], deny: [], noAsk: false })
  })

  it('关了联网:连派子代理一起关(禁用只管主代理),配好的子代理也不带', () => {
    const s = cursorUserSetup({ disallowedTools: ['WebSearch'] }, [agent])
    expect(s.disallowedTools).toEqual(expect.arrayContaining(['webSearch', 'task']))
    expect(s.agents).toBeUndefined()
  })

  it('关了读文件或搜索:列目录、诊断一起关,子代理也不派(这些它从不来问)', () => {
    expect(cursorUserSetup({ disallowedTools: ['Read'] }).disallowedTools).toEqual(expect.arrayContaining(['read', 'ls', 'readLints', 'task']))
    expect(cursorUserSetup({ disallowedTools: ['Grep'] }).disallowedTools).toEqual(expect.arrayContaining(['grep', 'semSearch', 'task']))
  })

  it('关了 Bash / 改文件:从主代理手里拿走,同时进「永不允许」拦住子代理', () => {
    const s = cursorUserSetup({ disallowedTools: ['Bash', 'Write'] }, [agent])
    expect(s.disallowedTools).toEqual(expect.arrayContaining(['shell', 'edit', 'delete', 'generateImage']))
    expect(s.deny).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'MultiEdit']))
    expect(s.agents).toHaveProperty('rev')
  })

  it('写得更细的规则原样进「永不允许」,不把整个工具关掉', () => {
    const s = cursorUserSetup({ disallowedTools: ['Bash(rm:*)', 'mcp__x__y'] })
    expect(s.disallowedTools).toEqual(['askQuestion', 'writeShellStdin'])
    expect(s.deny).toEqual(['Bash(rm:*)', 'mcp__x__y'])
  })

  it('只许某几样:没列的都关', () => {
    const s = cursorUserSetup({ tools: ['Read', 'Bash(git:*)'] })
    expect(s.disallowedTools).not.toContain('read')
    expect(s.disallowedTools).not.toContain('shell')
    expect(s.disallowedTools).toEqual(expect.arrayContaining(['grep', 'glob', 'edit', 'webSearch', 'webFetch', 'task']))
    expect(s.noAsk).toBe(true)
  })

  it('子代理:Claude 的模型名跟主对话走,别的照填;工具限制写进说明', () => {
    const s = cursorUserSetup({}, [
      { ...agent, model: 'sonnet' },
      { ...agent, name: 'b', model: 'gpt-5', disallowedTools: ['Bash', 'WebFetch'] }
    ])
    expect(s.agents?.['rev']).toEqual({ description: '评审', prompt: '看代码', model: 'inherit' })
    expect(s.agents?.['b'].model).toEqual({ id: 'gpt-5' })
    expect(s.agents?.['b'].prompt).toBe('看代码\n\n不要运行命令。\n不要联网搜索或抓取网页。')
  })
})

describe('cursorButlerDisallowed', () => {
  it('全准:只去掉一直不给的那两样', () => {
    expect(cursorButlerDisallowed(() => true)).toEqual(['askQuestion', 'writeShellStdin'])
  })

  it('不准联网:连派子代理一起拿走', () => {
    const out = cursorButlerDisallowed((t) => !t.startsWith('Web'))
    expect(out).toEqual(expect.arrayContaining(['webSearch', 'webFetch', 'task']))
    expect(out).not.toContain('read')
  })

  it('不准读:列目录和诊断也拿走', () => {
    expect(cursorButlerDisallowed((t) => t !== 'Read')).toEqual(expect.arrayContaining(['read', 'ls', 'readLints', 'task']))
  })

  it('跑命令、改文件不在这儿拿走:它们每次都来问,当场判', () => {
    const out = cursorButlerDisallowed(() => false)
    for (const t of ['shell', 'edit', 'delete', 'applyAgentDiff']) expect(out).not.toContain(t)
    // 画图存文件它不问,不准写就拿走。
    expect(out).toContain('generateImage')
  })
})
