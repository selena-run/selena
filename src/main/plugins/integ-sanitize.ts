// 插件交来的集成视图模型(卡 / 角标 / 提示条 / 图层)按白名单**重建**,不原样透传。
//
// 渲染层(integrations.tsx)照着 shared/integrations.ts 的类型直接画:`b.rows.map`、`o.value`、
// `values[b.name] === …`。插件给错一个类型(rows 是字符串、options 里混个 null),那张卡所在的整棵
// React 树就崩了 —— 设置页 / 待办详情一起白屏,而且出错的不是插件自己的进程。所以:
//   · 每个字段按类型取,类型不对就丢这个字段(可选的)或丢这一项(必需的);
//   · 字符串截长、列表封顶(插件交一万行表也不该把渲染层拖死);
//   · 认不出的块 kind 整块丢,计数报给插件日志;
//   · 按钮的 href 只放 http / https / mailto(渲染层点了直接 openExternal);
//   · pollMs / ttlMs 夹到合理区间(pollMs: 1 等于让渲染层每帧回主进程一趟)。
// 加新块(§4.5.1 扩块集)= 在 BLOCKS 表里加一行。

import type {
  IntegBadge,
  IntegBlock,
  IntegButton,
  IntegChoiceGroup,
  IntegDialog,
  IntegLayer,
  IntegLayerBar,
  IntegListItem,
  IntegOption,
  IntegPaneBlock,
  IntegPrompt,
  IntegRow,
  IntegSettingsEntry,
  IntegSettingsPage,
  IntegTableRow,
  IntegTag,
  IntegTextPart,
  IntegTone
} from '../../shared/integrations'
import { LOG_LIMITS } from '../../shared/log-lines'
import { isPanelId } from '../../shared/plugins'

type O = Record<string, unknown>
const obj = (v: unknown): O | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as O) : null)
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined)
/** 必需的非空字符串。 */
const need = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined)
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | undefined => (all as readonly unknown[]).includes(v) ? (v as T) : undefined
/** 只把有值的可选字段放进去(exactOptionalPropertyTypes 下不能写 `k: undefined`)。 */
function opt<T extends object>(o: T): T {
  for (const k of Object.keys(o) as Array<keyof T>) if (o[k] === undefined) delete o[k]
  return o
}
function list<T>(v: unknown, max: number, f: (x: unknown) => T | null, drop?: Drop): T[] {
  if (!Array.isArray(v)) return []
  const out: T[] = []
  for (const x of v) {
    if (out.length >= max) break
    const y = f(x)
    if (y === null) {
      if (drop) drop.n++
    } else out.push(y)
  }
  return out
}
const clamp = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const DAY = /^\d{4}-\d{2}-\d{2}$/
const day = (v: unknown): string | undefined => (typeof v === 'string' && DAY.test(v) ? v : undefined)

export const INTEG_TONES = ['ok', 'pending', 'remote', 'overdue', 'muted', 'bad', 'warn', 'accent'] as const satisfies readonly IntegTone[]
// 反过来也要全:IntegTone 加了一种而这里没跟上,编译不过。
type _ToneCovered = Exclude<IntegTone, (typeof INTEG_TONES)[number]> extends never ? true : never
const _toneCovered: _ToneCovered = true
void _toneCovered

/** 丢了几项(报给插件日志)。 */
export type Drop = { n: number }

export const INTEG_LIMITS = {
  blocks: 60,
  buttons: 8,
  options: 200,
  rows: 50,
  tableRows: 200,
  choiceGroups: 20,
  results: 100,
  columns: 8,
  badgesPerTask: 4,
  badgeTasks: 2000,
  promptButtons: 4,
  layerBars: 500,
  pollMs: [1000, 600_000] as const,
  ttlMs: [1000, 600_000] as const,
  parts: 40,
  steps: 20,
  listItems: 200,
  itemButtons: 3,
  tags: 200,
  accept: 20,
  /** image 的 data URL 最长(约 1.5MB 的图)。 */
  imageChars: 2_000_000,
  /** drop 收粘贴 / 无路径文件时内联的字节上限:默认、硬顶。 */
  dropBytes: [5 * 1024 * 1024, 20 * 1024 * 1024] as const,
  /** 设置搜索条目(每家)。 */
  settingsIndex: 40,
  /** 自己占一页时的页名(左栏很窄,核心页是 2–3 个字)。 */
  pageName: 6,
  /** log 块按行数定高时的上下限。 */
  logRows: [3, 60] as const,
  lanes: 60,
  /** 一段里最多几项、最多几格。 */
  laneRuns: 60,
  laneCells: 2000,
  trends: 24,
  /** 一条曲线最多几个点。 */
  points: 360,
  patchLines: 400,
  paneBlocks: 4
}

const HREF = /^(https?:\/\/|mailto:)/i
/** section 的锚点要进 DOM id(`integ:<插件>:<anchor>`),只放安全字符。 */
const anchorOf = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : undefined)

/**
 * `confirm` / `enableAt` 是**拦着不让直接发**的字段:写了但写坏的,整颗按钮丢掉 ——
 * 只丢字段的话,「要确认才发」会悄悄变成「一按就发」。没写(undefined / null)才当没有。
 */
export function sanitizeButton(raw: unknown): IntegButton | null {
  const o = obj(raw)
  const id = need(o?.id, 80)
  const label = need(o?.label, 40)
  if (!o || !id || !label) return null
  const c = obj(o.confirm)
  const confirmText = need(c?.text, 200)
  const confirmLabel = need(c?.label, 40)
  const confirm = confirmText && confirmLabel ? { text: confirmText, label: confirmLabel } : undefined
  if (o.confirm != null && !confirm) return null
  const enableAt = num(o.enableAt)
  if (o.enableAt != null && enableAt === undefined) return null
  const href = typeof o.href === 'string' && HREF.test(o.href) ? o.href.slice(0, 2000) : undefined
  return opt({
    id,
    label,
    tone: oneOf(o.tone, ['primary', 'ghost', 'danger', 'link'] as const),
    active: bool(o.active),
    href,
    input: obj(o.input) ?? undefined,
    disabled: bool(o.disabled),
    title: str(o.title, 200),
    background: bool(o.background),
    confirm,
    enableAt
  })
}

const badge = (v: unknown): { text: string; tone: IntegTone } | undefined => {
  const o = obj(v)
  const text = need(o?.text, 24)
  return o && text ? { text, tone: oneOf(o.tone, INTEG_TONES) ?? 'muted' } : undefined
}

function part(raw: unknown): IntegTextPart | null {
  const o = obj(raw)
  const text = str(o?.text, 2000)
  if (!o || text === undefined) return null
  return opt({ text, code: bool(o.code), strong: bool(o.strong) })
}

function listItem(raw: unknown, drop?: Drop): IntegListItem | null {
  const o = obj(raw)
  const id = need(o?.id, 120)
  const title = str(o?.title, 200)
  if (!o || !id || title === undefined) return null
  return opt({
    id,
    title,
    sub: str(o.sub, 200),
    badge: badge(o.badge),
    note: str(o.note, 400),
    buttons: Array.isArray(o.buttons) ? list(o.buttons, INTEG_LIMITS.itemButtons, sanitizeButton, drop) : undefined
  })
}

function tag(raw: unknown): IntegTag | null {
  const o = obj(raw)
  const value = need(o?.value, 200)
  return o && value ? opt({ value, badge: badge(o.badge) }) : null
}

const IMAGE_SRC = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/
/** 扩展名(.apk)或 MIME(image/*、application/pdf)。 */
const ACCEPT = /^(\.[A-Za-z0-9]{1,10}|[a-z]+\/(\*|[A-Za-z0-9.+-]{1,60}))$/

function option(raw: unknown): IntegOption | null {
  const o = obj(raw)
  const value = str(o?.value, 200)
  const label = need(o?.label, 80)
  if (!o || value === undefined || !label) return null
  return opt({ value, label, disabled: bool(o.disabled), hint: str(o.hint, 200) })
}

function row(raw: unknown): IntegRow | null {
  const o = obj(raw)
  const k = str(o?.k, 80)
  const v = str(o?.v, 400)
  if (!o || k === undefined || v === undefined) return null
  return opt({ k, v, tone: oneOf(o.tone, INTEG_TONES), sub: str(o.sub, 200), from: str(o.from, 200) })
}

function group(raw: unknown): IntegChoiceGroup | null {
  const o = obj(raw)
  const title = str(o?.title, 80)
  if (!o || title === undefined) return null
  const items = list(o.items, INTEG_LIMITS.options, (x) => {
    const base = option(x)
    return base ? opt({ ...base, sub: str(obj(x)?.sub, 200) }) : null
  })
  return opt({ title, sub: str(o.sub, 200), items })
}

function tableRow(raw: unknown): IntegTableRow | null {
  const o = obj(raw)
  const id = need(o?.id, 120)
  const title = str(o?.title, 200)
  if (!o || !id || title === undefined) return null
  const t = obj(o.target)
  const target = t && typeof t.value === 'string' ? { value: t.value.slice(0, 200), options: list(t.options, INTEG_LIMITS.options, option) } : undefined
  const r = obj(o.range)
  const start = day(r?.start)
  const end = day(r?.end)
  return opt({
    id,
    checked: o.checked === true,
    title,
    action: str(o.action, 80) ?? '',
    target,
    targetText: str(o.targetText, 200),
    range: start && end ? { start, end } : undefined,
    rangeText: str(o.rangeText, 200),
    disabled: bool(o.disabled)
  })
}

const name = (o: O): string | undefined => need(o.name, 80)

/** 曲线的点:不是有限数字的一律当「那一刻没有数」。 */
const points = (v: unknown): Array<number | null> => (Array.isArray(v) ? v.slice(0, INTEG_LIMITS.points).map((x) => num(x) ?? null) : [])
const PANE_KINDS = ['steps', 'trend', 'patch'] as const satisfies readonly IntegPaneBlock['kind'][]

/** 每种块怎么重建。返回 null = 这块认不出 / 缺必需字段,整块丢。块里面丢掉的按钮记进 `drop`。 */
const BLOCKS: { [K in IntegBlock['kind']]: (o: O, drop?: Drop) => Extract<IntegBlock, { kind: K }> | null } = {
  rows: (o) => ({ kind: 'rows', rows: list(o.rows, INTEG_LIMITS.rows, row) }),
  note: (o) => {
    const text = str(o.text, 2000)
    if (text === undefined) return null
    const parts = Array.isArray(o.parts) ? list(o.parts, INTEG_LIMITS.parts, part) : undefined
    return opt({ kind: 'note' as const, text, tone: oneOf(o.tone, INTEG_TONES), parts: parts?.length ? parts : undefined })
  },
  code: (o) => {
    const text = str(o.text, 4000)
    return text === undefined ? null : opt({ kind: 'code' as const, text, hint: str(o.hint, 200) })
  },
  tabs: (o) => {
    const n = name(o)
    return n ? { kind: 'tabs', name: n, value: str(o.value, 200) ?? '', options: list(o.options, INTEG_LIMITS.options, option) } : null
  },
  field: (o) => {
    const n = name(o)
    const type = oneOf(o.type, ['text', 'select', 'date', 'checkbox', 'number'] as const)
    const label = str(o.label, 80)
    if (!n || !type || label === undefined) return null
    const value = type === 'checkbox' ? o.value === true : type === 'number' && num(o.value) !== undefined ? String(o.value) : (str(o.value, 4000) ?? '')
    return opt({
      kind: 'field' as const,
      name: n,
      label,
      type,
      value,
      options: type === 'select' ? list(o.options, INTEG_LIMITS.options, option) : undefined,
      hint: str(o.hint, 400),
      placeholder: str(o.placeholder, 200),
      refresh: bool(o.refresh),
      disabled: bool(o.disabled),
      unit: type === 'number' ? str(o.unit, 12) : undefined,
      min: type === 'number' ? num(o.min) : undefined,
      max: type === 'number' ? num(o.max) : undefined,
      submitOnEnter: type === 'text' ? need(o.submitOnEnter, 80) : undefined,
      inline: type === 'checkbox' ? bool(o.inline) : undefined
    })
  },
  search: (o) => {
    const n = name(o)
    return n ? opt({ kind: 'search' as const, name: n, value: str(o.value, 400) ?? '', placeholder: str(o.placeholder, 200) }) : null
  },
  choices: (o) => {
    const n = name(o)
    return n
      ? opt({ kind: 'choices' as const, name: n, value: str(o.value, 200) ?? '', groups: list(o.groups, INTEG_LIMITS.choiceGroups, group), empty: str(o.empty, 200), refresh: bool(o.refresh) })
      : null
  },
  table: (o) => {
    const n = name(o)
    if (!n) return null
    const columns = list(o.columns, INTEG_LIMITS.columns, (x) => str(x, 40) ?? null)
    return { kind: 'table', name: n, columns, rows: list(o.rows, INTEG_LIMITS.tableRows, tableRow) }
  },
  results: (o) => ({
    kind: 'results',
    items: list(o.items, INTEG_LIMITS.results, (x) => {
      const i = obj(x)
      const label = str(i?.label, 80)
      const text = str(i?.text, 400)
      return i && label !== undefined && text !== undefined ? { tone: oneOf(i.tone, INTEG_TONES) ?? 'muted', label, text } : null
    })
  }),
  buttons: (o, drop) => ({ kind: 'buttons', buttons: list(o.buttons, INTEG_LIMITS.buttons, sanitizeButton, drop) }),
  section: (o) => {
    const title = need(o.title, 80)
    const anchor = anchorOf(o.anchor)
    return title ? opt({ kind: 'section' as const, title, pill: badge(o.pill), anchor }) : null
  },
  progress: (o) => {
    const ratio = clamp(o.ratio, 0, 1)
    const steps = Array.isArray(o.steps)
      ? list(o.steps, INTEG_LIMITS.steps, (x) => {
          const st = obj(x)
          const label = need(st?.label, 40)
          const state = oneOf(st?.state, ['done', 'now', 'todo'] as const)
          return label && state ? { label, state } : null
        })
      : undefined
    return opt({ kind: 'progress' as const, ratio, text: str(o.text, 200), steps: steps?.length ? steps : undefined })
  },
  image: (o) => {
    const src = typeof o.src === 'string' && o.src.length <= INTEG_LIMITS.imageChars && IMAGE_SRC.test(o.src) ? o.src : undefined
    const alt = str(o.alt, 200)
    return src && alt !== undefined ? opt({ kind: 'image' as const, src, alt, caption: str(o.caption, 200) }) : null
  },
  list: (o, drop) => opt({ kind: 'list' as const, items: list(o.items, INTEG_LIMITS.listItems, (x) => listItem(x, drop)), empty: str(o.empty, 200) }),
  tags: (o) => {
    const n = name(o)
    const max = clamp(o.max, 1, INTEG_LIMITS.tags)
    return n ? opt({ kind: 'tags' as const, name: n, items: list(o.items, INTEG_LIMITS.tags, tag), placeholder: str(o.placeholder, 200), max: max === undefined ? undefined : Math.floor(max) }) : null
  },
  drop: (o) => {
    const action = need(o.action, 80)
    const label = need(o.label, 80)
    if (!action || !label) return null
    const accept = list(o.accept, INTEG_LIMITS.accept, (x) => (typeof x === 'string' && ACCEPT.test(x) ? x : null))
    const maxBytes = clamp(o.maxBytes, 1, INTEG_LIMITS.dropBytes[1])
    return opt({ kind: 'drop' as const, action, label, hint: str(o.hint, 200), accept, paste: bool(o.paste), maxBytes: maxBytes === undefined ? undefined : Math.floor(maxBytes) })
  },
  say: (o) => {
    const title = need(o.title, 200)
    return title ? opt({ kind: 'say' as const, title, text: str(o.text, 600), tone: oneOf(o.tone, INTEG_TONES), minor: bool(o.minor) }) : null
  },
  lanes: (o) => {
    const lanes = list(o.lanes, INTEG_LIMITS.lanes, (x) => {
      const l = obj(x)
      const label = str(l?.label, 40)
      if (!l || label === undefined) return null
      const cells = list(l.cells, INTEG_LIMITS.laneRuns, (y) => {
        const c = obj(y)
        const state = oneOf(c?.state, ['todo', 'now', 'done', 'bad'] as const)
        const n = Math.floor(clamp(c?.n, 0, INTEG_LIMITS.laneCells) ?? 0)
        return state && n > 0 ? { state, n } : null
      })
      return opt({ label, cells, current: bool(l.current) })
    })
    const at = num(o.stopAfter)
    return lanes.length ? opt({ kind: 'lanes' as const, lanes, stopAfter: at !== undefined && at >= 1 && at <= lanes.length ? Math.floor(at) : undefined }) : null
  },
  steps: (o) => ({
    kind: 'steps',
    items: list(o.items, INTEG_LIMITS.steps, (x) => {
      const i = obj(x)
      const text = need(i?.text, 200)
      const state = oneOf(i?.state, ['done', 'bad', 'now', 'todo', 'info'] as const)
      return i && text && state ? opt({ state, text, sub: str(i.sub, 300) }) : null
    })
  }),
  trend: (o) => {
    const from = num(o.from)
    const step = clamp(o.step, 1000, 86_400_000)
    const legend = obj(o.legend)
    const fresh = need(legend?.fresh, 20)
    const base = need(legend?.base, 20)
    if (from === undefined || step === undefined || !fresh) return null
    const items = list(o.items, INTEG_LIMITS.trends, (x) => {
      const i = obj(x)
      const label = need(i?.label, 40)
      if (!i || !label) return null
      const a = points(i.fresh)
      const b = points(i.base)
      const n = Math.max(a.length, b.length)
      const pad = (v: Array<number | null>): Array<number | null> => [...v, ...Array<null>(n - v.length).fill(null)]
      return n > 1 ? opt({ label, unit: str(i.unit, 12), fresh: pad(a), base: pad(b), limit: num(i.limit) }) : null
    })
    const m = obj(o.mark)
    const at = num(m?.at)
    const text = need(m?.text, 40)
    return items.length ? opt({ kind: 'trend' as const, items, from, step, legend: opt({ fresh, base }), mark: at !== undefined && text ? { at, text } : undefined }) : null
  },
  patch: (o) => {
    const lines = list(o.lines, INTEG_LIMITS.patchLines, (x) => {
      const l = obj(x)
      const text = str(l?.text, 1000)
      return l && text !== undefined ? opt({ op: oneOf(l.op, ['add', 'del'] as const), text }) : null
    })
    return lines.length ? { kind: 'patch', lines } : null
  },
  pane: (o, drop) => {
    const title = str(o.title, 120)
    const blocks = list(
      o.blocks,
      INTEG_LIMITS.paneBlocks,
      (x) => (oneOf(obj(x)?.kind, PANE_KINDS) ? (sanitizeBlock(x, drop) as IntegPaneBlock | null) : null),
      drop
    )
    return title !== undefined && blocks.length ? { kind: 'pane', title, blocks } : null
  },
  log: (o) => {
    if (!isPanelId(o.id)) return null
    const rows = clamp(o.height, ...INTEG_LIMITS.logRows)
    return opt({ kind: 'log' as const, id: o.id, title: str(o.title, 80), height: rows === undefined ? oneOf(o.height, ['fill'] as const) : Math.floor(rows) })
  }
}

/** 日志块只有面板卡能用(别处没有流可接),而且一张卡里不重名、不超过几条。 */
function keepLogs(blocks: IntegBlock[], panel: boolean, drop: Drop): IntegBlock[] {
  const seen = new Set<string>()
  return blocks.filter((b) => {
    if (b.kind !== 'log') return true
    const ok = panel && !seen.has(b.id) && seen.size < LOG_LIMITS.streams
    if (ok) seen.add(b.id)
    else drop.n++
    return ok
  })
}

export function sanitizeBlock(raw: unknown, drop?: Drop): IntegBlock | null {
  const o = obj(raw)
  if (!o || typeof o.kind !== 'string' || !Object.hasOwn(BLOCKS, o.kind)) return null
  return (BLOCKS[o.kind as IntegBlock['kind']] as (o: O, drop?: Drop) => IntegBlock | null)(o, drop)
}

/**
 * 一张卡。`id` 缺了认不出是哪张卡(表单回传要带它),返回 null;标题缺了用 `fallbackTitle`。
 * 丢掉的块 / 按钮数累计进 `drop`。`panel` = 它属于哪个面板实例,由调用方盖章;插件自己填的不认。
 */
export function sanitizeDialog(plugin: string, raw: unknown, fallbackTitle: string, drop: Drop = { n: 0 }, panel?: string): IntegDialog | null {
  const o = obj(raw)
  const id = need(o?.id, 120)
  if (!o || !id) return null
  const st = obj(o.status)
  const stText = str(st?.text, 40)
  const stTone = oneOf(st?.tone, INTEG_TONES)
  const pollMs = clamp(o.pollMs, ...INTEG_LIMITS.pollMs)
  const pk = obj(o.picker)
  const pkName = need(pk?.name, 80)
  const pkOptions = list(pk?.options, INTEG_LIMITS.options, option)
  const ask = panel === undefined ? null : obj(o.ask)
  const askAction = need(ask?.action, 80)
  return opt({
    integrationId: plugin,
    id,
    title: need(o.title, 120) ?? fallbackTitle,
    subtitle: str(o.subtitle, 400),
    glyph: str(o.glyph, 4),
    status: stText !== undefined && stTone ? { text: stText, tone: stTone } : undefined,
    blocks: keepLogs(list(o.blocks, INTEG_LIMITS.blocks, (x) => sanitizeBlock(x, drop), drop), panel !== undefined, drop),
    buttons: list(o.buttons, INTEG_LIMITS.buttons, sanitizeButton, drop),
    footnote: str(o.footnote, 400),
    picker: pk && pkName && pkOptions.length ? { name: pkName, label: str(pk.label, 40) ?? '', value: str(pk.value, 200) ?? '', options: pkOptions } : undefined,
    ask: ask && askAction ? opt({ action: askAction, placeholder: str(ask.placeholder, 80) ?? '', disabled: bool(ask.disabled) }) : undefined,
    wide: bool(o.wide),
    pollMs,
    panel
  })
}

/** 角标:taskId → 最多 4 枚。缺 text 的丢;glyph 缺了用插件的。 */
export function sanitizeBadges(plugin: string, raw: unknown, glyph: string): Record<string, IntegBadge[]> {
  const out: Record<string, IntegBadge[]> = {}
  const o = obj(raw)
  if (!o) return out
  let n = 0
  for (const [taskId, v] of Object.entries(o)) {
    if (n >= INTEG_LIMITS.badgeTasks) break
    const bs = list(v, INTEG_LIMITS.badgesPerTask, (x) => {
      const b = obj(x)
      const text = str(b?.text, 40)
      if (!b || text === undefined) return null
      return opt({ integrationId: plugin, glyph: str(b.glyph, 4) ?? glyph, text, tone: oneOf(b.tone, INTEG_TONES) ?? 'muted', title: str(b.title, 200) })
    })
    if (bs.length) {
      out[taskId] = bs
      n++
    }
  }
  return out
}

export function sanitizePrompt(plugin: string, raw: unknown, glyph: string, drop: Drop = { n: 0 }): IntegPrompt | null {
  const o = obj(raw)
  const id = need(o?.id, 120)
  const text = need(o?.text, 400)
  if (!o || !id || !text) return null
  return opt({
    id,
    integrationId: plugin,
    glyph: str(o.glyph, 4) ?? glyph,
    text,
    buttons: list(o.buttons, INTEG_LIMITS.promptButtons, sanitizeButton, drop),
    taskId: need(o.taskId, 200),
    ttlMs: clamp(o.ttlMs, ...INTEG_LIMITS.ttlMs)
  })
}

function bar(raw: unknown): IntegLayerBar | null {
  const o = obj(raw)
  const id = need(o?.id, 120)
  const title = str(o?.title, 200)
  const start = day(o?.start)
  const end = day(o?.end)
  if (!o || !id || title === undefined || !start || !end) return null
  return opt({
    id,
    title,
    sub: str(o.sub, 200),
    start,
    end,
    tone: oneOf(o.tone, ['linked', 'mine', 'overdue', 'others'] as const) ?? 'mine',
    taskId: need(o.taskId, 200),
    buttons: Array.isArray(o.buttons) ? list(o.buttons, INTEG_LIMITS.promptButtons, sanitizeButton) : undefined
  })
}

export function sanitizeLayer(plugin: string, raw: unknown, fallback: { name: string; glyph: string }, drop: Drop = { n: 0 }): IntegLayer {
  const o = obj(raw) ?? {}
  return opt({
    integrationId: plugin,
    name: need(o.name, 40) ?? fallback.name,
    glyph: str(o.glyph, 4) ?? fallback.glyph,
    bars: list(o.bars, INTEG_LIMITS.layerBars, bar, drop),
    error: str(o.error, 400)
  })
}

const settingsEntry = (v: unknown): IntegSettingsEntry | null => {
  const o = obj(v)
  const label = o && need(o.label, 40)
  return o && label ? opt({ label, anchor: anchorOf(o.anchor), alias: str(o.alias, 300) }) : null
}

/** 集成的设置页落点(`IntegSettingsPage`)。页名空白 / 太长不收(左栏放不下),条目逐条过。什么都没剩 → undefined。 */
export function sanitizeSettingsPage(raw: unknown): IntegSettingsPage | undefined {
  const o = obj(raw)
  if (!o) return undefined
  const name = typeof o.name === 'string' && o.name.trim() && o.name.trim().length <= INTEG_LIMITS.pageName ? o.name.trim() : undefined
  const index = list(o.index, INTEG_LIMITS.settingsIndex, settingsEntry)
  if (!name && index.length === 0) return undefined
  return opt({ name, index: index.length ? index : undefined })
}
