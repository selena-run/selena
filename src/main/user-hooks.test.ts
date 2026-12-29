// 用户 hook 的存储层(userData/hooks.json)。可执行语义已经在 hook-shell.test.ts 钉死,
// 这里只管:CRUD、`event` 白名单校验、命令长度上限、磁盘脏数据不炸。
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
  __resetUserHooksForTest,
  listUserHooks,
  removeUserHook,
  syncHooksFromClaudeCode,
  userHooksForOptions,
  writeUserHook
} from './user-hooks'

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-user-hooks-'))
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true })
  fakeHome = mkdtempSync(join(tmpdir(), 'selena-user-hooks-home-'))
  // P4-2 接 createWriter 后 readAll() 有了持久内存缓存——不重置的话上一条用例的内存态
  // 会跨到这一条(userData 换了新目录,内存缓存却是模块级单例,不随之失效)。
  __resetUserHooksForTest()
})

/** 写一份 `~/.claude/settings.json`,`hooks` 是真实 Claude Code 的嵌套 event→matcher 组→命令表。 */
function writeCcSettings(hooks: unknown): void {
  const dir = join(fakeHome, '.claude')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks }))
}

describe('writeUserHook — 新建', () => {
  it('新建一条,列表读得到,自动分配 id', () => {
    expect(writeUserHook(null, 'PreToolUse', 'Bash', 'echo hi')).toEqual({ ok: true })
    const all = listUserHooks()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ event: 'PreToolUse', matcher: 'Bash', command: 'echo hi' })
    expect(typeof all[0].id).toBe('string')
    expect(all[0].id.length).toBeGreaterThan(0)
  })

  it('matcher 是可选的', () => {
    writeUserHook(null, 'PreToolUse', undefined, 'echo hi')
    expect(listUserHooks()[0].matcher).toBeUndefined()
  })

  it('event 不在 HOOK_EVENTS 白名单里 → 拒', () => {
    expect(writeUserHook(null, 'NotARealEvent', undefined, 'echo hi')).toEqual({ ok: false, reason: 'event' })
    expect(listUserHooks()).toEqual([])
  })

  it('命令为空 → 拒', () => {
    expect(writeUserHook(null, 'PreToolUse', undefined, '   ')).toEqual({ ok: false, reason: 'empty' })
  })

  it('命令超过长度上限 → 拒', () => {
    const long = 'x'.repeat(4001)
    expect(writeUserHook(null, 'PreToolUse', undefined, long)).toEqual({ ok: false, reason: 'too-long' })
  })

  it('命令刚好等于上限 → 允许', () => {
    const exact = 'x'.repeat(4000)
    expect(writeUserHook(null, 'PreToolUse', undefined, exact)).toEqual({ ok: true })
  })
})

describe('writeUserHook — 改写', () => {
  it('传已有 id 改写这一条,其余不动', () => {
    writeUserHook(null, 'PreToolUse', undefined, 'echo a')
    writeUserHook(null, 'PostToolUse', undefined, 'echo b')
    const id = listUserHooks().find((h) => h.command === 'echo a')!.id
    expect(writeUserHook(id, 'PreToolUse', 'Write', 'echo a2')).toEqual({ ok: true })
    const all = listUserHooks()
    expect(all).toHaveLength(2)
    expect(all.find((h) => h.id === id)).toMatchObject({ command: 'echo a2', matcher: 'Write' })
    expect(all.find((h) => h.command === 'echo b')).toBeTruthy()
  })

  it('传一个不存在的 id → 拒,不新建', () => {
    expect(writeUserHook('nope', 'PreToolUse', undefined, 'echo hi')).toEqual({ ok: false, reason: 'not-found' })
    expect(listUserHooks()).toEqual([])
  })
})

describe('removeUserHook', () => {
  it('删掉一条已有的', () => {
    writeUserHook(null, 'PreToolUse', undefined, 'echo a')
    const id = listUserHooks()[0].id
    expect(removeUserHook(id)).toEqual({ ok: true })
    expect(listUserHooks()).toEqual([])
  })

  it('删一个不存在的 id → false', () => {
    expect(removeUserHook('nope')).toEqual({ ok: false })
  })

  it('空 id → false', () => {
    expect(removeUserHook('')).toEqual({ ok: false })
  })
})

describe('磁盘脏数据 — 永不抛', () => {
  it('文件不存在 → 空表', () => {
    expect(listUserHooks()).toEqual([])
  })

  it('不是合法 JSON → 空表', () => {
    mkdirSync(userData, { recursive: true })
    writeFileSync(join(userData, 'hooks.json'), 'not json')
    expect(listUserHooks()).toEqual([])
  })

  it('不是数组 → 空表', () => {
    mkdirSync(userData, { recursive: true })
    writeFileSync(join(userData, 'hooks.json'), JSON.stringify({ a: 1 }))
    expect(listUserHooks()).toEqual([])
  })

  it('数组里混进一条坏记录(非法 event)时只丢那一条', () => {
    mkdirSync(userData, { recursive: true })
    writeFileSync(
      join(userData, 'hooks.json'),
      JSON.stringify([
        { id: 'good', event: 'PreToolUse', command: 'echo a' },
        { id: 'bad', event: 'NotReal', command: 'echo b' }
      ])
    )
    expect(listUserHooks()).toEqual([{ id: 'good', event: 'PreToolUse', matcher: undefined, command: 'echo a' }])
  })
})

describe('userHooksForOptions', () => {
  it('没有配置任何 hook 时给空对象(mergeHooks 的幺元)', () => {
    expect(userHooksForOptions()).toEqual({})
  })

  it('按 event 分组,能构造出真正的 HookCallback(委托 hook-shell.ts,这里只验证接线通了)', () => {
    writeUserHook(null, 'PreToolUse', undefined, 'echo hi')
    const built = userHooksForOptions()
    expect(built.PreToolUse).toHaveLength(1)
    expect(typeof built.PreToolUse?.[0].hooks[0]).toBe('function')
  })
})

// 落盘确实是纯 JSON 数组。
describe('落盘', () => {
  it('写在 userData/hooks.json 里', () => {
    writeUserHook(null, 'PreToolUse', undefined, 'echo a')
    flushAllStores() // createWriter 去抖——裸读磁盘前得先逼它落盘
    const raw = JSON.parse(readFileSync(join(userData, 'hooks.json'), 'utf8'))
    expect(Array.isArray(raw)).toBe(true)
    expect(raw[0]).toMatchObject({ event: 'PreToolUse', command: 'echo a' })
  })
})

describe('syncHooksFromClaudeCode — 「从 Claude Code 同步」', () => {
  it('★ 把嵌套 event→matcher 组→命令表拍平后收进来', () => {
    writeCcSettings({
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: 'echo post' }] }]
    })
    const r = syncHooksFromClaudeCode()
    expect(r).toEqual({ added: 2, alreadyPresent: 0 })
    const all = listUserHooks()
    expect(all).toHaveLength(2)
    expect(all).toContainEqual(expect.objectContaining({ event: 'PreToolUse', matcher: 'Bash', command: 'echo pre' }))
    expect(all).toContainEqual(expect.objectContaining({ event: 'PostToolUse', matcher: undefined, command: 'echo post' }))
  })

  it('非 command 类型(exec 形式)跳过', () => {
    writeCcSettings({ PreToolUse: [{ hooks: [{ type: 'exec', command: 'echo x' }] }] })
    expect(syncHooksFromClaudeCode()).toEqual({ added: 0, alreadyPresent: 0 })
  })

  it('event 不在白名单里的分组整组跳过', () => {
    writeCcSettings({ NotARealEvent: [{ hooks: [{ type: 'command', command: 'echo x' }] }] })
    expect(syncHooksFromClaudeCode()).toEqual({ added: 0, alreadyPresent: 0 })
  })

  it('event+matcher+command 完全相同的一条 → alreadyPresent,不重复加', () => {
    writeUserHook(null, 'PreToolUse', 'Bash', 'echo pre')
    writeCcSettings({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }] })
    const r = syncHooksFromClaudeCode()
    expect(r).toEqual({ added: 0, alreadyPresent: 1 })
    expect(listUserHooks()).toHaveLength(1)
  })

  it('命令文本不同(哪怕同 event/matcher)算新的一条,不覆盖旧的', () => {
    writeUserHook(null, 'PreToolUse', 'Bash', 'echo old')
    writeCcSettings({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo new' }] }] })
    const r = syncHooksFromClaudeCode()
    expect(r).toEqual({ added: 1, alreadyPresent: 0 })
    expect(listUserHooks().map((h) => h.command).sort()).toEqual(['echo new', 'echo old'])
  })

  it('~/.claude/settings.json 不存在 / 不是合法 JSON / 没有 hooks 字段 → 当没有可同步的,不抛', () => {
    expect(syncHooksFromClaudeCode()).toEqual({ added: 0, alreadyPresent: 0 })
    mkdirSync(join(fakeHome, '.claude'), { recursive: true })
    writeFileSync(join(fakeHome, '.claude', 'settings.json'), 'not json')
    expect(syncHooksFromClaudeCode()).toEqual({ added: 0, alreadyPresent: 0 })
    writeCcSettings(undefined)
    expect(syncHooksFromClaudeCode()).toEqual({ added: 0, alreadyPresent: 0 })
  })

  it('★ 幂等:点第二次不会把同一份再加一遍', () => {
    writeCcSettings({ PreToolUse: [{ hooks: [{ type: 'command', command: 'echo a' }] }] })
    syncHooksFromClaudeCode()
    const r2 = syncHooksFromClaudeCode()
    expect(r2).toEqual({ added: 0, alreadyPresent: 1 })
  })
})
