// ─────────────────────────────────────────────────────────────────────────────
// 历史对话检索的分词与查询构造 —— 纯函数,不 import electron / node:sqlite,可直接单测。
// ─────────────────────────────────────────────────────────────────────────────
//
// Hermes 的 episodic 层:把过去的对话建成索引,想起"这事我以前是怎么处理的"时查回来。
// 底座是 SQLite(Electron 39 / Node 22 自带的 `node:sqlite`,不需要新的
// 原生依赖)+ **我们自己的倒排表**,不用 FTS5 —— 两个原因都是实测出来的:
//
//   ① FTS5 **不一定在**:同一台机器上 Electron 39 的 SQLite 编译了它,系统 Node v23 的没有
//      (`no such module: fts5`)。赌一个编译开关不值得,尤其它坏起来是查不到但不知为什么。
//   ② 就算有,它的两个内置分词器也都对不了中文:
//      tokenize='unicode61'  「会议室」命中 0 条(把连续汉字当成一个巨型 token)
//      tokenize='trigram'    「会议室」命中,「授权」命中 0 条(trigram 要 ≥3 字)
//
//      而两字词(授权/日程/周报/上线)正是真实查询的大多数。
//
// 所以分词自己做:**汉字切双字组(bigram)、英文数字按词切**,token 存进一张 `tokens` 表,
// 查询把 token 逐个等值匹配再 INTERSECT。「授权」→ token `授权`;「会议室」→ `会议`+`议室`。
// 好处除了可移植,还有**这段逻辑能被单测覆盖**(FTS5 在测试环境里压根加载不了)。
//
// ⚠️ 改动 {@link segment} 就等于换了索引格式 —— 老索引里的 token 和新查询对不上。改了要连带
// 提 {@link SEGMENT_VERSION},适配层据此重建索引(它比"查不到但不知道为什么"便宜得多)。

/**
 * 分词规则的版本。改 {@link segment} 的行为时 +1。
 *
 * 换版本**不清库**(v1 时代是整库清空重建 —— 8570 段会话按一跳 60 段、半小时一跳要补三天,
 * 这三天里 search_history 对绝大多数历史回「没找到」)。现在是按会话灰度:sessions.segv
 * 对不上的会话当成候选逐段重做,没轮到的旧行照旧能查(见 episodic.ts 的 indexRecent)。
 * 所以**查询侧必须对两版入库格式都成立** —— 改规则时对着上一版的格式核一遍。
 *
 * v2(2026-12-04)比 v1 多做的:
 *  · NFKC 归一 —— 全角 `ＡＰＩ` / `２` 原来被当成分隔符整个丢掉;
 *  · ASCII 词去掉首尾的 `.` `-` —— 句末的 `bug.` 原来存成 `bug.`,查 `bug` 永远对不上;
 *  · 复合词再拆出各段(`auth-token` 另存 `auth`、`token`;`find_room` 另存 `find`、`room`);
 *  · 每段连续汉字的**末字**另存一个单字 token —— 配合查询侧的"单字按前缀查",任何一个字
 *    要么是某个双字组的首字、要么是那段的末字,于是单字查询不漏(v1 里「今天开会了」查「会」
 *    是 0 条)。只存末字而不是每个字都存:后者让中文的 token 行数近乎翻倍。
 */
export const SEGMENT_VERSION = 2

/** 一次查询最多取几个 token(整段话糊进来时护住 SQL 与召回)。 */
const MAX_QUERY_TOKENS = 12

// 平/片假名 + 汉字扩展 A + 基本区 + 兼容汉字;ASCII 侧带上 _.+#- 好让 find_room、C++、v1.2
// 这类标识符保持完整(它们正是这个索引最有用的那种查询词)。
// ⚠️ 用 \u 转义写,别写字面字符:兼容汉字区(U+F900 起)的字面字符过一道 NFC 就变成别的码点,
//    编辑器 / 补丁工具顺手一规范化,区间就悄悄变了。
const CJK = '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff'
const CJK_CH = new RegExp(`[${CJK}]`)
const RUN = new RegExp(`[${CJK}]+|[A-Za-z0-9_.+#-]+`, 'g')

/** ASCII 词的主 token:小写、去掉首尾的 `.` `-`(句号、列表横杠、`--flag`)。`+` `#` 留着(C++、C#)。 */
function asciiCore(w: string): string {
  return w.replace(/^[.-]+|[.-]+$/g, '').toLowerCase()
}

/** 分词前先归一:全角字母数字在 NFKC 下变回 ASCII。入库和查询两侧都要过这一步。 */
function norm(input: unknown): string {
  return typeof input === 'string' && input ? input.normalize('NFKC') : ''
}

/**
 * **入库侧**分词:CJK 按双字滑窗 + 每段末字;ASCII 按词,复合词再拆段;其余当分隔符。
 *
 * 「会议室」→ 会议 / 议室 / 室;「授权」→ 授权 / 权;单字段「我」→ 我。
 * ⚠️ 查询侧**不能**用这一个(末字会变成又一个 AND 条件),见 {@link queryTerms}。
 */
export function segment(input: unknown): string[] {
  const s = norm(input)
  if (!s) return []
  const out: string[] = []
  for (const m of s.matchAll(RUN)) {
    const w = m[0]
    if (!CJK_CH.test(w[0])) {
      const core = asciiCore(w)
      if (!core) continue
      out.push(core)
      if (/[._-]/.test(core)) {
        // 拆段只收两个字符以上的:`v1.2-rc` 拆出的 `2` 这种单字符段只会让倒排表变胖,没人这么查。
        for (const p of core.split(/[._-]+/)) if (p.length >= 2 && p !== core) out.push(p)
      }
      continue
    }
    if (w.length === 1) {
      out.push(w)
      continue
    }
    for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2))
    out.push(w[w.length - 1])
  }
  return out
}

/**
 * 一段文本 → 去重后的 token 列表(入库时一个 token 只存一行)。
 */
export function indexTokens(text: unknown): string[] {
  return [...new Set(segment(text))]
}

/**
 * 查询里的一个条件。`prefix` = 按**前缀**查(只有单个汉字会这样:它可能是某个双字组的首字,
 * 也可能是一段的末字 / 独字 —— `[字, 下一个码点)` 这个区间两种都罩得住,还走得了
 * tokens_token 索引)。
 */
export interface QueryTerm {
  token: string
  prefix: boolean
}

/**
 * **查询侧**分词 → 去重、限量。空查询回空数组(调用方据此不查)。
 *
 * 和 {@link segment} 的差别全是有意的:
 *  · CJK 两字以上只出双字组,**不出末字** —— 末字是入库侧给单字查询留的后门,查询里再带上
 *    就成了一个多余的 AND 条件(v1 入的库没有末字 token,迁移期间那些会话会被它误杀)。
 *  · 单个汉字出 `prefix` 条件(见 {@link QueryTerm})。v1 入的库同样吃这一条:双字组首字照样
 *    罩得住,只是段末那个字要等那段会话按 v2 重做之后才查得到。
 *  · ASCII 只出主 token,不拆段 —— `auth-token` 就该整词命中,拆开会把 `auth … token`
 *    分散在一句里的也算进来。
 *
 * 这些 token 会作为**参数**去和倒排表做等值 / 区间匹配 + INTERSECT,所以不需要任何转义 ——
 * 也正因为如此才不用 FTS5:它的 MATCH 语法里 `-` 是 NOT,`find_room` / `v1.2-rc` 这类 token
 * 得逐个加引号才不出语法错。等值匹配没有这类语法面。
 */
export function queryTerms(query: unknown): QueryTerm[] {
  const s = norm(query)
  if (!s) return []
  const seen = new Set<string>()
  const out: QueryTerm[] = []
  const add = (token: string, prefix: boolean): void => {
    const key = `${prefix ? 'p' : 'e'}:${token}`
    if (!token || seen.has(key)) return
    seen.add(key)
    out.push({ token, prefix })
  }
  for (const m of s.matchAll(RUN)) {
    const w = m[0]
    if (!CJK_CH.test(w[0])) add(asciiCore(w), false)
    else if (w.length === 1) add(w, true)
    else for (let i = 0; i < w.length - 1; i++) add(w.slice(i, i + 2), false)
  }
  return out.slice(0, MAX_QUERY_TOKENS)
}

/** 前缀条件的上界(开区间):这个字的下一个码点。`[字, 上界)` 罩住「字」本身和所有以它开头的串。 */
export function prefixUpper(token: string): string {
  return String.fromCodePoint((token.codePointAt(0) ?? 0) + 1)
}

/** 只要 token 串(片段截取、测试用)。 */
export function queryTokens(query: unknown): string[] {
  return queryTerms(query).map((t) => t.token)
}

/**
 * 从原文里截一段包含命中词的片段(检索结果的那一行)。
 *
 * 片段从**原文**截,不是从索引里的 token 串截:后者长这样「会议 议室 要 先」,直接显示给用户
 * 是不能看的。所以 docs 表里原文与 token 分开存。
 */
export function snippetAround(text: string, query: unknown, width = 120): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= width) return flat
  const terms = queryTokens(query)
  let at = -1
  for (const t of terms) {
    const i = flat.toLowerCase().indexOf(t.toLowerCase())
    if (i >= 0 && (at < 0 || i < at)) at = i
  }
  if (at < 0) return `${flat.slice(0, width)}…`
  const start = Math.max(0, at - Math.floor(width / 3))
  const end = Math.min(flat.length, start + width)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}
