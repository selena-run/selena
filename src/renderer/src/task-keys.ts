// 待办的键此刻做不了时说的那一句,和「这一记本来就归别人」的判断。
//
// 说归说,这一记**照样放行**(`pass` 恒给 false,分发器见到 false 就不拦):焦点停在按钮上的空格、
// 清单空着时的滚屏,都是浏览器自己的事,说一句话不该顺手把它们吞掉。
import { message } from './echo'
import { BARE_KEYMAPS } from './emacs/bare-keys'

export const NO_ROW = '先把光标停到一条待办上(预告的那几行不算)'
export const NOT_ON_BOARD = '看板上没有这个,按 V 切到清单'
/** 接在名字后面。日期归日历 / 项目管理那边的待办,⇧← ⇧→、`s`、⌃C ⌃D 说同一句。 */
export const DATE_ELSEWHERE = '是同步来的,日期归它的源头管'
export const NO_CLOCK = '现在没有在计时'
export const AT_EDGE = '到头了'

/** 看板上挪卡、换列的那几个动作。 */
export const CARD_ACTIONS: readonly string[] = (BARE_KEYMAPS.tasks ?? []).filter((k) => k.on === 'board').map((k) => k.action)

/** 按下去归它自己的那些东西:空格、⏎ 是「按这颗按钮」。 */
const PRESSABLE =
  'button, a[href], summary, [role="button"], [role="tab"], [role="radio"], [role="checkbox"], [role="switch"], [role="option"], [role="menuitem"]'

/** 这一记归焦点上那个东西自己:按钮的空格和 ⏎、下拉框里挑一项的随便哪个键、⇥ 走到下一站。 */
export function ownsKey(el: Element | null, key: string): boolean {
  if (key === 'Tab') return true
  if (!el) return false
  if (el.matches('select')) return true
  return (key === ' ' || key === 'Enter') && el.matches(PRESSABLE)
}

/** 说一句为什么没做,然后放行。`key` 归焦点上那个东西自己时不说 —— 它有反应,再说一句「没做」就是假话。 */
export function pass(text: string, key = ''): false {
  if (!ownsKey(document.activeElement, key)) message(text)
  return false
}
