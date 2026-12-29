// ─────────────────────────────────────────────────────────────────────────────
// 秘书猜待办的项目 —— MAIN PROCESS ONLY。纯逻辑在 shared/task-project-guess.ts。
// ─────────────────────────────────────────────────────────────────────────────
//
// 猜的结果是**建议**,落在 `userData/task-project-guess.json`(键 = 组键:日历会议按标题、
// 别的按 标题+备注),**不写待办本身**。他在待办页 / 详情页点「是」才经 `withProject` 写进
// `userTags`;日历会议顺手走 `noteProjectForTitle`,同名的以后自动继承。
//
// 只算归属、不碰 `projectId`、不开钟。不为参会人调外部接口(同上)。
// 读仓库的 README / CLAUDE.md 开头一段给模型当介绍(同上,允许读项目文件);远端执行节点上的
// 仓库目录不在本机,不读。
//
// 触发和 task-autotag 一样:订 `onTasksChanged`,攒几秒判一趟;开关复用「自动打标签」那一个
// (`taskAutoTagEnabled`)—— 都是「秘书往待办上猜标签」,分两个开关只会让人找不到。

import { readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { CH } from '../shared/api/channels'
import type { ClockEntry, OrgTask } from '../shared/tasks'
import { isCalendarTask } from '../shared/butler'
import { withProject } from '../shared/task-sched'
import {
  MAX_GROUPS_PER_CALL,
  buildProjectPrompt,
  coerceGuessStore,
  groupKey,
  learnRepoLinks,
  localGuess,
  parseProjectReply,
  pendingGuessGroups,
  projectExamples,
  projectsSig,
  readmeBlurb,
  repoNames,
  resolveGuesses,
  untaggedGroups,
  type ProjectGuess,
  type ProjectGuessEntry,
  type ProjectGuessStore,
  type RepoInfo
} from '../shared/task-project-guess'
import type { ProjectGuessDecision, ProjectGuessDecideResult } from '../shared/api/tasks'
import { askOnce } from './ask-once'
import { hasJsonObject } from '../shared/json-reply'
import { readDay } from './activity-timeline'
import { KEEP_DAYS, minuteKey } from './activity-sampler'
import { broadcast as fanout } from './fanout'
import { isRemoteHarness } from './harness-store'
import { modelUnconfiguredWarning } from './model-config'
import { listProjects } from './projects'
import { readJson, writeJsonAtomic } from './store-file'
import { taskAutoTagEnabled } from './store'
import { getSchedPrefs, noteProjectForTitle } from './task-sched-prefs'
import { getSnapshot, onTasksChanged, updateTask } from './tasks'

type OrgTaskClock = Pick<ClockEntry, 'taskId' | 'start' | 'end'>

/** 一次批量调用多久算超时(15 组的回包实测 10–13s)。 */
const ASK_TIMEOUT_MS = 45_000
/** 模型没问成(没配 / 超时 / 抛错)之后多久不再问 —— 不然每改一次待办都白等一趟。 */
const MODEL_BACKOFF_MS = 10 * 60_000
export const SWEEP_DEBOUNCE_MS = 10_000
/** README 介绍缓存多久(仓库的 README 不常改,每趟都去读 38 个目录不划算)。 */
const README_TTL_MS = 60 * 60_000

// ── 落盘 ─────────────────────────────────────────────────────────────────────

function file(): string {
  return join(app.getPath('userData'), 'task-project-guess.json')
}

let cache: ProjectGuessStore | null = null

function load(): ProjectGuessStore {
  if (!cache) cache = readJson(file(), coerceGuessStore)
  return cache
}

function save(next: ProjectGuessStore): void {
  cache = next
  writeJsonAtomic(file(), next)
}

/** 测试用。 */
export function _resetProjectGuessForTest(): void {
  cache = null
  modelFailedAt = 0
  readmeCache.clear()
}

// ── 仓库 / 时间线 ────────────────────────────────────────────────────────────

const readmeCache = new Map<string, { at: number; text: string | undefined }>()

function readmeOf(dir: string, now: number): string | undefined {
  const hit = readmeCache.get(dir)
  if (hit && now - hit.at < README_TTL_MS) return hit.text
  let text: string | undefined
  for (const f of ['README.md', 'readme.md', 'README', 'CLAUDE.md']) {
    try {
      const raw = readFileSync(join(dir, f), 'utf8').slice(0, 4000)
      const blurb = readmeBlurb(raw)
      if (blurb) {
        text = blurb
        break
      }
    } catch {
      // 没这个文件 —— 试下一个
    }
  }
  readmeCache.set(dir, { at: now, text })
  return text
}

/** Selena 项目(仓库)→ 猜测用的样子。日常工作台不算仓库;远端执行节点上的目录不读 README。 */
export function repoInfos(now = Date.now()): RepoInfo[] {
  let list: ReturnType<typeof listProjects>['projects']
  try {
    list = listProjects().projects
  } catch {
    return []
  }
  const out: RepoInfo[] = []
  for (const p of list) {
    if (p.kind === 'general') continue
    const readme = !isRemoteHarness(p.harnessId) && p.dir ? readmeOf(p.dir, now) : undefined
    out.push({ id: p.id, name: p.name, names: repoNames(p.name, p.dir ?? ''), ...(readme ? { readme } : {}) })
  }
  return out
}

/**
 * 待办 id → (仓库 id → 这件已结束的钟盖住了几分钟「在这个仓库里干活」)。只看时间线还留着的那 30 天。
 *
 * ⚠️ 人开的钟、会议钟在走时采样器只记 `{k:'clock'}`(activity-sampler.ts `takeSample`),
 * 所以这里只有**推断开的钟**和**对账算给的钟**有数 —— 他手动开的临时待办在这条线索上永远是空的。
 */
export function clockOverlap(clocks: OrgTaskClock[], now = Date.now()): Map<string, Map<string, number>> {
  const since = now - KEEP_DAYS * 86_400_000
  const selena = new Map<string, string>()
  for (let d = 0; d < KEEP_DAYS; d++) {
    const day = minuteKey(now - d * 86_400_000).slice(0, 10)
    for (const line of readDay(day)) if (line.k === 'selena') selena.set(line.m, line.p)
  }
  const out = new Map<string, Map<string, number>>()
  if (selena.size === 0) return out
  for (const c of clocks) {
    if (!c.end) continue
    const a = Date.parse(c.start)
    const b = Date.parse(c.end)
    if (!Number.isFinite(a) || !Number.isFinite(b) || b < since) continue
    for (let t = Math.max(a, since); t < b; t += 60_000) {
      const p = selena.get(minuteKey(t))
      if (!p) continue
      const m = out.get(c.taskId) ?? new Map<string, number>()
      m.set(p, (m.get(p) ?? 0) + 1)
      out.set(c.taskId, m)
    }
  }
  return out
}

// ── 一趟 ─────────────────────────────────────────────────────────────────────

let modelFailedAt = 0

export interface GuessSweepDeps {
  snapshot?: () => { tasks: OrgTask[]; clocks: OrgTaskClock[]; workflow: { active: string[] } }
  prefs?: () => { projects: { tag: string; color: string }[]; byTitle: Record<string, string> }
  repos?: () => RepoInfo[]
  overlap?: (clocks: OrgTaskClock[]) => Map<string, Map<string, number>>
  /** 问模型;返回回包原文,null = 没问成。 */
  ask?: (prompt: string) => Promise<string | null>
  now?: () => number
}

async function askModel(prompt: string): Promise<string | null> {
  const slot = 'tasktag' as const
  const warn = modelUnconfiguredWarning(slot, { slot })
  if (warn) {
    console.warn(`[project-guess:${slot}] ${warn}`)
    return null
  }
  try {
    return await askOnce(slot, prompt, { timeoutMs: ASK_TIMEOUT_MS, maxTurns: 1, allowedTools: [], accept: hasJsonObject })
  } catch (e) {
    // ⚠️ 只打错误本身 —— prompt 里有待办正文。
    console.warn(`[project-guess] 没问成:${(e as Error).message}`)
    return null
  }
}

/**
 * 判一趟。返回这趟新落下的猜测条数(组数)。还有没判完的(超过一次调用的量)返回时 `more` 为 true。
 * 从不抛。
 */
export async function sweepProjectGuesses(deps: GuessSweepDeps = {}): Promise<{ guessed: number; more: boolean }> {
  const now = (deps.now ?? Date.now)()
  const snap = (deps.snapshot ?? getSnapshot)()
  const prefs = (deps.prefs ?? getSchedPrefs)()
  if (prefs.projects.length === 0) return { guessed: 0, more: false }

  const store = { ...load() }
  const groups = untaggedGroups(snap.tasks, snap.workflow.active, prefs.projects)
  const pending = pendingGuessGroups(groups, store, prefs.projects, prefs.byTitle)
  if (pending.length === 0) return { guessed: 0, more: false }

  const repos = (deps.repos ?? repoInfos)()
  const overlap = (deps.overlap ?? clockOverlap)(snap.clocks)
  const links = learnRepoLinks(snap.tasks, overlap, repos, prefs.projects)
  const sig = projectsSig(prefs.projects)
  const at = new Date(now).toISOString()
  const put = (key: string, guess: ProjectGuess | null): void => {
    const prev = store[key]
    const e: ProjectGuessEntry = { sig, at }
    if (guess) e.guess = guess
    if (prev?.rejected?.length) e.rejected = prev.rejected
    store[key] = e
  }

  let guessed = 0
  const rest: typeof pending = []
  for (const g of pending) {
    const local = localGuess(g, { projects: prefs.projects, repos, links, overlap }, store[g.key]?.rejected)
    if (local) {
      put(g.key, local)
      guessed++
    } else rest.push(g)
  }

  let more = false
  if (rest.length && now - modelFailedAt >= MODEL_BACKOFF_MS) {
    const batch = rest.slice(0, MAX_GROUPS_PER_CALL)
    more = rest.length > batch.length
    const rejected = new Map(batch.map((g) => [g.key, store[g.key]?.rejected ?? []] as const))
    const p = buildProjectPrompt(
      batch.map((g) => ({ group: g, repeat: g.ids.length, rejected: rejected.get(g.key) ?? [] })),
      prefs.projects,
      projectExamples(snap.tasks, prefs.projects, prefs.byTitle),
      repos,
      links
    )
    const raw = await (deps.ask ?? askModel)(p.prompt).catch(() => null)
    if (raw === null) {
      // 没问成不记「判过」:下次(退避之后)还要再问。
      modelFailedAt = now
      more = false
    } else {
      const parsed = parseProjectReply(raw, p, rejected)
      for (const g of batch) {
        const guess = parsed.get(g.key) ?? null
        put(g.key, guess)
        if (guess) guessed++
      }
    }
  }

  // 收拾:库里已经没有这个组键的条目(待办删光了)不留。
  const alive = new Set(snap.tasks.map((t) => groupKey(t)))
  for (const k of Object.keys(store)) if (!alive.has(k)) delete store[k]

  save(store)
  fanout(CH.tasks.projectGuessesChanged, resolveGuesses(groups, store, prefs.projects))
  return { guessed, more }
}

/** 待办 id → 当前有效的猜测(只含在办、还没挂项目的)。 */
export function projectGuesses(): Record<string, ProjectGuess> {
  const snap = getSnapshot()
  const prefs = getSchedPrefs()
  return resolveGuesses(untaggedGroups(snap.tasks, snap.workflow.active, prefs.projects), load(), prefs.projects)
}

/**
 * 他对猜测的裁决。`accept` ⇒ 整组(同名会议 / 同一条的几份)写上项目标签,日历会议记同名继承;
 * 不是 ⇒ 记进这组的 `rejected`,以后重判也不再给它。逐条成败,不认识的 id 算失败。
 */
export function decideProjectGuesses(raw: unknown): ProjectGuessDecideResult {
  const items = Array.isArray(raw) ? (raw as unknown[]) : []
  const snap = getSnapshot()
  const prefs = getSchedPrefs()
  const store = { ...load() }
  const groups = untaggedGroups(snap.tasks, snap.workflow.active, prefs.projects)
  const byKey = new Map(groups.map((g) => [g.key, g]))
  const byId = new Map(snap.tasks.map((t) => [t.id, t]))
  const failed: ProjectGuessDecideResult['failed'] = []
  let applied = 0
  const done = new Set<string>()
  for (const it of items) {
    const d = (it && typeof it === 'object' ? it : {}) as Partial<ProjectGuessDecision>
    const taskId = typeof d.taskId === 'string' ? d.taskId : ''
    const t = byId.get(taskId)
    if (!t) {
      failed.push({ taskId, reason: '这条待办不在了' })
      continue
    }
    const key = groupKey(t)
    if (done.has(key)) {
      applied++
      continue
    }
    const e = store[key]
    const guess = e?.guess
    if (!guess || !prefs.projects.some((p) => p.tag === guess.tag)) {
      failed.push({ taskId, reason: '这条已经没有猜测了' })
      continue
    }
    if (d.accept === true) {
      // 他在浮层里改成了别的项目 ⇒ 写他选的;猜的那个算猜错,记进 rejected(以后他移出项目、重判时不再给)。
      const tag = typeof d.tag === 'string' && d.tag ? d.tag : guess.tag
      if (!prefs.projects.some((p) => p.tag === tag)) {
        failed.push({ taskId, reason: `项目「${tag}」不在了` })
        continue
      }
      const g = byKey.get(key)
      const ids = g ? g.ids : [taskId]
      let first: OrgTask | null = null
      for (const id of ids) {
        const cur = byId.get(id)
        const next = updateTask(id, { userTags: withProject(cur?.userTags, tag, prefs.projects) })
        if (next && !first) first = next
      }
      if (!first) {
        failed.push({ taskId, reason: '写不进去' })
        continue
      }
      if (isCalendarTask(first)) noteProjectForTitle(first)
      const rejected = tag === guess.tag ? e.rejected : [...new Set([...(e.rejected ?? []), guess.tag])]
      store[key] = { sig: e.sig, at: e.at, ...(rejected?.length ? { rejected } : {}) }
    } else {
      store[key] = { sig: e.sig, at: e.at, rejected: [...new Set([...(e.rejected ?? []), guess.tag])] }
    }
    done.add(key)
    applied++
  }
  save(store)
  fanout(CH.tasks.projectGuessesChanged, projectGuesses())
  return { applied, failed }
}

// ── 触发 ─────────────────────────────────────────────────────────────────────

let timer: NodeJS.Timeout | null = null
let unsubscribe: (() => void) | null = null
let running = false

function sweepSoon(delay = SWEEP_DEBOUNCE_MS): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    if (!taskAutoTagEnabled()) return
    if (running) {
      sweepSoon()
      return
    }
    running = true
    void sweepProjectGuesses()
      .then((r) => {
        // 一次调用判不完(冷启动 / 一下子同步进来一批)⇒ 隔一会儿接着判,不等下一次清单变动。
        if (r.more) sweepSoon()
      })
      .catch(() => undefined)
      .finally(() => {
        running = false
      })
  }, delay)
}

/** 起订阅(main 启动时调一次)。开关每趟现读,同 task-autotag。 */
export function startProjectGuessing(): void {
  if (unsubscribe) return
  unsubscribe = onTasksChanged(() => sweepSoon())
  sweepSoon()
}

export function stopProjectGuessing(): void {
  if (timer) clearTimeout(timer)
  timer = null
  unsubscribe?.()
  unsubscribe = null
}
