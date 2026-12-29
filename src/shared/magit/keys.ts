// 按键 → emacs 键名 → 命令。查表顺序照 emacs:光标处的段 → 这一屏的 mode → magit-mode → 全局。
import type { BufferMode } from './buffer'
import type { Keymap } from './spec-types'
import { isMagitMode, majorMode } from './menu'
import { KEYMAPS } from './spec.gen'

export interface KeyEv { key: string; code: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }

const NAMED: Record<string, string> = {
  ' ': 'SPC', Enter: 'RET', Tab: 'TAB', Backspace: 'DEL', Escape: 'ESC', ArrowDown: '<down>', ArrowUp: '<up>', ArrowLeft: '<left>', ArrowRight: '<right>',
  PageDown: '<next>', PageUp: '<prior>', Home: '<home>', End: '<end>', Delete: '<deletechar>', Insert: '<insert>'
}
/** ⌥ 按着时 mac 给的 `key` 是合成字形,只能从键位本身认。 */
const PUNCT: Record<string, string> = {
  Minus: '-_', Equal: '=+', BracketLeft: '[{', BracketRight: ']}', Backslash: '\\|', Semicolon: ';:', Quote: '\'"', Backquote: '`~', Comma: ',<', Period: '.>', Slash: '/?',
  Digit1: '1!', Digit2: '2@', Digit3: '3#', Digit4: '4$', Digit5: '5%', Digit6: '6^', Digit7: '7&', Digit8: '8*', Digit9: '9(', Digit0: '0)'
}

/** 一记按键的 emacs 名字;只按了修饰键、⌘ 组合、输入法正在组字时是 null。 */
export function keyName(e: KeyEv): string | null {
  if (e.metaKey || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Process', 'Unidentified', 'Fn', 'AltGraph'].includes(e.key)) return null
  // 小键盘的数字带修饰键不是 `C-5`(真 Emacs 那边叫 `C-<kp-5>`,没绑东西)。
  if ((e.ctrlKey || e.altKey) && /^Numpad\d$/.test(e.code)) return null
  let base: string | null = NAMED[e.key] ?? (e.code === 'Space' ? 'SPC' : /^F\d+$/.test(e.key) ? `<${e.key.toLowerCase()}>` : null)
  let shift = e.shiftKey
  if (!base) {
    if (e.altKey || e.ctrlKey) {
      const l = /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase()
      base = l ?? PUNCT[e.code]?.[shift ? 1 : 0] ?? null
      if (l && shift && !e.ctrlKey) base = l.toUpperCase()
      if (!l || !e.ctrlKey) shift = false
    } else shift = false
    base ??= [...e.key].length === 1 ? e.key : null
    if (!base) return null
    if (e.ctrlKey && !e.altKey && !shift) {
      if (base === 'i') return 'TAB'
      if (base === 'm') return 'RET'
      if (base === '[') return 'ESC'
    }
  } else if (base === 'TAB' && shift) {
    base = '<backtab>'
    shift = false
  }
  return `${e.ctrlKey ? 'C-' : ''}${e.altKey ? 'M-' : ''}${shift ? 'S-' : ''}${base}`
}

const SIG: Record<string, string> = {
  SPC: 'space', RET: 'enter', TAB: 'tab', DEL: 'backspace', ESC: 'escape', '<next>': 'pagedown', '<prior>': 'pageup', '<deletechar>': 'delete',
  '<left>': 'arrowleft', '<right>': 'arrowright', '<up>': 'arrowup', '<down>': 'arrowdown', '<backtab>': 'shift+tab',
  ...Object.fromEntries(Object.values(PUNCT).map(([low, up]) => [up, `shift+${low}`]))
}
/** 空格分开的一串 emacs 键名 → Selena 前缀树用的写法(`C-x C-f` → `ctrl+x ctrl+f`)。keyName 的反面。 */
export const keySigs = (seq: string): string => seq.split(' ').map((k) => {
  const [, c, m, s, base] = /^(C-)?(M-)?(S-)?(.+)$/.exec(k)!
  const b = SIG[base] ?? (/^[A-Z]$/.test(base) ? `shift+${base.toLowerCase()}` : base.replace(/^<(.+)>$/, '$1'))
  return `${c ? 'ctrl+' : ''}${m ? 'alt+' : ''}${s ? 'shift+' : ''}${b}`
}).join(' ')

/** 全局键里在 magit 屏上有意义的那些。 */
export const GLOBAL: Keymap = {
  'C-n': 'next-line', 'C-p': 'previous-line', '<down>': 'next-line', '<up>': 'previous-line', 'C-f': 'forward-char', 'C-b': 'backward-char',
  '<right>': 'forward-char', '<left>': 'backward-char', 'M-f': 'forward-word', 'M-b': 'backward-word', 'C-a': 'move-beginning-of-line', 'C-e': 'move-end-of-line',
  '<home>': 'move-beginning-of-line', '<end>': 'move-end-of-line', 'M-m': 'back-to-indentation', 'C-v': 'scroll-up', '<next>': 'scroll-up', 'M-v': 'scroll-down', '<prior>': 'scroll-down',
  'M-<': 'beginning-of-buffer', 'M->': 'end-of-buffer', 'C-<home>': 'beginning-of-buffer', 'C-<end>': 'end-of-buffer', 'C-l': 'recenter-top-bottom', 'M-r': 'move-to-window-line-top-bottom',
  'C-SPC': 'set-mark-command', 'C-@': 'set-mark-command', 'C-x C-x': 'exchange-point-and-mark', 'C-x h': 'mark-whole-buffer', 'M-w': 'kill-ring-save', 'C-w': 'kill-region',
  'C-g': 'keyboard-quit', 'ESC ESC ESC': 'keyboard-escape-quit', 'C-u': 'universal-argument', 'C--': 'negative-argument', 'M--': 'negative-argument', 'C-M--': 'negative-argument',
  'C-s': 'isearch-forward', 'C-r': 'isearch-backward', 'C-/': 'undo', 'C-_': 'undo', 'C-x u': 'undo',
  'C-x o': 'other-window', 'C-x 0': 'delete-window', 'C-x 1': 'delete-other-windows', 'C-x 2': 'split-window-below', 'C-x 3': 'split-window-right',
  'C-x k': 'kill-buffer', 'C-x b': 'switch-to-buffer', 'C-x C-b': 'switch-to-buffer', 'C-x <left>': 'previous-buffer', 'C-x <right>': 'next-buffer',
  'C-M-v': 'scroll-other-window', 'C-M-S-v': 'scroll-other-window-down', 'C-h k': 'describe-key', 'C-h m': 'describe-mode', 'C-h b': 'describe-mode', 'C-x C-h': 'describe-mode', '<f1> k': 'describe-key', '<f1> m': 'describe-mode',
  'C-x g': 'magit-status', 'C-x M-g': 'magit-dispatch', 'C-c M-g': 'magit-file-dispatch', 'M-x': 'execute-extended-command'
}
for (let d = 0; d < 10; d++) for (const m of ['C-', 'M-', 'C-M-']) GLOBAL[m + d] = 'digit-argument'

/** 日志类的段共用一张表。 */
const CLASS: Record<string, string> = { unpulled: 'log', unpushed: 'log', unmerged: 'log' }

/** 从最先查的到最后查的。`section` 是 point 所在段的类型。 */
export function mapsFor(mode: BufferMode, section: string | null, oldVersion = false): Keymap[] {
  const own = (n: string): Keymap[] => (KEYMAPS[n] ? [KEYMAPS[n]] : [])
  if (mode === 'blame') return [...own('magit-blame-mode-map'), ...own('magit-blame-read-only-mode-map'), ...(oldVersion ? own('magit-blob-mode-map') : []), GLOBAL]
  if (mode === 'blob') return [...own('magit-blob-mode-map'), GLOBAL]
  if (!isMagitMode(mode)) return [...own('magit-submodule-list-mode-map'), GLOBAL]
  const major = own(`${majorMode(mode)}-map`)
  return [
    ...(section ? own(`magit-${CLASS[section] ?? section}-section-map`) : []), ...major, ...own('magit-mode-map'),
    // C-x C-w 归 Selena(另存为)。diff 一类的页把它改派成了「存成补丁」,只有那几页留着。
    ...(major.some((m) => m['remap:write-file']) ? [{ 'C-x C-w': 'write-file' }] : []), GLOBAL
  ]
}

export type Hit = { cmd: string } | { prefix: true } | null

/** `seq` 是空格分开的键名。前面的表把某个键当前缀、后面的表当命令时,前面的赢。 */
export function lookup(maps: Keymap[], seq: string): Hit {
  for (const m of maps) {
    const cmd = m[seq]
    if (cmd) return { cmd: remap(maps, cmd) }
    if (Object.keys(m).some((k) => k.startsWith(seq + ' '))) return { prefix: true }
  }
  // `S-` 没有自己的绑定时退回不带 shift 的那个键。
  const plain = seq.replace(/S-(?!.*S-)/, '')
  if (plain !== seq) return lookup(maps, plain)
  if (/^[^ ]$/.test(seq)) return maps.some((m) => m['remap:self-insert-command'] === 'undefined') ? { cmd: 'undefined' } : null
  return null
}
export function remap(maps: Keymap[], cmd: string): string {
  for (const m of maps) if (m[`remap:${cmd}`]) return m[`remap:${cmd}`]
  return cmd
}

/** 命令现在绑在哪些键上(提示语里的 `\\[…]`、C-h k)。 */
export function keysOf(maps: Keymap[], cmd: string): string[] {
  const out: string[] = []
  for (const m of maps) for (const k of Object.keys(m)) if (!k.startsWith('remap:') && !out.includes(k)) {
    const h = lookup(maps, k)
    if (h && 'cmd' in h && h.cmd === cmd) out.push(k)
  }
  return out
}

/** `C-u` / `M-5` / `C--` 攒出来的前缀参数。 */
export type Prefix = { n: number | null; neg: boolean; us: number } | null
export function prefixStep(p: Prefix, cmd: 'universal-argument' | 'digit-argument' | 'negative-argument', digit = 0): Prefix {
  if (cmd === 'universal-argument') return p && p.n === null && !p.neg ? { ...p, us: p.us + 1 } : p ?? { n: null, neg: false, us: 1 }
  if (cmd === 'negative-argument') return { n: p?.n ?? null, neg: !p?.neg, us: 0 }
  return { n: (p?.n ?? 0) * 10 + digit, neg: p?.neg ?? false, us: 0 }
}
export function prefixValue(p: Prefix): number | null {
  if (!p) return null
  if (p.us) return 4 ** p.us
  return p.n === null ? (p.neg ? -1 : null) : p.neg ? -p.n : p.n
}
