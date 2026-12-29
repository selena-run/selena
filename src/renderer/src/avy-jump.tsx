// ─────────────────────────────────────────────────────────────────────────────
// 「打两个字符跳过去」的浮层 —— emacs 的 avy / ace-pinyin。跳得到两种东西:正文里的字(光标放到
// 它前面,在哪儿有字见 avy-text.ts)和能聚焦的界面元素(按钮、列表行)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 交互照 `ace-pinyin-jump-char-2` 的原样,**先输入后贴标签**(不是 Vimium 的先贴后选):
//   ① 打第一个字符 → 当场告诉你还剩几处(打下去有没有戏,不用瞎试)
//   ② 打第二个字符 → 0 处:明说没找到;**1 处:直接跳**;多处:每处盖一个 home row 标签
//   ③ 按那个标签 → 跳过去
//
// 每打一个字符都照那一刻的屏幕重找一遍:她正说着话的时候,⌘J 按下去到打完两个字符之间正文已经
// 往下长了好几行。标签贴上之后跟着滚动、缩放走,编号不变。
//
// 标签长短不一,正文的命中排在前面、拿短的(见 emacs/avy.ts 的 `assignAvyLabels`)。两位起是
// 一位一位地打,每打一位屏幕上就只剩那一段的候选 —— 收窄本身就是反馈,不需要额外的提示。
//
// ## 为什么是 focus 而不是 click
//
// avy 的语义是**把光标挪过去**,不是替你按下去。这不只是忠于原作 —— 界面上有「删除」
// 「撤销推送」这种按钮,跳过去顺手替人点了是不可接受的失效模式。跳过去之后按 Enter/Space
// 激活是用户自己的一步。
//
// 而这条在本仓恰好是**免费**的:待办行那个 `div[tabindex=-1]` 上写着「键盘光标就是焦点」
// (见 task-row.tsx),所以对它来说 focus 就已经是"选中"了。
//
// ## 界面元素因此只收**能聚焦**的
//
// `role="button"` 但没有 tabindex 的 div 跳不过去。那是既有的可访问性问题(键盘本来也
// 到不了它),该在那个组件上修,不该由这里发明一个"临时塞个 tabindex 再 focus"的偏方 ——
// 那会在跳走之后留下一个 Tab 序列被悄悄改过的 DOM。

import { useEffect, useRef, useState } from 'react'
import { drawn, TagLayer, useTagKeys, useTags, type TagSpot } from './avy-tags'
import { readScreen } from './avy-text'
import { avyMatches, avyMatchesPrefix, avySpots, isAvyKey } from './emacs/avy'
import { pushSite, siteNow } from './isearch'
import { selectable } from './point'

/**
 * 能聚焦的东西。`[tabindex]` 那条**含 -1** 是关键:本仓的行元素(待办卡、文件树行)
 * 一律是 `tabIndex={-1}` —— 刻意不进 Tab 序列(一屏几十条,Tab 就再也走不出去),
 * 但焦点落得进去。它们正是最值得跳的那批。
 */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]'

/** 一个能整块跳的界面元素。 */
interface AvyTarget {
  el: HTMLElement
  /** 参与匹配的文字(正文 + aria-label + title,见 textOf)。 */
  text: string
}

/** 跳得到的一处。 */
interface AvyHit extends TagSpot {
  go: () => void
}

/** 里头有 avy-text.ts 会当正文收走的字吗。 */
function readable(el: HTMLElement): boolean {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null)
    if (t.data.trim() && selectable(t)) return true
  return false
}

/**
 * 拿这个元素的什么字去匹配。
 *
 * 三样都要:正文([写周报] 那种带文字的行)、`aria-label` 与 `title`(纯图标按钮 ——
 * 待办行上那颗「标记在等别人」就只有 aria-label,不带上它这类按钮就永远跳不到)。
 *
 * `roots` = 按字跳的那几块。里头的字已经一个一个收过了(输入框里的也是),这儿再拿来匹配,
 * 同一处会多出一个标签来,本来唯一的那处就得多按一记。
 */
function textOf(el: HTMLElement, roots: readonly Element[]): string {
  const taken = el instanceof HTMLTextAreaElement || (roots.some((r) => r.contains(el)) && readable(el))
  const body = taken ? '' : (el.textContent ?? '').replace(/\s+/g, ' ').trim()
  const aria = el.getAttribute('aria-label') ?? ''
  const title = el.getAttribute('title') ?? ''
  return [body, aria, title].filter(Boolean).join(' ')
}

/** 此刻**看得见**吗。0 尺寸、滚出视口、`visibility:hidden`、`aria-hidden` 一概不收。 */
function visible(el: HTMLElement, rect: DOMRect): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false
  if (rect.bottom < 0 || rect.right < 0) return false
  if (rect.top > window.innerHeight || rect.left > window.innerWidth) return false
  if (el.closest('[aria-hidden="true"]')) return false
  // checkVisibility 覆盖 display:none / visibility:hidden / content-visibility。
  // 可选链是给 jsdom 留的 —— 那边没实现这个 API,缺了就退回上面几条几何判断。
  return el.checkVisibility?.() ?? true
}

/** 收集此刻屏幕上能整块跳的东西。**每次都重来** —— 界面是活的,缓存必然过期。 */
export function collectAvyTargets(roots: readonly Element[] = []): AvyTarget[] {
  const out: AvyTarget[] = []
  for (const node of document.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)) {
    // 浮层自己的东西不参与(它此刻也在 DOM 里)。
    if (node.closest('.avy')) continue
    // 右侧面板整块、装着正文的那几块也能聚焦,但它们不是一处 —— 它们的字是里头所有东西的字,
    // 里头每一处都会跟它撞成两个。
    if (node.matches('[data-layer]')) continue
    if (!(node instanceof HTMLTextAreaElement) && roots.some((r) => node.contains(r))) continue
    if (!visible(node, node.getBoundingClientRect())) continue
    const text = textOf(node, roots)
    if (!text) continue // 没有字就没法按字跳
    out.push({ el: node, text })
  }
  return out
}

/** 打了 `typed`(一个或两个字符)之后,屏幕上够得着的每一处。正文在前,界面元素在后。 */
export function findHits(typed: string): { hits: AvyHit[]; close: () => void } {
  const { texts, roots, close } = readScreen()
  const hits: AvyHit[] = []
  const owners = new Set<Element>()
  for (const s of texts)
    for (const i of avySpots(s.text, typed)) {
      const owner = s.owner(i)
      const hit: AvyHit = { rect: () => s.rect(i), owner: () => owner, go: () => s.go(i) }
      if (!drawn(hit)) continue
      hits.push(hit)
      owners.add(owner)
    }
  const match = typed.length === 1 ? avyMatchesPrefix : avyMatches
  for (const { el, text } of collectAvyTargets(roots)) {
    // 里头的字已经命中了(链接的 title 又写了一遍同样的字)⇒ 就是同一处。
    if (!match(text, typed) || [...owners].some((o) => el.contains(o))) continue
    // 开关的那个 input 常是透明的,画出来的是同一个 label 里别的东西。
    const hit: AvyHit = {
      rect: () => el.getBoundingClientRect(),
      owner: () => el.closest('label') ?? el,
      go: () => el.focus({ preventScroll: false }) // 只 focus,理由见文件头
    }
    if (drawn(hit)) hits.push(hit)
  }
  return { hits, close }
}

export function AvyJump({ onClose }: { onClose: () => void }): React.ReactElement {
  const [typed, setTyped] = useState('')
  /** 只打了第一个字符时,屏幕上还够得着几处。 */
  const [reach, setReach] = useState(0)
  /** 打满两个字符之后的候选。没打满就是空。 */
  const [hits, setHits] = useState<AvyHit[]>([])
  /** 标签已经打了的几位。标签长短不一,一位一位地攒。 */
  const [picked, setPicked] = useState('')
  // 「没找到」那句话:`pair` = 那两个字符全屏没有,`label` = 标签这一位打歪了。
  // 都不自动退出 —— 退出了用户就不知道刚才为什么没反应。
  const [miss, setMiss] = useState<'' | 'pair' | 'label'>('')
  /** 收掉上一次量位置用的镜像。 */
  const closeRef = useRef(() => {})
  useEffect(() => () => closeRef.current(), [])
  const tags = useTags(hits)

  const jump = (hit: AvyHit): void => {
    onClose()
    // 关闭之后再动光标:浮层还挂着时 React 可能在同一帧里重排,焦点会被带走。
    requestAnimationFrame(() => {
      pushSite(siteNow()) // 跳走之前记一笔,⌥, 回得来
      hit.go()
    })
  }

  /** 照此刻的屏幕找一遍。 */
  const find = (chars: string): AvyHit[] => {
    closeRef.current()
    const found = findHits(chars)
    closeRef.current = found.close
    return found.hits
  }

  useTagKeys((ch) => {
    if (typed.length < 2) {
      if (!isAvyKey(ch)) return
      setMiss('')
      const next = typed + ch
      setTyped(next)
      const now = find(next)
      if (next.length === 1) setReach(now.length)
      else if (now.length === 1) jump(now[0])
      else if (now.length) setHits(now)
      else {
        // 没找到:清回去让人重打,并留一句话。不自动关 —— 关掉的话用户只会看到
        // "按了没反应"。
        setMiss('pair')
        setTyped('')
      }
      return
    }
    // 打满了 —— 这一记是在选标签,一位一位地收窄。
    const to = tags.narrow(picked, ch)
    if (to && 'at' in to) return jump(hits[to.at])
    // 这一位没有对应的标签的话,退回从头打标签(那两个字符不用重打),并说一句 ——
    // 静默吞掉的话,用户会以为整个浮层挂了。
    setMiss(to ? '' : 'label')
    setPicked(to?.picked ?? '')
  }, onClose)

  return (
    <div className="avy" role="presentation">
      {/* 标签层。pointer-events:none —— 它盖在整个界面上,不该吃掉鼠标。 */}
      <TagLayer tags={tags} picked={picked} />
      <div className="avy__hint">
        {miss === 'pair' ? (
          <span className="avy__miss">这两个字符在屏幕上没找到 —— 重打两个,或 Esc 退出</span>
        ) : miss === 'label' ? (
          <span className="avy__miss">没有这个标签 —— 重按一遍标签上的字母,或 Esc 退出</span>
        ) : typed.length === 0 ? (
          <span>
            {/* 键帽走全仓同一副 `.kbd` 原子(styles.css 末尾那一段)。 */}
            打两个字符跳过去,正文、按钮、列表行都行 —— 汉字按拼音首字母,「周报」= <span className="kbd">z</span>{' '}
            <span className="kbd">b</span>
          </span>
        ) : typed.length === 1 ? (
          <span>
            <span className="kbd">{typed}</span> …… 还有 {reach} 处够得着
          </span>
        ) : (
          <span>
            <span className="kbd">{typed}</span> → {hits.length} 处,
            {picked ? (
              <>
                已按 <span className="kbd kbd--on">{picked}</span>,接着按标签上剩下的字母
              </>
            ) : (
              <>按标签上的字母跳</>
            )}
            {tags.hidden > 0 && <em className="avy__over">(还有 {tags.hidden} 处没编号,换两个字符缩小范围)</em>}
          </span>
        )}
      </div>
    </div>
  )
}
