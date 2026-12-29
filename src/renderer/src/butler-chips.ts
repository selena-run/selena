// ─────────────────────────────────────────────────────────────────────────────
// 秘书简报的快捷 chips —— 候选池 + 按使用频率的抽样。纯逻辑,渲染在 settings.tsx。
// ─────────────────────────────────────────────────────────────────────────────
//
// 原先那一排是**写死的 4 颗 JSX**。改成池子 + 抽样,理由是它本来就是"她递到手边的东西":
// 递什么该跟着你平时真点的东西走,而不是四条永不变的摆设。
//
// 两条判据决定了这里的算法长相:
//
// ① **纯按频率会锁死**。排前面 → 被点 → 更前面;新加一颗(比如「放点音乐」)永远轮不到,
//    因为它的初始计数是 0。所以打分之后不是取 top-k,而是**按权重比例随机抽 k 颗**
//    (Gumbel top-k,见 pickChips):高频的多数时候在,但每次都有小概率给冷门的让位。
//
// ② **抽样必须可复现**。随机数如果用 Math.random(),同一排 chips 会在每次 re-render
//    (她回一句话、待裁决多一条、快照广播一次)当场重排 —— 手指正要点的那颗跑掉了。
//    所以种子是 `当天 + 时段`(chipSeedOf):一个时段内恒定,跨过 7:00 / 12:30 / 19:00 / 20:00
//    换一批,第二天又是新的一批。副作用是 e2e 也能断言(见 offline.mjs 的 G6/G6b)。
//    ⚠️ 时段加分也必须按 slot 算、不能按钟点算,否则两套边界不对齐、同一段里会跳一次 ——
//    见 inSlots。
//
// 频率数据存在秘书 sidecar 的 `chipUses`(main 权威、只由 main 写),**不在** selena-state
// 那个 blob 里 —— 那个 blob 由渲染层整块覆写,详见 main/butler.ts 文件头的同一条理由。

import { CHIP_SLOTS } from '../../shared/butler'

/** 一排最多几颗(定义在 shared/butler.ts:主进程校验钉位格号也用它)。 */
export { CHIP_SLOTS }

/**
 * 频率的**半衰期**:一颗 chip 上次被点之后,权重每 14 天掉一半。
 *
 * 为什么要衰减而不是纯计数:三个月前那阵天天点的东西,不该继续压着这周真在用的。14 天
 * ≈ 两个迭代,足够让"这两周在干什么"浮上来,又不至于上周点过的下周就忘了。
 */
export const HALF_LIFE_DAYS = 14

/**
 * 冷启动先验:算分时权重恒 +1(见 scoreOf 的 log(w + PRIOR))。
 *
 * 它同时管两件事:①一颗都没点过时全池 log(1)=0、等概率,不会因为池子顺序有偏;
 * ②log 的定义域不含 0,不加它第一次算分就是 -Infinity。
 */
export const PRIOR = 1

/**
 * 随机的强弱(softmax 温度)。分数除以它再叠 Gumbel 噪声:T→0 退化成"纯按频率排序"
 * (锁死),T 越大越随机。1 = 让"点过 5 次"和"没点过"之间的差(log6≈1.79)比噪声的
 * 尺度(Gumbel 标准差≈1.28)略大一点 —— 常点的那颗多数时候在,但不是永远在。
 */
export const TEMPERATURE = 1

/** 时段偏好的加分幅度。刻意小于频率能拉开的差:它是"这个钟点更应景",不是硬规则。 */
const SLOT_BONUS = 0.8

/**
 * **新面孔加成**:一颗从没被点过的 chip(衰减后权重恰好 0)额外加这么多分。
 *
 * 它治的是"从没点过的东西怎么和点过一次、但那是一个月前的东西比"——答案是前者优先,那才是
 * 探索。0.5 压得过"一个月前点过一次"(log(1.23)≈0.2),但远压不过真高频(点过 5 次≈1.79);
 * 点过一次就自动退出。
 *
 * ⚠️ **它治不了"新加的 chip 第一次没被看见"** —— 实测发现的:全新装机(或刚上线)时**每一颗**
 * 的权重都是 0,这项加分对所有人同时生效,等于没加。那个问题由下面的 debut 保底位解决。
 */
const NEW_BONUS = 0.5

/**
 * **新面孔的保底位**:刚进池子、还一次没被点过的 chip,占住最后一个槽,不参加抽签。
 *
 * 为什么必须是确定性的而不是"多加点分" —— 用户的原话是"没有看到放点音乐"。它上线当晚,那个
 * 时段的种子恰好没抽中它(概率上完全正常:非 pin 的 3 个槽 / 8 颗候选),于是这个刚做好的功能
 * 在界面上**根本不存在**。任何概率方案都不保证"第一次能被看见",而"被看见一次"是它拿到第一次
 * 点击、进而参与频率排序的**前提**。所以这里不讲概率:给它一个位置,直到你点过它一次。
 *
 * 三条边界:①只认 `since` 在 {@link DEBUT_DAYS} 天内的(老面孔不占位);②被点过一次就退出
 * (`w > 0`);③同时有多颗新面孔时按"新→旧、再按池子顺序"排队,一次只放一颗 —— 一整排都是
 * 新面孔就把这一排变成了公告板,那和"按你的使用频率递东西"是反的。
 */
const DEBUT_DAYS = 7

export type ChipKind = 'ask' | 'fill' | 'act'

/**
 * 一天里的五段 —— 边界照用户的作息:上班 10:00(10:10 早会)、午休 12:30–14:00、19:00 下班、
 * 晚上最多加到 20:00。
 *
 * 两处刻意分细的地方,都是被"加分说不通"逼出来的:
 *   * `evening` 只有 19:00–20:00 那一小时(加班),20:00 之后是 `night` —— 加班时「放点音乐」
 *     说得通,半夜两点不;
 *   * `dawn`(00:00–07:00)从 `morning` 里切出来 —— 不切的话凌晨两点也算"上午",于是那时候
 *     「梳理今天」「放点音乐」照样被抬着(第一版就是这样,单测当场逮到)。
 *
 * 五档也是**种子**的档数 —— 一天换五批。
 */
export type DaySlot = 'dawn' | 'morning' | 'afternoon' | 'evening' | 'night'

/** 某颗 chip 的使用记账:`w` 是衰减后累加的权重,`at` 是上次点的时刻(epoch ms)。 */
export interface ChipUse {
  w: number
  at: number
}

/** 渲染时才知道的上下文 —— show / bonus / 文案都可能要看它。 */
export interface ChipCtx {
  /** 现在(注入而非现取,好让单测把钟拨到任意时刻)。 */
  now: Date
  /** 待裁决条数:扫描那一槽的两副面孔(有候选 → 「看待裁决 · N」)。 */
  proposals: number
}

export interface ChipDef {
  /**
   * 稳定 id。计数按它索引,所以**改文案不能改 id**(改了等于把这颗的历史清零),
   * 反之删掉一颗时它在 chipUses 里的残留会被 coerce 留着,无害。
   */
  id: string
  /** 常量文案,或按上下文算(扫描那颗要显示待裁决条数)。 */
  label: string | ((ctx: ChipCtx) => string)
  /** ask=直接替你问出去 / fill=把话填进输入框等你补 / act=本地动作(不烧模型回合)。 */
  kind: ChipKind
  /** ask 与 fill 的那句话。act 不用(动作由 id 分派)。 */
  payload?: string
  /** 什么时候这颗根本不该出现。缺省 = 一直在池子里。 */
  show?: (ctx: ChipCtx) => boolean
  /**
   * **不参加抽样**,固定占第 `pin` 个位置(0 起)。
   *
   * 谁能钉:
   *   * 内置的只有第 2 格的 `scan-inbox` —— **结构性的**:它是「她替你看着」在界面上唯一的手动入口
   *     (待裁决那节空了会整节不渲染)。让它参加抽样 = 有时候整个应用里没有一个地方能打开待裁决。
   *   * 插件的 chip 只由**用户**钉(`ButlerSnapshot.chipPins`,见 pluginChipDefs)。升级前他点名钉过的
   *     三颗(2026-08-11:"这两个功能我比较常用,放在红线这儿吧",加上插件的扫描入口)由 main 的
   *     butler-legacy.ts 原样迁进他的设置。它们不是抽样能替代的:抽样保证的是"多数时候在",
   *     而他要的是"每次伸手都在那儿"。
   *
   * 同一格两颗钉:池子里排前的赢,另一颗这一排不出(见 pickChips)。
   *
   * ⚠️ pin 是有代价的,别再往上加:4 个槽里 3 个被占死之后,只剩 1 个抽样位,而**新面孔的
   * 保底位直接失效**(debut 要求富余槽位 > 1,见 pickChips)。也就是说这个池子暂时退化成
   * "三颗固定 + 一颗轮换";再 pin 第四颗就等于把 CHIP_POOL 和抽样算法整个作废了。
   */
  pin?: number
  /** 这个钟点的应景加分(不是硬开关)。 */
  bonus?: (ctx: ChipCtx) => number
  /**
   * 这颗**是哪天进池子**的(YYYY-MM-DD)。只有一个用途:新面孔的保底位(见 DEBUT_DAYS)。
   *
   * 加新 chip 时填上当天日期,它就会被保证露面直到你点它一次;不填 = 老面孔,只走抽样。
   * 过了 DEBUT_DAYS 天它自动退化成普通候选(不需要回来删这个字段)。
   */
  since?: string
}

/** 落盘的记账表:chip id → 使用记录。 */
export type ChipUses = Record<string, ChipUse>

// ── 时段 ─────────────────────────────────────────────────────────────────────

/** 7:00 前=凌晨,12:30 前=上午(含早会),19:00 前=下午,20:00 前=晚上(加班),之后=深夜。 */
export function slotOf(now: Date): DaySlot {
  const mins = now.getHours() * 60 + now.getMinutes()
  if (mins < 7 * 60) return 'dawn'
  if (mins < 12 * 60 + 30) return 'morning'
  if (mins < 19 * 60) return 'afternoon'
  if (mins < 20 * 60) return 'evening'
  return 'night'
}

/**
 * 抽样的种子:`YYYY-MM-DD|slot`。
 *
 * 同一个时段内**恒定** —— 这正是"手指要点的那颗不会跑掉"这条性质的来源(见文件头②)。
 * 跨过 7:00 / 12:30 / 19:00 / 20:00 / 零点自然换一批。
 */
export function chipSeedOf(now: Date): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}|${slotOf(now)}`
}

/**
 * 落在这几个**时段**里就给加分。
 *
 * ⚠️ 刻意按 slot 而不是按钟点(第一版是 `atHours(18, 23)` 那样的钟点区间)。理由是自洽:
 * 种子是按 slot 定的,而分数如果按钟点算,两套边界就不对齐 —— 同一个 slot 里跨过 18:00
 * 那一刻,种子没变但分数变了,那排会**莫名跳一次**,正是本文件头②要消灭的东西。按 slot
 * 说话之后,"同一时段内绝不重排"变成结构性的性质,而不是"恰好没跨到边界"。
 */
function inSlots(...slots: DaySlot[]): (ctx: ChipCtx) => number {
  return (ctx) => (slots.includes(slotOf(ctx.now)) ? SLOT_BONUS : 0)
}

// ── 候选池 ───────────────────────────────────────────────────────────────────

/**
 * 候选池。**收录判据**(加新条目照此,和 main/suggestions.ts 的兜底池同一套门槛):
 *
 *   ①他真的会为这件事点一下 —— 不是"功能展示";
 *   ②文案 ≤ 6 个汉字:一行放得下 4 颗,再长就换行(不会挤坏,但那排就不齐了);
 *   ③点下去**当场有下文** —— ask 立刻问出去、fill 把话填好、act 就地办完。
 *      点了只换来一句"你得先去授权/配置"的,不要放进来。
 *
 * 顺序只影响 pin 的落点和"两颗分数完全相同"时的次序,不影响概率。
 */
export const CHIP_POOL: ChipDef[] = [
  {
    id: 'today-review',
    label: '梳理今天',
    kind: 'ask',
    payload: '帮我梳理一下今天需要跟进的事',
    // 上班到午休这段是"今天怎么排"的时候;下午再问,今天已经过半了。
    bonus: inSlots('morning')
  },
  {
    // 待裁决有候选时才出现,钉第 2 位。没有候选时那一格让给用户钉在同一格的插件 chip(比如扫描入口,
    // 见 pluginChipDefs);同一格两颗钉时池子里排前的赢,见 pickChips。
    // id 叫 scan-inbox 是为了接上已有的记账(chipUses 按 id 索引)。
    id: 'scan-inbox',
    label: (ctx) => `看待裁决 · ${ctx.proposals}`,
    kind: 'act',
    show: (ctx) => ctx.proposals > 0,
    pin: 1
  },
  { id: 'book-meeting', label: '帮我约个会', kind: 'fill', payload: '帮我约个会:' },
  { id: 'recent-work', label: '最近在忙啥', kind: 'ask', payload: '看看我最近都在忙些什么' },
  {
    id: 'day-wrap',
    label: '今天干了啥',
    kind: 'ask',
    payload: '看看我今天都干了什么,帮我小结一下',
    since: '2026-08-04',
    bonus: inSlots('evening', 'night')
  },
  {
    id: 'tomorrow-meetings',
    label: '明天有啥会',
    kind: 'ask',
    payload: '看看我明天有哪些会',
    since: '2026-08-04',
    bonus: inSlots('evening', 'night')
  },
  { id: 'note-task', label: '记一件事', kind: 'fill', payload: '记一件事:', since: '2026-08-04' }
]

// ── 插件交来的 chip ──────────────────────────────────────────────────────────

/** 渲染层需要的那几个字段(= shared/plugins 的 PluginChipView;这里不 import,保持本文件无依赖)。 */
export interface PluginChipLike {
  key: string
  label: string
}

/**
 * 插件 chip → ChipDef。一律 `act`(点了走插件的 run,不经模型)。
 *
 * `pins` 是**用户**钉下的格子(`ButlerSnapshot.chipPins`,1 起;设置 → 秘书「快捷按钮」里点的)。插件自己带的
 * `suggestSlot` 在这里**不看** —— 4 个槽 pin 掉 3 颗之后只剩 1 个抽样位(见 ChipDef.pin 的 ⚠️),让每个插件
 * 自己要格子这排就整个写死了;所以它只是设置页上的一句建议,点了才进 `pins`(第 4 期 4.8,他 12-20 定的)。
 * 插件不在 / 插件说现在放不了(没交这颗)时它不进池,pin 也不占位。
 *
 * ⚠️ 钉住的插件 chip 刻意**没有 bonus**(原内置「放点音乐」的结论):前两版按钟点加分都漏掉了他真在写代码的
 * 钟点;「什么时候不该放」只有一个答案 —— 没戴耳机,由播放脚本自己的音频输出检查兜着,不是靠猜时间。
 */
export function pluginChipDefs(list: readonly PluginChipLike[], pins: Readonly<Record<string, number>> = {}): ChipDef[] {
  const builtin = new Set(CHIP_POOL.map((c) => c.id))
  const seen = new Set<string>()
  const out: ChipDef[] = []
  for (const p of list) {
    // 撞了内置 id / 重复的不收:记账按 id 索引,撞了就串账。插件 key 带「/」,正常撞不上。
    if (builtin.has(p.key) || seen.has(p.key)) continue
    seen.add(p.key)
    const slot = pins[p.key]
    const pinned = typeof slot === 'number' && Number.isInteger(slot) && slot >= 1 && slot <= CHIP_SLOTS
    out.push({ id: p.key, label: p.label, kind: 'act', ...(pinned ? { pin: slot - 1 } : {}) })
  }
  return out
}

/** 这一次抽样用的整个池子:内置的 + 插件交来的。 */
export function chipPoolWith(plugins: readonly PluginChipLike[], pins: Readonly<Record<string, number>> = {}): ChipDef[] {
  return [...CHIP_POOL, ...pluginChipDefs(plugins, pins)]
}

// ── 打分与抽样 ───────────────────────────────────────────────────────────────

/** FNV-1a 32 位散列 —— 给种子用(和 main/suggestions.ts 里那份同源,那边在主进程)。 */
function hashStr(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** 把散列摊成 (0,1) 开区间上的一个数 —— 0 和 1 都会让下面的 log 炸掉。 */
function unit(seed: string): number {
  let x = hashStr(seed)
  // 再搅一次(xorshift):`seed|id` 这种只差几个字符的输入,FNV 的低位相邻性太强。
  x ^= x << 13
  x ^= x >>> 17
  x ^= x << 5
  return ((x >>> 0) + 0.5) / 4294967296
}

/**
 * 衰减到"现在"的权重。点过一次记 `w=旧权重+1`,读的时候按距上次点的天数折一次
 * —— 只用一个 float + 一个时间戳就近似了"每次点击各自衰减"(穷人版 frecency)。
 */
export function decayedWeight(use: ChipUse | undefined, nowMs: number): number {
  if (!use || !Number.isFinite(use.w) || use.w <= 0) return 0
  const days = Math.max(0, (nowMs - use.at) / 86_400_000)
  if (!Number.isFinite(days)) return 0
  return use.w * Math.pow(0.5, days / HALF_LIFE_DAYS)
}

/** 点一次之后这颗的新记账(纯函数,好让调用方与单测都不必自己算衰减)。 */
export function noteUse(uses: ChipUses, id: string, nowMs: number): ChipUses {
  return { ...uses, [id]: { w: decayedWeight(uses[id], nowMs) + 1, at: nowMs } }
}

/**
 * 抽样用的分数 = 频率的对数 + 时段加分,除以温度,再叠一个 Gumbel 噪声。
 *
 * 取**最大的 k 个**等价于「按 exp(分数) 的比例无放回随机抽 k 颗」(Gumbel top-k /
 * Efraimidis–Spirakis)。比"排序后随机换掉一颗"干净:那种做法里第四名永远只是陪跑。
 *
 * 噪声的种子是 `seed|id` 而不是一条流水随机数 —— 这样池子里增删一颗,不会把其余每颗的
 * 抽签结果整体挪位(否则加一颗新 chip 会让这一整个时段的排布莫名换脸)。
 */
function scoreOf(chip: ChipDef, uses: ChipUses, seed: string, ctx: ChipCtx): number {
  const w = decayedWeight(uses[chip.id], ctx.now.getTime())
  // 没点过的那颗额外抬一点(NEW_BONUS):新加进池子的东西得先有机会被看见一次,否则它永远
  // 等不到第一次点击 —— 这是实测撞出来的,见 NEW_BONUS 的注释。
  const base = Math.log(w + PRIOR) + (w === 0 ? NEW_BONUS : 0) + (chip.bonus?.(ctx) ?? 0)
  const u = unit(`${seed}|${chip.id}`)
  const gumbel = -Math.log(-Math.log(u))
  return base / TEMPERATURE + gumbel
}

/**
 * 排在保底位上的那颗新面孔:`since` 在 DEBUT_DAYS 天内、且**一次都没被点过**的,
 * 按"新→旧、同一天按池子顺序"取第一颗。没有就回 null。
 *
 * 一次只放一颗 —— 同一天加进来五颗全占位的话,这一排就变成公告板了。它们照样参加抽样,
 * 只是"保证被看见一次"这件事排着队来:你点掉当前这颗(或七天过去),下一颗接上。
 */
function debutOf(candidates: ChipDef[], uses: ChipUses, ctx: ChipCtx): ChipDef | null {
  const nowMs = ctx.now.getTime()
  const fresh = candidates.filter((c) => {
    if (!c.since) return false
    if (decayedWeight(uses[c.id], nowMs) > 0) return false // 点过了 —— 它已经被看见过
    const born = Date.parse(`${c.since}T00:00:00`)
    if (!Number.isFinite(born)) return false
    const days = (nowMs - born) / 86_400_000
    return days >= 0 && days <= DEBUT_DAYS
  })
  if (fresh.length === 0) return null
  // `since` 新的先来;同一天进池的按池子顺序(candidates 已经是池子顺序,sort 是稳定的)。
  return [...fresh].sort((a, b) => (b.since ?? '').localeCompare(a.since ?? ''))[0]
}

/**
 * 挑出这一排要显示的 chips。
 *
 * 三种位置,优先级从硬到软:
 *   ① `pin` 的(扫描入口等)—— 不参加抽样,固定落在它的下标;
 *   ② **新面孔保底位**(见 DEBUT_DAYS)—— 占最后一个槽,直到你点过它一次;
 *   ③ 其余按 frecency + 随机抽样(见 scoreOf)填满剩下的槽。
 *
 * `seed` 决定随机的那一半:同一个 seed + 同一份 uses ⇒ 同一排(见 chipSeedOf)。
 */
export function pickChips(
  pool: ChipDef[],
  uses: ChipUses,
  seed: string,
  ctx: ChipCtx,
  slots = CHIP_SLOTS
): ChipDef[] {
  const visible = pool.filter((c) => !c.show || c.show(ctx))
  // 同一格两颗钉:池子里排前的赢(内置的排在插件前面),另一颗这一排不出 —— 也不掉进抽样,
  // 否则它会在别的格子里冒出来,位置感就没了。
  const taken = new Set<number>()
  const pinned = visible
    .filter((c) => typeof c.pin === 'number' && !taken.has(c.pin) && (taken.add(c.pin), true))
    .sort((a, b) => (a.pin ?? 0) - (b.pin ?? 0))
  const rest = visible.filter((c) => typeof c.pin !== 'number')
  // 保底位只在还有富余槽位时给。⚠️ 2026-08-11 之后这不再是"理论上":pin 有三颗,能放音乐的
  // 机器上只剩 1 个抽样位,debut 于是**整个失效**(4-3=1,不 > 1)。这是接受了的代价 ——
  // 保底位是为"新加的东西要被看见一次"设的,而现在被 pin 占住的恰好就是他点名要的那两颗。
  const debut = slots - pinned.length > 1 ? debutOf(rest, uses, ctx) : null
  const sampled = rest
    .filter((c) => c !== debut) // 别让它同时占抽样位和保底位
    .map((c) => ({ c, s: scoreOf(c, uses, seed, ctx) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, Math.max(0, slots - pinned.length - (debut ? 1 : 0)))
    .map((x) => x.c)
  const out = sampled
  if (debut) out.push(debut) // 最后一个槽 —— 不抢高频那几颗的位置感
  for (const p of pinned) out.splice(Math.min(p.pin ?? out.length, out.length), 0, p)
  return out.slice(0, slots)
}

/** chip 的当前文案(label 可能是个按上下文算的函数)。 */
export function labelOf(chip: ChipDef, ctx: ChipCtx): string {
  return typeof chip.label === 'function' ? chip.label(ctx) : chip.label
}
