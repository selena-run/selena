// Parked prompts (权限卡 / AskUserQuestion) and — the point of this file — WHO is
// allowed to answer one.
//
// Extracted from ipc-context.ts because this is the security-critical bit and it must be
// unit-testable without mocks: ipc-context.ts transitively imports ./agent → electron.
// Nothing here may import electron.
//
// ── The bug this file exists to close ────────────────────────────────────────────────
// Before this, `pending` was `Map<requestId, resolver>` and the IPC handler resolved it
// WITHOUT looking at `event.sender`. requestIds were `${runId}:perm:${n}` — fully
// predictable (runId is the tab id, n starts at 1). With only the preload bridge as a
// door that was merely a cross-window hazard. The moment anything network-facing can
// call in, it is remote privilege escalation: spam `tab-1:perm:1 … tab-9:perm:20` with
// `allow-all` and the next card is answered before the human ever sees it.
//
// So: every parked prompt records **who it was delivered to**, and only they may settle it.
// Refusals are RETURNED, never swallowed — a guessing attempt has to be visible (the old
// code's silent no-op is exactly what would hide one).
//
// ── 2026-08-03:卡改成投给每一块屏 ────────────────────────────────────────────────────
// 生产路径上的 audience 现在是 `'everyone'`(所有窗口 + 所有已配对的手机,谁先答谁算),
// 所以那条"别人答不掉"的检查在**今天**只在定向投递那一档生效。别据此以为防线没了 ——
// 它换成了另外三层,而且三层都比原来强:
//   ① requestId 带 9 字节随机后缀,猜不出来(原来是 `${runId}:perm:${n}`);
//   ② 能连进来的只有两种人:本进程的渲染层,和持有效令牌的已配对设备;
//   ③ **远程的回答会被夹取**(见 clampRemoteDecision)—— 它只能让一张卡更严,不能更松。
// `Audience` 里那一档具体 principal 刻意留着:将来若有"只问某一端"的卡,机制已经在了。

import { MAX_SECRET_LEN } from '../shared/secret-handles'

/** Who may answer a parked prompt. Minted by whoever DELIVERS it, never by the answerer. */
export type Principal =
  | { kind: 'local'; webContentsId: number }
  | { kind: 'remote'; deviceId: string }

/** Which family of prompt — a cross-family answer is refused, not coerced. */
export type PromptKind = 'perm' | 'ask' | 'askpass'

/**
 * 谁能答这张卡。
 *
 * `'everyone'` = **这张卡投给了每一块屏**(所有窗口 + 所有已配对的手机),谁先答谁算。
 * 那不是"谁都能答" —— 本地只有我们自己的渲染层能发 IPC,远程必须持有效令牌才连得上;
 * 门槛没降,变的是**这张卡投给了几个人**。
 *
 * 具体 principal 那一档留着不是装饰:将来若有"只问某一端"的卡(比如只有那台设备才看得懂的
 * 确认),机制已经在了,而且默认值不会悄悄把它变成广播。
 */
export type Audience = Principal | 'everyone'

export type ResolveOutcome =
  /** Settled. */
  | 'ok'
  /** No such requestId, and none was settled recently → most likely a guess. */
  | 'unknown'
  /** Live, but this principal isn't the one it was delivered to. */
  | 'forbidden'
  /** Live, but a 'perm' answer arrived for an 'ask' prompt (or vice versa). */
  | 'kind-mismatch'
  /** Already settled (someone else got there first, or a double-tap). Benign. */
  | 'stale'

interface Parked {
  readonly audience: Audience
  readonly kind: PromptKind
  readonly settle: (value: unknown) => void
  /** 这张卡长什么样 —— 好让**后来上线的屏幕**也收得到(见 livePrompts)。 */
  readonly delivery?: { channel: string; payload: unknown }
}

const pending = new Map<string, Parked>()

// Recently-settled ids, so a duplicate answer reads as 'stale' (benign — a double-tap or
// a losing racer) instead of 'unknown' (a guess at an id that never existed). Only the
// latter should feed the forgery counter. Bounded; insertion order = eviction order.
const RECENT_CAP = 64
const recentlySettled = new Set<string>()

export function samePrincipal(a: Principal, b: Principal): boolean {
  if (a.kind === 'local') return b.kind === 'local' && a.webContentsId === b.webContentsId
  return b.kind === 'remote' && a.deviceId === b.deviceId
}

function markSettled(requestId: string): void {
  pending.delete(requestId)
  recentlySettled.add(requestId)
  if (recentlySettled.size > RECENT_CAP) {
    const oldest = recentlySettled.values().next()
    if (!oldest.done) recentlySettled.delete(oldest.value)
  }
  notifyChange()
}

// ── 这张表变了 → 告诉关心它的人 ─────────────────────────────────────────────────────
// 今天只有一个订阅者:Dock 角标(dock-badge.ts)。角标里「停在卡上等你的对话数」是这张表的
// 纯函数,所以通知挂在**表本身**的两个变更点上(登记 / markSettled),而不是挂在 park 的某几条
// 路上 —— 答掉、中断、远程拒掉都经 markSettled,一条也漏不掉。
const changeListeners = new Set<() => void>()

/** 登记了一张 / 结掉了一张时回调。返回退订函数。 */
export function onPendingChange(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

function notifyChange(): void {
  for (const listener of changeListeners) {
    // 订阅者抛错不许拖垮结卡本身(这张表是安全闸,角标只是个显示);但也不许静默吞掉。
    try {
      listener()
    } catch (err) {
      console.warn('[pending] 卡片表变更的订阅者抛错:', err)
    }
  }
}

/** Register a prompt as awaiting a reply from `audience`. Called by park() at delivery time. */
export function registerPending(
  requestId: string,
  kind: PromptKind,
  audience: Audience,
  settle: (value: unknown) => void,
  delivery?: { channel: string; payload: unknown }
): void {
  pending.set(requestId, { audience, kind, settle, delivery })
  notifyChange()
}

/**
 * 此刻有几条**对话**停在卡上等人答(权限卡 / 提问;方案确认在主进程里就是一张 `perm`)—— Dock
 * 角标里「等你」的那一半(dock-badge.ts)。
 *
 * 数**对话**不数卡:同一条对话上三张卡,切回去一次就全看见了,算 1 —— 和渲染层项目条那颗
 * 琥珀点(project-signals.ts 的 attention)是同一个单位。对话靠投递体里的 `runId`(= 标签 id,
 * agent-ipc.ts 的 `projectOfPrompt` 也是这么认的)。
 *
 * · `askpass`(sudo 密码)不计:UX-1 只覆盖那三种卡,横幅也不为它叫(prompt-banner.ts)。
 * · 认不出 `runId` 的卡**各算一条**:宁可多亮,也别让一张真卡在角标上隐身。
 */
export function waitingRunCount(): number {
  const runs = new Set<string>()
  for (const [requestId, p] of pending) {
    if (p.kind === 'askpass') continue
    const runId = (p.delivery?.payload as { runId?: unknown } | null | undefined)?.runId
    runs.add(typeof runId === 'string' && runId ? `run:${runId}` : `req:${requestId}`)
  }
  return runs.size
}

/**
 * 此刻还在等人答的那些卡。
 *
 * 给**后来上线的屏幕**补投用:手机连上来的时候,agent 可能已经卡在一张卡上好一会儿了 ——
 * 只推"之后发生的事"的话,它永远等不到那张卡,而界面上什么异常都没有(设计文档 记着的
 * 「后台项目弹卡永久停摆」就是这个形状)。
 */
export function livePrompts(): Array<{ channel: string; payload: unknown }> {
  const out: Array<{ channel: string; payload: unknown }> = []
  for (const p of pending.values()) if (p.delivery) out.push(p.delivery)
  return out
}

/**
 * 此刻还在等人答的那些**卡号**。
 *
 * 和 {@link livePrompts} 的区别不只是"少了 payload":这份是给**对账**用的 ——
 * 手机拿它把自己队列里已经不在这张表上的卡撤掉。所以这儿**不筛 `delivery`**:
 * 一张没有投递体的卡照样是活的,漏在这份名单外面会被手机误撤,而它那头还卡着。
 *
 * 为什么非要对账:`agent:prompt-resolved` 是一条**边沿信号**。手机切后台,iOS 几秒内
 * 就把 WS 掐了;这期间电脑上答掉了那张卡,撤卡广播没人听见,重连时 `livePrompts()`
 * 又只会**补发**活着的、不会撤死掉的 —— 那张卡就在手机上永远留着了(2026-10-14 用户
 * 报的「电脑端已确认,手机端仍显示等待」)。tasks/chats/butler 连上都重拉一次全量,
 * 只有 prompts 没有这一步。
 */
export function livePromptIds(): string[] {
  return [...pending.keys()]
}

/**
 * Remove a parked prompt without answering it (abort / dead sender). Returns whether it
 * was still live, so the caller settles its promise exactly once.
 */
export function dropPending(requestId: string): boolean {
  if (!pending.has(requestId)) return false
  markSettled(requestId)
  return true
}

/**
 * The ONLY way a client answers a parked prompt. FAIL CLOSED: unknown id, wrong owner,
 * or wrong family is refused and the prompt stays parked for its real owner.
 */
export function resolvePending(
  requestId: unknown,
  kind: PromptKind,
  who: Principal,
  value: unknown
): ResolveOutcome {
  if (typeof requestId !== 'string' || !requestId) return 'unknown'
  const entry = pending.get(requestId)
  if (!entry) return recentlySettled.has(requestId) ? 'stale' : 'unknown'
  if (entry.kind !== kind) return 'kind-mismatch'
  if (entry.audience !== 'everyone' && !samePrincipal(entry.audience, who)) return 'forbidden'
  markSettled(requestId)
  // ★ 远程的回答在 main 里清洗,不信客户端(四档都放行、认不出的当拒绝 —— 见 clampRemoteDecision)。
  entry.settle(who.kind === 'remote' && kind === 'perm' ? clampRemoteDecision(value) : value)
  return 'ok'
}

/**
 * 远程回答的清洗。**四档全放行,包括「永久允许」**(2026-08-03 用户拍板)。
 *
 * ⚠️ 我提过的顾虑记在这儿备查,不是要翻案:`allow-persist` 写的是一条以后**每一次对话、
 * 每一次启动**都生效的规则,而手机是长期令牌。用户知情并选择了放开 —— 手机上那张卡因此
 * 把"会写进 设置 → 模型 → 额外放行的工具"直接印在按钮旁边,让作用域看得见。
 *
 * 留下来的唯一一条不是限制,是**失败即拒**:不认识的 behavior 一律当拒绝。协议以后加了
 * 新档位时,旧版本的 main 不该把一个它读不懂的值猜成放行。
 */
export function clampRemoteDecision(value: unknown): unknown {
  const behavior = (value as { behavior?: unknown } | null)?.behavior
  // `via: 'session-allow-all'` 只能由主进程自己的全放行开关盖上(session-allow-all.ts);客户端带来的
  // 一律剥掉 —— 否则手机点的「允许」会在审计里被记成"开关批的,没问人"。
  if (behavior === 'allow' && value && typeof value === 'object' && 'via' in value) return { behavior: 'allow' }
  if (behavior === 'allow' || behavior === 'allow-always' || behavior === 'allow-all' || behavior === 'allow-persist') return value
  if (behavior === 'deny') return value
  return { behavior: 'deny', message: '这个回答看不懂,当拒绝处理了。' }
}

/**
 * sudo 密码的 fail-closed 清洗。本地 IPC(`agent-ipc.ts`)和远程 op(`phone-ops.ts`)
 * **共用这一份**——两条入口都是不可信输入,字数上限之类的规则只该改一处。
 * `null`(取消)原样放行;非字符串、空字符串、或超过 64 KiB 的一律当取消处理,
 * 不把一个奇怪的值悄悄喂给 `sudo-askpass.ts` 的 socket。
 *
 * 上限原来是 1024 —— 密钥卡(`kind: 'secret'`,设计文档)也走
 * 这条答卡路径,一份 PEM 私钥 2–3 KB 会被当成取消。和 `MAX_SECRET_LEN` 对齐。
 */
export function normalizePassword(password: unknown): string | null {
  if (typeof password !== 'string' || !password || password.length > MAX_SECRET_LEN) return null
  return password
}

/**
 * A remote client may only ever make a parked prompt MORE restrictive. This deliberately
 * skips the owner check — safe precisely because the value is hard-coded to a deny and
 * the signature gives no way to express an allow. Do NOT "generalize" it to take a
 * decision; that would hand the network the thing resolvePending refuses it.
 */
export function denyPendingRemote(
  requestId: unknown,
  message?: string
): Exclude<ResolveOutcome, 'forbidden' | 'kind-mismatch'> {
  if (typeof requestId !== 'string' || !requestId) return 'unknown'
  const entry = pending.get(requestId)
  if (!entry) return recentlySettled.has(requestId) ? 'stale' : 'unknown'
  markSettled(requestId)
  // ⚠️ 三条 kind 三种"拒绝"的形状:'perm' 是权限决策对象,'ask' 是 AgentAnswer 的
  // `{kind:'cancel'}`,'askpass' 是 `onPasswordNeeded` 期待的 `string | null`——
  // 混用会让 sudo-askpass.ts 把一个对象字符串化("[object Object]")当密码写进 socket。
  entry.settle(
    entry.kind === 'perm'
      ? message
        ? { behavior: 'deny', message }
        : { behavior: 'deny' }
      : entry.kind === 'askpass'
        ? null
        : { kind: 'cancel' }
  )
  return 'ok'
}

/**
 * 主进程**自己**替人答掉一批卡 —— 今天只有会话级「全放行」开关打开那一刻用它
 * (session-allow-all.ts 的 `setAllowAll`:这段对话上已经停着的权限卡跟着放行,不让人再点一遍)。
 *
 * 不查 owner:调用方是主进程本身,不是哪块屏幕。也正因为如此,这个函数**不许**接到任何
 * IPC / 远程 op 上 —— 那会把 resolvePending 拒掉的"替别人的卡做主"整个交出去。
 *
 * `pred` 看的是卡的 kind 和投递体(`delivery.payload`,没有投递体的卡传 `undefined`)。
 * 先把命中的全部 markSettled 再逐个 settle:settle 回调里会广播撤卡,不让它在遍历中改表。
 * 返回结掉了几张。
 */
export function settlePendingWhere(pred: (kind: PromptKind, payload: unknown) => boolean, value: unknown): number {
  const hits: Parked[] = []
  for (const [requestId, p] of [...pending]) {
    if (!pred(p.kind, p.delivery?.payload)) continue
    markSettled(requestId)
    hits.push(p)
  }
  for (const p of hits) p.settle(value)
  return hits.length
}

// ── forgery counter ───────────────────────────────────────────────────────────────────
// A legitimate client produces zero refusals. A burst can only come from guessing, so it
// gets escalated rather than logged and forgotten. 'stale' is NOT counted (a double-tap
// and a losing racer are both normal).

const FORGERY_WINDOW_MS = 60_000
const FORGERY_THRESHOLD = 5
let rejects: number[] = []

/** Record a refused reply. Returns true exactly once per burst, when the threshold trips. */
export function noteRejectedReply(now: number = Date.now()): boolean {
  rejects = rejects.filter((t) => now - t < FORGERY_WINDOW_MS)
  rejects.push(now)
  if (rejects.length < FORGERY_THRESHOLD) return false
  rejects = []
  return true
}

/** Test seam only — the maps are process-global singletons in production. */
export function __resetPendingForTest(): void {
  // 不清订阅者:Dock 角标是启动时接一次的线(system-ipc.ts 的 registerSystemHandlers),
  // 测试之间清掉它,后面的用例就测不到这根线了。
  pending.clear()
  recentlySettled.clear()
  rejects = []
}
