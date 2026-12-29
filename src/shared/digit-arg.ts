// **带修饰键的一记数字是不是数字参数**(emacs 的 `digit-argument`:`C-5`)。
//
// 判断只在这一处,两个进程都问它:主进程要知道这一记不是「在打字」(⌃X z、⌃H l、⌃H k 都靠它),
// 渲染层要拿那个数去攒参数。绑的是「修饰键 + num」这种族签名,所以走不了 resolveKey。

import { KEYBIND_ACTIONS, type KeybindAction } from './store'

/**
 * 这一记是参数里的几?不是给 null。
 *
 * - 认 **0–9**(`C-1 C-0` 是 10)。标签那几族没有第 0 个,所以那边的正则是 1–9,别合成一个。
 * - 数字看 `code`:小键盘的 5 签名也是 `ctrl+5`,而 emacs 里 `C-<kp-5>` 没有绑定。
 * - 别的命令占着同一记就让:整族(`ctrl+num` 改绑给了标签)让一整族,单独一个(`ctrl+3`)让那一个。
 *   设置里自己绑的那条恒是更具体的意思。
 *
 * 只答「是哪个数」,不管此刻在哪一层:那是调用方拿 `layersOf('digit-argument')` 去问的。
 */
export function digitArgOf(sig: string, code: string, bindings: Readonly<Record<KeybindAction, string>>): number | null {
  const m = /^Digit(\d)$/.exec(code)
  if (!m) return null
  const mods = sig.slice(0, sig.lastIndexOf('+') + 1)
  const family = `${mods}num`, single = mods + m[1]
  if (!mods || bindings['digit-argument'] !== family) return null
  const taken = KEYBIND_ACTIONS.some((a) => a !== 'digit-argument' && (bindings[a] === family || bindings[a] === single))
  return taken ? null : Number(m[1])
}
