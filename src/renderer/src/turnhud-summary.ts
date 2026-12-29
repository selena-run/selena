/**
 * 会话导航条(TurnHud)摘要那格写什么。
 *
 * 一段(`groupSections` 分出来的 section)有三种来头:
 *  · 有人提问 —— 摘提问原文。
 *  · 后台回报把她叫醒(段首是 place='wake' 的铃铛)—— 没有提问,但有明确的来由:照抄铃铛标签那句
 *    (`bgNoteChip`,两处说同一件事),前缀「被唤醒」和标签上那枚一致。以前这里一律写
 *    「(这一轮没有提问)」,用户 2026-12-17 读成了"提问丢了"。
 *  · 会话开头的 lead 段(第一条提问之前的东西)—— 真的什么都没有,保留「(这一轮没有提问)」。
 */
import { bgNoteChip, type BgTone } from '../../shared/bg-note'
import type { ChatItem, UserChatItem } from './chat-types'

export const HUD_NO_QUESTION = '(这一轮没有提问)'

export interface TurnHudSummary {
  /** 全文:title 和点开的浮层用;空串 = 没东西可展开,那格禁用。 */
  full: string
  /** 被唤醒的那段给铃铛颜色(横条上画一枚小铃铛);有提问 / lead 段为 undefined。 */
  wakeTone?: BgTone
}

export function turnHudSummary(sec: { user: UserChatItem | null; body: readonly ChatItem[] } | null): TurnHudSummary {
  const q = sec?.user?.text?.trim()
  if (q) return { full: q }
  const head = sec?.body[0]
  if (!sec?.user && head?.kind === 'bgnote' && head.place === 'wake') {
    const chip = bgNoteChip(head.notes)
    return { full: `被唤醒 · ${chip.text}`, wakeTone: chip.tone }
  }
  return { full: '' }
}
