// @vitest-environment jsdom
//
// 建 VM 向导第 ④ 步:Selena 只给一条命令,人在自己的终端里登录,回来点检查。
// 守三件事:显示和复制的是主进程给的原样那条;主按钮只查状态;没拿到命令时说清手工怎么做。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Harness } from '../../shared/api'
import type { ProvisionResult } from '../../shared/api/harness'
import type { NodeVersionReport, UpstreamReport } from '../../shared/harness-version'

const VM: Harness = {
  id: 'colima',
  name: 'Colima 执行节点',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'default', localPort: 60790 }
}
const CMD = `ssh -tt -F '/Users/u/.colima/ssh_config' colima 'claude auth login --claudeai'`

const commandFn = vi.fn(async (_id: string): Promise<string> => CMD)
const statusFn = vi.fn(async (_id: string): Promise<ProvisionResult> => ({
  ok: false,
  command: 'claude auth status',
  output: '',
  authStatus: { loggedIn: false, authMethod: 'none' }
}))
const writeText = vi.fn()

const api = {
  platform: 'darwin',
  clipboard: { writeText },
  harness: {
    list: vi.fn(async () => [VM]),
    caps: vi.fn(async () => (await import('./harness-caps')).DEFAULT_HARNESS_CAPS),
    provisionAuthCommand: commandFn,
    provisionAuthStatus: statusFn,
    onProvisionLog: () => () => {},
    versionCheck: vi.fn(async (): Promise<NodeVersionReport> => ({
      harnessId: 'colima',
      verdict: { kind: 'unknown', why: '' },
      node: null,
      control: '0',
      binWarning: null
    })),
    versionUpstream: vi.fn(async (): Promise<UpstreamReport> => ({
      harnessId: 'colima',
      verdict: { kind: 'unknown', why: '' },
      upstream: { latest: null, registry: '', error: null }
    }))
  },
  project: { list: vi.fn(async () => ({ projects: [], currentProjectId: '' })) },
  model: { status: vi.fn(async () => ({ config: (await import('../../shared/model-config')).DEFAULT_MODEL_CONFIG })) },
  account: { list: vi.fn(async () => []) },
  mcp: { list: vi.fn(async () => []) },
  auth: { claudeHomePlan: vi.fn(async () => null) }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const { HarnessSettings } = await import('./harness-settings')

let host: HTMLDivElement
let root: Root

const settle = (): Promise<void> =>
  act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })

async function press(text: string): Promise<void> {
  const b = [...host.querySelectorAll('button')].find((x) => x.textContent?.trim() === text)
  expect(b, `没有「${text}」这颗按钮`).toBeTruthy()
  act(() => (b as HTMLButtonElement).click())
  await settle()
}

async function openWizard(): Promise<void> {
  act(() => root.render(<HarnessSettings />))
  await settle()
  await press('编辑')
  await press('打开向导')
}

beforeEach(() => {
  commandFn.mockClear()
  statusFn.mockClear()
  writeText.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('建 VM 向导 · 第 ④ 步登录', () => {
  it('显示和复制的都是主进程给的那条命令', async () => {
    await openWizard()
    expect(commandFn).toHaveBeenCalledWith('colima')
    expect(host.querySelector('[data-vm-login-command]')?.textContent).toBe(CMD)
    await press('复制命令')
    expect(writeText).toHaveBeenCalledExactlyOnceWith(CMD)
    expect(statusFn).not.toHaveBeenCalled()
  })

  it('主按钮只查登录状态,没登上就照说', async () => {
    await openWizard()
    await press('我已登录,检查一下')
    expect(statusFn).toHaveBeenCalledExactlyOnceWith('colima')
    expect(host.textContent).toContain('还是没登上')
  })

  it.each([
    ['给了空串', async () => ''],
    ['问主进程失败', async () => Promise.reject(new Error('x'))]
  ])('%s:不留空命令框,给手工做法', async (_n, impl) => {
    commandFn.mockImplementationOnce(impl)
    await openWizard()
    expect(host.querySelector('[data-vm-login-command]')).toBeNull()
    expect(host.textContent).toContain('claude auth login --claudeai')
  })
})
