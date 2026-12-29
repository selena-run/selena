// ─────────────────────────────────────────────────────────────────────────────
// host-exec —— 宿主执行通道的**控制面 runner**。MAIN PROCESS ONLY(跑在这台 mac 上)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 它兑现 设计文档 §2.2/§4:VM 里的 agent 通过 MCP 工具 `run_on_host` 请这台 mac
// **同步代码 → 装依赖 → build → 跑那条命令 → 把尾巴回传**。方向和这个仓库里其它所有东西都
// 相反 —— 别处是「控制面把活派给执行面」,这里是「执行面反过来请控制面动手」。所以本文件里
// 每一道闸都是**控制面自己的闸**,一条都不能挪到节点那侧去判(节点是被 agent 直接驱动的,
// 它说什么都不算数)。
//
// ── 四道闸,顺序不能变,全在起进程之前 ────────────────────────────────────────────
//   ① caps.hostExec 为 false          → 'caps-off'
//   ② isRedlineBash(command).blocked  → 'redline'
//   ③ 派生的镜像路径撞上真项目          → 'bad-verify-dir'
//   ④ 权限卡未批准                     → 'denied'
//
// **红线必须在权限卡之前**:弹一张「要不要 sudo 一下」的卡片,就是在训练人对卡片点「是」。
// 权限卡放最后,因为它是唯一阻塞等人的一步 —— 前三道能立刻回绝的,就别先占着人。
//
// ⚠️ **闸 ④ 可以被人自己免掉**(2026-09-02:「本次运行始终允许」/「永久允许」,理由写在
//    `hostExecPermissionRequest` 的头注)。免掉的**只有闸 ④** —— 前三道跳不过,sudo 仍然
//    永不执行,审计仍然写命令全文。别把这条读成"开了免问就什么都不判了"。
//
// ⚠️ **闸 ② 对裸 sudo/doas 窄了一个口**(2026-10-20,P3,见需求文档 §10 决策项 1):
//    `isRedlineBash` 把裸 sudo 降级成了 `forceAsk`(每次必须人工确认,不再是硬拒,见
//    `permission-core.ts` 的注释)。这条通道接住它的办法是 `o.confirmSudo` —— 一个**独立于
//    闸 ④**的确认步骤,直接调 `ctx.ask`,卡片**没有**「本次运行始终允许」/「永久允许」按钮
//    (`hostExecSudoConfirmRequest` 的 `allowAlways: false` + 不给 `persistRule`),也**不**
//    经过 `askPolicy`/`alwaysAllowed` 这条闸 ④ 专用的免问通道 —— 这一步的批准**从不落盘、
//    从不缓存**,下一条裸 sudo 命令照样要问一遍。组合了其他红线的 sudo(`sudo rm -rf /`)
//    仍然在 `forceAsk` 判定之前就被 `isRedlineBash` 硬拒,这里接不到。
//    `confirmSudo` 缺席(今天只有工具条的 `createHostPrep` 没接这条路)时 fail-closed 回老
//    行为:硬拦,不放行 —— 没有确认通道就不能当作"确认过了"。
//
// ⚠️ **确认过关之后,密码怎么喂给 sudo 是 B 族**(2026-10-20,P3,见需求文档 §7.4):这条通道
//    的命令本来就跑在我们自己起的 pty 里(`HostTermIo`),不需要 askpass socket 那一套 ——
//    直接往 pty 写密码就行,所以是「B · pty 期待」,不是 L/N/S 用的「A · askpass 注入」。
//    `watchPty` 的轮询循环(本来只为判"进 exec 阶段了没")顺带认提示符:只有①命令里真有裸
//    sudo、②静默超过阈值、③尾行撞上提示符白名单,三条都成立才弹卡问密码 —— 到超时就当没
//    发生,不强出头。重试次数(3 次)用光就不再问,交回给跑在 pty 里的那条命令自己处理失败。
//
// ⛔ **没有并发闸,这是拍板的结果不是漏了**(2026-08-25):在这台 mac 上直接开两个会话跑 e2e,
//    今天就会互相抢端口和临时目录 —— 通道没让这件事变糟,加个闸只是把一个既有问题挂到新功能
//    名下。但 rsync 那一步有一把**进程内互斥锁**(只锁同步、不锁执行、不拒绝任何请求),
//    以及一个「我跑的过程中镜像被另一次同步换过」的检测 → 走 warnings 如实说,不装没事。
//
// ── 为什么是「验证镜像」而不是直接跑在某个真项目目录里 ───────────────────────────────
// 镜像是 rsync 拉下来的**只读副本**:agent 在那边改了文件没有意义(下一次 --delete 就没了),
// 而它也就没法借这条通道改你正在编辑的代码。派生规则写死、不做配置项(§2.2 决策 ①),并且
// 派生结果一旦等于/包含任何一个已注册项目的 dir 就**直接拒、连 rsync 都不发** —— 那一步带
// `--delete`,认错目录的代价是清空你的工作区。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { isRedlineBash, matchesAnyToolRule, type GatePerms } from '../permission-core'
import { containsBareSudo, localCredentialTarget } from '../sudo-askpass'
import { beginSshAskpassSession, type SshAskpassSession } from '../sudo-askpass-ssh'
import { sudoTargetOf } from '../../shared/sudo-target'
import type { RunKind } from '../../shared/run-commands'
import { collectArtifacts } from './host-exec-artifacts'
import {
  coerceArtifactGlobs,
  coerceHostExecSync,
  HOST_EXEC_PERM_TOOL,
  HOST_EXEC_TAIL_CHARS,
  HOST_EXEC_TAIL_LINES,
  tailOf,
  type HostAuditGuard,
  type HostExecRequest,
  type HostExecResult,
  type HostExecSync,
  type HostSyncPhase
} from '../../shared/host-exec'
import type { PermissionDecision, PermissionRequest, SudoAskpassRequest } from '../../shared/agent'
import { agentShellNoteLine, type AgentShellState } from '../../shared/agent-shell'
import type { ColimaTarget } from './colima-node'
import {
  buildRsyncArgs,
  reuseWarning,
  shouldReuseMirror,
  verifyDirConflict,
  verifyDirFor,
  WORKSPACE_ROOT
} from './host-exec-mirror'
import {
  buildHostExecScript,
  classifyFailure,
  endsWithSudoPrompt,
  extractFailures,
  lastPhase,
  procSpawnOptions,
  scriptShellArgs
} from './host-exec-script'
import { hostExecPermissionRequest, hostExecSudoConfirmRequest } from './host-exec-cards'

// ── 搬出去的纯函数,原样转出口 ─────────────────────────────────────────────────────
//
// 2026-10-31(优化方案 A3):不碰 IO、不持有状态的那几类 —— 镜像路径与 rsync 参数、准备脚本与
// 输出判读、两张权限卡 —— 搬进了同目录的三个文件。这里**原样 re-export**,于是:
//  · 所有调用方(run-ipc / verify-ipc / registry / remote-client …)一行 import 都不用改;
//  · `verify-ipc.test.ts` 按 `./harness/host-exec` 这个路径 mock `verifyDirFor`,那份 mock 照旧生效。
// 本文件留下的是**有状态 / 起进程**的那一半:同步锁与序号、免问表、runProc、watchPty、runner、
// 后台把手的控制器。
export {
  buildRsyncArgs,
  reuseWarning,
  shouldReuseMirror,
  verifyDirConflict,
  verifyDirFor
} from './host-exec-mirror'
export {
  buildHostExecScript,
  classifyFailure,
  extractFailures,
  lastPhase,
  loginShellArgv,
  procSpawnOptions,
  scriptShellArgs,
  type HostExecPhase
} from './host-exec-script'
export { hostExecPermissionRequest, hostExecSudoConfirmRequest } from './host-exec-cards'

// ── 输出落到底部面板的那层接口 ────────────────────────────────────────────────
//
// ⚠️ **接口定义在这里、真身在 host-term.ts**,这个方向不能反过来:真身要
// `import { BrowserWindow }`,而本文件必须能在 vitest 里直接跑(那 30 条单测全是进程内的)。
// 反着写的话,一个 `import { hostTermId } from './host-term'` 就会把 electron 拉进来,
// 整份单测当场全废 —— 而症状是一句和本功能毫无关系的模块解析错误。

/**
 * host-exec 要的那几个动作。**只有这四个** —— 接口窄一点,单测里的假实现就好写,
 * 也就不会有人为了图方便把 electron 的东西漏进 runner。
 */
export interface HostTermIo {
  /**
   * 起一路 pty 跑 `command`,cwd 是那份验证镜像。
   *
   * @returns false = 起不来(没有窗口 / 同 id 已经在跑)。**不是异常** —— 关着窗口用手机
   *          跟她说话时就是这样,调用方必须有降级路径。
   */
  start(opts: {
    termId: string
    cwd: string
    command: string
    /** 用这个 shell 执行 `command`(设置里的 agent shell,已解析的绝对路径)。缺席 = `$SHELL`。 */
    shellFile?: string
    label: string
    /** 长驻(dev server / watch):tab 不显示退出码,并且开 URL 嗅探。 */
    longRunning: boolean
    onExit(info: { code: number; reason: 'exit' | 'signal' }): void
  }): boolean
  /** 用户可见的「停止」那条路(会保留输出)。 */
  stop(termId: string): void
  /** 这一路到现在为止的输出原文(带 ANSI)。活的和刚结束的都查得到。 */
  output(termId: string): string
  alive(termId: string): boolean
  /**
   * 往这一路 pty 的 stdin 写字节(P3,B 族密码注入,需求文档 §7.4)。**只给 watchPty 内部的
   * 密码探测用**,不是一个通用的"代她敲键盘"接口。
   *
   * 写入路径自己就要是静默的,三件事一样都不能漏(sudo 读密码时通常会关回显,但**不能依赖
   * 这一点**——同一句话 §6.5 已经对 askpass socket 那条路说过一遍):
   *  · 不进 `output(termId)` 的缓冲(密码不能跟着下一次 `io.output()` 被读出来);
   *  · 不广播给渲染层(底部面板看不出「刚才有人往这儿写过东西」);
   *  · 不进日志(含调试日志)。
   *
   * @returns false = 这一路已经不在了(进程退出 / 窗口关掉),调用方不必重试 —— 写不进去
   *          等同于这次密码请求白做了,不是异常。
   */
  write(termId: string, data: string): boolean
}

/**
 * 一路宿主执行在渲染层那边的身份。广播出去,渲染层据此**分流**:
 *  · `longRunning` —— 底部面板多一个 tab(停止按钮、`watchUrl` 开预览都是面板的语义);
 *  · 其余(短命令)—— 挂到时间线上那张 `run_on_host` 工具卡里(见 renderer/host-run-claim.ts)。
 */
export interface HostTermTab {
  termId: string
  /** 这段会话所属的项目(渲染层按它归组)。拿不到就空串 —— tab 照样画得出来。 */
  projectId: string
  /**
   * 这一路属于**哪段对话**(= 渲染层的 tab id,也就是事件流里的 runId)。
   *
   * 少了它,渲染层要在所有会话的时间线里找那张工具卡 —— 两段对话同时让她跑命令时就是
   * 掷骰子。有了它,搜索范围就是一段会话内部。
   */
  runId: string
  /**
   * 命令全文。**配对的键**,不能拿 `label` 替 —— 那是它的 40 字截断版,
   * `node e2e/x-probe.mjs --only=a` 和 `--only=b` 截出来一模一样。
   */
  command: string
  label: string
  kind: RunKind
  longRunning: boolean
}

/**
 * 宿主执行那一路 pty 的 termId。**和 run-ipc 的 `run-<pid>-<cid>` 刻意不同前缀**:
 * 那条编法的语义是"同一条命令只能有一路"(靠 Map 的 key 天然保证),而宿主执行会连着跑
 * 好几条不同的命令,共用一个 id 会让第二条**静默地**起不来。
 */
export function hostTermId(runId: string, seq: number): string {
  return `hostexec-${runId}-${seq}`
}

/**
 * 这个把手是我们自己发出去的吗?**这是一道真闸,不是形状校验**。
 *
 * `check`/`stop` 的参数直接来自 agent。不判前缀的话,她递一个 `run-<项目>-<命令>` 过来就能
 * 停掉**用户自己在底部面板里跑的那条命令** —— 那是一次她完全没有权限做、而且看起来像是
 * "面板自己抽风"的操作。所以只认 `hostTermId` 那个模子,别的一律不认。
 */
export function isHostRunHandle(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 200 && /^hostexec-[A-Za-z0-9_.:-]+$/.test(v)
}

// ── 常量 ──────────────────────────────────────────────────────────────────────

/** 准备阶段(rsync + npm ci + build)的钟。首次跑必然触发 npm ci,几分钟起步,所以给得宽。 */
export const DEFAULT_PREPARE_TIMEOUT_MS = 20 * 60_000

/**
 * 执行阶段(那条命令本身)的钟。**和准备阶段刻意不合成一把**(§10 未决 #7 已定):
 * 合成一把的下场是第一次跑(必然 npm ci)被判成 timeout,而那不是超时,是正常的冷启动。
 *
 * ⚠️ 这把钟是**唯一真正起作用的钟**(§10.1 已核实:in-process `sdk` type 的 MCP 工具调用
 *    被空闲钟豁免,硬墙钟默认 ≈27.8 小时)。我们不掐就没人管 —— 一条 `npm run e2e` 卡死,
 *    那个 tool_use 会挂到天荒地老。
 *
 * 数值**未校准**:第一次真跑完 e2e 再按实测调。15 分钟是「本仓 e2e 全量跑完 + 一倍余量」的估。
 */
export const DEFAULT_EXEC_TIMEOUT_MS = 15 * 60_000

/** SIGTERM 之后等多久补 SIGKILL。给测试框架一点收尾(写报告、关浏览器)的时间。 */
const KILL_GRACE_MS = 3_000

/** 输出在内存里留多少 —— 尾巴只要 24k 字符,留两倍够裁,再多是白占内存(e2e 能吐上百 MB)。 */
const OUTPUT_KEEP_CHARS = HOST_EXEC_TAIL_CHARS * 2

// ── rsync 互斥 + 「跑的过程中镜像被换过」检测 ──────────────────────────────────────

/** 每个镜像目录一条同步队列。只锁同步,不锁执行 —— 不拒绝任何请求,只让 rsync 排队。 */
const syncQueues = new Map<string, Promise<unknown>>()
/** 每个镜像目录同步过几次。执行前记一次、执行后比一次:不等 = 有人在我跑的时候换了文件。 */
const syncSeqs = new Map<string, number>()
/**
 * 每个镜像目录**上一次同步完成的时刻**(`Date.now()`)。只给 `reuseWarning` 用。
 *
 * ⚠️ 和 `syncSeqs` 一样是**进程内**的簿记,重开一次 app 就归零 —— 所以读不到时要如实说
 * 「不知道多旧」,**不许退化成 0**(那会被读成"刚同步的",正好是这条警告要防的误读)。
 * 判「要不要跳过同步」仍然只看镜像在不在盘上(见 `shouldReuseMirror` 的头注),这张表
 * 不参与那个判定。
 */
const syncedAt = new Map<string, number>()

/**
 * 「本次运行始终允许」按下过的引擎(闸 ④ 的会话级免问)。
 *
 * **module 级而不是 runner 的闭包**:远程连接断掉时 registry 会驱逐 driver 缓存、下次派活重新
 * `buildRemoteDriver` ⇒ 重新 `createHostExecRunner`。放闭包里的话,一次网络抖动就把人刚给的
 * 批准悄悄忘了,而他看到的只是"怎么又问我一遍"。这一档的承诺是「关掉 Selena 才忘」,
 * 那就得活在进程上,不是活在某个连接上。
 *
 * 按 harnessId 分:这台引擎的批准不该顺带把另一台也放开(「我信不信任这一台」本来就是逐台的,
 * 见 `Harness.hostExec`)。
 */
const alwaysAllowed = new Set<string>()

/** 没有 harnessId 时的键(单测、以及以后可能出现的第二种承载)。 */
const DEFAULT_GRANT_KEY = '(default)'

function withSyncLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = syncQueues.get(dir) ?? Promise.resolve()
  // `.then(fn, fn)` 两个分支都是 fn:**前一次同步失败不该卡住后一次**(否则一次 rsync 报错
  // 会让这个镜像目录从此再也同步不了,直到重启 app)。
  const mine = prev.then(fn, fn)
  syncQueues.set(dir, mine.catch(() => undefined))
  return mine
}

// ── 准备阶段(两条路共用)────────────────────────────────────────────────────────
//
// 「四道闸 + rsync」这一段被 **agent 那条路(run_on_host)** 和 **工具条那条路(run:start)**
// 共用。抽出来不是为了少写几行:两份实现的下场是闸的顺序在其中一份里悄悄漂了 —— 而闸的
// 顺序正是这套东西唯一的安全性质(见文件头)。
//
// 唯一的差别在**闸 ④**,所以它做成一个可选的钩子 `approve`:
//   · agent 那条路传的是权限卡(她开口要的东西,人没看过);
//   · 工具条那条路**不传** —— 人刚刚亲手点了那个按钮,再弹一张「要不要执行你刚点的东西」
//     是在训练人无脑点「是」。它的同意在更上一层(每项目一次,run-ipc 里记),而闸 ②(红线)
//     一条都没少:红线拦的是命令内容,和谁点的无关。

/**
 * 「这件事发生过」——**只留痕,不进会话时间线**。
 *
 * 和 `audit` 的分工是一条线:**运行卡(`HostRunBox`)上看得见的,一律走这儿**。
 * 状态类的四样(同步完成 · 耗时 / 复用镜像 / 退出码 / 转后台)卡上分别是
 * `syncText` 的「已同步 · 0.2s」「未同步 · 沿用上次的镜像」和 `status` 的「退出码 N」
 * 「仍在后台跑」—— 再发一条 notice 只是把同一句话在同一屏上说第二遍,而且是用一个
 * **别处专门用来报错/报一次性状态**的气泡去说(见 `audit` 那条的 ⚠️)。
 *
 * ⚠️ 代价说清楚:`verifyDir` 和 `handle` 这两个值卡上没有,现在只在主进程日志里。
 *    它们是排错用的,不是"她在我机器上跑了什么"那个审计问题的答案 —— 后者由
 *    「开始」那条(命令 + why + cwd)和判定类那几条兜着,它们仍然进时间线。
 */
function trace(line: string): void {
  console.log(line)
}

/** 准备阶段要的那几样(两条路各自的 registry 接线里长得一样)。 */
export interface HostPrepDeps {
  target: () => Pick<ColimaTarget, 'sshConfig' | 'host'>
  hostExecEnabled: () => boolean
  knownProjectDirs: () => string[]
  workspaceRoot: string
  prepareTimeoutMs: number
}

export type HostPrepError = 'caps-off' | 'redline' | 'bad-verify-dir' | 'denied' | 'sync-failed' | 'timeout'

export type HostPrepResult =
  | {
      ok: true
      verifyDir: string
      seq: number
      /**
       * 这一趟**跳过了同步**(`sync=reuse` 命中)。调用方必须把它如实转成 `warnings` ——
       * 理由见 `reuseWarning` 的头注:今天这个事实只走给人看的那条路(`onSync`),
       * 而选错 `reuse` 的恰恰是 agent,它什么都看不到。
       */
      reused?: true
      /** 镜像上次同步距今多久(毫秒)。`null` = 这个进程没同步过它(重开过 app),不是"刚同步的"。 */
      syncedAgoMs?: number | null
    }
  | { ok: false; error: HostPrepError; message: string; code?: number | null }

/** 形状在 `shared/host-exec.ts`(三方共用的词汇表)。 */
export type { HostSyncPhase }

/**
 * 四道闸 + 把代码从执行节点 rsync 到验证镜像。成功时给出镜像路径和**这次同步的序号**
 * (调用方留着,跑完再比一次:不等 = 我跑的过程中有人换过这份镜像)。
 */
async function prepareVerifyDir(
  deps: HostPrepDeps,
  o: {
    command: string
    nodeDir: string
    signal: AbortSignal
    /** 闸 ④。缺席 = 这条路的同意在别处给过(见上面那段)。 */
    approve?: (verifyDir: string) => Promise<{ ok: boolean; message?: string }>
    /**
     * 闸 ②-forceAsk 专用(P3,见文件头和 `hostExecSudoConfirmRequest` 的注释)。只有
     * `isRedlineBash(command)` 判出 `forceAsk`(裸 sudo/doas)时才会被调用 —— 组合了其他红线
     * 的 sudo 在 `isRedlineBash` 里就已经硬拒,走不到这儿。**不接受** `askPolicy`/
     * `alwaysAllowed` 那套闸 ④ 专用的免问机制,批准也从不缓存,下一条裸 sudo 命令照样要问。
     *
     * 缺席(今天只有工具条的 `createHostPrep` 没接)= 没有能确认的通道 → fail-closed 维持老的
     * 硬拦行为,不当作"默认批准"。
     */
    confirmSudo?: (command: string) => Promise<{ ok: boolean; message?: string }>
    onOutput?: (chunk: string) => void
    audit?: (line: string, guard?: HostAuditGuard) => void
    /** 缺席 = `'refresh'`,即改动之前的唯一行为。语义全在 `shared/host-exec.ts` 的 `HostExecSync`。 */
    sync?: HostExecSync
    /**
     * 同步那一步的进展({@link HostSyncPhase})。**可选** —— 工具条那条路没有会话可挂,
     * 它不传;agent 那条路拿它往会话卡上画一行「同步代码…/已同步 · 3.4s」。
     */
    onSync?: (info: HostSyncPhase) => void
  }
): Promise<HostPrepResult> {
  const audit = (line: string, guard?: HostAuditGuard): void => o.audit?.(line, guard)

  // ── 闸 ①:能力位 ──────────────────────────────────────────────────────────
  if (!deps.hostExecEnabled()) {
    return { ok: false, error: 'caps-off', message: '这台节点的宿主执行通道没有打开(设置 → 连接 → 节点 →「可请本机执行命令」)。' }
  }

  // ── 闸 ②:红线。**必须在权限卡之前** ──────────────────────────────────────
  const redline = isRedlineBash(o.command)
  if (redline.blocked) {
    // forceAsk = 裸 sudo/doas,降级成「每次必须确认」而不是硬拒(P3,文件头有完整说明)。
    // 接得住这条路的只有 `confirmSudo`;没接就按老行为硬拦 —— fail-closed,不是放行。
    if (redline.forceAsk && o.confirmSudo) {
      const verdict = await o.confirmSudo(o.command)
      if (!verdict.ok) {
        audit(`[host-exec] sudo 确认被拒:${o.command}`, {
          what: '需要管理员权限 · 你没有确认 · 没有执行',
          meta: [{ k: '命令', v: o.command }]
        })
        return { ok: false, error: 'redline', message: verdict.message ?? '这条命令需要管理员权限,你没有确认,没有执行。' }
      }
      audit(`[host-exec] sudo 确认通过(每次都需要,不会被记住):${o.command}`, {
        what: '需要管理员权限的命令 · 你已确认',
        meta: [{ k: '命令', v: o.command }]
      })
      // 过关,继续往下走闸 ③/④ —— 这一步只解决"能不能跑",密码怎么喂给 sudo 是另一回事(P3 task #14)。
    } else {
      audit(`[host-exec] 红线拦截:${redline.reason ?? ''} —— ${o.command}`, {
        what: '红线拦截 · 没有执行',
        meta: [{ k: '命令', v: o.command }, ...(redline.reason ? [{ k: '理由', v: redline.reason }] : [])]
      })
      return { ok: false, error: 'redline', message: redline.reason ?? '这条命令触到了安全红线,没有执行。' }
    }
  }

  // ── 闸 ③:镜像路径自检。撞上真项目就**连 rsync 都不发**(那一步带 --delete)──────
  let verifyDir: string
  try {
    verifyDir = verifyDirFor(o.nodeDir, deps.workspaceRoot)
  } catch (err) {
    return { ok: false, error: 'bad-verify-dir', message: err instanceof Error ? err.message : String(err) }
  }
  const conflict = verifyDirConflict(verifyDir, deps.knownProjectDirs())
  if (conflict) {
    audit(`[host-exec] 镜像路径自检失败:${verifyDir} 与项目 ${conflict} 重叠,已拒绝。`, {
      what: '镜像路径自检没过 · 没有执行',
      meta: [
        { k: '镜像', v: verifyDir },
        { k: '撞上', v: conflict }
      ],
      level: 'error'
    })
    return {
      ok: false,
      error: 'bad-verify-dir',
      message: `验证镜像会落在 ${verifyDir},而它和已注册的项目目录 ${conflict} 重叠 —— 同步那一步带 --delete,继续下去会清空真代码。已拒绝,没有做任何事。`
    }
  }

  // ── 闸 ④:权限卡。唯一阻塞等人的一步,所以放最后 ────────────────────────────
  if (o.approve) {
    const verdict = await o.approve(verifyDir)
    if (!verdict.ok) {
      audit(`[host-exec] 用户拒绝:${o.command}`, {
        what: '你拒绝了这次执行',
        meta: [{ k: '命令', v: o.command }]
      })
      return { ok: false, error: 'denied', message: verdict.message ?? '你拒绝了这次执行。' }
    }
  }

  // ── sync=reuse:原样用现有镜像,不发 rsync ──────────────────────────────────
  //
  // ⚠️ 位置在闸 ④ **之后**。这一档省掉的只有同步那一步,四道闸一条都不少 —— 顺序一漂,
  //    就会变成"这条路可以不弹卡",而闸的顺序是这套东西唯一的安全性质(见文件头)。
  //
  // seq 给**当前那个**(不自增):这一趟没有产生新的同步。于是"我跑的过程中有没有别人换过
  // 这份镜像"那个检测(见 runner 尾巴)照样成立 —— 别人真 rsync 了,seq 就会变,我就报得出来。
  const mirrorExists = existsSync(verifyDir)
  if (shouldReuseMirror(o.sync, mirrorExists)) {
    const at = syncedAt.get(verifyDir)
    // `?? null` 不能省,也不能换成 `?? 0`:见 `syncedAt` 的头注(0 会被读成"刚同步的")。
    const syncedAgoMs = at == null ? null : Date.now() - at
    trace(`[host-exec] 复用现有镜像,没有重新同步(sync=reuse):${verifyDir}`)
    o.onSync?.({ phase: 'reused' })
    // `reused` 往上带,由调用方转成 agent 看得见的 `warnings` —— `onSync` 只到人眼里。
    return { ok: true, verifyDir, seq: syncSeqs.get(verifyDir) ?? 0, reused: true, syncedAgoMs }
  }

  // ── rsync 从 VM 拉 ────────────────────────────────────────────────────────
  // 互斥只包住这一步:两次执行可以并行跑测试(那个问题今天就存在),但两个 rsync 同时对着
  // 同一个目录写 + --delete,结果是不可预测的半份代码。
  // (准备阶段的 `npm ci` 也会撞车 —— 那把锁在脚本里,见 host-exec-script.ts 的 `.deps-lock`。)
  let target: Pick<ColimaTarget, 'sshConfig' | 'host'>
  try {
    target = deps.target()
  } catch (err) {
    return { ok: false, error: 'sync-failed', message: err instanceof Error ? err.message : String(err) }
  }
  let mySeq = 0
  // ⚠️ 计时的起点在这儿,**不在闸 ④ 之前**:你盯着权限卡想三十秒,那三十秒不是同步的成本,
  //    算进去会让「同步了多久」这个数没法用来判断该不该去优化同步。
  //    `withSyncLock` 的排队**算在里面**:对人来说"卡在这一步"就是卡在这一步,排队也是等。
  const syncStart = Date.now()
  o.onSync?.({ phase: 'syncing', ...(mirrorExists ? {} : { first: true }) })
  const syncOutcome = await withSyncLock(verifyDir, async (): Promise<ProcOutcome> => {
    try {
      mkdirSync(verifyDir, { recursive: true })
    } catch (err) {
      // 建不出镜像目录(权限、盘满、路径上有个同名文件)也是同步失败的一种。让它**抛出去**
      // 会变成 runner 的未捕获异常 —— 那边只会兜成一句没头没脑的 spawn-failed。
      return { code: null, out: '', timedOut: false, aborted: false, spawnError: err instanceof Error ? err.message : String(err) }
    }
    const r = await runProc({
      file: 'rsync',
      args: buildRsyncArgs({ target, nodeDir: o.nodeDir, verifyDir }),
      cwd: deps.workspaceRoot,
      timeoutMs: deps.prepareTimeoutMs,
      signal: o.signal,
      ...(o.onOutput ? { onOutput: o.onOutput } : {})
    })
    if (r.code === 0) {
      mySeq = (syncSeqs.get(verifyDir) ?? 0) + 1
      syncSeqs.set(verifyDir, mySeq)
    }
    return r
  })
  const syncMs = Date.now() - syncStart
  if (syncOutcome.aborted) return { ok: false, error: 'timeout', message: '这一回合被停了(同步阶段)。' }
  if (syncOutcome.code !== 0 || syncOutcome.spawnError) {
    audit(`[host-exec] 同步失败(${(syncMs / 1000).toFixed(1)}s):${verifyDir}`, {
      what: '同步代码失败 · 没有执行',
      meta: [
        { k: '镜像', v: verifyDir },
        { k: '耗时', v: `${(syncMs / 1000).toFixed(1)}s` }
      ],
      level: 'error'
    })
    return {
      ok: false,
      error: 'sync-failed',
      message: `把代码从执行节点同步到 ${verifyDir} 失败了。\n${syncOutcome.spawnError ?? ''}\n${tailOf(syncOutcome.out)}`.trim(),
      code: syncOutcome.code
    }
  }
  // 这条 audit 是**量具**,不是装饰:在它之前,「run_on_host 里同步到底占多少时间」这个问题
  // 在仓库里一个数据点都没有,于是"该优化界面还是该优化同步范围"只能靠猜。
  // 现在每一趟都留一个数,真慢的话翻会话记录就看得见。
  trace(`[host-exec] ${mirrorExists ? '同步完成' : '首次同步完成'} · ${(syncMs / 1000).toFixed(1)}s:${verifyDir}`)
  o.onSync?.({ phase: 'synced', ms: syncMs, ...(mirrorExists ? {} : { first: true }) })
  // 记在这儿而不是 rsync 发起时:要回答的是「镜像里的代码有多新」,起点算的是同步**完成**那一刻。
  syncedAt.set(verifyDir, Date.now())
  return { ok: true, verifyDir, seq: mySeq }
}

/**
 * 工具条那条路要的东西:**四道闸(减权限卡)+ rsync**,给出可以直接当 pty 的 cwd 用的镜像路径。
 *
 * 为什么它不复用 `HostExecRunner`:那个 runner 会**盯着进程直到结束**(它要给 agent 一个退出码
 * 和一条 tail)。人点「构建」要的是另一件事 —— 那一路 pty 就活在底部面板里,起来了就该立刻
 * 把手交回去,停止按钮、退出码、输出留存全归面板那套管(和本机项目的按钮**一模一样**)。
 * 硬套 runner 的结果是一次点击把 IPC 挂在那儿等十分钟。
 */
export type HostPrep = (o: { command: string; nodeDir: string; signal?: AbortSignal }) => Promise<HostPrepResult>

export function createHostPrep(deps: {
  target: () => Pick<ColimaTarget, 'sshConfig' | 'host'>
  hostExecEnabled: () => boolean
  knownProjectDirs: () => string[]
  workspaceRoot?: string
  prepareTimeoutMs?: number
}): HostPrep {
  const full: HostPrepDeps = {
    target: deps.target,
    hostExecEnabled: deps.hostExecEnabled,
    knownProjectDirs: deps.knownProjectDirs,
    workspaceRoot: deps.workspaceRoot ?? WORKSPACE_ROOT,
    prepareTimeoutMs: deps.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS
  }
  return (o) =>
    prepareVerifyDir(full, {
      command: o.command,
      nodeDir: o.nodeDir,
      // 没有回合信号可挂时给一个永不 abort 的:这条路的生命周期归底部面板那个 tab,
      // 不归任何一轮对话 —— 人点的按钮不该因为他中断了一段聊天就被掐掉。
      signal: o.signal ?? new AbortController().signal,
      // ⚠️ 工具条那条路**永远 refresh**,而且是显式写出来的、不靠 `sync` 缺席时的默认值。
      //    人点「构建 / 在这台 mac 上跑」时想要的就是他刚改的那份代码 —— 这条路上没有
      //    "去读上一趟的产出"那种用法(那是 agent 才有的场景,见 HostExecSync)。写死在这儿
      //    是为了以后谁动了 prepareVerifyDir 的默认档,这条路不会跟着一起漂。
      sync: 'refresh'
    })
}

// ── 起进程 ────────────────────────────────────────────────────────────────────

interface ProcOutcome {
  code: number | null
  out: string
  /** 我们**自己的定时器**判的超时。⚠️ 不看退出码 —— 信号杀死时 exitCode 常常是 0。 */
  timedOut: boolean
  /** 会话/回合被 abort。 */
  aborted: boolean
  /** 进程根本没起来(ENOENT 之类)。 */
  spawnError?: string
}

function runProc(opts: {
  file: string
  args: string[]
  cwd: string
  timeoutMs: number
  signal: AbortSignal
  onOutput?: (chunk: string) => void
  /** 见 {@link procSpawnOptions}。 */
  env?: Record<string, string>
}): Promise<ProcOutcome> {
  return new Promise<ProcOutcome>((resolvePromise) => {
    let out = ''
    let timedOut = false
    let aborted = false
    let settled = false

    const child = spawn(opts.file, opts.args, procSpawnOptions(opts))

    const killGroup = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, sig) // 负 pid = 整个进程组
      } catch {
        // 已经退了 / 组已不存在:忽略。
      }
    }

    let killTimer: NodeJS.Timeout | undefined
    const stop = (): void => {
      killGroup('SIGTERM')
      killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS)
    }

    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, opts.timeoutMs)

    const onAbort = (): void => {
      aborted = true
      stop()
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })

    const take = (buf: Buffer): void => {
      const chunk = buf.toString('utf8')
      opts.onOutput?.(chunk)
      out += chunk
      if (out.length > OUTPUT_KEEP_CHARS) out = out.slice(-OUTPUT_KEEP_CHARS)
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)

    const settle = (code: number | null, spawnError?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      opts.signal.removeEventListener('abort', onAbort)
      resolvePromise({ code, out, timedOut, aborted, ...(spawnError ? { spawnError } : {}) })
    }

    child.on('error', (err) => settle(null, err.message))
    child.on('close', (code) => settle(code))

    if (opts.signal.aborted) onAbort()
  })
}

// ── 跑那条脚本:优先 pty(进底部面板),没有窗口就降级 ─────────────────────────────

interface ScriptOutcome extends ProcOutcome {
  /** 已经转后台 —— pty 还在跑,`out` 是转的那一刻为止的输出。 */
  detached?: boolean
  /** 转后台时的把手(= termId)。 */
  handle?: string
}

/** 宿主执行 tab 的序号。进程内单调递增就够 —— 它只要在同一个 runId 里不撞。 */
let nextSeq = 0

/**
 * 起一路 pty 并盯着它,直到**四件事之一**发生:进程结束 / 该转后台了 / 墙钟到点 / 这一回合被停。
 *
 * **导出只是为了可测**(和搬去 host-exec-script.ts 的那几个纯函数同一个理由):B 族密码探测(§7.4)整段逻辑都在
 * 这个函数的轮询循环里,不导出就只能通过 `createHostExecRunner` 的整条链路间接测 —— 而那条链
 * 路会先撞上 rsync,单测里没有一台真 VM 可以同步。
 *
 * ⚠️ 转后台时**必须撤掉 abort 监听和墙钟**。后台那一路已经交给底部面板了,它的生命周期归
 *    那个 tab 管 —— 再让这一回合的 `interrupt` 掐得到它,人一按停止就会把自己刚起的
 *    dev server 一起停掉,而他停的明明只是这一轮对话。
 */
export function watchPty(
  io: HostTermIo,
  termId: string,
  o: {
    script: string
    /** 设置里的 agent shell(已解析)。缺席 / null = `$SHELL`。 */
    shellFile?: string | null
    /** 她原样递过来的那条命令(`script` 是包了准备阶段的外壳)。只用来广播,不参与执行。 */
    command: string
    verifyDir: string
    label: string
    detachAfterMs: number
    totalMs: number
    ctx: HostExecContext
  }
): Promise<ScriptOutcome> {
  return new Promise<ScriptOutcome>((done) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let detached = false

    const finish = (r: ScriptOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(wall)
      o.ctx.signal.removeEventListener('abort', onAbort)
      done(r)
    }

    const wall = setTimeout(() => {
      timedOut = true
      io.stop(termId)
    }, o.totalMs)

    const onAbort = (): void => {
      aborted = true
      io.stop(termId)
    }
    o.ctx.signal.addEventListener('abort', onAbort, { once: true })

    const started = io.start({
      termId,
      cwd: o.verifyDir,
      command: o.script,
      ...(o.shellFile ? { shellFile: o.shellFile } : {}),
      label: o.label,
      longRunning: o.detachAfterMs === 0,
      onExit: ({ code }) => finish({ code, out: io.output(termId), timedOut, aborted })
    })
    if (!started) {
      // 没有窗口(手机在用),或者同 id 已经在跑。两种都不是异常,交给调用方降级。
      finish({ code: null, out: '', timedOut: false, aborted: false, spawnError: 'pty-unavailable' })
      return
    }
    o.ctx.announceTab?.({
      termId,
      projectId: o.ctx.projectId ?? '',
      runId: o.ctx.runId,
      command: o.command,
      label: o.label,
      kind: o.detachAfterMs === 0 ? 'dev' : 'test',
      longRunning: o.detachAfterMs === 0
    })

    // B 族密码探测的状态(§7.4)。只有「命令里真有裸 sudo」且「控制面接了凭据总线」才武装 ——
    // 两条有一条不满足,下面的检测代码就永远不会命中,等同于这段逻辑没写过(fail-silent)。
    //
    // ⚠️ P6(2026-10-20,H+S 组合,需求文档 §7.3/§7.4):额外要求「归属判定不是 remote」。
    //    这里的密码一律当成**这台 mac 自己**的(`localCredentialTarget()`,往下看
    //    `askSudoPassword`),`ssh vmB sudo …` 这类命令里的 `sudo` 字面量同样会让
    //    `containsBareSudo` 命中,但那个密码其实该发给 vmB,不是这台 mac —— 这正是 §6.1
    //    要堵的误报。`scope: 'remote'`(ssh 对端 / colima / 插件的远程启动器)一律交给下面按
    //    `sudoTargetOf` 派发的那段逻辑(ssh 走 S 注入器改写命令,colima 今天没有覆盖、
    //    原样放行报错;插件启动器的密码走插件自己的输入步骤),B 族只接「判不出归属或者确实是本机」这两种情况。
    const bareSudoTarget = sudoTargetOf(o.command)
    const promptArmed =
      containsBareSudo(o.command) && !!o.ctx.requestAskpassPassword && bareSudoTarget?.scope !== 'remote'
    let lastOutLen = 0
    let lastChangeAt = Date.now()
    // 已经为"这么长的输出"问过一次了,就别对着同一段静默重复弹卡 —— 用长度而不是文本内容
    // 去重:sudo 答错重试时的提示符文本和第一次**逐字节相同**("Password:"),文本相等判重
    // 会把"它真的又问了一遍"误判成"还是上次那次没结束",字节数的增长才区分得出这是新的一轮。
    let askedAtLen = -1
    let promptAttempt = 0

    const askSudoPassword = async (attempt: number): Promise<void> => {
      const request = o.ctx.requestAskpassPassword
      if (!request) return
      let password: string | null
      try {
        password = await request(
          {
            runId: o.ctx.runId,
            requestId: `${o.ctx.requestId}-sudo-${attempt}`,
            commandPreview: o.command,
            attempt,
            maxAttempts: SUDO_PROMPT_MAX_ATTEMPTS,
            kind: 'sudo',
            // H 注入器的命令恒在**这台 mac** 上跑(host-exec 本来就是"宿主执行"的意思),
            // 不存在 N 注入器那种"判出来在 VM 上"的归属问题,直接填本机身份就是对的。
            target: localCredentialTarget()
          },
          o.ctx.signal
        )
      } catch {
        password = null
      }
      // §6.5 硬性:只记事实(给没给),绝不记密码本身。
      o.ctx.audit?.(`[host-exec] sudo 密码请求(第 ${attempt}/${SUDO_PROMPT_MAX_ATTEMPTS} 次):${password === null ? '取消/失败' : '已提供'}`, {
        what: `管理员密码输入 · ${password === null ? '已取消' : '已提供'}`,
        meta: [{ k: '命令', v: o.command }]
      })
      if (settled || detached || password === null) return
      if (!io.alive(termId)) return
      io.write(termId, `${password}\n`)
    }

    // 转后台的判定:**先等它真的进了执行阶段**,再计时。少了前半句,一次冷启动的
    // `npm ci`(几分钟)会在 20 秒时被当成"已经在跑了",于是她拿着一个"起来了"的结论
    // 去做下一步,而依赖其实还没装完。
    void (async () => {
      let execAt = 0
      while (!settled && !detached) {
        await sleep(PHASE_POLL_MS, o.ctx.signal)
        if (settled || o.ctx.signal.aborted) return
        if (!io.alive(termId)) return // onExit 马上就到,交给它
        const out = io.output(termId)
        if (out.length !== lastOutLen) {
          lastOutLen = out.length
          lastChangeAt = Date.now()
        }
        if (!execAt) {
          if (lastPhase(out) === 'exec') execAt = Date.now()
          continue
        }
        if (
          promptArmed &&
          promptAttempt < SUDO_PROMPT_MAX_ATTEMPTS &&
          out.length > askedAtLen &&
          Date.now() - lastChangeAt >= SUDO_PROMPT_SILENCE_MS &&
          endsWithSudoPrompt(out)
        ) {
          askedAtLen = out.length
          promptAttempt += 1
          void askSudoPassword(promptAttempt)
        }
        if (Date.now() - execAt < o.detachAfterMs) continue
        detached = true
        finish({ code: null, out: io.output(termId), timedOut: false, aborted: false, detached: true, handle: termId })
      }
    })()
  })
}

/**
 * 跑那条脚本。**pty 优先,拿不到就降级** —— 两条路跑的是同一段脚本,所以结果的形状、
 * 失败的分档、哨兵的位置全都一样,不会出现"窗口开着时和关着时报不同的错"。
 *
 * 降级那条路(child_process)没有 tab、停止按钮也够不着它,只能靠回合信号掐 —— 那是
 * 没有窗口时唯一还剩下的东西,不是一个更差的选择,是仅有的选择。
 */
async function runScript(o: {
  script: string
  /** 设置里的 agent shell(已解析)。null = `$SHELL`。**pty 和降级两条路都要用它**,否则窗口开着/关着跑在不同的 shell 里。 */
  shellFile: string | null
  command: string
  verifyDir: string
  label: string
  detachAfterMs: number
  totalMs: number
  ctx: HostExecContext
  seq: number
}): Promise<ScriptOutcome> {
  const io = o.ctx.term
  if (io) {
    const r = await watchPty(io, hostTermId(o.ctx.runId, o.seq), o)
    // `pty-unavailable` 是"这条路今天走不通",不是失败 —— 落回下面那条。
    if (r.spawnError !== 'pty-unavailable') return r
  }
  return runProc({
    ...scriptShellArgs(o.script, o.shellFile),
    cwd: o.verifyDir,
    timeoutMs: o.totalMs,
    signal: o.ctx.signal,
    onOutput: o.ctx.onOutput
  })
}

// ── runner ───────────────────────────────────────────────────────────────────

/** 一次 host-exec 的上下文 —— 由 remote-client 提供(它知道会话,runner 不知道)。 */
/**
 * 名单对一条宿主命令的裁决。`perms` 是这段会话合好的那一份:只看全局和节点两层的话,项目 / 会话层写了
 * 「永不允许」照样直接执行,而且不弹卡 —— 弹卡前那次复判也就轮不到。
 *
 * deny 先判(压过 allow,也压过进程内那份「本次运行始终允许」)。设置文件读不出来时 deny 不全,放行名单
 * 不算数,照常弹卡。
 */
export function hostExecVerdict(command: string, perms: GatePerms): 'exempt' | 'forbid' | null {
  if (matchesAnyToolRule(HOST_EXEC_PERM_TOOL, perms.deny, command)) return 'forbid'
  if (perms.unreadable) return null
  return matchesAnyToolRule(HOST_EXEC_PERM_TOOL, perms.allow, command) ? 'exempt' : null
}

export interface HostExecContext {
  runId: string
  requestId: string
  /**
   * 弹权限卡。就是 `session.handlers.requestPermission`,直通 UI,没有卡片上那个 `allow-all`
   * (只管可逆操作)的旁路。**唯一的例外**是会话级「全放行」开关:开着时控制面不弹卡、直接回
   * `{behavior:'allow', via:'session-allow-all'}`(main/session-allow-all.ts)—— 这一层
   * 看到 `via` 就要补一行审计,因为时间线上再没有那张卡能证明"这次没问人"。
   */
  ask: (req: PermissionRequest) => Promise<PermissionDecision>
  /** 会话/回合信号。abort ⇒ 杀进程组 + 回 timeout。 */
  signal: AbortSignal
  /**
   * 这段会话**此刻**的工具名单(全局 ⊕ 节点 ⊕ 项目 ⊕ 会话),闸 ④ 拿它判免问 / 永不允许。现读:闸 ④ 前面还有一张
   * sudo 确认卡,它挂着的时候名单可能改了。
   */
  perms: () => GatePerms
  /** 节点侧的项目路径(SessionConfig.cwd)—— 派生镜像路径用的唯一输入。 */
  nodeDir: string
  /** 这段会话所属的项目。只用来给底部面板那个 tab 归组,不参与任何判定。 */
  projectId?: string
  /**
   * 输出落到底部终端面板。**缺席就降级**到 child_process(窗口关着、手机在用时就是这样),
   * 那条路人看不到实时输出,但结果照样回得去 —— 静默失败才是最坏的。
   */
  term?: HostTermIo
  /** 多了一路 pty 时叫一声(渲染层据此分流:短命令进会话卡,长跑的进底部面板)。 */
  announceTab?: (tab: HostTermTab) => void
  /**
   * 同步那一步的进展({@link HostSyncPhase})。**在 `announceTab` 之前发** —— 它说的正是
   * 「pty 还没起来的这段时间里在干什么」,而那段今天是界面上唯一的黑洞。
   *
   * 带 `runId` + `command` 两个配对键(和 `announceTab` 同一套):渲染层拿它们找到时间线上
   * 那张工具卡,把状态画在卡里,而不是另起一行通知。
   */
  announceSync?: (info: HostSyncPhase & { runId: string; command: string }) => void
  /** 流式输出。**只有降级那条路用** —— 走 pty 时输出直接进面板,不必再广播一份。 */
  onOutput?: (chunk: string) => void
  /**
   * 审计(§6.5):命令全文 + why + cwd。**这条通道进会话时间线**(remote-client 把它翻成
   * 一条 `notice` 气泡),所以只走「运行卡上看不到、而人需要知道」的那几件事 ——
   * 判定类(红线/名单/拒绝/自检失败/同步失败)、免确认、以及带 why 的那次开始。
   *
   * ⚠️ **状态类不要走这儿**(退出码、转后台、同步完成、复用镜像):那几样 `HostRunBox`
   *    自己就画着(chat-views.tsx 的 status / syncText),再发一条 notice 就是同一件事
   *    说两遍 —— 2026-09-17 用户指着截图问"为什么两个节点样式不一致",根子在这里:
   *    notice 这个机制在别处全是「一次性的状态/错误告知」,只有这儿拿它当逐条流水账用,
   *    一次调用连发三四条。那几条现在走 {@link trace}(只进主进程日志)。
   *
   * 第二个参数是同一件事**给人看的那一面**({@link HostAuditGuard}):`line` 照旧是给日志的
   * 机器串,渲染层拿 `guard` 画一张有结构的小卡。不给也成立 —— 退回一行纯文本通知。
   */
  audit?: (line: string, guard?: HostAuditGuard) => void
  /**
   * 向凭据总线要一个密码(P3,B 族,见文件头和 `watchPty` 里的轮询)。就是
   * `session.handlers.requestAskpassPassword` —— 和 N 注入器(`headless-query-driver.ts`)
   * 共用同一个控制面入口,这边只是换了个触发方(pty 里真出现了提示符,不是 VM 侧的
   * askpass socket 连上来)。
   *
   * 缺席 = 没有能问人的通道,检测到提示符也不动作(fail-silent,不是回归 —— 今天没有这个字段
   * 时的行为就是"pty 卡在提示符上直到墙钟超时",和改动前一模一样)。
   */
  requestAskpassPassword?: (info: SudoAskpassRequest, signal: AbortSignal) => Promise<string | null>
}

/**
 * 进了 exec 阶段之后,再等这么久还没结束就**转后台**:工具立刻返回,pty 继续在面板里跑。
 *
 * 这条兜底不能省。`background` 那个参数要她自己判断"这条命令是长跑的",而 `make dev`、
 * `npm start`、一个带 `--watch` 的测试 —— 她判不出来,判错的代价是**整段会话被吊死**:
 * 那个 tool_use 会一直等到墙钟到点,人在界面上看到的就是一个转了二十分钟的圈。
 *
 * 20 秒是「够一条正常命令跑完」和「不让人干等」之间的取舍:比这短会把很多本该同步返回的
 * 命令转成后台(她拿不到退出码,要多问一次),比这长人就开始怀疑是不是卡住了。
 */
const DETACH_AFTER_EXEC_MS = 20_000

/** 轮询 pty 输出的间隔 —— 只为判"进 exec 阶段了没",不需要更细。 */
const PHASE_POLL_MS = 1_000

// ── B 族密码探测(P3,需求文档 §7.4)──────────────────────────────────────────────
//
// 三条判据都成立才弹卡,少一条都不行(§7.4「误判防护」):
//  ① 命令里真有裸 sudo(`containsBareSudo`)—— 没有 sudo 的命令连这段逻辑都不跑,
//     把"任何输出里出现 password 字样就弹卡"那种更宽的误判面挡在外面;
//  ② 输出静默超过 {@link SUDO_PROMPT_SILENCE_MS} —— 一条命令自己打印"Enter password for
//     the database:"之类的字样、后面紧跟着别的输出,不该被当成真的卡在等人;
//  ③ 尾行撞上提示符白名单(`endsWithSudoPrompt`,规则本身在 host-exec-script.ts)。

/** 静默超过这么久,才把尾行当成"真的在等你" —— 给普通命令输出的自然停顿留够余量。 */
const SUDO_PROMPT_SILENCE_MS = 1_500
/** 和 sudo-askpass.ts 的 `MAX_ATTEMPTS` 同一个数字、不同一个常量:那边管 askpass socket
 *  连接次数,这边管 pty 里问几次,两处各自独立变化不该互相牵连。 */
const SUDO_PROMPT_MAX_ATTEMPTS = 3

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(t)
      r()
    }, { once: true })
  })
}

export type HostExecRunner = (req: HostExecRequest, ctx: HostExecContext) => Promise<HostExecResult>

export function createHostExecRunner(deps: {
  /**
   * 这台 harness 的 ssh 坐标(rsync 的 `-e` 和源主机)。**是个 thunk,不是值** ——
   * `resolveColimaTarget` 对 ssh 承载会**抛**,而 driver 必须同步建得出来(registry 那边
   * buildRemoteDriver 立刻要用)。求值放到真要 rsync 的那一刻,和 `ensureColimaNode` 的
   * 惰性一致:形状不对时的报错点仍然是"连的时候",不是"建 driver 的时候"。
   */
  target: () => Pick<ColimaTarget, 'sshConfig' | 'host'>
  /**
   * **现读**这台 harness 的 `caps.hostExec`(闸 ①)。做成函数不是洁癖:用户在设置里关掉它
   * 之后,已经开着的会话必须**立刻**失效 —— 传一个布尔快照进来,那次关闭要等重开会话才生效。
   */
  hostExecEnabled: () => boolean
  /** 已注册项目在**本机**的 dir 全集(闸 ③ 的自检面)。同样现读:项目随时会加。 */
  knownProjectDirs: () => string[]
  /**
   * 这台引擎的 id —— 「本次运行始终允许」记在哪个键上(见 `alwaysAllowed`)。缺席 = 共用一个
   * 默认键(单测)。**不参与任何判定**,只是这条批准的作用范围。
   */
  harnessId?: string
  /**
   * 名单对这条命令的裁决 —— `'exempt'` 免问(「永久允许」落盘后的那条路)、`'forbid'` 永不允许、
   * `null` 照常弹卡。**现读**,和 `hostExecEnabled` 同一个理由:人在设置里删掉那一条之后,
   * 下一次调用就该恢复弹卡,不能等重开会话。
   *
   * **两档合成一个函数,是为了让「deny 压过 allow」这条不变式在这儿也成立**
   * (`shared/perm-rules.ts` 的文件头写明了它)。分成两个 boolean 的下场是有人只接了 allow
   * 那一半 —— 于是「永不允许」在这条通道上静默失效,而那是唯一能在**不重开 app** 的前提下
   * 收回「本次运行始终允许」的入口。
   *
   * 传命令全文进去是为了支持**参数限定规则**:`run_on_host(npm run e2e*)` 只免问 e2e,
   * 比一条光秃秃的 `run_on_host` 窄得多(匹配器对没给 arg 的调用一律判不中,见 matchesToolRule)。
   */
  askPolicy?: (command: string, perms: GatePerms) => 'exempt' | 'forbid' | null
  /**
   * 设置→扩展「agent 命令用的 shell」(shared/agent-shell.ts)。**现读**,每趟调用一次:改了
   * 设置下一趟就生效,不用重开会话。缺席 / 没配 = `$SHELL`,同以前。
   *
   * 注入而不是在这里 import `main/agent-shell.ts`:那个文件要 `electron` 的 `app`,而本文件
   * 必须能在 vitest 里直接跑(同 host-term 那条理由,见文件头)。
   */
  agentShell?: () => AgentShellState
  workspaceRoot?: string
  prepareTimeoutMs?: number
  execTimeoutMs?: number
}): HostExecRunner {
  const workspaceRoot = deps.workspaceRoot ?? WORKSPACE_ROOT
  const grantKey = deps.harnessId ?? DEFAULT_GRANT_KEY
  const prepareTimeoutMs = deps.prepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS
  const execTimeoutMs = deps.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS

  return async (req, ctx) => {
    const startedAt = new Date()
    const audit = (line: string, guard?: HostAuditGuard): void => ctx.audit?.(line, guard)

    // 四道闸 + rsync 全在这一步里(见 prepareVerifyDir 的头注)。闸 ④ 就是下面这个钩子 ——
    // agent 那条路必须弹卡:这条命令是**她**开口要的,人还没看见过它。
    const prep = await prepareVerifyDir(
      { target: deps.target, hostExecEnabled: deps.hostExecEnabled, knownProjectDirs: deps.knownProjectDirs, workspaceRoot, prepareTimeoutMs },
      {
        command: req.command,
        nodeDir: ctx.nodeDir,
        signal: ctx.signal,
        // 从 wire 上来的值再 coerce 一次 —— 它和 `command` 一样是 UNTRUSTED 的
        // (认不出一律 refresh,见 coerceHostExecSync 的头注)。
        sync: coerceHostExecSync(req.sync),
        ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
        ...(ctx.audit ? { audit: ctx.audit } : {}),
        // 两个配对键在这一层补上:`prepareVerifyDir` 是**两条路共用**的(工具条那条没有会话),
        // 所以它只管报"同步到哪一步了",谁来看、挂到哪张卡上归调用方。
        ...(ctx.announceSync
          ? { onSync: (info: HostSyncPhase) => ctx.announceSync?.({ ...info, runId: ctx.runId, command: req.command }) }
          : {}),
        // 闸 ②-forceAsk(P3):和 `approve`(闸 ④)是两条独立的路——这里直连 `ctx.ask`,
        // 不碰 `askPolicy`/`alwaysAllowed`,批准也不缓存。`hostExecSudoConfirmRequest` 自己
        // 保证卡片没有「始终允许」/「永久允许」按钮(见它的注释),所以**四档 allow 都当批准**
        // 这条惯例在这儿依然成立——即使 UI 哪天意外回了 allow-always/allow-persist,只要这里
        // 不往任何表里写,下一条裸 sudo 命令照样会再调一次这个回调、再弹一张新卡。
        confirmSudo: async (command) => {
          let decision: PermissionDecision
          try {
            decision = await ctx.ask(
              hostExecSudoConfirmRequest({ runId: ctx.runId, requestId: ctx.requestId, command })
            )
          } catch {
            decision = { behavior: 'deny', message: '权限请求没能完成。' }
          }
          const b = decision.behavior
          if (b === 'allow' || b === 'allow-always' || b === 'allow-persist' || b === 'allow-all') {
            if (decision.behavior === 'allow' && decision.via === 'session-allow-all') {
              audit(`[host-exec] sudo -A 免确认(全放行)\n  命令:${command}`, {
                what: '这次没有问你 · 狂飙模式',
                meta: [{ k: '命令', v: command }]
              })
            }
            return { ok: true }
          }
          return { ok: false, ...('message' in decision && decision.message ? { message: decision.message } : {}) }
        },
        approve: async (cwd) => {
          // ── 免问(2026-09-02 放开,见 hostExecPermissionRequest 的头注)────────────
          //
          // ⚠️ 位置很要紧:它在 `approve` **里面**,所以只跳过闸 ④。闸 ①(能力位)、②(红线)、
          //    ③(镜像路径)在 prepareVerifyDir 里,一条都跳不过 —— 「不再问我」放弃的是
          //    那次点头,不是那三道判定。sudo 照样永不执行。
          //
          // 审计(§6.5):免问之后,时间线上那几行就是唯一还能让人发现"她刚在我机器上跑了
          // 什么"的东西 —— 权限卡没了,所以这里先记一笔再放行,而不是直接 return。
          //
          // ⚠️ 2026-09-17 这行**不再重复命令全文**。全文由紧随其后的「开始」那条写(它还带着
          //    why 和 cwd),这儿再写一遍就是同一条命令在同一屏上出现三次(还有运行卡上那份)。
          //    这一行只回答它自己那个问题:**为什么这次没弹卡**。
          //    唯一被让掉的窗口是「免确认之后 rsync 就失败了」—— 那一趟命令**根本没有执行**
          //    (连镜像都没同步成),而审计要留痕的是已经跑过的东西;那种情况下「同步失败」
          //    那条照样进时间线,人看得见这次尝试。
          const policy = deps.askPolicy?.(req.command, ctx.perms()) ?? null
          // 「永不允许」压过一切,**包括进程内那份「本次运行始终允许」** —— 它是唯一能在不重开
          // app 的前提下收回那次批准的入口(另一个是设置 → 连接 → 节点 直接关掉能力位,那是闸 ①)。
          if (policy === 'forbid') {
            audit(`[host-exec] 名单拦截(永不允许):${req.command}`, {
              what: '「永不允许」名单拦下了这次执行',
              meta: [{ k: '命令', v: req.command }]
            })
            return { ok: false, message: `「${HOST_EXEC_PERM_TOOL}」在设置里被你列入了「永不允许」,所以我没有执行。` }
          }
          const exempt = policy === 'exempt' ? '放行名单' : alwaysAllowed.has(grantKey) ? '此类免问' : null
          if (exempt) {
            audit(`[host-exec] 免确认(${exempt})\n  cwd:${cwd}`, {
              what: `这次没有问你 · ${exempt}`,
              meta: [{ k: 'cwd', v: cwd }]
            })
            return { ok: true }
          }
          let decision: PermissionDecision
          try {
            decision = await ctx.ask(
              hostExecPermissionRequest({
                runId: ctx.runId,
                requestId: ctx.requestId,
                command: req.command,
                ...(req.why ? { why: req.why } : {}),
                cwd
              })
            )
          } catch {
            // fail-closed:卡片本身出错 = 没批准。
            decision = { behavior: 'deny', message: '权限请求没能完成。' }
          }
          // ⚠️ **四档 allow 都算批准**,不是只认 `'allow'`(2026-08-29 用户报的:「弹窗选择始终
          //    允许会被当成拒绝」)。判 `!== 'allow'` 会把一次**明确的同意**报成「你拒绝了这次
          //    执行」,而且卡已经消失、没有任何东西能让人看出是哪一步判反了。判据和
          //    pending.ts:clampRemoteDecision、headless-query-driver 的 canUseTool 保持一致。
          //    ⚠️ 是**白名单**不是 `!== 'deny'`:协议以后加档位时,一个这儿读不懂的值该落到
          //    「拒」那边(和 clampRemoteDecision 那条同一个理由)。
          const b = decision.behavior
          if (b === 'allow' || b === 'allow-always' || b === 'allow-persist' || b === 'allow-all') {
            // 会话级「全放行」开关批的:卡根本没弹,和上面免问那两档一样补一行"为什么没弹卡"。
            // 不进 alwaysAllowed —— 开关一关,下一条就得照常问。
            if (decision.behavior === 'allow' && decision.via === 'session-allow-all') {
              audit(`[host-exec] 免确认(全放行)\n  cwd:${cwd}`, {
                what: '这次没有问你 · 狂飙模式',
                meta: [{ k: 'cwd', v: cwd }]
              })
              return { ok: true }
            }
            // 记住这次批准 —— **只有明确要求"别再问"的那两档**:
            //  · `allow-always` = 人点的就是「本次运行始终允许」,名副其实;
            //  · `allow-persist` = 「永久允许」。落盘那一步在 ipc-context(它才有
            //    setModelConfig),这里同时记一份本次运行的,是为了**这次点击立刻生效** ——
            //    落盘 → 名单 → askExempt 那一圈中间任何一环没接上(远程那条路就真出过"点了
            //    永久允许什么也没发生",见 ipc-context 里那段),人也不会白点。
            //
            // ⚠️ `allow-all` **刻意不记**。它的语义是「这次对话里**可撤销**的操作不再询问」
            //    (overlays.tsx 那颗按钮只对 `danger:'normal'` 画,而这张卡是 irreversible)。
            //    拿它当"以后都别问了"就是把一个写明了不含不可逆操作的同意扩大解释 —— 今天
            //    没有哪块屏幕会送这一档过来,真送来了也只算"批准这一次"。
            if (b === 'allow-always' || b === 'allow-persist') alwaysAllowed.add(grantKey)
            return { ok: true }
          }
          return { ok: false, ...('message' in decision && decision.message ? { message: decision.message } : {}) }
        }
      }
    )
    if (!prep.ok) return { ok: false, code: prep.code ?? null, error: prep.error, tail: prep.message }
    const { verifyDir, seq: mySeq, reused, syncedAgoMs } = prep

    // 这条是审计的**主干**:命令全文只在这儿写一次(免确认那行不再重复,见上面 approve 里
    // 那段)。`why` 也只有这儿有 —— 运行卡上没有它。
    audit(
      `[host-exec] 开始 ${startedAt.toISOString()}\n  命令:${req.command}\n  why:${req.why ?? '(未说明)'}\n  cwd:${verifyDir}`,
      {
        what: '在你的 mac 上开始执行',
        meta: [
          { k: '命令', v: req.command },
          ...(req.why ? [{ k: 'why', v: req.why }] : []),
          { k: 'cwd', v: verifyDir }
        ]
      }
    )

    const fail = (error: HostExecResult['error'], tail: string, code: number | null = null): HostExecResult => {
      trace(`[host-exec] 结束(${error}) ${new Date().toISOString()} 退出码=${code}`)
      return { ok: false, code, error, tail }
    }

    // ⚠️ P6(2026-10-20,H+S 组合,需求文档 §7.3/§7.4,场景 5:VM A → VM B 经 run_on_host)──
    //    `req.command` 一旦被 `sudoTargetOf` 判成「sudo 在 ssh 对端」,这里原样复用 S 注入器
    //    (`sudo-askpass-ssh.ts`,场景 2/7 用的同一份代码):改写成 `-R` 反向转发 + 对端现写
    //    helper + `sudo -A`。跑在这台 mac 上的命令本来就是 S 假设的那种形状(本机直接
    //    `ssh target …`)——触发方从「本机 Bash」换成「VM 经 run_on_host 回来」不改变这一点,
    //    不需要再造一套。密码走 askpass socket(监听在这台 mac 上),不走 pty 文本探测,
    //    所以全链路只有这一次弹卡,不会和下面的 B 族(`watchPty` 的 `promptArmed`,已经把
    //    `scope: 'remote'` 摘出去了)重复问。
    //
    //    识别不出 ssh 形状(`beginSshAskpassSession` 内部 `wrapSshSudoCommand` 返回 null)
    //    或者控制面没接凭据总线时,`commandForScript` 原样等于 `req.command`——和 S 自己的
    //    归属闸同一个安全默认方向:不猜、不改写、照老样子跑(大概率落到 ssh 的 "no tty" 失败,
    //    但至少不会把这台 mac 的密码误发给 vmB)。
    const sshSudoTarget = sudoTargetOf(req.command)
    let sshSession: SshAskpassSession | null = null
    let commandForScript = req.command
    if (sshSudoTarget?.scope === 'remote' && sshSudoTarget.via === 'ssh' && ctx.requestAskpassPassword) {
      const request = ctx.requestAskpassPassword
      sshSession = beginSshAskpassSession({
        runId: ctx.runId,
        command: req.command,
        signal: ctx.signal,
        onPasswordNeeded: async (attempt, maxAttempts) => {
          let password: string | null
          try {
            password = await request(
              {
                runId: ctx.runId,
                requestId: `${ctx.requestId}-ssh-sudo-${attempt}`,
                commandPreview: req.command,
                attempt,
                maxAttempts,
                kind: 'sudo',
                target: sshSudoTarget
              },
              ctx.signal
            )
          } catch {
            password = null
          }
          // §6.5 硬性:只记事实,绝不记密码本身。
          audit(
            `[host-exec] ssh 对端 sudo 密码请求(第 ${attempt}/${maxAttempts} 次):${password === null ? '取消/失败' : '已提供'}`,
            {
              what: `管理员密码输入 · ${password === null ? '已取消' : '已提供'}`,
              meta: [{ k: '命令', v: req.command }]
            }
          )
          return password
        },
        onSuspiciousConnection: (reason) => {
          audit(`[host-exec] ${reason}`, {
            what: '可疑连接 · 已拒绝',
            meta: [{ k: '命令', v: req.command }],
            level: 'error'
          })
        }
      })
      commandForScript = sshSession.command
    }

    // ── 第 ② 步:准备 + 执行,**一条脚本**(见 buildHostExecScript 的头注)────────
    //
    // 两把钟合成一把:35 分钟涵盖"冷启动 npm ci + 一次全量 e2e"。原先分两把是为了不让第一次
    // 必然发生的 npm ci 被判成 timeout,而现在准备和执行在同一个进程里,分不开也不需要分 ——
    // 归档时看哨兵就知道它死在哪一步。
    const totalMs = prepareTimeoutMs + execTimeoutMs
    // 配了但不可用(brew 卸了 bash、路径打错):照常跑在 `$SHELL` 里,但**第一行说出来** ——
    // 不然 zsh 的报错会被读成"bash 下也这样"。
    const shellState = deps.agentShell?.()
    const script = (shellState ? agentShellNoteLine(shellState) : '') + buildHostExecScript(commandForScript)
    const shellFile = shellState?.resolved ?? null
    // 转后台的等待:她明说是长跑的就一进执行阶段立刻返回,否则先给它 20 秒跑完的机会。
    const detachAfterMs = req.background === true ? 0 : DETACH_AFTER_EXEC_MS

    const label = req.command.length > 40 ? `${req.command.slice(0, 38)}…` : req.command
    const run = await runScript({
      script,
      shellFile,
      command: req.command,
      verifyDir,
      label,
      detachAfterMs,
      totalMs,
      ctx,
      seq: (nextSeq += 1)
    })
    // S 会话只活到这里:无论成功/失败/超时/转后台,`watchPty` 的观测循环到这一步都已经停了
    // (转后台的情形和 B 族同一个限制,见 `watchPty` 里 `detached` 分支的注释),继续留着
    // socket 监听没有意义,不如随手清掉。
    sshSession?.dispose()

    // 转后台了:命令还在人的面板里跑着,这次调用到此为止。**不是失败,`ok` 给 true** ——
    // 准备阶段全过了、进程起来了,这些都是真的;缺的只是退出码。
    if (run.detached) {
      trace(`[host-exec] 转后台 ${new Date().toISOString()} handle=${run.handle}`)
      if (run.handle) detachedHandles.add(run.handle)
      return {
        ok: true,
        code: null,
        running: true,
        handle: run.handle,
        tail: tailOf(run.out, HOST_EXEC_TAIL_LINES, HOST_EXEC_TAIL_CHARS)
      }
    }

    if (run.spawnError) return fail('spawn-failed', `命令没能起来:${run.spawnError}`, run.code)
    // 准备阶段挂了?哨兵说了算(退出码只在没有哨兵时兜底)。这一档要和她的代码问题分开报 ——
    // 「npm ci 失败」和「你的测试红了」是完全不同的下一步。
    const prepFail = run.code !== 0 ? classifyFailure(run.out, run.code) : null
    if (prepFail) {
      return fail(prepFail, `${prepFail === 'deps-failed' ? 'npm ci' : 'build'} 失败。\n${tailOf(run.out)}`.trim(), run.code)
    }
    // ⚠️ 超时/中断一律以**我们自己的定时器**为准,不看退出码:信号杀死时 exitCode 常常是 0
    //    (记在 node-pty-exit-and-buffer 那条记忆里),看退出码会把一次超时报成"成功"。
    if (run.timedOut) {
      return fail(
        'timeout',
        `命令跑了超过 ${Math.round(totalMs / 60_000)} 分钟还没结束,已经杀掉。\n${tailOf(run.out)}`,
        run.code
      )
    }
    if (run.aborted) return fail('timeout', `这一回合被停了,命令已杀掉。\n${tailOf(run.out)}`, run.code)

    // ── 第 ③ 步:收尾回传 ────────────────────────────────────────────────────
    const tail = tailOf(run.out, HOST_EXEC_TAIL_LINES, HOST_EXEC_TAIL_CHARS)
    const failures = run.code === 0 ? undefined : extractFailures(tail)
    // 我在跑的过程中,有没有别的请求把这份镜像重新同步过?锁只能保证两个 rsync 不并发,
    // 保证不了"A 在跑测试时 B 的 rsync 换掉了文件"。这条**锁不掉**,所以不撒谎:如实标出来。
    const churned = (syncSeqs.get(verifyDir) ?? mySeq) !== mySeq
    // 两条警告**可以同时成立**,所以是数组不是三元:`reuse` 这一趟拿的是旧镜像,而它在跑的
    // 过程中别人照样可能 rsync 一次。少说任何一条,剩下那条都会被读成"问题只有这一个"。
    const warnings = [
      ...(reused ? [reuseWarning(syncedAgoMs)] : []),
      ...(churned ? ['⚠️ 运行期间镜像被另一次同步改动过,这个结果可能不可信。'] : [])
    ]

    // 她点名要的产出文件。**退出码非 0 时照样采** —— e2e 红了的时候那几张截图才最有用,
    // "失败了就别给证据"正好是反的。
    //
    // ⚠️ 超时/中断那两条路**刻意不采**(它们在上面就 `fail()` 返回了)。理由不是省事:那一刻
    //    我们刚 SIGKILL 掉一整棵进程树,盘上很可能躺着一张写了一半的 PNG,而一张截断的图
    //    塞进 content block 会让**整条消息**被 API 退回(`image_error`)—— 那次失败落在她
    //    下一次调用上,看起来像模型抽风,没人会归因到这儿。宁可不给。
    const globs = coerceArtifactGlobs(req.artifacts)
    const picked = globs ? await collectArtifacts({ verifyDir, globs, signal: ctx.signal, run: runProc }) : {}

    trace(`[host-exec] 结束(ok=${run.code === 0}) ${new Date().toISOString()} 退出码=${run.code}${picked.note ? ` ${picked.note}` : ''}`)
    return {
      ok: run.code === 0,
      code: run.code,
      tail,
      ...(failures ? { failures } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(picked.artifacts ? { artifacts: picked.artifacts } : {}),
      ...(picked.note ? { artifactNote: picked.note } : {})
    }
  }
}

// ── 后台那一路的把手:查进度 / 掐掉 ──────────────────────────────────────────────

/**
 * 转过后台的把手全集。**只为区分「不认识这个把手」和「跑完了,没留下输出」** —— 两者在
 * `output()` 那儿都是空串,而给她的下一步完全不同(前者是她记错了把手,后者是真跑完了)。
 *
 * 不清理:一个把手是一个短字符串,一段会话里最多几十个,留着比"什么时候能删"这个问题便宜。
 */
const detachedHandles = new Set<string>()

export type HostRunOp = 'check' | 'stop'

/**
 * 查/停一路**已经转到后台**的宿主执行。
 *
 * 和 runner 的四道闸相比,这里只剩两道,少掉的两道是刻意的:
 *  · **不弹权限卡**。`stop` 是收权不是放权;`check` 读的是用户此刻正盯着的那个面板里的字。
 *    为这两件事弹卡等于教人无脑点「是」,那正是权限卡失效的方式。
 *  · **不过红线**。这里没有命令可判 —— 参数只有一个我们自己发出去的把手。
 * 留下的两道是:能力位(用户随时可以在设置里关掉整条通道)、把手模子(见 isHostRunHandle)。
 */
export type HostRunController = (op: HostRunOp, handle: string, ctx: HostExecContext) => Promise<HostExecResult>

export function createHostRunController(deps: { hostExecEnabled: () => boolean }): HostRunController {
  return async (op, handle, ctx) => {
    if (!deps.hostExecEnabled()) {
      return { ok: false, code: null, error: 'caps-off', tail: '这台节点的宿主执行通道已经关掉了。' }
    }
    if (!isHostRunHandle(handle)) {
      return { ok: false, code: null, error: 'spawn-failed', tail: `${handle} 不是一个宿主执行的把手 —— 只能用 run_on_host 回给你的那个。` }
    }
    const io = ctx.term
    if (!io) {
      // 走降级路径(没有窗口)的那次执行根本不会转后台,所以能拿到把手就说明当时有窗口。
      // 现在没有了 = 窗口被关掉了,那一路 pty 也就跟着没了。
      return { ok: false, code: null, error: 'spawn-failed', tail: '现在没有窗口,查不到那一路的状态(它可能已经随窗口一起结束了)。' }
    }
    if (!detachedHandles.has(handle)) {
      return { ok: false, code: null, error: 'spawn-failed', tail: `没有 ${handle} 这一路 —— 把手对不上,或者它属于另一段会话。` }
    }
    if (op === 'stop') {
      io.stop(handle)
      trace(`[host-exec] agent 停掉后台一路 handle=${handle}`)
      // 停完立刻读一次输出:她要的是"停之前发生了什么",而不是一句"已停止"。
      return { ok: true, code: null, tail: tailOf(io.output(handle), HOST_EXEC_TAIL_LINES, HOST_EXEC_TAIL_CHARS) }
    }
    const alive = io.alive(handle)
    const tail = tailOf(io.output(handle), HOST_EXEC_TAIL_LINES, HOST_EXEC_TAIL_CHARS)
    // 还活着的那一档 `running:true` + 把手原样回去,和 run_on_host 转后台时那一档同形状 ——
    // 她只要认一种形状就够了。
    return alive ? { ok: true, code: null, running: true, handle, tail } : { ok: true, code: null, tail }
  }
}

/** 测试用:清掉进程内的同步队列、计数、后台把手与「本次运行始终允许」。 */
export function __resetHostExecStateForTest(): void {
  syncQueues.clear()
  syncSeqs.clear()
  syncedAt.clear()
  detachedHandles.clear()
  alwaysAllowed.clear()
}
