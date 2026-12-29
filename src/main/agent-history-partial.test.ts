// 历史侧栏那份列表:本机几家引擎里有一家没读到时,Claude 的照给,并把漏了哪家带出去(`partial`)。
//
// 合并本身在 session-repo.test.ts 里测;这里只钉「漏掉的那句话有没有一路带到界面」——
// 丢了它,一份不全的列表和一份完整的列表在屏幕上长得一模一样。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalSessionStore } from './session-store'

const S = vi.hoisted(() => ({ dir: '' }))
S.dir = mkdtempSync(join(tmpdir(), 'selena-history-partial-'))
vi.mock('electron', () => {
  const noop = (): void => undefined
  return {
    app: {
      getPath: () => S.dir,
      getAppPath: () => S.dir,
      getVersion: () => '0.0.0-test',
      getName: () => 'selena',
      isPackaged: false,
      isReady: () => true,
      on: noop,
      once: noop
    },
    ipcMain: { on: noop, handle: noop, removeHandler: noop },
    BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
    webContents: { getAllWebContents: () => [], fromId: () => null },
    safeStorage: { isEncryptionAvailable: () => false }
  }
})
vi.mock('./projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./projects')>()),
  remoteHarnessForPath: () => null
}))
let claudeRows: Promise<unknown[]> = Promise.resolve([])
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  listSessions: () => claudeRows
}))

const { listProjectSessions } = await import('./agent')
const { __resetLocalSessionStoresForTest, registerLocalSessionStore } = await import('./session-store')

const codex = (list: LocalSessionStore['list']): LocalSessionStore =>
  ({ runtime: 'codex', owns: () => false, list }) as Partial<LocalSessionStore> as LocalSessionStore

afterEach(() => __resetLocalSessionStoresForTest())
afterAll(() => rmSync(S.dir, { recursive: true, force: true }))

describe('listProjectSessions', () => {
  it('★ Codex 读不到:Claude 的照给,partial 说清漏了哪家;不算 error', async () => {
    claudeRows = Promise.resolve([{ sessionId: 'c-1', lastModified: 9, summary: '标题' }])
    registerLocalSessionStore(codex(() => Promise.reject(new Error('codex 起不来'))))
    const r = await listProjectSessions(S.dir)
    expect(r.sessions.map((s) => s.id)).toEqual(['c-1'])
    expect(r.partial).toBe('Codex 的对话没读到:codex 起不来')
    expect(r.error).toBeUndefined()
  })

  it('都读到了 ⇒ 没有 partial 这一格', async () => {
    claudeRows = Promise.resolve([{ sessionId: 'c-1', lastModified: 9 }])
    registerLocalSessionStore(codex(async () => [{ sessionId: 'x-1', lastModified: 10 }]))
    const r = await listProjectSessions(S.dir)
    expect(r.sessions.map((s) => s.id)).toEqual(['x-1', 'c-1'])
    expect(r).not.toHaveProperty('partial')
  })

  it('★ Claude 自己读不到 ⇒ 空列表带 error,不拿 Codex 那几条顶上', async () => {
    claudeRows = Promise.reject(new Error('目录读不了'))
    registerLocalSessionStore(codex(async () => [{ sessionId: 'x-1', lastModified: 10 }]))
    const r = await listProjectSessions(S.dir)
    expect(r.sessions).toEqual([])
    expect(r.error).toBeTruthy()
  })
})
