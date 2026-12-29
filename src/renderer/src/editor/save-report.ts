// 保存命令(⌘S / ⌥M F S / ⌃X ⌃S)按下去之后底栏说哪一句。
//
// 能存的地方不止一处:右侧单独打开的文件标签,和「代码」那一档的编辑器。人可能站在两处之外
// (输入框、对话流)按下来,所以按顺序问:第一处真有东西要存的就是它。

import type { OpenDoc } from '../write-file'

export interface SaveReport {
  path: string
  /** `clean` = 没有没存的改动。 */
  result: 'saved' | 'clean' | 'failed'
}
/** 存这一处开着的文件;没开着文件给 null。 */
export type SaveTarget = () => Promise<SaveReport | null>

/** 右侧单独打开的那个文件标签交给 App 的把手(FilePreviewPane 的 guardRef)。 */
export interface FilePreviewGuard {
  trySwitchAway: () => Promise<boolean>
  save: SaveTarget
  doc: () => OpenDoc
}

/** 这几处的编辑器马上要被卸掉:挨个都存。有存不上的回它的路径,都妥了回 null。 */
export async function saveAll(targets: readonly (SaveTarget | undefined)[]): Promise<string | null> {
  let stuck: string | null = null
  for (const save of targets) {
    const r = await save?.()
    if (r?.result === 'failed') stuck ??= r.path
  }
  return stuck
}

export async function saveCurrent(targets: readonly (SaveTarget | undefined)[]): Promise<string> {
  let open = false
  for (const save of targets) {
    const r = await save?.()
    if (!r) continue
    if (r.result === 'saved') return `已保存 ${r.path}`
    // 多半是磁盘上那份也被改过:冲突横幅在编辑器里,而人可能根本没看着它。
    if (r.result === 'failed') return `没存上 ${r.path},打开它看一下`
    open = true
  }
  return open ? '没有改动' : '没有要保存的文件'
}
