// **眼前这一屏里的每一个链接** —— 给链接贴标签的那几条(link-hints.tsx)从这儿拿候选。
//
// 三种:点得动的(正文里的链接、文件名、工具卡上的文件),写在字里、还不是链接的网址(代码、草稿纸、
// 输入框,字在哪儿见 avy-text.ts),终端里的网址。打开的时候和鼠标点它走同一条路(open-at-point.ts)。
//
// 网页标签、html / pdf 预览的内容在另一个文档里,够不着,`foreign` 说的就是它。

import type { Terminal } from '@xterm/xterm'
import { readScreen } from './avy-text'
import { drawn, type TagSpot } from './avy-tags'
import { CLICKABLE, linkOf, urlLink, urlsIn, type Link } from './open-at-point'
import { lineAt, openTerms } from './term-copy-mode'

export interface ScreenLink extends TagSpot {
  link: Link
}

export interface ScreenLinks {
  /** 从上到下、从左到右。 */
  links: ScreenLink[]
  /** 眼前还摆着一块够不着的(网页、html / pdf 预览)。 */
  foreign: boolean
  /** 收掉量位置用的那层镜像。 */
  close: () => void
}

/** 代码和终端里的另有收法;备注里光标停在链接上时冒出来的那张小卡,写的就是那个链接,不重复算。 */
const NOT_HERE = '.monaco-editor, .xterm, .avy, .mdxeditor-popup-container, [aria-hidden="true"]'

const FOREIGN = '.preview-site__host, iframe'

/** 折成几行的链接,标签贴在露着的头一行上。 */
function rectOf(el: Element): DOMRect | null {
  const all = [...el.getClientRects()].filter((r) => r.width > 0 && r.height > 0)
  return (all.length > 1 && all.find((r) => drawn({ rect: () => r, owner: () => el }))) || all[0] || null
}

const clickables = (): ScreenLink[] =>
  [...document.querySelectorAll(CLICKABLE)]
    .filter((el) => !el.closest(NOT_HERE))
    .map((el) => ({ rect: () => (el.isConnected ? rectOf(el) : null), owner: () => el, link: linkOf(el) }))

/** 终端里露着的那几排。一条长网址折成几排的算一个。 */
function inTerm(host: Element, term: Terminal): ScreenLink[] {
  const wide = term.cols + 1
  const buf = (): Terminal['buffer']['active'] => term.buffer.active
  const out: ScreenLink[] = []
  const top = buf().viewportY
  for (let y = top; y < top + term.rows; ) {
    const line = lineAt(term, y)
    for (const { from, to, href } of urlsIn(line.text)) {
      // 头几排已经滚上去了的,标签贴在露着的第一个字上。
      const spot = line.at.slice(from, to).find((p) => p >= top * wide)
      if (spot === undefined) continue
      const [row, col] = [Math.floor(spot / wide), spot % wide]
      out.push({
        link: urlLink(href),
        owner: () => host,
        rect: () => {
          const at = row - buf().viewportY
          // 又有输出进来,那一排可能已经是别的字了。
          if (at < 0 || at >= term.rows || lineAt(term, row).text.slice(from, to) !== line.text.slice(from, to)) return null
          const box = host.querySelector('.xterm-screen')?.getBoundingClientRect()
          if (!box) return null
          const [w, h] = [box.width / term.cols, box.height / term.rows]
          return new DOMRect(box.left + col * w, box.top + at * h, w, h)
        }
      })
    }
    y = line.last + 1
  }
  return out
}

export function linksOnScreen(): ScreenLinks {
  const { texts, close } = readScreen()
  const inText = texts.flatMap((t) =>
    urlsIn(t.text).flatMap(({ from, href }): ScreenLink[] => {
      const owner = t.owner(from)
      // 已经是链接的,上面收过了。
      return owner.closest(CLICKABLE) ? [] : [{ link: urlLink(href), rect: () => t.rect(from), owner: () => owner }]
    })
  )
  const inTerms = [...openTerms].flatMap(([host, { term }]) => inTerm(host, term))
  const seen = [...clickables(), ...inText, ...inTerms].flatMap((l) => {
    const r = drawn(l)
    return r ? [{ l, r }] : []
  })
  seen.sort((a, b) => a.r.top - b.r.top || a.r.left - b.r.left)
  const foreign = [...document.querySelectorAll(FOREIGN)].some((el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && (el.checkVisibility?.() ?? true)
  })
  return { links: seen.map((s) => s.l), foreign, close }
}
