// @vitest-environment jsdom
//
// 设置→连接→引擎:那张卡上的**能力矩阵**里的第三档 —— 「不适用」。
//
// 为什么单独钉一份:`hostExec` 在本机引擎上恒 false(它的"宿主"就是它自己),而 2026-08-26 之前
// 它和"这台引擎给不了某样能力"共用一个灰叉。屏幕上的结果是本机引擎那一排 17 枚绿勾 + 1 枚
// **看起来像功能缺失**的灰叉 —— 而那个"打开它"的开关对本机引擎压根不存在(harness-store 直接拒:
// 「本机引擎不需要宿主执行通道」)。人会去找一个不存在的开关,这是纯粹的误导。
//
// 守的是约定,不是像素:
//   ① 本机那张卡上,这一位**不是灰叉**(不许出现 `✗ 可请本机执行命令…`);
//   ② 理由**写在页面上**,不只挂在 title 上 —— 悬停才看得见的解释等于没解释;
//   ③ 远程引擎上这一位**照旧是灰叉**(那里它是一个真的、关着的开关,不是不适用),
//      而且开着的时候仍然是警示色(它是唯一一位"开着才要显眼"的)。
//
// 跟着 harness-transport-edit.test.tsx 的做法:文件级 jsdom,不引 @testing-library,
// 桥在 import 之前立好,所以 settings 的 import 是动态的。
//
// 变异验证(逐个改 settings.tsx 一行 → 跑本文件 → 精确还原):
//   S1 `na` 那一格从 hostExec 上删掉                          → T1/T2 红
//   S2 渲染里 `if (why) {…}` 那段删掉(回到只有 ✓/✗ 两档)   → T1/T2 红
//   S3 页面上那段理由(第二个 map)删掉,只留 title           → T2 红
//   S4 `na` 的判据写成恒真(不看 location)                    → T3 红

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Harness, HarnessCaps } from '../../shared/api'

const LOCAL: Harness = { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local', builtin: true }
const VM: Harness = {
  id: 'colima',
  name: 'Colima 执行节点',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'default', localPort: 60790 }
}

/** 每台引擎报什么 caps。默认:两台都是全绿 + hostExec 关(= DEFAULT_HARNESS_CAPS 的形状)。 */
let capsOf: Record<string, Partial<HarnessCaps>> = {}

const api = {
  platform: 'darwin',
  harness: {
    list: vi.fn(async () => [LOCAL, VM]),
    caps: vi.fn(async (id: string) => ({
      ...(await import('./harness-caps')).DEFAULT_HARNESS_CAPS,
      ...(capsOf[id] ?? {})
    })),
    update: vi.fn(),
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
  // 令牌不再按引擎分桶(设计文档 §1.1④),`HarnessSettings` 改为拉这张表。
  account: { list: vi.fn(async () => []) },
  // 只用来算「这台节点上可用的 MCP = N/M」的分母。
  mcp: { list: vi.fn(async (): Promise<unknown[]> => []) },
  // d6638a0(2026-09-03)给这一页加了 `ClaudeHomeMigrateField`,它一挂载就问这个。桩少一个
  // 键的代价不是"那一格不显示",而是 `window.api.auth` 是 undefined ⇒ 取属性直接抛 ⇒ 整棵树
  // 渲染不出来,本文件全红。回 null 是**故意**的:那颗组件 `if (!st) return null`,于是这一格
  // 整个不出现,不干扰这份测试要守的能力矩阵。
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

/** 展开清单里第 n 条记录的编辑卡(0 = 本机,1 = VM)。 */
async function openCard(n: number): Promise<void> {
  const rec = host.querySelectorAll('.harness__record')[n]
  const btn = [...rec.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑')
  await act(async () => {
    ;(btn as HTMLButtonElement).click()
    await Promise.resolve()
  })
}

/** 能力矩阵里那枚 chip(按名字末段匹配),回 [class, 文本]。 */
function chip(name: string): { cls: string; text: string } {
  const el = [...host.querySelectorAll('.harness__cap')].find((s) => s.textContent?.includes(name))
  expect(el, `矩阵里没有「${name}」这一枚`).toBeTruthy()
  return { cls: el!.className, text: el!.textContent ?? '' }
}

const HOST_EXEC = '可请本机执行命令'

beforeEach(() => {
  capsOf = {}
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('能力矩阵 · 不适用这一档', () => {
  it('★ T1 本机引擎的宿主执行通道:不是灰叉,是「不适用」', async () => {
    await mount()
    await openCard(0)
    const c = chip(HOST_EXEC)
    expect(c.cls, '不适用要有自己的样子,不能和"给不了"共用一个灰叉').toContain('harness__cap--na')
    expect(c.text, '✗ 会被读成"这台缺这个功能",而那个开关对本机引擎压根不存在').not.toContain('✗')
    expect(c.text).toContain('–')
  })

  it('★ T2 理由写在页面上,不是只挂在 title 里', async () => {
    await mount()
    await openCard(0)
    // 悬停才看得见的解释等于没解释:人看到那一枚灰的时候,结论已经下完了。
    expect(host.textContent).toContain('不适用,不是缺功能')
    expect(host.textContent).toContain('没有"宿主"可请')
  })

  it('★ T3 远程引擎上它照旧是一个真的开关:关着 = 灰叉,开着 = 警示色', async () => {
    await mount()
    await openCard(1)
    expect(chip(HOST_EXEC).text, '远程引擎上这一位是"关着的开关",不是不适用').toContain('✗')
    expect(chip(HOST_EXEC).cls).not.toContain('harness__cap--na')
  })

  it('★ T3b 远程引擎开着这条通道时是警示色(唯一一位"开着才要显眼")', async () => {
    capsOf = { colima: { hostExec: true } }
    await mount()
    await openCard(1)
    const c = chip(HOST_EXEC)
    expect(c.text).toContain('✓')
    expect(c.cls).toContain('harness__cap--warn')
  })

  it('其余各位不受影响:本机全绿,VM 上关着的那几位还是灰叉', async () => {
    capsOf = { colima: { fork: false, rewind: false, terminal: false, run: false, preview: false } }
    await mount()
    await openCard(0)
    expect(chip('分叉对话').text).toContain('✓')
    await openCard(1)
    for (const n of ['分叉对话', '回退项目文件', '终端', '运行命令', '预览']) {
      expect(chip(n).text, `${n} 该是灰叉`).toContain('✗')
      expect(chip(n).cls).not.toContain('harness__cap--na')
    }
  })
})

describe('可用 MCP 的个数', () => {
  it('VM 上差的那几个说清是「运维」档;不差就只有个数', async () => {
    api.mcp.list.mockResolvedValue([{ id: 'a' }, { id: 'b' }])
    capsOf = { local: { mcpUsable: 2 }, colima: { mcpUsable: 1 } }
    try {
      await mount()
      await openCard(0)
      expect(host.textContent).toContain('可用的 MCP = 2/2')
      expect(host.textContent).not.toContain('一律不让用')
      expect(host.textContent).not.toContain('不一定连得上')
      await openCard(1)
      // VM 上只说档位许不许用:连不连得上得到那边才知道,不能说成能用。
      expect(host.textContent).toContain('VM 上允许用的 MCP = 1/2(差的是「运维(高危)」档的')
      expect(host.textContent).toContain('命令只装在 Mac 上的,在 VM 里不一定连得上')
    } finally {
      api.mcp.list.mockResolvedValue([])
    }
  })
})
