// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的会话记录 —— LocalSessionStore 的 Cursor 那一份
// ─────────────────────────────────────────────────────────────────────────────
//
// 一段会话一个目录(布局见 cursor-log.ts 文件头),都在调用方给的 `root` 底下。列表、标题、归属查的是内存里的索引:
// 第一次用到时把各目录的 meta.json 扫一遍,之后由这里自己维护。所以读历史不用起宿主进程,没登录也看得到。
//
// 会话记录里没有 SDK 的那一份,删会话把两份一起删掉。
//
// R7:不许 import electron。

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isRewindUndo, type ForkResult, type RewindPreview, type TranscriptItem } from '../../../shared/agent'
import type { NodeRecentSession, NodeSessionRow } from '../../harness-fs'
import type { LocalSessionStore } from '../../session-store'
import { writeFileAtomic } from '../../store-file'
import type { CodexCheckpoints } from '../codex/codex-fork'
import { copyCursorAgent, encodeCursorLog, planCursorFork } from './cursor-fork'
import { createCursorLog, parseCursorLog, type CursorLog, type CursorLogLine } from './cursor-log'
import { CURSOR_NO_REWIND, type CursorRecord } from './cursor-session'
import { createCursorTranslator } from './cursor-translate'

interface Meta {
  cwd: string
  /** 用户说的第一句(列表里的标题)。 */
  first: string
  /** 分叉时另起的标题,盖过第一句。 */
  title?: string
  createdAt: number
  updatedAt: number
}

export interface CursorStoreDeps {
  /** 所有会话目录的上一级,绝对路径。 */
  root: string
  checkpoints?: CodexCheckpoints
  now?: () => number
  newId?: () => string
  onError?: (e: unknown) => void
}

export interface CursorStore extends LocalSessionStore {
  /** 开会话时要的那一份:SDK 的存储目录 + 往历史里写的口子。 */
  record(agentId: string, cwd: string): CursorRecord
}

const FIRST_CAP = 2_000
const TITLE_CAP = 200
/** 目录名直接拿 id 拼,只认自己起的那种样子。 */
const ID_RE = /^[A-Za-z0-9][\w-]{0,127}$/

export function createCursorStore(deps: CursorStoreDeps): CursorStore {
  const { root } = deps
  const now = deps.now ?? Date.now
  /** 开过的会话的日志。`running` = 有一轮还没收尾。 */
  const logs = new Map<string, { log: CursorLog; running: boolean }>()
  let scanned: Map<string, Meta> | null = null

  const dirOf = (id: string): string => join(root, id)

  function index(): Map<string, Meta> {
    if (scanned) return scanned
    scanned = new Map()
    let names: string[]
    try {
      names = readdirSync(root)
    } catch {
      return scanned // 还没聊过
    }
    for (const id of names) {
      if (!ID_RE.test(id)) continue
      const m = readMeta(join(root, id, 'meta.json'))
      if (m) scanned.set(id, m)
    }
    return scanned
  }

  function save(id: string, m: Meta): void {
    try {
      mkdirSync(dirOf(id), { recursive: true })
      if (!writeFileAtomic(join(dirOf(id), 'meta.json'), `${JSON.stringify(m)}\n`)) deps.onError?.(new Error(`写不了 ${id} 的 meta.json`))
    } catch (e) {
      deps.onError?.(e)
    }
  }

  /** 日志全文。一行都没写过 → null。 */
  async function readLog(id: string): Promise<CursorLogLine[] | null> {
    await logs.get(id)?.log.flush()
    try {
      return parseCursorLog(await readFile(join(dirOf(id), 'log.ndjson'), 'utf8'))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
  }

  /** 分叉出来的那段:SDK 的存储和日志各抄一份到新目录,抄完才进索引。 */
  async function fork(id: string, turnId: string, title?: string, before = false): Promise<ForkResult> {
    let dir: string | null = null
    try {
      const m = index().get(id)
      const lines = m && (await readLog(id))
      if (!m || !lines) return { ok: false, error: '没有这段会话的记录,没有分叉。' }
      const plan = planCursorFork(lines, turnId, before, logs.get(id)?.running === true)
      if ('fresh' in plan) return { ok: true, fresh: true }
      if ('error' in plan) return { ok: false, error: plan.error }
      const next = `agent-${(deps.newId ?? randomUUID)()}`
      const at = now()
      const made = dirOf(next)
      await mkdir(root, { recursive: true })
      await mkdir(made)
      dir = made
      await copyCursorAgent({ from: { dir: join(dirOf(id), 'sdk'), id }, to: { dir: join(made, 'sdk'), id: next }, cut: plan.cut, now: at })
      await writeFile(join(made, 'log.ndjson'), encodeCursorLog(plan.lines), { mode: 0o600 })
      const meta: Meta = { cwd: m.cwd, first: m.first, ...(title?.trim() ? { title: title.trim() } : {}), createdAt: at, updatedAt: at }
      if (!writeFileAtomic(join(made, 'meta.json'), `${JSON.stringify(meta)}\n`)) throw new Error('写不了新会话的记录。')
      index().set(next, meta)
      return { ok: true, sessionId: next }
    } catch (e) {
      deps.onError?.(e)
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      return { ok: false, error: `没能分叉这段对话:${e instanceof Error ? e.message : String(e)}` }
    }
  }

  const sorted = (keep: (m: Meta) => boolean): Array<[string, Meta]> => [...index()].filter(([, m]) => keep(m)).sort((a, b) => b[1].updatedAt - a[1].updatedAt)

  return {
    runtime: 'cursor',
    owns: (_cwd, id) => index().has(id),
    pathOf: (_cwd, id) => (index().has(id) ? join(dirOf(id), 'log.ndjson') : null),
    cwdOf: (id) => index().get(id)?.cwd ?? null,
    list: async (cwd, limit) => sorted((m) => m.cwd === cwd).slice(0, Math.max(0, limit)).map(([id, m]) => rowOf(id, m)),
    async info(_cwd, id) {
      const m = index().get(id)
      return m ? rowOf(id, m) : null
    },
    count: (cwd) => sorted((m) => m.cwd === cwd).length,
    async transcript(_cwd, id) {
      if (!index().has(id)) return null
      return cursorTranscriptOf((await readLog(id)) ?? [], { live: logs.get(id)?.running === true })
    },
    async remove(_cwd, id) {
      if (!index().has(id)) return false
      // 攒着没写的先写完,不然删完它又把目录建回来。
      await logs.get(id)?.log.flush()
      await rm(dirOf(id), { recursive: true, force: true })
      index().delete(id)
      return true
    },
    mtimes: (_cwd, ids) => new Map(ids.flatMap((id): Array<[string, number]> => {
      const m = index().get(id)
      return m ? [[id, m.updatedAt]] : []
    })),
    recentIn: (cwd, since) => sorted((m) => m.cwd === cwd && m.updatedAt >= since).map(recentOf),
    recentEverywhere: (since) => sorted((m) => m.updatedAt >= since).map((e) => ({ ...recentOf(e), cwd: e[1].cwd })),
    fork: (_cwd, id, turnId, title, before) => fork(id, turnId, title, before),
    rewind: async (_cwd, _id, turnId, dryRun): Promise<RewindPreview> =>
      deps.checkpoints ? deps.checkpoints.rewind(turnId, dryRun) : { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: CURSOR_NO_REWIND, ...(isRewindUndo(turnId) ? { undoGone: true as const } : {}) },

    record(id, cwd) {
      if (!ID_RE.test(id)) throw new Error(`会话编号不对:${id.slice(0, 40)}`)
      const dir = dirOf(id)
      const file = createCursorLog(join(dir, 'log.ndjson'), { ...(deps.onError ? { onError: deps.onError } : {}) })
      const touch = (at: number, persist: boolean): void => {
        const m = index().get(id)
        if (!m) return
        m.updatedAt = Math.max(m.updatedAt, at)
        if (persist) save(id, m)
      }
      const log: CursorLog = {
        add(line) {
          file.add(line)
          if (line.t === 'ask') return
          if (line.t === 'user' || line.t === 'end') logs.set(id, { log, running: line.t === 'user' })
          touch(line.at, line.t === 'end')
        },
        flush: () => file.flush()
      }
      return {
        storeDir: join(dir, 'sdk'),
        log,
        noteUser(text) {
          const at = now()
          const m = index().get(id) ?? { cwd, first: '', createdAt: at, updatedAt: at }
          if (!m.first) m.first = text.trim().slice(0, FIRST_CAP)
          m.updatedAt = Math.max(m.updatedAt, at)
          index().set(id, m)
          save(id, m)
        },
        fork: (turnId, title, before) => fork(id, turnId, title, before)
      }
    }
  }
}

function readMeta(file: string): Meta | null {
  try {
    if (!existsSync(file)) return null
    const v = JSON.parse(readFileSync(file, 'utf8')) as Partial<Meta>
    if (typeof v.cwd !== 'string' || !v.cwd) return null
    const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0)
    return { cwd: v.cwd, first: typeof v.first === 'string' ? v.first : '', ...(typeof v.title === 'string' && v.title ? { title: v.title } : {}), createdAt: num(v.createdAt), updatedAt: num(v.updatedAt) }
  } catch {
    return null
  }
}

function rowOf(id: string, m: Meta): NodeSessionRow {
  const summary = (m.title ?? m.first).split('\n')[0]?.slice(0, TITLE_CAP) ?? ''
  return { sessionId: id, lastModified: m.updatedAt, ...(summary ? { summary } : {}), ...(m.first ? { firstPrompt: m.first } : {}) }
}

const recentOf = ([id, m]: [string, Meta]): NodeRecentSession => ({ sessionId: id, mtimeMs: m.updatedAt })

/**
 * 记下来的一行行 → 历史里的 TranscriptItem。喂的是实时那个翻译器,所以工具名、摘要、diff 卡和当时看到的一样。
 * `live` = 最后一轮可能还在跑:没做完的工具留着空结果,不画成失败。
 */
export function cursorTranscriptOf(lines: readonly CursorLogLine[], opts: { live?: boolean } = {}): TranscriptItem[] {
  const tr = createCursorTranslator({ runId: 'history' })
  const out: TranscriptItem[] = []
  const tools = new Map<string, Extract<TranscriptItem, { kind: 'tool' }>>()
  /** 一轮里清单会更新很多次,只留最后一版(位置也跟着它)。 */
  let todos: Extract<TranscriptItem, { kind: 'todos' }> | null = null
  let open = false
  let at = 0

  function take(events: ReturnType<typeof tr.update>, ignoreDone = false): void {
    const stamp = at ? { at } : {}
    for (const ev of events) {
      if (ev.kind === 'assistant-text') out.push({ kind: 'assistant', text: ev.text, ...stamp })
      else if (ev.kind === 'thinking') out.push({ kind: 'thinking', text: ev.text, ...stamp })
      else if (ev.kind === 'todos') {
        if (todos) out.splice(out.indexOf(todos), 1)
        todos = { kind: 'todos', todos: ev.todos, ...stamp }
        out.push(todos)
      } else if (ev.kind === 'tool' && ev.status === 'start') {
        const cmd = ev.tool === 'Bash' ? (ev.detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) : ''
        const t: Extract<TranscriptItem, { kind: 'tool' }> = {
          kind: 'tool',
          toolUseId: ev.toolUseId,
          tool: ev.tool,
          ...(ev.argSummary || cmd ? { argSummary: ev.argSummary || cmd } : {}),
          ...(ev.change ? { change: ev.change } : {}),
          ...stamp
        }
        tools.set(ev.toolUseId, t)
        out.push(t)
      } else if (ev.kind === 'tool' && !ignoreDone) {
        const t = tools.get(ev.toolUseId)
        if (!t) continue
        if (ev.output) t.output = ev.output
        if (ev.isError) t.isError = true
      }
    }
  }

  function endTurn(result: Extract<CursorLogLine, { t: 'end' }>['result'], running = false): void {
    if (open) take(tr.finish(result), running)
    open = false
    todos = null
  }

  for (const l of lines) {
    if (l.t !== 'ask') at = l.at
    switch (l.t) {
      case 'user':
        endTurn(null) // 上一轮没有收尾:进程当时没了
        open = true
        out.push({ kind: 'user', text: l.text, ...(l.images ? { images: l.images } : {}), rewindUuid: l.turn, at: l.at })
        break
      case 'steer':
        take(tr.flush())
        out.push({ kind: 'user', text: l.text, at: l.at })
        break
      case 'up':
        take(tr.update(l.u))
        break
      case 'ask':
        if (l.denied !== undefined) tr.noteDenied(l.id, l.denied)
        else take(tr.noteApproval(l.id, l.call))
        break
      case 'end':
        endTurn(l.result)
        break
    }
  }
  endTurn(null, opts.live)
  return out
}
