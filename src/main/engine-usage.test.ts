import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineUsageReading } from '../shared/agent'
import type { Harness } from '../shared/harness'

// 标题栏那颗用量条按项目问:项目在哪台机器上、用哪个账号,就问那一份。项目表 / 引擎表 / 账号表都走真的,
// 只假了最后真去问的那两头(本机 codex 进程、节点)。

const userData = mkdtempSync(join(tmpdir(), 'selena-engine-usage-'))
const home = join(userData, 'home')
mkdirSync(home)
vi.mock('electron', () => ({
  app: { getPath: (k: string) => (k === 'home' ? home : userData), getAppPath: () => process.cwd() },
  dialog: {},
  ipcMain: { handle: () => {} },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))

const { harnessRecord, createHarness } = await import('./harness-store')
vi.mock('./harness/registry', () => ({ forgetHarnessRuntime: () => {}, getHarness: (id: string) => harnessRecord(id) }))

const READING: EngineUsageReading = { account: 'codex:x', usage: null, at: 0, vouchers: null }
const DAYS = [{ date: '2026-12-23', tokens: 7 }]
/** 问了哪一头、哪条记录、哪个账号。 */
const asked: string[] = []
/** 本机那头怎么答;给了就用它(出错 / 一直不回)。 */
let localAnswer: ((signal: AbortSignal) => Promise<never>) | null = null
let remoteAnswer: (() => Promise<never>) | null = null
vi.mock('./harness/codex-local', () => {
  const local = <T>(what: string, value: T) => async (h: Harness, signal: AbortSignal): Promise<T> => {
    asked.push(`本机 ${what} ${h.id} ${h.layer?.accountId ?? ''}`)
    return localAnswer ? localAnswer(signal) : value
  }
  return { codexEngineUsage: local('额度', READING), codexEngineDailyUsage: local('按天', DAYS) }
})
vi.mock('./harness/remote-engine', () => {
  const remote = <T>(what: string, value: T) => async (h: Harness, accountId: string): Promise<T> => {
    asked.push(`远程 ${what} ${h.id} ${accountId}`)
    return remoteAnswer ? remoteAnswer() : value
  }
  return { remoteEngineUsage: remote('额度', READING), remoteEngineDailyUsage: remote('按天', DAYS) }
})

const { projectEngineDailyUsage, projectEngineUsage } = await import('./engine-usage')
const { addRemoteProject, createManagedProject, setProjectHarness, setProjectLayer } = await import('./projects')
const { createAccount } = await import('./account-store')
const { nodeForProject } = await import('./model-config')
const { __resetSwallowForTest } = await import('./swallow')

let onMac = ''
let onVm = ''
let claudeHere = ''
let claudeOnVm = ''

beforeAll(async () => {
  const transport = { kind: 'colima', profile: 'dev', localPort: 60123 }
  for (const h of [
    { id: 'cx', name: 'Codex', runtime: 'codex', location: 'local' },
    { id: 'vm-cx', name: 'VM · Codex', runtime: 'codex', location: 'remote', transport },
    { id: 'vm-cc', name: 'VM', runtime: 'claude-code', location: 'remote', transport }
  ]) {
    const r = createHarness(h)
    if (!r.ok) throw new Error(r.error)
  }
  for (const id of ['key-a', 'key-b']) expect(createAccount({ id, name: id, protocol: 'openai', kind: 'gateway' }).ok).toBe(true)
  onMac = createManagedProject('a').id
  expect((await setProjectHarness(onMac, 'cx', undefined, { confirmMigration: true })).projects).toBeTruthy()
  onVm = addRemoteProject('/home/x/work/app', 'vm-cx')!.id
  claudeHere = createManagedProject('b').id
  claudeOnVm = addRemoteProject('/home/x/work/other', 'vm-cc')!.id
  // 两个项目各钉各的账号:问的时候拿错项目 / 拿全局默认都看得出来。
  setProjectLayer(onMac, { accountId: 'key-a' })
  setProjectLayer(onVm, { accountId: 'key-b' })
})
beforeEach(() => {
  asked.length = 0
  localAnswer = null
  remoteAnswer = null
  __resetSwallowForTest()
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('项目自己的引擎额度', () => {
  it('★★ 项目在本机 ⇒ 问本机的 codex,在 VM 上 ⇒ 问那台;账号都是这个项目钉的那个', async () => {
    expect(await projectEngineUsage(onMac)).toEqual(READING)
    expect(await projectEngineDailyUsage(onMac)).toEqual(DAYS)
    expect(await projectEngineUsage(onVm)).toEqual(READING)
    expect(await projectEngineDailyUsage(onVm)).toEqual(DAYS)
    // 本机那台的 id 带着账号,和这个项目真跑时用的是同一个进程。
    const mac = nodeForProject(harnessRecord('cx')!, onMac).id
    expect(asked).toEqual([`本机 额度 ${mac} key-a`, `本机 按天 ${mac} key-a`, '远程 额度 vm-cx key-b', '远程 按天 vm-cx key-b'])
  })

  it('★ Claude 的项目(本机 / VM 上)、不存在的项目、没说是哪个 ⇒ null,两头都不问', async () => {
    for (const id of [claudeHere, claudeOnVm, 'gone', '', undefined, 42, null]) {
      expect(await projectEngineUsage(id)).toBeNull()
      expect(await projectEngineDailyUsage(id)).toBeNull()
    }
    expect(asked).toEqual([])
  })

  it('★ 问的那头出错 ⇒ 回 null 不抛,日志里留一句', async () => {
    localAnswer = remoteAnswer = () => Promise.reject(new Error('codex 起不来'))
    for (const id of [onMac, onVm]) {
      expect(await projectEngineUsage(id)).toBeNull()
      expect(await projectEngineDailyUsage(id)).toBeNull()
    }
    expect(asked).toHaveLength(4)
    expect(console.warn).toHaveBeenCalled()
  })

  it('★ 本机 codex 一直不回 ⇒ 4 秒掐掉,回 null(标题栏不能为它一直转)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let started = (): void => undefined
    const running = new Promise<void>((r) => (started = r))
    localAnswer = (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('掐了')))
        started()
      })
    let settled = false
    const got = projectEngineUsage(onMac).finally(() => (settled = true))
    await running
    await vi.advanceTimersByTimeAsync(3_900)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(settled).toBe(true)
    expect(await got).toBeNull()
  })
})
