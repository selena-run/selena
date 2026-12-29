// 从「选中了哪几行」生成一份 `git apply` 吃得下的补丁 —— **整套 magit 里唯一能悄悄弄坏
// 用户代码的地方**,所以这一份是纯函数、零依赖、表驱动单测最厚的一份。
//
// ## 为什么补丁在这里生成,而不是渲染层直接送补丁文本
//
// 让渲染层送 patch 文本会省很多事,但那等于「渲染层可以给 git 喂任意补丁」—— 把能力中心
// 让出去了。渲染层只送**坐标**(哪个 hunk、哪几行),补丁由主进程按这里的规则算。
//
// ## 变换规则(写反了照样产出**合法**补丁,apply **会成功**)
//
// | 原行 | 正向 stage(预像=索引) | 反向 unstage/discard(`--reverse`,预像=当前内容) |
// |---|---|---|
// | `' '` 上下文 | 保留 | 保留 |
// | `'+'` ∈ 选中 | 保留 `+` | 保留 `+` |
// | `'+'` ∉ 选中 | **整行丢弃**(预像里不存在,不能当上下文) | **降为 `' '`** |
// | `'-'` ∈ 选中 | 保留 `-` | 保留 `-` |
// | `'-'` ∉ 选中 | **降为 `' '`** | **整行丢弃** |
//
// 一句话:**不选中的、在目标端存在的那一侧降为上下文;在目标端不存在的那一侧删掉。**
// 正反向的目标端相反。
//
// ⚠️ 写反的后果是**静默的**:补丁语法合法、`git apply` 返回 0、界面一切正常,只是索引里
// 多了或少了几行。所以单测钉的是"产出的补丁文本逐字等于什么",不是"apply 成功了没有"。
//
// ## 明确**不给** `git apply` 的四个参数(理由各不相同,别顺手加回来)
//
//  · `--recount` —— 它让 git 按实际行数重算计数,等于把"我们算错了计数"这个 bug **静默掩盖**。
//    要的正相反:算错就让 git 响亮地报 `corrupt patch`。守卫单测断言 argv 里不出现它。
//  · `--3way` —— 失败时退到三方合并,可能往索引里写带冲突标记的内容。
//  · `--ignore-whitespace` —— 模糊匹配可能贴到另一处长得像的地方。我们的 diff 是 apply
//    前一刻生成的,不需要任何模糊。
//  · `--reject` —— 部分应用 + 撒 `.rej`,毁掉原子性。

import type { GitDiffFile, GitDiffLineKind, GitHunk } from '../shared/git-diff'

export type PatchDirection = 'forward' | 'reverse'

/** 渲染层送来的坐标。`lines` 省略 = 整块;给了就是 `hunk.lines` 里的下标。 */
export interface PatchSelection {
  hunks: readonly { readonly index: number; readonly lines?: readonly number[] }[]
}

export interface BuildPatchResult {
  ok: boolean
  /** 可以直接喂 `git apply` 的完整补丁(以 `\n` 结尾);失败时是空串。 */
  patch: string
  /** 拒绝的理由,说人话。 */
  error?: string
  /** 这一次会加/减多少行 —— 回执里要说出来(「暂存了 3 行」比「已暂存」有用得多)。 */
  added: number
  removed: number
}

const fail = (error: string): BuildPatchResult => ({ ok: false, patch: '', error, added: 0, removed: 0 })

/**
 * 一个 hunk 里**必须同选同不选**的行组。
 *
 * 起因只有一个:`\ No newline at end of file`。它是**标记不是行**,跟着它前面那一行走。
 * 致命场景是「给文件末尾补一个换行」,git 给出的 diff 长这样:
 *
 * ```
 * -foo
 * \ No newline at end of file
 * +foo
 * ```
 *
 * 单选 `+foo` 能生成一份**语法合法**的补丁、`git apply` **会成功**,而结果是末尾那个换行
 * 被悄悄改掉了 —— 文件内容"看起来一个字没变"。所以:标记所属的那一行,连同它所在的
 * 那一整段连续改动行,必须一起选。
 *
 * ⚠️ 这条约束**主进程也要再拦一次**(就在这里),永远不信任渲染层的约束 —— 渲染层可以
 * 灰掉复选框,但 IPC 是可以被直接调的。
 */
export function atomicGroups(h: GitHunk): number[][] {
  const groups: number[][] = []
  for (let i = 0; i < h.lines.length; i++) {
    if (h.lines[i].kind !== '\\') continue
    const owner = i - 1
    if (owner < 0) continue
    const k = h.lines[owner].kind
    if (k !== '+' && k !== '-') continue // 标记挂在上下文行上 = 两边末尾都没换行,不危险
    // 把 owner 所在的那一整段连续改动行圈进来。
    // ⚠️ **扫描时要跨过标记本身**:危险的那种 diff 长成 `-foo` / `\ No newline` / `+foo`,
    // 标记正好夹在两行中间。不跨过去的话这一段只圈到 `-foo` 一行、长度为 1 被丢掉,
    // 于是这条防护整个失效 —— 而它不报错,只是拆开选时照常放行。
    const spans = (t: GitDiffLineKind): boolean => t === '+' || t === '-' || t === '\\'
    let a = owner
    while (a - 1 >= 0 && spans(h.lines[a - 1].kind)) a--
    let b = owner
    while (b + 1 < h.lines.length && spans(h.lines[b + 1].kind)) b++
    const g: number[] = []
    for (let j = a; j <= b; j++) if (h.lines[j].kind === '+' || h.lines[j].kind === '-') g.push(j)
    // 同一段里有两个标记时会算出两个一模一样的组 —— 去掉重复的。
    if (g.length > 1 && !groups.some((x) => x.length === g.length && x.every((v, n) => v === g[n]))) groups.push(g)
  }
  return groups
}

/** 一个 hunk 里所有改动行的下标(整块选中时用)。 */
function allChangedIdx(h: GitHunk): number[] {
  const out: number[] = []
  for (let i = 0; i < h.lines.length; i++) if (h.lines[i].kind === '+' || h.lines[i].kind === '-') out.push(i)
  return out
}

interface Transformed {
  /** 变换后的行(已经带上前缀字符,不含换行)。 */
  body: string[]
  oldCount: number
  newCount: number
  added: number
  removed: number
  /** 变换后还剩没剩下真正的改动 —— 一条都没有的 hunk 整个跳过。 */
  hasChange: boolean
}

/**
 * 逐行变换。
 *
 * ⚠️ **必须按下标遍历,不能 `for…of` 再拿 `indexOf` 反查** —— 同一个 hunk 里两行文字完全
 * 相同是家常便饭(空行、`}`、重复的 import),`indexOf` 会一律指向第一处,于是"选了第 7 行"
 * 变成"改了第 2 行"。而它产出的补丁**照样合法、照样 apply 成功**。
 */
function transformAt(h: GitHunk, picked: ReadonlySet<number>, dir: PatchDirection): Transformed {
  const body: string[] = []
  let oldCount = 0
  let newCount = 0
  let added = 0
  let removed = 0
  let hasChange = false
  let lastEmitted = true

  for (let i = 0; i < h.lines.length; i++) {
    const l = h.lines[i]
    if (l.kind === '\\') {
      // 标记跟着它前面那一行走;**不计入 oldCount/newCount**。
      if (lastEmitted) body.push(l.text)
      continue
    }
    if (l.kind === ' ') {
      body.push(` ${l.text}`)
      oldCount++
      newCount++
      lastEmitted = true
      continue
    }
    const sel = picked.has(i)
    if (l.kind === '+') {
      if (sel) {
        body.push(`+${l.text}`)
        newCount++
        added++
        hasChange = true
        lastEmitted = true
      } else if (dir === 'reverse') {
        // 反向的目标端是**新**内容 —— 没选中的 `+` 在那儿真实存在,降为上下文。
        body.push(` ${l.text}`)
        oldCount++
        newCount++
        lastEmitted = true
      } else {
        // 正向的目标端是索引 —— 没选中的 `+` 在那儿**不存在**,不能当上下文,整行丢弃。
        lastEmitted = false
      }
      continue
    }
    // l.kind === '-'
    if (sel) {
      body.push(`-${l.text}`)
      oldCount++
      removed++
      hasChange = true
      lastEmitted = true
    } else if (dir === 'forward') {
      // 正向:没选中的 `-` 在索引里存在,必须作为上下文出现,补丁才匹配得上。
      body.push(` ${l.text}`)
      oldCount++
      newCount++
      lastEmitted = true
    } else {
      // 反向:没选中的 `-` 在新内容里**不存在**,整行丢弃。
      lastEmitted = false
    }
  }
  return { body, oldCount, newCount, added, removed, hasChange }
}

/**
 * 按选中的坐标生成补丁。
 *
 * `dir` 决定的是**预像在哪一侧**,不是"要不要加 `--reverse`" —— 两者是一回事,但想成前者
 * 才推得出上面那张表。调用方拿到补丁后:`forward` 直接 apply,`reverse` 必须带 `--reverse`。
 */
export function buildPatch(file: GitDiffFile, sel: PatchSelection, dir: PatchDirection): BuildPatchResult {
  if (file.blocked) return fail(file.blockedWhy || '这个文件不支持按行操作。')
  if (!file.fileHeader) return fail('这一份 diff 没有文件头 —— 拒绝自己拼一个(rename / 模式位 / blob sha 必有一样对不上)。')
  if (!sel.hunks.length) return fail('没有选中任何东西。')

  const chunks: string[] = []
  let added = 0
  let removed = 0

  /**
   * 头部重算要的两个累计量。**只有多 hunk、或者原始 diff 有基准偏移时才看得出差别**,
   * 所以这两条各配了一个专门的用例。
   *
   * · `dOrig[i]` = **原始** diff 里前 i 块的净行数变化。注意是**全部**前面的块,不只是
   *   选中的那些 —— 没选的块也占着原始编号。
   * · `dEmitted` = 我们**真的发出去**的那些块的净变化。
   *
   * 两者之差 `drift` 就是"原始 diff 假定的位置"和"这份补丁的实际位置"之间的偏移。
   * ⚠️ 早先写的是 `newStart = oldStart + delta`,那条在新建文件上直接错:新文件的
   * `@@ -0,0 +1,2 @@` 里 old 侧起点是 **0**(空侧的约定),new 侧是 1 —— 两者差的那个 1
   * 是基准偏移,不是行数变化。用 `h.<那一侧>Start ± drift` 时基准偏移会自己抵消掉。
   */
  const dOrig: number[] = [0]
  for (let i = 0; i < file.hunks.length; i++) dOrig.push(dOrig[i] + (file.hunks[i].newCount - file.hunks[i].oldCount))
  let dEmitted = 0

  for (const pick of [...sel.hunks].sort((a, b) => a.index - b.index)) {
    const h = file.hunks[pick.index]
    if (!h) return fail(`选中的第 ${pick.index + 1} 块已经不在了 —— 文件在这期间变过,请刷新(g)。`)

    const idx = pick.lines === undefined ? allChangedIdx(h) : [...pick.lines]
    for (const i of idx) {
      const k = h.lines[i]?.kind
      if (k !== '+' && k !== '-') return fail(`第 ${pick.index + 1} 块里的第 ${i + 1} 行不是一处改动 —— 坐标对不上,拒绝。`)
    }
    const picked = new Set(idx)

    // `\ No newline` 的配对:拆开选就拒绝。**这一层是主进程侧的第二道**,渲染层那道只是好看。
    for (const g of atomicGroups(h)) {
      const inSel = g.filter((i) => picked.has(i)).length
      if (inSel !== 0 && inSel !== g.length) {
        return fail(
          '这一处涉及**文件末尾有没有换行**(`\\ No newline at end of file`),那一对必须一起选 —— ' +
            '只选一半会生成一份合法的、apply 会成功的补丁,而结果是末尾的换行被悄悄改掉。'
        )
      }
    }

    const t = transformAt(h, picked, dir)
    if (!t.hasChange) continue // 一条改动都不剩的 hunk 整个跳过(它也不参与 delta)

    // 头部重算。**两侧只有一侧是"原样"的**:
    //  · forward 的预像是旧内容 ⇒ oldStart/oldCount 原样,newStart 按 drift 推;
    //  · reverse 的预像是新内容 ⇒ newStart/newCount 原样,oldStart 反着推。
    const drift = dEmitted - dOrig[pick.index]
    let oldStart: number
    let newStart: number
    if (dir === 'forward') {
      oldStart = h.oldStart
      newStart = h.newStart + drift
    } else {
      newStart = h.newStart
      oldStart = h.oldStart - drift
    }
    // 计数为 0 时 git 的写法是 `-0,0`(起点减一),照办 —— 不照办 apply 会报 corrupt patch。
    const oldSpec = t.oldCount === 0 ? `${Math.max(0, oldStart - 1)},0` : `${oldStart},${t.oldCount}`
    const newSpec = t.newCount === 0 ? `${Math.max(0, newStart - 1)},0` : `${newStart},${t.newCount}`
    chunks.push(`@@ -${oldSpec} +${newSpec} @@\n${t.body.join('\n')}\n`)

    dEmitted += t.newCount - t.oldCount
    added += t.added
    removed += t.removed
  }

  if (!chunks.length) return fail('选中的那些块变换之后一处改动都不剩 —— 什么都不会做。')
  // ⚠️ 必须以 `\n` 结尾。不以换行结尾时 git 报的是 `corrupt patch at line N`,而那个 N
  // 指向的是最后一行,和真正的原因(缺一个换行)完全对不上,查错方向会整个偏掉。
  return { ok: true, patch: `${file.fileHeader}${chunks.join('')}`, added, removed }
}
