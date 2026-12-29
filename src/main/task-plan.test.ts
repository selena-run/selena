// AI 排期主进程那一跳:钉的是**模型真正拿到的输入**,不是中间的纯函数 —— 中间每一步各自都对、
// 拼起来模型拿到的可排时长却和看板列头不是一个数,这种错只有在这一层看得见。
//
// 2026-11-09 用户截图:周二三条带钟点的待办(10:00 / 10:30 / 11:20)设了 15m / 1h / 4h,看板列头
// 「活 0m」。修的是 shared/task-capacity 的 dayLoads,但 planDraft 喂给它的是 partition 出来的
// `fixed`(只有日期的),这一跳不跟着改的话,看板说剩 1h55m、模型拿到 7h10m。

import { describe, expect, it, vi } from 'vitest'
import type { OrgTask } from '../shared/tasks'

const tue = (h: number, mi = 0): string => new Date(2026, 10, 10, h, mi).toISOString()

function task(id: string, p: Partial<OrgTask> = {}): OrgTask {
  return { id, title: id, state: 'TODO', tags: [], recurrence: null, createdAt: tue(0), source: { kind: 'manual' }, ...p } as OrgTask
}

const TASKS: OrgTask[] = [
  // 钉住的不当候选(§7),但占着当天的空、要列给模型看。
  task('a', { title: '巡检(早)', scheduled: tue(10), effortMin: 15, pinned: true }),
  task('b', { title: '走财务流程 https://x.feishu.cn/a?disposable_login_token=SECRET', scheduled: tue(10, 30), effortMin: 60 }),
  task('c', { title: '排查阿里云服务启动依赖问题', scheduled: tue(11, 20), effortMin: 240 }),
  task('m', { title: '周会', scheduled: tue(14), scheduledEnd: tue(14, 50) }),
  // 取消了的会不吃容量 —— 和看板列头同一条 blockCounts。
  task('mx', { title: '取消的会', state: 'CANCELLED', scheduled: tue(15), scheduledEnd: tue(16) }),
  task('done', { state: 'DONE', scheduled: tue(9), effortMin: 120 }),
  // 上次应用排期留下的理由(OrgTask.planNote)是模型输出,不许回喂给模型 —— 候选和 📌 各放一条。
  task('q', { title: '要排的那条', effortMin: 60, planNote: { why: '旧理由WHYMARK_Q', at: tue(0), day: '2026-11-10' } })
]
TASKS[0] = { ...(TASKS[0] as OrgTask), planNote: { why: '旧理由WHYMARK_A', at: tue(0), day: '2026-11-10' } }

const prompts: string[] = []
let planRules: string | undefined
vi.mock('./tasks', () => ({ getSnapshot: () => ({ tasks: TASKS, workflow: { active: ['TODO'], done: ['DONE', 'CANCELLED'] } }) }))
vi.mock('./task-sched-prefs', () => ({
  getSchedPrefs: () => ({ projects: [], byTitle: {}, workSpans: [{ start: 540, end: 1020 }], pcolEm: 7.2, planRules })
}))
vi.mock('./model-config', () => ({ modelFor: () => undefined, modelUnconfiguredWarning: () => null }))
vi.mock('./ask-once', () => ({
  askOnce: async (_slot: string, prompt: string) => {
    prompts.push(prompt)
    return '{"days":[],"leftover":[]}'
  }
}))

function daysIn(prompt: string): Array<{ date: string; freeMin: number; fixed: string[] }> {
  const lines = prompt.split('\n')
  const at = lines.findIndex((l) => l.startsWith('## 每天的情况'))
  return JSON.parse(lines[at + 1] as string)
}

describe('planDraft 交给模型的每天可排', () => {
  it('带钟点的预估要扣、取消的会不扣、做完的不扣、候选自己不扣', async () => {
    const { planDraft } = await import('./task-plan')
    prompts.length = 0
    await planDraft({ days: ['2026-11-10'], includePool: true, includeOverdue: false }, new Date(2026, 10, 9, 9).getTime())
    expect(prompts).toHaveLength(1)
    const [day] = daysIn(prompts[0] as string)
    // 480 − 会 50 − 活(15 + 60 + 240)= 115。修之前是 430(带钟点的整条跳过)/ 370(再把取消的会算上)。
    expect(day?.freeMin).toBe(115)
    // 钉在那天的几条要让模型看见(否则它只看到一个莫名其妙的小 freeMin);标题照样剥 URL。
    // 未钉住的(b / c)在期间里、没勾「也可以挪」→ 📌 固定;钉住的(a)排在后面。都带钟点。
    expect(day?.fixed).toEqual(['10:30 走财务流程(1h)', '11:20 排查阿里云服务启动依赖问题(4h)', '10:00 巡检(早)(15m)'])
    expect(prompts[0]).not.toContain('disposable_login_token')
    expect(prompts[0]).not.toContain('SECRET')
    expect(prompts[0]).not.toContain('WHYMARK')
  })
})

describe('planDraft 用设置里的排期规则', () => {
  const req = { days: ['2026-11-10'], includePool: true, includeOverdue: false }
  const now = new Date(2026, 10, 9, 9).getTime()

  it('没自定义 → 默认规则', async () => {
    const { planDraft } = await import('./task-plan')
    const { DEFAULT_PLAN_RULES } = await import('../shared/task-plan')
    planRules = undefined
    prompts.length = 0
    await planDraft(req, now)
    expect(prompts[0]).toContain(`## 规则\n${DEFAULT_PLAN_RULES}\n\n只输出一个 JSON 对象`)
  })

  it('自定义了 → 原样进 ## 规则,默认那几条不再出现', async () => {
    const { planDraft } = await import('./task-plan')
    planRules = '1. 周五不排写代码的活。'
    prompts.length = 0
    await planDraft(req, now)
    expect(prompts[0]).toContain('## 规则\n1. 周五不排写代码的活。\n\n只输出一个 JSON 对象')
    expect(prompts[0]).not.toContain('同一项目的尽量放在一起')
    planRules = undefined
  })
})
