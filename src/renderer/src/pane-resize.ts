// 用键盘调栏的宽高(⌥M w [ ] { })。这里只算「动哪一条边、动到多少」,真正写进去的还是拖分隔条
// 用的那几个 setter —— 所以上下限也收在这儿,拖的和按的到同一个数就停。
//
// 「哪一栏」= 按键那一刻焦点所在的那一栏(Emacs 的 enlarge-window 就是动当前窗口)。三栏横着排:
// 历史 | 对话 | 右侧;终端是底下通栏的一条,只有高矮可调。

import type { ResizeCommand } from '../../shared/store'

const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n))

export const clampHistoryWidth = (px: number): number => clamp(px, 180, 420)
/** 对话占「对话 + 右侧」的几成。 */
export const clampChatFrac = (f: number): number => clamp(f, 0.25, 0.8)
export const clampTermHeight = (px: number): number => clamp(px, 120, 900)

export type PaneCommand = Extract<ResizeCommand, `pane-${string}`>
export const isPaneCommand = (c: ResizeCommand): c is PaneCommand => c.startsWith('pane-')

/** 按一下动多少像素。两三个字宽:按住连发走得顺,单按一下也看得出动了。 */
export const PANE_STEP = 24

export interface PaneGeometry {
  /** 历史侧栏多宽。null = 没开。 */
  history: number | null
  /** 对话和右侧加起来多宽、对话占几成。null = 右侧没开。 */
  split: { total: number; frac: number } | null
  /** 右侧正铺满整块主区。 */
  max: boolean
  /** 终端多高。null = 没开。 */
  term: number | null
}

export type PaneResize =
  | { what: 'history' | 'split' | 'term'; value: number }
  /** 动不了 —— 底栏说这一句。 */
  | { note: string }

/** 盖在几栏上面的那几层:底下的分隔条看不见,调了也看不出来(草稿纸半屏时自己多宽也是定死的)。 */
const FULL: ReadonlySet<string> = new Set(['tasks', 'magit', 'scratch', 'scratch-result', 'agedit'])
/** 住在右侧面板里的那几层。 */
const RIGHT: ReadonlySet<string> = new Set(['right', 'editor', 'filetree', 'git', 'preview', 'doc'])

/** `n` = ⌃U 的参数,动几格。 */
export function resizePane(cmd: PaneCommand, n: number, layer: string, g: PaneGeometry): PaneResize {
  if (FULL.has(layer)) return { note: '这一层盖在几栏上面,没有边可以调' }
  const by = PANE_STEP * n
  const inTerm = layer === 'terminal' || layer === 'diag'

  if (cmd === 'pane-taller' || cmd === 'pane-shorter') {
    if (g.term === null) return { note: '上下只有一栏 —— 开着终端才有高矮可调' }
    // 上面那几栏变高 = 底下的终端变矮。
    const grow = (cmd === 'pane-taller') === inTerm
    const value = clampTermHeight(g.term + (grow ? by : -by))
    return value === g.term ? { note: '到头了,不能再调' } : { what: 'term', value }
  }

  if (inTerm) return { note: '底下这一块左右是通栏的,只能调高矮({ 和 })' }
  if (g.max) return { note: '右侧正铺满着 —— 先按 ⌥M w z 还原' }
  const wider = cmd === 'pane-wider'
  // 历史栏自己,或者只剩「历史 | 对话」两栏时的对话:动的都是它俩中间那一条边。
  if (g.history !== null && (layer === 'history' || !g.split)) {
    const value = clampHistoryWidth(g.history + (wider === (layer === 'history') ? by : -by))
    return value === g.history ? { note: '到头了,不能再调' } : { what: 'history', value }
  }
  if (!g.split) return { note: '左右只有一栏,没有宽窄可调' }
  const share = by / g.split.total
  const value = clampChatFrac(g.split.frac + (wider === !RIGHT.has(layer) ? share : -share))
  return value === g.split.frac ? { note: '到头了,不能再调' } : { what: 'split', value }
}
