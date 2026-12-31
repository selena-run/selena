// ─────────────────────────────────────────────────────────────────────────────
// Cursor 会话的分叉
// ─────────────────────────────────────────────────────────────────────────────
//
// SDK 没有分叉的接口。它把一段会话存成四个 ndjson(JsonlLocalAgentStore,每行一份文档,整份原子重写),每个 run 记着
// 自己开始前和结束时的上下文指针(checkpoint)。所以分叉 = 把这几个文件抄一份,换上新的 agentId,让上下文指到切点;
// Selena 自己的 log.ndjson 按同一轮截断。
//
// 直接读写文件而不走 SDK 的 store 接口:它每存一块上下文都要把整个文件重写一遍,几千块要抄上几分钟;这样还不用起宿主
// 进程,没装、没登录时也能分叉。代价是认定了 1.7.0 的文件格式 —— 升版本时要核(cursor-protocol.ts 文件头),格式对不上
// 会报错,不会抄出半份。
//
// 锚点是气泡上的 turnId(同 Codex):不带 `before` 含那一轮,带 `before`(✎ 改写重发)切到那一轮之前。
//
// R7:不许 import electron。

import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { finished } from 'node:stream/promises'
import { encodeCursorLogLine, type CursorLogLine } from './cursor-log'

/** 切在哪个 run 上;`start` = 它开始之前,`end` = 它结束时。 */
export interface CursorCut {
  run: string
  at: 'start' | 'end'
}

export type CursorForkPlan = { fresh: true } | { error: string } | { cut: CursorCut; lines: CursorLogLine[] }

/** 从日志里算:切在哪,新会话的日志留哪几行。`running` = 最后一轮还没收尾。 */
export function planCursorFork(lines: readonly CursorLogLine[], turnId: string, before: boolean, running: boolean): CursorForkPlan {
  const turns: Array<{ id: string; from: number; first?: string; last?: string }> = []
  const byId = new Map<string, (typeof turns)[number]>()
  lines.forEach((l, from) => {
    if (l.t === 'user') {
      const t = { id: l.turn, from }
      turns.push(t)
      byId.set(l.turn, t)
    }
  })
  for (const l of lines) {
    if (l.t !== 'run' && l.t !== 'end') continue
    const t = byId.get(l.turn)
    if (!t || !l.run) continue
    t.first ??= l.run
    t.last = l.run
  }
  const i = turns.findIndex((t) => t.id === turnId)
  if (i < 0) return { error: '在这段对话里没找到那一轮,没有分叉。' }
  if (before && i === 0) return { fresh: true }
  if (!before && running && i === turns.length - 1) return { error: '这一轮还在跑,等它结束再分叉。' }
  const lineEnd = before ? turns[i].from : (turns[i + 1]?.from ?? lines.length)
  const keep = lines.slice(0, lineEnd).flatMap(withoutUsage)
  if (before && turns[i].first) return { cut: { run: turns[i].first as string, at: 'start' }, lines: keep }
  // 没跑起来的那一轮没有 run,上下文里也没有它:往前找最近跑过的。
  for (let k = before ? i - 1 : i; k >= 0; k--) {
    const run = turns[k].last
    if (run) return { cut: { run, at: 'end' }, lines: keep }
  }
  return before ? { fresh: true } : { error: '这一轮没有跑起来,没有可以接着聊的内容,没有分叉。' }
}

/** 抄过来的那几轮的钱已经记在原来那段会话头上,用量账按日志算,留着就重复了。 */
function withoutUsage(l: CursorLogLine): CursorLogLine[] {
  if (l.t === 'compact') return []
  if (l.t === 'up' && (l.u.type === 'model-call-completed' || l.u.taskUpdate?.type === 'model-call-completed')) return []
  if (l.t === 'end' && l.result?.usage) return [{ ...l, result: { status: l.result.status } }]
  return [l]
}

type Doc = Record<string, unknown>
const FORMAT = 'Grok Build 组件的存储和 Selena 认得的不一样。'
const TERMINAL = new Set(['finished', 'error', 'cancelled', 'expired'])

export interface CursorForkCopy {
  /** 原来那段的 SDK 存储目录和编号。 */
  from: { dir: string; id: string }
  /** 新的,目录还不存在。出错时由调用方删掉。 */
  to: { dir: string; id: string }
  cut: CursorCut
  now: number
}

/** 抄 SDK 那一份。抄不成就抛,原话给人看。 */
export async function copyCursorAgent({ from, to, cut, now }: CursorForkCopy): Promise<void> {
  const agent = (await docs(join(from.dir, 'agents.ndjson'))).find((d) => d['agentId'] === from.id)
  const runs = (await docs(join(from.dir, 'runs.ndjson'))).filter((d) => d['agentId'] === from.id)
  const at = runs.find((r) => r['runId'] === cut.run)
  if (!agent || !at) throw new Error('Grok Build 组件自己的记录里没有这一轮。')
  const turn = at['turnNumber']
  if (typeof turn !== 'number') throw new Error(FORMAT)
  const ref = cut.at === 'start' ? at['startCheckpointRef'] : (at['latestCheckpointRef'] ?? at['startCheckpointRef'])
  const root = ref === null || ref === undefined ? null : (ref as Doc)['rootBlobId']
  if (root !== null && typeof root !== 'string') throw new Error(FORMAT)

  await mkdir(to.dir, { recursive: true })
  if (root !== null && !(await copyBlobs(from, to, root))) throw new Error('Grok Build 组件自己的记录里找不到那一轮的上下文。')
  const kept = runs
    .filter((r) => typeof r['turnNumber'] === 'number' && (cut.at === 'start' ? r['turnNumber'] < turn : r['turnNumber'] <= turn))
    .map((r) => ({ ...r, agentId: to.id, ...(TERMINAL.has(String(r['status'])) ? {} : { status: 'cancelled', endedAt: r['endedAt'] ?? now }) }))
  await writeFile(join(to.dir, 'runs.ndjson'), ndjson(kept), { mode: 0o600 })
  await writeFile(join(to.dir, 'agents.ndjson'), ndjson([{ ...agent, agentId: to.id, status: 'idle', activeRunId: null, latestCheckpoint: root === null ? null : ref, createdAt: now, updatedAt: now }]), { mode: 0o600 })
}

/** 上下文的块按内容寻址,全抄(多出来的没有害处)。回「切点那一块在不在」。逐行走:这个文件可以有上百 MB。 */
async function copyBlobs(from: CursorForkCopy['from'], to: CursorForkCopy['to'], root: string): Promise<boolean> {
  const src = createReadStream(join(from.dir, 'checkpoints.ndjson'), 'utf8')
  const out = createWriteStream(join(to.dir, 'checkpoints.ndjson'), { mode: 0o600 })
  // 两头都可能出错(没这个文件、盘满),先挂上再读,不然是没人接的异常。
  const done = finished(out)
  done.catch(() => undefined)
  let found = false
  try {
    for await (const line of createInterface({ input: src, crlfDelay: Infinity })) {
      if (!line) continue
      const d = JSON.parse(line) as Doc
      if (d['agentId'] !== from.id) continue
      if (d['blobId'] === root) found = true
      if (!out.write(`${JSON.stringify({ ...d, agentId: to.id })}\n`)) await Promise.race([new Promise<void>((r) => out.once('drain', () => r())), done])
    }
  } finally {
    src.destroy()
    out.end()
  }
  await done
  return found
}

const ndjson = (list: Doc[]): string => list.map((d) => `${JSON.stringify(d)}\n`).join('')

async function docs(file: string): Promise<Doc[]> {
  let body: string
  try {
    body = await readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  return body.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Doc)
}

export const encodeCursorLog = (lines: readonly CursorLogLine[]): string => lines.map(encodeCursorLogLine).join('')
