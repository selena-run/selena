/* eslint-disable max-lines -- 拆分计划见 设计文档 P3-1/P3-2,已按同一份文档的并发约束暂缓(这条分支上还有别的 session 在持续改这个文件) */
import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type Dispatch, type DragEvent as ReactDragEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type SetStateAction } from 'react'
import { flushSync } from 'react-dom'
import { startSashDrag } from './sash'
import { clampChatFrac, clampTermHeight, isPaneCommand, resizePane } from './pane-resize'
import { runMxCommand } from './mx-commands'
import { RemotePill } from './phone-settings'
import { usePreviewPopover } from './preview-popover'
import { useDismiss } from './use-dismiss'
import { useEngineUsage } from './useEngineUsage'
import { UsagePill } from './usage-pill'
import { useVoiceControl } from './voice-control'
import { useHistory } from './useHistory'
import { focusComposer, focusHomeless } from './focus-return'
import { usePanels, usePanelUndo, usePreviewMax, useToolbarYieldsToMax } from './usePanels'
import { coverAtHand, coversToShut, NOT_A_FILE_HERE, paperIsHalf, savedAsYouGo, type Cover, type Covers } from './cover-yield'
import { landingOf, paneOfLayer, paneToClose, paneToMaximize, stepPane, treeShown, visiblePanes, whatToClose, type PaneId, type PaneScene } from './pane-cycle'
import { lastPane, notePane, paneBoxes, recentPanes, walkPanes, type Direction } from './pane-move'
import { useButler, useButlerLeave } from './useButler'
import { useButlerAutoHide } from './butler-autohide'
import {
  prefersStill,
  useArrival,
  useFlip,
  useLeave,
  useLeaving,
  useTabIndicator,
} from './motion'
import { useDragReorder } from './tab-dnd'
import { useTasks } from './useTasks'
import { TaskClockText } from './task-clock'
import { UndoToast } from './undo-toast'
import { useSettings } from './useSettings'
import { useMacros } from './useMacros'
import { modelsKeyOf, useModelRows } from './useModelRows'
import { useDailySuggestions } from './useDailySuggestions'
import { useAccountUsage, useUsagePolling } from './useAccountUsage'
import { useSuggestPause } from './useSuggestPause'
import { EngineResetGift, ResetGift } from './reset-gift'
import { scrollOther, useEmacsPaging } from './emacs-scroll'
import type { ChatScrollMemo } from './chat-rows'
import { bottomMoved, followHold, pageDirOf, wheelDeaf } from './follow-hold'
import { badgeCount, turnEndIsFinal, turnEndNotice, turnFailed } from './notices'
import { catchUpOnce, landBacklog, orderedIntake } from './catch-up'
import { IconThemeContext, getIconTheme, useIconTheme, DEFAULT_ICON_THEME_ID } from './icons'
// §17.7 那行诊断状态字的数据源。
// ⚠️ 这一条是**静态** import,不走下面那个 11MB 的懒加载分包 —— `editor/diag-status`
//    和它依赖的 `editor/code-nav` 都是纯数据模块(一行 monaco、一行 react 都不 import),
//    所以静态引它不会把编辑器那包拽进主 bundle。往那两个文件里加 import 之前先看一眼
//    这句话:它们一旦碰到 monaco,首屏就多了 11MB,而且不会有任何报错。
import { describeProject, docStatusVersion, panelDocs, subscribeDocStatus } from './editor/diag-status'
// 同上:这两个也只 import react + diag-status,没有 monaco。
import { DiagDots, dotsLabel } from './editor/diag-dots'
import { DiagPanel } from './editor/diag-panel'
// The editor domain (Monaco + xterm, ~11MB) loads on demand — split into its own
// chunk so a session that never opens the 代码 tab doesn't pay for it at startup (P3-15).
// Both entries resolve from the SAME dynamic import, so the chunk fetches once.
const EditorPane = lazy(() => import('./editor').then((m) => ({ default: m.EditorPane })))
// 直接指 ./editor/terminal 而不是 ./editor —— 后者会把 monaco/git 那一整包也拽进来,而底部
// 终端在没有代码面板的场合(右侧面板收着、只看预览)也要能开。
const TerminalPanel = lazy(() => import('./editor/terminal').then((m) => ({ default: m.TerminalPanel })))
// The chat tool-detail modal renders its body in Monaco — lazy from the SAME editor
// chunk so Monaco never lands in the main bundle (only fetched when the modal opens).
// 单独摊开一个文件的右侧标签(拖到标签条 / 右键「在新标签页中打开」)—— 同一个 Monaco 分包,
// 只读地渲染源码/图片,不带 EditorPane 那整套自动保存/git 状态机。
const FilePreviewPane = lazy(() => import('./editor').then((m) => ({ default: m.FilePreviewPane })))
// 「记忆」那一档 —— 自己一个分包,而且**刻意不走 ./editor**:它只画一块 `<pre>`,
// 没有 Monaco/xterm 的份(整段理由在 notes-pane.tsx 的头注)。从 ./editor 里导就等于
// 看一眼笔记要先拖 11MB 进来。
const NotesPane = lazy(() => import('./notes-pane').then((m) => ({ default: m.NotesPane })))
// The 待办 (Tasks) view — its own lazy chunk, mounted resident like the editor.
// 启动后空闲时预取(见 App 里那条 effect):首次 ⌥M a j 不再等分包、也不闪占位。
const TasksPane = lazyWithPreload(() => import('./tasks'))
// magit 那一层 —— 2026-08-17 从 EditorPane 里搬上来,它现在**独立于右侧面板**
// (理由整段写在 editor/magit-overlay.tsx 的头注释里)。
// ⚠️ 必须 lazy:整套 magit(界面 + 命令层 + 导出的菜单与键位表)分量不小 ——
//    直接 import 就等于把整套 git 界面塞进首屏包,而大多数启动根本不会叫出它。
//    指 ./editor/magit-overlay 而不是 ./editor,同 TerminalPanel 那条:后者会把
//    monaco 那一整包也拽进来,而这一层只有并排对比那一屏用得上,另行 lazy。
const MagitOverlay = lazy(() => import('./editor/magit-overlay').then((m) => ({ default: m.MagitOverlay })))
// helm-ag 的批量编辑(⌃C ⌃E)。lazy 同上:它带着整套 Monaco。
const AgEditPane = lazy(() => import('./editor/ag-edit-pane').then((m) => ({ default: m.AgEditPane })))
import { AnchoredPopover, baseName, boundKeyLabel, clampEditorFont, clickAndFocus, EDITOR_FONT_DEFAULT, editorPrefs, eventSignature, focusRegion, formatSignature, formatStoredPath, IconLayout, IconLayoutPreset, IconPanelBottom, IconPanelTop, IMAGE_ID_RE, imageIdUrl, kbRef, loadEditorPrefs, menuNavKeyDown, setEditorPrefs, shortcutCaptureRef } from './ui-shared'
import { focusLayers, landOnRightPane, refreshLayers, startLayerReporting } from './layer-report'
import { lazyWithPreload } from './lazy-preload'
import { commandFocus } from './local-command'
import { useFloater } from './floater'
// pushSite/siteNow = 跳转环的两头。⌘F 开栏时压一次(见下面 onFindInPage 那段)——
// isearch / swoop / ⌘F 共用同一个环,不然 ⌥, 回到哪儿取决于你刚才用了哪一个。
import { configureIsearch, isearchActive, pushSite, siteNow } from './isearch'
// ⌘F 的查找栏。两块容器共用这一条(对话记录 / 预览容器),差别收在 FindDriver 后面 ——
// 见 find-bar.tsx 的文件头。
import { FindBar, type FindDriver } from './find-bar'
import { clearChatFind, runChatFind, type FindTally } from './find-chat'
// 右面板那份文档(md 预览 / 方案)那一路 —— 找法和对话逐字相同,只多"现打 data-row"一步。
import { docRootIn, runDocFind } from './find-doc'
// 同一块 doc 区域里的 **html 预览**那一路 —— 不透明源,找在墙那边做,这边只递话、收数。
import { clearHtmlFind, htmlFrameIn, onHtmlFound, runHtmlFind } from './find-html'
import { cancelArg, carryArg, commandArg, fullCommandArg, onPrefixArg, sayNoRoom } from './prefix-arg'
import type { Given } from './emacs/prefix-arg'
import { rowElement, whenMounted } from './point'
import { coerceRecentCommands, noteCommandUsed } from './emacs/command-match'
import { coerceRecentSlash, coerceSlashCounts, hotSlashNames, noteSlashCount, noteSlashUsed } from './slash-match'
import { isCommandId, type CommandId } from '../../shared/commands'
// 「最近碰过什么文件」的两张表 —— `⌥M p f` 的前两档靠它,见 renderer/frecency.ts 的文件头。
import {
  coerceRecentFiles,
  emptyRecentFiles,
  freshWithin,
  mergedRecent,
  noteInTable,
  OPENED_MAX,
  pathsOf,
  WRITTEN_MAX,
  type RecentFiles
} from './frecency'
// 其余键盘宏符号(MACRO_MAX_REPEAT/appendStep/clampRepeat/describeMacro/runMacro/
// saveMacro/Macro/MacroStep)P3-1 拆进了 useMacros.ts,这里只留持久化 hydrate 要用的
// coerceMacros。
import { coerceMacros } from './emacs/kbd-macro'
import {
  currentIndex,
  describeSite,
  goBack,
  goFileStep,
  goForward,
  goTo,
  pushJumpFor,
  ringEnds,
  ringFileEnds,
  ringList,
  ringOf,
  shiftSites,
  withRing,
  type JumpRing,
  type JumpRings,
  type JumpSite
} from './emacs/jump-ring'
import { configureSiteShift, currentSite, currentSiteAt, restoreSite } from './jump-sites'
import { gotoOutline } from './outline'
import { startLossage } from './lossage'
import { configureHtmlDocJump } from './editor/html-doc-bridge'
import { DOC_FULL_CLASS, docIsFull, toggleDocFullscreenByKey } from './editor/doc-fullscreen'
import type { JumpNavProps } from './jump-nav'
import { CANCEL_LEVEL, configureCancelRouting, useCancelable } from './cancel-stack'
import { clearMessage, message, onMessage } from './echo'
// Magic Mouse / 触控板的两个手势(2026-09-09):双指轻点缩放 + 横扫前进后退。
// 两者都在主进程收(它们没有 DOM 事件,整段在 main/gestures.ts 文件头),而"指针压着哪块
// 面板"只有这一侧知道 —— 于是两条都在这儿按**指针位置**分派(同一张登记表,
// gesture-zoom.ts):轻点 → 那块面板缩放一档;横扫 → **只有预览面板**才走跳转环一格。
import { fireSwipeNav, installSwipeNav, installTapZoom, pointerNow, swipeHitsPreview, tapZoomWord } from './gesture-zoom'
import { useChatZoom } from './chat-zoom'
import { renderZoomOf } from './render-zoom'
// readNumber/readString(宏的两处数字/文本输入提示)P3-1 拆进了 useMacros.ts,这里
// 只留 completingRead(configureKillRingUi 还要用它)。
import {
  Minibuffer,
  completingRead,
  loadMinibufferHistory,
  onMinibufferHistory,
  onMinibufferOpen,
  readString
} from './minibuffer'
import { configureKillRingUi, copyText, noteOtherCommand, oneLine } from './kill-ring'
import { configureDabbrev } from './dabbrev'
import { replaceIn } from './text-edit'
// magit 那一层的 scope。⚠️ 这两条都**不会**把编辑器那一整包拽进首屏:project-scope 是一个
// 只有 context + 参数绑定的轻文件。
import { ProjectScopeProvider } from './editor/project-scope'
import { coerceHistories, type HistoryRings } from './emacs/minibuffer'
import type { DescribeAnswer, LayerStack } from '../../shared/keymap'
import { effectiveLeaderKeys } from '../../shared/leader'
import { LAYOUTS, matchLayout } from '../../shared/layouts'
import { PANELS, type PanelId } from '../../shared/panels'
import { DescribeKey, describeLine } from './describe-key'
import { ScratchPad } from './scratch'
import { scratchGoesBack, scratchLayout, toggleScratchMax } from './scratch-layout'
import { resultDrawer } from './scratch-result'
import { hasWorkPending, pendingTitle, usePendingReconcile } from './activity-pending'
import {
  IconGear, IconBell, IconTasks,
  IconPanelRight, IconPanelLeft, IconMonitor, IconTablet, IconPhone, SelenaMark, BrandVine, BrandCoin,
  IconCodeGlyph, IconMemoryGlyph, IconGlobeGlyph, IconStopwatchGlyph,
  IconLayersGlyph, IconKeyGlyph, IconWarnGlyph, IconSunGlyph,
  IconGrow, IconShrink, IconCartridgeGlyph
} from './glyphs'
import { HistorySidebar, relTime } from './history-sidebar'
import {
  chooseMentionTarget,
  listedAsHits,
  mentionPatternDir,
  expandHomeMention,
  isPatternMention,
  joinMentionDir,
  mentionSearchQuery,
  setDirMentionOpener,
  setFileMentionOpener,
  setFileMentionRoot,
  verifyFallbackTarget
} from './file-mentions'
import { fileKind } from '../../shared/file-kind'
import { ErrorBoundary } from './error-boundary'
import {
  landingAfterClose,
  moveNextTo,
  nextResident,
  projectLocalKeys,
  residentRenderOrder,
  scrollLeftToReveal,
  stateAfterClose,
  stateAfterRemove,
  stripOrder,
  normalizeRightSel,
  OPEN_KEY,
  CODE_ID,
  NOTES_ID,
  PIN_SEP,
  type PaneVitals
} from './project-strip'
import { ProjectSwitchHUD } from './project-switch-hud'
import { jumpAndFlash, useProjectSwitchKeys, useProjectSwitchView } from './project-switch'
import { useProjects } from './useProjects'
import { useTypingHeartbeat } from './typing-heartbeat'
import { useTabs } from './useTabs'
import { cancelKill, closeGraceText, flushKills, needsCloseGrace, scheduleKill } from './close-grace'
import { closeSide } from './side-chat-store'
import { CloseGraceToast, type CloseUndo } from './close-grace-toast'
import { replaceableBlank } from './blank-tab'
import { projectBusy, projectSignalsOf, tabSignalsSignature, type ProjectSignals } from './project-signals'
import { nextPendingCard, openPromptWaits, promptBannerFor, promptBannerKey, type PromptWait } from './prompt-banner'
import { landAsk, landLivePrompts, landPerm, withRequest, withoutRequest } from './live-prompts'
import { landLiveLevels } from './live-levels'
import { engineOfNextTurn, useLiveEngines, type NextTurnEngine } from './live-engines'
import { disposeRightTab, tabGlyph, unknownRightTab } from './right-tabs'
import { useRightPane, MAX_FIX_ATTEMPTS, previewErrSig } from './useRightPane'
import { useTrafficLightSync } from './useTrafficLightSync'
import { useRewind } from './useRewind'
import { CloseConfirm, Lightbox, LoginModal, QuitConfirm, SudoAskpassCard } from './overlays'
import { PluginTerminalHost } from './plugin-terminal'
import { PluginPanelPane } from './plugin-panel'
import { coerceClosedPanels, markPanelClosed, pluginTabId, type ClosedPanels } from './plugin-tabs'
import { usePluginPanels } from './usePluginPanels'
import { usePanelJump } from './panel-jump'
import { MermaidHoverButton, MermaidViewer, type DiagramView } from './mermaid-viewer'
import { Helm, helmOpen, onHelmOpen, openHelm, resumeHelm, type AnyHelmSource } from './helm'
import {
  activeCodeNavSite,
  visibleCodeNavSite,
  findReferences,
  gotoDefinition,
  gotoSymbol,
  renameSymbol,
  setCodeNavDeps
} from './editor/code-nav'
import type { LspLocation, LspReference, LspSymbol, LspTextEdit } from '../../shared/lsp'
import {
  agSource,
  agWide,
  AG_DEBOUNCE_MS,
  buildCommandSourceDeps,
  closedTabSource,
  commandSource,
  fileSource,
  IDLE_MAX,
  jumpSource,
  definitionSource,
  referenceSource,
  renameEditSource,
  confirmPathsSource,
  symbolSource,
  sessionSource,
  projectSource,
  runCommandSource,
  stopCommandSource,
  tabSource,
  newTabSource,
  mxSession,
  type ClosedCandidate,
  type CommandSourceDeps,
  type FileSourceDeps,
  type JumpCandidate,
  type SessionCandidate,
  type TabCandidate
} from './helm-sources'
import { parseAgQuery } from '../../shared/ag-query'
import type { SearchHit } from '../../shared/fs'
import { describeSkips, loadAgRows, type AgEditFs, type AgEditSession } from './ag-edit'
import type { AgEditHandle } from './editor/ag-edit-pane'
import { saveAll, saveCurrent, type FilePreviewGuard, type SaveTarget } from './editor/save-report'
import { touchedFiles } from './session-touched-files'
import { AvyJump } from './avy-jump'
import { LinkHints, otherPage, type LinkTagging } from './link-hints'
import { putStringBack, STRING_EDIT_UP, StringEditor, type StringEdit } from './string-edit'
import {
  activeChatLog, ChatTabbar, ChatTimeline, Composer, copyable, cursorRow,
  EmptyState, expandSettling, MODES, roundsIn, SessionFilesButton,
  ToolDetailModal, TurnHud, useMainAccounts,
  buildToolDetail, revealWaitingCard, type AnswerAsk, type AnswerPerm, type ComposerApi, type RowSink
} from './chat-views'
import { RecommendationsPanel } from './recommendations'
import { Avatar } from './butler-avatar'
import {
  nextRightId, emptyTab, tabFromPersisted, tabFromStub, applyPhonePatches, dirtyTabLogs, restoreRewritesLog, toPersistedTab,
  summarizeTitle, applyBatch, thinkStamper, groupSections,
  attachmentMeta, buildWireText, undoSettled
} from './chat-log'
import { claimHostRun, markHostRunExit } from './host-run-claim'
// 应用**内部**那条拖拽(文件树的行 / 会话里的文件名 → 输入框)。载荷是绝对路径,收下端
// 照旧汇进 files.read,所以和上面那份分类器是同一条路。
import { hasInternalFileDrag, readFileDrag } from './file-drag'
import { createdFileFrom, docWriteFrom, htmlWriteFrom } from './auto-preview'
import { SettingsView, DevInfoView, type SettingsJump } from './settings'
import { NotificationCenter } from './notification-center'
import { LinkLayer, configureLinkJump } from './link-open'
import { openAtPoint, openRefOnLine } from './open-at-point'
// 模型/用心程度/模式的三张单子 —— **全 app 一份**(手机端 import 的是同一个文件)。
import { isKnownClaudeModel, modelListFor, effortToWire } from '../../shared/agent-choices'
import type { AgentEvent, ImageInput, SudoAskpassRequest } from '../../shared/agent'
import { MAX_NUMBERED, TabNum, tabKeyShortcut, useTabNumberKeys } from './tab-numbers'
import { directKeyAt } from '../../shared/focus-tabs'
import { fillTints } from './tab-tint'
import { LeaderPanel, useLeaderPrefix } from './which-key'
import { useLeaderImePark } from './leader-ime'
import { PanelHelp } from './panel-help'
import { IntegrationsHost } from './integrations'
import { useFieldFallback } from './emacs-field-fallback'
import { useUndoRoutes } from './undo-routes'
import type { PluginPanelView } from '../../shared/plugins'
import type { AppCommand, MxCommand, FileCommand, FindScope, GitCommand, HangerChoice, KeybindAction, MdPreviewMode, MotionChoice, PersistedState, PreviewColorMode, ResizeCommand, RightTabCommand, SkinId, TabStyle, ThemeChoice, UiCommand, WindowCommand } from '../../shared/store'
import { DEFAULT_HANGER, defaultKeybindings, DEFAULT_MOTION, DEFAULT_SKIN_ID, DEFAULT_TAB_STYLE, normalizeHanger, STORE_VERSION } from '../../shared/store'
// 品牌文案的唯一事实来源(第 31 轮)。⚠️ `./skins` 会连带 import 两份 skin CSS —— 但那两份
// 已经被入口 main.tsx 静态 import 过(排在 ./styles.css 之后,顺序有注释钉着),这里再 import
// 拿到的是**同一个模块**,CSS 不会二次进 <head>,不触发 styles.lint.test.ts 那条分包告警讲的坑。
import { brandOf, findSkin, useSkinCatalogVersion } from './skins'
import { applySkin } from './skins/inject'
import { useMyName } from './use-profile'
import { ButlerVine, useHangerAnchor } from './butler-hanger'
import type { ProjectList } from '../../shared/project'
import type { NavTarget } from '../../shared/nav'
import { ProjectToolbar } from './project-toolbar'
import { commandsOfKind, useProjectCommands } from './useProjectCommands'
import { counterpartOf } from '../../shared/impl-test'
import { lastOpenedFile } from './editor-local-keys'
import { dirQuery, findFile, parseFindQuery } from './find-file'
import { coerceBookmarks, findSaid, type Bookmarks, type ChatAt } from './bookmarks'
import { lsGit, type OpenedFile } from './helm-ls-git'
import { writeFileAs, type AskWhereDeps, type OpenDoc } from './write-file'
import { runContextCommand } from './context-commands'
import { copyFileAs } from './copy-file'
import { clockCancelCommand, clockInCommand } from './clock-commands'
import { agQueryFor } from './app-commands'
import { queryReplace } from './query-replace'
import { runAppCommand, searchDirAtHand, textAtHand, type AppCommandHost } from './run-app-command'
import { spoken, textOf } from './swoop'
import { setPreviewThemeDefaults } from './editor/preview-theme'
import { KIND_INFO, type MergedCommand, type RunKind } from '../../shared/run-commands'
import type { NewTabStub } from '../../shared/api/agent'
import type { ExitReason } from '../../shared/api/terminal'
import type { RunUrlEvent } from '../../shared/api/run'
import type { CloseAsk, Harness, HarnessCaps, QuitAsk } from '../../shared/api'
import { authLoginTarget, LOCAL_CLAUDE_HARNESS_ID } from '../../shared/harness'
import { HarnessCapsContext, capsForProject, capsForTab, harnessIdForProject, runtimeForHarness } from './harness-caps'
import { engineLabel, ENGINES, nextMode, ownLoginName } from '../../shared/engines'
import { isUsageSource, USAGE_SOURCE_IDS, type UsageSource } from '../../shared/usage-detail'

/** 只有 Claude 的订阅按模型分周额度;别的引擎不挑。模块级常量:给 memo 组件的 prop 不能每帧换引用。 */
import { VM_AUTH_EMPTY, isApiAnsweredUsage, visibleVmAuthEngine, vmAuthReduce } from './vm-auth-banner'
import { clearComments, formatReviewMessage, getComments } from './review-comments'
import { ReviewKeyCtx, ReviewSendCtx } from './review-ui'
import { PlanView } from './plan-review'
import { OFFLINE_COPY } from './harness-degrade'
import { NewProjectDialog } from './new-project'
import { ReportingDraftMap } from './draft-report'
import type {
  Attachment,
  ChatItem,
  ComposerDraft,
  RightTab,
  Tab,
  ToolDetail,
  UserChatItem
} from './chat-types'
import { bgCountOf } from './chat-types'


// MODE_ICONS 搬进了 chat-views.tsx(P3-2 第 6 刀 cluster E1)——只喂给同样搬过去的 MODES,
// 这儿不再需要它,也不用导出。

/** Example prompts for the daily workspace (日常工作台) — no project attached: ad-hoc
 *  questions, one-off scripts, notes, ops troubleshooting.
 *  Static (not AI-generated) on purpose: 日常工作台 的开场不随日期变,它就是这几类。 */
const GENERAL_EXAMPLES = [
  '这条命令为什么报错?',
  '查一下 3000 端口被哪个进程占用了',
  '写个脚本把这批文件批量改名',
  '把这几段话整理成一篇笔记'
]

/**
 * 环走到头时回显的那两句 —— **键位(⌥, / ⌥.)和工具条上那两颗箭头共用同一份**。
 *
 * 抬到模块级是因为它有两个调用点(jumpStep 上那条"两份实现会分叉"),而这两句现在还得
 * 说清一件事:**环是按项目分桶的**(jump-ring.ts 顶上的 ③)。不点出"这个项目",在 A 里
 * 跳过一堆之后切到 B 按 ⌥, 看到"没有更早的位置了",读起来像是环被谁清空了。
 */
const JUMP_EMPTY = {
  back: '这个项目里没有更早的位置了',
  forward: '这个项目里已经是最新的位置了',
  // 预览上横扫 / 工具条箭头只走文件(goFileStep)。那一侧可能还有对话位置 ⌥, 走得到,
  // 说"没有更早的位置了"就是假话。
  fileBack: '这个项目里没有更早看过的文件了',
  fileForward: '这个项目里已经是最新看过的文件了'
}

/**
 * jumpStep 是从哪条路发起的。三条路的差别(2026-12-15 起):
 *   · `key`(⌥, / ⌃⌥,):整个环一格格走,落地送焦点、照位置切对话;
 *   · `toolbar`(预览工具条那两颗箭头):只走文件、不切对话,落地送焦点(点按钮时焦点已离开输入框);
 *   · `swipe`(预览上横扫):只走文件、不切对话、不送焦点,「当前位置」按扫的那块面板取。
 */
type JumpVia = { kind: 'key' } | { kind: 'toolbar' } | { kind: 'swipe'; from: Element | null }

// 每日灵感那一簇(EMPTY_EXAMPLES / SUGGEST_LS_KEY / readSuggestMirror / parseSuggestResult /
// useDailySuggestions)搬进了 useDailySuggestions.ts(A1,2026-10-31),见文件顶部的 import。

// How many recently-active chat tabs stay mounted (hidden) at once, so switching back to one
// is a display toggle instead of a full timeline remount. Bounds resident DOM/observers.
const RESIDENT_TAB_CAP = 6

/**
 * agent 事件攒多久提交一次(毫秒)。见下面 onEvent 里那段「事件合并」的注释。
 *
 * 这个数字是扫出来的,不是拍的(e2e/labs/_stream-perf-probe.mjs,dev 形态,**4 路同时流式 + 打字**,
 * 按键→上屏 p95,各三轮):
 *
 *   逐条提交 50.6  ·  按帧(rAF) 49.5  ·  16ms **16.3 / 17.4 / 17.7**  ·
 *   33ms 21.1 / 21.1 / 19.9  ·  50ms 22.3 / 17.1 / 16.1
 *
 * ⚠️ 别想当然地把它调大。攒得越久,单次提交要处理的批越大、那一下阻塞越长,击键就更容易
 *    堵在它后面 —— 最长一次按键延迟在 16ms 档是 17~24ms,而 33/50ms 档会窜到 55~58ms。
 *    对手感来说**多而小的块好过少而大的块**,和"合并得越狠越好"的直觉正好相反。
 */
const FLUSH_MS = 16
// MAX_FIX_ATTEMPTS/previewErrSig/shortRelPath 搬进了 useRightPane.ts(P3-1 第 5 簇),
// 见文件顶部的 import。

/** 人自己关掉登录框之后,这段时间内不再自动弹回来(见 openLoginForAuth)。 */
const LOGIN_REPOP_QUIET_MS = 5 * 60_000

/**
 * `manualJumpUntilRef` 这个"手动跳转飞行中"窗口期多长(毫秒)——见该 ref 的头注。
 *
 * `GOTO_SEC_SETTLE_FRAMES`(chat-views.tsx,12 帧 ≈ 200ms)是等目标 section 挂出来的轮询
 * 预算;挂出来之后还要补一次 `scrollIntoView({behavior:'smooth'})`,平滑滚动动画本身也要
 * 走几百毫秒,这期间虚拟化窗口还会跟着挂载/卸载行、继续触发 RO/MO。这里给够两段加起来的
 * 冗余——`onManualJump()` 在两处都会调用、把窗口往后推,所以这个数字只要盖住**单次**调用
 * 到下一次调用之间的间隙,不用一口气盖住全程。
 */
const MANUAL_JUMP_SETTLE_MS = 600

/** 人的手(滚轮 / 按键 / 鼠标)离开会话区多久之后,总高变矮带来的 `scrollTop` 下降才认作浏览器夹的、
 *  不是人翻的 —— 见 `onLogScroll`。触控板惯性期间 wheel 一直在来,间隔远小于它。 */
const HAND_QUIET_MS = 400



// useDismiss 本来在这儿有一份本地定义,和 use-dismiss.ts 那份(P2-3 抽出去的"唯一实现")
// 逐字节相同(只差一个 `export`)——之前误以为这俩是两码事,写进了 fae1187 的提交说明里当
// RewindMenu 暂不搬的理由,是个误判:App.tsx 自己压根没 import 那份共享实现,只是从没跟着
// P2-3 迁过来,留了这份没删掉的重复。现在改成从 './use-dismiss' 原样 import,RewindMenu 也
// 能跟着搬进 chat-views.tsx 了(它俩用同一份 useDismiss,不算循环依赖)。


// activeChatLog/revealWaitingCard 搬进了 chat-views.tsx(P3-2 第 7 刀 cluster E2)——
// 这儿还要用(⌘F 的落点、⌥M j a),导出后原样 import 回来。

/**
 * ⌘F 在**那些自己已经有搜索框的面板**里的落点(2026-09-04,目前只有待办)。
 *
 * 认 `data-find-input="<scope>"` 这个显式锚点,不认类名 —— 同 focusRegion 的理由:
 * 类名是样式的名字(换个皮肤就可能动),而「⌘F 落在这里」是一条契约。别的面板要接
 * ⌘F,给它的输入框加一个这个属性就行,不用回来改这个函数。
 *
 * ⚠️ **不重试**(和 focusRegion / focusSoon 刻意不同):这条路能走到,前提就是那块面板
 *    此刻在层栈里拿着焦点(主进程的 findScopeFor 认的就是这个)—— 它必然已经挂好了。
 *    加重试反而会掩盖"锚点写错了"这种真错:该当场没反应的时候,它会安静地等 1.5 秒。
 *
 * `select()` 而不是把光标停在末尾:再按一记 ⌘F 的浏览器语义是「重新开始搜一个词」,
 * 而上一个词往往只差一两个字 —— 全选让"直接打"和"接着改"两种意图都成立。
 *
 * ⚠️ **只聚焦,不闪**(2026-09-04 用户拍板)。第一版在这儿加了一下 `is-find-flash` 的
 *    描边动画,理由是"空框时 select() 什么也看不出来,而这一记键在别的容器里是摆出一整条栏"
 *    —— 用户的回答是那一下多余:光标进了框,焦点环本来就看得见,再闪一次是噪音。
 *    连带 styles.css 里那段 `@keyframes find-flash` 也一起摘了。
 *
 * 回「光标进去了没有」:框在、但此刻藏着(只露着录入框那会儿)也算没有。
 */
function focusFindInput(scope: FindScope): boolean {
  const el = document.querySelector<HTMLInputElement>(`[data-find-input="${scope}"]`)
  if (!el) return false
  el.focus()
  el.select()
  return document.activeElement === el
}

/**
 * 「右面板此刻那份文档」那块外壳 —— md 预览 / 方案 / html 预览三者共用这一个锚点。
 *
 * ⚠️ **限定在 `.pane--preview` 里**,而且认的是 `data-focus-region="doc"` 而不是类名。
 *    不限定的话会撞上常驻的编辑器面板:它们是**藏着没卸载**的(styles.css 的
 *    `.editor.is-hidden`:visibility + content-visibility,不是 display:none),querySelector
 *    照样选得中 —— 表现是"高亮画在一块看不见的 DOM 上,数字还在动"。挂锚点那几处都按
 *    `active` 筛过(editor/index.tsx),这里再限定一次是第二道闸:那条 `active` 判断哪天
 *    被谁改松了,这边不该跟着一起塌。
 *
 * 取**第一个**:右面板同一时刻只画一份文档(md / 方案 / html 是那个槽的互斥分支)。
 */
const docAnchor = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('.pane--preview [data-focus-region="doc"]')

/**
 * 消息级命令作用在**哪个气泡**上:你在的那一条(哪一条由 chat-views 的 cursorRow 说了算,对话里的 `w`
 * 问的也是它);哪儿都没停过时退回**最后一轮里能用的** —— 那正是「复制刚才那段回答」的意思,不是瞎猜一条。
 *
 * `want` 是"得带着那颗按钮才算数":流式中的回答没有复制按钮、没有 rewindUuid 的问题
 * 没有分叉按钮。
 *
 * ── 有光标时的两级作用域(2026-08-12,光标单位从一整轮改成一个气泡之后加的)──────
 *  ① **先只看光标那个气泡**。人明确指着这一条,就该作用在这一条上。
 *  ② 不合用就退到**它所属的那一轮**。理由是那两颗按钮各自只长在一种气泡上:回退/分叉
 *     菜单只在提问气泡上,复制只在她的正文气泡上 —— 光标停在一张工具卡上时"什么都没
 *     发生"比"作用在这一轮上"更差,而退让的范围仍然锁死在这一轮里。
 *  ③ **绝不跨轮退让**。悄悄跑去操作另一轮,比没反应坏得多。跨轮铺开只发生在压根没有
 *     光标的时候(那时它的含义就是"最近那一条")。那一条已经被收走了(回退掉的)也算没有。
 *
 * 一轮里合用的可能有好几条(她可能说好几段话,每段各带一颗复制),取最后一条 —— 「复制这一轮的
 * 回答」要的是收尾那段,不是中途的过程说明。提问一轮只有一条。
 */
function pickAtCursor<T extends ChatItem>(log: HTMLElement, want: (it: ChatItem) => it is T): T | null {
  const row = cursorRow(log)
  const rounds = roundsIn(log)
  const here = rounds.find((r) => r.some((it) => String(it.id) === row))
  const own = here?.find((it) => String(it.id) === row)
  if (own && want(own)) return own
  for (const round of here ? [here] : rounds.reverse()) {
    const hit = round.filter(want).at(-1)
    if (hit) return hit
  }
  return null
}

/**
 * 「**当前那份**输入区」的选择器前缀。m 组三条的落点都在里面,一条都不许裸着写。
 *
 * ── 为什么必须有它(2026-08-21 修的那个"⌥M m m 时好时坏")────────────────────────
 * 输入区是**每个会话一份**(residentTabs,最多 RESIDENT_TAB_CAP=6 份),不活跃的用
 * display:none 藏着。裸 `document.querySelector('[data-cmd="model"]')` 给的是 DOM 里的
 * **第一份** —— 也就是最左边那个常驻标签的那颗按钮,而不是眼前这个。于是:
 *   ① `btn.click()` 照样生效(合成点击不看可见性),那份**藏着的**下拉真的 setOpen(true) 了;
 *   ② focusSoon 的 `focus()` 落在 display:none 的元素上**什么都不做**,安静放弃。
 * 净效果是屏幕上什么都没出现、控制台一个字都没有。而它还是个开关,所以第二次按是把那份
 * 隐形面板关掉 —— 手感正是用户报的「时好时坏」:活跃标签恰好排在最前面时对,切过标签就死。
 *
 * ⚠️ 判据是「哪一份活着」,**不是**「哪一份可见」:输入区可能因为别的原因(布局预设收起了
 *    整块聊天区)整片不可见,那时 m 组该照样什么都不做 —— 而 `:not([style])` 之类的写法会
 *    在那种局面下随机挑一份。`data-active` 是 Composer 自己声明的,只有一份。
 * ⚠️ 三条命令的**两个**选择器都得带前缀。只给按钮加、把菜单那半留着裸的话,bug 会从
 *    "点错了按钮"变成"点对了按钮、焦点跑到另一个标签的菜单里" —— 更难认。
 *
 * 同一个坑仓里踩过三次,这是第三处解法,前两处是 `.chat__log` 的 data-focus-region
 * (见 activeChatLog)和 textarea 的 data-active。
 */
const ACTIVE_COMPOSER = '.pane__footer[data-active="true"] '

/**
 * 前缀键 m 组(模型)与 c 组(消息)的分发。
 *
 * 全在 DOM 层面完成、不读也不写 React state,所以住在**模块作用域**:订阅它的那个 effect
 * 只挂一次,引用一个组件内的函数会把首次渲染那个闭包永远焊在里面(同 App 里那一排 xxxRef)。
 *
 * 五条都不自己实现动作,一律去点界面上那颗真实存在的按钮(见 ui-shared 的 clickAndFocus)。
 *
 * ⚠️ **每一条都必须把作用域锁死在"眼前这个会话"上** —— m 组走 ACTIVE_COMPOSER 前缀,
 *    c 组走 pickAtCursor(它自己经 activeChatLog 筛过)。这不是两套风格,是同一条纪律的
 *    两个入口:界面上每个会话都渲染一份,裸选择器一律指向藏起来的那一份。
 */
function runUiCommand(cmd: UiCommand): void {
  switch (cmd) {
    // 模型单子是服务端给的、长度不定 —— 所以是「摆出来 + 焦点落到当前这个」,不是「下一个模型」。
    // 焦点给 is-active 那一项:↑↓ / Tab 从你现在这档开始走,而不是从单子头上。
    case 'pick-model':
      clickAndFocus(
        `${ACTIVE_COMPOSER}[data-cmd="model"]`,
        `${ACTIVE_COMPOSER}.picker__menu--model .picker__opt.is-active, ${ACTIVE_COMPOSER}.picker__menu--model .picker__opt`
      )
      return
    // 同一颗下拉(用心程度就画在它下半截),焦点落到轨道上的当前档 —— ⌃F/⌃B(或 ←→)
    // 在六个点之间走,**Enter 才真的换档**(和上面选模型同一套,见 menuNavKeyDown)。
    case 'pick-effort':
      clickAndFocus(
        `${ACTIVE_COMPOSER}[data-cmd="model"]`,
        `${ACTIVE_COMPOSER}.modes__effort .effort__dot.is-current`
      )
      return
    // 「编辑模式」独立按钮(.mode-btn / [data-cmd="mode"])已经删掉,工作方式折进了模型菜单
    // 底部的分段控件(设计文档 §5.2)——落点跟着改成模型那颗按钮 +
    // 分段控件里当前那一档,和 `pick-effort` 是同一个套路(同一颗按钮,焦点落到菜单里不同的组)。
    case 'pick-mode':
      clickAndFocus(
        `${ACTIVE_COMPOSER}[data-cmd="model"]`,
        `${ACTIVE_COMPOSER}.modeseg .modeseg__b.is-active, ${ACTIVE_COMPOSER}.modeseg .modeseg__b`
      )
      return
    // 复制的是**原始 markdown**(item.text),不读 DOM 文本:innerText 拿到的是渲染完的样子 ——
    // 粘出去代码块就没了。那一条没画出来(长对话里滚远了)就直接复制,不为了点那颗按钮把画面拽过去;
    // 它在不在眼前都说一声复制了哪条。
    case 'copy-message': {
      const log = activeChatLog()
      const item = log && pickAtCursor(log, copyable)
      if (!item) return message('这一轮里还没有可以复制的回答')
      const btn = rowElement(log, String(item.id))?.querySelector<HTMLElement>('.msg__copy')
      if (btn) clickAndFocus(btn)
      else {
        noteOtherCommand() // 前面剪过的字别接到这一条头上
        copyText(item.text)
      }
      return message(`已复制这一条:${oneLine(item.text, 40)}`)
    }
    // 分叉 / 回退是**难撤销**的(回退会动项目文件),所以这条命令只把那个菜单摆出来 ——
    // 菜单里每一项都还有自己的确认页(回退那两项还会先算一遍改了哪些文件)。
    case 'message-actions': {
      // 光标停在她那边某个气泡上时走的是 pickAtCursor 的第②级(退到这一轮)—— 回退菜单
      // 压根不长在她的气泡上,不退让的话这条命令就只有停在提问上才按得动。
      // 菜单长在提问气泡上,所以那一条得先画出来。
      //
      // ⚠️ 选择器必须带 `.rewind` 这一层,**不能只写 `.rewind__btn`**:C 组那颗「改写这条
      //    提问」是 `.qedit.rewind__btn`(借同一套按钮皮,刻意的,见那儿的注释),而它在 DOM 里
      //    排在 ↩ **前面** —— 只写 `.rewind__btn` 拿到的恒是那颗 ✎,于是 ⌥M c f
      //    按下去进的是改写编辑态,分叉/回退菜单一次都没摆出来过(e2e W21 就是这么红的)。
      //    locate-probe.mjs:636 早踩过同一个坑并写下了同一条结论,当时只改了探针、漏了这里。
      const log = activeChatLog()
      const item = log && pickAtCursor(log, (it): it is UserChatItem => it.kind === 'user' && !!it.rewindUuid)
      if (!item) return message('这一轮没有可以分叉或回退的提问')
      whenMounted(log, String(item.id), (row) => {
        if (!row) return message('没翻到那一条,再按一次试试')
        const btn = row.querySelector<HTMLElement>('.rewind .rewind__btn')
        if (!btn) return message('这条对话不支持分叉和回退')
        clickAndFocus(btn, '.rewind__menu .rewind__item')
      })
      return
    }
    // ⌘E 放大/收起输入框。点的是眼前那份输入框右上角的角标 —— 它的 onClick 切放大态
    // **并且** focus 输入框,所以焦点在对话记录里按 ⌘E 也会把光标送进框(用户 2026-12-15
    // 定的:展开就是要写,少一记 ⌘I)。焦点本来就在框里时那句 focus() 是空操作。
    // ⚠️ 选择器必须带 ACTIVE_COMPOSER 前缀:每个会话都渲染一份角标,裸写会点到藏着的那份,
    //    表现是"按了没反应",而切到那条会话时它莫名其妙是展开的。
    case 'toggle-composer-big':
      clickAndFocus(`${ACTIVE_COMPOSER}.composer__grow`)
      return
  }
}

// MODES 搬进了 chat-views.tsx(P3-2 第 6 刀 cluster E1,和 ModelPicker 一起——两边都要用同一张
// 「四档模式」单子,导出这份、这里原样 import 回来,不能反过来 import App.tsx)。

// MD_REHYPE/MD_REMARK/MD_COMPONENTS(连同 CodeBlock、ChatBubble 一族)搬进了 chat-views.tsx
// (P3-2 第 5 刀)——MENTION_HIT_CAP/PATTERN_HIT_CAP 留在这儿没跟着搬:它们只服务下面
// `openFileMentionAt`(这个函数还在 App() 里),和搬走的那堆是两码事,只是原来写挨着。
/** 点一个正文里的文件名时,最多取几条候选。只需要分清"没有 / 一条 / 好几条",20 条绰绰有余。 */
const MENTION_HIT_CAP = 20
/**
 * 花括号那一支单独放宽。
 *
 * 它问的不是"前几条最像的",是**展开出来的那几个名字在不在里面**(file-mentions.ts 的 ⓪
 * 拿它们和 hits 求交集)。而搜的是派生词 —— `src/main/{a,b}.ts` 的派生词是 `src/main/`,
 * 在本仓命中 274 条,`rankMatches` 同分时按路径长度排,20 条一截就把写在后面的那个名字
 * 切掉了。表现是**候选悄悄少一条**,或者交集空掉整个退回一个搜索框 —— 两种都没有任何报错。
 *
 * 200 是照着"一个目录能有多少文件"给的,主进程那侧硬上限 500(fs-core 的
 * FIND_HARD_MAX_RESULTS)。代价只是这一次 IPC 多带回来几十 KB 字符串,而索引本来就是
 * 缓存的、这条路径一次点击只走一遍。
 */
const PATTERN_HIT_CAP = 200

/**
 * `data-focus-region` 的取值说成人话 —— 跳转栈用(`describeSite` 收的那个参数、
 * 「走过的位置」那张单子里没有文件的那几条)。
 *
 * ⚠️ 和 describe-key.tsx 的 `LAYER_NAMES` 是**两套,不该合并**:
 *   · 那份说的是 keymap 的**层**,用在「在XX里生效」这个句式上(所以每条都带「里」);
 *     这份说的是界面**区域**,用在「你刚才在XX」上 —— 合成一份必有一处读成病句;
 *   · 取值集合也只是重叠而已:层里有 global / scroll / butler,区域里有 perm / composer。
 * 认不出的**原样带上**(同那边的 whereOf):那说明这儿漏了一个,读到英文的人至少知道去哪儿补。
 */
const REGION_NAMES: Record<string, string> = {
  chat: '对话记录',
  code: '代码编辑器',
  composer: '输入框',
  editor: '代码编辑器',
  filetree: '文件树',
  git: '代码库管理',
  history: '对话历史',
  magit: 'Git 状态页',
  perm: '待答的卡片',
  ask: '待答的卡片',
  notif: '通知中心',
  scratch: '草稿纸',
  'scratch-result': '草稿纸的结果',
  tasks: '待办',
  terminal: '终端'
}
/** 空 region(采集时焦点不在任何一块区域里)说「这里」—— 比一行空白好读。 */
const regionName = (r: string): string => (REGION_NAMES[r] ?? r) || '这里'

/**
 * `.brand__sub`(顶栏字标副标题)整行吃 `font-style: italic`。有一套皮的 tagline
 * 拿一个全角间隔号「・」拼两截中文短语,真机反馈这颗点始终偏向左边那截,
 * 换过间隔号本身(半角 `·` → 全角 `・`)、去掉两侧空格都没治好——真正原因是斜体:
 * `.brand__sub` 用的 'Playfair Embed' 不带中文字形,这几个汉字连带间隔号全部落到系统
 * CJK 回落字体,而回落字体大多没有真斜体字重,浏览器用**倾斜变换(synthetic oblique)**
 * 伪造斜体——这是绕自身字框的仿射切变,对一个左右几乎对称的圆点来说,切变会让它的墨迹
 * 相对自己的前后邻字发生肉眼可见的偏移,汉字本身笔画多、切变后视觉重心分散不明显,一个
 * 孤零零的点就露了馅。不去跟斜体较劲(比如整行摘掉 italic 会牵动 `.brand__lockup` 那条
 * "10px 是 Playfair Italic 渲染下限"的既有结论,见 `styles.css` 那条 ⚠️),只把这一个字符
 * 摘出来单独渲染、单独盖一条 `font-style: normal`(`.brand__sub-sep`,styles.css 同名规则),
 * 让它不参与切变——两侧汉字仍然斜体,风格没变,只是间隔号本身站直了。
 *
 * 通用做法,不判断 skinId:哪个皮的 tagline 里出现这颗全角间隔号,哪个皮就吃这条处理,
 * 不是给某一套皮单开一条三元分支(这条纪律见 App.tsx 里字标那处"搬进注册表"的同名注释)。
 */
const TAGLINE_SEP = '・'
function taglineNodes(tagline: string): ReactNode[] {
  const parts = tagline.split(TAGLINE_SEP)
  const nodes: ReactNode[] = []
  parts.forEach((part, i) => {
    if (i > 0) nodes.push(<span key={`sep${i}`} className="brand__sub-sep">{TAGLINE_SEP}</span>)
    if (part) nodes.push(<span key={`t${i}`}>{part}</span>)
  })
  return nodes
}

/**
 * One entry of the right pane's tab strip. The pinned 代码/文件 mode tab is NOT a
 * conversation `rightTab` — it's an app-level view — but it occupies the first slot of the
 * strip, so anything that addresses tabs by position has to know about it.
 *
 * ⚠️ 从前这儿还有一档 `tasks`。**G 组(2026-08-18)把它拆走了** —— 待办不是"这条会话的
 *    一个标签",它是你自己的东西(§0.5:那条标签条混了三种作用域,`⌃N` 的语义因此是假的)。
 *    它现在是铺满整块主区的一层,形状照 magit,别再往这条 union 里加回来。
 */
type RightStripEntry =
  | { mode: 'code'; key: string }
  // 「记忆」—— 同 `code`,背后不是一个 `RightTab`(见 project-strip.ts 的 NOTES_ID)。
  | { mode: 'notes'; key: string }
  | { mode: 'pinned'; key: string; rt: RightTab }
  | { mode: 'right'; key: string; rt: RightTab }

/**
 * 底部终端里由「项目工具条」起出来的一条命令。
 *
 * `exit === null` = 还在跑。**判成功只能看 `reason === 'exit' && code === 0`** —— pty 被信号
 * 杀死时 exitCode 常常是 0,裸看 code 会把用户主动的「停止」画成一个绿勾。
 */
interface DockRun {
  termId: string
  projectId: string
  commandId: string
  label: string
  kind: RunKind
  exit: { code: number; reason: ExitReason } | null
}

/**
 * 「让位冻结帧」(见 App 里 `previewYielding` 那段)的两个时长。
 *
 * FREEZE_WAIT_MS:最多等这一帧拍多久。等的这段时间里浮层顶端仍被原生预览压着,所以宁短勿长;
 *   超时就照旧直接藏(右侧空白,= 改之前的行为),迟到的图到了再补铺上去。
 * FREEZE_LINGER_MS:浮层关掉、原生视图回来之后,冻结帧再留多久才撤 —— 盖住"单向 IPC 还没
 *   让主进程 setVisible"那一两拍,免得中间露一帧空白。原生视图画在 DOM 之上,图多留没人看见。
 */
const FREEZE_WAIT_MS = 200
const FREEZE_LINGER_MS = 150

/** 把一个项目 id 加进标签条上「开着的项目」(并落进 localStorage);已经在就原样返回。 */
function withOpenProject(prev: string[], projectId: string): string[] {
  if (prev.includes(projectId)) return prev
  const next = [...prev, projectId]
  localStorage.setItem(OPEN_KEY, JSON.stringify(next))
  return next
}

const NO_CLOSED_PANELS: ClosedPanels = {}
const NO_PANELS: readonly PluginPanelView[] = []

function App() {
  // harnessId → 它的控制能力矩阵。渲染层据此对「回退/分叉/思考面板…」等控件降级(§5.1 #3:
  // UI 从第一天就按 capabilities() 降级)。空表 = 还没取回来,capsForProject 回落全绿(= 今天)。
  const [harnessCaps, setHarnessCaps] = useState<Record<string, HarnessCaps>>({})
  // 有哪些执行节点(harness.list 的原样回包)。用处只有一个:**新建/打开项目时先问跑在哪台上**
  // (H4i)。空表 / 只有一台(= 只有本机)时那张卡根本不出现,两条老路逐字节保持今天的行为。
  const [harnesses, setHarnesses] = useState<Harness[]>([])
  // Projects (S3): the working dir for agent / preview / dev server. Main owns the
  // id→dir mapping; the renderer only names the current project by id.
  //
  // 项目管理这一簇 —— 状态(projectList/newProjectMode/openProjectIds) +
  // switchProject/adoptNewProject/createProject/openProjectFolder/applyProjectOrder/
  // openProject + "keep openProjectIds honest" 的 effect + openProjects 的 memo + 项目
  // 切换器的信号订阅 —— 已经搬进 useProjects.ts(P3-1 第 3 簇)。closeProject /
  // removeProjectFromStrip 仍然定义在下面:它们跟标签簇(tabs/editorMountedIds/rightSel/
  // paneVitalsRef 等,还没拆出来的另一簇)缠得太深,搬不动,见 useProjects.ts 顶部注释。
  const {
    projectList,
    setProjectList,
    openProjectIds,
    setOpenProjectIds,
    newProjectMode,
    setNewProjectMode,
    openProjects,
    switchProject,
    adoptNewProject,
    createProject,
    openProjectFolder,
    applyProjectOrder,
    openProject
  } = useProjects(harnesses)
  // Conversation tabs are scoped to the current project: the tab bar shows only this
  // project's tabs, and switching projects switches the visible conversation set.
  const pid = projectList.currentProjectId
  // 打字心跳:编辑器 / 终端 / 聊天框里有键盘输入时,节流地告诉主进程「人在这个项目上」
  // (活动采样器按它分工时,见 typing-heartbeat.ts)。全局挂这一处,别往各个编辑器里塞。
  useTypingHeartbeat(pid)
  // 会话标签这一簇 —— tabs/activeId 状态 + tabSeq/idCounter 计数器 + patchTab/
  // reorderTabsForProject/newTab/resumeSessionInNewTab/selectTab/stepTab/answer/
  // answerQuestion + "标签集合跟当前项目保持一致"的纠正 effect —— 已经搬进 useTabs.ts
  // (P3-1 第 4 簇)。closeTab/reopenTab/reopenClosedTab/restoreClosedAt/closedTabsRef
  // 仍然定义在下面:它们要把 draftsRef/scrollMemoRef(composer 簇/聊天滚动簇,还没拆出来)
  // 存进/取出撤销栈,搬不动,见 useTabs.ts 顶部注释。
  //
  // ⚠️ **这个 hook 必须在这里调用(`useProjects()` 之后、其余状态之前)**——它需要 `pid`,
  // 而下面很快就有代码要读 `activeId`/`tabs`(跳转栈采集),晚调就会让
  // 那些用到未声明的值。
  const {
    tabs,
    setTabs,
    activeId,
    setActiveId,
    idCounter,
    tabSeq,
    patchTab,
    reorderTabsForProject,
    newTab,
    resumeSessionInNewTab,
    loadTabPast,
    selectTab,
    stepTab,
    answer,
    answerQuestion
  } = useTabs(pid, projectList.projects)
  const { live: liveEngines, refresh: refreshLiveEngines } = useLiveEngines(tabs, projectList.projects, harnesses, pid, activeId)
  /** 这段对话的下一句由哪个引擎跑。没归项目的标签按当前项目算(同 Composer)。 */
  const nextEngineOf = (t: Tab): NextTurnEngine =>
    engineOfNextTurn(t, runtimeForHarness(harnessIdForProject(t.projectId || projectList.currentProjectId || '', projectList.projects), harnesses), liveEngines)
  // 输入框的正文、待发图片、附件、@ 引用 —— 全都**不在这里**了,它们住在 <Composer> 里,
  // 每个会话一份(见 Composer 的注释:手感 + 会话间隔离,两件事一起解决的)。
  // 这里只留一个指向「当前那份」的写入口,给 App 侧要**换成另一份草稿**的地方用(进出改写)。
  // 往同一份草稿里添字的两处(语音落字、空会话示例词)不走它:它们直接 `replaceIn` 写
  // `inputRef` 那个框,⌃/ 才撤得回来 —— 这个入口只在框没挂着时兜底。
  const setValueSink = useRef<Dispatch<SetStateAction<string>>>(() => {})
  const setInput = useCallback<Dispatch<SetStateAction<string>>>((v) => setValueSink.current(v), [])
  /**
   * 同一条路的第二个入口:把一个**项目文件挂成附件**。
   *
   * 附件表和输入框正文一样住在 `<Composer>` 里(每个会话一份),而 helm 的「@ 进对话」
   * 这条动作在 App 这一侧执行 —— 所以照 setValueSink 的样子留一个指向"当前那份"的写入口。
   * 另起一套(比如把 attachments 提回 App)会把每次输入都重新引回 App 的渲染路径,
   * 那正是 Composer 拆出去时消掉的东西。
   */
  const attachSink = useRef<(path: string, isDir?: boolean) => void>(() => {})
  /**
   * 同一个范式的第三个入口:**在这条对话里找**(swoop)。
   *
   * swoop 的落点是 `<ChatTimeline>` 里那个 `logRef`(它的候选来自那条会话的 items、
   * 落点是那块 DOM 里的 `data-row`),而 ⌥M c s 这条命令是在 App 这一层收到的 ——
   * 所以照 attachSink 的样子留一个指向"当前那条会话"的入口。
   *
   * ⚠️ 对话区裸键 `/` 和 ⌃S 走的**不是**这个 ref(它们本来就在那个组件里,直接调),
   *    这里只服务从外面来的那几条(⌥M c s、输入框里的 ⌃S、⌥G i 列我的提问)。几条路开的是
   *    同一块 swoop,这一点由 openSwoop 保证。
   */
  const swoopSink = useRef<(mine?: boolean) => void>(() => {})
  /** 同一个范式:在这条对话里走 —— 跳到某一条(书签、⌥,)、上 / 下一条提问(⌥P / ⌥N)。 */
  const rowSink = useRef<RowSink | null>(null)
  /**
   * 活跃那份输入区的 @ 引用菜单开着没有 —— 只有一个用处:让「录音中按 Esc」给它让路
   * (见下面 voicePhase 那个 effect,三处 Esc 监听按优先级排队)。
   *
   * ⚠️ 是 ref 不是 state。@ 菜单开着时**每敲一个键** mention 都在变(query/range 都跟着走),
   *    提成 App 的 state 就等于把击键重新引回 App 的渲染路径 —— 而这正是这次重构拆掉的东西。
   *    监听器在事件发生的那一刻读它,不需要参与渲染。
   */
  const mentionOpenRef = useRef(false)
  // ⚠️ 权限卡「告诉 AI 该怎么做」的输入框、以及澄清向导的
  //    `step`/`selections`/`customAnswers` **都从这儿搬进卡自己**了(权限卡 2026-08-18、
  //    澄清向导 2026-08-20)。理由一样:卡不再是单例,一份 App 级的 state 会让 A 会话答了
  //    一半的题在 B 会话的卡上也是答了一半的。见 overlays.tsx 的 PermissionCard / QuestionCard。
  // A chat image opened full-size in the lightbox overlay, or null when closed.
  const [lightbox, setLightbox] = useState<ImageInput | null>(null)
  /** mermaid 图的「看大图」(mermaid-viewer.tsx),null = 没开。和图片灯箱同一套接线。 */
  const [diagramView, setDiagramView] = useState<DiagramView | null>(null)
  /**
   * helm 那块贴底面板开着没有(renderer/helm.tsx 的模块级状态,这里只是镜像一份进渲染)。
   *
   * ⚠️ **唯一的用处是喂给 `modalUp`**,而那条是必须的:右侧预览是原生 WebContentsView,
   * 永远画在 DOM 之上 —— 不把它请下去的话这块贴底面板会被一块网页整个盖住,表现是
   * "按了没反应"。「快速打开」在变成 helm 之前,这条判断写的是 `quickOpen != null`。
   */
  const [helmUp, setHelmUp] = useState(false)
  useEffect(() => onHelmOpen(setHelmUp), [])
  /**
   * 屏幕上贴着的标签:⌘J 的(候选由浮层自己收,见 avy-jump.tsx),或者给链接贴的(link-hints.tsx)。
   * 两种共一个位置 —— 同时开着的话,一记字母不知道该归哪一层。
   */
  const [tagging, setTagging] = useState<'jump' | LinkTagging | null>(null)
  /** 单独改着的那个字符串(⌥M x e)。 */
  const [stringEdit, setStringEdit] = useState<StringEdit | null>(null)
  // ⚠️ **M-x 没有 open 状态了**(2026-08-17 三期)。它现在是一块 helm(一个 commandSource
  //    的 helm),走 `await openHelm(...)` 的命令式形态 —— 面板本身由顶层那一个 `<Helm />`
  //    画,谁要用谁调。原来的 `cmdPaletteOpen` 连同 renderer/command-palette.tsx 一起没了。
  /**
   * 「这记键是什么」(⌃H k,emacs 的 C-h k)。
   *
   * 三态,而且**必须分得开**:`null` = 没开;`desc` 是 null = 开着、还在等下一记
   * (`seq` 是前缀已经按到哪儿了);`desc` 有值 = 答案来了。少了中间那态就没法画「按一记键」那句提示,而少了那句提示
   * 用户会以为快捷键没反应。
   */
  const [describe, setDescribe] = useState<DescribeAnswer | { seq: readonly string[]; desc: null } | null>(null)
  /**
   * 草稿纸(⌥M b s)开着没有。布尔就够 —— 正文住在**主进程**(全局唯一一份、要跨窗口、
   * 要能崩溃恢复),这里只管开合。
   */
  const [scratchOpen, setScratchOpen] = useState(false)
  // 键盘宏(录制态镜像 / steps / 存过的宏,含 replay 与那几条宏命令、onMacroXxx
  // 订阅)—— P3-1 拆进 useMacros.ts。持久化(hydrate 的 coerceMacros、persistSig 里
  // 的 `macros` 字段、save 那条 effect)**没有**跟着搬,理由见该文件头注,留在这里。
  const { macroRecording, macroSteps, macros, setMacros } = useMacros()
  /**
   * **回显区**(emacs 的 echo area)。
   *
   * ⚠️ 2026-08-14 从一个 `macroNote` state 换成了模块级设施(renderer/echo.ts)。
   * 原来的形状是"宏的状态条被跳转栈借去用"(`jumpNoteRef.current = setMacroNote`)——
   * 两个调用方还能凑合,而 minibuffer 这一批一次带来了四个(取消、历史翻到头、
   * 数字输错、magit 的提示),再借下去一定打架。而且新的那几个调用方**都不是组件**,
   * 拿不到 setState。
   */
  const [echo, setEcho] = useState('')
  useEffect(() => onMessage(setEcho), [])
  // 状态条上画着「⌃G 知道了」,但那只是个提示 —— 真正把 ⌃G 接到 clearMessage() 上的
  // 是这一行。level 用 CANCEL_LEVEL.ECHO(比 RUNNING 还外):正在跑的活儿 / 任何面板
  // 都该先被这一下取消掉,回显区那句话排在最后收。
  useCancelable(CANCEL_LEVEL.ECHO, () => {
    if (!echo) return false
    clearMessage()
    return true
  })
  /** 底栏正在问话吗 —— 它和回显区共用同一条物理线,所以要互斥(见渲染那段)。 */
  const [minibufOpen, setMinibufOpen] = useState(false)
  useEffect(() => onMinibufferOpen(setMinibufOpen), [])
  /**
   * minibuffer 的历史环。**真相住 renderer/minibuffer.ts 的模块级**(写它的人是那条
   * 命令式 API,不是组件),这里只订阅一份镜像好让持久化那条 effect 有东西可依赖。
   *
   * 落 `selena-state.json` 而不是 localStorage —— 同 recentCommands 的理由:
   * 它是跨窗口跨重启的用户数据。
   */
  const [minibufHistory, setMinibufHistory] = useState<HistoryRings>({})
  useEffect(() => onMinibufferHistory(setMinibufHistory), [])
  /**
   * `⌃U` 的等待态那句话(`C-u 5-`)。空串 = 没在等。
   *
   * 状态本身住在 renderer/prefix-arg.ts(模块级,因为按键分发是非 React 的);
   * 这里只订阅它,好让状态条画得出来。
   */
  const [argHint, setArgHint] = useState('')
  useEffect(() => onPrefixArg(setArgHint), [])

  /**
   * 跳转 / 返回栈(⌥, / ⌥.,emacs 的 mark-ring / `M-,` `M-.`)。
   *
   * **ref 不是 state**:界面上没有任何东西从它渲染 —— 它只在按下 ⌥,/⌥. 的那一刻被读。
   * 做成 state 会让每次跳转都触发一次整棵 App 重渲染,而那正是这个功能最不该付的代价。
   * **不持久化**(emacs 的 mark-ring 也不跨会话,见 renderer/emacs/jump-ring.ts 顶上那条)。
   *
   * ⚠️ **一个项目一个环**(2026-09-09,jump-ring.ts 顶上的 ③)。所以这儿是一个 Map 而不是
   * 一条环:⌥, 只在**眼前这个项目**里走,不会把你带到上一个项目的文件里去。所有读写都过
   * {@link ringNow} / `pushJumpFor` / `withRing` 那三个口子 —— 直接 `jumpRef.current.back`
   * 现在是类型错误,这是故意的。
   */
  const jumpRef = useRef<JumpRings>(new Map())
  /** 眼前这个项目那一桶。 */
  const ringNow = (): JumpRing => ringOf(jumpRef.current, stateRef.current.pid)

  /**
   * 「还能往回 / 往前走吗」—— **只**给 md 预览工具条上那两颗 ←→ 按钮画 disabled 用的两个布尔。
   *
   * 这不违反上面那条"ref 不是 state":这里镜像的不是环本身,而是**能不能走**这一位,
   * 而它只在 `0 ↔ 非 0` 翻转时才变 —— 一次会话里通常就那么两三下(第一次跳转翻一次、
   * 退到底翻一次),和"每次跳转都重渲染整棵 App"差着量级。没翻转时 {@link syncJumpEnds}
   * 原样返回 prev,React 直接 bail out,连一次渲染都不进。
   */
  const [jumpEnds, setJumpEnds] = useState({ back: false, forward: false, history: false })
  /**
   * 环变过之后同步一次。**每个改写 `jumpRef.current` 的地方都要调它**。
   * back/forward 按**只算文件**的口径(那两颗箭头走 goFileStep,2026-12-15);`history` 按整个环
   * —— 它决定这一组画不画,中间那颗钟列的是全部位置(含对话)。
   */
  const syncJumpEnds = (): void => {
    // ⚠️ 读 ref 在 updater **外面**:updater 必须是纯的(StrictMode 下会跑两遍)。
    const ring = ringNow()
    const all = ringEnds(ring)
    const next = { ...ringFileEnds(ring), history: all.back || all.forward }
    setJumpEnds((prev) =>
      prev.back === next.back && prev.forward === next.forward && prev.history === next.history ? prev : next
    )
  }
  const syncJumpEndsRef = useRef(syncJumpEnds)
  syncJumpEndsRef.current = syncJumpEnds
  // ⚠️ **切项目也要同步一次。** 环一个字节都没动,但眼前换成了另一个桶(上面那条 ⚠️),
  // 那两颗箭头的死活跟着变 —— 漏了这一句的表现是:在 A 项目里跳过几次之后切到 B,B 的
  // 工具条上 ← 还是亮的,点下去 jumpStep 拿 B 那个空环走不动,只能回显一句"没有更早的
  // 位置了"。走 ref 而不是把 syncJumpEnds 写进依赖:那个函数每次渲染都是新的一个。
  useEffect(() => syncJumpEndsRef.current(), [pid])

  /**
   * 跳走之前把**当前位置**记下来。所有跳转入口都调它。
   *
   * ⚠️ 记的是「你**离开**的那个点」 —— ⌥, 的语义是"回到我刚才那儿"。
   * 这是整件事最容易搞反的地方(renderer/emacs/jump-ring.ts 的 pushJump 上有同一句)。
   */
  const noteJumpRef = useRef(() => {})
  noteJumpRef.current = (): void => {
    const s = stateRef.current
    jumpRef.current = pushJumpFor(jumpRef.current, currentSite(s.pid, s.activeId))
    syncJumpEnds()
  }
  /**
   * 同 noteJumpRef,但「离开的那一处」按**指定的那块面板**取(currentSiteAt)而不是按焦点。
   * 给文件树那类入口用:点树的那一刻焦点在树上,按焦点取记下的是「文件树」,⌥, 回去什么都看
   * 不到。面板里此刻没摊着任何文件(刚进项目)⇒ 不记 —— 那一条回去也是空白。
   */
  const noteJumpAtRef = useRef((_from: Element) => {})
  noteJumpAtRef.current = (from: Element): void => {
    const s = stateRef.current
    const site = currentSiteAt(s.pid, s.activeId, from)
    if (!site.file) return
    jumpRef.current = pushJumpFor(jumpRef.current, site)
    syncJumpEnds()
  }

  /**
   * isearch 够不着 `jumpRef`(它住在这个组件里,而 isearch 是个模块),所以把两个口子注进去 ——
   * 照 cancel-stack 的 `configureCancelRouting` 那个先例。
   *
   * ⚠️ 这里**不能**直接把 `noteJumpRef.current` 交出去:那个函数是"此刻在哪儿就记哪儿",
   * 而 isearch 要记的是**开始搜索那一刻**的位置(`JumpSite` 里带 scrollTop,搜完再记就是
   * 记到了命中处,⌥, 回不去)。所以拆成 siteNow / pushSite 两半,由 isearch 自己决定
   * 什么时候抓、什么时候压。
   */
  useEffect(() => {
    configureIsearch({
      siteNow: () => {
        const s = stateRef.current
        return currentSite(s.pid, s.activeId)
      },
      pushSite: (site) => {
        // 落哪个桶由 `site.projectId` 说 —— 不是"此刻在哪个项目",理由在 pushJumpFor 上。
        jumpRef.current = pushJumpFor(jumpRef.current, site)
        syncJumpEnds()
      },
      replace: () => queryReplace(false)
    })
    // 同一个套路的第三家:**文档里点链接**(全应用的链接委托,link-open.tsx)。它够不着
    // jumpRef,而"点一下跳过去"正是本仓最缺采集点的那条路 —— 2026-09-07 之前文档内的
    // 锚点跳转和相对链接跳转**全是单向的**(而且没有任何报错,见 link-open.tsx 那两处)。
    configureLinkJump(() => noteJumpRef.current())
    // 第四家:**html 预览那个 iframe 里**点内部锚点(html-doc-bridge.ts 收上报的那一刻调)。
    // 它和 configureLinkJump 是两条不同的路 —— link-open 那套是全应用的链接委托,而 iframe
    // 里的点击在**另一个 document** 里,委托根本看不见,只能由那座桥报上来。
    configureHtmlDocJump(() => noteJumpRef.current())
    // 反过来的一家:编辑器里改了几行,环里那份文件的行号跟着挪。
    configureSiteShift((projectId, file, edits) => {
      jumpRef.current = shiftSites(jumpRef.current, projectId, file, edits)
    })
    // 同一个套路:kill-ring 是底层模块(Monaco 那套也用它),不该静态 import 一个 React
    // 模块 —— ⌥Y 那张粘贴列表由这里注进去(见 configureKillRingUi)。
    configureKillRingUi(completingRead)
  }, [])

  /**
   * 此刻活着的 keymap 层 —— 由 layer-report 那一路顺带交过来(和主进程收到的是同一份)。
   * M-x 面板拿它筛"此刻能执行哪些命令"。
   */
  const [layers, setLayers] = useState<LayerStack>(['global'])
  /**
   * 命令历史(最近用过的在前)—— M-x 面板的排序靠它,emacs 的 M-x 也是这么排的。
   *
   * 落 `selena-state.json`(主进程那份大 blob),不是 localStorage:它是**跨窗口跨重启**
   * 的用户数据,而 localStorage 那一档在本仓是给"纯渲染层偏好"用的(面板宽度之类)。
   */
  const [recentCommands, setRecentCommands] = useState<readonly CommandId[]>([])
  /**
   * 输入框 `/` 菜单的使用历史(最近用过的在前)—— 见 renderer/slash-match.ts。
   *
   * 和 recentCommands 分两个 state,理由见 `PersistedState.recentSlash` 的注释:
   * 那份的取值域是本仓登记的 `CommandId`(有权威表),这份是**引擎报上来的**命令名
   * (随技能增删而变,渲染层没有那张表)。合起来的话 coerceRecentCommands 会把
   * 斜杠命令当"不认识的 id"全丢掉,而且是静默的。
   */
  const [recentSlash, setRecentSlash] = useState<readonly string[]>([])
  /**
   * 每条斜杠命令被用过几次 —— **火苗记号**吃这一份(排序吃上面那张最近表)。
   *
   * 为什么是两份而不是一份:用户 2026-09-17 的原话「挂火苗的应该是高频使用的,不是最近
   * 使用的」。LRU 的第一名可能是昨天偶然用过一次的命令,给它挂火苗就是在说谎。
   * 详见 `PersistedState.slashUseCount` 的注释。
   */
  const [slashCounts, setSlashCounts] = useState<Readonly<Record<string, number>>>({})
  /** 刚用过一条斜杠命令 —— 顶到最近表最前 + 次数 +1(两个纯函数都在 slash-match.ts)。 */
  const noteSlashUse = useCallback((name: string) => {
    setRecentSlash((prev) => noteSlashUsed(prev, name))
    setSlashCounts((prev) => noteSlashCount(prev, name))
  }, [])
  /**
   * 现在该给哪三条挂火苗。在 App 这一层算、算完往下传一个 `Set`:5 份常驻输入区各算一遍
   * 是白工,而且 `hotSlashNames` 每次都返回新 Set —— 引用不稳会让那几份跟着 App 一起重渲染
   * (同上面 recentPaths 那个 useMemo 的理由)。
   */
  const hotSlash = useMemo(() => hotSlashNames(slashCounts), [slashCounts])
  /**
   * 最近碰过哪些文件 —— `⌥M p f` 的「新文件」/「最近打开」两档的候选(见 renderer/frecency.ts)。
   *
   * 和 recentCommands 一起落 `selena-state.json`,但**按项目分格**:命令是操作习惯,
   * 文件路径不是。三个埋点往里写 —— 编辑器的 doOpen、右栏的 openFileAsTab、
   * 以及事件流里她 `Write` 出新文件那一下。
   */
  const [recentFiles, setRecentFiles] = useState<RecentFiles>(emptyRecentFiles)
  /** 书签(⌃X r),按项目分格 —— bookmarks.ts。 */
  const [bookmarks, setBookmarks] = useState<Bookmarks>({})
  const bookmarksRef = useRef(bookmarks)
  bookmarksRef.current = bookmarks
  /**
   * 「最近碰过什么」的加权单子,**按项目一份**(`projectId` → 最近的在最前)。
   *
   * 三个入口都吃它:`⌥M p f` 的「文件」档、helm-mini 的文件档、输入框里 `@` 那个行内补全。
   * 它是**弱信号**(只在同一命中档内排序,见 shared/path-match.ts 的 `RankOpts.recent`)。
   *
   * ⚠️ 包 useMemo 的理由不是省 CPU(归并 80 条不值一提),是**引用稳定**:Composer 是
   * memo 过的,每次渲染给它一个新数组等于把那 5 份藏着的输入区一起重渲染,memo 就白加了。
   */
  const recentPaths = useMemo(() => {
    const out = new Map<string, readonly string[]>()
    for (const pid of new Set([...Object.keys(recentFiles.opened), ...Object.keys(recentFiles.written)])) {
      out.set(pid, pathsOf(mergedRecent(recentFiles, pid, OPENED_MAX)))
    }
    return out
  }, [recentFiles])
  // Which tool card's body is open in the scrollable detail modal (by tool_use id +
  // which body: the diff, or the IN/OUT box). We store the id — not a snapshot — so the
  // modal re-derives from live item state (a still-running tool's output keeps updating).
  const [toolDetailTarget, setToolDetailTarget] = useState<{ id: string; variant: 'diff' | 'io' } | null>(null)
  // 红黄绿灯跟着品牌磁贴走(macOS only,别处空转)。放在 App 顶层是因为它盯的是顶栏那一整块
  // 的实际版面,不属于任何一个子组件;它不返回任何东西,也不参与渲染。见 ./useTrafficLightSync.ts。
  useTrafficLightSync()
  // 三块窗口面板(历史栏 / 右侧 / 底部终端)的显隐 —— 一份状态、一套持久化、一条快捷键通道,
  // 见 usePanels + shared/panels.ts。右侧面板默认收起:它会在有理由时自己弹出来(方案文档、
  // 点开的 localhost 链接、新预览标签),对话才是主surface。
  const panels = usePanels({
    // 展开右侧面板时收起秘书(她浮在它上面);收起面板不动她。
    right: (open) => {
      if (open) setButlerOpen(false)
    }
  })
  const previewOpen = panels.open.right
  const historyOpen = panels.open.history
  const termOpen = panels.open.terminal
  const toolbarOpen = panels.open.toolbar
  // 拎出来是为了让依赖数组指向那个**稳定的** setter 本身(panels 对象每次渲染都是新的)。
  const setPanelOpen = panels.set
  const setPreviewOpen = useCallback((v: boolean) => setPanelOpen('right', v), [setPanelOpen])
  // 底部终端的高度(px,持久化)。上下限收得比历史栏宽 —— 终端是拿来读输出的,240 太矮时
  // 一条 stack trace 就要滚屏。
  const [termHeight, setTermHeight] = useState<number>(() => {
    const n = Number(localStorage.getItem('selena:termH'))
    return n >= 120 && n <= 900 ? n : 260
  })
  // 开过一次就不再卸载(见下面 dock 那段注释):这个标记只升不降。
  const [termMounted, setTermMounted] = useState(false)
  // 哪些项目各有一路 shell。进这张表的条件是「终端开着的时候你在这个项目上」。
  const [termProjectIds, setTermProjectIds] = useState<string[]>([])
  // 命令按钮起的那些 pty,每条一个 dock tab。**不落盘**:落盘要处理"存了但进程没了"
  // (点停止无效)和"进程在但没存"(看不见的部署)两种漂移,而 main 那张 pty 表天然没有
  // 这两种状态 —— 它就是真相源,挂载时从 terminal.list() 重建。代价是重载会丢掉**已结束**
  // 那些 tab 的历史;正在跑的一条不丢。
  const [dockRuns, setDockRuns] = useState<DockRun[]>([])
  /** 每个项目在 dock 里看的是哪一条(切项目要记住位置)。 */
  const [dockActive, setDockActive] = useState<Record<string, string>>({})
  /** 工具条上那句话(起不来的时候说一声,而不是"点了没反应")。 */
  const [toolbarNote, setToolbarNote] = useState('')
  /**
   * 「这条命令要在你这台 mac 上跑」那一问,等着人点头的是哪一条(带 projectId:切了项目
   * 再点那句话,不能把 A 的命令跑到 B 头上)。
   *
   * 这一问**一个项目只问一次** —— 答过之后 main 那边把 `hostExecOk` 记进项目配置,后面
   * 每一颗按钮都直接走。它**不是**权限位:红线闸(rm -rf / 写 ~/.ssh 那一类)在 main 那边
   * 每条命令照拦不误,这里只是让人知道"点下去的东西跑在哪台机器上"。
   */
  const [hostConsent, setHostConsent] = useState<{ cmd: MergedCommand; projectId: string } | null>(null)
  /** 哪个还在跑的 tab 的 × 已经点过一次(两步确认,别静默杀掉一次正在跑的发布)。 */
  const [closeArmed, setCloseArmed] = useState<string | null>(null)
  // Chat↔preview split: the chat pane's share of the (chat+preview) region, 0.25–0.8.
  // Drag the sash between them to adjust; persisted. Ratio-based (not px) so it holds its
  // proportion as the window resizes.
  const [chatFrac, setChatFrac] = useState<number>(() => {
    const n = Number(localStorage.getItem('selena:chatFrac'))
    return n >= 0.25 && n <= 0.8 ? n : 0.5
  })
  // 右侧面板铺满 / 还原。这一位和 `previewOpen` 各管各的,为什么见 usePanels.ts 的 usePreviewMax。
  const rightShownRef = useRef<() => boolean>(() => false)
  const [previewMax, togglePreviewMax] = usePreviewMax(rightShownRef)
  /**
   * 铺满时收起项目工具条,还原时放回去(2026-10-29)。本体和为什么见 usePanels.ts 的
   * `useToolbarYieldsToMax` —— 挪过去是因为它和布局预设(`panels.apply`)共用一份记账,
   * 两头分住两个文件时撞过一次(铺满时选「专注」,工具条被这条当场放回来,B8),
   * 放一起才单测得到那一下。
   */
  const previewMaxActive = previewOpen && previewMax
  useToolbarYieldsToMax(previewMaxActive, toolbarOpen, setPanelOpen)
  // 收起右侧时光标多半已经不在里头了,不会再有焦点事件来告诉层栈「它不在屏幕上了」。
  useEffect(() => refreshLayers(), [previewOpen])
  const undoPanels = usePanelUndo(panels, previewMax, togglePreviewMax)
  // The panes row + chat pane, so the split-sash drag can map the pointer x to a fraction
  // of the chat+preview region (excludes the fixed-width history sidebar).
  const panesRef = useRef<HTMLElement>(null)
  const chatPaneRef = useRef<HTMLElement>(null)
  // Conversation-history sidebar state (open/width/session list) lives in useHistory();
  // it's called below, after `activeTab` (whose sessionId drives the list refresh).
  // True once the persisted store has been loaded — gates saving so we don't clobber
  // the store with the transient initial tab before hydration completes (S2).
  const hydratedRef = useRef(false)
  // hydrate 那一趟落地(`setTabs(restored)` 已经排进队列)的那一刻。补齐那批要等它
  // (见 catch-up.ts 的 landBacklog)—— 早落会落在 hydrate 之前那份临时 tabs 上、随即被盖掉。
  // 今天靠回包顺序碰巧不出事,这道闸是防御性的,理由在 landBacklog 的注释里。
  const hydrateDone = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null)
  if (!hydrateDone.current) {
    let resolve: () => void = () => {}
    const promise = new Promise<void>((r) => (resolve = r))
    hydrateDone.current = { promise, resolve }
  }
  // Personal homepage (URL) — set in Settings, opened by clicking the titlebar brand.
  const [homepage, setHomepage] = useState('')
  const { settingsOpen, setSettingsOpen } = useSettings()
  /**
   * 打开设置时直接落到哪一节(标题栏那颗手机药丸的「设置…」用它)。
   *
   * **关面板时清掉** —— 它只对"这一次打开"有效;留着的话下一次从别处(⌘, / 齿轮)打开
   * 设置就会莫名其妙地停在手机那一页上。
   */
  const [settingsJump, setSettingsJump] = useState<SettingsJump | null>(null)
  // E17: 技术信息 overlay (session meta + raw SDK messages).
  const [devInfoOpen, setDevInfoOpen] = useState(false)
  // User shortcut overrides (action → recorded signature); persisted, routed in main.
  const [keybindings, setKeybindings] = useState<Partial<Record<KeybindAction, string>>>({})
  // Preset tags for daily-workspace auto-classification (user-editable in 设置).
  const [presetTags, setPresetTags] = useState<string[]>([])
  // 待办的语义自动标签开不开(设置→待办)。默认 true —— 和 main 的 DEFAULT_STATE.taskAutoTag
  // 对齐,理由见 shared/store.ts 那段头注。注意它和 presetTags 是两条独立的链路。
  const [taskAutoTag, setTaskAutoTag] = useState(true)
  const isMac = window.api.platform === 'darwin'
  // Effective bindings for UI hints (tooltips) and renderer-context matching
  // (composer send / cycle-mode) — mirror what main routes. kbRef feeds handlers
  // outside App's scope (the Monaco save key).
  // useMemo 不是省这一次对象展开的钱 —— 它是 <Composer> 那层 memo 的**前提**:kbNow 每次
  // 渲染都新建的话,6 份输入区(每个会话一份)会跟着 App 的每一次渲染全部重渲染,而它们里面
  // 只有活跃的那份需要动。key 只有 keybindings 会变,展开一次就够。
  const kbNow: Record<KeybindAction, string> = useMemo(
    () => ({ ...defaultKeybindings(window.api.platform), ...keybindings }),
    [keybindings]
  )
  kbRef.current = kbNow
  // 标签编号(⌘ / ⌘⌥ + 1-9)。默认按住修饰键才浮现,`showTabNumbers` 打开则常驻。
  // 只挂键盘监听:「按住的是哪一族」住在 tab-numbers 的模块级 store 里,由 <TabNum> 各自订阅 ——
  // 放回这里会让每一次按 ⌘ 都重渲染整棵树,把秘书面板里刚拖好的选区清掉(⌘C 就复制了个空)。
  useTabNumberKeys()
  // ⌘/ ⌘⇧/ 项目切换器:吞掉这两条的 keydown(仿标签编号,别漏进 Monaco —— ⌘/ 是编辑器
  // "切换注释"的键),真正的预览态/提交在下面 openProjects 定义之后接 useProjectSwitchSignal。
  useProjectSwitchKeys()
  // 按键的收尾,两件事:没有自己接 emacs 键的输入框在这儿兜底(emacs-field-fallback.ts);再没人
  // 接的、**绑在表里的** ⌥ 键吞掉 —— 否则 macOS 会把它合成的字形(⌥W→∑、⌥P→π、⌥Y→¥)落进
  // 输入框(alt-glyph-guard.ts)。必须排在 kbRef 赋值之后:它们读的就是那张活表。
  useFieldFallback()
  useUndoRoutes()
  const [showTabNumbers, setShowTabNumbers] = useState(false)
  // 两条标签条(对话 / 右侧面板)长什么样。盖到 <html data-tabstyle> 上,CSS 里五档各自覆盖
  // (styles.css「标签条的五种风格」)。初值必须 = DEFAULT_TAB_STYLE,和 main 的 DEFAULT_STATE
  // 对齐 —— 不然 hydrate 之前那一帧会按别的档画,读回来再跳一次。
  const [tabStyle, setTabStyle] = useState<TabStyle>(DEFAULT_TAB_STYLE)
  // 转场动效的强度(设置 → 外观 → 动效)。同上一条纪律:初值 = DEFAULT_MOTION,和 main 对齐。
  const [motion, setMotion] = useState<MotionChoice>(DEFAULT_MOTION)
  // 会话区背景的氛围装饰层(设置 → 外观 → 环境动效)。同上一条纪律:初值 = false,和 main
  // 的 DEFAULT_STATE.ambientDeco 对齐。**默认关**的理由见 shared/store.ts 那段头注。
  const [ambientDeco, setAmbientDeco] = useState(false)
  // 风格包(skin,设计文档 §11 阶段 0 的 0.2)。盖到 <html data-skin> 上,和 data-theme
  // 是两条独立的轴。
  //
  // ⚠️ 初值**读 window.api.boot**,不是 DEFAULT_SKIN_ID —— 这是「启动闪一段浅色」那个 bug 的
  //    成因 ②③。tabStyle/motion 那条"初值 = 默认档,和 main 对齐"的纪律在这儿不够用:
  //    tabStyle 的默认档能在 index.html 里预置(它对所有用户是同一个值),而 skin 是**按用户**
  //    的,静态 HTML 里写不出来。boot 取不到时才落回 DEFAULT_SKIN_ID(= 修复前的行为)。
  const [skinId, setSkinId] = useState<SkinId>(window.api.boot?.skinId ?? DEFAULT_SKIN_ID)
  // 品牌文案走注册表(缺字段回落 selena 那份)—— 见 skins/index.ts 的 brandOf。
  // 题注里带设置→通用的名字(没填用中性说法,见 shared/profile.ts)。
  const myName = useMyName()
  // 皮肤目录是 store(插件皮运行时才知道,见 skins/index.ts):目录一变 App 重渲,下面这些
  // brandOf / findSkin 的同步读就拿到新值。
  useSkinCatalogVersion()
  const brand = brandOf(skinId, myName)
  // 前缀键(⌥M)的提示面板。和上面同一条纪律:这里只挂监听,「此刻在不在等待态」住在
  // which-key.tsx 的模块级 store 里、由 <LeaderPanel /> 自己订阅 —— 放回 App 的话,一次
  // 完整的 ⌥M T 就是**两次**全树重渲染(进等待态一次、退出一次)。
  useLeaderPrefix()
  // 中文输入法下让等待态里那一记键真的按得动:进等待态就把焦点输入框置只读(= 摘掉 IME 的
  // 输入上下文),退出时还回去。同样不引起重渲染,理由见 leader-ime.ts 顶上那段。
  useLeaderImePark()
  const [leaderKeys, setLeaderKeys] = useState<Partial<Record<KeybindAction, string>>>({})
  const [leaderEnabled, setLeaderEnabled] = useState(true)
  /**
   * 「 (⌘3)」—— 填上这一格自己的数字。只有 1-9 按得出来,第 10 个起不给提示。
   *
   * ⌘1–9 跟着焦点走:焦点在的那一排写直接键,另一排写它恒能用的前缀那串(⌥M v 3)。
   */
  const numberHint = (i: number, action: KeybindAction): string => {
    if (i >= MAX_NUMBERED) return ''
    const sig = directKeyAt(action, kbNow, layers)
    const key = sig ? formatSignature(sig.replace(/num$/, String(i + 1)), isMac) : pathHint(action, String(i + 1))
    return key && ` (${key})`
  }
  /** 前缀路径那一串(⌥M w D)。`num` = 路径里那格数字此刻是几。 */
  const pathHint = useCallback(
    (action: KeybindAction, num?: string): string => {
      const path = leaderEnabled && effectiveLeaderKeys(leaderKeys)[action]
      return path ? formatStoredPath(num ? path.replace(/num$/, num) : path, kbNow['leader'], isMac) : ''
    },
    [kbNow, isMac, leaderEnabled, leaderKeys]
  )
  /**
   * 布局预设那三条此刻绑在哪记键上 —— 直接键优先,没有就画前缀路径(`⌥M w D`)。
   *
   * ⚠️ **必须现算,不能写死 `⌥M w D`**:这三条和别的命令一样可改绑(默认没有直接键,理由
   *    写在 shared/layouts.ts 的 leaderKey 上)。写死的提示在用户改过键之后就是一句谎话,
   *    而这块界面唯一不能犯的错就是提示和实际按键对不上。
   *
   * 收的是任意 KeybindAction —— 会话区那颗「本对话文件」钮的 title 也走这里(`f r` 同样可改绑)。
   */
  const layoutHint = useCallback(
    (action: KeybindAction): string => {
      const direct = kbNow[action]
      return direct ? formatSignature(direct, isMac) : pathHint(action)
    },
    [kbNow, isMac, pathHint]
  )
  // File-tree icon theme (see ./icons). Persisted globally; provided down to the tree.
  // `iconTheme` 存的是**用户的选择**,'' = 从没手动选过 —— 那时跟皮走(skins/index.ts 的
  // defaultIconTheme,手账皮 = catppuccin),同 diffThemePref 那套。所以持久化的是 iconTheme
  // 本身而不是 effectiveIconTheme:把默认值算死再存,换皮后默认就跟不过去了。
  const [iconTheme, setIconTheme] = useState('')
  // DESIGN §10 (图标主题 TODO): bump when the effective color scheme changes — OS
  // switch (matchMedia) or the manual 设置 override ('selena:themechange') — and
  // re-provide the icon theme with a FRESH identity below, so context consumers
  // (file tree, project switcher) re-render and Material swaps its light/dark set.
  const [iconTick, setIconTick] = useState(0)
  useEffect(() => {
    const bump = (): void => setIconTick((t) => t + 1)
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    mq?.addEventListener('change', bump)
    window.addEventListener('selena:themechange', bump)
    return () => {
      mq?.removeEventListener('change', bump)
      window.removeEventListener('selena:themechange', bump)
    }
  }, [])
  const effectiveIconTheme = iconTheme || findSkin(skinId).defaultIconTheme || DEFAULT_ICON_THEME_ID
  const iconThemeValue = useMemo(() => ({ ...getIconTheme(effectiveIconTheme) }), [effectiveIconTheme, iconTick])
  // Color theme preference — 'auto' follows the OS; light/dark force one (persisted).
  // 初值同 skinId:读开机快照,理由见那条 ⚠️。
  const [theme, setTheme] = useState<ThemeChoice>(window.api.boot?.theme ?? 'auto')
  // html 预览(右侧面板 iframe)单独一条深浅色轴,默认跟系统走;和上面 `theme` 的区别、
  // 为什么要分开,见 shared/store.ts 的 `PersistedState.previewTheme` 头注。没有开机快照
  // 可读(不影响首帧,不会闪)。
  const [previewTheme, setPreviewTheme] = useState<PreviewColorMode>('auto')
  // md 预览的默认配色(跟皮肤 / 浅色纸面 / 深色),见 `PersistedState.mdPreviewTheme`。
  const [mdPreviewTheme, setMdPreviewTheme] = useState<MdPreviewMode>('skin')
  // Optional whole-window background wallpaper (stored-image content-id; '' = none).
  const [backgroundImageId, setBackgroundImageId] = useState('')
  // Wallpaper transparency 0–100 (higher = fainter; drives the scrim veil). Default 50。
  // 2026-09-10 中途改到过 85,当天又退回 50 ——那次上调是在还没找到真根因之前打的补丁:
  // 当时以为"壁纸原图颜色跟主题混成一片灰"是主因,把默认值顶到 78% 面板不透明去压它,
  // 副作用是壁纸本身也被压到快看不见("设了跟没设一样",用户当场反馈)。后来查实真正的
  // 根因是两处颜色 token 没接对(青绿皮插件的 CSS 缺 `--wp-surface`/`--frost-*` 两组覆盖,一组管
  // 壁纸面板色、一组管 macOS 毛玻璃,两个都修了),不是这条透明度曲线本身的问题——量过
  // t=50 时面板实际渲染色配青绿皮深色字色,对比度 ≈6.2:1,早过 4.5:1 门槛,并不糊。
  // 颜色 token 修完之后没理由再用这个补偿值,退回 50 才是"看得见图、字也读得清"的平衡点。
  // 见 main/store.ts 同名字段,两处要一起改(那边是新装 profile 的落盘默认值,这里只是首帧占位)。
  const [backgroundTransparency, setBackgroundTransparency] = useState(50)
  // Privacy toggle for the daily welcome suggestions: may they use coarse IP location +
  // weather? Default ON. Read in MAIN (that's where the network calls are), so it lives
  // in the persisted store, not localStorage.
  const [allowLocationWeather, setAllowLocationWeather] = useState(true)
  /** 秘书面板的吊挂装饰(吊法 + 落下来的动作),设置→秘书→吊挂装饰。 */
  const [butlerHanger, setButlerHanger] = useState<HangerChoice>(DEFAULT_HANGER)
  // Manually pinned weather city (设置→通用→每日灵感). null = auto-detect. Persisted in the
  // store (read in MAIN, where the weather fetch happens). VPN-proof — no IP involved.
  const [weatherCity, setWeatherCity] = useState<{ name: string; code: string } | null>(null)
  // 新建项目卡「本机 create」分支的默认存放目录(设置→通用)。null = 没配,走老路
  // (Selena 自己的 managedRoot)。只是个初值 —— 那张卡里还能再挑一次覆盖它。
  const [defaultProjectDir, setDefaultProjectDir] = useState<string | null>(null)
  // Daily AI-generated welcome chips (fallback-first, swaps in the fresh set when ready).
  const {
    chips: dailyChips,
    meta: chipsMeta,
    refresh: refreshChips,
    reloadMeta: reloadChipsMeta,
    generating: chipsBusy,
    hint: chipsHint
  } = useDailySuggestions()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  /**
   * 切会话时把焦点**接力**给新会话那份输入框。
   *
   * 为什么得显式接力:输入框现在是每会话一份,切走的那份被 display:none 藏起来,而
   * **隐藏一个正持有焦点的元素,焦点会掉回 document.body** —— 于是按 ⌘1/⌘2 切完会话,
   * 光标没了,得伸手去点一下才能接着打字。拆成一份一份之前不存在这个问题:全局只有一个
   * textarea,切标签它根本不动。(回归判据在 e2e/labs/_tabfocus-probe.mjs 的第 ⑦ 步。)
   *
   * 两条路各自置位,合起来才全:
   *   · 键盘(⌘1..9 → selectTab → setActiveId):切换发生时焦点**还在**输入框里,所以在
   *     渲染期照 document.activeElement 判断即可。必须在渲染期取 —— 等到 effect 里元素
   *     早就藏起来、焦点已经掉到 body,那时分不清"你本来在输入框里"还是"你本来就在别处"。
   *   · 鼠标(点标签 → ChatTabbar 的 onSelect):标签是个没有 tabIndex 的 div,点它焦点
   *     当场掉 body,渲染期已经判不出来了 —— 所以在 onSelect 里直接置位。
   *
   * 渲染期那一处**只置 true、从不清零**,否则会把 onSelect 刚置上的那次冲掉(点击之后
   * activeElement 已经是 body)。清零由消费方(Composer 用掉焦点时)负责。
   *
   * 只在焦点确实在输入框里(或刚点的那枚项目标签上)时接力 —— 你人在编辑器/终端/文件树里切会话,
   * 不该被抢走光标。渲染期那处判断在下面 `activeTab` 算出来之后。
   */
  const carryFocusRef = useRef(false)
  const previewHostRef = useRef<HTMLDivElement>(null)
  // Proactive login precheck (§7.6): null = checking/ok, false = show guidance banner.
  const [authOk, setAuthOk] = useState<boolean | null>(null)
  // 关整扇窗之前那句确认(主进程发问 —— 红灯 / ⌥⌘W / 菜单「关闭窗口」都会走到这儿)。
  // 见 shared/api/system.ts 的 CloseGuardApi 与 main/index.ts 的 close 守卫。
  // 数据型(正文是主进程拼好的,带计数),所以退场用 useLeaving。
  const [closeAsk, setCloseAsk] = useState<CloseAsk | null>(null)
  // ⌘Q 之前那句「退出 Selena?」(2026-11-11 起画在界面里,此前是系统框)。数据型:正文是主进程
  // 拼好的(带计数),见 main/quit-guard.ts 的 askQuitWithFallback。
  const [quitAsk, setQuitAsk] = useState<QuitAsk | null>(null)
  // 已批准的 sudo 命令真的要密码了(main/sudo-askpass.ts)。每段对话各要各的,可能同时来几条:
  // 排队,一次只显示最早那张,答完才轮到下一张。
  const [sudoAsks, setSudoAsks] = useState<readonly SudoAskpassRequest[]>([])
  // 登录框(overlays.tsx 的 LoginModal):给一条命令让人在自己的终端里登录,回来再检测。
  const [loginOpen, setLoginOpen] = useState(false)
  const [loginChecking, setLoginChecking] = useState(false)
  // 用户上次**主动关掉**登录框的时刻。见 openLoginForAuth:关掉之后的一小段时间里不再自动弹,
  // 否则秘书那些定时任务每撞一次就把弹窗糊回来,人连打完一句话都做不到。
  const loginDismissedAtRef = useRef(0)
  /**
   * **哪台远程引擎**里的 Claude 没登录(harness id;null = 没这回事)。
   *
   * 和上面 `authOk === false` 那条横幅是**两件事**,所以另立一格:那条说的是"这台 mac 的凭据
   * 挂了",配一颗「去登录」的按钮;而这一格说的是"那台 VM 里的凭据挂了" —— mac 上这个
   * 登录框登了也不管用(它登的是 mac 那份),所以这条横幅**不带**登录按钮,只带一条去
   * 「节点」页的路。合成一条的下场就是 2026-09-03 用户撞上的那次:人按着提示登了 mac,
   * 回来发现毛病一模一样。
   */
  //
  // 2026-12-10 起按节点分格(vm-auth-banner.ts 头上那三条):只在当前项目绑的那台上显示、
  // 「忽略」记到那台成功跑过一轮为止、成功一轮自动收起。
  const [vmAuth, dispatchVmAuth] = useReducer(vmAuthReduce, VM_AUTH_EMPTY)
  // 事件订阅那条闭包只挂一次,读 runId → 项目 → 节点要靠这两个 ref 拿最新值。
  const tabsForAuthRef = useRef(tabs)
  tabsForAuthRef.current = tabs
  const projectsForAuthRef = useRef(projectList.projects)
  projectsForAuthRef.current = projectList.projects
  // Re-run the login precheck; on success, dismiss both the banner and the login modal.
  const recheckAuth = useCallback((): void => {
    setLoginChecking(true)
    void window.api.auth
      .precheck()
      .then((r) => {
        setAuthOk(r.likelyLoggedIn)
        if (r.likelyLoggedIn) {
          setLoginOpen(false)
          loginDismissedAtRef.current = 0
          // 登回来了 —— 让 main 把认证挂掉期间那些会话拆掉(下一轮带 resume 重建,不丢上下文)。
          // 不做这一步的话,子进程里那份过期凭据还在,发下一句照样是同一句报错。
          // 说话由 main 那边发事件(拆了才说,没拆就不吵)。
          void window.api.auth.relogin().then(refreshLiveEngines)
        }
      })
      .catch(() => setAuthOk(true))
      .finally(() => setLoginChecking(false))
  }, [refreshLiveEngines])
  /**
   * 登录过期了 —— 把登录窗口弹出来。
   *
   * 这是用户报的那件事的落点:CLI 只会吐一句 `Failed to authenticate: OAuth session expired…`,
   * 在这之前没有任何东西会去开这个窗口(它此前只在**启动预检**失败时才弹)。
   *
   * ⚠️ 刻意**不看 runId**:秘书那条路的 runId 是 BUTLER_RUN_ID,而登录框在 App 上 —— 按标签页
   * 过滤等于"秘书先撞上时永远弹不出来",而用户就是先在秘书那儿看到的那句英文。
   * (runId 只在别的引擎那一支用:横幅要按那段对话的项目认节点。)
   */
  const openLoginForAuth = useCallback((ev: Extract<AgentEvent, { kind: 'auth-required' }>): void => {
    const { harnessId, runtime } = ev
    // ── 别的引擎(Codex …):这个框登的是 Claude 账号,对它没用 ─────────────────────────
    // 只在用那台节点的项目里挂横幅。秘书没有 tab,认不出节点 —— 对话里那句话已经说清楚了。
    if (runtime && runtime !== 'claude-code') {
      const t = tabsForAuthRef.current.find((x) => x.id === ev.runId)
      const h = harnessId ?? (t && harnessIdForProject(t.projectId, projectsForAuthRef.current))
      if (h && authLoginTarget(h) === 'engine') dispatchVmAuth({ t: 'failed', harnessId: h })
      return
    }
    // ── 远程引擎:**不弹这个框**,只指路 ────────────────────────────────────────────
    // 挂掉的是那台执行节点里的 `~/.claude`,而这个框给的是**这台 mac** 上的 `claude auth
    // login`(claude-auth.ts 的 claude-home)—— 登上了 VM 里的会话照旧失败。
    // 也**绝不**顺手把 mac 那条横幅点亮:那是在
    // 诬告一份好端端的本机凭据,而人会跟着去登一次没用的录(2026-09-03 用户实测的那一串)。
    // 该说的话已经在对话里了(remote-client.ts 换过正文),这里只留一条去「节点」页的路。
    if (harnessId && authLoginTarget(harnessId) === 'engine') {
      dispatchVmAuth({ t: 'failed', harnessId })
      return
    }
    // 顺手把那条横幅点亮:弹窗可以被关掉(而且关掉后有一段静默期),横幅是**留在原地**的那条
    // 回来的路 —— 否则关掉之后除了再撞一次报错,没有任何地方能重新打开登录。
    setAuthOk(false)
    if (Date.now() - loginDismissedAtRef.current < LOGIN_REPOP_QUIET_MS) return
    setLoginOpen(true)
     
  }, [])
  // ✦ 秘书 hub + 🔔 通知 state lives in useButler. App still persists
  // the notifications field via the state blob below.
  const {
    butlerOpen,
    setButlerOpen,
    butlerSelfOpened,
    setButlerSelfOpened,
    notifOpen,
    setNotifOpen,
    notices,
    setNotices,
    pushNotice,
    ackNotice,
    proposalCount,
    attentionCount,
    attentionSeq,
    liveAttentionSrc,
    profile: butlerProfile,
    autoHideSec
  } = useButler()
  // 「还要你处理的」通知数——dock 角标、标题栏 🔔 角标共用同一份,算一次存下来(见下面
  // 两处用它的地方,以前各自现调 badgeCount(notices),同一次渲染里白算了一遍)。
  const unreadBadge = useMemo(() => badgeCount(notices), [notices])
  /**
   * 她此刻在办事没有 —— 由 ButlerHub 往上报(那边的 `tab.running` 是唯一权威),
   * 只用来让标题栏那颗秘书按钮呼吸(`.titlebar__butler-btn.is-working`)。
   *
   * 传下去的是 setState 本体而不是 inline 箭头:那边的 effect 依赖里带着这个回调,
   * 每次渲染换一个新函数就会让它每帧重跑一次。
   */
  const [butlerBusy, setButlerBusy] = useState(false)
  /**
   * 「别收我」—— 你正跟她说话:输入框里有字、有待发的图/附件、语音在录。
   *
   * 同 `butlerBusy` 由 ButlerHub 往上报(那几份状态住在那儿,在这里重算一份迟早劈叉)。
   * 只喂给自动收起那口钟,见 butler-autohide.ts 的闸门 ④。
   */
  const [butlerHold, setButlerHold] = useState(false)
  /**
   * 自动收起闸门 ②——秘书自己的文档每报一次 activityPing 就在这儿变一下号,喂给
   * `useButlerAutoHide` 当"在用她"的续命信号。Stage 3e 之后 `.butler-drawer` 不在这份
   * 文档里了,没法像以前那样自己挂 DOM 监听判定,只能靠对面转发(见 butler-standalone.tsx)。
   * 只看"变没变",初值是多少无所谓。
   */
  const [butlerActivitySeq, setButlerActivitySeq] = useState(0)
  /** 自动收起闸门 ②/⑤——鼠标是否压在抽屉上,同上由对面镜像 pointerenter/pointerleave 传回来。 */
  const [butlerPointerInside, setButlerPointerInside] = useState(false)
  // org/GTD task manager — main-owned snapshot + running clock (drives the titlebar clock
  // pill and the resident <TasksPane>). Dangling-clock recovery surfaces as a notice.
  // `pushNotice` is stable enough for this one-shot signal handler.
  //
  // 'due' 刻意**不在这里** pushNotice:到点提醒由 tasks-scheduler 经秘书的 emitNotice 发出
  // (以她的身份说话),这里再发一条就成了同一件事两条通知。
  // 逐秒走字不在这里拿(以前的 `elapsedSec`):放在 App 顶层,计时期间整棵 App 每秒重渲。
  // 现在药丸和待办行里那串秒数都是 <TaskClockText>,各自走钟(task-clock.tsx)。
  const { snapshot: taskSnapshot, running: taskRunning } = useTasks((e) => {
    // info 是显式的:计时已经自动封口了,没有留给你做的事 —— 不该点亮角标。
    if (e.kind === 'dangling-clock')
      pushNotice('计时已自动结束', '上次退出时有正在计时的待办,已按最后活跃时间封口。', 'info')
  })
  const taskSnapshotRef = useRef(taskSnapshot)
  taskSnapshotRef.current = taskSnapshot
  // Responsive device preview: constrain the preview host width (the native view resizes
  // with it via the ResizeObserver→sync). full = desktop, tablet 768, phone 390.
  const [device, setDevice] = useState<'full' | 'tablet' | 'phone'>('full')
  // 有一份文件正拖在右侧标签条上方(从文件树拖出来的那一行,见 file-drag.ts)——高亮只回答
  // 「松手会落进这儿吗」,真正的落点判定在 onDrop 里(同输入框那处 dragOver 的分寸)。
  const [tabDragOver, setTabDragOver] = useState(false)
  // ── ⌘F 那条查找栏(2026-09-04)──────────────────────────────────────────────
  // `find` = 此刻开在哪块容器上,null = 没开。**主进程说了算**(它知道这一记键从哪个 view
  // 来的,渲染层读不出"焦点在不在那块原生视图里"),见 shared/store.ts 的 FindScope。
  //
  // ⚠️ 类型上把 `'tasks'` **排除掉**,不是随手写的:待办那一档根本不开这条栏(它跳进面板
  //    自己那个「搜标题」框,见 focusFindInput)。让类型系统记住这件事 —— 哪天有人在
  //    onFindInPage 里少了那条提前 return,这里当场编译不过,而不是在界面上表现为
  //    "在待办里按 ⌘F,弹出一条搜对话的栏"。
  type BarScope = Exclude<FindScope, 'tasks'>
  const [find, setFind] = useState<BarScope | null>(null)
  // `find` 的 ref 副本 —— 快捷键那条订阅只挂一次,闭包里读 state 永远是初值。
  // 它只回答「栏现在开着吗」(决定要不要压跳转环),显隐仍由上面那个 state 驱动。
  const findRef = useRef<BarScope | null>(null)
  findRef.current = find
  // 「又按了一记 ⌘F」—— 栏已经开着时它是唯一的信号(状态没变 ⇒ 不重渲染 ⇒ 焦点不会回来)。
  const [findNonce, setFindNonce] = useState(0)
  // 预览容器那半边的战果:异步从 `preview:found` 回来(对话那半边是同步的,栏自己存)。
  const [findTally, setFindTally] = useState<FindTally | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  // 双指轻点(macOS smart zoom)放大对话正文 —— 1 ↔ 1.5 来回。整段(为什么是 CSS zoom、
  // 为什么必须套在滚动容器自己身上、虚拟化为什么因此一行都不用改)在 chat-zoom.ts 文件头。
  const chatZoom = useChatZoom(scrollRef)
  // Whether the chat log is pinned to the bottom (drives auto-scroll on new content).
  const stickRef = useRef(true)
  /** 最近一次确认贴底时**底在哪**(`scrollHeight - clientHeight`)。滚动事件里拿它分辨
   *  "人往上翻了"和"内容高度自己变了",见 `onLogScroll`。 */
  const pinnedMaxRef = useRef(0)
  /** 人的手最近一次碰会话区的时刻(滚轮 / 按键 / 松开鼠标);鼠标按着时是 Infinity。 */
  const handAtRef = useRef(0)
  /** 人刚用翻屏键往上挪过(⌃U 2 ⌥V 只挪两三行,还算贴着底),到下一次贴底为止。见 `nudged`。 */
  const nudgedRef = useRef(false)
  /**
   * 刚切回来、走时离底够 48px 的那一格还没摆稳:工具卡的「展开全部」要晚几帧才长出来,内容矮着几十像素,
   * 这会儿量到的离底不算数。摆回原处而且离底又够 48px 了就完;人一动手也算完。
   */
  const landingRef = useRef(false)
  // 「回到最新」悬浮键(会话区右下角):离底才出现,角标 = 离开底部后 AI 又说了几段。
  // `awayFromBottom` 是 stickRef 的可渲染副本(ref 改了不会重渲染,按钮得靠 state 显隐);
  // `seenMsgRef` 是最后一次贴底时的段落数基线,unread = 现在的段落数 − 基线。
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const [unread, setUnread] = useState(0)
  const seenMsgRef = useRef(0)
  // 每条对话最后停在哪。**记的是「哪一格 + 偏几像素」,不是 scrollTop**(理由见 chatAnchor
  // 的头注:像素会随上方内容长高而指向更早的内容)。`top` 只是那一格还没挂上来时的临时落点,
  // 不是判据。**只在 onLogScroll 里写** —— 不能在切换 effect 的 cleanup 里读:cleanup 跑在
  // DOM 已经换成新对话之后,那时候读到的是新内容的几何。滚动事件里记就永远是那条对话自己的。
  //
  // ⚠️ 不再记「当时是否贴底」。2026-08-31 用户拍板:切回来一律回到**离开时看到的那一屏**,
  //    哪怕离开时正贴着底、这期间她又说了好几段(那几段算未读,右下角那颗键带角标等着)。
  //    贴不贴底改成切回来之后照**实际几何**现算:什么都没变 ⇒ 人还在底上 ⇒ 照旧跟着流。
  const scrollMemoRef = useRef(new Map<string, ChatScrollMemo>())
  /**
   * 「有一次手动跳转正在飞行中」的截止时间戳(`Date.now()` 为单位,0 = 没有)——`TurnHud`
   * 的 `gotoSec`(⌖ 定位 / 上一条 / 下一条提问)粗调 scrollTop、等虚拟化窗口挂出目标 section、
   * 再补一次 `scrollIntoView` 做像素对齐,这一整套流程期间, 2026-09-16/2026-09-20 两次
   * 修过的那个"RO/MO 抢在 scroll 事件之前、拿着旧 `scrollMemoRef` 把 scrollTop 按回去"的
   * 竞态(见下面吸底 effect 头注)同样成立——而且这次是程序自己触发虚拟化窗口换页(挂/卸
   * `.chat__section`),不需要人拖选或滚轮,**静态会话、零流式也必现**。
   *
   * 实测(e2e/labs/_gotosec-anchorfight-nearjump-probe.mjs,混入几条真实渲染高度远超
   * `CHAT_ROW_H_FALLBACK=80px` 估算的大代码块):点一次「下一条提问」,`applyChatAnchor`
   * 在 77477→93287 之间瞬间拽走 15810px——`chatAnchor()` 在跳转那一刻的退化情形下把"当前
   * 挂着的最后一行"错认成"锚点行",随后那一行上方的内容从估算值变成真实测量值、几何一变,
   * `applyChatAnchor` 就拿着这个过期锚点把刚跳好的位置又拽飞,`gotoSec` 自己的
   * `GOTO_SEC_SETTLE_FRAMES` 轮询还没来得及抓到目标就被这边抢先改了航向。
   *
   * 修法照抄 `pressing`/`wheeling` 那套"手动操作期间,第二步兜底整个让路"的先例——`gotoSec`
   * 开始飞行、以及目标挂出来补那一下 `scrollIntoView` 之前都调一次 `onManualJump()`,把这个
   * 时间戳往后推 `MANUAL_JUMP_SETTLE_MS`;吸底 effect 的 `settle()` 一进来就检查,还在窗口期
   * 内就什么都不做,不去动 `stickRef`/`scrollMemoRef` 那两条分支。
   */
  const manualJumpUntilRef = useRef(0)
  /**
   * 每条对话没发出去的那点东西(正文草稿 / 待发图片 / 附件),tabId → 草稿。
   *
   * 为什么草稿不能只住在 <Composer> 自己的 state 里:那份输入区是**跟着 tab 挂载的**,而
   * tab 会在两种再正常不过的操作里被卸载 —— ① 切项目(visibleTabs 按 pid 过滤,旧项目的
   * 会话整批消失);② 常驻名额淘汰(RESIDENT_TAB_CAP)。组件一卸载,useState 里的草稿就
   * 跟着没了,切回来是一片空白 —— 用户 2026-08-13 报的就是这个。
   *
   * 所以草稿存在这儿(App 的 ref,活得比任何一次挂载都久),<Composer> 挂载时从这里取初值、
   * 每次渲染把最新值写回来。**写 ref 不触发渲染**,所以敲键依然不会惊动 App —— 这正是
   * 整件事的前提;换成 state 就把击键重新引回 App 的渲染路径了。
   *
   * 和上面 scrollMemoRef 是同一套路子(连清理点都一样:closeTab 里删)。
   *
   * 表本身是 `ReportingDraftMap`(draft-report.ts):行为和 Map 一样,只是数变了会报给主进程 ——
   * ⌘Q 那句确认要知道「几个输入框有草稿」(UX-2 ①,2026-11-07)。挂在表上而不是各个写入点,
   * 是为了以后多一个写入点也漏不掉。
   */
  const draftsRef = useRef<Map<string, ComposerDraft>>(new ReportingDraftMap('chat'))
  // 正在等待恢复的位置。切回一条停在半路的对话时,那一格往往还不在 DOM 里(时间线分批进,
  // 见下面吸底 effect 那段注释),所以恢复不是"设一次 scrollTop"而是一个待办:挂在这里,
  // 由那个 MutationObserver/ResizeObserver 每次回调都再试一次,直到**落到位**(残差 < 1px)
  // 或试满次数。⚠️ 落到位的判据是残差而不是"试过一次":图片/markdown/mermaid 各有各的加载
  // 时机,第一次试成之后上方还会再长高几次 —— 只试一次的话,恢复出来的位置照样是漂的。
  const scrollRestoreRef = useRef<{ tab: string; memo: ChatScrollMemo; tries: number } | null>(null)
  /**
   * 上面那个待办的**可渲染副本** —— 给会话切出来的淡入当"先别开演"的信号
   * (`<ChatTimeline settling>` → motion.ts 的 `useArrival`)。写 ref 不触发渲染,而淡入是
   * 渲染出来的东西,所以得有这么一份。
   *
   * ⚠️ **只在三处同步**:下面 `[activeId]` 那个切换 effect、`settle()` 收账、以及兜底定时器。
   *    另外几条清账路径(人自己滚了 `giveUp`、点了「回到最新」、自己发了话)**故意不接** ——
   *    那几条都是"人已经动手了",此刻淡入早就演完了,接进来只是徒增耦合。真漏了也不会
   *    卡住:`useArrival` 那边有 `HOLD_CAP_MS` 的硬上限兜着。
   */
  const [restoreHold, setRestoreHold] = useState(false)
  // 当前对话的时间线,给上面那几个 handler/effect 读。走 ref 而不是闭包:onLogScroll 是
  // 每次渲染新建的没问题,但 effect 只以 items 的引用为依赖,再从闭包里读会读到上一帧。
  const itemsRef = useRef<readonly ChatItem[]>([])
  // ⚠️ 这里原来有 `measureTodoFloat` —— 浮动步骤清单**躲开**吸顶提问的那套手工碰撞检测
  //    (每次 scroll 事件两次 querySelectorAll + 每条提问一次 getBoundingClientRect,
  //    再自己算四边相交,算出一个 `todoOffset` 把清单往下推)。2026-08-18 A 组整块删掉:
  //    清单已经并进会话导航条(`<TurnHud>`),会话区左上角只剩一个悬浮物,没有谁要躲谁。
  //    「当前是哪一轮」的判定搬进了 TurnHud,一帧二分 log₂N 次 rect(见那儿的注释)。
  // 顶栏用量 pill 的数据层(usage 状态 + 宽限期 ref + 45s 轮询 + 订阅账号钉住的模型 id +
  // 网关用量的刷新拍子 usagePollTick)—— A1 拆进了 useAccountUsage.ts,理由与引用稳定性
  // 的说明都在那个文件头。跑完一轮之后补拉那一下在下面「哪些 tab 跑完了」那条 effect 里,
  // 现在调的是 `refreshUsage()`。
  const { usage, weekTrend, pinnedModelIds, usagePollTick, refreshUsage, poll: usagePoll } = useAccountUsage(settingsOpen)
  // 输入框灰字的额度闸(此刻的用量过没过设置里那条线)。引用按内容稳定,直接往 <Composer> 传。
  const suggestPause = useSuggestPause(usage, settingsOpen)
  /** The chat→editor bridge refs, one pair per project (see editorRefsFor).
   *
   *  `openGit` 把编辑器左列切到代码库管理。它是 2026-08-08 为**顶部工具条那条状态**加的 ——
   *  条上明写着「3 改动」,点下去却落在文件树上(而不是那三个文件的列表)是明显的落空。
   *  在那之前 openProjectPane 上的注释判断"不值得为此新增一个命令 + 一个 pending 槽",
   *  那个判断对当时那个入口仍然成立(见那里),只是现在槽已经在了。 */
  type EditorCmdRef = {
    current: {
      openFile: (path: string, line?: number, endLine?: number, lines?: number[]) => void
      /** 把左列切到**经典 SCM 面板**并(可选)递一条命令进去。
       *  ⚠️ 2026-08-17 起这条**只服务经典面板** —— magit 那一层已经不住在这块面板里了,
       *  它自己有一对 ref(App 里的 magitCmdRef / magitPendingCmdRef)。原先那个
       *  `opts.magit` 分叉一起删了:留着它就等于留着"叫 magit 要先把右侧面板摆出来"。 */
      openGit: (command?: GitCommand) => void
      /** 保存当前文件,并报存的是哪个、有没有东西可存,见 editor/index.tsx 的 saveRef。 */
      save: SaveTarget
      /** 在文件树里就地新建一个文件(⌘N / ⌥M f n)。落点跟着树里选中的那一项走 ——
       *  与右键菜单那条 startCreate **共用同一个规则**,见 editor/index.tsx 的 newFileHere。 */
      newFile: () => void
      /** 把左列切到**验证**档(宿主上的 `<项目>-verify` 镜像),并可选地摊开到某个目录 /
       *  打开某个产物。`run_on_host` 工具卡上那颗按钮的落点,见 openVerifyFor。 */
      openVerify: (dir?: string, file?: string) => void
      /** 在文件树里摊开并定位到一个目录(正文里点了 `e2e/labs/`),见 openDirMentionAt。 */
      revealDir: (rel: string) => void
      /** 在文件树中定位一个文件(⌥M f t / ⌃X ⌃J),见 editor/index.tsx 的 revealFileInTree。 */
      revealFile: (rel: string) => void
      /** 把焦点送进左列(⌥M j e):文件档落在某一行上、搜索档落搜索框,见 editor/index.tsx 的 focusTreeColumn。 */
      focusTree: () => void
      /** 收起左列(⌃X 0,焦点在文件树里时)。 */
      collapseTree: () => void
      /** 此刻开着的那份文件,连同没存的改动。没开文件回 null。 */
      doc: () => OpenDoc | null
      /** 一个文件的提交历史(⌃X v l)。 */
      fileHistory: (rel: string) => void
      /** 盘上有东西被 helm 挪走 / 删掉 / 加了一个,见 fileDepsFor。 */
      moved: (from: string | null, to: string | null) => void
    } | null
  }
  /** 面板还没挂载时停在这儿的那一个请求。每条命令一种形状 —— 它们都可能先于挂载到达。 */
  type PendingOpenRef = {
    current:
      | { path: string; line?: number; endLine?: number; lines?: number[]; then?: 'reveal' | 'history' }
      | { git: true; command?: GitCommand }
      | { verify: true; dir?: string; file?: string }
      | { revealDir: string }
      | { focusTree: true }
      | null
  }
  // What the right pane shows, PER PROJECT.
  //
  // One value per project instead of two booleans, because the booleans were only kept
  // mutually exclusive by every call site remembering to clear the other one — and with
  // per-project editors that discipline breaks down (B shows 代码 → switch to A → open
  // 待办 → switch back to B ⇒ both on ⇒ two panes rendering at once). A single value
  // makes "at most one" structural, and remembers each project's last surface for free.
  //
  // ⚠️ **2026-09-29:同一条纪律的第二次执行。** 2026-09-23 加常驻标签时补了一根平行的轴
  //    `pinnedFocus`(「常驻区正在看哪一个」),于是"屏幕上显示什么"重新变成两格 state 的
  //    合成 —— 而且 `pinnedFocus === null` 一格顶两个意思(「没在看常驻区」和「常驻区没有
  //    记忆」),`useRightPane` 里因此出现了 **5 处** `showRightMode(p,'preview')` 紧跟
  //    `setPinnedFocus(p,null)` 的成对写:正是上面这段话描述的病,原样复发。
  //    (漏写一处的后果已经现形过:旧 `reorderRightTabs` 里 `wasShown` 只读 `pinnedFocus`、
  //     不读 `rightMode`,代码面板占着屏幕时拖标签会按一个根本没显示的 id 搬焦点。)
  //
  // 所以这一格现在是**一个 id**,取值域就是标签条上那几枚的 id:
  //   · `CODE_ID`      —— 「代码」那块常驻编辑器面板(它在 id 体系里就是一枚标签,见
  //                       project-strip.ts 的 `CODE_ID`);
  //   · 某个常驻 tab id —— 常驻区的那一枚;
  //   · `null`         —— 交给**这条会话自己**的 `activeRightId`(会话区是 per-conversation
  //                       的,它的记忆只能住在会话上,见 `activeRight` 的推导);
  //   · 键不存在(`undefined`)—— 这个项目上谁都没选过,归一后落默认档,同时也是
  //                       `openRunUrl` 判"要不要替用户切档"的判据(**别和 `null` 抹平**)。
  // 归一(含老值兼容)在 `normalizeRightSel`,唯一写口是下面的 `selectRightSurface`。
  const [rightSel, setRightSelState] = useState<Record<string, string | null>>({})
  // 常驻标签(2026-09-23):site/doc/file 标签本来是「跟一次对话绑定」的(`Tab.rightTabs`),
  // 拖过标签条上的分隔线就能让某一个脱离这条会话,变得像「代码」一样 PER PROJECT 常驻——
  // 切会话不会让它消失。per-project 而不是全局唯一一份,理由和 rightSel/editorMountedIds
  // 一样:`file` 标签的 path 是项目相对路径,全局共享会指错文件;`closeProject`/
  // `removeProjectFromStrip` 已经在整体重写这俩同作用域的字典,常驻标签要挂在一起才能被
  // 一并清理,否则关项目会漏销毁常驻 site 的原生视图。只在本次运行期间跨会话可见——
  // 不落盘,重启即清空,和 rightTabs 今天的持久化待遇一致(见 shared/store.ts 的 PersistedTab)。
  const [pinnedTabs, setPinnedTabsState] = useState<Record<string, RightTab[]>>({})
  const setPinnedTabs = useCallback((projectId: string, next: RightTab[]): void => {
    setPinnedTabsState((prev) => ({ ...prev, [projectId]: next }))
  }, [])
  /** 他在哪个项目上关掉过哪些插件面板:重启后仍不自动冒出来。`null` = 盘上那份还没读回来。 */
  const [closedPanels, setClosedPanels] = useState<ClosedPanels | null>(null)
  const setPanelClosed = useCallback(
    (projectId: string, tabId: string, closed: boolean): void => setClosedPanels((prev) => markPanelClosed(prev ?? {}, projectId, tabId, closed)),
    []
  )
  // Editor panes stay MOUNTED per project (hidden via CSS when another project or a
  // site/doc tab shows): unmounting loses unsaved edits, tree/git state and kills the
  // integrated terminal (设计文档 P0-1). MRU-ordered, capped by nextResident.
  const [editorMountedIds, setEditorMountedIds] = useState<string[]>([])
  // What each mounted pane says about itself, so the LRU never evicts one that would lose
  // work (dirty buffer) or kill a running command (open terminal).
  // A ref, not state: nothing RENDERS from vitals — they exist only so the eviction
  // decision can be made against the truth at that instant.
  const paneVitalsRef = useRef<Record<string, PaneVitals>>({})
  // The 待办 view is a GLOBAL singleton (待办 is "your stuff", not a project's), so it
  // mounts once and stays mounted — 关掉只是 CSS 隐藏。
  //
  // ⚠️ **常驻是刻意的**(G 组搬家时特意没跟着 magit 改成"用完卸载"):magit 那块 buffer 每
  //    一行都是从 git 现读的,关掉不丢东西;待办这块有一屏**只活在组件里**的状态 —— 你翻到
  //    的那一天、粒度、筛选条件、展开的那条详情、底部 clocktable 抽屉。卸载 = 每次开都弹回
  //    "今天 / 无筛选",而这块面板正是要来回进出的。
  const [tasksMounted, setTasksMounted] = useState(false)
  // 首屏忙完再取待办那个分包。用定时器不用 requestIdleCallback:滚动后 2s 内它会被压住。
  useEffect(() => {
    const t = window.setTimeout(() => void TasksPane.preload(), 2500)
    return () => window.clearTimeout(t)
  }, [])
  /** 待办那一层此刻**开着没有**(G 组:它已经不是右面板的一个标签,是铺满主区的一层)。 */
  const [tasksOpen, setTasksOpen] = useState(false)
  /** 最近三天还有没对上的时间 —— 标题栏待办按钮那颗琥珀点(只读本地,见 activity-pending.ts)。 */
  const reconcilePending = usePendingReconcile()
  // 「点了到点提醒,把这一条摆到眼前」。`nonce` 让**同一条**待办能被再次要求聚焦(你可能已经
  // 在待办里翻走了),否则 prop 没变化 TasksPane 就不会再动一次。
  const [taskFocus, setTaskFocus] = useState<{ id: string; nonce: number } | null>(null)
  const taskFocusSeq = useRef(0)
  /** `⌥M a j` 按了几次 —— 排期看板靠它把光标落到今天那列(清单由 focusRegion 送进去就够)。 */
  const [taskJump, setTaskJump] = useState(0)
  /** `⌥M j h` 按了几次 —— 对话历史靠它把焦点落到当前对话那一行。 */
  const [historyJump, setHistoryJump] = useState(0)
  // 「开一张空白待办」——通知中心小组件那个 `+`(selena://task/new)。nonce 的用法同上:
  // 面板本来就开着时,值不变的话 TasksPane 那个 effect 不会再跑一次。
  const [taskCreate, setTaskCreate] = useState<{ nonce: number } | null>(null)
  const taskCreateSeq = useRef(0)
  // 「记待办」—— `⌥M a a`(2026-12-18)。`transient` = 叫之前待办层关着,记完连层一起收回。
  // 撤销条:层收回之后画在 App 这层(TasksPane 经 onAppToast 递出来)。
  const [taskCapture, setTaskCapture] = useState<{ nonce: number; transient: boolean } | null>(null)
  const taskCaptureSeq = useRef(0)
  /**
   * 「只露录入框」—— `⌥M a a` 叫的时候待办层本来关着:层照常开(Esc / 焦点归还 / 原生预览让位 /
   * 撤销条那几条线一条不换),但清单整块藏掉,人看到的是录入框直接浮在原来那页上(2026-12-22 用户要的)。
   * 任何一条「正经打开待办」的路(openTasks)都会把它摊开成整层;层完全收回(含退场)之后复位。
   */
  const [tasksCaptureOnly, setTasksCaptureOnly] = useState(false)
  const tasksCaptureOnlyRef = useRef(false)
  tasksCaptureOnlyRef.current = tasksCaptureOnly
  const [captureToast, setCaptureToast] = useState<{ text: string; undo?: () => void; n: number } | null>(null)
  // 给 <TasksPane> 的三个回调:身份要稳,不然它那层 memo 白包(tasks.tsx 末尾)。
  const onTaskCaptureDone = useCallback(() => setTasksOpen(false), [])
  const onTaskCaptureExpand = useCallback(() => setTasksCaptureOnly(false), [])
  const onTaskAppToast = useCallback(
    (t: { text: string; undo?: () => void }) => setCaptureToast({ ...t, n: (taskCaptureSeq.current += 1) }),
    []
  )
  // Editor auto-save (设计文档 P0-2). Renderer-only pref.
  const [editorAutoSave, setEditorAutoSave] = useState<boolean>(
    () => localStorage.getItem('selena.editorAutoSave') !== '0'
  )
  // Monaco display prefs (字号 / 自动换行, P3-17). The live value lives in ui-shared's
  // module-level editorPrefs (every Monaco surface reads it); this state only mirrors it
  // for the settings UI, and setEditorPrefs persists + notifies open editors.
  const [editorView, setEditorView] = useState(loadEditorPrefs)
  const applyEditorView = (next: { fontSize: number; wordWrap: boolean }): void => {
    setEditorPrefs(next)
    setEditorView({ ...editorPrefs }) // mirror the CLAMPED value, not the raw input
  }
  // Theme of the file-change diff blocks in the timeline (Edit/Write red/green diffs).
  // 'auto' follows the app theme; 'light'/'dark' pin the diff palette regardless. Default
  // 'dark' (a dark diff reads like a terminal diff even in a light UI). localStorage-backed
  // like editorAutoSave; stamped onto <html> as data-diff-theme for the stylesheet.
  // 存的是"用户有没有手动选过"(null = 没选过);没选过时默认档由皮决定(skins/index.ts 的
  // defaultDiffTheme,手账皮 = 'auto')。所以**不能**在初值里把默认值算死再存:换皮之后
  // 默认档要跟着变,而用户选过的值换皮也不动。
  const [diffThemePref, setDiffThemePref] = useState<ThemeChoice | null>(() => {
    const v = localStorage.getItem('selena.diffTheme')
    return v === 'light' || v === 'dark' || v === 'auto' ? v : null
  })
  const diffTheme: ThemeChoice = diffThemePref ?? findSkin(skinId).defaultDiffTheme ?? 'dark'
  // Chat↔editor bridge (P1-10a): each resident EditorPane registers an imperative opener
  // here; before it exists (first open) the request parks in pending. ONE PAIR PER PROJECT
  // — a shared pair would deliver「在编辑器打开」to whichever pane registered last.
  const editorCmdRefs = useRef(new Map<string, EditorCmdRef>())
  const pendingEditorOpenRefs = useRef(new Map<string, PendingOpenRef>())
  /**
   * 把一条跳转点摆到眼前 —— ⌥, / ⌥. 和历史列表(⌥,⌥ 那张 helm)共用的**唯一**落点。
   *
   * @param focus 焦点要不要跟过去。`true` = 键位那条路;`false` = 历史列表的**预览**
   *   (helm 的 follow-mode)—— 那儿抢焦点会让列表当场失效,整段在 restoreSite 的
   *   `@param opts.focus` 上。
   *
   * ⚠️ **跨项目那一句现在是道兜底。** 2026-09-09 之前环是一整条全局的,回退到另一个项目
   * 的位置是**日常**会发生的事(而且一开始连切都不切,表现是文件在**后台项目**的编辑器里
   * 被打开、屏幕上什么都不动)。现在环按项目分桶(jump-ring.ts 顶上的 ③),⌥, 走到的位置
   * 和你此刻在的项目天然同一个 —— 这一句于是**几乎跑不到**。留着的理由是它便宜,而且真跑
   * 到的时候(哪天又有了跨项目的入口)坏法很难看。
   * `switchProject` 走一趟 IPC、`openFile` 落在那个项目自己的编辑器桥上(桥没挂载时
   * pending 住),所以两句的先后不要紧:定位那一步的重试上限(1500ms)足够等这趟往返。
   *
   * ⚠️ **跨对话同理,而这一半 2026-09-08 才补。** `JumpSite.tabId`("哪个对话")从第一天
   * 就采着,却**从来没有人消费它** —— 于是「走过的位置」里那些只有区域的条目(「输入框」、
   * 「对话记录」)点下去只 `focusRegion`,焦点落在**当前**这条对话的时间线上,而那一处
   * 其实在另一条对话里:表现就是用户报的"会话那条跳不过去"。文件类的条目看不出这个毛病
   * (它们靠 `file` 落地),所以坏了一直没人发现。
   * 走**现成的 `focusChatTab`**(通知那条路的落点)而不是在这儿 `setActiveId`:它同时
   * 处理"这条对话属于别的项目"(一次 IPC + 两个 setState 在同一回调里批处理),而拆成
   * `switchProject` + `setActiveId` 两句会留下"activeId 换了、pid 还没换"的中间帧,被那个
   * 「纠正 activeId」的 effect 抓到就当场拨回去(整段在 focusChatTab 的头注)。
   * 那条对话已经被关掉时 focusChatTab 自己什么都不做 —— 好过跳到别的对话上。
   *
   * 闭包安全:只读 ref + `editorRefsFor`(它自己只读 ref),所以那个**只挂一次**的键盘
   * 快捷键 effect 捕获到首帧的这个实例也仍然是对的。
   */
  function landOnSite(site: JumpSite, focus: boolean, keepChat = false): void {
    // `keepChat`(预览上横扫,2026-12-15):**不切对话**。文件位置落在项目级的编辑器面板里,
    // 和哪条对话无关;位置上那个 `tabId` 只是"记下它时恰好开着哪条对话"。照它切的话就是用户
    // 报的「在图片上右扫,对话 tab 被切走了」。下面的 `ready` 也得跟着不等 tabId,否则永远等不到。
    const tabId = keepChat ? undefined : site.tabId
    // 有对话就走 focusChatTab(它连项目一起切);否则只切项目。**别两句都调**:
    // focusChatTab 里那趟 IPC 回来会 setProjectList,再叠一次 switchProject 就是两次往返。
    if (tabId && tabId !== stateRef.current.activeId) focusChatTabRef.current(tabId)
    else if (site.projectId && site.projectId !== stateRef.current.pid) switchProjectRef.current(site.projectId)
    restoreSite(
      site,
      (projectId, file) => {
        // ⚠️ **先把那块面板摆出来。** 只往编辑器桥上打一记(原先如此)在右侧面板正显示别的
        // 东西时是一记空枪:那块 EditorPane 常驻挂载但 `is-hidden`(visibility:hidden),文件确实
        // 被打开了,而屏幕上一动不动 —— 回退到一份**在文件标签页里读的**文档时百分百踩上。
        // 这一句和「正文里点文件名」那条路(openInEditor → openEditorFor)现在是同一个约定。
        if (!openEditorRef.current(projectId, !focus)) return
        const refs = editorRefsFor(projectId)
        // 带上行号,一份 md 才会开成源码而不是预览(记的是源码里的光标时)。
        if (refs.cmd.current) refs.cmd.current.openFile(file, site.line)
        else refs.pending.current = { path: file, line: site.line }
      },
      {
        focus,
        // 从动手挂那一格起、到摆好为止,吸底和「按住上次读到的地方」那几条兜底都得让路
        // (同提问条那几颗按钮,见 manualJumpUntilRef);切对话留下的回原处待办也作废 ——
        // 这一跳自己说了要去哪。
        mountRow: (log, row, done) => {
          scrollRestoreRef.current = null
          setRestoreHold(false)
          onManualJump()
          const place = (): void => {
            onManualJump()
            done()
          }
          if (row !== null && rowSink.current) rowSink.current.mountRow(log, row, place)
          else place()
        },
        // 「目标就位了吗」—— 切项目 / 切对话都是异步的(跨项目那条还要过一趟 IPC),而
        // `.chat__log[data-focus-region="chat"]` 在切之前也命中(旧那条对话的时间线)。
        // 整段理由在 restoreSite 的 `@param opts.ready`。
        ready: () => {
          const s = stateRef.current
          return (!tabId || s.activeId === tabId) && (!site.projectId || s.pid === site.projectId)
        }
      }
    )
  }

  /**
   * 环上走一格 —— **⌥, / ⌥. 和 md 工具条那两颗箭头是同一个函数**(见 jump-nav.tsx)。
   * 两份实现会分叉:采集点、跨项目切换、`syncJumpEnds` 这三件事漏掉任何一件,鼠标那条路
   * 就和键盘那条路的行为不一样了。
   *
   * @param step goBack / goForward 本身(都是 jump-ring.ts 里 goTo 的特例)。
   * @param emptyWord 走不动时**说一句**,不是静默无反应 —— 「按了没反应」和「已经到头了」
   *   是两件事,而用户分不出来的话只会以为键位坏了。(按钮那条路上这一句通常轮不到:
   *   走不动的那一侧是 disabled。)
   * @param via 从哪条路发起的(三条路的差别在 {@link JumpVia} 上)。
   *   · `swipe.from` = 扫的是哪块面板:按它取「当前位置」,不按键盘焦点取。⚠️ 横扫不挪焦点 ——
   *     焦点留在输入框里时按焦点取,会把「输入框」当成当前位置压进 forward,下一下前进就落到
   *     输入框上、预览纹丝不动(2026-12-09 真机复现,见 jump-sites.ts 的 currentSiteAt)。
   *     横扫落地**不送焦点**:横扫是"一边打字一边扫一眼上一份文档",用户 2026-12-09 明确要求
   *     别把焦点从输入框里拽走。
   *   · 预览上的两条路(swipe / toolbar)**只走有文件的格**(`goFileStep`)、落地**不切对话**
   *     (landOnSite 的 `keepChat`)—— 用户 2026-12-15 报「在图片上右扫,会触发切换对话 tab」,
   *     随后要求工具条箭头同样处理。键盘 ⌥, / ⌃⌥, 照旧走整个环。
   */
  function jumpStep(
    step: (ring: JumpRing, cur: JumpSite) => { ring: JumpRing; to: JumpSite } | null,
    emptyWord: string,
    via: JumpVia = { kind: 'key' }
  ): void {
    const s = stateRef.current
    const from = via.kind === 'swipe' ? via.from : null
    const cur = from ? currentSiteAt(s.pid, s.activeId, from) : currentSite(s.pid, s.activeId)
    const fileOnly = via.kind !== 'key'
    // 只在**这个项目**那一桶里走(jump-ring.ts 顶上的 ③)。
    const ring = ringOf(jumpRef.current, s.pid)
    const out = fileOnly ? goFileStep(ring, cur, step === goBack ? -1 : 1) : step(ring, cur)
    if (!out) {
      // 回显区(renderer/echo.ts)。原先这里走的是一个指向 setMacroNote 的 ref ——
      // 那是"借宏的状态条用",2026-08-14 扶正成设施之后直接调就行。
      message(emptyWord)
      return
    }
    jumpRef.current = withRing(jumpRef.current, s.pid, out.ring)
    landOnSite(out.to, via.kind !== 'swipe', fileOnly)
    syncJumpEnds()
  }

  /**
   * 摊平「这个项目走过的位置」—— **小菜单(jump-nav.tsx)和 helm 那张大单子共用这一份**。
   * 环里少于两条(只有"此处")时回 null。
   *
   * 共用是刻意的:顺序、下标、每行那句人话各算一遍的话,同一条位置在两张单子上会长得不一样
   * (而"下标"更要命 —— `goTo` 认的就是它,两边差一位就是跳到隔壁那个位置)。
   */
  function jumpLine(): { origin: JumpSite; home: string; line: JumpSite[]; items: JumpCandidate[] } | null {
    const s = stateRef.current
    // ⚠️ `origin` 抓在**开面板之前**,而且整个会话里一直用它当"环的当前位置":follow 会把
    //    界面滚走/换掉文件,但那只是**看**,环一个字节都没动。拿"此刻界面在哪"去算 goTo
    //    会把预览过的位置当成来处压进栈(表现:选完之后 ⌥. 回到一个你只是路过的地方)。
    const origin = currentSite(s.pid, s.activeId)
    // ⚠️ `home` 也抓在开面板之前:这张单子摊的是**这个项目**那一桶(jump-ring.ts 的 ③),
    //    选完之后写回去的必须还是同一桶。用 `stateRef.current.pid` 现读的话,follow 期间
    //    万一项目换了(landOnSite 里那道兜底 switchProject),就会把 A 的环写进 B 的桶。
    const home = s.pid
    const ring = ringOf(jumpRef.current, home)
    const line = ringList(ring, origin)
    const here = currentIndex(ring)
    if (line.length < 2) return null
    const items: JumpCandidate[] = line
      .map((site, index) => ({
        index,
        file: site.file,
        anchor: site.anchor,
        line: site.line,
        region: regionName(site.region),
        delta: index - here,
        title: describeSite(site, regionName)
      }))
      // 最近的在最上(同浏览器长按后退那个下拉)。**下标不跟着反** —— 它是摊平列表里的
      // 位置,goTo 认的就是那个。
      .reverse()
    return { origin, home, line, items }
  }

  /**
   * 摊平列表里第 `index` 条 —— 真的跳过去(= 连按 N 次 ⌥,)。小菜单点一行、helm 里按回车
   * **都是这一个函数**:写回环、落地、同步两头,三件事漏一件就是两条路行为不一样。
   *
   * @param home / @param origin 抓快照那一刻的项目桶和环上位置(理由见 `jumpLine`)。
   */
  function jumpTake(home: string, origin: JumpSite, index: number): void {
    const out = goTo(ringOf(jumpRef.current, home), origin, index)
    if (!out) return // 点的就是当前那条 —— 没别的可做(helm 那条路上 follow 已经把它摆回来了)
    jumpRef.current = withRing(jumpRef.current, home, out.ring)
    landOnSite(out.to, true)
    syncJumpEnds()
  }

  /**
   * 「走过的位置」那张**大单子** —— emacs 的 `helm-mark-ring`。入口是 md 预览工具条上那三颗
   * 按钮的右键、以及 ⌥M j l。(**左键点钟**出的是贴着它的小菜单,走 `jumpLine` 那条,
   * 见 jump-nav.tsx 头注里两张单子的分工。)
   *
   * 为什么值得有:`⌥,` **每按一格都真的落地**(openFile 走一趟 IPC 再渲染一整份 markdown、
   * 抢一次焦点、动一次面板),而环里混着 chat/git/tasks 的区域跳转 —— 想退回三份文档之前
   * 那一处,中间那几个位置会被真的跳一遍。这张单子配上 follow(只摆出来、不抢焦点)之后,
   * 只有你真正选中的那一条会落地。
   */
  function openJumpRing(): void {
    const snap = jumpLine()
    // 只有"此处"一条 ⇒ 这张单子唯一能带你去的地方就是你已经在的地方(同 MdToc 少于两个
    // 标题就不出现那条)。说一句而不是弹一张空单子。
    if (!snap) {
      message('这个项目里还没走过别的位置 —— 打开一份文档、点一条文档里的链接,这儿就有东西了')
      return
    }
    const { origin, home, line, items } = snap
    void openHelm({
      name: '走过的位置',
      placeholder: '文件名 / 区域 —— 上下走是看一眼,回车才真的跳',
      sources: [
        jumpSource(items, {
          // follow:摆出来但**不抢焦点**。抢了的话焦点离开 helm 的输入框,上下键当场按不动
          //(整段在 restoreSite 的 @param opts.focus)。
          preview: (c) => landOnSite(line[c.index], false),
          go: (c) => jumpTake(home, origin, c.index)
        })
      ],
      // ⚠️ 取消 = **回到原处**。follow 已经把界面滚走了,不摆回去的话"打开看了一眼,发现
      //    算了还是刚才那条"的代价是丢掉原来的位置 —— kill-ring.ts 里 pickFromRing 上那条
      //    纪律("此时把文字改掉是最坏的结果")在这儿逐字成立。
      onCancel: () => landOnSite(origin, false)
    })
  }
  /**
   * ⌥. 拿回来不止一条定义时那张单子。
   *
   * ⚠️ 推环(`noteJumpRef`)**已经在 `gotoDefinition` 里做过了**,这儿不能再推一次 ——
   *    再推一格的后果是 ⌥, 要按两下才回得去,而第一下看起来像"没反应"。
   *
   * ⚠️ `onCancel` 要把界面摆回原处:follow 已经把人滚到候选那儿了,"看了一眼算了"
   *    不该留下一个被滚走的编辑器(同「走过的位置」那张单子上那条纪律)。
   */
  function openDefinitionPicker(locs: readonly LspLocation[], projectId: string): void {
    const origin = currentSite(projectId, stateRef.current.activeId)
    void openHelm({
      name: '跳到定义',
      placeholder: '文件名 —— 上下走是看一眼,回车才真的跳',
      sources: [
        definitionSource(
          locs.map((l) => ({ file: l.path, line: l.line, column: l.column, serverId: l.serverId })),
          {
            // follow 不抢焦点,理由同「走过的位置」:抢了 helm 的输入框就按不动上下键了。
            preview: (c) => openInEditor(c.file, c.line, undefined, projectId, undefined, true),
            go: (c) => openInEditor(c.file, c.line, undefined, projectId)
          }
        )
      ],
      onCancel: () => landOnSite(origin, false)
    })
  }

  /**
   * ⌥⇧/ 拿回来的那张「谁用到了它」的单子。
   *
   * ⚠️ 推环同 `openDefinitionPicker`:`findReferences` 里已经推过了,这儿再推一格会让
   *    ⌥, 要按两下才回得去,而第一下看起来像"没反应"。
   *
   * ⚠️ 落点用 `openInEditor` 而不是就地挪光标 —— 引用散在**别的文件**里是常态,
   *    这跟下面那张符号单子(一定在当前文件里)是相反的情形。
   */
  function openReferencePicker(refs: readonly LspReference[], projectId: string): void {
    const origin = currentSite(projectId, stateRef.current.activeId)
    void openHelm({
      name: '用到它的地方',
      placeholder: '代码内容或路径 —— 上下走是看一眼,回车才真的跳',
      sources: [
        referenceSource(
          refs.map((r) => ({
            file: r.path,
            line: r.line,
            column: r.column,
            serverId: r.serverId,
            ...(r.preview ? { preview: r.preview } : {})
          })),
          {
            preview: (c) => openInEditor(c.file, c.line, undefined, projectId, undefined, true),
            go: (c) => openInEditor(c.file, c.line, undefined, projectId)
          }
        )
      ],
      onCancel: () => landOnSite(origin, false)
    })
  }

  /**
   * ⌥M j s 拿回来的那张符号单子(emacs 的 imenu)。
   *
   * ⚠️ 落点是 `reveal`(就地挪光标),**不是** `openInEditor` —— 符号全在当前这份文件里,
   *    而重开当前文件会静默吞掉没保存的改动(editor/code-nav.ts 的 `CodeNavSite.reveal`
   *    注释里有 2026-10-21 的实测记录)。`reveal` 由 `gotoSymbol` 递进来,App 不需要
   *    知道此刻是哪块编辑器。
   */
  function openSymbolPicker(
    symbols: readonly LspSymbol[],
    reveal: (line: number, column: number, opts?: { focus?: boolean }) => void,
    projectId: string
  ): void {
    const origin = currentSite(projectId, stateRef.current.activeId)
    void openHelm({
      name: '这份文件里的符号',
      placeholder: '符号名 —— 上下走是看一眼,回车才真的跳',
      sources: [
        symbolSource(
          symbols.map((s) => ({
            name: s.name,
            kind: s.kind,
            line: s.line,
            column: s.column,
            serverId: s.serverId,
            depth: s.depth,
            ...(s.container ? { container: s.container } : {})
          })),
          {
            // ⚠️ 预览那一趟**不抢焦点**(`followAuto` 在单子一弹出来就会走这儿)。抢了的话
            //    焦点当场落到 Monaco 上,后面的 ↑↓ 和回车全打进代码里 —— 单子看着开着
            //    却不听键盘。2026-10-21 e2e 实测过,整段在 `CodeNavSite.reveal` 的注释里。
            //    回车真跳那一趟(`go`)才抢 —— 那时单子已经关了,人要的就是接着敲代码。
            preview: (c) => reveal(c.line, c.column, { focus: false }),
            go: (c) => reveal(c.line, c.column)
          }
        )
      ],
      onCancel: () => landOnSite(origin, false)
    })
  }

  /**
   * ⌥⇧R 落盘**之前**那张「这一刀会改这些地方」的单子。
   *
   * ⚠️ 回的是「他答应了没有」,靠的是 `openHelm` 那条 Promise 回来的布尔(true = 跑了动作)。
   *    **别在这里立闭包旗子让动作去翻** —— 那是 2026-10-22 查出来的那条静默 bug:旗子被
   *    读到的时机早于被翻的时机(微任务 FIFO),回车恒等于 esc,一刀都不下还不报错。
   *
   * ⚠️ 这里**不推跳转环**。另外三张单子推是因为它们会把人带走;这张单子按回车之后人
   *    留在原地(改的是他眼前这个符号),推一格进去等于往环里塞一个他没离开过的位置。
   */
  function openRenamePreview(
    edits: readonly LspTextEdit[],
    info: {
      by: string | null
      newName: string
      isOpen: (path: string) => boolean
      preview: (path: string, line: number, column: number) => void
    }
  ): Promise<boolean> {
    const origin = currentSite(pid, stateRef.current.activeId)
    return openHelm({
      name: '改名预览',
      ask: true,
      placeholder: `改成「${info.newName}」—— 回车全改,esc 算了${info.by ? `(${info.by} 给的清单)` : ''}`,
      sources: [
        renameEditSource(
          edits.map((e) => ({
            file: e.path,
            line: e.startLine,
            column: e.startColumn,
            newText: e.newText,
            open: info.isOpen(e.path)
          })),
          { preview: (c) => info.preview(c.file, c.line, c.column) }
        )
      ],
      // 取消 = 回到原处。上下走看过几条之后界面已经滚走了,而"看了一眼算了"不该留下
      // 一个被滚走的编辑器(同「走过的位置」那张单子上那条纪律)。
      onCancel: () => landOnSite(origin, false)
    })
  }

  /** ⌥M j l 那条路的落点。只挂一次的那个快捷键 effect 够不着最新一版 —— 同 openMiniRef / openAgRef。 */
  const openJumpRingRef = useRef<() => void>(() => {})
  openJumpRingRef.current = openJumpRing

  /**
   * md 预览工具条上那两颗箭头要的一整包(见 jump-nav.tsx)。两块面板 —— 「代码」tab 里的
   * EditorPane 和右侧标签条上的 FilePreviewPane —— 拿的是**同一份**:环是全局一份的
   * (这是当初定下的粒度),两处工具条上的 ←→ 走的自然也是同一个环。
   */
  const jumpNavLive: Omit<JumpNavProps, 'ends'> = {
    back: () => jumpStep(goBack, JUMP_EMPTY.fileBack, { kind: 'toolbar' }),
    forward: () => jumpStep(goForward, JUMP_EMPTY.fileForward, { kind: 'toolbar' }),
    list: openJumpRing,
    // 点钟那一下:**当场**摊一份快照给那张小菜单。`go` 闭包着这一刻的 origin/home ——
    // 那两条纪律的理由在 jumpLine 头上,而"开菜单"正是抓它们的那个时刻。
    menu: () => {
      const snap = jumpLine()
      if (!snap) return null
      return { items: snap.items, go: (c) => jumpTake(snap.home, snap.origin, c.index) }
    }
  }
  const jumpNavLiveRef = useRef(jumpNavLive)
  jumpNavLiveRef.current = jumpNavLive
  // 身份只随 `ends` 换(那是唯一要画进按钮的东西);四个动作走 ref-sink 转发到这一次渲染的
  // 闭包 —— EditorPane 是 memo 的(optimization-review P2),每次渲染新造一个对象会把它击穿。
  // 四个动作都是**点下去那一刻**才读状态(stateRef / jumpRef),转发到最新一版和原先内联
  // 拿到的是同一份闭包,语义不变。
  const jumpNav = useMemo<JumpNavProps>(
    () => ({
      ends: jumpEnds,
      back: () => jumpNavLiveRef.current.back(),
      forward: () => jumpNavLiveRef.current.forward(),
      list: () => jumpNavLiveRef.current.list(),
      menu: () => jumpNavLiveRef.current.menu(),
      noteFrom: (from) => noteJumpAtRef.current(from)
    }),
    [jumpEnds]
  )

  /** The (stable, lazily created) bridge refs for one project's pane. */
  function editorRefsFor(id: string): { cmd: EditorCmdRef; pending: PendingOpenRef } {
    let cmd = editorCmdRefs.current.get(id)
    if (!cmd) {
      cmd = { current: null }
      editorCmdRefs.current.set(id, cmd)
    }
    let pending = pendingEditorOpenRefs.current.get(id)
    if (!pending) {
      pending = { current: null }
      pendingEditorOpenRefs.current.set(id, pending)
    }
    return { cmd, pending }
  }

  // Daily workspace (日常工作台): neutral empty-state copy + files-first right pane.
  const isGeneral = projectList.projects.find((p) => p.id === pid)?.kind === 'general'
  const visibleTabs = tabs.filter((t) => t.projectId === pid)
  /** 一个项目的右面板此刻选中的是标签条上的哪一枚 —— `CODE_ID` / 某个常驻 tab 的 id /
   *  `null`(交给这条会话自己的 `activeRightId`)。归一、老值兼容和"没选过落哪一档"都在
   *  `normalizeRightSel`(project-strip.ts)。
   *
   *  ⓘ 默认档为什么是「代码」而不是「预览」(2026-08-04):这台机器上的项目多半是后端 /
   *    CLI / 库,**压根没有网页**,而一块空预览读起来像"坏了",代码永远有内容。预览没被
   *    降级 —— I 组之后它连"常驻一个空标签"都不做了:跑一条带端口的命令、探到监听地址才
   *    现开一个标签并切过去(见 `openRunUrl`)。 */
  function rightSelOf(id: string): string | null {
    return normalizeRightSel(rightSel[id])
  }
  const codeActive = rightSelOf(pid) === CODE_ID
  /** 「记忆」那一档占着屏幕吗。和 `codeActive` 天然互斥 —— 它们读的是同一格 `rightSel`。 */
  const notesActive = rightSelOf(pid) === NOTES_ID
  // ── 当前项目绑的那台 harness 能给什么 ────────────────────────────────────────
  //
  // 会话里那些控件(回退/分叉/思考…)走 HarnessCapsContext(每条时间线各取各的),但**面板**
  // 是窗口级的 —— 底部终端、项目工具条、右侧预览说的都是"当前项目"这一件事,所以这儿单独算
  // 一份。取不回来 / 没绑 ⇒ capsForProject 回落全绿 = 今天的行为,一个字都不多。
  const activeCaps = capsForProject(pid, projectList.projects, harnessCaps)
  // 当前项目的代码在**别的机器**上吗。判据刻意是节点的 `location`,不是某一位 caps ——
  // 见 `openLink` 里那道闸:它要问的是"这条 localhost 指的是谁的 localhost",而那和"预览这个
  // 功能开不开"是两件事(§3.5 之后 `caps.preview` 在远程项目上也是 true 了)。
  const activeHarnessId = harnessIdForProject(pid, projectList.projects)
  const activeHarness = harnesses.find((h) => h.id === activeHarnessId)
  const activeEngineRemote = activeHarness?.location === 'remote'
  const activeRuntime = activeHarness?.runtime ?? 'claude-code'
  /** 界面上怎么称呼当前项目的引擎(Claude Code / Codex …)。 */
  const activeEngineLabel = engineLabel(activeRuntime)
  /** 用量明细看哪一份日志。没有明细的引擎先落在第一份上(那时用量条本来就不画)。 */
  const activeUsageSource: UsageSource = isUsageSource(activeRuntime) ? activeRuntime : USAGE_SOURCE_IDS[0]!
  /**
   * 用量条画谁的数。`claude` = Claude 账号的窗口;`engine` = 引擎自己报的;`none` = 这个引擎报不了,不画
   * (画别家的数会被当成它的额度);`pending` = 项目清单 / 节点清单 / 能力表还没到手,只占位。
   * ⚠️ 不能只看 activeCaps:它在到手之前回落成 Claude 那份全绿的,照着画就是「Codex 用量」底下挂 Claude 的数。
   */
  const usageFrom: 'claude' | 'engine' | 'none' | 'pending' =
    projectList.projects.length === 0 || (!activeHarness && activeHarnessId !== LOCAL_CLAUDE_HARNESS_ID)
      ? 'pending'
      : activeRuntime === 'claude-code'
        ? activeCaps.usage ? 'claude' : 'none'
        : !harnessCaps[activeHarnessId]
          ? 'pending'
          : activeCaps.engineUsage ? 'engine' : 'none'
  /**
   * 要不要问 Claude 账号的额度:当前项目用得上,或者这个人确实有 Claude 订阅(切回去时数是新的)。
   * 只用别的引擎的人两样都不占,后台就不必每 45 秒起一次 Claude 去问。
   */
  const claudeUsageWanted = usageFrom === 'claude' || usage?.available === true
  // FilePreviewPane 的 trySwitchAway 命令式出口(2026-09-30,「预览页可编辑」阶段 3)——这块
  // 面板全局至多同时挂一份(下面渲染处 `activeRight?.kind === 'file'` 才画),本尊住这两个 ref:
  // `filePreviewGuardRef` 是那份 handle 本身(赋值方式见 monaco-views.tsx 的 guardRef 注释),
  // `filePreviewGuardRidRef` 记着它现在对应哪一枚 rid——写在下面 `activeRight` 算出来那一刻
  // (同 `selectRightTabByIndexRef.current = ...` 那组"渲染时直接钉 ref"的写法,不用另起 effect)。
  // 两个只读查询口喂给 useRightPane():closeRightTab 用 rid 精确匹配的
  // `getFilePreviewGuard`,selectRightTab 这类"换掉的是当前挂着那份、和目标 rid 无关"的
  // 操作用不带 rid 的 `getMountedFilePreviewGuard`——写法与理由全在 useRightPane.ts 的
  // `UseRightPaneDeps` 那段注释上,这里不重复。
  const filePreviewGuardRef = useRef<FilePreviewGuard | null>(null)
  const filePreviewGuardRidRef = useRef<string | null>(null)
  const getFilePreviewGuard = (rid: string): { trySwitchAway: () => Promise<boolean> } | null =>
    rid === filePreviewGuardRidRef.current ? filePreviewGuardRef.current : null
  const getMountedFilePreviewGuard = (): { trySwitchAway: () => Promise<boolean> } | null =>
    filePreviewGuardRidRef.current ? filePreviewGuardRef.current : null
  // 右侧面板 · 预览这一簇(P3-1 第 5 簇,见 useRightPane.ts 顶部注释)——rightSel/
  // selectRightSurface/yieldRightPane/setPreviewOpen/pushNotice/sendTurn/toProjectRel/
  // activeEngineRemote 都已在上面就位,才轮到这个 hook 调用。sendTurn/yieldRightPane/
  // selectRightSurface/toProjectRel 是下面才**textual 定义**的 function 声明,但 JS 里函数声明
  // 整个提升到 App() 顶部,这里引用它们没问题(真正调用发生在更晚的用户交互时)。
  const {
    previewNote,
    manualUrl,
    setManualUrl,
    previewErrors,
    fixAttemptsRef,
    clearPreviewError,
    fixPreviewError,
    handleLoadLatest,
    handleLoadHtml,
    reloadActiveSite,
    openManualUrl,
    openLink,
    openRunUrl,
    autoPreviewHtml,
    openHtmlMention,
    decidePlan,
    openPlanDoc,
    selectRightTab,
    addSiteTab,
    closeRightTab,
    reopenRightTab,
    selectPinnedRightTab,
    closePinnedRightTab,
    reorderRightTabs,
    openFileAsTab,
    openPluginTab
  } = useRightPane(pid, tabs, activeId, patchTab, {
    rightSel,
    rightSelOf,
    selectRightSurface,
    yieldRightPane,
    setPreviewOpen,
    pushNotice,
    sendTurn,
    toProjectRel,
    activeEngineRemote,
    // ⚠️ 包一层箭头而不是直接把 `noteJumpRef.current` 交出去:那个 ref 每次渲染都被重新
    //    赋值(它要读最新的 stateRef),直接传值等于把首帧那一版焊进这个 hook 的 deps。
    noteJump: () => noteJumpRef.current(),
    // 同上包一层(`noteFileOpenedRef` 也是每次渲染重新赋值,而且它是下面才声明的 const)。
    noteFileOpened: (projectId, path) => noteFileOpenedRef.current(projectId, path),
    pinnedTabs,
    setPinnedTabs,
    setPanelClosed,
    getFilePreviewGuard,
    getMountedFilePreviewGuard
  })
  const panelViews = usePluginPanels({
    ready: closedPanels !== null,
    openProjectIds,
    pinnedTabs,
    setPinnedTabs,
    closed: closedPanels ?? NO_CLOSED_PANELS,
    rightSelOf,
    selectRightSurface
  })
  // 回退 / 分叉这一簇(P3-1 第 6/6 簇,见 useRewind.ts 顶部注释)——resumeSessionInNewTab/
  // idCounter 借自上面的 useTabs(),sendTurn 是下面才 textual 定义的 function 声明(同
  // useRightPane() 那条注释,提升到 App() 顶部没问题),setInput/inputRef 是 composer 簇的
  // 写入口 + 焦点 ref,inputRef 在上面已经声明过。
  const {
    editing,
    setEditing,
    restoreCheckpoint,
    previewRewind,
    forkFromHere,
    forkAndRewind,
    startEdit,
    resendEdited
  } = useRewind(pid, tabs, activeId, patchTab, idCounter, {
    resumeSessionInNewTab,
    sendTurn,
    setInput,
    inputRef
  })
  // 每个项目标签除名字外要显示的东西。判据、签名和它们为什么必须读同一份事实,都在
  // project-signals.ts 里(2026-09-29 从这儿拆出去 —— 在 App.tsx 里它们测不到)。
  const tabSignalsSig = tabSignalsSignature(tabs)
  const projectSignals = useMemo<Record<string, ProjectSignals>>(
    () => projectSignalsOf(projectList.projects.map((p) => p.id), tabs),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tabSignalsSig 是 tabs 的轻量投影,内容不变就不重建
    [projectList.projects, tabSignalsSig]
  )

  // 每个常驻标签的 `<ChatTimeline>`/`<TurnHud>` 都要查一次"这个标签所属项目的绝对根目录",
  // 原来是 `projectList.projects.find(...)` 现查——项目数一般不大所以单次不贵,但常驻标签
  // 数最多到 6(RESIDENT_TAB_CAP),乘起来就是每次 App 重渲染都做 6 次线性查找。建一份
  // id→dir 的表,查找降到 O(1)。
  const projectDirById = useMemo(
    () => new Map(projectList.projects.map((p) => [p.id, p.dir])),
    [projectList.projects]
  )

  // ⚠️ 这里原先有一个 effect:遍历 `devByProject`,谁的状态变成 running 就把那个项目的右侧
  //    面板自动切到预览。**I4 把它删了** —— 不是取消这个行为,是换了触发点:现在探到端口的
  //    那一刻本来就要**新开**一个预览标签,切档跟着那一次开标签走(见 `openRunUrl`),
  //    "开了标签却没切过去"这种半拉状态从形状上就不存在了。两条边界原样保留在那边:
  //    `rightSel[p] === undefined` 才切(跟用户抢是打架)、只切它自己那个项目。
  //    另:`devWasRunningRef` 那个边沿判定当年变异验证证明是纯死代码,别再想起它。

  const activeTab =
    visibleTabs.find((t) => t.id === activeId) ?? visibleTabs[0] ?? tabs.find((t) => t.id === activeId) ?? tabs[0]
  itemsRef.current = activeTab?.items ?? []

  // 焦点接力的渲染期那一半(见 carryFocusRef)。认 `activeTab` 不认 `activeId`:Composer 的 `active`
  // 看的是前者,切项目时它先换、activeId 晚一拍才纠正 —— 认 activeId 会错过该接的那次,晚到的那次
  // 又没人消费,一直欠到下次切换,把光标从别处抢过来。
  const prevActiveTabRef = useRef(activeTab?.id)
  if (prevActiveTabRef.current !== activeTab?.id) {
    prevActiveTabRef.current = activeTab?.id
    const el = document.activeElement
    // 只置 true,不清零 —— 理由见 carryFocusRef 的注释最后一段。
    // 项目标签也算:点完焦点停在那颗按钮上,不接走的话,再用键盘切走时旧标签上会亮着一圈焦点环,
    // 这时按空格 / 回车还会切回去。
    if (el instanceof HTMLElement && el.matches('.chat__input, .ptabs__pick, .ptabs__tab--daily'))
      carryFocusRef.current = true
  }

  // Keep-mount (chat-switch perf): a tab switch used to UNMOUNT the outgoing tab's whole
  // timeline and MOUNT the incoming tab's from scratch — N synchronous ReactMarkdown compiles
  // + per-turn observers all in one commit, i.e. the freeze when switching into a long
  // conversation. Instead we keep the most-recently-active tabs mounted (hidden via
  // display:none), so switching back is just a CSS toggle: no remount, no re-parse, no
  // observer churn. The set is capped (RESIDENT_TAB_CAP) so memory stays bounded — an evicted
  // tab unmounts and only pays the mount cost again on its next visit. The active tab is
  // always resident. See ChatTimeline (memoized per tab) below.
  const [residentIds, setResidentIds] = useState<string[]>([])
  const residentKeep = new Set(residentIds)
  if (activeTab) residentKeep.add(activeTab.id)
  const residentTabs = visibleTabs.filter((t) => residentKeep.has(t.id))

  // History sidebar (width persisted; session list reloaded on open and when the active tab
  // gains a session id). 开合归 usePanels —— 见上面的 panels。
  const {
    historyWidth,
    resizeHistory,
    sessions,
    allSessions,
    sessionsError,
    sessionsPartial,
    allTags,
    tagFilter,
    setTagFilter,
    loadSessions,
    historyDone,
    loadMore,
    renameSession,
    retagSession,
    deleteSession,
    onHistorySashDown
  } = useHistory(activeTab?.sessionId, pid, historyOpen)

  // Keep open tabs' titles consistent with「会话历史」: once a conversation has a REAL title
  // (the CLI's AI-generated summary, or a user rename in the sidebar), adopt it so the tab
  // reads exactly like the history entry. The live `title` event (session-title-poll.ts) already covers a
  // running session; this catches the cases it misses — a tab restored on restart (session
  // isn't live, so no event fires) and a title that landed after the poll gave up — and also
  // propagates a sidebar rename onto the open tab. Only real titles are adopted, so a tab's
  // short first-message placeholder isn't replaced by the longer first-prompt fallback.
  useEffect(() => {
    const titleById = new Map(allSessions.filter((s) => s.realTitle).map((s) => [s.id, s.title]))
    setTabs((prev) => {
      let changed = false
      const next = prev.map((t) => {
        const title = t.sessionId ? titleById.get(t.sessionId) : undefined
        if (title && title !== t.title) {
          changed = true
          return { ...t, title }
        }
        return t
      })
      return changed ? next : prev
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allSessions])

  // Make the history sidebar read the SAME title as the open tab. The CLI's AI「智能标题」
  // reaches a running tab via the live `title` event, but `listSessions` (which feeds the
  // sidebar) can lag a beat behind — so a just-run session shows its智能标题 on the tab while
  // the sidebar still shows the raw first message. For any session WITHOUT a real title yet,
  // borrow the open tab's title so the two stay consistent (以 tab 为准). Sessions that already
  // have a real title (AI summary / user rename) are authoritative and flow the other way via
  // the reconcile effect above, so they're left untouched.
  // 轻量签名:只取下面用得到的那两个字段(sessionId + title)。流式期间 `tabs` 整个数组的
  // 引用每 16ms 变一次,但标题基本不跟着打字变——用这份签名当依赖,`sessions.map()`(对
  // 全部历史会话)就只在真有标题变化时才重跑,不会在纯流式期间以 60Hz 频率空转。
  const tabTitleSig = tabs
    .filter((t) => t.sessionId && t.title)
    .map((t) => `${t.sessionId}:${t.title}`)
    .join('|')
  const sessionsForSidebar = useMemo(() => {
    const tabTitleById = new Map(
      tabs.filter((t) => t.sessionId && t.title).map((t) => [t.sessionId as string, t.title as string])
    )
    return sessions.map((s) => {
      if (s.realTitle) return s
      const tabTitle = tabTitleById.get(s.id)
      return tabTitle && tabTitle !== s.title ? { ...s, title: tabTitle } : s
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tabTitleSig 是 tabs 的轻量投影,内容不变就不重建
  }, [sessions, tabTitleSig])

  /** History-item click: focus an already-open tab for that session, else resume it fresh
   *  (renders the transcript) — avoids spawning duplicate tabs for the same conversation. */
  function openHistorySession(sessionId: string, title: string): void {
    const existing = tabs.find((t) => t.sessionId === sessionId)
    if (existing) {
      setActiveId(existing.id)
      return
    }
    resumeSessionInNewTab(sessionId, title)
  }

  /** Delete a past session: drop it from history, and close any open tab that resumed it
   *  (its transcript is gone, so keeping the tab around would just error on resume). */
  function handleDeleteSession(sessionId: string): void {
    deleteSession(sessionId)
    const open = stateRef.current.tabs.find((t) => t.sessionId === sessionId)
    if (open) closeTab(open.id)
  }

  // 一轮一段的时间线分组。会话导航条(`<TurnHud>`)拿它做两件事:按下标取「横条正指着
  // 的那一轮」的提问和步骤清单,以及判断这条会话**曾经**有没有过步骤清单。
  // ⚠️ 清单从**持久化的 items** 里取,不是 `activeTab.todos` —— 后者只在跑的时候有,
  //    恢复会话时会重置成 [],那样翻回旧轮次就什么都没有了。
  const sections = useMemo(() => groupSections(activeTab?.items ?? []), [activeTab?.items])

  // 语音输入(火山 Seed-ASR):麦克风录音 → VAD 按句切段 → 主进程逐段识别 → 填入输入框。
  // 按钮、状态条、密钥守卫、定稿落字都在 useVoiceControl 里,和秘书抽屉共用同一份。
  const voice = useVoiceControl({
    variant: 'mic',
    setValue: setInput,
    inputRef,
    onNeedSetup: () => setSettingsOpen(true)
  })
  // 单独取出来是为了 Esc effect 的依赖:voice 每次渲染都是新对象,整个挂进 deps 会让它每帧
  // 重新注册监听;这两个成员的身份是稳定的。
  const { phase: voicePhase, cancel: voiceCancel, clearError: voiceClearError } = voice

  // voice 是 App 级单例,error 不跟着会话走 —— 上一个会话录音失败留下的提示,切过去看下一个
  // 会话时还糊在输入框上方(banner 只按 activeTab?.id 挑要不要渲染,state 本身没跟着清)。
  // 切会话就清掉:error 只会在 phase 回到 idle 后才非空,不会打断正在录音/识别的会话。
  useEffect(() => {
    voiceClearError()
  }, [activeTab?.id, voiceClearError])

  // Latest state for handlers registered once (keyboard shortcuts) — incl. current project.
  const stateRef = useRef({ tabs, activeId, pid })
  stateRef.current = { tabs, activeId, pid }
  // 这个渲染层已经为哪些卡叫过系统横幅(UX-1,判据在 prompt-banner.ts)。答掉时摘掉。
  const promptBannersRef = useRef<Set<string>>(new Set())
  // 主进程报的「这扇窗在系统层面是前台」(main/window-active.ts)。初值 false = 还没听到 ——
  // 那时退回只看 document.hasFocus() 的老行为,宁可多叫一次也不压掉该叫的横幅。
  // 「人此刻看不看得见 Selena」= `document.hasFocus() || windowActiveRef.current`:页面有焦点,
  // 或者焦点在子 view(预览 / 秘书)里而窗口仍是前台。两处用(卡的横幅、一轮结束的横幅)。
  const windowActiveRef = useRef(false)
  // S3:把主进程此刻还开着的卡补拉进 tabs(live-prompts.ts)。函数体在下面那个只挂一次的订阅
  // effect 里(要用 setPreviewOpen,和实时那两条订阅同一份落点),由 hydrate 在
  // `setTabs(restored)` 之后调 —— 为什么是那个时机,见 hydrate 里调它那一句。
  const backfillPromptsRef = useRef<(runId?: string) => void>(() => {})

  /**
   * 每个 tab 上次发给主进程(或确认和盘上一致)的那个 items 数组 —— dirtyTabLogs 就地维护,
   * 下面的 hydrate 预填。
   */
  const logSentRef = useRef(new Map<string, Tab['items']>())

  // S2: hydrate persisted tabs / settings on mount. Runs once; if the store
  // has saved tabs, they replace the transient initial tab (each tab carries its chat log,
  // assembled by main from tab-cold/; the SDK session resumes on the next turn).
  useEffect(() => {
    let alive = true
    void Promise.all([
      window.api.store.load(),
      // 手机在**没有窗口**的时候关掉的那些对话。和载入放在同一趟里,而不是各跑各的 ——
      // 两件事都在动同一份 `tabs`,谁先跑完不确定的话,关掉的那条会在下次开机原样回来
      // (而 sidecar 已经取走清空,于是它再也关不掉了)。这儿是**过滤**而不是事后
      // `closeTab`:那条 tab 从来没进过这次的 state,没有预览视图要销毁、也没有活着的
      // 会话要 end(main 在手机按下去那一刻就 end 过了,见 phone-chat 的 closeChat)。
      window.api.agent.adoptClosedTabs().catch(() => [] as string[]),
      // 手机在没有窗口时改的那些档位。**同样放进这一趟**,理由同上:它动的也是这份 `tabs`,
      // 而且存根取走即清 —— 各跑各的话,先跑完就是往一份还没载入的 tabs 上 patch(静默丢掉),
      // 而人在手机上明明改过了。这里是**在 `keep` 上就地合并**,不是事后 patchTab:
      // 那样能保证它和 `setTabs(restored)` 是同一帧,不会先渲染出旧档位再跳一下。
      window.api.agent.adoptTabOptions().catch(() => []),
      // 没有窗口时手机上说了话、换上的会话 id / 生成的标题(`session`/`title` 事件那会儿没人接)。
      // 同一趟、同一个理由:动的也是这份 `tabs`,存根取走即清。
      window.api.agent.adoptTabMeta().catch(() => []),
      // 没有窗口时手机上**新开**的那几段。原来在下面那个订阅 effect 里各跑各的,和 `store.load()`
      // 抢跑:它先回来的话存根落在 hydrate 之前那份临时 tabs 上,随即被 `setTabs(restored)` 整块
      // 盖掉 —— 而 sidecar 已经取走清空,那几段对话在桌面上就此消失。放进这一趟还顺带让上面那份
      // 档位 patch 能盖到它们身上(手机新开、没窗口时改过档位的那段)。
      window.api.agent.adoptTabs().catch(() => [])
    ])
      .then(([state, closedOnPhone, phoneOptions, phoneMeta, phoneStubs]) => {
        if (!alive) return
        const closed = new Set(closedOnPhone)
        const kept = closed.size ? state.tabs.filter((t) => !closed.has(t.id)) : state.tabs
        const keptIds = new Set(kept.map((t) => t.id))
        const stubs = phoneStubs.filter((s) => !closed.has(s.id) && !keptIds.has(s.id))
        // 手机那一侧落下的项目也要出现在标签条上(理由见订阅 effect 里 `adopt` 那段注释)。
        for (const s of stubs) setOpenProjectIds((prev) => withOpenProject(prev, s.projectId))
        // 手机改过档位 / 换过会话 / 生成过标题的那几条:只覆盖**带了的那几个字段**(缺席 = 别动它)。
        const fromPhone = applyPhonePatches(stubs.map(tabFromStub), phoneOptions, phoneMeta)
        if (kept.length === 0 && fromPhone.length > 0) {
          // 存档里一条都没有(全新安装 / 全关了)⇒ 留着那条临时 tab,存根接在后面 ——
          // 只放存根的话,当前项目可能一条 tab 都不剩。
          setTabs((prev) => fillTints([...prev, ...fromPhone.filter((t) => !prev.some((p) => p.id === t.id))]))
        }
        if (kept.length > 0) {
          // fillTints:老存档没有色签、手机存根也没有 —— 读回这一刻按顺序补上,之后就固定(随下一次存盘落下去)。
          const restored = fillTints(applyPhonePatches([...kept.map(tabFromPersisted), ...fromPhone], phoneOptions, phoneMeta))
          // 预填「已发送」表:这些日志刚从盘上读出来,第一次保存不必再发 —— 不填的话重启后第一次
          // 保存(切一下 tab 就会触发)把全部 tab 的日志重发、重写一遍,正是拆分要消掉的那一下。
          // 读回来会变的(有没 done 的工具卡等,见 restoreRewritesLog)不填,第一次保存重写它。
          // 上面两步(applyPhonePatches / fillTints)只换 tab 对象、不换 items,引用还是这一份。
          const onDisk = new Map(kept.map((pt) => [pt.id, pt.log]))
          for (const t of restored) {
            const raw = onDisk.get(t.id)
            if (raw && !restoreRewritesLog(raw)) logSentRef.current.set(t.id, t.items)
          }
          setTabs(restored)
          const active = restored.find((t) => t.id === state.activeTabId) ?? restored[0]
          setActiveId(active.id)
          // Advance the tab-id sequence past any restored `tab-N` so new tabs don't collide.
          const maxN = restored.reduce((m, t) => {
            const n = Number(/^tab-(\d+)$/.exec(t.id)?.[1] ?? 0)
            return Number.isFinite(n) && n > m ? n : m
          }, 0)
          tabSeq.current = Math.max(tabSeq.current, maxN)
          // Advance the item-id counter past every restored item so new items don't collide.
          const maxItemId = restored.reduce((m, t) => t.items.reduce((mm, it) => Math.max(mm, it.id), m), 0)
          idCounter.current = Math.max(idCounter.current, maxItemId + 1)
        }
        // 其中从历史里接回来的那几条补出旧记录。**排在上面推进 idCounter 之后** —— 它要发新的条目 id。
        for (const s of stubs) if (s.past) loadTabPast(s.id, s.projectId, s.past)
        setHomepage(state.homepage ?? '')
        setIconTheme(state.iconTheme ?? '')
        setTheme(state.theme ?? 'auto')
        setPreviewTheme(state.previewTheme ?? 'auto')
        setMdPreviewTheme(state.mdPreviewTheme ?? 'skin')
        // 白名单校验在 main 的 loadState 里做过(脏值已经回落到默认),这儿只补"字段不存在"。
        setSkinId(state.skinId ?? DEFAULT_SKIN_ID)
        setBackgroundImageId(state.backgroundImageId ?? '')
        setBackgroundTransparency(
          typeof state.backgroundTransparency === 'number' ? state.backgroundTransparency : 50
        )
        setNotices(state.notifications ?? [])
        setKeybindings(state.keybindings ?? {})
        setPresetTags(state.presetTags ?? [])
        setTaskAutoTag(state.taskAutoTag !== false)
        setAllowLocationWeather(state.allowLocationWeather !== false)
        setWeatherCity(state.weatherCity ?? null)
        setDefaultProjectDir(state.defaultProjectDir ?? null)
        // 逐键补齐 —— 老存档里没有 vine 那一份(见 normalizeHanger)
        setButlerHanger(normalizeHanger(state.butlerHanger))
        setShowTabNumbers(state.showTabNumbers === true)
        // 白名单校验在 main 的 loadState 里做过(脏值已经回落到默认),这儿只补"字段不存在"。
        setTabStyle(state.tabStyle ?? DEFAULT_TAB_STYLE)
        setMotion(state.motion ?? DEFAULT_MOTION)
        // 缺字段 = 老存档 → 关。只有显式 true 才算开(同 main 的 coerce)。
        setAmbientDeco(state.ambientDeco === true)
        setLeaderKeys(state.leaderKeys ?? {})
        // 缺字段 = 老存档 → 走默认(开)。只有显式的 false 才算关。
        setLeaderEnabled(state.leaderEnabled !== false)
        // M-x 的命令历史。**过一道 coerce** —— 存档里可能留着早就删掉的命令 id(改过版本
        // 之后),留着它们会让面板排序里出现幽灵条目。
        setRecentCommands(coerceRecentCommands(state.recentCommands, isCommandId))
        // `/` 的历史只做形状检查 —— 拿不出"已知命令表"来筛(那是引擎的事,不是本仓的)。
        // 留一条早就删掉的命令是无害的:它匹配不上任何候选,不会出现在菜单里。
        setRecentSlash(coerceRecentSlash(state.recentSlash))
        setSlashCounts(coerceSlashCounts(state.slashUseCount))
        // 最近碰过的文件同理:存档里可能留着删掉的路径、甚至绝对路径(见 coerceRecentFiles)。
        // 不在这儿 stat 一遍 —— 那是一堆 IPC,过期的路径由排序时那道"全量索引过滤"挡掉。
        setRecentFiles(coerceRecentFiles(state.recentFiles))
        setBookmarks(coerceBookmarks(state.bookmarks))
        setClosedPanels(coerceClosedPanels(state.closedPanels))
        // 宏同理过一道 coerce:一步不认识就整条丢掉(见 coerceMacros 上那段)。
        setMacros(coerceMacros(state.macros))
        // minibuffer 的历史环。灌进**模块级**那份(它才是真相),App 里那个 state 会由
        // onMinibufferHistory 顺带同步 —— 两处各灌一遍就是两处各错一次的机会。
        loadMinibufferHistory(coerceHistories(state.minibufferHistory))
      })
      .catch(() => {})
      .finally(() => {
        hydratedRef.current = true
        // 放补齐那批落地(载入失败也放:落到当时那份 tabs 上,总好过实时事件被一直攒着)。
        // ⚠️ 只在 `alive` 时放 —— StrictMode 双跑的第一趟 `alive` 是 false,它没有 setTabs,
        //    在它这儿放就等于又落回了临时 tabs 上。
        if (alive) hydrateDone.current?.resolve()
        // 载入失败也算读完了,不然插件面板的标签一个都不出来。
        if (alive) setClosedPanels((prev) => prev ?? {})
        // S3:补拉主进程此刻还开着的卡(权限 / 澄清 / 方案)。卡只在弹出那一下广播一次、不落盘,
        // 重开窗口 / 重载之后这块屏上一张都没有,而 Dock 照着主进程 pending 表数「在等你」。
        // ⚠️ 时机必须在 `setTabs(restored)` **之后**(放在 finally 里:载入失败也照样补,落到
        //    当时那份 tabs 上):
        //    · 早了(和 store.load 并发、或在订阅 effect 挂载时就拉),卡会落在 hydrate 之前那份临时
        //      tabs 上,随后 setTabs(restored) 整块覆盖 —— 白拉。
        //    · invoke 在 setTabs(restored) 排进队列之后才发出:主进程回包之前登记的卡都在回包里;
        //      之后才 park 的卡,它的广播晚于 setTabs(restored) 到达、落在 restored 上。两边都不漏,
        //      重叠的那部分由 live-prompts.ts 按 requestId 去重。
        if (alive) backfillPromptsRef.current()
        // 全放行开关同理:状态只在主进程内存里,渲染层不落盘,重载 / 重开窗口之后要补一次全量。
        // 时机理由同上(落在 restored 上);之后的变化靠 `session-allow-all` 事件。
        if (alive)
          void window.api.agent
            .allowAllList()
            .then((ids) => {
              if (ids.length === 0) return
              const on = new Set(ids)
              setTabs((prev) => prev.map((t) => (on.has(t.id) && !t.allowAll ? { ...t, allowAll: true } : t)))
            })
            .catch((err: unknown) => console.warn('[allow-all] 补拉全放行状态失败,摩托标记可能不对:', err))
        // 撞限后的到点续跑同理:真值在主进程(落盘的),重载 / 重开窗口后补一次全量,之后靠 `auto-resume` 事件。
        if (alive)
          void window.api.agent
            .autoResumeList()
            .then((list) => {
              if (list.length === 0) return
              const at = new Map(list.map((x) => [x.tabId, x.at]))
              setTabs((prev) => prev.map((t) => (at.has(t.id) && t.autoResumeAt !== at.get(t.id) ? { ...t, autoResumeAt: at.get(t.id) } : t)))
            })
            .catch((err: unknown) => console.warn('[auto-resume] 补拉到点续跑状态失败,倒计时条可能没画出来:', err))
        // 「在跑」+「后台还有活」两条电平同理:都不落盘、事件流里"不变就不再说",重载之后不问
        // 这一次,正在办事的对话在标签条 / 悬停提示 / 项目条上全是熄的(2026-12-01,三件后台活
        // 十几分钟看不见)。时机理由同上;规则和"为什么不怕顺序"见 live-levels.ts 文件头。
        if (alive)
          void window.api.agent
            .liveLevels()
            .then((levels) => setTabs((prev) => landLiveLevels(prev, levels)))
            .catch((err: unknown) => console.warn('[live-levels] 补拉在跑/后台电平失败,标签上的转圈可能是熄的:', err))
      })
    return () => {
      alive = false
    }
  }, [])

  // S2: persist tabs/settings/chat-log whenever something meaningful changes
  // (after hydration). The trigger signature is LIGHTWEIGHT — metadata + running flag
  // + item count/last-id — so streaming deltas (which grow an existing item's text but
  // don't change count/last-id) don't save each token; the running:true→false flip at
  // turn end captures the final text. The saved payload itself carries the full log.
  // ⚠️ 包 useMemo:这段本身对每个 tab 的**全部**消息做一次 reduce(数图片 id),不包的话
  // 每次 App 重渲染(哪怕和 tabs/持久化毫不相关,比如只是开了个设置弹层)都要把所有标签的
  // 全部聊天记录重新扫一遍——包上之后只有下面这些字段真的变了才重算。
  const persistSig = useMemo(
    () =>
      JSON.stringify({
        activeId,
        homepage,
        iconTheme,
        theme,
        previewTheme,
        mdPreviewTheme,
        skinId,
        backgroundImageId,
        backgroundTransparency,
        notices,
        keybindings,
        presetTags,
        taskAutoTag,
        allowLocationWeather,
        weatherCity,
        defaultProjectDir,
        butlerHanger,
        showTabNumbers,
        tabStyle,
        motion,
        ambientDeco,
        leaderKeys,
        leaderEnabled,
        recentCommands,
        recentSlash,
        slashCounts,
        // 整张表进签名。它至多 80 条 × 两个字段(见 OPENED_MAX/WRITTEN_MAX),而这个
        // memo 只在下面 deps 里某个真变了才重算 —— 比自己拼一个"头条 + 条数"的摘要
        // 省事,也不会漏掉"同一个文件再打开一次(只有 at 变)"那种更新。
        recentFiles,
        bookmarks,
        closedPanels,
        macros,
        minibufHistory,
        tabs: tabs.map((t) => ({
          id: t.id,
          title: t.title,
          model: t.model,
          effort: t.effort,
          fast: t.fast,
          mode: t.mode,
          sessionId: t.sessionId,
          // 账号章(2026-09-10):改绑那一下 items 通常也在变、本来就会存一次,但签名里带上它
          // 才不用去论证"是不是每次都恰好有别的字段跟着变"。
          acctId: t.acctId,
          // 会话级 MCP 覆盖(B19,2026-11-07 补):McpChip 拨开关**只改 t.layer**,别的字段一个不动 ——
          // 不在签名里的话拨完直接 ⌘Q,重启后这段对话的 MCP 开关静默回到旧值。对象很小(几个
          // serverId → bool,外加一副名单),而且只在拨开关时换引用,跟着整份签名序列化就行。
          layer: t.layer,
          // 引擎章(多引擎 P0,2026-12-22):session 事件盖章那一下只改 t.runtime —— 不在签名里就存不下来,
          // 重启后续接会按缺省引擎路由,串到别的引擎的会话历史上。
          runtime: t.runtime,
          // 项目归属看着像"建出来就定了",但 useTabs 会把老存档里没有项目的 tab **原地**收编进
          // 当前项目 —— 只改它的那一下同样存不下来。闸在 persist-sig-tabs.test.ts(落盘的键 ⊆ 这份投影)。
          projectId: t.projectId,
          // 色签:老存档读回时由 fillTints 原地补上,那一下别的字段一个不变 —— 不在签名里就存不下来,
          // 每次启动都重新补一遍(碰巧和上次一样,但"固定"就成了碰巧)。
          tint: t.tint,
          running: t.running,
          n: t.items.length,
          last: t.items[t.items.length - 1]?.id ?? 0,
          // 流式气泡封口(assistant-text / thinking-stop)是**原地替换同一个 id**,不改
          // `n`、不改 `last` —— 这一条专门接住那一下。少了它,一轮回复说完之后如果用户
          // 什么都不再做(不发下一句、直接关窗/退出),这条签名纹丝不动,`store.save`
          // 永远不会再跑一次,于是这条回复的权威全文从未落盘。手机端 `chat.open` 读的是
          // 磁盘上这个 tab 的冷底稿(tab-cold/,见 phone-chat.ts),读到的永远是上一次落盘时的旧内容——
          // 症状是"最近的对话没有显示",而且**退出再进也不会自愈**,因为盘上那份本来就缺。
          streaming: t.items.some((it) => (it.kind === 'assistant' || it.kind === 'thinking') && it.streaming),
          // Count images whose content-id has landed (images.save back-fill). This changes
          // 0→N when the async save resolves, so the persist effect fires and the id reaches
          // disk — without it, the id-back-fill patch alters no other signature field and the
          // conversation restores to a「🖼️ ×N」chip with the thumbnail gone.
          imgIds: t.items.reduce(
            (s, it) =>
              it.kind === 'user' && it.imageData ? s + it.imageData.filter((im) => im.id).length : s,
            0
          )
        }))
      }),
    [
      activeId,
      homepage,
      iconTheme,
      theme,
      previewTheme,
      mdPreviewTheme,
      skinId,
      backgroundImageId,
      backgroundTransparency,
      notices,
      keybindings,
      presetTags,
      taskAutoTag,
      allowLocationWeather,
      weatherCity,
      defaultProjectDir,
      butlerHanger,
      showTabNumbers,
      tabStyle,
      motion,
      ambientDeco,
      leaderKeys,
      leaderEnabled,
      recentCommands,
      recentSlash,
      slashCounts,
      recentFiles,
      bookmarks,
      closedPanels,
      macros,
      minibufHistory,
      tabs
    ]
  )
  useEffect(() => {
    if (!hydratedRef.current) return
    const state: PersistedState = {
      version: STORE_VERSION,
      tabs: tabs.map(toPersistedTab),
      activeTabId: activeId,
      homepage,
      iconTheme,
      theme,
      previewTheme,
      mdPreviewTheme,
      skinId,
      backgroundImageId,
      backgroundTransparency,
      notifications: notices,
      keybindings,
      presetTags,
      taskAutoTag,
      allowLocationWeather,
      weatherCity,
      defaultProjectDir,
      butlerHanger,
      showTabNumbers,
      tabStyle,
      motion,
      ambientDeco,
      leaderKeys,
      leaderEnabled,
      recentCommands: [...recentCommands],
      recentSlash: [...recentSlash],
      slashUseCount: { ...slashCounts },
      // 两张表都是不可变更新(noteInTable 每次给新对象/新数组),所以直接交出去就行 ——
      // 不像下面 minibufHistory 那份外层会被 capRings 就地重建。
      recentFiles,
      bookmarks,
      ...(closedPanels ? { closedPanels } : {}),
      macros,
      // ⚠️ 结构性拷贝:环本身是**不可变**的(pushHistory 每次给新数组),但外面这层
      // 对象会被 capRings 重建 —— 直接把模块里那份交出去等于把内部状态的引用递给 IPC。
      minibufferHistory: Object.fromEntries(Object.entries(minibufHistory).map(([k, v]) => [k, [...v]]))
    }
    // 聊天记录只带 items 换过引用的那几个 tab(见 dirtyTabLogs),和 state **同一条消息** ——
    // 主进程的水位线假设这一刻冷底稿和渲染层一致(fanout.ts 的 noteStateSaved),别拆开发。
    window.api.store.save(state, dirtyTabLogs(tabs, logSentRef.current))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persistSig])

  // When the weather city changes (user pins a city in settings), re-pull today's meta so
  // the new-tab weather line updates immediately. Gated on hydration so it doesn't fire on
  // the initial mount; runs after the persist effect above, so the store.save IPC lands
  // before reloadMeta's today() (and main's loadState prefers the not-yet-flushed pending).
  // A redundant refresh when a pinned city is restored from the store on launch is harmless
  // (today() is cached; enrichMeta is idempotent).
  useEffect(() => {
    if (!hydratedRef.current) return
    reloadChipsMeta()
  }, [weatherCity, reloadChipsMeta])

  // runId → wall-clock of the last thinking-start, so a sub-second thinking block (common
  // in tool loops) still shows「思考中」for a minimum before it seals (anti-flash).
  const thinkStartRef = useRef<Map<string, number>>(new Map())

  useEffect(() => {
    const MIN_THINK_MS = 800
    // ── 事件按帧合并 ────────────────────────────────────────────────────────
    //
    // 每来一个事件就 setTabs 一次的话,流式推送期间 App(4300 行、近百个 useState)会被
    // 重渲染到 ~30 次/秒。实测(e2e/labs/_stream-perf-probe.mjs,dev 形态)**每个 delta 主线程
    // JS 11ms** —— 光一路流式就吃掉三成主线程,而这台机器上常同时开着好几路会话,是要
    // 乘上去的。打字和它抢同一个线程:静止时按键 p95 16ms,流式时 44ms。
    //
    // 判别实验(同一探针,STREAM_MS=4000 vs 12000):气泡里累积的正文从 2.9KB 涨到 8.6KB,
    // 单个 delta 的开销 11.4ms → 11.1ms **纹丝不动**。所以贵的**不是**"按累积长度把
    // markdown 重解析一遍"(我一开始以为是这个 O(n²)),而是与长度无关的那次 App 重渲染。
    // ⇒ 该解耦的是「收到多少事件」和「重渲染多少次」,不是去动 markdown。
    //
    // 事件照单全收进队列,每 FLUSH_MS 最多提交一次:这段窗口内到达的所有事件(含多路会话的)
    // 合成**一次** setTabs。文字仍以 60fps 上屏,看不出区别。
    //
    // ⚠️ 顺序必须原样保留 —— applyEvent 不幂等(理由见下面 catchUp 那段),所以是一条 FIFO
    //    队列按序落(applyBatch),不能按 runId 分桶各自合并。
    // ⚠️ 用定时器而**不是** rAF,两个原因:
    //    ① rAF 的节拍是屏幕刷新率。这台机器 120Hz,而单路流式约 30 个 delta/秒 —— 一帧里
    //       摊不到一个事件,合了个寂寞(实测单路 p95 有改善是因为击键和 delta 撞进同一帧,
    //       但 4 路同时流式时 p95 50.6→49.5,几乎没动)。真正要压的是**每秒提交多少次**,
    //       那就得按"最小间隔"节流,而不是按帧。
    //    ② 窗口被遮住/最小化时 Chromium 把 rAF 压到近乎不跑,而秘书在后台照样推事件,
    //       队列会一直堆着不落地。定时器没有这个问题。
    const queue: AgentEvent[] = []
    let timerId: ReturnType<typeof setTimeout> | undefined
    const flush = (): void => {
      timerId = undefined
      if (queue.length === 0) return
      const batch = queue.splice(0, queue.length)
      setTabs((prev) => applyBatch(prev, batch, idCounter))
    }
    const apply = (e: AgentEvent): void => {
      noteWrittenFileRef.current(e)
      queue.push(e)
      if (!timerId) timerId = setTimeout(flush, FLUSH_MS)
    }
    // 实时那条一律走 `intake.live` —— 补齐(下面那趟 invoke)还没落地时它会先攒着。
    // 为什么必须攒:补齐比实时**旧**,而这里是先订阅实时、再去问补齐(顺序不能反),
    // 于是往返途中到的实时事件按直接 apply 的写法会排在补齐前面 —— 界面上就是"最新那段
    // 先出现,前面的内容长在它后头"。理由和三种双跑的挡法都在 catch-up.ts 里。
    const intake = orderedIntake(apply)
    // runId → 这一轮 AI 写过的**最后一个**网页。只记不开,到 `result` 那一下才加载 ——
    // 为什么不写完就开(change 只挂在 start 事件上,那时文件还没落盘),见 auto-preview.ts。
    // 放在订阅里而不是 ref:两者生死同期,这个窗口的订阅一撤,半路的记录也就不该留着了。
    const pendingHtml = new Map<string, string>()
    // 同样的策略给「新写的文档」用一份:runId → 这一轮**新建**的最后一个 .md/.txt。
    const pendingDoc = new Map<string, string>()
    // 思考 start/delta/stop **一到就**盖上序号(thinkSeq),之后 stop 再怎么被下面那条
    // MIN_THINK_MS 往后拖,reducer 也只封它自己那个节点 —— 不盖的话,拖到下一个请求的
    // start 之后才到的 stop 会把**新**节点封掉(B11,理由见 chat-log.ts 的 thinkStamper)。
    const stampThink = thinkStamper()
    const offEvent = window.api.agent.onEvent((raw: AgentEvent) => {
      const ev = stampThink(raw)
      const html = htmlWriteFrom(ev)
      if (html) pendingHtml.set(ev.runId, html)
      const doc = docWriteFrom(ev)
      if (doc) pendingDoc.set(ev.runId, doc)
      // ⚠️ 只挂在实时订阅上,catchUp 补的历史事件**不走这里** —— 你回到电脑前,不该被
      // 一个几小时前生成的页面把右侧顶掉。
      if (ev.kind === 'result') {
        const target = pendingHtml.get(ev.runId)
        pendingHtml.delete(ev.runId)
        if (target) autoPreviewHtml(ev.runId, target)
        const docTarget = pendingDoc.get(ev.runId)
        pendingDoc.delete(ev.runId)
        // 网页优先:两样都写了的时候,页面才是"做完给你看"的那个,文档多半是配套说明。
        if (docTarget && !target) autoOpenDoc(ev.runId, docTarget)
      }
      // 登录过期(哪段对话撞上的都算,含秘书)—— 把登录窗口弹出来。这条不进 tab 状态
      // (applyEvent 的 default 会原样放过),它是**信号**,人话由同一轮那条中文正文说。
      // `harnessId` 缺席 = 这台 mac 那份凭据;有值 = 那台执行节点里的(见 agent-events.ts 那一格)。
      if (ev.kind === 'auth-required') openLoginForAuth(ev)
      // 那台节点有一轮真打到了 API ⇒ 它的凭据是好的,横幅收起、「忽略」作废。runId 就是 tab id;
      // 找不到 tab(秘书、别的窗口的会话)就不管 —— 秘书只走本机,本来也轮不到 VM 横幅。
      if (isApiAnsweredUsage(ev)) {
        const t = tabsForAuthRef.current.find((x) => x.id === ev.runId)
        if (t) {
          const h = harnessIdForProject(t.projectId, projectsForAuthRef.current)
          if (authLoginTarget(h) === 'engine') dispatchVmAuth({ t: 'succeeded', harnessId: h })
        }
      }
      if (ev.kind === 'thinking-start') thinkStartRef.current.set(ev.runId, Date.now())
      if (ev.kind === 'thinking-stop') {
        const started = thinkStartRef.current.get(ev.runId)
        thinkStartRef.current.delete(ev.runId)
        const wait = started ? MIN_THINK_MS - (Date.now() - started) : 0
        // Hold「思考中」visible the rest of MIN_THINK_MS, then seal. (Later events for the
        // request keep flowing meanwhile — the node just seals a beat later.)
        if (wait > 0) {
          setTimeout(() => intake.live(ev), wait)
          return
        }
      }
      intake.live(ev)
    })
    // 补上这个窗口关着的时候发生的事(手机在用)。**必须排在实时事件之前** ——
    // applyEvent 不幂等,顺序反了就是同一段话画两遍。范围由 main 算(见 catchUpFor),
    // 所以这里不会和实时那批重叠;先后由 `intake` 保证(它把往返途中的实时事件攒住)。
    //
    // ⚠️ `catchUpOnce` 而**不是**直接 `window.api.agent.catchUp()`:这个 effect 会被跑
    //    **两遍以上** —— dev 下 StrictMode 双跑,改一次这个文件 react-refresh 再重挂一遍。
    //    清理函数撤得掉订阅,撤不掉已经飞在路上的 invoke:两趟都会回来,同一批 backlog
    //    `apply` 两遍,界面上就是"同一段对话出现两遍"(设计文档 §4.2)。
    //
    // ⚠️ 早问晚落:问在这儿(挂载就问),落要等 hydrate 的 `setTabs(restored)` —— 理由(两个方向
    //    各有一种丢法,以及「今天靠碰巧不出事」那一段)见 catch-up.ts 的 landBacklog。
    const hydrated = hydrateDone.current?.promise ?? Promise.resolve()
    void landBacklog(catchUpOnce(() => window.api.agent.catchUp()), hydrated, intake, () => ({
      // ⚠️ 断了一段要**说出来**:少几条没人会发现,而"以为看到了全部"最坏。
      kind: 'notice',
      runId: stateRef.current.activeId,
      level: 'warn',
      text: '这台电脑没开着的时候有一小段内容没能补上(手机上聊的那些)。'
    }))

    // 手机新开的对话落地成一条 tab。**只有渲染层能写 `tabs[]`**(store:save 是整块覆写),
    // 所以 main 只记存根:窗口开着走广播,没窗口时攒着、这里认领一次(见 phone-tabs.ts)。
    // 存根可能带着 sessionId(那段在没人看着时跑过,或者是从历史里接回来的),见 chat-log 的 tabFromStub。
    // ⚠️ 只有"这个窗口开着的时候"那条路在这儿。**没窗口那批在 hydrate 里认领**(同下面
    //    `onTabClosed` / `onTabOptions` 的理由:在这儿认会和 `store.load()` 抢跑)。
    const adopt = (stub: NewTabStub): void => {
      setTabs((prev) => (prev.some((t) => t.id === stub.id) ? prev : fillTints([...prev, tabFromStub(stub)])))
      if (stub.past) loadTabPast(stub.id, stub.projectId, stub.past)
      // 手机上那段对话可能挂在一个桌面这边此刻「关着」的历史项目下 —— 只落 tab 不够,项目本身
      // 也得出现在标签条上,不然这条对话在桌面上就是有会话、却翻遍标签条也找不到项目入口。
      // ⚠️ 不在这儿走 reconcileOpen 校验存在性:这个 effect 只挂一次,`adoptTabs()`(冷启动
      // 补认领)可能跑在 `project:list` 落地之前,这时 registry 还是空的,一校验就把刚加的
      // id 滤掉了。这里只管把 id 记下来,真正的存在性校验交给下面那个随 projectList 变化
      // 重跑的 reconcile effect(未知 id 迟早会被它清掉,`openProjects` 的 useMemo 也已经按
      // 「在不在 projectList 里」过滤过一遍,存一个还没验证过的 id 不会让界面多冒出幽灵标签)。
      setOpenProjectIds((prev) => withOpenProject(prev, stub.projectId))
      if (!stub.activate) return
      // 上面那条要等一次渲染才进 stateRef,在那之前切不过去。
      const until = performance.now() + 3000
      const go = (): void => {
        if (stateRef.current.tabs.some((t) => t.id === stub.id)) navRef.current({ kind: 'chat', tabId: stub.id })
        else if (performance.now() < until) setTimeout(go, 16)
      }
      setTimeout(go, 0)
    }
    const offTabCreated = window.api.agent.onTabCreated(adopt)

    // 手机上关掉的那一段(那颗 × 等同这边的关标签页)。**走的就是本地这条 `closeTab`** ——
    // 它还管着预览视图的销毁和"一个项目至少留一条 tab",另写一份 setTabs 会把那两件事漏掉。
    // ⚠️ 只有"这个窗口开着的时候"那条路在这儿。**没窗口那批在下面的 hydrate 里认领** ——
    //    在这儿认的话它和 `store.load()` 抢跑:先跑完就是 `closeTab` 在一份还没载入的
    //    `tabs` 上找不到人(静默失败),而 sidecar 已经取走清空 —— 那条 tab 从此关不掉了。
    const offTabClosed = window.api.agent.onTabClosed((id) => closeTab(id))

    // 手机上改了某段对话的档位(模型/用心程度/编辑模式)。**必须落到 `tabs[]` 里**,不能只让
    // main 改活会话:这三个值是我们每一轮随消息发下去的(见 sendTurn),不改这一份的话你在
    // 电脑上再发一句就把手机上刚调好的档位打回去了 —— 而且屏幕上一点痕迹都没有。
    // ⚠️ 只覆盖**带了的那几个字段**(缺席 = 别动它,同 main 那条规矩)。
    // ⚠️ 没窗口时改的那批**不在这儿认领**,在下面的 hydrate 里 —— 在这儿认会和 `store.load()`
    //    抢跑:先跑完就是在一份还没载入的 `tabs` 上找不到人(静默失败),而存根已经取走清空了
    //    (同 `adoptClosedTabs` 那条注释)。
    const offTabOptions = window.api.agent.onTabOptions((patch) =>
      patchTab(patch.id, (t) => ({
        ...t,
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.mode !== undefined ? { mode: patch.mode } : {})
      }))
    )

    // UX-1:卡在等你、而 Selena 不在前台 → 叫一声系统横幅。三种卡(权限 / 澄清 / 方案)共用这一处;
    // 发不发、发什么全在 prompt-banner.ts 的 `promptBannerFor`,这里只读焦点、调出口。
    // ⚠️ 只看「人看不看得见 Selena」(页面焦点或窗口前台),**不看是不是当前标签**:窗口在前台时别的标签上
    //    那颗等待点看得见(复核更正)。通知静默(e2e 后台模式)和同 key 节流由主进程 systemNotify 管。
    const announcePrompt = (wait: PromptWait): void => {
      const runId = wait.kind === 'ask' ? wait.q.runId : wait.req.runId
      const tab = stateRef.current.tabs.find((t) => t.id === runId)
      const b = promptBannerFor(wait, { focused: document.hasFocus() || windowActiveRef.current, tab, shown: promptBannersRef.current })
      if (!b) return
      promptBannersRef.current.add(b.key)
      window.api.notify.show(b.title, b.body, b.target, b.key)
    }
    // 失焦补叫(2026-11-07 用户拍板):卡弹出来时窗口在前台 → 当时没叫;人随后切走、卡还在等 →
    // 把还开着的卡再过一遍同一个判据。已经叫过的被 shown 挡掉(闸③),所以重复触发没有代价。
    // 两个触发点:主进程推「窗口转后台」(焦点在子 view 里时页面不会再收到 blur,只有这条),
    // 和页面自己的 blur(主进程那条若没来,这是第二道)。后者也会在焦点挪进子 view 时触发,
    // 那时 windowActiveRef 仍是 true,判据照样挡掉,不会误叫。
    // 读的是 stateRef(最新一次渲染的 tabs):补拉回来的老卡也在里面 —— 窗口全关时弹的卡没有哪块屏
    // 叫过,这里正好补上;重载前叫过的那种,主进程同 key 十分钟节流会挡掉,过了十分钟还在等,
    // 再提醒一次是对的。
    const recheckPrompts = (): void => {
      if (document.hasFocus() || windowActiveRef.current) return
      for (const wait of openPromptWaits(stateRef.current.tabs)) announcePrompt(wait)
    }
    const offWindowActive = window.api.notify.onWindowActive((active) => {
      windowActiveRef.current = active
      if (!active) recheckPrompts()
    })
    const onPageBlur = (): void => {
      // blur 事件里 document.hasFocus() 可能还没翻过来,下一拍再判。
      setTimeout(recheckPrompts, 0)
    }
    window.addEventListener('blur', onPageBlur)

    const offPerm = window.api.agent.onPermissionRequest((req) => {
      announcePrompt(req.tool === 'ExitPlanMode' ? { kind: 'plan', req } : { kind: 'perm', req })
      // C6: a Plan-Mode proposal (ExitPlanMode) isn't a scary modal — open it in the
      // preview「方案」tab for review, with Approve/Adjust there.
      // ⚠️ 正文写在**会话**上(`tab.plan`),那个 doc 右标签只是一个视图 —— 关掉标签不该
      //    连方案一起没掉(SDK 还卡在等这一答,没了 UI 就再也答不了,见 PlanDoc 的注释)。
      // ⚠️ 这里**只备标签、不切面板档**(不调 selectRightSurface):右面板默认停在「代码」上,
      //    你正编辑着代码时把它夺走是打架(同 auto-preview 的"备好但不夺")。看不见的那
      //    几种情形由输入框上那条提示条兜底(`planWaiting`),e2e:planreopen 的 PR1 钉住。
      // ⚠️ 落卡走 live-prompts.ts 的 landPerm(按 requestId 幂等):新渲染层 hydrate 完会补拉一次
      //    还开着的卡(S3),同一张卡可能补拉、广播各来一次。方案同 requestId 再来 → 原样放过,
      //    不重置 plan / 右标签(理由见那个文件头)。
      if (req.tool === 'ExitPlanMode') {
        setPreviewOpen(true)
        const conv = stateRef.current.tabs.find((t) => t.id === req.runId)
        const existingDoc = conv?.rightTabs.find((rt) => rt.kind === 'doc')
        // id 在 updater 外面铸:updater 在 dev 下会跑两遍。prev 里已经有「方案」标签时 landPerm 用那个。
        const docId = existingDoc ? existingDoc.id : nextRightId()
        setTabs((prev) => landPerm(prev, req, () => docId))
        return
      }
      setTabs((prev) => landPerm(prev, req, nextRightId))
    })
    // 卡是**投给每一块屏**的(另一个窗口 / 手机也收得到),谁先答谁算。别人答掉之后这块屏
    // 要自己撤掉那张卡 —— 不撤的话你去点,收到的是静默无效,卡永远挂在那儿。
    // 中断一轮时同理(`by: 'aborted'`),那正是以前会留一张僵尸卡的地方。
    //
    // ⚠️ 方案确认(`ExitPlanMode`)不进 `t.perms`(见上面 onPermissionRequest 的分支),正文
    //    单独存在 `t.plan` 上、靠 `plan.decided` 控制「等你确认」的提示条——所以撤卡这条路
    //    必须单独碰一下 `t.plan`,否则在 iOS/另一块屏上批准的方案,这块屏会因为读不到那次
    //    决定而永远停在「等你确认」(2026-10-15 用户实测复现)。`behavior` 缺席(老版本 main /
    //    `by==='aborted'`)时退 'deny'——没有回执就别替用户断言「已经批准了」。
    const offResolved = window.api.agent.onPromptResolved(({ requestId, behavior }) => {
      // UX-1:卡没了 ⇒ 它那张系统横幅也撤掉。这一条是**所有**消失路径在渲染层的汇合处:
      // 主进程每一张卡的每一种结局(这块屏答的、手机/另一扇窗答的、点「停一下」中断的、关标签
      // 掐掉会话的、会话被拆的)都经 park 的 finish 广播这一条,卡自己也没有超时那一档。
      // ⚠️ 关标签**不**在 closeTab 里当场撤:还在办事的标签有几秒宽限(close-grace.ts),那几秒
      //    里撤销回来卡要原样还回去 —— 主进程那头一直在等,横幅也就该一直挂着,直到真掐掉时
      //    这条广播到来。窗口全关、没有渲染层听广播的那种,主进程 finish 里还有一道兜底撤销。
      // 不看 shown 里有没有:横幅可能是重载前 / 另一扇窗叫的,而 dismiss 幂等、找不到就什么都不做。
      const bannerKey = promptBannerKey(requestId)
      promptBannersRef.current.delete(bannerKey)
      window.api.notify.dismiss(bannerKey)
      setTabs((prev) =>
        prev.map((t) => {
          let next = t
          if (t.perms.some((p) => p.requestId === requestId) || t.asks.some((a) => a.requestId === requestId)) {
            next = { ...next, perms: next.perms.filter((p) => p.requestId !== requestId), asks: next.asks.filter((a) => a.requestId !== requestId) }
          }
          if (next.plan && next.plan.requestId === requestId && !next.plan.decided) {
            const decided: 'allow' | 'deny' = behavior === 'allow' ? 'allow' : 'deny'
            next = { ...next, plan: { ...next.plan, decided }, mode: decided === 'allow' ? 'edit' : next.mode }
          }
          return next
        })
      )
      // 同一条轮次被中断(`by:'aborted'`)时,sudo 密码卡也要跟着撤 —— 不撤的话它会变成一张
      // 僵尸卡:底下那条 beginAskpassSession 已经 dispose 了,点「确定」送出去也没人接。
      setSudoAsks((q) => withoutRequest(q, requestId))
    })
    const offQuestion = window.api.agent.onQuestion((q) => {
      announcePrompt({ kind: 'ask', q })
      setTabs((prev) => landAsk(prev, q))
    })
    // S3:补拉主进程此刻还开着的卡,由 hydrate 在 `setTabs(restored)` 之后调(时机的理由在那儿)。
    // 落点和上面两条实时订阅是**同一套**(live-prompts.ts),重复到达只留一份。
    //
    // ⚠️ 补拉回来的卡**不叫横幅**(不走 announcePrompt)。它不是一张刚弹出来的卡,是一张早就在等的
    //    卡被重画到一块新屏上:弹出那一刻已经叫过(或者当时窗口有焦点、刻意没叫),那张横幅一直挂
    //    在通知中心里,直到 park 的 finish 撤掉它。重载 / 重开窗口再叫一遍是噪音 —— 主进程
    //    bannerAllowed 的同 key 十分钟节流挡不住「过了十分钟重载一次又叫一遍」。而且重开窗口多半
    //    是人自己点的,有焦点,promptBannerFor 的闸①本来也会挡掉。
    //    代价说清楚:窗口全关时才弹的卡,没有哪块屏为它叫过横幅。窗口回来时若连手机也没连着,park 的轮询会补投一次
    //    广播 —— 但它看的是「有没有窗口对象」,窗口一建出来就投,多半赶在这块屏挂上订阅之前,丢了;
    //    手机连着的话连这次补投都没有。所以实际上这种卡在新窗口里只靠补拉画出来、不叫 —— 窗口是
    //    人自己点开的,卡就在眼前。
    // ⚠️ 失败不吞:这块屏上就会少几张卡,而 Dock 照数。不另弹界面提示 —— 多数时候根本没有卡,
    //    一句「可能有卡没补上」本身就是会被误读的话;控制台留一句,给下一个排查的人起步。
    // `runId` 给了就只落这一条对话的卡:⌘⇧T 撤销关标签那一路(restoreClosedAt)用。不收窄的话,
    // 别的对话里的方案卡也会顺带 setPreviewOpen(true),无关对话的孤卡也要再报一遍 warn。
    backfillPromptsRef.current = (runId) => {
      void window.api.agent
        .livePrompts()
        .then((all) => {
          const live = runId
            ? { perms: all.perms.filter((p) => p.runId === runId), asks: all.asks.filter((q) => q.runId === runId) }
            : all
          if (live.perms.length + live.asks.length === 0) return
          // 方案要新建「方案」右标签时的 id:按 requestId 记住,updater 在 dev 下跑两遍也拿同一个。
          const docIds = new Map<string, string>()
          const docIdFor = (requestId: string): string => {
            const known = docIds.get(requestId)
            if (known) return known
            const id = nextRightId()
            docIds.set(requestId, id)
            return id
          }
          // 同实时那条:有方案就把预览面板备好(只备标签、不切面板档,见 onPermissionRequest 的 C6)。
          if (live.perms.some((p) => p.tool === 'ExitPlanMode')) setPreviewOpen(true)
          const warned = new Set<string>()
          setTabs((prev) => {
            const r = landLivePrompts(prev, live, docIdFor)
            for (const o of r.orphans) {
              if (warned.has(o.requestId)) continue // updater 在 dev 下跑两遍,别报两次
              warned.add(o.requestId)
              console.warn(
                `[live-prompts] 一张还在等人答的卡落不下:对话 ${o.runId} 不在这块屏上(卡 ${o.requestId})。Dock 角标仍会数它。`
              )
            }
            return r.tabs
          })
        })
        .catch((err: unknown) => {
          console.warn('[live-prompts] 补拉还开着的卡失败,这块屏上可能少几张卡(Dock 角标照数):', err)
        })
    }
    // 她请这台 mac 跑的命令,多了一路 pty。**输出不经过这里** —— 那是一条真的 pty,和你
    // 自己在项目里按「构建」是同一套东西。这条订阅只决定**它画在哪儿**,按长跑与否分流:
    //
    //  · 短命令 → 时间线上那张 `run_on_host` 工具卡里(见 host-run-claim.ts)。这一路
    //    **不再弹底部面板**:她随手跑个脚本就把面板顶起来、打断人手上的事,正是这条订阅
    //    2026-09-16 之前的行为,也是这次改动要修的两件事之一。
    //  · 长跑(dev server / watch)→ 底部面板照旧。那儿才有停止按钮和 `watchUrl` 自动开
    //    预览,而且它早就不属于"这次调用"了(工具一进执行阶段就返回了)。
    //
    // 存盘边界没动:卡上的实时输出是瞬时 UI 态(`sealLog` 剥掉),留在会话记录里的仍然只有
    // 工具结果那份 tail。
    const offHostExec = window.api.agent.onHostExecTab((tab) => {
      // 认不到那段对话(老版本 main 不给 runId / 标签已经被关掉)就走面板那条老路 ——
      // 少一块实时输出可以接受,让一路正在跑的命令在界面上**整个消失**不行。
      const inChat = !tab.longRunning && tab.runId && stateRef.current.tabs.some((t) => t.id === tab.runId)
      if (inChat) {
        const sig = { runId: tab.runId, command: tab.command, patch: { termId: tab.termId } }
        setTabs((prev) => prev.map((t) => (t.id === tab.runId ? claimHostRun(t, sig) : t)))
        return
      }
      setTermMounted(true)
      setDockRuns((prev) => [
        ...prev.filter((x) => x.termId !== tab.termId),
        {
          termId: tab.termId,
          projectId: tab.projectId,
          // 宿主执行没有"命令表里的那条命令",termId 自己就是它的身份(main 侧同样这么填)。
          commandId: tab.termId,
          label: tab.label,
          kind: tab.kind === 'dev' ? 'dev' : 'test',
          exit: null
        }
      ])
      if (tab.projectId) setDockActive((prev) => ({ ...prev, [tab.projectId]: tab.termId }))
      // 这一档还是弹:长跑的东西是**她**起的,不弹一下,人根本不知道自己的 mac 上正跑着
      // 一个 dev server。(本地那条路里长驻命令不弹,因为那是你自己刚按的。)
      setPanelOpen('terminal', true)
    })
    // 同步那一步。**不分流到底部面板**:它没有 pty 可挂,认不到卡就只能丢掉(丢掉的代价是
    // 那张卡上少一行字,而不是一路命令消失)。落点和上面那条共用同一套认领。
    const offHostSync = window.api.agent.onHostExecSync((info) => {
      if (!info.runId || !stateRef.current.tabs.some((t) => t.id === info.runId)) return
      const { runId, command, ...phase } = info
      const sig = { runId, command, patch: { sync: phase } }
      setTabs((prev) => prev.map((t) => (t.id === runId ? claimHostRun(t, sig) : t)))
    })
    return () => {
      offEvent()
      offPerm()
      offResolved()
      offWindowActive()
      window.removeEventListener('blur', onPageBlur)
      offTabCreated()
      offTabClosed()
      offTabOptions()
      offQuestion()
      offHostExec()
      offHostSync()
      // 订阅撤了,补拉也别再落到这一份闭包上(重挂时会换成新的那份)。
      backfillPromptsRef.current = () => {}
      // 合并队列的排期撤掉 —— 订阅都撤了,再落地一批事件没有意义(而且是往正在卸载的
      // 组件上 setState)。
      if (timerId) clearTimeout(timerId)
    }
    // setPreviewOpen 现在是 usePanels 上的稳定引用(useCallback + 稳定的 panels.set),
    // 只是 eslint 看不出来 —— 这一路订阅只该建一次,不能因为它进依赖数组而每次重订。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Keyboard shortcuts (all forwarded from main via before-input-event, so they fire
  // even when the native preview view has focus). Handlers read stateRef for freshness.
  // 把「此刻焦点在哪块区域」报给主进程 —— 分层 keymap 的渲染层那一半。
  //
  // 主进程按层解析每一记按键(shared/keymap.ts),但它看不见 DOM;这个 effect 就是那半句话。
  // 认的是 data-focus-region 锚点(和前缀键 j 组的 focusRegion 同一套),去重、无重试:
  // 报漏了主进程退化成 ['global'],行为等同分层之前。全部逻辑与闸在 ./layer-report.ts。
  //
  // **单独一个 effect、空依赖**:它和下面那一大坨快捷键订阅无关,合进去只会让那边的
  // cleanup 多担一件事。
  //
  // 第二个参数把同一份层栈也交给渲染层自己 —— M-x 面板按层筛命令时读的就是它。
  // 让面板自己再算一遍是可以的,但那样就有两个地方在回答同一个问题,它们迟早分岔。
  // 光标到过哪几块面板也在这儿记(⌥M w ⇥ 回到上一块)—— 点过去的、按键过去的都算。
  useEffect(
    () =>
      startLayerReporting(undefined, (next) => {
        setLayers(next)
        notePane(paneOfLayer(next.at(-1) ?? ''))
      }),
    []
  )

  // C-g / Esc 的分级取消 —— **两个键一条链**(见 cancel-stack.ts)。
  //
  // 这里只**配置 ⌃G 那条**(它要读当前生效的键位、要在录快捷键时让路);Esc 是平台惯例,
  // 模块自己就认,不需要配。监听也由模块在"栈从空变非空"时自挂 —— 不依赖谁记得来挂它。
  useEffect(() => {
    configureCancelRouting({
      signatureOf: () => kbRef.current['cancel'],
      signatureFor: (e) => eventSignature(e),
      capturing: () => shortcutCaptureRef.current
    })
  }, [])

  // ── 登记进取消链 ────────────────────────────────────────────────────────
  // 顺序由 CANCEL_LEVEL 决定,不由这几行的先后决定。返回「我处理了没有」——
  // 返回 false 时链条继续往外走,所以"没开着"的东西不会把 ⌃G 吃掉。
  //
  // ⚠️ **浮层各自登记,App 不代劳**。命令面板 / 自省 / avy / ⌘P / 草稿纸都在自己的组件里
  //    `useCancelable`(挂载 = 开着),而不是让 App 读一遍状态再判。理由是竞态:
  //    App 的 state 和组件的挂载有可能差一帧,而 avy 那种"吞掉所有单字符键"的浮层一旦
  //    差这一帧,人就卡在里面了 —— Esc 撤不掉它,别的键又被它吃着。
  //
  //    前缀等待态(⌥M / ⌃X 按了一半)**不在这条链上**:它住在主进程,Esc 和 ⌃G 也是主进程先认、
  //    先吞(shared/leader.ts 的 resolveLeaderKey),那两记到不了渲染层。
  //
  //    只有下面这条留在 App:**`⌃U` 的等待态** —— 它让"下一记按键"改变含义,
  //    又没有对应的组件可以自己登记。没在等时返回 false,把这一记让给外层。
  useCancelable(CANCEL_LEVEL.LEADER, () => cancelArg())

  useEffect(() => {
    const offClose = window.api.shortcuts.onCloseTab(() => closeHereRef.current())
    // 这几条落在对话上:盖着它的先让开。
    const offNew = window.api.shortcuts.onNewTab(() => yieldChatRef.current() && newTab())
    const offReopen = window.api.shortcuts.onReopenTab(() => reopenTab())
    const offSelect = window.api.shortcuts.onSelectTab((n) => yieldChatRef.current() && selectTab(n))
    const offSelectPanel = window.api.shortcuts.onSelectPanel((n) => selectPanelRef.current(n))
    const offStep = window.api.shortcuts.onStepTab((step) => yieldChatRef.current() && stepTab(step, commandArg() ?? 1))
    const offSelectRight = window.api.shortcuts.onSelectRightTab((n) => selectRightTabByIndexRef.current(n))
    const offPreviewFocus = window.api.shortcuts.onPreviewFocus(landOnRightPane)
    const offRightTabCmd = window.api.shortcuts.onRightTabCommand((c) =>
      runRightTabCommandRef.current(c, commandArg() ?? 1)
    )
    const offFocus = window.api.shortcuts.onFocusInput(() => {
      // 已经在框里就不是一次跳转。
      if (document.activeElement !== inputRef.current) noteJumpRef.current()
      inputRef.current?.focus()
    })
    // ── 跳转一族(前缀键的 j 组)────────────────────────────────────────────────
    // 每条都是**两段**:先把目的地摆出来(可能要开面板 / 切标签 / 挂载),再把焦点送进去。
    //
    // 第二段是这一族存在的理由 —— navigateTo(通知点击那条路)只做第一段,而「开着但焦点不在
    // 里面的面板」对键盘用户等于不存在。focusRegion 认 data-focus-region 锚点、跟着 rAF 重试,
    // 所以不用在这里猜"渲染完了没有"。
    //
    // 用 stateRef.current.pid 而不是闭包里的 pid:这个 effect 只挂一次(同上面 onQuickOpen)。
    // ⚠️ 每条跳转前先 `noteJumpRef` —— 那是跳转栈的采集点(⌥, 靠它才回得去)。
    // 加一条新的跳转入口时**记得也加这一句**,否则那条路是单向的(而且没有任何报错)。
    const offFocusChat = window.api.shortcuts.onFocusChat(() => {
      noteJumpRef.current()
      focusRegion('chat')
    })
    const offFocusGit = window.api.shortcuts.onFocusGit(() => {
      noteJumpRef.current()
      // ★ 键盘来的 ⇒ magit。
      openGitRef.current(stateRef.current.pid, undefined, { magit: true })
      // 焦点不在这儿送:magit 自己挂载即抢焦点(magit.tsx 那个 focus + rAF 再抢一次的
      //   effect),这条路不依赖外面猜"渲染完了没有"。
      // ⚠️ 更别写成 `focusRegion('git')`:那是改动列表(editor/git.tsx)的锚点,焦点会从 magit
      //   跑到一块**被 magit 整个盖住的**面板上 —— 那正是本仓最忌的"看得见、按不动"。
    })
    const offFocusEditor = window.api.shortcuts.onFocusEditor(() => void goFileTreeRef.current())
    const offFocusDoc = window.api.shortcuts.onFocusDoc(() => {
      const doc = docAnchor()
      if (doc) noteJumpRef.current()
      doc?.focus({ preventScroll: true })
      // 面板收着时那份文档还在 DOM 里,focus() 静默不生效 —— 按「真落上去了没有」说话。
      if (!doc || document.activeElement !== doc) message('右侧没有打开的文档预览')
    })
    const offFocusTasks = window.api.shortcuts.onFocusTasks(() => {
      noteJumpRef.current()
      // ★ **已经开着**才走 focusRegion(落在清单上,行导航就位)。从关到开那一下**不抢** ——
      //   那一档归 TasksPane 自己(见那处 `active` 依赖的 effect,落回 `parkFocus` 那一行)。
      //   两边都抢是场竞态而不是规则:待办是懒加载 + 常驻的,首次打开时 focusRegion 那个 rAF
      //   循环会一直等到面板挂出来才 focus,于是先后顺序跟着 chunk 加载快慢变。
      const wasOpen = tasksOpenRef.current
      openTasksRef.current()
      if (wasOpen) focusRegion('tasks')
      setTaskJump((n) => n + 1)
    })
    // ⌥M a a 记待办。不走 focusRegion:焦点归录入框自己(它展开那一拍同步 focus)。
    // ⚠️ 不记跳转(noteJump):这是"记一笔就回来",不是"跳过去";记完层收回、焦点回原处。
    const offCaptureTask = window.api.shortcuts.onCaptureTask(() => {
      const wasOpen = tasksOpenRef.current
      // 已经是「只露录入框」时再按一次:仍算临时叫出来的(不然 transient 被冲成 false,记完层收不回去)。
      const transient = !wasOpen || tasksCaptureOnlyRef.current
      openTasksRef.current()
      // openTasks 会把 captureOnly 清掉(它是「正经打开」那条路),这里紧跟着按回来 —— 同一拍批处理,以后写的为准。
      if (transient) setTasksCaptureOnly(true)
      setTaskCapture({ nonce: (taskCaptureSeq.current += 1), transient })
    })
    // 终端不走 focusRegion:xterm 自己管焦点,而且它在 active 变真时**已经**会 focus()
    // (见 editor/terminal.tsx)。这里只负责把那块面板打开。
    const offFocusTerminal = window.api.shortcuts.onFocusTerminal(() => {
      noteJumpRef.current()
      openTerminalRef.current()
    })
    // 落哪一行只有面板自己知道(见 history-sidebar.tsx 的 `jump`),这里只管摊开它、把这一次记上。
    const offFocusHistory = window.api.shortcuts.onFocusHistory(() => {
      noteJumpRef.current()
      uncoverChatRef.current()
      setPanelOpen('history', true)
      setHistoryJump((n) => n + 1)
    })
    const offFocusPending = window.api.shortcuts.onFocusPending(() => goPendingRef.current())
    // 焦点由面板自己接。不记跳转:它是盖上来的一层,关掉焦点就回原处。
    const offOpenNotifications = window.api.shortcuts.onOpenNotifications(() => setNotifOpen(true))
    // 代码库的七条命令(前缀键的 g 组)。和 j g 走的是同一条路 —— **先把那块面板摆出来**,
    // 再把命令递进去:回执(推送失败那句话、取回成功那句话)都画在面板里,而一条按下去
    // 看不到结果的命令等于没执行。面板可能还没挂载,那一段由 openGitFor 的 pending 槽兜着。
    const offGitCommand = window.api.shortcuts.onGitCommand((cmd) => {
      // ★ 同 j g:键盘来的落在 magit 上。⚠️ 这条通道**也是 M-x 的出口** ——
      //   命令面板执行时走的是主进程的 runCommand,回来还是这一记信号,所以两者天然一致。
      openGitRef.current(stateRef.current.pid, cmd, { magit: true })
    })
    const offUiCommand = window.api.shortcuts.onUiCommand((cmd) => runUiCommand(cmd))
    const offResize = window.api.shortcuts.onResize((cmd, layer) =>
      runResizeRef.current(cmd, layer, commandArg() ?? 1)
    )
    const offMxCommand = window.api.shortcuts.onMxCommand((cmd) => runMxCommandRef.current(cmd))
    const offWindow = window.api.shortcuts.onWindowCommand((cmd, layer) =>
      void runWindowCommandRef.current(cmd, layer, commandArg() ?? 1)
    )
    const offAppCommand = window.api.shortcuts.onAppCommand((cmd, layer) => runAppCommandRef.current(cmd, commandArg() ?? 1, layer))
    const offViewCommand = window.api.shortcuts.onViewCommand((cmd) => {
      const arg = fullCommandArg()
      if (arg.n === 0) return sayNoRoom(arg)
      if (cmd === 'scroll-other' || cmd === 'scroll-other-down') return scrollOther(cmd === 'scroll-other' ? 1 : -1, arg.given ? arg.n : null)
      const sink = rowSink.current
      // 空白的对话没有时间线,登记着的是上一条对话的。
      if (sink?.tab !== stateRef.current.activeId) return message('这条对话里还没有提问')
      const dir = (cmd === 'prev-prompt') === arg.n > 0 ? -1 : 1
      sink.stepPrompt(dir, Math.abs(arg.n), () => noteJumpRef.current())
    })
    // 主进程已经放大 / 缩小好了,这儿只报个数 —— 差一档的时候眼睛看不大出来。
    const offZoomed = window.api.shortcuts.onZoomed((percent) => message(`界面缩放 ${percent}%`))
    // 保存文件(⌘S / ⌥M F S / ⌃X ⌃S / M-x)。**不开面板、不抢焦点** —— 与 j 组那几条刻意不同:
    // 前缀那两串在哪一层都按得动(shared/key-aliases.ts 的 PATH_LAYERS),人在输入框里存一下,
    // 不该被拽去编辑器。
    //
    // 面板没挂载就没有东西可存,这条不进 pending 槽(那是给"打开/跳转"用的,它们迟到执行
    // 仍然对;保存迟到执行就是拿着老内容覆盖)。
    const offSaveFile = window.api.shortcuts.onSaveFile(() => saveHereRef.current())
    // ⌘N / ⌥M f n 新建文件。**同 save-file 那条**:不开面板、不抢焦点、面板没挂载时什么
    // 都不做(桥是 null 说明这个项目的编辑器根本没开,而"在哪个目录里新建"就没有答案了)。
    // 同样**不进 pending 槽** —— 那是给"打开/跳转"用的,它们迟到执行仍然对。
    const offNewFile = window.api.shortcuts.onNewFile(() => {
      editorRefsFor(stateRef.current.pid).cmd.current?.newFile()
    })
    const offRevealInTree = window.api.shortcuts.onRevealInTree(() => void locateFileRef.current('reveal'))
    const offFileCommand = window.api.shortcuts.onFileCommand((cmd) => runFileCommandRef.current(cmd))
    // M-x(⌥X / ⌥M ⎵)。**无前置条件** —— 它列什么由此刻的层栈决定,而屏幕上永远至少有全局那一批。
    //
    // ⚠️ **不再是 toggle**(2026-08-17 三期)。它现在开的是一块 helm,而 helm 层一个父都不认
    //    (LAYER_PARENTS.helm = [])—— 面板开着的时候这记键根本路由不过来,所以"再按一次
    //    收起"这条路走不通,也不需要:Esc / ⌃G 关它,和别的 helm 一模一样。
    const offCmdPalette = window.api.shortcuts.onCommandPalette(() => openMxRef.current(fullCommandArg()))
    // helm 的那几条入口(⌃X ⌃F / ⌥M b b / ⌥M r l / ⌥M s s / ⌥M / / ⌥M j l …)—— 一条通道 + id 当载荷,见
    // shared/store.ts 的 HELM_COMMANDS。**穷尽 switch**:漏一支的表现是"设置页里看得见、
    // 按下去没反应"。
    const offHelm = window.api.shortcuts.onHelmCommand((cmd) => {
      switch (cmd) {
        case 'helm-mini':
          openMiniRef.current()
          break
        case 'find-file':
          openFindFileRef.current()
          break
        case 'helm-ls-git':
          noteJumpRef.current() // 多半以打开一个文件收场,得能回得去
          openLsGitRef.current()
          break
        case 'helm-resume':
          void resumeHelm()
          break
        case 'helm-swoop':
          swoopSink.current()
          break
        case 'helm-ag':
          openAgRef.current('')
          break
        case 'helm-ag-at-point':
          openAgRef.current('', agQueryFor(textAtHand()))
          break
        case 'jump-list':
          // ⚠️ 走 ref:这个 effect 只挂一次,而 openJumpRing 每次渲染都是新的一个 ——
          // 直接引用会把首帧那个闭包钉死(它自己只读 ref,但 `jumpNav`/按钮那条路和这条
          // 必须是同一个实现,别在这儿留一份会漂的引用)。
          openJumpRingRef.current()
          break
        case 'switch-project':
          openSwitchProjectRef.current()
          break
        case 'session-files':
          openSessionFilesRef.current()
          break
        case 'recent-files':
          openRecentFilesRef.current()
          break
        case 'search-open-files':
          searchOpenFilesRef.current()
          break
        case 'search-dir':
          searchDirRef.current()
          break
      }
    })
    // C-h k:先进等待态(画一句「按一记键」),答案由主进程算完推回来。
    const offDescArm = window.api.shortcuts.onDescribeArm((seq) => setDescribe({ seq, desc: null }))
    const offDescKey = window.api.shortcuts.onDescribeKey((a) => {
      setDescribe(a.brief ? null : a)
      if (a.brief) message(describeLine(a.seq, a.desc, window.api.platform === 'darwin'))
    })
    const offLossage = startLossage()
    // 草稿纸(⌥M b s)。**无前置条件**、开关式 —— 随手一张纸,不该挑时候。
    const offScratch = window.api.shortcuts.onToggleScratch((away) => toggleScratchRef.current(away))
    // 右侧面板铺满 / 还原(⌘⌥⇧R / ⌥M w z)。面板没露着时它自己会拦下来说一句。
    const offMaxPreview = window.api.shortcuts.onMaximizePreview(() => togglePreviewMax())
    // 右侧文档全屏阅读(⌘⇧F / ⌥M w o)。落到哪一份由 doc-fullscreen.tsx 的目标表挑 ——
    // 这里不知道、也不该知道右侧此刻摆的是编辑器里那份还是某个文件标签。
    const offDocFull = window.api.shortcuts.onDocFullscreen(() => {
      toggleDocFullscreenByKey()
    })
    // ⌘F —— 摆出查找栏。**载荷说了搜哪一块**,这里原样收下,不做任何"猜"的加工:
    // 渲染层读不出焦点在不在那块原生预览视图里(那记键根本没经过它)。
    //
    // ⚠️ **不是开关式**(和草稿纸那条相反):栏开着时再按一记 ⌘F,浏览器里的语义是
    //    「重新开始搜一个词」(焦点回输入框 + 全选),不是关掉它。关它的是 Esc。
    //    做成 toggle 的话,人按 ⌘F ⌘F 想改词,结果把栏关了 —— 而那两记之间他什么都没看见。
    const offFind = window.api.shortcuts.onFindInPage((scope) => {
      // ── 待办面板:**不开栏**,把光标送进它自己那个「搜标题」框 ──────────────────
      // 那块面板 head 上本来就有一个边打字边筛的搜索框(tasks.tsx 的 qInput)。再叠一条
      // 我们的栏 = 同一块面板上两个搜索框,各持一个光标、各有一个值 —— 而 2026-09-02
      // 把那个框从筛选浮层搬到 head 时,写下的正是这条教训(见那儿最后一段注释)。
      // 于是 ⌘F 在这儿的语义不是"多一条栏",是**「找」这件事的统一入口**:每块容器该跳
      // 到哪儿由这里分派,而不是每块容器各长一条栏。
      //
      // 送不到就说一句,不退回搜对话:载荷说的是待办,那人的眼睛就在待办上,悄悄换个地方搜更糟。
      if (scope === 'tasks') {
        if (!focusFindInput(scope)) message('这会儿没有搜索框 —— 看板上按 V 切到清单,录入框先按 Esc 收起')
        return
      }
      // ⚠️ 只在**开栏那一记**压跳转环。这是查找栏相对 isearch 唯一真正丢掉的东西 ——
      //    ⌃G 会把你送回出发的地方,而 Esc 停在命中处 —— 压一次环之后 ⌥, 补得回来。
      //    每记都压的话,栏开着时再按 ⌘F 压进去的是**上一个命中**,于是环里全是搜索途中的
      //    落脚点,「我搜之前在看哪儿」反而被挤出去了。
      //    读 ref 不读 state:这是订阅闭包(只挂一次),state 在里面永远是初值。
      //    ⚠️ 也**不能**写进 setFind 的函数式更新里 —— 那个函数必须是纯的(StrictMode 下会跑两遍,
      //    压两次环)。
      if (findRef.current === null && scope === 'chat') pushSite(siteNow())
      setFind(scope)
      setFindNonce((n) => n + 1)
      setFindTally(null)
    })

    // ── 键盘宏 ───────────────────────────────────────────────────────────────
    // onMacroXxx 那几条订阅已经拆进 useMacros.ts 自己的 effect 里(P3-1)—— 彼此不依赖
    // 顺序,独立成一个 effect 不改变行为。没有通道、由渲染层就地执行的那些命令在 PanelHelp 里
    // 订阅(context-commands.ts)。

    // ── 跳转 / 返回栈(⌥, / ⌥.)────────────────────────────────────────────
    // 实现在 App 体里的 `jumpStep` —— md 工具条那两颗箭头调的是同一个(见那儿的注释:
    // 两份实现必然分叉)。这个 effect 只挂一次,而 jumpStep 只读 ref,所以捕获首帧那个
    // 实例也是对的(同 landOnSite 的"闭包安全"那段)。
    const offJumpBack = window.api.shortcuts.onJumpBack(() => jumpStep(goBack, JUMP_EMPTY.back))
    const offJumpFwd = window.api.shortcuts.onJumpForward(() => jumpStep(goForward, JUMP_EMPTY.forward))
    // ── 跳到定义(⌥.)────────────────────────────────────────────────────────
    // 2026-10-20。⌥. 本来是 `jump-forward`,这一轮让给了它 —— emacs 里 `M-.` 一直就是
    // xref-find-definitions,之前那个用法才是名实不符的那个(见 shared/store.ts)。
    //
    // 「跳回来」**不需要第二套返回栈**:跳之前推一格进跳转环(noteJumpRef),⌥, 原样管用。
    // 这是把 LSP 接进来最省的一处 —— 下游(环、落点、helm 单子)一行都没改。
    //
    // ⚠️ 真正的判断全在 editor/code-nav.ts 的 `gotoDefinition` 里,这儿只注入四个口子。
    //    把判断搬上来的代价是它跟着 App 这个一万行的组件一起,永远测不了。
    //
    // Monaco 自己那条入口(⌘点 / F12 / 悬停预览)走的是**同一条 IPC**(决策 ⑩),但装在
    // editor/monaco-lsp.ts 里 —— 它要 import monaco 本体,而这个文件刻意不碰 monaco
    // (12MB chunk 只在预览面板展开时才拉)。这儿只把三个口子放进寄存表,装的动作由
    // 第一块代码编辑器挂上来时触发。
    setCodeNavDeps({
      message,
      pushJump: () => noteJumpRef.current(),
      open: (path, line, projectId) => openInEditor(path, line, undefined, projectId)
    })

    const offGotoDef = window.api.shortcuts.onGotoDefinition(() => {
      // 光标在对话 / 文档预览 / 输入框里 ⇒ 开光标处那个文件或链接,跟「定义」没关系。
      if (openAtPoint()) return
      const s = stateRef.current
      void gotoDefinition({
        message,
        pushJump: () => noteJumpRef.current(),
        open: (path, line, projectId) => openInEditor(path, line, undefined, projectId),
        // 多个候选 ⇒ 进 helm 那张单子,**不替他挑**。两个 server 各给一条、或者一个符号
        // 有多处定义(重载 / 跨平台实现)时,随便挑一条跳过去是在替他做一个他看不见的决定。
        choose: (locs) => openDefinitionPicker(locs, s.pid),
        optIn: async (serverId, projectId) => {
          await window.api.lsp.setServerEnabled(serverId, true, projectId)
        },
        openRef: openRefOnLine
      })
    })

    // ── 找引用(⌥⇧/)和文件内跳符号(⌥G i、⌥M j s;文档和对话里列什么在 outline.ts)──────
    //
    // 2026-10-21,P1。和上面那条 ⌥. **走的是同一条管道**(同一批 server、同一套三档开关、
    // 同一张 §11 失败表),这儿只是三个不同的请求各接一个落点。
    //
    // ⚠️ 两条的 `optIn` 和上面那条是**同一个实现**,但确认那一步只认"把刚才那一记再按
    //    一次"(code-nav.ts 的 `pendingOptIn.action`)—— 按 ⌥. 看到提示、转手按 ⌥⇧/,
    //    那一下**不算**答应。
    const offFindRefs = window.api.shortcuts.onFindReferences(() => {
      const s = stateRef.current
      void findReferences({
        message,
        pushJump: () => noteJumpRef.current(),
        open: (path, line, projectId) => openInEditor(path, line, undefined, projectId),
        list: (refs) => openReferencePicker(refs, s.pid),
        optIn: async (serverId, projectId) => {
          await window.api.lsp.setServerEnabled(serverId, true, projectId)
        }
      })
    })

    // ── 改名(⌥⇧R)──────────────────────────────────────────────────────────
    //
    // 2026-10-22,P3-c1。同一条管道上的第四种请求,但**它会改文件** —— 多出来的两道闸
    // (prepareRename / 落盘前的预览单子)都在 code-nav.ts 的 `renameSymbol` 里,这儿
    // 只注入"问名字"和"摆单子"两个落点。
    //
    // ⚠️ `ask` 用的是和 `p R`(给项目改名)同一个 `readString` —— 不另造一个输入框。
    //    `historyKey` 给 'symbol-name':上一次改过的名字在历史里翻得到,而项目名那条
    //    历史和它是两回事,混在一起两边都变脏。
    const offRenameSymbol = window.api.shortcuts.onRenameSymbol(() => {
      void renameSymbol({
        message,
        open: (path, line, projectId) => openInEditor(path, line, undefined, projectId),
        ask: ({ title, initial }) =>
          readString({
            prompt: title,
            initial,
            hint: '所有用到它的地方一起改 —— 下一步会先把清单摆出来',
            historyKey: 'symbol-name'
          }),
        confirm: (edits, info) => openRenamePreview(edits, info),
        optIn: async (serverId, projectId) => {
          await window.api.lsp.setServerEnabled(serverId, true, projectId)
        }
      })
    })

    const symbols = (): void => {
      const s = stateRef.current
      void gotoSymbol({
        message,
        pushJump: () => noteJumpRef.current(),
        open: (path, line, projectId) => openInEditor(path, line, undefined, projectId),
        list: (symbols, reveal) => openSymbolPicker(symbols, reveal, s.pid),
        optIn: async (serverId, projectId) => {
          await window.api.lsp.setServerEnabled(serverId, true, projectId)
        }
      })
    }
    const offGotoSymbol = window.api.shortcuts.onGotoSymbol(() =>
      gotoOutline({ prompts: () => swoopSink.current(true), symbols })
    )
    // ── 双指轻点(macOS smart zoom)────────────────────────────────────────────
    // 「指针底下那块内容放大一档 / 还原」。落在哪块面板上由 gesture-zoom.ts 按指针位置判
    // (那条 IPC 没有坐标),这里只把它接上回显 —— 缩放生效了必须说一句:一块内容忽然变大
    // 而屏幕上没有任何交代,读起来像画错了。**没命中任何可缩放的容器时一个字都不说**:
    // 那时人多半只是在别处随手点了一下,报一句"这儿不能缩放"纯是噪音。
    // ⚠️ 右侧那块原生预览视图上的轻点**不会到这儿**(事件到的是它自己那块 webContents,
    //    由 main/preview.ts 直接 setZoomFactor)—— 那不是漏了,见 gesture-zoom.ts 文件头。
    const offTapZoom = installTapZoom(window.api.gesture.onDoubleTap, (r) => {
      if (r) message(tapZoomWord(r.label, r.scale))
    })
    // ── 横扫(右扫后退 / 左扫前进)──────────────────────────────────────────────
    // **只在预览面板上生效** —— 用户的原话:「左右扫前进后退我希望是在预览中」。命中判定
    // 和双指轻点共用那张登记表(按指针位置,`swipeHitsPreview`);命中了走的是**跳转环那
    // 同一个** `jumpStep`(和 ⌥, / ⌥.、md 工具条那两颗箭头一样)。
    // 没命中就**一个字都不做**:在对话上横扫时人的眼睛在对话上,悄悄把他跳到别处比一记
    // 哑火更糟。⚠️ 右侧那块原生 site 预览上的横扫不会到这儿(主进程先问过它自己的浏览
    // 历史了,见 main/index.ts 的 attachSwipe)。
    //
    // ⚠️ **两条路**(2026-09-10):
    //   ① 下面这条 IPC —— macOS 的 `NSEventTypeSwipe`。它只在系统设置「在页面间轻扫」是
    //      **三指**时才产生,而 Magic Mouse 默认是"一个手指"、触控板默认是"两个手指" ⇒
    //      绝大多数机器上**它压根不来**(用户 2026-09-10 报的"左右扫没反应"就是这个)。
    //   ② 真正管用的那条在**渲染层的 wheel** 上认(swipe-wheel.ts),由预览容器自己喂。
    // 两条汇到 `installSwipeNav` 这一个出口,共用一道去重闸 —— 也就是下面这个回调。
    // `from` = 扫的是哪块预览 —— 当前位置按它取,不按键盘焦点取(理由在 jumpStep 的 @param from)。
    const offSwipeNav = installSwipeNav((nav, from) => {
      if (nav === 'back') jumpStep(goBack, JUMP_EMPTY.fileBack, { kind: 'swipe', from })
      else jumpStep(goForward, JUMP_EMPTY.fileForward, { kind: 'swipe', from })
    })
    const offSwipe = window.api.gesture.onSwipe((nav) => {
      // IPC 那条没有坐标,得自己按指针位置判命中(wheel 那条不用:事件本来就来自预览容器)。
      const pt = pointerNow()
      if (!swipeHitsPreview(pt)) return
      fireSwipeNav(nav, undefined, pt ? document.elementFromPoint(pt.x, pt.y) : null)
    })
    const offQuickOpen = window.api.shortcuts.onQuickOpen(() => {
      // pid 走 stateRef —— 这个 effect 只挂一次,闭包里那个 pid 会永远停在首次渲染那个项目。
      noteJumpRef.current() // 打开一个文件 = 一次跳转,得能回得去
      openQuickOpenRef.current(stateRef.current.pid, '')
    })
    // avy 跳转。**不带任何前置条件** —— 它跳的是"此刻屏幕上有什么",而屏幕上永远有东西。
    // 再按一次收起:
    // 按出来发现不是想找的东西时,同一记退出去比伸手够 Esc 顺手。
    // 离开的那一处由它自己在真跳的时候记(avy-jump.tsx):打开看一眼又退出去的不算一次跳转。
    const offAvy = window.api.shortcuts.onAvyJump(() => setTagging((was) => (was ? null : 'jump')))
    // 面板显隐(⌘⌥L / ⌘⌥R / ⌘⌥B)不在这儿订阅 —— 它们走单独那条 shortcut:toggle-panel,
    // 由 usePanels 自己听(见上面的 panels)。
    const offSettings = window.api.shortcuts.onOpenSettings(() => setSettingsOpen(true))
    // ⌥M h b —— 同一块设置页,但**带着落点**:直接开在 输入 → 快捷键 那一节。
    // 这是 which-key 撤掉参考区之后全表唯一的入口,所以它不能只是"打开设置"。
    const offBindings = window.api.shortcuts.onDescribeBindings(() => {
      setSettingsJump({ cat: 'input', anchor: 'shortcuts' })
      setSettingsOpen(true)
    })
    // ⌘/ ⌘⇧/(项目切换器)不在这儿订阅 —— 它走单独那条 shortcut:project-switch,由
    // useProjectSwitchSignal 自己听(见 project-switch.ts),不是「按一下立刻切」了。
    const offSelectProject = window.api.shortcuts.onSelectProject((n) => selectProjectByIndexRef.current(n))
    const offButler = window.api.shortcuts.onToggleButler(() => cycleButlerRef.current())
    // leader `p d` —— 关掉当前项目。走 ref 是因为它要读 `closeId`(二段确认的臂),而把
    // 一个每按一次就变的 state 挂进这颗 effect 的依赖里,等于每次确认都把上面这几十条
    // 订阅整体退订重挂。
    const offCloseProject = window.api.shortcuts.onCloseProject(() => closeCurrentProjectRef.current())
    const offLastProject = window.api.shortcuts.onLastProject(() => goLastProjectRef.current())
    const offRenameProject = window.api.shortcuts.onRenameProject(() => void renameCurrentProjectRef.current())
    // leader `p n` / `p o` —— 同标签条「+」菜单那两颗按钮背后的同一个函数(createProjectRef /
    // openProjectFolderRef 本来就是给那两颗按钮用的 stable 回调,见下面 onCreateProjectStable 那段)。
    const offNewProject = window.api.shortcuts.onNewProject(() => createProjectRef.current())
    const offOpenProjectFolder = window.api.shortcuts.onOpenProjectFolder(() => openProjectFolderRef.current())
    // `p T` / `p c` / `p u` —— 载荷已经是 RunKind 了(桥那一层验过白名单),照着筛就行。
    const offRunKind = window.api.shortcuts.onRunKind((kind) => runKindRef.current(kind))
    const offImplTest = window.api.shortcuts.onImplTest(() => void jumpImplTestRef.current())
    // Stage 3d:秘书挪到独立 view 之后,这几条回调改走 IPC 从秘书自己的文档转发回来
    // (见 butler-view-ipc.ts `CH.butlerView.openTasks`/`openProject`/... 那段头注)。
    // Stage 3e 已经摘掉了这份文档里 DOM 版 `<ButlerHub>` 的挂载,这是秘书触发这几件事
    // 现在唯一的路径。
    const offButlerOpenTasks = window.api.butlerView.onOpenTasks(() => openTasksRef.current())
    const offButlerOpenProject = window.api.butlerView.onOpenProject((id) => openProjectPaneRef.current(id))
    const offButlerOpenSettings = window.api.butlerView.onOpenSettings(() => setSettingsOpen(true))
    const offButlerClose = window.api.butlerView.onCloseRequest(() => setButlerOpen(false))
    const offButlerBusy = window.api.butlerView.onBusyChange((busy) => setButlerBusy(busy))
    const offButlerHold = window.api.butlerView.onHoldChange((hold) => setButlerHold(hold))
    const offButlerActivity = window.api.butlerView.onActivityPing(() => setButlerActivitySeq((n) => n + 1))
    const offButlerHover = window.api.butlerView.onHoverChange((inside) => setButlerPointerInside(inside))
    const offButlerOpenLink = window.api.butlerView.onOpenLink((url) => openLinkRef.current(url))
    return () => {
      offClose()
      offNew()
      offReopen()
      offSelect()
      offSelectPanel()
      offStep()
      offSelectRight()
      offPreviewFocus()
      offRightTabCmd()
      offFocus()
      offFocusChat()
      offFocusGit()
      offFocusEditor()
      offFocusDoc()
      offFocusTasks()
      offCaptureTask()
      offFocusTerminal()
      offFocusHistory()
      offFocusPending()
      offOpenNotifications()
      offGitCommand()
      offUiCommand()
      offResize()
      offMxCommand()
      offWindow()
      offAppCommand()
      offViewCommand()
      offZoomed()
      offSaveFile()
      offNewFile()
      offRevealInTree()
      offFileCommand()
      offCmdPalette()
      offHelm()
      offDescArm()
      offDescKey()
      offLossage()
      offScratch()
      offMaxPreview()
      offDocFull()
      offFind()
      offJumpBack()
      offJumpFwd()
      offGotoDef()
      offFindRefs()
      offGotoSymbol()
      offRenameSymbol()
      setCodeNavDeps(null)
      offTapZoom()
      offSwipe()
      offSwipeNav()
      offQuickOpen()
      offAvy()
      offSettings()
      offBindings()
      offSelectProject()
      offButler()
      offCloseProject()
      offLastProject()
      offRenameProject()
      offNewProject()
      offOpenProjectFolder()
      offRunKind()
      offImplTest()
      offButlerOpenTasks()
      offButlerOpenProject()
      offButlerOpenSettings()
      offButlerClose()
      offButlerBusy()
      offButlerHold()
      offButlerActivity()
      offButlerHover()
      offButlerOpenLink()
    }
    // togglePreviewMax 的身份恒定,列在这儿只为过 exhaustive-deps,
    // 这个 effect 仍然只挂一次。
  }, [togglePreviewMax])

  // Apply the color-theme preference to the root element. 'auto' clears the attribute
  // so the CSS falls back to the OS (prefers-color-scheme); light/dark stamp data-theme
  // which the stylesheet lets win over the media query in both directions.
  useEffect(() => {
    const root = document.documentElement
    if (theme === 'auto') delete root.dataset.theme
    else root.dataset.theme = theme
    // Let JS-driven surfaces (open Monaco editors, xterm terminals) re-read the theme.
    window.dispatchEvent(new Event('selena:themechange'))
  }, [theme])

  // 风格包(skin):盖在根元素上,styles/skins/*.css 全是 `:root[data-skin='…']` 选择器。
  // 和 theme 不一样,skin **没有 'auto' 概念**——它一直有一个具体值,所以像 tabstyle/motion
  // 那样无条件盖上去,不走"清空属性交给媒体查询"那条路(设计文档 §11 阶段 0 的 0.2)。
  //
  // ⚠️ 必须**也**广播 selena:themechange。这里原来只盖属性就完事,于是纯 CSS 的部分换皮立刻
  //    跟着变、而五个非 CSS 表面(xterm、Monaco、mermaid、文件图标、品牌徽记)一动不动 ——
  //    它们只听 matchMedia + selena:themechange 这一对信号(§8)。表现是"换了皮,底部终端和
  //    代码标签还是上一套配色,关掉重开才对",而且**不报错**。
  //    事件名沿用 themechange 而不是新发一个 skinchange:那五处都是"重读一遍主题"的同一动作,
  //    多一个事件名等于让每一处都要记住订阅两个,漏一个就又是这个静默 bug。
  //
  // 插件皮(设计文档 第 2 期):applySkin 先取 CSS、换 `<style>`
  // 内容,再盖属性、发事件,顺序和理由见 skins/inject.ts 头注 ①。存档里的值(`skinId`)原样
  // 留着,盖上去的是实际生效的那套。目录变化(插件停用 / 启用)inject.ts 自己订阅着重算,
  // 这里不必跟着目录版本再跑一遍。
  useEffect(() => {
    void applySkin(skinId)
  }, [skinId])

  /**
   * Stage 3b(秘书独立 WebContentsView):skin/theme 变了,顺手转给秘书 view(如果它已经
   * 创建)——秘书是**另一个文档**,上面两条 effect 盖的是这份文档的 `<html>`,够不到那边。
   * main 进程只在秘书 view 已经建好时才真的转发,见 butler-view-ipc.ts。
   */
  useEffect(() => {
    window.api?.theme.sync(skinId, theme)
  }, [skinId, theme])
  // 键位表同样各有一份:秘书的文档里那份只在建那块 view 时取过一次。
  useEffect(() => {
    window.api?.butlerView.keybindingsSync(keybindings)
  }, [keybindings])

  // 标签条样式:盖在根元素上,因为**两条**标签条(对话面板里的、右侧面板里的)共用这一个选择,
  // 而它们分处两棵子树 —— 用同一个属性驱动才不用把选择穿到每一处。五档 CSS 见 styles.css
  // 「标签条的五种风格」。这里不做白名单校验:值只有两个来源,设置面板里的按钮和 main 已经
  // coerce 过的存档,而它落地只是一个属性选择器 —— 认不出的值命中不上任何一档(退成基线)。
  useEffect(() => {
    document.documentElement.dataset.tabstyle = tabStyle
  }, [tabStyle])

  // 动效强度:同样盖在根元素上 —— 它要作用的是**全局的** `--dur-*`,而那几个变量定义在 :root。
  // CSS 那边 `:root[data-motion='reduced'|'off']` 只改 token 的值,没有 !important 全局网
  // (理由见 styles.css 里那段:全局网会压到秘书面板,而那块 2026-08-14 起是禁区)。
  //
  // ⚠️ 'full' 也照样盖上去,不像 theme 那样"auto 就删属性"——两者不是一回事:theme 的 auto 是
  //    「跟系统走」,要把决定权交回媒体查询;而动效的 'full' 是「就按设计的节奏」,是一个确定
  //    的档。系统那条"减弱动态效果"仍然独立生效(它是更硬的一条轴),两者是**或**的关系。
  //    盖上去还有一个实际好处:`motion.ts` 的 prefersStill() 读的就是这个属性,属性一直在,
  //    它就不必区分"还没落上去"和"用户选了 full"。
  useEffect(() => {
    document.documentElement.dataset.motion = motion
  }, [motion])

  // 氛围装饰层:同样盖在根元素上。**两个值都显式盖**('on'/'off',不是"关了就删属性")——
  // 和上面 motion 那条同一个理由:属性一直在,CSS 那边写 `[data-deco='on']` 就够,不用为
  // "属性还没落上去"的那一帧另写一条兜底。
  // ⚠️ 目前只有青绿皮消费它(青绿皮插件的 CSS 的「环境动效」),别的皮打开没有效果。
  useEffect(() => {
    document.documentElement.dataset.deco = ambientDeco ? 'on' : 'off'
  }, [ambientDeco])

  // 吊挂装饰:吊法与落法都盖在根元素上,因为装饰分散在两棵子树里(孔口在面板内、绳身在面板外),
  // 用同一个属性驱动才不用把选择穿到每一处。改完即时生效,不需要重开面板。
  useEffect(() => {
    const root = document.documentElement
    root.dataset.hanger = butlerHanger.style
    root.dataset.hangerAnim = butlerHanger.anim
  }, [butlerHanger])
  // 量出秘书按钮在哪儿(它会被标题栏右侧的药丸推着走),写进 CSS 变量。
  useHangerAnchor(butlerOpen)

  // 工具条的开合也盖在根元素上 —— 秘书卡的顶边要按它两态取值(58 / 77),让整条工具条留在
  // 卡的上方而不是被玻璃盖住半条。为什么不在秘书卡上加个 class 就完事:吃这个值的有四处,
  // 分处两棵子树(卡、跨缝的茎、顶篷,还有 e2e 量的 --butler-h),和 data-hanger 是同一个理由。
  // 落点全在 styles.css 的 `--butler-top`。
  useEffect(() => {
    document.documentElement.dataset.toolbar = toolbarOpen ? '1' : '0'
  }, [toolbarOpen])

  // Apply the diff-block theme. 'auto' clears the attribute so diffs inherit the app
  // theme's tokens; 'light'/'dark' stamp data-diff-theme, which the stylesheet uses to
  // pin the file-change diff palette independently of the surrounding UI.
  useEffect(() => {
    const root = document.documentElement
    if (diffTheme === 'auto') delete root.dataset.diffTheme
    else root.dataset.diffTheme = diffTheme
    // Let JS-driven surfaces (an open Monaco diff popup) re-read the diff theme live.
    window.dispatchEvent(new Event('selena:themechange'))
  }, [diffTheme])

  // html 预览(.editor__htmlview 那几枚 iframe)的深浅色 + md 预览的纸面。'auto' = 继承 :root 的
  // `color-scheme`(styles.css:526 那条),也就是跟着 Selena 自己的皮走;light/dark 由样式表把
  // `color-scheme` 直接写到 iframe 元素上。
  //
  // ⓘ 2026-10-28 起这里只**发布默认档**,不再往 `:root` 盖 data-preview-theme:每个文件可以在预览
  //   工具栏上单独钉一档,所以属性改由每块预览自己的容器盖(`.editor__htmlzoom` 的
  //   data-preview-theme、`.editor__mdzoom` 的 data-md-theme),值 = 覆盖档 ?? 这里发布的默认档。
  //   整段在 editor/preview-theme.tsx 的文件头。下面这些机制说明照旧成立,只是选择器的锚点从
  //   `:root` 挪到了那层容器上。
  //
  // ⚠️ 为什么是 `color-scheme` 而不是 `nativeTheme.themeSource`(2026-09-16 真机定位):
  //    Chromium 把**宿主的 used color-scheme 向下传播进 iframe** —— 不只决定内嵌文档的 UA
  //    默认底色/字色,还决定 iframe 内部 `prefers-color-scheme` 的取值。所以深色皮下,
  //    一份「自动跟随深浅」的文档一进预览就被判成深色,改 OS/nativeTheme 一点用都没有
  //    (实测:设成 light + 刷新预览,文档照旧是深色)。治法只能是在 iframe 元素这一层把
  //    继承下来的 color-scheme 截断。这也比 nativeTheme 那条干净:只作用于预览,不会把
  //    「外观主题 = 跟随系统」那档一起钉死。
  //
  // 第四档 'skin' 也走这条 effect(落成 `data-preview-theme="skin"`)。它的 color-scheme
  // 因此跟 'auto' 一样继承自 :root(跟着皮走)—— 真正的染色不靠 color-scheme,是 styles.css
  // 里给 iframe 元素自己写 `mix-blend-mode`,让父容器 `.editor__htmlzoom` 铺的 `var(--bg)`
  // 当背板。`--bg` 本来就是 Selena 自己界面在用的、实时的 CSS 变量,不用像 SKIN_BOOT_BG
  // 那样在主进程另抄一份色表、也不用重新请求文档字节 —— 切皮肤/切明暗立刻重算。
  //
  // ⚠️ 这一档 2026-09-17 连栽三版,**错的自始至终是同一件事:blend 模式和文档底色的极性
  //    配反了**(深色档必须 screen、浅色档必须 multiply,反了就变成"染文字、不染底")。
  //    判据、实测数字、以及为什么肉眼看截图永远分不出"用反了"和"没生效",全部记在
  //    styles.css 那段(`:root[data-preview-theme='skin']`)和 e2e/labs/_preview-tint-diag.mjs。
  //    中途我还编过一套"OOPIF 跨进程 surface 挡住了兄弟层混合"的解释——那支探针当场证伪,
  //    别再往那个方向想。另外第一版是主进程往响应字节注 `<style>`,那条路还有个独立的毛病:
  //    注入发生在取字节那一刻,设置切了不会即时生效,得关掉文件重开才补上。
  useEffect(() => {
    setPreviewThemeDefaults({ html: previewTheme, md: mdPreviewTheme })
  }, [previewTheme, mdPreviewTheme])

  // Whole-window wallpaper: stamp the stored image's selena-img: URL onto a CSS var and
  // flip data-wallpaper on <html>. The stylesheet paints it behind the panes and makes
  // them translucent while it's on. The id is validated before it touches url() so a
  // malformed persisted value can't inject CSS.
  useEffect(() => {
    const root = document.documentElement
    const url = imageIdUrl(backgroundImageId)
    if (url) {
      root.style.setProperty('--wallpaper', `url("${url}")`)
      // Transparency 0–100 (higher = fainter wallpaper) drives THREE obscurers together, so
      // dragging toward 0 makes the image genuinely clear & crisp — not just less scrim:
      //   scrim veil, panel opacity, and backdrop blur all fall to ~0 at t=0.
      const t = Math.min(100, Math.max(0, backgroundTransparency))
      root.style.setProperty('--wallpaper-veil', `${Math.round(t * 0.82)}%`) // body scrim: 0→82%
      root.style.setProperty('--wallpaper-pane', `${Math.round(18 + t * 0.7)}%`) // panel opacity: 18→88%
      root.style.setProperty('--wallpaper-blur', `${Math.round(t * 0.16)}px`) // frost blur: 0→16px
      root.dataset.wallpaper = 'on'
    } else {
      root.style.removeProperty('--wallpaper')
      root.style.removeProperty('--wallpaper-veil')
      root.style.removeProperty('--wallpaper-pane')
      root.style.removeProperty('--wallpaper-blur')
      delete root.dataset.wallpaper
    }
  }, [backgroundImageId, backgroundTransparency])

  // Settings → pick a background wallpaper. Main opens the OS file dialog, persists the
  // chosen image to the content-addressed store, and returns its id (null = canceled).
  const pickBackground = useCallback((): void => {
    void window.api.background
      .pick()
      .then((ref) => {
        if (ref && IMAGE_ID_RE.test(ref.id)) setBackgroundImageId(ref.id)
      })
      .catch(() => {})
  }, [])

  // (设置快捷键默认 ⌘, — 现经主进程 before-input-event 按可自定义绑定路由,
  //  shortcut:open-settings 订阅在上面;不再在渲染端硬编码,以免与改绑冲突。)

  // E14(2026-08-30 改成按 tab,2026-08-31 改成按 sessionId):以前按 tabId 缓存,但账号是
  // **建会话那一刻**才解析、烧进那段会话的(model-config.ts 的 modelFor / sdkEnvOptions,
  // 和 setModel/setPermissions/toggleMcpServer 不一样,账号没有热切换机制)——项目层account
  // 改绑之后,同一个 tab 只要还在用**同一段**会话,supportedModels() 现查也只会查到旧账号的
  // 目录,这是真实状态,不是 bug。真正该失效的时机是**这个 tab 换了一段新会话**(sessionId
  // 变了:新对话 / 重开 tab),那才是新账号第一次真正生效的时刻。按 tabId 缓存会把上一段会话
  // 问到的单子一直摆到应用重启,按 sessionId 缓存则天然在换会话那一刻失效重新问一次,不用
  // 另外去监听"账号绑定变没变"这种旁路信号。
  const activeTabId = activeTab?.id
  const activeSessionId = activeTab?.sessionId
  /**
   * 「这段会话 + 它绑着的账号」——下面两处"问一次、钉住"的缓存共用的键(2026-09-10)。
   *
   * 为什么不能只用 sessionId:一段会话的账号**会换**了。用户在菜单里选了一个旧账号不认识的
   * 模型时,main 会把这段对话改绑到项目现在那个账号(agent-ipc 的 b 方案),做法是拆掉子进程、
   * 下一轮拿 `resume=<sessionId>` 重建 —— **sessionId 很可能一个字都没变**,而单子和「默认」
   * 行的答案已经属于另一个账号了。键上带账号 id,改绑那一刻两处缓存自动作废、各自重问一次。
   */
  const sessionPinKey = activeSessionId ? `${activeSessionId}:${activeTab?.acctId ?? ''}` : undefined
  // 取数那一步挪到下面 `resolvedMainAccount` 之后了(2026-10-23)—— 没有活会话时也要问一趟,
  // 而那一趟要带账号 id 去挑缓存的桶,这里还拿不到账号。
  // 给下面 composer 用的派生单子:这段会话问出来的真实结果,问不到就是静态兜底。
  //
  // ⚠️ 2026-08-31 用户指出的两个真问题:
  //  ① 「默认」不是永远都算不出来——账号在设置页已经配了「对话」槽位的具体模型名时
  //     (网关账号必须配,§10 第 7 条防呆保证了这一点),那就不是未知数,
  //     `applyConfiguredDefault` 直接从配置现算,不用等会话去问 SDK。
  //  ② 静态兜底不能永远是 `FALLBACK_MODELS`——那是 Claude 订阅命名空间的假设(Opus/Fable/
  //     Sonnet/Haiku 那四个官方 id)。项目绑定切到网关账号之后,这四个 id 在 LLM 网关那边
  //     根本不存在,选中就会在真发消息那一刻 400——和「默认」那一行踩过的是同一类坑。
  //     `fallbackModelsFor` 按账号 kind 分岔,网关账号给它自己的 `modelCatalog`(和设置页
  //     `ModelPickerCell` 同一套判断,不能各写一遍)。
  //  ③ 2026-09-03 用户实测追加:②只修了一半 —— `fallbackModelsFor` 当时挂在 `||` 右边,
  //     只有**没有活会话**时才轮得到它。会话一建起来,问到的那份(`modelRows[modelsKey]`)恒定赢,
  //     而它来自 CLI 自己的内置目录(CLI 从不去问 base URL 的 `/v1/models`),在网关账号下
  //     整张单子都是订阅席位的命名空间。谁说了算的规则挪进 `modelListFor`,整段理由在那儿。
  //  `resolvedMainAccount` 的 projectId 取法和下面 <Composer> 那句一致(tab 自己的项目 →
  //  进程级当前项目),否则这里和 AccountChip 对"这个 tab 现在绑的是哪个账号"会给出不同答案;
  //  `projectList` 当 refreshKey 传进去——项目层账号一改绑,`setProjectList` 换新对象,
  //  这里立刻跟着重新解析,不会停在切之前那个账号的单子上(同一类 bug,和上面 sessionId
  //  缓存那次是两个不同的失效信号,各自对应各自的写入口)。
  //  ⚠️ refreshKey 里还要有 `settingsOpen`(2026-09-03 随 ③ 一起补):③ 之后这颗 picker 的
  //  内容直接来自 `account.modelCatalog`,而那份目录的写入口是**设置页**那颗「刷新模型目录」
  //  ——只听 `projectList` 的话,人刚在设置里把目录拉下来、关掉面板,composer 里还是那张旧
  //  (或者空)单子,得切个 tab 才更新。合成 key 用 useMemo,不能每次渲染现造对象(那是
  //  `[projectId, refreshKey]` 这条 deps 的无限循环)。同 `pinnedModelIds` 那处用的同一个信号。
  //  ⚠️ 2026-09-04 又添了 `usagePollTick`:顶栏那颗用量 pill 换成网关账号时要显示
  //  `Account.usage`(网关花费),而那份数据是**会话结束后 main 进程自己刷新**的
  //  (account-ipc.ts 的 `maybeRefreshGatewayUsageOnTurnEnd`)——renderer 这边不蹭个信号,
  //  这颗 `Account[]` 快照就会停在上一次切项目/开设置页那一刻,花了多少永远慢半拍。
  const acctRefreshKey = useMemo(
    () => [projectList, settingsOpen, usagePollTick] as const,
    [projectList, settingsOpen, usagePollTick]
  )
  // `live` = 这个项目**现在**配的账号(菜单画的是它的单子);`bound` = 这段会话**绑着**的账号
  // (`Tab.acctId`,主进程盖的章)。两者不同 = 项目改绑过、而这段对话还在烧旧账号 —— 下面
  // 「默认」行、去重的 keep、菜单底下那句说明都要这两个答案,一次取数算出来,别各问各的。
  const { ready: accountsReady, live: resolvedMainAccount, bound: boundAccount } = useMainAccounts(
    activeTab?.projectId || projectList.currentProjectId || '',
    activeTab?.acctId,
    acctRefreshKey
  )
  // 项目换过**引擎**的老对话:会话还开着就还在原来的引擎上,新引擎的模型它一个都用不了;不在了,下一句归新引擎。
  const nextEngine: NextTurnEngine = activeTab
    ? nextEngineOf(activeTab)
    : { state: 'same', runtime: activeRuntime, was: activeRuntime }
  // 单子按哪个账号画。还在原来引擎上的那段用它自己的;章是空的(引擎自己的登录)时 `boundAccount` 退回项目
  // 现在的账号,那是另一个引擎的,不能拿来用。
  const onOldEngine = nextEngine.state === 'still' || nextEngine.state === 'asking'
  const tabAccount = !onOldEngine
    ? resolvedMainAccount
    : boundAccount && ENGINES[nextEngine.runtime].accountProtocols.includes(boundAccount.protocol)
      ? boundAccount
      : null
  // 这颗 picker 这一刻看哪一桶单子、什么时候去问:useModelRows.ts。
  // `running` 变一次就重新问:重启后接着聊的旧对话键不变,而它的引擎要到发了话才连上。
  const modelsKey = modelsKeyOf({
    sessionPin: sessionPinKey,
    runtime: activeRuntime,
    accountId: resolvedMainAccount?.id,
    remoteHarnessId: activeEngineRemote ? activeHarnessId : undefined,
    handover: nextEngine.state === 'handover'
  })
  const modelRows = useModelRows({
    // 会话还在不在没问到之前不问单子:问早了会把旧引擎的单子存进新引擎那一格。
    ready: accountsReady && nextEngine.state !== 'asking',
    tabId: activeTabId,
    key: modelsKey,
    accountId: tabAccount?.id,
    runtime: nextEngine.runtime,
    projectId: pid,
    nudge: activeTab?.running === true
  })
  // 单子画的是**项目现在那个账号**的(b 方案:菜单不跟着会话钉住,选中一个这段会话的账号
  // 不认识的模型时由 main 把这段对话改绑过去,见 agent-ipc 的 runTurn)。
  //
  // ⚠️ 2026-10-23 砍掉了外面那层 `applyConfiguredDefault`(以及它里面的去重):它拿账号配置
  //    把「默认」那一行改写成「默认(Sonnet)」并把被借的那行删掉。那是展示层自己合成出来的
  //    一行字,08-31/09-01/09-04/09-10 为它修过四次 bug(答错问题、命名空间对不上、
  //    现付 vs 钉住、重复行),每次都是"编出来的东西和真相对不上"。现在真单子一个字不改。
  //    代价认了:订阅账号留空时「默认」那一行就是 SDK 自己的 `Default (recommended)`,
  //    不再告诉你它此刻解析成谁 —— 那句话本来也会随席位额度变,不是个稳定的事实。
  const models = modelListFor(tabAccount, modelsKey ? modelRows[modelsKey] : undefined, nextEngine.runtime)
  /**
   * 模型菜单底下那句话 —— 只有「这段对话绑的账号 ≠ 项目现在配的账号」时才有。
   *
   * 没有它的话 b 方案是**看不见**的:菜单画的是新账号的单子,而 chip 上写着旧账号,人只会觉得
   * 这两处自相矛盾(2026-09-10 用户报的正是这个观感)。说清楚"选下面这些会把这段对话切过去"
   * 之后,那颗蓝点和这张单子就讲得通了。
   */
  const modelNote =
    nextEngine.state === 'still'
      ? `这段对话还开在 ${engineLabel(nextEngine.runtime)} 上。项目现在用的是 ${activeEngineLabel},新开一段对话就会用上。`
    : nextEngine.state === 'handover'
      ? `这段对话之前是用 ${engineLabel(nextEngine.was)} 聊的,${activeEngineLabel} 读不到它的上下文,下一句会是一段新的对话。想接着原来的聊,把项目的引擎换回 ${engineLabel(nextEngine.was)}。`
    : nextEngine.state === 'same' && boundAccount && resolvedMainAccount && boundAccount.id !== resolvedMainAccount.id
      ? `这段对话绑在「${boundAccount.name}」。选一个它没有的模型,就会当场改用项目现在绑的「${resolvedMainAccount.name}」(之前聊的都还在)。`
      : undefined
  /**
   * 「跟随默认」(`tab.model === ''`)实际发出去的模型:设置里「对话」槽位 —— `agent.ts` 的
   * `model || modelFor('main')`,账号取这段会话**绑着**的那个(没有会话时 `boundAccount` 就是
   * `live`,和 `modelFor` 在建会话那一刻解析的同一个)。picker 拿它在单子里选中对应那一行,
   * 单子和「默认」行的文案不动(见 `configuredDefaultRow`)。订阅账号没配 = 交给 CLI,这里是空。
   */
  const modelDefaultId = (nextEngine.state === 'same' ? (boundAccount ?? resolvedMainAccount) : tabAccount)?.models.main?.trim() || undefined

  /**
   * ⚠️ 2026-08-31 用户实测抓到的真 400:`API Error: 400 … Invalid model name passed in
   * model=claude-opus-5`——账号已经切到网关(配的是 `tencent/hunyuan-2.0-thinking-20251109`),
   * env/token 确实带着到了网关(400 是网关自己回的),但发出去的 `model` 却是
   * Claude 官方 id。根因不在账号解析:`tab.model` 这个**显式覆盖**本身是陈旧的——
   * `agent.ts` 的 `model: model || modelFor(...)` 第一支只要非空就直接用,`modelFor` 和
   * `modelUnconfiguredWarning` 那道防呆闸压根摸不到(它们只在**没有**显式覆盖时才会被问到)。
   * 陈旧覆盖的来源不止一种(用户在这个 tab 换账号前手动点过「Opus」/`resumeSessionInNewTab`
   * 的 `inherit` 从分叉、改写重发、"继续对话"里带过来的旧模型),不值得挨个补——统一在这儿
   * 收口:一个新会话要建之前(`activeSessionId` 还没有,下面 `models` 就是配置现算的静态单子,
   * 不是活会话确认过的),这个 tab 钉着的显式模型如果不在网关账号自己的目录里,大概率就是
   * 切账号之前留下的旧钉,清掉回退到"跟随账号默认"——比让它原样发出去、在真请求那一刻 400 强。
   * 只对**网关**账号做这个检查:订阅账号的 Claude 官方 id 换个订阅账号也大概率还认得,
   * 误伤的代价比网关这边"目录不认就必 400"轻得多。
   */
  useEffect(() => {
    // 会话已经建了,那份 model 已经被建会话那一刻的账号认过,不该再回头改 —— 除非下一句要换引擎开新的。
    if (!activeTab || (activeSessionId && nextEngine.state !== 'handover')) return
    const cur = activeTab.model
    if (!cur) return
    if (resolvedMainAccount?.kind === 'gateway') {
      if (!resolvedMainAccount.modelCatalog?.items.length) return // 目录还没拉到,没法判断,别误伤
    } else {
      // 引擎自己的登录:要真单子到手了才判。Claude 这边还要认不出是 Claude 的模型才算(换订阅席位不误伤)。
      if (!modelsKey || !modelRows[modelsKey]) return
      if (activeRuntime === 'claude-code' && isKnownClaudeModel(cur)) return
    }
    if (models.some((m) => m.id === cur)) return // 这个 id 在当前账号的单子里,站得住
    const tabId = activeTab.id
    const acctName = resolvedMainAccount?.name ?? ownLoginName(activeRuntime)
    patchTab(tabId, (t) =>
      t.model !== cur
        ? t // 这段 effect 跑的时候 tab 又变了(比如切到别的会话),别拿旧值覆盖新状态
        : {
            ...t,
            model: '',
            items: [
              ...t.items,
              {
                id: idCounter.current++,
                kind: 'notice',
                level: 'warn',
                text: `账号已经切到「${acctName}」,之前钉着的模型「${cur}」这个账号的目录里没有,已经改回跟随账号默认——直接发消息,或者重新选一个模型都行。`
              }
            ]
          }
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab?.id, activeTab?.model, activeSessionId, nextEngine.state, resolvedMainAccount, models])

  // Account usage (plan rate-limit windows) for the titlebar bar: poll periodically.
  // 实现在 useAccountUsage.ts;**调用点刻意留在这里** —— 挂载期 effect 按声明顺序跑,
  // 挪到上面声明区会让 getUsage(冷启动时 = 现起一段 idle SDK 会话)抢在中间几十条 effect 前面。
  useUsagePolling(usagePoll, claudeUsageWanted)

  // Refresh usage right after a turn ends (utilization just changed).
  //
  // 跟的是「哪些 tab 在跑」的集合,不是一个 anyRunning 布尔:后台 tab 跑完时要认出**是它**跑完了
  // (旧代码在这里取 activeId 那个 tab 的标题 → 通知挂着另一段对话的名字,而这恰恰是最需要这条
  // 通知的场景)。同一次渲染里结束多个也各记一条。
  const runningKey = tabs
    .filter((t) => t.running)
    .map((t) => t.id)
    .join(',')
  const prevRunningRef = useRef<Set<string>>(new Set(tabs.filter((t) => t.running).map((t) => t.id)))
  // 引擎自己的额度(Codex):按当前项目问;有 tab 开跑 / 跑完就重问一次(额度推送在跑的时候到)。
  const engineUsage = useEngineUsage(pid, `${activeHarnessId}:${resolvedMainAccount?.id ?? 'own'}`, usageFrom === 'engine', runningKey)
  /** 用量条认的那个账号。刚给项目换完引擎那一下账号表还没跟上 —— 协议对不上当前引擎的不能拿来画。 */
  const usageAccount =
    resolvedMainAccount && ENGINES[activeRuntime].accountProtocols.includes(resolvedMainAccount.protocol) ? resolvedMainAccount : null
  useEffect(() => {
    const now = new Set(tabs.filter((t) => t.running).map((t) => t.id))
    const finished = [...prevRunningRef.current].filter((id) => !now.has(id))
    prevRunningRef.current = now
    if (finished.length === 0) return
    if (claudeUsageWanted) refreshUsage()
    // A turn just finished: the session's JSONL now has content (and possibly a fresh
    // AI title/tags), so refresh history — a brand-new conversation shows up here without
    // waiting for a manual tab switch, and the reconcile effect adopts any new title.
    loadSessions()
    // 焦点在预览 / 秘书 view 里也算看得见(windowActiveRef,见 main/window-active.ts)。
    const focused = document.hasFocus() || windowActiveRef.current
    for (const id of finished) {
      const t = tabs.find((x) => x.id === id)
      // 你自己把这个 tab 关掉了(它就是这样从"在跑"里消失的)—— 不必再回来通知你它完成了。
      if (!t) continue
      // 这个下降沿是**整理记忆的收尾**,不是一轮干完了(自动压缩发生在一轮中间,而它必须清
      // running 才不会把输入框卡住 —— 判据的另一头在 chat-log.ts 的 busy 分支)。她马上就
      // 接着干,所以既不弹横幅也不记通知。上面的 loadSessions/getUsage 照常跑:压缩确实改变了
      // 用量,而那两件事重复做没有代价。
      if (t.endedByCompact) continue
      const ok = !turnFailed(t.items)
      // 同理:正常收尾但子代理 / 后台命令还在跑 ⇒ 她只是交回话筒等回报,不是做完了。
      // 叫醒她的那一轮结束时(后台已清零)才报。判据见 notices.ts 的 turnEndIsFinal。
      if (!turnEndIsFinal(ok, bgCountOf(t))) continue
      // 「这一轮」的名字 —— 横幅和 🔔 两个出口共用它(main 侧那一套的渲染层对应物,见
      // main/notify-event.ts)。有了它,你点掉横幅之后 🔔 里同一轮那条自己变灰,不必再点第二次。
      //
      // `startedAt` 就是这一轮的身份:它在开跑那一刻盖下(见下面 `startedAt: Date.now()`),
      // 同一个 tab 下一轮会换一个 ⇒ 上一轮的「点过了」不连坐。取不到时退回现在时刻 ——
      // 那只是少了一次跨出口关联,不该因此整条通知不发。
      const eventKey = `chat:${id}:turn:${t.startedAt ?? Date.now()}`
      // Notify when work finishes while the window is in the background (long builds).
      //
      // 标题用**会话名**,不是写死的 'Selena':横幅本来就顶着应用名,再写一遍等于整条横幅
      // 一个字都没说清是哪段对话完成了 —— 而这条通知恰恰是在你没看着的时候发的。
      // 正文也照实说成功/失败(此前无论跑没跑成都写「已完成」),点开回到**那条**对话。
      if (!focused) {
        window.api.notify.show(
          t.title ?? '对话',
          ok ? '本轮已完成' : '出错了,去对话里看看',
          { kind: 'chat', tabId: id },
          eventKey
        )
      }
      // 通知只记"你当时没看到的"和"没跑成的"—— 判据见 notices.ts 的 turnEndNotice。
      // ⚠️ 这两个出口**不是同生同灭的**:横幅只在你没看着时弹,而 🔔 这条还会在"跑失败了"
      // 时记(哪怕你正看着)。所以这里不能改写成"一个函数两件事一起干",只能共用 key。
      const n = turnEndNotice({
        title: t.title,
        ok,
        wasActive: id === activeId,
        focused,
        durationMs: t.startedAt ? Date.now() - t.startedAt : null
      })
      if (n) pushNotice(n.title, n.body, n.level, undefined, eventKey)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningKey])

  // ⑥ Mirror the in-app unread-notice count (the 秘书 bell) onto the dock/taskbar badge, so
  // "有事要你处理" is visible even when Selena is backgrounded.
  // 铃铛和这里现在是**同一个数**(badgeCount:未读且 warn 以上)。角标灭的方式有两条:
  // 纯记账那些一打开面板就清掉;真要你办的那些要等那件事本身被办掉(notices.ts 的
  // markSeen / resolveHandled)—— 瞄一眼不算办完。
  // ⚠️ 上面「同一个数」自 UX-1(2026-11-07)起**只对这里报上去的这一半成立**:主进程会再加上
  //    「停在卡上等你的对话条数」(权限卡 / 提问 / 方案确认)再写 Dock(main/dock-badge.ts),
  //    🔔 自己的数不变。那一半**刻意不在这儿算**:同一轮修复的第一版是在这里把标签上的等待数
  //    加进来,复核实测推翻 —— 最后一扇窗关掉后卡在手机上答掉,没有渲染层再报,Dock 挂着幽灵数。
  useEffect(() => {
    window.api.notify.setBadge?.(unreadBadge)
  }, [unreadBadge])

  // 新对话被创建(点「＋」、快捷键、或历史「继续」——任何入口)时,光标自动落到输入框。
  // 用「tab 新增事件」驱动,而不是绑在某个按钮的 onClick 上。
  const knownTabIdsRef = useRef<Set<string>>(new Set(tabs.map((t) => t.id)))
  useEffect(() => {
    const known = knownTabIdsRef.current
    const hasNew = tabs.some((t) => !known.has(t.id))
    knownTabIdsRef.current = new Set(tabs.map((t) => t.id))
    if (hasNew) requestAnimationFrame(() => inputRef.current?.focus())
  }, [tabs])

  /**
   * 顶到时间线**真正的**底。
   *
   * ⚠️ 这里原先是 `logEndRef.current?.scrollIntoView({ block: 'end' })`(末尾一个空 div 哨兵),
   *    三处「去最新」各调一次。实测它**每次都差 15px**:哨兵是 `.chat__log` 的最后一个子节点,
   *    而 `.chat__body` 自己还有 16px 的 `padding-bottom`(继承 `.pane__body`)——
   *    `scrollIntoView` 把哨兵对齐到内容边缘就停了,那 16px 内边距一次都露不出来。
   *    于是末尾那个元素的下边框**贴死**在会话区可视下沿上(实测只剩 1px):圆角和
   *    `box-shadow` 被切掉,而"还能再往下滚 15px"这件事人是看得见的 —— 那正是用户报的
   *    「权限卡默认显示不全,底部有一点未显示出来,要下滑一下」。⚠️ **不是** focus() 隐式滚动
   *    跨过 48px 吸底阈值那条推断:实测剩余量是 15px,吸底态压根没被解除。
   *
   * 写 `scrollTop = scrollHeight` 就没有这个偏差(浏览器自己夹上界)。这也正是下面那套
   * RO/MO 心跳 `settle` **刻意**用的写法 —— 它注释里给的理由是"哨兵可能还没挂上"
   * (它在 `empty ? 灵感 : 哨兵` 的 else 分支里),现在多一条:两种写法落点差 15px,
   * 谁最后跑决定了看起来对不对。所以哨兵整个删掉,只留这一种机制。
   */
  const toBottom = (): void => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    // 不能拿 `el.scrollTop` 当底:它带小数(Retina 上 80900.5),下面比的是取整过的 80900,
    // 一比就成了"总高变矮了",人在输入框里按 ⌥V 当场被拽回底部。
    pinnedMaxRef.current = el.scrollHeight - el.clientHeight
    nudgedRef.current = false
  }
  /** 人正往上滚时,来了新内容先不贴底。`toBottom` 只读 ref,拿第一次渲染那份就行。 */
  const [tail] = useState(() =>
    followHold(
      () => stickRef.current,
      toBottom,
      () => bottomMoved(scrollRef.current, pinnedMaxRef.current),
      (on) => wheelDeaf(scrollRef.current, on)
    )
  )
  /**
   * 贴不贴底照**实际几何**现算一次,并把可渲染副本(按钮显隐)同步过去。
   *
   * 三处都要它:滚动事件里、切回来落位之后、待办销账之后 —— 后两处以前是"照记忆里那个
   * bool 设",于是"记的时候贴底、放回去之后其实早就不在底上了"这一路会带着一个假的吸底态,
   * 下一个 token 就把人拽走。
   */
  const syncStick = (): boolean => {
    const el = scrollRef.current
    if (!el) return stickRef.current
    const stick = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    stickRef.current = stick
    if (stick) pinnedMaxRef.current = el.scrollHeight - el.clientHeight
    setAwayFromBottom(!stick)
    return stick
  }
  /** 切回来,摆到上次读到的那一格上;那一格不在 DOM 里就什么都不做、返回 null。 */
  const landOn = (el: HTMLElement, memo: ChatScrollMemo): number | null => {
    landingRef.current = memo.gap >= 48
    const left = holdAt(el, memo)
    if (left === null) landingRef.current = false
    else if (memo.gap < 48) syncStick()
    else {
      stickRef.current = false
      setAwayFromBottom(true)
    }
    return left
  }
  /** 把记着的那一格按在原处(`applyChatAnchor`)。摆准了,`top` 跟着换成现在这个坐标下的。 */
  const holdAt = (el: HTMLElement, memo: ChatScrollMemo): number | null => {
    const left = applyChatAnchor(el, memo)
    if (left === null || Math.abs(left) >= 1) return left
    scrollMemoRef.current.set(stateRef.current.activeId, { ...memo, top: el.scrollTop })
    if (el.scrollHeight - el.scrollTop - el.clientHeight >= 48) landingRef.current = false
    return left
  }
  // Auto-scroll to the newest content ONLY when the user is already near the bottom,
  // so scrolling up to read history isn't yanked back while the AI keeps replying.
  const onLogScroll = (e: React.UIEvent): void => {
    const el = scrollRef.current
    const key = pageDirOf(e.nativeEvent)
    if (key) {
      tail.page(key)
      nudgedRef.current = key < 0
      landingRef.current = false
    }
    // 正在往回落位的那几帧不记账也不重算贴底态:那时候的 scrollTop 是 settle 写的中间值
    // (内容还没长够,先顶在当前的底),照它记会把这条对话的记忆覆盖成"贴底"。
    if (el && !scrollRestoreRef.current) {
      const was = scrollMemoRef.current.get(activeId)
      const free = Date.now() >= manualJumpUntilRef.current && !expandSettling.has(el)
      // 惯性里翻的屏、只往上挪了两三行的:上方新挂的行变了高就把差额补上。滚动事件和 `settle()` 谁先
      // 看见这次变高说不准,两边都要补,先补的那边记了账,另一边量出来就是 0。
      if (was && !key && free && (tail.paged() || nudged(el, was))) carryChatAnchor(el, was, tail.paged())
      // 吸着底时离底忽然过了 48px,先分清是人翻上去的、还是**内容高度自己变了**;后者补吸一次,
      // 吸底态不动。scroll 事件比写 `scrollTop` 晚一帧才派发,这中间内容照样在动,只看离底多远会
      // 当场解除吸底,此后再没人跟底 —— 用户 2026-12-24 报的「点回到最新,差一点不到底」
      // (e2e/chat-jumplatest-probe.mjs)。高度自己变有两种样子:
      //   · 长高:她又出了一段字、新挂上的行从 80px 估值换成真高 ⇒ 离**上次的底**仍不到 48px;
      //   · 先缩后长:换窗口那一下总高变矮,浏览器把 `scrollTop` 夹下来,工具卡的「展开全部」脚
      //     随后又把它撑高 ⇒ 底比上次靠上,而人没碰过。人正滚着时不能这么认:往上翻也会换窗口、
      //     也会让总高变矮。
      // `settle()` 让路的那两种时候(手动跳转在飞、拖选扩容在补偿)这里同样不写 scrollTop。
      // 总高差 1px 不算变矮:内容高度带小数时,同一份内容滚到不同位置,取整出来就会差 1。
      const max = el.scrollHeight - el.clientHeight
      // 刚发了话、刚点「回到最新」,先前那一甩的惯性还没停:只要离了底就按回去。这时按了翻屏键就是要走,
      // 不拦(上面那句 `tail.page` 已经把 `homing` 收了)。
      const moved =
        stickRef.current &&
        free &&
        (tail.homing()
          ? max - el.scrollTop > 1
          : max - el.scrollTop >= 48 &&
            ((pinnedMaxRef.current - el.scrollTop < 48 && !tail.holding()) ||
              (max < pinnedMaxRef.current - 1 && Date.now() - handAtRef.current > HAND_QUIET_MS)))
      if (moved) toBottom()
      // 反过来的一种:人翻上去了,是底自己追上来的(见 `sunk`)。摆回刚才看着的那一格;那一格本来就在底上的话,
      // 摆完还是贴底,照旧跟着。
      const back = !!was && free && sunk(el, was)
      if (back) holdAt(el, was)
      const held = back && landingRef.current
      // 人正往上滚、离**上次的底**还不到 48px:还算吸着,欠的那次等他停手再补。这时照离底多远现算的话,
      // 刚来的那段字也算进去了 —— 只蹭了十几 px 也会就此不跟最新。
      const kept = stickRef.current && tail.holding() && pinnedMaxRef.current - el.scrollTop < 48
      const stick = !held && (kept || syncStick())
      // 记住这条对话停在哪,切走再切回时照着放回去(见 activeId 那个 effect)。
      // 记的是**顶边压着的那一格**;`top` 只在那一格还没挂上来时当临时落点用。
      if (!held) scrollMemoRef.current.set(activeId, chatMemo(el))
      // 一贴回底就算「都看过了」:基线归位,角标清零。
      if (stick) {
        seenMsgRef.current = saidCount(itemsRef.current)
        setUnread(0)
      }
    }
  }
  /**
   * 人已经翻离了底,可新挂上的那些行从 80px 估值换成真高,总高一缩,底自己追上来了(缩得狠的,浏览器还会把
   * `scrollTop` 夹到新的底上)。这不是人翻回来的 —— 照几何认就又吸住了,长对话里往上翻一屏等于没翻。
   *
   * 认法:没吸底、位置也没往下走,离底却进了 48px。不能只认"正好夹在底上":她正说着话时轻扫触控板,一小格一小格
   * 地停在离底十几到四十几 px,下一个字就把人拽下去。
   */
  const sunk = (el: HTMLElement, was: ChatScrollMemo): boolean =>
    !stickRef.current &&
    el.scrollHeight - el.clientHeight - el.scrollTop < 48 &&
    el.scrollTop <= was.top &&
    handAtRef.current !== Infinity // 鼠标按着(拖滚动条、拖选)时位置归手管
  /**
   * 还算贴着底、但人刚用翻屏键往上挪了两三行,而且底下一个字没多:高度是在眼前这一格**上方**变的
   * (换了窗口,估高换成真高)。这不是新内容,别把人按回底上。
   */
  const nudged = (el: HTMLElement, memo: ChatScrollMemo): boolean =>
    stickRef.current && nudgedRef.current && memo.gap > 1 && Math.abs(chatBelow(el, memo)) <= 1
  /**
   * 滚轮没停就按了翻屏键的:窗口一换完当场把高度差补上,不等 `settle()`。等到下一帧的话,中间又滚了几格,
   * 总高缩了、浏览器把位置夹到底上的那一截就和滚掉的混在一起,分不开。
   */
  const onChatWindow = useCallback((): void => {
    const el = scrollRef.current
    const id = stateRef.current.activeId
    const memo = scrollMemoRef.current.get(id)
    if (!el || !memo || !tail.paged() || scrollRestoreRef.current || Date.now() < manualJumpUntilRef.current || expandSettling.has(el)) return
    carryChatAnchor(el, memo, tail.paged())
    scrollMemoRef.current.set(id, chatMemo(el))
  }, [tail])
  /** 点右下角的键、⌥> 到末尾:回到最新,并重新吸底(之后的新内容继续自动跟)。 */
  const jumpToLatest = (): void => {
    stickRef.current = true
    manualJumpUntilRef.current = 0 // 上一跳给自己留的让路期作废:不然这几百毫秒里新长高的那些没人跟
    handAtRef.current = 0 // 刚滚完就点是常态:那记滚轮的余温不能再算作"人正往上翻"
    tail.drop()
    landingRef.current = false
    scrollRestoreRef.current = null // 人明确要去最新,把还没落位的「回原处」待办作废
    scrollMemoRef.current.delete(activeId)
    seenMsgRef.current = saidCount(itemsRef.current)
    setUnread(0)
    setAwayFromBottom(false)
    // 直接跳,不做平滑滚动:历史可能有几万像素,而且流式内容会在动画途中长高,
    // 平滑滚动的目标点是按点击那一刻算死的,滚完反而落不到底。
    toBottom()
  }
  /**
   * `TurnHud` 的 `gotoSec`(⌖/▲/▼)每次起一段/续一段 `scrollIntoView` 飞行之前调一次——
   * 把 `manualJumpUntilRef` 推到"现在 + `MANUAL_JUMP_SETTLE_MS`",让下面吸底 effect 的
   * `settle()` 这几百毫秒整个让路(同 `pressing`/`wheeling` 那两条先例,见 `manualJumpUntilRef`
   * 的头注——不让路的话,`gotoSec` 粗调 scrollTop 触发的虚拟化窗口换页会被那段"按住旧记忆"
   * 的兜底在它自己的轮询抓到目标之前就抢先拽走)。
   */
  const onManualJump = useCallback((): void => {
    landingRef.current = false
    manualJumpUntilRef.current = Date.now() + MANUAL_JUMP_SETTLE_MS
  }, [])
  const jumpToLatestRef = useRef(jumpToLatest)
  jumpToLatestRef.current = jumpToLatest
  const onLatestStable = useCallback(() => jumpToLatestRef.current(), [])
  // 会话翻页(默认 ⌃V / ⌃⇧V,设置→快捷键可改)。它改的是 scrollTop,所以上面的
  // onLogScroll 会跟着跑并解除吸底 —— 往上翻不会被下一个流式 token 拽回来。
  useEmacsPaging(scrollRef)
  // ⚠️ 这里原来有一个 effect,专门在内容/清单/窗口尺寸变化时重跑 `measureTodoFloat`
  //    (滚动那一路走 onLogScroll)。A 组一起删了:导航条的心跳走 `watchPark`,
  //    scroll / resize / ResizeObserver / MutationObserver 四个源它自己都收,
  //    而且是**每个滚动容器一套**、rAF 合成一次,不用外面再挂一份。
  // 切回一条对话时,回到**你上次把它停在的地方** —— 准确说是回到你离开时视口顶边压着的
  // 那一条消息。没有记录(第一次打开)才跳到最新。原先是无条件吸底 —— 于是往上翻着读历史时
  // 切一下标签,位置就没了。
  //
  // ⚠️ 2026-08-31 起,**离开时贴着底的也照这条走**(用户拍板)。以前那一支是"贴底的切回来
  //    跟到最新",而这期间她可能又说了好几段:人回来看到的是一屏没读过的话,中间跳掉的那几段
  //    要自己往回找。现在一律停在离开时那一屏,新说的那几段算未读 —— 右下角那颗「回到最新」
  //    带着角标就在那儿,想跟到最新点一下,一步。
  //
  // 未读角标照旧清零并归位基线:人已经回到这条对话了,红点的使命结束,和停在哪无关。
  // 必须排在下面那个吸底 effect **前面**:effect 按声明顺序跑,切换那一帧要是先跑下面那个,
  // 它读到的还是上一个对话留下的 stickRef / 未读基线 —— 会闪一下别人的角标。
  useEffect(() => {
    tail.drop() // 还没停的那一滚是冲着上一条对话去的
    nudgedRef.current = landingRef.current = false
    seenMsgRef.current = saidCount(itemsRef.current)
    setUnread(0)
    // ⚠️ 上一条对话切走前可能没等到收敛、也没等到下面那个 3s 兜底(cleanup 只清了定时器,
    //    没清这个 ref)——这里若不管,它还攥着**别的标签**的待办不撒手。留着的话下面 settle()
    //    会拿它的 row 去当前这条对话的 DOM 里现查:两条会话各自的 id 都从 1 起数,同一个
    //    row 值往往两边都查得到,张冠李戴还不会报错,静默地把这条会话按另一条的位置摆过去
    //    ——2026-09-01 那个「切回来变成更早的位置」正是这么来的。待办这个概念只该属于
    //    「当前正在等它落位的那条」,换了标签就不该再替它扛着。
    if (scrollRestoreRef.current && scrollRestoreRef.current.tab !== activeId) scrollRestoreRef.current = null
    // 默认不憋:常驻那条路(下面 `left !== null`)和"这条没有记忆"那条路都不挂待办,一帧就位。
    // 只有真挂上待办的那一支才会把它翻真 —— 同一次 effect 里两次 setState 会被 React 合并,
    // 落到的是后写的那个 true,不会闪。
    setRestoreHold(false)
    const memo = scrollMemoRef.current.get(activeId)
    const el = scrollRef.current
    let bail: ReturnType<typeof setTimeout> | undefined
    if (memo && el) {
      // 常驻着的那条对话:时间线本来就在 DOM 里(只是 display:none),一帧就能落位。
      const left = landOn(el, memo)
      if (left === null) {
        // 那一格不在 DOM 里(被常驻集淘汰过、正在重新挂)—— 先按像素落一次,别让人先闪一屏
        // 几百条之前的历史;越界不用自己算死,夹一下上界就行。`row` 是空的(记账那一刻这条
        // 对话一格都没有 —— 空会话那一屏也能滚)就不挂待办,它永远对不上,挂着只会陪着
        // observer 空转、跟这期间任何一次程序滚动抢方向盘。
        el.scrollTop = Math.max(0, Math.min(memo.top, el.scrollHeight - el.clientHeight))
        if (memo.row) {
          scrollRestoreRef.current = { tab: activeId, memo, tries: 0 }
          setRestoreHold(true) // 淡入先憋着,等落位(见 restoreHold 的头注)
          // 兜底:observer 万一一次都不回调(那一格真的再没出现过),待办不能一直挂着 ——
          // 它挂着的期间 onLogScroll 是不记账的,等于把这条对话的记忆冻住了。
          bail = setTimeout(() => {
            scrollRestoreRef.current = null
            setRestoreHold(false)
            syncStick()
          }, 3000)
        }
      }
      // ⚠️ `left !== null` ⇒ 那一格已经在 DOM 里,**不挂待办**——即使这一帧摆的还不够准
      // (失败工具卡的「展开全部」footer 走 ClampBody 自己的 ResizeObserver,它挂载时如果这条
      // 会话正藏着,`scrollHeight` 读到 0,先判成「不用裁」,真正显示出来才迟一拍纠偏,长胖
      // 几十像素,不跟这一帧同步),下面 settle() 里"没有待办也照样按住记忆里那一格"那段会
      // 接着管。挂了待办的话,它收账前 onLogScroll 一直不记账——2026-09-01 那次改成"只要有
      // row 就挂"扛了太久,反而把切完标签之后紧跟着的一次真实滚动(比如这里 e2e 用的
      // `scrollTo`)悄悄吞掉,memo 停在旧值上,下次再切回来就落到更早的位置——待办这个概念
      // 只该覆盖"那一格还没进 DOM"这一种情况,不该覆盖"进了但可能还要再长几拍"。
      //
      // 离开时贴着底的,回来贴不贴照**实际几何**算,不照记忆:这期间什么都没长的话,人此刻
      // 仍然在底上 ⇒ 照旧跟着流式滚(那正是 L2 守的);长了几段就自然解除吸底。
      if (left === null) syncStick()
    } else {
      stickRef.current = true
      scrollRestoreRef.current = null
      toBottom()
    }
    return () => {
      if (bail) clearTimeout(bail)
    }
  }, [activeId, tail])
  useEffect(() => {
    if (stickRef.current) {
      tail.follow()
      seenMsgRef.current = saidCount(itemsRef.current)
      setUnread(0)
    } else {
      // 人在上面读历史,新来的内容记成「未读」——只数 AI 又开口说的段落,见 saidCount。
      setUnread(Math.max(0, saidCount(itemsRef.current) - seenMsgRef.current))
    }
    // 按钮显隐照**实际几何**算,而不是照 stickRef:两者会短暂对不上。
    const el = scrollRef.current
    if (el) setAwayFromBottom(el.scrollHeight - el.scrollTop - el.clientHeight >= 48)
  }, [activeTab?.items, activeTab?.perms, activeTab?.asks, activeId, residentIds, tail])
  /**
   * 吸底做成**容器自己的性质**,而不是在若干 effect 里各打一枪。
   *
   * 上面那两枪都可能打空:时间线是**分批**进 DOM 的,而"什么时候进"由好几个条件合起来决定 ——
   * 常驻集(residentIds,state,下一帧才有)、以及 `empty` 里那条 `visibleTabs.some(...)`
   * (要等**项目列表**从主进程回来,那条对话的 projectId 才落进可见集)。effect 的依赖列表里
   * 只有前者,于是"项目解析比对话内容晚到"这一序时,最后一次 effect 跑完时容器还是空的
   * (实测:items=24 而 DOM 里 msgs=0),此后**没有任何依赖再变** ⇒ 永远停在最顶上。
   * 这就是"重启后打开旧对话停在最顶上"那个老毛病的真身,也是 e2e 的 J 组时红时绿的成因。
   *
   * 所以不再往依赖列表里补第三个条件(下一个门出现时还会漏),改成盯**几何**:
   *   · MutationObserver —— 子节点进来了(时间线终于挂上)
   *   · ResizeObserver   —— 子节点长高了(markdown/图片/字体各有各的时机)、或容器自己变高
   * 只要此刻还处在吸底态就再吸一次 —— 走 `toBottom()`,也就是 `scrollTop = scrollHeight`。
   * 这里原本特意点明"**不是** `logEnd.scrollIntoView()`":末尾那个哨兵自己也在还没挂上的
   * 分支里,打空的正是它。那个哨兵现在整个删了(它还差 15px,见 `toBottom` 的头注),
   * 于是全 app 只剩这一种"去底部",两种写法落点不一致那个坑也一并没了。
   * 人往上翻历史时 stickRef 为假,这里一下都不动。
   *
   * 「切回原位」走的是同一条通道,但分两段:
   *
   *   1. **那一格还没进 DOM**(被常驻集淘汰过、正在重新挂,见 L3)—— 挂成 `scrollRestoreRef`
   *      这个待办,每次回调都再找一次,找到即销账(下面第 2 步接手),找不到就先顶到当前的底,
   *      免得停在最上面闪一屏几百条之前的历史;`tries` 是兜底,万一那一格**永远**不出现
   *      (历史被 compact 掉了),别让待办一直挂着——它挂着的这段时间 `onLogScroll` 是不
   *      记账的(见其头注),挂太久会把切完标签之后紧跟着发生的真实滚动悄悄吞掉。
   *   2. **那一格已经在 DOM 里**(不管当帧摆得准不准)—— **不挂待办**,直接靠下面这段
   *      "没有待办也照样按住 `scrollMemoRef` 里记的那一格"兜底。
   *
   * ⚠️ 2026-09-01 改的:第 2 步以前也走"待办 + tries/残差判定"那一套,先后踩过两个坑——
   *    · 摆到位就销账:失败工具卡的「展开全部」footer 由 `ClampBody` 自己的 ResizeObserver
   *      才补上(它挂载时如果这条会话还藏着,`scrollHeight` 读到 0,先判成「不用裁」,真正
   *      显示出来才迟一拍纠偏、长胖几十像素),不跟这一帧同步。当时摆的那一下看着"已经对上"
   *      只是巧合(纠偏还没到),一销账,后面这一拍补偿就没人接得住。
   *    · 改成摆到位也不销账、指望后面 observer 再回调时接住那一拍——结果待办活得太久:
   *      `onLogScroll` 冻结的这段时间里,任何一次真实滚动(包括这个探针用的 `scrollTo`,
   *      也包括应用里非 wheel/键盘触发的程序滚动)都被吞掉,`scrollMemoRef` 停在旧值上,
   *      下次再切回来就落到更早的位置——待办这个概念只该覆盖"那一格还没进 DOM"这一种
   *      情况,一旦进了 DOM,后面还要不要再摆,该交给下面这段"随时按住最新记忆"的兜底,
   *      而不是继续攥着一个会挡住记账的待办。
   *
   * 下面这段兜底(没有待办、也不吸底时)每次 RO/MO 回调都把 `scrollMemoRef.current.get(activeId)`
   * 重新按一遍:后面不管什么原因长高(ClampBody 那一拍、markdown/图片各自的加载时机),
   * 只要这条对话还没被翻页 / 记忆还没更新,这里就接着按回同一格;真滚动一次,`onLogScroll`
   * 会先把记忆更新成新位置,这里按的永远是"当下最新记的那一格",不会跟手抢。
   *
   * "跟用户的手抢滚动条"这件事不靠这个兜底防 —— 直接听 wheel/pointerdown/keydown:
   * 人一动手,第 1 步那个待办当场作废。
   *
   * ⚠️ 2026-09-16 补的另一半:`giveUp` 只作废**第 1 步**那个待办,而第 2 步这段"随时按住最新
   *    记忆"在人**按着鼠标**的整段时间里照样每次回调都摆一次 —— 用户报的「拖动选择文字,实际
   *    选中的范围要大得多」最后就落在这儿。完整的一条链是:长会话拖选 ⇒ 虚拟化临时扩容成全量
   *    (chat-views.tsx 的 `selectExpand`)⇒ `.chat__log` 高度大变 ⇒ 这个 RO 回调 ⇒ 这一段按
   *    **旧**记忆把 scrollTop 拽回去,恰好把 chat-views 那边刚补好的锚点补偿整个撤销。实测
   *    (`e2e/chat-virtualize-selectfight-probe.mjs` 拦截 scrollTop 的 setter)三次写入清清楚楚:
   *    `fix` 48577→49008、`fix` 49008→52216(补对了),然后 `applyChatAnchor` 52216→49008。
   *    上面那句"真滚动一次 `onLogScroll` 会先把记忆更新成新位置"对**人**的滚动成立,对**程序**
   *    写 `scrollTop` 不成立:scroll 事件是下一帧才派发的,RO 回调抢在它前面,拿到的还是旧记忆。
   *    所以规则和头注里那句话对齐 —— 人的手还按在上面时,这一段也停手。
   *
   * ⚠️ 2026-09-20 补的第三条腿:上面两条(`pressing`/`want.tab` 那两处停手)全靠 `pointerdown`
   *    判"人手在动",但触控板两指滚动**只发 `wheel`,不发 `pointerdown`**——`pressing` 全程是
   *    false。用户报的「光标停在正文中间,轻轻滑动页面抖动、用力快滑才能滚」,即使会话已经
   *    停止输出也复现:长会话开着虚拟滚动(chat-views.tsx 的 `virtualize`)时,`scroll` 事件本身
   *    就会经 `vpScrollTop` 触发窗口重算、在边界挂/卸行,这个挂卸被下面的 RO/MO 逮到 ⇒ 触发
   *    `settle()` ⇒ 竞态条件和 2026-09-16 那次一样成立(RO 回调抢在 `scroll`/`onLogScroll`
   *    前面,摁回去的是滚动前的旧记忆)。轻滑:每一小步位移都被下一次回调摁回去,看着在抖;
   *    快滑:单次位移大,`onLogScroll` 更容易抢先把记忆更新成新位置,摁的就是新值,看着滚成了。
   *    触控板滚动没有"松手"这个事件,只能靠去抖:每次 `wheel` 都把 `wheeling` 置位并重置一个
   *    短定时器,定时器到期(=滚动停了一小会)才把它清掉。
   */
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const RESTORE_TRIES = 40
    /** 触控板/滚轮正在滚,或刚停不到 `WHEEL_SETTLE_MS`——见上面 2026-09-20 那条 ⚠️。 */
    const WHEEL_SETTLE_MS = 150
    let wheeling = false
    let wheelTimer: ReturnType<typeof setTimeout> | undefined
    /** 人正按着鼠标(拖选、拖滚动条)。见上面最后一条 ⚠️ —— 这段时间第 2 步那个兜底得停手。 */
    let pressing = false
    const settle = (): void => {
      // `gotoSec` 正在飞行中(见 `manualJumpUntilRef` 头注)——这几百毫秒整个让路,两条分支
      // 都不碰,不止是下面"没有待办也照样按住记忆"那一段:`gotoSec` 粗调 scrollTop 触发的
      // 窗口换页也可能恰好撞上 `scrollRestoreRef` 还没清空的间隙(切标签到一半又手动跳转这种
      // 边界),一并让路比分别判断简单,代价也可以忽略(只多等 `MANUAL_JUMP_SETTLE_MS`)。
      if (Date.now() < manualJumpUntilRef.current) return
      // 2026-10-10 第四轮:chat-views.tsx 的扩容锚点补偿还没收工(松手那一刻两边"按没按着"
      // 的判据碰巧同时翻了,但布局还在抖)——这期间它按的是拖选锚点,比这儿攥着的旧记忆准,
      // 让路,见它自己 `expandSettling` 那段头注。
      if (expandSettling.has(el)) return
      const want = scrollRestoreRef.current
      if (want) {
        // 兜底:这个待办只该是**当前活跃**那条的。正常情况下切一次标签,[activeId] 那个
        // effect 就会把别人的待办清掉;这里再挡一层,免得万一哪条路径漏清了,把别的对话的
        // row 拿到这条的 DOM 里去查(两条会话的 id 都从 1 起数,同一个 row 值两边都可能查得到,
        // 查到了也不代表是同一句话)。
        if (want.tab !== stateRef.current.activeId) {
          scrollRestoreRef.current = null
          setRestoreHold(false)
          return
        }
        want.tries += 1
        if (landOn(el, want.memo) !== null) {
          // 那一格进 DOM 了——待办到此为止,后面还要不要再摆交给下面"没有待办也照样按住
          // 记忆里那一格"那段接手(见上面头注第 2 步);不在这儿继续攥着,免得挡住 onLogScroll
          // 记账。
          scrollRestoreRef.current = null
          setRestoreHold(false) // 落位了 ⇒ 淡入可以开演
          return
        }
        if (want.tries >= RESTORE_TRIES) {
          // 试满了还是没找到:这一格大概率真的没了(历史被 compact 掉),别再挂着空等。
          scrollRestoreRef.current = null
          setRestoreHold(false)
          syncStick()
          return
        }
        // 那一格还没挂上。先顶到当前的底 —— 停在最上面会先闪一屏几百条之前的历史。
        el.scrollTop = el.scrollHeight
        return
      }
      const memo = scrollMemoRef.current.get(stateRef.current.activeId)
      const paged = pressing ? 0 : tail.paged()
      const mine = !pressing && (paged !== 0 || !wheeling)
      const still = mine && !!memo && nudged(el, memo)
      if (stickRef.current && !still) {
        tail.follow()
        return
      }
      // 没有待办、也不吸底:仍旧按住这条对话记忆里的那一格——覆盖的不只是刚切完标签落位
      // 那一下,后面这条对话上不管什么原因长高(失败工具卡的「展开全部」footer 走 ClampBody
      // 自己的 ResizeObserver,可能比切换晚一拍;markdown/图片/mermaid 各有各的加载时机),
      // 这里都会接着把同一格按回原处。真滚动一次,`onLogScroll` 会先把记忆更新成新位置,
      // 这里按的永远是当下最新那一份,不会跟手抢。
      //
      // ——但人的手还按在上面时除外(见头注最后一条 ⚠️):那时滚动位置归他和他正在拖的那个
      // 选区管,这里按旧记忆摆一下就是在跟他抢。触控板滚动同理(见 2026-09-20 那条 ⚠️)——
      // 只是没有 `pointerdown` 可听,靠 `wheeling` 这个去抖标志顶上。
      //
      // 不摆,可账要照着眼前记:上方新挂的行变了高,同一个 scrollTop 底下已经是另一格了。账还停在变高
      // 之前的话,下一次高度再变、或者切走再切回来,就按着一个人没停过的位置摆。
      //
      // 滚轮没停就按了翻屏键的例外:翻的那一屏是人要的,少走半屏就是翻错了。只补高度差,惯性照走
      // (见 `carryChatAnchor`),所以不会像按旧记忆摆那样跟手打架。
      if (mine && !paged && !still) {
        if (memo?.row && holdAt(el, memo) !== null) setAwayFromBottom(el.scrollHeight - el.scrollTop - el.clientHeight >= 48)
        return
      }
      // 滚着的时候也有一样得当场摆回去:底自己追到了人跟前。照眼前记账的话,下一次滚动就把它当成人翻回来了;
      // 只拨了一格、后面再没有滚动的,就停在底上、「回到最新」却亮着。
      if (mine && memo) carryChatAnchor(el, memo, paged)
      else if (memo && sunk(el, memo)) holdAt(el, memo)
      scrollMemoRef.current.set(stateRef.current.activeId, chatMemo(el))
    }
    // RO 只报被观察元素**自己**的尺寸,所以内容高度要靠观察每个子节点;子节点会来会走,
    // 由 MO 负责重挂。observe 时 RO 会立刻回调一次,无害(那一下也是要吸的)。
    //
    // ⚠️ 不能拿 `el.children` 当「子节点」——每条会话外面套着 ErrorBoundary 给的
    //    `display:contents` 壳(`.contents`,见 error-boundary.tsx),`el` 的**直接**孩子
    //    就是这层壳。`display:contents` 不生成盒子,RO 观察它永远收不到回调:底下
    //    `.chat__log` 真长高了(工具卡从「跑着」变成带 IN/OUT 输出,或者 ClampBody 那个
    //    异步纠偏——它挂载时如果这条会话正藏着,`scrollHeight` 读到的是 0,判成「不用裁」,
    //    等真正显示出来才会由它自己的 RO 迟一拍纠正,长胖几十像素)都没人知道,恢复的
    //    scrollTop 摆下就再也没人替它兜底。得直接找 `.chat__log` 本身来观察。
    const ro = new ResizeObserver(settle)
    const rewatch = (): void => {
      ro.disconnect()
      ro.observe(el)
      for (const log of el.querySelectorAll<HTMLElement>('.chat__log')) ro.observe(log)
    }
    rewatch()
    const mo = new MutationObserver(() => {
      rewatch()
      settle()
    })
    mo.observe(el, { childList: true })
    // 人自己动手了 ⇒ 那个"回到上次读到的地方"的待办当场作废(它每回调一次就要抢一次滚动条)。
    const giveUp = (): void => {
      landingRef.current = false
      if (!scrollRestoreRef.current) return
      scrollRestoreRef.current = null
      syncStick()
    }
    /** 记一笔"人的手刚碰过",给 `onLogScroll` 判总高变矮时用。 */
    const touched = (): void => {
      handAtRef.current = Date.now()
    }
    // 触控板滚动没有"松手"事件,靠去抖顶替 `pressing`:每来一次 `wheel` 就把 `wheeling`
    // 置位、重置定时器;定时器到期(滚动停了 `WHEEL_SETTLE_MS`)才清掉,让第 2 步的兜底重新
    // 接管(见上面 2026-09-20 那条 ⚠️)。
    const onWheelActivity = (e: WheelEvent): void => {
      touched()
      tail.wheel(e)
      wheeling = true
      if (wheelTimer) clearTimeout(wheelTimer)
      wheelTimer = setTimeout(() => {
        wheeling = false
      }, WHEEL_SETTLE_MS)
    }
    el.addEventListener('wheel', giveUp, { passive: true })
    el.addEventListener('wheel', onWheelActivity, { passive: true })
    el.addEventListener('pointerdown', giveUp)
    el.addEventListener('keydown', giveUp)
    el.addEventListener('keydown', touched)
    // `pressing` 的两头。松开挂在 **window** 上:拖选常常在容器外面松手(拖到窗口边缘、
    // 拖出这块面板),只听 el 的话这个标志会永远卡在 true,第 2 步兜底就再也不工作了。
    const onPress = (): void => {
      pressing = true
      handAtRef.current = Infinity
    }
    const onRelease = (): void => {
      if (pressing) touched()
      pressing = false
    }
    el.addEventListener('pointerdown', onPress)
    window.addEventListener('pointerup', onRelease)
    window.addEventListener('pointercancel', onRelease)
    return () => {
      ro.disconnect()
      mo.disconnect()
      if (wheelTimer) clearTimeout(wheelTimer)
      el.removeEventListener('wheel', giveUp)
      el.removeEventListener('wheel', onWheelActivity)
      el.removeEventListener('pointerdown', giveUp)
      el.removeEventListener('keydown', giveUp)
      el.removeEventListener('keydown', touched)
      el.removeEventListener('pointerdown', onPress)
      window.removeEventListener('pointerup', onRelease)
      window.removeEventListener('pointercancel', onRelease)
    }
  }, [tail])
  // Promote the active tab to the front of the resident set (LRU), so it stays mounted and
  // future switches back to it are instant. Trims to RESIDENT_TAB_CAP — the tabs that fall
  // off unmount and remount only when revisited.
  useEffect(() => {
    const id = activeTab?.id
    if (!id) return
    setResidentIds((prev) => (prev[0] === id ? prev : [id, ...prev.filter((x) => x !== id)].slice(0, RESIDENT_TAB_CAP)))
  }, [activeTab?.id])

  // 图片灯箱 / 工具详情:走统一的取消链(2026-08-14)。
  // 原先各自挂一个 window keydown 并靠「只在开着时才挂」来避免互相遮蔽 —— 那条"谁先挂上
  // 谁赢"的隐式规则现在由层级取代了。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!lightbox) return false
    setLightbox(null)
    return true
  })
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!diagramView) return false
    setDiagramView(null)
    return true
  })
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!toolDetailTarget) return false
    setToolDetailTarget(null)
    return true
  })

  // The target item lives in a specific tab — close the modal on tab switch, else the
  // live derivation would only HIDE it (item not in the new tab) and it would pop back
  // up on returning to the original tab.
  useEffect(() => {
    setToolDetailTarget(null)
  }, [activeId])

  // C1 的「用了多久」不在这里走钟了 —— 那口 500ms 的钟搬进了 StatusBar 自己(见 useElapsedSec)。
  // 原先它是 App 的 state:一个只喂状态栏一行秒数的数字,却让这个 4300 行、104 个 useState 的
  // 组件每秒重渲染两遍。实测(e2e/labs/_dev-perf-probe.mjs)App 本体一次渲染 dev 下 ~17ms、生产 ~1.1ms,
  // 于是只要有会话在跑,就有一截主线程被它常驻占着,还和打字抢同一个线程。

  // `editing`(C 组:正在改写的那条提问)连同 restoreCheckpoint/forkFromHere/forkAndRewind/
  // startEdit/resendEdited 搬进了 useRewind.ts(P3-1 第 6 簇),见上面 useRewind() 的调用点
  // ——那个调用点必须在 composerFns(下面)读到 setEditing 之前,同原来这里的 TDZ 顾虑一样。

  // Send one user turn into the active tab (adds the user bubble, marks running, ships
  // it to main). Shared by the composer (handleSend) and one-click helpers (e.g. the
  // dev-server self-heal button, Q5).
  function sendTurn(text: string, images: ImageInput[] = [], atts: Attachment[] = [], intoTabId?: string): void {
    const t = text.trim()
    // `intoTabId` —— C2「改写并重发」要把这句话发进**刚分叉出来的那个标签**。那时它已经是
    // 活跃标签了,但这个函数的闭包还是发起改写那一次渲染的,`activeTab` 指着**原**标签。
    // 从 stateRef 现取才拿得到刚建出来的那条。不传就还是发给当前活跃的这条(所有老调用点)。
    const tab = intoTabId ? stateRef.current.tabs.find((x) => x.id === intoTabId) : activeTab
    if ((!t && images.length === 0 && atts.length === 0) || !tab) return
    // 界面上的六档 → 线上的两个字段(ultracode 不是一个 effort 档,是 xhigh + workflows)。
    // 拆法在 shared/agent-choices.ts,手机改档位走的是同一个函数。
    const { effort: effortForWire, ultracode: isUltra } = effortToWire(tab.effort)
    const userItemId = idCounter.current++
    // The wire message weaves in attachment context; the bubble shows the user's text
    // (+ attachment chips) only, and only attachment METADATA is persisted (no content).
    const wireText = buildWireText(t, atts)
    patchTab(tab.id, (tt) => ({
      ...tt,
      title: tt.title ?? summarizeTitle(t || (atts.length ? '文件' : '图片')),
      running: true,
      // 上一轮那行灰字作废。主进程随后那条 busy:true 也会清(chat-log 的 clearsSuggestion),
      // 这里先清一次是为了不依赖它到没到 —— 远程会话那条要过隧道。
      suggestion: undefined,
      // Fresh turn: start the timer and reset the live token count (keep session total).
      startedAt: tt.running ? tt.startedAt : Date.now(),
      usage:
        tt.running || !tt.usage
          ? tt.usage
          : {
              turnTokens: 0,
              sessionTokens: tt.usage.sessionTokens,
              turnCostUsd: 0,
              sessionCostUsd: tt.usage.sessionCostUsd,
              // Keep the memory-meter reading stable across the turn boundary (③).
              contextTokens: tt.usage.contextTokens
            },
      // Sending while the agent is busy → the SDK queues/steers this turn into the
      // same live session; messages join one context rather than running in isolation.
      items: [
        ...tt.items,
        {
          id: userItemId,
          // main 会把同一句作为 `user` 事件广播给所有屏幕(另一个窗口 / 手机);
          // 本端见到同 `echoId` 就跳过,不会画两遍(见 AgentEvent 的 'user')。
          echoId: `e${userItemId}`,
          kind: 'user',
          text: t,
          // 按下发送的这一刻 —— main 那条回声被 echoId 跳过,它带的 ts 用不上(见 ChatItemStamp)。
          at: Date.now(),
          images: images.length || undefined,
          imageData: images.length ? images : undefined,
          attachments: atts.length ? atts.map(attachmentMeta) : undefined
        }
      ]
    }))
    stickRef.current = true // sending re-pins to bottom so the new turn is visible
    tail.drop()
    scrollRestoreRef.current = null // 同上:自己发了话,就不是"回到上次读到的地方"了
    scrollMemoRef.current.delete(tab.id)
    // S1: pass the tab's stored sessionId as `resume`. It's consumed by main ONLY when
    // the session is first created (e.g. a restored tab's first turn after restart);
    // a live session ignores it. Lets a reopened conversation continue where it left off.
    window.api.agent.send(tab.id, wireText, {
      model: tab.model || undefined,
      effort: effortForWire,
      ultracode: isUltra,
      fast: !!tab.fast,
      mode: tab.mode,
      resume: tab.sessionId ?? undefined,
      // S3: run this turn in the tab's project directory (main maps id→dir).
      projectId: tab.projectId || projectList.currentProjectId || undefined,
      images: images.length ? images : undefined,
      echoId: `e${userItemId}`,
      // ⚠️ 广播给别的屏幕的是**你打的字**(`t`),不是 `wireText` —— 后者把附件织成了
      // 「参考文件(请查看):…」那一大段,它是给模型看的,不是用户说的话。
      displayText: t,
      // 会话层覆盖(§6.5.7)。和 `resume` 同一条规矩:只在建会话那一刻被 main 读一次,
      // 已经活着的会话上带着也是空转 —— MCP 的热切换走 McpChip 自己那条 `agent.setMcp`。
      layer: tab.layer
    })
    // Persist the images to the sidecar store and attach their content-ids to the
    // just-added bubble, so this conversation still shows them after a restart —
    // sealLog keeps only {mediaType,id}, dropping the base64 that would bloat state.
    if (images.length) {
      void window.api.images.save(images).then((refs) => {
        patchTab(tab.id, (tt) => ({
          ...tt,
          items: tt.items.map((it) =>
            it.id === userItemId && it.kind === 'user' && it.imageData
              ? {
                  ...it,
                  imageData: it.imageData.map((im, i) => {
                    const ref = refs[i]
                    return ref ? { ...im, id: ref.id } : im
                  })
                }
              : it
          )
        }))
      })
    }
  }

  // ③ manual "整理记忆": ask the CLI to compact the conversation via its /compact command,
  // sent as a plain input turn (Claude Code interprets a leading-slash user message as a
  // command). No user bubble is added; ①'s compaction-boundary notice confirms completion.
  // ⚠️ Depends on the CLI honoring /compact from SDK streaming input — verify in dev; if it
  // isn't honored this becomes a harmless no-op turn and the button should be removed.
  function compactMemory(): void {
    const tab = activeTab
    if (!tab || tab.running) return
    // 界面上的六档 → 线上的两个字段(ultracode 不是一个 effort 档,是 xhigh + workflows)。
    // 拆法在 shared/agent-choices.ts,手机改档位走的是同一个函数。
    const { effort: effortForWire, ultracode: isUltra } = effortToWire(tab.effort)
    patchTab(tab.id, (tt) => ({
      ...tt,
      running: true,
      startedAt: Date.now(),
      // `progress`:压缩跑完之后会有另一条通知说结果,这条只是"还在转"。
      items: [
        ...tt.items,
        { id: idCounter.current++, kind: 'notice', level: 'info', noticeKind: 'progress', text: '正在整理这个对话的记忆…' }
      ]
    }))
    window.api.agent.send(tab.id, '/compact', {
      model: tab.model || undefined,
      effort: effortForWire,
      ultracode: isUltra,
      fast: !!tab.fast,
      mode: tab.mode,
      resume: tab.sessionId ?? undefined,
      projectId: tab.projectId || projectList.currentProjectId || undefined
    })
  }

  // 图片/附件/@ 引用的那一组函数(addImageFiles / addAttachment / uploadFromComputer /
  // updateMention / selectMention 和 @ 查询的防抖 effect)都搬进 <Composer> 了 —— 它们操作的
  // 状态现在归每个会话自己。搬走还顺手修掉一个真 bug:uploadFromComputer 里那句
  // `patchTab(activeId, …)` 是在 `await window.api.files.pick()`(能开好几秒的系统对话框)
  // **之后**执行的,期间用户切了会话的话,提示就落进切过去的那条。现在它绑在组件实例上。

  /**
   * 递给 <Composer> 的对外动作。**这一整块的身份必须稳定**,否则那 6 份输入区(每个会话一份)
   * 会跟着 App 的每一次渲染全部重渲染 —— 而只有活跃的那份需要动。
   * 做法和 App 里的 `stateRef` 一样:值每次渲染写进 ref,壳子只建一次。
   */
  const composerFns = useRef({ sendTurn, patchTab, cycleMode, compactMemory, openPlanDoc, setLightbox, setDevInfoOpen, idCounter, previewRewind, resendEdited, setEditing })
  composerFns.current = { sendTurn, patchTab, cycleMode, compactMemory, openPlanDoc, setLightbox, setDevInfoOpen, idCounter, previewRewind, resendEdited, setEditing }
  const composerApi = useMemo<ComposerApi>(
    () => ({
      send: (text, images, atts) => composerFns.current.sendTurn(text, images, atts),
      patchTab: (id, fn) => composerFns.current.patchTab(id, fn),
      nextItemId: () => composerFns.current.idCounter.current++,
      notice: (tabId, text, level) =>
        composerFns.current.patchTab(tabId, (tt) => ({
          ...tt,
          items: [...tt.items, { id: composerFns.current.idCounter.current++, kind: 'notice', level, text }]
        })),
      lightbox: (im) => composerFns.current.setLightbox(im),
      cycleMode: () => composerFns.current.cycleMode(),
      compact: () => composerFns.current.compactMemory(),
      openDevInfo: () => composerFns.current.setDevInfoOpen(true),
      openPlanDoc: () => composerFns.current.openPlanDoc(),
      interrupt: (tabId) => window.api.agent.interrupt(tabId),
      // C2 的三件套。dry-run 走 useRewind() 的 previewRewind(和 onPreviewStable 同一条),
      // 另两条走 ref。
      rewindPreview: (uuid) => composerFns.current.previewRewind(uuid),
      resend: (uuid, text, images, atts) => composerFns.current.resendEdited(uuid, text, images, atts),
      // 取消改写:撤掉改写态,顺手把填回去的原文也清空 —— 人明确说了"不改了"。
      cancelEdit: () => {
        composerFns.current.setEditing(null)
        setInput('')
      }
    }),
    []
  )

  /**
   * 刚关掉的那几条对话 —— **⌘⇧T 的全部依据**。
   *
   * 在这之前 `closeTab` 是**不可撤销**的:会话被 `closeSession` 掐掉、草稿和滚动记忆当场
   * 从表里删掉,而 ⌘W 是零确认的一记键。关错一条的代价是那段没发出去的话直接没了。
   *
   * ── 为什么是 ref 而不是 state ────────────────────────────────────────────────
   * 没有任何东西**渲染**自这个栈(菜单里没有「最近关闭」那一档,这一轮也不做),它只在
   * ⌘⇧T 按下那一刻被读一次。做成 state 等于每关一条标签就多一次全树重渲染。
   *
   * ── 为什么不落盘 ────────────────────────────────────────────────────────────
   * 它是**这次运行内**的撤销,不是历史记录。重启后想找回旧对话走的是历史侧栏(那条路
   * 有 sessionId、能真的 resume),两者不该混成一个东西 —— 混了之后「⌘⇧T 能翻多久以前」
   * 就成了一个没有答案的问题。
   */
  const closedTabsRef = useRef<Array<{ tab: Tab; draft?: ComposerDraft; scroll?: ChatScrollMemo }>>([])
  /** 记得住几条。10 是拍的:再多也没人按得到,而每条都拖着一整份 items(可能很大)。 */
  const CLOSED_TAB_MEMORY = 10

  /**
   * 刚关掉一条**还在办事**的对话 ⇒ 那条撤销浮条(机制见 close-grace.ts)。`null` = 没有。
   *
   * `x` 是关掉的那一刻那枚标签的左边缘(视口坐标):浮条贴着**刚才那条标签的位置**出现,
   * 不钉在角落里 —— 同预览里那条改块浮条 2026-09-28 的改法。`pid` 记的是它属于哪个项目,
   * 切走之后这条浮条就不该还挂在屏幕上(那一刀照落,只是没人再需要看见它)。
   */
  const [closeUndo, setCloseUndo] = useState<CloseUndo | null>(null)

  function closeTab(id: string): void {
    const { tabs: cur, activeId: act } = stateRef.current
    const tab = cur.find((t) => t.id === id)
    if (!tab) return
    // 浮条的锚点 —— **必须在这儿量**:下面 setTabs 一走这枚标签就从 DOM 上没了,而 FLIP 会
    // 让右边那几枚滑过来填坑,晚一帧量到的是别人的位置。量不到(测试环境 / 已经不在条上)
    // 就退回 0,浮条落到 tabbar 左端,不影响功能。
    const anchor = document.querySelector<HTMLElement>(`[data-flip="${CSS.escape(id)}"]`)?.getBoundingClientRect()
    // ⌘⇧T 的备份。**必须抓在下面那两行 delete 之前** —— 草稿和滚动记忆马上就要被清掉,
    // 而草稿(那段没发出去的话)正是关错一条最心疼的东西。
    closedTabsRef.current.push({
      tab,
      draft: draftsRef.current.get(id),
      scroll: scrollMemoRef.current.get(id)
    })
    if (closedTabsRef.current.length > CLOSED_TAB_MEMORY) {
      closedTabsRef.current.splice(0, closedTabsRef.current.length - CLOSED_TAB_MEMORY)
    }
    // Destroy this conversation's native preview views before dropping it.
    tab.rightTabs.forEach(disposeRightTab)
    scrollMemoRef.current.delete(id) // 别让关掉的对话在记忆表里留一条
    draftsRef.current.delete(id) // 草稿同理:对话都关了,别让它的草稿留在表里
    const proj = tab.projectId
    const remaining = cur.filter((t) => t.id !== id)
    const sameProject = remaining.filter((t) => t.projectId === proj)
    // ⚠️ 顺手把 stateRef 也写了:helm-mini 里标三条一起关是**同一拍里连调三次**,而 stateRef 要等
    //    下一次渲染才跟上 —— 不写的话三次都从同一份旧表上减,只有最后那条真的关掉。
    const land = (next: Tab[], to: string): void => {
      setTabs(next)
      if (act === id) setActiveId(to)
      stateRef.current = { ...stateRef.current, tabs: next, activeId: act === id ? to : act }
    }
    // Keep at least one tab in the closed tab's project (so it's never left empty).
    if (sameProject.length === 0) {
      const nid = `tab-${(tabSeq.current += 1)}`
      land(fillTints([...remaining, emptyTab(nid, proj)]), nid)
    } else {
      land(remaining, sameProject[sameProject.length - 1].id)
    }
    // ── 掐 session:闲着的当场掐,还在办事的**欠着几秒** ──────────────────────────
    // 为什么不是确认框、这几秒里有什么代价,全在 close-grace.ts 的头注里。这里只有一条
    // 纪律:`killNow` 是**唯一**落刀的地方(宽限期到点、或者闲着的那一路直接调),别在别处
    // 再写一个 closeSession —— 那样撤销就只拦得住其中一条路。
    const killNow = (): void => {
      setCloseUndo((u) => (u?.tabId === id ? null : u))
      // 侧问面板活得比输入区的挂载久(side-chat-store.ts),所以得在这儿收 —— 而且只能在这儿:
      // 宽限期里 ⌘⇧T 撤销回来的那条,面板连同在路上的那一问都该原样还在。
      closeSide(id)
      try {
        window.api.agent.closeSession(id)
      } catch {
        /* session cleanup is best-effort */
      }
    }
    if (needsCloseGrace(tab)) {
      scheduleKill(id, killNow)
      setCloseUndo({
        tabId: id,
        pid: tab.projectId,
        text: closeGraceText(tab),
        x: anchor?.left ?? 0,
        y: anchor?.bottom ?? 0,
        at: Date.now()
      })
    } else {
      killNow()
    }
  }

  /**
   * 这个项目里**还欠着的那几刀**,现在就落(关闭项目 / 移出列表两条路共用)。
   *
   * 主进程那边马上要 sweep 掉这个项目的全部 session,留着定时器只会在几秒后对着一个已经
   * 不存在的会话再挥一次;更要紧的是那条浮条还指着一条再也回不来的对话 —— 按下去只会得到
   * 一个空壳。挑出**这个项目的**那几条:别的项目正在宽限的对话跟这次操作无关(理由见
   * close-grace.ts 的 `flushKills`)。
   *
   * 认哪些算"这个项目的"读 `closedTabsRef` 而不是 `tabs`:宽限期里的标签早就从 `tabs` 里
   * 摘掉了,只有撤销栈里还留着它那一份。
   */
  function flushKillsForProject(id: string): void {
    const mine = new Set(closedTabsRef.current.filter((e) => e.tab.projectId === id).map((e) => e.tab.id))
    flushKills((tid) => mine.has(tid))
    setCloseUndo((u) => (u?.pid === id ? null : u))
  }

  /**
   * ⌘⇧T — **重开刚关掉的那条对话**(浏览器惯例)。栈是空的时候什么都不做。
   *
   * ── 只在当前项目里找 ────────────────────────────────────────────────────────
   * 栈里存着所有项目关掉的标签,但这一记只弹**属于当前项目**的最后一条。理由:另一条路
   * (弹到哪条就切到哪个项目)会让 ⌘⇧T 变成一记会换工作区的键 —— 而人按它的时候想的是
   * 「刚才那条回来」,不是「跳去别的项目」。找不到就什么都不做,不去别的项目里翻。
   *
   * ── 恢复的时候有几样东西**故意不还原** ───────────────────────────────────────
   * 它们都随着 `closeSession` 掐掉的那个子进程一起失效了,原样搬回来就是在撒谎:
   *  · `running` / `startedAt` —— 那一轮早停了。留 true 的话状态行会一直转圈。
   *  · `perms` / `asks` —— 待回答的权限请求和提问。子进程都没了,按「允许」不会有任何事
   *    发生,而一排点了没反应的按钮比没有它们更糟。
   *  · `turnActivity` / `meta` —— 本来就标着 transient。
   *
   * ⚠️ 2026-09-29 起这段话有了**一个例外**:关掉一条还在办事的对话时那一刀是欠着的
   *    (close-grace.ts 的宽限期),在它落下之前撤销回来 ⇒ 子进程压根没死。那时
   *    `perms`/`asks` **要原样还回去** —— 主进程那头仍然在等这个回答,丢掉就是一个永远
   *    等下去的子进程。`running` 仍然不还原:它有自愈(真还在跑的话,下一条有实质内容的
   *    事件会把它抬回 true,见 chat-log 的 `meansRunning`),而反过来"卡着转圈"没有。
   * 反过来 **`sessionId` 必须留着**:它才是这条对话真正的命根子 —— 下一轮 `runTurn` 拿它
   * 当 `resume=<id>` 重建上下文(agent-ipc.ts 的 auth:relogin 那段说的就是这条路),
   * 所以重开之后接着聊,AI 那边的记忆是全的。
   *
   * ── 预览标签铸一枚新的 ───────────────────────────────────────────────────────
   * site 类那些原生视图在 closeTab 那一刻是**真的销毁了**(preview.close),而 registry 的
   * `activate()` 只在已存在的 view 里挑、不会重建 —— 原样搬回来是个永远空白、还顶着上次
   * 那个文件名的框。所以给它铸一枚**空的**新预览标签(和 emptyTab 出厂那枚一样),
   * doc 类的照旧保留(纯 DOM,方案正文存在 tab.plan 上)。
   */
  function reopenTab(): void {
    const stack = closedTabsRef.current
    const curPid = stateRef.current.pid
    // 倒着找最后一条属于当前项目的。刻意不用 findLastIndex —— 这个仓库的 target 里有没有
    // 它得去翻 tsconfig,而这一行本来就只有三行。
    let at = -1
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].tab.projectId === curPid) {
        at = i
        break
      }
    }
    restoreClosedAt(at)
  }

  /**
   * helm-mini 的「最近关掉的」那一档:**点名重开某一条**,不是弹栈顶。
   *
   * ⚠️ 只认**当前项目**的那些,和 ⌘⇧T 同一条规矩(下面 restoreClosedAt 里那段"顶掉空标签"
   * 的判据就是按当前项目算的)。这不是限制:helm-mini 列出来的本来就只有当前项目的条目
   * (见 openMiniRef),跨项目的对话此刻还没有任何入口 —— 真要有,那是"按一下就换工作区",
   * 得先想清楚再开。
   */
  function reopenClosedTab(tabId: string): void {
    const curPid = stateRef.current.pid
    restoreClosedAt(
      closedTabsRef.current.findIndex((e) => e.tab.id === tabId && e.tab.projectId === curPid)
    )
  }

  /** 把栈里第 `at` 条还原回来。`at < 0`(找不到)什么都不做 —— 上面两条入口共用。 */
  function restoreClosedAt(at: number): void {
    const stack = closedTabsRef.current
    const curPid = stateRef.current.pid
    if (at < 0 || !yieldChatRef.current()) return
    const [entry] = stack.splice(at, 1)
    const { tab, draft, scroll } = entry
    // 这条还在宽限期里吗?撤成功(true)= 那一刀没落下,子进程连同它的后台任务都还活着。
    // 顺手收掉浮条 —— 它的事已经办完了。
    const alive = cancelKill(tab.id)
    setCloseUndo((u) => (u?.tabId === tab.id ? null : u))
    // I 组:site 标签**不还原**。它的 native view 在 closeTab 那一下已经销毁了,还原只能是
    // 一个空壳;而"空的预览标签不该常驻"正是这一组要消掉的东西(见 chat-log.ts 的 emptyTab)。
    // 真要预览时那三条按需路径会自己铸一个。doc(方案)照旧还原 —— 它的正文在 tab.plan 上,
    // 不依赖任何 native 资源。
    const rightTabs: RightTab[] = tab.rightTabs.filter((rt) => rt.kind !== 'site')
    const restored: Tab = {
      ...tab,
      items: tab.items.map(undoSettled),
      running: false,
      startedAt: null,
      // 见上面那条 ⚠️:只有"那一刀真落下了"才该丢掉这三样。
      perms: alive ? tab.perms : [],
      asks: alive ? tab.asks : [],
      // 刀落下了 ⇒ 那几件后台活跟着子进程一起没了。bgTasks 和 running 不一样,它**没有
      // 自愈**:只有 `bg-tasks` 电平会改它,而死掉的 session 再也不会发事件 —— 留着就是一颗
      // 永远慢转、永远撤不掉的后台点,还会让下一次 ⌘W 白白进一遍宽限期。
      bgTasks: alive ? tab.bgTasks : undefined,
      // 同上一条,同一个道理:刀落下了 ⇒ 那枚"她还在产出"的时刻说的是一个已经死掉的子进程。
      // 留着的话,这个空壳的下一次 ⌘W 还要白走一遍宽限期(`result` 永远不会来清它,只能等
      // LIVE_WINDOW_MS 熬过去)。撤销成功(alive)时反过来必须留着 —— 她确实还在产出。
      lastLiveAt: alive ? tab.lastLiveAt : null,
      turnActivity: {},
      meta: undefined,
      // 那次整理随子进程一起没了 —— 留着就是一根从"已经等了半小时"起步、还一直转的条子。
      compactingSince: null,
      rightTabs,
      // 原来看着某个 doc 就还回那个 doc;原来看着预览(或那个 doc 已经不在了)就没有活跃标签。
      activeRightId: rightTabs.some((rt) => rt.id === tab.activeRightId) ? tab.activeRightId : (rightTabs[0]?.id ?? '')
    }
    if (draft) draftsRef.current.set(tab.id, draft)
    if (scroll) scrollMemoRef.current.set(tab.id, scroll)
    setTabs((prev) => {
      // 同一个 id 已经在列表里 —— 不该发生(id 单调递增、关过的不会再回来),但真撞上时
      // 宁可什么都不做,也不能弄出两条同 id 的标签(那会让 patchTab 之后每一次更新都打架)。
      if (prev.some((t) => t.id === tab.id)) return prev
      // 关掉项目里最后一条时,closeTab 会自动补一个空标签(「Keep at least one tab」那段)。
      // 不顶掉它的话,⌘W 再 ⌘⇧T 一来一回,屏幕上多出一条没人要的空对话。
      // ⚠️ 判据里带上「没有草稿」:那个空标签看着是空的,但人可能已经在里面打了字 ——
      //    顶掉它等于吃掉那段话,而这个功能存在的理由恰恰就是别再吃掉任何人的字。
      //    「草稿」是**整份**(字 / 图 / 附件 / @ 引用),不只是字:原先这里只判 `.input`,
      //    只贴了图的空标签被顶掉、图跟着输入区一起没了(B13)。判据在 blank-tab.ts(有单测)。
      const blank = replaceableBlank(prev, curPid, draftsRef.current)
      if (blank) return prev.map((t) => (t.id === blank.id ? restored : t))
      return [...prev, restored]
    })
    setActiveId(tab.id)
    // 宽限期里(标签已摘下、子进程还活着)新弹出的卡,广播到达时 landPerm 找不到这条对话,只能丢;
    // 上面 `perms: tab.perms` 还回的只是关闭那一刻的快照。主进程 pending 表里它一直在、Dock 照数,
    // 不补拉的话撤销回来屏上就没有这张卡,只能去手机上答(e2e/live-prompts-grace-undo-probe.mjs)。
    // invoke 在 setTabs 排进队列之后才发出,回包落在已还原的标签上;和快照重叠的由 requestId 去重。
    // 刀落下了(!alive)就不拉:那些卡已经随子进程一起 abort 掉了。
    if (alive) backfillPromptsRef.current(tab.id)
  }

  // Drag the sash between the chat pane and the preview pane. Maps the pointer's x to the
  // chat pane's fraction of the chat+preview region (from the chat pane's left edge to the
  // panes' right edge — the history sidebar sits left of that and is excluded). Clamped so
  // neither pane collapses; persists on release. Mirrors the sidebar sash (useHistory).
  // 拖拽本身交给 startSashDrag —— 这根条子右边就是预览 iframe,自己接 window 上的
  // mousemove/mouseup 会被子文档吃掉(见 sash.ts 顶部)。
  function onSplitSashDown(e: ReactPointerEvent<HTMLElement>): void {
    const panes = panesRef.current
    const chat = chatPaneRef.current
    if (!panes || !chat) return
    const left = chat.getBoundingClientRect().left
    const right = panes.getBoundingClientRect().right
    const total = right - left
    if (total <= 0) return
    let frac = chatFrac
    startSashDrag(e, {
      cursor: 'col-resize',
      onMove: (ev) => {
        frac = clampChatFrac((ev.clientX - left) / total)
        setChatFrac(frac)
      },
      onEnd: () => localStorage.setItem('selena:chatFrac', frac.toFixed(4))
    })
  }

  function cycleMode(): void {
    // 只在这段会话的引擎提供的模式里转(R2):Codex / Cursor 没有 `auto`,转到它等于转到一档
    // 不会生效的模式。当前档不在列表里(项目默认 auto、会话在 Codex 上)时从实际会跑的那档起步,
    // 和 ModelPicker 显示的一致。
    const modes = activeTab ? ENGINES[nextEngineOf(activeTab).runtime].modes : ENGINES[activeRuntime].modes
    const next = nextMode(modes, activeTab?.mode ?? 'edit', MODES.map((m) => m.id))
    patchTab(activeId, (t) => ({ ...t, mode: next }))
  }

  // decidePlan/openPlanDoc 搬进了 useRightPane.ts(P3-1 第 5 簇),见文件顶部 import 与
  // 下面的 useRightPane() 解构。

  // restoreCheckpoint/forkFromHere/forkAndRewind/startEdit/resendEdited 搬进了 useRewind.ts
  // (P3-1 第 6 簇,见上面 useRewind() 的调用点),这儿只留返回值绑定,不再重复定义。

  // Also "empty" when the resolved active tab isn't in the current project's visible set
  // (the transient frame after creating/switching to an empty project, before the ensure-a-
  // tab effect runs): residentTabs is empty then, so show the greeting rather than a blank
  // body until a real tab exists.
  const empty =
    !activeTab || activeTab.items.length === 0 || !visibleTabs.some((t) => t.id === activeTab.id)
  // 会话区右下角「本对话文件」那颗钮的显隐 + title 分项。按 items 的身份缓存:流式期间
  // 每段增量都会换一份 items,那时照算(几千条 × 几十个文件,远低于 1ms);别的重渲染不算。
  const activeTouched = useMemo(() => touchedFiles(activeTab?.items ?? []), [activeTab?.items])
  const activeTouchedN = activeTouched.created.length + activeTouched.edited.length + activeTouched.read.length

  // 屏幕上到底显示哪个 right tab——选中的是常驻区那一枚就它说了算(`rightSelOf`,「代码」
  // 常驻的老规矩:per-project、切会话不清空),否则退回会话自己的 `activeRightId`。
  // (是否真的显示出来,由下面各处已有的 `!codeActive` 判据管——这里不重复加,理由见那些
  // 判据自己的注释:`activeRight` 在 codeActive 时也保留着值,让「代码」占着屏幕时也知道
  // 切回预览该显示谁;`activePinnedFocusId` 则和 `codeActive` **互斥**,两者都从同一格
  // `rightSel` 推出来,「至多亮一枚」因此是结构性的,不靠调用方记得清另一格。)
  // ⚠️ `notesActive` 也得排除:`__notes` 不是任何常驻标签的 id,漏掉它的话这一格会拿着一个
  //    谁也匹配不上的值往下走 —— `activePinned` 落空、`activeRight` 退回会话的第一枚标签,
  //    于是「记忆」亮着、下面画的却是别的东西。
  const activePinnedFocusId = codeActive || notesActive ? null : rightSelOf(pid)
  const activePinned = activePinnedFocusId ? (pinnedTabs[pid] ?? []).find((rt) => rt.id === activePinnedFocusId) : null
  const activeRight =
    activePinned ?? activeTab?.rightTabs.find((rt) => rt.id === activeTab.activeRightId) ?? activeTab?.rightTabs[0] ?? null
  // 见上面 `filePreviewGuardRidRef` 声明处的注释——这里就是"渲染时直接钉 ref"那一下。
  filePreviewGuardRidRef.current = activeRight?.kind === 'file' ? activeRight.id : null
  const activeSite = activeRight?.kind === 'site' ? activeRight : null
  const activeSiteId = activeSite?.id ?? null

  /** 右侧面板换内容时的淡入(styles.css「内容切出来的淡入」/ motion.ts 的 `useArrival`)。
   *  这把 key 要表达的是「这块 DOM 里此刻装的是**哪一份内容**」,所以三件事都拌进来:
   *    · `codeActive`  —— ⌘1–9 在代码 / 方案 / 文件 / 预览之间切(rightSelOf 那一档);
   *    · `activeRight.id` —— 同为文档/文件时换的是哪一个标签,也换了会话(每条会话自带一组
   *      右侧标签,所以 cmd+num 切会话时这一位跟着变);
   *    · `pid` —— 切项目。代码那一档尤其需要它:常驻编辑器是**每个项目一份**,`codeActive`
   *      和 `activeRight` 都可能一动不动,变的只有"露出来的是哪一块面板"。
   *  ⚠️ site 那一档**故意返回空**(= 不演)。那块内容是原生 WebContentsView,永远画在 DOM
   *     之上(src/main/close-guard.test.ts 那条),页面 `opacity` 根本管不到它 —— 接上去只会是
   *     "外面的工具条在淡、里面的网页硬切",比不淡更像坏了。而且它常驻在主进程里、切回来是
   *     直接贴上的,本来就没有要遮的沉降。
   *  ⓘ 不传 `hold`:右侧面板没有聊天那种多帧滚动恢复待办要等。 */
  const rightArrivalKey =
    activeRight?.kind === 'site' && !codeActive
      ? ''
      : codeActive
        ? `code:${pid}`
        : notesActive
          ? `notes:${pid}`
        : activeRight
          ? `${activeRight.kind}:${activeRight.id}:${pid}`
          : ''
  const rightArrivalCls = useArrival(rightArrivalKey)

  // C6:方案正在等你确认、而屏幕上又看不见它(标签被关掉了 / 右面板收着 / 停在代码·待办上)。
  // 这时候 SDK 那一端是**卡住的** —— 会话看起来在发呆,却没有任何东西告诉你在等谁。压一条
  // 提示在输入框上面,点一下就把方案摊回来(openPlanDoc)。
  const planOnScreen = previewOpen && !codeActive && !notesActive && !tasksOpen && activeRight?.kind === 'doc'
  const panelOnScreen = previewOpen && !codeActive && !notesActive && !tasksOpen && activeRight?.kind === 'plugin'
  const planWaiting = !!activeTab?.plan && !activeTab.plan.decided && !planOnScreen

  // B1 的同一件事,同一种解法:权限卡内联到时间线末尾之后,人往上翻历史时它就在屏幕外,
  // 而 agent 那头是**阻塞**的。判据直接复用 `awayFromBottom`(「回到最新」那颗圆钮的判据)
  // —— 卡就在最末尾,所以"离开了底部"和"看不见那张卡"是同一件事,不必另算一次几何。
  const permWaiting = (activeTab?.perms.length ?? 0) > 0 && awayFromBottom
  // 同一件事,第三个对象:澄清向导(2026-08-20 一并内联化)。
  const askWaiting = (activeTab?.asks.length ?? 0) > 0 && awayFromBottom

  // The right pane's tab strip in VISUAL order: the pinned 代码/文件 mode tab first, then
  // this conversation's site/doc tabs. Derived once and used by BOTH the rendered strip and
  // the Alt+N shortcut, so「第 N 个标签」can never mean two different things — the shortcut
  // reaches 代码 exactly like a click does.
  //
  // ⚠️ 「待办」那一格 2026-08-18(G 组)从这里去掉了。它是**你自己的东西**,和"这条会话开着
  //    哪几个网页"不是一个作用域 —— 混在一条标签条上正是 `⌃N` 的语义变假的原因(§0.5)。
  //    它现在铺满整块主区(`.tasks-stage`),入口是秘书抽屉的「看全部 →」、⌥M a j、以及顶栏
  //    那颗计时药丸。**别加回来。**
  const rightStrip: RightStripEntry[] = activeTab
    ? [
        { mode: 'code' as const, key: CODE_ID },
        // 「记忆」(2026-10-13)—— 紧挨着「代码」排第二。
        // ⚠️ 刻意**不**按"这个项目到底有没有记忆目录"来显隐:那个答案要问节点(一趟 RPC),
        //    等它回来再往条上插一枚,就意味着第 2 号往后的编号在挂载后的某一刻**整体右移一位** ——
        //    手指已经记住的编号在你眼皮底下换了意思。没有记忆的项目点进去会看到一句明确的
        //    「没有这回事」(notes-pane.tsx 的三档空态),那比一枚会自己长出来的标签诚实。
        { mode: 'notes' as const, key: NOTES_ID },
        // 常驻标签(2026-09-23):拖过分隔线设为常驻的 site/doc/file 标签,per-project、
        // 不属于这条会话——同样受「日常工作台把 site 藏起来」这条老规矩管。
        ...(isGeneral ? (pinnedTabs[pid] ?? []).filter((rt) => rt.kind !== 'site') : (pinnedTabs[pid] ?? [])).map(
          (rt) => ({ mode: 'pinned' as const, key: rt.id, rt })
        ),
        // Daily workspace is files-first — hide website-preview (site) tabs.
        ...(isGeneral ? activeTab.rightTabs.filter((rt) => rt.kind !== 'site') : activeTab.rightTabs).map((rt) => ({
          mode: 'right' as const,
          key: rt.id,
          rt
        }))
      ]
    : []
  /** 当前激活的是右面板标签条里的哪一枚 —— 值域就是 `rightStrip` 的 `key`(「代码」是
   *  `CODE_ID`,常驻/会话标签是各自的 `rt.id`)。给 `useFlip`/`useTabIndicator` 当 key 用。
   *
   *  `rightSelOf` 已经是"右面板此刻显示的是哪一枚"的唯一答案,`null` 专指「交还给这条会话
   *  自己的 `activeRightId`」—— 所以这儿就是一次 `??`,不再有三岔。
   *  ⚠️ 2026-09-29 顺手修掉的一处不一致:旧版这儿写的字面量是 `'code'`,而标签条那一枚的
   *     `data-flip` 是 `'__code'`,两边对不上(FLIP 只拿它当变更探测器才没露馅)。 */
  const activeRightKey = rightSelOf(pid) ?? activeTab.activeRightId
  /** 右面板标签条的 FLIP(约定见 motion.ts 的 `useFlip`)。key 里带上 activeRightKey:
   *  倒影皮给活动标签加左内边距、safari 档给活动标签加左右 margin,切换当前标签本身
   *  也会改布局,那时其它标签也要跟着滑。
   *  ⚠️ 时长 `--dur-3` —— 和下一行那条指示条同一口时钟(理由见 useFlip 的 durVar 参数;
   *     这两档的位移从 2026-09-25 起就是靠 FLIP 播的,整段来由在 styles.css 的 `.tab` 上)。 */
  const rightStripFlip = useFlip<HTMLDivElement>(
    `${rightStrip.map((e) => e.key).join('|')}|${activeRightKey}`,
    '--dur-3'
  )
  // 活动标签的填色块/强调线从旧标签滑到新标签(约定见 motion.ts 的 `useTabIndicator`)。
  useTabIndicator(rightStripFlip, activeRightKey)
  // 标签条拖拽。常驻区／会话区之间的分隔线也挂同一套 `dragHandlers`(用 `PIN_SEP` 当它的
  // id)——拖到它左边＝设为常驻,右边＝取消常驻,和拖到某个具体标签的左右半区是同一套判定,
  // 只是落点换成了分隔线本身(覆盖"对面那一区当前是空的,没有真实标签可以当靶子"的情况)。
  // 三种情况(同区重排/跨区定点/跨区落空区)都在 `reorderRightTabs`(useRightPane.ts)里
  // 统一处理,这儿只管收集"画出来的那几个" id——被 isGeneral 过滤掉的隐藏标签不进这两个
  // 数组,拖拽不会带着它们挪位置。
  //
  // ⚠️ **2026-09-29:「代码」进常驻区的 id 序列了**(`mode === 'code'`,它的 key 就是
  //    `CODE_ID`)。在这之前它被排除在外,于是"常驻区当前是空的"时没有任何 id 能当落点,
  //    只好让「代码」那个 DOM 节点去顶替分隔线的前侧占位区(旧的 `codeCoversPinFront`/
  //    `pinFrontHandlers`)—— 而那套补丁按的是**「代码」自己那个窄矩形的中点**:拖到它
  //    右半边(也就是紧挨着下一枚标签的那道缝,手最自然落的地方)判出来的是"不常驻",
  //    月牙照亮、松手却钉不住(用户 2026-09-29 报的)。现在它就是常驻区的第一枚,
  //    `reorderRightZones` 一个字都不用改,那套补丁整个删掉;它"永远排第一"由
  //    `rightStrip` 的拼接顺序 + `reorderRightTabs` 写回时把 `CODE_ID` 摘掉共同保证,
  //    落点因此只剩一个方向(见下面 `codeDragHandlers` 那段)。
  const pinnedVisibleIds = rightStrip.filter((e) => e.mode === 'code' || e.mode === 'pinned').map((e) => e.key)
  const sessionVisibleIds = rightStrip.filter((e) => e.mode === 'right').map((e) => e.key)
  /** 渲染处用来判断"分隔线该插在哪个标签前面"——第一个 mode==='right' 条目的 key,没有
   *  就是 null(会话区当前是空的,分隔线改成在整条 map 之后单独补一次,见渲染处)。 */
  const firstSessionKey = rightStrip.find((e) => e.mode === 'right')?.key ?? null
  const {
    dragHandlers: rightTabDragHandlers,
    dragClass: rightTabDragClass,
    dragId: rightTabDragId,
    dropAt: rightTabDropAt,
    setDropTo: setRightTabDropTo,
    commitDropTo: commitRightTabDropTo
  } = useDragReorder((moved, target, after) => reorderRightTabs(pinnedVisibleIds, sessionVisibleIds, moved, target, after))
  // 分隔线只在**正在拖拽**时才画出来——常驻区哪怕已经有标签,平时也不留这条线
  // (2026-09-23 用户反馈:常驻/会话已经分好区,标签条上一直挂着一条线纯粹是噪音,
  // 而且第一版"有常驻标签就常显"反而让人分不清这条线到底归哪一侧)。不论拖的是
  // 常驻区还是会话区的标签,只要开始拖就浮现,这一条就同时兜住了"常驻区/会话区当前
  // 是空的,没有真实标签可以当落点"的情况——不需要额外分支。
  // 插件标签只能待在常驻区:拖它的时候不画这条线,会话区的标签也不接。
  const draggingPanel = (pinnedTabs[pid] ?? []).some((rt) => rt.id === rightTabDragId && rt.kind === 'plugin')
  const showPinSep = rightTabDragId != null && !draggingPanel
  /**
   * 常驻区／会话区分隔线——命中判定复用标签排序那套通用手势(`dragHandlers(PIN_SEP)`,
   * 按指针落在分隔线自己的左/右半边判 before/after),和拖到某个具体标签的左右半区是
   * 同一套判定(用户 2026-09-25 定的:不再要求非得落进专属的虚拟触发区,松手时只看
   * "落点是不是在分隔线前面")。三种情况(同区重排/跨区定点/跨区落空区)都在
   * `reorderRightTabs`(useRightPane.ts)里统一处理。
   *
   * 高亮优先级:落点是哪个真实标签,就在那个标签上亮「月牙」插入线(`.tab.is-drop-before
   * /after`,标签本来就有的机制,这儿不用管)。分隔线自己那两块 `-hit` 子区只在**没有
   * 真实标签可以显示插入线**时才当退路点亮——判据是 `dropAt?.id === PIN_SEP`:落点如果
   * 是分隔线本身(不是哪个标签的 id),才说明此刻没有标签在替它担着高亮,这时才轮到
   * 分隔线自己的两侧区域顶上(典型场景:常驻区或会话区当前是空的,压根没有标签能提供
   * 半区当落点)。
   *
   * 2026-09-25 第二轮追加:旁边只要还有真实标签能担这份高亮,占位区域本身就不必画出来
   * (`needPinSepBeforeHit`/`needPinSepAfterHit`)——占空间的虚拟区域只有真拿它当唯一
   * 落点时才值得存在。真要用到的那一侧,宽度直接翻倍(8→16px)——这时候旁边没有别的标签
   * 能兜底,总得更好按。
   *
   * ⓘ 2026-09-29:前侧那一块现在几乎永远不画 —— 「代码」已经是常驻区的第一枚
   *   (`pinnedVisibleIds`),常驻区因此基本不会空。
   *   判据于是从 `pinnedVisibleIds.length === 0 && !hasCodeTab` 塌成了前半句,`hasCodeTab`
   *   连同那套 `pinFrontHandlers` 补丁一起删了。
   */
  const pinSepBefore = rightTabDropAt?.id === PIN_SEP && !rightTabDropAt.after
  const pinSepAfter = rightTabDropAt?.id === PIN_SEP && rightTabDropAt.after
  const needPinSepBeforeHit = pinnedVisibleIds.length === 0
  const needPinSepAfterHit = sessionVisibleIds.length === 0
  const pinSep = showPinSep && (
    <div key="__pin-sep" className="tabbar__pin-sep-wrap" aria-hidden="true" {...rightTabDragHandlers(PIN_SEP)}>
      {needPinSepBeforeHit && (
        <div className={`tabbar__pin-sep-hit tabbar__pin-sep-hit--before${pinSepBefore ? ' is-drop-target' : ''}`} />
      )}
      <div className="tabbar__pin-sep-line" />
      {needPinSepAfterHit && (
        <div className={`tabbar__pin-sep-hit tabbar__pin-sep-hit--after${pinSepAfter ? ' is-drop-target' : ''}`} />
      )}
    </div>
  )
  /**
   * 「代码」这一枚的落点判定 —— 和别的标签**只差一条**:`after` 恒为 `true`。
   *
   * 它永远排第一(`rightStrip` 的拼接顺序),"插到它前面"这件事不存在;硬按指针在它盒子里
   * 的左右半区算,就会造出一个**画得出来、落不下去**的落点 —— 左半边亮一条月牙在它左边缘,
   * 松手却只能排到它后面去。所以这里不复用 `dragHandlers(CODE_ID)` 的 dragover(那支按半区
   * 判),改用容器级的 `setDropTo` 直接把落点钉成 `after`:月牙一律画在它**右**边缘,
   * 拖到它身上的任何一处都是同一个意思 ——「设为常驻,排在常驻区最前面」。
   *
   * 不接 `draggable`/`onDragStart`:排第一是它的固定属性,自己不参与排序。`onDragLeave`/
   * `onDrop` 照借 `dragHandlers(CODE_ID)` 那两支(清自己那条落点、提交落位,和别的标签一
   * 模一样)。
   */
  const codeDragHandlers = rightTabDragHandlers(CODE_ID)
  /**
   * 「代码」「记忆」两枚共用的落点处理 —— 拖到它俩身上的任何一处都是同一个意思:
   * 「设为常驻,排在常驻区最前面」(落点记在 `CODE_ID`/after 上,`reorderRightTabs` 只认它)。
   *
   * ⚠️ 2026-11-14 用户报「拖到『记忆』上月牙不亮、松手也钉不住」,三处一起改:
   *  ① 月牙画在「记忆」右沿,不再画在「代码」右沿。钉住的标签实际落在「记忆」**后面**
   *     (「记忆」永远排第二,见 `rightStrip`),旧画法指着「代码|记忆」那道缝,是个落不到
   *     那儿的位置;而且悬停「记忆」时提示离指针七八十像素远,看上去就是"没反应"。
   *  ② dragleave 只在指针真的离开这两枚时才清落点。React 的 onDragLeave 会收到子元素
   *     (图标的 svg/path、标题 span)冒上来的 dragleave,旧版借 `codeDragHandlers.onDragLeave`
   *     无条件清 —— 在两枚之间、在它们的子元素之间挪一下,落点就被抹掉一次,全靠紧跟着的
   *     下一发 dragover 补回来;哪一次没补上,月牙就灭、松手 `dropOn` 拿到空落点直接 return。
   *  ③ drop 不再依赖之前 dragover 攒下的落点:落在这两枚上就是 `CODE_ID`/after,当场
   *     设好再提交。②是止血,③是兜底 —— 不管哪个平台的 enter/leave/over 顺序怎么排,
   *     松手在这儿都一定钉得住。
   * 不接 `draggable`/`onDragStart`:它俩自己不参与排序。
   */
  const pinHeadDropHandlers = {
    onDragOver: (e: ReactDragEvent<HTMLElement>) => {
      if (rightTabDragId == null || rightTabDragId === CODE_ID) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      setRightTabDropTo(CODE_ID, true)
    },
    onDragLeave: (e: ReactDragEvent<HTMLElement>) => {
      const to = e.relatedTarget
      if (to instanceof Element && to.closest('.tab--code, .tab--notes')) return
      codeDragHandlers.onDragLeave()
    },
    onDrop: (e: ReactDragEvent<HTMLElement>) => {
      if (rightTabDragId == null || rightTabDragId === CODE_ID) return
      setRightTabDropTo(CODE_ID, true)
      codeDragHandlers.onDrop(e)
    }
  }
  const pinHeadDropping = rightTabDropAt?.id === CODE_ID
  const notesDropClass = pinHeadDropping ? ' is-drop-after' : ''

  // 这个预览标签背后是不是一路**还活着**的本地服务。判据全在标签自己身上(termId / stopped),
  // 不再有一份"每项目一个 dev server"的镜像 state —— 一个项目可以同时跑好几条带端口的命令,
  // 那本来就该是好几个预览标签,而不是一个会互相顶掉的全局状态。
  const liveHere = !!activeSite?.termId && activeSite.stopped !== true
  const stoppedHere = !!activeSite?.termId && activeSite.stopped === true
  const activeHasContent = !!activeSite?.loadedName

  // Pin the ACTIVE site view to the host's rect (DESIGN §6.2). The native views always
  // paint on top, so hide all when the pane is collapsed, a doc tab is active, or a DOM
  // overlay (permission/question card) is up.
  // Also hide the native preview view when the resident code editor is showing (it's a
  // DOM view that would otherwise be painted over by the native WebContentsView).
  // Any full-screen DOM overlay (settings / image lightbox / magit / 待办 / 草稿纸) must
  // also hide the native preview — a WebContentsView always paints ABOVE the DOM, so an
  // un-hidden preview would cover the modal (preview.ts header note).
  // 秘书抽屉**不在**这份名单里(2026-07-27 从铺满窗口的 perm-overlay 改成了只占右上角
  // 一小块的非阻塞浮层之后,这条注释一度没跟着改,把它当"全屏浮层"处理,导致她一开、
  // 不管有没有真的盖到预览,整块原生视图都被摘掉)——她现在走下面 bounds 计算里的
  // 精确重叠裁剪,只收窄真正被她挡住的那一条,不做整块隐藏。
  // Re-derive the open tool-detail from LIVE item state each render (see toolDetailTarget)
  // so the modal reflects a still-running tool's latest output; null if the item is gone.
  // Tab switches are handled by the effect above. NOT part of overlayUp: this modal is
  // confined to the chat body (.chat__bodywrap), so it never overlaps the right preview
  // pane — no need to hide the native WebContentsView (it can stay live alongside).
  const toolDetailData = ((): ToolDetail | null => {
    if (!toolDetailTarget || !activeTab) return null
    const it = activeTab.items.find((i) => i.kind === 'tool' && i.toolUseId === toolDetailTarget.id)
    return it && it.kind === 'tool' ? buildToolDetail(it, toolDetailTarget.variant) : null
  })()
  /**
   * magit 那一层此刻画的是**哪个项目**(null = 没开)。
   *
   * 2026-08-17 从 EditorPane 里提到这儿来的 —— 整段理由写在 editor/magit-overlay.tsx 的头
   * 注释里,一句话:EditorPane 在 `{previewOpen && activeTab && …}` 底下,右侧面板收起时那棵树
   * **整棵卸载**,所以 magit 挂在里面就必然要求"先展开右侧面板"。用户明确要的是「无论右侧
   * 面板是否打开都直接打开 magit 面板」,而且退出后回到按之前的样子(emacs 的 `q` =
   * magit-mode-bury-buffer)—— 那就只能是一层真正独立的东西。
   *
   * 用**项目 id** 而不是 boolean:这一层要自己包 ProjectScopeProvider(它不在任何 pane 里,
   * 没有现成的 scope 可继承),而且切项目时"上一个项目的 magit 还盖在新项目上"是错的
   * (下面渲染点的判据是 `magitHeld === pid`)。因此配的是 useLeaving 的**数据版**。
   */
  const [magitFor, setMagitFor] = useState<string | null>(null)
  const { held: magitHeld, leaving: magitLeaving } = useLeaving(magitFor, '--dur-2')
  /** helm-ag 的批量编辑。切到别的项目时只藏起来,不丢(见渲染点)。 */
  const [agEdit, setAgEdit] = useState<AgEditSession | null>(null)
  const agEditRef = useRef<AgEditHandle | null>(null)
  const agEditUp = agEdit != null && agEdit.projectId === pid
  const agEditFs = useMemo<AgEditFs>(() => {
    const p = agEdit?.projectId
    return {
      read: (path) => window.api.fs.read(path, p),
      write: (path, content, mtime) => window.api.fs.write(path, content, mtime, p)
    }
  }, [agEdit?.projectId])
  /** 这一层挂载期间登记进来的命令落点(前缀键 `⌥M g *` 那七条 + M-x)。 */
  const magitCmdRef = useRef<((command: string) => void) | null>(null)
  /** 挂载**之前**就到了的那一条命令 / 那个菜单 —— 由 magit 自己的 init effect 消费。
   *  两个槽从 editor/index.tsx 原样搬来(那儿的理由:第一记 ⌥M g p 正是让它挂载的那一下,
   *  回调此刻还不存在,轮询重试是另一条路而本仓一律走 pending 槽)。 */
  const magitPendingCmdRef = useRef<GitCommand | null>(null)
  const magitPendingMenuRef = useRef<string | null>(null)
  // 阻塞式弹窗(权限询问 / 设置 / 技术信息 / 灯箱)。它们的 .perm-overlay 是 z-index 100,
  // **低于**秘书抽屉的 150 —— 抽屉会盖住弹窗右半边。抽屉是非阻塞浮层、又常驻挂载,所以这里
  // 让它在弹窗期间自动让位(见 `butlerShown` 那条 —— Stage 3e 之后经
  // `window.api?.butlerView.sync()` 转达,不再是本地的 JSX prop),弹窗一关自己滑回来、对话不丢。
  // 通知也在这份名单里:它同样是 perm-overlay 模态 —— 原先它既没进 overlayUp(原生预览会
  // 盖住它)也不让抽屉让位,两头都被挡。
  //
  // ⚠️ 灯箱进 modalUp 的判据是 **held 而不是 lightbox 本身** —— 它有一段 0.18s 的退场
  //    (见下面的渲染点)。用裸 `lightbox != null` 的话,点关闭那一刻 modalUp 立刻变假,于是
  //    ①原生预览那块 WebContentsView **在图还没淡完时就画回来**,而它永远盖在 DOM 之上,
  //      表现是"图淡到一半被一块网页戳穿";②秘书抽屉同时滑回来,和正在淡出的灯箱叠在一起。
  //    两件都是"过渡期间状态提前恢复"这一族,加退场动画时每一处都要回头看一眼。
  const { held: lightboxHeld, leaving: lightboxLeaving } = useLeaving(lightbox, '--dur-2')
  // mermaid 看大图:同灯箱那条 —— 判据用 held,退场那 0.18s 里原生预览不能提前画回来。
  const { held: diagramHeld, leaving: diagramLeaving } = useLeaving(diagramView, '--dur-2')
  // 草稿纸是纯开关(内容住主进程),所以用 useLeave 而不是 useLeaving —— 不需要留住旧值。
  const scratchLeaving = useLeave(scratchOpen, '--dur-2')
  /** 草稿纸此刻**占着屏幕**(含退场那 0.18s)。modalUp / 渲染点都读这一个,同 `tasksUp`。 */
  const scratchUp = scratchOpen || scratchLeaving
  // 待办那一层同理:它是**纯开关**(内容住组件自己、而组件常驻),不像 magit 那样要记住
  // "画的是哪个项目" —— 待办是全局的,没有可留的旧值。所以用 useLeave 不用 useLeaving。
  const tasksLeaving = useLeave(tasksOpen, '--dur-2')
  /** 待办那一层此刻**占着屏幕**(含退场那 0.18s)。modalUp / 渲染点都读这一个。 */
  const tasksUp = tasksOpen || tasksLeaving
  // 「只露录入框」等层**连退场一起**走完才复位:收起那一拍就清的话,淡出那 0.18s 里整块清单会闪出来。
  useEffect(() => {
    if (!tasksUp) setTasksCaptureOnly(false)
  }, [tasksUp])
  /**
   * **待办这一层的四件事**,一次登记完(floater.ts)。
   *
   * ⚠️ `open` 传 `tasksOpen` 而不是 `tasksUp`、更不是靠挂载:
   *  · 退场那 0.18s 里它不该再去抢 z 序的"最近"这个位置,也不该再吃 Esc;
   *  · 这块面板是**常驻挂载**的(`tasksMounted` 一旦为真就一直挂着,关掉只是 CSS 隐藏),
   *    挂载那一刻记下来的焦点"来处"是应用刚启动时的,和这一次打开毫无关系。
   *    开关型浮层都要走这条路。
   *
   * ⚠️ `anchorInChild` —— `data-focus-region="tasks"` 挂在 tasks.tsx 的 `.tv-body` 上
   *    (真正拿焦点的那层在那儿),这里只登记身份,不再把锚点挂一遍。
   *
   * Esc / ⌃G 档位 `PANEL` —— 和草稿纸、magit 的 transient 同一档:「一块可以长时间待着的
   * 面板」。region 标由 `kind: 'region'` 的 id 自动给出(= `'tasks'`,和 tasks.tsx 里
   * INLINE/SUBPANEL 那两条同一个 region,cancel-stack.ts 文件头有整段说明):焦点在待办里
   * 时这几条优先于草稿纸的 PANEL 登记被试到,不管数字表本身怎么排。
   *
   * ⚠️ 待办**里面**那几样都比它内(详情面板自己是 SUBPANEL=35,月历 / 筛选浮层是
   *    OVERLAY=40,详情里的就地编辑是 INLINE=50),所以第一记 Esc 先撤那些、面板自己
   *    最后走 —— 这正是取消链要的顺序,不用在这儿另外判"有没有详情/浮层开着"。
   * ⚠️ **不学 magit 的「点外面 = 退出」**:那条成立的前提是"这块 buffer 没有丢得掉的本地
   *    状态"(magit-overlay.tsx 里写着理由①)。待办不满足 —— 详情里正在改的标题、刚敲了
   *    一半的新建行,点一下标题栏就没了。
   * ⚠️ 所以这一记 Esc 是**唯一**的出口 —— head 上一度有过一颗 ✕(`.tv-close`),2026-08-18
   *    当天撤掉了。这条链断了就等于这一层关不掉,改这里时先想到它。
   */
  const tasksFl = useFloater({
    id: 'tasks',
    open: tasksOpen,
    layer: { kind: 'region', layer: 'tasks', anchorInChild: true },
    cancel: {
      level: CANCEL_LEVEL.PANEL,
      run: () => {
        setTasksOpen(false)
        return true
      }
    },
    front: true
  })
  // 模态族的退场。**开关型**的用 useLeave,**数据型**的(状态本身就是要画的东西)用 useLeaving。
  const settingsLeaving = useLeave(settingsOpen, '--dur-2')
  const devInfoLeaving = useLeave(devInfoOpen, '--dur-2')
  const loginLeaving = useLeave(loginOpen, '--dur-2')
  const notifLeaving = useLeave(notifOpen, '--dur-2')
  const { held: closeAskHeld, leaving: closeAskLeaving } = useLeaving(closeAsk, '--dur-2')
  const { held: quitAskHeld, leaving: quitAskLeaving } = useLeaving(quitAsk, '--dur-2')
  // 数据型(卡上要画 req 的内容),所以是 useLeaving 不是 useLeave —— 退场那 0.18s 还得接着
  // 显示刚才那条请求,不能一清空就变成空白卡。
  const { held: sudoAskpassHeld, leaving: sudoAskpassLeaving } = useLeaving(sudoAsks[0] ?? null, '--dur-2')
  // ⚠️ 每一项都用**带退场的那个判据**(held / open || leaving),理由同上面灯箱那条:
  //    modalUp 一变假,原生预览立刻画回来、秘书抽屉立刻滑回来,而模态还在淡出。
  //
  // ⚠️ **权限卡(2026-08-18)和澄清向导(2026-08-20)都不在这份名单里**,别再加回来:
  //    它们现在长在时间线里(`.perm-inline`),不铺满窗口、也不遮任何东西。留在名单里的
  //    代价是实打实的 —— AI 每问一次权限/一次澄清,秘书抽屉就 display:none 一次、右侧
  //    预览就被拆掉重建一次,而这恰恰是全 app 最高频的两张卡。
  //    (它们也不需要 useLeaving 退场:答完一条就从 `t.perms`/`t.asks` 里被 filter 掉,
  //    React 直接把这段时间线内容卸载 —— 它本来就"长在正文里",消失不需要专门的仪式。
  //    队列还没空、下一条马上顶上来时更不该淡一下,那会读成"卡住了"。)
  /**
   * ⚠️ 拆成两份是 2026-10-01 补的:草稿纸对「原生预览该不该让位」和「秘书该不该隐身」
   * 这两个客户答案不一样了 —— 预览依旧要让位(下面那条理由没变),秘书不用(用户明确要
   * 「草稿纸留着、秘书叠在它上面」,不是关掉草稿纸)。`modalUp` 本身(含 `scratchUp`)
   * 还是原来那份、只喂给预览让位;`butlerShown` 改看 `modalUpNonScratch`。
   */
  const modalUpNonScratch =
    settingsOpen ||
    settingsLeaving ||
    devInfoOpen ||
    devInfoLeaving ||
    notifOpen ||
    notifLeaving ||
    // 关窗确认**必须**在这份名单里,而且是这里最要命的一条:右侧预览是原生
    // WebContentsView,它永远画在 DOM 之上 —— 开着预览时不让它退场,这个框就整个被
    // 一块网页盖住,人看到的又是「按了 ⇧⌘W 没反应」(2026-08-16 修掉的那个形状的翻版,
    // 只不过这回遮住它的不是 sheet 的绘制问题,而是我们自己的预览)。
    closeAsk != null ||
    closeAskLeaving ||
    // ⌘Q 那句确认:同上,一字不差的理由。
    quitAskHeld != null ||
    // 登录框(2026-09-10 补登记)—— **这条一直漏着**,而它的账和关窗确认一模一样:
    // 它是 `.perm-overlay` 那种铺满窗口的模态,而右侧预览是原生 WebContentsView、永远
    // 画在 DOM 之上。开着站点预览时弹登录,后果比"被盖住半边"更糟:那块原生视图**还
    // 拿着键盘焦点**,而 DOM 的 focus() 抢不走它(见 shortcut-router 里 focusFirst 那族
    // 注释)—— 于是登录终端一个键都收不到,人看到的就是「授权码粘不进去、也不报错」。
    // 那正是用户报的那件事的其中一条成因。
    // ⚠️ 判据带退场(同灯箱那条):`loginLeaving` 那 0.18s 里预览不能提前画回来。
    loginOpen ||
    loginLeaving ||
    lightboxHeld != null ||
    diagramHeld != null ||
    helmUp ||
    // magit 那一层 —— 2026-08-17 提到 App 根之后**必须**进这份名单,这是搬家带来的新账:
    // 从前它开着必然伴随 `selectRightSurface(pid, CODE_ID)`,`codeActive` 顺手把原生预览按下去了;
    // 现在它不再碰右侧面板的状态,右边完全可能正显示一个站点预览 —— 而 WebContentsView
    // 永远画在 DOM 之上,那就是"magit 铺满了整块主区,右半边却被一块网页戳穿"。
    // ⚠️ 判据用 `magitHeld` 而不是 `magitFor`(同灯箱那条):退场那 0.18s 里预览不能提前画回来。
    magitHeld != null ||
    // 待办那一层(G 组,2026-08-18)—— 和 magit 一模一样的账:它铺满整块主区,而右侧预览是
    // 原生 WebContentsView、永远画在 DOM 之上。从前它是右面板里的一个标签,`tasksActive`
    // 顺手把预览按下去了;现在它不碰右面板的状态,右边完全可能正显示一个站点预览。
    // ⚠️ 判据带退场(`tasksUp` = open || leaving),同灯箱那条。
    tasksUp ||
    // 新建/打开项目那张卡(H4i)—— 和关窗确认同一条账:它是 `.perm-overlay` 那种**铺满窗口**
    // 的模态,而右侧预览是原生 WebContentsView、永远画在 DOM 之上。开着预览时不让它退场,
    // 人点「新建项目」看到的就是"什么都没发生"(卡在网页底下)。这里没有退场动画,所以判据
    // 就是它本身。
    newProjectMode != null
  // 草稿纸(2026-09-29 补登记)—— 和 magit/待办一模一样的账:半屏时它贴右边、铺满时占
  // 整块主区,而右侧预览是原生 WebContentsView、永远画在 DOM 之上。「调试」按钮跑起
  // 前端服务会自动把预览摊开(openRunUrl),不需要用户手动切标签 —— 草稿纸开着的时候
  // 这一下自动摊开就把纸戳穿了,用户看到的是「打开草稿,结果被右侧服务预览挡住」。
  // ⚠️ 判据带退场(`scratchUp` = open || leaving),同上面几条。
  // ⚠️ **只在这儿**,不进 `modalUpNonScratch` —— 上面那句大注释说的就是这件事。
  // 批量编辑同理:它不关秘书,她照样能叠上来。
  const modalUp = modalUpNonScratch || scratchUp || agEditUp || stringEdit !== null
  // 标题栏的下拉(用量、项目菜单、手机远程、布局预设)向下展开就进了预览区,而原生视图画在
  // DOM 之上 —— 不让位的话菜单从预览上边缘起被整块切掉(用户报的用量菜单只露出第一行)。
  const titlebarPopover = usePreviewPopover()
  /**
   * 秘书面板此刻**该不该在屏幕上** —— 卡、绳身、顶篷三块共用这一份判断(原先是同一个表达式
   * 写了三遍,而下面还要再加一个"退场中"的分支,写三遍必然漏一处)。
   *
   * ⚠️ `titlebarPopover` 是 2026-08-18 加的第三个条件(用户报:点布局预设那颗下拉,单子被
   *    秘书整个盖住)。她的 z-index 是 150,**比 `.picker__menu` 高**,而她和标题栏所有向下
   *    展开的下拉共占同一片区域 —— 她是从标题栏那颗头像垂下来的。
   *    这里**故意借用那份"原生预览让位"的引用计数**,不另立名单:它登记的判据
   *    (`useDismiss` 的 `coversPreview`)本来就是"这颗下拉从标题栏往下展开",而那正是
   *    "会不会撞上秘书"的同一个判据。多一份名单就是多一处会漏登记的地方 —— §0.2 那本
   *    让位税账本已经踩过四次了,别再开第二本。
   *
   * ⚠️ 读的是 `modalUpNonScratch`,**不是** `modalUp`(2026-10-01 改):草稿纸开着不该
   *    让秘书隐身 —— 用户要的是两块同屏,秘书叠在草稿纸上面(z-index 见
   *    `.butler-drawer` 那条 CSS 注释),不是谁把谁挤掉。
   */
  const butlerShown = butlerOpen && !modalUpNonScratch && !titlebarPopover
  /**
   * **叫她出来 = 离开铺满主区的那两层**(2026-08-21 用户报:「magit 和待办打开时,秘书抽屉
   * 就出不来了」)。
   *
   * 病因是上面那份名单被**两个客户**共用:magit / 待办进 `modalUp` 的理由只有一条 ——
   * 原生预览是 WebContentsView、永远画在 DOM 之上,它们铺满主区时必须把预览按下去。
   * 而 `butlerShown` 顺手借了同一份名单,于是这两层开着时她恒 `display:none`:
   * 点头像 / 按 ⌘. 只把 `butlerOpen` 置真,**屏幕上一个像素都不动**(harness.mjs 的
   * `closeTasksStage` 那段记着这件事在 e2e 里咬掉过 15 条,那时是拿探针绕开的)。
   *
   * 三条路里选的是"她一开,那两层就让位",不是"让她浮在它们上面":
   *  ① magit 的每一个动作都是**裸键**,焦点必须在它身上 —— 抽屉里那个输入框一抢焦点,
   *    magit 就变成一块"看得见、按不动"的界面,而那正是 magit-overlay.tsx 里「点外即退」
   *    那段(理由③)明确拒绝的东西。让她浮上去就等于把它请回来;
   *  ② 代价接近于零:待办那一层是**常驻挂载**的(收起 = `.is-hidden`),翻到哪天、筛选、
   *    展开的详情、正在改的标题全都留着,再开就回到原处;magit 每行都从 git 现读;
   *  ③ 它正是 `openTasks()` 那条「**秘书抽屉当门不当容器**」的**反向**同一句话:走过门,
   *    门就关上;反过来叫门,你也就离开了门后那间屋。两头都显式写出来,不靠隐身糊过去。
   *
   * ⚠️ 挂 effect 而不是塞进 `toggleButler`:她被叫出来的入口有三个(头像/快捷键、点通知的
   *    `'butler'` 去处、attention 那条自己弹出来的)。写在 toggle 里就是漏掉后两个 ——
   *    而"她自己弹出来却没人看见"比点了没反应更坏,那条提醒是**静默丢掉**的。
   * ⚠️ 不会和 `openTasks()` 打起来:那边一次提交里 `butlerOpen` 是**假**,这条 effect 只在
   *    它变真时动手。
   */
  useEffect(() => {
    if (!butlerOpen) return
    setTasksOpen(false)
    setMagitFor(null)
    // ⚠️ 草稿纸**不在**这份"叫她出来就让位"的名单里,是故意的(2026-10-01 改的主意):
    // 草稿纸是一块随手写字的便签,没有 magit 那种必须裸键独占焦点的理由,也不像 tasks 那样
    // 靠"反正重开不要钱"省心 —— 用户明确要的是「草稿纸留着、秘书叠在它上面」,不是关掉重开。
    // 秘书要不要因为草稿纸开着而隐身,见下面 `butlerShown` 那条(只看 `modalUpNonScratch`,
    // 不看 `scratchUp`);她叠在草稿纸上面的 z-index,见 `.butler-drawer` 那条 CSS 注释。
  }, [butlerOpen])
  /**
   * 退场中:`butlerShown` 已经落下,但卡还要留在 DOM 里演完那一小段「被收回按钮里」
   * (2026-08-13 用户 #1「隐藏时缺少动画」)。三块一起延后,不然卡还在演、绳子已经没了。
   * 少动效档位下它恒为 false —— 理由见 useButlerLeave。
   */
  const butlerLeaving = useButlerLeave(butlerShown)
  const butlerMounted = butlerShown || butlerLeaving
  /**
   * `butlerLeaving` 的真值**晚一拍**到:`useButlerLeave` 靠 `useLayoutEffect` 里的 `setLeaving(true)`
   * 追上 `butlerShown` 的下降沿,而 React 对"一次 setState 触发的同步补渲染"不会把两次提交的
   * passive effect 合并成一次——`butlerShown` 刚落下的那一次提交里,`butlerLeaving` 读到的还是
   * 上一刻的 `false`(补渲染要等这次提交的 layout effect 全部跑完才排上),于是依赖
   * `[butlerShown, butlerLeaving]` 的 effect 会先拿着 `(false, false)` 这组**自相矛盾**的组合
   * 跑一次,几毫秒后才等到 `(false, true)` 把它纠正回来。
   *
   * 旧 DOM 版秘书之所以没事:`open={butlerMounted}` 是**渲染期间**直接算的 prop,这两次提交
   * 之间 React 不会把中间那次拿去走一次浏览器绘制(layout effect 保证在 paint 之前补完),
   * 肉眼和下游都只看得到最终那次。这里不一样——下面两处都是**跨进程/跨文档**的副作用
   * (IPC 发送 / 写 DOM 属性),副作用这件事本身在第一次提交就已经做出去了,没有"反正没画出来"
   * 这层保护:2026-10-04 真机探针 butler-morph-probe.mjs 的 BM3(展开到一半被打断、恰好撞上
   * `useButlerAutoHide` 计时收起)就是这么把 `(false, false)` 发给秘书自己的文档,净effect 是
   * `.butler-drawer` 直接 `display:none`、聊天内容跟着清空,`leaving` 那半句动画完全没有机会播。
   *
   * 治法:不等 `butlerLeaving` state 追上来——渲染期间直接比较"上一次的 `butlerShown`",
   * 下降沿当场判定("刚从真变假"=一定要进入退场态,不管 `useButlerLeave` 那头的 state 到了没)。
   *
   * ⚠️ 2026-10-04 第二笔(真机触发的回归,表现是"秘书隐藏时抖一下"):上面原来用的是
   * `useState` + "渲染期间调 setState 纠正派生状态"那套写法——**不是** React 认可的那种。
   * React 文档那个模式(`usePrevious`/"Adjusting state when a prop changes")的关键是:
   * 判断“变了”之后要**立刻用判断出来的值 bail 掉这次渲染**,让 React 拿**重新整个调用一遍**
   * 组件函数算出来的那份输出去提交——旧那次渲染里已经算出来的 `justLeftButlerShown` 连同它
   * 整个渲染结果都会被**扔掉**,不会有任何一部分留到提交里。于是实际发生的是:
   *   Pass A(`butlerShown` 刚变 false 这次):`prevButlerShown`(旧,true)≠`butlerShown`
   *     (新,false)⇒ 调 `setPrevButlerShown(false)`⇒ React 整个扔掉这次调用,立刻重跑。
   *   Pass B(重跑那次,**真正提交的是这次**):`useState(butlerShown)` 这次吐出的
   *     `prevButlerShown` 已经是刚写的新值(false)⇒ 和 `butlerShown`(false)相等 ⇒
   *     `justLeftButlerShown = false && true = false` ⇒ `butlerLeavingSettled` 退回
   *     `butlerLeaving`(还是旧值 false,`useButlerLeave` 的 `useLayoutEffect` 这时还没跑)。
   * 这正是本该被这段代码挡掉的 `(false, false)` 那一拍——没挡住,原样发了出去:秘书原生 view
   * 被 `setVisible(false)` 真的藏起来一帧,几毫秒后 `useButlerLeave` 的 layout effect 把
   * `leaving` 补上 true,第二次提交再发一次 `(false, true)` 把它拉回来、`recompute()` 重跑一遍
   * ——这一藏一拉就是用户看到的那一下「抖动」。旧 DOM 版秘书上这同一个 bug 一直在(查
   * git blame 是 Stage 1 d76b96f 带进来的,不是今天这次「搬文档」提交 3a7a60c 写的),只是
   * 那时候副作用只是设一个 CSS 属性 + 发一条 IPC,肉眼看不出来;秘书摘成独立 WebContentsView
   * 之后同一个 bug 第一次有了看得见的后果(`setVisible` 真的会让一块原生矩形消失再出现)。
   *
   * 治法:换成 `useRef`——它不触发 React 那套"渲染期间调 setState ⇒ 整个重跑"的机制,
   * 读的就是上一次提交**真正留下**的值,不会被同一帧的纠正悄悄吃掉。
   */
  const prevButlerShownRef = useRef(butlerShown)
  const justLeftButlerShown = prevButlerShownRef.current && !butlerShown
  prevButlerShownRef.current = butlerShown
  const butlerLeavingSettled = justLeftButlerShown ? true : butlerLeaving
  /**
   * Stage 3e:秘书本体(`<ButlerHub>`)挪进独立 WebContentsView 之后,`<HangerCord>`/
   * `<ButlerVine>`/`<ButlerLinkCable>` 这几块装饰物没法再靠 `.butler-drawer.is-open ~ .bhang`
   * 这类相邻兄弟选择器拿开合状态——那个 `.butler-drawer` DOM 节点已经不在这份文档里了
   * (它现在活在秘书自己的文档里)。改成在这份文档的 `:root` 上盖一个三态属性,styles.css
   * 里原来那约 40 条 `.butler-drawer.is-X ~ .bhang...` 选择器机械地换成了
   * `:root[...][data-butler-state='X'] .bhang...`(X = open/leaving/hidden,和
   * butler-hub.tsx 给 `<aside>` 本体定三态 class 的三元表达式是同一套判据、只是换了个落点)。
   * 不碰 `.butler-drawer` 自身的那批选择器(没有 `~`、本来就是描述它自己或它的后代)—— 它们
   * 在秘书自己的文档里原样有效,不需要跟着改。
   */
  useEffect(() => {
    document.documentElement.dataset.butlerState = butlerShown ? 'open' : butlerLeavingSettled ? 'leaving' : 'hidden'
  }, [butlerShown, butlerLeavingSettled])
  /**
   * Stage 3a(秘书独立 WebContentsView):喂给 main 进程"真开着"/"正在退场"——不带矩形,
   * 矩形由 main 进程自己拼(host 窗口宽度 + 秘书自己上报的尺寸,见 butler-view.ts 的
   * recompute())。喂 `butlerShown` 而不是 `butlerOpen`,理由和上面 `useButlerAutoHide`
   * 那条一样:模态/标题栏下拉开着时她是隐身的,这时候原生 view 也不该露出来。
   *
   * ⚠️ 2026-10-04 补(真机探针 butler-summon-probe.mjs 抓到的坑):以前只喂 `butlerShown`
   * 一个布尔值,main 进程拿它直接 `setVisible()`——原生 view 一关就瞬间消失,秘书自己文档里
   * `.is-leaving` 那段 240ms 淡出动画(2026-08-13 用户报的"隐藏时缺少动画"那条修复)从没
   * 真正播放过,因为 `<ButlerHub>` 的 `open` 在秘书那份文档里一直是写死的 `true`。现在
   * 连 `butlerLeaving` 一起喂过去:main 进程按 `open || leaving`(=这里的 `butlerMounted`)
   * 决定原生可见性,两位本身原样转发给秘书文档驱动真正的 `<ButlerHub open leaving>`。
   *
   * ⚠️ 喂的是 `butlerLeavingSettled`,不是 `butlerLeaving` 本尊——见上面那段 ⚠️,后者在
   * `butlerShown` 刚落下的那一拍会滞后读到 `false`,跨进程发一次就再也收不回来。
   *
   * ⚠️ 2026-10-04 第三位:`butlerSelfOpened`。「你叫她出来 ⇒ 光标立刻进她的输入框;她自己
   * 弹出来 ⇒ 不抢键盘」这条规矩(2026-08-04 用户拍板,见 useButler.ts 那段头注)原先整条
   * 活在主窗口这份文档里——`<ButlerHub>` 就挂在这儿,`selfOpened` 是个本地 prop。Stage 3e
   * 把 `<ButlerHub>` 摘进秘书自己的 WebContentsView 之后这位断了:那份文档读不到这边的
   * state,一路吃默认值 false,于是她自弹时照抢。接回来之后两个消费者同源——秘书文档那边
   * 管 DOM 的 activeElement,main 那边管这块原生 view 的键盘焦点(butler-view.ts 的
   * `focusOnShow`/`pendingFocus`),两件事缺一不可。
   *
   * ⚠️ 依赖里带 `butlerSelfOpened` 是必须的,但**别**担心它多发一次:`setButlerSelfOpened`
   * 和 `setButlerOpen` 永远在同一个事件回调里成对调用(useButler.ts:168 / App.tsx:5749),
   * React 批处理成一次渲染,所以这条 effect 看到的是同一拍的两位,不会先发一条 false 再
   * 改口——那会在她自弹的那一刻先抢一次键盘。
   */
  useEffect(() => {
    window.api?.butlerView.sync(butlerShown, butlerLeavingSettled, butlerSelfOpened)
  }, [butlerShown, butlerLeavingSettled, butlerSelfOpened])
  /**
   * Esc 关掉整块面板——焦点在**主窗口**这边时的那条路。
   *
   * ⚠️ 2026-10-04(Stage 3e 收尾补的坑):这一档以前是 butler-hub.tsx 里的
   * `useCancelable(CANCEL_LEVEL.MODE, () => { ...; onClose() })`,和主窗口共用同一份
   * cancel-stack 实例(`<ButlerHub>` 那时就挂在这份文档里)。秘书摘成独立 WebContentsView
   * 之后,那份 `useCancelable` 跟着 `<ButlerHub>` 一起搬进了秘书自己的文档——是另一个
   * webContents、另一个 JS 运行时,和这份主窗口文档的 cancel-stack 是两份完全独立的实例。
   * 结果是:焦点落在主窗口(没有特意点进秘书聊天框)时按 Esc,面板可见、但没有任何一层
   * cancel-stack 知道"该把它关了"——面板纹丝不动,也不报错。真机探针(butler-hanger-probe.mjs
   * 的"收起后"一组)就是在这个场景下抓到的:关完设置覆盖层,焦点落回 body,按 Esc 收不起秘书。
   * 焦点真的在秘书聊天框里的那条路另修(`butlerView.closeRequest`,见 channels.ts 同名头注 +
   * butler-standalone.tsx 的 `onClose`),这两条路互不冲突、各自服务各自的焦点场景。
   */
  useCancelable(CANCEL_LEVEL.MODE, () => {
    if (!butlerShown) return false
    setButlerOpen(false)
    return true
  })
  /**
   * 她自弹的抽屉,事情过去了自己收回去(六个闸门与取舍见 butler-autohide.ts 的头注)。
   *
   * 收起走的就是 `setButlerOpen(false)` —— 和 `yieldRightPane()` 同一句,所以退场动画、
   * 角标、草稿的待遇跟你自己收起来时完全一致(抽屉常驻挂载,什么都不丢)。
   *
   * ⚠️ 喂进去的是 `butlerShown` 而**不是** `butlerOpen`:模态/标题栏下拉开着时她是
   *    `display:none` 的,那时候计时就等于"在你看不见她的时候把她收了" —— 而 `open` 为假
   *    在判定里是**暂停**(续命),弹窗关掉后她滑回来,重新数完整一轮。这正是用户否掉
   *    「窗口失焦照样计时」的同一条理由(见闸门 ⑤)。
   */
  useButlerAutoHide({
    seconds: autoHideSec,
    open: butlerShown,
    selfOpened: butlerSelfOpened,
    busy: butlerBusy,
    hold: butlerHold,
    arrivalSeq: attentionSeq,
    activitySeq: butlerActivitySeq,
    pointerInside: butlerPointerInside,
    onHide: useCallback(() => {
      setButlerOpen(false)
      // 这次露面就此结束:**不清掉的话**,你随后点头像叫她出来那次仍算"她自弹的",
      // 于是又会自己滑走一次(而那次是你要用她)。下次她真的自弹时 useButler 会重新置真。
      setButlerSelfOpened(false)
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
  })
  // `titlebarPopover` 在上面(butlerShown 那儿)—— 那条也用它。
  // ⚠️ 这里**不再单列 `!tasksActive`**(G 组):待办那一层已经登记进 `modalUp` 了。
  // ⚠️ 秘书抽屉**不在**这条判据里 —— 她不是"铺满主区"的模态,开着她不该让整块原生
  //    预览退场;她和预览的重叠只在下面 bounds 计算里按矩形精确裁剪。
  const previewVisible = previewOpen && !!activeSiteId && !modalUp && !titlebarPopover && !codeActive && !notesActive
  /**
   * **「让位冻结帧」**(2026-11-05,方案 C;方案对比与实测见 设计文档)。
   *
   * 上面 `modalUp` / `titlebarPopover` 两条让原生预览整块藏掉,是因为它画在 DOM 之上、
   * z-index 够不着 —— 但藏掉的代价是浮层开着的那段时间右侧一片空白(用户拿文件标签的 iframe
   * 预览一比,那边浮层底下页面还在)。现在改成:**先给这一页拍一帧,铺进 host 里,再藏原生视图**。
   * 浮层于是盖在一张和原页一模一样的静止图上;关掉浮层原生视图回来,那张图随后撤掉。
   *
   * `previewYielding` = 预览区此刻**本该**显示着网页、只是被浮层/模态逼着让位。只有这种
   * 情况才拍:切到代码档 / 面板收起 / 没有站点标签时,那块区域压根不在屏幕上,拍了也没人看。
   *
   * ⚠️ 冻结帧是**静止**的:浮层开着期间页面上的动画、HMR 刷新都不会反映出来,关掉浮层原生
   *    视图一回来就是最新的。这是方案 C 认下的代价。
   */
  const previewYielding = previewOpen && !!activeSiteId && !codeActive && !notesActive && (modalUp || titlebarPopover)
  const [frozen, setFrozen] = useState<{ siteId: string; src: string; w: number; h: number } | null>(null)
  const frozenRef = useRef(frozen)
  frozenRef.current = frozen

  /**
   * 刚被展开的那几块面板,拼成根节点 `data-entering` 的值(见那儿的注释)。
   *
   * ⚠️⚠️ **原生预览视图正显示时,右面板那一条要摘掉。** 预览的内容是 `WebContentsView`,
   *    画在 DOM **之上**、靠 IPC setBounds 跟随;给这一层做淡入的话淡的只是它周围那圈壳,
   *    里面的网页原样硬切 —— 一块在淡、一块不淡,比两块都不淡更像坏了。
   *    另外三块(工具条 / 历史栏 / 底部终端)与原生视图无关,照常演。
   */
  const enteringPanels = Object.entries(panels.entering)
    .filter(([id, on]) => on && !(id === 'right' && previewVisible))
    .map(([id]) => id)
    .join(' ')

  // 录音中的 Esc = 丢掉这段话。没有它,唯一的出口是再点一下麦克风,而那是"停止并定稿" ——
  // 说错了反而被写进输入框。挂 window 而不是 textarea:点完麦克风焦点在按钮上。
  // 只在没有更高优先级的 Esc 时才响应(弹窗 / 工具详情 / @mention 各有各的监听),否则
  // 一下 Esc 会同时关掉两样东西。
  //
  // **RUNNING 层**(2026-08-14 收编)。原先它手写了一整套守卫:
  //   `if (modalUp || toolDetailTarget != null || mentionOpenRef.current) return`
  // —— 也就是"别人开着就别响应"。那正是取消链免费给的东西:那些浮层各自登记在更内的层上,
  // 排在这条前面,轮不到它。守卫因此整条删掉了,而**行为一个字没变**;
  // 好处是以后新加一个浮层,不必回来往那串 `||` 里再补一项(漏补的表现是"录音被莫名取消")。
  // IME 那道判断搬进了 cancel-stack 的路由(对所有层统一生效)。
  useCancelable(CANCEL_LEVEL.RUNNING, () => {
    if (voicePhase !== 'recording') return false
    voiceCancel()
    return true
  })
  const activeSiteLoaded = activeSite?.loadedName ?? null
  useEffect(() => {
    const host = previewHostRef.current
    if (!host || !previewVisible || !activeSiteId) {
      const hideAll = (): void => window.api.preview.sync(null, { x: 0, y: 0, width: 0, height: 0 }, false)
      const fr = frozenRef.current
      // 不是"让位"(区域不在屏幕上),或者这一页已经冻好了一帧(浮层开着时依赖又变了一次)
      // ⇒ 直接藏,和改之前一样。
      if (!host || !previewYielding || !activeSiteId || (fr && fr.siteId === activeSiteId)) {
        hideAll()
        return
      }
      // ── 让位冻结帧:先拍、等图真画上屏,再藏原生视图 ──────────────────────────────
      // 顺序不能反:先藏再拍 ⇒ 中间是一块空白,图到了再"啪"地出现,比一直空白还扎眼。
      // 代价是拍照这几十毫秒里浮层顶端仍被原生视图压着 —— 上限 FREEZE_WAIT_MS,拍不出来
      // 就照旧直接藏(退回改之前的行为)。迟到的图仍然铺上去,只是不再等它。
      const siteId = activeSiteId
      const r = host.getBoundingClientRect()
      let alive = true
      let hidden = false
      const hideOnce = (): void => {
        if (!alive || hidden) return
        hidden = true
        hideAll()
      }
      const timer = setTimeout(hideOnce, FREEZE_WAIT_MS)
      void window.api.preview
        .capture(siteId)
        .then(async (src) => {
          if (!alive) return
          if (!src) return hideOnce()
          // decode 完再挂:一张 2x 屏的大 JPEG 解码要十几到几十毫秒,没解完就藏原生视图,
          // 那一拍 <img> 还是空的。
          const img = new Image()
          img.src = src
          await img.decode().catch(() => {})
          if (!alive) return
          setFrozen({ siteId, src, w: r.width, h: r.height })
          // 两拍 rAF:第一拍 React 提交、第二拍浏览器把 <img> 合成上屏,之后再让原生视图走。
          requestAnimationFrame(() => requestAnimationFrame(hideOnce))
        })
        .catch(hideOnce)
      return () => {
        alive = false
        clearTimeout(timer)
      }
    }
    // Stage 3e(秘书改独立 WebContentsView)之前,这里要靠 `document.querySelector(
    // '.butler-drawer')` 量秘书抽屉的矩形、手动收窄发给主进程的预览 bounds,原因是秘书是
    // DOM 浮层、原生预览永远画在 DOM 之上,z-index 够不着。现在秘书自己也是原生 view 了,
    // 两块原生 view 谁盖谁只看 `contentView.children` 的插入顺序(main/butler-view.ts 的
    // `attach()`/`bringToFront()` 保证秘书排在预览后面,天然画在上面)——预览发全宽矩形
    // 即可,不用再抠任何洞,这是本次改造里最痛快的一处删除。
    const sync = (): void => {
      const r = host.getBoundingClientRect()
      window.api.preview.sync(activeSiteId, { x: r.left, y: r.top, width: r.width, height: r.height }, true)
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(host)
    window.addEventListener('resize', sync)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', sync)
      // ⚠️⚠️ **这里不再 `sync(null,…)` 把视图藏起来**(2026-10-09,用户报的"预览钉住了,
      //    切会话还是闪一下")。依赖数组里有 `activeId`,而 `activeId` 是**会话**标签 ——
      //    预览标签一旦钉成常驻(per-project),切会话时 `activeSiteId`/`previewVisible`
      //    一个字都不变,变的只有它。旧写法于是在同一次提交里先发一条"全藏"、紧接着再发
      //    一条"显出来":两条都是 `ipcRenderer.send`,主进程分两拍处理 ⇒ 中间夹着至少一个
      //    合成帧,那块原生矩形真的消失再出现(同一个 bug 的秘书版在 4970 那段里写过)。
      //    `activeId` 留在依赖里是**对的**(下面那条 ⓘ),错的是用卸载钩子去表达"藏"。
      // ⓘ 那"该藏的时候谁来藏":还是这个 effect 自己 —— 任何让它该藏的变化(面板收起、
      //    切到代码档、模态盖上来、host 被卸载)都会改动依赖、重跑一次,然后撞上开头那个
      //    早退分支发 `sync(null,…)`。唯一漏掉的是"整块界面卸载"(关窗),补在下面。
    }
    // Re-sync when the active site or its content changes, so the right view shows.
    // `activeId` 在列:host 那个 DOM 节点挂在 `previewOpen && activeTab` 下面,会话全关掉时
    // 它会消失而上面几位可能一动不动(常驻标签不属于任何会话)—— 靠这一位重跑去撞早退分支。
  }, [previewVisible, previewYielding, activeSiteId, activeId, activeSiteLoaded, device])
  // 冻结帧什么时候撤:不再让位了(浮层关了 ⇒ 原生视图已经回来;或者区域整个不在屏幕上了),
  // 或者换了站点标签(那张图是别的页的)。原生视图回来的那一下**晚一点撤**:sync(…,true) 是
  // 单向 IPC,主进程 setVisible 之前同步撤图会夹一帧空白;原生视图画在 DOM 之上,图多留
  // 这一会儿也没人看得见。
  useEffect(() => {
    if (!frozen) return
    if (previewYielding && frozen.siteId === activeSiteId) return
    const t = setTimeout(() => setFrozen(null), previewVisible ? FREEZE_LINGER_MS : 0)
    return () => clearTimeout(t)
  }, [frozen, previewYielding, previewVisible, activeSiteId])
  // 关窗/整棵树卸载时把原生视图摘掉 —— 上面那个 effect 的清理函数不再负责"藏"(见那儿的
  // ⚠️),而卸载是唯一不会有"下一次重跑"来接手的路径,所以单列一个空依赖的 effect 兜住。
  useEffect(() => () => window.api.preview.sync(null, { x: 0, y: 0, width: 0, height: 0 }, false), [])

  // ── ⌘F:查找栏的两条驱动 ────────────────────────────────────────────────────
  // 一条栏、两套底层机制,差别全收在这个对象里(见 find-bar.tsx 的 FindDriver)。
  const findDriver: FindDriver = useMemo(
    () =>
      find === 'preview'
        ? {
            // 预览容器:请 Chromium 去找,战果异步从 `preview:found` 回来 ⇒ 这里返回 null。
            // 视图还不存在时**什么都不做**(而不是退回搜对话)—— 焦点既然在预览里,
            // 那块视图就一定在;真的没有的话,静默的 0/0 比"悄悄换了个地方搜"诚实。
            run: (q, _index, forward) => {
              if (activeSiteId) window.api.preview.find(activeSiteId, q, forward)
              return null
            },
            stop: () => {
              if (activeSiteId) window.api.preview.findStop(activeSiteId)
            }
          }
        : find === 'doc'
        ? {
            // 右面板那份文档(md 文件预览 / 方案):就地找,战果同步就有 —— 和对话那条
            // **走的是同一个 runChatFind**,差别只在容器和"data-row 现打"那一步(find-doc.ts)。
            // 那块外壳怎么认(以及为什么必须限定在右面板里)全在 `docAnchor` 上。
            //
            // ── html 预览是同一块 doc 区域,但底下是另一套机制(2026-09-15)──────────
            // 那是一枚 `sandbox="allow-scripts"` 的 iframe(**不透明源**),这边读不到它一个
            // 文本节点 —— 所以"找"在墙那边做(注进去的桥脚本),这里只递一句 `(q,i)` 过去,
            // 战果异步从 `onHtmlFound` 回来 ⇒ 和预览容器那条一样**返回 null**(看 tally)。
            // 顺序是先问 md 再问 html:两者互斥(右面板那个槽是互斥分支),先问谁都行,
            // 而 md 那条是同步的、问一次几乎免费。
            run: (q, index) => {
              const anchor = docAnchor()
              const root = docRootIn(anchor)
              if (root) return runDocFind(root, q, index)
              const frame = htmlFrameIn(anchor)
              if (frame) runHtmlFind(frame, q, index)
              return null
            },
            // 高亮是全局注册的 CSS Custom Highlight(find-chat.ts 的 HL_ALL/HL_ON),
            // 摘的时候不分容器 —— 所以这里和对话那条共用同一个 clear。
            // html 那边那两层在**另一个 document 的注册表**里,清不到,得单说一句。
            stop: () => {
              clearChatFind()
              const frame = htmlFrameIn(docAnchor())
              if (frame) clearHtmlFind(frame)
            }
          }
        : {
            // 对话记录:就地找,战果同步就有。认的是 `data-focus-region="chat"` 那一份 ——
            // 每个标签都渲染一份时间线,`querySelector('.chat__log')` 给的是 DOM 里的第一个
            // (整段理由在 activeChatLog 上)。
            run: (q, index) => {
              const el = activeChatLog()
              return el ? runChatFind(el, q, index) : null
            },
            stop: clearChatFind
          },
    [find, activeSiteId]
  )

  /**
   * 右面板那份文档上的那条查找栏 —— **由这里造好,递进面板里去画**(FilePreviewPane /
   * PlanView / NotesPane 的 `findBar` prop)。
   *
   * 为什么不像另外两条那样就地画在 App 的 JSX 里:那两块容器(对话、预览容器)的外壳本来
   * 就长在 App 里,而这一块的外壳在组件内部 —— 栏必须落在 `data-focus-region="doc"` **里面**,
   * 否则它自己的输入框一拿到焦点,层栈就从 doc 掉回 global,"栏开着时再按一记 ⌘F"会被判成
   * chat(表现:这条栏原地消失,会话面板上另开一条)。整段判据在那两个 prop 上。
   *
   * `key`:换一份文档就重挂 —— 查询串和命中序号都是**这一份**的,而且高亮画的是上一份
   * 文档里的 Range(那些节点已经卸载了,数字却还挂着)。同对话那条 `key={activeId}`。
   */
  // `useMemo`:它会递进 memo 的 EditorPane(optimization-review P2)——每次渲染新造一个元素的话,
  // 栏开着期间活跃那块面板仍是每帧重渲。依赖就是 JSX 里读到的全部值(onClose 只碰 setter 与
  // 模块级 focusRegion)。
  const docFindKey = activeRight?.id ?? ''
  const docFindBar = useMemo(() =>
    find === 'doc' ? (
      <FindBar
        key={docFindKey}
        scope="doc"
        driver={findDriver}
        // md / 方案那两档是**同步**驱动(`run` 返回真战果),`FindBar` 里 `local ?? tally`
        // 那一句让它们压根走不到这个 prop 上;只有 html 那档 `run` 返回 null,才轮到它。
        // 所以这里给 `findTally` 是安全的 —— 不是"两种战果打架",是那两档从不读它。
        tally={findTally}
        focusNonce={findNonce}
        onClose={() => {
          setFind(null)
          setFindTally(null)
          // ⚠️ **焦点要交还给那份文档**,不能让它掉回 body —— 掉回去层栈就塌成 ['global'],
          //    于是「Esc 关掉、再按一记 ⌘F」会被判成 chat,栏跑去会话面板上开。
          //    同对话那条 onClose 里的 `inputRef.current?.focus()`,只是这边交还的是区域本身。
          focusRegion('doc')
        }}
      />
    ) : null,
    [find, docFindKey, findDriver, findTally, findNonce]
  )

  // 预览容器的战果(命中数 + 第几个)。**认 viewId** —— 别的标签里那块视图上一次查找的
  // 收尾回执会晚一步飘过来,不筛的话眼前这条栏上的数字会被一个不相干的页面改掉。
  useEffect(
    () =>
      window.api.preview.onFound((r) => {
        if (r.viewId !== activeSiteId) return
        setFindTally({ total: r.matches, at: r.ordinal })
      }),
    [activeSiteId]
  )

  // html 预览那份文档的战果 —— 从 iframe 里 postMessage 上来(find-html.ts)。
  //
  // ⚠️ `find !== 'doc'` 时**不挂**:这个监听器是装在 window 上的,而预览页面自己往父窗口
  //    postMessage 是常事(稿子里那些 demo)。虽然 `onHtmlFound` 里三道判据(source / k / t)
  //    已经把它们全挡在外面了,但"没在搜的时候一条消息都不看"是更短的那条路。
  // ⚠️ frame 是**每次现问**的,不能定住:iframe 带着 `previewKey`,刷新 / 切源码 / 换文件
  //    都会换掉一枚新的(整段在 onHtmlFound 的 @param frameOf 上)。
  useEffect(() => {
    if (find !== 'doc') return
    return onHtmlFound(() => htmlFrameIn(docAnchor()), setFindTally)
  }, [find])

  // 换了对话 / 换了预览标签 ⇒ 收起查找栏。
  // 不收的话有两个当场能看见的坏结果:① 对话那边的 CSS 高亮画在**上一份**时间线的 Range 上,
  // 那些节点已经被 display:none 藏起来了(高亮不见了,`3/17` 还挂着);② 预览那边 Chromium
  // 的查找态是**每个 webContents 一份**,栏里的数字说的是另一个页面的事。
  // ⚠️ 卸载时 FindBar 自己会 stop(见它那个 useEffect 的清理),所以这里只管关。
  // ⚠️ `activeRight?.id` 而不只是 `activeSiteId`:换预览标签这件事对 site 标签由后者覆盖,
  //    但**两个 md 标签之间切换**时 activeSiteId 恒为 null —— 不收的话高亮画在已经卸载的
  //    上一份文档的 Range 上,栏里那个 `3/17` 说的是另一份文件的事。
  // ⚠️ `codeActive` 同理,而且是 2026-09-14 第二轮才必需的:「代码」tab 里那份 md 预览
  //    现在**也是**一块 doc 区域,而在「代码 ⇄ 预览标签」之间切换时 activeRightId 一个字
  //    都不变 —— 不收的话查找栏会横跨两份完全不同的文档活着。
  useEffect(() => {
    setFind(null)
    setFindTally(null)
  }, [activeId, activeSiteId, activeRight?.id, codeActive, notesActive])

  /**
   * 当前项目靠不靠**这台机器上的 Claude 登录**:Claude Code、跑在本机、用订阅账号。
   * 用 Codex、网关账号或远程节点的项目都不靠它 —— 不查,也不挂那条「Claude 账号没连上」。
   * 节点清单还没到手时 activeRuntime 会回落成 claude-code,所以先认清节点。
   */
  const needsLocalClaudeLogin =
    projectList.projects.length > 0 &&
    (!!activeHarness || activeHarnessId === LOCAL_CLAUDE_HARNESS_ID) &&
    activeRuntime === 'claude-code' &&
    !activeEngineRemote &&
    resolvedMainAccount?.kind === 'subscription'
  // Proactive login precheck — banner guidance instead of first-turn failure. 第一次用到时查一趟。
  const loginUnchecked = authOk === null
  useEffect(() => {
    if (!needsLocalClaudeLogin || !loginUnchecked) return
    void window.api.auth
      .precheck()
      .then((r) => setAuthOk(r.likelyLoggedIn))
      .catch(() => setAuthOk(true)) // fail open: don't nag if the check itself failed
  }, [needsLocalClaudeLogin, loginUnchecked])
  // preview.onError 订阅/clearPreviewError/fixPreviewError 搬进了 useRightPane.ts
  // (P3-1 第 5 簇)。

  // S3: load the project registry on mount. setProjectList 是 useProjects() 里 useState 的
  // setter,穿过 hook 边界之后规则看不出它稳定,但它就是稳定的。
  useEffect(() => {
    void window.api.project.list().then(setProjectList).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // 挂载时把每台已注册 harness 的能力矩阵取回来,填进 harnessCaps。取不回来的(driver 未实现/抛错)
  // 就不进表 —— capsForProject 对缺表的 harness 回落全绿,控件维持今天的行为,绝不因为一台离线的
  // 节点把本机标签的控件也藏了。harness:caps 自身对坏 driver 已做本机兜底,这里再包一层 catch。
  //
  // ⚠️ 依赖里带上 `settingsOpen`(2026-09-14 补,同上面 `pinnedModelIds` 那条一样的毛病):
  // 设置页里新建/删除节点(harness-settings.tsx)改的是它自己那份本地状态,不会告诉这儿。
  // 之前只在挂载时取一次,于是「设置里新建了一台节点」在 `harnesses` 这份快照上永远看不见,
  // 新建项目卡(H4i 判「有得选吗」就读它)找不到新节点、甚至可能因为 `multiHarness` 算出 false
  // 而干脆不出现 —— 都得整个 app 重启、这个 effect 重新挂载一次才补上。跟着 `settingsOpen`
  // 一起刷:关掉设置面板那一刻就补齐,不用等重启。
  const projectBindings = projectList.projects.map((p) => p.harnessId ?? '').join()
  useEffect(() => {
    let alive = true
    void window.api.harness
      .list()
      .then(async (list) => {
        // 清单本身**先落地**,不等 caps —— 它只用来决定「新建项目要不要先问节点」(H4i),
        // 而 caps 那一轮里任何一台慢节点都会把它一起拖住。
        if (alive) setHarnesses(list)
        const entries = await Promise.all(
          list.map(async (h) => {
            try {
              return [h.id, await window.api.harness.caps(h.id)] as const
            } catch {
              return null
            }
          })
        )
        if (!alive) return
        setHarnessCaps(Object.fromEntries(entries.filter((e): e is readonly [string, HarnessCaps] => e !== null)))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
    // 项目浮层里换引擎可能当场登记一台新节点:绑定变了就重取,不然这台在快照里查不到、按 Claude 显示。
  }, [settingsOpen, projectBindings])
  // The mount-only dev-status subscription needs the CURRENT project list (to ignore
  // events for removed projects), so route it through a live ref.
  const projectsRef = useRef(projectList.projects)
  projectsRef.current = projectList.projects

  /**
   * 移出列表. Main goes FIRST and the renderer cleans up only after it answers — the
   * reverse order looks tidier but isn't: clearing the tabs while `pid` still names the
   * doomed project makes the ensure-a-tab effect (which runs in that same commit) mint a
   * replacement tab for it, and that tab is then invisible, unreachable, and persisted
   * forever. Nothing depends on cleaning up first: agent events for dropped tabs are
   * already no-ops (routed by runId), and preview.close works just as well afterwards.
   */
  function removeProjectFromStrip(id: string): void {
    void window.api.project
      .remove(id)
      .then((list) => {
        if (!list) return
        setProjectList(list)
        flushKillsForProject(id)
        const st = stateRef.current
        const next = stateAfterRemove({ tabs: st.tabs, resident: editorMountedIds, byProject: rightSel }, id)
        // Native preview views belong to main and outlive their tab — close them by hand.
        for (const t of next.droppedTabs) t.rightTabs.forEach(disposeRightTab)
        // 常驻标签同理——项目移出列表,它名下常驻的 site 原生视图也要连带销毁,否则主进程
        // 那边留一块再也点不到的僵尸视图(同 rightSel/editorMountedIds 这两个同作用域字典
        // 已经在做的清理,见 pinnedTabs 声明处的注释)。
        for (const rt of pinnedTabs[id] ?? []) disposeRightTab(rt)
        setPinnedTabsState((prev) => {
          const { [id]: _gone, ...rest } = prev
          return rest
        })
        setClosedPanels((prev) => {
          if (!prev || !(id in prev)) return prev
          const { [id]: _gone, ...rest } = prev
          return rest
        })
        setTabs(next.tabs)
        setEditorMountedIds(next.resident)
        setRightSelState(next.byProject as Record<string, string | null>)
        const { [id]: _goneVitals, ...restVitals } = paneVitalsRef.current
        paneVitalsRef.current = restVitals
        // (原先这儿还要抹掉 devByProject 里那一格。I4 之后那份 state 没了 —— 项目标签上
        //  那颗绿点是从 tabs 的 site 标签现算的,上面 setTabs 一落它就跟着没了。)
        editorCmdRefs.current.delete(id)
        pendingEditorOpenRefs.current.delete(id)
        // 这个项目在底部终端里的那一路 shell:摘掉它 = TerminalPanel unmount = kill 掉 pty。
        // 不摘的话,一个已经不在标签条上的项目还留着一路后台进程,而界面上再也点不到它。
        setTermProjectIds((prev) => prev.filter((x) => x !== id))
        setOpenProjectIds((prev) => {
          const kept = prev.filter((x) => x !== id)
          localStorage.setItem(OPEN_KEY, JSON.stringify(kept))
          return kept
        })
        for (const key of projectLocalKeys(id)) localStorage.removeItem(key)
      })
      .catch(() => {})
  }

  /**
   * 关闭项目 — take the tab away and let go of the running work (main ENDS its agent
   * sessions, stops its dev server, drops its watcher/terminals). The registry entry and
   * the CONVERSATIONS stay: reopening puts the chats back, each resumable via its stored
   * sessionId. Deleting conversations belongs to 移出列表 only.
   */
  function closeProject(id: string): void {
    const land = landingAfterClose(openProjectIds, projectList.projects, id, pid)
    flushKillsForProject(id)
    // Defensive: main lets go of the project's resources, but a stale preload/main (an
    // `npm run dev` session that outlived the bridge change) would make this method
    // missing and throw synchronously — taking the whole local teardown down with it, so
    // the button would look dead. Degrade to "the tab closes; main keeps its resources
    // until restart" instead of doing nothing at all.
    try {
      void window.api.project.close?.(id)?.catch?.(() => {})
    } catch {
      /* bridge not available (version skew) — the UI teardown below still runs */
    }
    const next = stateAfterClose(
      { tabs: stateRef.current.tabs, resident: editorMountedIds, byProject: rightSel },
      id
    )
    // Native preview views are main-side objects that outlive their (kept) tabs — a closed
    // project must not leave WebContentsViews behind. The tab's rightTabs are rebuilt when
    // it is next shown, so dropping them here is the honest state.
    for (const t of next.keptTabs) {
      t.rightTabs.forEach(disposeRightTab)
    }
    // 常驻标签待遇同 rightTabs:项目关闭(会话还在)——常驻 site 的原生视图销毁,常驻区清空成
    // `[]` 而不是删键(项目还在打开列表里,只是右侧运行态归零,同下面 rightTabs:[] 那句一个
    // 语义)。选中态不用在这儿单独抹:上面 `stateAfterClose` 已经把 `rightSel` 里这个项目
    // 那一格删掉了,归一后落回默认档「代码」—— 而常驻标签刚被清空,那本来就是唯一还剩的落点。
    for (const rt of pinnedTabs[id] ?? []) disposeRightTab(rt)
    setPinnedTabsState((prev) => ({ ...prev, [id]: [] }))
    setTabs((prev) =>
      prev.map((t) =>
        t.projectId === id
          ? { ...t, rightTabs: [], activeRightId: '', running: false, compactingSince: null }
          : t
      )
    )
    setEditorMountedIds(next.resident)
    setRightSelState(next.byProject as Record<string, string | null>)
    const { [id]: _goneVitals, ...restVitals } = paneVitalsRef.current
    paneVitalsRef.current = restVitals
    editorCmdRefs.current.delete(id)
    pendingEditorOpenRefs.current.delete(id)
    setOpenProjectIds((prev) => {
      const next2 = prev.filter((x) => x !== id)
      localStorage.setItem(OPEN_KEY, JSON.stringify(next2))
      return next2
    })
    if (land) switchProject(land)
  }

  // Cmd/Ctrl+/ —「切到下一个项目」(⇧ 为上一个)不再是这里一个即切函数:改成"预览再提交"
  // 之后,「下一个是谁」和「何时提交」全搬去 project-switch.ts(仿 Cmd+Tab,松开 ⌘ 才切),
  // 这儿只把 { pid, openProjects, commit } 递给它(见 openProjects 定义之后那行)。
  // 跳转一族的四个入口。**同一条纪律**:订阅它们的那个 effect 只挂一次,直接引用函数会把
  // 首次渲染那个闭包(里面的 pid、面板状态)永远焊死在里面。
  const openGitRef = useRef(openGitFor)
  openGitRef.current = openGitFor
  const openEditorRef = useRef(openEditorFor)
  openEditorRef.current = openEditorFor
  const openTasksRef = useRef(openTasks)
  openTasksRef.current = openTasks
  // 秘书挪到独立 view 之后,「去看看某个项目」这条回调没法再直接传函数(见
  // butler-view-ipc.ts `CH.butlerView.openProject` 那段头注),订阅方式同上一族。
  const openProjectPaneRef = useRef(openProjectPane)
  openProjectPaneRef.current = openProjectPane
  // 同上:秘书自己文档里的链接点击(LinkLayer,见 butler-standalone.tsx)转发过来的
  // localhost 地址,落点是右侧预览面板——那块状态只有主窗口这边有。
  const openLinkRef = useRef(openLink)
  openLinkRef.current = openLink
  // 「⌥M a j / a a 按下的那一刻它开着没有」—— 决定焦点该落清单还是让面板自己落到搜索框
  // (见上面 onFocusTasks 那处 ★)。存 ref 的理由同这一族:那个 effect 只挂一次。
  const tasksOpenRef = useRef(tasksOpen)
  tasksOpenRef.current = tasksOpen
  // 终端:只管把面板打开 —— 焦点由 xterm 自己在 active 变真时接管(editor/terminal.tsx)。
  const openTerminalRef = useRef(() => setPanelOpen('terminal', true))
  openTerminalRef.current = () => setPanelOpen('terminal', true)

  // Cmd/Ctrl+Alt+N — the Nth project in the STRIP's order (1 = 日常). Same `stripOrder`
  // the tabs and the cycle shortcut use, so「第 N 个」always means what the eye sees.
  // 走 `jumpAndFlash` 而不是直接 `switchProject`——复用 ⌘/ 那套 HUD,让标签条上的高亮框
  // 滑过去而不是瞬间跳变(用户反馈过数字直跳这条路径缺这个反馈)。
  function selectProjectByIndex(oneBased: number): void {
    const order = openProjects
    if (order.length === 0) return
    jumpAndFlash(order[Math.min(Math.max(oneBased, 1), order.length) - 1].id)
  }
  const selectProjectByIndexRef = useRef(selectProjectByIndex)
  selectProjectByIndexRef.current = selectProjectByIndex

  // Open/close the right sidebar.
  //
  // ⚠️ **2026-08-04:展开面板不再写右面板选中态。** 原来这里在展开时调 `openEditorFor(pid)`
  // (= `selectRightSurface(pid, CODE_ID)`),理由是"默认落在代码而不是空预览"—— 而那件事现在由
  // `normalizeRightSel` 的默认档承担了,这一手于是只剩两个副作用,两个都是坏的:
  //   ① 它会**盖掉你显式选的预览**:在预览上收起面板、再展开,就被拽回代码;
  //   ② 它让 `rightSel[pid]` 有了值,而"有值 = 用户显式选过"是 dev-server 自动切预览那条
  //      effect 的判据 —— 于是"展开过面板"就等于"我选过了",自动切预览几乎永远不会触发
  //      (这是 e2e RP2 抓出来的,不是推理出来的)。
  // 编辑器的挂载也不需要它:下面那个 `codeActive` 的 effect 已经在做,
  // 而面板收起时 `.pane--preview` 整块不渲染 ⇒ 那个 12MB 的 monaco chunk 不会被拉进来。
  // 「展开时收起秘书」现在是 usePanels 上 right 那条副作用(快捷键和这颗按钮共走它),
  // 所以这里只剩翻转本身。
  // (2026-11-04 起那颗按钮挪进了标题栏「布局」浮层,直接调 panels.toggle('right'),
  //  原来包着它的 togglePreview 随之删掉 —— 上面这条约束照旧:翻转之外什么都别写。)

  // 底部终端:开着的时候,当前项目就该有一路自己的 shell。
  // 写成 effect 而不是塞进 toggle 里,是因为「切项目」也要进这张表 —— 切过去发现终端是空的
  // 才是真正让人困惑的那一种。
  useEffect(() => {
    if (!termOpen) return
    setTermMounted(true)
    if (!pid) return
    // ⓘ 这道闸原来是「远程项目不进这张表」(那时候 `terminal:start` 到了主进程必被挡下,
    //   "点开终端 → 一行报错 → 关掉"读起来像坏了)。2026-08-27 起远程项目的终端是通的
    //   (主进程把那一路换成 `ssh -tt`,shell 开在节点里),`caps.terminal` 也跟着翻成 true ——
    //   所以这一行现在**恒真**地放行 colima 那台。
    // ⚠️ 但它不能删:判据是"这台节点给不给终端",而不是"是不是远程的"。以后真有一台
    //   给不了的执行面,这里就是那唯一一道不发那次 IPC 的地方。
    if (!activeCaps.terminal) return
    setTermProjectIds((prev) => (prev.includes(pid) ? prev : [...prev, pid]))
  }, [termOpen, pid, activeCaps.terminal])

  // ── 项目工具条起出来的那些命令 ─────────────────────────────────────────────
  //
  // 挂载时从**主进程**重建。⌘R 重载不换 webContents.id,`sender.once('destroyed')` 不触发,
  // 所以 main 那张 pty 表在重载之后原样活着 —— 它是唯一知道"刚才在跑什么"的地方。
  useEffect(() => {
    let alive = true
    void window.api.terminal.list().then((live) => {
      if (!alive) return
      const runs = live
        .filter((t) => t.commandId)
        .map<DockRun>((t) => ({
          termId: t.termId,
          projectId: t.projectId,
          commandId: t.commandId ?? '',
          label: t.label ?? (t.commandId ?? ''),
          kind: t.kind === 'shell' ? 'other' : t.kind,
          exit: null
        }))
      if (runs.length > 0) {
        setDockRuns(runs)
        setTermMounted(true)
      }
      // I 组:那几路已经探到监听地址的,把它们的预览 tab 也重建出来。`run:url` 是**发过就
      // 没了**的 —— 重载后的新页面收不到早先那一条,少了这里,⌘R 一下正在跑的 dev server
      // 的预览就永远回不来(而它明明还活着)。真相在 main 的 pty 表里,见 TermInfo.url。
      const withUrl = live.filter((t) => t.url && t.commandId)
      if (withUrl.length > 0) {
        setPendingRunUrls(
          withUrl.map((t) => ({
            projectId: t.projectId,
            commandId: t.commandId ?? '',
            label: t.label ?? '',
            termId: t.termId,
            url: t.url ?? ''
          }))
        )
      }
    })
    return () => {
      alive = false
    }
  }, [])

  /**
   * 上面那一批要等会话**存在**才能落下去(预览 tab 是挂在会话上的),而 S2 的 hydrate 也是
   * 异步的 —— 两个 mount 期的异步谁先到不一定。所以先攒着,等 tabs 有了再一次性放行。
   *
   * 只放行一次(放完就清空):找不到归宿的那些(项目此刻根本没打开)本来也没地方放,
   * 攒着只会在每次 tabs 变动时空转一遍。
   */
  const [pendingRunUrls, setPendingRunUrls] = useState<RunUrlEvent[]>([])
  useEffect(() => {
    if (pendingRunUrls.length === 0 || tabs.length === 0) return
    for (const e of pendingRunUrls) openRunUrlRef.current(e)
    setPendingRunUrls([])
  }, [pendingRunUrls, tabs.length])

  // 谁结束了。TerminalPanel 自己也订阅一路(它要在屏上留一行结论),两边互不干扰。
  useEffect(() => {
    return window.api.terminal.onExit((termId, code, reason) => {
      setDockRuns((prev) => prev.map((r) => (r.termId === termId ? { ...r, exit: { code, reason } } : r)))
      // 挂在时间线工具卡上的那一路(宿主执行的短命令)也要收口:卡靠这一下从「运行中」翻成
      // 退出码,成功的那张顺势折起来。`markHostRunExit` 认不出这个 termId 就原样回同一个
      // 对象 —— 所以这行对项目终端/命令按钮那些路是零成本的。
      setTabs((prev) => {
        const next = prev.map((t) => markHostRunExit(t, termId, code, reason))
        // 一条都没动就把原数组还回去 —— 否则每次有 pty 退出(项目 shell、命令按钮那些路)
        // 都会换掉 tabs 的引用,白白重渲一遍所有会话。
        return next.some((t, i) => t !== prev[i]) ? next : prev
      })
      // I 组:这一路要是有个自动开出来的预览 tab,把它标成「已停」。
      //
      // ⚠️ **不关掉那个 tab**。服务停了不等于那一页不该看了 —— 页面内容还在(native view
      // 没销毁),最后一屏、控制台里的报错都还查得到,而 × 一按就永远回不来。标题上缀一句
      // 「(已停)」说清"它不是活的了"就够;真不想要的人自己关。
      setTabs((prev) => {
        let touched = false
        const next = prev.map((t) => {
          if (!t.rightTabs.some((rt) => rt.kind === 'site' && rt.termId === termId && !rt.stopped)) return t
          touched = true
          return {
            ...t,
            rightTabs: t.rightTabs.map((rt) =>
              rt.kind === 'site' && rt.termId === termId ? { ...rt, stopped: true } : rt
            )
          }
        })
        return touched ? next : prev
      })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 这个项目的命令 tab(dock 的 tab 条只画当前项目的;别的项目那些照常挂着、只是隐藏)。 */
  const runsHere = useMemo(() => dockRuns.filter((r) => r.projectId === pid), [dockRuns, pid])
  /**
   * 这个项目此刻开着的那几份文件的诊断汇总(§18)—— 顶栏那一枚和 dock 的「诊断」tab 共用。
   * null = 一份「有人在看」的文件都没开,两处都不画。
   *
   * ⚠️ 订阅的那个快照是**版本号**(标量),不是那张表本身:表里的条目是原地改的,
   *    拿对象当快照的话 React 判定"没变",一帧都不重画(整段在 `docStatusVersion`)。
   *
   * ⚠️ `describeProject` 要在**渲染时**现算,不能 useMemo 在 version 上 —— 它空点的颜色
   *    读的是**当前编辑器**(`activeCodeNavSite`),那是另一个来源,挂在 deps 上只会写出
   *    一条骗自己的依赖。这是个纯函数,现算不值钱。
   */
  const docStatusRev = useSyncExternalStore(subscribeDocStatus, docStatusVersion)
  void docStatusRev // 只为了触发重渲染;真正的读数在下面这句。
  const projDiag = describeProject(pid)
  /** 终端 dock 标签条的 FLIP(约定见 motion.ts 的 `useFlip`)。 */
  const dockFlip = useFlip<HTMLDivElement>(runsHere.map((r) => r.termId).join('|'))
  /**
   * dock 里正看着哪一条。默认那一路 shell。
   *
   * ⚠️ 「诊断」tab 会**自己消失**(开着的文件全关了 → `projDiag` 为 null),而 `dockActive`
   *    里记着的还是它。不退回终端的话 dock 里一块面板都不画,是一片空白。
   */
  const rawDockId = dockActive[pid] ?? `dock-${pid}`
  const activeDockId = rawDockId === `diag-${pid}` && !projDiag ? `dock-${pid}` : rawDockId

  /** 这个项目此刻在跑的 commandId。 */
  const runningHere = useMemo(
    () => new Set(dockRuns.filter((r) => r.projectId === pid && !r.exit).map((r) => r.commandId)),
    [dockRuns, pid]
  )

  /**
   * 跑完的结论。**`ok` 必须同时看 reason 和 code** —— 见 DockRun 的注释,这是本功能里
   * 代价最高的那一个单点错误。
   */
  const runOutcomes = useMemo(() => {
    const out: Record<string, { ok: boolean; code: number }> = {}
    for (const r of dockRuns) {
      if (r.projectId !== pid || !r.exit) continue
      out[r.commandId] = { ok: r.exit.reason === 'exit' && r.exit.code === 0, code: r.exit.code }
    }
    return out
  }, [dockRuns, pid])

  /**
   * 「这条命令起不来,原因是…」往哪儿写。
   *
   * ⚠️ 原先只写工具条那行 note,而工具条是 `{toolbarOpen && …}` 条件渲染的 ——
   * `p T` / `p c` / `p u`(2026-09-19)进来之后,收着工具条按一记快捷键、命令起不来,
   * 屏幕上**一个字都没有**。收起来的时候改抄到回声区;展开着就还是那行 note(它在
   * 按钮旁边,比底栏更该被看见),不重复说两遍。
   */
  const toolbarOpenRef = useRef(toolbarOpen)
  toolbarOpenRef.current = toolbarOpen
  const noteRunProblem = useCallback((text: string): void => {
    setToolbarNote(text)
    if (!toolbarOpenRef.current) message(text)
  }, [])

  /** 每个项目上一次跑起来的是哪条、在哪台机器上跑的(⌥M c r 重跑它)。 */
  const lastRunRef = useRef<Record<string, { cmd: MergedCommand; onHost: boolean }>>({})

  const startProjectCommand = useCallback(
    async (cmd: MergedCommand, onHost = false): Promise<void> => {
      if (!pid) return
      setHostConsent(null)
      const r = await window.api.run.start(cmd.id, pid, onHost ? { onHost: true } : undefined)
      if ('error' in r) {
        if (r.error === 'needs-host-consent') {
          // 项目在执行节点上,但这台节点的宿主执行通道开着 —— 有一条真能走的路,只是得先
          // 让人知道它跑在哪儿。**问的不是"要不要跑"而是"跑在哪台机器上"**,所以这句话里
          // 必须出现"快照":镜像是 rsync 过来的一份拷贝,VM 里再改代码这边不会热更新。
          setHostConsent({ cmd, projectId: pid })
          setToolbarNote(`「${cmd.label}」只能在这台 Mac 上跑(项目的一份快照,VM 里改了代码它不会热更新)。点这句话就跑`)
          // ⚠️ 这一条**不能只抄进回声区**:那句话是**可点的**(点它才真的跑),而回声区
          // 里的字点不动。键盘那一路工具条可能压根没展开 ⇒ 这个待决就没有任何落点,
          // 表现成"按了一记快捷键,什么都没发生"。所以这儿把工具条弹出来。
          setPanelOpen('toolbar', true)
          return
        }
        noteRunProblem(
          r.error === 'unknown-command'
            ? `「${cmd.label}」已经不在项目里了`
            : // 工具条那枚开关指着「在这台 Mac 上跑」,可那条通道刚被关掉(设置页里能随时关)。
              // 说清是**开关和通道对不上**,而不是一句「起不来」—— 后者会把人送去查 PATH。
              r.error === 'remote-node'
              ? `「${cmd.label}」要在这台 Mac 上跑,可那台节点的宿主执行通道关着(设置 → 节点)。把工具条上那枚开关关掉就在 VM 里跑`
              : // 连那条 ssh 都没搭起来(节点记录认不出承载 / VM 没起)。main 给的是原话,照说。
                r.error === 'vm-failed' && r.message
                ? r.message
                : // 同步/镜像目录那一步自己失败了。main 那边给的是**具体哪一步、为什么**
                  // (rsync 的退出码、撞上真项目目录的路径),照原话说 —— 换成「起不来」
                  // 等于把唯一能定位的那句话扔了。
                  r.error === 'host-failed' && r.message
                  ? r.message
                  : `「${cmd.label}」起不来`
        )
        return
      }
      lastRunRef.current[pid] = { cmd, onHost }
      setToolbarNote('')
      setTermMounted(true)
      setDockRuns((prev) => [
        ...prev.filter((x) => x.termId !== r.termId),
        { termId: r.termId, projectId: pid, commandId: cmd.id, label: cmd.label, kind: cmd.kind, exit: null }
      ])
      setDockActive((prev) => ({ ...prev, [pid]: r.termId }))
      // 一次性命令自动把终端弹出来(它的输出就是结果);长驻的**不弹** —— dev server 起来
      // 之后就没输出了,弹一块终端出来只挡视线。已经在跑的那条点第二次 = "让我看看它",
      // 所以也弹。照 App 里 dev server 起来自动切预览那条先例:只在这一次,之后随用户。
      if (r.already || !KIND_INFO[cmd.kind].longRunning) setPanelOpen('terminal', true)
    },
    [pid, setPanelOpen, noteRunProblem]
  )

  const stopProjectCommand = useCallback(
    (cmd: MergedCommand): void => {
      if (pid) window.api.run.stop(cmd.id, pid)
    },
    [pid]
  )

  /**
   * 这个项目能跑哪些命令。
   *
   * ⚠️ **住在 App 层而不是工具条里**(2026-09-19 从 project-toolbar.tsx 提出来的):
   * 工具条是 `{toolbarOpen && <ProjectToolbar/>}` 条件渲染的,这份表原先在它体内 ⇒
   * 收起来的时候它不存在,而 `p T` / `p c` / `p u` 要在任何时候都能按。提上来顺带保证了
   * 工具条和这三记快捷键读的是**同一份**表 —— 各拉各的话,「按钮上四条、快捷键筛出三条」
   * 这种差别不会有任何报错。详见 useProjectCommands.ts 的文件头。
   */
  const projectCommands = useProjectCommands(pid, isGeneral)

  /**
   * 标了「要确认」的那条命令等着被按第二次。
   *
   * 键盘这一路没有"那颗按钮变成『仍要跑』"可用(工具条可能压根没展开),所以二段确认
   * 落在回声区 + 这个 ref 上:第一次按说一句、记下 id,同一档里再按一记就直接跑它。
   * 带上 `pid` 是因为切了项目之后那个 id 已经指着别人家的命令了。
   */
  const armedRunRef = useRef<{ pid: string; id: string } | null>(null)

  /**
   * 「跑这一条」—— 选择器里挑中的那条和只有一条时的那条**走的是同一个口**,
   * 于是"要确认"这件事只在一处判。
   */
  const runOneRef = useRef<(cmd: MergedCommand) => void>(() => {})
  runOneRef.current = (cmd: MergedCommand): void => {
    if (confirmedRun(cmd)) void startProjectCommand(cmd)
  }
  function confirmedRun(cmd: MergedCommand): boolean {
    const armed = armedRunRef.current
    if (cmd.confirm && !(armed && armed.pid === pid && armed.id === cmd.id)) {
      armedRunRef.current = { pid, id: cmd.id }
      // 说清"再按哪一记" —— 这一刻面板已经关了,人手上没有别的落点。
      message(`「${cmd.label}」被标成了要确认 —— 再按一次刚才那记快捷键就真的跑`)
      return false
    }
    armedRunRef.current = null
    return true
  }

  /** 重跑上一条(⌥M c r)。还在跑就先停掉再起,不是「切过去看它」。 */
  function rerunLast(): boolean {
    const last = lastRunRef.current[pid]
    if (last) runFresh(last.cmd, `重新跑「${last.cmd.label}」`, last.onHost)
    return !!last
  }
  function runFresh(cmd: MergedCommand, say: string, onHost = false): void {
    if (!confirmedRun(cmd)) return
    if (runningHere.has(cmd.id)) stopProjectCommand(cmd)
    message(say)
    void startProjectCommand(cmd, onHost)
  }

  /**
   * leader `p T` / `p c` / `p u` —— 跑这个项目归在这一档里的命令。
   *
   * 三条分支,而**没有一条是静默的**:
   *   · 表还没回来 ⇒ 说「正在读」。⚠️ 不能说「没有测试命令」—— 远程项目节点连不上时
   *     那是满满 15 秒的窗口(见 useProjectCommands 的 `ready` 注释),那十几秒里撒这个谎
   *     会把人送去查 Makefile。
   *   · 一条 ⇒ 直接跑。`startProjectCommand` 自己认得"已经在跑"(`r.already` ⇒ 把终端
   *     弹出来给你看),所以这里**不做**"再按一次就停"的开关 —— dev server 最常按到,
   *     而按第二下把它掐掉几乎从来不是本意。
   *   · 多条 ⇒ 摆一块 helm 出来挑。
   */
  const runKindRef = useRef<(kind: RunKind) => void>(() => {})
  runKindRef.current = (kind: RunKind): void => {
    const label = KIND_INFO[kind].label
    if (isGeneral) {
      message(`「日常」没有项目命令 —— ${label}要在一个项目里按`)
      return
    }
    if (!projectCommands.ready) {
      message(`正在读这个项目有哪些命令 —— 读完再按一次 ${label}`)
      return
    }
    // 表回来了但是残的(节点连不上)。照 main 那边的原话说 —— 换成「没有命令」等于把
    // 唯一能定位的那句话扔了,而这两种情况在屏幕上都是"什么都没发生"。
    if (projectCommands.listError) {
      message(projectCommands.listError)
      return
    }
    const hits = commandsOfKind(projectCommands.list, kind)
    if (hits.length === 0) {
      message(`这个项目里没有归在「${label}」那一档的命令 —— 在项目工具条的 ⋯ 里能把某一条改归过来`)
      return
    }
    if (hits.length === 1) {
      runOneRef.current(hits[0])
      return
    }
    // 上一次在这块面板里挑中的是条"要确认"的 ⇒ 这一记就是那个"再按一次",直接跑,
    // 不再摆一遍面板让人重挑。
    const armed = armedRunRef.current
    if (armed && armed.pid === pid) {
      const again = hits.find((c) => c.id === armed.id)
      if (again) {
        runOneRef.current(again)
        return
      }
    }
    void openHelm({
      name: label,
      placeholder: `${label} —— 这个项目里有 ${hits.length} 条`,
      sources: [
        runCommandSource(hits, { run: (c) => runOneRef.current(c), running: runningHere })
      ]
    })
  }

  /** 终端顶边那根横向 sash。往上拖 = 变高,所以是 startY - clientY。 */
  function onTermSashDown(e: ReactPointerEvent<HTMLElement>): void {
    const startY = e.clientY
    const startH = termHeight
    let h = startH
    startSashDrag(e, {
      cursor: 'row-resize',
      onMove: (ev) => {
        h = clampTermHeight(startH + (startY - ev.clientY))
        setTermHeight(h)
      },
      onEnd: () => localStorage.setItem('selena:termH', String(Math.round(h)))
    })
  }

  /**
   * 调大小那一族(⌥M w [ ] { }、编辑器字号)。`layer` = 按键那一刻焦点在哪一层,`n` = 动几格。
   * 栏的那四条动的是上面几根分隔条管的同一批值;一样每次都落盘。
   */
  function runResize(cmd: ResizeCommand, layer: string, n: number): void {
    if (!isPaneCommand(cmd)) {
      const was = editorPrefs.fontSize
      const size = cmd === 'font-reset' ? EDITOR_FONT_DEFAULT : clampEditorFont(was + (cmd === 'font-bigger' ? n : -n))
      applyEditorView({ ...editorPrefs, fontSize: size })
      message(`代码编辑器字号 ${size}${size === was && cmd !== 'font-reset' ? '(到头了)' : ''}`)
      return
    }
    const left = chatPaneRef.current?.getBoundingClientRect().left ?? 0
    const right = panesRef.current?.getBoundingClientRect().right ?? 0
    const r = resizePane(cmd, n, layer, {
      history: historyOpen ? historyWidth : null,
      split: previewOpen && activeTab && right > left ? { total: right - left, frac: chatFrac } : null,
      max: previewMaxActive,
      term: termOpen ? termHeight : null
    })
    if ('note' in r) message(r.note)
    else if (r.what === 'history') resizeHistory(r.value)
    else if (r.what === 'split') {
      setChatFrac(r.value)
      localStorage.setItem('selena:chatFrac', r.value.toFixed(4))
    } else {
      setTermHeight(r.value)
      localStorage.setItem('selena:termH', String(Math.round(r.value)))
    }
  }
  const runResizeRef = useRef(runResize)
  runResizeRef.current = runResize

  // 主要从 M-x 叫的那几条(mx-commands.ts):换风格包、深浅色、给对话改名、停下回答……
  const runMxCommandRef = useRef<(cmd: MxCommand) => void>(() => {})
  runMxCommandRef.current = (cmd) =>
    runMxCommand(cmd, {
      skinId,
      setSkin: setSkinId,
      theme,
      setTheme,
      wordWrap: editorView.wordWrap,
      setWordWrap: (on) => applyEditorView({ ...editorView, wordWrap: on }),
      chat: activeTab
        ? { tabId: activeTab.id, sessionId: activeTab.sessionId, title: activeTab.title, running: activeTab.running }
        : null,
      // 标签上的名字当场改:历史栏那份列表可能还没翻到这条对话,等它对过来就等不到了。
      renameChat: (sessionId, title) => {
        renameSession(sessionId, title)
        setTabs((prev) => prev.map((t) => (t.sessionId === sessionId ? { ...t, title } : t)))
      },
      panels: isGeneral ? null : panelViews.filter((v) => v.projectId === pid),
      openPanel: (view) => openPluginTab(view)
    })

  // 秘书抽屉开/关。原先是「关 → 紧凑(只问答) → 全部」三段循环,已收成两态:紧凑那档要
  // 按两下才见得到简报/今天/待裁决,而那几块正是"她主动替你看着"的价值所在,藏起来等于把
  // 抽屉退回成一个普通聊天框。标题栏头像按钮与 toggle-butler 快捷键共用同一条闭包。
  function toggleButler(): void {
    const opening = !butlerOpen
    // 你叫的这一下 = 你想跟她说话 ⇒ 清掉"她自己弹的"这个标记,焦点就会落进她的输入框
    // (ButlerHub 里那个聚焦 effect 按这个标记决定要不要抢焦点)。
    if (opening) setButlerSelfOpened(false)
    setButlerOpen(opening)
  }
  const cycleButlerRef = useRef(toggleButler)
  cycleButlerRef.current = toggleButler

  // Mount the current project's editor pane whenever its right pane is showing 代码 —
  // this covers the files-first default of 日常工作台 (which needs no dedicated effect
  // now that the surface is remembered per project) as well as a restored 'code' mode.
  useEffect(() => {
    if (pid && codeActive) mountEditor(pid)
     
  }, [pid, codeActive])

  // markLoaded/handleLoadLatest/handleLoadHtml/reloadActiveSite/openManualUrl/openLink
  // 搬进了 useRightPane.ts(P3-1 第 5 簇)。

  // openRunUrl 本体搬进了 useRightPane.ts(P3-1 第 5 簇);这儿只留订阅(ref 同 runMacroCommandRef
  // 的道理 —— 只挂一次,处理函数要读最新的 hook 实例)。
  const openRunUrlRef = useRef<(e: RunUrlEvent) => void>(() => {})
  openRunUrlRef.current = openRunUrl
  useEffect(() => window.api.run.onUrl((e) => openRunUrlRef.current(e)), [])

  /**
   * 「AI 写完网页 → 右侧自动摊开」。判定(哪条事件算、哪个 tab 收)在 auto-preview.ts,
   * 是纯函数且有单测;这里只把结果落到 tab 上。触发点在 onEvent 的 `result` 分支。
   *
   * 这是把「方案」已有的待遇(ExitPlanMode 自己在右侧摊开)补给生成物 —— 同一件事
   * "AI 做完了,给你看",以前只有一半是自动的。
   *
   * 刻意**不**调 setPreviewOpen / selectRightSurface / yieldRightPane:你正看着代码、待办或
   * 秘书时,把面板抢走是跟你打架(同 dev-server 自动切预览那条、和 yieldRightPane 上面那段
   * 注释的取舍一致)。预览开着就直接换成新页面;没开着就把 tab 备好,下次点过去就是它。
   *
   * 闭包安全:只用了 stateRef(ref)和身份稳定的 setter,所以只挂一次的 onEvent 订阅
   * 捕获到首帧的这个实例,读到的仍是最新状态。
   */
  /**
   * 「AI 新写完一份文档 → 在编辑器里摊开」。判定在 auto-preview.ts 的 docWriteFrom。
   *
   * ## 这里**故意**和 autoPreviewHtml 反着来:它抢面板
   *
   * 上面那条的分寸是"不抢"(见它的注释)。这条走 openInEditor,而 openInEditor 会
   * `yieldRightPane + setPreviewOpen(true) + selectRightSurface(CODE_ID)` —— 面板会被摆出来。
   *
   * 差别的理由是**触发频率和意图**,不是我改主意了:
   *   · html 那条对 Write/Edit 都触发,AI 调两轮 CSS 就是两次,所以必须克制;
   *   · 这条**只在新建文档时**触发(见 docWriteFrom 的 ①②),一轮最多一次、多数轮次为零。
   *     而"新写一份文档"这个动作本身就意味着你刚要的就是它 —— 写完了不摆出来,你还得自己
   *     去文件树里找,那正是这个功能要解决的事。
   *
   * 闭包安全同上:只用 stateRef 和身份稳定的 setter。
   */
  function autoOpenDoc(runId: string, filePath: string): void {
    const tab = stateRef.current.tabs.find((t) => t.id === runId)
    if (!tab) return
    // 按**这个对话自己的项目**解析,不看 activeId —— 文档写完那一刻你可能已经切走了。
    openInEditorRef.current(filePath, undefined, undefined, tab.projectId, undefined, true)
  }

  // autoPreviewHtml 搬进了 useRightPane.ts(P3-1 第 5 簇)。

  // Clicking the titlebar brand opens the user's personal homepage (localhost → right
  // preview, else the built-in browser). If none is set yet, open Settings right on that field,
  // cursor in it, so the address can be typed straight away.
  function openHomepage(): void {
    const url = homepage.trim()
    if (url) return openLink(url)
    setSettingsJump({ cat: 'general', anchor: 'homepage', enter: true })
    setSettingsOpen(true)
  }

  // 秘书抽屉浮在右侧面板**之上**。她现在是独立的原生 WebContentsView(Stage 3e),原生层
  // 永远画在这份文档的 DOM 之上,不看 z-index、也不需要任何矩形裁剪——站点预览同样是原生
  // view,两边谁盖谁交给 `contentView.children` 的插入顺序去保证(秘书排在后面)就够了;但
  // 待办这类**纯 DOM** 的右侧内容没有这层保护,抽屉照样盖住半边——所以「看全部待办」这类
  // 动作在她开着时点了还是看不全。凡是用户主动"去看右侧内容"的入口,先把她收起来。
  // ⚠️ 只给**用户主动**的导航用:Agent 自动开 tab(ExitPlanMode 的方案、本地链接)不收 ——
  // 那是把她从用户手底下抽走。抽屉常驻挂载,收起不丢对话,点头像一下就回来。
  //
  // 铺满主区的那几块(cover-yield.ts)同一条账,也在这儿让开。false = 批量编辑让不开(已经说过一句),
  // 调用方就此打住,别在它底下换东西。
  function yieldRightPane(projectId: string = pid): boolean {
    if (!shutCovers(projectId)) return false
    setButlerOpen(false)
    return true
  }

  /** 此刻铺着哪几块。 */
  const covers = (): Covers => ({
    scratch: scratchOpen ? (paperIsHalf() ? 'half' : 'full') : null,
    agedit: agEditUp,
    tasks: tasksOpen,
    magit: magitFor === pid
  })
  /** 铺满着的都收起。false = 让不开,为什么已经说了。批量编辑只盖着自己那个项目:要去的是别的项目就不碍事。 */
  function shutCovers(projectId: string = pid): boolean {
    // 正单独改着的那个字符串在它底下那份里:那份一换,字就放不回去了。
    if (stringEdit) {
      message(STRING_EDIT_UP)
      return false
    }
    const up = coversToShut({ ...covers(), agedit: agEditUp && projectId === pid })
    if (up === 'stuck') {
      message(AG_EDIT_UP)
      return false
    }
    if (up.includes('scratch')) setScratchOpen(false)
    if (up.includes('tasks')) setTasksOpen(false)
    if (up.includes('magit')) setMagitFor(null)
    return true
  }
  /**
   * 要落到一条对话上了:铺满着的那一块先收起,光标交给输入框 —— 它自己还焦点的话,还的是叫出它的那个
   * 地方,可能在右侧。没有东西盖着就什么都不动。
   */
  function yieldChat(projectId: string = pid): boolean {
    const up = coversToShut(covers())
    if (!shutCovers(projectId)) return false
    // 等两帧:切过去的那条对话画出来、收起的那一块还完焦点,再接手。
    if (up.length > 0) requestAnimationFrame(() => requestAnimationFrame(() => focusPane('composer')))
    return true
  }
  const yieldChatRef = useRef(yieldChat)
  yieldChatRef.current = yieldChat
  /** Point one project's right pane at one tab of its strip. `rightSel` 的**唯一写口**,
   *  所以「屏幕上至多亮一枚」是结构性的(见 `rightSel` 声明处那段)。
   *
   *  `sel`:`CODE_ID`(「代码」那块常驻编辑器)/ 某个常驻 tab 的 id / `null`(交给这条会话
   *  自己的 `activeRightId`)。
   *
   *  ⚠️ 写 `null` 也要**落键**,不能因为"值等于没选过的效果"就跳过 —— 键在不在是
   *     `openRunUrl` 判"用户显式选过没有"的判据(见那儿的 ②)。`prev[projectId] === sel`
   *     这道短路对此是安全的:键不存在时读出 `undefined`,`undefined === null` 为假,照写。 */
  function selectRightSurface(projectId: string, sel: string | null): void {
    setRightSelState((prev) => (prev[projectId] === sel ? prev : { ...prev, [projectId]: sel }))
  }
  /** Mount (and keep resident) one project's editor pane, evicting per the soft cap.
   *  Vitals come from a REF, not the render closure: an eviction decision made against a
   *  stale snapshot could drop a pane that has just gone dirty — losing exactly the work
   *  the soft cap exists to protect. */
  function mountEditor(projectId: string): void {
    setEditorMountedIds((prev) => nextResident(prev, projectId, paneVitalsRef.current))
  }
  /** A pane telling us whether it is safe to evict. Identity must be stable — it's an
   *  effect dep inside every pane. */
  const onPaneVitals = useCallback((projectId: string, v: PaneVitals): void => {
    paneVitalsRef.current = { ...paneVitalsRef.current, [projectId]: v }
  }, [])
  // S5: show the resident, project-scoped code editor. It's shared by all
  // of the project's conversations and survives conversation switches (not a rightTab).
  //
  // `quiet` = 不是人要去那儿(AI 写完文档自己摊开、helm 里走到这一行只是看一眼):盖在上面的那一块留着。
  // 回 false = 没摆成(批量编辑让不开),调用方别再往那块面板里递东西。
  function openEditorFor(projectId: string, quiet = false): boolean {
    if (quiet) setButlerOpen(false)
    else if (!yieldRightPane(projectId)) return false
    setPreviewOpen(true)
    mountEditor(projectId)
    selectRightSurface(projectId, CODE_ID)
    return true
  }
  function openEditor(): void {
    openEditorFor(pid)
  }
  /** 「记忆」那一档摆上来。和 `openEditorFor` 逐行同构,只差最后选中的是哪一枚 ——
   *  都要先收秘书(用户主动去看右侧内容)、把面板摆出来,否则点了像没反应。
   *  不 `mountEditor`:这一档不住在编辑器面板里,是 `pane__body` 里和它并排的一块。 */
  function openNotes(): void {
    if (!yieldRightPane()) return
    setPreviewOpen(true)
    selectRightSurface(pid, NOTES_ID)
  }
  /**
   * 编辑器工具条「把这个文件附加到对话」按下去(P1-10b)—— 和 `cmdRef`(App → 编辑器,「在
   * 编辑器打开」)方向相反的那半桥:编辑器知道当前打开的是哪个文件,但插入/聚焦 composer
   * 的能力由 App 独占(`setValueSink`/`attachSink`/`mentionOpenRef` 那组 ref 桥接,只在
   * 847 行附近建、往下传给 `<Composer>`),所以编辑器只把相对路径往上打一记,落地还是走
   * 这几条 ref。
   *
   * 挂成**附件 chip**,不是拼一段 `@path` 文本:`selectMention` 里文件/文件夹那一支
   * (`mentionApply(kind) === 'chip'`)已经是这套约定 —— textarea 装不下行内富文本,
   * 现在「引用一个文件」统一落在附件表上,和用户自己打 `@` 选中一个文件候选是同一条路径、
   * 同一个视觉结果。旧版 设计文档 里「把 `@path ` 填进 composer」的说法是附件 chip
   * 出现之前写的,已经不是当前的落地方式。
   *
   * 只接活跃那份 composer —— `attachSink.current` 永远指向 `active` 的那份 `<Composer>`
   * (同 helm 「@ 进对话」那条路,见 openQuickOpenRef 的 attach 那一行)。聚焦放在
   * `requestAnimationFrame` 里:等 React 把附件 chip 渲染完再抢焦点。
   */
  function sendFileToChat(rel: string): void {
    attachSink.current(rel)
    requestAnimationFrame(() => inputRef.current?.focus())
  }
  /**
   * 叫出 magit 那一层。**一个字都不碰右侧面板**(不展开、不切 code tab、不动左列的档)——
   * 这正是 2026-08-17 这次搬家要的东西:用户报的「⌥M g s 若右侧面板没有打开,会先打开右侧
   * 面板;我希望无论右侧面板是否打开都直接打开 magit 面板」。它铺满整块主区,`q` 退出之后
   * 底下原样露出来(emacs 的 `q` = magit-mode-bury-buffer,恢复原窗口配置)。
   *
   * 已经开着同一个项目时**不重置状态**,只把命令递进去 —— 重新 setMagitFor 会让那块 buffer
   * 丢掉折叠状态和光标行(连按两次 ⌥M g s 就是这条路)。
   */
  function openMagitFor(projectId: string, command?: GitCommand, menu?: string): void {
    if (menu) magitPendingMenuRef.current = menu
    // 挂着的那一层自己拿走。⚠️ `magitFor === projectId` 与 `cmdRef` 两个条件都要:切项目那
    // 一下 cmdRef 里还是**上一个项目**那块 buffer 的回调(它的卸载晚于这一记调用)。
    if (magitFor === projectId && magitCmdRef.current) {
      if (command || menu) magitCmdRef.current(command ?? menu!)
      magitPendingMenuRef.current = null
      return
    }
    // 还没挂载(第一次叫、或者换项目)⇒ 命令停进 pending 槽,由它的 init effect 消费。
    // 轮询重试是另一条路,但本仓的跨组件命令一律走桥 + pending(见 editorRefsFor)。
    if (command) magitPendingCmdRef.current = command
    setMagitFor(projectId)
  }
  /**
   * 摆出这个项目的**代码库管理**(顶部状态条点下去的落点)。
   *
   * 两段:先和 openEditorFor 一样把代码 tab 摆出来,再让那个面板把左列切到 git。第二步走
   * 每项目那对桥 —— 面板可能**还没挂载**(第一次点、或者它刚被 LRU 回收),这时命令停进
   * pending 槽,由面板挂载时的那个 init effect 消费。
   *
   * `magit` = **这一记是键盘发起的**(前缀键的 j g 与 g 组、M-x —— 三条在主进程那侧本来就是
   * 同一条 shortcut 通道)。那一记**整个转给 openMagitFor**,右侧面板一动不动;
   * 鼠标入口(顶部工具条的状态点、左列那颗 Git 按钮)不传这一位,照旧落在经典 SCM 面板上 ——
   * 拿鼠标的人要的是点得动的界面,而 magit 是纯键盘 buffer。
   */
  function openGitFor(projectId: string, command?: GitCommand, opts?: { magit?: boolean }): void {
    if (opts?.magit) {
      openMagitFor(projectId, command)
      return
    }
    if (!openEditorFor(projectId)) return
    const refs = editorRefsFor(projectId)
    if (refs.cmd.current) refs.cmd.current.openGit(command)
    else refs.pending.current = { git: true, command }
  }
  /**
   * 「在验证文件里打开」——`run_on_host` 工具卡上那颗按钮的落点。
   *
   * 和 openGitFor 一个套路:先把代码 tab 摆出来,再让那块面板把左列切到验证档;面板还没
   * 挂载时命令停进 pending 槽。`dir`/`file` 是从那张卡的入参 artifacts 里推出来的
   * (renderer/verify-target.ts),两个都缺席 = 停在镜像根。
   *
   * ⚠️ **不另起一枚右侧标签。** 走 `openFileAsTab` 的话会 `selectRightSurface(pid, null)`
   *    把「代码」档整个切走 —— 那棵刚打开的验证树当场消失,而他点这颗按钮多半是要在那一
   *    串产物里翻(五张截图挑一张),不是只看一个文件。
   */
  function openVerifyFor(projectId: string, dir?: string, file?: string): void {
    if (!openEditorFor(projectId)) return
    const refs = editorRefsFor(projectId)
    if (refs.cmd.current) refs.cmd.current.openVerify(dir, file)
    else refs.pending.current = { verify: true, dir, file }
  }
  /** 时间线上点的那一下 —— 项目按**这条对话**算,和 openInEditor 逐字同一条口径。 */
  function openVerifyHere(dir?: string, file?: string): void {
    const st = stateRef.current
    openVerifyFor(st.tabs.find((t) => t.id === st.activeId)?.projectId || pid, dir, file)
  }
  /**
   * 「去看看」(秘书的「有活放着没管」提醒)—— 切到那个项目并把它的代码 tab 摆出来。
   *
   * ⚠️ **必须走这条 App 内的路,不能在抽屉里直接调 `window.api.project.setCurrent`**:
   * 渲染层没有"项目变了"的推送通道(靠 IPC 返回值 `setProjectList`),只调 IPC 就只改了 main
   * 那一半 —— main 认为当前是 B、界面还高亮着 A。
   *
   * 刻意**不**顺带把左列切到 Git 面板:那要给编辑器桥(`EditorCmdRef`,每项目一对)新增一个
   * 命令 + 一个 pending 槽,而文件树本身就有 git 状态着色(文件名染色 + 行尾字母徽章)——
   * 改了没提交的文件一进去就在眼前,Git 面板也只差左列一颗按钮。
   */
  function openProjectPane(projectId: string): void {
    switchProject(projectId)
    openEditorFor(projectId)
  }
  /**
   * 摊开待办那一层。
   *
   * ⚠️ 它**一个字都不碰右侧面板**(不 setPreviewOpen、不 selectRightSurface)—— 这正是 G 组搬家
   *    换来的东西,和 magit 那次是同一条:「无论右侧面板是否打开都直接打开」,关掉之后回到
   *    按之前的样子。从前那两句是必须的(待办住在右面板里,不摆出来就看不见),留着就等于把
   *    "看一眼待办 = 顺手把你的面板布局改了"这个副作用带过来。
   *
   * ⚠️ 关抽屉这一句**保留**(从前是 `yieldRightPane()`,那个名字现在不合适了 —— 待办已经
   *    不在右侧面板里,收她不是"给右面板让位")。它是 §8.2「**秘书抽屉当门不当容器**」的落点:
   *    简报里的「去看看」/「看全部 →」是这一层最主要的入口,走过门之后门就该关上。
   *    光靠 `butlerShown = butlerOpen && !modalUp` 那条隐身**不够** —— 那只是隐身,
   *    `butlerOpen` 还是真,于是你看完按 Esc,抽屉会自己再滑回来,像是退回了上一页。
   */
  function openTasks(): void {
    setTasksMounted(true)
    setTasksOpen(true)
    setTasksCaptureOnly(false)
    setButlerOpen(false)
  }
  /** 标题栏上"正在计时"那枚药丸的点击:开待办并**直接选中那一条**(和通知点击 `tasks` 档同一条
   *  focus+nonce 通道,TasksPane 会把时间窗拨回现在、摊开详情)。只开面板的话,你得自己在清单里
   *  找那一行 —— 而药丸点的正是"它在哪"。 */
  function openRunningTask(): void {
    openTasks()
    const id = taskRunning?.task.id
    if (id) setTaskFocus({ id, nonce: (taskFocusSeq.current += 1) })
  }

  // ── 通知点开之后落在哪儿 ──────────────────────────────────────────────────────
  /**
   * 切到某条对话。**它在别的项目里时先切项目**:不切的话,下面那个「保持 activeId 指向当前
   * 项目的可见 tab」的 effect(~2790 行)会在同一帧把 activeId 拨回去 —— 表现是点了通知
   * 界面闪一下又回原处,而且看不出为什么。
   */
  function focusChatTab(tabId: string): void {
    const st = stateRef.current
    const tab = st.tabs.find((t) => t.id === tabId)
    // 你自己把它关了(或者这是上一次运行留下的 tabId):什么都不做,好过跳到别的对话上。
    if (!tab) return
    if (tab.projectId && tab.projectId !== st.pid) {
      void window.api.project
        .setCurrent(tab.projectId)
        .then((list) => {
          // 两个 setState 在同一个回调里 ⇒ 同一次提交生效(React 18+ 的自动批处理),
          // 不会留下"activeId 换了、pid 还没换"的中间帧给那个纠正 effect 抓到。
          setProjectList(list)
          setActiveId(tabId)
        })
        .catch(() => {})
      return
    }
    setActiveId(tabId)
  }
  /** 跳转环那条路(`landOnSite`,住在 App 体里更早的位置)拿它切对话。走 ref 的理由同
   *  `switchProjectRef`:landOnSite 会被那个**只挂一次**的快捷键 effect 捕获,直接引用
   *  会把首帧那个闭包钉死。 */
  const focusChatTabRef = useRef(focusChatTab)
  focusChatTabRef.current = focusChatTab

  function closeSettings(): void {
    setSettingsOpen(false)
    setSettingsJump(null)
    voice.refreshReady()
  }

  /**
   * 把盖在对话和侧栏上面的几层都让开。焦点落进一块被挡住的地方,比没跳过去更糟:卡上的下一记 `n`
   * 就是看不见的「拒绝」。`keepMax` = 右侧面板铺满着就让它铺着(要去的地方就在它里面)。
   */
  const uncoverChatRef = useRef<(keepMax?: boolean) => void>(() => {})
  uncoverChatRef.current = (keepMax = false): void => {
    setTasksOpen(false)
    setMagitFor(null)
    setNotifOpen(false)
    if (settingsOpen) closeSettings()
    setDevInfoOpen(false)
    // 那一记是开关:有哪份正铺着就全退出,一份都没有时反而会铺上一份,所以先看一眼。
    if (document.querySelector(`.${DOC_FULL_CLASS}`)) toggleDocFullscreenByKey()
    if (previewMaxActive && !keepMax) togglePreviewMax()
  }

  /** ⌥M j a:去正在等你答复的那张卡(去哪张由 `nextPendingCard` 定),焦点也送进去。 */
  const goPendingRef = useRef<() => void>(() => {})
  goPendingRef.current = (): void => {
    const to = nextPendingCard(stateRef.current.tabs, stateRef.current.activeId)
    if (!to) return message('没有在等你答复的')
    noteJumpRef.current()
    uncoverChatRef.current(to.kind === 'plan') // 方案就摆在右侧面板里,铺满着正好
    setScratchOpen(false)
    focusChatTab(to.tabId)
    // 切对话、切项目、摊开方案都要等几帧才画得出来。上限按时间算,理由同 focusRegion。
    const deadline = performance.now() + 3000
    let planAsked = false
    const tick = (): void => {
      if (stateRef.current.activeId === to.tabId) {
        if (to.kind === 'plan') {
          if (!planAsked) openPlanDoc()
          planAsked = true
          const plan = document.querySelector<HTMLElement>('.pane--preview .planview[data-focus-region="doc"]')
          plan?.focus({ preventScroll: true })
          if (plan && document.activeElement === plan) return
        } else if (revealWaitingCard()) return
      }
      if (performance.now() < deadline) requestAnimationFrame(tick)
      else message('那张卡没能打开,再按一次试试')
    }
    requestAnimationFrame(tick)
  }

  /** 通知里指名的那个插件面板。项目要先切过去、面板名单要等主进程报上来,所以是几步。 */
  const jumpToPanel = usePanelJump({
    ready: closedPanels !== null,
    pid,
    projectIds: useMemo(() => projectList.projects.map((p) => p.id), [projectList.projects]),
    views: panelViews,
    hasTab: (v) => (pinnedTabs[v.projectId] ?? []).some((t) => t.id === pluginTabId(v)),
    openProject,
    open: (view) => {
      uncoverChatRef.current(true)
      openPluginTab(view)
    },
    explain: (plugin, note) => {
      setNotifOpen(false)
      setSettingsJump({ cat: 'plugins', plugin: { id: plugin, note } })
      setSettingsOpen(true)
    }
  })

  /**
   * 点了系统通知之后界面该切到哪儿 —— 通知去处的**唯一落点**(去处的定义见 shared/nav.ts)。
   *
   * `default` 分支把 target 赋给 `never`:以后往 NavTarget 里加一种去处却忘了在这儿接,
   * **编译当场就不过**。那是"后面新加的通知也能自动切到相应内容"三道闸里的最后一道
   * (另两道:systemNotify 的 target 必填、shared/nav.ts 里那张按 kind 展开的校验表)。
   */
  function navigateTo(target: NavTarget): void {
    switch (target.kind) {
      case 'app':
        // 窗口已经被主进程叫到前台了,界面刻意**不动** —— 这一档的语义就是"没有更精确的去处"。
        break
      case 'chat':
        if (yieldChat(tabs.find((t) => t.id === target.tabId)?.projectId)) focusChatTab(target.tabId)
        break
      case 'butler':
        // 你点通知点进来的 ⇒ 算**你叫她出来**,光标该落进她的输入框(butlerSelfOpened 的语义
        // 见 useButler:只有她自己弹出来那次才不抢焦点)。
        setButlerSelfOpened(false)
        setButlerOpen(true)
        break
      case 'tasks':
        openTasks()
        // nonce = 每次点击都换一个,好让 TasksPane 认得出"又点了同一条"(你可能已经在待办里
        // 翻到别处去了)。用计数器而不是时间戳:同一毫秒内点两下也不会撞。
        if (target.taskId) setTaskFocus({ id: target.taskId, nonce: (taskFocusSeq.current += 1) })
        // 小组件那个 `+`(selena://task/new → main/selena-url.ts → navigateTo)。同一个 nonce
        // 范式:面板本来就开着时,值不变的话 TasksPane 那个 effect 不会再跑一次。
        if (target.create) setTaskCreate({ nonce: (taskCreateSeq.current += 1) })
        break
      case 'plugin-panel':
        jumpToPanel({ plugin: target.plugin, panel: target.panel, projectId: target.projectId })
        break
      default: {
        const unreachable: never = target
        void unreachable
      }
    }
  }

  /**
   * 通知点击的订阅。**只挂一次**,但每次都调最新那份 `navigateTo` —— 存进 ref 再调,
   * 否则 `[]` 依赖的 effect 会把首次渲染那个闭包(里面的 `pid`、`openTasks`)永远焊死在这里
   * (同 usePanels 对 PanelEffects 的处理)。
   */
  const navRef = useRef(navigateTo)
  navRef.current = navigateTo
  /** 同上 —— `ackNotice` 也存进 ref,理由一模一样(effect 依赖是 `[]`)。 */
  const ackRef = useRef(ackNotice)
  ackRef.current = ackNotice
  useEffect(() => {
    const off = window.api.notify.onGoto((t) => navRef.current(t))
    // 你点了那张横幅 ⇒ 同一件事在 🔔 里那条也算回应过了(点一次就够,不必再进面板点第二次)。
    const offAck = window.api.notify.onAck((key) => ackRef.current(key))
    // ⚠️ **必须在 onGoto / onAck 之后**:窗口关着时点下的那一跳(和那几条 ack)存在主进程的
    // pending 里,等这一声才补投(见 main/nav.ts)。顺序反了就补投给一个还没挂监听的页面,
    // 那一跳静默消失 —— 而 ack 丢了的表现是"我明明点过横幅,角标还亮着"。
    window.api.notify.ready()
    return () => {
      off()
      offAck?.()
    }
  }, [])
  // 关整扇窗之前那句确认:主进程发问,这里把框挂上。
  useEffect(() => window.api.closeGuard.onAsk((q) => setCloseAsk(q)), [])
  // ⌘Q 那句:主进程发问 / 撤框(退回原生框了、系统要关机)。
  useEffect(() => window.api.closeGuard.onQuitAsk((q) => setQuitAsk(q)), [])
  useEffect(() => window.api.closeGuard.onQuitDismiss(() => setQuitAsk(null)), [])
  // 「框已经在屏幕上了」—— 必须在 effect 里发,理由同下面 closeAsk 那条的头注。
  useEffect(() => {
    if (quitAsk) window.api.closeGuard.quitShowing()
  }, [quitAsk])
  /** 先答再撤,理由同 answerClose。 */
  const answerQuit = useCallback((confirmed: boolean): void => {
    window.api.closeGuard.quitAnswer(confirmed)
    setQuitAsk(null)
  }, [])
  // ⌘Q 那句确认要数的草稿:挂载时先报一次初值(之后数变了表自己报,见 draftsRef 的头注)。
  // 重新载入之后主进程那边记着的旧数就是靠这一下盖掉的。
  useEffect(() => {
    const table = draftsRef.current
    if (table instanceof ReportingDraftMap) table.reportNow()
  }, [])
  /**
   * 「框已经在屏幕上了」。
   *
   * ⚠️ **必须在这个 effect 里发,不能在 onAsk 的回调里发** —— 那时 setState 还没提交,
   *    屏幕上一个像素都没有。这一声的全部意义是让主进程把兜底计时器撤掉,而它代表的是
   *    "界面确实把框画出来了";在回调里发就成了"JS 收到了消息",那两件事在渲染层白屏时
   *    恰好会分岔 —— 也就是这声 ack 唯一要防的那种情况。
   */
  useEffect(() => {
    if (closeAsk) window.api.closeGuard.showing()
  }, [closeAsk])
  /** 答完就撤框。**先答再撤**:答的是主进程,撤的是自己,顺序反了这一帧框会先闪掉。 */
  const answerClose = useCallback((confirmed: boolean): void => {
    window.api.closeGuard.answer(confirmed)
    setCloseAsk(null)
  }, [])
  // 后到的排在后面:直接顶掉的话,正在输的那半截密码会连着回车发给另一台机器,被顶掉的那条也再没人答。
  useEffect(() => window.api.agent.onSudoAskpassRequest((req) => setSudoAsks((q) => withRequest(q, req))), [])
  /** 回答一次密码输入(提交或取消都走这里)。**先答再撤**,理由同 answerClose。 */
  const answerSudoAskpass = useCallback(
    (password: string | null, remember?: boolean): void => {
      const now = sudoAsks[0]
      if (!now) return
      window.api.agent.respondSudoAskpass(now.requestId, password, remember)
      setSudoAsks((q) => withoutRequest(q, now.requestId))
    },
    [sudoAsks]
  )
  /** Absolute tool paths (Edit/Write cards) → relative to `projectId`'s dir. */
  function toProjectRel(p: string, projectId: string): string {
    if (!p.startsWith('/')) return p
    const proj = projectList.projects.find((x) => x.id === projectId)
    if (proj && (p === proj.dir || p.startsWith(proj.dir + '/'))) return p.slice(proj.dir.length + 1) || '.'
    return p
  }
  /**
   * 「**你自己**打开了这个文件」—— `⌥M p f` 的「最近打开」那一档的唯一写口。
   *
   * 三个埋点里的两个喊它:编辑器的 `doOpen`(那是所有打开路径的漏斗)和右栏的
   * `openFileAsTab`(它不走 doOpen)。**她自己 Read 过的不采** —— 用户拍板过:那是她的
   * 工作痕迹,不是你的意图,采进来会把这一档冲成一份工具日志。
   *
   * ⚠️ 收的必须是**项目相对路径**。这里再兜一道 `toProjectRel` 是因为漏错了不报错,
   * 只是那一档永远排不上号(见 renderer/frecency.ts 文件头那条)。
   *
   * ⚠️ 走 ref 的理由同下面那个,外加一条:两个调用方(useRightPane 的 deps、编辑器的 props)
   * 都在**这行之前**取值,直接传 const 就是 TDZ 报错 —— 所以那两处各包一层箭头,
   * 同 `noteJump` 那条(见 useRightPane() 调用处的注释)。
   */
  const noteFileOpenedRef = useRef<(projectId: string, path: string) => void>(() => {})
  noteFileOpenedRef.current = (projectId: string, path: string): void => {
    if (!projectId || !path) return
    const rel = toProjectRel(path, projectId)
    if (!rel || rel === '.' || rel.startsWith('/')) return
    setRecentFiles((prev) => ({
      ...prev,
      opened: noteInTable(prev.opened, projectId, rel, Date.now(), OPENED_MAX)
    }))
  }
  /**
   * 「**她新建**了一个文件」—— 「新文件」那一档的唯一写口,挂在事件流的 `apply` 上
   * (那是实时和补齐两路的**共同**漏斗)。
   *
   * ⚠️ **补齐(catchUp)的事件也采**,和自动预览那条规矩**正好相反**:自动预览要防的是
   * "你回到电脑前被一个几小时前的页面顶掉屏幕",那是**抢焦点**;这里只是往一个候选列表里
   * 加一行,而你离开这十分钟她写的东西恰恰是你回来最想找的。
   *
   * ⚠️ 已知的一处不准:`AgentEvent` 上**没有时间戳**(见 shared/agent-events.ts 的 tool
   * 分支、以及 main 那边 RingEntry 只有 seq),补齐的那批只能按"收到的这一刻"打时间。
   * 于是"窗口关了三小时,期间她写的文件"会显示成「刚刚」,并且在 1 小时窗口里多活一小时。
   * 代价接受:那一行本来就是你回来要找的东西,而修准它要给事件协议加字段(fanout /
   * remote-server 一路都要动),不值得为一列相对时间去改。
   *
   * ⚠️ 走 ref 而不是直接闭包:上面那个订阅 effect **只挂一次**,闭包里的 `projectList` /
   * `tabs` 会永远停在首次渲染的值(同 `stateRef` / `projectsRef` 那两处的理由)。
   */
  const noteWrittenFileRef = useRef<(ev: AgentEvent) => void>(() => {})
  noteWrittenFileRef.current = (ev: AgentEvent): void => {
    const abs = createdFileFrom(ev)
    if (!abs) return
    // 哪个项目 —— 按**这条事件属于哪段对话**算,不是"当前项目":她在后台那段对话里写的
    // 文件不该记到你正看着的项目名下。
    const projectId = stateRef.current.tabs.find((t) => t.id === ev.runId)?.projectId
    if (!projectId) return
    const rel = toProjectRel(abs, projectId)
    // 归一化不掉(工具报的路径在项目目录之外)就别记 —— 绝对路径进了表就是面板里一条
    // 点了打不开的行,而且它会一直待在存档里(coerceRecentFiles 每次载入都得丢一遍)。
    if (rel.startsWith('/') || rel === '.') return
    setRecentFiles((prev) => ({
      ...prev,
      written: noteInTable(prev.written, projectId, rel, Date.now(), WRITTEN_MAX)
    }))
  }
  /** 「在编辑器中打开」from a timeline diff/read card: open the 代码 tab on that file,
   *  jumping to `line` and (for a Read span) selecting through `endLine`.
   *  Resolved against the card's OWN conversation's project — with per-project panes,
   *  "the current project" is no longer automatically the same thing. */
  /** 顶栏那一枚诊断指示被点了:打开底部面板,切到「诊断」tab(§18)。 */
  function openDiagnosticsFor(projectId: string): void {
    setPanelOpen('terminal', true)
    setDockActive((p) => ({ ...p, [projectId]: `diag-${projectId}` }))
  }
  /**
   * 「诊断」tab 里点了一条。
   *
   * 你刚才看着的那块编辑器(焦点在 / 最后有过焦点)开的就是这份文件 → 就地挪光标
   * (`reveal`,不重开文件 —— 理由见 code-nav 里 `reveal` 的注释)。否则走主编辑器打开。
   *
   * ⚠️ 不去挑「随便哪块开着这份文件的编辑器」:分屏 / 右侧文件 tab 里那块可能此刻是藏着的,
   *    光标挪过去了人看不见,读起来就是「点了没反应」。
   */
  function jumpToDiagnostic(projectId: string, path: string, line: number, column: number): void {
    // 只认露在屏幕上的:右侧换成了别的标签时那份只是藏着,在里头挪光标人什么也看不见。
    const site = visibleCodeNavSite()
    if (site?.reveal && site.path === path && (site.projectId === projectId || site.projectId === '')) {
      site.reveal(line, column)
      return
    }
    openInEditor(path, line, undefined, projectId)
  }
  function openInEditor(
    path: string,
    line?: number,
    endLine?: number,
    forProjectId?: string,
    lines?: number[],
    quiet?: boolean
  ): void {
    const st = stateRef.current
    // `forProjectId` 是给**非点击**的调用方用的(autoOpenDoc):自动触发那一刻,你可能已经
    // 切到别的对话了,`activeId` 就不再是"这件事属于哪个对话"。点击类调用不传,维持原样。
    const projectId = forProjectId || st.tabs.find((t) => t.id === st.activeId)?.projectId || pid
    const rel = toProjectRel(path, projectId)
    if (!openEditorFor(projectId, quiet)) return
    const { cmd, pending } = editorRefsFor(projectId)
    if (cmd.current) cmd.current.openFile(rel, line, endLine, lines)
    else pending.current = { path: rel, line, endLine, lines }
  }
  /**
   * 正文里那个可点的文件名 —— **先弄清它到底是哪个文件**,再交给 openInEditor。
   *
   * 工具卡给的路径是真的(main 报上来的),而正文是 AI 写的散文:一多半只写了个裸名
   * (`remote-probe.mjs`,它其实住在 `e2e/` 下)。裸名按项目相对路径去解析就是去仓库根下
   * 找一个不存在的东西 —— 以前的表现是点下去**什么都不发生**。
   *
   * 一次 IPC,只在**点击那一下**花(主进程那边的文件名索引是缓存的,渲染时不判存在性的
   * 理由见 file-mentions.ts 上 chooseMentionTarget 的注释)。
   */
  async function openFileMentionAt(
    path: string,
    line?: number,
    endLine?: number,
    lines?: number[],
    dir?: string
  ): Promise<void> {
    noteJumpRef.current() // 点下去那一刻就记:后面要等一次查询,回来时人可能已经在别处了
    const st = stateRef.current
    // ⚠️ 和 openInEditor 的算法必须一致:那条对话自己的项目,不是"当前项目"。
    const projectId = st.tabs.find((t) => t.id === st.activeId)?.projectId || st.pid
    // 裸名带着上下文目录(正文里上一行报了 `/private/tmp/…/out/`,这里是 `alert-light.png`)
    // —— 先试 `目录/裸名`,**真读得到**才开它;读不到就一个字不改地走下面那条老路。
    // 猜测的来源和边界见 file-mentions.ts「裸名所属的目录」。读一次是为了确认存在:项目外
    // 绝对路径走 resolveExternalFile(realpath + 必须是普通文件),图片只嗅前 8KB 就回。
    if (dir) {
      const tilde = dir === '~' || dir.startsWith('~/')
      const base = tilde ? expandHomeMention(dir, await window.api.fs.homeDir(projectId).catch(() => '')) : dir
      // 项目相对的目录(`e2e/labs/` 后面跟着的 `_x.mjs`,12-11 起也算上下文目录):同样先读一次
      // 确认在,`fs.read` 对相对路径按项目根解析。`~` 没展开(远程项目拿不到 home)的不在此列。
      if (!tilde && !base.startsWith('/')) {
        const rel = joinMentionDir(base, path)
        if (await window.api.fs.read(rel, projectId).catch(() => null)) {
          if (fileKind(rel) === 'html' && (await openHtmlMention(st.activeId, rel))) return
          openInEditor(rel, line, endLine, projectId, lines)
          return
        }
      }
      if (base.startsWith('/')) {
        const abs = joinMentionDir(base, path)
        if (await window.api.fs.read(abs, projectId).catch(() => null)) {
          if (fileKind(abs) === 'html' && (await openHtmlMention(st.activeId, abs))) return
          openInEditor(abs, line, endLine, projectId, lines)
          return
        }
      }
    }
    // `~/foo.md`(含裸 `~`)是另一棵目录树上的绝对路径 —— 她在正文里报外部文件时经常这么写
    // (`~/workspace/ops-mcp/...`)。先换成真实绝对路径(见 expandHomeMention 的理由),
    // 换完之后下面这条老路(findFiles → chooseMentionTarget → openInEditor)对绝对路径的
    // 处理本来就对,同 `/tmp/` 那条白名单走的是同一条口子,不需要再开一道闸。
    if (path === '~' || path.startsWith('~/')) {
      path = expandHomeMention(path, await window.api.fs.homeDir(projectId).catch(() => ''))
    }
    // ⚠️ 搜的**不一定是** path 原样:`brief-{now,A,B}.png` 那类模式串里的 `{` `,` `}` 在任何
    //    真实路径里都不存在,拿它去搜恒定 0 条(那就是"这种链接点了必然报错"的原因)。
    //    mentionSearchQuery 把不逐字的几段抠掉;普通路径原样返回,那条老路一个字没变。
    const hits = await window.api.fs
      .findFiles(
        mentionSearchQuery(path),
        projectId,
        // 花括号那一支要的是"展开的名字在不在里面",不是"最像的前几条" —— 见 PATTERN_HIT_CAP。
        isPatternMention(path) ? PATTERN_HIT_CAP : MENTION_HIT_CAP
      )
      .catch(() => [] as string[])
    let target = chooseMentionTarget(path, hits)
    // 模式串在索引里一条都对不上(最常见:落在被 .gitignore 忽略的 `e2e/shots/` 里,索引不收)
    // —— 列一次它前面那段目录再对一遍。理由见 file-mentions.ts 的 mentionPatternDir。
    if (target.kind === 'pick') {
      const dir = mentionPatternDir(path)
      if (dir !== null) {
        const entries = await window.api.fs.list(dir, projectId).catch(() => [])
        const onDisk = chooseMentionTarget(path, listedAsHits(dir, entries))
        if (onDisk.kind !== 'pick') target = onDisk
      }
    }
    // 好几个同名的 ⇒ 摊开「找文件」让人挑,**挑在那条对话的项目里**(平时走的是当前项目)。
    // ⚠️ `choose` 和 `pick` 长得像、意思相反:choose 是"已经知道是这几条",摆的就是那几条
    //    本身(空查询串,一进去全在眼前);pick 是"还得接着找",摆的是一个搜索词。
    if (target.kind === 'choose') openQuickOpenRef.current(projectId, '', target.paths, target.from)
    else if (target.kind === 'pick') openQuickOpenRef.current(projectId, target.query)
    else {
      // ⚠️ 项目里一条都没搜到时(规则⑤的"按原样开"),`run_on_host` 的产物(截图、条带图……)
      //    只落在宿主的验证镜像里,从不进这份项目索引 —— 按老路开必然是那句「这个路径在
      //    本项目里不存在」,哪怕它真的躺在验证镜像里。这里才问一次 verify.findFiles:
      //    项目有命中就不问(省一趟 IPC,也不该让镜像抢项目里本该赢的同名文件)。
      //    镜像里也没有就什么都不做,落回下面那条老路,维持原来那句诚实的报错。
      if (hits.length === 0) {
        const vState = await window.api.verify.state(projectId).catch(() => null)
        if (vState?.dir) {
          const verifyHits = await window.api.verify
            .findFiles(mentionSearchQuery(path), projectId, isPatternMention(path) ? PATTERN_HIT_CAP : MENTION_HIT_CAP)
            .catch(() => [] as string[])
          const vt = verifyFallbackTarget(path, verifyHits)
          if (vt) {
            openVerifyFor(projectId, vt.dir, vt.file)
            return
          }
        }
      }
      // .html 优先摊到预览(她刚写完一个网页,点这个名字是想看渲染出来的样子,不是源码)。
      // ⚠️ `openHtmlMention` 失败(最常见:远程项目,原生 file:// 预览走不通隧道)就落回
      //    编辑器这条老路 —— 别的格式一直走的就是它,不是新加的退路。
      if (fileKind(target.path) === 'html' && (await openHtmlMention(st.activeId, target.path))) return
      openInEditor(target.path, line, endLine, projectId, lines)
    }
  }
  /**
   * 正文里那个可点的**目录**(`e2e/labs/`、`.selena-out/`)—— 在那条对话的项目的文件树里摊开、
   * 定位到它。只有项目相对的目录走这儿(rehype 那边只给这种打 `data-dir-path`)。
   *
   * 先核一次在不在:目录索引是从文件索引派生的(空目录、被 8000 封顶截掉的点目录不在里面),
   * 所以索引里没有时再 `fs.list` 一次 —— 列得出东西就是在。两样都落空才说「没有这个目录」,
   * 不然树上摊开的是一个不存在的东西,看起来像点了没反应。
   */
  async function openDirMentionAt(rel: string): Promise<void> {
    noteJumpRef.current()
    const st = stateRef.current
    const projectId = st.tabs.find((t) => t.id === st.activeId)?.projectId || st.pid
    const dirs = await window.api.fs.findDirs(rel, projectId, 50).catch(() => [] as string[])
    const exists =
      dirs.includes(rel) || (await window.api.fs.list(rel, projectId).catch(() => [] as unknown[])).length > 0
    if (!exists) {
      message(`这个项目里没有目录「${rel}/」`)
      return
    }
    revealDirFor(rel, projectId)
  }
  function revealDirFor(rel: string, projectId: string): void {
    if (!openEditorFor(projectId)) return
    const { cmd, pending } = editorRefsFor(projectId)
    if (cmd.current) cmd.current.revealDir(rel)
    else pending.current = { revealDir: rel }
  }
  /** ⌘P 的落点:在某个项目的编辑器里打开一个项目相对路径。和 openInEditor 的区别只在
   *  "哪个项目" —— 那条来自某个对话的卡片(按那个对话的项目解析),这条来自快速打开浮层。
   *  `projectId` 省略 = 当前项目(⌘P 自己开的那次);正文里点出来的那次会带上对话的项目。 */
  function openProjectFile(rel: string, projectId: string = pid, line?: number): boolean {
    if (!openEditorFor(projectId)) return false
    const { cmd, pending } = editorRefsFor(projectId)
    if (cmd.current) cmd.current.openFile(rel, line)
    else pending.current = { path: rel, line }
    return true
  }

  /**
   * leader `p a` —— 在**实现文件和它的测试之间跳**(spacemacs 的
   * `projectile-toggle-between-implementation-and-test`)。
   *
   * 三个决定写在这儿:
   *
   * ① **手上是哪个文件,读的是 `lastOpenedFile`(localStorage),不是编辑器组件里的
   *    `selected` state。** 那块 EditorPane 是懒加载 + per-project 常驻的,右侧面板这次
   *    没开过就压根没挂载,而这一记键在任何焦点下都该能按。整段理由在 editor-local-keys.ts。
   *
   * ② **"存不存在"拿 `fs.listAllFiles` 对,不逐条 `read`。** 候选有四到六条(`.test.ts` /
   *    `.spec.ts` / `__tests__/` …),那份全量索引主进程有缓存、一趟就够。
   *    ⚠️ 它**忽略 node_modules/.git 且上限 8000**(见 shared/api/fs.ts),所以理论上有
   *    "文件真在盘上、索引里没有"的角落 —— 那时这条会说"没找到",而不是跳错地方。
   *
   * ③ **一个都不存在时把 `candidates[0]` 念出来。** 「没反应」和「坏了」在手指上分不出来,
   *    而"按这套命名它该叫 xxx"顺带回答了下一个问题(那我该建哪个文件)。
   *    **但不替他建** —— 一记盲按不该在盘上落一个新文件。
   */
  const jumpImplTestRef = useRef<() => Promise<void>>(async () => {})
  jumpImplTestRef.current = async (): Promise<void> => {
    if (isGeneral) {
      message('「日常」没有项目文件 —— ⌥M p a 要在一个项目里按')
      return
    }
    const rel = lastOpenedFile(pid)
    if (!rel) {
      message('这个项目里还没打开过文件 —— ⌥M p a 是在手上那个文件和它的测试之间跳')
      return
    }
    const cp = counterpartOf(rel)
    if (!cp) {
      message(`「${rel}」不是这条命令认得的源文件(.ts / .tsx / .js / .py / .go 那几种)`)
      return
    }
    const all = await window.api.fs.listAllFiles(pid).catch(() => [] as string[])
    const have = new Set(all)
    const hit = cp.candidates.find((c) => have.has(c))
    if (!hit) {
      message(
        cp.kind === 'impl'
          ? `没找到「${rel}」的测试 —— 按这套命名它该叫「${cp.candidates[0]}」`
          : `没找到「${rel}」测的那个文件 —— 按这套命名它该叫「${cp.candidates[0]}」`
      )
      return
    }
    noteJumpRef.current()
    if (!openProjectFile(hit, pid)) return
    message(cp.kind === 'impl' ? `跳到测试 ${hit}` : `回到实现 ${hit}`)
  }

  /**
   * 「快速打开」—— 现在是**一个源的 helm**(renderer/helm.tsx + helm-sources.ts)。
   *
   * 变的不是入口也不是排序,是这块面板从"只有一种回车"长出了 ⇥ 和 ⌃⎵:同一条候选现在
   * 能打开、能 @ 进对话、能复制路径,还能一次标三个。源的动作串**只在 helm-sources.ts
   * 里写一份** —— 它在 helm-mini 里必须是同一串(renderer/emacs/helm.ts 的纪律 ③)。
   *
   * 走 ref 而不是直接调:叫它的那个 effect 只挂一次,闭包里的 pid / openProjectFile 会
   * 永远停在首次渲染那一版(同 selectRightTabByIndexRef 的理由)。
   */
  const openQuickOpenRef = useRef<
    (projectId: string, query: string, fixed?: readonly string[], from?: string) => void
  >(() => {})
  openQuickOpenRef.current = (projectId, query, fixed, from) => {
    const deps = fileDepsFor(projectId)
    // `fixed` 那一支是**正文里那个名字展开出来的几条**(file-mentions 的 ⓪ 已经算准了哪几个
    // 真的在),一档到底 —— 那 2 行本来就是答案,给它分档等于把答案埋进三个抬头里。
    if (fixed) {
      void openHelm({
        // 抬头照实说,不然一块只列 2 行的「找文件」看着像是索引坏了。
        name: '挑一个',
        initial: query,
        placeholder: from ? `${from} —— 这几个真的在` : '文件名 / 路径(拼音也行)',
        sources: [fileSource(projectId, deps, undefined, fixed)]
      })
      return
    }
    // ── 恒定三档:「新文件」→「最近打开」→「文件」 ──────────────────────────
    //
    // ⚠️ **档数与顺序恒定,不随查询串变**(2026-09-08 用户拍板):"我真正在查询时肯定不会
    //    跳着字母搜内容 + 前面两项文件本来就不多,所以不会太影响效果"。原方案里那个「打了
    //    字之后 recency 要够格才准插队」的闸门被否掉了 —— 它让同一个文件有时在第 2 档、
    //    有时在第 3 档,而"面板要可预期"这条理由恰好是反对它的理由。
    //    代价说清:打了字之后,前两档里那些只是**模糊子序列**命中的行也照样列着,于是
    //    偶尔要多扫两行。换来的是三个抬头永远在原地。
    const now = Date.now()
    // 直接读 state:这个 ref 的函数体**每次渲染都重新赋值**(上面那一句 `.current =`),
    // 所以闭包里的 `recentFiles` 就是当前那一份 —— 不需要再套一层 ref。
    const files = recentFiles
    // ⚠️ 两档都**不拿全量索引过滤**(她 30 秒前刚建的文件还不在那份缓存索引里,筛一遍
    //    「新文件」就永远是空的)—— 整段理由在 renderer/frecency.ts 里「已经不在项目里的
    //    那些路径」那一节。点到一条已经没了的,编辑器会照实说打不开,不是静默无反应。
    const fresh = freshWithin(files.written[projectId] ?? [], now)
    const opened = files.opened[projectId] ?? []
    // 路径 → 那一列画的时间。两张表都有同一个路径时**取新的那一次**(她写完你马上打开过,
    // 那你要看的是"你打开它"那一刻)—— 直接后写覆盖前写会把它倒回更早的那个时间。
    const at = new Map<string, number>()
    for (const f of [...opened, ...fresh]) at.set(f.path, Math.max(at.get(f.path) ?? 0, f.at))
    const when = (p: string): string | undefined => {
      const t = at.get(p)
      return t === undefined ? undefined : relTime(t)
    }
    // 前两档**能列的全部路径**(不是这一帧画出来的那几行)—— 第三档减的就是它。
    //
    // ⚠️ 为什么减的是整个池子,而不是"这一轮真的画出来的那几行":两档都是**真的源**,
    //    每记按键在自己那个池子里重排,所以一个在表里第 20 位的文件,你打它的名字时会
    //    在**它自己那一档**里冒出来 —— 不需要第三档再留一份。反过来只减头几行的话,
    //    同一个文件在两档里各占一行(那正是用户拍板要去掉的东西)。
    // ⚠️ 正因为减的是整个池子,前两档**打了字之后不许再有上限**(2026-09-08 用户:
    //    「最近打开和新方案我不希望隐藏」)—— 有上限就会出现"命中了 12 条、这档只画 8 条,
    //    剩 4 条又被第三档减掉了",那 4 个文件在整块面板上**哪儿都不在**。所以下面那两个
    //    数走的是 `idleLimit`(只收空串那一屏),不是硬上限:一打字,这两档就把命中全列出来
    //    (池子本身最多 30 / 50 条,见 frecency.ts 的两个 MAX,列不爆)。
    const shown = new Set<string>()
    const tier = (
      id: string,
      title: string,
      table: readonly { path: string; at: number }[],
      idleRows: number
    ): ReturnType<typeof fileSource> | null => {
      const pool = pathsOf(table).filter((p) => !shown.has(p))
      if (pool.length === 0) return null // 空档连抬头都不占(helm.tsx 的分组渲染也会跳过空源)
      for (const p of pool) shown.add(p)
      return fileSource(projectId, deps, idleRows, pool, { id, title, when })
    }
    const tiers = [
      // 6 / 8 只管**还没打字**那一屏:两档加起来 14 行,面板 46vh 装得下,后面「文件」档的
      // 抬头还看得见 —— 「所有源都看得见」是这块面板的空间记忆(同 IDLE_MAX 那段)。
      // 收着的那几条照实报(`overflow`,抬头读作「6 · 还有 4 条没列」),而且**一打字就都在**。
      tier('file-fresh', '新文件', fresh, 6),
      tier('file-recent', '最近打开', opened, 8)
    ].filter((s): s is NonNullable<typeof s> => s !== null)
    void openHelm({
      name: '项目里找文件',
      initial: query,
      placeholder: '文件名 / 路径(拼音也行)',
      sources: [
        ...tiers,
        // 第三档还是原来那个「文件」:整个仓库、上限 100、照实报截断。
        // `recent` 是**弱信号**(只在同档内排序,见 RankOpts.recent):打了字之后,同样
        // 是"文件名里连着命中"的两条里,上周碰过的那条排在没碰过的前面。
        fileSource(projectId, deps, undefined, undefined, {
          exclude: shown,
          recent: recentPaths.get(projectId)
        })
      ]
    })
  }

  /**
   * 文件源的那一串注入 —— 所有列文件的面板共用**同一份**(纪律 ③)。
   *
   * 会动磁盘的四条都落在这儿:先问、再落盘、再告诉编辑器(`moved`)—— 不告诉的话文件树
   * 停在旧样子,而开着的那份会接着往一个已经不存在的路径上存。
   */
  function fileDepsFor(projectId: string): FileSourceDeps {
    const moved = (from: string | null, to: string | null): void =>
      editorRefsFor(projectId).cmd.current?.moved(from, to)
    /** 逐个做,**不因为一个失败就停**;失败的点名说原因。 */
    const each = async (
      paths: readonly string[],
      done: string,
      f: (p: string) => Promise<{ ok: boolean; error: string }>
    ): Promise<void> => {
      const bad: string[] = []
      for (const p of paths) {
        const r = await f(p).catch(() => ({ ok: false, error: '没成功' }))
        if (!r.ok) bad.push(`${p}:${r.error}`)
      }
      const ok = paths.length - bad.length
      const what = paths.length === 1 ? paths[0] : `${ok} 个`
      message([ok > 0 ? `${done} ${what}` : '', ...bad].filter(Boolean).join(' · '))
    }
    return {
      // 动作跑起来时面板已经收了、焦点也还回去了(helm.tsx 的 settle),这时记到的正是出发的地方。
      open: (p) => {
        noteJumpRef.current()
        openProjectFile(p, projectId)
      },
      // 挂进**活跃那份**输入区的附件表(见 attachSink 那段)。
      attach: (p, isDir) => attachSink.current(p, isDir),
      ops: {
        ag: (dir) => openAgRef.current(dir),
        trash: (paths) => {
          void openHelm({
            name: '移到回收站',
            ask: true,
            placeholder: '回车 = 全部移走,esc 算了',
            sources: [confirmPathsSource('要移走的', `移到回收站(${paths.length} 个)`, paths)]
          }).then((yes) => {
            if (!yes) return
            void each(paths, '移到回收站了:', async (p) => {
              const r = await window.api.fs.trash(p, projectId)
              if (r.ok) moved(p, null)
              return r
            })
          })
        },
        rename: (from) => {
          void readString({
            prompt: '改名 / 移动到',
            initial: from,
            hint: '写整条路径;目录得是已经有的,重名不覆盖',
            historyKey: 'file-path'
          }).then((raw) => {
            const to = raw?.trim().replace(/^\/+|\/+$/g, '')
            if (!to || to === from) return
            void each([from], '改名了:', async (p) => {
              const r = await window.api.fs.rename(p, to, projectId)
              if (r.ok) moved(p, to)
              return r
            })
          })
        },
        copy: (paths) => {
          void readString({
            prompt: paths.length > 1 ? `把 ${paths.length} 个复制到哪个目录` : `把「${paths[0]}」复制到哪个目录`,
            initial: paths[0].includes('/') ? paths[0].slice(0, paths[0].lastIndexOf('/')) : '',
            hint: '项目里的一个目录,空着就是项目根;重名的自动另起名字',
            historyKey: 'file-dir',
            allowEmpty: true
          }).then((raw) => {
            if (raw === null) return
            const dir = raw.trim().replace(/^\/+|\/+$/g, '') || '.'
            void each(paths, '复制了', (p) => window.api.fs.copy(p, dir, projectId)).then(() => moved(null, null))
          })
        }
      }
    }
  }

  /**
   * **找文件**(⌃X ⌃F)—— 一级一级走目录,emacs 的 helm-find-files(find-file.ts)。
   *
   * 从手上那个文件所在的目录起步、停在它身上,没打开过文件就从项目根起步。
   */
  const openFindFileRef = useRef<() => void>(() => {})
  openFindFileRef.current = () => {
    const projectId = pid
    const deps = fileDepsFor(projectId)
    const here = lastOpenedFile(projectId)
    const ff = findFile({
      ...deps,
      root: projectList.projects.find((p) => p.id === projectId)?.name || '项目根',
      list: (dir) => window.api.fs.list(dir || '.', projectId),
      openDir: (dir) => (dir ? revealDirFor(dir, projectId) : openEditorFor(projectId)),
      create: (e) => {
        const make = async (): Promise<void> => {
          const r = await window.api.fs.create(e.path, e.dir, projectId).catch(() => null)
          if (!r?.ok) return message(`没建成「${e.path}」:${r?.error ?? '没成功'}`)
          editorRefsFor(projectId).cmd.current?.moved(null, null)
          noteJumpRef.current()
          if (e.dir) revealDirFor(e.path, projectId)
          else openProjectFile(e.path, projectId)
          message(`建好了 ${e.path}${e.dir ? '/' : ''}`)
        }
        if (!e.dir) return void make()
        void openHelm({
          name: '新建目录',
          ask: true,
          placeholder: '回车 = 建,esc 算了',
          sources: [confirmPathsSource('还没有这个目录', '建这个目录', [`${e.path}/`])]
        }).then((yes) => {
          if (yes) void make()
        })
      }
    })
    void openHelm({
      name: '找文件',
      initial: here ? dirQuery(parseFindQuery(here).dir) : '',
      initialAt: here ?? undefined,
      placeholder: '路径 —— / 是项目根,.. 是上一级',
      sources: ff.sources as AnyHelmSource[],
      up: ff.up,
      onOpen: ff.reset
    })
  }

  /** 动手前问一句(列出来的这些、这么做):回车 = 做。 */
  const askRows = (name: string, title: string, label: string, rows: readonly string[]): Promise<boolean> =>
    openHelm({
      name,
      ask: true,
      placeholder: `回车 = ${label},esc 算了`,
      sources: [confirmPathsSource(title, label, rows)]
    })

  /** 这个项目此刻开着的文件:「代码」那一档里的那份 + 右侧每枚文件标签。正看着的排最后。 */
  function openedFiles(): OpenedFile[] {
    const out = new Map<string, OpenedFile>()
    const add = (path: string, show: () => void, dirty = false): void => {
      if (!out.has(path)) out.set(path, { path, dirty, show })
    }
    const inTab = filePreviewGuardRef.current?.doc() ?? null
    for (const e of rightStrip) {
      if (e.mode !== 'pinned' && e.mode !== 'right') continue
      const rt = e.rt
      if (rt.kind !== 'file') continue
      const show = (): void => {
        if (!yieldRightPane()) return
        setPreviewOpen(true)
        if (e.mode === 'pinned') selectPinnedRightTab(rt.id)
        else selectRightTab(rt.id)
      }
      add(rt.path, show, inTab?.path === rt.path && inTab.dirty)
    }
    const code = editorRefsFor(pid).cmd.current?.doc()
    // 项目外面的那几类路径不从项目根写起,这块面板认不得。
    if (code && typeof code.root !== 'string' && !code.path.startsWith('/')) add(code.path, openEditor, code.dirty)
    const here = currentDoc()?.path
    return [...out.values()].sort((a, b) => Number(a.path === here) - Number(b.path === here))
  }

  // ⌥/ 补全去哪儿找词。每次画完换上新的一份:开着哪些文件是现数的。
  useEffect(() => {
    configureDabbrev({
      chat: () => spoken(activeTab?.items ?? []),
      project: () => (pid ? { id: pid, open: openedFiles().map((f) => f.path) } : null)
    })
  })

  /** **这个仓库**(⌃X ⌃L)—— helm-ls-git.ts。 */
  const openLsGitRef = useRef<() => void>(() => {})
  openLsGitRef.current = () => {
    const { sources, load } = lsGit(pid, {
      ...fileDepsFor(pid),
      git: window.api.git,
      opened: openedFiles(),
      recent: recentPaths.get(pid) ?? [],
      openDir: (dir) => revealDirFor(dir, pid),
      ask: (title, label, rows) => askRows('这个仓库', title, label, rows)
    })
    void openHelm({
      name: '这个仓库',
      placeholder: '改动的文件 / 分支 / 开着的 / 全部文件(拼音也行)',
      sources,
      onOpen: load
    })
  }

  /**
   * **M-x**(⌥X / ⌥M ⎵)—— 一个 `commandSource` 的 helm。
   *
   * ⚠️ 它**不自己执行任何东西**:选中之后把命令 id 交回主进程,走和快捷键完全同一条路
   * (runCommand → fireAction)。这样「M-x 运行推送」和「⌥M g p」从结构上就是同一件事。
   *
   * 走 ref 的理由同 openQuickOpenRef:叫它的那个 effect 只挂一次,闭包里的 layers /
   * recentCommands 会永远停在首次渲染那一版 —— 而**层栈正是这块面板列什么的依据**,
   * 停在首帧等于永远列的是"刚启动时能按的那些"。
   */
  const openMxRef = useRef<(given: Given) => void>(() => {})
  openMxRef.current = (given) => void openHelm(mxSession(given, commandSourceDeps))

  /** 命令源那一串注入。M-x 与 helm-mini 共用**同一份** —— 纪律 ③:一个源在所有入口里
   *  是同一个对象、同一串动作。两处各拼一份的话,迟早出现"这个入口里能复制命令名、
   *  那个入口里不能"。
   *
   *  ⚠️ 装配本体(P3-1"命令源装配"簇)搬进了 helm-sources.ts 的 buildCommandSourceDeps——
   *  这里只留一层薄转发,两处调用点(openMxRef / openMiniRef)不用跟着改。
   *
   *  `arg`:选中的那条命令带着几执行(M-x 前面按过 ⌃U)。 */
  function commandSourceDeps(arg: () => Given = () => null): CommandSourceDeps {
    return buildCommandSourceDeps({
      layers,
      bindings: kbRef.current,
      rawLeaderKeys: leaderEnabled ? leaderKeys : null,
      recent: recentCommands,
      mac: window.api.platform === 'darwin',
      run: (id) => {
        // 先记历史再发命令:发出去那一下可能会把焦点挪走,而 setState 在那之后
        // 不一定还跑得到(原 CommandPalette 的 onRun 里逐字同一条)。
        setRecentCommands((r) => noteCommandUsed(r, id))
        carryArg(arg())
        window.api.shortcuts.runCommand(id)
      }
    })
  }

  /**
   * **helm-mini**(⌥M b b)—— 一个框找任何东西。**顺序恒定**(那是这块面板的空间记忆):
   *   打开的对话 → 文件 → 最近关掉的 → 历史对话 → 命令 → 新建对话
   * 头两档和末一档就是 emacs 的 helm-mini(buffers / recentf / create buffer),中间几档是
   * 本仓多出来的;原版那几档的先后照原版。
   *
   * ⚠️ 比稿上第四档画的是「待办」,这里换成了「历史对话」。理由:比稿那一档画的是带
   * 「今天 / 本周 / 未排期」的待办**排期**数据,而本仓根本没有这份东西 —— 现有的待办是
   * TodoWrite 的一张快照(chat item 里的 `todos`),它已经钉在屏幕右上角,而且**一条真
   * 动作都没有**(跳过去? 每一条都跳到同一张卡)。摆一档只能"复制文本"的源进来是凑数。
   * 换上来的「历史对话」有两条真动作(接着聊 / 复制标题),而且它补的是这个框最该答得上
   * 的那个问题:**三个月前那条对话在哪**。
   */
  const tabMruRef = useRef<string[]>([])
  const noteTabSeen = (id: string): void => {
    tabMruRef.current = [id, ...tabMruRef.current.filter((x) => x !== id)].slice(0, 100)
  }
  useEffect(() => {
    // 面板里「看一眼」切过去的那几下不算待过 —— 真选中了由 select 自己记。
    if (!helmOpen()) noteTabSeen(activeId)
  }, [activeId])
  const openMiniRef = useRef<() => void>(() => {})
  openMiniRef.current = () => {
    const { tabs: allTabs, pid: curPid } = stateRef.current
    const mine = allTabs.filter((t) => t.projectId === curPid)
    const home = stateRef.current.activeId
    // 最近待过的在前、**此刻这条排最后**:回车恒是「切回上一条」。
    const seen = (id: string): number => {
      if (id === home) return Number.MAX_SAFE_INTEGER
      const at = tabMruRef.current.indexOf(id)
      return at < 0 ? tabMruRef.current.length : at
    }
    const tabItems: TabCandidate[] = mine.map((t, i) => ({
      id: t.id,
      title: t.title || '新对话',
      running: t.running,
      nth: i + 1,
      messages: t.items.length,
      current: t.id === home,
      body: () => t.items.map((it) => textOf(it)?.text ?? '').join('\n')
    })).sort((a, b) => seen(a.id) - seen(b.id))
    const closedItems: ClosedCandidate[] = closedTabsRef.current
      .filter((e) => e.tab.projectId === curPid)
      .map((e) => ({
        id: e.tab.id,
        title: e.tab.title || '新对话',
        messages: e.tab.items.length,
        hasDraft: !!e.draft?.input?.trim()
      }))
      .reverse() // 刚关掉的排最前 —— 栈是往后压的,而人找的多半是最后那一条
    // 已经开着的那些不进这一档 —— 它们在第一档里,而且那儿的动作(切过去 / 关掉)
    // 才是对一条**开着**的对话有意义的动作。
    const openIds = new Set(mine.map((t) => t.sessionId).filter(Boolean))
    const sessionItems: SessionCandidate[] = allSessions
      .filter((s) => !openIds.has(s.id))
      .map((s) => ({ id: s.id, title: s.title, when: relTime(s.mtime) }))
    void openHelm({
      name: 'helm-mini',
      placeholder: '找对话 / 文件 / 命令(@词 = 在对话内容里找)',
      // 看过几条又不要了 ⇒ 回到出发的那条。那条在这中间被关掉了就不管。
      onCancel: () => {
        if (stateRef.current.tabs.some((t) => t.id === home)) setActiveId(home)
      },
      sources: [
        tabSource(tabItems, {
          mac: window.api.platform === 'darwin',
          select: (id) => {
            if (!yieldChatRef.current()) return
            noteTabSeen(id)
            setActiveId(id)
          },
          peek: (id) => setActiveId(id),
          close: (id) => closeTab(id)
        }),
        // ⚠️ 空查询串时只列 6 条(IDLE_MAX)—— 五个源叠在一块 46vh 的面板里,
        //    文件源摊开一百行的话后面两档就被挤到屏幕外面去了。
        //
        // 那 6 条现在是**最近碰过的** 6 条(两张表按时间归并,见 frecency.ts 的 mergedRecent),
        // 不再是索引里的头 6 条 —— 后者除了"目录树排在最前面"没有任何含义。
        // ⚠️ 这个框里**不分档**(用户拍板):其他四个源都没有按时间分,只有文件源长出
        //    「新文件 / 最近打开」两个抬头的话,这一个框里就有两套排法。分档在 `⌥M p f`。
        // ⚠️ `recent` 给的是**更长的一份**(50 条):它是打了字之后的同档内弱排序,和上面
        //    那 6 条是两件事 —— 只喂 6 条的话,"上周常开的那个文件"在打字时一点优势都没有。
        // ⚠️ **不给 `when`**(不画「12 分钟前」那一列):分档那个入口每行都有时间,这里一
        //    打字就变成"最近碰过的有时间、其余没有",一列参差不齐的字比没有这列更差。
        fileSource(
          curPid,
          fileDepsFor(curPid),
          IDLE_MAX,
          undefined,
          {
            idlePool: (recentPaths.get(curPid) ?? []).slice(0, IDLE_MAX),
            recent: recentPaths.get(curPid)
          }
        ),
        closedTabSource(closedItems, { reopen: reopenClosedTab }),
        sessionSource(sessionItems, { resume: (id, title) => yieldChatRef.current() && resumeSessionInNewTab(id, title) }),
        commandSource(commandSourceDeps(), IDLE_MAX),
        newTabSource(tabItems, { create: (title) => yieldChatRef.current() && resumeSessionInNewTab(null, title) })
      ]
    })
  }

  /**
   * **helm-ag**(⌥M /,对上 Spacemacs 的 `SPC /`)—— 在这个项目里按内容搜。
   *
   * 候选要等一趟全仓搜索才知道,所以它走的是 `HelmSession.sourcesFor` 那个口子(理由写在 helm.tsx 那个字段上)。
   *
   * ⚠️ 后端就是编辑器「搜索」tab 那一个(`fs.search`),**不另起一套**。那个 tab 一个字
   * 不动:它是常驻视图(结果一直摊在左列、可以边看边改),这块是浮层(找到就跳走)。
   * 两种形态各有各的用处,但"搜出来的东西"必须是同一份 —— 两套后端迟早给出两套结果。
   *
   * ⚠️ 面板上**没有 Aa / 词 / .\* 那三个开关**:贴底那一行只有输入框和计数,塞三个切换
   * 按钮进去等于把 helm 的输入行改造成一条工具栏。查询串的意思全由它自己表达 ——
   * 2026-11-11 起按 emacs helm-ag 的规则解释(`shared/ag-query.ts`):空格分词、同一行
   * 都得有、`!词` 排除、每个词是正则、带大写才分大小写。解析完以 `regex: true` 交给后端。
   */
  /** ⌃C ⌃E:把命中摊成一块正文。整行现读(`SearchHit.preview` 掐过头尾,不能拿来写回)。 */
  const openAgEdit = async (projectId: string, hits: readonly SearchHit[], capped: boolean): Promise<void> => {
    if (agEditRef.current?.dirty()) {
      message('上一次批量编辑还有没写回的改动 —— 先 ⌃C ⌃C 写回,或 ⌃C ⌃K 放弃')
      return
    }
    const { rows, skipped } = await loadAgRows(hits, {
      read: (path) => window.api.fs.read(path, projectId),
      write: (path, content, mtime) => window.api.fs.write(path, content, mtime, projectId)
    })
    if (rows.length === 0) {
      message(`一行都改不了:${describeSkips(skipped)}`)
      return
    }
    setAgEdit((cur) => ({
      id: (cur?.id ?? 0) + 1,
      projectId,
      rows,
      texts: rows.map((r) => r.text),
      skipped,
      capped
    }))
  }
  /** `only` = 只搜点名的这几个文件(⌥M s b),这时 `dir` 是空串。 */
  const openAgRef = useRef<(dir: string, initial?: string, only?: readonly string[]) => void>(() => {})
  openAgRef.current = (dir, initial, only) => {
    const projectId = stateRef.current.pid
    // 「只搜这个目录」要把**正在打的那个查询串**一起带过去(动作的 hint 就是这么写的)。
    // 动作的 `run` 拿不到 q(只有 render 拿得到),所以在这儿记一份最后真搜过的串 ——
    // 不带的话那条动作等于"清空重来",而那正是它想省掉的一步。
    let lastQ = initial ?? ''
    // 防抖 + 只认最后一次。`sourcesFor` 每记按键调一次,而一趟全仓遍历在大仓上要几十毫秒
    // ——被顶掉的那次**永远不 resolve**:面板那边有 token 守着,它 resolve 了也会被丢掉,
    // 而不 resolve 就连一次多余的 setState 都省了。
    let timer: ReturnType<typeof setTimeout> | null = null
    const search = (q: string): Promise<AnyHelmSource[]> =>
      new Promise((resolve) => {
        if (timer) clearTimeout(timer)
        if (!agWide(q)) {
          resolve([])
          return
        }
        lastQ = q
        timer = setTimeout(() => {
          const parsed = parseAgQuery(q)
          // 正则写坏了:说出来,而不是退回字面量去搜 —— 「按字面没搜到」和「正则无效」
          // 在界面上必须长得不一样。放在防抖里面,免得打 `foo(` 的半路每个字都报一次。
          if (!parsed.ok) {
            message(parsed.error)
            resolve([])
            return
          }
          void window.api.fs
            // 整词那个开关这块面板上没有(见上面那段);大小写由 smart-case 定。
            .search(
              parsed.regex,
              {
                caseSensitive: parsed.caseSensitive,
                wholeWord: false,
                regex: true,
                dir: dir || undefined,
                ...(only ? { files: [...only] } : {})
              },
              projectId
            )
            .then((r) => {
              // 执行节点上的 Selena 可能还不认 `files`,那样搜回来的是整个项目。
              if (only) r = { ...r, hits: r.hits.filter((h) => only.includes(h.path)) }
              // 截断在这儿只能报进回显区:`SearchResult` 给的是一个布尔(truncated),
              // 不是"还有几条" —— 而 HelmSource.overflow 要的是个数。宁可说一句实话
              //(「太多了,再打几个字」),也不编一个数出来。
              if (r.error) message(r.error)
              else if (r.truncated) message(`命中太多,只给了前 ${r.hits.length} 处 —— 再打几个字`)
              else if (only) {
                const unsaved = openedFiles().filter((f) => f.dirty && only.includes(f.path))
                if (unsaved.length > 0) message(`${unsaved.map((f) => baseName(f.path)).join('、')} 有没存的改动,搜的是盘上那份`)
              }
              resolve(
                [agSource(r.hits, {
                  open: (p, line) => {
                    noteJumpRef.current()
                    openInEditor(p, line, undefined, projectId)
                  },
                  attach: (p) => attachSink.current(p),
                  // 「只搜这个目录」= 拿那个目录重开一块。不用先关手上这块:helm 的 `run`
                  // 是**先 close 再跑动作**的(它自己那段注释:动作常常要抢焦点,而面板卸载
                  // 会把焦点还回去,顺序反了就当场被还掉),所以跑到这一行时面板已经没了。
                  narrow: (d) => openAgRef.current(d, lastQ),
                  edit: (hs) => void openAgEdit(projectId, hs, r.truncated && hs.length === r.hits.length)
                }) as AnyHelmSource]
              )
            })
            .catch(() => resolve([]))
        }, AG_DEBOUNCE_MS)
      })
    void openHelm({
      name: only ? `helm-ag · 开着的 ${only.length} 个文件` : dir ? `helm-ag · ${dir}` : 'helm-ag',
      placeholder: only ? '在开着的这几个文件里搜内容…' : dir ? `在「${dir}」里搜内容…` : '在这个项目里搜内容…',
      // ⚠️ 不写「ripgrep」:后端是 `src/main/fs-ipc.ts` 里手写的那趟遍历(searchProject),
      //    不是 rg。给用户一个错的工具名,他会照着 rg 的语法去打(`-w`、`--glob`)。
      idleHint: (q) =>
        !q.trim()
          ? '搜的是文件内容 —— 空格隔开的词同一行都得有,!词 排除,带大写才分大小写,每个词按正则'
          : agWide(q)
            ? ''
            : '再打一个字就开始搜',
      initial,
      historyKey: 'helm-ag',
      // ⌃L:搜索目录放大一级,打到一半的字带过去。
      up: (q) =>
        only
          ? { reopen: () => openAgRef.current('', q) }
          : dir
            ? { reopen: () => openAgRef.current(dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '', q) }
            : { say: '已经在整个项目里搜了' },
      // 还没打字时一个源都没有。真正的源集合由 sourcesFor 现算。
      sources: [],
      sourcesFor: search
    })
  }
  /** ⌥M s b:只在开着的文件里搜。 */
  const searchOpenFilesRef = useRef<() => void>(() => {})
  searchOpenFilesRef.current = () => {
    // 正看着的那份排头一个,命中就从它起。
    const all = openedFiles()
    const files = all.filter((f) => !f.path.startsWith('/')).reverse()
    if (files.length === 0) return message(all.length > 0 ? '开着的文件都不在这个项目里' : '右侧没有开着的文件')
    openAgRef.current('', undefined, files.map((f) => f.path))
  }
  /** ⌥M s d:在手上那个文件所在的目录里搜。 */
  const searchDirRef = useRef<() => void>(() => {})
  searchDirRef.current = () => {
    const at = searchDirAtHand(fileScene())
    if ('note' in at) message(at.note)
    else openAgRef.current(at.dir)
  }
  /** ⌥M p r:这个项目最近打开过的文件。正看着的排最后 —— 它就在眼前。 */
  const openRecentFilesRef = useRef<() => void>(() => {})
  openRecentFilesRef.current = () => {
    const opened = recentFiles.opened[pid] ?? []
    if (opened.length === 0) return message('这个项目还没打开过文件')
    const at = new Map(opened.map((f) => [f.path, f.at]))
    const here = currentDoc()?.path
    const pool = pathsOf(opened).sort((a, b) => Number(a === here) - Number(b === here))
    void openHelm({
      name: '最近打开的文件',
      placeholder: '文件名 / 路径(拼音也行)',
      sources: [
        fileSource(pid, fileDepsFor(pid), undefined, pool, {
          id: 'file-recent',
          title: '最近打开',
          when: (path) => {
            const t = at.get(path)
            return t === undefined ? undefined : relTime(t)
          }
        })
      ]
    })
  }
  /** 把某条对话里的那一条摆到眼前(书签)。`tabId` = null:它没开着,从历史里打开。 */
  function showSaid(tabId: string | null, b: ChatAt): void {
    uncoverChatRef.current()
    setScratchOpen(false)
    const land = (id: string): void => {
      // 上限按时间算,理由同 focusRegion。
      const deadline = performance.now() + 3000
      let ready = false
      const tick = (): void => {
        const items = stateRef.current.tabs.find((t) => t.id === id)?.items ?? []
        const i = stateRef.current.activeId === id && rowSink.current?.tab === id ? findSaid(items, b) : -1
        // 切过来的那一帧还会把视口放回上次停的地方,等它放完再跳。
        if (i >= 0 && ready) {
          onManualJump()
          scrollRestoreRef.current = null
          setRestoreHold(false)
          if (rowSink.current?.go({ row: String(items[i].id), offset: b.offset })) return
        }
        ready = i >= 0
        if (performance.now() < deadline) requestAnimationFrame(tick)
        else message('那条对话没能打开,再按一次试试')
      }
      requestAnimationFrame(tick)
    }
    if (tabId === null) return resumeSessionInNewTab(b.sessionId, b.title, { after: land })
    focusChatTab(tabId)
    land(tabId)
  }
  /** 认「手上是哪个文件」要用的那几样(run-app-command.ts)。 */
  const fileScene = (): Pick<AppCommandHost, 'projectDir' | 'toRel' | 'openFile' | 'covered'> => ({
    projectDir: projectList.projects.find((p) => p.id === pid)?.dir ?? '',
    toRel: (path) => toProjectRel(path, pid),
    openFile: currentDoc,
    covered: () => coverHere() !== null
  })
  /** 右侧这一页是代码或者一份文件吗。露着网页、方案时,常驻的「代码」还藏在底下,问「开着哪份」答的是它手上那份。 */
  const fileOnTop = (): boolean => codeActive || (!notesActive && activeRight?.kind === 'file')

  /** APP_COMMANDS 那一族:怎么做都在 run-app-command.ts,这儿只把 App 手上的东西递过去。 */
  function runAppCmd(cmd: AppCommand, n: number, layer: string): void {
    // 诊断、书签多半落在代码里,而盖着它的批量编辑让不开。
    const lands = cmd === 'next-error' || cmd === 'previous-error' || cmd === 'bookmark-jump' || cmd === 'bookmark-list'
    if (agEditUp && lands) return message(AG_EDIT_UP)
    const mine = runsHere.filter((r) => !r.exit && r.commandId !== r.termId).map((r) => ({ id: r.commandId, label: r.label }))
    const ops = fileDepsFor(pid).ops
    const stop = (id: string): void => window.api.run.stop(id, pid)
    runAppCommand(cmd, n, {
      projectId: pid,
      ...fileScene(),
      fileShown: () => fileOnTop() && visiblePanes(paneScene()).includes('right'),
      rename: (rel) => ops?.rename(rel),
      trash: (rel) => ops?.trash([rel]),
      copy: copyFile,
      remote: activeEngineRemote,
      composer: () => inputRef.current,
      attach: (path, isDir) => attachSink.current(path, isDir),
      noteJump: () => noteJumpRef.current(),
      lastTab: () => {
        const others = tabs.filter((t) => t.projectId === pid && t.id !== activeId).map((t) => t.id)
        const to = tabMruRef.current.find((id) => others.includes(id)) ?? others[0]
        if (to && yieldChat()) setActiveId(to)
        return !!to
      },
      undoPanels: () => {
        const done = undoPanels()
        // 光标原来就在被收走的那块里:它没处可落,接回输入框。
        if (done) requestAnimationFrame(() => focusHomeless() && focusComposer())
        return done
      },
      diagnostics: () =>
        panelDocs(pid).flatMap((d) => d.items.map((i) => ({ path: d.path, line: i.line, column: i.column, message: i.message }))),
      codeSpot: () => {
        const site = activeCodeNavSite()
        const at = site?.position()
        return site && at ? { path: toProjectRel(site.path, pid), line: at.line, column: at.column } : null
      },
      jumpTo: (s) => {
        if (!uncoverRight()) return
        jumpToDiagnostic(pid, s.path, s.line, s.column)
      },
      showDiagnostics: () => {
        if (!projDiag) return false
        noteJumpRef.current()
        openDiagnosticsFor(pid)
        focusRegion('diag')
        return true
      },
      running: mine,
      aiRunning: runsHere.some((r) => !r.exit && r.commandId === r.termId),
      stop,
      pickToStop: () => void openHelm({ name: '停掉', placeholder: '停掉哪一条', sources: [stopCommandSource(mine, stop)] }),
      rerun: rerunLast,
      saveOpen: async () => {
        // 同 ⌘S:正单独改着一个字符串就先放回去,不然跑的是改之前的。
        if (!putStringBack()) return false
        const stuck = await saveAll([filePreviewGuardRef.current?.save, editorRefsFor(pid).cmd.current?.save])
        if (stuck) message(`没存上 ${stuck},先不跑 —— 打开它看一下`)
        return !stuck
      },
      runNow: (cmd) => runFresh(cmd, `跑「${cmd.label}」`),
      editString: (edit) => (stringEdit ? message(STRING_EDIT_UP) : setStringEdit(edit)),
      links: { tag: setTagging, ask: (title, label, rows) => askRows('链接', title, label, rows), from: otherPage(layer) },
      clock: taskRunning ? { taskId: taskRunning.task.id, title: taskRunning.task.title } : null,
      gotoClock: () => {
        noteJumpRef.current()
        openRunningTask()
      },
      clockIn: () => clockInCommand(() => taskSnapshotRef.current),
      clockCancel: () =>
        void clockCancelCommand(taskSnapshotRef.current, (title) => askRows('取消计时', '这段计时不留记录', '不要这段计时了', [title])),
      bookmarks: {
        all: () => bookmarksRef.current[pid] ?? [],
        save: (change) => setBookmarks((prev) => ({ ...prev, [pid]: change(prev[pid] ?? []) })),
        ask: (title, label, rows) => askRows('书签', title, label, rows),
        leave: () => {
          noteJumpRef.current()
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        },
        // 手上开着的就认手上的:没存的改动也算数。
        read: async (path) => {
          const doc = currentDoc()
          if (doc && doc.text !== null && !doc.root && doc.path === path) return { content: doc.text, truncated: false }
          return await window.api.fs.read(path, pid)
        },
        connected: async () => (await window.api.fs.indexStatus(pid)) !== null,
        openCode: (path, line) => {
          if (!uncoverRight()) return
          jumpToDiagnostic(pid, path, line, 1)
        },
        docAtHand: () => {
          if (!fileOnTop()) return null
          const { file, anchor } = currentSite(pid, activeId)
          return file ? { path: file, anchor: anchor ?? '' } : null
        },
        openDoc: (path, anchor) => {
          if (!uncoverRight()) return
          landOnSite({ region: 'doc', projectId: pid, file: path, anchor: anchor || undefined }, true)
        },
        chatAtHand: () =>
          activeTab && {
            sessionId: activeTab.sessionId,
            title: activeTab.title || '新对话',
            items: activeTab.items,
            log: activeChatLog()
          },
        openTab: (sessionId) => stateRef.current.tabs.find((t) => t.sessionId === sessionId && t.projectId === pid) ?? null,
        transcript: (sessionId) => window.api.agent.sessionTranscript(sessionId),
        showSaid
      }
    })
  }
  const runAppCommandRef = useRef(runAppCmd)
  runAppCommandRef.current = runAppCmd

  // ── Right-pane tab management(per conversation)—— selectRightTab/addSiteTab/
  // closeRightTab/reorderRightTabs/openFileAsTab 搬进了 useRightPane.ts(P3-1 第 5 簇)。
  // selectRightTabByIndex 留在这儿:它是个按下标分发到 useRightPane()/openEditor 两个簇
  // 的路由函数,不属于任何一簇(见 useRightPane.ts 头注释)。
  // 右侧第 N 个(焦点在右侧时的 ⌘1–9、⌥M v 1–9)。按 `rightStrip` 数,也就是标签上画着的那个编号 ——
  // 「代码」那一档是第 1 个。没有第 N 个就说一句,两边都不动:编号是看着按的,落到最后一枚上反而
  // 像是按错了。总是先把面板打开,不然换了也看不见。
  function selectRightTabByIndex(oneBased: number): void {
    const entry = rightStrip[oneBased - 1]
    if (!entry) return message(`右侧只有 ${rightStrip.length} 个标签`)
    if (!yieldRightPane()) return
    if (entry.mode === 'code') openEditor()
    else if (entry.mode === 'notes') openNotes()
    else {
      setPreviewOpen(true)
      if (entry.mode === 'pinned') selectPinnedRightTab(entry.rt.id)
      else selectRightTab(entry.rt.id)
    }
  }
  // The shortcut effect subscribes once at mount, so it would otherwise hold the first
  // render's closure (stale rightStrip / activeId). Route it through a live ref.
  const selectRightTabByIndexRef = useRef(selectRightTabByIndex)
  selectRightTabByIndexRef.current = selectRightTabByIndex

  /**
   * 右侧标签那五条(⌃⇧W / ⌃⇧T / `v n` / `v l` / `v h`)的落点 —— 和
   * `selectRightTabByIndex` 并排住在这儿,理由一模一样:它们都要按 `rightStrip` 分发,而
   * 那是「代码」固定档 + 常驻区 + 会话区三段混排出来的,不属于任何一簇。
   *
   * ⚠️ **「代码」那一档关不掉也新建不了**,按下 ⌃⇧W 时它是当前档就什么都不做 —— 它不是
   *    一个标签,是编辑器那一簇的固定入口(`rightStrip` 的第 0 枚)。这里刻意**不**退而
   *    求其次去关别的:按下一记关闭键,关掉的却是你没在看的那个,比没反应坏得多。
   *
   * `n`(⌃U 的参数)只有相邻步进那两条认。
   */
  function runRightTabCommand(command: RightTabCommand, n: number): void {
    // 它盖着整块右侧:别去动底下那排看不见的标签。
    if (agEditUp) return message(AG_EDIT_UP)
    if (stringEdit) return message(STRING_EDIT_UP)
    if (command === 'reopen-right-tab') {
      reopenRightTab()
      return
    }
    if (command === 'new-right-tab') {
      addSiteTab()
      return
    }
    if (command === 'close-right-tab') {
      const entry = rightStrip.find((e) => e.key === activeRightKey)
      // 「记忆」同「代码」:不是标签,关不掉也新建不了(理由见下面那段 ⚠️)。
      if (!entry || entry.mode === 'code' || entry.mode === 'notes') {
        message(entry ? `「${entry.mode === 'code' ? '代码' : '记忆'}」是固定的一档,关不掉` : '右侧没有打开的标签')
        return
      }
      const said = (): void => message(closedNote(entry.rt.title, 'reopen-right-tab'))
      if (entry.mode === 'pinned') closePinnedRightTab(entry.rt.id, said)
      else closeRightTab(entry.rt.id, said)
      return
    }
    // 相邻步进。**绕回去**(同会话族的 stepTab,中文名里写着"到头绕回第一个"),而且走的是
    // `rightStrip` 的顺序 —— 也就是屏幕上从左到右那一串,含「代码」那一档。当前那一枚不在
    // 条上(理论上不会,`activeRightKey` 就是从它算出来的)时从头开始,不是原地不动。
    if (rightStrip.length === 0) return
    const at = rightStrip.findIndex((e) => e.key === activeRightKey)
    const step = command === 'next-right-tab' ? n : -n
    const len = rightStrip.length
    const next = at === -1 ? 0 : (((at + step) % len) + len) % len
    selectRightTabByIndex(next + 1)
  }
  const runRightTabCommandRef = useRef(runRightTabCommand)
  runRightTabCommandRef.current = runRightTabCommand

  /** 关掉之后说的那句,带上找回它的键(没绑键就不提)。 */
  function closedNote(title: string, reopen: KeybindAction): string {
    const key = layoutHint(reopen)
    return `已关闭「${title}」${key && `,${key} 找回`}`
  }

  /** 「关掉这条对话」。它被盖着时关的是眼前那一块,见 whatToClose。 */
  function closeHere(): void {
    if (stringEdit) return message(STRING_EDIT_UP)
    const what = whatToClose(paneScene())
    if (what === 'cover') return closeCover(focusLayers().at(-1) ?? 'global')
    if (what === 'right') return runRightTabCommand('close-right-tab', 1)
    // 连按两下的话,第二下来时还没重画:问最新的那份,不然是对着刚关掉的那条再关一遍。
    const { tabs: open, activeId: at } = stateRef.current
    const tab = open.find((t) => t.id === at)
    if (!tab) return
    const note = closedNote(tab.title ?? '新对话', 'reopen-tab')
    // 还在办事的那种会浮出一条带撤销的条子,不用再说一遍。
    const quiet = needsCloseGrace(tab)
    closeTab(tab.id)
    if (!quiet) message(note)
  }
  const closeHereRef = useRef(closeHere)
  closeHereRef.current = closeHere

  // ── ⌃X 那棵树里动「块」的几条 ──────────────────────────────────────────────
  // 动哪一块全由 pane-cycle.ts 算,这儿只报屏幕上有什么、再照着做。

  function paneScene(): PaneScene {
    const half = scratchOpen && scratchLayout() !== 'full'
    const covered = tasksOpen || magitFor === pid || agEditUp
    const full = covered || (scratchOpen && !half)
    return {
      cover: full ? 'full' : half ? 'half' : null,
      coverBack: scratchOpen && scratchGoesBack(),
      // 待办那几块会盖住整张草稿纸,除非光标就在纸上(那时它在最上面)。
      result: resultDrawer() !== null && (!covered || !!commandFocus()?.closest('.scratch')),
      right: previewOpen && !!activeTab,
      rightMax: previewMaxActive,
      docFull: docIsFull(),
      filetree: codeActive && treeShown(),
      terminal: termOpen,
      history: historyOpen
    }
  }
  rightShownRef.current = () => visiblePanes(paneScene()).includes('right')

  function focusPane(id: PaneId): void {
    if (id === 'composer' && inputRef.current) inputRef.current.focus()
    else if (id === 'composer') focusRegion('chat')
    else if (id === 'history') focusRegion('history')
    else if (id === 'filetree') editorRefsFor(pid).cmd.current?.focusTree()
    else if (id === 'result') resultDrawer()?.focus()
    else {
      if (id === 'right') yieldRightPane()
      landingOf(id)?.focus({ preventScroll: true })
    }
  }

  /** 改到一半的字只活在它里头,不能顺手收掉。 */
  const AG_EDIT_UP = '批量编辑还开着 —— ⌃C ⌃C 写回,⌃C ⌃K 放弃'

  /** 收起盖在上面的那一层;叠着两层就收光标所在的那层。焦点由它们自己还。 */
  function closeCover(layer: string): void {
    const up: Record<string, (() => void) | false> = {
      scratch: scratchOpen && (() => setScratchOpen(false)),
      agedit: agEditUp && (() => message(AG_EDIT_UP)),
      tasks: tasksOpen && (() => setTasksOpen(false)),
      magit: magitFor === pid && (() => setMagitFor(null))
    }
    const shut = up[layer] || Object.values(up).find(Boolean)
    if (shut) shut()
  }

  /** ⌥M b s。露着但光标不在上面时先把光标送过去(叠在待办底下也会自己浮上来),在上面才收。 */
  function toggleScratch(away: boolean): void {
    if (!scratchOpen) setScratchOpen(true)
    else if (!away && commandFocus()?.closest('.scratch')) setScratchOpen(false)
    else document.querySelector<HTMLElement>('.scratch textarea')?.focus({ preventScroll: true })
  }
  const toggleScratchRef = useRef(toggleScratch)
  toggleScratchRef.current = toggleScratch

  /** 要把光标送进右侧了:盖着它的几层先让开(叠着的一起收),正全屏读着的文档也退出来。
   *  占左半边的草稿纸没盖着它,留着(右侧铺满时除外)。false = 让不开,为什么已经说了。 */
  function uncoverRight(): boolean {
    if (!shutCovers()) return false
    if (previewMaxActive || !document.querySelector('.scratch.is-left')) setScratchOpen(false)
    if (docIsFull()) toggleDocFullscreenByKey()
    return true
  }

  /** 右侧一收,里头各个项目的编辑器全都卸掉:先把没存的存上。有一份存不上就别收 —— 收了那些字就没了。 */
  async function saveBeforeHidingRight(): Promise<boolean> {
    if (!previewOpen) return true
    if (stringEdit) return (message(STRING_EDIT_UP), false)
    const stuck = await saveAll([filePreviewGuardRef.current?.save, ...[...editorCmdRefs.current.values()].map((c) => c.current?.save)])
    if (stuck) message(`没存上 ${stuck},右侧先不收`)
    return !stuck
  }

  /** `layer` = 按键那一刻焦点在哪一层,`n` = ⌃U 的参数。 */
  async function runWindowCommand(cmd: WindowCommand, layer: string, n: number): Promise<void> {
    const s = paneScene()
    const here = paneOfLayer(layer)
    notePane(here)
    switch (cmd) {
      case 'other-panel': {
        const to = stepPane(visiblePanes(s), here, n)
        if (to) focusPane(to)
        else message('没有别的面板可去')
        return
      }
      case 'last-panel': {
        const to = lastPane(visiblePanes(s), here, recentPanes())
        if (to) focusPane(to)
        else message('没有别的面板可去')
        return
      }
      case 'panel-left':
      case 'panel-down':
      case 'panel-up':
      case 'panel-right': {
        const dir = cmd.slice('panel-'.length) as Direction
        const panes = visiblePanes(s)
        // 光标哪块都不在:没有「它的左边」可言,先把光标接住。
        const to = here ? walkPanes(paneBoxes(panes, s.docFull), here, dir, n, recentPanes()) : panes[0]
        if (to) focusPane(to)
        else message(`${{ left: '左', down: '下', up: '上', right: '右' }[dir]}边没有面板了`)
        return
      }
      case 'close-panel': {
        const what = paneToClose(s, layer)
        if (typeof what !== 'string') return message(what.note)
        if (what === 'result') return resultDrawer()?.close()
        if (what === 'cover') return closeCover(layer)
        if (what === 'right' && !(await saveBeforeHidingRight())) return
        if (what === 'butler') setButlerOpen(false)
        else if (what === 'filetree') editorRefsFor(pid).cmd.current?.collapseTree()
        else setPanelOpen(what, false)
        const left = visiblePanes({ ...s, [what]: false, rightMax: s.rightMax && what !== 'right', docFull: s.docFull && what !== 'right' })
        return focusPane(left.includes('composer') ? 'composer' : left[0])
      }
      case 'toggle-maximize': {
        const what = paneToMaximize(s, layer, panels.canUnsolo)
        if (typeof what !== 'string') return message(what.note)
        if (what === 'scratch') return toggleScratchMax()
        if (what === 'right') {
          togglePreviewMax()
          // 铺满盖住了对话,光标不能还留在底下。
          if (!previewMax && !document.activeElement?.closest('[data-layer="right"]')) focusPane('right')
          return
        }
        if (!(await saveBeforeHidingRight())) return
        const back = document.activeElement
        flushSync(() => panels.toggleSolo())
        // 还回来的终端一露面就会自己抢光标(editor/terminal.tsx),排在它后面拿回来。
        requestAnimationFrame(() => back instanceof HTMLElement && back.focus())
        return
      }
      case 'open-right-panel':
        if (s.cover === 'full') return message('右侧被盖着,先收起上面这一层')
        if (s.right) return focusPane('right')
        yieldRightPane()
        flushSync(() => setPreviewOpen(true))
        if (previewMax) focusPane('right')
    }
  }
  const runWindowCommandRef = useRef(runWindowCommand)
  runWindowCommandRef.current = runWindowCommand

  // ── ⌃X 那棵树里动「文件」的几条 ────────────────────────────────────────────

  /** 右边露着的那一份。单独打开的文件标签排前面,同 ⌘S。 */
  const currentDoc = (): OpenDoc | null =>
    filePreviewGuardRef.current?.doc() ?? editorRefsFor(pid).cmd.current?.doc() ?? null

  /** 把「代码」那一档摆到眼前,盖着它的几层先让开。false = 让不开,为什么已经说了。 */
  async function bringUpCode(): Promise<boolean> {
    if (agEditUp || stringEdit) {
      message(stringEdit ? STRING_EDIT_UP : AG_EDIT_UP)
      return false
    }
    // 单独打开的那个文件标签,一切去「代码」就卸掉了:没存的先存上,存不进去就留在原地(同切标签)。
    const guard = filePreviewGuardRef.current
    if (guard && !(await guard.trySwitchAway())) {
      message(`没存上 ${guard.doc()?.path ?? '这个文件'},先留在这儿`)
      return false
    }
    noteJumpRef.current()
    return uncoverRight() && openEditorFor(pid)
  }

  /** ⌥M 0、⌥M j e:光标进文件树。 */
  async function goFileTree(): Promise<void> {
    if (!(await bringUpCode())) return
    // 不走 focusRegion:左列的锚点是那一列的外壳,行导航在里层 —— 停在外壳上,n / p 没人接。
    // 该落哪一行只有面板自己知道;还没挂载过就先搁着,它挂上来时自己取。
    const { cmd, pending } = editorRefsFor(pid)
    if (cmd.current) cmd.current.focusTree()
    else pending.current = { focusTree: true }
  }
  const goFileTreeRef = useRef(goFileTree)
  goFileTreeRef.current = goFileTree

  /**
   * ⌃X ⌃J 在文件树里定位、⌃X v l 看提交历史 —— 说的都是当前文件,落点都在「代码」那一档的左列,
   * 所以先把它摆出来。右侧收着时没有「当前」,就认上次打开的那个。
   */
  async function locateFile(then: 'reveal' | 'history'): Promise<void> {
    const doc = currentDoc()
    const path = doc?.path ?? lastOpenedFile(pid)
    if (!path) return message('没有开着的文件')
    if (typeof doc?.root === 'string' || path.startsWith('/')) return message(`「${baseName(path)}」不是这个项目里的文件`)
    if (!(await bringUpCode())) return
    const { cmd, pending } = editorRefsFor(pid)
    if (!cmd.current) pending.current = { path, then }
    else if (then === 'reveal') cmd.current.revealFile(path)
    else cmd.current.fileHistory(path)
  }
  const locateFileRef = useRef(locateFile)
  locateFileRef.current = locateFile

  /** 「存到哪儿」那几问(write-file.ts 的 askWhere),另存为和复制一份共用。 */
  const askWhereDeps = (name: string): AskWhereDeps => ({
    ask: (initial) =>
      readString({ prompt: name, initial, hint: '从项目根写起的路径;填目录就放进去,名字照旧', historyKey: 'file-path' }),
    list: (dir) => window.api.fs.list(dir || '.', pid),
    // 列目录会略过一些隐藏的,读一下才算数。
    exists: async (path) => (await window.api.fs.read(path, pid)) !== null,
    confirm: async (title, label, path) =>
      !!(await openHelm({
        name,
        ask: true,
        placeholder: '回车 = 存,esc 算了',
        sources: [confirmPathsSource(title, label, [path])]
      }))
  })

  /** ⌥M f c。次序和该问的话都在 copy-file.ts。 */
  function copyFile(path: string): void {
    void copyFileAs(path, {
      ...askWhereDeps('复制一份到'),
      // 开着的认手上的:没存的改动也算数。
      text: async (p) => {
        const open = [filePreviewGuardRef.current?.doc(), editorRefsFor(pid).cmd.current?.doc()].find(
          (d) => d && d.root === null && toProjectRel(d.path, pid) === p
        )
        if (open) return open.text
        const r = await window.api.fs.read(p, pid)
        return r && !r.truncated ? r.content : null
      },
      write: async (p, text) => {
        const r = await window.api.fs.write(p, text, 0, pid)
        if (r.ok) editorRefsFor(pid).cmd.current?.moved(null, null)
        return r
      }
    }).then((said) => {
      if (said) message(said)
    })
  }

  /** 手上的是盖着的哪一块;null = 底下看得见的那些。 */
  const coverHere = (): Cover | null => coverAtHand(focusLayers().at(-1) ?? 'global', covers())

  /** 存(⌘S / ⌥M f s / ⌃X ⌃S)。前缀那两串哪儿都按得动,存的是眼前这一块。 */
  function saveHere(): void {
    // 正单独改着一个字符串:先放回去再存,不然存下去的是改之前的。
    if (!putStringBack()) return
    const cover = coverHere()
    // 改了几处、存成了没有,由批量编辑自己说。
    if (cover === 'agedit') return agEditRef.current?.commit()
    if (cover === 'scratch') {
      document.querySelector<HTMLElement>('[data-focus-region="scratch"] textarea')?.focus()
      void runContextCommand('scratch-save-junk')
      return
    }
    if (cover) return message(savedAsYouGo(cover))
    // 右侧单独打开的文件标签排前面:它挂着的时候就是右边露着的那一份。
    void saveCurrent([filePreviewGuardRef.current?.save, editorRefsFor(pid).cmd.current?.save]).then(message)
  }
  const saveHereRef = useRef(saveHere)
  saveHereRef.current = saveHere

  /** ⌃X ⌃W。次序和该问的话都在 write-file.ts。 */
  function writeFile(): void {
    if (focusLayers().at(-1)?.startsWith('scratch')) return message(`草稿纸要存成文件,用 ${layoutHint('scratch-save-junk') || '它自己那条命令'}`)
    if (agEditUp) return message(AG_EDIT_UP)
    if (paneScene().cover === 'full') return message(`${NOT_A_FILE_HERE},没东西可另存`)
    const { cmd } = editorRefsFor(pid)
    const inTab = filePreviewGuardRef.current !== null
    void writeFileAs(currentDoc(), {
      ...askWhereDeps('另存为'),
      write: (path, text) => window.api.fs.write(path, text, 0, pid),
      saveHere: () => saveCurrent([filePreviewGuardRef.current?.save, cmd.current?.save]),
      open: (path) => {
        cmd.current?.moved(null, null)
        noteJumpRef.current()
        if (inTab) openFileAsTab(path)
        else openProjectFile(path)
      }
    }).then((said) => {
      if (said) message(said)
    })
  }

  function runFileCommand(cmd: FileCommand): void {
    switch (cmd) {
      case 'write-file':
        return writeFile()
      case 'file-history':
        return void locateFile('history')
    }
  }
  const runFileCommandRef = useRef(runFileCommand)
  runFileCommandRef.current = runFileCommand

  /** ⌥M 1–9:照 ⌃X o 的次序数,第 `n` 块。 */
  function selectPanel(n: number): void {
    const panes = visiblePanes(paneScene())
    const to = panes[n - 1]
    if (to) focusPane(to)
    else message(`现在只有 ${panes.length} 块面板`)
  }
  const selectPanelRef = useRef(selectPanel)
  selectPanelRef.current = selectPanel

  // Stable handler identities for the memoized ChatTimeline/ChatBubble tree. Without these,
  // App re-rendering (every streaming token, the running clock) would hand the bubbles fresh
  // callback props and defeat the memo — re-rendering (and re-parsing markdown for) the whole
  // active timeline on each tick. The refs keep each wrapper pointing at the latest closure
  // while its identity stays constant.
  const restoreRef = useRef(restoreCheckpoint)
  restoreRef.current = restoreCheckpoint
  const onRestoreStable = useCallback((uuid: string) => restoreRef.current(uuid), [])
  // Dry-run preview for the rewind confirmation (S6) —— 本体是 useRewind() 的 previewRewind,
  // 这儿只包一层稳定身份(同上面 restoreRef 的道理)。
  const previewRewindRef = useRef(previewRewind)
  previewRewindRef.current = previewRewind
  const onPreviewStable = useCallback((uuid: string) => previewRewindRef.current(uuid), [])
  const forkRef = useRef(forkFromHere)
  forkRef.current = forkFromHere
  const onForkStable = useCallback((uuid: string) => forkRef.current(uuid), [])
  const forkRewindRef = useRef(forkAndRewind)
  forkRewindRef.current = forkAndRewind
  const onForkRewindStable = useCallback((uuid: string) => forkRewindRef.current(uuid), [])
  // C1 的 ✎。和上面几条同一个套路 —— 它挂在**每一个**提问气泡上,身份一漂,memo 全废。
  const startEditRef = useRef(startEdit)
  startEditRef.current = startEdit
  const onEditStable = useCallback((item: UserChatItem) => startEditRef.current(item), [])
  const openInEditorRef = useRef(openInEditor)
  openInEditorRef.current = openInEditor
  const onOpenFileStable = useCallback(
    (path: string, startLine?: number, endLine?: number) => {
      noteJumpRef.current()
      openInEditorRef.current(path, startLine, endLine)
    },
    []
  )
  const onOpenDetailStable = useCallback(
    (id: string, variant: 'diff' | 'io') => setToolDetailTarget({ id, variant }),
    []
  )
  // 「在验证文件里打开」(run_on_host 工具卡)。同上一族:挂在**每一张**工具卡上,身份一漂
  // memo 全废,所以走 ref + 空依赖的 useCallback。
  const openVerifyHereRef = useRef(openVerifyHere)
  openVerifyHereRef.current = openVerifyHere
  const onOpenVerifyStable = useCallback(
    (dir?: string, file?: string) => openVerifyHereRef.current(dir, file),
    []
  )
  // 时间线里那张「查看执行方案」→ 把方案重新摊到右侧(标签关了就再建)。
  const openPlanRef = useRef(openPlanDoc)
  openPlanRef.current = openPlanDoc
  const onOpenPlanStable = useCallback(() => openPlanRef.current(), [])
  // diff 上的评论「添加并发出」/ 弹窗底栏「发给 AI」:把这条会话篮子里的评论当场发出去
  // (只发评论;输入框里打了一半的字留着)。同上一族:经 context 递给每张 Edit 卡,身份要稳。
  const sendReviewRef = useRef<(key: string) => void>(() => {})
  sendReviewRef.current = (key: string): void => {
    const cs = getComments(key)
    if (!cs.length || !stateRef.current.tabs.some((x) => x.id === key)) return
    sendTurn(formatReviewMessage(cs), [], [], key)
    clearComments(key)
  }
  const sendReviewStable = useCallback((key: string) => sendReviewRef.current(key), [])
  // 常驻 EditorPane 的回调(optimization-review §4 P2)。EditorPane 是 memo 的,原先这里是
  // 三支带 `epid` 的内联箭头 + 一个普通函数,每次 App 渲染都换身份,memo 等于没加。
  // 同上面一族的 ref-sink,只多一层「按 epid 缓存」(同 editorRefsFor 的套路:懒建、终身不换)。
  // 闭包语义逐个核过:四支都是**用户点下去那一刻**才调(右键菜单 / 工具条按钮 / doOpen 漏斗),
  // 原先内联拿到的就是最近一次渲染的那一版;ref 在渲染时钉,转发到的也是同一版。
  //  - openMagitFor 读 `magitFor` state —— 最近一次渲染的值,与原先一致;
  //  - openFileAsTab 来自 useRightPane,同理;
  //  - noteFileOpenedRef 本来就是 ref,原先的内联箭头已经是 ref-sink;
  //  - sendFileToChat 只碰 attachSink / inputRef 两个 ref,不读 state。
  const openFileAsTabRef = useRef(openFileAsTab)
  openFileAsTabRef.current = openFileAsTab
  const openMagitForRef = useRef(openMagitFor)
  openMagitForRef.current = openMagitFor
  const sendFileToChatRef = useRef(sendFileToChat)
  sendFileToChatRef.current = sendFileToChat
  const onSendFileToChatStable = useCallback((rel: string) => sendFileToChatRef.current(rel), [])
  // 历史侧栏(optimization-review §4 P4,HistorySidebar 是 memo 的)。同一族 ref-sink:
  //  - openHistorySession 读 `tabs` 找已开的那一个 —— 点下去那一刻转发到最近一次渲染的闭包,
  //    和原先内联拿到的同一份;
  //  - handleDeleteSession 本来就读 stateRef;newTab 来自 useTabs(读 liveRef)。
  const openHistorySessionRef = useRef(openHistorySession)
  openHistorySessionRef.current = openHistorySession
  const onOpenHistoryStable = useCallback(
    (sessionId: string, title: string) => openHistorySessionRef.current(sessionId, title),
    []
  )
  const deleteHistoryRef = useRef(handleDeleteSession)
  deleteHistoryRef.current = handleDeleteSession
  const onDeleteHistoryStable = useCallback((sessionId: string) => deleteHistoryRef.current(sessionId), [])
  const newTabRef = useRef(newTab)
  newTabRef.current = newTab
  const onNewTabStable = useCallback(() => newTabRef.current(), [])
  const closeHistory = useCallback(() => setPanelOpen('history', false), [setPanelOpen])
  const editorCbsRef = useRef(
    new Map<
      string,
      {
        onOpenInNewTab: (rel: string) => void
        onFileOpened: (rel: string) => void
        onMagit: (menu?: string) => void
      }
    >()
  )
  const editorCbsFor = (epid: string) => {
    let cbs = editorCbsRef.current.get(epid)
    if (!cbs) {
      cbs = {
        onOpenInNewTab: (rel) => openFileAsTabRef.current(rel, epid),
        onFileOpened: (rel) => noteFileOpenedRef.current(epid, rel),
        onMagit: (menu) => openMagitForRef.current(epid, undefined, menu)
      }
      editorCbsRef.current.set(epid, cbs)
    }
    return cbs
  }
  // 时间线末尾那张权限卡的答复。**标签 id 由卡那边带上来**(不是 activeId)—— 理由写在
  // `answer` 的文档里:内联之后"这条请求属于谁"不再等于"此刻哪个标签活跃"。
  const answerRef = useRef(answer)
  answerRef.current = answer
  const onAnswerPermStable = useCallback<AnswerPerm>(
    (tabId, requests, behavior, message) => answerRef.current(tabId, requests, behavior, message),
    []
  )
  // 同一件事,澄清向导那份(2026-08-20 内联化)。
  const answerQuestionRef = useRef(answerQuestion)
  answerQuestionRef.current = answerQuestion
  const onAnswerAskStable = useCallback<AnswerAsk>(
    (tabId, question, reply) => answerQuestionRef.current(tabId, question, reply),
    []
  )
  // 顶栏这几颗(ProjectTabs / RemotePill / UsagePill)同一个坑:App 流式期间每 16ms 重渲一次,
  // 它们的回调 prop 原来是内联箭头函数 / 组件体内的普通函数声明,身份每次都新——就算给这几个
  // 组件补了 memo(见下面 ProjectTabs/UsagePill/RemotePill 的定义)也会被击穿。套路同上面几个:
  // ref 存最新闭包,稳定引用只转发。
  const switchProjectRef = useRef(switchProject)
  switchProjectRef.current = switchProject
  // 点标题栏上的项目 = 要去那个项目干活:待办那一层是盖在主区上的全局层、**不跟项目走**,
  // 不收掉它的话项目在底下切了、眼前还是待办(用户 2026-11-26 报的)。
  // ⚠️ 收起放在切换**之前**、且不看 id 是不是当前项目:点的正是当前那枚时 switchProject
  //    原地 return、pid 不变,下面那条"pid 变了就收"的 effect 接不住 —— 而那一下的意图
  //    同样是"回到这个项目",不是"什么都别发生"。
  // ⚠️ 收起 ≠ 卸载(`tasksMounted` 常驻,同 Esc 那条出口):筛选、翻到的那天、展开的详情都留着;
  //    正在改的标题在按下标签那一刻已经 blur 落盘(task-detail 的 onBlur → patch)。
  const onGoProjectStable = useCallback((id: string) => {
    setTasksOpen(false)
    switchProjectRef.current(id)
    // 切过去的那种由 carryFocusRef 接力;点的就是当前项目时对话没换,接力不会发生,在这儿直接给。
    if (id === stateRef.current.pid) inputRef.current?.focus()
  }, [])
  const openProjectRef = useRef(openProject)
  openProjectRef.current = openProject
  const onOpenProjectStable = useCallback((id: string) => {
    setTasksOpen(false)
    openProjectRef.current(id)
  }, [])
  const createProjectRef = useRef(createProject)
  createProjectRef.current = createProject
  const onCreateProjectStable = useCallback(() => createProjectRef.current(), [])
  const openProjectFolderRef = useRef(openProjectFolder)
  openProjectFolderRef.current = openProjectFolder
  const onOpenProjectFolderStable = useCallback(() => openProjectFolderRef.current(), [])
  const closeProjectRef = useRef(closeProject)
  closeProjectRef.current = closeProject
  const onCloseProjectStable = useCallback((id: string) => closeProjectRef.current(id), [])
  const removeProjectRef = useRef(removeProjectFromStrip)
  removeProjectRef.current = removeProjectFromStrip
  const onRemoveProjectStable = useCallback((id: string) => removeProjectRef.current(id), [])
  /**
   * leader `p p` —— **切换项目(含没打开的)**,spacemacs 的 `SPC p p`。
   *
   * 它和 ⌘/ ⌘⇧/ 的分工:那对是**相邻步进**(按住 ⌘ 连按,松开才提交,带预览),只在标签条
   * 上那几个之间绕;这条是**直接跳到哪一个**,而且**列得出关着的项目** —— 后者是 `p d`
   * 关掉一个项目之后唯一的键盘回头路。
   */
  function openSwitchProject(): void {
    // stripOrder = 标签条上那个顺序(拖拽排过的),空串那一屏照它排 —— 和眼睛看到的一致。
    // 「日常工作台」**不滤掉**:标签条上它单独钉在最左边,但键盘入口没有"钉住"这回事。
    const openSet = new Set(openProjectIds)
    const items = stripOrder(projectList.projects).map((p, i) => ({
      id: p.id,
      name: p.name,
      dir: p.dir,
      open: p.kind === 'general' || openSet.has(p.id),
      current: p.id === pid,
      busy: projectBusy(projectSignals, p.id),
      nth: i + 1
    }))
    void openHelm({
      name: '切换项目',
      placeholder: '项目名 —— 关着的也在里面',
      sources: [projectSource(items, { open: openProject, mac: window.api.platform === 'darwin' })]
    })
  }
  /** ⌥M p p 那条路的落点。同 openMiniRef / openJumpRingRef —— 快捷键那颗 effect 只挂一次。 */
  const openSwitchProjectRef = useRef<() => void>(() => {})
  openSwitchProjectRef.current = openSwitchProject
  /**
   * leader `f r` —— **本对话文件**:活跃那条会话里她新建 / 改过 / 读过的文件,三档
   * (数据见 session-touched-files.ts)。
   *
   * ⚠️ 只有键盘这条路开 helm。会话区右下角那颗钮(和 ⛁ 的出口)开的是贴着钮的浮层
   *    (chat-views.tsx 的 SessionFilesButton)—— 同一份数据,两套交互语言不串台。
   *
   * 和 `⌥M p f` 的「新文件 / 最近打开」不是一回事:那两档按**项目**、跨会话、有时间窗;
   * 这块只看这一条会话,从它的时间线现算,不落盘(时间线本身就是落盘的那份)。
   *
   * 三档都是同一个 `fileSource` 的装配(纪律 ③:回车 / @ 进对话 / 复制路径和别处一模一样)。
   * 一个文件只落一档,所以档与档之间不用再做 exclude。
   */
  function openSessionFiles(): void {
    const st = stateRef.current
    const tab = st.tabs.find((t) => t.id === st.activeId)
    if (!tab) return
    const projectId = tab.projectId || pid
    const files = touchedFiles(tab.items)
    if (!files.created.length && !files.edited.length && !files.read.length) {
      message('这条会话还没碰过文件')
      return
    }
    // 展示与打开都用项目相对路径(项目外的文件保持绝对,编辑器那条路认绝对路径)——
    // 和工具卡点开走的 openInEditor 是同一个换算。
    const turnOf = new Map<string, number>()
    const rel = (list: typeof files.read): string[] =>
      list.map((f) => {
        const p = toProjectRel(f.path, projectId)
        turnOf.set(p, f.turn)
        return p
      })
    // 最右那列画「第 N 轮」而不是「x 分钟前」:AgentEvent 上没有时间戳,补齐回来的事件
    // 会全读成「刚刚」(recent-files-frecency.md §11 那条已知不准);轮次是从时间线推的,不会错。
    const when = (p: string): string | undefined => {
      const n = turnOf.get(p)
      return n ? `第 ${n} 轮` : undefined
    }
    const deps = fileDepsFor(projectId)
    const tiers: Array<[string, string, string[], number | undefined]> = [
      ['session-created', '新建', rel(files.created), undefined],
      ['session-edited', '改过', rel(files.edited), undefined],
      // 「读过」通常最长(她一轮能 Read 十几个),空串那一屏只给 8 行,抬头照实报还有几条;
      // 一打字就全列(fileSource 的 idleLimit 只管空串那一屏)。
      ['session-read', '读过', rel(files.read), 8]
    ]
    void openHelm({
      name: '本对话文件',
      placeholder: '文件名 / 路径(拼音也行)',
      sources: tiers
        .filter(([, , pool]) => pool.length > 0)
        .map(([id, title, pool, idle]) => fileSource(projectId, deps, idle, pool, { id, title, when }))
    })
  }
  const openSessionFilesRef = useRef<() => void>(() => {})
  openSessionFilesRef.current = openSessionFiles
  /**
   * 鼠标那条路:右下角那颗钮的浮层(SessionFilesButton 挂载时把「打开我」填进来)。
   * ⛁ 浮层底部「整个对话的文件 →」走它而不是上面的 helm —— 那是鼠标点进来的,接着用鼠标那套。
   * ⛁ 只在这一轮改过文件时才有 ⇒ 那时 touched 必然非空、钮必然挂着,不会落到空操作上。
   */
  const sessionFilesPopRef = useRef<() => void>(() => {})
  // 给 memo 过的 <TurnHud>(⛁ 浮层底部那一行)用的稳定引用 —— 同 onOpenFileStable 的理由。
  const onOpenSessionFilesStable = useCallback(() => sessionFilesPopRef.current(), [])
  /**
   * **刚才待过的那个项目**(leader `p l`,spacemacs 的 `SPC l <tab>`)。
   *
   * ⚠️ 记的口子刻意是**观察 `pid` 变了**,而不是挂在 `switchProject` 上 —— 切项目有五条
   *   入口(标签条点一下、⌘/ 那对、⌘⌥N、`p p` 这块面板、关掉一个之后 landingAfterClose
   *   落过来),挂在某一条上的结果是"从别的路切过去的那次不算数",而那种漏没有任何界面
   *   痕迹:按 `p l` 会把你送回**再上一次**的地方,人只会以为自己记错了。
   *
   * 只活在这次运行里,不落盘 —— emacs 的 `SPC l <tab>` 也是这样(它记的是"这次会话里的
   * 来路",重启之后本来就没有"刚才")。
   */
  const [lastPid, setLastPid] = useState<string | null>(null)
  const seenPidRef = useRef(pid)
  useEffect(() => {
    if (seenPidRef.current === pid) return
    // 项目换了 = 你去别处干活了,待办那一层跟着收起(理由见 onGoProjectStable)。挂在"观察
    // pid"上而不只是标签条那两个回调,理由同 lastPid:⌘/、⌘⌥N、`p l`、通知落点…入口不止一条。
    // 首次水合(''→真 id)也会走到这儿,那时待办不可能开着,收一下是空操作。
    setTasksOpen(false)
    setLastPid(seenPidRef.current)
    seenPidRef.current = pid
  }, [pid])
  const goLastProjectRef = useRef<() => void>(() => {})
  goLastProjectRef.current = (): void => {
    if (!lastPid) {
      message('这次还没切过项目 —— 切一次,这一记就有地方可去了')
      return
    }
    const p = projectList.projects.find((x) => x.id === lastPid)
    // 刚才那个项目可能已经被「移出列表」了(注册表里没有了)。说清楚,别静默地什么都不做。
    if (!p) {
      message('刚才那个项目已经不在列表里了')
      setLastPid(null)
      return
    }
    // openProject 而不是 switchProject:刚才那个可能已经被 `p d` 关掉了(它是**关着的**
    // 也照样是"刚才待过的"),switchProject 会切过去但标签条上没有它。
    openProject(lastPid)
    message(`回到「${p.name}」`)
  }
  /**
   * leader `p R` —— **给当前项目改个名**(spacemacs 的 `SPC p R`)。
   *
   * ⚠️ 提示语和 hint 里都要写死「文件夹不动」:这条命令最容易被读成"在盘上重命名那个
   *   目录",而那是一件完全不同、而且不可撤销的事(`dir` 还是这个项目的授权根)。
   */
  const renameCurrentProjectRef = useRef<() => Promise<void>>(async () => {})
  renameCurrentProjectRef.current = async (): Promise<void> => {
    const p = projectList.projects.find((x) => x.id === pid)
    if (!p) return
    const name = await readString({
      prompt: '给这个项目起个名字',
      initial: p.name,
      hint: `只改显示名 —— 文件夹不动(${p.dir})`,
      historyKey: 'project-name'
    })
    // null = 取消(**不是**空串)。空串走下去也会被主进程挡回来,但那时人已经看不见原因了。
    if (name === null) return
    if (!name.trim()) {
      message('名字不能是空的 —— 没改')
      return
    }
    const next = await window.api.project.rename(pid, name).catch(() => null)
    if (!next) {
      message('改名没成功 —— 项目还在原来的名字上')
      return
    }
    setProjectList(next)
    message(`改成了「${name.trim().slice(0, 40)}」`)
  }
  // 「关项目」那道二段确认的臂 —— **住在这儿,不在 ProjectTabs 里**。鼠标点 × 和 leader
  // 的 `p d` 共用它:谁举起来的,另一边都看得见,第二记从哪条路来都算确认。
  const [closeArmId, setCloseArmId] = useState<string | null>(null)
  const onArmCloseStable = useCallback((id: string | null) => setCloseArmId(id), [])
  /**
   * leader `p d` —— 关掉当前项目。
   *
   * 和鼠标点 × 走**完全同一条**状态机:闲着的一下就关(关闭可逆,项目还在「+」菜单里),
   * 有对话在跑的第一记只把确认按钮亮出来,第二记才真关。不另写一套确认的理由写在模块级
   * `projectBusy` 那儿。
   *
   * 三种"按了不该有反应"的情况**一律说一句**(echo area),不做成静默 —— 一个没反应的
   * 快捷键和一个坏掉的快捷键,在手指上是同一件事。
   */
  const closeCurrentProjectRef = useRef<() => void>(() => {})
  closeCurrentProjectRef.current = (): void => {
    const p = projectList.projects.find((x) => x.id === pid)
    if (!p) return
    if (p.kind === 'general') {
      message('「日常」关不掉 —— 它不是打开的项目')
      return
    }
    if (!openProjectIds.includes(pid)) {
      message(`「${p.name}」已经是关着的`)
      return
    }
    if (projectBusy(projectSignals, pid) && closeArmId !== pid) {
      setCloseArmId(pid)
      message(`「${p.name}」还有对话在跑 —— 再按一次确认关闭`)
      return
    }
    setCloseArmId(null)
    closeProject(pid)
    message(`已关闭「${p.name}」 —— 从「+」菜单可以重新打开,对话都还在`)
  }
  const applyProjectOrderRef = useRef(applyProjectOrder)
  applyProjectOrderRef.current = applyProjectOrder
  const onReorderProjectsStable = useCallback(
    (ids: readonly string[]) => applyProjectOrderRef.current(ids),
    []
  )
  // ⚠️ numberHint 闭包着 kbNow(键位可以在设置里改)——不能用空依赖的 useCallback 直接固定
  // 住,否则改绑之后这颗提示会停在挂载那一刻的旧键位上。还是走 ref 那一套。
  const numberHintRef = useRef(numberHint)
  numberHintRef.current = numberHint
  const numberHintForProjectSelect = useCallback(
    (i: number) => numberHintRef.current(i, 'select-project'),
    []
  )
  // RemotePill 的落点只调用两个 setState setter——那两个本身就是稳定引用,不需要额外的 ref。
  const remotePillOpenStable = useCallback(() => {
    setSettingsJump({ cat: 'remote', anchor: 'remote-devices' })
    setSettingsOpen(true)
  }, [])
  // UsagePill 的落点要读「此刻的账号是不是网关」——这一项会变,所以还是走 ref。
  const resolvedMainAccountRef = useRef(resolvedMainAccount)
  resolvedMainAccountRef.current = resolvedMainAccount
  const usagePillFullReportStable = useCallback(() => {
    if (resolvedMainAccountRef.current?.kind === 'gateway') setSettingsJump({ cat: 'model', anchor: 'source' })
    else setSettingsJump({ cat: 'usage' })
    setSettingsOpen(true)
  }, [])
  // 正文里那些可点的文件名要能落到编辑器。MD_COMPONENTS 是模块级常量(每次渲染新建对象
  // 会让时间线的 memo 全废),够不着这里的闭包 —— 所以反过来把动作注册进去。
  // ⚠️ 走的是 openFileMentionAt 而**不是** openInEditor:正文里的名字常常是裸的,得先
  //    查一次它到底是哪个文件(见那个函数的注释)。工具卡那条仍走 onOpenFileStable ——
  //    它的路径是 main 报上来的真路径,不必多花一次 IPC。
  const openMentionRef = useRef(openFileMentionAt)
  openMentionRef.current = openFileMentionAt
  const openDirMentionRef = useRef(openDirMentionAt)
  openDirMentionRef.current = openDirMentionAt
  useEffect(() => {
    setFileMentionOpener(
      (path, line, endLine, lines, dir) => void openMentionRef.current(path, line, endLine, lines, dir)
    )
    setDirMentionOpener((rel) => void openDirMentionRef.current(rel))
    return () => {
      setFileMentionOpener(null)
      setDirMentionOpener(null)
    }
  }, [])
  // 同一个注册点的第二样东西:正文里那些名字**拖**出去时要拼的项目根(见 file-mentions 那段
  // 注释)。跟着活跃标签走 —— 拖拽只可能发生在你正看着的那条会话上。
  const activeProjectDir = projectList.projects.find((p) => p.id === activeTab?.projectId)?.dir ?? ''
  useEffect(() => {
    setFileMentionRoot(activeProjectDir)
  }, [activeProjectDir])

  return (
    <IconThemeContext.Provider value={iconThemeValue}>
    {/* `data-entering` = 此刻**刚被展开**的那几块面板(空格分隔,CSS 那边用 `~=` 挑)。
        为什么是根节点上一个属性、而不是给四块各传一个 `entering` prop:工具条与历史栏是
        独立组件(ProjectToolbar / HistorySidebar),为一段入场给它们各开一个 prop,等于让
        两个跟动画无关的组件签名里多一个只有 CSS 读的布尔。放这儿的话规则和别的转场一起
        写在 styles.css「视图切换」那一段里,四块面板一处看全。
        ⚠️ 里面的值只来自 `usePanels` —— 那条**首帧不算**的判断是它唯一的来源,见那边注释。 */}
    <div className="app" data-entering={enteringPanels || undefined}>
      <header className="titlebar">
        <div className="titlebar__left">
          <button
            className="brand"
            type="button"
            onClick={openHomepage}
            title={homepage.trim() ? `打开个人主页:${homepage.trim()}` : '设置个人主页'}
          >
            {/* 32(原 44)—— 顶栏收紧。这个数和 styles.css 的 `.brand__mark { margin-top }`、
                `.brand__lockup` 的高、以及 main/index.ts 的 trafficLightPosition 是**一组**,
                见 styles.css 里 .brand__vine 那段算式。写显式值而不是吃默认值,免得改的人看不见。 */}
            <SelenaMark size={32} />
            {/* 字标、题注都从注册表拿(`brandOf(skinId)`),这里不认识任何一套皮。各套皮的文案
                为什么是现在这样,写在那套皮自己的 CSS / 插件 README 里。 */}
            <span className="brand__lockup">
              <span className="brand__wm">
                {/* 文本从注册表拿(`brandOf(skinId).wordmark` / `.tagline`);字标后面那个小图形是
                    `BrandCoin` 空槽位(`data-slot="brand-coin"`),核心里默认藏着,外观插件要用自己亮出来。
                    ⚠️ 插件里亮它的规则必须带 `:root[data-skin='<id>']` 前缀 —— 槽位无条件进 DOM,
                       漏了前缀就会在别的皮下露出来(点阵皮迁出之前踩过一次)。 */}
                <span className="brand__name">
                  {brand.wordmark}
                  <BrandCoin />
                </span>
              </span>
              <BrandVine />
              <span className="brand__sub">{taglineNodes(brand.tagline)}</span>
            </span>
          </button>
          {taskRunning && (
            <div className="tasks__pill" title="正在计时">
              <button className="tasks__pill-main" type="button" onClick={openRunningTask} title="查看正在计时的待办">
                {/* 秒表而不是时钟:这枚药丸说的是"这会儿在跑表",而时钟在本应用另有两处用途
                    (会话标签的时间、检查点)—— 同一个形状表两件事就会撞脸。同一个语义在秘书面板
                    的「今天」行、待办清单的累计耗时上也用同一枚,见 IconStopwatchGlyph 的注释。 */}
                <IconStopwatchGlyph size={16} />
                <span className="tasks__pill-name">{taskRunning.task.title}</span>
                <span className="tasks__pill-time">
                  <TaskClockText start={taskRunning.entry.start} />
                </span>
              </button>
              <button
                className="tasks__pill-stop"
                type="button"
                aria-label="停止计时"
                title="停止计时"
                onClick={() => void window.api.tasks.clockOut(taskRunning.task.id)}
              >
                ■
              </button>
            </div>
          )}
        </div>
        <ProjectTabs
          list={projectList}
          openIds={openProjectIds}
          signals={projectSignals}
          onGoProject={onGoProjectStable}
          onOpenProject={onOpenProjectStable}
          onCreate={onCreateProjectStable}
          onOpenFolder={onOpenProjectFolderStable}
          alwaysNumbers={showTabNumbers}
          numberHint={numberHintForProjectSelect}
          onClose={onCloseProjectStable}
          closeId={closeArmId}
          onArmClose={onArmCloseStable}
          onRemove={onRemoveProjectStable}
          onReorder={onReorderProjectsStable}
        />
        <div className="titlebar__right">
          {/* 远程开着时电脑上必须看得见 —— 关着就整颗不渲染(见 RemotePill)。 */}
          {/* 「设置…」直接落到 设置 → 手机 → 已配对的手机 —— 从这颗药丸出发的人要找的
              就是那一节(改名、吊销、看是谁连着),不该再让他在十几页里翻。 */}
          <RemotePill onOpen={remotePillOpenStable} />
          {/* 「完整报告 →」落到 设置 → 用量:小面板放不下的排行/分位/口径说明都在那儿。
              网关账号没有这份报告(那是订阅 SDK /usage 的数据),点开落到 设置 → 模型 → 引擎和账号
              那张账号卡——真正的花费数字(spent/limit)住在那儿,§见 UsagePill 里网关分支的注释。 */}
          {/* 外面这层 .usage-grp 只管排版:用量 pill 和重置券礼盒两颗等高、6px 间距读成一组。
              礼盒的浮层是**它自己的**、和用量互不连带(用户 2026-11-27),见 reset-gift.tsx。 */}
          <div className="usage-grp">
            {/* 跟着当前项目走:项目用哪个引擎,这里就是那个引擎的账号还剩多少。面板只有一个组件,数据源按引擎换 ——
                Claude Code 的额度问会话(caps.usage),引擎自己报额度的(caps.engineUsage,Codex)按项目问它。
                怎么选的见 usageFrom。 */}
            {usageFrom !== 'none' && (
              <UsagePill
                key={activeRuntime}
                engine={activeEngineLabel}
                source={activeUsageSource}
                usage={usageFrom === 'claude' ? usage : engineUsage.usage}
                weekTrend={usageFrom === 'claude' ? weekTrend : engineUsage.weekTrend}
                pinnedModelIds={usageFrom === 'claude' ? pinnedModelIds : 'all'}
                account={usageAccount}
                {...(usageFrom === 'engine' ? { dailyProjectId: pid } : {})}
                onFullReport={usagePillFullReportStable}
              />
            )}
            {/* 重置券同样跟着项目的引擎走:各清各的额度,张数和「看过没有」按账号分开记。 */}
            {usageFrom === 'claude' && <ResetGift />}
            {usageFrom === 'engine' && engineUsage.account && (
              <EngineResetGift key={engineUsage.account} account={engineUsage.account} vouchers={engineUsage.vouchers} engine={activeEngineLabel} />
            )}
          </div>
          {/* ── 布局:一颗按钮管四块面板(2026-11-04)──────────────────────────────
              原来这里是「三颗预设(专注/开发/全开,带字)+ 四颗面板开关」七枚并排、约 300px,
              外面还套着一层 `.titlebar__grp` 画分组竖线。用户嫌占地,合成了这一颗:
                · 按钮上的图标 = **此刻**四块面板的开合(IconLayout 现算,「自定」也画得准);
                · 点开的浮层里上面三条预设、下面四块面板的开关。
              两组本来就是同一份状态的两种出口 —— 选了「全开」后面四颗必然全亮,摆在一起是重复。

              ⚠️ 取消了 2026-10-21 那条"标题栏够宽就把三条预设摊开"(用户 2026-11-04 明确撤回),
                 连带删掉 `@container titlebar` 的摊开/收回两套标记。
              ⚠️ 四颗开关仍然**一个不删**(用户 2026-08-17 的原话:"把终端收掉、别的不动"这种
                 一次性动作没有预设,也不该有)—— 只是从标题栏挪进了浮层,鼠标要多点一下;
                 键盘那条(⌘⌥T / B / L / R 与 ⌥M w t/b/l/r)不受影响。
              ⚠️ `.titlebar__grp` 那层和它的分组竖线一并撤了:组里只剩一颗,一根线框一颗按钮
                 没有"组"可言,它和铃铛/秘书/齿轮一样回到 `.titlebar__icon-btn` 的普通节奏。 */}
          {/* 位置:通知铃铛**左边**(用户 2026-11-05 指定;11-04 合成时排在秘书和齿轮之间)。右簇
              因此读作「布局 | 通知 · 秘书 · 齿轮」—— 前一个管"屏幕怎么摆",后面是消息和设置。
              间距:右边接铃铛走 styles.css 的 `.layoutpick + .titlebar__icon-btn`(−6px,和图标键
              4px 净距同节奏);左边贴的是用量药丸不是图标键,吃默认 gap。 */}
          <LayoutPicker
            panelsOpen={panels.open}
            onApply={panels.apply}
            onToggle={panels.toggle}
            hintFor={layoutHint}
          />
          {/* 待办入口(2026-11-11 比稿选的 B:图标 + 琥珀点)。点一下开、再点一下关 —— 和铃铛同一手感;
              Esc 那条出口照旧(tasksFl)。点 = 最近三天还有没对上的时间(只读本地,见
              activity-pending.ts),不是数字角标:那两颗数字角标(通知/秘书)说的是"有事等你处理",
              这个只是"账还没对完",分量轻一档,所以用不带数的点、颜色走 --warn。 */}
          <button
            className={`titlebar__icon-btn titlebar__tasks${tasksOpen && !tasksCaptureOnly ? ' is-active' : ''}`}
            type="button"
            // 只露录入框时点它 = 把待办整层摊开(录入框留着),不是关 —— 这时候人眼里待办是"没开"的。
            onClick={() => (tasksOpen && !tasksCaptureOnly ? setTasksOpen(false) : openTasks())}
            title={pendingTitle(reconcilePending, Date.now())}
            aria-label={hasWorkPending(reconcilePending) ? '待办(有没对上的时间)' : '待办'}
            aria-pressed={tasksOpen && !tasksCaptureOnly}
          >
            <IconTasks />
            {hasWorkPending(reconcilePending) && <span className="titlebar__warn-dot" aria-hidden="true" />}
          </button>
          <button
            className={`titlebar__icon-btn titlebar__butler${notifOpen ? ' is-active' : ''}`}
            type="button"
            onClick={() => setNotifOpen((v) => !v)}
            title="通知"
            aria-label="通知"
            aria-haspopup="dialog"
            aria-expanded={notifOpen}
          >
            <IconBell />
            {/* 角标只数"还要你处理的"(badgeCount,和 dock 同一套规则)—— 以前这里数的是所有
                未读,于是每结束一轮对话就 +1,常年挂着两位数,真出事那一条反而看不见。
                算一次存下来:下面这两处以前各调一遍 badgeCount(notices),同一次渲染里
                白算了一遍。 */}
            {unreadBadge > 0 && (
              <span className="titlebar__badge-dot" aria-label="有需要处理的通知">
                {Math.min(99, unreadBadge)}
              </span>
            )}
          </button>
          <button
            className={`titlebar__icon-btn titlebar__butler-btn${butlerOpen ? ' is-active' : ''}${butlerBusy ? ' is-working' : ''}`}
            type="button"
            onClick={toggleButler}
            title={`${butlerProfile.name}(AI 助理)${butlerBusy ? ' · 正在办事' : ''} (${boundKeyLabel(kbNow['toggle-butler'], isMac)})`}
            aria-label="助理"
            aria-expanded={butlerOpen}
          >
            {/* class 是给 CSS 一个抓手:幽灵化以后 hover / 开合 / 办事的反馈全落在**这张脸**上,
                而不是外面那个盒子(见 styles.css 的 .titlebar__butler-face)。 */}
            {/* site="launcher":点阵皮下这颗保持**球形图标**,不跟面板里换成角色头像 ——
                18px 上角色头像只剩一个色团(实测,见 butler-avatar.tsx 的 AvatarSite),
                球形图标三个大色块反而读得出来(用户 2026-09-09 定:外面的按钮保持原来那颗球)。 */}
            <Avatar avatar={butlerProfile.avatar} size={18} className="titlebar__butler-face" site="launcher" />
            {/* 「需要你关注」优先于待裁决计数,并换成告警色 —— 关掉自动弹出(或静音中)时,
                这颗角标就是她唯一的出口,不能被"待裁决有 3 条候选"这种慢消息压住。 */}
            {attentionCount > 0 ? (
              <span className="titlebar__badge-dot titlebar__badge-dot--attention" aria-label="需要你关注">
                {Math.min(99, attentionCount)}
              </span>
            ) : (
              proposalCount > 0 && (
                <span className="titlebar__badge-dot" aria-label="待裁决待处理">
                  {Math.min(99, proposalCount)}
                </span>
              )
            )}
          </button>
          <button className="titlebar__icon-btn" type="button" onClick={() => setSettingsOpen(true)} title={`设置 (${boundKeyLabel(kbNow['open-settings'], isMac)})`} aria-label="设置">
            <IconGear />
          </button>
        </div>
      </header>

      {/* ── workarea:项目工具条 + 主区的共同容器 ───────────────────────────────
          2026-10-18 新增,专门给草稿纸(`.scratch`)当定位基准:草稿纸要铺满到和项目
          工具条顶边平齐(盖住工具条,不是从它底下开始),但工具条是 `.panes` 的**兄弟**
          节点(都是 `.app` 的直接子节点),草稿纸挂在 `.panes` 里够不着它。这层
          `position:relative` 把两者包在一起,草稿纸挪出来当这层的直接子节点、
          `position:absolute;inset:0`,于是顶边自动对齐到工具条顶边(工具条收起
          时就是 `.panes` 顶边,和改之前一样)。tasks-stage/magit-overlay 不受影响——
          它们还在 `.panes` 里面,按原来的规矩只盖主区、盖不到工具条和标题栏。 */}
      <div className="workarea">
      {toolbarOpen && (
        <ErrorBoundary area="项目工具条">
          <ProjectToolbar
            projectId={pid}
            projectName={projectList.projects.find((p) => p.id === pid)?.name ?? ''}
            projectDir={projectList.projects.find((p) => p.id === pid)?.dir ?? ''}
            isGeneral={isGeneral}
            harnessId={harnessIdForProject(pid, projectList.projects)}
            caps={activeCaps}
            onProjects={setProjectList}
            onNotice={pushNotice}
            running={runningHere}
            outcomes={runOutcomes}
            note={toolbarNote}
            noteHint={hostConsent ? '点一下 = 在这台 Mac 上跑' : '点一下消掉'}
            onDismissNote={() => {
              // 这句话平时是「点一下消掉」;等着人点头的时候它**就是那颗确认按钮** ——
              // 不另起一块弹层:一个问题一次点击,而弹层会把这条 28px 的工具条变成一次打断。
              // 切了项目就作废(那是另一个项目的命令了),照 project-toolbar 里 confirmId 的先例。
              const pending = hostConsent
              setToolbarNote('')
              setHostConsent(null)
              if (pending && pending.projectId === pid) void startProjectCommand(pending.cmd, true)
            }}
            onOpenGit={() => openGitFor(pid)}
            onOpenDiag={() => openDiagnosticsFor(pid)}
            onRun={(c) => void startProjectCommand(c)}
            onStop={stopProjectCommand}
            commands={projectCommands}
          />
        </ErrorBoundary>
      )}

      <main className="panes" ref={panesRef}>
        {/* 最左:会话历史侧栏(可折叠) */}
        {historyOpen && (
          <HistorySidebar
            sessions={sessionsForSidebar}
            sessionsError={sessionsError}
            sessionsPartial={sessionsPartial}
            activeSessionId={activeTab?.sessionId ?? null}
            jump={historyJump}
            width={historyWidth}
            allTags={allTags}
            tagFilter={tagFilter}
            onTagFilter={setTagFilter}
            presetTags={presetTags}
            onRetag={retagSession}
            onOpen={onOpenHistoryStable}
            onNew={onNewTabStable}
            onRename={renameSession}
            onDelete={onDeleteHistoryStable}
            onSashDown={onHistorySashDown}
            historyDone={historyDone}
            onLoadMore={loadMore}
            onClose={closeHistory}
          />
        )}
        {/* 中:对话(多标签) */}
        <section
          className="pane pane--chat"
          aria-label="对话"
          ref={chatPaneRef}
          style={previewOpen && activeTab ? { flex: `${chatFrac} 1 0` } : undefined}
        >
          <ChatTabbar
            tabs={visibleTabs}
            activeId={activeId}
            // 点标签 = 你要去那条会话里干活,把光标一并带过去。标签是个没有 tabIndex 的
            // div,点它焦点当场掉 body,所以渲染期那道判断看不见 —— 只能在这儿直接置位。
            onSelect={(id) => {
              carryFocusRef.current = true
              setActiveId(id)
            }}
            onClose={closeTab}
            onNew={newTab}
            onReorder={(ids) => reorderTabsForProject(pid, ids)}
            newTabHint={`新对话 (${boundKeyLabel(kbNow['new-tab'], isMac)})`}
            alwaysNumbers={showTabNumbers}
            numberHint={(i) => numberHint(i, 'select-tab')}
          />

          {/* 刚关掉一条还在办事的对话 —— 那一刀欠着,这几秒里可以点回来(close-grace.ts)。
              贴着刚才那枚标签的位置,不钉在角落。切到别的项目就不画了:那一刀照落,只是这条
              提示跟着那个项目走(判据 `closeUndo.pid === pid`)。
              键帽写在浮条上是**刻意**的:⌘⇧T 这一记本来就存在,但没人知道它在 —— 而人正好
              在"刚关错一条"的这几秒里最需要学会它。 */}
          {closeUndo && closeUndo.pid === pid && (
            // key 按 tabId:连关两条时换成一个新实例,淡出/细条/秒数都从新那条重新起算 ——
            // 复用同一个 div 的话 CSS 动画不会重启,第二条会顶着第一条的时间轴提前淡出。
            <CloseGraceToast
              key={closeUndo.tabId}
              undo={closeUndo}
              kbd={boundKeyLabel(kbNow['reopen-tab'], isMac)}
              onUndo={() => reopenClosedTab(closeUndo.tabId)}
            />
          )}

          {authOk === false && needsLocalClaudeLogin && (
            <div className="heal">
              <span className="heal__icon" aria-hidden="true"><IconKeyGlyph size={16} /></span>
              <span className="heal__text">
                Claude 账号没连上(还没登录,或者登录过期了)。点「去登录」看怎么连上。
              </span>
              <span className="heal__spacer" />
              <button className="heal__btn" type="button" onClick={() => setLoginOpen(true)}>
                去登录
              </button>
              <button className="heal__btn heal__btn--ghost" type="button" onClick={() => setAuthOk(true)}>
                忽略
              </button>
            </div>
          )}
          {/* 那台执行节点里的登录挂了。**刻意没有「去登录」这颗按钮** —— 登录框登的是这台 mac 的
              Claude 账号,远程节点和别的引擎(Codex …)都用不上(见 openLoginForAuth)。 */}
          {(() => {
            // 只看**当前标签的项目**绑的那台(规则 ①):本机项目里不挂别台节点的横幅。
            const vmAuthEngine = activeTab
              ? visibleVmAuthEngine(vmAuth, harnessIdForProject(activeTab.projectId, projectList.projects))
              : null
            if (!vmAuthEngine) return null
            const failed = harnesses.find((h) => h.id === vmAuthEngine)
            const failedName = failed?.name ?? vmAuthEngine
            const otherEngine = failed && failed.runtime !== 'claude-code' ? engineLabel(failed.runtime) : null
            // 网关账号 = 用的是设置里填的 key;其余 = 引擎自己的登录,在「节点」页登。
            const keyAccount = otherEngine && resolvedMainAccount?.kind === 'gateway' ? resolvedMainAccount : null
            return (
              <div className="heal">
                <span className="heal__icon" aria-hidden="true"><IconKeyGlyph size={16} /></span>
                <span className="heal__text">
                  {otherEngine
                    ? keyAccount
                      ? `${otherEngine} 用的账号「${keyAccount.name}」没通过认证。去「模型」页检查它的 API key。`
                      : `${otherEngine} 没登录,或者登录过期了。去「节点」页点开「${failedName}」重新登录。`
                    : `「${failedName}」那台执行节点里的 Claude 没登录(或登录过期了)。凭据在那台机器上,这里登不了 —— 去「节点」页点开它,「打开向导」跑第 ④ 步「VM 里登录 Claude」。`}
                </span>
                <span className="heal__spacer" />
                {/* 「去节点页」不再顺手清掉横幅:它要等那台节点真跑通一轮才收(规则 ③)——
                    去了没登成,回来横幅还在,才是那条回来的路。 */}
                <button
                  className="heal__btn"
                  type="button"
                  onClick={() => {
                    setSettingsJump(keyAccount ? { cat: 'model', anchor: 'source' } : { cat: 'harness', anchor: 'harness-list' })
                    setSettingsOpen(true)
                  }}
                >
                  {keyAccount ? '去「模型」页' : '去「节点」页'}
                </button>
                <button
                  className="heal__btn heal__btn--ghost"
                  type="button"
                  onClick={() => dispatchVmAuth({ t: 'dismiss', harnessId: vmAuthEngine })}
                >
                  忽略
                </button>
              </div>
            )
          })()}
          {(() => {
            // Self-heal banner (§7.4): if any of the active conversation's preview views
            // has a runtime error, offer to hand it to the AI. The banner itself only says
            // "预览报错了"; the full error text goes to the agent on 「让 AI 修」.
            const site = activeTab?.rightTabs.find((rt) => rt.kind === 'site' && previewErrors[rt.id])
            const err = site ? previewErrors[site.id] : null
            if (!err) return null
            // ⑥a: after repeated failed AI-fix attempts on the SAME error, stop pushing
            // 「让 AI 修」(the agent clearly can't fix it) and hand back to the human.
            const rec = fixAttemptsRef.current[err.viewId]
            const exhausted = !!rec && rec.sig === previewErrSig(err) && rec.count >= MAX_FIX_ATTEMPTS
            if (exhausted) {
              return (
                <div className="heal">
                  <span className="heal__icon heal__icon--warn" aria-hidden="true"><IconWarnGlyph size={16} /></span>
                  <span className="heal__text">试了几次还是没修好。可以换个说法自己描述一下,或者先跳过。</span>
                  <span className="heal__spacer" />
                  <button className="heal__btn heal__btn--ghost" type="button" onClick={() => clearPreviewError(err.viewId)}>
                    跳过
                  </button>
                  <button
                    className="heal__btn"
                    type="button"
                    onClick={() => {
                      clearPreviewError(err.viewId)
                      requestAnimationFrame(() => inputRef.current?.focus())
                    }}
                  >
                    自己描述
                  </button>
                </div>
              )
            }
            return (
              <div className="heal">
                <span className="heal__icon heal__icon--warn" aria-hidden="true"><IconWarnGlyph size={16} /></span>
                <span className="heal__text">预览里的页面报错了。</span>
                <span className="heal__spacer" />
                <button className="heal__btn heal__btn--ghost" type="button" onClick={() => clearPreviewError(err.viewId)}>
                  忽略
                </button>
                <button className="heal__btn" type="button" onClick={() => fixPreviewError(err)}>
                  让 AI 修
                </button>
              </div>
            )
          })()}

          {/* ⌘F 的查找栏(对话记录这一侧)。
              ⚠️ **静态一行,不是浮层** —— 它就摆在 `.chat__bodywrap` 上面,把正文挤矮一点。
                 做成右上角的浮层会和 `.turnhud` 打架:那条横条 absolute 在 bodywrap 上、
                 top:8 / left:16 / width:max-content(上限 960px),会话区一宽它就顶到右边来,
                 而两者重叠是"看得见但点不着"的那类 bug(同 设计文档 里那两条)。
              ⚠️ `key={activeId}`:换对话就重挂 —— 查询串和命中序号都是**这条对话**的。
                 (换对话其实已经由那个 effect 把 find 收成 null 了,这一条是第二道:
                  它让"重挂"这件事不依赖那个 effect 的执行时机。) */}
          {find === 'chat' && (
            <FindBar
              key={activeId}
              scope="chat"
              driver={findDriver}
              tally={null}
              focusNonce={findNonce}
              onClose={() => {
                setFind(null)
                setFindTally(null)
                // 焦点交还输入框:Esc 之后手该能接着打字,而不是掉在 body 上。
                inputRef.current?.focus()
              }}
            />
          )}
          {/* `chatZoom.wrapRef`:这层不滚动的壳同时是对话缩放的裁剪层 + 横向平移的落点 +
              命中判定的矩形(见 chat-zoom.ts 的 wrapRef)。 */}
          <div className="chat__bodywrap" ref={chatZoom.wrapRef}>
          {/* diff 评论「当场发出」的出口(Edit 卡 / 这一轮的改动弹窗都在这层里面)。 */}
          <ReviewSendCtx.Provider value={sendReviewStable}>
          {/* 会话导航条:⌖ 定位 · 提问摘要 · ↩ 回退/分叉 · 进度环。绝对定位在这层不滚动的
              壳上,所以它钉在会话区顶边、不随正文走(同 .jumplatest);z-index 仍在工具详情
              弹窗之下,弹窗照旧盖得住它。
              `key={activeId}`:切标签就重挂 —— 「横条指着第几轮」是**下标**,不重挂的话
              新会话第一帧会拿旧下标去索引新的 sections(内容对不上,而且浮层还开着)。 */}
          {activeTab && (
            <HarnessCapsContext.Provider value={capsForProject(activeTab.projectId, projectList.projects, harnessCaps)}>
              <ReviewKeyCtx.Provider value={activeTab.id}>
              <TurnHud
                key={activeId}
                scrollRef={scrollRef}
                sections={sections}
                onRestore={onRestoreStable}
                onPreview={onPreviewStable}
                onFork={onForkStable}
                onForkRewind={onForkRewindStable}
                onEdit={onEditStable}
                onOpenFile={onOpenFileStable}
                onOpenSessionFiles={onOpenSessionFilesStable}
                onManualJump={onManualJump}
                projectDir={projectDirById.get(activeTab.projectId) ?? ''}
                projectId={activeTab.projectId}
                running={activeTab.running}
              />
              </ReviewKeyCtx.Provider>
            </HarnessCapsContext.Provider>
          )}
          {/* ⓘ 对话的放大**不经这里的 style** —— `transform` 由 chat-zoom.ts 命令式写进这个
              节点(整段理由在那儿:对话流式输出时每秒重渲染几十次,交给 React 会在动画
              中途把 transform 打回旧值)。 */}
          <div className="pane__body chat__body" ref={scrollRef} onScroll={onLogScroll}>
            {/* One timeline per resident tab; only the active one is visible (the rest are
                display:none). Keeping them mounted makes a repeat switch a CSS toggle instead
                of a full remount + markdown re-parse.
                ⚠️ 藏起来的那几份也在同一个滚动容器里,rect 全是 0 —— 导航条**不能**靠"rect
                   是不是 0"去筛,它认 `data-focus-region="chat"`(只挂在活跃那份上)。 */}
            {residentTabs.map((t) => (
              /* 每个对话各一层边界:时间线里渲染一条畸形消息(工具卡/diff/markdown)不该
                 让整个窗口白掉,更不该带走别的对话。「重试」重建这一棵子树。 */
              <ErrorBoundary key={t.id} area="这个对话">
              <HarnessCapsContext.Provider value={capsForTab(t.projectId, liveEngines.get(t.id), projectList.projects, harnesses, harnessCaps)}>
              {/* 时间线里 Edit 卡上留的评论落进这条会话的篮子(值是字符串,身份天然稳定)。 */}
              <ReviewKeyCtx.Provider value={t.id}>
              <ChatTimeline
                key={t.id}
                tab={t}
                active={t.id === activeTab?.id}
                // 「内容还在落位,淡入先别开演」。只有活跃那份用得上 —— 藏着的那几份恒假,
                // 值不变就不会让它们跟着重渲染。
                settling={t.id === activeTab?.id && restoreHold}
                sections={t.id === activeTab?.id ? sections : undefined}
                scrollRef={scrollRef}
                leftAt={scrollMemoRef}
                onWindow={onChatWindow}
                onRestore={onRestoreStable}
                onPreview={onPreviewStable}
                onFork={onForkStable}
                onForkRewind={onForkRewindStable}
                onImageClick={setLightbox}
                onOpenFile={onOpenFileStable}
                onOpenDetail={onOpenDetailStable}
                onOpenPlan={t.plan ? onOpenPlanStable : undefined}
                // 「看产物」。**这里不判这个项目有没有镜像** —— 那一判在卡上(按外面这层
                // Provider 送下去的 `caps.hostExec`),所以每条对话各按自己绑的那台引擎算,
                // 而不是跟着"当前活跃的那个项目"走。
                onOpenVerify={onOpenVerifyStable}
                swoopSink={swoopSink}
                rowSink={rowSink}
                onManualJump={onManualJump}
                onLatest={onLatestStable}
                perms={t.perms}
                onAnswerPerm={onAnswerPermStable}
                asks={t.asks}
                onAnswerAsk={onAnswerAskStable}
                onEdit={onEditStable}
                editingId={editing?.tabId === t.id ? editing.itemId : null}
                projectDir={projectDirById.get(t.projectId) ?? ''}
              />
              </ReviewKeyCtx.Provider>
              </HarnessCapsContext.Provider>
              </ErrorBoundary>
            ))}
            {empty ? (
              <EmptyState
                general={isGeneral}
                skinId={skinId}
                meta={chipsMeta}
                chips={isGeneral ? GENERAL_EXAMPLES : dailyChips}
                busy={chipsBusy}
                hint={chipsHint}
                onPick={(ex) => {
                  const ta = inputRef.current
                  if (!ta) return setInput(ex)
                  ta.focus()
                  replaceIn(ta, 0, ta.value.length, ex) // 顶掉的是打了一半的草稿,得撤得回来
                }}
                onRefresh={refreshChips}
              >
                <RecommendationsPanel />
              </EmptyState>
            ) : null}
            {/* ⚠️ 这儿原来挂着一个空 div 哨兵(`logEndRef`),三处「去最新」拿它
                `scrollIntoView({block:'end'})`。删了 —— 它比 `scrollTop = scrollHeight`
                每次少滚 15px(`.chat__body` 的 padding-bottom 露不出来),末尾那张卡的下边框
                贴死在可视下沿上。整段账记在 `toBottom()` 的头注里。 */}
          </div>
          {/* 本对话文件:「回到最新」**正上方**那一格,常驻(这条会话碰过文件才画)。
              点开是**贴着钮的浮层**,不是 ⌥M f r 的 helm —— 鼠标、键盘各一套语言(见 SessionFilesButton)。
              ⚠️ 位置固定,不随「回到最新」的显隐上下挪:挪的话,翻历史时习惯性去点角落那一格,
                 点到的就是「回到最新」,正在读的位置没了。
              ⚠️ 不挂数字:正下方「回到最新」的红角标是"未读"的意思,两颗叠着各挂一个数会被读成
                 同一类东西。分项写在 title 里。 */}
          {!empty && activeTouchedN > 0 && (
            <SessionFilesButton
              files={activeTouched}
              projectDir={projectDirById.get(activeTab.projectId) ?? ''}
              projectId={activeTab.projectId || pid}
              title={`本对话文件 · 新建 ${activeTouched.created.length} · 改过 ${activeTouched.edited.length} · 读过 ${activeTouched.read.length}${
                layoutHint('session-files') ? `(键盘:${layoutHint('session-files')})` : ''
              }`}
              onOpenFile={onOpenFileStable}
              openRef={sessionFilesPopRef}
            />
          )}
          {/* 回到最新:会话区右下角的悬浮圆钮。往上翻历史时淡入,点一下跳回底部并恢复吸底。
              一直挂着(不按需 mount)才有淡入淡出;藏起来时 CSS 关掉命中,并对键盘/读屏隐身。
              角标 = 离开底部后 AI 又说的段数;她正在干活但还没说话时,角标退化成一颗呼吸点。 */}
          {!empty && (
            <button
              className={`jumplatest${awayFromBottom ? ' is-shown' : ''}`}
              type="button"
              title="回到最新"
              aria-label={unread > 0 ? `回到最新(${unread} 条新消息)` : '回到最新'}
              aria-hidden={!awayFromBottom}
              tabIndex={awayFromBottom ? 0 : -1}
              onClick={jumpToLatest}
            >
              <JumpDownIcon />
              {unread > 0 ? (
                <span className="jumplatest__badge">{unread > 99 ? '99+' : unread}</span>
              ) : (
                activeTab?.running && <span className="jumplatest__pulse" />
              )}
            </button>
          )}
          {/* 工具详情弹窗:限定在对话正文区域内(用户画的绿框),当作聊天窗口的子面板 —
              position:absolute 相对 .chat__bodywrap,不再覆盖整窗、也不遮右侧预览。 */}
          {toolDetailData && <ToolDetailModal detail={toolDetailData} onClose={() => setToolDetailTarget(null)} />}
          </ReviewSendCtx.Provider>
          </div>

          {/* 输入区 —— **每个会话一份**,不活跃的 display:none 藏着(和上面的时间线同一套办法)。
              正文/图片/附件/@ 引用都住在 <Composer> 自己的 state 里:敲键不再重渲染 App(实测
              dev 每键 17.4ms → 接近 0),草稿和附件也不再跟着你从一条会话串到另一条。

              residentTabs 为空只发生在切项目的那一瞬(见上面 keep-mount 那段) —— 这时退回
              activeTab 渲一份,免得输入区在那一帧里整个消失。 */}
          {(residentTabs.length > 0 ? residentTabs : activeTab ? [activeTab] : []).map((t) => (
            <Composer
              key={t.id}
              tab={t}
              // 拖进来的文件要判"在不在这个项目里"(在里面就按相对路径引用,让 AI 自己 Read)。
              // 和 sendTurn 里那句同一个回退顺序:标签自己的项目 → 进程级当前项目。
              projectId={t.projectId || projectList.currentProjectId || ''}
              // 传给 AccountChip 当 useResolvedMainAccount 的 refreshKey——项目层账号一改绑,
              // 这份 state 换新对象,chip 立刻跟着重新解析(2026-08-31,和上面 models 那处
              // 同一个 bug 类别,见 models 派生值那段注释)。
              accountRefreshKey={projectList}
              active={t.id === activeTab?.id}
              models={models}
              modelNote={modelNote}
              modelDefaultId={modelDefaultId}
              nextEngine={nextEngineOf(t).state}
              kbNow={kbNow}
              isMac={isMac}
              planWaiting={t.id === activeTab?.id && planWaiting}
              permWaiting={t.id === activeTab?.id && permWaiting}
              askWaiting={t.id === activeTab?.id && askWaiting}
              pendingKey={layoutHint('focus-pending')}
              // C1:改写态只可能落在一条会话上,别的那几份传 null(身份稳定,memo 才拦得住)。
              editingUuid={editing?.tabId === t.id ? editing.uuid : null}
              // 语音那套只给活跃的那份。非活跃传 null 而不是照传 —— voice.button / voice.banner
              // 每次渲染都是新的 ReactNode,照传的话 5 份藏着的输入区会跟着 App 每次渲染一起重渲染,
              // memo 就白加了。
              voiceButton={t.id === activeTab?.id ? voice.button : null}
              voiceBanner={t.id === activeTab?.id ? voice.banner : null}
              api={composerApi}
              inputRef={inputRef}
              setValueSink={setValueSink}
              attachSink={attachSink}
              swoopSink={swoopSink}
              mentionOpenRef={mentionOpenRef}
              carryFocusRef={carryFocusRef}
              draftsRef={draftsRef}
              // `@` 补全的排序加权 —— **这条会话自己的项目**那一份(同上面 projectId 的
              // 回退顺序)。引用稳定,不然 memo 白加(见 recentPaths 那个 useMemo)。
              recentPaths={recentPaths.get(t.projectId || projectList.currentProjectId || '')}
              // `/` 菜单的排序加权 + 它的写入口。**全局一份,不按项目分格**(命令是操作
              // 习惯,不是项目数据 —— 同 recentCommands,和上面 recentPaths 那条相反)。
              recentSlash={recentSlash}
              hotSlash={hotSlash}
              onSlashUsed={noteSlashUse}
              suggestPause={suggestPause}
              // `/` 冷启动时按引擎取缓存(harness-commands.json 是按引擎分格的)——
              // 远端那台执行节点的命令表和本机的不是一回事。
              harnessId={harnessIdForProject(t.projectId || projectList.currentProjectId || '', projectList.projects)}
              // 引擎的模式表和控制能力(R2 / G)。两个都是引用稳定的(描述表常量 / caps 表里的对象,或记住的合并结果),
              // 不会击穿 Composer 的 memo。和上面 harnessId 同一个项目回退顺序。
              modes={ENGINES[nextEngineOf(t).runtime].modes}
              engineCaps={capsForTab(t.projectId || projectList.currentProjectId || '', liveEngines.get(t.id), projectList.projects, harnesses, harnessCaps)}
            />
          ))}
        </section>

        {/* 对话与预览之间的可拖动分隔条 —— 拖它左右调整两侧宽度。
            ⚠️ 铺满时**整条不渲染**:那时右侧面板是 absolute、盖在对话区上,这根条子拖了
            也只会改一个看不见的 flex 比例 —— 一条按得动却什么都不发生的控件。 */}
        {previewOpen && activeTab && !previewMax && (
          <div
            className="pane__sash"
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整对话与预览的宽度"
            title="拖动调整宽度"
            onPointerDown={onSplitSashDown}
          />
        )}

        {/* 右侧:面板(可收起)—— Chrome 风多标签:代码 / 预览 / 方案,按会话隔离,可增删 */}
        {previewOpen && activeTab && (
          <section
            /* `is-max` = 铺满整块主区(⌘⌥⇧R / 标签条右端那颗 / 双击标签条空白处)。
               ⚠️ **就地铺满,DOM 一个节点都不搬** —— 几何全在 CSS 里(styles.css 的
               `.pane--preview.is-max`)。搬成 `.panes` 的兄弟(magit / 待办那种独立一层)
               的代价是实的:里头那串 EditorPane 是 **per-project 常驻**的,搬树会把未保存
               的编辑、文件树/git 状态、内置终端全部重挂一遍;而 site 标签是原生
               WebContentsView,搬树期间 previewHostRef 会空一拍,那个 effect 见 ref 为空
               就 `preview.sync(null,…)` 把视图摘下来再装回去 —— 眼睛看得见地闪一下。
               ⓘ 铺满之后原生视图的 bounds 是**白拿**的:那个 effect 的 ResizeObserver 盯着
                 host 本身,宽度一变自己就 sync 了(见 4229 那处)。
               ⚠️ style 里那个 flex 铺满时仍然写着 —— 无害(absolute 之后 flex 不参与布局),
                 而且还原那一帧不用等 React 把 style 补回来。 */
            className={`pane pane--preview${previewMax ? ' is-max' : ''}`}
            /* 焦点落在这块面板里、又没有更具体的一层时,报「在右边」(layer-report.ts)。 */
            data-layer="right"
            /* 点图片、标签条空白处时焦点停在面板上,而不是掉到 body —— 下一记 ⌃X k 才知道关的是这边。
               ⌃X o 走到一张图片、一页网页上时也靠它有个落脚处。 */
            tabIndex={-1}
            aria-label="预览"
            style={{ flex: `${1 - chatFrac} 1 0` }}
          >
            {/* One CONSTANT tab strip, rendered straight from `rightStrip`: a
                PINNED「代码」tab first, then the site/doc tabs + 「+」.
                Switching 预览↔代码 is just clicking tabs — the strip never swaps
                wholesale (which read as "my tabs vanished"). 代码 is a fixed mode
                tab: no ×, not closable. Rendering from the same array the
                select-right-tab shortcut indexes keeps「第 N 个标签」meaning one thing. */}
            {/* 铺满时标签条照常常驻(让高度的是项目工具条,见 previewMaxActive 那条注释)。
                关掉中间一个预览标签时,右边那几个滑过去(约定见 motion.ts 的 `useFlip`)。 */}
            <div
              className={`tabbar${tabDragOver ? ' is-dropping' : ''}`}
              ref={rightStripFlip}
              // 无障碍(U6):同对话那条(chat-views 的 ChatTabbar)—— 只补语义不补 tabIndex,
              // 键盘切换走全局键位 select-right-tab / next-/prev-right-tab。
              role="tablist"
              aria-label="右侧面板标签"
              // 从文件树拖一行文件进来 —— 落进这条标签条就单独摊开一个「file」标签(见
              // openFileAsTab)。只认应用内部那份 MIME(file-drag.ts),不接 OS 拖进来的
              // 文件:那种拖法该走输入框(多模态附件),不是"看一眼源码"。
              //
              // 2026-09-25 第三轮:这条 onDragOver 同时也是标签重排(常驻/会话分隔符)够不着
              // 具体目标时的兜底——两套手势的载荷天生互斥(文件拖的是自定义 MIME,标签拖的是
              // `text/plain` 的 tab id),`hasInternalFileDrag` 为真就走文件分支,否则才轮到
              // 标签重排兜底,不会抢戏(见下面 setRightTabDropTo 那段注释)。
              onDragOver={(e) => {
                if (hasInternalFileDrag(e.dataTransfer)) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'copy'
                  if (!tabDragOver) setTabDragOver(true)
                  return
                }
                if (rightTabDragId == null) return
                // 只在这次 dragover **没被更具体的目标接住**时才轮到这儿:某个真实标签、
                // 「代码」tab、分隔线自己的 -wrap 各自都挂着 dragHandlers,只要指针落在它们
                // 身上,`dragOverTab` 已经在冒泡到这儿之前 `preventDefault` 过了——这儿判
                // `e.target` 有没有落在 `.tab`/`.tabbar__pin-sep-wrap` 里面,不是就说明这
                // 一下落在标签条的空白处(分隔符右边、够不着下一枚会话标签的那段留白,或者
                // 常驻区/会话区当前是空的、连「+」按钮旁边都没有标签):按指针落在分隔线的
                // 哪一侧算 before/after,和悬停分隔线本身是同一套判定(PIN_SEP)。
                if (e.target instanceof Element && e.target.closest('.tab, .tabbar__pin-sep-wrap')) return
                const wrap = e.currentTarget.querySelector('.tabbar__pin-sep-wrap')
                if (!wrap) return
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                const r = wrap.getBoundingClientRect()
                setRightTabDropTo(PIN_SEP, e.clientX > r.left + r.width / 2)
              }}
              onDragLeave={(e) => {
                const to = e.relatedTarget
                if (to instanceof Node && e.currentTarget.contains(to)) return
                setTabDragOver(false)
              }}
              onDrop={(e) => {
                setTabDragOver(false)
                const paths = readFileDrag(e.dataTransfer)
                if (paths.length) {
                  e.preventDefault()
                  paths.forEach((p) => openFileAsTab(p))
                  return
                }
                if (rightTabDragId == null) return
                e.preventDefault()
                commitRightTabDropTo(PIN_SEP)
              }}
              // 双击**标签条的空白处** = 铺满 / 还原(macOS「双击标题栏」、Chrome「双击标签条
              // 空白」都是这个语义)。
              //
              // ⚠️ `e.target === e.currentTarget` 这道判据是**必需**的,不是洁癖:少了它,
              //    双击落在任何一枚标签上都会冒泡上来。而双击标签本身有两个具体的坏结果 ——
              //    ① 双击一枚**当前没被选中**的标签时,第一记单击已经把面板切过去了
              //       (下面每枚标签的 onClick → selectRightTab),人本意只是切标签,
              //       结果面板整个炸开;
              //    ② 标签里还嵌着 `.tab__close`(那个 ×),手抖打偏就是关标签。
              //    所以手势只认空白区,标签自己一概不接。
              onDoubleClick={(e) => {
                if (e.target !== e.currentTarget) return
                togglePreviewMax()
              }}
            >
              {rightStrip.map((entry, i) => {
                // 只有 1-9 按得出来,第 10 枚起提示和编号都没有。
                const hint = numberHint(i, 'select-right-tab')
                const num = <TabNum i={i} fam="right" always={showTabNumbers} />
                const keys = tabKeyShortcut(i, 'right')
                // 常驻区／会话区之间的分隔线——插在第一个 mode==='right' 的标签前面(节点本体
                // 见上面 pinSep 的定义)。
                if (entry.mode === 'code')
                  return (
                    <div
                      key={entry.key}
                      data-flip={entry.key}
                      className={`tab tab--code${codeActive ? ' is-active' : ''}`}
                      role="tab"
                      aria-selected={codeActive}
                      onClick={openEditor}
                      title={`${isGeneral ? '文件' : '代码编辑器'}${hint}`}
                      aria-keyshortcuts={keys}
                      // 它是拖放的**目标**,不是拖放的源(不接 draggable/onDragStart)——「代码」
                      // 永远排第一,自己不能被挪走。
                      // ⚠️ 落点恒 `after=true`,不走 dragHandlers 里那套"按指针过没过中点判
                      // before/after"的通用逻辑:它前面没有位置,`before` 语义上不存在。而
                      // 通用逻辑会在指针落在左半边时判 before,那个落点没有任何合法解释
                      // (2026-09-29 用户报的"月牙亮了但钉不住"就是同族的错判)。
                      // 月牙画在「记忆」右沿,不画在这儿(见 `pinHeadDropHandlers`)。
                      {...pinHeadDropHandlers}
                    >
                      {num}
                      <span className="tab__fav" aria-hidden="true"><IconCodeGlyph /></span>
                      <span className="tab__title">{isGeneral ? '文件' : '代码'}</span>
                    </div>
                  )
                if (entry.mode === 'notes')
                  return (
                    <div
                      key={entry.key}
                      data-flip={entry.key}
                      className={`tab tab--notes${notesActive ? ' is-active' : ''}${notesDropClass}`}
                      role="tab"
                      aria-selected={notesActive}
                      onClick={openNotes}
                      title={`这个项目的记忆(她替这个项目攒的笔记,只读)${hint}`}
                      aria-keyshortcuts={keys}
                      // 同「代码」:是落点,不是拖拽源(它也挪不走)。
                      // ⚠️ 这里**必须**接一套落点处理,不能当它不存在 —— 它正好横在「代码」和
                      //    常驻区中间,不接的话拖着一枚标签经过它时月牙会灭、松手什么也没发生,
                      //    表现成"这一截是个死区"。落点语义借「代码」那一枚(= 排到代码右边,
                      //    也就是常驻区的最前面),因为它自己不在 `pinnedVisibleIds` 里,
                      //    `reorderRightTabs` 根本认不出 `__notes` 这个 id。
                      {...pinHeadDropHandlers}
                    >
                      {num}
                      <span className="tab__fav" aria-hidden="true"><IconMemoryGlyph /></span>
                      <span className="tab__title">记忆</span>
                    </div>
                  )
                const rt = entry.rt
                const pinned = entry.mode === 'pinned'
                // I 组:自动开出来的预览,那一路命令停了就把话说出来。页面留着(还查得到最后
                // 一屏和控制台),但"它不是活的了"必须一眼看得见 —— 否则刷新按钮点下去只会
                // 得到一页无法连接,而没人知道为什么。
                const stopped = rt.kind === 'site' && rt.stopped === true
                // 是不是这一枚正显示在屏幕上:常驻区非空时它说了算(activePinnedFocusId),
                // 否则退回会话自己的 activeRightId——和 activeRight 的推导同一套判据
                // (App.tsx 上面 activeRight 那段注释),避免"标签高亮了但下面内容没换"。
                const isActive =
                  !codeActive && !notesActive && rt.id === (activePinnedFocusId || activeTab.activeRightId)
                return (
                  <Fragment key={entry.key}>
                    {entry.key === firstSessionKey && pinSep}
                    <div
                      data-flip={entry.key}
                      className={`tab${isActive ? ' is-active' : ''}${stopped ? ' is-stopped' : ''}${rightTabDragClass(rt.id)}`}
                      role="tab"
                      aria-selected={isActive}
                      // 显式写名字:按内容算会把里面那颗 × 的「关闭标签」拼进去。
                      aria-label={`${rt.title}${stopped ? '(服务已停)' : ''}`}
                      onClick={() => (pinned ? selectPinnedRightTab(rt.id) : selectRightTab(rt.id))}
                      title={`${rt.title}${stopped ? '(服务已停)' : ''}${hint}`}
                      aria-keyshortcuts={keys}
                      {...rightTabDragHandlers(rt.id)}
                      {...(draggingPanel && !pinned ? { onDragOver: undefined } : {})}
                    >
                      {num}
                      <span className="tab__fav" aria-hidden="true">
                        {tabGlyph(rt)}
                      </span>
                      <span className="tab__title">{rt.title}</span>
                      <button
                        className="tab__close"
                        type="button"
                        aria-label="关闭标签"
                        onClick={(e) => {
                          e.stopPropagation()
                          if (pinned) closePinnedRightTab(rt.id)
                          else closeRightTab(rt.id)
                        }}
                      >
                        ×
                      </button>
                    </div>
                  </Fragment>
                )
              })}
              {/* 会话区当前一个标签都没有(isGeneral 把 site 过滤没了,或者这条会话本来就是空的)——
                  上面的循环里没有任何 mode==='right' 的条目触发分隔线插入,分隔线得在这儿补上,
                  否则"常驻区有标签、会话区是空的"时会看不到分隔线,拖不出"取消常驻"这个落点。 */}
              {sessionVisibleIds.length === 0 && pinSep}
              {/* `activeCaps.preview`:这一位为 false 时这颗不渲染 —— 它建出来的标签必然是一块
                  打不开的空白。代码 tab 和文档 tab 不受影响,它们走 fs RPC。
                  ⓘ 2026-08-27 起远程项目上这一位也是 true(§3.5),今天还会为 false 的只有
                    "节点程序太旧"那一种(harness-degrade.ts)。
                  ⚠️ 远程项目上这颗**照样渲染,但 disabled**:它建出来的会是一块**空**预览,而
                    空预览里唯一的手动入口(填地址)在远程项目上也是收着的 —— 能打开的只有
                    转发口,而转发口是嗅探成功的那一刻才存在的(那时标签早自动开好了),所以按钮
                    点下去干不了什么。但直接不渲染会被读成 bug(同一块面板,标签换了按钮就消失,
                    没有任何解释)—— 灰掉 + title 说明原因,比"悄悄消失"更诚实。 */}
              {!isGeneral && activeCaps.preview && (
                <button
                  className="tab__new"
                  // 跟着 FLIP 走(同 ChatTabbar 那颗「+」的理由:活动标签在不在第 1 位会让
                  // 整条的总宽差 6px,不接住就是标签在滑、这颗瞬移)。
                  data-flip="__new"
                  type="button"
                  disabled={activeEngineRemote}
                  onClick={addSiteTab}
                  title={activeEngineRemote ? '远程项目不能手动新建预览标签(需自动探测到监听端口)' : '新预览标签'}
                  aria-label="新预览标签"
                >
                  +
                </button>
              )}
              {/* 铺满 / 还原 —— 双击手势的**可发现性**那一半(手势本身不长在脸上)。
                  ⚠️ 长在**标签条**上而不是站点工具条(`.preview-site__toolbar`)里:后者只在
                    site 标签下渲染,代码 / 方案 / 文件三种标签上就没有这颗。而这条命令的作用域
                    是「这块面板」,和标签条一致 —— 一颗只在四分之一的标签上出现的面板级按钮
                    会让人以为它是那个标签的属性。
                  ⓘ 没有 `activeCaps` / 远程项目那类闸:它不碰任何能力,纯几何。 */}
              <button
                className={`tabbar__max${previewMax ? ' is-active' : ''}`}
                type="button"
                onClick={togglePreviewMax}
                aria-pressed={previewMax}
                title={`${previewMax ? '还原' : '铺满'}右侧面板 (${boundKeyLabel(kbNow['maximize-preview'], isMac)});也可以双击标签条空白处`}
                aria-label={previewMax ? '还原右侧面板' : '铺满右侧面板'}
              >
                {/* 复用输入框那对展开/收起图标(↗↙ / ↙↗),**不另画一枚**:两处说的是同一件事
                    「这块东西变大 / 变回去」,外观插件换图时也只用换那一对槽位(grow / shrink)。
                    另画一枚等于给同一个语义养两套剪影。 */}
                {previewMax ? <IconShrink size={14} /> : <IconGrow size={14} />}
              </button>
            </div>
            {/* `rightArrivalCls`:换内容那一下整块淡入,key 的算法和 site 那档为什么排除
                见上面 `rightArrivalKey`。 */}
            <div className={`pane__body preview__body${rightArrivalCls ? ` ${rightArrivalCls}` : ''}`}>
              {/* Resident editors — ONE PER PROJECT, mounted after that project's first
                  open and CSS-hidden otherwise. They used to be a single pane keyed by the
                  current project, so every project switch remounted it and dropped unsaved
                  edits, tree/git state and the integrated terminal. Eviction is a soft cap
                  that never drops a pane with unsaved work (see nextResident).
                  ⚠️ 渲染顺序走 `residentRenderOrder`(稳定序),**不是** editorMountedIds 自己
                     那份 MRU 序。直接 map MRU 序的话每次切项目 React 都会去移动 DOM 节点,而
                     iframe 一被重新挂接就必然重新导航 —— 表现成"切个项目右侧预览整份重跑"。
                     成因与实测在 project-strip.ts 那个函数的头注里。 */}
              {residentRenderOrder(editorMountedIds).map((epid) => {
                const refs = editorRefsFor(epid)
                // 三支回调按 epid 缓存成稳定身份 —— EditorPane 是 memo 的,见 editorCbsFor。
                const cbs = editorCbsFor(epid)
                // 这块面板是不是常驻着一个**远程**项目 —— 同 `activeEngineRemote` 的判据
                // (节点的 `location`),但这里要按每块面板自己的 `epid` 算,不能借用只给
                // 当前活跃项目算过的那一份:常驻面板可以好几个项目同时挂着。
                // 「用系统默认应用打开」/「在访达中显示」两行就靠它灰掉 —— 那两个动作是
                // **这台 mac** 上的动作,而远程项目的文件在执行节点上,点了是静默的空枪
                // (见 main/fs-ipc.ts 的 absForShell)。
                const engineRemote =
                  harnesses.find((h) => h.id === harnessIdForProject(epid, projectList.projects))?.location ===
                  'remote'
                return (
                  <Suspense key={epid} fallback={<div className="editor__empty">编辑器加载中…</div>}>
                    <ErrorBoundary area="代码面板">
                    {/* md 预览里的评论进当前对话的篮子(doc-comment.tsx)。只给**看得见的那块**:
                        藏着的面板里留着没写完的框的话,在别处按 Esc 会先把那个看不见的框关掉。 */}
                    <ReviewKeyCtx.Provider value={epid === pid && codeActive && previewOpen ? (activeTab?.id ?? '') : ''}>
                    <ReviewSendCtx.Provider value={sendReviewStable}>
                    <EditorPane
                      active={epid === pid && codeActive}
                      autoSave={editorAutoSave}
                      projectId={epid}
                      projectDir={projectList.projects.find((p) => p.id === epid)?.dir ?? ''}
                      engineRemote={engineRemote}
                      onOpenInNewTab={cbs.onOpenInNewTab}
                      // 「让 AI 改这个文件」(P1-10b)—— 同 onMagit 一样只服务活跃那块:
                      // 不活跃的常驻面板是 display:none 藏着,点不到这颗按钮,epid 不需要
                      // 进 sendFileToChat 的签名(它落地永远是「当前活跃那份 composer」)。
                      onSendToChat={onSendFileToChatStable}
                      cmdRef={refs.cmd}
                      pendingOpen={refs.pending}
                      onVitals={onPaneVitals}
                      jump={jumpNav}
                      // 「最近打开」记一笔(项目按这块面板自己的 `epid` 算,不是"当前项目")。
                      onFileOpened={cbs.onFileOpened}
                      // 经典面板上那颗 ⌨ 和「⋯」里那组「交给 magit」—— 唯一的**鼠标**入口。
                      // 2026-08-17 之后 magit 不住在这块面板里了,所以这颗按钮改成往上打一记。
                      onMagit={cbs.onMagit}
                      // ⌘F 那条栏(只在这块面板的 md 预览那一档画出来)。
                      // ⚠️ **只给活跃那块**:每个项目一块常驻面板(不活跃的 display:none 藏着,
                      //    没卸载),都递的话同一条栏会被渲染好几遍 —— 而它带着 `key`,
                      //    React 会当成几个不同位置的实例各挂一份,`.findbar` 当场多出几条。
                      findBar={epid === pid && codeActive ? docFindBar : undefined}
                    />
                    </ReviewSendCtx.Provider>
                    </ReviewKeyCtx.Provider>
                    </ErrorBoundary>
                  </Suspense>
                )
              })}
              {/* ⚠️ 「待办」那块面板 2026-08-18(G 组)从这里搬走了 —— 它现在是 `.panes` 上
                  铺满整块主区的一层(`.tasks-stage`,就在 magit 那一层旁边)。别搬回来:
                  长在这儿就等于"看一眼待办 = 先把右侧面板摆出来、还顺手改了你的布局"。 */}
              {codeActive ? null : notesActive ? (
                <Suspense fallback={<div className="editor__empty">载入中…</div>}>
                  <ErrorBoundary area="记忆">
                    {/* `key={pid}` —— 换项目就换一份状态。不带 key 的话组件实例留着,
                        里面那份 `sel`(上一个项目的文件名)会跟着过来,新项目里读不到
                        就是一句「读不到这一份」,而不是它自己的 MEMORY.md。 */}
                    <NotesPane
                      key={pid}
                      projectId={pid}
                      onOpenFile={(abs) => {
                        noteJumpRef.current()
                        openInEditor(abs, undefined, undefined, pid)
                      }}
                      findBar={docFindBar}
                    />
                  </ErrorBoundary>
                </Suspense>
              ) : (() => {
                // 每个种类一支、`never` 兜底(见 right-tabs.tsx):新种类漏写这里就编译不过。
                switch (activeRight?.kind) {
                case 'doc': return (
                <PlanView
                  plan={activeTab.plan}
                  tabId={activeId}
                  onApprove={() => decidePlan(activeId, 'allow')}
                  onAdjust={(message) => decidePlan(activeId, 'deny', message)}
                  findBar={docFindBar}
                />
                )
                case 'file': return (
                <Suspense key={activeRight.id} fallback={<div className="editor__empty">载入中…</div>}>
                  <ErrorBoundary area="文件预览">
                    {/* 同上面「代码」那块 */}
                    <ReviewKeyCtx.Provider value={previewOpen ? activeTab.id : ''}>
                    <ReviewSendCtx.Provider value={sendReviewStable}>
                    <FilePreviewPane
                      projectId={activeTab.projectId}
                      path={activeRight.path}
                      onOpenInEditor={() => openInEditor(activeRight.path, undefined, undefined, activeTab.projectId)}
                      jump={jumpNav}
                      findBar={docFindBar}
                      autoSave={editorAutoSave}
                      guardRef={filePreviewGuardRef}
                    />
                    </ReviewSendCtx.Provider>
                    </ReviewKeyCtx.Provider>
                  </ErrorBoundary>
                </Suspense>
                )
                case 'plugin': {
                  const { at } = activeRight
                  const me = panelViews.find((v) => v.projectId === at.projectId && pluginTabId(v) === activeRight.id)
                  return (
                    <ErrorBoundary key={`${activeRight.id}@${at.projectId}`} area={activeRight.title}>
                      <PluginPanelPane at={at} view={me} visible={panelOnScreen} />
                    </ErrorBoundary>
                  )
                }
                /* ⓘ 这里原先还有 `&& activeCaps.preview`:远程项目上整块不渲染,落到下面那个
                     空态去。**2026-08-27(§3.5)去掉了** —— 远程项目现在真有预览可看:工具条上
                     那条命令在节点里跑,嗅到端口后隧道上再挂一条 `-L`,`run:url` 里已经是
                     `127.0.0.1:<本机口>`(§3.5(A))。整块不渲染等于把它藏了。
                     ⚠️ 但当初关掉它的那两条理由**没有失效**,只是变成了"关掉里面那两颗按钮":
                       ·「载入最新产物」/ 下拉 走的是 `file://` + 扫**这台 mac** 的盘,远程项目上
                         要么扫不到,要么(mac 上恰好有同名目录时)把另一台机器的 html 端上来,
                         而且是读进宿主盘上的 Chromium —— 「不落盘」的前提当场破;
                       · 手打地址那栏填的是**这台 mac** 的端口,远程项目上没有一条 mac 端口是对的
                         (对的那个口是转发口,而它只有嗅探成功时才存在,那时页面早自动载进来了)。
                       所以下面两处按 `activeEngineRemote` 收;主进程 `preview-ipc.ts` 那三道后备闸
                       一个没动,`open-url` 那道改成了"只放行我们给这台节点开着的转发口"。
                     ⚠️ 判据是 `activeEngineRemote`,不是 `activeCaps.preview` —— 后者今天为 false
                       只说明"VM 里那份节点程序旧、没有 `/file`",而 §3.5(A) 那半是纯 ssh,跟节点
                       新旧无关:旧节点上 dev server 预览照样该能看。
                     少掉 host 元素是安全的:3844 那个 effect 见 ref 为空会 `preview.sync(null,…)`
                     把原生视图摘下来。 */
                case 'site': return (
                <div className="preview-site">
                  <div className="preview-site__toolbar">
                    {/* ⚠️ 这里原先站着「实时预览 / 停止服务 / 重启预览」三颗按钮,背后是主进程
                        自己 spawn 的那个 DevServerManager。**I4 整条拆掉了**,理由两条:
                        ① 它和工具条上那条 dev 命令是**两个进程抢同一个端口** —— 谁先起谁赢,
                           另一个报 EADDRINUSE,而两边的界面都说不清是谁占着;
                        ② I1 之后常态没有 site 标签,这块工具条压根不渲染 —— 那颗"启动"按钮
                           要等预览标签先出现,而预览标签正是服务起来才出现的(鸡生蛋)。
                        现在起服务的唯一入口是工具条上那条命令,预览标签是它的**结果**。 */}
                    {/* 主按钮扫最新,▾ 挑指定的那个 —— 合成一组,视觉上是一颗分体按钮。
                        ⚠️ 远程项目上整组不渲染:这两颗背后是 `file://` + 扫**这台 mac** 的盘
                        (`preview:load-latest` / `list-html` / `load-file`),对一个代码在 VM 里的
                        项目,它们要么空手而归,要么把 mac 上同名目录里的东西端上来 —— 后者既是
                        "看错机器",也是往宿主盘上落一份 VM 项目的等价物。主进程那三道闸仍在
                        (`preview-ipc.ts` 的 `isRemoteProject`),这里收的是入口。
                        ⓘ 远程项目要看一个具体文件走的是**编辑器**那条路(点开文件 →
                          `selena-preview://` → 节点 `GET /file`,§3.5(B)),不是这块面板。 */}
                    {!activeEngineRemote && (
                      <span className="htmlpick-group">
                        <button
                          className="pane__header-btn htmlpick-group__main"
                          type="button"
                          onClick={() => void handleLoadLatest()}
                        >
                          载入最新产物
                        </button>
                        <HtmlPicker projectId={pid} onPick={(rel) => void handleLoadHtml(rel)} />
                      </span>
                    )}
                    <button
                      className="pane__header-btn"
                      type="button"
                      onClick={reloadActiveSite}
                      disabled={!activeHasContent}
                    >
                      刷新
                    </button>
                    <span className="device-switch" role="group" aria-label="设备预览">
                      {([
                        { id: 'full', label: '桌面', Icon: IconMonitor },
                        { id: 'tablet', label: '平板', Icon: IconTablet },
                        { id: 'phone', label: '手机', Icon: IconPhone }
                      ] as const).map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          className={`device-switch__btn${device === d.id ? ' is-active' : ''}`}
                          title={d.label}
                          aria-label={d.label}
                          aria-pressed={device === d.id}
                          onClick={() => setDevice(d.id)}
                        >
                          <d.Icon />
                        </button>
                      ))}
                    </span>
                    <span
                      className={`preview-site__name${liveHere ? ' is-live' : ''}`}
                      title={!liveHere && activeRight.loadedFull ? activeRight.loadedFull : undefined}
                    >
                      {liveHere
                        ? `● 在跑 ${activeRight.loadedName ?? ''}`
                        : stoppedHere
                          ? `○ 服务已停 ${activeRight.loadedName ?? ''}`
                          : (activeRight.loadedName ?? '尚未载入')}
                    </span>
                    {/* 服务停了但这一页还留着 —— 唯一的重启入口是工具条上那条命令(它自己
                        知道该跑什么、在哪个 cwd 跑)。这里只指路,不再自己 spawn 一个。 */}
                    {stoppedHere && (
                      <span className="preview-site__hint">在上面的命令工具条上重跑那条命令即可</span>
                    )}
                  </div>
                  {/* ⌘F 的查找栏(预览容器这一侧)。
                      ⚠️⚠️ **必须在 `.preview-site__host` 外面。** 那块 `WebContentsView` 是原生
                         视图、恒画在 DOM **之上**(preview.ts 文件头),摆进 host 里的话整条栏
                         会被网页盖住 —— 而且是"元素在、样式对、就是看不见"的那种,devtools 里
                         一切正常。摆在这儿(工具条与 host 之间)它一出现 host 就变矮 ⇒
                         那个 ResizeObserver 把新 rect 报上去 ⇒ 主进程 setBounds,网页自己让开。
                      ⚠️ `key={activeRight.id}`:换预览标签就重挂 —— Chromium 的查找态是**每个
                         webContents 一份**,查询串留着但数字属于另一个页面。 */}
                  {find === 'preview' && (
                    <FindBar
                      key={activeRight.id}
                      scope="preview"
                      driver={findDriver}
                      tally={findTally}
                      focusNonce={findNonce}
                      onClose={() => {
                        setFind(null)
                        setFindTally(null)
                      }}
                    />
                  )}
                  {/* The active site's native WebContentsView is pinned over this host by main;
                      device presets constrain its width (centered) so the view resizes. */}
                  <div
                    className={`preview-site__host device--${device}`}
                    ref={previewHostRef}
                    style={{
                      ...(device === 'full' ? null : { maxWidth: device === 'tablet' ? 768 : 390 }),
                      // 冻结帧在屏时放开 host 自己的 overflow:hidden —— 它是按 border-radius 裁的,
                      // 会把冻结帧四角裁圆;原生视图不吃 CSS 裁剪、四角是直角。裁剪改交给下面
                      // 那层直角的 .preview-site__frozen-clip(详见那里的注释)。
                      ...(frozen && frozen.siteId === activeSiteId ? { overflow: 'visible' } : null)
                    }}
                  >
                    {/* 让位冻结帧(见 `previewYielding`):原生视图被浮层逼着藏起来的那段时间,
                        这里垫一张它藏之前的样子。按**拍照那一刻的 host 尺寸**原样摆、左上对齐,
                        不拉伸 —— 浮层里的面板开关会在浮层开着时改 host 尺寸,拉伸的话页面会变形,
                        原样摆只是多露/少露一条边。
                        外面套一层 clip:铺满 host 的 **border-box**(负的 --bw 偏移 + 宽高各加两条边框;
                        绝对定位的原点是 padding-box),**直角**、overflow:hidden。原生视图钉的就是
                        border-box、四角是直角,这层和它严丝合缝。不能靠 host 自己的 overflow 裁 ——
                        它带 border-radius,裁出来四角是圆的(用户 2026-11-05 报的就是这个),所以
                        冻结帧在屏时 host 的 overflow 放开(见上面 style),host 变小时由这层负责裁掉多出来的。
                        也不能给 host 改成 clip-path:inset(0):那会连设备档(手机/平板)host 外面那圈
                        box-shadow 一起裁掉,让位一次阴影就闪没一次。 */}
                    {frozen && frozen.siteId === activeSiteId && (
                      <div
                        className="preview-site__frozen-clip"
                        aria-hidden="true"
                        style={{
                          position: 'absolute',
                          left: 'calc(-1 * var(--bw, 0px))',
                          top: 'calc(-1 * var(--bw, 0px))',
                          width: 'calc(100% + 2 * var(--bw, 0px))',
                          height: 'calc(100% + 2 * var(--bw, 0px))',
                          overflow: 'hidden',
                          pointerEvents: 'none'
                        }}
                      >
                        <img
                          className="preview-site__frozen"
                          src={frozen.src}
                          alt=""
                          draggable={false}
                          style={{
                            position: 'absolute',
                            left: 0,
                            top: 0,
                            width: frozen.w,
                            height: frozen.h,
                            maxWidth: 'none',
                            userSelect: 'none'
                          }}
                        />
                      </div>
                    )}
                    {!activeHasContent && (
                      <div className="preview__placeholder">
                        <div className="preview__icon" aria-hidden="true"><IconGlobeGlyph size={32} /></div>
                        <p className="preview__title">{previewNote ? '暂无可预览的网页' : '预览会显示在这里'}</p>
                        <p className="preview__hint">
                          {previewNote ??
                            (activeEngineRemote
                              ? '在命令工具条上跑一条带端口的命令(dev / 调试),探到监听地址会自动建一条到执行节点的端口转发再加载进来。代码在节点上,所以这块面板没有「载入最新产物」——想看某个文件,在左边点开它'
                              : '在命令工具条上跑一条带端口的命令(dev / 调试),探到监听地址就会自动加载进来;「载入最新产物」翻出工作区里最新改动的那个 html')}
                        </p>
                        {/* 兜底入口:服务在跑、地址就写在终端里,可自动嗅探没认出来(2026-08-21 那次
                            是 vite 的 ANSI 加粗码)。整段理由在 openManualUrl 的注释里。
                            ⚠️ 只长在**空**预览里 —— 工具条已经挤到 620px 就开始省略了。
                            ⚠️ 远程项目上**不长** —— 不是"怕危险",是这颗兜底在那儿**兜不住**:
                               能打开的只有转发口,而转发是嗅探成功的那一刻才建的(建它要 VM 里那个
                               端口号)。嗅探失手 ⇒ 压根没有口可填;填 mac 上任何别的口都是另一台
                               机器的东西,而 `preview:open-url` 会静默丢掉(单向 IPC,没有回音)。
                               ⓘ 代价说清楚:远程项目上嗅探失手 = 这一格没有逃生门,只能去改
                                 main/dev-url.ts 的判据。记在 设计文档 §3.5(A) 的已知缺口里。 */}
                        {!activeEngineRemote && (
                        <form
                          className="preview__url"
                          onSubmit={(e) => {
                            e.preventDefault()
                            openManualUrl()
                          }}
                        >
                          <PortPicker projectId={pid} onPick={(url) => openManualUrl(url)} />
                          <input
                            className="preview__url-input"
                            type="text"
                            value={manualUrl}
                            spellCheck={false}
                            placeholder="localhost:4173"
                            aria-label="本机地址"
                            onChange={(e) => setManualUrl(e.target.value)}
                          />
                          <button className="pane__header-btn" type="submit" disabled={!manualUrl.trim()}>
                            打开
                          </button>
                        </form>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                )
                case undefined: return (
                <div className="preview__placeholder">
                  <div className="preview__icon" aria-hidden="true"><IconLayersGlyph size={32} /></div>
                  {/* I 组之后这是**常态**(不再预铸空标签),所以这句要说清预览是怎么来的 ——
                      主路径是"跑起服务自己冒出来",「+」只是兜底。
                      ⓘ 远程项目上这两条路 2026-08-27 都通了(设计文档 §3.5:命令在节点里跑、
                        嗅到端口后隧道上再挂一条 `-L`),所以走的就是上面那句常态文案。
                      ⚠️ 下面那一支**不是**"远程项目"的分支,是 `caps.preview === false` 的分支 ——
                        今天唯一还会走到它的情形是 VM 里那份节点程序比控制面旧,文案说的也是这件事
                        (harness-degrade.ts 的 OFFLINE_COPY.preview)。 */}
                  {activeCaps.preview ? (
                    <>
                      <p className="preview__title">没有打开的预览</p>
                      <p className="preview__hint">
                        在上面的工具条上跑一条带端口的命令(dev / 调试),探到监听地址就会自动开一个预览标签;也可以点右上角「+」自己建一个
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="preview__title">{OFFLINE_COPY.preview.title}</p>
                      <p className="preview__hint">{OFFLINE_COPY.preview.hint}</p>
                    </>
                  )}
                </div>
                )
                default: return unknownRightTab(activeRight)
                }
              })()}
            </div>
          </section>
        )}

        {/* ── magit:铺满整块主区(`.panes`)的一层,**独立于左右两块面板** ─────────────
            2026-08-17 从 EditorPane 里搬到这儿(整段理由在 editor/magit-overlay.tsx 的头
            注释里)。一句话:EditorPane 长在 `{previewOpen && activeTab && …}` 底下,右侧
            面板收起时那棵树整棵卸载 —— 挂在里面就必然要求"先展开右侧面板",而用户要的是
            「无论右侧面板是否打开都直接打开 magit 面板」。

            ⚠️ 它是 `.panes` 的**直接子节点**,不是 portal。从前非得 PanesPortal 是因为开着
               壁纸时 `.pane--preview` 的 `backdrop-filter` 会成为 absolute 的包含块、把这
               一层缩进右半屏(2026-08-14 那个 bug)。现在节点本来就在 `.panes` 上,那个坑
               不存在了 —— 别再包一层 portal,那只会把包含块的问题重新引进来。
            ⚠️ `position: absolute` 让它脱离流,`.panes` 那个 flex 的左右分配一点不受影响。
            ⚠️ 判据是 `magitHeld === pid`:切项目时上一个项目的 magit 必须立刻走(不演退场),
               而 `magitHeld` 在退场那 0.18s 里仍然留着旧值,正好画完最后一帧。
            ⚠️ 自己包 ProjectScopeProvider —— 它不在任何 pane 里,没有现成的 scope 可继承;
               MagitBuffer 里所有 IPC 都从 useProjectGit()/useProjectFs() 取。 */}
        {magitHeld && magitHeld === pid && (
          <ProjectScopeProvider value={magitHeld}>
            <Suspense fallback={null}>
              <ErrorBoundary area="代码库管理(magit)">
                <MagitOverlay
                  leaving={magitLeaving}
                  onQuit={() => setMagitFor(null)}
                  onOpenFile={(rel, line) => {
                    // 打开文件 = 这块 buffer 的活儿干完了。**这是 magit 唯一一处会去动右侧
                    // 面板的地方** —— 人明确说了"我要看这个文件",那时才需要编辑器。
                    setMagitFor(null)
                    openProjectFile(rel, magitHeld, line)
                  }}
                  cmdRef={magitCmdRef}
                  pendingCommand={magitPendingCmdRef}
                  pendingMenu={magitPendingMenuRef}
                />
              </ErrorBoundary>
            </Suspense>
          </ProjectScopeProvider>
        )}

        {/* ── helm-ag 的批量编辑:铺满主区(原版也是整个窗口换成 *helm-ag-edit*)。
            切项目时**不卸载只藏**:改到一半的字只活在这块编辑器里,卸了就没了。 */}
        {agEdit && (
          <Suspense fallback={null}>
            <ErrorBoundary area="批量编辑">
              <AgEditPane
                key={agEdit.id}
                session={agEdit}
                hidden={!agEditUp}
                fs={agEditFs}
                onDone={(next) => setAgEdit(next ?? null)}
                handleRef={agEditRef}
              />
            </ErrorBoundary>
          </Suspense>
        )}

        {/* ── 待办:同样铺满整块主区的一层(G 组,2026-08-18)────────────────────────
            从右侧标签条搬过来的。为什么不留在那条标签条上:那条条子混了三种作用域
            (app 级的「代码」、会话级的网页/方案标签、和**你自己**的待办),于是「第 N 个
            标签」这个说法在三种东西之间跳 —— §0.5 记着这笔账。而待办本来就还有另外两个
            入口(秘书抽屉的「今天」切片、顶栏那颗计时药丸),拆掉这一个不会让它变难找。

            形状照 magit 抄(§8.3.1 那张四条对照表),四条一条不少:
            ⚠️ `.panes` 的**直接子节点**,不是 portal —— 理由见上面 magit 那段(壁纸开着时
               `.pane--preview` 的 backdrop-filter 会变成 absolute 的包含块)。
            ⚠️ `absolute; inset: 0` 只盖主区:标题栏、会话标签条、底部终端照常在、照常能点。
            ⚠️ 不留圆角/边框/阴影 —— 它就是主区本身,留圆角会在四角漏出底下的编辑器。
            ⚠️ 它进 `modalUp`(见上面 `tasksUp` 那条),否则右侧那块原生 WebContentsView 会
               把它戳穿。

            和 magit **不一样**的两处,都是刻意的:
            ① **常驻**(`tasksMounted` 一旦为真就一直挂着,关掉只是 CSS 隐藏)—— 见
               `tasksMounted` 那儿的理由:这块面板有一屏只活在组件里的状态。
            ② **不包 ProjectScopeProvider** —— magit 必须包是因为它所有 IPC 都走
               `useProjectGit()/useProjectFs()`;待办的数据源是全局的
               (`window.api.tasks.*` + App 这份 useTasks 订阅),没有项目 scope 可言。 */}
        {tasksMounted && (
          <div
            ref={tasksFl.rootRef}
            className={`tasks-stage${tasksUp ? '' : ' is-hidden'}${tasksLeaving ? ' is-leaving' : ''}${tasksCaptureOnly ? ' is-capture' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label="待办 / 时间统计"
            style={{ zIndex: tasksFl.zIndex }}
            // 只露录入框时,点录入框外面 = 收起(草稿保留,同 Esc)。清单那块是 visibility:hidden,
            // 不接鼠标,点空白落到的就是这层壳。收层之后 TasksPane 自己把录入框也收掉。
            onMouseDown={
              tasksCaptureOnly
                ? (e) => {
                    if (!(e.target as Element).closest('.tp-qa, .tp-toast')) setTasksOpen(false)
                  }
                : undefined
            }
          >
            <div className="tasks-stage__panel">
              <Suspense fallback={<div className="tasks__loading">待办加载中…</div>}>
                <ErrorBoundary area="待办">
                  <TasksPane
                    // ⚠️ 传 `tasksUp` 而不是 `tasksOpen`:TasksPane 自己会在 `!active` 时给
                    //    `.tasksv` 挂 `is-hidden`(display:none),用裸 open 的话退场那 0.18s
                    //    里外壳还在淡、内容已经整个消失了 —— 淡出的是一块空面板。
                    active={tasksUp}
                    snapshot={taskSnapshot}
                    running={taskRunning}
                    focus={taskFocus}
                    jump={taskJump}
                    create={taskCreate}
                    capture={taskCapture}
                    captureOnly={tasksCaptureOnly}
                    // 临时叫出来的录入收尾:只收层。焦点由 tasksFl(floater)还回叫它之前的地方。
                    onCaptureDone={onTaskCaptureDone}
                    // 「加入并 AI 排期」:人要看草案,从只露录入框摊开成整层。
                    onCaptureExpand={onTaskCaptureExpand}
                    onAppToast={onTaskAppToast}
                  />
                </ErrorBoundary>
              </Suspense>
            </div>
          </div>
        )}
        {/* `⌥M a a` 记完、待办层已收回时那条撤销条(undo-toast.tsx 文件头)。 */}
        {captureToast && (
          <UndoToast
            key={captureToast.n}
            app
            text={captureToast.text}
            {...(captureToast.undo ? { onUndo: captureToast.undo } : {})}
            onDone={() => setCaptureToast((t) => (t?.n === captureToast.n ? null : t))}
          />
        )}

      </main>

      {/* ⌥M b s —— 草稿纸(emacs 的 *scratch*)。正文住主进程;这块浮层自己是一层
          (data-focus-region="scratch"),所以 ⌘S 在这儿是「存成文件」而不是「保存文件」。
          2026-10-18:从 `.panes` 里面挪出来、挂在 `.workarea` 下(和 `.panes`/项目工具条
          同级)——它要铺满到和项目工具条顶边平齐(盖住工具条,见 `.workarea` 那条注释),
          挂在 `.panes` 里够不着工具条那一截。`.workarea` 自带 `position:relative`,这里
          `position:absolute;inset:0` 天然只盖到标题栏下沿,盖不到标题栏本身(标题栏上挂着
          项目切换、用量药丸这些随时要点的东西)。这张纸最早是挂在 `.app` 外面、`position:
          fixed` 相对整个视口定位,铺满态会画到标题栏之上,把项目列表盖住(2026-10-18 用户
          第一轮实测报的);改成相对 `.panes` 之后又出现"工具条底下留一截没用满"的新问题
          (同一天第二轮实测报的),这才挪到现在的 `.workarea` 这一级。 */}
      {scratchUp && (
        <ScratchPad
          bindings={kbRef.current}
          mac={window.api.platform === 'darwin'}
          leaving={scratchLeaving}
          onClose={() => setScratchOpen(false)}
        />
      )}
      </div>

      {/* ── 底部终端:整窗通栏,与左右两块面板同级 ────────────────────────────────
          它以前长在 EditorPane 里面(右侧面板 → 代码 tab 的下半截),于是有两条谁都没想要的
          性质:① 收起右侧面板 = `.pane--preview` 整块不渲染 = 所有 pty **被杀**;② 它只在
          「代码」这个 tab 下面存在,看着预览就够不着终端。提上来之后两条都没了。

          常驻策略照抄编辑器那套:**开过一次就一直挂着**(收起时 CSS 隐藏),每个项目一路 shell,
          `termId` 按项目定死,所以切项目/收面板都不会打断正在跑的命令。第一次打开之前一行
          xterm 都不加载(动态 import,和 monaco 同样的理由)。 */}
      {termMounted && (
        <>
          <div
            className={`termdock__sash${termOpen ? '' : ' termdock__sash--hidden'}`}
            role="separator"
            aria-orientation="horizontal"
            aria-label="拖动调整终端高度"
            title="拖动调整高度"
            onPointerDown={onTermSashDown}
          />
          <section
            className={`termdock${termOpen ? '' : ' termdock--hidden'}`}
            style={{ height: `${termHeight}px` }}
            aria-label="终端"
          >
            {/* tab 条:一路 shell + 工具条起出来的每一条命令。只有真的多出东西时才画,
                所以没用过工具条的人看到的和以前一模一样。
                `ref={dockFlip}`:关掉中间一条命令时,右边那几个滑过去(见 motion.ts 的 `useFlip`)。 */}
            {/* 判据是「有一条命令 **或者** 有「诊断」tab」。
                ⓘ c2-3 那行状态字(`role="status"` 那个 span)在 c2-4 拆掉了:「常驻可见」(决策 ㉘)
                现在由**顶栏那一枚**承担(project-toolbar 的 ProjectDiag,不受 dock 收起影响),
                这里只剩详情。c2-3 收尾报过的那次「降级」因此解除(方案 §17.12 ①)。 */}
            {(runsHere.length > 0 || projDiag) && (
              <div className="docktabs" role="tablist" aria-label="终端标签" ref={dockFlip}>
                <button
                  type="button"
                  role="tab"
                  className={`docktab${activeDockId === `dock-${pid}` ? ' is-active' : ''}`}
                  aria-selected={activeDockId === `dock-${pid}`}
                  onClick={() => setDockActive((p) => ({ ...p, [pid]: `dock-${pid}` }))}
                >
                  终端
                </button>
                {/* 「诊断」(§18)。紧挨着「终端」、在命令那一串前面:它是常设的那一类,不是一次性的。
                    tooltip 就是顶栏那一枚的同一句话 —— 口径声明(只统计开着的文件)在里面。 */}
                {projDiag && (
                  <button
                    type="button"
                    role="tab"
                    className={`docktab docktab--diag${activeDockId === `diag-${pid}` ? ' is-active' : ''}`}
                    aria-selected={activeDockId === `diag-${pid}`}
                    aria-label={`诊断:${dotsLabel(projDiag.dots)}`}
                    title={projDiag.title}
                    onClick={() => setDockActive((p) => ({ ...p, [pid]: `diag-${pid}` }))}
                  >
                    <span className="docktab__label">诊断</span>
                    <DiagDots dots={projDiag.dots} />
                  </button>
                )}
                {runsHere.map((r) => {
                  const ok = r.exit ? r.exit.reason === 'exit' && r.exit.code === 0 : false
                  return (
                    <button
                      key={r.termId}
                      data-flip={r.termId}
                      type="button"
                      role="tab"
                      className={
                        `docktab${activeDockId === r.termId ? ' is-active' : ''}` +
                        (!r.exit ? ' is-running' : ok ? ' is-ok' : ' is-fail')
                      }
                      aria-selected={activeDockId === r.termId}
                      title={r.exit ? (r.exit.reason === 'killed' ? '已停止' : `退出码 ${r.exit.code}`) : '运行中'}
                      onClick={() => setDockActive((p) => ({ ...p, [pid]: r.termId }))}
                    >
                      <span className="docktab__mark" aria-hidden="true">
                        {!r.exit ? '●' : ok ? '✓' : '✕'}
                      </span>
                      {/* ⚠️ 必须包一层 —— 裸文本在 flex 里是**匿名** flex item,CSS 选不到它,
                          `min-width: auto` + nowrap 让它的最小宽就是整条命令的宽度,压不下去,
                          于是连着后面的 × 一起画到 tab 边框外面(2026-08-26 用户截图)。 */}
                      <span className="docktab__label">{r.label}</span>
                      <span
                        className="docktab__x"
                        role="button"
                        tabIndex={-1}
                        aria-label={r.exit ? '关闭' : '停止并关闭'}
                        title={r.exit ? '关闭' : closeArmed === r.termId ? '再点一下:停止并关闭' : '停止并关闭'}
                        onClick={(e) => {
                          e.stopPropagation()
                          // 还在跑的要两步确认 —— 一个 × 静默杀掉正在跑的生产发布是不能接受的。
                          if (!r.exit && closeArmed !== r.termId) {
                            setCloseArmed(r.termId)
                            return
                          }
                          if (!r.exit) window.api.run.stop(r.commandId, r.projectId)
                          // tab 没了就把 main 那份输出缓冲也放掉,别攒着没人看的字节。
                          window.api.terminal.kill(r.termId)
                          setCloseArmed(null)
                          setDockRuns((prev) => prev.filter((x) => x.termId !== r.termId))
                          setDockActive((p) => ({ ...p, [pid]: `dock-${pid}` }))
                        }}
                      >
                        {!r.exit && closeArmed === r.termId ? '停止?' : '×'}
                      </span>
                    </button>
                  )
                })}
                {/* 「清除已结束」。一条条拖过去点 × 是这条 tab 条第二个毛病(第一个是宿主执行
                    什么都往这儿堆,那条已经改成进会话卡了)。只扫**已经结束**的:在跑的一条
                    都不碰,所以这颗按钮永远不需要二次确认。两条以上才画 —— 只有一条时它和
                    那条自己的 × 是同一件事,多一颗按钮反而更吵。 */}
                {runsHere.filter((r) => r.exit).length > 1 && (
                  <button
                    type="button"
                    className="docktabs__sweep"
                    title="关掉所有已经结束的命令标签(正在跑的不动)"
                    onClick={() => {
                      const dead = runsHere.filter((r) => r.exit)
                      // tab 没了就把 main 那份输出缓冲也放掉,别攒着没人看的字节(同单条 ×)。
                      for (const r of dead) window.api.terminal.kill(r.termId)
                      const gone = new Set(dead.map((r) => r.termId))
                      setDockRuns((prev) => prev.filter((x) => !gone.has(x.termId)))
                      if (gone.has(activeDockId)) setDockActive((p) => ({ ...p, [pid]: `dock-${pid}` }))
                    }}
                  >
                    清除已结束
                  </button>
                )}
              </div>
            )}
            {/* ⓘ 这儿原来有一块 `termdock__offline` —— 远程项目上顶一句「终端开不到那儿」。
                **2026-08-27 删掉了**(设计文档 §3.4):远程项目的终端现在真的开得起来
                (主进程把那一路 pty 换成 `ssh -tt`,shell 开在节点里)。留着它的下场比缺功能糟:
                一句"开不到那儿"会顶在一个**正开着**的远程 shell 上面 —— 和 2026-08-25 那张
                用户截图是同一种病(那次是这块话顶在了一条正跑着的命令上面)。 */}
            {/* 只挂当前项目这一块、而且只在看着它时挂:它没有要保活的状态(不像 shell),
                折叠记录丢了无所谓,而开着几百条时每次推送都重画一遍是白花的。 */}
            {projDiag && termOpen && activeDockId === `diag-${pid}` && (
              <ErrorBoundary area="诊断">
                <DiagPanel
                  projectId={pid}
                  onJump={(path, line, column) => {
                    noteJumpRef.current()
                    jumpToDiagnostic(pid, path, line, column)
                  }}
                />
              </ErrorBoundary>
            )}
            <Suspense fallback={<div className="termdock__loading">终端加载中…</div>}>
              <ErrorBoundary area="终端">
                {termProjectIds.map((tp) => (
                  <TerminalPanel
                    key={tp}
                    // 按项目定死 —— 换成自增 id 的话,重挂一次就是另一路 shell。
                    termId={`dock-${tp}`}
                    active={tp === pid && termOpen && activeDockId === `dock-${tp}`}
                    projectId={tp}
                    onClose={() => {
                      // shell 自己退出(用户敲了 exit / 进程死了)也走这儿。留一块死屏没有意义,
                      // 直接把这一路摘掉,下次打开重开一路新的。
                      setTermProjectIds((prev) => prev.filter((x) => x !== tp))
                      if (tp === pid) panels.set('terminal', false)
                    }}
                  />
                ))}
                {/* 命令那些路:pty 由主进程起好,这里只是接上去。**卸载不杀** —— 见
                    TerminalPanel 的 mode 注释。所以切项目、收面板都不会打断一次部署。 */}
                {dockRuns.map((r) => (
                  <TerminalPanel
                    key={r.termId}
                    termId={r.termId}
                    mode="attached"
                    active={r.projectId === pid && termOpen && activeDockId === r.termId}
                    projectId={r.projectId}
                  />
                ))}
              </ErrorBoundary>
            </Suspense>
          </section>
        </>
      )}

      {/* 大白话权限确认卡片、多选澄清向导(AskUserQuestion)**都不在这儿了** —— 它们长在
          每条会话时间线的末尾(ChatTimeline 的 `perms` / `asks`),理由与代价写在
          overlays.tsx 的 PermissionCard / QuestionCard 文档里。 */}

      {/* 宿主执行的输出**不在这里** —— 它是底部终端面板里的一路(见上面 dockRuns 那段渲染)。 */}

      {(settingsOpen || settingsLeaving) && (
        <SettingsView
          leaving={settingsLeaving}
          homepage={homepage}
          onSave={setHomepage}
          skinId={skinId}
          onSkin={setSkinId}
          theme={theme}
          onTheme={setTheme}
          previewTheme={previewTheme}
          onPreviewTheme={setPreviewTheme}
          mdPreviewTheme={mdPreviewTheme}
          onMdPreviewTheme={setMdPreviewTheme}
          diffTheme={diffTheme}
          onDiffTheme={(v) => {
            setDiffThemePref(v)
            localStorage.setItem('selena.diffTheme', v)
          }}
          iconThemeId={effectiveIconTheme}
          onIconTheme={setIconTheme}
          backgroundImageId={backgroundImageId}
          onPickBackground={pickBackground}
          onClearBackground={() => setBackgroundImageId('')}
          backgroundTransparency={backgroundTransparency}
          onBackgroundTransparency={setBackgroundTransparency}
          keybindings={keybindings}
          onKeybindings={setKeybindings}
          showTabNumbers={showTabNumbers}
          onShowTabNumbers={setShowTabNumbers}
          tabStyle={tabStyle}
          onTabStyle={setTabStyle}
          motion={motion}
          onMotion={setMotion}
          ambientDeco={ambientDeco}
          onAmbientDeco={setAmbientDeco}
          leaderKeys={leaderKeys}
          onLeaderKeys={setLeaderKeys}
          leaderEnabled={leaderEnabled}
          onLeaderEnabled={setLeaderEnabled}
          presetTags={presetTags}
          onPresetTags={setPresetTags}
          taskAutoTag={taskAutoTag}
          onTaskAutoTag={setTaskAutoTag}
          editorAutoSave={editorAutoSave}
          onEditorAutoSave={(v) => {
            setEditorAutoSave(v)
            localStorage.setItem('selena.editorAutoSave', v ? '1' : '0')
          }}
          editorFontSize={editorView.fontSize}
          onEditorFontSize={(v) => applyEditorView({ ...editorView, fontSize: v })}
          editorWordWrap={editorView.wordWrap}
          onEditorWordWrap={(v) => applyEditorView({ ...editorView, wordWrap: v })}
          allowLocationWeather={allowLocationWeather}
          onAllowLocationWeather={setAllowLocationWeather}
          weatherCity={weatherCity}
          hanger={butlerHanger}
          onHanger={setButlerHanger}
          onWeatherCity={setWeatherCity}
          defaultProjectDir={defaultProjectDir}
          onDefaultProjectDir={setDefaultProjectDir}
          {...(settingsJump ? { jump: settingsJump } : {})}
          usageSource={activeUsageSource}
          onOpenLogin={() => setLoginOpen(true)}
          panels={isGeneral ? NO_PANELS : panelViews.filter((v) => v.projectId === pid)}
          onOpenPanel={(view) => openPluginTab(view, closeSettings)}
          onClose={closeSettings}
        />
      )}

      {(devInfoOpen || devInfoLeaving) && activeTab && (
        <DevInfoView tab={activeTab} leaving={devInfoLeaving} onClose={() => setDevInfoOpen(false)} />
      )}

      {closeAskHeld && (
        <CloseConfirm
          message={closeAskHeld.message}
          detail={closeAskHeld.detail}
          okLabel={closeAskHeld.ok}
          leaving={closeAskLeaving}
          onCancel={() => answerClose(false)}
          onConfirm={() => answerClose(true)}
        />
      )}

      {quitAskHeld && (
        <QuitConfirm
          message={quitAskHeld.message}
          detail={quitAskHeld.detail}
          leaving={quitAskLeaving}
          onCancel={() => answerQuit(false)}
          onConfirm={() => answerQuit(true)}
        />
      )}

      {sudoAskpassHeld && (
        <SudoAskpassCard
          key={sudoAskpassHeld.requestId}
          req={sudoAskpassHeld}
          leaving={sudoAskpassLeaving}
          onCancel={() => answerSudoAskpass(null)}
          onSubmit={(password, remember) => answerSudoAskpass(password, remember)}
        />
      )}

      {(loginOpen || loginLeaving) && (
        <LoginModal
          leaving={loginLeaving}
          loginChecking={loginChecking}
          onRecheck={recheckAuth}
          onClose={() => {
            // 记下"是人自己关掉的" —— 之后的一小段时间里不再自动弹回来(见 openLoginForAuth)。
            loginDismissedAtRef.current = Date.now()
            setLoginOpen(false)
          }}
        />
      )}

      {/* 插件终端浮层排在登录框**后面**:插件的登录入口是在登录框开着时点的,它弹的终端要盖在登录框上面。 */}
      <PluginTerminalHost />

      {/* 新建/打开项目那张卡(H4i:先选节点,再挑目录)。只在注册着多台节点时才会被打开 ——
          单节点(= 今天)时 createProject / openProjectFolder 走的还是老路,这里恒为 null。
          ⚠️ 没有 useLeave 退场:它是**数据型**的(mode 本身就是要画的东西),而这一族的规矩是
             数据型用 useLeaving。这张卡答完就走,不值得为它留一份旧值(见 3668 那段)。 */}
      {newProjectMode && (
        <NewProjectDialog
          mode={newProjectMode}
          harnesses={harnesses}
          defaultProjectDir={defaultProjectDir}
          onCancel={() => setNewProjectMode(null)}
          onDone={(list, note) => {
            setNewProjectMode(null)
            adoptNewProject(list)
            if (note) pushNotice('这个目录已经登记过', note, 'info')
          }}
        />
      )}

      {/* 秘书本体(`<ButlerHub>`)不再挂在这份文档里 —— Stage 3e 挪进了独立、透明背景的原生
          `WebContentsView`(main/butler-view.ts + butler-standalone.tsx),该不该显示由上面
          `window.api?.butlerView.sync(butlerShown)` 那条 effect 告诉主进程,矩形由主进程
          自己拼。原生层序天然画在这份文档的 DOM 之上,不再需要 `modalUp`/`overlayUp` 那套
          "弹窗期间手动隐藏秘书"的 React 挂载开关——真正要不要隐身仍然由 `butlerShown` 决定,
          只是现在那条决定权经 IPC 转达,不再是挂不挂 `<ButlerHub>`。 */}
      {/* 吊挂装饰 —— 2026-10-04 起这份文档里**只剩绕按钮那一株藤**(用户:「绳子与面板放在
          一个进程主体中吧」)。绳身 `<HangerCord>`、顶篷+跨缝茎、联机线 `<ButlerLinkCable>`
          全部搬进秘书自己的那份文档(butler-standalone.tsx),在那儿它们重新是 `.butler-drawer`
          的**真兄弟** —— 同一口动画时钟、同一个合成器,不再隔着一趟 IPC 各跑各的。
          整段取舍写在 butler-hanger.tsx 的文件头「一个进程主体」。

          为什么 crown 不跟着走:它是 56×54、顶边压到 y=6.5,**整个盖在秘书按钮上**。原生
          view 的命中测试不认像素透明度(main/butler-view.ts 的 spike 记录③),搬进去等于把
          按钮和那一段标题栏拖拽区一起扣成死点击区。而它恰好是唯一**不跟着卡动**的一件
          (styles.css 里写死「它不跟着绳身那套 scaleY 拉伸」,退场只有 `bh-leave-fade`),
          留在外面一分同步代价都不付。

          开合状态照旧走 `:root[data-butler-state]`(上面那条 effect 盖的三态属性),
          不是"是秘书卡片的兄弟节点"那层物理关系。 */}
      <ErrorBoundary area="助理吊挂装饰">
        {/* ⚠️ 跟着 `butlerMounted`(= 在屏上 **或** 退场中)而不是 `butlerShown`:卡演退场的
            那 0.24s 里藤得还在,否则卡自己飘走、藤先没了。 */}
        <ButlerVine style={butlerHanger.style} open={butlerMounted} vine={butlerHanger.vine} part="crown" />
      </ErrorBoundary>

      {(notifOpen || notifLeaving) && (
        <NotificationCenter
          notices={notices}
          onNotices={setNotices}
          onAck={ackNotice}
          onDismissBanner={(key) => window.api.notify.dismiss(key)}
          liveSrc={liveAttentionSrc}
          leaving={notifLeaving}
          onClose={() => setNotifOpen(false)}
        />
      )}

      {/* 图片灯箱:点对话里的缩略图放大查看,点背景 / Esc 关闭。
          用 useLeaving 而不是裸 `lightbox &&` —— 关掉之后还要接着画那张图 0.18s 才淡完
          (`lightbox` 这一个 state 同时是"开关"和"画哪张",光有开关标志不够,见 motion.ts)。 */}
      {lightboxHeld && (
        <Lightbox image={lightboxHeld} leaving={lightboxLeaving} onClose={() => setLightbox(null)} />
      )}

      {/* mermaid 图左上角的「看大图」悬停按钮(全窗口一颗,委托式,见 mermaid-viewer.tsx 文件头)
          + 点开之后的全屏查看层。有模态盖着时按钮不出来 —— 它是 fixed 定位的,会浮在模态上面。 */}
      <MermaidHoverButton disabled={modalUp} onOpen={setDiagramView} />
      {diagramHeld && (
        <MermaidViewer view={diagramHeld} leaving={diagramLeaving} onClose={() => setDiagramView(null)} />
      )}

      {/* ⌘J avy 跳转 —— 打两个字符跳到屏幕上任意能聚焦的东西(汉字按拼音首字母) */}
      {tagging === 'jump' && <AvyJump onClose={() => setTagging(null)} />}
      {tagging && tagging !== 'jump' && <LinkHints key={tagging.id} tagging={tagging} onClose={() => setTagging(null)} />}
      {stringEdit && <StringEditor edit={stringEdit} onClose={() => setStringEdit(null)} />}

      {/* M-x 与 ⌥M b b(helm-mini)**在这儿没有 JSX** —— 它们是 helm,由下面那一个
          `<Helm />` 画。开它们的地方在 openMxRef / openMiniRef(往上找那两段)。 */}

      {/* **持续存在的状态** —— 键盘宏的 `Def` 指示与 `⌃U` 的等待态。压在右下角。
          **录制是个隐形状态**:不画出来的话,用户按了 ⌥M k s 之后界面一点变化都没有,
          他会以为没生效、再按一次(于是把录制关掉了)。红点 + 步数就是那个反馈。
          `⌃U` 那个同理,而且更硬:它会**吃掉裸数字键**,一个吃按键的状态看不见,表现
          就是"按了 ⌃U 之后键盘不好使了" —— 和前缀键提示面板是同一条纪律。

          ⚠️ 它**不受 `minibufOpen` 门控**(2026-08-16):这两样是状态不是消息,而且这个
          角落和贴底通栏根本不重叠 —— 底栏问着话的时候宏照样录着,把红点藏起来才是错的。 */}
      {(macroRecording || argHint) && (
        <div className="macrobar" role="status" aria-live="polite">
          {macroRecording ? (
            <>
              <span className="macrobar__dot" aria-hidden="true" />
              <span>正在录宏 · 已记 {macroSteps.length} 步</span>
            </>
          ) : null}
          {argHint ? <span className="macrobar__arg">{argHint}</span> : null}
        </div>
      )}

      {/* **回显区**(emacs 的 echo area)—— 说完就完的那一句话,贴底通栏。
          renderer/echo.ts 的文件头写着「emacs 里它和 minibuffer 是**同一行**」,这一条
          终于把它放到了那条线上。

          ⚠️ `!minibufOpen` 这条判断留着,但**含义变了**:以前是"藏起来"(于是 minibuffer
          自己发的四句话一句都看不见,那是个真实失效);现在是"换个地方画" —— 底栏开着时
          那句话由 minibuffer 追加在它自己的提示行右端(`[没有更早的了]`,方括号是 emacs
          的写法)。两处只会有一处画出来,而消息本身住模块级,谁画都拿得到。 */}
      {!minibufOpen && echo && (
        <div className="echobar" role="status" aria-live="polite">
          <span className="echobar__note">{echo}</span>
          {/* 边打边找的时候 ⌃G 是回原处,那句话里自己写着。 */}
          {!isearchActive() && (
            <button className="echobar__x" type="button" onClick={clearMessage}>
              <span className="kbd">⌃G</span> 知道了
            </button>
          )}
        </div>
      )}

      {/* **minibuffer** —— 「问一句话」的唯一入口(renderer/minibuffer.tsx)。
          挂一次就够:平时它什么都不渲染,`readString` / `completingRead` / `readNumber`
          被调用时才长出那条底栏。它自己管焦点、取消链、历史环与分层。 */}
      <Minibuffer />

      {/* ⌃H k —— 「这记键是什么」(emacs 的 C-h k)。答案由主进程算,这里只画。 */}
      {describe && (
        <DescribeKey
          {...describe}
          leaderKeys={leaderEnabled ? leaderKeys : null}
          mac={window.api.platform === 'darwin'}
          onClose={() => setDescribe(null)}
        />
      )}

      {/* helm 那块贴底面板。**挂一次就够**,平时不渲染任何东西 —— 谁要用谁调 openHelm
          (同 <Minibuffer />)。「找文件」就是它的第一个调用方,见 openQuickOpenRef。 */}
      <Helm />

      {/* 全应用的链接接管(捕获阶段委托 + 右键菜单)。挂一次,覆盖对话/秘书抽屉/方案/预览/
          待办详情里的每一个 <a> —— 各面板不需要自己接管链接。localhost 交回 openLink 走右侧预览。 */}
      <LinkLayer onLocal={openLink} />
      {/* 前缀键的提示面板。无 props —— 它自己订阅模块级 store、自己 portal 到 body,
          所以摆在树里哪一格其实无所谓;放这儿是为了和别的全局层挨着。 */}
      <LeaderPanel />
      {/* 「这块面板能按什么」(裸键 `?`,emacs 的 C-h m)。同样自己 portal;只收一样 —— 用户改过的
          前缀路径,不给它的话面板上写的还是出厂那条(null = 前缀键关着,那几条按不出来,不列)。
          ⚠️ 它和上面那块是**两块面板回答两个问题**,别合并 —— 理由写在 panel-help.tsx 文件头。 */}
      <PanelHelp leaderKeys={leaderEnabled ? leaderKeys : null} />
      {/* 外部集成的模态卡 + 底部提示条(通用插槽,见 integrations.tsx)。 */}
      <IntegrationsHost />
      {/* ⌘/ ⌘⇧/ 项目切换器的预览态(仿 Cmd+Tab)。同样无 props、自己 portal —— 挂在这儿只是
          为了和别的全局层挨着,理由见 project-switch-hud.tsx 文件头。 */}
      <ProjectSwitchHUD />
    </div>
    </IconThemeContext.Provider>
  )
}

/** S3: titlebar workspace switch — a two-segment control. Left「日常」is the fixed daily
 *  workspace (日常工作台); right shows the current/last project. In daily, clicking it flips
 *  to the last project; while in a project, clicking it opens the picker (switch project /
 *「新建项目」/「打开文件夹」). The active side is highlighted; one click or Cmd/Ctrl+/ flips
 *  between the two worlds. Agent/preview/dev cwd follows the current. */
/* `ProjectSignals` / `projectBusy` / `tabSignalsSignature` / `projectSignalsOf` 都挪去了
   project-signals.ts(2026-09-29):判据本身和喂给 useMemo 的那份签名必须读同一组字段,
   摆在一个纯模块里才既漂不开、又测得到。 */

/**
 * The titlebar project strip: 日常 pinned first, then one tab per project, then「+」.
 *
 * Replaces the old two-segment 日常⇄项目 switch, which could only show ONE project at a
 * time — fine when a project switch tore everything down anyway, wrong now that several
 * projects are genuinely open (their agents keep running, their editors stay resident).
 * Width degradation is pure CSS (container queries on .titlebar); at the narrowest the
 * strip collapses to the active tab and everything moves into the「+」menu, which is why
 * that menu still lists every project.
 */
// memo:标签栏挂在 App 顶层,自己的下拉菜单/两步确认全是内部 state(memo 管不着,该开还是
// 开)。它跟着 App 每 16ms 一次的流式提交整体重渲,但 list/openIds/signals 这几个 prop
// 纯打字期间并不会变——配合调用处传入的稳定回调(见 App.tsx 的 onGoProjectStable 等),
// 这层 memo 才真的挡得住不必要的重渲染。
const ProjectTabs = memo(function ProjectTabs({
  list,
  openIds,
  signals,
  alwaysNumbers,
  numberHint,
  onGoProject,
  onOpenProject,
  onCreate,
  onOpenFolder,
  onClose,
  closeId,
  onArmClose,
  onRemove,
  onReorder
}: {
  list: ProjectList
  /** Projects with a tab on the strip (strip order). Registered-but-closed ones live in
   *  the「+」menu only. */
  openIds: readonly string[]
  signals: Record<string, ProjectSignals>
  /** 设置里的「始终显示标签编号」。 */
  alwaysNumbers: boolean
  /** 第 N 个项目的快捷键提示,拼进 title。 */
  numberHint: (i: number) => string
  onGoProject: (id: string) => void
  onOpenProject: (id: string) => void
  onCreate: () => void
  onOpenFolder: () => void
  /** 关闭项目 — take the tab away, keep it in the list. */
  onClose: (id: string) => void
  /** 此刻哪个项目的 × 正亮着「有对话在跑,仍要关闭」(null = 都没有)。**住在 App 里**,
   *  因为 leader `p d` 走的是同一条二段确认。 */
  closeId: string | null
  /** 举起 / 放下那道确认。 */
  onArmClose: (id: string | null) => void
  /** 移出列表 — forget the project entirely (from the「+」menu). */
  onRemove: (id: string) => void
  /** 拖拽排好之后的**全量**注册表顺序(含关着的项目)。 */
  onReorder: (ids: readonly string[]) => void
}) {
  const [open, setOpen] = useState(false)
  // Both × buttons are two-step confirms in place (the editor's menuConfirm idiom) — no
  // modal, because nothing on disk dies either way. Two separate keys so a pending
  // confirm on a tab can't be mistaken for one in the menu.
  //
  // ⚠️ 「关项目」那一臂(`closeId`)**住在 App 里**,从 props 传下来 —— 因为 leader 的
  //   `p d` 要按同一条状态机走:第一记把这颗按钮亮出来,第二记才真关。留在这儿的话
  //   快捷键就只能另起一套确认,而两套确认迟早会对不上。
  const [removeId, setRemoveId] = useState<string | null>(null)
  /** 待移出的那个项目里还有几条命令在跑(确认文案要点名说出来)。
   *  `null` = **还在问主进程那张 pty 表**,和「问过了,一条都没有」是两件事 —— 这一格
   *  空着装作后者,就是一个会被误读的沉默(用户在那几十毫秒里点下确认,他看到的是
   *  「没有命令在跑」,而实际上可能正跑着一次生产发布)。 */
  const [removeRunning, setRemoveRunning] = useState<string[] | null>([])
  const iconTheme = useIconTheme()
  // 横向滚动区(日常 + 项目标签)。「+」在它**外面**,所以标签再多也不用先滚到头才能建项目。
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [cut, setCut] = useState({ left: false, right: false })
  /** 「+」按钮本身 —— AnchoredPopover 的锚点(见下面菜单那段)。 */
  const addBtnRef = useRef<HTMLButtonElement | null>(null)
  // ⚠️ 这颗 `useDismiss` 只要它的**副作用**,返回的 ref **故意不挂到任何 DOM 节点上**:
  // 菜单本身已经改走 AnchoredPopover(portal 到 body + 自己的 anchor/box 双 ref 判断
  // 「点在外面」),两套「点外面关」叠在一起会互相踩——`ref.current` 若指向只包着按钮的
  // 外层 div,菜单 portal 出去之后点菜单里任何一行都会被判成「外面」,一 mousedown 就把
  // 菜单关掉(见下面 AnchoredPopover 那段的写法)。`useDismiss` 内部的 outside-click 监听
  // 靠 `ref.current &&` 短路,ref 恒为 null ⇒ 那部分自动失效,留下的三件副作用原样保留:
  //  · `coversPreview`(内部调用 `usePreviewPopoverWhile`)—— 这颗菜单向下展开进预览区,
  //     原生 WebContentsView 得让位;
  //  · `data-popover-open`(ref 计数)—— 标题栏在这期间掉 `-webkit-app-region: drag`,
  //     否则点标题栏空白处关菜单这个手势在 macOS 上会被系统的拖拽区域吃掉,见 styles.css
  //     `:root[data-popover-open] .titlebar` 那条规则的注释;
  //  · Esc 走统一取消链。
  // (2026-09-11:用户截图抓到「待办页开这个菜单,列表被待办自己的工具条盖住」——根因是
  // 这颗菜单以前直接长在 `.titlebar` 里,而 `.titlebar` 的层叠上下文封顶在 `--z-titlebar`
  // (200),待办/magit 铺满时是 `--z-modal`(500),菜单的 z-index 再高也出不去标题栏这层
  // 上限。portal 到 body 才能真正摆脱它,详见下面 AnchoredPopover 那段与 styles.css 里
  // `.picker__menu.ptabs-picker` 的注释。)
  useDismiss<HTMLDivElement>(open, () => setOpen(false), true)
  // Same `stripOrder` the Nth-project and cycle shortcuts use, so「下一个」/「第 N 个」
  // always land where the eye expects.
  const ordered = stripOrder(list.projects)
  const general = ordered.find((p) => p.kind === 'general')
  const openSet = new Set(openIds)
  const openTabs = ordered.filter((p) => p.kind !== 'general' && openSet.has(p.id))
  // 曾经在这里 `.slice(0, overflowFrom)` 硬切过——超过 8 个打开的项目,第 9 个起连标签都不
  // 渲染,只能从「+」菜单里点。那道硬切留着的理由早就跟着 2026-08-13 的另一次改动过期了:
  // 标签条自己会横向滚(见下面 `.ptabs__scroll`),装不下从来不是问题;真正的上限只剩数字
  // 快捷键(⌘1-9,日常占第 1 号),而那条已经由 `TabNum`/`MAX_NUMBERED` 自己管——超过 9 个
  // 只是没有数字徽标,标签本体照常显示、照常能点。两层上限重叠在一起,活生生把"第 9 个打开
  // 的项目"关进了永远够不着的抽屉(用户报告:「项目列表最多只能显示9个,第10个无法显示」)。
  const shown = openTabs
  const cur = list.currentProjectId
  // Every registered project, open or not — the menu is where a closed one is reopened.
  const allProjects = ordered.filter((p) => p.kind !== 'general')
  /** Is this project working right now — an agent mid-turn, or one parked waiting for you?
   *  Both mean closing would cut something off. 判据本体在模块级的 `projectBusy` 里
   *  (leader `p d` 读的是同一个,见那儿的注释)。 */
  const busyNow = (id: string): boolean => projectBusy(signals, id)
  // Reset a pending confirm whenever the strip's shape changes under it.
  // (`onArmClose` 是 App 里的 useCallback,恒定 —— 进依赖数组不会让这颗 effect 多跑。)
  useEffect(() => {
    onArmClose(null)
    setRemoveId(null)
  }, [cur, openTabs.length, allProjects.length, onArmClose])
  useEffect(() => {
    if (!open) setRemoveId(null)
  }, [open])

  // ── 横向滚动 ────────────────────────────────────────────────────────────────
  //
  // 标签条**不再被压扁**(`.ptabs__tab` 是 flex: 0 0 auto),装不下就滚 —— 原先它和右侧的
  // 用量/通知/秘书那一簇挤在同一条 47px 里,窗口一窄就是右簇直接盖在最后一个项目名上。
  //
  // 滚动条是藏起来的:一条 28px 高的标签条上,一根横滚动条比标签本身还抢眼。代价是"还有更多"
  // 没人说了,所以下面这三件事一件都不能少。

  /** ① 两端渐隐的开关。量真实的 scrollLeft / scrollWidth,不按标签个数猜。 */
  const syncCut = useCallback((): void => {
    const box = scrollRef.current
    if (!box) return
    // 1px 容差:缩放比不是整数时(macOS 上很常见)这三个数会差出零点几个像素,
    // 严格比较会让右侧渐隐在"其实已经到底"的时候一直亮着。
    const left = box.scrollLeft > 1
    const right = box.scrollLeft + box.clientWidth < box.scrollWidth - 1
    setCut((p) => (p.left === left && p.right === right ? p : { left, right }))
  }, [])

  /** ③ 切到的项目必须自己滚进视野。⌘⌥1–9 / ⌘/ 完全可以选中一个滚出去了的标签,
   *  不滚的话表现是"按了快捷键,标签条上没有任何一处高亮" —— 看起来像没生效。
   *  `id` 不给 = 当前生效的项目;给了 = 那一个(⌘/ 预览态的选中项,还没提交,不是 is-active)。 */
  const reveal = useCallback((id?: string): void => {
    const box = scrollRef.current
    const tab = box?.querySelector<HTMLElement>(
      id == null ? '.ptabs__tab.is-active' : `.ptabs__tab[data-pid="${CSS.escape(id)}"]`
    )
    if (!box || !tab) return
    // offsetLeft 要的是**相对滚动内容**的偏移 —— 靠 `.ptabs__scroll { position: relative }`
    // 让它自己当 offsetParent(见 styles.css 那条,两处是一件事)。
    const next = scrollLeftToReveal(box, { left: tab.offsetLeft, width: tab.offsetWidth })
    if (next === null) return // 已经露着 —— 一个字节都不写,免得掐掉正在跑的惯性滚动
    // `behavior: 'smooth'` 是 CSS 那张全局网**管不到**的(它压的是 animation/transition 时长),
    // 所以这里自己判 —— prefersStill() 把系统的减弱动态效果和设置里的动效档并成一个答案。
    box.scrollTo({ left: next, behavior: prefersStill() ? 'auto' : 'smooth' })
  }, [])
  /** 最后一次切项目的时刻。下面那个 ResizeObserver 据此判断"这次内容变宽是切项目引起的"。 */
  const switchedAt = useRef(0)

  // ⌘/ 按住连敲时,高亮框(project-switch-hud.tsx)在**还没提交**的标签之间挪 —— `cur` 全程不变,
  // 所以下面那颗挂在 `cur` 上的 effect 一次都不跑。2026-12-21 用户截图:框挪到一个滚出去的标签上,
  // 标签条纹丝不动,框照着那个标签的真实坐标画在了可视区外面(压在右侧用量那一簇上)。
  // 这里让预览选中项自己滚进视野;框那头跟着滚动重新量(见 HUD 的 useTabAnchorRect)。
  // 只认 `previewing`:`fading` 已经提交了,`cur` 就是它,交给下面那颗 effect。
  // (订阅只在手势期间触发重渲染 —— 平时 view 恒为 null,memo 照样挡得住 App 的流式重渲。)
  const switchView = useProjectSwitchView()
  const previewId = switchView?.phase === 'previewing' ? switchView.selectedId : null
  const previewRef = useRef<string | null>(null)
  previewRef.current = previewId
  useEffect(() => {
    // 预览结束(null)也滚一次当前项目:取消(没提交)时它可能已经被预览滚出去了,得滚回来;
    // 提交的话 `cur` 已经是那个预览项,它就在视野里,scrollLeftToReveal 返回 null,一个字节都不写。
    reveal(previewId ?? undefined)
  }, [previewId, reveal])

  useEffect(() => {
    const box = scrollRef.current
    if (!box) return
    syncCut()
    // 宽度会因为三件事变:窗口缩放、标签增减、以及**按住 ⌘⌥ 时编号浮现**(每个标签 ±16px)。
    // 后者只改内容宽度不改容器宽度,所以内容也要盯 —— 只 observe 自己会漏掉它。
    //
    // ⚠️ 编号那一档还得**重算一次滚动目标**:切项目用的就是 ⌘⌥N,于是"算目标"和"编号 0→16px
    //    的 0.16s 过渡"是同时发生的 —— 六个前置标签各 +16px,当前标签的 offsetLeft 在动画期间
    //    漂掉 96px。实测(e2e/labs/_ptabs-scroll-probe.mjs 的 S4)算出来的落点差了 114px,当前标签
    //    停在视野外一半。松开修饰键时同理往回漂,所以两个方向都要跟。
    //    只在**刚切过项目**的 600ms 内跟:否则用户自己滚去看别的标签、随手按住 ⌘ 就会被拽回来。
    const ro = new ResizeObserver(() => {
      syncCut()
      // 预览态里跟的是预览项,不是 is-active —— 否则两边各拽一次,标签条来回抖。
      if (Date.now() - switchedAt.current < 600) reveal(previewRef.current ?? undefined)
    })
    ro.observe(box)
    for (const child of Array.from(box.children)) ro.observe(child)
    box.addEventListener('scroll', syncCut, { passive: true })
    /** ② 竖向滚轮 → 横向滚动。触控板横扫本来就通,但**鼠标滚轮**在这条上什么都不做,
     *  而这条只有 28px 高,除了滚轮没别的可滚。
     *  手挂(而不是 onWheel)是必须的:React 在 root 上用 passive 监听 wheel,
     *  里面 preventDefault 只会换来一条控制台警告、页面照样跟着竖滚。 */
    const onWheel = (e: WheelEvent): void => {
      if (box.scrollWidth <= box.clientWidth) return
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return // 本来就是横扫 —— 交给浏览器自己滚
      box.scrollLeft += e.deltaY
      e.preventDefault()
    }
    box.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      ro.disconnect()
      box.removeEventListener('scroll', syncCut)
      box.removeEventListener('wheel', onWheel)
    }
  }, [syncCut, reveal, shown.length])

  useEffect(() => {
    switchedAt.current = Date.now()
    reveal()
    // 兜一发:编号那条路走的是上面的 ResizeObserver,但别的入口(「+」菜单里点一行、
    // 前缀键 SPC p N)不一定引起内容重排,只有这一发能保证它们也滚过去。
    const t = setTimeout(reveal, 280)
    return () => clearTimeout(t)
  }, [cur, shown.length, reveal])

  // ── 拖拽排序 ────────────────────────────────────────────────────────────────
  //
  // 顺序默认是「打开时间」(最后打开的在最后),这里是手动改它的地方。落到 `onReorder` 的是
  // **全量**注册表顺序:关着的项目不在标签条上,但它们在同一张表里,只按可见标签重排会把它们
  // 的位置洗掉。
  //
  // ⚠️ 日常既不能拖也不接落点 —— 它在 `stripOrder` 里钉死第一,拖到它前面去是个做不到的动作,
  //    与其让人拖完发现没动,不如它根本不亮。
  // 手势本身(dragstart/dragover/drop 的判定与那条 ref-真值/state-镜像的注意事项)在 tab-dnd.ts,
  // 会话标签(ChatTabbar)、预览标签条(App 内联)与这里共用同一份实现。
  const { dragHandlers, dragClass } = useDragReorder((moved, target, after) =>
    onReorder(moveNextTo(list.projects.map((p) => p.id), moved, target, after))
  )

  const dots = (id: string): ReactNode => {
    const s = signals[id]
    if (!s) return null
    return (
      <>
        {s.attention && <span className="ptabs__dot ptabs__dot--attention" title="有对话在等你回答" />}
        {!s.attention && s.busy && <span className="ptabs__dot ptabs__dot--busy" title="正在干活" />}
        {s.dev && <span className="ptabs__dot ptabs__dot--dev" title="开发服务器在运行" />}
      </>
    )
  }

  // 关掉/新开一个项目时,右边那几个标签**滑**过去(约定见 motion.ts 的 `useFlip`)。
  //
  // ⚠️ ref 挂在**外层** `.ptabs` 而不是 `.ptabs__scroll` —— 后者的 ref 已经被滚动那套占了,
  //    而 `useFlip` 是往下 querySelectorAll 找 `[data-flip]` 的,挂哪一层都找得到。位移量
  //    读的是 `offsetLeft`,参照系仍是 `.ptabs__scroll`(它是 position: relative),不受影响。
  const flip = useFlip<HTMLDivElement>(shown.map((p) => p.id).join('|'))
  return (
    <div className="ptabs" ref={flip}>
      {/* 滚动区里只放标签。「+」在外面 —— 它是"去别的项目 / 新建"的唯一入口,滚到哪儿都得在。 */}
      <div
        className={`ptabs__scroll${cut.left ? ' is-cut-start' : ''}${cut.right ? ' is-cut-end' : ''}`}
        ref={scrollRef}
      >
      {general && (
        <button
          type="button"
          // data-pid:reveal(id) 按它找预览态的选中项。日常没有 data-flip(它不参与 FLIP),
          // 所以另起一个两边都挂的属性,不借 data-flip。
          data-pid={general.id}
          className={`ptabs__tab ptabs__tab--daily${cur === general.id ? ' is-active' : ''}`}
          onClick={() => onGoProject(general.id)}
          title={`日常工作台 — 建文件、整理笔记、答疑、排查${numberHint(0)}`}
          aria-keyshortcuts={tabKeyShortcut(0, 'project')}
        >
          {/* 日常永远是第 1 号 —— 它在 stripOrder 里钉在最前面,选第 N 个项目的快捷键
              数的就是这个顺序。 */}
          <TabNum i={0} fam="project" always={alwaysNumbers} className="tabnum ptabs__num" />
          <span className="ptabs__ico" aria-hidden="true"><IconSunGlyph /></span>
          <span className="ptabs__label">日常</span>
          {dots(general.id)}
        </button>
      )}
      {shown.map((p, i) => (
        <span
          key={p.id}
          data-flip={p.id}
          data-pid={p.id}
          className={`ptabs__tab${cur === p.id ? ' is-active' : ''}${dragClass(p.id)}`}
          // 整个标签(不是里面的按钮)当拖动把手 —— 按钮嵌套在里面,单击照常走 onClick,
          // 只有真的拖起来才进 drag。
          {...dragHandlers(p.id)}
        >
          {/* 日常占了第 1 号,所以这里从 2 数起(i + 1 的 0 起序号)。 */}
          <button
            type="button"
            className="ptabs__pick"
            onClick={() => onGoProject(p.id)}
            title={`${p.dir}${numberHint(i + 1)}`}
            // ⚠️ 可访问名必须**显式写出来**,不能靠 `.ptabs__label` 里的文字:窄窗口下
            //    `@container titlebar (max-width: 700px)` 会把非当前标签的名字 display:none,
            //    而 display:none 的文字**不进可访问名** —— 于是标签只剩一个编号,读屏软件念出
            //    "按钮 3",语音控制也没有词可说。名字在不在屏幕上,可访问名都得在。
            aria-label={`项目 ${p.name}`}
            aria-keyshortcuts={tabKeyShortcut(i + 1, 'project')}
          >
            <TabNum i={i + 1} fam="project" always={alwaysNumbers} className="tabnum ptabs__num" />
            <span className="ptabs__ico themed-ico" aria-hidden="true">
              <span className="ptabs__ico-theme">{iconTheme.folder(p.name, p.kind === 'opened')}</span>
              <IconCartridgeGlyph className="ptabs__ico-alt" open={p.kind === 'opened'} />
            </span>
            <span className="ptabs__label">{p.name}</span>
            {dots(p.id)}
          </button>
          {closeId === p.id ? (
            <button
              type="button"
              className="ptabs__confirm"
              title="这个项目还有对话在进行中,关闭会中断它(对话记录会保留,重新打开可以接着聊)"
              onClick={() => {
                onArmClose(null)
                onClose(p.id)
              }}
            >
              有对话在跑,仍要关闭
            </button>
          ) : (
            <button
              type="button"
              className="ptabs__close"
              aria-label="关闭这个项目"
              title="关闭项目(仍留在项目列表里)"
              // Closing is cheap and reversible — the project stays in the list and its
              // conversations are kept — so an idle project closes on ONE click. The
              // two-step confirm is reserved for the case where it actually costs
              // something: an agent working right now, whose CLI subprocess gets killed.
              onClick={() => {
                if (busyNow(p.id)) onArmClose(p.id)
                else onClose(p.id)
              }}
            >
              ×
            </button>
          )}
        </span>
      ))}
      </div>
      <div className="ptabs__more picker">
        <button
          ref={addBtnRef}
          type="button"
          className="ptabs__add"
          onClick={() => setOpen((v) => !v)}
          title="新建项目 / 打开文件夹 / 切换到其他项目"
          aria-label="项目菜单"
          aria-haspopup="menu"
          aria-expanded={open}
        >
          +
        </button>
        {/* AnchoredPopover(2026-09-11 起,原来是长在 `.ptabs` 里的一个普通 div)——
            portal 到 body 才躲得开 `.titlebar` 自己的层叠上下文,详情见上面 addBtnRef
            那段注释和 styles.css 的 `.picker__menu.ptabs-picker`。`align="right"` 照抄
            以前 `.ptabs .picker__menu { left:auto; right:0 }` 的意思:右缘对齐「+」按钮。 */}
        {open && addBtnRef.current && (
          <AnchoredPopover
            anchor={addBtnRef.current}
            onClose={() => setOpen(false)}
            className="picker__menu picker__menu--anchored ptabs-picker"
            align="right"
            role="menu"
          >
            <div className="picker__menu-title">项目</div>
            <button
              type="button"
              className="picker__opt"
              onClick={() => {
                onCreate()
                setOpen(false)
              }}
            >
              <span className="picker__opt-name">
                <span className="themed-ico" aria-hidden="true">
                  <span className="ptabs__ico-theme">{iconTheme.folder('', false)}</span>
                  <IconCartridgeGlyph className="ptabs__ico-alt" open={false} />
                </span>
                新建项目
              </span>
              <span className="picker__opt-desc">在 Selena 里新建一个空项目文件夹</span>
            </button>
            <button
              type="button"
              className="picker__opt"
              onClick={() => {
                onOpenFolder()
                setOpen(false)
              }}
            >
              <span className="picker__opt-name">
                <span className="themed-ico" aria-hidden="true">
                  <span className="ptabs__ico-theme">{iconTheme.folder('', true)}</span>
                  <IconCartridgeGlyph className="ptabs__ico-alt" open={true} />
                </span>
                打开文件夹…
              </span>
              <span className="picker__opt-desc">用你电脑上已有的项目目录(仅你选中的目录会被授权)</span>
            </button>
            <div className="modes__divider" />
            {allProjects.length === 0 && (
              <div className="picker__opt-desc" style={{ padding: '4px 10px' }}>还没有项目</div>
            )}
            {/* EVERY registered project, open or closed — this menu is where a closed one
                is reopened, and at narrow widths it's also the only way to reach an open
                project whose tab has collapsed. Two distinct states, because「当前」and
                「已打开」are different things once a project can be open in the background:
                a lone ✓ couldn't say which. */}
            {allProjects.map((p) => {
              const isOpen = openSet.has(p.id)
              // ⚠️ 不叫 `sig` —— 这个仓库里 `sig` 恒指**按键签名**(eventSignature/leaderSig),
              //    在这儿复用那个名字会让读者以为这行跟快捷键有关。
              const projSig = signals[p.id]
              return (
                <Fragment key={p.id}>
                <div className={`picker__row${p.id === cur ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    className="picker__opt"
                    // ⚠️ 「已关闭」不再靠这颗 title 才能被看见 —— 原生 tooltip 是浏览器
                    // 自己画的浮层,不进我们的 z-index 层级表,展开时会整个盖住下面几行
                    // (2026-09-11 用户截图抓到:待办页开这个菜单,tooltip 把项目列表遮住)。
                    // 状态改成常驻的 picker__state 徽标(和「当前」「已打开」同一路),
                    // 这里的 title 只留「路径」这一件事,顶多单行,不再需要那句换行的
                    // reopen 说明。
                    title={p.dir}
                    onClick={() => {
                      onOpenProject(p.id)
                      setOpen(false)
                    }}
                  >
                    <span className="picker__opt-name">
                      <span className="themed-ico" aria-hidden="true">
                        <span className="ptabs__ico-theme">{iconTheme.folder(p.name, p.kind === 'opened')}</span>
                        <IconCartridgeGlyph className="ptabs__ico-alt" open={p.kind === 'opened'} />
                      </span>
                      {p.name}
                      {p.id === cur ? (
                        <span className="picker__state picker__state--current">当前</span>
                      ) : isOpen ? (
                        <span className="picker__state">已打开</span>
                      ) : (
                        <span className="picker__state picker__state--closed">已关闭</span>
                      )}
                    </span>
                    <span className="picker__opt-desc">{p.dir}</span>
                  </button>
                  {removeId === p.id ? (
                    <button
                      type="button"
                      className="picker__confirm"
                      onClick={() => {
                        setRemoveId(null)
                        // A 'managed' project's folder lives under userData, where the user
                        // has no way back to it once it's off the list — reveal it on the
                        // way out (BEFORE removal: afterwards main can't resolve the id).
                        if (p.kind === 'managed') window.api.fs.reveal('.', p.id)
                        onRemove(p.id)
                        setOpen(false)
                      }}
                    >
                      {p.kind === 'managed' ? '移出并显示文件夹' : '确认移出'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="picker__remove"
                      aria-label="从项目列表移出"
                      title="从项目列表移出(不会删除文件)"
                      onClick={() => {
                        setRemoveId(p.id)
                        setRemoveRunning(null)
                        // 真相在主进程那张 pty 表里 —— 问它,别猜。
                        void window.api.terminal
                          .list(p.id)
                          .then((ts) => setRemoveRunning(ts.filter((t) => t.commandId).map((t) => t.label ?? '')))
                          .catch(() => setRemoveRunning([]))
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
                {/* 移出是这颗菜单里**唯一不可撤销**的一步,所以它的代价必须**看得见**。
                    以前这几句全挤在确认按钮的 `title` 里 —— 原生 tooltip 不进我们的 z-index
                    表、展开时盖住下面几行(同一个坑 2026-09-11 已经为「已关闭」徽标改过一次,
                    见上面 picker__opt 的 title 那段注释),而且要 hover 停住一秒才看得到:
                    一句「这个项目的对话会被删除」藏在那儿,等于没说。 */}
                {removeId === p.id && (
                  <div className="picker__warn" role="status">
                    {projSig && (projSig.busyTabs > 0 || projSig.attentionTabs > 0) && (
                      <div className="picker__warn-row picker__warn-row--alert">
                        ⚠ {[projSig.busyTabs > 0 ? `${projSig.busyTabs} 条对话在跑` : '', projSig.attentionTabs > 0 ? `${projSig.attentionTabs} 条在等你回答` : '']
                          .filter(Boolean)
                          .join('、')}
                        ,移出会中断
                      </div>
                    )}
                    {/* 移出会静默杀掉这个项目所有 pty。回收资源是对的,但**必须先说出来** ——
                        里面可能有一次正在跑的生产发布。`null` = 还没问到主进程那张表:
                        这一格不能空着装作「没有命令在跑」,那正是会被误读的那种沉默。 */}
                    {removeRunning === null ? (
                      <div className="picker__warn-row picker__warn-row--muted">正在确认有没有命令在跑…</div>
                    ) : (
                      removeRunning.length > 0 && (
                        <div className="picker__warn-row picker__warn-row--alert">
                          ⚠ {removeRunning.length} 条命令在跑,会被停掉:{removeRunning.join('、')}
                        </div>
                      )
                    )}
                    {/* 这两句以前写在同一行里,字面上互相打架(「聊天记录一个字节都不会动」
                        紧跟着「这个项目的对话会被删除」),而且 `:${p.dir}` 就贴在「会被删除」
                        后面 —— 读起来像是要删那个文件夹。它们说的是两个不同的东西,拆开各占一行。 */}
                    {projSig && projSig.tabCount > 0 && (
                      <div className="picker__warn-row">{projSig.tabCount} 条对话标签会从 Selena 消失</div>
                    )}
                    {/* 「会消失」和「找得回来」是**代价**和**退路**,不是一句话的两半 ——
                        用 `;` 把它们串起来正是旧文案让人读岔的那个写法。退路压成 muted:
                        先看见代价,再看见"不至于没救",顺序不能反。 */}
                    <div className="picker__warn-row picker__warn-row--muted">
                      磁盘上的记录还在 —— 重新加回这个文件夹,能从「历史对话」里找回来
                    </div>
                    <div className="picker__warn-row picker__warn-row--muted">文件夹本身不动:{p.dir}</div>
                  </div>
                )}
                </Fragment>
              )
            })}
          </AnchoredPopover>
        )}
      </div>
    </div>
  )
})

/**
 * 手打地址框前面那颗 ▾ —— 这个项目工具条上**已经在跑、已经探到监听地址**的那些命令,
 * 挑一个直接载入这一格。
 *
 * 存在的理由:2026-09-23 用户原话——「预览页面目前只能加载新建的 html 文件,无法打开
 * 已经打开的端口」。自动嗅探(main/dev-url.ts)成功时会自己开 tab,不需要这颗按钮;它服务
 * 的是"嗅探没触发到**这一格**"的场景 —— 比如这一格是新开的、或者之前载的是别的地址,
 * 用户想换回某条已经在跑的服务,又不想去翻终端里那行地址再手打一遍。
 *
 * 数据源是 `terminal.list`(main 那张 pty 表的原样回包,`TermInfo.url`)加 `preview.listPorts`
 * (cwd 在项目里的本机监听进程,见 {@link PortItem}),不是另起一份状态:长跑命令随时可能起停,
 * 缓存会读到过期的端口号,所以跟 HtmlPicker 一样——**每次打开都重新拉**。
 *
 * 选中之后直接调 `onPick(url)` 走 `openManualUrl` 那条闸(仍然过 parseManualPreviewUrl),
 * 不是自己再拼一条 patchTab —— 端口选择器不该有第二份"怎么把地址装进预览格"的逻辑。
 */
/**
 * 选择器里的一项。两个来源:
 *  · 工具条 pty(`terminal.list` 的 `TermInfo.url`)—— 名字是那条命令的 label;
 *  · 2026-12-03 起再加 `preview.listPorts`:cwd 在项目目录里的本机监听进程,补 agent 后台起的、
 *    外部终端起的那些。名字是进程名(+ 子目录)。
 * 同一个端口两边都报时**只留 pty 那条** —— 它带命令名,比 `node` 好认。
 */
interface PortItem {
  key: string
  url: string
  name: string
}

function portOfUrl(url: string): string {
  try {
    return new URL(url).port
  } catch {
    return ''
  }
}

function PortPicker({ projectId, onPick }: { projectId: string; onPick: (url: string) => void }) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<PortItem[] | null>(null)
  const ref = useDismiss<HTMLSpanElement>(open, () => setOpen(false), true)

  useEffect(() => {
    if (!open) return
    let alive = true
    setItems(null)
    void Promise.all([
      window.api.terminal.list(projectId),
      // 探测失败不该连累 pty 那半边 —— 它是"顺手多列几项"的辅助。
      window.api.preview.listPorts(projectId).catch(() => [])
    ]).then(([terms, ports]) => {
      if (!alive) return
      const fromPty: PortItem[] = terms.flatMap((t) =>
        t.url ? [{ key: t.termId, url: t.url, name: t.label || t.commandId || t.termId }] : []
      )
      const seen = new Set(fromPty.map((p) => portOfUrl(p.url)))
      const fromProbe: PortItem[] = ports
        .filter((p) => !seen.has(String(p.port)))
        .map((p) => ({
          key: `pid:${p.pid}:${p.port}`,
          url: p.url,
          name: p.cwdRel ? `${p.command} · ${p.cwdRel}` : p.command
        }))
      setItems([...fromPty, ...fromProbe])
    })
    return () => {
      alive = false
    }
  }, [open, projectId])

  return (
    <span className="picker portpick" ref={ref}>
      <button
        type="button"
        className="pane__header-btn portpick__btn"
        title="挑一个已经在跑、探到端口的命令载入"
        aria-label="选择已探到的端口"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        ▾
      </button>
      {open && (
        <div className="picker__menu portpick__menu">
          {items === null ? (
            <div className="picker__menu-title">扫描中…</div>
          ) : items.length === 0 ? (
            <div className="picker__menu-title">这个项目目录下没有探到在监听的服务 —— 在工具条上跑一条带端口的命令</div>
          ) : (
            items.map((t) => (
              <button
                key={t.key}
                type="button"
                className="picker__opt"
                title={t.url}
                onClick={() => {
                  onPick(t.url)
                  setOpen(false)
                }}
              >
                <span className="picker__opt-name portpick__name">{t.name}</span>
                <span className="picker__opt-desc portpick__meta">{t.url.replace(/^https?:\/\//, '')}</span>
              </button>
            ))
          )}
        </div>
      )}
    </span>
  )
}

/**
 * 「载入最新产物」旁边那颗 ▾ —— 最近改动的几个 html,挑一个载入。
 *
 * 为什么需要它:那颗主按钮只认 mtime 最大的一个。扫描范围从"顶层一层"扩到整棵树之后
 * 候选一下子多了(mockups/、dist/、report/…),而"最新"经常不是你想看的那个 ——
 * 想回头比一版旧稿,主按钮给不出任何路径。
 *
 * ⚠️ `coversPreview` 必须传 true。右侧预览是原生 WebContentsView,永远画在 HTML 之上
 * (preview-popover.ts 头注),而这颗菜单正是**向下展开进预览区**的 —— 不让位的话它会被
 * 从上边缘整个盖掉,表现是"点了没反应"。
 *
 * 每次打开都重新拉:文件是 AI 现场在写的,缓存下来只会让你看着一张过期的表。
 */
function HtmlPicker({ projectId, onPick }: { projectId: string; onPick: (rel: string) => void }) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<Array<{ rel: string; mtimeMs: number }> | null>(null)
  const ref = useDismiss<HTMLSpanElement>(open, () => setOpen(false), true)

  useEffect(() => {
    if (!open) return
    let alive = true
    setItems(null)
    void window.api.preview.listHtml(projectId, 8).then((r) => {
      if (alive) setItems(r)
    })
    return () => {
      alive = false
    }
  }, [open, projectId])

  return (
    <span className="picker htmlpick" ref={ref}>
      <button
        type="button"
        className="pane__header-btn htmlpick__btn"
        title="挑一个 html 载入(最近改动的几个)"
        aria-label="选择要载入的 html"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        ▾
      </button>
      {open && (
        <div className="picker__menu picker__menu--down htmlpick__menu">
          {items === null ? (
            <div className="picker__menu-title">扫描中…</div>
          ) : items.length === 0 ? (
            <div className="picker__menu-title">工作区(含子目录)里没找到 .html</div>
          ) : (
            items.map((f) => (
              <button
                key={f.rel}
                type="button"
                className="picker__opt"
                title={f.rel}
                onClick={() => {
                  onPick(f.rel)
                  setOpen(false)
                }}
              >
                {/* 路径倒过来显示:文件名在前(那是认人的部分),目录降级成注脚 —— 一列
                    `.../index.html` 里,唯一有区分度的恰恰是被省略号咬掉的那头。 */}
                <span className="picker__opt-name htmlpick__name">{f.rel.split('/').pop()}</span>
                <span className="picker__opt-desc htmlpick__meta">
                  {/* 根目录下的文件写「根目录」而不是一个孤零零的 `.` —— 那个点在一列
                      真路径中间读起来像渲染坏了(截图里就是这个观感)。 */}
                  <span className="htmlpick__dir">
                    {f.rel.includes('/') ? f.rel.slice(0, f.rel.lastIndexOf('/')) : '根目录'}
                  </span>
                  <span className="htmlpick__time">{relTime(f.mtimeMs)}</span>
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </span>
  )
}

// AttachMenu/FileSearch/ModelPicker 搬进了 chat-views.tsx(P3-2 第 6 刀 cluster E1,composer 那
// 一行的界面原子,见那边的头注)——AttachMenu/ModelPicker 下面 Composer 还要用,原样 import
// 回来;FileSearch 只服务已经搬走的 AttachMenu 自己,不用再导出。

// useMainAccounts/AccountChip/McpChip 搬进了 chat-views.tsx(P3-2 第 6 刀 cluster E1)——
// AccountChip/McpChip 下面 Composer 还要用,原样 import 回来;`useMainAccounts` 这边也要
// (顶栏那颗 pill 和「默认」模型行都问它,见 `resolvedMainAccount`/`boundAccount`)。

/**
 * 标题栏的「布局」—— 一颗图标按钮 + 一块浮层,管四块面板的显隐(2026-11-04 合并)。
 *
 * 之前是「三颗预设(带字)+ 四颗面板开关」七枚并排,两组说的是同一份状态,约 300px。
 * 现在:按钮只画一枚图标(此刻的布局,`IconLayout` 现算),点开的浮层分两段 ——
 *   ① 预设(表在 shared/layouts.ts):名字、说明、此刻绑的键;点一条**就收摊**。
 *   ② 四块面板(表在 shared/panels.ts):各自的开关;点了**不收**,方便连着调几块。
 *
 * ⚠️ 两段收不收刻意不同:预设一按整屏重排,浮层还盖着就挡住了刚摆好的东西;开关是
 *    "把这块收掉、再把那块打开"的微调,每点一下就收起来等于逼人反复点开。
 * ⚠️ 「自定」不是一种可选项,是一种**状态**:只出现在按钮的 tooltip / 可访问名上,不进浮层的
 *    预设列表。列一条「自定」的话,人会问"点它会怎样"—— 答案是"什么都不会"。
 * ⚠️ 四颗开关的 aria-label 原样沿用它们在标题栏时的那几个(项目工具条 / 底部终端 / 对话历史 /
 *    展开预览·收起预览):几十支 e2e 探针按这几个名字找,经 e2e/harness.mjs 的
 *    `clickPanelToggle` 先打开浮层再点。可见文字用 PANELS 表里的全名。
 * ⚠️ 按钮上挂着 `data-panel-<id>`:探针要读"某块开着没"又不想为此打开浮层(浮层一开右侧
 *    原生预览就让位,会扰动被测现场),读这几个属性即可(`panelOpen`,同在 harness.mjs)。
 */
function LayoutPicker({
  panelsOpen,
  onApply,
  onToggle,
  hintFor
}: {
  panelsOpen: Record<PanelId, boolean>
  onApply: (next: Record<PanelId, boolean>) => void
  onToggle: (id: PanelId) => void
  /** 这条动作此刻绑在哪记键上(直接键优先,没有就画前缀路径)。空串 = 一个都没绑。 */
  hintFor: (action: KeybindAction) => string
}) {
  const [open, setOpen] = useState(false)
  const cur = matchLayout(panelsOpen)
  const btnRef = useRef<HTMLButtonElement>(null)
  const close = (): void => {
    setOpen(false)
    btnRef.current?.focus()
  }
  // 第三个参数 true:它在标题栏、向**下**展开进右侧那块原生预览视图,得让位(同项目标签条那颗)。
  // 第四个 = 按 Esc 时把焦点还给触发按钮(同 ModeButton)。
  const dismissRef = useDismiss<HTMLDivElement>(open, () => setOpen(false), true, close)
  const openNames = PANELS.filter((p) => panelsOpen[p.id]).map((p) => p.label)
  const state = cur ? `${cur.label}(${cur.hint})` : `自定 —— ${openNames.length ? `开着:${openNames.join('、')}` : '四块全收'}`
  const panelAttrs = Object.fromEntries(PANELS.map((p) => [`data-panel-${p.id}`, panelsOpen[p.id] ? '1' : '0']))
  return (
    <div
      className="layoutpick"
      ref={dismissRef}
      onKeyDown={(e) => menuNavKeyDown(e, [{ sel: '.layoutpick__menu .picker__opt', axis: 'col' }])}
    >
      <button
        className={`titlebar__icon-btn layoutpick__btn${open ? ' is-active' : ''}`}
        type="button"
        ref={btnRef}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`布局:${state}`}
        aria-label={`布局:${cur ? cur.label : '自定'}`}
        {...panelAttrs}
        onClick={() => setOpen((v) => !v)}
      >
        <IconLayout open={panelsOpen} />
      </button>
      {open && (
        <div className="picker__menu layoutpick__menu" role="menu" aria-label="布局">
          <div className="picker__menu-title">预设</div>
          {LAYOUTS.map((l) => {
            const hint = hintFor(l.action)
            const active = cur?.id === l.id
            return (
              <button
                key={l.id}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={`picker__opt layoutpick__opt${active ? ' is-active' : ''}`}
                onClick={() => {
                  onApply(l.open)
                  close()
                }}
              >
                <span className="layoutpick__ico">
                  <IconLayoutPreset id={l.id} />
                </span>
                <span className="layoutpick__body">
                  <span className="layoutpick__row">
                    <span className="picker__opt-name">{l.label}</span>
                    {hint && <span className="layoutpick__key">{hint}</span>}
                  </span>
                  <span className="picker__opt-desc">{l.hint}</span>
                </span>
              </button>
            )
          })}
          <div className="layoutpick__sep" role="separator" />
          <div className="picker__menu-title">面板</div>
          {PANELS.map((p) => {
            const on = panelsOpen[p.id]
            const hint = hintFor(p.action)
            return (
              <button
                key={p.id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                aria-label={PANEL_TOGGLE_ARIA[p.id](on)}
                className={`picker__opt layoutpick__opt layoutpick__opt--panel${on ? ' is-on' : ''}`}
                title={`${on ? '收起' : '展开'}${p.label}`}
                onClick={() => onToggle(p.id)}
              >
                <span className="layoutpick__ico">
                  <PanelGlyph id={p.id} filled={on} />
                </span>
                <span className="layoutpick__row layoutpick__body">
                  <span className="layoutpick__panel-name">{p.label}</span>
                  {hint && <span className="layoutpick__key">{hint}</span>}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** 四颗开关的可访问名 —— 原样沿用它们还在标题栏时的那几个(理由见 LayoutPicker 头注)。
 *  右侧那颗随状态变,也是从前就这样。 */
const PANEL_TOGGLE_ARIA: Record<PanelId, (on: boolean) => string> = {
  toolbar: () => '项目工具条',
  terminal: () => '底部终端',
  history: () => '对话历史',
  right: (on) => (on ? '收起预览' : '展开预览')
}

/** 一块面板的图标:开着填实那条边、关着只画分隔线(和它们在标题栏时同一枚)。 */
function PanelGlyph({ id, filled }: { id: PanelId; filled: boolean }) {
  switch (id) {
    case 'toolbar':
      return <IconPanelTop filled={filled} />
    case 'terminal':
      return <IconPanelBottom filled={filled} />
    case 'history':
      return <IconPanelLeft filled={filled} />
    case 'right':
      return <IconPanelRight filled={filled} />
  }
}

// EffortSlider/SendStopButton/SendIcon/StopIcon 搬进了 chat-views.tsx(P3-2 第 6 刀 cluster E1)——
// SendStopButton 下面 Composer 还要用,原样 import 回来;EffortSlider/SendIcon/StopIcon 只服务
// 已经搬走的 ModelPicker/SendStopButton 自己,不用再导出。

/**
 * 会话区视口顶边此刻压着的是**哪一格**,以及那一格相对顶边偏了多少。
 *
 * ⚠️ 「我读到哪儿了」**不能记成 scrollTop**。她还在说话时,末尾那条一直在长高,而它的开头
 *    往往就在你视口**上方** —— 同一个像素值过几秒指向的已经是更早的内容。用户 2026-08-31
 *    报的正是这个:「离开时在 B,切回来显示的是 A(更早的位置)」。记成「哪一条消息 + 偏了
 *    几像素」之后,上方内容怎么长高、图片什么时候加载完,指的都还是同一句话。
 *
 * ⚠️ 只认**活跃那份**时间线(`data-focus-region="chat"`):藏起来的那几份也在同一个滚动容器
 *    里,rect 全是 0(见 `.chat__body` 那段注释)—— 不筛的话二分会掉进一堆 0 里。
 *
 * 行在文档流里自上而下 ⇒ `rect.bottom` 单调递增 ⇒ 二分。一次滚动事件只读 log₂N 个 rect,
 * 和会话导航条那套心跳(watchPark)同一个量级 —— 实测 500 行的对话读 9 个 rect、
 * **0.078ms**(而且是每次都先弄脏布局量的),挂在每帧一次的滚动事件上不用犹豫。
 */
function chatAnchor(el: HTMLElement): { row: string; delta: number } | null {
  const rows = el.querySelectorAll<HTMLElement>('.chat__log[data-focus-region="chat"] .chat__row')
  if (!rows.length) return null
  const viewTop = el.getBoundingClientRect().top
  let lo = 0
  let hi = rows.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (rows[mid]!.getBoundingClientRect().bottom > viewTop) hi = mid
    else lo = mid + 1
  }
  const row = rows[lo]!
  const id = row.dataset['row']
  return id ? { row: id, delta: chatRowDelta(el, row) } : null
}

/**
 * 那一格的顶边在视口顶边下方多少(渲染空间)。
 *
 * 不算它自己的位移:刚挂上的格要从下方 3px 飘上来(styles.css 的 `tl-in`),切标签时满屏都在飘。
 * 连那 3px 一起量,等它飘完就偏了 3px。
 */
function chatRowDelta(el: HTMLElement, row: HTMLElement): number {
  const at = row.getBoundingClientRect().top - el.getBoundingClientRect().top
  const moved = getComputedStyle(row).transform
  return moved && moved !== 'none' ? at - new DOMMatrixReadOnly(moved).m42 * renderZoomOf(el) : at
}

const chatRowOf = (el: HTMLElement, id: string): HTMLElement | null =>
  id ? el.querySelector<HTMLElement>(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${CSS.escape(id)}"]`) : null

/** 眼前这一屏记成一条 `ChatScrollMemo`。 */
function chatMemo(el: HTMLElement): ChatScrollMemo {
  const at = chatAnchor(el)
  return { row: at?.row ?? '', delta: at?.delta ?? 0, top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }
}

/** 从记账到现在,那一格往下的内容长高了多少(本地空间)。那一格不在 DOM 里就是 Infinity。 */
function chatBelow(el: HTMLElement, memo: ChatScrollMemo): number {
  const row = chatRowOf(el, memo.row)
  if (!row) return Infinity
  const gap = el.scrollHeight - el.scrollTop - el.clientHeight
  return gap - memo.gap - (chatRowDelta(el, row) - memo.delta) / renderZoomOf(el)
}

/**
 * 从记账到现在,那一格上方的内容变了多高,滚动位置就跟着挪多少 —— 人(和惯性)滚掉的那一截原样留着。
 *
 * 和 `applyChatAnchor` 差在这儿:那个是摆回记账时的位置,滚动还没停的话等于把这几格惯性撤销掉。
 *
 * @param paged 这一阵里按过翻屏键,往哪边翻的(0 = 没有)。逆着它滚的不算数:惯性由 `wheelDeaf` 拦着,
 *              这里收拾的是按键那一刻已经在路上、没拦住的那一格。
 */
function carryChatAnchor(el: HTMLElement, memo: ChatScrollMemo, paged: 1 | -1 | 0): void {
  const row = chatRowOf(el, memo.row)
  if (!row) return
  const rolled = el.scrollTop - memo.top
  const grew = rolled + (chatRowDelta(el, row) - memo.delta) / renderZoomOf(el)
  // 总高缩得比人停的地方还矮时,浏览器先把 scrollTop 夹到新的底上:那一截不是滚掉的。
  const clamped = grew < 0 && rolled < 0 && el.scrollHeight - el.scrollTop - el.clientHeight <= 1
  const to = memo.top + grew + (clamped || rolled * paged < 0 ? 0 : rolled)
  if (Math.abs(to - el.scrollTop) > 0.5) el.scrollTop = to
}

/**
 * 把视口挪回「那一格在顶边下方 `delta` 像素」处。
 *
 * @returns `null` = 那一格还没进 DOM(被常驻集淘汰过、正在重新挂);否则是**还差多少像素**
 *          —— 下面的内容还没长够时浏览器会把 scrollTop 夹住,那时返回正数,待办要继续重试。
 */
function applyChatAnchor(el: HTMLElement, memo: { row: string; delta: number }): number | null {
  const row = chatRowOf(el, memo.row)
  if (!row) return null
  // ⚠️ **两个 rect 之差要按缩放折一下**(2026-09-09):`memo.delta` 和这两个 rect 都在
  //    **渲染空间**,而 `scrollTop` 是容器的**本地空间** —— 对话双指轻点放大之后
  //    (`.chat__body` 上挂 `transform: scale`)两者差一个倍率,不折的话"切回这条对话,停在
  //    上次读到的
  //    地方"会多滚 50%。整段坐标系背景在 render-zoom.ts 文件头;同一形状的另一处在
  //    point.ts 的 scrollByRendered。缩放为 1 时 renderZoomOf 返回 1,这一下是恒等式。
  const z = renderZoomOf(el)
  const want = el.scrollTop + (chatRowDelta(el, row) - memo.delta) / z
  el.scrollTop = want
  // 还差多少 —— 也换回渲染空间报出去(调用方拿它和像素阈值比)。
  return (want - el.scrollTop) * z
}

/**
 * 「回到最新」角标上的数字 = AI 又开口说了几段(kind==='assistant')。
 *
 * 刻意**不数**工具卡/思考块/小结:一轮活儿能蹦出几十条那样的条目,角标一路飙到「37」
 * 对用户没有任何意义,只剩噪音。用户在意的是「我不在的时候她又说了什么」。
 */
function saidCount(items: readonly ChatItem[]): number {
  let n = 0
  for (const it of items) if (it.kind === 'assistant') n++
  return n
}

/** 「回到最新」的下箭头 —— 与发送键同一档:线宽 2 配整数坐标(见 SendIcon 的注释)。 */
function JumpDownIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 3v10M8 13l-3.5-3.5M8 13l3.5-3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ── C1/C3/C5/C6 UI helpers ──────────────────────────────────────────────────

// trimNum/formatTokens 搬进了 chat-views.tsx(P3-2 第 1 刀,见那边的头注)——最早还留着
// import,喂给当时还在这儿的 StatusBar;StatusBar 自己也搬过去了(第 6 刀),这儿现在
//连 import 都不用留了。

// formatCost/currentActivity/ContextGauge/useElapsedSec/
// COMPACT_DONE_HOLD_MS/useCompactBar/StatusBar 搬进了 chat-views.tsx(P3-2 第 6 刀 cluster E1,
// 见那边的头注)—— ContextGauge/StatusBar 下面 Composer(还在这个文件里,等 cluster E2 才搬)
// 还要用,原样 import 回来。

// PlanView 搬进了 plan-review.tsx(2026-11-19,和它的按块评论层住在一起,也好单独测)。

// ⚠️ 这里原来有 `TodoPanel` —— 浮动步骤清单那块 `<details>`(自带「步骤清单 3/7」的
//    折叠头)。A 组删掉:清单进了会话导航条,折叠头的活由横条上那一格进度环 + 点开的
//    浮层接手,再套一层 <details> 就是「点开浮层还要再点一次才看得见」。
//    列表本体(`<TodoList>`)没动,横条的浮层和时间线里的 `.todoblock` 都还用它。

// ── S5: editor drawer (VSCode-style file tree + Monaco) ───────────────────────

/** Rotating disclosure chevron for tree folders (VSCode-style). */

// prettyToolName/ToolIoBox/CLAMP_MAX/snapToLine/ClampBody/ToolChatItem/ChatProjectDir/
// useFileDragStart/SubagentTranscript/ToolItem/buildToolDetail/ToolDetailModal/TodoList/
// subtaskStatusLabel/SubtaskList 搬进了 chat-views.tsx(P3-2 第 1 刀,见那边的头注)——
// ChatProjectDir/useFileDragStart/ToolItem/buildToolDetail/ToolDetailModal/TodoList/
// SubtaskList 这几个下面还要用,原样 import 回来,不重复定义第二遍。

// RewindMenu(+ RewindAction 类型)搬进了 chat-views.tsx(P3-2 第 3 刀)—— 之前(fae1187)
// 说这颗要等 useDismiss 本身的家搬定才能搬,是误判:App.tsx 本地那份 useDismiss 跟
// use-dismiss.ts 那份逐字节相同,只是没跟着 P2-3 迁过来;上面已经把 App.tsx 那份换成
// import 了,RewindMenu 直接原样搬,不留在这儿。原来紧挨着这段代码上方还有一段孤儿的
// UserBubbleBody 文档注释(上一刀没删干净),这刀顺手清掉了。

// watchPark/chatVirtualSnapshots/TurnHud 一族(A 组:会话导航条,含 TurnHudPop/
// TurnHudPopBody/TurnFileList/TurnHudRing)搬进了 chat-views.tsx(P3-2 第 4 刀,见那边的
// 头注,含 chatVirtualSnapshots 为什么没有跟着这刀收进 useChatVirtualization hook 的
// narrowing 披露)——当时 TurnHud/chatVirtualSnapshots/CHAT_ROW_SETTLE_FRAMES/
// ChatSectionView 下面还要用,原样 import 回来;第 8 刀(cluster F)ChatTimeline 跟着
// 搬走之后,chatVirtualSnapshots/CHAT_ROW_SETTLE_FRAMES/ChatSectionView 在 App.tsx 里
// 已经没有读者了,这次一并从 import 里摘掉——只剩 TurnHud 还在 App 的渲染树里用。

// UserTurnBubble/CountUpTokens/ChatBubble(连同它俩用的 MD_REHYPE/MD_REMARK/
// MD_COMPONENTS/CodeBlock)搬进了 chat-views.tsx(P3-2 第 5 刀,见那边的头注)——当时
// UserTurnBubble/ChatBubble 下面 ChatTimeline 还要用,原样 import 回来;第 8 刀
// ChatTimeline 本身也搬进 chat-views.tsx 之后,App.tsx 不再直接引用这两个,一并摘掉。

// ComposerDraft/ComposerApi/ResendConfirm/Composer 搬进了 chat-views.tsx(P3-2 第 7 刀
// cluster E2,见那边的头注)—— ComposerDraft/ComposerApi/Composer 下面 App 自己还要用
// (draftsRef/composerApi/<Composer> 渲染),原样 import 回来;ResendConfirm 只服务
// 已经搬走的 Composer 自己,不用再导出。

// ChatTimeline(+ AnswerPerm/AnswerAsk 类型)搬进了 chat-views.tsx(P3-2 第 8 刀 cluster F,
// 见那边的头注)—— App 渲染树里 `<ChatTimeline ...>` 那一处原样 import 回来。

export default App
