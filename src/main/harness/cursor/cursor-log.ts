// ─────────────────────────────────────────────────────────────────────────────
// Cursor 会话的历史:Selena 自己记的那份
// ─────────────────────────────────────────────────────────────────────────────
//
// SDK 也存了一份,但那是它自己接着聊用的:失败的那一轮不留用户说的话,格式也没有公开。所以历史侧栏、恢复出来的
// 对话读的是这一份 —— 只追加的一行一个 JSON,记用户说的话和引擎发来的 update(连着的文字合成一条)。
//
// 一段会话一个目录(目录名 = agentId):
//   log.ndjson   这里写的
//   meta.json    目录、标题(cursor-store.ts)
//   sdk/         SDK 的存储
// 删会话 = 删目录。
//
// R7:不许 import electron。写盘出错只丢历史,不影响对话。

import { appendFile, mkdir, open } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CanonToolCall } from '../../permission-core'
import type { CursorTurnResult, CursorUpdate, CursorUsage } from './cursor-protocol'

export type CursorLogLine =
  /** `model` = 发出去时选的模型(用量按它算价);老记录没有。 */
  | { t: 'user'; turn: string; at: number; text: string; images?: number; model?: string }
  /** 往正在跑的那一轮里插的话。 */
  | { t: 'steer'; turn: string; at: number; text: string }
  | { t: 'up'; turn: string; at: number; u: CursorUpdate }
  /** 审批时拿到的改动(edit 的 diff 只在这里最全)。 */
  | { t: 'ask'; turn: string; id: string; call: CanonToolCall; denied?: string }
  /** 这一轮在 SDK 存储里的编号,一开跑就记(半路崩了也有),分叉按它找切点。 */
  | { t: 'run'; turn: string; at: number; run: string }
  /** `run` = 最后那个:插话会让一轮里有好几个。 */
  | { t: 'end'; turn: string; at: number; result: Pick<CursorTurnResult, 'status' | 'usage'> | null; error?: string; run?: string }
  /** 整理记忆花掉的。不是对话,只给用量账看。 */
  | { t: 'compact'; at: number; model: string; usage: CursorUsage }

export interface CursorLog {
  add(line: CursorLogLine): void
  /** 攒着的写下去。测试和关会话时用。 */
  flush(): Promise<void>
}

/** 一个字符串最多留多少字。命令输出、整份文件动辄几百 KB,历史里也画不下。 */
export const LOG_STRING_CAP = 20_000

/** 不进历史的:回放用不上,量又大。 */
const SKIP = new Set(['partial-tool-call', 'shell-tool-call-delta', 'shell-output-delta', 'token-delta', 'summary', 'step-started', 'step-completed', 'tool-requests-listed', 'user-message-appended', 'turn-ended'])

export function createCursorLog(file: string, opts: { onError?: (e: unknown) => void; flushMs?: number } = {}): CursorLog {
  let pending: string[] = []
  let text: Extract<CursorLogLine, { t: 'up' }> | null = null
  let chain: Promise<void> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | null = null
  let made = false

  function seal(): void {
    if (text) pending.push(encodeCursorLogLine(text))
    text = null
  }

  function write(): void {
    if (timer) clearTimeout(timer)
    timer = null
    if (pending.length === 0) return
    const body = pending.join('')
    pending = []
    chain = chain
      .then(async () => {
        if (!made) await mkdir(dirname(file), { recursive: true })
        // 上次可能写到一半就断了:不先换行,这一条会接在残行后面,跟着一起被当成坏行跳过。
        const lead = !made && (await endsMidLine(file)) ? '\n' : ''
        made = true
        await appendFile(file, lead + body, { mode: 0o600 })
      })
      .catch((e) => opts.onError?.(e))
  }

  return {
    add(line) {
      if (line.t === 'up') {
        const u = line.u.type === 'tool-call-delta' && line.u.taskUpdate ? line.u.taskUpdate : line.u
        if (SKIP.has(u.type)) return
        if (line.u.type === 'text-delta' || line.u.type === 'thinking-delta') {
          if (text && text.turn === line.turn && text.u.type === line.u.type) {
            text.u = { ...text.u, text: `${text.u.text ?? ''}${line.u.text ?? ''}` }
            return schedule()
          }
          seal()
          text = { ...line, u: { ...line.u } }
          return schedule()
        }
      }
      seal()
      pending.push(encodeCursorLogLine(line))
      schedule()
    },
    async flush() {
      seal()
      write()
      await chain
    }
  }

  function schedule(): void {
    // 文字还在往后接:只写已经定下来的,正在攒的那条留着。
    timer ??= setTimeout(write, opts.flushMs ?? 500)
    timer.unref?.()
  }
}

async function endsMidLine(file: string): Promise<boolean> {
  const f = await open(file, 'r').catch(() => null)
  if (!f) return false
  try {
    const { size } = await f.stat()
    if (size === 0) return false
    const { buffer } = await f.read(Buffer.alloc(1), 0, 1, size - 1)
    return buffer[0] !== 0x0a
  } finally {
    await f.close()
  }
}

export const encodeCursorLogLine = (line: CursorLogLine): string => `${JSON.stringify(line, (_k, v: unknown) => (typeof v === 'string' && v.length > LOG_STRING_CAP ? `${v.slice(0, LOG_STRING_CAP)}\n…(过长已截断,共 ${v.length} 字符)` : v))}\n`

/** 坏行(写到一半断电)跳过。 */
export function parseCursorLog(body: string): CursorLogLine[] {
  const out: CursorLogLine[] = []
  for (const raw of body.split('\n')) {
    if (!raw) continue
    try {
      const v = JSON.parse(raw) as CursorLogLine
      if (v && typeof v === 'object' && typeof v.t === 'string') out.push(v)
    } catch {
      continue
    }
  }
  return out
}
