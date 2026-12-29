// 秘书 IPC handlers。Main 拥有 sidecar + 调度器 + 后台任务;渲染层只发 id/草稿(UNTRUSTED
// → 在 butler.ts 里 coerce)。
//
// 「和秘书对话」只有**一条**路径:`butler:send` / `butler:interrupt` 的流式会话,装配全在
// butler-session.ts。2026-07-31 删掉了并存的一次性 `butler:chat`(设计文档 P1-5)——
// 渲染层早已零调用,但它自带一整套重复的会话装配(自己拼 Options、自己配 canUseTool、自己挂
// 红线 hook、自己拼系统提示),于是每次改联网白名单/工具说明/权限档都得"两处口径一致"地改两遍,
// 至少发生过三次。**别再加第二条会话路径**:要加能力就加进 butler-session.ts。

import { BrowserWindow, ipcMain } from 'electron'
import { broadcast } from './fanout'
import { clearRunBusy } from './run-busy'
import { clearBgWork } from './bg-work'
import { pickImageFile } from './images'
import { BUTLER_RUN_ID } from '../shared/butler'
import { engineLabel } from '../shared/engines'
import type { AttentionActionResult, ResumeSessionResult, StartSessionResult } from '../shared/butler'
import type { AgentEvent, ImageInput } from '../shared/agent'
import type { ButlerHistoryReply } from '../shared/remote'
import { createButlerSession, type ButlerSession } from './butler-session'
import { butlerEngineNow, butlerSessionBuilder } from './butler-codex'
import type { ButlerEngine } from './butler-engine'
import { modelUnconfiguredWarning } from './model-config'
import {
  acceptProposal,
  addAvatarImage,
  addProposal,
  dismissProposal,
  removeAvatarImage,
  getSnapshot,
  noteChipUse,
  setChipPin,
  removeReplyDraft,
  removeRule,
  setAttentionOptions,
  setCalendarOptions,
  setJobEnabled,
  setPermissions,
  setPersona,
  setProfile,
  setRuleEnabled,
} from './butler'
import { notifyEvent } from './notify-event'
import { listJobViews } from './butler-jobs'
import { listRuleEvals, runRules } from './butler-rules'
import { sendReplyDraft } from './reply-draft-senders'
import { getBriefing } from './butler-briefing'
import {
  attentionMutedUntil,
  dismissAllAttention,
  dismissAttention,
  listAttention,
  muteAttention,
  noteAttentionOptionsChanged,
  noteRendererReady,
  runAttentionAction,
  snoozeAttention,
  unmuteAttention
} from './butler-attention'
import { openExternalUrl } from './open-with'
import { CH } from '../shared/api/channels'

// ── 流式秘书对话:**全 app 一个** ──────────────────────────────────────────────
//
// 以前是每个窗口一段(按 WebContents id 索引),那等于两个上下文互相分叉的秘书 ——
// 在一个窗口里说的话另一个窗口的她不知道,而两边看起来都是"同一个人"。手机接进来之后
// 这个问题会变成三份。现在只有一段,事件走 fanout 发给所有窗口 + 所有已连的手机。
//
// 顺带白捡一条:**Cmd+R 不再清空秘书对话**(以前窗口一重载,那段会话就随 WebContents 没了)。
let butlerSession: ButlerSession | null = null
const IMG_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_IMAGES = 8
const MAX_IMG_B64 = 14_000_000

/** Fail-safe coercion of untrusted image attachments from the butler composer. */
function coerceImages(raw: unknown): ImageInput[] {
  if (!Array.isArray(raw)) return []
  const out: ImageInput[] = []
  for (const im of raw) {
    if (out.length >= MAX_IMAGES) break
    if (!im || typeof im !== 'object') continue
    const o = im as Record<string, unknown>
    const mediaType = typeof o['mediaType'] === 'string' ? o['mediaType'] : ''
    const dataBase64 = typeof o['dataBase64'] === 'string' ? o['dataBase64'] : ''
    if (IMG_TYPES.has(mediaType) && dataBase64 && dataBase64.length <= MAX_IMG_B64) out.push({ mediaType, dataBase64 })
  }
  return out
}

/**
 * 下一段会话要接着哪一段 SDK 会话说。null = 开新的(**这是默认**)。
 *
 * 「继续」按钮只写这个变量、不建会话 —— 会话在**下一次真的说话**时才建起来,分隔线也在
 * 那一刻才发。按了按钮却一句话都没说,时间线上不该多出任何东西。
 */
let pendingResume: string | null = null

/**
 * 那一段秘书对话(第一次用时才建)。事件发给所有窗口 + 所有已连的手机。
 *
 * **建起来的那一刻发一条 `boundary`** —— 这是分隔线唯一的发射点,所以它天然"始终表达真实
 * 会话分隔位置":凡是会话真的断过一次(手动开新、按继续、权限变更、重新登录、进程重启),
 * 都必然经过这里;凡是没断过,这里就不会执行。
 *
 * 唯一的例外是"背后的 CLI 死了、带着 resume 原样重建"那一支(见函数体):上下文本来就是接着的,
 * 从用户看来没有断,所以不画线。
 */
function theSession(): ButlerSession {
  if (butlerSession?.isAlive()) {
    // 秘书的引擎 / 账号在这段建起来之后换过了(设置页里改的):从这一句起换过去。比的是「建它那一刻该用哪台」
    // 而不是「它跑在哪台」—— 按「继续」接回来的 Claude 老会话在秘书选了 Codex 时照样留着,不会被这里拆掉。
    const next = butlerEngineNow()
    if (butlerWanted === next.key) return butlerSession
    // 引擎没变、只换了账号:同一个引擎读得懂自己的记录,接着原来那段说。
    const resume = butlerEngine?.runtime === next.runtime ? butlerSession.resumeId() : undefined
    dropButlerSession()
    pendingResume = null
    if (resume) return (butlerSession = buildButler(resume, next))
    broadcast(CH.agent.event, {
      kind: 'notice',
      runId: BUTLER_RUN_ID,
      level: 'info',
      text: `助理的引擎换了,从这一句起改用 ${engineLabel(next.runtime)}${next.harness ? `(${next.harness.name})` : ''}。之前聊的她不记得了 —— 对话记录不跨引擎。`
    } satisfies AgentEvent)
    return openButler(undefined, next)
  }
  if (butlerSession) {
    // 背后的 CLI 子进程已经死了(崩溃 / OOM / 被杀 / resume 不到 —— B1,2026-11-07)。原来这里
    // 照样把它还回去:这一句进了死会话,busy:true 之后再也没有 busy:false,抽屉一直转圈。
    // 重建,**接着原来那段**(用户没按「新会话」,不许替他换成一段新的 —— resume 不到就让新的
    // 那段再如实说一遍"没接上",见 butler-session 的 BUTLER_RESUME_MISSING_TEXT)。
    // 不发 boundary:那条线写的是「接着上面这段继续」/「新会话」,而这里从用户看来是同一段,
    // resume 不到时更会和紧跟着的"没接上"自相矛盾。死因已经由旧会话自己说过了。
    const resume = butlerSession.resumeId()
    // 记着原来那段建起来时「该用哪台」:重建只是接着说,设置要是在这期间换了,下一句照样换过去。
    const wanted = butlerWanted
    dropButlerSession()
    butlerSession = buildButler(resume, butlerEngine ?? butlerEngineNow(resume))
    butlerWanted = wanted
    return butlerSession
  }
  const resume = pendingResume ?? undefined
  pendingResume = null
  // 「继续」接的那段在哪台上说的就接在哪台上(butler-engine.ts 的规则)。
  return openButler(resume, butlerEngineNow(resume))
}

/** 秘书这段跑在哪台上、建它那一刻默认该用哪台(theSession 据后者判设置换没换)。 */
let butlerEngine: ButlerEngine | null = null
let butlerWanted: string | null = null

function buildButler(resume: string | undefined, engine: ButlerEngine): ButlerSession {
  butlerEngine = engine
  butlerWanted = butlerEngineNow().key
  const build = butlerSessionBuilder(engine)
  return createButlerSession((event) => broadcast(CH.agent.event, event), { ...(resume ? { resume } : {}), ...(build ? { build } : {}) })
}

/** 下一句会落到哪台上(和 theSession 的四支一一对应,只读不建)。 */
function nextButlerEngine(): ButlerEngine {
  if (butlerSession?.isAlive()) return butlerWanted === butlerEngineNow().key && butlerEngine ? butlerEngine : butlerEngineNow()
  if (butlerSession) return butlerEngine ?? butlerEngineNow(butlerSession.resumeId())
  return butlerEngineNow(pendingResume ?? undefined)
}

/** 建一段并发分隔线(分隔线唯一的发射点,见 theSession 的注释)。 */
function openButler(resume: string | undefined, engine: ButlerEngine): ButlerSession {
  butlerSession = buildButler(resume, engine)
  const boundary: AgentEvent = { kind: 'boundary', runId: BUTLER_RUN_ID, mode: resume ? 'resumed' : 'new' }
  broadcast(CH.agent.event, boundary)
  return butlerSession
}

/**
 * 「新会话」/「继续」两颗按钮共用的一半:把在跑的那段拆掉,下次说话时懒重建。
 *
 * 拆掉本身**不发分隔线** —— 线在新的那段真的建起来时才发(见 `theSession`)。
 */
function dropButlerSession(): void {
  butlerSession?.end()
  butlerSession = null
  // 秘书的 runId 是常量 BUTLER_RUN_ID——没有活着的 Query 了,这是唯一还能清掉「跑没跑」
  // 「有没有后台活」这两张表的地方(同 ipc-context.ts 的 reapSessionsIfNobodyWatching)。
  clearRunBusy(BUTLER_RUN_ID)
  clearBgWork(BUTLER_RUN_ID)
}

/** 手动开一段全新的会话(她不再记得之前聊的)。返回给调用方当回执。 */
export function startNewButlerSession(): StartSessionResult {
  dropButlerSession()
  pendingResume = null
  return { ok: true }
}

/**
 * 手动接上一段会话往下说。
 *
 * 拿的是**日志里记的最近一次 SDK 会话 id**,所以重启之后仍然接得上(那份记录在 CLI 那边
 * 以 sessionId 为名活在磁盘上)。从没说过话时没有可接的东西,如实回绝。
 */
export async function resumeLastButlerSession(): Promise<ResumeSessionResult> {
  const { lastButlerSessionId } = await import('./butler-log')
  const id = lastButlerSessionId()
  if (!id) return { ok: false, message: '还没有可以接着说的那一段。' }
  dropButlerSession()
  pendingResume = id
  return { ok: true }
}

/**
 * 权限一改就把在跑的秘书会话拆掉,下次发消息时懒重建。
 *
 * WHY:enforcement 那一半(canUseTool)本来就现读快照、立即生效;但会话的**系统提示**里写着
 * "你有/没有终端",那是建会话时定下的。不重建的话,刚被放开权限的秘书会继续嘴硬说自己做不到
 * (反之刚被收紧的会一直去撞墙)。代价是模型端的上下文清零——抽屉里可见的历史是渲染层状态,
 * 不受影响;权限调整是明确的用户动作、也很少发生,所以宁可换取"说到做到"的一致性。
 */
/**
 * 批准/删除一份沉淀技能后,让**在跑的**秘书会话重读技能目录。
 *
 * 和上面那条「权限变了就拆会话」刻意不同:技能只是给她多/少一份文档,不改变"她以为自己能做
 * 什么",所以不值得清掉上下文 —— `reloadSkills()` 就够。拆会话的代价(她忘掉刚聊的内容)只有
 * 在提示本身说错话时才划得来。
 */
export async function reloadButlerSkills(): Promise<void> {
  await butlerSession?.reloadSkills()
}

/**
 * 重新登录之后,把秘书那段会话拆掉重开 —— 她那个 CLI 子进程是拿**过期的那份凭据**起来的,
 * 不换一个的话下一次定时任务照样撞同一句「OAuth session expired」。
 *
 * 代价和权限那条一样:模型端的上下文清零(抽屉里看得见的历史是渲染层状态,不受影响)。
 * 所以调用方(agent-ipc 的 `auth:relogin`)只在**真撞上过**认证失败时才叫这一下。
 *
 * 返回真的拆了没有 —— 没有活着的会话时什么都不用说。
 */
export function restartButlerAfterRelogin(): boolean {
  if (!butlerSession) return false
  dropButlerSession()
  const notice: AgentEvent = {
    kind: 'notice',
    runId: BUTLER_RUN_ID,
    level: 'info',
    text: '已经重新登录好了。刚才那会儿她这段对话没法继续,我给她重开了一段(之前聊过的内容她不再记得)。'
  }
  broadcast(CH.agent.event, notice)
  return true
}

function restartSessionsForPermissionChange(): void {
  if (!butlerSession) return
  dropButlerSession()
  const notice: AgentEvent = {
    kind: 'notice',
    runId: BUTLER_RUN_ID,
    level: 'info',
    text: '权限已更新,已按新权限重新开始一段对话(之前聊过的内容她不再记得)。'
  }
  broadcast(CH.agent.event, notice)
}

/** 发草稿(桌面 IPC 和手机 op 都走它)。实现在 reply-draft-senders.ts。 */
export { sendReplyDraft }

/**
 * 跟秘书说一句话。**桌面和手机走同一个函数**(远程 op `butler.send` 也调它)——
 * 别再加第二条会话路径,见文件头那条。
 */
export function sendToButler(prompt: string, images: ImageInput[] = [], echoId?: string): void {
  // 网关账号 + 秘书槽位没配模型 ⇒ 这句话发出去大概率被网关 400,而秘书这边没有"发送失败"
  // 的气泡可看——不拦的话用户只会觉得"秘书今天怎么不说话了"。提前拦、说清楚原因。
  // 按这句**实际会落到**的引擎查:「继续」的老对话可能不在秘书现在选的引擎上。
  const warn = modelUnconfiguredWarning('butler', { slot: 'butler', runtime: nextButlerEngine().runtime })
  if (warn) {
    // key 不带时刻:「模型没配」是个持续状态,你每说一句话都撞一次,不该攒成一串互不相干的通知。
    notifyEvent({
      key: 'butler:model-unconfigured',
      title: '助理没法回话',
      body: warn,
      level: 'warn',
      banner: false,
      target: { kind: 'butler' }
    })
    return
  }
  theSession().send(prompt, images, echoId)
}

export async function interruptButler(): Promise<void> {
  await butlerSession?.interrupt()
}

export function registerButlerHandlers(): void {
  ipcMain.handle(CH.butler.get, () => getSnapshot())
  ipcMain.handle(CH.butler.setProfile, (_e, name: unknown, avatar: unknown) => setProfile(name, avatar))
  ipcMain.handle(CH.butler.setPersona, (_e, persona: unknown) => setPersona(persona))
  // 秘书权限(档位 + 额外放行/永不使用名单 + 红线开关)。判定即时生效;会话重建见上面注释。
  ipcMain.handle(CH.butler.setPermissions, (_e, perms: unknown) => {
    const snap = setPermissions(perms)
    restartSessionsForPermissionChange()
    return snap
  })
  ipcMain.handle(CH.butler.setJobEnabled, (_e, id: unknown, on: unknown) => setJobEnabled(id, on))
  // 常驻规矩(设置→秘书→「按你立的规矩盯着」)。列表本身不用新读 API —— 它在 butler 快照里,
  // 设置页早就订阅了 `change` 事件。
  ipcMain.handle(CH.butler.setRuleEnabled, (_e, id: unknown, on: unknown) => setRuleEnabled(id, on))
  ipcMain.handle(CH.butler.removeRule, (_e, id: unknown) => removeRule(id))
  // 「立即检查一次」:当场跑一遍。**同步**跑得完(全是本机快照的纯读),所以不必像扫描那样
  // 搞一套"跑着呢"的状态 —— 除了 ask_butler 档,而那一档只是把提示词丢给长驻会话,不等它。
  ipcMain.handle(CH.butler.runRules, () => runRules())
  ipcMain.handle(CH.butler.ruleEvals, () => listRuleEvals())
  ipcMain.handle(CH.butler.jobs, () => listJobViews())
  ipcMain.handle(CH.butler.propose, (_e, draft: unknown) => addProposal(draft, 'manual'))
  ipcMain.handle(CH.butler.acceptProposal, (_e, id: unknown) => acceptProposal(id))
  ipcMain.handle(CH.butler.dismissProposal, (_e, id: unknown) => dismissProposal(id))
  // ── 发待发草稿:**唯一**真正发送的地方 ──────────────────────────────────────
  //
  // 只有用户点面板上那颗按钮才走到这里。秘书没有发消息的工具(她最多写一条草稿),所以
  // "她自作主张替我回了同事"在结构上就不可能 —— 不是靠权限档拦,是压根没有那个能力。
  // 发送由交草稿的那一家(插件)办,消息以**用户本人身份**发出,所以这一步必须由人按下。
  ipcMain.handle(CH.butler.sendReply, (_e, id: unknown, text: unknown) => sendReplyDraft(id, text))
  ipcMain.handle(CH.butler.discardReply, (_e, id: unknown) => removeReplyDraft(id, 'discarded'))
  // 会议自动计时开关(即时生效:tick 每次现读快照)。
  ipcMain.handle(CH.butler.setCalendarOptions, (_e, opts: unknown) => setCalendarOptions(opts))
  ipcMain.handle(CH.butler.briefing, () => getBriefing())
  // 秘书对话的**权威日志**(butler-log.ts)。手机那条线早就在读它(remote-ops 的
  // `butler.history`),桌面这半边一直缺 —— 于是"重启一次,这段对话就没了",而同一时刻
  // 手机上还看得见。回包和手机拿的是同一份、同一个接缝序号,不为桌面另起一套。
  ipcMain.handle(CH.butler.history, async (): Promise<ButlerHistoryReply> => {
    const { butlerHistory } = await import('./butler-log')
    const { isRunBusy } = await import('./run-busy')
    const { lines, seq } = butlerHistory()
    return { lines, seq, busy: isRunBusy(BUTLER_RUN_ID) }
  })
  // 手动切会话。两条都**只改意图、不建会话** —— 见 theSession 上的注释。
  ipcMain.handle(CH.butler.newSession, () => startNewButlerSession())
  ipcMain.handle(CH.butler.resumeSession, () => resumeLastButlerSession())
  // 「需要你关注」:列表 + 行内动作。阈值改完当场生效(现读快照 + 下面那句立刻重算一次)。
  ipcMain.handle(CH.butler.attention, () => listAttention())
  // 渲染层挂上 butler:event 监听了。**首次静默补算由它触发,不是定时器** —— 见
  // butler-attention.ts 里 noteRendererReady 的注释(广播赶在监听之前就丢了,而丢掉那一次
  // 会让自动弹出永久失效)。用 `on` 不用 `handle`:渲染层不需要回值,报到是单向的。
  ipcMain.on(CH.butler.rendererReady, () => noteRendererReady())
  ipcMain.handle(CH.butler.setAttentionOptions, (_e, opts: unknown) => {
    const snap = setAttentionOptions(opts)
    // 落盘之后当场重算一次:把某一类调成 0(=关掉)时,那些条目原先还会挂到下一跳(最多 30 秒),
    // 读起来像开关没生效。
    noteAttentionOptionsChanged()
    return snap
  })
  ipcMain.handle(CH.butler.dismissAttention, (_e, id: unknown) => dismissAttention(typeof id === 'string' ? id : ''))
  ipcMain.handle(CH.butler.dismissAllAttention, () => dismissAllAttention())
  ipcMain.handle(CH.butler.snoozeAttention, (_e, id: unknown) => snoozeAttention(typeof id === 'string' ? id : ''))
  ipcMain.handle(CH.butler.muteAttention, () => muteAttention())
  ipcMain.handle(CH.butler.unmuteAttention, () => unmuteAttention())
  // 冷启动才用得上:抽屉挂载时问一次"现在是不是静音中"。之后的实时值搭 attention 事件的
  // `mutedUntil` 那趟车(mute/unmute 都会紧跟一条),这里不轮询。
  ipcMain.handle(CH.butler.attentionMuted, () => attentionMutedUntil() ?? null)
  // ── 简报那排快捷 chips ──────────────────────────────────────────────────────
  //
  // 点一下记一次(抽哪几颗按这份记账算,见 renderer/butler-chips.ts)。权重由渲染层那个纯
  // 函数算好了传进来,这里只落盘 + 兜底。用 `on` 不用 `handle`:渲染层不等回值,记账失败
  // 也不该让点击卡住。
  ipcMain.on(CH.butler.noteChip, (_e, id: unknown, weight: unknown, at: unknown) => {
    noteChipUse(id, weight, at)
  })
  // 钉 / 不钉一颗插件 chip(设置 → 秘书「快捷按钮」)。插件的 suggestSlot 只是建议,这里才算数。
  ipcMain.handle(CH.butler.setChipPin, (_e, key: unknown, slot: unknown) => setChipPin(key, slot))
  // 「加入会议」等的外部链接。校验口径与全应用的链接打开统一(open-with.ts:
  // UNTRUSTED URL 只放行 http/https/mailto —— file:// 或自定义协议进 openExternal
  // 就是任意程序启动)。保留这个通道名免得动所有调用方。
  ipcMain.on(CH.butler.openUrl, (_e, url: unknown) => {
    openExternalUrl(url)
  })
  // 关注条目上的按钮(通用载体)。只收两个 id,剩下的全在 runAttentionAction 里现查。
  ipcMain.handle(CH.butler.attentionAction, (_e, itemId: unknown, actionId: unknown): Promise<AttentionActionResult> => {
    if (typeof itemId !== 'string' || typeof actionId !== 'string') return Promise.resolve({ ok: false, error: '没说按的是哪一颗。' })
    return runAttentionAction(itemId.slice(0, 400), actionId.slice(0, 80))
  })
  // Pick + persist a custom avatar image (OS dialog → content-addressed store),入库并选中它。
  // 返回整个快照(渲染层据此刷新那排磁贴);取消/读不了/没有窗口 → null。
  // allowSvg:头像只经 `<img>` 显示、从不发给模型,所以这条路(且只有这条路)收 SVG。
  //
  // ⚠️ 入库这一步**在主进程做**,不是"返回 id 让渲染层再调一次 setProfile" —— 见
  // butler.ts 的 addAvatarImage 注释(中间那一瞬没有引用,gc 的判据会把图当垃圾)。
  ipcMain.handle(CH.butler.pickAvatar, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return null
    const ref = await pickImageFile(win, '选择头像', { allowSvg: true })
    return ref ? addAvatarImage(ref.id) : null
  })
  // 叉掉一张上传过的头像(在用的那张被删 → 回落默认预设)。边车文件由下次启动的 gc 收。
  ipcMain.handle(CH.butler.removeAvatar, (_e, id: unknown) => removeAvatarImage(id))
  // Streaming secretary chat — the ONLY butler conversation path (events ride 'agent:event'
  // with runId=BUTLER_RUN_ID). Fire-and-forget: send queues/steers, interrupt is graceful.
  ipcMain.on(CH.butler.send, (_event, prompt: unknown, images: unknown, echoId: unknown) => {
    if (typeof prompt !== 'string' && !Array.isArray(images)) return
    sendToButler(typeof prompt === 'string' ? prompt : '', coerceImages(images), typeof echoId === 'string' ? echoId.slice(0, 64) : undefined)
  })
  ipcMain.on(CH.butler.interrupt, () => void interruptButler())
}
