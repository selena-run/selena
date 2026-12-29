// ─────────────────────────────────────────────────────────────────────────────
// 待办的语义自动标签 —— MAIN PROCESS ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// 秘书按语义猜标签,写进 `autoTags`(**不是** `tags`,理由见 shared/tasks.ts 那几个字段的注释)。
// 方案与实测数据:设计文档。
//
// 这里的每一条取舍都有 `e2e/labs/_task-autotag-bench.mjs` 在真语料(用户 mac 上 95 条待办,
// 92 条是外部日历同步的会议)上量出来的数撑着 —— 不是拍脑袋:
//
//   * **必须剥 URL**(§3.5):会议链接里带 `disposable_login_token=<base64>`,那是**登录票据**。
//   * **必须禁来源词**(§3.3):自由档 51/97 的产出是 `会议安排`/`会议日程`/`日程会议`,
//     而 92/93 条本来就带 `#会议` —— 打了等于没打。
//   * **指纹只认 `title`+`notes`**(§3.4):带上 `room` 会让同一个周会换间会议室就裂成新指纹,
//     重判一次拿到不同标签,用户看到的是列表里三条同名会议标签各不相同。
//   * **一条一调,不批量**:bench 量的就是逐条,改成一次调用判一批会让那些数全部作废。
//     指纹去重已经省掉 53% 的调用(95→45),够了。
//
// 失败一律"不打标签"(fail-closed,同 classify.ts):猜错的标签比没有标签坏。

import type { OrgTask } from '../shared/tasks'
// `suggestTags` 住在 shared:详情面板那排「+词」按钮要和这里喂给模型的**是同一张词表**
// (见那边的注释 —— 以前它喂的是会话的 `presetTags`)。口径分两处写,迟早对不上。
import { isTrashedTask, suggestTags } from '../shared/tasks'
import { classifySession } from './classify'
import { stripUrls } from '../shared/task-plan'
import { taskAutoTagEnabled } from './store'
import { getSnapshot, onTasksChanged, updateTask } from './tasks'

/**
 * 禁止产出的「来源词」—— 和 renderer 的 `PROVENANCE_TAGS` 同源,多一个 `日程`
 * (实测模型最爱造的就是 `会议日程` / `日程会议`)。
 *
 * ⚠️ 匹配是**包含**不是相等(见 classify.ts `parseTags`):废词恰恰是模型把来源词拼进短语
 * 造出来的(`会议`+`安排`),精确匹配一个都拦不住。
 */
export const AUTOTAG_FORBID: readonly string[] = ['会议', '日程', '飞书', '日历', '秘书', '管家']

/**
 * 「你是一个__」那几句。默认值是给会话写的,待办要换一套,否则它会对着一条待办自称"会话分类器"。
 *
 * `slot: 'tasktag'` 是 2026-09-19 单开的 —— 在那之前这条链路搭在 `classify`(会话那一格)上,
 * 于是设置页里没有任何一行对应"待办打标签用哪个模型",而改会话那一格的人会顺手改掉待办。
 */
const TASK_OPTS = {
  role: '待办分类器',
  subject: '一条待办事项',
  summarand: '这条待办',
  label: '待办',
  slot: 'tasktag'
} as const

/** 一趟最多判几个**指纹**(不是条数 —— 去重之后一个指纹可能对应十几条)。 */
export const MAX_PER_SWEEP = 12
/** 同时在飞的调用数。12s 超时 × 3 并发,一趟最坏 48s。 */
const CONCURRENCY = 3
/** 清单变了之后等多久再判 —— 同步一次会连着改几十条,不攒一攒就是几十趟空转。 */
export const SWEEP_DEBOUNCE_MS = 8_000
/**
 * 剥掉文本里的 URL。
 *
 * ⚠️ 这**不是**在省 token:实测用户的会议链接里带 `disposable_login_token=<base64>`,
 * 那是**登录票据**,原样喂给分类器等于把它发出去。对分类而言 URL 本来也没有语义价值,
 * 所以整条去掉、只留文字(有些会议说明里是真有信息的,比如
 * "1、mongodb为什么没采用和redis一样的业务双写机制")。
 */
//
// 2026-11-09 实现搬到了 shared/task-plan.ts(AI 排期要在同一份规则下剥同一种票据,两份拷贝迟早
// 漂开)。这里留一个转出口,既有调用点和 task-autotag.test.ts 不用改。
export { stripUrls }

/**
 * 判过没有的指纹 —— **只认 `title` + `notes`**。
 *
 * ⚠️ 不能带 `room` / `sourceInfo`:同一个周会换一间会议室(`匹克球(8)` → `紫藤厅(10)`)
 * 就成了新指纹,重判一次拿到**不同的标签**,而用户看到的是列表里三条「Q3 攻关项目站会」
 * 标签各不相同。实测现场就是去重报告里的 `Q3 攻关项目站会×8 / ×3 / ×2`。
 *
 * 也**不能**拿 `taskText()` 当指纹:那里带了"出现几次",而次数又由指纹算出来,会绕回去。
 */
export function taskFingerprint(t: Pick<OrgTask, 'title' | 'notes'>): string {
  return `${t.title}\n${t.notes ?? ''}`.trim()
}

/**
 * 一条待办 → 喂给模型的正文。
 *
 * 刻意**不给 `scheduled`**:具体日期是一次性细节,给了只会诱导模型把日期写进标签。
 *
 * `repeat` = 同名日程在库里出现几次。⚠️ 这个数**只能这么推** —— 日历同步来的会议
 * `recurrence` 恒为 `null`(日历同步的约定:「每周三的周会每次都是一条独立待办」),
 * 字段里根本没有"这是周会"这个事实。
 *
 * ⚠️ 别指望它能救「早会」那种两个字、没备注的条目:实测给了重复信号,`早会` 照样
 * 三趟里三趟空手(我一度以为修好了,那是单趟结果,重跑不复现)。它治的是"周期性 vs 一次性"
 * 这个区分,不是"信息量不够"。
 */
export function taskText(t: OrgTask, repeat = 1): string {
  const lines = [`标题:${t.title}`]
  if (t.notes) lines.push(`备注:${stripUrls(t.notes)}`)
  const info = t.sourceInfo ? stripUrls(t.sourceInfo) : ''
  if (info) lines.push(`来源说明:${info}`)
  if (t.room) lines.push(`会议室:${t.room}`)
  lines.push(`来源:${t.source?.kind ?? 'manual'}`)
  lines.push(
    repeat >= 3
      ? `重复:同名日程出现 ${repeat} 次 —— 周期性例会`
      : repeat === 2
        ? '重复:同名日程出现 2 次'
        : '重复:只出现一次 —— 一次性'
  )
  return lines.join('\n')
}

/** 一个待判的指纹:判一次,结果写给共享这个指纹的**每一条**。 */
export interface AutoTagGroup {
  fingerprint: string
  /** 代表条(喂给模型的就是它)。 */
  sample: OrgTask
  /** 共享这个指纹的全部待办 id。 */
  ids: string[]
  /** 出现次数 = `ids.length`,喂给 `taskText` 当"是不是例会"的信号。 */
  repeat: number
}

/**
 * 还需要判的那些(已经按指纹归了组)。
 *
 * 判据是"这条从来没被判过、也没被人碰过":
 *  * 有 `autoTags` → 判过了,还挂在那儿等裁决;
 *  * 有 `userTags` → 人自己打过了,别再去添乱;
 *  * 有 `autoTagsRejected` → 判过、而且人把结果全否了。**必须算进来** —— 少了这一条,
 *    "人否掉了全部建议"和"从没判过"在数据上长得一模一样,下一趟又给他贴回去。
 *    也正因为它在这儿,被否掉的词不用再进 `forbid`:那一组根本不会回到待判队列。
 *    (哪天加了"换一批建议"那种手动重判,才需要把否掉的词当 forbid 传下去。)
 *
 * ⚠️ 只看未完成的:给已经办掉的会议补标签纯属白烧 token,而 92/93 条是会议、历史会越堆越多。
 */
export function pendingGroups(tasks: readonly OrgTask[], activeStates: readonly string[]): AutoTagGroup[] {
  const active = new Set(activeStates)
  const byFp = new Map<string, AutoTagGroup>()
  for (const t of tasks) {
    const fp = taskFingerprint(t)
    if (!fp) continue
    let g = byFp.get(fp)
    if (!g) {
      g = { fingerprint: fp, sample: t, ids: [], repeat: 0 }
      byFp.set(fp, g)
    } else if (isTrashedTask(g.sample) && !isTrashedTask(t)) {
      // 回收站里的不当样本(B4):整组都在回收站就不该花这一次真调用(见下面的 filter)。
      // 但它**照样留在 ids 里**跟着写 —— 恢复回来时指纹已算"判过",不跟着写就永远光着。
      g.sample = t
    }
    g.ids.push(t.id)
    g.repeat++
  }
  // ⚠️ 判没判过是**按整组**看的:同名的十几条里只要有一条已经带上标签了,这个指纹就算判过 ——
  // 否则新同步进来的下一场「早会」会让整组重判一次,而重判必然拿到不同的词(逐条一致性只有 64%),
  // 结果就是同名待办的标签又开始各不相同,正是指纹缓存要防的那件事。
  const judged = new Set<string>()
  for (const t of tasks) {
    if ((t.autoTags?.length ?? 0) > 0 || (t.userTags?.length ?? 0) > 0 || (t.autoTagsRejected?.length ?? 0) > 0) {
      judged.add(taskFingerprint(t))
    }
  }
  return [...byFp.values()].filter((g) => !judged.has(g.fingerprint) && !isTrashedTask(g.sample) && active.has(g.sample.state))
}

/** 限并发地跑一批 —— 别把十几条一次全轰出去(每条都是一次真调用)。 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const k = i++
        out[k] = await fn(items[k]!)
      }
    })
  )
  return out
}

export interface SweepDeps {
  snapshot?: () => { tasks: OrgTask[]; workflow: { active: string[] } }
  classify?: typeof classifySession
  patch?: (id: string, autoTags: string[]) => unknown
}

/**
 * 判一趟。返回**真正写下去的条数**(0 = 没什么可判的 / 模型一个词都没给)。
 *
 * 从不抛:这是个后台旁支,它坏掉不该影响待办本身的任何一次读写。
 *
 * ⚠️ 设置里那个开关**不在这儿判**,在下面的 `sweepSoon()`(自动触发的那条路)。理由有两条:
 * 一是这个函数是"判一批"的纯逻辑,把它和 electron 的 `app.getPath` 绑一起会让它没法单测;
 * 二是往后要加的手动「重判一次」是用户当场点的,本来就该绕过"要不要自动判"这个开关。
 */
export async function sweepAutoTags(deps: SweepDeps = {}): Promise<number> {
  const snap = (deps.snapshot ?? getSnapshot)()
  const classify = deps.classify ?? classifySession
  const patch = deps.patch ?? ((id: string, autoTags: string[]) => updateTask(id, { autoTags }))

  const groups = pendingGroups(snap.tasks, snap.workflow.active).slice(0, MAX_PER_SWEEP)
  if (groups.length === 0) return 0
  const suggest = suggestTags(snap.tasks)

  const results = await mapLimit(groups, CONCURRENCY, async (g) => {
    // `presetTags` 传空数组 = 不要硬闸。设置页那张清单是照**会话**写的
    // (`["笔记","待办","技术问答","运维排查","文件整理"]`),对一池子工作会议只会硬凑出废词
    // 或者全空 —— 所以这条链路刻意不读它(plan §5.5)。
    // 一条判崩了就只让这一条没标签 —— 不能让它连坐掉同一趟里其它已经判出来的结果
    // (`mapLimit` 底下是 `Promise.all`,不在这儿兜住的话一个 reject 会把整趟带走)。
    const tags = await classify(taskText(g.sample, g.repeat), [], {
      ...TASK_OPTS,
      forbid: [...AUTOTAG_FORBID],
      suggest
    }).catch(() => [] as string[])
    return { g, tags }
  })

  let written = 0
  for (const { g, tags } of results) {
    if (tags.length === 0) continue // fail-closed:没给就是没给,别写个空数组占位
    // 同一个指纹下的每一条都写**同一份**标签 —— 用户看到的三条「Q3 攻关项目站会」必须一样。
    for (const id of g.ids) if (patch(id, tags)) written++
  }
  return written
}

// ── 触发 ──────────────────────────────────────────────────────────────────────

let timer: NodeJS.Timeout | null = null
let unsubscribe: (() => void) | null = null
let running = false

/**
 * 攒一攒再判。
 *
 * ⚠️ **不能在写操作里同步等**:一次调用 12s 超时,而 `importTasks` 一跳同步能改几十条 ——
 * 同步等就是让日历同步挂住几分钟。所以是"清单变了 → 记一笔 → 安静几秒 → 判一趟"。
 */
function sweepSoon(): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    // 开关**每趟现读**(不是在 `startAutoTagging()` 里判一次):订阅照旧挂着,用户在设置里
    // 关掉/打开,下一次清单变动就按新口径走,不用重启。关着的时候连快照都不取。
    if (!taskAutoTagEnabled()) return
    // 上一趟还没跑完就别叠 —— 同步那几十条会连着敲很多次,叠起来就是同一批指纹被判 N 遍。
    if (running) {
      sweepSoon()
      return
    }
    running = true
    void sweepAutoTags()
      .catch(() => 0)
      .finally(() => {
        running = false
      })
  }, SWEEP_DEBOUNCE_MS)
}

/**
 * 起订阅。和 `startAttentionWatch` 同一条路子:低层 `tasks.ts` 发布、这里订阅,
 * 方向单向所以不成环。
 *
 * 触发点不用逐个去接 `addTask` / `importTasks` / 秘书的 `add_task` —— 它们**全都**会走到
 * `onTasksChanged`,一个订阅就覆盖到位,而且今后新加的写入点自动被覆盖,不靠"记得改"这种纪律。
 *
 * ⚠️ **无条件起**,不看设置里那个开关 —— 开关在 `sweepSoon()` 的定时器里现读
 * (`taskAutoTagEnabled()`)。在这儿判的话,关着启动 = 订阅根本没挂,之后再打开就要重启才活。
 */
export function startAutoTagging(): void {
  if (unsubscribe) return
  unsubscribe = onTasksChanged(sweepSoon)
  sweepSoon() // 冷启动补一趟历史(每趟限量,不会一口气把整库判完)
}

export function stopAutoTagging(): void {
  if (timer) clearTimeout(timer)
  timer = null
  unsubscribe?.()
  unsubscribe = null
}
