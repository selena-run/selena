// **杀死环(kill-ring)** —— emacs 的剪切板。纯函数,没有 DOM、没有 Electron。
//
// ── 它和"剪贴板"的区别,以及为什么值得单独做一个 ──────────────────────────
// 系统剪贴板只记**最后一份**。emacs 的环记最近 60 份,`C-y` 取最新的、`M-y` 一次次往回翻。
// 日常里最常兑现的是这个:连着 `C-k` 剪掉三行 → `C-y` 一次性粘回三行(**连续的 kill 会
// 追加到同一条**,不是三条)。少了这条追加规则,连按三下 C-k 再 C-y 只粘回最后一行 ——
// 那是这功能最常被抱怨的失效,所以它在下面有专门的一条不变式。
//
// ── ⚠️ 一条硬不变式:环必须和系统剪贴板通着 ────────────────────────────────
// 2026-08-14 到 08-15 之间 ⌘ 扮演 Meta,**⌘V 不是粘贴**(它是 `M-v` 上一屏)——那时从
// Safari 复制一个 URL 回到 Selena,唯一能粘进来的路就是 `⌃Y`。⌥ 接过 Meta 之后 ⌘V 还给了
// 系统的「粘贴」,这条不再是唯一入口,**但一个字都不该删**:它守的是"环和系统剪贴板通着",
// 那是 emacs 自己的行为,和 ⌘V 归谁无关。
// emacs 的解法照搬(`select-enable-clipboard` 默认开):**yank 之前先看一眼系统剪贴板,
// 和环头不一样就先把它压进环**。于是 ⌃Y 永远粘得到你刚才在别处复制的东西。
// `adoptClipboard` 就是那一步,而它是这个文件里最不能删的一个函数。
//
// ── 存不存盘 ────────────────────────────────────────────────────────────────
// **不存。** emacs 的 kill-ring 也不跨会话(和 mark-ring 同一个理由,见 jump-ring.ts 顶上
// 那条)。它是"手上这一会儿"的东西,跨重启留着只会让人粘出上周的半句话。

/** 环里最多留几条。照 emacs 的 `kill-ring-max`(它是 120,我们减半 —— 翻到第 60 条的人不存在)。 */
export const KILL_RING_MAX = 60

export interface KillRing {
  /** 最新的在**最前面**(index 0)。 */
  readonly entries: readonly string[]
  /**
   * `M-y` 翻到第几条了。`0` = 环头(也就是 `C-y` 会粘的那条)。
   *
   * ⚠️ 它**不是**"下一次 kill 插在哪儿" —— 任何一次 kill 都插在最前面并把它归零。
   * emacs 里这个指针叫 `kill-ring-yank-pointer`,只有 yank 那一族会动它。
   */
  readonly at: number
}

export function emptyRing(): KillRing {
  return { entries: [], at: 0 }
}

/**
 * 剪 / 复制一段进环。
 *
 * `append`:**这一次是不是紧接着上一次 kill** —— 是的话追加到同一条上,而不是新开一条。
 * 这就是「连按三下 ⌃K 再 ⌃Y,三行一起回来」的全部实现。
 * ⚠️ 判"紧接着"是**调用方**的事(它知道上一条命令是什么),这里只按吩咐办 ——
 * 把 last-command 塞进这个纯函数里,它就得记状态,也就不再是纯的了。
 *
 * `where`:追加到**尾**还是**头**。`⌃K`(往后剪)追加到尾,`⌫`/`M-⌫`(往前剪)追加到头 ——
 * 不分的话往前连剪两个词会得到倒序的一坨。emacs 的 `kill-append` 有同一个参数。
 *
 * 空串**不进环**:剪一个空行、在行尾按 ⌃K,都会给出空串,而它们进环的唯一效果是
 * 把上一条真正有用的内容往后推一格。emacs 也不收。
 */
export function kill(
  ring: KillRing,
  text: string,
  { append = false, where = 'end' }: { append?: boolean; where?: 'end' | 'start' } = {}
): KillRing {
  if (!text) return ring
  if (append && ring.entries.length > 0) {
    const head = ring.entries[0]
    const merged = where === 'start' ? text + head : head + text
    return { entries: [merged, ...ring.entries.slice(1)], at: 0 }
  }
  return { entries: [text, ...ring.entries].slice(0, KILL_RING_MAX), at: 0 }
}

/** `C-y` 粘的那一条(环空时是空串)。 */
export function yankText(ring: KillRing): string {
  return ring.entries[ring.at] ?? ''
}

/**
 * `M-y` —— 往回翻一条(环形,翻到底再回到头)。
 *
 * ⚠️ 只有**紧接着 yank / yank-pop** 时才该调它(emacs 里不满足就报
 * "Previous command was not a yank")。同样,判这件事是调用方的责任。
 */
export function yankPop(ring: KillRing): KillRing {
  if (ring.entries.length === 0) return ring
  return { ...ring, at: (ring.at + 1) % ring.entries.length }
}

/**
 * 直接翻到第 `index` 条(从粘贴列表里选完之后走这条)。
 *
 * 和 {@link yankPop} 是同一件事的两种走法:一个是"再往前一格",一个是"就要那一条"。
 * 越界原样返回 —— 列表是照 `entries` 画的,越界只可能是调用方自己算错了,而在这一层
 * 抛异常会把一次粘贴变成一次崩溃。
 */
export function yankAt(ring: KillRing, index: number): KillRing {
  if (index < 0 || index >= ring.entries.length) return ring
  return { ...ring, at: index }
}

/**
 * **把系统剪贴板接进来** —— 上面那条硬不变式的落点。
 *
 * 在**每次 yank 之前**调:剪贴板里那份和环头不一样(说明是在别的应用里复制的),
 * 就先把它压进环。于是 `⌃Y` 粘的永远是"你最近一次复制的东西",不管那次复制发生在
 * Selena 里还是 Safari 里。
 *
 * ⚠️ 比"和环头比"更宽的判据是不行的(比如"整个环里都没有就压进来"):同一段文字
 * 复制两次是常事,那样会在环里堆一串重复,把 `M-y` 翻历史这件事毁掉。
 * ⚠️ 反过来,**判据也不能是"环是空的"**:那样只在冷启动第一次管用,之后从 Safari
 * 复制的东西就再也进不来了 —— 而那正是这条不变式要防的场面。
 */
export function adoptClipboard(ring: KillRing, clipboard: string): KillRing {
  if (!clipboard) return ring
  if (ring.entries[0] === clipboard) return ring
  return kill(ring, clipboard)
}

/**
 * 剪切 / 复制要把系统剪贴板盖掉之前,把里面那段**外来的**收进环 —— 塞在这一次剪的那条
 * (第 `above` 条)**底下**,于是 `⌃Y ⌥Y` 一翻就找回来。
 *
 * 不是压在最前面:读剪贴板要等一趟 IPC,等它回来时刚剪的那条早就在环头了。
 */
export function tuck(ring: KillRing, text: string, above: number): KillRing {
  const at = above + 1
  // 一模一样的已经在那儿了(刚 ⌃Y 粘过、又接着剪),再塞一条只是让 ⌥Y 空翻一格。
  if (!text || text === ring.entries[above] || text === ring.entries[at]) return ring
  const entries = [...ring.entries.slice(0, at), text, ...ring.entries.slice(at)].slice(0, KILL_RING_MAX)
  return { entries, at: Math.min(ring.at >= at ? ring.at + 1 : ring.at, entries.length - 1) }
}

/** 环里有东西吗 —— 界面上要不要画「粘贴环」那类提示读它。 */
export function ringSize(ring: KillRing): number {
  return ring.entries.length
}
