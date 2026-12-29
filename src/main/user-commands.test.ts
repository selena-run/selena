// 自定义 slash 命令(userData/commands-plugin/commands/*.md)。跟 user-skills.test.ts 同一套
// 打法(slug 校验、覆盖语义),外加 P3 特有的一条:空目录时 `commandsPluginConfig()` 必须是
// null——不然每个会话都要为一份空 plugin 走一次发现,且会破坏 mcp.test.ts 钉的
// "没配任何 P3 扩展点 ⇒ sessionPlugins() 是 undefined" 这条不变式。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
let fakeHome = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))
vi.mock('os', async (orig) => ({
  ...(await orig<typeof import('os')>()),
  homedir: () => fakeHome
}))

import { commandsPluginConfig, listUserCommands, removeUserCommand, syncCommandsFromClaudeCode, writeUserCommand } from './user-commands'

const commandsRoot = (): string => join(userData, 'commands-plugin', 'commands')
const docPath = (slug: string): string => join(commandsRoot(), `${slug}.md`)

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-user-commands-'))
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true })
  fakeHome = mkdtempSync(join(tmpdir(), 'selena-user-commands-home-'))
})

/** 写一份 `~/.claude/commands/<file>` 供 `syncCommandsFromClaudeCode` 读。 */
function writeCcCommand(file: string, content: string): void {
  const dir = join(fakeHome, '.claude', 'commands')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), content)
}

describe('writeUserCommand / listUserCommands', () => {
  it('新建一条,列表读得到', () => {
    expect(writeUserCommand('standup', '写今天的站会小结', '把今天做的事汇总成三行')).toEqual({ ok: true })
    expect(listUserCommands()).toEqual([{ slug: 'standup', description: '写今天的站会小结', body: '把今天做的事汇总成三行' }])
  })

  it('同名可以覆盖', () => {
    writeUserCommand('a', 'd1', 'b1')
    writeUserCommand('a', 'd2', 'b2')
    expect(listUserCommands()).toEqual([{ slug: 'a', description: 'd2', body: 'b2' }])
  })

  it('非法 slug 一律拒,且不落文件', () => {
    expect(writeUserCommand('../escape', 'd', 'b')).toEqual({ ok: false, reason: 'slug' })
    expect(existsSync(commandsRoot())).toBe(false)
  })

  it('空正文 / 空说明都拒', () => {
    expect(writeUserCommand('a', 'd', '  ')).toEqual({ ok: false, reason: 'empty' })
    expect(writeUserCommand('a', '  ', 'b')).toEqual({ ok: false, reason: 'desc' })
  })

  it('写出来是标准 frontmatter(name/description)+ 正文', () => {
    writeUserCommand('a', '说明', '正文')
    const doc = readFileSync(docPath('a'), 'utf8')
    expect(doc).toContain('name: a')
    expect(doc).toContain('正文')
  })

  it('半配置好的文件(名字不合法)在列表里跳过', () => {
    writeUserCommand('a', 'd', 'b')
    // 手放一个不合法文件名进去
    writeFileSync(join(commandsRoot(), '__proto__.md'), '---\ndescription: x\n---\nx')
    expect(listUserCommands().map((c) => c.slug)).toEqual(['a'])
  })

  it('按 slug 排序', () => {
    writeUserCommand('zeta', 'd', 'b')
    writeUserCommand('alpha', 'd', 'b')
    expect(listUserCommands().map((c) => c.slug)).toEqual(['alpha', 'zeta'])
  })
})

describe('removeUserCommand', () => {
  it('删掉一条已有的', () => {
    writeUserCommand('a', 'd', 'b')
    expect(removeUserCommand('a')).toEqual({ ok: true })
    expect(listUserCommands()).toEqual([])
  })

  it('删一个不存在的 / 非法 slug → false', () => {
    expect(removeUserCommand('nope')).toEqual({ ok: false })
    expect(removeUserCommand('../escape')).toEqual({ ok: false })
  })
})

describe('commandsPluginConfig — 无条件启用,但空目录给 null', () => {
  it('一条命令都没有 → null(不建 manifest,不为空 plugin 走一次发现)', () => {
    expect(commandsPluginConfig()).toBeNull()
  })

  it('有至少一条命令 → 返回 plugin 配置,manifest 也建好了', () => {
    writeUserCommand('a', 'd', 'b')
    const plugin = commandsPluginConfig()
    expect(plugin).toMatchObject({ type: 'local', skipMcpDiscovery: true })
    expect(existsSync(join(userData, 'commands-plugin', '.claude-plugin', 'plugin.json'))).toBe(true)
  })

  it('删光所有命令之后又变回 null', () => {
    writeUserCommand('a', 'd', 'b')
    removeUserCommand('a')
    expect(commandsPluginConfig()).toBeNull()
  })
})

describe('syncCommandsFromClaudeCode — 「从 Claude Code 同步」', () => {
  it('★ 把 ~/.claude/commands/*.md 拉进来,文件名当 slug,frontmatter description + 正文原样收', () => {
    writeCcCommand('standup.md', '---\ndescription: 写今天的站会小结\n---\n\n把今天做的事汇总成三行')
    const r = syncCommandsFromClaudeCode()
    expect(r.added).toEqual(['standup'])
    expect(r.alreadyPresent).toEqual([])
    expect(listUserCommands()).toEqual([{ slug: 'standup', description: '写今天的站会小结', body: '把今天做的事汇总成三行' }])
  })

  it('slug 不合法就跳过(不抛)', () => {
    writeCcCommand('__proto__.md', '---\ndescription: d\n---\n\nb')
    expect(syncCommandsFromClaudeCode().added).toEqual([])
    expect(listUserCommands()).toEqual([])
  })

  it('description 或正文缺一个就跳过那一份', () => {
    writeCcCommand('no-desc.md', '正文但没有 frontmatter')
    writeCcCommand('no-body.md', '---\ndescription: 有说明但没正文\n---\n')
    expect(syncCommandsFromClaudeCode().added).toEqual([])
  })

  it('同名 slug 已存在就跳过——不覆盖用户后续的编辑', () => {
    writeUserCommand('standup', '我自己改过的', '我自己写的正文')
    writeCcCommand('standup.md', '---\ndescription: CC 那份\n---\n\nCC 的正文')
    const r = syncCommandsFromClaudeCode()
    expect(r.added).toEqual([])
    expect(r.alreadyPresent).toEqual(['standup'])
    expect(listUserCommands()[0].description).toBe('我自己改过的')
  })

  it('~/.claude/commands 不存在时当没有可同步的,不抛', () => {
    expect(syncCommandsFromClaudeCode()).toEqual({ added: [], alreadyPresent: [] })
  })

  it('★ 幂等:点第二次不会把同一份再加一遍', () => {
    writeCcCommand('a.md', '---\ndescription: d\n---\n\nb')
    syncCommandsFromClaudeCode()
    const r2 = syncCommandsFromClaudeCode()
    expect(r2.added).toEqual([])
    expect(r2.alreadyPresent).toEqual(['a'])
  })
})
