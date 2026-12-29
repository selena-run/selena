// 手机端 HTML 预览的**票据**。签发在 remote-ops(走 WS,有令牌),核销在 remote-server 的
// `/preview/` 路由(没有令牌 —— 那正是它存在的理由,见 shared/remote.ts 里 `preview.grant`)。
//
// URL 形状:`preview/<票>/<相对路径>`,相对路径**相对于票的根目录**。
// 为什么是这个形状,而不是把绝对路径编进 query:被预览的页面里 `<link href="./x.css">` 要能
// 自己解析出下一个请求 —— 顺着 pathname 走,浏览器天然算成 `preview/<票>/x.css`,一行代码
// 都不用写。query 那种写法在第一个相对路径上就断了(html-preview.ts 头上为同一件事写过)。
//
// ⚠️ 这个模块**不做任何路径判定**。"这个请求能不能读到那个文件"由 html-preview.ts 的
// `resolvePreviewRequest`(realpath + 根目录前缀)说了算,两边刻意不重复实现 —— 一份闸门写
// 两遍,改了一处不改另一处的失效是静默的。

import { randomBytes } from 'crypto'

/** 票的有效期。够你看完一个稿子;过期了手机上重新点一下就是新的一张。 */
export const PREVIEW_TTL_MS = 5 * 60_000

/** 同时最多这么多张。上限存在的意义是"反复点预览不会让 Map 无限涨",不是安全边界。 */
const MAX_TICKETS = 32

/** `p-` + 32 hex(128 位)。前缀是给人看的 —— 日志里一眼认出这是票不是设备 id。 */
const TICKET_RE = /^p-[0-9a-f]{32}$/

interface Ticket {
  /**
   * 这张票能读到的全部范围。
   *
   * 本机票:已 realpath 的目录。远程票(`engine` 非空):**执行节点上**的项目根 —— 刻意
   * **没有** realpath 过,软链要在文件真所在的那台机器上解析(§8.2 / H7 的硬纪律,同
   * `fs-ipc.ts` 顶注那条 ⚠️)。
   */
  root: string
  /**
   * 这张票指向的文件在哪台**远程引擎**上;null = 就在这台 mac 的盘上。  (§8.2 / H7)
   *
   * ★ 为什么票必须自己记住这一格,而不是核销时再按路径前缀问一次:核销发生在
   *   `/preview/` 那条**没有 Authorization** 的路由上,而"这条路径归哪个项目"是会变的
   *   (项目被搬去别的引擎、被移出登记表)。签发那一刻问出来的答案才和票面一致 ——
   *   否则一张五分钟的票中途会悄悄改指向,而两次都不报错。
   */
  engine: string | null
  /** 谁要的。**不用来鉴权**(核销时没有身份可验),只用于设备吊销时连坐。 */
  deviceId: string
  expiresAt: number
}

const tickets = new Map<string, Ticket>()

/** 过期的清掉。每次签发和核销时顺手做 —— 不值得为它挂一个定时器。 */
function sweep(now: number): void {
  for (const [id, t] of tickets) if (t.expiresAt <= now) tickets.delete(id)
}

/**
 * 签一张票。`root` 必须是**已 realpath** 的目录(调用方负责 —— 它那儿才知道该给项目根
 * 还是文件所在目录);远程票例外,见 {@link Ticket.root}。返回给手机的相对 URL 和到期时间。
 *
 * `engine` 是这个文件所在的远程引擎 id,本机文件传 null(缺省)。
 */
export function grantPreviewTicket(
  root: string,
  relPath: string,
  deviceId: string,
  now = Date.now(),
  engine: string | null = null
): { url: string; expiresAt: number; id: string } {
  sweep(now)
  // 满了就丢最老的一张(Map 的迭代序 = 插入序)。
  while (tickets.size >= MAX_TICKETS) {
    const oldest = tickets.keys().next()
    if (oldest.done) break
    tickets.delete(oldest.value)
  }
  const id = `p-${randomBytes(16).toString('hex')}`
  const expiresAt = now + PREVIEW_TTL_MS
  tickets.set(id, { root, engine, deviceId, expiresAt })
  // 逐段 encodeURIComponent:路径里有空格 / # / ? 是常事,不编码的话 `#` 之后整段会被
  // 当成 fragment 丢掉(表现是 404,而文件明明在)。
  const encoded = relPath
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
  return { url: `preview/${id}/${encoded}`, expiresAt, id }
}

/** 核销:票还在、还没过期就给出它的根目录,否则 null。 */
export function ticketRoot(id: string, now = Date.now()): string | null {
  return ticketTarget(id, now)?.root ?? null
}

/**
 * 核销:票还在、还没过期就给出**根目录 + 它在哪台机器上**,否则 null。
 *
 * `ticketRoot` 是它的窄版本(只要根),两个出口共用这一份 —— 理由同
 * `projects.ts:remoteTargetForPath`:一份判定写两遍,改了一处不改另一处的失效是静默的。
 */
export function ticketTarget(id: string, now = Date.now()): { root: string; engine: string | null } | null {
  if (!TICKET_RE.test(id)) return null
  sweep(now)
  const t = tickets.get(id)
  return t ? { root: t.root, engine: t.engine } : null
}

/**
 * 拆 `/preview/<票>/<相对路径>`。**不解码相对路径** —— 那是 `resolvePreviewRequest` 的活
 * (它拿完整 URL 走 `new URL().pathname` 再 decode,一处解码,不给"解两遍"留机会:
 * `%252e%252e` 解两遍就变成了 `..`)。
 */
export function parsePreviewPath(urlPath: string): { ticket: string; rest: string } | null {
  if (!urlPath.startsWith('/preview/')) return null
  const rest = urlPath.slice('/preview/'.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return null
  const ticket = rest.slice(0, slash)
  if (!TICKET_RE.test(ticket)) return null
  return { ticket, rest: rest.slice(slash + 1) }
}

/** 一台设备被吊销 ⇒ 它签的票立刻作废(否则还能再读五分钟)。 */
export function dropPreviewTicketsFor(deviceId: string): void {
  for (const [id, t] of tickets) if (t.deviceId === deviceId) tickets.delete(id)
}

/** 服务停掉时清空 —— 票是进程内的,不该活过一次"关掉远程"。 */
export function clearPreviewTickets(): void {
  tickets.clear()
}

/** 测试用。 */
export function previewTicketCount(): number {
  return tickets.size
}
