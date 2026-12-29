// ⌘⇧T 顶不顶掉空标签的判据(blank-tab.ts)。
//
// 缺的那一格(设计文档 B13 / §2.4):旧判据只看草稿的
// **文字**,于是「只贴了图、没打字」的空标签被当成空的原地换掉 —— 输入区随标签卸载,图没了,
// 而被换掉的那条不进关闭栈,⌘⇧T 也找不回来。真 Electron 复现见
// .selena-out/opt1106/bugs/verify-bug-renderer-core/bg3-probe.mjs(thumbsInDom=0)。
//
// 每条「不许顶掉」的用例都让标签本身的条件**全部成立**(同项目、没会话、没标题、没在跑、
// 没条目),只差草稿里那一样 —— 否则它绿在别的条件上,修复删了也照样绿。

import { describe, expect, it } from 'vitest'
import { emptyTab } from './chat-log'
import type { ComposerDraft, Tab } from './chat-types'
import { draftHasContent, replaceableBlank } from './blank-tab'

const PID = 'pA'
/** 当前项目里一条有内容的对话 + 一个 closeTab 自动补出来的空标签。 */
const tabs = (): Tab[] => [
  { ...emptyTab('tab-1', PID), sessionId: 's1', title: '早先那条', items: [{ id: 1, kind: 'user', text: 'hi' }] },
  emptyTab('tab-2', PID)
]
const draft = (d: Partial<ComposerDraft>): ComposerDraft => ({ input: '', images: [], atts: [], ...d })
const blankWith = (d: ComposerDraft | undefined): Tab | undefined =>
  replaceableBlank(tabs(), PID, new Map(d ? [['tab-2', d]] : []))

const PNG = { mediaType: 'image/png', dataBase64: 'iVBORw0KGgo=' }

describe('replaceableBlank —— 只有真的什么都没留下的空标签才被顶掉', () => {
  it('纯空(草稿表里没有它)⇒ 顶掉它', () => {
    expect(blankWith(undefined)?.id).toBe('tab-2')
  })

  it('草稿表里有一条但三样全空 ⇒ 仍算空', () => {
    expect(blankWith(draft({}))?.id).toBe('tab-2')
  })

  it('只打了字 ⇒ 不顶掉(这一格旧判据就防住了)', () => {
    expect(blankWith(draft({ input: '我在空标签里打的字' }))).toBeUndefined()
  })

  it('★ 只贴了图、没打字 ⇒ 不顶掉', () => {
    expect(blankWith(draft({ images: [PNG] }))).toBeUndefined()
  })

  it('★ 只有「+」上传的附件 ⇒ 不顶掉', () => {
    expect(blankWith(draft({ atts: [{ kind: 'upload-text', name: 'notes.txt', content: 'x', truncated: false }] }))).toBeUndefined()
  })

  it('★ 只有 @ 引用(选中文件后 @token 已从正文切掉,只剩 chip)⇒ 不顶掉', () => {
    // chat-views 的 selectMention:文件/文件夹那一类把 `@xxx` 从 input 里切掉、换成一枚附件,
    // 所以「只 @ 了一个文件」的草稿 input 是空串 —— 和贴图同一个坑。
    expect(blankWith(draft({ atts: [{ kind: 'project-file', path: 'src/App.tsx' }] }))).toBeUndefined()
    expect(blankWith(draft({ atts: [{ kind: 'project-dir', path: 'src' }] }))).toBeUndefined()
  })

  it('别的项目的空标签不算(只认当前项目)', () => {
    const list = [emptyTab('tab-9', 'pB')]
    expect(replaceableBlank(list, PID, new Map())).toBeUndefined()
  })

  it('标签本身不空(有会话 / 有标题 / 在跑 / 有条目)⇒ 不算,哪怕草稿是空的', () => {
    const base = emptyTab('tab-2', PID)
    for (const t of [
      { ...base, sessionId: 's2' },
      { ...base, title: '起了名字' },
      { ...base, running: true },
      { ...base, items: [{ id: 2, kind: 'user' as const, text: 'x' }] }
    ]) {
      expect(replaceableBlank([t], PID, new Map())).toBeUndefined()
    }
  })
})

describe('draftHasContent', () => {
  it('三样里有一样就算有内容;全空 / 没有这条都算没有', () => {
    expect(draftHasContent(undefined)).toBe(false)
    expect(draftHasContent(draft({}))).toBe(false)
    expect(draftHasContent(draft({ input: 'a' }))).toBe(true)
    expect(draftHasContent(draft({ images: [PNG] }))).toBe(true)
    expect(draftHasContent(draft({ atts: [{ kind: 'project-file', path: 'a.ts' }] }))).toBe(true)
  })
})
