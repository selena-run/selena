// ─────────────────────────────────────────────────────────────────────────────
// Codex 回退点表:turnId → 那一轮开始前的工作区快照 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 接口和语义见 codex/codex-fork.ts。这里只管两件事:
//   · 拍 / 还原:turn-snapshot.ts 的 snapshotWorktree、turn-restore.ts 的 planRestore / restoreWorktree;
//   · 撤销:真回退之后往表里再记一条(键是 `undo:<sha>`),把键当凭据交出去;拿着它再调一次 rewind 就是撤销。
//     撤销成了就划掉,只给一次;
//   · 记账:一个 JSON 文件(路径注入,codex-local 给 userData 下那份)。要持久化是因为历史标签上的 ↩
//     发生在重启之后;按 turnId 记(不带 threadId)是因为分叉出来的线程沿用原来的 turnId,自动继承。
//
// 表的大小:超过 {@link KEEP_MS} 的条目在写盘时剪掉 —— 快照本身两周后就可能被 git gc 收走,
// 记得再久也只能换来一句「快照已经不在了」。再加一道条数上限兜底。

import { readFileSync } from 'node:fs'
import { isRewindUndo, REWIND_UNDO_PREFIX, type RewindPreview } from '../../shared/agent'
import { writeJsonAtomic } from '../store-file'
import { planRestore, RESTORE_NOT_GIT, restoreWorktree, undoRestore, type RestorePlan, type Snap, type UndoPoint } from '../turn-restore'
import { SNAP_INDEX_NAME, snapshotWorktree } from '../turn-snapshot'
import type { CodexCheckpoints } from './codex/codex-fork'

/** 回退点留多久(快照两周后可能被 gc,留 30 天只是给「gc 没跑」的仓库一点余量)。 */
export const KEEP_MS = 30 * 24 * 3600_000
/** 条数上限(按时间留最新的)。 */
export const MAX_ENTRIES = 20_000

export const NO_CHECKPOINT_TEXT =
  '这条提问没有留下回退点 —— 回退点是在 Selena 里发出这句话时拍的;在 Selena 之外(终端里的 codex)发的、或者在这个功能上线之前发的,都没有。'

/** 撤销过了、或者隔太久被剪掉了。 */
export const NO_UNDO_TEXT = '这次回退撤销不了了:已经撤销过,或者隔得太久,回退前的样子没留着。'

interface Entry {
  /** 拍成了:快照提交。没拍成:`error` 是原因(回退时照实说,而不是一句笼统的「没有回退点」)。 */
  sha?: string
  error?: string
  /** 有它 = 这一条是撤销凭据。 */
  undo?: UndoPoint
  cwd: string
  at: number
}

export interface CodexCheckpointsDeps {
  file: string
  now?: () => number
  snapshot?: Snap
  plan?: typeof planRestore
  restore?: typeof restoreWorktree
  undo?: typeof undoRestore
}

export function createCodexCheckpoints(deps: CodexCheckpointsDeps): CodexCheckpoints {
  const now = deps.now ?? Date.now
  const snapshot: Snap = deps.snapshot ?? ((dir, keep) => snapshotWorktree(dir, SNAP_INDEX_NAME, keep))
  const plan = deps.plan ?? planRestore
  const restore = deps.restore ?? restoreWorktree
  const undo = deps.undo ?? undoRestore
  let table: Map<string, Entry> | null = null

  function load(): Map<string, Entry> {
    if (table) return table
    table = new Map()
    try {
      const raw = JSON.parse(readFileSync(deps.file, 'utf8')) as { v?: number; turns?: Record<string, Entry> }
      if (raw?.v === 1 && raw.turns && typeof raw.turns === 'object') {
        for (const [k, e] of Object.entries(raw.turns)) {
          if (e && (typeof e.sha === 'string' || typeof e.error === 'string' || typeof e.undo?.before === 'string') && typeof e.cwd === 'string' && typeof e.at === 'number') table.set(k, e)
        }
      }
    } catch {
      // 没有 / 坏了:从空表起。坏文件下一次写盘时被覆盖。
    }
    return table
  }

  function save(t: Map<string, Entry>): void {
    const cut = now() - KEEP_MS
    let rows = [...t.entries()].filter(([, e]) => e.at >= cut)
    if (rows.length > MAX_ENTRIES) rows = rows.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ENTRIES)
    table = new Map(rows)
    // 写不下去:这一次的回退点只活在内存里(重启后历史标签上找不到),不挡这一轮。原因由 store-file 的错误上报记。
    if (!writeJsonAtomic(deps.file, { v: 1, turns: Object.fromEntries(rows) }, false)) console.warn(`[codex-checkpoints] 写盘失败:${deps.file}`)
  }

  const fail = (error: string): RewindPreview => ({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error })

  async function runUndo(key: string, dryRun: boolean): Promise<RewindPreview> {
    const e = load().get(key)
    if (!e?.undo) return { ...fail(NO_UNDO_TEXT), undoGone: true }
    const r = await undo(e.cwd, e.undo, dryRun, snapshot)
    const gone = !r.ok && r.gone === true
    if (gone || (r.ok && !dryRun)) keepUndo(key, e.cwd, undefined)
    // 停在半路了:下次得拿换过的那份来撤。
    else if (!r.ok && r.undo) keepUndo(key, e.cwd, r.undo)
    return r.ok ? shown(r.plan) : { ...fail(r.error), ...(gone ? { undoGone: true as const } : {}) }
  }

  /** 记下 / 划掉一份撤销凭据。 */
  function keepUndo(key: string, cwd: string, u: UndoPoint | undefined): void {
    const t = load()
    if (u) t.set(key, { undo: u, cwd, at: now() })
    else t.delete(key)
    save(t)
  }

  /** 退到 `sha` 的那次回退还没撤销过 ⇒ 它的凭据(有几次就给最近的)。`half` = 只要没做完的(见 rewind 的 begin)。 */
  function openUndo(cwd: string, sha: string, half: boolean): { key: string; undo: UndoPoint } | undefined {
    const all = [...load()].flatMap(([key, e]) => (e.undo?.to === sha && e.cwd === cwd && !(half && e.undo.after) ? [{ key, undo: e.undo, at: e.at }] : []))
    return all.sort((a, b) => b.at - a.at)[0]
  }

  /** 预览时一并交出去的撤销凭据:已经是那时的样子了,或者上次退到一半进程没了 —— 后一种还有文件要改,所以先核过真撤得掉。 */
  async function undoFor(e: Entry, clean: boolean): Promise<string | undefined> {
    const open = openUndo(e.cwd, e.sha ?? '', !clean)
    if (!open || clean) return open?.key
    const r = await undo(e.cwd, open.undo, true, snapshot)
    return r.ok && r.plan.files.length > 0 ? open.key : undefined
  }

  return {
    async snap(cwd) {
      const r = await snapshot(cwd).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }))
      if (r.ok) return { sha: r.sha }
      return { error: 'notGit' in r && r.notGit ? RESTORE_NOT_GIT : `这一轮开始前的快照没拍成(${r.error}),回不到这里。` }
    },
    note(turnId, snap, cwd) {
      const t = load()
      t.set(turnId, { ...('sha' in snap ? { sha: snap.sha } : { error: snap.error }), cwd, at: now() })
      save(t)
    },
    async rewind(turnId, dryRun) {
      if (isRewindUndo(turnId)) return runUndo(turnId, dryRun)
      const e = load().get(turnId)
      if (!e?.sha) return fail(e?.error ?? NO_CHECKPOINT_TEXT)
      // 动手之前就记下:做到一半 Selena 没了,重启之后还撤得掉(界面从 undoFor 拿到它)。
      let begun: string | undefined
      const r = await (dryRun
        ? plan(e.cwd, e.sha, snapshot)
        : restore(e.cwd, e.sha, snapshot, (u) => {
            begun = REWIND_UNDO_PREFIX + u.before
            keepUndo(begun, e.cwd, u)
          }))
      const key = r.undo ? REWIND_UNDO_PREFIX + r.undo.before : undefined
      if (key) keepUndo(key, e.cwd, r.undo)
      else if (begun) keepUndo(begun, e.cwd, undefined)
      const open = dryRun && r.ok ? await undoFor(e, r.plan.files.length === 0) : undefined
      return { ...(r.ok ? shown(r.plan) : fail(r.error)), ...(key || open ? { undo: key ?? open } : {}) }
    }
  }
}

/** 快照拍的是整个目录,不认是谁改的 —— 界面据此换一句提示。 */
function shown(p: RestorePlan): RewindPreview {
  return { canRewind: true, filesChanged: p.files, insertions: p.insertions, deletions: p.deletions, wholeTree: true, ...(p.nested.length > 0 ? { nested: p.nested } : {}), ...(p.kept.length > 0 ? { kept: p.kept } : {}) }
}
