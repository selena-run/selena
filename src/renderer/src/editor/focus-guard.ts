/**
 * 「别抢正在打字的人的焦点」这一条规则,单独一个文件是为了能被测到(不必为它加载 Monaco)。
 *
 * 这条防线是拿真事故换来的:代码面板的跳转(applyGoto)落点是**选中一整段**(一次 Read 的行
 * 范围),一旦在用户往聊天输入框打字时把焦点抢过去,他敲的下一个字符就落进 Monaco =
 * 替换掉那段代码,再过 800ms 自动保存把它写进磁盘。
 *
 * 判据只看「焦点现在在哪」,不看是谁触发的 —— 触发方总有一天会多出一条路,而这一条不会漏。
 */
export function shouldTakeFocus(host: HTMLElement | null): boolean {
  const el = document.activeElement as HTMLElement | null
  // 没有焦点 / 焦点在 body 上 = 没人在打字,拿走。
  if (!el || el === document.body) return true
  // 焦点已经在这块编辑器里(Monaco 那个隐藏 textarea)—— 那是「本来就在这儿」,不算抢。
  if (host?.contains(el)) return true
  const tag = el.tagName
  return !(tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable)
}
