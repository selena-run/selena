import { describe, expect, it } from 'vitest'
import { COMMANDS } from './commands'
import { isValidLeaderPath } from '../leader'
import { keySignature } from '../store'
import { keyName, keySigs, lookup, mapsFor, prefixStep, prefixValue, GLOBAL, type KeyEv } from './keys'
import type { BufferMode } from './buffer'
import { KEYMAPS, MENUS } from './spec.gen'
import { UI_COMMANDS } from './cmd/misc'

const ev = (code: string, key: string, mods = ''): KeyEv => ({ code, key, ctrlKey: mods.includes('C'), altKey: mods.includes('M'), shiftKey: mods.includes('S'), metaKey: mods.includes('s') })
const cmd = (mode: BufferMode, sec: string | null, seq: string): string | null => {
  const h = lookup(mapsFor(mode, sec), seq)
  return h ? ('cmd' in h ? h.cmd : '…') : null
}

describe('键名', () => {
  it.each([
    [ev('KeyS', 's'), 's'], [ev('KeyS', 'S', 'S'), 'S'], [ev('Digit4', '$', 'S'), '$'], [ev('KeyN', '˜', 'M'), 'M-n'], [ev('Comma', '¯', 'MS'), 'M-<'],
    [ev('KeyC', 'c', 'C'), 'C-c'], [ev('Tab', 'Tab', 'S'), '<backtab>'], [ev('Tab', 'Tab', 'C'), 'C-TAB'], [ev('Space', ' ', 'S'), 'S-SPC'], [ev('Space', ' ', 'C'), 'C-SPC'],
    [ev('Enter', 'Enter', 'C'), 'C-RET'], [ev('KeyI', 'i', 'C'), 'TAB'], [ev('ArrowDown', 'ArrowDown', 'M'), 'M-<down>'], [ev('Digit1', '¡', 'M'), 'M-1'],
    [ev('Digit5', '5', 'C'), 'C-5'], [ev('Numpad5', '5', 'C'), null], [ev('Numpad5', '5', 'M'), null], [ev('Numpad5', '5'), '5'],
    [ev('KeyW', 'w', 's'), null], [ev('ShiftLeft', 'Shift', 'S'), null], [ev('KeyV', 'V', 'CMS'), 'C-M-S-v']
  ])('%o → %s', (e, want) => expect(keyName(e)).toBe(want))

  // 交回 Selena 的那一串要和它自己从同一记键算出来的签名一样 —— 差一个字符就是「有这条命令却说没有」。
  it('★ keySigs 是 keyName 的反面:同一记键,两条路算出同一个签名', () => {
    const keys: [code: string, key: string, shifted: string][] = [
      ...[...'abcdefghijklmnopqrstuvwxyz'].map((c): [string, string, string] => [`Key${c.toUpperCase()}`, c, c.toUpperCase()]),
      ...[...'1234567890'].map((c, i): [string, string, string] => [`Digit${c}`, c, '!@#$%^&*()'[i]]),
      ['Minus', '-', '_'], ['Equal', '=', '+'], ['BracketLeft', '[', '{'], ['BracketRight', ']', '}'], ['Backslash', '\\', '|'], ['Semicolon', ';', ':'],
      ['Quote', "'", '"'], ['Backquote', '`', '~'], ['Comma', ',', '<'], ['Period', '.', '>'], ['Slash', '/', '?'],
      ...['Enter', 'Tab', 'Backspace', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageDown', 'PageUp', 'Home', 'End', 'Delete', 'F5'].map((k): [string, string, string] => [k, k, k]),
      ['Space', ' ', ' ']
    ]
    const bad: string[] = []
    let n = 0
    for (const [code, key, up] of keys) for (const m of ['', 'S', 'C', 'M', 'CM', 'CS', 'MS', 'CMS']) {
      const e = ev(code, m.includes('S') ? up : key, m)
      // C-i / C-m / C-[ 在 emacs 里就是 TAB / RET / ESC,分不开是它的事。
      if (/^C$/.test(m) && ['i', 'm', '['].includes(key)) continue
      n++
      const want = keySignature({ key: e.key, code, meta: false, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey })
      const got = keySigs(keyName(e)!)
      if (got !== want) bad.push(`${keyName(e)}: ${got} ≠ ${want}`)
    }
    expect(n).toBeGreaterThan(400)
    expect(bad).toEqual([])
  })
  it('整串一起翻', () => {
    expect(keySigs('C-x C-f')).toBe('ctrl+x ctrl+f')
    expect(isValidLeaderPath(keySigs('C-x <left>'))).toBe(true)
  })
})

describe('查表', () => {
  it('段把通用命令改派掉', () => {
    expect(cmd('status', 'unstaged', 's')).toBe('magit-stage')
    expect(cmd('status', 'commit', 's')).toBe('magit-stage-files')
    expect(cmd('status', 'file', 'k')).toBe('magit-discard')
    expect(cmd('status', 'stash', 'k')).toBe('magit-stash-drop')
    expect(cmd('status', 'stash', 'A')).toBe('magit-stash-pop')
    expect(cmd('status', 'unpushed', 'RET')).toBe('magit-diff-dwim')
    expect(cmd('status', 'commit', 'RET')).toBe('magit-show-commit')
    expect(cmd('status', 'hunk', 'v')).toBe('magit-reverse')
  })
  it('这一屏的键盖过通用键', () => {
    expect(cmd('status', null, 'j')).toBe('magit-status-jump')
    expect(cmd('log', 'commit', 'j')).toBe('magit-log-move-to-revision')
    expect(cmd('log', 'commit', 'q')).toBe('magit-log-bury-buffer')
    expect(cmd('revision', 'hunk', 'SPC')).toBe('scroll-up')
    expect(cmd('blame', 'chunk', 'n')).toBe('magit-blame-next-chunk')
  })
  it('前缀、改派、没绑的键', () => {
    expect(cmd('status', 'hunk', 'C-c')).toBe('…')
    expect(cmd('status', 'hunk', 'C-c ^ u')).toBe('magit-smerge-keep-upper')
    expect(cmd('status', null, 'C-c C-w')).toBe('magit-copy-thing')
    expect(cmd('status', null, 'C-n')).toBe('magit-next-line')
    expect(cmd('status', null, 'N')).toBe('undefined')
    expect(cmd('status', null, '7')).toBe('undefined')
    expect(cmd('status', null, 'M-7')).toBe('digit-argument')
    expect(cmd('status', null, 'M-2')).toBe('magit-section-show-level-2-all')
    expect(cmd('diff', null, 'C-x C-w')).toBe('magit-patch-save')
    expect(cmd('revision', null, 'C-x C-w')).toBe('magit-patch-save')
    // 这两串在 Selena 里另有命令,这儿查不到才会转交过去。
    expect(['C-x C-w', 'C-x C-j'].map((k) => cmd('status', null, k))).toEqual([null, null])
    expect(cmd('blob', null, 'x')).toBe(null)
  })
  it('段表里写的每个键都查得到它自己', () => {
    const bad: string[] = []
    for (const [name, m] of Object.entries(KEYMAPS)) {
      const t = /^magit-(.+)-section-map$/.exec(name)?.[1]
      if (!t || ['diff-section-base', 'hunk-section-smerge'].some((x) => name.includes(x))) continue
      for (const [k, c] of Object.entries(m)) if (!k.startsWith('remap:') && cmd('status', t, k) !== c) bad.push(`${name} ${k}: ${c} ≠ ${cmd('status', t, k)}`)
    }
    expect(bad).toEqual([])
  })
  it('magit 屏上能按到的命令都有人接', () => {
    const missing = new Set<string>()
    for (const [name, m] of Object.entries(KEYMAPS)) {
      if (/^git-|read-revs|submodule-list/.test(name)) continue
      for (const c of Object.values(m)) if (!COMMANDS[c] && !MENUS[c] && !UI_COMMANDS.includes(c) && !Object.values(GLOBAL).includes(c) && !/^(undefined|evil-)/.test(c)) missing.add(c)
    }
    expect([...missing]).toEqual([])
  })
})

it('前缀参数', () => {
  const run = (...s: (string | number)[]): number | null => prefixValue(s.reduce<ReturnType<typeof prefixStep>>((p, c) => (typeof c === 'number' ? prefixStep(p, 'digit-argument', c) : prefixStep(p, c === 'u' ? 'universal-argument' : 'negative-argument')), null))
  expect([run('u'), run('u', 'u'), run('u', 1, 2), run('-'), run('-', 3), run(5), run()]).toEqual([4, 16, 12, -1, -3, 5, null])
})
