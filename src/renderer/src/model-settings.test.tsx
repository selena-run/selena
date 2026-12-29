// @vitest-environment jsdom
//
// 设置→模型→「各处用哪个模型」那张表:`accounts` 还没从 `account.list()` 回来的那一秒多,
// 不该把每一格渲染成「还没选模型」——那句话的 tooltip 是"不是跟随默认,是压根没配",
// 是一句要人动手去填的话,而那一秒里配置其实是好的(设计文档)。
//
// 这份测直接摆 `SlotBindingsSection`(不经 `ModelSettings` 那层 `account.list()` 异步),
// 用它自己的 `accounts` prop 摆出「还没加载」(`null`)和「加载完了、真的没有账号」(`[]`)
// 两种形状,守的是这两态不该长一个样:
//   ① accounts === null   → 账号格/模型格是骨架(`.is-skeleton`),没有 `.picker__btn`,
//                            更不能出现「还没选模型」这句要人动手的话。
//   ② accounts === []     → 骨架消失,回到真实渲染 —— `?`/「还没选模型」在这一态下是
//                            合法结论,不用变(也不该被这次改动误伤)。
//
// 跟着 harness-caps-matrix.test.tsx 的做法:文件级 jsdom,不引 @testing-library,
// 桥在 import 之前立好(动态 import 组件),vi.fn() 桩住这个组件自己会调的 window.api。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Account } from '../../shared/account'
import { DEFAULT_MODEL_CONFIG } from '../../shared/model-config'

const SUB: Account = {
  id: 'sub',
  name: '订阅账号',
  short: '订阅',
  protocol: 'anthropic',
  kind: 'subscription',
  models: {}
}

const api = {
  platform: 'darwin',
  slotBindings: {
    list: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    clear: vi.fn(async () => ({}))
  },
  model: { spend: vi.fn(async () => ({})), engineModels: vi.fn(async (): Promise<unknown> => null) },
  harness: { list: vi.fn(async () => []) },
  account: { update: vi.fn(async (_id: string, _patch: unknown) => ({ ok: true, account: SUB })) },
  plugins: { list: vi.fn(async (): Promise<unknown> => ({ plugins: [] })), onChanged: vi.fn((_cb: (s: unknown) => void) => () => {}) }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { SlotBindingsSection } = await import('./model-settings')
const { ModelPickerCell } = await import('./model-picker-cell')

let host: HTMLDivElement
let root: Root

async function mount(accounts: Account[] | null, globalAccountId = 'sub'): Promise<void> {
  await act(async () => {
    root.render(
      <SlotBindingsSection
        accounts={accounts}
        cfg={{ ...DEFAULT_MODEL_CONFIG, accountId: globalAccountId }}
        harnesses={[]}
        onAccountsChanged={() => {}}
        onHarnessesChanged={() => {}}
        liveModels={{}}
        ensureLiveModels={() => {}}
      />
    )
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('SlotBindingsSection · accounts 的加载态与「加载完了真没有」不是一回事', () => {
  it('accounts === null(还没加载完):渲染骨架,不冒出「还没选模型」这句要人动手的话', async () => {
    await mount(null)
    expect(host.querySelectorAll('.slot__acct-skel.is-skeleton').length).toBeGreaterThan(0)
    expect(host.querySelectorAll('.slot__model-skel.is-skeleton').length).toBeGreaterThan(0)
    // 骨架屏阶段压根不该有 picker 按钮——真按钮一出现就意味着在用"找不到账号"这条路径。
    expect(host.querySelectorAll('.slot .picker__btn').length).toBe(0)
    expect(host.textContent).not.toContain('还没选模型')
  })

  it('accounts === [](加载完了、真的一个账号都没有):骨架消失,`?`/「还没选模型」是合法结论', async () => {
    await mount([])
    expect(host.querySelectorAll('.slot__acct-skel').length).toBe(0)
    expect(host.querySelectorAll('.slot__model-skel').length).toBe(0)
    expect(host.querySelectorAll('.slot .picker__btn').length).toBeGreaterThan(0)
    // 这两句是"账号真的找不到"该有的真实态,这次改动不该把它们改软。
    expect(host.textContent).toContain('还没选模型')
    const acctBtn = host.querySelector('.slot__acct .picker__btn')
    expect(acctBtn?.textContent ?? '').toContain('?')
  })
})

// 空着的格子显示成什么,订阅档和网关档是两种说法(2026-11-07,AI-2 / Q3):
//   · 订阅 + 有兜底(七个小槽位)→「默认 · Haiku」,不挂橙色;
//   · 订阅 + 没兜底(对话 / 秘书)→「默认 · 跟随 Claude Code」,不挂橙色 —— CLI 自己的默认认得官方地址;
//   · 网关 + 空着 →「还没选模型」+ 橙色(`is-unset`)—— 网关不认"不指定",发出去大概率 400。
describe('SlotBindingsSection · 空着的格子:订阅跟随 / 兜底,网关才是"真没配"', () => {
  const cell = (name: string): { label: string; warn: boolean } => {
    const row = [...host.querySelectorAll('.slot')].find((r) => r.querySelector('.slot__name')?.textContent?.trim() === name)
    const btn = row?.querySelector('.slot__model .picker__btn')
    expect(btn, `找得到「${name}」那一格的模型按钮`).toBeTruthy()
    return { label: btn?.textContent?.trim() ?? '', warn: !!btn?.classList.contains('is-unset') }
  }

  it('订阅账号:对话 / 秘书写「跟随 Claude Code」,判断要不要回 / 判断告警写 Haiku,都不挂橙色', async () => {
    await mount([SUB])
    for (const n of ['对话', '助理']) {
      expect(cell(n).label).toContain('跟随 Claude Code')
      expect(cell(n).warn).toBe(false)
    }
    for (const n of ['判断要不要回', '判断告警关不关你']) {
      expect(cell(n).label).toContain('Haiku')
      expect(cell(n).warn).toBe(false)
    }
    expect(host.textContent).not.toContain('还没选模型')
  })

  it('网关账号:空着就是「还没选模型」+ 橙色,一格都不兜、也不说"跟随"', async () => {
    const GW: Account = { ...SUB, id: 'gw', name: '网关', short: '网关', kind: 'gateway' }
    await mount([GW], 'gw')
    for (const n of ['对话', '助理', '判断要不要回', '判断告警关不关你']) {
      expect(cell(n).label).toContain('还没选模型')
      expect(cell(n).warn).toBe(true)
    }
    expect(host.textContent).not.toContain('跟随 Claude Code')
  })
})

describe('SlotBindingsSection · 会开 AI 会话的插件各有一行', () => {
  const plug = (id: string, more: Record<string, unknown> = {}, caps = ['agent.read']): unknown => ({ id, name: `插件${id}`, enabled: true, manifest: { capabilities: caps, agentModel: 'opus' }, ...more })
  const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.slot--plugin')]
  const btn = (r: HTMLElement): HTMLElement => r.querySelector<HTMLElement>('.slot__model .picker__btn')!
  const withPlugins = (...plugins: unknown[]): void => void api.plugins.list.mockResolvedValueOnce({ plugins })

  it('★ 只列开着的、在用的、声明了 agent.read 的;没选过时写出实际会用的 Opus', async () => {
    withPlugins(plug('a'), plug('b', { enabled: false }), plug('c', { shadowed: { next: false } }), plug('d', {}, ['notify']), plug('e', { manifest: undefined }))
    await mount([{ ...SUB, models: { main: 'claude-opus-5-6' } }])
    expect(rows().map((r) => r.querySelector('.slot__name')!.textContent)).toEqual(['插件a'])
    expect(btn(rows()[0]!).textContent).toContain('默认 · claude-opus-5-6')
    expect(rows()[0]!.textContent).not.toContain('恢复默认')
  })

  it('★ 选过的显示选的,只写这个插件那一项;「恢复默认」写空串', async () => {
    withPlugins(plug('a'))
    api.account.update.mockClear()
    await mount([{ ...SUB, models: { main: 'claude-opus-5-6' }, pluginModels: { a: 'claude-sonnet-5-6' } }])
    const r = rows()[0]!
    expect(btn(r).textContent).toContain('claude-sonnet-5-6')
    await act(async () => btn(r).click())
    await act(async () => document.querySelector<HTMLElement>('.picker__opt')!.click())
    const [id, patch] = api.account.update.mock.calls[0]! as [string, { pluginModels: Record<string, string> }]
    expect([id, Object.keys(patch), Object.keys(patch.pluginModels)]).toEqual(['sub', ['pluginModels'], ['a']])
    expect(patch.pluginModels.a).toBeTruthy()
    await act(async () => r.querySelector<HTMLElement>('.slot__unpin')!.click())
    expect(api.account.update.mock.calls.at(-1)).toEqual(['sub', { pluginModels: { a: '' } }])
  })

  it('网关账号里没有 Opus:写「没有 Opus」+ 橙色,不装成跟随默认', async () => {
    withPlugins(plug('a'))
    await mount([{ ...SUB, id: 'gw', kind: 'gateway', models: { main: 'glm-5' } }], 'gw')
    expect(btn(rows()[0]!).textContent).toContain('没有 Opus')
    expect(btn(rows()[0]!).classList.contains('is-unset')).toBe(true)
  })

  it('「插件」那格选了 Codex:这几行仍用 Claude 的账号', async () => {
    withPlugins(plug('a'))
    api.slotBindings.list.mockResolvedValueOnce({ plugin: { runtime: 'codex', accountId: 'cx' } } as never)
    await mount([{ ...SUB, models: { main: 'claude-opus-5-6' } }, { id: 'cx', name: 'cx', short: 'CX', protocol: 'openai', kind: 'subscription', models: {} }])
    expect(rows()[0]!.querySelector('.slot__acct-text')!.textContent).toBe('订阅')
    expect(btn(rows()[0]!).textContent).toContain('claude-opus-5-6')
  })
})

describe('ModelPickerCell · 引擎自己登录的账号:点开时问引擎要真单子', () => {
  const CX: Account = { id: 'cx', name: 'codex 订阅', short: 'codex', protocol: 'openai', kind: 'subscription', models: {} }
  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(<ModelPickerCell account={CX} slot="main" onPick={() => {}} liveModels={undefined} ensureLiveModels={() => {}} />)
    })
  }
  const toggle = async (): Promise<void> => {
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.picker__btn')!.click()
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
  }
  const names = (): string[] => [...document.querySelectorAll('.picker__opt-name')].map((e) => e.textContent ?? '')

  it('不点开不问;点开列出真模型(不含「默认」那行),再点开不重复问', async () => {
    api.model.engineModels.mockClear()
    api.model.engineModels.mockResolvedValue({ models: [{ id: '', name: '默认', desc: '' }, { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', desc: 'Most capable' }] })
    await render()
    expect(api.model.engineModels).not.toHaveBeenCalled()
    await toggle()
    expect(api.model.engineModels).toHaveBeenCalledWith({ runtime: 'codex', accountId: 'cx' })
    expect(names()).toEqual(['gpt-6.3-astra'])
    await toggle()
    await toggle()
    expect(api.model.engineModels).toHaveBeenCalledTimes(1)
  })

  it('问不到:写出原因;再点开会重问', async () => {
    api.model.engineModels.mockClear()
    api.model.engineModels.mockResolvedValue({ error: '没在 PATH 上找到 codex' })
    await render()
    await toggle()
    expect(document.body.textContent).toContain('没在 PATH 上找到 codex')
    await toggle()
    await toggle()
    expect(api.model.engineModels).toHaveBeenCalledTimes(2)
  })
})
