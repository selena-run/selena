// @vitest-environment jsdom
//
// 权限卡上两样 2026-12-18 加的东西:
//  ① `persistBlocked` —— 「额外放行」存满时 main 摘掉了「永久允许」,卡上要换成一句说明;
//  ② 「狂飙模式」开关 —— 这段对话的全放行开关。不经 onAnswer(main 开开关时自己结卡),
//     审方案那张不给(开关刻意不放它,给了就是"点了没反应")。
// 写法跟 card-draft.test.tsx:不引 @testing-library,直接 react-dom/client。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PermissionRequest } from '../../shared/agent'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom 没有 scrollIntoView;卡挂载时会调。
Element.prototype.scrollIntoView = function () {}
const { PermissionCard } = await import('./overlays')

const perm = (extra: Partial<PermissionRequest> = {}): PermissionRequest => ({
  runId: 'tab-1',
  requestId: `r-${Math.random()}`,
  tool: 'mcp__selena__prom_query',
  title: 'Selena 内置 · 查监控指标',
  summary: 'AI 想用 Selena 内置的「查监控指标」:会联网去监控(Thanos)查,只读,不改任何东西。',
  danger: 'normal',
  technical: '{}',
  allowAlways: true,
  ...extra
})

let host: HTMLDivElement
let root: Root
let answers: string[]
let toggles: boolean[]

function mount(r: PermissionRequest, withThrottle = true, allowAll = false): void {
  root = createRoot(host)
  act(() => {
    root.render(
      <PermissionCard
        key={r.requestId}
        req={r}
        onAnswer={(b) => void answers.push(b)}
        allowAll={allowAll}
        {...(withThrottle ? { onAllowAllChange: (on: boolean) => void toggles.push(on) } : {})}
      />
    )
  })
}
const button = (text: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)
const throttle = (): HTMLButtonElement | null => host.querySelector<HTMLButtonElement>('button[role="switch"].perm-card__throttle')

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  answers = []
  toggles = []
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('「永久允许」被摘掉时的说明', () => {
  it('对照组:有 persistRule → 有按钮,没有说明', () => {
    mount(perm({ persistRule: 'mcp__selena__prom_query' }))
    expect(button('此类永久免问')).toBeDefined()
    expect(host.querySelector('.perm-card__note')).toBeNull()
  })

  it('persistBlocked → 没有按钮,原处是那句说明', () => {
    mount(perm({ persistBlocked: '没有「此类永久免问」:额外放行已经存满 40 条' }))
    expect(button('此类永久免问')).toBeUndefined()
    expect(host.querySelector('.perm-card__note')?.textContent).toContain('存满 40 条')
  })
})

describe('狂飙模式', () => {
  it('关着:是一颗 aria-checked=false 的开关,带摩托;点了要求打开,不答卡(卡由 main 结)', () => {
    mount(perm())
    const sw = throttle()!
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(sw.classList.contains('is-on')).toBe(false)
    expect(sw.textContent).toContain('狂飙模式')
    expect(sw.querySelector('.perm-card__throttle-moto svg')).not.toBeNull()
    act(() => sw.click())
    expect(toggles).toEqual([true])
    expect(answers).toEqual([])
  })

  it('开着:画成开态,点了要求关掉', () => {
    mount(perm(), true, true)
    const sw = throttle()!
    expect(sw.getAttribute('aria-checked')).toBe('true')
    expect(sw.classList.contains('is-on')).toBe(true)
    act(() => sw.click())
    expect(toggles).toEqual([false])
    expect(answers).toEqual([])
  })

  it('不可逆的卡上也有 —— 全放行开关本来就放它们', () => {
    mount(perm({ danger: 'irreversible', allowAlways: false }))
    expect(throttle()).not.toBeNull()
  })

  it('审方案(ExitPlanMode)那张不给:开关不放它,点了会像没反应', () => {
    mount(perm({ tool: 'ExitPlanMode' }))
    expect(throttle()).toBeNull()
  })

  it('调用方没接(没有开关可拨)就不画', () => {
    mount(perm(), false)
    expect(throttle()).toBeNull()
  })
})
