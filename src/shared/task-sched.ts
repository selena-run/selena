// 待办排期的**偏好**:哪些标签是「项目」(+颜色)、同名会议继承哪个项目、工作时间段(容量由它算)、
// AI 排期的自定义规则。
//
// 设计稿 设计文档 §1.3。计划里写的是"设置 store",实现时改成
// 主进程独占的一份 sidecar(`userData/task-sched.json`,main/task-sched-prefs.ts):
//  ① 设置 store 是渲染层**整块往返**的(App.tsx 读一份、改一处、整份写回),而这份数据还有
//     主进程这个写方(用户给一场会打上项目标签时记下 `byTitle`)—— 两个写方共用一个整块往返的
//     blob,后写的会把先写的冲掉(store.ts 里 `allowLocationWeather` 那条注释说的就是这个坑);
//  ② 待办面板和设置页都要读它,走 App.tsx 那条 props 链要穿五层。
// 不放进 tasks.json 的理由同 `taskAutoTag`:它是偏好不是待办数据,不该白担一次三方合并。

import type { OrgTask } from './tasks'
import { DEFAULT_WORK_SPANS, normalizeSpans, type WorkSpan } from './task-capacity'
import { DEFAULT_PLAN_RULES, MAX_PLAN_RULES } from './task-plan'

export interface TaskProject {
  tag: string
  color: string
}

export interface TaskSchedPrefs {
  /** 哪些标签是项目,带颜色。顺序 = 设置页里的顺序。 */
  projects: TaskProject[]
  /** 会议标题 → 项目标签(同名继承,精确匹配,不经过模型)。 */
  byTitle: Record<string, string>
  /**
   * 工作时间段(周一到周五同一套,规整过:按开始排序、不重叠)。每天容量 = 它的总长 − 落在段里的会议
   * (§7)。原来的 `dayCapMin`(一个裸分钟数)已去掉,旧文件里读到就忽略。
   */
  workSpans: WorkSpan[]
  /** 清单行首项目列的宽度(em)。默认 7.2 ≈ 图标 + 5 个汉字;项目名普遍长/短的人在设置里调。 */
  pcolEm: number
  /**
   * AI 排期提示词里 `## 规则` 下的正文(task-plan.ts 的 `DEFAULT_PLAN_RULES`)。没有 = 用默认;
   * **和默认一样的不存**(`normalizePlanRules`),这样以后改了默认,没自定义过的人自动跟上。
   */
  planRules?: string
}

export const DEFAULT_PCOL_EM = 7.2
export const PCOL_EM_MIN = 4
export const PCOL_EM_MAX = 14

/**
 * 项目色板 —— 六色,**中等明度**:四套皮里同时要当实底胶囊的底色(配白字)和容量条的分段色。
 * 刻意不取主题的 accent:倒影皮的 accent 和 muted/text 是同一支蓝的三档(见那条「只改字色的激活态在同色相皮下隐形」的
 * 记忆),项目色混进去就分不出来了。
 */
export const PROJECT_SWATCHES = ['#5b7fd6', '#3f9e8a', '#c0803a', '#9a6bc4', '#c45d6e', '#6f8a3c'] as const

export const EMPTY_SCHED_PREFS: TaskSchedPrefs = {
  projects: [],
  byTitle: {},
  workSpans: DEFAULT_WORK_SPANS.map((s) => ({ ...s })),
  pcolEm: DEFAULT_PCOL_EM
}

const MAX_PROJECTS = 40
const MAX_TITLES = 500

function isColor(v: unknown): v is string {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)
}

/** 自定义排期规则 → 要存的值:去首尾空白、截到 `MAX_PLAN_RULES`;空的、等于默认的 → undefined(不存)。 */
export function normalizePlanRules(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().slice(0, MAX_PLAN_RULES)
  return s && s !== DEFAULT_PLAN_RULES ? s : undefined
}

export function coerceTaskSchedPrefs(raw: unknown): TaskSchedPrefs {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const projects: TaskProject[] = []
  if (Array.isArray(o['projects'])) {
    for (const p of o['projects']) {
      if (!p || typeof p !== 'object') continue
      const r = p as Record<string, unknown>
      const tag = typeof r['tag'] === 'string' ? r['tag'].trim().slice(0, 60) : ''
      if (!tag || projects.some((x) => x.tag === tag)) continue
      projects.push({ tag, color: isColor(r['color']) ? r['color'] : PROJECT_SWATCHES[projects.length % PROJECT_SWATCHES.length] })
      if (projects.length >= MAX_PROJECTS) break
    }
  }
  const byTitle: Record<string, string> = {}
  if (o['byTitle'] && typeof o['byTitle'] === 'object') {
    let n = 0
    for (const [k, v] of Object.entries(o['byTitle'] as Record<string, unknown>)) {
      if (typeof v !== 'string' || !k.trim() || !v.trim()) continue
      byTitle[k.slice(0, 500)] = v.trim().slice(0, 60)
      if (++n >= MAX_TITLES) break
    }
  }
  // 旧文件里的 `dayCapMin` 不读(不迁移):一个裸分钟数推不出是哪几段,猜一个反而比默认值更难解释。
  const workSpans = normalizeSpans(o['workSpans'])
  const pw = o['pcolEm']
  const pcolEm =
    typeof pw === 'number' && Number.isFinite(pw)
      ? Math.max(PCOL_EM_MIN, Math.min(PCOL_EM_MAX, Math.round(pw * 10) / 10))
      : DEFAULT_PCOL_EM
  const out: TaskSchedPrefs = { projects, byTitle, workSpans, pcolEm }
  const planRules = normalizePlanRules(o['planRules'])
  if (planRules) out.planRules = planRules
  return out
}

/**
 * 这条待办属于哪个项目 —— 它的标签(人加的 `userTags` 优先,再看镜像 `tags`)里**第一个**
 * 被设成项目的那个。没有就 null。
 *
 * 一条挂了两个项目标签的:取 userTags 里靠前的那个。不报错 —— 行首那一列只放得下一枚胶囊,
 * 另一枚照样作为普通标签出现在行尾,信息没丢。
 */
export function projectOf(
  t: Pick<OrgTask, 'tags' | 'userTags'>,
  projects: readonly TaskProject[]
): TaskProject | null {
  if (projects.length === 0) return null
  for (const g of [...(t.userTags ?? []), ...t.tags]) {
    const p = projects.find((x) => x.tag === g)
    if (p) return p
  }
  return null
}

/** 换掉一条待办的项目:从 userTags 里摘掉所有项目标签,再把新的放到最前。`tag` 为 null = 只摘。 */
export function withProject(userTags: readonly string[] | undefined, tag: string | null, projects: readonly TaskProject[]): string[] {
  const isProj = new Set(projects.map((p) => p.tag))
  const rest = (userTags ?? []).filter((g) => !isProj.has(g) && g !== tag)
  return tag ? [tag, ...rest] : rest
}

/** 新项目的默认色:按已有项目数轮转。 */
export function nextSwatch(projects: readonly TaskProject[]): string {
  const used = new Set(projects.map((p) => p.color))
  return PROJECT_SWATCHES.find((c) => !used.has(c)) ?? PROJECT_SWATCHES[projects.length % PROJECT_SWATCHES.length] as string
}
