// 外来活动证据:现拉的提供者(合计 8 秒封顶、窗口外丢、挂住 / 抛错当没有)与会中状态(过期即散会)。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MEETING_STATE_TTL_MS, externalMeeting, provideEvidence, registerEvidenceProvider, resetEvidenceForTest, setMeetingState } from './evidence-sources'

const T = Date.parse('2026-12-20T10:00:00.000Z')
const at = (min: number): string => new Date(T + min * 60_000).toISOString()
const item = (min: number, label = `x${min}`) => ({ at: at(min), kind: 'msg', label })

beforeEach(() => resetEvidenceForTest())
afterEach(() => vi.useRealTimers())

describe('provideEvidence', () => {
  it('合并所有提供者,按时间排;窗口外的丢掉;抛错的当没有', async () => {
    registerEvidenceProvider('a', async () => ({ items: [item(30), item(-5), item(200)], notes: [{ at: at(10), where: 'g', text: '正文' }] }))
    registerEvidenceProvider('b', async () => ({ items: [item(5)], notes: [] }))
    registerEvidenceProvider('c', async () => {
      throw new Error('炸了')
    })
    const r = await provideEvidence(T, T + 60 * 60_000, 8000)
    expect(r.items.map((e) => e.label)).toEqual(['x5', 'x30'])
    expect(r.notes).toEqual([{ at: at(10), where: 'g', text: '正文' }])
  })

  it('★ 挂住的提供者最多等 timeoutMs;之后才回来的也塞不进已交出的结果', async () => {
    vi.useFakeTimers()
    let late: (v: { items: ReturnType<typeof item>[]; notes: [] }) => void = () => {}
    registerEvidenceProvider('fast', async () => ({ items: [item(1)], notes: [] }))
    registerEvidenceProvider('slow', () => new Promise((r) => (late = r)))
    let got: Awaited<ReturnType<typeof provideEvidence>> | null = null
    void provideEvidence(T, T + 3600_000, 8000).then((r) => (got = r))
    await vi.advanceTimersByTimeAsync(7900)
    expect(got).toBeNull()
    await vi.advanceTimersByTimeAsync(200)
    expect(got!.items.map((e) => e.label)).toEqual(['x1'])
    late({ items: [item(2)], notes: [] })
    await vi.advanceTimersByTimeAsync(0)
    expect(got!.items.map((e) => e.label)).toEqual(['x1'])
  })

  it('没有提供者 / 窗口反了:不等,直接空', async () => {
    await expect(provideEvidence(T, T + 1, 8000)).resolves.toEqual({ items: [], notes: [] })
    registerEvidenceProvider('a', vi.fn(async () => ({ items: [item(0)], notes: [] })))
    await expect(provideEvidence(T, T, 8000)).resolves.toEqual({ items: [], notes: [] })
  })

  it('注销只撤自己那一份', async () => {
    const off1 = registerEvidenceProvider('a', async () => ({ items: [item(1, '旧')], notes: [] }))
    registerEvidenceProvider('a', async () => ({ items: [item(1, '新')], notes: [] }))
    off1()
    expect((await provideEvidence(T, T + 3600_000, 8000)).items.map((e) => e.label)).toEqual(['新'])
  })
})

describe('会中状态', () => {
  it('★ 推了就在会里;超过 TTL 没重推 ⇒ 当散会;推 null 立即散', () => {
    setMeetingState('a', { topic: '周会' }, T)
    expect(externalMeeting(T + MEETING_STATE_TTL_MS)).toEqual({ topic: '周会' })
    expect(externalMeeting(T + MEETING_STATE_TTL_MS + 1)).toBeNull()
    setMeetingState('a', { topic: '周会' }, T)
    setMeetingState('a', null, T)
    expect(externalMeeting(T)).toBeNull()
  })

  it('多个来源取最近推的那个', () => {
    setMeetingState('a', { topic: '早的' }, T)
    setMeetingState('b', { topic: '晚的' }, T + 1000)
    expect(externalMeeting(T + 2000)).toEqual({ topic: '晚的' })
  })
})
