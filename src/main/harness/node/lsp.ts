// ─────────────────────────────────────────────────────────────────────────────
// 节点侧的语言服务 —— server 跑在**这台机器**上,因为源码在这台机器上。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §12。
//
// ## 为什么 server 必须在这儿起(§12.1)
//
// 语言服务器要**读源码、跑编译器、建索引**。远程项目的文件在执行节点上,控制面那边
// 连路径都解析不了 —— 在 mac 上起一个 server 去服务 VM 里的项目**不是慢,是看不见文件**。
//
// ## 这一层只做三件事,和 rpc.ts 顶注第 3 条是同一条纪律
//
//  ① **闸**:和 `fs.*` 用的**同一套**,一个不许少。它收的
//     `{ root, path, line, column, text }` 和 `fs.read` 同形,所以闸也必须同形:
//     `rootWithin`(根) + `relInRoot`(词法挡绝对路径) + **`safeResolve`**(解完再核一次
//     还在根里,顺带 realpath 挡软链)。
//     ⚠️ 2026-10-21 修:这儿原本只写了前两道,漏了第三道,于是
//     `path: '../outside/evil.ts'` 能让节点在**沙箱根之外**找到项目根、解析出可执行文件、
//     真的 spawn 一个 server(实测可复现)。`relInRoot` 从来只挡绝对路径,`..` 是靠
//     `fs-core.safeResolve` 的「resolve 之后再判一次前缀」挡的 —— 这就是为什么
//     rpc.ts 顶注说「项目内的相对路径再由 fs-core 的 `safeResolve` 关第二道」。
//     抄闸门会出静默 bug,**漏抄一道**同样是静默的。
//  ② **转调**:干活的是 `lsp/ask.ts`,**和控制面本机跑的同一份**。这里一行业务逻辑都
//     不许有 —— 两份分叉的表现是「同一个项目在 VM 里按 ⌥. 看到两条一模一样的候选」
//     (本机去重了、这边忘了),不报错,只能靠有人恰好发现。
//  ③ **把 argv 握在自己手里**:控制面只报 `serverId`,**节点自己查 catalog 解析命令**。
//     这是 §12.5 否掉「瘦节点」方案的那条理由 —— 控制面报什么 argv 节点就 spawn 什么,
//     等于把节点变成任意命令执行端点,而鉴权只有一个 Bearer 令牌。
//
// ## ⚠️ 开关不存在这儿
//
// 「这个项目的这个 server 开没开」是**控制面**的一份真相(用户在设置页改的就是它)。
// 节点这边存第二份的话,两份一定会不一致,而表现是"设置里关着、VM 里还在跑"。
// 所以每条请求都带着 `gates` 过来,节点照着用,不记忆、不补默认值。
//
// ⚠️ 没被 `gates` 提到的 server 一律按 `'unset'` 办(= 回一条 `needs-opt-in`),
//    **不是按 `'on'`**。这样 VM 项目第一次按 ⌥. 弹的是「这个项目的 typescript 要不要开」,
//    和本机档完全同一条路 —— 不用为远程项目另写一套 opt-in。

import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  LspDefinitionResult,
  LspHoverResult,
  LspInstallState,
  LspPlatform,
  LspPrepareRenameResult,
  LspReferencesResult,
  LspRenameResult,
  LspRuntime,
  LspRuntimeTrouble,
  LspSymbolsResult,
  LspToolchain
} from '../../../shared/lsp'
import type { LspDiagnostic } from '../../../shared/lsp'
import { safeResolve } from '../../fs-core'
import { specsForFile } from '../../lsp/catalog'
import { DocBuffers } from '../../lsp/doc-buffers'
import { thisPlatform } from '../../lsp/download'
import { installServer, probeRuntimes, probeToolchains } from '../../lsp/install'
import { LspPool } from '../../lsp/pool'
import {
  askDefinition,
  askHover,
  askPrepareRename,
  askReferences,
  askRename,
  askSymbols,
  realDir,
  specsFor,
  type AskSite
} from '../../lsp/ask'

/**
 * 节点上放 server 的地方(§12.3 ①)。
 *
 * **不是** 控制面的 `userData` —— 那是宿主上的路径,这台机器上没有。
 *
 * ⚠️ VM 是可重建的,这个目录会跟着蒸发。方案定的是「首次用到时装」而不是写进
 *    provision(重建后自动有,但每次建 VM 都变慢,而语言服务默认是关着的)。
 *    代价要说在明处:**重建 VM 之后第一次要在设置页点一下「安装」**,
 *    而且那一下要等 npm(实测 ~21s)。
 *
 * ⚠️ **这个目录在沙箱根之外,这是对的。** `root-guard` 守的是"控制面通过 RPC 传进来的
 *    路径",不是"节点进程能摸到的文件系统范围"。节点自己代码里写死的路径不经过那道闸 ——
 *    同 `ext.*` 那组读 `~/.claude`:面是**节点声明**的,不是入参撑开的。真把 server 装进
 *    沙箱根里反而是错的:那是用户的项目目录,我们没资格往里塞 32MB 的 node_modules。
 */
function nodeLspDir(): string {
  return join(homedir(), '.selena-lsp')
}

/**
 * 进程级单例。
 *
 * 和控制面那个 pool 是**两本账**(§12.3 ③):VM 的内存是 `DEFAULT_PROVISION_VM` 那
 * 8 GiB,不是 mac 的。混成一本会得出「总量没超」但 VM 里其实已经 OOM 的结论。
 */
let pool: LspPool | null = null

function thePool(): LspPool {
  if (!pool) {
    pool = new LspPool({
      onCrash: ({ serverId, root, code }) => {
        // 节点这边没有屏幕,只能记一行。要让用户看见的是**下一次请求**里的 problem ——
        // 那条会跨线回到控制面,和本机档走同一条显示路径。
        console.warn(`[node lsp] ${serverId} @ ${root} 退出,code=${code}`)
        // 它画的那一组红线得收走,理由见 `DocBuffers.clear`:不收的话屏幕上留着一组
        // 再也不会更新的红线,而用户没有任何办法知道它们是陈的。这一步会 bump `rev`,
        // 下一拍轮询就把"清空"这件事带回控制面。
        theDocs().clear({ serverId, root })
      },
      onDiagnostics: (info) => theDocs().publish(info)
    })
  }
  return pool
}

/** 节点退出时收干净。孤儿 server 在 VM 里一样吃内存。 */
export function killNodeLspServers(): void {
  pool?.killAll()
  if (leaseTimer) clearInterval(leaseTimer)
  leaseTimer = null
}

// ── 诊断:攒在这儿等控制面来取(§17.4)─────────────────────────────────────────
//
// `/rpc` 是严格的一问一答,**没有推送通道** —— 这条在 `rpc.ts:314-330` 为 fs 事件论证过
// 并落地了。诊断比 fs 事件更适合这套:它天然就是"每个文件一份最新快照",后来的覆盖先来的,
// 攒在节点侧完全无损。所以照抄 `fs.poll` 那三件东西,一件不少:
//   ① 单调计数器 `rev` —— 控制面每 ~1.2s 问一次「变没变」,天然合并、零风暴;
//   ② **租约** —— 超时没人问就自己停(见 {@link LSP_DIAG_LEASE_MS});
//   ③ 一次没问到**既不**当成"没变化"**也不**当成"变了" —— 那一半在控制面
//      (`lsp/remote-diagnostics.ts`)。
//
// ⚠️ 比 fs 多一笔:**buffer 得先推过去**。fs 是节点自己看自己的磁盘,控制面只负责问;
//    诊断要先把**未保存的内容**送到这台机器上的 server(`lsp.docSync`),否则 server 分析的
//    是磁盘上那份旧的 —— 红线画在错的行,而且不报错。
//
// ⚠️ 这张表按 **root** 分组,不按 projectId。「项目」是控制面的概念,节点这边只有路径
//    (同文件头「开关不存在这儿」那条纪律)。于是 `DocBuffers` 的 `projectId` 这一格在
//    节点侧装的是 **realpath 过的 root**,推回控制面时由控制面翻译回它自己的 projectId。

/**
 * 租约:这么久没人来问,就把这组 buffer 关掉。
 *
 * 和 `node/rpc.ts:123` 的 `WATCH_LEASE_MS` 同一个数、同一个理由:问的人可能**再也不回来**了
 * (窗口关了、隧道断了、控制面重启),而节点这边没有任何办法知道这件事。不设租约的话,
 * server 手上"打开着的文档"只增不减,它会一直替一个已经没人看的文件重新分析。
 */
const LSP_DIAG_LEASE_MS = 30_000

/** 多久扫一次过期租约。比租约短一截就行,精度在这儿不值钱。 */
const LSP_DIAG_SWEEP_MS = 10_000

interface DiagRoot {
  /**
   * 单调递增。控制面拿它和自己手上那个比,一样就什么都不用传。
   *
   * ⚠️ **从 1 起,不从 0 起。** 0 被留给「这个 root 我不认识」(见
   * {@link nodeLspDiagnostics} 的早退)。不留这个哨兵值的话,「节点重启后 rev 回到 0」
   * 和「这个站点本来就一条诊断都没收到过(rev 还是 0)」长得一模一样 —— 控制面那边的
   * 倒退判据 `r.rev < site.rev` 在 `0 < 0` 上不成立,于是**节点已经把 buffer 全丢了,
   * 控制面却不知道要重推**。用户此刻多半没在打字,这个文件的红线从此再也不回来。
   */
  rev: number
  /** 最后一次有人来问的时刻。 */
  askedAt: number
  /**
   * 这个 root 最近一次报过来的开关表。
   *
   * ⚠️ 这**不是**文件头说的"节点存第二份真相"。诊断是异步的:server 几秒后才吐那包东西,
   *    那时候当初那条请求早就回完了,`gateOf` 却还得答得出来。存的是**最近一条请求原话**,
   *    不补默认值、不记忆没提过的 server —— 和那条纪律是一致的。
   *    真正的收口也不在这儿:用户关掉开关时控制面会发 `lsp.dispose`,进程没了,
   *    `liveInstances()` 自然就找不到它。这一格只是多一道便宜的判。
   */
  gates: LspGates
}

const diagRoots = new Map<string, DiagRoot>()
let docs: DocBuffers | null = null
let leaseTimer: ReturnType<typeof setInterval> | null = null

function theDocs(): DocBuffers {
  if (!docs) {
    docs = new DocBuffers({
      pool: thePool(),
      gateOf: (root, serverId) => diagRoots.get(root)?.gates[serverId] ?? 'unset',
      // 节点这侧没有"推"这个动作 —— 下游要隔着一条隧道自己来取。所以这儿只做一件事:
      // 把这个 root 的计数器 +1,让下一拍轮询看得见。包本身留在 `DocBuffers` 里。
      push: (p) => {
        const e = diagRoots.get(p.projectId)
        if (e) e.rev++
      }
    })
  }
  return docs
}

function diagRootFor(root: string): DiagRoot {
  let e = diagRoots.get(root)
  if (!e) {
    e = { rev: 1, askedAt: Date.now(), gates: {} }
    diagRoots.set(root, e)
  }
  return e
}

function startLeaseSweep(): void {
  if (leaseTimer) return
  leaseTimer = setInterval(() => {
    const now = Date.now()
    for (const [root, e] of [...diagRoots]) {
      if (now - e.askedAt < LSP_DIAG_LEASE_MS) continue
      diagRoots.delete(root)
      const n = theDocs().closeGroup(root)
      if (n > 0) console.warn(`[node lsp] ${root} 的诊断租约到期,关掉 ${n} 份 buffer`)
    }
  }, LSP_DIAG_SWEEP_MS)
  // 这个定时器**不该**成为节点退不掉的理由。
  leaseTimer.unref?.()
}

/**
 * 把一份 buffer 的当前内容同步给这台机器上的 server。
 *
 * **一条 op 同时顶 `didOpen` 和 `didChange`**,这是故意的:控制面那三条 IPC 是本机函数
 * 调用,丢一条只可能是我们自己写错了;而这一条要跨一条隧道,**丢包是正常的物理事实**。
 * 分成两条 op 的话,丢掉的那条 open 会让后面每一条 change 都被 `DocBuffers` 安静丢弃 ——
 * 表现是这个文件从此再也没有诊断,一句话都不会说。
 *
 * 所以:先按 `change` 试(便宜,不重新解路径),没这份 buffer 才走 `open`(解路径 + 读
 * 两个 json + 对齐全文)。稳态下每 800ms 一次的那条走的是前一支。
 */
export async function nodeLspDocSync(
  cwdRoot: string,
  a: { root: unknown; path: unknown; text: string; version: number; gates: LspGates; extraIds?: readonly string[] },
  d: NodeLspDeps
): Promise<{ synced: boolean; noSpec?: string } | null> {
  const site = await siteFor(cwdRoot, a.root, a.path, a.gates, d.rootWithin, d.relInRoot, a.extraIds)
  if (!site) return null
  if ('noSpec' in site) {
    // 闸过了,只是这台机器上这个后缀没有条目。**不是失败**,而且要说出口 ——
    // c2-3 那个常驻指示要靠它分清"代码没问题"和"这个文件压根没有语言服务"。
    return { synced: false, noSpec: site.noSpec }
  }

  const e = diagRootFor(site.root)
  e.askedAt = Date.now()
  e.gates = a.gates
  startLeaseSweep()

  const path = String(a.path)
  if (!theDocs().change({ projectId: site.root, path, text: a.text, version: a.version })) {
    theDocs().open({
      projectId: site.root,
      path,
      absPath: site.absPath,
      specs: site.specs,
      text: a.text,
      version: a.version
    })
  }
  return { synced: true }
}

/**
 * 关掉一份 buffer。
 *
 * ⚠️ 闸只走前两道,**不走 `safeResolve`**:这条 op 不碰文件系统,它拿 `path` 当的是
 *    那张表的键(逐字和 `docSync` 送来的那个一致)。再 resolve 一次反而会出错 ——
 *    文件可能已经被删了。
 */
export async function nodeLspDocClose(
  cwdRoot: string,
  a: { root: unknown; path: unknown },
  d: NodeLspDeps
): Promise<{ closed: boolean } | null> {
  const rootRaw = d.rootWithin(cwdRoot, a.root)
  const rel = d.relInRoot(a.path)
  if (!rootRaw || rel === null) return null
  theDocs().close({ projectId: realDir(rootRaw), path: String(a.path) })
  return { closed: true }
}

/**
 * 轮询:「变了没有」。
 *
 * `since` 和当前 `rev` 一样 ⇒ 回 `items: null`,**一个诊断都不传**。这就是照抄 `fs.poll`
 * 的那条「天然合并、零风暴」:稳态下每 1.2s 一趟空包。
 *
 * 变了就回**全量快照**(理由见 `DocBuffers.snapshot`:轮询这条路会丢拍,增量丢一拍就
 * 永远对不齐)。
 *
 * ⚠️ 这条 op **同时是租约的续期动作**。所以它不能有任何"没变化就早退、不续期"的捷径 ——
 *    稳态恰恰是"一直没变化",那条捷径会让租约在用户盯着一个没错的文件时到期。
 */
export async function nodeLspDiagnostics(
  cwdRoot: string,
  a: { root: unknown; since?: number },
  rootWithin: (cwdRoot: string, v: unknown) => string | null
): Promise<{ rev: number; items: Array<{ path: string; serverId: string; items: LspDiagnostic[] }> | null } | null> {
  const rootRaw = rootWithin(cwdRoot, a.root)
  if (!rootRaw) return null
  const root = realDir(rootRaw)
  const e = diagRoots.get(root)
  // 这个 root 上还没同步过任何 buffer。**不建条目** —— 建了就等于让一条只读的轮询
  // 把一个空租约种进表里,而那张表的全部意义是"有人正在看这些文件"。
  //
  // ⚠️ `rev: 0` 是**哨兵**,不是"第 0 版":真实的 rev 从 1 起(见 {@link DiagRoot.rev})。
  //    控制面收到 0 就知道「这台机器手上没有我的 buffer 了」,该整组重推。进程重启和
  //    租约到期都从这条早退出去,两种都认得出来。
  if (!e) return { rev: 0, items: null }
  e.askedAt = Date.now()
  if (a.since === e.rev) return { rev: e.rev, items: null }
  return { rev: e.rev, items: theDocs().snapshot(root) }
}

/** 控制面报来的「这个项目的开关此刻是什么样」。见文件头那段 ⚠️。 */
export type LspGates = Record<string, 'on' | 'off'>

/**
 * {@link siteFor} 的三种结局。
 *
 * ⚠️ **不能退回 `AskSite | null`。** 那是 2026-10-22 的探针抓到的一个真缺口:
 *    「越界」「形状不对」「这个后缀没有条目」三件事原来全回 `null`,在 `rpc.ts` 那头
 *    被折成同一句 `bad('路径越界、形状不对,或这个后缀没有语言服务条目')`。后果是
 *    在 VM 项目里打开一个 `.f90` 按 ⌥. ,屏幕上说的是**「引擎拒绝了这趟请求」** ——
 *    而同一个文件在本机项目里说的是「`.f90` 还没有配语言服务」。
 *
 *    同一件事在两台机器上两句话,而且远程那句是错的:它指着"请求有问题 / 路径越界",
 *    用户会去查隧道、查路径,真相只是这台机器上没配这个语言。
 *
 *    `no-spec` 这条 problem **本来就能过线**(`remote-fs.ts` 的 `lspProblem` 认它),
 *    缺的只是节点这头愿意分开说。
 */
type SiteResult = AskSite | { noSpec: string } | null

/** `.f90` 这半截。和 `lsp-ipc.ts` 本机那支**一字不差**(含"没有点就给全路径"那个兜底)
 *  —— 两头拼出不一样的 `ext`,屏幕上就是同一个文件两句话。 */
function extOf(absPath: string): string {
  const i = absPath.lastIndexOf('.')
  return i >= 0 ? absPath.slice(i) : absPath
}

/**
 * 四条请求共用的前置:闸 + 条目表 + 构造 `AskSite`。
 *
 * `null` = 闸没过(越界 / 形状不对)——这一种**才是** `bad(...)`。
 * `{ noSpec }` = 闸过了,只是这台机器上这个后缀没有条目 —— 这是一个**正常回包**,
 * 带一条 `no-spec` problem,不是一次失败的请求。
 */
async function siteFor(
  cwdRoot: string,
  rawRoot: unknown,
  rawPath: unknown,
  gates: LspGates,
  rootWithin: (cwdRoot: string, v: unknown) => string | null,
  relInRoot: (v: unknown) => string | null,
  extraIds: readonly string[] = []
): Promise<SiteResult> {
  const rootRaw = rootWithin(cwdRoot, rawRoot)
  const rel = relInRoot(rawPath)
  if (!rootRaw || rel === null) return null

  const root = realDir(rootRaw)
  // ⚠️ 第三道闸,见文件头 ①。`relInRoot` 只挡绝对路径,`..` 要靠这一道:resolve 之后
  //    重判一次前缀。少了它,`findRoot` / `resolveCommand` / `pool.acquire` 全在沙箱外跑。
  //
  // `mustExist` 取 **false** 是有意的(和 `fs` 的写路径同一档):true 会顺带要求"这个文件
  // 此刻在那台机器上存在",于是远程项目里一个**还没落盘**的 buffer 按 ⌥. 会被拒,而本机档
  // (`lsp-ipc.ts` 的 `absFor`)照问不误 —— 那就是"同一个项目在 VM 里结果不一样"。
  // 这道闸要管的是越界,不是存在性。false 这一支仍然会 realpath **最近的存在祖先**,
  // 目录软链指到根外一样挡得住。
  const absPath = safeResolve(rel, false, root)
  if (absPath === null) return null
  const userDataDir = nodeLspDir()
  const { specs } = await specsFor(root, userDataDir, extraIds)
  const matched = specsForFile(specs, absPath)
  // ⚠️ 这儿**到得了**正是 P4 刻意保住的东西:`builtinSpecs()` 没把 known.ts 那 41 条
  //    全并进来,就是为了让「这个后缀还没配语言服务」说得出口(§3.6)。节点这头折成
  //    `bad(...)` 的话,那番苦心在 VM 那一档上等于没有。
  if (matched.length === 0) return { noSpec: extOf(absPath) }

  return {
    root,
    absPath,
    specs: matched,
    userDataDir,
    pool: thePool(),
    // ⚠️ 缺席 = `'unset'`,见文件头。按 `'on'` 办的话,用户还没答应就在 VM 里起进程了。
    gateOf: (serverId) => gates[serverId] ?? 'unset'
  }
}

/** 入站一律 UNTRUSTED(rpc.ts 顶注第 1 条):形状不对就当没有,**不补默认值**。 */
export function coerceGates(v: unknown): LspGates {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  const out: LspGates = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val === 'on' || val === 'off') out[k] = val
  }
  return out
}

/**
 * 控制面报来的「用户加过哪些语言」—— 一串 **id**(§3.2 扩容)。
 *
 * ⚠️ 这串东西**不是命令,也不会变成命令**。它只是 `lsp/known.ts` 那张**编译进这个
 *    节点程序**的表的键:`specsFor` 拿它去 `knownById()` 查,查不到就安静跳过。
 *    所以这里只要确认"是一串字符串"就够了 —— 一个被篡改的控制面最多只能让节点
 *    多认几条**它自己表里本来就有**的条目,碰不到 argv。
 *
 * ⚠️ 这也是为什么不能顺手改成收 spec。收 spec 的那一刻,这个函数就得去校验
 *    `command.argv`,而那是校验不了的 —— 任何一条 argv 都"形状正确"。
 */
export function coerceExtraIds(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === 'string' && x !== '')
}

/**
 * 四条请求的入口。`deps` 收的是 rpc.ts 里那两道闸 —— 传进来而不是 import,
 * 是为了让这个文件在单测里不必拖起整个 `root-guard`(它认的是进程的 cwdRoot)。
 */
export interface NodeLspDeps {
  rootWithin: (cwdRoot: string, v: unknown) => string | null
  relInRoot: (v: unknown) => string | null
}

export interface NodeLspPositionArgs {
  root: unknown
  path: unknown
  line: number
  column: number
  text: string
  gates: LspGates
  includeDeclaration?: boolean
  /** 控制面那边「加过哪些语言」的 id(§3.2 扩容)。见 {@link coerceExtraIds}。 */
  extraIds?: readonly string[]
}

export async function nodeDefinition(
  cwdRoot: string,
  a: NodeLspPositionArgs,
  d: NodeLspDeps
): Promise<LspDefinitionResult | null> {
  const site = await siteFor(cwdRoot, a.root, a.path, a.gates, d.rootWithin, d.relInRoot, a.extraIds)
  if (!site) return null
  if ('noSpec' in site) return { locations: [], asked: [], problems: [{ kind: 'no-spec', ext: site.noSpec }] }
  return askDefinition(site, { path: String(a.path), line: a.line, column: a.column, text: a.text })
}

export async function nodeReferences(
  cwdRoot: string,
  a: NodeLspPositionArgs,
  d: NodeLspDeps
): Promise<LspReferencesResult | null> {
  const site = await siteFor(cwdRoot, a.root, a.path, a.gates, d.rootWithin, d.relInRoot, a.extraIds)
  if (!site) return null
  if ('noSpec' in site) return { references: [], asked: [], problems: [{ kind: 'no-spec', ext: site.noSpec }] }
  return askReferences(site, {
    path: String(a.path),
    line: a.line,
    column: a.column,
    text: a.text,
    ...(a.includeDeclaration === undefined ? {} : { includeDeclaration: a.includeDeclaration })
  })
}

export async function nodeSymbols(
  cwdRoot: string,
  a: { root: unknown; path: unknown; text: string; gates: LspGates; extraIds?: readonly string[] },
  d: NodeLspDeps
): Promise<LspSymbolsResult | null> {
  const site = await siteFor(cwdRoot, a.root, a.path, a.gates, d.rootWithin, d.relInRoot, a.extraIds)
  if (!site) return null
  if ('noSpec' in site) return { symbols: [], asked: [], problems: [{ kind: 'no-spec', ext: site.noSpec }] }
  return askSymbols(site, { text: a.text })
}

export async function nodeHover(
  cwdRoot: string,
  a: NodeLspPositionArgs,
  d: NodeLspDeps
): Promise<LspHoverResult | null> {
  const site = await siteFor(cwdRoot, a.root, a.path, a.gates, d.rootWithin, d.relInRoot, a.extraIds)
  if (!site) return null
  if ('noSpec' in site) return { hovers: [], asked: [], problems: [{ kind: 'no-spec', ext: site.noSpec }] }
  return askHover(site, { path: String(a.path), line: a.line, column: a.column, text: a.text })
}

export async function nodePrepareRename(
  cwdRoot: string,
  a: NodeLspPositionArgs,
  d: NodeLspDeps
): Promise<LspPrepareRenameResult | null> {
  const site = await siteFor(cwdRoot, a.root, a.path, a.gates, d.rootWithin, d.relInRoot, a.extraIds)
  if (!site) return null
  if ('noSpec' in site) {
    return { range: null, placeholder: null, canRename: true, by: null, asked: [], problems: [{ kind: 'no-spec', ext: site.noSpec }] }
  }
  return askPrepareRename(site, { path: String(a.path), line: a.line, column: a.column, text: a.text })
}

/**
 * 改名。**这条 op 仍然一个字节都不写** —— 它回的是一份改动清单,落盘在控制面那侧
 * (`lsp-ipc.ts` 的 `applyRename` → `fs.write`,走已有的那条 fs 通道和它的 `expectMtime`)。
 *
 * ⚠️ 刻意**不**在节点这儿落盘,哪怕文件就在这台机器上、少一趟 RPC。两个理由:
 *   ① 开着的文件要走编辑器的 `executeEdits`(留在脏 buffer 里,⌘Z 能撤),而
 *      「哪些文件此刻开着」只有渲染层知道。节点先把磁盘写了,那几份就被覆盖了 ——
 *      偏移量还是按脏 buffer 算的,改的是错的位置,**不报错**。
 *   ② 写文件这件事在这个仓库里只有一条路(`fs.write` + `expectMtime` 冲突检测)。
 *      在这儿开第二条,等于让"她改了同一个文件"这种冲突有一半的时候检测不到。
 */
export async function nodeRename(
  cwdRoot: string,
  a: NodeLspPositionArgs & { newName: string },
  d: NodeLspDeps
): Promise<LspRenameResult | null> {
  const site = await siteFor(cwdRoot, a.root, a.path, a.gates, d.rootWithin, d.relInRoot, a.extraIds)
  if (!site) return null
  if ('noSpec' in site) {
    return {
      edits: [],
      by: null,
      refusedFileOps: 0,
      refusedOutside: 0,
      asked: [],
      problems: [{ kind: 'no-spec', ext: site.noSpec }]
    }
  }
  return askRename(site, {
    path: String(a.path),
    line: a.line,
    column: a.column,
    text: a.text,
    newName: a.newName
  })
}

// ── 设置页那张表 / 收进程 ───────────────────────────────────────────────────────

/**
 * 这台机器上「有哪些条目、各自找没找到可执行文件、跑着几个」。
 *
 * ⚠️ 只回**这台机器上的事实**。开关那几档(`globalEnabled` / `projectEnabled` /
 *    每个 server 的 `enabled`)由控制面自己填 —— 它们是控制面的真相,节点照着用的,
 *    回传一份等于让同一件事有两个出处。
 */
export async function nodeLspStatus(
  cwdRoot: string,
  rawRoot: unknown,
  rootWithin: (cwdRoot: string, v: unknown) => string | null,
  extraIds: readonly string[] = []
): Promise<{
  servers: { spec: unknown; resolvedPath: string | null; resolvedFrom?: string; running: unknown }[]
  configErrors: string[]
  totalRss: number
  lspDir: string
  platform: LspPlatform | null
  toolchains: LspToolchain[]
  runtimes: Partial<Record<LspRuntime, string>>
  runtimeProblems: Partial<Record<LspRuntime, LspRuntimeTrouble>>
} | null> {
  const rootRaw = rootWithin(cwdRoot, rawRoot)
  if (!rootRaw) return null
  const root = realDir(rootRaw)
  const userDataDir = nodeLspDir()
  const { specs, errors } = await specsFor(root, userDataDir, extraIds)
  const p = thePool()
  await p.sample()

  const { resolveCommand } = await import('../../lsp/catalog')
  const servers = await Promise.all(
    specs.map(async (spec) => {
      const resolved = await resolveCommand(spec, { userDataDir, root })
      return {
        spec,
        resolvedPath: resolved?.argv[0] ?? null,
        ...(resolved ? { resolvedFrom: resolved.from } : {}),
        running: p.snapshot(spec.id)
      }
    })
  )
  // ⚠️ 下面这两格必须是**节点自己**算的。控制面是 mac、节点是 linux VM 是常态:
  //    · platform —— 拿控制面那台的去查产物,会给用户画出一个「可以装」的按钮,
  //      点下去下一个跑不了的包。
  //    · toolchains —— 同一条规则。我的 mac 上有 cargo,不代表那台 VM 上有 rust。
  //    · runtimes —— 同上,而且这一格连**版本**都是那台机器的事实(P5-d):
  //      我这台的 JDK 21 不能替那台只有 JDK 8 的 VM 回答"装得了 kotlin"。
  const runtimes = await probeRuntimes()
  return {
    servers,
    configErrors: errors,
    totalRss: p.totalRss(),
    lspDir: userDataDir,
    platform: thisPlatform(),
    toolchains: await probeToolchains(),
    //      · runtimeProblems —— 同理,而且这一格**只过枚举码**:`detail` 里那个
    //        坏掉的目录路径是这台机器的内部路径,控制面那头的 coerce 会丢掉它。
    runtimes: runtimes.versions,
    runtimeProblems: runtimes.problems
  }
}

// ── 安装(§4 + §12.3 ①)────────────────────────────────────────────────────────

/**
 * 这台机器上正在装 / 刚装完的那些任务。
 *
 * ⚠️ **为什么要存一份状态,而不是让 `lsp.install` 一直阻塞到装完。**
 *    `/rpc` 是严格的一问一答,没有推送通道(`entry.ts` 收完整个 body 才回一次包)。
 *    实测 npm 装 `typescript-language-server + typescript` 要 ~21s,慢网络上可以是几分钟。
 *    一条阻塞 RPC 在那段时间里:① 控制面只能干等,屏幕上什么都说不出来;
 *    ② 任何一次超时/隧道抖动都会让控制面以为"失败了",而 npm 其实还在 VM 里好好跑着,
 *    于是用户再点一次 —— 两个 `npm i --prefix` 并发写同一个 `node_modules`,产物随机损坏。
 *    所以拆成「起」+「轮询」两条 op。
 *
 * ⚠️ 进程重启这张表就空了。那不是 bug:节点重启意味着 npm 子进程也没了,
 *    「正在装」这个事实本身就不成立了。控制面读到 null 时说的是
 *    「节点重启了,这次安装的下落不明 —— 再点一次」,不是「失败了」。
 */
const installs = new Map<string, LspInstallState>()

const RUNNING: LspInstallState['phase'][] = ['preparing', 'installing', 'linking']

/**
 * 起一次安装。**立刻回**当前状态,真正的 npm 在后台跑。
 *
 * ⚠️ 控制面报的是 `serverId`,**不是包名、不是 URL、更不是 argv**(文件头 ③)。
 *    条目由节点自己查 catalog 合并出来 —— 开了包名这个口,一条 RPC 就能让 VM 去
 *    npm registry 上装任意东西并落进 `~/.selena-lsp`,而鉴权只有一个 Bearer 令牌。
 */
export async function nodeLspInstall(
  cwdRoot: string,
  rawRoot: unknown,
  rawServerId: unknown,
  rootWithin: (cwdRoot: string, v: unknown) => string | null,
  extraIds: readonly string[] = []
): Promise<LspInstallState | null> {
  const rootRaw = rootWithin(cwdRoot, rawRoot)
  if (!rootRaw || typeof rawServerId !== 'string' || !rawServerId) return null

  const root = realDir(rootRaw)
  const userDataDir = nodeLspDir()
  // ⚠️ 要 `root` 就是为了这一句:条目是**四层合并**的(内置 + 挑出来的 + 用户层 +
  //    项目层),设置页上那一行画的就是合并后的样子。拿内置表顶替的话,用户在
  //    `.selena/lsp.json` 里自己加的、或者在设置页挑的 server 在表上有、
  //    点安装却说"没有这条条目"。
  const { specs } = await specsFor(root, userDataDir, extraIds)
  const spec = specs.find((s) => s.id === rawServerId)
  if (!spec) {
    return { serverId: rawServerId, phase: 'failed', error: `这台机器上没有叫「${rawServerId}」的条目` }
  }

  const cur = installs.get(spec.id)
  // 已经在装了就**跟着这一次**,不另起一个。见 `installs` 的注释:并发写同一个
  // node_modules 的产物是随机损坏的,而两边的退出码都可能是 0。
  if (cur && RUNNING.includes(cur.phase)) return cur

  const start: LspInstallState = { serverId: spec.id, phase: 'preparing' }
  installs.set(spec.id, start)

  void installServer(spec, {
    userDataDir,
    // ⚠️ **终态不从这儿记。** `installServer` 的 `onProgress` 也会发 done/failed,但那一拍
    //    还没带上 `resolvedPath` / `error`(它们在 outcome 里)。照单全收的话,轮询恰好
    //    落在这两拍之间就会读到一个「done 但没有路径」的状态 —— 控制面会把它报成
    //    "装好了",而界面上那一行还写着「没装」。终态只认下面 `.then` 里的 outcome。
    onProgress: (p) => {
      if (RUNNING.includes(p.phase)) installs.set(p.serverId, { ...p })
    }
  })
    .then((out) => {
      installs.set(
        spec.id,
        out.ok
          ? { serverId: spec.id, phase: 'done', ...(out.resolvedPath ? { resolvedPath: out.resolvedPath } : {}) }
          : { serverId: spec.id, phase: 'failed', ...(out.error ? { error: out.error } : {}) }
      )
    })
    .catch((e: unknown) => {
      // installServer 自己把所有已知失败都变成了 outcome,走到这儿说明是没预料到的异常。
      // 吞掉它会让状态永远停在 'installing',轮询转圈转到天荒地老。
      installs.set(spec.id, { serverId: spec.id, phase: 'failed', error: `安装过程异常:${String(e)}` })
    })

  return start
}

/** 轮询。null = 这台机器上没有这个任务的记录(节点重启过,或者压根没起过)。 */
export function nodeLspInstallStatus(rawServerId: unknown): LspInstallState | null {
  if (typeof rawServerId !== 'string') return null
  return installs.get(rawServerId) ?? null
}

/**
 * 收进程。`serverId` 给了就只收那一个(用户在设置里关掉它),没给就全收
 * (关了项目总开关 / 关了全局)。
 *
 * ⚠️ 必须**立刻**收,不能等下一次请求 —— 用户关掉开关恰恰是为了那几百 MB,
 *    而 VM 的内存只有 8 GiB(§12.3 ③),比 mac 上更紧。
 */
export async function nodeLspDispose(serverId?: string): Promise<void> {
  if (!pool) return
  // ⚠️ 收进程的同时要把它画的那一组红线收走(`DocBuffers.clear` 的注释写了为什么是
  //    "推一包空的"而不是"什么都不做")。这一步 bump 了 `rev`,下一拍轮询就把清空带回去。
  //    漏掉它的表现是:用户在设置页关掉 eslint,VM 项目里 eslint 的红线**永远留在屏幕上**,
  //    因为再也没有人会为那个 server 推下一包。
  docs?.clear(serverId ? { serverId } : {})
  if (!serverId) {
    await pool.disposeAll()
    return
  }
  for (const inst of pool.snapshot(serverId)) await pool.dispose(serverId, inst.root)
}
