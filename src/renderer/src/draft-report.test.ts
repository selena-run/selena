// draftsRef 那张表数变了才报、攒到一个微任务里报 —— ⌘Q 确认的草稿计数(UX-2 ①)。
//
// 防的两个坏结果:① 输入区每次渲染都写回这张表,同步发 IPC 就是每敲一个键一条 IPC;
// ② 某个写入点(关标签 / ⌘⇧T 还原)漏报,框里的计数就低报 —— 会低报的计数比没有更坏。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ComposerDraft } from './chat-types'

const reportDrafts = vi.fn()
;(globalThis as unknown as { window: unknown }).window = { api: { closeGuard: { reportDrafts } } }

const { ReportingDraftMap, draftWorthKeeping } = await import('./draft-report')

const draft = (input: string, extra: Partial<ComposerDraft> = {}): ComposerDraft => ({ input, images: [], atts: [], ...extra })
const flush = (): Promise<void> => Promise.resolve()

describe('ReportingDraftMap', () => {
  beforeEach(() => reportDrafts.mockClear())

  it('同一轮里的多次写入只数一次;数没变不发', async () => {
    // 每个用例一份新表,但 `last` 是模块级的(跟着文档生灭)—— 先把它对齐到 0。
    const t = new ReportingDraftMap('chat')
    t.reportNow()
    reportDrafts.mockClear()

    t.set('a', draft('h'))
    t.set('a', draft('he'))
    t.set('a', draft('hel'))
    expect(reportDrafts, '不能在写入时同步发').not.toHaveBeenCalled()
    await flush()
    expect(reportDrafts.mock.calls).toEqual([['chat', 1]])

    // 继续敲键:数还是 1 ⇒ 一条都不发
    t.set('a', draft('hell'))
    await flush()
    expect(reportDrafts).toHaveBeenCalledTimes(1)
  })

  it('★ 删 / 清 也报(关标签那条写入点)', async () => {
    const t = new ReportingDraftMap('chat')
    t.reportNow()
    t.set('a', draft('x'))
    t.set('b', draft('y'))
    await flush()
    reportDrafts.mockClear()
    t.delete('a')
    await flush()
    expect(reportDrafts.mock.calls).toEqual([['chat', 1]])
    t.clear()
    await flush()
    expect(reportDrafts.mock.calls).toEqual([['chat', 1], ['chat', 0]])
  })

  it('只剩空白的正文不算;图片 / 附件任何一样都算', () => {
    expect(draftWorthKeeping(draft('  \n'))).toBe(false)
    expect(draftWorthKeeping(draft(''))).toBe(false)
    expect(draftWorthKeeping(undefined)).toBe(false)
    expect(draftWorthKeeping(draft('x'))).toBe(true)
    expect(draftWorthKeeping(draft('', { images: [{ mediaType: 'image/png', dataBase64: '' }] }))).toBe(true)
    expect(draftWorthKeeping(draft('', { atts: [{ kind: 'project-file', path: 'a.ts' }] }))).toBe(true)
  })
})
