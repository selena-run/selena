// @vitest-environment jsdom
//
// 插件登记的账号接入方式(account.provider)在渲染层的两处:
//   ① 网关账号卡片的「接入方式」下拉 —— 没有插件登记、也没选过就整行不出现;选了写 `account.update({provider})`;
//      选了但插件没在跑 ⇒ 下拉里单列「插件没在跑」那一条、说明变成警告色,不悄悄显示成「内置」。
//   ② 登录框:核心只给一条命令(带 Selena 的 CLAUDE_CONFIG_DIR)让人去自己的终端跑,能复制;
//      插件登录入口点了走 `account.providerLogin(key)`,成功顺手再检测一次,失败把话显示出来。
// 同 model-settings.test.tsx:文件级 jsdom,不引 @testing-library,桥在 import 之前立好。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Account, AccountProviderView } from '../../shared/account'

let providers: AccountProviderView[] = []
let providersChanged: (() => void) | null = null
const api = {
  platform: 'darwin',
  account: {
    update: vi.fn(async (_id: string, _p: unknown) => ({ ok: true })),
    tokenStatus: vi.fn(async () => ({ hasToken: true, secureStorage: true })),
    refreshUsage: vi.fn(async () => ({ ok: false, error: 'x' })),
    providers: vi.fn(async () => providers),
    onProvidersChanged: vi.fn((cb: () => void) => {
      providersChanged = cb
      return () => (providersChanged = null)
    }),
    providerLogin: vi.fn(async (_key: string): Promise<{ ok: true; message?: string } | { ok: false; error: string }> => ({ ok: true }))
  },
  auth: { loginCommand: vi.fn(async () => "CLAUDE_CONFIG_DIR='/u/Selena/claude-home' '/app/claude' auth login") },
  clipboard: { readText: vi.fn(async () => ''), writeText: vi.fn() },
  terminal: { write: vi.fn() }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { AccountCard } = await import('./account-card')
const { LoginModal } = await import('./overlays')

const GW: Account = { id: 'gw', name: '网关', short: '网关', protocol: 'anthropic', kind: 'gateway', baseUrl: 'https://gw', models: {} }
const P = (over: Partial<AccountProviderView> = {}): AccountProviderView => ({
  key: 'acme/lite',
  plugin: 'acme',
  owner: 'Acme',
  label: 'Acme 网关',
  kind: 'gateway',
  catalog: true,
  usage: true,
  ...over
})

let host: HTMLDivElement
let root: Root
const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve()
  })
}

async function mountCard(a: Account): Promise<void> {
  await act(async () => {
    root.render(<AccountCard account={a} onChanged={() => {}} liveModels={{}} ensureLiveModels={() => {}} />)
  })
  await flush()
  const edit = [...host.querySelectorAll('button')].find((b) => b.textContent === '编辑')!
  await act(async () => edit.click())
  await flush()
}
const select = (): HTMLSelectElement | null => host.querySelector('select[data-account-provider]')

beforeEach(() => {
  providers = []
  providersChanged = null
  vi.clearAllMocks()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('网关账号卡片:接入方式', () => {
  it('没有插件登记、也没选过 ⇒ 整行不出现', async () => {
    await mountCard(GW)
    expect(select()).toBeNull()
  })

  it('只列网关档;选了写 provider,改回内置写 null', async () => {
    providers = [P(), P({ key: 'acme/sub', label: '订阅档', kind: 'subscription' })]
    await mountCard(GW)
    const s = select()!
    expect([...s.options].map((o) => o.value)).toEqual(['', 'acme/lite'])
    await act(async () => {
      s.value = 'acme/lite'
      s.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(api.account.update).toHaveBeenLastCalledWith('gw', { provider: 'acme/lite' })
    await act(async () => {
      s.value = ''
      s.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(api.account.update).toHaveBeenLastCalledWith('gw', { provider: null })
  })

  it('★ 选了但插件没在跑 ⇒ 单列「插件没在跑」、警告色;插件回来了(广播)⇒ 变回正常', async () => {
    await mountCard({ ...GW, provider: 'acme/lite' })
    const s = select()!
    expect(s.value).toBe('acme/lite')
    expect(s.selectedOptions[0].textContent).toContain('插件没在跑')
    expect(host.querySelector('.settings__hint--bad')?.textContent).toContain('不会回落到内置')
    providers = [P()]
    await act(async () => providersChanged!())
    await flush()
    expect(select()!.selectedOptions[0].textContent).toContain('Acme 网关')
    expect(host.querySelector('.settings__hint--bad')).toBeNull()
  })

  it('订阅账号不出现这一行', async () => {
    providers = [P()]
    await mountCard({ ...GW, id: 's', kind: 'subscription', baseUrl: undefined })
    expect(select()).toBeNull()
  })
})

// 内置接入方式不查用量:画一颗点了只会报错的「刷新用量」不如不画,挂载时也不白打一次。
describe('网关账号卡片:本月用量画不画', () => {
  const usageButton = (): HTMLButtonElement | undefined => [...host.querySelectorAll('button')].find((b) => b.textContent === '刷新用量')

  it('★ 内置 ⇒ 不画「刷新用量」,挂载时也不自动刷(哪怕有插件登记着)', async () => {
    providers = [P()]
    await mountCard(GW)
    expect(select()).not.toBeNull()
    expect(usageButton()).toBeUndefined()
    expect(api.account.refreshUsage).not.toHaveBeenCalled()
  })

  it('★ 选了提供用量的插件 ⇒ 画按钮,挂载时刷一次', async () => {
    providers = [P()]
    await mountCard({ ...GW, provider: 'acme/lite' })
    expect(usageButton()).toBeDefined()
    expect(api.account.refreshUsage).toHaveBeenCalledWith('gw')
  })

  it('选了不提供用量的插件 ⇒ 不画', async () => {
    providers = [P({ usage: false })]
    await mountCard({ ...GW, provider: 'acme/lite' })
    expect(usageButton()).toBeUndefined()
  })

  it('选了但插件没在跑 ⇒ 照画(点了会说「没在跑」)', async () => {
    await mountCard({ ...GW, provider: 'acme/lite' })
    expect(usageButton()).toBeDefined()
  })
})

describe('登录框', () => {
  async function mountLogin(onRecheck = vi.fn()): Promise<typeof onRecheck> {
    await act(async () => {
      root.render(<LoginModal loginChecking={false} onRecheck={onRecheck} onClose={() => {}} />)
    })
    await flush()
    return onRecheck
  }

  it('★ 显示主进程给的那条命令(不是渲染层自己拼的裸 claude auth login),复制的就是它', async () => {
    await mountLogin()
    const cmd = "CLAUDE_CONFIG_DIR='/u/Selena/claude-home' '/app/claude' auth login"
    expect(host.querySelector('[data-login-command]')?.textContent).toBe(cmd)
    const copy = host.querySelector<HTMLButtonElement>('[data-login-copy]')!
    expect(copy.disabled).toBe(false)
    await act(async () => copy.click())
    expect(api.clipboard.writeText).toHaveBeenCalledWith(cmd)
    expect(copy.textContent).toBe('已复制')
  })

  it('问不到命令 ⇒ 显示裸命令但不让复制,并说明登的可能是另一份', async () => {
    api.auth.loginCommand.mockRejectedValueOnce(new Error('x'))
    await mountLogin()
    expect(host.querySelector('[data-login-command]')?.textContent).toBe('claude auth login')
    expect(host.querySelector<HTMLButtonElement>('[data-login-copy]')!.disabled).toBe(true)
    expect(host.textContent).toContain('另一份配置')
  })

  it('核心自己不起终端:没有插件时,框里没有任何终端 / 粘贴入口', async () => {
    await mountLogin()
    expect(host.querySelector('.loginterm')).toBeNull()
    expect(host.querySelector('[data-login-paste]')).toBeNull()
    expect(api.terminal.write).not.toHaveBeenCalled()
  })

  it('没有登录入口 ⇒ 不出现', async () => {
    providers = [P()]
    await mountLogin()
    expect(host.querySelector('[data-plugin-logins]')).toBeNull()
  })

  it('★ 点了交给插件;成功再检测一次,失败把话显示出来', async () => {
    providers = [P({ key: 'acme/term', kind: 'subscription', catalog: false, usage: false, login: { label: '终端登录' } })]
    const onRecheck = await mountLogin()
    const btn = host.querySelector<HTMLButtonElement>('[data-plugin-login="acme/term"]')!
    expect(btn.textContent).toBe('终端登录')
    await act(async () => btn.click())
    await flush()
    expect(api.account.providerLogin).toHaveBeenCalledWith('acme/term')
    expect(onRecheck).toHaveBeenCalledTimes(1)
    api.account.providerLogin.mockResolvedValueOnce({ ok: false, error: '插件「Acme」的登录没办成:用户关了' })
    await act(async () => btn.click())
    await flush()
    expect(onRecheck).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('用户关了')
  })
})
