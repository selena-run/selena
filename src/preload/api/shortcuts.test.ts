// 查键的答案过桥这一道:认不出的整条丢掉,而丢掉的样子是那块提示**一直停在「按一记键」** ——
// 主进程多答了一种、这儿忘了认,就是这样坏的。所以 Record 按 kind 列:少写一种编译不过。

import { describe, expect, it, vi } from 'vitest'
import { CH } from '../../shared/api/channels'
import type { KeyDescription } from '../../shared/keymap'

const h = vi.hoisted(() => ({ on: new Map<string, (event: unknown, raw: unknown) => void>() }))
vi.mock('electron', () => ({
  ipcRenderer: {
    on: (ch: string, fn: (event: unknown, raw: unknown) => void) => h.on.set(ch, fn),
    removeListener: () => undefined,
    send: () => undefined
  }
}))
const { createShortcutsApi } = await import('./shortcuts')

const ONE_OF_EACH: { [K in KeyDescription['kind']]: Extract<KeyDescription, { kind: K }> } = {
  leader: { kind: 'leader' },
  command: { kind: 'command', id: 'save-file', layers: ['editor'], active: false, alsoIn: ['scratch-save-junk'] },
  family: { kind: 'family', id: 'select-tab', digit: 3 },
  prefix: { kind: 'prefix', does: 'back' },
  terminal: { kind: 'terminal', id: null },
  magit: { kind: 'magit' },
  helm: { kind: 'helm' },
  none: { kind: 'none' }
}

describe('查键的答案', () => {
  const got = vi.fn()
  createShortcutsApi().onDescribeKey(got)
  const push = (raw: unknown): void => {
    got.mockClear()
    h.on.get(CH.shortcut.describeKey)!({}, raw)
  }

  it('★ 主进程答得出的每一种都原样过得来', () => {
    for (const desc of Object.values(ONE_OF_EACH)) {
      push({ seq: ['ctrl+x', 'k'], desc })
      expect(got.mock.calls, desc.kind).toEqual([[{ seq: ['ctrl+x', 'k'], desc }]])
    }
  })

  it('形状不对的整条丢掉', () => {
    for (const raw of [null, { seq: [], desc: { kind: 'none' } }, { seq: ['a'], desc: { kind: '没这种' } }, { seq: ['a'], desc: { kind: 'command', id: 'x' } }]) {
      push(raw)
      expect(got).not.toHaveBeenCalled()
    }
  })
})

describe('窗口那一族、对着当前文件的那几条', () => {
  it('认得的过桥,层名跟着;认不出的整条丢掉', () => {
    const win = vi.fn()
    const file = vi.fn()
    createShortcutsApi().onWindowCommand(win)
    createShortcutsApi().onFileCommand(file)
    const push = h.on as unknown as Map<string, (event: unknown, ...args: unknown[]) => void>
    push.get(CH.shortcut.windowCommand)!({}, 'other-panel', 'doc')
    push.get(CH.shortcut.windowCommand)!({}, 'write-file', 'doc')
    push.get(CH.shortcut.fileCommand)!({}, 'write-file')
    push.get(CH.shortcut.fileCommand)!({}, 'other-panel')
    expect(win.mock.calls).toEqual([['other-panel', 'doc']])
    expect(file.mock.calls).toEqual([['write-file']])
  })
})
