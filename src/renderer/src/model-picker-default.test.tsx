// @vitest-environment jsdom
//
// ModelPicker 在「跟随默认」(value === '')下选中谁。
//
// 2026-10-27 用户报的:下拉第一行是 SDK 的 `Default (recommended) · Opus 5.5`,设置里「对话」槽位
// 配的是 Sonnet 5.5,而 `agent.ts` 的 `model || modelFor('main')` 实际发出去的是 Sonnet。
// 单子和「默认」行的文案一个字不动,只让**选中**落在槽位那一行 —— 按钮名、`is-active` 高亮都是。
// 纯函数那半在 shared/agent-choices.test.ts;这里钉的是组件真的用了它(两处各自会漏:
// 按钮名读 `cur`、高亮读 `pending`,是两条独立的路)。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ModelChoice } from '../../shared/agent'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

const { ModelPicker } = await import('./chat-views')

const LIST: ModelChoice[] = [
  { id: '', name: 'Default (recommended)', desc: 'Opus 5.5 · Best for everyday, complex tasks', resolvedModel: 'claude-opus-5-5' },
  { id: 'opus', name: 'Opus 5.5', desc: 'For complex work', resolvedModel: 'claude-opus-5-5' },
  { id: 'sonnet', name: 'Sonnet 5.5', desc: 'Most efficient', resolvedModel: 'claude-sonnet-5-5' }
]

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.innerHTML = ''
})

function mount(value: string, defaultId: string | undefined): HTMLElement {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => {
    root!.render(
      <ModelPicker
        models={LIST}
        value={value}
        defaultId={defaultId}
        onChange={vi.fn()}
        effort="high"
        onEffortChange={vi.fn()}
        mode="edit"
        onModeChange={vi.fn()}
        allowAll={false}
        onAllowAllChange={vi.fn()}
        cycleHint="⇧Tab"
      />
    )
  })
  return host
}

const btnName = (h: HTMLElement): string => h.querySelector('.picker__btn-name')?.textContent ?? ''
const open = (h: HTMLElement): void => {
  act(() => h.querySelector<HTMLButtonElement>('.picker__btn')!.click())
}
const activeNames = (h: HTMLElement): string[] =>
  [...h.querySelectorAll('.picker__opt.is-active .picker__opt-name')].map((e) => e.textContent ?? '')

describe('ModelPicker — 跟随默认时选中「对话」槽位那一行', () => {
  it('★ 槽位 = Sonnet 5.5(真名)⇒ 按钮读 Sonnet 5.5,打开后高亮的是 Sonnet 5.5 而不是 Default 行', () => {
    const h = mount('', 'claude-sonnet-5-5')
    expect(btnName(h)).toBe('Sonnet 5.5')
    open(h)
    expect(activeNames(h)).toEqual(['Sonnet 5.5'])
  })

  it('★ 单子本身不动:Default 行的名字和说明原样还在', () => {
    const h = mount('', 'claude-sonnet-5-5')
    open(h)
    const first = h.querySelector('.picker__opt')!
    expect(first.querySelector('.picker__opt-name')?.textContent).toBe('Default (recommended)')
    expect(first.querySelector('.picker__opt-desc')?.textContent).toContain('Opus 5.5')
    expect(h.querySelectorAll('.picker__opt')).toHaveLength(3)
  })

  it('★ 槽位没配 ⇒ 老样子:按钮读 Default,高亮 Default 行', () => {
    const h = mount('', undefined)
    expect(btnName(h)).toBe('Default (recommended)')
    open(h)
    expect(activeNames(h)).toEqual(['Default (recommended)'])
  })

  it('★ 用户显式选了 Opus ⇒ 槽位不覆盖它', () => {
    const h = mount('opus', 'claude-sonnet-5-5')
    expect(btnName(h)).toBe('Opus 5.5')
    open(h)
    expect(activeNames(h)).toEqual(['Opus 5.5'])
  })
})
