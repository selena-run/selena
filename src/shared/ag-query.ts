// helm-ag 的查询串 → 一条后端能直接吃的正则(2026-11-11)。
//
// 规则照抄 emacs 的 helm-ag(`helm-ag--join-patterns` 走 ag / PCRE 的那一支),用户原话:
// 「输入两个关键词,它没有办法将同时带这两个词的过滤出来,我希望逻辑上与 emacs 的 helm-ag 保持一致」。
//
//   · 空格分词,**每个词都要出现在同一行**,顺序不限。`\ ` 是字面空格(helm-ag--split-string)。
//   · `!词` = 这一行**不能有**它。单独一个 `!` 不算取反,就是感叹号本身。
//   · 每个词按**正则**解释(ag 的默认)。写坏了直接报,不偷偷退回字面量 ——
//     "按字面搜到 0 条"和"正则写错了"在界面上必须长得不一样。
//   · smart-case:任何一个词里有大写字母就区分大小写,全小写就不区分(ag 默认开、
//     spacemacs 给 rg 也加了 --smart-case)。`\W` `\S` 这类转义里的大写**不算**(rg 的口径;
//     ag 会把它们也算进去,那是它的一个已知毛病,不照抄)。
//
// ⚠️ 拼出来的正则**不依赖 m 标志**。helm-ag 拼的是 `^(?=.*a)(?=.*b)`,那在 ag 里是逐行跑的;
//    我们的后端(fs-core 的 searchSteps)先拿整份文件做一次快拒、再逐行跑,而远端节点上
//    跑的可能是更老的 bundle —— 所以「行首」写成 `(?<![^\n])`,「行内任意位置」写成
//    `[^\n]*?`。整份文本和单独一行上,这条正则的真假是一致的:某处成立 ⇔ 某一行同时含有
//    全部正向词、且(从行首起)不含任何反向词。
//
// 只做纯函数:渲染层拿 `regex`/`caseSensitive` 去调 `fs.search`,拿 `highlight` 去点亮命中行。

import type { MatchRange } from './path-match'

export type AgQuery =
  | {
      ok: true
      /** 交给 `fs.search` 的正则源(配 `regex: true`)。 */
      regex: string
      caseSensitive: boolean
      /** 正向词的正则源 —— 点亮命中行里哪几段用。反向词不亮(它们本来就不在这一行里)。 */
      positives: string[]
    }
  | { ok: false; error: string }

/** 空格切词,`\ ` 是字面空格。别的反斜杠原样留着 —— 它们是正则转义(`\b`、`\.`)。 */
export function splitAgPattern(input: string): string[] {
  const out: string[] = []
  let cur = ''
  for (let i = 0; i < input.length; i++) {
    const c = input[i]
    if (c === '\\' && input[i + 1] === ' ') {
      cur += ' '
      i++
    } else if (c === ' ') {
      if (cur) out.push(cur)
      cur = ''
    } else if (c === '\\' && i + 1 < input.length) {
      cur += c + input[i + 1]
      i++
    } else {
      cur += c
    }
  }
  if (cur) out.push(cur)
  return out
}

/** 有没有一个**不在转义里**的大写字母。 */
function hasUpper(src: string): boolean {
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\\') {
      i++ // 跳过被转义的那个字符:`\W` 是"非单词字符",不是大写的 W
      continue
    }
    if (/\p{Lu}/u.test(src[i])) return true
  }
  return false
}

/** 输入框里那一串 → 一条正则 + 大小写档。空串回 `{ ok: false, error: '' }`(调用方不该拿它去搜)。 */
export function parseAgQuery(input: string): AgQuery {
  const words = splitAgPattern(input)
  if (words.length === 0) return { ok: false, error: '' }
  const positives: string[] = []
  const negatives: string[] = []
  for (const w of words) {
    if (w.length > 1 && w.startsWith('!')) negatives.push(w.slice(1))
    else positives.push(w)
  }
  for (const p of [...positives, ...negatives]) {
    try {
      new RegExp(p)
    } catch {
      return { ok: false, error: `「${p}」不是有效的正则` }
    }
  }
  const caseSensitive = words.some(hasUpper)
  // 只有一个正向词:原样给(包一层非捕获组,免得后端 trim 掉 `\ ` 留下的首尾空格,
  // 也免得 `a|b` 和别的东西拼在一起时优先级出错)。和 helm-ag 单个词的行为一样。
  if (positives.length === 1 && negatives.length === 0) {
    return { ok: true, regex: `(?:${positives[0]})`, caseSensitive, positives }
  }
  const regex =
    '(?<![^\\n])' +
    positives.map((p) => `(?=[^\\n]*?(?:${p}))`).join('') +
    negatives.map((n) => `(?![^\\n]*?(?:${n}))`).join('') +
    // 只有反向词时要求这一行非空(helm-ag 那条 `^(?!.*foo).+$` 的 `.+`),否则文件末尾
    // 那个空行、每一处空行都会被算成"不含 foo 的一行"。
    (positives.length === 0 ? '[^\\n]' : '')
  return { ok: true, regex, caseSensitive, positives }
}

/**
 * 命中行里该亮哪几段:每个正向词的每一处出现,按起点排好、重叠的并起来。
 * 大小写规则和搜索用的是同一条(smart-case),亮起来的才是后端真正匹配的东西。
 */
export function agHighlights(q: AgQuery, text: string): MatchRange[] {
  if (!q.ok) return []
  const raw: MatchRange[] = []
  for (const p of q.positives) {
    let re: RegExp
    try {
      re = new RegExp(p, q.caseSensitive ? 'g' : 'gi')
    } catch {
      continue
    }
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[0].length === 0) {
        re.lastIndex++ // 零宽匹配(`^`、`\b`)不亮,也别原地打转
        continue
      }
      raw.push([m.index, m.index + m[0].length])
    }
  }
  raw.sort((a, b) => a[0] - b[0])
  const out: MatchRange[] = []
  for (const r of raw) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
    else out.push([r[0], r[1]])
  }
  return out
}
