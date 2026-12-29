// helm 面板**自己写死**的那些组合键 —— 主进程路由时要放行的那一份。
//
// 面板的键在 renderer/helm.tsx 的 onKey 里处理,而主进程先看到每一记按键:面板开着时层栈是
// `[global, 你来的那层, helm]`,同一个签名在外面两层上绑着命令的话(⌥⇧R 是「改符号名」),
// 主进程会先把它截走,面板一个字都收不到。这份表就是「这几记归面板」。

import type { ConcreteLayerId } from './layers'

/** 文件候选的四条动作自带的组合键(helm 的 `M-D` / `M-R` / `M-C` / `C-s`)。 */
export const HELM_FILE_CHORDS = {
  trash: 'alt+shift+d',
  rename: 'alt+shift+r',
  copy: 'alt+shift+c',
  ag: 'ctrl+s'
} as const

/** 面板自己的键(签名写法同 keySignature)。上面那四条也在里面。 */
export const HELM_PANEL_KEYS: ReadonlySet<string> = new Set([
  ...Object.values(HELM_FILE_CHORDS),
  'ctrl+o', 'alt+o', 'ctrl+shift+o',
  'ctrl+l',
  'ctrl+alt+e',
  'alt+shift+,', 'alt+shift+.',
  'ctrl+space', 'ctrl+@',
  'alt+shift+9', 'alt+shift+0',
  'alt+a', 'alt+u', 'alt+shift+u',
  'alt+p', 'alt+n',
  'ctrl+c', 'ctrl+f', 'ctrl+y', 'ctrl+k',
  'ctrl+j', 'ctrl+z',
  'ctrl+v', 'alt+v', 'ctrl+n', 'ctrl+p',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12'
])

/** 这一记归 helm 面板吗(⇒ 主进程放行,别去查外面那几层)。 */
export function helmOwnsKey(sig: string, layers: readonly ConcreteLayerId[]): boolean {
  return layers.includes('helm') && HELM_PANEL_KEYS.has(sig)
}
