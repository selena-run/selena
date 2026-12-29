// ─────────────────────────────────────────────────────────────────────────────
// 执行节点的版本判据 —— 「这台节点和控制面对得上吗」。纯函数,两侧都能引。
// ─────────────────────────────────────────────────────────────────────────────
//
// 起因是 2026-10-22 的一次真实事故:仓库的 SDK 升到 0.3.308,而实际在跑的节点还是
// 0.3.245(装于两个月前)。两棵独立的依赖树,没有任何东西知道它们该一致。
// 背景和整体设计见 设计文档。
//
// ── 为什么判据在这儿,而不在节点上 ────────────────────────────────────────────
// 节点只报事实(「我是 0.3.245」),判断在控制面做 —— 判据的另一半是**控制面自己装的
// 那份**,节点压根不知道那是什么。让节点回一个 `outdated: true` 等于让同一件事有两个
// 出处(同 `lsp.status` 不回传开关档)。
//
// ── 排序即语义:为什么是这个优先级 ───────────────────────────────────────────
// 几种状态可以同时成立,报哪一个决定了人下一步做什么,所以顺序是设计的一部分:
//
//   ① `unknown` —— 问不出来。**绝不允许退成"一致"**。这是整个功能最坏的失效模式:
//      一个说"已是最新"的灰格子会让人**停止检查**,而真相是读不到。
//   ② `needs-restart` —— 磁盘上装的和进程里跑的不是同一个版本。必须压过下面两条:
//      这时磁盘版本很可能**已经等于**控制面了,只看那个数会得出"一致"——看着对,
//      其实一行新代码都没生效。而且这时该做的事(重启)和"去装"完全不同。
//   ③ `behind` / `ahead` —— 真的不一致。
//   ④ `match` —— 对得上。
//
// 换句话说:只有把前三种都排除掉,才有资格说"一致"。

/**
 * 那份 `claude` 是**从哪来的**。住在 shared 是因为判据(本文件)和渲染层都要认它,
 * 而它的产地在 main(`claude-auth.ts` 的 `claudeBinResolution`)—— shared 不反向依赖 main。
 *
 * · `bundled` —— `node_modules/@anthropic-ai/claude-agent-sdk-<平台>` 里自带的那份(正常态)。
 * · `fallback` —— 自带的没有,落到已知安装位置里的一份。设计里的兜底,不是事故。
 * · `path` —— 前两者都没有,裸名字交给 spawn 去 PATH 里找。**这一档是会出事的那档。**
 */
export type ClaudeBinSource = 'bundled' | 'fallback' | 'path'

// ─────────────────────────────────────────────────────────────────────────────
// 节点自报的那几份读数 —— 协议里的回包形状
// ─────────────────────────────────────────────────────────────────────────────
//
// ⓘ 这三个类型**住在 shared 而不是 harness-fs.ts(main)**,和 `RemoteFsFailure` 当初挪
//   过来是同一个理由:渲染层要画它们,而 shared 不许反向依赖 main。`harness-fs.ts` 原样
//   re-export,既有的 `import type { NodeVersions } from './harness-fs'` 一个字都不用改。

/**
 * {@link NodeRpcResults} 里 `node.versions` 那条 —— 节点自报的版本事实。
 *
 * ⚠️ 这里面**没有任何"该不该升"的判断**,全是读数。判据在控制面:要拿这些数和控制面
 *    自己装的那份比,而节点不知道控制面装的是什么。见 harness/node/versions.ts 文件头。
 *
 * 每一格都可能是 `null`,而 `null` 的意思一律是**「问不出来」**,不是 0、不是"没有"。
 * 把问不出来显示成"已是最新"是这个功能最坏的失效 —— 它会让人**停止检查**。
 */
export interface NodeVersions {
  /** 此刻磁盘上 SDK 主包的 version(每次真读盘)。 */
  sdkOnDisk: string | null
  /**
   * 本进程**启动时**那份。和 `sdkOnDisk` 不等 = 升级装完了但节点还没重启,
   * 此刻跑着的仍是旧代码。两个字段分开的唯一理由就是说清这个状态。
   */
  sdkAtBoot: string | null
  /** 实际会被 spawn 的那个可执行文件。`source` 是 `'path'` 时这里是裸名字 `claude`。 */
  claudeBin: string | null
  /** 上面那个的 `--version`。问不出来(没装/跑不起来/超时)是 `null`。 */
  claudeVersion: string | null
  /**
   * ★ 那份二进制**从哪来**。这一格不是版本号,但它是唯一能挡住 2026-10-22 那次误判的字段
   * —— 当时平台包全 UNMET、静默回落到 PATH 上另一份恰好同版本的 claude,所有版本号读数
   * 都正常。见 claude-auth.ts 的 `claudeBinResolution`。
   */
  binSource: ClaudeBinSource
}

/**
 * {@link NodeRpcResults} 里 `node.sdkInstall` / `node.sdkInstallStatus` 那条 ——
 * 一次 SDK 升级的状态。起那条和轮询那条回的是**同一个形状**。
 */
export interface NodeSdkInstall {
  phase: 'installing' | 'done' | 'failed'
  /** 这一次要装到哪个版本(已过严格校验的三段数字)。 */
  version: string
  /**
   * ★ 装完之后**重新读一遍磁盘**得到的版本 —— 这是一次独立复核,不是 `version` 的回声。
   *
   * 少了它,"npm 退出码是 0"就等于"装好了",而这两句话真的会分开:npm 可能装了、
   * 却被 lock 或 peer 约束解析到另一个版本上,退出码照样是 0。那种情况下界面会说
   * "升级成功",而下一次检查还是同一个旧版本,没有任何一句话解释为什么。
   * (同 `LspInstallOutcome.resolvedPath` 那条,理由一模一样。)
   */
  installed?: string
  /** 失败时:一句能照着查的话(npm 的错误尾部 / 哪道闸没过)。 */
  error?: string
  /**
   * ⚠️ `phase: 'done'` **不等于已经生效**。npm 是 unlink + 写新文件,而节点那个进程
   *    持有旧文件的 inode,仍然跑着旧代码 —— 必须重启节点。
   *
   *    这件事不用额外字段通知:装完之后节点的 `sdkOnDisk` 变了而 `sdkAtBoot` 没变,
   *    第一格会**自动**变成 `needs-restart`。两个 sdk 字段分开的设计在这里收到回报。
   */
  needsRestart?: true
}

/**
 * {@link NodeRpcResults} 里 `node.sdkLatest` 那条 —— 第二格的原料。
 *
 * ⚠️ 这是**这台节点能装到的**最新版,不是"世界上最新版"。两者可以不同:装包走的是这台机器
 *    自己的 registry(实测节点上是 `https://registry.npmmirror.com`,不是 npmjs.org)。
 *    见 harness/node/npm-latest.ts 文件头 —— 这正是这一问必须发生在节点上的理由。
 */
export interface NodeSdkLatest {
  /** registry 说的 latest。问不出来是 `null`(此时 `error` 有话说)。 */
  latest: string | null
  /**
   * 问的是哪个 registry。
   *
   * 不是装饰:镜像滞后于官方的时候,屏幕上会出现"节点比最新还新"这种看着像 bug 的话,
   * 而这一格是唯一能解释它的东西。
   */
  registry: string | null
  /** 问不出来的原因(npm 的原话,截断)。问到了是 `null`。 */
  error: string | null
}

/**
 * ★ 一键升级那条路上**唯一的安全闸**:只认严格的三段数字。
 *
 * ⚠️ 不是在挑剔格式,是在挡任意代码执行。`npm install <包名>@<spec>` 里的 spec 远不止
 *    版本号 —— `@https://evil/x.tgz`、`@github:someone/repo`、`@file:../..` 全是 npm
 *    认的合法 spec,而装包会跑 install 脚本。包名是写死的,但 spec 这一半放行任意串,
 *    一条 RPC 就能让节点下载并执行任意东西。
 *
 *    所以是白名单而不是黑名单:**凡是不长成 `1.2.3` 的一律拒**。连 `^1.2.3` / `latest` /
 *    `1.2.3-beta.1` 都拒 —— 要支持预发布是另开一条、另写闸,不是在这个正则上松一个口。
 *
 * ⓘ 住在 shared 是为了**两侧各拦一次**:节点侧拦住线上来的(那是真正的信任边界),
 *   控制面侧拦住渲染层传下来的。节点那道是不可省的,控制面这道是深度防御 ——
 *   少了它,一个写错的 IPC 调用要跨过隧道才被发现。
 *
 * ⚠️ 刻意**不 trim**:`'  0.3.308  '` 一样拒。能走到这儿的版本号都是程序里传的
 *   (verdict 里的那两个数),带空白本身就说明哪里不对,悄悄修掉等于把线索抹了。
 */
export function isExactVersion(v: unknown): v is string {
  return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v)
}

/** 三段版本号。认不出(空、格式不对)回 `null` —— 不猜、不补 0。 */
export function parseVersion(v: string | null | undefined): [number, number, number] | null {
  if (typeof v !== 'string') return null
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/**
 * 比较两个版本。`a < b` 回负数、相等回 0、`a > b` 回正数;任何一边认不出回 `null`。
 *
 * ⚠️ 认不出必须回 `null` 而不是 0。回 0 的话"读不出版本"会被当成"版本相同",
 *    于是走到 `match` 那一支 —— 正是上面 ① 说的那种假绿。
 */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

/** 判据的输入 —— 节点报的那几格 + 控制面自己装的那份。 */
export interface NodeSyncInput {
  /** 节点此刻磁盘上的 SDK 版本。 */
  sdkOnDisk: string | null
  /** 节点那个进程**启动时**的 SDK 版本。 */
  sdkAtBoot: string | null
  /** 控制面自己装的那份。 */
  control: string | null
}

/**
 * 第一格的结论。
 *
 * `unknown.why` 是给人看的一句话,不是错误码 —— 这一格出现的时候,人需要知道
 * 是"节点没连上"还是"连上了但读不出版本",那是两种完全不同的下一步。
 */
export type NodeSyncVerdict =
  | { kind: 'unknown'; why: string }
  | { kind: 'needs-restart'; onDisk: string; atBoot: string }
  | { kind: 'behind'; node: string; control: string }
  | { kind: 'ahead'; node: string; control: string }
  | { kind: 'match'; version: string }

/**
 * 节点和控制面对得上吗。优先级见文件头 ①→④。
 *
 * ⚠️ `behind`/`ahead` 比的是 **`sdkOnDisk`**,因为走到那一步时已经确定
 *    `onDisk === atBoot`(否则 ② 就截下来了),两个数本来就相等。
 */
export function nodeSyncVerdict(input: NodeSyncInput): NodeSyncVerdict {
  const { sdkOnDisk, sdkAtBoot, control } = input

  // ① 任何一边读不出来 —— 分开说,因为下一步不同。
  if (!parseVersion(sdkOnDisk) || !parseVersion(sdkAtBoot)) {
    return { kind: 'unknown', why: '读不到这台节点的 SDK 版本' }
  }
  if (!parseVersion(control)) {
    return { kind: 'unknown', why: '读不到控制面自己的 SDK 版本' }
  }

  // ② 装了但没重启。必须在"和控制面比"之前 —— 见文件头 ②。
  const drift = compareVersions(sdkOnDisk, sdkAtBoot)
  // ⚠️ `null` 要单独挡在前面。`drift !== 0` 对 `null` 求值是 **true** —— 少了这一句,
  //    "读不出版本"会被报成 `needs-restart`,也就是让人去重启一台根本没毛病的节点。
  //    这和上面 ① 是冗余的,而且是**故意冗余**:① 负责给出更准的那句 `why`,
  //    但"不许把读不出来说成别的"这条正确性不该只挂在 ① 身上。
  //    (2026-10-22 变异验证时发现:把 ① 整段删掉,这里就会开始报假的 needs-restart。)
  if (drift === null) return { kind: 'unknown', why: '读不到这台节点的 SDK 版本' }
  if (drift !== 0) {
    return { kind: 'needs-restart', onDisk: sdkOnDisk as string, atBoot: sdkAtBoot as string }
  }

  // ③④ 真的比一下。
  const cmp = compareVersions(sdkOnDisk, control)
  if (cmp === null) return { kind: 'unknown', why: '版本号格式认不出来' }
  if (cmp < 0) return { kind: 'behind', node: sdkOnDisk as string, control: control as string }
  if (cmp > 0) return { kind: 'ahead', node: sdkOnDisk as string, control: control as string }
  return { kind: 'match', version: sdkOnDisk as string }
}

// ─────────────────────────────────────────────────────────────────────────────
// 第二格:这台节点装的,和它的 registry 上能装到的,差多少。
// ─────────────────────────────────────────────────────────────────────────────
//
// 注意比的两端:**节点磁盘上那份** vs **节点自己的 registry**。控制面装了什么跟这一格
// 毫无关系 —— 那是第一格的事。两格刻意分开,因为它们的下一步不同:
// 第一格 → 把节点对齐到控制面;第二格 → 两边一起升。

/** 第二格的输入。 */
export interface UpstreamInput {
  /** 节点此刻磁盘上的 SDK 版本(`NodeVersions.sdkOnDisk`)。 */
  node: string | null
  /** 节点的 registry 说的 latest(`NodeSdkLatest.latest`)。 */
  latest: string | null
  /** 问不到 latest 的原因(`NodeSdkLatest.error`)—— 有的话直接当 `why` 用,别另编一句。 */
  error?: string | null
}

/** 第二格的结论。 */
export type UpstreamVerdict =
  | { kind: 'unknown'; why: string }
  | { kind: 'upgradable'; node: string; latest: string }
  | { kind: 'current'; version: string }
  /** 节点比 registry 还新。见 `upstreamVerdict` 里为什么必须单列这一支。 */
  | { kind: 'ahead'; node: string; latest: string }

/**
 * 有没有更新的版本可以装。
 *
 * ⚠️ **`ahead` 必须单列,不许并进 `current`。** 它真会发生,而且恰恰发生在最需要说话的时候:
 *    节点走的是镜像(实测 `registry.npmmirror.com`),镜像滞后于官方的那几个小时里,
 *    节点上装的版本会**高于**镜像的 latest。并进 `current` 的话屏幕上写"已是最新" ——
 *    而真相是"这个 registry 已经追不上你了",下一次升级会悄悄什么也升不动。
 *    这一支要配合 `NodeSdkLatest.registry` 一起显示才说得清。
 */
export function upstreamVerdict(input: UpstreamInput): UpstreamVerdict {
  const { node, latest, error } = input
  if (!parseVersion(latest)) {
    // 节点给了原话就用原话 —— 它知道的比这里多(网不通?包名不对?npm 没装?)。
    return { kind: 'unknown', why: error?.trim() || '问不到 registry 上的最新版本' }
  }
  if (!parseVersion(node)) {
    return { kind: 'unknown', why: '读不到这台节点装的 SDK 版本' }
  }
  const cmp = compareVersions(node, latest)
  // `cmp === null` 在这儿已经不可能(两边都 parse 过了),但不写死成 else —— 真到了这步
  // 说明上面两道闸被改松了,宁可报读不到。
  if (cmp === null) return { kind: 'unknown', why: '版本号格式认不出来' }
  if (cmp < 0) return { kind: 'upgradable', node: node as string, latest: latest as string }
  if (cmp > 0) return { kind: 'ahead', node: node as string, latest: latest as string }
  return { kind: 'current', version: node as string }
}

/**
 * 那份 `claude` 的来路要不要警告 —— 和版本比对**无关的另一件事**,所以单独一个函数。
 *
 * `'path'` 是会出事的那档:2026-10-22 就是它,平台包全 UNMET、静默回落到 PATH 上另一份
 * 恰好同版本的 claude,所有版本号读数都正常。版本比对挡不住它,只有这一格能。
 *
 * `'fallback'` 不警告:那是在已知安装位置找到的,是设计里的兜底路径,不是事故。
 */
export function binSourceWarning(source: ClaudeBinSource): string | null {
  return source === 'path'
    ? '这台节点没有自带的 claude 二进制,正在用 PATH 上找到的那份 —— 它的版本不受这里的升级控制'
    : null
}


// ─────────────────────────────────────────────────────────────────────────────
// 控制面出的那两份报告 —— 界面直接画的形状
// ─────────────────────────────────────────────────────────────────────────────
//
// ⓘ 和上面那三个回包类型同一个理由住在 shared:渲染层要画它们。产它们的代码在
//   main(`harness/version-check.ts`),那边原样 re-export。

/** 第一格要显示的全部东西。 */
export interface NodeVersionReport {
  /** 问的是哪台。 */
  harnessId: string
  /** 结论。见 `nodeSyncVerdict` 的优先级 ①→④。 */
  verdict: NodeSyncVerdict
  /**
   * 节点报的原始读数。问不出来是 `null`。
   *
   * 刻意连原始读数一起带上:`verdict` 只说结论,而排查的时候人要看的是那几个数本身
   * (尤其是 `claudeBin` —— 判据根本不看它,但 2026-10-22 那次只有它能看出不对)。
   */
  node: NodeVersions | null
  /** 控制面自己装的那份 SDK。读不到是 `null`。 */
  control: string | null
  /**
   * 那份 `claude` 来路可疑的警告。没有问题是 `null`。
   *
   * 和 `verdict` **无关的另一件事**:版本号可以全对得上而这里仍然有话说
   * (平台包 UNMET、静默回落到 PATH 上另一份恰好同版本的 claude)。
   */
  binWarning: string | null
}

/** 第二格要显示的全部东西。 */
export interface UpstreamReport {
  harnessId: string
  verdict: UpstreamVerdict
  /** 节点报的原始读数。问不出来是 `null`。`registry` 要跟着 `ahead` 一起显示。 */
  upstream: NodeSdkLatest | null
}

/** 升级那条路上的回答。失败一律是一句能照着查的话,**不是**一个空状态。 */
export type SdkInstallAnswer =
  | { ok: true; state: NodeSdkInstall }
  /** 轮询专用:这台节点上没有任何记录(节点重启过)。**不是**失败。 */
  | { ok: true; state: null }
  | { ok: false; why: string }
