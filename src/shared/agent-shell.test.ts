// 「agent 命令用的 shell」的校验。重心在两件会静悄悄出错的事:
//  ① 放过一个 CLI 不认的值 —— 本机项目会被 CLI 退回自动检测,设置页却显示"已生效";
//  ② 配错时的提示行被人填的路径打断 —— 路径里带 `'` 就能把 printf 那行变成语法错误,
//     而那行在脚本最前面,后面整段准备 + 命令都不会跑。

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { agentShellFallbackNote, agentShellNoteLine, coerceAgentShellPath, resolveAgentShell } from './agent-shell'

const deps = (exe: string[] = [], tools: Record<string, string> = {}) => ({
  isExecutable: (p: string) => exe.includes(p),
  resolveTool: (n: string) => tools[n] ?? null
})

describe('coerceAgentShellPath', () => {
  it.each([undefined, null, 3, {}, ['a']])('坏形状(%s)当没配', (v) => {
    expect(coerceAgentShellPath(v)).toBe('')
  })
  it('trim', () => {
    expect(coerceAgentShellPath('  /bin/bash \n')).toBe('/bin/bash')
  })
})

describe('resolveAgentShell', () => {
  it('留空 = 没配,也不算有问题', () => {
    expect(resolveAgentShell('', deps())).toEqual({ path: '', resolved: null, problem: null })
    expect(resolveAgentShell('   ', deps())).toEqual({ path: '', resolved: null, problem: null })
  })

  it('绝对路径且可执行 → 原样给出', () => {
    const s = resolveAgentShell('/opt/homebrew/bin/bash', deps(['/opt/homebrew/bin/bash']))
    expect(s).toEqual({ path: '/opt/homebrew/bin/bash', resolved: '/opt/homebrew/bin/bash', problem: null })
  })

  it('绝对路径但不存在 → 不给 resolved,说出原因', () => {
    const s = resolveAgentShell('/opt/homebrew/bin/bash', deps())
    expect(s.resolved).toBeNull()
    expect(s.problem).toMatch(/不存在|不可执行/)
  })

  it('程序名 → 解析成绝对路径再交出去', () => {
    const s = resolveAgentShell('bash', deps([], { bash: '/usr/local/bin/bash' }))
    expect(s.resolved).toBe('/usr/local/bin/bash')
  })

  it('程序名找不到 → 说出原因', () => {
    expect(resolveAgentShell('zsh', deps()).problem).toMatch(/找不到 zsh/)
  })

  // ★ CLI 只认 bash / zsh;改过名的(bash5)noRcArgs 也认不出,宁可这里拦下。
  it.each(['/bin/sh', '/opt/homebrew/bin/fish', '/usr/local/bin/bash5', 'dash'])('★ 不是 bash/zsh(%s)→ 拦下', (p) => {
    const s = resolveAgentShell(p, deps([p], { dash: '/bin/dash' }))
    expect(s.resolved).toBeNull()
    expect(s.problem).toMatch(/只支持 bash 或 zsh/)
  })

  it('~ 不展开(和 CLI 一个口径)', () => {
    const s = resolveAgentShell('~/bin/bash', deps(['~/bin/bash']))
    expect(s.resolved).toBeNull()
    expect(s.problem).toMatch(/不展开 ~/)
  })

  it('相对路径拦下', () => {
    expect(resolveAgentShell('bin/bash', deps()).problem).toMatch(/相对路径/)
  })
})

describe('配错时脚本第一行那句提示', () => {
  it('没配 / 可用时不说话', () => {
    expect(agentShellFallbackNote({ path: '', resolved: null, problem: null })).toBeNull()
    expect(agentShellNoteLine({ path: '/bin/bash', resolved: '/bin/bash', problem: null })).toBe('')
  })

  it('配了但不可用 → 点名路径和原因', () => {
    const note = agentShellFallbackNote({ path: '/x/bash', resolved: null, problem: '这个路径不存在' })
    expect(note).toContain('/x/bash')
    expect(note).toContain('这个路径不存在')
    expect(note).toContain('$SHELL')
  })

  // ★ 真起 shell 跑:路径里带单引号、$、反引号,打出来必须和原文一模一样,且不执行任何东西。
  const SHELLS = ['/bin/bash', '/bin/zsh', '/bin/sh'].filter((p) => existsSync(p))
  it.each(SHELLS)('★ 人填的路径带引号/$/反引号,%s 照原文打出来', (sh) => {
    const path = `/tmp/it's $HOME \`id\` "q"/bash`
    const state = { path, resolved: null, problem: '这个路径不存在' }
    const out = execFileSync(sh, ['-c', `${agentShellNoteLine(state)}echo __after__`], { encoding: 'utf8' })
    expect(out).toBe(`${agentShellFallbackNote(state)}\n__after__\n`)
  })
})
