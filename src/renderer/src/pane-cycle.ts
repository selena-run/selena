// 「窗口」那几条命令(⌃X o / 0 / 1)各自该动哪一块。界面上的面板分散在四边,不像 Emacs 的窗口有
// 现成的先后,这里把次序定死成一串;⌥M 1–9 说的「第 N 块」也是这一串。
//
// 只算「动谁」,真正去开关面板的是 App.tsx 的 runWindowCommand。

/**
 * 一站。`cover` = 盖住上面几栏的那一层(待办、草稿纸、magit、批量编辑),同一刻最多算一块;
 * `result` = 草稿纸里的结果抽屉,开着时才有这一站,紧跟在草稿纸后面。
 */
export type PaneId = 'cover' | 'result' | 'composer' | 'right' | 'filetree' | 'terminal' | 'history'

/** 屏幕上此刻有哪几块。 */
export interface PaneScene {
  /** `half` = 草稿纸只占半边,底下几栏还露着。 */
  cover: 'full' | 'half' | null
  /** 草稿纸铺满着,而且是从半边放大来的 —— 再「占满」一次就还原。 */
  coverBack: boolean
  /** 草稿纸的结果抽屉开着,而且看得见(没被待办那几块压在底下)。 */
  result: boolean
  right: boolean
  /** 右侧正铺满主区:对话和历史都被它盖住了,终端没有。 */
  rightMax: boolean
  /** 右侧那份文档正全屏阅读(⌘⇧F):整个窗口只看得见它,连终端都在它底下。盖着的那一层仍压得住它。 */
  docFull: boolean
  /** 右侧露着的是代码、左列正摆着文件树。 */
  filetree: boolean
  terminal: boolean
  history: boolean
}

/** 看得见的那几块,按 ⌃X o 走的次序。盖住了的不算 —— 光标落进一块看不见的地方,打的字就不知道去哪儿了。 */
export function visiblePanes(s: PaneScene): PaneId[] {
  const under = s.cover !== 'full'
  const on: Record<PaneId, boolean> = {
    cover: s.cover !== null,
    result: s.cover !== null && s.result,
    composer: under && !s.rightMax,
    right: under && (s.right || s.docFull),
    filetree: under && s.right && s.filetree,
    terminal: s.terminal,
    history: under && s.history && !s.rightMax
  }
  // 全屏的文档把别的几栏都压在底下,连终端也是;盖着的那一层仍压得住它。
  const above: readonly PaneId[] = s.docFull ? ['cover', 'result', 'right'] : (Object.keys(on) as PaneId[])
  return above.filter((id) => on[id])
}

const PANE_OF: Readonly<Record<string, PaneId>> = {
  composer: 'composer',
  chat: 'composer',
  perm: 'composer',
  ask: 'composer',
  right: 'right',
  editor: 'right',
  git: 'right',
  preview: 'right',
  doc: 'right',
  filetree: 'filetree',
  terminal: 'terminal',
  // 诊断和终端是同一块面板里的两页。
  diag: 'terminal',
  history: 'history',
  tasks: 'cover',
  scratch: 'cover',
  'scratch-result': 'result',
  magit: 'cover',
  agedit: 'cover'
}

/** 按键那一刻的层在哪一块里。null = 哪块都不算(点了空白处、在助理面板里)。 */
export const paneOfLayer = (layer: string): PaneId | null => PANE_OF[layer] ?? null
/** 光标在盖着的那一层里吗。结果抽屉是草稿纸的一部分。 */
const onCover = (layer: string): boolean => ['cover', 'result'].includes(paneOfLayer(layer) ?? '')

/**
 * 从 `from` 走 `n` 步,绕回。不在任何一块里时先落到头一块(倒着走就是最后一块)。
 * null = 没有第二块可去。
 *
 * 光按一下 ⌃U(= 4)当反着走:最多五六块,没有谁会真要「往前跳四块」。
 */
export function stepPane(panes: readonly PaneId[], from: PaneId | null, n: number): PaneId | null {
  const by = n === 4 ? -1 : n
  const at = from ? panes.indexOf(from) : -1
  if (at < 0) return (by < 0 ? panes[panes.length - 1] : panes[0]) ?? null
  const to = panes[(((at + by) % panes.length) + panes.length) % panes.length]
  return to === from ? null : to
}

/** 动不了 —— 底栏说这一句。 */
type Refused = { note: string }

const ALONE: Refused = { note: '只剩这一块了' }

/** ⌃X 0 收起哪一块。`composer` 不会出现:对话是底子,没有收起来这回事。 */
export function paneToClose(s: PaneScene, layer: string): Exclude<PaneId, 'composer'> | 'butler' | Refused {
  if (layer === 'butler') return 'butler'
  if (paneOfLayer(layer) === 'result') return 'result'
  if (s.cover === 'full' && paneOfLayer(layer) !== 'terminal') return 'cover'
  if (s.docFull && !onCover(layer)) return 'right'
  // 光标不在任何一块里时,说的是眼前那一块:盖在最上面的,其次是铺满的右侧。
  const pane = paneOfLayer(layer) ?? (s.cover ? 'cover' : s.rightMax ? 'right' : 'composer')
  if (pane !== 'composer') return pane
  return visiblePanes(s).length > 1 ? { note: '对话收不起来 —— 要只看它,按 ⌃X 1' } : ALONE
}

/**
 * 「关掉这条对话」落下来时**眼前是什么**:`cover` 收起盖着的那层,`right` 关右侧那枚标签,`chat` 关对话。
 * 对话被盖住时关掉的是一条看不见的,人要等挪开上面那层才发现少了一条。
 *
 * 只看场面。光标在哪一块(右侧、终端、助理、半张草稿纸里)在按键那一头已经分过了,到不了这儿 ——
 * 见 shared/focus-tabs.ts。
 */
export function whatToClose(s: PaneScene): 'cover' | 'right' | 'chat' {
  if (s.cover === 'full') return 'cover'
  return s.rightMax || s.docFull ? 'right' : 'chat'
}

/**
 * ⌃X 1:`right` = 右侧铺满 / 还原,`scratch` = 草稿纸铺满 / 还原,`chat` = 只留对话 / 把收掉的几块还回去。
 * `canRestore` = 上一次「只留对话」之后还没人动过面板。
 */
export function paneToMaximize(s: PaneScene, layer: string, canRestore: boolean): 'right' | 'scratch' | 'chat' | Refused {
  if (layer === 'butler') return { note: '助理面板不能占满' }
  if (s.coverBack && layer.startsWith('scratch')) return 'scratch'
  if (s.cover === 'full' && paneOfLayer(layer) !== 'terminal') return { note: '这一块已经占满了' }
  if (s.docFull && !onCover(layer)) return { note: '文档正全屏着,esc 退出' }
  switch (paneOfLayer(layer) ?? (s.rightMax ? 'right' : 'composer')) {
    case 'cover':
    case 'result':
      return 'scratch'
    case 'terminal':
      return { note: `${layer === 'diag' ? '诊断' : '终端'}不能占满,只能调高矮` }
    case 'history':
      return { note: '历史栏不能占满' }
    case 'right':
    case 'filetree':
      return 'right'
    case 'composer':
      if (s.rightMax) return 'right'
      if (canRestore || visiblePanes(s).some((id) => !['composer', 'cover', 'result'].includes(id))) return 'chat'
      return s.cover ? { note: '草稿纸还占着半边,先收起它' } : ALONE
  }
}

// ── 光标落在哪个元素上 ──────────────────────────────────────────────────────

/** 诊断的每一条都挂着它:要的是头一条,不是最后一条。 */
const DIAG_ROW = '[data-focus-region="diag"]'

/** 正文排前面;一样都没有(图片、网页)就落在面板自己身上。盖着的几层按谁压着谁排。 */
const LANDING: Readonly<Record<'cover' | 'right' | 'terminal', readonly string[]>> = {
  cover: [
    '.scratch textarea',
    '.agedit .inputarea, .agedit .native-edit-context',
    // 录入框开着就落进框里:它也算 tasks 这一块,但外壳接不住光标。
    '.tp-qa textarea',
    '[data-focus-region="tasks"]',
    '[data-focus-region="magit"]'
  ],
  right: [
    '[data-layer="right"] [data-focus-region="doc"]',
    '[data-layer="right"] .inputarea, [data-layer="right"] .native-edit-context',
    '[data-layer="right"]'
  ],
  // 摆着诊断那一页时终端是藏着的,落到它的头一条上。
  terminal: ['.termpanel:not(.termpanel--hidden) .xterm-helper-textarea', DIAG_ROW]
}

/** 常驻的面板收着时还留在 DOM 里,那种不算。 */
export const onScreen = (sel: string): HTMLElement[] =>
  [...document.querySelectorAll<HTMLElement>(sel)].filter((el) => !el.closest('.is-hidden'))

export function landingOf(pane: 'cover' | 'right' | 'terminal'): HTMLElement | null {
  for (const sel of LANDING[pane]) {
    // 两栏对比里后一栏才是改得动的那份,所以取最后一个。
    const el = onScreen(sel).at(sel === DIAG_ROW ? 0 : -1)
    if (el) return el
  }
  return null
}

/** 「代码」那一档的左列此刻摆着文件树吗(它还能换成搜索、改动列表,也能整列收起)。 */
export const treeShown = (): boolean => onScreen('[data-focus-region="filetree"]').length > 0
