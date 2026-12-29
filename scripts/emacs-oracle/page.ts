// Selena 侧运行器(真 Chromium 页面)。ui-shared(只留 eventSignature/kbRef)和 monaco 是桩,别的全是产品源码。
import * as monaco from 'monaco-editor/editor/editor.api'
import 'monaco-editor/features/register.all'
import { emacsCommandFor, runEmacsInField, runEmacsInText, runLocalCommandAtFocus, consumeArgDigit } from '@r/emacs-keys'
import { attachEmacsKeys, editorHasMark } from '@r/editor/emacs-keys'
import { shouldSwallowAltGlyph } from '@r/alt-glyph-guard'
import { hasTextMark, clearTextMark, pointOf, placeAt, hasMark, regionText } from '@r/point'
import { configureKillRingUi, ringSnapshot, resetKillRing } from '@r/kill-ring'
import { kbRef, eventSignature } from '@r/ui-shared'
import { BARE_MOD, DEFAULT_LEADER_KEYS } from '@s/leader'
import { PATH_ALIASES } from '@s/key-aliases'
import { resolveTransientKey, STAY_AFTER, type TransientId } from '@s/transient'
import type { KeybindAction } from '@s/store'
import { runBrowserKey } from '@r/emacs-field-fallback'
import { cancelArg, argPending, resetPrefixArg, startCommandArgs, takeFullArg } from '@r/prefix-arg'
import { currentMessage, clearMessage } from '@r/echo'
import { pageScreenDir } from '@r/emacs-scroll'

// ── ⌥M x 那一组:替主进程站着的那一段 ──
// 真的应用里前缀后面的键页面收不到,走的是主进程的表和状态机(shared/leader.ts、transient.ts)。这儿用
// 同一张表、同一个判断:等着的时候键先到这儿,认得的吞掉、发命令,连按态里不认的退出来再照常走。
const PATHS = new Map<string, KeybindAction>()
for (const { path, action } of PATH_ALIASES) if (path.startsWith('x ')) PATHS.set(path, action)
for (const [action, path] of Object.entries(DEFAULT_LEADER_KEYS)) if (path.startsWith('x ')) PATHS.set(path, action as KeybindAction)
let steps: string | null = null
let hold: TransientId | null = null
const quit = (): void => {
  steps = hold = null
  for (const f of (window as any).__leader) f(null)
}
window.api.shortcuts.cancelLeader = quit
function startPrefix(): void {
  if (hold) quit()
  steps = ''
}
const fire = (action: KeybindAction): void => void runLocalCommandAtFocus(action, takeFullArg())
window.addEventListener(
  'keydown',
  (e) => {
    if ((steps === null && !hold) || BARE_MOD.has(e.key.toLowerCase())) return
    const sig = eventSignature(e) ?? ''
    if (hold) {
      const next = resolveTransientKey(hold, { sig, digit: null, repeat: false, cancelSig: '' })
      if (next.kind === 'exit') quit()
      if (next.kind === 'exit' && next.retry) return
      e.preventDefault()
      e.stopImmediatePropagation()
      if (next.kind === 'fire') fire(next.action)
      return
    }
    e.preventDefault()
    e.stopImmediatePropagation()
    steps = `${steps} ${sig}`.trim()
    const action = PATHS.get(steps)
    if (!action) {
      if ([...PATHS.keys()].some((p) => p.startsWith(`${steps} `))) return
      ;(window as any).__passed.push('没有 ' + steps)
      return quit()
    }
    steps = null
    hold = STAY_AFTER[action] ?? null
    fire(action)
  },
  true
)
;(window as any).R = { BARE_MOD, startPrefix, monaco, attachEmacsKeys, editorHasMark, emacsCommandFor, runEmacsInField, runEmacsInText, runLocalCommandAtFocus, consumeArgDigit, hasTextMark, clearTextMark, pointOf, placeAt, hasMark, regionText, kbRef, shouldSwallowAltGlyph, cancelArg, argPending, resetPrefixArg, startCommandArgs, takeFullArg, runBrowserKey, ringSnapshot, resetKillRing, configureKillRingUi, currentMessage, clearMessage, pageScreenDir }
