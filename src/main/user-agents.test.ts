// 用户自定义子代理(userData/agents.json)。三件事值得钉死:
//   ① 名字一路都要过 `isSkillSlug`(列出/写入/删除都测到)。
//   ② 必填字段(description/prompt)缺一个就整条拒,不落半截记录。
//   ③ `userAgentsForOptions()` 空表给 undefined(SDK "没传这个字段" 语义),非空表原样返回。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
let fakeHome = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))
vi.mock('os', async (orig) => ({
  ...(await orig<typeof import('os')>()),
  homedir: () => fakeHome
}))

import { flushAllStores } from './store-file'
import {
  __resetUserAgentsForTest,
  listUserAgents,
  removeUserAgent,
  syncAgentsFromClaudeCode,
  userAgentsForOptions,
  writeUserAgent
} from './user-agents'

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-user-agents-'))
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true })
  fakeHome = mkdtempSync(join(tmpdir(), 'selena-user-agents-home-'))
  // P4-2 接 createWriter 后 readAll() 有了持久内存缓存——不重置的话上一条用例的内存态
  // 会跨到这一条(userData 换了新目录,内存缓存却是模块级单例,不随之失效)。
  __resetUserAgentsForTest()
})

/** 写一份 `~/.claude/agents/<file>` 供 `syncAgentsFromClaudeCode` 读。 */
function writeCcAgent(file: string, content: string): void {
  const dir = join(fakeHome, '.claude', 'agents')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), content)
}

describe('writeUserAgent / listUserAgents', () => {
  it('新建一份,列表读得到', () => {
    expect(writeUserAgent('test-runner', { description: '跑测试', prompt: '你是一个测试跑手' })).toEqual({ ok: true })
    expect(listUserAgents()).toEqual([{ name: 'test-runner', description: '跑测试', prompt: '你是一个测试跑手' }])
  })

  it('同名可以覆盖', () => {
    writeUserAgent('a', { description: 'd1', prompt: 'p1' })
    writeUserAgent('a', { description: 'd2', prompt: 'p2' })
    expect(listUserAgents()).toEqual([{ name: 'a', description: 'd2', prompt: 'p2' }])
  })

  it('非法名字一律拒,且不落文件', () => {
    expect(writeUserAgent('../escape', { description: 'd', prompt: 'p' })).toEqual({ ok: false, reason: 'name' })
    expect(writeUserAgent('__proto__', { description: 'd', prompt: 'p' })).toEqual({ ok: false, reason: 'name' })
    expect(listUserAgents()).toEqual([])
  })

  it('description / prompt 缺一个就整条拒', () => {
    expect(writeUserAgent('a', { description: '', prompt: 'p' })).toEqual({ ok: false, reason: 'invalid' })
    expect(writeUserAgent('a', { description: 'd', prompt: '' })).toEqual({ ok: false, reason: 'invalid' })
    expect(listUserAgents()).toEqual([])
  })

  it('model / tools / disallowedTools 是可选的,收进去也原样吐回来', () => {
    writeUserAgent('a', { description: 'd', prompt: 'p', model: 'fable', tools: ['Read', 'Grep'], disallowedTools: ['Bash'] })
    expect(listUserAgents()).toEqual([{ name: 'a', description: 'd', prompt: 'p', model: 'fable', tools: ['Read', 'Grep'], disallowedTools: ['Bash'] }])
  })

  it('tools 里混进非字符串 / 全部无效 → 整个字段丢掉,不是留一个坏数组', () => {
    writeUserAgent('a', { description: 'd', prompt: 'p', tools: [1, null, '  '] as unknown as string[] })
    expect(listUserAgents()[0].tools).toBeUndefined()
  })

  it('多个按名字排序', () => {
    writeUserAgent('zeta', { description: 'd', prompt: 'p' })
    writeUserAgent('alpha', { description: 'd', prompt: 'p' })
    expect(listUserAgents().map((a) => a.name)).toEqual(['alpha', 'zeta'])
  })

  it('磁盘上坏 JSON / 不是对象 → 当成空表,不抛', () => {
    mkdirSync(userData, { recursive: true })
    writeFileSync(join(userData, 'agents.json'), 'not json')
    expect(listUserAgents()).toEqual([])
  })

  it('磁盘上混进一条坏记录(缺 prompt)时只丢那一条,其余照读', () => {
    mkdirSync(userData, { recursive: true })
    writeFileSync(join(userData, 'agents.json'), JSON.stringify({ good: { description: 'd', prompt: 'p' }, bad: { description: 'd' } }))
    expect(listUserAgents()).toEqual([{ name: 'good', description: 'd', prompt: 'p' }])
  })
})

describe('removeUserAgent', () => {
  it('删掉一个已有的', () => {
    writeUserAgent('a', { description: 'd', prompt: 'p' })
    expect(removeUserAgent('a')).toEqual({ ok: true })
    expect(listUserAgents()).toEqual([])
  })

  it('删一个不存在的 / 非法名字 → false,不影响其余记录', () => {
    writeUserAgent('a', { description: 'd', prompt: 'p' })
    expect(removeUserAgent('nope')).toEqual({ ok: false })
    expect(removeUserAgent('../escape')).toEqual({ ok: false })
    expect(listUserAgents()).toHaveLength(1)
  })
})

describe('userAgentsForOptions — 与 SDK "没传这个字段" 语义一致', () => {
  it('空表给 undefined,不是空对象', () => {
    expect(userAgentsForOptions()).toBeUndefined()
  })

  it('非空表原样以 name → def 的形状返回', () => {
    writeUserAgent('a', { description: 'd', prompt: 'p' })
    expect(userAgentsForOptions()).toEqual({ a: { description: 'd', prompt: 'p' } })
  })
})

// 确认落盘确实是纯 JSON(不是碰巧序列化成功),也顺带核对读回来的路径。
describe('落盘', () => {
  it('写在 userData/agents.json 里', () => {
    writeUserAgent('a', { description: 'd', prompt: 'p' })
    flushAllStores() // createWriter 去抖——裸读磁盘前得先逼它落盘
    const raw = JSON.parse(readFileSync(join(userData, 'agents.json'), 'utf8'))
    expect(raw).toEqual({ a: { description: 'd', prompt: 'p' } })
  })
})

describe('syncAgentsFromClaudeCode — 「从 Claude Code 同步」', () => {
  it('★ 把 ~/.claude/agents/*.md 里的子代理拉进来,frontmatter 的 name/description/tools/model 都读到', () => {
    writeCcAgent(
      'code-reviewer.md',
      '---\nname: code-reviewer\ndescription: 审查刚写的代码\ntools: Read, Grep, Bash\nmodel: sonnet\n---\n\n你是一个资深代码评审员。'
    )
    const r = syncAgentsFromClaudeCode()
    expect(r.added).toEqual(['code-reviewer'])
    expect(r.alreadyPresent).toEqual([])
    expect(listUserAgents()).toEqual([
      { name: 'code-reviewer', description: '审查刚写的代码', prompt: '你是一个资深代码评审员。', model: 'sonnet', tools: ['Read', 'Grep', 'Bash'] }
    ])
  })

  it('frontmatter 没写 name 就退回文件名(去掉 .md)', () => {
    writeCcAgent('test-runner.md', '---\ndescription: 跑测试\n---\n\n你是测试跑手。')
    const r = syncAgentsFromClaudeCode()
    expect(r.added).toEqual(['test-runner'])
    expect(listUserAgents()[0].name).toBe('test-runner')
  })

  it('文件名/frontmatter name 过不了 isSkillSlug 就跳过(不抛)', () => {
    writeCcAgent('__proto__.md', '---\ndescription: 坏名字\n---\n\n正文')
    const r = syncAgentsFromClaudeCode()
    expect(r.added).toEqual([])
    expect(listUserAgents()).toEqual([])
  })

  it('description 或正文缺一个就跳过那一份', () => {
    writeCcAgent('no-desc.md', '---\nname: no-desc\n---\n\n有正文但没说明')
    writeCcAgent('no-body.md', '---\nname: no-body\ndescription: 有说明但没正文\n---\n')
    const r = syncAgentsFromClaudeCode()
    expect(r.added).toEqual([])
  })

  it('同名已存在就跳过——不覆盖用户后续的编辑', () => {
    writeUserAgent('code-reviewer', { description: '我自己改过的', prompt: '我自己写的 prompt' })
    writeCcAgent('code-reviewer.md', '---\ndescription: CC 那份\n---\n\nCC 的 prompt')
    const r = syncAgentsFromClaudeCode()
    expect(r.added).toEqual([])
    expect(r.alreadyPresent).toEqual(['code-reviewer'])
    expect(listUserAgents()[0].description).toBe('我自己改过的')
  })

  it('~/.claude/agents 不存在时当没有可同步的,不抛', () => {
    expect(syncAgentsFromClaudeCode()).toEqual({ added: [], alreadyPresent: [] })
  })

  it('★ 幂等:点第二次不会把同一份再加一遍', () => {
    writeCcAgent('a.md', '---\ndescription: d\n---\n\np')
    syncAgentsFromClaudeCode()
    const r2 = syncAgentsFromClaudeCode()
    expect(r2.added).toEqual([])
    expect(r2.alreadyPresent).toEqual(['a'])
  })
})
