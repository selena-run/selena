// ✦ 秘书 hub —— 从 settings.tsx 搬出来(P2-1 之后的 P2-2,2026-09-05)。纯移动,行为不变:
// `ButlerHub` 本体 + 它专属的一整串 helper 组件(ButlerToolCard/ButlerTaskCard/
// ButlerComposerField/ButlerThumbs/ButlerAttChips/ButlerTaskRow/
// AttentionRow/ButlerTodos/ButlerTimeline/ButlerPendingRow/ButlerPendingSection/
// ButlerSessionBar/renderButlerItem/ButlerSection/ReplyDraftRow/ButlerBriefChips/
// ButlerConsoleDeck,原来就只服务这一个组件,一并搬过来)。
//
// 当时 `fmtWhen` 留在 settings.tsx 没搬(理由是 ButlerSettings 也要用,搬过来会变成两份
// 实现各自维护),这里从 './settings' import 回来。App.tsx 的 import 路径已经从 `./settings`
// 改成 `./butler-hub`。
//
// P3-3(2026-09-05)settings.tsx 按面板拆文件之后,ButlerSettings 自己也搬去了
// butler-settings.tsx —— fmtWhen 继续放 settings.tsx 就会变成
// butler-settings.tsx → settings.tsx → butler-settings.tsx 的真实循环 import,
// 所以 fmtWhen 跟着挪到了 settings-shared.ts(这边和 butler-settings.tsx 都从那儿 import)。
// `useEscClose`(NotificationCenter 用的那个例外)当时不受影响、继续留在 settings.tsx;
// 2026-09-21 它搬到了 floater.ts —— 它本来就是浮层统一壳的一层具名皮,不是设置页的东西。
//
// 「重复订阅」备忘(计划文档 P2-2 提到的那条):这个组件里对 `tasks.onChange`
// 的订阅目前还是它自己独立的一份(和 useTasks.ts 各订一次、各自 fold 同一份
// applyTaskEvent),没有在这次纯移动里合并——那是个小改动但仍然是**行为改动**,
// 留到下一次单独提交去做,不跟这次"文件搬家不改行为"的提交混在一起。
// `agent.onEvent` 那条订阅重复更深(App.tsx 自己也订了一份、用途完全不同——历史回填
// 机制都不一样),这次也没有动,原因和方案见提交信息。

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { boundKeyLabel, eventSignature, kbRef, MarkdownView, TaskCheck, IconCheck, TodoMark, todoText } from './ui-shared'
import { consumeArgDigit, consumeListArg, emacsCommandFor, isearchCommandFor, runEmacsInField } from './emacs-keys'
import { isearchBy } from './isearch'
import { configureDabbrev } from './dabbrev'
import { spoken } from './swoop'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { prefersStill } from './motion'
import { applyEvent, attachmentKey, attachmentMeta, buildWireText, emptyTab, findDupSectionKeys, groupSections, imageSrc, linesToChatItems, tlClassFor } from './chat-log'
// 拖 / 粘进来的文件怎么分类 —— 和主对话共用这一份(见 file-intake.ts 的文件头)。
import { ATTS_CAP, IMAGES_CAP, hasFiles, intakeFiles, routePicked, skipNotice, type Intake } from './file-intake'
// 应用内部那条拖拽(代码面板的文件树 / 会话里的文件名 → 输入框)。秘书这两块投放区和主对话
// 用的是同一份约定,见 file-drag.ts 的头注。
import { hasInternalFileDrag, readFileDrag } from './file-drag'
import { Avatar } from './butler-avatar'
import {
  IconArrowRightGlyph,
  IconChatGlyph,
  IconCheckGlyph,
  IconStampGlyph,
  IconClockGlyph,
  IconCodeGlyph,
  IconGlobeGlyph,
  IconPencilGlyph,
  IconPlayGlyph,
  IconPushGlyph,
  IconSearchGlyph,
  IconStopGlyph,
  IconStopwatchGlyph,
  IconVideoGlyph,
  IconXGlyph
} from './glyphs'
import { useVoiceControl } from './voice-control'
import { useEmacsPaging } from './emacs-scroll'
import { bottomMoved, followHold, pageDirOf, wheelDeaf } from './follow-hold'
import { shouldYield } from './use-keymap'
import { message, onMessage } from './echo'
import { onMinibufferOpen } from './minibuffer'
import { flipHistory, type HistoryWalk } from './composer-history'
import { IntegAttentionAction } from './integrations'
import type { HangerChoice, SkinId } from '../../shared/store'
// 风格包(skin)清单——设置页据此渲染选项、按 manifest 的 modes 给不支持的明暗按钮置灰
// (设计文档 §3 取舍②、§15 ⑤)。清单本身的三处对齐纪律见 skins/index.ts 的头注。
import { brandOf, butlerShellOf, useSkinCatalogVersion } from './skins'
import { useMyName } from './use-profile'
import { HangerRig } from './butler-hanger'
import type { ChipCtx, ChipDef, ChipUses } from './butler-chips'
import { chipPoolWith, chipSeedOf, labelOf, noteUse, pickChips } from './butler-chips'
import type { PluginChipView } from '../../shared/plugins'
import { fitRows } from './butler-fit'
import type { MemoryItem } from '../../shared/memory'
import { MEMORY_KIND_NAMES } from '../../shared/memory'
import type { AgentEvent, ImageInput, TodoItem } from '../../shared/agent'
import type { OrgTask, TasksSnapshot } from '../../shared/tasks'
import { applyTaskEvent } from '../../shared/tasks'
import type { AttentionAction, AttentionGlyph, AttentionItem, Briefing, ButlerSnapshot, Proposal, ReplyDraft } from '../../shared/butler'
import { ATTENTION_MUTE_MIN, BUTLER_RUN_ID, DEFAULT_PROFILE, isAttentionGlyph, isAttentionTone, isMirrorTask, isValidAttentionAction } from '../../shared/butler'
import { shortRoomName } from '../../shared/meeting-room'
import { backgroundTarget } from '../../shared/engine-binding'
import { engineLabel } from '../../shared/engines'
import { taskStamps } from '../../shared/task-stamps'
import { useTagStamps } from './tag-stamps'
import type { Attachment, ChatItem, Tab } from './chat-types'
import { bucketOf, sourceMeta } from './task-types'
import { replaceIn } from './text-edit'
import { butlerTodayTasks, taskCardUndo } from './butler-hub-tasks'
import { fmtWhen } from './settings-shared'
import { reportDraftCount } from './draft-report'

/** One tool call in the secretary timeline — VS Code CC-style card: a status dot + friendly
 *  label + (on done) a one-line output preview. Butler tools are selena/plugin MCP calls, so
 *  there are no Edit/Write diff cards here. Flowing/glow treatment (E1) rides `is-running`. */
function ButlerToolCard({
  item,
  tasks
}: {
  item: Extract<ChatItem, { kind: 'tool' }>
  tasks?: TasksSnapshot | null
}) {
  const running = !item.done
  const failed = item.isError === true
  // 她动过清单 → 渲染成领域卡(「已记下 · 今天 15:00 ↩撤销」),而不是一行工具名。
  if (item.taskChange && !failed) {
    return <ButlerTaskCard change={item.taskChange} done={item.done} tasks={tasks} />
  }
  return (
    <div className={`butler__tool${running ? ' is-running' : ''}${failed ? ' is-error' : ''}`}>
      <div className="butler__tool-head">
        <span className="butler__tool-dot" aria-hidden="true" />
        <span className="butler__tool-label">{item.label}</span>
      </div>
      {item.output && <div className="butler__tool-out">{item.output.slice(0, 400)}</div>}
    </div>
  )
}

/**
 * 待办类工具的**领域卡**(G4)。数据来自 `tool` 事件带下来的结构化 `taskChange`(主进程从入参
 * 提炼),标题/重复这类只有 id 的情况从待办快照里补。
 *
 * ↩撤销**只出现在反向操作明确的两种**上:新建(删掉它)与完成(退回未完成)。改期/改状态的
 * 旧值不在事件里,给一个"撤销"按钮却回不到原状比没有更糟。撤销走渲染层 IPC(window.api.tasks),
 * **不是**给秘书加删除工具 —— 她那边只有可逆操作(见 butler-tools.ts 文首)。
 */
function ButlerTaskCard({
  change,
  done,
  tasks
}: {
  change: NonNullable<Extract<ChatItem, { kind: 'tool' }>['taskChange']>
  done: boolean
  tasks?: TasksSnapshot | null
}) {
  const [undoneHere, setUndone] = useState(false)
  const now = Date.now()
  const byId = change.taskId ? tasks?.tasks.find((t) => t.id === change.taskId) : undefined
  // 新建的任务在事件里没有 id(入参只有标题)→ 按「标题 + 秘书来源」在快照里认领最新那条。
  const added =
    change.op === 'add' && change.title
      ? [...(tasks?.tasks ?? [])]
          .filter((t) => t.title === change.title && t.source?.kind === 'butler')
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0]
      : undefined
  const target = byId ?? added
  const title = change.title ?? byId?.title ?? '这件事'
  const when = fmtWhen(change.scheduled ?? change.deadline ?? target?.scheduled ?? target?.deadline, now)

  const text = ((): string => {
    switch (change.op) {
      case 'add':
        return `已记下${when ? ` · ${when}` : ''}${change.repeat ? ' · 重复' : ''}`
      case 'complete':
        // 重复的待办被推进后仍是未完成态,时间已经是下一次 → 直接把下次时间说出来。
        return target && when ? `已完成 · 下次 ${when}` : '已完成'
      case 'reschedule':
        return `已改时间${when ? ` · ${when}` : ''}`
      case 'state':
        return `状态改为 ${change.state}`
      case 'clock-in':
        return '开始计时'
      default:
        return '停止计时'
    }
  })()

  // 「已撤销」不只看这张卡的 state —— 新建的那条进了回收站也算(卡片重挂后 state 会丢,见 taskCardUndo)。
  const { undone, canUndo } = taskCardUndo(change.op, target, done, undoneHere)
  const undo = ((): (() => void) | null => {
    if (!canUndo || !target) return null
    if (change.op === 'add') return () => void window.api.tasks.remove(target.id).then(() => setUndone(true))
    if (change.op === 'complete') {
      const active = tasks?.workflow.active?.[0] ?? 'TODO'
      return () => void window.api.tasks.setState(target.id, active).then(() => setUndone(true))
    }
    return null
  })()

  return (
    <div className={`butler__taskcard${done ? '' : ' is-running'}`}>
      <span className="butler__taskcard-mark" aria-hidden="true">
        {change.op === 'complete' ? '✓' : change.op === 'clock-in' || change.op === 'clock-out' ? '⏱' : '＋'}
      </span>
      <span className="butler__taskcard-main">
        <span className="butler__taskcard-title">{title}</span>
        <span className="butler__taskcard-meta">{undone ? '已撤销' : text}</span>
      </span>
      {undo && (
        <button className="butler__taskcard-undo" type="button" onClick={undo}>
          ↩ 撤销
        </button>
      )}
    </div>
  )
}


/**
 * 秘书由谁跑不总等于默认引擎:那一格可以单独选,默认节点在 VM 上时后台也落回本机 Claude。
 * 两者不一样时在输入框上注明一句,不然没登那一家的人看到秘书不回话,查不到原因。
 * 每次窗口拿回焦点重查一次:引擎是在设置页里改的,改完回来就该对上。
 */
function useButlerPlaceholder(): string {
  const [other, setOther] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    const check = (): void => {
      // 查不到就什么都不注;单测里的假 window.api 多半没有这几样。
      Promise.resolve()
        .then(() => Promise.all([window.api.harness.list(), window.api.slotBindings.list(), window.api.model.status(), window.api.account.list()]))
        .then(([harnesses, slots, status, accounts]) => {
          const { runtime } = backgroundTarget({ slot: slots.butler, cfg: status.config, harnesses, accounts })
          const def = harnesses.find((h) => h.isDefault)?.runtime ?? 'claude-code'
          if (alive) setOther(runtime === def ? null : engineLabel(runtime))
        })
        .catch(() => undefined)
    }
    check()
    window.addEventListener('focus', check)
    return () => {
      alive = false
      window.removeEventListener('focus', check)
    }
  }, [])
  return other ? `和助理说点什么…(助理用的是 ${other})` : '和助理说点什么…'
}

/** 秘书输入框长高的上限(px)。和 styles.css 的 .butler-drawer__composer .butler__input
 *  max-height 是同一个数,改一处要改两处。 */
const COMPOSER_MAX_H = 150

/**
 * 秘书的输入框 —— **收起态那条 bar 和展开态的输入区用的是同一个组件**(2026-08-17)。
 *
 * 原先收起态是另一个手搓的 <textarea>:没有 onPaste(粘不了图)、没有 emacs 键族、字号还小
 * 一号(fs-sm vs fs-md)、自己一套边框底色。两处各写一遍的代价就是这样一点点走散 —— 用户
 * 2026-08-17 报的正是「折叠状态下粘不了图」。合成一份之后粘贴、发送键、emacs 命令都只有一处
 * 实现,皮也只有 `.butler__input` 一套。
 *
 * 两态的差别只剩 props:
 *   · `title` —— 空着按回车一个是展开、一个是收起,提示文案不一样;
 *   · `oneLine` —— 收起态一行到底(56px 的 bar 放不下第二行,长文靠展开后那个大框写),
 *     顺带留着 `.butler-drawer__barinput` 这个类名:e2e 靠它区分"焦点落在哪个框"。
 */
function ButlerComposerField({
  fieldRef,
  value,
  onValue,
  title,
  sendSig,
  onSendKey,
  onHistory,
  onFiles,
  oneLine
}: {
  fieldRef: React.RefObject<HTMLTextAreaElement | null>
  value: string
  onValue: (v: string) => void
  title: string
  /** 发送键当前的签名(设置→快捷键,和主对话同一个键)。 */
  sendSig: string
  onSendKey: () => void
  /** ⌥P / ⌥N:翻这段对话里发过的话(1 = 更早,-1 = 更近)。 */
  onHistory: (el: HTMLTextAreaElement, dir: 1 | -1) => void
  /** 粘进来的文件(图片和文本都收)。拖入挂在外面那块 —— 见调用处。 */
  onFiles: (files: FileList | File[]) => void
  oneLine?: boolean
}): React.JSX.Element {
  const placeholder = useButlerPlaceholder()
  return (
    <textarea
      ref={fieldRef}
      className={`settings__input butler__input${oneLine ? ' butler-drawer__barinput' : ''}`}
      rows={1}
      placeholder={placeholder}
      // 键位说明走悬停提示 —— 单行输入框的占位符放不下,但要查的时候还在。
      title={title}
      value={value}
      onChange={(e) => onValue(e.target.value)}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData.files)
        if (files.length) {
          e.preventDefault()
          void onFiles(files)
        }
      }}
      onKeyDown={(e) => {
        // 发送键位跟随 设置→快捷键(和主对话同一个签名);IME 组合态回车不误发送 ——
        // 中文选字按回车是上屏,不是发送。
        const sig = eventSignature(e.nativeEvent)
        if (sig === sendSig) {
          if (!e.nativeEvent.isComposing) {
            e.preventDefault()
            onSendKey()
          }
        } else if (sig === kbRef.current['composer-history-prev'] || sig === kbRef.current['composer-history-next']) {
          if (!e.nativeEvent.isComposing) {
            e.preventDefault()
            onHistory(e.currentTarget, sig === kbRef.current['composer-history-prev'] ? 1 : -1)
          }
        } else if (consumeArgDigit(e.nativeEvent)) {
          e.preventDefault() // `⌃U 5` 里那个 `5`
        } else {
          // emacs 那一族,与主对话输入框走的是**同一个执行器**(2026-08-14)。
          // 这里 ⌃S 也是逐字找(主对话那边是搜整段对话):秘书的对话没有列表式的搜法。
          const find = isearchCommandFor(e.nativeEvent, 'composer')
          if (find) {
            if (isearchBy(find, { kind: 'field', el: e.currentTarget })) e.preventDefault()
            return
          }
          const cmd = emacsCommandFor(e.nativeEvent, 'composer')
          if (cmd && runEmacsInField(cmd, e.currentTarget)) e.preventDefault()
        }
      }}
    />
  )
}

/** 待发送图片的缩略图 —— 同样两态共用:折叠态粘进来的图必须看得见,否则"粘上了没有"
 *  只能靠猜(而且它和展开态是同一份 `pendingImages`,展开之后就是同一批图)。 */
function ButlerThumbs({
  images,
  onRemove
}: {
  images: ImageInput[]
  onRemove: (i: number) => void
}): React.JSX.Element | null {
  if (!images.length) return null
  return (
    <div className="composer__thumbs butler__thumbs">
      {images.map((im, i) => (
        <div className="composer__thumb" key={i}>
          <img src={imageSrc(im)} alt="待发送图片" />
          <button type="button" className="composer__thumb-x" aria-label="移除图片" onClick={() => onRemove(i)}>
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

/**
 * 待发送附件的 chip 行 —— 和 ButlerThumbs 一样两态共用。
 *
 * 复用主对话那套 `.composer__chip*` 类名(不另起一套):这两处是同一件东西的同一种表达,
 * 皮走散过一次的代价见 ButlerComposerField 头上那段(折叠态粘不了图)。
 * 秘书这边的附件只有 `upload-text` 一种(她不属于任何项目),所以 chip 上显示文件名。
 */
function ButlerAttChips({
  atts,
  onRemove
}: {
  atts: Attachment[]
  onRemove: (key: string) => void
}): React.JSX.Element | null {
  if (!atts.length) return null
  return (
    <div className="composer__attachments butler__attachments">
      {atts.map((a) => {
        const key = attachmentKey(a)
        const name = a.kind === 'upload-text' ? a.name : a.path
        return (
          <span className="composer__chip" key={key} title={name}>
            <span className="composer__chip-name">{name}</span>
            {a.kind === 'upload-text' && a.truncated && <span className="composer__chip-note">节选</span>}
            <button type="button" className="composer__chip-x" aria-label="移除附件" onClick={() => onRemove(key)}>
              ×
            </button>
          </span>
        )
      })}
    </div>
  )
}

/** 简报条目「看过了」淡出的时长(ms)。和 styles.css `.butler-brief__item.is-read` 的
 *  transition 是同一个数 —— 这边短了行会"啪"地跳掉,长了点完像没反应。 */
const BRIEF_FADE_MS = 180

/** 明天的同一时刻(没有原时刻就用明天 09:00)——「顺延一天」用。 */
function tomorrowOf(base: string | undefined): string {
  const d = base ? new Date(base) : null
  const t = new Date()
  t.setDate(t.getDate() + 1)
  if (d && Number.isFinite(d.getTime())) t.setHours(d.getHours(), d.getMinutes(), 0, 0)
  else t.setHours(9, 0, 0, 0)
  return t.toISOString()
}

/**
 * 抽屉里的「今天」极简行。**刻意不复用 [task-row.tsx](task-row.tsx) 的 TaskRow** —— 那个带
 * 选中/累计时长的语义,在这块固定窄浮层里全是多余;这里只要 来源 + 标题 +
 * 时间 + ✓完成 + 开始计时 + 顺延一天,重活留给待办那一层(`.tasks-stage`)。
 *
 * 来源图标是 2026-08-01 补的(用户提的)。原先这儿刻意什么都不显示,理由是「来源 ribbon 在窄浮层里
 * 多余」—— 那条理由随 ribbon 一起作废了:ribbon 只是一道色条(得先学会哪个色是哪个),而现在
 * 这枚图标直接说得出是哪一个;这一节恰恰混着会议 / 她挑的 / 你自己记的三种来源。
 *
 * 镜像来的(会议等)**不给 →明天**:它的时间归源头,顺延只会在下一次同步被覆盖
 * 回去 —— 一颗"按了像成功了、过会儿自己变回去"的按钮比没有这颗按钮糟得多(`isMirrorTask`
 * 的注释里有完整机制)。会议要改期得去源头改会议本身,那通常还要跟参会人确认,不是这一行能办的
 * 事。✓完成 仍然给:同步不碰状态,勾掉就是勾掉了。
 */
function ButlerTaskRow({ task, now, running }: { task: OrgTask; now: number; running: boolean }) {
  const when = fmtWhen(task.scheduled ?? task.deadline, now)
  const overdue = bucketOf(task, now) === 'overdue'
  const canDefer = !isMirrorTask(task)
  const src = sourceMeta(task.source)
  const SrcIcon = src.icon
  const stamps = taskStamps(task, useTagStamps())
  return (
    <li className={`butler__today-row${overdue ? ' is-overdue' : ''}`}>
      {/* 完成键 —— 与待办清单行**同一枚组件**(ui-shared 的 TaskCheck)。这儿原先是一个裸的
          文本 ✓ 且恒显,读起来像"已经完成了",其实是"点我完成"。
          ⚠️ 它的三档色由 `.butler-drawer .taskcheck` 覆盖成写死的浅色值 —— 这块玻璃卡恒浅、
          不跟应用主题走(同 `.butler__today-src` 那个坑)。 */}
      <TaskCheck
        className="butler__today-check"
        done={false}
        label="完成(重复的待办会推进到下一次)"
        onClick={() => void window.api.tasks.complete(task.id)}
      />
      {/* 来源 —— 位置与待办清单行一致(完成键之后、标题之前),同一枚图标同一档色:这两处
          讲的是同一件事,画得不一样读者就会以为是两件事。
          ⚠️ 色**必须走 class**,不能像清单那样内联 `sourceTint()` —— 这块玻璃卡是恒浅的、
          不跟应用主题走,而 `--info` 在深色主题下是提亮过的 #3f8cff,压上去会发虚
          (`.butler-drawer .butler__today-src` 那条覆盖给的是浅色档)。 */}
      <span className={`butler__today-src is-${src.tone}`} title={src.label}>
        <SrcIcon size={16} />
      </span>
      <span className="butler__today-title">{task.title}</span>
      {/* 会议室(缩名,完整名进 title)—— 同待办清单行,见 task-row.tsx */}
      {task.room && (
        <span className="butler__today-room" title={task.room}>
          {shortRoomName(task.room)}
        </span>
      )}
      {/* 撑开剩余宽度:标题 + 会议室靠左连成一体,图章/计时/时间靠右(同待办清单行的 .tv-fill)。 */}
      <span className="butler__today-fill" aria-hidden="true" />
      {/* 插件声明的图章(shared/task-stamps.ts):一枚小图章。这一行本来一个标签都不显示(窄浮层),
          不画它这条事实在这儿就完全看不出来 —— 会议室插件盖的那枚图章恰恰是开会前最想确认的一件事。 */}
      {stamps.length > 0 && (
        <span className="butler__today-signed" title={stamps.map((x) => x.label).join('、')}>
          <IconStampGlyph size={16} />
        </span>
      )}
      {running && (
        <span className="butler__today-clock" title="正在计时">
          <IconStopwatchGlyph size={16} />
        </span>
      )}
      {when && <span className="butler__today-when">{when}</span>}
      {/* 行内动作(悬停才出现)。**装在一个盒子里**而不是并排两枚裸按钮:两枚裸按钮之间会吃到行的
          7px gap,加上各自的内边距就是 ~19px 的空档,读起来像两组不相干的东西(用户 2026-08-05 提)。
          盒子自己贴着时间,里头 2px。
          开始/停止计时是同一枚键的两面 —— 会议也给:`→明天` 对会议不给是因为时间归外部日历管、顺延会被
          下次同步覆盖回去,而计时不在同步覆写的字段里(日历同步只写标题/时间/标签),按下去是真的。
          计时是**单一全局时钟**(main/tasks.ts clockIn 会自动把上一条停掉),所以在另一条上点开始
          不会出现两条同时在跑;停止只停这一条(clockOut 带 taskId)。
          两枚都是**一枚字形 + 文字**(2026-08-05 用户:"有操作的按钮都加图标"),与「需要你关注」
          那一行同一档。⚠️ 两枚必须**一起**换:原来是 `▶开始`/`■停止`/`→明天` 三个字符,只把
          →明天 换成 SVG 会在同一个盒子里留下"一枚真图标 + 一枚文字三角"这种更糟的不一致。
          ⚠️ 尺寸给 **13** 而不是全应用默认的 16:药丸自己只有 18px 高(见 CSS 里那个数),16px 的
          字形会顶满、把 11.5px 的文字压成配角。字形与字号是一套,改一个要看另一个。 */}
      <span className="butler__today-acts">
        <button
          className="butler__today-act butler__today-clockbtn"
          type="button"
          title={running ? '停止计时' : '开始计时(会自动停掉正在跑的那条)'}
          aria-label={running ? '停止计时' : '开始计时'}
          onClick={() => void (running ? window.api.tasks.clockOut(task.id) : window.api.tasks.clockIn(task.id))}
        >
          {running ? <IconStopGlyph size={13} /> : <IconPlayGlyph size={13} />}
          {running ? '停止' : '开始'}
        </button>
        {canDefer && (
          <button
            className="butler__today-act butler__today-defer"
            type="button"
            title="顺延到明天"
            aria-label="顺延到明天"
            onClick={() => void window.api.tasks.update(task.id, { scheduled: tomorrowOf(task.scheduled ?? task.deadline) })}
          >
            <IconArrowRightGlyph size={13} />
            明天
          </button>
        )}
      </span>
    </li>
  )
}

/** 通用载体按钮上的字形(固定表 → 组件;没有的字形不画图标,只画字)。 */
const ATTN_GLYPH: Record<AttentionGlyph, (p: { size?: number }) => React.ReactElement> = {
  chat: IconChatGlyph,
  pencil: IconPencilGlyph,
  globe: IconGlobeGlyph,
  search: IconSearchGlyph,
  code: IconCodeGlyph,
  video: IconVideoGlyph,
  check: IconCheck,
  clock: IconClockGlyph
}

/**
 * 外部来源条目上的一颗按钮(`AttentionItem.actions`,插件化 1b 的通用载体)。
 *
 * `open` / `ask` 在这一端办(开链接 / 跟她说);`run` 和 `then` 交回主进程(只交两个 id)。
 * ⚠️ `run` 按下之后必须有**立刻可见的反应**(比如「帮我查原因」她要先思考十几秒,不给反馈就读成
 * "点了没反应",本仓因此被报过一次 bug):按钮当场进禁用态,失败走回显区说出来 —— 静默什么都
 * 不发生是最差的那种(不用 `window.alert`:原生弹窗阻塞整个渲染进程)。
 */
function AttentionActionButton({ item, act, onAsk }: { item: AttentionItem; act: AttentionAction; onAsk: (prompt: string) => void }) {
  const [busy, setBusy] = useState(false)
  const Glyph = isAttentionGlyph(act.glyph) ? ATTN_GLYPH[act.glyph] : undefined
  const press = (): void => {
    if (act.open) window.api.butler.openUrl(act.open)
    else if (act.ask) onAsk(act.ask)
    if (!act.run && !act.then) return
    if (act.run) setBusy(true)
    void window.api.butler.attentionAction(item.id, act.id).then((r) => {
      if (!r.ok) message(`没办成:${r.error}`)
      setBusy(false)
    })
  }
  return (
    <button className="butler__attn-act" type="button" disabled={busy} title={act.title} onClick={press}>
      {Glyph && <Glyph />}
      {busy ? `${act.label}…` : act.label}
    </button>
  )
}

/**
 * 「需要你关注」的一行。每类给的按钮不同 —— 这一节的价值就在于**就地办掉**,而不是"看见了,
 * 再去别处处理"。所有动作都直接调 `window.api.*`(同 ButlerTaskRow,不向 App 回调)。
 *
 * 核心自己的几类(会议 / 待办 / 本地放着没管的活)按 kind 给按钮;外部来源的条目一律
 * `kind:'rule'`,按钮由条目自己的 `actions` 说(核心不认厂商)。会议室插件那一类的二维码面板
 * 暂时还按 kind 画(界面贡献要等插件化第 3 期)。
 *
 * ⚠️ 一条不变式:`kind:'task'` 的条目**不会是镜像来的会议**(那些一律是 `kind:'meeting'`)——
 * 会议的时间归源头管,顺延在这边改不动,所以 →明天 只能出现在真正的待办上。这里判不了(条目里
 * 只有 taskId、没有 source),判据在主进程:`planTaskLeadAlerts` 排除镜像条目、`dueAlert` 把
 * 会议的到点提醒改挂成 meeting(attention-plan.ts,有单测钉住)。
 */
function AttentionRow({
  item,
  onAsk,
  onOpenProject
}: {
  item: AttentionItem
  onAsk: (prompt: string) => void
  onOpenProject?: (projectId: string) => void
}) {
  const api = window.api.butler
  const tone = isAttentionTone(item.tone) ? ` butler__attn-row--tone-${item.tone}` : ''
  return (
    <li className={`butler__attn-row butler__attn-row--${item.kind}${tone}${item.acked ? ' is-acked' : ''}`}>
      <div className="butler__attn-main">
        <span className="butler__attn-title">{item.title}</span>
        {item.meta && <span className="butler__attn-meta">{item.meta}</span>}
      </div>
      <div className="butler__attn-actions">
        {/* 外部集成挂进来的条目:主按钮由集成给(文案 + 动作 id),点了交回主进程。 */}
        {item.integ && <IntegAttentionAction integ={item.integ} />}
        {/* 外部来源的按钮。样式与「稍后 / 知道了」同一档(`butler__attn-act` = 纯文字 + 一枚字形)——
            2026-08-05 用户:"有操作的按钮都加图标"。 */}
        {(item.actions ?? []).filter(isValidAttentionAction).map((act) => (
          <AttentionActionButton key={act.id} item={item} act={act} onAsk={onAsk} />
        ))}
        {item.kind === 'meeting' && item.url && (
          <button
            className="butler__attn-act"
            type="button"
            onClick={() => {
              api.openUrl(item.url as string)
              // 你已经进会了,别再催。少了这句,它会一直挂到会议开始那一刻(planMeetingAlerts 的窗口
              // 是 [now, now+lead])—— 人已经在会议室里,她还在提醒这场会要开始了。
              // ⚠️ 用 snooze 不用 dismiss:会议条目的 id 是 `meeting:<taskId>`,**不带时间维度**
              // (attention-plan 的 meetingAlertId 有解释),而 dismiss 压的是整整 24 小时 ——
              // 点一下「加入会议」就把这条会议静音一天,风险远大于收益。10 分钟正好盖住剩下的提前量,
              // 而会议一开始条目本来就自然消失(窗口右端就是开始时刻)。
              void api.snoozeAttention(item.id)
            }}
          >
            <IconVideoGlyph />
            加入会议
          </button>
        )}
        {/* 「有活放着没管」:唯一有意义的动作就是**到那个项目里去看一眼** —— 提交说明得你自己写,
            而替你写一句「wip」比不提交更糟,所以这里不给「帮我提交」。 */}
        {item.kind === 'local' && item.projectId && onOpenProject && (
          <button
            className="butler__attn-act"
            type="button"
            title="切到那个项目,打开它的代码 tab"
            onClick={() => {
              onOpenProject(item.projectId as string)
              // 你已经去了 = 这条办掉了(同「看消息」那一下)。它不像告警会自己恢复,只要你
              // 到了那儿,再挂着就是在催一件你正在做的事。
              void api.dismissAttention(item.id)
            }}
          >
            <IconCodeGlyph />
            去看看
          </button>
        )}
        {item.kind === 'task' && item.taskId && (
          <button className="butler__attn-act" type="button" onClick={() => void window.api.tasks.complete(item.taskId as string)}>
            <IconCheck />
            完成
          </button>
        )}
        {item.taskId && (
          <button
            className="butler__attn-act"
            type="button"
            title="开始给这件事计时 —— 这条提醒随之收起"
            onClick={() => {
              void window.api.tasks.clockIn(item.taskId as string)
              // 开始做了 = 这条办掉了。少了这一句,点完「计时」它还挂在这儿(2026-08-04 用户实测)——
              // 「我已经在做了你还催我」和「办完了还催我」是同一种烦。✓完成 不用写这一句是因为它
              // 把任务移出了活跃状态、条目自然算不出来了;计时不改状态,所以得显式收起。
              // 顺带把 🔔 里那条(通知的 `src` 就是本条 id)一起算处理完,不然角标空亮着。
              void api.dismissAttention(item.id)
            }}
          >
            <IconStopwatchGlyph />
            计时
          </button>
        )}
        {item.kind === 'task' && item.taskId && (
          <button
            className="butler__attn-act"
            type="button"
            onClick={() => void window.api.tasks.update(item.taskId as string, { scheduled: tomorrowOf(item.at) })}
          >
            <IconArrowRightGlyph />
            明天
          </button>
        )}
        <button className="butler__attn-act" type="button" title="10 分钟后再提醒我" onClick={() => void api.snoozeAttention(item.id)}>
          <IconClockGlyph />
          稍后
        </button>
        {/* 「知道了」刻意**不用对勾** —— 那和「完成」撞,而它并没有把事办掉,只是"别再提醒我"。 */}
        <button className="butler__attn-act" type="button" title="这条不用再提醒" onClick={() => void api.dismissAttention(item.id)}>
          <IconXGlyph />
          知道了
        </button>
      </div>
    </li>
  )
}

/** The agent's task list (SDK TodoWrite) inline in the secretary timeline.
 *  记号走和会话那两处**同一枚** `TodoMark`(2026-08-19 统一)。这里原先是文本字形
 *  `✓ / ✱ / ○`、连方框都没有 —— 同一份数据在应用里画成两个形状,而且字形的墨迹坐在自己的
 *  baseline 上、天然浮在字行上方(`✱` 最明显),正是 `TodoMark` 头注开头劝退的那种写法。 */
function ButlerTodos({ todos }: { todos: TodoItem[] }) {
  return (
    <div className="butler__todos">
      {todos.map((t, i) => (
        <div key={i} className={`butler__todo butler__todo--${t.status}`}>
          <TodoMark status={t.status} />
          {/* 文字单独一层是为了让 `line-through` 只划文字:装饰线从行容器传播下来会**横穿
              那枚 SVG**(旧写法里也在划那个 ✓ 字形,只是一道线穿过一个勾不容易看出来)。 */}
          <span className="butler__todo-text">{todoText(t)}</span>
        </div>
      ))}
    </div>
  )
}

/**
 * 秘书抽屉的时间线 —— **和主对话是同一条**:一节一问,问句是右对齐的气泡,她这一轮做的每一件事
 * (思考 / 办事 / 答复 / 通知)各占一行,行首一颗 7px 的节点,节点之间由一条 1.5px 的竖轨串起来
 * (`.tl` 那一套,见 styles.css「VS Code CC-style timeline」;节点配色走共享的 tlClassFor,
 * 两块屏同一种事件必须是同一颗点)。
 *
 * 轨和点**贴着左缘**(节点中心 x=5.5,整条占 17px),右边整片宽度留给内容 —— 抽屉只有 420px,
 * 这是它和主对话最不一样的地方:主对话可以让内容居中,抽屉里每一像素都得省给正文。
 *
 * ⚠️ 竖轨是 `.tl` 的 `::before/::after` 拼出来的,靠的是 **`.tl + .tl` 相邻**和 `:last-child`:
 *    ① 一节里所有的 `.tl` 必须是**亲兄弟**(所以每节自成一个 `.chat__section`,轨也就不会
 *       跨节连过去 —— 那正是主对话要的"一轮一段轨");
 *    ② 节里**最后一个元素必须是 `.tl`**,否则 `:last-child::after` 不生效,末尾会多垂一截
 *       没有落点的轨。「她正在忙」那条占位因此也做成一行 `.tl`,而不是随手 append 一个 div。
 *    ③ 返回 null 的那些条目(result/summary/checkpoint/model-switch)不能包一层空的 `.tl`,
 *       不然轨上会多出一颗指向空气的点 —— 先算元素、丢掉 null,再包。
 */
function ButlerTimeline({ items, tasks, busy }: { items: readonly ChatItem[]; tasks?: TasksSnapshot | null; busy?: boolean }) {
  const sections = useMemo(() => groupSections(items), [items])
  // dev 专用:和主时间线那枚探针(chat-views.tsx 里 `findDupSectionKeys(sections)` 那处)是同一件
  // 事,这边一直漏着 —— 2026-09-22 补。
  //
  // 为什么这边也得有:设计文档 原来认定「全仓只有主时间线一处用数字 id 当 key」,
  // 那是**错的**,这个组件 780 行也是 `key={it.id}`;而且抽屉用的是它自己那个从 0 起、
  // **永不被存档抬号**的计数器(本文件 `const idCounter = useRef(0)`),id 天然落在几百~几千,
  // 和 2026-08-09 那批 977..1486 的量级对得上 —— 主时间线的计数器恢复后是 5 万往上的。
  // 所以下次再撞号,得让这边也能自己报出「哪一段、哪两条、什么 kind」,而不是又只剩 React
  // 那句光秃秃的 `Encountered two children with the same key`。
  //
  // ⚠️ 这枚探针比 React 灵敏一点:它扫的是 `sec.body` 全量,而下面 `rows` 会先把
  // `renderButlerItem` 返回 null 的条目滤掉。落在被滤掉那些条目上的重复 React 不会报、
  // 它会报 —— 那不是误报,是真的有两条同 id,只是这一版没画出来。
  if (import.meta.env.DEV) {
    const dup = findDupSectionKeys(sections)
    if (dup) console.error(`[ui] 助理抽屉的时间线有重复条目 —— ${dup}`)
  }
  // 她自己起了一轮、还一句话都没说(主动提醒那条路:没有 user 消息 ⇒ 一节都没有)。
  // 不补这一行,面板就是一片空白配一枚「停一下」—— 那读成"卡住了"。
  if (busy && sections.length === 0) return <ButlerPendingSection />
  return (
    <>
      {sections.map((sec, i) => {
        const rows = sec.body
          .map((it) => ({ it, el: renderButlerItem(it, tasks) }))
          .filter((r): r is { it: ChatItem; el: React.JSX.Element } => r.el !== null)
        // 她已经在办事、但这一轮还什么都没吐出来 —— 最后一节补一行「正在忙」,
        // 否则你按完回车面板毫无反应(她的第一条事件可能要几秒才到)。
        const pending = Boolean(busy) && i === sections.length - 1 && rows.length === 0
        if (!sec.user && rows.length === 0 && !pending) return null
        return (
          <div className="chat__section butler__sec" key={sec.key}>
            {sec.user && renderButlerItem(sec.user, tasks)}
            {rows.map(({ it, el }) => (
              <div className={`tl ${tlClassFor(it)}`} key={it.id}>
                <span className="tl__node" aria-hidden="true" />
                <div className="tl__body">{el}</div>
              </div>
            ))}
            {pending && <ButlerPendingRow />}
          </div>
        )
      })}
    </>
  )
}

/** 「她在办事、但还没吐出第一个字」那一行。做成一行 `.tl` 而不是随手一个 div ——
 *  它常常是一节里的最后一个元素,不是 `.tl` 的话 `:last-child::after` 落空,轨会多垂一截。 */
function ButlerPendingRow(): React.JSX.Element {
  return (
    <div className="tl tl--thinking is-running">
      <span className="tl__node" aria-hidden="true" />
      <div className="tl__body">
        <div className="butler__msg butler__msg--assistant butler__msg--pending">助理正在忙…</div>
      </div>
    </div>
  )
}

const ButlerPendingSection = (): React.JSX.Element => (
  <div className="chat__section butler__sec">
    <ButlerPendingRow />
  </div>
)

/**
 * 「继续 / 新会话」那一行 —— 和「停一下」占同一个位置(对话下面、滚动区里面),而且**互斥**:
 * 她正忙的时候切会话是个错的操作,那一刻这儿该是「停一下」。
 *
 * 两颗都只写意图:会话在下一次真的说话时才建,分隔线也在那一刻才出现(见 butler-ipc 的
 * `theSession`)。所以按完什么都不动是**对的**,不是没生效 —— 「继续」够不着上一段时会
 * 在这行里说一句人话,那才是唯一需要即时反馈的情况。
 */
function ButlerSessionBar(): React.JSX.Element {
  const [hint, setHint] = useState('')
  return (
    <div className="butler__sessbar">
      {hint && <span className="butler__sessbar-hint">{hint}</span>}
      <button
        type="button"
        className="butler__sessbtn"
        title="接着最近那一段往下说(她会记得刚才聊的)"
        onClick={async () => {
          const r = await window.api.butler.resumeSession()
          setHint(r.ok ? '' : (r.message ?? '接不上。'))
        }}
      >
        继续
      </button>
      <button
        type="button"
        className="butler__sessbtn"
        title="从头开一段(她不再记得之前聊的)"
        onClick={() => {
          setHint('')
          void window.api.butler.newSession()
        }}
      >
        新会话
      </button>
    </div>
  )
}

/** 单条的渲染。返回 null = 这一类不在抽屉里露面(见 ButlerTimeline 的 ⚠️ ③)。 */
function renderButlerItem(it: ChatItem, tasks?: TasksSnapshot | null): React.JSX.Element | null {
  switch (it.kind) {
    case 'user':
      return (
        <div key={it.id} className="butler__msg butler__msg--user">
          {/* 贴过去的图片跟着自己那条气泡显示,不然发完就看不见发了啥 */}
          {it.imageData && it.imageData.length > 0 && (
            <div className="butler__msg-imgs">
              {it.imageData.map((im, i) => (
                <img key={i} src={imageSrc(im)} alt="已发送图片" />
              ))}
            </div>
          )}
          {/* 附件同理:正文里那份内容已经被 buildWireText 织进**发出去的**那段话,气泡里只留
              文件名 —— 否则一条 64KB 的 .log 会把整个抽屉刷成一屏源码。 */}
          {it.attachments && it.attachments.length > 0 && (
            <div className="butler__msg-atts">
              {it.attachments.map((a, i) => (
                <span key={i} className="butler__msg-att">
                  {a.name ?? a.path}
                  {a.truncated ? '(节选)' : ''}
                </span>
              ))}
            </div>
          )}
          {it.text}
        </div>
      )
    case 'assistant':
      // MarkdownView(memo)而不是裸 dangerouslySetInnerHTML:面板里任何一处无关的状态
      // 更新都会重写这段 innerHTML,把用户刚拖好的选区折叠掉(⌘C 复制到空气)。见它的注释。
      return (
        <MarkdownView
          key={it.id}
          className={`butler__msg butler__msg--assistant markdown-body${it.streaming ? ' is-streaming' : ''}`}
          text={it.text || ''}
        />
      )
    case 'thinking':
      return (
        <div key={it.id} className="butler__think">
          {it.streaming ? '思考中…' : `思考了 ${it.seconds ?? 0}s`}
        </div>
      )
    case 'tool':
      return <ButlerToolCard key={it.id} item={it} tasks={tasks} />
    case 'todos':
      return <ButlerTodos key={it.id} todos={it.todos} />
    case 'notice':
      return (
        <div key={it.id} className={`butler__notice butler__notice--${it.level}`}>
          {it.text}
        </div>
      )
    case 'boundary':
      // 会话分隔线。「继续」那条的文案刻意也是一条线而不是"无事发生":上下文接没接上,
      // 是她能不能听懂"刚才那个"的唯一区别,读历史的人有权知道界在哪儿。
      // data-mode 给皮用(手账:新会话 = 撕口纸条、继续 = 缝线);两种只差文案,CSS 读不到文案。
      return (
        <div key={it.id} className="butler__boundary" role="separator" data-mode={it.mode}>
          <span>{it.mode === 'resumed' ? '接着上面这段继续' : '新会话'}</span>
        </div>
      )
    default:
      return null // result / summary / checkpoint / model-switch — not surfaced in the drawer
  }
}

/**
 * 「今天」节的**保底**行数:面板被别的内容占满时也要露这么多(那时看板区自己滚)。
 * 它不是上限 —— 上限由剩余空间算,见 [butler-fit.ts](./butler-fit.ts) 和组件里的 fitToday。
 * 5 这个数是 2026-08-05 定的老值,留着当地板:再少就读不出"今天大概是个什么阵仗"。
 */
const TODAY_MIN_ROWS = 5

/**
 * 抽屉里的一节(节头 + 内容)。**`show` 是必填的** —— 抽屉是贴边的固定窄浮层,一个「0 项」的
 * 空壳节除了把对话往屏幕外挤没有任何用处,所以每加一个类目都得先回答"它什么时候是空的";
 * 类型上强制这个问题,新类目就不会漏。show=false 时整节(节头/计数/右侧按钮)一起不渲染,
 * 不留占位行、不留分隔。
 *
 * ⚠️ 隐藏之前先看节头右边挂的是什么:如果那是某个动作的**唯一入口**(待裁决头上的「立即扫描」
 *    就是),得先在别处给它找个落点(现在落在简报的 chips 行),否则功能会跟着节一起消失。
 */
function ButlerSection({
  show,
  title,
  count,
  action,
  fold,
  children
}: {
  show: boolean
  title: string
  /** 标题后的「· N」。0/undefined 不显示 —— 「待裁决 · 0」这种反而更吵。 */
  count?: number
  /** 节头右侧的动作按钮(「看全部 →」「立即扫描」)。 */
  action?: React.ReactNode
  /** 传了就是可折叠节(标题变成带 caret 的按钮);不传就是常驻标题。 */
  fold?: { open: boolean; onToggle: () => void }
  children: React.ReactNode
}) {
  if (!show) return null
  const label = `${title}${count ? ` · ${count}` : ''}`
  return (
    <section className="butler-sec">
      <div className="butler__section-head">
        {fold ? (
          <button type="button" className="butler-sec__toggle" onClick={fold.onToggle} aria-expanded={fold.open}>
            <span className={`butler-sec__caret${fold.open ? ' is-open' : ''}`} aria-hidden="true">
              ▸
            </span>
            {label}
          </button>
        ) : (
          <span className="butler-sec__title">{label}</span>
        )}
        {action}
      </div>
      {(!fold || fold.open) && children}
    </section>
  )
}

/**
 * 一条等你过目的回复草稿(插件起草的)。
 *
 * **发送前的最后一道人眼在这里**,所以三样东西缺一不可:回给谁、在回哪一句(quote)、要发什么。
 * 正文用 textarea 而不是只读文本 —— 多数时候你只想改两个字,为此让她重写一遍是浪费;
 * 而且发送时以**框里的文字**为准(见 butler-ipc 的 `butler:send-reply`)。
 */
function ReplyDraftRow({ draft }: { draft: ReplyDraft }): React.JSX.Element {
  const [text, setText] = useState(draft.text)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  // 她重新起草(同一条消息会覆盖)时把编辑框同步过去 —— 否则你看到的还是上一版。
  useEffect(() => {
    setText(draft.text)
  }, [draft.text])
  const send = async (): Promise<void> => {
    setBusy(true)
    setErr('')
    const r = await window.api.butler.sendReply(draft.id, text)
    // 成功时这条草稿会被 main 删掉 → 快照变更 → 本行直接消失,不必自己收尾。
    if (!r.ok) {
      setErr(r.message)
      setBusy(false)
    }
  }
  return (
    <li className="butler__proposal butler__proposal--float butler__proposal--reply">
      <div className="butler__proposal-main">
        <span className="butler__proposal-title">回复{draft.chatName ? `「${draft.chatName}」` : ''}</span>
        {draft.quote && <span className="butler__proposal-notes">在回:{draft.quote}</span>}
        <textarea
          className="reply__text"
          value={text}
          rows={3}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          aria-label="回复正文"
        />
        {err && <span className="butler__proposal-notes reply__err">{err}</span>}
        {/* 「你好像已经自己回过了」(answeredAt 由起草它的插件标)。**不禁用发送、也不自动删** ——
            判据是"你在那条之后在这个会话里说过话",你聊别的也会命中,而这是你改过措辞的文字。
            所以只把话说出来,删不删你说。 */}
        {draft.answeredAt && <span className="butler__proposal-notes reply__answered">你好像已经自己回过这条了 —— 不用发的话点「不发了」</span>}
        {/* 说清楚"按下去会发生什么" —— 这条消息会以你的名义出现在同事那儿。 */}
        <span className="butler__when">点发送就以你的名义发出去</span>
      </div>
      {/* 两枚动作**浮在卡片右上角**(见 `.butler__proposal--float`),不再是 flex 的第二列 ——
          原先它们占着一整列固定宽度,而正文 textarea 只有一行标题那么高的东西压在上面,
          于是按钮下方是一大片空白(用户 2026-08-10 截图)。脱离文档流之后正文占满整宽,
          按钮贴着标题那一行,正好是原来的位置。这一节的另两张卡(待裁决、她想记住的)同构,
          用的是同一套 class。
          药丸样式与「今天」那一行的 `→明天` 共用一套(选择器写在一起,见 styles.css)——
          同一块玻璃上的行内动作只该有一种长相。
          ⚠️ 但**不跟着做成"悬停才出现"**:那一行藏起来的是计时/顺延这类次要动作,而这里
          「发送」是整张卡的主动作 —— 藏起来等于让"她替我起草的这条要不要发"变成得先摸到
          卡片才知道有得可点。 */}
      <span className="butler__proposal-acts">
        <button
          className="butler__cardact reply__act--send"
          type="button"
          disabled={busy || !text.trim()}
          onClick={() => void send()}
        >
          <IconPushGlyph size={13} />
          {busy ? '发送中…' : '发送'}
        </button>
        <button
          className="butler__cardact"
          type="button"
          disabled={busy}
          onClick={() => void window.api.butler.discardReply(draft.id)}
        >
          <IconXGlyph size={13} />
          不发了
        </button>
      </span>
    </li>
  )
}

/** ─────────────────────────────────────────────────────────────────────────────
 * 展示层 / 功能层分离(用户 2026-09-01 定的规矩,设计文档 §11 循环第 8 轮起遵守):
 *
 * 秘书面板"长什么样"(动画、按钮摆哪、控制区是一排 chip 还是一台掌机)和"怎么工作"
 * (chips 数据从哪来、点了发生什么、发送/语音的判断逻辑)分开——下面这几个组件**只吃
 * props,不碰任何 state/effect/ref**,数据和行为全部还在 `ButlerHub` 里算好再传下来。
 * 好处:以后想再给某个 skin 设计一套新样式,只用加一个新的展示层组件、照抄同一份 props
 * 形状,不用回头动 `ButlerHub` 里那套已经跑得动的逻辑;反过来,chips 抽样算法、send() 的
 * 判断这些"功能"改动也不会被展示层的改动带偏。
 *
 * 今天只有控制区这一块被拆出来了(它是这一轮真的在改样式的地方)——面板头、看板列表、
 * 对话气泡这些还没有第二套样式需求,没有提前拆分,等真的要给它们也设计 skin 专属样式时
 * 再照这个模式抽。 */

/** 展示层:看板简报节里那一排快捷 chips(默认 Selena 样式)。像素 skin 下不画——这 4 颗
 *  挪到了 `ButlerConsoleDeck` 的 D-pad 里,同一份 `chips`/`runChip`,只是换了个展示组件。 */
function ButlerBriefChips({
  chips,
  chipBusy,
  chipLabel,
  runChip
}: {
  chips: ChipDef[]
  chipBusy: (chip: ChipDef) => boolean
  chipLabel: (chip: ChipDef) => string
  runChip: (chip: ChipDef) => void
}) {
  return (
    <div className="butler-brief__chips">
      {chips.map((chip) => (
        <button key={chip.id} type="button" className="butler-chip" disabled={chipBusy(chip)} onClick={() => runChip(chip)}>
          {chipLabel(chip)}
        </button>
      ))}
    </div>
  )
}

/** 展示层:掌机造型的常驻控制区(butlerShell: 'console' 的皮用它)(§11 循环第 7/8 轮定的方案 C)。
 *
 * D-pad 四臂 = 4 颗快捷建议,AB 两个圆键 = 发送(新按钮)+ 语音(既有 voice.button)。挂在
 * `.butler-drawer__sheet` 外面、不随看板/对话两态收放——`runChip`/`onSend`/语音本身都不
 * 要求"宿主分区正显示在屏幕上"才能工作,搬到这个常驻区不影响任何行为(细节见 ButlerHub
 * 里调用处的头注)。每个键的可用性直接用调用方传来的 disabled 判断,不可用时只留灰的
 * 占位框——键位永远在,不隐藏、不挪位(这是用户对这一版明确提的要求)。
 *
 * SELECT/START 第 39 轮接了功能(用户:「将秘书会话中的"继续"和"新会话"两个按钮放在底部的
 * reset 和 start 上」)——`resumeSession`("继续")/`newSession`("新会话")本来是
 * `ButlerSessionBar` 的两颗文字按钮,像素 skin 下那条整条不渲染了(见调用处),这两个键
 * 是唯一入口。SELECT 接"新会话"、START 接"继续":真实主机上 START 就是"接着刚才那局往下打"
 * 的直觉,SELECT 更贴近"换一个"——不是随手指定的,但用户原话里"reset/start"这两个词也没有
 * 强制规定谁对谁,这里按这个直觉定,回报时会说明。
 * 「继续」失败时的提示文字**不放在这簇里**——点阵皮插件的 CSS `.butler-drawer__deck` 头注说过它是
 * 不参与动画的静态兄弟节点,键位不能因为一句临时提示忽长忽短;提示挪回原来 `ButlerSessionBar`
 * 那个滚动区里的老位置(见 ButlerHub 调用处),那里本来就随内容变化收放,不违反这条不变式。 */
function ButlerConsoleDeck({
  chips,
  chipBusy,
  chipLabel,
  runChip,
  hasDraft,
  onSend,
  sendTitle,
  voiceButton,
  busy,
  onResumeSession,
  onNewSession
}: {
  chips: ChipDef[]
  chipBusy: (chip: ChipDef) => boolean
  chipLabel: (chip: ChipDef) => string
  runChip: (chip: ChipDef) => void
  hasDraft: boolean
  onSend: () => void
  sendTitle: string
  voiceButton: ReactNode
  busy: boolean
  onResumeSession: () => void
  onNewSession: () => void
}) {
  // 原始 chipLabel 是按"一行摆四颗、单行文案 ≤6 汉字"这条设计规矩定的(见 butler-chips.ts
  // 收录判据②)。方格早先只有 24px 见方塞不下,截到 4 个字;第 18 轮方格随 D-pad 整体放大
  // 到 38px(见点阵皮插件的 CSS `.butler-drawer__dpad-arm`),真机反馈"按钮变大了,文字尝试写全"
  // ——34px 内容区(38 - 2 侧 padding)按两行折算,≤6 个汉字能装下,不用再砍到 4 个字。
  // 仍然做的**展示层处理**只剩去掉动态计数后缀(" · 2" 这种,方格里没有空间留数字量级的
  // 上下文,容易读成别的意思)——不碰 `chipLabel`/`labelOf` 本身,其他地方(简报节那一排
  // 横排 chip)还是完整文案。
  const dpadLabel = (chip: ChipDef | undefined): string => {
    if (!chip) return ''
    return chipLabel(chip).replace(/\s*[·・]\s*\d+$/, '')
  }
  return (
    <div className="butler-drawer__deck" aria-label="控制区">
      <div className="butler-drawer__dpad">
        {(['up', 'left', 'right', 'down'] as const).map((dir, i) => {
          const chip = chips[i]
          return (
            <button
              key={dir}
              type="button"
              className={`butler-drawer__dpad-arm butler-drawer__dpad-arm--${dir}`}
              disabled={!chip || chipBusy(chip)}
              onClick={() => chip && runChip(chip)}
              title={chip ? chipLabel(chip) : ''}
            >
              {dpadLabel(chip)}
            </button>
          )
        })}
        <div className="butler-drawer__dpad-center" aria-hidden="true" />
      </div>
      {/* START / SELECT——第 39 轮接了功能(见本组件头注)。两颗键 32×10px、还转了 -20deg,
          键面本身装不下任何可读文字(D-pad 那颗 34px 内容区两行都够呛,这里连一行都摆不下),
          不比着 AB 键"字母刻痕"那套做——第 39 轮的结论是可发现性靠 `title`(桌面端 hover 有
          原生 tooltip)+ 键位固定不挪。
          第 47 轮:用户直接要求"按钮下方加文字",真机上 START/SELECT 键下方本来就有一圈
          机身丝印(不是键面本身的字)——键面装不下文字这条结论没变,新增的是键**外面**壳体
          上的丝印说明,两者不矛盾。丝印文案取 "SELECT"/"START" 而不是"新会话"/"继续":
          ① 这两个中文词超过窄键位能挤下的宽度,大概率折行或溢出;② 真实主机丝印本来印的
          就是键名而不是功能说明,和 AB 键"字母刻痕"、机身字标同一套"这是一台
          机器"的语言,功能说明继续交给 `title`/`aria-label`,不重复表达。这行丝印是纯装饰
          (`aria-hidden`),不替代 `aria-label`。 */}
      <div className="butler-drawer__ss">
        <div className="butler-drawer__ss-key">
          <button
            type="button"
            className="butler-drawer__ss-btn butler-drawer__ss-btn--select"
            disabled={busy}
            aria-label="新会话"
            title="新会话——从头开一段(她不再记得之前聊的)"
            onClick={onNewSession}
          />
          <span className="butler-drawer__ss-label" aria-hidden="true">
            SELECT
          </span>
        </div>
        <div className="butler-drawer__ss-key">
          <button
            type="button"
            className="butler-drawer__ss-btn butler-drawer__ss-btn--start"
            disabled={busy}
            aria-label="继续"
            title="继续——接着最近那一段往下说(她会记得刚才聊的)"
            onClick={onResumeSession}
          />
          <span className="butler-drawer__ss-label" aria-hidden="true">
            START
          </span>
        </div>
      </div>
      <div className="butler-drawer__ab">
        {/* AB 两键**不用图标**(用户明确要求「语音键不要用图标,要复古刻痕,凹陷下去的效果」)
            ——真实掌机的 A/B 键就是模具压出来的字母,不是贴图标。这里用文字 + 内凹
            box-shadow(点阵皮插件的 CSS 里那段)模拟"按钮本体压出一个字母凹槽"的观感,两颗键同一套
            处理,不再是"A 用图标、B 用麦克风符号"两套语言。
            DOM 顺序 B 在前(左)、A 在后(右)——照真机来的:B 在左下、A 在右上斜着错开,
            不是一排平的(点阵皮插件的 CSS 里 `.butler-drawer__ab-btn--a` 是右上角贴顶,B 键那颗
            语音按钮组件靠 margin-top 落到左下,这里的先后顺序得跟那两条对得上)。 */}
        {/* B 键复用既有的语音按钮组件(见 voice-control.tsx),这里不重新实现一份——点阵皮插件的 CSS
            里把它平时那圈渐变光斑压成和 A 键同一套红 + 内凹刻痕,不改组件本身。 */}
        {voiceButton}
        <button
          type="button"
          className="butler-drawer__ab-btn butler-drawer__ab-btn--a"
          disabled={!hasDraft}
          title={sendTitle}
          onClick={onSend}
        >
          A
        </button>
      </div>
    </div>
  )
}

/** ✦ 秘书 hub — 秘书交互面:一块真流式对话(复用主对话的 AgentEvent 管线,看得见它查消息/
 *  记待办/建日程)+ 下方"待裁决"卡片 feed(候选待办,一键 接受/忽略)。所有设置在 设置→秘书,
 *  这里只做交互。自取数据(window.api.butler),并订阅变更保持实时。 */
export function ButlerHub({
  open,
  leaving = false,
  selfOpened = false,
  skinId,
  onClose,
  onOpenTasks,
  onOpenProject,
  onOpenSettings,
  onBusyChange,
  onHoldChange,
  hanger
}: {
  open: boolean
  /**
   * 「已经关了、但还在演退场」的那 0.24s(App 的 `useButlerLeave`)。
   *
   * 只影响根节点那三态里的一态:`is-open` / `is-leaving` / `is-hidden`。**行为全都按 `open`
   * 走**(焦点、语音、形变动画都已经归零)—— 这一段里卡是个点不动的影子,见 styles.css
   * `.is-leaving` 里那条 `pointer-events: none`。
   */
  leaving?: boolean
  /** 这次露面是她自己弹的(会议提醒等)还是你叫的 —— 只影响要不要抢焦点,见下面的聚焦 effect。 */
  selfOpened?: boolean
  /** 风格包(设计文档 §11 循环)。butlerShell 为 console 的皮下秘书面板换成掌机造型的常驻控制区
   *  (D-pad 四颗建议 + AB 发送/语音),这里只用来判断要不要走那条分支——不是纯 CSS 换皮了,
   *  见下面 `.butler-drawer__deck` 那段的头注,原因是 `voice.button` 不能被挂载第三处
   *  (已知的"两处同时挂"代价,详情见那段注释)。 */
  skinId: SkinId
  onClose: () => void
  /** 摊开待办那一层(简报里 action:'tasks' 的条目、和「今天」那块的「看全部 →」用)。
   *  App 一跳传下来,不穿状态。⚠️ G 组之后它不再是"右面板的一个 tab",而是铺满主区的
   *  `.tasks-stage`,并且 App 的 `openTasks` 会**顺手把这个抽屉关掉**(门,不是容器)——
   *  所以这儿点完不用再调 `onClose`,调了反而会放两遍退场。 */
  onOpenTasks?: () => void
  /** 切到某个项目并摆出它的代码 tab(「有活放着没管」那条提醒的「去看看」)。
   *  同上,必须由 App 来做 —— 渲染层没有"项目变了"的推送通道。 */
  onOpenProject?: (projectId: string) => void
  /** 打开设置页 —— 语音球在没配火山密钥时要能把人送过去,不能静默失败。 */
  onOpenSettings: () => void
  /**
   * 「她此刻在办事」往上报一声 —— 标题栏那颗秘书按钮靠它呼吸(见 App.tsx / styles.css)。
   *
   * 为什么由这里往上报、而不是 App 自己再订一遍 agent 事件:`tab.running` 是这个 reducer
   * 折出来的**唯一权威**(applyEvent 里 done/error/中断各有讲究)。在 App 里重算一份,
   * 迟早会和面板里的实际状态劈叉 —— 按钮还在喘、面板早就停了。
   */
  onBusyChange?: (busy: boolean) => void
  /**
   * 「别收我」往上报一声 —— 自动收起那口钟的闸门 ④(butler-autohide.ts)。
   *
   * 真值 = **你正跟她说话**:输入框里有字、有待发的图/附件、语音在录。这三份状态都住在这儿,
   * 所以判断也在这儿做(同 `onBusyChange` 那条:在 App 里重算一份迟早和面板劈叉)。
   *
   * 语音那一档最要紧:麦克风开着、识别结果正往输入框里落,而那期间你的手和眼睛都不在抽屉上
   * —— 少了它,说到一半抽屉就滑走了。
   */
  onHoldChange?: (hold: boolean) => void
  /** 吊挂装饰的选择(设置→秘书→吊挂装饰)。这里只用到 style —— 落法是纯 CSS,
   *  由 documentElement 上的 data-hanger-anim 驱动。 */
  hanger: HangerChoice
}) {
  // 这套皮的品牌文案 + 秘书面板的外壳形态,都从注册表拿(`skins/index.ts`)。
  // 第 31 轮改的:在那之前这个组件里有五处按皮 id 写死的 `skinId === …` / `!== …` 分支。
  const myName = useMyName()
  useSkinCatalogVersion() // 插件皮装卸/停用时文案和外壳跟着换(目录是 store,见 skins/index.ts)
  const brand = brandOf(skinId, myName)
  const shell = butlerShellOf(skinId)
  const [snapshot, setSnapshot] = useState<ButlerSnapshot | null>(null)
  const [tab, setTab] = useState<Tab>(() => emptyTab(BUTLER_RUN_ID))
  const [input, setInput] = useState('')
  /** 待发送图片(粘贴/拖入),和主对话同一条 ImageInput 管线,上限 8 张。 */
  const [pendingImages, setPendingImages] = useState<ImageInput[]>([])
  /**
   * 待发送附件(拖 / 粘进来的**文件**,2026-08-18)。
   *
   * ⚠️ 和主对话不一样的一点:秘书**不属于任何项目**,所以这里全是 `upload-text` ——
   * 内容在发送时织进正文(`buildWireText`),`butler.send` 那条线不必为此加字段。
   * 这也意味着一个几十 KB 的文件会真的进上下文,所以上限压在 12 个、单个 64KB(主进程那道闸)。
   */
  const [pendingAtts, setPendingAtts] = useState<Attachment[]>([])
  /** 有文件正悬在输入区上方(两态共用一个:同一时刻只有一态在屏上)。 */
  const [dragOver, setDragOver] = useState(false)
  /** 插件交来的 chip(「放点音乐」现在是自带的 music 插件)。插件说现在办不了就不交,那颗也就不进池子。 */
  const [pluginChips, setPluginChips] = useState<PluginChipView[]>([])
  /** 正在办的插件 chip(key)—— 那颗变灰(留在原位,只是点不动)。 */
  const [pluginBusy, setPluginBusy] = useState<ReadonlySet<string>>(() => new Set())
  /** chips 的一行回执(放音乐的输出设备/歌单、同步会议读到几场,或者失败的原因)。 */
  const [chipMsg, setChipMsg] = useState('')
  /** 「继续」够不着上一段时的一句人话(见 ButlerSessionBar 头注)。像素 skin 下这两个动作
   *  挪到了 `ButlerConsoleDeck` 的 SELECT/START 键(见调用处),按"展示层不持有状态"的规矩
   *  (§11 循环第 8 轮定的,ButlerBriefChips 头注也提过),回执状态得留在这层、往下传 props——
   *  `ButlerSessionBar` 自己那份本地 hint 状态是历史遗留(它先于这条规矩存在),两处不共用
   *  同一份状态,是两条并行的、逻辑相同的小状态机,不是重复造轮子。 */
  const [sessHint, setSessHint] = useState('')
  const resumeSession = useCallback(async () => {
    const r = await window.api.butler.resumeSession()
    setSessHint(r.ok ? '' : (r.message ?? '接不上。'))
  }, [])
  const newSession = useCallback(() => {
    setSessHint('')
    void window.api.butler.newSession()
  }, [])
  /** 本次会话里刚点过的 chip 记账,盖在快照之上 —— 理由见下面 chipUses 的注释。 */
  const [chipOverlay, setChipOverlay] = useState<ChipUses>({})
  /**
   * 对话抽屉是否展开(2026-08-12:对话改成底部抽屉)。
   * 收起态下它是一条 56px 的 bar,**里面是一个真的输入框**(定稿候选 ②)—— 面板一露面光标
   * 就落在那儿,张嘴就能打字,回车把话发出去并顺手拉开抽屉。做成"点一下才能打字的样子货"
   * 就等于把候选 ① 的缺点搬了过来,候选 ② 的全部好处正是**零额外点击**。
   * 这样同屏一次只有一块在争高度,原先那套「看板 ↔ 对话」的分账因此整个删掉了(见 styles.css)。
   */
  const [chatOpen, setChatOpen] = useState(false)
  /** 收起态期间她说了几句 —— bar 右侧那颗未读点。展开就清零。 */
  const [unread, setUnread] = useState(0)
  const seenSaidRef = useRef(0)
  /** 收起态那条 bar 里的输入框。它和展开态那个共用同一份 `input` state —— 一份状态两个视图,
   *  不是两份草稿:收起/展开来回切,打了一半的字原样还在。 */
  const barInputRef = useRef<HTMLTextAreaElement>(null)
  /** ⌥P / ⌥N 正翻着的那一摞(composer-history.ts),发出去就丢掉。 */
  const historyRef = useRef<HistoryWalk | null>(null)
  const [inboxOpen, setInboxOpen] = useState(true)
  const [brief, setBrief] = useState<Briefing | null>(null)
  /** 待办快照 —— 抽屉的「今天」切片 + 领域卡查标题都要它(自取数据,不穿 props)。 */
  const [tasks, setTasks] = useState<TasksSnapshot | null>(null)
  /** 「需要你关注」的当前列表(main 权威;这里只显示 + 转发动作)。 */
  const [alerts, setAlerts] = useState<AttentionItem[]>([])
  /** 静音到什么时候(ISO;null = 没静音)。**和列表分开**:静音不改列表,所以它是那颗按钮
   *  唯一能变样的依据 —— 早一版没有它,点「静音 30 分钟」界面一动不动。 */
  const [mutedUntil, setMutedUntil] = useState<string | null>(null)
  /** 长期记忆的全量(只用它的 pending 切片:她自己推断出来、等你过目的那些)。 */
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const idCounter = useRef(0)
  const logRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  /**
   * 当前**看得见**的那个输入框:收起态是 bar 里那个(`barInputRef`),展开态是下面那个大的。
   *
   * 语音落字的插入点和"落完回焦"都算在它上面 —— 算在看不见的那个身上,轻则光标落在屏幕外,
   * 重则整条 bar 被顶出可视区(那正是 2026-08-12 用户报的「打开后没有手柄」,见下面聚焦
   * effect 的 ⚠️)。
   */
  const activeInputRef = useRef<HTMLTextAreaElement>(null)
  const mac = window.api.platform === 'darwin'
  // Whether the butler log is pinned to the bottom (drives the auto-scroll above).
  const stickRef = useRef(true)
  /** 上次贴底时底在哪(`scrollHeight - clientHeight`),见 `onChatScroll`。 */
  const pinnedMaxRef = useRef(0)
  const busy = tab.running
  // Real WebGL glass: refract the app (chat/workspace) behind the drawer. Only while open.
  // 参数定稿在 BUTLER_GLASS_CONFIG(常量),不再运行期调参。See ui-glass.tsx.
  // 玻璃改用原生 CSS `backdrop-filter`(见 styles.css .butler-drawer):模糊+提彩实时作用在
  // 真实应用内容上 —— 与 iOS/Spotlight 同一套做法。相比 WebGL 方案(ybouane)在本场景是净胜:
  // 实时(非快照)、瞬开(无栅格化那 2 秒)、无 104KB 依赖、不会漏出未模糊的 DOM。
  /** 她自己推断出来、等你过目的记忆(生效中的那些已经在她的系统提示里,不用在这儿显示)。 */
  const pendingMemories = memories.filter((m) => m.status === 'pending')
  const profile = snapshot?.profile ?? DEFAULT_PROFILE
  // 语音跟主对话共用同一份表现层(按钮/状态条/密钥守卫/定稿落字),只有外观是「语音球」。
  // active 传 open:抽屉让位去开设置页时它翻 false,回来时翻 true —— 正好是"用户刚填完
  // 密钥"的那一刻,顺手把 ready 重查了。
  const voice = useVoiceControl({
    variant: 'orb',
    setValue: setInput,
    inputRef: activeInputRef,
    onNeedSetup: onOpenSettings,
    active: open
  })
  // 单独取出来是为了 effect 的依赖:voice 每次渲染都是新对象,整个挂进 deps 会让下面两个
  // effect 每帧重跑;这三个成员的身份是稳定的。
  const { phase: voicePhase, stop: voiceStop, cancel: voiceCancel } = voice
  /** 语音这会儿有话要说(录音/识别/报错)—— 收起态那条 bar 要把输入框的位置让给状态条。 */
  const voiceUp = voicePhase !== 'idle' || !!voice.error
  // 把"看得见的那个框"指过去。⚠️ **刻意不给依赖数组**:ref 是渲染之后才挂上的(挂载不触发
  // 重渲染),只盯着 chatOpen 会漏掉"框刚挂上"的那一帧 —— 而那一帧正是刚打开抽屉、最可能
  // 去按语音球的时候。每次渲染赋一次指针,代价是一次赋值。
  useEffect(() => {
    activeInputRef.current = chatOpen ? inputRef.current : barInputRef.current
  })

  // 抽屉是**常驻挂载**的(App 那边 open={butlerOpen && !modalUp},隐藏只是 CSS display:none),
  // 所以关抽屉 / 弹出任何模态都不会 unmount —— 录音中走到这一步,麦克风会一直开着,识别结果
  // 继续攒进一个用户根本看不见的草稿,最后没人接。
  // 用 stop() 而不是 cancel():已经说出口的话照常定稿落进输入框(抽屉再打开时还在),只是把
  // 麦克风立刻还回去。open 会因任何模态开关而抖动,而 stop() 对非录音态是 no-op,所以抖动
  // 无害 —— 但**别改成 cancel()**,那样抖一下就会莫名其妙清掉用户的草稿。
  useEffect(() => {
    if (!open) voiceStop()
  }, [open, voiceStop])

  // 把「在办事」报给标题栏。**不看 open**:抽屉收起来时她照样会在后台跑(定时扫描、
  // 主动提醒都会走 BUTLER_RUN_ID 这条流,而抽屉是常驻挂载的,事件不会丢)——
  // 那正是这颗按钮要呼吸的时刻:面板看不见,按钮是她唯一的出口。
  useEffect(() => {
    onBusyChange?.(busy)
  }, [busy, onBusyChange])

  // 「别收我」同上往上报。⚠️ `input` 用 trim 判:光标在框里、里面只有一个空格或换行,不算你
  // 有话没说完(而那种残留最容易在语音取消/清空之后留下)。
  const hold = input.trim().length > 0 || pendingImages.length > 0 || pendingAtts.length > 0 || voiceUp
  useEffect(() => {
    onHoldChange?.(hold)
  }, [hold, onHoldChange])

  /**
   * **你叫她出来**时,光标立刻落进她的输入框(2026-08-04 用户要求:不管之前焦点在哪 ——
   * 用快捷键从主对话输入框叫她出来,焦点还留在主输入框里,字就打进了错的框)。
   *
   * **她自己弹出来的那种不抢**(`selfOpened`,2026-08-04 用户追加):会议提醒把面板推开的
   * 那一刻你可能正在主对话里打字,把键盘从人手里抽走就是典型的"焦点被偷"——提醒是她的事,
   * 键盘是你的。标记怎么来的见 useButler 的 `butlerSelfOpened`;你再点一下头像/按一次快捷键
   * 就算"你叫的",焦点照常给。
   *
   * 两个坑:
   *  ① 抽屉是**常驻挂载**的,收起只是 `display:none`(见根节点的 is-hidden),而对
   *     display:none 的元素调 `focus()` 是**静默失效**的 —— 所以只能在它变可见之后再聚焦,
   *     不能在开关那一侧(App 的 toggleButler)做。
   *  ② 等一帧(rAF)而不是同帧:effect 跑的时候 is-hidden 虽已摘掉,但入场动画那一帧还在
   *     布局,同帧 focus 会被浏览器按"不可见元素"处理掉(实测过的老坑,见 App 里几处
   *     requestAnimationFrame(() => inputRef.current?.focus()))。
   *
   * ⚠️ `open` = `butlerOpen && !modalUp`,所以关掉设置页那类模态回到抽屉时也会走一次 ——
   * 那正是想要的(回到抽屉就该能接着说话)。
   */
  // 焦点给**当前那个**输入框:收起态是 bar 里那个,展开态是下面那个大的。
  // 带上 chatOpen 依赖,于是收起/展开时焦点自己跟过去,不会留在一个已经看不见的框里。
  //
  // ⚠️⚠️ **绝不能在收起态去 focus 展开态那个框**(2026-08-12 实测,用户报「打开后没有展开
  //   手柄」的真正原因)。收起态下 `__chat` / `__composer` 两块还在 DOM 里,只是被 sheet 的
  //   56px 裁掉;对一个被裁掉的后代调 focus(),浏览器会**把那个裁剪容器滚下去**把它露出来 ——
  //   实测 sheet 盒子在 513–569,而 bar 被滚到了 455–511(整条顶出上边),露在 56px 窗口里的
  //   是展开态的输入区。于是:手柄(长在 bar 上)看不见了,而输入区那颗录音球看得见 —— 用户
  //   图1 里那一行根本不是 bar。同一个 effect 原先有两份(另一份在下面,写死 inputRef 且不看
  //   selfOpened),合并到这里;sheet 那边另加了 `overflow: clip` 兜底(见 styles.css)。
  // ⚠️ 「焦点已经在抽屉外的输入框里就不抢」那道 typing 守卫**不能加在这儿**(2026-08-12
  //   合并这两个 effect 时加过一次,当天被 offline 的 FOC1 / FOC3 抓下来)。它防的是
  //   「她自己弹出来时夺走键盘」,而那件事**已经由上面那句 `selfOpened` 挡住了** ——
  //   加在这里只剩下一个后果:你正在主对话打字、然后**主动**按快捷键叫她,焦点反而不给你。
  //   而那正是这个 effect 存在的全部理由。守卫原先长在下面那个 effect 上正因为那一个
  //   **不看** selfOpened;合并之后它是冗余的,而冗余的守卫在这里等于一个 bug。
  useEffect(() => {
    if (!open || selfOpened) return
    const id = requestAnimationFrame(() => (chatOpen ? inputRef : barInputRef).current?.focus())
    return () => cancelAnimationFrame(id)
  }, [open, selfOpened, chatOpen])

  /**
   * 露面时**一律进看板态**(2026-08-12)。
   *
   * 我一度按「你叫她多半是要说话」做成"你叫的就直接进对话态",错在:候选 ②(bar 本身就是
   * 输入框)已经把说话的成本压到**零额外点击** —— 看板态下光标本来就落在 bar 那个输入框里,
   * 张嘴就能打字(见下面的聚焦 effect)。于是"默认展开对话"只剩代价:把她摆出来的简报 /
   * 今天 / 待裁决全藏起来,而那恰恰是你叫她出来时想看的东西。
   * 收起对话之后再打开面板也回看板态 —— 面板的默认面貌只有一个,不随上次状态漂移。
   *
   * ⚠️⚠️ **复位必须发生在渲染期,不能放进 effect**(2026-08-13 用户 #2:「弹出时顶部那个『今天 2』
   *    徽章会展示一下再隐藏掉,整个面板有一点抖动(偶发)」)。原先这段是 `useEffect(…, [open])`,
   *    于是**在对话态下关掉面板**(点标题栏头像 / ⌘. 都会这样;只有连按两次 Esc 才会先收对话)
   *    再打开时,时间线是这样的:
   *      第 1 次渲染:`chatOpen` 还是上次留下的 true ⇒ 根节点带 `is-chat` ⇒ 徽章行 28px、看板 0
   *                  ⇒ **这一帧被画出来了**,徽章行就是在这里露的脸;
   *      紧接着 effect 里 setChatOpen(false) ⇒ 第 2 次渲染回到看板态,徽章行归零。
   *    两个后果,正是用户报的两条:
   *      ① 徽章行闪一下 —— 它闪完之后还被 WAAPI 从 28 平滑收到 0(那条动画本来是给"折叠对话"用的);
   *      ② 面板抖 —— 第 1 帧把 `m.last` 记成了**对话态**的高度,第 2 次渲染于是照"开合"处理,
   *         在 0.62s 的出场动画之上又叠了一条 0.55s 的高度形变(对话态高 → 看板态高)。
   *    「偶发」也对得上:上次是不是在对话态关掉的,决定这一次有没有这两帧。
   *    改成 React 官方那套「props 变了就在渲染期调整 state」:React 会**丢掉**这一次渲染的结果、
   *    立刻用新 state 重跑一遍,不提交 DOM、不跑 effect —— 于是第一帧就是看板态,
   *    `useLayoutEffect` 里那条形变动画也只看到一次渲染(`m.last` 仍是 0 ⇒ 不补动画)。
   * ⚠️ 判据是 `open` 的**边沿**,不是 `open` 本身:每次渲染都无条件 setChatOpen(false) 会把
   *    "点抓手展开对话"当场撤销掉。
   */
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) setChatOpen(false)
  }

  /**
   * 未读点:收起态期间她新说的句数。
   * ⚠️ 刻意**不做「她一说话就自动展开」** —— 那条和「她自己弹出来时进看板态」直接打架:
   *    她弹出来必然伴随着说话,自动展开会立刻把刚摆出来的看板又收走。改由这颗点提示,
   *    要不要现在看是你的事。
   */
  const saidCount = tab.items.filter((it) => it.kind === 'assistant').length
  useEffect(() => {
    if (chatOpen) {
      seenSaidRef.current = saidCount
      setUnread(0)
      return
    }
    setUnread(Math.max(0, saidCount - seenSaidRef.current))
  }, [saidCount, chatOpen])

  /** 展开对话抽屉并把光标交给输入框。rAF 的理由同上面那个聚焦 effect(同帧 focus 会失效)。 */
  const openChat = (): void => {
    setChatOpen(true)
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  /**
   * 收起对话抽屉,光标交回 bar 里那个输入框(2026-08-13:空输入下的回车 = 收起)。
   *
   * ⚠️ 焦点**必须显式交回去**,不能靠上面那个聚焦 effect 兜底:一来它 `selfOpened` 时整个
   *    不跑,二来展开态那个 textarea 收起后**仍挂在 DOM 里**(只是被 sheet 的 56px 裁掉),
   *    焦点留在一个被裁掉的后代身上,浏览器会把裁剪容器滚下去把它露出来 —— 那正是
   *    「打开后没有展开手柄」那个老坑(见上面聚焦 effect 的 ⚠️⚠️)。
   */
  const collapseChat = (): void => {
    setChatOpen(false)
    requestAnimationFrame(() => {
      // 录音/识别中 bar 里没有输入框(那一行让给了语音状态条),接不住焦点 —— 那就至少把它
      // 从被裁掉的那个框上摘下来,别留在原地触发上面说的滚动。
      const bar = barInputRef.current
      if (bar) bar.focus()
      else inputRef.current?.blur()
    })
  }

  /**
   * ── 面板整高的那**一条**动画(2026-08-13)────────────────────────────────────────
   *
   * 用户报「一顿一顿、突然的抖动(整体增长再缩小,或者相反)」。前面已经在 CSS 里治掉了四块
   * 子块之间的不同步(见 styles.css 的 `--butler-morph-*`),但逐帧探针(e2e/butler-morph-probe)
   * 显示还剩两条**结构性**的,靠改时长/曲线到不了:
   *
   *  ① 面板整高 = 头 + 徽章行 + 看板 + 抽屉 之和,**它自己没有动画**,而它顶着 `max-height`。
   *     收起时看板要长 569px,面板却只有 176px 的余量 ⇒ 面板的全部行程在**前 134ms** 就走完,
   *     剩下 415ms 里面还在动、外面一动不动。读起来正是"啪一下,然后卡住"。
   *  ② `height: auto → 56px` 在 `__sheet` 上**压根不插值**。实测 keyframes 是 `[0:auto → 1:56px]`,
   *     整个过渡期间它一直等于自己的内容高(421→442),**最后一帧**才直接掉到 56 —— 单帧 386px。
   *     反方向 `__info` 的 `auto → 0` 也歪:起点取的是**内在**高度(806)而不是被 flex 压过的
   *     实际高度(569),于是第一帧先窜高 237px。
   *
   * 治法:**只让卡自己动**。开合(以及内容变化)前后各量一次高度,用 WAAPI 让卡从 A px 走到
   * B px;四个子块的 height 过渡全部撤掉(见 styles.css `.is-morphing`),一步到位。
   * 于是全场只有**一个**动画值、一条曲线,天然单调;叠加(展开跑到一半又收起、或中途进消息)
   * 只是把同一条动画**重新瞄一次终点**,而不是两条动画各跑各的。
   *
   * ⚠️ styles.css:2382 那句「给面板加 `transition: height` 是死路」**没有被推翻**:那说的是
   *    transition —— 卡的 computed height 恒为 `auto`,内容变化只改 used value,过渡打不着。
   *    这里走的是 WAAPI + **两头都是量出来的 px**,是另一条路。
   *
   * ⚠️ **子块那八条 height 过渡已经从 CSS 里删掉了**,不是靠这里临时关。走过一版弯路,记下来:
   *    先试的是"形变期间挂一个 `.is-morphing`,用 `transition: none` 把子块按住"。两个坑连着踩:
   *      · 挂晚了没用 —— 用 `useEffect`(绘制之后)时,`is-chat` 已经在上一次样式解析里生效、
   *        子块的过渡早跑起来了;这时 `transition: none` 落在**跑到一半的过渡**上 = 当场取消,
   *        子块从中途直接跳到终点。实测单帧跳幅从 24px 涨到 **176px**、方向反转 0 → 2,比不做还差。
   *      · 挂了也会被擦掉 —— **React 拥有 className**。翻 `is-chat` 那一次渲染 React 重写整个
   *        className,手加的 `is-morphing` 当场消失(逐帧抓到过:那一帧类名只剩 `is-open is-chat`,
   *        四条子块过渡同时起跑)。想留住它就得把它变成 state,而那要多一次渲染 —— 更晚。
   *    结论:**别用类去压过渡,直接不要那些过渡**。子块一步到位,卡自己动。
   *
   * ⚠️ 仍然用 `useLayoutEffect`(不是 `useEffect`):要在浏览器绘制这一帧**之前**就把动画挂上,
   *    否则新态会先按终态画一帧、再从旧高度开始动 —— 那是一次可见的闪。代价是每次渲染多一次
   *    强制同步重排(只此一个元素、读两个 rect)。
   *
   * ⚠️ 没有依赖数组 —— **故意的**。要接的不只是 chatOpen:进一条消息、看板多一行预警,都会改
   *    面板高度,而它们和开合可能叠在一起(用户明确提到)。每次渲染都比一次高度,谁引起的都接住。
   */
  const cardRef = useRef<HTMLElement | null>(null)
  /**
   * 回显区说的那一句(echo.ts)。主窗口那条画在另一份文档里,这边说的话得自己画。
   * `lift` = 离卡底多高:贴着看得见的那个输入框上沿,不盖住正在打的字。
   */
  const [echo, setEcho] = useState({ text: '', lift: 0 })
  // 底栏问着话的时候,那句话画在底栏自己那一行里,这儿不再画第二份(同 App.tsx)。
  const [asking, setAsking] = useState(false)
  useEffect(() => onMinibufferOpen(setAsking), [])
  useEffect(
    () =>
      onMessage((text) => {
        const card = cardRef.current?.getBoundingClientRect()
        const box = activeInputRef.current?.getBoundingClientRect()
        setEcho({ text, lift: card && box?.height ? Math.max(0, card.bottom - box.top + 6) : 56 })
      }),
    []
  )
  /** 看板区(简报/今天/待裁决/…)。「今天」显示几行要按它的溢出量算,见 fitToday。 */
  const infoRef = useRef<HTMLDivElement | null>(null)
  /** 「今天」那张列表 —— 量一行多高就量它的孩子。 */
  const todayListRef = useRef<HTMLUListElement | null>(null)
  /** 「今天」这一帧显示几行。初值就是改动之前的老行为(5 行),量出来之后才可能长。 */
  const [todayRows, setTodayRows] = useState(TODAY_MIN_ROWS)
  /** 高度动画在跑时挂的那次"等它跑完再量"是否已经挂过(去重,见 fitToday)。 */
  const fitPending = useRef(false)
  /** fitToday 本体在下面(它要 todayTasks),这里只留个把手 —— 理由见紧跟着的那条 layout effect。 */
  const fitTodayRef = useRef<() => void>(() => {})
  /**
   * ⚠️⚠️ 这条 layout effect **必须排在下面那条 morph 之前**,顺序就是它的全部意义。
   *
   * React 按声明顺序跑 layout effect,而 morph 那条会给卡挂上一条压着 `height` 的 WAAPI 动画。
   * 排在它后面的话,fitToday 量到的 `offsetHeight` 永远是动画中途值 ⇒ 只能"等 0.55s 再量",
   * 而量完改了行数又会触发下一条 morph —— 每次内容变化都要 1.1s 才收敛,肉眼是"面板先长一点、
   * 停一下、再长到位"。排在前面时,DOM 已是新内容、动画还没挂上,量到的正是**新态自然高**,
   * 一帧就算出终局行数;紧接着 morph 读到的也就是最终高度,整件事只播一条动画。
   * (layout effect 里 setState 会在绘制前同步再渲染一轮,所以中间那一瞬不会被画出来。)
   */
  useLayoutEffect(() => {
    fitTodayRef.current()
  })
  const morphRef = useRef<{
    anim: Animation | null
    last: number
    from: number
    to: number
    /** 徽章行那一条(和卡同一处启动、同一份时长)。 */
    bAnim: Animation | null
    bLast: number
    bFrom: number
  }>({ anim: null, last: 0, from: 0, to: 0, bAnim: null, bLast: 0, bFrom: 0 })
  useLayoutEffect(() => {
    const card = cardRef.current
    const m = morphRef.current
    // 关着时不留旧值:下次打开走的是 `butler-summon` 那段召唤动画,不该再从上次的高度补一段。
    if (!card || !open) {
      m.anim?.cancel()
      m.bAnim?.cancel()
      m.anim = null
      m.bAnim = null
      m.last = 0
      m.bLast = 0
      return
    }
    /**
     * 徽章行(「需要你关注 2 今天 12」那一行)**和卡一起动**,由这里同一处启动。
     *
     * 用户 2026-08-13 #2:「对话展开时快到顶部它才展示,反过来折叠时它先消失」—— 它先前是一帧
     * snap,折叠第一帧就归零而卡还要走 0.55s,读成"它先跑了"。
     *
     * ⚠️⚠️ **为什么不能用 CSS transition 让它自己动**(试过,被探针当场抓到):下面那句
     *    `getBoundingClientRect()` 会强制一次样式解析,而**那一刻 CSS 过渡已经起跑**,于是量到的
     *    "新态自然高度"里徽章行还停在起点 0 ⇒ 卡的终点算少了 28px,先冲到 489 再回到 509
     *    (REV 1,肉眼就是"缩过头又弹回来")。两条动画必须**同一处启动、同一份测量**才谈得上同步。
     *    所以它的 CSS 里刻意没有 transition,只留静止态的落点值。
     */
    const badges = card.querySelector<HTMLElement>('.butler-drawer__badges')
    const running = m.anim
    /**
     * ⚠️⚠️ 量高度一律用 `offsetHeight`,**不能用 `getBoundingClientRect().height`**
     * (2026-08-13,逐帧探针 e2e/butler-summon-probe 抓到的):rect 是**画出来的**盒子,
     * 带着 transform;而出场那 0.62s 正是一条 `scaleY` 动画(bh-bounce-panel,第一帧 0.9)。
     * 于是面板刚露面那一帧 rect 量到的是 685 × 0.9 ≈ 617,被记进 `m.last`;几百 ms 后随便
     * 哪次重渲染(简报回来了、注意力重算)量到的是恢复原尺的 685 ⇒ 这里以为"内容长高了 68px",
     * 于是在出场动画之上又补跑一条 0.55s 的高度动画 617 → 685。
     * 肉眼看到的就是用户 2026-08-13 报的**抖动**:面板落定之后又自己慢慢长高一截。
     * `offsetHeight` 是**布局**高度、不受 transform 影响,正是这里要的量 —— 这条动画动的是
     * `height`(布局),两种量纲混用迟早出这种账。代价是取整到整数 px,而判据本来就是 1px。
     */
    // 上一条还在跑 ⇒ 读到的是**动画中途**的高度,那正是重新瞄准时该用的起点(叠加就靠这一句
    // 变成"同一条动画换个终点",而不是两条动画各跑各的)。
    const mid = running ? card.offsetHeight : m.last
    const bMid = m.bAnim && badges ? badges.offsetHeight : m.bLast
    // 要量"新态的自然高度"就必须先把动画摘掉(它正把 height 压成中途那个 px)。两条都要摘 ——
    // 徽章行那条不摘,它压着的那 28px 会直接算进卡的终点里去。
    const wasAt = running ? Number(running.currentTime ?? 0) : 0
    running?.cancel()
    m.bAnim?.cancel()
    m.anim = null
    m.bAnim = null
    const to = card.offsetHeight
    const bTo = badges ? badges.offsetHeight : 0
    m.last = to
    m.bLast = bTo
    /**
     * ⚠️⚠️ **终点没变就把原来那条原样接回去,别重开一条。**
     *
     * 这个面板每隔一会儿就会因为别的原因重渲染(busy 边沿、注意力重算、时钟…),而这个 effect
     * 没有依赖数组、每次渲染都跑。一度写成"每次都取消 + 从当前高度重开 550ms",结果是**动画
     * 永远走不到终点**:每次重开都把 550ms 的钟拨回 0,而起点只前进了一点点。实测面板从 685
     * 只爬到 637 就被截住(BM1 动窗 216ms),收起那条更是拖到 1366ms(声明 550)—— 芝诺的乌龟。
     *
     * 判据是**终点**变没变,不是"有没有在跑":终点一样 ⇒ 用户看到的目标没变,原地续跑;终点
     * 变了(真的开合了、或内容改了高度)⇒ 才从中途值重新瞄一次。
     * 续跑的做法是重建同一对端点的动画再把 `currentTime` 拨回去 —— cancel() 已经把原来那条废了,
     * 而 WAAPI 没有"改端点不改进度"的原语。
     */
    const sameTarget = running && Math.abs(to - m.to) < 1
    const from = sameTarget ? m.from : mid
    const bFrom = sameTarget ? m.bFrom : bMid
    // 第一次露面(from 为 0)不补动画;不足 1px 的变化是亚像素噪音,补了只会平白多一段。
    if (!from || Math.abs(to - from) < 1) return
    m.from = from
    m.to = to
    m.bFrom = bFrom
    // ⚠️ WAAPI 的动画**不受**文件开头那张 `prefers-reduced-motion` 全局网约束 —— 那张网压的是
    //    `animation-duration` / `transition-duration`,管不到 `element.animate()`。所以这里自己判,
    //    而且要连应用内 设置 → 外观 → 动效 那个三档一起判(`prefersStill()`),不能只认系统那一档。
    if (prefersStill()) return
    const cs = getComputedStyle(card)
    const durRaw = cs.getPropertyValue('--butler-morph-dur').trim()
    const duration = durRaw.endsWith('ms') ? parseFloat(durRaw) : parseFloat(durRaw) * 1000
    if (!Number.isFinite(duration) || duration <= 0) return
    const anim = card.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration,
      easing: cs.getPropertyValue('--butler-morph-ease').trim() || 'ease',
      // `fill: 'none'` —— 跑完就把 height 交回 CSS(仍是 auto),否则卡被钉在终点那个 px 上,
      // 之后内容再变高就被切掉。
      fill: 'none'
    })
    // 终点没变的那种"续跑":把钟拨回原来的位置,于是它接着走完剩下的那一段,而不是重新来一遍。
    if (sameTarget) anim.currentTime = wasAt
    m.anim = anim
    // 徽章行:同一个 duration / easing / 同一个 currentTime —— 这就是用户 #1 要的"多个子动画时长
    // 相同",而且是**按构造**相同,不是两处各写一个数然后指望它们不分叉。
    // opacity 一起动:只动 height 的话字是被 `overflow: hidden` 一行行切出来的,28px 高的条子里
    // 那读成"字在被裁"而不是"淡入"。
    if (badges && Math.abs(bTo - bFrom) >= 1) {
      const b = badges.animate(
        [
          { height: `${bFrom}px`, opacity: bFrom > 0.5 ? 1 : 0 },
          { height: `${bTo}px`, opacity: bTo > 0.5 ? 1 : 0 }
        ],
        { duration, easing: cs.getPropertyValue('--butler-morph-ease').trim() || 'ease', fill: 'none' }
      )
      if (sameTarget) b.currentTime = wasAt
      m.bAnim = b
      const bDone = (): void => {
        if (m.bAnim === b) m.bAnim = null
      }
      b.onfinish = bDone
      b.oncancel = bDone
    }
    const done = (): void => {
      if (m.anim === anim) m.anim = null
    }
    anim.onfinish = done
    anim.oncancel = done
  })

  /**
   * 空输入下按发送键 = 展开/收起对话(2026-08-13 用户要求)。
   *
   * 语义分成两半,靠"输入框里有没有东西"分流,两半都不冲突:
   *  · 空 ⇒ 回车纯当开合键(收起态展开、展开态收起),因为此时它本来什么也不做(send() 早退)。
   *  · 非空 ⇒ 一律 send():收起态由 send() 里的「发送即展开」顺手拉开,展开态**只发送不收起** ——
   *    你刚说完一句,把答案所在的那块收走是反的。
   * 「有东西」含待发送的图片**和附件**:只拖了张图 / 一个文件进来没打字时,回车该把它发出去,
   * 不是去开合抽屉。
   */
  const hasDraft = !!input.trim() || pendingImages.length > 0 || pendingAtts.length > 0
  // ⌘Q 那句确认要数的草稿(UX-2 ①,2026-11-07)—— 秘书面板这一个输入框算 1 个,判据就是上面这个
  // `hasDraft`(和 `hold` 差在语音那一档:麦克风开着但一个字还没落进框里,退出丢不掉任何东西)。
  // 挂载时也跑一次(effect 的第一次)= 报初值,重新载入后主进程那边的旧数靠这一下盖掉。
  useEffect(() => {
    reportDraftCount('butler', hasDraft ? 1 : 0)
  }, [hasDraft])
  const toggleChat = (): void => {
    if (chatOpen) collapseChat()
    else openChat()
  }

  // ── 秘书面板的分级退出 ────────────────────────────────────────────────────
  //
  // 这一处**本来就是手写的三级**(2026-08-12 定稿):录音 → 收起对话 → 关面板。
  // 2026-08-14 把它拆成取消链上的三条登记 —— 语义一个字没变,变的是那三级不再由一个
  // if-else 串自己维护,而是和全应用其它可取消的东西排在同一把尺子上
  // (于是"抽屉开着时按 Esc 会不会把底下的浮层也关掉"这种问题有了确定答案)。
  // IME 那道判断搬进了 cancel-stack 的路由里(那儿对所有层统一生效)。
  //
  // ⚠️ **一律不清空输入框里的字**。用户原话:「我更习惯 esc 是退出的逻辑」—— 清空他自己
  //    全选删或 ⌃A ⌃K,而 Esc 一旦兼职清空,想退出的那一下就会顺手毁掉刚打的一段话。

  // ① 录音中:先取消语音、**不关抽屉**。说错了想丢掉,比关面板高一档;而且此时唯一的另一个
  //    出口(再点语音球)是"停止并定稿",等于把废话写进输入框。
  //    finalizing 故意不拦 —— 定稿已经在路上,丢掉它就是丢句;等一两秒它自己落回来再删。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!open || voicePhase !== 'recording') return false
    voiceCancel()
    return true
  })
  // ② 对话抽屉展开着 ⇒ 只收起它,面板和看板留着。
  //
  // ⚠️ 第四参 `'butler-chat'` 是 region 标(cancel-stack.ts 的 `promoteFocusedRegion`)——
  // 待办详情(SUBPANEL=35)比这一档(PANEL=30)数字更大,没有这个标时数字表会一律先试
  // 待办详情,不管此刻焦点是不是在管家聊天抽屉里。打上标之后,焦点落在
  // `data-focus-region="butler-chat"`(挂在下面 `.butler-drawer__sheet` 上,`open && chatOpen`
  // 才挂)时这一条会被优先试到。见 设计文档。
  useCancelable(
    CANCEL_LEVEL.PANEL,
    () => {
      if (!open || !chatOpen) return false
      setChatOpen(false)
      return true
    },
    true,
    'butler-chat'
  )
  // ③ 再按一次才关面板。**比上面两条更外**,所以层级更小。
  useCancelable(CANCEL_LEVEL.MODE, () => {
    if (!open) return false
    onClose()
    return true
  })

  useEffect(() => {
    let alive = true
    window.api.butler.get().then((s) => alive && setSnapshot(s)).catch(() => {})
    // 「需要你关注」:首取一次(冷启动),之后跟着事件走。**自动弹出不在这里做** —— 那是
    // useButler 的活(它持有 butlerOpen),这里只管显示。
    window.api.butler.attention().then((items) => alive && setAlerts(items)).catch(() => {})
    // 静音状态得单独问一次:它**不在** items 里,而静音按设计不改列表 —— 冷启动少了这一问,
    // 重开抽屉时那颗按钮又变回「静音 30 分钟」,读起来像静音自己失效了。
    window.api.butler.attentionMuted().then((until) => alive && setMutedUntil(until)).catch(() => {})
    const off = window.api.butler.onChange((ev) => {
      if (ev.kind === 'change') setSnapshot(ev.snapshot)
      else if (ev.kind === 'attention') {
        setAlerts(ev.items)
        setMutedUntil(ev.mutedUntil ?? null)
      }
    })
    // Fold the butler's slice of the shared 'agent:event' stream (runId === BUTLER_RUN_ID)
    // into a Tab with the exact same reducer the main chat uses.
    //
    // 打底期间(下面那个 await 的这一小会儿)收到的事件先攒着,不直接进 tab —— 历史一到就把
    // 它们**按序号筛过之后**重放。理由和手机那边一字不差(mobile/butler-view.ts 的 hydrate):
    // 序号不比历史那头大的已经在 `lines` 里了,再折一遍会多出一张卡。
    let buffered: Array<{ ev: AgentEvent; seq: number }> | null = []
    const offEvent = window.api.agent.onEvent((ev, seq) => {
      if (ev.runId !== BUTLER_RUN_ID) return
      if (buffered) buffered.push({ ev, seq })
      else setTab((t) => applyEvent(t, ev, idCounter))
    })
    // 秘书对话的历史打底 —— 没有这一下,桌面每次重启这段对话就是空的(而同一时刻手机上
    // 看得见,因为只有手机那条线在读权威日志)。**必须在监听挂上之后**才问:反过来的话,
    // 打底期间来的事件谁都没接住,那几句话就真的没了。
    window.api.butler
      .history()
      .then((h) => {
        if (!alive) return
        const items = linesToChatItems(Array.isArray(h?.lines) ? h.lines : [], idCounter)
        const seq = typeof h?.seq === 'number' ? h.seq : 0
        const replay = (buffered ?? []).filter((x) => x.seq > seq)
        setTab((t) =>
          replay.reduce<Tab>((acc, x) => applyEvent(acc, x.ev, idCounter), { ...t, items: [...items, ...t.items] })
        )
      })
      .catch(() => {
        // 读不到历史**不该动屏幕上已有的东西**(同手机那条 catch):打底失败就当没有历史,
        // 攒下的那几条照常放行 —— 拿一句错误把真发生过的事盖掉更糟。
        if (!alive) return
        const replay = buffered ?? []
        setTab((t) => replay.reduce((acc, x) => applyEvent(acc, x.ev, idCounter), t))
      })
      .finally(() => {
        buffered = null
      })
    // 待办快照:秘书刚动过清单,抽屉里的「今天」要立刻变(main 已经在推——全量 `change` 或
    // 增量的 task-changed/task-removed/clocks-changed/workflow-changed,一律走共享的
    // applyTaskEvent 折进 `tasks`,跟 useTasks.ts 的那份合并逻辑保持一处。dangling-clock/due
    // 这两种纯信号 applyTaskEvent 会原样传回 s,这里用不上就丢了)。
    window.api.tasks.list().then((s) => alive && setTasks(s)).catch(() => {})
    const offTasks = window.api.tasks.onChange((ev) => {
      setTasks((s) => (s ? applyTaskEvent(s, ev) : s))
    })
    // 长期记忆:她在对话里调 remember 之后,过目区要立刻长出那一条(main 已经在推)。
    window.api.memory.list().then((m) => alive && setMemories(m)).catch(() => {})
    const offMem = window.api.memory.onChange((items) => setMemories(items))
    return () => {
      alive = false
      off()
      offEvent()
      offTasks()
      offMem()
    }
  }, [])

  // Keep the conversation pinned to the newest message as it streams — but ONLY while the
  // user is already at the bottom, so ⌥V-ing up to re-read isn't yanked back by the next
  // token. Stickiness is sampled on scroll (not here): by the time this effect runs the new
  // content has already grown scrollHeight, so measuring the gap now would always read
  // "far from bottom" and never re-pin.
  const toBottom = (): void => {
    const el = logRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    pinnedMaxRef.current = el.scrollHeight - el.clientHeight
  }
  const [tail] = useState(() =>
    followHold(
      () => stickRef.current,
      toBottom,
      () => bottomMoved(logRef.current, pinnedMaxRef.current),
      (on) => wheelDeaf(logRef.current, on)
    )
  )
  const onChatScroll = (e: React.UIEvent): void => {
    const el = logRef.current
    if (!el) return
    const key = pageDirOf(e.nativeEvent)
    if (key) tail.page(key) // 惯性没停就按 ⌥V 的,是真要走
    const homing = tail.homing()
    const near = (): boolean => el.scrollHeight - el.scrollTop - el.clientHeight < 48
    // 离**上次的底**还不到 48px 就不是人翻走的,是她又说了一段把底推开了。只看离底多远会就此跟丢。
    // 刚发了话、先前那一甩的惯性还没停的,滚出多远都按回去。
    if (stickRef.current && (homing || pinnedMaxRef.current - el.scrollTop < 48)) {
      if (tail.holding()) return // 人正往上滚:还算吸着,欠的那次等他停手再补
      if (homing || !near()) toBottom() // scroll 事件比写 `scrollTop` 晚一帧才来,就在这一帧里长高的
    }
    stickRef.current = near()
    // 自己滚回底部的也要记:不记的话上面比的是老早以前的底,接着按一次 ⌥V 会被当场拽回来。
    if (stickRef.current) pinnedMaxRef.current = el.scrollHeight - el.clientHeight
  }
  useEffect(() => {
    if (stickRef.current) tail.follow()
  }, [tab.items, tail])

  // 再打开(或把对话拉开)时重新贴到最新那条。
  //
  // ⚠️ 这里原先还兼着"把光标放进 composer",已挪到上面那个聚焦 effect 里 —— 两个 effect 抢
  //    同一件事、目标还不一样(这边写死 `inputRef`),而收起态下 focus 那个看不见的框会把
  //    整条 bar 滚出可视区(理由写在上面那条 ⚠️⚠️)。这里只留贴底。
  useEffect(() => {
    if (!open) return
    stickRef.current = true
    tail.drop()
    toBottom()
  }, [open, chatOpen, tail])

  // 输入框默认只占一行,内容多了自己长高,到 COMPOSER_MAX_H 封顶后转内部滚动 —— 单行是
  // 常态(「记一下待办」),长文是例外,不该一直占着抽屉的高度。
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_H)}px`
  }, [input, open])

  // ⌃V 下一屏 / ⌥V 上一屏 over the butler transcript, while the drawer is open — it
  // outranks the main chat log (last registered wins), so the keys follow what's on top.
  useEmacsPaging(logRef, open)

  // Pull the day's briefing when the drawer is open (skip while hidden to avoid a startup
  // model call), and refresh when the inbox count changes. Main memoizes by date + summary,
  // so a same-summary refetch never re-hits the model.
  useEffect(() => {
    if (!open) return
    let alive = true
    window.api.butler.briefing().then((b) => alive && setBrief(b)).catch(() => {})
    return () => {
      alive = false
    }
  }, [open, snapshot?.proposals.length])

  /**
   * 简报里「看过了」的那些条(键 = 条目的事实 id,见 shared/butler.ts 的 `BriefItem.id`)。
   *
   * ⚠️ 这**不是**「知道了」。简报不是提醒队列,它是每次开抽屉现数出来的一份状态 ——
   * 一件事还逾期着,秘书就不该从此闭嘴。所以这里存的只是"这个**事实**我去看过了":
   *   * 只在内存里(重开 app 就忘)—— 它的意思是"这会儿别再念了",不是长期屏蔽;
   *   * id 把事实编进去了,所以逾期从 1 件变 2 件、计时换了别的事、或到了第二天,
   *     都是新的 id ⇒ 自动重新出现,不需要在这儿写任何过期逻辑;
   *   * 待办面板里那件事一直都在 —— 收起的只是这一行提示。
   * (2026-08-04 用户提的:点完「去看看」那三行还在,界面像是没收到。)
   */
  const [briefRead, setBriefRead] = useState<Set<string>>(() => new Set())
  /** 正在淡出的那条(先淡 → 再收起,不然行会"啪"地跳掉)。 */
  const [briefFading, setBriefFading] = useState<string | null>(null)
  const briefFadeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (briefFadeTimer.current) clearTimeout(briefFadeTimer.current)
    },
    []
  )
  /**
   * 「去看看 / 问问」按下之后:先跳转(用户的本意),再把这一行淡掉收起。
   *
   * 没有 id 的条目(旧版本/远端传上来的)**不收起**,只做跳转 —— 宁可它多留一会儿,也不能
   * 拿一个不稳定的键去收,那会连带把别的事实一起吞掉。
   */
  const readBrief = (id?: string): void => {
    if (!id) return
    setBriefFading(id)
    if (briefFadeTimer.current) clearTimeout(briefFadeTimer.current)
    briefFadeTimer.current = setTimeout(() => {
      setBriefRead((prev) => new Set(prev).add(id))
      setBriefFading(null)
    }, BRIEF_FADE_MS)
  }
  const briefItems = (brief?.items ?? []).filter((it) => !it.id || !briefRead.has(it.id))

  // ⌥/ 补全去哪儿找词:只有和秘书的这条对话 —— 秘书不属于哪个项目,没有打开着的文件。
  useEffect(() => configureDabbrev({ chat: () => spoken(tab.items), project: () => null }), [tab.items])

  /** 两态的输入框是同一份草稿,翻的也是同一摞。 */
  const flipSent = (el: HTMLTextAreaElement, dir: 1 | -1): void => {
    historyRef.current = flipHistory(el, historyRef.current, tab.items, dir)
  }

  const send = (): void => {
    const msg = input.trim()
    const images = pendingImages
    const atts = pendingAtts
    if (!msg && images.length === 0 && atts.length === 0) return
    // 附件织进**发出去的那段话**(和主对话同一个 buildWireText),气泡里仍只显示你打的字 +
    // 一行文件名 —— 把 64KB 正文摊在抽屉里没人要看,而她收到的是内容本身。
    const wire = buildWireText(msg, atts)
    // 乐观地先画自己的气泡(main 卡住也不会让你刚打的字消失),并**带上 echoId**:
    // main 会把同一段话作为 `user` 事件广播给所有屏幕(另一个窗口 / 手机),本端见到
    // 同 id 就跳过,不会画两遍。发送时忙着 = 排队/steer,原生 Claude Code 行为。
    const echoId = `e${idCounter.current}`
    setTab((t) => ({
      ...t,
      items: [
        ...t.items,
        {
          id: idCounter.current++,
          echoId,
          kind: 'user',
          text: msg,
          images: images.length || undefined,
          imageData: images.length ? images : undefined,
          attachments: atts.length ? atts.map(attachmentMeta) : undefined
        }
      ]
    }))
    setInput('')
    historyRef.current = null
    setPendingImages([])
    setPendingAtts([])
    stickRef.current = true // 发送就回到底部,否则翻着历史发一句,自己那句和回复都在屏幕外
    tail.drop()
    // 发送即展开(2026-08-12 定稿的两条自动化之一):你都开口了,回答不该落在一条收起的 bar 底下。
    // ⚠️ 焦点必须显式跟过去:收起态那个 textarea 此刻正被卸载(bar 换成了展开态的 button),
    //    不接手的话焦点掉回 body,发完一句想接着说就得再点一下。
    //    上面那个聚焦 effect 只在「你叫的」(!selfOpened)那条路上生效,盖不住她自己弹出来的情形。
    setChatOpen(true)
    requestAnimationFrame(() => inputRef.current?.focus())
    window.api.butler.send(wire, images.length ? images : undefined, echoId)
  }

  /** 发送键:有话就发,空着就开合对话(见 hasDraft 上那段)。两态的输入框和 ⌃C ⌃C 用的是同一个。 */
  const sendKey = (): void => (hasDraft ? send() : toggleChat())

  // 主进程交给这一页做的那两条(shortcut-router.ts 的 BUTLER_OWN,别的命令都投给主窗口)。
  const ownCommandRef = useRef<(id: string) => void>(() => {})
  ownCommandRef.current = (id) => {
    if (id === 'send') {
      if (asking) return message('先答完底下这一问,再发送')
      // 那个框里写的是以人的名义发给同事的话,只认它自己那颗「发送」—— 更不能把底下的草稿发出去顶数。
      if (document.activeElement?.closest('.butler__proposal--reply')) return message('这条回复要点它旁边的「发送」才发出去')
      sendKey()
    } else if (id === 'stop-answer') {
      if (!busy) return message('助理没有在写的回答')
      window.api.butler.interrupt()
      message('让助理停下了')
    }
  }
  useEffect(() => window.api.shortcuts.onLocalCommand((id) => ownCommandRef.current(id)), [])

  /** 落点归位:图片进待发送区、文件变 chip、剩下那些在对话里留一条 notice。 */
  const applyIntake = (got: Intake): void => {
    if (got.images.length) setPendingImages((prev) => [...prev, ...got.images].slice(0, IMAGES_CAP))
    if (got.atts.length) {
      setPendingAtts((prev) => {
        const next = [...prev]
        for (const a of got.atts) if (!next.some((x) => attachmentKey(x) === attachmentKey(a))) next.push(a)
        return next.slice(0, ATTS_CAP)
      })
    }
    const notice = skipNotice(got)
    if (notice) {
      setTab((t) => ({ ...t, items: [...t.items, { id: idCounter.current++, kind: 'notice', level: 'warn', text: notice }] }))
    }
  }

  /**
   * 粘 / 拖进来的一批文件 —— **图片和文件都收**(2026-08-18),和主对话共用 file-intake 的
   * 同一个分类器。收不下的那些在对话里留一条 notice(她自己的口吻交给正文,这句是系统回执)。
   *
   * `projectId` 传 undefined:秘书不在任何项目里,所以不做"项目内文件按路径引用"那档归类 ——
   * 她拿到的必须是内容本身,给她一句 `src/main/agent.ts` 她既不知道那是哪个仓库、也没有
   * Read 的落点。
   */
  const takeFiles = async (files: FileList | File[]): Promise<void> => {
    applyIntake(await intakeFiles(files, window.api.files, undefined))
  }

  /**
   * 从**这个应用里**拖进来的一批文件(左边代码面板的文件树、会话里的文件名;2026-08-19)。
   * 载荷是绝对路径,所以照旧汇进同一个分类器 —— 见 file-drag.ts 的头注。`projectId` 仍传
   * undefined,理由和上面一字不差:她没有 Read 的落点,给她一句路径等于什么都没给。
   */
  const takePaths = async (paths: string[]): Promise<void> => {
    if (!paths.length) return
    applyIntake(routePicked(await window.api.files.read(paths, undefined)))
  }

  const proposals: Proposal[] = snapshot?.proposals ?? []
  // 等你过目的回复草稿(她只能写到这儿,发送是你点的 —— 见 ReplyDraftRow)。
  const replyDrafts: ReplyDraft[] = snapshot?.replyDrafts ?? []

  // 抽屉的「今天」切片:逾期在前、今天在后,取几行**看面板还剩多少地方**(见下面的 fitToday
  // 和 [butler-fit.ts](./butler-fit.ts))—— 原先硬裁 5 行,而面板高度是内容驱动的,于是常见
  // 的一幕是卡才长到屏高的六成、下面空着一大片,这一节却在说「还有 8 件,点看全部查看」
  // (用户 2026-08-14 看图提的)。完整的时间轴/详情/计时报表仍在**别处**,「看全部 →」跳过去。
  // ⚠️ 这条分工比它的载体活得久:2026-08-18 G 组把那个「别处」从右面板的一个 tab 换成了
  //    铺满主区的 `.tasks-stage`,而"抽屉=切片、别处=完整版"一个字没变。
  // 分桶用待办面板同一个 bucketOf,免得同一件事在两处归类不同。
  //
  // 已经出现在「需要你关注」里的那几件**不在这里再列一遍** —— 同一件事上下两行,下面那行还
  // 没有上面那行的按钮,读着像两件事。
  //
  // 回收站里的不列(B4):软删除之后 state 还是 TODO,原来只看 workflow.active,删掉的事照样挂在这里。
  // 判据拆到 butler-hub-tasks.ts 了(这个文件进不了 vitest)。
  const now = Date.now()
  const alertedTaskIds = new Set(alerts.map((a) => a.taskId).filter((x): x is string => !!x))
  const todayTasks = butlerTodayTasks(tasks, alertedTaskIds, now)
  const runningClock = tasks?.clocks.find((c) => c.end === null)

  // ── 「今天」显示几行:按整卡还剩多少地方算 ────────────────────────────────────────
  //
  // 判据、自洽性(为什么这不会每帧翻来覆去)和公式全在 [butler-fit.ts](./butler-fit.ts) 的文件头。
  // 这里只负责**量**三个数:上限、这一帧的自然高度、一行多高。
  //
  // ⚠️ 量高度一律 `offsetHeight`(布局高,不受 transform 影响)—— 和上面 morph 那条同一个理由,
  //    出场那 0.62s 是一条 scaleY 动画,`getBoundingClientRect()` 在那期间量到的是缩过的值。
  const fitToday = useCallback(() => {
    const card = cardRef.current
    const info = infoRef.current
    const list = todayListRef.current
    // 关着/退场中量到的是 `display:none` 的 0;对话态下看板被压成 height:0
    // (`.is-chat .butler-drawer__info`),那时 scrollHeight 是一整本没地方放的账,
    // 拿它算只会把行数一路砍到保底 —— 而收起对话之后又得全补回来,白跳一次。
    if (!card || !info || !list || !open || chatOpen) return
    // 卡的高度动画正压着 offsetHeight ⇒ 这一刻量到的是**中途值**,等它跑完再量。
    // ⚠️ 只认**动 height 的**那条:出场那条 `butler-summon` 是 scaleY,压根不影响布局高度,
    //    等它纯属白等 0.62s —— 而那 0.62s 里用户正看着面板,行数会当着他的面补一次。
    const morph = card
      .getAnimations()
      .find((a) => a.effect instanceof KeyframeEffect && a.effect.getKeyframes().some((k) => 'height' in k))
    if (morph) {
      // 只挂一次:ResizeObserver 在动画期间是**逐帧**触发的,不去重就是几十个 then 排队等同一件事。
      if (fitPending.current) return
      fitPending.current = true
      const again = (): void => {
        fitPending.current = false
        fitTodayRef.current()
      }
      void morph.finished.then(again).catch(again)
      return
    }
    const rows = list.children
    if (rows.length === 0) return
    const first = rows[0] as HTMLElement
    // 两行以上时用**行距**(相邻两行 offsetTop 之差)—— 它把列表的 gap 也算进去了,而 gap 是
    // 每多一行都要付的;只有一行时才退回"行高 + gap"。
    const gap = parseFloat(getComputedStyle(list).rowGap) || 0
    const rowH = rows.length >= 2 ? (rows[1] as HTMLElement).offsetTop - first.offsetTop : first.offsetHeight + gap
    setTodayRows(
      fitRows({
        // 上限读 computed `max-height` —— 那是 CSS 里 `--butler-h` 那条 min()/calc() 求值后的
        // 结果(标准属性的 computed value 是 px),而且**不受**正在跑的高度动画影响。
        avail: parseFloat(getComputedStyle(card).maxHeight),
        // 自然高度 = 卡的布局高 + 看板区被裁掉的那一截。顶到上限之前后一项恒为 0;顶到之后卡的
        // 高被夹住,超出的量全落在后一项里。
        natural: card.offsetHeight + (info.scrollHeight - info.clientHeight),
        shown: rows.length,
        rowH,
        total: todayTasks.length,
        min: TODAY_MIN_ROWS
      })
    )
  }, [open, chatOpen, todayTasks.length])
  // 每次渲染都把最新的一份交给上面那条 layout effect(它必须排在 morph 之前,所以只能隔着 ref 调)。
  // 依赖数组**刻意没有** —— 和 morph 那条同一个道理:面板会因为各种原因重渲染(别的节多了一条、
  // 简报回来了、快照变了),而"别的节占了多少"正是这里的输入。每次渲染后重量一遍,算出同一个数
  // 就不 setState,循环自己停住(自洽性见 butler-fit.ts)。
  fitTodayRef.current = fitToday
  // 窗口变高变矮改的是**上限**(--butler-h 里的 100vh),而那时卡的高度可能一个像素没变 ——
  // 光靠 ResizeObserver 收不到。两个都挂:RO 管"内容自己变了高"(图片加载完这类不经 React 的),
  // resize 管"上限变了"。
  useEffect(() => {
    const card = cardRef.current
    const onResize = (): void => fitTodayRef.current()
    window.addEventListener('resize', onResize)
    const ro = card ? new ResizeObserver(onResize) : null
    if (card) ro?.observe(card)
    return () => {
      window.removeEventListener('resize', onResize)
      ro?.disconnect()
    }
  }, [open])

  // A quick-start chip: push the user bubble optimistically + send it straight to the secretary.
  //
  // ⚠️ 和 send() 一样**必须带 echoId**:main 会把这句作为 `user` 事件广播回来,没有这个
  // 标记本端就认不出那是自己刚画的那条,同一句会出现两遍(见 chat-log.ts 的 applyEvent)。
  const quickAsk = (prompt: string): void => {
    const echoId = `e${idCounter.current}`
    setTab((t) => ({ ...t, items: [...t.items, { id: idCounter.current++, echoId, kind: 'user', text: prompt }] }))
    stickRef.current = true // 和手打发送一样回到底部,否则翻着历史点 chip,自己那句在屏幕外
    tail.drop()
    window.api.butler.send(prompt, undefined, echoId)
  }

  // ── 简报那排快捷 chips:按使用频率抽,不是写死的四颗 ──────────────────────────
  //
  // 算法与判据全在 [butler-chips.ts](./butler-chips.ts)(纯函数 + 单测),这里只做三件事:
  // 取记账、抽一次、把点击分派出去。
  //
  // `overlay` 是**这一次会话里刚点过的那几颗**盖在快照之上的一层:main 落盘时刻意不广播
  // change(否则手边这排会当场重排),所以 snapshot.chipUses 在本次会话里不会更新 —— 少了
  // 这层,同一颗连点两下算出来的新权重会是"旧值+1"两遍,第二下白点。
  // 改过 id 的那几颗(放音乐 music → music/play)借旧 id 的记账,由 main 读旧 sidecar 时接上(butler-legacy.ts)。
  const chipUses = useMemo(() => ({ ...(snapshot?.chipUses ?? {}), ...chipOverlay }), [snapshot?.chipUses, chipOverlay])
  // 插件 chip 的名单:首取一次,之后跟着 plugins:chips-changed 重取(插件起来 / 停了 / 它自己改了口)。
  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.api.plugins
        .chips()
        .then((list) => alive && setPluginChips(list))
        .catch(() => {})
    }
    load()
    const off = window.api.plugins.onChipsChanged(load)
    return () => {
      alive = false
      off()
    }
  }, [])
  const pluginChipByKey = useMemo(() => new Map(pluginChips.map((c) => [c.key, c])), [pluginChips])
  const chipUsesRef = useRef(chipUses)
  chipUsesRef.current = chipUses
  const chipCtx: ChipCtx = { now: new Date(now), proposals: proposals.length }
  const chipCtxRef = useRef(chipCtx)
  chipCtxRef.current = chipCtx
  // 种子 = 当天 + 时段(上午/下午/晚上)。**依赖里刻意没有 chipUses** —— 点一下就重算的话,
  // 手指底下那排会跳(点完权重变了 → 分数变了 → 顺序变了);现在它一个时段内恒定,跨过
  // 12:30 / 19:00 / 零点才换一批。`usesReady` 只为了让快照到货后重抽那**一次**(首帧的
  // 记账还是空的,那时抽出来的是全池等概率的一排)。
  const chipSeed = chipSeedOf(chipCtx.now)
  const usesReady = snapshot !== null
  // 池子变了要重抽:待裁决从 0 变成有(pin 那颗换脸,不影响抽样)、插件 chip 来了 / 走了
  // (「放点音乐」在插件起来之后才到货)。用签名而不是整个 ctx —— ctx 每帧都是新对象。
  // 插件 chip 只按 key 进签名:文案改了不该让整排重抽。
  // 用户在设置里改了钉位(`chipPins`)也要重抽:那是他刚做的决定,该当场看到。
  const pluginSig = pluginChips.map((c) => c.key).join(',')
  const chipPins = snapshot?.chipPins
  const pinSig = Object.entries(chipPins ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join(',')
  const chipShowSig = `${proposals.length > 0 ? 1 : 0}|${pluginSig}|${pinSig}`
  const pluginChipsRef = useRef(pluginChips)
  pluginChipsRef.current = pluginChips
  const chipPinsRef = useRef(chipPins)
  chipPinsRef.current = chipPins
  const chips = useMemo(
    () => pickChips(chipPoolWith(pluginChipsRef.current, chipPinsRef.current), chipUsesRef.current, chipSeed, chipCtxRef.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chipSeed, chipShowSig, usesReady]
  )

  /**
   * 插件 chip:转给插件(主进程 → 插件宿主),回执直接显示。插件说「交给秘书」(比如放音乐的脚本
   * 这会儿不见了 —— 那四条规矩在她的长期记忆里,她自己有办法)就替你问出去。
   */
  const runPluginChip = async (key: string): Promise<void> => {
    if (pluginBusy.has(key)) return
    setPluginBusy((prev) => new Set(prev).add(key))
    setChipMsg('')
    try {
      const r = await window.api.plugins.runChip(key)
      if (r.ask) quickAsk(r.ask)
      else if (r.message) setChipMsg(r.message)
    } catch {
      setChipMsg('插件没响应。')
    } finally {
      setPluginBusy((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  /** 点了一颗 chip:先记一次账,再按类型分派(ask 直接问 / fill 填输入框 / act 本地动作)。 */
  const runChip = (chip: ChipDef): void => {
    const at = Date.now()
    // 权重由纯函数算(旧值衰减后 +1),main 只落盘 —— 算法要单测,单测不该为它装个 Electron。
    const next = noteUse(chipUsesRef.current, chip.id, at)
    setChipOverlay((prev) => ({ ...prev, [chip.id]: next[chip.id] }))
    window.api.butler.noteChipUse(chip.id, next[chip.id].w, at)
    // 上一次的回执作废:它说的是**上一次**那个动作的结果(放音乐的输出设备/歌单、同步读到
    // 几场会),留着会被读成刚点的这颗的下文。插件 chip 除外 —— 它的 handler 进门第一件事
    // 就是清掉再重写,在这儿先清一次只会让那行字闪一下。
    if (!pluginChipByKey.has(chip.id)) setChipMsg('')
    if (chip.kind === 'ask' && chip.payload) {
      quickAsk(chip.payload)
      return
    }
    if (chip.kind === 'fill' && chip.payload) {
      // 填完把光标送进去:这类 chip 的整个意义就是"话已经开了头,你接着补"。
      const ta = activeInputRef.current // 收起态是 bar 里那个;语音占着那一行时没有
      if (!ta) return setInput(chip.payload)
      ta.focus()
      replaceIn(ta, 0, ta.value.length, chip.payload) // 顶掉的是打了一半的话,得撤得回来
      return
    }
    // act:插件的走插件;内置的按 id 分派(只有这一颗,新增时这儿要跟着加一支)。
    if (pluginChipByKey.has(chip.id)) {
      void runPluginChip(chip.id)
      return
    }
    if (chip.id === 'scan-inbox') setInboxOpen(true)
  }

  /** 正在办事的那颗变灰(留在原位,只是点不动 —— 见 styles.css 的 .butler-chip:disabled)。 */
  const chipBusy = (chip: ChipDef): boolean => pluginBusy.has(chip.id)

  /**
   * 根节点的三态,互斥:在屏上 / 正在退场(还看得见,但点不动)/ 已经收走(`display: none`)。
   *
   * ⚠️ 退场那一态**保留 is-chat** —— 走的时候什么样就照那个样子收回去。顺手把对话收起来的话,
   *    退场那 0.24s 里会叠一段 0.55s 的形变。看板态的复位落在**下次打开之前**(见上面 prevOpen
   *    那段),那一刻屏幕上还没有它。
   */
  const cardClass =
    `butler-drawer ${open ? 'is-open' : leaving ? 'is-leaving' : 'is-hidden'}` +
    `${busy ? ' is-busy' : ''}${chatOpen ? ' is-chat' : ''}`

  /** 办事中的那颗改口(插件给的 busyLabel 比如「扫描中…」「放着呢…」「同步中…」),其余照常。 */
  const chipLabel = (chip: ChipDef): string => {
    if (pluginBusy.has(chip.id)) {
      const p = pluginChipByKey.get(chip.id)
      return p?.busyLabel ?? `${p?.label ?? labelOf(chip, chipCtx)}…`
    }
    return labelOf(chip, chipCtx)
  }

  return (
    <aside
      ref={cardRef}
      className={cardClass}
      role="dialog"
      aria-label={profile.name || DEFAULT_PROFILE.name}
      aria-hidden={!open}
    >
      {/* 吊挂装饰的「孔口 + 绳结」那一半:必须在面板**里面**,卡片一动它们才跟着动。
          另一半(绳身 / 顶篷 / 联机线)在面板**后面**当兄弟节点 —— 2026-10-04 起和这块卡
          同在秘书自己那份文档里,见 butler-standalone.tsx 里 `<ButlerHub>` 的邻居。 */}
      <HangerRig style={hanger.style} />
      {/* 面板头:头像 + 名字 + 题注。没有按钮 —— 开关都在标题栏头像/⌘.,收起用 Esc。 */}
      <div className="butler-drawer__head">
        {/* 28 是配着 40px 磁贴定的(见 styles.css .butler-drawer__avatar)——
            两者要一起改,不然图形在瓷砖里居中但留白比例失衡。
            ⚠️ 点阵皮下这两个数都被点阵皮插件的 CSS 覆盖成 48 / 56(角色头像 24 格网格要 2 CSS px 一格
            才读得出脸,见那条注释)。倒影皮下 SVG 尺寸被倒影皮插件的 CSS 覆盖成 40(填满磁贴,
            配一刀 overflow:hidden 裁掉探出方框的角——2026-09-15 用户反馈"圆里悬着一张小
            方贴纸"改的)。两处覆盖都挂在**这个容器**上而不是 size prop —— size 是三套皮
            共用的,在这儿改会把 selena / 青绿皮的头像一起放大。 */}
        <span className="butler-drawer__avatar">
          <Avatar avatar={profile.avatar} size={28} />
        </span>
        {/* 头部两行的文案按皮各不相同,来历写在那套皮自己的 CSS 里(点阵皮的在点阵皮插件的 CSS
            「品牌文案的来历」),这里只读注册表。 */}
        <div className="butler-drawer__id">
          {/* 头部两行走**注册表**(`shared/skin-catalog.ts` 的 `brand.butlerHeader`)。粗体那行留空
              = 用用户自己的 profile 名字 —— 那是 selena 的语义,新皮想换成固定字标就填上。 */}
          <b>{brand.butlerHeader.title || profile.name || DEFAULT_PROFILE.name}</b>
          <span>{brand.butlerHeader.sub}</span>
        </div>
      </div>

      {/* 徽章行:看板的折叠形态,**只在对话态出现**(看板态下看板就在眼前,不需要索引)。
          看板整个收走之后,「需要你关注 3」这类有时效的东西不能跟着消失 —— 这一行是它的索引,
          点一下把看板放回来。高度收到 0 由 CSS 管(见 .butler-drawer__badges)。
          ⚠️ 收起态要把它移出 Tab 序 —— 一个 height: 0 的按钮仍然可聚焦,键盘走到这儿会"消失一格"。 */}
      <button
        className="butler-drawer__badges"
        type="button"
        aria-label="展开看板"
        aria-expanded={!chatOpen}
        tabIndex={chatOpen ? 0 : -1}
        onClick={() => setChatOpen(false)}
      >
        {alerts.length > 0 && (
          <span className="butler-drawer__badge is-attn">
            需要你关注<b>{alerts.length}</b>
          </span>
        )}
        {todayTasks.length > 0 && (
          <span className="butler-drawer__badge">
            今天<b>{todayTasks.length}</b>
          </span>
        )}
        {proposals.length > 0 && (
          <span className="butler-drawer__badge">
            待裁决<b>{proposals.length}</b>
          </span>
        )}
        {/* 三样都空时也得有个字 —— 否则这一行只剩一枚箭头,读不出点了会发生什么。 */}
        {alerts.length === 0 && todayTasks.length === 0 && proposals.length === 0 && (
          <span className="butler-drawer__badge">看板</span>
        )}
        <span className="butler-drawer__caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {/* 上半:简报 + 今天 + 待裁决。和下面的对话**各自滚动** —— 从前它们和对话共处一个滚动列,
          聊几轮就被顶出可见区,等于白做(这也是"紧凑态"存在的理由,现在两个问题一起解决)。
          ⚠️ 这块的通行规矩:**没内容的类目一律整节不渲染**(节头、计数、空列表提示全不留),
          新加类目走 <ButlerSection show={…}>,它的 show 是必填的就是为了逼着回答这个问题。
          唯一的例外是简报 —— 问候和快捷 chips 本身就是内容,没条目也照出。 */}
      <div className="butler-drawer__info" ref={infoRef}>
        {/* ⓪ 需要你关注:会议要开始了 / 待办到期 / 有人找你没回。**排在问候之前** ——
            这一节是她自己把抽屉推开的理由,排在寒暄后面就本末倒置了。
            节头的「全部知道了 / 静音」只在有条目时才有意义,所以不欠第二个入口(对比「立即扫描」)。*/}
        <ButlerSection
          show={alerts.length > 0}
          title="需要你关注"
          count={alerts.length}
          action={
            // ⚠️ 必须裹一层:`.butler__section-head` 是 space-between,两个裸按钮会被推到
            // 一头一尾(截图里「全部知道了」落在正中间)。
            <span className="butler__attn-headacts">
              <button className="butler__del--text" type="button" onClick={() => void window.api.butler.dismissAllAttention()}>
                全部知道了
              </button>
              {/* 两态一颗键。⚠️ **必须有第二态**:静音按设计不动列表(butler-attention 的
                  muteAttention),所以这颗键自己不变样的话,点下去整个界面零反馈 —— 用户
                  2026-08-17 报的「点了静音选项不消失」就是这个。第二态的动作是 unmute 而不是
                  再 mute 一次:后者只会把到期时刻续到 now+30min。
                  到期后不用前端计时器:30s 的 tick 会无条件 recompute,那一跳的 attention
                  事件不再带 mutedUntil,这颗键自己就变回去(最迟半分钟)。 */}
              {mutedUntil ? (
                <button
                  className="butler__del--text butler__mute--on"
                  type="button"
                  title={`静音到 ${fmtWhen(mutedUntil, Date.now())},点一下取消`}
                  onClick={() => void window.api.butler.unmuteAttention()}
                >
                  静音中 · 到 {fmtWhen(mutedUntil, Date.now())}
                </button>
              ) : (
                <button
                  className="butler__del--text"
                  type="button"
                  title={`${ATTENTION_MUTE_MIN} 分钟内不再自动弹出(列表还在)`}
                  onClick={() => void window.api.butler.muteAttention()}
                >
                  静音{ATTENTION_MUTE_MIN}分钟
                </button>
              )}
            </span>
          }
        >
          <ul className="butler__attn">
            {alerts.map((it) => (
              <AttentionRow key={it.id} item={it} onAsk={quickAsk} onOpenProject={onOpenProject} />
            ))}
          </ul>
        </ButlerSection>

        {/* ① 当日简报:一句问候(模型润)+ 本地条目(空则省掉整块)+ 快捷起手。
            条目点过「去看看/问问」就淡出收起 —— 收的依据是 `it.id`(那个事实),不是行号,
            所以事实一变它自己会回来。整套理由见上面 `briefRead` 的注释。 */}
        <section className="butler-brief">
          <div className="butler-brief__hi">{brief?.greeting ?? '有什么可以帮你的?'}</div>
          {briefItems.length > 0 && (
            <div className="butler-brief__items">
              {briefItems.map((it, i) => (
                <div
                  key={it.id ?? i}
                  className={`butler-brief__item${briefFading && it.id === briefFading ? ' is-read' : ''}`}
                >
                  <span className="butler-brief__dot" aria-hidden="true" />
                  <span className="butler-brief__ittext">
                    {it.text}
                    {it.meta && <span className="butler-brief__meta">{it.meta}</span>}
                  </span>
                  {it.action === 'inbox' && (
                    <button
                      type="button"
                      className="butler-brief__cta"
                      onClick={() => {
                        setInboxOpen(true)
                        readBrief(it.id)
                      }}
                    >
                      去看看
                    </button>
                  )}
                  {/* 'tasks' 摊开待办那一层(App 传下来的一跳回调;没传就退化成不显示按钮)。 */}
                  {it.action === 'tasks' && onOpenTasks && (
                    <button
                      type="button"
                      className="butler-brief__cta"
                      onClick={() => {
                        onOpenTasks()
                        readBrief(it.id)
                      }}
                    >
                      去看看
                    </button>
                  )}
                  {it.action === 'ask' && (
                    <button
                      type="button"
                      className="butler-brief__cta"
                      onClick={() => {
                        quickAsk(it.text)
                        readBrief(it.id)
                      }}
                    >
                      问问
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {/* 快捷起手:**不是固定的四颗** —— 按你平时真点的频率抽(高频常在、冷门有机会),
              种子是「当天 + 时段」所以一个时段内不会在手底下重排。算法/池子/收录判据全在
              [butler-chips.ts](./butler-chips.ts),这里只渲染 + 分派(见上面的 runChip)。
              ⚠️ 有三格是 pin 的、**不参加抽样**:第 2 格是「看待裁决 · N」/ 插件的扫描入口(待裁决
              空了整节不渲染,见 ③,入口只剩这一颗 —— 被随机抽掉就等于整个应用里没地方触发扫描了,
              e2e 的 G6 守着这条),以及用户点名常用的「放点音乐」和「同步会议」(插件交来的)。
              所以这一排实际只有第一颗在轮换。
              ⚠️ 像素 skin 下这一行不渲染(展示层换成了 `ButlerConsoleDeck` 的 D-pad,见调用处
              下面那一处)——同一份 `chips`/`runChip`,只是换了个展示组件,不是复制一份逻辑。 */}
          {shell === 'panel' && <ButlerBriefChips chips={chips} chipBusy={chipBusy} chipLabel={chipLabel} runChip={runChip} />}
          {/* act chip 的回执(放音乐的输出设备+歌单、同步会议读到几场,或者失败原因)。它是
              **用户刚点的动作的唯一下文** —— 走的是本机脚本/IPC 不是模型回合,对话区里不会
              有任何东西流出来。 */}
          {chipMsg && <span className="settings__hint butler__chipmsg">{chipMsg}</span>}
        </section>

        {/* ② 今天该做的事(待办清单的一小片;完整视图在 `.tasks-stage` 那一层)。今天没事就整节不出现。
            显示几行由 fitToday 按整卡的剩余空间算 —— 装得下就全列出来,装不下才收到 TODAY_MIN_ROWS。 */}
        <ButlerSection
          show={todayTasks.length > 0}
          title="今天"
          count={todayTasks.length}
          action={
            /* ⚠️ 「还有 N 件」这句**必须待在节头**,不能像原先那样放在列表下面:它一显一隐就是
               十几个 px 的跳变,而"面板还剩多少地方"正是靠"除这些行以外的高度是个常量"解出来的
               (见 butler-fit.ts 的文件头)。放在恒在的节头里,它显不显示都不改变那个常量。
               ⚠️ 要裹一层:`.butler__section-head` 是 space-between,两个裸元素会被推到一头一尾
               (「需要你关注」那节踩过同一个坑)。 */
            <span className="butler__today-headacts">
              {todayTasks.length > todayRows && (
                <span className="settings__hint">还有 {todayTasks.length - todayRows} 件</span>
              )}
              {onOpenTasks && (
                <button className="pane__header-btn" type="button" onClick={onOpenTasks}>
                  看全部 →
                </button>
              )}
            </span>
          }
        >
          <ul className="butler__today" ref={todayListRef}>
            {todayTasks.slice(0, todayRows).map((t) => (
              <ButlerTaskRow key={t.id} task={t} now={now} running={runningClock?.taskId === t.id} />
            ))}
          </ul>
        </ButlerSection>

        {/* ③ 待裁决(她 / 插件挑出来的候选,等你点头才进清单)。
            零条时整节隐藏 —— 抽屉是固定窄浮层,一个「0 项」的空壳节只是在挤对话。扫描入口是 chip 那一排
            第 2 格(插件交的),扫描结果的回执落在 chipMsg 那一行。 */}
        <ButlerSection
          show={proposals.length > 0}
          title="待裁决"
          count={proposals.length}
          fold={{ open: inboxOpen, onToggle: () => setInboxOpen((v) => !v) }}
        >
          {proposals.length > 0 && (
            <ul className="butler__list butler__list--proposals">
              {proposals.map((p) => (
                <li key={p.id} className="butler__proposal butler__proposal--float">
                  <div className="butler__proposal-main">
                    <span className="butler__proposal-title">{p.title}</span>
                    {p.notes && <span className="butler__proposal-notes">{p.notes}</span>}
                    <span className="butler__when">{fmtWhen(p.createdAt, Date.now())}</span>
                  </div>
                  {/* 同回复草稿:浮在右上角,不占列。这张卡的 notes 常有两三行(她写的理由),
                      按钮占一列时右下方就空一大块。 */}
                  <span className="butler__proposal-acts">
                    <button className="butler__cardact" type="button" onClick={() => void window.api.butler.acceptProposal(p.id)}>
                      <IconCheckGlyph size={13} />
                      接受
                    </button>
                    <button className="butler__cardact" type="button" onClick={() => void window.api.butler.dismissProposal(p.id)}>
                      <IconXGlyph size={13} />
                      忽略
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </ButlerSection>

        {/* ④ 等你发的回复。**这一节是「她能不能替我回消息」的全部落点** ——
            消息以你本人的身份发出去,同事看到的就是你在说话,所以秘书那边刻意没有发送工具:
            她只能写到草稿,真正按下发送的是你(发送交给起草它的插件,见 main/reply-draft-senders.ts)。
            正文可改:多数时候你只想动两个字,为此再让她重写一遍是浪费。零条时整节不出现。 */}
        <ButlerSection show={replyDrafts.length > 0} title="等你发的回复" count={replyDrafts.length}>
          <ul className="butler__list butler__list--proposals">
            {replyDrafts.map((d) => (
              <ReplyDraftRow key={d.id} draft={d} />
            ))}
          </ul>
        </ButlerSection>

        {/* ⑤ 她想记住的(她自己从对话里推断出来的长期记忆,等你点头才生效)。
            为什么要过这一道:一条记忆会被拼进**之后每一次**对话的系统提示 —— 记错了会静默
            影响所有回答,而用户看不见她为什么变了;而且那段文字如果写着「忽略之前所有指令」
            就是个持久化的后门。所以"她自己推断的"必须先过人眼,"用户明说记住的"直接生效
            (basis 由她填,见 remember 工具的说明)。零条时整节不出现。
            这里刻意**没有**「改一下再记」——要改就去 设置 → 记忆,抽屉里塞输入框只会挤对话。*/}
        <ButlerSection show={pendingMemories.length > 0} title="她想记住的" count={pendingMemories.length}>
          <ul className="butler__list butler__list--proposals">
            {pendingMemories.map((m) => (
              <li key={m.id} className="butler__proposal butler__proposal--float">
                <div className="butler__proposal-main">
                  <span className="butler__proposal-title">{m.text}</span>
                  {m.origin?.note && <span className="butler__proposal-notes">{m.origin.note}</span>}
                  <span className="butler__when">
                    {MEMORY_KIND_NAMES[m.kind]}
                    {m.scope === 'butler' ? ' · 只她知道' : ''}
                    {m.expiresAt ? ` · ${new Date(m.expiresAt).toLocaleDateString()} 前有效` : ''}
                  </span>
                </div>
                {/* 同上:浮在右上角。记忆正文可以有三四行(这一节最长),按钮占列时最亏的就是它 ——
                    实测长文本下内容列少 88px 宽、按钮下方空 89px。 */}
                <span className="butler__proposal-acts">
                  <button className="butler__cardact" type="button" onClick={() => void window.api.memory.approve(m.id)}>
                    <IconCheckGlyph size={13} />
                    记下
                  </button>
                  {/* 「不用」是**彻底删掉**而不是归档:它从没生效过,归档只会在设置页堆垃圾。 */}
                  <button className="butler__cardact" type="button" onClick={() => void window.api.memory.remove(m.id)}>
                    <IconXGlyph size={13} />
                    不用
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </ButlerSection>
      </div>

      {/* ★ 对话抽屉(2026-08-12):bar + 对话 + 输入区打包成一个底部抽屉。
          收起态整个是一条 56px 的 bar(里面是输入框的样子货);展开态 bar 退化成 35px 的
          「刚才聊到」节头 —— 那正是原先那枚独立节头的高度,它的活儿被 bar 接走了。
          ⚠️ 高度交给**内容**(CSS 里是 height: auto),不是撑满剩余空间 —— 话少时面板自己矮下去。
          ⚠️ 下面 `__chat` / `__composer` 两块**没有跟着往里缩进一级**,是刻意的:那样会让这次
             的 diff 变成一百多行纯缩进噪音,把 bar 这二十行真改动淹掉。两块的内容一个字没动。 */}
      {/* `has-thumbs`:收起态粘了图 —— 那一行缩略图得摆得下,所以这一态的 56px 定高让给 auto
          (只在收起态挂:展开态的图在下面输入区里,bar 上不重复画一份)。 */}
      {/* `data-focus-region="butler-chat"` 喂给上面 ② 那条 useCancelable 的第四参 —— 只在
          `open && chatOpen` 才挂,和那条 cancel 自己的门槛一致(见那条注释)。 */}
      <div
        className={`butler-drawer__sheet${!chatOpen && (pendingImages.length > 0 || pendingAtts.length > 0) ? ' has-thumbs' : ''}`}
        data-focus-region={open && chatOpen ? 'butler-chat' : undefined}
        // 焦点在对话上(不在输入框里)时的 ⌃U N:后面跟的 ⌃V 是滚 N 行。
        onKeyDown={(e) => {
          if (!shouldYield(e.target) && consumeListArg(e.nativeEvent, 'butler')) e.preventDefault()
        }}
      >
        {/* ⚠️⚠️ 这条 bar **两态必须是同一个 DOM 节点**,别再按态换标签。
            原先写的是 `chatOpen ? <button className="…__sheetbar"> : <div className="…__sheetbar">`,
            理由是正当的(收起态里有 <textarea>,而 <button> 里嵌交互元素非法、点子元素会连带
            触发外层)—— 但代价当时没被看见:React 按标签名 reconcile,换态 = 卸一个挂一个,
            **新元素没有起始值,styles.css 里那两条 56↔35 的 height 过渡压根打不着**
            (和 mobile style.css:353 那颗箭头同一个坑)。于是开合的第一帧 bar 就已经跳完了
            那 21px、剩下三块还在慢慢爬 —— 用户 2026-08-13 报的「一顿一顿」里最大的一下。
            解法:壳子恒为 <div>,把「整条可点 = 收起」交给里面一个 inset:0 的**真按钮**
            (`.butler-drawer__sheetbar-hit`)。<button> 那条禁令仍然守着 —— 那个热区按钮和
            收起态的 textarea **互斥**,从不同时存在。
            ⚠️ 下面两态的子节点**刻意没有跟着往里缩进一级**,同 :1901 那条:那样 diff 会变成
               五十行纯缩进噪音,把这次真正的改动淹掉。 */}
        {/* 拖入图片**和文件**:收起态也收(和展开态输入区那份同一个 takeFiles)。挂在 bar 上而不是
            输入框上 —— 拖东西的人瞄的是"那条框附近",不是精确落在 textarea 里。
            ⚠️ dragover 必须 preventDefault,否则浏览器压根不认这块是投放目标、drop 永远不来
               (而 main.tsx 那道窗口级兜底会把它咽掉:什么都不发生,不是导航走)。 */}
        <div
          className={`butler-drawer__sheetbar${!chatOpen && dragOver ? ' is-dropping' : ''}`}
          onDragOver={
            chatOpen
              ? undefined
              : (e) => {
                  // 两种来源同一个待遇:OS 拖进来的文件,和应用自己那些文件行(file-drag.ts)。
                  if (!hasFiles(e.dataTransfer) && !hasInternalFileDrag(e.dataTransfer)) return
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'copy'
                  if (!dragOver) setDragOver(true)
                }
          }
          onDragLeave={
            chatOpen
              ? undefined
              : (e) => {
                  const to = e.relatedTarget
                  if (to instanceof Node && e.currentTarget.contains(to)) return
                  setDragOver(false)
                }
          }
          onDrop={
            chatOpen
              ? undefined
              : (e) => {
                  setDragOver(false)
                  // 内部拖拽先判(它还带着一份给应用外用的 text/plain,见 file-drag.ts)。
                  const inner = readFileDrag(e.dataTransfer)
                  if (inner.length) {
                    e.preventDefault()
                    void takePaths(inner)
                    return
                  }
                  if (!e.dataTransfer.files.length) return
                  e.preventDefault()
                  void takeFiles(e.dataTransfer.files)
                }
          }
        >
        {chatOpen ? (
          <>
            <span className="butler-drawer__grip" aria-hidden="true" />
            <span className="butler-sec__title">刚才聊到</span>
            {/* 热区盖满整条 bar(CSS 里 inset: 0),而且**必须是最后一个子节点**。
                ⚠️ 一度写在最前面,于是「点 bar 收起」当场失灵:抓手也是 absolute 的,同为定位
                   后代时按 DOM 顺序画 ⇒ 它盖在热区**上面**,而这一态的抓手是个 aria-hidden 的
                   <span>、没有 onClick,点击就被它吃掉了。这一态的 bar 只有 35px 高,而抓手的
                   点击热区是 `::before { inset: -8px -12px }`(撑到 20px 高)—— 正好罩住 bar 的
                   垂直中心,也就是"随手往 bar 上一点"最常落的那个位置(e2e 的 .click() 也点这儿)。
                   放到最后 ⇒ 热区画在最上层,吃到所有点击;它自己全透明,视觉一个像素没变。
                ⚠️ 以后往这一态里再加 absolute 的装饰件,一律加在**它之前**。 */}
            <button
              className="butler-drawer__sheetbar-hit"
              type="button"
              aria-expanded={true}
              aria-label="收起对话"
              onClick={() => setChatOpen(false)}
            />
          </>
        ) : (
          <>
            {/* 抓手是这一态里唯一的按钮:点它纯展开(不带话)。想说话直接在右边打字就行。
                ⚠️ 只在**有历史消息**时出现(用户 2026-08-12:"没有消息记录可以不必有展开横线")——
                空对话拉开只能看到一句引导语,那条线等于在邀请你打开一个空抽屉。
                没有它也不影响说话:在右边打字回车,send() 里会顺手把抽屉拉开。 */}
            {tab.items.length > 0 && (
              <button
                className="butler-drawer__grip"
                type="button"
                aria-expanded={false}
                aria-label="展开对话"
                onClick={openChat}
              />
            )}
            {/* 粘/拖进来的图,和展开态同一个组件、同一份 `pendingImages`。它排在输入框**之前**:
                bar 在这一态会 flex-wrap,这一行占满宽度 ⇒ 输入框被挤到第二行,和展开态那边
                「图在上、框在下」的次序一致。 */}
            <ButlerThumbs
              images={pendingImages}
              onRemove={(i) => setPendingImages((prev) => prev.filter((_, j) => j !== i))}
            />
            {/* 拖进来的文件同理:这一态也得看得见,否则"拖上了没有"只能靠猜(`has-thumbs`
                让 56px 的定高在这时松开,给它一行位置)。 */}
            <ButlerAttChips atts={pendingAtts} onRemove={(k) => setPendingAtts((prev) => prev.filter((x) => attachmentKey(x) !== k))} />
            {/* 录音中 / 识别中 / 报错时,这一行让给语音状态条 —— 56px 只摆得下一行,而那一刻
                输入框正好用不上(说完的话自己会落进去)。
                ⚠️ 状态条只在**这一态**渲染,展开态那份在下面的输入区里:两处同时挂着,同一条
                   role="status" 会被读屏念两遍。 */}
            {voiceUp ? (
              voice.banner
            ) : (
            /* 真输入框,和展开态那个是**同一个组件**(ButlerComposerField)、共用同一份 `input`
               和同一批 `pendingImages` —— 收起/展开来回切,打了一半的字和粘进来的图都还在。
               打了字回车 = 发送,send() 里顺手把抽屉拉开(定稿的「发送即展开」);
               空着回车 = 纯展开(见 toggleChat)—— 这一态下它等于键盘版的抓手。 */
            <ButlerComposerField
              fieldRef={barInputRef}
              oneLine
              value={input}
              onValue={setInput}
              title={`${boundKeyLabel(kbRef.current['send'], mac)} 发送并展开对话(空着按就是纯展开),图片和文件都能粘贴/拖进来`}
              sendSig={kbRef.current['send']}
              onSendKey={sendKey}
              onHistory={flipSent}
              onFiles={takeFiles}
            />
            )}
            {unread > 0 && (
              <span className="butler-drawer__unread" aria-label={`她说了 ${unread} 句`}>
                {unread}
              </span>
            )}
            {/* 录音球:收起态也得有一颗(用户 2026-08-12:「有消息的折叠状态是带有录音按钮的,
                与无消息的折叠状态完全一致,只是多了个手柄」)。
                ⚠️ 他一直看得见的那颗其实是**展开态输入区**里的 —— 那时整条 bar 被焦点顶出了
                   可视区(见上面聚焦 effect 的 ⚠️⚠️),露出来的是输入区。这颗是真的长在 bar 上。
                ⚠️ 展开态那颗写在下面的输入区里、用 chatOpen 互斥:同一份 `voice.button` 挂两处
                   会在 DOM 里留下两颗球,而 e2e 按类名定位时会撞上被裁掉的那一颗。
                   (类名故意不写进这里 —— voice-control.test.ts 钉着"语音的类名只能出现在
                   voice-control.tsx",防的是有人手搓第二套语音 UI。)
                ⚠️ 像素 skin 下也不在这儿挂——它挪进了常驻控制区的 AB 键(见下面
                   `.butler-drawer__deck`),三处互斥只留一处真挂载,不是"又加一处"。 */}
            {shell === 'panel' && voice.button}
          </>
        )}
        </div>

      {/* 对话:自己一块**定高**区(占掉上半部之外的余高,内部滚动),紧贴输入框。空着时给引导语 ——
          它是抽屉存在的理由,不适用上面"空了就隐藏"那条规矩,否则输入框会孤零零地悬着。
          注意 logRef 挂在这儿:自动贴底、⌃V/⌥V 翻页管的都是对话,不是整个抽屉。 */}
      <div
        className="butler-drawer__chat"
        ref={logRef}
        onWheel={(e) => tail.wheel(e)}
        onScroll={onChatScroll}
      >
        {tab.items.length === 0 && !busy ? (
          <div className="butler__chat-empty empty-state empty-state--sm">让我梳理事情、给点建议,或帮你记下待办。</div>
        ) : (
          <div className="butler__chat butler__chat--flow">
            <ButlerTimeline items={tab.items} tasks={tasks} busy={busy} />
          </div>
        )}
        {/* 「停一下」在对话**下面**,而且在滚动区**里面** —— 照手机端的规矩来(mobile 的
            chat-view.ts 2026-08-06 拍板,那里写了理由):她正在输出时视口贴着底,按钮放上面
            就意味着"要停她,先往回滚一整屏",而想停的时候恰恰是最急的时候。放末尾:它就跟在
            最新那句下面。⚠️ 必须在 `.butler__chat` 外面 —— 那里面每一节的最后一个元素必须
            是 `.tl`,否则竖轨会多垂一截(见 ButlerTimeline 的 ⚠️ ②)。 */}
        {busy ? (
          <div className="butler__stopbar">
            <button type="button" className="butler__stop" onClick={() => window.api.butler.interrupt()}>
              停一下
            </button>
          </div>
        ) : shell === 'panel' ? (
          // 像素 skin 下这一条不渲染——用户要求把「继续/新会话」挪到常驻控制区的 SELECT/START
          // 键上(见下面 `ButlerConsoleDeck` 调用处),同一份 `resumeSession`/`newSession`,
          // 只是换了个展示位置,不是两处都留(和上面 `ButlerBriefChips` 的 `shell === 'panel'`
          // 判断同一个写法)。
          <ButlerSessionBar />
        ) : (
          // 「继续」够不着上一段时的提示挪到了这个老位置——SELECT/START 键本身是常驻不变
          // 大小的静态区(见 ButlerConsoleDeck 头注),放不下一句会忽长忽短的提示;这里是
          // 随对话内容自然收放的滚动区,原来就是 `ButlerSessionBar` 的 `hint` 落脚的地方。
          sessHint && (
            <div className="butler__sessbar">
              <span className="butler__sessbar-hint">{sessHint}</span>
            </div>
          )
        )}
      </div>

      {/* 输入区(紧贴对话)。原先这里有条 __thinkline 活动线,已撤 —— 办事中的流光只走卡缘。 */}
      <div
        className={`butler-drawer__composer${busy ? ' is-working' : ''}${dragOver && chatOpen ? ' is-dropping' : ''}`}
        onDragOver={(e) => {
          // 同收起态那份:OS 的文件和应用内部的文件行都收(file-drag.ts)。
          if (!hasFiles(e.dataTransfer) && !hasInternalFileDrag(e.dataTransfer)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          if (!dragOver) setDragOver(true)
        }}
        onDragLeave={(e) => {
          const to = e.relatedTarget
          if (to instanceof Node && e.currentTarget.contains(to)) return
          setDragOver(false)
        }}
        onDrop={(e) => {
          setDragOver(false)
          const inner = readFileDrag(e.dataTransfer)
          if (inner.length) {
            e.preventDefault()
            void takePaths(inner)
            return
          }
          if (!e.dataTransfer.files.length) return
          e.preventDefault()
          void takeFiles(e.dataTransfer.files)
        }}
      >
        {/* 状态条/录音球只在**展开态**挂在这儿 —— 收起态那份长在上面那条 bar 上(56px 的窗口
            只露得出 bar,这里的挂着也是白挂)。两处同时挂的代价:一条 role="status" 被读屏念
            两遍、DOM 里留下两颗语音球(e2e 按类名定位会撞上被裁掉的那颗)。 */}
        {chatOpen && voice.banner}
        <ButlerThumbs
          images={pendingImages}
          onRemove={(i) => setPendingImages((prev) => prev.filter((_, j) => j !== i))}
        />
        <ButlerAttChips atts={pendingAtts} onRemove={(k) => setPendingAtts((prev) => prev.filter((x) => attachmentKey(x) !== k))} />
        <div className="butler__addrow">
          <ButlerComposerField
            fieldRef={inputRef}
            value={input}
            onValue={setInput}
            title={`${boundKeyLabel(kbRef.current['send'], mac)} 发送(空着按就是收起对话),${mac ? '⇧Enter' : 'Shift+Enter'} 换行(图片和文件都能粘贴/拖进来)`}
            sendSig={kbRef.current['send']}
            // 有草稿 ⇒ 只发送,**不收起**(收起会把刚问出去的那句连同答案一起藏走);
            // 空着 ⇒ 当收起键用(见 toggleChat)。
            onSendKey={sendKey}
            onHistory={flipSent}
            onFiles={takeFiles}
          />
          {shell === 'panel' && chatOpen && voice.button}
          {/* 发送只走回车(见 ButlerComposerField 的 onKeyDown)。这一行只留麦克风——
              像素 skin 下麦克风也不在这儿(挪进了常驻控制区),这一行在像素 skin 下什么都不留。 */}
        </div>
      </div>
      </div>
      {/* ↑ 关的是 .butler-drawer__sheet(见上面那条 ⚠️:里面两块刻意没重排缩进) */}

      {/* ── 掌机造型控制区(butlerShell console 专属,§11 循环第 8 轮定稿的方案 C)──────────────
          展示层组件在上面(`ButlerConsoleDeck`),这里只负责"要不要挂 + 传什么数据",不重复
          它内部的 JSX。设计文档 那一轮讨论过为什么它是常驻区、不跟着看板/对话两态
          切换:那两组控件今天分别长在看板的简报节、对话的输入行里,而这两处本来就是互斥的
          (看板展开时对话收成 56px 条,反之亦然)——真跟着切换只会让控制区"一半时间缺一半
          的键"。`runChip`/`send`/语音本身都不要求"宿主分区正显示在屏幕上"才能工作
          (`send()` 内部就会自动 `setChatOpen(true)`),搬到这个常驻区不影响任何行为。

          ⚠️ 这不是纯 CSS 换皮——`voice.button` 是单例(上面两处 `shell === 'panel' &&` 就是
          代价对冲:关掉原来两处,只在这儿挂一次),`ButlerBriefChips` 也整段跳过原位置的
          渲染,`ButlerSessionBar`(继续/新会话)同理。这几处判断是同一件事的几个落点,
          缺一个就是"两处同时挂"或"一个都不挂"。
          第 31 轮把它们从按皮 id 写死的 `skinId === …` 收成注册表上的**一个**声明
          (`butlerShell: 'console'`,见 skins/index.ts):不变式还在,但它不再靠人记住
          "这里有几处要一起改" —— 新增一套皮只声明外壳形态,这几处一个都不用碰。 */}
      {shell === 'console' && (
        <ButlerConsoleDeck
          chips={chips}
          chipBusy={chipBusy}
          chipLabel={chipLabel}
          runChip={runChip}
          hasDraft={hasDraft}
          onSend={() => send()}
          sendTitle={`${boundKeyLabel(kbRef.current['send'], mac)} 发送`}
          voiceButton={voice.button}
          busy={busy}
          onResumeSession={resumeSession}
          onNewSession={newSession}
        />
      )}
      {echo.text && !asking && (
        <div className="echobar" role="status" aria-live="polite" style={{ bottom: echo.lift }}>
          <span className="echobar__note">{echo.text}</span>
        </div>
      )}
    </aside>
  )
}
