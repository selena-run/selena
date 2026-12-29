// ─────────────────────────────────────────────────────────────────────────────
// lsp/pool —— 谁活着、活多久、内存超了先关谁。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §8。
//
// ── 池子的键是 `(serverId, root)`,不是项目,也不是 server ─────────────────────────
// 这是整个文件的地基,搞错了后面全错:
//  · 不是**项目** —— 一个项目里同时跑三个 server 是常态(§5),按项目一个实例等于
//    把 TS 和 Swift 塞进同一个进程
//  · 不是 **server** —— 同一个 server 在一个 monorepo 里可能要开两个实例(两个
//    tsconfig 就是两个 root),按 server 一个实例的表现是**跳到另一个子包的同名符号上**
//
// ── 内存封顶:机制实现了,阈值**刻意空着** ────────────────────────────────────────
// 决策 ⑥(2026-10-20,用户原话「阈值可以先不定,等使用一段时间根据实际情况来定」):
// `budgetBytes` 默认 **null = 不封顶**,而不是默认一个数。求和(§8.1)和驱逐顺序(§8.2)
// 照常实现,但不许在这儿填一个没量过的值 —— 填了它会静悄悄变成"调优过的默认值",
// 而它不是。这段观察期要产出的就是 `peakRss`,所以那个字段必须一直记着。

import type { LspDiagnostic, LspServerSpec, LspInstanceStatus } from '../../shared/lsp'
import { LspClient, type LspClientOptions } from './client'

/** 一个活着的实例。 */
interface Instance {
  serverId: string
  /** 绝对路径。 */
  root: string
  client: LspClient
  lastUsedAt: number
  /** 这个实例活着期间 RSS 的峰值(字节)。观察期要的就是它。 */
  peakRss: number
  /** 最近一次采到的 RSS;没采到过是 0。 */
  lastRss: number
}

export interface LspPoolOptions {
  /**
   * 起一个实例。注进来是为了单测能不起真进程 ——
   * 这个池子的逻辑(并发去重、驱逐排序、预算求和)**一行都不需要真 server**。
   */
  start?: (opts: LspClientOptions) => Promise<LspClient>
  /** 实例意外退出时叫一声(正常 dispose 不叫)。IPC 层据它决定要不要跟用户说 server 崩了。 */
  onCrash?: (info: { serverId: string; root: string; code: number | null; stderr: string }) => void
  /**
   * 某个实例吐诊断了(P3-c2)。池子只负责把 `(serverId, root)` 补上 —— client 自己
   * 不知道它是谁的实例(§12.4 ①),而 IPC 层要靠这一对才能找到是哪个项目、哪个 owner。
   */
  onDiagnostics?: (info: { serverId: string; root: string; absPath: string; items: LspDiagnostic[] }) => void
}

/**
 * 池子的键。分隔符用 `\0` 的**转义写法**,不是一个真的 NUL 字节 ——
 * 两者运行时完全等价,但源码里写裸 NUL 会让 git / grep 把整个文件当成二进制
 * (src/shared/source-hygiene.test.ts 守的就是这条)。
 *
 * 为什么非得是 NUL 而不是空格或冒号:这两样在路径里都合法,`"a b" + "/c"` 和
 * `"a" + " b/c"` 会拼出同一个键 —— 两个不同的实例共用一条记录,表现是
 * **跳到另一个工程的同名符号上**,而且没有任何报错。NUL 是唯一在路径里不可能出现的字节。
 */
const keyOf = (serverId: string, root: string): string => `${serverId}\0${root}`

export class LspPool {
  private readonly insts = new Map<string, Instance>()
  /**
   * 正在启动中的实例。
   *
   * ⚠️ 没有这张表的话,**两个几乎同时到的请求会各起一个进程** —— 握手要好几秒,
   *    这期间 `insts` 里什么都没有,第二个请求查不到就又 spawn 一次。两个进程里
   *    只有后写进 `insts` 的那个被记住,另一个成了**谁也收不掉的孤儿**,一直占着
   *    几百 MB 直到退出 Selena。这不是理论风险:⌥. 和 Monaco 的 hover 是两条入口
   *    (决策 ⑩),它们同时打到同一个 `(serverId, root)` 是最普通的情况。
   */
  private readonly starting = new Map<string, Promise<LspClient>>()

  /**
   * 内存预算上限(字节)。**null = 不封顶**,这是出厂状态,见文件头。
   */
  budgetBytes: number | null = null

  /**
   * 编辑器里此刻打开着的文件所属的 root 集合。驱逐排序的第一档(§8.2)用它。
   *
   * ⚠️ **P0 没有数据源** —— 渲染层现在不往下送"打开了哪些文件"。于是它是空集,
   *    而空集的退化方向是**有讲究的**:
   *      · 空集 = "一个 root 都不活跃" ⇒ 第一档把**所有**实例都判成可杀 ⇒ 排序失去
   *        区分度,而且会在用户正用着的实例上乱杀
   *      · ✅ 空集 = "不知道,这一档弃权" ⇒ 顺序直接落到第二、三档(冷启动成本、LRU)
   *    取后者。见 `evictionOrder` 里的实现。
   */
  private activeRoots = new Set<string>()

  constructor(private readonly opts: LspPoolOptions = {}) {}

  /** 渲染层哪天开始送打开文件列表了,从这儿灌进来,第一档就活了。 */
  setActiveRoots(roots: string[]): void {
    this.activeRoots = new Set(roots)
  }

  /** 拿一个实例,没有就起。并发调用同一个键只会起一个进程。 */
  async acquire(spec: LspServerSpec, root: string, argv: string[]): Promise<LspClient> {
    const key = keyOf(spec.id, root)
    const live = this.insts.get(key)
    if (live && live.client.alive) {
      live.lastUsedAt = Date.now()
      return live.client
    }
    // 上一个崩了但还挂在表里 —— 清掉再起,否则下面会把新实例写进同一个键,
    // 旧的那条记录(含它的 peakRss)就这么没了。
    if (live) this.insts.delete(key)

    const pending = this.starting.get(key)
    if (pending) return pending

    const start = this.opts.start ?? ((o) => LspClient.start(o))
    const p = start({
      spec,
      argv,
      root,
      onExit: ({ code, stderr }) => {
        this.insts.delete(key)
        this.opts.onCrash?.({ serverId: spec.id, root, code, stderr })
      },
      onDiagnostics: (absPath, items) =>
        this.opts.onDiagnostics?.({ serverId: spec.id, root, absPath, items })
    })
      .then((client) => {
        this.insts.set(key, {
          serverId: spec.id,
          root,
          client,
          lastUsedAt: Date.now(),
          peakRss: 0,
          lastRss: 0
        })
        return client
      })
      .finally(() => {
        // ⚠️ 必须在 then 之后清:先清的话,紧跟着到的第二个请求会看到
        // `starting` 空、`insts` 还没写 —— 又回到了起两个进程那条路上。
        this.starting.delete(key)
      })

    this.starting.set(key, p)
    return p
  }

  /**
   * 采一轮 RSS,顺手更新峰值。
   *
   * 刻意**不挂常驻定时器**:一个每 N 秒醒一次的采样器在没人用 LSP 的时候纯属白烧电,
   * 而我们需要读数的时刻只有两个 —— 要判预算的时候,和设置页要显示的时候。两个时刻
   * 都有人主动叫,那就让他们叫。
   */
  async sample(): Promise<void> {
    await Promise.all(
      [...this.insts.values()].map(async (i) => {
        const rss = await i.client.rss()
        // null = 量不到(进程刚没 / ps 失败)。**不要当成 0** —— 0 会让求和以为
        // 这个 server 不占内存,预算永远到不了上限。保留上一次的读数更诚实。
        if (rss == null) return
        i.lastRss = rss
        if (rss > i.peakRss) i.peakRss = rss
      })
    )
  }

  /** 所有活着的实例的 RSS 之和(字节)。封顶按这个量,不按个数(决策 ⑪)。 */
  totalRss(): number {
    let sum = 0
    for (const i of this.insts.values()) sum += i.lastRss
    return sum
  }

  /**
   * 驱逐顺序(§8.2,从先关到后关)。单拎出来是为了**能单测** ——
   * 这是整个池子里唯一一段"顺序错了也不报错"的逻辑。
   *
   * 1. 编辑器里一个打开的文件都不属于它的 root(`activeRoots` 为空时**这一档弃权**,见该字段注释)
   * 2. 冷启动便宜的先走 —— 重启 bash-language-server 几乎无感,重启 tsserver 要重建整个工程索引。
   *    【推断】拿 `startupMs`(上次 spawn→initialize 的耗时)当"冷启动有多贵"的粗代理。
   *    证伪方法:量几种 server 的实际重启耗时,看这个代理排的序对不对
   * 3. 最后才看 LRU
   *
   * ⚠️ 朴素 LRU 单独用会**颠簸**:在 `App.tsx` 和 `ChatView.swift` 之间来回切,两个 server
   *    轮流被杀又重启,而 LSP 冷启动是几秒到几十秒级别。那样的"省内存"比不省更难用。
   */
  evictionOrder(): Array<{ serverId: string; root: string }> {
    const knowActive = this.activeRoots.size > 0
    return [...this.insts.values()]
      .map((i) => ({
        i,
        idle: knowActive && !this.activeRoots.has(i.root) ? 0 : 1,
        cheap: i.client.startupMs
      }))
      .sort((a, b) => a.idle - b.idle || a.cheap - b.cheap || a.i.lastUsedAt - b.i.lastUsedAt)
      .map(({ i }) => ({ serverId: i.serverId, root: i.root }))
  }

  /**
   * 超了预算就按顺序关,直到不超为止。回被关掉的那些。
   *
   * `budgetBytes` 为 null(出厂状态)时**一个都不关** —— 这不是"忘了实现",是决策 ⑥。
   */
  async evictIfOverBudget(): Promise<Array<{ serverId: string; root: string }>> {
    const budget = this.budgetBytes
    if (budget == null) return []
    await this.sample()
    const killed: Array<{ serverId: string; root: string }> = []
    for (const target of this.evictionOrder()) {
      if (this.totalRss() <= budget) break
      // 只剩一个的时候不关 —— 关掉它预算也未必够(单个 tsserver 就可能超),
      // 而代价是用户下一次 ⌥. 必然等一次完整冷启动。宁可超一点。
      if (this.insts.size <= 1) break
      await this.dispose(target.serverId, target.root)
      killed.push(target)
    }
    return killed
  }

  /** 设置页那张表要的部分。 */
  /**
   * 此刻**活着**的全部实例。
   *
   * ⚠️ 这个方法和 {@link acquire} 的区别,就是决策 ㉓(搭便车)本身:文档同步那条路
   *    只对"已经在跑的" server 发 —— **绝不为诊断起一个新进程**。改成用 `acquire`
   *    的那一刻,打开一个文件就会拉起一个 server(rust-analyzer 对中型 crate 是
   *    1–2 GB),而 `budgetBytes` 的阈值至今是空的(决策 ⑥)。
   *
   * 筛"哪些管得着这个文件"由调用方做(它那边才有 `within` 和后缀表)。
   */
  liveInstances(): Array<{ serverId: string; root: string; client: LspClient }> {
    const out: Array<{ serverId: string; root: string; client: LspClient }> = []
    for (const i of this.insts.values()) {
      if (i.client.alive) out.push({ serverId: i.serverId, root: i.root, client: i.client })
    }
    return out
  }

  snapshot(serverId: string): LspInstanceStatus[] {
    return [...this.insts.values()]
      .filter((i) => i.serverId === serverId)
      .map((i) => ({
        root: i.root,
        pid: i.client.pid,
        ready: i.client.alive,
        rss: i.lastRss,
        peakRss: i.peakRss,
        startupMs: i.client.startupMs,
        lastUsedAt: i.lastUsedAt
      }))
  }

  /** 关一个实例。 */
  async dispose(serverId: string, root: string): Promise<void> {
    const key = keyOf(serverId, root)
    const inst = this.insts.get(key)
    if (!inst) return
    this.insts.delete(key)
    await inst.client.dispose()
  }

  /**
   * **同步**杀光。只给 `before-quit` 用 —— 那条路上 await 不会被执行,
   * 见 {@link LspClient.kill} 的注释(不这么干就会留下一堆孤儿 server 进程)。
   */
  killAll(): void {
    const all = [...this.insts.values()]
    this.insts.clear()
    for (const i of all) {
      try {
        i.client.kill()
      } catch {
        /* 退出路上一个杀不掉不挡别的 —— 和 before-quit 里其它几段同一个纪律 */
      }
    }
  }

  /** 关掉所有(用户点了"重启语言服务" / 关了总开关)。走优雅 shutdown,要 await 得到。 */
  async disposeAll(): Promise<void> {
    const all = [...this.insts.values()]
    this.insts.clear()
    await Promise.all(all.map((i) => i.client.dispose()))
  }
}
