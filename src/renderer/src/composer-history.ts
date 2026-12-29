// 输入框里 ⌥P / ⌥N 翻**这段对话里发过的话**(emacs comint 的 `M-p` / `M-n`)。
// 主对话的输入框和秘书的输入框共用这一份。
//
// 一摞格子:最底下那格(0)是还没发出去的草稿,往上一格格是发过的话,新的在前。
// 每次挪走之前先把框里此刻的字存回所在的那一格,所以翻出来改了几个字再翻走,改动还在。
//
// ⚠️ 来源在**开始翻的那一刻拍一份**,翻的途中不跟着对话变:流式更新、历史刚载入、别的屏幕上
//    又发了一句,都会让「第 3 条」指向另一句话。回到草稿那一格再往上翻,才重新拍。

import type { ChatItem } from './chat-types'
import { message } from './echo'
import { noteOtherCommand } from './kill-ring'
import { takeArg } from './prefix-arg'
import { replaceIn } from './text-edit'

/** 正翻着的那一摞。发送、换对话时调用方把它丢掉。 */
export interface HistoryWalk {
  /** 拍下来的来源,新的在前。`slots[i + 1]` 原本就是 `sent[i]`。 */
  sent: readonly string[]
  /** 每一格此刻的字(改过的就是改过的样子)。`slots[0]` = 草稿。 */
  slots: readonly string[]
  /** 框里现在是哪一格。 */
  at: number
}

/** 我在这段对话里说过的话,新的在前。只贴了图没写字的跳过,连着说的同一句只算一条。 */
export function sentTexts(items: readonly ChatItem[]): string[] {
  const out: string[] = []
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user' && it.text.trim() && it.text !== out.at(-1)) out.push(it.text)
  }
  return out
}

/**
 * 翻一格。`now` = 框里此刻的字,`dir` 1 = 更早,-1 = 更近。
 * 回 `text` = 该换成这段字;回 `note` = 没得翻了,说这一句。两头都不绕回去。
 */
export function stepHistory(
  walk: HistoryWalk | null,
  now: string,
  sent: readonly string[],
  dir: 1 | -1
): { walk: HistoryWalk; text: string } | { walk: HistoryWalk; note: string } {
  const kept = walk && land(walk, now)
  // 站在草稿上、又一格都没改过:没有要留的东西,按此刻的对话重拍一份。
  const w = kept && (kept.at > 0 || kept.sent.some((s, i) => s !== kept.slots[i + 1])) ? kept : { sent, slots: [now, ...sent], at: 0 }
  // 和框里一模一样的格子跳过去(草稿正好就是上一句话),不然这一记看着像没反应。
  let to = w.at + dir
  while (w.slots[to] === now) to += dir
  const text = w.slots[to]
  if (text !== undefined) return { walk: { ...w, at: to }, text }
  return { walk: w, note: dir === -1 ? '已经是草稿了' : w.sent.length ? '没有更早的了' : '这段对话里还没发过话' }
}

/**
 * 把框里此刻的字记回去。
 *
 * ⚠️ 对不上所在那一格、却和另一格一字不差,是 ⌃/ 把某一次翻动撤回去了:人已经站在那一格上,
 *    挪过去就行。照「改过了」存的话,这一格原来那句就再也翻不到。
 */
function land(w: HistoryWalk, now: string): HistoryWalk {
  if (w.slots[w.at] === now) return w
  let at = -1
  w.slots.forEach((s, i) => {
    if (s === now && (at < 0 || Math.abs(i - w.at) < Math.abs(at - w.at))) at = i
  })
  return at >= 0 ? { ...w, at } : { ...w, slots: w.slots.map((s, i) => (i === w.at ? now : s)) }
}

/**
 * 在一个输入框里真的翻一次(⌃U 数字 = 一次翻几格)。返回新的那一摞,调用方存着。
 *
 * 写回走 `replaceIn`:⌃/ 一步撤得回来,受控组件也照常收到 input。
 */
export function flipHistory(
  el: HTMLTextAreaElement,
  walk: HistoryWalk | null,
  items: readonly ChatItem[],
  dir: 1 | -1
): HistoryWalk | null {
  noteOtherCommand()
  const sent = sentTexts(items)
  let w = walk
  let now = el.value
  let note = ''
  const asked = takeArg() // 负数 = 往另一头翻
  for (let n = Math.max(1, Math.abs(asked)); n > 0; n--) {
    const r = stepHistory(w, now, sent, asked < 0 ? (dir === 1 ? -1 : 1) : dir)
    w = r.walk
    if ('note' in r) {
      note = r.note
      break
    }
    now = r.text
  }
  // 翻得动就是空串,把上一记那句「没有更早的了」擦掉:mac 的 ⌥N 是死键,echo.ts 自己不擦。
  message(note)
  if (now !== el.value) {
    replaceIn(el, 0, el.value.length, now)
    el.scrollTop = el.scrollHeight // 光标在末尾,长文翻出来得看得见它
  }
  return w
}
