// 账号用量那颗 pill 上显示哪几格、怎么念 —— 纯逻辑,**桌面和手机共用这一份**。
//
// 为什么在 shared 而不是各写一份:两块屏说的是同一件事(同一个账号的同一批窗口),
// 而"哪一格在左边""百分比取整还是抹零""几点重置"这些一旦分叉,同一时刻两块屏会给出
// 不一样的数字 —— 而人是拿它安排今天还能干多少活的。渲染各写各的(React / innerHTML),
// 判断只有这一处。
//
// 服务端只发它认的窗口(见 src/main/agent-helpers.ts 的 normalizeUsage):某些订阅根本
// 不返回 seven_day。所以这里挑窗口必须能退化,而不是画一格永远 0% 的假数据 —— 那比不显示
// 更糟,人会照着一个假的余量安排活。

import type { AccountUsage, UsageWindow } from './agent'

/**
 * 从模型 id 里抽出它的族名(opus/fable/sonnet/haiku)——大小写不敏感,子串匹配
 * (`tencent/claude-opus-4-6` 这类网关名字也认得出"opus")。认不出族名(比如网关那些非
 * Anthropic 的小模型:deepseek/qwen/glm)返回 null——那些模型压根不在订阅的用量窗口体系里,
 * 不该被拿去瞎配对。
 */
function modelFamily(modelId: string): string | null {
  const m = /opus|fable|sonnet|haiku/i.exec(modelId)
  return m ? m[0].toLowerCase() : null
}

/**
 * §10 第 3 条(2026-08-31 拍板 (a)):钉住的模型对应哪些候选墙——服务端把"某个模型族的
 * 周窗口"发成 `seven_day_opus`/`seven_day_sonnet` 这两个固定键,或者 `model:<展示名>`
 * (`model_scoped` 数组,给 Fable/Haiku 这类没有专属固定键的族)。用族名做大小写不敏感的
 * 子串匹配去找对应窗口,不是硬编码"opus → seven_day_opus"这种一对一映射——服务端换了
 * 窗口命名风格(或者加新族)时这条规则不用跟着改,只要键名里还带着族名。
 */
function pinnedModelLegs(usage: AccountUsage, pinnedModelIds: readonly string[]): UsageWindow[] {
  const families = new Set(pinnedModelIds.map(modelFamily).filter((f): f is string => f != null))
  if (families.size === 0) return []
  return usage.windows.filter((w) => {
    const key = w.key.toLowerCase()
    for (const f of families) if (key.includes(f)) return true
    return false
  })
}

/**
 * pill 上并排显示的窗口,**顺序固定**:5 小时在前、7 天在后,钉住模型对应的候选墙(如果有)
 * 排在最后。
 *
 * 不跟着服务端给的数组顺序走 —— 那个顺序没有契约,今天 five 在前不代表明天还在前,
 * 而两格的位置一旦会变,「左边那个是 5 小时」这条肌肉记忆就废了。
 *
 * `pinnedModelIds`(§10 第 3 条,2026-08-31 拍板):槽位能单独钉具体模型之后,「7 天」这
 * 一格不再是唯一的周额度墙——钉死用 Opus 的槽位撞的其实是 `seven_day_opus`,pill 却可能
 * 还在说"7 天 45%"(一片绿),而那个槽位每次都失败。调用方把"当前生效的那些模型"喂进来,
 * 对应的窗口(如果服务端发了)就会被纳入候选,让 {@link tightestLeg} 有机会挑出真正更紧张
 * 的那道墙。默认空数组——调用方不关心哪些模型被钉住时,行为和以前完全一样。
 * 传 `'all'` = 每个窗口都算墙:Codex 这类引擎报的窗口全是账号级的,时长也不限于 5 小时 / 7 天,漏掉哪个都会低报。
 *
 * 退化:少哪格就只剩另一格;一格都没有(只剩 model_scoped 之类)就拿第一个窗口顶上 ——
 * 总好过整颗 pill 消失,那看起来像坏了。
 */
export function pickUsageLegs(usage: AccountUsage | null, pinnedModelIds: readonly string[] | 'all' = []): UsageWindow[] {
  if (!usage || !usage.available || usage.windows.length === 0) return []
  const five = usage.windows.find((w) => w.key === 'five_hour') ?? null
  const week = usage.windows.find((w) => w.key === 'seven_day') ?? null
  const pinned = pinnedModelIds === 'all' ? usage.windows : pinnedModelLegs(usage, pinnedModelIds)
  const legs = [five, week, ...pinned].filter((w): w is UsageWindow => w != null)
  const seen = new Set<string>()
  const deduped = legs.filter((w) => {
    if (seen.has(w.key)) return false
    seen.add(w.key)
    return true
  })
  if (deduped.length > 0) return deduped
  const first = usage.windows[0]
  return first ? [first] : []
}

/**
 * 两个窗口里**更紧张**的那一个 —— 电脑端 pill 只画这一格。
 *
 * 为什么合并:两格并排是两根差不多的小条 + 两个无量纲的百分比,而"左边那个是 5 小时"这件事
 * 屏幕上一个字都没写(这个文件的注释自己承认过)。它要回答的问题只有一个 ——「我今天还能干多少
 * 活」—— 而那个答案取决于**先撞上的那道墙**,也就是利用率更高的那一个。明细留在下拉里。
 * ⚠️ 判断放这儿而不是渲染层:手机端形态不同(可以两格都画),但"谁更紧张"必须只有一处答案,
 *    否则两块屏会对同一个账号说出不同的"哪个先满"。
 * ⚠️ 平手时取**前面**那个(5 小时)——「先满」的语义上,短窗口的重置来得更快、更值得盯。
 */
export function tightestLeg(legs: UsageWindow[]): UsageWindow | null {
  let best: UsageWindow | null = null
  for (const w of legs) if (!best || w.utilization > best.utilization) best = w
  return best
}

/** pill 上没有文字标签,靠这个短名进 tooltip。非标准窗口用它自己的 label。 */
export function usageLegShortLabel(w: UsageWindow): string {
  if (w.key === 'five_hour') return '5 小时'
  if (w.key === 'seven_day') return '7 天'
  return w.label
}

/**
 * pill 上那个**整数**百分比 —— **向下取整**,不是四舍五入。
 *
 * 2026-12-05 拍板:pill 只放整数(位置窄),小数进 tooltip 和下拉。取整方向是有讲究的:
 * 服务端自己的 `utilization` 就是向上取整的(99.1 → 100),那样会在还剩 0.9% 时一片红地说「100%」,
 * 人会以为已经撞墙了。向下取整的 99% 至多低报不到 1%,且永远不会把"快满"说成"满了"。
 * 退回会话那条路时手上只有服务端那个向上取整的整数,这里无从还原 —— 那时仍可能高报不到 1%。
 */
export function usagePillPct(utilization: number): number {
  return Math.min(100, Math.max(0, Math.floor(utilization)))
}

/**
 * tooltip / 下拉详情里的百分比文字(不带 `%`):一位小数,整的就不写 `.0`。
 *
 * 一位是上限 —— 服务端 `utilization_precise` 只给到一位。`.0` 不写,是因为退回会话那条路时
 * 手上只有整数(见 agent-helpers 的 normalizeUsage),写成「100.0」就是在冒充一个没有的精度。
 */
export function usageDetailPct(utilization: number): string {
  const v = Math.min(100, Math.max(0, Math.round(utilization * 10) / 10))
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/** pill 的 title / aria-label:「Codex 用量 —— 5 小时 15.6% · 7 天 45%」。不给引擎名就说「账号用量」。 */
export function usageHint(legs: readonly UsageWindow[], engine?: string): string {
  return `${engine ? `${engine} ` : '账号'}用量 —— ${legs.map((w) => `${usageLegShortLabel(w)} ${usageDetailPct(w.utilization)}%`).join(' · ')}`
}

/**
 * 「还有多久回血」。
 *
 * 精度分两档是刻意的:5 小时那格要精确到分钟(等 20 分钟是能等的,人真会等),
 * 7 天那格给到小时就够(「2 天 3 小时后重置」再精确也没人会掐着分钟)。
 *
 * 已经过点了显示「即将重置」而不是负数 —— 服务端那边的重置是懒触发的,时间到了但下一次
 * 请求还没发生时,`resetsAt` 会在过去停留一小会儿。
 *
 * ⚠️ **解析不出来的时间返回空串,不是「即将重置」**(2026-08-08 搬到 shared 时改的)。
 * 原来两种情况合在一条 `!isFinite(ms) || ms <= 0` 里,于是一个格式变了的时间戳会显示成
 * 「即将重置」—— 那是句读起来完全正常的假话,而它说的恰恰是"你的额度马上回来"。
 * 认不出就不画那一行:少一行信息,好过一行错的。
 */
export function formatReset(iso: string | null, precision: 'minute' | 'hour'): string {
  if (!iso) return ''
  const ms = new Date(iso).getTime() - Date.now()
  if (!Number.isFinite(ms)) return ''
  if (ms <= 0) return '即将重置'
  const totalMin = Math.floor(ms / 60000)

  if (precision === 'minute') {
    if (totalMin < 1) return '不到 1 分钟后重置'
    const h = Math.floor(totalMin / 60)
    const m = totalMin % 60
    if (h <= 0) return `${m} 分钟后重置`
    if (m === 0) return `${h} 小时后重置`
    return `${h} 小时 ${m} 分钟后重置`
  }

  // precision 'hour'
  const totalHr = Math.floor(totalMin / 60)
  if (totalHr < 1) return '不到 1 小时后重置'
  const d = Math.floor(totalHr / 24)
  const h = totalHr % 24
  if (d <= 0) return `${h} 小时后重置`
  if (h === 0) return `${d} 天后重置`
  return `${d} 天 ${h} 小时后重置`
}

/** 某个窗口该用哪一档精度 —— 5 小时那格到分钟,别的到小时(见 {@link formatReset})。 */
export function resetPrecision(w: UsageWindow): 'minute' | 'hour' {
  return w.key === 'five_hour' ? 'minute' : 'hour'
}

/**
 * 一份快照**是什么时候取的** —— 拿 5 小时窗口的 `resetsAt` 当时间戳。
 *
 * 为什么用得着:响应里没有"取样时间"这个字段,但 5 小时窗口的重置时刻就是一个免费的水位线 ——
 * 同一个 5 小时块里取的两份数,`resetsAt` 一样(只差不到 1 秒的微秒抖动,实测 08:49:59.63 /
 * 08:50:00.35);跨了块就整整差 5 小时。所以它能回答「这份数据描述的是哪个 5 小时」。
 *
 * 拿不到就返回 null —— 某些订阅根本不发 five_hour(见 normalizeUsage),那种情况下**无法判断**
 * 新鲜度,调用方必须当"没意见"处理,不能当"旧"。
 */
export function usageStampMs(usage: AccountUsage | null): number | null {
  const five = usage?.windows.find((w) => w.key === 'five_hour')
  if (!five?.resetsAt) return null
  const ms = new Date(five.resetsAt).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * 一份快照的 `resetsAt` 落在过去多久之后,才算它**自证过期**。
 *
 * 10 分钟不是随手取的,它要同时躲开两件正常的事:
 * ① 服务端的重置是懒触发的 —— 时间到了但下一次请求还没发生时,`resetsAt` 会在过去停留一小会儿
 *    (`formatReset` 那儿也为这件事让过路);
 * ② `probeUsage` 的缓存是 5 分钟(失败也进缓存),所以一份"跨过了窗口边界的缓存值"最多旧 5 分钟 ——
 *    那是合法的,不该被判死。10 > 5,留一倍余量。
 * 而真正要拦的那种旧快照旧的是**几小时**(实测那份旧了 4 小时以上),离这道线远得很。
 */
export const USAGE_STALE_SLACK_MS = 10 * 60_000

/**
 * 两个 `resetsAt` 差多少以内算**同一代窗口**(而不是"更旧")。
 *
 * 同一个 5 小时块里两次取数的 `resetsAt` 只差微秒级(实测 08:49:59.63 / 08:50:00.35)。
 * 而 2026-08-21 又发现一种更讨厌的抖动:同一个窗口,**取数来源不同精度就不同** ——
 * 走 `/usage` 那份带微秒(`06:59:59.796375+00:00`),而从响应头推出来的那份只有整秒、
 * 还被抹到了上界(`07:00:00.000Z`)。两者差 0.2 秒,方向却是"整秒那份看起来更新"。
 * 所以这道带宽既要盖住微秒抖动,也要盖住秒级的舍入差 —— 1 分钟对两者都够宽,
 * 而真正要分辨的跨块差是整整 5 小时,离得远得很。
 */
const USAGE_STAMP_JITTER_MS = 60_000

/**
 * 一份权威快照(`fetchedAt`)在多久以内压得住会话答的那些。
 *
 * CLI 记下的那份正常情况下老不过一两分钟,一段能问的会话都没有时是 5 分钟一次(见
 * main/reset-vouchers.ts);10 分钟是"连着没查成"的容忍度。过了这条线就不再假定它比会话那份新 —— 查不成
 * (令牌过期、断网)的时候,会话那条路至少还在涨,不能让 pill 冻在 10 分钟前。
 */
export const USAGE_AUTHORITY_TRUST_MS = 10 * 60_000

/**
 * 这份快照是不是**它自己**说明了自己已经过期。
 *
 * 判据只有一条:它声称的 5 小时重置时刻早就过去了 —— 那个窗口都重置过了,它给的利用率
 * 不可能是当前值。判不了(没有 five_hour / 时间戳解析不出来)返回 false,即"没意见"。
 */
export function isUsageStale(usage: AccountUsage | null, now: number = Date.now()): boolean {
  const stamp = usageStampMs(usage)
  if (stamp == null) return false
  return stamp < now - USAGE_STALE_SLACK_MS
}

/**
 * 两份快照,**哪一份取样更晚**:`>0` = a 更晚,`<0` = b 更晚,`0` = 分不出来。
 *
 * ⚠️ 为什么不能只比 {@link usageStampMs}:那个水位线的分辨率只有**一个 5 小时块**。
 * 2026-08-21 的现场(顶栏 7 天在 90% 和 92% 之间跳)里,冻住的那份和当前那份属于同一个块 ——
 * `resetsAt` 只差 0.2 秒 —— 于是过期闸、防回退闸、`fresherUsage` 三道全部看不见它。
 * 而它其实旧了半小时:5 小时那格冻在 9%,同期真值从 13% 爬到了 24%。
 *
 * 所以这里用两级判据:
 * ① **窗口代次**:某个窗口的 `resetsAt` 明显更晚(超出 {@link USAGE_STAMP_JITTER_MS}),
 *    说明那份跨过了一次重置 —— 它必然取样更晚。这一级优先,因为重置会让利用率合法地掉回去
 *    (5 小时那格重置后是 0%),此时单调性判据会得出相反的、错的结论。
 * ② **同代内的单调性**:同一代窗口里利用率只增不减(额度只会花出去,不会长回来),
 *    所以**数字更大的那份取样更晚**。这一级才是能分辨"同一个块里谁更旧"的那把尺。
 *
 * 只比**两边都有**的窗口:一份从响应头推出来的快照缺 `model_scoped`(现场那份就没有
 * `model:Fable`),而"少一个窗口"本身不能当证据 —— 换套餐也会少窗口。
 * `resetsAt` 为 null 的窗口整个跳过:判不出代次就无从知道中间有没有重置过,
 * 拿它比单调性会把"重置后的新值"误判成旧的(见 normalizeUsage:某些订阅确实不发时间)。
 * 两级都没意见、或两个窗口给出互相矛盾的方向 —— 返回 0,即"不知道",让调用方按原样收下。
 *
 * ⚠️ **第 0 级:权威快照(`fetchedAt`)优先于上面两级**(2026-12-02 修)。上面的单调性有一个例外:
 * 重置券 —— 7 天那格从 100% 清回 6%,`seven_day.resets_at` 却不变,同一代里值合法地掉了。
 * 而那天还撞上另一件事:新版 CLI 的 get_usage 不再是纯内存读,会去问 `/api/oauth/usage`;Selena 一轮
 * 并行问遍所有会话,一起打过去就 429,输掉的那些退回自己内存里的**响应头快照**(CLI 源码 `ppr`,
 * status `seeded`)—— 闲置会话的那份还是券前的 77% / 91%,而且不带 five_hour,过期闸无话可说,
 * 单调性又恰好偏爱数字大的旧值。所以:
 *  · 两份都是权威的 → 直接比 `fetchedAt`;
 *  · 只有一份是权威的、且它不老于 {@link USAGE_AUTHORITY_TRUST_MS} → 它更新(会话那份不知道是哪年的);
 *  · 其余 → 退回原来两级。
 */
export function compareUsageRecency(a: AccountUsage | null, b: AccountUsage | null, now: number = Date.now()): number {
  if (!a || !b) return 0
  const fa = a.fetchedAt
  const fb = b.fetchedAt
  if (fa != null && fb != null) return fa === fb ? 0 : fa > fb ? 1 : -1
  if (fa != null && now - fa < USAGE_AUTHORITY_TRUST_MS) return 1
  if (fb != null && now - fb < USAGE_AUTHORITY_TRUST_MS) return -1
  const index = (u: AccountUsage): Map<string, { u: number; r: number | null }> => {
    const m = new Map<string, { u: number; r: number | null }>()
    for (const w of u.windows) {
      const r = w.resetsAt ? new Date(w.resetsAt).getTime() : NaN
      m.set(w.key, { u: w.utilization, r: Number.isFinite(r) ? r : null })
    }
    return m
  }
  const A = index(a)
  const B = index(b)
  let generation = 0
  let monotonic = 0
  for (const [key, wa] of A) {
    const wb = B.get(key)
    if (!wb || wa.r == null || wb.r == null) continue
    const gap = wa.r - wb.r
    if (Math.abs(gap) > USAGE_STAMP_JITTER_MS) {
      const side = gap > 0 ? 1 : -1
      if (generation !== 0 && generation !== side) return 0 // 两个窗口指向相反:不判
      generation = side
      continue
    }
    if (wa.u !== wb.u) {
      const side = wa.u > wb.u ? 1 : -1
      if (monotonic !== 0 && monotonic !== side) return 0
      monotonic = side
    }
  }
  return generation !== 0 ? generation : monotonic
}

/**
 * 两份快照里更该信的那一份:**能用的**优先,然后**取样更晚的**优先。
 *
 * 给"一圈问下来没有一份新鲜的"那种情况兜底(见 main/agent-ipc.ts 的 readUsage)——
 * 挑最不旧的那份交出去,总好过随便拿第一个答上的。
 *
 * 平手时(两份取样时刻分不出先后)留着 a,但**有水位线的那份**优先于没有的 ——
 * 没有 five_hour 的快照连过不过期都判不了,同样新的话不如留能判的那份。
 */
export function fresherUsage(a: AccountUsage | null, b: AccountUsage | null): AccountUsage | null {
  if (!a) return b
  if (!b) return a
  if (a.available !== b.available) return a.available ? a : b
  const cmp = compareUsageRecency(a, b)
  if (cmp !== 0) return cmp > 0 ? a : b
  const sa = usageStampMs(a)
  const sb = usageStampMs(b)
  if (sa == null) return sb == null ? a : b
  return a
}

/**
 * 连续几次探测说"用不了",才真的认。
 *
 * 轮询是 45 秒一次,所以 3 次 ≈ 2 分钟:够长,能盖住一次网络抖动或 CLI 一时答不上来;
 * 又够短,真换成 API key 的人两分钟后就不会再看到一颗过期的 pill。
 */
export const UNAVAILABLE_GRACE = 3

/**
 * 收到一次探测结果后,pill 该显示什么。
 *
 * ⚠️ **为什么需要它**:`available:false` 和 `null` 是两回事,而旧代码只挡了后者
 * (`if (!u) return`)。于是网络抖一下、或者 CLI 一时答不上来(`rate_limits_available` 为假),
 * 回来一个 `{available:false, windows:[]}` —— 非 null,照单全收 —— **顶栏那颗 pill 就消失了**,
 * 重启后又从 localStorage 里回来。这和当初写在那儿的意图正好相反:
 * 「a null (no session) keeps the last-known value visible rather than clearing it」。
 *
 * 但也不能无脑保留:API key / Bedrock 用户**永远**是 `available:false`,pill 本来就该消失。
 * 区别在于**连续性** —— 抖动是偶发的,换了鉴权方式是持续的。所以连续 {@link UNAVAILABLE_GRACE}
 * 次说不可用才认。
 *
 * ⚠️ **第二个洞(2026-08-19 修)**:一份**几小时前的旧快照**也会被照单全收。现场是顶栏 7 天那格
 * 在 69% 和 62% 之间严格 1:1 交替 —— 62 那份每次一模一样、从不变,它的 `five_hour.resetsAt`
 * 是 03:50Z(当前那格是 08:50Z),即上一个 5 小时块里取的。来源见 main/agent-ipc.ts 的 readUsage:
 * Selena 同时挂着六七个长驻 claude 进程(最老的跑了 15 小时),其中一段自己取数失败(VPN 掐连接)
 * 回退到启动时读进内存的那份缓存,于是每轮"谁先答上算谁"就有一半概率轮到它。
 * 所以这里加一道闸:**自证过期的快照当成"没说话"**(保持现状、不计连败),以及不收比手上这份
 * 更旧的快照。判断放这个纯函数里而不是主进程,是因为手机和电脑必须对同一份数据给同一个结论。
 *
 * ⚠️ **第三个洞(2026-08-21 修)**:同样的症状又来了一次 —— 7 天那格在 90% 和 92% 之间跳 ——
 * 但这回那份旧快照和当前那份**属于同一个 5 小时块**(`resetsAt` 只差 0.2 秒),于是上面那两道闸
 * 一道都没拦住:过期闸的分辨率只有一个块,而防回退闸比的是同一个水位线。它旧了半个多小时
 * (5 小时那格冻在 9%,同期真值从 13% 爬到 24%),来源是一段**闲置会话** —— 它的用量视图只在
 * 自己发请求时才更新,人不跟它说话就一直冻着。判据换成 {@link compareUsageRecency}:同一代窗口里
 * 利用率只增不减,所以"同块内数字更小的那份"就是更旧的那份。
 *
 * `misses` 由调用方存着(它跨调用累计),这里只做判断,不碰任何状态。
 */
export function reconcileUsage(
  prev: AccountUsage | null,
  incoming: AccountUsage | null,
  misses: number,
  now: number = Date.now()
): { usage: AccountUsage | null; misses: number } {
  // null = 这次压根没问出来(没有会话 / IPC 失败)。**不算一次"说不可用"** —— 它没说任何话,
  // 保持现状就是最诚实的。这条是旧代码本来就对的部分,原样留着。
  if (!incoming) return { usage: prev, misses }
  if (incoming.available) {
    // 它自己说的那个 5 小时窗口早就重置了 —— 这份数不可能是现在的,当它没说话。
    // ⚠️ 即使 prev 是 null 也丢:此时 pill 空着几十秒(下一轮 45s,或 probeUsage 那条新起进程的路),
    //    而收下它就是拿一个几小时前的余量骗人做今天的安排 —— 空着比错着好。
    if (isUsageStale(incoming, now)) return { usage: prev, misses }
    // 不许往回退。两种回退都挡:跨块的(它的窗口代次更早),以及**同一个块里取样更早的**
    // —— 后者是 2026-08-21 那个「7 天在 90% 和 92% 之间跳」,过期闸对它完全无感,
    //    因为它和当前那份属于同一个 5 小时块(判据见 compareUsageRecency)。
    if (compareUsageRecency(incoming, prev, now) < 0) return { usage: prev, misses }
    return { usage: incoming, misses: 0 }
  }

  // 之前也没有可用的数据 —— 没什么可保的,照实显示"用不了"(API key 用户的常态)。
  if (!prev?.available) return { usage: incoming, misses: 0 }

  const next = misses + 1
  // 还在宽限期内:保住上一次的值,pill 不闪。
  if (next < UNAVAILABLE_GRACE) return { usage: prev, misses: next }
  // 连着这么多次都说不可用 —— 认了。计数归零,免得下次好了又坏时还带着旧账。
  return { usage: incoming, misses: 0 }
}
