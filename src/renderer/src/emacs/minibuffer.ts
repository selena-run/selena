// **minibuffer 的纯逻辑** —— 历史环、候选排序、数字校验。
//
// emacs 里 minibuffer 之所以是"很多插件的基础",不是因为它长得特别,而是因为它给了每个
// 功能同一件东西:**「问一句话、拿一个答案」的统一入口**。本仓在这之前有**四份互不相认的
// 实现**(magit 的 askPrompt 约 40 处、overlays 的 QuickOpen、command-palette、
// 以及两处原生 `window.prompt`)—— 于是「Esc 归谁」「历史翻不翻得到」「补全怎么排」
// 各写各的,而且每加一处就多一份。
//
// ── 这个文件只放**纯的那一半** ───────────────────────────────────────────────
// 交互住 renderer/minibuffer.tsx(它要 DOM、要焦点、要取消链)。放在 shared 里的是三件
// 不需要 DOM 就能验的事:历史环怎么长、候选怎么排、数字怎么收 —— 它们正是最容易写错、
// 又最不容易在手验里被发现的部分(历史环的去重、翻到头之后的下标)。
//
// ── 依赖方向 ────────────────────────────────────────────────────────────────
// 只 import ./path-match 与 ./pinyin(两个叶子)。**不许**反过来被它们 import。

import { matchRanges, mergeRanges, rankPath, splitTokens, type MatchRange } from '../../../shared/path-match'
import { matchesPinyin, pinyinHits } from '../../../shared/pinyin'

// ── 问一句话的形状 ──────────────────────────────────────────────────────────
//
// ⚠️ **这两个类型住在这儿是有理由的,别顺手搬回 minibuffer.tsx。**
// `kill-ring.ts` 要说清「注进来的那个弹窗函数长什么样」,但它是底层模块(Monaco 那套
// `editor/emacs-kill.ts` 也用它),**不该有任何一条通向 React 的静态边,连类型的也不该**
// —— 有那条边在,IDE 的自动导入随时会把 `import type` 改成值 import,而那一刻
// minibuffer.tsx 那条链上"模块加载时就读 window.api.platform"的代码会被拖进单测
// (详见 kill-ring.ts 里 configureKillRingUi 头上那段)。类型放在这个纯逻辑叶子里,
// 等于把那个错误变成不可能犯。实现仍然在 minibuffer.tsx,它从这儿 import 并 re-export。

export interface ReadStringOptions {
  /** 提示语。短句,不带冒号(那一笔由样式画)。 */
  prompt: string
  /** 预填。给了就整段选中 —— 多数时候人是要重写它而不是在末尾续写。 */
  initial?: string
  /** 提示语下面那行小字:限制、后果、这个仓库的钩子会不会让它变慢。 */
  hint?: string
  /** 多行(提交说明)。多行的提交键是 ⌘/⌃+Enter,单行是 Enter。 */
  multiline?: boolean
  /** 确认按钮上的字。危险动作在这儿把后果再说一遍。 */
  okLabel?: string
  /** 补全候选。给了就画一份实时排序的列表(⌃N/⌃P 或 ↑↓ 选,Tab 补全)。 */
  candidates?: readonly string[]
  /** 必须是候选之一才让提交。默认 false(分支名常常是**新**的)。 */
  requireMatch?: boolean
  /** 历史环的键。给了才有 ⌥P / ⌥N / ⌥R。**同一类提示要给同一个键**,别拼进可变的东西。 */
  historyKey?: string
  /** 允许空答案。默认 false —— 空的分支名、空的提交说明都不是有效输入。 */
  allowEmpty?: boolean
  /**
   * 候选行右端那一列小字(分支的最后提交时间、kill-ring 那条的长度…)。
   *
   * emacs 那边对应 `marginalia`(consult 生态里几乎人人都装的一个包):候选**本身**
   * 只该是那个要提交的字符串,而"我该挑哪一条"要的常常是它旁边的信息。
   * 没给就不画这一列 —— 一列空白比没有这一列更像出了问题。
   */
  meta?: (candidate: string) => string
  /** 空着回车时提交的那个值,⌥N 翻过最新一条也是它。提示里的 `(default …)` 由调用方写。 */
  def?: string
  /** 没打字(又没有默认值)或打的字没有正好对上时,回车取高亮那条(配 `requireMatch`:反正不收新名字)。 */
  takeTop?: boolean
  /** 逗号隔开的多选:只对最后一段匹配、补全。提交的是整串。 */
  multi?: boolean
  /** 提示打开之前人已经敲进来的字:光标放在末尾,不选中。 */
  typed?: string
  /** 打进一个字就算答完,不用回车,空格也算(⌥Z 问「剪到哪个字符」)。不画候选。 */
  oneChar?: boolean
}

/**
 * `completingRead` 的函数类型 —— 给**注入点**用的(`configureKillRingUi`)。
 *
 * 实现在 `renderer/minibuffer.tsx`,签名以那边为准:这里写的是同一份形状,
 * 那边的 `completingRead` 会被 tsc 当场核对(它 import 这个类型并标注自己)。
 */
export type CompletingRead = (
  opts: ReadStringOptions & { candidates: readonly string[] }
) => Promise<string | null>

/**
 * 一个历史环最多留几条。
 *
 * emacs 的 `history-length` 默认 100;这里给 30,理由是本仓的历史环**落盘在
 * selena-state.json 那份大 blob 里**(见 PersistedState.minibufferHistory),
 * 而那份 blob 每次持久化都整份写。30 × 几十个环仍然是几 KB 量级。
 */
export const MINIBUFFER_HISTORY_MAX = 30

/**
 * 最多留几个环。
 *
 * ⚠️ **这道闸不是洁癖**:`historyKey` 是调用方拼出来的字符串,一旦有谁拼进了可变的东西
 * (分支名、文件路径),环的个数会**无上界地涨**,而它每次都整份落盘。
 * 超了就丢**最早不再被写入的那些**(见 capRings)。
 */
export const MINIBUFFER_RINGS_MAX = 40

/** 一批历史环:`historyKey` → 最近用过的在最前。 */
export type HistoryRings = Readonly<Record<string, readonly string[]>>

/**
 * 往环里压一条。**去重提前**(已经有的那条挪到最前,不是再来一份)——
 * emacs 的 `history-delete-duplicates` 就是这个,而少了它的表现是:
 * 同一个分支名切三次,⌘P 要按三下才翻得到上一个**不同**的名字。
 *
 * 空串 / 纯空白**不入环**:它不是一次有意义的输入,而且会在 ⌘P 翻页时变成一格空档。
 */
export function pushHistory(ring: readonly string[], value: string): readonly string[] {
  const v = value.trim()
  if (!v) return ring
  // 已经在最前 = 这次什么都不会变 ⇒ 返回**原数组**。上层拿它算持久化的触发信号,
  // 每次都给一个新数组会让"连着切同一个分支两次"也各写一次盘。
  if (ring[0] === v) return ring
  return [v, ...ring.filter((x) => x !== v)].slice(0, MINIBUFFER_HISTORY_MAX)
}

/**
 * 翻历史之后的新下标。
 *
 * 下标的约定:**`-1` = 还没开始翻**(输入框里是你自己打的那一版,`draft`),
 * `0` = 最近一条,`len - 1` = 最早一条。`-2` = 这条提示的默认值,`hasDef` 才有这一格:
 * emacs 的 `M-n` 越过最新一条之后翻的是「将来的历史」,第一条就是默认值。
 *
 * `dir = +1` 是**往更早翻**(⌥P),`-1` 是往回走(⌥N)。
 *
 * ⚠️ **两头都夹住,不回绕**。emacs 翻到头会报「Beginning of history」而不是绕回去 ——
 * 回绕的表现是"我明明一直按 ⌥P,它却把我打的那版给弄没了又转回来",而那一版是
 * 用户唯一没法从别处找回来的东西。
 */
export function stepHistory(len: number, idx: number, dir: 1 | -1, hasDef = false): number {
  return Math.min(len - 1, Math.max(hasDef ? -2 : -1, idx + dir))
}

/**
 * 存档里那坨东西 → 干净的历史环。不认识的整条丢掉。
 *
 * 同 coerceRecentCommands / coerceMacros 的路数:这是**跨版本的用户数据**,
 * 形状不对时退化成"没有历史"是安全的,抛出来不是。
 */
export function coerceHistories(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !Array.isArray(v)) continue
    const items = v.filter((x): x is string => typeof x === 'string' && !!x.trim())
    if (items.length > 0) out[k] = items.slice(0, MINIBUFFER_HISTORY_MAX)
  }
  return capRings(out)
}

/**
 * 环的个数封顶。超了就丢**排在后面的**(Object 的插入序 = 首次被写入的先后),
 * 也就是说留下的是最早开始用的那些固定 key —— 而失控的那类 key(拼进了分支名)
 * 天生是后来的。
 */
export function capRings<T>(rings: Record<string, T>): Record<string, T> {
  const keys = Object.keys(rings)
  if (keys.length <= MINIBUFFER_RINGS_MAX) return rings
  const out: Record<string, T> = {}
  for (const k of keys.slice(0, MINIBUFFER_RINGS_MAX)) out[k] = rings[k]
  return out
}

/**
 * 「重放几遍」这类数字的收口。**给不出数就是 null,不是 0、也不是抛**。
 *
 * ⚠️ `Number('')` 是 0、`Number(' ')` 也是 0 —— 直接 `Number(raw)` 的话
 * 「什么都没填就回车」会变成"重放 0 遍",而人以为自己取消了。
 */
export function parseCount(raw: string, min: number, max: number): number | null {
  const s = raw.trim()
  if (!s || !/^[+-]?\d+$/.test(s)) return null
  const n = Number(s)
  if (!Number.isFinite(n)) return null
  return Math.min(max, Math.max(min, n))
}

/**
 * 候选排序。**空 query = 原样给全部**(不筛、不重排)——
 * 候选列表本身的顺序常常是有意义的(分支按最近提交排),打字之前不该动它。
 *
 * 三档,和 ⌘P 那套共用同一个 `rankPath`(见 path-match.ts 顶上那段:
 * "加粗的字符要正好是让这条被选中的那些字符"):
 *   0/1/2 —— 子串命中末段 / 子串命中整条 / 模糊子序列
 *   3     —— **拼音**(matchesPinyin,兜底档)
 *
 * 拼音排在最后一档而不是并进前三:它只**扩大**结果集,不改变本来就能命中的那些的次序
 * (pinyin.ts 顶上那条纪律)。
 *
 * ⚠️ 稳定排序 —— 同分时保持**原始顺序**,不按长度排。这里和 rankMatches 刻意不同:
 * 那边排的是文件路径(短的更"具体"),这边排的是调用方给的一份**有意义的列表**。
 *
 * ── 多个词 ──────────────────────────────────────────────────────────────────
 * query 按空白切词(同 path-match 的 splitTokens),**词与词 AND**,每个词各自走上面四档。
 * 老版本把「nginx pub」连同中间的空格当一整串去比,候选里没有那个空格就全灭 ——
 * 和 dd7fe232 修过的 ⌘P 是同一个坑,只是这条路当时没跟上(用户 2026-11-13 截图:切换项目)。
 * 排序键和 rankMatches 一样是 (worst, sum):最勉强的那个词定档,别让一个词精确命中
 * 把另一个词的模糊命中盖过去。单词时 worst === sum === 老的 score,行为不变。
 * 拼音**逐词**兜底(「zhou bao」两个词各自走拼音),所以中英混打也成立。
 */
export function rankCandidates(rawQuery: string, candidates: readonly string[]): string[] {
  const tokens = splitTokens(rawQuery)
  if (tokens.length === 0) return [...candidates]
  const scored: { v: string; worst: number; sum: number; i: number }[] = []
  candidates.forEach((c, i) => {
    const lower = c.toLowerCase()
    let worst = -1
    let sum = 0
    for (const t of tokens) {
      const r = rankPath(t, lower)
      const s = r >= 0 ? r : matchesPinyin(c, t) ? 3 : -1
      if (s < 0) return
      worst = Math.max(worst, s)
      sum += s
    }
    scored.push({ v: c, worst, sum, i })
  })
  scored.sort((a, b) => a.worst - b.worst || a.sum - b.sum || a.i - b.i)
  return scored.map((x) => x.v)
}

/**
 * 这一条候选到底是**哪几个字**让它被选中的 —— 给列表加粗用。
 *
 * 与 rankCandidates **同一套分层、同一个顺序**(先 rankPath 那三档,拼音兜底),
 * 所以加粗的字符正好是让它命中的那些。这条纪律是 path-match.ts 顶上那句的推广:
 * 「某条明明匹配上了却一个字都不亮(或者亮错位置)」比不高亮更糟 ——
 * 不高亮读作"这个列表不做高亮",亮错读作"它匹配的是别的东西"。
 *
 * ⚠️ **中文尤其不能亮错位**:一条五个字的中文候选亮错一个字,人会去读那个字的意思。
 * 所以拼音那档必须走 pinyinHits(查词典拿真下标),不许自己按首字母硬拆。
 *
 * 只在**要显示的那几十行**上跑,不进筛选热路径。
 *
 * 多个词时**逐词**取命中再合并(同 rankCandidates 的逐词分档)。**某个词在这段字里没中
 * 就跳过它,不是整条不亮** —— 这个函数常被拿去画**一行里的某一个字段**,而那一行是按
 * 好几个字段拼起来的文字筛出来的(M-x 的 id / 中文名、符号的 container + name、
 * 搜索的文件 + 预览)。「git 推送」时 id 那列只该亮 git、中文名那列只该亮推送;
 * 全有全无的话两列都不亮,读作"这行是怎么混进来的"。
 * 排序文字就是这段字本身的源(项目名、对话标题…)行为不变:能列出来就说明每个词都中了。
 */
export function candidateHits(rawQuery: string, candidate: string): MatchRange[] {
  const tokens = splitTokens(rawQuery)
  if (tokens.length === 0) return []
  const all = tokens.flatMap((t) => tokenHits(t, candidate))
  return tokens.length === 1 ? all : mergeRanges(all)
}

/** 单个词的命中:先子串/子序列那三档,不中再拼音。`t` 已切好、不含空白。 */
function tokenHits(t: string, candidate: string): MatchRange[] {
  const direct = matchRanges(t, candidate)
  if (direct.length > 0) return direct
  // 拼音:下标是**逐字**给的,相邻的合并成一段(同 matchRanges 的做法,少几个 <b>)。
  const out: MatchRange[] = []
  for (const i of pinyinHits(candidate, t)) {
    const last = out[out.length - 1]
    if (last && last[1] === i) last[1] = i + 1
    else out.push([i, i + 1])
  }
  return out
}
