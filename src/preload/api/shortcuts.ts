// `shortcuts` namespace factory for window.api. Returns SelenaApi['shortcuts'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SelenaApi } from '../../shared/api'
import type { MacroNote } from '../../shared/api/shortcuts'
import {
  coerceLeaderSignal,
  coerceProjectSwitchSignal,
  type LeaderSignal,
  type ProjectSwitchSignal
} from '../../shared/keybinds'
import { isConcreteLayer, PREFIX_KEY_MEANINGS, type DescribeAnswer, type KeyDescription, type PressedKeys } from '../../shared/keymap'
import { isCommandId } from '../../shared/commands'
import { isLayoutAction, type LayoutAction } from '../../shared/layouts'
import type { PanelId } from '../../shared/panels'
import {
  isAppCommand,
  isMxCommand,
  isFileCommand,
  isFindScope,
  isGitCommand,
  isHelmCommand,
  isResizeCommand,
  isRightTabCommand,
  isRunKindCommand,
  isTabStep,
  isUiCommand,
  isViewCommand,
  isWindowCommand,
  type AppCommand,
  type MxCommand,
  type FileCommand,
  type FindScope,
  type GitCommand,
  type HelmCommand,
  type ResizeCommand,
  type RightTabCommand,
  type RunKindCommand,
  type TabStep,
  type UiCommand,
  type ViewCommand,
  type WindowCommand
} from '../../shared/store'
import { CH } from '../../shared/api/channels'

/** Subscribe to a fire-only main→renderer channel; returns an unsubscribe fn. */
function onSignal(channel: string, callback: () => void): () => void {
  const listener = (): void => callback()
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

/** Subscribe to a main→renderer channel carrying a single numeric arg. */
function onIndex(channel: string, callback: (index: number) => void): () => void {
  const listener = (_event: IpcRendererEvent, index: unknown): void => {
    if (typeof index === 'number') callback(index)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

/** Subscribe to a main→renderer channel carrying a single string arg. */
function onText(channel: string, callback: (text: string) => void): () => void {
  const listener = (_event: IpcRendererEvent, text: unknown): void => {
    if (typeof text === 'string') callback(text)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

/**
 * 前缀键的等待态。**在桥这一层就 coerce** —— 桥的职责就是把跨进程来的 unknown 变成契约里
 * 那个类型,一处做完所有消费方都拿到窄类型。(上面 onModsFamily 把裸串扔给渲染层自己验是
 * 历史写法,不作为范本。)
 */
function onLeaderSignal(callback: (signal: LeaderSignal | null) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    callback(raw === null ? null : coerceLeaderSignal(raw))
  }
  ipcRenderer.on(CH.shortcut.leader, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.leader, listener)
  }
}

/**
 * ⌘/ ⌘⇧/ 的「预览再提交」信号。**在桥这一层就 coerce**,同 onLeaderSignal 的理由:
 * 桥的职责就是把跨进程来的 unknown 收成契约里的窄类型。
 */
function onProjectSwitchSignal(callback: (signal: ProjectSwitchSignal) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    const signal = coerceProjectSwitchSignal(raw)
    if (signal) callback(signal)
  }
  ipcRenderer.on(CH.shortcut.projectSwitch, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.projectSwitch, listener)
  }
}

/**
 * 代码库管理的七条命令。载荷**在桥这一层就验白名单** —— 同 onLeaderSignal 的理由:桥的职责
 * 就是把跨进程来的 unknown 收成契约里那个窄类型,一处做完所有消费方都不用再判。
 * 白名单来自 shared/store.ts 的 GIT_COMMANDS,和主进程发的那份是同一张表。
 */
function onGitCommandSignal(callback: (command: GitCommand) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isGitCommand(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.gitCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.gitCommand, listener)
  }
}

/** 相邻标签切换。白名单同样在桥这一层验(理由同上:载荷是 action id,跨进程来的是 unknown)。 */
function onStepTabSignal(callback: (step: TabStep) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isTabStep(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.stepTab, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.stepTab, listener)
  }
}

/** 右侧标签那五条。白名单同样在桥这一层验(理由同上)。 */
function onRightTabCommandSignal(callback: (command: RightTabCommand) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isRightTabCommand(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.rightTabCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.rightTabCommand, listener)
  }
}

/** 界面按钮那一族。白名单同样在桥这一层验(理由同上)。 */
function onUiCommandSignal(callback: (command: UiCommand) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isUiCommand(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.uiCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.uiCommand, listener)
  }
}

/** 主要从 M-x 叫的那几条。白名单同样在桥这一层验。 */
function onMxCommandSignal(callback: (command: MxCommand) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isMxCommand(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.mxCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.mxCommand, listener)
  }
}

/** 调大小那一族。白名单同样在桥这一层验;层名只拿来查一张表,查不到就当在中间那一栏。 */
function onResizeSignal(callback: (command: ResizeCommand, layer: string) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown, layer: unknown): void => {
    if (isResizeCommand(raw)) callback(raw, typeof layer === 'string' ? layer : '')
  }
  ipcRenderer.on(CH.shortcut.resize, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.resize, listener)
  }
}

/** 换块、收起、最大化那一族。白名单与层名同上。 */
function onWindowCommandSignal(callback: (command: WindowCommand, layer: string) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown, layer: unknown): void => {
    if (isWindowCommand(raw)) callback(raw, typeof layer === 'string' ? layer : '')
  }
  ipcRenderer.on(CH.shortcut.windowCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.windowCommand, listener)
  }
}

/** 对着当前文件的那两条。白名单同上。 */
function onFileCommandSignal(callback: (command: FileCommand) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isFileCommand(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.fileCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.fileCommand, listener)
  }
}

/** 落点在 App 手里的那一族。白名单与层名同上。 */
function onAppCommandSignal(callback: (command: AppCommand, layer: string) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown, layer: unknown): void => {
    if (isAppCommand(raw)) callback(raw, typeof layer === 'string' ? layer : '')
  }
  ipcRenderer.on(CH.shortcut.appCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.appCommand, listener)
  }
}

/** 只挪眼前看到的地方那一族。白名单同样在桥这一层验(理由同上)。 */
function onViewCommandSignal(callback: (command: ViewCommand) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isViewCommand(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.viewCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.viewCommand, listener)
  }
}

/** helm 的三条入口。白名单同样在桥这一层验(理由同上)。 */
function onHelmCommandSignal(callback: (command: HelmCommand) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isHelmCommand(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.helmCommand, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.helmCommand, listener)
  }
}

/**
 * `p T` / `p c` / `p u` —— 载荷是 RunKind。白名单在桥这一层验,而这一条**格外要紧**:
 * 渲染层收到之后是拿它去筛"要跑哪几条命令",一个没被拦住的脏值筛出来是空集,
 * 表现成一句「这个项目里没有 X 命令」—— 一句听起来完全正常的假话。
 */
function onRunKindSignal(callback: (kind: RunKindCommand) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isRunKindCommand(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.runKind, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.runKind, listener)
  }
}

/**
 * ⌘F 那条查找栏。白名单同样在桥这一层验(理由同上)——
 * 载荷决定的是**搜哪一块容器**,认不出来就整条丢掉:退化成"⌘F 没反应"是安全的,
 * 而把一个不认识的值放进去,渲染层那个穷尽 switch 会掉进 default —— 表现是栏开出来了、
 * 打字没有任何命中,而那看起来像"搜索坏了",不像"这条 IPC 是脏的"。
 */
function onFindInPageSignal(callback: (scope: FindScope) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isFindScope(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.findInPage, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.findInPage, listener)
  }
}

/**
 * 布局预设。白名单在桥这一层验(同 onHelmCommandSignal 的理由)——
 * 渲染层收到之后要拿它去查那张开合表,查不到就是**按了没反应**,而那是没有报错的。
 */
function onLayoutPresetSignal(callback: (action: LayoutAction) => void): () => void {
  const listener = (_event: IpcRendererEvent, raw: unknown): void => {
    if (isLayoutAction(raw)) callback(raw)
  }
  ipcRenderer.on(CH.shortcut.layoutPreset, listener)
  return () => {
    ipcRenderer.removeListener(CH.shortcut.layoutPreset, listener)
  }
}

/**
 * 「这记键是什么」的答案(跨进程来的,不可信)。形状不对给 null,调用方整条丢掉。
 *
 * 逐字段验而不是 `as`:这个联合的 kind 决定渲染层走哪个分支,塞一个不认识的 kind 进来会让
 * 那边的穷尽 switch 掉进 default —— 表现是"按了键但什么都没显示",没有报错。
 */
function coerceDescribePayload(raw: unknown): DescribeAnswer | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const seq = coerceSeq(o.seq)
  const desc = seq.length > 0 ? coerceDescription(o.desc) : null
  return desc && { seq, desc, ...(o.brief === true && { brief: true }) }
}

const PRESSED_ENDS = ['ran', 'own', 'undefined', 'cancel', 'refused'] as const satisfies readonly PressedKeys['end'][]

function coercePressed(raw: unknown): PressedKeys | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const seq = coerceSeq(o.seq)
  const end = PRESSED_ENDS.find((e) => e === o.end)
  return seq.length > 0 && end ? { seq, action: isCommandId(o.action) ? o.action : null, end } : null
}

const coerceSeq = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string' && s !== '') : []

function coerceDescription(raw: unknown): KeyDescription | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const k = rec.kind
  if (k === 'leader' || k === 'none' || k === 'magit' || k === 'helm') return { kind: k }
  if (k === 'prefix') {
    const does = PREFIX_KEY_MEANINGS.find((m) => m === rec.does)
    return does ? { kind: 'prefix', does } : null
  }
  // 命令 id 与层都过**真正的守卫**(shared 里那两个),不是 `as`:主进程那边这两个值是从
  // 登记表里取的,但通道本身是不可信输入,而一个不认识的 id 会让渲染层查不到中文名、
  // 画出一行空白 —— 又是一个没有报错的失效。
  if (k === 'command') {
    if (!isCommandId(rec.id)) return null
    // `layers` 是**一串**层(一条命令可以属于好几层)。逐条过守卫、不认识的丢掉;
    // **全被丢光就整条不要** —— 一个 layers 为空的答案会让渲染层画出「在生效」这半句话,
    // 而后半句是空的,读起来像句没说完的话。
    const layers = Array.isArray(rec.layers) ? rec.layers.filter(isConcreteLayer) : []
    if (layers.length === 0) return null
    // alsoIn:同一记键在别的层上还绑着的那些。逐条过守卫,不认识的丢掉 ——
    // 缺一条只是少说一句,而放进一个不认识的 id 会让渲染层查不到中文名、画出一行空白。
    const alsoIn = Array.isArray(rec.alsoIn) ? rec.alsoIn.filter(isCommandId) : []
    return { kind: 'command', id: rec.id, layers, active: rec.active === true, alsoIn }
  }
  if (k === 'family') {
    return isCommandId(rec.id) && typeof rec.digit === 'number' ? { kind: 'family', id: rec.id, digit: rec.digit } : null
  }
  if (k === 'terminal') return rec.id === null || isCommandId(rec.id) ? { kind: 'terminal', id: rec.id } : null
  return null
}

export function createShortcutsApi(): SelenaApi['shortcuts'] {
  return {
    onCloseTab: (callback) => onSignal(CH.shortcut.closeTab, callback),
    onNewTab: (callback) => onSignal(CH.shortcut.newTab, callback),
    onReopenTab: (callback) => onSignal(CH.shortcut.reopenTab, callback),
    onSelectTab: (callback) => onIndex(CH.shortcut.selectTab, callback),
    onStepTab: (callback) => onStepTabSignal(callback),
    onSelectRightTab: (callback) => onIndex(CH.shortcut.selectRightTab, callback),
    onPreviewFocus: (callback) => onSignal(CH.shortcut.previewFocus, callback),
    onRightTabCommand: (callback) => onRightTabCommandSignal(callback),
    onSelectProject: (callback) => onIndex(CH.shortcut.selectProject, callback),
    onSelectPanel: (callback) => onIndex(CH.shortcut.selectPanel, callback),
    onFocusInput: (callback) => onSignal(CH.shortcut.focusInput, callback),
    onFocusChat: (callback) => onSignal(CH.shortcut.focusChat, callback),
    onFocusGit: (callback) => onSignal(CH.shortcut.focusGit, callback),
    onFocusEditor: (callback) => onSignal(CH.shortcut.focusEditor, callback),
    onFocusDoc: (callback) => onSignal(CH.shortcut.focusDoc, callback),
    onFocusTasks: (callback) => onSignal(CH.shortcut.focusTasks, callback),
    onFocusTerminal: (callback) => onSignal(CH.shortcut.focusTerminal, callback),
    onFocusHistory: (callback) => onSignal(CH.shortcut.focusHistory, callback),
    onFocusPending: (callback) => onSignal(CH.shortcut.focusPending, callback),
    onOpenNotifications: (callback) => onSignal(CH.shortcut.openNotifications, callback),
    onCaptureTask: (callback) => onSignal(CH.shortcut.captureTask, callback),
    onGitCommand: (callback) => onGitCommandSignal(callback),
    onUiCommand: (callback) => onUiCommandSignal(callback),
    onResize: (callback) => onResizeSignal(callback),
    onMxCommand: (callback) => onMxCommandSignal(callback),
    onFileCommand: (callback) => onFileCommandSignal(callback),
    onWindowCommand: (callback) => onWindowCommandSignal(callback),
    onAppCommand: (callback) => onAppCommandSignal(callback),
    onZoomed: (callback) => onIndex(CH.shortcut.zoomed, callback),
    onViewCommand: (callback) => onViewCommandSignal(callback),
    onHelmCommand: (callback) => onHelmCommandSignal(callback),
    onRunKind: (callback) => onRunKindSignal(callback),
    onImplTest: (callback) => onSignal(CH.shortcut.implTest, callback),
    onFindInPage: (callback) => onFindInPageSignal(callback),
    onSaveFile: (callback) => onSignal(CH.shortcut.saveFile, callback),
    onNewFile: (callback) => onSignal(CH.shortcut.newFile, callback),
    onRevealInTree: (callback) => onSignal(CH.shortcut.revealInTree, callback),
    onQuickOpen: (callback) => onSignal(CH.shortcut.quickOpen, callback),
    onCommandPalette: (callback) => onSignal(CH.shortcut.commandPalette, callback),
    onToggleScratch: (callback) => {
      const listener = (_event: IpcRendererEvent, away: unknown): void => callback(away === true)
      ipcRenderer.on(CH.shortcut.toggleScratch, listener)
      return () => void ipcRenderer.removeListener(CH.shortcut.toggleScratch, listener)
    },
    onDescribeArm: (callback) => {
      const listener = (_event: IpcRendererEvent, raw: unknown): void => callback(coerceSeq(raw))
      ipcRenderer.on(CH.shortcut.describeArm, listener)
      return () => {
        ipcRenderer.removeListener(CH.shortcut.describeArm, listener)
      }
    },
    // **在桥这一层 coerce**(同 onLeaderSignal 的理由):跨进程来的 unknown 在这儿收成契约里
    // 那个窄类型,一处做完所有消费方都不用再判。形状不对就整条丢掉 —— 自省是尽力而为的,
    // 画一个残缺的答案比不画更糟。
    onDescribeKey: (callback) => {
      const listener = (_event: IpcRendererEvent, raw: unknown): void => {
        const p = coerceDescribePayload(raw)
        if (p) callback(p)
      }
      ipcRenderer.on(CH.shortcut.describeKey, listener)
      return () => {
        ipcRenderer.removeListener(CH.shortcut.describeKey, listener)
      }
    },
    onLossage: (callback) => {
      const listener = (_event: IpcRendererEvent, raw: unknown): void => {
        const p = coercePressed(raw)
        if (p) callback(p)
      }
      ipcRenderer.on(CH.shortcut.lossage, listener)
      return () => {
        ipcRenderer.removeListener(CH.shortcut.lossage, listener)
      }
    },
    // 单向 send(同 setCapture / setLayers)—— 主进程不需要回话。
    // **不在桥这一层验白名单**:这条是渲染层→主进程,该验的是接收方,而主进程本来就
    // 不信任渲染层送来的任何东西(它那边 isCommandId + canFire 两道)。
    runCommand: (id): void => {
      ipcRenderer.send(CH.shortcut.runCommand, id)
    },
    replayCommand: (id) => ipcRenderer.invoke(CH.shortcut.replay, id),
    onMacroRecord: (callback) => {
      const listener = (_e: IpcRendererEvent, on: unknown): void => callback(on === true)
      ipcRenderer.on(CH.shortcut.macroRecord, listener)
      return () => {
        ipcRenderer.removeListener(CH.shortcut.macroRecord, listener)
      }
    },
    // 载荷有两种样子(命令是字符串,打的字和搜索是对象),形状由收的那头验(kbd-macro.ts 的 coerceStep)。
    onMacroStep: (callback) => {
      const listener = (_e: IpcRendererEvent, step: unknown): void => callback(step as MacroNote)
      ipcRenderer.on(CH.shortcut.macroStep, listener)
      return () => {
        ipcRenderer.removeListener(CH.shortcut.macroStep, listener)
      }
    },
    // renderer-local 那一族的记账 / 重放(见 shared/api/shortcuts.ts 上那两段)。
    // 同样是单向 send,同样不在桥这层验 —— 主进程收到后会验认不认识、归不归渲染层执行、在不在录制。
    noteLocalCommand: (step): void => {
      ipcRenderer.send(CH.shortcut.localNote, step)
    },
    onLocalCommand: (callback) => onText(CH.shortcut.localCommand, callback),
    onEditUndo: (callback) => onText(CH.shortcut.editUndo, (cmd) => callback(cmd === 'redo' ? 'redo' : 'undo')),
    nativeUndo: (command): void => {
      ipcRenderer.send(CH.shortcut.nativeUndo, command)
    },
    onMacroCommand: (callback) => onText(CH.shortcut.macroCommand, callback),
    onRepeat: (callback) => onText(CH.shortcut.repeat, callback),
    onJumpBack: (callback) => onSignal(CH.shortcut.jumpBack, callback),
    onJumpForward: (callback) => onSignal(CH.shortcut.jumpForward, callback),
    onGotoDefinition: (callback) => onSignal(CH.shortcut.gotoDefinition, callback),
    onFindReferences: (callback) => onSignal(CH.shortcut.findReferences, callback),
    onGotoSymbol: (callback) => onSignal(CH.shortcut.gotoSymbol, callback),
    onRenameSymbol: (callback) => onSignal(CH.shortcut.renameSymbol, callback),
    onAvyJump: (callback) => onSignal(CH.shortcut.avyJump, callback),
    // 一条通道管所有窗口面板 —— 载荷是 shared/panels.ts 里的 PanelId,isPanelId 在渲染层再验一次。
    onTogglePanel: (callback) => onText(CH.shortcut.togglePanel, (id) => callback(id as PanelId)),
    onLayoutPreset: (callback) => onLayoutPresetSignal(callback),
    // 纯信号(开关式,当前值住渲染层)—— 同 onToggleButler。
    onMaximizePreview: (callback) => onSignal(CH.shortcut.maximizePreview, callback),
    onDocFullscreen: (callback) => onSignal(CH.shortcut.docFullscreen, callback),
    onOpenSettings: (callback) => onSignal(CH.shortcut.openSettings, callback),
    onDescribeBindings: (callback) => onSignal(CH.shortcut.describeBindings, callback),
    onDescribeMode: (callback) => onSignal(CH.shortcut.describeMode, callback),
    onProjectSwitch: (callback) => onProjectSwitchSignal(callback),
    onToggleButler: (callback) => onSignal(CH.shortcut.toggleButler, callback),
    onCloseProject: (callback) => onSignal(CH.shortcut.closeProject, callback),
    onLastProject: (callback) => onSignal(CH.shortcut.lastProject, callback),
    onRenameProject: (callback) => onSignal(CH.shortcut.renameProject, callback),
    onNewProject: (callback) => onSignal(CH.shortcut.newProject, callback),
    onOpenProjectFolder: (callback) => onSignal(CH.shortcut.openProjectFolder, callback),
    onModsFamily: (callback) => onText(CH.shortcut.modsFamily, callback),
    onLeader: (callback) => onLeaderSignal(callback),
    cancelLeader: (textOnly = false): void => {
      ipcRenderer.send(CH.shortcut.leaderCancel, textOnly)
    },
    onLeaderUndefined: (callback) => onText(CH.shortcut.leaderUndefined, callback),
    walkLeader: (sequence, ask = false): void => {
      ipcRenderer.send(CH.shortcut.leaderWalk, sequence, ask)
    },
    /** While true, main pauses app-shortcut routing (the settings recorder is capturing). */
    setCapture: (on): void => {
      ipcRenderer.send(CH.shortcut.capture, on)
    },
    // 活跃的 keymap 层。单向 send(同 setCapture)—— 主进程不需要回话,而这条通道在焦点
    // 变化时会走得比较勤,invoke 的往返在这儿是纯浪费。
    // ⚠️ 桥这一层**不 coerce**,主进程侧用 coerceLayerStack 收 —— 与 onLeaderSignal 那条
    // "桥负责收窄"的范式方向相反,因为这条是**渲染层→主进程**:该验的是接收方,而主进程
    // 本来就不信任渲染层送来的任何东西。
    setLayers: (layers): void => {
      ipcRenderer.send(CH.shortcut.layers, [...layers])
    }
  }
}
