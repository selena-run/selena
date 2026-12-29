// 「最近按过的键」(⌃H l,emacs 的 `C-h l`):刚才那一下到底按成了什么。
//
// 主进程每认下一记带修饰的键、走完一串前缀就送来一条(打的字和终端里的键它从来不送)。存在这一侧,
// 是因为焦点在不在密码框里只有这一侧看得见 —— 那种时候按的一律不记。只在内存里,关掉就没了。

import { message } from './echo'
import { openHelm } from './helm'
import { lossageSource } from './helm-sources'
import { formatLeaderPath } from './ui-shared'
import { builtinKey, KEYBIND_LABELS } from '../../shared/keybinds'
import type { PressedKeys } from '../../shared/keymap'

/** 记多少条。 */
const MAX = 100
let log: readonly PressedKeys[] = []

/** 开始记。返回停的那个。 */
export function startLossage(): () => void {
  return window.api.shortcuts.onLossage((pressed) => {
    const el = document.activeElement
    if (el instanceof HTMLInputElement && el.type === 'password') return
    log = [...log.slice(1 - MAX), pressed]
  })
}

/** 按下去跑了什么。 */
function outcome({ seq, action, end }: PressedKeys, mac: boolean): string {
  const name = action ? `${KEYBIND_LABELS[action]} · ${action}` : ''
  switch (end) {
    case 'ran':
      return name
    case 'refused':
      return `${name}(那会儿用不了)`
    case 'cancel':
      return '按到一半取消了'
    case 'undefined':
      return '没有绑定'
    case 'own':
      return builtinKey(seq[0], mac)?.what ?? '那块地方自己的键,或者没有绑定'
  }
}

/** 列出来,最近的在最上面。 */
export function viewLossage(): void {
  if (log.length === 0) return message('还没有可列的 —— 只记带 ⌘ ⌃ ⌥ 的键和前缀那几串,打的字不记')
  const mac = window.api.platform === 'darwin'
  void openHelm({
    name: '最近按过的键',
    placeholder: '按键或命令名',
    sources: [lossageSource(log.map((p, i) => ({ id: String(i), keys: formatLeaderPath(p.seq, mac), what: outcome(p, mac) })).reverse())]
  })
}

/** 单测用。 */
export function resetLossage(): void {
  log = []
}
