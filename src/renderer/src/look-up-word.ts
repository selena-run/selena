// **查光标处的词**(⌥M x w d)—— 选中了就查选中的。词典在主进程那头开(main/dictionary.ts)。

import { message } from './echo'
import type { OtherPage } from './link-hints'
import { commandFocus, currentPlace } from './local-command'
import { lineAtPoint } from './open-at-point'
import { wordAt } from './swoop'
import { openTerms } from './term-copy-mode'

const LATIN = /[\p{Script=Latin}\p{M}]+(?:['’][\p{Script=Latin}\p{M}]+)*/gu

/** 这一行里 `at` 处的词。西文按字母断开(`look_up` 停在哪半边查哪半边),别的按词切。 */
export function dictWordAt(line: string, at: number): string {
  for (const m of line.matchAll(LATIN)) if (m.index <= at && at <= m.index + m[0].length) return m[0]
  // 光标停在词尾的时候,压着的是后面那个字。
  return wordAt(line, at) || wordAt(line, Math.max(0, at - 1))
}

function selected(): string {
  const place = currentPlace()
  if (place) return place.selection ? place.text : ''
  const el = commandFocus()
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)
    return el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
  const term = el?.closest('[data-focus-region="terminal"]')
  if (term) return openTerms.get(term)?.term.getSelection() ?? ''
  return window.getSelection()?.toString() ?? ''
}

/** `from` = 键是在哪个别的文档里按的(link-hints.tsx),光标在那一页里头。 */
export async function lookUpWord(from: OtherPage | null): Promise<void> {
  if (from) return message(`${from}里头的词够不着,查不了`)
  const l = lineAtPoint()
  const word = selected().trim() || (l ? dictWordAt(l.line, l.at) : '')
  if (!word) return message('光标处没有词可查')
  const said = {
    ok: `在系统词典里查「${word}」`,
    'not-a-word': '一次只查一个词',
    unsupported: '这个系统没有自带的词典,只有 Mac 上能查',
    failed: `系统词典没打开,「${word}」没查成`
  }
  message(said[await window.api.browser.lookUpWord(word).catch(() => 'failed' as const)])
}
