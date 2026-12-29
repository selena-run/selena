// **文档预览里的单键** —— md 预览、方案、记忆共用的一份(键位在 emacs/bare-keys.ts 的 `doc` 表)。
//
// 照 view-mode:只读的正文里空格往下翻、⇧空格 / 退格往上翻、`<` `>` 到两头、`/` 找、`q` 离开。
// 三处各写一份必然漂开,所以动作和让路都收在这儿,面板只管把 onKeyDown 挂到带
// `data-focus-region="doc"` 的那层上。⌃S 不是单键,但接在同一处(doc-swoop.ts)。

import { toggleDocFullscreenByKey } from './editor/doc-fullscreen'
import { openDocSwoop } from './doc-swoop'
import { message } from './echo'
import { isearchCommandFor } from './emacs-keys'
import { docScroller, pageBy } from './emacs-scroll'
import { leavePanel } from './focus-return'
import { useKeymap } from './use-keymap'

const docHere = (): HTMLElement | null =>
  document.activeElement?.closest<HTMLElement>('[data-focus-region="doc"]') ?? null

/** 自己认空格 / 回车 / 字母的东西:焦点在它们身上时单键归它们。链接不在内 —— 它是正文。 */
const OWN_KEYS =
  'button, input, select, textarea, summary, video, audio, iframe, [role="button"], [role="checkbox"], [contenteditable]:not([contenteditable="false"])'

/** 能打字的地方:⌃S 归框自己(输入框里找)。勾选框不算 —— 点过它的人还是在看正文。 */
const TYPING = 'textarea, input:not([type="checkbox"]), [contenteditable]:not([contenteditable="false"])'

/** 这一记该留给别人吗:焦点在控件上,或者正选着这份文档里的一段字(选着字 = 要复制、要评论)。 */
function taken(e: React.KeyboardEvent): boolean {
  if (!(e.target instanceof Element) || e.target.closest(OWN_KEYS)) return true
  // 从正文里开出去的大图 / 图表浮层挂在 body 上,React 却照样把它们的按键冒到这儿来。
  if (!e.currentTarget.contains(e.target)) return true
  const sel = window.getSelection()
  return !!sel && !sel.isCollapsed && e.currentTarget.contains(sel.anchorNode)
}

/** 往 `dir` 滚:翻一屏(⌃U N 是滚 N 行,同 ⌃V),或者直接到那一头。已经在那一头了也说一声 —— 不然像键坏了。 */
function scroll(dir: 1 | -1, whole: boolean, lines: number | null = null): void {
  const doc = docHere()
  const box = doc && docScroller(doc)
  // html 预览是另一个框,这边够不着;焦点进了那个框,翻屏就归浏览器自己。
  if (!box) return message('这份预览在自己的框里滚,先点进去再翻')
  const end = Math.max(0, box.scrollHeight - box.clientHeight)
  if (dir < 0 ? box.scrollTop <= 0 : box.scrollTop >= end - 1) return message(dir < 0 ? '已经在开头了' : '已经到底了')
  if (whole) box.scrollTop = dir < 0 ? 0 : end
  else pageBy(box, dir, lines)
}

/**
 * @param enabled 屏幕上此刻真有这份文档吗。常驻的面板(「代码」标签)在源码视图、切到后台时要传
 *   false,理由同 useKeymap 的 `enabled`。
 * @returns 挂到那层容器上的 `onKeyDown`。
 */
export function useDocKeys(enabled: boolean): (e: React.KeyboardEvent) => void {
  const { onKeyDown } = useKeymap(
    'doc',
    {
      'screen-down': (_, lines) => scroll(1, false, lines),
      'screen-up': (_, lines) => scroll(-1, false, lines),
      'first-row': () => scroll(-1, true),
      'last-row': () => scroll(1, true),
      'find-in-panel': () => window.api.shortcuts.runCommand('find-in-page'),
      'quit-panel': () => {
        // 铺满整个窗口时,来处被它盖着 —— 先收回来再走。
        if (docHere()?.closest('.is-docfull')) toggleDocFullscreenByKey()
        leavePanel()
      }
    },
    enabled
  )
  return (e) => {
    // 选着字也接:选中的那段就是要找的。⌃R 也开同一张单子,同对话记录 —— 单子没有往上往下。
    if (enabled && isearchCommandFor(e.nativeEvent, 'doc')) {
      const t = e.target
      if (!(t instanceof Element) || t.closest(TYPING) || !e.currentTarget.contains(t)) return
      e.preventDefault()
      openDocSwoop(e.currentTarget as HTMLElement)
      return
    }
    // ⌥< / ⌥> 不让:它们打不出字,也没有控件认。
    if (!e.altKey && taken(e)) return
    onKeyDown(e)
  }
}
