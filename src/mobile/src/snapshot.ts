// 冷启动那一屏的本地快照 —— 「打开先有东西,再去要新的」。
//
// ━━ 它治的是什么 ━━
//
// PWA 从主屏图标进来**每次都是一个全新的 browsing context**:没有内存、没有 sessionStorage,
// 三屏全空。于是每次打开都得先等一趟 TLS 握手 + WS 升级 + `chat.list`/`tasks.list` 的往返,
// 这几趟里任何一趟慢(ZeroTier 刚唤醒、电脑刚睡醒、根本没网)屏幕上就是白的 ——
// 用户 2026-10-09 原话:「每次打开都要等,常白屏」。
//
// 这一份只做一件事:把上一次看到的清单留在盘上,下一次开机**第一帧**就画出来、标明它是旧的,
// 等真数据回来原地换掉。它**不是缓存层** —— 没有任何读路径会去问它要数据,屏幕上的东西
// 一律在 `state === 'open'` 之后被 `refreshActive()` 整份替换。
//
// ━━ 为什么是 localStorage,不是方案稿里写的 IndexedDB ━━
//
// 两条理由都压过"容量大"那一条:
//
//  ① **它是同步的**。这份数据存在的全部意义就是"第一帧就有",而 IndexedDB 只能 await ——
//     那就又成了"先白一下,几十毫秒后长出内容",只是把白屏从几百毫秒缩到几十毫秒。
//  ② 一个键 = 一次 `setItem`,写进去的要么是整份要么是上一份,不存在"写了一半"。
//
// 容量不是问题:93 条待办 + 几十段会话摘要是几十 KB,而 localStorage 有 5MB 左右。
// 真顶到上限时的做法见 `save()` —— **宁可不存**(见下)。
//
// ━━ 相对方案稿(设计文档 N0.5)少了两样,都是故意的 ━━
//
// 稿子写的是「最近 tasks 列表 + 当前会话最后 N 条 line + `seq` 游标」。这里**只存前一样**,
// 外加会话列表。另外两样不做的理由:
//
// ⚠️ **不存 `seq`、更不拿它去喂 `hello.since`。** 游标的含义是"这之前的广播我都收到了",
//    服务端据此只补它之后的那一段。而快照里的东西(清单、待办)全部会在连上后被整份重拉 ——
//    它们身上没有任何"事件连续性"的债要靠游标来还。拿一个三天前的 `seq` 去 hello 的后果
//    反而是:服务端发现环形缓冲早就盖不住那儿了,回一个 `gap: true`,界面于是说一句
//    「中间漏了一些内容」—— 而那是**假警报**,因为屏幕上每一样都是刚拉回来的。
//    `gap` 这个信号在本仓是要被当真的,不能让它学会说谎。
//    (冷启动因此仍然是 `since: 0` ⇒ 服务端一条都不补、只给起点,见 phone-server.ts:939。)
//
// ⚠️ **不存聊天行。** 冷启动落在**会话列表**那一屏(main.ts 的 `tab = 'chat'`),进某一段
//    必须先点一下,而那一下走的是 `chat.open` —— 它回的是完整历史加一个接缝序号。
//    要让快照的行派上用场,就得在启动时自动替你跳进上次那一段:那是一个用户没要过的**新行为**。
//    真要给那一下提速,正确的做法是在 `openOne` 的往返期间画一份占位的旧行(需要给 ChatView
//    加一个独立于 `this.open` 的占位字段 —— 混进 `this.open` 会改掉 `wants()` 的事件归属),
//    不是在这儿存。PWA 已经在退役路上,这一笔留给 Swift 那版。
//
// ━━ 落盘失败时为什么是「删掉」而不是「算了」 ━━
//
// 留着上一份看起来更划算,但那一份的 `at` 是旧的 —— 而 `at` 是屏幕上那句「N 分钟前的」
// 唯一的依据。写失败(配额满)恰恰最常发生在数据最大最新的时候,于是症状会是:
// 你明明刚看过,下次打开却说「3 天前的」,而且它越是重要越容易这样。宁可空着。

import type { ChatSummary } from '@shared/chat-lines'
import type { PhoneSnapshot } from './task-sheet'

/**
 * 按 origin 存 —— 同 `net.ts` 里令牌、`outbox.ts` 里队列那条理由。
 *
 * 地址栏是 `https://<IP>:<端口>`,而 DHCP / 换一个 ZeroTier 网络之后,同一个 `IP:端口`
 * 可能是**别人的电脑**。这里面是你的待办标题和你的会话标题,绝不能画到另一台机器的界面上。
 * (`usage.ts` 那份缓存没带 origin,那是因为它只有几个百分比数字;这一份不行。)
 */
const KEY = (): string => `selena.snapshot.${location.origin}`

/**
 * 写盘的预算(JSON 字符长度)。
 *
 * 1MB:localStorage 的配额是 5MB 上下且**整个 origin 共享** —— 令牌、发件箱、用量缓存都在
 * 里面,占满了会让**别人的** `setItem` 抛,而发件箱那一条抛出去就是"你打的字丢了"。
 * 这一份是三者里最不要紧的,所以它让路。
 */
export const BUDGET = 1_000_000

/** 会话列表最多留几段(列表本身也只画得下这么多,再多是白存)。 */
export const MAX_CHATS = 60

/** 待办最多留几条(那一屏按分组画,60 条已经要滚好几屏了)。 */
export const MAX_TASKS = 60

/**
 * 一半清单 + **它自己是什么时候拿到的**。
 *
 * ⚠️ 时间戳跟着数据走,这不是为了好看 —— 它是整份设计里唯一一条结构性的保证。
 *    早一版是整份一个 `at`、落盘时写 `Date.now()`,于是有这么一条路:你在某一段对话里待了
 *    一小时,期间每次 `refreshActive()` 刷的是**那段对话**,但落盘时会把一小时前拉的会话
 *    列表原样重写一遍、`at` 记成现在 —— 下次冷启动它自称「不到一分钟前」。
 *    横幅还在,说的却是假话。时间戳和数据在同一个对象里的话,这条路**写不出来**。
 */
export interface Stamped<T> {
  /** 这份数据是什么时候**拿到**的(不是落盘的时刻)。从盘上读回来时,它仍然是当初那个数。 */
  at: number
  rows: T
}

export interface Snapshot {
  /** 会话列表(`chat.list` 那一份,最多 `MAX_CHATS` 段)。 */
  chats?: Stamped<ChatSummary[]>
  /** 待办(`tasks.list` 那一份,`tasks` 最多 `MAX_TASKS` 条)。 */
  tasks?: Stamped<PhoneSnapshot>
}

/**
 * 盘上读来的一律 UNTRUSTED —— 它可能是**上一个版本的代码**写的,形状不能假定。
 *
 * 认不出就返回 `null`(= 当没有快照),不做任何修补:一份字段缺一半的快照画出来是半屏空白
 * 加一句「N 分钟前的」,比直接空着更难看懂。
 */
export function coerceSnapshot(raw: unknown): Snapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  // ⚠️ **两半各自验、各自作废** —— 待办那半写坏了不该连累会话那半(它们是两次独立的落盘)。
  const half = <T>(v: unknown, ok: (rows: unknown) => boolean): Stamped<T> | undefined => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
    const s = v as Record<string, unknown>
    // ⚠️ `at` 缺了**不补成"现在"**。补了的话,一份三天前的清单会被标成「刚刚」——
    //    恰恰是在它最该说实话的那种情况下撒谎。
    if (typeof s['at'] !== 'number' || !Number.isFinite(s['at']) || (s['at'] as number) <= 0) return undefined
    if (!ok(s['rows'])) return undefined
    return { at: s['at'] as number, rows: s['rows'] as T }
  }
  const out: Snapshot = {}
  const chats = half<ChatSummary[]>(o['chats'], (r) => Array.isArray(r))
  const tasks = half<PhoneSnapshot>(o['tasks'], (r) => !!r && typeof r === 'object' && !Array.isArray(r))
  if (chats) out.chats = chats
  if (tasks) out.tasks = tasks
  // 两半都没了 ⇒ 当它不存在。
  return out.chats || out.tasks ? out : null
}

/** 读。**同步**,这是选 localStorage 的全部理由(见文件头①)。 */
export function read(): Snapshot | null {
  try {
    return coerceSnapshot(JSON.parse(localStorage.getItem(KEY()) ?? 'null'))
  } catch {
    return null
  }
}

/** 删掉。换过身份、写不下、形状不对 —— 一律走这儿。 */
export function clear(): void {
  try {
    localStorage.removeItem(KEY())
  } catch {
    /* 无痕模式之类 —— 那时本来也没存成,没什么可删的 */
  }
}

/**
 * 砍到预算以内。砍不动(连空壳都超了,不该发生)返回 `null` ⇒ 调用方删键。
 *
 * 顺序是**先砍待办、再砍会话、再整样丢掉**。先砍哪一样无所谓 —— 两样都只是"等真数据回来
 * 之前有东西看",缺几行不影响任何决定;唯一不能发生的是**超了还硬写**(抛出去的会是别人的
 * `setItem`,见 `BUDGET` 上那段)。
 */
export function trim(s: Snapshot, budget = BUDGET): Snapshot | null {
  const size = (x: Snapshot): number => JSON.stringify(x).length
  const cur: Snapshot = {}
  // ⚠️ 截的是**头部**(`slice(0, n)`):两份清单都是重要的在前(会话按活跃度、待办按桶),
  //    从尾巴截等于把最该看见的那几条扔掉。
  if (s.chats) cur.chats = { at: s.chats.at, rows: s.chats.rows.slice(0, MAX_CHATS) }
  if (s.tasks) {
    const t = s.tasks.rows
    cur.tasks = { at: s.tasks.at, rows: t.tasks ? { ...t, tasks: t.tasks.slice(0, MAX_TASKS) } : t }
  }
  if (size(cur) <= budget) return cur
  // 对半砍待办,再对半砍会话。
  while (cur.tasks?.rows.tasks && cur.tasks.rows.tasks.length > 1 && size(cur) > budget) {
    const t = cur.tasks.rows
    cur.tasks = { at: cur.tasks.at, rows: { ...t, tasks: t.tasks!.slice(0, Math.floor(t.tasks!.length / 2)) } }
  }
  while (cur.chats && cur.chats.rows.length > 1 && size(cur) > budget) {
    cur.chats = { at: cur.chats.at, rows: cur.chats.rows.slice(0, Math.floor(cur.chats.rows.length / 2)) }
  }
  if (size(cur) > budget) delete cur.tasks
  if (size(cur) > budget) delete cur.chats
  if (!cur.chats && !cur.tasks) return null
  return size(cur) <= budget ? cur : null
}

/**
 * 整份写进去,**写不成就把键删掉**(理由见文件头最后一段)。
 *
 * `patch` 只带你手上有的那一半 —— 调用方是两屏各自的 refresh,一次只知道自己那一半。
 * 另一半从盘上读回来接着带着走(**连它当初那个 `at` 一起**),所以「待办刷新了一次」
 * 既不会把会话列表洗掉,也不会把会话列表说成是刚拿到的。
 *
 * ⚠️ 这个函数**没有 `now` 参数**,这是故意的:时间只能从数据那儿来(见 `Stamped`)。
 *
 * 返回真落了盘没有。调用方不必看(没人会因为快照没存成而改变行为),单测要。
 */
export function save(patch: Snapshot): boolean {
  const prev = read()
  const next: Snapshot = {}
  const chats = patch.chats ?? prev?.chats
  const tasks = patch.tasks ?? prev?.tasks
  if (chats) next.chats = chats
  if (tasks) next.tasks = tasks
  const small = next.chats || next.tasks ? trim(next) : null
  if (!small) {
    clear()
    return false
  }
  try {
    localStorage.setItem(KEY(), JSON.stringify(small))
    return true
  } catch {
    clear()
    return false
  }
}

/**
 * 「这是多久以前的」—— 给屏幕上那条横幅用。
 *
 * ⚠️ 刻意**不说"刚刚"**:哪怕只过了 3 秒,这份东西的性质也是"上一次看到的",而这条横幅
 *    存在的唯一理由就是让人别把它当成最新的。最短那一档是「不到一分钟前」。
 */
export function ageText(at: number, now: number): string {
  const ms = Math.max(0, now - at)
  const min = Math.floor(ms / 60_000)
  if (min < 1) return '不到一分钟前'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}
