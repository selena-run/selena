// AI 排期草案:请求 / 草案的形状,喂给模型的输入怎么组装,模型输出怎么**确定性地**校验。
//
// 设计稿 设计文档 P4。调用模型的那一下在 main/task-plan.ts;
// 这里全是纯函数,单测直接钉。
//
// ⚠️ 两条安全/正确性底线,都在这个文件里兑现:
//  ① **发出去的东西里没有 sourceInfo / notes / room / 任何 URL**。会议链接里带
//     `disposable_login_token`(登录票据)。`planInput` 只挑白名单字段,标题再过一遍 `stripUrls`
//     (标题里也见过贴链接的)。task-plan.test.ts 拿一条带票据的会议钉住"序列化结果里没有它"。
//  ② **模型的输出不可信**。`validatePlan` 丢未知 id、丢重复、📌 固定的不许挪、日期不在期间里的
//     进待排、跨天钳在期间里、留出钳在 [0, 当天可排];分摊不用模型算的数,看板上一律按
//     task-capacity 的 `allocate` 重算。

import type { OrgTask } from './tasks'
import { fmtEffort } from './task-capacity'

export interface PlanRequest {
  /** 期间里的工作日,本地日期 `YYYY-MM-DD`(渲染层按「本周 / 未来两周 / 自定义」算好)。 */
  days: string[]
  /** 排哪些:没定日期的。 */
  includePool: boolean
  /** 排哪些:已经逾期、没做完的(只有日期的那种)。 */
  includeOverdue: boolean
  /** 期间里已经排过的也允许挪(不勾 = 固定 📌)。 */
  moveScheduled: boolean
  /** 补充要求,原话发给模型。 */
  note: string
}

export interface PlanItem {
  id: string
  /** `days` 的下标;-1 = 放不下,留在待排。 */
  day: number
  span: number
  /** 当天的先后(0 起)。 */
  rank: number
  why?: string
  /** 📌 期间里已经排过、这次不许挪的。 */
  fixed?: boolean
}

export interface PlanDraft {
  ok: boolean
  /** ok=false 时给人看的那句(模型没配 / 超时 / 输出读不懂)。 */
  error?: string
  days: string[]
  items: PlanItem[]
  /** 补充要求里解析出来的「留出」,按天(`days` 下标 → 分钟)。 */
  reserve: Record<number, number>
  reserveWhy?: string
  /** 用了哪个模型(草案条上小字写出来)。 */
  model?: string
}

/** 剥掉文本里的 URL —— 同 main/task-autotag.ts 的 `stripUrls`(那份是这份的原件,理由见那儿)。 */
export function stripUrls(s: string): string {
  return s
    .replace(/!?\[([^\]]*)\]\(https?:\/\/[^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s*·\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export const WD = '日一二三四五六'

/** 本地日期 → `YYYY-MM-DD`。 */
export function ymd(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** `YYYY-MM-DD` → 本地 0 点 ms;读不懂 NaN。 */
export function parseYmd(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return NaN
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return d.getTime()
}

/** 一条候选在喂给模型时的样子 —— **白名单**,别往里加字段之前先想想 sourceInfo 那条。 */
export interface PlanTaskIn {
  /** 短别名 t1/t2…(不发真 id:省 token,也让模型没法"编"出一个像样的 id)。 */
  key: string
  title: string
  priority: string
  effort: string
  deadline?: string
  project?: string
}

export interface PlanDayIn {
  date: string
  weekday: string
  meetings: string
  /** 扣掉会议和 📌 固定之后还能排多少(分钟)。 */
  freeMin: number
  fixed: string[]
}

/**
 * 排期提示词里**用户能改**的那一段:`## 规则` 标题下面的正文(设置 › 待办 › AI 排期规则)。
 *
 * 只开放这一段,别的都写死在 `planPrompt` 里:
 *  - 开头那句「只排先后和哪一天,不排钟点」是任务的定义,和输出形状绑在一起(JSON 里没有钟点);
 *  - 每天的情况 / 要排的待办 / 补充要求是程序填的数据;
 *  - 末尾的 JSON 形状是 `validatePlan` 读的契约,改了就读不回来。
 * `## 规则` 这行标题也留在代码里:用户的文字总落在一个标题底下,不会和上面「补充要求」的原话粘成一段。
 *
 * 没改过 = 用这份默认;**等于默认的不落盘**(task-sched.ts 的 `normalizePlanRules`),
 * 以后这里改了默认,没自定义过的人自动跟上。
 */
export const DEFAULT_PLAN_RULES = [
  '1. 截止近的、A 级的、需要整块时间的往前排;同一项目的尽量放在一起。',
  '2. 一天里排的总量不要超过当天的 freeMin。实在放不下的留在 leftover 里并说明原因,不要硬塞。',
  '3. 只有当没有哪一天放得下整块时才让它跨天(spans 里写跨几天);能放进一天的不要跨。跨 N 天的事每天固定占 effortMin/N,所以跨的那几天每天都要放得下这一份。',
  '4. 补充要求里如果说某天某段时间不排活(比如"周四下午留给复盘"),把那段估成分钟写进 reserve,并在排的时候避开。',
  '5. 每一条都给一句不超过 30 字的中文理由。'
].join('\n')

/** 自定义规则的长度上限(字符)。 */
export const MAX_PLAN_RULES = 8000

/**
 * 组装喂给模型的那段文字。`aliases` 是 key → 真 id 的表,`validatePlan` 用它把输出翻回来。
 * `rules` 是 `## 规则` 下的正文;空 / 全空白 = `DEFAULT_PLAN_RULES`。
 */
export function planPrompt(opts: { days: PlanDayIn[]; tasks: PlanTaskIn[]; note: string; today: string; rules?: string }): string {
  const { days, tasks, note, today } = opts
  const rules = opts.rules?.trim() ? opts.rules.trim().slice(0, MAX_PLAN_RULES) : DEFAULT_PLAN_RULES
  return [
    '你在帮一位工程师把待办排进接下来几个工作日。只排先后和哪一天,不排钟点。',
    `今天是 ${today}。`,
    '',
    '## 每天的情况(freeMin = 扣掉会议和已固定事项之后还能排的分钟数)',
    JSON.stringify(days),
    '',
    '## 要排的待办(effort 没写的按 1h 估;priority A 最急,没标按 B)',
    JSON.stringify(tasks),
    '',
    '## 补充要求(用户原话,可能为空)',
    note.trim() || '(无)',
    '',
    '## 规则',
    rules,
    '',
    '只输出一个 JSON 对象,不要任何别的文字,形状:',
    '{"days":[{"date":"YYYY-MM-DD","order":["t1","t2"]}],"spans":{"t3":2},"why":{"t1":"理由"},' +
      '"reserve":[{"date":"YYYY-MM-DD","minutes":120}],"reserveWhy":"一句话","leftover":[{"key":"t9","why":"原因"}]}'
  ].join('\n')
}

/** 一条候选 → 喂给模型的样子。项目名由调用方给(它知道哪些标签是项目)。 */
export function planTaskIn(t: OrgTask, key: string, project: string | undefined): PlanTaskIn {
  const o: PlanTaskIn = {
    key,
    title: stripUrls(t.title).slice(0, 120),
    priority: t.priority ?? '-',
    effort: t.effortMin ? fmtEffort(t.effortMin) : '-'
  }
  if (t.deadline) {
    const ms = Date.parse(t.deadline)
    if (Number.isFinite(ms)) o.deadline = ymd(ms)
  }
  if (project) o.project = project
  return o
}

/** 从模型的回答里抠出那个 JSON 对象(它常常前后带一句话、或者包在 ```json 里)。 */
export function extractJson(raw: string): unknown {
  const a = raw.indexOf('{')
  const b = raw.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try {
    return JSON.parse(raw.slice(a, b + 1))
  } catch {
    return null
  }
}

/**
 * 模型输出 → 草案。确定性,不信任模型的任何一个数(见文件头 ②)。
 *
 * @param keys   别名 → 真 id(只含**候选**,不含 📌)
 * @param fixed  📌 固定的那几条在期间里的位置(原样放进草案,标 fixed)
 * @param free   每天可排(扣会议和 📌 之后),钳留出用
 */
export function validatePlan(
  raw: unknown,
  ctx: { days: string[]; keys: ReadonlyMap<string, string>; fixed: readonly PlanItem[]; free: readonly number[] }
): Omit<PlanDraft, 'ok' | 'model'> {
  const { days, keys, fixed, free } = ctx
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const items: PlanItem[] = fixed.map((f) => ({ ...f, fixed: true }))
  const seen = new Set<string>()
  const str = (v: unknown, n: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined)
  const whyMap = (o['why'] && typeof o['why'] === 'object' ? o['why'] : {}) as Record<string, unknown>
  const spanMap = (o['spans'] && typeof o['spans'] === 'object' ? o['spans'] : {}) as Record<string, unknown>
  if (Array.isArray(o['days'])) {
    for (const d of o['days']) {
      if (!d || typeof d !== 'object') continue
      const day = days.indexOf(String((d as Record<string, unknown>)['date'] ?? ''))
      const order = (d as Record<string, unknown>)['order']
      if (day < 0 || !Array.isArray(order)) continue
      let rank = 0
      for (const k of order) {
        const id = typeof k === 'string' ? keys.get(k) : undefined
        if (!id || seen.has(id)) continue
        seen.add(id)
        const sp = Number(spanMap[k as string])
        const span = Number.isFinite(sp) ? Math.max(1, Math.min(Math.round(sp), days.length - day)) : 1
        const it: PlanItem = { id, day, span, rank: rank++ }
        const why = str(whyMap[k as string], 80)
        if (why) it.why = why
        items.push(it)
      }
    }
  }
  const leftWhy = new Map<string, string>()
  if (Array.isArray(o['leftover'])) {
    for (const l of o['leftover']) {
      if (!l || typeof l !== 'object') continue
      const r = l as Record<string, unknown>
      const id = typeof r['key'] === 'string' ? keys.get(r['key']) : undefined
      const why = str(r['why'], 80)
      if (id && why) leftWhy.set(id, why)
    }
  }
  // 模型漏掉的、明说放不下的,都回待排 —— 不能让一条待办在草案里"消失"。
  let poolRank = 0
  for (const [k, id] of keys) {
    if (seen.has(id)) continue
    seen.add(id)
    items.push({ id, day: -1, span: 1, rank: poolRank++, why: leftWhy.get(id) ?? str(whyMap[k], 80) ?? '模型没有给它排位置' })
  }
  const reserve: Record<number, number> = {}
  if (Array.isArray(o['reserve'])) {
    for (const r of o['reserve']) {
      if (!r || typeof r !== 'object') continue
      const day = days.indexOf(String((r as Record<string, unknown>)['date'] ?? ''))
      const min = Number((r as Record<string, unknown>)['minutes'])
      if (day < 0 || !Number.isFinite(min) || min <= 0) continue
      const cap = Math.max(0, free[day] ?? 0)
      reserve[day] = Math.min(cap, Math.round((reserve[day] ?? 0) + min))
    }
  }
  const out: Omit<PlanDraft, 'ok' | 'model'> = { days, items, reserve }
  const rw = str(o['reserveWhy'], 120)
  if (rw && Object.keys(reserve).length) out.reserveWhy = rw
  return out
}
