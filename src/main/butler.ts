/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
// ─────────────────────────────────────────────────────────────────────────────
// 秘书 store —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 秘书的权威状态:userData/butler.json 的 sidecar(仿 tasks.ts / store.ts)。MAIN-拥有,
// 不经渲染层的 selena-state.json 往返 —— 因为 proposals 由调度器/后台任务 MAIN-权威写入,
// 而渲染层会整块重写那个 blob,放一起会被覆盖。
//
// 磁盘 / 渲染层来的一切都是 UNTRUSTED,统一走 coerce()(兜底、绝不抛)。变更持久化(防抖)
// 并向所有窗口广播 'butler:event',让打开的 hub / 设置页保持实时。
//
// 「接受一条候选待办」不新造存储:直接调用 tasks 引擎的 importTasks(source.kind='butler',
// 按 externalId 幂等),把 proposal 转成正式待办 —— 保持"待裁决与清单分离"的 GTD 语义。

import { createWriter, readJson } from './store-file'
import { LEGACY_CHIP_PINS, LEGACY_CHIP_RENAMED } from './butler-legacy'
import { join } from 'path'
import { app } from 'electron'
import { broadcast as fanout } from './fanout'
import { getAgentPermissions } from './model-config'
import { migrateButlerPermsOnce, setSlotLayer, slotLayer } from './slot-bindings'
import type {
  AttentionItem,
  AttentionOptions,
  AttentionState,
  AvatarRef,
  ButlerEvent,
  ButlerPermissions,
  ButlerSnapshot,
  CalendarOptions,
  DigestSource,
  ObservabilityOptions,
  AlarmCause,
  JobState,
  OkResult,
  Profile,
  Proposal,
  ProposalDraft,
  ReplyDraft,
  ReplyDraftInput,
  ScanRecord
} from '../shared/butler'
import {
  CHIP_SLOTS,
  ATTENTION_MAX_AUTOHIDE_SEC,
  ATTENTION_MAX_IDLE_H,
  ATTENTION_MAX_LEAD,
  AVATAR_PRESETS,
  BUTLER_PERM_LEVELS,
  BUTLER_VERSION,
  DEFAULT_ATTENTION_OPTIONS,
  DEFAULT_ATTENTION_STATE,
  DEFAULT_BUTLER_PERMISSIONS,
  DEFAULT_CALENDAR_OPTIONS,
  DEFAULT_PERSONA,
  DEFAULT_PROFILE,
  DEFAULT_SCAN_HOUR,
  DEFAULT_SCAN_MIN,
  LEGACY_DEFAULT_PROFILE_NAME,
  MAX_AVATAR_LIBRARY,
  MAX_DIGEST_SOURCES,
  MAX_OBS_DOMAINS,
  OBS_SEVERITY_CHOICES,
  MAX_ALARM_CAUSES,
  DEFAULT_OBSERVABILITY,
  type GitlabOptions,
  MAX_PROFILE_NAME_LEN,
  coercePermRules
} from '../shared/butler'
import type { AddRuleResult, RuleState, ScheduleRule } from '../shared/rules'
import { MAX_RULES, coerceRule, coerceRuleStates, coerceRules, ruleKey } from '../shared/rules'
import type { OrgTask } from '../shared/tasks'
import { addTask, importTasks } from './tasks'
import { isImageId } from './images'
import { noteFeedback } from './memory'
import { CH } from '../shared/api/channels'

const MAX_PROPOSALS = 200
const MAX_TITLE_LEN = 500
/** 等你过目的回复草稿:攒不了那么多 —— 超过这个数说明她在批量起草,而这件事本来就该一条条看。 */
const MAX_REPLY_DRAFTS = 20
/** 一条 IM 消息的长度上限(IM 自己的上限远高于此;这里只是防她把一整篇文章塞进去)。 */
export const MAX_REPLY_LEN = 2000
const MAX_PERSONA_LEN = 4000
const DEDUP_TTL_MS = 30 * 24 * 3600_000 // 已裁决(接受/忽略)的候选,30 天内不再重复冒出来
const MAX_DISMISSED = 500 // 「知道了」的记忆条数上限(每条一天后自然过期,这只是护栏)

/** 快捷 chips 的记账上限(池子只有个位数条目,这是防手改文件的护栏)。 */
const MAX_CHIP_USES = 50
/** 单颗 chip 的权重上限。衰减本身就压得住(半衰期 14 天),这条只防落盘值被改成 1e308:
 *  那会让 log(w) 吃掉全部随机性,这一排从此再也不换。 */
const MAX_CHIP_WEIGHT = 1000
/** 钉住的插件 chip 最多记几颗(只有 CHIP_SLOTS 个格子,这是防手改文件的护栏)。 */
const MAX_CHIP_PINS = 20

/**
 * 磁盘持久化形状 = 对外快照 + main-内部的记忆(键 → epoch ms):
 *  - `seen`  已裁决过的候选(标题归一化键),30 天内不再重复冒出来
 */
type Sidecar = ButlerSnapshot & {
  seen: Record<string, number>
}
let snapshot: Sidecar | null = null
let seq = 0

function butlerPath(): string {
  return join(app.getPath('userData'), 'butler.json')
}

function nowIso(): string {
  return new Date().toISOString()
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(seq += 1)}`
}

function isIso(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && Number.isFinite(Date.parse(v))
}

/** 刚过去几分钟不算错:「十点的会」在十点零二分记下来是常事。 */
const PAST_TOLERANCE_MS = 10 * 60 * 1000
const FUTURE_LIMIT_MS = 365 * 24 * 60 * 60 * 1000

/**
 * 时间的**合理性**检查 —— 格式对不等于时间对。isIso 只拦得住"不是 ISO",拦不住模型真会
 * 犯的那几种错:年份打成去年、「下周三」算成了上周三、时区推反了八小时。它们会安安静静地
 * 落进清单,等用户发现时事情已经排在错的一天上了。
 *
 * 只报告、**不拦截**:一来记一件昨天该做的事是合法意图,拦了就得再给个绕过的开关,而模型
 * 撞上拦截多半会原样重试、转圈;二来待办本来就是可改的,写进去看得见,比"被悄悄丢掉"好。
 * 这条和 when-parse.ts 那句「认不出一律回 null,绝不猜」是同一个纪律的两面:不确定的时候,
 * 要让人看见,而不是替人做主。
 */
export function oddTimeNote(scheduled: unknown, deadline: unknown, now = Date.now()): string | null {
  const bad: string[] = []
  for (const [label, v] of [
    ['计划时间', scheduled],
    ['截止时间', deadline]
  ] as const) {
    if (!isIso(v)) continue
    const t = Date.parse(v)
    if (t < now - PAST_TOLERANCE_MS) bad.push(`${label} ${v} 已经过去了`)
    else if (t > now + FUTURE_LIMIT_MS) bad.push(`${label} ${v} 在一年以后`)
  }
  return bad.length ? `⚠️ ${bad.join(';')} —— 如果不是用户的本意,请跟他确认一下再改过来。` : null
}

function coerceTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const t of raw) {
    if (typeof t !== 'string') continue
    const s = t.trim().slice(0, 24)
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= 24) break
  }
  return out.length ? out : undefined
}

/** 候选待办的去重键:标题归一化(小写、折叠空白与常见中英标点)。 */
function proposalKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s。.,,、!!??;;::]+/g, ' ')
    .trim()
}

/**
 * 读回一份「键 → epoch ms」的去重记忆,顺带 GC 掉超过 TTL 的项。
 *
 * `cap > 0` 时再按时间新→旧截断(留最近的那些:它们最可能再撞上)。三份记忆共用这一个
 * 实现 —— 去重记忆的坏法都一样(读成 NaN、无限长),不该有三份各写一遍的判据。
 */
function coerceSeen(raw: unknown, cap = 0): Record<string, number> {
  const out: Record<string, number> = {}
  if (!raw || typeof raw !== 'object') return out
  const cutoff = Date.now() - DEDUP_TTL_MS
  const live: Array<[string, number]> = []
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= cutoff) live.push([k, v])
  }
  const kept = cap > 0 && live.length > cap ? live.sort((a, b) => b[1] - a[1]).slice(0, cap) : live
  for (const [k, v] of kept) out[k] = v
  return out
}

/** 登记过的日报来源(UNTRUSTED:来自设置页 / 落盘文件)。chatId 必须是 oc_ 开头。 */
function coerceDigestSources(raw: unknown): DigestSource[] {
  if (!Array.isArray(raw)) return []
  const out: DigestSource[] = []
  const seenIds = new Set<string>()
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue
    const o = s as Record<string, unknown>
    const chatId = typeof o['chatId'] === 'string' ? o['chatId'].trim() : ''
    // 只认 oc_ 开头:这个 id 会原样进外部 CLI 的 --chat-id,别让一段随手写的文字流到 argv 里。
    if (!chatId.startsWith('oc_') || seenIds.has(chatId)) continue
    seenIds.add(chatId)
    const name = typeof o['name'] === 'string' ? o['name'].trim().slice(0, 60) : ''
    const src: DigestSource = { chatId, name: name || chatId }
    if (typeof o['addedAt'] === 'string') src.addedAt = o['addedAt']
    out.push(src)
    if (out.length >= MAX_DIGEST_SOURCES) break
  }
  return out
}

/**
 * 监控的旧设置(UNTRUSTED:落盘文件)。只读不写 —— 原样留在快照里给老 iOS 包解码、给 obs 插件
 * 第一次启动时抄走(见 shared/butler 的 ObservabilityOptions)。`enabled` 缺字段落到"关"。
 */
function coerceObservability(raw: unknown): ObservabilityOptions {
  const o = (raw ?? {}) as Record<string, unknown>
  const domains: string[] = []
  if (Array.isArray(o['domains'])) {
    for (const d of o['domains']) {
      if (typeof d !== 'string') continue
      // 归一空白 + 剔控制字符。**刻意保留 `-` / `_` / `.`** —— 真实服务名里全是它们
      // (`course-generate-webapp`、`K8S_TEAM`),剔掉就永远匹配不上。
      // 也刻意**不拒**带空格的长句:这里是**子串**匹配、没有通配符,越长只会命中越少(自限),
      // 与 perm-rules 那条「别把一段说明当规则、让 `*` 命中一大片」的风险方向正好相反。
      const s = d.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40)
      if (!s || domains.includes(s)) continue
      domains.push(s)
      if (domains.length >= MAX_OBS_DOMAINS) break
    }
  }
  // 等级白名单:只认设置页给得出的那几个取值(`OBS_SEVERITY_CHOICES`,含真实存在的 `none`)——
  // 它决定「要不要把面板推开」,别让一段乱码变成一个永不命中的筛选条件(那会表现成"提醒功能没做")。
  // **字段缺失时用默认 P0/P1/P2,不是空数组**:空数组的语义是"不因为告警弹面板",那必须是用户显式选的。
  const sevRaw = o['alertSeverities']
  const alertSeverities = Array.isArray(sevRaw)
    ? sevRaw
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        // 大小写归一到选项表里的写法('p1'→'P1'、'NONE'→'none'),否则 selectAlerts 那边比不上。
        .map((x) => OBS_SEVERITY_CHOICES.find((c) => c.toLowerCase() === x.toLowerCase()) ?? '')
        .filter((x) => !!x)
        .filter((x, i, a) => a.indexOf(x) === i)
        .slice(0, OBS_SEVERITY_CHOICES.length)
    : DEFAULT_OBSERVABILITY.alertSeverities
  // ⚠️ 刻意**不读** `url`:地址只有一处真值(那台 prometheus MCP server 的配置)。旧 sidecar 里
  // 万一存过一个(短命的覆写字段),这里读不出来 = 自动作废,不用写迁移。
  return { enabled: o['enabled'] === true, domains, alertSeverities }
}

/**
 * 代码评审的旧开关(UNTRUSTED:落盘文件)。只读不写 —— 原样留在快照里给老 iOS 包解码、给代码评审插件
 * 第一次启动时抄走(见 shared/butler 的 GitlabOptions)。`enabled` 缺字段落到"关"。
 */
function coerceGitlab(raw: unknown): GitlabOptions {
  const o = (raw ?? {}) as Record<string, unknown>
  return {
    enabled: o['enabled'] === true,
    watchReviews: o['watchReviews'] !== false,
    watchMine: o['watchMine'] !== false
  }
}

/** 告警排查结论的旧存档(UNTRUSTED:落盘文件)。同上:只为老 iOS 包和 obs 插件的一次性迁移留着。 */
function coerceAlarmCauses(raw: unknown): AlarmCause[] {
  if (!Array.isArray(raw)) return []
  const out: AlarmCause[] = []
  const seen = new Set<string>()
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue
    const o = c as Record<string, unknown>
    const key = typeof o['key'] === 'string' ? o['key'].trim() : ''
    const cause = typeof o['cause'] === 'string' ? o['cause'].trim().slice(0, 600) : ''
    if (!key || !cause || seen.has(key)) continue
    seen.add(key)
    out.push({ key, cause, at: typeof o['at'] === 'string' ? o['at'] : new Date().toISOString() })
    if (out.length >= MAX_ALARM_CAUSES) break
  }
  return out
}

/** 上次扫描的记账(落盘值 UNTRUSTED;读不懂就当没有 —— 界面会显示"还没扫过")。 */
function coerceScanRecord(raw: unknown): ScanRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const at = typeof o['at'] === 'string' ? o['at'] : ''
  if (!at || !Number.isFinite(Date.parse(at))) return undefined
  const status = o['status']
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0)
  const rec: ScanRecord = {
    at,
    hours: num(o['hours']),
    status: status === 'ok' || status === 'no-lark' || status === 'lark-error' || status === 'error' ? status : 'error',
    added: num(o['added']),
    chats: num(o['chats']),
    messages: num(o['messages']),
    digests: num(o['digests']),
    readErrors: num(o['readErrors']),
    origin: o['origin'] === 'job' || o['origin'] === 'user' || o['origin'] === 'butler' ? o['origin'] : 'job'
  }
  if (typeof o['detail'] === 'string' && o['detail'].trim()) rec.detail = o['detail'].trim().slice(0, 500)
  return rec
}

/**
 * 快捷 chips 的使用记账(UNTRUSTED:落盘文件可手改)。
 *
 * 刻意**不按 TTL 过期**(所以不复用 coerceSeen):衰减是算分时按时间算的,一条三个月前的
 * 记录读回来权重接近 0 但仍然合法 —— 把它删掉和留着的效果一样,而"删掉"会让"很久以前很爱点
 * 的那颗"和"从没点过"在数据上再也分不出来。
 */
function coerceChipUses(raw: unknown): Record<string, { w: number; at: number }> {
  const out: Record<string, { w: number; at: number }> = {}
  if (!raw || typeof raw !== 'object') return out
  const rows: Array<[string, { w: number; at: number }]> = []
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || k.length > 64 || !v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    const w = o['w']
    const at = o['at']
    if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) continue
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue
    rows.push([k, { w: Math.min(w, MAX_CHIP_WEIGHT), at }])
  }
  const kept = rows.length > MAX_CHIP_USES ? rows.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CHIP_USES) : rows
  for (const [k, v] of kept) out[k] = v
  // 改过 id 的那几颗借旧 id 的记账(见 butler-legacy.ts)。新 id 已有记录时以新的为准。
  for (const [now, was] of Object.entries(LEGACY_CHIP_RENAMED)) {
    if (!out[now] && out[was]) out[now] = { ...out[was] }
  }
  return out
}

/** 插件 chip 的 key:`<插件 id>/<chip id>`(两段都同插件 / chip id 的字符集)。 */
const CHIP_PIN_KEY_RE = /^[a-z][a-z0-9-]{0,39}\/[A-Za-z0-9_-]{1,40}$/

function isChipSlot(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= CHIP_SLOTS
}

/**
 * `chipPins`。`legacy` = 这是一份升级前写下的 sidecar(读到了文件、却没有这个字段):按升级前写死的那张表补,
 * 他那排的样子不变。新装(压根没文件)是 `{}`。
 */
function coerceChipPins(raw: unknown, legacy: boolean): Record<string, number> {
  if (raw === undefined && legacy) return { ...LEGACY_CHIP_PINS }
  const out: Record<string, number> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_CHIP_PINS) break
    if (CHIP_PIN_KEY_RE.test(k) && isChipSlot(v)) out[k] = v
  }
  return out
}

/** 夹取一个整数到 [0, max],越界或非法回退到默认。 */
function clampInt(v: unknown, def: number, max: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : def
}

function coerceProposal(raw: unknown): Proposal | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = typeof o['id'] === 'string' ? o['id'] : ''
  const title = typeof o['title'] === 'string' ? o['title'].trim() : ''
  if (!id || !title) return null
  const p: Proposal = {
    id,
    title: title.slice(0, MAX_TITLE_LEN),
    source: typeof o['source'] === 'string' && o['source'].trim() ? o['source'].trim().slice(0, 40) : 'manual',
    createdAt: isIso(o['createdAt']) ? (o['createdAt'] as string) : nowIso()
  }
  if (typeof o['notes'] === 'string') p.notes = o['notes']
  if (isIso(o['scheduled'])) p.scheduled = o['scheduled'] as string
  if (isIso(o['deadline'])) p.deadline = o['deadline'] as string
  const tags = coerceTags(o['tags'])
  if (tags) p.tags = tags
  return p
}

function coerceJobs(raw: unknown): Record<string, JobState> {
  const out: Record<string, JobState> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    const state: JobState = { enabled: o['enabled'] === true }
    if (typeof o['lastRunKey'] === 'string') state.lastRunKey = o['lastRunKey']
    if (isIso(o['lastRunAt'])) state.lastRunAt = o['lastRunAt'] as string
    out[id] = state
  }
  return out
}

const AVATAR_PRESET_SET = new Set<string>(AVATAR_PRESETS)

/** 严格解析头像引用:preset 须在白名单、image 须是合法边车 id;非法回 null(调用方兜底)。 */
function parseAvatar(raw: unknown): AvatarRef | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o['kind'] === 'preset' && typeof o['id'] === 'string' && AVATAR_PRESET_SET.has(o['id'])) return { kind: 'preset', id: o['id'] }
  if (o['kind'] === 'image' && isImageId(o['id'])) return { kind: 'image', id: o['id'] }
  return null
}

/**
 * 上传过的头像列表兜底:只留合法边车 id、去重、限量。
 *
 * ⚠️ 这里**不做存在性检查**(不去 stat 那些文件)。理由:边车目录是 `app.getPath('userData')`
 * 下的,而 coerce 会在 app ready 之前被调到(readJson 那一跳)—— 更要紧的是,"文件暂时读不到"
 * 与"用户删了这张头像"在这儿长得一模一样,而前者(比如 iCloud 还没同步下来)把 id 抹掉就是
 * 永久丢失。显示层已经能优雅降级:图取不到就是空一块,而不是崩。
 */
function coerceAvatarLibrary(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const v of raw) {
    if (!isImageId(v) || out.includes(v)) continue
    out.push(v)
    if (out.length >= MAX_AVATAR_LIBRARY) break
  }
  return out
}

/** 磁盘/渲染层来的 profile 兜底(名字限长、头像非法回默认头像)。 */
function coerceProfile(raw: unknown): Profile {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const raw_name = typeof o['name'] === 'string' ? o['name'].trim() : ''
  // 空名 —— 以及旧版落盘的职位词「秘书」—— 都视同"没起过名",回默认名 Selena。
  const name = raw_name && raw_name !== LEGACY_DEFAULT_PROFILE_NAME ? raw_name.slice(0, MAX_PROFILE_NAME_LEN) : DEFAULT_PROFILE.name
  return { name, avatar: parseAvatar(o['avatar']) ?? DEFAULT_PROFILE.avatar }
}

const PERM_LEVEL_SET = new Set<string>(BUTLER_PERM_LEVELS.map((l) => l.id))

/** 磁盘/渲染层来的权限配置兜底(档位非法 → 默认档;红线缺省为开)。
 *  名单部分走 shared/perm-rules 的 `coercePermRules`(与主对话名单同一份上限与清洗规则)。 */
function coercePermissions(raw: unknown): ButlerPermissions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const level = typeof o['level'] === 'string' && PERM_LEVEL_SET.has(o['level'])
    ? (o['level'] as ButlerPermissions['level'])
    : DEFAULT_BUTLER_PERMISSIONS.level
  return { level, ...coercePermRules(o), redlines: o['redlines'] !== false }
}

/** 会议自动计时开关的兜底。**缺省 = 开**(与 DEFAULT_CALENDAR_OPTIONS 一致):老 sidecar 里
 *  压根没有这个字段,把"没写"读成"关"就等于功能上线即静默失效。只有显式 false 才算关。 */
function coerceCalendarOptions(raw: unknown): CalendarOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    autoClockIn: o['autoClockIn'] !== false,
    autoComplete: o['autoComplete'] !== false
  }
}

/** 主动提醒的阈值兜底。开关**缺省 = 开**(同 calendar:把"没写"读成"关"等于上线即静默失效)。 */
function coerceAttentionOptions(raw: unknown): AttentionOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    autoOpen: o['autoOpen'] !== false,
    meetingLeadMin: clampInt(o['meetingLeadMin'], DEFAULT_ATTENTION_OPTIONS.meetingLeadMin, ATTENTION_MAX_LEAD),
    taskLeadMin: clampInt(o['taskLeadMin'], DEFAULT_ATTENTION_OPTIONS.taskLeadMin, ATTENTION_MAX_LEAD),
    larkStaleMin: clampInt(o['larkStaleMin'], DEFAULT_ATTENTION_OPTIONS.larkStaleMin, ATTENTION_MAX_LEAD),
    // ⚠️ 自己的上限(小时,不是分钟)。0 是**合法值** —— 用户显式关掉这一类,所以 clampInt
    // 的"非法回默认"必须放行 0(它是 `v >= 0`,已经对了;别改成 `v > 0`)。
    localIdleHours: clampInt(o['localIdleHours'], DEFAULT_ATTENTION_OPTIONS.localIdleHours, ATTENTION_MAX_IDLE_H),
    // 单位是**秒**(自弹的抽屉多久自己收起),0 = 不自动收,同样是合法值。
    autoHideSec: clampInt(o['autoHideSec'], DEFAULT_ATTENTION_OPTIONS.autoHideSec, ATTENTION_MAX_AUTOHIDE_SEC)
  }
}

/** 「知道了 / 稍后提醒 / 静音 / 回应过了」的记忆兜底(顺带丢掉过期项 —— 它会随日程与消息无限长大)。 */
function coerceAttentionState(raw: unknown): AttentionState {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const now = Date.now()
  // `dismissed` 和 `acked` 同形同命(见 shared/butler.ts 的 AttentionState)—— 同一套 coerce,
  // 同一个上限。两张表分开计数:一张满了不该把另一张也顶掉。
  const table = (key: string): Record<string, string> => {
    const src = (o[key] && typeof o[key] === 'object' ? o[key] : {}) as Record<string, unknown>
    const out: Record<string, string> = {}
    for (const [id, until] of Object.entries(src)) {
      if (!isIso(until)) continue
      if (Date.parse(until) <= now) continue
      out[id] = until
      if (Object.keys(out).length >= MAX_DISMISSED) break
    }
    return out
  }
  const out: AttentionState = { dismissed: table('dismissed') }
  const acked = table('acked')
  if (Object.keys(acked).length > 0) out.acked = acked
  if (isIso(o['mutedUntil']) && Date.parse(o['mutedUntil'] as string) > now) out.mutedUntil = o['mutedUntil'] as string
  return out
}

/** 一条回复草稿。id + 回复目标 + 正文缺一不可 —— 少了目标它就发不出去,留着只会占位。 */
function coerceReplyDraft(raw: unknown): ReplyDraft | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const str = (k: string): string => (typeof o[k] === 'string' ? (o[k] as string) : '')
  const id = str('id')
  const messageId = str('messageId')
  const text = str('text').trim()
  if (!id || !validDraftRef(messageId) || !text) return null
  const d: ReplyDraft = {
    id,
    chatId: str('chatId').slice(0, 100),
    messageId: messageId.slice(0, 100),
    chatName: str('chatName').slice(0, 100),
    quote: str('quote').slice(0, 300),
    text: text.slice(0, MAX_REPLY_LEN),
    createdAt: isIso(o['createdAt']) ? (o['createdAt'] as string) : nowIso()
  }
  if (isIso(o['answeredAt'])) d.answeredAt = o['answeredAt'] as string
  const owner = str('owner')
  if (owner) d.owner = owner.slice(0, 100)
  return d
}

/** 草稿回复目标的形状:非空、不带空白、最长 100(具体格式由起草方自己校验)。 */
function validDraftRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 100 && !/\s/.test(ref)
}

function coerce(raw: unknown): Sidecar {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const proposals: Proposal[] = []
  if (Array.isArray(o['proposals'])) {
    for (const p of o['proposals']) {
      const cp = coerceProposal(p)
      if (cp) proposals.push(cp)
      if (proposals.length >= MAX_PROPOSALS) break
    }
  }
  const replyDrafts: ReplyDraft[] = []
  if (Array.isArray(o['replyDrafts'])) {
    for (const d of o['replyDrafts']) {
      const cd = coerceReplyDraft(d)
      if (cd) replyDrafts.push(cd)
      if (replyDrafts.length >= MAX_REPLY_DRAFTS) break
    }
  }
  const lastScan = coerceScanRecord(o['lastScan'])
  const profile = coerceProfile(o['profile'])
  const avatarLibrary = coerceAvatarLibrary(o['avatarLibrary'])
  // 迁移:这个字段之前不存在,那时"上传的头像"只活在 profile.avatar 里(而且只能有一张)。
  // 把它补进库,否则老用户一升级就看不见自己那张图是可选项之一(界面上它会变成"库里没有,
  // 却被选中"的怪状态)。补在队尾 —— 它是他最后一次挑的那张,而这一排按上传顺序排。
  if (profile.avatar.kind === 'image' && !avatarLibrary.includes(profile.avatar.id)) {
    // 满了就让位给它(顶掉队首那张最旧的)—— 它是**正在用的**那张,一定得进得来。
    if (avatarLibrary.length >= MAX_AVATAR_LIBRARY) avatarLibrary.shift()
    avatarLibrary.push(profile.avatar.id)
  }
  return {
    version: BUTLER_VERSION,
    profile,
    avatarLibrary,
    persona: typeof o['persona'] === 'string' ? o['persona'].slice(0, MAX_PERSONA_LEN) : DEFAULT_PERSONA,
    permissions: coercePermissions(o['permissions']),
    jobs: coerceJobs(o['jobs']),
    proposals,
    replyDrafts,
    scanHour: clampInt(o['scanHour'], DEFAULT_SCAN_HOUR, 23),
    scanMin: clampInt(o['scanMin'], DEFAULT_SCAN_MIN, 59),
    digestSources: coerceDigestSources(o['digestSources']),
    observability: coerceObservability(o['observability']),
    gitlab: coerceGitlab(o['gitlab']),
    alarmCauses: coerceAlarmCauses(o['alarmCauses']),
    ...(lastScan ? { lastScan } : {}),
    calendar: coerceCalendarOptions(o['calendar']),
    attention: coerceAttentionOptions(o['attention']),
    attentionState: coerceAttentionState(o['attentionState']),
    seen: coerceSeen(o['seen']),
    chipUses: coerceChipUses(o['chipUses']),
    chipPins: coerceChipPins(o['chipPins'], raw !== null && typeof raw === 'object'),
    // 纯追加字段,所以 BUTLER_VERSION **不用 +1**:老 sidecar 里没有它们,读回来就是"没有规矩"
    // (同 chipUses / alertSeverities 那两次加法)。coerce 住在 shared/rules.ts —— 磁盘、IPC、
    // MCP 工具入参三条路共用一份。
    rules: coerceRules(o['rules']),
    ruleStates: coerceRuleStates(o['ruleStates'])
  }
}

function load(): Sidecar {
  if (snapshot) return snapshot
  snapshot = readJson(butlerPath(), coerce)
  // 一次性迁移(§6.5.2「两个特例变成两行数据」):老 sidecar 里的 allow/deny 搬进
  // bySlot.butler.permissions,只在那张表还不存在时跑一次(见 migrateButlerPermsOnce 的 gate)。
  // level/redlines 留在这份 sidecar 里不动 —— 只有 allow/deny 这半份换了地方。
  migrateButlerPermsOnce(snapshot.permissions.allow, snapshot.permissions.deny)
  return snapshot
}

// 去抖 + 原子写(store-file.ts)。
const writer = createWriter(butlerPath, () => snapshot)
function persist(): void {
  if (!snapshot) return
  writer.schedule()
}

function broadcast(event: ButlerEvent): void {
  fanout(CH.butler.event, event)
}

function emitChange(): void {
  broadcast({ kind: 'change', snapshot: getSnapshot() })
}

/** `markJobRan` 专用的增量广播——理由见 shared/butler.ts 的 `ButlerEvent['job-ran']`。 */
function emitJobRan(jobId: string, state: JobState): void {
  broadcast({ kind: 'job-ran', jobId, state })
}

// ── public API (called by butler-ipc.ts / butler-jobs.ts / butler-tools.ts) ───

/**
 * 把 sidecar 里那半(level/redlines)和 `bySlot.butler.permissions` 里那半(allow/deny,
 * 这一层自己存的、未并集的原始值)拼成一份完整快照给 UI/IPC 用 —— **不**写回 `s` 本身,
 * `s.permissions.allow/deny` 按设计永远是 `[]`(见 {@link setPermissions} 的注释),
 * 这里只是读的时候把两处拼回去,不改动持久化的那半。
 */
function withOwnPermissions(s: Sidecar): ButlerSnapshot {
  const own = slotLayer('butler')?.permissions
  return { ...s, permissions: { ...s.permissions, allow: own?.allow ?? [], deny: own?.deny ?? [] } }
}

export function getSnapshot(): ButlerSnapshot {
  return withOwnPermissions(load())
}

/** Save the secretary persona (settings). Returns the whole snapshot. */
export function setPersona(persona: unknown): ButlerSnapshot {
  const s = load()
  s.persona = (typeof persona === 'string' ? persona : '').slice(0, MAX_PERSONA_LEN)
  persist()
  emitChange()
  return s
}

/**
 * Save the secretary's name + avatar (settings). UNTRUSTED → merged into the current
 * profile so a partial update (only name, or only avatar) never clobbers the other;
 * invalid/absent fields keep their current value. Returns the whole snapshot.
 */
export function setProfile(name: unknown, avatar: unknown): ButlerSnapshot {
  const s = load()
  const cur = s.profile
  const nextName = typeof name === 'string' && name.trim() ? name.trim().slice(0, MAX_PROFILE_NAME_LEN) : cur.name
  s.profile = { name: nextName, avatar: parseAvatar(avatar) ?? cur.avatar }
  persist()
  emitChange()
  return s
}

/**
 * 刚上传的一张头像:**追加到队尾** + 立刻选中它。
 *
 * ⚠️ 顺序刻意与 proposals / replyDrafts 那些"最新在前"的列表**相反**。那些是收件箱:你只看最上面
 * 几条,旧的沉下去正好。这一排是**选择器**:磁贴的位置就是它的身份("第 3 格是我那张猫"),
 * 新的插到最前会把整排往右推一格,于是每上传一次,你记住的每一格都换了人。
 *
 * **入库与选中是同一次写**,刻意不拆成"渲染层先拿到 id、再调 setProfile":拆开的话中间那一瞬
 * 这张图在落盘状态里没有任何引用,而 gc 的判据正是"没人引用就删" —— 那一瞬里退出应用,
 * 图就没了。同理它也不能只写 profile.avatar:那才是原来"只能有一张"的根源。
 *
 * 满了顶掉**最旧的**(队首),但**永不顶掉当前在用的那张**(它一定在库里 —— 见 coerce 的迁移),
 * 那时顺位顶掉它后面最旧的一张。被顶掉的那张,其边车文件在下次启动的 gc 里才真正删除
 * (见 removeAvatarImage 的注释)。
 */
export function addAvatarImage(id: unknown): ButlerSnapshot {
  const s = load()
  if (!isImageId(id)) return s
  const inUse = s.profile.avatar.kind === 'image' ? s.profile.avatar.id : null
  // 同一张图再上传一次(内容寻址 → 同一个 id)只是把它挪到队尾,不会多出一格。
  const lib = [...s.avatarLibrary.filter((x) => x !== id), id]
  if (lib.length > MAX_AVATAR_LIBRARY) {
    // 最多只会超一格,所以顶掉一张就够:从队首起第一个不是"正在用的"那张。
    const drop = lib.find((x) => x !== inUse)
    s.avatarLibrary = lib.filter((x) => x !== drop)
  } else {
    s.avatarLibrary = lib
  }
  s.profile = { ...s.profile, avatar: { kind: 'image', id } }
  persist()
  emitChange()
  return s
}

/**
 * 叉掉一张上传过的头像。正在用的那张被删掉时回落到默认预设头像。
 *
 * ⚠️ **不在这里 unlink 边车文件**,交给下次启动的 `gcImages`。因为这些文件是**内容寻址**的:
 * 同一张图如果也被粘进过某段对话,它们共用同一个文件 —— 在这儿删掉就把那条聊天记录里的图
 * 一起弄没了。gc 走的是"整份落盘状态里还有没有人引用它",那才是安全的判据。
 * 代价是磁盘上多留几 KB 到下次重启,值得。
 */
export function removeAvatarImage(id: unknown): ButlerSnapshot {
  const s = load()
  if (typeof id !== 'string' || !s.avatarLibrary.includes(id)) return s
  s.avatarLibrary = s.avatarLibrary.filter((x) => x !== id)
  if (s.profile.avatar.kind === 'image' && s.profile.avatar.id === id) {
    s.profile = { ...s.profile, avatar: DEFAULT_PROFILE.avatar }
  }
  persist()
  emitChange()
  return s
}

/**
 * 秘书当前的权限配置。**每次工具调用都读一次**(butler-session 的 canUseTool),所以在设置里
 * 改档位对正在进行的对话立即生效,不必重开抽屉。
 *
 * ⚠️ 设计文档 §6.5.2「两个特例变成两行数据」之后,`allow`/`deny` 不再是这份
 * sidecar 自己的字段 —— 换成 `bySlot.butler.permissions` ⊕ 全局(主对话)那副名单的并集
 * (`main/model-config.ts` 的 `getAgentPermissions({slot:'butler'})`,同一条链路径见
 * `shared/settings-bindings.ts` 的 `resolveSlot`)。`level`/`redlines` 是秘书特有的概念
 * (档位/红线开关),不在这条通用链的语义里,继续留在这份 sidecar 自己那半。
 *
 * ⚠️ **这是一次真实的行为变化,已经过用户确认**:主对话「额外放行」名单里的规则,现在也会
 * 对秘书生效(哪怕她当前档位是「只看不动」)——因为 `decideButlerTool` 里 allow 名单是绕过
 * 档位直接放行的。deny 名单不受影响(仍然只会更严)。
 */
export function getPermissions(): ButlerPermissions {
  const s = load()
  const perm = getAgentPermissions({ slot: 'butler' })
  return { level: s.permissions.level, redlines: s.permissions.redlines, allow: perm.allow, deny: perm.deny }
}

/**
 * 保存秘书权限(设置→秘书)。UNTRUSTED → 全量 coerce。`level`/`redlines` 存进这份 sidecar;
 * `allow`/`deny` 存进 `bySlot.butler.permissions`(见 {@link getPermissions} 的 ⚠️)。
 * 返回的快照里 `permissions.allow/deny` 是**这一层自己**存的那半(不是并集后的生效值,
 * 那要调 {@link getPermissions})——同 `HarnessCard` 的"节点层覆盖"编辑框只显示自己填的那格。
 */
export function setPermissions(raw: unknown): ButlerSnapshot {
  const s = load()
  const next = coercePermissions(raw)
  s.permissions = { level: next.level, redlines: next.redlines, allow: [], deny: [] }
  setSlotLayer('butler', { ...slotLayer('butler'), permissions: { allow: next.allow, deny: next.deny } })
  persist()
  emitChange()
  return getSnapshot()
}

/** Read a job's persisted state (defaults to enabled:true so new jobs are on by default). */
export function getJobState(jobId: string): JobState {
  const s = load()
  return s.jobs[jobId] ?? { enabled: true }
}

/** Enable/disable a background job (settings). */
export function setJobEnabled(jobId: unknown, enabled: unknown): ButlerSnapshot {
  const s = load()
  if (typeof jobId === 'string' && jobId) {
    const prev = s.jobs[jobId] ?? { enabled: true }
    s.jobs[jobId] = { ...prev, enabled: enabled === true }
    persist()
    emitChange()
  }
  return s
}

/** Record that a job ran (its "period key" for dedupe + the timestamp). */
export function markJobRan(jobId: string, runKey: string): void {
  const s = load()
  const prev = s.jobs[jobId] ?? { enabled: true }
  const next: JobState = { ...prev, lastRunKey: runKey, lastRunAt: nowIso() }
  s.jobs[jobId] = next
  persist()
  emitJobRan(jobId, next)
}

// ── 常驻规矩(到点/到条件就自己发生的那些;判定在 rules-plan.ts,驱动在 butler-rules.ts)──

/** 全部规矩(含关着的)。求值方自己按 `enabled` 过滤 —— 设置页要把关着的也列出来。 */
export function getRules(): ScheduleRule[] {
  return load().rules
}

/**
 * 立一条规矩,**或者改一条已有的**。`input` 是 UNTRUSTED(渲染层 / MCP 工具)。
 *
 * 身份按 `ruleKey`(trigger + window + action.kind —— 只看结构不看文案),同 `addProposal` /
 * `addMemory` 的去重思路。真实场景是用户下周又说一遍同一件事,或她一个回合里调了两次工具。
 *
 * ⚠️ 撞上既有那条时**不是原样退回,而是按可变字段更新**(见 {@link AddRuleResult} 的注释)。
 * 早一版直接 `return { rule: hit, created: false }`,于是"把间隔从 30 分钟改成两小时"这个意图
 * 根本无法表达 —— `ruleKey` 不含 `cooldownMin`,她重立必然撞上;而 `stop_watch` 只置
 * `enabled:false`、规矩仍在表里照样撞,所以"关掉再重立"也是死路。
 *
 * 哪些字段可变、哪些一律保留,见下面逐行。**`RuleState` 的记账(fires / lastFiredAt /
 * lastFireKey)一个都不动** —— 触发次数是设置页上唯一的"它到底在不在工作"的证据,改个节流就把
 * 它抹掉等于每次调参都清零那个证据;而 `lastFiredAt` 留着正好让新的冷却从上次触发算起。
 */
export function addRule(input: unknown): AddRuleResult | null {
  const s = load()
  const draft = coerceRule({ ...(input && typeof input === 'object' ? input : {}), id: newId('rl'), createdAt: nowIso() })
  if (!draft) return null
  const key = ruleKey(draft)
  const hit = s.rules.find((r) => ruleKey(r) === key)

  if (hit) {
    const changes: string[] = []
    // id / createdAt 一律保留:还是同一条规矩。
    const next: ScheduleRule = { ...hit }

    if (draft.cooldownMin !== hit.cooldownMin) {
      changes.push(`间隔 ${hit.cooldownMin} 分钟 → ${draft.cooldownMin} 分钟`)
      next.cooldownMin = draft.cooldownMin
    }
    // 提醒的话换了(title/meta/body/ask)。`action.kind` 变了压根撞不上 —— 它在 ruleKey 里。
    if (JSON.stringify(draft.action) !== JSON.stringify(hit.action)) {
      changes.push('提醒的话换了')
      next.action = draft.action
    }
    // `text` 只是给人看的那一句,换个措辞不算"改了规矩" —— 更新但**不进 changes**
    // (否则她每次重复同一件事都会念一句"我改了",而用户看不出改了什么)。
    if (draft.text !== hit.text) next.text = draft.text
    // 出处跟着最近一次说的走(同理不进 changes)。
    if (draft.origin) next.origin = draft.origin

    // ⚠️ 只有**用户明说要盯**才重新启用。她自己 `inferred` 的绝不能自动打开 —— 那是过目闸
    //    (见 shared/rules.ts 里 `enabled` 的注释):用户关掉过的东西,不该被她推断一次就复活。
    //    这一条同时修掉「关掉再重立是死路」。
    if (draft.source === 'user') {
      if (!hit.enabled) {
        changes.push('重新启用')
        next.enabled = true
      }
      // source 只**升级**不降级(同 MemorySource 那条纪律:它记的是"这条内容是谁的判断")。
      // 用户明说要盯之后,它就不再是"她猜的"了。
      next.source = 'user'
    }

    if (changes.length === 0 && next.text === hit.text && next.origin === hit.origin) {
      // 一字未动 —— **不写盘不广播**(同 noteRuleFireKey:界面上什么都没变,广播整份快照只是白噪音)。
      return { rule: hit, created: false, updated: false, changes: [] }
    }
    s.rules = s.rules.map((r) => (r.id === hit.id ? next : r))
    persist()
    emitChange()
    // `changes` 为空但落了盘 = 只换了措辞/出处 → 对她来说仍然是"没有变化"(没什么可念的)。
    return { rule: next, created: false, updated: changes.length > 0, changes }
  }

  if (s.rules.length >= MAX_RULES) return null
  s.rules = [...s.rules, draft]
  persist()
  emitChange()
  return { rule: draft, created: true, updated: false, changes: [] }
}

/** 开关一条规矩(设置页的勾选框 / 她的 `stop_watch`)。关着 = 完全不参与求值。 */
export function setRuleEnabled(id: unknown, enabled: unknown): ButlerSnapshot {
  const s = load()
  if (typeof id === 'string' && id) {
    const idx = s.rules.findIndex((r) => r.id === id)
    if (idx >= 0) {
      s.rules = s.rules.map((r, i) => (i === idx ? { ...r, enabled: enabled === true } : r))
      persist()
      emitChange()
    }
  }
  return s
}

/**
 * 删一条规矩(设置页的 ✕)。
 *
 * 刻意是**硬删**而不是像 `forget` 那样归档:规矩是**配置**不是历史 —— 一条留着的死规矩只会让
 * 那张表越读越难懂。她自己只能「关掉」(`stop_watch`),硬删只有用户点得到,所以不可逆是安全的。
 * 记账一起清掉,免得 id 复用时(不会发生,但)读到上一条的触发次数。
 */
export function removeRule(id: unknown): OkResult {
  const s = load()
  if (typeof id !== 'string' || !id) return { ok: false }
  const next = s.rules.filter((r) => r.id !== id)
  if (next.length === s.rules.length) return { ok: false }
  s.rules = next
  if (s.ruleStates[id]) {
    const { [id]: _gone, ...rest } = s.ruleStates
    s.ruleStates = rest
  }
  persist()
  emitChange()
  return { ok: true }
}

export function getRuleState(id: string): RuleState {
  return load().ruleStates[id] ?? {}
}

/**
 * 记一次真触发(去重键 + 时刻 + 计数)。照 {@link markJobRan} 写。
 *
 * 触发是**稀疏事件**(一天几次),所以这儿写盘 + 广播不心疼 —— 而"驻留攒了多久"和"上次为什么
 * 没响"每分钟都在变,那两个刻意只放内存(见 butler-rules.ts)。
 */
export function markRuleFired(id: string, fireKey?: string): void {
  const s = load()
  const prev = s.ruleStates[id] ?? {}
  s.ruleStates = {
    ...s.ruleStates,
    [id]: { ...prev, ...(fireKey ? { lastFireKey: fireKey } : {}), lastFiredAt: nowIso(), fires: (prev.fires ?? 0) + 1 }
  }
  persist()
  emitChange()
}

/**
 * 只写去重键,**不算一次触发**。
 *
 * 唯一的用处:`'at'` 型规矩错过太久(见 AT_CATCHUP_MIN)时"今天作罢" —— 不写这个键它会挂在那里,
 * 当天任意时刻突然冒出来;而走 {@link markRuleFired} 又会谎报一次触发次数,把设置页那行唯一的
 * 可见证据弄脏。
 */
export function noteRuleFireKey(id: string, fireKey: string): void {
  const s = load()
  const prev = s.ruleStates[id] ?? {}
  if (prev.lastFireKey === fireKey) return
  s.ruleStates = { ...s.ruleStates, [id]: { ...prev, lastFireKey: fireKey } }
  persist()
  // ⚠️ 刻意**不** emitChange():这一下界面上什么都没变(没触发、次数没动),广播整份快照
  //    只是白噪音。下次真有变化时自然会带上它。
}

/**
 * 记一次「简报那排快捷 chip 被点了」——抽哪几颗按这份记账算(renderer/butler-chips.ts)。
 *
 * 权重的累加与衰减刻意留在渲染层那个纯函数里(`noteUse`),这里只落盘:算法要单测,而单测
 * 不该为了跑它去装一个 Electron。**故意不 emitChange()** —— 广播会让抽屉重取快照、这一排
 * 当场重算;而"点完手边这排就跳一下"正是这次改造要避免的(见 butler-chips.ts 文件头②)。
 * 下一次打开抽屉自会读到新值。
 */
export function noteChipUse(id: unknown, weight: unknown, at: unknown): void {
  if (typeof id !== 'string' || !id || id.length > 64) return
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) return
  const when = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : Date.now()
  const s = load()
  const uses = s.chipUses ?? (s.chipUses = {})
  uses[id] = { w: Math.min(weight, MAX_CHIP_WEIGHT), at: when }
  // 池子只有个位数条目,超了就是文件被手改过 —— 留最近点过的那些(最可能再撞上)。
  const ids = Object.keys(uses)
  if (ids.length > MAX_CHIP_USES) {
    for (const k of ids.sort((a, b) => uses[b].at - uses[a].at).slice(MAX_CHIP_USES)) delete uses[k]
  }
  persist()
}

/**
 * 把一颗插件 chip 钉在第 `slot` 格(1 起),`slot` 为 null = 不钉了(回抽样池)。设置 → 秘书「快捷按钮」用;
 * 插件那边的 `suggestSlot` 只是建议,真正生效的只有这里写下的(见 `ButlerSnapshot.chipPins`)。
 *
 * 同一格只留一颗:钉到一个已经有人的格子,原来那颗让出来(回抽样池),免得两颗抢一格、谁赢看池子顺序。
 * 要广播:设置页和抽屉都靠快照拿这份表,改完下一次抽样就该按新的来。`key` / `slot` 是 UNTRUSTED(渲染层)。
 */
export function setChipPin(key: unknown, slot: unknown): ButlerSnapshot {
  const s = load()
  if (typeof key !== 'string' || !CHIP_PIN_KEY_RE.test(key)) return s
  if (slot !== null && !isChipSlot(slot)) return s
  const pins = { ...(s.chipPins ?? {}) }
  if (slot === null) {
    if (!(key in pins)) return s
    delete pins[key]
  } else {
    if (pins[key] === slot) return s
    for (const [k, v] of Object.entries(pins)) if (v === slot && k !== key) delete pins[k]
    if (!(key in pins) && Object.keys(pins).length >= MAX_CHIP_PINS) return s
    pins[key] = slot
  }
  s.chipPins = pins
  persist()
  emitChange()
  return s
}

/** Add a candidate todo to the inbox. `input` is UNTRUSTED (renderer / MCP tool). */
export function addProposal(input: unknown, defaultSource = 'manual'): Proposal {
  const s = load()
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const title = typeof o['title'] === 'string' ? o['title'].trim() : ''
  const p: Proposal = {
    id: newId('p'),
    title: (title || '未命名待办').slice(0, MAX_TITLE_LEN),
    source: typeof o['source'] === 'string' && o['source'].trim() ? o['source'].trim().slice(0, 40) : defaultSource,
    createdAt: nowIso()
  }
  if (typeof o['notes'] === 'string') p.notes = o['notes']
  if (isIso(o['scheduled'])) p.scheduled = o['scheduled'] as string
  if (isIso(o['deadline'])) p.deadline = o['deadline'] as string
  const tags = coerceTags(o['tags'])
  if (tags) p.tags = tags
  // 去重:待裁决里已有同一件事(标题归一化相同)就不再重复添加,返回既有那条。
  const existing = s.proposals.find((x) => proposalKey(x.title) === proposalKey(p.title))
  if (existing) return existing
  s.proposals.unshift(p)
  if (s.proposals.length > MAX_PROPOSALS) s.proposals.length = MAX_PROPOSALS
  persist()
  emitChange()
  return p
}

/**
 * Bulk-add proposals (used by the daily scan). Returns the proposals **actually added**
 * (empty array = everything was a duplicate).
 *
 * 去重两道:① 已在「待裁决」里的同一件事跳过;② 近 30 天内已被接受/忽略过的跳过
 * (`seen` 记忆)——避免每天扫重叠的 24h 窗口时把同一条待办反复堆进来。
 *
 * 返回的是对象而不是条数:秘书在对话里扫完要**逐条报出并按 id 接受**(插件的消息扫描工具),
 * 只给个数字她就得再查一遍待裁决、还分不清哪几条是这次新来的。
 */
export function addProposals(drafts: ProposalDraft[], source: string): Proposal[] {
  const s = load()
  const now = Date.now()
  const pending = new Set(s.proposals.map((p) => proposalKey(p.title)))
  const added: Proposal[] = []
  for (const d of drafts) {
    const title = d && typeof d.title === 'string' ? d.title.trim() : ''
    if (!title) continue
    const key = proposalKey(title)
    if (!key || pending.has(key)) continue
    if (s.seen[key] && now - s.seen[key] < DEDUP_TTL_MS) continue
    const p: Proposal = {
      id: newId('p'),
      title: title.slice(0, MAX_TITLE_LEN),
      source: source.trim().slice(0, 40) || 'butler-scan',
      createdAt: nowIso()
    }
    if (typeof d.notes === 'string' && d.notes) p.notes = d.notes
    if (isIso(d.scheduled)) p.scheduled = d.scheduled
    if (isIso(d.deadline)) p.deadline = d.deadline
    const tags = coerceTags(d.tags)
    if (tags) p.tags = tags
    s.proposals.unshift(p)
    pending.add(key)
    added.push(p)
  }
  if (added.length > 0) {
    if (s.proposals.length > MAX_PROPOSALS) s.proposals.length = MAX_PROPOSALS
    persist()
    emitChange()
  }
  return added
}

// ── 等你过目的 IM 回复草稿 ────────────────────────────────────────────────────
//
// 秘书**只能写到这里为止**。真正的发送在 butler-ipc 的 `butler:send-reply`,由用户点按钮触发
// —— 她没有发消息的工具,所以任何权限档、任何提示注入都变不出一次发送(见 shared/butler.ts
// 的 ReplyDraft 注释:IM 消息是以**用户本人身份**发出去的,同事看到的就是他在说话)。

/**
 * 起草一条回复。同一起草方对同一条消息重复起草 → **覆盖**那一条,而不是攒出两份草稿让人挑。
 * `owner`:插件 id(`ctx.drafts.add`);核心内置路径不传。回复目标的具体格式由起草方自己先校验。
 */
export function addReplyDraft(input: ReplyDraftInput, owner?: string): { ok: boolean; draft?: ReplyDraft; reason?: string } {
  const messageId = typeof input?.messageId === 'string' ? input.messageId.trim() : ''
  const text = typeof input?.text === 'string' ? input.text.trim() : ''
  if (!validDraftRef(messageId)) return { ok: false, reason: '要回复哪条消息说不清(目标 id 要非空、不带空白、最长 100)。' }
  if (!text) return { ok: false, reason: '草稿是空的。' }
  const s = load()
  const draft: ReplyDraft = {
    id: newId('r'),
    chatId: typeof input.chatId === 'string' ? input.chatId.slice(0, 100) : '',
    messageId: messageId.slice(0, 100),
    chatName: typeof input.chatName === 'string' ? input.chatName.slice(0, 100) : '',
    quote: typeof input.quote === 'string' ? input.quote.slice(0, 300) : '',
    text: text.slice(0, MAX_REPLY_LEN),
    createdAt: nowIso(),
    ...(owner ? { owner } : {})
  }
  s.replyDrafts = [draft, ...s.replyDrafts.filter((d) => d.messageId !== draft.messageId || d.owner !== draft.owner)]
  if (s.replyDrafts.length > MAX_REPLY_DRAFTS) s.replyDrafts.length = MAX_REPLY_DRAFTS
  persist()
  emitChange()
  return { ok: true, draft }
}

export function getReplyDraft(id: unknown): ReplyDraft | null {
  return load().replyDrafts.find((d) => d.id === id) ?? null
}

/** 面板里现在还有哪些草稿(她的 `list_reply_drafts` 与每回合前缀都读这一份)。 */
export function listReplyDrafts(): ReplyDraft[] {
  return load().replyDrafts
}

/**
 * 标上「你好像已经自己在 IM 里回过这条了」(见 `ReplyDraft.answeredAt`)。
 *
 * 只**盖**不撤:判据是"你在那条消息之后在这个会话里说过话",这件事不会变回没发生过;而 IM 的
 * 取数窗口会往前滚,过一会儿就判不了了 —— 那时"判不了"绝不能被当成"其实没回过"(本仓在
 * 「读不到 ≠ 没有」上已经栽过三次)。已经标过的跳过,免得每 5 分钟白写一次盘 + 白广播一次。
 *
 * 返回真正新标上的条数(调用方据此决定要不要落盘/记日志)。
 */
export function markDraftsAnswered(ids: string[], at = nowIso()): number {
  const s = load()
  let n = 0
  for (const d of s.replyDrafts) {
    if (!ids.includes(d.id) || d.answeredAt) continue
    d.answeredAt = at
    n += 1
  }
  if (n > 0) {
    persist()
    emitChange()
  }
  return n
}

/**
 * 草稿是怎么离开面板的。**必填** —— `removeReplyDraft` 自己分不出来,而这两件事对她说出来的话
 * 影响完全不同:「已经发出去了」和「他没发就丢掉了」说反,就是另一种谎报。
 */
export type DraftGoneReason = 'sent' | 'discarded'

/** 一条「面板动态」:草稿离开面板这件事,等着在她下一回合开头告诉她(见 butler-session)。 */
export interface DraftEcho {
  verb: DraftGoneReason
  chatName: string
  /** 发出去的那版正文(用户改过就是改后的),或被丢掉的那份草稿。 */
  text: string
}

/**
 * 待告知的面板动态。**进程内,不落盘** —— 消费者是那一段秘书对话,而它本来也活不过重启
 * (重启后她连自己起草过什么都不记得了,一条"已经发出去了"的回声反而突兀)。
 */
let draftEchoes: DraftEcho[] = []
const MAX_DRAFT_ECHOES = 8

/**
 * 取走并清空面板动态(每回合开头调一次)。
 *
 * ⚠️ 取走即消耗:那一轮若因为异常没发出去,这条回声就丢了(best-effort)。可接受 —— 兜底是
 * 「还有 N 条等他过目」那行本身就是权威的当前状态,以及她随时能用 list_reply_drafts 现查。
 */
export function takeDraftEchoes(): DraftEcho[] {
  const out = draftEchoes
  draftEchoes = []
  return out
}

/**
 * 丢弃一条草稿(用户点「不发了」,或发送成功后清理)。
 *
 * ⚠️ `reason` 必填,而且顺手记一条**面板动态** —— 这是修一个真 bug 的:草稿的状态会被用户改掉
 * (点发送 / 丢掉),而她上下文里那句"我起草了一条"永远不会更新,于是她把"我做过这个动作"当成
 * "现在还是这个状态",几个回合后照旧说「我给他起草的回复还在面板里没发」。用户已经发过了。
 * (2026-08-03 用户报;当时 butler.json 里 replyDrafts 是空的 —— 她说的那句是纯记忆。)
 */
export function removeReplyDraft(id: unknown, reason: DraftGoneReason, finalText?: string): OkResult {
  const s = load()
  const gone = s.replyDrafts.find((d) => d.id === id)
  if (!gone) return { ok: false }
  s.replyDrafts = s.replyDrafts.filter((d) => d.id !== id)
  const text = (typeof finalText === 'string' && finalText.trim() ? finalText : gone.text).trim()
  draftEchoes.push({ verb: reason, chatName: gone.chatName, text })
  if (draftEchoes.length > MAX_DRAFT_ECHOES) draftEchoes = draftEchoes.slice(-MAX_DRAFT_ECHOES)
  persist()
  emitChange()
  return { ok: true }
}

/**
 * Accept a proposal → materialize it as a real task via the tasks engine, then drop the
 * proposal. Uses importTasks with source.kind='butler' (idempotent by externalId=proposal
 * id), so accepting the same proposal twice never double-creates.
 */
export function acceptProposal(id: unknown): OkResult {
  const s = load()
  const p = s.proposals.find((x) => x.id === id)
  if (!p) return { ok: false }
  importTasks([
    {
      source: { kind: 'butler', externalId: p.id },
      title: p.title,
      ...(p.notes ? { notes: p.notes } : {}),
      ...(p.scheduled ? { scheduled: p.scheduled } : {}),
      ...(p.deadline ? { deadline: p.deadline } : {}),
      ...(p.tags ? { tags: p.tags } : {})
    }
  ])
  s.seen[proposalKey(p.title)] = Date.now() // 已接受 → 记住,后续扫描不再复现
  // 顺带把**裁决本身**留下来喂给判断提示(见 shared/memory.ts:和 `seen` 是两件事 —— 那个是
  // 「别再提同一件事」,这个是「学会他的标准」)。
  noteFeedback('proposal', 'accept', p.title, p.source)
  s.proposals = s.proposals.filter((x) => x.id !== id)
  persist()
  emitChange()
  return { ok: true }
}

/**
 * Create a REAL task directly (bypassing the inbox) with source.kind='butler'. Used by
 * the in-process `add_task` MCP tool when the user explicitly asks the butler to record a
 * todo.
 *
 * Goes through `addTask` (NOT `importTasks`): a task the butler types out is not an
 * external sync, so it wants neither the `imp:butler:<externalId>` id shape nor import's
 * overwrite-on-reimport semantics — and `TaskImport` has no `recurrence` field, which
 * "每周一交周报" needs (BUTLER-BACKLOG G1, option b). Returns the task so the tool can
 * quote its id/time back to the user.
 */
export function addButlerTask(input: unknown): { ok: boolean; task?: OrgTask } {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const title = typeof o['title'] === 'string' ? o['title'].trim() : ''
  if (!title) return { ok: false }
  const task = addTask({
    title: title.slice(0, MAX_TITLE_LEN),
    ...(typeof o['notes'] === 'string' ? { notes: o['notes'] } : {}),
    ...(isIso(o['scheduled']) ? { scheduled: o['scheduled'] as string } : {}),
    ...(isIso(o['deadline']) ? { deadline: o['deadline'] as string } : {}),
    tags: coerceTags(o['tags']),
    // 结构化重复规则(tasks.ts 的 coerceRecurrence 兜底:非法 → null)。
    recurrence: o['recurrence'],
    source: { kind: 'butler' }
  })
  return { ok: true, task }
}

/** Dismiss a proposal without creating a task. */
export function dismissProposal(id: unknown): OkResult {
  const s = load()
  const p = s.proposals.find((x) => x.id === id)
  if (!p) return { ok: false }
  s.seen[proposalKey(p.title)] = Date.now() // 已忽略 → 记住,后续扫描不再复现
  noteFeedback('proposal', 'dismiss', p.title, p.source) // 反例:别再挑这类(见 acceptProposal 的注释)
  s.proposals = s.proposals.filter((x) => x.id !== id)
  persist()
  emitChange()
  return { ok: true }
}

/** 会议自动计时/自动完成的开关(供 meeting-clock.ts 的 tick 每次现读 → 改完立刻生效)。 */
export function getCalendarOptions(): CalendarOptions {
  return load().calendar ?? DEFAULT_CALENDAR_OPTIONS
}

/** 保存会议自动计时开关(设置→秘书)。UNTRUSTED → 全量 coerce。返回整个快照。 */
export function setCalendarOptions(raw: unknown): ButlerSnapshot {
  const s = load()
  s.calendar = coerceCalendarOptions(raw)
  persist()
  emitChange()
  return s
}

/**
 * Surface a proactive notice to the renderer's 🔔 center (via a butler event).
 *
 * 默认 level 是 'warn'(她开口就是要你看一眼);**"我把事办完了"这类回执要显式传 'info'**,
 * 否则一条回执也会点亮角标 —— 那是让人为已经完成的事再操心一次。
 * `src` 填「需要你关注」里对应那条的 id,通知就会随那件事被办掉而自动从角标里扣掉。
 * `key` 是**事件身份**(见 store.ts 的 `AppNotification.key`):同一件事的 🔔 与系统横幅共用它,
 * 你点掉任一个,另一个跟着暗。
 *
 * ⚠️ **别直接调它** —— 走 `notify-event.ts` 的 `notifyEvent()`;只想进 🔔 不想弹横幅的,
 *    传 `banner: false`。直接调等于绕开 key,那条通知从此不参与关联(同一件事的横幅撤不掉它)。
 *    留着导出只因为 `notifyEvent` 自己要用;这条规矩由 notify-event.test.ts 的源码测试守着。
 */
export function emitNotice(
  title: string,
  body: string,
  opts: { level?: 'info' | 'warn'; src?: string; key?: string } = {}
): void {
  broadcast({ kind: 'notice', title, body, level: opts.level ?? 'warn', src: opts.src, key: opts.key })
}

// ── 主动提醒:阈值 + 抑制记忆(判定逻辑在 attention-plan.ts,驱动在 butler-attention.ts)──

/** 主动提醒的阈值(注意力 tick 每跳现读 → 在设置里改完立刻生效,不必重启)。 */
export function getAttentionOptions(): AttentionOptions {
  return load().attention ?? DEFAULT_ATTENTION_OPTIONS
}

/** 保存主动提醒的阈值(设置→秘书)。UNTRUSTED → 全量 coerce。返回整个快照。 */
export function setAttentionOptions(raw: unknown): ButlerSnapshot {
  const s = load()
  s.attention = coerceAttentionOptions(raw)
  persist()
  emitChange()
  return s
}

/** 「知道了 / 稍后提醒 / 静音」的当前记忆。 */
export function getAttentionState(): AttentionState {
  return load().attentionState ?? DEFAULT_ATTENTION_STATE
}

/** 覆盖抑制记忆(由 butler-attention 在 prune / 抑制动作后写回)。**不发 change 事件** ——
 *  抑制记忆不出现在任何界面上,每次「知道了」都广播整份快照只是白噪音;界面要的是紧跟其后的
 *  那条 attention 事件。 */
export function setAttentionState(next: AttentionState): void {
  const s = load()
  s.attentionState = next
  persist()
}

/**
 * 把「需要你关注」的当前全量列表推给渲染层(`autoOpen` 为真时抽屉会自己滑出)。
 *
 * `mutedUntil` 跟着列表一起走,不另开一条事件:静音不改列表,所以它必须搭这趟车才有人知道
 * ——「静音 30 分钟」点完界面纹丝不动的那个 bug 就是从这儿漏的。
 */
export function emitAttention(items: AttentionItem[], autoOpen: boolean, mutedUntil?: string): void {
  broadcast({ kind: 'attention', items, autoOpen, mutedUntil })
}
