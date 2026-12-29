// Bridge contract fragment: the `memory` namespace of window.api. See ./index.ts.
//
// 长期记忆:MAIN 拥有 sidecar(userData/memory.json),渲染层只持有 ../memory.ts 的纯形状
// 并订阅变更事件。写入端有两个 —— 用户(设置 → 记忆、秘书面板的过目区)和她自己
// (mcp__selena__remember 工具,走 main 内部,不经过这里)。

import type { MemoryItem, MemoryScope } from '../memory'

/**
 * 历史索引的清理策略(设置 → 秘书 → 历史索引)。
 *
 * 两条口径一起用,先按年龄、再按体积 —— 年龄是「多久以前的我不再需要搜」,体积是不管
 * 怎么用都不会失控的兜底闸。2026-10-13 在真库(789MB / 8570 段 / 1213 万行 token)上体检:
 * 库里**最老的会话就是 90 天内的**,所以年龄这条今天回收 0,它买的是以后不涨。
 */
export interface EpisodicRetention {
  /** 只留最近多少天动过的会话。**0 = 永久保留**。 */
  retainDays: number
  /** 索引**实际用量**的上限(MB)。**0 = 不限**。到顶了从最老的会话开始删。 */
  maxMb: number
}

/** 历史对话索引的现状(main/episodic.ts)。 */
export interface EpisodicState {
  available: boolean
  sessions: number
  messages: number
  indexedAt?: string
  /** available=false 时的大白话原因 —— 界面必须显示它,"查不了"不等于"没有"。 */
  detail?: string
  /**
   * 索引文件在磁盘上占多少字节。
   *
   * ⚠️ 和 {@link liveBytes} **必须分开报**:删掉行之后 SQLite 只把页挂进 freelist,这个数
   * 一个字节都不会降 —— 只有「压实」(VACUUM)才还给磁盘。合成一个数的话,用户点完清理
   * 看见占用纹丝不动,只会以为清理没生效。
   */
  bytes?: number
  /** 索引**真正用掉**的字节((page_count - freelist_count) × page_size)。清理后立刻下降。 */
  liveBytes?: number
  /** 当前生效的清理策略。 */
  retention?: EpisodicRetention
}

/** 「压实」一次的结果。`ms` 是真实耗时 —— 真库上实测 16.6~22.5 秒,界面要敢把它说出来。 */
export interface EpisodicCompactResult {
  ok: boolean
  beforeBytes: number
  afterBytes: number
  ms: number
  /** ok=false 时的大白话原因。 */
  detail?: string
}

export interface MemoryApi {
  /** 全部记忆(含 pending / archived)。设置页与秘书面板的过目区都要看得见。 */
  list: () => Promise<MemoryItem[]>
  /** 用户手动加一条(设置 → 记忆)。直接生效,不走过目。 */
  add: (text: string, scope?: MemoryScope) => Promise<MemoryItem | null>
  /** 改一条的正文(设置 → 记忆)。 */
  edit: (id: string, text: string) => Promise<{ ok: boolean }>
  /** 「记下」一条 pending —— 她推断出来的记忆经你点头后生效。 */
  approve: (id: string) => Promise<{ ok: boolean }>
  /**
   * 彻底删掉一条。给「不用」一条 pending(它从没生效过,归档只会在设置页堆垃圾)和设置页的硬删。
   * 她自己没有这个能力:她的 `forget` 走归档。
   */
  remove: (id: string) => Promise<{ ok: boolean }>
  /** 归档一条生效中的记忆(设置页的「不再记着」)。 */
  archive: (id: string) => Promise<{ ok: boolean }>
  /** 标/取消「常驻」——常驻永远带进对话,不参与名额轮换。 */
  pin: (id: string, pinned: boolean) => Promise<{ ok: boolean }>
  /** 历史索引的现状(设置页显示;后台任务每 30 分钟自己跑一次)。 */
  indexState: () => Promise<EpisodicState>
  /** 立即整理一次历史索引,返回整理后的状态。 */
  indexNow: () => Promise<EpisodicState>
  /**
   * 改清理策略,返回改完之后的状态。
   *
   * **只落盘、不立刻执行** —— 真正的删发生在下一跳后台索引里(有墙钟预算、会让出事件循环)。
   * 在这条 IPC 里顺手把几万行 token 删掉,就是把我们刚修好的那种卡顿原样请回来。
   */
  setIndexRetention: (retention: EpisodicRetention) => Promise<EpisodicState>
  /**
   * 压实索引文件,把删剩的空洞还给磁盘。**十几秒级**的重活,只在用户明确点的时候跑。
   *
   * 实际的 VACUUM 在子进程里做,主进程只在最后换文件那一瞬停一下。
   */
  indexCompact: () => Promise<EpisodicCompactResult>
  /** 订阅变更(main 是唯一可信发送方)。返回取消订阅函数。 */
  onChange: (cb: (items: MemoryItem[]) => void) => () => void
}
