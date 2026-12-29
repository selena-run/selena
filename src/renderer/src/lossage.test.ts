// @vitest-environment jsdom
//
// ⌃H l 记了什么、列成什么样。哪些键会送过来由主进程定(main/shortcut-router.test.ts 守着);
// 这儿守的是只有这一侧知道的那条:焦点在密码框里时一个都不留。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HelmSession } from './helm'
import type { LossageRow } from './helm-sources'
import type { HelmSource } from './emacs/helm'
import type { PressedKeys } from '../../shared/keymap'

let press: (p: PressedKeys) => void = () => undefined
const writeText = vi.fn()
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText },
  shortcuts: { onLossage: (cb: typeof press) => ((press = cb), () => undefined) }
}
const opened = vi.hoisted(() => ({ session: null as unknown }))
vi.mock('./helm', async (orig) => ({
  ...(await orig<typeof import('./helm')>()),
  openHelm: (s: unknown) => ((opened.session = s), Promise.resolve(true))
}))

const { resetLossage, startLossage, viewLossage } = await import('./lossage')
const { currentMessage, resetEcho } = await import('./echo')

const source = (): HelmSource<LossageRow> => (opened.session as HelmSession).sources[0] as unknown as HelmSource<LossageRow>
const rows = (): readonly LossageRow[] => {
  viewLossage()
  return source().candidates('') as readonly LossageRow[]
}

beforeEach(() => {
  resetLossage()
  resetEcho()
  opened.session = null
  document.body.innerHTML = '<input type="password" id="pw"><input id="text">'
  startLossage()
})

describe('最近按过的键', () => {
  it('★ 密码框里按的不记', () => {
    document.getElementById('pw')!.focus()
    press({ seq: ['meta+v'], action: null, end: 'own' })
    viewLossage()
    expect(opened.session).toBeNull()
    expect(currentMessage()).toContain('还没有可列的')
    document.getElementById('text')!.focus()
    press({ seq: ['meta+v'], action: null, end: 'own' })
    expect(rows()).toHaveLength(1)
  })

  it('新的在上,每一种结局各有一句话', () => {
    press({ seq: ['ctrl+x', 'ctrl+s'], action: 'save-file', end: 'ran' })
    press({ seq: ['ctrl+x', 'ctrl+y'], action: null, end: 'undefined' })
    press({ seq: ['alt+m', 'f'], action: null, end: 'cancel' })
    press({ seq: ['meta+p'], action: 'quick-open', end: 'refused' })
    press({ seq: ['meta+c'], action: null, end: 'own' })
    press({ seq: ['ctrl+7'], action: null, end: 'own' })
    expect(rows().map((r) => [r.keys, r.what])).toEqual([
      ['⌃7', '那块地方自己的键,或者没有绑定'],
      ['⌘C', '复制'],
      ['⌘P', expect.stringContaining('quick-open(那会儿用不了)')],
      ['⌥M f', '按到一半取消了'],
      ['⌃X ⌃Y', '没有绑定'],
      ['⌃X ⌃S', expect.stringContaining('save-file')]
    ])
  })

  it('只留最近 100 条;全部复制按先后排', () => {
    for (let i = 0; i < 101; i++) press({ seq: ['ctrl+f'], action: 'forward-char', end: 'ran' })
    press({ seq: ['ctrl+x', 'k'], action: 'close-tab', end: 'ran' })
    const all = rows()
    expect(all).toHaveLength(100)
    void source().actions[1].run([all[0]])
    const text = (writeText.mock.lastCall![0] as string).split('\n')
    expect(text).toHaveLength(100)
    expect(text.at(-1)).toContain('⌃X k')
  })
})
