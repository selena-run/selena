// 断线时你说的那句话 —— 存起来,连上就发。
//
// 在这之前:`net.ts` 的 `request()` 在 ws 不 OPEN 时直接 `reject('还没连上')`,于是地铁里打完
// 一段字按发送,屏幕上一行「没送出去:还没连上」,字得**重打一遍**。而手机存在的意义就是
// "你不在电脑前",不在电脑前恰恰最常没信号。
//
// ━━ 白名单为什么这么窄 ━━
//
// 排队的前提是「**晚几分钟发出去,意思不变**」。这句话对绝大多数 op 都不成立,所以这里是
// 白名单而不是黑名单 —— 新增一条 op 时默认不排,得有人明确想清楚才加进来。
//
// 能排的三条,共同点是**你产出的内容,丢了不可再生**(打的字、说的话):
//   · `chat.send`   —— 发给某一段对话的一句话。⚠️ 只有**已经打开**那一段时才走得到这儿:
//                      在列表上直接打一句是 `chat.new` → `chat.send` 两步,而 `chat.new`
//                      要拿回包里的会话 id 才能接着发(见 chat-view 的 create)。那种情况
//                      **刻意不排** —— 去处还没定,替你凭空开一段新对话再发出去,是在你
//                      不知道的时候创建了东西。
//   · `butler.send` —— 跟秘书说的一句话。全 app 只有一段秘书对话,不需要 id,所以能排。
//   · `tasks.add`   —— 记一件事。路上想起来的那件事丢了就是真忘了。
//
// 剩下 37 条**一条都不排**,其中这几条是明着危险、别哪天"顺手"加进来:
//   ✗ `prompt.answer`     —— 答一张权限卡是**有时效**的。断线五分钟后补一个「允许」,
//                            那一轮早就超时或被电脑那块屏答过了,这一下会落到一次你根本
//                            没看见的工具调用上。
//   ✗ `butler.send-reply` —— 真发 IM 消息(全表唯一一条"对外说话")。攒着、重连自动发出去
//                            = 在你不知道的时刻替你发了消息。必须人再按一次那一下。
//   ✗ `chat.interrupt` / `butler.interrupt` —— 「停一下」是**此刻**的意思。攒五分钟再发,
//                            她可能已经在办另一件事了,那一下会停掉一件你没想停的事。
//   ✗ `tasks.clock-in` / `clock-out` —— 带时间语义,晚发五分钟就是错的时长。
//   ✗ `chat.new` / `chat.open` / `chat.close` / `chat.set-options` —— 调用方要回包才能接着走
//                            (id、Opened),排了 UI 状态机就错乱。
//   ✗ 所有读操作(`*.list` / `*.snapshot` / `files.open` / `account.usage` …)—— 调用方在
//                            渲染路径上等着,排队等于挂住;而且重连后 refresh 本来就会重新
//                            拉一遍,排它们只会拿到一份过时数据。
//
// ━━ 为什么落 localStorage 而不是内存 ━━
//
// iOS 会丢弃后台标签页。地铁里说完一句、锁屏十分钟再打开,页面是**重建**的 —— 内存里那条
// 队列跟着没了,而那正是这个功能唯一要管的场景。按 origin 存,同 `net.ts` 里令牌那条理由:
// DHCP 换个主机之后同一个 `IP:端口` 可能是别人,别把你的话发给一个陌生服务。
//
// ⚠️ 刻意**不用 sessionStorage**(那是每个标签页各一份,PWA 从主屏图标进来就是新的一份、
//    读不到上次那条),也**不用 IndexedDB**(为几十字节的文字上一套异步存储不值得)。

import type { RemoteOp } from '@shared/remote'

/**
 * 见文件头那段。**新增 op 默认不排** —— 往这儿加之前先回答"晚五分钟发出去,意思变不变"。
 *
 * 写成 `as const` 数组而不是直接 `new Set` 是为了**顺带导出一个类型**:`net.ts` 的 `ask()`
 * 只给这三条 op 的返回值带上 `QUEUED` 那一档。两处分别写一份名单的话,漏掉一条的症状是
 * 调用点**不会被要求处理排队**,而排队恰恰是这三条唯一需要特判的事。
 */
export const QUEUEABLE_OPS = ['chat.send', 'butler.send', 'tasks.add'] as const

/** 能排队的那三条。`ask()` 对它们的回值是 `结果 | typeof QUEUED`。 */
export type QueueableOp = (typeof QUEUEABLE_OPS)[number]

const QUEUEABLE = new Set<RemoteOp>(QUEUEABLE_OPS)

export function queueable(op: RemoteOp): boolean {
  return QUEUEABLE.has(op)
}

/**
 * 「排上队了,还没真发出去」—— `ask()` 在断线时 resolve 的就是这个值。
 *
 * ⚠️ 判据是 `isQueued()`(**对象同一性**),别改成看 `.queued` 字段:那种形状的东西服务端
 * 哪天也可能回一份,而"把服务端的回包误判成没发出去"会让界面说一句不存在的事。同一个
 * 模块常量的引用是伪造不出来的。
 *
 * 为什么是 resolve 而不是 reject:排上队**不是失败** —— 话没丢,它就等着。走 reject 的话
 * 三个调用点都会画出「没送出去」,而那是错的;走一直 pending 的话 10 秒后被超时器 reject,
 * 同样是错的。
 */
export const QUEUED: { readonly queued: true } = { queued: true }

/**
 * 类型守卫 —— 走过这一下之后,`ask()` 的回值就只剩真正的结果那一档。
 *
 * 判据仍然是**对象同一性**(见上):守卫只是把这件事告诉 TS,没有放宽运行时的判断。
 */
export function isQueued(v: unknown): v is typeof QUEUED {
  return v === QUEUED
}

export interface Entry {
  op: RemoteOp
  arg: unknown
  /** 进队列的时刻(epoch ms)—— 过期判据,见 `STALE_MS`。 */
  at: number
}

/**
 * 最多排这么多条。**满了拒收、不丢最老的** —— 丢最老的那条是静默丢话,而这个功能的全部
 * 意义就是"话不丢"。拒收至少会让调用方走回错误路径,屏幕上说得出来。
 */
export const MAX = 20

/**
 * 超过这么久就不发了(2 小时)。
 *
 * 为什么必须有这条闸:一句两小时前的话补发进对话里,上下文早就不是那个上下文了 —— 她会
 * 接着一件你已经忘了的事往下办。而地铁、电梯、开会这些真实的断网都远短于 2 小时,所以这条
 * 闸在正常使用里根本碰不到。
 *
 * ⚠️ 过期的条目在 flush 时**报出来**,不静默丢 —— "我以为发出去了"是这里最坏的失效。
 */
export const STALE_MS = 2 * 60 * 60 * 1000

const KEY = (): string => `selena.remote.outbox.${location.origin}`

function read(): Entry[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY()) ?? '[]') as unknown
    if (!Array.isArray(v)) return []
    // 逐条校验 —— localStorage 是**上一个版本的代码**写的,形状不能假定。认不出的整条丢掉
    // (一条读不出来的队列项永远发不出去,留着只会每次 flush 都试一遍)。
    return v.filter(
      (e): e is Entry =>
        !!e && typeof e === 'object' && queueable((e as Entry).op) && typeof (e as Entry).at === 'number' && Number.isFinite((e as Entry).at)
    )
  } catch {
    return []
  }
}

function write(list: Entry[]): void {
  try {
    localStorage.setItem(KEY(), JSON.stringify(list))
  } catch {
    /* 无痕模式 / 配额满 —— 队列失效,但连接和界面照常(见 net.ts 游标那处同样的取舍) */
  }
}

/**
 * 排一条。返回 false = **没排上**(满了),调用方必须据此走回"没送出去"那条路 ——
 * 静默吞掉就等于把话丢了还告诉人发出去了。
 */
export function enqueue(op: RemoteOp, arg: unknown, now: number): boolean {
  if (!queueable(op)) return false
  const list = read()
  if (list.length >= MAX) return false
  list.push({ op, arg, at: now })
  write(list)
  return true
}

/**
 * 此刻还有几条没发出去 —— 界面拿它说"还有 N 条等着发"。
 *
 * `op` 给了就只数那一种。**待办那一屏必须过滤**:它说的是"有 N 件事还没送到电脑",而队列里
 * 可能还躺着一句给对话的话 —— 把两种加在一起报,那个数就是错的。
 */
export function size(op?: RemoteOp): number {
  const list = read()
  return op ? list.filter((e) => e.op === op).length : list.length
}

export function clear(): void {
  try {
    localStorage.removeItem(KEY())
  } catch {
    /* 同 write */
  }
}

export interface FlushResult {
  /** 真发出去了几条。**不用报给人** —— 发出去之后广播回来会画出真气泡,那比一句计数强。 */
  sent: number
  /**
   * 没发出去的那几条,**带着原样的 op 和 arg**。
   *
   * ⚠️ 为什么不是一个计数:这几条必须回到**它们各自本来要去的那一屏**去说
   * (给秘书的话说在秘书屏、记的事说在待办屏)。只给个总数的话,界面唯一能做的就是在
   * 某一屏上说一句"有 2 条没发出去" —— 而那正是 main.ts 里 `resumed` 那段注释记着的
   * 那次教训:一个不分归属的数字落在一块屏上,读起来就是假话。
   *
   * `why`:`stale` = 太老了(见 `STALE_MS`),`failed` = 发了但电脑那边拒了
   * (常见的是那段对话已经在电脑上关掉了)。
   */
  dropped: Array<{ op: RemoteOp; arg: unknown; why: 'stale' | 'failed' }>
}

/**
 * 把队列发出去 —— **按序、一条一条**(顺序就是你说话的顺序,并发发出去就乱了)。
 *
 * 两条刻意的:
 *  ① **一开始就把队列清空**,再逐条发。反过来(发完一条删一条)的话,发到一半又断线就会
 *    留下一段"发出去了但还在队列里"的尾巴,下次连上重发一遍 —— 同一句话说两遍。
 *    代价是发到一半断线会丢掉剩下那几条,所以下面那句 `failed` 计数必须报到界面上。
 *  ② 某一条被拒**不中断后面的**。服务端拒绝多半是永久性的(`chat.send` 的 id 已经不在
 *    tabs 里 —— 那段对话在电脑上被关了),留着会让整条队列永远卡在它后面。
 */
export async function flush(send: (op: RemoteOp, arg: unknown) => Promise<unknown>, now: number): Promise<FlushResult> {
  const list = read()
  const out: FlushResult = { sent: 0, dropped: [] }
  if (list.length === 0) return out
  clear()
  for (const e of list) {
    if (now - e.at > STALE_MS) {
      out.dropped.push({ op: e.op, arg: e.arg, why: 'stale' })
      continue
    }
    try {
      await send(e.op, e.arg)
      out.sent++
    } catch {
      out.dropped.push({ op: e.op, arg: e.arg, why: 'failed' })
    }
  }
  return out
}
