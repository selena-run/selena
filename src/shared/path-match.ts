// ─────────────────────────────────────────────────────────────────────────────
// 文件查找的路径匹配规则 —— main 用来筛选/排序,renderer 用来高亮命中的字符。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这两件事必须共用一套规则:⌘P 里加粗的字符要正好是"让这条结果被选中"的那些字符。
// 各写一份的话,列表看着就像在骗人 —— 某条明明匹配上了,却一个字都不亮(或者亮错位置)。
//
// 分层(小的优先,和 VSCode 的直觉一致:文件名里的连续匹配最像"我要找的那个"):
//   0  连续子串命中 basename
//   1  连续子串命中整条相对路径
//   2  模糊子序列(字符按顺序出现在整条路径里即可)
//
// query 按空格切成多个词,词与词之间是 AND —— "index html" 要求 "index" 和 "html" 都命中
// 同一条路径(不要求相邻、不要求连续)。老版本把整个 query(含中间的空格)当一个字符串去跟
// 路径做子串/子序列匹配,而路径里通常没有空格字符,于是任何带空格的 query 全灭。

/** 半开区间 [start, end) —— 落在原始路径字符串上的下标。 */
export type MatchRange = [number, number]

/**
 * query 按空白切词、去空、转小写 —— rankMatches 和 matchRanges 共用同一份切法,
 * minibuffer 的 rankCandidates / candidateHits(helm 各源、completingRead)也用它,
 * 「哪儿算一个词」全仓只有这一处定义。
 */
export function splitTokens(rawQuery: string): string[] {
  return rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

/** {@link rankMatches} 的可选项。两个都是"这一次调用"的事,不改打分规则本身。 */
export interface RankOpts {
  /**
   * 最近碰过的路径,**最近的在最前**(renderer/frecency.ts 的两张表拼出来的)。
   *
   * 它是**弱信号:只在同一档内部排序**(见下面排序键的第三位)—— 与
   * renderer/emacs/command-match.ts 的 `RankCommandsOpts.recent` 同一条规矩。
   * 让它跨档插队的话,你把文件名打全了却排在一个"上周打开过、名字只是模糊子序列命中"的
   * 文件后面 —— 那是会让人怀疑面板坏了的表现。
   */
  recent?: readonly string[]
  /**
   * 不要列的路径。给「同一个文件别在两档里各占一行」用(见 renderer/helm-sources.ts 的
   * `fileSource`):`⌥M p f` 里「新文件」「最近打开」两档已经画出来的那些,「文件」档要减掉。
   *
   * ⚠️ 减的必须是**这一轮真的画出来的那些**,不是整张表:表里有 50 条而那一档只画 8 行时,
   * 按整张表减 = 剩下 42 个文件从「文件」档里**静默消失**,你打它的名字也找不着。
   */
  exclude?: ReadonlySet<string>
}

/**
 * 从一批路径里筛出命中的、按"像不像我要找的那个"排好、截断到 limit。
 *
 * ⌘P 在**渲染进程**里跑这个(拿到全量索引后每次按键本地打分,不再走 IPC),main 的
 * `fs:find-files` 也跑这个 —— 同一个函数,两边的顺序才不会莫名其妙地不一样。
 * 空 query = 不筛,直接给前 limit 条(和原来 findFiles 的行为一致)。
 *
 * ⚠️ 多词查询**逐词收窄**,不是"每条路径把所有词都跑一遍":第一个词先过全量路径,只留
 * 命中的;第二个词只用在第一轮的幸存者上……以此类推。词越多、越靠后的词要扫的候选集越
 * 小(通常远小于全量),比"每条路径 × 每个词"的笛卡尔积快得多,且哪个词先跑不影响
 * 结果集(AND 满足交换律),只影响过程中候选集缩小的速度。
 *
 * ⚠️ **空 query 时 `recent` 不起作用**(只 `exclude`)。没打字就没有"档",而这时把最近
 * 碰过的几十条顶到最前 = 「文件」那一档变成第三个「最近」档,面板上再也读不出"这是整个
 * 仓库"这件事。空串时该看到什么由调用方决定(helm-mini 的文件档就是显式喂 `fixed`
 * 一份最近清单,见 renderer/helm-sources.ts)。
 */
export function rankMatches(
  rawQuery: string,
  paths: readonly string[],
  limit: number,
  opts?: RankOpts
): string[] {
  return rankIndex(rawQuery, preparePaths(paths), limit, opts).hits
}

// ── 预算索引 + 打分引擎(2026-12-11)──────────────────────────────────────────
//
// 「找文件」的索引改成 git ls-files + 嵌套仓库之后封顶到 5 万条(fs-core 的 FIND_MAX_FILES)。
// 原来的写法每记按键都把整个池子 `toLowerCase()` 一遍、给每条路径 new 一个对象、再把全部
// 命中排一次序 —— 在 Orbit 的真实清单上量过:35 万条每键 96–158ms,5 万条 15–28ms。
//
// **打分规则一个字没改**(三档 + 词与词 AND + worst/sum/recent/短路径/原始顺序),改的只是算法:
//  ① 建索引时一次算好:小写串、文件名起点、字符位掩码、原始长度;
//  ② 位掩码快拒:查询里出现的字母/数字路径里一个都不能少,不然子串和子序列都不可能命中;
//  ③ 按 (worst, sum) 分桶,桶内按长度排,够 limit 就不再排后面的桶 —— 不排全量;
//  ④ **边打字边收窄**:新查询是上一次的"延长"(词不变、最后一个词变长、或在后面加词)时,
//     只在上一轮的幸存者里扫。子串和子序列都是单调的(长的命中 ⇒ 短的也命中),所以不会漏。
//     收窄状态挂在 PathIndex 对象上 —— 索引一重建就是一个新对象,旧状态自然作废,没有
//     "拿过期幸存者扫新索引、新文件搜不到"的窗口。
//
// 同一份真实清单上的原型:35 万条每键 4–86ms(单词延长时 0–13ms),前 50 条与旧实现逐条一致。
// `path-match.test.ts` 里有一条新旧两版的随机对照,钉的就是"一个字没改"这句话。
//
// ⚠️ 中文 / 符号**不进位掩码**(只编了 a–z、0–9,数字还折进 6 个位里)。掩码只会**放过**
//    不该放的(之后照样逐条判),不会误拒;代价是搜中文时快拒失效、退回逐条匹配。

/** 一份预算过的路径表。**不要原地改 `paths`** —— 预算结果不会跟着变(要改就重新 prepare)。 */
export interface PathIndex {
  readonly paths: readonly string[]
  readonly lower: readonly string[]
  /** 文件名在小写串里的起点(最后一个 `/` 之后)。 */
  readonly base: Int32Array
  /** 原始路径的长度 —— 排序键用的是原串长度,和旧实现一致(小写化可能改变长度)。 */
  readonly len: Int32Array
  readonly mask: Uint32Array
  /** 上一次查询的幸存者(边打字边收窄用)。内部状态,调用方别碰。 */
  last?: { tokens: string[]; idx: Int32Array }
}

/** 一个字符对应的掩码位;不编码的字符给 0。`c` 是 charCode(已小写)。 */
function maskBit(c: number): number {
  if (c >= 97 && c <= 122) return 1 << (c - 97)
  if (c >= 48 && c <= 57) return 1 << (26 + ((c - 48) % 6))
  return 0
}

function maskOf(s: string): number {
  let m = 0
  for (let j = 0; j < s.length; j++) m |= maskBit(s.charCodeAt(j))
  return m >>> 0
}

/** 预算一份路径表。O(总字符数);5 万条约 20ms,持有全量索引的地方建一次反复用。 */
export function preparePaths(paths: readonly string[]): PathIndex {
  const n = paths.length
  const lower = new Array<string>(n)
  const base = new Int32Array(n)
  const len = new Int32Array(n)
  const mask = new Uint32Array(n)
  for (let i = 0; i < n; i++) {
    const p = paths[i] as string
    const l = p.toLowerCase()
    lower[i] = l
    base[i] = l.lastIndexOf('/') + 1
    len[i] = p.length
    mask[i] = maskOf(l)
  }
  return { paths, lower, base, len, mask }
}

/** `prev` 的词表能不能当 `next` 的前缀来收窄:前面的词相同,最后一个词被延长,后面可以再加词。 */
function extendsTokens(prev: readonly string[], next: readonly string[]): boolean {
  if (prev.length === 0 || next.length < prev.length) return false
  const k = prev.length - 1
  for (let i = 0; i < k; i++) if (prev[i] !== next[i]) return false
  return (next[k] as string).startsWith(prev[k] as string)
}

/**
 * 同 {@link rankMatches},但吃预算好的索引,并且多回一个**命中总数**(截断之前)——
 * ⌘P 的「还有 N 条没列出来」要的就是它,不用再为了数数把全部命中排一遍。
 */
export function rankIndex(
  rawQuery: string,
  index: PathIndex,
  limit: number,
  opts?: RankOpts
): { hits: string[]; total: number } {
  const { paths, lower, base, len, mask } = index
  const exclude = opts?.exclude && opts.exclude.size > 0 ? opts.exclude : null
  const tokens = splitTokens(rawQuery)
  if (tokens.length === 0) {
    index.last = undefined
    const pool = exclude ? paths.filter((p) => !exclude.has(p)) : paths
    return { hits: pool.slice(0, limit), total: pool.length }
  }

  // 候选:能收窄就从上一轮的幸存者起步,否则全量。幸存者是 **exclude 之前**的 —— exclude
  // 每次调用都可能不同(helm 的「文件」档减的是这一轮别的档画过的),套在最后。
  const from = index.last && extendsTokens(index.last.tokens, tokens) ? index.last.idx : null
  let idx: Int32Array = from ?? new Int32Array(0)
  let n = from ? from.length : paths.length
  let sum = new Int32Array(0)
  let worst = new Int32Array(0)
  for (let t = 0; t < tokens.length; t++) {
    const q = tokens[t] as string
    const qm = maskOf(q)
    const first = t === 0
    const nIdx = new Int32Array(n)
    const nSum = new Int32Array(n)
    const nWorst = new Int32Array(n)
    let m = 0
    for (let k = 0; k < n; k++) {
      const i = first && !from ? k : (idx[k] as number)
      if (((mask[i] as number) & qm) !== qm) continue
      const l = lower[i] as string
      let s: number
      if (l.indexOf(q, base[i]) >= 0) s = 0
      else if (l.includes(q)) s = 1
      else if (subsequence(q, l)) s = 2
      else continue
      nIdx[m] = i
      nSum[m] = (first ? 0 : (sum[k] as number)) + s
      nWorst[m] = first ? s : Math.max(worst[k] as number, s)
      m++
    }
    idx = nIdx.subarray(0, m)
    sum = nSum.subarray(0, m)
    worst = nWorst.subarray(0, m)
    n = m
    if (m === 0) break // 没有幸存者了,后面的词不可能再救回来
  }
  index.last = { tokens, idx: idx.slice() }

  // 排序键:worst(主)→ sum → 最近碰过的位次 → 原始长度 → 原始顺序(旧实现靠稳定排序得到)。
  // 先按 (worst, sum) 分桶:sum ≤ 2 × 词数,所以桶号 = worst × (2·词数 + 1) + sum 既不会撞、
  // 又保持 worst 为主键的顺序。桶按号从小到大取,凑够 limit 就停 —— 后面的桶连排都不排。
  const stride = 2 * tokens.length + 1
  const buckets = new Map<number, number[]>()
  let total = 0
  for (let k = 0; k < n; k++) {
    const i = idx[k] as number
    if (exclude && exclude.has(paths[i] as string)) continue
    total++
    const key = (worst[k] as number) * stride + (sum[k] as number)
    let b = buckets.get(key)
    if (!b) buckets.set(key, (b = []))
    b.push(i)
  }
  const rank = new Map<string, number>()
  if (opts?.recent) opts.recent.forEach((p, i) => { if (!rank.has(p)) rank.set(p, i) })
  const hits: string[] = []
  const want = Math.min(limit, total)
  for (const key of [...buckets.keys()].sort((a, b) => a - b)) {
    if (hits.length >= want) break
    const b = buckets.get(key) as number[]
    // 桶内:最近碰过的(按位次)在前,其余按原始长度,同长按下标升序(= 旧实现的稳定排序)。
    if (rank.size > 0) {
      b.sort((x, y) => {
        const rx = rank.get(paths[x] as string) ?? Number.MAX_SAFE_INTEGER
        const ry = rank.get(paths[y] as string) ?? Number.MAX_SAFE_INTEGER
        return rx - ry || (len[x] as number) - (len[y] as number) || x - y
      })
    } else {
      b.sort((x, y) => (len[x] as number) - (len[y] as number) || x - y)
    }
    for (let j = 0; j < b.length && hits.length < want; j++) hits.push(paths[b[j] as number] as string)
  }
  return { hits, total }
}

/** 模糊子序列:`q` 的每个字符是否按顺序都出现在 `s` 里? */
function subsequence(q: string, s: string): boolean {
  let i = 0
  for (let j = 0; j < s.length && i < q.length; j++) if (s[j] === q[i]) i++
  return i === q.length
}

/**
 * 给一条路径打分:0 / 1 / 2 见上,-1 = 压根不匹配。
 *
 * `q` 与 `lowerPath` 都必须**已经**是小写的 —— 这个函数会在整个项目的每个文件上跑一遍
 * (最多 FIND_MAX_FILES 次),别在里头做 toLowerCase。
 */
export function rankPath(q: string, lowerPath: string): number {
  const base = lowerPath.slice(lowerPath.lastIndexOf('/') + 1)
  if (base.includes(q)) return 0
  if (lowerPath.includes(q)) return 1
  if (subsequence(q, lowerPath)) return 2
  return -1
}

/**
 * 每个词都是**连续子串**命中(rankPath ≤ 1,文件名或整条路径都行)—— 文件树过滤框用它
 * 把 `rankMatches` 的结果里纯模糊子序列的那些筛掉。
 *
 * 为什么树要比 ⌘P 严:⌘P 是**按分排序的列表**,模糊命中沉在底下不碍事;树会把结果按
 * 字母重排(editor/index.tsx 的 buildFilterTree),分数信息全丢,`kd.yaml` 作为子序列
 * 能命中 `kafka-demo-server/base/deployment.yaml` 这种路径,几百条噪音跟真命中混在
 * 同一层里,读起来像过滤没生效。
 *
 * ★ 在 rankMatches 截断后的结果上筛是**精确的**,不会漏:rankMatches 的主键是 worst
 *   (最差那个词的档),所以 worst ≤ 1 的全部排在 worst = 2 的前面。截断后的列表只要还
 *   剩一条模糊命中,严格命中的就一条都没被截掉;一条模糊命中都没剩的话,说明结果本来就
 *   全是严格命中、截到了上限 —— 调用方照旧显示「N+」就对了。
 */
export function isContiguousMatch(rawQuery: string, path: string): boolean {
  const tokens = splitTokens(rawQuery)
  if (tokens.length === 0) return true
  const lower = path.toLowerCase()
  return tokens.every((q) => {
    const tier = rankPath(q, lower)
    return tier === 0 || tier === 1
  })
}

/**
 * 单个词命中了 `path` 的哪几个字符 —— 与 rankPath 同一套分层。`q` 必须已经是 trim + 小写
 * 过的**单个词**(不含空格),这是 matchRanges 拆词之后每一份都要跑的那一遍。
 *
 * 子序列层按"最左优先"贪心取字符(和 rankPath 里的判定逻辑逐字符一致),相邻的命中合并成
 * 一段,这样 <b> 的个数最少、也不会把一个词切碎成一堆单字。不匹配返回空数组。
 */
function matchOneToken(q: string, path: string): MatchRange[] {
  const lower = path.toLowerCase()
  const baseAt = lower.lastIndexOf('/') + 1
  const inBase = lower.indexOf(q, baseAt)
  if (inBase >= 0) return [[inBase, inBase + q.length]]
  const inPath = lower.indexOf(q)
  if (inPath >= 0) return [[inPath, inPath + q.length]]
  const out: MatchRange[] = []
  let i = 0
  for (let j = 0; j < lower.length && i < q.length; j++) {
    if (lower[j] !== q[i]) continue
    const last = out[out.length - 1]
    if (last && last[1] === j) last[1] = j + 1
    else out.push([j, j + 1])
    i++
  }
  return i === q.length ? out : []
}

/** 把多个词各自的命中区间按起点排序,重叠/相邻的合并成一段 —— 同 matchOneToken 里的合并逻辑。 */
export function mergeRanges(ranges: MatchRange[]): MatchRange[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0])
  const out: MatchRange[] = []
  for (const [start, end] of sorted) {
    const last = out[out.length - 1]
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

/**
 * query 到底命中了 `path` 的哪几个字符 —— 与 rankMatches 同一套"按空格切词、词与词 AND"的
 * 规则:每个词各自按 matchOneToken 打分,只要有一个词没命中,整条 query 就不算命中这条
 * 路径(空数组);全命中的话,把各词的区间合并起来一起返回。
 *
 * 空 query / 不匹配都返回空数组 —— 调用方按"不高亮"处理即可。
 */
export function matchRanges(rawQuery: string, path: string): MatchRange[] {
  const tokens = splitTokens(rawQuery)
  if (tokens.length === 0) return []
  const perToken = tokens.map((q) => matchOneToken(q, path))
  if (perToken.some((r) => r.length === 0)) return []
  return perToken.length === 1 ? perToken[0] : mergeRanges(perToken.flat())
}
