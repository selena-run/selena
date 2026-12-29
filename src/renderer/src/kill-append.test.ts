// @vitest-environment jsdom
//
// `⌃⌥W`:下一次剪切接到环里最近那条上,哪怕中间走开过。环本身的闸在 kill-ring.test.ts。

import { beforeEach, describe, expect, it } from 'vitest'
import { currentMessage, resetEcho } from './echo'
import { handlesKill, noteOtherCommand, resetKillRing, ringSnapshot, runKillCommand, runKillCommandReadonly } from './kill-ring'

beforeEach(() => {
  document.body.innerHTML = ''
  resetKillRing()
  resetEcho()
  ;(window as unknown as { api: unknown }).api = {
    clipboard: { writeText: () => {}, readText: async () => '', readImage: async () => null }
  }
})

function ta(value: string, from: number, to = from): HTMLTextAreaElement {
  const el = document.createElement('textarea')
  el.value = value
  document.body.appendChild(el)
  el.setSelectionRange(from, to)
  return el
}

// 更全的一份在 scripts/emacs-oracle 的 ak*。
describe('★ ⌃⌥W 下一次剪切接到上一条上', () => {
  const kill = (cmd: Parameters<typeof runKillCommand>[0], el: HTMLTextAreaElement): Promise<void> => runKillCommand(cmd, el)
  const heads = (): string[] => [...ringSnapshot().entries]

  it('走开再剪也接得上;往回剪的接在前面', async () => {
    const el = ta('aa bb cc', 0)
    await kill('kill-word', el)
    el.setSelectionRange(6, 6)
    await kill('append-next-kill', el)
    expect(currentMessage()).toContain('接成一条')
    await kill('backward-kill-word', el)
    expect([el.value, heads()]).toEqual([' bb ', ['ccaa']])
  })

  it('不按它,走开再剪是另一条', async () => {
    const el = ta('aa bb cc', 0)
    await kill('kill-word', el)
    el.setSelectionRange(1, 1)
    await kill('kill-word', el)
    expect(heads()).toEqual(['bb', 'aa'])
  })

  it.each<[string, (el: HTMLTextAreaElement) => void]>([
    ['走动', (el) => el.setSelectionRange(1, 1)],
    ['打字', (el) => el.setRangeText('x', 0, 0, 'end')],
    ['别的命令', () => noteOtherCommand()]
  ])('按完又%s,就不算了', async (_name, between) => {
    const el = ta('aa bb cc', 0)
    await kill('kill-word', el)
    await kill('append-next-kill', el)
    between(el)
    await kill('kill-word', el)
    expect(heads()).toHaveLength(2)
  })

  it('什么都不剪,选着的还选着;接着 ⌃W 按光标在哪头接', async () => {
    const el = ta('aa bb cc', 0)
    await kill('kill-word', el)
    el.setSelectionRange(1, 3, 'backward')
    await kill('append-next-kill', el)
    expect([el.value, el.selectionStart, el.selectionEnd]).toEqual([' bb cc', 1, 3])
    await kill('kill-region', el)
    expect(heads()).toEqual(['bbaa'])
  })

  it('只读的框、对话记录里也有:剪不了,复制接得上', async () => {
    const el = ta('aa bb', 0, 2)
    el.readOnly = true
    expect(handlesKill(el, 'append-next-kill')).toBe(true)
    await kill('kill-ring-save', el)
    document.body.innerHTML = '<div class="chat__log"><p data-row="r1">one two</p></div>'
    const log = document.querySelector<HTMLElement>('.chat__log')!
    const t = log.querySelector('p')!.firstChild!
    window.getSelection()!.setBaseAndExtent(t, 0, t, 3)
    expect(runKillCommandReadonly('append-next-kill', log)).toBe(true)
    expect(runKillCommandReadonly('kill-ring-save', log)).toBe(true)
    expect(heads()).toEqual(['aaone'])
  })
})
