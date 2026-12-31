// 用量详情的**纯逻辑**:定价折算、口径、格式化、分位估算。
//
// 为什么单独一份而不是塞进 usage.ts:那边是 pill 上那两格(来自 SDK 的 `/usage`,只有百分比);
// 这边是 token 明细(自己扫本机会话日志算出来的)。**两者数据源不同、口径也不同** —— 混在一个
// 文件里迟早有人拿 pill 的百分比去解释这边的数字,或者反过来。
//
// ⚠️ 这里所有的钱都是**估算**:按各家公开的 API 价目表折算,回答的是「我的额度被什么吃掉了」。
// 它**不是账单** —— 订阅制下付的是月费,而 5 小时 / 7 天那两个窗口的百分比按什么口径算,没有哪家
// 公开过。界面上任何显示金额的地方都必须把这句话带上。

import { engineLabel } from './engines'
import type { HarnessRuntime } from './engine-types'

/**
 * 这份明细是哪个引擎的会话日志算出来的。各引擎的账**分开算、分开看**,不合并:它们是不同的账号、
 * 不同的额度,加在一起回答不了「我这份额度花在哪」。
 */
export type UsageSource = Extract<HarnessRuntime, 'claude-code' | 'codex' | 'cursor'>

/** 每个来源在文案里要换掉的那几个词。界面上凡是提到引擎、厂商、规则文件的句子都从这里取。 */
export interface UsageSourceInfo {
  label: string
  /** 日志是谁写的、叫什么(「数据源:…」那句)。 */
  logs: string
  /** 价目表是谁家的。 */
  vendor: string
  /** 项目规则写在哪个文件里(进上下文、改了会让缓存作废的那份)。 */
  rulesFile: string
  /** 会话日志覆盖到哪 —— 不在这个范围里的用量,这份账里一分都没有。 */
  scope: string
}

export const USAGE_SOURCES: Readonly<Record<UsageSource, UsageSourceInfo>> = {
  'claude-code': { label: engineLabel('claude-code'), logs: `${engineLabel('claude-code')} 自己写的会话日志`, vendor: 'Anthropic', rulesFile: 'CLAUDE.md', scope: '本机和各节点的会话日志' },
  codex: { label: engineLabel('codex'), logs: `${engineLabel('codex')} 自己写的会话日志`, vendor: 'OpenAI', rulesFile: 'AGENTS.md', scope: '本机和各节点的会话日志' },
  // Cursor 里能选好几家的模型,它自己的(Auto、Composer)没有对得上 id 的官方单价,显示「价格未知」。
  cursor: { label: engineLabel('cursor'), logs: 'Selena 记下的 Grok Build 会话记录', vendor: '各模型厂商', rulesFile: 'AGENTS.md', scope: '在 Selena 里聊的 Grok Build 会话' }
}

export const USAGE_SOURCE_IDS = Object.keys(USAGE_SOURCES) as UsageSource[]

export function isUsageSource(v: unknown): v is UsageSource {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(USAGE_SOURCES, v)
}

/** 统计窗口:近 7 天。和 pill 上「7 天」那格对齐,不是因为口径相同,是因为人只会拿它们互相参照。 */
export const WINDOW_DAYS = 7

/**
 * 一格用量(某一天 / 某个模型 / 某个项目的汇总)。
 *
 * 缓存写分 1h / 5m 两档不是强迫症:两档的**写入溢价不一样**(2× vs 1.25×),而 Claude Code
 * 实际用的是 1h 档 —— 实测本机 7 天 6,283 万个缓存写 token,100% 是 1h。合成一格就没法解释
 * 「缓存写这段为什么这么贵」。
 *
 * OpenAI 也是贵贱两档,只是时长不同(30 分钟 / 12 小时),溢价倍数一样。沿用这两格:便宜的进
 * `cacheWrite5m`,贵的进 `cacheWrite1h`。
 */
export interface UsageBucket {
  /** 没命中缓存、按全价计的输入。 */
  input: number
  output: number
  cacheRead: number
  /** 1 小时档缓存写(写入溢价 2×)。 */
  cacheWrite1h: number
  /** 5 分钟档缓存写(写入溢价 1.25×)。 */
  cacheWrite5m: number
  /** 模型请求次数(去重后)。 */
  requests: number
  /**
   * 按 {@link PRICES} 折算的等效美元。见文件头的免责说明。
   *
   * ⚠️ **只含认得出价格的那部分请求**。{@link unpricedRequests} > 0 时它是个下限,界面上必须
   * 说成「至少」,不能当总数报。
   */
  usd: number
  /**
   * 其中**价目表里没有**的模型发出的请求数(网关模型、价目表之后才出的新模型)。它们的 token
   * 照常计进上面各格,但**一分钱都没折进 `usd`**。
   *
   * 为什么不按某一档估:此前认不出的一律按 Opus 档算,网关的 glm / deepseek 就被报成了 Opus 的
   * 价钱 —— 一个看起来很正常、实际上没有根据的数。「价格未知」比一个会被当真的假数好。
   */
  unpricedRequests: number
}

/** $ / 1M tokens。五个数都照抄官方价目表,**不从输入价按倍率推** —— 见 {@link PRICES}。 */
export interface ModelPrice {
  input: number
  output: number
  /** 缓存命中(cache hits & refreshes)。 */
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
}

const price = (input: number, cacheWrite5m: number, cacheWrite1h: number, cacheRead: number, output: number): ModelPrice => ({
  input,
  output,
  cacheRead,
  cacheWrite5m,
  cacheWrite1h
})

/**
 * 官方 API 价目表,2026-12-23 抄录。参数顺序:输入、便宜档缓存写、贵档缓存写、缓存命中、输出。
 *  · Anthropic:platform.claude.com/docs/en/about-claude/pricing(两档 = 5m / 1h),列序和网页一致;
 *  · OpenAI:developers.openai.com/api/docs/pricing 的 Standard 档(两档 = 30m / 12h),网页上缓存命中
 *    排在输入后面,核的时候留意。gpt-5.3-codex 不收:它的缓存写网页上是「-」,没说收不收钱。
 *
 * ⚠️ 为什么缓存价单列、不再用「输入价 × 固定倍率」:那个前提已经不成立了。缓存命中在
 *    Opus/Sonnet 5.5–5.6 上是输入价的 0.05×,Fable/Mythos 5.1–5.2 上是 0.025×,其余才是 0.1×。
 *    而缓存读是 agent 会话里最大的一笔,按 0.1× 算会把它报成实际的 2–4 倍。
 *
 * ⚠️ 只认**精确 id**(摘掉日期后缀 / `[1m]` 之后),不做前缀匹配:`claude-opus-5` 是
 *    `claude-opus-5-6` 的前缀,前缀匹配会让每个新出的小版本静默套上老价钱。新模型出来就补一行;
 *    没补之前它显示「价格未知」,这是刻意的。
 */
const PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-2': price(8, 10, 16, 0.2, 40),
  'claude-mythos-5-2': price(8, 10, 16, 0.2, 40),
  'claude-fable-5-1': price(10, 12.5, 20, 0.25, 50),
  'claude-mythos-5-1': price(10, 12.5, 20, 0.25, 50),
  'claude-fable-5': price(10, 12.5, 20, 1, 50),
  'claude-mythos-5': price(10, 12.5, 20, 1, 50),
  'claude-opus-5-6': price(4, 5, 8, 0.2, 20),
  'claude-opus-5-5': price(4, 5, 8, 0.2, 20),
  'claude-opus-5': price(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-8': price(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-7': price(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-6': price(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-5': price(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-1': price(15, 18.75, 30, 1.5, 75),
  'claude-opus-4': price(15, 18.75, 30, 1.5, 75),
  'claude-sonnet-5-6': price(2, 2.5, 4, 0.1, 10),
  'claude-sonnet-5-5': price(2, 2.5, 4, 0.1, 10),
  'claude-sonnet-5': price(2, 2.5, 4, 0.2, 10),
  'claude-sonnet-4-6': price(3, 3.75, 6, 0.3, 15),
  'claude-sonnet-4-5': price(3, 3.75, 6, 0.3, 15),
  'claude-sonnet-4': price(3, 3.75, 6, 0.3, 15),
  'claude-haiku-5-5': price(0.1, 0.125, 0.2, 0.01, 0.5),
  'claude-haiku-4-5': price(1, 1.25, 2, 0.1, 5),
  'gpt-6.3-astra': price(8, 10, 20, 0.4, 40),
  'gpt-6.2-astra': price(8, 10, 20, 0.4, 40),
  'gpt-6-astra': price(10, 12.5, 25, 1, 50),
  'gpt-6.2-sol': price(2, 2.5, 5, 0.1, 10),
  'gpt-6.1-sol': price(2, 2.5, 5, 0.1, 10),
  'gpt-6-sol': price(2, 2.5, 5, 0.2, 10),
  'gpt-6.1-terra': price(1, 1.25, 2.5, 0.05, 5),
  'gpt-6-luna': price(0.1, 0.125, 0.25, 0.01, 0.5)
}

/** OpenAI 的长上下文门槛:网页原话 "Above 272,000 input tokens, Long rates apply to all input and output tokens in that request"。 */
const OPENAI_LONG_ABOVE = 272_000

/**
 * 按单次请求的 prompt 长度分档计价的模型:prompt **超过** `above` 个 token 的请求整条按 `price` 算。
 *
 * prompt 长度按官方口径 = 全部输入,**含缓存读和缓存写**(Anthropic 原话 "counts all of its input
 * tokens, including cache reads and cache writes",OpenAI 原话 "including cached input")。分档发生在**每一次请求**上,汇总之后就分不开了,
 * 所以扫日志时要逐条判、打在 {@link LedgerRow.longPrompt} 上(见 main/usage-scan.ts)。
 */
const LONG_PROMPT_TIERS: Readonly<Record<string, { above: number; price: ModelPrice }>> = {
  'claude-haiku-5-5': { above: 100_000, price: price(0.5, 0.625, 1, 0.05, 2.5) },
  'gpt-6.3-astra': { above: OPENAI_LONG_ABOVE, price: price(16, 20, 40, 0.8, 60) },
  'gpt-6.2-astra': { above: OPENAI_LONG_ABOVE, price: price(16, 20, 40, 0.8, 60) },
  'gpt-6-astra': { above: OPENAI_LONG_ABOVE, price: price(20, 25, 50, 2, 75) },
  'gpt-6.2-sol': { above: OPENAI_LONG_ABOVE, price: price(4, 5, 10, 0.2, 15) },
  'gpt-6.1-sol': { above: OPENAI_LONG_ABOVE, price: price(4, 5, 10, 0.2, 15) },
  'gpt-6-sol': { above: OPENAI_LONG_ABOVE, price: price(4, 5, 10, 0.4, 15) },
  'gpt-6.1-terra': { above: OPENAI_LONG_ABOVE, price: price(2, 2.5, 5, 0.1, 7.5) },
  'gpt-6-luna': { above: OPENAI_LONG_ABOVE, price: price(0.2, 0.25, 0.5, 0.02, 0.75) }
}

/**
 * 日志里的模型 id → 价目表的键。摘掉日期后缀(`claude-haiku-4-5-20251001`、Vertex 的
 * `claude-opus-4-5@20251101`)和上下文标记(`claude-opus-4-6[1m]`),**别的一概不动** ——
 * 网关前缀(`tencent/claude-opus-4-6`)不摘:那是网关的计费,不是官方价目表。
 */
function priceKey(model: string): string {
  return model.replace(/\[[^\]]*\]$/, '').replace(/[-@]\d{8}$/, '')
}

/** 这个模型按 prompt 长度分档吗;分的话,超过多少 token 算长档。扫日志的那一侧用它决定要不要打标记。 */
export function longPromptAbove(model: string): number | undefined {
  return LONG_PROMPT_TIERS[priceKey(model)]?.above
}

/**
 * 模型 id → 单价。**认不出就是 null** —— 调用方必须把它当成「价格未知」,不许拿别的档顶上。
 *
 * `longPrompt` 只对 {@link LONG_PROMPT_TIERS} 里的模型有意义;别的模型传 true 也照常价。
 */
export function priceOf(model: string, longPrompt = false): ModelPrice | null {
  const key = priceKey(model)
  if (longPrompt) {
    const tier = LONG_PROMPT_TIERS[key]
    if (tier) return tier.price
  }
  return PRICES[key] ?? null
}

type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite1h: number; cacheWrite5m: number }

/** 一组 token 折算成美元(按该模型的价目表)。价格未知 → null。 */
export function usdOf(model: string, t: TokenCounts, longPrompt = false): number | null {
  const p = partsOf(model, t, longPrompt)
  return p ? p.usdOutput + p.usdCacheWrite + p.usdCacheRead : null
}

/**
 * 「如果这些缓存读全按全价输入算,要花多少」—— 缓存替你省下的钱就是它减去实付。
 *
 * 这条是详情里唯一一句好消息,而且它数值很大(实测 7 天省了约 $17,000),值得单独算一份。
 * 价格未知的模型不计(没有价格就说不出省了多少)。
 */
export function cacheSavedUsd(models: ReadonlyArray<{ id: string; cacheRead: number; longPrompt?: boolean }>): number {
  let saved = 0
  for (const m of models) {
    const p = priceOf(m.id, m.longPrompt ?? false)
    if (p) saved += (m.cacheRead * (p.input - p.cacheRead)) / 1_000_000
  }
  return saved
}

export function emptyBucket(): UsageBucket {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite1h: 0, cacheWrite5m: 0, requests: 0, usd: 0, unpricedRequests: 0 }
}

export function addBucket(into: UsageBucket, from: Readonly<UsageBucket>): void {
  into.input += from.input
  into.output += from.output
  into.cacheRead += from.cacheRead
  into.cacheWrite1h += from.cacheWrite1h
  into.cacheWrite5m += from.cacheWrite5m
  into.requests += from.requests
  into.usd += from.usd
  into.unpricedRequests += from.unpricedRequests
}

/** 这一格的金额全是未知的(有请求,但没有一条认得出价格)—— 界面上显示「价格未知」,不显示 $0。 */
export function priceUnknown(b: Readonly<UsageBucket>): boolean {
  return b.requests > 0 && b.unpricedRequests >= b.requests
}

/**
 * 金额怎么写:全未知 → 「价格未知」;部分未知 → 「≥ $X」(只是下限);全认得 → 「$X」。
 * 桌面和设置页的每一处金额都走它,免得一处写「至少」另一处没写。
 */
export function fmtBucketUsd(b: Readonly<UsageBucket>): string {
  if (priceUnknown(b)) return '价格未知'
  return b.unpricedRequests > 0 ? `≥ ${fmtUsd(b.usd)}` : fmtUsd(b.usd)
}

/**
 * 一格里三段各自的等效美元 —— 堆叠图画的就是这三个数。
 *
 * ⚠️ 为什么图上堆的是美元而不是 token:两者量级差 300 倍(实测 7 天 输出 1,190 万 vs
 * 缓存读 37.7 亿)。按 token 数堆一起,输出那段在 92px 高的柱子里只有 0.3 个像素 —— 图上等于
 * 不存在。换成折算后的权重,三段变成 10 / 22 / 68,既画得出来,回答的又正好是那个真问题:
 * 「我的额度被什么吃掉了」。
 *
 * 三段必须**按模型逐条累加**(不同模型单价不同),不要试图从 `usd` 总数反推 —— 多模型混在
 * 一起时反推不出来。
 */
/* ⚠️ 字段名一律带 `usd` 前缀,**不能**叫 `output`/`cacheRead`。这套值和 {@link UsageBucket}
 * 的同名字段在同一个对象上共存(见 main 里的 `Cell = UsageBucket & CostParts`),重名的话
 * 交叉类型里后者会**静默覆盖**前者 —— 一个是 token 数一个是美元,混起来图和数字全错,
 * 而 TS 不会报任何错。第一版就是这么写的,写测试时才发现。 */
export interface CostParts {
  /** 输出 + 没命中缓存的输入 —— 都是"这一轮真正新交出去的东西"。Claude Code 的日志里后者只占 0.02%,
   *  单画一段是一条看不见的线;Codex 的日志里它能占到一半,所以界面上写的是「新输入 + 输出」,不能只写「输出」。 */
  usdOutput: number
  usdCacheWrite: number
  usdCacheRead: number
}

export function emptyParts(): CostParts {
  return { usdOutput: 0, usdCacheWrite: 0, usdCacheRead: 0 }
}

export function addParts(into: CostParts, from: Readonly<CostParts>): void {
  into.usdOutput += from.usdOutput
  into.usdCacheWrite += from.usdCacheWrite
  into.usdCacheRead += from.usdCacheRead
}

/** 一组 token 拆成三段美元(按该模型的价目表)。价格未知 → null,**不是**三个 0。 */
export function partsOf(model: string, t: TokenCounts, longPrompt = false): CostParts | null {
  const p = priceOf(model, longPrompt)
  if (!p) return null
  return {
    usdOutput: (t.output * p.output + t.input * p.input) / 1_000_000,
    usdCacheWrite: (t.cacheWrite1h * p.cacheWrite1h + t.cacheWrite5m * p.cacheWrite5m) / 1_000_000,
    usdCacheRead: (t.cacheRead * p.cacheRead) / 1_000_000
  }
}

/** 一天的量。`date` 是**本地**日期 `YYYY-MM-DD` —— 人是按自己的作息看这张图的。 */
export interface UsageDay extends UsageBucket, CostParts {
  date: string
}

/** 按模型 / 按项目的一行。 */
export interface UsageSlice extends UsageBucket, CostParts {
  /** 模型 id,或项目目录 slug。 */
  key: string
  /** 给人看的名字(项目取真名或猜末段;模型直接用 id)。 */
  label: string
  /** 鼠标停上去看的补充说明 —— 项目给一条路径提示,模型没有。 */
  hint?: string
}

/**
 * 单次请求的上下文大小分位数(input + cacheRead + cacheWrite)。
 *
 * 它是「怎么省额度」这个问题的答案所在:缓存读之所以能占掉三分之二,就是因为每次请求都要把
 * 这么大一坨历史重新带进去。
 */
export interface ContextPercentiles {
  p50: number
  p75: number
  p90: number
  p99: number
}

/** 详情面板和设置页拿到的整份数据。 */
export interface UsageDetail {
  /** 哪个引擎的日志。文案里的引擎名、厂商、规则文件名都从它取({@link USAGE_SOURCES})。 */
  source: UsageSource
  /** 日志实际读的哪个目录(家目录缩成 `~`)。报告里说「数据从哪来」用它,不写死一个路径。 */
  logsDir: string
  /** false = 读不到本机会话日志。**这时不要画空图** —— 空图和「你没用过」长得一模一样。 */
  available: boolean
  /** available=false 时的大白话原因。 */
  detail?: string
  /** 升序,最后一条是今天(还没走完)。 */
  days: UsageDay[]
  total: UsageBucket & CostParts
  /** 按等效美元降序。 */
  models: UsageSlice[]
  /** 按等效美元降序。 */
  projects: UsageSlice[]
  context: ContextPercentiles
  /** 缓存替你省下的等效美元(见 {@link cacheSavedUsd})。 */
  savedUsd: number
  /** 这份数据算出来的时刻(ISO)。 */
  computedAt: string
  /** 扫了几个文件、花了多久 —— 设置页显示,排查时也用得上。 */
  scannedFiles: number
  /**
   * 候选里**超出单轮上限、这一轮压根没扫**的份数。
   * @see unreadableFiles —— 两者都让这份账偏小,合起来就是"至少花了这么多"里的那个"至少"。
   */
  droppedFiles: number
  /**
   * 打开失败(权限/刚被删/坏文件)而跳过的份数。
   *
   * ⚠️ 这个数**必须在界面上露出来**。它不是运维指标:>0 就意味着报告里的钱是偏小的,
   * 而「这周花了 $12」和「这周至少花了 $12」是两个不同的结论。少算这件事一旦静默,
   * 用户三个月都不会发现(本仓"不静默截断"那条纪律)。
   */
  unreadableFiles: number
  /**
   * 这一轮**整台读不到**的远程引擎(id)。缺席就是没有。
   *
   * ⚠️ 这是所有偏小里**最大的一种**:那台引擎上每个项目的每一分钱都不在这份账里,而屏幕上和
   * 「那台机器上没花钱」一模一样。所以它和 {@link unreadableFiles} 一样**必须在界面上露出来**
   * ——「这周花了 $12」在少了一整台引擎的情况下不是偏小一点,而是可能差一倍。
   */
  unreachableEngines?: string[]
  elapsedMs: number
  /** 用法习惯(见 {@link UsageHabits})。只有 Claude Code 的日志采了这块;没采的来源不给,界面整块不画。 */
  habits?: UsageHabits
}

// ── 习惯 ───────────────────────────────────────────────────────────────────────
//
// 上面那些回答「钱花在哪」,这一块回答「**怎么用**才导致花成这样」—— 后者才有可以改的动作。
//
// 三条口径上的自觉,不写清楚这块数据就会被误读:
//
// ① **只统计人机会话**。Selena 自己跑的后台会话(告警过滤那类,在 userData 目录里起)实测近 7 天
//    有 685 个,占了会话数的 82% 却几乎不产生交互。混进来的话「会话平均 1 轮就结束」这种结论
//    是它们贡献的,和真人的用法没有半点关系。
//
// ② **分清谁干的**。日志里绝大多数工具调用是**助手**发出的,不是用户敲的。所以这块不能笼统地
//    叫「你的习惯」——「86% 的搜索走了 shell」说的是助手的行为。但它照样值得报:钱是用户在付,
//    而且用户手上有能改它的抓手(CLAUDE.md 里的纪律、hook)。文案必须让人看得出主语是谁。
//
// ③ **和用户已经写下的纪律对齐**,而不是另发明一套。用户的 CLAUDE.md 里往往已经写了「改代码一律
//    用 Edit/Write,不要用 shell」——这块的价值就在于告诉他这条纪律实际执行得怎么样。

/** 一段时间内的用法习惯。所有计数都**只含人机会话**,不含 Selena 自己的后台任务。 */
export interface UsageHabits {
  /** 参与统计的人机会话数。太少就别下结论。 */
  sessions: number
  /** 被排除在外的后台会话数 —— 报出来,免得有人拿它和「7 天请求数」对不上。 */
  backgroundSessions: number
  /** 助手发起的工具调用总数。 */
  toolUses: number
  /** 其中报错的(`is_error`),以及两个最值得单独看的来源。 */
  toolErrors: number
  errBash: number
  /** Edit 报错基本等于 old_string 没对上 —— 一次白读 + 一次白写。 */
  errEdit: number
  /** 带工具调用的助手消息数,以及这些消息里的工具总数。比值 = 平均并行度。 */
  toolBatches: number
  toolsInBatches: number
  /** 走 shell 干了本该用工具的事,按类别。 */
  shellGrep: number
  shellEditSrc: number
  shellCat: number
  /** 与上面配对的分母:真正用了 Grep / Read 工具的次数。 */
  grepTool: number
  readTool: number
  /** 同一会话里同一个文件被重复读的**多余**次数(读 3 次 = 多余 2 次)。 */
  rereads: number
  /** 助手消息按本地小时(键是 `0`–`23`)。稀疏存,大多数小时是 0。 */
  hours: Record<string, number>
  /** effort 档位 → 请求数。 */
  effort: Record<string, number>
  /** 每个人机会话的对话轮数(用户真正发话的次数),升序。用来估分位。 */
  turns: number[]
  /** 出现过 compact 的会话数(靠 `system` + `subtype: compact_boundary` 认,不猜文本)。 */
  compacted: number
  /** `system` + `subtype: api_error` 的条数 —— 网络/服务端抖动,重试是要重付钱的。 */
  apiErrors: number
}

export function emptyHabits(): UsageHabits {
  return {
    sessions: 0,
    backgroundSessions: 0,
    toolUses: 0,
    toolErrors: 0,
    errBash: 0,
    errEdit: 0,
    toolBatches: 0,
    toolsInBatches: 0,
    shellGrep: 0,
    shellEditSrc: 0,
    shellCat: 0,
    grepTool: 0,
    readTool: 0,
    rereads: 0,
    hours: {},
    effort: {},
    turns: [],
    compacted: 0,
    apiErrors: 0
  }
}

// ── 单个会话文件扫出来的东西(`main/usage-scan.ts` 的产出)────────────────────────
//
// 为什么这三个形状住在 **shared** 而不是产出它们的 `main/usage-scan.ts` 里:它们同时是
// **线协议**的一部分 —— 远程项目的 jsonl 在 VM 里,由节点跑 `scanTranscript` 后把摘要经
// `usage.scan` 报回来(见 main/harness-fs.ts)。而 `main/harness-fs.ts` 不能 import
// `main/*`(那是一条反向依赖:渲染层也 import harness-fs)。所以「两侧共用的形状」放 shared,
// 「怎么算出来的」留在 main —— 和 `TranscriptItem`(shared) vs `transcript-parse.ts`(main)
// 同一个分法。

/** 一个文件扫出来的一行:同一天 + 同一个模型的合计。 */
export interface LedgerRow {
  /** 本地日期 `YYYY-MM-DD`。 */
  day: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite1h: number
  cacheWrite5m: number
  requests: number
  /**
   * 这一行是不是「长 prompt 档」的请求(只对按 prompt 长度分档计价的模型才会出现,见
   * {@link longPromptAbove})。同一天同一模型的长短两档**分两行**存 —— 分档是逐请求的,合进一行
   * 就再也分不开了。不分档的模型永远不带这个字段。
   */
  longPrompt?: true
}

/**
 * 一个会话文件的习惯统计。汇总时把它们相加(见 {@link UsageHabits})。
 *
 * 为什么要落进缓存:重扫 838 个文件要 1.5 秒,而这些数每次都得重算。跟着 rows/hist 一起缓存,
 * 代价是每份多几十字节。
 */
export interface FileHabit {
  turns: number
  compacted: boolean
  apiErrors: number
  toolErrors: number
  errBash: number
  errEdit: number
  toolBatches: number
  toolsInBatches: number
  toolUses: number
  shellGrep: number
  shellEditSrc: number
  shellCat: number
  grepTool: number
  readTool: number
  rereads: number
  /** 小时 → 请求数,稀疏。 */
  hours: Record<string, number>
  effort: Record<string, number>
}

/**
 * 一份 jsonl 的全部产出。用量账本的缓存里存的就是它(外加 mtime/size)。
 *
 * ⚠️ 这个形状是**线协议**的一部分(`usage.scan` 的回包)。改字段就要一起改 `remote-fs.ts` 的
 * `usageDigest` coerce —— 少改一处的表现是「远程那台的账悄悄少一块」。
 */
export interface UsageDigest {
  rows: LedgerRow[]
  /** 上下文大小直方图,长度**必须**是 {@link CONTEXT_BUCKETS}`.length`。 */
  hist: number[]
  /** 这个会话的启动目录(日志里第一条 `cwd`)。项目归属靠它,拿不到才退回从目录名猜。 */
  cwd?: string
  habit: FileHabit
}

export function emptyFileHabit(): FileHabit {
  return {
    turns: 0,
    compacted: false,
    apiErrors: 0,
    toolErrors: 0,
    errBash: 0,
    errEdit: 0,
    toolBatches: 0,
    toolsInBatches: 0,
    toolUses: 0,
    shellGrep: 0,
    shellEditSrc: 0,
    shellCat: 0,
    grepTool: 0,
    readTool: 0,
    rereads: 0,
    hours: {},
    effort: {}
  }
}

/** {@link FileHabit} 里那些「相加就对了」的计数格。coerce 和汇总都按这张表走,少一格就是少一块账。 */
export const HABIT_COUNTERS = [
  'turns',
  'apiErrors',
  'toolErrors',
  'errBash',
  'errEdit',
  'toolBatches',
  'toolsInBatches',
  'toolUses',
  'shellGrep',
  'shellEditSrc',
  'shellCat',
  'grepTool',
  'readTool',
  'rereads'
] as const

// ── 上下文直方图 ───────────────────────────────────────────────────────────────
//
// 分位数没法从聚合结果反推,但把每次请求的原始值都存下来也不现实(7 天 1.5 万次,而缓存是要落盘
// 的)。折中:每个文件存一个对数刻度的直方图,合并时逐桶相加,分位数在桶内线性插值。
// 误差是桶宽的一半,而这个数字的用途是「我的上下文大概多大」,差几 K 无所谓。

/** 直方图桶的上界(token),最后一个桶是 1M 以上。 */
export const CONTEXT_BUCKETS = [
  8_000, 16_000, 32_000, 64_000, 96_000, 128_000, 192_000, 256_000, 320_000, 400_000, 500_000,
  640_000, 800_000, 1_000_000, Number.POSITIVE_INFINITY
] as const

export function contextBucketIndex(tokens: number): number {
  for (let i = 0; i < CONTEXT_BUCKETS.length; i++) if (tokens < CONTEXT_BUCKETS[i]!) return i
  return CONTEXT_BUCKETS.length - 1
}

/** 从合并后的直方图估分位数。桶内按线性插值,空直方图给全 0(而不是 NaN)。 */
export function percentilesFrom(hist: ReadonlyArray<number>): ContextPercentiles {
  const total = hist.reduce((a, b) => a + b, 0)
  if (total === 0) return { p50: 0, p75: 0, p90: 0, p99: 0 }
  const at = (q: number): number => {
    const target = total * q
    let seen = 0
    for (let i = 0; i < hist.length; i++) {
      const n = hist[i] ?? 0
      if (seen + n >= target && n > 0) {
        const lo = i === 0 ? 0 : CONTEXT_BUCKETS[i - 1]!
        const hi = CONTEXT_BUCKETS[i]!
        // 最后一个桶没有上界 —— 报它的下界,别报 Infinity。
        if (!Number.isFinite(hi)) return lo
        return Math.round(lo + ((target - seen) / n) * (hi - lo))
      }
      seen += n
    }
    return 0
  }
  return { p50: at(0.5), p75: at(0.75), p90: at(0.9), p99: at(0.99) }
}

// ── 显示 ───────────────────────────────────────────────────────────────────────

/** `3768529241` → `3.77 G`。桌面和设置页共用,免得两块屏把同一个数写成不同样子。 */
export function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} G`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)} K`
  return String(Math.round(n))
}

/** `2792.7` → `$2,793`;不到 10 块的给两位小数(不然 $0 看着像没花钱)。 */
export function fmtUsd(n: number): string {
  if (n < 10) return `$${n.toFixed(2)}`
  return `$${Math.round(n).toLocaleString('en-US')}`
}

/** `0.984` → `98.4%`。 */
export function fmtPct(ratio: number, digits = 1): string {
  return `${(ratio * 100).toFixed(digits)}%`
}

/**
 * 缓存命中率 = 缓存读 / 所有喂进去的输入。
 *
 * 分母含缓存写:那部分是「这次写进缓存、以后才能命中」的,算作没命中是对的 —— 它这一次确实
 * 按写入价付了钱。
 */
export function hitRate(b: Readonly<UsageBucket>): number {
  const fed = b.input + b.cacheRead + b.cacheWrite1h + b.cacheWrite5m
  return fed > 0 ? b.cacheRead / fed : 0
}

/**
 * `-Users-someone-workspace-selena` → `selena`。
 *
 * ⚠️ **这是在猜**,而且是最后的兜底。目录名是 cwd 把所有非字母数字换成 `-` 得到的,有损且不可
 * 逆:`ops-mcp` 和 `sre/mcp` 落到同一个 slug,单看名字只能猜出末段(于是 `ops-mcp` 猜成 `mcp`)。
 *
 * **正常情况下轮不到它** —— 会话日志每条消息都带 `cwd` 字段(实测 6.3 万行,一条不缺),所以真实
 * 路径是读得到的,走 `pathLabel`。这个函数只兜「文件里一条 cwd 都没读到」的残缺日志。
 *
 * `depth` 同 `pathLabel`,撞名时往前多带一段。
 */
export function projectLabel(slug: string, depth = 1): string {
  const parts = slug.split('-').filter(Boolean)
  if (parts.length === 0) return slug
  return parts.slice(Math.max(0, parts.length - depth)).join('-')
}

/**
 * `/Users/x/workspace/ops-mcp` → `ops-mcp`;`depth=2` → `workspace/ops-mcp`。
 *
 * 和 `projectLabel` 的区别是这里拿到的是**真路径**,分段准确 —— `ops-mcp` 就是 `ops-mcp`,不会
 * 被拆成 `mcp`。`depth` 在撞名时往前多带一段。
 */
export function pathLabel(path: string, depth = 1): string {
  const parts = path.split('/').filter(Boolean)
  if (parts.length === 0) return path
  return parts.slice(Math.max(0, parts.length - depth)).join('/')
}

/** `/Users/x/workspace/selena` → `~/workspace/selena`(不在家目录下就原样给)。 */
export function homePath(path: string, home: string): string {
  if (!home) return path
  const h = home.endsWith('/') ? home.slice(0, -1) : home
  return path === h || path.startsWith(`${h}/`) ? `~${path.slice(h.length)}` : path
}

// ── 建议 ───────────────────────────────────────────────────────────────────────
//
// 规则式,**不是**让模型现编的。理由:这块要在面板里长期挂着,每次看到的话必须是同一套判断;
// 而且每条都得能指回一个具体数字 —— 说不出「因为你的 X 是 Y」的建议不如不给。
//
// 三条自我约束:
//   * 不劝人降级模型。用哪个模型是他的取舍,这里只报事实(占比多少),不说"你应该换 haiku"。
//   * 数字不到样本量就不给结论(请求太少时缓存命中率没有意义)。
//   * 好消息也要说 —— 只报警的面板会被关掉。

export type AdviceTone = 'good' | 'info' | 'warn'

export interface UsageAdvice {
  id: string
  tone: AdviceTone
  /** 一句话结论(加粗那半句)。 */
  head: string
  /** 展开的解释。 */
  body: string
}

/** 够不够格下结论 —— 低于这个请求数,占比和命中率都只是噪声。 */
const ADVICE_MIN_REQUESTS = 50

export function usageAdvice(d: {
  source: UsageSource
  total: UsageBucket & CostParts
  days: ReadonlyArray<UsageDay>
  projects: ReadonlyArray<UsageSlice>
  models: ReadonlyArray<UsageSlice>
  context: ContextPercentiles
  savedUsd: number
}): UsageAdvice[] {
  const out: UsageAdvice[] = []
  const t = d.total
  const { rulesFile } = USAGE_SOURCES[d.source]
  if (t.requests < ADVICE_MIN_REQUESTS) {
    return [
      {
        id: 'too-few',
        tone: 'info',
        head: '样本还太少',
        body: `近 ${WINDOW_DAYS} 天只有 ${t.requests} 次请求 —— 再用几天,这里才说得出有意义的话。`
      }
    ]
  }

  const usd = t.usd
  const readShare = usd > 0 ? t.usdCacheRead / usd : 0
  const hit = hitRate(t)

  // ① 最大的一笔开销在哪。这是整块面板要回答的主问题,所以永远排第一。
  if (readShare >= 0.4) {
    out.push({
      id: 'context-dominates',
      tone: 'info',
      head: `${Math.round(readShare * 100)}% 的额度花在「重读上下文」上`,
      body: `每次请求平均要带 ${fmtTokens(d.context.p50)} token 的历史进去(十次里有一次超过 ${fmtTokens(d.context.p90)})。想省额度,最有效的一件事是让单次上下文更小:早点 /compact、精简 ${rulesFile}、别把用不到的 MCP 常驻。`
    })
  }

  // ② 好消息。缓存省下的钱数额很大,不说反而奇怪。
  if (hit >= 0.8 && d.savedUsd > 0) {
    out.push({
      id: 'cache-working',
      tone: 'good',
      head: `缓存替你省下了约 ${fmtUsd(d.savedUsd)}`,
      // 倍数按实付现算:缓存读的折扣因模型而异(0.1× / 0.05× / 0.025×),写死一个数必然错一半人。
      body: `命中率 ${fmtPct(hit)}${t.usdCacheRead > 0 ? ` —— 这些重读如果全按原价算要多花约 ${Math.round(d.savedUsd / t.usdCacheRead)} 倍` : ''}。会话中途改 ${rulesFile}、增删 MCP 工具、换模型都会让缓存整段作废,尽量别在长会话里做。`
    })
  } else if (hit < 0.6) {
    out.push({
      id: 'cache-cold',
      tone: 'warn',
      head: `缓存命中率只有 ${fmtPct(hit)}`,
      body: `偏低。常见原因:会话开得碎(每次都要重新建缓存)、或者会话中途改了 ${rulesFile} / MCP 工具集 / 模型 —— 这三件事都会让已经建好的缓存整段作废。`
    })
  }

  // ③ 缓存写的档位。1h 档写入溢价 2×,5m 只有 1.25×,差 60%。
  const writeTotal = t.cacheWrite1h + t.cacheWrite5m
  if (writeTotal > 0 && t.cacheWrite1h / writeTotal >= 0.8) {
    out.push({
      id: 'cache-ttl',
      tone: 'info',
      head: '缓存写的几乎全是 1 小时档',
      body: `${fmtTokens(t.cacheWrite1h)} token(占 ${fmtPct(t.cacheWrite1h / writeTotal, 0)})。1 小时档的写入溢价是 2×,5 分钟档只有 1.25×。跨会话保温划算,但开完就关的短会话是在白付这 60%。`
    })
  }

  // ④ 花在哪个项目。集中度高的时候才值得说 —— 平均分布说了等于没说。
  const top = d.projects[0]
  if (top && usd > 0 && top.usd / usd >= 0.5) {
    out.push({
      id: 'top-project',
      tone: 'info',
      head: `${Math.round((top.usd / usd) * 100)}% 花在「${top.label}」上`,
      body: `${fmtBucketUsd(top)} / ${fmtBucketUsd(t)},共 ${top.requests} 次请求。`
    })
  }

  // ⑤ 模型分布。**只报事实,不劝降级** —— 用哪个模型是他的取舍。
  const topModel = d.models[0]
  if (topModel && d.models.length > 1 && usd > 0) {
    const rest = d.models.slice(1).reduce((a, m) => a + m.requests, 0)
    out.push({
      id: 'model-mix',
      tone: 'info',
      head: `${Math.round((topModel.usd / usd) * 100)}% 的额度走 ${topModel.key}`,
      body:
        `另外 ${d.models.length - 1} 个型号合计 ${rest} 次请求。` +
        (t.unpricedRequests > 0 ? `其中 ${t.unpricedRequests} 次价格未知,没算进这个比例。` : '')
    })
  }

  // ⑥ 今天比平时快多少。它回答的是「照这个速度会不会撞顶」。
  const past = d.days.slice(0, -1).filter((x) => x.requests > 0)
  const today = d.days[d.days.length - 1]
  if (today && past.length >= 3) {
    const avg = past.reduce((a, x) => a + x.usd, 0) / past.length
    const hoursIn = new Date().getHours() + new Date().getMinutes() / 60
    // 按已经过去的钟点外推今天的全天量 —— 早上八点拿当日累计去比日均,永远得出"今天很闲"。
    const projected = hoursIn > 0.5 ? (today.usd / hoursIn) * 24 : today.usd
    if (avg > 0 && projected >= avg * 1.5) {
      out.push({
        id: 'today-hot',
        tone: 'warn',
        head: '今天的速度明显快于这周平均',
        body: `照现在的节奏外推,今天大约会到 ${fmtUsd(projected)},而这周日均 ${fmtUsd(avg)}。7 天那格的余量按这个速度会比往常更早见底。`
      })
    }
  }

  return out
}

// ── 习惯建议 ───────────────────────────────────────────────────────────────────
//
// 和上面的 `usageAdvice` 同一套自我约束(规则式、每条都能指回一个具体数字、好消息也要说),外加
// 两条这块特有的:
//
// ④ **说清主语**。日志里的工具调用是助手发的,不是用户敲的。「86% 的搜索走了 shell」描述的是
//    助手的行为 —— 但钱是用户付的,而且用户手上有抓手(CLAUDE.md 的纪律、hook),所以照样要报,
//    只是文案不能写成「你老是用 grep」。
//
// ⑤ **每条都要给得出下一步**。说完现象就得说「那我该干嘛」,否则这块和一张体检报告没区别。

/** 样本门槛:人机会话少于这个数,下面这些比例都只是噪声。 */
const HABIT_MIN_SESSIONS = 5

/** 从升序数组里取分位,空数组给 0。 */
function quantile(sorted: ReadonlyArray<number>, q: number): number {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0
}

/**
 * 「我该改什么、该保持什么」。
 *
 * tone 就是分组依据:`good` = 保持,`warn` = 值得改,`info` = 只报事实不下判断。
 */
export function habitAdvice(h: UsageHabits, context: ContextPercentiles): UsageAdvice[] {
  const out: UsageAdvice[] = []
  if (h.sessions < HABIT_MIN_SESSIONS) {
    return [
      {
        id: 'habit-too-few',
        tone: 'info',
        head: '还看不出习惯',
        body: `近 ${WINDOW_DAYS} 天只有 ${h.sessions} 个对话会话(Selena 自己跑的 ${h.backgroundSessions} 个后台会话不算)。再用几天再来看这块。`
      }
    ]
  }

  // ① 搜索走 shell 还是走工具。分母是「所有搜索」,只有占比高时才说 —— 偶尔用 grep 不是问题。
  const searches = h.shellGrep + h.grepTool
  if (searches >= 50 && h.shellGrep / searches >= 0.6) {
    out.push({
      id: 'habit-shell-search',
      tone: 'warn',
      head: `${Math.round((h.shellGrep / searches) * 100)}% 的代码搜索是用 shell 的 grep 做的`,
      body: `${h.shellGrep} 次走 shell,${h.grepTool} 次走 Grep 工具。差别不在快慢:Grep 的结果在 Selena 里是可以点开跳到那一行的,shell 出来的只是一段纯文本。想扳过来,在 CLAUDE.md 里写一条「搜代码一律用 Grep 工具」比每次口头提醒管用。`
    })
  }

  // ② 用 shell 改文件。**这条用户自己的 CLAUDE.md 里往往已经写了纪律**,所以它回答的是「落住了没」。
  if (h.shellEditSrc >= 20) {
    out.push({
      id: 'habit-shell-write',
      tone: 'warn',
      head: `有 ${h.shellEditSrc} 次是用 shell 改的文件`,
      body: `sed -i / perl -i / 重定向盖写(不含 heredoc —— 那些多半只是跑段临时脚本,没算进来)。这类改动在 Selena 里只显示成一段不透明的脚本,而 Edit 会渲染成结构化 diff —— review 的成本被转移给了你。要拦住它,settings.json 里加个 PreToolUse hook 比写进提示词硬。`
    })
  }

  // ③ 重复读同一个文件。**每读一次就把整份内容再塞一次上下文**,而上下文重读正是最大的那笔开销。
  if (h.rereads >= 50) {
    out.push({
      id: 'habit-reread',
      tone: 'warn',
      head: `同一个会话里把同一个文件重复读了 ${h.rereads} 次`,
      body: `这是「多余」的那部分(一个文件读 3 次算 2 次多余)。每读一次,整份内容就再进一次上下文,而你的单次上下文中位数已经是 ${fmtTokens(context.p50)} token。会话拖长了容易这样 —— 到了这个份上不如开个新会话,把结论带过去。`
    })
  }

  // ④ 长会话不 compact。两个条件都要:会话确实长,而且确实没 compact 过。
  const p90turns = quantile(h.turns, 0.9)
  if (p90turns >= 8 && h.compacted / h.sessions < 0.15) {
    out.push({
      id: 'habit-no-compact',
      tone: 'warn',
      head: `长会话基本没 compact 过`,
      body: `十次对话里有一次会超过 ${p90turns} 轮,但 ${h.sessions} 个会话里只有 ${h.compacted} 个 compact 过。上下文是一路涨上去的,而 p90 已经到 ${fmtTokens(context.p90)} token —— 长会话主动 /compact 一次,后面每一轮都便宜。`
    })
  }

  // ⑤ 作息。这是这块里唯一一条主语真的是**用户本人**的。
  const hoursTotal = Object.values(h.hours).reduce((a, b) => a + b, 0)
  const night = Object.entries(h.hours)
    .filter(([k]) => Number(k) >= 23 || Number(k) < 6)
    .reduce((a, [, v]) => a + v, 0)
  if (hoursTotal >= 200 && night / hoursTotal >= 0.12) {
    out.push({
      id: 'habit-night',
      tone: 'warn',
      head: `${Math.round((night / hoursTotal) * 100)}% 的请求发生在 23:00–06:00`,
      body: `近 ${WINDOW_DAYS} 天有 ${night} 次。这块看不出代码质量,只报时间分布 —— 如果不是有意安排的,值得留意一下作息。`
    })
  }

  // ⑥ 好消息:工具用得准。出错率低意味着很少走回头路,这部分钱没白花。
  if (h.toolUses >= 200) {
    const rate = h.toolErrors / h.toolUses
    if (rate < 0.03) {
      out.push({
        id: 'habit-low-error',
        tone: 'good',
        head: `工具调用的出错率只有 ${fmtPct(rate)}`,
        body: `${h.toolUses} 次调用里错了 ${h.toolErrors} 次(Bash ${h.errBash}、Edit ${h.errEdit})。每次报错都要多跑一轮才能回到正轨,这个比例低说明基本没走回头路 —— 保持。`
      })
    } else {
      out.push({
        id: 'habit-error-rate',
        tone: 'warn',
        head: `工具调用出错率 ${fmtPct(rate)}`,
        body: `${h.toolUses} 次里错了 ${h.toolErrors} 次,其中 Bash ${h.errBash} 次、Edit ${h.errEdit} 次。Edit 报错基本都是 old_string 没对上 —— 一次白读加一次白写,而且错完还得再读一遍文件。`
      })
    }
  }

  // ⑦ 服务端抖动。**不是用户的问题**,但它解释了一部分白花的钱,不说的话这笔账对不上。
  if (h.apiErrors >= 30) {
    out.push({
      id: 'habit-api-errors',
      tone: 'info',
      head: `期间有 ${h.apiErrors} 次 API 报错`,
      body: '服务端或网络抖动,不是用法问题。但重试要重新把上下文送一遍,这部分钱是白花的 —— 报在这里只是让账对得上。'
    })
  }

  // ⑧ effort 的账。**只报事实**:用哪档是他的取舍,这里不劝人降。
  const effortTotal = Object.values(h.effort).reduce((a, b) => a + b, 0)
  const xhigh = h.effort['xhigh'] ?? 0
  if (effortTotal >= 200 && xhigh / effortTotal >= 0.2) {
    out.push({
      id: 'habit-effort',
      tone: 'info',
      head: `${Math.round((xhigh / effortTotal) * 100)}% 的请求跑在 xhigh 档`,
      // body 是当纯文本渲染的(见 UsageAdviceList),别在这儿写 markdown —— 星号会原样露在界面上。
      body: `共 ${xhigh} 次。想多了确实更贵,这是取舍不是毛病;但会话中途改 effort 会让已经建好的缓存整段作废 —— 要换就在开新会话时换。`
    })
  }

  return out
}

/**
 * slug 还原成一条给人看的路径(tooltip 用):`-Users-x-workspace-selena` → `~/workspace/selena`。
 *
 * 同样是猜 —— 分隔符全被抹成 `-` 了,所以 `ops-mcp` 会还原成 `sre/mcp`。**当提示看,别当真路径**;
 * 它的用途只是让人分清两个同名项目是哪个,这一点它做得到。
 */
export function projectPathHint(slug: string): string {
  const parts = slug.split('-').filter(Boolean)
  if (parts[0] === 'Users' && parts.length > 2) return `~/${parts.slice(2).join('/')}`
  return `/${parts.join('/')}`
}
