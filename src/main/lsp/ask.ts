// ─────────────────────────────────────────────────────────────────────────────
// 「问 server」这件事本身 —— 控制面和执行节点**跑的是这同一份**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §3.4 / §12。
//
// ## 为什么要有这个文件(2026-10-21 从 lsp-ipc.ts 里抽出来的)
//
// VM 项目的 LSP 走的是「节点里起 server + 控制面只传消息」(§12.1)。那就有了第二个
// 调用现场 —— 而 `harness/node/rpc.ts` 顶注第 3 条是一条硬纪律:
//
//   > 干活的是 fs-core.ts / git-sequencer.ts —— 和控制面本机跑的**同一份代码**。
//   > 这里一行业务逻辑都不许有,写了就是第二份实现,而两份分叉的表现是「同一个项目
//   > 电脑上看到的树和 VM 里的不一样」,且没有任何报错。
//
// LSP 这边两份分叉会长成什么样,具体到可以点名:本机档按 `(path,line,column)` 去重、
// VM 档忘了去重 ⇒ **同一个项目在 VM 里按 ⌥. 会看到两条一模一样的候选**;本机档
// 符号表**刻意不去重**、VM 档照着跳定义抄了去重 ⇒ **VM 里的大纲少一半**。
// 两种都不报错,只能靠有人恰好发现。
//
// 所以这一层收的全是**已经算好的事实**(root、绝对路径、匹配到的条目、授权结果),
// 它自己不去查任何「这台机器上的设置」—— 那些东西两边本来就不一样:
//
// | | 控制面(lsp-ipc.ts) | 节点(harness/node/lsp.ts) |
// |---|---|---|
// | 项目根打哪儿来 | 项目注册表 | 控制面报来的 `root`,过 `rootWithin` 闸 |
// | 谁有资格被问 | 读项目设置的三档开关(§9) | 控制面报来的 serverId 白名单 |
// | `userDataDir` | `app.getPath('userData')` | 节点自己的 `~/.selena-lsp` |
//
// ⚠️ 换句话说:**这个文件里不许出现 `electron`、`projects.ts`、`settings.ts`。**
//    出现了就说明某件"两边不一样的事"漏进来了,而它在另一边一定是错的。

import { isAbsolute, join, relative, resolve, sep } from 'path'
import { readFileSync, realpathSync, statSync } from 'fs'
import type {
  LspDefinitionResult,
  LspHoverResult,
  LspLocation,
  LspPositionRequest,
  LspPrepareRenameResult,
  LspProblem,
  LspReference,
  LspReferencesResult,
  LspRenameResult,
  LspServerSpec,
  LspSymbol,
  LspSymbolsResult,
  LspTextEdit
} from '../../shared/lsp'
import { builtinSpecs, findRoot, hasMarker, languageIdFor, loadSpecFile, mergeSpecs, resolveCommand } from './catalog'
import { knownById } from './known'
import type { LspPool } from './pool'
import { LspDeadError, LspStartError, type ClientPrepareRename, type LspClient } from './client'
import { LspTimeoutError } from './protocol'

// ── 条目:内置 + 用户层 + 项目层(§3.2) ─────────────────────────────────────────

/**
 * 合并后的条目表 —— 现在是**四层**:内置 → 挑出来的(`added`)→ 用户层 → 项目层。
 *
 * 每次请求都重读两个 json 是**刻意的**:它们加起来不到几 KB,而缓存的代价是
 * "改了 `.selena/lsp.json` 要重启 Selena 才生效" —— 对一个正在调 server 配置的人来说,
 * 那是最难受的那种延迟。真成了热点再加缓存,现在没有任何证据说它是。
 *
 * ⚠️ `userDataDir` 是**入参**不是现场取的 —— 节点那边压根没有 electron 的 userData
 *    (它用自己的 `~/.selena-lsp`)。这正是这个文件开头说的"两边不一样的事"之一。
 *
 * ⚠️ 「挑出来的」排在用户层**前面**(= 会被用户层盖掉),这是有意的:用户在
 *    `servers.json` 里按同一个 id 手写一条,意思就是「我知道你给的那条,但我要我自己
 *    这条」—— 反过来排的话,他改完发现没生效,而界面上一个字都不会解释为什么。
 */
export async function specsFor(
  projectDir: string,
  userDataDir: string,
  /**
   * 额外要并进来的条目 id(来自 `known.ts` 那张表)。
   *
   * ⚠️ 这个参数**只为远程项目存在**:控制面那边「加过哪些语言」记在宿主的
   *    `userData/lsp/servers.json` 里,而节点读的是自己的 `~/.selena-lsp/lsp/servers.json`
   *    —— 它看不见那份。所以控制面要把那串 id 报过来。
   *
   * ⚠️ **过线的只能是 id。** 别为了省一次查表就把整条 spec 发过来:`command.argv`
   *    一旦由控制面说了算,节点就是一个任意命令执行端点,而鉴权只有一个 Bearer 令牌。
   *    这和 `lsp.install` 只报 `serverId` 是同一条红线(§12.5)。
   */
  extraIds: readonly string[] = []
): Promise<{ specs: LspServerSpec[]; errors: string[] }> {
  const userFile = join(userDataDir, 'lsp', 'servers.json')
  const projectFile = join(projectDir, '.selena', 'lsp.json')
  const [user, proj] = await Promise.all([loadSpecFile(userFile), loadSpecFile(projectFile)])
  const added = knownById([...user.added, ...proj.added, ...extraIds])
  return {
    specs: mergeSpecs([builtinSpecs(), added, user.specs, proj.specs]),
    errors: [...user.errors, ...proj.errors]
  }
}

// ── 路径 ────────────────────────────────────────────────────────────────────────

/**
 * 项目目录的 realpath。
 *
 * ⚠️ 必须解符号链接。commit 60e5b8a6 已经为这一类 bug 在三个地方(notes / 项目创建 /
 *    校验)各打过一次补丁:项目目录本身是个软链时,`relative(projectDir, target)` 算出来
 *    是一串 `../../..`,于是**项目里的文件会被判成"在项目外"** —— 跳转会被标成够不到,
 *    而它明明就在项目里。
 */
export function realDir(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

/** `abs` 在不在 `root` 之内(含等于)。拼 `sep` 是为了 `/a/bc` 不被判成在 `/a/b` 里。 */
export function within(root: string, abs: string): boolean {
  if (abs === root) return true
  return abs.startsWith(root.endsWith(sep) ? root : root + sep)
}

/**
 * 把一个绝对路径变成 `LspLocation` 的 `path` + `outside`。
 *
 * 项目内 → 项目相对路径(下游 `openFileMentionAt` 吃的就是这个);
 * 项目外 → **绝对路径 + `outside: true`**。不是丢掉 —— 丢掉就成了「跳不过去,也不知道
 * 为什么」,正是 §11 要消灭的那种失效。跳进 node_modules 或 SDK 头文件是最常见的情况,
 * 用户至少该看见"它在哪儿、为什么这儿够不到"。
 *
 * ⚠️ 远程项目上这一步**必须在节点侧算完**(§12.5 ③):server 回的是**节点上的**绝对
 *    路径,跨线之后控制面连解析的依据都没有。所以跨线的只能是已经相对化过的
 *    `LspLocation`,而不是原始 uri。
 */
export function toLocation(
  absPath: string,
  root: string,
  line: number,
  column: number,
  serverId: string
): LspLocation {
  const real = (() => {
    try {
      return realpathSync(absPath)
    } catch {
      return absPath
    }
  })()
  if (within(root, real)) {
    return { path: relative(root, real) || '.', line, column, serverId }
  }
  return { path: real, line, column, serverId, outside: true }
}

// ── 「决定问谁」—— 四个请求共用的那一段 ─────────────────────────────────────────

/**
 * 一个 server 被问到时手里有的东西。
 *
 * `root` 和 `serverRoot` **不是同一个**:前者是项目根(路径折回相对路径用的坐标原点),
 * 后者是这个 server 实例的 rootUri(`findRoot` 从当前文件往上找 marker 找出来的,
 * monorepo 里可能在项目根的某个子目录)。拿错一个的表现是路径算歪,而不是报错。
 */
export interface AskContext {
  spec: LspServerSpec
  /** 这次要问的文件,绝对路径(已解符号链接)。 */
  absPath: string
  /** 项目根。 */
  root: string
  /** 这个 server 实例的 rootUri 对应的目录。 */
  serverRoot: string
  languageId: string
}

/**
 * 「在哪台机器上、拿哪些条目去问」—— 调用方算好了交进来的事实。
 *
 * 这里每一个字段在控制面和节点上的**来路都不同**(见文件头那张表),但到了这一层
 * 已经是同一种东西了。这正是两边能共用同一份实现的原因。
 */
export interface AskSite {
  /** 项目根,**已解符号链接**(调用方负责,这里不再解一次)。 */
  root: string
  /** 这次要问的文件,绝对路径。相对路径由调用方按 `root` 折算好。 */
  absPath: string
  /** 已经按后缀匹配过的条目,顺序即 catalog 顺序(去重时"保留第一个"靠的就是它)。 */
  specs: LspServerSpec[]
  /** `resolveCommand` 找可执行文件时的用户层目录。 */
  userDataDir: string
  pool: LspPool
  /**
   * 这个 server 此刻有没有被授权(§9 的三档)。
   *
   * 控制面读的是项目设置;节点读的是**控制面报来的白名单** —— 节点自己不存开关,
   * 存了就是第二处真相,而用户只在一个地方改它。
   */
  gateOf: (serverId: string) => 'on' | 'off' | 'unset'
}

/** {@link askServers} 的产物。 */
export interface AskOutcome<T> {
  items: T[]
  asked: string[]
  /**
   * **真正跑完了 `run`** 的那些 server。
   *
   * ⚠️ 和 `asked` 不是一回事:`asked` 里还有"问到了,但它不做这件事"(`supports` 为 false)
   *    的。两者分开是 `firstOnly` 那一档的前提 —— 「第一个**答上来**的」不能把
   *    "起来了但没有这个能力位"算成答上来了,算进去的话 ⌥⇧R 会停在一个根本不会改名的
   *    server 上,然后回一份空清单,屏幕上说「这儿没有可改的」。
   */
  answered: string[]
  problems: LspProblem[]
}

/**
 * 「决定问谁 → 同时问 → 各自失败」—— `definition` / `references` / `documentSymbol` /
 * `hover` **四条路共用这一段**。
 *
 * ⚠️ **抽出来不是为了省行数,是为了不让四条路各自漂移。** 这段里有授权判断、root 判据、
 *    发现链 —— 抄第二遍的那一刻就开始分叉了,而分叉的表现是**某个请求的开关不生效**:
 *    用户在设置里关掉了一个 server,⌥. 确实不跑了,鼠标悬停却还在偷偷起进程。
 *    那种 bug 没有任何报错,只能靠有人恰好发现。
 *
 * ⚠️ 调用方那一侧还有几道闸排在这个函数**前面**(全局开关 → 有没有项目 → 项目开关 →
 *    本机还是远程 → 这个后缀有没有条目),顺序**有意义,别重排**,见 `lsp-ipc.ts`。
 */
export async function askServers<T>(
  site: AskSite,
  handlers: {
    /** 这个 server 做不做这件事。false ⇒ 记进 `asked` 但不发请求。 */
    supports: (c: LspClient) => boolean
    run: (c: LspClient, ctx: AskContext) => Promise<T[]>
    /**
     * true = gate 为 `unset`(这个项目还没对这个 server 表过态)时**什么都不说**。
     *
     * 只有 hover 用它。理由在 `shared/lsp.ts` 的 `LspHoverResult` 注释里:hover 是
     * 鼠标划过就触发的,照常回 `needs-opt-in` 的话,鼠标随便扫过一片代码就弹十几张
     * 「要不要开 Swift」。开 server 要由 ⌥. 或设置页那条**明确的**路来开。
     */
    silentOptIn?: boolean
    /**
     * `supports` 为 false 时记一条什么 problem。不给就**什么都不说**(definition /
     * references / documentSymbol / hover 四条都不给)。
     *
     * ⚠️ 记下来的这些**只在一个 server 都没答上来时才带出去**(见下面收尾那一段)。
     *    不这么做的话:一个文件被 tsserver + eslint 同时认领,eslint 不做改名,
     *    每次按 ⌥⇧R 都会在改名成功的同时多一句「eslint 不提供改名」—— 一句**正确但
     *    没用**的话,而它会把真正要紧的那句(改了几个文件)挤下去。
     */
    unsupported?: (spec: LspServerSpec) => LspProblem
    /**
     * **只要第一个答上来的那个**,不是「全问一遍再合并」。
     *
     * ⚠️ 这是 §3.4「问所有人、合并去重」的**明文例外**,而且只有改名用它。理由不是
     *    省时间,是正确性:两个 server 各回一份 `WorkspaceEdit`,两份都落盘 =
     *    同一处被改两遍,而第二遍的偏移量是按改之前算的 —— 文件就坏了,**两边都不报错**。
     *    整段理由在 `shared/lsp.ts` 改名那一节的 ①。
     *
     * 代价明写:这一档是**串行**的(要知道上一个答没答上才知道还问不问下一个),
     * 三个 server 都起不来的最坏情况要等三次握手超时。接受它,因为并发问完再丢掉
     * 多余的那几份,等于白起几个几百 MB 的进程去算一份注定不用的答案。
     */
    firstOnly?: boolean
  }
): Promise<AskOutcome<T>> {
  /** 一个 server 的全程。**不抛** —— 失败也是一行结果(§3.4 的"错误要隔离")。 */
  const askOne = async (
    spec: LspServerSpec
  ): Promise<{
    items: T[]
    problems: LspProblem[]
    asked?: string
    answered?: string
    /** `handlers.unsupported` 记的那一条。**单独一格**,见下面收尾那段的 ⚠️。 */
    unsupported?: LspProblem
    /** 「这个 root 下没有编译数据库」。同样**单独一格**,理由见下面收尾那段。 */
    degraded?: LspProblem
  }> => {
    const gate = site.gateOf(spec.id)
    if (gate === 'off') return { items: [], problems: [{ kind: 'disabled', serverId: spec.id }] }
    if (gate === 'unset') {
      // §9「默认全关 + 就地开」:不偷偷起进程,也不静默不跳 —— 回一条让渲染层
      // 当场问「这个项目的 <name> 要不要开」。问得**具体**,见那条 problem 的注释。
      // hover 那条路例外(`silentOptIn`),理由在上面那个字段的注释里。
      return handlers.silentOptIn
        ? { items: [], problems: [] }
        : { items: [], problems: [{ kind: 'needs-opt-in', serverId: spec.id, serverName: spec.name }] }
    }

    const serverRoot = await findRoot(spec, site.absPath, site.root)
    if (!serverRoot) {
      // 生成式项目(xcodegen / CMake / Bazel)上标准 marker 会整个落空(§5.1 实测:
      // 本仓的 Swift 是 0 个)。这不是 bug,是这类项目的常态 —— 要说出 marker 找过哪些,
      // 否则用户没法知道该在 `.selena/lsp.json` 里补什么。
      return { items: [], problems: [{ kind: 'no-root', serverId: spec.id, tried: spec.rootMarkers }] }
    }

    // 第二道关(P1-b,§5.1)。**判在这儿、报在收尾**:这会儿还不知道这次问出没问出
    // 结果,而这句话只有在"一条都没有"时才该说(理由在下面收尾那段)。
    const degraded = missingCompileDb(spec, serverRoot)

    const resolved = await resolveCommand(spec, { userDataDir: site.userDataDir, root: serverRoot })
    if (!resolved) {
      return {
        items: [],
        problems: [
          {
            kind: 'not-installed',
            serverId: spec.id,
            serverName: spec.name,
            ...(spec.install ? { install: spec.install } : {})
          }
        ]
      }
    }

    const languageId = languageIdFor(spec, site.absPath) ?? spec.languages[0] ?? 'plaintext'
    try {
      const client = await site.pool.acquire(spec, serverRoot, resolved.argv)
      // 能力位是 false 的 server 发了也是静默空结果 —— 那种空结果会被读成
      //「这里没有定义」,而真相是"这个 server 压根不做这件事"。
      // ⚠️ acquire 在 supports 之前**不是顺序写反了**:capability 是 initialize 握手的
      // 回包带回来的,不先把进程起起来就无从问起。代价是「后缀匹配 + 用户开了这个
      // server + 它恰好没这个能力位」这个交集会白起一次进程;三道闸(全局/项目/
      // per-server gate)都在 acquire 之前,所以不会起一个用户没授权的 server。
      if (!handlers.supports(client)) {
        const p = handlers.unsupported?.(spec)
        return { asked: spec.id, items: [], problems: [], ...(p ? { unsupported: p } : {}) }
      }
      const items = await handlers.run(client, {
        spec,
        absPath: site.absPath,
        root: site.root,
        serverRoot,
        languageId
      })
      return { asked: spec.id, answered: spec.id, items, problems: [], ...(degraded ? { degraded } : {}) }
    } catch (err) {
      // 抛出来的那一档**不带** `degraded`:这会儿失败的原因已经有了确切的一条
      // (崩了 / 超时 / 握手被拒),再追一句"你没有编译数据库"是把人往错的方向指。
      return { asked: spec.id, items: [], problems: [problemFor(spec, err)] }
    }
  }

  let results: Awaited<ReturnType<typeof askOne>>[]
  if (handlers.firstOnly) {
    // 串行,答上来就收工。见 `firstOnly` 的注释 —— 这一档换的是正确性,不是速度。
    //
    // ⚠️ "答上来"的判据是 `answered`,**不是 `items.length > 0`**。一个 server 明说
    //    「这儿没有可改的」是一个**答案**;拿空不空当判据的话,它会接着去问下一个
    //    server,而下一个可能在同一个位置给出一份它自己那套的改动 —— 用户按一次
    //    ⌥⇧R,改的却是一个他没打算问的 server 的意见。
    //
    // ⚠️ 抛出来的那种**要继续往下问**:一个 server 崩了不该把整件事堵死,而
    //    `problems` 里那一条照样带出去(§11 —— 崩了要说,但别因此不干活)。
    results = []
    for (const spec of site.specs) {
      const r = await askOne(spec)
      results.push(r)
      if (r.answered) break
    }
  } else {
    // ⚠️ **并发**,不是挨个 await(§3.4)。串行的话三个 server 各花 2 秒就是 6 秒 ——
    //    而它们之间没有任何依赖。VSCode 这里也是 Promise.all。
    //
    // ⚠️ 每个 server 自己 try/catch(在 `askOne` 里):**一个崩了不许影响另一个的结果**。
    //    用一个大 try 包住整个 Promise.all 的写法会让第一个抛出的 server 吃掉所有人的
    //    答案,而那正是 §3.4 说的"错误要隔离"。
    results = await Promise.all(site.specs.map(askOne))
  }

  const out: AskOutcome<T> = { items: [], asked: [], answered: [], problems: [] }
  const unsupported: LspProblem[] = []
  const degraded: LspProblem[] = []
  for (const r of results) {
    if (r.asked) out.asked.push(r.asked)
    if (r.answered) out.answered.push(r.answered)
    if (r.unsupported) unsupported.push(r.unsupported)
    if (r.degraded) degraded.push(r.degraded)
    out.items.push(...r.items)
    out.problems.push(...r.problems)
  }
  // ⚠️ 「它不做这件事」只在**一个 server 都没答上来**时才说。有人答上来了还说,
  //    就是在一次成功的改名后面追一句「eslint 不提供改名」—— 正确、没用,而且会把
  //    真正要紧的那句(改了几个文件、几处)挤下去。整段理由在 `unsupported` 字段上。
  if (out.answered.length === 0) out.problems.push(...unsupported)
  // ⚠️ 「这个 root 下没有编译数据库」只在**一条结果都没有**时才说。
  //
  //    判据是 `items.length`,**不是** `answered.length`(上面那条用的那个)—— 两者
  //    在这儿是相反的意思:`answered` 说的是"它开了口",而退化模式下它恰恰开了口、
  //    还答得一本正经,只是答案是空的。按 `answered` 判的话这句话永远不会出现,
  //    而它要救的正是"server 答了个空,和「这儿真的没有定义」长得一模一样"。
  //
  //    反过来,跳成功了还追一句「你没有编译数据库」是正确但没用的噪音,而且**每一次**
  //    跳转都来一遍(`explainAsked` 在 `found > 0` 时照样把 problems 念出来)。
  if (out.items.length === 0) out.problems.push(...degraded)
  return out
}

/**
 * 这个 root 下有没有编译数据库。没有 → 回一条 `no-compile-db`,有 / 这个 server 压根
 * 不吃编译数据库 → 回 null。
 *
 * ⚠️ 只看 **root 这一层**,不往上也不往下找。往上找会把一个无关上级目录里的
 *    `compile_commands.json` 当成这个工程的(然后这句该说的话就不说了);往下递归则是
 *    在每一次跳转上加一遍目录遍历 —— 而 server 自己也只认 root 那一层。
 */
export function missingCompileDb(spec: LspServerSpec, serverRoot: string): LspProblem | null {
  const db = spec.compileDb
  if (!db) return null
  // ⚠️ 走 `hasMarker` 不走裸 `existsSync` —— 带 `*` 的标记用 `existsSync('a/*.json')` 判
  //    **永远是 false**(2026-10-21 在 rootMarkers 上踩过一次,整段在 `hasMarker` 上面)。
  //    今天这三条 marker 恰好都是固定名字,所以两种写法读数一样;但这个字段是给用户
  //    和将来的条目开的,哪天有人写 `*.compile_commands.json`,裸 existsSync 的表现是
  //    **这句话无条件地说出口** —— 明明有编译数据库,却天天提示他没有。
  if (db.markers.some((m) => hasMarker(serverRoot, m))) return null
  return {
    kind: 'no-compile-db',
    serverId: spec.id,
    serverName: spec.name,
    wanted: db.markers,
    hint: db.hint
  }
}

/**
 * 一个 server 抛出来的东西 → §11 那张表里的一行。
 *
 * ⚠️ 全部靠**类型**判别,一个字符串匹配都没有。按 `err.message` 判的实现会在任何人
 *    改一个字的文案时静默退化成「未知错误」 —— 改文案不该有能力改掉行为。
 */
export function problemFor(spec: LspServerSpec, err: unknown): LspProblem {
  if (err instanceof LspStartError) {
    if (err.reason === 'handshake-timeout') return { kind: 'handshake-timeout', serverId: spec.id, ms: err.ms }
    // `rejected` 在 reason 是 handshake-rejected 时必然有(client.ts 构造时一起给的),
    // 但类型上是可选字段 —— 真没有就退回 spawn-failed,那一行至少还会把 stderr 摆出来。
    if (err.reason === 'handshake-rejected' && err.rejected) {
      return {
        kind: 'handshake-rejected',
        serverId: spec.id,
        code: err.rejected.code,
        message: err.rejected.message
      }
    }
    return { kind: 'spawn-failed', serverId: spec.id, exitCode: err.exitCode, stderr: err.stderr }
  }
  if (err instanceof LspDeadError) {
    return { kind: 'crashed', serverId: spec.id, exitCode: err.exitCode, stderr: err.stderrTail }
  }
  if (err instanceof LspTimeoutError) {
    return { kind: 'request-timeout', serverId: spec.id, ms: err.ms }
  }
  // 兜底。`spawn-failed` 而不是新造一个 'unknown':这一行在屏幕上会带着 stderr,
  // 而 stderr 位置放原始错误消息,比一句「未知错误」有用得多。
  return {
    kind: 'spawn-failed',
    serverId: spec.id,
    exitCode: null,
    stderr: err instanceof Error ? err.message : String(err)
  }
}

/**
 * 按 `(path, line, column)` 去重,保留**第一个** —— 于是顺序就是 catalog 里的 server 顺序。
 *
 * 这是我们和 VSCode 的刻意分歧(见 `lsp-ipc.ts` 文件头 ③)。注意**不带 `serverId` 进键**:
 * 带了就等于没去重(两个 server 的 serverId 必然不同),而重复项正是从"两个 server 指向
 * 同一处"来的。代价是丢掉了第二个 server 的署名 —— 可接受,因为用户要的是跳过去,
 * 不是知道谁先说的。
 */
export function dedupe(locs: LspLocation[]): LspLocation[] {
  const seen = new Set<string>()
  const out: LspLocation[] = []
  for (const l of locs) {
    const key = `${l.path}:${l.line}:${l.column}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(l)
  }
  return out
}

// ── 找引用(⌥⇧/) ───────────────────────────────────────────────────────────────

/**
 * 一次最多带回多少条引用。
 *
 * ⚠️ 这个数**必须配一条"说出来"的路**(`LspReferencesResult.truncated`),不许静默截断。
 *    一个常用函数在大仓里有上千处引用,全塞进 helm 单子会把它卡住 —— 截断本身是对的;
 *    但用户看到 500 条会认为"一共 500 处",可能据此下一个错结论(「没人用了,删掉」)。
 *    代价不对称:卡一下是体验问题,数错是正确性问题。
 */
export const REFERENCE_LIMIT = 500

/** 读预览文本时的单文件上限。超了就不给 preview —— 不是错误,只是那一条没有预览。 */
const MAX_PREVIEW_FILE_BYTES = 2 * 1024 * 1024

/** 预览文本留多长。再长 helm 单子一行也放不下,反而把文件名挤掉。 */
export const PREVIEW_MAX_CHARS = 200

/**
 * 给每条引用补上那一行的文本。
 *
 * **按文件分组读,一个文件只读一次** —— 一个符号在同一份文件里有几十处引用是常态,
 * 逐条读的话同一份文件会被打开几十遍。
 *
 * ⚠️ 读的是**磁盘**,不是编辑器里那份 buffer。所以引用落在一份没保存的文件里时,
 *    预览文本可能和屏幕上不一致。接受这个偏差的理由是代价不对称:要拿准的,渲染层得把
 *    所有打开着的 buffer 都随请求送上来(几 MB 的 IPC,**每次**都付);而偏差的代价是
 *    "挑错一条、跳过去发现不是那句",跳过去就看见真的了,可恢复。
 *
 * ⚠️ 只给项目内(`outside` 为 false)的那些读。项目外的路径读了就是**绕过 fs 沙箱** ——
 *    那条路上我们连文件该不该给用户看都没判过。远程项目上这条更要紧:节点的沙箱根是
 *    它唯一的硬不变式(`harness/node/entry.ts` 顶注第 3 条)。
 */
export function fillPreviews(refs: LspReference[], root: string): void {
  const byFile = new Map<string, LspReference[]>()
  for (const r of refs) {
    if (r.outside) continue
    const list = byFile.get(r.path)
    if (list) list.push(r)
    else byFile.set(r.path, [r])
  }
  for (const [rel, list] of byFile) {
    let lines: string[]
    try {
      const abs = resolve(root, rel)
      if (statSync(abs).size > MAX_PREVIEW_FILE_BYTES) continue
      lines = readFileSync(abs, 'utf8').split('\n')
    } catch {
      // 读不到就是没有预览。**不记 problem** —— "那一行的文本取不到"跟语言服务一点关系
      // 都没有,把它混进 §11 那张表里会让用户去查一个 server 的毛病。
      continue
    }
    for (const r of list) {
      const text = lines[r.line - 1]
      if (text === undefined) continue
      const t = text.trim()
      if (t) r.preview = t.length > PREVIEW_MAX_CHARS ? t.slice(0, PREVIEW_MAX_CHARS) + '…' : t
    }
  }
}

// ── 四个请求 ────────────────────────────────────────────────────────────────────
//
// ⚠️ 这四个函数**连同它们的后处理**一起住在这儿,不是只把 `askServers` 共用掉。
//    理由见文件头:去重/不去重、排序、截断、preview 全是"两份会分叉"的地方,而且
//    分叉之后两边都不报错。节点侧要的就是这四个,一个字都不该自己再写一遍。

export async function askDefinition(site: AskSite, req: LspPositionRequest): Promise<LspDefinitionResult> {
  const r = await askServers<LspLocation>(site, {
    supports: (c) => c.hasDefinitionProvider,
    run: (c, ctx) =>
      c
        .definition({
          absPath: ctx.absPath,
          line: req.line,
          column: req.column,
          text: req.text,
          languageId: ctx.languageId
        })
        .then((raw) => raw.map((l) => toLocation(l.absPath, ctx.root, l.line, l.column, ctx.spec.id)))
  })
  return { locations: dedupe(r.items), asked: r.asked, problems: r.problems }
}

export async function askReferences(
  site: AskSite,
  req: LspPositionRequest & { includeDeclaration?: boolean }
): Promise<LspReferencesResult> {
  const r = await askServers<LspLocation>(site, {
    supports: (c) => c.hasReferencesProvider,
    run: (c, ctx) =>
      c
        .references({
          absPath: ctx.absPath,
          line: req.line,
          column: req.column,
          text: req.text,
          languageId: ctx.languageId,
          includeDeclaration: req.includeDeclaration ?? true
        })
        .then((raw) => raw.map((l) => toLocation(l.absPath, ctx.root, l.line, l.column, ctx.spec.id)))
  })

  // 去重用的是跳定义那一套(path:line:column),理由一样:两个 server 指向同一处时,
  // 单子上两条一模一样的候选是纯噪声。
  const all = dedupe(r.items)
  // 排序:同一个文件的挨在一起,文件内按行。不排的话结果是按 server 分段的,同一个文件
  // 的引用会散在两段里 —— 用户在单子上来回跳着看同一个文件。
  all.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column)

  const kept = all.slice(0, REFERENCE_LIMIT) as LspReference[]
  fillPreviews(kept, site.root)

  return {
    references: kept,
    asked: r.asked,
    problems: r.problems,
    // ⚠️ 只在**真截断了**的时候给值。恒给的话渲染层那句"共 N 处,只显示前 M 处"会在
    //    没截断时也冒出来,说一句不成立的话。
    ...(all.length > kept.length ? { truncated: all.length } : {})
  }
}

export async function askSymbols(site: AskSite, req: { text: string }): Promise<LspSymbolsResult> {
  const r = await askServers<LspSymbol>(site, {
    supports: (c) => c.hasDocumentSymbolProvider,
    run: (c, ctx) =>
      c
        .documentSymbol({ absPath: ctx.absPath, text: req.text, languageId: ctx.languageId })
        .then((raw) => raw.map((s) => ({ ...s, serverId: ctx.spec.id })))
  })
  // ⚠️ **不去重。** 跳定义那条去重的前提是"两个 server 指向同一处 ⇒ 是同一个答案";
  //    符号表不成立 —— 两个 server 认同一份文件时各自给的是**两套不同粒度的大纲**
  //    (比如一个给到方法级、另一个只给到类级)。按位置去重会从两套里各删掉一半,
  //    拼出一张谁的大纲都不是的表。保留全部,靠 `serverId` 区分。
  return { symbols: r.items, asked: r.asked, problems: r.problems }
}

export async function askHover(site: AskSite, req: LspPositionRequest): Promise<LspHoverResult> {
  const r = await askServers<{ markdown: string; serverId: string }>(site, {
    supports: (c) => c.hasHoverProvider,
    // ⚠️ 这是四条路里**唯一**开 `silentOptIn` 的地方。理由在 askServers 那个字段的
    //    注释里:鼠标划过就触发,照常回 needs-opt-in 等于扫过一片代码弹十几张卡。
    silentOptIn: true,
    run: (c, ctx) =>
      c
        .hover({
          absPath: ctx.absPath,
          line: req.line,
          column: req.column,
          text: req.text,
          languageId: ctx.languageId
        })
        .then((md) => (md ? [{ markdown: md, serverId: ctx.spec.id }] : []))
  })
  return { hovers: r.items, asked: r.asked, problems: r.problems }
}

// ── 改名(⌥⇧R) ─────────────────────────────────────────────────────────────────
//
// ⚠️ 这一族和上面四条**不是同一套语义**,别照着改。三条差异都在 `shared/lsp.ts` 改名
//    那一节的顶注里,这儿只记实现上的落点:
//      ① `firstOnly: true` —— 只认第一个答上来的 server
//      ② 文件级操作在 `client.ts` 就数出来了,这儿只负责把数目带出去
//      ③ 项目外的编辑**在这儿拒**,因为 `toLocation` 判内外的依据(`root`)只有这一层有

/**
 * 改名之前那一问:这个位置能不能改、原来那个词是什么。
 *
 * ⚠️ `firstOnly` 要和 {@link askRename} **用同一档**。这儿问 A、真改时问 B 的话,
 *    输入框里预填的是 A 认的那个词,落盘的是 B 算的那套改动 —— 两边对不上,
 *    而屏幕上看不出来。
 *
 * ⚠️ `supports` 判的是 `hasPrepareRenameProvider`(不是 `hasRenameProvider`):很多
 *    server 只回 `renameProvider: true`,它们**能改名但没有 prepare**。拿后者当判据
 *    会给它们发一条必然 `MethodNotFound` 的请求,然后把那条错误报成"这儿不能改名"。
 *
 * ⚠️ 这条路上**不报** `rename-unsupported`(没给 `unsupported`)。"没有 prepare"
 *    不是"不能改名",说出来会让用户在还能改的时候放弃。真不能改名要等 {@link askRename}
 *    那一步说。
 */
export async function askPrepareRename(
  site: AskSite,
  req: LspPositionRequest
): Promise<LspPrepareRenameResult> {
  const r = await askServers<ClientPrepareRename & { serverId: string }>(site, {
    firstOnly: true,
    supports: (c) => c.hasPrepareRenameProvider,
    run: (c, ctx) =>
      c
        .prepareRename({
          absPath: ctx.absPath,
          line: req.line,
          column: req.column,
          text: req.text,
          languageId: ctx.languageId
        })
        .then((p) => [{ ...p, serverId: ctx.spec.id }])
  })
  const first = r.items[0]
  return {
    range: first?.range ?? null,
    placeholder: first?.placeholder ?? null,
    // ⚠️ 没问到任何 server 时是 **true**,不是 false。false 的唯一含义是「server 明确说
    //    这儿不能改」(见 `LspPrepareRenameResult.canRename`)—— 把"没问出来"也说成
    //    false,会让一个只有 `renameProvider: true` 的 server(完全能改名,只是没有
    //    prepare)下面整条改名路被这一问堵死。拿不到就当没问过,照常往下走。
    canRename: first ? first.canRename : true,
    by: first?.serverId ?? null,
    asked: r.asked,
    problems: r.problems
  }
}

/**
 * 改名。回的是**一份还没落盘的改动清单** —— 这一层一个字节都不写。
 *
 * ⚠️ `firstOnly: true`,见上面那段顶注的 ①。这是整个语言服务里**唯一**不做"问所有人、
 *    合并"的请求,而且理由是正确性不是性能。
 */
export async function askRename(
  site: AskSite,
  req: LspPositionRequest & { newName: string }
): Promise<LspRenameResult> {
  const r = await askServers<{ edits: LspTextEdit[]; outside: number; fileOps: number; serverId: string }>(site, {
    firstOnly: true,
    supports: (c) => c.hasRenameProvider,
    // ⚠️ 只有这一条路给 `unsupported`。它和 `no-spec` / `not-installed` 是三件不同的事,
    //    而这一件**没有修法** —— 见 `LspProblem.rename-unsupported` 的注释。
    //    askServers 保证它只在一个 server 都没答上来时才被带出去。
    unsupported: (spec) => ({ kind: 'rename-unsupported', serverId: spec.id, serverName: spec.name }),
    run: (c, ctx) =>
      c
        .rename({
          absPath: ctx.absPath,
          line: req.line,
          column: req.column,
          text: req.text,
          languageId: ctx.languageId,
          newName: req.newName
        })
        .then((we) => {
          const edits: LspTextEdit[] = []
          let outside = 0
          for (const e of we.edits) {
            // ⚠️ 项目外的编辑**在这儿拒,而且要数**。丢掉不数的话,一次只改了一半的改名
            //    在屏幕上和一次干净的改名长得一模一样 —— 而"改了一半"正是改名这个操作
            //    最怕的下场。
            //
            // ⚠️ 复用 `toLocation` 不是图省事:判内外要先 realpath(项目目录本身是软链时
            //    `relative()` 会算出一串 `../..`,把项目内的文件判成项目外),而那一套
            //    只有那个函数里有。在这儿自己写第二份 `within` 判断,就是第二处真相。
            const loc = toLocation(e.absPath, ctx.root, e.startLine, e.startColumn, ctx.spec.id)
            if (loc.outside) {
              outside += 1
              continue
            }
            edits.push({
              path: loc.path,
              // 起点从 `loc` 取(它已经折算过),终点原样 —— 终点不参与路径判断。
              startLine: loc.line,
              startColumn: loc.column,
              endLine: e.endLine,
              endColumn: e.endColumn,
              newText: e.newText
            })
          }
          return [{ edits, outside, fileOps: we.fileOps, serverId: ctx.spec.id }]
        })
  })

  const first = r.items[0]
  return {
    // 顺序是 `client.ts` 的 `normalizeWorkspaceEdit` 排好的(同一文件内从后往前),
    // 上面那个循环只做过滤,不改顺序 —— 两条落盘路都靠这个顺序。
    edits: first?.edits ?? [],
    by: first?.serverId ?? null,
    refusedFileOps: first?.fileOps ?? 0,
    refusedOutside: first?.outside ?? 0,
    asked: r.asked,
    problems: r.problems
  }
}

/**
 * 渲染层送来的路径 → 绝对路径。
 *
 * 相对路径(⌥. 那条入口)按 `root` 折算,绝对路径(Monaco 那条入口手里是绝对路径)
 * 解一次符号链接。**一律折算回同一个坐标系**,免得下游的 `within` 拿两种路径去比。
 */
export function absFor(root: string, path: string): string {
  return isAbsolute(path) ? realDir(path) : resolve(root, path)
}
