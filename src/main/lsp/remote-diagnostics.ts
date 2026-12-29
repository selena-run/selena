// ─────────────────────────────────────────────────────────────────────────────
// 远程项目的诊断 —— 控制面这一半:节流推 buffer + 照节拍轮询(方案 §17.4)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 节点那一半在 `harness/node/lsp.ts`(攒诊断 + `rev` 计数器 + 租约)。
//
// ## 为什么是轮询
//
// `/rpc` 是严格的一问一答,**没有推送通道**。给诊断单开一条 WebSocket 被否掉了 ——
// 否掉的理由不是实现难,是多一条进节点的通道就多一个要守的鉴权面,而现在只有一个
// Bearer 令牌。为"快一秒"开这个口,性价比是反的。
//
// **代价要说在明处:远程档最坏是 节流 800ms + 轮询 1200ms ≈ 2s 才见红线。**
// 这不是能优化掉的,是没有长连接的必然结果。
//
// ## 和 `fs.poll` 那套一模一样的三件事
//
// ① 节点侧一个**单调计数器**,控制面每 ~1.2s 问一次「变没变」—— 天然合并,零风暴;
// ② **租约**:节点侧 30s 没人问就把那组 buffer 关掉。所以这边**不许**"没变化就少问
//    几拍" —— 稳态恰恰是一直没变化,那种聪明会让租约在用户盯着一个没错的文件时到期;
// ③ 一次没问到**既不**当成"没变化"**也不**当成"变了"(`fs-ipc.ts:783` 那条注释)。
//    前者会漏掉一次真变化,后者会让全屏红线每 1.2s 白刷一次。
//
// ## 比 fs 多出来的那一笔:buffer 得先推过去
//
// fs 是节点自己看自己的磁盘,控制面只负责问。诊断不行:server 要分析的是**编辑器里
// 那份没保存的内容**,不推过去的话它分析的是磁盘上那份旧的 —— 红线画在错的行,
// 而且两边都不报错。所以每个节流周期一次、一次一份全文(§6 决策 A 定了全量同步)。

import type { LspDiagnostic, LspDiagnosticsPush } from '../../shared/lsp'

/**
 * 往节点推一份 buffer 的间隔。
 *
 * ⚠️ **这个数没量过**(§17.8 ③,按决策 ⑥ 的纪律标出来)。它是个起点,不是调优结论:
 *    本机档那条是 300ms,远程这条翻到 800ms 的理由是每一趟多一次隧道往返 + 一份全文。
 *    真要调它,得先量「从最后一次按键到红线落位」的分布,而不是凭手感改大改小。
 */
export const REMOTE_DOC_SYNC_MS = 800

/**
 * 问「变没变」的节拍。和 `fs-ipc.ts` 的 `REMOTE_POLL_MS` **同一个数,刻意的** ——
 * 两条轮询同频的话,它们会落在同一批隧道往返里,而错频只会让隧道上多一串零散的小包。
 */
export const REMOTE_DIAG_POLL_MS = 1200

export interface RemoteDiagnosticsDeps {
  /** 把一份 buffer 推到节点上(`lsp.docSync`)。`null` = 这一趟没说成话。 */
  sync: (a: {
    harnessId: string
    root: string
    path: string
    text: string
    version: number
    projectId: string
  }) => Promise<{ synced: boolean; noSpec?: string } | null>
  /** 关掉节点上那份 buffer(`lsp.docClose`)。失败就失败 —— 租约会兜底。 */
  close: (a: { harnessId: string; root: string; path: string }) => Promise<unknown>
  /** 问「变没变」(`lsp.diagnostics`)。`null` = 这一趟没说成话,见文件头 ③。 */
  poll: (a: {
    harnessId: string
    root: string
    since: number
  }) => Promise<{ rev: number; items: Array<{ path: string; serverId: string; items: LspDiagnostic[] }> | null } | null>
  /** 推到渲染层。和本机档是**同一个** `fanout(CH.lsp.diagnostics, …)`。 */
  push: (p: LspDiagnosticsPush) => void
  /**
   * 那台机器**够不够得到**变了(§17.7 的常驻指示要靠它)。
   *
   * ⚠️ 只在**变了**的时候叫,不是每趟 sync 都叫:稳态下每 800ms 一条"还是 ok"的事件
   *    会让渲染层每 800ms 重渲一次那一行,而它一个字都没变。
   */
  onRemoteStatus?: (a: { projectId: string; path: string; status: 'pending' | 'ok' | 'unreachable' }) => void
  syncMs?: number
  pollMs?: number
}

interface Buf {
  projectId: string
  path: string
  harnessId: string
  root: string
  /** 最新一版内容,等节流窗口到点了推走。 */
  text: string
  version: number
  /** 这一版推过了没有。没推过的才在节流到点时发。 */
  pending: boolean
  /** 上一次报出去的「够不够得到」。只在变了的时候再报一次。 */
  status: 'pending' | 'ok' | 'unreachable'
}

interface Site {
  harnessId: string
  root: string
  /** 上一次问到的 `rev`。`-1` = 还没问到过任何一次(**不是 0** —— 0 是节点的合法读数)。 */
  rev: number
  timer: ReturnType<typeof setInterval> | null
  /**
   * 上一趟还没回来。
   *
   * ⚠️ 没有这一格的话,节点一慢(大仓第一次建索引),1.2s 一拍的轮询会在隧道上堆成一串,
   *    而它们**回来的顺序不保证** —— 一个旧 `rev` 后到就会把新的覆盖掉,表现是红线
   *    偶尔倒退,而且复现不了。
   */
  polling: boolean
  /**
   * 已经推给渲染层的那份,`path → serverId → JSON(items)`。
   *
   * ⚠️ 存**序列化后的串**而不是数组:比较只在 `rev` 真变了那一拍发生,而那一拍本来就要
   *    遍历全量快照。存串让"变没变"是一次字符串比较,也顺手避开了"两个数组内容相同但
   *    引用不同"这种比了等于没比的坑。
   */
  seen: Map<string, Map<string, string>>
}

function bufKey(projectId: string, path: string): string {
  return `${projectId}\u0000${path}`
}

function siteKey(harnessId: string, root: string): string {
  return `${harnessId}\u0000${root}`
}

export class RemoteDiagnostics {
  private readonly bufs = new Map<string, Buf>()
  private readonly sites = new Map<string, Site>()
  private syncTimer: ReturnType<typeof setTimeout> | null = null
  private readonly syncMs: number
  private readonly pollMs: number

  constructor(private readonly deps: RemoteDiagnosticsDeps) {
    this.syncMs = deps.syncMs ?? REMOTE_DOC_SYNC_MS
    this.pollMs = deps.pollMs ?? REMOTE_DIAG_POLL_MS
  }

  /** 单测/诊断用。 */
  get openCount(): number {
    return this.bufs.size
  }

  /** 单测/诊断用。 */
  get siteCount(): number {
    return this.sites.size
  }

  /**
   * 远程项目里打开(或重新打开)了一份 buffer。
   *
   * 第一份内容**立刻推**,不等节流窗口:打开文件到第一条红线之间那段空白是用户最容易
   * 读成"这个功能没有"的地方,而这一趟本来也不是按键打上来的,没有合并的必要。
   */
  open(a: { projectId: string; harnessId: string; root: string; path: string; text: string; version: number }): void {
    const key = bufKey(a.projectId, a.path)
    this.bufs.set(key, {
      projectId: a.projectId,
      path: a.path,
      harnessId: a.harnessId,
      root: a.root,
      text: a.text,
      version: a.version,
      pending: true,
      status: 'pending'
    })
    this.ensureSite(a.harnessId, a.root)
    void this.flushOne(key)
  }

  /**
   * 内容变了。没 `open` 过就丢掉 —— 和 `DocBuffers.change` 同一条纪律:这一跳是**本机
   * 函数调用**(渲染层 → 主进程 IPC),丢了只可能是我们自己写错了,自愈会让那个真 bug
   * 永远看不见。跨隧道那一跳的自愈在节点侧(`lsp.docSync` 一条顶两件事)。
   */
  change(a: { projectId: string; path: string; text: string; version: number }): void {
    const buf = this.bufs.get(bufKey(a.projectId, a.path))
    if (!buf) return
    buf.text = a.text
    buf.version = a.version
    buf.pending = true
    this.arm()
  }

  /**
   * 关掉。
   *
   * ⚠️ **不推空包**:关 buffer 的就是下游自己,它那边 model 一起没了(同 `DocBuffers.close`)。
   *    但 `seen` 里那一份要删 —— 不删的话,同一个文件再打开时这边会以为"和上次一样",
   *    于是一条红线都不推,而渲染层那个 model 是全新的、干干净净的。
   */
  close(a: { projectId: string; path: string }): void {
    const key = bufKey(a.projectId, a.path)
    const buf = this.bufs.get(key)
    if (!buf) return
    this.bufs.delete(key)
    const site = this.sites.get(siteKey(buf.harnessId, buf.root))
    site?.seen.delete(buf.path)
    void this.deps.close({ harnessId: buf.harnessId, root: buf.root, path: buf.path })
    this.reapSites()
  }

  /** 窗口关了 / 进程要退了。定时器不收的话,轮询会对着一个没人看的项目一直问下去。 */
  stopAll(): void {
    for (const site of this.sites.values()) if (site.timer) clearInterval(site.timer)
    this.sites.clear()
    this.bufs.clear()
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.syncTimer = null
  }

  // ── 推 buffer ────────────────────────────────────────────────────────────

  private arm(): void {
    if (this.syncTimer) return
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      for (const key of [...this.bufs.keys()]) void this.flushOne(key)
    }, this.syncMs)
    this.syncTimer.unref?.()
  }

  private async flushOne(key: string): Promise<void> {
    const buf = this.bufs.get(key)
    if (!buf || !buf.pending) return
    buf.pending = false
    const { text, version } = buf
    const r = await this.deps.sync({
      harnessId: buf.harnessId,
      root: buf.root,
      path: buf.path,
      text,
      version,
      projectId: buf.projectId
    })
    // 这一趟没说成话(隧道抖一下 / 节点正忙)。**重新挂起**,下一个节流窗口再试 ——
    // 不重挂的话,这个版本的内容永远送不到节点,而用户停手不打字的话也不会有下一条
    // `didChange` 来救它:屏幕上留着一组对着几秒前内容算出来的红线,没有任何人会说话。
    if (r === null) {
      const cur = this.bufs.get(key)
      if (cur && cur.version === version) {
        cur.pending = true
        this.arm()
      }
      this.noteStatus(key, 'unreachable')
      return
    }
    this.noteStatus(key, 'ok')
  }

  /** 「够不够得到那台机器」变了才报(§17.7)。没变就闭嘴 —— 理由在 `onRemoteStatus`。 */
  private noteStatus(key: string, status: 'pending' | 'ok' | 'unreachable'): void {
    const buf = this.bufs.get(key)
    if (!buf || buf.status === status) return
    buf.status = status
    this.deps.onRemoteStatus?.({ projectId: buf.projectId, path: buf.path, status })
  }

  // ── 轮询 ─────────────────────────────────────────────────────────────────

  private ensureSite(harnessId: string, root: string): Site {
    const key = siteKey(harnessId, root)
    let site = this.sites.get(key)
    if (site) return site
    site = { harnessId, root, rev: -1, timer: null, polling: false, seen: new Map() }
    this.sites.set(key, site)
    site.timer = setInterval(() => void this.tick(key), this.pollMs)
    site.timer.unref?.()
    return site
  }

  /** 没有 buffer 的站点不用再问了。租约那头也会自己到期,这边收干净只是不白跑隧道。 */
  private reapSites(): void {
    for (const [key, site] of [...this.sites]) {
      let used = false
      for (const buf of this.bufs.values()) {
        if (buf.harnessId === site.harnessId && buf.root === site.root) {
          used = true
          break
        }
      }
      if (used) continue
      if (site.timer) clearInterval(site.timer)
      this.sites.delete(key)
    }
  }

  private async tick(key: string): Promise<void> {
    const site = this.sites.get(key)
    if (!site || site.polling) return
    site.polling = true
    try {
      const r = await this.deps.poll({ harnessId: site.harnessId, root: site.root, since: site.rev })
      // 这一趟没问到。**既不**当成"没变化"**也不**当成"变了"(文件头 ③):
      // 下一拍再说,`rev` 和 `seen` 一个字节都不动。
      if (!r) return
      if (this.sites.get(key) !== site) return

      // ⚠️ `rev` **倒退** = 节点那边重来过了:进程重启,或者租约到期把这一组整个丢了。
      //    两种情况下节点手上都**没有我们的 buffer 了**,而用户此刻多半没在打字 ——
      //    不主动重推的话,这个文件的红线从此再也不回来,一句话都不会说。
      //
      // ⚠️ `r.rev === 0` 要和倒退**走同一条路**,它是节点那边的哨兵:「这个 root 我不认识」
      //    (`harness/node/lsp.ts` 的 `DiagRoot.rev` 从 1 起,就是为了空出这个值)。
      //    光判 `<` 会漏掉一种:这个站点还没问到过任何一次(`site.rev` 是 `-1`)时节点重启,
      //    `0 < -1` 不成立 —— 丢得最干净的那一种反而判不出来。
      //
      // ⚠️ 但哨兵是**边沿**,不是电平:只在"刚变成 0"那一拍重推,`site.rev` 已经是 0 就闭嘴。
      //    否则有一类 root 节点**永远**不认识 —— 后缀在那台机器上没有条目时,`lsp.docSync`
      //    回 `noSpec`,节点刻意不建 `DiagRoot`(建了就是种一个收不到任何诊断的空租约)。
      //    于是每一拍都读到 0、每一拍都把整组 buffer 标 `pending` 重推一遍**全文**,
      //    稳态下 1.2s 一份过隧道,而这个文件永远不会有红线 —— 不报错、屏幕也没动静。
      //    2026-10-24 `scripts/_lsp-remote-diag-probe.mjs` D9 实测:10 拍同步 11 次。
      //    重推本身失败(隧道不通)那条路的自愈在 `flushOne` 的 `pending = true` + `arm()`,
      //    不靠这儿轮着重试。
      if (r.rev === 0 ? site.rev !== 0 : r.rev < site.rev) {
        site.rev = r.rev
        site.seen.clear()
        for (const buf of this.bufs.values()) {
          if (buf.harnessId !== site.harnessId || buf.root !== site.root) continue
          buf.pending = true
        }
        this.arm()
        return
      }

      site.rev = r.rev
      // `items: null` = 「和你手上那个 rev 一样」。**不是**「一条诊断都没有」——
      // 当成后者的话,全屏红线每 1.2s 被清一次再画回来。
      if (r.items === null) return
      this.applySnapshot(site, r.items)
    } finally {
      site.polling = false
    }
  }

  /**
   * 把一份全量快照翻译成若干条推送。
   *
   * ⚠️ **消失的那些要补一包空的。** 快照是全量的,所以"上一轮有、这一轮没有"的含义是
   *    「这个 server 不再对这个文件有任何意见」—— 多半是它被关掉或者崩了。不补空包的话,
   *    那一组红线会永远留在屏幕上,而且再也不会更新(同 `DocBuffers.clear` 那条)。
   *
   * ⚠️ 一个 `path` 可能同时被**两个项目**开着(同一台节点上两个项目指向同一个 root)。
   *    所以是循环而不是查表 —— 查表只推给其中一个,另一个那半屏红线永远不出现。
   */
  private applySnapshot(
    site: Site,
    items: Array<{ path: string; serverId: string; items: LspDiagnostic[] }>
  ): void {
    const fresh = new Map<string, Map<string, string>>()
    for (const row of items) {
      let byServer = fresh.get(row.path)
      if (!byServer) {
        byServer = new Map()
        fresh.set(row.path, byServer)
      }
      byServer.set(row.serverId, JSON.stringify(row.items))
    }

    const emit = (path: string, serverId: string, list: LspDiagnostic[], cleared?: true): void => {
      for (const buf of this.bufs.values()) {
        if (buf.harnessId !== site.harnessId || buf.root !== site.root) continue
        if (buf.path !== path) continue
        this.deps.push({ projectId: buf.projectId, path, serverId, items: list, ...(cleared ? { cleared } : {}) })
      }
    }

    for (const row of items) {
      if (site.seen.get(row.path)?.get(row.serverId) === fresh.get(row.path)?.get(row.serverId)) continue
      emit(row.path, row.serverId, row.items)
    }

    // 补空包的那一支**必须带 `cleared`** —— 它说的是「这个 server 没了」,不是「它说干净」。
    // 两句话在线上逐字节一样,区别只有这个字段;混掉的后果见 `LspDiagnosticsPush.cleared`。
    for (const [path, byServer] of site.seen) {
      for (const serverId of byServer.keys()) {
        if (fresh.get(path)?.has(serverId)) continue
        emit(path, serverId, [], true)
      }
    }

    site.seen = fresh
  }
}
