// ⌘1–9、⌘W、⇧⌘T 这三记**跟着焦点所在的那块面板走**。
//
// 屏幕上有两排标签(对话、右侧),顺手的键只有一组。人在哪一边按,说的就是哪一边:在右侧看文档时
// ⌘W 关的是那份文档,⌘2 换的是右侧第 2 枚。没有标签的地方(终端、助理、盖在上面的待办 / 草稿纸 /
// magit)⌘W 收起那一块,⌘1–9 仍然是对话。
//
// ⚠️ 只管**直接键**这一条路。前缀路径(⌥M t …、⌥M v …)、M-x、⌃⇧W / ⌃⇧T 都是点了名的,不看焦点。
//    ⌃X k 和 ⌥M b d 那几格也按地方分,用的是这儿导出的同两份名单(key-aliases.ts)。
//
// 纯函数。主进程路由、⌃H k 自省、标签编号的高亮、悬停提示、M-x 那张单子上画的键全问它 —— 各写一份
// 的话,迟早有一处说的和按下去发生的不是一回事。
//
// 「眼前是什么场面」(右侧铺满时光标还在对话那一层)不在这儿,在 renderer 的 pane-cycle.ts:
// 主进程不知道屏幕上摆着什么。

import type { ConcreteLayerId } from './layers'
import { familyForMods, TAB_NUM_ACTION, TAB_NUM_FAMILIES, type KeybindAction, type TabNumFamily } from './store'

type Bindings = Readonly<Record<KeybindAction, string>>
type Stack = readonly ConcreteLayerId[]

/** 焦点在右半边的那几层。`right` 是右侧面板里没有自己那一层的地方(站点地址栏、图片…)。 */
export const RIGHT_TAB_LAYERS: readonly ConcreteLayerId[] = ['editor', 'filetree', 'git', 'preview', 'doc', 'right']

/** 自己没有标签的几块:在这儿说「关」就是收起这一块(草稿纸的结果抽屉只收抽屉)。终端收起来,里面的进程照跑。 */
export const TABLESS_LAYERS: readonly ConcreteLayerId[] = [
  'tasks',
  'scratch',
  'scratch-result',
  'magit',
  'agedit',
  'terminal',
  'diag',
  'butler'
]

/** 说不出「人在哪块」的那几层:叠在别的层上面的(底栏、搜索面板),和待办里打着字时多报的那一层。 */
const STACKED: ReadonlySet<ConcreteLayerId> = new Set(['minibuffer', 'helm', 'scroll', 'task-text'])

/** 人此刻在哪块地方。助理里不管落在哪一格都算助理。 */
export function homeLayer(stack: Stack): ConcreteLayerId {
  if (stack.includes('butler')) return 'butler'
  return stack.findLast((l) => !STACKED.has(l)) ?? 'global'
}

/** 对话那排的命令 → 右侧那排的同一件事。 */
const ON_THE_RIGHT: Partial<Record<KeybindAction, KeybindAction>> = {
  'select-tab': 'select-right-tab',
  'close-tab': 'close-right-tab',
  'reopen-tab': 'reopen-right-tab'
}

/** 直接键解析出 `action` 之后,在这个栈里真正要做的是哪一条。 */
export function followFocus<T extends KeybindAction | null>(action: T, stack: Stack): T | KeybindAction {
  const right = action && ON_THE_RIGHT[action]
  if (!right) return action
  const here = homeLayer(stack)
  if (RIGHT_TAB_LAYERS.includes(here)) return right
  return action === 'close-tab' && TABLESS_LAYERS.includes(here) ? 'close-panel' : action
}

/** 按住这几个修饰键,此刻 1–9 说的是哪一排标签。 */
export function tabFamilyAt(
  mods: Parameters<typeof familyForMods>[0],
  bindings: Bindings,
  stack: Stack
): TabNumFamily | null {
  const fam = familyForMods(mods, bindings)
  if (!fam) return null
  const to = followFocus(TAB_NUM_ACTION[fam], stack)
  return TAB_NUM_FAMILIES.find((f) => TAB_NUM_ACTION[f] === to) ?? fam
}

/** 这条命令此刻按哪个直接键能按到(签名;没有就是空串)。自己的键优先,其次是跟着焦点换过来的那个。 */
export function directKeyAt(action: KeybindAction, bindings: Bindings, stack: Stack): string {
  if (bindings[action] && followFocus(action, stack) === action) return bindings[action]
  for (const from of Object.keys(ON_THE_RIGHT) as KeybindAction[])
    if (from !== action && bindings[from] && followFocus(from, stack) === action) return bindings[from]
  return ''
}
