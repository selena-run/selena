// 整条链路真跑:界面的 Host(按键 → 命令)+ 主进程的执行层 + 真 git。只有「画出来」和「问一句」是假的。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Host } from '../../renderer/src/magit/host'
import { ROW, type Ask, type Deps } from '../../renderer/src/magit/model'
import type { MagitAsk } from '../../shared/magit/wire'
import { finishEdit, pendingEdits, procLog, readable, readGit, repoIo, repoOf, runFs, runGit, type Repo } from './exec'
import { refCherries, renderBuffer } from './render'
import { fxEnv, makeFixture } from './testutil'

let dir = '', repo = '', r: Repo, h: Host, prefix = ''
const said: string[] = [], walked: string[] = [], opened: [string, number | undefined][] = [], asked: { prompt: string; choices: string[]; def?: string | null }[] = []
let answers: (string | null)[] = []
const store = new Map<string, unknown>()
const g = (...a: string[]): string => execFileSync('git', a, { cwd: repo, env: fxEnv(dir), encoding: 'utf8' }).trim()

const trash = { trash: async (p: string): Promise<boolean> => { rmSync(p, { recursive: true }); return true } }
/** 还没回来的请求。读画面不算 `busy`,`idle` 得自己数 —— 慢机器上一次读能超过它等的那 20ms。 */
let inflight = 0
const answer = async (a: MagitAsk): Promise<unknown> => {
  switch (a.k) {
    case 'where': return { root: repo, prefix }
    case 'read': return readGit(repo, a.argv, { ...(a.stdin === undefined ? {} : { stdin: a.stdin }), ...(a.okCodes ? { okCodes: a.okCodes } : {}) })
    case 'file': return readable(r, a.path) && existsSync(a.path) ? readFileSync(a.path, 'utf8') : null
    case 'list': return []
    case 'buffer': return renderBuffer(repoIo(repo), a.req, { procs: () => procLog(repo), repos: () => [] })
    case 'cherries': return refCherries(repoIo(repo), a.focus, a.ref)
    case 'kill': return false
    case 'run': return runGit(r, a.argv, a.o)
    case 'edit': return finishEdit(repo, a.id, a.text)
    case 'edits': return pendingEdits(repo)
    case 'fs': return runFs(r, a.op, trash)
  }
}
const ask = (async (a: MagitAsk) => { inflight++; try { return await answer(a) } finally { inflight-- } }) as Ask
const deps: Deps = {
  ask,
  readString: async (o) => {
    asked.push({ prompt: o.prompt, choices: [...(o.candidates ?? [])], def: o.def })
    return answers.length ? answers.shift()! : null
  },
  openFile: (p, line) => { opened.push([p, line]) }, walk: (s) => { walked.push(s) },
  quit: () => {}, copy: () => {}, browse: () => {}, message: (s) => { if (s) said.push(s) },
  home: async () => dir, load: <T,>(k: string) => (store.get(k) as T | undefined) ?? null, save: (k, v) => { store.set(k, v) }
}

/** 忙完为止:没有命令占着、没有 git 在跑,而且画面不再变。 */
async function idle(): Promise<void> {
  for (let still = 0, seen = -1, n = 0; still < 4; n++) {
    if (n > 1500) throw new Error('一直没忙完')
    await new Promise((ok) => setTimeout(ok, 5))
    const waiting = !!h.question || h.buf.kind === 'edit' || h.buf.kind === 'todo'
    if (((!h.busy && !h.running.size && !inflight) || waiting) && h.version === seen) still++
    else { still = 0; seen = h.version }
  }
}
async function keys(...ks: string[]): Promise<void> { for (const k of ks) { h.key(k); await idle() } }
const row = (text: string): number => { const i = h.buf.view.rows.findIndex((x) => x.text.includes(text)); if (i < 0) throw new Error(`没有「${text}」:\n${h.buf.view.rows.map((x) => x.text).join('\n')}`); return i }
const at = async (text: string): Promise<void> => { h.click(h.sel, row(text), 0); await idle() }
async function open(): Promise<void> { h = new Host(deps); h.loadLevels(); await h.start(); await idle() }

beforeAll(() => { for (const [k, v] of Object.entries({ GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' })) vi.stubEnv(k, v) })
beforeEach(async () => {
  dir = realpathSync(makeFixture().dir); repo = join(dir, 'r'); prefix = ''
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(dir, 'gitconfig'))
  r = (await repoOf(repo))!
  said.length = walked.length = opened.length = asked.length = 0; answers = []; store.clear()
  await open()
})
afterEach(() => { h.dispose(); rmSync(dirname(dir), { recursive: true, force: true }) })
afterAll(() => vi.unstubAllEnvs())

describe('状态页', () => {
  it('s / u 只动光标下的那份文件', async () => {
    await at('b.js'); await keys('s')
    expect(g('diff', '--cached', '--name-only')).toContain('b.js')
    expect(g('diff', '--name-only')).toContain('a.txt')
    await at('b.js'); await keys('u')
    expect(g('diff', '--cached', '--name-only')).not.toContain('b.js')
  })
  it('k 先问,答 n 什么都不动,答 y 才丢', async () => {
    await at('b.js'); await keys('k')
    expect(h.question).toMatchObject({ kind: 'yn' })
    await keys('n')
    expect(g('diff', '--name-only')).toContain('b.js')
    await at('b.js'); await keys('k', 'y')
    expect(g('diff', '--name-only')).not.toContain('b.js')
  })
  it('RET 开项目里的那份文件;项目是仓库的子目录时递出去的是项目相对路径', async () => {
    writeFileSync(join(repo, 'dir/d.txt'), 'changed\n')
    prefix = 'dir/'
    h.dispose(); await open()
    await at('dir/d.txt'); await keys('RET')
    expect(opened.map((x) => x[0])).toEqual(['d.txt'])
    // 项目外的那份不能当成项目里同名的打开。
    await at('a.txt'); await keys('RET')
    expect(opened).toHaveLength(1)
    expect(h.buf.title).toBe('a.txt')
  })
  it('收起来再打开:按 q 走的回状态页、光标和折叠原样;点到外面走的,几个窗口还在', async () => {
    await at('Unstaged changes'); await keys('TAB')
    const was = [...h.buf.view.rows.map((r) => r.text)], p = h.buf.p
    await keys('q'); h.detach()
    await h.start(); await idle()
    expect(h.buf.view.rows.map((r) => r.text)).toEqual(was)
    expect(h.buf.p).toEqual(p)
    await keys('l', 'l'); await at('Second commit'); await keys('SPC', '?')
    expect(h.menu).not.toBeNull()
    h.detach()
    writeFileSync(join(repo, 'later.txt'), 'x\n')
    await h.start(); await idle()
    expect(h.menu).toBeNull()
    expect(h.panes.map((x) => x.buf.req.mode)).toEqual(['log', 'revision'])
    await keys('q')
    expect(h.buf.view.rows.map((r) => r.text).join('\n')).toContain('Untracked files (3)')
  })
})

describe('菜单', () => {
  it('`-n` 这种两字符的参数键分两下按', async () => {
    // 默认带着 -n256:第一下是去掉,再按才问新的。
    await keys('l', '-', 'n', '-')
    expect(h.menu).toMatchObject({ name: 'magit-log', seq: '-' })
    answers = ['5']
    await keys('n')
    expect(asked.at(-1)?.prompt).toBe('-n')
    await keys('l')
    expect(h.menu).toBeNull()
    expect(h.buf.req).toMatchObject({ mode: 'log' })
    expect(h.buf.req.args).toContain('-n5')
  })
  it('变量读得到真值,不是一律 unset', async () => {
    answers = ['main']
    await keys('b', 'C')
    expect(h.menu?.name).toBe('magit-branch-configure')
    expect(h.menu?.f.local.get('branch.main.merge')).toEqual(['refs/heads/main'])
  })
  it('C-g 一次退一级', async () => {
    await keys('h', 'c')
    expect(h.menus.map((m) => m.name)).toEqual(['magit-dispatch', 'magit-commit'])
    h.cancel(); expect(h.menus).toHaveLength(1)
    h.cancel(); expect(h.menus).toHaveLength(0)
    // 子菜单里真做了一件事,就整串关掉。
    await keys('h', 'l', 'l')
    expect(h.menus).toHaveLength(0)
    expect(h.buf.req.mode).toBe('log')
  })
})

describe('写字', () => {
  it('C-x 自己的照旧自己办;表里没有的整串交回 Selena,自己不说 undefined', async () => {
    await keys('C-x', '2')
    expect(h.panes).toHaveLength(2)
    await keys('C-x', 'o', 'C-x', '1')
    expect([h.panes.length, walked]).toEqual([1, []])
    said.length = 0
    await keys('C-x', 'C-f', 'C-u', 'C-x', 'C-x', 'C-x', 'S')
    expect(walked).toEqual(['ctrl+x ctrl+f', 'ctrl+x shift+s']) // C-x C-x 是它自己的
    expect(said.filter((s) => s.includes('undefined'))).toEqual([])
    // 别的几个前缀根也一样:⌃C c 收待办、⌃H l 看按过的键,在这儿照样按得动。
    await keys('C-c', 'c', 'C-h', 'l')
    expect(walked.slice(2)).toEqual(['ctrl+c c', 'ctrl+h l'])
  })

  it('C-x C-h 列的是这一屏自己的键位表,不交出去;C-x C-g 只退前缀', async () => {
    await keys('C-x', 'C-h')
    expect(walked).toEqual([])
    expect(h.buf.title).toBe('*Help*')
    await keys('q'); await at('a.txt'); await keys('C-x', '4', 'C-h')
    expect([walked, said.at(-1)]).toEqual([[], 'C-x 4 C-h is undefined'])
    await keys('C-x', 'C-g')
    expect([h.seq, walked, h.buf.req.mode]).toEqual(['', [], 'status'])
  })

  it('菜单开着时 C-x 归菜单;写提交说明时 C-x C-f 也交得出去', async () => {
    await at('Unstaged'); await keys('s', 'c')
    await keys('C-x', 'z')
    expect(walked).toEqual([])
    await keys('C-g', 'C-g')
    await keys('c', 'c')
    expect(h.buf.kind).toBe('edit')
    await keys('C-x', 'C-f')
    expect(walked).toEqual(['ctrl+x ctrl+f'])
    expect(h.buf.kind).toBe('edit')
  })

  it('c c 写完提交;取消只说一句 Canceled by user,提交没有发生', async () => {
    await keys('c', 'c')
    expect(h.buf.kind).toBe('edit')
    const head = g('rev-parse', 'HEAD')
    await keys('C-c', 'C-k')
    expect(g('rev-parse', 'HEAD')).toBe(head)
    expect(said.at(-1)).toBe('Canceled by user')
    expect(h.buf.view.rows.some((x) => x.text.includes('GitError'))).toBe(false)
    await keys('c', 'c')
    h.wrote(h.buf, 'from host\n', [9, 9])
    await keys('C-c', 'C-c')
    expect(g('log', '-1', '--format=%s')).toBe('from host')
  })
  it('变基清单里按 x 不放行', async () => {
    g('stash', '-q'); await keys('l', 'l'); await at('Second commit'); await keys('r', 'i')
    expect(h.question?.prompt).toMatch(/already been published to origin\/main/)
    await keys('y')
    expect(h.question?.prompt).toMatch(/merge in rebase range/)
    await keys('c')
    expect(h.buf.kind).toBe('todo')
    await keys('x')
    expect(said.at(-1)).toMatch(/disabled in Selena/)
    await keys('C-c', 'C-k')
    expect(existsSync(join(repo, '.git/rebase-merge'))).toBe(false)
  })
})

describe('别的屏', () => {
  it('blame 里换成不带标题的样式,RET 仍直接开光标那一块的提交', async () => {
    await keys('l', 'l'); await at('Second commit'); await keys('RET')
    if (h.buf.req.mode !== 'revision') await keys('C-x', 'o')
    await at('@@'); await keys('n', 'RET')
    expect(h.buf.req.mode).toBe('blob')
    await keys('b', 'c', 'c')
    expect(h.buf).toMatchObject({ req: { mode: 'blame' }, style: 2 })
    h.click(h.sel, h.buf.view.rows.length - 1, 0); asked.length = 0
    await keys('RET')
    expect(asked).toEqual([])
    expect(h.buf.req).toMatchObject({ mode: 'revision', revs: [expect.stringMatching(new RegExp(`^${g('rev-parse', '--short', 'main^^').slice(0, 7)}`))] })
  })
  it('C-v / M-v 翻到头停在哪儿:和真 emacs 40 行窗口里翻 109 行时一样', async () => {
    for (let i = 100; i < 220; i++) writeFileSync(join(repo, `u${i}.txt`), '')
    await keys('g'); await at('Untracked files')
    if (h.buf.view.rows.length < 109) await keys('TAB')
    const all = h.buf.view.rows
    expect(all.length).toBeGreaterThanOrEqual(109)
    all.length = 109
    const step = async (k: string, p = h.buf.p): Promise<number[]> => { h.buf.p = p; h.key(k); await idle(); return [h.buf.top / ROW + 1, h.buf.p.row + 1] }
    // 真 emacs 里量的:[首行, 光标行]。窗口多出来的大半行不算一行。
    h.sized(h.pane, 40 * ROW + 13); h.buf.top = 0
    expect(await step('C-v', { row: 10, col: 0 })).toEqual([39, 39])
    expect(await step('C-v')).toEqual([77, 77])
    said.length = 0
    expect(await step('C-v')).toEqual([77, 77])
    expect(said.at(-1)).toBe('End of buffer')
    expect(await step('M-v')).toEqual([39, 77])
    expect(await step('M-v')).toEqual([1, 40])
    expect(await step('M-v')).toEqual([1, 40])
    expect(said.at(-1)).toBe('Beginning of buffer')
  })
  it('同一个文件在两段里各出现一次时,候选只列一次', async () => {
    writeFileSync(join(repo, 'local.txt'), 'again\n'); await keys('g', 'S')
    if (h.question) await keys('n')
    await at('Unstaged changes'); h.invoke('magit-stage-files', null); await idle()
    const c = asked.at(-1)?.choices ?? []
    expect(c.length).toBeGreaterThan(0)
    expect(new Set(c).size).toBe(c.length)
  })
})
