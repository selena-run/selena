// 聊天里挂的时间:提问时刻、这一轮的收尾时刻 + 用时、日期分隔线。
//
// 纯函数,不读 Date.now() —— `now` 由调用方传,测试能钉住「今天 / 昨天 / 去年」的切换。
// 数据从哪儿来(主进程在广播口盖 ts、冷日志里的 at/endAt、jsonl 的 timestamp)见 ChatItemStamp。

import type { ChatItem, UserChatItem } from './chat-types'

const pad2 =(n: number): string => String(n).padStart(2, '0')

function sameDay(a: number, b: number): boolean {
  const x = new Date(a)
  const y = new Date(b)
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
}

/** 今天 `09:15`;别的日子 `12-08 21:40`;不同年份再带年 `2025-12-08 21:40`。 */
export function fmtClock(t: number, now: number): string {
  const d = new Date(t)
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (sameDay(t, now)) return hm
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}-${md}`
}

/** 用时:`12 秒` / `3 分钟` / `1 小时 5 分`。负数(时钟回拨、数据错位)返回 null —— 宁可不写也不写个错的。 */
export function fmtTook(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0) return null
  const s = Math.round(ms / 1000)
  if (s < 60) return `${Math.max(1, s)} 秒`
  const m = Math.round(ms / 60000)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  const r = m % 60
  return r ? `${h} 小时 ${r} 分` : `${h} 小时`
}

const WEEK = '日一二三四五六'

/** 分隔线上的字:`12月9日 周三 · 今天` / `12月8日 周二 · 昨天` / 跨年带年份。 */
export function dayLabel(t: number, now: number): string {
  const d = new Date(t)
  const n = new Date(now)
  const head = `${d.getFullYear() === n.getFullYear() ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 周${WEEK[d.getDay()]}`
  if (sameDay(t, now)) return `${head} · 今天`
  const y = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1).getTime()
  if (sameDay(t, y)) return `${head} · 昨天`
  return head
}

/** 两轮之间超过这么久就插一条分隔线(跨天则无论隔多久都插)。 */
export const DAYBREAK_GAP_MS = 30 * 60_000

/** 上一轮收尾在 `prevEnd`、这一轮提问在 `qAt`:要不要在两者之间画一条日期分隔线。缺任何一端 ⇒ 不画。 */
export function needsDaybreak(prevEnd: number | undefined, qAt: number | undefined): boolean {
  if (prevEnd == null || qAt == null) return false
  return !sameDay(prevEnd, qAt) || qAt - prevEnd > DAYBREAK_GAP_MS
}

/** 时间线上某一行(她那一侧的一块)要挂的时间。三样互相独立,一行可以同时挂几样。 */
export interface RowTimeMark {
  /** 这一轮的第一块:她开始出东西的时刻(手账皮并进头像旁的名字「Selena · 09:15」,别的皮不画)。 */
  who?: number
  /** 这一轮最后一块正文:收尾时刻 + 用时(用时缺提问时刻 / 缺封口时刻时为 null)。 */
  tail?: { at: number; took: number | null }
  /** 这一轮的最后一行、下一轮提问前要插日期分隔线:值是下一轮提问的时刻(分隔线写它那天)。 */
  daybreak?: number
}

type SectionLike = { user: UserChatItem | null; body: ChatItem[] }

/**
 * 按轮算出每一行要挂的时间(key = 行的 item id)。
 *
 * - `running`:标签这一轮还在跑 —— 最后一轮不挂「收尾」(她还没说完,挂上去的是个会变的数)。
 * - 收尾挂在**最后一块正文**上,不是最后一行:成功收场的一轮没有「完成」行(翻译层只在报错时
 *   发 result),而工具 / 思考行不挂时间(决定见 2026-12-09 方案)。
 * - 分隔线挂在上一轮的最后一行上:它必须长在某个被量高的行盒子里(虚拟化只量 `.chat__row`,
 *   夹在行之间的元素不在任何一边的账上)。上一轮一块回答都没有(连发两问)⇒ 没有行可挂,
 *   不画 —— 那条提问气泡自己的时间已经带日期(不是今天时)。
 * - 缺数据就不挂(冷日志里这个功能之前的条目没有 at),从不拿别的时刻冒充。
 */
export function chatTimeMarks(sections: readonly SectionLike[], running: boolean): Map<number, RowTimeMark> {
  const out = new Map<number, RowTimeMark>()
  const mark = (id: number): RowTimeMark => {
    let m = out.get(id)
    if (!m) out.set(id, (m = {}))
    return m
  }
  let prevEnd: number | undefined
  let prevLastRow: number | undefined
  sections.forEach((sec, i) => {
    const first = sec.body[0]
    // 这一轮的起点:有人提问就是提问时刻;后台回报叫醒的一轮(groupSections 把唤醒铃铛放在
    // 段首、user 为空)就是铃铛的时刻 —— 用时和跨天分隔线都按它算。
    const woke = !sec.user && first?.kind === 'bgnote' && first.place === 'wake'
    const qAt = sec.user ? sec.user.at : woke ? first.at : undefined
    if ((sec.user || woke) && prevLastRow != null && needsDaybreak(prevEnd, qAt)) mark(prevLastRow).daybreak = qAt
    if (first?.at != null) mark(first.id).who = first.at
    let lastText: Extract<ChatItem, { kind: 'assistant' }> | undefined
    for (let k = sec.body.length - 1; k >= 0; k--) {
      const it = sec.body[k]
      if (it.kind === 'assistant') {
        lastText = it
        break
      }
    }
    const live = running && i === sections.length - 1
    // 只认封口时刻 endAt:`at` 是这一块**开始**出字的时刻,拿它当「收尾」就是冒充。
    const endAt = lastText && !lastText.streaming ? lastText.endAt : undefined
    if (lastText && !live && endAt != null) mark(lastText.id).tail = { at: endAt, took: qAt != null ? endAt - qAt : null }
    // 下一轮分隔线比的「上一轮收尾」:最后一块正文的封口时刻,没有就退到最后一行 / 提问的时刻。
    const lastRow = sec.body.at(-1)
    prevEnd = endAt ?? lastRow?.at ?? qAt ?? prevEnd
    prevLastRow = lastRow?.id
  })
  return out
}
