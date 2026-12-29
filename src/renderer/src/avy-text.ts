// **⌘J 能跳进去的正文:眼前这一屏里的每一段字。**
//
// 四种地方,各有各的「字在哪儿」和「光标怎么放」:对话记录(自己画的光标,point.ts)、文档预览
// (只有浏览器的选区)、代码编辑器(登记在 local-command.ts 的那个实例)、输入框和草稿纸(字不在
// DOM 里,靠镜像量,field-hits.ts)。这里把它们都摊成同一种东西(ScreenText),avy-jump.tsx 只管
// 按字找、贴标签、跳。
//
// 只收看得见的:列表里已经滚出去的那几格、别的标签都不看。滚动框裁掉的、被弹窗盖住的由
// avy-jump.tsx 拿 `owner` 去判。

import { message } from './echo'
import { DOC_ATTR } from './find-doc'
import { openFieldHits, type FieldHits } from './field-hits'
import { localRunners, type ScreenText } from './local-command'
import { addrOf, boxOf, hasMark, landField, landPoint, pointOf, pointTo, selectable } from './point'
import { fieldPoint } from './text-mark'

const CHAT = '.chat__log[data-focus-region="chat"]'
const DOC = `[${DOC_ATTR}]`

/** 正文里回车有反应的东西:链接、文件名、工具卡的开合。 */
export const CONTROL = 'a[href], button:not([disabled]), summary'

export interface ScreenTexts {
  /** 光标所在的那块排在最前面,它的命中拿最短的标签。 */
  texts: ScreenText[]
  /** 正文各自的那块 DOM。里头的列表行、整块面板不必再当一个目标收。 */
  roots: Element[]
  /** 收掉量位置用的那层镜像。 */
  close: () => void
}

const onScreen = (r: DOMRect | undefined): boolean =>
  !r || (r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth)

const shown = (el: Element): boolean => onScreen(el.getBoundingClientRect()) && (el.checkVisibility?.() ?? true)

const span = (t: Text, from: number, to: number): Range => {
  const r = document.createRange()
  r.setStart(t, from)
  r.setEnd(t, to)
  return r
}

/**
 * `root` 里看得见的字。连在一起画的算一段(`周<b>报</b>` 里打 zb 要找得到),换了一块就断开 ——
 * 上一段的末尾和下一段的开头不是「相邻的两个字」。
 */
function readDom(root: Element, land: (t: Text, at: number) => void): ScreenText[] {
  const out: ScreenText[] = []
  let parts: { from: number; t: Text }[] = []
  let text = ''
  let box: Element | null = null
  const flush = (): void => {
    if (text.trim()) {
      const [mine, whole] = [parts, text]
      const find = (i: number): [Text, number] => {
        const p = mine.findLast((x) => x.from <= i)!
        return [p.t, i - p.from]
      }
      out.push({
        text: whole,
        rect: (i) => {
          const [t, at] = find(i)
          // 她还在往下说:这段字可能已经换掉,或者变短了
          return t.isConnected && at < t.length ? (span(t, at, at + 1).getBoundingClientRect?.() ?? null) : null
        },
        owner: (i) => find(i)[0].parentElement ?? root,
        go: (i) => land(...find(i))
      })
    }
    parts = []
    text = ''
  }
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
    const mine = boxOf(t)
    if (mine !== box) flush()
    box = mine
    // 空白不用量,留着当间隔。
    if (t.data.trim() && !(onScreen(span(t, 0, t.length).getBoundingClientRect?.()) && selectable(t))) {
      flush()
      continue
    }
    parts.push({ from: text.length, t })
    text += t.data
  }
  flush()
  return out
}

/** 落在链接、按钮里头的话焦点给它:回车就能打开。不在就给整块。 */
const focusAt = (t: Text, whole: HTMLElement | null): void =>
  (t.parentElement?.closest<HTMLElement>(CONTROL) ?? whole)?.focus({ preventScroll: true })

const readChat = (log: HTMLElement): ScreenText[] =>
  [...log.querySelectorAll('[data-row]')].filter(shown).flatMap((row) =>
    readDom(row, (t, at) => {
      focusAt(t, log)
      const addr = addrOf(t, at)
      if (addr) landPoint(log, addr, pointOf(log), hasMark(log))
    })
  )

/** 文档预览没有自己的光标,落点就是浏览器的选区;正选着一段的话,选区拉过去。 */
const readDoc = (doc: HTMLElement): ScreenText[] =>
  readDom(doc, (t, at) => {
    const sel = window.getSelection()
    const from = sel && !sel.isCollapsed && doc.contains(sel.anchorNode) ? ([sel.anchorNode!, sel.anchorOffset] as const) : null
    focusAt(t, doc.closest<HTMLElement>('[data-focus-region="doc"]'))
    if (from) sel!.setBaseAndExtent(...from, t, at)
    else sel?.collapse(t, at)
    // 只读的文档里浏览器不画光标,不说一声的话看着像没跳。
    const near = t.data.slice(at).split('\n')[0].trim().slice(0, 12)
    message(from ? `选到「${near}」前面了` : `光标放到「${near}」前面了`)
  })

export function readScreen(): ScreenTexts {
  const blocks: [Element, () => ScreenText[]][] = []
  for (const log of document.querySelectorAll<HTMLElement>(CHAT)) blocks.push([log, () => readChat(log)])
  for (const doc of document.querySelectorAll<HTMLElement>(DOC)) blocks.push([doc, () => readDoc(doc)])
  for (const [host, runner] of localRunners()) if (runner.screen) blocks.push([host, runner.screen])

  const opened: FieldHits[] = []
  for (const el of document.querySelectorAll('textarea')) {
    if (!el.value || el.closest('.monaco-editor, .xterm')) continue
    let hits: FieldHits | null = null
    blocks.push([
      el,
      () => [
        {
          text: el.value,
          rect: (i) => {
            if (!hits) opened.push((hits = openFieldHits(el)))
            return hits.at(i)
          },
          owner: () => el,
          go: (i) => {
            el.focus({ preventScroll: true })
            landField(el, i, fieldPoint(el))
            pointTo(el, i)
          }
        }
      ]
    ])
  }

  const here = document.activeElement
  const seen = blocks.filter(([el]) => shown(el))
  const first = seen.filter(([el]) => el.contains(here))
  return {
    texts: [...first, ...seen.filter((b) => !first.includes(b))].flatMap(([, read]) => read()),
    roots: seen.map(([el]) => el),
    close: () => opened.splice(0).forEach((h) => h.close())
  }
}
