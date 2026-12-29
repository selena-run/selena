// @vitest-environment jsdom
//
// ModelPicker 按引擎收窄(多引擎 P0 G,方案稿 §4.4 R2 / §3.3):
//  - `modes`:只画引擎提供的那几档;当前档不在里面时显示**实际会跑的那档**并说一句,不悄悄换;
//  - `caps`:setModel / setEffort / setMode 为 false 的那一组整块不画。
// 两个 prop 缺席 = 今天(四档全有、三组都在)—— 第一条用例钉住这一点,Claude 路径行为不变。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AgentMode, ModelChoice } from '../../shared/agent'
import { ENGINES } from '../../shared/engines'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

const { ModelPicker } = await import('./chat-views')
const { runtimeForHarness } = await import('./harness-caps')

const LIST: ModelChoice[] = [
  { id: '', name: 'Default', desc: 'x' },
  { id: 'a', name: 'Model A', desc: 'y' }
]

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.innerHTML = ''
})

type Extra = { models?: ModelChoice[]; fast?: boolean; onFastChange?: (on: boolean) => void; modes?: readonly AgentMode[]; caps?: { setModel: boolean; setEffort: boolean; setMode: boolean } }
function mount(mode: AgentMode, extra: Extra = {}): HTMLElement {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => {
    root!.render(
      <ModelPicker
        models={LIST}
        value=""
        onChange={vi.fn()}
        effort="high"
        onEffortChange={vi.fn()}
        mode={mode}
        onModeChange={vi.fn()}
        allowAll={false}
        onAllowAllChange={vi.fn()}
        cycleHint="⇧Tab"
        {...extra}
      />
    )
  })
  act(() => host.querySelector<HTMLButtonElement>('.picker__btn')!.click())
  return host
}

const modeButtons = (h: HTMLElement): string[] => [...h.querySelectorAll('.modeseg__b')].map((b) => b.textContent ?? '')
const activeMode = (h: HTMLElement): string => h.querySelector('.modeseg__b.is-active')?.textContent ?? ''

describe('ModelPicker — 按引擎收窄', () => {
  it('★ 不传 modes / caps = 今天:四档、模型列表、用心程度轨道、按钮上的用心程度都在', () => {
    const h = mount('auto')
    expect(modeButtons(h)).toEqual(['谨慎', '放手做', '先给方案', '智能'])
    expect(activeMode(h)).toBe('智能')
    expect(h.querySelectorAll('.picker__menu--model .picker__opt')).toHaveLength(2)
    expect(h.querySelector('.modes__effort')).not.toBeNull()
    expect(h.querySelector('.picker__btn-effort')).not.toBeNull()
  })

  it('★ Codex 的模式表:没有「智能」;会话记着 auto 时高亮「放手做」并说明,不显示一个不会生效的档', () => {
    const h = mount('auto', { modes: ENGINES.codex.modes })
    expect(modeButtons(h)).toEqual(['谨慎', '放手做', '先给方案'])
    expect(activeMode(h)).toBe('放手做')
    expect(h.textContent).toContain('这个引擎没有「智能」,按「放手做」跑')
    // 按钮的 aria-label 说的也是实际那档
    expect(h.querySelector('.picker__btn')!.getAttribute('aria-label')).toContain('工作方式:放手做')
  })

  it('引擎有这一档时不出降级说明', () => {
    const h = mount('plan', { modes: ENGINES.codex.modes })
    expect(activeMode(h)).toBe('先给方案')
    expect(h.textContent).not.toContain('这个引擎没有')
  })

  it('caps.setEffort=false:轨道和按钮上的用心程度都不画,模型和模式还在', () => {
    const h = mount('edit', { caps: { setModel: true, setEffort: false, setMode: true } })
    expect(h.querySelector('.modes__effort')).toBeNull()
    expect(h.querySelector('.picker__btn-effort')).toBeNull()
    expect(h.querySelectorAll('.picker__menu--model .picker__opt')).toHaveLength(2)
    expect(modeButtons(h)).toHaveLength(4)
  })

  it('caps.setModel=false:模型列表整块不画(连标题),轨道和模式还在', () => {
    const h = mount('edit', { caps: { setModel: false, setEffort: true, setMode: true } })
    expect(h.querySelectorAll('.picker__menu--model .picker__opt')).toHaveLength(0)
    expect(h.textContent).not.toContain('选择模型')
    expect(h.querySelector('.modes__effort')).not.toBeNull()
  })

  it('caps.setMode=false:工作方式分段整块不画', () => {
    const h = mount('edit', { caps: { setModel: true, setEffort: true, setMode: false } })
    expect(h.querySelector('.modeseg')).toBeNull()
    expect(h.textContent).not.toContain('工作方式')
  })
})

describe('harness-caps — runtimeForHarness', () => {
  const HS = [
    { id: 'local', runtime: 'claude-code' as const },
    { id: 'cx', runtime: 'codex' as const }
  ]
  it('按 harness 的 runtime 查表;找不到的 id 回落到 claude-code(= 今天)', () => {
    expect(runtimeForHarness('cx', HS)).toBe('codex')
    expect(runtimeForHarness('gone', HS)).toBe('claude-code')
    expect(runtimeForHarness('local', [])).toBe('claude-code')
  })
})

describe('ModelPicker — Fast 开关', () => {
  const FAST: ModelChoice[] = [{ id: '', name: '默认', desc: '', fast: '2x speed, increased usage' }, { id: 'a', name: 'A', desc: '' }]
  const sw = (h: HTMLElement): HTMLButtonElement | null => h.querySelector('.picker__fast [role="switch"]')
  const btn = (h: HTMLElement): string => h.querySelector('.picker__btn')!.textContent ?? ''

  it('模型没有 Fast:开关不画,按钮上也不写 —— 哪怕这段对话开着', () => {
    const h = mount('edit', { fast: true, onFastChange: vi.fn() })
    expect(sw(h)).toBeNull()
    expect(btn(h)).not.toContain('Fast')
  })

  it('有:说明用引擎给的原话;点一下只发请求', () => {
    const on = vi.fn()
    const h = mount('edit', { models: FAST, onFastChange: on })
    expect(h.querySelector('.picker__fast')!.textContent).toContain('2x speed, increased usage')
    expect(sw(h)!.getAttribute('aria-checked')).toBe('false')
    expect(btn(h)).not.toContain('Fast')
    act(() => sw(h)!.click())
    expect(on).toHaveBeenCalledWith(true)
  })

  it('开着:收起来也看得见,读屏也说', () => {
    const on = vi.fn()
    const h = mount('edit', { models: FAST, fast: true, onFastChange: on })
    expect(btn(h)).toContain('Fast')
    expect(h.querySelector('.picker__btn')!.getAttribute('aria-label')).toContain('Fast 开着')
    act(() => sw(h)!.click())
    expect(on).toHaveBeenCalledWith(false)
  })
})
