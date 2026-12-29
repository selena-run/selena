// ─────────────────────────────────────────────────────────────────────────────
// 「屏幕上此刻开着哪些 buffer」+ 它们各自的诊断。MAIN PROCESS / NODE 两边都用。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §17。
//
// 诊断和那七条读请求是**反过来的**:没有「他按一下」那个时刻,是 server 自己决定什么
// 时候吐。于是必须有人记着这张表 —— server 回上来的是**绝对路径**,没有它就翻译不回
// 渲染层认得的 `(projectId, path)`,那包诊断只能丢掉。
//
// ⚠️ **搭便车(决策 ㉓)**:文档同步只发给**已经在跑**的实例(`pool.liveInstances()`),
//    **绝不为诊断起一个新进程**(那是 `pool.acquire` 干的事)。于是新增的常驻成本约等于
//    0 —— 决策 ⑥ 那个内存阈值现在还空着,这一期不能擅自把它花掉。
//    代价要说清楚:**从没按过 ⌥./hover 的文件,打开它不会有任何红线**,直到某次跳转
//    把 server 拉起来。这是选来的,不是漏掉的。
//
// ⚠️ **不去重**(§17.3)—— 和 `lsp-ipc.ts` 开头 ③ 那条**正相反**,所以在这儿再写一遍
//    为什么:tsserver 和 eslint 会在同一个位置各报一条「变量没用到」,但**修法不一样**
//    (一个删声明,一个关规则)。合并掉就等于替用户做了一个他看不见的选择。Monaco 的
//    `setModelMarkers(model, owner, markers)` 正好按这根轴分组,`owner` 就取 `serverId`,
//    这一层按 server 分组推上去,一行合并逻辑都不写。
//
// 这个文件**不碰** `precheck`/项目表/IPC。「这条请求该不该受理、文件解到哪个 root」是
// 调用方的事,它把解好的结果交过来(`open` 的入参)。分开是为了 P3-c2-2:远程项目那条路
// 的内容来自轮询而不是 IPC,但这张表和去/留的规矩**一模一样**。

import type { LspDiagnostic, LspDiagnosticsPush, LspServerSpec } from '../../shared/lsp'
import type { LspClient } from './client'
import type { LspPool } from './pool'
import { languageIdFor } from './catalog'
import { within } from './ask'

export interface OpenBuffer {
  projectId: string
  /** 调用方给的那个相对路径。**原样**留着 —— 推回去的 `path` 得和它逐字一致才认得。 */
  path: string
  absPath: string
  specs: LspServerSpec[]
  /**
   * 已经把编号权交接过的那些 client **对象**。
   *
   * ⚠️ 记对象不是记 `serverId`:server 崩了重起之后是**另一个** client,它手上没有这份
   *    文档。记 id 的话这儿会以为"交接过了"而走 `changeDoc` —— 那条路碰到不认识的文档是
   *    **静默丢弃**,表现是这个文件从此再也没有诊断,而且没有任何一句话说为什么。
   */
  handed: WeakSet<LspClient>
  /** 这个文件此刻的诊断,按 server 分组。重新 `open` 时原样回放。 */
  byServer: Map<string, LspDiagnostic[]>
}

export interface DocBuffersOptions {
  pool: LspPool
  /** 这个项目的这个 server 此刻是开是关。`'off'` 的不发同步。 */
  gateOf: (projectId: string, serverId: string) => 'on' | 'off' | 'unset'
  /** 往下游推一包。控制面是 `fanout(CH.lsp.diagnostics, …)`,节点那侧是攒着等轮询来取。 */
  push: (p: LspDiagnosticsPush) => void
  /**
   * 上限是**防失控**,不是省那几 KB:调用方崩了、窗口没了的话 `close` 不会来,这张表
   * 会一直长。按插入序淘汰最旧的(Map 的迭代序就是插入序,每次碰到就重新 `set` 一遍
   * 当 LRU 的 touch 用)。
   */
  limit?: number
}

export const DEFAULT_OPEN_BUFFER_LIMIT = 48

export class DocBuffers {
  /** key 是 `projectId\0path`。 */
  private readonly bufs = new Map<string, OpenBuffer>()
  private readonly limit: number

  constructor(private readonly opts: DocBuffersOptions) {
    this.limit = opts.limit ?? DEFAULT_OPEN_BUFFER_LIMIT
  }

  private static key(projectId: string, path: string): string {
    return `${projectId}\u0000${path}`
  }

  /** 单测/诊断用。产品代码别拿它做判断 —— 这张表的内容是时序相关的。 */
  get size(): number {
    return this.bufs.size
  }

  /** 此刻活着、认领这个文件、而且 root 罩得住它的实例。**不起新进程**(决策 ㉓)。 */
  private liveFor(buf: OpenBuffer): Array<{ client: LspClient; spec: LspServerSpec }> {
    const out: Array<{ client: LspClient; spec: LspServerSpec }> = []
    for (const inst of this.opts.pool.liveInstances()) {
      const spec = buf.specs.find((s) => s.id === inst.serverId)
      if (!spec) continue
      if (!within(inst.root, buf.absPath)) continue
      // 用户把这个 server 关掉之后调用方会杀掉它,照理走不到这儿。但杀进程是异步的,
      // 多这一判比赌那个时序便宜。
      if (this.opts.gateOf(buf.projectId, spec.id) === 'off') continue
      out.push({ client: inst.client, spec })
    }
    return out
  }

  /**
   * 把这一版内容同步给所有活着的实例。
   *
   * ⚠️ 第一次见某个 client 走 `openDoc` 而不是 `changeDoc`:`openDoc` 会把内容**整份**
   *    对齐并接管编号(§17.2),而 `changeDoc` 碰上「按需路刚开过这份文档」只会从那个旧
   *    快照往后接,中间那段改动就永远漏了。搭便车下**这是常态**,不是边角。
   */
  private syncToLive(buf: OpenBuffer, text: string, version: number): void {
    for (const { client, spec } of this.liveFor(buf)) {
      if (buf.handed.has(client)) {
        client.changeDoc({ absPath: buf.absPath, text, version })
        continue
      }
      buf.handed.add(client)
      client.openDoc({
        absPath: buf.absPath,
        text,
        languageId: languageIdFor(spec, buf.absPath) ?? spec.languages[0] ?? 'plaintext',
        version
      })
    }
  }

  private evict(): void {
    while (this.bufs.size > this.limit) {
      const oldest = this.bufs.keys().next()
      if (oldest.done) return
      const buf = this.bufs.get(oldest.value)
      this.bufs.delete(oldest.value)
      if (buf) for (const { client } of this.liveFor(buf)) client.closeDoc(buf.absPath)
    }
  }

  /**
   * 打开(或重新打开)一份 buffer。`specs` / `absPath` 由调用方解好再交过来。
   *
   * 回放已经攒下的那几组诊断,因为 server 自己过一会儿也会再推一遍 —— 但那要等它分析完,
   * 中间那段时间屏幕上一条红线都没有。
   */
  open(args: {
    projectId: string
    path: string
    absPath: string
    specs: LspServerSpec[]
    text: string
    version: number
  }): void {
    const key = DocBuffers.key(args.projectId, args.path)
    const buf: OpenBuffer = this.bufs.get(key) ?? {
      projectId: args.projectId,
      path: args.path,
      absPath: args.absPath,
      specs: args.specs,
      handed: new WeakSet(),
      byServer: new Map()
    }
    this.bufs.delete(key)
    this.bufs.set(key, buf)
    this.evict()

    this.syncToLive(buf, args.text, args.version)

    for (const [serverId, items] of buf.byServer) {
      this.opts.push({ projectId: args.projectId, path: args.path, serverId, items })
    }
  }

  /**
   * 内容变了。
   *
   * ⚠️ **同步,而且不重新解路径**:这条路是按键节流打上来的(决策 ㉔:300ms 一发),
   *    该解的在 `open` 已经解过并钉在 `OpenBuffer` 里了。
   *
   * 没 `open` 过就来 `change`:丢掉,回 `false`。**不**在这儿顺手把它开起来 —— 那会让
   * "调用方漏发 open"这个真 bug 永远看不见。
   *
   * ⚠️ 回 `false` 不是"出错了",是**把这件事说出口**,让调用方自己决定怎么办。两个调用方
   *    的答案正好相反:控制面的 IPC 是本机函数调用,丢了一条 `didOpen` 只可能是我们自己
   *    写错了,所以它**不理**这个 false(让 bug 留着可见);而 P3-c2-2 那条路上
   *    `lsp.docSync` 要跨一条隧道,丢包是**正常的物理事实**,节点那侧必须据此补一次 open。
   *    把这个判断写在这儿的话,就等于替本机档也选了"自愈",那个真 bug 从此再也看不见。
   */
  change(args: { projectId: string; path: string; text: string; version: number }): boolean {
    const key = DocBuffers.key(args.projectId, args.path)
    const buf = this.bufs.get(key)
    if (!buf) return false
    this.bufs.delete(key)
    this.bufs.set(key, buf)
    this.syncToLive(buf, args.text, args.version)
    return true
  }

  /**
   * 关掉这份 buffer。
   *
   * 不推空包:关 buffer 的就是下游自己,它那边 model 一起没了。推过去反而要让它去找一个
   * 已经不存在的 model。
   */
  close(args: { projectId: string; path: string }): void {
    const key = DocBuffers.key(args.projectId, args.path)
    const buf = this.bufs.get(key)
    if (!buf) return
    this.bufs.delete(key)
    for (const { client } of this.liveFor(buf)) client.closeDoc(buf.absPath)
  }

  /**
   * 这一组此刻的全部诊断。**P3-c2-2 远程档专用** —— 控制面轮询问"变了没有",变了就来取
   * 这一份。
   *
   * ⚠️ **回全量,不回增量**,哪怕只有一个文件变了。理由是轮询这条路**会丢拍**
   *    (隧道抖一下、节点忙、控制面刚重启),而增量一旦丢一拍就永远对不齐了 —— 表现是
   *    某个文件的红线停在几分钟前,没有任何人会报错。全量每次都把两边重新校准一次,
   *    代价是一个 50 条诊断 × 10 个开着的文件的包大概几十 KB,而且只在 `rev` 真变了
   *    那一拍才发。
   *
   * ⚠️ 空的 `items` **要留在清单里**,不能顺手滤掉:它是"这个 server 认为这个文件干净了"
   *    的唯一说法(见 `LspDiagnosticsPush`)。滤掉的话控制面那边会把它读成"这一组没变",
   *    刚修好的错误一直挂在屏幕上。
   */
  snapshot(projectId: string): Array<{ path: string; serverId: string; items: LspDiagnostic[] }> {
    const out: Array<{ path: string; serverId: string; items: LspDiagnostic[] }> = []
    for (const buf of this.bufs.values()) {
      if (buf.projectId !== projectId) continue
      for (const [serverId, items] of buf.byServer) out.push({ path: buf.path, serverId, items })
    }
    return out
  }

  /**
   * 把一整组关掉(**P3-c2-2 的租约到期**:控制面不问了,节点这边就别再让 server 替它算)。
   *
   * 和逐个 `close` 的差别只在于调用方拿不到那张路径清单 —— 租约到期意味着**问的人已经
   * 不在了**,没有谁还能报出"刚才开着哪几个文件"。
   */
  closeGroup(projectId: string): number {
    let n = 0
    for (const [key, buf] of [...this.bufs]) {
      if (buf.projectId !== projectId) continue
      this.bufs.delete(key)
      for (const { client } of this.liveFor(buf)) client.closeDoc(buf.absPath)
      n++
    }
    return n
  }

  /**
   * server 吐了一包诊断 —— 这是整条推送路**唯一**的入口。
   *
   * ⚠️ 循环而不是查表:同一个绝对路径可能同时被**两个项目**开着(嵌套项目/软链),
   *    查表只会推给其中一个,另一个那半屏红线永远不出现。几十条以内的扫描不值得优化。
   *
   * 屏幕上没开着的文件(依赖、标准库 —— server 很爱对它们报诊断)就地丢掉。那不是失败,
   * 是**没有落点**:我们画不到一个没打开的 buffer 上。
   */
  publish(info: { serverId: string; absPath: string; items: LspDiagnostic[] }): void {
    for (const buf of this.bufs.values()) {
      if (buf.absPath !== info.absPath) continue
      buf.byServer.set(info.serverId, info.items)
      this.opts.push({ projectId: buf.projectId, path: buf.path, serverId: info.serverId, items: info.items })
    }
  }

  /**
   * 这个 server(可选:这个 root 下的)不在了 —— 把它画的那一组收走。
   *
   * ⚠️ 推一包**空的**下去,不是"什么都不做"。Monaco 那头的语义是「这个 owner 现在的
   *    全部 marker 就是这张表」—— 不推的话 server 都已经没了,它的红线还留在屏幕上,
   *    而且**永远不会再更新**。用户会对着一条早就修好的错误发呆。
   *
   * ⚠️⚠️ 那一包**必须带 `cleared: true`**。不带的话它和「server 说这份文件干净」逐字节
   *    一样,而底部那行常驻的字会据此写「没有问题」—— 2026-10-23 真 Electron 探针逮到的
   *    就是这一条(关掉总开关的那一秒)。整段理由在 `LspDiagnosticsPush.cleared` 上面。
   */
  clear(filter: { serverId?: string; root?: string } = {}): void {
    for (const buf of this.bufs.values()) {
      if (filter.root && !within(filter.root, buf.absPath)) continue
      for (const id of [...buf.byServer.keys()]) {
        if (filter.serverId && id !== filter.serverId) continue
        buf.byServer.delete(id)
        this.opts.push({ projectId: buf.projectId, path: buf.path, serverId: id, items: [], cleared: true })
      }
    }
  }

  /**
   * 此刻屏幕上开着哪些文件(以及各自被哪几条 server 认领)。
   *
   * 给「开关拨了之后要重说一遍处境」用(`lsp-ipc.ts` 的 `resayOpenDocs`)—— 那一行字
   * 只在 `didOpen` 那一刻说过一次,而开关是**之后**才拨的。
   *
   * ⚠️ 回的是快照数组,不是内部那张表的引用:调用方会一边遍历一边推 IPC,而那条路
   *    可能同步地绕回来改这张表。
   */
  openDocs(): Array<{ projectId: string; path: string; specIds: string[] }> {
    return [...this.bufs.values()].map((b) => ({
      projectId: b.projectId,
      path: b.path,
      specIds: b.specs.map((s) => s.id)
    }))
  }
}
