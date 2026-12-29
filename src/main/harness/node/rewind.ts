// ─────────────────────────────────────────────────────────────────────────────
// 节点侧的「回退一段**没在跑的**会话」—— `sessions.rewind` 这条 RPC 的真身。
// 跑在执行节点(colima VM)内:纯 Node、零 electron。  (设计文档 §3.3 / P2)
// ─────────────────────────────────────────────────────────────────────────────
//
// 它是 mac 侧 `main/agent.ts:rewindResumed` 的**对位实现**,处境一模一样:历史标签(从历史侧栏
// 点「继续」开出来、还没发过话)手上**没有会话对象**,而 `rewindFiles` 只在 `query()` 返回的 `q`
// 上有。所以起一个瘦 query、打一次控制请求、用完就 abort。
//
// ── 为什么这件事必须在节点上做 ────────────────────────────────────────────────────
// 两样东西都在这台 VM 上:那份 jsonl(节点里的 CLI 自己写的,在 `~/.claude/projects/<slug>/`)
// 和要被还原的工作区文件。控制面在 mac 上对着一条 VM 路径调 `rewindFiles`,CLI 会如实地回一句
// `No conversation found with session ID: …` —— 一句**答错了问题**的真话,而它和"真的没有这段
// 会话"长得一模一样。
//
// ── ⚠️ 它和 mac 那份是**两份代码**,别让它们漂 ─────────────────────────────────────
// 不能 import 复用:`agent.ts` 是 electron 主进程的东西(app / mac-store / 设置页那一摊),
// 而这个 bundle 里一行 electron 都不许有。所以这里逐字段照抄,并刻意**不**另编文案 ——
// 同一个失败在两台机器上说两句不同的话,是这套双实现最容易长出来的病。
// 真正的差别只有两处,都是环境差异、不是策略差异:
//   ① 不带 `sdkEnvOptions()` —— 那是 mac 设置页里的服务地址/令牌/模型槽位,VM 有它自己的登录态
//      (进程 env 里的 `CLAUDE_CODE_OAUTH_TOKEN`,由 colima-node.ts 起节点时 export)。
//   ② 多一句 `strictMcpConfig: true` —— 和 headless-query-driver 的主会话同一条纪律(Selena
//      owns policy,盘上的 MCP 配置一律不吃)。
//
// ── 实测结论(mac 侧 2026-08-19,`agent.ts:rewindResumed` 顶注有整段)────────────────
//   · **不用推任何消息**:`rewindFiles` 是控制通道上的请求,`init` 都还没来就能应答。
//   · **也不用消费消息流**:不 `for await` 它照样返回。
//   · **cwd 必须是这条会话所属项目的目录** —— CLI 按 cwd 算项目 slug 去找那份 jsonl。
//   · 耗时 7.7–8.4s(大头在算 diff),**VM 里更慢** —— 这就是 remote-client 那边 `call` 要按类型
//     给超时的由来(rewind 类 90s,见 remote-client.ts 的 `TIMEOUT_MS`)。

import { query, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RewindPreview } from '../../../shared/agent'
import { rewindWithFileList, toFriendlyError } from '../../agent-helpers'

/**
 * 回退(或干跑预览)一段没在跑的会话。**永不抛** —— 失败一律变成 `canRewind:false` + `error`。
 *
 * ⚠️ `dryRun` 是这条路上最要命的一格,而且它**必须由调用方原样给**:预览和真回退共用这一个
 *    函数、也共用那一条 RPC op。这里**故意不给默认值**(参数是必填的),因为"漏传一个布尔"
 *    的下场是"点了预览、文件已经被改了",而界面上没有任何区别。
 *
 * 回的形状和 mac 侧 `rewindResumed` **完全一致**(`RewindPreview`):真回退那一支也回文件清单和
 * 行数,由控制面自己收窄成 `{ok, filesChanged: n}`。两条路一个形状,省掉一次两侧各猜一遍。
 */
export async function rewindDetached(opts: {
  /** 项目在**这台节点上**的绝对路径。 */
  cwd: string
  sessionId: string
  userMessageId: string
  dryRun: boolean
}): Promise<RewindPreview> {
  const { cwd, sessionId, userMessageId, dryRun } = opts
  const abortController = new AbortController()
  // 永不 yield 的输入流:这段会话只用来打一次控制请求,不发消息。
  // eslint-disable-next-line require-yield
  const idle = (async function* (): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((resolve) => {
      if (abortController.signal.aborted) return resolve()
      abortController.signal.addEventListener('abort', () => resolve(), { once: true })
    })
  })()
  // 兜底:CLI 起不来 / 控制请求没人应 ⇒ 别把这条 RPC 挂死(节点这侧挂住 = 控制面转圈)。
  // 60s 同 mac 侧,照实测 8s 留的余量。⚠️ 它必须**小于**控制面那侧 rewind 类的 90s,否则
  // 超时永远先在控制面那边发生,而这个子进程还在 VM 里跑着。
  const timer = setTimeout(() => abortController.abort(), 60_000)
  try {
    const q: Query = query({
      prompt: idle,
      options: {
        cwd,
        abortController,
        resume: sessionId,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        includePartialMessages: false,
        // 这两条是检查点机制的开关,必须和 headless-query-driver 的主会话一致 ——
        // 少了 CLI 不认那些 uuid(那边 Options 里有整段说明)。
        enableFileCheckpointing: true,
        extraArgs: { 'replay-user-messages': null },
        settingSources: [],
        strictMcpConfig: true
      }
    })
    // 真回退那一支经 `rewindWithFileList`(先干跑拿清单、再真回退,共用这一个 q):
    // 非 dryRun 的返回里没有 `filesChanged`(B7,helper 顶注有整段)。
    if (!dryRun) {
      return await rewindWithFileList((dry) => q.rewindFiles(userMessageId, dry ? { dryRun: true } : undefined))
    }
    const r = await q.rewindFiles(userMessageId, { dryRun: true })
    return {
      canRewind: r.canRewind,
      filesChanged: r.filesChanged ?? [],
      insertions: r.insertions ?? 0,
      deletions: r.deletions ?? 0,
      ...(r.canRewind ? {} : { error: r.error ?? '无法回退到该版本。' })
    }
  } catch (err) {
    return { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: toFriendlyError(err) }
  } finally {
    clearTimeout(timer)
    // 用完就收 —— 这个子进程不该活过这一次调用。
    abortController.abort()
  }
}
