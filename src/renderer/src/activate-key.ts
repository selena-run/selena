import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/**
 * `role="button"` 的非 `<button>` 元素自己补的那半边:⏎ / 空格 = 点一下(原生按钮白送,
 * div 不送)。
 *
 * 只认**落在这个元素自己身上**的那一记:行里嵌着的真按钮(×、「详情」)拿着焦点时按 ⏎,
 * 事件会冒到行上 —— 不拦就是"按了 × 又顺手把这一行打开了"。
 * 带修饰键的放行:⌘⏎ / ⌃⎵ 这类在本仓都另有主人(提交、set-mark…)。
 */
export function isActivateKey(e: ReactKeyboardEvent<HTMLElement>): boolean {
  if (e.target !== e.currentTarget) return false
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false
  return e.key === 'Enter' || e.key === ' '
}
