// **在系统词典里查一个词**(⌥M x w d)。MAIN PROCESS ONLY.
//
// 渲染层只递一个词过来,`dict://` 在这儿拼:open-with.ts 那张白名单不为它开口子。词典是 mac 自带的
// 那个,不联网。

import { shell } from 'electron'
import type { LookUpResult } from '../shared/api/system'

/** 一个词:字母(哪国的都行)、数字,夹着撇号、连字符、点。至少有一个字母。 */
const WORD = /^(?=.*\p{L})[\p{L}\p{M}\p{N}'’.-]{1,64}$/u

/** 查这个词的地址;不是一个词给 null。 */
export function dictUrl(raw: unknown): string | null {
  const word = typeof raw === 'string' ? raw.trim() : ''
  return WORD.test(word) ? `dict://${encodeURIComponent(word)}` : null
}

export async function lookUpWord(raw: unknown): Promise<LookUpResult> {
  if (process.platform !== 'darwin') return 'unsupported'
  const url = dictUrl(raw)
  if (!url) return 'not-a-word'
  return shell.openExternal(url).then(
    () => 'ok' as const,
    () => 'failed' as const
  )
}
