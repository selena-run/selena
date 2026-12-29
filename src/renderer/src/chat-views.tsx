/* eslint-disable max-lines -- P3-2(设计文档)还在往这儿搬,
   计划里这个文件最终要接住 App.tsx 好几千行的渲染簇,中途量必然超过 max-lines 的默认上限,
   等 P3-2 全部搬完再回头看要不要按域拆成多个文件。 */
// Presentational chat-pane shell pieces lifted out of App()'s return (ARCH-BACKLOG ②).
// Props-only — state/handlers stay in App(); these just render.

import { Children, createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type Dispatch, type DragEvent, type ReactNode, type RefObject, type SetStateAction, type SyntheticEvent } from 'react'
import ReactMarkdown, { type Components, type Options } from 'react-markdown'
import { chatRemarkPlugins } from './md-chat-remark'
import { rehypeSanitizedRaw } from './rehype-sanitized-raw'
import { MathTex } from './math-view'
import { fencedCodeOf, HighlightedCode } from './code-highlight-view'
import { IconBranchGlyph, IconChatGlyph, IconClockGlyph, IconCode, IconDumbbell, IconFileGlyph, IconFlame, IconFolderGlyph, IconGrow, IconHand, IconHistoryGlyph, IconImageGlyph, IconInfo, IconListGlyph, IconMoto, IconPlan, IconPlug, IconPlus, IconRefreshDoubleGlyph, IconShrink, IconTokens, IconZap, SelenaMark } from './glyphs'
import { detectMarkdown, splitExitCode, type MdLevel } from './md-detect'
import { Segmented } from './settings-controls'
import { DiagramFigure, diagramSourceOf } from './diagram-figure'
import { ansiToHtml, stripAnsi } from './ansi'
import { AnchoredPopover, baseName, boundKeyLabel, CopyButton, DiffCard, diffLines, dirName, DRAG_SELECT_END, dragSelecting, eventSignature, fencedSourceOf, focusSoon, formatSignature, isDiffDark, MdStreaming, mathSourceOf, menuNavKeyDown, MermaidFigure, mermaidSourceOf, SvgbobFigure, svgbobSourceOf, TodoMark, todoText } from './ui-shared'
import { attachmentKey, pathAttachment, findDupSectionKeys, groupSections, imageSrc, tlClassFor } from './chat-log'
import { brandOf, useSkinCatalogVersion } from './skins'
import { useMyName } from './use-profile'
import { TabNum, tabKeyShortcut } from './tab-numbers'
import { prefersStill, useArrival, useFlip, useTabIndicator } from './motion'
import { useDragReorder } from './tab-dnd'
import { moveNextTo } from './project-strip'
import { absFilePath, hasInternalFileDrag, readFileDrag, startFileDrag } from './file-drag'
import { createPortal, flushSync } from 'react-dom'
import { bgTabHint, bgTabSummary, subtaskRows, subtaskSummaryPreview } from './subtask-view'
import { HarnessCapsContext } from './harness-caps'
import type { NextTurnEngine } from './live-engines'
import { HOST_EXEC_MCP_TOOL } from '../../shared/host-exec'
import { verifyTargetFromInput } from './verify-target'
import { useDismiss } from './use-dismiss'
import { usePreviewPopoverWhile } from './preview-popover'
import { turnChanges, type TurnChanges } from './turn-changes'
import type { TouchedFiles, TouchTier } from './session-touched-files'
import { useFilePeek } from './file-peek'
import {
  CHAT_VIEWPORT_H_FALLBACK,
  CHAT_VIRTUALIZE_MIN,
  chatPrefixPx,
  chatScrollToIndex,
  chatSpacerPx,
  chatWindow,
  chatWindowNeedsUpdate,
  flattenChatRows,
  promptFrom,
  sameChatWindow,
  sectionAtOffset,
  sectionRowStarts,
  sliceChatWindow,
  totalChatRows,
  type ChatRowHeights,
  type ChatScrollMemo,
  type ChatSection
} from './chat-rows'
import type { VirtualWindow } from './editor/virtual-rows'
import { useMeasuredHeights } from './use-measured-heights'
import { useIconTheme } from './icons'
import { shortRelPath } from './useRightPane'
import {
  fileMentionRoot,
  fileMentionText,
  isPatternMention,
  isProjectDir,
  joinMentionDir,
  openDirMention,
  openFileMention,
  rehypeFileMentions
} from './file-mentions'
import { listNavKey, moveActive, moveRowCursor, pageRowIndex, rowNavKey, type ListNav } from './list-nav'
import { matchAny, triggerKey, type Trigger } from './inline-complete'
import { flipHistory, type HistoryWalk } from './composer-history'
import { message } from './echo'
import { replaceIn } from './text-edit'
import { findSlashCommand, rankSlashCommands, slashUsedOnSend } from './slash-match'
import { mentionApply, mentionKey, mentionText, mergeMentions, type MentionItem } from './mention-sources'
// 「昨天 23:40」那套写法 —— 历史侧栏里画会话时间的**同一个**函数(侧栏说「昨天」而 `@`
// 菜单说别的,就是同一个事实两种口径)。history-sidebar 只 import 通用小模块,不成环。
import { relTime } from './history-sidebar'
import { pageBy, pageScreenDir, pageSpan } from './emacs-scroll'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { turnDiffRange, type TurnDiffRange } from './turn-snap'
import { TurnDiffModal } from './turn-diff'
import { ClampHoldCtx, ReviewBasketBar, useClampHold } from './review-ui'
import { AutoResumeBar } from './auto-resume-bar'
import { CONTROL } from './avy-text'
import { clearComments, formatReviewMessage, getComments, useReviewComments } from './review-comments'
import { draftHasContent } from './blank-tab'
import { focusComposer, useFocusReturn } from './focus-return'
import { useKeymap } from './use-keymap'
import { copyText, noteOtherCommand, oneLine, runKillCommandReadonly } from './kill-ring'
import { commandFocus } from './local-command'
import { openSwoop, textOf, type EnsureRowMounted } from './swoop'
import {
  clearMark, hasMark, pagePoint, placeAt, pointOf, pointVisible, recenterPoint, regionText, rowElement, runPointCommand,
  scrollerFor, setPoint, setRowMounter, type PointAddr
} from './point'
import { PointCaret } from './point-caret'
import { peekArg, takeArg, usedArg } from './prefix-arg'
import { focusCard, PermissionCard, QuestionCard, SecretCard } from './overlays'
import { chipOf, looksLikeSecret, suggestSecretName } from '../../shared/secret-handles'
import { suggestPauseHint, type SuggestPause } from '../../shared/prompt-suggest-gate'
import {
  bigCopy,
  bigSwallowsSend,
  forceSendSig,
  modEnterSig,
  newlineSig,
  setComposerBig,
  useComposerBig
} from './composer-expand'
import {
  consumeArgDigit,
  consumeListArg,
  emacsCommandFor,
  isearchCommandFor,
  noteMacroPick,
  noteMacroStep,
  notInMacro,
  runEmacsInField,
  runEmacsInText
} from './emacs-keys'
import { newlineIndent } from './text-edit'
import { isearchBy } from './isearch'
import { ATTS_CAP, IMAGES_CAP, hasFiles, intakeFiles, routePicked, skipNotice, type Intake } from './file-intake'
import { fileKind } from '../../shared/file-kind'
// 对话正文放大之后,`scrollTop`(本地空间)和照屏幕量的那些 px 常量差一个倍率 —— 见
// render-zoom.ts 文件头,以及 chat-zoom.ts 里"为什么虚拟化本身一行都不用改"。
import { renderZoomOf } from './render-zoom'
// `@` 补全的排序:和 ⌘P / helm 同一个出口(见下面 mentionResults 那处的 ⚠️)。
import { rankMatches } from '../../shared/path-match'
import { isTrashedTask } from '../../shared/tasks'
import { permBatch } from './perm-batch'
import {
  EFFORT_CHOICES as EFFORTS,
  configuredDefaultRow,
  findModelChoice,
  guessModelChoice,
  HOT_EFFORTS,
  MODE_CHOICES
} from '../../shared/agent-choices'
import type { ProjectList } from '../../shared/project'
import type { LayerSettings } from '../../shared/settings-bindings'
import { pickMode } from '../../shared/engines'
import { engineAccountId } from '../../shared/engine-binding'
import type { Harness } from '../../shared/harness'
import type { HarnessCaps } from '../../shared/api'
import { resolveProjectMcp, resolveSessionMcp, type McpServerView } from '../../shared/mcp'
import type { ModelConfig } from '../../shared/model-config'
import {
  advanceCompactPeak,
  DEFAULT_COMPACT_ETA_MS,
  NO_COMPACT_PEAK,
  type CompactPeak
} from '../../shared/compact-progress'
import { bgCountOf, planPending, type Attachment, type ChatItem, type ComposerDraft, type HostRunView, type SubtaskView, type Tab, type ToolDetail, type UserChatItem } from './chat-types'
import { needsBaseUrl, type Account } from '../../shared/account'
import type { EffortChoice, KeybindAction, SkinId, TabLayer } from '../../shared/store'
import type {
  AgentAnswer,
  AgentMode,
  AgentQuestion,
  ContextBreakdown,
  ImageInput,
  ModelChoice,
  PermissionRequest,
  SlashCommandInfo,
  SubagentEntry,
  TodoItem
} from '../../shared/agent'
import { ChatCommentLayer } from './chat-comment'
import { chatTimeMarks, dayLabel, fmtClock, fmtTook } from './chat-time'
import { BellIcon, BgNoteChip, BgNoteNavCtx, type BgNoteNav } from './bg-note-chip'
import { HUD_NO_QUESTION, turnHudSummary } from './turnhud-summary'
import { parseBtw } from './side-chat-model'
import { SideChat } from './side-chat'
import { closeSide as closeSideIn, openSide as openSideIn, useSide } from './side-chat-store'

const ToolDetailView = lazy(() => import('./editor').then((m) => ({ default: m.ToolDetailView })))
// 宿主执行嵌在工具卡里的那块终端。指 `./editor/terminal` 而不是 `./editor` —— 同 App.tsx 那条
// 的理由:后者会把 monaco/git 一整包拽进来,而这块只要 xterm。和 App 里那个 lazy 指的是同一个
// 模块,所以底部面板开过一次之后这里是零加载。
const HostRunTerminal = lazy(() => import('./editor/terminal').then((m) => ({ default: m.TerminalPanel })))

/** Weather label (starts with a Chinese sky word, e.g. "晴 22°C") → a matching emoji.
 *  按第一个词里**含**哪个字判,不按开头判:中国天气网的雨雪都带量级前缀(小雨 / 中雨 / 暴雨 /
 *  雷阵雨 / 雨夹雪 / 小雪…),原先 startsWith('雨') 一个都接不住,全落到体温计(2026-12-13 实拍「中雨」露馅)。
 *  顺序有讲究:雷 > 雪(雨夹雪算雪)> 雨 > 雾霾沙尘 > 阴 > 多云 > 晴。 */
function weatherEmoji(weather?: string): string {
  if (!weather) return ''
  const sky = weather.split(' ')[0]
  if (sky.includes('雷')) return '⛈️'
  if (sky.includes('雪')) return '🌨️'
  if (sky.includes('雨')) return '🌧️'
  if (/[雾霾沙尘]/.test(sky)) return '🌫️'
  if (sky.includes('阴')) return '☁️'
  if (sky.includes('多云')) return '⛅'
  if (sky.includes('晴')) return '☀️'
  return '🌡️'
}

/** 鼠标停在标签上多久出浮层 —— 和 Chromium 原生 tooltip 的默认手感对齐。 */
const TAB_TIP_DELAY_MS = 500
/** 浮层刚收起的这段时间里滑到相邻标签,直接出、不再等 —— 原生 tooltip 也是这个"热"手感,
 *  沿着标签条一路扫过去的时候不用每枚都停半秒。 */
const TAB_TIP_WARM_MS = 300

/**
 * 标签悬停浮层的状态机:进入 → 等 500ms → 量标签的位置 → 出;离开 / 按下 / 拖 / 标签条滚动 /
 * 窗口失焦 → 收。
 *
 * 为什么不用原生 `title`:mac 版 Selena 进程里原生 tooltip 只有一半左右弹得出来,标签条上
 * 几乎全挂(2026-11-21 实测 3/26;同一份页面换最简 Electron main 加载是 10/10),根因是进程级
 * 的、没定位到。那之前标签上那段「后台还有几件活」写得再对,用户也看不见。
 */
function useTabTip(resetKey: string) {
  const [tip, setTip] = useState<{ id: string; rect: DOMRect } | null>(null)
  const timer = useRef(0)
  const hiddenAt = useRef(0)
  // ⚠️ "开着没有"必须记在 ref 里,不能在 setTip 的 updater 里顺手写 hiddenAt:pointerenter/leave
  //    在 React 里是连续事件、不同步 flush,updater 常常要等隔壁标签的 enter 跑完才执行 ——
  //    那时 hiddenAt 还是旧值,热切换就退回了 500ms(探针 TT4 时绿时红就是这个)。
  const shown = useRef(false)
  const hide = useCallback(() => {
    window.clearTimeout(timer.current)
    if (shown.current) hiddenAt.current = performance.now()
    shown.current = false
    setTip(null)
  }, [])
  const enter = useCallback((id: string, el: HTMLElement) => {
    window.clearTimeout(timer.current)
    const show = (): void => {
      shown.current = true
      setTip({ id, rect: el.getBoundingClientRect() })
    }
    if (performance.now() - hiddenAt.current < TAB_TIP_WARM_MS) show()
    else timer.current = window.setTimeout(show, TAB_TIP_DELAY_MS)
  }, [])
  // 按下就收(同原生:点了就是不想看提示了)。人还停在原地也不会再冒出来:pointerenter 只在
  // 进入时触发一次,而且点下去多半换了活动标签,resetKey 那条也会收。
  const press = useCallback(() => {
    hide()
    hiddenAt.current = 0 // 按下收起的不算"热",不然挪到隔壁立刻又弹
  }, [hide])
  // 标签增删 / 重排 / 换活动标签都会挪位置,量好的 rect 就作废了 —— 收掉,而不是挂在旧位置上。
  useEffect(hide, [resetKey, hide])
  useEffect(() => {
    window.addEventListener('blur', hide)
    return () => {
      window.removeEventListener('blur', hide)
      window.clearTimeout(timer.current)
    }
  }, [hide])
  return { tip, enter, press, hide }
}

/** 浮层本体:portal 到 body + fixed 定位 —— 标签条是 `overflow: hidden` 的横向滚动容器,
 *  挂在标签里面的任何绝对定位都会被裁掉。 */
function TabTip({ rect, tab, keyHint }: { rect: DOMRect; tab: Tab; keyHint: string }) {
  const ref = useRef<HTMLDivElement>(null)
  // 右边放不下就往左推,贴窗口右缘留 8px;不翻到上面(标签条上方是标题栏,下面才是空地)。
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const max = window.innerWidth - 8 - el.offsetWidth
    el.style.left = `${Math.max(8, Math.min(rect.left, max))}px`
  }, [rect, tab])
  const bg = bgTabSummary(tab)
  const waiting = tab.asks.length > 0 || tab.perms.length > 0 || planPending(tab)
  return createPortal(
    <div ref={ref} className="tabtip" role="tooltip" style={{ left: rect.left, top: rect.bottom + 6 }}>
      <div className="tabtip__title">
        <span>{tab.title ?? '新对话'}</span>
        {keyHint && <span className="tabtip__key">{keyHint}</span>}
      </div>
      {waiting && <div className="tabtip__note">有对话在等你回答</div>}
      {bg && (
        <div className="tabtip__bg">
          <div className="tabtip__note">{bg.head}</div>
          <ul className="tabtip__rows">
            {bg.rows.map((r) => (
              <li key={r.taskId}>
                {r.kind && <span className="tabtip__kind">{r.kind}</span>}
                <code className="tabtip__id">{r.taskId}</code>
                {r.desc && <span className="tabtip__desc">{r.desc}</span>}
              </li>
            ))}
            {bg.rest > 0 && <li className="tabtip__rest">另外还有 {bg.rest} 件没列出</li>}
          </ul>
        </div>
      )}
    </div>,
    document.body
  )
}

/** The Chrome-style conversation tab strip (one tab per conversation of this project). */
export function ChatTabbar({
  tabs,
  activeId,
  onSelect,
  onClose,
  onNew,
  onReorder,
  newTabHint,
  alwaysNumbers,
  numberHint
}: {
  tabs: Tab[]
  activeId: string
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onNew: () => void
  /** 拖拽排好之后,这个项目里的会话标签应有的 id 顺序。 */
  onReorder: (ids: readonly string[]) => void
  newTabHint: string
  /** 设置里的「始终显示标签编号」。 */
  alwaysNumbers: boolean
  /** 第 N 个标签的快捷键提示,拼进 title(第 10 个起给空串)。 */
  numberHint: (i: number) => string
}) {
  // 关掉中间一个标签时,右边那几个**滑**过来而不是瞬移(约定见 motion.ts 的 `useFlip`)。
  // key 里带上 activeId:切换当前标签本身也会改布局(倒影皮给活动标签加左内边距、
  // safari 档给活动标签加左右 margin),那时其它标签也要跟着滑,不能只在增删/重排时才量。
  // ⚠️ 时长必须是 `--dur-3`(同下面那条滑动指示条),**别退回默认的 --dur-2** —— 理由写在
  //    useFlip 的 `durVar` 参数上。这两档的位移从 2026-09-25 起就是靠这里播的:在那之前
  //    styles.css 给 `.tab` 挂了一条同样时长的 CSS 过渡,结果把指示条的落点量废了(整段
  //    来由在 styles.css 的 `.tab` 那条 ⚠️⚠️ 上)。
  const flip = useFlip<HTMLDivElement>(`${tabs.map((t) => t.id).join('|')}|${activeId}`, '--dur-3')
  // 活动标签的填色块/强调线从旧标签滑到新标签(约定见 motion.ts 的 `useTabIndicator`)——
  // 外观全部交给 CSS(见 styles.css「标签条的滑动指示条」+ 倒影皮插件的 CSS 的竖条),这里只管量。
  useTabIndicator(flip, activeId)
  // 拖拽排序 —— 手势本身在 tab-dnd.ts(与 ProjectTabs / 预览标签条共用),这里只管把落点
  // 换算成新的 id 顺序交给调用方。
  const { dragHandlers, dragClass } = useDragReorder((moved, target, after) =>
    onReorder(moveNextTo(tabs.map((t) => t.id), moved, target, after))
  )
  const tipCtl = useTabTip(`${tabs.map((t) => t.id).join('|')}|${activeId}`)
  const tipIdx = tipCtl.tip ? tabs.findIndex((t) => t.id === tipCtl.tip?.id) : -1
  return (
    // 无障碍(U6):标签只补**语义**,不补 tabIndex —— 切标签的键盘路由是全局键位
    // (⌘1…9 的 select-tab、⌘⇧] / ⌘⇧[ 的 next/prev-tab),不靠焦点停在标签上。每枚都进
    // Tab 序列的话,标签越开越多 Tab 就越走不出这一条,还和那套键位各管一半。
    // 里面那颗「+」不是 tab:ARIA 上算 tablist 的非法子项,但 Chromium 照常暴露、读屏照常念。
    <div className="tabbar" ref={flip} role="tablist" aria-label="对话标签" onScroll={tipCtl.hide}>
      {tipIdx >= 0 && tipCtl.tip && (
        // numberHint 给的是拼进 title 用的「 (⌘1)」;浮层里它单独占一格、颜色已经退了一档,括号多余。
        <TabTip rect={tipCtl.tip.rect} tab={tabs[tipIdx]} keyHint={numberHint(tipIdx).trim().replace(/^\((.*)\)$/, '$1')} />
      )}
      {tabs.map((t, i) => (
        <div
          key={t.id}
          data-flip={t.id}
          className={`tab${t.id === activeId ? ' is-active' : ''}${dragClass(t.id)}`}
          // 色签:建标签时分配、之后固定(tab-tint.ts),给认它的皮用(手账皮的索引贴)。
          data-tint={t.tint}
          role="tab"
          aria-selected={t.id === activeId}
          // 显式写名字:不写的话按内容算,会把里面那颗 × 的「关闭标签」也拼进标签名。
          aria-label={`${t.title ?? '新对话'}${t.allowAll ? '(狂飙模式)' : ''}`}
          onClick={() => onSelect(t.id)}
          // ⚠️ 不挂原生 `title`:悬停说明走自绘浮层(理由见 useTabTip)。两个都挂的话,原生那个
          //    偶尔弹出来就会和浮层叠成两层。读屏拿的是这句 aria-description。
          aria-description={bgTabHint(t).trim() || undefined}
          onPointerEnter={(e) => tipCtl.enter(t.id, e.currentTarget)}
          onPointerLeave={tipCtl.hide}
          onPointerDown={tipCtl.press}
          aria-keyshortcuts={tabKeyShortcut(i, 'chat')}
          {...dragHandlers(t.id)}
        >
          <TabNum i={i} fam="chat" always={alwaysNumbers} />
          {(t.asks.length || t.perms.length || planPending(t) || t.running || bgCountOf(t) > 0) && (
            // 需要人工输入 / 正在跑才占这个位。`.tab__fav` 曾经是固定 14×14 的盒子(最早每个
            // 标签恒有内容:`{running ? loader : '💬'}` 兜底),09-08 把"当前标签兜底显示月
            // 亮"那条分支删掉后(958bd71),空闲的当前标签第一次落到"盒子还在、里面什么都没
            // 有"——没人跟着把盒子收掉,就是这颗空标签左侧空白的病根。改成不占位而不是清空
            // 内容,配合 `.tab` 的 flex gap 自动收掉两侧间距,不用再手写抵消 margin。
            <span className="tab__fav" aria-hidden="true">
              {t.asks.length || t.perms.length || planPending(t) ? (
                // 需要人工输入(有提问/待授权/待确认方案)的标签:琥珀色圆点 + 呼吸效果,吸引注意。
                // 优先于转圈:等授权时 running 往往仍为 true,不能被 loader 盖住。ExitPlanMode
                // 的方案同理 —— 它不进 `t.perms`(见 planPending 的注释),漏判这一条就是
                // "等你确认方案"期间标签还在转圈的病根。
                // 和项目标签条(ptabs__dot--attention)同一个信号、同一个形状 —— 之前这里画的
                // 是一枚月牙图标,与项目条的圆点各画各的,2026-09-11 统一成点(不再是月亮:
                // 外观包的品牌区各有各的意象,这颗提醒图标不该跟它们撞)。
                // 「有对话在等你回答」这句说明在悬停浮层里(TabTip),不挂原生 title,理由同上。
                <span className="tab__dot tab__dot--attention" />
              ) : t.running ? (
                <span className="tab__loader spin spin--ring" />
              ) : (
                // 第三档:主循环闲着,但还有活转到后台跑着(子代理 / 后台 bash / workflow)。
                // 在这一档出现之前,这种标签和真空闲的标签**长得一模一样** —— 而 ⌘W 是直接掐
                // session 的,那几件活跟着死。
                //
                // ⚠️ 必须是在 `.tab__loader` 上**叠**修饰类,不能另起一个 class:点阵皮把这枚
                //    换成了位图跑马灯、青绿皮换成了旋转符文(各自皮里覆盖的是 `.tab__loader`),
                //    新名字会让那两支皮退回默认圆环,和它们自己的语言脱节。
                // ⚠️ 两档的区别**不靠颜色**(那一档在倒影皮下会隐形:它的 muted/accent/text
                //    是同一支蓝的三档明度)。区别在运动:前台有一段亮弧在快跑,后台只剩轨道在慢转。
                <span className="tab__loader tab__loader--bg spin spin--ring" />
              )}
            </span>
          )}
          {/* 全放行开着(D7/D8)。每条开着的都挂,不只当前那条 —— 后台那几段开没开也得一眼看得出。
              颜色跟标签字色(currentColor),不用 accent:点阵皮的当前标签底色就是 accent,
              用 accent 会整个隐形(比稿实测)。 */}
          {t.allowAll && (
            <span className="tab__aa" aria-hidden="true">
              <IconMoto size={13} />
            </span>
          )}
          <span className="tab__title">{t.title ?? '新对话'}</span>
          <button
            className="tab__close"
            type="button"
            aria-label="关闭标签"
            onClick={(e) => {
              e.stopPropagation()
              onClose(t.id)
            }}
          >
            ×
          </button>
        </div>
      ))}
      {/* 「+」也挂 `data-flip`:活动标签落在第 1 位与否会改变整条的总宽(safari 档的
          `.tab.is-active:first-child` 不吃左 margin),它会跟着左右挪 6px —— 不让 FLIP 接住
          就是标签在滑、「+」自己瞬移。id 用一个不会和标签 id 撞的常量。 */}
      <button
        className="tab__new"
        data-flip="__new"
        type="button"
        aria-label="新对话"
        onClick={onNew}
        title={newTabHint}
      >
        ＋
      </button>
    </div>
  )
}

/** The welcome / empty-conversation screen: greeting + daily AI-generated example chips.
 *  `general` = the daily workspace (日常工作台): neutral, non-website copy + static chips
 *  (so the AI-idea refresh is hidden — daily chores aren't website ideas). */
export function EmptyState({
  general = false,
  skinId,
  meta,
  chips,
  busy,
  hint,
  onPick,
  onRefresh,
  children
}: {
  general?: boolean
  /** 风格包(skin)—— 字标/欢迎语按注册表的 `brand` 走,不只是换色。 */
  skinId: SkinId
  meta: { weekdayLabel?: string; city?: string; weather?: string }
  chips: string[]
  busy: boolean
  hint: string | null
  onPick: (ex: string) => void
  onRefresh: () => void
  /** 灵感 chips 下面的额外内容(目前是「推荐仓库」+「大模型资讯」,见 recommendations.tsx)。
   *  这里只留插槽、原样渲染 —— 本文件头注要求的"state/handlers stay in App()"对这块不适用
   *  (它是完全自持状态的独立组件,不是 App() 状态挪过来的),所以没有把它的 props 摊平进来。 */
  children?: ReactNode
}) {
  useSkinCatalogVersion() // 插件皮装卸/停用时品牌文案跟着换(目录是 store,见 skins/index.ts)
  const brand = brandOf(skinId, useMyName())
  const today = new Date()
  const wx = [meta.city, meta.weather].filter(Boolean).join(' ')
  return (
    <div className="chat__empty">
      <SelenaMark size={40} className="chat__empty-mark" />
      {/* 今日页眉(手账皮第四轮 ⑭,2026-12-13):日期 + 星期 + 天气。基座 display:none,只有
          手账皮把它亮出来(手账皮插件的 CSS 第四轮 ⑭),那时下面那行 .chat__empty-context 由皮藏掉 ——
          两行说的是同一件事。天气就是 context 那行的同一份 meta,没有新的数据源。 */}
      <p className="chat__empty-today">
        <b className="chat__empty-today-date">
          {today.getMonth() + 1} 月 {today.getDate()} 日
        </b>
        <span className="chat__empty-today-wd">周{'日一二三四五六'[today.getDay()]}</span>
        {wx && (
          <span className="chat__empty-today-wx">
            {weatherEmoji(meta.weather) && <span aria-hidden="true">{weatherEmoji(meta.weather)} </span>}
            {wx}
          </span>
        )}
      </p>
      {/* 字标和欢迎语都从**注册表**拿(`skins/index.ts` 的 `brand`),这里不认识任何 skinId。
          第 31 轮改的:在那之前这三行是 按皮 id 写死的 `? … : …` 三元 —— 而同一件事在顶栏、秘书
          面板头部各有一份,新增一套皮要挨着改三处。 */}
      <p className="chat__empty-brand">{brand.greetingName}</p>
      <p className="chat__empty-title">{general ? brand.greeting.general : brand.greeting.project}</p>
      {general && (
        <p className="chat__empty-hint">建文件、整理笔记、答疑、排查问题——说一声就行。</p>
      )}
      {(meta.weather || meta.city) && (
        <p className="chat__empty-context">
          {weatherEmoji(meta.weather) && (
            <span className="chat__empty-weather" aria-hidden="true">
              {weatherEmoji(meta.weather)}
            </span>
          )}
          {[meta.weekdayLabel, [meta.city, meta.weather].filter(Boolean).join(' ')]
            .filter(Boolean)
            .join(' · ')}
          {!general && '，来点应景的?'}
        </p>
      )}
      <div className="chat__empty-chips">
        {chips.map((ex) => (
          <button key={ex} type="button" className="chat__empty-chip" onClick={() => onPick(ex)}>
            {ex}
          </button>
        ))}
        {!general && (
          <button
            type="button"
            className="chat__empty-refresh"
            onClick={onRefresh}
            disabled={busy}
            title="换一批灵感"
            aria-label="换一批灵感"
          >
            <IconRefreshDoubleGlyph className={busy ? 'spin' : undefined} />
          </button>
        )}
      </div>
      <p className={`chat__empty-tip${hint ? ' is-shown' : ''}`} role="status" aria-live="polite">
        {hint ?? ''}
      </p>
      {children}
    </div>
  )
}

// P3-2(聊天渲染搬进 chat-views.tsx)第 1 刀 —— 工具卡这一簇:ToolItem/buildToolDetail/
// ToolDetailModal(连同它俩的 IN/OUT 盒子、diff 裁切壳 ClampBody、ChatProjectDir 拖拽上下文)、
// TodoList/SubtaskList。纯代码搬家,行为不变;`ChatProjectDir`/`useFileDragStart`/`ToolItem`/
// `buildToolDetail`/`ToolDetailModal`/`TodoList`/`SubtaskList`/`formatTokens` 导出回 App.tsx——
// App() 自己还要用 buildToolDetail 算 toolDetailData、渲染 <ToolDetailModal>;TurnHud/ChatBubble/
// UserBubbleBody 几簇还没搬(见 App.tsx 剩下的部分),它们还要 <TodoList>/<ToolItem>/
// <SubtaskList>/useFileDragStart()/<ChatProjectDir.Provider>,原样导回去用,不重复定义第二遍。

/** 一位小数,整数就把 `.0` 去掉 —— 29.0 读作 `29`,5.5 保留(那一位有信息)。 */
const trimNum = (v: number): string => v.toFixed(1).replace(/\.0$/, '')

/**
 * token 数。
 *
 * ⚠️ 原来只有 `k` 一档、**永不进位**,于是一次长会话的累计会显示成 `29048.5k` ——
 * 八个字符,而且要人心算除法才知道是两千九百万。`k` 到四位数就该翻篇。
 *
 * 单位保持拉丁 `k / M / B`,不用「兆」:一来已经在用 `k` 了,混着写不成体系;二来「兆」在
 * 中文里是歧义的 —— 大陆按兆赫/兆字节读作 10⁶,古典与台湾用法是 10¹²。
 */
export function formatTokens(n: number): string {
  if (n >= 1e9) return `${trimNum(n / 1e9)}B`
  if (n >= 1e6) return `${trimNum(n / 1e6)}M`
  if (n >= 1e3) return `${trimNum(n / 1e3)}k`
  return String(n)
}

// ── VS Code CC-style timeline blocks ─────────────────────────────────────────

/** 节点配色类搬去 [chat-log.ts](chat-log.ts) 了 —— 秘书抽屉现在用的是同一条时间线,
 *  同一种事件在两块屏上必须是同一颗点,留在这儿另一边就只能抄一份。 */

/** 'mcp__server__tool' → 'server · tool'; SDK tool names pass through. */
function prettyToolName(tool: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
  return mcp ? `${mcp[1]} · ${mcp[2]}` : tool
}

/** The IN/OUT mono box for Bash/MCP calls (and error output). Shared by the inline
 *  tool card and the full-detail modal — height is controlled by the parent. */
function ToolIoBox({ inText, outText, failed }: { inText?: string; outText?: string; failed?: boolean }) {
  return (
    <div className="toolio">
      {inText && (
        <div className="toolio__row">
          <span className="toolio__tag" aria-hidden="true">IN</span>
          <pre className="toolio__pre">{inText}</pre>
        </div>
      )}
      {outText && (
        <div className={`toolio__row${failed ? ' toolio__row--err' : ''}`}>
          <span className="toolio__tag" aria-hidden="true">OUT</span>
          <pre className="toolio__pre">{outText}</pre>
        </div>
      )}
    </div>
  )
}

/**
 * Wraps a tool-body card (diff or IN/OUT) and clips it to a fixed height WITHOUT an
 * inner scrollbar — an inner scroll region would swallow the conversation's wheel
 * scroll (the bug we're fixing). When the content is taller than the clip, the whole
 * block becomes a click target (pointer cursor) with a persistent「展开全部」footer
 * bar pinned to the bottom edge; clicking opens the Monaco detail modal. Short bodies
 * render as-is, fully interactive, with no footer.
 */
/**
 * 裁切上限(CSS 里 `.toolbody__clip` 的 `max-height` 也是这个数,那儿是兜底)。
 * 卡片总高 = 这个数 + `.toolbody.is-clipped` 的 26px 让位 = 240。
 */
const CLAMP_MAX = 214

/**
 * 把裁切高度**吸附到整数行**,返回该用的 max-height(拿不准就返回 null,走 CSS 那个兜底)。
 *
 * ⚠️ 为什么非要吸附:固定 214px 会在任意位置切断,于是最后一行露出**上半截**。
 *    这件事的严重程度**取决于内容**:`internal/model/alert.go` 这种没有下伸笔画的 ASCII,
 *    切在基线以下看不出来(比稿页那一列正是这样,实测它的最后一行也被切了 33%,只是看不见);
 *    而**汉字填满整个字身框**,同样的切法就是明明白白半个字。这个应用的工具输出里中文很多,
 *    所以不能靠内容碰巧好看。
 * ⚠️ 为什么在 JS 里算而不是写死一个"整行数的 px":行高有好几种(IN/OUT 是 12px×1.55 = 18.6,
 *    diff 卡是 12px×1.6 = 19.2),而且字号/字体一变就全变。写死等于把三处耦合起来。
 */
function snapToLine(clip: HTMLElement): number | null {
  // 取第一个真正承载文本行的子元素(IN/OUT 的 <pre> 或 diff 卡的行容器)。
  const line = clip.querySelector('pre, .diffcard__body') as HTMLElement | null
  if (!line) return null
  const cs = getComputedStyle(line)
  const lh = parseFloat(cs.lineHeight)
  if (!Number.isFinite(lh) || lh <= 0) return null
  // 第一行文字的顶边相对 clip 顶边的偏移(容器自己的 padding + 这个块的 padding-top)。
  const offset = line.getBoundingClientRect().top - clip.getBoundingClientRect().top + parseFloat(cs.paddingTop)
  const n = Math.floor((CLAMP_MAX - offset) / lh)
  if (n < 1) return null
  // ⚠️ **不要取整**:offset 和行高都带小数(18.6 / 19.2),取整就把下边缘推离行界最多半像素 ——
  //    而那半像素正是"露出半行"的那半行的来源。分数 max-height 浏览器接得住(内部按 1/64px 算)。
  return offset + n * lh
}

/**
 * Wraps a tool-body card (diff or IN/OUT) and clips it to a fixed height WITHOUT an
 * inner scrollbar — an inner scroll region would swallow the conversation's wheel
 * scroll (the bug we're fixing). When the content is taller than the clip, the whole
 * block becomes a click target (pointer cursor) with a persistent「展开全部」footer
 * bar pinned to the bottom edge; clicking opens the Monaco detail modal. Short bodies
 * render as-is, fully interactive, with no footer.
 */
function ClampBody({
  onExpand,
  liveRows = false,
  children
}: {
  onExpand: () => void
  /**
   * 裁着的时候里面的行**还要接鼠标**(diff 卡的逐行评论 `+` 是 `.diffrow:hover` 才露出来的)。
   * ⚠️ 默认的「展开全部」罩子是 `inset:0` 盖满整张卡的透明按钮 —— 行永远拿不到 hover,`+` 在
   *    长卡上根本点不到(真 Electron 探针 RC2 撞出来的;jsdom 没有命中测试,单测全绿)。
   *    开了这个:罩子不接指针、只留底边那条「展开全部」接,整块点开改由裁剪层自己的 onClick 接
   *    (点在 `+` 上、或者是拖着选了字,不算)。其它工具卡不开,行为一字不变。
   */
  liveRows?: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [clippedRaw, setClipped] = useState(false)
  const [snapped, setSnapped] = useState<number | null>(null)
  // 里面有评论框开着 / 评论挂着 ⇒ 整张摊开(理由见 review-ui.tsx 的 ClampHoldCtx)。
  const { held, acquire } = useClampHold()
  const clipped = clippedRaw && !held
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const check = (): void => {
      // ⚠️ 和**常量**比,不和 `el.clientHeight` 比:下面会把 maxHeight 调小,而 clientHeight
      //    跟着变 —— 拿它当判据就成了自我参照(量 → 改 → 再量),读的人分不清哪一步是因、哪一步是果。
      //    `scrollHeight` 是内容高度,不受 maxHeight 影响,所以这个判据是稳定的。
      const over = el.scrollHeight > CLAMP_MAX + 4
      setClipped(over)
      setSnapped(over ? snapToLine(el) : null)
    }
    check()
    // Markdown/monospace reflow (fonts, wrapping) can change the height after mount.
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return (
    <div className={`toolbody${clipped ? ' is-clipped' : ''}${liveRows ? ' toolbody--live' : ''}`}>
      <div
        className="toolbody__clip"
        ref={ref}
        // ⚠️ held 时必须显式 `none`:`.toolbody__clip` 的 214px 是**静态 CSS**,内联给 undefined 只是
        //    撤掉 snap、那 214px 照样生效 —— 评论框被拖大(或插在长卡里)就被 overflow:hidden 切掉,
        //    而 held 又关了 is-clipped,连「展开全部」都不出,人只看到一个被腰斩的框。
        style={held ? { maxHeight: 'none' } : snapped ? { maxHeight: `${snapped}px` } : undefined}
        onClick={
          liveRows && clipped
            ? (e) => {
                if ((e.target as Element).closest('.diffrow__plus')) return
                if (!(window.getSelection()?.isCollapsed ?? true)) return
                onExpand()
              }
            : undefined
        }
      >
        <ClampHoldCtx.Provider value={acquire}>{children}</ClampHoldCtx.Provider>
      </div>
      {clipped && (
        <button type="button" className="toolbody__more" onClick={onExpand}>
          {/* 「展开全部 ⌄」**同一行**。竖排过一版(chevron 掉到第二行 + 负 margin 拉回来),
              footer 因此从 29px 长到 34px,而那 5px 全从内容那边挤出来。
              ⚠️ chevron 用 **SVG** 而不是 `⌄` 那个字符。原因不是好看,是**对齐**:文本字形的墨迹
                 落在字身框哪个位置完全由字体决定 —— 实测 `⌄` 的墨迹比同一行汉字的墨迹中心低
                 约 4.5px(10 倍放大图上量的),而两者的**盒**中心只差 0.5px,所以 flex 的
                 `align-items: center` 帮不上忙,只能靠一个 magic 的负 margin 去掰。而那个数字
                 换一次字体栈就废,还没有任何东西守着它。
                 SVG 的墨迹就是它的 viewBox,几何居中 = 视觉居中,一次对齐永远对齐。
              ⚠️ viewBox 与渲染尺寸相等(12=12),线心落在 .5 —— 和这个项目里其它 16 网格图标同一条
                 纪律(见 ui-shared 的 Svg 注释:viewBox ≠ 渲染尺寸时坐标全落分数,永远糊一层)。 */}
          <span className="toolbody__more-label">
            <span className="toolbody__more-text">展开全部</span>
            <svg
              className="toolbody__more-chevron"
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth={1}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M2.5 4.5 L6 8 L9.5 4.5" />
            </svg>
          </span>
        </button>
      )}
    </div>
  )
}

type ToolChatItem = Extract<ChatItem, { kind: 'tool' }>

/**
 * 这条会话所属项目的绝对根目录。给时间线里那些**可能是相对**的路径拼绝对路径用 ——
 * 只服务一件事:把它们拖进输入框(见 file-drag.ts 的文件头)。'' = 拼不出来,那几处就拖不动。
 *
 * 为什么是 context 而不是一路 prop 传下去:要它的是四个互不相邻的叶子(工具卡的文件名、
 * diff 卡的文件名、⛁ 清单的一行、提问气泡上的附件 chip),中间隔着 `ChatItemView` /
 * `UserTurnBubble` 这些 memo 过的层 —— 每层多一个纯粹路过的 prop,都是给"这次渲染要不要
 * 跳过"多加一个变量。而它是个**常年不变的字符串**,正是 context 最省事的形状。
 *
 * ⚠️ Provider 挂在 `ChatTimeline` 上(每个标签一份,值各是各的项目)。`TurnHud` 不在那棵树里
 *    (它画在不滚动的 `.chat__bodywrap` 上),那一处走**显式 prop**。
 */
export const ChatProjectDir = createContext('')

/**
 * 子代理那一行的「停止」要两样东西:发给哪条会话(`tabId`),以及这条会话**此刻还有没有
 * 东西在跑**(`live` = 主循环在跑 || 后台任务电平非零)。
 *
 * `live` 是闸,不是装饰:subtask 的 status 是边沿流,收边丢一条(2026-09-29 那种)或者是从
 * 历史恢复出来的会话,行上就会永远写着「进行中…」。那时候摆一颗停止按钮,点下去只会得到
 * 「会话已经结束」—— 宁可不给。走 context 的理由同 `ChatProjectDir`:中间那几层 memo 不用加 prop。
 * Provider 外(null)一律不显示按钮。
 */
export const ChatTaskCtl = createContext<{ tabId: string; live: boolean } | null>(null)

/**
 * 拖出端的公共形状:把这一行代表的文件挂到这次拖拽上,拼不出绝对路径就把拖拽取消掉
 * (让人拖出一个什么都做不了的影子,比拖不动更糟 —— 见 startFileDrag 的注释)。
 */
export function useFileDragStart(): (e: DragEvent, path: string) => void {
  const root = useContext(ChatProjectDir)
  return (e, path) => {
    if (!startFileDrag(e.dataTransfer, [absFilePath(path, root)])) e.preventDefault()
  }
}

/**
 * One tool call in the timeline, VS Code CC style: a bold header row (tool name +
 * arg digest + status), then a body card: a red/green diff for file changes, or an
 * IN/OUT box for Bash/MCP calls.
 */
/**
 * 一次 `Task`/`Agent` 调用**内部**那个子代理的记录(§7 A′ 批,`forwardSubagentText`)——
 * 折叠在派出它的那张工具卡下面。
 *
 * 默认**收起**:子代理动辄几十条消息,默认摊开会把主线时间线冲垮(而主线才是用户在读的
 * 那条线)。收起时那一行本身就是有用的信息——"它说了 12 句、调了 30 次工具"。
 *
 * 视觉上靠左侧那道竖线 + 整体降一档字号与主线正文区分:这一段是**别人**说的话,不是她
 * 对用户说的话。这正是当初把这块推后的那个"要和主线区分开"的要求。
 */
function SubagentTranscript({ entries }: { entries: SubagentEntry[] }) {
  const [open, setOpen] = useState(false)
  const tools = entries.filter((e) => e.kind === 'tool').length
  const says = entries.length - tools
  const summary = [says > 0 ? `${says} 段正文` : null, tools > 0 ? `${tools} 次工具调用` : null].filter(Boolean).join(' · ')
  return (
    <div className="subagent">
      <button type="button" className="subagent__toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="subagent__caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        子代理记录{summary ? ` · ${summary}` : ''}
      </button>
      {open && (
        <ol className="subagent__list">
          {entries.map((e, i) => (
            <li key={i} className={`subagent__row subagent__row--${e.kind}${e.isError ? ' is-fail' : ''}`}>
              {e.kind === 'tool' ? (
                <>
                  <span className="subagent__tool">{e.label}</span>
                  {!e.done && <span className="toolitem__spin spin spin--ring" aria-hidden="true" />}
                </>
              ) : (
                e.text
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/**
 * 一次宿主执行的**实时输出**,就长在这张工具卡里(`ChatItem.hostRun`,见 chat-types.ts)。
 *
 * ── 为什么是 xterm 而不是一段纯文本尾巴 ──────────────────────────────────────────────
 * 白拿四样东西,每一样单独实现都是一笔:ANSI 颜色(构建/测试的输出全指着它分红绿)、
 * 自己的滚动(几千行不会把时间线撑爆)、退出后输出仍然留着(`terminal.ts` 的 `finished` 表)、
 * 以及重新挂上来时的补屏(`mode="attached"` 先 replay 再接流)。
 *
 * ── 挂载是懒的,而且卸载不杀 ────────────────────────────────────────────────────────
 * 只有**展开着**的卡才真的挂 xterm:成功后自动折叠 = 自动卸载,一段跑过十几条命令的会话
 * 不会留十几个 xterm 实例在那儿。折叠不会打断命令 —— `mode="attached"` 明确"卸载绝不杀"
 * (见 TerminalPanel 的 mode 注释),这也正是能这么做的前提。
 *
 * ── 默认开合 ───────────────────────────────────────────────────────────────────────
 * 跑着 = 展开(她正在做的事该看得见),成功 = 折成一行(看完了,别占地方),失败 = 保持展开
 * (那段输出就是"为什么红了"的答案)。人点过之后以人的为准,不再被自动折叠抢走。
 */
/** 秒数。10 秒以内给一位小数(几百毫秒和 2 秒是两种体感),再长就没人关心那一位了。 */
function secs(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`
}

/**
 * 同步跑着的那段时间,自己数秒。
 *
 * 为什么要数:rsync 跑在 pty **之外**,那段时间界面上一个字都没有,而大仓库上它是秒级的
 * ——「同步中」三个字不动,和"卡住了"长得一模一样。
 *
 * 为什么不画百分比:rsync 的贵处是比对两千多个文件的清单,那一段 `progress2` 一直是 0%,
 * 比完之后瞬间跳到 100 —— 一条"卡在 0% 然后突然满格"的进度条比没有还糟。
 *
 * ⚠️ 起点是**渲染层第一次看到这条广播**的时刻,不是 rsync 真正开跑的时刻(差一个 IPC,
 *    几十毫秒)。所以这个数只用来画"还在动",最终耗时一律用 main 量的 `sync.ms`。
 */
function useElapsed(active: boolean): number {
  const [ms, setMs] = useState(0)
  useEffect(() => {
    if (!active) return
    const t0 = Date.now()
    setMs(0)
    const id = setInterval(() => setMs(Date.now() - t0), 1000)
    return () => clearInterval(id)
  }, [active])
  return active ? ms : 0
}

function HostRunBox({ run }: { run: HostRunView }) {
  const [override, setOverride] = useState<boolean | null>(null)
  const exit = run.exit
  // 摘成局部量:`run.termId` 的窄化进不了下面那个 onClick 闭包(TS 认为对象属性可能被改)。
  const termId = run.termId
  const sync = run.sync
  const syncing = sync?.phase === 'syncing'
  const elapsed = useElapsed(syncing)
  const ok = exit ? exit.reason === 'exit' && exit.code === 0 : false
  const open = override ?? (exit ? !ok : true)
  const alive = !exit
  // 进程还没起来的那一段(同步中 / 刚同步完还没轮到 pty)——这时说"运行中"是假话。
  const status = !termId
    ? syncing
      ? '同步代码中'
      : '准备中'
    : !exit
      ? run.detached
        // 转后台了(20 秒那条兜底):工具已经把 tail 返回给她了,但这一路还在跑,输出继续
        // 往这张卡里流 —— 比"结果在对话里、真输出在别的地方"连贯。
        ? '仍在后台跑'
        : '运行中'
      : exit.reason === 'killed'
        ? '已停止'
        : ok
          ? '退出码 0'
          : `失败 · 退出码 ${exit.code}`
  // 这一趟到底同没同步、完没完、花了多久 —— 三个问题一行答完。
  // `sync` 缺席 = 老版本 main 不广播这条,那就什么都不画(而不是画一句"未同步"的假话)。
  const syncText = !sync
    ? null
    : sync.phase === 'reused'
      ? '未同步 · 沿用上次的镜像'
      : sync.phase === 'syncing'
        ? `${sync.first ? '首次同步' : '同步'}中${elapsed >= 1000 ? ` · ${secs(elapsed)}` : '…'}`
        : `${sync.first ? '首次同步完成' : '已同步'}${sync.ms === undefined ? '' : ` · ${secs(sync.ms)}`}`
  return (
    <div className={`hostrun${alive ? ' is-running' : ok ? ' is-ok' : ' is-fail'}`}>
      <div className="hostrun__bar">
        <button
          type="button"
          className="hostrun__toggle"
          aria-expanded={open}
          onClick={() => setOverride(!open)}
          title={open ? '收起这段输出' : '展开这段输出'}
        >
          <span className="hostrun__caret" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          {/* 卡头那行已经写着「在这台 mac 上运行」了(permission-core 的 HOST_EXEC_COPY),
              这儿再写一遍就是同一句话说两次 —— 这颗按钮只说它自己管的那块是什么。 */}
          输出
        </button>
        <span className="hostrun__status">{status}</span>
        {syncText && <span className={`hostrun__sync${syncing ? ' is-live' : ''}`}>{syncText}</span>}
        <span className="hostrun__spacer" />
        {/* 短命令不再进底部面板 ⇒ 那儿的停止按钮也够不着它了。一条 20 秒后转后台的命令
            必须在这儿能掐掉,否则就是"起得来、停不掉"。
            单击即停,不做两步确认:这个按钮明写着「停止」,不像面板上那个 ×(那颗既关 tab
            又杀进程,所以才需要拦一下)。`kill` ⇒ reason 'killed' ⇒ 上面画「已停止」,
            不会冒充成功。
            没有 termId 就不画:同步那一段还没有进程可杀(rsync 跑在 pty 之外,掐它得是
            另一条协议)—— 一颗按下去没反应的按钮比没有更糟。 */}
        {alive && termId && (
          <button
            type="button"
            className="hostrun__stop"
            title="杀掉这条命令"
            onClick={() => window.api.terminal.kill(termId)}
          >
            停止
          </button>
        )}
      </div>
      <div className="hostrun__cmd" title={run.command}>
        {run.command}
      </div>
      {open &&
        (termId ? (
          <div className="hostrun__term">
            <Suspense fallback={<div className="hostrun__loading">终端加载中…</div>}>
              {/* `autoFocus={false}`:这块终端是**她**起的,不是人点开的 —— 抢焦点等于人打字
                  打到一半,下一个字符进了一条正在跑的命令里。点一下照样能接管。
                  宽度不写死:xterm 挂上来自己 fit 一次并把 pty resize 成卡的实际列数
                  (main 起 pty 时那个 `cols: 200` 只是起手值)。 */}
              <HostRunTerminal termId={termId} mode="attached" autoFocus={false} />
            </Suspense>
          </div>
        ) : (
          // pty 还没有。**不画一块空终端**:那和"跑起来了但没输出"长得一模一样,而这两件事
          // 在她跑构建的时候是完全不同的两种等待。
          <div className="hostrun__wait">{syncing ? '正在把这份代码同步到 mac 上的镜像…' : '等命令启动…'}</div>
        ))}
    </div>
  )
}

export function ToolItem({
  item,
  onOpenFile,
  onOpenDetail,
  onOpenPlan,
  onOpenVerify
}: {
  item: ToolChatItem
  onOpenFile?: (path: string, startLine?: number, endLine?: number) => void
  /** Open a clipped body in the scrollable detail modal (by tool_use id + which body). */
  onOpenDetail?: (toolUseId: string, variant: 'diff' | 'io') => void
  /** 只有 ExitPlanMode 那一行用:点回去看方案(会话里还留着方案时 App 才传)。 */
  onOpenPlan?: () => void
  /** 只有 run_on_host 那一行用:跳到「验证」档看这一趟的产物(见 verify-target.ts)。 */
  onOpenVerify?: (dir?: string, file?: string) => void
}) {
  const title = item.label.replace(/\s*[…✓✗]+\s*$/, '')
  const failed = item.isError === true
  const change = item.change
  // 卡上那两个文件名既能点(开编辑器),也能**拖**(拖进输入框 = 让她下一轮看这个文件)。
  const onFileDrag = useFileDragStart()
  // 评论里写的路径:项目内的用相对路径(同「这一轮的改动」弹窗那边 —— 两处的评论会拼进同一条
  // 消息,一条写 `/abs/…/f.txt`、一条写 `f.txt:20` 读着像两个文件);项目外的保持绝对。
  const projectRoot = useContext(ChatProjectDir).replace(/\/+$/, '')
  const reviewPath =
    change && projectRoot && change.filePath.startsWith(projectRoot + '/') ? change.filePath.slice(projectRoot.length + 1) : change?.filePath
  const hunks = useMemo(() => (change ? change.hunks.map((h) => diffLines(h.oldText, h.newText)) : null), [change])
  const added = hunks?.reduce((n, h) => n + h.added, 0) ?? 0
  const removed = hunks?.reduce((n, h) => n + h.removed, 0) ?? 0
  // Bash / MCP calls carry a technical IN (command/args) worth a mono box.
  const isIoTool = item.tool === 'Bash' || item.tool.startsWith('mcp__')
  // 宿主执行那张卡:IN 那一格(入参 JSON 全文)让给下面的终端盒子 —— 命令全文已经写在
  // 盒子的标题行上,再摊一份 `{"command": "…"}` 就是同一句话说两遍。OUT(tail)照旧留着:
  // 它才是刷新之后**还在**的那份记录(终端是瞬时的,见 sealLog)。
  const inText = isIoTool && !item.hostRun ? item.detail : undefined
  const outText = item.output && (isIoTool || failed) ? item.output : undefined
  // VS Code-style subtitle after the tool name: prefer the model's own description
  // (Bash/Task, rendered as prose), then the arg digest (Read → "App.tsx (lines …)",
  // rendered code-like), then the category title. Replaces the old raw-JSON dump. When
  // a diff card carries the file (change), the basename shows there instead.
  // A Read row carries the file + line span it touched: make its arg digest a click-to-open
  // link that jumps the editor to — and selects — that exact range (VS Code-style).
  const fileRef = item.fileRef
  // 「看产物」—— 宿主执行那张卡上通往「验证」档的入口。
  //
  // ── 门禁为什么读 caps 而不是 `verify.state` ────────────────────────────────────
  //   编辑器那一档的判据是 `verify.state`(唯一真相,见 editor/index.tsx 那段 ★),但时间线
  //   这头够不着它 —— 要么每张卡发一次 IPC,要么再造一份状态。`caps.hostExec` 和
  //   `mirrorRootFor` 的第三个判据同源(都是 harness 记录上那一格),而且它 **fail-closed**
  //   (harness-caps.ts 特意为这一位破了"默认全绿"的例):还没取回来时不画,比画一颗点下去
  //   什么都不发生的按钮强。
  //
  // ── 落点从 `detail` 推,不从 `hostRun` 推 ──────────────────────────────────────
  //   `hostRun` 是瞬时的(sealLog 存盘就剥),而「回头看上一趟跑出来的东西」正是这颗按钮
  //   最常被用到的时候。整段在 verify-target.ts 的头注。
  const hostCaps = useContext(HarnessCapsContext)
  const verifyTarget = useMemo(
    () => (item.tool === HOST_EXEC_MCP_TOOL ? verifyTargetFromInput(item.detail) : null),
    [item.tool, item.detail]
  )
  const canOpenVerify = Boolean(onOpenVerify) && item.tool === HOST_EXEC_MCP_TOOL && hostCaps.hostExec
  const subtitle: ReactNode = change ? null : item.brief ? (
    <span className="toolitem__title">{item.brief}</span>
  ) : fileRef && onOpenFile ? (
    // A file the tool touched → click the name to open it in the code editor. Shows the
    // arg digest (line span etc.), falling back to the basename.
    <button
      type="button"
      className="toolitem__args toolitem__args--link"
      data-link={fileMentionText(fileRef.filePath, fileRef.startLine, fileRef.endLine)}
      title="在代码编辑器中打开并选中这段(也可以拖进输入框)"
      onClick={() => onOpenFile(fileRef.filePath, fileRef.startLine, fileRef.endLine)}
      draggable
      onDragStart={(e) => onFileDrag(e, fileRef.filePath)}
    >
      {item.argSummary || baseName(fileRef.filePath)}
    </button>
  ) : item.argSummary ? (
    <span className="toolitem__args">{item.argSummary}</span>
  ) : (
    <span className="toolitem__title">{title}</span>
  )
  return (
    <div className={`toolitem${failed ? ' is-fail' : ''}`}>
      <div className="toolitem__head">
        <span className="toolitem__name">{prettyToolName(item.tool)}</span>
        {subtitle}
        {/* 方案那一行是时间线里唯一"能点回去"的锚:右侧的方案标签被 × 掉之后,靠它重新摊开。
            会话只留最近一份方案(让 AI 调整之后旧的那份就作废了),所以两张卡都开到同一份。 */}
        {item.tool === 'ExitPlanMode' && onOpenPlan && (
          <button
            type="button"
            className="toolitem__args toolitem__args--link"
            title="在右侧重新打开这份方案"
            onClick={onOpenPlan}
          >
            查看方案
          </button>
        )}
        {/* 这一趟在宿主镜像里留下的东西。三档落点(具体产物 / 只摊开目录 / 停在镜像根)——
            title 把**这一下会去哪儿**写明白,因为三档从按钮上看长得一模一样。 */}
        {canOpenVerify && (
          <button
            type="button"
            className="toolitem__args toolitem__args--link"
            title={
              verifyTarget?.file
                ? `在「验证」档里打开 ${verifyTarget.file}(宿主镜像,只读)`
                : verifyTarget
                  ? `跳到「验证」档并摊开 ${verifyTarget.dir}(宿主镜像,只读)`
                  : '跳到「验证」档 —— 这一趟在宿主镜像里留下的东西(只读)'
            }
            onClick={() => onOpenVerify?.(verifyTarget?.dir, verifyTarget?.file)}
          >
            看产物
          </button>
        )}
        {change &&
          (onOpenFile ? (
            // VS Code-style: the filename itself is the affordance — click to open it in
            // the code editor. (No separate「打开」button; the whole chip is the link.)
            <button
              type="button"
              className="toolitem__file toolitem__file--link"
              data-link={change.filePath}
              title="在代码编辑器中打开这个文件(也可以拖进输入框)"
              onClick={() => onOpenFile(change.filePath)}
              draggable
              onDragStart={(e) => onFileDrag(e, change.filePath)}
            >
              {baseName(change.filePath) || '(未命名)'}
            </button>
          ) : (
            <span className="toolitem__file">{baseName(change.filePath) || '(未命名)'}</span>
          ))}
        {hunks && (
          <span className="toolitem__chip" title={change?.created ? '新建文件' : '文件改动'}>
            {added > 0 && <em className="toolitem__added">+{added}</em>}
            {removed > 0 && <em className="toolitem__removed">−{removed}</em>}
          </span>
        )}
        {!item.done && <span className="toolitem__spin spin spin--ring" aria-hidden="true" />}
        {/* 心跳(设计文档 §1.2 A 批 tool_progress):跑得久的工具(常见于子代理
            内部)光转圈不够 —— 秒数能证明"没卡死",子代理重试次数能解释"为什么这么久"。
            瞬时字段,sealLog 存盘/读盘都会剥掉,重开窗口不会留下一句过期的「已运行 37s」。 */}
        {!item.done && item.heartbeat && (
          <span className="toolitem__args" title={`已经跑了 ${item.heartbeat.elapsedSeconds} 秒,还没结束`}>
            {item.heartbeat.elapsedSeconds}s
            {item.heartbeat.retry ? ` · 重试 ${item.heartbeat.retry.attempt}/${item.heartbeat.retry.maxRetries}` : ''}
          </span>
        )}
        {failed && <span className="toolitem__failtag">失败</span>}
      </div>
      {/* 宿主执行的实时输出:这次调用正在发生的**内容**,否则她在你的 mac 上跑一条命令,
          界面上只有一行转圈。 */}
      {item.hostRun && <HostRunBox run={item.hostRun} />}
      {hunks && (
        <ClampBody onExpand={() => onOpenDetail?.(item.toolUseId, 'diff')} liveRows={!!change}>
          {/* 行上能留评论(攒进这条会话的篮子)。锚点用 toolUseId:同一个文件被改好几次,
              每张卡各是各的。 */}
          <DiffCard hunks={hunks} review={change && reviewPath ? { anchorBase: `tool:${item.toolUseId}`, path: reviewPath } : undefined} />
        </ClampBody>
      )}
      {/* IN/OUT box: Bash/MCP calls, AND a failed Edit/Write's error text (which also
          has a diff above). */}
      {(inText || outText) && (
        <ClampBody onExpand={() => onOpenDetail?.(item.toolUseId, 'io')}>
          <ToolIoBox inText={inText} outText={outText} failed={failed} />
        </ClampBody>
      )}
      {/* 子代理的嵌套记录(§7 A′):这次调用唯一能看到的**内容**,否则一次十分钟的子代理在
          界面上就只有一行「✓」。 */}
      {item.nested && item.nested.length > 0 && <SubagentTranscript entries={item.nested} />}
    </div>
  )
}

/**
 * Re-derive a tool card's detail (for the scrollable modal) from LIVE item state —
 * `variant` picks the diff or the IN/OUT box, since a failed edit shows both. Kept
 * separate from ToolItem's render so App can recompute it while the tool still runs.
 */
export function buildToolDetail(item: ToolChatItem, variant: 'diff' | 'io'): ToolDetail | null {
  const title = prettyToolName(item.tool)
  const failed = item.isError === true
  if (variant === 'diff') {
    const change = item.change
    if (!change) return null
    // Reconstruct original/modified from the edit hunks for a Monaco side-by-side diff
    // (Write → before '' + after = full new file; Edit/MultiEdit → the old/new fragments).
    // NOTE: for a MultiEdit touching unrelated regions, Monaco re-diffs the concatenation
    // globally and may pair lines across hunk boundaries — the inline DiffCard (per-hunk)
    // stays the more precise view; this modal trades that for Monaco's highlighting/find.
    //
    // `counts` 走的和内联卡片**同一个** diffLines(shared/diff-lines.ts,真 LCS),所以标题栏的
    // `+N −M` 和下面 Monaco 画出来的行数是一致的。⚠️ 2026-08-17 之前不是:那时 diffLines 是
    // 块状替换,于是弹窗会出现「标题说 +9 −6、正文只有 3 行绿」这种当面矛盾。
    const before = change.hunks.map((h) => h.oldText).join('\n')
    const after = change.hunks.map((h) => h.newText).join('\n')
    const counts = change.hunks.map((h) => diffLines(h.oldText, h.newText))
    return {
      variant,
      toolUseId: item.toolUseId,
      title,
      fileName: change.filePath || '(未命名)',
      path: change.filePath,
      added: counts.reduce((n, h) => n + h.added, 0),
      removed: counts.reduce((n, h) => n + h.removed, 0),
      before,
      after,
      failed
    }
  }
  const isIoTool = item.tool === 'Bash' || item.tool.startsWith('mcp__')
  const inText = isIoTool ? item.detail : undefined
  const rawOut = item.output && (isIoTool || failed) ? item.output : undefined
  if (!inText && !rawOut) return null
  // `Exit code N` 是状态不是输出:剥出来进标题栏,否则渲染档会把它当成正文第一段。
  const { exitCode, body } = rawOut ? splitExitCode(rawOut) : { exitCode: null, body: '' }
  const outText = body || undefined
  return {
    variant,
    toolUseId: item.toolUseId,
    title,
    brief: item.brief,
    inText,
    inLanguage: item.tool === 'Bash' ? 'shell' : inText && isJsonText(inText) ? 'json' : 'plaintext',
    outText,
    exitCode,
    // 命令只对 Bash 有意义(md-detect 看它读的是不是 .md);MCP 的 IN 是参数,不喂。
    md: outText ? detectMarkdownMemo(item.tool === 'Bash' ? inText : undefined, outText) : 'none',
    failed
  }
}

/**
 * ⚠️ buildToolDetail 在 App 的**每次渲染**里都会跑(弹窗开着时要跟着工具的实时状态),而流式
 *    回复期间 App 每个 token 都重渲染一遍 —— 对一份几十 KB 的输出反复跑十几条正则不划算。
 *    弹窗一次只开一个,单槽缓存就够。
 */
let mdMemo: { cmd: string | undefined; out: string; level: MdLevel } | null = null
function detectMarkdownMemo(cmd: string | undefined, out: string): MdLevel {
  if (mdMemo && mdMemo.cmd === cmd && mdMemo.out === out) return mdMemo.level
  const level = detectMarkdown(cmd, out)
  mdMemo = { cmd, out, level }
  return level
}

function isJsonText(s: string): boolean {
  const t = s.trim()
  if (!/^[[{]/.test(t)) return false
  try {
    JSON.parse(t)
    return true
  } catch {
    return false
  }
}

/**
 * io 弹窗每张卡选了哪档(「原文 / 渲染」)。**按卡记、只在内存里**:
 * 同一张卡关了再开保持原样;但不改全局默认 —— 上一张是 md 报告、下一张可能是 git diff,
 * 全局粘住的话下一张就以错的那档打开。
 */
const ioViewChoice = new Map<string, 'raw' | 'md'>()

/** A tool card's full body in a WIDE Monaco modal (opened by「点击展开」). Content scrolls
 *  in Monaco, isolated from the conversation — the whole point of the click-to-open flow.
 *  Click the backdrop / ✕ / Esc (wired in App) to close. Monaco is lazy (ToolDetailView). */
export function ToolDetailModal({ detail, onClose }: { detail: ToolDetail; onClose: () => void }) {
  // The 'diff' variant's Monaco body follows the 文件改动 diff 偏好 (dark by default,
  // see MonacoDiffHost/isDiffDark), independently of the app theme. Left alone, the
  // chrome around it (this panel's head/border/buttons) kept following the APP theme,
  // so a light app + dark diff pref left a light frame around a dark Monaco — visible
  // as light slivers at every seam (VS Code's diff view never does this: its chrome and
  // content share one theme). Mirror the SAME preference into a modifier class so the
  // 'io' variant (plain app-themed text) is untouched.
  const [dark, setDark] = useState(() => detail.variant === 'diff' && isDiffDark())
  useEffect(() => {
    if (detail.variant !== 'diff') {
      setDark(false)
      return
    }
    const recompute = (): void => setDark(isDiffDark())
    recompute()
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    mq?.addEventListener('change', recompute)
    window.addEventListener('selena:themechange', recompute)
    return () => {
      mq?.removeEventListener('change', recompute)
      window.removeEventListener('selena:themechange', recompute)
    }
  }, [detail.variant])
  // io:「原文 / 渲染」。只有判成 md(weak/strong)才有这个选择;strong 默认渲染。
  const canRender = detail.variant === 'io' && !!detail.outText && (detail.md === 'weak' || detail.md === 'strong')
  const [view, setViewState] = useState<'raw' | 'md'>(
    () => ioViewChoice.get(detail.toolUseId) ?? (detail.md === 'strong' ? 'md' : 'raw')
  )
  const setView = (v: 'raw' | 'md'): void => {
    ioViewChoice.set(detail.toolUseId, v)
    setViewState(v)
  }
  const shownView = canRender ? view : 'raw'
  const failLabel = detail.failed
    ? detail.exitCode != null
      ? `失败 · exit ${detail.exitCode}`
      : '失败'
    : detail.exitCode
      ? `exit ${detail.exitCode}`
      : null
  return (
    <div
      className="tooldetail"
      role="dialog"
      aria-modal="true"
      aria-label="详细信息"
      onClick={onClose}
    >
      <div
        className={`tooldetail__panel${dark ? ' tooldetail__panel--dark' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="tooldetail__head">
          <span className="tooldetail__title">{detail.title}</span>
          {detail.fileName && <span className="tooldetail__file">{detail.fileName}</span>}
          {detail.brief && (
            <span className="tooldetail__brief" title={detail.brief}>
              {detail.brief}
            </span>
          )}
          {failLabel && <span className="toolitem__failtag tooldetail__exit">{failLabel}</span>}
          {!!(detail.added || detail.removed) && (
            <span className="toolitem__chip">
              {detail.added ? <em className="toolitem__added">+{detail.added}</em> : null}
              {detail.removed ? <em className="toolitem__removed">−{detail.removed}</em> : null}
            </span>
          )}
          <span className="tooldetail__spacer" />
          {canRender && (
            <Segmented label="OUT 显示方式" value={shownView}>
              {(['raw', 'md'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={shownView === v}
                  className={`segmented__btn${shownView === v ? ' is-active' : ''}`}
                  onClick={() => setView(v)}
                >
                  {v === 'raw' ? '原文' : '渲染'}
                </button>
              ))}
            </Segmented>
          )}
          <button className="tooldetail__close" type="button" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="tooldetail__body">
          <Suspense fallback={<div className="editor__empty">编辑器加载中…</div>}>
            <ToolDetailView
              variant={detail.variant}
              path={detail.path}
              before={detail.before}
              after={detail.after}
              inText={detail.inText}
              inLanguage={detail.inLanguage}
              outText={detail.outText}
              outView={shownView}
            />
          </Suspense>
        </div>
      </div>
    </div>
  )
}

/** The shared VS Code CC-style checklist (inline「更新步骤清单」block + pinned panel).
 *  记号那枚 `TodoMark` 和取文字的 `todoText` 都住在 `ui-shared.tsx`(秘书抽屉的
 *  `ButlerTodos` 也用它俩),`TodoMark` 的头注记着坐标怎么来的、以及为什么框和记号必须在
 *  同一个 viewBox 里。 */
export function TodoList({ todos }: { todos: TodoItem[] }) {
  return (
    <ul className="todolist">
      {todos.map((t, i) => (
        // TodoWrite 每次上报是全量替换清单(可能中间插入/删除/重排,不是纯追加,见
        // chat-types.ts 里 TodoItem 的注释)——下标当 key 会让 React 在这种"中间变化"场景下
        //把状态错位复用到不同内容的行上。这里没有稳定 id,退而求其次用 content(同一条待办
        // 文本几乎不会重复;真撞上了也只是退化回下标那种效果,不会更糟)。
        <li key={t.content || i} className={`todolist__item is-${t.status}`}>
          <TodoMark status={t.status} />
          <span className="todolist__text">{todoText(t)}</span>
        </li>
      ))}
    </ul>
  )
}

/** 子代理状态 → 一句人话(设计文档 §1.2 A 批)。 */
function subtaskStatusLabel(status: SubtaskView['status']): string {
  switch (status) {
    case 'pending':
      return '排队中'
    case 'running':
      return '进行中…'
    case 'completed':
      return '✓ 完成'
    case 'failed':
      return '✕ 失败'
    case 'killed':
      return '已终止'
    case 'paused':
      return '已暂停'
    case 'stopped':
      return '已停止'
    default:
      return status
  }
}

/**
 * 子代理进度面板里的一行。拆成独立组件是因为 `summary` 要各行各自维护「展开/收起」——
 * 摆在 `SubtaskList` 里用一个 `Record<taskId, boolean>` 也行,但那样任何一行展开都会带
 * 着整个面板重渲染,不如各行自己拿一份 `useState`。
 */
function SubtaskRow({ t }: { t: SubtaskView }): ReactNode {
  // 折叠是默认态:`summary` 常是子代理写回的整段 markdown 报告(截图那种 `##`/**加粗**/
  // 代码块),摆开就是一整屏,先只露预览、点开才铺开全文。
  const [open, setOpen] = useState(false)
  // 标题取值与「这一行已经说过的话不再说第二遍」的去重都在 subtask-view.ts 里
  // (纯函数,有单测)——这儿只管往 DOM 里摆。
  const { title, lines, summary } = subtaskRows(t, formatTokens)
  const ctl = useContext(ChatTaskCtl)
  const canStop = useContext(HarnessCapsContext).stopTask
  // 'sent' = 请求已经被 CLI 接住,等它回 task_notification(status:'stopped')。**本地不改
  // status**:行上的状态只认 CLI 说的,这儿只把按钮换成「正在停…」防连点。停不下来(节点太旧 /
  // 任务刚好自己跑完)就把原因摆在行内,按钮回来可以再点。
  const [stop, setStop] = useState<{ phase: 'idle' | 'sent' } | { phase: 'err'; msg: string }>({ phase: 'idle' })
  const stoppable = canStop && !!ctl?.live && (t.status === 'running' || t.status === 'pending')
  const onStop = (): void => {
    if (!ctl || stop.phase === 'sent') return
    setStop({ phase: 'sent' })
    void window.api.agent.stopTask(ctl.tabId, t.taskId).then(
      (r) => setStop(r.ok ? { phase: 'sent' } : { phase: 'err', msg: r.error ?? '没停下来,原因不明。' }),
      (err: unknown) => setStop({ phase: 'err', msg: err instanceof Error ? err.message : String(err) })
    )
  }
  return (
    <li className="skill">
      <div className="skill__head">
        {summary ? (
          // 有摘要才需要展开开关;没有摘要的行(纯统计/纯报错)标题不可点,省得看着像能展开
          // 却什么都不会发生。
          <button
            className="skill__name"
            type="button"
            aria-expanded={open}
            title={open ? '收起' : '展开全部'}
            onClick={() => setOpen((v) => !v)}
          >
            <span className={`skill__caret${open ? ' is-open' : ''}`} aria-hidden="true">
              ▶
            </span>
            <span className="skill__slug">{title}</span>
          </button>
        ) : (
          <span className="skill__name">
            <span className="skill__slug">{title}</span>
          </span>
        )}
        <span className="skill__actions">
          {subtaskStatusLabel(t.status)}
          {t.skipTranscript ? '(后台)' : ''}
          {stoppable ? (
            <button
              type="button"
              className="skill__stop"
              disabled={stop.phase === 'sent'}
              title="只停这一个,主对话和别的子代理照常跑"
              onClick={onStop}
            >
              {stop.phase === 'sent' ? '正在停…' : '停止'}
            </button>
          ) : null}
        </span>
      </div>
      {stoppable && stop.phase === 'err' ? <span className="skill__desc is-open skill__stoperr">没停下来:{stop.msg}</span> : null}
      {lines.map((line, i) => (
        <span key={i} className="skill__desc is-open">
          {line}
        </span>
      ))}
      {summary ? (
        open ? (
          <div className="skill__body skill__body--md md">
            <ReactMarkdown remarkPlugins={mdRemark(summary)} rehypePlugins={MD_REHYPE} components={MD_COMPONENTS}>
              {summary}
            </ReactMarkdown>
          </div>
        ) : (
          // 折叠预览走纯文本清洗(subtaskSummaryPreview),不整段渲染 markdown 再裁两行——
          // 代码块/标题这些块级元素跟 `-webkit-line-clamp` 处不好,裁出来的样子比原始 `##` 还乱。
          <span className="skill__desc">{subtaskSummaryPreview(summary)}</span>
        )
      ) : null}
    </li>
  )
}

/**
 * 子代理进度面板(`subtasks` ChatItem)——每个 `Task`/`Agent` 工具派出去的子代理一行,
 * 布局借用「沉淀的技能」那套 `.skill*` 类(名字行 + 一句说明),不是照抄 `TodoList`:
 * `todos` 是一份扁平清单,这里每一行的信息量更大(token 数/工具次数/耗时/摘要),
 * 用 skill 那套"名字行 + 独立说明行"的两层结构更放得下。
 */
export function SubtaskList({ tasks }: { tasks: Record<string, SubtaskView> }) {
  const list = Object.values(tasks)
  return (
    <ul className="skill-list">
      {list.map((t) => (
        <SubtaskRow key={t.taskId} t={t} />
      ))}
    </ul>
  )
}

/** Inner content of a user message bubble (image thumbs + text).
 *  Shared by ChatBubble and UserTurnBubble. */
export function UserBubbleBody({
  item,
  onImageClick
}: {
  item: UserChatItem
  onImageClick?: (img: ImageInput) => void
}) {
  // 附件 chip 上的 `a.path` **一定**是项目相对路径(它就是按相对路径存下来的),
  // 所以这儿比别处更依赖 ChatProjectDir —— 拿不到根就拖不动。
  const onFileDrag = useFileDragStart()
  return (
    <>
      {item.imageData && item.imageData.length > 0 ? (
        <div className="msg__thumbs">
          {item.imageData.map((im, i) => (
            <button
              key={i}
              type="button"
              className="msg__thumb"
              title="点击查看大图"
              onClick={() => onImageClick?.(im)}
            >
              <img src={imageSrc(im)} alt={`图片 ${i + 1}`} />
            </button>
          ))}
        </div>
      ) : item.images ? (
        // Restored session: the base64 payload was dropped on persist — show a chip.
        <span className="msg__imgchip"><IconImageGlyph size={16} /> ×{item.images}</span>
      ) : null}
      {item.attachments && item.attachments.length > 0 && (
        <div className="msg__attachments">
          {item.attachments.map((a, i) => (
            <span
              className="msg__filechip"
              key={i}
              title={a.path || a.name}
              // 「上次给她看的那个文件,再给她看一遍」—— 拖回输入框比回头去文件树里找它快。
              draggable
              onDragStart={(e) => onFileDrag(e, a.path || '')}
            >
              <IconFileGlyph size={16} />
              {baseName(a.path || a.name || '')}
              {a.truncated && <span className="msg__filechip-note">节选</span>}
            </span>
          ))}
        </div>
      )}
      {item.text}
    </>
  )
}

// RewindMenu 搬进来了(P3-2 第 3 刀,补完 UserBubbleBody 那簇——见 fae1187 头顶那条部署
// 说明其实是误判:App.tsx 本地那份 useDismiss 跟这份 use-dismiss.ts 逐字节相同,只是没跟着
// P2-3 迁过来;把 App.tsx 那份换成 import 之后,RewindMenu 用的就是同一份 useDismiss 了,
// 不再是"两个家"的问题,可以直接搬)。顺手清掉了一段挂在这段代码上方、属于上一刀
// UserBubbleBody 的孤儿文档注释(没删干净的遗留)。RewindAction 只在这个函数内部用,不导出。
/** VSCode-style checkpoint affordance: a small circular ↩ badge at the user bubble's
 *  top-right corner. Opens a 3-item menu (like VS Code's checkpoint control):
 *   ① 对话从这里分叉  — branch the conversation into a new tab (files untouched)
 *   ② 回退代码到这里  — roll project files back to before this message
 *   ③ 分叉对话并回退代码 — both
 *  EVERY item asks for confirmation before acting. ② and ③ dry-run the rewind first and
 *  show the exact file list + line stats (like VS Code's "Rewind code" dialog); ① shows a
 *  short text confirm (no files change). */
type RewindAction = 'fork' | 'rewind' | 'fork-rewind'
export function RewindMenu({
  uuid,
  onPreview,
  onRestore,
  onFork,
  onForkRewind
}: {
  uuid: string
  onPreview: (uuid: string) => Promise<import('../../shared/agent').RewindPreview>
  onRestore: (uuid: string) => void
  onFork: (uuid: string) => void
  onForkRewind: (uuid: string) => void
}) {
  // §5.1 #3:回退/分叉是控制能力矩阵里点名的两条(rewind / fork)。当前标签绑的 harness 不给,
  // 就别显示对应的入口。本机(全绿)→ 两条都在,和今天逐字节一致。
  const caps = useContext(HarnessCapsContext)
  const [open, setOpen] = useState(false)
  // null → the 3-item menu; otherwise the confirmation view for that action.
  const [confirm, setConfirm] = useState<RewindAction | null>(null)
  const [preview, setPreview] = useState<import('../../shared/agent').RewindPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const reset = (): void => {
    setConfirm(null)
    setPreview(null)
    setLoading(false)
  }
  const ref = useDismiss<HTMLDivElement>(open, () => {
    setOpen(false)
    reset()
  })
  // 横条(`.turnhud`)上那颗复用同一套菜单:`.rewind` 在那儿是 `position:static`(见
  // styles.css 那段注释),菜单实际锚在 `.turnhud` 自己(它是 absolute,是 containing
  // block)的左沿,而不是这颗 ↩ 按钮 —— 提问摘要越长,横条越宽,↩ 就越往右挪,菜单却
  // 还钉在最左边,肉眼看就是"偏了"(2026-09-27 报的就是这个)。
  // 气泡角标那份(`.rewind` 是 `position:absolute` 的自己)不吃这段:`closest('.turnhud')`
  // 查不到,直接跳过,`right:0` 的老式默认值原样生效。
  const menuRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    if (!open) return
    const btn = ref.current?.querySelector<HTMLElement>('.rewind__btn')
    const menu = menuRef.current
    const bar = btn?.closest<HTMLElement>('.turnhud')
    if (!btn || !menu || !bar) return
    const barRect = bar.getBoundingClientRect()
    const btnRect = btn.getBoundingClientRect()
    // 夹在横条自己的宽度里 —— 不查视口:横条的 `left: 16px` 本来就是"离旁边那块面板
    // 多远算安全",拿视口边界量的话对不上那道真正的边界。
    const left = Math.max(0, Math.min(btnRect.left - barRect.left, barRect.width - menu.offsetWidth))
    menu.style.left = `${left}px`
    menu.style.right = 'auto'
  }, [open, confirm])
  const close = (): void => {
    setOpen(false)
    reset()
  }
  // fork needs no preview; rewind / fork-rewind dry-run the file changes first.
  const pick = async (action: RewindAction): Promise<void> => {
    setConfirm(action)
    // 选完一项,菜单整片换成确认页 —— 刚才那颗 .rewind__item 被卸载,焦点掉回 body,
    // 键盘用户当场断线(方向键不动、Tab 直接出窗口)。把焦点接到确认页的主按钮上。
    // 等得比默认久:回退那两项要先 dry-run 一遍 git,按钮是数完改动才画出来的。
    focusSoon('.rewind__actions .btn:not(.btn--ghost)', 4000)
    if (action === 'fork') return
    setLoading(true)
    try {
      setPreview(await onPreview(uuid))
    } catch {
      setPreview({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '无法计算改动,请稍后再试。' })
    } finally {
      setLoading(false)
    }
  }
  const run = (fn: (uuid: string) => void): void => {
    const u = uuid
    close()
    fn(u)
  }
  // 回退和分叉都不给 → 这颗 ↩ 徽标整个不画(菜单三项全落在这两条能力上,没有可点的了)。
  if (!caps.fork && !caps.rewind) return null
  return (
    // 两组:菜单的三行是竖列表,确认页那排按钮是横排。两个视图共用一个根、同一时刻只有
    // 一组在场(另一组查出来是空的,menuNavKeyDown 会跳过)。
    // 挂在**根**上,所以鼠标点开菜单之后按 ↓ 也能走进去。Tab 会被锁在菜单里 ——
    // 这排按钮在文档流的末梢,不锁的话 Tab 就把焦点送出窗口了。
    <div
      className={`rewind${open ? ' is-open' : ''}`}
      ref={ref}
      onKeyDown={(e) =>
        menuNavKeyDown(e, [
          { sel: '.rewind__menu .rewind__item', axis: 'col' },
          { sel: '.rewind__actions .btn', axis: 'row' }
        ])
      }
    >
      <button
        type="button"
        className="rewind__btn"
        aria-label="从这里分叉或回退"
        aria-haspopup="menu"
        aria-expanded={open}
        title="从这里分叉或回退"
        onClick={() => (open ? close() : setOpen(true))}
      >
        {/* ↩ reply/undo arrow. Its content box is symmetric in the viewBox (4px margin each
            side), so with `.rewind__btn svg { display:block }` killing the inline-baseline gap
            it centers in the round badge. */}
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h11a5 5 0 0 1 0 10h-1" />
        </svg>
      </button>
      {open && (
        <div className="rewind__menu" role="menu" ref={menuRef}>
          {confirm === null ? (
            <>
              {caps.fork && (
                <button type="button" className="rewind__item" role="menuitem" onClick={() => void pick('fork')}>
                  对话从这里分叉
                  <span className="rewind__hint">新建一个分支对话,原对话保留</span>
                </button>
              )}
              {caps.rewind && (
                <button type="button" className="rewind__item" role="menuitem" onClick={() => void pick('rewind')}>
                  回退代码到这里
                  <span className="rewind__hint">把项目文件还原到你发这条消息之前的样子</span>
                </button>
              )}
              {caps.fork && caps.rewind && (
                <button type="button" className="rewind__item" role="menuitem" onClick={() => void pick('fork-rewind')}>
                  分叉对话并回退代码
                  <span className="rewind__hint">既新建分支对话,又还原项目文件</span>
                </button>
              )}
            </>
          ) : confirm === 'fork' ? (
            <div className="rewind__confirm">
              <p className="rewind__confirm-head">将从这条消息处新建一个分支对话(包含到这里为止的记录),原对话不受影响。</p>
              <div className="rewind__actions">
                <button type="button" className="btn btn--ghost" onClick={close}>
                  取消
                </button>
                <button type="button" className="btn" onClick={() => run(onFork)}>
                  分叉
                </button>
              </div>
            </div>
          ) : loading || !preview ? (
            <div className="rewind__confirm">
              <p className="rewind__confirm-head">正在计算改动…</p>
            </div>
          ) : preview.canRewind && preview.filesChanged.length > 0 ? (
            <div className="rewind__confirm">
              <p className="rewind__confirm-head">
                {confirm === 'fork-rewind' ? '将新建分支对话,并' : '将'}移除 <b>{preview.deletions}</b> 行、新增{' '}
                <b>{preview.insertions}</b> 行,涉及 {preview.filesChanged.length} 个文件:
              </p>
              <ul className="rewind__files">
                {preview.filesChanged.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
              <RewindNote preview={preview} forked={confirm === 'fork-rewind'} />
              {confirm === 'rewind' && preview.undo && <p className="rewind__note">上次退到这里时半路断了,只动了一部分文件。想回到那次之前,点「撤销那次回退」。</p>}
              <div className="rewind__actions">
                <button type="button" className="btn btn--ghost" onClick={close}>
                  取消
                </button>
                {confirm === 'rewind' && preview.undo && (
                  <button type="button" className="btn btn--ghost" onClick={() => (close(), onRestore(preview.undo ?? ''))}>
                    撤销那次回退
                  </button>
                )}
                <button type="button" className="btn" onClick={() => run(confirm === 'fork-rewind' ? onForkRewind : onRestore)}>
                  {confirm === 'fork-rewind' ? '分叉并回退' : '回退'}
                </button>
              </div>
            </div>
          ) : (
            <div className="rewind__confirm">
              <p className="rewind__confirm-head">
                {preview.error ?? (preview.undo ? '文件已经是那时的样子了:之前退到过这里,那次还可以撤销。' : '这里没有可回退的文件改动。')}
              </p>
              <RewindNote preview={preview} />
              <div className="rewind__actions">
                {confirm === 'fork-rewind' ? (
                  <>
                    <button type="button" className="btn btn--ghost" onClick={close}>
                      取消
                    </button>
                    <button type="button" className="btn" onClick={() => run(onFork)}>
                      仅分叉
                    </button>
                  </>
                ) : (
                  <>
                    {preview.undo && (
                      <button type="button" className="btn btn--ghost" onClick={() => (close(), onRestore(preview.undo ?? ''))}>
                        撤销那次回退
                      </button>
                    )}
                    <button type="button" className="btn" onClick={close}>
                      好
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * 确认页那句提醒。Claude 只还原它自己改过的文件;Codex 是把目录还原到那一刻的快照,不认是谁改的。
 * `forked` = 确认之后人会落到新标签上,撤销按钮却留在原来那个。
 */
function RewindNote({ preview, forked }: { preview: import('../../shared/agent').RewindPreview; forked?: boolean }) {
  const says: string[] = []
  if (preview.canRewind && preview.filesChanged.length > 0) {
    says.push(
      preview.wholeTree
        ? `上面这些文件会整个还原到那一刻:你自己改的、命令改的、别的对话改的也一起退回去。回退后可以撤销一次${forked ? ',按钮在原来那个对话里' : ''}。`
        : '回退不影响你手动或用命令改过的文件。'
    )
  }
  const repos = preview.nested ?? []
  if (repos.length > 0) says.push(`${repos.slice(0, 3).join('、')}${repos.length > 3 ? ` 等 ${repos.length} 个目录` : ' '}里面是单独的 git 仓库,不跟着回退。`)
  const kept = preview.kept ?? []
  if (kept.length > 0) says.push(`${kept.slice(0, 3).join('、')}${kept.length > 3 ? ` 等 ${kept.length} 个文件` : ' '}没存进那时的快照(当时被忽略或者太大),不跟着回退。`)
  return says.length > 0 ? <p className="rewind__note">{says.join('')}</p> : null
}

// watchPark/chatVirtualSnapshots/TurnHud 一族(A 组:会话导航条,含 TurnHudPop/
// TurnHudPopBody/TurnFileList/TurnHudRing)搬进来了(P3-2 第 4 刀)。导出 TurnHud(App.tsx
// 5671 行附近的渲染树还要挂它)、chatVirtualSnapshots 和 CHAT_ROW_SETTLE_FRAMES(两者都还被
// ChatTimeline 读写/引用——ChatTimeline 本身是 P3-2 最后一刀 F,这次没跟着搬)、
// ChatSectionView 类型(ChatTimeline 的 props 也用它)。watchPark/pinTickers/parkLine/
// HUD_*/GOTO_SEC_SETTLE_FRAMES/hudClip/secTodos/TurnHudPop/TurnHudPopBody/TurnFileList/
// TurnHudRing 只在这一族内部用,不导出。
//
// ⚠️ **narrowing 披露(已在 P3-2 第 8/9 刀补上)**:当时这段注释写的是"没做
// useChatVirtualization 封装,等 F 刀 ChatTimeline 搬的时候一并做"——ChatTimeline 第 8 刀
// 搬过来之后,第 9 刀紧接着把这层封装补上了(见下面 `useChatVirtualization` 的头注),
// 读者(TurnHud)和写者(ChatTimeline)现在都改口调用同一个 hook,不再各自裸手操作这张
// WeakMap。
/**
 * 阶段 3(设计文档)——活跃且过阈值的
 * `<ChatTimeline>` 把它的像素前缀和 + 每个 section 的起始行下标"发布"到这里,`TurnHud`
 * 用同一个 `scrollRef.current`(两者共用的 `.chat__body`)当键去读,取代原来"对
 * `.chat__section` 做 `getBoundingClientRect()` 二分"那套只在**全量渲染**时成立的算法
 * (虚拟滚动开启后,窗口外的 section 根本不在 DOM 里,二分的输入集合是残缺的)。
 *
 * ⚠️ 刻意**不**走 React state/props 把这份数据从 `ChatTimeline` 传给 `TurnHud`(它俩是
 * 兄弟节点,唯一的公共祖先是 App() 本身)——那样等于把"每帧可能变的前缀和"提到 App() 这一级
 * 触发重渲染,和这一整轮性能优化的方向背道而驰。这里复用的是**紧挨着这段代码的 `watchPark`
 * 自己的哲学**:状态放外部可变存储,订阅者在事件(tick)发生时**现量**,不进 React 的渲染
 * 依赖图。
 *
 * ⚠️ 只有 `active` 分支会读写这张表(见 `ChatTimeline` 里那个 effect):不靠 effect 的
 * cleanup 去删旧数据——两个 `ChatTimeline` 实例(切标签前后各一个)的 effect 在同一次
 * commit 里谁的 cleanup 先跑、谁的新 effect 先跑,这个相对顺序不是能拿来保证正确性的前提;
 * 而"只有当前活跃的那个实例的 `active === true`"这件事,任何时刻都最多只有一个组件实例
 * 成立,天然没有两个写者互相踩的竞态。
 */
export const chatVirtualSnapshots = new WeakMap<HTMLElement, { pre: readonly number[]; starts: readonly number[] }>()

/**
 * `chatVirtualSnapshots` 那张 WeakMap 的读写口子收成一个 hook——`ChatTimeline`(写者)和
 * `TurnHud`(读者)现在各自在自己的组件体里调一次 `useChatVirtualization(scrollRef)`,
 * 拿到一组按各自 `scrollRef.current` 当键去读写的稳定函数,不再各自裸手 `.get`/`.set`/
 * `.delete` 这张表——原来三处调用点各记一遍"这张表叫 chatVirtualSnapshots、键是
 * scrollRef.current",现在收成一处签名。
 *
 * ⚠️ 这**不是**把状态挪进 React——底下仍然是同一张模块级 WeakMap,仍然刻意**不**用
 * useState/props 传值(理由见 `chatVirtualSnapshots` 自己的头注:那样会把"每帧可能变的
 * 前缀和"提到 App() 一级触发重渲染)。这层 hook 只是给"谁在往哪张表读写"这件事一个
 * 名字,方便两头都用同一个签名调用,行为和封装前逐字节一致。
 *
 * `useMemo` 而不是每次渲染都新建一组闭包:返回的这组函数本身没有状态,只是转发到
 * `scrollRef.current`,没必要每次渲染都换一个新的函数引用给调用方。
 */
export function useChatVirtualization(scrollRef: RefObject<HTMLElement | null>): {
  publish: (pre: readonly number[], starts: readonly number[]) => void
  clear: () => void
  read: () => { pre: readonly number[]; starts: readonly number[] } | undefined
} {
  return useMemo(
    () => ({
      publish: (pre: readonly number[], starts: readonly number[]) => {
        const root = scrollRef.current
        if (root) chatVirtualSnapshots.set(root, { pre, starts })
      },
      clear: () => {
        const root = scrollRef.current
        if (root) chatVirtualSnapshots.delete(root)
      },
      read: () => {
        const root = scrollRef.current
        return root ? chatVirtualSnapshots.get(root) : undefined
      }
    }),
    [scrollRef]
  )
}

/**
 * 「谁正吸在顶边」的心跳:每个滚动容器**一套**监听,rAF 合成一次 tick,把当次的**停靠线**
 * (滚动区 content box 的上沿 —— `position: sticky; top: 0` 就停在这儿)发给所有订阅者,
 * 由它们各自拿自己的哨兵去比。返回退订函数;最后一个订阅者走了就把监听全撤掉。
 *
 * ⚠️ **为什么不用 IntersectionObserver(那正是用户报的"准星时有时无")**:IO 只在**阈值被
 *    跨过**时派发,而"哨兵从屏幕下方一步跨到屏幕上方"两头都是 `isIntersecting: false`、
 *    阈值索引都是 0 —— 一次回调都不来,`headAbove` 就赖在旧值上。慢慢滚没事(哨兵是穿过
 *    整个滚动区的,途中必有帧采到相交),但**一步跳过整屏**的路子这儿到处都是:切对话、点
 *    「回到最新」、开旧对话吸底(`scrollTop = scrollHeight`)。跳完那条真吸在顶边的提问
 *    自称没吸 —— 右上角回退键照旧在(它不看吸附态),左上角准星没了。见 e2e L5。
 *    改成"事件只负责踢一下、状态一律现量"之后,跳多远都不影响。
 *
 * 三个触发源都要:滚动只是其中一个 —— 流式长高、展开/收起、图片到位都会改变吸附关系,
 * 而那时并没有 scroll 事件(不吸底时更是一下都不滚)。MutationObserver 管"节点进来了",
 * ResizeObserver 管"容器自己变高了",都被 rAF 收敛成每帧最多一次。
 */
const pinTickers = new WeakMap<HTMLElement, { subs: Set<(line: number) => void>; stop: () => void }>()

/**
 * 扩容后的锚点补偿循环(下面 `selectExpand` 那个 `useLayoutEffect` 里的 `fix`/`tick`)
 * 正在跑的滚动容器集合。App.tsx 的 `applyChatAnchor` 通用兜底得在这期间让路——两边都在
 * 写同一个 `scrollTop`,这边是"按住拖选时按下的那一行"(更准,松手那一刻布局可能还在抖),
 * 那边是"切标签前记的那一格"(此刻是扩容前的旧账)。见下面那段 2026-10-10 第四轮的头注。
 */
export const expandSettling = new WeakSet<HTMLElement>()
/** 停靠线:padding box 上沿 + padding-top。⚠️ 少这一项就是那个 16px 错位老毛病(见 L1)。 */
const parkLine = (root: HTMLElement): number =>
  root.getBoundingClientRect().top + (parseFloat(getComputedStyle(root).paddingTop) || 0)

function watchPark(root: HTMLElement, fn: (line: number) => void): () => void {
  let t = pinTickers.get(root)
  if (!t) {
    const subs = new Set<(line: number) => void>()
    let raf = 0
    const tick = (): void => {
      raf = 0
      // 藏起来的标签页(常驻集里那几个)照样会因为流式内容变动踢到这儿,但它的滚动区高度是 0,
      // 里面不可能有谁"吸在顶边" —— 直接不量,省掉每段两次 rect。重新显示时 RO 会因为尺寸从
      // 0 变回来再踢一次,状态跟着补上。
      if (!root.clientHeight) return
      const line = parkLine(root) // 每帧只算一次,N 段共用(getComputedStyle 不便宜)
      for (const s of subs) s(line)
    }
    const schedule = (): void => {
      if (!raf) raf = requestAnimationFrame(tick)
    }
    root.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    const ro = new ResizeObserver(schedule)
    ro.observe(root)
    const mo = new MutationObserver(schedule)
    mo.observe(root, { childList: true, subtree: true })
    t = {
      subs,
      stop: () => {
        root.removeEventListener('scroll', schedule)
        window.removeEventListener('resize', schedule)
        ro.disconnect()
        mo.disconnect()
        if (raf) cancelAnimationFrame(raf)
      }
    }
    pinTickers.set(root, t)
  }
  const ticker = t
  ticker.subs.add(fn)
  fn(parkLine(root)) // 挂上就先量一次,别让第一屏等到第一次滚动才对
  return () => {
    ticker.subs.delete(fn)
    if (ticker.subs.size === 0) {
      ticker.stop()
      pinTickers.delete(root)
    }
  }
}

// ── A 组:会话导航条(TurnHud)─────────────────────────────────────────────────

/** 摘要在横条上截多少字 —— 再长就开始跟正文抢宽度了。全文在 title 和点开的浮层里。 */
const HUD_SUMMARY_MAX = 40

/**
 * 进度那格「当前在做哪一步」截多少字。
 *
 * ⚠️ 这一格**必须**有上限:它 `flex: 0 0 auto`(理由见 styles.css 里 `.turnhud__slot` 那段
 *    —— 短内容被切等于白占一格),而横条 `width: max-content` + `max-width`,于是"不能缩的
 *    格子比容器还宽"时它是**溢出**、不是被压 —— 药丸右沿之外拖着一条字,同时把摘要那格挤成
 *    零宽。步骤名通常来自模型写的 TaskCreate subject,长度完全没保证(用户 2026-08-24 报的
 *    那次是一条被 XML 污染的 subject,几百字)。30 比摘要那 40 短一档:摘要被切了还有全文
 *    浮层可点,而这格的完整清单也在浮层里。CSS 那边另有一道 max-width 兜底(窄窗口/大字号)。
 */
const HUD_STEP_MAX = 30

/** 横条上一格的字:先压成单行,再按上限截断(超了给省略号)。 */
const hudClip = (raw: string, max: number): string => {
  const oneline = raw.replace(/\s+/g, ' ').trim()
  return oneline.length > max ? oneline.slice(0, max) + '…' : oneline
}

/**
 * 判"进入下一轮"时,停靠线往**下**放宽多少像素。
 *
 * 横条自己是压在正文上的一块浮层(实测:上沿在滚动区上边缘下方 8px、高 30px,**底边落在
 * 停靠线下方 22px**)。所以"这一轮"的自然定义不是「段首越过了停靠线」,而是
 * **「段首已经从横条底下露出来」** —— 下一轮的提问一露头,横条就该改指它,而不是等它
 * 再爬 22px 越过那条看不见的线。
 *
 * 这个数还锁着另一件事:⌖ 定位的落点。`.chat__section` 的 scroll-margin-top 48px 把段首
 * 停在停靠线下方 32px(48 − 16 的 padding),正好在横条底下 10px 处 —— 既没被横条盖住,
 * 又还在这条放宽带里,于是**点完 ⌖ 横条仍然指着你刚跳到的那一轮**。
 * ⚠️ 改 scroll-margin-top 或横条高度就得回来核这个数:它必须 > (scroll-margin-top −
 *    滚动区的 padding-top),否则点完 ⌖ 横条会退回上一轮 —— 你眼前是第 5 个问题,
 *    横条上写着第 4 个(2026-08-18 实测过这个 off-by-one)。
 */
const HUD_LEAD = 40

/**
 * 滚到多靠上就干脆不画横条。
 *
 * 会话开头那一段没什么可"定位"的(第一条提问就在眼前),而横条压上去正好盖住它的上沿
 * —— 它的覆盖范围是停靠线上方 14px 到下方 22px,scrollTop=0 时第一个段首恰好落在停靠线上。
 * ⚠️ 不能靠几何判(「一段都没越线」):放宽 HUD_LEAD 之后,scrollTop=0 时第一段就已经算
 *    "露出来了"。而且 24 比 0 更好用 —— 手指蹭一下滚 3px 横条不会啪地弹出来盖住第一句。
 */
const HUD_TOP_QUIET = 24

/**
 * 阶段 4(⌖ 定位 / 上一条 / 下一条提问,两段式改造)——`gotoSec` 粗调 scrollTop 之后,
 * 等目标 section 挂载出来最多轮询这么多帧才放弃。
 *
 * ⚠️ 不是猜一个"1 帧"或"2 帧"就够——旁边 `chatAnchor`/`applyChatAnchor` 那次调查(见
 * 设计文档 阶段 2 验收记录)已经踩过这个坑:
 * scrollTop 赋值 → 原生 scroll 事件 → `ChatTimeline` 自己的 `requestAnimationFrame` 批处理
 * → `setVpScrollTop` → React 重渲染提交,这条链路里帧数不是固定的,单帧、两帧都不总够。
 * 这里改成"逐帧轮询,挂出来就收手",不去猜链路要走几帧——12 帧(~200ms@60fps)是给够
 * 冗余但不至于让用户觉得点了没反应的上限,帧数用完还没挂出来就放弃(和这条路径阶段 3 之前
 * 本来的行为一致:找不到目标就是静默 no-op,不弹错误)。
 */
const GOTO_SEC_SETTLE_FRAMES = 12

/** 每个滚动容器正在飞的那一趟滑行的「停下」——连点 ▲ 时新的一趟先把旧的停掉,不让两个循环抢 scrollTop。 */
const secGlides = new WeakMap<HTMLElement, () => void>()

/**
 * 把「第 N 轮提问」滑进停靠线 —— `gotoSec` 两条路(目标已挂载 / 粗调后才挂出来)共用的最后一段。
 *
 * ⚠️ **为什么不用原生的 `scrollIntoView({behavior:'smooth'})`**(2026-12-22 用户报「点 ▲ 有时是
 *    往下滑过去的」):原生平滑滚动在**起步那一刻**算好终点,之后照着这个死数走。虚拟滚动下这个数
 *    走着走着就废了 —— 窗口每换一次页,新挂上来的行按真高画,而它们在前缀和里一直按
 *    `CHAT_ROW_H_FALLBACK = 80px` 估;长回复/工具卡真高四五百 px,目标上方每挂出一行,目标就往下
 *    掉几百 px。实测(e2e/chat-virtualize-gotosec-probe.mjs 的 GS-4,旧实现):粗调落在 52579,
 *    目标提问头先后出现在视口下方 1419 → 2219 → 2817px,原生平滑滚动随后**往下**走了 1370px 去追
 *    一个过期的终点,目标中途被挤出窗口、卸载,最后停在上一轮回复的中段 —— 方向反、落点也错。
 *
 * 这里改成**以目标为锚**:每一帧(以及每次 DOM 提交之后、绘制之前,靠 MutationObserver)都现量
 * 目标的真实终点 F,把 scrollTop 摆在 `F + off`;动画只推进 `off` 这个「离终点还差多少」从起点
 * 缓到 0。上方的行怎么挂、怎么长高,都只改 F 不改 off ⇒ 人看到的永远是目标那条提问单调地朝
 * 停靠线走,方向由 `off` 的符号钉死,上方的位移被同一帧吸收掉、画不出来。
 *
 * F 用一次 `behavior:'instant'` 的 `scrollIntoView` 量(量完立刻写回):`scroll-margin-top`
 * (和 HUD_LEAD 锁着的那 48px)、放大态的倍率、滚到底的夹取都交给浏览器算,不在这里抄一份。
 *
 * `off0` = 起步时离终点还差多少(本地 px,正 = 目标在停靠线上方、往上滚着进来);null = 就从现在
 * 的位置起步(目标本来就挂着,走的是快路径)。动画走完还要再钉一会儿,等异步长高的东西
 * (ClampBody 收折、图片)落定:连续 `CALM` 帧终点不动才收工,`MAX_SETTLE` 帧硬上限。
 * 人一碰(滚轮/按下/触摸)立刻放手,不和人抢。
 */
function glideToSection(
  root: HTMLElement,
  find: () => HTMLElement | null,
  off0: number | null,
  onTick: () => void
): void {
  secGlides.get(root)?.()
  const el0 = find()
  if (!el0) return
  const finalTop = (el: HTMLElement): number => {
    const cur = root.scrollTop
    el.scrollIntoView({ block: 'start', behavior: 'instant' })
    const f = root.scrollTop
    root.scrollTop = cur
    return f
  }
  let F = finalTop(el0)
  const start = off0 ?? root.scrollTop - F
  const dist = Math.abs(start)
  const dur = prefersStill() || dist < 1 ? 0 : Math.min(450, Math.max(220, 180 + dist * 0.15))
  const ease = (p: number): number => 1 - Math.pow(1 - p, 3)
  const t0 = performance.now()
  let off = start
  let stopped = false
  let raf = 0
  let calm = 0
  let settle = 0
  let miss = 0
  const CALM = 8
  const MAX_SETTLE = 90
  const HANDS = ['wheel', 'pointerdown', 'touchstart'] as const
  /** 按当前的 off 把目标摆好;目标这一刻找不到(换页的那一下)就跳过,返回 false。 */
  const place = (): boolean => {
    const el = find()
    if (!el) return false
    F = finalTop(el)
    root.scrollTop = F + off
    return true
  }
  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (raf) cancelAnimationFrame(raf)
    mo.disconnect()
    for (const ev of HANDS) root.removeEventListener(ev, stop)
    if (secGlides.get(root) === stop) secGlides.delete(root)
  }
  const mo = new MutationObserver(() => {
    if (!stopped) place()
  })
  mo.observe(root, { childList: true, subtree: true })
  for (const ev of HANDS) root.addEventListener(ev, stop, { passive: true })
  secGlides.set(root, stop)
  const tick = (): void => {
    raf = 0
    if (stopped) return
    onTick()
    const p = dur ? Math.min(1, (performance.now() - t0) / dur) : 1
    off = start * (1 - ease(p))
    const before = F
    if (!place()) {
      if (++miss > GOTO_SEC_SETTLE_FRAMES) return stop()
    } else if (p >= 1) {
      calm = Math.abs(F - before) < 0.5 ? calm + 1 : 0
      if (calm >= CALM || ++settle >= MAX_SETTLE) return stop()
    }
    raf = requestAnimationFrame(tick)
  }
  place() // 起步这一下同步摆好 —— 调用方都在绘制之前(点击 / rAF),粗调那一帧之后人直接看到起点
  raf = requestAnimationFrame(tick)
}

/**
 * 跳到第 `target` 轮提问的开头 —— 提问条上那三颗(⌖ / ▲ / ▼)和键盘的 ⌥P / ⌥N 是同一个函数。
 *
 * 阶段 4:目标这一刻可能压根不在虚拟滚动的挂载窗口里(阶段 2 之前这里直接
 * `querySelector` 不到就静默 no-op,是设计稿明确排除、留到这一阶段补的退化行为)。
 * 两段式:
 *   ① 目标已经挂载——从当前位置直接滑过去(多数情况——没开虚拟化,或者虽然开了但目标
 *      就在附近——走的是这条快路径)。
 *   ② 目标没挂载——先用 `chatVirtualSnapshots` 发布的偏移量模型(和 TurnHud 停靠线
 *      同一张表)粗算一个能让目标行落进窗口的 scrollTop、直接赋值(这一步不追求像素
 *      精度,只求"目标行进窗口");再逐帧轮询等它真的挂载出来(帧数上限见
 *      `GOTO_SEC_SETTLE_FRAMES` 的头注),挂出来之后**从它该来的那一侧**(`up` 从上方,
 *      否则从下方)隔 `lead` 起步滑进停靠线。
 * 两条路最后一段都走 `glideToSection`(为什么不用原生平滑滚动见它的头注:粗调落点按
 * 80px/行估,目标上方的行一挂出来就把它往下推,原生动画追的是过期终点,会往反方向走)。
 *
 * `onMounted` = 那条提问挂出来了、还没开始滑 —— 键盘那条路在这一刻把光标落上去。
 */
function gotoSec({
  root,
  sections,
  target,
  up,
  virt,
  onManualJump,
  onMounted
}: {
  root: HTMLDivElement
  sections: ChatSectionView[]
  target: number
  up: boolean
  virt: ReturnType<typeof useChatVirtualization>
  onManualJump: () => void
  onMounted?: () => void
}): void {
  // 报到——见 `onManualJump` 的头注。接下来这段(不管走①还是②)全程都要让 App.tsx 那边
  // 的吸底/按住旧锚点兜底让路,否则粗调 scrollTop 触发的虚拟化窗口换页(挂/卸 section,
  // 纯静态会话也会发生)可能被那段兜底拿着**跳转前**记下的旧锚点拽走。
  onManualJump()
  // ⚠️ 一个巨型 section(阶段 0 的发现——单个 section 能有几千行 body)在虚拟滚动下可能
  // 只挂出它的**尾部续段**(`sliceChatWindow` 里"这一组是接着上一个 section 往下滚的中段,
  // 不重复画提问头"那个分支)——这时候 `.chat__section[data-sec="target"]` 照样查得到,
  // 但它离这个 section 真正的开头(它的提问)可能还隔着几百行,`scrollIntoView` 到它头上
  // 只会落在原地附近,不是这个函数想要的"跳到这一轮提问的开头"。判"到位"必须落在**提问
  // 本身有没有挂出来**,不能只看这个 section 的 data-sec 存不存在。
  //
  // `sections[target]?.user` 直接读传进来的那份(不是另外查 DOM)——`null` 只会出现在
  // 理论上的"没有提问头的引导段"(如果真的存在,挂出这个 section 本身就是到位判据,没有
  // 更好的锚点可用)。
  const wantsUser = sections[target]?.user != null
  const findMounted = (): HTMLElement | null => {
    const sec = root.querySelector<HTMLElement>(
      `.chat__log[data-focus-region="chat"] > .chat__section[data-sec="${target}"]`
    )
    if (!sec) return null
    if (wantsUser && !sec.querySelector('.msg--user')) return null
    // 返回 section 本身而不是 `.msg--user`——`scroll-margin-top:48px` 钉在 `.chat__section`
    // 上(见 styles.css 那段注释,和 HUD_LEAD 是互相锁着的一对),对着这个元素调
    // `scrollIntoView` 才吃得到这条像素级契约;换成对子元素调,契约就悄悄失效了。
    return sec
  }

  // 上一趟还在飞(连点 ▲)就先停掉,别让它在下面粗调之后又把 scrollTop 拽回它的目标。
  secGlides.get(root)?.()

  if (findMounted()) {
    onMounted?.()
    glideToSection(root, findMounted, null, onManualJump)
    return
  }

  const snap = virt.read()
  if (snap && target >= 0 && target < snap.starts.length) {
    const next = chatScrollToIndex(snap.pre, root.scrollTop, root.clientHeight, snap.starts[target])
    if (next != null) root.scrollTop = next
  }
  let tries = 0
  let done = false
  const quit = (): void => {
    done = true
    mo.disconnect()
    if (secGlides.get(root) === quit) secGlides.delete(root)
  }
  const go = (): boolean => {
    if (done || !findMounted()) return false
    quit()
    // 轮询可能已经吃掉了起手那次报到的大半个窗口——挂载的这一刻再报一次到,确保接下来
    // 这段滑行(以及它继续触发的窗口换页)能拿到完整的 `MANUAL_JUMP_SETTLE_MS`,
    // 不是吃剩下的零头。
    onManualJump()
    onMounted?.()
    // 起步距离:三分之一屏多一点,封顶 280px —— 够看出「从哪边进来」,又不至于在落点
    // 附近绕一大圈。
    const lead = Math.round(Math.min(root.clientHeight * 0.35, 280))
    glideToSection(root, findMounted, up ? lead : -lead, onManualJump)
    return true
  }
  // 挂出来的那次提交之后、绘制之前就接手(MutationObserver 是微任务):只靠 rAF 轮询的话,
  // 提交要是落在本帧 rAF 之后,目标会先按粗调位置(被上方真高推到视口下方)画出一帧。
  const mo = new MutationObserver(() => void go())
  mo.observe(root, { childList: true, subtree: true })
  secGlides.set(root, quit)
  const settle = (): void => {
    if (done || go()) return
    if (++tries < GOTO_SEC_SETTLE_FRAMES) requestAnimationFrame(settle)
    else quit()
  }
  requestAnimationFrame(settle)
}

/**
 * 阶段 5(气泡键盘光标跨窗口)——`gotoBubbleIndex` 粗调 scrollTop 之后,等目标行挂载
 * 出来最多轮询这么多帧才放弃。和 `GOTO_SEC_SETTLE_FRAMES` 同一个数字、同一条理由(见
 * 那边的头注),但故意不共用同一个常量——两边轮询的是两码事(一个等"这一轮的提问头"
 * 挂出来,一个等"这一行本身"挂出来),只是恰好同一个 12 帧的预算,谁以后要单独调宽/调窄
 * 其中一个不该牵连另一个。
 */
export const CHAT_ROW_SETTLE_FRAMES = 12

export type ChatSectionView = { key: string; user: UserChatItem | null; body: ChatItem[] }

/** 一轮里最后一次 TodoWrite 的清单(同 groupSections 的顺序:后写的覆盖先写的)。 */
const secTodos = (sec: ChatSectionView | null): TodoItem[] => {
  if (!sec) return []
  for (let i = sec.body.length - 1; i >= 0; i--) {
    const it = sec.body[i]
    if (it.kind === 'todos') return it.todos
  }
  return []
}

/**
 * 「你正在第几轮、这一轮在做什么」的一根常驻横条,顶替会话区上方原来那**三个各飘各的**
 * 悬浮物:吸顶提问(`position: sticky` 的 `.msg--user`)、它左上角的准星徽标(`.locate`)、
 * 左上角的浮动步骤清单(`.todos-float`)。
 *
 * 为什么值得合成一根 —— 三者各自判"要不要出现"、还都往屏幕左上角挤,于是:
 *  ① 步骤清单得拿矩形去**躲**吸顶气泡(原 `measureTodoFloat`:每次 scroll 事件两次
 *     `querySelectorAll` + 每条提问一次 `getBoundingClientRect`,再手算四边相交);
 *  ② 准星的显隐由**每一段自己**判定 —— 一段一对哨兵、一段一个订阅者,判错过三次
 *     (徽标画到 top:-599 的气泡上 / 16px 盲带里没徽标 / 徽标被塞到 top:60 命中 .tabbar)。
 * 合成之后「当前是哪一轮」全局只算**一次**、按构造只有**一个**赢家:躲避没有了,
 * 段与段之间抢徽标也没有了(那三个 ⚠️ 记的坑,连同它们的哨兵一起删了)。
 *
 * ⚠️ 心跳仍然复用 `watchPark`,**没有**换成 IntersectionObserver:切标签、点「回到最新」、
 *    开旧会话吸底都是"一步跨过整屏",IO 两头都是 not-intersecting、一次回调都不来
 *    (整段理由在 watchPark 的注释里,那正是用户报的"准星时有时无")。
 *    省掉的是**量法**不是心跳:段在 DOM 里自上而下排、top 单调递增,于是拿**二分**找
 *    「最后一个已经越过横条的段」—— 一帧 log₂N 次 rect(200 轮 ≈ 8 次),不再是 N 次。
 */
export const TurnHud = memo(function TurnHud({
  scrollRef,
  sections,
  onRestore,
  onPreview,
  onFork,
  onForkRewind,
  onEdit,
  onOpenFile,
  onOpenSessionFiles,
  onManualJump,
  projectDir,
  projectId,
  running
}: {
  /** 会话的滚动容器(`.chat__body`)。横条自己画在它外面那层不滚动的 `.chat__bodywrap` 上。 */
  scrollRef: RefObject<HTMLDivElement | null>
  sections: ChatSectionView[]
  /**
   * 当前这条会话所属项目的绝对根 —— 只给 ⛁ 清单里那几行拼绝对路径用(拖进输入框)。
   * 这儿走**显式 prop** 而不是 ChatProjectDir:横条画在时间线**外面**那层不滚动的壳上,
   * 根本不在 Provider 的子树里。
   */
  projectDir: string
  /** 「逐块看这一轮的 diff」要按项目路由 git 调用(远程项目走节点)。 */
  projectId: string
  /** 标签正在跑 —— 最后一轮的 diff 这时候还不完整,入口说"跑完再看"。 */
  running: boolean
  onRestore: (uuid: string) => void
  onPreview: (uuid: string) => Promise<import('../../shared/agent').RewindPreview>
  onFork: (uuid: string) => void
  onForkRewind: (uuid: string) => void
  /** C1:改写横条正指着的这一轮的提问。 */
  onEdit: (item: UserChatItem) => void
  /** D 组:在右侧代码面板里打开清单上点中的那个文件。 */
  onOpenFile: (path: string) => void
  /** ⛁ 清单底部「整个对话的文件 →」:开右下角那颗钮的浮层。看完这一轮,下一步常常就是看整段。 */
  onOpenSessionFiles: () => void
  /**
   * `gotoSec` 每次起一段/续一段 `scrollIntoView` 飞行之前都报个到——App.tsx 那头拿它续一个
   * "手动跳转飞行中"的时间戳(`manualJumpUntilRef`),让吸底/按住旧锚点的 RO/MO 兜底
   * (`settle()`)这几百毫秒整个让路。不这样的话,跳转途中虚拟化窗口换页触发的任意一次
   * DOM 挂载/卸载(不需要真的在流式追加,纯静态会话也会触发)都可能被那段兜底拿着**跳转前**
   * 记下的旧锚点把刚跳好的 scrollTop 拽走——真机 + 探针都复现过,表现正是用户报的
   * 「点▼只往下挪几行、要连点两三次才跳过去」(e2e/labs/_gotosec-anchorfight-nearjump-probe.mjs
   * 实测过一次点击里 scrollTop 被 `applyChatAnchor` 瞬间拽出 15810px)。
   */
  onManualJump: () => void
}) {
  /** 横条此刻指着第几轮(= `.chat__section` 的 data-sec)。null = 还在会话开头,横条不画。 */
  const [idx, setIdx] = useState<number | null>(null)
  const [pop, setPop] = useState<'text' | 'todos' | 'files' | null>(null)
  /**
   * 开着的「这一轮的 diff」弹窗。存的是**打开那一刻**的那对快照,不跟着 idx 走 —— 弹窗开着时
   * 横条底下换了一轮(流式追加把会话往下推)不该把正在看的 diff 换掉。
   */
  const [turnDiff, setTurnDiff] = useState<{ from: string; to: string; skipped: number } | null>(null)
  /** 读 `ChatTimeline` 发布的虚拟滚动快照——见 `useChatVirtualization` 的头注。 */
  const virt = useChatVirtualization(scrollRef)

  useEffect(() => {
    const root = scrollRef.current
    if (!root) return
    return watchPark(root, (line) => {
      // 每个标签都渲染一份 .chat__log(不活跃的 display:none),只认活跃的那份 ——
      // 藏起来的那些 rect 全是 0,混进来二分的单调前提就不成立了。
      const log = root.querySelector<HTMLElement>('.chat__log[data-focus-region="chat"]')
      if (!log) {
        setIdx(null)
        return
      }
      // ⚠️ **本地空间 vs 渲染空间**(2026-09-09,对话双指轻点放大之后):`scrollTop` 是这块
      //    滚动容器的**本地**量,而 `HUD_TOP_QUIET` / `HUD_LEAD` 都是照**屏幕上**量出来的
      //    px(横条画在缩放之外那层 `.chat__bodywrap` 上)。放大态下不折这一下,判据会
      //    偏 50% —— 表现是横条换段换得早/晚半格。缩放为 1 时 z===1,两条式子原样不变。
      //    (下面那条 DOM 二分**不需要**折:`line` 和 rect 都在渲染空间,天然自洽。)
      //    整段坐标系背景在 render-zoom.ts 文件头。
      const z = renderZoomOf(root)
      // 会话开头那一段不画(理由见 HUD_TOP_QUIET)。
      if (root.scrollTop < HUD_TOP_QUIET / z) {
        setIdx(null)
        return
      }
      // 判据就一条:**段首已经从横条底下露出来**(line + HUD_LEAD,见那个常量)。
      // 满足的段取**最后一个** —— 也就是「你正在读的这一轮」。
      //
      // ⚠️ 刻意**不**再要求「段尾还在线下面」(老判据的第二只哨兵)。当年要它是因为
      //    每一段自己判自己,只看段首的话每条旧提问都自称吸附中。全局取最后一个的写法
      //    天然只有一个赢家,第二个条件就多余了 —— 而且有害:段与段之间有 8px 的 gap
      //    (.chat__log 的 gap),要求"跨线"的话滚过每条缝隙横条都会闪一下没。
      //
      // 阶段 3:这条会话如果正在虚拟滚动(见 `chatVirtualSnapshots` 头注),`ChatTimeline`
      // 已经把前缀和发布在那张表里(经 `useChatVirtualization`)—— 优先用它,不再要求每个
      // section 都是真实 DOM 节点。`probe` 换成对文档坐标系(`scrollTop`)而不是视口坐标系
      // (`line`)算,两者数学等价(`line` 本身就是 `root` 在视口里的位置 + `scrollTop`
      // 抵消掉的偏移,详细推导见 `sectionAtOffset` 的调用点这几行差量),但**不需要**任何
      // 一个 section 已经挂载。
      const snap = virt.read()
      if (snap) {
        // ⚠️ 前缀和从**第 0 行**起算,`scrollTop` 从停靠线(滚动区 padding-top)起算 —— 两者之间
        //    隔着 `.chat__log` 自己的 padding-top 之类,以前默认是 0。手账皮给 .chat__log 加了
        //    padding-top 20(给第一条提问的名字腾地方),于是这一支比下面的 DOM 二分早换 20px。
        //    这一截按 log 第一个孩子(前缀和的 0 点:上占位条,或窗口从头开时的第一段)现场量,
        //    不写死任何一套皮的数。判据:e2e/chat-virtualize-turnhud-probe.mjs 的 TH-5。
        const first = log.firstElementChild
        const rowZero = first ? (first.getBoundingClientRect().top - line) / z + root.scrollTop : 0
        setIdx(sectionAtOffset(snap.starts, snap.pre, root.scrollTop + HUD_LEAD / z - rowZero))
        return
      }
      const secs = log.querySelectorAll<HTMLElement>(':scope > .chat__section')
      const probe = line + HUD_LEAD
      let lo = 0
      let hi = secs.length - 1
      let hit = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (secs[mid].getBoundingClientRect().top < probe) {
          hit = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      setIdx(hit < 0 ? null : hit)
    })
  }, [scrollRef, virt])

  // 换了一轮就把浮层收掉 —— 不收的话滚动时浮层里的内容会在手底下自己变。
  useEffect(() => setPop(null), [idx])

  const sec = idx == null ? null : (sections[idx] ?? null)
  const todos = useMemo(() => secTodos(sec), [sec])
  // D 组:这一轮改了哪些文件。纯函数、只吃这一段的 items ⇒ 换一轮才重算,
  // 流式推送时它跟着 sec 的身份变(sections 是上游 useMemo 出来的),不会每帧跑。
  const changes = useMemo(() => turnChanges(sec?.body ?? []), [sec])
  // 「逐块看这一轮的 diff」该比哪两张快照(turn-snap.ts)。终点可能借下一轮的起点,所以要往后找
  // 下一条有提问的段。
  const diffRange = useMemo(() => {
    if (idx == null || !sec?.user) return null
    let next: UserChatItem | undefined
    for (let i = idx + 1; i < sections.length && !next; i++) next = sections[i].user ?? undefined
    return turnDiffRange(sec.user, next, running)
  }, [idx, sec, sections, running])

  const diffModal = turnDiff && (
    <TurnDiffModal
      from={turnDiff.from}
      to={turnDiff.to}
      skipped={turnDiff.skipped}
      projectId={projectId}
      onClose={() => setTurnDiff(null)}
      onOpenFile={onOpenFile}
    />
  )

  // 弹窗不跟横条一起消失:滚回会话开头时横条不画,但正在看的 diff 不该被收掉。
  if (idx == null) return diffModal || null

  // 有提问摘提问;后台回报叫醒的那段照抄铃铛标签(带一枚同色铃铛);都没有才是「没有提问」。
  const { full, wakeTone } = turnHudSummary(sec)
  const summary = hudClip(full, HUD_SUMMARY_MAX) || HUD_NO_QUESTION
  const done = todos.filter((t) => t.status === 'completed').length
  // ⚠️ 别只找 in_progress:一步做完到下一步被标 in_progress 之间有个空档(还有些轮次
  //    压根没人标 in_progress),那会儿这格只剩一个「1/5」、看不出当前在做哪一项 ——
  //    用户 2026-08-21 报的就是这个。退一步取第一条未完成的,横条上永远有当前项。
  const doing =
    todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status !== 'completed')
  const rewindUuid = sec?.user?.rewindUuid
  const question = sec?.user ?? null

  // 跳到「第 target 轮」提问的开头 —— locate() 和上/下一条共用,差别只是 target 传 idx 本身还是 idx ± 1。
  const toSec = (target: number): void => {
    const root = scrollRef.current
    if (root) gotoSec({ root, sections, target, up: target <= idx, virt, onManualJump })
  }
  const locate = (): void => toSec(idx)
  const hasPrev = idx > 0
  const hasNext = idx < sections.length - 1

  return (
    <>
    <div className="turnhud">
      {/* ▲ 上一条提问。和 ⌖ ▼ 是同一枚"跳到某一轮开头"的动作,只是 target 换成 idx-1。
          到头就禁用 —— 横条本来就只在有轮次时画,没有必要用隐藏再多一层判断。 */}
      <button
        type="button"
        className="turnhud__ico"
        aria-label="跳到上一条提问"
        title="跳到上一条提问"
        disabled={!hasPrev}
        onClick={() => toSec(idx - 1)}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 15l6-6 6 6" />
        </svg>
      </button>
      <button
        type="button"
        className="turnhud__ico"
        aria-label="回到这一轮提问的位置"
        title="回到这一轮提问的位置"
        onClick={locate}
      >
        {/* 准星:中心一点 + 四根刻度,在 24 的 viewBox 里上下左右对称,所以在圆钮里正居中。 */}
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
        </svg>
      </button>
      {/* ▼ 下一条提问,同一套长相,箭头反过来。 */}
      <button
        type="button"
        className="turnhud__ico"
        aria-label="跳到下一条提问"
        title="跳到下一条提问"
        disabled={!hasNext}
        onClick={() => toSec(idx + 1)}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      <TurnHudPop
        open={pop === 'text'}
        onToggle={() => setPop((p) => (p === 'text' ? null : 'text'))}
        className="turnhud__sum"
        label={summary}
        icon={wakeTone ? <BellIcon tone={wakeTone} /> : undefined}
        title={full || undefined}
        disabled={!full}
      >
        <p className="turnhud__fulltext">{full}</p>
      </TurnHudPop>
      {rewindUuid && (
        // 横条上这颗 ↩ 和提问气泡角上那颗是**同一个组件、同一套三项 + dry-run**,
        // 只是绑在"横条正指着的这一轮"上。气泡上那颗**没有删** —— 它才是回退到
        // 任意一条旧提问的入口,横条这颗只是当前轮的快捷方式。
        <div className="turnhud__rw">
          <RewindMenu uuid={rewindUuid} onPreview={onPreview} onRestore={onRestore} onFork={onFork} onForkRewind={onForkRewind} />
        </div>
      )}
      {rewindUuid && question && (
        // C1 的 ✎ 在横条上也放一颗 —— 和上面那颗 ↩ 同一个道理:横条指着的就是"你正在读的
        // 这一轮",而想改的十有八九就是它。气泡角上那颗照旧管**任意**一条旧提问。
        // 长相走 `.turnhud__ico`(和左边那颗 ⌖ 同款),不是气泡角标那身 `.rewind__btn`:
        // 在横条上它是一格,不是浮在东西上的角标。
        <button
          type="button"
          className="turnhud__ico"
          aria-label="改写这一轮的提问"
          title="改写这一轮的提问(发出后会分叉对话并回退代码)"
          onClick={() => onEdit(question)}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 20h4L20 8a2.8 2.8 0 0 0-4-4L4 16v4Z" />
            <path d="M14 6l4 4" />
          </svg>
        </button>
      )}
      {changes.total > 0 && (
        // D 组:「这一轮改了什么」的出口。摆在进度环左边 —— 它和进度一样是**读数**
        // (这一轮干出了什么 / 干到哪儿了),而左边那两颗 ↩ ✎ 是**动作**,不该夹在中间。
        //
        // 这一格是**条件渲染**、不像进度那格留位:改过文件的轮次和没改过的轮次差别本来就大
        // (问一句 vs 改一版),横条宽度跟着变是诚实的;而进度那格留位是因为同一条会话里
        // 「用没用 TodoWrite」纯属偶然,一轮一跳纯属噪音。
        <TurnHudPop
          open={pop === 'files'}
          onToggle={() => setPop((p) => (p === 'files' ? null : 'files'))}
          className="turnhud__files"
          count={String(changes.total)}
          // 一个数字也没有(整轮都是 Bash 改的)就不画 `+0 −0` —— 那会被读成"改了个寂寞"。
          label={changes.insertions || changes.deletions ? `+${changes.insertions} −${changes.deletions}` : ''}
          title={`这一轮改了 ${changes.total} 个文件`}
          icon={
            /* ⛁ 一摞:三条横线错落堆着,和「若干个文件」对得上,又不跟工具卡上的文件图标撞。 */
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 7h16M4 12h16M4 17h10" />
            </svg>
          }
        >
          {/* 打开文件之后把浮层收掉 —— 眼睛已经去右边看代码了,留一块浮层盖在会话上没道理
              (它在 pop 内部,useDismiss 的"点外面"管不着它)。 */}
          <TurnFileList
            changes={changes}
            projectDir={projectDir}
            diffRange={diffRange}
            onOpenTurnDiff={(r) => {
              setPop(null)
              setTurnDiff({ from: r.from, to: r.to, skipped: r.skipped })
            }}
            onDragDone={() => setPop(null)}
            onOpenFile={(p) => {
              onOpenFile(p)
              setPop(null)
            }}
            // 先收这块再开那块:两块浮层叠着的话 Esc 一次只退一层,很别扭。
            onOpenAll={() => {
              setPop(null)
              onOpenSessionFiles()
            }}
          />
        </TurnHudPop>
      )}
      {todos.length > 0 && (
        // 和 ⛁ 那格一样是**条件渲染**:这一轮没有步骤清单就整格不画。
        // ⚠️ 曾经是「这条会话别处有清单 ⇒ 给这格留位(`visibility: hidden`)」,理由是
        //    "免得横条右沿一轮一跳"。用户 2026-08-18 明确否掉了:留位换来的是横条右段
        //    **一块什么都没有的空白**(⛁ 也没内容时更明显 —— 药丸右边挂着一截空的),
        //    而横条本来就是宽度随内容变的药丸(摘要那格 `flex: 0 1 auto` 也在变),
        //    右沿跳一下比常年挂一块空白诚实。`.turnhud__prog.is-empty` 那条 CSS 一起删了。
        <TurnHudPop
          open={pop === 'todos'}
          onToggle={() => setPop((p) => (p === 'todos' ? null : 'todos'))}
          className="turnhud__prog"
          // 截断在这儿、不在 CSS 里:ellipsis 只在"格子被压"时才出手,而这格不缩(见
          // HUD_STEP_MAX)。完整那行在 title 和点开的清单里。
          label={hudClip(doing?.activeForm || doing?.content || '', HUD_STEP_MAX) || (done === todos.length ? '全部完成' : '')}
          count={`${done}/${todos.length}`}
          ring={done / todos.length}
          title={doing?.activeForm || doing?.content || '这一轮的步骤清单'}
        >
          <TodoList todos={todos} />
        </TurnHudPop>
      )}
    </div>
    {diffModal}
    </>
  )
})

/**
 * 横条上「点一下摊开」的一格:按钮 + 挂在它下面的浮层。三格(摘要 / 文件 / 进度)共用。
 *
 * ── 浮层为什么走 `AnchoredPopover` 而不是 CSS 自己贴(2026-08-18 修的三条回归)──────
 * 原先是 `.turnhud__slot{position:relative}` + `.turnhud__pop{position:absolute;left:0}`,
 * 也就是"贴自己那一格的左沿往右摊"。用户实测报的是「⛁ 文件变更 / ○ 步骤清单 摊开后被右边
 * 面板挡住,路径右半截看不见」。**三条各自独立的病,少改一条就只好一半**:
 *  ① 原生预览没让位 —— 右侧预览是 WebContentsView,永远画在窗口 HTML 之上(preview.ts
 *     头注),z-index 对它无效。`useDismiss` 的第三个形参 `coversPreview` 这里压根没传,
 *     而这两格是**向下**展开、够得着右侧面板的。这是"完全看不见"的直接原因。
 *  ② z-index 被自己的父层叠上下文困住(macOS 独有)—— `:root[data-platform='darwin']
 *     .turnhud` 带 `backdrop-filter`,那会**建立层叠上下文**,于是 `.turnhud__pop` 的
 *     `--z-anchored`(300)只在 `.turnhud` 内部排序,对外整块由 `.turnhud` 自己的
 *     `z-index: 3` 说话。所以那条 CSS 注释里"压得住正文和横条自己"的意图在 macOS 上没兑现。
 *     解法只有 portal(同 `ui-shared.tsx` 的 `PopoverPortal` 头注,那儿记的是同一个坑第三次)。
 *  ③ 横向压根没有夹取 —— 这三格排在横条**右段**,而摘要那格 `flex: 0 1 auto` 会撑开:
 *     提问一长它们就被推到横条右端,从那儿再往右摊 240–460px 必然出会话区。
 *     `.turnhud` 是 absolute 在没有 overflow 的 `.chat__bodywrap` 上 ⇒ 不是被裁,是整片
 *     压到右边面板的位置上,能不能看见全看谁的层叠上下文赢。
 * `AnchoredPopover` 一次给齐 portal + 按锚点定位 + **clamp 进视口** + mousedown 捕获阶段
 * 关闭 + 进取消链;`usePreviewPopoverWhile` 补上 ①。
 *
 * ⚠️ 隔壁那片 `.rewind__menu`(↩ 那颗)是**同一个 bug 的镜像**,当年用 CSS 算术解掉的
 *    (贴横条左沿往右摊 260px,见 styles.css `.turnhud .rewind__menu` 上方那段)。它没坏,
 *    但那条保证依赖"会话区 > 276px"这个手算的前提。**这次刻意没一起搬** —— 那片菜单带
 *    dry-run 确认页和三项分叉动作,回归面比这三格大得多,该单独一趟。
 *
 * ⚠️ 浮层 clamp 的是**窗口**而不是会话区,所以它仍可能横向盖住右侧面板一角 —— 那是刻意的:
 *    浮层盖在下层面板上是正常的浮层行为(`.runpop` 460px 就是这么盖到预览上的),而这一格
 *    的内容是**路径**,天然需要宽度。夹在会话区内的话分屏时宽度回到 400px 上下,长路径照旧
 *    被 ellipsis 从右边切掉 —— 而那正是这次报的 bug。
 */
function TurnHudPop({
  open,
  onToggle,
  className,
  label,
  count,
  ring,
  icon,
  title,
  disabled,
  children
}: {
  open: boolean
  onToggle: () => void
  className: string
  label: string
  /** 进度那格的 `3/7`;摘要那格没有。 */
  count?: string
  /** 进度环的完成比例(0–1);给了就画环。 */
  ring?: number
  /** D 组那格的 ⛁ 字形。和 `ring` 占同一个位置(一格不会既画环又画图标)。 */
  icon?: ReactNode
  title?: string
  disabled?: boolean
  children: ReactNode
}) {
  // ⚠️ `useDismiss` 去掉了 —— 点外面关闭 / Esc / 取消链这三件事 AnchoredPopover 全包了。
  //    两套都留着的话:点外面会被关两次,而 onToggle 是个 **toggle** ⇒ 关两次等于又开回来;
  //    Esc 也会一记穿两层。
  // ⚠️ `btn` 进 state 而不是只用 ref:首帧 ref.current 还是 null,而 `open` 从 false 翻成
  //    true 那一次不会因为 ref 赋值重渲染 ⇒ 浮层要晚一次交互才出得来。ref 回调 setState
  //    是 tasks.tsx 那两处(jumpBtn/filterBtn)在按钮常驻、天然多渲染几次的情况下白拿的
  //    性质,这一格的按钮虽然也常驻,但别指望它 —— 横条整条会随滚动重挂。
  const [btn, setBtn] = useState<HTMLButtonElement | null>(null)
  return (
    <div className={`turnhud__slot${open ? ' is-open' : ''}`}>
      <button
        ref={setBtn}
        type="button"
        className={className}
        title={title}
        aria-expanded={open}
        disabled={disabled}
        onClick={onToggle}
      >
        {ring !== undefined && <TurnHudRing value={ring} />}
        {icon}
        {count && <span className="turnhud__count">{count}</span>}
        {label && <span className="turnhud__label">{label}</span>}
      </button>
      {open && btn && (
        <TurnHudPopBody anchor={btn} onClose={onToggle}>
          {children}
        </TurnHudPopBody>
      )}
    </div>
  )
}

/**
 * 浮层本体。⚠️ 拆成一个独立组件**只为了** `usePreviewPopoverWhile(true)` —— 挂载即"开着"、
 * 卸载自动把原生预览放回来,不用把 `open` 透进去当依赖(那样 open 翻 false 的那一帧计数会
 * 晚一拍归零,预览会闪一下)。结构照 `run-popover.tsx`,理由也是它头注那一条:让"让位"
 * 没法被忘掉 —— 上面 ① 那条回归就是"记得调"这种约定的必然结局。
 */
function TurnHudPopBody({
  anchor,
  onClose,
  className = 'turnhud__pop',
  align,
  children
}: {
  anchor: HTMLElement
  onClose: () => void
  /** 「本对话文件」那块借这副壳,但类名必须是自己的 —— 探针按 `.turnhud__pop` 找 ⛁ 那块。 */
  className?: string
  align?: 'left' | 'right'
  children: ReactNode
}) {
  usePreviewPopoverWhile(true)
  return (
    <AnchoredPopover anchor={anchor} onClose={onClose} className={className} align={align}>
      {children}
    </AnchoredPopover>
  )
}

/**
 * D 组:⛁ 那格摊开后的文件清单。一行一个文件,点一行就在右侧代码面板里打开它。
 *
 * 一行分四段:**类型图标** · **文件名**(人认的是它)· 暗色的**目录尾巴**(同名文件不少,
 * 只给最后两层就够分辨了,全路径留给 title)· 右侧的 `+x −y`。没有 diff 卡撑着的那几行
 * (Bash 改的)右侧画一个「—」而不是 `+0 −0` —— 前者是"不知道",后者会被读成"改了个寂寞"。
 *
 * 图标走 `useIconTheme()` —— **文件树用的同一套主题**,而不是这儿另画一个字形:
 * 用户在设置里选了 Material,这份清单里的 `.tsx` 就该和文件树里那个 `.tsx` 长得一样,
 * 否则同一个文件在两块面板上是两个图标。
 */
function TurnFileList({
  changes,
  onOpenFile,
  projectDir,
  diffRange,
  onOpenTurnDiff,
  onDragDone,
  onOpenAll
}: {
  changes: TurnChanges
  onOpenFile: (path: string) => void
  /** 这一轮的快照对(turn-snap.ts)。`null` = 没有快照(老会话 / 不是 git)—— 出口不画。 */
  diffRange?: TurnDiffRange | null
  onOpenTurnDiff?: (r: Extract<TurnDiffRange, { ok: true }>) => void
  /** 底部「整个对话的文件 →」。 */
  onOpenAll: () => void
  /** 这一轮所属项目的绝对根 —— 只用来把清单上的路径拼成绝对的好拖出去。'' = 拖不动。 */
  projectDir: string
  /** 拖完(不管落没落到地方)把浮层收掉 —— 同「打开文件之后收掉」。 */
  onDragDone: () => void
}) {
  const rest = changes.total - changes.files.length
  // Provider 在 App 根(`IconThemeContext.Provider`),横条虽然画在时间线外面那层壳上,
  // 也还在它的子树里 —— 和 `ChatProjectDir` 那个不一样(那个挂在 ChatTimeline 上,
  // 所以 projectDir 只能走显式 prop)。
  const iconTheme = useIconTheme()
  return (
    <div className="turnfiles">
      {changes.files.map((f) => (
        <button
          key={f.path}
          type="button"
          className="turnfiles__row"
          title={f.path}
          onClick={() => onOpenFile(f.path)}
          // 一行既能点(去右边看它)也能拖(把它塞进下一句话)。
          draggable
          onDragStart={(e) => {
            if (!startFileDrag(e.dataTransfer, [absFilePath(f.path, projectDir)])) e.preventDefault()
          }}
          // 落点(输入框)在浮层**外面**,而 useDismiss 只认点击 —— 不自己收的话,拖完
          // 这块浮层还盖在会话上。dragend 在源上一定会来(落没落成都来)。
          onDragEnd={onDragDone}
        >
          <span className="turnfiles__ico" aria-hidden="true">
            {iconTheme.file(baseName(f.path))}
          </span>
          <span className="turnfiles__name">{baseName(f.path)}</span>
          <span className="turnfiles__dir">{shortRelPath(dirName(f.path))}</span>
          {f.created && <span className="turnfiles__new">新</span>}
          {f.carded ? (
            <span className="turnfiles__stat">
              <b className="is-add">+{f.insertions}</b>
              <b className="is-del">−{f.deletions}</b>
            </span>
          ) : (
            <span className="turnfiles__stat is-unknown" title="这一轮没有它的 diff 卡(多半是命令行改的),数不出行数">
              —
            </span>
          )}
        </button>
      ))}
      {rest > 0 && (
        // 名单被 CHECKPOINT_FILES_CAP 截过,或者是 2026-08-18 之前存下来的老会话(压根没存名单)。
        <p className="turnfiles__more">还有 {rest} 个文件没列出来</p>
      )}
      {/* 出口:看完这一轮,下一步常常是看整段 —— 开的是右下角那颗钮的浮层(SessionFilesButton),
          不是 ⌥M f r 的 helm:这儿是鼠标点进来的,接着用鼠标那套。
          不加计数:整段的口径(新建/改过/读过)和这块清单(只算改过)不同,数字摆一起会被读岔。 */}
      {/* 「逐块看」排在「整个会话」前面:它还在说这一轮,而那条已经跳出这一轮了。比不了的时候
          不藏 —— 把原因原样摆在出口的位置上(还在跑 / 快照没拍成 / 被回收了),免得人以为功能没了。 */}
      {diffRange?.ok && onOpenTurnDiff && (
        <button type="button" className="turnfiles__all" onClick={() => onOpenTurnDiff(diffRange)}>
          逐块看这一轮的 diff →
        </button>
      )}
      {diffRange && !diffRange.ok && <p className="turnfiles__all is-off">逐块看 diff:{diffRange.why}</p>}
      <button type="button" className={`turnfiles__all${diffRange ? ' is-follow' : ''}`} onClick={onOpenAll}>
        整个对话的文件 →
      </button>
    </div>
  )
}

const SESSION_TIERS: ReadonlyArray<[TouchTier, string]> = [
  ['created', '新建'],
  ['edited', '改过'],
  ['read', '读过']
]

/**
 * 会话区右下角「本对话文件」那颗钮 + 点开的浮层。
 *
 * ⚠️ **鼠标点开的是贴着钮的浮层,不是 helm**(2026-11-01 用户拍板:「这明显是两套交互语言」)。
 *    helm 和 which-key 是键盘那套 —— 从底部升起、打字筛、⌃N/⌃P 走行、Esc 退;从角落里一颗
 *    鼠标钮点出一块底部 minibuffer,手得从鼠标挪回键盘,视线得从右下角跳到屏幕底边。
 *    键盘那条(⌥M f r)**照旧开 helm** —— 数据同源(touchedFiles),只是两种语言各画各的。
 *    ⛁ 浮层底部那句「整个对话的文件 →」也走这块(经 `openRef`),理由相同。
 *
 * 形制照 ⛁ 那块文件清单(TurnFileList):同样是「贴着一颗小按钮展开的一列可点的行」,
 * 行的四段、图标主题、可拖进输入框都一样;区别只是分三档、右端写「第 N 轮」而不是 `+x −y`
 * (读过的文件没有行数可言;轮次为什么不写成「x 分钟前」见 App.tsx 的 openSessionFiles)。
 *
 * 不截断:「读过」那档可能几十行,浮层 `max-height: 50vh` 自己滚 —— 滚动条看得见,
 * 截掉一半而不说才会被误读成"就这么些"。真要在几十个里找一个,那正是 ⌥M f r 打字筛的用处。
 */
export const SessionFilesButton = memo(function SessionFilesButton({
  files,
  projectDir,
  projectId,
  title,
  onOpenFile,
  openRef
}: {
  files: TouchedFiles
  /** 活跃那条会话所属项目的绝对根 —— 目录尾巴按它去掉前缀,拖出去时拼绝对路径。 */
  projectDir: string
  /** 悬停预览读文件用(远程项目要靠它找到那台引擎)。 */
  projectId: string
  title: string
  onOpenFile: (path: string) => void
  /** 给 ⛁ 出口用的「从外面打开我」。卸载时还原成空操作。 */
  openRef: { current: () => void }
}) {
  const [open, setOpen] = useState(false)
  // 同 TurnHudPop:锚点进 state,首帧 ref 还是 null 时浮层要晚一次交互才出得来。
  const [btn, setBtn] = useState<HTMLButtonElement | null>(null)
  const close = useCallback(() => setOpen(false), [])
  useLayoutEffect(() => {
    openRef.current = () => setOpen(true)
    return () => {
      openRef.current = () => {}
    }
  }, [openRef])
  return (
    <>
      <button
        ref={setBtn}
        className={`sessfiles${open ? ' is-open' : ''}`}
        type="button"
        // 开着的时候不挂 title:系统提示框会叠在浮层上,内容还是浮层里已经写清的那三个数。
        title={open ? undefined : title}
        aria-label="本对话文件"
        aria-expanded={open}
        // 点外面关是 AnchoredPopover 的事;点钮本身它不管(锚点在豁免名单里),所以这里 toggle。
        onClick={() => setOpen((v) => !v)}
      >
        <SessionFilesIcon />
      </button>
      {open && btn && (
        <TurnHudPopBody anchor={btn} onClose={close} className="sessfiles__pop" align="right">
          <SessionFilesList files={files} projectDir={projectDir} projectId={projectId} onOpenFile={onOpenFile} onDone={close} />
        </TurnHudPopBody>
      )}
    </>
  )
})

/**
 * 浮层里那份三档清单。单拆一个组件是为了让悬停预览(useFilePeek)**挂在浮层里面**:浮层一关
 * 它整个卸载,计时器、读盘缓存一起清掉 —— 下次打开读到的是盘上的新内容。
 */
function SessionFilesList({
  files,
  projectDir,
  projectId,
  onOpenFile,
  onDone
}: {
  files: TouchedFiles
  projectDir: string
  projectId: string
  onOpenFile: (path: string) => void
  onDone: () => void
}) {
  const iconTheme = useIconTheme()
  const peek = useFilePeek(projectId)
  // 项目内的显示成相对路径(同工具卡点开那条的 toProjectRel);项目外的保持绝对。
  const root = projectDir.replace(/\/+$/, '')
  const rel = (p: string): string => (root && p.startsWith(root + '/') ? p.slice(root.length + 1) : p)
  return (
    // 光标离开整份清单才收卡 —— 行与行之间那 2px 缝、档名那一行都还算"在清单里",
    // 不然从一行滑到下一行中途会闪一下。
    <div className="turnfiles" onPointerLeave={peek.hide}>
      {SESSION_TIERS.map(([tier, name]) =>
        files[tier].length === 0 ? null : (
          <div className="sessfiles__tier" key={tier}>
            <div className="sessfiles__head">
              {name}
              <span className="sessfiles__n">{files[tier].length}</span>
            </div>
            {files[tier].map((f) => {
              const r = rel(f.path)
              return (
                <button
                  key={f.path}
                  type="button"
                  className="turnfiles__row"
                  // 不挂 title 了:悬停预览卡的卡头就是完整路径,系统提示框再叠一层是重复,还会压在卡上。
                  {...peek.bind(f.path, r)}
                  onClick={() => {
                    onOpenFile(f.path)
                    onDone()
                  }}
                  draggable
                  onDragStart={(e) => {
                    peek.hide()
                    if (!startFileDrag(e.dataTransfer, [absFilePath(f.path, projectDir)])) e.preventDefault()
                  }}
                  onDragEnd={onDone}
                >
                  <span className="turnfiles__ico" aria-hidden="true">
                    {iconTheme.file(baseName(r))}
                  </span>
                  <span className="turnfiles__name">{baseName(r)}</span>
                  <span className="turnfiles__dir">{shortRelPath(dirName(r))}</span>
                  {f.turn > 0 && <span className="sessfiles__turn">第 {f.turn} 轮</span>}
                </button>
              )
            })}
          </div>
        )
      )}
      {peek.card}
    </div>
  )
}

/** 「本对话文件」:一页纸 + 右上折角 + 两条字行。刻意和 ⛁(三条错落横线 =「这一轮」)不同形。 */
function SessionFilesIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z" />
      <path d="M14 3v5h5" />
      <path d="M9 13h6M9 17h4" />
    </svg>
  )
}

/** 进度环。r=7 ⇒ 周长 2πr ≈ 43.98,拿它当 dasharray 的总长。 */
function TurnHudRing({ value }: { value: number }) {
  const C = 43.98
  return (
    <svg className="turnhud__ring" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth={2} opacity={0.22} />
      <circle
        cx="9"
        cy="9"
        r="7"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray={`${(C * Math.max(0, Math.min(1, value))).toFixed(2)} ${C}`}
        transform="rotate(-90 9 9)"
      />
    </svg>
  )
}

// UserTurnBubble/CountUpTokens/ChatBubble 一族搬进来了(P3-2 第 5 刀)——连同它俩渲染
// markdown 用到的 MD_REHYPE/mdRemark/MD_COMPONENTS(原来在文件靠前一段,只服务 ChatBubble
// 里的三处 <ReactMarkdown>)和 CodeBlock(MD_COMPONENTS.pre 用的代码块外壳,原来隔着几千行
// 单独定义在别处)一起搬——三者除了这里全仓没有别的调用点,搬完之后 App.tsx 里
// ReactMarkdown/remarkGfm/remarkFixAutolinkTrail/ComponentPropsWithoutRef 这几个 import 都
// 变成完全不用了,顺手从 App.tsx 清掉(不是"导出后没删",是确认过真的没别处用)。
// 导出 UserTurnBubble/ChatBubble(ChatTimeline 的时间线渲染还要挂它俩,ChatTimeline 本身是
// 最后一刀 F,没跟着搬);CountUpTokens/MD_REHYPE/mdRemark/MD_COMPONENTS/CodeBlock 只在
// 这一簇内部用,不导出。

// NOTE: there is deliberately no `a` override here. Link clicks are handled app-wide by
// the capture-phase delegate in link-open.tsx (<LinkLayer/>) — a per-surface override
// covers only the surface that remembers to add it, which is exactly how the 秘书抽屉 /
// Plan tab / md 预览 links ended up doing nothing at all.
/** 模块级常量:每次渲染新建数组会让时间线里那一堆 memo 全部失效(见 MD_COMPONENTS 同理)。 */
// rehypeSanitizedRaw 排前面:原始 HTML 先拼回真标签并过 DOMPurify(和秘书 / 方案 tab 同一道),
// 文件名标记再在干净的树上打 —— 反过来的话 `<code>` 里的路径就还是 raw 字符串,标不上。
const MD_REHYPE = [rehypeSanitizedRaw, rehypeFileMentions]
// remarkFixAutolinkTrail 必须排在 remarkGfm **之后**——它补的就是 remarkGfm 产出的字面
// 自动链接吞尾巴那个洞(见该文件文件头),排前面的话这时候链接节点还没生出来。
// singleTilde:false —— 删除线只认 `~~x~~`,单个 `~` 是范围(`69~98 → 1649~1678`),
// remark-gfm 默认会把一对单 `~` 也当删除线。两个 cjk-friendly 插件让 `**…。**只做` 这种
// 中文里收不了尾的加粗/删除线能收尾 —— 删除线那个必须再传一遍 singleTilde:false,
// 原因和插件顺序都见 shared/markdown.ts 的 buildProcessor,两处要保持一致。
// 清单本身住在 md-chat-remark.ts:swoop 要按同一棵 mdast 切「看得见的字」(md-visible.ts),
// 两边插件一分叉,搜索列出来的行就和屏幕上的对不上。
// 按文字选清单(2026-12-17):开头是像样的 front matter 才换带 remark-frontmatter 的那份,否则就是
// CHAT_REMARK_PLUGINS 本身。两份都是模块级常量,引用照样稳定。闸和理由见 md-chat-remark.ts。
const mdRemark = (md: string): Options['remarkPlugins'] => chatRemarkPlugins(md)

const MD_COMPONENTS: Components = {
  // C3: code blocks get a hover copy button.
  pre({ children }: ComponentPropsWithoutRef<'pre'>) {
    return <CodeBlock>{children}</CodeBlock>
  },
  /**
   * 正文里形如文件路径的 inline code → 可点击,落到编辑器。
   *
   * 标记是 rehypeFileMentions 在 hast 层打的(那儿才分得开 inline 和代码块,见
   * file-mentions.ts 文件头)。这里只看有没有 `data-file-path`:没有就原样是 code,
   * 所以代码块和普通 inline code 一个都没被影响。
   */
  code({ children, ...props }: ComponentPropsWithoutRef<'code'>) {
    // 行内公式 `\(…\)` / 一行里的 `$$…$$`(shared/md-math.ts)。块级的走 pre → CodeBlock。
    if (/(^|\s)math-inline(\s|$)/.test(props.className ?? '')) {
      const tex = Children.toArray(children).filter((c) => typeof c === 'string').join('')
      return <MathTex src={tex} display={false} fallback={<code {...props}>{children}</code>} />
    }
    const data = props as Record<string, unknown>
    const path = data['data-file-path']
    // 项目相对的目录(`e2e/labs/`):点了在文件树里定位。不给拖 —— 拖拽的载荷是文件。
    const dirPath = data['data-dir-path']
    if (typeof dirPath === 'string' && dirPath) {
      return (
        <button
          type="button"
          className="filemention"
          data-link={`${dirPath}/`}
          title={`在文件树中定位 ${dirPath}/`}
          onClick={() => openDirMention(dirPath)}
        >
          {children}
        </button>
      )
    }
    if (typeof path !== 'string' || !path) return <code {...props}>{children}</code>
    const line = Number(data['data-file-line']) || undefined
    const endLine = Number(data['data-file-end-line']) || undefined
    // `:37,88` 这种逗号写法 —— 好几行都要高亮,不是一段连续区间(见 shared/file-mention)。
    const linesRaw = data['data-file-lines']
    const lines =
      typeof linesRaw === 'string' && linesRaw
        ? linesRaw.split(',').map(Number).filter((n) => Number.isFinite(n))
        : undefined
    // `brief-{now,A,B}.png` 这种一个名字指着好几个文件的写法,点下去是**摊开搜索**让人挑
    // (见 file-mentions.ts 的 ⓪)。提示语必须跟着说实话 —— 写"在编辑器中打开"而实际弹出
    // 一个 ⌘P,人会以为点错了。
    const pattern = isPatternMention(path)
    const lineHint = lines ? `:${lines.join(',')}` : line ? `:${line}` : ''
    // 裸名所属的上下文目录(上一行报过的那个,见 file-mentions.ts「裸名所属的目录」)。
    // 提示语和拖拽都按 `目录/裸名` 说 —— 那才是她指的那个文件;点击时还会先核一次存在性。
    const dirRaw = data['data-file-dir']
    const dir = typeof dirRaw === 'string' && dirRaw ? dirRaw : undefined
    // 项目相对的上下文目录(`src/` 这种)是很弱的猜测 —— 正文里顺口提一句 `src/` 很常见,
    // 提示语不照它说,免得写着「打开 src/App.tsx」实际开的是 src/renderer/src/App.tsx。
    const shown = dir && !isProjectDir(dir) ? joinMentionDir(dir, path) : path
    return (
      <button
        type="button"
        className="filemention"
        data-link={fileMentionText(shown, line, endLine, lines)}
        title={pattern ? `在项目里查找 ${path}` : `在编辑器中打开 ${shown}${lineHint}(也可以拖进输入框)`}
        onClick={() => openFileMention(path, line, endLine, lines, dir)}
        // 正文里的名字也拖得动 —— 她提到哪个文件,直接把那个名字拖进输入框让她下一轮读它。
        // 花括号/星号那种一个名字指着好几个文件的写法不给拖:拖拽的载荷是**一条具体路径**,
        // 而它本来就没有唯一解(点它是摊开搜索让人挑)。
        draggable={!pattern}
        onDragStart={(e) => {
          // `~/` 开头的目录在渲染层展不开(要一次 IPC 问 home),那种还按老办法拼项目根。
          const abs = dir?.startsWith('/') ? shown : absFilePath(path, fileMentionRoot())
          if (!startFileDrag(e.dataTransfer, [abs])) e.preventDefault()
        }}
      >
        {children}
      </button>
    )
  }
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null)
  // 裸 `<pre>`,给 MermaidFigure/SvgbobFigure 画不出来时的 fallback 用——那两处外面已经套了
  // 一层带自己 CopyButton 的 `.codeblock--mermaid` 外壳(见下面),这儿不能再套一层
  // `.codeblock` + 第二颗 CopyButton,不然右上角会叠出两颗复制键,点哪颗拿到的都是同一份
  // 源码(2026-10-14 用户报的那个)。`.codeblock` 本身只给 `.codeblock__copy` 提供
  // `position: relative` 的定位基准,没有别的视觉样式,所以外层那个 div 已经够用,这儿
  // 删掉这层包装不会丢任何外观。
  const bare = <pre ref={ref}>{children}</pre>
  // 语法高亮(code-highlight-view.tsx)。只换 `plain` 那一支:`bare` 是 mermaid/svgbob 画不出来时的
  // 退路,那两种语言本来就不着色。CopyButton 读的是 innerText,着色只拆 span 不改字,复制照旧。
  const streaming = useContext(MdStreaming)
  const fenced = fencedCodeOf(children)
  const shown = fenced ? (
    <pre ref={ref}>
      <HighlightedCode code={fenced} streaming={streaming} fallback={children} />
    </pre>
  ) : (
    bare
  )
  const plain = (
    <div className="codeblock">
      <CopyButton className="codeblock__copy" getText={() => ref.current?.innerText ?? ''} />
      {shown}
    </div>
  )
  // ```mermaid 画成图。复制按钮**照挂**(挂在图上,copy 的是源码)—— 她画的图常常是要贴进
  // 文档里的,只能看不能拿是半个功能。画不出来时 MermaidFigure 退回 bare 的 `<pre>`,**并在
  // 上面挂一行红字说为什么**(仅限这段话已经封口;流式中途每个 token 都会经过一次残缺语法,
  // 那时不吭声——判据是 `MdStreaming`,见它和 MermaidFigure 的注释)。
  const mmd = mermaidSourceOf(children)
  if (mmd)
    return (
      <div className="codeblock codeblock--mermaid">
        <CopyButton className="codeblock__copy" getText={() => mmd} />
        <MermaidFigure src={mmd} fallback={bare} />
      </div>
    )
  // `$$` 公式块 / ```math:排成式子(math-view.tsx)。复制键照挂,拿到的是 TeX 源码 —— 和图一样,
  // 她写的公式常常是要贴进别处的。外壳同 mermaid(这一格是图不是代码:去底色去内边距)。
  const tex = mathSourceOf(children)
  if (tex)
    return (
      <div className="codeblock codeblock--mermaid">
        <CopyButton className="codeblock__copy" getText={() => tex} />
        <MathTex src={tex} display fallback={bare} />
      </div>
    )
  // ```svgbob 同理。复用 `codeblock--mermaid` 那身「这格是图不是代码」的壳(去底色去内边距),
  // 两者对外壳的要求一字不差,再开一个类只会让 styles.css 里多一条要同步的规则。
  const bob = svgbobSourceOf(children)
  if (bob)
    return (
      <div className="codeblock codeblock--mermaid">
        <CopyButton className="codeblock__copy" getText={() => bob.src} />
        <SvgbobFigure src={bob.src} declared={bob.declared} fallback={bare} />
      </div>
    )
  // ```dot / ```graphviz / ```vega-lite / ```vega / ```d2(diagram-figure.tsx)。外壳、复制键同上。
  const dg = diagramSourceOf(children)
  if (dg)
    return (
      <div className="codeblock codeblock--mermaid">
        <CopyButton className="codeblock__copy" getText={() => dg.src} />
        <DiagramFigure kind={dg.kind} src={dg.src} fallback={bare} />
      </div>
    )
  // ```ansi:终端输出按转义上色(ansi.ts)。块本身照旧是这支皮的代码块,只给字上色;复制拿到的是
  // **去掉转义**的文字 —— 贴到别处要的是那几行输出,不是 `\e[31m`。
  const ansi = fencedSourceOf(children, ['ansi'])
  if (ansi)
    return (
      <div className="codeblock">
        <CopyButton className="codeblock__copy" getText={() => stripAnsi(ansi)} />
        <pre className="ansi-block">
          <code dangerouslySetInnerHTML={{ __html: ansiToHtml(ansi) }} />
        </pre>
      </div>
    )
  return plain
}

/**
 * 一轮开头的那条提问。
 *
 * ⚠️ 2026-08-18(A 组)起它**不再吸顶** —— 原来叫 StickyUserBubble,`position: sticky`
 *    钉在滚动区上沿,左上角还挂一枚"回到原位"的准星徽标(`.locate`),显隐由每一段
 *    自己拿两只 1px 哨兵去判。那套整个删了(哨兵、`watchPark` 订阅、`is-pinned` 光环、
 *    准星徽标),因为「你在哪一轮 + 回到那一轮」现在由会话区顶上那根常驻的 `<TurnHud>`
 *    统一承担,而且它全局只判**一次**,不会再出现段与段抢徽标那三个老 bug。
 *    留下来的只有本来就跟吸顶无关的两件事:超长提问裁到 ~3 行(`.msg__clip` + 显示更多)、
 *    右上角的 ↩ 回退/分叉菜单(它是回退到**任意**一条旧提问的唯一入口,横条那颗只管当前轮)。
 */
export const UserTurnBubble = memo(function UserTurnBubble({
  item,
  onImageClick,
  onRestore,
  onPreview,
  onFork,
  onForkRewind,
  onEdit,
  editing = false,
  afterQ = false,
  measureRef
}: {
  item: UserChatItem
  onImageClick?: (img: ImageInput) => void
  /** C1:把这条提问的原文填回输入框改写(发出去 = 分叉 + 回退 + 重问,见 resendEdited)。 */
  onEdit?: (item: UserChatItem) => void
  /** C1:这条正在被改写 —— 高亮它,并且把 ✎ 常驻(hover 才现身的话人会以为自己点丢了)。 */
  editing?: boolean
  /** 上一轮只有提问、一块回答都没有(连发两问):手账皮把这一条的头像和名字收掉,
   *  当成同一个人接着说 —— 同 Selena 一轮里第二块起不再挂头像。按数据判,理由同 data-turn-first。 */
  afterQ?: boolean
  /** S6: roll files back to the state before this message (rewindFiles by rewindUuid). */
  onRestore?: (uuid: string) => void
  /** S6: dry-run the rewind to preview the file/line changes before confirming. */
  onPreview?: (uuid: string) => Promise<import('../../shared/agent').RewindPreview>
  /** S6: fork the conversation into a new branch tab, starting at this message. */
  onFork?: (uuid: string) => void
  /** S6: fork the conversation AND roll the shared project files back to this point. */
  onForkRewind?: (uuid: string) => void
  /** 聊天虚拟滚动(阶段2)用来量这一行真实高度的 ref——挂在根节点(`.msg--user`本身)上,
   *  不是内层裁剪层 `bubbleRef` 那个,两者各管各的元素,互不冲突。非虚拟化路径不传。 */
  measureRef?: (el: HTMLDivElement | null) => void
}) {
  const bubbleRef = useRef<HTMLDivElement>(null)
  const [floor, setFloor] = useState(0)
  const [overflowing, setOverflowing] = useState(false)
  const [expanded, setExpanded] = useState(false)

  useLayoutEffect(() => {
    const bubble = bubbleRef.current
    if (!bubble) return
    const hasImage = (item.imageData?.length ?? 0) > 0 || !!item.images
    const cs = getComputedStyle(bubble)
    const fs = parseFloat(cs.fontSize) || 13
    // lineHeight is usually px, but can come back "normal"/unitless — fall back to the
    // CSS 1.55 ratio so the preview stays ~3 readable lines either way.
    const lhRaw = parseFloat(cs.lineHeight)
    const lh = lhRaw && lhRaw >= fs ? lhRaw : fs * 1.55
    // .msg__clip has no padding of its own (it sits inside the bubble's), so 3 lines is the floor.
    const f = Math.round(lh * 3)
    setFloor(f)
    // scrollHeight is the full content height regardless of the max-height clip, so this
    // reads the same collapsed or expanded and can't feed back through the observer.
    const measure = (): void => {
      setOverflowing(!hasImage && bubble.scrollHeight > f + 4)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(bubble)
    return () => ro.disconnect()
  }, [item.text])

  const clipped = overflowing && !expanded
  return (
    // `chat__row`:**一格**(2026-08-12 起单位是气泡,不是一整轮)。提问气泡自己就是一格。
    // `data-row`:点光标的**逻辑地址**(renderer/point.ts)—— 一定要是 React 的 item id
    // 而不是下标:她流式回答时时间线一直在长,下标会漂,而漂掉的表现是光标"自己跳走了"。
    // `tabIndex={-1}`:⌥M j c 跳进来时的落点,以及键盘导航的兜底。
    <div
      ref={measureRef}
      className={`msg msg--user chat__row${clipped ? ' msg--user--clipped' : ''}${editing ? ' is-editing' : ''}`}
      data-row={item.id}
      data-after-q={afterQ ? '' : undefined}
      tabIndex={-1}
    >
      {/* Only the question text clips (to ~3 lines). The clip lives on this inner wrapper —
          NOT the bubble — so the corner rewind badge (which bleeds outside the bubble) and
          its dropdown menu are never cut off. */}
      <div ref={bubbleRef} className="msg__clip" style={clipped ? { maxHeight: `${floor}px` } : undefined}>
        <UserBubbleBody item={item} onImageClick={onImageClick} />
      </div>
      {/* 发出的时刻。绝对定位(不占流、不改这一行量出来的高度):默认皮贴在气泡左下外侧,
          手账皮挪到气泡上方和名字并成「09:15 · <名字>」。放在 .msg__clip 外面,三行截断裁不到它。 */}
      {item.at != null && (
        <span className="msg__time" title={new Date(item.at).toLocaleString()}>
          {fmtClock(item.at, Date.now())}
        </span>
      )}
      {overflowing && (
        <button type="button" className="msg__more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起' : '显示更多'}
        </button>
      )}
      {/* C1 的 ✎ —— 挨着 ↩ 那颗角标的左边。两颗共用 `.rewind__btn` 的长相是刻意的:
          它们是同一类东西(都作用在"这条提问这个时间点"上),长得不一样反而要人多学一遍。
          门槛和 ↩ 一样是 `rewindUuid`:改写发出去要 fork + rewind,没有它两件都做不了。 */}
      {item.rewindUuid && onEdit && (
        <button
          type="button"
          className="qedit rewind__btn"
          aria-label="改写这条提问"
          title="改写这条提问(发出后会分叉对话并回退代码)"
          onClick={() => onEdit(item)}
        >
          {/* ✎ pencil。同 .rewind__btn 的 13px 视口,笔尖朝左下,和 ↩ 的重量对得上。 */}
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 20h4L20 8a2.8 2.8 0 0 0-4-4L4 16v4Z" />
            <path d="M14 6l4 4" />
          </svg>
        </button>
      )}
      {item.rewindUuid && onRestore && onPreview && onFork && onForkRewind && (
        <RewindMenu
          uuid={item.rewindUuid}
          onPreview={onPreview}
          onRestore={onRestore}
          onFork={onFork}
          onForkRewind={onForkRewind}
        />
      )}
    </div>
  )
})

/** How often the live thinking-token number is allowed to change (ms). Deliberately
 *  slow — an animation-frame ticker (16ms) reads as flicker, not as progress. */
const TOKEN_TICK_STEP = 600
/** Time to ease from the previous reading to a freshly sampled one (ms). Slightly
 *  longer than the SDK's ~1.5s sample gap, so the climb stays smooth end to end. */
const TOKEN_TICK_DURATION = 2000

/**
 * VS Code-style live token ticker for the「思考中…」node. The SDK only pushes a new
 * thinking-token estimate ~every 1.5s, in ~50-token jumps, so the raw number lurches.
 * We ease the shown value from its previous reading toward each new `value`, but commit
 * it only on the slow `TOKEN_TICK_STEP` cadence — the number drifts up calmly (~1-2
 * changes a second) instead of churning every frame. When sampling stops (node sealed)
 * it just settles on `value`.
 */
function CountUpTokens({ value }: { value: number }) {
  const [shown, setShown] = useState(value)
  const shownRef = useRef(value)
  shownRef.current = shown
  const timerRef = useRef<number | null>(null)
  useEffect(() => {
    const from = shownRef.current
    if (from === value) return
    const start = performance.now()
    const stop = (): void => {
      if (timerRef.current != null) clearInterval(timerRef.current)
      timerRef.current = null
    }
    const tick = (): void => {
      const t = Math.min(1, (performance.now() - start) / TOKEN_TICK_DURATION)
      const eased = 1 - Math.pow(1 - t, 2) // ease-out: quick catch-up, gentle settle
      setShown(Math.round(from + (value - from) * eased)) // t===1 lands exactly on `value`
      if (t >= 1) stop()
    }
    // setInterval (not a leading edge): the first change is one step away, so a fresh
    // sample never snaps the number the instant it arrives.
    timerRef.current = window.setInterval(tick, TOKEN_TICK_STEP)
    return stop
    // shownRef (not shown) on purpose — we read the live displayed value without re-running.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])
  return (
    <span className="msg__thinking-tokens">
      <span aria-hidden="true">·</span>
      <IconTokens />
      {formatTokens(shown)}
    </span>
  )
}

export const ChatBubble = memo(function ChatBubble({
  item,
  onRestore,
  onImageClick,
  onOpenFile,
  onOpenDetail,
  onOpenPlan,
  onOpenVerify
}: {
  item: ChatItem
  onRestore?: (uuid: string) => void
  onImageClick?: (img: ImageInput) => void
  /** 「在编辑器打开」on file-change cards. */
  onOpenFile?: (path: string, startLine?: number, endLine?: number) => void
  /** 「查看全部」on clipped tool cards → open the scrollable detail modal (id + body). */
  onOpenDetail?: (toolUseId: string, variant: 'diff' | 'io') => void
  /** 「在验证文件里打开」on run_on_host cards → 左列切到验证档(见 App 的 openVerifyFor)。 */
  onOpenVerify?: (dir?: string, file?: string) => void
  /** 「查看方案」on the ExitPlanMode row → re-open the plan doc on the right. */
  onOpenPlan?: () => void
}) {
  switch (item.kind) {
    case 'user':
      return (
        <div className="msg msg--user">
          <UserBubbleBody item={item} onImageClick={onImageClick} />
        </div>
      )
    case 'bgnote':
      return <BgNoteChip place={item.place} notes={item.notes} at={item.at} />
    case 'thinking': {
      // Label: live「思考中…」→ sealed「思考了 Ns」(VS Code's "Thought for Ns").
      const label = item.streaming ? '思考中…' : item.seconds ? `思考了 ${item.seconds} 秒` : 'AI 的思考'
      // The CLI hides the thinking prose, so a thinking block has no body → render a plain,
      // non-expandable timeline node. While thinking, the live token estimate ticks beside
      // it; once sealed we show duration alone (matches VS Code). Only past transcripts that
      // actually carry thinking text fall through to the expandable <details> below.
      if (!item.text.trim()) {
        return (
          <div className="msg msg--thinking msg__thinking-line">
            {label}
            {item.streaming && item.tokens ? <CountUpTokens value={item.tokens} /> : null}
          </div>
        )
      }
      return (
        <details className="msg msg--thinking">
          <summary className="msg__thinking-summary">
            {label}
            {item.tokens ? (
              <span className="msg__thinking-tokens">
                <span aria-hidden="true">·</span>
                <IconTokens />
                {formatTokens(item.tokens)}
              </span>
            ) : null}
          </summary>
          <div className="md msg__thinking-body">
            {/* 这段还在长的时候,里面画不出来的图不许报错 —— 整段账在 `MdStreaming`。 */}
            <MdStreaming.Provider value={!!item.streaming}>
              <ReactMarkdown remarkPlugins={mdRemark(item.text)} rehypePlugins={MD_REHYPE} components={MD_COMPONENTS}>
                {item.text}
              </ReactMarkdown>
            </MdStreaming.Provider>
          </div>
        </details>
      )
    }
    case 'assistant':
      return (
        <div className={`msg msg--assistant md${item.streaming ? ' is-streaming' : ''}`}>
          {/* 同上:`MdStreaming` 决定这一段里的 mermaid/svgbob 画砸了吭不吭声。 */}
          <MdStreaming.Provider value={!!item.streaming}>
            <ReactMarkdown remarkPlugins={mdRemark(item.text)} rehypePlugins={MD_REHYPE} components={MD_COMPONENTS}>
              {item.text}
            </ReactMarkdown>
          </MdStreaming.Provider>
          {/* 这段话只有屏幕上有(见 chat-types 上 `orphaned` 那段)。不说的话用户会按错误的
              前提往下问 —— 以为她记得刚才那段,于是只说"就按你上面说的第二条来"。 */}
          {item.orphaned && <div className="msg__orphan">这段只有你看得见 —— 没进上下文,她不知道自己说过</div>}
          {copyable(item) && <CopyButton className="msg__copy" getText={() => item.text} />}
        </div>
      )
    case 'tool':
      return (
        <ToolItem
          item={item}
          onOpenFile={onOpenFile}
          onOpenDetail={onOpenDetail}
          onOpenPlan={onOpenPlan}
          onOpenVerify={onOpenVerify}
        />
      )
    case 'todos':
      return (
        <div className="todoblock">
          <div className="todoblock__title">更新步骤清单</div>
          <TodoList todos={item.todos} />
        </div>
      )
    case 'subtasks':
      return (
        <div className="todoblock">
          <div className="todoblock__title">子代理进度</div>
          <SubtaskList tasks={item.tasks} />
        </div>
      )
    case 'notice': {
      // ── `guard`:发生在这台机器上的、有权限含义的事 ────────────────────────────
      // 它和别的通知不是同一种话,所以不共用气泡:一句人话在顶条,`meta` 那几个字段(命令 /
      // cwd / 理由)走等宽单独一块 —— 挤在一段小灰字里那几样根本读不了,而它们正是事后唯一
      // 能回答"她刚在我机器上做了什么"的东西。
      //
      // ⚠️ 形状**只由 `noticeKind` 决定,不由 `level` 决定**:同步失败是 guard+error,
      //    仍然是这张卡,只是描边变红(`is-err`)。两个轴的分工见 agent-events.ts 上那段。
      if (item.noticeKind === 'guard') {
        return (
          <div className={`noticeguard${item.level === 'error' ? ' is-err' : ''}`}>
            <div className="noticeguard__bar">
              <span className="noticeguard__kind" aria-hidden="true">
                闸
              </span>
              <span className="noticeguard__what">{item.text}</span>
            </div>
            {item.meta?.length ? (
              <div className="noticeguard__meta">
                {item.meta.map((m, i) => (
                  <div className="noticeguard__row" key={`${m.k}-${i}`}>
                    <span className="noticeguard__k">{m.k}</span>
                    <span className="noticeguard__v">{m.v}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {item.detail ? (
              <details className="msg__notice-detail">
                <summary>详情</summary>
                <pre>{item.detail}</pre>
              </details>
            ) : null}
          </div>
        )
      }
      // `detail` 是**机器原文**(节点侧 stderr 尾巴),默认折叠:那句人话该独占这一行,而机器串
      // 只在她真的要排错时才展开。缺席时连 <details> 都不渲染 —— 点开来空的比没有更糟。
      //
      // `is-plain`(= info 档)**脱掉气泡**:这一档全是「正在载入历史…」「已停止。」这类做完就
      // 过去的话,信息量最低却各自顶着一个框,一屏里框比字还抢眼。框留给真要被读的 warn/err。
      // 判据用 `level === 'info'` 而不是 `noticeKind`:老历史恢复出来的通知没有 kind,而它们
      // 无一例外都是这一档(见 agent-events 上「缺席」那段)。
      return (
        <div className={`msg msg--notice msg--notice-${item.level}${item.level === 'info' ? ' is-plain' : ''}`}>
          {item.text}
          {item.undo && (
            <button
              className="msg__ckpt-btn msg__undo-btn"
              type="button"
              disabled={item.undoing}
              onClick={() => onRestore?.(item.undo ?? '')}
              title="把这次回退动过的文件放回回退之前的样子。只能撤销一次"
            >
              {item.undoing ? '撤销中…' : '撤销这次回退'}
            </button>
          )}
          {item.detail ? (
            <details className="msg__notice-detail">
              <summary>详情</summary>
              <pre>{item.detail}</pre>
            </details>
          ) : null}
        </div>
      )
    }
    case 'model-switch':
      return (
        <div className="msg msg--modelswitch" role="separator">
          <span className="msg__modelswitch-label">已切换到 {item.model}</span>
        </div>
      )
    case 'boundary':
      // 主对话现在不发这条事件(只有秘书那条线发),但 ChatItem 是共用联合 —— 这里不接
      // 就是编译期少一个分支、运行期一片空白。
      return (
        <div className="msg msg--modelswitch" role="separator">
          <span className="msg__modelswitch-label">{item.mode === 'resumed' ? '接着上面这段继续' : '新会话'}</span>
        </div>
      )
    case 'summary':
      return (
        <div className="msg msg--summary">
          <span className="msg__summary-tag" aria-hidden="true">✦</span>
          <span>本轮:{item.text}</span>
        </div>
      )
    case 'checkpoint':
      return (
        <div className="msg msg--checkpoint">
          <span className="msg__ckpt-ico" aria-hidden="true"><IconClockGlyph size={16} /></span>
          <span className="msg__ckpt-text">已保存一个进度点 · 改动了 {item.fileCount} 个文件</span>
          {item.restored ? (
            <span className="msg__ckpt-done">✓ 已回到此版本</span>
          ) : (
            <button
              className="msg__ckpt-btn"
              type="button"
              disabled={item.restoring}
              onClick={() => onRestore?.(item.uuid)}
              title="把项目文件回退到这个版本"
            >
              {item.restoring ? '回退中…' : '回到这里'}
            </button>
          )}
        </div>
      )
    case 'result':
      return (
        <div className={`msg msg--result md${item.ok ? '' : ' is-err'}`}>
          <ReactMarkdown remarkPlugins={mdRemark(item.summary)} rehypePlugins={MD_REHYPE} components={MD_COMPONENTS}>
            {item.summary}
          </ReactMarkdown>
        </div>
      )
  }
})

// ─────────────────────────────────────────────────────────────────────────
// composer 那一行的界面原子(P3-2 第 6 刀,cluster E1)——AttachMenu/FileSearch、
// ModelPicker/EffortSlider、useResolvedMainAccount/AccountChip、McpChip、
// ContextGauge、StatusBar(+useElapsedSec/
// useCompactBar/formatCost/currentActivity)、SendStopButton(+SendIcon/StopIcon),
// 连同 MODE_ICONS/MODES 一起搬进来。
//
// 为什么这堆先于 Composer 自己搬:Composer(还在 App.tsx 里,cluster E2 才轮到它)靠 JSX
// 调用这些组件——若不先把它们挪到这儿,Composer 搬过来那一刻,chat-views.tsx 就得反过来
// import App.tsx 才够得着它们,正是 import/no-cycle(P1-1)不许的方向。所以顺序反过来:
// 这些「原子」先落地(这一刀导出、App.tsx 原样 import 回去喂给还留在原地的 Composer),
// 等下一刀 Composer 本体搬过来时,它们已经在同一个文件里,不再需要跨文件的 export/import。
//
// MODES/MODE_ICONS 同理搬过来:App.tsx 自己的 composerApi.cycleMode 和这儿的 ModelPicker
// 都要用同一张「四档模式」单子,不能各写一份或者反向 import——搬到这儿、导出 MODES,
// App.tsx 原样 import 回去,两边永远是同一份。MODE_ICONS 只是 MODES 的私有输入,不导出。
// ─────────────────────────────────────────────────────────────────────────
// 模型 / 用心程度 / 模式那三张单子**在 shared/agent-choices.ts**(手机端也 import 它)——
// 各写一份的后果不是代码重复,而是两块屏对同一段对话说出两个不同的档位。这儿只补一样
// 它给不出的东西:图标(那是渲染层的事,shared 里不许有 React)。
const MODE_ICONS: Record<AgentMode, () => ReactNode> = {
  manual: IconHand,
  edit: IconCode,
  plan: IconPlan,
  auto: IconZap
}

/** ModelPicker 的 `modes` / `caps` 缺席时的值 = 今天(四档全有、三项都能调)。模块级常量,引用稳定。 */
const PICKER_ALL_MODES: readonly AgentMode[] = ['manual', 'edit', 'plan', 'auto']
const PICKER_ALL_CAPS: Pick<HarnessCaps, 'setModel' | 'setEffort' | 'setMode'> = { setModel: true, setEffort: true, setMode: true }

// 权限模式那四档 —— 文案在 shared/agent-choices.ts(手机端也用它),这儿只把图标合上去。
export const MODES: Array<(typeof MODE_CHOICES)[number] & { Icon: () => ReactNode }> = MODE_CHOICES.map((m) => ({
  ...m,
  Icon: MODE_ICONS[m.id]
}))

/**
 * The composer「+」attach button (VSCode「Add Context」的中文版). Its popover starts as a
 * two-item menu; picking「从项目中选择」swaps to an in-place file search. Uploads go
 * straight to the OS dialog. Mirrors the ModelPicker popover pattern (.picker + useDismiss).
 */
export function AttachMenu({
  onPickProjectFile,
  onUpload,
  onProvideSecret
}: {
  onPickProjectFile: (path: string) => void
  onUpload: () => void
  /** 「提供密钥…」—— 主动交一个密钥给这条对话(粘贴识别认不出的短口令走这条)。 */
  onProvideSecret?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'menu' | 'search'>('menu')
  const close = (): void => {
    setOpen(false)
    setMode('menu')
  }
  const dismissRef = useDismiss<HTMLDivElement>(open, close)
  return (
    <div className="picker" ref={dismissRef}>
      <button
        className="picker__btn composer__attach-btn"
        type="button"
        title="添加文件(项目文件 / 从电脑上传)"
        aria-label="添加文件"
        onClick={() => {
          setMode('menu')
          setOpen((v) => !v)
        }}
      >
        <IconPlus />
      </button>
      {open && mode === 'menu' && (
        <div className="picker__menu attach__menu" role="menu">
          <button type="button" className="picker__opt" onClick={() => setMode('search')}>
            <span className="picker__opt-name">从项目中选择…</span>
            <span className="picker__opt-desc">把项目里的文件作为参考发给 AI</span>
          </button>
          <button
            type="button"
            className="picker__opt"
            onClick={() => {
              close()
              onUpload()
            }}
          >
            <span className="picker__opt-name">从电脑上传…</span>
            <span className="picker__opt-desc">选择电脑上的图片或文本文件</span>
          </button>
          {onProvideSecret && (
            <button
              type="button"
              className="picker__opt"
              onClick={() => {
                close()
                onProvideSecret()
              }}
            >
              <span className="picker__opt-name">提供密钥…</span>
              <span className="picker__opt-desc">密码 / token,AI 只拿到名字,看不到值</span>
            </button>
          )}
        </div>
      )}
      {open && mode === 'search' && (
        <FileSearch
          onPick={(p) => {
            onPickProjectFile(p)
            close()
          }}
          onBack={() => setMode('menu')}
        />
      )}
    </div>
  )
}

/**
 * `@` 菜单每一行左边那枚图标 —— 按源分。五个源共用一列,图标是它们唯一的分界
 * (见渲染处的注释:菜单没有分档抬头)。
 */
const MENTION_ICON: Record<MentionItem['kind'], ReactNode> = {
  file: <IconFileGlyph />,
  dir: <IconFolderGlyph />,
  ref: <IconBranchGlyph />,
  task: <IconListGlyph />,
  session: <IconHistoryGlyph />
}

/** The project-file search list inside the「+」popover. Debounced fs.findFiles; ↑↓ to
 *  move, Enter to pick. Escape closes the whole popover via the parent's useDismiss. */
function FileSearch({ onPick, onBack }: { onPick: (path: string) => void; onBack: () => void }) {
  const [q, setQ] = useState('')
  const [results, setResults] = useState<string[]>([])
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  // 关掉之后焦点还给叫它出来的地方(focus-return.ts)—— 下面那句 focus() 把焦点抢进来了,
  // 不还的话它掉在 body 上,层栈塌成 `['global']`。
  // ⚠️ 选中一个文件之后 composer 会自己把焦点要回去:那时焦点已经在这块浮层**外面**的
  //    实体元素上,`returnFocusTo` 的第 ② 条闸会让这次归还原地返回,不会跟它抢。
  useFocusReturn()
  useEffect(() => {
    inputRef.current?.focus()
  }, [])
  useEffect(() => {
    let alive = true
    const t = setTimeout(() => {
      void window.api.fs.findFiles(q).then((r) => {
        if (alive) {
          setResults(r)
          setActive(0)
        }
      })
    }, 120)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [q])
  return (
    <div className="picker__menu attach__menu attach__search" role="dialog" aria-label="选择项目文件">
      <div className="attach__search-head">
        <button type="button" className="attach__back" onClick={onBack} aria-label="返回" title="返回">
          ‹
        </button>
        <input
          ref={inputRef}
          className="attach__search-input"
          placeholder="搜索项目文件…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            // ⚠️ 输入法组合中的键一律不接:那一下 ⏎ 是在上屏(把拼音变成汉字),不是"选中当前那个
            //    文件" —— 不拦的话打中文文件名,上屏那一下就把列表里此刻排第一的文件附上去了。
            if (e.nativeEvent.isComposing) return
            // ↑↓ 或 ⌃N/⌃P —— 与 ⌘P 快速打开、@ 引用同一个判断(list-nav.ts)。
            const nav = listNavKey(e.nativeEvent)
            if (nav) {
              e.preventDefault()
              setActive((i) => moveActive(i, nav, results.length))
            } else if (e.key === 'Enter') {
              e.preventDefault()
              if (results[active]) onPick(results[active])
            }
          }}
        />
      </div>
      <div className="attach__results">
        {results.length === 0 ? (
          <div className="attach__empty empty-state">{q ? '没有匹配的文件' : '开始输入以搜索文件'}</div>
        ) : (
          results.map((p, i) => (
            <button
              key={p}
              type="button"
              className={`attach__result${i === active ? ' is-active' : ''}`}
              // 同 `@` 菜单:结果列表在打字时原地换内容,停着的鼠标不该把高亮抢走,真动了才跟。
              onMouseMove={i === active ? undefined : () => setActive(i)}
              onClick={() => onPick(p)}
            >
              <IconFileGlyph />
              <span className="attach__result-name">{baseName(p)}</span>
              <span className="attach__result-path">{p}</span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}

/**
 * 模型 + 用心程度 —— 一枚按钮、一个面板。
 *
 * Effort 原先挂在 Modes 面板底下,但 Modes 回答的是「怎么改代码(问不问我、先不先给方案)」,
 * 而模型和用心程度回答的是同一件事:**这次让谁、用多大力气想**。合到一起,改档位才不用
 * 先去猜它藏在哪个下拉里。
 *
 * 收起时按钮读作 `Default (recommended) · High`:后缀走 --muted,推到 Max/Ultracode 转金
 * (见 HOT_EFFORTS)—— 会花钱的两档,不看面板也知道自己开着。
 */
export function ModelPicker({
  models,
  note,
  defaultId,
  value,
  onChange,
  effort,
  onEffortChange,
  fast = false,
  onFastChange,
  mode,
  onModeChange,
  allowAll,
  onAllowAllChange,
  cycleHint,
  modes = PICKER_ALL_MODES,
  caps = PICKER_ALL_CAPS
}: {
  models: ModelChoice[]
  /** 单子上方那句提醒(今天只有一种:这段对话绑的账号和项目现在绑的不是同一个)。 */
  note?: string
  /**
   * 设置里「对话」槽位的模型(`account.models.main`)。`value` 为空(跟随默认)时,真正发出去的
   * 是它而不是单子里 SDK 那行 `Default` 自称的模型 —— 配了、且单子里找得到时,选中那一行
   * (见 `configuredDefaultRow`)。单子本身、「默认」行的文案一个字不动。
   */
  defaultId?: string
  value: string
  onChange: (id: string) => void
  effort: EffortChoice
  onEffortChange: (id: EffortChoice) => void
  /** Fast 档开没开。只有这一行模型说自己有(`ModelChoice.fast`)时才画得出来。 */
  fast?: boolean
  onFastChange?: (on: boolean) => void
  mode: AgentMode
  onModeChange: (id: AgentMode) => void
  /**
   * 会话级「全放行」(设计文档)。开着时模型键「仔细」后面挂一辆
   * 摩托;开关本身在面板「工作方式」下面。真值在主进程,`onAllowAllChange` 只是发请求 ——
   * 界面以回来的 `session-allow-all` 事件为准(见 Tab.allowAll)。
   */
  allowAll: boolean
  onAllowAllChange: (on: boolean) => void
  /** 「切模式」那记键的可读写法(见 ModeButton 原先同名参数的注释——这颗吃掉了它)。 */
  cycleHint: string
  /**
   * 这段会话的引擎提供哪几个模式(R2,描述表 `ENGINES[runtime].modes`)。缺席 = 四档全有 = 今天。
   * `mode` 不在里面时(项目默认 `auto`、会话开在 Codex 上)显示**实际会跑的那档**(和主进程
   * `modeForEngine` 同一条降级规则),并在描述行说一句 —— 不悄悄换,也不显示一个不会生效的档。
   */
  modes?: readonly AgentMode[]
  /**
   * 引擎的控制能力里和这颗相关的三位(harness:caps)。缺席 = 全有 = 今天。
   * false 的那一组整块不画(不是置灰:置灰的控件会让人以为"现在不行、等会儿行")。
   */
  caps?: Pick<HarnessCaps, 'setModel' | 'setEffort' | 'setMode'>
}) {
  const [open, setOpen] = useState(false)
  // 字面 id 对不上时先按 findModelChoice 的真实身份匹配(SDK 自己报的 resolvedModel,不是
  // 猜) —— 常见于 tab.model 还记着 FALLBACK_MODELS 的 canonical id(claude-opus-5),但活单子
  // 已经换成了 SDK 自己的 alias(opus[1m])。这条也找不到(entitlement 变了、真的过期的 id、
  // resolvedModel 缺席的账号)才落到 guessModelChoice 的文字启发式;再不认识就原样显示裸
  // id,至少让用户看得出自己设的是什么、方便切换掉。
  const configuredRow = configuredDefaultRow(models, value, defaultId)
  const shownId = configuredRow ? configuredRow.id : value
  const cur = configuredRow ?? findModelChoice(models, value) ?? (value ? guessModelChoice(value) : models[0])
  const curEffort = EFFORTS.find((e) => e.id === effort) ?? EFFORTS[2]
  const effortLabel = curEffort.label
  // 换到没有这一档的模型时:开关和按钮上的字一起消失,主进程那边也不会发(codex-session 的 tierToSend)。
  const fastOn = fast && !!cur.fast
  // 实际会跑的那档:不在引擎提供的列表里时按 pickMode 降级(和主进程 makeSession 同一个函数)。
  const effMode = pickMode(modes, mode)
  const modeDowngraded = effMode !== mode
  const shownModes = MODES.filter((m) => modes.includes(m.id))
  const curModeChoice = MODES.find((m) => m.id === effMode) ?? MODES[1]
  const wantModeChoice = MODES.find((m) => m.id === mode)
  const btnRef = useRef<HTMLButtonElement>(null)
  // 模型多了(接了网关目录动辄几十个)纯靠眼睛翻就找不动——门槛和 SettingsPicker
  // 那颗一致(见 settings-controls.tsx `showSearch`),复用同一条 `.picker__search` 样式,
  // 这样"选账号/选模型"在设置页和会话里长同一个样。每次开关面板清空,不带记忆。
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const showSearch = models.length > 10
  useEffect(() => {
    if (open && showSearch) searchRef.current?.focus()
    if (!open) setQuery('')
  }, [open, showSearch])
  /**
   * **预选中**——Space / 鼠标点只挪这个高亮,不碰 `tab.model`,也就不会在会话里
   * 打一条"已切换到 X"的分隔条(那条是 `onChange` 自己去 patchTab 时附带写的,
   * 见 Composer 里那个 `onChange` 回调)。真正生效(= 调用 `onChange`)只有 Enter
   * 一条路,见下面 `confirmModel`(用户 2026-09-27 报的:Space 就立刻在会话里现出
   * 切换记录,不是"试一个看一眼"该有的样子)。
   *
   * 每次开面板都从 `value`(当前**真正**生效的那档)重新起步 —— 不带记忆:上次开着
   * 面板挪到一半、没按 Enter 就关掉(Esc / 点外面)的话,那次"挪"就当没发生过。
   */
  const [pending, setPending] = useState(shownId)
  useEffect(() => {
    if (open) setPending(shownId)
  }, [open, shownId])
  const filteredModels = query.trim()
    ? models.filter((m) => `${m.name} ${m.desc} ${m.id}`.toLowerCase().includes(query.trim().toLowerCase()))
    : models
  /**
   * 收摊:关面板 + **把焦点还给触发按钮**。
   *
   * ⚠️ 只有 **Esc** 走这里 —— 鼠标点(和模型这一组的 Space)都**不关面板**,见下面根节点上
   * 那段。这条是用户 2026-08-11 定的:选择面板的出口只有一个,就是 Esc。
   * 2026-09-27 起模型这一组多了个例外(回车,见下面 confirmModel),但走的是它自己那条
   * 焦点归宿(输入框),不复用这个函数——用心程度 / 工作方式两组不受影响,仍然只认这里。
   *
   * 后半句是这个函数存在的全部理由。面板一关,刚才拿着焦点的那颗按钮就被卸载了,焦点会掉回
   * `document.body` —— 键盘从此无处可去(Tab 从头数、⌥M m e 倒是还能再来一次,但那已经是
   * "我把自己弄丢了,重新来过")。还给触发按钮之后:再按一次 ⌥M m m/m e 是原地重开,
   * Tab 从 composer 这一行接着走,都对得上。
   *
   * 鼠标那条路上看不见变化:程序化 focus 之后 :focus-visible 跟的是上一次交互的模态,
   * 点开的就不画框,按回车的才画。
   */
  const close = (): void => {
    setOpen(false)
    btnRef.current?.focus()
  }
  // 第四个参数 = 按 Esc 时走 (带焦点还原);点外面仍然只是 setOpen(false)。
  const dismissRef = useDismiss<HTMLDivElement>(open, () => setOpen(false), false, close)
  /**
   * 模型列表专属的第二个出口(2026-09-27 加的,推翻了上面 close 那段注释里关于**模型**
   * 这一组"唯一出口是 Esc"的部分——用心程度轨道 / 工作方式分段没变,仍然只认 Esc)。
   *
   * 回车在模型这一组不再等价于 Space:Space(和鼠标点)只挪 `pending` 那个预选高亮,
   * 回车才真的调 `onChange`——生效 + 收摊 + 焦点直接送回输入框,不退回触发按钮。
   * `id` 直接拿按下 Enter 那颗按钮自己的 model id,不读 `pending`:允许"没按过 Space、
   * 方向键挪过来直接按 Enter"这条近路,此时 `pending` 还停在打开时的旧值上,读它会选错。
   * 焦点给输入框而不是像 close() 那样给 btnRef:选模型的下一步几乎总是接着打字,
   * 退回按钮还得再 Tab/点一下才够得到正文;Esc 退出时"看了眼、什么都没选"才该退回按钮。
   */
  const confirmModel = (id: string): void => {
    onChange(id)
    setOpen(false)
    const footer = dismissRef.current?.closest<HTMLElement>('.pane__footer')
    footer?.querySelector<HTMLTextAreaElement>('.chat__input')?.focus()
  }
  return (
    // 两组、两根轴:模型是竖列表(↑↓ / ⌃N ⌃P),用心程度是横轨(←→ / ⌃F ⌃B)。
    // **两组都是"挪只是挪,Enter 才生效"** —— 用户 2026-08-11 要求和模型选择一致:
    // 两组长在同一张面板上,一组"挪就改"、另一组要按回车,手记不住这种区别。
    // 挂在**根**上而不是菜单上 —— 鼠标点开时焦点还在触发按钮上,挂菜单上的话那记 ↓
    // 根本收不到。Tab 陷阱同理,见 menuNavKeyDown。
    <div
      className="picker"
      ref={dismissRef}
      onKeyDown={(e) => {
        /**
         * Esc 是这张面板**唯一**的出口(用户 2026-08-11 定的):回车和鼠标点都只让选择
         * 生效、面板留着,所以"改完再改一次"不用重开;真要走人就按 Esc。
         *
         * useDismiss 那道 document 级监听也认 Esc,但它只会 setOpen(false) —— 关掉的
         * 同时焦点掉回 body。这里多接一手就是为了把焦点还给触发按钮(见 close)。
         * 不 stopPropagation:让那道监听照常跑一遍(幂等),少一条"两个 Esc 处理器谁先谁
         * 后"的隐式依赖。
         */
        // Escape 走取消链(useDismiss 的第四个参数把 `close` 交给了它)——
        // 这里不再重复一遍,省掉那条"两个 Esc 处理器谁先谁后"的隐式依赖。
        menuNavKeyDown(e, [
          { sel: '.picker__menu--model .picker__opt', axis: 'col' },
          { sel: '.modes__effort .effort__dot', axis: 'row' },
          { sel: '.picker__fast .mcprow__sw', axis: 'col' },
          { sel: '.modeseg .modeseg__b', axis: 'row' },
          { sel: '.picker__aa .mcprow__sw', axis: 'col' }
        ])
      }}
    >
      {/* ⚠️ 图标位画的是**当前工作方式**,不是「这是模型」的装饰芯片(设计文档
          §5.2)。「编辑模式」那颗独立按钮(.mode-btn)已经删掉、菜单折进了下面 —— 但「我现在
          是不是先给方案档」是安全语义(会不会直接动我的文件),不能只活在点开才看得见的菜单里,
          所以借这个本来就在空转的图标位扛住它,净宽度成本 0。非默认档(≠edit)时转 accent 色,
          13px 上光靠形状差别不够。 */}
      <button
        className="picker__btn"
        type="button"
        ref={btnRef}
        // 前缀键 ⌥M m m / m e 要点的就是这一颗。**认属性不认类名** —— `.picker__btn` 在
        // composer 那一行上还有另外两个主人(附件菜单、技术信息),而"这里是命令的落点"
        // 是一条契约,该写成契约的样子(同 data-focus-region)。
        data-cmd="model"
        onClick={() => setOpen((v) => !v)}
        title={`模型:${cur.name} · Effort ${curEffort.name}${fastOn ? ` · Fast 开着(${cur.fast})` : ''} · 工作方式「${curModeChoice.label}」(${cycleHint} 切换)${allowAll ? ' · 狂飙模式开着' : ''}`}
        aria-label={`模型:${cur.name},用心程度:${curEffort.label}${fastOn ? ',Fast 开着' : ''},工作方式:${curModeChoice.label}${allowAll ? ',狂飙模式开着' : ''}`}
      >
        <span className="chip__ico" style={effMode === 'edit' ? undefined : { color: 'var(--accent)' }} aria-hidden="true">
          <curModeChoice.Icon />
        </span>
        {/* 模型名单独包一层才截得住:窗口一窄,该省略的是模型名(它还有 aria-label 兜着),
            而不是让整行换行 —— 后缀+分隔点固定不缩,否则「现在几档」又看不见了。 */}
        <span className="picker__btn-name">{cur.name}</span>
        {caps.setEffort && (
          <>
            <span className="picker__btn-sep" aria-hidden="true">
              ·
            </span>
            <span className={`picker__btn-effort${HOT_EFFORTS.has(effort) ? ' is-hot' : ''}`}>{effortLabel}</span>
          </>
        )}
        {/* 多花额度的档,收起来也看得见(同 is-hot 那条规矩)。 */}
        {fastOn && (
          <>
            <span className="picker__btn-sep" aria-hidden="true">
              ·
            </span>
            <span className="picker__btn-effort is-hot">Fast</span>
          </>
        )}
        {/* 全放行开着 → 「仔细」后面一辆摩托(D7);关着整个不出现,不占位。和后缀同一条规矩:
            不缩,窄了让模型名吃省略号。分隔点在 ≤700px 下由 CSS 摘掉(比稿实测省 5–8px)。 */}
        {allowAll && (
          <>
            <span className="picker__btn-sep picker__btn-sep--aa" aria-hidden="true">
              ·
            </span>
            <span className="picker__btn-aa" aria-hidden="true">
              <IconMoto />
            </span>
          </>
        )}
      </button>
      {open && (
        <>
          <div className="picker__menu picker__menu--model" role="listbox">
            {caps.setModel && (
              <>
            <div className="picker__menu-title">选择模型</div>
            {/* 账号错位时的那句话(见 App.tsx 的 `modelNote`)。放在列表**上面**、跟着标题走:
                单子可以很长(网关目录动辄几十行),挂在底下等于要滚到底才看得见,而它讲的正是
                "你在这张单子上点一下会发生什么"。 */}
            {note && <div className="picker__menu-note">{note}</div>}
            {showSearch && (
              <input
                ref={searchRef}
                className="picker__search"
                type="text"
                spellCheck={false}
                placeholder={`搜索(共 ${models.length} 个)…`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  // Esc 先清搜索词、再走取消链关面板 —— 和 SettingsPicker 那颗一个手感。
                  // 输入法组合中的 Esc 是"撤掉这段拼音",不是"清空整个搜索词"。
                  if (e.key === 'Escape' && query && !e.nativeEvent.isComposing) {
                    e.stopPropagation()
                    setQuery('')
                    return
                  }
                  // ⚠️ 根节点上那个 onKeyDown 认 ↑↓←→/⌃N⌃P⌃F⌃B 是"挪列表/挪轨道",
                  // 不拦住的话在这颗输入框里挪文字光标会被当成"还没进菜单,方向键=走进去"
                  // 抢成跳去选项列表(menuNavKeyDown 的 `gi < 0` 分支)——正在打字选模型
                  // 的手感会被打断。只 stopPropagation 不 preventDefault:光标移动、
                  // 原生 emacs 键位都照常。Tab 不拦,交给 Tab-trap 把焦点送进列表。
                  if (listNavKey(e.nativeEvent) || rowNavKey(e.nativeEvent)) {
                    e.stopPropagation()
                  }
                }}
              />
            )}
            {/* 只有**列表**滚,轨道钉在底下 —— 整张面板一起滚的话,模型一多(订阅不同,
                这个列表是服务端给的)轨道就掉到视野外,等于又藏起来了。 */}
            <div className={`picker__list${showSearch ? ' picker__list--long' : ''}`}>
              {showSearch && filteredModels.length === 0 && (
                <div className="picker__opt-desc" style={{ padding: '6px 8px' }}>没有匹配的</div>
              )}
              {filteredModels.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`picker__opt${m.id === pending ? ' is-active' : ''}`}
                  // 鼠标点 / Space:只挪 `pending` 那个预选高亮,**不调 onChange** —— 挑模型
                  // 常常是"试一个、看一眼名字、再换一个",这一步不该在会话里就留下"已切换到 X"
                  // 的痕迹(2026-09-27 从"选中即生效"改过来的,那样 Space 一按就真的切了,
                  // 用户报的原话是"这不是我想要的")。面板也不关,原因不变:每选一次就收摊
                  // 等于每次都要重开。
                  onClick={() => setPending(m.id)}
                  // 双击 = 鼠标这边的「就是它了」,对应键盘那条 Enter(用户 2026-10-04 报的:
                  // 鼠标点一下只是选中,还得再按一下回车才生效,不顺手)。双击前先打两记
                  // onClick(各自 setPending 一遍,幂等、无副作用),这里直接复用 confirmModel ——
                  // 生效 + 收摊 + 焦点回输入框,和回车那条走的是同一个出口。
                  onDoubleClick={() => confirmModel(m.id)}
                  // 回车:这一档不等价于 Space —— 读作「就是它了」,真正调 onChange 生效 +
                  // 收摊 + 焦点回输入框(confirmModel,2026-09-27)。preventDefault 拦掉按钮
                  // 默认的"Enter 触发 click"动作,否则 confirmModel 关完面板之后那个合成
                  // click 还会打在(即将卸载的)按钮上再调一次 setPending,纯属多余;
                  // stopPropagation 是防御性的——Enter 本来就不是 menuNavKeyDown 认的导航键,
                  // 这里拦不拦它都不会动,但和别处的写法保持一致。
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return
                    e.preventDefault()
                    e.stopPropagation()
                    confirmModel(m.id)
                  }}
                >
                  <span className="picker__opt-name">{m.name}</span>
                  <span className="picker__opt-desc">{m.desc}</span>
                </button>
              ))}
            </div>
            <div className="modes__divider" />
              </>
            )}
            {/* 键盘和鼠标**同一条路**(用户 2026-08-11 最终定的):回车和鼠标点都只是
                "这一档生效",面板都留着 —— 轨道本来就要连着调几下才找得到手感,而"回车关、
                点不关"这种按手势分的规则,手上记不住。所以这里只有一个回调,没有 onConfirm。*/}
            {caps.setEffort && (
              <>
                <div className="modes__effort">
                  <EffortSlider value={effort} onChange={onEffortChange} />
                </div>
                <div className="modes__divider" />
              </>
            )}
            {cur.fast && onFastChange && (
              <>
                <div className="mcprow picker__fast">
                  <span className="mcprow__l">
                    <span className="mcprow__n">Fast</span>
                    <span className="picker__opt-desc">{cur.fast}</span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={fastOn}
                    aria-label="Fast"
                    className={`mcprow__sw${fastOn ? ' is-on' : ''}`}
                    title={fastOn ? '关掉:下一句起回到标准速度' : '打开:下一句起用同一个模型的快速通道(只管这段对话)'}
                    onClick={() => onFastChange(!fastOn)}
                  >
                    <span className="mcprow__sw-track" aria-hidden="true">
                      <span className="mcprow__sw-knob" />
                    </span>
                  </button>
                </div>
                <div className="modes__divider" />
              </>
            )}
            {/* 工作方式(§5.2):**不能**照抄 .modes__menu 的写法(四个带一行描述的
                .picker__opt)—— 实测那样会把上面的模型列表压成高 0(.picker__menu 的
                max-height 只有 320px,固定区一涨到 5 行,.picker__list 就被挤没了)。
                所以压成一行分段控件,描述只留当前档那一句,和上面的用心程度轨道一样钉在
                列表下面、不跟着模型一起滚。 */}
            {caps.setMode && (
              <>
            <div className="picker__menu-title" style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>工作方式</span>
              <span className="modes__hint">{cycleHint} 切换</span>
            </div>
            <div className="modeseg">
              {shownModes.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`modeseg__b${m.id === effMode ? ' is-active' : ''}`}
                  title={`${m.desc}(${m.name})`}
                  onClick={() => onModeChange(m.id)}
                >
                  <span className="modeseg__i" aria-hidden="true">
                    <m.Icon />
                  </span>
                  {m.label}
                </button>
              ))}
            </div>
            <span className="picker__opt-desc" style={{ padding: '2px 8px 4px', display: 'block' }}>
              {modeDowngraded && wantModeChoice
                ? `这个引擎没有「${wantModeChoice.label}」,按「${curModeChoice.label}」跑:${curModeChoice.desc}`
                : `${curModeChoice.desc}(${curModeChoice.name})`}
            </span>
              </>
            )}
            {/* 全放行(D6:完整版,带一行说明 —— 压在约 23 字内,好让它一行放下)。借 MCP 面板那条 `.mcprow` 开关行,手感一致。
                钉在列表下面、不跟着模型一起滚,理由同上面工作方式那段。 */}
            <div className="modes__divider" />
            <div className="mcprow picker__aa">
              <span className="mcprow__l">
                <span className="mcprow__n">狂飙模式</span>
                <span className="picker__opt-desc">
                  {allowAll
                    ? '不弹权限卡;红线、「永不允许」照拦,审方案照问'
                    : '打开后不弹权限卡(红线、「永不允许」照拦)'}
                </span>
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={allowAll}
                aria-label="狂飙模式"
                className={`mcprow__sw${allowAll ? ' is-on' : ''}`}
                title={allowAll ? '关掉:之后的权限申请照常弹卡' : '打开:之后的权限申请不再询问(重启 Selena 自动关)'}
                onClick={() => onAllowAllChange(!allowAll)}
              >
                <span className="mcprow__sw-track" aria-hidden="true">
                  <span className="mcprow__sw-knob" />
                </span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * 主对话此刻实际烧谁的额度——**项目 → 项目所在节点 → 全局**那条链的解析结果
 * (shared/engine-binding.ts 的 `engineAccountId`,和 main 进程建会话用的是同一个
 * 纯函数,不会对"谁在烧钱"这件事在两块屏/两个进程之间说出两个版本的实话)。
 *
 * `AccountChip` 和「默认」模型行的静态解析(见 `applyConfiguredDefault` 的调用处)**共用
 * 这一份计算**,拆成 hook 是因为两处各自需要账号对象的不同字段(chip 要 name/kind,
 * 默认行要 models.main)——各写一份 fetch+resolve 的下场是某天两处对"这个项目现在到底
 * 绑的哪个账号"给出不一样的答案。
 *
 * ⚠️ 2026-08-31 用户实测抓到的真 bug:`projLayer`/`nodeLayer` 原来只在 `projectId` 变时
 * 重新取一遍,注释里写的理由是"项目/节点自己的覆盖在这颗 chip 开着看的这一小会儿几乎不会
 * 变"——**这个假设是错的**:项目节点浮层②那颗"这个项目用哪个引擎和账号"下拉就是写的这同一份
 * `projLayer`(project.setLayer),而且它就摆在同一屏上,人切完账号立刻回来看 composer,
 * `projectId` 全程没变,这份缓存于是原地过期,composer 一直显示切之前那个账号的单子。
 * 改用显式的 `refreshKey`(调用方传 `projectList` 这份已经在别处维护得很新的 state 进来)
 * ——项目层写一次账号,main 回包让 `setProjectList` 换一个新对象,这里的 effect 就跟着重跑。
 *
 * 导出:上面这段头注早就写了"和默认模型行共用这一份计算"——那处调用方就在 App.tsx
 * 自己身上(`resolvedMainAccount` 变量),不是只有 `AccountChip` 用。第一版挪过来时漏看了
 * 这句自己的注释,少导出了一次;typecheck 的 TS2304 把它抓了回来。
 */
export function useResolvedMainAccount(projectId: string, refreshKey?: unknown): Account | null {
  return useMainAccounts(projectId, undefined, refreshKey).live
}

/** {@link useMainAccounts} 的结果 —— 同一份数据的**两种时态**(§6.6⑤ 的原话)。 */
export interface MainAccounts {
  /** 账号表和绑定都读到了没有。没读到时 `live` 也是 null,别当成「用引擎自己的登录」。 */
  ready: boolean
  /** 这个项目**现在**配的账号(改绑立刻变)。`null` = 账号表还没读到,或者用的是引擎自己的登录(没有账号记录)。 */
  live: Account | null
  /**
   * 这段会话**绑着**的账号 —— `Tab.acctId`(主进程在 `session` 事件上盖的章)查出来的那一个。
   * 没有会话 / 老存档没有这枚章 / 账号被删了 ⇒ 退回 `live`,也就是今天这个 hook 的旧行为。
   */
  bound: Account | null
}

/**
 * 「项目现在配的是谁」和「这段会话绑的是谁」——**一次取数,两个答案**。
 *
 * 拆出这个变体是因为 2026-09-10 起有三处要同时看这两者:composer 那颗 chip 的蓝点(两者不同
 * 就是"这段还在烧旧账号")、「默认」模型行钉在哪个账号上、以及模型菜单底下那句"选这里的模型
 * 会把这段对话切过去"。各自去 `account.list()` 取一遍再各自解析,迟早会在同一屏上说出两个
 * 不一样的答案(这个文件里已经为同一类问题留过两条 ⚠️ 了)。
 */
export function useMainAccounts(projectId: string, boundId?: string, refreshKey?: unknown): MainAccounts {
  const [accounts, setAccounts] = useState<Account[] | null>(null)
  const [base, setBase] = useState<ModelConfig | null>(null)
  // 存整张表、渲染时再按 projectId 取:切项目那一帧就是新项目的账号,不会先挂着上一个项目的等 IPC 回来。
  const [bindings, setBindings] = useState<{ projects: ProjectList['projects']; nodes: Harness[] } | null>(null)

  useEffect(() => {
    let alive = true
    void window.api.account.list().then((a) => alive && setAccounts(a))
    void window.api.model.status().then((s) => alive && setBase(s.config))
    void Promise.all([window.api.project.list(), window.api.harness.list()]).then(([proj, harnesses]) => {
      if (alive) setBindings({ projects: proj.projects, nodes: harnesses })
    })
    return () => {
      alive = false
    }
  }, [projectId, refreshKey])

  if (!accounts || !base || !bindings) return { ready: false, live: null, bound: null }
  const project = bindings.projects.find((x) => x.id === projectId)
  const node = bindings.nodes.find((h) => h.id === (project?.harnessId || 'local'))
  // 按节点的引擎挑(每个引擎一个默认账号)。用引擎自己的登录时没有账号记录,live 是 null。
  const accountId = engineAccountId(node?.runtime ?? 'claude-code', [project?.layer?.accountId, node?.layer?.accountId], base, accounts)
  const live = accounts.find((a) => a.id === accountId) ?? null
  return { ready: true, live, bound: (boundId ? accounts.find((a) => a.id === boundId) : undefined) ?? live }
}

/**
 * composer 的账号 chip(设计文档 §5.2/§6.6⑤)。**只读**——账号真正的
 * 写入口是工具条那颗项目药丸(§6.6,还没做,是另一个任务),这颗答的是"这一段对话此刻在烧
 * 谁的额度",药丸答的是"这个项目默认烧谁"。同一份数据、两种时态(§6.6⑤ 原话),这颗现在
 * 不弹菜单,免得在项目药丸落地之前就先造出第二个能写同一份数据的入口。
 *
 * 用量条(mockup §F 那半)**没做**:账号的用量快照要 P3 接网关才有真数据
 * (`Account.usage`,今天恒是种子值),这里显示一个假百分比比不显示更糟。
 *
 * ⚠️ 2026-09-04 用户实测抓到的真 bug:上面这段头注写的是"此刻**在烧**谁的额度"——这是应然,
 * `useResolvedMainAccount` 给的却是"这个项目**此刻配的是谁**",两者只在**还没建会话**时是
 * 同一个答案。会话建起来之后,账号(连同它的 baseUrl/令牌)是**建会话那一刻**的
 * `sdkEnvOptions()` 一次性组进子进程 env 的(model-config.ts 头注:"这条 env 只作用于本机起
 * 的子进程"),**没有热切换机制**(同 `models` 那处 E14 的结论,账号比模型更彻底——模型好歹有
 * `setModel()`,账号连这个都没有)。用户在设置里把项目改绑到另一个账号,`accountRefreshKey`
 * (`projectList`)一变,`useResolvedMainAccount` 立刻答出新账号,chip 跟着秒变——但这段还活着
 * 的会话,子进程环境变量从创建那一刻就没再碰过,发出去的每一句话仍然用旧账号的地址与令牌。
 * 修法和 `models` 那处同一个套路(该文件 E14 那段):**钉住建会话那一刻的账号**,配置之后怎么改
 * 都不影响这个钉子,直到这个 tab 换一段新会话(新对话 / 重开)才重新钉一次。会话还没建时照旧
 * 跟着配置实时变——那时候确实是"接下来要建的这段会话会用谁"。
 *
 * ⚠️ 2026-09-10:钉子从组件自己的 state(按 sessionId 记)换成了 `Tab.acctId` —— 主进程在
 * `session` 事件上盖的那枚章。两个理由:
 *  ① 组件 state 活不过重启/重挂载,而 `Tab` 是落盘的:重启之后接着聊的老会话,chip 会退回
 *    "按项目配置现算",又开始显示错的那一个;
 *  ② 会话现在**会被改绑**(选了旧账号不认识的模型 ⇒ main 拆掉会话、拿 resume 重建,见
 *    agent-ipc 的 runTurn)。改绑之后 sessionId 可能一个字都没变,只有主进程知道账号换了 ——
 *    自己按 sessionId 钉的话,那颗蓝点会一直挂着不肯下去。
 */
export function AccountChip({
  projectId,
  refreshKey,
  boundAccountId
}: {
  projectId: string
  refreshKey?: unknown
  /** `Tab.acctId` —— 这段会话绑着的账号(主进程盖的章)。缺席(还没建会话/老存档)⇒ 跟着配置现算。 */
  boundAccountId?: string
}): React.JSX.Element | null {
  const { live, bound } = useMainAccounts(projectId, boundAccountId, refreshKey)
  const acct = bound
  if (!acct) return null
  // 钉住的账号已经不是配置现在给出的答案 —— 这段对话仍在烧旧账号的额度,提示里把两边都说清楚,
  // 别让人以为"我刚改的账号"和"眼前这颗 chip"是同一件事(改完看着没生效,其实是没生效在**这段**
  // 对话上,新对话会生效)。
  const stale = live && live.id !== acct.id
  const kindLabel = (a: Account): string => (a.kind !== 'gateway' ? '订阅席位' : needsBaseUrl(a.protocol) ? '按量付费的网关' : 'API key')
  const title = stale
    ? `这一段对话此刻仍在烧「${acct.name}」(${kindLabel(acct)})的额度——账号已经改绑到「${live.name}」,但账号不会热切换到已经开着的会话。开一段新对话会用新账号;在模型菜单里选一个「${acct.name}」没有的模型,这段对话也会当场改用「${live.name}」(上下文不丢)。`
    : `这一段对话此刻烧的额度:「${acct.name}」(${kindLabel(acct)})。账号由项目/节点决定,改法见设置 → 模型。`

  return (
    <span className="picker__btn" style={{ cursor: 'default' }} title={title}>
      <span className="usage__pill-ico" aria-hidden="true">
        <IconZap />
      </span>
      <span className="picker__btn-name">{acct.short}</span>
      {stale && <span className="chip__dot" aria-hidden="true" />}
    </span>
  )
}

/**
 * composer 的 MCP chip(设计文档 §5.2/§6.5.7)。收起态**只报生效个数**
 * (配了几个在这儿没有意义),会话层有覆盖时挂一个小圆点角标 —— 连"MCP"三个字母都不写
 * (§5.2 实测:这一行的收缩预算只够图标 + 数字,写字这颗 chip 会被压到只剩一个字符)。
 *
 * 点开是**这一段对话**的开关(会话层,§6.5.7)——和全局那份(设置 → 扩展)是同一份服务器
 * 定义,只是这儿改的是"这一段要不要用",不影响其它对话。
 *
 * ⚠️ 2026-09-01 真 bug 的回归:这颗之前完全不知道项目层(`projLayer.mcp`,工具条项目药丸写的
 * 那份覆盖,§6.5.3)的存在,fallback 直接跳到全局 `s.enabled`——项目层关掉的服务器,新会话
 * 打开这颗一看还是"跟随全局(开)"。现在接上 `projectId`,和真正建会话的
 * `main/mcp.ts` `buildMcpServersForWire` 共用同一个 `resolveSessionMcp`(会话 → 项目 → 全局)。
 */
export function McpChip({
  tabId,
  projectId,
  layer,
  onPatch
}: {
  tabId: string
  projectId: string
  layer: TabLayer | undefined
  onPatch: (fn: (t: Tab) => Tab) => void
}): React.JSX.Element | null {
  const [servers, setServers] = useState<McpServerView[] | null>(null)
  const [projLayer, setProjLayer] = useState<LayerSettings | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    void window.api.mcp.list().then(setServers)
  }, [])
  useEffect(() => {
    void window.api.project.list().then((list) => setProjLayer(list.projects.find((p) => p.id === projectId)?.layer))
  }, [projectId])
  const close = (): void => {
    setOpen(false)
    btnRef.current?.focus()
  }
  const dismissRef = useDismiss<HTMLDivElement>(open, () => setOpen(false), false, close)

  if (!servers) return null
  const sessOv = layer?.mcp ?? {}
  const onCount = servers.filter((s) => resolveSessionMcp(s, projLayer, { mcp: sessOv })).length
  const sessN = Object.keys(sessOv).length

  /** 拨一下:写本地状态(随 tab 一起持久化)+ 推给活会话(§6.5.5,没有活会话就是 no-op)。 */
  const toggle = (id: string, enabled: boolean): void => {
    const next = { ...sessOv, [id]: enabled }
    onPatch((t) => ({ ...t, layer: { ...t.layer, mcp: next } }))
    void window.api.agent.setMcp(tabId, id, enabled, next)
  }
  /** 恢复跟随:删掉这一个 key,**不是**把整层 layer 清空(旁边可能还挂着放行名单覆盖)。
   *  落回去的值是**项目层**(没有就是全局)——不能直接摔回全局 `s.enabled`,否则项目层
   *  关掉的服务器"恢复跟随"反而会被打开(同一个 bug 的另一种触发方式)。 */
  const restore = (id: string): void => {
    const next = { ...sessOv }
    delete next[id]
    const server = servers.find((s) => s.id === id)
    const fallback = server ? resolveProjectMcp(server, projLayer) : false
    onPatch((t) => {
      const nextLayer: TabLayer = { ...t.layer, mcp: next }
      if (Object.keys(next).length === 0) delete nextLayer.mcp
      const hasAny = Object.keys(nextLayer).length > 0
      return { ...t, ...(hasAny ? { layer: nextLayer } : { layer: undefined }) }
    })
    void window.api.agent.setMcp(tabId, id, fallback, next)
  }

  return (
    <div
      className="picker"
      ref={dismissRef}
      onKeyDown={(e) => menuNavKeyDown(e, [{ sel: '.mcprow .mcprow__sw', axis: 'col' }])}
    >
      <button
        ref={btnRef}
        type="button"
        className={`picker__btn${open ? ' is-open' : ''}`}
        title={sessN > 0 ? `这段对话有 ${sessN} 条会话级 MCP 覆盖(共 ${onCount} 个生效)` : `MCP —— 这段对话挂着 ${onCount} 个服务器`}
        aria-label="MCP"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="chip__ico" aria-hidden="true">
          <IconPlug />
        </span>
        <span className="chip__mcpn">
          {onCount}
          {sessN > 0 && <span className="chip__dot" aria-hidden="true" />}
        </span>
        <span className="picker__caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="picker__menu" role="listbox" style={{ width: 320 }}>
          <div className="picker__menu-title">这段对话挂着的 MCP</div>
          {servers.length === 0 && (
            <div className="picker__opt-desc" style={{ padding: '4px 8px' }}>
              还没有配置 MCP 服务器(设置 → 扩展)。
            </div>
          )}
          {servers.map((s) => {
            const here = s.id in sessOv
            const projHas = projLayer?.mcp?.[s.id] !== undefined
            const hereProj = !here && projHas
            const on = resolveSessionMcp(s, projLayer, { mcp: sessOv })
            return (
              <div className="mcprow" key={s.id}>
                <span className="mcprow__l">
                  <span className="mcprow__n">{s.name}</span>
                  <span className="picker__opt-desc">
                    {here ? (
                      <b style={{ color: 'var(--accent)' }}>本会话单独设的:{on ? '开' : '关'}</b>
                    ) : hereProj ? (
                      <b style={{ color: 'var(--accent)' }}>项目层设的:{on ? '开' : '关'}</b>
                    ) : (
                      `跟随全局(${s.enabled ? '开' : '关'})`
                    )}
                  </span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={on}
                  aria-label={s.name}
                  className={`mcprow__sw${on ? ' is-on' : ''}`}
                  title={here ? `本会话:${on ? '开' : '关'}` : '点一下写一条会话级覆盖'}
                  onClick={() => toggle(s.id, !on)}
                >
                  <span className="mcprow__sw-track" aria-hidden="true">
                    <span className="mcprow__sw-knob" />
                  </span>
                </button>
                {here && (
                  <button
                    type="button"
                    className="mcprow__undo"
                    title={projHas ? '恢复跟随项目层' : '恢复跟随全局'}
                    aria-label={projHas ? '恢复跟随项目层' : '恢复跟随全局'}
                    onClick={() => restore(s.id)}
                  >
                    ✕
                  </button>
                )}
              </div>
            )
          })}
          <div className="modes__divider" />
          <div className="picker__opt-desc" style={{ padding: '4px 8px' }}>
            在这儿点 = <b>只改这一段对话</b>(会话层)。要改所有对话去设置 → 扩展。
          </div>
        </div>
      )}
    </div>
  )
}

function EffortSlider({
  value,
  onChange
}: {
  value: EffortChoice
  onChange: (id: EffortChoice) => void
}) {
  const idx = Math.max(0, EFFORTS.findIndex((e) => e.id === value))
  const cur = EFFORTS[idx] ?? EFFORTS[2]
  const labelFor = (e: (typeof EFFORTS)[number]) => `${e.label}(${e.name})`
  return (
    <div className="effort">
      <span className="effort__head">
        <span className="effort__icon">
          <IconDumbbell />
        </span>
        <span className="effort__label">
          {`用心程度(${cur.label} · ${cur.name})`}
        </span>
      </span>
      <div className="effort__track">
        {EFFORTS.map((e, i) => (
          <button
            key={e.id}
            type="button"
            title={labelFor(e)}
            aria-label={labelFor(e)}
            className={`effort__dot${i <= idx ? ' is-on' : ''}${i === idx ? ' is-current' : ''}${
              e.id === 'ultracode' ? ' is-ultra' : e.id === 'max' ? ' is-max' : ''
            }`}
            /**
             * 一条路,不分手势:回车(原生 `<button>` 的回车走的就是 click)和鼠标点做的是
             * 同一件事 —— 这一档生效,面板不动。
             *
             * 这里曾经用 `ev.detail === 0` 把键盘那记 click 认出来、当成"确认"顺手关面板。
             * 用户 2026-08-11 把它撤了:一个控件对两种手势给两种结果,手上记不住;而且轨道
             * 本来就是要连着调几下试手感的,回车关掉反而是倒着来。出口统一是 Esc。
             */
            onClick={() => onChange(e.id)}
          />
        ))}
      </div>
    </div>
  )
}


export function SendStopButton({
  hasText,
  running,
  onSend,
  onStop
}: {
  hasText: boolean
  running: boolean
  onSend: () => void
  onStop: () => void
}) {
  const showStop = running && !hasText
  return (
    <button
      className={`composer__send${showStop ? ' is-stop' : ''}`}
      type="button"
      title={showStop ? '停止' : '发送'}
      aria-label={showStop ? '停止' : '发送'}
      disabled={!showStop && !hasText}
      onClick={showStop ? onStop : onSend}
    >
      {showStop ? <StopIcon /> : <SendIcon />}
    </button>
  )
}

/** 发送 —— 主操作键上的箭头,所以刻意比别的图标粗一档(线宽 2 而不是 1)。
 *  **偶数线宽要配整数坐标**才落满物理像素(奇数线宽配 .5,见 ui-shared 的 `Svg` 注释):
 *  竖线走 x=8,原先的 1.8 在两档 DPR 上都会在两侧留一道半透明的边。 */
function SendIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 13V3M8 3 4.5 6.5M8 3l3.5 3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function StopIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      {/* 填充的直边落在整数上才不发虚(.5 的填充边等于两边各半个像素) */}
      <rect x="3" y="3" width="8" height="8" rx="2.5" fill="currentColor" />
    </svg>
  )
}

/** USD cost for the status line. Sub-cent costs keep more digits so the number
 *  never collapses to "$0.00"; ≥$1 rounds to cents. */
function formatCost(usd: number): string {
  if (usd <= 0) return '$0'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}

/** Plain-language "what is the AI doing right now" for the status line (C1). */
function currentActivity(items: readonly ChatItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'assistant' && it.streaming) return '正在回复…'
    if (it.kind === 'thinking' && it.streaming) return 'AI 正在思考…'
    // Only the MOST-RECENT tool describes what's happening now. Stop at the first tool
    // we hit: if it's done, the agent has moved on and is reasoning about the next step
    // (extended thinking) → 「正在思考」, which is more precise than a neutral「处理中」.
    // Never scan past it to resurrect an earlier still-open tool — a stale `!done` item
    // (interrupted turn / lost result) would otherwise pin the status bar on e.g.
    //「新建文件…」for the rest of the session.
    if (it.kind === 'tool') return it.done ? 'AI 正在思考…' : `${it.label.replace(/…+$/, '')}…`
  }
  // Turn just started, nothing streamed yet — the model is thinking before its first output.
  return 'AI 正在思考…'
}

/** ③ "对话记忆" gauge: a slim, ALWAYS-ON fill bar in the bottom status row (not a banner that
 *  nags in/out on a threshold). Hover → the exact %; it warms to amber ≥60% and red ≥80% as a
 *  quiet ambient cue rather than a popup. Accuracy: the reading is reset on every compaction
 *  (see chat-log 'compacted'), so right after 整理 it drops instead of showing a stale,
 *  pre-compact-high value.
 *
 *  点击(2026-11-19 起):**摊开分项**(ContextBreakdownPop)—— 这段对话的上下文被谁占着;
 *  「整理记忆」挪进浮层底部。原来点一下就直接整理:一个看着像读数的东西,点了却是一次
 *  不可撤销的动作,而且点之前看不到"整理掉的是什么"。 */
export function ContextGauge({ tab, onCompact, busy }: { tab: Tab; onCompact: () => void; busy: boolean }) {
  const [open, setOpen] = useState(false)
  // 同 TurnHudPop:锚点进 state,首帧 ref 还是 null 时浮层要晚一次交互才出得来。
  const [btn, setBtn] = useState<HTMLButtonElement | null>(null)
  const close = useCallback(() => setOpen(false), [])
  // Always-on (常驻) status-bar gauge. Before the first usage frame (fresh conversation, or
  // just after 整理 reset the reading) we still render — an empty bar showing 「—」 — instead of
  // hiding, so the indicator never vanishes on the user.
  const ctxTokens = tab.usage?.contextTokens ?? 0
  // 分母 = CLI 自己报的天花板(`context-ceiling` 事件,开着压缩是触发点、关着是窗口上限)。
  // 渲染层**不再仿写**那套「min(设置, 模型窗口) − 预留」:仿写过两回,两回都和 CLI 对不上
  // (11-24 认了设置值而不是进程实际值;12-13 按名字把原生 1M 的 opus-5-5 猜成 200K,
  // 168.9K 时顶到 100%,CLI 说还有 48.1K)。没报过(新进程开场几十毫秒 / 老 CLI / 老节点)
  // 就显示「—」—— 猜出来的分母会把条子顶满,比不显示更坏。
  const ceiling = tab.ctxCeiling
  const hasReading = ctxTokens > 0 && !!ceiling
  const frac = ceiling && ctxTokens > 0 ? Math.min(1, ctxTokens / ceiling.ceiling) : 0
  // 不封 99%:分母是 CLI 的触发点,100% 是有意义的读数 —— 下一轮就会压。
  const pct = Math.round(frac * 100)
  const level = frac >= 0.8 ? 'high' : frac >= 0.6 ? 'mid' : 'low'
  const hint =
    level === 'high'
      ? ceiling?.autoCompact
        ? '快到自动整理点了 · 点开看分项'
        : '对话很长 · 点开看分项'
      : '点开看被谁占着'
  // 有用量没天花板:引擎没报上限(老 CLI / 老节点)。和「还没对话」分开说,别让人以为发一句就好了。
  const title = hasReading
    ? `已用约 ${pct}% · ${hint}`
    : ctxTokens > 0
      ? '这个引擎没报上下文上限,算不出百分比 · 点开看分项'
      : '对话记忆占用 · 暂无数据,发一条消息后更新'
  return (
    <>
    <button
      ref={setBtn}
      type="button"
      className={`ctxgauge ctxgauge--${level}${open ? ' is-open' : ''}`}
      // 开着的时候不挂提示泡:它会叠在浮层上,说的还是浮层头上已经写清的那个数。
      data-tip={open ? undefined : title}
      aria-label={hasReading ? `对话记忆已用约 ${pct}%,点开看分项` : '对话记忆占用,暂无数据'}
      aria-expanded={open}
      onClick={() => setOpen((v) => !v)}
    >
      {/* 「记忆」二字 —— 这是整屏第三个无量纲的百分比,而它和顶栏那两个说的完全不是一件事:
          顶栏那个是**钱**(账号限流窗),这个是**对话记忆占用**,点它 = 整理记忆。
          标签和动作对得上,那个数字才有意义(此前三个数字视觉上是三根差不多的小条)。 */}
      <span className="ctxgauge__lbl">记忆</span>
      {/* 三条百分比条(顶栏那根用量条 + 这一根)统一给 progressbar 语义:它们画的都是
          "还剩多少",而 span 默认什么语义都没有,读屏软件只念得到外层按钮那句话。 */}
      <span
        className="ctxgauge__bar"
        role="progressbar"
        aria-label="对话记忆占用"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className="ctxgauge__fill" style={{ width: `${pct}%` }} />
      </span>
      <span className="ctxgauge__pct">{hasReading ? `${pct}%` : '—'}</span>
    </button>
    {open && btn && (
      <TurnHudPopBody anchor={btn} onClose={close} className="ctxpop" align="right">
        <ContextBreakdownView
          tabId={tab.id}
          hasConversation={hasReading || tab.items.length > 0}
          busy={busy}
          onCompact={() => {
            close()
            onCompact()
          }}
        />
      </TurnHudPopBody>
    )}
    </>
  )
}

/** SDK 的稳定行 id → 界面上的叫法。没收录的(CLI 新加的类)原样显示它的英文名。 */
const CTX_ROW_LABEL: Record<string, string> = {
  system_prompt: '系统提示',
  system_tools: '内置工具',
  system_tools_deferred: '内置工具',
  mcp_tools: 'MCP 工具',
  mcp_tools_deferred: 'MCP 工具',
  mcp_instructions: 'MCP 说明',
  custom_agents: '子代理定义',
  memory_files: '记忆文件',
  skills: '技能',
  messages: '对话',
  autocompact_buffer: '压缩预留',
  compact_buffer: '压缩预留',
  free_space: '剩余'
}

type CtxSub = { name: string; tokens: number; title?: string }

/**
 * 「记忆」表摊开后的分项。挂载即问一次(`agent.contextUsage`),关掉就丢 —— 下次打开重新量,
 * 不缓存:这个数每一轮都在变,缓存的旧数比"等两秒"更容易被误读。
 *
 * 画法(一个系列的量级 → 一种色,不要图例):
 *  · 头部一根表:满格 = 窗口,填充 = 已用,一道竖线 = 自动整理点。
 *  · 下面一行一类,按占用降序;每行一根细条,长度 = **占已用的比例**(不是占窗口:
 *    窗口 25 万、单类几千,按窗口画全是看不见的细线)。数字是正文色,不跟条子的颜色。
 *  · 能再拆的三类(记忆文件 / 对话 / MCP)点一下展开。
 *  · 没进窗口的(deferred)单列一行灰字,**不进**上面的列表和合计 —— 那是"要用才加载"的,
 *    混进去会把省下的读成花掉的(ContextCost 头注同一条)。
 */
function ContextBreakdownView({
  tabId,
  hasConversation,
  busy,
  onCompact
}: {
  tabId: string
  hasConversation: boolean
  busy: boolean
  onCompact: () => void
}) {
  // undefined = 还在量;null = 没测到。两者界面上必须分得开。
  const [data, setData] = useState<ContextBreakdown | null | undefined>(undefined)
  const [openRow, setOpenRow] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    window.api.agent
      .contextUsage(tabId)
      .then((d) => alive && setData(d))
      .catch(() => alive && setData(null))
    return () => {
      alive = false
    }
  }, [tabId])

  const compactBtn = (
    <button
      type="button"
      className="ctxpop__compact"
      disabled={busy || !hasConversation}
      title={busy ? '这一轮还在跑,跑完才能整理' : !hasConversation ? '还没有对话可整理' : '把前面的对话压成一段摘要,腾出上下文'}
      onClick={onCompact}
    >
      整理记忆
    </button>
  )

  if (data === undefined) {
    return (
      <div className="ctxpop__body">
        <p className="ctxpop__note">正在逐类计数…(要几秒)</p>
        <div className="ctxpop__foot">{compactBtn}</div>
      </div>
    )
  }
  if (data === null) {
    return (
      <div className="ctxpop__body">
        <p className="ctxpop__note">
          {hasConversation
            ? '没测到 —— 会话可能已经结束(发下一句会重新连上),或者这个引擎还不支持分项。'
            : '还没开始对话,没有可量的上下文。'}
        </p>
        <div className="ctxpop__foot">{compactBtn}</div>
      </div>
    )
  }

  const used = data.rows.filter((r) => r.kind === 'used').sort((a, b) => b.tokens - a.tokens)
  const deferred = data.rows.filter((r) => r.kind === 'deferred' && r.tokens > 0)
  const total = data.totalTokens
  const pctOf = (n: number, of: number): string => (of > 0 ? `${Math.round((n / of) * 100)}%` : '—')
  const subsFor = (id: string | null): CtxSub[] => {
    if (id === 'memory_files') return data.memoryFiles.map((f) => ({ name: baseName(f.path), tokens: f.tokens, title: f.path }))
    if (id === 'mcp_tools') return data.mcpServers.map((s) => ({ name: s.name, tokens: s.tokens, title: `${s.tools} 个工具` }))
    if (id === 'messages' && data.messages) {
      const m = data.messages
      const parts: CtxSub[] = [
        { name: '工具结果', tokens: m.toolResults },
        { name: '工具调用', tokens: m.toolCalls },
        { name: 'AI 回复', tokens: m.assistant },
        { name: '你的消息', tokens: m.user },
        { name: '附件', tokens: m.attachments },
        { name: '未归类', tokens: m.other }
      ]
      return parts.filter((p) => p.tokens > 0).sort((a, b) => b.tokens - a.tokens)
    }
    return []
  }
  const toolsLine =
    data.messages && data.messages.byTool.length > 0
      ? data.messages.byTool.map((t) => `${t.name} ${formatTokens(t.tokens)}`).join(' · ')
      : ''
  const meterFill = Math.min(100, (total / data.maxTokens) * 100)
  const tickAt = data.autoCompactAt ? Math.min(100, (data.autoCompactAt / data.maxTokens) * 100) : null

  return (
    <div className="ctxpop__body">
      <div className="ctxpop__head">
        <span className="ctxpop__total">{formatTokens(total)}</span>
        <span className="ctxpop__of">
          {data.autoCompactAt
            ? `距自动整理还有 ${formatTokens(Math.max(0, data.autoCompactAt - total))} · 窗口 ${formatTokens(data.maxTokens)}`
            : `窗口 ${formatTokens(data.maxTokens)} · ${data.autoCompactUnreported ? '自动整理点引擎没报' : '自动整理已关'}`}
        </span>
      </div>
      <div
        className="ctxpop__meter"
        role="img"
        aria-label={`已用 ${total} / ${data.maxTokens} tokens${data.autoCompactAt ? `,${data.autoCompactAt} 处自动整理` : ''}`}
      >
        <span className="ctxpop__meterfill" style={{ width: `${meterFill}%` }} />
        {tickAt !== null && <span className="ctxpop__tick" style={{ left: `${tickAt}%` }} title={`自动整理点 ${formatTokens(data.autoCompactAt!)}`} />}
      </div>
      <ul className="ctxpop__rows">
        {used.map((r) => {
          const key = r.id ?? r.name
          const subs = subsFor(r.id)
          const canOpen = subs.length > 0 || (r.id === 'messages' && !!toolsLine)
          const isOpen = openRow === key
          return (
            <li key={key} className={`ctxpop__row${isOpen ? ' is-open' : ''}`}>
              <button
                type="button"
                className="ctxpop__line"
                disabled={!canOpen}
                aria-expanded={canOpen ? isOpen : undefined}
                title={`${r.tokens.toLocaleString()} tokens · 占已用 ${pctOf(r.tokens, total)}`}
                onClick={() => setOpenRow(isOpen ? null : key)}
              >
                <span className="ctxpop__name">
                  {(r.id && CTX_ROW_LABEL[r.id]) || r.name}
                  {canOpen && <span className="ctxpop__caret" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>}
                </span>
                <span className="ctxpop__bar" aria-hidden="true">
                  <span className="ctxpop__barfill" style={{ width: `${total > 0 ? (r.tokens / total) * 100 : 0}%` }} />
                </span>
                <span className="ctxpop__num">{formatTokens(r.tokens)}</span>
              </button>
              {isOpen && (
                <div className="ctxpop__subs">
                  {subs.map((s) => (
                    <div key={s.name} className="ctxpop__sub" title={s.title ?? `${s.tokens.toLocaleString()} tokens`}>
                      <span className="ctxpop__subname">{s.name}</span>
                      <span className="ctxpop__num">{formatTokens(s.tokens)}</span>
                    </div>
                  ))}
                  {r.id === 'messages' && toolsLine && <p className="ctxpop__tools">按工具:{toolsLine}</p>}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {deferred.length > 0 && (
        <p className="ctxpop__note" title="这些工具只把名字放进了提示,schema 要用到时才加载 —— 不算在已用里">
          未进窗口(要用才加载):
          {deferred.map((r) => `${(r.id && CTX_ROW_LABEL[r.id]) || r.name} ${formatTokens(r.tokens)}`).join(' · ')}
        </p>
      )}
      <div className="ctxpop__foot">
        <span className="ctxpop__model">{data.model}</span>
        {compactBtn}
      </div>
    </div>
  )
}

/** 跑着时的「用了多久」—— 秒数在**这里**走钟,不在 App 里。
 *
 * ⚠️ 别再把它提回 App。它原先是 App 的 `nowTick` state,而 App 是 4300 行、104 个 useState 的
 *    单体:一个只喂状态栏一行的秒数,每 500ms 把整棵树重渲染一遍。实测一次 App 渲染 dev 下
 *    ~17ms、生产 ~1.1ms(e2e/labs/_dev-perf-probe.mjs),等于只要有会话在跑就常驻烧掉一截主线程,
 *    而且和打字抢同一个线程。放在这里,tick 只重渲染状态栏这一行。
 *
 * 依赖取 `startedAt` 而不是 tab id:换一条会话 = 换一个开始时刻,这个钟本来就该重起;
 * 而同一条会话里 startedAt 不变,tick 不会被无谓地重装。
 */
function useElapsedSec(running: boolean, startedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [running, startedAt])
  return running && startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0
}

/** 收工之后把满格的条子留在屏幕上多久(ms)。= CSS 那个 `width .5s` 过渡的时长再多一点点 ——
 *  推满 100% 这件事得**看得见**才算数,过渡还没跑完就把元素摘掉等于没推。 */
const COMPACT_DONE_HOLD_MS = 700

/** 整理记忆那根条子:读数(%)+ 还该不该显示。走钟的理由和 {@link useElapsedSec} 一模一样 ——
 * 别提回 App。
 *
 * `since` 为空时**不装 interval**:没在整理的时候这个组件一点都不该走钟。
 * 读数本身是纯函数(shared/compact-progress),这里只负责按 500ms 把"现在"推一格。
 *
 * 读数走**棘轮**(只增不减)而不是每 tick 重算:理由和 `since` 为什么要一起记,都在
 * {@link advanceCompactPeak} 的注释里 —— 那是纯函数,单测在 shared/compact-progress.test.ts。
 *
 * ── 收工那一段(2026-08-19)────────────────────────────────────────────────────
 * 曲线自己**封顶 95、永远走不到 100**(那是刻意的:一根走到 100% 却还在转的条子在说谎)。
 * 于是压完的瞬间只把元素摘掉的话,人看到的是"爬到九成就凭空消失" —— 用户报的正是这个读感
 * (他说"闪到 100%",而其实连 100% 都没画过)。所以:成功收工时把它推满 100%,停
 * {@link COMPACT_DONE_HOLD_MS} 再收。**失败不推**(`compactDoneAt` 只在成功时记,见 chat-log
 * 的 compacting 分支)。
 *
 * 停留期结束要靠一个**一次性定时器**把渲染推出去:此时 `since` 已经空了、500ms 那口钟停了,
 * 没人再来喊一次的话条子会一直挂在 100% 不走。
 *
 * 渲染期间写 ref 在这里是安全的:`advanceCompactPeak` 对同一个 `now` 幂等(累积的是 max),
 * 严格模式重跑一次结果一样。
 */
function useCompactBar(
  since: number | null | undefined,
  etaMs: number | null | undefined,
  doneAt: number | null | undefined
): { pct: number; show: boolean } {
  const [now, setNow] = useState(() => Date.now())
  const peak = useRef<CompactPeak>(NO_COMPACT_PEAK)
  useEffect(() => {
    if (!since) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [since])
  useEffect(() => {
    if (!doneAt) return
    const left = doneAt + COMPACT_DONE_HOLD_MS - Date.now()
    if (left <= 0) return
    const t = setTimeout(() => setNow(Date.now()), left + 30)
    return () => clearTimeout(t)
  }, [doneAt])
  peak.current = advanceCompactPeak(peak.current, since, now, etaMs ?? DEFAULT_COMPACT_ETA_MS)
  if (since) return { pct: peak.current.pct, show: true }
  return { pct: 100, show: !!doneAt && Date.now() - doneAt < COMPACT_DONE_HOLD_MS }
}

/** C1: inline status line in the composer row (fills the space between the model
 *  picker and the mode/send buttons): action · elapsed · live token while running,
 *  or a muted turn/session token summary once idle. Empty (but flexing) otherwise. */
export function StatusBar({ tab }: { tab: Tab }) {
  const elapsedSec = useElapsedSec(tab.running, tab.startedAt)
  const compact = useCompactBar(tab.compactingSince, tab.compactingEtaMs, tab.compactDoneAt)
  let content: ReactNode = null
  if (compact.show) {
    // 整理记忆(压缩上下文)期间通道上是全黑的 —— 没有工具、没有文字、几十秒一条消息都没有。
    // 这一支必须排在 `tab.running` **前面**:整理正是在跑着的时候发生的(running 同时为真),
    // 顺序反了就永远落进 running 那支、继续显示「AI 正在思考…」—— 那句话在这几十秒里是假的,
    // 而人看到一个转了一分钟不动的「思考中」只会以为卡死了(用户报的正是这段体验)。
    //
    // ⚠️ 条子的读数是**时间估计**,不是真实进度(见 shared/compact-progress 文件头)。
    //
    // 最后那 0.7 秒是**收工停留**(compact.show 为真但 compactingSince 已空,见 useCompactBar):
    // 条子推满 100%,文案换成"整理好了"、转圈收掉 —— 停留期里还写"正在整理"就是说反了。
    const done = !tab.compactingSince
    content = (
      <>
        {!done && <span className="statusbar__spin spin spin--ring" aria-hidden="true" />}
        <span className="statusbar__action">{done ? '记忆整理好了' : '正在整理记忆…'}</span>
        <span
          className="statusbar__bar"
          role="progressbar"
          aria-label="整理记忆进度"
          aria-valuenow={compact.pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span className="statusbar__fill" style={{ width: `${compact.pct}%` }} />
        </span>
        <span className="statusbar__meta">{compact.pct}%</span>
      </>
    )
  } else if (tab.perms.length || tab.asks.length || planPending(tab)) {
    // 等人拍板(授权 / AskUserQuestion / ExitPlanMode 确认方案):turn 在技术上往往仍标着
    // running(见下一支),但球已经在用户脚下 —— 这里不能也画转圈,否则和"她还在自己跑"
    // 长得一模一样,人分不清是该等还是该看一眼。和标签条上 `.tab__dot--attention` 同一个
    // 信号同一个形状(那边的判断见 TabStrip:「优先于转圈:等授权时 running 往往仍为
    // true,不能被 loader 盖住」),直接复用那颗琥珀色呼吸点,不再起第二套样式。
    // ⚠️ ExitPlanMode 的方案不进 `tab.perms`(正文走 `tab.plan`,见 planPending 的注释),
    // 漏了 `planPending(tab)` 这一条就是本函数之前的病根:等方案确认期间条上仍走 running 那支。
    content = (
      <>
        <span className="tab__dot tab__dot--attention" aria-hidden="true" />
        <span className="statusbar__action">
          {tab.perms[0]?.title ?? tab.asks[0]?.questions[0]?.header ?? (planPending(tab) ? '等你确认方案' : '等待你回答')}
        </span>
      </>
    )
  } else if (tab.running) {
    // While running the status line stays「在做什么 · 用了多久」for everyone. The live
    // token count now lives on the timeline's「思考中… · Nk tokens」node (thinking tokens),
    // so we don't also show a turn-output count here — one number, one place, no clash.
    content = (
      <>
        <span className="statusbar__spin spin spin--ring" aria-hidden="true" />
        <span className="statusbar__action">{currentActivity(tab.items)}</span>
        <span className="statusbar__dot" aria-hidden="true">·</span>
        <span className="statusbar__meta">{elapsedSec}s</span>
      </>
    )
  } else if (tab.usage) {
    // 「tokens」这个词不写出来 —— 数字后面跟的本来就只可能是 token,一个 44px 的词说了
    // 四遍零信息(状态栏两次、思考节点两次)。换成 IconTokens 贴在数字**前**:后置会读成
    // "12.4k 个〔图标〕",前置才是"〔用量〕12.4k"。中文限定词「本次 / 本会话」留着,那是真信息。
    //
    // ⚠️ 每一段都包成显式的 <span>,而不是靠文本节点之间的空格断开 —— .statusbar__meta 是
    //    inline-flex(靠 gap 排版,空白文本节点在 flex 里根本不生成盒子),而 flex 的
    //    align-items:center 是这里唯一能让 13px 图标和数字精确对中的办法:svg 是替换元素、
    //    没有基线,靠 vertical-align 调只能凑一个在某个字号下碰巧好看的魔数。
    //
    // 窄了按**整段**让位(先丢「本会话」,再丢「本次」),不截半截、也不跟左边按钮抢宽度 ——
    // 机制见 styles.css 的 .statusbar__meta--usage。分隔点归第二段,跟着它一起走。
    content = (
      <span className="statusbar__meta statusbar__meta--usage">
        <span className="statusbar__seg">
          <span>本次</span>
          <span className="statusbar__tok">
            <IconTokens />
            {formatTokens(tab.usage.turnTokens)}
          </span>
          {tab.usage.turnCostUsd > 0 && <span>({formatCost(tab.usage.turnCostUsd)})</span>}
        </span>
        <span className="statusbar__seg">
          <span className="statusbar__dot" aria-hidden="true">
            ·
          </span>
          <span>本会话</span>
          <span className="statusbar__tok">
            <IconTokens />
            {formatTokens(tab.usage.sessionTokens)}
          </span>
          {tab.usage.sessionCostUsd > 0 && <span>({formatCost(tab.usage.sessionCostUsd)})</span>}
        </span>
      </span>
    )
  }
  return (
    <div className="statusbar" role="status" aria-live="polite">
      {content}
    </div>
  )
}


// ─────────────────────────────────────────────────────────────────────────
// ComposerDraft/ComposerApi/ResendConfirm/Composer 搬进来了(P3-2 第 7 刀,cluster E2)——
// composer 那一行的界面原子(AttachMenu/ModelPicker/AccountChip/McpChip/StatusBar/
// ContextGauge/SendStopButton)上一刀(cluster E1)已经先落地在这个文件里,Composer 本体
// 这才跟得过来,不然它对那些原子的调用会变成 chat-views.tsx 反向 import App.tsx。
// ─────────────────────────────────────────────────────────────────────────

/**
 * 眼前那份对话记录。
 *
 * ⚠️ 不能直接 `querySelector('.chat__log')` —— **每个标签都渲染一份**,不活跃的用
 * display:none 藏着,而 querySelector 给的是 DOM 里的第一个。认 data-focus-region 这个
 * 属性:它只挂在活跃的那一份上(见 ChatLog),本来就是"键盘认得的那块区域"的契约。
 *
 * 导出:App 自己的 ⌘F 落点逻辑(find-chat 那条路)也要用同一份判断,不能各写一遍
 * (P3-2 第 7 刀,随 revealWaitingCard 一起搬过来的时候发现的)。
 */
export const activeChatLog = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('.chat__log[data-focus-region="chat"]')

/**
 * 每块时间线最近去过哪一条、那一刻的光标。鼠标点一下、Tab 到一颗按钮上、⌘J 跳上一个链接,都只有
 * 焦点过去,光标不动。
 */
const wentTo = new WeakMap<HTMLElement, { row: string; point: PointAddr | null }>()
const noteWentTo = (e: SyntheticEvent<HTMLElement>): void => {
  const row = (e.target as Element).closest('.chat__row')?.getAttribute('data-row')
  if (row) wentTo.set(e.currentTarget, { row, point: pointOf(e.currentTarget) })
}

/** 焦点停在哪一条。用 closest:它可能在那一条**里面**(⌥M c f 把它送进了分叉菜单),也算在那一条上。 */
const focusedRow = (log: HTMLElement): string | null => {
  const row = commandFocus()?.closest('.chat__row')
  return row && log.contains(row) ? row.getAttribute('data-row') : null
}

/**
 * 「这一条」是哪一条 —— `w`、↑↓、⌥H、⌥M c c、⌥M c f 问的都是它。null = 哪儿都没停过。
 *
 * 去过一条之后光标没动过、焦点也还在,说的就是那一条;不然是光标那一条。
 *
 * 焦点在输入框里时**只认光标,点过哪一条不算**:那一下多半是为了选字、点开一张卡,焦点一走屏幕上
 * 就没有痕迹了,过半天按 ⌥M c c 复制的却是它,人想不到。光标是一步步走过去的,回到对话里它还在那儿。
 */
export function cursorRow(log: HTMLElement): string | null {
  const point = pointOf(log)
  const went = wentTo.get(log)
  return went && went.point === point && went.row === focusedRow(log) ? went.row : (point?.row ?? null)
}

const roundsOf = new WeakMap<HTMLElement, readonly ChatSection[]>()
/**
 * 这块时间线里的对话,一轮一份,提问在最前面。「这一轮」要问它,不能在 DOM 里圈:长对话只画眼前那一截,
 * 一轮比那一截长时头尾不在里头,圈出来的「最后一条」是画着的最后一条。
 */
export const roundsIn = (log: HTMLElement): ChatItem[][] =>
  (roundsOf.get(log) ?? []).map((s) => (s.user ? [s.user, ...s.body] : [...s.body]))

/** 带复制按钮的那种:她说完了的一段话。 */
export const copyable = (it: ChatItem): it is Extract<ChatItem, { kind: 'assistant' }> =>
  it.kind === 'assistant' && !it.streaming && !!it.text.trim()

/**
 * 把时间线末尾那张"正等你答"的卡摊回眼前 —— 输入框上方那条提示条点了走这里。
 * 权限卡、澄清向导共用同一个 `.perm-inline .perm-card` 选择器,谁在最后面就摊出谁,
 * 不需要区分调用方是为哪张卡按的(2026-08-20:澄清向导内联化之后并入这个函数)。
 *
 * 内联化换来的唯一一笔新账就是**可发现性**:滚上去看历史时卡在屏幕外,而 agent 那头正
 * 卡着等。这个函数就是那笔账的偿还,和方案那条 `planWaiting` 是同一种东西。
 *
 * `focus()` 而不只是 `scrollIntoView()`:落上焦点之后卡上那几记裸键才轮得到 perm / ask 层,
 * 于是「点提示 → 直接按 y」是连贯的一条路,不必再摸一次鼠标。
 *
 * 导出给 `⌥M j a`。返回焦点真落进去了没有 —— 那条路上卡可能还没画出来,得再试。
 */
export function revealWaitingCard(): boolean {
  const card = activeChatLog()?.querySelector<HTMLElement>('.perm-inline .perm-card')
  if (!card) return false
  card.scrollIntoView({ block: 'center', behavior: 'smooth' })
  focusCard(card)
  return card.contains(document.activeElement)
}

/**
 * App 递给输入区的那些「对外动作」。**整块的身份必须稳定**(App 里用 useMemo 建一次,
 * 内部转发到一个每次渲染更新的 ref)—— 否则 <Composer> 的 memo 形同虚设,6 份输入区会
 * 跟着 App 的每一次渲染全部重渲染。和 App 里的 `stateRef` 是同一套路子。
 */
export interface ComposerApi {
  /** 发一轮。文本/图片/附件由输入区自己攒,发完它自己清空。 */
  send: (text: string, images: ImageInput[], atts: Attachment[]) => void
  patchTab: (id: string, fn: (t: Tab) => Tab) => void
  /** 取下一个聊天条目 id —— 计数器在 App 的 idCounter ref 上,全局唯一。 */
  nextItemId: () => number
  /** 往某条会话里追加一条通知气泡(上传跳过的文件走这条)。 */
  notice: (tabId: string, text: string, level: 'info' | 'warn' | 'error') => void
  lightbox: (im: ImageInput) => void
  cycleMode: () => void
  compact: () => void
  openDevInfo: () => void
  openPlanDoc: () => void
  interrupt: (tabId: string) => void
  /** C2:改写重发之前 dry-run 一遍回退,拿到要动的文件清单(和 ↩ 菜单里那张确认页同一份数据)。 */
  rewindPreview: (uuid: string) => Promise<import('../../shared/agent').RewindPreview>
  /** C2:分叉 + 回退 + 用新文本重问。返回 false = 没分叉成,输入框里的字别清。 */
  resend: (uuid: string, text: string, images: ImageInput[], atts: Attachment[]) => Promise<boolean>
  /** C1 的「取消改写」:撤掉改写态(压暗跟着消失),输入框里填回去的原文也一并清空。 */
  cancelEdit: () => void
}

/**
 * C2 的确认页 —— 改写后的提问发出去之前,先把「会回退掉哪些文件」摆出来。
 *
 * **和 ↩ 菜单里那张是同一张**:`.rewind__confirm` / `.rewind__files` / `.rewind__note` /
 * `.rewind__actions` 整套类名原样复用,只换了挂的地方(输入框上方,不是气泡角标下面)。
 * 不做第二套 UI 是刻意的 ——「要回退这些文件」在这个应用里只该有一种长相,两种的话人得
 * 分别学两遍,而且哪天改了文案必然只改一处。
 *
 * ⚠️ 它**不是**弹窗:这一步没有阻塞任何东西(agent 没在等),人完全可以先滚上去再看一眼
 *    自己改的是哪一条。做成模态反而会把那一眼堵死。
 */
function ResendConfirm({
  uuid,
  onPreview,
  onCancel,
  onConfirm
}: {
  uuid: string
  onPreview: (uuid: string) => Promise<import('../../shared/agent').RewindPreview>
  onCancel: () => void
  onConfirm: () => void
}) {
  const [preview, setPreview] = useState<import('../../shared/agent').RewindPreview | null>(null)
  useEffect(() => {
    let alive = true
    void onPreview(uuid)
      .then((p) => {
        if (alive) setPreview(p)
      })
      .catch(() => {
        if (alive) setPreview({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '无法计算改动,请稍后再试。' })
      })
    return () => {
      alive = false
    }
  }, [uuid, onPreview])
  // 焦点接到主按钮上(同 RewindMenu 的 pick):按钮是**数完改动**才画出来的,所以等得久一点。
  useEffect(() => {
    focusSoon('.qedit-confirm .btn:not(.btn--ghost)', 4000)
  }, [])
  const hasFiles = !!preview?.canRewind && preview.filesChanged.length > 0
  return (
    <div className="qedit-confirm">
      {!preview ? (
        <div className="rewind__confirm">
          <p className="rewind__confirm-head">正在计算改动…</p>
        </div>
      ) : (
        <div className="rewind__confirm">
          <p className="rewind__confirm-head">
            {hasFiles ? (
              <>
                将新建一个分支对话重新提问,并移除 <b>{preview.deletions}</b> 行、新增 <b>{preview.insertions}</b> 行,涉及{' '}
                {preview.filesChanged.length} 个文件:
              </>
            ) : (
              // 没有可回退的改动**不是错误**:这条提问之后她可能只是读了几个文件。
              // 所以这一支照样能确认 —— 分叉重问本身仍然成立。
              <>将新建一个分支对话重新提问。{preview.error ?? '这条提问之后没有需要回退的文件改动。'}</>
            )}
          </p>
          {hasFiles && (
            <ul className="rewind__files">
              {preview.filesChanged.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
          <RewindNote preview={preview} forked />
          <div className="rewind__actions">
            <button type="button" className="btn btn--ghost" onClick={onCancel}>
              取消
            </button>
            <button type="button" className="btn" onClick={onConfirm}>
              {hasFiles ? '重新提问并回退' : '重新提问'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** 侧问(SideChat)的答案:和时间线同一套 markdown 管线。模块级常量 = 引用稳定。 */
const renderSideAnswer = (text: string): ReactNode => (
  <ReactMarkdown remarkPlugins={mdRemark(text)} rehypePlugins={MD_REHYPE} components={MD_COMPONENTS}>
    {text}
  </ReactMarkdown>
)

/**
 * 输入区 —— **每个会话一份**,非活跃的那几份用 display:none 藏着(和 ChatTimeline 同一套办法)。
 *
 * 为什么状态在这里、不在 App:
 *   ① 手感。`input` 原先是 App 的 state,而 App 是 4300 行、104 个 useState 的单体 ——
 *      每敲一个字符,整棵树重渲染一遍。实测(e2e/labs/_dev-perf-probe.mjs)每键 JS 开销
 *      dev 17.4ms / 生产 1.1ms;dev 下流式推送时 p95 到 73.6ms,这就是"打字要转一会才上屏"。
 *      状态下沉之后,敲键只重渲染这一份输入区,App 完全不参与。
 *   ② 隔离。改之前 input / pendingImages / attachments 都是 App 级的**单份**,而清空只发生在
 *      handleSend 里 —— 于是在 A 会话打一半字、贴张图、@ 一个文件,切到 B 会话时它们全跟过去。
 *
 * ⚠️ 为什么是「每个会话一个真实的 textarea」,而不是一个 textarea + 切标签时换 value:
 *    textarea 上挂着一批**跟着元素走的状态**,程序化换 value 会毁掉它们 ——
 *    撤销历史(undo-ring.ts,一个框一份,被外部换过值就作废)、光标位置、
 *    长草稿自身的滚动位置、以及 IME 组合态(正打着拼音时切标签会掉字)。
 *    各自一个元素,这四样全是白送的;共用一个元素,四样都得自己重新实现,而且都实现不全。
 */
export const Composer = memo(function Composer({
  tab,
  projectId,
  accountRefreshKey,
  active,
  models,
  modelNote,
  modelDefaultId,
  nextEngine,
  kbNow,
  isMac,
  planWaiting,
  permWaiting,
  askWaiting,
  pendingKey,
  editingUuid,
  voiceButton,
  voiceBanner,
  api,
  inputRef,
  setValueSink,
  attachSink,
  swoopSink,
  mentionOpenRef,
  carryFocusRef,
  draftsRef,
  recentPaths,
  harnessId,
  recentSlash,
  hotSlash,
  onSlashUsed,
  suggestPause,
  modes,
  engineCaps
}: {
  tab: Tab
  /** 这条会话落在哪个项目里 —— 只用于给拖入的文件归类(项目内 → 相对路径引用)。 */
  projectId: string
  /** 转给 <AccountChip> 当 useResolvedMainAccount 的 refreshKey——见调用处的注释。 */
  accountRefreshKey?: unknown
  active: boolean
  models: ModelChoice[]
  /** 模型菜单里那句提醒 —— 原样转给 <ModelPicker>,见那儿的 `note`。 */
  modelNote?: string
  /** 「对话」槽位的模型 —— 转给 <ModelPicker> 的 `defaultId`。 */
  modelDefaultId?: string
  /** 项目换过引擎没有、这段还在不在原来那个上(live-engines.ts)—— 账号标签要用。 */
  nextEngine?: NextTurnEngine['state']
  kbNow: Record<KeybindAction, string>
  isMac: boolean
  planWaiting: boolean
  /** 有一条权限请求等着答、而那张卡在屏幕之外(见 App 里的 permWaiting)。 */
  permWaiting: boolean
  /** 同一件事,澄清向导那份(见 App 里的 askWaiting)。 */
  askWaiting: boolean
  /** 「跳到等你答复的那张卡」此刻的键,画成人看的样子(`⌥M j a`)。空串 = 没绑,三条提示都不写。 */
  pendingKey: string
  /** C1:这条会话里正在改写的那条提问的 rewind uuid(不在改写就是 null)。发送语义因它而变。 */
  editingUuid: string | null
  /** 语音按钮/状态条只给活跃的那份(非活跃传 null —— 身份稳定,memo 才拦得住)。 */
  voiceButton: ReactNode
  voiceBanner: ReactNode
  api: ComposerApi
  /** App 侧那个「当前输入框」的 ref:活跃的这份把自己的 textarea 挂上去。 */
  inputRef: RefObject<HTMLTextAreaElement | null>
  /** 同上,但挂的是写入口 —— App 要把活跃这份换成另一份草稿(进出改写)时用。 */
  setValueSink: RefObject<Dispatch<SetStateAction<string>>>
  /** 同上,但挂的是「把一个项目文件挂成附件」—— helm 那条「@ 进对话」的落点。 */
  attachSink: RefObject<(path: string, isDir?: boolean) => void>
  /** 「在当前对话里找」的入口,由活跃的那份 <ChatTimeline> 登记 —— 输入框里的 ⌃S 走它。 */
  swoopSink: RefObject<(mine?: boolean) => void>
  /** 同上,报「@ 引用菜单开着没有」—— 给 App 里那条「录音中按 Esc」让路用。 */
  mentionOpenRef: RefObject<boolean>
  /** 切会话时要不要把焦点接过来(App 置位,切进来的这份用掉后清零)。 */
  carryFocusRef: RefObject<boolean>
  /** 各条对话没发出去的草稿。挂载时从这儿取初值,每次渲染写回 —— 它活得比这次挂载久。 */
  draftsRef: RefObject<Map<string, ComposerDraft>>
  /**
   * **这个项目**最近碰过的文件(最近的在最前,见 renderer/frecency.ts)—— `@` 补全的排序
   * 加权。缺席 = 没有这份数据,按老顺序排。
   *
   * ⚠️ 必须是**引用稳定**的(App 那边包了 useMemo):这个组件是 memo 过的,每次渲染换一个
   * 新数组的话,5 份藏着的输入区会跟着 App 每次渲染一起重渲染。
   */
  recentPaths?: readonly string[]
  /**
   * 这条会话跑在哪台引擎上(项目级绑定,App 那边用 harnessIdForProject 解出来)。
   * 只有一个用处:`/` 冷启动时按引擎去取缓存 —— 远端那台的命令表和本机的不是一回事。
   */
  harnessId?: string
  /**
   * `/` 补全的排序加权(最近用过的在最前)。**全局一份,不按项目分格** —— 命令是操作习惯,
   * 不是项目数据(同 M-x 的 recentCommands,和上面 recentPaths 那条相反)。
   */
  recentSlash?: readonly string[]
  /**
   * 该挂火苗的那几条命令名(**按使用次数**取的前三,算在 App 里)。
   *
   * ⚠️ 和上面 `recentSlash` 不是一回事,别图省事拿它顶替:排序吃"最近",记号吃"多"。
   * 用户 2026-09-17 的原话「挂火苗的应该是高频使用的,不是最近使用的」。
   * ⚠️ 引用要稳定(App 那边包了 useMemo),理由同 recentPaths。
   */
  hotSlash?: ReadonlySet<string>
  /** 刚选中了一条命令 —— 往上报一声,由 App 落盘。 */
  onSlashUsed?: (name: string) => void
  /**
   * 按**此刻**的账号用量,灰字该不该暂停(全局一份,App 算;null = 不暂停)。
   * ⚠️ 引用要稳定(App 那边按内容 useMemo),理由同 recentPaths。
   */
  suggestPause?: SuggestPause | null
  /**
   * 这条会话的引擎提供哪几个模式 —— 原样转给 <ModelPicker>(见那儿的 `modes`)。
   * ⚠️ 引用要稳定:App 传的是描述表里那份常量数组(`ENGINES[…].modes`)。
   */
  modes?: readonly AgentMode[]
  /**
   * 这条会话绑的 harness 的控制能力 —— 转给 <ModelPicker> 的 `caps`,侧问给不给也看它。输入区在 HarnessCapsContext
   * 的 Provider 外面(Provider 只包时间线),所以走 prop。⚠️ 引用要稳定:App 传的是 caps 表里那份对象
   * 或 DEFAULT_HARNESS_CAPS 常量(capsForProject)。
   */
  engineCaps?: Pick<HarnessCaps, 'setModel' | 'setEffort' | 'setMode' | 'sideQuestion'>
}) {
  // 初值从 App 的草稿表取 —— 这份输入区会随 tab 一起卸载(切项目、常驻名额淘汰),
  // 而草稿必须活过那次卸载。useState 的初值函数只在挂载时跑一次,正好。
  const saved = draftsRef.current.get(tab.id)
  const [input, setInput] = useState(() => saved?.input ?? '')
  // 粘贴/拖入的图片,随下一轮一起发出去(多模态输入)。
  const [pendingImages, setPendingImages] = useState<ImageInput[]>(() => saved?.images ?? [])
  // 作为下一轮上下文的附件(「+」菜单 / @ 引用)。项目文件按路径引用(让 AI 自己 Read),
  // 上传的文本文件在发送时内联。
  const [attachments, setAttachments] = useState<Attachment[]>(() => saved?.atts ?? [])
  // 每次渲染把最新的草稿写回去(写 ref,不触发任何渲染)。空了就把这条删掉,别让表长胖。
  // 「空不空」和 ⌘⇧T 顶不顶掉空标签是同一个判据(blank-tab.ts),别在这儿另写一份。
  const draftNow: ComposerDraft = { input, images: pendingImages, atts: attachments }
  // 这条会话篮子里待发的评论条数(diff 上留的,见 review-comments.ts)—— 发送键亮不亮要看它。
  const reviewCount = useReviewComments(tab.id).length
  if (draftHasContent(draftNow)) {
    draftsRef.current.set(tab.id, draftNow)
  } else {
    draftsRef.current.delete(tab.id)
  }
  /**
   * 「她猜你下一句」的灰字(数据见 Tab.suggestion)。空串 = 不画。
   *
   * 画法是**借 placeholder**,不是叠一层 overlay:灰字本来就该在"框空着"时才出现,和
   * placeholder 的显隐条件一模一样;折行、字体、内边距也天然和真正打出来的字对齐 —— overlay
   * 要自己同步这三样,放大态 / 换皮 / 改字号任何一处没跟上就错位。
   *
   * 不画的情形:框里有任何东西(字 / 图 / 附件)、这一轮还在跑、正在改写一条旧提问
   * (那时发出去的语义是"替换那一条",一句"接着往下说"的猜测放在那儿是误导)。
   */
  const composerIdle = !input && pendingImages.length === 0 && attachments.length === 0 && !tab.running && !editingUuid
  /**
   * 灰字的额度闸(shared/prompt-suggest-gate.ts):过了设置里那条线就不画灰字,改在同一个位置写原因 ——
   * 灰字本来在哪儿,「为什么没有」就写在哪儿。两个来源:此刻的用量(全局)、这段进程起来时就被关了
   * (`tab.suggestGate`,额度回落 / 调高线之后它也不会恢复,不说一句看起来就是坏了)。
   * 此刻过线时连已经到手的那条灰字也不画:界面说「暂停」,就别再冒一条出来。
   */
  const suggestOff = !!suggestPause || tab.suggestGate === 'off'
  const ghost = composerIdle && !suggestOff ? (tab.suggestion ?? '') : ''
  const pauseHint = composerIdle && suggestOff ? suggestPauseHint(suggestPause ?? null, tab.suggestGate === 'off') : ''
  /**
   * 行内补全**当前开着的是哪一个源**(`@` 项目文件 / `/` 斜杠命令),以及它咬住的那个 token。
   *
   * 两个源共用一格 state、一个菜单、一套键盘导航 —— 它们天然互斥(`/` 只在第一个 token 内
   * 成立),而"同时弹两个菜单"是没有意义的一个态。判据在 inline-complete.ts(纯函数,单测
   * 在 inline-complete.test.ts);这儿只剩 UI 那半边:防抖查询、渲染、焦点与滚动。
   */
  const [complete, setComplete] = useState<{ kind: 'slash' | 'file'; trigger: Trigger } | null>(null)
  /** `@` 那一支(= 老代码里的 `mention`)。菜单/取消链/mentionOpenRef 的判断都按它来。 */
  const mention = complete?.kind === 'file' ? complete.trigger : null
  const slash = complete?.kind === 'slash' ? complete.trigger : null
  /** `@` 的**文件**候选(主进程排好的那一份)。别的源各有各的一格,合并在 mentionResults。 */
  const [mentionFiles, setMentionFiles] = useState<string[]>([])
  /** `@` 的**文件夹**候选(fs.findDirs,和文件同一趟防抖)。 */
  const [mentionDirs, setMentionDirs] = useState<string[]>([])
  /**
   * `@` 的另外三源(git ref / 待办 / 最近会话)——**整张表**,不按查询词取。
   *
   * 和文件那两源反过来:这三样加起来也就几十条,一次拿全之后每次按键在本地筛(mergeMentions),
   * 比每个字母来一趟 IPC 便宜得多,也不用防抖。取的时机是**这块输入框第一次打开 `@`**
   * ——不是挂载时:一个窗口里常驻五块 composer,挂载时取就是五份没人看的表(含一次可能很慢的
   * `agent.sessions()`:那份记录躺在跑这个项目的机器上,远程引擎要过隧道)。
   */
  const [mentionExtras, setMentionExtras] = useState<MentionItem[]>([])
  const [optActive, setOptActive] = useState(0)
  /**
   * 刚被 Esc 关掉的那个 token(形如 `3:notes` = 起点 + 查询词,见 inline-complete 的 triggerKey)。
   *
   * ⚠️ 没有它,**Esc 关不掉候选列表** —— 而且看不出是没关掉:onKeyDown 里 setComplete(null)
   * 之后,Chromium 紧接着为这同一记 Esc 补发一次 `select`(它把 textarea 的选区重置了),
   * onSelect 拿着没变的正文重算,菜单原地又开回来。实测(e2e/labs/_big-diag.mjs):按下之后
   * defaultPrevented 已经是 true、菜单个数却还是 1,**收起态和放大态一模一样** ——
   * 也就是说这条 Esc 从写下来那天起就没真生效过,只是没人盯着菜单看第二眼。
   *
   * 对「Esc 让输入框失焦」那条更狠:正文里只要留着一个 @token,那记 Esc 永远先被候选列表
   * 吃掉(onKeyDown 里候选那支排在失焦前面),焦点就再也 Esc 不出去了。
   */
  const completeOffRef = useRef<string | null>(null)
  /** ⌥P / ⌥N 正翻着的那一摞(composer-history.ts)。发出去、切对话、进出改写就丢掉,下次重新拍。 */
  const historyRef = useRef<HistoryWalk | null>(null)
  useEffect(() => {
    historyRef.current = null
  }, [active, editingUuid])
  // C2:改写后按了发送 —— 确认页(文件清单)正摊在输入框上方,等一记「重新提问」。
  const [asking, setAsking] = useState(false)
  // 「岔开问一句」面板(SideChat)。null = 关着。状态住在 side-chat-store(按 tab.id),
  // **不在这儿的 state 里**:切项目 / 常驻名额淘汰都会卸载这份输入区,面板和问答不该跟着没
  // (理由见 side-chat-store.ts 头注)。
  // 引擎不支持侧问时当它没开着(换引擎之前开的那块也收起来),问答留在 store 里,换回来还在。
  const canSide = engineCaps?.sideQuestion ?? true
  const sideOpen = useSide(tab.id)
  const side = canSide ? sideOpen : null
  const btwBlocked = !canSide && parseBtw(input) !== null
  const openSide = useCallback((q: string) => openSideIn(tab.id, q), [tab.id])
  const closeSide = useCallback(() => {
    closeSideIn(tab.id)
    // 收起后光标回主输入框 —— 人是从这儿岔出去的,也该回到这儿接着写。
    taRef.current?.focus()
  }, [tab.id])
  // 有文件正悬在输入区上方(给一圈高亮:光标变个样子太细,拖着东西的人看不见)。
  const [dragOver, setDragOver] = useState(false)
  // 放大态(微信那颗角标)。**每个会话各存各的**(tab.id 为键)—— 理由在
  // composer-expand.ts 的头注。
  const big = useComposerBig(tab.id)
  // 放大态**这一刻**有没有真的把发送键吞掉。只有"发送键恰好是裸回车"时才吞 ——
  // 改绑成 ⌘⏎ 的人,放大只是把框拉高,他的发送键一直好使(见 bigSwallowsSend)。
  const swallowSend = big && bigSwallowsSend(kbNow['send'])
  // IM 那记 ⌘⏎(非 mac 是 Ctrl+⏎):不用展开输入框,永远只换行、不发送(见 modEnterSig
  // 头注)。只在它不巧就是发送键本身时才生效 —— 那种情况下这记键已经是发送了。
  const modEnter = modEnterSig(isMac)
  const modEnterIsNewline = modEnter !== kbNow['send']
  // emacs 的 `C-j`(可改绑,见 store.ts 的 insert-newline)。同 modEnterIsNewline 那条
  // 一样的守卫:发送键要是被改绑成了这同一个签名,发送该赢,不然这条会在那种情况下
  // 把"发送"悄悄变成"只换行"——没有任何提示的行为改变。
  const insertNewlineIsDistinct = kbNow['insert-newline'] !== kbNow['send']
  // ⌘⇧⏎(非 mac 是 Ctrl+Shift+⏎):不管展没展开,永远发送(见 forceSendSig 头注)。
  // 补的正是放大态下键盘够不到发送 —— 守卫和 modEnterIsNewline 那条同一个理由:发送键
  // 要是不巧就被改绑成了这同一个签名,下面 `sig === kbNow['send']` 那支已经在发了,
  // 这条让路,不然会在那种情况下把一次发送误记成两次。
  const forceSend = forceSendSig(isMac)
  const forceSendIsDistinct = forceSend !== kbNow['send']
  // 角标 title 与放大态占位符上的三句话。发送键改绑之后它们跟着变(不许写死"回车")——
  // forceSend 的键帽单独传,理由见 bigCopy 头注:那个模块不依赖任何 UI,画键帽的活
  // 都在调用方做。
  // 展开/收起那条命令(⌘E)的键帽同理按实际绑定画;清空了就传空串,三句话里不提它。
  const toggleBig = kbNow['toggle-composer-big']
  // 发送键也清得空:那时一直是发送的就剩 forceSend 那一条。
  const copy = bigCopy(
    kbNow['send'] || forceSend,
    (sig) => formatSignature(sig, isMac),
    formatSignature(forceSend, isMac),
    toggleBig ? formatSignature(toggleBig, isMac) : ''
  )
  const taRef = useRef<HTMLTextAreaElement | null>(null)
  /**
   * 正在问「存成密钥?」的那一次(设计文档)。两条来路:
   * 粘贴的内容像 token(`value` 是那段原文)/「+」菜单「提供密钥…」(`value` 缺席)。
   * `sel` 是那一刻的光标区间 —— 卡片答完要把 `⟦secret:名字⟧`(或原文)插回那儿。
   * ⚠️ 原文只在这格 state 里待到卡片关掉,不进草稿表(draftsRef)。
   */
  const [secretAsk, setSecretAsk] = useState<{ value?: string; name: string; sel: [number, number]; error?: string } | null>(null)
  /** 替人往草稿里写一段,光标停在它末尾。走 `replaceIn` 而不是 setInput:⌃/ 撤得回来,之前的历史也还在。 */
  const insertAtSel = (sel: [number, number], text: string): void => {
    const ta = taRef.current
    if (!ta) return setInput((prev) => prev.slice(0, sel[0]) + text + prev.slice(sel[1]))
    ta.focus()
    replaceIn(ta, sel[0], sel[1], text)
  }
  const currentSel = (): [number, number] => {
    const ta = taRef.current
    return ta ? [ta.selectionStart ?? input.length, ta.selectionEnd ?? input.length] : [input.length, input.length]
  }
  // @候选列表自己的滚动容器 —— 高亮跟着键盘挪的时候得知道滚谁(下面那条 effect),
  // ⌃V/⌥V 翻页也得知道翻谁(onKeyDown 里那半段,和 helm.tsx 同一个道理)。
  const mentionMenuRef = useRef<HTMLDivElement | null>(null)
  // 改写态一撤(点了「取消改写」、或者切走之后 App 那边清了),确认页跟着收 ——
  // 留着的话它会指着一个已经不存在的 uuid,按下去是一次莫名其妙的分叉。
  if (!editingUuid && asking) setAsking(false)
  // Esc 收确认页。归 INLINE 档:它是长在输入区里的一小片东西,比任何面板都内 ——
  // M-x 面板开着时按 Esc 该先关面板。**只在它开着时返回 true**,否则这条会话只要挂在
  // DOM 上就永远吃掉每一记 Esc(同 ChatTimeline 那条 clearMark 的教训)。
  // ⚠️ 只收确认页,**不撤改写态本身** —— 那是「取消改写」那颗按钮的事。一记 Esc 同时干掉
  //    两层,人按下去看到的是"我刚填回来的原文连同改写意图一起没了",而它并不可撤销。
  // ⓘ Esc 不再收起放大态(2026-12-15 用户定的):展开/收起归 ⌘E,Esc 归「让输入框失焦」——
  //    后者**不在这条链上**,在 textarea 的 onKeyDown 里兜底,理由见那处注释。
  useCancelable(
    CANCEL_LEVEL.INLINE,
    () => {
      if (!asking) return false
      setAsking(false)
      return true
    },
    active
  )
  // 渲染期直接写 ref(和 App 里 kbRef / stateRef / itemsRef 同一个写法):它不参与渲染,
  // 只是给 App 里那条「录音中按 Esc」在事件发生时读。
  if (active) mentionOpenRef.current = complete != null

  // 活跃的这份把自己登记给 App —— 快捷键聚焦(onFocusInput)、新标签自动聚焦、语音落字、
  // 空会话的示例词填充、进出改写换草稿,这几条都在 App 里,它们要作用在"当前这份"上。
  // 刻意**不在 cleanup 里清空**:切标签时会先跑完所有 cleanup 再跑所有 effect,清空会和
  // 新活跃那份的登记打架;而恰好有一份是活跃的,谁活跃谁覆盖就够了。
  useEffect(() => {
    if (!active) return
    inputRef.current = taRef.current
    setValueSink.current = setInput
    attachSink.current = (path, isDir) => addAttachment(pathAttachment(path, isDir === true))
    // 焦点接力(见 App 里 carryFocusRef 的注释):切走的那份被 display:none 藏起来时焦点会
    // 掉回 body,由切进来的这份接手。用掉就清零 —— 置位方只置不清,清零是消费方的事。
    if (carryFocusRef.current) {
      carryFocusRef.current = false
      taRef.current?.focus()
    }
  }, [active, inputRef, setValueSink, attachSink, carryFocusRef])

  /**
   * `/` 的候选池。
   *
   * 优先用**这条会话自己**听到的那份(`tab.commands`,引擎在 init / commands_changed 时报上来,
   * 见 main/agent-translate.ts);它是 `undefined` 说明这条会话还一轮都没跑过 —— 那就退回上一次
   * 记下来的那份(main/commands-cache.ts,按引擎分格)。
   *
   * ⚠️ `undefined` 和 `[]` 在这里是两回事,且这个区别是**一路留到这儿**的:`[]` = 这台引擎确实
   *    一条命令都没有,该照实弹不出东西;`undefined` = 还没听说过,拿缓存顶上。要是把它俩混成
   *    一个,冷启动敲下 `/` 就会"什么都不弹",而那和"这引擎没命令"在屏幕上长得一模一样。
   * ⚠️ 缓存是**懒取**的(菜单开着才问):5 份常驻输入区会同时挂载,挂载即取 = 5 趟没人看的 IPC。
   * ⚠️ 缓存那一格的 `null` 是**第三种状态**:「还没问过盘」。它和"问过了,是空的"(`[]`)必须
   *    分开 —— 下面那句空态提示只在**确定**池子是空的时候才说得出口,否则 IPC 回来之前会闪
   *    一下"这个引擎还没报过命令清单",而其实只是我们还没问完。
   */
  const slashOpen = slash != null
  const [cachedCommands, setCachedCommands] = useState<SlashCommandInfo[] | null>(null)
  useEffect(() => {
    if (tab.commands || !slashOpen) return
    let alive = true
    void window.api.agent.commandsCache(harnessId).then((list) => {
      if (alive) setCachedCommands(list)
    })
    return () => {
      alive = false
    }
  }, [tab.commands, slashOpen, harnessId])
  const slashToken = slash?.token ?? null
  /** 候选池;`null` = 这一刻还不知道(会话没报过 + 缓存还没问回来)。 */
  const slashPool = tab.commands ?? cachedCommands
  const slashResults = useMemo(
    () => (slashToken == null || slashPool == null ? [] : rankSlashCommands(slashToken, slashPool, { recent: recentSlash })),
    [slashToken, slashPool, recentSlash]
  )
  /**
   * 池子**确定**是空的时候,菜单位置上说的那句话。
   *
   * 为什么非得有:池子空 = 一行都不画,而屏幕上"这个引擎还没报过命令清单"和"这个功能坏了"
   * 长得一模一样(2026-09-18 用户报的就是这个:敲 `/` 没反应,而代码是好的 ——
   * `e2e/labs/_slash-empty-diag.mjs` 复现了两种 profile 的差别)。
   *
   * ⚠️ 两种空要说两句话:`tab.commands` 是 `[]` = 这条引擎**报过**、就是没有命令(发一百句话
   *    也不会变),让人去"发一句话再试"是在骗他跑一趟。
   * ⚠️ **只在池子空时说**。池子有货、只是查询词没命中(`/zzz`)什么都不说 —— 我们手里这份
   *    可能是过时的缓存,拿它去否定用户打的字会是个会说谎的提示(同 `slashArgHint` 那条)。
   */
  const slashEmptyNote = useMemo(() => {
    if (!slashOpen || slashPool == null || slashPool.length > 0) return null
    return tab.commands
      ? '这个引擎报过命令清单,里面一条都没有。'
      : '这个引擎还没报过命令清单 —— 先发一句话,这段会话建起来之后再敲 `/`。'
  }, [slashOpen, slashPool, tab.commands])
  /**
   * 正文已经是 `/xxx ` 开头、光标跑到参数那一段了 —— 菜单这时**已经关了**(matchSlash 只在第一个
   * token 内成立),而这正是最需要提示的一刻:命令叫什么记住了,后面该填什么没记住。
   *
   * ⚠️ 不能用 textarea 的 `placeholder`:正文非空时它根本不显示,而这个场景下正文一定非空。
   * ⚠️ 认不出来的名字**什么都不显示**,不画红也不说"没这条命令" —— 命令表是引擎报的,我们手里
   *    这份可能还没更新(冷启动走的是缓存),拿它去否定用户打的字会是个会说谎的提示。
   */
  const slashArgHint = useMemo(() => {
    const m = /^\/([^\s]+)\s/.exec(input)
    if (!m) return null
    // 别名规则和发送计数那一路共用一份(`findSlashCommand`)—— 两份实现迟早分叉,
    // 而分叉的表现是"提示行认得 `/cost`,计数表却记不上",两边都不报错。
    const hit = findSlashCommand(slashPool, m[1])
    if (!hit || (!hit.argumentHint && !hit.description)) return null
    return hit
  }, [input, slashPool])

  // 换了查询词就回到第一条。(`@` 那边不在这儿重置 —— 它的结果来自一趟异步 IPC,重置点在结果
  // 回来的那一刻;提前重置的话,旧结果还挂在屏幕上而高亮已经跳走了。)
  useEffect(() => {
    setOptActive(0)
  }, [slashToken])

  // @ 引用的项目文件查询(防抖)。
  //
  // ⚠️ deps 盯的是 `mentionQuery` 这个**字符串**,不是 `mention` 那个对象:两个源合并成一格
  //    state 之后,每次 onSelect 都会造一个新的 Trigger 对象(start/end 一样但引用不同),
  //    盯对象就等于每挪一下光标重发一趟 IPC。
  const mentionQuery = mention?.token ?? null
  useEffect(() => {
    if (mentionQuery == null) return
    let alive = true
    const t = setTimeout(() => {
      void window.api.fs.findFiles(mentionQuery).then((r) => {
        if (alive) {
          // 「最近碰过的」在**同一命中档内**排前面 —— 和 `⌥M p f`/helm-mini 同一条规矩
          // (shared/path-match.ts 的 `RankOpts.recent`:弱信号,不跨档插队)。
          //
          // ⚠️ 是**回来之后本地重排**,不是给 `fs:find-files` 加个参数:那趟 IPC 是主进程
          //    在整棵树上跑的,而这两张表住在渲染层(它们是界面行为的记录,不是文件系统的
          //    事实)。重排的是已经筛出来的这几十条,`rankMatches` 又是打分那件事的**同一个
          //    出口** —— 于是同一个查询串在 @ 里和在 `⌥M p f` 里的顺序不会莫名其妙地不一样。
          // ⚠️ 这里**不分档、不画抬头**:@ 是行内补全,菜单只有几行高,没有放抬头的位置。
          //    多源之后次序由 mention-sources.ts 的 mergeMentions 统一定(仍然不画抬头)。
          setMentionFiles(recentPaths ? rankMatches(mentionQuery, r, r.length, { recent: recentPaths }) : r)
          setOptActive(0)
        }
      })
      // 文件夹和文件同一趟防抖、同一个查询词 —— 两次 IPC 不合并成一个是刻意的:目录表是从
      // 文件索引派生的(fs-core.ts 的 indexDirs),各走各的 limit 与钳位,合并只会让
      // `findFiles` 多出一个"顺便也给我目录"的开关,而那个开关将来会有第三个调用方误用。
      void window.api.fs.findDirs(mentionQuery).then((r) => {
        if (alive) setMentionDirs(r)
      })
    }, 100)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [mentionQuery])

  /**
   * `@` 的另外三源:第一次打开菜单时取一次,之后这块输入框的生命周期内不再取。
   *
   * ⚠️ 三趟各自落地、互不等待 —— `agent.sessions()` 在远程引擎上要过隧道读那台机器上的
   *    jsonl(可能几百毫秒起),让它拖住 git ref 就是"打了 `@` 之后菜单发呆"。
   * ⚠️ 取不到一律当**没有这一源**(空列表),不弹错、不报错:`@` 是顺手的补全,
   *    为它弹一条"读不到待办"的通知是本末倒置。
   */
  const mentionOpen = mention != null
  /** 这三源是给**哪个项目**取的(null = 还没取过)。换了项目要重取,否则 `@` 里列的是上一个
   *  项目的分支和待办 —— 那是"面板撒谎"里最难看的一种。 */
  const mentionLoadedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!mentionOpen || mentionLoadedRef.current === projectId) return
    mentionLoadedRef.current = projectId
    setMentionExtras([])
    /**
     * ⚠️ 守卫盯的是**这一趟取的是不是还算数**(项目没换),**不是"菜单还开着没有"** ——
     *    这是 2026-09-18 探针抓到的真缺陷:原来的写法在 effect cleanup 里把 `alive` 置 false,
     *    而 cleanup 在菜单一关就跑。git ref 和待办回得快(菜单还开着,进得来),而
     *    `agent.sessions()` 要扫那台机器上的 jsonl —— 它回来时菜单常常已经关了,于是结果被
     *    丢掉,而 `mentionLoadedRef` 又挡住了重取:**历史会话这一源永远不会出现**,
     *    且没有任何报错(屏幕上和"没有匹配的会话"一模一样)。
     */
    const add = (items: MentionItem[]): void => {
      if (mentionLoadedRef.current === projectId && items.length) setMentionExtras((prev) => [...prev, ...items])
    }
    void window.api.git.refs(projectId || undefined).then((r) => {
      if (!r.ok) return
      // 本地分支 → 远端 → 标签。同名的只留第一个(`main` 和 `origin/main` 名字不同,不会撞)。
      add(
        [...r.branches, ...r.remotes, ...r.tags].map((row) => ({
          kind: 'ref' as const,
          value: row.name,
          label: row.name,
          meta: row.subject
        }))
      )
    })
    void window.api.tasks.list().then((snap) => {
      const open = new Set(snap.workflow.active)
      add(
        snap.tasks
          // 回收站里的 state 还是 TODO —— 不排掉的话 `@` 菜单里会出现删掉的事(B4)。
          .filter((t) => open.has(t.state) && !isTrashedTask(t) && (!t.projectId || t.projectId === projectId))
          .map((t) => ({ kind: 'task' as const, value: t.title, label: t.title, meta: t.state }))
      )
    })
    // ⚠️ `agent.sessions()` 在主进程里按**当前项目**取(agent-ipc.ts 的 currentProjectDir),
    //    没有 projectId 参数。常驻的这几块 composer 都属于当前项目(App 里 residentTabs 是
    //    按项目 keep-mount 的),所以口径是对的 —— 但这条依赖别在别处复制。
    void window.api.agent.sessions().then((listing) => {
      add(
        listing.sessions.map((sn) => ({
          kind: 'session' as const,
          value: sn.title,
          label: sn.title,
          // id 一起带着:正文里写的那句会带上它,引擎回查时不必拿改写过的标题去比对
          // (见 mention-sources.ts 的 `mentionText`)。
          id: sn.id,
          // 记录路径优先 —— 有它她才**读得回来**(id 没有任何工具吃得下)。远程项目没有,
          // 那时 mentionText 自己退回写 id。
          ...(sn.transcriptPath ? { path: sn.transcriptPath } : {}),
          meta: relTime(sn.mtime)
        }))
      )
    })
  }, [mentionOpen, projectId])

  /** 五个源合并成屏幕上那一列。空 query 时逐字等于扩源之前的行为(见 mergeMentions)。 */
  const mentionResults = useMemo(
    () => (mentionQuery == null ? [] : mergeMentions(mentionQuery, mentionFiles, mentionDirs, mentionExtras)),
    [mentionQuery, mentionFiles, mentionDirs, mentionExtras]
  )
  /** 有候选摊着(`@` 或 `/`)。 */
  const menuOpen = (mention && mentionResults.length > 0) || (slash && slashResults.length > 0)

  // 高亮跟着 ⌃N/⌃P/↑↓ 挪的时候把它带进视野 —— 菜单固定 max-height + overflow-y:auto
  // (styles.css 的 `.mention__menu`),挪到看不见的那几行不会自己滚上来。同 minibuffer.tsx /
  // md-toc.tsx 那条 `.is-active` + `scrollIntoView({block:'nearest'})`,三处一个写法。
  useEffect(() => {
    mentionMenuRef.current?.querySelector('.mention__opt.is-active')?.scrollIntoView({ block: 'nearest' })
  }, [optActive, mentionResults, slashResults])

  /**
   * 收起候选菜单,而且**光标此刻停着的那个 token 不许再弹** —— 给「程序刚替人写了字」用。
   * 写值派发的 input 会同步来问一次,随后补发的 select 还会再问一次;翻出来的旧话恰好以
   * `/compact` 结尾时,不记这一笔就会弹出菜单,把下一记 ⌥P 吃掉。
   */
  function closeComplete(): void {
    const ta = taRef.current
    const hit = ta && matchAny(ta.value, ta.selectionStart)
    completeOffRef.current = hit ? triggerKey(hit.trigger) : null
    setComplete(null)
  }

  // 从光标之前的文本里重算「现在该开哪个源的菜单」。判据(以及 `@` 那条"不管前面是什么都弹"
  // 的来龙去脉)在 inline-complete.ts —— 那两个 matcher 是纯函数,单测钉着边界。
  function updateComplete(value: string, caret: number): void {
    const hit = matchAny(value, caret)
    if (!hit) {
      // 光标前面已经没有引导符了 —— 上一次 Esc 的效力到此为止。
      completeOffRef.current = null
      setComplete(null)
      return
    }
    // 这一个 token 刚被 Esc 关过就不许再开:Esc 之后 Chromium 补发的那次 select 正落在这儿
    // (见 completeOffRef)。改一个字或挪一下光标,身份就不同了,菜单照常回来。
    if (completeOffRef.current === triggerKey(hit.trigger)) return
    completeOffRef.current = null
    setComplete(hit)
  }

  /**
   * 选中一条 `@` 候选。**落地分两类**(判据在 mention-sources.ts 的 `mentionApply`,
   * 那儿写着为什么):
   *
   * · 文件 / 文件夹 —— @token 从正文里切掉,换成一枚附件 chip(纯 textarea 装不下行内的
   *   富文本 chip);光标回到切口处。
   * · git ref / 待办 / 最近会话 —— 它们是**句子里的一个词**,原地替换成一段文本,光标落在
   *   那段文本之后,人接着把这句话说完。
   */
  function selectMention(item: MentionItem): void {
    if (!mention) return
    const { start, end } = mention
    if (mentionApply(item.kind) === 'text') {
      const text = `${mentionText(item)} `
      if (taRef.current) noteMacroPick(taRef.current, start, end, text)
      insertAtSel([start, end], text)
    } else {
      notInMacro('从候选里挑的文件')
      insertAtSel([start, end], '')
      addAttachment(pathAttachment(item.value, item.kind === 'dir'))
    }
    closeComplete()
  }

  /**
   * 选中一条斜杠命令:把开头那段 `/xxx` 换成 `/name `,光标留在末尾。
   *
   * ⚠️ **不做成 chip**(和 `@` 相反,方案 §5.1)。理由是它俩根本不是一类东西:`@` 是往句子里
   * 插一个引用,原文那几个字删掉不可惜;而 `/name` 本身就是要发出去的**正文第一段**,引擎按
   * 字面量展开它。做成 chip 就得在发送时再拼回去,多一次"显示的和发出去的不一致"的机会。
   *
   * 末尾那个空格是有意的:大多数命令后面还要跟参数(argumentHint),而没有空格的话下一个字
   * 一敲,`matchSlash` 还咬着同一个 token,菜单会再弹一次。
   */
  function selectSlash(cmd: SlashCommandInfo): void {
    if (!slash) return
    const text = `/${cmd.name} `
    if (taRef.current) noteMacroPick(taRef.current, 0, slash.end, text)
    insertAtSel([0, slash.end], text)
    closeComplete()
    onSlashUsed?.(cmd.name)
  }

  /**
   * 粘贴 / 拖进来的一批文件(**图片和文件都收**,2026-08-18)。
   *
   * 原先这儿只调 `readImageFile`:拖一个 .ts 进来一点动静都没有 —— 那正是 CLAUDE.md 说的
   * "静默假成功是最坏的失效"。现在三条入口(拖 / 粘 / 「从电脑上传」)共用 file-intake 的
   * 同一个分类器,并且**没收下的每一个都要在这条会话里留一句话**。
   */
  async function takeFiles(files: FileList | File[]): Promise<void> {
    const got = await intakeFiles(files, window.api.files, projectId || undefined)
    applyIntake(got)
  }

  /**
   * 从**这个应用里**拖进来的一批文件(文件树的行、会话里的文件名;2026-08-19)。
   *
   * 刻意和上面那条汇到同一个分类器上:载荷是绝对路径,于是主进程照旧判类型、判在不在
   * **这条会话的**项目里。所以拖项目里的一张 png 进来会变成待发送图片,跨项目拖会内联成
   * 外部文本 —— 和从 Finder 拖同一个文件的结果一字不差(理由全文在 file-drag.ts 的头注)。
   */
  async function takePaths(paths: string[]): Promise<void> {
    if (!paths.length) return
    applyIntake(routePicked(await window.api.files.read(paths, projectId || undefined)))
  }

  /** 落点归位:图片进待发送区、文件变 chip、剩下那些出一句提示。 */
  function applyIntake(got: Intake): void {
    if (got.images.length) setPendingImages((prev) => [...prev, ...got.images].slice(0, IMAGES_CAP))
    for (const a of got.atts) addAttachment(a)
    const notice = skipNotice(got)
    if (notice) api.notice(tab.id, notice, 'warn')
  }

  // 加一个附件,按身份(路径 / 文件名)去重。上限 12。
  function addAttachment(a: Attachment): void {
    setAttachments((prev) => (prev.some((x) => attachmentKey(x) === attachmentKey(a)) ? prev : [...prev, a].slice(0, ATTS_CAP)))
  }

  // 「+」→「从电脑上传」:走系统对话框。图片进待发送图片行,文本文件变附件,
  // 二进制/超大的那些在这条会话里留一句人话提示。
  //
  // ⚠️ `window.api.files.pick()` 是个能开好几秒的系统对话框 —— 用户完全可能在它开着的时候
  //    切到别的会话。这几个 set* 是**这一份输入区自己的** state,组件实例绑死在 tab 上,
  //    所以图片一定落回发起上传的那条会话(通知也显式带 `tab.id`)。改成全局一份 + 按
  //    activeId 落地的话,这里就会把图片塞进用户切过去的那条会话。
  async function uploadFromComputer(): Promise<void> {
    const picked = await window.api.files.pick(projectId || undefined)
    if (!picked.length) return
    applyIntake(routePicked(picked))
  }

  /** 输入框里是 `/btw …` 就改道去侧问。回 true = 这一句到此为止,别再往主对话发。 */
  function divertBtw(): boolean {
    const btw = parseBtw(input)
    if (btw === null) return false
    if (canSide) {
      openSide(btw)
      setInput('')
      historyRef.current = null
    } // 不支持就原地留着字,为什么发不出去见 btwBlocked 那句
    return true
  }

  function handleSend(): void {
    // 篮子里的评论(diff 上留的)随这一条一起走 —— 输入框是空的也能只发评论。
    // ⚠️ 现取,不用渲染时那份:⌘⇧⏎ 可能在评论刚加进去、这份输入区还没重渲染时就按下了。
    const review = getComments(tab.id)
    if (!input.trim() && pendingImages.length === 0 && attachments.length === 0 && review.length === 0) return
    // `/btw …`(Claude Code 的手指记忆)改道去侧问,**不进主对话**。排在改写态前面:
    // 那是"往主线里发",而这一句压根不是给主线的。待发的图片 / 附件原样留着 ——
    // 侧问带不了它们,它们是给下一条正经消息的。
    if (divertBtw()) return
    // C2:改写态下,「发送」不是发送 —— 它会分叉对话并回退磁盘。这两件事都不该零确认地
    // 发生在一记回车上,所以先摊开文件清单(`asking`),真正的动作在 ResendConfirm 的按钮上。
    if (editingUuid) {
      setAsking(true)
      return
    }
    // 火苗的**第二个**计数入口:手打全名 `/compact` 直接回车 —— 没经过菜单,`selectSlash`
    // 那一路不会响。少了这一条,从不从菜单里挑的人一辈子看不到火苗(用户 2026-09-18 的现场)。
    // 查得到才记,理由见 `slashUsedOnSend` 的头注(打错字 / 这台引擎没有的命令一律不记)。
    const usedSlash = slashUsedOnSend(input, slashPool)
    if (usedSlash) onSlashUsed?.(usedSlash)
    // 斜杠命令不拼评论:`/compact` 后面接一段话会被当成命令参数。评论留在篮子里等下一条。
    const withReview = review.length > 0 && !input.trimStart().startsWith('/')
    api.send(withReview ? formatReviewMessage(review, input) : input, pendingImages, attachments)
    if (withReview) clearComments(tab.id)
    setInput('')
    historyRef.current = null
    setPendingImages([])
    setAttachments([])
    // 发的多是三两句话,放大是为了偶尔那篇长需求 —— 发完就该把屏幕还回去,不用留着展开态
    // 等下一次手动收(2026-09-15 用户要的)。收在这一处而不是分散到每条发送路径上:
    // 键盘发送(Enter/⌘⇧⏎)和点右下角按钮都过这个函数,一处改两条路都对。
    if (big) setComposerBig(tab.id, false)
  }

  /** 评论条上的「现在就发」:**只发评论**,输入框里打了一半的字、图片、附件原样留着 ——
   *  那是给下一条的。和发送键分开,是因为「发送」会把框里的东西一起带走,而点这颗的人
   *  想的只是"先把这几条评论交出去"。 */
  function sendReviewOnly(): void {
    const review = getComments(tab.id)
    if (!review.length) return
    api.send(formatReviewMessage(review), [], [])
    clearComments(tab.id)
  }

  /** C2:确认页上按下「重新提问」。分叉成了才清空输入区 —— 没成的话这段字是唯一的副本。 */
  async function confirmResend(): Promise<void> {
    if (!editingUuid) return
    // 确认页摊着的时候,框里的字还能改成 `/btw …`。
    if (divertBtw()) return setAsking(false)
    const ok = await api.resend(editingUuid, input, pendingImages, attachments)
    setAsking(false)
    if (!ok) return
    // 同 handleSend:这条路径也是"确实发出去了"。⚠️ 记在 `ok` 之后 —— 分叉没成的话这句话
    // 根本没发出去,记一笔就是在给一件没发生的事计数。
    const usedSlash = slashUsedOnSend(input, slashPool)
    if (usedSlash) onSlashUsed?.(usedSlash)
    setInput('')
    setPendingImages([])
    setAttachments([])
    // 同上 handleSend 那条:这条路径也是"确实发出去了",该一起收。
    if (big) setComposerBig(tab.id, false)
  }

  const pendingHint = pendingKey && `(${pendingKey})`

  return (
    <div
      className="pane__footer"
      // ⚠️ 这份输入区是**每个会话一份**(下面那个 display:none 就是藏起来的办法)——
      //    想用选择器抓「当前那份」里的东西,必须先按这条筛。textarea 上那个同名属性只罩得住
      //    输入框自己;composer__row 那一排按钮(模型 / 工作方式 …)在它外面,而 ⌥M m 组的落点
      //    正是那几颗 —— 漏了这一格的后果见 ACTIVE_COMPOSER 的头注。
      data-active={active ? 'true' : undefined}
      style={active ? undefined : { display: 'none' }}
    >
      {/* 方案在等你确认、但屏幕上看不见它(见 planWaiting)。压在输入框上面而不是弹窗:
          这一轮本来就卡着,不该再抢一次焦点,但也不能让人对着一个不动的会话干等。 */}
      {planWaiting && (
        <button className="planpeek" type="button" onClick={api.openPlanDoc}>
          <span className="planpeek__dot" aria-hidden="true" />
          <span className="planpeek__text">AI 给了一份方案,在等你确认</span>
          <span className="planpeek__cta">点开看看{pendingHint}</span>
        </button>
      )}
      {/* 同一条形状,换一个对象:权限卡在时间线末尾、而人翻到了上面。这条不做成弹窗的理由
          和上面那条一字不差 —— 这一轮本来就卡着,不该再抢一次焦点。
          **原样复用 `.planpeek` 的类名、不加修饰符**:它那身 warn 配色说的正是"这一轮卡着",
          而这条说的是同一件事。多造一个只为了区分"是谁在等"的颜色,读的人分不出来。 */}
      {permWaiting && (
        <button className="planpeek" type="button" onClick={revealWaitingCard}>
          <span className="planpeek__dot" aria-hidden="true" />
          <span className="planpeek__text">有一步需要你确认</span>
          <span className="planpeek__cta">去看看{pendingHint}</span>
        </button>
      )}
      {/* 同一条形状,第三个对象:澄清向导内联化之后(2026-08-20)也会卡在屏幕外等答。
          和权限卡共用 `revealWaitingCard`——两张卡都长在时间线末尾,摊回来是同一个动作。 */}
      {askWaiting && (
        <button className="planpeek" type="button" onClick={revealWaitingCard}>
          <span className="planpeek__dot" aria-hidden="true" />
          <span className="planpeek__text">AI 有问题在等你</span>
          <span className="planpeek__cta">去看看{pendingHint}</span>
        </button>
      )}
      {/* C1 的改写提示条 —— 压在输入框上方,和上面那两条同一个位置、同一个道理:
          输入框里突然多出一段你没打的字,得有句话说清它从哪儿来、发出去会发生什么。
          刻意**不用** `.planpeek` 那身 warn 配色:那说的是"这一轮卡着",而这儿什么都没卡,
          只是你在改一句话。用 accent —— 和被改的那条提问气泡的高亮同一个颜色。 */}
      {editingUuid && !asking && (
        <div className="qedit-bar">
          <span className="qedit-bar__text">正在改写上面那条提问 —— 发出后会新建一个分支对话,并把代码回退到它之前。</span>
          <button type="button" className="qedit-bar__x" onClick={api.cancelEdit}>
            取消改写
          </button>
        </div>
      )}
      {editingUuid && asking && (
        <ResendConfirm
          uuid={editingUuid}
          onPreview={api.rewindPreview}
          onCancel={() => setAsking(false)}
          onConfirm={() => void confirmResend()}
        />
      )}
      {side && <SideChat tabId={tab.id} active={active} onClose={closeSide} renderAnswer={renderSideAnswer} />}
      {/* 撞 5 小时额度后停着等:什么时候自动接着做、可以取消或现在就发(main/limit-resume.ts)。 */}
      {tab.autoResumeAt !== undefined && <AutoResumeBar tabId={tab.id} at={tab.autoResumeAt} />}
      {/* diff 上留的评论:只要篮子不空就挂着 —— 它们会拼在下一条消息后面,不能让人看不见。 */}
      <ReviewBasketBar storeKey={tab.id} onSendNow={sendReviewOnly} />
      {pendingImages.length > 0 && (
        <div className="composer__thumbs">
          {pendingImages.map((im, i) => (
            <div className="composer__thumb" key={i}>
              <img
                src={imageSrc(im)}
                alt="待发送图片"
                role="button"
                tabIndex={0}
                title="点击放大查看"
                onClick={() => api.lightbox(im)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    api.lightbox(im)
                  }
                }}
              />
              <button
                type="button"
                className="composer__thumb-x"
                aria-label="移除图片"
                onClick={() => setPendingImages((prev) => prev.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      {attachments.length > 0 && (
        <div className="composer__attachments">
          {attachments.map((a) => (
            <span className="composer__chip" key={attachmentKey(a)} title={a.kind === 'upload-text' ? a.name : a.path}>
              {/* 远程项目里拖进来的图片**不再进上面那行缩略图**(它的字节在 VM 里,主进程不搬,
                  见 files-ipc.ts 的 remotePicked / 设计文档 §3.6),只剩这一枚 chip。
                  所以图标必须认后缀 —— 不然一张图看起来和一份源码一模一样,人会以为拖丢了。
                  ⚠️ 判据用 shared/file-kind 那张**唯一的**后缀表,别在这儿写第二条正则。 */}
              {/* 文件夹那一档(`@` 的文件夹源)必须画文件夹图标:chip 上只有一个 basename,
                  `src/main` 和 `src/main.ts` 的名字看起来是同一个东西,图标是**唯一**能把
                  "这是一整块"说出来的地方。 */}
              {a.kind === 'project-dir' ? (
                <IconFolderGlyph />
              ) : a.kind === 'project-file' && fileKind(a.path) === 'image' ? (
                <IconImageGlyph />
              ) : (
                <IconFileGlyph />
              )}
              <span className="composer__chip-name">{a.kind === 'upload-text' ? a.name : baseName(a.path)}</span>
              {a.kind === 'upload-text' && a.truncated && <span className="composer__chip-note">节选</span>}
              <button
                type="button"
                className="composer__chip-x"
                aria-label="移除附件"
                onClick={() => setAttachments((prev) => prev.filter((x) => attachmentKey(x) !== attachmentKey(a)))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {mention && mentionResults.length > 0 && (
        <div className="mention__menu" role="listbox" aria-label="引用" ref={mentionMenuRef}>
          {mentionResults.map((item, i) => (
            <button
              // ⚠️ 必须用 `mentionKey` 而不是就地拼 —— 它同时是 `mergeMentions` 的去重键,
              //    同一个函数才保证这里拿到的 key 唯一(见它的头注,2026-09-18 那次现场)。
              key={mentionKey(item)}
              type="button"
              // 这一行是哪一源。屏幕上它由图标表达,而**探针只能看 DOM** —— 五个源混在一列里,
              // 没有这个属性就只能靠"名字长得像路径"去猜,那种断言坏了也照样绿。
              data-kind={item.kind}
              className={`mention__opt${i === optActive ? ' is-active' : ''}`}
              // mousemove 而不是 mouseenter:菜单是在鼠标**不动**的时候冒出来的,停在那儿的指针会立刻
              // 「进入」某一行、把高亮从第一条抢走,紧接着按 ⏎ 选中的就不是排第一的那条。只有鼠标
              // 真动了才跟(同 task-quickadd-fab.tsx 的 QuickOpt,真机探针抓到过)。
              onMouseMove={i === optActive ? undefined : () => setOptActive(i)}
              // mousedown (not click) + preventDefault: keep textarea focus so the
              // splice/refocus in selectMention lands, and beat the onBlur close.
              onMouseDown={(e) => {
                e.preventDefault()
                selectMention(item)
              }}
            >
              {/* 图标是这一列**唯一**在说"这条是哪一源"的东西 —— 菜单没有分档抬头(行内补全,
                  只有十行高),而"选中之后会发生什么"按源分两类(chip / 写进正文)。少了它,
                  一条分支名和一个同名文件在屏幕上一模一样。 */}
              {MENTION_ICON[item.kind]}
              <span className="mention__opt-name">{item.label}</span>
              {/* 路径要 rtl 截断保尾巴,一句人话不要(见 styles.css 那两个类的注释)。 */}
              {item.meta && (
                <span className={item.kind === 'file' || item.kind === 'dir' ? 'mention__opt-path' : 'mention__opt-meta'}>
                  {item.meta}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {/* `/` 斜杠命令。**复用 `@` 那套 `.mention__menu` 类**(位置、最大高度、滚动、高亮全一样)
          —— 两个菜单在屏幕上占的是同一格,长得不一样反而是缺陷。差别只有一处:命令要两行
          (名字 + 参数提示 / 描述),文件是一行。 */}
      {slash && slashResults.length > 0 && (
        <div className="mention__menu" role="listbox" aria-label="斜杠命令" ref={mentionMenuRef}>
          {slashResults.map((c, i) => (
            <button
              key={c.name}
              type="button"
              className={`mention__opt mention__opt--two${i === optActive ? ' is-active' : ''}`}
              onMouseMove={i === optActive ? undefined : () => setOptActive(i)} // 同上:不认 mouseenter
              // 同上:mousedown + preventDefault,别让 onBlur 抢在前面把菜单关掉。
              onMouseDown={(e) => {
                e.preventDefault()
                selectSlash(c)
              }}
            >
              <span className="mention__opt-line">
                <span className="mention__opt-name">/{c.name}</span>
                {c.argumentHint && <span className="mention__opt-hint">{c.argumentHint}</span>}
                {/* 火苗 = 「这条你常用」(用得最多的前三条,slash-match.ts 的 hotSlashNames)。
                    ⚠️ 读法要钉死:它说的**不是**"这条排在前面" —— 顺序本来就按最近用过排,
                       那样等于把顺序说了两遍。`title` 是它唯一的自我说明,别删。 */}
                {hotSlash?.has(c.name) && (
                  <span className="mention__opt-hot" title="你常用的命令之一">
                    <IconFlame size={12} />
                  </span>
                )}
                {/* 来源标签(比稿页 §六③:和 🔥 **并存**,🔥 画在它左边)。
                    ⚠️ 只画**证得出来的**那两档 —— 没有 `source` 的行(CLI 内置、以及用户
                       自己写在 `.claude/commands` 里的)一个字都不画,理由见
                       `SlashCommandInfo.source` 的头注:标错比不标坏。 */}
                {c.source && (
                  <span className="mention__opt-src">{c.source === 'plugin' ? '插件' : '技能'}</span>
                )}
              </span>
              {c.description && <span className="mention__opt-desc">{c.description}</span>}
            </button>
          ))}
        </div>
      )}
      {/* 池子空时那一句话 —— 不是一条候选,所以**不进** listbox:它没法选中,也不该被
          ⌃N/↑↓ 数进去(optCount 读的是 slashResults.length,这里天然是 0)。
          `role="status"` 而不是 `option`:它是一句解释,读屏软件该当播报读,不是当选项读。
          它和两张候选单占同一格,候选开着时让位 —— 盖住的话,回车选中的是一条看不见的。 */}
      {((btwBlocked && !menuOpen) || (slash && slashEmptyNote)) && (
        <div className="mention__menu mention__menu--note" role="status">
          {btwBlocked ? '这个引擎不支持侧问,这一句发不出去。去掉开头的 /btw,就是发进主对话。' : slashEmptyNote}
        </div>
      )}
      {voiceBanner}
      {/* 参数提示条。菜单关掉之后接着说完后半句("这条命令后面该填什么")。 */}
      {slashArgHint && (
        <div className="composer__slash-hint">
          <span className="composer__slash-hint-name">/{slashArgHint.name}</span>
          {slashArgHint.argumentHint && (
            <span className="composer__slash-hint-arg">{slashArgHint.argumentHint}</span>
          )}
          {slashArgHint.description && (
            <span className="composer__slash-hint-desc">{slashArgHint.description}</span>
          )}
        </div>
      )}
      {/* 占位符原先一行塞 5 条提示(@引用 / 粘贴图片 / 发送 / 换行 / 切模式),而占位符
          **打第一个字就消失** —— 最需要它的时候(正在输入)它不在,不需要的时候(空着)
          它占满一行。所以只留一条最不可猜的(@ 引用文件),其余全搬进 title:
          鼠标停一下就有,而且不跟内容抢位置。设置页里秘书那个输入框早就是这个做法。
          ⚠️「换行」那句原先写死成 `⇧Enter` —— 它其实是"除发送键之外的回车"(见下面
             onKeyDown:只拦 `kbNow['send']`,别的交给 textarea 默认)。所以按发送键的
             实际绑定推出来,改绑之后这句话才不会说谎。
          ⚠️ ⌘⏎(非 mac 是 Ctrl+⏎)是 2026-09-10 补的第二条换行路 —— 照主流 IM 的约定,不用
             先展开输入框。同一条纪律:只在它不巧撞上发送键本身时才在这句里念出来
             (modEnterIsNewline),见 composer-expand.ts 的 modEnterSig 头注。

          外面这层 `.composer__box` 干两件事:**放大角标的定位锚**,和**文件投放区**。两件
          事同一个理由 —— 它俩都该以"输入框自己"为界,而 `.pane__footer` 还装着图片行、
          附件行、改写提示条、@候选菜单和底下那排按钮,拿它当锚/当投放区都会大一圈。
          @候选菜单仍然以 footer 为锚(它是这层盒子的兄弟),不受影响。 */}
      <div
        className={`composer__box${dragOver ? ' is-dropping' : ''}`}
        /* ── `composer` 这一层的锚点(2026-09-04)────────────────────────────────
           ⚠️ **在这之前它一个锚点都没有** —— layer-report 的表里写着 `composer: 'composer'`,
              shared/commands.ts 里 send / cycle-mode / ⌘F 都声明属于这一层,而 DOM 里没有
              任何一处报得出它:焦点一进输入框,层栈就塌成 `['global']`。也就是说 composer
              是一个**登记了却从没活过**的层。
              没人发现是因为那 34 条命令里 31 条是 renderer-local(渲染层自己接,主进程本来
              就放行),另外两条 send / cycle-mode 压根不在主进程的 KEYBIND_CHANNELS 里
              (裸 Enter 不被拦正是靠这一条)—— 于是"层是死的"这件事一直没有可见后果。
              直到 ⌘F:它是这一层里**唯一**既有通道、又该由主进程投递的命令,层死着就表现为
              "在输入框里按 ⌘F 完全没反应",而那恰恰是最常用的那种按法(打着字想翻上面说过的话)。

           为什么挂在 `.composer__box` 而不是 `.pane__footer`:同上面那段注释里"放大角标的锚"
           和"文件投放区"的边界 —— footer 还装着附件行、@候选菜单和底下那排按钮,把它们
           一并算进 composer 层,语义上说的是另一件事。代价是站在发送键上按 ⌘F 不算数,
           而那不是任何人的按法。

           ⚠️ 不加 tabIndex:leader 的 j 组里没有 composer(没人 focusRegion 到这儿),
              而 layersForElement 只 `closest` 读属性、不 focus。加了反而多一个 Tab 停留点。
           ⚠️ 秘书那个输入框**不在这儿** —— 它是另一个组件,今天仍然报不出 composer 层。
              层定义说"主对话 / 秘书对话共用这一层",那半句到今天还是空的。 */
        data-focus-region="composer"
        // 投放区**只是输入框这一块**,不含底下那排按钮(2026-08-19 收窄):原先挂在
        // `.pane__footer` 上,于是"能松手"的范围一直延伸到 +、模式选择器、发送键那一行 ——
        // 高亮圈住的东西比人以为的大一圈,拖到发送键上松手也会变成附件,读起来像误触。
        // ⚠️ 收窄之后 footer 别处松手就没人拦了 —— 兜底在 main.tsx 的**窗口级**闸门(带
        //    Files 的 dragover/drop 一律 preventDefault),不然浏览器的默认动作是导航到那个
        //    文件,在 Electron 里就是整个界面被文件内容替掉、只能重启。
        // ⚠️ dragover 要 preventDefault **每一帧**(不是只在 dragenter),否则这块不算投放
        //    目标、drop 压根不来。判 `hasFiles` 是为了拖一段选中的文字进来时不亮高亮 ——
        //    那种 drop 该交给 textarea 自己插入文本。
        onDragOver={(e) => {
          // 两种来源同一个待遇:OS 拖进来的文件,和应用自己那些文件行(file-drag.ts)。
          if (!hasFiles(e.dataTransfer) && !hasInternalFileDrag(e.dataTransfer)) return
          e.preventDefault()
          // 内部拖拽是"再引用一次"而不是"移走" —— 不写这句,光标会显示成移动箭头。
          e.dataTransfer.dropEffect = 'copy'
          if (!dragOver) setDragOver(true)
        }}
        // 只在真的离开输入框时收高亮:dragleave 在子元素之间穿梭时也会来一发,
        // `relatedTarget` 还在里面就不算离开(不判的话高亮会一路闪)。
        onDragLeave={(e) => {
          const to = e.relatedTarget
          if (to instanceof Node && e.currentTarget.contains(to)) return
          setDragOver(false)
        }}
        onDrop={(e) => {
          setDragOver(false)
          // 内部拖拽先判:它同时带着一份 text/plain(给应用外的落点用),不在这儿
          // preventDefault 的话那串路径会被 textarea 当普通文本插进正文。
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
        <textarea
          ref={taRef}
          className={`chat__input${big ? ' is-big' : ''}${ghost ? ' has-ghost' : ''}`}
          // ⚠️ 每个会话都渲染一份输入框(不活跃的 display:none 藏着)—— 想用选择器抓"当前
          //    那个"必须按这条筛,否则 querySelector 会拿到藏起来的那份,focus()/输入静默失效。
          //    和 .chat__log 的 data-focus-region 是同一个坑、同一种解法(见 ChatTimeline)。
          data-active={active ? 'true' : undefined}
          // 放大态下换一句占位符:回车的意思**变了**,而这是唯一能在原地把它说出来的位置
          // (角标的 title 要鼠标停上去才有)。微信也正是这么做的。
          // 灰字暂停的原因只顶替折叠态那句:放大态那句讲的是「回车换了意思」,比它要紧。
          placeholder={ghost || (big ? copy.placeholder : pauseHint || '描述你想要的效果…(@ 引用文件)')}
          title={[
            '@ 引用文件',
            '图片和文件都能粘贴 / 拖进来',
            // ⌘⇧⏎ 不管展没展开都能发送(forceSendSig,2026-09-15)。放大态下裸回车被换行
            // 占了(bigSwallowsSend),这就是**唯一**一条键盘能到的发送路;折叠态下是常规
            // 发送键之外多的一条路,两条并排列出。发送键本身不巧就是它时不重复念一遍。
            swallowSend
              ? `${formatSignature(forceSend, isMac)} 发送(或点右下角按钮 / 先收起输入框)`
              : `${boundKeyLabel(kbNow['send'], isMac)}${
                  forceSendIsDistinct ? ` / ${formatSignature(forceSend, isMac)}` : ''
                } 发送`,
            // ⌘⏎ 不巧是发送键本身时(用户把发送改绑成了它)就不重复念一遍 —— 那句已经在
            // 上面的"发送"里说过了,这里再提一次会变成自相矛盾的"⌘⏎ 换行"。
            modEnterIsNewline
              ? `${formatSignature(newlineSig(big, kbNow['send']), isMac)} / ${formatSignature(modEnter, isMac)} 换行`
              : `${formatSignature(newlineSig(big, kbNow['send']), isMac)} 换行`,
            `${boundKeyLabel(kbNow['cycle-mode'], isMac)} 切模式`
          ].join(' · ')}
          rows={2}
          value={input}
          onChange={(e) => {
            setInput(e.target.value)
            updateComplete(e.target.value, e.target.selectionStart ?? e.target.value.length)
          }}
          onSelect={(e) => updateComplete(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
          onBlur={() => setComplete(null)}
          // 放大态下右键收起输入框(占位符上写着,微信也是这样)。
          // ⚠️ 代价说清:放大态下右键**换不出系统的复制/粘贴菜单**了。收得下这个代价,是因为
          //    ① 只发生在放大态,收起态右键照旧;② 复制粘贴在这个框里有 ⌘C/⌘V 和整条 emacs
          //    杀死环(⌃K/⌃Y…)两套入口,不靠那个菜单。收起态不拦 —— 那才是常态。
          onContextMenu={(e) => {
            if (!big) return
            e.preventDefault()
            setComposerBig(tab.id, false)
          }}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files)
            if (files.length) {
              e.preventDefault()
              void takeFiles(files)
              return
            }
            // 整段就是一个像凭据的串 → 先问要不要存成密钥(用户 2026-11-09 拍板的「识别后询问」)。
            // 判据在 shared/secret-handles.ts 的 looksLikeSecret:贴一大段日志夹着 token 不拦。
            const t = e.clipboardData.getData('text/plain')
            if (looksLikeSecret(t)) {
              e.preventDefault()
              const ta = e.currentTarget
              setSecretAsk({ value: t.trim(), name: suggestSecretName(t), sel: [ta.selectionStart, ta.selectionEnd] })
            }
          }}
          onKeyDown={(e) => {
            // 候选列表的导航优先于 send/cycle-mode(Enter/Tab 是"选中这一条",不是发送)。
            // `@` 和 `/` 共用这一整块 —— 只有"选中之后干什么"不同(pick)。
            // IME 组合态不拦截,交给下方发送逻辑判断。
            const optCount = complete?.kind === 'slash' ? slashResults.length : mentionResults.length
            const pick = (): void => {
              // ⚠️ 取到的可能是 undefined:候选是**几路异步各自落地**的(文件 / 目录 / 另外
              //    三源),高亮停在第 7 条时列表缩短到 3 条,这一记回车就会摸空。宁可不动。
              if (complete?.kind === 'slash') {
                const cmd = slashResults[optActive]
                if (cmd) selectSlash(cmd)
              } else {
                const item = mentionResults[optActive]
                if (item) selectMention(item)
              }
            }
            if (complete && !e.nativeEvent.isComposing) {
              // ⌃G(可改绑)和 Esc 同一个意思 —— Emacs 里候选弹出来时 C-g 就是关掉它。
              if (e.key === 'Escape' || eventSignature(e.nativeEvent) === kbNow['cancel']) {
                // ⚠️ **刻意留在本地,没有收编进取消链**(2026-08-14)。
                // 它是元素作用域的:只有焦点在这个输入框里、且候选列表正开着时才有意义,
                // 而那两个条件在 DOM 里天然成立(这是 textarea 自己的 onKeyDown)。
                // 挂到全局链上就要手写"焦点在不在 composer 里"的守卫,比留在这儿更容易错。
                // 它也不会和别人打架:候选列表开着时,不可能有浮层拿着焦点。
                e.preventDefault()
                // 记住"这个 token 被关过" —— 少了这一行,紧随其后的那次 select 会把菜单原地
                // 开回来,等于这条 Esc 白写(见 completeOffRef 的注释,那是实测出来的)。
                completeOffRef.current = triggerKey(complete.trigger)
                setComplete(null)
                return
              }
              if (optCount > 0) {
                // ⌃V/⌥V(page-down/page-up):翻这块候选列表,而不是翻它上面的整条会话。
                // ⚠️ 必须 `e.stopPropagation()`,不能只 `preventDefault()` —— `useEmacsPaging`
                // (emacs-scroll.ts)挂的是 window 上那道 keydown 监听,只要这记键冒得上去,
                // App.tsx 里那份"会话翻页"照样会跑一遍,表现就是"候选列表分明开着,⌃V 却把
                // 上面的会话翻走了"。helm.tsx 的 onKey 是同一个坑、同一个解法。
                // 翻的是**高亮**,不是滚动条(2026-09-20 改;原先是 `pageBy(mentionMenuRef)`)。
                // 只推 `scrollTop` 的话 `optActive` 原地不动,翻下去再按一记 ⌃N,高亮从第 1 条
                // 变第 2 条、上面那个 scrollIntoView 把菜单拽回顶部 —— ⌃V 和 ⌃N 各记一份
                // "当前在哪儿"。helm 和 magit 是同一个 bug,同一天一起修的。
                const pageDir = pageScreenDir(e.nativeEvent)
                if (pageDir && mentionMenuRef.current) {
                  e.preventDefault()
                  e.stopPropagation()
                  const box = mentionMenuRef.current
                  const tops = [...box.querySelectorAll<HTMLElement>('.mention__opt')].map(
                    (r) => r.getBoundingClientRect().top
                  )
                  const span = pageSpan(box)
                  setOptActive((i) => pageRowIndex(tops, i, pageDir, span))
                  return
                }
                // ↑↓ 或 ⌃N/⌃P(list-nav.ts,三处候选列表同一个判断)。这里在 textarea 里,
                // ⌃N/⌃P 本来是"上/下一行" —— 只有候选列表开着时才接管,平时打字不受影响。
                const nav = listNavKey(e.nativeEvent)
                if (nav) {
                  e.preventDefault()
                  setOptActive((i) => moveActive(i, nav, optCount))
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  pick()
                  return
                }
              }
            }
            // Esc = 让输入框失焦(2026-12-15 用户定的;原先是"收起放大态",那件事归 ⌘E 了)。
            // ⓘ **刻意不登记进取消链**,放在这里兜底:取消链挂在 window 捕获阶段,有人认领
            //    (录音中 = 丢掉这段话、草稿纸 / magit / 回显区那句话…)就 stopPropagation,这一记
            //    根本到不了 textarea;只有**谁都不认**时才落到这儿。登记成 INLINE 的话它会排在
            //    「录音中按 Esc」(RUNNING)前面,对着输入框说话时 Esc 就丢不掉录音了。
            // ⓘ 候选列表开着时上面那支先吃掉 —— 第一记关列表,第二记才失焦。
            // ⓘ 焦点落回 body(不送去对话记录):用户要的就是"离开输入框",去哪儿由他下一记决定。
            if (e.key === 'Escape' && !e.nativeEvent.isComposing && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
              e.preventDefault()
              e.currentTarget.blur()
              return
            }
            // 采用灰字:裸 Tab 或裸 →。只认这两记、且一个修饰键都不带 —— ⇧Tab 是切模式
            // (cycle-mode 的默认绑定),⌥→/⌘→ 是按词/按行移动。框是空的,→ 本来就无处可移,
            // Tab 本来是把焦点挪出输入框:灰字在的时候把它借走,和 Claude Code / 各家 IDE 的
            // 行内补全同一个手感。
            // ⚠️ **发送键不在这里** —— 框空着时发送键照旧走下面那条(空内容发送是空操作),
            //    灰字永远不会被一记回车发出去。插入走 execCommand,理由同 modEnter 那支的注释。
            if (
              ghost &&
              !e.nativeEvent.isComposing &&
              (e.key === 'Tab' || e.key === 'ArrowRight') &&
              !e.shiftKey &&
              !e.altKey &&
              !e.metaKey &&
              !e.ctrlKey
            ) {
              e.preventDefault()
              document.execCommand('insertText', false, ghost)
              return
            }
            // 发送 / 切模式走可改绑签名(设置→快捷键);IME 组合态回车不误发送。
            const sig = eventSignature(e.nativeEvent)
            // IM 那记 ⌘⏎(非 mac 是 Ctrl+⏎):不管有没有展开输入框,一律只换行、不发送。
            // ⚠️ **必须自己插这个 `\n`,不能指望浏览器默认动作** —— 裸回车 / ⇧⏎ 的默认动作
            // 确实是插入换行,但带 ⌃/⌘ 的回车不是:textarea 对 Ctrl/Meta+Enter 的默认动作
            // 是**什么都不做**(实测,composer-big-probe.mjs 的 CB11 第一版就是栽在"以为
            // 默认动作会兜底"上)。
            // ⚠️ 插入这一步用 `execCommand('insertText')`,别手写 `setInput` + rAF 里补一次
            // `setSelectionRange` —— **第二版**就是栽在这儿:
            // rAF 落在下一帧,而自动化(以至于打字够快的真人)紧接着敲下一个字符落在
            // *这一帧*,于是新字符插在光标还没被挪到的旧位置上,字就错行了(实测
            // "第一行\n行第二" —— 字符是对的,顺序是乱的)。execCommand 走的是浏览器
            // 自己那条编辑指令:它同步把光标摆对、同步发一次原生 input 事件,上面
            // 那个 onChange 照单全收(setInput / updateComplete 都不用在这儿重写一遍)。
            // 撤销历史照样认得它(undo-ring.ts 听的是那记 input),算单独一步。
            // 必须排在下面"发送"分支之前:modEnterIsNewline 已经排掉了唯一的
            // 冲突(发送键被改绑成这个组合的人)。
            if (modEnterIsNewline && sig === modEnter) {
              e.preventDefault()
              document.execCommand('insertText', false, '\n')
              return
            }
            // emacs 的 `C-j`——换行并缩进,不发送(store.ts 的 insert-newline)。和上面 modEnter
            // 那支只差带不带这一行的缩进;同样走 execCommand,它才能同步把光标摆对,见那段注释。
            if (insertNewlineIsDistinct && sig === kbNow['insert-newline'] && !e.nativeEvent.isComposing) {
              e.preventDefault()
              const ta = e.currentTarget
              document.execCommand('insertText', false, newlineIndent(ta.value, ta.selectionStart))
              return
            }
            // ⌥P / ⌥N:翻这段对话里发过的话(composer-history.ts)。候选菜单开着时不接。
            // ⚠️ 只看 isComposing,不看 keyCode 229:mac 的 ⌥N 是死键,那一记可能也带 229。
            const older = sig === kbNow['composer-history-prev']
            if ((older || sig === kbNow['composer-history-next']) && !menuOpen && !e.nativeEvent.isComposing) {
              e.preventDefault()
              // 框里摆着的是那条旧消息,翻走了再发,就成了拿别的话去改写它。
              if (editingUuid) {
                takeArg() // 前面按过 ⌃U 的话一起收掉,不然接着打的数字会被它吃掉
                return message('正在改写这条旧消息,翻不了发过的话')
              }
              historyRef.current = flipHistory(e.currentTarget, historyRef.current, tab.items, older ? 1 : -1)
              noteMacroStep(older ? 'composer-history-prev' : 'composer-history-next', 1, usedArg())
              closeComplete()
              return
            }
            // ⌘⇧⏎:不管展没展开,一律发送(见 forceSendSig 头注)。放在换行那两支之后、
            // `swallowSend` 判断之前——它是**发送**,不是换行,和上面两支不同族;守卫
            // (forceSendIsDistinct)同一个理由:发送键不巧被改绑成这同一个签名时,下面
            // `sig === kbNow['send']` 那支已经在处理了,这里让路,不然一次按键会数成两次发送。
            if (forceSendIsDistinct && sig === forceSend && !e.nativeEvent.isComposing) {
              e.preventDefault()
              noteMacroStep('send', 1)
              handleSend()
              return
            }
            // 放大态下那记裸回车**原样落给 textarea**(= 换行),不 preventDefault、也不往下
            // 走 emacs 那族(它们对裸回车一概不认,走下去只是白跑一遍)。这就是微信那句
            // 「展开后回车换行」的全部实现。见 bigSwallowsSend:只吞裸回车这一种绑定。
            if (swallowSend && sig === kbNow['send']) return
            if (sig === kbNow['send']) {
              if (!e.nativeEvent.isComposing) {
                e.preventDefault()
                // 框空着时这记就是空操作(handleSend 对空内容直接 return)。展开输入框归 ⌘E
                // (toggle-composer-big),不再借空框的发送键(2026-12-15 用户定的)。
                noteMacroStep('send', 1)
                handleSend()
              }
            } else if (sig === kbNow['cycle-mode']) {
              e.preventDefault()
              noteMacroStep('cycle-mode', 1)
              api.cycleMode()
            } else {
              // ── emacs 那一族(2026-08-14)────────────────────────────────────────
              // 原先这儿写死的是 `e.metaKey && (key==='b'||key==='f')` → moveByWord。
              // 那两条现在是**正经命令**(forward-word / backward-word),所以:改得了绑定、
              // ⌥M h 描述得出来、M-x 里搜得到。同时白捡了同族的另外几条。
              //
              // ⚠️ 移动那半边只认 **macOS 的 Chromium 不管**的那几条:⌃F/⌃B/⌃N/⌃P/⌃A/⌃E
              //    在 mac 的文本框里是系统级绑定,浏览器自己就做了,我们再做一遍就是
              //    "一记按键走两格"。分发器对那些返回 false,于是这里不 preventDefault,
              //    原样落给浏览器。
              // ⚠️ 杀死环那半边(⌃K ⌃W ⌥W ⌃Y ⌥Y ⌥D)是我们自己实现的 —— 必须自己做,
              //    因为环要和编辑器、对话记录共用一份(在编辑器里 ⌃K,回输入框 ⌃Y 粘得出来)。
              // `⌃U 5` 里那个 `5` 先吃掉(理由同对话记录那边)。
              if (consumeArgDigit(e.nativeEvent)) {
                e.preventDefault()
                return
              }
              // ⌃S / ⌃R 单独问一次 —— 返回类型和上面那两族不同族(理由写在 emacs-keys.ts 的
              // isearchCommandFor 上)。⌃S = swoop **当前对话**(2026-12-25 用户要的:人多半就
              // 站在输入框里,要找的是上面说过的话);在输入框自己的字里逐字找是 ⌃R。
              const find = isearchCommandFor(e.nativeEvent, 'composer')
              if (find === 'isearch-forward') {
                e.preventDefault()
                swoopSink.current()
                return
              }
              if (find) {
                if (isearchBy(find, { kind: 'field', el: e.currentTarget })) e.preventDefault()
                return
              }
              const cmd = emacsCommandFor(e.nativeEvent, 'composer')
              if (cmd && runEmacsInField(cmd, e.currentTarget)) e.preventDefault()
            }
          }}
        />
        {/* 右上角那颗角标(照微信)。**两枚图标叠着放、靠 CSS 换**,不是在 JS 里按 hover
            state 切:hover 是纯表现,拿它去引起 React 重渲染的话,鼠标在角上进出一次就得
            重渲染整份输入区(而这份输入区正是 2026 年那次"打字要转一会才上屏"的现场,
            见组件头注 ①)。
            ⚠️ mousedown 里 preventDefault:不拦的话点角标会把焦点从输入框上抢走,于是
               "展开→接着打字"变成"展开→再点一次框→打字"。onClick 里再 focus() 一次是为了
               另一条路径(键盘 Tab 到它上面按空格/回车,那时焦点本来就该给回输入框)。 */}
        <button
          type="button"
          className="composer__grow"
          title={big ? copy.collapseTip : copy.expandTip}
          aria-label={big ? '收起输入框' : '展开输入框'}
          aria-pressed={big}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setComposerBig(tab.id, !big)
            taRef.current?.focus()
          }}
        >
          {/* 常态那道弧是**空的一个 span** —— 它由 CSS 的边框画出来,半径跟着框的圆角走
              (`.composer__grow-idle`)。换成图标就贴不住那个角了,理由写在那条规则上面。 */}
          <span className="composer__grow-idle" aria-hidden="true" />
          <span className="composer__grow-hot">{big ? <IconShrink size={14} /> : <IconGrow size={14} />}</span>
        </button>
        {/* 灰字的说明:它和平常的占位提示同色,不说一句的话读不出"这是她猜的、按 Tab 就能用"。
            aria-hidden:读屏那边 placeholder 本身会被念出来,键帽再念一遍是噪音。
            pointer-events:none(CSS)—— 它压在输入框上,不能挡住点进去打字。 */}
        {ghost ? (
          <span className="composer__ghosthint" aria-hidden="true">
            <span className="kbd kbd--wide">Tab</span>
            采用
          </span>
        ) : null}
      </div>

      <div className="composer__row">
        <AttachMenu
          onPickProjectFile={(p) => addAttachment({ kind: 'project-file', path: p })}
          onUpload={() => void uploadFromComputer()}
          onProvideSecret={() => setSecretAsk({ name: '', sel: currentSel() })}
        />
        {secretAsk && (
          <SecretCard
            name={secretAsk.name}
            nameEditable
            initialValue={secretAsk.value}
            error={secretAsk.error}
            onCancel={() => setSecretAsk(null)}
            onPastePlain={secretAsk.value !== undefined ? () => {
              insertAtSel(secretAsk.sel, secretAsk.value ?? '')
              setSecretAsk(null)
            } : undefined}
            onSubmit={(value, remember, name) => {
              const ask = secretAsk
              void window.api.agent.provideSecret(tab.id, name, value, remember).then((r) => {
                if (!r.ok) {
                  setSecretAsk({ ...ask, name, error: r.error })
                  return
                }
                setSecretAsk(null)
                insertAtSel(ask.sel, chipOf(r.name))
              })
            }}
          />
        )}
        {/* 还在原来的引擎上、用的是它自己的登录:没有账号可写,不画 —— 退回项目现在那个账号就写成别的引擎的了。
            下一句归新引擎:旧账号的章不算数,写项目现在那个。 */}
        {!(nextEngine === 'still' && !tab.acctId) && (
          <AccountChip projectId={projectId} refreshKey={accountRefreshKey} boundAccountId={nextEngine === 'handover' ? undefined : tab.acctId} />
        )}
        <ModelPicker
          models={models}
          note={modelNote}
          defaultId={modelDefaultId}
          value={tab.model ?? ''}
          onChange={(id) =>
            api.patchTab(tab.id, (t) => {
              if (t.model === id) return t
              // Mark the switch inline so the transcript shows where the model changed —
              // but only once a conversation is underway (no divider on an empty tab).
              const name = models.find((m) => m.id === id)?.name || id || 'Default'
              const items =
                t.items.length > 0
                  ? [...t.items, { id: api.nextItemId(), kind: 'model-switch' as const, model: name }]
                  : t.items
              return { ...t, model: id, items }
            })
          }
          effort={tab.effort ?? 'high'}
          onEffortChange={(e) => api.patchTab(tab.id, (t) => ({ ...t, effort: e }))}
          fast={!!tab.fast}
          onFastChange={(on) => api.patchTab(tab.id, (t) => ({ ...t, fast: on || undefined }))}
          mode={tab.mode ?? 'edit'}
          onModeChange={(m) => api.patchTab(tab.id, (t) => ({ ...t, mode: m }))}
          allowAll={!!tab.allowAll}
          // 只发请求,不本地先改:状态以主进程回来的 `session-allow-all` 事件为准(手机那头拨的
          // 也是这条事件到这儿),本地先改的话 IPC 失败时界面会说一句假话。
          onAllowAllChange={(on) => void window.api.agent.setAllowAll(tab.id, on)}
          // ⚠️ 键位提示**从这里传进去**,不在 ModelPicker 里写死。原先「编辑模式」独立按钮的
          //    title 和菜单标题各写了一份 "Shift+Tab" / "⇧ + tab",而占位符那句是动态读
          //    kbNow 的 —— 用户一旦改绑 `cycle-mode`,那两处就开始说谎(而且是三处提示
          //    互相矛盾)。「编辑模式」按钮已经删掉、折进了这颗的菜单底部(§5.2)。
          cycleHint={boundKeyLabel(kbNow['cycle-mode'], isMac)}
          modes={modes}
          caps={engineCaps}
        />
        <McpChip tabId={tab.id} projectId={projectId} layer={tab.layer} onPatch={(fn) => api.patchTab(tab.id, fn)} />
        <StatusBar tab={tab} />
        <ContextGauge tab={tab} onCompact={api.compact} busy={!!tab.running} />
        {/* 「岔开问一句」的入口。键盘那条路是主输入框里打 `/btw 问题`(handleSend 里改道)。 */}
        {canSide && (
          <button
            className={`picker__btn${side ? ' is-on' : ''}`}
            type="button"
            title={side ? '收起侧问' : '岔开问一句(不进主对话 · 也可以在输入框里打 /btw 问题)'}
            aria-label="岔开问一句"
            aria-pressed={!!side}
            onClick={() => (side ? closeSide() : openSide(''))}
          >
            <IconChatGlyph />
          </button>
        )}
        <button
          className="picker__btn"
          type="button"
          title="技术信息(session 元信息 / 原始 SDK 消息)"
          aria-label="技术信息"
          onClick={api.openDevInfo}
        >
          <IconInfo />
        </button>
        {voiceButton}
        <SendStopButton
          // 有待发评论也算"有东西可发"—— 但跑着的时候不让它把「停止」顶掉(评论条上有自己的
          // 「现在就发」),否则攒着评论等她跑完的这段时间里,停不下来。
          hasText={!!input.trim() || pendingImages.length > 0 || (reviewCount > 0 && !tab.running)}
          running={!!tab.running}
          onSend={handleSend}
          onStop={() => api.interrupt(tab.id)}
        />
      </div>
    </div>
  )
})

// ─────────────────────────────────────────────────────────────────────────
// ChatTimeline(+ AnswerPerm/AnswerAsk 类型)搬进来了(P3-2 第 8 刀,cluster F,计划里
// 明确标了这是这一串搬迁里风险最高、放最后的一刀)——ChatBubble/UserTurnBubble/ToolItem/
// TurnHud/Composer 都已经先落地在这个文件里,ChatTimeline 是最后一个还留在 App.tsx 的
// P3-2 计划命名组件,原样把它和它专属的 AnswerPerm/AnswerAsk 类型搬过来。ChatTimeline
// 下面 App 自己不再引用它(只在渲染树里 `<ChatTimeline ...>` 一处用),导出后原样 import。
//
// ⚠️ 这一刀之后 chatVirtualSnapshots 的写者(ChatTimeline)和读者(TurnHud)第一次同处
// 一个文件——上一刀(cluster D)头注里的 narrowing 披露("等 F 刀 ChatTimeline 搬的时候
// 一并做 useChatVirtualization 封装")这次跟进,见下面单独一次提交。
// ─────────────────────────────────────────────────────────────────────────

/**
 * One conversation tab's timeline. Extracted + memoized so that (1) keeping several tabs
 * mounted for instant switching (see `residentTabs` in App) doesn't re-render idle tabs, and
 * (2) a tab that IS re-rendering (streaming) only re-renders the bubble whose `item` changed,
 * not the whole history — the markdown compile lives in each ChatBubble, so this is what keeps
 * a long conversation cheap during streaming. `active` toggles visibility; the hidden tabs
 * stay in the DOM (display:none) contributing zero-height rects, so App's single scroller and
 * its sticky/todo measurements keep working against the visible tab only.
 */
/**
 * 答掉一条(或一批)权限请求。`tabId` 打头 —— 见 App 里 `answer` 的文档。
 * 单独立个名字是因为它要在三处写出来(App 的 stable 包装、ChatTimeline 的 props、这儿)。
 */
export type AnswerPerm = (
  tabId: string,
  requests: readonly PermissionRequest[],
  behavior: 'allow' | 'allow-always' | 'allow-all' | 'allow-persist' | 'deny',
  message?: string
) => void

/**
 * 答掉一条 AskUserQuestion。同一个理由,`tabId` 打头 —— 见 App 里 `answerQuestion` 的文档。
 */
export type AnswerAsk = (tabId: string, question: AgentQuestion, reply: AgentAnswer) => void
/** 焦点在这些东西上时,空格是按它 / 展开它。 */
const PRESSED_BY_SPACE = 'button, summary, video, audio, [role="button"]'

/** 眼前那份时间线交给 App 的「在对话里走」(命令从主进程来,先到 App)。 */
export interface RowSink {
  /** 是哪个标签的。 */
  tab: string
  /** 把光标摆到它的某一条上。false = 那一条还没画出来,过一帧再试。 */
  go: (at: PointAddr) => boolean
  /** ⌥, 回到对话里某一句:长对话只画眼前那几屏,先把那一格挂出来。 */
  mountRow: EnsureRowMounted
  /** 上(-1)/ 下(1)第 `n` 条提问。`pushJump` = 记一笔出发的地方,真要走了才调。 */
  stepPrompt: (dir: 1 | -1, n: number, pushJump: () => void) => void
}

export const ChatTimeline = memo(function ChatTimeline({
  tab,
  active,
  settling = false,
  sections: sectionsProp,
  onRestore,
  onPreview,
  onFork,
  onForkRewind,
  onImageClick,
  onOpenFile,
  onOpenDetail,
  onOpenPlan,
  onOpenVerify,
  swoopSink,
  rowSink,
  onManualJump,
  onLatest,
  perms,
  onAnswerPerm,
  asks,
  onAnswerAsk,
  onEdit,
  editingId,
  projectDir,
  scrollRef,
  leftAt,
  onWindow
}: {
  tab: Tab
  active: boolean
  /** 「内容还在落位」(App 的 `restoreHold`)—— 切出来的淡入拿它当"先别开演"的闸,
   *  见 motion.ts 的 `useArrival`。憋着有硬上限,不会因为这个信号漏掉就卡住。 */
  settling?: boolean
  /** 活跃标签的 sections,App 顶层为 `<TurnHud>` 已经算过一份(同一个 `tab.items` 引用) ——
   *  传进来直接复用,省得流式期间同一份 items 在这儿再跑一遍 groupSections。非活跃标签
   *  (常驻但隐藏的那几个)不传,自己按 `tab.items` 算,反正它们的 items 不会变。 */
  sections?: ChatSectionView[]
  /**
   * 聊天虚拟滚动(阶段2,设计文档)要读的滚动
   * 容器——同 `<TurnHud>` 那份 `scrollRef`,都是外层那一个共享的 `.chat__body`(每个常驻
   * 标签各画一份 `.chat__log` 挂在它下面,只有活跃那份可见)。只有**活跃且过阈值**的这份
   * 才会真的订阅它的 scroll/resize;其余情况这个 ref 白拿着不用,不产生任何副作用。
   */
  scrollRef: RefObject<HTMLDivElement | null>
  /** 每条对话上次读到哪一格(App 的 `scrollMemoRef`)。切过来那一下的窗口围着它切,见 `landAt`。 */
  leftAt: RefObject<ReadonlyMap<string, ChatScrollMemo>>
  /** 窗口换过、或者行高重新量过,DOM 刚落定、还没画。 */
  onWindow: () => void
  /** H 组:这条会话所属项目的绝对根目录 —— 挂到 `.chat__log` 上给链接委托当判据。 */
  projectDir: string
  /** C1:✎ 的落点。 */
  onEdit: (item: UserChatItem) => void
  /** C1:正在改写的那条提问的 item id(不在这条会话里就是 null)—— 它之后的一切压暗。 */
  editingId: number | null
  onRestore: (uuid: string) => void
  onPreview: (uuid: string) => Promise<import('../../shared/agent').RewindPreview>
  onFork: (uuid: string) => void
  onForkRewind: (uuid: string) => void
  onImageClick: (img: ImageInput) => void
  onOpenFile?: (path: string, startLine?: number, endLine?: number) => void
  onOpenDetail: (toolUseId: string, variant: 'diff' | 'io') => void
  /** 会话里还留着方案时给 —— 让那张「查看执行方案」卡可以点回去(App 那边按 `tab.plan` 决定)。 */
  onOpenPlan?: () => void
  /** 「在验证文件里打开」(run_on_host 工具卡)。缺席 = 不画那颗按钮。 */
  onOpenVerify?: (dir?: string, file?: string) => void
  /** 活跃的这份把「在这条对话里找」登记给 App —— ⌥M c s 那条命令在 App 那一层收(见 swoopSink)。 */
  swoopSink: RefObject<(mine?: boolean) => void>
  /** 同上,登记的是「在这条对话里走」那几样(书签、⌥,、⌥P / ⌥N)。 */
  rowSink: RefObject<RowSink | null>
  /** 键盘跳到某条提问时也得报到,理由和 `<TurnHud>` 那份一样。 */
  onManualJump: () => void
  /** 回到最新并接着跟:和右下角那颗按钮是同一件事,⌥> 到末尾走的也是它。 */
  onLatest: () => void
  /** 这条会话还排着的权限请求(`tab.perms`)。队首那条画在时间线末尾。 */
  perms: readonly PermissionRequest[]
  onAnswerPerm: AnswerPerm
  /** 同一件事,澄清向导那份(`tab.asks`)。队首那条画在权限卡之后、时间线末尾。 */
  asks: readonly AgentQuestion[]
  onAnswerAsk: AnswerAsk
}) {
  const sections = useMemo(() => sectionsProp ?? groupSections(tab.items), [sectionsProp, tab.items])
  /** 每一行挂的时间(她开始出东西 / 收尾 + 用时 / 日期分隔线),规则见 chat-time.ts。 */
  const timeMarks = useMemo(() => chatTimeMarks(sections, tab.running), [sections, tab.running])
  /** 发布虚拟滚动快照给 `TurnHud` 读——见 `useChatVirtualization` 的头注。 */
  const virt = useChatVirtualization(scrollRef)

  // ── 聊天虚拟滚动(阶段2)──────────────────────────────────────────────────────
  //
  // 阶段0摸底证实阈值判据得是"展开后的行数",不是 `sections.length`(单个 section 内的
  // body 能到几千行,见设计稿)。只有**活跃标签**才会真的窗口化——藏起来的常驻标签
  // (RESIDENT_TAB_CAP)继续全量渲染,和今天一模一样;它们各自独立的测量缓存/冻结窗口
  // 留给阶段8(设计稿明确排除,不是遗漏)。这条决定本身把改造面收在"当前正在看的这一个
  // 标签",不去碰"6 个标签各自的虚拟化状态要怎么隔离"这个更大的问题。
  const totalRows = useMemo(() => totalChatRows(sections), [sections])
  /** 阶段 7(选区期间临时扩容窗口,方案②——2026-09-05 用户拍板):见下面 `selectExpand`
   *  那个 effect 的头注。这条只是把它接进 `virtualize` 的判据里。 */
  const [selectExpand, setSelectExpand] = useState(false)
  const virtualEligible = active && totalRows >= CHAT_VIRTUALIZE_MIN
  const virtualize = virtualEligible && !selectExpand
  const { heights, measureRef, record: recordHeights } = useMeasuredHeights()
  /** `selectExpand` 的同步镜像 —— `selectionchange` 监听器挂在只依赖 `virtualEligible` 的
   *  effect 里,闭包读不到最新的 state;它每次选区变化都会跑,得先知道"现在到底扩没扩"。 */
  const selectExpandRef = useRef(false)
  selectExpandRef.current = selectExpand
  // P7(optimization-review-2026-10-30 §4):scrollTop 放 ref 不放 state —— 以前每个滚动帧都
  // setState(scrollTop),整棵 ChatTimeline 重渲一次,而窗口带 overscan,绝大多数帧算出来的
  // from/to 和挂着的那份一模一样。现在 sync 先拿最新 scrollTop 试算一遍窗口,**变了才**
  // bump `vpTick` 让 chatWin 重算;没变就什么都不 set。
  // ⚠️ 用计数器而不是 setState(scrollTop):ref 已经是新值,state 若碰巧等于旧值 React 会
  //    bail out,窗口就卡住。`chatPreRef`/`chatWinRef` 在渲染时同步回写(见 chatWin 下面)。
  const vpScrollTopRef = useRef(0)
  const [vpTick, bumpVp] = useState(0)
  const [vpViewportH, setVpViewportH] = useState(CHAT_VIEWPORT_H_FALLBACK)
  const chatPreRef = useRef<number[] | null>(null)
  const chatWinRef = useRef<VirtualWindow | null>(null)
  /**
   * 切到这条对话的那一下,第一个窗口从哪儿切(渲染时算好,见 `chatPre` 下面);null = 照容器此刻的位置。
   *
   * 滚动容器是几条对话共用的,这时它的 `scrollTop` 还是上一条的。照它切,上次读到的那一格多半不挂,
   * App 恢复位置时就没有东西可对:只能先按像素猜一个地方,再等它挂出来 —— 整个重挂过的(行高全忘了)
   * 等不到,人就落在最底。
   */
  const landAt = useRef<number | null>(null)
  const wasActive = useRef(false)
  // 要排在下面那个量 `scrollTop` 的 effect 前面。
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (active && box && landAt.current !== null) box.scrollTop = landAt.current
    landAt.current = null
  }, [active, scrollRef])
  useLayoutEffect(() => {
    if (!virtualize) return
    const box = scrollRef.current
    if (!box) return
    let raf = 0
    const sync = (): void => {
      raf = 0
      const top = box.scrollTop
      const h = box.clientHeight
      vpScrollTopRef.current = top
      setVpViewportH(h)
      if (chatWindowNeedsUpdate(chatPreRef.current, chatWinRef.current, top, h)) bumpVp((n) => n + 1)
    }
    sync() // useLayoutEffect,画之前先落地一次——不这么做的话首帧会闪一下全量列表再收窄
    const schedule = (): void => {
      if (!raf) raf = requestAnimationFrame(sync)
    }
    box.addEventListener('scroll', schedule, { passive: true })
    // 视口本身的高度会变(开关设置面板挤压这块面板、窗口缩放),不止是滚动。
    const ro = new ResizeObserver(schedule)
    ro.observe(box)
    return () => {
      box.removeEventListener('scroll', schedule)
      ro.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
    // 内容变化(消息增减/流式追加)本身就会让 `tab.items` 换引用,从而让这个组件重渲染、
    // `pre`/窗口跟着自然重算——不需要额外的 MutationObserver 去追内容增长。
  }, [virtualize, scrollRef])
  const chatRows = useMemo(() => (virtualize ? flattenChatRows(sections) : null), [virtualize, sections])
  /** 阶段 5(气泡键盘光标跨窗口):行 id → 展开后绝对下标的反查表——`moveBubble` 每按一次
   *  方向键都要把"焦点当前落在哪一格"从 `data-row`(id)换算回 `chatRows` 的下标,拿 Map
   *  比每次 `chatRows.findIndex` 更明确(几千行时后者也不算贵,但这张表本来就现成)。 */
  const chatRowIndex = useMemo(
    () => (chatRows ? new Map(chatRows.map((r, i) => [r.id, i])) : null),
    [chatRows]
  )
  /**
   * 拖动柄按住期间的冻结态(2026-11-18 用户报:「滚动条拖动柄不跟手,光标到了上面柄还在下面;
   * 往下拖也慢」)。
   *
   * 根子在 Blink 的拖柄算法:按住拖动柄的过程中,滚动容器的内容总高**只要变一次,哪怕 1px**,
   * 紧接着那一步 mousemove 的位移就被吞掉。隔离实验(最小滚动容器,每次 scroll 后改内容高度):
   * 不改 → 光标 150px 柄 148px;±1px、±300px、每次 +1px → 柄一律只走 69px;只换子节点、总高
   * 不变 → 148px。和变了多少无关,只和"变没变"有关。
   *
   * 虚拟化恰好每一步都踩中:窗口一挪,新挂上来的行被 `useMeasuredHeights` 量到真高,和
   * `CHAT_ROW_H_FALLBACK = 80px` 的估值不等 ⇒ 前缀和变 ⇒ 垫片变 ⇒ 总高变。实测
   * (`e2e/chat-virtualize-thumbdrag-probe.mjs`)光标拖 220px,柄只走 94~115px;阈值以下的
   * 全量渲染同形会话 217px。
   *
   * 解法:按住期间把总高钉死 ——
   *   · 窗口/垫片按**按下那一刻**的高度表快照算(`heights` 照常收测量结果,只是先不用),
   *     不然垫片随测量变化,视口里的内容也会在手底下跳;
   *   · `.chat__log` 钉成按下那一刻的精确布局高度 + `overflow-y: clip`:挂上来的行真高和
   *     快照不一致的那点出入(只有窗口那几十行的误差)被这层壳吃掉,不传导到 `scrollHeight`。
   *     代价是拖到最底那一屏时末尾可能被裁掉/留一截空白,松手即复原。
   * 松手解冻:前缀和换回实测值,上方垫片跟着变 —— 视口顶行必须自己按住,**不能**指望 App.tsx
   * 的 `settle()` 按 `scrollMemoRef` 去摆:解冻那次提交已经按原 scrollTop + 实测前缀和重算了
   * 窗口,记忆里那一行常常已经不在窗口里,`applyChatAnchor` 找不到行就什么都不写(实测顶行
   * 直接被卸载;另一趟摆了一次又被随后的换页带跑 200px)。所以松手那一刻:
   *   ① 按实测前缀和预算顶行的新位置,写进 `vpScrollTopRef` —— 解冻后的首个窗口就围着它切,
   *      顶行保证挂着;
   *   ② 记 `expandAnchor`(顶行 + 它此刻的屏幕 top),交给扩容/收回共用的那个锚点补偿循环做
   *      像素级收尾 —— 它挂着 `expandSettling`,App.tsx 的 `settle()` 这期间让路。
   *
   * 判据是 `pointerdown` 的 target **就是滚动容器本身**:点在滚动条(以及容器自己的内边距)上
   * 才是它,点在正文里 target 是 `.chat__log` 里面的元素 —— 拖选走的是上面 `selectExpand`
   * 那一套,两者不重叠。
   */
  const [thumbFreeze, setThumbFreeze] = useState<{ heights: ChatRowHeights; h: number } | null>(null)
  const heightsRef = useRef(heights)
  heightsRef.current = heights
  /** 松手那一刻要读的几样东西的同步镜像(监听器挂在只依赖 `virtualize` 的 effect 里)。 */
  const thumbFreezeRef = useRef(thumbFreeze)
  thumbFreezeRef.current = thumbFreeze
  const chatRowsRef = useRef(chatRows)
  chatRowsRef.current = chatRows
  const chatRowIndexRef = useRef(chatRowIndex)
  chatRowIndexRef.current = chatRowIndex
  useEffect(() => {
    if (!virtualize) return
    const sc = scrollRef.current
    if (!sc) return
    const onDown = (e: PointerEvent): void => {
      if (e.button !== 0 || e.target !== sc) return
      const log = logRef.current
      if (!log) return
      // 计算值是精确的布局高度(带小数),`offsetHeight` 取整 —— 取整那一下本身就是一次"总高变了"。
      const h = parseFloat(getComputedStyle(log).height)
      if (h > 0) setThumbFreeze({ heights: heightsRef.current, h })
    }
    const onUp = (): void => {
      if (!thumbFreezeRef.current) return // 别处的每一记松手都会到这儿,没冻着就什么都不做
      // 松手解冻的锚点 —— 见上面头注 ①②。
      const log = logRef.current
      const rows = chatRowsRef.current
      const row = firstRowInView()
      const id = row?.getAttribute('data-row')
      const idx = id != null ? chatRowIndexRef.current?.get(Number(id)) : undefined
      if (log && rows && row && id && idx != null) {
        const z = renderZoomOf(sc)
        const top = row.getBoundingClientRect().top
        /** 顶行此刻在 `.chat__log` 里的本地偏移(冻结布局下的真实位置)。 */
        const was = (top - log.getBoundingClientRect().top) / z
        const live = chatPrefixPx(rows, heightsRef.current)
        vpScrollTopRef.current = Math.max(0, sc.scrollTop + live[idx] - was)
        expandAnchor.current = { id, top }
      }
      setThumbFreeze(null)
    }
    sc.addEventListener('pointerdown', onDown)
    // 两条路:正常松手(`pointerup`),以及拖到一半窗口失焦(⌘Tab 等)—— 那时松手事件根本
    // 到不了这个窗口。漏解一次的后果是 `.chat__log` 一直钉着高度、之后的新消息被裁在外面,
    // 不报错,只是看不见。`onUp` 靠 `thumbFreezeRef` 幂等。
    window.addEventListener('pointerup', onUp)
    window.addEventListener('blur', onUp)
    return () => {
      sc.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('blur', onUp)
      setThumbFreeze(null)
    }
    // `firstRowInView`/`expandAnchor`/`vpScrollTopRef` 都只读写 ref,每次渲染新建的闭包行为一样
    // (同下面拖选那个 effect 的说明);列进依赖只会让监听器每帧拆了重挂。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virtualize, scrollRef])
  /** 像素前缀和——单独存成一份(不再只是 `chatWin` 内部的局部变量),因为阶段 3 的 TurnHud
   *  也要用它(见下面那个发布 effect 和 `chatVirtualSnapshots` 的头注)。拖动柄按住期间用
   *  按下那一刻的高度表(见 `thumbFreeze`)。 */
  const pinnedHeights = thumbFreeze?.heights ?? heights
  const chatPre = useMemo(() => (chatRows ? chatPrefixPx(chatRows, pinnedHeights) : null), [chatRows, pinnedHeights])
  if (wasActive.current !== active) {
    wasActive.current = active
    const left = active ? leftAt.current.get(tab.id) : undefined
    const i = left?.row ? chatRowIndex?.get(Number(left.row)) : undefined
    if (left && chatPre && i !== undefined) {
      // 一格可能比几屏还高,而它这会儿还按估高算:读到它里头多深,最多算到它自己的末尾,不然就切到后面去了。
      landAt.current = chatPre[i] + Math.min(-left.delta, chatPre[i + 1] - chatPre[i])
      vpScrollTopRef.current = Math.max(0, landAt.current)
    }
  }
  const chatWin = useMemo(() => {
    void vpTick // 只当"scrollTop 已经越过行界"的信号用,真值在 vpScrollTopRef
    if (!virtualize || !chatPre) return null
    const w = chatWindow(chatPre, vpScrollTopRef.current, vpViewportH)
    // 五个字段全没变就沿用旧引用(比如流式追加只换了 sections、行高没动),下游垫片不重算。
    const prev = chatWinRef.current
    return prev && sameChatWindow(prev, w) ? prev : w
  }, [virtualize, chatPre, vpTick, vpViewportH])
  chatPreRef.current = chatPre
  chatWinRef.current = chatWin
  useLayoutEffect(() => {
    if (active && chatWin) onWindow()
  }, [active, chatWin, chatPre, onWindow])
  const virtualGroups = useMemo(
    () => (chatWin ? sliceChatWindow(sections, chatWin.from, chatWin.to) : null),
    [chatWin, sections]
  )
  /** 上下垫片各自要渲染的高度——已经扣掉 CSS `gap` 会自动补的那一条(见 chat-rows.ts 的
   *  `chatSpacerPx` 头注),算一次存着,JSX 里两处用(条件判断 + 实际 style)不用各调一次。 */
  const chatSpacer = useMemo(() => (chatWin ? chatSpacerPx(chatWin) : null), [chatWin])
  /** 阶段 3:每个 section 的起始行下标——和 `chatPre` 拼一份"给 TurnHud 用"的快照,发布到
   *  `chatVirtualSnapshots`(见其头注)。只在 `virtualize` 时算——非虚拟化时 TurnHud 走老的
   *  DOM 二分,不需要这份数据。 */
  const sectionStarts = useMemo(() => (virtualize ? sectionRowStarts(sections) : null), [virtualize, sections])
  useEffect(() => {
    if (!scrollRef.current) return
    // 只有 `active` 分支会读写这张表——理由见 `chatVirtualSnapshots` 头注(不靠 cleanup
    // 删旧数据,避免两个 ChatTimeline 实例的 effect 谁先谁后这个不可靠的相对顺序)。
    if (active && virtualize && chatPre && sectionStarts) {
      virt.publish(chatPre, sectionStarts)
    } else if (active) {
      // 活跃但没有(或还没)过阈值——必须清掉,否则 TurnHud 会拿上一条更长的会话遗留的
      // 快照当这条(可能更短的)会话的数据用,越界索引 sections。
      virt.clear()
    }
  }, [active, virtualize, chatPre, sectionStarts, scrollRef, virt])

  // B3:队首 + 能和它一起答掉的那几条(判据在 renderer/perm-batch.ts)。队列空时是空数组。
  const batch = useMemo(() => permBatch(perms), [perms])
  // 澄清向导没有"一起答"的批处理概念(每条问题独立),直接取队首。
  const ask = asks[0]
  // C1:改写中 —— 被改的那一轮往后全部压暗。`-1` = 没在改写(下面每处比较都不成立)。
  // 找不到(那条提问被折叠进了别的分组、或者已经不在这条会话里)也退化成 -1,不是报错:
  // 压暗只是**预告**,画不出来的最坏后果是少一句提示,不该让整条时间线崩掉。
  const dimFrom = editingId == null ? -1 : sections.findIndex((s) => s.user?.id === editingId)
  // 点光标(renderer/point.ts)的作用域 = 这条会话的滚动容器。
  // `caretOn`:光标只在**这块区域拿着键盘**时画。不这么做的话,人去输入框打字时对话里
  // 还杵着一根不动的竖线,看起来像卡住了(而且每帧还在白算一次位置)。
  const logRef = useRef<HTMLDivElement>(null)
  const [caretOn, setCaretOn] = useState(false)
  /** 切到这条会话那一下的淡入(整段理由在 motion.ts 的 `useArrival`:它遮的是切换后连着
   *  好几帧的沉降 —— 虚拟化开窗、高度缓存从 0 起算、滚动恢复的多帧待办、ClampBody 迟一拍
   *  纠偏)。只在这段时间里挂类,演完就摘,`opacity` 的层叠上下文因此不是常驻的。
   *  `settling` 为真时先憋着不开演(暂停在第 0 帧),等落位 —— 有硬上限,见那边。 */
  const arrivalCls = useArrival(active && tab.id, settling)
  /** 按此刻的滚动位置换窗口,当场换完。 */
  const drawHere = (): void =>
    flushSync(() => {
      vpScrollTopRef.current = scrollRef.current?.scrollTop ?? 0
      bumpVp((n) => n + 1)
    })
  /**
   * swoop(`/` 与 ⌃S)—— 「在这条对话里找一句话」。
   *
   * ⚠️ **对话记录这一块刻意用 swoop 顶掉了 isearch**(2026-08-17 用户要求,截图是
   * helm-swoop)。理由是 isearch 在这块地方栽了两件事:① 它没有输入框,查询串靠攒 keydown,
   * 中文根本打不进去;② 一次只看得见一个命中,而对话动辄几千行 ——「这个词出现在哪几处」
   * 在那儿只能靠一遍遍按同一记键去猜。2026-12-25 起输入框里的 ⌃S 开的也是这一块
   * (经 swoopSink);isearch 留在输入框、草稿纸和代码编辑器的 ⌃R 上。
   *
   * ⚠️ 它**不是这里的一块 JSX**(2026-08-17 二期改的):swoop 现在长在 helm 框架上,
   * 走 `await openSwoop(...)` 的命令式形态 —— 同 minibuffer / 找文件。所以这儿既没有
   * `swoopOn` 那个 state,也没有条件渲染;面板本身由 App 顶层挂的那一个 `<Helm />` 画。
   * 候选来自 `tab.items`(数据模型),不再从这块 DOM 里现切 —— 那正是老版每敲一键几十
   * 毫秒的根子。
   */
  // 阶段 6(swoop 跳转收尾):喂给 swoop.ts 的挂载兜底(`EnsureRowMounted`)——它对
  // `PointScope` 一无所知,只认 `[data-row]`,不知道"虚拟化"这回事(composer/scratch 也走
  // 同一套 point.ts,不该被这里牵连)。真正干活的还是 `chatPre` + `chatScrollToIndex` 那套
  // 两段式,和 `gotoSec`/`gotoBubbleIndex` 同一个模式:先粗调 scrollTop 把目标行拽进窗口,
  // 当场把窗口换过去,挂出来就调 `done()`(还没挂出来的话逐帧轮询到预算用完)交回给 swoop.ts 自己去落地
  // (它落地要用的 `addrOfLine` 还得在渲染后的正文里把那一行找出来,那件事只有 swoop.ts
  // 自己知道怎么做,这个函数不替它做)。
  const ensureRowMounted: EnsureRowMounted = (scope, row, done) => {
    if (!chatRows || !chatRowIndex || !chatPre) {
      done() // 没在虚拟化——不存在"挂不出来"这回事,直接放行
      return
    }
    const root = scrollRef.current
    const index = chatRowIndex.get(Number(row))
    if (!root || index == null) {
      done()
      return
    }
    const next = chatScrollToIndex(chatPre, root.scrollTop, root.clientHeight, index)
    if (next != null) {
      // 滚动位置归这一跳:还在滑的那一趟(⌥P)停掉,吸底和「按住上次读到的地方」让路。
      secGlides.get(root)?.()
      onManualJump()
      root.scrollTop = next
    }
    // 当场换窗口,不等下一帧的 scroll 事件:放宏、`⌃U 20 ⌥}` 这种一口气跑好几条的,下一条马上就要
    // 用这一条的落点。用不着滚的也换:刚滚过来的那一截,这会儿还没画。
    drawHere()
    let tries = 0
    const settle = (): void => {
      // 走 `rowElement`(point.ts 那份 `findRow`),不自己拼 `[data-row="…"]` 选择器——
      // `row` 这里虽然实际总是纯数字字符串(ChatItem.id),但这条选择器转义的坑
      // point.ts 头注已经踩过一次,不该有第二处结构上"暂时安全"的实现。
      if (rowElement(scope, row)) {
        done()
        return
      }
      if (++tries < CHAT_ROW_SETTLE_FRAMES) requestAnimationFrame(settle)
      else done()
    }
    settle()
  }
  // 光标命令也会落到没画出来的那一截(⌥< ⌥>、`⌃U ⌃⎵`、`⌃X ⌃X`、一口气走很多行)。每次渲染都换新的:
  // 里头读的是这一次渲染的索引。
  useEffect(() => {
    if (!logRef.current) return
    roundsOf.set(logRef.current, sections)
    setRowMounter(
      logRef.current,
      (scope, row, done) => {
        // 正选着:一换窗口,选区的另一头就被卸掉、整段塌没了。同鼠标拖选,整条先画出来。
        if (!chatRows || !hasMark(scope)) return ensureRowMounted(scope, row, done)
        flushSync(() => setSelectExpand(true))
        done()
      },
      {
        rows: () => chatRows && chatRows.map((r) => String(r.id)),
        more: () => {
          if (!chatRows || !logRef.current) return
          if (hasMark(logRef.current)) flushSync(() => setSelectExpand(true))
          else drawHere()
        },
        atEdge: (end) => {
          const root = scrollRef.current
          if (!root) return
          secGlides.get(root)?.()
          if (end) return onLatest()
          onManualJump()
          root.scrollTop = 0
        },
        current: () => logRef.current && cursorRow(logRef.current)
      }
    )
  })
  const openSwoopHere = (mine?: boolean): void => {
    if (!logRef.current) return
    void openSwoop(logRef.current, tab.items, ensureRowMounted, mine)
  }
  /**
   * 「我在哪一格」—— ⌥P / ⌥N 从哪儿数起。光标看得见就是它;看不见(人用滚轮在读)就是提问条
   * 认的那条线上压着的那一格。都没有、或者贴着底 ⇒ null = 从末尾算起。
   *
   * ⚠️ 上一趟还在滑的时候也认光标:那一格可能还没挂出来,而连按 ⌥P ⌥P 的第二下得从第一下的
   *    目标往上数,不然两下只走一条。
   */
  const hereRow = (): number | null => {
    const sc = scrollRef.current
    const log = logRef.current
    if (!sc || !log) return null
    const p = pointOf(log)
    if (p && (secGlides.has(sc) || pointVisible(log))) return Number(p.row)
    if (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 48) return null
    const id = firstRowInView(parkLine(sc) + HUD_LEAD)?.getAttribute('data-row')
    return id == null ? null : Number(id)
  }
  /** 上 / 下一条提问(⌥P / ⌥N):滚到顶上,光标落在那条提问开头。 */
  const stepPrompt: RowSink['stepPrompt'] = (dir, n, pushJump) => {
    const root = scrollRef.current
    const log = logRef.current
    if (!root || !log) return
    const target = promptFrom(sections, hereRow(), dir, n)
    const ask = target == null ? null : sections[target].user
    if (target == null || !ask) {
      message(dir < 0 ? '已经是第一条提问了' : '已经是最后一条提问了')
      return
    }
    pushJump()
    // 焦点先收到时间线自己身上:它可能正停在某一格上,而那一格这一跳就要被卸掉 —— 焦点掉到
    // body 上的话,下一记 ⌥P 就没人接了。
    log.focus({ preventScroll: true })
    const at = { row: String(ask.id), offset: 0 }
    setPoint(log, at)
    gotoSec({ root, sections, target, up: dir < 0, virt, onManualJump, onMounted: () => placeAt(log, at) })
  }
  // 活跃的这份把自己登记给 App —— ⌥M c s(helm-swoop)那条命令在那一层收。
  // **渲染期直接写 ref**(同 Composer 里 `if (active) mentionOpenRef.current = …`):
  // 它不参与渲染,而写进 effect 的话切标签那一帧里 App 拿到的还是上一条会话的落点。
  // 刻意不在 cleanup 里清空:恰好有一份是活跃的,谁活跃谁覆盖就够了(同 attachSink)。
  if (active) swoopSink.current = openSwoopHere
  const goToRow = (at: PointAddr): boolean => {
    const log = logRef.current
    if (!log || (!chatRows && !rowElement(log, at.row))) return false
    ensureRowMounted(log, at.row, () => {
      if (!rowElement(log, at.row)) return message('没翻到那一条,再按一次试试')
      if (!log.contains(document.activeElement)) log.focus({ preventScroll: true })
      placeAt(log, at)
      recenterPoint(log)
    })
    return true
  }
  if (active) rowSink.current = { tab: tab.id, go: goToRow, mountRow: ensureRowMounted, stepPrompt }
  // ⌃G / Esc 撤掉选中态(emacs 的 keyboard-quit 先 deactivate-mark)。
  //
  // 归 `MODE` 这一档:选中态就是「你正处在的一个临时模式」的教科书例子。它比任何浮层都**外**
  // —— 开着 M-x 面板时按 Esc,该先关面板;面板关掉之后再按一次,才轮到撤选中。
  //
  // ⚠️ 没有 mark 时**返回 false**,把这一记让给外面那层。恒返回 true 的话,这条会话只要
  // 挂在 DOM 上就永远吃掉每一记 Esc —— 连"停 agent"都按不动了(而它在更外层)。
  useCancelable(CANCEL_LEVEL.MODE, () => (logRef.current ? clearMark(logRef.current) : false), active)

  /**
   * 阶段 7(文字选区跨虚拟化窗口,方案②——2026-09-05 用户拍板,设计稿 ### 阶段 7):
   * 原生 `Selection`/`Range` 选不中不在 DOM 里的文字——虚拟化窗口外的行压根没渲染,不是
   * 藏起来。方案②的做法是拖出一片跨窗口的选区时,临时把这条时间线降级成和阈值以下一模一样
   * 的全量渲染(`virtualize` 的判据叠了 `&& !selectExpand`,上面 `virtualGroups ?? sections.map(...)`
   * 那段渲染代码天然落到后一半,不是新写的分支),选完了再收回去。
   *
   * ⚠️ **收回的时机是"这条对话自己的选区变空了",不是"鼠标松开"**——鼠标松开只是拖拽这个
   * 动作结束,选中的内容还留着(人可能还没来得及 ⌘C)。这时候要是立刻把窗口收回去,横跨的
   * 那些行连 DOM 一起被卸载,`Selection` 引用的节点当场失效,选区被自己删没了——人还没来得及
   * 复制,选区已经先一步消失。所以真正的收回判据是 `selectionchange`:选区变空(collapsed)
   * 或者挪出了这条时间线的 DOM 子树,才说明"这次选区已经了结",这时候收回去才安全。
   *
   * ⚠️ **只在真的拖拽时才展开,不是随手一点就展开**——`mousedown` 之后要等位移过一个小阈值
   * (6px,和"点击 vs 拖拽"的常见判据同一个量级)才当成真的在拖选区,不然点一下 ✎、点一下
   * 折叠工具卡,都会让几千行的时间线跟着抖一下全量渲染再收回去,平白无故的开销。
   *
   * ⚠️ 只有 `virtualEligible` 时才装这两个 effect——阈值以下 `virtualize` 恒为 true 的否定项
   * 用不上(`selectExpand` 这时候翻不翻都不影响渲染路径),没必要平白多两个事件监听。
   *
   * 键盘选区(`⌃⎵` + 移动,point.ts 的 transient-mark)另有一条路:要去的那一格、或者标记那一格
   * 没画出来时才扩容,见上面 `setRowMounter` 那处 —— 只选眼前几条不花这一次。收回走的是同一条
   * `selectionchange`(⌥W、⌃G 之后选区变空)。
   */
  /** 扩容/收回那一帧要按住的锚点(行 id + 它在**切换之前**那套布局下的屏幕 top)。整段账在
   *  下面那个 `useLayoutEffect` 的头注里 —— 写的一方是拖拽 effect(扩容)和 `collapseExpand`
   *  (收回),读的一方是那个 layout effect。 */
  const expandAnchor = useRef<{ id: string; top: number } | null>(null)
  /** 视口里最上面那一行 —— 收回扩容时的锚点,也是按下点不在任何一行上时扩容锚点的兜底。
   *  `line` = 改从哪条线往下算(视口坐标,默认视口顶边)。 */
  const firstRowInView = (line?: number): HTMLElement | null => {
    const sc = scrollRef.current
    const box = logRef.current
    if (!sc || !box) return null
    const top = line ?? sc.getBoundingClientRect().top
    for (const el of box.querySelectorAll<HTMLElement>('.chat__row')) {
      const r = el.getBoundingClientRect()
      if (r.bottom > top && r.height > 0) return el
    }
    return null
  }
  /**
   * 把扩容收回成窗口化(选区了结了)—— **带着位置收**(2026-11-17 用户报:「翻到会话历史某个
   * 卡片处,选中文字,再点击输入框,就会回到底部」)。
   *
   * 点输入框 ⇒ 选区塌成光标、挪出这条时间线 ⇒ `selectionchange` 判 `alive` 假 ⇒ 收回。收回
   * 那一帧上方垫片从真实高度换回 `CHAT_ROW_H_FALLBACK = 80px`/行的估算 —— 会话里有长回复/长
   * 代码块时估出来的总高远小于真实总高,`scrollTop` 原封不动就越过了新的上界,浏览器把它夹到
   * 新的底:人看到的就是"回到底部"。紧接着那次 scroll 事件让 App.tsx 的 `syncStick` 判成贴底,
   * 吸底态成立,之后的流式输出还会继续把他往下带。扩容那一帧早有锚点补偿,收回这一帧一直没有。
   * 实测(`e2e/chat-virtualize-selectcollapse-probe.mjs`):`scrollHeight` 120430 → 91522,
   * 离底 30481 → 1573px;停得靠上时不贴底,但顶行整个被卸载,落到一段不相干的历史上。
   *
   * 两步:
   *   ① 全量渲染这会儿**每一行都在 DOM 里**,真实高度现成 —— 收回之前一次性灌进高度表
   *      (`recordHeights`)。窗口化之后的前缀和因此是真高,垫片和刚才的全量布局几乎等高,
   *      `scrollTop` 不再越界,窗口也算在对的位置上。顺带的好处:这条会话往后的虚拟化
   *      估高全变成了实测值,滚动条长度不再忽长忽短。
   *   ② 残差(section 的内边距等前缀和不计的东西)交给和扩容同一个锚点补偿循环:按住收回前
   *      视口顶边那一行。
   *
   * 量的是 `offsetHeight`(布局尺寸,和 `useMeasuredHeights` 里 RO 报的 borderBox 同一个口径),
   * **不是** `getBoundingClientRect().height` —— 对话放大态(chat-zoom.ts 的 `transform: scale`)
   * 下后者是渲染尺寸,会把高度表写大一个倍率。
   *
   * ⚠️ 只在**真的扩着**时做:`selectionchange` 在不扩的时候也一直在派发(打字、点按钮),每次都
   *    扫一千行就是白白多一次强制布局。
   */
  const collapseExpand = (): void => {
    if (!selectExpandRef.current) return
    const box = logRef.current
    const sc = scrollRef.current
    if (box && sc) {
      const measured: Array<[number, number]> = []
      for (const el of box.querySelectorAll<HTMLElement>('.chat__row[data-row]')) {
        const id = Number(el.getAttribute('data-row'))
        const h = el.offsetHeight
        if (Number.isFinite(id) && h > 0) measured.push([id, h])
      }
      recordHeights(measured)
      const row = firstRowInView()
      const id = row?.getAttribute('data-row')
      expandAnchor.current = row && id ? { id, top: row.getBoundingClientRect().top } : null
      // 窗口化的首帧按这个值切片(见 `chatWin`)。不更新的话它还停在扩容**之前**的那次滚动上,
      // 首帧会挂出一个错的窗口,要等 sync 那个 layout effect 再改一轮。
      vpScrollTopRef.current = sc.scrollTop
    }
    setSelectExpand(false)
  }
  /** 人的手还按在上面吗(左键按下到松开这一整段)。下面那个补偿循环靠它决定要不要收工 ——
   *  写在 ref 里而不是 state:翻一下不该引起重渲染,而且读它的是另一个 effect 里的 rAF。 */
  const pressingRef = useRef(false)
  /**
   * 按着鼠标的这一整段时间,挂上"布局冻结"那面旗(`ui-shared.tsx` 的 `dragSelecting`)——
   * 拖选时浏览器按**当帧布局**算 focus,上方任何东西在这会儿长高,他划到的就是别的内容。
   *
   * ⚠️ 独立成一个 effect、**不挂 `virtualEligible` 的条件**:这条规矩和虚拟化无关,几十条
   *    消息的短会话里一张图画完照样把下面的内容推走。上面那个 effect 只在够格虚拟化时才装
   *    (它管的是扩容),这个不行。
   * ⚠️ 挂在 `document` 上而不是这块面板上:拖选十有八九是在面板外面松手的(拖到窗口边缘、
   *    拖出这块面板),只听自己的话这面旗会永远落不下来,图就再也不画了。
   */
  useEffect(() => {
    if (!active) return
    const down = (e: MouseEvent): void => {
      if (e.button === 0) dragSelecting.on = true
    }
    const up = (): void => {
      if (!dragSelecting.on) return
      dragSelecting.on = false
      window.dispatchEvent(new Event(DRAG_SELECT_END))
    }
    document.addEventListener('mousedown', down, true)
    window.addEventListener('mouseup', up, true)
    // 兜底:拖到窗口外面松手时那记 `mouseup` 未必收得到,而这面旗卡在 true 上等于"从此
    // 不再画图" —— 不报错,只是图永远不出来。窗口一失焦就无条件放下。
    window.addEventListener('blur', up)
    return () => {
      document.removeEventListener('mousedown', down, true)
      window.removeEventListener('mouseup', up, true)
      window.removeEventListener('blur', up)
      // 卸载时务必把旗放下 —— 卡在 true 上等于"从此不再画图",而且不报错。
      if (dragSelecting.on) {
        dragSelecting.on = false
        window.dispatchEvent(new Event(DRAG_SELECT_END))
      }
    }
  }, [active])
  useEffect(() => {
    if (!virtualEligible) return
    const box = logRef.current
    if (!box) return
    const DRAG_THRESHOLD_PX = 6
    let downX = 0
    let downY = 0
    let armed = false
    /** 按下时落在哪一行上 —— 扩容那一帧要按住的就是它,见 `expandAnchor` 的头注。
     *  落在 section 之间的空隙/垫片上时是 null,那时退回"视口内第一行"。 */
    let downRow: HTMLElement | null = null
    const onMove = (e: MouseEvent): void => {
      if (!armed) return
      if (Math.hypot(e.clientX - downX, e.clientY - downY) < DRAG_THRESHOLD_PX) return
      armed = false
      window.removeEventListener('mousemove', onMove)
      // ⚠️ 顺序要紧:`top` 必须在这一刻(还是窗口化布局)量,而不是在下面那个 layout effect
      // 里 —— 那时全量渲染已经落地,量到的是**跳变之后**的位置,补偿量恒为 0。
      const row = downRow ?? firstRowInView()
      const id = row?.getAttribute('data-row')
      expandAnchor.current = row && id ? { id, top: row.getBoundingClientRect().top } : null
      setSelectExpand(true)
    }
    const onDown = (e: MouseEvent): void => {
      if (e.button !== 0) return // 只管左键拖拽——右键菜单、中键点击不是选区手势
      pressingRef.current = true
      downX = e.clientX
      downY = e.clientY
      downRow = (e.target as HTMLElement | null)?.closest?.('.chat__row') ?? null
      armed = true
      window.addEventListener('mousemove', onMove)
    }
    const onUp = (): void => {
      armed = false
      pressingRef.current = false
      downRow = null
      window.removeEventListener('mousemove', onMove)
      // 不在这里收 selectExpand——见上面头注,收回时机是选区变空,不是这一下松手。
    }
    box.addEventListener('mousedown', onDown)
    window.addEventListener('mouseup', onUp)
    return () => {
      box.removeEventListener('mousedown', onDown)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('mousemove', onMove)
    }
    // `firstRowInView` 只读 ref(scrollRef/logRef),每次渲染新建的闭包行为完全一样 —— 列进依赖
    // 只会让这对监听器每帧拆了重挂,还会把正在进行的 armed/downRow 状态一起丢掉。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virtualEligible, scrollRef])
  /**
   * 扩容那一帧的**滚动锚点补偿**(2026-09-16 用户实测:「拖动选择文字,实际选中的范围要大得多」)。
   *
   * 上面把 `selectExpand` 翻 true 会让这条时间线从窗口化换成全量渲染,而窗口化时上方那块垫片
   * (`chatSpacer.padTop`)的高度是**估**出来的:没挂载过的行一律按 `CHAT_ROW_H_FALLBACK = 80px`
   * 计(chat-rows.ts)。会话里但凡有长代码块/长工具输出(真实行高几百到两千 px),这两个数差一个
   * 数量级 —— 换成真实布局的那一刻,`scrollTop` 底下的内容整体位移几千甚至几万 px。
   *
   * 于是人的三步操作变成:① 在 A 处按下(选区 anchor 落对了)② 挪过 6px 阈值 ⇒ 扩容,画面整个
   * 跳走,鼠标底下已经不是 A 附近的内容 ③ 拖到 B 处松手 ⇒ focus 落在跳变之后那个位置的内容上。
   * 选区 = anchor..focus,横跨的是**跳变量**那么长的一段,而不是人眼看到的那个小框。
   * 实测(`e2e/chat-virtualize-selectjump-probe.mjs`,1000 条 body 每 10 条夹一段 40 行代码块):
   * 拖 20px,选中 42194 字、选区矩形高 14607px,锚点行在扩容那一帧跳了 -14565px。
   *
   * 解法是按住按下时那一行:全量渲染落地之后量它新的屏幕位置,把差值补回 `scrollTop`。人看不到
   * 跳动,鼠标底下还是同一段内容,后续拖拽因此落在对的地方。
   *
   * ⚠️ **一次补偿不够,必须盯到布局稳定**(2026-09-16 第二轮:用户报"修完还是有问题",实测
   *    `e2e/chat-virtualize-selectfight-probe.mjs` —— 全是 host-exec 工具卡的会话里还剩 3208px
   *    的**恒定**残差)。根子是 React 的 layout effect **自底向上**跑:工具卡的 `ClampBody`
   *    (子)先量出内容高度、`setState` 成吸附后的 `maxHeight`,而这个父层的 effect 跑在它**之前**
   *    —— 这一刻量到的还是"没折叠、全高"的布局。下一轮渲染几百张卡同时套上 maxHeight 变矮,
   *    上方总高度缩水,补进去的那个数就废了。残差恒定(不是持续漂)正是"少补了一轮"的指纹。
   *    所以同步补第一次(画之前,不让人看见跳动)之后还要挂一个 rAF 循环跟到不动为止。
   *
   * ⚠️ **不和滚动本身打架**:拖到容器边缘时浏览器会自动往下滚(那正是"拖着选过好几屏"赖以
   *    工作的原生能力),人也可能中途滚轮。所以循环每帧先看 `scrollTop` 是不是被**别人**动过
   *    (和我们自己上一次写进去的值对不上):是的话就地把基线挪到当前位置,只继续吃"内容变高"
   *    那一部分。不这么分辨的话,这个循环会把人每一次拖动边缘自动滚动都拽回来,选区永远走不出
   *    这一屏。
   *
   * ⚠️ 补偿量是两次 `rect.top` 之差(**渲染**空间),而 `scrollTop` 在**本地**空间 —— 对话放大态
   *    (chat-zoom.ts 在 `.chat__body` 上挂 `transform: scale`)两者差一个倍率,不折算的话放大
   *    1.5 倍时会补过头 50%。整段坐标系的账在 render-zoom.ts。
   *
   * ⚠️ **2026-10-10 第四轮:松手那一刻的交接缝**(用户报「快拖几乎必吞上方卡片」,
   *    `e2e/chat-virtualize-fastupselect-probe.mjs` 拦 `scrollTop` setter 三次写入实锤)——
   *    `mouseup` 一到,`pressingRef`(这儿)和 App.tsx 那份独立的 `pressing`(它自己的
   *    mouseup 监听器清的)**同时**翻 false,但这个循环未必已经到 `calm >= CALM_FRAMES`:
   *    ClampBody 折叠还在继续抖。于是出现 `fix` 补对(49008→52216)之后仅 1ms,App.tsx 的
   *    `applyChatAnchor` 兜底(不再被 `pressing` 挡)拿着**扩容前**记的旧记忆把这一下又拽回去
   *    (52216→49008)——原生选区的命中测试精确踩进这两次写入中间那一帧,结果和按着时打架
   *    一模一样。两边各自的"按没按着"判据不共享状态,堵不住这条缝。
   *    改用 `expandSettling`(下面)直接告诉 App.tsx「这个容器我还没放手」,比再加一个按键态
   *    更准——该让路的是"锚点补偿还在跑",不是"鼠标按没按着"这两者在松手瞬间本就对不齐。
   *
   * ⚠️ **收回那一帧也走这里**(2026-11-17,见 `collapseExpand` 的头注):`selectExpand` 翻回
   *    false 时,`expandAnchor` 里是收回前视口顶边那一行。高度表已经回填过真高,这里补的只是
   *    前缀和不计的残差;没有锚点(标签切走那条直接收回的路)就什么都不做。`expandSettling`
   *    同样挂上 —— App.tsx 的 `settle()` 这期间按的是 `scrollMemoRef` 里的旧记忆,让它让路。
   */
  useLayoutEffect(() => {
    const a = expandAnchor.current
    expandAnchor.current = null
    const sc = scrollRef.current
    if (!a || !sc) return
    expandSettling.add(sc)
    const rowOf = (): HTMLElement | null =>
      logRef.current?.querySelector<HTMLElement>(`.chat__row[data-row="${a.id}"]`) ?? null
    /** 连续这么多帧不用补,就认定布局落定、收工。ClampBody 那一轮纠偏只差一两帧,给足余量。 */
    const CALM_FRAMES = 20
    /** 硬上限 —— 内容要是一直在动(流式输出正落在上方),不能让这个每帧强制 layout 的循环长住。 */
    const MAX_FRAMES = 180
    /** 锚点行**应该**停在的屏幕位置。被别人滚动过之后会就地重设(见上面第二条 ⚠️)。 */
    let want = a.top
    /** 我们自己上一次写进去的 `scrollTop`,用来分辨"内容变高"和"有人在滚"。 */
    let mine = Number.NaN
    let calm = 0
    let frames = 0
    let raf = 0
    const fix = (): boolean => {
      const el = rowOf()
      if (!el) {
        expandSettling.delete(sc)
        return false // 那一行没了(切会话/改写/选区收回)——不再盯
      }
      const now = el.getBoundingClientRect().top
      if (!Number.isNaN(mine) && Math.abs(sc.scrollTop - mine) > 1) {
        want = now // 有人自己滚了,跟着走,不对抗
        calm = 0
      } else {
        const delta = now - want
        if (Math.abs(delta) > 0.5) {
          sc.scrollTop += delta / renderZoomOf(sc)
          calm = 0
        } else calm++
      }
      mine = sc.scrollTop
      return true
    }
    fix() // 第一次同步做掉 —— layout effect 在绘制之前,人因此看不到那一下跳动
    /**
     * 2026-10-10 第四轮,比 `expandSettling`(上面头注)更深一层的坑:快拖时,扩容把窗口化
     * 换成全量渲染这次 DOM 提交,和最后一记 `mousemove`/`mouseup` 几乎同时发生——但原生选区的
     * 命中测试是**在事件派发那一刻同步算的**,而这个循环靠 `requestAnimationFrame` 才能追上,
     * 慢了一拍:提交已经发生、`mouseup` 也已经拿着没纠偏的布局把 focus 钉死,下一帧 `tick`
     * 才把 `scrollTop` 纠回来——纠的是显示位置,钉在 DOM 节点上的 anchor/focus 已经回不去了。
     * `MutationObserver` 回调是微任务,排在"当前同步代码跑完"和"浏览器处理下一个事件"之间
     * ——比 rAF 更早一步追上这次提交,堵住的是"子节点数量/结构变了"这类必然伴随大幅度布局
     * 变化的提交;ClampBody 折叠那种只变 `maxHeight`、不增删节点的后续抖动不会触发它,仍然
     * 靠下面 `tick` 的 rAF 轮询收尾(本来就是给那种异步场景准备的,见下面大段头注)。
     */
    const mo = new MutationObserver(fix)
    if (logRef.current) mo.observe(logRef.current, { childList: true, subtree: true })
    const tick = (): void => {
      raf = 0
      if (!fix()) return
      // ⚠️ **人的手还按着的时候,这两条收工判据一律不算数**(2026-09-25 第三轮:用户报
      //    「拖动的是这一段的轨迹,选中的却是别处」,会话正文里夹着 mermaid 图)。
      //    `CALM_FRAMES`/`MAX_FRAMES` 是按"布局很快就落定"设的,对同步布局的内容(长代码块、
      //    表格)成立;mermaid 不是 —— 它 async 画,而且 shared/mermaid.ts 里是**串行**排队
      //    (`chain`),扩容一口气重挂几十张图就要陆续画上好几秒,每画完一张上方就长高一截。
      //    20 帧平静(~330ms)会在头几张之间的空档里就判"稳了"提前收工,3 秒的硬上限也盖不住。
      //    实测(e2e/chat-virtualize-mermaidselect-probe.mjs)人按着的这几秒里锚点行漂 632px,
      //    往下拖 180px 结果 focus 落到了**上一条**消息里 —— 和用户描述的形状一模一样。
      //    判据换成"人松手了没有"才是对的:他还按着,这一屏就还归他手底下那个选区管。
      //    松手之后照旧按 calm/max 收尾(选区做出来了,但 selectExpand 要等选区清空才收回,
      //    这中间还可能有图在画),所以按着的时候把两个计数一起清零,留足那段平静期。
      if (pressingRef.current) {
        frames = 0
        calm = 0
      } else if (++frames >= MAX_FRAMES || calm >= CALM_FRAMES) {
        expandSettling.delete(sc)
        return
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      expandSettling.delete(sc)
      mo.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
    // `thumbFreeze`:拖动柄松手解冻那一帧也走这里(见 `thumbFreeze` 头注 ②)。按下那一下也会
    // 跑一次,那时 `expandAnchor` 是空的,第一行就返回。
  }, [selectExpand, thumbFreeze, scrollRef])
  /**
   * 选区没了就把扩容收回去(全量渲染一千行只是给拖选借的,不能长住)。
   *
   * ⚠️ **人的手还按着的时候一次都不许收**(2026-09-25 第三轮:用户报「我拖动的是这一段的
   *    轨迹,却选中了其他区域」,补充「会话是静止的」「选的那个节点超过一屏」「在图的下方
   *    滑的」)。要选中超过一屏的一段,就**必须**拖到容器下缘外让浏览器自动滚 —— 而拖出
   *    容器的那几帧里,`focusNode` 常常落在 `.chat__log` **外面**(容器自己、面板、甚至
   *    窗口边上的别的东西),`alive` 当场判假。收回扩容 = 时间线从全量塌回窗口化,上方垫片
   *    从真实高度换回 `CHAT_ROW_H_FALLBACK = 80px`/行的估算,**画面瞬移几万像素**,人手底下
   *    于是换成了完全不相干的另一段。
   *
   *    实测(e2e/chat-clickjump-probe.mjs,`PROBE_PAD=1000` 那一档):扩容那一帧的锚点补偿
   *    本身是好的(按下那行 top −1620 → −1620,一像素没跑),坏的是紧接着这一下收回 ——
   *    `scrollHeight` 84062 ⇄ 40969 两套坐标系来回换,按下的是 row=1003 里的「第 55 段」,
   *    松手时选区从「历史第 820 条」开始、矩形高 18043px。和用户描述的形状一模一样。
   *
   *    判据因此换成"松手了没有":他还按着,这一屏就归他和他正在拖的那个选区管。松手之后
   *    照旧判 —— 但要**补判一次**,不然"拖到外面松手"这一路最后一次 `selectionchange` 发生
   *    在松手之前(那时 `pressingRef` 还是真),扩容就再没人收,一千行全量会一直挂着。
   */
  useEffect(() => {
    if (!virtualEligible) return
    const onSelectionChange = (): void => {
      if (pressingRef.current) return
      const box = logRef.current
      const sel = document.getSelection()
      // ⚠️ 判据是"这个选区**碰得到**这块面板吗",不是"两端是不是都在面板里"。后者太严:
      //    拖到容器外面松手(要选过一屏就非这么干不可)时 `focusNode` 落在面板外,两端全中
      //    这条判据就挂了 —— 于是松手那一下把扩容收回、上千行当场卸载,**已经做好的那个选区
      //    跟着退化**(端点掉到某个容器的 @0 上,人眼看到的就是"松手瞬间选中的变成了别处")。
      //    实测:改成相交判据之前,松手后 anchor 从「第 55 段」变成 `DIV@0`,选区开头成了
      //    「历史第 995 条」。`intersectsNode` 对"一端在里一端在外"和"整个跨过去"都为真。
      const alive =
        !!box && !!sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.getRangeAt(0).intersectsNode(box)
      if (!alive) collapseExpand()
    }
    // 松手之后补判一次。隔一帧再跑:`pressingRef` 由上面那个 effect 的 `mouseup` 清,
    // 两个监听谁先谁后取决于 effect 的注册顺序,不该把正确性押在那上面。
    let raf = 0
    const onUp = (): void => {
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = 0
        onSelectionChange()
      })
    }
    document.addEventListener('selectionchange', onSelectionChange)
    window.addEventListener('mouseup', onUp)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      window.removeEventListener('mouseup', onUp)
      if (raf) cancelAnimationFrame(raf)
    }
    // `collapseExpand` 只读 ref + 稳定的 setter(recordHeights 是 useCallback([]),setSelectExpand
    // 是 React 保证稳定的),首帧那份闭包和后面任何一份行为一致。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virtualEligible])
  // 标签切走(变不活跃)就地清掉——不然这份"临时扩容"的态会原样带到下次切回来,
  // 那时候选区早没了(该标签一变 display:none,`document.getSelection()` 多半已经跟着变化),
  // 留着只会让下次切回来的第一帧白白多渲染一轮。
  useEffect(() => {
    if (!active) setSelectExpand(false)
  }, [active])

  // ── 气泡光标的三个动作 ──────────────────────────────────────────────────────
  //
  // 这三个就是下面那段 onKeyDown 里 ② 那一支的正文,一行逻辑没改,只是**有了名字** ——
  // 于是 `?` 面板列得出来、`⌥M h m` 查得到。方向键和裸键 n / p 落到同一份实现上,
  // 不是两套(chat 层声明的父是 `['list','text']`,list 在前,所以 n 解释成"下一个气泡")。
  const bubbleRows = (): HTMLElement[] => [
    ...(logRef.current?.querySelectorAll<HTMLElement>('.chat__row') ?? [])
  ]
  // 焦点式游标真正落地的地方——聚焦这一格、把它滚进视野、点光标(point.ts)跟过去。
  // `focusBubble`(挂载态用,操作 DOM 元素)和 `gotoBubbleIndex`(跨窗口用,操作逻辑下标)
  // 到最后都收在这一个函数上,别再各写一份"聚焦之后还要做哪三件事"。
  const applyBubbleFocus = (el: HTMLElement): void => {
    el.focus()
    el.scrollIntoView({ block: 'nearest' })
    // 焦点式游标动了之后把点光标也挪过去 —— 两个游标各走各的话,⌥M c c(复制光标那条)
    // 会作用在你**没在看**的那一格上(见 pickAtCursor)。原来那两行就在这儿,别拆开。
    const id = el.getAttribute('data-row')
    const box = logRef.current
    if (id && box) placeAt(box, { row: id, offset: 0 })
  }
  const focusBubble = (to: number, rows: HTMLElement[]): void => applyBubbleFocus(rows[to])
  // 阶段 5(气泡键盘光标跨窗口):`index` 是 `chatRows`(展开后的绝对序列)里的下标,不是
  // 当前挂载窗口里的相对位置。行为是阶段 4 `gotoSec` 同一个两段式模式,但粒度是"行"不是
  // "轮"——一行要么挂载要么不挂载,没有 `gotoSec` 那种"section 挂了但只挂了尾部续段"的
  // 中间态,所以判"到位"只要 `querySelector` 命中 `data-row` 就够,不需要额外的 `wantsUser`
  // 判据(那是给"一个 section 有没有挂出它的提问头"这个更细的问题准备的,这里没有这一层)。
  const gotoBubbleIndex = (index: number): void => {
    if (!chatRows || index < 0 || index >= chatRows.length) return
    const root = scrollRef.current
    const box = logRef.current
    if (!root || !box) return
    const id = chatRows[index].id
    const findMounted = (): HTMLElement | null =>
      box.querySelector<HTMLElement>(`.chat__row[data-row="${id}"]`)
    const already = findMounted()
    if (already) {
      applyBubbleFocus(already)
      return
    }
    if (chatPre) {
      const next = chatScrollToIndex(chatPre, root.scrollTop, root.clientHeight, index)
      if (next != null) root.scrollTop = next
    }
    let tries = 0
    const settle = (): void => {
      const el = findMounted()
      if (el) {
        applyBubbleFocus(el)
        return
      }
      if (++tries < CHAT_ROW_SETTLE_FRAMES) requestAnimationFrame(settle)
    }
    requestAnimationFrame(settle)
  }
  // 铃铛浮层里的「↑ 跳到发起处」(bg-note-chip.tsx):按 tool_use_id 找那张工具卡,走气泡光标同一条
  // 落地路径(虚拟化时先按逻辑下标滚到、等挂出来再聚焦)。context 的值要稳定 —— 它一变,
  // 底下每个 memo 过的 ChatBubble 都得陪着重画 —— 所以只放两个转发壳,真活儿读 ref 里最新的那份。
  const bgGotoRef = useRef<(rowId: number) => void>(() => {})
  bgGotoRef.current = (rowId) => {
    const i = chatRowIndex?.get(rowId)
    if (virtualize && i != null) return gotoBubbleIndex(i)
    const el = logRef.current?.querySelector<HTMLElement>(`.chat__row[data-row="${rowId}"]`)
    if (el) applyBubbleFocus(el)
  }
  const bgItemsRef = useRef(tab.items)
  bgItemsRef.current = tab.items
  const bgNav = useMemo<BgNoteNav>(
    () => ({
      rowOf: (toolUseId) => bgItemsRef.current.find((it) => it.kind === 'tool' && it.toolUseId === toolUseId)?.id,
      goto: (rowId) => bgGotoRef.current(rowId)
    }),
    []
  )
  const moveBubble = (nav: Exclude<ListNav, null>, n: number): void => {
    const log = logRef.current
    // 光标看得见就从它那一格数起(空格、`<`、⌃N 挪的都是它,焦点不一定跟着),看不见就看焦点。
    // 两样都没有 = 刚跳进来(焦点还在容器上):↓ 从最后一格起、↑ 从它的上一格起 —— 对话是
    // **从下往上**读的,从第一条开始意味着把人扔回几百条之前。
    const hereId = log && (pointVisible(log) ? cursorRow(log) : focusedRow(log))
    // 虚拟化开着:挂载态的 `.chat__row` 只是窗口内那一小截,`bubbleRows()` 数不到窗口外的
    // 气泡——↓ 到窗口边界就会卡住,越不过去。改走逻辑下标(`chatRows`/`chatRowIndex`),
    // 不管目标在不在挂载窗口里都能定位。
    if (virtualize && chatRows && chatRowIndex) {
      const hereIdx = hereId != null ? (chatRowIndex.get(Number(hereId)) ?? -1) : -1
      gotoBubbleIndex(moveRowCursor(hereIdx, chatRows.length - 1, nav, chatRows.length, n))
      return
    }
    const rows = bubbleRows()
    if (rows.length === 0) return
    const at = hereId != null ? rows.findIndex((r) => r.getAttribute('data-row') === hereId) : -1
    focusBubble(moveRowCursor(at, rows.length - 1, nav, rows.length, n), rows)
  }
  /**
   * 对话自己的那几记单键此刻归不归它,归就给出那块时间线。权限卡、提问卡长在这里面,大图和图表浮层
   * 挂在 body 上 —— 它们没接的键 React 都会冒到这儿来,而人在那儿按 `w` 说的不是对话。
   */
  const keysHere = (): HTMLElement | null => {
    const log = logRef.current
    return log && document.activeElement?.closest('[data-focus-region]') === log ? log : null
  }
  /** 空格 / ⌫ 翻一屏,和 ⌃V 是同一件事:光标跟着走,正选着就是多选一屏,别的时候只滚(见 pagePoint)。 */
  const pageLog = (dir: 1 | -1, lines: number | null, key: string): boolean | void => {
    const log = keysHere()
    const root = scrollRef.current
    // 焦点在按钮、折叠条上时,空格是按它。
    if (!log || !root || (key === ' ' && document.activeElement?.closest(PRESSED_BY_SPACE))) return false
    const where = (): string => [root.scrollTop, pointOf(log)?.row, pointOf(log)?.offset].join()
    const was = where()
    if (pagePoint(log, dir, pageSpan(scrollerFor(log)), lines)) log.focus({ preventScroll: true })
    else pageBy(root, dir, lines)
    // 已经在那一头了也说一声,不然像键坏了。
    if (lines !== 0 && where() === was) message(dir * (lines ?? 1) < 0 ? '已经在开头了' : '已经到底了')
  }
  /** `<` / `>`。不走 runEmacsInText:单键一概录不进宏、当场会说,它却会把这一步记进去。 */
  const pointToEdge = (cmd: 'beginning-of-buffer' | 'end-of-buffer'): boolean | void => {
    const log = keysHere()
    if (!log || !runPointCommand(cmd, log, usedArg())) return false
    log.focus({ preventScroll: true })
  }
  /** `w`。复制的是原文(markdown),同气泡上那颗复制按钮。 */
  const copyHere = (): boolean | void => {
    const log = keysHere()
    if (!log) return false
    const sel = getSelection()
    const picked = regionText(log) || (sel && log.contains(sel.anchorNode) ? sel.toString() : '')
    if (picked) {
      runKillCommandReadonly('kill-ring-save', log)
      return message(`已复制选中的:${oneLine(picked, 40)}`)
    }
    // 哪儿都没停过就是最后那条回答,同 ⌥M c c。
    const id = cursorRow(log)
    const item = tab.items.find((it) => String(it.id) === id) ?? tab.items.findLast(copyable)
    if (!item) return message(tab.items.length ? '还没有写完的回答可以复制' : '对话里还没有内容可以复制')
    const text = 'text' in item ? item.text : (textOf(item)?.text ?? rowElement(log, String(item.id))?.innerText ?? '')
    if (!text.trim()) return message('这一条没有文字可以复制')
    noteOtherCommand() // 前面剪过的字别接到这一条头上
    copyText(text)
    message(`已复制这一条:${oneLine(text, 40)}`)
  }
  const chatKeymap = useKeymap(
    'chat',
    {
      'screen-down': (_, lines, key) => pageLog(1, lines, key),
      'screen-up': (_, lines, key) => pageLog(-1, lines, key),
      'buffer-start': () => pointToEdge('beginning-of-buffer'),
      'buffer-end': () => pointToEdge('end-of-buffer'),
      'copy-item': copyHere,
      'next-row': (n) => moveBubble('next', n),
      'prev-row': (n) => moveBubble('prev', n),
      'first-row': () => {
        if (virtualize && chatRows) {
          gotoBubbleIndex(0)
          return
        }
        const rows = bubbleRows()
        if (rows.length > 0) focusBubble(0, rows)
      },
      'last-row': () => {
        if (virtualize && chatRows) {
          gotoBubbleIndex(chatRows.length - 1)
          return
        }
        const rows = bubbleRows()
        if (rows.length > 0) focusBubble(rows.length - 1, rows)
      },
      // `/` = 在这块面板里找。落到**已有的** swoop 上(⌃S 走的是同一条),不是第二种搜索:
      // less / vi / magit 里 `/` 都是这件事。
      'find-in-panel': () => {
        if (!logRef.current) return false
        openSwoopHere()
        return true
      },
      'quit-panel': focusComposer
      // ⚠️ **刻意不实现 `open-row`(Enter)**:对话记录里没有"打开这一格"这回事。
      //    硬安一个(比如展开工具卡片)的话,Enter 在不同气泡上会是不同的事,而那比没有更糟。
      //    没实现 = 那一记原样放行(见 use-keymap 的 BareImpls)。
    },
    // ★ 只有活跃的那个标签算数 —— 每个标签都渲染一份 .chat__log,藏起来的那些不能进栈
    //   (见 useKeymap 的 `enabled`)。这和上面 data-focus-region 只给 active 挂是同一个坑。
    active
  )
  // dev 专用:把 React 那句「Encountered two children with the same key, `1096`」翻译成
  // 「哪个标签、哪一段、哪两条、什么 kind」。`import.meta.env.DEV` 是编译期字面量,
  // 生产包里整段连同 findDupSectionKeys 的调用一起被摇掉(同 error-boundary 的 DEV_ARMABLE)。
  // 报到 console.error ⇒ 自动进「设置→日志」的「界面」那一类,和 React 的原警告挨着。
  // 子代理行上那颗「停止」的闸(见 ChatTaskCtl)。按 [id, live] 记住,流式期间 items 每一帧都在变,
  // 这份值不跟着换,订阅它的那几行就不陪着重画。
  const taskLive = tab.running || bgCountOf(tab) > 0
  const taskCtl = useMemo(() => ({ tabId: tab.id, live: taskLive }), [tab.id, taskLive])
  if (import.meta.env.DEV) {
    const dup = findDupSectionKeys(sections)
    if (dup) console.error(`[ui] 标签 ${tab.id} 的时间线有重复条目 —— ${dup}`)
  }
  return (
    // 时间线里那些路径要拖得出去,得知道这条会话属于哪个项目(见 ChatProjectDir)。
    // value 就是那个字符串本身 —— 不新建对象,所以它不会每次渲染都让下面的消费者重画。
    <ChatProjectDir.Provider value={projectDir}>
    <ChatTaskCtl.Provider value={taskCtl}>
    <BgNoteNavCtx.Provider value={bgNav}>
    {/* 前缀键 ⌥M j c 的落点(见 ui-shared 的 focusRegion)。聚焦之后 ⌃V / ⌃⇧V 的翻页就落在
        这条会话上 —— 那两个键本来就是 context 类,得先有焦点才轮得到它们。
        ⚠️ 只给**当前这条**会话挂锚点:每个标签都渲染一份 .chat__log(不活跃的用 display:none
        藏着),不筛的话 querySelector 会拿到藏起来的那个,focus() 静默失效。 */}
    <div
      ref={logRef}
      className={`chat__log${arrivalCls ? ` ${arrivalCls}` : ''}`}
      style={
        !active
          ? { display: 'none' }
          : virtualize && thumbFreeze
            ? // 拖动柄按住期间钉死总高,见 `thumbFreeze` 的头注。`flex: none` 防它被 .chat__body
              // 那个 flex 列挤压/拉伸。
              { height: thumbFreeze.h, overflowY: 'clip', flex: 'none' }
            : undefined
      }
      // H 组:正文里的 md 链接点下去要落到**项目里那个文件**,不是被页面 base 解析成
      // `file://…/out/renderer/x.md`(打包版,点了一动不动)或 localhost(dev 版,摊进预览拿回
      // 一整个 Selena 副本)。判据在 link-open.tsx 的 docLinkFromEvent。
      //   · `data-md-base=""` —— 会话正文里的相对路径是相对**项目根**的。空串是合法值,
      //     写成 `|| undefined` 会让整条判据失效(同 ui-shared.tsx:206 那条注释)。
      //   · `data-md-root`   —— 只有会话有,它让「以项目根开头的绝对路径」也放行
      //     (她引用文件最常用的写法)。文档面板不挂,那儿 `/x` 仍然是站点绝对路径。
      data-md-base=""
      data-md-root={projectDir}
      data-focus-region={active ? 'chat' : undefined}
      tabIndex={active ? -1 : undefined}
      onPointerDown={noteWentTo} // 点的就是焦点已经在的那一格时,没有 focus 事件
      // 焦点进了这块区域(容器本身或者里面任何一格)⇒ 画光标。用 focus/blur 的**冒泡版本**
      // (React 的 onFocus/onBlur 就是 focusin/focusout),因为焦点常常落在里面的 .chat__row 上。
      onFocus={(e) => {
        setCaretOn(true)
        noteWentTo(e)
      }}
      onBlur={(e) => {
        // 焦点在这块区域**内部**换位置(容器 → 某一格)不算离开。
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setCaretOn(false)
      }}
      // ── 消息光标 ────────────────────────────────────────────────────────────────
      // ↑↓ / ⌃N ⌃P 一**个气泡**一个气泡地走(2026-08-12 用户拍板)。一格 = `.chat__row`:
      // 提问气泡自己一格,她那边每一块(正文、每个工具调用、思考、通知)各一格。
      //
      // ⚠️ 这条改过两次,别再按第一版的样子改回去:
      //   ① 最早按 `.msg--user, .msg--assistant` 切 —— 那**不是**按气泡,是按气泡里的
      //      某一层:一块 `.tl` 里除了 .msg 还有时间线节点,而 .msg--assistant 只框住
      //      正文那一层,于是光标看着"只选中了第一部分"(用户 2026-08-11 报的)。
      //   ② 那次改成了整轮(.chat__section)—— 框是完整了,但一轮里十几块全被圈进去,
      //      「复制光标那条回答」等于"复制这一整轮"。
      //   现在两个毛病一起收:格子是**气泡的最外层盒子** `.chat__row`(= `.tl` / 提问气泡
      //   本身),所以既整块框得住、又精确到一条。
      //
      // c 组那两条命令跟着改成**先在这个气泡里找,找不到才退到它所属的那一轮**
      // (见 pickAtCursor)—— 回退菜单只长在提问气泡上,复制按钮只长在她的正文气泡上,
      // 光标停在别的气泡上时"什么都没发生"比"作用在这一轮上"更差。
      //
      // 与文件树、待办清单同一个契约:光标就是焦点,移动本身不做任何事。
      //
      // ── ③ 2026-08-14:⌃N/⌃P 改成**走行**,气泡间跳挪到 ⌘{ / ⌘} ────────────────
      //   用户拍板「忠于 emacs」。emacs 的 C-n/C-p 恒定走**行**,而"上一块 / 下一块文本"
      //   是 `M-{` / `M-}`(forward/backward-paragraph)—— 在对话记录里,「一段」就是一个气泡。
      //   所以 2026-08-12 那个气泡光标**没有被删掉,只是换了一记键**:它现在是 ⌘{ / ⌘}。
      //
      //   多出来的那半是他真正要的东西:光标能落到**字**上,于是 ⌃⎵ 设标记之后
      //   再移动就是选中(renderer/point.ts 的 transient-mark)。「用命令选文字」全靠这个。
      //
      //   ⚠️ **方向键 ↑↓ 仍然走气泡**(下面那一支)。理由是它们不是 emacs 的键,是通用的
      //   列表导航 —— 文件树、待办、候选列表全是"一格一格",对话记录跟着它们走才不别扭。
      //   而且长回答里几十行,用 ↑ 一行一行退回上一条回答是不可能的。
      //
      // 代价说清楚:接管了 ↑↓ 之后,这块区域**不再逐行滚**。读长回答用 ⌃V / ⌃⇧V 翻页
      // (page-down / page-up,设置里可改)—— 正好是 emacs 的分工:C-n/C-p 走"行",C-v/M-v 翻页。
      onKeyDown={(e) => {
        // 记录里嵌着能打字的东西(工具卡片里的输入框、可编辑区)时一律让开 —— 在里面按
        // ↑↓ / ⌃N 是移动文字光标,被这里抢走的话就是"输入框里方向键不好使"。同文件树那个 handler。
        const t = e.target as HTMLElement
        if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable) return
        const box = e.currentTarget

        // ⓪ ⌃U 和 `⌃U 5` 里那个 `5` —— **必须排在最前面**:它不是任何一条命令,是参数的一位。
        //    不先吃掉的话它会被当成普通按键漏下去。
        if (consumeListArg(e.nativeEvent, 'chat')) {
          e.preventDefault()
          return
        }

        // ① emacs 那两族(⌃N ⌃P ⌃F ⌃B ⌃A ⌃E ⌥F ⌥B ⌥⇧, ⌥⇧. ⌥{ ⌥} ⌃⎵ ⌃L ⌃U,
        //    以及杀死环里唯一一条在只读正文里有意义的 ⌥W「复制」)。
        //    键位读的是**当前生效的绑定**(设置里改过就跟着改),层写死 'chat' ——
        //    "我是哪一层"是这个 handler 的事实,不该从事件里去猜。
        // ①′ isearch(⌃S / ⌃R):进临时态,之后的按键由 isearch 自己在捕获阶段吃。
        //     焦点必须留在这块区域里 —— 它的落点是这里的 point,而 point 不是 DOM 焦点。
        // ⚠️ 这块地方 ⌃S / ⌃R 开的是 **swoop**,不是 isearch(理由写在上面 `swoopOn` 那段)。
        //    方向在这里没有意义 —— 命中是一张单子,不是"下一个",所以两记键同一个落点。
        const find = isearchCommandFor(e.nativeEvent, 'chat')
        if (find) {
          e.preventDefault()
          if (!box.contains(document.activeElement)) box.focus()
          openSwoopHere()
          return
        }

        const cmd = emacsCommandFor(e.nativeEvent, 'chat')
        if (cmd) {
          const was = pointOf(box)
          if (runEmacsInText(cmd, box)) {
            e.preventDefault()
            // 光标在 point 那儿,不在 DOM 焦点上 —— 但焦点必须留在这块区域里,
            // 否则下一记按键就到不了这个 handler(而且层栈会塌回 ['global'])。
            // 焦点停在一个链接、按钮上(⌘J 跳上去的)也收回来:光标已经走开了,⌥. 和回车不该还开它。
            // 停在光标刚离开的那一格上同理,而且长对话里它走远了会被卸掉,焦点就掉了。
            const at = document.activeElement
            const left = pointOf(box) !== was && focusedRow(box) !== pointOf(box)?.row
            if (!at || !box.contains(at) || at.closest(CONTROL) || left) box.focus({ preventScroll: true })
          }
          return
        }

        // ①″ ⌃V / ⌃⇧V(page-down / page-up):**光标已经落下来了**的时候,翻一屏挪的是
        //     point,不是滚动条(2026-09-20 修的那个 bug,整段理由在 point.ts 的 `pagePoint`)。
        //     没有 point、或者它早不在屏上时 `pagePoint` 返回 false —— 那一记原样放走,由
        //     emacs-scroll.ts 那道 window 监听纯滚动。
        //     ⚠️ 真接下来了就必须 `stopPropagation`:不拦的话 window 那道监听会在光标已经
        //        翻过一屏之后**再滚一屏**(React 的原生监听挂在根容器上,这一记停的是
        //        "根 → document → window"那一截)。
        const pageDir = pageScreenDir(e.nativeEvent)
        if (pageDir && pagePoint(box, pageDir, pageSpan(scrollerFor(box)), peekArg())) {
          takeArg() // 只滚的那一支不能取:参数归 emacs-scroll.ts 那道监听
          e.preventDefault()
          e.stopPropagation()
          box.focus({ preventScroll: true }) // 停在某一格上的话,那一格滚远了会被卸掉,焦点就掉了
          return
        }

        // ② 裸键(空格 / ⌫ / `<` / `>` / w,和列表那几记 n / p / g / ⇧G / `/` / `?` / q)走分层表。
        //    放在 emacs 那两族**之后**:那两族全带修饰键,而裸键的定义就是不带,两边不可能抢
        //    同一记 —— 但顺序写死一个,以后加键时才不用每次重新想一遍。
        chatKeymap.onKeyDown(e)
        if (e.defaultPrevented) return

        // ③ 方向键那一档:一格 = 一个气泡(2026-08-12 的契约,没有变)。
        //    它和 n / p **落到同一个 moveBubble 上**,不是第二份实现。
        const nav = listNavKey(e.nativeEvent)
        if (!nav) return
        e.preventDefault()
        moveBubble(nav, takeArg())
      }}
    >
      {/*
        阶段2(聊天虚拟滚动)的窗口切片:阈值以下 `virtualGroups` 是 null,`displayGroups`
        退化成把每个 section 原样包成同一种 `{sectionIndex,key,user,body}` 形状——两条路径
        共用下面**同一段**渲染代码,阈值以下的 DOM 和改造前逐字节一致(只是多套了一层
        `{sectionIndex: i, ...}` 的映射,不影响产出的元素)。
        `measureRef` 只在 `virtualize` 时真的接 ResizeObserver;阈值以下 `ref` 恒为
        undefined,等于没有这个属性。
      */}
      {virtualize && chatSpacer && chatSpacer.padTop > 0 && (
        <div style={{ height: chatSpacer.padTop }} aria-hidden="true" />
      )}
      {(virtualGroups ?? sections.map((sec, i) => ({ sectionIndex: i, key: sec.key, user: sec.user, body: sec.body }))).map(
        (g) => (
          // tabIndex={-1}:消息光标的落点(见上面 .chat__log 的 onKeyDown)。不进 Tab 序列 ——
          // 一段长对话几百轮,进了的话 Tab 得按到天亮。
          // 这一层**不再是**消息光标的落点(2026-08-12 起单位是气泡,见 .chat__log 的
          // onKeyDown),所以没有 tabIndex —— 留着的话 `.chat__row` 与它会各拿一次焦点,
          // ↑↓ 走出来就是"每两下才动一格"。它仍然是「一轮」这个语义的载体:c 组命令找不到
          // 按钮时退到它身上,`data-sec` 也还给浮动步骤清单用。
          // C1 的压暗:被改写的那一轮**之后**整段暗下去;被改的那一轮里,只暗她的回答,
          // 提问气泡自己不暗(它是你正在改的东西,压暗它等于把焦点也一起藏了)。
          <div
            className={`chat__section${dimFrom >= 0 && g.sectionIndex > dimFrom ? ' is-dim' : ''}`}
            key={g.key}
            data-sec={String(g.sectionIndex)}
          >
            {g.user && (
              <UserTurnBubble
                item={g.user}
                onImageClick={onImageClick}
                onRestore={onRestore}
                onPreview={onPreview}
                onFork={onFork}
                onForkRewind={onForkRewind}
                onEdit={onEdit}
                editing={editingId != null && g.user.id === editingId}
                afterQ={!!sections[g.sectionIndex - 1]?.user && sections[g.sectionIndex - 1]?.body.length === 0}
                measureRef={virtualize ? measureRef(g.user.id) : undefined}
              />
            )}
            {g.body.map((it) => {
              const tm = timeMarks.get(it.id)
              const took = tm?.tail?.took != null ? fmtTook(tm.tail.took) : null
              const now = Date.now()
              return (
              // VS Code CC-style timeline: every block in the agent's turn gets
              // a leading node dot (green = tool work, red = failure, etc.).
              // `chat__row` + tabIndex={-1}:消息光标的一格 = 这一块的**最外层盒子**
              // (连时间线上那颗节点一起框住)。挂在 .msg 上只框得住正文那一层,那正是
              // 用户 2026-08-11 报的「选中的内容只是第一部分」。
              <div
                className={`tl chat__row ${tlClassFor(it)}${g.sectionIndex === dimFrom ? ' is-dim' : ''}`}
                key={it.id}
                data-row={it.id}
                // 这一轮**真正的**第一块(不是"这一屏里渲染出来的第一块"):虚拟化开窗会从一轮的
                // 中间切进来,那时 CSS 的 `:not(.tl + .tl)` 会把半截的第一行认成回合首行。手账皮
                // 在这一行挂头像和名字、还加了行高 —— 认错的话同一行的高度会随窗口进出变来变去,
                // 量出来的高度表跟着抖。所以判据放在数据上,不放在兄弟关系上。
                data-turn-first={sections[g.sectionIndex]?.body[0]?.id === it.id ? '' : undefined}
                // 这一轮的最后一块、而且下一轮是你的提问:手账皮在这一行底下给那条提问上方的
                // 「我」和头像腾地方(那条提问的根盒子就是气泡本身,没有一层能垫 padding)。
                // 判据同上放在数据上 —— 开窗切在这一轮中间时,渲染出来的最后一块不是真的最后一块。
                data-before-q={
                  sections[g.sectionIndex]?.body.at(-1)?.id === it.id && sections[g.sectionIndex + 1]?.user ? '' : undefined
                }
                // 这一行底下要画日期分隔线(下一轮提问跨了天 / 隔了 30 分钟以上)。线本身绝对定位在这一行
                // 的 padding-bottom 里 —— 必须长在被量高的行盒子里,夹在两行之间的元素虚拟化量不到。
                data-daybreak={tm?.daybreak != null ? '' : undefined}
                tabIndex={-1}
                ref={virtualize ? measureRef(it.id) : undefined}
              >
                {/* 她开始出东西的时刻。只有手账皮画(并进头像旁的「Selena · 09:15」),别的皮 display:none。 */}
                {tm?.who != null && (
                  <span className="tl__who" aria-hidden="true">
                    {fmtClock(tm.who, now)}
                  </span>
                )}
                <span className="tl__node" aria-hidden="true" />
                <div className="tl__body">
                  <ChatBubble
                    item={it}
                    onRestore={onRestore}
                    onImageClick={onImageClick}
                    onOpenFile={onOpenFile}
                    onOpenDetail={onOpenDetail}
                    onOpenPlan={onOpenPlan}
                    onOpenVerify={onOpenVerify}
                  />
                  {/* 这一轮的收尾:「09:18 · 用时 3 分钟」(写完的时刻,不是开始时刻)。各皮都画。 */}
                  {tm?.tail && (
                    <div className="tl__time" data-took={took ? '' : undefined}>
                      <span className="tl__time-at">{fmtClock(tm.tail.at, now)}</span>
                      {took && <span className="tl__time-took">用时 {took}</span>}
                    </div>
                  )}
                </div>
                {tm?.daybreak != null && (
                  <div className="tl__daybreak" role="separator">
                    {dayLabel(tm.daybreak, now)}
                  </div>
                )}
              </div>
              )
            })}
          </div>
        )
      )}
      {virtualize && chatSpacer && chatSpacer.padBottom > 0 && (
        <div style={{ height: chatSpacer.padBottom }} aria-hidden="true" />
      )}
      {/* B1:权限卡长在时间线**末尾**。权限挂起时 agent 是阻塞的,所以"末尾"恰好就是
          "触发它的那次工具调用之后" —— 位置本身在讲因果,不需要任何连线或者角标去解释。

          ⚠️ `active &&` 这一条是**必须的**,不是优化:藏起来的标签也是 mounted 的
             (display:none 而已),而卡一挂载就往取消链上登记一条 Esc。不筛的话,一记 Esc
             会去拒掉一张你根本看不见的卡(而且 agent 那头当场收到拒绝)。
             代价说清楚:别的会话卡着等你时,这儿画不出来 —— 那半归标签条上的角标管。 */}
      {active && batch.length > 0 && (
        <PermissionCard
          key={batch[0].requestId}
          req={batch[0]}
          batch={batch}
          onAnswer={(behavior, message) => onAnswerPerm(tab.id, [batch[0]], behavior, message)}
          onAnswerBatch={(behavior) => onAnswerPerm(tab.id, batch, behavior)}
          // 狂飙模式 = 模型选单底下那个开关(同一条 IPC)。main 打开开关时会把这个标签
          // 上停着的卡一并放行、发撤卡广播,所以这里不用再答卡。
          allowAll={!!tab.allowAll}
          onAllowAllChange={(on) => void window.api.agent.setAllowAll(tab.id, on)}
        />
      )}
      {/* 同一件事,澄清向导那份(2026-08-20 内联化)。画在权限卡之后 —— 两者同时挂起时
          先解权限、再答问题是更自然的顺序,而且 SDK 那头本来就是先后两件事,不会同时发生。 */}
      {active && ask && (
        <QuestionCard
          key={ask.requestId}
          ask={ask}
          onAnswer={(answers) => onAnswerAsk(tab.id, ask, { kind: 'answer', answers })}
          onSkip={() => onAnswerAsk(tab.id, ask, { kind: 'cancel' })}
        />
      )}
      {/* 自己画的那根光标(只读内容里浏览器不画插入符)。画在这块区域**里面**只是为了
          让它跟着标签一起卸载 —— 它自己是 position:fixed 的,不参与这里的布局,也不会
          被气泡的 overflow 裁掉(见 point-caret.tsx)。 */}
      {active && <PointCaret scopeRef={logRef} active={caretOn} />}
      {/* 在 AI 回答上选中一段评论(chat-comment.tsx)。藏着的那几份也挂着:卡片得一直画在原处,
          切回来不该闪一下才冒出来;选区和 ⌘⇧M 只有活跃那份接。篮子同 Edit 卡那一格(会话 id)。 */}
      <ChatCommentLayer rootRef={logRef} storeKey={tab.id} active={active} />
    </div>
    </BgNoteNavCtx.Provider>
    </ChatTaskCtl.Provider>
    </ChatProjectDir.Provider>
  )
})
