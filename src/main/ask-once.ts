// One-shot Agent SDK call — shared boilerplate for MAIN-PROCESS-ONLY "ask the model one
// question, get one string back" call sites.
//
// P2-4 (see 设计文档): classify.ts and run-naming.ts had
// 36 lines byte-for-byte identical, and the same shape (AbortController + timer, an `Options`
// object built the same way, an assistant/result message loop stitching a final string) showed
// up again in suggestions.ts / butler-briefing.ts.
// This is that shape, pulled out once.
//
// What this does NOT do, on purpose:
//   * It does not check `modelUnconfiguredWarning()`. That gate has caller-specific side effects
//     (plugins' llm.ask throws it as an error; others just log-and-return) that need to
//     run BEFORE anything below — so it stays at each call site, ahead of the `askOnce` call.
//   * It does not catch/retry. Timeouts abort the subprocess (via the timer below) same as
//     before, and any error (including the resulting abort) propagates to the caller — some
//     callers wrap this in their own try/catch and return a fallback value, others let it bubble
//     further (suggestions.ts, plugins' llm.ask). Preserving THAT difference is the point of this
//     refactor: pure dedup, not a behavior change.

import { query, type CanUseTool, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { app } from 'electron'
import { recordSpend } from './background-spend'
import { BACKGROUND_ENGINES, type BackgroundEngine } from './harness/background-engines'
import { backgroundTargetFor, modelFor, sdkEnvOptions } from './model-config'
import type { BackgroundSlot } from './slot-bindings'
import type { Harness, HarnessRuntime } from '../shared/harness'
import { engineLabel } from '../shared/engines'
import { SMALL_MODEL_SLOTS, type ModelSlot } from '../shared/model-config'

export interface AskOnceOpts {
  /** Hard ceiling before the subprocess gets aborted. Omit for no timeout (no call site does). */
  timeoutMs?: number
  /** SDK `maxTurns`. Every call site passes 1. */
  maxTurns?: number
  /** Working dir for the subprocess. Defaults to `app.getPath('userData')` — every call site's
   *  value today; the param exists only so the signature has an escape hatch. */
  cwd?: string
  /** Explicit tool allowlist. Most call sites pass `[]` (no tools); butler-briefing's
   *  `polishGreeting` never sets this key at all — omit it to match it. */
  allowedTools?: string[]
  /** SDK `tools`:内建工具留哪几个。`[]` = 一个都不留(只剩 `mcpServers` 里的)。不传 = SDK 缺省。 */
  tools?: Options['tools']
  /** 从外面中止(用户点了停、发起的插件停了)。 */
  signal?: AbortSignal
  /** Deny-all tool gate a call site can layer on top of (or instead of) `allowedTools`. */
  canUseTool?: CanUseTool
  /** butler-briefing's `polishGreeting` pins this to `{}`; others omit
   *  the key entirely (SDK default). */
  mcpServers?: Options['mcpServers']
  /**
   * How to stitch the final string together.
   *   - default (`true`): `resultText.trim() || assistantText.trim()` — matches
   *     suggestions.ts.
   *   - `false`: the untrimmed `resultText || assistantText` that classify.ts/run-naming.ts
   *     actually use (36-line-identical pair — see file header).
   */
  trim?: boolean
  /**
   * Fall back to the accumulated assistant text when the result text is empty (default `true`).
   * `false` replicates butler-briefing's `polishGreeting`, which never even looks at `assistant`
   * messages — only a successful `result` message counts, so it also never falls back.
   */
  fallbackToAssistant?: boolean
  /**
   * Fires exactly when a terminal `result` message arrives (before the loop breaks), with the
   * text accumulated so far. Lets a caller reproduce a diagnostic side effect at that exact point
   * (e.g. logging `subtype`+length there, regardless of `trim`/success).
   */
  onResult?: (message: Extract<SDKMessage, { type: 'result' }>, text: { resultText: string; assistantText: string }) => void
  /**
   * 这段回答合不合用(要 JSON 的调用方传 shared/json-reply 的 hasJsonObject)。**只在这一格不由 Claude 跑时起作用**:
   * 那边答出来不合用、或者出错(超时 / 取消除外),这一次退回 Claude 再问(多引擎 §4.9,12-22 定)。
   * 不传 = 不做这一步,那边的错误照原样抛给调用方。
   */
  accept?: (text: string) => boolean
  /** 点名用这个模型,不看这一格的设置。只管 Claude 那条路:这一格由别的引擎答时不生效。 */
  model?: string
  /** 这一次实际是谁答的(退回 Claude 时带原因)。只在拿到回答时调用。 */
  onEngine?: (via: AskOnceVia) => void
}

export interface AskOnceVia {
  runtime: HarnessRuntime
  /** 用的模型;缺席 = 没指定,引擎自己的默认。 */
  model?: string
  /** 退回 Claude 的原因:答得不合用 / 出错 / 带了图(别的引擎这条路还不收图)/ 要工具(这条路刻意不带工具)。 */
  fallback?: 'unusable' | 'error' | 'images' | 'tools'
}

/**
 * Ask the model one question, get one string back. Builds the AbortController+timer+`Options`
 * boilerplate shared by the one-shot call sites above, runs `prompt` through `query()`, and
 * collects the assistant/result messages into a single string (see {@link AskOnceOpts.trim} and
 * {@link AskOnceOpts.fallbackToAssistant} for the two ways call sites actually combine them).
 *
 * `slot` is used both as `modelFor`'s primary lookup key and (cast) as the background-layer
 * selector for `modelFor`/`sdkEnvOptions` — exactly what every call site did today by repeating
 * the same slot literal twice (e.g. `modelFor('classify', { slot: 'classify' })`). Only
 * background slots call this (never `'main'`).
 */
export async function askOnce(
  slot: ModelSlot,
  prompt: string | AsyncIterable<SDKUserMessage>,
  opts: AskOnceOpts = {}
): Promise<string> {
  // 这些调用方全都不属于某一段会话(起名的是运行面板里的命令、建议是每天一份、其余是秘书 / 待办 /
  // 插件),由哪个引擎答看这一格自己的设置,没设就跟默认引擎(shared/engine-binding.ts)。
  const { runtime, harness } = backgroundTargetFor(slot as BackgroundSlot)
  const engine = BACKGROUND_ENGINES[runtime]
  if (engine && harness) return askViaEngine(engine, harness, slot, prompt, opts)
  const text = await askClaude(slot, prompt, opts)
  opts.onEngine?.(claudeVia(slot, opts))
  return text
}

function claudeVia(slot: ModelSlot, opts: AskOnceOpts, fallback?: AskOnceVia['fallback']): AskOnceVia {
  const model = opts.model ?? modelFor(slot, { slot: slot as BackgroundSlot })
  return { runtime: 'claude-code', ...(model ? { model } : {}), ...(fallback ? { fallback } : {}) }
}

async function askViaEngine(engine: BackgroundEngine, h: Harness, slot: ModelSlot, prompt: string | AsyncIterable<SDKUserMessage>, opts: AskOnceOpts): Promise<string> {
  let fallback: NonNullable<AskOnceVia['fallback']>
  if (typeof prompt !== 'string') {
    fallback = 'images'
  } else if (wantsTools(opts)) {
    fallback = 'tools'
  } else {
    try {
      const model = engine.slotModel(h, slot)
      const r = await engine.ask(h, {
        prompt,
        cwd: opts.cwd ?? app.getPath('userData'),
        ...(model ? { model } : {}),
        light: SMALL_MODEL_SLOTS.includes(slot),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {})
      })
      // 只有 Claude 报钱;别的引擎(订阅按窗口、API key 由对方计费)只记 token。
      recordSpend(slot, { tokens: r.tokens ?? 0, costUsd: 0 })
      if (!opts.accept || opts.accept(r.text)) {
        opts.onEngine?.({ runtime: h.runtime, ...(model ? { model } : {}) })
        return r.text
      }
      fallback = 'unusable'
    } catch (err) {
      // 没拿到回答 ⇒ 和 Claude 那边超时一样只记次数(见 askClaude 里 `accounted` 那段)。
      recordSpend(slot, { aborted: 1 })
      // 超时 / 取消:时间已经花完了,再问一遍 Claude 只会让调用方等两倍 —— 照今天的失败处理。
      if (!opts.accept || engine.isAbort(err)) throw err
      fallback = 'error'
    }
  }
  console.warn(`[ask-once] ${slot}:${engineLabel(h.runtime)} ${FALLBACK_WHY[fallback]},这一次退回 Claude`)
  let text: string
  try {
    text = await askClaude(slot, prompt, opts)
  } catch (err) {
    reportFallback({ slot, runtime: h.runtime, fallback, ok: false, error: (err as Error)?.message ?? String(err) })
    throw err
  }
  reportFallback({ slot, runtime: h.runtime, fallback, ok: true })
  opts.onEngine?.(claudeVia(slot, opts, fallback))
  return text
}

/** 这一格该由别的引擎答、这一次却退回 Claude 答了(或者退回之后 Claude 也没答出来)。 */
export interface AskOnceFallbackEvent {
  slot: ModelSlot
  /** 本来该答的那个引擎。 */
  runtime: HarnessRuntime
  fallback: NonNullable<AskOnceVia['fallback']>
  /** 退回之后 Claude 答出来了没有。false = 两边都没答成,调用方会拿到 Claude 那边的错误。 */
  ok: boolean
  error?: string
}

/**
 * 兜回 Claude 的去处(0-9):以前只有一行 console.warn,用户看到的是"选的是别的引擎,后台却在花
 * Claude 的额度"而不知道为什么。挂在 index.ts,那边转成一条只记 🔔 的通知。
 *
 * 用注册而不是直接 import notify-event:那条链经 butler 绕得回 ask-once,成环。
 * 每种(引擎 × 原因 × 成败)每个进程只报一次 —— 带图 / 要工具这两种是结构性的,每次都会退,逐次报就是刷屏。
 */
let fallbackListener: ((e: AskOnceFallbackEvent) => void) | null = null
const reported = new Set<string>()

export function setAskOnceFallbackListener(fn: ((e: AskOnceFallbackEvent) => void) | null): void {
  fallbackListener = fn
  reported.clear()
}

function reportFallback(e: AskOnceFallbackEvent): void {
  const k = `${e.runtime}:${e.fallback}:${e.ok ? 'ok' : 'fail'}`
  if (!fallbackListener || reported.has(k)) return
  reported.add(k)
  try {
    fallbackListener(e)
  } catch (err) {
    console.warn('[ask-once] 兜回提示没发出去:', (err as Error).message)
  }
}

/** 给通知用的人话(index.ts 那边拼标题 / 正文)。 */
export function askOnceFallbackWhy(f: AskOnceFallbackEvent['fallback']): string {
  return FALLBACK_WHY[f]
}

const FALLBACK_WHY: Record<NonNullable<AskOnceVia['fallback']>, string> = {
  images: '这条路还不收图',
  tools: '这条路不带工具',
  unusable: '答得不合用',
  error: '出错'
}

/** 调用方要模型用工具(插件的 `agent.read`;秘书简报传的是空 mcpServers,不算)。别的引擎的一次性问答不带工具,只能交给 Claude。 */
function wantsTools(opts: AskOnceOpts): boolean {
  return !!opts.canUseTool || (opts.allowedTools?.length ?? 0) > 0 || Object.keys(opts.mcpServers ?? {}).length > 0
}

/** Claude Agent SDK 那条路(R6 之前的 askOnce 本体,原样搬过来)。 */
async function askClaude(slot: ModelSlot, prompt: string | AsyncIterable<SDKUserMessage>, opts: AskOnceOpts): Promise<string> {
  const abortController = new AbortController()
  const timer = opts.timeoutMs !== undefined ? setTimeout(() => abortController.abort(), opts.timeoutMs) : undefined
  const onAbort = (): void => abortController.abort()
  if (opts.signal?.aborted) onAbort()
  else opts.signal?.addEventListener('abort', onAbort, { once: true })
  const bgSlot = slot as BackgroundSlot
  const options: Options = {
    cwd: opts.cwd ?? app.getPath('userData'),
    abortController,
    model: opts.model ?? modelFor(slot, { slot: bgSlot }),
    ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
    ...(opts.tools !== undefined ? { tools: opts.tools } : {}),
    ...(opts.allowedTools !== undefined ? { allowedTools: opts.allowedTools } : {}),
    ...(opts.canUseTool ? { canUseTool: opts.canUseTool } : {}),
    ...(opts.mcpServers !== undefined ? { mcpServers: opts.mcpServers } : {}),
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    // 恒 [](无人看守的一次性小任务:系统 settings.json 的 allow 名单 / CLAUDE.md 不该进来)。
    settingSources: [],
    strictMcpConfig: true,
    // Auth: do NOT inject ANTHROPIC_API_KEY — reuse the user's login (or their gateway).
    ...sdkEnvOptions({ slot: bgSlot })
  }

  /**
   * 这一次的花销记过账没有。
   *
   * ⚠️ 超时那条路**走不到 result 分支**:`abortController.abort()` 直接把子进程掐了,
   *    `for await` 抛出去。所以下面 `finally` 里还要补记一笔"没数着的" —— 只记跑完的那些
   *    等于给了一个**会低报**的计数,而它会被当成"这一格很便宜"的证据。
   */
  let accounted = false
  let resultText = ''
  let assistantText = ''
  let apiError: string | null = null
  try {
    const q = query({ prompt, options })
    for await (const message of q as AsyncIterable<SDKMessage>) {
      if (opts.fallbackToAssistant !== false && message.type === 'assistant') {
        for (const block of message.message.content) {
          if (block.type === 'text' && typeof block.text === 'string') assistantText += block.text
        }
      } else if (message.type === 'result') {
        if (message.subtype === 'success') {
          // ⚠️ `subtype: 'success'` ≠ 成功。轮次结束在 API 报错上时(没登录、网关拒绝、额度用完)
          //    CLI 照样发 success,只是 `is_error: true`、`result` 里装的是**报错原文**(见 SDK
          //    sdk.d.ts 里 SDKResultSuccess 上方的说明)。不拦的话 `Not logged in · Please run /login`
          //    会被当成正常回答一路往下走:成了秘书的问候语、标签名、插件 llm.ask 的返回值。
          //    例外:permission_denials 里带 auto_mode_unchecked 时 is_error 也是 true,但 result
          //    是正常的最终回答 —— 那种不算报错。
          if (message.is_error === true && !hasUncheckedDenial(message)) apiError = message.result || 'unknown error'
          else resultText = message.result
        }
        // 记账 —— 挂在这里是因为这是后台调用**唯一**的出口(见 background-spend.ts 顶注)。
        // ⚠️ 不做 delta:每次 askOnce 都是新起的子进程 + 新会话,这条 result 上的
        //    `total_cost_usd` 就是这一次的全部。照抄 agent-translate 那边的差值逻辑会全记成 0。
        // ⚠️ 失败的那次也记:超时/报错一样已经把 token 烧掉了,只记成功会低报 —— 而一个会
        //    低报的计数比没有计数更坏。
        accounted = true
        recordSpend(slot, { tokens: resultTokens(message), costUsd: resultCostUsd(message) })
        opts.onResult?.(message, { resultText, assistantText })
        break // terminal — stop consuming
      }
    }
  } finally {
    // 没拿到 result ⇒ 超时/报错中断。次数记上,token 数记不了(见 `accounted` 那段)。
    if (!accounted) recordSpend(slot, { aborted: 1 })
    if (timer !== undefined) clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
    abortController.abort() // ensure the subprocess is torn down
  }

  // 抛在记账之后:报错的那一轮也已经记过一笔(见上)。错误统一走调用方现成的 catch / 兜底。
  if (apiError !== null) throw new Error(`askOnce(${slot}): ${apiError}`)
  return opts.trim === false ? resultText || assistantText : resultText.trim() || assistantText.trim()
}

/** `is_error: true` 是不是「auto mode 的安全检查没跑」那一种(result 仍是正常回答,不是报错)。 */
function hasUncheckedDenial(message: Extract<SDKMessage, { type: 'result' }>): boolean {
  const d = (message as { permission_denials?: { auto_mode_unchecked?: unknown }[] }).permission_denials
  return Array.isArray(d) && d.some((x) => x?.auto_mode_unchecked !== undefined)
}

/**
 * 这一次烧掉多少 token —— input + output + 两档缓存,全部算。
 *
 * ⚠️ 和 `agent-translate.ts` 那边**不一样**,那边必须走 `modelUsage`,因为主对话会派子 agent,
 *    子 agent 的 token 在 `usage` 里根本看不见(实测一次会话漏掉 37.4%)。这里的调用
 *    `maxTurns:1`、多数连工具都没有,不存在子 agent,`usage` 就是全口径。
 */
function resultTokens(message: Extract<SDKMessage, { type: 'result' }>): number {
  const u = (message as { usage?: Record<string, unknown> }).usage
  if (!u) return 0
  const n = (k: string): number => (typeof u[k] === 'number' ? (u[k] as number) : 0)
  return n('input_tokens') + n('output_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens')
}

/** 这一次花了多少钱。一次性调用 ⇒ 不取差值(见 shared/background-spend.ts 顶注)。 */
function resultCostUsd(message: Extract<SDKMessage, { type: 'result' }>): number {
  const c = (message as { total_cost_usd?: number }).total_cost_usd
  return typeof c === 'number' && Number.isFinite(c) && c > 0 ? c : 0
}
