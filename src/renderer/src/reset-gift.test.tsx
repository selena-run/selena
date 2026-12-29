// @vitest-environment jsdom
//
// 礼盒的两路数据源画同一套组件:Codex 那份的张数、去处、「看过没有」都不能和 Claude 的串。

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResetVouchers } from '../../shared/reset-vouchers'

const openExternal = vi.fn()
const resetVouchers = vi.fn()
;(window as unknown as { api: unknown }).api = { platform: 'darwin', agent: { resetVouchers }, browser: { openExternal } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { EngineResetGift, ResetGift, RESET_VOUCHERS_SEEN_LS_KEY } = await import('./reset-gift')

const DAY = 86_400_000
const V = (...ids: string[]): ResetVouchers => ({ vouchers: ids.map((id) => ({ id, kind: 'full', left: 1, endsAt: new Date(Date.now() + 9 * DAY).toISOString(), label: '' })), fetchedAt: Date.now() })

let host: HTMLDivElement
let root: Root
const show = (el: React.ReactElement): Promise<void> => act(async () => root.render(el))
const click = (sel: string): Promise<void> => act(async () => host.querySelector<HTMLElement>(sel)?.click())

beforeEach(() => {
  localStorage.clear()
  openExternal.mockReset()
  resetVouchers.mockReset().mockResolvedValue(null)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

describe('EngineResetGift', () => {
  it('没有券 / 还不知道:整颗不渲染', async () => {
    await show(<EngineResetGift account="codex:own" vouchers={null} engine="Codex" />)
    expect(host.innerHTML).toBe('')
    await show(<EngineResetGift account="codex:own" vouchers={V()} engine="Codex" />)
    expect(host.innerHTML).toBe('')
  })

  it('有券:张数对、说的是 Codex、「去使用」去 ChatGPT 的用量页', async () => {
    await show(<EngineResetGift account="codex:own" vouchers={V('a', 'b')} engine="Codex" />)
    expect(host.querySelector('.rgift__n')?.textContent).toBe('2')
    await click('.rgift')
    expect(host.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('Codex 重置券')
    expect(host.querySelectorAll('.rvsec__g')).toHaveLength(2)
    expect(host.textContent).not.toContain('claude')
    await click('.rvsec__go')
    expect(openExternal).toHaveBeenCalledWith('https://chatgpt.com/settings/usage')
  })

  it('★ 「看过没有」按账号记:手里已有的不算新,之后来的才亮;不碰 Claude 那一格', async () => {
    localStorage.setItem(RESET_VOUCHERS_SEEN_LS_KEY, '["claude-1"]')
    await show(<EngineResetGift account="codex:own" vouchers={V('a')} engine="Codex" />)
    expect(host.querySelector('.rgift__dot')).toBeNull()
    await show(<EngineResetGift account="codex:own" vouchers={V('a', 'b')} engine="Codex" />)
    expect(host.querySelector('.rgift__dot')).not.toBeNull()
    await click('.rgift')
    await click('.rgift')
    expect(host.querySelector('.rgift__dot')).toBeNull()
    expect(JSON.parse(localStorage.getItem(`${RESET_VOUCHERS_SEEN_LS_KEY}:codex:own`) ?? '')).toEqual(['a', 'b'])
    expect(localStorage.getItem(RESET_VOUCHERS_SEEN_LS_KEY)).toBe('["claude-1"]')
  })
})

describe('ResetGift(Claude)', () => {
  it('自己问主进程;文案和去处仍是 claude.ai', async () => {
    resetVouchers.mockResolvedValue(V('f1'))
    await show(<ResetGift />)
    await click('.rgift')
    expect(host.textContent).toContain('5 小时和本周额度一起清零')
    await click('.rvsec__go')
    expect(openExternal).toHaveBeenCalledWith('https://claude.ai/settings/usage')
  })
})
