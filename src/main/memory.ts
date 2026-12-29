// ─────────────────────────────────────────────────────────────────────────────
// 长期记忆 store —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 权威状态:userData/memory.json 的 sidecar(仿 tasks.ts / butler.ts)。存两样东西:
//   ① items    —— 记住的事实/偏好(semantic 层),按作用域注入系统提示
//   ② feedback —— 她挑的事你接不接(反馈信号),回喂给每日扫描的判断提示
//
// ⚠️ **为什么必须是 sidecar**:记忆以前住在 `PersistedState.memory` 里,而那个 blob 的唯一写入
// 入口是渲染层的 `store:save`(整块覆写)。现在写记忆的人变成了**主进程**(她自己调 remember、
// 调度器记反馈),放在那里就会被渲染层的下一次覆写抹掉 —— 与 tasks/butler 用 sidecar 是同一个
// 理由。旧数据由 {@link migrateLegacy} 一次性搬过来,老数组留在盘上不动(无人再读)。
//
// 纯逻辑(挑条目、拼提示)全在 memory-view.ts,可单测;这里只负责磁盘、迁移、广播。

import { createWriter, readJson } from './store-file'
import { join } from 'path'
import { app } from 'electron'
import { broadcast as fanout } from './fanout'
import type { FeedbackEvent, MemoryDraft, MemoryItem, MemoryScope, MemoryStatus } from '../shared/memory'
import {
  MAX_FEEDBACK,
  MAX_MEMORIES,
  coerceFeedbackEvent,
  coerceMemoryItem,
  coerceScope,
  feedbackKey,
  memoryKey,
  sanitizeMemoryText
} from '../shared/memory'
import { feedbackFromOrigins, formatFeedbackHints, formatMemoryBlock, searchMemories, selectForInjection } from './memory-view'
import { loadState } from './store'
import { CH } from '../shared/api/channels'

/** sidecar 形状不兼容变更时 +1。 */
const MEMORY_VERSION = 1

interface Sidecar {
  version: number
  /** ISO —— 旧 `PersistedState.memory` 已搬过来的标记(只搬一次)。 */
  migratedAt?: string
  items: MemoryItem[]
  feedback: FeedbackEvent[]
}

/** 从 main 推给渲染层的事件(通道 'memory:event')。 */
export interface MemoryEvent {
  kind: 'change'
  items: MemoryItem[]
}

let snapshot: Sidecar | null = null
let seq = 0

function memoryPath(): string {
  return join(app.getPath('userData'), 'memory.json')
}

function nowIso(): string {
  return new Date().toISOString()
}

function newId(): string {
  return `m-${Date.now().toString(36)}-${(seq += 1)}`
}

function coerce(raw: unknown): Sidecar {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const items: MemoryItem[] = []
  if (Array.isArray(o['items'])) {
    for (const it of o['items']) {
      const m = coerceMemoryItem(it)
      if (m) items.push(m)
      if (items.length >= MAX_MEMORIES) break
    }
  }
  const feedback: FeedbackEvent[] = []
  if (Array.isArray(o['feedback'])) {
    for (const ev of o['feedback']) {
      const f = coerceFeedbackEvent(ev)
      if (f) feedback.push(f)
      if (feedback.length >= MAX_FEEDBACK) break
    }
  }
  const out: Sidecar = { version: MEMORY_VERSION, items, feedback }
  if (typeof o['migratedAt'] === 'string' && o['migratedAt']) out.migratedAt = o['migratedAt']
  return out
}

/**
 * 把旧 `PersistedState.memory`(设置→记忆里用户手打的那些)搬进来。只做一次(`migratedAt`)。
 *
 * 全部当作 `scope:'global'` / `source:'user'` / `status:'active'` —— 那些确实都是用户亲手打的、
 * 面向所有会话的偏好。刻意**不删**旧数组:改渲染层那个 blob 的形状是另一条风险,而留着它只是
 * 几行没人读的 JSON。
 */
function migrateLegacy(s: Sidecar): void {
  if (s.migratedAt) return
  s.migratedAt = nowIso()
  let legacy: Array<{ id?: unknown; text?: unknown; createdAt?: unknown }> = []
  try {
    legacy = loadState().memory as typeof legacy
  } catch {
    legacy = []
  }
  if (!Array.isArray(legacy) || legacy.length === 0) return
  const existing = new Set(s.items.map((m) => m.text))
  for (const old of legacy) {
    const text = sanitizeMemoryText(old?.text)
    if (!text || existing.has(text)) continue
    existing.add(text)
    s.items.push({
      id: newId(),
      text,
      kind: 'preference',
      scope: 'global',
      status: 'active',
      source: 'user',
      createdAt: typeof old?.createdAt === 'string' && old.createdAt ? old.createdAt : nowIso()
    })
    if (s.items.length >= MAX_MEMORIES) break
  }
}

function load(): Sidecar {
  if (snapshot) return snapshot
  snapshot = readJson(memoryPath(), coerce)
  const before = snapshot.migratedAt
  migrateLegacy(snapshot)
  if (before !== snapshot.migratedAt) persist()
  return snapshot
}

// 去抖 + 原子写(store-file.ts)。pretty:false —— 一万条时缩进白占 30% 体积(实测
// 2.33MB → 1.66MB),而那个规模下缩进本来也读不了。要人看就 `python3 -m json.tool < memory.json`。
const writer = createWriter(memoryPath, () => snapshot, { pretty: false })
function persist(): void {
  if (!snapshot) return
  writer.schedule()
}

function emitChange(): void {
  const event: MemoryEvent = { kind: 'change', items: load().items }
  fanout(CH.memory.event, event)
}

/**
 * 启动期调一次,**必须在渲染层第一次 store:save 之前**。
 *
 * 为什么这个顺序是关键:迁移的来源是 `PersistedState.memory`,而 App 现在已经不再往那个 blob
 * 里写 memory 了 —— 渲染层下一次整块覆写就会把它写成空数组。启动期(建窗口之前)先搬一次,
 * 就永远赶在那之前。晚一步就会静默丢掉用户手打过的所有记忆。
 */
export function initMemory(): void {
  load()
}

// ── 读 ───────────────────────────────────────────────────────────────────────

/** 全部记忆(含 pending / archived)—— 设置页与秘书面板的过目区都要看得见。 */
export function listMemories(): MemoryItem[] {
  return load().items
}

/** 等你过目的那些(秘书面板「她想记住的」一节)。 */
export function pendingMemories(): MemoryItem[] {
  return load().items.filter((m) => m.status === 'pending')
}

/** 关键词查生效中的记忆(`recall` 工具)。 */
export function findMemories(query: string, limit?: number): MemoryItem[] {
  return searchMemories(load().items, query, Date.now(), limit)
}

/**
 * 拼给系统提示的那一段(主对话 / 秘书会话各传自己的作用域)。空则回空串。
 * 每次建会话时调一次 —— 不要做成每回合重算,系统提示一变就废掉 prompt cache。
 */
export function memoryBlockFor(scopes: readonly MemoryScope[]): string {
  const now = Date.now()
  const items = load().items
  // 这个函数**只在建会话时被调**,所以它就是"这些记忆真被带进对话了"这个事件本身 —— 在这里
  // 盖 `usedAt` 是最准的落点(比让每个调用方记得盖靠得住)。刻意有副作用,故此注释。
  noteInjected(selectForInjection(items, scopes, now).map((m) => m.id))
  return formatMemoryBlock(items, scopes, now)
}

/** 拼给每日扫描判断提示的裁决示范。空则回空串。 */
export function feedbackHints(): string {
  return formatFeedbackHints(load().feedback)
}

/** 只看这几个来源的裁决示范(插件的 `memory.feedback`,见 {@link feedbackFromOrigins})。 */
export function feedbackHintsFor(origins: readonly string[]): string {
  return formatFeedbackHints(feedbackFromOrigins(load().feedback, origins))
}

/** 反馈事件原始列表(单测/诊断用)。 */
export function listFeedback(): FeedbackEvent[] {
  return load().feedback
}

// ── 写 ───────────────────────────────────────────────────────────────────────

/**
 * 记一条。`pending` 为真时落成待过目(不注入)。
 *
 * 去重按正文全等:她很容易在同一个话题里把同一件事记两遍(尤其"用户明说"那条路径,一句
 * 「记住」可能触发两次工具调用)。重复时返回既有那条,不新增。
 */
export function addMemory(
  draft: MemoryDraft,
  pending: boolean,
  supersedes: readonly string[] = []
): { ok: boolean; item?: MemoryItem; reason?: string; superseded?: string[] } {
  const s = load()
  const text = sanitizeMemoryText(draft?.text)
  if (!text) return { ok: false, reason: 'empty' }
  const scope = coerceScope(draft?.scope)
  // **近重复**归一(不只正文全等):「周三下午不排会」和「周三下午不排会。」是同一件事,
  // 两条一起进提示纯粹浪费名额。语义冲突判不出来 —— 那要靠 `supersedes` 显式声明。
  const key = memoryKey(text)
  const existing = s.items.find((m) => memoryKey(m.text) === key && m.scope === scope && m.status !== 'archived')
  if (existing) return { ok: true, item: existing }
  if (s.items.filter((m) => m.status !== 'archived').length >= MAX_MEMORIES) return { ok: false, reason: 'full' }
  const item = coerceMemoryItem({
    id: newId(),
    text,
    kind: draft?.kind,
    scope,
    status: pending ? 'pending' : 'active',
    source: draft?.source ?? 'butler',
    origin: draft?.origin,
    expiresAt: draft?.expiresAt,
    createdAt: nowIso()
  })
  if (!item) return { ok: false, reason: 'invalid' }
  s.items.push(item)
  // 被取代的旧记忆走**归档**而不是删除 —— 她的每个动作都要可逆(同 `forget`)。而且只有在新条目
  // 真的生效时才动它们:一条还在等你过目的猜测,不该先把已生效的事实撤掉。
  const superseded: string[] = []
  if (!pending) {
    for (const id of supersedes.slice(0, 20)) {
      const old = s.items.find((m) => m.id === id && m.status === 'active')
      if (!old || old.id === item.id) continue
      old.status = 'archived'
      superseded.push(old.text)
    }
  }
  persist()
  emitChange()
  return { ok: true, item, ...(superseded.length ? { superseded } : {}) }
}

/**
 * 给"这一批真被带进对话了"盖时间戳(名额到顶时的取舍依据之一)。
 *
 * **不广播 change** —— 每建一个会话就让所有窗口重渲染记忆列表是纯噪音;这个戳只影响下一次的
 * 取舍,界面上没有它的位置。
 */
export function noteInjected(ids: readonly string[]): void {
  if (ids.length === 0) return
  try {
    const s = load()
    const now = nowIso()
    const want = new Set(ids)
    for (const m of s.items) if (want.has(m.id)) m.usedAt = now
    persist()
  } catch {
    /* 盖戳失败顶多让取舍差一点,绝不能弄坏建会话这条路 */
  }
}

/** 标/取消「常驻」(设置→记忆)。常驻永远带进对话,不参与名额轮换。 */
export function setMemoryPinned(id: unknown, pinned: unknown): { ok: boolean } {
  const s = load()
  const m = s.items.find((x) => x.id === id)
  if (!m) return { ok: false }
  if (pinned === true) m.pinned = true
  else delete m.pinned
  persist()
  emitChange()
  return { ok: true }
}

/** 改一条记忆的状态(过目通过 → active;「忘掉」→ archived)。 */
export function setMemoryStatus(id: unknown, status: MemoryStatus): { ok: boolean } {
  const s = load()
  const m = s.items.find((x) => x.id === id)
  if (!m) return { ok: false }
  m.status = status
  persist()
  emitChange()
  return { ok: true }
}

/**
 * 彻底删掉一条。给两处用:①「不用」掉一条 pending(它从没生效过,归档只会在设置页堆垃圾)
 * ②设置页的硬删。**她自己没有这个工具** —— `forget` 走归档,保持她的动作全可逆。
 */
export function removeMemory(id: unknown): { ok: boolean } {
  const s = load()
  const before = s.items.length
  s.items = s.items.filter((m) => m.id !== id)
  if (s.items.length === before) return { ok: false }
  persist()
  emitChange()
  return { ok: true }
}

/** 编辑一条记忆的正文(设置页)。 */
export function editMemory(id: unknown, text: unknown): { ok: boolean } {
  const s = load()
  const m = s.items.find((x) => x.id === id)
  const next = sanitizeMemoryText(text)
  if (!m || !next) return { ok: false }
  m.text = next
  persist()
  emitChange()
  return { ok: true }
}

/**
 * 记一次裁决。**永不抛、永不广播** —— 它挂在 acceptProposal / completeTask 这类既有路径上,
 * 绝不能因为记账失败就把主流程弄坏;也不该为了一条学习信号让所有窗口重渲染。
 *
 * **同一件事只留最新的一条裁决**(按归一化标题)。两个原因:
 *  ① 消费端(`formatFeedbackHints`)本来就是"最近的裁决赢",这里先去重等于让那 200 格全装
 *     **不同**的事,而不是被一件事刷满;
 *  ② 重复的待办每次完成都会记一条 —— 一条「每周一交周报」能在一个季度里占掉十几格,把真正
 *     多样的信号挤出去。
 */
export function noteFeedback(
  target: FeedbackEvent['target'],
  verdict: FeedbackEvent['verdict'],
  title: string,
  origin?: string
): void {
  try {
    const s = load()
    const ev = coerceFeedbackEvent({ ts: nowIso(), target, verdict, title, origin })
    if (!ev) return
    const key = feedbackKey(ev.title)
    s.feedback = s.feedback.filter((x) => feedbackKey(x.title) !== key)
    s.feedback.unshift(ev)
    if (s.feedback.length > MAX_FEEDBACK) s.feedback.length = MAX_FEEDBACK
    persist()
  } catch {
    /* 学习信号是锦上添花,绝不能让它弄坏主流程 */
  }
}
