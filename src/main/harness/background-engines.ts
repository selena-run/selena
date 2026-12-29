// ─────────────────────────────────────────────────────────────────────────────
// 各引擎怎么干后台的活(一次性问答、认自己的对话记录)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 引擎同等地位:后台的每一格都能选任意已接通的引擎,调用方(ask-once、秘书)只查这张表,不按引擎名分支。
// 接新引擎 = 在这里填它那一格。联合类型加了成员没填,编译报错;翻了 `implemented` 却还留着 null,
// background-engines.test.ts 变红。
//
// 没并进 engines.ts 的 ENGINE_MAIN:那张表 import 各个 driver,ask-once 一 import 就成环。
// 秘书会话的装配在 butler-codex.ts 的 BUTLER_SESSIONS(它依赖秘书那一整套,放这儿同样成环)。

import type { ModelChoice } from '../../shared/agent'
import type { Harness, HarnessRuntime } from '../../shared/harness'
import type { ModelSlot } from '../../shared/model-config'
import { codexEngineModels, codexHarnessForThreads, codexOneShotFor, codexOneShotModel, codexOwnsThread } from './codex-local'
import { CodexOneShotAbortError } from './codex/codex-one-shot'
import { cursorEngineModels, cursorHarnessForThreads, cursorOneShot, cursorOwnsThread, cursorSlotModel } from './cursor-local'
import { CursorOneShotAbortError } from './cursor/cursor-one-shot'

export interface BackgroundEngine {
  /** 问一句拿一段字(不带工具)。`tokens` 没报就是 null。`light` = 小活,没指定模型时引擎可以换成它的轻量模型。 */
  ask(harness: Harness, req: { prompt: string; cwd: string; model?: string; light?: boolean; timeoutMs?: number }): Promise<{ text: string; tokens: number | null }>
  /** 这一格用哪个模型(读这条引擎记录的账号)。undefined = 引擎自己的默认。 */
  slotModel(harness: Harness, slot: ModelSlot): string | undefined
  /** 这台引擎能选的模型(第一行是「默认」,id 为空)。问不到就抛,原因给人看。 */
  models(harness: Harness): Promise<ModelChoice[]>
  /** 这个错是超时 / 取消(时间已经花完,不再退回 Claude 重问)。 */
  isAbort(err: unknown): boolean
  /** 这个对话 id 是不是它的。 */
  ownsThread(id: string): boolean
  /** 接它的老对话用哪台节点。 */
  threadHarness(): Harness | undefined
}

/** `null` = Claude(走 Agent SDK 那条,也是退回的去处)或还没接通的引擎。 */
export const BACKGROUND_ENGINES: Readonly<Record<HarnessRuntime, BackgroundEngine | null>> = {
  'claude-code': null,
  deepseek: null,
  codex: {
    ask: (h, req) => codexOneShotFor(h)(req),
    slotModel: codexOneShotModel,
    models: codexEngineModels,
    isAbort: (err) => err instanceof CodexOneShotAbortError,
    ownsThread: codexOwnsThread,
    threadHarness: codexHarnessForThreads
  },
  cursor: {
    ask: (h, req) => cursorOneShot(h)(req),
    slotModel: cursorSlotModel,
    models: cursorEngineModels,
    isAbort: (err) => err instanceof CursorOneShotAbortError,
    ownsThread: cursorOwnsThread,
    threadHarness: cursorHarnessForThreads
  }
}

/** 这段对话是哪个引擎的。谁都不认 → Claude(它的记录按 id 找文件,找不到时由那边如实说)。 */
export function threadOwner(id: string): HarnessRuntime {
  for (const [runtime, e] of Object.entries(BACKGROUND_ENGINES)) if (e?.ownsThread(id)) return runtime as HarnessRuntime
  return 'claude-code'
}
