// 一个 Edit/Write hunk 的**行级 diff** —— 对话时间线里那张红绿卡片(`DiffCard`)的数据形状。
//
// 与 git-diff.ts 的关系:那一条**解析** git 已经算好的 unified diff(magit 用),这一条要
// **自己算** —— Edit 工具给的是 `old_string` / `new_string` 两个片段,没有 `@@` 头、没有
// `-`/`+` 标记,谁跟谁配对得我们自己定。
//
// 放在 shared 而不是 ui-shared.tsx,是因为它是**纯函数且必须能被单测直接喂字符串**:
// 这一层算错的表现是"用户看着一堆红行以为我删了他的代码",而那是看不出来的错 —— 卡片
// 本身画得好好的(见下面那段关于块状 diff 的历史)。

/**
 * 一行在卡片里的角色。
 *
 * `'gap'` 是**折叠掉的未变行**(`⋯ N 行未变`),不是文件里的一行 —— 它只在中段有一长串
 * 未变行时出现,`text` 已经是成品文案,渲染层直接印。
 */
export type DiffRowT = { t: 'ctx' | 'del' | 'add' | 'gap'; text: string }

export interface DiffHunk {
  rows: DiffRowT[]
  /** 真正新增的行数(不含 ctx/gap)。标题栏那个 `+N` 用它。 */
  added: number
  /** 真正删除的行数。 */
  removed: number
}

/** 改动上下各留几行未变的行当上下文。 */
const CONTEXT = 2
/**
 * 中段连续未变行超过这么多才折叠。
 *
 * 阈值必须 > `2 * CONTEXT + 1`:恰好 5 行时折叠会输出 2 + gap + 2 = 5 行,一行没省还多
 * 一条省略号 —— 折叠反而更难读。7 是"省下的行数开始值得那条省略号"的第一档。
 */
const GAP_MIN = 7
/**
 * LCS 的 DP 表最多这么多格。超了就退回块状替换(旧行为)。
 *
 * 兜的是 MultiEdit 里那种整段重写的 hunk(几百行换几百行):600×600 已经 36 万格 ×4B
 * = 1.4MB,还在一次同步渲染里。**卡住时间线**比"这张卡片画得糙一点"严重得多,所以宁可退化。
 */
const LCS_MAX_CELLS = 400_000

/**
 * 一个 old→new 片段的行级 diff。
 *
 * ⚠️ **这里曾经不是真 diff**。原实现只掐公共前缀/后缀,中间"旧的全标 `-`、新的全标 `+`",
 * 理由是"Edit hunk 都是小片段,不值一个 LCS"。代价在 2026-08-17 被抓到:往 import 块里
 * **插**三行,预览画出 6 行红 + 9 行绿 —— 那 6 行根本没动,只因为它们夹在第一处和最后一处
 * 改动之间。更糟的是标题栏 `+9 −6` 和详情弹窗(Monaco,真 diff)画出的 3 行绿**当面矛盾**。
 * 所以:hunk 小,恰恰意味着 LCS 便宜,没有理由不算。
 *
 * 前后缀裁剪保留了下来 —— 它不再决定结果,只是把 DP 的输入缩小到真正有分歧的那一段。
 *
 * `opts.context` 覆盖默认的 `CONTEXT`(传 `Infinity` 就是"两头裁掉的那段原样吐回来" ——
 * 给"查看完整 diff"用,不是预览);`opts.fold = false` 关掉中段折叠,同一个用途。
 */
export function diffLines(
  oldText: string,
  newText: string,
  opts: { context?: number; fold?: boolean } = {}
): DiffHunk {
  const context = opts.context ?? CONTEXT
  const fold = opts.fold ?? true
  const a = oldText ? oldText.split('\n') : []
  const b = newText ? newText.split('\n') : []
  let s = 0
  while (s < a.length && s < b.length && a[s] === b[s]) s++
  let ea = a.length
  let eb = b.length
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea--
    eb--
  }
  // 两边逐字相同 ⇒ 一行都不画。走到这儿只有 Edit 被写成空改动才可能,但"一张全是灰行的
  // 卡片"是纯噪音,不如什么都不给(渲染层已经会跳过 rows 为空的 hunk)。
  if (s === ea && s === eb) return { rows: [], added: 0, removed: 0 }
  const rows: DiffRowT[] = []
  // 前导上下文取自 a —— 这一段两边逐字相同,取哪边都一样。
  for (let i = Math.max(0, s - context); i < s; i++) rows.push({ t: 'ctx', text: a[i] })
  const mid = orderBlocks(lcsRows(a.slice(s, ea), b.slice(s, eb)))
  for (const r of fold ? foldGaps(mid) : mid) rows.push(r)
  for (let i = ea; i < Math.min(a.length, ea + context); i++) rows.push({ t: 'ctx', text: a[i] })
  let added = 0
  let removed = 0
  for (const r of rows) {
    if (r.t === 'add') added++
    else if (r.t === 'del') removed++
  }
  return { rows, added, removed }
}

/**
 * 中段的 diff:最长公共子序列(行为单位)。
 *
 * DP 从右下往左上填,`dp[i][j]` = `a[i..]` 与 `b[j..]` 的 LCS 长度;回溯时优先吐 `del`
 * (`>=`),于是"删一行 + 加一行"的平手局稳定地排成先减后加,和 git 一致。
 */
function lcsRows(a: readonly string[], b: readonly string[]): DiffRowT[] {
  if (!a.length) return b.map((text) => ({ t: 'add', text }))
  if (!b.length) return a.map((text) => ({ t: 'del', text }))
  if (a.length * b.length > LCS_MAX_CELLS) {
    return [...a.map((text): DiffRowT => ({ t: 'del', text })), ...b.map((text): DiffRowT => ({ t: 'add', text }))]
  }
  const w = b.length + 1
  const dp = new Int32Array((a.length + 1) * w)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * w + j] =
        a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1])
    }
  }
  const rows: DiffRowT[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push({ t: 'ctx', text: a[i] })
      i++
      j++
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      rows.push({ t: 'del', text: a[i] })
      i++
    } else {
      rows.push({ t: 'add', text: b[j] })
      j++
    }
  }
  while (i < a.length) rows.push({ t: 'del', text: a[i++] })
  while (j < b.length) rows.push({ t: 'add', text: b[j++] })
  return rows
}

/**
 * 同一个改动块里,把 `-` 全部提到 `+` 前面。
 *
 * 回溯天然会吐出 `-a +b -c +d` 这种交错(替换连续几行时必然发生),而 diff 的阅读习惯是
 * 「这几行没了 / 换成了这几行」。不重排的话眼睛得自己配对,而且和详情弹窗里的 Monaco
 * (也是块状呈现)又对不上。
 */
function orderBlocks(rows: readonly DiffRowT[]): DiffRowT[] {
  const out: DiffRowT[] = []
  let at = 0
  while (at < rows.length) {
    if (rows[at].t === 'ctx') {
      out.push(rows[at])
      at++
      continue
    }
    let end = at
    while (end < rows.length && rows[end].t !== 'ctx') end++
    for (let k = at; k < end; k++) if (rows[k].t === 'del') out.push(rows[k])
    for (let k = at; k < end; k++) if (rows[k].t === 'add') out.push(rows[k])
    at = end
  }
  return out
}

/** 中段里过长的未变段折成 `CONTEXT` 行 + 一条 `⋯ N 行未变` + `CONTEXT` 行。 */
function foldGaps(rows: readonly DiffRowT[]): DiffRowT[] {
  const out: DiffRowT[] = []
  let at = 0
  while (at < rows.length) {
    if (rows[at].t !== 'ctx') {
      out.push(rows[at])
      at++
      continue
    }
    let end = at
    while (end < rows.length && rows[end].t === 'ctx') end++
    const run = end - at
    if (run < GAP_MIN) {
      for (let k = at; k < end; k++) out.push(rows[k])
    } else {
      for (let k = at; k < at + CONTEXT; k++) out.push(rows[k])
      out.push({ t: 'gap', text: `⋯ ${run - 2 * CONTEXT} 行未变` })
      for (let k = end - CONTEXT; k < end; k++) out.push(rows[k])
    }
    at = end
  }
  return out
}
