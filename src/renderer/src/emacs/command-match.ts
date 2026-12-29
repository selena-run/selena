// M-x 面板的排序规则 —— 「打这几个字,该把哪条命令摆在最前面」。
//
// emacs 的 `M-x` 之所以好用,一半在于它**按使用频率排**:你最常用的那几条永远在头两行,
// 打一个字母就到手。一个纯按字典序 / 按定义顺序排的命令面板,用起来永远像在翻手册。
//
// ── 复用,不另发明 ──────────────────────────────────────────────────────────
// 打分借 ./path-match.ts 的 `rankPath`(连续子串 → 子序列两档,⌘P 用的同一套),
// 中文名的拼音走 ./pinyin.ts 的 `matchesPinyin`。两者都是本仓已经在用的规则,
// 各写一份的话「⌘P 里能打出来的词在 M-x 里打不出来」这种事迟早发生。
//
// ⚠️ `rankPath` 的入参必须**已经**是小写(它自己不转,因为要在整个项目每个文件上跑)。
// 这里每条命令只有一个 label + 一个 id,量级差着几个数量级,但规矩照旧 —— 免得哪天有人
// 把这个函数搬去筛别的东西时踩到。

import type { Command, CommandId } from '../../../shared/commands'
import { noteUsed } from '../frecency'
import { rankPath, splitTokens } from '../../../shared/path-match'
import { matchesPinyin } from '../../../shared/pinyin'

/**
 * 命中档次,**小的排前面**。分成六档而不是"匹配/不匹配",是因为这几档的直觉差别很大:
 * 中文名里连着出现你打的字,和"这几个字母散落在英文 id 里"完全不是一回事。
 *
 *  0  **精确等于** id 或中文名
 *  1  中文名里连续出现(打「保存」找「保存文件」)
 *  2  英文 id 里连续出现(打 `push` 找 `git-push` —— 他脑子里想的常常是英文命令名)
 *  3  中文名的子序列
 *  4  英文 id 的子序列
 *  5  拼音命中中文名(打 `bcwj` 找「保存文件」)—— **兜底档**,前面都没中才跑
 *
 * ⚠️ **第 0 档不是洁癖,是被单测抓出来的**:`pick-mode` 是 `pick-model` 的前缀,两条在
 * 「id 连续子串」这一档上并列,于是打全 `pick-mode` 时先冒出来的是 `pick-model`
 * (它在登记表里排前面)。**把命令名打全了却不是第一条**,这是个会让人怀疑面板坏了的
 * 表现。emacs 的 M-x 同样把精确匹配顶到最前。
 */
const MISS = -1

function tierOf(cmd: Command, q: string): number {
  const label = cmd.label.toLowerCase()
  const id = cmd.id.toLowerCase()
  if (id === q || label === q) return 0
  // rankPath 给 0(连续子串)/ 2(子序列)/ -1(不中)。命令名里没有 `/`,所以它的
  // 「basename 层」与「整条路径层」是同一件事,只会返回 0 或 2 或 -1。
  const byLabel = rankPath(q, label)
  if (byLabel === 0 || byLabel === 1) return 1
  const byId = rankPath(q, id)
  if (byId === 0 || byId === 1) return 2
  if (byLabel === 2) return 3
  if (byId === 2) return 4
  // 拼音放最后:它是三档闸门里最贵的一个(要过词典),而且只有中文名才可能命中。
  if (matchesPinyin(cmd.label, q)) return 5
  return MISS
}

export interface RankCommandsOpts {
  /**
   * 最近用过的命令,**最近的在最前**。
   *
   * 它只在**同档次内**排序,不会把一条勉强匹配的命令顶到精确匹配前面 —— 「最近用过」是
   * 一个弱信号,让它盖过匹配质量的话,面板会变得没法预测(同样的输入,今天第一条和昨天
   * 第一条不一样)。emacs 的 M-x 也是这么分的。
   */
  recent?: readonly CommandId[]
  /** 最多给几条。面板一屏装不下那么多,而且越往后越没人看。 */
  limit?: number
}

export const RANK_LIMIT_DEFAULT = 60

/**
 * 按「打了什么」把命令排好。
 *
 * **空 query 不是"不筛"而是"给最近用过的"** —— 这是 M-x 面板刚弹出来那一瞬间的样子,
 * 而那一瞬间最有用的东西就是"我刚才干过啥"。没有历史时退回登记表顺序(= KEYBIND_ACTIONS
 * 的顺序,那是块空间记忆,见 commands.ts)。
 *
 * ⚠️ 调用方负责**先按层过滤**(shared/keymap.ts 的 commandsInStack)再进来。这里不碰层:
 * 排序和"此刻能不能执行"是两件事,混在一起的话这个函数就没法单独测了。
 */
export function rankCommands(
  rawQuery: string,
  commands: readonly Command[],
  opts: RankCommandsOpts = {}
): Command[] {
  const limit = opts.limit ?? RANK_LIMIT_DEFAULT
  const recent = opts.recent ?? []
  // 名次表:越靠前的越"最近"。查不到给一个比任何名次都大的数,排到没用过的那一堆里。
  const recentAt = new Map<string, number>()
  recent.forEach((id, i) => {
    if (!recentAt.has(id)) recentAt.set(id, i)
  })
  const rank = (id: string): number => recentAt.get(id) ?? Number.MAX_SAFE_INTEGER

  const q = rawQuery.trim().toLowerCase()
  if (!q) {
    // 稳定排序:最近用过的按名次,其余保持登记表顺序。
    const order = new Map(commands.map((c, i) => [c.id, i]))
    return [...commands]
      .sort((a, b) => {
        const ra = rank(a.id)
        const rb = rank(b.id)
        if (ra !== rb) return ra - rb
        return (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)
      })
      .slice(0, limit)
  }

  // 多个词:按空白切开,**词与词 AND**,每个词在 id / 中文名里**任一处**命中即可
  // (「git 推送」= 一个词中 id、一个词中中文名)。档次取最勉强的那个词(worst),
  // 再比各词档次之和(sum)—— 同 path-match 的 rankMatches。老版本把「git push」连空格
  // 当一整串,而 id 是 `git-push`,于是全灭(同 dd7fe232 / 2026-11-13 切换项目那个坑)。
  // 整串**精确等于** id / 中文名的仍是第 0 档,先于分词判 —— 中文名里本来就可能带空格。
  const tokens = splitTokens(q)
  const scored: { cmd: Command; tier: number; sum: number; at: number }[] = []
  commands.forEach((cmd, at) => {
    if (cmd.id.toLowerCase() === q || cmd.label.toLowerCase() === q) {
      scored.push({ cmd, tier: 0, sum: 0, at })
      return
    }
    let worst = 0
    let sum = 0
    for (const t of tokens) {
      const tier = tierOf(cmd, t)
      if (tier === MISS) return
      worst = Math.max(worst, tier)
      sum += tier
    }
    scored.push({ cmd, tier: worst, sum, at })
  })
  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    if (a.sum !== b.sum) return a.sum - b.sum
    const ra = rank(a.cmd.id)
    const rb = rank(b.cmd.id)
    if (ra !== rb) return ra - rb
    // 最后按登记表顺序 —— 有了这一条,同样的输入永远给同样的结果。
    return a.at - b.at
  })
  return scored.slice(0, limit).map((s) => s.cmd)
}

/** 命令历史留多少条。够把常用的那几条顶上来就行,再长只是噪音。 */
export const RECENT_MAX = 30

/**
 * 把刚用过的这条顶到历史最前面。**纯函数,返回新数组** —— 调用方拿它去落盘。
 *
 * 实现在 renderer/frecency.ts 的 `noteUsed`(「最近打开的文件」要的是同一个 LRU),
 * 这里只是把 `RECENT_MAX` 填上。留着这个名字是因为调用点读起来更清楚:
 * 命令历史用 `noteCommandUsed(recent, id)`,不用每处都想一遍上限是多少。
 */
export function noteCommandUsed(
  recent: readonly CommandId[],
  id: CommandId
): CommandId[] {
  return noteUsed(recent, id, RECENT_MAX)
}

/** 存档里的命令历史(不可信输入)—— 认识的留下,顺序不动,超长截断。 */
export function coerceRecentCommands(
  raw: unknown,
  known: (v: unknown) => v is CommandId
): CommandId[] {
  if (!Array.isArray(raw)) return []
  const out: CommandId[] = []
  const seen = new Set<string>()
  for (const v of raw) {
    if (!known(v) || seen.has(v)) continue
    seen.add(v)
    out.push(v)
    if (out.length >= RECENT_MAX) break
  }
  return out
}

/**
 * 键位表上的过滤(设置页那张全表、「这里能按什么」):整句话在键里,或者每个词都在名字 / 命令 id 里
 * (拼音也算)。只筛不排 —— 表的次序是块空间记忆;也不收散着的子序列,一张长表里那样几乎什么都中。
 */
export function matchesKeyRow(rawQuery: string, words: string, keys: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  const low = words.toLowerCase()
  return keys.toLowerCase().includes(q) || splitTokens(q).every((t) => low.includes(t) || matchesPinyin(words, t))
}
