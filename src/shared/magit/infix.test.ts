// 每张菜单里的每个参数 / 变量都真按一遍:要么改了菜单的值,要么发出的 git 全过得了白名单。
import { describe, expect, it } from 'vitest'
import type { BufferReq } from './buffer'
import { COMMANDS, opensMenu } from './commands'
import type { Ctx } from './ctx'
import { Quit, type Cx } from './cx'
import { press } from './infix'
import { argsOf, isInfix, parseValue, type MenuFacts } from './menu'
import { checkArgv, gitKind } from './policy'
import { MENUS } from './spec.gen'
import type { MenuGroup, MenuItem } from './spec-types'

const items = (menu: string): MenuItem[] => {
  const walk = (g: MenuGroup): MenuItem[] => [...(g.cols ?? []).flatMap(walk), ...(g.items ?? []).filter((i) => i !== null)]
  return MENUS[menu].groups.flatMap(walk)
}
const buf: BufferReq = { mode: 'status' }

function world(conf: Record<string, string[]>, answer: string | null, arg: number | null = null) {
  const cfgAll = (k: string): string[] => conf[k.toLowerCase()] ?? []
  const refs = new Map(['refs/heads/main', 'refs/heads/topic', 'refs/remotes/origin/main'].map((name) => [name, { name, oid: 'a'.repeat(40), sym: '' }]))
  const io = { root: '/r', read: async () => '', file: async () => null, list: async () => [] }
  const c: Ctx = { io, gitDir: '/r/.git', branch: 'main', head: 'a'.repeat(40), refs, cfg: (k) => cfgAll(k).at(-1) ?? null, cfgAll, remotes: ['origin'], abbrev: 7 }
  const local = new Map(Object.entries(conf))
  const f = { c, buf, scope: null, local, global: new Map(), has: new Set(), file: null } as unknown as MenuFacts
  const git: string[][] = [], asked: string[] = []
  const reply = async (p: string): Promise<string> => { asked.push(p); if (answer === null) throw new Quit(); return answer }
  const x = {
    c, io, arg, buf, at: [], cmd: '', read: reply, text: reply, path: reply,
    char: async (p: string, keys: string) => { asked.push(p); return keys[0] },
    git: async (a: string[]) => { git.push(a); return { ok: true, code: 0, out: '', err: '' } }
  } as unknown as Cx
  return { x, f, git, asked }
}

describe('按下菜单里的参数', () => {
  for (const menu of Object.keys(MENUS)) {
    const list = items(menu).filter(isInfix)
    if (list.length) it(menu, async () => {
      for (const it of list) {
        const w = world({}, '3')
        const v = await press(w.x, w.f, menu, parseValue(menu, []), it)
        for (const a of w.git) expect([it.c, a, checkArgv(a)]).toEqual([it.c, a, null])
        if (it.t === 'var') { expect([it.c, w.git.length > 0]).toEqual([it.c, true]); expect(w.git.every((a) => a[1] === '--tool-help' || gitKind(a) === 'write')).toBe(true) }
        else if (it.t === 'files') expect(v.files).toEqual(['3'])
        // 第一项是「不指定」的那几个,选它等于没设。
        else if (!w.asked[0]?.startsWith('[u]nspecified')) expect([it.c, v.on.has(it.a ?? '')]).toEqual([it.c, true])
      }
    })
  }
})

describe('细则', () => {
  const at = (menu: string, c: string): MenuItem => items(menu).find((i) => i.c === c)!
  it('有值再按就清掉,不问', async () => {
    const w = world({}, 'x')
    const v = await press(w.x, w.f, 'magit-log', parseValue('magit-log', ['--author=me']), at('magit-log', 'magit:--author'))
    expect([argsOf('magit-log', v, null, 9), w.asked]).toEqual([[], []])
  })
  it('空答案:一般当没给,-M 这类留下光秃秃的参数', async () => {
    const w = world({}, '')
    const author = await press(w.x, w.f, 'magit-log', parseValue('magit-log', []), at('magit-log', 'magit:--author'))
    const m = await press(w.x, w.f, 'magit-blame', parseValue('magit-blame', []), at('magit-blame', 'magit-blame:-M'))
    expect([argsOf('magit-log', author, null, 9), argsOf('magit-blame', m, null, 9)]).toEqual([[], ['-M']])
  })
  it('远端地址:先加新的再删旧的,旧的按正则转义', async () => {
    const w = world({ 'remote.origin.url': ['git@h.com:a/b.git'] }, 'https://h.com/c.git')
    await press(w.x, w.f, 'magit-remote', parseValue('magit-remote', []), at('magit-remote', 'magit-remote.<remote>.url'))
    expect(w.git).toEqual([['remote', 'set-url', '--add', 'origin', 'https://h.com/c.git'], ['remote', 'set-url', '--delete', 'origin', '^git@h\\.com:a/b\\.git$']])
  })
  it('单选变量转一圈回到不设', async () => {
    const press1 = async (cur?: string): Promise<string[][]> => {
      const w = world(cur ? { 'pull.rebase': [cur] } : {}, null)
      await press(w.x, w.f, 'magit-branch', parseValue('magit-branch', []), at('magit-branch', 'magit-pull.rebase'))
      return w.git
    }
    expect([await press1(), await press1('true'), await press1('false')]).toEqual([
      [['config', '--local', 'pull.rebase', 'true']], [['config', '--local', 'pull.rebase', 'false']], [['config', '--local', '--unset', 'pull.rebase']]])
  })
})

it('菜单里的每条动作都有人接', () => {
  // 编辑提交说明时插入的那些签名行归说明编辑器;`g`/`s`/`w` 改的是当前这一屏,`imenu` 和帮助归界面。
  const HOST = /^(git-commit-|transient-|imenu$|describe-mode$|magit-(log|diff)-refresh$)/
  const none = Object.keys(MENUS).flatMap((m) => items(m).filter((i) => !isInfix(i) && !HOST.test(i.c) && !(opensMenu(i.c, m, null) || COMMANDS[i.c])).map((i) => `${m} ${i.c}`))
  expect(none).toEqual([])
})
