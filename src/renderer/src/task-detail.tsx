// Inline task detail — NOT a modal: the parent compresses the list to make room (1:2).
// Top = editable metadata (title / state / recurrence / dates / tags), bottom = a rich
// Markdown editor (MDXEditor, WYSIWYG-while-markdown). Mounted keyed by task id, so its
// local edit state (title draft) survives snapshot re-renders but resets on task switch.
// Discrete fields save immediately; title/notes debounce. Pasted/inserted images are
// persisted to the content-addressed store and referenced as selena-img: URLs, so the
// notes markdown stays small and images survive restart.
//
// 外部镜像(日历同步来的会议等)是**只读的一半**:标题/计划/截止/标签由源头说了算,每次同步
// 都会被覆写回去(见 shared/butler.ts 的 `isMirrorTask`),所以这几项显示成纯文本 + 标题旁一颗
// 「只读 ⓘ」(点开是那段说明;2026-11-14 前是常驻两行),
// 「删除」也收掉(会议还在日历上,删了下一次同步就自己回来了)。状态/重复/备注照旧可编辑。
// **不用 disabled 的输入框**:一个灰掉的日期框还得让人自己猜为什么灰,而纯文本 + 一句话就说完了。

import { useEffect, useRef, useState } from 'react'
import {
  MDXEditor,
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  thematicBreakPlugin,
  markdownShortcutPlugin,
  linkPlugin,
  linkDialogPlugin,
  imagePlugin,
  tablePlugin,
  codeBlockPlugin,
  codeMirrorPlugin,
  diffSourcePlugin,
  toolbarPlugin,
  UndoRedo,
  BoldItalicUnderlineToggles,
  StrikeThroughSupSubToggles,
  CodeToggle,
  HighlightToggle,
  DiffSourceToggleWrapper,
  ListsToggle,
  BlockTypeSelect,
  CreateLink,
  InsertImage,
  InsertTable,
  InsertThematicBreak,
  InsertCodeBlock,
  Separator,
  lexicalTheme as defaultLexicalTheme
} from '@mdxeditor/editor'
import '@mdxeditor/editor/style.css'
import { mdxEmacsKillPlugin } from './editor/mdx-emacs-kill'
import { focusNotesEnd } from './editor/mdx-focus-end'
import { mdxListStartPlugin } from './editor/mdx-list-start'
import { mdxCjkTildePlugin } from './editor/mdx-cjk-tilde'
import { mdxStrayLtPlugin } from './editor/mdx-stray-lt'
import { NOTE_CM_EXTENSIONS } from './note-code-highlight'
import { isMirrorTask, mirrorEditHint, mirrorNoun } from '../../shared/butler'
import { describeRecurrence } from '../../shared/recurrence'
import { isStampedTag, taskStamps } from '../../shared/task-stamps'
import { useTagStamps } from './tag-stamps'
import type { OrgTask, RecurrenceRule, RecurrenceUnit, TasksSnapshot, TaskWorkflow } from '../../shared/tasks'
import { PRIORITIES, acceptAutoTag, hasUserNotes, isWaitingTask, rejectAutoTag, suggestTags, taskTags, unrejectAutoTag } from '../../shared/tasks'
import { message } from './echo'
import { imageIdUrl, isDarkTheme } from './ui-shared'
import { IconStampGlyph } from './glyphs'
import { fmtDate, fmtDuration, fmtTime, sourceMeta, sourceTint, stateClass, taskTotalMs } from './task-types'
import { WhenRow } from './when-picker'
import { SchedDetailRows } from './task-sched-pops'
import { useSchedPrefs } from './use-sched-prefs'
import { TaskIntegrations } from './integrations'
import { changeState, editTask, trashTask } from './task-undo'

const UNIT_LABEL: Record<RecurrenceUnit, string> = { day: '天', week: '周', month: '月', year: '年' }
const UNITS: RecurrenceUnit[] = ['day', 'week', 'month', 'year']

/** 字段区的开合。**必须落 localStorage,不能只是组件内 `useState`**——`TaskDetail` 按
 *  `task.id` 作 key(见文件头注释),切一条待办就重挂载一次,组件内状态记不住上一条的选择。 */
const LS_FIELDS_OPEN = 'selena.task-detail.fieldsOpen'

/** MDXEditor 的 `lexicalTheme` prop 是整个换掉,不是深合并(见 core/index.js 的
 *  `params?.lexicalTheme ?? lexicalTheme`)——传自己那份必须先展开官方默认值,不然
 *  加粗/斜体/删除线这些已经在用的格式会连着丢了 class。高亮官方没配 class(`text.highlight`
 *  是空的),`HighlightToggle` 按钮点了选区会打上 `IS_HIGHLIGHT` 但看不出变化,这里补一个。 */
const lexicalTheme: typeof defaultLexicalTheme = {
  ...defaultLexicalTheme,
  text: { ...defaultLexicalTheme.text, highlight: 'tv-mdx-highlight' }
}

/** 星期格子的显示顺序(周一起头,中文习惯)与它对应的 `getDay()`。 */
const WD_LABEL = ['一', '二', '三', '四', '五', '六', '日']
const WD_VALUE = [1, 2, 3, 4, 5, 6, 0]

/* 「每周一、三、五」那句摘要(格子只是高亮,读不出顺序和总数,更读不出间隔)搬到了
 * `@shared/recurrence` 的 `describeRecurrence` —— 手机端的待办详情要念**同一句话**
 * (2026-08-08)。规则的语义只该有一处真值,和 `nextScheduled` 在同一个文件里正合适。 */

/**
 * 重复 —— 展开后**固定两行**,不靠 flex-wrap 自己找断点:
 *   第一行 = 设置什么(每 N 什么、哪几天)
 *   第二行 = 怎么算 + 结果(每周四、六 · 从计划日/完成日算 · 不再重复)
 * 单行放不下这么多东西,而 wrap 的断点会随"这周选了几天"来回跳 —— 版式不该随内容抖动。
 * 原先那行参数还是**另起一行**的,中间可能被会议的说明文字隔开,两处讲同一件事。
 *
 * `weekdays`(每周指定几天)**引擎早就支持** —— src/shared/recurrence.ts 的 nextScheduled 里有
 * 一整条 weekly-on-weekdays 分支(注释写着 covers "every Mon/Wed/Fri"),落盘的 coerce 和单测
 * 也都在。缺的一直只是这个入口,所以从来没人点得到。
 */
function RecurrenceRows({
  rec,
  onChange
}: {
  rec: RecurrenceRule | null
  onChange: (r: RecurrenceRule | null) => void
}): React.JSX.Element {
  if (!rec) {
    return (
      <div className="tv-frow">
        <span className="tv-frow__k">重复</span>
        <button
          type="button"
          className="tv-fadd"
          onClick={() => onChange({ every: 1, unit: 'week', from: 'scheduled' })}
        >
          <b>＋</b>
          设为重复
        </button>
      </div>
    )
  }

  const weekdays = rec.weekdays ?? []
  const toggleWd = (v: number): void => {
    const next = weekdays.includes(v) ? weekdays.filter((w) => w !== v) : [...weekdays, v].sort((a, b) => a - b)
    onChange({ ...rec, weekdays: next.length > 0 ? next : undefined })
  }

  return (
    <>
      <div className="tv-frow">
        <span className="tv-frow__k">重复</span>
        <span className="tv-recin">
          每
          {/* 选了具体星期时这个框**也要在**:引擎已按 iCal 的 INTERVAL+BYDAY 认它了
              (每 2 周的周一 = 隔周的周一)。以前这里 `!byWeekday &&` 把它藏了,秘书写进来的
              every=2 就既看不到也改不了,而摘要还照「每周」念 —— 那才是真正的坑。
              ⚠️ 单位下拉**必须留着**:收掉它就再也切不回「每月」,是条死路。 */}
          <input
            className="tv-recnum"
            type="number"
            min={1}
            value={rec.every}
            aria-label="间隔"
            onChange={(e) => onChange({ ...rec, every: Math.max(1, Number(e.target.value) || 1) })}
          />
          <select
            className="tv-recunit"
            value={rec.unit}
            aria-label="重复单位"
            onChange={(e) => {
              const unit = e.target.value as RecurrenceUnit
              // 换成非「周」时把星期清掉:那几天在别的单位下没有意义,留着就成了看不见的脏数据
              onChange({ ...rec, unit, weekdays: unit === 'week' ? rec.weekdays : undefined })
            }}
          >
            {UNITS.map((u) => (
              <option key={u} value={u}>
                {UNIT_LABEL[u]}
              </option>
            ))}
          </select>
          {rec.unit === 'week' && (
            <span className="tv-wd">
              {WD_LABEL.map((l, i) => {
                const v = WD_VALUE[i] as number
                return (
                  <button
                    key={l}
                    type="button"
                    className={weekdays.includes(v) ? 'is-on' : ''}
                    title={`每周${l}`}
                    aria-pressed={weekdays.includes(v)}
                    onClick={() => toggleWd(v)}
                  >
                    {l}
                  </button>
                )
              })}
            </span>
          )}
        </span>
      </div>
      <div className="tv-frow tv-frow--sub">
        <span className="tv-frow__k" aria-hidden="true" />
        <span className="tv-recsum">{describeRecurrence(rec)}</span>
        <span className="tv-recin">
          从
          <button
            type="button"
            className={`tv-chip${rec.from === 'scheduled' ? ' is-on' : ''}`}
            onClick={() => onChange({ ...rec, from: 'scheduled' })}
          >
            计划日
          </button>
          <button
            type="button"
            className={`tv-chip${rec.from === 'completion' ? ' is-on' : ''}`}
            onClick={() => onChange({ ...rec, from: 'completion' })}
          >
            完成日
          </button>
          算
        </span>
        <button type="button" className="tv-fclear" onClick={() => onChange(null)}>
          不再重复
        </button>
      </div>
    </>
  )
}

async function fileToInput(file: File): Promise<{ mediaType: string; dataBase64: string } | null> {
  const dataUrl = await new Promise<string>((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(r.result as string)
    r.onerror = () => rej(r.error)
    r.readAsDataURL(file)
  }).catch(() => '')
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  return { mediaType: file.type || 'image/png', dataBase64: dataUrl.slice(comma + 1) }
}

/** 兑现过的那一次 `:` / `z`。放在模块里:右边切去时间栏再切回来,详情会重挂一次,不能又抢一次光标。 */
let tagsFocused = 0
let notesFocused = 0

export function TaskDetail({
  task,
  workflow,
  snapshot,
  now,
  autoFocusTitle,
  focusTags = 0,
  focusNotes = 0,
  onClose
}: {
  task: OrgTask
  workflow: TaskWorkflow
  /** 整份快照 —— 详情里要用的不止这一条:「+词」那排要看全库用过哪些词(见 `vocab`)。 */
  snapshot: TasksSnapshot
  now: number
  /** 刚手动新建的那一条:标题框开局是**空的**并且拿到光标,直接打字就是这条待办的名字。 */
  autoFocusTitle?: boolean
  /** 光标直接进「加标签」那个框(清单上按 `:`)。每按一次换一个数,0 = 没要过。 */
  focusTags?: number
  /** 光标直接进备注、停在末尾(`z` / ⌃C ⌃Z)。数的意思同上。 */
  focusNotes?: number
  onClose: () => void
}) {
  // 只读初值(组件按 task.id 做 key,换条会重挂),所以这里不需要跟着 prop 变。
  const [title, setTitle] = useState(autoFocusTitle ? '' : task.title)
  const [tagInput, setTagInput] = useState('')
  const stamps = taskStamps(task, useTagStamps())
  const [confirmDel, setConfirmDel] = useState(false)
  // 会议那段「为什么改不了」默认收着,点标题旁的「只读 ⓘ」才摊开。不落盘:换一条就收回去
  // (组件按 task.id 重挂)—— 看过一次就懂了,没必要记住"上次摊开着"。
  const [roWhy, setRoWhy] = useState(false)
  // 没存过 = 展开(默认态)。存的是 '0'/'1' 而不是 JSON.parse 一个布尔 —— 没必要为一个位多绕一层。
  // 标题不归它管(2026-09-18 挪去了 `.tv-d-head`,常显),所以不用像早先那版一样为
  // `autoFocusTitle` 强制展开——`titleRef` 现在无论开合都挂着,`.focus()` 打得到。
  const [fieldsOpen, setFieldsOpen] = useState(() => localStorage.getItem(LS_FIELDS_OPEN) !== '0')
  // 那几行折着的话先摊开(不改他存下的偏好),等框画出来了再送光标。
  const tagIn = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (!focusTags || focusTags === tagsFocused) return
    if (!fieldsOpen) return setFieldsOpen(true)
    tagsFocused = focusTags
    tagIn.current?.focus()
  }, [focusTags, fieldsOpen])
  const noteBox = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!focusNotes || focusNotes === notesFocused || !noteBox.current) return
    notesFocused = focusNotes
    return focusNotesEnd(noteBox.current, (ok) => void (ok || message('备注框没接住光标,用鼠标点进去写')))
  }, [focusNotes])
  const toggleFieldsOpen = (): void => {
    setFieldsOpen((v) => {
      const next = !v
      localStorage.setItem(LS_FIELDS_OPEN, next ? '1' : '0')
      return next
    })
  }
  const titleRef = useRef<HTMLInputElement | null>(null)
  const titleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const notesTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const delTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastMd = useRef(task.notes ?? '')

  // 光标落进标题框。**不用 `autoFocus` 属性**:同一棵树里 MDXEditor(Lexical)挂载时自己也会
  // 动 focus,而父组件的 effect 排在子组件之后跑,这一下才是最后说了算的那个。
  useEffect(() => {
    if (autoFocusTitle) titleRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Flush pending debounced saves / timers on unmount or task switch (`task` captured at
  // mount, which is correct — the component is keyed by task id).
  useEffect(() => {
    return () => {
      if (titleTimer.current) clearTimeout(titleTimer.current)
      if (delTimer.current) clearTimeout(delTimer.current)
      if (notesTimer.current) {
        clearTimeout(notesTimer.current)
        if (lastMd.current !== (task.notes ?? '')) void window.api.tasks.update(task.id, { notes: lastMd.current })
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 改几个字段,记进 ⌃/ 的撤销栈。标题和备注不记:打字有它自己的撤销,停手就存一次会把那 20 步塞满。 */
  const patch = (p: Partial<OrgTask>): void => {
    if ('title' in p || 'notes' in p) void window.api.tasks.update(task.id, p)
    else editTask(task, p)
  }
  /**
   * 计划/截止的写入。清空必须传 **null 而不是 undefined**:主进程用 `'scheduled' in o` 判断
   * "这次要不要动这个字段",而值为 undefined 的键在跨进程序列化里未必留得住 —— 真丢了的话
   * 清除会**静默失效**(按钮点了、界面上没了、重开还在)。null 一定保留,且 isIso(null) 为假
   * → 主进程正好把它落成 undefined。
   */
  const setWhen = (key: 'scheduled' | 'deadline', iso: string | undefined): void => {
    editTask(task, { [key]: iso ?? null })
  }
  /**
   * 改状态。**点第一个完成态走 `complete` 而不是 `setState`** —— 这是个真 bug 的修复:
   * 重复只由 completeTask 触发(见 src/main/tasks.ts 的注释),用 setState 把一条重复待办
   * 置成 DONE = 这条循环从此断了(不会生成下一次),还不停计时、不记反馈信号;而清单行点 ✓
   * 走的是 complete。两个入口长得像同一件事,结果不同,界面零提示。
   * 其余状态(含 CANCELLED)仍走 setState —— 取消不是完成,不该推进重复。
   */
  const setState = (s: string): void => changeState(task, s, workflow)
  const onTitle = (v: string): void => {
    setTitle(v)
    if (titleTimer.current) clearTimeout(titleTimer.current)
    titleTimer.current = setTimeout(() => patch({ title: v.trim() || '未命名待办' }), 400)
  }
  // normalize = MDXEditor 打开时把原文导入再导出一遍的那次 onChange(不是人改的)。不落盘:
  // 它会把 `<!-- 注释 -->`、缩进代码块、列表符号这类按 MDX 方言改写,光打开一条待办文件就变了。
  // 人改了任何一个字之后,导出的才是带这些改写的版本 —— MDXEditor 整篇重序列化,这一步躲不开。
  const onNotesChange = (md: string, normalize: boolean): void => {
    if (normalize) return
    lastMd.current = md
    if (notesTimer.current) clearTimeout(notesTimer.current)
    notesTimer.current = setTimeout(() => patch({ notes: md }), 700)
  }
  /**
   * 删除的两步确认。带**人写的备注**时确认按钮会明说"连备注一起移入回收站",而且**不自动
   * 回弹** —— 3 秒回弹是"点错了就算了"的便利,而这一下影响的是这份数据里最花心思写的那部分
   * (标题时间同步能重建,备注只在你脑子里和这儿),就算软删除后能从回收站恢复,也该等你自己
   * 决定,而不是手滑碰上第二下点击。
   */
  const withNotes = hasUserNotes(task)
  const armDelete = (): void => {
    setConfirmDel(true)
    if (delTimer.current) clearTimeout(delTimer.current)
    if (!withNotes) delTimer.current = setTimeout(() => setConfirmDel(false), 3000)
  }

  // Persist a pasted/inserted image to the content-addressed store; return its selena-img:
  // URL for MDXEditor to embed. Used for the toolbar image button AND paste/drop.
  const imageUploadHandler = async (file: File): Promise<string> => {
    const input = await fileToInput(file)
    if (!input) throw new Error('unsupported image')
    const [ref] = await window.api.images.save([input])
    if (!ref?.id) throw new Error('image save failed')
    return imageIdUrl(ref.id)
  }

  const rec = task.recurrence
  const src = sourceMeta(task.source)
  const SrcIcon = src.icon
  // 外部镜像(会议等):标题/时间/**源头那几枚标签**归源头管(改了会被下一次同步覆写)→ 只读。
  // ⚠️ 不包括"加标签":人自己打的落在 `userTags`,同步不碰,所以会议上也能加(见 addTag)。
  const mirrored = isMirrorTask(task)
  const noun = mirrorNoun(task)
  const owner = task.mirror?.ownerName
  const whenText = fmtDate(task.scheduled)
    ? `${fmtDate(task.scheduled)}${task.scheduledEnd ? `–${fmtTime(task.scheduledEnd)}` : ''}`
    : '未标注时刻'
  const total = taskTotalMs(snapshot.clocks, task.id, now)
  const schedPrefs = useSchedPrefs()
  const dark = isDarkTheme()

  /**
   * 加标签一律落 `userTags`,**不动 `tags`** —— 后者是源头的镜像,对会议来说写进去
   * ① 被 `updateTask` 的 MIRRORED_FIELDS 闸整条拒掉,② 也活不过下一跳同步的整片覆写。
   * 2026-09-18 之前这里就是直接 patch `tags`,于是"给一场会打标签"这件事**根本做不到**,
   * 而界面上没有任何反馈(输入框收下了,刷新就没了)。
   *
   * 去重按**并集**:`#会议` 已经在镜像里了,再手打一次不该长出第二枚。
   */
  const userTags = task.userTags ?? []
  // 已经在 `tags`/`userTags` 里的自动标签不再单独显示一枚:同一个词摆两遍(一遍可删、一遍可收下)
  // 读不出任何意思。这种重复是会发生的 —— 用户手打的词和秘书猜的词撞上很正常。
  const autoTags = (task.autoTags ?? []).filter((t) => !taskTags(task).includes(t))
  /**
   * 被否掉的词。**已经自己打上去的就不再列** —— 那意味着他后来改了主意、亲手把这个词加了回来,
   * 再在下面挂一枚「否掉的」只会自相矛盾。
   */
  const rejectedTags = (task.autoTagsRejected ?? []).filter((t) => !taskTags(task).includes(t))
  /**
   * 那排「+词」快捷按钮的词表 —— **待办自己的**,按词频从高到低。
   *
   * ⚠️ 2026-09-19 之前这里喂的是 `presetTags`,也就是**会话**那张表
   * (`['笔记','待办','技术问答','运维排查','文件整理']`,设置→待办→预设标签)。于是同一个面板上,
   * 秘书猜的词和给你点的词来自两张互不相干的表:点一个「+技术问答」不但和这池子里的词对不上,
   * 还会经由 `suggestTags` 喂回模型 —— 你以为在顺手补一个标签,实际是在往词表里掺沙子。
   * 现在两边同一个 `suggestTags`(shared/tasks.ts),点它就是在**加固**已有的词。
   *
   * 已否掉的词不列:它就在下面那行「否掉的」里挂着(点 ↩ 放回建议)。同一个词在相邻两行
   * 各是一个意思,读起来只会是"这到底算不算被否了"。
   */
  const vocab = suggestTags(snapshot.tasks).filter(
    (t) => !taskTags(task).includes(t) && !autoTags.includes(t) && !rejectedTags.includes(t)
  )
  const addTag = (raw: string): void => {
    const t = raw.trim().replace(/^#/, '').slice(0, 24)
    if (t && !taskTags(task).includes(t)) patch({ userTags: [...userTags, t] })
    setTagInput('')
  }

  return (
    <div className="tv-d-inner">
      <div className="tv-d-head">
        {/* 标题和折叠开关搬到这一行(2026-09-18):标题**不跟着折叠消失**——切换到别的待办、
            回来一眼要认得是哪一条,折起来的时候更是如此(那正是折叠最常开着的状态)。
            那句"会议详情·备注和标签可编辑"/"待办详情·可编辑"提示语去掉了:折进这一行
            放不下这么长的文案,而且这句话本来就是可以从上下文猜出来的。 */}
        {mirrored ? (
          <>
            <div className="tv-title-ro" title={task.title}>{task.title}</div>
            {/* 「只读」紧跟标题:标题、时间、源头标签这三样改不了,第一眼就该知道,不该等手伸过去
                才发现点不动。原因那段话(2026-11-14 之前常驻两行)收到这颗后面 —— 待办池里几乎
                全是会议,那两行在每一场会的详情里都原样摆着,看第二遍起就只是占地方。 */}
            <button
              type="button"
              className={`tv-d-ro${roWhy ? ' is-on' : ''}`}
              aria-expanded={roWhy}
              title={roWhy ? '收起说明' : `标题、时间和标签由${owner ? `${owner}上` : '源头'}这场${noun}决定 —— 点开看为什么`}
              onClick={() => setRoWhy((v) => !v)}
            >
              只读 <span aria-hidden="true">ⓘ</span>
            </button>
          </>
        ) : (
          <input ref={titleRef} className="tv-title-in" value={title} placeholder="待办标题" onChange={(e) => onTitle(e.target.value)} onBlur={() => patch({ title: title.trim() || '未命名待办' })} />
        )}
        <button
          type="button"
          className="tv-fields-toggle"
          onClick={toggleFieldsOpen}
          aria-expanded={fieldsOpen}
          title={fieldsOpen ? '把状态 / 计划 / 标签这几行折起来(标题和备注留着)' : '展开状态 / 计划 / 标签这几行'}
        >
          <span className="tv-sect-chev">{fieldsOpen ? '▾' : '▸'}</span>
          {fieldsOpen ? '收起' : '展开'}
        </button>
        {/* 会议也给「删除」,但确认那一步要**说实话**:会议还在源头上的话,下一次同步会把它建
            回来。曾经想过干脆不给这颗按钮(反正会回来),但那条路走不通 —— 会议取消后如果你写过
            备注,自动清理刻意不会删它(见 main/task-mirror.ts 的 pruneMirror),那时唯一的出口就是
            这里。给一颗说清后果的按钮,比给一条"请自己去删"却无处可删的提示诚实。 */}
        {confirmDel ? (
          <>
            <button
              className="tv-d-del is-confirm"
              title={
                withNotes
                  ? '备注也会一起移入回收站,可以在回收站里恢复'
                  : mirrored
                    ? `${owner ? `${owner}上` : '源头'}这条${noun}还在的话,下一次同步会把它建回来;回收站里也能找回`
                    : undefined
              }
              onClick={() => { trashTask(task); onClose() }}
            >
              {withNotes ? '连备注一起移入回收站' : '移入回收站'}
            </button>
            <button className="tv-d-del" onClick={() => setConfirmDel(false)}>取消</button>
          </>
        ) : (
          <button className="tv-d-del" title={mirrored ? `把这条${noun}移入回收站` : '移入回收站,可以恢复'} onClick={armDelete}>删除</button>
        )}
        {/* 叫「关闭详情」不叫「收起」:左边那颗折叠开关已经叫收起了,两颗同名的按钮挨着,
            读屏和悬停都分不出哪颗是折字段、哪颗是关整块(2026-11-14)。 */}
        <button className="tv-d-x" aria-label="关闭详情" title="关闭详情(Esc)" onClick={onClose}>×</button>
      </div>

      <div className="tv-d-meta">
        {/* 标题挪到了上面 `.tv-d-head` 那一行,和折叠开关并排、不受这个开关影响——
            这儿往下才是"折起来会先没看见"的那一段:状态/计划/标签/备注小字这些。
            默认展开(用户 2026-09-18 选的档),开合记在 localStorage:这个组件按 task.id 重挂载,
            不落盘的话切一条待办就把选择忘了。 */}
        {/* 为什么改不了要**说得清**,不然读者只会以为界面坏了 —— 入口是标题旁那颗「只读 ⓘ」,
            点开才摊这段(见 roWhy)。摆在折叠段**外面**、紧贴标题下:字段折起来时点那颗也得有反应,
            而且答案就该出现在问题旁边。 */}
        {mirrored && roWhy && (
          <p className="tv-d-hint">
            标题、时间和标签由{owner ? `${owner}上` : '源头'}这条{noun}决定,在这儿改会在下一次同步被覆盖回去 —— {mirrorEditHint(task)}。
            打勾完成、改状态、计时和下面的备注都照常可用。
          </p>
        )}
        {fieldsOpen && (
        <>
        <div className="tv-fields">
          <div className="tv-frow">
            <span className="tv-frow__k">状态</span>
            <div className="tv-states">
              {workflow.active.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`tv-st ${stateClass(s, workflow)}${task.state === s ? ' is-on' : ''}`}
                  onClick={() => setState(s)}
                >
                  {s}
                </button>
              ))}
              {/* 活跃态 ┊ 完成态:一条竖发丝。完成不只是"第五个状态" —— 它换一档语义,
                  而且第一个完成态还会推进重复(见 setState)。 */}
              {workflow.done.length > 0 && <span className="tv-states__sep" aria-hidden="true" />}
              {workflow.done.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`tv-st ${stateClass(s, workflow)}${task.state === s ? ' is-on' : ''}`}
                  onClick={() => setState(s)}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
          {/* 优先级(org 的 `[#A]`)。紧挨状态那一行 —— 两者在 org 的行里就是邻居
              (`** TODO [#A] 交周报`),而且都是"这条待办有多要紧"那一类的元数据。
              ⚠️ 「清除」是**第四颗按钮**,不是"再点一次 B":它俩在排序上等价(没标 ≡ B,见
                 shared/tasks 的 priorityRank),但在表达上不是一回事 —— 显式标 B = "我看过了,
                 就是中间那档";没标 = 还没判过。把清除画成 B 的 toggle 就把这两件事合并了。
              ⚠️ 会议也标得上:优先级是人的判断,源头那边没有这个概念,不在 MIRRORED_FIELDS 里
                 (所以这儿**不判 `mirrored`**,同「等别人」那一行)。 */}
          <div className="tv-frow">
            <span className="tv-frow__k">优先级</span>
            <div className="tv-prios">
              {PRIORITIES.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`tv-prio-pick tv-prio--${p.toLowerCase()}${task.priority === p ? ' is-on' : ''}`}
                  onClick={() => patch({ priority: p })}
                >
                  #{p}
                </button>
              ))}
              <button
                type="button"
                className={`tv-prio-pick tv-prio--none${task.priority ? '' : ' is-on'}`}
                title="不标优先级 —— 排序上等同 B,行上不画记号"
                // ⚠️ `null` 而不是 undefined:主进程用 `'priority' in o` 判断这次补丁碰没碰这个
                //    字段,undefined 会被 JSON 序列化整个丢掉 —— 于是"清除"变成"什么都没发生"。
                //    同上面 setWhen 那条,`string | undefined` 装不下 null 所以要 cast 一次。
                onClick={() => patch({ priority: null } as unknown as Partial<OrgTask>)}
              >
                不标
              </button>
            </div>
          </div>
          {/* 排期三行(项目 / 预估 / 跨天),2026-11-09。紧跟优先级:三者都是"这件事怎么排"的元数据。 */}
          <SchedDetailRows task={task} projects={schedPrefs.projects} spentMs={total} />
          {/* 「等别人」自成一行,**不混进上面那排状态 chips** —— 它和"做完了没有"是两个正交的轴
              (见 shared/tasks.ts 的 `OrgTask.waiting`)。摆进那一排就读作"第三个状态",而一件
              在等别人的事仍然是一条待办。会议也能标:这是人标的旗子,同步不碰它。 */}
          <div className="tv-frow">
            <span className="tv-frow__k">等别人</span>
            <button
              type="button"
              className={`tv-st is-waiting${isWaitingTask(task) ? ' is-on' : ''}`}
              title={isWaitingTask(task) ? '点一下取消' : '标记「在等别人」(已交办 / 等回话 / 等审批 / 等交付)'}
              onClick={() => patch({ waiting: !isWaitingTask(task) } as unknown as Partial<OrgTask>)}
            >
              {isWaitingTask(task) ? '在等别人' : '没在等'}
            </button>
          </div>
          {/* 全天会议没有具体时刻(解析不出开始时间的也一样)—— 空着一片粗体读不出是"没有"还是
              "坏了",所以 whenText 明说。 */}
          {mirrored ? (
            <div className="tv-frow">
              <span className="tv-frow__k">时间</span>
              <b className="tv-frow__ro">{whenText}</b>
            </div>
          ) : (
            <>
              <WhenRow label="计划" field="scheduled" value={task.scheduled} onChange={(v) => setWhen('scheduled', v)} />
              <WhenRow label="截止" field="deadline" value={task.deadline} onChange={(v) => setWhen('deadline', v)} />
              <RecurrenceRows rec={rec} onChange={(r) => patch({ recurrence: r })} />
            </>
          )}
        </div>
        {/* 会议信息(地点/会议链接/日程说明)—— 源头带来的,只读、每次同步覆写。和下面那块「备注」
            分开摆是这次的关键:备注只有人写,机器一个字都不碰。链接由 LinkLayer 统一接管(document
            捕获阶段委托),所以这里裸 <a> 就行,不需要自己接 onClick。 */}
        {mirrored && (task.room || task.sourceInfo) && (
          <div className="tv-srcinfo">
            <span className="tv-srcinfo__label">会议信息</span>
            <span className="tv-srcinfo__body">
              {/* 会议室摆第一行、给**完整**名(清单行里是缩过的短名,这儿有地方) */}
              {task.room && (
                <span className="tv-srcinfo__room">
                  <span className="tv-srcinfo__room-k">会议室</span>
                  {task.room}
                </span>
              )}
              {task.sourceInfo && (
                <span>
                  {task.sourceInfo.split(/(https?:\/\/[^\s·]+)/).map((part, i) =>
                    /^https?:\/\//.test(part) ? (
                      <a key={i} href={part}>{part}</a>
                    ) : (
                      part
                    )
                  )}
                </span>
              )}
            </span>
          </div>
        )}
        <div className="tv-tags-edit">
          {/* 插件声明的图章:图章 + 一句话,而不是一枚文字标签。这里的标签是**只读**的(镜像待办的
              标签归源头管),一枚点不动、也删不掉的标签只会让人去找那个 × ——
              而它其实不是"你给这条打的标",是插件替你确认过的一个事实。 */}
          {stamps.map((s) => (
            <span key={s.tag} className="tv-signed tv-signed--line" title={s.hint ?? s.label}>
              <IconStampGlyph />
              {s.label}
            </span>
          ))}
          {/* 镜像标签(源头那一份)。会议的这几枚**刻意不给 ×** —— 删了下一跳同步就贴回来,
              一颗按下去没反应的按钮比没有更坏。手动待办的 `tags` 没这个问题,照旧可删。 */}
          {task.tags.filter((t) => !isStampedTag(t, stamps)).map((t) =>
            mirrored ? (
              <span key={t} className="tv-tag" title="这枚标签归日历那边管,删不掉">#{t}</span>
            ) : (
              <span key={t} className="tv-tag is-ed">#{t}<button aria-label="移除" onClick={() => patch({ tags: task.tags.filter((x) => x !== t) })}>×</button></span>
            )
          )}
          {/* 人自己加的 —— 同步一个字都不碰,所以**会议上也能删**。 */}
          {userTags.map((t) => (
            <span key={`u-${t}`} className="tv-tag is-ed">#{t}<button aria-label="移除" onClick={() => patch({ userTags: userTags.filter((x) => x !== t) })}>×</button></span>
          ))}
          {/* 秘书猜的、还没被认领的 —— 点字本体 = 收下(搬进 `userTags`),点 × = 否掉
              (进 `autoTagsRejected`,那条指纹以后不再判)。用户 2026-09-18 在
              比稿页上挑的 I2 档。
              ⚠️ 已知代价、用户认过的:它和上面人工标签的形状**完全一样**(文字 + ×),而人工标签
                 点字什么也不会发生 —— 同一个形状两种行为。能补的只有可发现性:这枚给
                 `cursor:pointer` 和 title,人工那枚两样都没有。 */}
          {autoTags.map((t) => (
            <span key={`a-${t}`} className="tv-tag is-ed is-auto">
              <button className="tv-tag-accept" title={`收下「${t}」—— 收下之后它就是你自己的标签了`}
                onClick={() => patch(acceptAutoTag(task, t))}>#{t}</button>
              <button aria-label="否掉" title="否掉 —— 以后不再给这条待办猜这个词"
                onClick={() => patch(rejectAutoTag(task, t))}>×</button>
            </span>
          ))}
          {/* 输入框对会议也开着(2026-09-18 起):以前 `mirrored` 把它整个藏了,于是一场会
              永远只能带着日历给的那枚 `#会议`,自己想按项目打标签无路可走。 */}
          <input ref={tagIn} className="tv-tagin" value={tagInput} placeholder="加标签…" onChange={(e) => setTagInput(e.target.value)}
            onKeyDown={(e) => {
              // 组字中的 ⏎ 是给输入法选词的,吃掉就把半截拼音加成了标签。
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') { e.preventDefault(); addTag(tagInput) }
            }} />
          {vocab.slice(0, 6).map((t) => (
            <button key={t} className="tv-tag is-preset" title="你这些待办里已经在用的词 —— 点一下加到这条上"
              onClick={() => addTag(t)}>+{t}</button>
          ))}
        </div>
        {/* 否掉的词 —— 常驻一行,不是那种几秒就消失的撤销提示。
            ⚠️ 理由是**几何**:`×` 就贴在"点一下 = 收下"的那个词旁边,这正是最容易点错、
               而且当场看不出来的形状(两边都是"这枚标签没了")。给一个会过期的撤销,等于
               让人以为能反悔、真去找的时候已经没了 —— 比不给更坏。
            ⚠️ 撤销 ≠ 重判:词回到 `autoTags`(重新变成一条待认领的建议),而这一组在
               `pendingGroups` 眼里照旧算判过,不会因此多烧一次模型。 */}
        {rejectedTags.length > 0 && (
          <div className="tv-tags-rejected">
            <span className="tv-tags-rejected__k" title="你按过 × 的词。助理不会再给这条待办猜它们。">否掉的</span>
            {rejectedTags.map((t) => (
              <button
                key={`r-${t}`}
                className="tv-tag is-rejected"
                title={`把「${t}」放回建议里 —— 回到你按 × 之前那一刻,不是直接收下`}
                onClick={() => patch(unrejectAutoTag(task, t))}
              >
                {/* `↩︎` 带 U+FE0E 文本呈现选择符 —— 裸的 U+21A9 会被 Chromium 回退到
                    Noto Color Emoji,在小字里变成一颗彩色方块。详见 md-block-edit.tsx 那条注释。 */}
                #{t} ↩︎
              </button>
            ))}
          </div>
        )}
        <div className="tv-src-line">
          {/* 自成一个类而**不复用清单行的 `.tv-src`** —— 那个现在是行首 16×16 的固定槽位,
              而这儿是"图标 + 名字"的胶囊,套进去文字会被挤没。 */}
          来源:<span className="tv-src-pill" style={{ color: sourceTint(src.tone), background: `color-mix(in srgb, ${sourceTint(src.tone)} 14%, transparent)` }}>
            <SrcIcon />{src.label}
          </span>
          <span className="tv-acc-line">累计计时 {fmtDuration(total)}</span>
        </div>
        </>
        )}
      </div>

      {/* 外部集成的那一节:由集成通过通用插槽给内容,拔掉集成这一块整个消失。 */}
      <TaskIntegrations taskId={task.id} />

      <div className="tv-note" ref={noteBox}>
        {/* 会议才标这一行:同一个面板里现在有两块文字(上面只读的「会议信息」+ 这块),不点明
            "这块是你写的、同步不会碰"就分不出谁归谁。普通待办只有一块,标了是废话。
            跟着 `fieldsOpen` 一起折(2026-09-18):折叠图的就是把这整片让给编辑器,
            这一行占的高度和上面「会议信息」是一回事,留着就白折了一部分。 */}
        {mirrored && fieldsOpen && <span className="tv-note__label">备注(你写的,同步不会覆盖)</span>}
        <MDXEditor
          markdown={task.notes ?? ''}
          onChange={onNotesChange}
          contentEditableClassName="tv-mdx-body"
          className={`tv-mdx${dark ? ' dark-theme' : ''}`}
          lexicalTheme={lexicalTheme}
          plugins={[
            toolbarPlugin({
              toolbarContents: () => (
                // 富文本/Markdown 源码切换(DiffSourceToggleWrapper)裹住其余全部按钮——
                // 它只在 rich-text 视图下渲染 children,切到 source 就换成一块源码文本框,
                // 官方组件的用法就是这样包一整圈,不是加在旁边的一个按钮。
                <DiffSourceToggleWrapper options={['rich-text', 'source']}>
                  <UndoRedo />
                  <Separator />
                  <BoldItalicUnderlineToggles />
                  {/* 删除线/上下标、行内代码、背景高亮——这四个组件 @mdxeditor/editor 里本来就有,
                      之前的工具栏没接,不是库做不到(2026-09-18 跟 Vditor 逐项比过一遍工具栏才发现)。 */}
                  <StrikeThroughSupSubToggles />
                  <CodeToggle />
                  <HighlightToggle />
                  <ListsToggle />
                  <Separator />
                  <BlockTypeSelect />
                  <CreateLink />
                  <InsertImage />
                  <Separator />
                  <InsertTable />
                  <InsertCodeBlock />
                  <InsertThematicBreak />
                </DiffSourceToggleWrapper>
              )
            }),
            diffSourcePlugin(),
            headingsPlugin(),
            listsPlugin(),
            mdxListStartPlugin(),
            mdxCjkTildePlugin(),
            mdxStrayLtPlugin(),
            quotePlugin(),
            thematicBreakPlugin(),
            linkPlugin(),
            linkDialogPlugin(),
            imagePlugin({ imageUploadHandler }),
            tablePlugin(),
            codeBlockPlugin({ defaultCodeBlockLanguage: 'text' }),
            codeMirrorPlugin({
              codeMirrorExtensions: NOTE_CM_EXTENSIONS,
              codeBlockLanguages: { text: 'Text', js: 'JavaScript', ts: 'TypeScript', bash: 'Shell', json: 'JSON', py: 'Python', css: 'CSS', html: 'HTML', swift: 'Swift', objc: 'Objective-C', kotlin: 'Kotlin', c: 'C', cpp: 'C++', rust: 'Rust' }
            }),
            markdownShortcutPlugin(),
            mdxEmacsKillPlugin()
          ]}
        />
      </div>
    </div>
  )
}
