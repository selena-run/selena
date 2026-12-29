import { defaultKeybindings, keySignature } from '@s/store'
export const kbRef = { current: defaultKeybindings('darwin') as any }
export function eventSignature(e: KeyboardEvent): string | null {
  const key = e.key.toLowerCase()
  if (key === 'meta' || key === 'control' || key === 'alt' || key === 'shift') return null
  return keySignature({ key: e.key, code: e.code, meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey })
}
/** 提示行上的键名 —— 对照只看正文和光标,画成什么样无所谓,签名原样还回去就够。 */
export const boundKeyLabel = (sig: string): string => sig || '未绑定'
/** 命中加粗同理:还原样的字。 */
export const markHits = (text: string): string => text
/** 跳转历史跳回去时用它送焦点;对照页只有一块正文,没处可送。 */
export const focusRegion = (): void => {}
/** 录键时把快捷键停掉的那个开关(⌃Q 等下一记键时也拨它);对照页没有别的快捷键可停。 */
export const shortcutCaptureRef = { current: false }
