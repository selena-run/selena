// **附加键** —— 一条命令除了主键 / 主路径之外还按得动的那几处。
//
// emacs 里一条命令挂好几个键是常态(undo 是 C-/、C-_、C-x u),而 Selena 的两张登记表
// (直接键 `defaultKeybindings`、前缀路径 `DEFAULT_LEADER_KEYS`)一条命令都只有一格。
// 多出来的写在这儿:**只读,不进存档** —— 存档里仍然只有用户改过的主键 / 主路径,老版本
// 读到的东西一个字都没变。
//
// ── 谁让谁 ──────────────────────────────────────────────────────────────────
// 主键、主路径恒优先(不管是出厂的还是用户自己改的)。同一处、互为前缀、`num` 对具体数字,
// 三种撞法都算撞,撞上了**附加键整格让位** —— 哪怕它们在不同的层上。按层只让一半的话,
// 「我把 ⌃X K 录给了 X,可在右侧面板里它还是关标签」就没处查了。
// 出厂的两张表和这张表一处都不许撞(key-aliases.test.ts)。
//
// ── 同一格按层取命令 ────────────────────────────────────────────────────────
// 附加键之间允许共用一格,前提是层不重叠:⌃X K 在右侧面板里关右侧标签,别处关对话标签。
// 取哪一条由 pickByLayer 定 —— 从最里面那层往外找,先命中先赢,和直接键的 resolveKey 同一条规则。
//
// ⚠️ 依赖方向:commands → **key-aliases** → {leader, keymap}。这里不许反过来 import 那两个。

import { layersOf } from './commands'
import { RIGHT_TAB_LAYERS, TABLESS_LAYERS } from './focus-tabs'
import { expandLayers, type ConcreteLayerId, type LayerId } from './layers'
import { KEYBIND_ACTIONS, signaturesConflict, type KeybindAction } from './store'
import type { TransientId } from './transient'

/** 一格上的一个候选:哪条命令、在哪几层里是它。 */
export interface KeyCandidate {
  action: KeybindAction
  layers: readonly ConcreteLayerId[]
  /** 按完留在哪个连按态里。不写 = 按完就退(或者看命令自己,见 transient.ts 的 STAY_AFTER)。 */
  stay?: TransientId
}

interface Alias {
  action: KeybindAction
  /** 在哪几层里算数。不写 = 命令自己的层(路径那一半见 pathLayersOf)。可以写抽象层。 */
  layers?: readonly LayerId[]
}

/** 第二条前缀路径(写法同 DEFAULT_LEADER_KEYS)。 */
export interface PathAlias extends Alias {
  path: string
  /** 只有从**这一格**按到才留下来连按的(⌃X e e)。 */
  stay?: TransientId
}

/** 第二个直接键(写法同 defaultKeybindings 里的签名)。 */
export interface DirectAlias extends Alias {
  key: string
}

export const PATH_ALIASES: readonly PathAlias[] = [
  { path: 'ctrl+x ctrl+s', action: 'save-file' },
  { path: 'ctrl+x ctrl+s', action: 'scratch-save-junk' },
  // Emacs 的 ⌃X S 是逐个问「这份要不要存」。这儿改过的文件一眼数得过来,有意做成和 ⌃X ⌃S 同一件事。
  { path: 'ctrl+x s', action: 'save-file' },
  { path: 'ctrl+x s', action: 'scratch-save-junk' },
  { path: 'ctrl+x ctrl+j', action: 'reveal-in-tree' },
  { path: 'ctrl+x d', action: 'focus-editor' },
  { path: 'ctrl+x k', action: 'close-tab' },
  { path: 'ctrl+x k', action: 'close-right-tab', layers: RIGHT_TAB_LAYERS },
  // 自己没有标签的几块,收起来就是关。和 ⌘W 同一份名单(focus-tabs.ts)。
  { path: 'ctrl+x k', action: 'close-panel', layers: TABLESS_LAYERS },
  { path: 'ctrl+x b', action: 'helm-mini' },
  { path: 'ctrl+x ctrl+b', action: 'helm-mini' },
  { path: 'ctrl+x arrowleft', action: 'prev-tab' },
  { path: 'ctrl+x arrowright', action: 'next-tab' },
  { path: 'ctrl+x u', action: 'undo' },
  // ⌃⎵ 可能先被系统的输入法切换吃掉,所以它只是第二个键,主键还是 ⌥,。
  { path: 'ctrl+x ctrl+space', action: 'jump-back' },
  { path: 'ctrl+x e', action: 'macro-play', stay: 'macro' },
  { path: 'ctrl+x `', action: 'next-error' },
  { path: 'ctrl+x g', action: 'git-stage' },
  // project.el 那一组。
  { path: 'ctrl+x p p', action: 'switch-project' },
  { path: 'ctrl+x p f', action: 'quick-open' },
  { path: 'ctrl+x p g', action: 'helm-ag' },
  { path: 'ctrl+x p b', action: 'helm-mini' },
  { path: 'ctrl+x p c', action: 'run-build' },
  { path: 'ctrl+x p e', action: 'focus-terminal' },
  { path: 'ctrl+x p s', action: 'focus-terminal' },
  { path: 'ctrl+x p v', action: 'git-stage' },
  { path: 'ctrl+x p d', action: 'focus-editor' },
  { path: 'ctrl+x p shift+d', action: 'focus-editor' },
  { path: 'ctrl+x p k', action: 'close-project' },
  // tab-bar 那一组。
  { path: 'ctrl+x t 2', action: 'new-tab' },
  { path: 'ctrl+x t 0', action: 'close-tab' },
  { path: 'ctrl+x t o', action: 'next-tab' },
  { path: 'ctrl+x t shift+o', action: 'prev-tab' },
  { path: 'ctrl+x t u', action: 'reopen-tab' },
  { path: 'ctrl+x t b', action: 'helm-mini' },
  // vc 那一组。看改动在这儿就是打开 Git 状态页,三个字母同一处。
  { path: 'ctrl+x v v', action: 'git-stage' },
  { path: 'ctrl+x v d', action: 'git-stage' },
  { path: 'ctrl+x v =', action: 'git-stage' },
  { path: 'ctrl+x v shift+p', action: 'git-push' },
  { path: 'ctrl+x v shift+=', action: 'git-pull' },
  // 标签改名(tab-rename);⌃X ⌃← / ⌃→ 和不按 ⌃ 的那一对是同一条命令。
  { path: 'ctrl+x t r', action: 'rename-chat' },
  { path: 'ctrl+x ctrl+arrowleft', action: 'prev-tab' },
  { path: 'ctrl+x ctrl+arrowright', action: 'next-tab' },
  // text-scale-adjust:按完留在连按态里,接着只按 + - 0(按着 ⌃ 不放也行)。
  { path: 'ctrl+x ctrl+shift+=', action: 'font-bigger', stay: 'font' },
  { path: 'ctrl+x ctrl+=', action: 'font-bigger', stay: 'font' },
  { path: 'ctrl+x ctrl+-', action: 'font-smaller', stay: 'font' },
  { path: 'ctrl+x ctrl+0', action: 'font-reset', stay: 'font' },
  // ── ⌥M 底下,键照 Spacemacs ──────────────────────────────────────────────
  { path: "'", action: 'focus-terminal' },
  { path: 'shift+/', action: 'describe-bindings' },
  { path: 'f f', action: 'find-file' },
  { path: 'f b', action: 'bookmark-list' },
  // `SPC b`:Selena 有两排标签,焦点在右半边时说的是右侧那排,别处是对话那排。b d 同 ⌃X k。
  { path: 'b d', action: 'close-tab' },
  { path: 'b d', action: 'close-right-tab', layers: RIGHT_TAB_LAYERS },
  { path: 'b d', action: 'close-panel', layers: TABLESS_LAYERS },
  { path: 'b n', action: 'next-tab' },
  { path: 'b n', action: 'next-right-tab', layers: RIGHT_TAB_LAYERS },
  { path: 'b p', action: 'prev-tab' },
  { path: 'b p', action: 'prev-right-tab', layers: RIGHT_TAB_LAYERS },
  { path: 'b u', action: 'reopen-tab' },
  { path: 'b u', action: 'reopen-right-tab', layers: RIGHT_TAB_LAYERS },
  { path: 'b .', action: 'tab-transient' },
  // `SPC w`:w 换一块、d 收起光标所在那块、m 占满。主路径在 ⌃X 底下(⌃X O / 0 / 1)。
  { path: 'w w', action: 'other-panel' },
  { path: 'w d', action: 'close-panel' },
  { path: 'w m', action: 'toggle-maximize' },
  // `SPC p`(projectile)里和 Selena 对得上的。
  { path: 'p b', action: 'helm-mini' },
  { path: 'p v', action: 'git-stage' },
  { path: 'p t', action: 'focus-editor' },
  { path: "p '", action: 'focus-terminal' },
  { path: 'p k', action: 'close-project' },
  // `SPC l`(layouts)= 切项目。
  { path: 'l l', action: 'switch-project' },
  { path: 'l num', action: 'select-project' },
  { path: 'l tab', action: 'last-project' },
  // `SPC s`:p = 整个项目,f = 挑目录再搜 —— Selena 的那块面板开出来之后能收窄目录,所以是同一块。
  // 大写的 P 在那边是「带着光标处的词」。
  { path: 's p', action: 'helm-ag' },
  { path: 's f', action: 'helm-ag' },
  { path: 's shift+p', action: 'helm-ag-at-point' },
  { path: 's l', action: 'helm-resume' },
  { path: 'r m', action: 'jump-list' },
  { path: 'c s', action: 'helm-swoop' },
  // `SPC x`(text)里早就有的那几条命令。
  { path: 'x c', action: 'count-words' },
  { path: 'x w c', action: 'count-words' },
  { path: 'x shift+u', action: 'upcase-region' },
  { path: 'x i k', action: 'string-inflection-kebab-case' },
  { path: 'x i u', action: 'string-inflection-underscore' },
  { path: 'x d space', action: 'just-one-space' },
  { path: 'x d l', action: 'delete-blank-lines' },
  { path: 'x d w', action: 'delete-trailing-whitespace' },
  { path: 'x l d', action: 'duplicate-line' },
  { path: 'x l s', action: 'sort-lines' },
  { path: 'x l u', action: 'delete-duplicate-lines' },
  { path: 'x t c', action: 'transpose-chars' },
  { path: 'x t w', action: 'transpose-words' },
  { path: 'x t l', action: 'transpose-lines' },
  { path: 'x t e', action: 'transpose-sexps' },
  // `SPC u`(参数)、`SPC ;`(注释):和 ⌃U、⌥; 是同一条。
  { path: 'u', action: 'universal-argument' },
  { path: ';', action: 'comment-line' },
  { path: 'shift+4 d i', action: 'send-to-chat' },
  { path: 'h d k', action: 'describe-key' },
  { path: 'h d b', action: 'describe-bindings' },
  { path: 'h d m', action: 'describe-mode' },
  { path: 'h d l', action: 'view-lossage' },
  // `SPC w` 里按方向走的字母那一套。w l 不在:它是左边那块面板的开关。
  { path: 'w h', action: 'panel-left' },
  { path: 'w j', action: 'panel-down' },
  { path: 'w k', action: 'panel-up' },
  // 在右边开一块。大写 V 在那边是「开完光标也过去」,这儿已经开着时三个键都会把光标送过去。
  { path: 'w /', action: 'open-right-panel' },
  { path: 'w v', action: 'open-right-panel' },
  { path: 'w shift+v', action: 'open-right-panel' },
  // `SPC 0`(treemacs-select-window):文件树。1–9 是 select-panel。
  { path: '0', action: 'focus-editor' },
  { path: 'j w', action: 'avy-jump' },
  // `SPC T`:s 摆出来挑,n / N 换一套之后留着接着换。
  { path: 'shift+t s', action: 'pick-skin' },
  { path: 'shift+t n', action: 'next-skin', stay: 'skin' },
  { path: 'shift+t shift+n', action: 'prev-skin', stay: 'skin' },
  // ── ⌃H(帮助)───────────────────────────────────────────────────────────
  // ⌃H ⌃H 和 ⌃H ? 是「把这一层全摊开」,resolveLeaderKey 自己认,不用登记。
  { path: 'ctrl+h k', action: 'describe-key' },
  { path: 'ctrl+h b', action: 'describe-bindings' },
  { path: 'ctrl+h m', action: 'describe-mode' },
  // f 说明一个函数、x 说明一条命令、w 这条命令绑在哪、a 按关键字找命令。M-x 那张单子每行都带着
  // 说明和键位,四问在那一处都有答案。
  { path: 'ctrl+h f', action: 'run-command' },
  { path: 'ctrl+h x', action: 'run-command' },
  { path: 'ctrl+h w', action: 'run-command' },
  { path: 'ctrl+h a', action: 'run-command' },
  // ── ⌃C(只在 mac 上开,见 leader.ts)─────────────────────────────────────────
  // 「这份写完了 / 不要了」。写的是什么由光标在哪儿定,所以几处的层分开点名。
  // 助理面板是另一页,那儿的发送和停下由它自己做(shortcut-router.ts 的 BUTLER_OWN)。
  { path: 'ctrl+c ctrl+c', action: 'send', layers: ['composer', 'tasks', 'doc', 'git', 'butler'] },
  { path: 'ctrl+c ctrl+k', action: 'stop-answer', layers: ['composer', 'chat', 'butler'] },
  { path: 'ctrl+c ctrl+k', action: 'cancel', layers: ['tasks', 'doc'] },
  // shell 里翻到上 / 下一条命令。终端自己的 ⌃C 是中断,整个根都归它,所以只有对话这边有。
  { path: 'ctrl+c ctrl+p', action: 'prev-prompt', layers: ['composer', 'chat'] },
  { path: 'ctrl+c ctrl+n', action: 'next-prompt', layers: ['composer', 'chat'] },
  // org 那三个全局键。
  { path: 'ctrl+c c', action: 'capture-task' },
  { path: 'ctrl+c a', action: 'focus-tasks' },
  { path: 'ctrl+c o', action: 'open-externally' },
  // ── ⌥G(跳到哪儿)、⌥S(搜)───────────────────────────────────────────────
  { path: 'alt+g alt+g', action: 'goto-line' },
  { path: 'alt+g n', action: 'next-error' },
  { path: 'alt+g alt+n', action: 'next-error' },
  { path: 'alt+g p', action: 'previous-error' },
  { path: 'alt+g alt+p', action: 'previous-error' },
  { path: 'alt+g i', action: 'goto-symbol' },
  // occur 和 swoop 是同一件事:把对得上的行列出来。`.` 要的是光标处那个词 —— swoop 一开就已经
  // 填着它。代码、草稿纸和文档预览里搜的是手上这一份(那儿 ⌃S 就是它),别处搜这条对话。
  { path: 'alt+s o', action: 'helm-swoop' },
  { path: 'alt+s o', action: 'isearch-forward', layers: ['editor', 'agedit', 'scratch', 'doc'] },
  { path: 'alt+s .', action: 'helm-swoop' },
  { path: 'alt+s .', action: 'isearch-forward', layers: ['editor', 'agedit', 'scratch', 'doc'] }
]

/**
 * ⌘Z / ⌘⇧Z 在哪几层算撤销:渲染层有自己那份撤销历史的框(renderer 的 undo-ring.ts)。
 * 代码编辑器不在里面:它自己接 ⌘Z,和 ⌃/ 本来就是同一份历史。
 */
const UNDO_FIELDS: readonly LayerId[] = ['composer', 'scratch', 'minibuffer', 'helm']

/**
 * ⚠️ 命令得有人接附加键才能写进来:主进程投递的(`deliverOf` 是 channel 且有通道)随便加;
 * 渲染层自己接键的,只有走 emacsCommandFor / isearchCommandFor 那几族认得附加键
 * (shortcut-router.test.ts 有一条拦着)。
 */
export const DIRECT_ALIASES: readonly DirectAlias[] = [
  // `_` 是 ⇧-,签名里写成 `shift+-`。C-_ 是 emacs 出厂的 undo;M-_ 是用户自己 emacs 里绑的 undo-redo
  // (出厂那记是 C-M-_)。
  { key: 'ctrl+shift+-', action: 'undo' },
  { key: 'alt+shift+-', action: 'redo' },
  // 用户自己 emacs 里的 `M-j`(ace-pinyin-jump-char-2)。
  { key: 'alt+j', action: 'avy-jump' },
  // mac 上人人都按的那两记。同一份历史,不然两个键各撤各的,谁也不知道对方改过什么。
  // 待办清单也有自己的一份(只有撤,没有重做)。不写的话 mac 上照样会撤:没人接的 ⌘Z 落到「编辑」菜单上。
  { key: 'meta+z', action: 'undo', layers: [...UNDO_FIELDS, 'tasks'] },
  { key: 'meta+shift+z', action: 'redo', layers: UNDO_FIELDS },
  // Emacs 的 `kmacro-start-macro` / `kmacro-end-or-call-macro`。
  { key: 'f3', action: 'macro-start' },
  { key: 'f4', action: 'macro-end-or-play' }
]

/**
 * 走**前缀路径**时比命令自己的层更宽的那几条。
 *
 * 保存文件的直接键 ⌘S 只在编辑器那边算数(别处 ⌘S 是别的命令),而一整串 ⌥M F S / ⌃X ⌃S 不会和
 * 谁混,所以哪儿都按得动。存的是眼前这一块:当前项目开着的那个文件,盖着草稿纸、批量编辑时是它们,
 * 待办、magit 里没有要存的就说一句。在文件树里定位同理。
 */
const PATH_LAYERS: Partial<Record<KeybindAction, readonly LayerId[]>> = {
  'save-file': ['global'],
  'reveal-in-tree': ['global']
}

/** 从前缀路径按到这条命令时,它在哪几层算数。 */
export function pathLayersOf(action: KeybindAction): readonly ConcreteLayerId[] {
  const wide = PATH_LAYERS[action]
  return wide ? expandLayers(wide) : layersOf(action)
}

/** 一条附加键实际算数的层。 */
export const aliasLayers = (a: PathAlias | DirectAlias): readonly ConcreteLayerId[] =>
  a.layers ? expandLayers(a.layers) : 'path' in a ? pathLayersOf(a.action) : layersOf(a.action)

/**
 * 这一格此刻是哪一条。从最里面那层往外找;`global` 恒垫底(层栈里漏报了也一样)。
 * 都不命中给 null —— 那是「这一格有命令,但在这儿用不上」,和「没绑键」是两回事。
 */
export function pickByLayer<T extends { layers: readonly ConcreteLayerId[] }>(
  candidates: readonly T[],
  stack: readonly ConcreteLayerId[]
): T | null {
  for (let i = stack.length - 1; i >= 0; i--) {
    const hit = candidates.find((c) => c.layers.includes(stack[i]))
    if (hit) return hit
  }
  return candidates.find((c) => c.layers.includes('global')) ?? null
}

/** 此刻还算数的附加直接键 —— 被任何一条主键占了的整格让位。只要一条命令的就给 `only`(理由见 liveLeaderAliases)。 */
export function liveDirectAliases(
  bindings: Readonly<Partial<Record<KeybindAction, string>>>,
  only?: KeybindAction
): readonly DirectAlias[] {
  return DIRECT_ALIASES.filter(
    (al) => (!only || al.action === only) && !KEYBIND_ACTIONS.some((a) => Boolean(bindings[a]) && signaturesConflict(bindings[a] as string, al.key))
  )
}

/** 这一记作为附加直接键时的候选。主键已经认下这一记的话恒为空(见 liveDirectAliases)。 */
export function directCandidates(
  sig: string,
  bindings: Readonly<Partial<Record<KeybindAction, string>>>
): readonly KeyCandidate[] {
  // 先看表里有没有这一记 —— 绝大多数按键到这儿就结束了,不必每记都把整张键位表比一遍。
  if (!DIRECT_ALIASES.some((al) => al.key === sig)) return []
  return liveDirectAliases(bindings)
    .filter((al) => al.key === sig)
    .map((al) => ({ action: al.action, layers: aliasLayers(al) }))
}
