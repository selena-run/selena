// Stateless, pure helpers for the agent session — no closure over session state, so
// they live apart from createSession (agent.ts). Split out (P-step 8) so a session-
// control edit and a message/error-mapping edit touch different files.

import type { Options, SDKControlGetContextUsageResponse, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk'
import type { AccountUsage, AgentMode, AgentQuestionItem, ContextBreakdown, QuestionOption, SideAnswer, SideQaTurn, UsageWindow } from '../shared/agent'
import type { Capabilities, ContextCost } from '../shared/mcp'
import { swallow } from './swallow'

/** {@link throttleAsync} 的句柄。 */
export interface Throttled<T> {
  /** 取值:TTL 内给缓存,过期才真跑;并发调用共享同一次执行。 */
  get(): Promise<T>
  /** 丢掉缓存(测试用,或配置变了要强制重来)。 */
  reset(): void
}

/**
 * 把一个「贵、但结果能凑合用一会儿」的异步调用包成:TTL 内复用上次结果、并发只跑一次。
 *
 * 为用量探测写的(agent.ts 的 probeUsage):渲染侧每 45s 轮询一次,而每次真探测都要拉起
 * 一个 claude 子进程。
 *
 * **失败也进缓存**,这是刻意的:否则一个稳定失败的探测会被 45s 的轮询无限重试,每次都白
 * 拉一个子进程。宁可等一个 TTL 再试。
 *
 * `now` 可注入,好让测试不用假时钟就能验 TTL 边界。
 */
export function throttleAsync<T>(ttlMs: number, fn: () => Promise<T>, now: () => number = Date.now): Throttled<T> {
  let cache: { at: number; value: T } | null = null
  let inFlight: Promise<T> | null = null
  return {
    get(): Promise<T> {
      if (cache && now() - cache.at < ttlMs) return Promise.resolve(cache.value)
      if (inFlight) return inFlight
      inFlight = fn()
        .then((value) => {
          cache = { at: now(), value }
          return value
        })
        .finally(() => {
          inFlight = null
        })
      return inFlight
    },
    reset(): void {
      cache = null
      inFlight = null
    }
  }
}

/** Map the SDK's experimental `/usage` response to Selena's AccountUsage wire shape. */
export function normalizeUsage(raw: SDKControlGetUsageResponse | undefined): AccountUsage | null {
  if (!raw) return null
  const sub = raw.subscription_type ?? null
  const rl = raw.rate_limits
  if (!raw.rate_limits_available || !rl) return { available: false, subscriptionType: sub, windows: [] }
  const windows: UsageWindow[] = []
  // Show any window the server EMITS (object present), even if utilization is null —
  // null means "no usage yet", which Claude Code renders as 0% (don't drop it, or a
  // window like Weekly·Fable at 0% vanishes). Windows the server omits stay hidden.
  //
  // `utilization_precise`(一位小数)优先于 `utilization`:后者是**向上取整**的整数(2026-12-05 实测
  // 99.1 → 100、0.9 → 1),照它显示会在还剩 0.9% 时说「100%」。只有主进程直取 `/api/oauth/usage`
  // 那份回包带这个字段(usageFromEndpoint 也走这里);SDK `get_usage` 那条路不带(随附 CLI 里搜不到
  // 这个字段名),于是退回整数 —— 那份会**高报**最多 1%,见 shared/usage.ts 的 pillPct。
  const pct = (w: { utilization: number | null; utilization_precise?: unknown }): number => {
    const p = w.utilization_precise
    return typeof p === 'number' && Number.isFinite(p) ? p : (w.utilization ?? 0)
  }
  const push = (key: string, label: string, w?: { utilization: number | null; resets_at: string | null } | null): void => {
    if (w) windows.push({ key, label, utilization: pct(w), resetsAt: w.resets_at ?? null })
  }
  push('five_hour', 'Session · 5 小时', rl.five_hour)
  push('seven_day', 'Weekly · 7 天', rl.seven_day)
  push('seven_day_opus', 'Weekly · Opus', rl.seven_day_opus)
  push('seven_day_sonnet', 'Weekly · Sonnet', rl.seven_day_sonnet)
  if (Array.isArray(rl.model_scoped)) {
    for (const m of rl.model_scoped) {
      if (m) windows.push({ key: `model:${m.display_name}`, label: `Weekly · ${m.display_name}`, utilization: m.utilization ?? 0, resetsAt: m.resets_at ?? null })
    }
  }
  return { available: true, subscriptionType: sub, windows }
}

/** Map Selena's friendly mode to the SDK permissionMode. Default = acceptEdits. */
export function mapMode(mode: AgentMode | undefined): NonNullable<Options['permissionMode']> {
  switch (mode) {
    case 'manual':
      return 'default'
    case 'plan':
      return 'plan'
    case 'auto':
      return 'auto'
    case 'edit':
    default:
      return 'acceptEdits'
  }
}

/**
 * 反向:SDK 报回来的 permissionMode → Selena 的工作方式。认不出返回 `null`(= 别动)。
 *
 * ── 为什么非有这一条不可 ─────────────────────────────────────────────────────
 * 工作方式**不只有用户点得动**:模型自己调 `EnterPlanMode` / `ExitPlanMode` 时,SDK 那侧的档位
 * 会在**没人调过 setMode** 的情况下变。而那两个工具**不走权限卡**(实测:界面上只有一行
 * 「EnterPlanMode 一个操作」,没有任何确认卡),所以在 `canUseTool` 里认工具名是认不到的 ——
 * 2026-10-04 第一版就栽在这儿,写出来的分支永远不会执行。
 *
 * 真正的信号是 CLI 自己推的:`sessionState.onPermissionModeChanged` → 一条
 * `{type:'system', subtype:'status', status:null, permissionMode}`(在 claude.exe 里核对过);
 * 另外每轮开头的 `system/init` 也报一次,当兜底重同步。两条都只是「某条 system 消息上挂了
 * `permissionMode`」,所以调用方统一喂 `message.permissionMode` 进来就行。
 *
 * ⚠️ `bypassPermissions` / `dontAsk` 回 `null` 而不是硬塞一档:Selena 的四档里没有它们
 *    (`mapMode` 也从不产出),编一个最像的塞进去 = 界面上显示一个和实际不符的档,比不显示坏。
 */
export function modeFromSdk(raw: unknown): AgentMode | null {
  switch (raw) {
    case 'default':
      return 'manual'
    case 'acceptEdits':
      return 'edit'
    case 'plan':
      return 'plan'
    case 'auto':
      return 'auto'
    default:
      return null
  }
}

/** Login/onboarding guidance shown when Claude Code isn't authenticated (设计文档 §7.6). */
export const LOGIN_GUIDANCE =
  'Selena 要用你电脑上的 Claude Code,但现在没登录(或登录已经过期)。我这就把登录窗口打开,登好之后把刚才那句再发一次就行。'

export function isAuthMessage(msg: string): boolean {
  return /api[_ ]?key|apikey|unauthorized|401|403|forbidden|authenticat|credential|not logged in|log ?in|oauth|invalid[_ ]?token/i.test(
    msg
  )
}

/**
 * 这段正文去掉空白和 U+FFFD 之后什么都不剩 —— 不配占时间线上的一个点。
 *
 * 实测(2026-11-24 FuncTree 会话 87c116c8 第 29 行、2026-11-29 又一次):模型偶尔在一次响应的
 * **block 0** 先采样出一个字节级 token(多半是某个汉字 UTF-8 的头一个字节),随即转去 thinking;
 * 服务端把这半个字解码成 `\uFFFD`,于是 jsonl 里落下一个 `{"type":"text","text":"\uFFFD"}`,
 * 屏幕上就是一个孤零零的 `\uFFFD` 节点。CLI 2.1.259 / 2.1.308 / 2.1.322 都见过,不是客户端解码坏了。
 *
 * ⚠️ 只管"整块都是废字"这一种。**正文中间**的 `\uFFFD`(实测「补了测试\uFFFDcovery」)刻意不碰:删了就
 *    看不出模型在那儿出过错,是一个会被误读的视图。
 */
export function isBlankText(text: string): boolean {
  return /^[\s\uFFFD]*$/.test(text)
}

/** 登录过期时顶替那句英文的正文(见 {@link isAuthExpiredText})。 */
export const AUTH_EXPIRED_TEXT =
  '你的 Claude 登录过期了(令牌没能自动续上),这一轮我没跑成。我把登录窗口打开了 —— 登好之后,把刚才那句再发一次就行,这段对话不会丢。'

/**
 * 同 {@link AUTH_EXPIRED_TEXT},但这段对话走的是网关账号:被拒的是设置里填的那把密钥,和 Claude 登录无关,
 * 登录框救不了它 —— 所以发这句的地方都**不发** `auth-required`。
 */
export function gatewayAuthText(baseUrl: string): string {
  return (
    `${baseUrl} 没认这个账号的密钥(填错、过期或没有权限),这一轮没跑成。` +
    '去「设置 → 模型」检查这个账号的密钥,改好之后把刚才那句再发一次,这段对话不会丢。'
  )
}

/**
 * 同 {@link AUTH_EXPIRED_TEXT},但挂掉的是**那台执行节点里**的凭据。
 *
 * 为什么不能共用上面那句:它说的是"我把登录窗口打开了" —— 而那个窗口登的是**这台 mac** 那份
 * 凭据(`claude-auth.ts` 的 `claude-home`),对 VM 里的会话一点用没有。照原样说给人听,人会
 * 去登一个跟这件事无关的录,登完毛病照旧(2026-09-03 用户实测)。所以远程那条要**换掉正文**,
 * 并把唯一有用的下一步说出来:那台机器上的 `claude auth login`,入口在向导第 ④ 步。
 *
 * 谁来换:控制面(`harness/remote-client.ts`)—— 节点侧的翻译层压根不知道自己是哪台引擎。
 */
export function authExpiredTextForEngine(name: string): string {
  return (
    `「${name}」那台执行节点里的 Claude 没登录(或者令牌没能自动续上),这一轮我没跑成。` +
    `凭据在**那台机器**上,这台 mac 的登录窗口救不了它 —— 去「设置 → 连接 → 节点」点开这台节点,` +
    '「打开向导」跑第 ④ 步「VM 里登录 Claude」。登好之后把刚才那句再发一次,这段对话不会丢。'
  )
}

/**
 * 这句 assistant 正文是不是「认证挂了」的机器话 —— 挂了要弹登录框,所以口径必须**窄**。
 *
 * 背景(实测,状态文件里的原始事件):OAuth 过期时 CLI 不走 `result.errors`、也不抛异常,而是
 * 把 `Failed to authenticate: OAuth session expired and could not be refreshed` 当成**一句普通的
 * assistant 正文**发出来 —— 于是翻译层原样透传,用户看到的是一句英文,而且没有任何东西能触发登录。
 *
 * ⚠️ 不能用 {@link isAuthMessage} 那个宽口径:它匹配 `oauth`/`login`/`401`,而这里喂进来的是
 * **模型写的话**。用户是工程师,让她解释 OAuth 流程、或者贴一段带 401 的日志是家常便饭 ——
 * 宽口径会把那种正常回答judged成"登录挂了",当场弹一个登录框糊在脸上。
 * 所以两道闸:①整段必须短(机器那句是孤零零一行,模型的解释不会这么短);②必须**从开头**命中
 * 这几条 CLI 真的会打印的定式之一。
 */
export function isAuthExpiredText(text: string): boolean {
  const t = text.trim()
  if (!t || t.length > 200) return false
  return AUTH_EXPIRED_PATTERNS.some((re) => re.test(t))
}

/**
 * 只有**实测抄回来**的那句敢用前缀口径(`^failed to authenticate`);其余全是**整句**匹配。
 *
 * 这条纪律是被测试逼出来的:`^not logged in` 这种前缀会把
 * 「You are not logged in to the staging environment —— 我给你加一段登录逻辑?」
 * 判成"登录挂了",当场往人脸上弹一个登录框。她聊到认证是家常便饭,所以宁可漏认一种没见过的
 * 报错形态(那时还有 `result.errors` 和抛异常两条路兜着),也不能误认她说的一句话。
 */
const AUTH_EXPIRED_PATTERNS = [
  // 用户实际撞到的那句:Failed to authenticate: OAuth session expired and could not be refreshed
  /^failed to authenticate\b/i,
  /^(oauth |api )?(session|token|credentials?)\b[^.]{0,60}\bexpired\b[^.]{0,40}$/i,
  /^your (session|token|credentials?) (has|have) expired\b[^.]{0,40}$/i,
  /^invalid api key\b/i,
  /^(you('re| are)? )?not logged in\.?$/i,
  /^please run\s+\/login\b/i
]

/** 连不上服务时顶替那句英文的正文(见 {@link isConnectFailedText})。 */
export const CONNECT_FAILED_TEXT =
  '连不上模型服务,这一轮没跑成 —— 是网络出不去(或者服务地址填错了),不是你这句话的问题。跑在远程节点上时,要确认的是**那台机器**的网络。等网络通了把刚才那句再发一次就行,这段对话不会丢。'

/**
 * 这句 assistant 正文是不是「连不上服务」的机器话。
 *
 * 背景(2026-08-29 用户实测,colima 引擎):VM 里出不去外网时,CLI **不走 `result.errors`、也不
 * 抛异常**,而是把 `Request timed out` 这类机器串当成**一句普通的 assistant 正文**发出来 ——
 * 于是翻译层原样透传,用户在对话里看到的就是孤零零一句英文(截图里那句),而真正说明白问题的
 * `Failed to connect to api.anthropic.com: ETIMEOUT` 在 stderr 里被丢掉了。形态与
 * {@link isAuthExpiredText} 完全同构,所以这里照抄它那两道闸。
 *
 * ⚠️ 口径必须**窄**,理由和认证那条一模一样:喂进来的是**模型写的话**。她让我解释一个超时
 *    重试策略、或者贴一段带 `Connection error` 的日志是家常便饭 —— 宽口径会把那种正常回答顶掉,
 *    而且是**把模型真正说的内容抹掉**换成一句"连不上",比误弹一个登录框更糟。
 *    两道闸:①整段必须短(机器那句是孤零零一行);②必须**整句**命中 CLI 真的会打印的定式之一。
 */
export function isConnectFailedText(text: string): boolean {
  const t = text.trim()
  if (!t || t.length > 120) return false
  return CONNECT_FAILED_PATTERNS.some((re) => re.test(t))
}

/**
 * 全部是**整句**匹配(连前缀口径都不给)。名单来自两处地面真相:
 *  · `@anthropic-ai/sdk` 的 error 类:`APIConnectionError` = "Connection error."、
 *    `APIConnectionTimeoutError` = "Request timed out."(core/error.mjs:81)。
 *  · CLI 自己那两句(用户截图):`Unable to connect to Anthropic services` /
 *    `Failed to connect to api.anthropic.com: ETIMEOUT`。
 * 句号可有可无(SDK 带、MCP 那层的 "Request timed out" 不带),所以统一 `\.?$`。
 *
 * ⚠️ 别往里加 `network error` / `timeout` 这类**词**。它们会命中模型正常回答里的句子;
 *    漏认一种没见过的形态只是少一次翻译(下面还有看门狗和 stderr 尾巴两条路兜着),
 *    误认一次就是把模型的回答删了。
 */
const CONNECT_FAILED_PATTERNS = [
  /^(api error:\s*)?request timed out\.?$/i,
  /^(api error:\s*)?connection error\.?$/i,
  /^unable to connect to anthropic services\.?$/i,
  // 主机名那段不许有空格(`[\w.-]+`),错误码那段只许是字母 —— 这两条挡的是
  // 「Failed to connect to the database: check the port first」这类她自己写的句子。
  /^failed to connect to [\w.-]+:\s*[a-z]{3,20}\.?$/i
]

export function friendlyResultError(subtype: string): string {
  switch (subtype) {
    case 'error_max_turns':
      return '这个任务有点复杂,我没能一次做完。可以把需求拆小一点,再让我继续。'
    case 'error_max_budget_usd':
      return '这一轮达到了用量上限,先停下了。'
    default:
      return '出了点问题,我没能完成这一步。你可以换个说法再试一次。'
  }
}

/**
 * 通用兜底:登录类错误回 {@link LOGIN_GUIDANCE},其余一律回一句固定的话,**异常原文不带出去**。
 * 调用方要让人看到原文得自己另传(headless-query-driver 的 notice 就额外带了 `detail`)。
 */
export function toFriendlyError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (isAuthMessage(msg)) return LOGIN_GUIDANCE
  return '我这边遇到了一个问题,暂时没能完成。请稍后再试一次。'
}

/**
 * CLI 找不到 `resume` 指向的那份会话记录(被清理 / 移走 / 换过 CLAUDE_CONFIG_DIR)。
 *
 * 认的是**机器串**,不是模型写的话 —— SDK 0.3.308 + 自带 CLI 实测,stderr、`result.errors[0]`、
 * 迭代器抛出的「Claude Code returned an error result: …」三处都是这一句。
 * ⚠️ 判它要排在 {@link isAuthMessage} **之前**:那条是宽口径正则,session id 里随便出现一个
 *    `401`/`403` 就会被认成"登录过期",弹一个跟这件事无关的登录框。
 */
export function isResumeMissing(msg: string): boolean {
  return /No conversation found with session ID/i.test(msg)
}

/**
 * 本机对话 resume 不到时说给人听的那句。
 *
 * 为什么不是「请稍后再试」:再试多少次都一样(记录不在了),而且原来那句会把人送进卡死态
 * (B1)。所以要说三件事:发生了什么(上下文没接上)、后果(它不记得了,这一句没收到)、
 * 下一步(开新对话)。**不替他悄悄换成一段新会话** —— 那等于假装上下文还在。
 *
 * 主语一律是「Claude Code」/「它」:名词表里「她」专指秘书,主对话这边原来混着「她」(这句)和
 * 「我」(下面那句),复核指出后统一。
 */
export const RESUME_MISSING_TEXT =
  '这段对话的上下文没接上:Claude Code 在这台电脑上找不到它的会话记录(可能被清理或移走了),所以刚才这一句它没收到。界面上的历史还在,但它已经不记得这些内容了,在这个标签里再发也接不上。要继续,请点标签栏的「＋」开一个新对话,把需要的背景再交代一遍。'

/**
 * CLI 自己因为"这段会话属于别的账号"没发请求(平时轮不到它,续接前 resume-owner 就拦了;原文:「Nothing was sent: this session can't
 * continue on your current sign-in. …」,`error: 'invalid_request'`)。背景见 ModelConfig.crossAccountResume。
 *
 * 认的是机器串,调用方要先确认这条是 CLI 造的(`<synthetic>`),别拿去判模型写的正文。CLI 改了措辞就
 * 退回 invalid_request 那句通用话 + 原文详情,不会说错,只是不指路。
 */
export function isOwnerBlocked(raw: string): boolean {
  return /Nothing was sent: this session can['’]t continue on your current sign-in/i.test(raw)
}

/** 原文叫人去 /fork,那在 Selena 里不是一条能走的路,所以整句换掉。 */
export const OWNER_BLOCKED_TEXT =
  '刚才这一句没有发出去:这段对话是用另一个账号开的,默认不用现在的账号接着聊。要接着聊,去「设置 → 模型 → 换账号后接着聊」打开开关,再发一次就行(前面的内容会一起发给现在这个账号);也可以换回原来的账号,或者开一个新对话。'

/**
 * 本机对话的 CLI 子进程退出(崩溃 / OOM / 被杀)时那句。下一句会走 agent-ipc 的
 * "会话死了 ⇒ 带着 resume 重建"那一支(桌面和手机都一样,手机那条路靠死会话自己记着的
 * `resumeId`),所以"再发一句"是真的能用的下一步。
 *
 * 原来写的是「中途退出了,这一轮没跑完」—— 空闲时被杀(两轮之间)也说这句,而那时并没有哪一轮
 * 在跑;所以改成条件句。
 */
export const CLI_EXITED_TEXT =
  'Claude Code 进程退出了;如果这一轮正在跑,它没跑完。直接再发一句就会重新启动它,接着这段对话的上下文继续;如果反复这样,多半是内存不够或进程被系统结束了。'

/** {@link rewindWithFileList} 只认这几格 —— 结构化地收 SDK 的 `RewindFilesResult`,不绑它的类型。 */
export interface RewindFilesLike {
  canRewind: boolean
  filesChanged?: string[]
  insertions?: number
  deletions?: number
  error?: string
}

/**
 * **真回退**一次,并把「改了哪些文件」这份清单补回来。四条回退路(mac 活/历史标签 ×
 * VM 活/历史标签)全走这里,所以那句人话在四条路上必然一致。
 *
 * ⚠️ **B7**(2026-08-27 真机实测,设计文档 §6.5):`q.rewindFiles(uuid)` 在**非 dryRun**
 *    时**不回** `filesChanged` —— 只有 `{dryRun:true}` 那一支回。于是原来那句
 *    `r.filesChanged?.length ?? 0` 恒为 0:确认卡刚写「涉及 3 个文件」,按下去回一句
 *    「还原了 0 个文件」,而文件其实全回去了。**mac 本机同病**,不是远程独有的。
 * ⚠️ 顺序**必须先 dryRun 再真回退**。回退**之后**再干跑是拿不到数的 —— 那时已经在检查点上,
 *    清单必然是空的(`e2e/colima/h10-rewind-probe.mjs` 的 F5 断的就是这件事)。
 * ⓘ 代价是多算一次 diff(实测 7.7~8.4s 的大头就是它,VM 里更慢),但这一趟和真回退**共用同一个
 *   query**:贵的是起 CLI 子进程,不是这次控制请求。
 * ⓘ 干跑失败**不挡真回退**:拿不到清单只是数字回 0,而回退是用户已经按下去的那件事。
 * ⓘ 用 `||` 而不是 `??`:分不清 SDK 回的是 `undefined` 还是 `[]`,两种都得落到干跑那份清单上。
 *   哪天 SDK 补上了非 dryRun 的清单,这里会自动优先用它、干跑那份自然失效(留着不碍事)。
 */
export async function rewindWithFileList<T extends RewindFilesLike>(
  rewindFiles: (dryRun: boolean) => Promise<T>
): Promise<{ canRewind: boolean; filesChanged: string[]; insertions: number; deletions: number; error?: string }> {
  // 吞,但要留痕:干跑一失败界面就报「还原了 0 个文件」(B7 那个症状),日志里得查得到为什么。
  const dry = await rewindFiles(true).catch(swallow('sdk:rewind-dry', null))
  const r = await rewindFiles(false)
  return {
    canRewind: r.canRewind,
    filesChanged: (r.filesChanged?.length ? r.filesChanged : dry?.filesChanged) ?? [],
    insertions: r.insertions || dry?.insertions || 0,
    deletions: r.deletions || dry?.deletions || 0,
    ...(r.canRewind ? {} : { error: r.error ?? '无法回退到该版本。' })
  }
}

/** Defensively parse the SDK `AskUserQuestion` input into our wire shape. */
export function parseQuestions(raw: unknown): AgentQuestionItem[] {
  if (!Array.isArray(raw)) return []
  const out: AgentQuestionItem[] = []
  for (const q of raw) {
    if (!q || typeof q !== 'object') continue
    const qq = q as Record<string, unknown>
    const question = typeof qq['question'] === 'string' ? qq['question'] : ''
    const header = typeof qq['header'] === 'string' ? qq['header'] : ''
    const multiSelect = qq['multiSelect'] === true
    const options: QuestionOption[] = []
    if (Array.isArray(qq['options'])) {
      for (const o of qq['options']) {
        if (!o || typeof o !== 'object') continue
        const oo = o as Record<string, unknown>
        const label = typeof oo['label'] === 'string' ? oo['label'] : ''
        if (label) options.push({ label, description: typeof oo['description'] === 'string' ? oo['description'] : '' })
      }
    }
    if (question && options.length > 0) out.push({ question, header, multiSelect, options })
  }
  return out
}

/**
 * 一个事件算不算「这一轮真的有回应了」—— 首响应看门狗(见 agent.ts `armStallWatchdog`)用它。
 *
 * 背景(实测):把服务地址配成一个连不上的域名后,CLI 子进程**活着、静默重试**,既不吐消息也不
 * 退出、stderr 一个字都没有 —— 于是消费循环一直 await,`busy` 永远是 true,界面就是「思考中…」
 * 转到天荒地老(用户实测 80s+ 无任何输出)。SDK 不会替我们超时,只能自己看门。
 *
 * 判据要精准,否则会在**正常的长等待**里误报:
 *  - 真在扩展思考时,`system/thinking_tokens` 每 ~1.5s 一条 → 翻成 `usage` 事件(见
 *    agent-translate 的 liveUsage),所以思考再久也一直有事件。
 *  - 跑长命令(npm install)时,`tool` 的 start 事件早已到达。
 *  - 而卡死时只有 `session` + `thinking-start`(后者是流一开就发的,背后没有数据)。
 * 故:除了 session / thinking-start / busy / title 这几个"没有实质内容"的,其余都算有回应。
 */
export function isSubstantiveEvent(kind: string): boolean {
  return kind !== 'session' && kind !== 'thinking-start' && kind !== 'busy' && kind !== 'title'
}

/**
 * 能力快照里那几张**名字清单**去重(tools / skills / agents / slashCommands),保序留第一次。
 *
 * ⚠️ 这几个数组不是我们自己拼的,是 SDK 的 `init` 消息和 `reloadSkills()` 原样给的 ——
 * **而它实测会给重复项**。2026-09-11 16:20 落盘的那份快照里 `selena-skills:archify` 出现两次,
 * 而盘上只有一份 `skills-plugin/skills/archify/SKILL.md`(两个目录都数过),所以重复是 SDK
 * 那侧来的,不是我们造的。后果有两层,第二层才是真要紧的:
 *
 *  ① 「设置→诊断→能力总览」的 chip 拿名字本身当 key(audit-view.tsx),于是 dev 构建里刷
 *     `Encountered two children with the same key, selena-skills:archify`(实测 3 条)。
 *  ② **那个计数会往多了报** —— 面板当时写的是「技能(skills) 20」,而实际只有 19 份。
 *     这条打包版用户也看得见,而一个会低报/高报的计数比没有计数更坏。
 *
 * 所以收口在**进内存 / 落盘之前**,不在渲染层用 `key={`${it}#${i}`}` 遮过去:遮掉之后计数
 * 还是错的,而且下次真出现重复时连那声 dev 警告都没有了(把探针一起拆了)。
 *
 * `mcpServers` / `plugins` 刻意**不碰**:它们是对象,"同名算不算同一个"要先有判据(状态不同的
 * 两条同名服务器该留哪条?),而这件事没有观测到过 —— 没证据就别定规矩。
 */
export function dedupeCapabilityNames(snap: Capabilities): Capabilities {
  return {
    ...snap,
    tools: [...new Set(snap.tools)],
    skills: [...new Set(snap.skills)],
    agents: [...new Set(snap.agents)],
    slashCommands: [...new Set(snap.slashCommands)],
    // ⚠️ 逐项 token 那两张表也要去重,理由同上 —— 而且这里更要紧:上面那几张是**名字**清单,
    // 重复只是多画一颗 chip;这两张带数,重复会让"合计"实打实地往多了报。同名留第一条。
    ...(snap.contextCost ? { contextCost: dedupeContextCost(snap.contextCost) } : {})
  }
}

/** 按 `name` 保序去重(同名留第一条)。{@link dedupeCapabilityNames} 与 {@link toContextCost} 共用。 */
function uniqByName<T extends { name: string }>(rows: T[]): T[] {
  const seen = new Set<string>()
  return rows.filter((r) => (seen.has(r.name) ? false : (seen.add(r.name), true)))
}

function dedupeContextCost(c: ContextCost): ContextCost {
  return { ...c, skills: uniqByName(c.skills), mcpTools: uniqByName(c.mcpTools) }
}

/**
 * 把 `q.getContextUsage()` 的回包收成 {@link ContextCost}。**防御式读**——这是控制协议的
 * 实验性回包,字段随 CLI 版本变;读不出来的部分当没有,而不是让整份能力快照跟着黄掉。
 *
 * 两处口径是实测定下的(e2e/labs/_context-usage-probe.mjs,四趟),别凭直觉改:
 *
 * ① **`deferredTokens` 只能从 `categories` 里带 `isDeferred` 的行加出来**,不能拿
 *    `mcpTools` 里 `isLoaded:false` 的那些求和。实测:内置工具的 deferred 有 13074 tokens,
 *    可 `deferredBuiltinTools[]` **是空数组**(这个 CLI 版本不填它)—— 只有 categories 那行
 *    报得出来。按后者求和会把最大的一块(内置工具)整个漏掉,漏成 582 而不是 13656。
 *
 * ② **`totalTokens` 直接用回包的 `totalTokens`,不要自己把 categories 加起来**。实测
 *    2973+7299+662+2859+8 = 13801 = totalTokens,而 deferred 的 13074 在这个和之外 ——
 *    也就是说 deferred 行**已经**被排除了。自己加的话得先知道该排除哪些行,那就是把
 *    SDK 的口径抄一份到我们这边,下个版本它一变就静默漂开。
 *
 * 返回 `null` 表示这次没测到(而不是"测到了都是 0")—— 两者在界面上必须分得开。
 */
export function toContextCost(raw: SDKControlGetContextUsageResponse | null | undefined): ContextCost | null {
  if (!raw || typeof raw !== 'object') return null
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0)
  const total = num(raw.totalTokens)
  const max = num(raw.maxTokens)
  // 一份连总量和窗口都读不出来的回包,逐项再齐也没有参照系 —— 当没测到。
  if (total <= 0 || max <= 0) return null
  const deferredTokens = (Array.isArray(raw.categories) ? raw.categories : [])
    .filter((c) => c && c.isDeferred === true)
    .reduce((s, c) => s + num(c.tokens), 0)
  const skills = uniqByName(
    (raw.skills?.skillFrontmatter ?? [])
      .filter((s): s is { name: string; source: string; tokens: number } => Boolean(s) && typeof s.name === 'string')
      .map((s) => ({ name: s.name, tokens: num(s.tokens) }))
  )
  const mcpTools = uniqByName(
    (Array.isArray(raw.mcpTools) ? raw.mcpTools : [])
      .filter((t) => Boolean(t) && typeof t.name === 'string')
      .map((t) => ({
        name: t.name,
        server: typeof t.serverName === 'string' ? t.serverName : '',
        tokens: num(t.tokens),
        // `isLoaded` 是 optional。缺的时候当 **false**(= 被 deferred):这一档的语义是
        // "要是加载进来会花多少",说少了总比把没进窗口的算成正在花要好。
        loaded: t.isLoaded === true
      }))
  )
  return { totalTokens: total, maxTokens: max, deferredTokens, skills, mcpTools }
}

const CTX_ROW_KINDS = new Set(['used', 'free', 'buffer', 'deferred'])

/**
 * 把 `q.getContextUsage({ detail: 'full' })` 的回包收成 {@link ContextBreakdown}(「记忆」表点开后那张分项)。
 * 两处驱动(本机 agent.ts / 节点 headless-query-driver.ts)共用这一份 —— 同一个回包在两台机器上
 * 收成两种形状,是这套双实现最容易长出来的病。
 *
 * 防御式读,口径同 {@link toContextCost}:读不出总量或窗口 → null(= 没测到,不是"都是 0");
 * `totalTokens` 直接用回包的,不自己把 rows 加起来(deferred 行已被 SDK 排除在外,自己加就得抄它的口径)。
 * `kind` 缺失或不认识的行**丢掉**:SDK 说"不认识的值当没有",硬塞进 used 会把没进窗口的东西画成正在花。
 */
export function toContextBreakdown(raw: SDKControlGetContextUsageResponse | null | undefined): ContextBreakdown | null {
  if (!raw || typeof raw !== 'object') return null
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0)
  const total = num(raw.totalTokens)
  const max = num(raw.maxTokens)
  if (total <= 0 || max <= 0) return null
  const rows: ContextBreakdown['rows'] = []
  for (const c of Array.isArray(raw.categories) ? raw.categories : []) {
    if (!c || typeof c.name !== 'string' || !CTX_ROW_KINDS.has(c.kind)) continue
    rows.push({ id: typeof c.id === 'string' ? c.id : null, name: c.name, tokens: num(c.tokens), kind: c.kind })
  }
  const mb = raw.messageBreakdown
  let messages: ContextBreakdown['messages'] = null
  if (mb && typeof mb === 'object') {
    const byTool = (Array.isArray(mb.toolCallsByType) ? mb.toolCallsByType : [])
      .filter((t) => t && typeof t.name === 'string')
      .map((t) => ({ name: t.name, tokens: num(t.callTokens) + num(t.resultTokens) }))
      .filter((t) => t.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 8)
    messages = {
      toolCalls: num(mb.toolCallTokens),
      toolResults: num(mb.toolResultTokens),
      attachments: num(mb.attachmentTokens),
      assistant: num(mb.assistantMessageTokens),
      user: num(mb.userMessageTokens),
      other: num(mb.unattributedTokens) + num(mb.redirectedContextTokens),
      byTool
    }
  }
  const memoryFiles = (Array.isArray(raw.memoryFiles) ? raw.memoryFiles : [])
    .filter((f) => f && typeof f.path === 'string')
    .map((f) => ({ path: f.path, tokens: num(f.tokens) }))
    .sort((a, b) => b.tokens - a.tokens)
  const servers = new Map<string, { tokens: number; tools: number }>()
  for (const t of Array.isArray(raw.mcpTools) ? raw.mcpTools : []) {
    // 只算进了窗口的:`isLoaded` 缺 → 当 false,理由同 toContextCost(宁可说少)。
    if (!t || t.isLoaded !== true) continue
    const name = typeof t.serverName === 'string' && t.serverName ? t.serverName : '(未知)'
    const acc = servers.get(name) ?? { tokens: 0, tools: 0 }
    acc.tokens += num(t.tokens)
    acc.tools += 1
    servers.set(name, acc)
  }
  const mcpServers = [...servers].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.tokens - a.tokens)
  const thr = num(raw.autoCompactThreshold)
  return {
    model: typeof raw.model === 'string' ? raw.model : '',
    totalTokens: total,
    maxTokens: max,
    autoCompactAt: raw.isAutoCompactEnabled === true && thr > 0 ? thr : null,
    rows,
    messages,
    memoryFiles,
    mcpServers
  }
}

/** `q.askSideQuestion` 的形状 —— sdk.d.ts 的 Query 上**没声明**(0.3.322),只在 sdk.mjs 运行时里有。 */
type AskSideQuestionFn = (
  question: string,
  opts?: { history?: SideQaTurn[]; signal?: AbortSignal }
) => Promise<{ response?: unknown; synthetic?: unknown } | null>

/**
 * 「岔开问一句」:CLI 的 `/btw`。两处驱动(本机 agent.ts / 节点 headless-query-driver.ts)共用。
 *
 * 为什么用它而不是自己 fork 一段会话(实测,e2e/labs/_side-question-probe.mjs):
 *  · 不带工具(CLI 里 canUseTool 恒 deny)、maxTurns 1、**不写会话记录**(jsonl 里查过,问答都不在);
 *  · 复用主线程的 cache 前缀且不写 cache —— 自己 fork 换了工具集/系统提示就是整段 cache miss;
 *  · 主回合**正在跑**时照样能问,0.6s 就回,不等主回合、不污染主回合输出;
 *  · 一个回合都没跑过也能问(照答,不是 null)。
 *
 * ⚠️ 这个方法**没进公开类型**:窄转型 + typeof 判在不在,不在就说清楚,不抛。
 * ⚠️ abort 之后 SDK 是 **reject**(DOMException AbortError),不是 resolve null —— 所以取消要在
 *    catch 里按 `signal.aborted` 认,别指望回包。
 */
export async function askSideVia(
  q: unknown,
  question: string,
  history: SideQaTurn[],
  signal?: AbortSignal
): Promise<SideAnswer> {
  const fn = (q as { askSideQuestion?: AskSideQuestionFn } | null)?.askSideQuestion
  if (typeof fn !== 'function') return { ok: false, error: '这一版 Claude Code SDK 没有侧问接口。' }
  if (signal?.aborted) return { ok: false, error: '已取消。', cancelled: true }
  try {
    const r = await fn.call(q, question, { ...(history.length ? { history } : {}), ...(signal ? { signal } : {}) })
    const text = r && typeof r.response === 'string' ? r.response : null
    return { ok: true, text, synthetic: text !== null && r?.synthetic === true }
  } catch (err) {
    if (signal?.aborted) return { ok: false, error: '已取消。', cancelled: true }
    return { ok: false, error: toFriendlyError(err) }
  }
}
