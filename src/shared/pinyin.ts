// ─────────────────────────────────────────────────────────────────────────────
// 中文条目的**拼音筛选** —— 待办标题、会话标题、长期记忆、日志分类共用的兜底匹配档。
// ─────────────────────────────────────────────────────────────────────────────
//
// P4-3:emacs 那批纯逻辑模块已经搬去 `renderer/src/emacs/` 了,这一份**没有跟着搬** ——
// 它被 `./logs.ts` 引用,而 `./logs.ts` 是 `main/log-bus.ts` 会 import 的(日志分类要用拼音
// 兜底匹配),所以它同样是主进程真正可达的代码,不是 renderer-only。
//
// 问题:本仓所有本地筛选都是精确子串(`text.toLowerCase().includes(q)`),而这几个列表里
// 的内容大多是中文 —— 想找「写周报」就只能真去打「周报」两个字或者用鼠标翻。用户在 emacs
// 里为这件事装了三个包(ace-pinyin / find-by-pinyin-dired / pyim),迁过来的就是这一条。
//
// ## 它是**兜底档**,不是替换
//
// 调用方一律写成 `原有的 includes 命中 || matchesPinyin(...)`。拼音只**扩大**结果集,
// 永远不改变原本就能命中的那些条目的行为 —— 这样"打英文关键词时结果和以前逐条一致"
// 是个可验证的性质(单测钉着,dev 手验也是照这条看)。
//
// ## precision 为什么是 'start'(实测定的,别改成 'any')
//
// pinyin-pro 的 `match` 有四档精度。2026-08-13 拿 12 条真实感的中文待办 × 13 个用户真会打的
// 英文查询词(git / api / todo / mr / ci / a / e …)实测过:
//
//   · 'first'  —— **漏**。「写周报」打 `zhb` 匹配不上(它把每个字压成单个首字母 z/b,
//                 而 `zh` 是声母整体),而这恰恰是最常用的打法。
//   · 'every'  —— 更严,九条用例里过两条,基本废掉。
//   · 'any'    —— **噪音失控**:单字母 `a` 命中全部 12 条、`e` 命中 9 条,`api` 误命中
//                 「提交代码评审」「和产品对齐需求」「把配置迁到新集群」三条。
//   · 'start'  —— 九条用例全过(首字母 `zhb`、全拼 `zhoubao`、混合 `zhouhjy`、多音字
//                 `cq`→「重庆」、中英混排),13 个英文词里只误命中 1 条
//                 (`db` → 「整理季**度**目**标**」—— 拼音确实对得上,不算错)。
//
// 所以 'start' 是唯一可用的一档。
//
// ⚠️ 这个模块**不要**被 `src/mobile` 引用:pinyin-pro 带词典近 1MB,手机端 bundle 不该背它。
//    当前 mobile 只引 17 个 shared 模块,不含本模块的任何一个消费方 —— 保持现状即可。

import { match } from 'pinyin-pro'

/**
 * 有汉字吗 —— 挡在词典调用之前的那道闸。
 *
 * **这道闸不是洁癖,是 69 倍**:实测 5000 条纯英文路径跑 `match` 要 6.9ms,而只跑这个正则
 * 是 0.1ms。列表越是英文(文件路径、日志里的英文分类),这一道省得越多。
 *
 * 只认基本区(U+4E00–U+9FFF)。扩展区的生僻字 pinyin-pro 的词典本来也覆盖不到,
 * 放进来只会让闸门变松而不会多匹配上任何东西。
 */
const HAS_CJK = /[一-鿿]/

/** 拼音查询只可能是纯 ASCII 字母。 */
const ASCII_LETTERS = /^[a-zA-Z]+$/

/**
 * 病态输入的上限。真实的拼音查询撑死十来个字符,给到 64 是纯粹的防御 ——
 * `match` 的复杂度随 query 长度走,而这个函数会在列表的每一条上跑。
 */
const MAX_QUERY = 64

/**
 * `query` 用拼音打得中 `text` 吗。
 *
 * 三条闸门任一不过就直接 false:
 *  ① `query` 不是纯 ASCII 字母 —— 用户已经在打中文了,原有的子串匹配就够用,
 *     再跑一遍拼音是纯浪费(而且中文 query 走 `match` 的语义也不是我们想要的)。
 *  ② `text` 里没有汉字 —— 见 HAS_CJK 那段。
 *  ③ 空串 / 超长。
 *
 * @param text  被筛的原文(待办标题、会话标题、记忆正文…)
 * @param query 用户打的词,**不必**预先 trim / 转小写(内部处理)
 */
export function matchesPinyin(text: string, query: string): boolean {
  const q = query.trim()
  if (!q || q.length > MAX_QUERY) return false
  if (!ASCII_LETTERS.test(q)) return false
  if (!text || !HAS_CJK.test(text)) return false
  return match(text, q, { precision: 'start', insensitive: true }) !== null
}

/**
 * 拼音命中了**哪几个字** —— 下标落在 `text` 上,升序,不合并。
 *
 * 存在的理由是候选列表要**把命中的片段加粗**。这件事上拼音是唯一一档需要额外接口的:
 * 子串与子序列那三档的下标可以在原串上直接算出来(path-match 的 matchRanges),
 * 而拼音是「zhb 命中了『**写周报**』的第 2、3 个**汉字**」—— 查询串和被命中的字符
 * **不是一一对应的**,不查词典就映射不回去。自己按首字母硬拆一定错(`zh` 是声母整体,
 * 多音字更没救),而 pinyin-pro 的 `match` 本来就返回下标数组,一直被丢掉而已。
 *
 * ⚠️ 只在**要显示的那几十行**上跑,不要放进筛选的热路径 —— 那条路上用 matchesPinyin
 * (它有 HAS_CJK 那道 69 倍的闸)。
 */
export function pinyinHits(text: string, query: string): number[] {
  const q = query.trim()
  if (!q || q.length > MAX_QUERY) return []
  if (!ASCII_LETTERS.test(q)) return []
  if (!text || !HAS_CJK.test(text)) return []
  return match(text, q, { precision: 'start', insensitive: true }) ?? []
}

/**
 * 查询串按空白拆成词,**每个词**都要在 `texts` 的某一份里命中(子串,不分大小写;不中再试拼音)。
 *
 * 给「一句话筛一张小表」的地方用(设置页的搜索,2026-12-04):人敲空格的意思是"这几个都要",
 * 而不是"标题里得有这个空格"。词与词之间不要求挨着、不要求顺序,也不要求落在同一份里
 * (「快捷 编辑器」= 标签里有快捷、所在分类是编辑器)。
 *
 * 空查询给 true(没在筛)。拼音照旧只是兜底,见 matchesPinyin。
 */
export function matchesWords(texts: readonly string[], query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const lowers = texts.map((t) => t.toLowerCase())
  return words.every((w) => lowers.some((t) => t.includes(w)) || texts.some((t) => matchesPinyin(t, w)))
}
