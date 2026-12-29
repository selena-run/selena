// @vitest-environment jsdom
//
// 设置→诊断→能力总览:**逐项上下文占用**那一段(技能/外部工具各吃掉多少提示词额度)。
//
// 为什么要单独钉一份:这一段全部的价值在于它说的是**真话**,而它有三处特别容易在以后的
// 某次"顺手写简洁点"里被改成假话 —— 三处都不会报错,只会安静地误导人:
//
//   ① **没测到 ≠ 不占地方。** `contextCost` 只有点过「刷新」才有(`system/init` 不报这一段),
//      从真对话捡来的快照里它是空的。这时候画成「0」就是把"没测过"说成"不占地方"。
//   ② **省下的 ≠ 花掉的。** 被 tool search 挡在窗口外的工具 schema(实测 13656 tokens)
//      **不计入**总占用。把它加进总数、或者不加区分地列在某台 server 后面,就是把省下来的
//      报成正在花的 —— 而这恰好是用户会拿来做决定的那个数。
//   ③ **贵的要排在前面。** 这一节存在的理由就是回答"哪一份最贵";按字母序排等于把答案
//      藏在列表中间。
//
// 数字全部取自真回包(e2e/labs/_context-usage-probe.mjs 第三趟),不是编的。
//
// 变异验证(逐个改 audit-view.tsx 一行 → 跑本文件 → 精确还原):
//   S1 `{caps.contextCost && <ContextCostLine …>}` 的判断去掉        → T1 红(会拿 undefined 取属性)
//   S2 ContextCostLine 里把 deferredTokens 加进 totalTokens          → T2 红
//   S3 MCP chip 上「(按需)」那半去掉                                 → T3 红
//   S4 ChipGroup 里 `cost ? [...items].sort(…) : items` 改回 `items` → T4 红
//   S5 ChipGroup 里 `{t !== undefined && …}` 改成 `{t && …}`         → T5 红(0 tokens 的那份没了尾巴)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Capabilities, ContextCost } from '../../shared/mcp'

/** 真回包那一趟的形状:22 份技能合计 2859,两个 MCP 工具 582(全部 deferred),挡下 13656。 */
const COST: ContextCost = {
  totalTokens: 13801,
  maxTokens: 300000,
  deferredTokens: 582 + 13074,
  skills: [
    { name: 'cwc-makers:cardputer-buddy', tokens: 147 },
    { name: 'claude-security:scan', tokens: 154 },
    { name: 'example-plugin:example-command', tokens: 40 }
  ],
  mcpTools: [
    { name: 'mcp__probe__chunky', server: 'probe', tokens: 489, loaded: false },
    { name: 'mcp__probe__tiny', server: 'probe', tokens: 93, loaded: false }
  ]
}

const BASE: Capabilities = {
  tools: [],
  skills: ['cwc-makers:cardputer-buddy', 'claude-security:scan', 'example-plugin:example-command'],
  agents: [],
  mcpServers: [{ name: 'probe', status: 'connected', toolCount: 2 }],
  slashCommands: [],
  plugins: [],
  model: 'opus',
  permissionMode: 'default',
  version: '2.1.0',
  ok: true,
  capturedAt: '2026-09-17T10:00:00.000Z'
}

let caps: Capabilities = BASE
const api = { mcp: { capabilities: vi.fn(async () => caps) } }
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { CapabilitiesOverview } = await import('./audit-view')

let host: HTMLDivElement
let root: Root

async function mount(): Promise<void> {
  await act(async () => {
    root.render(<CapabilitiesOverview />)
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeEach(() => {
  caps = BASE
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** 那一行「上下文占用」的整段文字(没有就是空串)。 */
function costLine(): string {
  const rows = [...host.querySelectorAll('.caps__meta')]
  // 第一行是「引擎 vX · 记于 …」,占用是它之后那一行。
  return rows.length > 1 ? (rows[1]!.textContent ?? '') : ''
}

/** 技能 chip 的文本,按页面上的先后顺序。 */
function skillChips(): string[] {
  const groups = [...host.querySelectorAll('.caps__group')]
  const g = groups.find((x) => x.querySelector('.caps__group-title')?.textContent?.includes('技能'))
  return [...(g?.querySelectorAll('.caps__chip') ?? [])].map((c) => c.textContent ?? '')
}

describe('能力总览 · 逐项上下文占用', () => {
  it('T1 没测到:不画数,但要说清为什么没有 —— 纯留白会被读成"这个功能不存在"', async () => {
    caps = BASE // 没有 contextCost(= 挂载时读的磁盘缓存,init 消息不报这一段)
    await mount()
    const line = costLine()
    // ① 一个数都不许有 —— 画成 0 就是把"没测过"说成"不占地方"。
    expect(line).not.toMatch(/\d/)
    // ② 但必须自己解释留白,并且指向那个真能解决问题的动作(「刷新」)。
    //    这一条是实测踩出来的:默认进来这一段是空的,空得和改动前的面板一模一样。
    expect(line).toContain('刷新')
    // ③ 技能 chip 照常在,只是不带尾数 —— 少一段数,不是少半个面板。
    expect(skillChips()).toHaveLength(3)
    expect(skillChips().some((t) => t.includes('约'))).toBe(false)
  })

  it('T2 被挡在窗口外的那部分单独说,不混进总占用', async () => {
    caps = { ...BASE, contextCost: COST }
    await mount()
    const line = costLine()
    // 总占用报的是 13.8k(= totalTokens),**不是** 13801+13656。
    expect(line).toContain('13.8k')
    expect(line).not.toContain('27.5k')
    // 而"省下的"必须自己单独有一句,且措辞是「省下」不是「占用」。
    expect(line).toMatch(/按需加载省下[^]*13\.7k/)
  })

  it('T3 全是 deferred 的 server,后面要写明「按需」—— 否则会被读成正在花', async () => {
    caps = { ...BASE, contextCost: COST }
    await mount()
    const chip = [...host.querySelectorAll('.caps__chip--mcp')].find((c) => c.textContent?.includes('probe'))
    expect(chip, '没找到 probe 那枚 chip').toBeTruthy()
    expect(chip!.textContent).toContain('582')
    expect(chip!.textContent).toContain('按需')
  })

  it('T4 技能按占用从大到小排 —— 贵的那份要自己冒出来', async () => {
    caps = { ...BASE, contextCost: COST }
    await mount()
    const names = skillChips()
    // 154 > 147 > 40:scan 必须排在 cardputer-buddy 前面(入参里它排在后面)。
    expect(names[0]).toContain('claude-security:scan')
    expect(names[1]).toContain('cwc-makers:cardputer-buddy')
    expect(names[2]).toContain('example-plugin:example-command')
  })

  it('T5 真的是 0 tokens 的那份也要显示「约 0」,不能因为假值判断消失', async () => {
    caps = {
      ...BASE,
      skills: ['zero-skill'],
      contextCost: { ...COST, skills: [{ name: 'zero-skill', tokens: 0 }] }
    }
    await mount()
    expect(skillChips()[0]).toContain('约 0')
  })

  it('T6 快照里有某份技能、占用表里没有 —— 那一份不带尾数,但也不能消失', async () => {
    caps = {
      ...BASE,
      skills: ['a', 'b'],
      contextCost: { ...COST, skills: [{ name: 'a', tokens: 99 }] }
    }
    await mount()
    const names = skillChips()
    expect(names).toHaveLength(2)
    expect(names.find((t) => t.startsWith('a'))).toContain('约 99')
    expect(names.find((t) => t.startsWith('b'))).toBe('b')
  })
})
