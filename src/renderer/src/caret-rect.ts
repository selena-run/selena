// **textarea 里某个字符偏移在屏幕上的像素位置**。
//
// contenteditable 有 `Range.getBoundingClientRect()`,plain `<textarea>` 没有对应的原生 API——
// 想知道"光标此刻画在哪儿"只能造一个看不见的镜子 div:把会影响换行的 CSS 属性原样抄一份、
// 塞进"偏移之前的文字 + 一个标记 span",量那个 span 的位置。这是这个问题的标准解法
// (`component/textarea-caret-position` 那个包用的就是这一套),这里按同样的公式抄一份,
// 不引第三方依赖。
//
// 两种用法:`caretClientRect` 量一次就扔(弹菜单贴光标);`dressMirror` 只管把一个 div 穿成
// 那块输入框的样子,isearch 拿它垫一层来画命中(field-hits.ts)。样式都是现量的,不缓存 ——
// 窗口改字号/改宽度之后缓存只会读到脏值。

/** 会影响换行、因此必须原样抄进镜子 div 的属性(宽度和边框单独处理)。 */
const MIRROR_PROPS = [
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'textAlign',
  'direction',
  'fontVariantLigatures',
  'fontFeatureSettings',
  'fontKerning',
  'textRendering',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'lineHeight',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
  'textIndent',
  'textTransform',
  'whiteSpace',
  'wordBreak',
  'overflowWrap'
] as const

/**
 * 把 `mirror` 穿成 `ta` 的样子:同字体、同内边距,宽度等于**边框以内**那一块,于是同样的字断在
 * 同样的地方。镜子自己没有边框。
 *
 * 宽度从 computed style 取,不用 `getBoundingClientRect()`:后者量到的是缩放动画演到一半的框,
 * 也不知道滚动条占掉了多少 —— 字一多滚动条出来,镜子就比真的宽,断行全错。
 */
export function dressMirror(mirror: HTMLElement, ta: HTMLTextAreaElement | HTMLInputElement): void {
  const cs = getComputedStyle(ta)
  const dst = mirror.style as unknown as Record<string, string>
  const src = cs as unknown as Record<string, string>
  for (const p of MIRROR_PROPS) dst[p] = src[p]
  // textarea 从不合并空白:它的 nowrap 就是 pre。div 会合并,照抄过来连打的空格、tab、换行全对不上。
  // 单行框不折行,自己的 white-space 却写着 normal(不折行的是它里头那一层)。
  if (cs.whiteSpace === 'nowrap' || ta instanceof HTMLInputElement) mirror.style.whiteSpace = 'pre'
  // 行高要原样的倍数(1.55),不要换算好的像素(21.7px):Chromium 对两者取整不同,每行差 1/64px,
  // 长稿子翻到后面能错开半行。
  const leading = ta.computedStyleMap?.().get('line-height')
  if (leading) mirror.style.lineHeight = String(leading)
  const px = (v: string): number => parseFloat(v) || 0
  const borders = px(cs.borderLeftWidth) + px(cs.borderRightWidth)
  // offsetWidth / clientWidth 都取整,发丝边框会让差值虚出 1px —— 那不是滚动条。
  const bar = ta.offsetWidth - ta.clientWidth - borders
  // 全局重置(styles.css `* { box-sizing: border-box }`)让真实 textarea 恒是 border-box。
  mirror.style.boxSizing = 'border-box'
  mirror.style.width = `${px(cs.width) - borders - (bar > 2 ? Math.round(bar) : 0) || ta.clientWidth}px`
}

/**
 * `ta` 里第 `pos` 个字符此刻的屏幕坐标(viewport 坐标,同 `getBoundingClientRect()` 那一套)。
 * 单行框只有 x 作数:它把字竖着居中,镜子不会。
 *
 * ⚠️ `+ borderTopWidth/borderLeftWidth` 那两句不是我瞎补的 —— `span.offsetTop/offsetLeft`
 *    量出来的是相对镜子 div **内边距边**的距离(它自己就是 offsetParent,因为给了
 *    `position:absolute`),要落回 viewport 还得再加这一层边框厚度。
 */
export function caretClientRect(ta: HTMLTextAreaElement | HTMLInputElement, pos: number): { x: number; y: number; lineHeight: number } {
  const cs = getComputedStyle(ta)
  const mirror = document.createElement('div')
  mirror.style.position = 'absolute'
  mirror.style.visibility = 'hidden'
  mirror.style.left = '-9999px'
  mirror.style.top = '0'
  dressMirror(mirror, ta)
  mirror.textContent = ta.value.slice(0, pos)
  const marker = document.createElement('span')
  // 空文本量不出位置(span 塌成零宽零高)——喂一个占位字符,反正只取它的左上角。
  marker.textContent = ta.value.slice(pos, pos + 1) || '.'
  mirror.appendChild(marker)
  document.body.appendChild(mirror)
  const borderTop = parseFloat(cs.borderTopWidth) || 0
  const borderLeft = parseFloat(cs.borderLeftWidth) || 0
  const lineHeight = parseFloat(cs.lineHeight) || marker.offsetHeight || 20
  const left = marker.offsetLeft + borderLeft
  const top = marker.offsetTop + borderTop
  document.body.removeChild(mirror)
  const taRect = ta.getBoundingClientRect()
  return {
    x: taRect.left + left - ta.scrollLeft,
    y: taRect.top + top - ta.scrollTop,
    lineHeight
  }
}
