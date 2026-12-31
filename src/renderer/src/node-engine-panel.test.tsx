// @vitest-environment jsdom
//
// 设置→节点:执行节点(VM)上的外部引擎。守四件事:
//   ① 展开卡片不许顺手开一台 VM —— 那一趟问话带 ifLive;人按「连上并检测」才不带;
//   ② 问不到就说原因,不拿这台 Mac 上的检测结果顶上;装着时进度没问到,不盖掉已有的状态;
//   ③ 装 / 登录都打到**那台节点**上(nodeEngine*),不是本机那几条(detectEngine / engineLogin*);
//   ④ 建一台「VM + Codex」:表单真的交得出远程记录;同一台 VM 已有别的引擎时端口跟它;
//      节点卡和向导里不出现只有 Claude 才有的登录步骤。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Account } from '../../shared/account'
import type { NodeEngineAnswer, NodeEngineStatus } from '../../shared/engine-detect'
import type { Harness, HarnessCaps, HarnessPatch } from '../../shared/harness'
import { DEFAULT_MODEL_CONFIG } from '../../shared/model-config'
import { DEFAULT_HARNESS_CAPS } from './harness-caps'

const LOCAL: Harness = { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local', builtin: true }
const VM: Harness = { id: 'colima', name: 'Colima', runtime: 'claude-code', location: 'remote', transport: { kind: 'colima', profile: 'default', localPort: 60790 } }
const VM_CODEX: Harness = { ...VM, id: 'colima-codex', name: 'Colima · Codex', runtime: 'codex' }
const VM_CURSOR: Harness = { ...VM, id: 'colima-cursor', name: 'Colima · Grok Build', runtime: 'cursor' }
const OA_KEY: Account = { id: 'oa', name: 'OpenAI key', short: 'OA', protocol: 'openai', kind: 'gateway', models: {}, baseUrl: 'https://api.openai.com/v1' }
const CLAUDE_SUB: Account = { id: 'sub', name: 'Claude 订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} }

/** 主进程 `node-engine.ts` 那句原话(还没连着时)。 */
const OFFLINE = '还没连上「Colima · Codex」,不知道那边装没装 Codex。点「连上并检测」去连它,VM 没开的话会先开机。'

const LOGIN_CMD = ['codex', 'login', '--device-auth']
const status = (o: Partial<NodeEngineStatus> = {}): NodeEngineAnswer => ({
  ok: true,
  status: { detect: { state: 'ok', path: '/vm/bin/codex', version: '0.179.0' }, login: { state: 'out' }, loginCommand: LOGIN_CMD, install: null, ...o }
})
const MISSING = status({ detect: { state: 'missing', hint: '那台机器上没有 codex' }, login: { state: 'no-cli', hint: '那台机器上没有 codex' }, loginCommand: null })

let harnesses: Harness[] = [LOCAL, VM]
const nodeEngine = vi.fn(async (_id: string, _ifLive?: boolean): Promise<NodeEngineAnswer> => status())
const nodeEngineInstall = vi.fn(async (_id: string): Promise<NodeEngineAnswer> => status({ install: { phase: 'installing' } }))
const nodeEngineLogin = vi.fn(async (_id: string): Promise<unknown> => null)
const create = vi.fn(async (h: Harness) => ({ ok: true, harnesses: [...harnesses, h] }))
const local = { detectEngine: vi.fn(), engineLogin: vi.fn(), engineLoginRun: vi.fn() }
const versionCheck = vi.fn(async () => ({ harnessId: 'colima', verdict: { kind: 'unknown' as const, why: '测试桩' }, node: null, control: null, binWarning: null }))

const api = {
  platform: 'darwin',
  harness: {
    list: vi.fn(async () => harnesses),
    caps: vi.fn(async () => DEFAULT_HARNESS_CAPS),
    create,
    update: vi.fn(async (_id: string, _p: HarnessPatch) => ({ ok: true, harnesses })),
    remove: vi.fn(),
    onProvisionLog: () => () => {},
    provisionAuthCommand: vi.fn(async () => ''),
    versionCheck,
    versionUpstream: vi.fn(async () => ({ harnessId: 'colima', verdict: { kind: 'unknown' as const, why: '测试桩' }, upstream: null })),
    nodeEngine,
    nodeEngineInstall,
    nodeEngineLogin,
    ...local
  },
  project: { list: vi.fn(async () => ({ projects: [], currentProjectId: '' })) },
  model: { status: vi.fn(async () => ({ config: DEFAULT_MODEL_CONFIG })) },
  account: { list: vi.fn(async () => [CLAUDE_SUB]) },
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

const { NodeEnginePanel } = await import('./node-engine-panel')
const { HarnessCard, HarnessSettings } = await import('./harness-settings')

let host: HTMLDivElement
let root: Root

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}
async function render(el: React.JSX.Element): Promise<void> {
  await act(async () => {
    root.render(el)
    await flush()
  })
  await act(flush)
}
const btn = (label: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)
async function press(label: string): Promise<void> {
  expect(btn(label), `没有「${label}」这颗按钮`).toBeTruthy()
  await act(async () => {
    btn(label)!.click()
    await flush()
  })
}
const text = (): string => host.textContent ?? ''

beforeEach(() => {
  harnesses = [LOCAL, VM]
  vi.clearAllMocks()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('NodeEnginePanel', () => {
  it('★ 展开只问已经连着的节点(ifLive);没连着就说原因,人按「连上并检测」才去叫它', async () => {
    nodeEngine.mockResolvedValueOnce({ ok: false, offline: true, why: OFFLINE })
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    expect(nodeEngine.mock.calls).toEqual([['colima-codex', true]])
    expect(text()).toContain('还没连上')
    // 还没连上不是错误,不标红;也不许编出一个「没装」。
    expect(host.querySelector('.settings__hint--bad')).toBeNull()
    expect(btn('在那台机器上安装')).toBeUndefined()

    await press('连上并检测')
    expect(nodeEngine.mock.calls[1]).toEqual(['colima-codex'])
    expect(text()).toContain('0.179.0')
    expect(btn('重新检测')).toBeTruthy()
  })

  it('全程不问这台 Mac 上那份', async () => {
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    await press('重新检测')
    for (const f of Object.values(local)) expect(f).not.toHaveBeenCalled()
  })

  it('没装 ⇒ 给「安装」,不给登录;装着时每两秒问一次进度,装完就停', async () => {
    vi.useFakeTimers()
    nodeEngine.mockResolvedValueOnce(MISSING)
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    expect(text()).toContain('那台机器上没有 codex')
    expect(host.querySelector('[data-engine-login]')).toBeNull()

    await press('在那台机器上安装')
    expect(nodeEngineInstall).toHaveBeenCalledWith('colima-codex')
    expect(btn('装着…')!.disabled).toBe(true)

    const tick = (): Promise<void> =>
      act(async () => {
        vi.advanceTimersByTime(2000)
        await flush()
      })
    // 一次没问成:节点还连着,安装照跑,已有的状态不许被盖掉。
    nodeEngine.mockResolvedValueOnce({ ok: false, why: '隧道断了' })
    await tick()
    expect(text()).toContain('进度没问到(隧道断了)')
    expect(btn('装着…')).toBeTruthy()

    nodeEngine.mockResolvedValueOnce(status({ install: { phase: 'done', version: '0.179.0' } }))
    await tick()
    expect(nodeEngine.mock.calls.at(-1)).toEqual(['colima-codex', true])
    expect(text()).toContain('装好了 0.179.0')
    expect(text()).not.toContain('进度没问到')

    const asked = nodeEngine.mock.calls.length
    await tick()
    expect(nodeEngine.mock.calls.length).toBe(asked)
  })

  // 装的那个 npm 是节点进程的子进程:节点没了它也就没了。还显示「装着…」的话按钮一直是灰的,没法重来。
  it('★ 装着的时候节点断开:不再当成还在装,说清可能中断了,能重新连', async () => {
    vi.useFakeTimers()
    nodeEngine.mockResolvedValueOnce(status({ install: { phase: 'installing' } }))
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    expect(btn('装着…')).toBeTruthy()
    nodeEngine.mockResolvedValueOnce({ ok: false, offline: true, why: OFFLINE })
    await act(async () => {
      vi.advanceTimersByTime(2000)
      await flush()
    })
    expect(text()).toContain('安装可能已经中断')
    expect(btn('装着…')).toBeUndefined()
    expect(btn('连上并检测')!.disabled).toBe(false)
    const asked = nodeEngine.mock.calls.length
    await act(async () => {
      vi.advanceTimersByTime(6000)
      await flush()
    })
    expect(nodeEngine.mock.calls.length).toBe(asked)
  })

  it('装失败 ⇒ 原话显示;后来在那台机器上手动装好了,重新检测后不再提那次失败', async () => {
    vi.useFakeTimers()
    // 升级失败时旧的那份还在,检测是好的 —— 这时失败照样要说。
    nodeEngine.mockResolvedValueOnce(status({ install: { phase: 'installing' } }))
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    const failed = status({ install: { phase: 'failed', error: 'npm: EACCES' } })
    nodeEngine.mockResolvedValueOnce(failed)
    await act(async () => {
      vi.advanceTimersByTime(2000)
      await flush()
    })
    expect(text()).toContain('没装成:npm: EACCES')
    nodeEngine.mockResolvedValueOnce(failed)
    await press('重新检测')
    expect(text()).not.toContain('没装成')
  })

  // 节点记着上一次安装的结局,不分是刚才还是几天前。
  it('★ 打开卡片时看到的旧结局:装成的不报喜,没装成的只在现在还用不了时说', async () => {
    nodeEngine.mockResolvedValueOnce(status({ install: { phase: 'done', version: '0.170.0' } }))
    await render(<NodeEnginePanel key="a" h={VM_CODEX} ownLogin />)
    expect(text()).toContain('0.179.0')
    expect(text()).not.toContain('装好了')
    nodeEngine.mockResolvedValueOnce({ ...MISSING, status: { ...(MISSING as { status: NodeEngineStatus }).status, install: { phase: 'failed', error: 'npm: EACCES' } } } as NodeEngineAnswer)
    await render(<NodeEnginePanel key="b" h={VM_CODEX} ownLogin />)
    expect(text()).toContain('没装成:npm: EACCES')
  })

  it('版本太旧 ⇒ 按钮叫「升级」;检测着的时候不让按安装', async () => {
    nodeEngine.mockResolvedValueOnce(status({ detect: { state: 'old', path: '/vm/bin/codex', version: '0.100.0', min: '0.170.0', hint: '太旧了' } }))
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    expect(btn('升级')!.disabled).toBe(false)
    nodeEngine.mockImplementationOnce(() => new Promise(() => {}))
    await press('重新检测')
    expect(btn('检测中…')).toBeTruthy()
    expect(btn('升级')!.disabled).toBe(true)
  })

  it('登录那一步没跑起来 ⇒ 说原因,登录状态不动', async () => {
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    nodeEngineLogin.mockRejectedValueOnce(new Error('终端开不出来'))
    await press('登录')
    expect(text()).toContain('登录没跑起来:终端开不出来')
    expect(host.querySelector('[data-engine-login]')?.getAttribute('data-state')).toBe('out')
    expect(btn('登录')!.disabled).toBe(false)
  })

  it('没登录 ⇒ 写出要在那台 VM 里跑的那条命令;登完换成新状态,并带上主进程那句话', async () => {
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    expect(text()).toContain('codex login --device-auth')
    expect(text()).toContain('Codex 登录(VM 里)')
    nodeEngineLogin.mockResolvedValueOnce({ message: 'VM 里登录好了。', login: { state: 'in', via: 'ChatGPT', subscription: true } })
    await press('登录')
    expect(nodeEngineLogin).toHaveBeenCalledWith('colima-codex')
    expect(host.querySelector('[data-engine-login]')?.getAttribute('data-state')).toBe('in')
    expect(text()).toContain('VM 里登录好了。')
    expect(text()).not.toContain('codex login --device-auth')
  })

  it('用着 key 账号 ⇒ 不画登录,说明用不到', async () => {
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin={false} />)
    expect(host.querySelector('[data-engine-login]')).toBeNull()
    expect(text()).toContain('用不到 VM 里的 ChatGPT 登录')
  })

  it('★ Cursor(组件由 Selena 装):装好了也能「重新安装」,但不说升级;登录只说开网址,不写长命令', async () => {
    const loginCommand = ['node', '/vm/node.cjs', 'cursor-host', 'login', '--sdk', '/vm/sdk', '--no-browser']
    nodeEngine.mockResolvedValueOnce(status({ detect: { state: 'ok', path: '/vm/sdk', version: '1.7.0' }, loginCommand }))
    await render(<NodeEnginePanel key="ok" h={VM_CURSOR} ownLogin />)
    expect(btn('重新检测')).toBeTruthy()
    // 检测只看盘上在不在,显示正常也可能是坏的。
    expect(btn('重新安装')!.disabled).toBe(false)
    for (const label of ['装最新版', '升级', '在那台机器上安装']) expect(btn(label), label).toBeUndefined()
    expect(text()).toContain('它给一个网址')
    expect(text()).not.toContain('cursor-host')
    expect(text()).not.toContain('代码')
    nodeEngine.mockResolvedValueOnce(status({ detect: { state: 'broken', path: '/vm/sdk', error: '加载不了' } }))
    await render(<NodeEnginePanel key="broken" h={VM_CURSOR} ownLogin />)
    expect(btn('重新安装')!.disabled).toBe(false)
  })

  it('IPC 抛错 ⇒ 说没问出来,不编状态', async () => {
    nodeEngine.mockRejectedValueOnce(new Error('桥断了'))
    await render(<NodeEnginePanel h={VM_CODEX} ownLogin />)
    expect(text()).toContain('没问出来:桥断了')
    expect(host.querySelector('.settings__hint--bad')).toBeTruthy()
  })
})

describe('远程节点卡', () => {
  const card = (h: Harness, accounts: Account[] = [CLAUDE_SUB, OA_KEY]): React.JSX.Element => (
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
  /** 向导展开后每一步的标题(Claude 的两格版本也用同一种小节,排在向导后面,截掉)。 */
  const steps = (): string[] => {
    const all = [...host.querySelectorAll('.harness__step-head .settings__label')].map((e) => e.textContent!.trim())
    const again = all.findIndex((t, i) => i > 0 && t.startsWith('①'))
    return again < 0 ? all : all.slice(0, again)
  }

  it('★ VM 上的 Codex:版本段是那台 VM 上的面板,账号写 VM 里自己的登录,一句 Claude 的登录都不提', async () => {
    await render(card(VM_CODEX))
    expect(nodeEngine).toHaveBeenCalledWith('colima-codex', true)
    expect(versionCheck).not.toHaveBeenCalled()
    expect(text()).toContain('账号 VM 里自己的 ChatGPT 登录')
    expect(text()).not.toMatch(/claude auth login|Claude 登录态|\/login/)
    expect(text()).toContain('允许这台节点上的 Codex 请这台 Mac 执行命令')
  })

  it('对照:VM 上的 Claude 仍是两格版本和它自己的登录说明', async () => {
    await render(card(VM))
    expect(versionCheck).toHaveBeenCalled()
    expect(nodeEngine).not.toHaveBeenCalled()
    expect(text()).toContain('Claude 登录态')
  })

  it('VM 上的 Claude 用着网关账号 ⇒ 不提 VM 里的 Claude 登录(用不到)', async () => {
    await render(card({ ...VM, layer: { accountId: 'gw' } }, [CLAUDE_SUB, { ...OA_KEY, id: 'gw', name: 'litellm', protocol: 'anthropic' }]))
    expect(text()).toContain('账号 litellm')
    expect(text()).not.toContain('Claude 登录态')
  })

  it('★ 换了 profile = 换了一台 VM:从头问,不留上一台的状态', async () => {
    await render(card(VM_CODEX))
    expect(text()).toContain('0.179.0')
    nodeEngine.mockResolvedValueOnce({ ok: false, offline: true, why: OFFLINE })
    await render(card({ ...VM_CODEX, transport: { kind: 'colima', profile: 'two', localPort: 8792 } }))
    expect(nodeEngine).toHaveBeenCalledTimes(2)
    expect(text()).not.toContain('0.179.0')
    expect(text()).toContain('还没连上')
  })

  it('额度那一格:Codex 自己报额度,也算有', async () => {
    const cap = (): string => [...host.querySelectorAll('.harness__cap')].find((e) => e.textContent!.includes('账号用量'))!.textContent!
    const withCaps = (o: Partial<HarnessCaps>): Promise<void> =>
      render(<HarnessCard h={VM_CODEX} caps={{ ...DEFAULT_HARNESS_CAPS, ...o }} base={DEFAULT_MODEL_CONFIG} accounts={[]} mcpTotal={0} busy={false} onPatch={async () => true} onDelete={() => {}} />)
    await withCaps({ usage: false, engineUsage: true })
    expect(cap()).toContain('✓')
    await withCaps({ usage: false, engineUsage: undefined })
    expect(cap()).toContain('✗')
  })

  it('钉了 key 账号 ⇒ 写账号名字,面板说明用不到 VM 里的登录', async () => {
    await render(card({ ...VM_CODEX, layer: { accountId: 'oa' } }))
    expect(text()).toContain('账号 OpenAI key')
    expect(text()).toContain('用不到 VM 里的 ChatGPT 登录')
  })

  it('★ 向导:Codex 没有「VM 里登录 Claude」,编号连着,最后指到下面那块;Claude 五步不变', async () => {
    await render(card(VM_CODEX))
    await press('打开向导')
    expect(steps()).toEqual(['① 看看家伙齐不齐', '② 把这台 VM 起起来', '③ 装 VM 里的运行时', '④ 装执行节点', '⑤ 装 Codex、登录 ChatGPT'])
    // 装执行节点会重启它:同一台 VM 上别的引擎的对话也断。
    expect(text()).toContain('都会断')
    await act(async () => root.unmount())
    root = createRoot(host)
    await render(card(VM))
    await press('打开向导')
    expect(steps()).toEqual(['① 看看家伙齐不齐', '② 把这台 VM 起起来', '③ 装 VM 里的运行时', '④ VM 里登录 Claude', '⑤ 装执行节点'])
  })
})

describe('新建节点:VM + Codex', () => {
  const set = async (el: HTMLInputElement, v: string): Promise<void> => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
    })
  }
  const field = (name: string): HTMLInputElement =>
    [...host.querySelectorAll('.mcp__secret')].find((d) => d.querySelector('.mcp__secret-name')?.textContent?.trim() === name)!.querySelector('input')!
  const flag = (): HTMLInputElement | null => host.querySelector('.mcp__flag input[type=checkbox]')

  async function openForm(): Promise<void> {
    await render(<HarnessSettings />)
    await press('＋ 新建节点')
    const sel = host.querySelector<HTMLSelectElement>('.mcp__add select')!
    await act(async () => {
      sel.value = 'codex'
      sel.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
    })
    await set(field('id'), 'vm-cx')
    await set(field('名字'), 'VM Codex')
  }

  it('★ 同一台 VM 上已有节点 ⇒ 端口跟它一样、不给改;交出去的是远程 Codex 记录', async () => {
    await openForm()
    expect(local.detectEngine).toHaveBeenCalledWith('codex')
    local.detectEngine.mockClear()
    await act(async () => {
      flag()!.click()
      await flush()
    })
    // 选了跑在 VM 里,就不再查这台 Mac 上装没装。
    expect(host.querySelector('[data-engine-detect]')).toBeNull()
    const port = field('本地端口')
    expect([port.value, port.disabled]).toEqual(['60790', true])
    expect(text()).toContain('「Colima」也在这台 VM 上')
    await press('登记')
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'vm-cx', runtime: 'codex', location: 'remote', transport: { kind: 'colima', profile: 'default', localPort: 60790 } })
    )
  })

  it('另一台 VM ⇒ 端口另给一个没人用的,能改', async () => {
    await openForm()
    await act(async () => {
      flag()!.click()
      await flush()
    })
    await set(field('colima profile'), 'two')
    const port = field('本地端口')
    expect(port.disabled).toBe(false)
    expect(Number(port.value)).toBeGreaterThan(60790)
    await press('登记')
    expect(create.mock.calls[0]![0].transport).toMatchObject({ profile: 'two', localPort: Number(port.value) })
  })
})
