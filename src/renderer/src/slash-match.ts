// 输入框 `/` 菜单的排序规则 —— 「打这几个字,该把哪条命令摆在最前面」。
//
// 方案:设计文档 §P1 / §4.3。
//
// ── 复用,不另发明 ──────────────────────────────────────────────────────────
// 分档的骨架照抄 `emacs/command-match.ts` 的 `tierOf`(M-x 面板),子序列那一层借
// `shared/path-match.ts` 的 `rankPath`。frecency 走 `renderer/frecency.ts` 的 `noteUsed` ——
// 那个函数的头注原话就是「这是 command-match.ts 的 noteCommandUsed **泛化出来的那一份**」,
// `/` 是它的第二个消费者,正好兑现那次泛化。
//
// 和 M-x 那份的两处实质差别,都不是风格问题:
//  ① **没有中文名**。斜杠命令的 `name` 是引擎给的英文 id(`compact`、`code-review`),
//     `description` 才是中文。所以不跑拼音那一档(没有中文名可拼),而 description 只
//     参与最低一档 —— 打 `com` 时该先出 `/compact`,不该先出一条"描述里含 com"的命令。
//  ② **同义名参与匹配,但显示归主名**。SDK 原话:`/cost` 和 `/stats` 都指向 `/usage`
//     (sdk.d.ts:8206)。打 `cost` 找不到东西会让人以为这条命令不存在。

import type { SlashCommandInfo } from '../../shared/agent'
import { dedupeSlashCommands } from '../../shared/agent'
import { noteUsed } from './frecency'
import { rankPath } from '../../shared/path-match'
import { matchSlash } from './inline-complete'

const MISS = -1

/**
 * 命中档次,**小的排前面**。
 *
 *  0  **精确等于**主名或某个同义名 —— 打全了却不是第一条,是个会让人怀疑菜单坏了的表现
 *     (M-x 那边这一档是被单测抓出来补的,见 command-match.ts 的 ⚠️)
 *  1  主名**前缀**命中(打 `com` 找 `/compact`)—— 这是斜杠命令最主要的用法
 *  2  同义名前缀命中
 *  3  主名里连续出现(打 `pact` 找 `/compact`)
 *  4  主名的子序列(打 `cmpt` 找 `/compact`)
 *  5  **描述**里连续出现(打 `整理` 找 `/compact`)—— 兜底档
 *
 * ⚠️ 前缀单独成档(1),不并进"连续子串"(3):`/usage` 和 `/context-usage` 在子串这一档
 * 上并列,而打 `usage` 时想要的显然是前者。
 */
function tierOf(cmd: SlashCommandInfo, q: string): number {
  const name = cmd.name.toLowerCase()
  const aliases = (cmd.aliases ?? []).map((a) => a.toLowerCase())
  if (name === q || aliases.includes(q)) return 0
  if (name.startsWith(q)) return 1
  if (aliases.some((a) => a.startsWith(q))) return 2
  // rankPath 给 0(basename 连续子串)/ 1(整条连续子串)/ 2(子序列)/ -1。命令名里没有
  // `/`,所以它的"basename 层"和"整条"是同一件事,只会回 0 / 2 / -1。
  const byName = rankPath(q, name)
  if (byName === 0 || byName === 1) return 3
  if (byName === 2) return 4
  if (cmd.description.toLowerCase().includes(q)) return 5
  return MISS
}

export interface RankSlashOpts {
  /**
   * 最近用过的命令名,**最近的在最前**。
   *
   * ⚠️ 它只在**同档次内**排序,绝不会把一条勉强匹配的命令顶到精确匹配前面。「最近用过」
   * 是一个**弱信号** —— 让它盖过匹配质量的话,菜单就变得没法预测(同样的输入,今天第一条
   * 和昨天第一条不一样)。同 M-x 面板、同 `@` 的 recency 加权(chat-views 那处的 ⚠️),
   * 三处一条规矩。
   */
  recent?: readonly string[]
  /** 最多给几条。菜单一屏装不下更多,越往后越没人看。 */
  limit?: number
}

export const SLASH_LIMIT_DEFAULT = 40

/**
 * 按「打了什么」把斜杠命令排好。
 *
 * **空 query 不是"不筛"而是"最近用过的排前面"** —— 那正是刚敲下 `/` 那一瞬间的样子,
 * 而那一瞬间最有用的就是"我常用哪几条"。没有历史时保持引擎报上来的顺序。
 *
 * ⚠️ `terminal` 的那几条在这里滤掉。SDK 原话:那些命令的交互绑死在本地终端上
 * (`exit`、`statusline`),"Phone/remote UIs should hide these from command menus"
 * (sdk.d.ts:5102)—— Selena 的输入框没有终端可退。
 * **滤在这一层,不滤在翻译层**:能力总览描述的是"这台引擎有什么",该完整列出。
 */
export function rankSlashCommands(
  rawQuery: string,
  commands: readonly SlashCommandInfo[],
  opts: RankSlashOpts = {}
): SlashCommandInfo[] {
  const limit = opts.limit ?? SLASH_LIMIT_DEFAULT
  const recent = opts.recent ?? []
  // 名次表:越靠前越"最近"。查不到给一个比任何名次都大的数,排到没用过的那一堆里。
  const recentAt = new Map<string, number>()
  recent.forEach((name, i) => {
    if (!recentAt.has(name)) recentAt.set(name, i)
  })
  const rank = (name: string): number => recentAt.get(name) ?? Number.MAX_SAFE_INTEGER

  // 去重在最前面:重名两条的 `key={c.name}` 在菜单那边撞车,而症结不在"画重了"——是**列表
  // 变短时旧节点留在 DOM 里**(实测 6→2 只掉到 5),于是屏幕上的行数和 `optCount` 对不上。
  // 用户 2026-09-18 报的「⌃P 只能在最后两个之间切」就是这个,详见 `dedupeSlashCommands` 头注。
  // 事件和缓存两处已经各洗过一遍,这一层收的是**远程节点还跑着旧版 harness 二进制**那种
  // 情况:那份清单不经过本机的翻译层。
  const pool = dedupeSlashCommands(commands).filter((c) => !c.terminal && !!c.name)
  const q = rawQuery.trim().toLowerCase()

  if (!q) {
    // 稳定排序:最近用过的按名次,其余保持引擎给的顺序。
    const order = new Map(pool.map((c, i) => [c.name, i]))
    return [...pool]
      .sort((a, b) => {
        const ra = rank(a.name)
        const rb = rank(b.name)
        if (ra !== rb) return ra - rb
        return (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0)
      })
      .slice(0, limit)
  }

  const scored: { cmd: SlashCommandInfo; tier: number; at: number }[] = []
  pool.forEach((cmd, at) => {
    const tier = tierOf(cmd, q)
    if (tier !== MISS) scored.push({ cmd, tier, at })
  })
  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    const ra = rank(a.cmd.name)
    const rb = rank(b.cmd.name)
    if (ra !== rb) return ra - rb
    // 最后按引擎给的顺序 —— 有了这一条,同样的输入永远给同样的结果。
    return a.at - b.at
  })
  return scored.slice(0, limit).map((s) => s.cmd)
}

/** `/` 的使用历史留多少条。够把常用的那几条顶上来就行,再长只是存档变大。 */
export const RECENT_SLASH_MAX = 30

/**
 * 把刚用过的这条顶到历史最前面。**纯函数,返回新数组** —— 调用方拿它去落盘。
 *
 * 实现就是 `renderer/frecency.ts` 的 `noteUsed`(M-x 的 `noteCommandUsed` 是同一行转发),
 * 这里只把上限填上。留着这个名字是因为调用点读起来更清楚。
 */
export function noteSlashUsed(recent: readonly string[], name: string): string[] {
  return noteUsed(recent, name, RECENT_SLASH_MAX)
}

/**
 * 菜单里挂火苗记号的上限。**必须封顶**,而且三是个有理由的数,不是随手取的。
 *
 * 记号的读法是「**这条你常用**」。而这个读法有一个**必然**会到达的衰减态:用久了每条都用过,
 * 满屏都是火苗,那一刻它一个字的信息都没有了。封顶三枚之后,任何时候它都在说一件真事,
 * 而且永远不会糊成一片。方案 §4.3.1(用户 2026-09-17 定,比稿页那一页的 F3)。
 */
export const HOT_SLASH_MAX = 3

/**
 * 挂火苗的**门槛次数**。
 *
 * ⚠️ 用户 2026-09-17 的原话:「挂火苗的应该是**高频使用**的,不是最近使用的」。只按次数取前三
 * 还不够 —— 刚上手时你一共就用过一条命令,它会以"次数第一"的身份戴上火苗,而那时这枚记号
 * 说的其实还是"你用过",正是他否掉的那个读法。所以再加一条:**用过不止一次**才算。
 * 代价说清:头几天菜单里可能一枚火苗都没有。那是对的 —— 那时确实还没有"高频"这回事。
 */
export const HOT_MIN_COUNT = 2

/** 计数表最多留几条。命令会随技能增删,不封顶的话这张表只增不减。 */
export const SLASH_COUNT_KEEP = 60

/**
 * 该给哪几条挂火苗 —— 按**使用次数**取前 `HOT_SLASH_MAX` 条,且次数 ≥ `HOT_MIN_COUNT`。
 *
 * ⚠️ 依据是**次数**,不是 `recentSlash` 那张最近表,两者刻意分开(见 store 里那两条字段的
 * 注释):排序吃"最近"(和 `@`、M-x 一条规矩),记号吃"多"。拿最近表挂记号的话,一条昨天
 * 偶然用过一次的命令会顶着火苗排在你天天用的那条前面 —— 记号就成了排序的复读,而不是新信息。
 *
 * ⚠️ 并列时按**名字**定序,不按遍历顺序:`Object.entries` 的顺序对同一份数据是稳定的,但
 * 两台机器上同一组命令的插入顺序可能不同。同样的数据必须给同样的三枚。
 */
export function hotSlashNames(counts: Readonly<Record<string, number>> | undefined): Set<string> {
  const list = Object.entries(counts ?? {})
    .filter(([name, n]) => !!name && typeof n === 'number' && n >= HOT_MIN_COUNT)
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, HOT_SLASH_MAX)
  return new Set(list.map(([name]) => name))
}

/**
 * 这条**发出去的正文**用的是哪条命令 —— 查不到就是 `null`。火苗的第二个计数入口。
 *
 * 为什么要有它(用户 2026-09-18 的现场):在这之前,次数**只在"从菜单里选中"那一下**涨
 * (`selectSlash` → `onSlashUsed`)。而他一直是手打全名 `/help` 再回车 —— 一次都不算,
 * 于是「一枚火苗都没看见」。更糟的是它和当时那个导航 bug 成了闭环:⌃P 够不着前面几行
 * ⇒ 选不成 ⇒ 计数不涨 ⇒ 永远没有火苗。
 *
 * ⚠️ **查得到才记**,这是这个函数存在的全部理由(否则调用点一行 `input.split(' ')[0]`
 * 就够了)。手打会打错字、也会打一条这台引擎上根本没有的命令,而计数表是会落盘、会攒着的。
 * 记一条幽灵进去,它连菜单都进不去、永远不会被看见,只会**静默地占着 `SLASH_COUNT_KEEP`
 * 的一格**,把一条真命令挤出榜 —— 最坏的那一种脏数据:只有后果,没有现场。
 *
 * ⚠️ 首 token 的口径直接**复用 `matchSlash`**,不另写一份正则:那条规则里有代价很大的
 * 判断(`/` 必须在第 0 个字符,否则 `src/main/`、`9/17`、URL 全会被当成命令)。两份实现
 * 迟早会分叉,而分叉的表现是"菜单根本没弹的东西却被记了一笔",没有任何报错。
 *
 * 别名算在**规范名**头上(`/cost` → `usage`):菜单画的是规范名,火苗也挂在它上面。
 */
export function slashUsedOnSend(
  text: string,
  pool: readonly SlashCommandInfo[] | null | undefined
): string | null {
  // caret 传 0 = 光标在最前面,一定落在第一个 token 内 —— 这里要的只是"首 token 是什么"。
  const hit = findSlashCommand(pool, matchSlash(text, 0)?.token)
  // terminal 那几条进不了菜单(SL9),也就不该进这张表 —— 记号的口径跟着菜单走。
  return hit && !hit.terminal ? hit.name : null
}

/**
 * 按名字**或别名**在池子里找一条命令(大小写不敏感);找不到给 `null`。
 *
 * 抽出来是因为有两个调用点(发送时计数、参数提示那一行),而它们**必须认同一套别名规则** ——
 * 分叉的表现是"提示行认得 `/cost`,计数表却记不上",两边都不报错。
 *
 * 这里**不**滤 terminal:那是调用点的决定(计数要滤,参数提示只是照着正文解释,不该改口径)。
 */
export function findSlashCommand(
  pool: readonly SlashCommandInfo[] | null | undefined,
  token: string | undefined
): SlashCommandInfo | null {
  const q = token?.toLowerCase()
  if (!q || !pool) return null
  const hit = pool.find(
    (c) => !!c.name && (c.name.toLowerCase() === q || (c.aliases ?? []).some((a) => a.toLowerCase() === q))
  )
  return hit ?? null
}

/**
 * 刚用了一条命令 —— 次数 +1。**纯函数,返回新对象**(调用方拿它去落盘)。
 *
 * 超过 `SLASH_COUNT_KEEP` 条时砍掉次数最少的那些。砍的是**尾巴**,不是整表清零:
 * 清零会让"高频"这件事每隔一阵重来一遍,而那正是这份数据要积累的东西。
 *
 * ⚠️ **刚用的这一条永远留下**,哪怕它次数垫底。少了这行守卫,表满之后新命令会在写进去的
 * 同一瞬间被并列淘汰掉(次数都是 1,按名字定序,它排在后面就没了)—— 于是它的计数**永远
 * 涨不起来**,一条真正开始变常用的命令再也上不了榜。单测那条「新条目必须还在」钉的就是它。
 */
export function noteSlashCount(
  counts: Readonly<Record<string, number>>,
  name: string
): Record<string, number> {
  if (!name) return { ...counts }
  const next: Record<string, number> = { ...counts, [name]: (counts[name] ?? 0) + 1 }
  const keys = Object.keys(next)
  if (keys.length <= SLASH_COUNT_KEEP) return next
  const kept = keys
    .filter((k) => k !== name)
    .sort((a, b) => (next[b] !== next[a] ? next[b] - next[a] : a.localeCompare(b)))
    .slice(0, SLASH_COUNT_KEEP - 1)
  const trimmed: Record<string, number> = { [name]: next[name] }
  for (const k of kept) trimmed[k] = next[k]
  return trimmed
}

/**
 * 存档里的使用次数表(不可信输入)。只做形状检查 —— 理由同 `coerceRecentSlash`:
 * 渲染层没有一张权威的命令表,一条早就删掉的命令留在计数里是无害的(它匹配不上任何候选)。
 */
export function coerceSlashCounts(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    // 负数/小数/NaN 一律丢:它们只可能来自手改存档,而 `hotSlashNames` 拿它们排序会给出
    // 一个谁都解释不了的顺序。
    if (!k || typeof v !== 'number' || !Number.isInteger(v) || v <= 0) continue
    out[k] = v
    if (Object.keys(out).length >= SLASH_COUNT_KEEP) break
  }
  return out
}

/**
 * 存档里的 `/` 使用历史(不可信输入)—— 认得的留下、顺序不动、去重、超长截断。
 *
 * ⚠️ 这里**不能**像 `coerceRecentCommands` 那样拿一张"已知 id 表"去筛:斜杠命令是**引擎
 * 报上来的**,随技能增删而变,渲染层没有权威表。所以只做形状检查 —— 一条早就删掉的命令
 * 留在历史里是无害的:它排序时匹配不上任何候选,自然不会出现在菜单里。
 */
export function coerceRecentSlash(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of raw) {
    if (typeof v !== 'string' || !v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
    if (out.length >= RECENT_SLASH_MAX) break
  }
  return out
}
