// @vitest-environment jsdom
//
// 秘书面板是另一份文档,主窗口替所有输入框做的那几件事管不到这儿,得自己有一份:
//   · 角上那句 `C-u 5-`:⌃U 的等待态会吃掉数字键,看不见的话就是「打的数字一个个不见了」;
//   · 没有自己接 emacs 键的框(回复草稿)的兜底;
//   · 取消链上的 ⌃G、用户改过的键位、第三记 ⌥Y 的那张列表。
// 回显的那句话由 <ButlerHub> 画在卡片里(composer-writes.test.tsx),这儿只看说没说。

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

const pushed = vi.hoisted(() => {
  const pushed: { keys?: (kb: Record<string, string>) => void; menu?: (cmd: string) => void } = {}
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    platform: 'darwin',
    clipboard: { writeText: () => {} },
    shortcuts: { onEditUndo: (f: (cmd: string) => void) => ((pushed.menu = f), () => {}) },
    theme: { onChange: () => () => {} },
    butlerView: {
      onOpenPush: () => () => {},
      onHangerPush: () => () => {},
      onHostSize: () => () => {},
      onKeybindings: (cb: (kb: Record<string, string>) => void) => {
        pushed.keys = cb
        return () => {}
      },
      activityPing: () => {}
    }
  }
  return pushed
})
vi.mock('./butler-hub', () => ({ ButlerHub: () => <textarea aria-label="回复正文" defaultValue="hello world" /> }))
vi.mock('./butler-hanger', () => ({
  applyHangerLocal: () => {},
  BH_GAP_FALLBACK: 0,
  ButlerLinkCable: () => null,
  ButlerVine: () => null,
  HangerCord: () => null
}))
vi.mock('./layer-report', () => ({ startLayerReporting: () => () => {}, pushLayer: () => () => {} }))
vi.mock('./link-open', () => ({ LinkLayer: () => null }))

Element.prototype.scrollIntoView = () => {}
import ButlerStandalone from './butler-standalone'
import { registerCancel, resetCancelStack } from './cancel-stack'
import { currentMessage, resetEcho } from './echo'
import { killText, noteOtherCommand, pickFromRing, resetKillRing } from './kill-ring'
import { pushDigit, pushUniversal, resetPrefixArg, takeArg } from './prefix-arg'
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  resetPrefixArg()
  resetEcho()
  document.body.innerHTML = ''
})

it('⌃U 等着的时候秘书面板里看得见,用掉就收', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  act(() => root.render(<ButlerStandalone />))
  const hint = (): string => host.querySelector('[role="status"]')?.textContent ?? ''
  expect(hint()).toBe('')
  act(() => {
    pushUniversal()
    pushDigit(5)
  })
  expect(hint()).toContain('5')
  act(() => void takeArg())
  expect(hint()).toBe('')
  act(() => root.unmount())
})

it('没接 emacs 键的框(回复草稿)也接得住,没东西可撤会说一句', () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  act(() => root.render(<ButlerStandalone />))
  const el = host.querySelector('textarea') as HTMLTextAreaElement
  el.focus()
  el.setSelectionRange(0, 0)
  const press = (code: string, mods: KeyboardEventInit): void =>
    act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...mods })))
  press('Slash', { key: '/', ctrlKey: true })
  expect(currentMessage()).toContain('撤销')
  press('KeyD', { key: '∂', altKey: true })
  expect(el.value).toBe(' world')
  act(() => pushed.menu?.('undo'))
  expect(el.value, '「编辑」菜单里点撤销').toBe('hello world')
  act(() => root.unmount())
})

it('⌃G 和 Esc 一样走取消链;设置里把取消键换掉,这边当场跟着换', () => {
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<ButlerStandalone />))
  let n = 0
  const off = registerCancel(100, () => (n++, true))
  const press = (code: string, mods: KeyboardEventInit): void =>
    act(() => void document.body.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...mods })))
  press('KeyG', { key: 'g', ctrlKey: true })
  expect(n).toBe(1)
  act(() => pushed.keys?.({ cancel: 'ctrl+q' }))
  press('KeyG', { key: 'g', ctrlKey: true })
  expect(n).toBe(1)
  press('KeyQ', { key: 'q', ctrlKey: true })
  expect(n).toBe(2)
  off()
  resetCancelStack()
  act(() => root.unmount())
})

it('第三记 ⌥Y 的那张列表在这份文档里也弹得出来', () => {
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<ButlerStandalone />))
  killText('one')
  const el = document.querySelector('textarea')!
  el.focus()
  // 环里得有两条才摆得出列表:中间隔一条别的命令,不然第二段会接在第一段后面
  noteOtherCommand()
  killText('two')
  act(() => void pickFromRing(() => el.focus(), () => {}))
  expect(document.querySelector('.minibuf')?.textContent).toContain('two')
  resetKillRing()
  act(() => root.unmount())
})
