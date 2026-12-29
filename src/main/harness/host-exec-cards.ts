// ─────────────────────────────────────────────────────────────────────────────
// host-exec-cards —— 宿主执行通道弹给人看的**两张权限卡**长什么样(纯构造函数)。
// MAIN PROCESS ONLY(跑在这台 mac 上)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 从 host-exec.ts 原样搬出来的(2026-10-31,优化方案 A3「纯函数先拆」)。这里只决定卡片的
// **内容和按钮档位**;卡什么时候弹、批准记在哪张表里(`alwaysAllowed`)、「四档 allow 都算批准」
// 那条白名单,全在 host-exec.ts 的 runner 里 —— 那些是状态和判定,不是卡片本身。
//
// 两张卡对应两道不同的闸,别合并着读:
//  · {@link hostExecPermissionRequest} —— 闸 ④,可以被人免掉(「本次运行始终允许」/「永久允许」);
//  · {@link hostExecSudoConfirmRequest} —— 闸 ②-forceAsk(裸 sudo/doas),**永远不能**免掉。
//
// ⚠️ 调用方照旧从 `./host-exec` import(那边原样 re-export)。

import { HOST_EXEC_PERM_TOOL } from '../../shared/host-exec'
import type { PermissionRequest } from '../../shared/agent'

/**
 * 权限卡(§6.3)。三样东西必须在上面,一样都不能省:
 *  1. **命令全文** —— 不截断、不摘要。摘要过的命令等于没给人看。
 *  2. **「这台 mac」四个字** —— 这条通道和别的权限卡的唯一区别就在这:它跳出了沙箱。
 *  3. **cwd 全路径** —— 人得能一眼认出这是镜像目录、不是他正在改的那份。
 *
 * ── 放行粒度:2026-09-02 由用户拍板放开(原先只有「这一次 / 拒绝」两档)────────────
 * 原来的论证是「以后都允许 = 把这台机器的 shell 常开给容器里的 agent」。那句话仍然是**对的**,
 * 但它衡量的是一个这条通道**本来就没有**的收益 —— §7 早写明:开了通道,沙箱隔离归零,
 * `npm run e2e` 跑的就是她刚写的那份代码。真正剩下的是**红线**(闸 ②,一条都没少)和
 * **审计**(§6.5,免问时照样写全文 —— 写在「开始」那条上,见 runner 里的 audit)。
 *
 * 换来的是消掉一种真实的失效:一轮排查是「跑 e2e → 单跑探针 → 改一行 → 再跑」,四次点头。
 * 被打断四次的人不会更仔细地读第四张卡,他会开始无脑点 —— 那才是权限卡失效的方式。
 *
 * 两档都给,让人自己选范围:
 *  · `allowAlways` → 「本次运行始终允许」:进程内记住,**关掉 Selena 就忘**(runner 的 Set)。
 *  · `persistRule` → 「永久允许」:写进 设置 → 模型 → 额外放行的工具,重启后仍生效,
 *    而且**在那儿看得见、删得掉** —— 比一个只存在于某张卡片记忆里的批准诚实。
 *    想收窄成"只免问某类命令"就手写参数限定规则:`run_on_host(npm run e2e*)`(runner 会把
 *    命令全文当 arg 传给匹配器)。
 */
export function hostExecPermissionRequest(opts: {
  runId: string
  requestId: string
  command: string
  why?: string
  cwd: string
}): PermissionRequest {
  const why = opts.why?.trim()
  return {
    runId: opts.runId,
    requestId: opts.requestId,
    tool: HOST_EXEC_PERM_TOOL,
    title: '在你这台 mac 上跑一条命令',
    // ⚠️ 纯文本,**别写 markdown**:`perm-card__summary` 是一个 `<p>{req.summary}</p>`,
    //    `**这台 mac**` 会原样显示成带星号的字。
    summary:
      `节点请求在你这台 mac 上执行一条命令 —— 不是在它自己那个容器里。` +
      `工作目录是验证镜像 ${opts.cwd},那是一份只读副本,不是你正在改的代码。` +
      (why ? `\n它说这么做是为了:${why}` : ''),
    // 'irreversible' 不是说这条命令不可撤销 —— 是说**这个决定**的性质:它把一条命令放到了
    // 沙箱外面。UI 对 irreversible 标红,这里正该标红。
    danger: 'irreversible',
    technical: `命令:${opts.command}\n工作目录:${opts.cwd}\n执行位置:本机(macOS 控制面),不是执行节点`,
    // 「本次运行始终允许」。⚠️ 这一档的**缓存在 runner 里**(alwaysAllowed),不在 always-allowed.ts
    // 那张表 —— 这张卡不走 canUseTool / ApprovalBroker,它是控制面自己发的,那张表看不见它。
    allowAlways: true,
    // 「永久允许」。规则字符串和上面的 `tool` **必须是同一个** —— ipc-context 弹卡前拿
    // `request.tool` 判 deny 名单,而 runner 拿这同一个名字判 allow 名单。两处不一致的下场是
    // 「永久允许」写进去了却不生效,而且没有任何地方看得出来。
    persistRule: HOST_EXEC_PERM_TOOL
  }
}

/**
 * 闸 ②-forceAsk 专用的确认卡(P3,2026-10-20,需求文档 §10 决策项 1)——裸 sudo/doas 降级后
 * 「每次都要人工确认」的那一步,和上面 `hostExecPermissionRequest`(闸 ④)是两张不同的卡:
 *
 *  · **没有 `allowAlways`**(`false`)、**没有 `persistRule`** —— UI 不会画出「本次运行始终
 *    允许」/「永久允许」按钮。就算哪天 UI 出 bug 画出来了,ipc-context 的 `requestPermission`
 *    也只在 `decision.persistRule` 真的存在时才会落盘(见它的实现),这张卡从源头上就没给。
 *  · 不复用闸 ④ 的 `approve` 回调 —— 那条路接了 `askPolicy`/`alwaysAllowed`,「不再问我」
 *    放的恰恰是这一步;这张卡单独直连 `ctx.ask`,不沾那两张免问表一下。
 *
 * `tool` 仍然填 `HOST_EXEC_PERM_TOOL`:只是为了让「永不允许」名单(ipc-context 的 deny 检查)
 * 挡得住它——host-exec 整条通道被禁的时候,这一步也该被挡,而不是独立地开一个后门。
 */
export function hostExecSudoConfirmRequest(opts: { runId: string; requestId: string; command: string }): PermissionRequest {
  return {
    runId: opts.runId,
    requestId: opts.requestId,
    tool: HOST_EXEC_PERM_TOOL,
    title: '这条命令要在你这台 mac 上申请管理员权限',
    summary:
      `节点想在你这台 mac 上执行一条带 sudo/doas 的命令 —— 这会拿到超出沙箱的系统权限,` +
      `风险比普通命令高,所以每次都需要你手动确认,无法设为「此类免问」。`,
    danger: 'irreversible',
    technical: `命令:${opts.command}\n执行位置:本机(macOS 控制面),不是执行节点`,
    allowAlways: false
  }
}
