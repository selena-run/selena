// 不经按键的两路撤销,也收到 undo-ring.ts 那一条历史上来。
//
// ⌘Z 在 keydown 就按 ⌃/ 跑了(shared/key-aliases.ts)。剩下的是:
//   · 浏览器自己要翻它那份历史 —— 它先派一记 beforeinput(historyUndo / historyRedo);
//   · 「编辑」菜单里点的,以及焦点那儿没人接的 ⌘Z(mac 上落到菜单),主进程送过来;
//   · mac 以外,撤销没有默认键,人按的是 Ctrl+Z。
//
// 菜单不能只管输入框:焦点在密码框、网页预览、代码编辑器里时,那两项照样得有用。

import { useEffect } from 'react'
import { keydownFor, runContextCommand } from './context-commands'
import { message } from './echo'
import type { Given } from './emacs/prefix-arg'
import { fromMainProcess, runEmacsInField } from './emacs-keys'
import { fullCommandArg } from './prefix-arg'
import { composingIn, isTextField } from './undo-ring'

type Cmd = 'undo' | 'redo'

/** 在焦点所在的框里走一步。焦点不在我们记着的框里给 false。 */
function here(cmd: Cmd, given?: Given): boolean {
  const el = document.activeElement
  if (!isTextField(el)) return false
  if (!composingIn(el)) runEmacsInField(cmd, el, given) // 组字中归输入法
  return true
}

/**
 * 浏览器要翻它自己那份历史了。`target` 是**要被改的那个框**,不一定拿着焦点:那份历史整个页面共一份,
 * 焦点在密码框、在对话记录里,它照样会去改输入框的草稿。
 */
function onNativeHistory(e: InputEvent): void {
  const cmd = e.inputType === 'historyUndo' ? 'undo' : e.inputType === 'historyRedo' ? 'redo' : null
  if (!cmd || !isTextField(e.target)) return
  e.preventDefault()
  e.stopPropagation() // 到此为止:组字中让 undo-ring.ts 看见一记不算组字的,它会当成组字收场了
  if (!here(cmd)) message(cmd === 'undo' ? '没有可以撤销的改动了' : '没有可以重做的改动了')
}

/**
 * Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y。不能等浏览器自己起:撤的那步是我们拦下来做的,它那份里就没有东西可重做,
 * 重做那一记连 beforeinput 都不派。这几个键另有人接着(绑给了别的命令、代码编辑器)就不管。
 */
function onKeyDown(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.isComposing || !e.ctrlKey || e.metaKey || e.altKey) return
  const key = e.key.toLowerCase()
  const cmd = key === 'z' ? (e.shiftKey ? 'redo' : 'undo') : key === 'y' && !e.shiftKey ? 'redo' : null
  if (cmd && here(cmd)) e.preventDefault()
}

function onMenu(cmd: Cmd): void {
  const given = fullCommandArg()
  if (here(cmd, given)) return
  const el = document.activeElement
  // 密码框、内嵌页面、编辑器里的查找框,历史在浏览器手里。终端也走这边:替它按 ⌃/ 会原样喂给 shell。
  if (el?.matches('input, iframe, .find-widget textarea, .xterm textarea')) return window.api.shortcuts.nativeUndo(cmd)
  // 备注里的表格格子、代码块各是套在里面的一个编辑器,有自己的历史,只认 ⌘Z。
  if (el?.matches('[contenteditable] [contenteditable="true"]'))
    return void fromMainProcess(() => el.dispatchEvent(keydownFor(cmd === 'undo' ? 'meta+z' : 'meta+shift+z')))
  // 别处(代码编辑器、富文本、待办清单……)和从 M-x 选中「撤销」一样。
  void runContextCommand(cmd, given)
}

/** 主窗口、秘书面板各调一次。 */
export function useUndoRoutes(): void {
  useEffect(() => {
    window.addEventListener('beforeinput', onNativeHistory, true)
    // mac 上 ⌃Z 不是撤销,⌃Y 是粘贴。
    if (window.api.platform !== 'darwin') window.addEventListener('keydown', onKeyDown)
    const offMenu = window.api.shortcuts.onEditUndo(onMenu)
    return () => {
      window.removeEventListener('beforeinput', onNativeHistory, true)
      window.removeEventListener('keydown', onKeyDown)
      offMenu()
    }
  }, [])
}
