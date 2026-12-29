// 最近的事件,带序号 —— 断线重连时补上错过的那一段。
//
// **为什么必须有它**:iOS 会**丢弃**后台标签页(不只是断 socket)。手机锁屏十分钟再打开,
// 页面是全新的、socket 也早断了,而这期间 agent 可能干完了一整轮活。没有这一层的话,
// 重连回来看到的是一片空白 + 之后的零星事件,读起来像"她什么都没做"。
//
// 所以:**重连是一等路径,不是错误处理**。客户端记住最后收到的序号,重连时报上来,
// 服务端把之后的补给它。
//
// ⚠️ **`applyEvent` 不幂等** —— 重放一条 `tool` start 会多出一张卡。所以这里绝不能
// "多补一点保险":宁可少补并**明说少了**,也不能重复补。够不到游标时返回 `gap:true`,
// 由界面在时间线里写一句「有一小段实时内容没能补上」(本仓在"静默的空"上栽过三次:
// 消息扫描的 lark-error、日程同步的 hasPayload、插件读不到会议室名)。
//
// 这个文件**不 import electron / SDK**,所以可单测。

/** 环上的一条。`seq` 单调递增,**全进程一个计数器**(不按 runId 分,断线重连只用记一个数)。 */
export interface RingEntry {
  seq: number
  /** 广播的通道名(`agent:event` / `tasks:event` / …)。 */
  channel: string
  payload: unknown
}

export interface Backlog {
  entries: RingEntry[]
  /** 当前最新序号 —— 客户端拿它当新游标(即便 entries 是空的)。 */
  latest: number
  /**
   * 够不到那个游标(它已经被挤出环了)⇒ 中间**确实丢了东西**,而且我们不知道丢了多少。
   * 界面必须说出来:少画几条卡没人会发现,而"以为看到了全部"是这里最坏的失效。
   */
  gap: boolean
}

/**
 * 环的容量。
 *
 * 一轮活跃的对话大约几百条事件(流式 delta 占大头)。1500 条约等于"最近两三轮",
 * 覆盖"锁屏几分钟再打开"这个主场景;更长的空档由冷底稿(磁盘上 tab-cold/ 里每 tab 一份)兜。
 * 内存代价:一条 delta 几十字节,量级是几百 KB。
 */
export const RING_CAP = 1500

/**
 * 定长环形缓冲。
 *
 * ⚠️ 原先是 `Array.push` + 超容量时 `splice(0, n)`:环满之后**每一条**广播都要把 1500 个元素
 * 整体前移一格(流式 delta 一秒几十条,就是一秒几万次元素搬运)。现在写指针绕圈覆盖最老那格,
 * push 是 O(1);`since` 只走要回的那一段(序号连续,起点能直接算出来,不用从头 filter)。
 * 对外语义(序号、`gap` 判定、按通道筛、返回顺序)一个字没变 —— event-ring.test.ts 原样钉着。
 */
export class EventRing {
  /** 槽位。`head` 是最老那条所在的下标,`size` 是当前条数(≤ cap)。 */
  private buf: (RingEntry | undefined)[]
  private head = 0
  private size = 0
  private seq = 0

  constructor(private readonly cap = RING_CAP) {
    this.buf = new Array<RingEntry | undefined>(Math.max(0, cap))
  }

  /** 记一条,返回它的序号。 */
  push(channel: string, payload: unknown): number {
    const entry: RingEntry = { seq: ++this.seq, channel, payload }
    if (this.cap <= 0) return entry.seq
    if (this.size < this.cap) {
      this.buf[(this.head + this.size) % this.cap] = entry
      this.size++
    } else {
      // 满了:覆盖最老那格,最老的指针往前挪一格。
      this.buf[this.head] = entry
      this.head = (this.head + 1) % this.cap
    }
    return entry.seq
  }

  latest(): number {
    return this.seq
  }

  /**
   * `after` 之后的事件 —— **就这一件事,不夹带任何产品规则**。
   *
   * ⚠️ 这里曾经把 `after === 0` 特判成「首连,不补历史」。那条规则是对的,但它是**远程
   * 客户端**的规则(环里那点尾巴拼不出一段完整对话,历史归冷底稿),不是环的性质 ——
   * 放在这儿的代价是"窗口补齐"那条路也被它吃掉:落盘发生在第一条事件之前时水位线就是 0,
   * 于是该补的一段被当成首连丢掉了。规则已经挪回 remote-server 的 hello 那里。
   */
  since(after: number, channels?: ReadonlySet<string>): Backlog {
    const latest = this.seq
    if (after >= latest) return { entries: [], latest, gap: false }
    const oldest = this.size > 0 ? (this.buf[this.head] as RingEntry).seq : latest + 1
    // 游标比环里最老的还老 ⇒ 中间那段已经被挤掉了,不知道丢了多少。
    const gap = after < oldest - 1
    // 环里的序号是连续的(每次 push 都 +1),所以 `after` 之后那条的位置能直接算出来。
    // `floor`:游标来自手机(不可信),带小数时语义仍是「seq > after」,下标不能是小数。
    // NaN 一路传下去 `i < size` 恒假 ⇒ 空,和原先 filter 版的结果一致。
    const entries: RingEntry[] = []
    for (let i = Math.max(0, Math.floor(after) - oldest + 1); i < this.size; i++) {
      const e = this.buf[(this.head + i) % this.cap] as RingEntry
      if (!channels || channels.has(e.channel)) entries.push(e)
    }
    return { entries, latest, gap }
  }

  /** 测试用。 */
  reset(): void {
    this.buf.fill(undefined)
    this.head = 0
    this.size = 0
    this.seq = 0
  }
}
