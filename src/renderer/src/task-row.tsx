// One task row in the timeline stream. Presentational-ish: renders a task and calls
// window.api.tasks.* for the two high-frequency actions (✓ complete / ▶ clock). The
// main-owned snapshot flows back via onChange. Clicking the row selects it (opens detail).
//
// 单行清单式(2026-07-29 定稿,方案 V2):原先是两行卡片,标签/来源胶囊占掉整第二行,
// 一屏只放得下几条。现在压成一行 —— 无卡框无阴影、只靠发丝线分隔、悬停出底色。省掉的是
// **默认状态**的 TODO 徽章:它对每条都一样等于没信息,而 NEXT/WAITING/取消 这些非默认
// 状态仍然渲染(那才是要一眼看见的)。`compact`(详情打开、栏变窄)再收掉标签,标题优先。
// 计时按钮平时隐形、悬停/聚焦才出现,正在计时的那条恒显。
//
// 来源(2026-08-01,用户在比稿台上定的):**行首一枚 16px 图标**,顶掉了原先那道 3px 左色条。
// 一处表达胜过三处 —— 此前来源同时被色条、行尾的 emoji、以及一堆 `#会议`/`#IM` 标签说了
// 三遍(实测他机器上 33 个标签有 31 个在复述来源)。派生出的两条硬约束:
//  * 图标是来源**唯一**的表达,所以 compact 与窄栏降级都不许再把它藏掉(以前可以,因为色条还在);
//  * 来源词标签不再渲染(`isProvenanceTag`)—— 只是不显示,数据不动,详情里照旧改得动。
//
// 还有一种形态:`ghostAt` 有值时这一行是**重复预告**(一条重复待办按规则推算落在这一格里、
// 但还没排上的那一次)。它没有动作键、时间显示推算出来的那一刻 —— 理由写在 `ghostAt` 的注释里。

import type { OrgTask, TaskWorkflow } from '../../shared/tasks'
import { isWaitingTask, taskTags } from '../../shared/tasks'
import { shortRoomName } from '../../shared/meeting-room'
import { isStampedTag, taskStamps } from '../../shared/task-stamps'
import { useTagStamps } from './tag-stamps'
import { IconStampGlyph, IconPlayGlyph, IconStopGlyph, IconStopwatchGlyph } from './glyphs'
import { IconRepeatGlyph } from './task-source-glyphs'
import { markHits, TaskCheck } from './ui-shared'
import { tagHitRange, titleHitRanges } from './task-scope'
import { TaskClockText } from './task-clock'
import { fmtDate, fmtDuration, fmtTime, fmtWhenOn, isOverdue, isProvenanceTag, schedTone, sourceMeta, sourceTint, stateClass } from './task-types'
import { fmtSegs, hhmm } from '../../shared/task-slots'
import type { Iv } from '../../shared/task-capacity'
import type { TaskProject } from '../../shared/task-sched'
import { projectOf } from '../../shared/task-sched'
import { isBlockTask, spanOf, spanSegmentOn } from '../../shared/task-capacity'
import { isCalendarTask } from '../../shared/butler'
import { EffortBadge, ProjectPill } from './task-sched-ui'
import { TaskIntegBadges } from './integrations'
import { changeState, editTask } from './task-undo'

/** 没在搜 —— `search` 缺省值。空数组/空串,三处高亮函数一律早退不亮。 */
const NO_SEARCH = { tags: [] as string[], tagPrefix: null as string | null, text: '' }
const NO_PROJECTS: readonly TaskProject[] = []

// ⚠️ ↻ 曾经画在这儿,2026-08-07 搬去 `@shared/task-sources` 由本文件与**手机端**共用 ——
// 手机端也要在重复的待办上显示它,而它不许 import 渲染层(boundary 单测),两端各画一份
// 就是给"画法慢慢漂移"留门。同理 ▶/■ 2026-08-05 搬去了 glyphs.tsx(那边原来用的是
// `▶开始`/`■停止` 两个**字符**,同一个动作两种画法)。别再在这里画第二份。

/** 「等别人」的旗子(GTD 的 Waiting For:球在别人手上)。16 网格、线宽 1;旗面是实心的三角缺口旗,细线旗面在 16px 上认不出形状。 */
function IconFlag() {
  return (
    <svg data-glyph="flag" width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1} strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 14.5v-13" />
      <path d="M3.5 2.5h9l-2 3.5 2 3.5h-9z" />
    </svg>
  )
}

export function TaskRow({
  task,
  workflow,
  compact,
  selected,
  isRunning,
  clockStart,
  clockOn = true,
  accumulatedMs,
  anotherRunning,
  now,
  ghostAt,
  search = NO_SEARCH,
  projects = NO_PROJECTS,
  shareMin,
  viewDay,
  est,
  picked = false,
  onSelect
}: {
  task: OrgTask
  workflow: TaskWorkflow
  compact: boolean
  selected: boolean
  isRunning: boolean
  /** 在计时的那条:从什么时候开始。秒数由 <TaskClockText> 自己走,不从上面传。 */
  clockStart?: string | undefined
  /** false = 面板藏着,秒数不走。 */
  clockOn?: boolean
  accumulatedMs: number
  anotherRunning: boolean
  now: number
  /**
   * 有值 = 这是一条**重复预告**(见 task-scope 的 `ghostsIn`):同一条待办按规则推算落在这一格
   * 里的某一次,时刻是这个毫秒数、**没有落盘**。
   *
   * ⚠️ 预告行**不给动作键**(完成 / 计时 / 等别人)。不是为了少画两个按钮:那些动作只作用在
   * 落盘的那一条(`complete` 会把 scheduled 从"下一次"再往后推一格),在一条"后天的巡检"上点
   * ✓,办掉的其实是明天那次 —— 界面上完全看不出。行首那一格因此从完成键换成重复图标,点整行
   * 仍然打开详情(那条真待办)。
   */
  ghostAt?: number
  /**
   * 2026-09-10:head 那个搜索框正在筛的词,解析过的(`task-scope.ts` 的 `parseSearchQuery`,
   * tasks.tsx 只解析这一次、每行都传同一份,不是每行各自解析)。标题、标签里对上的那几个
   * 字符要亮出来 —— 不然"为什么这条排在结果里"在标签只有 `#AI` 这种简写时根本看不出来。
   * 缺省值(`NO_SEARCH`)让 task-row.test.tsx 那种不关心搜索的用例不用跟着改。
   */
  search?: { tags: string[]; tagPrefix: string | null; text: string }
  /**
   * 2026-11-09 排期:设成「项目」的标签(设置→待办→项目与容量)。非空时行首多出**固定宽**的
   * 一列放项目胶囊(没项目的行那一格留空,为的是标题左缘对齐 —— 用户在比稿页上挑的 A 方案);
   * 空表时整列不出,和没这功能之前一模一样。
   */
  projects?: readonly TaskProject[]
  /** 跨天的事分到当前日视图那天的那份(分钟)。只有日视图、且这条跨天时 tasks.tsx 才给。 */
  shareMin?: number
  /**
   * 日视图那天的本地 0 点(2026-11-14)。给了的话,落在这天的时刻只写钟点、只有日期的不写日期
   * (每行都带「11-16 」等于没信息);不在这天的(逾期段里的)照旧写日期。
   */
  viewDay?: number
  /**
   * 只有日期、看板按工作时间段给它估出来的那几段(和看板卡上的「≈ 10:50–11:00」同一份 layColumn)。
   * 行尾写「≈ 开始钟点」,几段全写进 title —— 拆段的写成一个区间会读成连着做好几个钟头。
   */
  est?: readonly Iv[]
  /** 多选里被勾上了(⌘/⌃ 点行)。和 `selected`(详情开着的那一条)是两回事,可以同时成立。 */
  picked?: boolean
  /** 点行。带上事件:⌘/⌃ 点是多选,由 tasks.tsx 判。 */
  onSelect: (e: React.MouseEvent) => void
}) {
  const ghost = ghostAt !== undefined
  const isDone = workflow.done.includes(task.state)
  const src = sourceMeta(task.source)
  const SrcIcon = src.icon
  // 插件声明成图章的标签(shared/task-stamps.ts):显示成一枚图章,而**那枚文字标签就不再显示**。同一个事实
  // 两个说法已经够糟,更糟的是窄栏降级里标签会先消失、图章还在(或反过来),读者会以为状态变了。
  const allStamps = useTagStamps()
  const stamps = taskStamps(task, allStamps)
  // 行里只留真内容标签:来源词由行首图标表达,图章标签由图章表达。两条都只是不渲染
  // —— 数据没动,详情面板里全都在(见 task-types 的 isProvenanceTag 注释)。
  const tags = taskTags(task).filter((t) => !isProvenanceTag(t, task.source) && !isStampedTag(t, stamps))
  // 自动标签同样过一遍来源词那把筛子。`AUTOTAG_FORBID` 已经在产出侧拦过一次,这儿是第二道 ——
  // 那张禁词表是按**这个人的**语料定的,换个人的库(或者哪天放宽了 forbid)就可能漏进来,
  // 而"行首图标已经说了是会议、后面又挂一枚 `#会议`"是本仓吃过一次亏的那个毛病。
  // 同时排掉已经在 `tags`/`userTags` 里的:同一个词显示两遍(一遍实线一遍点线)读不出任何意思。
  const autoTags = (task.autoTags ?? []).filter(
    (t) => !isProvenanceTag(t, task.source) && !allStamps.some((s) => s.tag === t) && !tags.includes(t)
  )
  const waiting = isWaitingTask(task)
  const active0 = workflow.active[0] ?? 'TODO'
  // 默认状态(工作流第一个 active,通常 TODO)对每条都一样 → 不渲染徽章;其余状态照旧显示。
  const showKw = task.state !== active0
  const project = projectOf(task, projects)
  // 一条挂了好几个项目标签:列里只放第一个(列是固定宽),其余的数成「+N」,悬停看全名 ——
  // 不数的话那几个项目就从这一行上静默消失了。
  const moreProj = project
    ? [...new Set([...(task.userTags ?? []), ...task.tags])].filter((g) => g !== project.tag && projects.some((p) => p.tag === g))
    : []
  // 项目胶囊已经在行首说了,行尾就不再挂同名的 `#标签`(同一件事说两遍,来源图标那次的教训)。
  const shownTags = project ? tags.filter((t) => t !== project.tag) : tags
  // 预估:只对「要人去做的事」显示 —— 会议(日历同步来的 / 占时段的)本身就是时长,
  // 给它们挂一枚 `≈?` 等于催人去估一件不用估的事(他的待办池 93 条里 92 条是会议)。
  const effortable = !ghost && !isDone && !isCalendarTask(task) && !isBlockTask(task)
  const span = spanOf(task)
  const seg = span > 1 ? spanSegmentOn(task, now) : -1
  const whenText = fmtWhenOn(task.scheduled, viewDay)
  const tone = isDone ? null : schedTone(task, now)

  const toggleDone = (e: React.MouseEvent): void => {
    e.stopPropagation()
    changeState(task, isDone ? active0 : workflow.done[0], workflow)
  }
  /** 「等别人」一点即切。⚠️ 走普通的改字段而不是某个专用 IPC:它就是一个普通字段
   *  (见 shared/tasks.ts 的 `OrgTask.waiting`),没必要为一个布尔位开一条通道。 */
  const toggleWaiting = (e: React.MouseEvent): void => {
    e.stopPropagation()
    editTask(task, { waiting: !waiting })
  }
  const toggleClock = (e: React.MouseEvent): void => {
    e.stopPropagation()
    if (isRunning) void window.api.tasks.clockOut(task.id)
    else void window.api.tasks.clockIn(task.id)
  }

  // 预告行的 tooltip:说清"这不是排好的一条",顺带把清单里那条**现在**排在哪天讲出来 ——
  // 不说的话它和真行长得一样,读者会以为自己排了两次。从完成日算的规则再多一句:那种规则的
  // 实际日期取决于哪天做完,这里给的是最早可能(投影不因此不做,静默少一行才是更坏的失效)。
  const ghostTitle = ghost
    ? `重复预告 —— 按重复规则推算的一次,还没排上。清单里这条现在排在 ${fmtDate(task.scheduled)}${
        task.recurrence?.from === 'completion' ? ';这条从完成日算,实际日期取决于你哪天做完,这里是最早可能' : ''
      }`
    : undefined

  return (
    <div
      className={`tv-card${isRunning ? ' is-run' : ''}${isDone ? ' is-done' : ''}${selected ? ' is-sel' : ''}${picked ? ' is-picked' : ''}${ghost ? ' is-ghost' : ''}`}
      // 勾掉一条时它要从「今天」**飞到**「已完成」,而不是这边消失、那边冒出来。
      // 这一条只负责挂标识,量位置和播动画在 tasks.tsx 的 `useFlip`(约定见 motion.ts)。
      // 重复预告不给标识:它没有自己的身份,`t.id` 会和真身撞号。
      //
      // `data-tid` 是**键盘动作认路用的**(tasks.tsx 的 `focusedTask`):光标就是焦点,
      // 而焦点是这个 div,所以身份得挂在它自己身上。刻意不复用 `data-flip` —— 那是给
      // 动画量位置的,两件事共用一个属性的话,哪天动画不需要标识了就会顺手删掉它,
      // 而键盘会在没有任何报错的情况下失灵。
      //
      // ⚠️ 预告行同样不给,而且这次是**功能性**的:`focusedTask` 拿不到 id 就返回 null,
      //    c / t / s 三记随之放行不吞 —— 正是 `ghostAt` 那条注释要的「预告行不给动作键」。
      {...(ghost ? {} : { 'data-flip': task.id, 'data-tid': task.id })}
      onClick={onSelect}
      // 键盘光标就是焦点(↑↓ 走行、Enter 展开详情 —— 见 tasks.tsx 里 .tv-body 的 onKeyDown)。
      // 不进 Tab 序列:一屏几十条待办全进去,Tab 就再也走不出这块清单。
      tabIndex={-1}
    >
      {/* 完成键 —— 与秘书抽屉「今天」行**同一枚组件**(ui-shared 的 TaskCheck):同一个动作
          画成两个形状,读者就会以为是两种东西。样式见 styles.css 的 `.taskcheck` 那一节。
          预告行换成重复图标(理由见 `ghostAt`):那一次还没排上,勾不动。 */}
      {ghost ? (
        <span className="tv-check tv-ghostmark" title={ghostTitle}><IconRepeatGlyph /></span>
      ) : (
        <TaskCheck className="tv-check" done={isDone} label={isDone ? '重开' : '标记完成'} onClick={toggleDone} />
      )}
      {/* 来源 —— 行首,顶掉了原先的 3px 色条。**不受 compact / 窄栏降级影响**:它现在是这一行
          里来源的唯一表达,藏掉就等于这条待办没有出处(色条时代可以藏,因为色条还在)。 */}
      <span className="tv-src" style={{ color: sourceTint(src.tone) }} title={src.label}>
        <SrcIcon />
      </span>
      {projects.length > 0 && (
        <span className="tv-pcol">
          {project && <ProjectPill project={project} />}
          {moreProj.length > 0 && (
            <span className="tv-pmore" title={`还属于:${moreProj.join('、')}`}>+{moreProj.length}</span>
          )}
        </span>
      )}
      {showKw && <span className={`tv-kw ${stateClass(task.state, workflow)}`}>{task.state}</span>}
      {/* 优先级 cookie —— **位置逐字照 org**:关键词之后、标题之前(`** TODO [#A] 交周报`)。
          这不是随手摆的:它读作"这条待办的元数据",和标题后面那些(会议室/标签/时间)是两类,
          摆到右边那组里就和它们混成一排了。

          ⚠️ **没标就不画** —— 它在排序上等同 `[#B]`(见 shared/tasks 的 priorityRank),
             而 93 条待办里带 cookie 的只会是个位数:给其余每条都画一枚"默认档"等于给整屏
             加噪点,还把这枚记号本身的意思稀释掉了("满屏都是,那它说明不了什么")。
             显式标了 `[#B]` 的照画 —— 排序上等价不等于**表达**上等价:你按下那一下是想说
             "我看过了,它就是中间那档"。org 的行为也是这样(cookie 写了就显示)。
          ⚠️ 预告行同样画:优先级是**那条待办**的属性,不是"这一次"的,和重复图标那条理由不同。
          ⚠️ `compact` / 窄栏**不收**它:能收的是标签和来源词那类"多一份表达";这枚是独一份,
             收掉就等于这条待办在窄面板下没有优先级(同来源图标那条约束)。 */}
      {task.priority && (
        <span
          className={`tv-prio tv-prio--${task.priority.toLowerCase()}`}
          title={`优先级 ${task.priority}`}
        >
          #{task.priority}
        </span>
      )}
      <span className="tv-title" title={task.title}>
        {markHits(task.title, titleHitRanges(task.title, search.text))}
      </span>
      {/* 会议室:紧跟标题、次要色。存的是完整名(`3层-NO.307 青松厅(6) Acme-A座`),行内显示
          缩过的房号+房名,完整名进 title —— 单行清单里摆完整名等于把标题挤没。 */}
      {task.room && (
        <span className="tv-room" title={task.room}>
          {shortRoomName(task.room)}
        </span>
      )}
      {/* 撑开剩下的宽度 —— 标题与会议室靠左连成一体,其余元数据(状态/标签/时间/耗时)靠右。
          以前是让 `.tv-title` 自己 grow,那样"紧跟标题"的元素会被它一路推到行尾(会议室看着
          像挤在时间旁边,而它讲的是标题那件事)。 */}
      <span className="tv-fill" aria-hidden="true" />
      {/* 行尾这枚只画在真行上:预告行首那一格已经是同一枚图标了,两处一起出就是同一件事说两遍
          (来源色条被图标顶掉的那次教训)。 */}
      {task.recurrence && !ghost && <span className="tv-recur" title="重复的待办"><IconRepeatGlyph /></span>}
      {/* 外部集成的角标(关联了才有,没关联的行什么都不加)。只画在真行上:预告那次没有自己的身份。 */}
      {!ghost && <TaskIntegBadges taskId={task.id} />}
      {/* 图章在右侧那组的最前:窄栏降级会先收掉标签和来源图标,而"这场会的图章"是这一行
          最不该被收掉的一条 —— 摆在这儿它就一直留着。 */}
      {/* 「等别人」—— 标着的常显(它是"为什么这条没进展"的答案,藏起来这一行就读不通);
          没标的只在悬停时露一颗按钮,和计时键同一个范式:不占常驻宽度、也不抢注意力。 */}
      {waiting && !ghost && (
        <button className="tv-wait" title="在等别人(已交办 / 等回话 / 等审批)—— 点一下取消" onClick={toggleWaiting}>
          <IconFlag />等别人
        </button>
      )}
      {stamps.length > 0 && (
        <span className="tv-signed" title={stamps.map((s) => s.label).join('、')}><IconStampGlyph /></span>
      )}
      {!compact && shownTags.map((t) => {
        const hit = tagHitRange(t, search.tags, search.tagPrefix)
        return (
          <span key={t} className="tv-tag">#{hit ? markHits(t, [hit]) : t}</span>
        )
      })}
      {/* 秘书猜的、还没被认领的那些 —— **排在人打的后面**,画法只差一道点线下划线
          (`.tv-tag.is-auto`;用户 2026-09-18 在比稿页上挑的 B+L1)。
          ⚠️ 区分**不能走颜色轴**:倒影皮的 muted/accent/text 是同一支蓝的三档明度,
             ΔE 只有 40.5,"AI 的用另一个颜色"在那儿等于没画。
          这儿不做收下/否掉 —— 清单行是浏览态,确认动作全在详情面板(I2 档)。 */}
      {!compact && autoTags.map((t) => {
        const hit = tagHitRange(t, search.tags, search.tagPrefix)
        return (
          <span key={`a-${t}`} className="tv-tag is-auto" title="助理按语义猜的,还没被认领 —— 在详情里收下或否掉">
            #{hit ? markHits(t, [hit]) : t}
          </span>
        )
      })}
      {/* 预告行显示的是**推算的那一次**,不是 task.scheduled(那是清单里的下一次,写在这儿
          就等于说"后天这条排在明天")。截止也不画:它跟着 scheduled 一起推进,预告那次的截止
          还没算出来,拿现在的那个来充数就是错的。 */}
      {ghost ? (
        <>
          <span className="tv-ghost-lbl" title={ghostTitle}>预告</span>
          {fmtWhenOn(new Date(ghostAt).toISOString(), viewDay) && (
            <span className="tv-when">{fmtWhenOn(new Date(ghostAt).toISOString(), viewDay)}</span>
          )}
        </>
      ) : (
        <>
          {est && est.length > 0 ? (
            <span className="tv-when is-est" title={`按工作时间段估的 ≈ ${fmtSegs(est)},还没写进去 —— 和排期看板同一份`}>
              ≈ {hhmm((est[0] as Iv)[0])}
            </span>
          ) : (
            task.scheduled &&
            whenText && (
              <span className={`tv-when${tone ? ` is-${tone}` : ''}`}>
                {/* 有 scheduledEnd 的是占一段时间的事项(目前只有同步进来的会议)→ 显示区间 */}
                {whenText}
                {task.scheduledEnd ? `–${fmtTime(task.scheduledEnd)}` : ''}
              </span>
            )
          )}
          {task.deadline && (
            <span className={`tv-when${!isDone && isOverdue(task.deadline, now) ? ' is-over' : ''}`}>⚑ {fmtWhenOn(task.deadline, viewDay) || fmtDate(task.deadline)}</span>
          )}
        </>
      )}
      {span > 1 && !ghost && (
        <span className="tv-span" title={seg >= 0 ? `跨 ${span} 个工作日,今天是第 ${seg + 1} 天` : `跨 ${span} 个工作日`}>
          {seg >= 0 ? `${seg + 1}/${span}` : `${span}天`}
        </span>
      )}
      {/* 有预估的:预估徽标顶掉原来的「已计时」—— 它本身就含已计时(`1:12 / 2h`),两枚并排是
          同一个数说两遍。计时中那枚秒表另外留着:它是"正在走"的唯一信号。 */}
      {!ghost && task.effortMin && (isRunning || accumulatedMs > 0 || effortable) ? (
        <>
          {isRunning && (
            <span className="tv-acc is-run">
              <IconStopwatchGlyph size={16} />
              {clockStart && <TaskClockText start={clockStart} enabled={clockOn} />}
            </span>
          )}
          <EffortBadge
            effortMin={task.effortMin}
            spentMs={accumulatedMs}
            running={isRunning}
            {...(shareMin !== undefined ? { shareMin } : {})}
          />
        </>
      ) : !ghost && (isRunning || accumulatedMs > 0) ? (
        <span className={`tv-acc${isRunning ? ' is-run' : ''}`}>
          {isRunning ? (
            <>
              <IconStopwatchGlyph size={16} />
              {clockStart && <TaskClockText start={clockStart} enabled={clockOn} />}
            </>
          ) : (
            fmtDuration(accumulatedMs)
          )}
        </span>
      ) : (
        effortable && <EffortBadge effortMin={undefined} spentMs={0} running={false} />
      )}
      {!waiting && !isDone && !ghost && (
        <button className="tv-waitbtn" title="标记「在等别人」" aria-label="标记在等别人" onClick={toggleWaiting}>
          <IconFlag />
        </button>
      )}
      {!ghost && (
        <button
          className={`tv-clockbtn${isRunning ? ' is-stop' : ''}`}
          title={isRunning ? '停止计时' : anotherRunning ? '开始计时(自动停止当前计时)' : '开始计时'}
          aria-label={isRunning ? '停止计时' : '开始计时'}
          onClick={toggleClock}
        >
          {isRunning ? <IconStopGlyph /> : <IconPlayGlyph />}
        </button>
      )}
    </div>
  )
}
