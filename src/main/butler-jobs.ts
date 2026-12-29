// ─────────────────────────────────────────────────────────────────────────────
// 秘书的后台任务(job)注册表 + 样板任务 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 每个功能都是一个实现统一接口的 job:调度器只管遍历注册表、判 due、跑 run。新增任务 =
// 实现接口 + push 进 JOBS + 在设置页会自动出现开关。插件的周期任务走下面的 `setExternalJobs`。

import type { JobState, JobView } from '../shared/butler'
import { BUTLER_TICK_MIN, JOB_MEMORY_INDEX, JOB_LOCAL_IDLE, JOB_RULES, LOCAL_IDLE_POLL_MIN, MEMORY_INDEX_INTERVAL_MIN } from '../shared/butler'
import { getJobState, markJobRan } from './butler'
import { pollLocalIdle } from './butler-attention'
import { runRules } from './butler-rules'
import { indexBacklog, indexRecent, pruneIndex } from './episodic'

/** 一个后台任务。`due` 判断此刻是否该跑(读持久化状态实现"每天一次+补跑");`run` 执行。 */
export interface ButlerJob {
  id: string
  name: string
  description: string
  due: (now: Date, state: JobState) => boolean
  run: (now: Date) => Promise<void>
}

/** 本地 YYYY-MM-DD(主进程时钟)—— 每日任务的去重键。 */
function dateKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/**
 * 每 `everyMin` 分钟一格的"周期键":`YYYY-MM-DD#<第几格>`。
 *
 * 与每日任务同一套机制(lastRunKey 去重 + 开机补跑),只是格子更细 —— 所以 app 关了两小时
 * 再打开,第一跳就会补跑一次,而不是傻等到下一格。
 */
export function slotKey(now: Date, everyMin: number): string {
  const minutes = now.getHours() * 60 + now.getMinutes()
  return `${dateKey(now)}#${Math.floor(minutes / Math.max(1, everyMin))}`
}

/** 失败键的前缀 —— 让 due 一眼认出"上一次是失败",而不是把它误当成某个槽已经跑过。 */
const RETRY_PREFIX = 'retry:'

/**
 * 扫「有活放着没管」。
 *
 * ⚠️ 阈值挂在这条 job 自己下面(`jobOption`)—— 开关在这儿、时长在别处,读者得自己把两处对起来
 * (这条纪律是 2026-07-29 用户提的:后台任务的参数要挂在任务自己下面)。
 */
const localIdle: ButlerJob = {
  id: JOB_LOCAL_IDLE,
  name: '盯本地放着没管的活',
  description:
    `每 ${LOCAL_IDLE_POLL_MIN} 分钟扫一遍你的项目:有没有改了一半一直没提交的、或者提交了一直没推的。` +
    '放过下面这个时长才提 —— 你正在看的那个项目一律不提(在里面改东西时"未提交"是正常状态)。' +
    '这一类**不会把面板推开**,只安静地列在「需要你关注」里。',
  due(now, state) {
    return state.lastRunKey !== slotKey(now, LOCAL_IDLE_POLL_MIN)
  },
  async run(now) {
    markJobRan(JOB_LOCAL_IDLE, slotKey(now, LOCAL_IDLE_POLL_MIN))
    await pollLocalIdle()
  }
}

const memoryIndex: ButlerJob = {
  id: JOB_MEMORY_INDEX,
  name: '整理对话历史(供她回忆)',
  description:
    `每 ${MEMORY_INDEX_INTERVAL_MIN} 分钟把新产生的对话并进本机的历史索引,她就能回答这事我以前是怎么处理的。` +
    `一次并不完(刚开启、或索引规则升级要逐段重做)时每 ${BUTLER_TICK_MIN} 分钟接着补,补完回到 ${MEMORY_INDEX_INTERVAL_MIN} 分钟一次。` +
    '全在本机、不联网、不上传;关掉只是让她查不到历史,已有的索引不会被删。',
  due(now, state) {
    // 有积压就每一跳都接着补(见 indexBacklog):一跳只啃得动几十段,半小时一跳的话,
    // 分词升级后几千段会话的灰度重做要拖好几天,这期间单字查询对没轮到的会话仍查不全。
    return state.lastRunKey !== slotKey(now, MEMORY_INDEX_INTERVAL_MIN) || indexBacklog() > 0
  },
  async run(now) {
    markJobRan(JOB_MEMORY_INDEX, slotKey(now, MEMORY_INDEX_INTERVAL_MIN))
    // 纯本机、只读 JSONL —— 不联网也不烧 token。有墙钟预算并会让出事件循环(见 episodic.ts
    // 的 RUN_BUDGET_MS:第一版同步跑了 53 秒,主进程被独占 = 界面卡死),所以不需要单飞或超时。
    await indexRecent()
    // 清理紧跟在索引后面,不单开一条 job:两件事共用同一把「正在写索引」的锁,分成两条
    // 定时任务只会让它们互相撞掉,表现是"清理好像偶尔不跑"。它也有自己的墙钟预算。
    await pruneIndex()
  }
}

/**
 * 按用户立的常驻规矩盯着(见 shared/rules.ts)。
 *
 * ⚠️ **`due` 恒真** —— 规矩是分钟级的("连续 5 分钟没在计时"),没有比 tick 更粗的周期键可用。
 * 每跳都判的代价由 `runRules` 自己早返回来兜:**零规矩时一次快照都不读**(那是绝大多数用户在
 * 绝大多数时间里的状态)。这与本文件那句「配没配/开没开由 poll*() 自己早返回」是同一条纪律。
 *
 * ⚠️ **刻意不 markJobRan** —— 它每次都 persist() + emitChange(),每分钟给所有窗口和已连手机
 * 广播一份含 200 条 proposals 的完整快照。这条 job 一分钟一跳,那就是纯噪音;而且"它有没有在
 * 工作"这个问题的答案不在 lastRunAt 上,在**每条规矩自己的 fires / lastFiredAt** 上(设置页
 * 逐条摊开显示)。代价是那一行的「上次运行」永远是空的 —— 所以 description 里明说了节拍。
 */
const rules: ButlerJob = {
  id: JOB_RULES,
  name: '按你立的规矩盯着',
  // ⚠️ 两条排版纪律:
  //  ① **以「每 N 分钟…」开头** —— 上面几条 job 全是这个句式,读者扫一眼那行就该看到节拍。
  //     早一版把「每分钟看一眼」埋在第二句中间,用户 2026-08-06 的反馈就是"看不出多久检查一次"。
  //     数从 BUTLER_TICK_MIN 插值:这条 job 的 due 恒真,它的节拍**就是**调度器的节拍,
  //     硬编码一个 1 在这儿等于复述一个自己引用不到的数,调度器改了它就开始骗人。
  //  ② 这段是**纯文本**渲染的(设置页那行不过 markdown)—— 别在里头写 `**加粗**`,星号会原样
  //     露在界面上。仓里几条老 description 里有这种残留,新写的别跟着学。
  description:
    `每 ${BUTLER_TICK_MIN} 分钟看一眼你(或助理)立下的常驻规矩:到点的、或者"某个情况连续多久"的,` +
    '到了她就提醒你/去办。规矩逐条列在下面、可以单独开关。' +
    '只在 Selena 开着时判 —— 错过的到点型规矩下次打开会补一次(错过超过 2 小时就作罢)。',
  due: () => true,
  async run(now) {
    runRules(now)
  }
}

// ── 外来的周期任务(插件 `ctx.jobs.register`)──────────────────────────────────

/**
 * 只靠声明节拍就能跑的一条任务。插件交不来 `due` 函数(它在另一个进程里,每分钟问一次太贵),所以节拍收成
 * 两种声明式写法,去重 / 补跑 / 失败重试照核心那几条 job 的同一套键做:
 *   · `everyMin`:同 localIdle 那几条,`slotKey(now, everyMin)` 去重;
 *   · `dailyAt`:当天过了那个钟点、今天还没跑过就跑;
 *   · `retryMin`:失败记 `retry:` 键,退避这么久再试(**成功才占这一周期** —— 每天第一次最容易失败,
 *     隔夜令牌 / 刚开机网络没就绪,失败就占掉整格会正好锁死到早会之后);不给 = 失败也占这一周期。
 */
export interface PeriodicJobSpec {
  id: string
  name: string
  description: string
  everyMin?: number
  dailyAt?: { hour: number; min: number }
  retryMin?: number
  /** 设置页那一行标的来源(插件名)。 */
  source: string
  run: () => Promise<void>
}

/** 这个周期的成功键。纯函数,单测直接驱动。 */
export function periodKey(spec: Pick<PeriodicJobSpec, 'everyMin'>, now: Date): string {
  return spec.everyMin !== undefined ? slotKey(now, spec.everyMin) : dateKey(now)
}

/** 这一跳该不该跑。纯函数。 */
export function periodicDue(spec: Pick<PeriodicJobSpec, 'everyMin' | 'dailyAt' | 'retryMin'>, now: Date, lastRunKey: string | undefined): boolean {
  if (spec.dailyAt) {
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), spec.dailyAt.hour, spec.dailyAt.min, 0, 0)
    if (now.getTime() < at.getTime()) return false
  }
  if (!lastRunKey) return true
  if (lastRunKey === periodKey(spec, now)) return false
  if (spec.retryMin !== undefined && lastRunKey.startsWith(RETRY_PREFIX)) return lastRunKey !== `${RETRY_PREFIX}${slotKey(now, spec.retryMin)}`
  return true
}

export function periodicJob(spec: PeriodicJobSpec): ButlerJob & { source: string } {
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    source: spec.source,
    due: (now, state) => periodicDue(spec, now, state.lastRunKey),
    async run(now) {
      let ok = false
      try {
        await spec.run()
        ok = true
      } finally {
        // 跑完才记(成功占这一周期;失败按 retryMin 记退避键,没写 retryMin 也占这一周期 —— 否则每分钟重试一次)。
        markJobRan(spec.id, ok || spec.retryMin === undefined ? periodKey(spec, now) : `${RETRY_PREFIX}${slotKey(now, spec.retryMin)}`)
      }
    }
  }
}

/** owner(插件 id)→ 它的那几条。按 owner 整份替换。 */
const external = new Map<string, Array<ButlerJob & { source: string }>>()

export function setExternalJobs(owner: string, specs: PeriodicJobSpec[]): void {
  if (specs.length) external.set(owner, specs.map(periodicJob))
  else external.delete(owner)
}

// ── 注册表 ─────────────────────────────────────────────────────────────────────

const JOBS: ButlerJob[] = [localIdle, memoryIndex, rules]

export function listJobs(): ButlerJob[] {
  return [...JOBS, ...[...external.values()].flat()]
}

/** 注册表 + 持久化开关,合成给设置页/hub 用的视图。 */
export function listJobViews(): JobView[] {
  return listJobs().map((j) => {
    const st = getJobState(j.id)
    const source = (j as { source?: string }).source
    return { id: j.id, name: j.name, description: j.description, enabled: st.enabled, lastRunAt: st.lastRunAt, ...(source ? { source } : {}) }
  })
}
