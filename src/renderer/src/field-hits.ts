// **在 `<textarea>` 上画命中** —— 给输入框里的 isearch 用;⌘J 按字跳只借它量某个字在哪儿。
//
// 搜索的时候焦点在那个接输入法的隐形 input 上(见 isearch.ts),而没拿着焦点的 textarea **不画
// 选区** —— 拿 `setSelectionRange` 当高亮,屏幕上什么都不会出现。textarea 里的字也不在 DOM 里,
// `CSS.highlights` 够不着。所以在它上面垫一层同样排版、字透明的副本,高亮画在副本上。
//
// 颜色不另起一套:往 ⌘F 用的那两个高亮名里添自己的 Range(styles.css 的 `::highlight(selena-find*)`),
// 皮肤对它们的改写也就一起生效。⚠️ 是**添**不是整个换掉 —— ⌘F 的查找栏可能正开着。
//
// jsdom 里没有 `CSS.highlights`:那时照样滚、照样算位置,只是没有颜色。

import { dressMirror } from './caret-rect'

/** 画多少处封顶。中文里搜一个「的」能有上千处,而看得见的只有当前那处周围的一屏。 */
const CAP = 400

const NAMES = ['selena-find', 'selena-find-on'] as const

export interface FieldHits {
  /** `hits` 全画上,`on` 那处换个颜色;`on`(或光标 `at`)不在看得见的地方就滚过去。 */
  paint: (hits: readonly (readonly [number, number])[], on: readonly [number, number] | null, at: number) => void
  /** 当前那处在屏幕上的位置,输入法的候选框要跟着它。 */
  rect: () => DOMRect | null
  /** 第 `at` 个字此刻在屏幕上的位置。 */
  at: (at: number) => DOMRect | null
  close: () => void
}

type Registry = Map<string, Set<Range> & { priority: number }>

function layer(i: 0 | 1): Set<Range> | null {
  const reg = (globalThis as unknown as { CSS?: { highlights?: Registry } }).CSS?.highlights
  if (!reg || typeof Highlight === 'undefined') return null
  let h = reg.get(NAMES[i])
  if (!h) {
    h = new Highlight() as unknown as Set<Range> & { priority: number }
    h.priority = i
    reg.set(NAMES[i], h)
  }
  return h
}

export function openFieldHits(el: HTMLTextAreaElement): FieldHits {
  const box = document.createElement('div')
  box.className = 'field-hits'
  box.setAttribute('aria-hidden', 'true')
  const sheet = document.createElement('div')
  box.appendChild(sheet)
  const chars = document.createTextNode(el.value)
  sheet.appendChild(chars)
  const host = el.parentElement ?? document.body
  host.appendChild(box)

  let mine: [Set<Range>, Range][] = []
  let current: Range | null = null

  /** 副本此刻被缩放了多少(面板的出场动画里不是 1)。 */
  const scale = (): number => box.getBoundingClientRect().width / box.offsetWidth || 1

  const scrolled = (): void => {
    sheet.style.transform = `translate(${-el.scrollLeft}px, ${-el.scrollTop}px)`
  }

  // 位置靠量,不靠推:先放到原点,差多少挪多少。这样不用管谁是它的定位祖先。
  const fit = (): void => {
    dressMirror(sheet, el)
    const cs = getComputedStyle(el)
    box.style.zIndex = cs.zIndex
    box.style.width = `${el.clientWidth}px`
    box.style.height = `${el.clientHeight}px`
    box.style.left = box.style.top = '0'
    const [a, b, k] = [el.getBoundingClientRect(), box.getBoundingClientRect(), scale()]
    box.style.left = `${(a.left - b.left) / k + (parseFloat(cs.borderLeftWidth) || 0)}px`
    box.style.top = `${(a.top - b.top) / k + (parseFloat(cs.borderTopWidth) || 0)}px`
    scrolled()
  }

  const clear = (): void => {
    for (const [h, r] of mine) h.delete(r)
    mine = []
  }

  const range = (from: number, to: number): Range => {
    const r = document.createRange()
    r.setStart(chars, Math.min(from, chars.length))
    r.setEnd(chars, Math.min(to, chars.length))
    return r
  }

  const reveal = (): void => {
    const r = current?.getBoundingClientRect?.()
    if (!r?.height) return
    const [k, paper] = [scale(), sheet.getBoundingClientRect()]
    const [top, tall] = [(r.top - paper.top) / k, r.height / k]
    if (top < el.scrollTop || top + tall > el.scrollTop + el.clientHeight) el.scrollTop = top - (el.clientHeight - tall) / 2
    // 不折行的那种(秘书收起时的一行框)是横着滚的。
    const [left, wide] = [(r.left - paper.left) / k, r.width / k]
    if (left < el.scrollLeft || left + wide > el.scrollLeft + el.clientWidth) el.scrollLeft = left - (el.clientWidth - wide) / 2
    scrolled()
  }

  const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
  watch?.observe(el)
  watch?.observe(host)
  window.addEventListener('resize', fit)
  el.addEventListener('scroll', scrolled)
  fit()

  return {
    paint: (hits, on, at) => {
      if (chars.data !== el.value) chars.data = el.value
      fit()
      clear()
      // 当前那处永远在画的那一窗里:从它前面一半封顶数的地方开始画。
      const i = on ? hits.findIndex((h) => h[0] >= on[0]) : 0
      const from = Math.max(0, Math.min((i < 0 ? hits.length : i) - CAP / 2, hits.length - CAP))
      const put = (which: 0 | 1, r: Range): void => {
        const h = layer(which)
        h?.add(r)
        if (h) mine.push([h, r])
      }
      for (const h of hits.slice(from, from + CAP)) if (h[0] !== on?.[0] || h[1] !== on[1]) put(0, range(...h))
      current = on ? range(...on) : range(at, at)
      if (on) put(1, current)
      reveal()
    },
    rect: () => current?.getBoundingClientRect?.() ?? null,
    at: (at) => range(at, at + 1).getBoundingClientRect?.() ?? null,
    close: () => {
      clear()
      watch?.disconnect()
      window.removeEventListener('resize', fit)
      el.removeEventListener('scroll', scrolled)
      box.remove()
    }
  }
}
