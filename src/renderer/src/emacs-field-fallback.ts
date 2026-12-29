// 没有自己接 emacs 键的输入框,统一在这儿兜底。
//
// 自己接了键的只有几处:主输入框、秘书输入框、草稿纸、底栏、helm、magit。其余的(md 改块、
// 回复草稿、评论框、各种弹窗和设置页里的框)什么都不写,这一族照样能用;新加一个框也不用记得接线。
//
// ── 排在哪儿 ────────────────────────────────────────────────────────────────
// 冒泡走完、到 window 的最后一步:自己接了键的框和外面那块面板(列表选下一条的 ⌃N……)都先
// 表过态,谁接住了 `defaultPrevented` 就是真。挂捕获阶段的话这句话还没人说,键会被抢两遍。
// 自己接了但说「这一记不归我」的框会在这儿再被问一次 —— 执行器对同一记给同样的回答,问两次无害。
//
// 它必须在吞 ⌥ 字形那道关(alt-glyph-guard.ts)**之前**,否则 ⌥D ⌥⌫ 先被吞成空按。所以那道关
// 由这儿的 hook 一起挂,调用处不用管先后。
//
// ── 半路被拦下的 ────────────────────────────────────────────────────────────
// 有的框自己 stopPropagation(md 改块一律拦、运行菜单里改命令那一格也是),React 会把原生事件
// 停在它的根容器上,到不了 window。所以每来一记归这一族的键,就在它要经过的每一层末尾各挂一个
// 一次性的监听:哪一层把它停了,就在那一层收尾。挨个列「React 挂在哪几个容器上」不行 ——
// portal 的容器会随界面增减,漏一个就是一个按了没反应的框。
//
// ── 单行框里哪些不接 ────────────────────────────────────────────────────────
// 单行按 `minibuffer` 查、多行按 `scratch` 查,给不给由 layersOf 说了算,这儿不再列一份名单。
// 于是单行框里:
//   · ⌃N ⌃P ⌥{ ⌥} ⌥< ⌥> ⌃⎵ ⌃L ⌃U 不在单行那一档,放行给宿主 —— 很多单行框拿它们选候选;
//   · ⌃J 和 ⏎ 从来不是这一族的命令,宿主拿它们提交;
//   · ⌃V 归翻屏那条(emacs-scroll.ts,挂在 document 上,比这儿早),翻的是框背后那一屏;
//   · ⌃H 是帮助那组的前缀,主进程先拿走,到不了这儿;
//   · ⌃O 接,但单行里放不下第二行,只说一声;⌃Q 同理插不进换行;
//   · ⌃S ⌃R 只有多行框接(逐字找),一行里没有什么要找的;
//   · ⌃G 归取消链(cancel-stack.ts),它在捕获阶段就拿走了。

import { useEffect } from 'react'
import { parkedForDeadKey, shouldSwallowAltGlyph, useAltGlyphGuard } from './alt-glyph-guard'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { arrowCommand } from './editor/emacs-keys'
import { argKeyOf, consumeArgDigit, emacsCommandFor, isearchCommandFor, runEmacsInField } from './emacs-keys'
import { isearchBy, toggleWordSearch } from './isearch'
import { clearFocusedTextMark, hasTextMark } from './point'
import { argPending, usedArg } from './prefix-arg'
import { eventSignature, kbRef } from './ui-shared'
import { isTextField } from './undo-ring'
import { isEmacsEditAction, type IsearchAction } from '../../shared/store'

type Find = IsearchAction | 'isearch-toggle-word'

/** 多行框里找字的那几记(⌃S / ⌃R / ⌃⌥S / ⌃⌥R)。 */
function findFor(e: KeyboardEvent): Find | null {
  const word = kbRef.current['isearch-toggle-word']
  return word && !e.isComposing && eventSignature(e) === word ? 'isearch-toggle-word' : isearchCommandFor(e, 'scratch')
}

function find(cmd: Find, el: HTMLTextAreaElement): boolean {
  return cmd === 'isearch-toggle-word' ? toggleWordSearch({ kind: 'field', el }) : isearchBy(cmd, { kind: 'field', el })
}

/** 冒泡末端:没人接的这一记,焦点在普通输入框里就由这儿跑。 */
function onUnclaimed(e: KeyboardEvent): void {
  if (e.defaultPrevented) return
  const el = e.target
  // 焦点已经不在这个框里的不算:isearch 落定时会把焦点还回去,而事件还挂在它那个看不见的框上。
  if (!isTextField(el) || el !== document.activeElement) return
  if (el.disabled) return
  const layer = el instanceof HTMLTextAreaElement ? 'scratch' : 'minibuffer'
  if (el.readOnly && !parkedForDeadKey(el)) {
    // 只读的框:走动、复制归浏览器;改字的按了得说一声改不了。
    const cmd = emacsCommandFor(e, layer)
    if (cmd && isEmacsEditAction(cmd) && runEmacsInField(cmd, el)) e.preventDefault()
    return
  }
  if (consumeArgDigit(e)) {
    e.preventDefault() // `⌃U 5` 里那个 `5`,或者 `⌃5`
    return
  }
  if (el instanceof HTMLTextAreaElement) {
    const sought = findFor(e)
    if (sought) {
      if (find(sought, el)) e.preventDefault()
      return
    }
  }
  const cmd = emacsCommandFor(e, layer)
  if (cmd ? runEmacsInField(cmd, el) : runBrowserKey(e, el)) e.preventDefault()
}

/**
 * 方向键、⌫ ⌦ 平时归浏览器自己走。带了 ⌃U 参数、或者正选着(⌃⎵)的时候当成对应的命令来跑:
 * 浏览器不认得这两样,只会走一格、把选着的那段丢开。
 */
export function runBrowserKey(e: KeyboardEvent, el: HTMLTextAreaElement | HTMLInputElement): boolean {
  if (e.isComposing || e.keyCode === 229) return false // 组字中这几记归输入法
  const arg = usedArg()
  const plain = !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
  if (arg && plain && (e.key === 'Backspace' || e.key === 'Delete'))
    return runEmacsInField('delete-char', el, e.key === 'Delete' ? arg : { ...arg, n: -arg.n })
  const move = arg || hasTextMark(el) ? arrowCommand(e) : null
  return !!move && runEmacsInField(move, el, arg)
}

/**
 * 挂上兜底,连同吞 ⌥ 字形那道关和选中态的取消。每份文档(主窗口、秘书)各调用一次,不引起重渲染。
 */
export function useFieldFallback(): void {
  useEffect(() => {
    const off = new AbortController()
    let path = new AbortController()

    const onCapture = (e: KeyboardEvent): void => {
      path.abort()
      if (!isTextField(e.target)) return
      // 普通打字不值得给整条路径挂监听。
      const kb = kbRef.current
      const ours =
        argPending() || hasTextMark(e.target) || emacsCommandFor(e, 'scratch') || argKeyOf(e, 'scratch') !== null || findFor(e)
      if (!ours && !shouldSwallowAltGlyph(e, kb)) return
      path = new AbortController()
      const onStopped = (): void => {
        if (!e.cancelBubble) return
        onUnclaimed(e)
        if (shouldSwallowAltGlyph(e, kb)) e.preventDefault()
      }
      for (const node of e.composedPath())
        if (node !== window) node.addEventListener('keydown', onStopped, { signal: path.signal })
    }

    window.addEventListener('keydown', onCapture, { capture: true, signal: off.signal })
    window.addEventListener('keydown', onUnclaimed, { signal: off.signal })
    return () => {
      off.abort()
      path.abort()
    }
  }, [])
  // ⚠️ 必须在上面那个 effect 之后:两边都在 window 的冒泡阶段,先挂的先轮到。
  useAltGlyphGuard()
  // ⌃G / Esc 先撤掉手上这个框里的选中态(⌃⎵ 放过 mark),再轮到框所在的那层 —— 弹窗里的框要是
  // 反过来,一记 ⌃G 就把弹窗连同刚打的字一起收走了。登记一条就够:它问的是拿着焦点的那个框。
  // 比 INLINE 再内一格:评论框就在那一档、又挂得比这儿晚,同档会先轮到它,草稿就丢了。
  useCancelable(CANCEL_LEVEL.INLINE + 1, () => clearFocusedTextMark())
}
