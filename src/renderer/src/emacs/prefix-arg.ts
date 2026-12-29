// **`C-u` 前缀参数** —— emacs 的 universal-argument。纯状态机,没有定时器、没有 DOM。
//
// `⌃U` 之后按下的东西带上一个数字参数:`⌃U 5 ⌃N` = 下移五行,`⌃U - 3 ⌃N` = 上移三行,
// `⌃U ⌃⎵` = 弹回上一个 mark。
// 不带数字的 `⌃U` 本身是 **4**,再按一次是 **16**(每按一次乘四)—— 这是 emacs 的原样,
// 不是我们发明的:它让「往下走一屏左右」变成 `⌃U ⌃U ⌃N` 而不是数四下。
//
// ── ⚠️ 它和前缀键(⌥M)是**两个独立的等待态**,不要合并 ────────────────────────
// 一个吃**数字**、一个吃**裸键**,合并之后 `⌥M 5` 该是什么没有答案。两者可以嵌套。
//
// ── ⚠️ 状态住在**渲染层**,不在主进程 ──────────────────────────────────────────
// 真正用这个数字的全在渲染层:移动、杀死环、翻屏、切标签、宏重放。放在主进程就得每记按键
// 把它送回来一趟。经主进程绕一圈的命令(⌥M 前缀树、M-x)也一样 —— 命令送到渲染层的那一刻
// 才取,见 renderer/prefix-arg.ts 的 startCommandArgs。没有「重复 N 次」这回事的命令
// (`⌃U 3 ⌥M g p` 推送)取走就丢,和 Emacs 一样。
//
// ── 等待态必须**看得见** ────────────────────────────────────────────────────
// 它会**吃掉裸数字键**,所以和前缀键的提示面板是同一条纪律:吃掉按键的状态不画出来,
// 表现就是"键盘突然不好使了"。`describeArg` 就是画给人看的那句(`C-u 5-`)。

/** 上限。emacs 没有上限,我们给一个 —— `⌃U 9999999 ⌃N` 会把界面卡住,而那不是任何人想要的。 */
export const PREFIX_ARG_MAX = 999

/**
 * 等待态。`null` = 没在等。
 *
 * `digits` 是**已经按下的数字串**(还没定型);`multiplier` 是按了几次 `⌃U`。
 * 两者互斥地决定最终值:打过数字就用数字,否则用 4^次数。`negative` 是前面打过 `-`
 * (`⌃U -` 时 `multiplier` 归零:光一个负号是 -1,不是 -4)。
 */
export interface PrefixArg {
  digits: string
  multiplier: number
  negative?: boolean
  /** 数字打完又按了一次 ⌃U:参数到此为止,后面的数字是要插的字(`⌃U 6 ⌃U 1` 插六个 1)。 */
  closed?: boolean
}

/**
 * 一条命令拿到手的参数。`bare` = 只按了 ⌃U,没打数字也没打负号 —— 好几条命令拿它当
 * **另一种吩咐**,而不是 4(`⌃U ⌃Y` 光标留在前面、`⌃U ⌃⎵` 弹回上一个 mark)。
 */
export interface Arg {
  n: number
  given: boolean
  bare: boolean
}

/** 没按 ⌃U。 */
export const NO_ARG: Arg = { n: 1, given: false, bare: false }

/** 转手时收的样子:整份、光一个数、或者没给。 */
export type Given = Arg | number | null

export const toArg = (given: Given): Arg =>
  given === null ? NO_ARG : typeof given === 'number' ? { n: given, given: true, bare: false } : given

/** 只要数的:没给是 `null`。 */
export const numberOf = (given: Given): number | null =>
  given === null || typeof given === 'number' ? given : given.given ? given.n : null

/** 按下 `⌃U`。第一次进等待态;再按一次把倍数乘四(emacs 的 4 → 16 → 64)。 */
export function pressUniversal(cur: PrefixArg | null): PrefixArg {
  if (cur?.digits && !cur.closed) return { ...cur, closed: true }
  if (!cur || cur.closed) return { digits: '', multiplier: 1 }
  return { ...cur, multiplier: cur.multiplier + 1 }
}

/**
 * 在等待态里按下 `-`。只有还没打数字时它才是负号 —— 数字后面的 `-` 是要插的字,给 `undefined`。
 * 连打两个负号等于没按过 ⌃U(emacs 的原样),给 `null`。
 */
export function pressMinus(cur: PrefixArg): PrefixArg | null | undefined {
  if (cur.digits) return undefined
  return cur.negative ? null : { digits: '', multiplier: 0, negative: true }
}

/**
 * 在等待态里按下一个数字。返回新的等待态。
 *
 * 超过上限就**不再接受**(而不是截断成别的数):打到第四位还在长的话,人多半是按住了,
 * 停在 999 比悄悄变成 99 好解释。
 */
export function pressDigit(cur: PrefixArg, d: number): PrefixArg {
  // 负号后面的 0 先不算数:`⌃U - 0 5` 是 -5,而 `⌃U - 0` 还是 -1。
  if (cur.negative && !cur.digits && d === 0) return cur
  const next = cur.digits + String(d)
  if (Number(next) > PREFIX_ARG_MAX) return cur
  return { ...cur, digits: next }
}

// ── 不经 ⌃U、直接敲的参数(`⌃5`、`⌃-`)─────────────────────────────────────────
//
// 攒的是同一份,可以混着按(`⌃U 5 ⌃3` 是 53,`⌃1 2` 是 12)。和等待态里的裸数字差两处:没在等
// 就由它开头;`⌃U` 收过口的也接得上(`⌃5 ⌃U ⌃3` 是 53,而 `⌃5 ⌃U 3` 是插五个 3)—— 带着修饰键
// 的那一记不可能是要打的字。逐条照真 Emacs 量过。

/** 按下 `⌃` 加一个数字。 */
export function pressDigitKey(cur: PrefixArg | null, d: number): PrefixArg {
  return pressDigit({ ...(cur ?? { digits: '', multiplier: 0 }), closed: false }, d)
}

/** 按下 `⌃-`:打过数字就把它翻个正负,没打过就从负号起头;连着两个负号等于没按过,给 `null`。 */
export function pressMinusKey(cur: PrefixArg | null): PrefixArg | null {
  if (cur?.digits) return { ...cur, negative: !cur.negative, closed: false }
  return cur?.negative ? null : { digits: '', multiplier: 0, negative: true }
}

/** 这个等待态定型之后是几。 */
export function argValue(a: PrefixArg): number {
  // 不带数字的 ⌃U:一次是 4,两次是 16,三次是 64 —— 每按一次乘四。
  const n = Math.min(a.digits ? Number(a.digits) : 4 ** a.multiplier, PREFIX_ARG_MAX)
  return a.negative && n ? -n : n
}

/** 定型之后交给命令的那一份。 */
export function finishArg(a: PrefixArg): Arg {
  return { n: argValue(a), given: true, bare: !a.digits && a.multiplier > 0 }
}

/**
 * 画给人看的那句 —— 回显区显示它。emacs 的 echo area 里长这样:`C-u 5-`。
 *
 * 末尾那个 `-` 是**故意的**:它表示"还在等下一记"。没有它的话 `C-u 5` 看起来像已经完成了。
 */
export function describeArg(a: PrefixArg): string {
  if (a.digits) return `C-u ${argValue(a)}${a.closed ? ' ⌃U' : ''}-`
  if (!a.multiplier) return 'C-u - -'
  return `C-u ${'⌃U '.repeat(a.multiplier - 1)}(${argValue(a)})-`
}

/** 这一记按键在等待态里是不是"再来一个数字"。裸数字才算 —— 带修饰键的留给别人。 */
export function isArgDigit(e: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}): number | null {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null
  return /^[0-9]$/.test(e.key) ? Number(e.key) : null
}
