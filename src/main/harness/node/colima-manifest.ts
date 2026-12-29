// ─────────────────────────────────────────────────────────────────────────────
// colima-manifest —— colima 执行节点的**纯数据清单**:harness 记录 + 能力矩阵。
// 零运行时依赖(只 import 类型),控制面与执行面都能安全引用。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么单独一个叶子文件:registry.ts 是**控制面**,它只需要「colima 长什么样、能干什么」这两条
// 纯数据来注册/降级 UI;不该为拿它俩就 import 执行面的 headless-driver(那会把 headless-query-driver
// + SDK 链拉进控制面,破坏设计文档反复强调的控制面/执行面分界)。执行面的 headless-driver.ts
// 从这里 re-export,保持既有 import 与单测不变。

import type { Harness, HarnessCaps, HarnessRuntime } from '../../../shared/harness'

/**
 * 节点**自己**那条 harness 记录 —— 一个本地字面量,不从任何表里查。
 *
 * B1 之前这里是 `export { COLIMA_HARNESS } from '../../../shared/harness'`,而那张表现在住在
 * `main/harness-store.ts`(要 `electron.app` 拿 userData 路径)。本文件会被打进**跑在 VM 里的
 * 节点 bundle**(`scripts/build-harness-node.mjs`),那里没有 electron —— 一条 import 就能让
 * 整个 bundle 起不来。
 *
 * 语义上也该是字面量:节点侧唯一的用处是 `headless-driver.ts` 的默认参数(「我是谁」),它不
 * 需要、也不可能知道控制面那张表里有几台 colima、当前这台叫什么 id。控制面那边的权威记录在
 * store 里,两者刻意**不共享**一个对象。
 */
export const COLIMA_HARNESS: Harness = {
  id: 'colima',
  name: 'Colima 执行节点',
  runtime: 'claude-code',
  location: 'remote'
}

/**
 * colima 执行节点的能力矩阵 —— **不全绿,这是允许的**(设计文档 §10:per-harness 能力降级本就支持)。
 *
 * ⚠️ 这是**首个收窄切**的声明,不是终值;H4e 现场把收窄 driver 接上后,按它真正兑现的能力回填/上调。
 *    每一条偏离全绿的都在注释里说清「为什么这一切不开」,不是拍脑袋。
 */
export const COLIMA_NODE_CAPS: HarnessCaps = {
  // ── 引擎同为 claude-code、传输已证明能承载的,首切即开 ──────────────────────────
  resume: true, // sessionId 透传,便宜。
  setModel: true, // 纯异步 wire 调用(set-model → result)。
  setEffort: true, // 同上(set-effort → result + state 补推)。
  setMode: true, // 同上。
  thinking: true, // 事件原样透传,思考 token 的 system 消息也在 onEvent 流里。
  images: true, // send 帧里带 base64 图(transport 的 coerceImages 已覆盖)。
  usage: true, // VM 能直连 claude.ai,getUsage 走 wire result。
  supportedModels: true, // 同上,wire result。
  sideQuestion: true, // 同上(side-question → result)。
  stopTask: true, // 同上(stop-task → result)。

  // ── 权限:红线,永远 true ──────────────────────────────────────────────────────
  // 设计文档 §3 不变式 + transport.ts 头里第 1 条:审批永远回控制面,节点绝不自作主张放行。
  // serve.ts 的 requestPermission 只把请求打回控制面挂起等,连 abort 边路都 fail-closed 成 deny。
  // 所以「跑在 VM 里」恰恰**不**是降级理由 —— 它必须、也确实是 true。
  perToolApproval: true,

  // ── 回退:**2026-08-27 由 false 翻成 true**(设计文档 §3.3 / P2)────────────────
  // 它翻得比分叉晚一天,因为它比分叉多一件事要落:分叉只抄一份 jsonl,回退**要改工作区里的
  // 文件**,而那些文件在 VM 里 —— 在 mac 上跑 `rewindFiles` 只会如实地回一句"找不到那段会话"。
  //
  // 翻这一位的同一批改动里,§3.3 那三件是**一起**落的(缺任何一件都会长出自相矛盾):
  //   ① 节点 driver 的 `rewind`/`rewindPreview` 真调 `q.rewindFiles`(headless-query-driver.ts);
  //   ② 历史标签那条 `sessions.rewind` RPC(node/rewind.ts + rpc.ts;没有它,从历史点开的
  //      VM 对话回退会走到 mac 上那个瘦会话去,拿回一句假的"没有可回退的进度点");
  //   ③ 这一位。只做 ①② 的下场是"功能真能用,但能力矩阵写着不支持"。
  //
  // 检查点那两行(`enableFileCheckpointing` + `replay-user-messages`)是 2026-08-26 为 ⑃ 分叉
  // 先开的,它们同时也是回退的地基 —— **一行都不能顺手清理**(那边有整段说明)。于是 §3.2 那天
  // 留下的那个已知代价("↩ / ✎ 出现在 VM 项目上,点了拿到「还没接回退」")到这一批为止结清。
  rewind: true,

  // 分叉:**2026-08-26 由 false 翻成 true**(设计文档 §3.2)。它当初和 `rewind` 并排写在
  // 上面那段注释下,理由也一样("首切不接检查点")—— 而那个理由**对分叉不成立**:`forkSession`
  // 是 SDK 的模块级函数,只把项目目录下那份 JSONL 抄一份、重映射 uuid,不碰检查点、不起进程。
  // 那份 JSONL 就在这台节点的 `~/.claude/projects/<slug>/` 里,所以这件事本来就该在节点侧做。
  //
  // ⚠️ 这一位为 true 意味着**两条路都得通**,不只活会话那条:
  //    ① 活标签 → `session.fork()`(`headless-query-driver.ts` 的 `fork`,走 ws);
  //    ② 历史标签(还没发过话的)→ `sessions.fork` 这个一次性 RPC op(`node/rpc.ts`)。
  //    只做 ① 就翻位,等于在历史侧栏里点分叉还弹一句拒绝 —— 那是**新的**自相矛盾,
  //    和这一位原来撒的谎是同一种病。
  fork: true,

  // ── 五个面板(§8.2 / H7 → 设计文档 §3.1/§3.4):只剩预览还关着 ──────────────────
  // 原来这行写的是「进程类的三个诚实关掉」(终端 / 运行 / 预览)。2026-08-26 运行翻了、
  // 08-27 终端翻了 —— 两次翻的都不是"新做了个功能",而是"那条路已经通了,只有这一位还写着假话"。
  // 文件 / Git:节点侧开了 `POST /rpc`(沙箱根内的 fs 与 git 执行),控制面 fs-ipc 的 rootFor 和
  // git-run 的 runOnce 各一处分流走过去。代码留在 VM 内部磁盘(不 bind-mount 宿主目录),
  // 经隧道回来的内容**只进内存**、不落宿主缓存 —— 那是这条链路的前提。
  fileRead: true,
  fileWrite: true,
  vcs: true,

  // 终端:**2026-08-27 由 false 翻成 true**(设计文档 §3.4)。
  //
  // 原来那句理由是"node-pty 只能在这台 mac 上起,起了也是对着一个不存在的路径" —— 前半句对、
  // 后半句是**当时的实现**,不是这件事的性质。现在 pty 里跑的是一路 `ssh -tt`,shell 真的开在
  // 节点里(`main/terminal.ts` 的 `StartSpec.remoteVia` → `harness/node-run.ts` 的
  // `buildNodeShellCommand`),落点是远端那行 `cd <项目目录> || exit 1`。和命令按钮那条路是
  // 同一个机制:停止、退出码、resize、输入、URL 嗅探全是 terminal.ts 白给的。
  //
  // ⚠️ 那道「远程路径不许在 mac 上起 pty」的闸**没删**,判据窄了一格:现在挡的是"这条调用
  //    路径没说清要去哪台机器"。它防的从来不是"起不来",而是**起在了别的地方** ——
  //    mac 上恰好有个同名目录时,`rm -rf build` 删的是这台机器上的东西,没有任何征兆。
  //
  // ⓘ 这一位翻了之后 `harness-degrade.ts` 的降级清单里也没有 `'terminal'` 了(同 `'run'` 的
  //    去处):不是"位为 false 但我们不看",而是"它已经 true,没有可降级的"。
  terminal: true,
  // 预览:**2026-08-27 由 false 翻成 true**(设计文档 §3.5)。原来那句理由列了两段缺口,
  // 两段都补上了:
  //   · dev server 那个 URL(§3.5(A)):嗅到端口之后在隧道上再挂一条 `ssh -N -L`
  //     (`harness/node-forward.ts`),`terminal.ts` 把 run:url 改写成 `127.0.0.1:<本地口>` 再发;
  //   · 编辑器里点开一个文件(§3.5(B)):节点侧 `GET /file`(`node/file-route.ts`),控制面
  //     `selena-preview://` 的 handler 走隧道把字节**以流的形式**接给 iframe。
  //
  // ⚠️ 取字节那一跳必须是 undici 的全局 `fetch`,**不能是 `net.fetch`** —— 后者会把响应写进
  //    `userData/Cache`(2026-08-26 实测,探针 `e2e/preview-cache-probe.mjs`),那就等于把 VM 里的
  //    代码抄了一份到宿主盘上,整件事的前提当场破掉。同理也不能让 iframe 直接指向
  //    `http://127.0.0.1:<转发口>`(见 `main/html-preview.ts` 顶注)。
  preview: true,

  // ── 技能:**2026-09-02 由 false 翻成 true**(设计文档 §3.P0′ 主体落地)──
  // 曾经这里是如实的 false:`headless-query-driver.ts` 既没传 `plugins` 也没传 `skills`,
  // 用户自己的 skills-plugin 和她沉淀的 learned-skills 在远程项目上一个都不加载。
  // 现在走的是方案里三条路的第三条:`mcp.ts` 的 `buildSkillsForWire()` 在 mac 侧把两个 plugin
  // 目录下的文本文件(`.claude-plugin/` 清单 + `skills/**`,二进制/超预算的跳过)读成
  // `相对路径 → 内容` 的映射,随 `SessionConfig.skills` 过 wire;`headless-query-driver.ts`
  // 收到后写进这段会话生命期内的临时目录(`os.tmpdir()`,`end()` 时删除,不落 VM 常驻盘)
  // 再指给 `Options.plugins` + `skills:'all'`。
  //
  // ⚠️ 已知限制(不是这次没做完,是首切故意留的边界,见 driver.ts `SessionConfig.skills` 文档):
  //    只是**开会话那一刻的快照**,中途在 mac 上新增/改技能不会热推给正在跑的远程会话——要看到
  //    新技能得重开一段远程会话。技能内容也没有落盘常驻,不支持"VM 断线重连复用旧临时目录"这类
  //    优化,每次新会话都重新落一遍(体积小,代价可忽略)。
  skills: true,

  // 运行:**2026-08-26 由 false 翻成 true**(设计文档 §3.1)。它和上面两位曾经写在同一段
  // 注释里,理由也一样("spawn 只能在 mac 上起")—— 但那个理由 2026-08-25 就作废了:
  // `main/harness/node-run.ts` 在本机 pty 里起一路 `ssh -tt`,命令**真的在这台节点里跑**,
  // 停止按钮 / 退出码 / URL 嗅探全是 `terminal.ts` 白给的。
  //
  // ⚠️ 所以这次翻位**不是"开了个新功能"**,是把一句假话改回真话:功能一年前就能用,只有这一位
  //    还写着 false,渲染层为绕开它打了两块补丁(见 `shared/harness.ts` 里 `run` 那条的 ⚠️)。
  //    翻位之后那两块补丁的**注释**要跟着说清"位已经正过来了",但代码不用动 —— 它们本来就是
  //    "不看这一位"的写法,恒真的闸删掉了、降级清单里也没有 'run'。
  run: true,

  // ── 宿主执行通道:**默认关,一台一台地开** ──────────────────────────────────────────
  // 这条清单是**节点侧的字面量**(见文件顶部),它只说"这种节点在协议上支持这件事吗"。
  // 真正决定这次会话开不开的是**控制面那份 harness 记录**上的开关 —— 控制面在 `create` 时把
  // 结论填进 `SessionConfig.hostExec`,节点据它决定要不要注册 run_on_host 工具。
  // 这里写 false 是那个开关的**默认值**,不是"这种节点做不到"。
  hostExec: false,

  // 占位:服务器定义在 mac 的 mcp.json 里,节点这份字面量数不出来。真数由控制面现算
  // (registry.ts 的 remoteCaps),和上面 hostExec 同一个道理。
  mcpUsable: 0
}

/**
 * Codex 跑在这种节点上的能力矩阵。机器那一半(文件 / Git / 终端 / 运行 / 预览)和引擎无关,照抄上面那份;
 * 引擎那一半以本机那份 `CODEX_CAPS`(codex/codex-driver.ts)为准,只写不同的几位。
 */
const CODEX_NODE_CAPS: HarnessCaps = {
  ...COLIMA_NODE_CAPS,
  // usage 说的是 Claude 账号的套餐窗口;Codex 自己的额度走 engineUsage(节点 RPC `engine.usage`)。
  usage: false,
  engineUsage: true,
  // Codex 不吃 Claude 的 plugin / 技能格式,同本机。
  skills: false
}

/** Cursor 在这种节点上:引擎那一半以本机的 `CURSOR_CAPS`(cursor/cursor-driver.ts)为准。 */
const CURSOR_NODE_CAPS: HarnessCaps = {
  ...COLIMA_NODE_CAPS,
  usage: false,
  engineUsage: false,
  sideQuestion: false,
  stopTask: false,
  skills: false
}

/** 这种节点上每个引擎各自的能力矩阵。没有 driver 的引擎回 Claude 那份 —— 建 driver 时另有一道闸会拦。 */
export function nodeCaps(runtime: HarnessRuntime): HarnessCaps {
  if (runtime === 'codex') return CODEX_NODE_CAPS
  return runtime === 'cursor' ? CURSOR_NODE_CAPS : COLIMA_NODE_CAPS
}

// (`COLIMA_HARNESS` 在本文件顶部 —— 它是节点侧的字面量,不查表,理由见那段注释。)
