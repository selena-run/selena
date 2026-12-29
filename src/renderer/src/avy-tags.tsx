// **贴标签挑一处** —— ⌘J(avy-jump.tsx)和给链接贴标签(link-hints.tsx)共用的那一层:标签怎么编、
// 画在哪儿、怎么跟着界面走、按键怎么收。挑中之后干什么、提示栏里写什么,各自决定。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { AVY_MAX_HITS, assignAvyLabels } from './emacs/avy'
import { composingKey, keepParked, parkTextInput } from './leader-ime'
import { pressingForCommand } from './prefix-arg'

/** 屏幕上的一处。 */
export interface TagSpot {
  /** 它此刻在哪儿,界面会滚会缩放,每次现量。没画出来给 null。 */
  rect: () => DOMRect | null
  /** 没被盖住的话,那一点最上面的元素在它里头。 */
  owner: () => Element
}

/**
 * 这一处此刻画在哪儿。滚出了它的框、被弹窗、菜单或铺满的草稿纸盖住的都算没画出来。
 *
 * 横着看左、中、右,竖着看上、中、下,露出一处就算:按钮和列表行角上常压着个徽标或者小按钮,待办
 * 时间栏里的高块常有大半截滚在外头。上下两处各往里让半行 —— 一行高的字三处是同一条线,露出不到
 * 一半的看不清,不算。
 */
export function drawn(spot: TagSpot): DOMRect | null {
  const r = spot.rect()
  if (!r || r.height <= 0) return null
  const [left, right] = [Math.max(r.left, 0), Math.min(r.right, window.innerWidth)]
  const [top, bottom] = [Math.max(r.top, 0), Math.min(r.bottom, window.innerHeight)]
  if (left > right || top > bottom) return null
  // jsdom 没有 elementFromPoint —— 当没被盖住。
  if (!document.elementFromPoint) return r
  const own = spot.owner()
  const edge = Math.min(4, (right - left) / 2)
  const lip = Math.min(10, (bottom - top) / 2)
  const xs = [(left + right) / 2, left + edge, right - edge]
  const seen = [(top + bottom) / 2, top + lip, bottom - lip].some((y) => xs.some((x) => own.contains(document.elementFromPoint(x, y))))
  return seen ? r : null
}

export interface Tags {
  /** 每一处的标签,下标同 `spots`。 */
  labels: string[]
  /** 编不下号的还有几处。 */
  hidden: number
  /** 每个标签此刻画在哪儿;滚出去了、被盖住了是 null。 */
  boxes: readonly (DOMRect | null)[]
  /**
   * 在打了 `picked` 之后又按了 `ch`:`at` = 完整命中了第几处;`picked` = 还差几位;null = 没有这个标签。
   * 没有一个标签是别人的前缀,所以完整命中不必等下一记。
   */
  narrow: (picked: string, ch: string) => { at: number } | { picked: string } | null
}

export function useTags(spots: readonly TagSpot[]): Tags {
  const { labels, hidden } = useMemo(() => assignAvyLabels(spots.length), [spots.length])
  const first = useMemo(() => spots.slice(0, AVY_MAX_HITS).map(drawn), [spots])
  const [moved, setMoved] = useState<{ spots: readonly TagSpot[]; boxes: (DOMRect | null)[] } | null>(null)

  // 标签跟着它的字走:滚轮、缩放、她还在往下说。一帧量一次,动了才重画(同 point-caret.tsx,
  // 「排版变了」没有事件可听)。
  useEffect(() => {
    if (!spots.length) return
    const mine = spots.slice(0, AVY_MAX_HITS)
    let raf = 0
    let last = ''
    const tick = (): void => {
      const key = mine
        .map((h) => {
          const r = h.rect()
          return r ? `${Math.round(r.left)},${Math.round(r.top)}` : ''
        })
        .join(' ')
      if (last && key !== last) setMoved({ spots, boxes: mine.map(drawn) })
      last = key
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [spots])

  const narrow = useCallback<Tags['narrow']>(
    (picked, ch) => {
      const next = picked + ch
      const at = labels.indexOf(next)
      // 那一处已经不在了的,标签也收掉了,当没有这个标签。
      if (at >= 0 && spots[at].rect()) return { at }
      return at < 0 && labels.some((label) => label.startsWith(next)) ? { picked: next } : null
    },
    [labels, spots]
  )
  return { labels, hidden, boxes: moved?.spots === spots ? moved.boxes : first, narrow }
}

/**
 * 标签层开着的这段时间,不带修饰键的单个字符都归它(小写之后递过来),外加 `also` 里点名的那几个键。
 * Esc / ⌃G 走统一的取消链,调 `onClose`。
 */
export function useTagKeys(onKey: (key: string) => void, onClose: () => void, also: readonly string[] = []): void {
  const now = useRef({ onKey, onClose, also })
  now.current = { onKey, onClose, also }

  // 进取消链。挂载 = 开着,所以恒返回 true。
  // **自己登记而不是让 App 代劳**:App 那边要读「开着没有」的状态,而这个浮层会吞掉所有
  // 单字符键 —— 一旦两边的状态有一帧不同步,Esc 既撤不掉它、别的键又被它吃着,人就卡住了。
  // 自己登记就没有那个竞态:挂载与登记是同一件事。
  // 最内一档:它不拿焦点,要抢在底下那个框的选中态前面 —— 那一条先撤的话,这块还开着接着吃字。
  useCancelable(CANCEL_LEVEL.MINIBUFFER, () => {
    now.current.onClose()
    return true
  })

  // 中文输入法开着、光标在输入框里时,打的字母会先进输入法 —— 开着的这段时间把它摘掉
  // (同前缀键,leader-ime.ts)。拼音打到一半按下的,等那段拼音了结了再摘。
  useEffect(() => keepParked(), [])

  // 键一来就按最新那份状态算:两记键之间可能还没轮到 effect 重挂监听。
  useEffect(() => {
    const down = (e: KeyboardEvent): void => {
      // 组字中的键归输入法;命令替人按的那一记不是在选。
      if (composingKey(e) || e.keyCode === 229 || pressingForCommand()) return
      // 修饰键组合一律放行(⌘W 关标签这类在这儿也该照常好使)。Escape 长度大于 1,也从下面放掉,归取消链。
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key.length !== 1 && !now.current.also.includes(e.key)) return
      // ⚠️ capture + preventDefault 是这块的命根子:触发时焦点很可能正在输入框里,
      // 不拦下来这几个字符会直接打进用户正在写的那句话。
      e.preventDefault()
      e.stopPropagation()
      parkTextInput({ composing: false }) // 前缀键那边的监听见了键就把输入法还回去,再摘一次
      now.current.onKey(e.key.length === 1 ? e.key.toLowerCase() : e.key)
    }
    // capture 阶段挂在 window 上:焦点在哪儿都收得到,而且抢在输入框之前。
    window.addEventListener('keydown', down, true)
    return () => window.removeEventListener('keydown', down, true)
  }, [])
}

/**
 * 画标签。只画还对得上 `picked` 的 —— 打完一位,屏幕上**只剩下**那一段的候选,这本身就是最快的反馈。
 * `on` = 已经挑上的那几处(一次挑好几个时)。
 */
export function TagLayer({ tags, picked, on }: { tags: Tags; picked: string; on?: ReadonlySet<number> }): React.ReactElement {
  return (
    <>
      {tags.labels.map((label, i) => {
        const r = tags.boxes[i]
        // 没有盒子 = 滚出去了 / 被盖住了
        if (!r || !label.startsWith(picked)) return null
        return (
          <span
            key={label}
            className={`avy__tag${on?.has(i) ? ' avy__tag--on' : ''}`}
            style={{ left: `${Math.max(0, r.left)}px`, top: `${Math.max(0, r.top)}px` }}
          >
            {/* 已经打掉的那几位暗一格 —— 眼睛只需要找"还差哪几记"。 */}
            {picked && <i className="avy__tag-done">{picked}</i>}
            {label.slice(picked.length)}
          </span>
        )
      })}
    </>
  )
}
