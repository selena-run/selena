// 插件的关注条目(能力 `attention`)进核心之前的那道过滤。MAIN PROCESS ONLY,纯函数。
//
// 为什么不能 `{...it}` 原样收:
//  · 手机端的 `AttentionItem` 是严格解码的 Codable(ios/Selena/Generated/Proto.swift)—— 整份列表是**一个**
//    数组,里面任何一条的任何一个已知字段类型不对(`acked: "yes"`、`actions: [{ id: 1 }]`),整个数组解不出来,
//    「需要你关注」那一节在手机上直接空掉;新旧包都一样。所以字段一律白名单 + 按类型重建。
//  · `actions[].run` 是按名字去查主进程的执行者表(butler-attention.ts 的 `registerAttentionRunner`)。插件写上
//    核心的执行者名字,核心那个执行者就会拿**插件伪造的条目**去办事 —— 所以插件的 run 一律改写成
//    `plugin:<插件>:<run>`(`pluginRunId`),执行者由 bridge 替它登记、按下去交回**它自己**(CALL_ATTENTION_RUN)。
//  · chatId / alarmKey / mrRef 这几个旧字段,旧客户端按「有没有这个字段」画按钮,按下去走的是核心的厂商路径;
//    插件不该借道,一律丢。插件条目的按钮只认 `actions`(open / ask / run)和 `integ`。
//  · 顶层 taskId(桌面端据此画「计时」、并从「今天」里去重)只给声明了 `tasks.read` 的插件 —— 没有它,
//    插件本来就不该知道待办 id。
//  · id 由核心加前缀 `plugin:<插件>:`,和核心 / 别的插件的条目隔开(抑制状态、React key、通知关联都按 id)。
import type { AttentionAction, AttentionItem } from '../../shared/butler'
import { isValidAttentionAction } from '../../shared/butler'

export const PLUGIN_ATTENTION_MAX = 50
export const PLUGIN_ATTENTION_ACTIONS_MAX = 4

export function pluginAttentionId(plugin: string, id: string): string {
  return `plugin:${plugin}:${id}`
}

/** 插件 run 动作的名字:和条目 id 同一个前缀,天然碰不到核心的执行者名字。 */
export const pluginRunId = pluginAttentionId
const RUN_RE = /^[A-Za-z0-9._-]{1,40}$/

function s(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t ? t.slice(0, max) : undefined
}

function httpUrl(v: unknown, mailto = false): string | undefined {
  const u = s(v, 2000)
  if (!u) return undefined
  try {
    const p = new URL(u).protocol
    return p === 'https:' || p === 'http:' || (mailto && p === 'mailto:') ? u : undefined
  } catch {
    return undefined
  }
}

function action(plugin: string, raw: unknown): AttentionAction | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const a: AttentionAction = { id: s(o['id'], 32) ?? '', label: s(o['label'], 12) ?? '' }
  const open = httpUrl(o['open'], true)
  const ask = s(o['ask'], 1000)
  if (open) a.open = open
  if (ask) a.ask = ask
  const run = typeof o['run'] === 'string' && RUN_RE.test(o['run']) ? o['run'] : undefined
  if (run) a.run = pluginRunId(plugin, run)
  const glyph = s(o['glyph'], 16)
  const title = s(o['title'], 100)
  const then = s(o['then'], 16)
  if (glyph) a.glyph = glyph
  if (title) a.title = title
  if (then) a.then = then
  // 恰好一种动作:open / ask / run 给了不止一种,或者一种都没给(run 名字不合规也算没给)⇒ 不合法,丢。
  return isValidAttentionAction(a) ? a : null
}

export interface PluginAttentionResult {
  items: AttentionItem[]
  /** 插件那头的原始 id(notify 的 attentionItem 拿它对)。 */
  rawIds: Set<string>
  /** 这批条目里出现过的 run 动作(插件那头的原始名字)—— bridge 据此替它登记执行者。 */
  runs: Set<string>
  dropped: number
}

export function sanitizePluginAttention(plugin: string, raw: unknown, opts: { taskIds: boolean }): PluginAttentionResult {
  const rows = Array.isArray(raw) ? raw : []
  const items: AttentionItem[] = []
  const rawIds = new Set<string>()
  const runs = new Set<string>()
  let dropped = 0
  for (const r of rows) {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
    const id = s(o['id'], 120)
    const title = s(o['title'], 200)
    const at = typeof o['at'] === 'string' && Number.isFinite(Date.parse(o['at'])) ? o['at'] : undefined
    if (o['kind'] !== 'rule' || !id || !title || !at || rawIds.has(id) || items.length >= PLUGIN_ATTENTION_MAX) {
      dropped++
      continue
    }
    rawIds.add(id)
    const it: AttentionItem = { id: pluginAttentionId(plugin, id), kind: 'rule', title, at, from: plugin }
    const meta = s(o['meta'], 200)
    const url = httpUrl(o['url'])
    const label = s(o['label'], 12)
    const tone = s(o['tone'], 16)
    const urgency = s(o['urgency'], 16)
    if (meta) it.meta = meta
    const taskId = opts.taskIds ? s(o['taskId'], 64) : undefined
    if (taskId) it.taskId = taskId
    if (url) it.url = url
    if (label) it.label = label
    if (tone) it.tone = tone
    if (urgency) it.urgency = urgency
    const actions = (Array.isArray(o['actions']) ? o['actions'] : []).map((a) => action(plugin, a)).filter((a): a is AttentionAction => a !== null)
    const seen = new Set<string>()
    const uniq = actions.filter((a) => !seen.has(a.id) && (seen.add(a.id), true)).slice(0, PLUGIN_ATTENTION_ACTIONS_MAX)
    if (uniq.length) it.actions = uniq
    for (const a of uniq) if (a.run) runs.add(a.run.slice(pluginRunId(plugin, '').length))
    const ig = o['integ'] && typeof o['integ'] === 'object' ? (o['integ'] as Record<string, unknown>) : null
    const actionId = ig ? s(ig['actionId'], 64) : undefined
    const igLabel = ig ? s(ig['label'], 12) : undefined
    if (ig && actionId && igLabel) {
      const taskId = s(ig['taskId'], 64)
      it.integ = { integrationId: plugin, actionId, label: igLabel, ...(taskId ? { taskId } : {}) }
    }
    items.push(it)
  }
  return { items, rawIds, runs, dropped }
}
