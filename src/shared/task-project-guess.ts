// 秘书猜「这条待办属于哪个项目」—— 纯逻辑(主进程 + bench 共用,不碰 electron / fs)。
//
// 「项目」= 排期偏好里的项目标签(shared/task-sched.ts 的 `TaskProject`,挂在 `userTags` 上),
// 不是 `OrgTask.projectId`(那是 Selena 目录绑定,驱动自动开钟,这里一概不碰)。
// 猜出来的只是**建议**,落在主进程的旁路文件里;他点了「是」才写进 `userTags`。
//
// 线索按可信度排(2026-11-18 在他 mac 上量过,见 e2e/labs/_task-project-signals.mjs):
//  1. 名字 —— 标题 / 备注 / 来源说明里写着某个项目名(归一化后:去空白和标点、小写)。
//     「多云站会」→ 多云,「验收一下ai网关相关内容」→ AI 网关。提到两个以上不判,交给模型。
//  2. 仓库 —— 文字里提到某个 Selena 项目(仓库)名,或这件自己的钟大多落在某个仓库里干活;
//     而那个仓库的工时 / 提及历来大多归在某个标签上。⚠️ 钟的重叠只对**推断开的钟、对账算给的钟**
//     有效:人开的钟、会议钟在走时采样器只记 `{k:'clock'}`,不记在哪个仓库里(activity-sampler.ts)。
//  3. 模型 —— 前两条都没给的,批量问一次:每个项目附上他自己已经归进去的待办标题当例子,
//     外加相关仓库的 README 开头。允许回 null,而且 prompt 明说拿不准就 null。
// 25 条在办没挂项目的里,1、2 两条只覆盖 5 条 —— 大头靠模型,本地线索只是省调用、给理由。

import { isTrashedTask, type OrgTask } from './tasks'
import type { TaskProject } from './task-sched'
import { stripUrls } from './task-plan'
import { isCalendarTask } from './butler'

export type ProjectGuessBy = 'name' | 'repo' | 'model'

export interface ProjectGuess {
  tag: string
  by: ProjectGuessBy
  /** 给人看的一句理由。 */
  why: string
  /**
   * 只是「方向上像」(模型自己说的低把握)。批量核对里默认不勾,详情页写「可能是」。
   * 名字 / 仓库线索定的、模型说有把握的都不带。
   */
  maybe?: true
}

/** 旁路文件里的一格(键 = `groupKey`)。 */
export interface ProjectGuessEntry {
  /** 猜的结果;判过但没猜出来就不带。 */
  guess?: ProjectGuess
  /** 他点过「不是」的标签 —— 以后重判也不再给它。 */
  rejected?: string[]
  /** 判的时候项目标签那一套是什么(`projectsSig`)。项目增删了,没猜出来的要重判。 */
  sig: string
  at: string // ISO
}

export type ProjectGuessStore = Record<string, ProjectGuessEntry>

/** 一个仓库(Selena 项目)给猜测用的样子。 */
export interface RepoInfo {
  id: string
  name: string
  /** 归一化后用来匹配的名字(项目名、目录名),≥3 个字。 */
  names: string[]
  /** README / CLAUDE.md 开头一段(已去 markdown 杂质),读不到就没有。 */
  readme?: string
}

/** 仓库 → 标签的关联(从历史学来的)。 */
export interface RepoLink {
  tag: string
  /** 支撑它的分量(分钟 + 提及折算)。 */
  weight: number
  /** 占这个仓库全部分量的比例。 */
  share: number
}

export const MIN_REPO_LINK_WEIGHT = 15
export const MIN_REPO_LINK_SHARE = 0.7
/** 一条已归项目的待办在文字里提到某仓库,折算成多少分钟的分量。 */
export const MENTION_WEIGHT = 30
/** 自己的钟落在某仓库里至少这么多分钟,才拿它当线索。 */
export const MIN_OWN_OVERLAP_MINUTES = 15

// ── 归一化 / 匹配 ─────────────────────────────────────────────────────────────

/** 去掉 URL、空白、常见标点,转小写 —— 「AI 网关」和「ai网关」要算同一个词。 */
export function normText(s: string): string {
  return stripUrls(s)
    .toLowerCase()
    .replace(/[\s\-_/\\·:：,，.。;；!！?？'"“”‘’()（）[\]【】{}<>《》|+#@&*~`、]+/g, '')
}

/** 这条待办能拿来匹配的全部文字(URL 已剥 —— 会议链接里有登录票据)。 */
export function guessText(t: Pick<OrgTask, 'title' | 'notes' | 'sourceInfo'>): string {
  return [t.title, t.notes ?? '', t.sourceInfo ?? ''].map((s) => cleanText(s)).filter(Boolean).join('\n')
}

const ASCII_RE = /^[a-z0-9]+$/

/**
 * `name`(已归一化)是不是出现在 `text` 里。纯 ASCII 的名字要求两边不是字母数字 ——
 * 否则仓库 `cmp` 会命中 `compute`。比较在**只去空白之外的标点**之前做不到边界,所以 ASCII 名字
 * 拿原文小写版比,CJK 名字拿归一化版比。
 */
function mentions(text: string, norm: string, name: string): boolean {
  if (!name) return false
  if (ASCII_RE.test(name)) {
    const lower = stripUrls(text).toLowerCase()
    let i = lower.indexOf(name)
    while (i !== -1) {
      const before = lower[i - 1]
      const after = lower[i + name.length]
      if ((!before || !/[a-z0-9]/.test(before)) && (!after || !/[a-z0-9]/.test(after))) return true
      i = lower.indexOf(name, i + 1)
    }
    return false
  }
  return norm.includes(name)
}

/** 文字里提到了哪几个项目标签。 */
export function tagMentions(text: string, projects: readonly TaskProject[]): string[] {
  const norm = normText(text)
  return projects.filter((p) => {
    const n = normText(p.tag)
    return n.length >= 2 && mentions(text, norm, n)
  }).map((p) => p.tag)
}

/** 文字里提到了哪几个仓库。 */
export function repoMentions(text: string, repos: readonly RepoInfo[]): RepoInfo[] {
  const norm = normText(text)
  return repos.filter((r) => r.names.some((n) => n.length >= 3 && mentions(text, norm, n)))
}

/** 仓库名 / 目录名 → 匹配用的名字(归一化、去重、≥3 字)。 */
export function repoNames(name: string, dir: string): string[] {
  const base = dir.split(/[\\/]/).filter(Boolean).pop() ?? ''
  // 带版本号尾巴的仓库(`falcon-5`)平时嘴上只说 `falcon` —— 去掉尾巴的也算一个名字。
  const bare = [name, base].map((s) => s.replace(/[-_.\s]*v?\d+$/i, '')).filter((s) => s.length >= 4)
  return [...new Set([name, base, ...bare].map(normText).filter((n) => n.length >= 3))]
}

/** 剥 URL,再把剥完剩下的半截 markdown 链接(`[标题](`)收成标题。 */
export function cleanText(s: string): string {
  return stripUrls(s)
    .replace(/\[([^\]]*)\]\(\s*\)?/g, '$1')
    .trim()
}

/** README 开头 → 一小段能读的介绍:去掉标题井号、徽章、图片、代码块、链接语法,截 `max` 字。 */
export function readmeBlurb(md: string, max = 160): string {
  const text = md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .split('\n')
    .map((l) => l.replace(/^\s*(#+|[-*>]|\d+\.)\s*/, '').trim())
    // 表格行(`| 文档 | 内容 |`)、分隔线不要 —— 开头一段介绍才是要的。
    .filter((l) => l && !l.startsWith('|') && !/^[-=|:\s*]+$/.test(l))
    .join(' ')
  return stripUrls(text).slice(0, max)
}

// ── 仓库 ↔ 标签 ──────────────────────────────────────────────────────────────

/**
 * 从历史学「这个仓库的活大多归哪个项目」。
 * `overlap` = 待办 id → (仓库 id → 这件的钟盖住了多少分钟在这个仓库里干活)。
 * 已归项目的待办贡献它的分钟;文字里提到仓库的,每条折 `MENTION_WEIGHT` 分钟。
 * 主导标签的分量 ≥ `MIN_REPO_LINK_WEIGHT` 且占比 ≥ `MIN_REPO_LINK_SHARE` 才算有关联。
 */
export function learnRepoLinks(
  tasks: readonly OrgTask[],
  overlap: ReadonlyMap<string, ReadonlyMap<string, number>>,
  repos: readonly RepoInfo[],
  projects: readonly TaskProject[]
): Map<string, RepoLink> {
  const weights = new Map<string, Map<string, number>>()
  const add = (repo: string, tag: string, w: number): void => {
    const m = weights.get(repo) ?? new Map<string, number>()
    m.set(tag, (m.get(tag) ?? 0) + w)
    weights.set(repo, m)
  }
  for (const t of tasks) {
    const tag = tagOf(t, projects)
    if (!tag) continue
    for (const [repo, min] of overlap.get(t.id) ?? []) add(repo, tag, min)
    for (const r of repoMentions(guessText(t), repos)) add(r.id, tag, MENTION_WEIGHT)
  }
  const out = new Map<string, RepoLink>()
  for (const [repo, m] of weights) {
    let total = 0
    let best: [string, number] | null = null
    for (const [tag, w] of m) {
      total += w
      if (!best || w > best[1]) best = [tag, w]
    }
    if (!best || best[1] < MIN_REPO_LINK_WEIGHT) continue
    const share = best[1] / total
    if (share < MIN_REPO_LINK_SHARE) continue
    out.set(repo, { tag: best[0], weight: best[1], share })
  }
  return out
}

/** 待办挂的项目标签(人加的优先,再看镜像来的)。 */
export function tagOf(t: Pick<OrgTask, 'tags' | 'userTags'>, projects: readonly TaskProject[]): string | null {
  const set = new Set(projects.map((p) => p.tag))
  for (const g of [...(t.userTags ?? []), ...(t.tags ?? [])]) if (set.has(g)) return g
  return null
}

// ── 分组 ─────────────────────────────────────────────────────────────────────

/**
 * 判一次、管一组的键。日历会议按**标题**(和 `byTitle` 继承同一口径:周会每周一条,备注常常每次
 * 不一样,按指纹分会裂成好几组、各猜各的);别的按 标题+备注。
 */
export function groupKey(t: Pick<OrgTask, 'title' | 'notes' | 'mirror'>): string {
  if (isCalendarTask(t)) return `cal:${t.title}`
  return `t:${`${t.title}\n${t.notes ?? ''}`.trim()}`
}

/** 项目标签那一套的签名 —— 增删 / 改名都会变,颜色不算。 */
export function projectsSig(projects: readonly TaskProject[]): string {
  return projects.map((p) => p.tag).sort().join('\u0001')
}

export interface GuessGroup {
  key: string
  sample: OrgTask
  ids: string[]
}

/** 在办、没挂项目、不在回收站的待办,按 `groupKey` 归组。 */
export function untaggedGroups(tasks: readonly OrgTask[], active: readonly string[], projects: readonly TaskProject[]): GuessGroup[] {
  const act = new Set(active)
  const by = new Map<string, GuessGroup>()
  for (const t of tasks) {
    if (!act.has(t.state) || isTrashedTask(t) || !t.title.trim()) continue
    if (tagOf(t, projects)) continue
    const k = groupKey(t)
    const g = by.get(k)
    if (g) g.ids.push(t.id)
    else by.set(k, { key: k, sample: t, ids: [t.id] })
  }
  return [...by.values()]
}

/**
 * 还要判的组:没判过;或者判过没猜出来、但项目那一套变了;或者猜的那个标签已经没了。
 * 日历会议在 `byTitle` 里有记录的不判 —— 同名继承会管它(那是他亲手定过的)。
 */
export function pendingGuessGroups(
  groups: readonly GuessGroup[],
  store: ProjectGuessStore,
  projects: readonly TaskProject[],
  byTitle: Readonly<Record<string, string>>
): GuessGroup[] {
  const sig = projectsSig(projects)
  const tags = new Set(projects.map((p) => p.tag))
  return groups.filter((g) => {
    if (isCalendarTask(g.sample) && byTitle[g.sample.title] && tags.has(byTitle[g.sample.title]!)) return false
    const e = store[g.key]
    if (!e) return true
    if (e.guess) return !tags.has(e.guess.tag)
    return e.sig !== sig
  })
}

/** 待办 id → 当前有效的猜测(组里每条都带同一份)。猜的标签已经不在了的不给。 */
export function resolveGuesses(groups: readonly GuessGroup[], store: ProjectGuessStore, projects: readonly TaskProject[]): Record<string, ProjectGuess> {
  const tags = new Set(projects.map((p) => p.tag))
  const out: Record<string, ProjectGuess> = {}
  for (const g of groups) {
    const guess = store[g.key]?.guess
    if (!guess || !tags.has(guess.tag)) continue
    for (const id of g.ids) out[id] = guess
  }
  return out
}

// ── 本地猜 ───────────────────────────────────────────────────────────────────

export interface LocalGuessCtx {
  projects: readonly TaskProject[]
  repos: readonly RepoInfo[]
  links: ReadonlyMap<string, RepoLink>
  overlap: ReadonlyMap<string, ReadonlyMap<string, number>>
}

/** 名字 / 仓库线索能直接定的,不问模型。`rejected` 里的标签不给。 */
export function localGuess(g: GuessGroup, ctx: LocalGuessCtx, rejected: readonly string[] = []): ProjectGuess | null {
  const no = new Set(rejected)
  const text = guessText(g.sample)
  const named = tagMentions(text, ctx.projects).filter((t) => !no.has(t))
  if (named.length === 1) return { tag: named[0]!, by: 'name', why: `写着「${named[0]}」` }
  if (named.length > 1) return null // 提到好几个(「近期规划:多云、AI 网关」)—— 交给模型

  const linked = repoMentions(text, ctx.repos)
    .map((r) => ({ r, l: ctx.links.get(r.id) }))
    .filter((x): x is { r: RepoInfo; l: RepoLink } => Boolean(x.l) && !no.has(x.l!.tag))
  const tagsFromText = new Set(linked.map((x) => x.l.tag))
  if (tagsFromText.size === 1) {
    const { r, l } = linked[0]!
    return { tag: l.tag, by: 'repo', why: `提到 ${r.name},那个仓库的活大多归「${l.tag}」` }
  }
  if (tagsFromText.size > 1) return null

  // 自己的钟落在哪个仓库里(整组加总)。
  const own = new Map<string, number>()
  for (const id of g.ids) for (const [repo, min] of ctx.overlap.get(id) ?? []) own.set(repo, (own.get(repo) ?? 0) + min)
  let top: [string, number] | null = null
  let total = 0
  for (const [repo, min] of own) {
    total += min
    if (!top || min > top[1]) top = [repo, min]
  }
  if (top && top[1] >= MIN_OWN_OVERLAP_MINUTES && top[1] / total >= MIN_REPO_LINK_SHARE) {
    const l = ctx.links.get(top[0])
    if (l && !no.has(l.tag)) {
      const name = ctx.repos.find((r) => r.id === top![0])?.name ?? top[0]
      return { tag: l.tag, by: 'repo', why: `这件的钟有 ${top[1]} 分钟在 ${name} 里,那个仓库的活大多归「${l.tag}」` }
    }
  }
  return null
}

// ── 模型 ─────────────────────────────────────────────────────────────────────

export const MAX_EXAMPLES_PER_PROJECT = 10
export const MAX_GROUPS_PER_CALL = 15
export const MAX_REPOS_IN_PROMPT = 15
const MAX_WHY = 30

/** 每个项目的例子:他已经归进去的待办标题(去重、新的在前、URL 已剥),再加 `byTitle` 里的会议名。 */
export function projectExamples(
  tasks: readonly OrgTask[],
  projects: readonly TaskProject[],
  byTitle: Readonly<Record<string, string>>
): Map<string, string[]> {
  const out = new Map<string, string[]>(projects.map((p) => [p.tag, []]))
  const push = (tag: string, title: string): void => {
    const list = out.get(tag)
    const s = cleanText(title).slice(0, 60)
    if (list && s && !list.includes(s) && list.length < MAX_EXAMPLES_PER_PROJECT) list.push(s)
  }
  const sorted = [...tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  for (const t of sorted) {
    const tag = tagOf(t, projects)
    if (tag) push(tag, t.title)
  }
  for (const [title, tag] of Object.entries(byTitle)) push(tag, title)
  return out
}

export interface ProjectPrompt {
  prompt: string
  /** `T1` → 组键。 */
  groupAlias: Map<string, string>
  /** `P1` → 标签。 */
  projectAlias: Map<string, string>
}

export interface PromptGroup {
  group: GuessGroup
  /** 同组几条(会议是"同名出现几次")。 */
  repeat: number
  rejected: readonly string[]
}

/**
 * 拼 prompt。只给标题 / 备注 / 来源说明(URL 已剥)、提到的仓库介绍;不给日期、参会人(他说不为参会人
 * 再调 IM)、不给任何 id —— 用别名(`T#` / `P#`),回包按别名表解析。
 */
export function buildProjectPrompt(
  items: readonly PromptGroup[],
  projects: readonly TaskProject[],
  examples: ReadonlyMap<string, readonly string[]>,
  repos: readonly RepoInfo[],
  links: ReadonlyMap<string, RepoLink>
): ProjectPrompt {
  const projectAlias = new Map<string, string>()
  const lines: string[] = [
    '你在帮一位工程师给待办归「项目」。项目是他自己划的几个工作方向,下面每个项目后面列了他已经亲手归进去的待办标题,用来理解这个项目管什么。',
    ''
  ]
  projects.forEach((p, i) => {
    const alias = `P${i + 1}`
    projectAlias.set(alias, p.tag)
    const ex = examples.get(p.tag) ?? []
    const rs = repos.filter((r) => links.get(r.id)?.tag === p.tag).map((r) => r.name)
    lines.push(
      `${alias}「${p.tag}」:${ex.length ? ex.join(' / ') : '(还没有归进去的例子,只能看名字)'}${rs.length ? `;相关仓库 ${rs.join('、')}` : ''}`
    )
  })
  // 他的代码仓库(有介绍的那些):给模型多一条「待办 → 仓库 → 项目」的路。只放介绍,不放路径。
  const described = repos.filter((r) => r.readme).slice(0, MAX_REPOS_IN_PROMPT)
  if (described.length) {
    lines.push('', '他手上的代码仓库(名字:README 开头):')
    for (const r of described) lines.push(`- ${r.name}${links.get(r.id) ? `(归「${links.get(r.id)!.tag}」)` : ''}:${r.readme}`)
  }
  lines.push('', '下面是还没归项目的待办:', '')
  const groupAlias = new Map<string, string>()
  items.forEach((it, i) => {
    const alias = `T${i + 1}`
    groupAlias.set(alias, it.group.key)
    const t = it.group.sample
    const parts = [`标题:${cleanText(t.title)}`]
    if (t.notes) parts.push(`备注:${cleanText(t.notes).slice(0, 200)}`)
    if (t.sourceInfo) {
      const info = cleanText(t.sourceInfo).slice(0, 200)
      if (info) parts.push(`来源说明:${info}`)
    }
    parts.push(isCalendarTask(t) ? `日历同步来的会议${it.repeat >= 2 ? `,同名出现 ${it.repeat} 次` : ''}` : '手动建的待办')
    const rs = repoMentions(guessText(t), repos)
    if (rs.length) parts.push(`提到仓库 ${rs.map((r) => r.name).join('、')}`)
    if (it.rejected.length) parts.push(`他说过不属于:${it.rejected.map((g) => `「${g}」`).join('')}`)
    lines.push(`${alias} ${parts.join(';')}`)
  })
  lines.push(
    '',
    '逐条判断每条待办属于哪个项目。他会逐条确认,所以分两档:',
    '- "c": "高" —— 标题 / 备注里有能对上某个项目的具体内容(系统名、组件名、仓库,或者和例子是同一件事的延续);',
    '- "c": "低" —— 只是方向上像,让他看一眼。',
    '泛泛的例会(早会、周会、复盘会)、行政和个人事务(报销、周报、预算、运动、吃饭)、和上面哪个项目都扯不上的,给 null —— 别硬凑。',
    `只回一个 JSON 对象,不要别的文字。键是 T 编号,值是 {"p": "P 编号", "c": "高" 或 "低", "why": "不超过 20 字的理由"} 或 null。`
  )
  return { prompt: lines.join('\n'), groupAlias, projectAlias }
}

/**
 * 解析回包 → 组键 → 猜测 | null。fail-closed:不是 JSON ⇒ 全 null;`p` 不在别名表里、
 * 或者是这一组说过「不是」的标签 ⇒ 这一组 null。
 */
export function parseProjectReply(
  raw: string,
  p: Pick<ProjectPrompt, 'groupAlias' | 'projectAlias'>,
  rejected: ReadonlyMap<string, readonly string[]> = new Map()
): Map<string, ProjectGuess | null> {
  const out = new Map<string, ProjectGuess | null>()
  for (const key of p.groupAlias.values()) out.set(key, null)
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first === -1 || last <= first) return out
  let obj: unknown
  try {
    obj = JSON.parse(raw.slice(first, last + 1))
  } catch {
    return out
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out
  for (const [alias, key] of p.groupAlias) {
    const v = (obj as Record<string, unknown>)[alias]
    if (!v || typeof v !== 'object') continue
    const pv = (v as Record<string, unknown>)['p']
    const tag = typeof pv === 'string' ? p.projectAlias.get(pv.trim().toUpperCase()) : undefined
    if (!tag || rejected.get(key)?.includes(tag)) continue
    const wv = (v as Record<string, unknown>)['why']
    const why = typeof wv === 'string' && wv.trim() ? stripUrls(wv).slice(0, MAX_WHY) : '助理看内容猜的'
    // 没说把握 / 说了别的 ⇒ 按「低」算:宁可让他多看一眼,也别默认勾上。
    const sure = (v as Record<string, unknown>)['c'] === '高'
    out.set(key, sure ? { tag, by: 'model', why } : { tag, by: 'model', why, maybe: true })
  }
  return out
}

// ── 落盘格式 ─────────────────────────────────────────────────────────────────

/** 手改 / 写坏的文件:逐格丢掉不认识的,不抛。 */
export function coerceGuessStore(raw: unknown): ProjectGuessStore {
  const out: ProjectGuessStore = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>
    if (typeof o['sig'] !== 'string' || typeof o['at'] !== 'string') continue
    const e: ProjectGuessEntry = { sig: o['sig'], at: o['at'] }
    const g = o['guess'] as Record<string, unknown> | undefined
    if (
      g &&
      typeof g === 'object' &&
      typeof g['tag'] === 'string' &&
      typeof g['why'] === 'string' &&
      (g['by'] === 'name' || g['by'] === 'repo' || g['by'] === 'model')
    ) {
      e.guess = { tag: g['tag'], by: g['by'], why: g['why'], ...(g['maybe'] === true ? { maybe: true as const } : {}) }
    }
    if (Array.isArray(o['rejected'])) {
      const r = o['rejected'].filter((x): x is string => typeof x === 'string')
      if (r.length) e.rejected = r
    }
    out[k] = e
  }
  return out
}
