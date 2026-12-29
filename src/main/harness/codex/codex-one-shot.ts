// ─────────────────────────────────────────────────────────────────────────────
// Codex 上的一次性问答(多引擎 R6,§4.9):起名、建议、打标签、排期这类「问一句拿一段字」
// ─────────────────────────────────────────────────────────────────────────────
//
// 挂在会话共用的那台 app-server 上:开一个 `ephemeral` 线程(不进 thread/list、不落 rollout)、
// 跑一轮、取最终回答、`thread/unsubscribe` 放掉。
//
// ── 不带工具,是在请求体里真的拿掉了,不只是沙箱 ──────────────────────────────────
// 12-22 实测(0.179.0,本地代理看请求体的 `tools`):默认带 exec_command / write_stdin / web_search /
// multi_agent_v1 / goals / list_agent_models / message_user / view_image。下面 {@link ONE_SHOT_CONFIG}
// 那几项关掉后只剩 message_user、view_image(后者只读看图,没找到关它的键)。对照组(不关)模型照样
// 跑了 `ls /`,关掉后回「NOTOOLS」—— 这几个键是生效的。再加 read-only 沙箱 + approvalPolicy never
// 兜底:就算哪天多出一个工具,也写不了盘、不会弹审批(没人认领的审批引擎层回错误 = 不批)。
//
// ── baseInstructions(精简系统提示)────────────────────────────────────────────
// 不换的话 Codex 自带的系统提示每次 ~4.8k token(工具全开 ~8k),换成一句话后 ~1.2k(同一个问题实测)。
// 但 ChatGPT 订阅后端以前拒过自定义 instructions —— 所以:带着精简提示失败时,不带再试一次;**重试成功**才认定是
// 提示的锅,这个引擎此后不再带(重试也失败说明不是它,保持原样)。12-23 订阅账号实测(0.180.0):现在收,没有拒。
//
// ── 小活用轻量模型(12-23)────────────────────────────────────────────────────
// 起名、打标签这类小活,Claude 那边用的是 Haiku;Codex 这边不传模型就是账号默认的最大那个(订阅下是 astra)。
// 换成目录里标着「便宜、给简单活」的 luna:同一句起名,交替各跑 8 次,中位数 1.9 秒对 2.8 秒(两组不重叠),也少吃他的 5 小时额度。`light: true` 时挑它
// (codex-models.ts:只有订阅登录才挑,网关 / API key 上不知道有没有这个模型)。{@link LEAN_CONFIG} 再关掉订阅下才会
// 冒出来的一组功能,输入从约 6.7k token 降到 4.1k。这两样和精简提示是一套:失败时一起退回。
//
// R7:不许 import electron。

import type { Account } from '../../../shared/account'
import type { ModelChoice } from '../../../shared/agent'
import type { ModelSlot } from '../../../shared/model-config'
import { accountModelChoices, accountSlotModel } from '../account-models'
import { EngineRpcError, RPC_METHOD_NOT_FOUND } from '../engine-connection'
import type { CodexEngine } from './codex-engine'
import type { ThreadItem, ThreadStartResponse, Turn, TurnError, TurnStartResponse } from './codex-protocol.gen'
import { codexLightModel, settled } from './codex-models'
import { friendlyCodexError } from './codex-translate'

type AgentMessage = Extract<ThreadItem, { type: 'agentMessage' }>

/** 关掉的工具(键名来自 codex 二进制里的 features 表,效果见文件头的实测)。 */
export const ONE_SHOT_CONFIG: Readonly<Record<string, string | boolean>> = Object.freeze({
  'features.shell_tool': false,
  'features.unified_exec': false,
  web_search: 'disabled',
  'features.multi_agent': false,
  'features.goals': false
})

/** 精简那一套多关的功能:它们只往请求里塞说明和工具,问一句话用不上(12-23 订阅实测:0.180.0 都认)。 */
export const LEAN_CONFIG: Readonly<Record<string, boolean>> = Object.freeze({
  'features.image_generation': false,
  'features.apps': false,
  'features.plugins': false,
  'features.tool_suggest': false,
  'features.skill_mcp_dependency_install': false,
  'features.computer_use': false,
  'features.browser_use': false,
  'features.in_app_browser': false,
  'features.sleep_tool': false,
  'skills.include_instructions': false
})

/**
 * 一次性问答的推理档。不传就是模型自己的默认档 —— 12-22 经 litellm(deepseek-v4-flash)拿「今日建议」的真 prompt
 * 各跑 6–8 次:默认档推理 355–1470 token、4.2–15.4s(建议的 12s 超时 1/8 超);low 300–568 token、4.1–6.3s;
 * minimal 0 token、1.3–1.8s。Claude 那边这些槽位用的是轻量模型,这里对齐成浅推理。
 * 选 low 不选 minimal:订阅目录里的模型最低就是 low(12-23 `model/list` 实测),不支持的档位是 400。
 */
export const ONE_SHOT_EFFORT = 'low'

export const LEAN_BASE_INSTRUCTIONS = 'You answer one request directly and concisely. You have no tools: do not try to run commands, read files or browse.'

export interface CodexOneShotRequest {
  prompt: string
  /** 图片(data: URL / http URL),按顺序跟在文字后面。 */
  images?: readonly string[]
  cwd: string
  model?: string
  /** 小活:没指定 `model` 时,订阅账号上换成目录里的轻量模型(文件头)。 */
  light?: boolean
  /** JSON Schema → `turn/start.outputSchema`(实测回的就是一段合格 JSON 文本)。 */
  schema?: unknown
  timeoutMs?: number
  signal?: AbortSignal
}

export interface CodexOneShotResult {
  text: string
  /** 这一次的 token 总数(`thread/tokenUsage/updated` 的 total);没收到就是 null。 */
  tokens: number | null
}

/** 超时 / 被取消。调用方据此记「中断」,不当成模型报错。 */
export class CodexOneShotAbortError extends Error {
  override name = 'AbortError'
}

/** 这一轮跑完但失败了(turn.status = failed)。`message` 是给人看的,`detail` 是原文。 */
export class CodexOneShotTurnError extends Error {
  constructor(
    message: string,
    readonly detail: string | undefined,
    readonly auth: boolean
  ) {
    super(message)
  }
}

export interface CodexOneShot {
  (req: CodexOneShotRequest): Promise<CodexOneShotResult>
  /** 现在还带不带精简提示(测试 / 诊断用)。 */
  readonly lean: boolean
}

/**
 * 一次性问答在 Codex 上用哪个模型。`account` 是**这台引擎自己钉的**账号(`harness.layer.accountId`)。
 * 只认协议对得上的账号里明写的那一格(待办排期不配跟秘书,和 Claude 那边同一条规矩);其余一律不传,
 * 让 Codex 用它自己的默认模型。
 *
 * ⚠️ 不能复用 `resolveModel`:它在订阅档会兜一个 Haiku 名字(`slotDefaultModel`),发给 Codex 就是
 *    一个它不认的模型。也不能顺着全局默认账号往下找 —— 全局默认多半是 Claude 账号,模型名是
 *    另一个命名空间的。
 */
export function codexSlotModel(account: Pick<Account, 'protocol' | 'models'> | undefined, slot: ModelSlot): string | undefined {
  return accountSlotModel('codex', account, slot)
}

/**
 * Codex 会话的模型单子该不该由**账号**说了算。`null` = 不管,照问 `model/list`。
 *
 * 网关账号(API key)下 `model/list` 回的是 Codex 内置的 OpenAI 目录(12-22 经 litellm 实测:
 * `gpt-6.3-astra` 等十二个,网关上一个都没有),选了就 400。所以网关账号:拉过目录就用目录,
 * 没拉过就只给账号各格明写的那几个名字。订阅账号 `model/list` 是真的,不管。
 * 同 `modelListFor`(渲染层)那条「网关目录优先」;这里在主进程做,手机那条路(`chat.models`
 * 直接用会话报的单子)也就对了。
 */
export function codexAccountModels(account: Pick<Account, 'protocol' | 'kind' | 'models' | 'modelCatalog'> | undefined): ModelChoice[] | null {
  return accountModelChoices('codex', account)
}

/** 超时发生在 turn/started 之前时,最多再挂多久等它来(来了发 interrupt)。 */
const LINGER_MS = 60_000

export function createCodexOneShot(engine: CodexEngine, opts: { lingerMs?: number } = {}): CodexOneShot {
  let lean = true
  const lingerMs = opts.lingerMs ?? LINGER_MS

  const ask = async (req: CodexOneShotRequest): Promise<CodexOneShotResult> => {
    const deadline = req.timeoutMs !== undefined ? Date.now() + req.timeoutMs : undefined
    if (!lean) return runOnce(engine, req, false, deadline, lingerMs)
    try {
      return await runOnce(engine, req, true, deadline, lingerMs)
    } catch (err) {
      if (!(err instanceof CodexOneShotTurnError || err instanceof EngineRpcError)) throw err
      const again = await runOnce(engine, req, false, deadline, lingerMs)
      lean = false
      return again
    }
  }
  Object.defineProperty(ask, 'lean', { get: () => lean })
  return ask as CodexOneShot
}

async function runOnce(engine: CodexEngine, req: CodexOneShotRequest, lean: boolean, deadline: number | undefined, lingerMs: number): Promise<CodexOneShotResult> {
  const ctl = new AbortController()
  const abort = (): void => ctl.abort()
  if (req.signal?.aborted) throw new CodexOneShotAbortError('已取消')
  const left = deadline !== undefined ? deadline - Date.now() : undefined
  if (left !== undefined && left <= 0) throw new CodexOneShotAbortError('超时')
  req.signal?.addEventListener('abort', abort, { once: true })
  const timer = left !== undefined ? setTimeout(abort, left) : undefined

  const release = engine.acquire()
  let threadId: string | null = null
  let detach: (() => void) | null = null
  let started = false
  let interruptWanted = false
  let turnRequested = false
  let turnId: string | null = null
  let lingering = false
  let lingerTimer: ReturnType<typeof setTimeout> | undefined
  let cleaned = false
  let engineGone = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    if (lingerTimer !== undefined) clearTimeout(lingerTimer)
    detach?.()
    // ephemeral 线程不落盘,但 app-server 里还挂着,不放掉会一直占内存到进程回收。
    // 进程已经没了就不发:线程跟着没了,发了反倒会为这一个请求再拉起一个 codex。
    if (threadId && !engineGone) void engine.request('thread/unsubscribe', { threadId }).catch(() => {})
    release()
  }
  const interrupt = (): void => {
    if (threadId && turnId) void engine.request('turn/interrupt', { threadId, turnId }).catch(() => {})
  }
  try {
    const model = req.model ?? (lean && req.light ? await settled(codexLightModel(engine)) : undefined)
    const st = await guard(ctl.signal, () =>
      engine.request<ThreadStartResponse>(
        'thread/start',
        {
          cwd: req.cwd,
          ephemeral: true,
          sandbox: 'read-only',
          approvalPolicy: 'never',
          config: { ...ONE_SHOT_CONFIG, ...(lean ? LEAN_CONFIG : {}) },
          ...(lean ? { baseInstructions: LEAN_BASE_INSTRUCTIONS } : {}),
          ...(model ? { model } : {})
        },
        ctl.signal
      )
    )
    const tid = st.thread.id
    threadId = tid

    const messages: AgentMessage[] = []
    let tokens: number | null = null
    let lastError: TurnError | null = null
    let settle!: { resolve: (t: Turn) => void; reject: (e: Error) => void }
    const done = new Promise<Turn>((resolve, reject) => (settle = { resolve, reject }))
    // 中止时它会在没人 await 的时候被拒(还卡在 turn/start 上)—— 先挂个空处理,别成了 unhandled rejection。
    done.catch(() => {})
    detach = engine.attach(tid, {
      onNotification(method, p) {
        if (method === 'item/completed') {
          const item = p['item'] as { type?: string } | undefined
          if (item?.type === 'agentMessage') messages.push(item as AgentMessage)
        } else if (method === 'thread/tokenUsage/updated') {
          const total = (p['tokenUsage'] as { total?: { totalTokens?: unknown } } | undefined)?.total?.totalTokens
          if (typeof total === 'number') tokens = total
        } else if (method === 'error') {
          if (p['willRetry'] !== true) lastError = (p['error'] ?? null) as TurnError | null
        } else if (method === 'turn/started') {
          started = true
          const id = (p['turn'] as { id?: unknown } | undefined)?.id
          // turn/start 被我们自己中止时拿不到回包,id 只能从这里来。
          if (!turnId && typeof id === 'string') turnId = id
          // turn/start 的回包里已经有 turnId,但 turn/started 之前发 interrupt 会被拒(§5.3 P1b-3 实测)。
          if (interruptWanted) interrupt()
        } else if (method === 'turn/completed') {
          settle.resolve(p['turn'] as Turn)
          if (lingering) cleanup()
        }
      },
      onServerRequest: async (method) => {
        // 不该出现(工具都关了、approvalPolicy never),出现了也不批。
        throw new EngineRpcError(method, RPC_METHOD_NOT_FOUND, '一次性问答不带工具')
      },
      onEngineExit: (info) => {
        engineGone = true
        settle.reject(new Error(`codex 进程退出了${info.error ? `:${info.error.message}` : ''}`))
        if (lingering) cleanup()
      }
    })
    const onAbort = (): void => {
      if (started) interrupt()
      else interruptWanted = true
      settle.reject(new CodexOneShotAbortError(req.signal?.aborted ? '已取消' : '超时'))
    }
    if (ctl.signal.aborted) onAbort()
    else ctl.signal.addEventListener('abort', onAbort, { once: true })

    const input = [{ type: 'text', text: req.prompt, text_elements: [] }, ...(req.images ?? []).map((url) => ({ type: 'image', url }))]
    turnRequested = !ctl.signal.aborted
    const ts = await guard(ctl.signal, () =>
      engine.request<TurnStartResponse>(
        'turn/start',
        { threadId: tid, input, effort: ONE_SHOT_EFFORT, ...(req.schema !== undefined ? { outputSchema: req.schema } : {}) },
        ctl.signal
      )
    )
    turnId = ts.turn.id

    const turn = await done
    if (turn.status === 'interrupted') throw new CodexOneShotAbortError('被中断')
    if (turn.status === 'failed') {
      const err = turn.error ?? lastError
      const f = friendlyCodexError(err)
      throw new CodexOneShotTurnError(f.summary, err?.message, f.auth)
    }
    return { text: finalText(messages), tokens }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    req.signal?.removeEventListener('abort', abort)
    // 回合已经发出去、但还没 turn/started 就放弃了:这时撤监听,turn/started 来了没人发 interrupt,
    // 这一轮会照跑完、白烧额度。先挂着,等它来了停掉(或者 completed / 进程没了 / 兜底超时)再收尾。
    if (interruptWanted && !started && turnRequested && threadId) {
      lingering = true
      lingerTimer = setTimeout(cleanup, lingerMs)
      lingerTimer.unref?.()
    } else cleanup()
  }
}

/** 请求被我们自己的 signal 中止 → 统一成 AbortError(EngineConnection 抛的是它自己的中止错误)。 */
async function guard<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (signal.aborted) throw new CodexOneShotAbortError('超时或已取消')
    throw err
  }
}

/** 最终回答:有 `final_answer` 阶段的就只拼它们,否则取最后一条(前面的多半是中途的旁白)。 */
export function finalText(messages: readonly AgentMessage[]): string {
  const finals = messages.filter((m) => m.phase === 'final_answer')
  if (finals.length) return finals.map((m) => m.text).join('\n').trim()
  return (messages[messages.length - 1]?.text ?? '').trim()
}
