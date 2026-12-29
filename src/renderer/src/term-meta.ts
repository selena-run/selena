// **终端里的 ⌥ 当 Meta 用** —— 两处终端(editor/terminal.tsx、pty-pane.tsx)共用的那一格设置。
//
// 不开的话 mac 上 ⌥B / ⌥F / ⌥D 会把 ∫ ƒ ∂ 打进命令行,而 shell 等的是 ESC b / f / d
// (跳词、删词)。代价是终端里打不出 ⌥ 组合的特殊符号(£ ≥ é),所以留了开关、默认开。
//
// 主进程不读它,所以存 localStorage(同 which-key.tsx 的停顿时长那几项),不进 selena-state.json。
// 刻意不 import xterm:设置页也要引这个文件,别把 xterm 拖进主 bundle。
import { useSyncExternalStore } from 'react'

const KEY = 'selena.terminalOptionIsMeta'

function load(): boolean {
  try {
    return localStorage.getItem(KEY) !== '0'
  } catch {
    return true
  }
}

let on = load()
const subs = new Set<() => void>()
const subscribe = (cb: () => void): (() => void) => {
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}

export function setOptionIsMeta(next: boolean): void {
  on = next
  try {
    localStorage.setItem(KEY, next ? '1' : '0')
  } catch {
    /* 存不下就只管这一会话 */
  }
  for (const cb of subs) cb()
}

export const optionIsMeta = (): boolean => on

export const useOptionIsMeta = (): boolean => useSyncExternalStore(subscribe, () => on)

/** 让这个终端跟着设置走:当场设上,之后改了也跟。返回退订。 */
export function followOptionIsMeta(term: { options: { macOptionIsMeta?: boolean } }): () => void {
  const apply = (): void => {
    term.options.macOptionIsMeta = on
  }
  apply()
  return subscribe(apply)
}
