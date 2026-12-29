// **就地执行的命令归谁** —— 登记处。
//
// 前缀键、M-x、宏重放发出来的命令没有「按键落在哪儿」这回事,只能问焦点。大多数地方问得出来
// (输入框、对话记录),代码编辑器不行:它的焦点停在 Monaco 自己那个隐藏的 textarea 上,而能
// 干活的是那个编辑器实例。所以反过来 —— **谁认领某块 DOM,落在那块里的命令就由谁执行**。
//
// 查的次序(emacs-keys.ts 的 runLocalCommandAtFocus):焦点最近的登记者 → 输入框 / 对话记录
// 那条老路 → 都不接的话由 context-commands.ts 把话说出来。
//
// ⚠️ 这个文件不许静态 import editor/ 下的任何东西:主包离不开它,而那棵树是 lazy chunk。

import type { Given } from './emacs/prefix-arg'

/** `done` 做了(到头了、自己说过话了也算);`nothing` 认识,此刻没得做;`unknown` 不认识。 */
export type LocalResult = 'done' | 'nothing' | 'unknown'

/** 光标此刻在哪份文件的哪儿 —— 给「复制路径:行号」「把选中的加进上下文」用。行列都从 1 数起。 */
export interface LocalPlace {
  /** 打开它的那一处给的路径(项目里的文件是相对路径);没有文件的(工具详情那种一段文本)给 null。 */
  path: string | null
  line: number
  column: number
  /** 选中那段的起止行,含两头。没选中是 null;停在下一行行首的不把那一行算进来。 */
  selection: { from: number; to: number } | null
  /** 选中的字;没选中就是光标处那个词,光标不挨着词是空串。 */
  text: string
}

/**
 * 光标所在的那份正文。放宏(macro-play.ts)用它打字、搜索、看一步到底动没动、逐行摆光标;单独改一个
 * 字符串(string-edit.tsx)用它取出来、放回去。
 * 位置都是「第几个字」。
 */
export interface TextHandle {
  /** 只读,字改不了。 */
  locked: boolean
  text: () => string
  /** 光标;选中着一段时是会动的那一头。 */
  at: () => number
  /** 选中的那段,没选中就两头相等。 */
  region: () => readonly [from: number, to: number]
  /** 这儿设过标记没有(收起了的也算)。 */
  marked: () => boolean
  /** 光标放到那儿,选中的收起来。 */
  go: (at: number) => void
  /** 搜到了那儿。`selecting` = 当时正选着,选区跟过去;不然出发的地方进 mark 的历史。 */
  land: (at: number, selecting: boolean) => void
  /** 照样打一遍(`\b` 退格,`\x7f` 往后删)。打成了返回 null,没打成返回为什么。 */
  type: (text: string) => string | null
  /**
   * 从 `from` 起的那段 `was` 换成 `text`,光标停在 `at`,一次一步撤销。那儿已经不是这段字了
   * (别处改过、框里换了文件)就不动,返回 false。
   */
  replace: (from: number, was: string, text: string, at: number) => boolean
}

/**
 * 屏幕上看得见的一段正文 —— ⌘J 按字跳用(avy-jump.tsx)。`i` 都是 `text` 里的第几个字(UTF-16)。
 */
export interface ScreenText {
  text: string
  /** 这个字此刻画在哪儿。没画出来给 null。界面会滚、会缩放,每次都现量。 */
  rect: (i: number) => DOMRect | null
  /** 这个字没被盖住的话,屏幕上那一点最上面的元素在它里头。 */
  owner: (i: number) => Element
  /** 把光标放到这个字前面。放着 mark 的话选区跟过去。 */
  go: (i: number) => void
}

export interface LocalRunner {
  /** `given` 是 ⌃U 的那一份,没给就是 null。 */
  run: (id: string, given: Given) => LocalResult
  /** `inView` = 光标滚出屏幕了就按眼前这一屏里离它最近的那一行算(跳转环问的是「在看哪儿」)。 */
  where?: (inView?: boolean) => LocalPlace | null
  text?: () => TextHandle | null
  /** 眼前这一屏的字。藏着的(别的标签)给空数组。 */
  screen?: () => ScreenText[]
}

const runners = new Map<Element, LocalRunner>()

/** 认领 `root` 这块 DOM。返回注销。 */
export function registerLocalRunner(root: Element, runner: LocalRunner): () => void {
  runners.set(root, runner)
  return () => {
    // 同一块 DOM 换了人(React 重挂载时先登新的再拆旧的),旧的那句注销不能把新的带走。
    if (runners.get(root) === runner) runners.delete(root)
  }
}

/** 管着 `el` 的登记者,一路往上找最近的。 */
export function localRunnerAt(el: Element | null): LocalRunner | null {
  for (let at = el; at; at = at.parentElement) {
    const r = runners.get(at)
    if (r) return r
  }
  return null
}

/** 登记过的每一块,连同它那块 DOM。 */
export const localRunners = (): IterableIterator<[Element, LocalRunner]> => runners.entries()

// ── 命令该落在哪儿 ──────────────────────────────────────────────────────────
//
// 多数时候就是焦点。例外是 M-x / 底栏那些**叠上来**的(data-layer-transparent,含义见
// layer-report.ts):它们收起之后焦点由各自的退场动作还回去,而命令可能先到一步,或者还没还成
// 就掉在了空白处。这时按「叠上来之前待着的地方」算。

const overlaid = (el: EventTarget | null): boolean => el instanceof Element && !!el.closest('[data-layer-transparent]')
const nowhere = (el: Element | null): boolean => !el || el === document.body || el === document.documentElement

/** 最近一个不在叠加层里的焦点。 */
let last: Element | null = null

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (e) => {
    if (e.target instanceof Element && !overlaid(e.target)) last = e.target
  })
  document.addEventListener('focusout', (e) => {
    // 从叠加层里掉到空白处的,记着的那个不能丢 —— 它正是要还回去的地方。
    if (e.relatedTarget !== null || overlaid(e.target)) return
    // 自己走掉的(面板关了、点了空白处)就忘掉:命令不该落到一个已经离开的地方。
    queueMicrotask(() => {
      if (nowhere(document.activeElement)) last = null
    })
  })
}

/** 叠上来的那些的底下:你来的那个地方。 */
const beneath = (): Element | null => (last?.isConnected ? last : null)

/**
 * 命令该落在哪个元素上。哪儿都不在给 null。
 *
 * ⚠️ 叠上来的那块**还开着、光标还在它的输入框里**时就是那个输入框:前缀键不看层,底栏问着话时
 *    照样按得出 ⌃X ⌃X。落到背后去的话,人盯着底栏,改的却是看不见的那份文件。
 */
export function commandFocus(): Element | null {
  const el = document.activeElement
  if (nowhere(el)) return beneath()
  return !overlaid(el) || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : beneath()
}

/** 光标此刻在哪份文件的哪儿。焦点不在代码编辑器里给 null;M-x、底栏开着时问的是它背后的。 */
export function currentPlace(): LocalPlace | null {
  const el = document.activeElement
  return localRunnerAt(nowhere(el) || overlaid(el) ? beneath() : el)?.where?.() ?? null
}
