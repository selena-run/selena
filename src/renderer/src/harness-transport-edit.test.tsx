// @vitest-environment jsdom
//
// 设置→连接→引擎:那张卡上的 **colima profile / 本地端口** 两格。
//
// 为什么单独钉一份:这两格在 2026-08-26 之前是**两行只读的字**,而那段说明还写着「这两样改了
// 要重新建立连接」—— 界面上却没有任何地方能改。store / IPC 从来都支持 `patch.transport`,
// 缺的从头到尾只是输入框。同一天 `colima-node.ts` 又新增了「本地口被占就自己往上挪并回写记录」,
// 于是端口这一格有了**第二个作者**(main 自己会写它),下面 T5 守的就是这个。
//
// 守的是约定,不是像素:
//   ① 两格必须**一起送**(`HarnessTransport` 是整块替换的,只送一格 = 把另一格抹成 undefined);
//   ② 没改就别送(每次 blur 都发一次 patch = 每次都 `forgetHarnessRuntime`,等于焦点扫过去
//      就把正在跑的隧道丢掉一次);
//   ③ 非法输入不送、草稿退回现状 —— 输入框里留着一个没存进去的数,就是下一次「界面一个数、
//      实际另一个数」;
//   ④ 被 main 拒了(端口撞车 / 填了 8790)也一样退回,并且把 main 的原话显示出来;
//   ⑤ 记录从外面变了(自动避让回写),这两格要跟着变。
//
// 跟着 project-engine.test.tsx 的做法:文件级 jsdom,**不引 @testing-library**,直接
// react-dom/client;桥必须在 import 之前立好,所以 import 是动态的。
//
// 变异验证(逐个改 settings.tsx 一行 → 跑本文件 → 精确还原,五个都真的变红):
//   S1 `saveTransport` 里去掉 `if (p === colima.profile && n === colima.localPort) return`  → T2 红
//   S2 越界判断 `n < 1024 || n > 65535` 删掉                                                → T3 红
//   S3 `.then((ok) => { if (!ok) rollback() })` 整段删掉                                     → T4 红
//   S4 同步用的那个 useEffect 删掉                                                           → T5 红
//   S5 patch 改成只送端口(`{ transport: { kind:'colima', localPort:n } }` + as any)         → T1 红

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Harness, HarnessMutateOutcome } from '../../shared/api'
import type { HarnessPatch } from '../../shared/harness'

const LOCAL: Harness = { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local', builtin: true }
const VM: Harness = {
  id: 'colima',
  name: 'Colima 执行节点',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'default', localPort: 60790 }
}

let harnesses: Harness[] = [LOCAL, VM]
/** `harness.update` 回什么。默认:照 patch 改一遍(和 store 的成功路径同形)。 */
let updateOut: ((id: string, patch: HarnessPatch) => HarnessMutateOutcome) | null = null

const listFn = vi.fn(async () => harnesses)
const capsFn = vi.fn(async (_id: string) => (await import('./harness-caps')).DEFAULT_HARNESS_CAPS)
const updateFn = vi.fn(async (id: string, patch: HarnessPatch): Promise<HarnessMutateOutcome> => {
  if (updateOut) return updateOut(id, patch)
  harnesses = harnesses.map((h) => (h.id === id ? { ...h, ...(patch as Partial<Harness>) } : h))
  return { ok: true, harnesses }
})

const api = {
  platform: 'darwin',
  harness: {
    list: listFn,
    caps: capsFn,
    update: updateFn,
    remove: vi.fn(),
    create: vi.fn(),
    provisionAuthCommand: vi.fn(async () => ''),
    onProvisionLog: () => () => {},
    // 版本两格(2026-10-22 加的 `HarnessVersionPanel`)一展开卡片就问这四条。桩少一条的
    // 代价不是"那一段不显示",而是 `undefined(...)` 在一个 async 回调里抛 ⇒ 未捕获的
    // rejection 刷满本文件的报告(实测 10 条),而测试本身照样绿 —— 最难查的那种噪声。
    // 回 unknown 是**故意**的:那一格只显示一句"问不出来",不出任何按钮,不干扰这份测试。
    versionCheck: vi.fn(async () => ({
      harnessId: 'colima',
      verdict: { kind: 'unknown' as const, why: '测试桩' },
      node: null,
      control: null,
      binWarning: null
    })),
    versionUpstream: vi.fn(async () => ({
      harnessId: 'colima',
      verdict: { kind: 'unknown' as const, why: '测试桩' },
      upstream: null
    })),
    versionInstall: vi.fn(),
    versionInstallStatus: vi.fn()
  },
  project: { list: vi.fn(async () => ({ projects: [], currentProjectId: '' })) },
  model: { status: vi.fn(async () => ({ config: (await import('../../shared/model-config')).DEFAULT_MODEL_CONFIG })) },
  account: { list: vi.fn(async () => []) },
  mcp: { list: vi.fn(async () => []) },
  // d6638a0(2026-09-03)给这一页加了 `ClaudeHomeMigrateField`,它一挂载就问这个。桩少一个
  // 键的代价不是"那一格不显示",而是 `window.api.auth` 是 undefined ⇒ 取属性直接抛 ⇒ 整棵树
  // 渲染不出来,本文件全红。回 null 是**故意**的:那颗组件 `if (!st) return null`,于是这一格
  // 整个不出现,不干扰这份测试要守的 transport 两格。
  auth: { claudeHomePlan: vi.fn(async () => null) }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom 没有 ResizeObserver,而设置页里的分组标题走 `motion.ts` 的自适应换行(它 observe 容器)。
// 空实现足够:这份测试一个像素都不看,量出来的宽度是多少无所谓 —— 只要别在 layout effect 里抛。
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const { HarnessSettings } = await import('./harness-settings')

// ── 渲染台 ────────────────────────────────────────────────────────────────────

let host: HTMLDivElement
let root: Root

/** 挂上去,并把 list/caps/project/model 那四个 promise 冲干净。 */
async function mount(): Promise<void> {
  await act(async () => {
    root.render(<HarnessSettings />)
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** 按第一颗文字匹配的按钮。 */
async function press(label: string): Promise<void> {
  const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
  expect(btn, `没有「${label}」这颗按钮`).toBeTruthy()
  await act(async () => {
    ;(btn as HTMLButtonElement).click()
    await Promise.resolve()
  })
}

/** 把 VM 那张卡展开(清单里第二条记录的「编辑」)。 */
async function openVmCard(): Promise<void> {
  const rec = host.querySelectorAll('.harness__record')[1]
  const btn = [...rec.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑')
  await act(async () => {
    ;(btn as HTMLButtonElement).click()
    await Promise.resolve()
  })
}

/** 按名字拿卡上的一格输入框(`.mcp__secret` 那种「名字 + input」的形状)。 */
function field(name: string): HTMLInputElement {
  const row = [...host.querySelectorAll('.mcp__secret')].find(
    (d) => d.querySelector('.mcp__secret-name')?.textContent?.trim() === name
  )
  expect(row, `卡上没有「${name}」这一格`).toBeTruthy()
  const input = row!.querySelector('input')
  expect(input, `「${name}」那一格没有 input`).toBeTruthy()
  return input as HTMLInputElement
}

/** 往一格里填字并让它失焦(落盘发生在 onBlur,不是 onChange)。 */
async function typeAndBlur(name: string, value: string): Promise<void> {
  const input = field(name)
  await act(async () => {
    // React 的受控 input:直接改 .value 绕不过它的 value tracker,得走原型上的 setter
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await Promise.resolve()
  })
  await act(async () => {
    // React 的 onBlur 挂的是**冒泡的 `focusout`**,不是原生 `blur`(那个不冒泡,React 收不到)
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
  })
}

beforeEach(() => {
  harnesses = [LOCAL, VM]
  updateOut = null
  listFn.mockClear()
  updateFn.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('引擎卡 · colima 承载(profile / 本地端口)', () => {
  it('★ T1 改端口:两格一起送,不是只送改动的那一格', async () => {
    await mount()
    await openVmCard()
    await typeAndBlur('本地端口', '60999')
    expect(updateFn).toHaveBeenCalledTimes(1)
    // 整块替换 —— profile 必须原样带上。只送 localPort 的话,`coerceTransport` 那头会拿到一份
    // 没有 profile 的 colima transport(⇒ 整条 transport 被丢掉 ⇒ 远程记录变成废记录)。
    expect(updateFn.mock.calls[0][1]).toEqual({ transport: { kind: 'colima', profile: 'default', localPort: 60999 } })
  })

  it('★ T1b 改 profile 也一样:端口原样带上', async () => {
    await mount()
    await openVmCard()
    await typeAndBlur('colima profile', 'stable')
    expect(updateFn.mock.calls[0][1]).toEqual({ transport: { kind: 'colima', profile: 'stable', localPort: 60790 } })
  })

  it('★ T2 没改就别送 —— 焦点扫过去不等于改配置', async () => {
    await mount()
    await openVmCard()
    // 每发一次 patch,main 那边都会 `forgetHarnessRuntime` 把隧道丢掉重连。焦点路过一格
    // 就重连一次是不能接受的。
    await typeAndBlur('本地端口', '60790')
    await typeAndBlur('colima profile', 'default')
    expect(updateFn).not.toHaveBeenCalled()
  })

  // 没有「填字母」那一档:`type=number` 的 value setter 自己会把非数字吃成空串,
  // 到 `saveTransport` 手上时它和「空」是同一个输入。
  it.each([
    ['空', ''],
    ['小数', '60790.5'],
    ['特权口', '80'],
    ['越界', '70000']
  ])('★ T3 端口填「%s」:不送,草稿退回现状', async (_label, bad) => {
    await mount()
    await openVmCard()
    await typeAndBlur('本地端口', bad)
    expect(updateFn, '这种值送下去只会换回一句更笼统的错').not.toHaveBeenCalled()
    // 退回**现状**而不是留着 —— 留着就是「界面一个数、实际另一个数」,而这正是整套端口改动在防的病
    expect(field('本地端口').value).toBe('60790')
  })

  it('★ T4 main 拒了(端口撞车):草稿退回,而且拒绝理由照原文显示', async () => {
    // 这条路真实存在:`portTakenBy` 和 `rejectLocalPort`(填了 8790)都会这样拒。
    // 拒绝理由只有 main 看得见整张表,UI 编不出来 —— 所以必须显示它的原话。
    const why = '本地端口 60999 被节点「另一台」占了 —— 两台共用一个口的症状是「连的是 B、活全在 A 上」。'
    updateOut = () => ({ ok: false, error: why, harnesses })
    await mount()
    await openVmCard()
    await typeAndBlur('本地端口', '60999')
    expect(updateFn).toHaveBeenCalledTimes(1)
    expect(field('本地端口').value, '没写进去的数不许留在框里').toBe('60790')
    expect(host.textContent).toContain(why)
  })

  it('★ T5 记录被 main 改了(端口自动避让回写):这两格跟着变', async () => {
    // `startNode` 撞上占用时会自己往上挪一个**并回写记录**。卡片停在旧数上 = 人看到的端口
    // 和真正在跑的那个不是一个 —— 回写这件事本身就是为了消灭这种分叉,UI 不跟就白回写了。
    await mount()
    await openVmCard()
    expect(field('本地端口').value).toBe('60790')
    // 用「设为默认」这条无关的路把新的引擎表灌回来(settle 会整张换掉),模拟 main 侧的改动
    updateOut = () => ({
      ok: true,
      harnesses: [LOCAL, { ...VM, transport: { kind: 'colima', profile: 'default', localPort: 60791 } }]
    })
    await press('设为默认')
    expect(field('本地端口').value).toBe('60791')
  })

  it('端口那一格连着一句「不能填 8790」的理由 —— 不是光秃秃一个输入框', async () => {
    // 这个坑没有任何本地报错能提前挡住(填 8790 时 `/health` 有应答、只有 instanceId 对不上),
    // 所以理由必须写在人正要填的那一格旁边。
    await mount()
    await openVmCard()
    const { HARNESS_VM_PORT } = await import('../../shared/harness')
    expect(host.textContent).toContain(String(HARNESS_VM_PORT))
    expect(host.textContent).toContain('lima')
  })

  it('本机那台没有这两格 —— 它压根没有 transport', async () => {
    await mount()
    const rec = host.querySelectorAll('.harness__record')[0]
    const btn = [...rec.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑')
    await act(async () => {
      ;(btn as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const names = [...host.querySelectorAll('.mcp__secret-name')].map((s) => s.textContent?.trim())
    expect(names).not.toContain('本地端口')
    expect(names).not.toContain('colima profile')
  })
})
