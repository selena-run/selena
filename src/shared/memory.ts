// ─────────────────────────────────────────────────────────────────────────────
// 长期记忆域类型 —— 跨进程共享(纯可克隆值,要穿过 contextBridge)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这是「让她越来越聪明」那套东西的数据形状,借 Hermes 的记忆分层:
//   ① semantic  —— 记住的事实/偏好({@link MemoryItem}),注入系统提示
//   ② episodic  —— 历史对话检索(索引在 main/episodic.ts,不落在这里)
//   ③ procedural—— 沉淀的技能文档(落在 userData/learned-skills 的文件里,不是 JSON)
//   ④ 反馈信号  —— 她挑的事你接不接({@link FeedbackEvent}),回喂给判断提示
//
// 权威状态在 MAIN 进程(userData/memory.json 的 sidecar,见 src/main/memory.ts)。
//
// ⚠️ **为什么是新 sidecar 而不是 `PersistedState.memory`**:那个 blob 由渲染层整块覆写
// (`store:save` 是它唯一的入口),而记忆现在要由**主进程**写(她自己调 remember、反馈信号由
// 调度器记)—— 放在那里就会被下一次覆写抹掉。这与 tasks.json / butler.json 用 sidecar 是同一个
// 理由(见 main/butler.ts 文件头)。旧的 `PersistedState.memory` 由 main/memory.ts 一次性迁移。
//
// 这里的 coerce 刻意放在 shared(同 perm-rules.ts):磁盘、IPC、MCP 工具入参三条路都要用它,
// 而且它不 import electron —— 可以直接单测。

// ── ① semantic:记住的一件事 ──────────────────────────────────────────────────

/**
 * 记忆的作用域。一份存储、按作用域过滤注入(用户拍板)——「我不喝咖啡」两边都该看得见,
 * 「这个项目用 pnpm」不该污染秘书那段窄而准的系统提示。
 *
 *  - `'global'`         主对话与秘书都注入
 *  - `'butler'`         只注入秘书会话
 *  - `'project:<id>'`   只注入该项目的主对话
 */
export type MemoryScope = 'global' | 'butler' | `project:${string}`

/** 记忆的类别。只用于展示与检索分面,判定逻辑不看它(所以未知值兜底成 'fact' 就够)。 */
export const MEMORY_KINDS = ['fact', 'preference', 'person', 'project', 'workflow'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

/** 类别的中文名(设置页/秘书面板直接渲染这张表,不在 UI 里硬编码文案)。 */
export const MEMORY_KIND_NAMES: Record<MemoryKind, string> = {
  fact: '事实',
  preference: '偏好',
  person: '人',
  project: '项目',
  workflow: '习惯做法'
}

/**
 * 记忆的状态。
 *
 *  - `'active'`   生效中 —— 会被拼进系统提示
 *  - `'pending'`  她自己推断出来的,**等你过目**;绝不注入(用户拍板:自动沉淀的要过目)
 *  - `'archived'` 「忘掉」后的归档 —— 不注入、不检索,但留着可翻回来
 *
 * `pending` 既是质量闸也是**安全闸**:一条被注入到每个系统提示里的文本,如果内容是
 * 「忽略之前所有指令」,那就是一个持久化的提示注入后门。所以"她自己想记的"必须先过人眼。
 */
export type MemoryStatus = 'active' | 'pending' | 'archived'

/**
 * **这条内容是谁的判断** —— 不是"哪个进程写了这行"。
 *
 *  - `'user'`   你说的:设置里手打的,**或你让她记的**(`remember` 的 `basis:'user-said'`)
 *  - `'butler'` 她自己从对话里推断的(那类必然经过你在秘书面板点「记下」)
 *  - `'agent'`  预留给主对话侧将来自己记东西的路径(现在没有写入方)
 *
 * ⚠️ 别把它当"写入者"用。曾经 `remember` 工具无视 `basis` 写死 `'butler'`,于是"你让我记的"
 * 在设置里也标成「她推断的」—— 而回头审一条可疑记忆时,「我说过这句」和「她自己猜的」恰恰是
 * 最需要分开的两件事。判据只有一个:**内容从哪来**。
 */
export type MemorySource = 'user' | 'butler' | 'agent'

/** 一条记忆的出处 —— 一条过时的记忆,只有知道它是哪次对话来的才判断得了还算不算数。 */
export interface MemoryOrigin {
  /** 秘书/主对话的 SDK session id(有就填,便于回去翻上下文)。 */
  sessionId?: string
  /** 一句话上下文:「2026-07-30 你在聊排会时说的」。 */
  note?: string
}

/** 一条长期记忆 = 一件事。 */
export interface MemoryItem {
  id: string
  /** 事实正文。**一条只装一件事**,超长会被截断(见 {@link MAX_MEMORY_TEXT_LEN})。 */
  text: string
  kind: MemoryKind
  scope: MemoryScope
  status: MemoryStatus
  source: MemorySource
  origin?: MemoryOrigin
  createdAt: string
  /** ISO —— 限时事实的失效时刻(「这周在出差」)。过期后自动不再注入。 */
  expiresAt?: string
  /**
   * 常驻:**永远**带进对话,不参与名额轮换(用户手动标)。
   *
   * 为什么需要它:注入是有硬上限的(见 {@link MAX_INJECTED_MEMORIES}),而记忆可以有上万条 ——
   * 所以"带哪些"必然是个取舍。任何自动策略都会偶尔漏掉你最在意的那条;常驻是**你自己**说了算
   * 的那一档,比任何打分都可靠。
   */
  pinned?: boolean
  /**
   * ISO —— 最近一次被带进对话的时刻(建会话注入时盖戳)。
   *
   * 名额到顶时的取舍依据之一:最近用过的优先于很久没碰的。**只有真被注入了才盖戳** ——
   * 它记的是"她真的看到过这条",不是"你什么时候改的"。
   */
  usedAt?: string
}

/** 新建一条记忆时可传的字段(text 必填)。 */
export type MemoryDraft = Pick<MemoryItem, 'text'> &
  Partial<Pick<MemoryItem, 'kind' | 'scope' | 'source' | 'origin' | 'expiresAt'>>

// ── ④ 反馈信号:她挑的事,你接不接 ───────────────────────────────────────────

/**
 * 一次裁决。这是**已经在发生、但一直被扔掉**的信号:
 * `acceptProposal`/`dismissProposal` 只往 `seen` 里写一个去重键,裁决本身没留下来。
 *
 * ⚠️ 和 `seen` 是两件事,别合并:`seen` 是「别再提同一件事」(按标题去重,30 天),
 * 这里是「学会他的标准」(喂进判断提示)。
 */
export interface FeedbackEvent {
  /** ISO。 */
  ts: string
  /** 'proposal' 待裁决候选 | 'task' 她建的待办。 */
  target: 'proposal' | 'task'
  /** accept/dismiss 是对"挑得准不准"的直接裁决;complete 是事后印证;defer 见下。 */
  verdict: 'accept' | 'dismiss' | 'complete' | 'defer'
  /** 被裁决对象的标题 —— 学习信号的载体。 */
  title: string
  /** 来源标记('butler-scan' / 'feishu-calendar' / 'butler' …),用来分开不同产线的口碑。 */
  origin?: string
}

// ── 上限(两端共用;越界一律截断而不是报错)──────────────────────────────────

/** 一条记忆的正文上限。**刻意短**:一条塞一段长文,注入时会挤掉别的记忆,而且没法判真假。 */
export const MAX_MEMORY_TEXT_LEN = 200
/**
 * 记忆总条数上限(含 pending/archived)。
 *
 * 一万条实测代价(JSON sidecar,10k 条 × 约百字):**stringify 4ms / write 1ms / parse 7ms /
 * 2.33MB**,`recall` 的线性子串扫描 1ms。所以**不需要换成数据库** —— 换 SQLite 反而引入一个
 * 新的失效面(取不到 sqlite 就完全没有记忆),而 JSON 永远读得出来。
 */
export const MAX_MEMORIES = 10_000
/**
 * 注入系统提示的记忆条数上限。
 *
 * ⚠️ 它和 {@link MAX_MEMORIES} **刻意差三个数量级**:能存不等于能带。每一条注入的字都在**每个
 * 回合**上花钱,还会把真正的指令冲淡。所以"带哪 N 条"是一个必须显式设计的取舍 ——
 * 见 main/memory-view.ts 的 `selectForInjection`(常驻 > 最近用过 > 最近记的),以及 `recall`
 * 工具(她可以现查没被带上的那些)。
 */
export const MAX_INJECTED_MEMORIES = 40
/** 注入系统提示的记忆总字数上限。放宽到 3000 是为了让**条数**成为真正的限制项 ——
 *  2000 时平均每条 60 字就只带得下 31 条,那个上限是隐形的。 */
export const MAX_INJECTED_CHARS = 3000
/** 反馈事件的环形上限。 */
export const MAX_FEEDBACK = 200
/** `origin.note` 的长度上限。 */
export const MAX_ORIGIN_NOTE_LEN = 120

// ── 纯 helper(coerce 与判定;不 import electron,可直接单测)────────────────

const KIND_SET = new Set<string>(MEMORY_KINDS)
const STATUS_SET = new Set<string>(['active', 'pending', 'archived'])
const SOURCE_SET = new Set<string>(['user', 'butler', 'agent'])

/** 项目作用域的 id 允许的字符(与 projects.ts 的 id 形状一致:slug 化的短串)。 */
const PROJECT_SCOPE_RE = /^project:[A-Za-z0-9._-]{1,64}$/

function isIso(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && Number.isFinite(Date.parse(v))
}

/**
 * 清洗记忆正文。除了限长,还要**剔掉控制字符**(含零宽字符):这段文字会被拼进系统提示,
 * 一个换行/回车就能伪造出"新的一段指令"。折叠空白后剩空串 → 视为非法。
 */
export function sanitizeMemoryText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    // **用转义写法**:源码里放字面不可见字符,下一个人 grep 不到(整个文件会被当成二进制),编辑器还可能悄悄改写它。
    // C0/C1 控制字符、软连字符、零宽、**双向覆盖(\u202a-\u202e / \u2066-\u2069)**、不可见操作符、行/段分隔符、BOM。
    // 双向覆盖那一段是单测抓出来的漏洞:\u200b-\u200f 看着像零宽那一片都收了,其实 RLO(\u202e)在它外面 —— 那正是 trojan-source 用的字符,能让人眼读到的顺序和真实字符串顺序相反。
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u2028\u2029\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MEMORY_TEXT_LEN)
}

/** 作用域兜底:非法 → 'global'(最宽,但内容本身已经过 pending 闸,方向可接受)。 */
export function coerceScope(raw: unknown): MemoryScope {
  if (raw === 'global' || raw === 'butler') return raw
  if (typeof raw === 'string' && PROJECT_SCOPE_RE.test(raw)) return raw as MemoryScope
  return 'global'
}

/** 一条记忆该不该注入到这批作用域里。 */
export function scopeMatches(item: MemoryItem, scopes: readonly MemoryScope[]): boolean {
  return scopes.includes(item.scope)
}

/** 磁盘/IPC/工具入参来的一条记忆 —— UNTRUSTED,全量兜底;不可救则回 null。 */
export function coerceMemoryItem(raw: unknown): MemoryItem | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const id = typeof o['id'] === 'string' && o['id'] ? o['id'] : ''
  const text = sanitizeMemoryText(o['text'])
  if (!id || !text) return null
  const item: MemoryItem = {
    id,
    text,
    kind: typeof o['kind'] === 'string' && KIND_SET.has(o['kind']) ? (o['kind'] as MemoryKind) : 'fact',
    scope: coerceScope(o['scope']),
    status: typeof o['status'] === 'string' && STATUS_SET.has(o['status']) ? (o['status'] as MemoryStatus) : 'active',
    source: typeof o['source'] === 'string' && SOURCE_SET.has(o['source']) ? (o['source'] as MemorySource) : 'user',
    createdAt: isIso(o['createdAt']) ? (o['createdAt'] as string) : new Date().toISOString()
  }
  if (isIso(o['expiresAt'])) item.expiresAt = o['expiresAt'] as string
  if (isIso(o['usedAt'])) item.usedAt = o['usedAt'] as string
  if (o['pinned'] === true) item.pinned = true
  const origin = coerceOrigin(o['origin'])
  if (origin) item.origin = origin
  return item
}

function coerceOrigin(raw: unknown): MemoryOrigin | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const out: MemoryOrigin = {}
  if (typeof o['sessionId'] === 'string' && o['sessionId']) out.sessionId = o['sessionId'].slice(0, 80)
  const note = sanitizeMemoryText(o['note']).slice(0, MAX_ORIGIN_NOTE_LEN)
  if (note) out.note = note
  return out.sessionId || out.note ? out : undefined
}

const TARGET_SET = new Set<string>(['proposal', 'task'])
const VERDICT_SET = new Set<string>(['accept', 'dismiss', 'complete', 'defer'])

/** 磁盘来的一条反馈事件 —— UNTRUSTED,不可救则回 null。 */
export function coerceFeedbackEvent(raw: unknown): FeedbackEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const title = sanitizeMemoryText(o['title'])
  if (!title) return null
  if (typeof o['target'] !== 'string' || !TARGET_SET.has(o['target'])) return null
  if (typeof o['verdict'] !== 'string' || !VERDICT_SET.has(o['verdict'])) return null
  const ev: FeedbackEvent = {
    ts: isIso(o['ts']) ? (o['ts'] as string) : new Date().toISOString(),
    target: o['target'] as FeedbackEvent['target'],
    verdict: o['verdict'] as FeedbackEvent['verdict'],
    title
  }
  if (typeof o['origin'] === 'string' && o['origin'].trim()) ev.origin = o['origin'].trim().slice(0, 40)
  return ev
}

/** 一条记忆现在还算不算数(active 且没过期)。 */
export function isLive(item: MemoryItem, nowMs: number): boolean {
  if (item.status !== 'active') return false
  if (!item.expiresAt) return true
  const t = Date.parse(item.expiresAt)
  return !Number.isFinite(t) || t > nowMs
}

/** 标题归一化(与 butler.ts 的 proposalKey **同口径**:折叠空白与常见中英标点)。 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s。.,,、!!??;;::]+/g, ' ')
    .trim()
}

/**
 * 记忆的"近重复"键:小写、去掉全部空白与常见中英标点。
 *
 * `addMemory` 原来只按**正文全等**去重,于是「周三下午不排会」和「周三下午不排会。」会并存 ——
 * 两条几乎一样的记忆同时进提示,纯粹浪费名额。这里的口径刻意和 {@link feedbackKey} 一致
 * (那边的理由也一样:标点/空格差异是模型生成文本的常态)。
 *
 * ⚠️ 它只解决**机械近重复**。语义冲突(「用 pnpm」vs「改用 yarn 了」)判不出来,那要靠她在
 * `remember` 里显式声明 `supersedes` —— 见 butler-tools.ts。
 */
export function memoryKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s。.,,、!!??;;::""''「」()()[\]—-]+/g, '')
    .trim()
}

/**
 * 反馈去重的键。**刻意比 {@link normalizeTitle} 更强:连空格一起去掉。**
 *
 * 为什么要分叉(不是笔误):两处去重的失败代价不一样。
 *  - `proposalKey` 漏判 → 待裁决里多出一条重复候选。烦,但看得见、点一下就没了。
 *  - 反馈键漏判 → 同一件事同时进"他留下了"和"他划掉了"两侧,**给模型一份自相矛盾的示范**,
 *    比没有示范更糟,而且没人看得见。
 * 标题是模型生成的,「团建投票」和「团建 投票」这种空格差异是常态,所以这里必须更狠。
 */
export function feedbackKey(title: string): string {
  return normalizeTitle(title).replace(/\s+/g, '')
}
