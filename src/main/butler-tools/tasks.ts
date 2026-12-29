// 待办/计时的 8 个工具。P2-1 从 butler-tools.ts 按域拆出来,见该目录 index.ts 文件头的整体说明。

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { text } from './shared'
import { addButlerTask, oddTimeNote } from '../butler'
import { isCalendarTask, isMirrorTask, mirrorEditHint, mirrorLabel } from '../../shared/butler'
import { isTrashedTask } from '../../shared/tasks'
import {
  DEFAULT_TASK_LIMIT,
  MAX_TASK_LIMIT,
  formatTaskLine,
  formatTaskTime,
  lastFinishedClock,
  runningClock,
  runningTaskId,
  selectButlerTasks,
  taskTime,
  type TaskScope
} from '../butler-task-view'
import {
  MAX_BACKDATE_MINUTES,
  addTimeEntry,
  clockIn,
  clockOut,
  completeTask,
  getSnapshot as getTasks,
  reassignClockEntries,
  removeTask,
  setTaskState,
  trashedTask,
  updateTask
} from '../tasks'

/** 结构化重复规则(org repeater)。字段与 shared/tasks.ts 的 RecurrenceRule 一致。 */
const RECURRENCE_SCHEMA = z
  .object({
    every: z.number().describe('间隔数,≥1。例:每 2 周 → every=2'),
    unit: z.enum(['day', 'week', 'month', 'year']).describe('间隔单位'),
    from: z
      .enum(['scheduled', 'completion'])
      .optional()
      .describe("从哪儿起算下一次:'scheduled'=固定节奏(默认,保留时刻),'completion'=从实际完成时刻起算"),
    catchUp: z.boolean().optional().describe('默认 true:久未处理时一路推进到下一个将来的时间点,不堆积'),
    weekdays: z
      .array(z.number())
      .optional()
      .describe(
        '仅 unit=week 时可用:0=周日…6=周六。例:每周一 → [1];每周一三五 → [1,3,5]。' +
          '可与 every 同用(iCal INTERVAL+BYDAY 语义):每两周的周一 → every=2 + weekdays=[1]。' +
          '间隔从这条待办自己的 scheduled 所在那一周起算。'
      )
  })
  .describe('重复规则(可选)。"每周一交周报"这类重复的事用它,不要每周新建一条。')

/** 找不到 id 时的统一回话:让她**重新 list 拿 id**,而不是继续猜下一个。 */
const NO_SUCH_TASK = (id: string): { content: Array<{ type: 'text'; text: string }> } =>
  text(`找不到 id 为「${id}」的待办 —— 它可能已被删除,或这个 id 是猜的。请先用 list_tasks 拿到当前的真实 id 再重试,不要凭记忆填 id。`)

/**
 * 引擎拒了一次改动(回 null / not-found)之后的统一回话。回收站 = 不存在(tasks.ts「回收站」那段):
 * 那道门在引擎里,这里只负责把"在回收站里"和"压根没有"分开说 —— 前者她该停手去问用户,后者该
 * 重新 list_tasks。说成"找不到",她会换个 id 再试,或者干脆新建一条同名的。
 */
function refused(id: string): { content: Array<{ type: 'text'; text: string }> } {
  const gone = trashedTask(id)
  if (!gone) return NO_SUCH_TASK(id)
  return text(
    `「${gone.title}」在回收站里(用户把它删了),回收站里的待办当作不存在:不能完成、改时间、改状态、计时或补记工时。` +
      '只有用户自己能在待办页的回收站里恢复它;请如实告诉他,别换个 id 重试,也别新建一条同名的顶上。'
  )
}

export function tasksTools(): Array<SdkMcpToolDefinition<any>> {
  return [
  tool(
    'add_task',
    '直接把一件事加入用户的正式待办清单。仅当用户明确要求"记一个待办/加到清单"时使用;若只是可能要做,请改用 propose_to_inbox。重复的事(每周一交周报)带上 recurrence,不要每周新建一条。' +
      '**新建后要立刻 clock_in 打卡:必须先等这次调用真正返回、从返回文本里的 "id xxx" 读到真实 id,再单独发起 clock_in 调用** —— ' +
      '这个 id 是运行时才生成的,不能靠这次输入推算或跟这次调用一起塞进同一轮里,那样 clock_in 会因为 id 参数还没着落而校验失败。',
    {
      title: z.string().describe('待办的简短标题'),
      notes: z.string().optional().describe('补充说明(可选)'),
      scheduled: z.string().optional().describe('计划时间,ISO 8601 带时区(可选),例:2026-07-29T10:00:00+08:00'),
      deadline: z.string().optional().describe('截止时间,ISO 8601 带时区(可选)'),
      tags: z.array(z.string()).optional().describe('标签(可选)'),
      recurrence: RECURRENCE_SCHEMA.optional()
    },
    async (args) => {
      const r = addButlerTask(args)
      if (!r.ok || !r.task) return text('标题为空,没有创建待办。')
      const ms = taskTime(r.task)
      const when = ms === undefined ? '未定时间' : formatTaskTime(ms, new Date())
      // 时间离谱就连同结果一起说出来(见 oddTimeNote:报告不拦截)。
      const odd = oddTimeNote(args.scheduled, args.deadline)
      return text(
        `已加入待办清单:「${r.task.title}」(id ${r.task.id} · ${when}${r.task.recurrence ? ' · 重复' : ''})。` + (odd ? '\n' + odd : '')
      )
    }
  ),
  tool(
    'list_tasks',
    [
      '查看用户的待办清单(只读)。回答"我今天要做什么/有什么逾期了"用这个。**任何改动类操作(complete_task / reschedule_task / set_task_state / clock_in)之前都要先用它拿到真实的待办 id**,不要凭记忆或猜测填 id。',
      '用户在消息里指着某条待办说事(例「待办「写完 P2 文档」怎么样了」)时,**用 title 直接搜那一条**,不要 scope=all 拉一整屏自己眼对。',
      '每行的时间分两项:「计划 …」是排期时间(没排就不出现),「截止 …」是截止时间 —— **「截止 未设置」就是这条待办确实没配截止**,不是你看不到。'
    ].join('\n'),
    {
      scope: z
        .enum(['today', 'week', 'overdue', 'all'])
        .optional()
        .describe("范围:'today' 今天(默认;给了 title 时默认改成 'all')、'week' 未来七天、'overdue' 已逾期、'all' 全部未完成"),
      title: z
        .string()
        .optional()
        .describe('按标题找那一条(模糊,大小写不敏感;抄用户说的那几个字就行,不必抄全)。给了它就相当于在全部未完成里搜,不用再配 scope'),
      tag: z.string().optional().describe('只看带这个标签的(可选)'),
      state: z.string().optional().describe('只看这个状态的,例 TODO / DONE(可选;不填=只看未完成)'),
      limit: z.number().optional().describe(`最多几条,默认 ${DEFAULT_TASK_LIMIT},上限 ${MAX_TASK_LIMIT}`)
    },
    async (args) => {
      const snap = getTasks()
      const now = new Date()
      const title = args.title?.trim()
      // ⚠️ 给了 title 却没给 scope ⇒ 按 'all' 搜,**不是** 'today'。
      //    默认的 'today' 会把"按标题找那一条"变成"今天有没有这一条":一条排在下周的待办
      //    回的是「今天没有待办」—— 她照着这句话会告诉用户这条待办不存在。而她此刻手上只有
      //    一个标题(正文里那句 `待办「…」`),关于日期什么都不知道,填不出正确的 scope。
      const scope = (args.scope ?? (title ? 'all' : 'today')) as TaskScope
      const { items, total, overdue } = selectButlerTasks(snap.tasks, {
        scope,
        activeStates: snap.workflow.active,
        now,
        ...(title ? { title } : {}),
        ...(args.tag ? { tag: args.tag } : {}),
        ...(args.state ? { state: args.state } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {})
      })
      const running = runningTaskId(snap.clocks)
      const label = { today: '今天', week: '未来七天', overdue: '已逾期', all: '全部未完成' }[scope]
      const scoped = title ? `${label}里标题像「${title}」的待办` : `${label}的待办`
      if (items.length === 0) {
        // 空清单也要把"逾期还有几件"讲出来,否则她会以为今天啥事没有。
        // 按标题搜空了是另一件事:得说清"是这个词没搜到",否则她会说成"你没有待办"。
        if (title) {
          // 条数只数回收站外的(B4):selectButlerTasks 已经不看回收站,这里再把它们数进去,"一共 N 条"
          // 就和她能搜到的对不上。回收站本身得点一句 —— 否则她查完 DONE 还没有,就会下"不存在"的结论。
          const live = snap.tasks.filter((t) => !isTrashedTask(t)).length
          return text(
            [
              `${label}里没有标题像「${title}」的待办(清单里一共 ${live} 条记录)。`,
              '**这不等于"这条待办不存在"** —— 它可能已经完成了(加 state 参数查 DONE),也可能你抄的词跟原标题差得远,' +
                '还可能被用户删进了回收站(回收站里的你搜不到也动不了,只有他自己能在待办页恢复)。',
              '换两三个字再搜一次,或者不带 title 列一遍看看,别直接下"没有这件事"的结论。'
            ].join('\n')
          )
        }
        return text(`${label}没有待办。${overdue > 0 ? `不过有 ${overdue} 件已逾期(scope='overdue' 可看)。` : ''}`)
      }
      const lines = items.map((t) => formatTaskLine(t, now, running))
      const tail: string[] = []
      if (total > items.length) tail.push(`(共 ${total} 条,只显示了前 ${items.length} 条)`)
      if (!title && scope !== 'overdue' && overdue > 0) tail.push(`另有 ${overdue} 件已逾期(scope='overdue' 可看)。`)
      return text([`${scoped}(${items.length} 条):`, ...lines, ...tail].join('\n'))
    }
  ),
  tool(
    'current_task',
    // ⚠️ 这个工具是修 2026-08-17 那个真 bug 的(见 butler-task-view.ts「他此刻在做什么」那段):
    // 她调过一次 clock_in,两个半小时后还照着记忆说"计时还挂在那件事上",而钟早被会议自动
    // 计时切走、收掉了。所以说明里必须把"你的记忆不算数"写死 —— 否则她压根不会想起来调它。
    '看**他此刻正在做什么**(哪件待办在计时、已经多久)。只读。' +
      '问"我现在在做什么""计时挂在哪件事上""我这件事做了多久了"用这个;' +
      '要在回话里提一句他此刻在忙什么、或者要给他切/收计时之前,也先用它对一次。' +
      '**你自己调过 clock_in 不算**:之后开会会自动换钟(会议开始自动计时)、他也会在待办面板上自己点 ⏱ / ✓,' +
      '这些你一个字都收不到 —— 计时状态只有这个工具和每回合开头那行 `[计时:…]` 算数,别凭记忆说。',
    {},
    async () => {
      const snap = getTasks()
      const now = new Date()
      const run = runningClock(snap.tasks, snap.clocks, now)
      const last = lastFinishedClock(snap.tasks, snap.clocks)
      // 「刚收掉的那一段」两条路都给:正在计时时它是"上一件事",空着时它是"他刚干完什么"。
      const lastBit = last
        ? `最近收掉的一段计时是「${last.task.title}」(id ${last.task.id}):${formatTaskTime(last.startMs, now)} 到 ${formatTaskTime(last.endMs, now)},${last.minutes} 分钟。`
        : '他还没有任何计时记录。'
      if (!run) {
        return text(
          `**此刻没有任何待办在计时**(⏱ 是空的)。${lastBit}\n` +
            // 这半句必须有:否则她会把"没在计时"当成"他闲着",于是去催一件他正埋头做着、
            // 只是没点 ⏱ 的事(反向的谎话,和凭记忆说"还在计时"一样坏)。
            '注意:**没在计时不等于他没在做事** —— 他很可能正干着活、只是没点 ⏱。要知道他在忙什么就直接问他,别断言他闲着。'
        )
      }
      const bits = [
        `**他此刻正在做:「${run.task.title}」**(id ${run.task.id} · 状态 ${run.task.state})。`,
        `这一段计时从 ${formatTaskTime(run.startMs, now)} 起算,已经 ${run.minutes} 分钟。`
      ]
      // 会议是**自动**开的钟(meeting-clock.ts 的 tick),不是他自己点的 —— 差别很实在:
      // 他人在会里,这会儿多半没空回你,而且这条钟会在会议结束时自动收掉。
      if (isCalendarTask(run.task)) bits.push(`这是一场${mirrorLabel(run.task)},钟是"开会自动计时"开的(他人在会里);会议结束会自动收钟并打勾。`)
      const ms = taskTime(run.task)
      if (ms !== undefined) bits.push(`这件事的时间是 ${formatTaskTime(ms, now)}。`)
      bits.push(lastBit)
      return text(bits.join('\n'))
    }
  ),
  tool(
    'complete_task',
    '把一件待办打勾(✓ 完成)。重复的待办会自动推进到下一次而不是消失。id 必须来自 list_tasks。',
    { id: z.string().describe('待办 id(来自 list_tasks 的每行开头)') },
    async (args) => {
      const updated = completeTask(args.id)
      if (!updated) return refused(args.id)
      const snap = getTasks()
      const repeated = snap.workflow.active.includes(updated.state)
      if (!repeated) return text(`已完成:「${updated.title}」。`)
      const ms = taskTime(updated)
      return text(`已完成这一次:「${updated.title}」;它是重复的待办,已推进到下一次${ms === undefined ? '' : ` · ${formatTaskTime(ms, new Date())}`}。`)
    }
  ),
  tool(
    'reschedule_task',
    '改一件待办的时间(顺延/提前)。至少给 scheduled 或 deadline 之一;传空字符串 "" 表示清除该时间。id 必须来自 list_tasks。**同步来的条目改不了**(list_tasks 里带「…(时间改不了)」标记的那些,比如会议)——它的时间归源头管,改这边下次同步就被覆盖回去;遇到这种要如实告诉用户去源头改,别自己试。',
    {
      id: z.string().describe('待办 id(来自 list_tasks)'),
      scheduled: z.string().optional().describe('新的计划时间,ISO 8601 带时区;"" = 清除'),
      deadline: z.string().optional().describe('新的截止时间,ISO 8601 带时区;"" = 清除')
    },
    async (args) => {
      if (args.scheduled === undefined && args.deadline === undefined)
        return text('没给新时间。请至少提供 scheduled 或 deadline 之一(ISO 8601,带时区)。')
      // 镜像条目的时间归源头管:引擎那边会拒掉这个写入(tasks.ts MIRRORED_FIELDS),但**返回 null
      // 的含义是"没改",分不出是"没这条"还是"不许改"** —— 所以这里事先自己判一次,把真实原因
      // 说出来。否则她会转述成"找不到这条待办",那是撒谎的另一种形式。
      // 回收站里的会议不走这句:它该听到的是"在回收站里"(引擎会拒,下面 refused 说清)。
      const target = getTasks().tasks.find((t) => t.id === args.id)
      if (target && isMirrorTask(target) && !isTrashedTask(target)) {
        return text(
          `「${target.title}」是同步来的${mirrorLabel(target)},时间改不了 —— 这边改了,下一次同步就会被源头的时间覆盖回去。` +
            `${mirrorEditHint(target)}(会议通常还得跟参会人确认)。请如实这么告诉用户;需要的话你可以帮他起草一条通知参会人的消息。`
        )
      }
      const updated = updateTask(args.id, {
        ...(args.scheduled !== undefined ? { scheduled: args.scheduled } : {}),
        ...(args.deadline !== undefined ? { deadline: args.deadline } : {})
      })
      if (!updated) return refused(args.id)
      const ms = taskTime(updated)
      if (ms === undefined) return text(`已改:「${updated.title}」现在没有设定时间。`)
      // 时间没落到期望值,通常是 ISO 格式不合法(引擎会静默忽略)——直说,好让她重试。
      const odd = oddTimeNote(args.scheduled, args.deadline)
      return text(`已改时间:「${updated.title}」→ ${formatTaskTime(ms, new Date())}。` + (odd ? '\n' + odd : ''))
    }
  ),
  tool(
    'set_task_state',
    // ⚠️ 别在这儿举「WAITING」当例子:2026-08-03 起「在等别人」是 `OrgTask.waiting` 旗标、
    // 不是状态关键词(见 shared/tasks.ts),举了她就会去调一个必被拒的值。默认工作流只有
    // TODO / DONE / 已取消;可用值由下面那句校验现算并回给她。
    '改一件待办的状态关键词(默认工作流只有 TODO / DONE / CANCELLED)。想"打勾完成"请用 complete_task(它会处理重复的待办)。「在等别人」(已交办 / 等回话 / 等审批)不是状态,那是待办上的一个旗标,现在只能由用户在界面上点。id 必须来自 list_tasks。',
    {
      id: z.string().describe('待办 id(来自 list_tasks)'),
      state: z.string().describe('目标状态关键词,必须是当前工作流里已有的')
    },
    async (args) => {
      const snap = getTasks()
      const valid = [...snap.workflow.active, ...snap.workflow.done]
      if (!valid.includes(args.state))
        return text(`「${args.state}」不是这个工作流里的状态。可用的是:${valid.join(' / ')}。`)
      const updated = setTaskState(args.id, args.state)
      if (!updated) return refused(args.id)
      return text(`已把「${updated.title}」的状态改成 ${updated.state}。`)
    }
  ),
  tool(
    'clock_in',
    '开始给一件待办计时("我现在开始做这个")。同一时间只有一件待办在计时,开新的会自动停掉上一个。' +
      '他说"其实我已经做了一会儿了""20 分钟前就开始了"时,带上 minutes_ago 把开始时间**回填**过去 —— ' +
      '不要只按现在计时了事,那 20 分钟就真的丢了。已经在计时的那件事也能这样往前挪。id 必须来自 list_tasks。' +
      '**若这件待办是刚用 add_task 新建的,同理:等 add_task 的返回文本里读到真实 id 再调这个工具,别在同一轮里凭空塞 id**,否则会因为参数类型不对被直接拦下。',
    {
      id: z.string().describe('待办 id(来自 list_tasks)'),
      minutes_ago: z
        .number()
        .optional()
        .describe(
          `从几分钟前开始算(可选,不填=从现在)。他说"已经做了 20 分钟"就填 20,不用自己换算成时刻。` +
            `上限 ${MAX_BACKDATE_MINUTES}(12 小时);回填不会盖进上一段计时里,压到了会告诉你实际回填了多少。`
        )
    },
    async (args) => {
      // 调用前先记下在跑的是谁 —— clockIn 会把它结掉,事后就问不出来了。
      const before = getTasks().clocks.find((c) => c.end === null)
      const entry = clockIn(args.id, { minutesAgo: args.minutes_ago })
      if (!entry) return refused(args.id)
      const snap = getTasks()
      const title = snap.tasks.find((x) => x.id === args.id)?.title ?? args.id
      if (!args.minutes_ago) return text(`开始计时:「${title}」。`)
      const now = new Date()
      const startMs = Date.parse(entry.start)
      const back = Math.round((now.getTime() - startMs) / 60_000)
      const from = `${formatTaskTime(startMs, now)}(${back} 分钟前)`
      const parts = [
        before?.taskId === args.id
          ? `「${title}」本来就在计时,已把开始时间往前挪到 ${from}。`
          : `开始计时:「${title}」,从 ${from} 算起。`
      ]
      // 被夹取了就得说出来:她按"20 分钟"复述、实际只记进去 12,那是在骗人。
      const want = Math.round(Math.min(args.minutes_ago, MAX_BACKDATE_MINUTES))
      if (back < want - 1) {
        const why =
          before && before.taskId !== args.id
            ? `${back} 分钟前你还在给「${snap.tasks.find((x) => x.id === before.taskId)?.title ?? before.taskId}」计时`
            : '再往前那段已经有计时记录了'
        parts.push(`(你说的是 ${want} 分钟,但${why},所以只回填到这儿。)`)
      }
      if (before && before.taskId !== args.id)
        parts.push(
          `顺带把「${snap.tasks.find((x) => x.id === before.taskId)?.title ?? before.taskId}」的计时按同一时刻结掉了。`
        )
      return text(parts.join(''))
    }
  ),
  tool(
    'clock_out',
    '停掉正在计时的那件待办("先停一下")。' +
      '他说"我 8 点就结束了""半小时前就做完了"时,带上 minutes_ago 把结束时间**回填**过去 —— ' +
      '不要按现在停了事,那样会把没做事的这段时间也记成工时。',
    {
      minutes_ago: z
        .number()
        .optional()
        .describe(
          `几分钟前就停了(可选,不填=现在停)。他说"8 点就结束了"、现在 23:00,就填 180 —— ` +
            `你要自己按当前时间换算成分钟数。上限 ${MAX_BACKDATE_MINUTES}(12 小时);` +
            `不会早于这段计时的开始时刻,压到了会告诉你实际回填了多少。`
        )
    },
    async (args) => {
      const entry = clockOut(undefined, { minutesAgo: args.minutes_ago })
      if (!entry) return text('现在没有待办在计时。')
      const t = getTasks().tasks.find((x) => x.id === entry.taskId)
      // clockOut 一定写了 end;仍防一手 NaN(宁可不报时长,也别回一句「本次 NaN 分钟」)。
      const endMs = Date.parse(entry.end ?? '')
      const ms = endMs - Date.parse(entry.start)
      const spent = Number.isFinite(ms) ? `,本次 ${Math.max(1, Math.round(ms / 60_000))} 分钟` : ''
      if (!args.minutes_ago) return text(`已停止计时:「${t?.title ?? entry.taskId}」${spent}。`)
      const now = new Date()
      const back = Math.round((now.getTime() - endMs) / 60_000)
      const parts = [
        `已停止计时:「${t?.title ?? entry.taskId}」,记到 ${formatTaskTime(endMs, now)}(${back} 分钟前)${spent}。`
      ]
      // 被夹取了就得说出来:她按"180 分钟前"复述、实际只回填到 12 分钟前,那是在骗人。
      const want = Math.round(Math.min(args.minutes_ago, MAX_BACKDATE_MINUTES))
      if (back < want - 1)
        parts.push(`(你说的是 ${want} 分钟前,但这段计时 ${back} 分钟前才开始,所以只回填到这儿。)`)
      return text(parts.join(''))
    }
  ),
  tool(
    'delete_task',
    '删除一条待办 —— **软删除**,进回收站(和待办页面按 d 键是同一条路),用户可以在回收站里恢复,历史工时也原样留着不会丢;它要是正在计时,删的那一刻钟就停了。' +
      '回收站里的待办当作不存在:之后对它的完成/改时间/改状态/计时都会被拒。' +
      '真正不可逆的"彻底删除/清空回收站"只能用户自己在回收站里点,你没有那个工具。id 必须来自 list_tasks。',
    { task_id: z.string().describe('待办 id(来自 list_tasks)') },
    async (args) => {
      const before = getTasks().tasks.find((t) => t.id === args.task_id)
      if (!before) return NO_SUCH_TASK(args.task_id)
      // 删之前记下钟是不是在它身上 —— 删的那一下引擎会把它收掉(tasks.ts removeTask),事后就问不出来了。
      const wasRunning = getTasks().clocks.some((c) => c.end === null && c.taskId === args.task_id)
      const r = removeTask(args.task_id)
      // 软删除之后那条 id 还查得到(B4 ③)。引擎不会再删一次(不重盖 deletedAt),这里只要别回一句
      // "已把它移进回收站",像是她刚做了一件事。
      if (r.reason === 'trashed') {
        return text(`「${before.title}」已经在回收站里了,不用再删。要恢复或彻底删除只能用户自己在待办页的回收站里点。`)
      }
      if (!r.ok) return NO_SUCH_TASK(args.task_id)
      const clocks = getTasks().clocks.filter((c) => c.taskId === args.task_id)
      const totalMinutes = clocks.reduce(
        (sum, c) => sum + (c.end ? Math.max(0, Math.round((Date.parse(c.end) - Date.parse(c.start)) / 60_000)) : 0),
        0
      )
      const clockNote = clocks.length ? ` 它带着 ${clocks.length} 段历史工时(共 ${totalMinutes} 分钟),都还在,没有一起丢。` : ''
      const stopNote = wasRunning ? ' 它当时正在计时,已经按此刻停掉了(恢复不会自动重开)。' : ''
      return text(`已把「${before.title}」移进回收站,用户可以自己恢复。${stopNote}${clockNote}`)
    }
  ),
  tool(
    'reassign_clock_entries',
    '把一段或多段"已经结束"的历史工时,从一条待办改挂到另一条待办上 —— 合并重复待办、或者纠正记错了任务的工时时用。' +
      '不传 clock_ids 就挪 from_task_id 名下的全部历史工时。**正在进行中的那段计时挪不动**:显式点名它的 id 会被拒绝,' +
      '批量模式(不传 clock_ids)下会静默跳过它、只挪已经结束的那些。两个 id 都必须来自 list_tasks。',
    {
      from_task_id: z.string().describe('工时原来挂在哪条待办上(来自 list_tasks)'),
      to_task_id: z.string().describe('工时要挪到哪条待办上(来自 list_tasks)'),
      clock_ids: z
        .array(z.string())
        .optional()
        .describe('只挪这几条历史工时的 id(可选;不传则挪 from_task_id 名下的全部历史工时)')
    },
    async (args) => {
      const r = reassignClockEntries(args.from_task_id, args.to_task_id, args.clock_ids)
      if (!r.ok) {
        if (r.reason === 'from-not-found') return NO_SUCH_TASK(args.from_task_id)
        if (r.reason === 'to-not-found') return NO_SUCH_TASK(args.to_task_id)
        if (r.reason === 'from-trashed') return refused(args.from_task_id)
        if (r.reason === 'to-trashed') return refused(args.to_task_id)
        if (r.reason === 'same-task') return text('from_task_id 和 to_task_id 是同一条待办,没什么可挪的。')
        if (r.reason === 'active-clock')
          return text(`这几条工时里有正在进行的计时,挪不动:${r.activeClockIds?.join('、')}。请先 clock_out 再重试。`)
        return text('没找到匹配的历史工时 —— 可能 clock_ids 不对,或 from_task_id 名下本来就没有历史工时。')
      }
      const snap = getTasks()
      const fromTitle = snap.tasks.find((t) => t.id === args.from_task_id)?.title ?? args.from_task_id
      const toTitle = snap.tasks.find((t) => t.id === args.to_task_id)?.title ?? args.to_task_id
      return text(`已把 ${r.moved?.length ?? 0} 段历史工时(共 ${r.totalMinutes} 分钟)从「${fromTitle}」挪到「${toTitle}」。`)
    }
  ),
  tool(
    'add_time_entry',
    `补记一段已经结束、当前没有任何计时在进行的历史工时(闭区间)——他说"昨天下午 2 点到 3 点半一直在做 X"这类回溯就用这个,` +
      '不要靠"先 clock_in 再立刻 clock_out"去凑一个近似分钟数。start/end 都是 ISO 8601(带时区)。end 必须晚于 start;' +
      `单次时长上限 ${MAX_BACKDATE_MINUTES / 60} 小时;不能和这件待办自己的历史工时、或全局当前正在进行的计时重叠。id 必须来自 list_tasks。`,
    {
      task_id: z.string().describe('待办 id(来自 list_tasks)'),
      start: z.string().describe('开始时间,ISO 8601 带时区,例:2026-09-28T14:00:00+08:00'),
      end: z.string().describe('结束时间,ISO 8601 带时区,须晚于 start')
    },
    async (args) => {
      const r = addTimeEntry(args.task_id, args.start, args.end)
      if (!r.ok) {
        if (r.reason === 'not-found') return NO_SUCH_TASK(args.task_id)
        if (r.reason === 'trashed') return refused(args.task_id)
        if (r.reason === 'invalid-range') return text('时间不合法 —— start/end 必须是合法的 ISO 8601,且 end 必须晚于 start。')
        if (r.reason === 'too-long')
          return text(
            `这段时长超过了上限(${MAX_BACKDATE_MINUTES / 60} 小时),大概率是时间戳打错了,已拒绝。要真这么长,请拆成几段分别补记。`
          )
        if (r.reason === 'overlap') {
          const w = r.overlapWith
          const whose =
            w?.taskId === args.task_id ? '这条待办自己' : `「${getTasks().tasks.find((t) => t.id === w?.taskId)?.title ?? w?.taskId}」`
          return text(`这段时间和 ${whose} 已有的一段计时(${w?.start} ~ ${w?.end ?? '进行中'})重叠了,没有补记。请核对时间。`)
        }
        return NO_SUCH_TASK(args.task_id)
      }
      const title = getTasks().tasks.find((t) => t.id === args.task_id)?.title ?? args.task_id
      const now = new Date()
      const startMs = Date.parse(args.start)
      const endMs = Date.parse(args.end)
      const minutes = Math.round((endMs - startMs) / 60_000)
      return text(`已补记:「${title}」${formatTaskTime(startMs, now)} ~ ${formatTaskTime(endMs, now)},共 ${minutes} 分钟。`)
    }
  )
  ]
}
