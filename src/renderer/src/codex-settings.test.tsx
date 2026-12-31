// @vitest-environment jsdom
//
// 多引擎 P1b-5b:设置页里 Codex 那几处(方案稿 §4.5 / §4.7)。
//
// 守的是这几条约定:
//   ① 「引擎和账号」每个已接通引擎一块,各选各的默认账号,默认引擎另有一颗状态按钮;后台槽位的下拉
//      列出每个引擎的账号,选中存的是「引擎 + 账号」,显示的就是主进程实际会用的那个(同一个 backgroundTarget)。选项从引擎描述表来 —— 新引擎接通就自动出现。
//   ② openai 账号的模型格不套 Claude 那套:不兜 Haiku、不问 Claude 的活会话模型单,空着 = 跟随 Codex。
//   ③ 添加账号:从哪个引擎下面点开就给哪个加;官方登录排第一,已有就变灰;id 自动生成。
//   ④ 本机 Codex 引擎卡:没钉账号 = Codex 自己的默认账号(没有就是它的官方登录),不是 Claude 那个账号;
//      版本那格换成命令行检测行,不去问节点版本。
//   ⑤ 检测行四态各说各的,「重新检测」再问一次。
//
// 跟着 model-settings.test.tsx 的做法:文件级 jsdom,不引 @testing-library,桥在 import 之前立好。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ACCOUNT_ID_RE, type Account } from '../../shared/account'
import type { Harness } from '../../shared/harness'
import type { EngineDetect, EngineLogin } from '../../shared/engine-detect'
import { DEFAULT_MODEL_CONFIG, type ModelConfig } from '../../shared/model-config'
import type { BackgroundSlotBindings } from '../../shared/api'
import { DEFAULT_HARNESS_CAPS } from './harness-caps'
import { ENGINES } from '../../shared/engines'

const CLAUDE: Account = { id: 'sub', name: 'Claude 订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} }
const OA_KEY: Account = {
  id: 'oa',
  name: 'OpenAI key',
  short: 'OA',
  protocol: 'openai',
  kind: 'gateway',
  models: {},
  baseUrl: 'https://api.openai.com/v1'
}
const OA_SUB: Account = { id: 'oasub', name: 'Codex 订阅', short: 'CX', protocol: 'openai', kind: 'subscription', models: {} }

let detectResult: EngineDetect | null = { state: 'ok', path: '/opt/homebrew/bin/codex', version: '0.179.0' }
let loginResult: EngineLogin | null = { state: 'out' }

const api = {
  platform: 'darwin',
  plugins: { list: vi.fn(async () => ({ plugins: [] })), onChanged: vi.fn(() => () => {}) },
  slotBindings: {
    list: vi.fn(async (): Promise<BackgroundSlotBindings> => ({})),
    patch: vi.fn(async () => ({})),
    clear: vi.fn(async () => ({}))
  },
  model: {
    spend: vi.fn(async () => ({})),
    status: vi.fn(async (): Promise<{ config: ModelConfig }> => ({ config: { ...DEFAULT_MODEL_CONFIG, accountId: 'sub' } })),
    setDefaultEngine: vi.fn(async (): Promise<{ config: ModelConfig; error?: string }> => ({ config: { ...DEFAULT_MODEL_CONFIG, accountId: 'sub' } })),
    setConfig: vi.fn(async () => ({}))
  },
  agent: { models: vi.fn(async () => []) },
  harness: {
    list: vi.fn(async (): Promise<Harness[]> => []),
    update: vi.fn(async () => ({ ok: true })),
    detectEngine: vi.fn(async () => detectResult),
    engineLogin: vi.fn(async () => loginResult),
    engineLoginRun: vi.fn(async (): Promise<unknown> => null),
    engineInstall: vi.fn(async (): Promise<unknown> => ({ phase: 'installing' })),
    engineInstallState: vi.fn(async (): Promise<unknown> => null),
    versionCheck: vi.fn(),
    versionUpstream: vi.fn()
  },
  account: {
    update: vi.fn(async () => ({ ok: true, account: CLAUDE })),
    create: vi.fn(async () => ({ ok: true, account: OA_KEY })),
    list: vi.fn(async () => [CLAUDE, OA_KEY]),
    setToken: vi.fn(async (_id: string, _t: string) => true),
    refreshModelCatalog: vi.fn(async (_id: string): Promise<{ ok: boolean; error?: string }> => ({ ok: true })),
    refreshUsage: vi.fn(async () => ({ ok: false, error: 'x' })),
    tokenStatus: vi.fn(async () => ({ hasToken: false, secureStorage: true })),
    providers: vi.fn(async () => []),
    onProvidersChanged: () => () => {}
  }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom 没有 ResizeObserver,分段器(motion.ts 的自适应换行)要 observe 容器。
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const onOpenLogin = vi.fn()
const { ModelSettings, SlotBindingsSection } = await import('./model-settings')
const { HarnessCard } = await import('./harness-settings')
const { EngineDetectRow } = await import('./engine-detect-row')
const { EngineLoginRow } = await import('./engine-login-row')

let host: HTMLDivElement
let root: Root

async function render(el: React.JSX.Element): Promise<void> {
  await act(async () => {
    root.render(el)
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el, '要点的元素在').toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
    await Promise.resolve()
  })
}

function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const byText = (sel: string, text: string, scope: ParentNode = document.body): HTMLElement | undefined =>
  [...scope.querySelectorAll<HTMLElement>(sel)].find((e) => e.textContent?.trim() === text)

beforeEach(() => {
  loginResult = { state: 'out' }
  detectResult = { state: 'ok', path: '/opt/homebrew/bin/codex', version: '0.179.0' }
  vi.clearAllMocks()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

const CLAUDE_NODE: Harness = { id: 'local', name: '本机', runtime: 'claude-code', location: 'local', builtin: true }
const CODEX_NODE: Harness = { id: 'codex-local', name: '本机 Codex', runtime: 'codex', location: 'local' }
const asDefault = (h: Harness): Harness => ({ ...h, isDefault: true })

const page = (): React.JSX.Element => <ModelSettings onOpenLogin={onOpenLogin} />
const block = (rt: string): HTMLElement => host.querySelector<HTMLElement>(`[data-engine="${rt}"]`)!
/** 一块里的账号:`*` = 选中的那个。 */
const rows = (rt: string): string[] =>
  [...block(rt).querySelectorAll('.ea__row')].map((r) => `${r.querySelector<HTMLInputElement>('input[type=radio]')?.checked ? '*' : ''}${r.querySelector('.ea__acct')?.textContent}`)
const radio = (rt: string, name: string): HTMLInputElement | null | undefined =>
  [...block(rt).querySelectorAll('.ea__row')].find((r) => r.querySelector('.ea__acct')?.textContent === name)?.querySelector<HTMLInputElement>('input[type=radio]')
const defaultBtn = (rt: string): HTMLButtonElement | null => block(rt).querySelector('.ea__default')
const seed = (o: { accounts?: Account[]; harnesses?: Harness[]; cfg?: Partial<ModelConfig> } = {}): void => {
  api.account.list.mockResolvedValueOnce(o.accounts ?? [CLAUDE, OA_KEY, OA_SUB])
  api.harness.list.mockResolvedValueOnce(o.harnesses ?? [asDefault(CLAUDE_NODE)])
  api.model.status.mockResolvedValueOnce({ config: { ...DEFAULT_MODEL_CONFIG, accountId: 'sub', ...o.cfg } })
}
const settle = (): Promise<void> =>
  act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })

describe('① 引擎和账号(ModelSettings 整页)', () => {
  it('一个引擎一块,账号列在各自的引擎下面,各有一个默认账号', async () => {
    seed()
    await render(page())
    expect(rows('claude-code')).toEqual(['*Claude 订阅'])
    expect(rows('codex')).toEqual(['OpenAI key', '*Codex 订阅'])
    expect(host.querySelector('select[aria-label="全局默认"]')).toBeNull()
  })

  it('选另一个账号 ⇒ 只改这个引擎的默认账号,不动默认引擎', async () => {
    seed()
    await render(page())
    await click(radio('codex', 'OpenAI key'))
    expect(api.model.setDefaultEngine).toHaveBeenCalledWith({ runtime: 'codex', accountId: 'oa' }, true)
  })

  it('「设为默认引擎」是个状态按钮:当着默认的那个按下去,点别的才切,已按下的再点不动', async () => {
    seed()
    await render(page())
    expect([defaultBtn('claude-code')?.textContent, defaultBtn('claude-code')?.getAttribute('aria-pressed')]).toEqual(['✓ 默认引擎', 'true'])
    expect([defaultBtn('codex')?.textContent, defaultBtn('codex')?.getAttribute('aria-pressed')]).toEqual(['设为默认引擎', 'false'])
    await click(defaultBtn('claude-code'))
    expect(api.model.setDefaultEngine).not.toHaveBeenCalled()
    await click(defaultBtn('codex'))
    expect(api.model.setDefaultEngine).toHaveBeenCalledWith({ runtime: 'codex', accountId: 'oasub' }, false)
    await settle()
    expect(block('codex').textContent).toContain('已有项目不变')
  })

  it('Codex 一个账号都没有、也没登录 ⇒ 只说还没登录,没有默认账号可选、也不能设成默认引擎', async () => {
    seed({ accounts: [CLAUDE] })
    await render(page())
    expect(rows('codex')).toEqual([])
    expect(block('codex').textContent).toContain('还没登录')
    expect(byText('button', '登录', block('codex'))).toBeTruthy()
    expect(byText('button', '用 API key', block('codex'))).toBeTruthy()
    expect(defaultBtn('codex')).toBeNull()
  })

  it('没有账号记录但已登录 ⇒ 列出「ChatGPT 订阅」', async () => {
    loginResult = { state: 'in', via: 'ChatGPT 账号', subscription: true }
    seed({ accounts: [CLAUDE] })
    await render(page())
    expect(rows('codex')).toEqual(['*ChatGPT 订阅'])
    expect(block('codex').textContent).toContain('官方登录 · 已登录')
    expect(defaultBtn('codex')).toBeTruthy()
  })

  it('问不出登录状态 ⇒ 不说成「还没登录」', async () => {
    loginResult = { state: 'unknown', error: '超时' }
    seed({ accounts: [CLAUDE] })
    await render(page())
    expect(block('codex').textContent).toContain('没问出登录状态:超时')
    expect(block('codex').textContent).not.toContain('还没登录')
  })

  it('主进程拒绝 ⇒ 原话显示出来', async () => {
    seed()
    api.model.setDefaultEngine.mockResolvedValueOnce({ config: DEFAULT_MODEL_CONFIG, error: '登记不了:没装' })
    await render(page())
    await click(defaultBtn('codex'))
    await settle()
    expect(host.textContent).toContain('登记不了:没装')
  })

  it('默认节点单独选了别的账号 ⇒ 说清以它为准;点「改用默认账号」只摘账号,别的层留着', async () => {
    seed({ harnesses: [CLAUDE_NODE, { ...asDefault(CODEX_NODE), layer: { accountId: 'oa', compactWindow: 200_000 } }] })
    await render(page())
    expect(block('codex').querySelector('[data-default-node-override]')?.textContent).toContain('OpenAI key')
    await click(byText('button', '改用默认账号', host))
    expect(api.harness.update).toHaveBeenCalledWith('codex-local', { layer: { compactWindow: 200_000 } })
  })

  it('账号没取回来之前只画空块,不说「还没登录」', async () => {
    api.account.list.mockReturnValueOnce(new Promise(() => {}))
    await render(page())
    expect(host.querySelector('.ea-list[aria-busy="true"]')).toBeTruthy()
    expect(host.textContent).not.toContain('还没登录')
  })
})

describe('① 引擎对等:新引擎一接通就出现,不用改界面', () => {
  const cursorInfo = ENGINES.cursor as { implemented: boolean }
  const real = cursorInfo.implemented
  afterEach(() => {
    cursorInfo.implemented = real
  })

  const CU_KEY: Account = { id: 'cu', name: '办公 key', short: 'CU', protocol: 'cursor', kind: 'gateway', models: {} }
  /** 打开「用 API key」的表单,填好点「添加」。 */
  const addKey = async (): Promise<HTMLButtonElement> => {
    cursorInfo.implemented = true
    seed()
    await render(page())
    await click(byText('button', '用 API key', block('cursor')))
    const [name, key] = [...block('cursor').querySelectorAll<HTMLInputElement>('input')]
    const add = byText('button', '添加', block('cursor')) as HTMLButtonElement
    typeInto(name!, '办公 key')
    expect(add.disabled, '没填 key 加不了').toBe(true)
    typeInto(key!, 'cu-secret')
    expect(add.disabled).toBe(false)
    return add
  }

  it('把 Grok Build 翻成已接通 ⇒ 多出一块,登录和 API key 两个入口都有', async () => {
    cursorInfo.implemented = true
    seed()
    await render(page())
    expect(block('cursor')).toBeTruthy()
    expect(byText('button', '登录', block('cursor'))).toBeTruthy()
    expect(byText('button', '用 API key', block('cursor'))).toBeTruthy()
  })

  it('★ 加 Grok Build 的 key:没有服务地址这一格,存完拿它问一次模型', async () => {
    const add = await addKey()
    expect(block('cursor').textContent).not.toContain('服务地址')
    api.account.create.mockResolvedValueOnce({ ok: true, account: CU_KEY })
    await click(add)
    await settle()
    expect(api.account.create).toHaveBeenCalledWith({ id: expect.stringMatching(ACCOUNT_ID_RE), name: '办公 key', protocol: 'cursor', kind: 'gateway' })
    expect(api.account.setToken).toHaveBeenCalledWith('cu', 'cu-secret')
    expect(api.account.refreshModelCatalog).toHaveBeenCalledWith('cu')
    expect(api.model.setDefaultEngine).toHaveBeenCalledWith({ runtime: 'cursor', accountId: 'cu' }, true)
    expect(block('cursor').textContent).toContain('「办公 key」加好了')
  })

  it('key 不认 ⇒ 账号留着,把原话说出来', async () => {
    const add = await addKey()
    api.account.create.mockResolvedValueOnce({ ok: true, account: CU_KEY })
    api.account.refreshModelCatalog.mockResolvedValueOnce({ ok: false, error: 'API key 无效' })
    await click(add)
    await settle()
    expect(block('cursor').textContent).toContain('加上了,但用这个 key 问不到模型:API key 无效')
  })

  it('Grok Build 账号的卡片:写「API key」,没有服务地址、测试连接、接入方式', async () => {
    cursorInfo.implemented = true
    seed({ accounts: [CLAUDE, CU_KEY] })
    await render(page())
    const row = [...block('cursor').querySelectorAll<HTMLElement>('[data-account="cu"]')][0]!
    expect(row.querySelector('.ea__row')!.textContent).toContain('API key')
    await click(byText('button', '编辑', row))
    await settle()
    expect(row.querySelector('input[placeholder="Grok Build API key"]')).toBeTruthy()
    expect(row.textContent).not.toMatch(/服务地址|测试连接|接入方式|走网关/)
  })

  it('组件还没装 ⇒ 说「还没安装」、给「安装」,不说没找到命令行', async () => {
    cursorInfo.implemented = true
    loginResult = { state: 'no-cli', hint: '还没装 Grok Build 组件' }
    seed()
    await render(page())
    expect(block('cursor').textContent).toContain('还没安装')
    expect(block('cursor').textContent).not.toContain('命令行')
    await click(byText('button', '安装', block('cursor')))
    expect(api.harness.engineInstall).toHaveBeenCalledWith('cursor')
  })
})

describe('① SlotBindingsSection 的引擎 / 账号下拉', () => {
  const mountSlots = (accounts: Account[], o: { cfg?: Partial<ModelConfig>; harnesses?: Harness[]; ensure?: (id: string) => void } = {}): Promise<void> =>
    render(
      <SlotBindingsSection
        accounts={accounts}
        cfg={{ ...DEFAULT_MODEL_CONFIG, accountId: 'sub', ...o.cfg }}
        harnesses={o.harnesses ?? [asDefault(CLAUDE_NODE), CODEX_NODE]}
        onAccountsChanged={() => {}}
        onHarnessesChanged={() => {}}
        liveModels={{}}
        ensureLiveModels={o.ensure ?? vi.fn()}
      />
    )
  const rowOf = (name: string): Element | undefined =>
    [...host.querySelectorAll('.slot')].find((r) => r.querySelector('.slot__name')?.textContent?.trim() === name)
  const acctBtn = (name: string): Element | null | undefined => rowOf(name)?.querySelector('.slot__acct .picker__btn')
  const modelBtn = (name: string): HTMLButtonElement | null | undefined => rowOf(name)?.querySelector<HTMLButtonElement>('.slot__model .picker__btn')
  const menuNames = (): string[] => [...document.body.querySelectorAll('.picker__opt-name')].map((e) => e.textContent ?? '')

  it.each(['助理', '判断要不要回', '对话'])('「%s」:每个引擎的账号都列', async (name) => {
    await mountSlots([CLAUDE, OA_KEY])
    await click(acctBtn(name))
    expect(menuNames()).toEqual(['Claude 订阅', 'OpenAI key'].concat(name === '对话' ? [] : ['ChatGPT 订阅']))
  })

  it('秘书选 Codex 账号 ⇒ 存「引擎 + 账号」', async () => {
    await mountSlots([CLAUDE, OA_SUB])
    await click(acctBtn('助理'))
    await click([...document.body.querySelectorAll('.picker__opt')].find((e) => e.querySelector('.picker__opt-name')?.textContent === 'Codex 订阅'))
    expect(api.slotBindings.patch).toHaveBeenCalledWith('butler', { runtime: 'codex', accountId: 'oasub' })
  })

  it('没单独选过的格子跟随默认引擎:默认是 Codex 就显示 Codex 的账号', async () => {
    await mountSlots([CLAUDE, OA_SUB], { harnesses: [CLAUDE_NODE, asDefault(CODEX_NODE)] })
    expect(acctBtn('助理')?.textContent).toContain('CX')
    expect(acctBtn('判断要不要回')?.textContent).toContain('CX')
  })

  it('单独选过的格子显示它自己那个,别的格子不受影响', async () => {
    api.slotBindings.list.mockResolvedValueOnce({ butler: { runtime: 'codex', accountId: 'oasub' } })
    await mountSlots([CLAUDE, OA_SUB])
    expect(acctBtn('助理')?.textContent).toContain('CX')
    expect(rowOf('助理')?.classList.contains('is-pinned')).toBe(true)
    expect(acctBtn('判断要不要回')?.textContent).toContain('订阅')
  })

  it('用引擎自己的登录、没有账号记录:模型格写跟随它的默认,点不开', async () => {
    api.slotBindings.list.mockResolvedValueOnce({ butler: { runtime: 'codex' } })
    await mountSlots([CLAUDE])
    expect(modelBtn('助理')?.textContent).toContain('跟随 Codex')
    expect(modelBtn('助理')?.disabled).toBe(true)
    expect(modelBtn('助理')?.classList.contains('is-unset')).toBe(false)
  })

  it('② Codex 账号的模型格:不兜 Haiku、不问 Claude 活会话模型单,空着写「跟随 Codex」', async () => {
    const ensure = vi.fn()
    await mountSlots([OA_SUB], { harnesses: [CLAUDE_NODE, asDefault(CODEX_NODE)], ensure })
    for (const n of ['对话', '助理', '判断要不要回']) {
      expect(modelBtn(n)?.textContent).toContain('跟随 Codex')
      expect(modelBtn(n)?.textContent).not.toContain('Haiku')
    }
    expect(ensure).not.toHaveBeenCalled()
    expect(host.querySelector('.slot__model .picker__btn.is-unset')).toBeNull()
  })

  it('对照:Claude 订阅账号照旧兜 Haiku、问活会话模型单', async () => {
    const ensure = vi.fn()
    await mountSlots([CLAUDE], { ensure })
    expect(host.textContent).toContain('Haiku')
    expect(host.textContent).not.toContain('跟随 Codex')
    expect(ensure).toHaveBeenCalledWith('sub')
  })
})

describe('③ 添加账号', () => {
  const seg = (rt: string): string[] => [...block(rt).querySelectorAll<HTMLButtonElement>('.ea__form .segmented__btn')].map((b) => `${b.textContent}${b.disabled ? '(灰)' : ''}${b.getAttribute('aria-checked') === 'true' ? '*' : ''}`)
  const field = (rt: string, label: string): HTMLInputElement =>
    [...block(rt).querySelectorAll('.ea__form label')].find((l) => l.textContent?.trim() === label)!.querySelector('input')!

  it('官方登录排第一;已经有了就变灰、标「已添加」,自动停在 API key / 网关', async () => {
    seed()
    await render(page())
    await click(byText('button', '＋ 添加账号', block('claude-code')))
    expect(seg('claude-code')).toEqual(['Claude 官方登录 · 已添加(灰)', 'API key / 网关*'])
  })

  it('还没有官方登录 ⇒ 排第一而且默认选中', async () => {
    seed({ accounts: [CLAUDE, OA_KEY] })
    await render(page())
    await click(byText('button', '＋ 添加账号', block('codex')))
    expect(seg('codex')).toEqual(['ChatGPT 官方登录*', 'API key / 网关'])
    await click(byText('button', '去登录', block('codex')))
    expect(api.harness.engineLoginRun).toHaveBeenCalledWith('codex')
    expect(api.account.create).not.toHaveBeenCalled()
  })

  it('登录不归命令行管的引擎(Claude):建一条官方登录账号,打开应用的登录框', async () => {
    api.harness.engineLogin.mockResolvedValue(null)
    seed({ accounts: [{ ...CLAUDE, id: 'cgw', name: '网关', kind: 'gateway', baseUrl: 'https://gw' }] })
    await render(page())
    await click(byText('button', '＋ 添加账号', block('claude-code')))
    await click(byText('button', '去登录', block('claude-code')))
    await settle()
    expect(api.account.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Claude 订阅', protocol: 'anthropic', kind: 'subscription' }))
    expect(onOpenLogin).toHaveBeenCalled()
    api.harness.engineLogin.mockImplementation(async () => loginResult)
  })

  it('API key:id 自动生成,协议跟着引擎;令牌一起存;这个引擎还没有能用的账号 ⇒ 顺手当默认', async () => {
    seed({ accounts: [CLAUDE] })
    await render(page())
    await click(byText('button', '用 API key', block('codex')))
    typeInto(field('codex', '名字'), '办公网关')
    typeInto(field('codex', '服务地址'), ' https://gw.example.com/v1 ')
    typeInto(field('codex', '令牌'), 'sk-1')
    await click(byText('button', '添加', block('codex')))
    await settle()
    expect(api.account.create).toHaveBeenCalledWith({
      id: expect.stringMatching(ACCOUNT_ID_RE),
      name: '办公网关',
      protocol: 'openai',
      kind: 'gateway',
      baseUrl: 'https://gw.example.com/v1'
    })
    expect(api.account.setToken).toHaveBeenCalledWith('oa', 'sk-1')
    expect(api.model.setDefaultEngine).toHaveBeenCalledWith({ runtime: 'codex', accountId: 'oa' }, true)
  })

  it('已经有能用的默认账号 ⇒ 新加的不抢默认;令牌没存上要说出来', async () => {
    api.account.setToken.mockResolvedValueOnce(false)
    seed({ accounts: [CLAUDE, OA_SUB] })
    await render(page())
    await click(byText('button', '＋ 添加账号', block('codex')))
    typeInto(field('codex', '名字'), 'key')
    typeInto(field('codex', '服务地址'), 'https://api.openai.com/v1')
    typeInto(field('codex', '令牌'), 'sk-1')
    await click(byText('button', '添加', block('codex')))
    await settle()
    expect(api.model.setDefaultEngine).not.toHaveBeenCalled()
    expect(block('codex').textContent).toContain('令牌没存上')
  })
})

describe('④ 本机 Codex 引擎卡', () => {
  const CODEX: Harness = { id: 'codex-local', name: '本机 Codex', runtime: 'codex', location: 'local' }
  const card = (h: Harness, accounts: Account[]): React.JSX.Element => (
    <HarnessCard
      h={h}
      caps={DEFAULT_HARNESS_CAPS}
      base={{ ...DEFAULT_MODEL_CONFIG, accountId: 'sub' }}
      accounts={accounts}
      mcpTotal={0}
      busy={false}
      onPatch={async () => true}
      onDelete={() => {}}
    />
  )

  it('没钉账号:生效账号写「ChatGPT 订阅」,不是全局默认那个 Claude 账号', async () => {
    await render(card(CODEX, [CLAUDE, OA_KEY]))
    expect(host.textContent).toContain('账号 ChatGPT 订阅')
    expect(host.textContent).not.toContain('账号 Claude 订阅')
  })

  it('单独配时:账号下拉空项写跟随的是「ChatGPT 订阅」,只列 openai 账号', async () => {
    await render(card({ ...CODEX, layer: { compactWindow: 100_000 } }, [CLAUDE, OA_KEY]))
    const sel = host.querySelector<HTMLSelectElement>('.mcp__secret select')
    expect(sel).toBeTruthy()
    expect([...sel!.options].map((o) => o.textContent)).toEqual(['跟随全局(ChatGPT 订阅)', 'OpenAI key'])
  })

  it('钉了 openai 账号:生效账号写它的名字', async () => {
    await render(card({ ...CODEX, layer: { accountId: 'oa' } }, [CLAUDE, OA_KEY]))
    expect(host.textContent).toContain('账号 OpenAI key')
  })

  it('版本那格换成命令行检测,不去问节点版本', async () => {
    await render(card(CODEX, [CLAUDE]))
    expect(api.harness.detectEngine).toHaveBeenCalledWith('codex')
    expect(host.querySelector('[data-engine-detect="codex"]')).toBeTruthy()
    expect(api.harness.versionCheck).not.toHaveBeenCalled()
  })

  it('对照:本机 Claude 卡不挂检测行,生效账号仍是全局默认', async () => {
    await render(card({ id: 'local2', name: '本机', runtime: 'claude-code', location: 'local' }, [CLAUDE]))
    expect(api.harness.detectEngine).not.toHaveBeenCalled()
    expect(host.textContent).toContain('账号 Claude 订阅')
  })
})

describe('⑤ EngineDetectRow 四态', () => {
  const row = (): string => host.querySelector('[data-engine-detect]')?.textContent ?? ''

  it('ok:版本 + 路径', async () => {
    await render(<EngineDetectRow runtime="codex" />)
    expect(row()).toContain('0.179.0')
    expect(row()).toContain('/opt/homebrew/bin/codex')
  })

  it('missing:原样显示主进程给的那句话', async () => {
    detectResult = { state: 'missing', hint: '没在 PATH 上找到 codex。安装:npm i -g @openai/codex' }
    await render(<EngineDetectRow runtime="codex" />)
    expect(row()).toContain('没在 PATH 上找到 codex。安装:npm i -g @openai/codex')
    expect(host.querySelector('.settings__hint--bad')).toBeTruthy()
  })

  it('old:当前版本、最低版本、升级那句都在', async () => {
    detectResult = { state: 'old', path: '/usr/bin/codex', version: '0.100.0', min: '0.179.0', hint: '升级:npm i -g @openai/codex@latest' }
    await render(<EngineDetectRow runtime="codex" />)
    expect(row()).toContain('0.100.0')
    expect(row()).toContain('0.179.0')
    expect(host.textContent).toContain('升级:npm i -g @openai/codex@latest')
  })

  it('broken:路径 + 错误', async () => {
    detectResult = { state: 'broken', path: '/usr/bin/codex', error: 'EACCES' }
    await render(<EngineDetectRow runtime="codex" />)
    expect(row()).toContain('/usr/bin/codex')
    expect(row()).toContain('EACCES')
  })

  it('null(主进程没登记检测):说没有检测方法,不说没装', async () => {
    detectResult = null
    await render(<EngineDetectRow runtime="cursor" />)
    expect(row()).toContain('还没有检测方法')
    expect(row()).not.toContain('没找到')
  })

  it('IPC 抛错:说检测没跑起来,不编一个结果', async () => {
    api.harness.detectEngine.mockRejectedValueOnce(new Error('boom'))
    await render(<EngineDetectRow runtime="codex" />)
    expect(host.textContent).toContain('检测没跑起来:boom')
    expect(row()).not.toContain('0.179.0')
  })

  it('先查到了、重新检测时 IPC 抛错:旧结果撤掉,不和错误并排挂着', async () => {
    await render(<EngineDetectRow runtime="codex" />)
    expect(row()).toContain('0.179.0')
    api.harness.detectEngine.mockRejectedValueOnce(new Error('boom'))
    await click(byText('button', '重新检测', host))
    await act(async () => {
      await Promise.resolve()
    })
    expect(host.textContent).toContain('检测没跑起来:boom')
    expect(row()).not.toContain('0.179.0')
  })

  it('「重新检测」再问一次,拿到新结果', async () => {
    detectResult = { state: 'missing', hint: '没装' }
    await render(<EngineDetectRow runtime="codex" />)
    expect(row()).toContain('没装')
    detectResult = { state: 'ok', path: '/x/codex', version: '0.180.0' }
    await click(byText('button', '重新检测', host))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.harness.detectEngine).toHaveBeenCalledTimes(2)
    expect(row()).toContain('0.180.0')
  })
})

describe('由 Selena 装的引擎(Grok Build 组件)', () => {
  const row = (): string => host.querySelector('[data-engine-detect]')?.textContent ?? ''
  const MISSING: EngineDetect = { state: 'missing', hint: '还没安装。' }
  afterEach(() => {
    vi.useRealTimers()
    api.harness.engineInstallState.mockImplementation(async () => null)
  })

  it('没装:叫「组件」、给「安装」,不提 PATH 和命令行', async () => {
    detectResult = MISSING
    await render(<EngineDetectRow runtime="cursor" />)
    expect(row()).toContain('Grok Build 组件')
    expect(byText('button', '安装', host)).toBeTruthy()
    expect(host.textContent).not.toMatch(/PATH|命令行/)
  })

  it('坏了:原样说原因,不说「跑 --version」,按钮是「重新安装」', async () => {
    detectResult = { state: 'broken', path: '/x', error: '缺一半' }
    await render(<EngineDetectRow runtime="cursor" />)
    expect(row()).toContain('用不了:缺一半')
    expect(row()).not.toContain('--version')
    expect(byText('button', '重新安装', host)).toBeTruthy()
  })

  it('装好了:不给安装按钮;之前装的那次不再报喜', async () => {
    detectResult = { state: 'ok', path: '/x', version: '1.7.0' }
    api.harness.engineInstallState.mockImplementation(async () => ({ phase: 'done', version: '1.7.0' }))
    await render(<EngineDetectRow runtime="cursor" />)
    expect(byText('button', '安装', host)).toBeUndefined()
    expect(host.textContent).not.toContain('装好了')
  })

  it('对照:Codex 不给安装按钮,也不去问安装进度', async () => {
    detectResult = MISSING
    await render(<EngineDetectRow runtime="codex" />)
    expect(byText('button', '安装', host)).toBeUndefined()
    expect(api.harness.engineInstallState).not.toHaveBeenCalled()
  })

  it('点「安装」→ 装完:检测行和登录行都重新问一次', async () => {
    vi.useFakeTimers()
    detectResult = MISSING
    loginResult = { state: 'no-cli', hint: '还没装' }
    await render(
      <>
        <EngineDetectRow runtime="cursor" />
        <EngineLoginRow runtime="cursor" />
      </>
    )
    await click(byText('button', '安装', host))
    expect(api.harness.engineInstall).toHaveBeenCalledWith('cursor')
    expect(byText('button', '装着…', host)).toBeTruthy()
    detectResult = { state: 'ok', path: '/x', version: '1.7.0' }
    loginResult = { state: 'out' }
    api.harness.engineInstallState.mockImplementation(async () => ({ phase: 'done', version: '1.7.0' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(row()).toContain('1.7.0')
    expect(byText('button', '登录', host)).toBeTruthy()
    expect(host.textContent).toContain('装好了')
  })

  it('没装成:带上原因,按钮还在', async () => {
    detectResult = MISSING
    api.harness.engineInstall.mockResolvedValueOnce({ phase: 'failed', error: '没找到 npm' })
    await render(<EngineDetectRow runtime="cursor" />)
    await click(byText('button', '安装', host))
    expect(host.textContent).toContain('没装成:没找到 npm')
    expect(byText('button', '安装', host)).toBeTruthy()
  })
})

describe('⑥ Codex 的官方登录', () => {
  const row = (): HTMLElement | null => host.querySelector('[data-engine-login="codex"]')

  it('订阅账号那一行就有状态和「登录」(不用点「编辑」)', async () => {
    seed({ accounts: [CLAUDE, OA_SUB] })
    await render(page())
    expect(block('codex').textContent).toContain('还没登录')
    expect(byText('button', '登录', block('codex'))).toBeTruthy()
  })

  it('登着的是 API key ⇒ 那一行标明不是订阅', async () => {
    loginResult = { state: 'in', via: 'API key', subscription: false }
    seed({ accounts: [CLAUDE, OA_SUB] })
    await render(page())
    expect(block('codex').textContent).toContain('登着的是 API key,不是 ChatGPT 订阅')
  })

  it('点「登录」:跑完换成新状态,带上主进程那句话', async () => {
    api.harness.engineLoginRun.mockResolvedValueOnce({ message: '登录好了。', login: { state: 'in', via: 'ChatGPT 账号', subscription: true } })
    await render(<EngineLoginRow runtime="codex" />)
    await click(byText('button', '登录', host))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.harness.engineLoginRun).toHaveBeenCalledWith('codex')
    expect(row()?.textContent).toContain('✓ 已登录 · ChatGPT 账号')
    expect(host.textContent).toContain('登录好了。')
  })

  it('没装:给安装那句,不给「登录」', async () => {
    loginResult = { state: 'no-cli', hint: '没在 PATH 上找到 codex。安装:npm i -g @openai/codex' }
    await render(<EngineLoginRow runtime="codex" />)
    expect(row()?.textContent).toContain('npm i -g @openai/codex')
    expect(byText('button', '登录', host)).toBeUndefined()
    expect(byText('button', '重新检测', host)).toBeTruthy()
  })

  it('登着的是 API key:标出来不是订阅', async () => {
    loginResult = { state: 'in', via: 'API key', subscription: false }
    await render(<EngineLoginRow runtime="codex" />)
    expect(row()?.textContent).toContain('不是 ChatGPT 订阅')
    expect(row()?.textContent).not.toContain('✓')
  })

  it('没有自己登录的引擎(null):整行不画', async () => {
    loginResult = null
    await render(<EngineLoginRow runtime="cursor" />)
    expect(host.querySelector('[data-engine-login]')).toBeNull()
  })
})
