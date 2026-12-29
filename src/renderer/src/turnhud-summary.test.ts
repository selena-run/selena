import { describe, expect, it } from 'vitest'
import { bgNoteChip, type BgNote } from '../../shared/bg-note'
import type { ChatItem, UserChatItem } from './chat-types'
import { turnHudSummary } from './turnhud-summary'

const notes: BgNote[] = [{ taskId: 'bo33dgpb2', summary: 'Background command "Run the confirm-gate tests three times" completed (exit code 0)' }]
const wake: ChatItem = { id: 1, kind: 'bgnote', place: 'wake', notes }
const asst: ChatItem = { id: 2, kind: 'assistant', text: '看结果' } as ChatItem
const user = (text: string): UserChatItem => ({ id: 3, kind: 'user', text }) as UserChatItem

describe('turnHudSummary', () => {
  it('有提问:摘提问原文,不带铃铛', () => {
    expect(turnHudSummary({ user: user('  修吧,先修飞书渲染 '), body: [asst] })).toEqual({ full: '修吧,先修飞书渲染' })
  })

  it('后台回报叫醒的那段:照抄铃铛标签那句,前缀「被唤醒」,带铃铛颜色', () => {
    const s = turnHudSummary({ user: null, body: [wake, asst] })
    const chip = bgNoteChip(notes)
    expect(s).toEqual({ full: `被唤醒 · ${chip.text}`, wakeTone: chip.tone })
    // 钉住不是空串兜底:真把任务描述带出来了
    expect(s.full).toContain('Run the confirm-gate tests')
  })

  it('会话开头的 lead 段:什么都没有', () => {
    expect(turnHudSummary({ user: null, body: [asst] })).toEqual({ full: '' })
  })

  it('忙着时插进来的铃铛(mid)不算叫醒', () => {
    const mid: ChatItem = { ...wake, place: 'mid' } as ChatItem
    expect(turnHudSummary({ user: null, body: [mid, asst] })).toEqual({ full: '' })
  })

  it('没有指着任何一段', () => {
    expect(turnHudSummary(null)).toEqual({ full: '' })
  })
})
