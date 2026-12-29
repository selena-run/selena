// 对账证据的「外来」那一份(插件化第 3 期,能力 `evidence`)。
//
// 日结对账(activity-reconcile.ts)给每一段时间配几条证据 ——「12:07 和 X 聊」「看了《Y》」—— 帮人想起那段
// 在干什么。核心自己不产生这类证据;它们来自外部来源。插件按 owner **整份替换**自己那一份(推模型:
// 对账是同步读的,不能在算卡的时候回头挨个问插件),这里只做存和按时间窗取。
//
// 只在内存里:插件每次 activate 会重新推一遍;宿主换代 / 插件停了,桥会把它那份清空。

import type { ActivityEvidence } from '../shared/activity'

const byOwner = new Map<string, ActivityEvidence[]>()

/** 整份替换某个来源的证据。空数组 = 清掉。 */
export function setEvidence(owner: string, items: ActivityEvidence[]): void {
  if (items.length) byOwner.set(owner, items)
  else byOwner.delete(owner)
}

/** [from, to] 毫秒窗口里所有外来证据,按时间升序。 */
export function externalEvidenceBetween(from: number, to: number): ActivityEvidence[] {
  const out: ActivityEvidence[] = []
  for (const list of byOwner.values()) {
    for (const e of list) {
      const t = Date.parse(e.at)
      if (t >= from && t <= to) out.push(e)
    }
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

// ── 拉取:对账卡算之前问一次 ────────────────────────────────────────────────
//
// 有些证据推不过来:要按时间窗现查(「这段时间他发过的消息」),而且正文只能进这一次提示词、不能落盘。
// 这类来源登记一个提供者,卡算之前按整张卡的时间窗问一遍,**所有提供者合计最多等 8 秒**(证据少一点的
// 卡也比转圈的卡强)。

/** 只进提示词的一条:「14:02 在「X」里说:……」。不上卡、不落盘、不打日志。 */
export interface EvidenceNote {
  at: string
  /** 在哪儿(会话名之类),给模型看出处。 */
  where: string
  text: string
}

export interface ProvidedEvidence {
  items: ActivityEvidence[]
  notes: EvidenceNote[]
}

export interface ActivityEvidenceWindow {
  from: number
  to: number
}

export type EvidenceProvider = (from: number, to: number) => Promise<ProvidedEvidence>

const providers = new Map<string, EvidenceProvider>()

/** 登记一个提供者(同一 owner 后登记的顶掉先登记的)。返回注销函数 —— 只注销自己那一份。 */
export function registerEvidenceProvider(owner: string, fn: EvidenceProvider): () => void {
  providers.set(owner, fn)
  return () => {
    if (providers.get(owner) === fn) providers.delete(owner)
  }
}

/**
 * 问一遍所有提供者,`timeoutMs` 内回来的才算(没回来的、抛错的当没有 —— 不拖住卡)。
 * 结果按时间升序;窗口外的丢掉(提供者多给的不能混进别的段)。
 */
export async function provideEvidence(from: number, to: number, timeoutMs: number): Promise<ProvidedEvidence> {
  const out: ProvidedEvidence = { items: [], notes: [] }
  if (!(to > from) || !providers.size) return out
  const inWindow = (at: string): boolean => {
    const t = Date.parse(at)
    return t >= from && t <= to
  }
  const each = [...providers.values()].map((fn) =>
    fn(from, to).then(
      (r) => {
        for (const e of r.items) if (inWindow(e.at)) out.items.push(e)
        for (const n of r.notes) if (inWindow(n.at)) out.notes.push(n)
      },
      () => undefined
    )
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([Promise.all(each), new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))])
  } finally {
    if (timer) clearTimeout(timer)
  }
  // 超时那一刻拍个快照:之后才回来的提供者不能再往已经交出去的结果里塞。
  const byAt = (a: { at: string }, b: { at: string }): number => Date.parse(a.at) - Date.parse(b.at)
  return { items: [...out.items].sort(byAt), notes: [...out.notes].sort(byAt) }
}

// ── 会中状态:采样器每跳问一次「此刻在不在视频会里」 ─────────────────────────
//
// 推模型:采样器每 20s 一跳,不能等插件现问(查一次会中状态要几百毫秒,冷启动刷令牌更久)。插件在会中时**每隔几分钟重推一次**,
// 超过 `MEETING_STATE_TTL_MS` 没再推就当散会了 —— 插件卡住 / 忘了推 null 时,时间线不会永远挂在会里。

export const MEETING_STATE_TTL_MS = 10 * 60_000

const meetings = new Map<string, { topic: string; at: number }>()

/** 某个来源说「在会里(topic)」或「不在了(null)」。 */
export function setMeetingState(owner: string, state: { topic: string } | null, now = Date.now()): void {
  if (state) meetings.set(owner, { topic: state.topic, at: now })
  else meetings.delete(owner)
}

/** 此刻有没有哪个来源说在会里(多个取最近推的那个)。 */
export function externalMeeting(now = Date.now()): { topic: string } | null {
  let best: { topic: string; at: number } | null = null
  for (const m of meetings.values()) {
    if (now - m.at > MEETING_STATE_TTL_MS) continue
    if (!best || m.at > best.at) best = m
  }
  return best ? { topic: best.topic } : null
}

/** 测试用。 */
export function resetEvidenceForTest(): void {
  byOwner.clear()
  providers.clear()
  meetings.clear()
}
