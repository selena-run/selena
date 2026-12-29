// ⌘⇧T(以及 helm-mini「最近关掉的」)把一条关掉的对话还原回来时,**顶不顶掉那个空标签**。
//
// 关掉项目里最后一条时,closeTab 会自动补一个空标签(App.tsx 的「Keep at least one tab」)。
// 不顶掉它的话,⌘W 再 ⌘⇧T 一来一回,屏幕上多出一条没人要的空对话 —— 所以还原时要找它、
// 原地换掉。判据从 App.tsx 的 restoreClosedAt 里抽出来放在这儿,是为了**单测得到**:
// restoreClosedAt 本体留在 App.tsx(它要动 draftsRef/scrollMemoRef,见 useTabs.ts 头注)。

import type { ComposerDraft, Tab } from './chat-types'

/**
 * 草稿的每一样「空着是什么样」。
 *
 * ⚠️ 写成 `ComposerDraft` 键的穷尽表,不是 `input || images.length || atts.length` 一行:
 *    旧判据就是一行 `?.input`,于是「只贴了图 / 只上传了附件 / 只 @ 了一个文件(@token 选中后
 *    会从正文切掉,只剩 chip)」的空标签被当成空的顶掉,东西随输入区一起卸载、找不回来
 *    (2026-11-06 复盘 B13,真 Electron 复现过)。草稿往后再多一样东西,这张表不补 tsc 就报
 *    "Property 'xxx' is missing" —— 同 shared/agent-events.ts 那张 kind 表的做法。
 */
type DraftEmptyTable = { [K in keyof ComposerDraft]-?: (v: ComposerDraft[K]) => boolean }
const DRAFT_EMPTY: DraftEmptyTable = {
  input: (v) => v === '',
  images: (v) => v.length === 0,
  atts: (v) => v.length === 0
}
const DRAFT_KEYS = Object.keys(DRAFT_EMPTY) as (keyof ComposerDraft)[]
function fieldEmpty(d: ComposerDraft, k: keyof ComposerDraft): boolean {
  // 这一下 as 是安全的:`d[k]` 和 `DRAFT_EMPTY[k]` 是同一个 k 取出来的,类型在表的定义处已经
  // 逐格对过。不 as 的话 tsc 把三个函数摊成并集、参数变成交集,一个都调不了(correlated union)。
  return (DRAFT_EMPTY[k] as (v: ComposerDraft[keyof ComposerDraft]) => boolean)(d[k])
}

/**
 * 这份草稿里有没有人留下的东西 —— 任何一样不空都算。
 *
 * 输入区(chat-views 的 Composer)写回 draftsRef 时也走这一句:表里有这条 ⇔ 它有内容,
 * 两头不会各判各的。
 */
export function draftHasContent(d: ComposerDraft | undefined): boolean {
  return !!d && DRAFT_KEYS.some((k) => !fieldEmpty(d, k))
}

/**
 * 当前项目里那个可以被还原的对话顶掉的空标签;没有就 undefined(那就追加在旁边)。
 *
 * `drafts` 是 App 的 draftsRef —— 输入区每次渲染把自己没发出去的东西写回那张表。
 */
export function replaceableBlank(
  tabs: readonly Tab[],
  pid: string,
  drafts: ReadonlyMap<string, ComposerDraft>
): Tab | undefined {
  return tabs.find(
    (t) =>
      t.projectId === pid &&
      !t.sessionId &&
      !t.title &&
      !t.running &&
      t.items.length === 0 &&
      !draftHasContent(drafts.get(t.id))
  )
}
