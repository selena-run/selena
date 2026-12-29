// 草稿纸收起时是什么样子,再打开就回到什么样子 —— Emacs 里切走 *scratch* 再切回来,光标、滚动、标记、
// 撤销历史都在原处。纸一收起整个组件就卸掉了,这几样跟着那个 textarea 一起没,所以在这儿留一份。
//
// ⚠️ 正文不归这儿管:主进程那份才算数(全局唯一、能崩溃恢复)。这儿的 `text` 只用来认「字还是离开时
//    那份吗」—— 不是的话光标和历史说的就是另一份字,一样都不接。

import { replaceIn } from './text-edit'
import { fieldMarks, setFieldMarks } from './text-mark'
import { adoptHistory, takeHistory } from './undo-ring'

interface Kept {
  text: string
  sel: [from: number, to: number, dir: HTMLTextAreaElement['selectionDirection']]
  scroll: [top: number, left: number]
  marks: ReturnType<typeof fieldMarks>
  history: ReturnType<typeof takeHistory>
}

let kept: Kept | null = null

/** 纸要走了:记下此刻的样子。`ta` 可以已经不在页面上。 */
export function keepScratch(ta: HTMLTextAreaElement): void {
  kept = {
    text: ta.value,
    sel: [ta.selectionStart, ta.selectionEnd, ta.selectionDirection],
    // 已经不在页面上的量不出滚动,沿用走的那一刻记下的。
    scroll: ta.isConnected || !kept ? [ta.scrollTop, ta.scrollLeft] : kept.scroll,
    marks: fieldMarks(ta),
    history: takeHistory(ta)
  }
}

/** 纸回来了,正文也摆好了:接着离开时的样子。`false` = 字不是那份(或者还没离开过),什么都没动。 */
export function resumeScratch(ta: HTMLTextAreaElement): boolean {
  if (!kept || kept.text !== ta.value) return false
  ta.setSelectionRange(...kept.sel)
  ;[ta.scrollTop, ta.scrollLeft] = kept.scroll
  setFieldMarks(ta, kept.marks)
  adoptHistory(ta, kept.history)
  return true
}

/** 测试用:一张从没打开过的纸。 */
export function forgetScratch(): void {
  kept = null
}

/**
 * 存成文件之后把纸清空。清空算一步能撤的改动 —— 存错了、还想接着写,`⌃/` 就回来了。
 * `sent` 是存下去的那份:等回执的工夫字又变了就不清(`false`),清掉的会是没存过的字。
 */
export function clearSaved(ta: HTMLTextAreaElement, sent: string): boolean {
  if (ta.value !== sent) return false
  replaceIn(ta, 0, sent.length, '')
  return true
}
