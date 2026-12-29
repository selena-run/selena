// LLM 吐出来的 ASCII 框图 → svgbob 真能画对的 ASCII 框图。**纯函数,零依赖**,
// 主进程/renderer/手机端都能 import(和 shared 下大多数文件一样,不碰 DOM)。
//
// ━━ 为什么需要这一层 ━━
//
// svgbob 是**按字符网格找矩形**的:一个框能不能闭合,取决于上下边框的 `+` 和中间那些 `|`
// 落在**同一显示列**上。而一个汉字占 2 列、拉丁占 1 列 —— 于是「每行看起来一样长」和
// 「每行显示列数一样」是两件事,写图的人(和模型)对齐的是前者,svgbob 量的是后者。
//
// 差一列不报错、退出码 0、吐一张残图出来(实测)。所以必须在喂给它之前先把列对齐,
// 并且要有一道闸判断「这张图到底能不能画」—— 见文件末尾的 `inspect`。
//
// ━━ 三条规则,每一条都是实测出来的(2026-08-24,20 张中文语料 + 受控实验) ━━
//
// ① **宽度重对齐**:锚点列只从**纯边框行**取,再把内容行里的 `|`/`+` 吸附上去。
//    锚点必须只信纯边框行 —— 第一版从所有行统计,而内容行本身就是歪的,锚点被自己要修的
//    东西污染,越修越歪。20 张语料里它改了 7 张(原样全是坏的),7/7 修好,另外 13 张没碰
//    (原样就是对的),0 回归。
//
// ② **引号段的行尾补偿**(⚠️ **按后端开关,默认关**,见 `Quirks`):某些 svgbob 版本的
//    `"..."` 转义遇到中文会把后面的东西往右推。受控实验(引号内 CJK 数 0→4,行显示宽度恒定):
//    · svgbob **0.7.6**(kroki 跑的那版):右边框偏移 0/+1/+2/+3/+4 列,严格线性 ⇒ 需要补偿。
//      补偿办法是含转义段的行**行尾少填 N 个空格**(N = 该行所有引号内宽字符数),4/4 复原。
//      这是 upstream #38:2019 年提、2021 年标 fixed、0.7.6 上仍复现,而且那次提交把
//      `tests/issue38.rs` 删了、新测试拿码点索引 `Cell::new(17,0)` 把错误行为固化了。
//    · 我们**实际在跑**的 `svgbob-wasm@1.0.0`(2022 年那次打包,svgbob 更早的版本):
//      同一组实验里矩形恒为 `x=4 width=104`,**没有这个 bug** ⇒ 补偿反而会把框弄窄 2 列。
//    也就是说 #38 是 2022 之后引入的**回归**,不是老毛病。所以这条规则挂在 `Quirks` 上,
//    哪天换回新版 svgbob(自编 wasm)再打开,别把它从代码里删掉。
//
// ③ **ambiguous 宽度一律按 1 列**,和 svgbob 对齐。这条最反直觉:`─ │ ┌ → • ○` 这些是
//    East Asian Width = Ambiguous,`unicode-width` 的 `width()` 恒返回 1(svgbob 调的就是
//    它,不是 `width_cjk()`,全仓库零个 `width_cjk` 匹配),而**中文配置的终端把它们渲染成
//    2 列**。于是一个中文用户在自己终端里「照着看起来齐」画出来的图,喂给 svgbob 必崩。
//    实测:同样的内容行,10 根 `─` 的版本 svgbob 看是 [12,12,12] 画出完整的框;5 根 `─` 的
//    版本(中文终端里才是齐的那版)svgbob 看是 [7,12,7],右边框整条脱落。
//    ⇒ 字体解决不了这个问题。字体只管「人写的时候看着齐不齐」,管不了 svgbob 怎么数。

// ── 显示宽度 ──────────────────────────────────────────────────────────────

// East Asian Width = W 或 F 的码点区间,[start,end] 成对扁平存放。
//
// 来源:Python 3.9 的 `unicodedata`(**Unicode 13.0**)导出**已分配**的 W/F 码点,再并上
// UAX #11 规定的「未分配也算宽」的五段(U+3400–4DBF / 4E00–9FFF / F900–FAFF / 平面 2、3)。
//   ⚠️ Python 3.9 对未分配码点的 `east_asian_width` 一律返回 `'F'`,那是它自己的兜底、
//      不是 UCD 的值 —— 不按 category=='Cn' 过滤掉,导出来会是 692 个区间而不是 116 个。
// 版本正好对得上:kroki 跑的 svgbob 0.7.6 依赖 `unicode-width = "0.1.9"`,那一版的表
// 也是 Unicode 13.0。以后换自编 wasm 且升了 unicode-width,这张表要跟着重导。
const WIDE: readonly number[] = [
  0x1100, 0x115f, 0x231a, 0x231b, 0x2329, 0x232a, 0x23e9, 0x23ec, 0x23f0, 0x23f0, 0x23f3, 0x23f3,
  0x25fd, 0x25fe, 0x2614, 0x2615, 0x2648, 0x2653, 0x267f, 0x267f, 0x2693, 0x2693, 0x26a1, 0x26a1,
  0x26aa, 0x26ab, 0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26ce, 0x26ce, 0x26d4, 0x26d4, 0x26ea, 0x26ea,
  0x26f2, 0x26f3, 0x26f5, 0x26f5, 0x26fa, 0x26fa, 0x26fd, 0x26fd, 0x2705, 0x2705, 0x270a, 0x270b,
  0x2728, 0x2728, 0x274c, 0x274c, 0x274e, 0x274e, 0x2753, 0x2755, 0x2757, 0x2757, 0x2795, 0x2797,
  0x27b0, 0x27b0, 0x27bf, 0x27bf, 0x2b1b, 0x2b1c, 0x2b50, 0x2b50, 0x2b55, 0x2b55, 0x2e80, 0x2e99,
  0x2e9b, 0x2ef3, 0x2f00, 0x2fd5, 0x2ff0, 0x2ffb, 0x3000, 0x303e, 0x3041, 0x3096, 0x3099, 0x30ff,
  0x3105, 0x312f, 0x3131, 0x318e, 0x3190, 0x31e3, 0x31f0, 0x321e, 0x3220, 0x3247, 0x3250, 0x4dbf,
  0x4e00, 0xa48c, 0xa490, 0xa4c6, 0xa960, 0xa97c, 0xac00, 0xd7a3, 0xf900, 0xfaff, 0xfe10, 0xfe19,
  0xfe30, 0xfe52, 0xfe54, 0xfe66, 0xfe68, 0xfe6b, 0xff01, 0xff60, 0xffe0, 0xffe6, 0x16fe0, 0x16fe4,
  0x16ff0, 0x16ff1, 0x17000, 0x187f7, 0x18800, 0x18cd5, 0x18d00, 0x18d08, 0x1b000, 0x1b11e,
  0x1b150, 0x1b152, 0x1b164, 0x1b167, 0x1b170, 0x1b2fb, 0x1f004, 0x1f004, 0x1f0cf, 0x1f0cf,
  0x1f18e, 0x1f18e, 0x1f191, 0x1f19a, 0x1f200, 0x1f202, 0x1f210, 0x1f23b, 0x1f240, 0x1f248,
  0x1f250, 0x1f251, 0x1f260, 0x1f265, 0x1f300, 0x1f320, 0x1f32d, 0x1f335, 0x1f337, 0x1f37c,
  0x1f37e, 0x1f393, 0x1f3a0, 0x1f3ca, 0x1f3cf, 0x1f3d3, 0x1f3e0, 0x1f3f0, 0x1f3f4, 0x1f3f4,
  0x1f3f8, 0x1f43e, 0x1f440, 0x1f440, 0x1f442, 0x1f4fc, 0x1f4ff, 0x1f53d, 0x1f54b, 0x1f54e,
  0x1f550, 0x1f567, 0x1f57a, 0x1f57a, 0x1f595, 0x1f596, 0x1f5a4, 0x1f5a4, 0x1f5fb, 0x1f64f,
  0x1f680, 0x1f6c5, 0x1f6cc, 0x1f6cc, 0x1f6d0, 0x1f6d2, 0x1f6d5, 0x1f6d7, 0x1f6eb, 0x1f6ec,
  0x1f6f4, 0x1f6fc, 0x1f7e0, 0x1f7eb, 0x1f90c, 0x1f93a, 0x1f93c, 0x1f945, 0x1f947, 0x1f978,
  0x1f97a, 0x1f9cb, 0x1f9cd, 0x1f9ff, 0x1fa70, 0x1fa74, 0x1fa78, 0x1fa7a, 0x1fa80, 0x1fa86,
  0x1fa90, 0x1faa8, 0x1fab0, 0x1fab6, 0x1fac0, 0x1fac2, 0x1fad0, 0x1fad6, 0x20000, 0x2fffd,
  0x30000, 0x3fffd
]

/**
 * 一个码点在 **svgbob 的网格里**占几格。永远是 1 或 2。
 *
 * ⚠️ 这不是「终端里占几列」,也不是「浏览器里多宽」,是 svgbob 的 `StringBuffer::from`
 * (`buffer/string_buffer.rs:84`)那一句 `for _i in 1..ch.width() { row.push('\u{0}') }` 的
 * 结果:每个字符先占一格,宽字符再补一格。所以
 *   · ambiguous(`─ │ → •`)= **1**,不是 2;
 *   · 组合符号、变体选择符(U+FE0F)、零宽字符 = **1**,不是 0
 *     —— `unicode-width` 对它们返回 `Some(0)`,`1..0` 这个循环不跑,但字符本身**已经
 *     push 进去了**。这就是 `⚠️`(U+26A0 + U+FE0F)在 svgbob 里占 2 格、渲染出来却只有
 *     1 个字宽的原因,那个 emoji 的间距错位是这么来的,不是字体问题。
 */
export function cellsOfCodePoint(cp: number): 1 | 2 {
  let lo = 0
  let hi = WIDE.length / 2 - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (cp < WIDE[mid * 2]) hi = mid - 1
    else if (cp > WIDE[mid * 2 + 1]) lo = mid + 1
    else return 2
  }
  return 1
}

/** 一行文字在 svgbob 网格里占几格。按**码点**遍历,不是 UTF-16 码元 —— emoji 是代理对。 */
export function lineCells(line: string): number {
  let n = 0
  for (const ch of line) n += cellsOfCodePoint(ch.codePointAt(0) as number)
  return n
}

// ── 图元字符 ──────────────────────────────────────────────────────────────

/** 会被吸附到锚点列上的「竖向标记」。ASCII 的 `|`/`+`,以及 Unicode 框线的竖线与角。 */
const MARK = new Set([...'|+', ...'│┃║┆┇┊┋╎╏', ...'┌┐└┘├┤┬┴┼╭╮╰╯╔╗╚╝╠╣╦╩╬'])

/** 横线。只用来判断内容行里的 `+` 是不是接在线段上 —— 见 `isMarkAt`。 */
const DASH = new Set([...'-=', ...'─━┄┅┈┉'])

/**
 * **内容行**里第 `i` 个码点是不是竖向标记。`+` 在这儿要多问一句。
 *
 * 起因是一张本来完全对齐(每行 80 格)的图被这个模块推宽成 87/93 格:正文里的
 * `= remote-server.ts + agent`、`运行时 + MCP + 调度器`,那几个加号被当成竖边框,
 * 硬吸到最右边的锚点列上,把整行撕开;`misalignedMarks` 又把它们数成错位,
 * 于是 `inspect` 报「内容比框还宽」把整张图拦下 —— 图没歪,是我们认错了图元。
 *
 * 判据取的是 svgbob 自己那条:`+` 得**邻接线段**才连得成图元,孤立的加号它也画不出来。
 * 所以只有左右紧挨着横线、或顶在行首/行尾时才算。落选的是正文写法 `a + b`(两侧空格)、
 * `C++`(邻居是字母和另一个 `+`,都不是横线 —— 这也是这里只认横线、不认 `+` 的原因,
 * 否则 `C++` 里两个加号会互相作保)。
 *
 * 代价:`|    +    |` 这种两侧留白的孤立交叉点不再被吸附。不心疼 —— svgbob 本来也
 * 连不上它,吸过去只是把一个画不出来的点挪个位置。
 *
 * 纯边框行不走这儿(那儿没有正文,`+` 一定是图元),见 `anchorsOf`。
 */
function isMarkAt(a: string[], i: number): boolean {
  const ch = a[i]
  if (!MARK.has(ch)) return false
  if (ch !== '+') return true
  const seg = (c: string | undefined): boolean => c === undefined || DASH.has(c)
  return seg(a[i - 1]) || seg(a[i + 1])
}

/**
 * **只在纯边框行上**额外算作锚点的字符:svgbob 的圆角写法 `.` 和 `'`。
 *
 * 为什么不直接并进 `MARK`:那两个字符在正文里太常见了(`v1.2`、`it's`),一并进去,
 * 内容行里的每个句点都会被当成竖线吸到锚点列上,把文字撕开。而纯边框行里不可能有正文,
 * 在那儿认它们是安全的。少了这一条,`.----.` / `'----'` 这种圆角框整张图取不到锚点。
 */
const ROUND = new Set([...".'"])

/** 一整行只由这些字符组成 ⇒ 它是「纯边框行」,可以拿来当锚点的来源。
 *  判据是**不含任何文字**,所以这里列的是全部图元 + 空白。 */
const BORDER_CH = new Set([
  ...' \t',
  ...'|+-=*.\'^v<>/\\',
  ...'─━│┃┄┅┆┇┈┉┊┋',
  ...'┌┐└┘├┤┬┴┼╭╮╰╯',
  ...'═║╔╗╚╝╠╣╦╩╬',
  ...'▲▼◀▶△▽◁▷↑↓←→'
])

/** 这一行是不是纯边框/连线行(不含任何文字)。空行**不算** —— 它给不出锚点。 */
function isBorderLine(cps: string[]): boolean {
  let seen = false
  for (const ch of cps) {
    if (!BORDER_CH.has(ch)) return false
    if (ch !== ' ' && ch !== '\t') seen = true
  }
  return seen
}

/** 把一行拆成码点数组(`[...s]` 就是按码点拆,但写清楚意图)。 */
const cps = (s: string): string[] => Array.from(s)

/** 行尾的空白去掉。归一化的产物一律不留行尾空格 —— 它们对 svgbob 没意义,只让 diff 变脏。 */
const rstrip = (s: string): string => s.replace(/[ \t]+$/, '')

/**
 * 每个码点是不是**在引号段里面**(含两侧的引号本身)。
 *
 * 引号段是纯文本,里面的 `|` `+` `/` 全都不是图元 —— 少了这一步的表现是
 * `| "a/b\c*d|e"   |` 里那个 `|` 被当成右边框,整行被吸附算法拦腰折断
 * (实测 q1-slash:错位数从 1 修成 1,越修越乱)。
 *
 * 配对规则跟 svgbob 的 `util.rs::escape_string` 一致:`\"` 不算段界;
 * 落单的最后一个 `"` 不成段(upstream #96,那种行本来就渲染不对)。
 */
function quoteMask(a: string[]): boolean[] {
  const m = new Array<boolean>(a.length).fill(false)
  let i = 0
  while (i < a.length) {
    if (a[i] !== '"') {
      i++
      continue
    }
    let j = i + 1
    while (j < a.length) {
      if (a[j] === '\\' && a[j + 1] === '"') {
        j += 2
        continue
      }
      if (a[j] === '"') break
      j++
    }
    if (j >= a.length) break // 落单的引号,后面不算段
    for (let k = i; k <= j; k++) m[k] = true
    i = j + 1
  }
  return m
}

// ── ① 锚点 ────────────────────────────────────────────────────────────────

/**
 * 从**纯边框行**里收集所有竖向标记的显示列,升序去重。
 *
 * ⚠️ 只信纯边框行,是这整个算法的关键。含中文的内容行本身就是歪的,拿它们统计锚点等于
 * 让要修的东西自己定义什么叫「对」—— 第一版就是这么写的,结果是越修越歪。
 */
export function anchorsOf(lines: string[]): number[] {
  const hit = new Set<number>()
  for (const ln of lines) {
    const a = cps(ln)
    if (!isBorderLine(a)) continue
    let col = 0
    for (const ch of a) {
      // 边框行上 `.` `'` 也算锚点(圆角框),内容行上不算 —— 见 ROUND 那段注释。
      if (MARK.has(ch) || ROUND.has(ch)) hit.add(col)
      col += cellsOfCodePoint(ch.codePointAt(0) as number)
    }
  }
  return [...hit].sort((x, y) => x - y)
}

/**
 * 有多少个竖向标记**没有**落在锚点列上。这是这个模块唯一的「坏掉程度」指标,
 * 归一化前后各算一次就是闸门的判据(见 `inspect`)。
 *
 * 为什么不去数渲染出来的 SVG 里的「悬空竖线」:那要先跑一次真渲染(网络/wasm 往返),
 * 而这里要的信息在源码上已经全有了 —— 框裂开的**充要条件**就是竖线没对齐到边框列。
 * 顺带的好处是这道闸离线可用,而且和归一化器共用同一套锚点定义,不会两边打架。
 */
export function misalignedMarks(lines: string[]): number {
  const A = new Set(anchorsOf(lines))
  if (!A.size) return 0
  let bad = 0
  for (const ln of lines) {
    const a = cps(ln)
    if (isBorderLine(a)) continue
    const q = quoteMask(a)
    let col = 0
    for (let i = 0; i < a.length; i++) {
      if (!q[i] && isMarkAt(a, i) && !A.has(col)) bad++
      col += cellsOfCodePoint(a[i].codePointAt(0) as number)
    }
  }
  return bad
}

// ── ② 引号补偿 ────────────────────────────────────────────────────────────

/**
 * 这一行的引号段里有多少个宽字符 —— 就是 svgbob 会把后面内容往右推的列数。
 *
 * 段的判定和 svgbob 的 `util.rs::escape_string` 一致:成对的 `"`,`\"` 不算段界。
 * 落单的最后一个 `"` 不成段(upstream #96 就是这个,那种行本来就渲染不对)。
 */
export function quotedWideCount(line: string): number {
  const a = cps(line)
  let n = 0
  let i = 0
  while (i < a.length) {
    if (a[i] !== '"') {
      i++
      continue
    }
    // 找配对的收引号
    let j = i + 1
    let inner = 0
    while (j < a.length) {
      if (a[j] === '\\' && a[j + 1] === '"') {
        j += 2
        continue
      }
      if (a[j] === '"') break
      if (cellsOfCodePoint(a[j].codePointAt(0) as number) === 2) inner++
      j++
    }
    if (j >= a.length) break // 落单的引号,不算
    n += inner
    i = j + 1
  }
  return n
}

/**
 * 给含引号段的行做行尾补偿:在**最后一个收引号之后**的填充空格里扣掉 N 个。
 *
 * 扣在引号之后而不是行首,是因为 svgbob 的偏移是从转义段开始往右传的 —— 段之前的东西
 * (通常是左边框 `|`)位置是对的,不能动。返回 `null` 表示**扣不动**(那一段后面没有
 * 足够的空格),调用方应当据此判定这一行没救,而不是硬扣把别的东西挤坏。
 */
function compensateLine(line: string): { text: string; short: 0 } | { text: null; short: number } {
  const n = quotedWideCount(line)
  if (n === 0) return { text: line, short: 0 }
  const a = cps(line)
  const q = quoteMask(a)

  // 可扣的空格块 = 引号**外面**的连续空格。按优先级排:
  //  ① 最后一个收引号之后的(那是为了对齐补出来的,扣掉最无害)
  //  ② 其余的(比如左边框和开引号之间)。扣这些同样能把右边框往回拉 —— svgbob 的偏移是从
  //     转义段往右传的,在段**之前**少一列,段本身连同后面所有东西一起左移一列,净效果一样。
  let last = -1
  for (let i = 0; i < a.length; i++) if (a[i] === '"') last = i
  const runs: Array<{ at: number; len: number; after: boolean }> = []
  for (let i = 0; i < a.length; ) {
    if (q[i] || a[i] !== ' ') {
      i++
      continue
    }
    const s = i
    while (i < a.length && !q[i] && a[i] === ' ') i++
    runs.push({ at: s, len: i - s, after: s > last })
  }
  runs.sort((x, y) => Number(y.after) - Number(x.after) || y.at - x.at)

  let need = n
  const drop: Array<[number, number]> = []
  for (const r of runs) {
    if (need <= 0) break
    const take = Math.min(need, r.len)
    drop.push([r.at, take])
    need -= take
  }
  // 一个都不够就整个不动:扣一半只会把图弄成另一种坏,而闸门看到 short>0 会直接拦下。
  if (need > 0) return { text: null, short: need }
  // 从后往前删,不然前面的删除会把后面的下标顶掉
  for (const [at, len] of drop.sort((x, y) => y[0] - x[0])) a.splice(at, len)
  return { text: a.join(''), short: 0 }
}

// ── 归一化 ────────────────────────────────────────────────────────────────

/** 一次归一化的诊断。`kind` 是给闸门看的,`line` 是 0 基行号。 */
export type Note =
  | { kind: 'no-anchor' } // 全图没有一行是纯边框行 ⇒ 无从对齐(时序图常见)
  | { kind: 'overflow'; line: number } // 内容比框宽,撑开了但上下边框没跟着长 ⇒ 仍是坏的
  | { kind: 'quote-cjk'; line: number; shift: number } // 做了引号补偿
  | { kind: 'quote-stuck'; line: number; shift: number; short: number } // 该补偿但空格不够扣
  | { kind: 'ambiguous-2col' } // 这张图是按「ambiguous 算 2 列」画的 ⇒ svgbob 必崩
  | { kind: 'file-tree' } // 目录树 ⇒ svgbob 会把 `/` 和树枝拆成线段,无解

export type NormalizeResult = {
  /** 归一化后的源码。即使 `ok` 为假也给,调用方可能想展示它。这是**要喂给 svgbob** 的那份。 */
  text: string
  /**
   * 只做了对齐、**还没做引号补偿**的中间态。量「对齐得好不好」必须量它,不能量 `text`。
   *
   * 因为补偿是**故意把源码错开** N 列去抵消后端的 #38 偏移 —— 补偿越成功,`text` 在
   * 「每根竖线都落在边框列上」这个尺度下看起来越坏。拿 `text` 当判据的话,`SVGBOB_0_7_6`
   * 那条路上任何补偿成功的行都会被闸门判死(实测:6 个宽字符 ⇒ 右边框左移 6 列 ⇒ after=1),
   * 于是整条补偿路径永远走不到 ok=true —— 一段永不生效的死代码,而症状要等到有人
   * 换后端、打开开关那天才出现。
   *
   * 后端没有 #38 时(今天的默认),它和 `text` 逐字节相同。
   */
  aligned: string
  /** 和输入相比有没有变化。 */
  changed: boolean
  notes: Note[]
}

// ── 后端怪癖 ──────────────────────────────────────────────────────────────

/**
 * 渲染后端的行为差异。**归一化是在替某个具体的 svgbob 版本纠错**,所以它必须知道自己在替谁纠。
 *
 * 目前只有一条,但这个类型存在本身就是那条重要事实的载体:同一段 ASCII,不同版本的 svgbob
 * 画出来不一样,「怎么归一化才对」跟着版本走。写死成常量的话,换后端时症状是**图悄悄窄两列**
 * —— 没有报错、没有测试会红,只有肉眼能看出来。
 */
export type Quirks = {
  /**
   * 后端有没有 upstream #38:引号段(`"..."`)里每个宽字符会把它后面的东西往右推一列。
   * 有 ⇒ 行尾少填 N 个空格来抵消(见文件头 ②)。
   */
  quoteCjkShift: boolean
  /**
   * 后端会不会**吃掉宽字符后面那一个空格**:`主进程 wasm` 里,宽字符占两格、第二格是占位,
   * 而分段算法把紧随其后的**那一个**空格当成占位格消费了 —— 于是 `程` 和 `wasm` 被发进同一个
   * `<text>`,中间的空格凭空消失,ASCII 段整体左移一格。
   *
   * 恰好一个空格才中招:0 个正常(本来就该紧贴)、≥2 个正常(吃掉一个还剩得下)。反方向
   * (`wasm 主进程`,ASCII 在前)完全正常。受控实验的表在 `main/svgbob.ts` 的 `unglueCjk` 上。
   *
   * 有 ⇒ 渲染完在 SVG 上拆回来(`unglueCjk`),**不是**改输入源码 —— 改源码只能把间距从
   * 1 格变成 2 格(得多塞一个空格让它吃),那是拿一种错换另一种错。
   */
  eatsCjkSpace: boolean
}

/** 我们实际在跑的后端:`svgbob-wasm@1.0.0`。实测**没有** #38(见文件头 ②),但**有**吞空格。 */
export const SVGBOB_WASM_1_0: Quirks = { quoteCjkShift: false, eatsCjkSpace: true }

/**
 * svgbob 0.7.6(kroki 上跑的那版)。**有** #38,需要引号补偿。留着给回归测试当对照组。
 *
 * `eatsCjkSpace` 这条**没有单独做受控实验**(不想为一个对照组挂回 kroki 的网络依赖):
 * 选 true 是从 29 张语料的严格比对推定的 —— 两个后端逐坐标一致的有 27 张,其中包含中英
 * 混排的 corpus/08,所以吞空格这个行为两边应该同源。真要换到 0.7.6 时得先验这一条。
 */
export const SVGBOB_0_7_6: Quirks = { quoteCjkShift: true, eatsCjkSpace: true }

/**
 * 把一段 ASCII 图按**显示宽度**重新对齐。**永不抛**,最坏情况原样返回。
 *
 * 只动内容行:纯边框行是锚点的来源,动它们等于动标尺。
 *
 * @param quirks 要替**哪个** svgbob 纠错。默认是我们打包的那个,见 `Quirks`。
 */
export function normalize(src: string, quirks: Quirks = SVGBOB_WASM_1_0): NormalizeResult {
  const notes: Note[] = []
  const raw = src.replace(/\r\n?/g, '\n').split('\n')
  while (raw.length && !raw[raw.length - 1].trim()) raw.pop()

  const A = anchorsOf(raw)
  if (!A.length) {
    // 没有纯边框行就没有标尺。**原样返回**而不是瞎猜一个 —— 时序图(`participant` 那种
    // 竖着的生命线)天然没有横边框,强行按最长行对齐只会把它弄得更坏。
    notes.push({ kind: 'no-anchor' })
    const t = raw.map(rstrip).join('\n')
    return { text: t, aligned: t, changed: false, notes }
  }

  const out: string[] = []
  /** 与 `out` 一一对应,但停在补偿之前。见 `NormalizeResult.aligned`。 */
  const alignedOut: string[] = []
  for (let li = 0; li < raw.length; li++) {
    const a = cps(raw[li])
    if (isBorderLine(a)) {
      out.push(rstrip(raw[li]))
      alignedOut.push(rstrip(raw[li]))
      continue
    }
    // 这一行里每个竖向标记的 (显示列, 码点下标)。引号段里的一律跳过 —— 那是纯文本。
    const q = quoteMask(a)
    const marks: Array<[number, number]> = []
    let col = 0
    for (let i = 0; i < a.length; i++) {
      if (!q[i] && isMarkAt(a, i)) marks.push([col, i])
      col += cellsOfCodePoint(a[i].codePointAt(0) as number)
    }
    if (!marks.length) {
      out.push(rstrip(raw[li]))
      alignedOut.push(rstrip(raw[li]))
      continue
    }

    let buf = ''
    let cur = 0 // buf 目前占了几个显示列
    let prev = 0 // 上一个标记之后的码点下标
    let used = -1 // 上一个标记吸到的锚点列 —— 保证吸附是**单调递增**的
    let overflow = false
    for (const [c, i] of marks) {
      const cand = A.filter((x) => x > used)
      const pool = cand.length ? cand : [A[A.length - 1]]
      // 单调递增地吸到最近的锚点。不加 `> used` 这条,两个挨着的 `|` 会吸到同一列上,
      // 把中间那一格内容挤没。
      let t = pool[0]
      for (const x of pool) if (Math.abs(x - c) < Math.abs(t - c)) t = x
      used = t

      const seg = rstrip(a.slice(prev, i).join(''))
      const segw = lineCells(seg)
      const avail = t - cur
      if (segw > avail) overflow = true // 内容撑破了框,见下面 L2 那段
      buf += seg + ' '.repeat(Math.max(0, avail - segw))
      // 撑破时**不截断**:宁可把这一行推宽(闸门会因此判它不可渲染),也不能悄悄吃掉字。
      cur = Math.max(t, cur + segw)
      buf += a[i]
      cur += 1
      prev = i + 1
    }
    const aligned = rstrip(buf + a.slice(prev).join(''))
    alignedOut.push(aligned)
    let line = aligned

    // L2:内容比框宽。归一化**改了但没修好** —— 内容行被推宽了,上下边框没跟着变长,
    // 结果还是一张裂开的图。这是唯一「动了手结果仍坏」的情况,所以必须记下来让闸门拦住,
    // 不能当成修好了。(要真修得反向把整个框撑宽,那已经不是对齐、是重排版了。)
    if (overflow) notes.push({ kind: 'overflow', line: li })

    // ② 引号补偿。放在对齐**之后** —— 补偿动的是给对齐补出来的那些空格。
    // 后端没有 #38 就一步都别做:那时候源码本来是对的,扣空格等于亲手把框弄窄。
    const shift = quirks.quoteCjkShift ? quotedWideCount(line) : 0
    if (shift > 0) {
      const fixed = compensateLine(line)
      if (fixed.text === null) notes.push({ kind: 'quote-stuck', line: li, shift, short: fixed.short })
      else {
        notes.push({ kind: 'quote-cjk', line: li, shift })
        line = fixed.text
      }
    }
    out.push(line)
  }

  const text = out.join('\n')
  return { text, aligned: alignedOut.join('\n'), changed: text !== raw.map(rstrip).join('\n'), notes }
}

// ── ③ 「这张图是在中文终端里画的」检测 ────────────────────────────────────

/**
 * 这张图是不是按 **ambiguous = 2 列**画的?是的话 svgbob 必崩,而且**归一化救不了**。
 *
 * 判据:图里有 ambiguous 宽度的框线字符,且「每行等宽」在 A=2 下成立、在 A=1 下不成立。
 * 那说明作者是在一个把 `─│` 渲染成双宽的终端里(iTerm2 的 ambiguous-width 选项、
 * 大多数 CJK 等宽字体)照着「看起来齐」画的。
 *
 * 为什么救不了:横线的**根数**本身就少了一半,补空格补不出横线来。只能让人重画,
 * 或者叫模型改用纯 ASCII 的 `+---+`。
 */
export function drawnForCjkTerminal(src: string): boolean {
  const lines = src.split('\n').map(rstrip).filter((l) => l.trim())
  if (lines.length < 2) return false
  let amb = false
  const w1: number[] = []
  const w2: number[] = []
  for (const ln of lines) {
    let a = 0
    let b = 0
    for (const ch of ln) {
      const cp = ch.codePointAt(0) as number
      const wide = cellsOfCodePoint(cp) === 2
      // ambiguous 的框线/箭头字符:U+2190–21FF 箭头、U+2500–257F 制表符、U+25A0–25FF 几何图形
      const isAmb =
        !wide && ((cp >= 0x2190 && cp <= 0x21ff) || (cp >= 0x2500 && cp <= 0x257f) || (cp >= 0x25a0 && cp <= 0x25ff))
      if (isAmb) amb = true
      a += wide ? 2 : 1
      b += wide || isAmb ? 2 : 1
    }
    w1.push(a)
    w2.push(b)
  }
  if (!amb) return false
  const flush = (xs: number[]): boolean => xs.every((x) => x === xs[0])
  return flush(w2) && !flush(w1)
}

// ── ④ 目录树检测 ──────────────────────────────────────────────────────────

/**
 * 这是不是一棵**文件/目录树**?是的话别喂给 svgbob,它画不了,而且**加引号也救不了**。
 *
 * 实测两条都试过:
 *   · 不加引号 —— `├── src/` 里的 `/` 被当成斜线图元画成一条线,`├──` 被拆成孤立的
 *     竖线段和横线段,整棵树肢解;
 *   · 整行加引号(`"├── src/"`)—— 更糟,五行只渲染出 `pr` 两个字母和一个 `├` 碎片
 *     (upstream #79「Cut off Text when using Quotes」,2021 年提的,至今开着)。
 * 这不是对齐问题,是语义问题:svgbob 的字符表里 `/` `├` 就是图元,没有开关能关掉。
 *
 * 判据放宽一点没关系 —— 判错的代价只是「退回代码块显示」,而目录树本来用等宽文本就很好看。
 */
export function looksLikeFileTree(src: string): boolean {
  const lines = src.split('\n').filter((l) => l.trim())
  if (lines.length < 2) return false
  // 树枝前缀:Unicode 的 `├──`/`└──`/`│`,或 ASCII 的 `+--`/`|--`,行首(可带缩进)出现。
  // 前缀里带上 `"` —— 「整行加引号想躲开图元」正是人遇到这个问题时的第一反应,而那条路更坏
  // (实测五行只渲染出 `pr` 和一个 `├` 碎片),不能因为多了一对引号就漏判。
  const branch = lines.filter((l) => /^["\s|│]*(├──|└──|\+--|`--|\|--)/.test(l)).length
  if (branch < 2) return false
  // 且确实是**路径**而不是流程图:有行以 `/` 结尾,或有带扩展名的文件名。
  // 一行就够 —— `branch >= 2` 已经是很强的信号了,而漏判的代价(一根斜杠被画成斜线,
  // 实测 corpus-19)比误判的代价(退回代码块,而目录树本来就适合用代码块看)大。
  const pathy = lines.filter((l) => /\/"?\s*$/.test(l) || /[\w一-鿿]\.\w{1,5}"?\s*$/.test(l)).length
  return pathy >= 1
}

// ── ⑤ 「这段没声明语言的代码块里是不是一张图」 ──────────────────────────────

/**
 * 这段文本**看起来像不像**一张框图。给「裸 ``` 代码块」当准入判据 —— 只回答「要不要送去画」,
 * 不回答「画不画得出来」(那是 `inspect` 的事,两道闸串联)。
 *
 * ━━ 为什么需要它 ━━
 *
 * 真实世界的 ASCII 图**基本不标语言**:README、RFC、`--help` 输出、以及我们自己仓库里的
 * `设计文档:55`,清一色是裸 ```。而 svgbob 管线的价值恰恰在「渲染既有的
 * ASCII」—— 只认 ```svgbob 等于这个能力对存量文档全部失效。
 *
 * ━━ 为什么不能拿 `inspect` 当准入判据 ━━
 *
 * `inspect` 的四条判据全是**否定式**的(在中文终端画的 / 没锚点还错位 / 撑破框 / 修完仍错位)。
 * 一段 shell 脚本喂进去:没有纯边框行 ⇒ `no-anchor`,而 `before` 是 0(没有锚点就没有"错位"
 * 这回事,`misalignedMarks` 首行就 return 0)⇒ **ok = true**。于是每一段日志、每一段代码都会
 * 被画成一张全是文字的 SVG。所以准入必须是一条独立的**肯定式**判据。
 *
 * ━━ 判据:找"柱子",不找"横线" ━━
 *
 * 三条全中才算图,每一条都在挡一类具体的假阳性:
 *   ① **≥ 2 行"纯边框行且含竖向标记"**。纯边框行(`isBorderLine`)本身不够 —— `---------`
 *      和 `=========` 这种分隔线也是纯边框行,所以额外要求行里有 `|`/`+`/`│`/`┌` 这类**竖向**
 *      标记。要 2 行是因为 markdown 表格的 `|---|---|` 只有一行,一行就放行会把贴在代码块里的
 *      表格源码画成图。
 *   ② **锚点 ≥ 2 列**。一个框至少有左右两根柱子。
 *   ③ **至少一个内容行的竖向标记落在锚点列上**。这条是"框里装着东西"的证据,也是和
 *      「一堆碰巧含 `|` 的行」的分界线。
 *
 * 顺带被挡住的(实际验过判据、不是猜的):C 的块注释 `/* … *\/`(`/` 和 `*` 都在 `BORDER_CH`
 * 里,但都**不在** `MARK` 里 ⇒ 一个柱子行都数不出来)、figlet banner(`_` 不在 `BORDER_CH`
 * 里 ⇒ `|___|` 不是纯边框行)、shell 管道(有文字 ⇒ 不是纯边框行)。
 *
 * ━━ 判错往哪边倒 ━━
 *
 * 和 `inspect` **相反**:那儿"宁可判成不能画",这儿"宁可判成不是图"。因为这儿误判的代价更高
 * —— 用户压根没声明这是图,是我们自作主张;把一段日志换成 SVG 是**我们弄坏了他的文档**,
 * 而漏判只是维持现状(照旧显示成代码块)。所以三条判据是"与",不是"或"。
 */
export function looksLikeDiagram(src: string): boolean {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  // 上边框 + 内容 + 下边框,最少三行。
  if (lines.filter((l) => l.trim()).length < 3) return false

  // ① 柱子行:纯边框行,且含至少一个竖向标记。`.`/`'` 也认(圆角框的 `.----.`),
  //    理由和 `anchorsOf` 里那条一样 —— 只在纯边框行上认它们是安全的。
  let posts = 0
  for (const ln of lines) {
    const a = cps(ln)
    if (isBorderLine(a) && a.some((ch) => MARK.has(ch) || ROUND.has(ch))) posts++
  }
  if (posts < 2) return false

  // ② 左右两根柱子。
  const A = new Set(anchorsOf(lines))
  if (A.size < 2) return false

  // ③ 框里装着东西。
  for (const ln of lines) {
    const a = cps(ln)
    if (isBorderLine(a)) continue
    let col = 0
    for (let i = 0; i < a.length; i++) {
      if (isMarkAt(a, i) && A.has(col)) return true
      col += cellsOfCodePoint(a[i].codePointAt(0) as number)
    }
  }
  return false
}

// ── 闸门 ──────────────────────────────────────────────────────────────────

export type Verdict = {
  /** 能不能渲染。false ⇒ 退回普通代码块,别画。 */
  ok: boolean
  /** 要喂给 svgbob 的源码(归一化之后的)。 */
  text: string
  /** 判成不能画的原因,给日志/提示用;`ok` 为真时是空串。 */
  reason: string
  /** 归一化前后的错位标记数,`ok` 为真时 after 必为 0。诊断用。 */
  before: number
  after: number
  notes: Note[]
}

/**
 * 一段 ASCII 源码 → 「能不能画 + 该拿什么去画」。**这是这个模块对外的主入口。**
 *
 * 判不能画的四种情况,每一种都对应一类实测过的失败:
 *   · `ambiguous-2col` —— 在中文终端里画的,横线根数就是错的,补不回来
 *   · `no-anchor` + 本来就有错位 —— 没有标尺,不知道该往哪对
 *   · `overflow` —— 内容比框宽,推宽了内容行但边框没跟着长(唯一「动了手仍坏」的情况)
 *   · `after > 0` —— 兜底:修完还有竖线没落到锚点上
 *
 * **判错宁可判成不能画。** 两个方向的代价差一个量级:误拒的代价是「这段 ASCII 照原样当代码块
 * 显示」= 今天的行为,用户什么都没损失;误收的代价是一张裂开的图,比原来的 ASCII 更难读,
 * 而且看不出是渲染坏了还是图本来就画错了。所以四条判据宁可放宽。
 *
 * @param quirks 见 `normalize`。
 */
export function inspect(src: string, quirks: Quirks = SVGBOB_WASM_1_0): Verdict {
  if (looksLikeFileTree(src))
    return {
      ok: false,
      text: src,
      reason: 'svgbob 画不了目录树:`/` 和 `├──` 在它眼里是图元不是文字,加引号也一样(upstream #79)',
      before: -1,
      after: -1,
      notes: [{ kind: 'file-tree' }]
    }
  if (drawnForCjkTerminal(src))
    return {
      ok: false,
      text: src,
      reason: '这张图是按「框线字符占 2 列」画的(中文终端里才对齐),svgbob 按 1 列算,横线根数对不上',
      before: -1,
      after: -1,
      notes: [{ kind: 'ambiguous-2col' }]
    }

  const before = misalignedMarks(src.replace(/\r\n?/g, '\n').split('\n'))
  const r = normalize(src, quirks)
  // ⚠️ 量 `aligned` 而不是 `text` —— 引号补偿是**故意**把源码错开去抵消后端偏移,
  //    拿补偿后的文本当判据,会把补偿成功的行判成失败。理由展开在 `NormalizeResult.aligned`。
  const after = misalignedMarks(r.aligned.split('\n'))

  const overflow = r.notes.find((n) => n.kind === 'overflow')
  const stuck = r.notes.find((n) => n.kind === 'quote-stuck')
  let reason = ''
  if (overflow) reason = `第 ${overflow.line + 1} 行的内容比框还宽,对齐只能把它推得更宽,边框跟不上`
  else if (stuck && stuck.kind === 'quote-stuck')
    // 说清楚差多少 —— 这条最可能是人(或模型)重画一次就能过的,不给数字就只能瞎试。
    reason = `第 ${stuck.line + 1} 行的引号里有 ${stuck.shift} 个宽字符,要抵消 svgbob 的偏移得再腾出 ${stuck.short} 列空格(把框加宽 ${stuck.short} 列即可)`
  else if (after > 0) reason = `对齐之后仍有 ${after} 个竖线没落在边框列上`
  else if (r.notes.some((n) => n.kind === 'no-anchor') && before > 0)
    reason = '整张图没有一行是纯边框行,没有可用的对齐基准'

  return { ok: !reason, text: r.text, reason, before, after, notes: r.notes }
}
