// ─────────────────────────────────────────────────────────────────────────────
// `selena://` 深链的解析 —— 纯函数,MAIN PROCESS(不碰 electron,可单测)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 谁会打过来:目前只有通知中心小组件。WidgetKit 没有任何文本输入控件,所以「快速新增一条」
// 在那一侧只能是一个 `+` 按钮 —— 把 app 唤到前台、落进它自己那个输入框(见
// macos/SelenaWidget/SelenaWidget.swift 文件头)。
//
// ⚠️ 这是一个**外部进程能调的入口**。别在这里长出"执行任意命令""打开任意路径"那类动作 ——
// URL scheme 的调用方是谁,系统不会告诉我们(任何 app、任何网页的一次跳转都能触发)。
// 所以这里只认一张**闭合的白名单**,且每一条都必须是"人自己按了也会发生"的事:
// 打开窗口、开一张空白待办。有副作用的动作(完成/删除/计时)一律不走这条路 —— 那些走的是
// 回环 HTTP,门口至少还有 shared/widget.ts 那两道判定。

/** 认得的全部动作。加新条目之前先读上面那段 ⚠️。 */
export type SelenaUrlAction =
  /** `selena://open` —— 只是把窗口唤到前台。 */
  | { kind: 'open' }
  /** `selena://task/new` —— 开一张空白待办,光标落在标题里。 */
  | { kind: 'task-new' }

/**
 * 解析一条 `selena://` URL。不认的一律回 null(**别兜底成 open** —— 那会让任何拼错的、
 * 或者将来被删掉的动作都静默变成"把窗口弹出来",查起来是一团浆糊)。
 *
 * 大小写:scheme 和 host 按 URL 规范本来就会被规范化成小写,path 不会,所以自己 lower 一下。
 */
export function parseSelenaUrl(raw: unknown): SelenaUrlAction | null {
  if (typeof raw !== 'string') return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'selena:') return null
  // `selena://task/new` 解析出来是 host='task', pathname='/new';
  // `selena://open` 是 host='open', pathname=''。
  const path = `${u.host}${u.pathname}`.replace(/\/+$/, '').toLowerCase()
  switch (path) {
    case 'open':
      return { kind: 'open' }
    case 'task/new':
      return { kind: 'task-new' }
    default:
      return null
  }
}
