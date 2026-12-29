// 项目目录还不是仓库的那一段:真 IPC + 真 git + 界面的 Host。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Host } from '../../renderer/src/magit/host'
import type { Ask, Deps } from '../../renderer/src/magit/model'
import { CH } from '../../shared/api/channels'

let dir = ''
const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>()
vi.mock('electron', () => ({
  app: { on: () => {}, getPath: () => tmpdir() }, shell: {},
  ipcMain: { handle: (ch: string, cb: (e: unknown, ...a: unknown[]) => unknown) => handlers.set(ch, cb), on: () => {} }
}))
vi.mock('../projects', () => ({
  listProjects: () => ({ projects: [] }), dirForRequest: () => dir, dirForProject: () => dir, idForRequest: () => 'p', currentProjectDir: () => dir, currentProjectId: () => 'p',
  remoteHarnessForPath: () => null, isRemoteProjectPath: () => false
}))
import { registerMagitHandlers } from './ipc'
registerMagitHandlers()

let h: Host, answer = (_o: { prompt: string; initial?: string }): string | null => null
const asked: string[] = [], said: string[] = []
const deps: Deps = {
  ask: ((a: unknown, at?: string) => handlers.get(CH.git.magit)!(null, a, at, 'p')) as Ask,
  readString: async (o) => { asked.push(o.prompt); return answer(o as { prompt: string; initial?: string }) },
  openFile: () => {}, walk: () => {}, quit: () => {}, copy: () => {}, browse: () => {}, message: (s) => { if (s) said.push(s) },
  home: async () => tmpdir(), load: () => null, save: () => {}
}
const until = async (f: () => boolean): Promise<void> => { await vi.waitFor(() => { if (!f()) throw new Error(`没等到。说过:${said.join(' / ')};问过:${asked.join(' / ')}`) }, 4000) }
const text = (): string => h.buf.view.rows.map((r) => r.text).join('\n')

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'selena-magit-none-')))
  writeFileSync(join(dir, 'a.txt'), 'hi\n')
  vi.stubEnv('GIT_CEILING_DIRECTORIES', tmpdir())
  asked.length = said.length = 0
  h = new Host(deps); h.loadLevels()
  await h.start()
})
afterEach(() => { h.dispose(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) })

it('I 预填的是项目目录;直接回车就在那儿建,然后进状态页', async () => {
  expect(text()).toContain('Not inside a Git repository')
  answer = (o) => { expect(o.initial).toBe(`${dir}/`); return o.initial! }
  h.key('I')
  await until(() => h.buf.kind === 'magit' && text().includes('Untracked files'))
  expect(existsSync(join(dir, '.git'))).toBe(true)
})

it('建在子目录里:打开的是子目录那个仓库', async () => {
  mkdirSync(join(dir, 'sub'))
  answer = () => join(dir, 'sub')
  h.key('I')
  await until(() => h.buf.kind === 'magit' && h.buf.root === join(dir, 'sub'))
  expect(existsSync(join(dir, '.git'))).toBe(false)
})

it('已经有 .git 的子目录要先问一句', async () => {
  mkdirSync(join(dir, 'sub', '.git'), { recursive: true })
  answer = () => join(dir, 'sub')
  h.key('I')
  await until(() => !!h.question || asked.some((p) => p.startsWith('Reinitialize')))
})

it('还不是仓库时,别的 git 一条都不跑', async () => {
  const run = await deps.ask({ k: 'run', argv: ['add', '-A'], o: {} })
  expect(run).toMatchObject({ done: { ok: false } })
  expect(await deps.ask({ k: 'read', argv: ['status'] })).toBeNull()
})
