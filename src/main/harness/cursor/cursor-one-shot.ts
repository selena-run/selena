// ─────────────────────────────────────────────────────────────────────────────
// Cursor 上的一次性问答:起名、建议、打标签这类「问一句拿一段字」
// ─────────────────────────────────────────────────────────────────────────────
//
// 宿主那边一次开一个临时 agent(不给任何工具、存储放临时目录、用完删),这里只管模型、超时、取消。
//
// R7:不许 import electron。

import { randomUUID } from 'node:crypto'
import { EngineRpcError } from '../engine-connection'
import { sdkErrorOf, type CursorEngine } from './cursor-engine'
import { defaultCursorModel, findCursorModel, lightCursorModel } from './cursor-models'
import type { CursorModelItem, CursorOneShotResult } from './cursor-protocol'
import { cursorErrorText } from './cursor-session'

export interface CursorOneShotRequest {
  prompt: string
  /** data: URL。 */
  images?: readonly string[]
  cwd: string
  model?: string
  /** 小活:没指定 `model` 时换成目录里的轻量模型。 */
  light?: boolean
  schema?: Record<string, unknown>
  timeoutMs?: number
  signal?: AbortSignal
}

/** 超时 / 被取消。 */
export class CursorOneShotAbortError extends Error {
  override name = 'AbortError'
}

export type CursorOneShot = (req: CursorOneShotRequest) => Promise<{ text: string; tokens: number | null }>

const MODELS_WAIT_MS = 5_000

export function createCursorOneShot(engine: CursorEngine, opts: { apiKey?: string } = {}): CursorOneShot {
  const { apiKey } = opts

  return async (req) => {
    const ctl = new AbortController()
    const abort = (): void => ctl.abort()
    if (req.signal?.aborted) throw new CursorOneShotAbortError('已取消')
    req.signal?.addEventListener('abort', abort, { once: true })
    const timer = req.timeoutMs !== undefined ? setTimeout(abort, req.timeoutMs) : undefined
    const release = engine.acquire()
    const id = randomUUID()
    const stopped = (): CursorOneShotAbortError => new CursorOneShotAbortError(req.signal?.aborted ? '已取消' : '超时')
    try {
      const model = req.model || (await pickModel(engine, apiKey, req.light === true, ctl.signal))
      if (ctl.signal.aborted) throw stopped()
      const ask = (schema: Record<string, unknown> | undefined): Promise<CursorOneShotResult> =>
        engine.request(
          'oneshot',
          {
            id,
            prompt: req.prompt,
            ...(req.images?.length ? { images: req.images.flatMap(dataUrlOf) } : {}),
            cwd: req.cwd,
            ...(apiKey ? { apiKey } : {}),
            model: { id: model },
            ...(schema ? { schema } : {})
          },
          ctl.signal
        )
      let r: CursorOneShotResult
      try {
        r = await ask(req.schema)
      } catch (err) {
        // 只有一部分模型认 schema。提示词里本来就写了要什么格式,不带再问一次。
        if (!req.schema || ctl.signal.aborted || !/schema|structured/i.test(sdkErrorOf(err)?.message ?? '')) throw err
        r = await ask(undefined)
      }
      const text = r.structured !== undefined ? JSON.stringify(r.structured) : r.text.trim()
      const u = r.usage
      return { text, tokens: u ? (u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0)) : null }
    } catch (err) {
      if (err instanceof CursorOneShotAbortError) throw err
      if (ctl.signal.aborted) {
        // 宿主那边还在跑,告诉它别烧额度了。
        if (engine.conn.state === 'ready') void engine.request('oneshot/cancel', { id }).catch(() => {})
        throw stopped()
      }
      const info = sdkErrorOf(err)
      if (info && err instanceof EngineRpcError) throw new Error(cursorErrorText(info, !!apiKey).text, { cause: err })
      throw err
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      req.signal?.removeEventListener('abort', abort)
      release()
    }
  }
}

/** 目录拿不到(超时 / 没登录)时用保底的模型,真有问题由后面那一问报出来。 */
async function pickModel(engine: CursorEngine, apiKey: string | undefined, light: boolean, signal: AbortSignal): Promise<string> {
  let models: CursorModelItem[] | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    models = await Promise.race([
      engine.models(apiKey),
      new Promise<undefined>((r) => {
        timer = setTimeout(() => r(undefined), MODELS_WAIT_MS)
        onAbort = () => r(undefined)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    ])
  } catch {
    models = undefined
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
  const id = light ? lightCursorModel(models) : defaultCursorModel(models)
  return findCursorModel(models ?? [], id)?.id ?? id
}

function dataUrlOf(url: string): Array<{ data: string; mimeType: string }> {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url)
  return m ? [{ mimeType: m[1], data: m[2] }] : []
}
