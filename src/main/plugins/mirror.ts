// 插件推来的镜像待办(`tasks.mirror`)的校验:挑认识的字段,拼成 task-mirror.ts 的 MirrorBatch。
// 锁哪些字段不由插件说(核心的 MIRRORED_FIELDS);来源怎么画只能从核心固定表里挑。
import { SOURCE_GLYPHS, SOURCE_KINDS, SOURCE_TONES } from '../../shared/task-sources'
import type { MirrorBatch, MirrorItem, MirrorTagEntry } from '../task-mirror'

export const MIRROR_MAX_ITEMS = 500
/** 窗口最长多少天 —— 撤的范围,宽了就是拿没查过的日子去否定。 */
export const MIRROR_MAX_WINDOW_DAYS = 62
const KIND_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function text(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t ? t.slice(0, max) : undefined
}

function iso(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 40) return undefined
  return Number.isFinite(Date.parse(v)) ? v : undefined
}

/** 核心自己的来源名,插件不能占。 */
export function isCoreSourceKind(kind: string): boolean {
  return Object.prototype.hasOwnProperty.call(SOURCE_KINDS, kind)
}

export function sanitizeMirrorBatch(raw: unknown, ownerName: string): { batch: MirrorBatch; dropped: number } | { error: string } {
  const o = obj(raw)
  const kind = typeof o.kind === 'string' && KIND_RE.test(o.kind) ? o.kind : null
  if (!kind) return { error: 'kind 要是 2~40 位小写字母数字 _ -(字母数字开头)' }
  if (isCoreSourceKind(kind)) return { error: `kind「${kind}」是 Selena 自己的来源名,换一个` }
  const label = text(o.label, 20)
  if (!label) return { error: '要给 label(来源的名字,≤20 字,界面上画在待办旁边)' }
  let window: MirrorBatch['window']
  if (o.window !== undefined) {
    const w = obj(o.window)
    const from = Date.parse(iso(w.from) ?? '')
    const to = Date.parse(iso(w.to) ?? '')
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return { error: 'window 要有 from ≤ to 两个 ISO 时间' }
    if (to - from > MIRROR_MAX_WINDOW_DAYS * 86_400_000) return { error: `window 最长 ${MIRROR_MAX_WINDOW_DAYS} 天` }
    window = { from, to }
  }
  const rawItems = Array.isArray(o.items) ? o.items : []
  if (rawItems.length > MIRROR_MAX_ITEMS) return { error: `一次最多 ${MIRROR_MAX_ITEMS} 条(给了窗口时多出来的会被当成"没了"撤掉,所以不截断,整批拒)` }
  const items: MirrorItem[] = []
  const seen = new Set<string>()
  let dropped = 0
  for (const it of rawItems.map(obj)) {
    const externalId = typeof it.externalId === 'string' && /^[^\s:]{1,200}$/.test(it.externalId) ? it.externalId : null
    const title = text(it.title, 500)
    if (!externalId || !title || seen.has(externalId)) {
      dropped++
      continue
    }
    seen.add(externalId)
    const tags = Array.isArray(it.tags) ? it.tags.map((t) => text(t, 40)).filter((t): t is string => !!t).slice(0, 10) : undefined
    const pick = {
      scheduled: iso(it.scheduled),
      scheduledEnd: iso(it.scheduledEnd),
      deadline: iso(it.deadline),
      sourceInfo: text(it.sourceInfo, 4000),
      room: text(it.room, 200),
      notes: text(it.notes, 4000)
    }
    items.push({ externalId, title, ...(tags?.length ? { tags } : {}), ...Object.fromEntries(Object.entries(pick).filter(([, v]) => v !== undefined)) })
  }
  const glyph = SOURCE_GLYPHS.find((g) => g === o.glyph)
  const tone = SOURCE_TONES.find((t) => t === o.tone)
  const noun = text(o.noun, 10)
  return {
    batch: {
      kind,
      look: { label, ...(glyph ? { glyph } : {}), ...(tone ? { tone } : {}) },
      // ownerName 缺省用插件名:「要改得去 X 改」总得有个 X。
      mirror: { ...(o.event === true ? { event: true } : {}), ...(noun ? { noun } : {}), ownerName: text(o.ownerName, 20) ?? ownerName },
      items,
      ...(window ? { window } : {})
    },
    dropped
  }
}

/** `tasks.mirrorTags.set` 一次最多几条(会议室插件那边自己封顶 200 场)。 */
export const MIRROR_TAGS_MAX = 500
/** 同 tasks.ts 的 MAX_TAG_LEN:再长落库时也会被截。 */
const MIRROR_TAG_LEN = 24

/**
 * 插件声明的镜像派生标签(`ctx.tasks.mirrorTags.set`)。整批替换,所以超量**整批拒**(截断 = 静默撤掉后面那些)。
 * 不合规的单条丢掉并计数。kind 不许是核心自己的来源 —— 那些不走镜像同步,派生器永远不会被问到。
 */
export function sanitizeMirrorTags(raw: unknown): { entries: MirrorTagEntry[]; dropped: number } | { error: string } {
  const list = Array.isArray(raw) ? raw : Array.isArray(obj(raw).entries) ? (obj(raw).entries as unknown[]) : null
  if (!list) return { error: 'entries 要是数组' }
  if (list.length > MIRROR_TAGS_MAX) return { error: `一次最多 ${MIRROR_TAGS_MAX} 条(整批替换,截断等于悄悄撤掉多出来的,所以整批拒)` }
  const entries: MirrorTagEntry[] = []
  const seen = new Set<string>()
  let dropped = 0
  for (const it of list.map(obj)) {
    const kind = typeof it.kind === 'string' && KIND_RE.test(it.kind) && !isCoreSourceKind(it.kind) ? it.kind : null
    const externalId = typeof it.externalId === 'string' && /^[^\s:]{1,200}$/.test(it.externalId) ? it.externalId : null
    const tag = text(it.tag, MIRROR_TAG_LEN)
    const scheduled = it.scheduled === undefined ? undefined : iso(it.scheduled)
    if (!kind || !externalId || !tag || (it.scheduled !== undefined && !scheduled)) {
      dropped++
      continue
    }
    const key = `${kind}\u0000${externalId}\u0000${scheduled ?? ''}\u0000${tag}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({ kind, externalId, tag, ...(scheduled ? { scheduled } : {}) })
  }
  return { entries, dropped }
}
