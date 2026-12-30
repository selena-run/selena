// @vitest-environment jsdom
//
// 设置→连接→节点:那张卡上的**版本两格 + 一键升级**
// (设计文档)。
//
// 判据本身是纯函数,已经在 `shared/harness-version.test.ts` 钉死了。这一份守的是**界面没
// 把正确的判据用错**,也就是那几条只在渲染层才成立的约定:
//
//   ① 展开卡片自动查的那一趟必须 `ifLive: true` —— 否则"我点开设置页看看"会变成
//      "我启动了一台虚拟机"(默认路径是 `ensureColimaNode`,分钟级);
//   ② 人按「检查」那一趟**不能**是 true —— 那一次他要的就是答案,十几秒也认;
//   ③ 第二格的左端必须是**第一格读到的节点磁盘版本**,不是控制面那个数;
//   ④ 按钮装的那个版本:第一格装控制面那份、第二格装 registry 那份 —— 两格的目标不同,
//      串了的话人按的是一颗写着 A 装了 B 的按钮;
//   ⑤ `ahead`(节点比控制面新)**不给**按钮 —— 那颗按钮只会把节点往回降;
//   ⑥ `unknown` 不给按钮,而且那句话要走 `--bad` 档:读不到绝不能画成中性,那会让人**停止检查**;
//   ⑦ 一趟升级收场后自动重查 —— 这是"装完了还没生效"能自动变成「要重启」的唯一通路;
//   ⑧ 本机节点一条版本 IPC 都不发;
//   ⑨ 「要重启」那一格的按钮必须打在 `provisionNode` 上 —— 向导里**只有第 ⑤ 步**在
//      `deployNode` 之前驱逐运行时缓存,别的步骤点了等于什么也没发生。
//
// 做法跟 harness-transport-edit.test.tsx 一样:文件级 jsdom,不引 @testing-library,
// 桥必须在 import 之前立好 ⇒ 动态 import。
//
// 变异验证(逐条改 harness-settings.tsx → 跑本文件 → 精确还原;六条都真的变红):
//   V1 自动那趟 `run(true)` 改成 `run(false)`                        → T1 红
//   V2 「检查」按钮改成 `run(true)`                                   → T2 红
//   V3 `versionUpstream(h.id, r.node?.sdkOnDisk…)` 改成传 `r.control` → T3 红
//   V4 `nodeCell` 的 behind 分支 `target: v.control` 改成 `v.node`    → T4 红
//   V5 `nodeCell` 的 ahead 分支补上 `target: v.control`               → T5 红
//   V6 收场自动重查那个 useEffect 整段删掉                            → T7 红
//   V7 `nodeCell` 的 needs-restart 分支去掉 `restart: true`           → T9 + T10 红
//   V8 重启成功后那趟 `run(false)` 改成 `run(true)`                   → T9 红
//   V9 `if (!r.ok) … else run(false)` 改成失败也照样 `run(false)`     → T10 红

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Harness } from '../../shared/api'
import type { NodeVersionReport, SdkInstallAnswer, UpstreamReport } from '../../shared/harness-version'
import type { ProvisionResult } from '../../shared/api/harness'

const LOCAL: Harness = { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local', builtin: true }
const VM: Harness = {
  id: 'colima',
  name: 'Colima 执行节点',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'default', localPort: 60790 }
}

/** 节点那几格读数的底版。各用例只改它要考的那一两格。 */
const READ = {
  sdkOnDisk: '0.3.245',
  sdkAtBoot: '0.3.245',
  claudeBin: '/home/u/selena-node/node_modules/.bin/claude',
  claudeVersion: '2.0.14',
  binSource: 'bundled'
} as const

/** 第一格:节点 0.3.245、控制面 0.3.308 ⇒ behind。这是 2026-10-22 那次事故的真实读数。 */
let checkOut: NodeVersionReport = {
  harnessId: 'colima',
  verdict: { kind: 'behind', node: '0.3.245', control: '0.3.308' },
  node: { ...READ },
  control: '0.3.308',
  binWarning: null
}
/** 第二格:节点 0.3.245、镜像上最新 0.3.308 ⇒ upgradable。 */
let upstreamOut: UpstreamReport = {
  harnessId: 'colima',
  verdict: { kind: 'upgradable', node: '0.3.245', latest: '0.3.308' },
  upstream: { latest: '0.3.308', registry: 'https://registry.npmmirror.com', error: null }
}
let installOut: SdkInstallAnswer = { ok: true, state: { phase: 'installing', version: '0.3.308' } }
let statusOut: SdkInstallAnswer = { ok: true, state: { phase: 'installing', version: '0.3.308' } }

/** 重启走的是向导第 ⑤ 步那条**已有**的 IPC(它在 deployNode 之前驱逐运行时缓存)。 */
let provisionOut: ProvisionResult = { ok: true, command: 'ssh … selena-harness-node.cjs', output: '' }

const checkFn = vi.fn(async (_id: string, _ifLive?: boolean) => checkOut)
const upstreamFn = vi.fn(async (_id: string, _nodeSdk: string | null, _ifLive?: boolean) => upstreamOut)
const installFn = vi.fn(async (_id: string, _v: string) => installOut)
const statusFn = vi.fn(async (_id: string) => statusOut)
const provisionFn = vi.fn(async (_id: string) => provisionOut)

const api = {
  platform: 'darwin',
  harness: {
    list: vi.fn(async () => [LOCAL, VM]),
    caps: vi.fn(async (_id: string) => (await import('./harness-caps')).DEFAULT_HARNESS_CAPS),
    update: vi.fn(),
    remove: vi.fn(),
    create: vi.fn(),
    provisionAuthCommand: vi.fn(async () => ''),
    onProvisionLog: () => () => {},
    versionCheck: checkFn,
    versionUpstream: upstreamFn,
    versionInstall: installFn,
    versionInstallStatus: statusFn,
    provisionNode: provisionFn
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

// ── 渲染台 ────────────────────────────────────────────────────────────────────

let host: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function mount(): Promise<void> {
  await act(async () => {
    root.render(<HarnessSettings />)
    await Promise.resolve()
  })
  await flush()
}

/** 展开第 n 张卡(0 = 本机,1 = VM)。 */
async function openCard(n: number): Promise<void> {
  const rec = host.querySelectorAll('.harness__record')[n]
  const btn = [...rec.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑')
  await act(async () => {
    ;(btn as HTMLButtonElement).click()
    await Promise.resolve()
  })
  await flush()
}

/** 按文字找按钮(前缀匹配 —— 升级那颗带着版本号)。 */
function btn(prefix: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(prefix)) as
    | HTMLButtonElement
    | undefined
}

async function press(prefix: string): Promise<void> {
  const b = btn(prefix)
  expect(b, `没有「${prefix}…」这颗按钮`).toBeTruthy()
  await act(async () => {
    ;(b as HTMLButtonElement).click()
    await Promise.resolve()
  })
  await flush()
}

/** 版本那两格的 DOM(`.harness__step`,colima 向导也用这个类 —— 所以按标题认)。 */
function cell(titlePrefix: string): HTMLElement {
  const el = [...host.querySelectorAll('.harness__step')].find((d) =>
    d.querySelector('.settings__label')?.textContent?.startsWith(titlePrefix)
  )
  expect(el, `卡上没有「${titlePrefix}…」这一格`).toBeTruthy()
  return el as HTMLElement
}

beforeEach(() => {
  checkOut = {
    harnessId: 'colima',
    verdict: { kind: 'behind', node: '0.3.245', control: '0.3.308' },
    node: { ...READ },
    control: '0.3.308',
    binWarning: null
  }
  upstreamOut = {
    harnessId: 'colima',
    verdict: { kind: 'upgradable', node: '0.3.245', latest: '0.3.308' },
    upstream: { latest: '0.3.308', registry: 'https://registry.npmmirror.com', error: null }
  }
  installOut = { ok: true, state: { phase: 'installing', version: '0.3.308' } }
  statusOut = { ok: true, state: { phase: 'installing', version: '0.3.308' } }
  provisionOut = { ok: true, command: 'ssh … selena-harness-node.cjs', output: '' }
  checkFn.mockClear()
  upstreamFn.mockClear()
  installFn.mockClear()
  statusFn.mockClear()
  provisionFn.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('节点卡 · 版本两格', () => {
  it('★ T1 展开就查一次,而且只问**已经连着**的节点(ifLive)', async () => {
    await mount()
    await openCard(1)
    expect(checkFn).toHaveBeenCalledTimes(1)
    // 这一位是整条路上最贵的那个默认值:缺席 = 可以 `colima start`。
    expect(checkFn.mock.calls[0][1]).toBe(true)
    expect(upstreamFn.mock.calls[0][2]).toBe(true)
  })

  it('★ T2 按「检查」那一趟不带 ifLive —— 这一次允许把 VM 叫起来', async () => {
    await mount()
    await openCard(1)
    checkFn.mockClear()
    upstreamFn.mockClear()
    await press('检查')
    expect(checkFn).toHaveBeenCalledTimes(1)
    expect(checkFn.mock.calls[0][1]).toBe(false)
    expect(upstreamFn.mock.calls[0][2]).toBe(false)
  })

  it('★ T3 第二格的左端是节点磁盘上那份,不是控制面那份', async () => {
    await mount()
    await openCard(1)
    // 传控制面那个数的话,第二格比的就变成了"控制面 vs 节点的 registry" —— 一个谁也不关心
    // 的组合,而且在节点落后时会正好报出「已是最新」。
    expect(upstreamFn.mock.calls[0][1]).toBe('0.3.245')
  })

  it('★ T4 第一格 behind:按钮装的是**控制面**那个版本', async () => {
    await mount()
    await openCard(1)
    const one = cell('① ')
    const b = [...one.querySelectorAll('button')][0]
    expect(b?.textContent).toContain('0.3.308')
    await press('把节点升到 0.3.308')
    expect(installFn).toHaveBeenCalledWith('colima', '0.3.308')
  })

  it('★ T5 第一格 ahead(节点比控制面新):不给按钮 —— 那颗只会把它降回去', async () => {
    checkOut = { ...checkOut, verdict: { kind: 'ahead', node: '0.3.400', control: '0.3.308' } }
    upstreamOut = { ...upstreamOut, verdict: { kind: 'current', version: '0.3.400' } }
    await mount()
    await openCard(1)
    expect(cell('① ').querySelectorAll('button').length).toBe(0)
    expect(cell('② ').querySelectorAll('button').length).toBe(0)
  })

  it('★ T6 问不出来:不给按钮,而且那句话是 --bad 档(读不到不许画成中性)', async () => {
    checkOut = {
      harnessId: 'colima',
      verdict: { kind: 'unknown', why: '连不上节点「colima」—— 它没开机,或者隧道断了' },
      node: null,
      control: '0.3.308',
      binWarning: null
    }
    upstreamOut = {
      harnessId: 'colima',
      verdict: { kind: 'unknown', why: '读不到这台节点装的 SDK 版本' },
      upstream: null
    }
    await mount()
    await openCard(1)
    const one = cell('① ')
    expect(one.querySelectorAll('button').length).toBe(0)
    expect(one.textContent).toContain('它没开机')
    // 这一条守的是"灰格子"那种失效:一个看着中性的"问不出来"会让人停止检查。
    expect(one.querySelector('.settings__hint--bad')).toBeTruthy()
    expect(one.querySelector('.harness__step-state--bad')).toBeTruthy()
  })

  it('★ T7 一趟升级收场后自动重查 —— 第一格自己翻成「要重启」', async () => {
    vi.useFakeTimers()
    await mount()
    await openCard(1)
    await press('把节点升到 0.3.308')

    // 装完了:磁盘变了、进程里那份没变。判据会据此出 needs-restart —— 界面不需要别的字段。
    statusOut = { ok: true, state: { phase: 'done', version: '0.3.308', installed: '0.3.308', needsRestart: true } }
    checkOut = {
      harnessId: 'colima',
      verdict: { kind: 'needs-restart', onDisk: '0.3.308', atBoot: '0.3.245' },
      node: { ...READ, sdkOnDisk: '0.3.308' },
      control: '0.3.308',
      binWarning: null
    }
    const before = checkFn.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(statusFn).toHaveBeenCalled()
    expect(checkFn.mock.calls.length).toBeGreaterThan(before)
    expect(cell('① ').textContent).toContain('要重启')
    // 「装好了」那句必须把"还没生效"说出来 —— npm 换的是磁盘上的文件,进程还拿着旧 inode。
    expect(host.textContent).toContain('没生效')
  })

  it('★ T8 本机节点:一条版本 IPC 都不发', async () => {
    await mount()
    await openCard(0)
    expect(checkFn).not.toHaveBeenCalled()
    expect(upstreamFn).not.toHaveBeenCalled()
    // 而且要说清楚为什么没有这两格,不是留一片空白。
    expect(host.textContent).toContain('没有独立的依赖树')
  })

  // ── 重启那半(2026-10-23 补)────────────────────────────────────────────────
  //
  // 这两条守的是一个**曾经发生过**的失效:第一格的 needs-restart 分支原先只写了一句
  // 「去 colima 向导里重连一次」,而向导里只有第 ⑤ 步会驱逐运行时缓存,照着①②③④做
  // 等于什么也没发生 —— 界面许了一个它兑现不了的诺。所以这里钉的不是"有颗按钮",
  // 是**它打到哪条 IPC 上**。

  it('★ T9 「要重启」那一格给得出重启按钮,而且打的是 provisionNode(唯一会驱逐运行时缓存的那条)', async () => {
    checkOut = {
      harnessId: 'colima',
      verdict: { kind: 'needs-restart', onDisk: '0.3.308', atBoot: '0.3.245' },
      node: { ...READ, sdkOnDisk: '0.3.308' },
      control: '0.3.308',
      binWarning: null
    }
    await mount()
    await openCard(1)

    const one = cell('① ')
    expect(one.textContent).toContain('要重启')
    const before = checkFn.mock.calls.length
    await press('重推并重启')

    expect(provisionFn).toHaveBeenCalledTimes(1)
    expect(provisionFn.mock.calls[0][0]).toBe('colima')
    // 重启完必须**自己再查一遍**:不查的话那一格会一直停在「要重启」,人会以为没成。
    // 而且这一趟不许带 ifLive —— 刚拆过隧道,带上它只会得到一句「连不上」。
    expect(checkFn.mock.calls.length).toBeGreaterThan(before)
    expect(checkFn.mock.calls[checkFn.mock.calls.length - 1][1]).toBe(false)
    // 代价要写在脸上:这颗按钮会掐断那台机器上在跑的一切。
    expect(host.textContent).toContain('掐断')
  })

  it('★ T10 重启失败:原始输出留在页面上,而且**不**假装查过一遍', async () => {
    checkOut = {
      harnessId: 'colima',
      verdict: { kind: 'needs-restart', onDisk: '0.3.308', atBoot: '0.3.245' },
      node: { ...READ, sdkOnDisk: '0.3.308' },
      control: '0.3.308',
      binWarning: null
    }
    provisionOut = {
      ok: false,
      command: 'ssh colima … node selena-harness-node.cjs',
      output: 'ssh: connect to host 127.0.0.1 port 60790: Connection refused',
      reason: 'VM 没在跑'
    }
    await mount()
    await openCard(1)
    const before = checkFn.mock.calls.length
    await press('重推并重启')

    expect(host.textContent).toContain('VM 没在跑')
    // 一句 reason 不够查:这一步跨 ssh + npm + ws 三段,真正能定位的是下面那段原始输出。
    expect(host.querySelector('.harness__provision-out')?.textContent).toContain('Connection refused')
    // 失败了还去重查 = 拿一份和重启无关的读数盖掉错误现场。
    expect(checkFn.mock.calls.length).toBe(before)
  })
})
