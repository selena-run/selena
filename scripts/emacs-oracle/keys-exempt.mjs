// 有意和 Emacs / Spacemacs 不一样的键,每条附理由和出处。
//
// `quote` 是出处里的**原话**(单测去原文里找,找不到就红):说不出是在哪儿定下来的,就不要写进来,
// 让它留在「还没说法」里等人定。`keys` 管一个键,`*` 结尾管一整组;`cmds` 按 Emacs 的命令名管,
// 换到别的键上也算。编辑行为的豁免是另一张表,在 exempt.mjs。

const PLAN = '设计文档'
const BARE = 'src/renderer/src/emacs/bare-keys.ts'
const LEADER = 'src/shared/leader.ts'

const NOWHERE = { why: '没有落点', src: PLAN, quote: '| `C-x 4` `C-x 5`、收窄、寄存器、缩写、双栏、calc、ediff、`C-z`、执行 elisp | 没有落点 |' }
const NOT_DOING = { why: '方案里定了不做', src: PLAN, quote: '`⌃X 8`、`⌃X a`、`⌃X ⌃C`、`⌃X ⌃Z`、`⌃X ⌃K` 整组、`⌃X ⌃Q` `⌃R` `⌃V` `i`' }
const digits = (mod) => ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'].map((n) => mod + n)
const DIGITS = { why: '⌥ ⌘ 加数字分给了 magit 和标签,数字参数走 ⌃数字', src: PLAN, quote: '`⌥` `⌘` 加数字已经分给 magit、对话标签；参数走 `⌃数字` 和 `⌃U`' }

export const EXEMPT = [
  { ...DIGITS, keys: [...digits('M-'), 'M--', ...digits('C-M-'), 'C-M--', ...digits('s-').slice(1)] },
  { keys: ['C-x 2'], cmds: ['split-window-below', 'split-window-below-and-focus', 'split-root-window-below'], why: '没有上下分屏', src: PLAN, quote: '`⌃X 2`（没有上下分屏）' },

  // 「没有落点」那一行,一类一条
  { ...NOWHERE, keys: ['C-x 4 *', 'C-x 5 *', 'M-m F *'], cmds: ['make-frame', 'delete-frame', 'other-frame', 'dired-jump-other-window'], why: '没有「另一扇窗口 / 另一个框」可开' },
  { ...NOWHERE, keys: ['C-x n *'], cmds: ['narrow-to-*', 'widen', 'spacemacs/narrow-to-*'], why: '收窄没有落点' },
  { ...NOWHERE, cmds: ['point-to-register', 'increment-register', 'insert-register', 'jump-to-register', 'number-to-register', 'copy-to-register', 'frameset-to-register', 'window-configuration-to-register', 'evil-show-registers', 'copy-rectangle-to-register'], why: '寄存器没有落点' },
  { ...NOWHERE, keys: ['C-x a *'], cmds: ['expand-abbrev', 'abbrev-prefix-mark'], why: '缩写表没有落点' },
  { ...NOWHERE, cmds: ['2C-*'], why: '双栏没有落点' },
  { ...NOWHERE, cmds: ['calc-dispatch'], why: 'calc 没有落点' },
  { ...NOWHERE, cmds: ['ediff-*', 'spacemacs/ediff-*', 'vc-ediff'], why: 'ediff 没有落点' },
  { ...NOWHERE, cmds: ['suspend-frame', 'eval-expression'] },

  { ...NOT_DOING, keys: ['C-x 8 *', 'C-x C-c', 'C-x C-k *', 'C-x C-q', 'C-x C-r', 'C-x C-v', 'C-x i'] },
  // Spacemacs 把 ⌃X ⌃K 那一组里的计数器、改宏、宏环搬到了这三个组
  { ...NOT_DOING, keys: ['M-m K c *', 'M-m K e *', 'M-m K r *', 'M-m K v'], why: '和 ⌃X ⌃K 是同一组,方案里定了不做' },
  { cmds: ['rectangle-*', 'clear-rectangle', 'close-rectangle', 'copy-rectangle-as-kill', 'delete-rectangle', 'kill-rectangle', 'open-rectangle', 'string-rectangle', 'yank-rectangle', 'set-rectangular-region-anchor'], why: '矩形用多光标', src: PLAN, quote: '| 矩形模式 `C-x SPC` | 用多光标 |' },

  { keys: ['C-x s'], why: '和 ⌃X ⌃S 是同一件事,不逐个问', src: PLAN, quote: '`⌃X s` 有意做成同一件事，不逐个问' },
  { keys: ['C-x C-l'], why: '照用户自己的绑定,是 helm-ls-git', src: PLAN, quote: '| `⌃X ⌃L` | helm-ls-git（你绑的）' },
  { keys: ['M-%'], why: '照用户自己的绑定,是跳到配对括号;逐个替换在 ⌃⌥⇧5', src: PLAN, quote: '照你的 `goto-match-paren`，不是裸 Emacs 的替换' },
  { keys: ['M-j'], why: '照用户自己的绑定,是跳到眼前的字', src: PLAN, quote: '`⌘J`（你的 `M-j`）' },
  { keys: ['M-q'], why: '只接不折:按一下就接成一行(Spacemacs 的 unfill-toggle 是先折行,连着再按一下才接)', src: PLAN, quote: '把硬换行并成一段' },
  { cmds: ['describe-function', 'describe-command', 'where-is', 'apropos-command'], why: 'M-x 那张单子每行都带说明和键位,四问在一处答', src: PLAN, quote: '`f` `x` `w` `a` 打开 M-x（它已经带名字、说明、键位）' },
  { cmds: ['er/expand-region', 'spacemacs/fold-transient-state/body'], why: '只在 M-x 里,不占键', src: PLAN, quote: '| 只在 M-x 里 | 排序、反转、去重、复制行、去行尾空白、JSON 格式化、字数统计、扩大 / 缩小选区、折叠 |' },

  // ⌥M 底下早有主的几格
  { keys: ['M-m j i', 'M-m j c'], why: '早有主:去输入框 / 去对话', src: PLAN, quote: '`⌥M j i`（去输入框）、`j c`、`g b` 不改义' },
  { keys: ['M-m g b'], cmds: ['vc-annotate'], why: '逐行追溯不另设键,从 magit 和文件历史进', src: PLAN, quote: '`g b` 在 Spacemacs 里是逐行追溯（blame），这里不另设键，从 magit 和文件历史进' },
  { keys: ['M-m w l'], why: '早有主:历史栏;往右走用 M-m w <right>', src: PLAN, quote: '`w l` 仍是历史栏' },
  { keys: ['M-m w D'], why: '是开发布局', src: PLAN, quote: '开发布局挪 `w D`' },
  { keys: ['M-m g c', 'M-m g f *', 'M-m g l *'], why: 'git 那几条按动作的英文首字母排:提交、取回、拉取', src: LEADER, quote: '助记一律取中文动作的**英文名首字母**' },
  // ⌥M x 底下不收的三组
  { keys: ['M-m x g *'], why: '要把手上的字发给外面的翻译服务', src: LEADER, quote: '`x g` 要把手上的字发给外面的翻译服务' },
  { keys: ['M-m x r *'], why: '这里没有 Emacs Lisp 正则可转', src: LEADER, quote: '`x r` 是 Emacs Lisp 正则和 PCRE 互转' },
  { keys: ['M-m x j *'], why: '往行里补空格会把 markdown 弄成代码块,这里也没有折行宽度', src: LEADER, quote: '`x j` 两端对齐、居中,都要往行里补空格,markdown 会当成代码块' }
]

const NO_REFRESH = { why: 'g 是到顶;这里自己会更新,没什么可刷的', src: PLAN, quote: '这里 `g` 是到顶；文件树自己监听变化，没什么可刷的' }
const TOP_BOTTOM = { why: 'g / G 是到顶、到底', src: BARE, quote: 'g / ⇧G 照抄 vi 与 magit' }
const MARKS = { why: '标记几条一起办,先只做了历史栏', src: PLAN, quote: '先只做历史' }
const PANEL_DIGITS = { ...DIGITS, keys: [...digits(''), '-'], why: '清单里光按数字不算,数字参数走 ⌃数字' }

/** 按模式分的豁免。名字和 keys-cli.mjs 的 panels 对得上。 */
export const PANEL_EXEMPT = {
  dired: [
    PANEL_DIGITS,
    { ...NO_REFRESH, cmds: ['revert-buffer'] },
    { ...TOP_BOTTOM, keys: ['G'] },
    { ...MARKS, keys: ['* *', '% *'], cmds: ['dired-mark*', 'dired-toggle-marks', 'dired-do-flagged-delete', 'dired-flag-auto-save-files', 'dired-flag-backup-files', 'dired-next-marked-file', 'dired-prev-marked-file', 'dired-unmark-all-marks', 'dired-unmark-all-files', 'dired-unmark-backward'] },
    { keys: ['u'], why: '是去上一层目录,照 treemacs', src: PLAN, quote: '`^` `u` 去父目录' },
    { keys: ['SPC'], why: '是预览,光标不离开', src: PLAN, quote: '空格预览但不离开' },
    { keys: ['a'], why: '和历史栏一致:新建', src: BARE, quote: '`a` / `r` / `d` 与历史会话**故意同名同义**' }
  ],
  'special-mode': [PANEL_DIGITS, { ...NO_REFRESH, cmds: ['revert-buffer'] }],
  'view-mode': [PANEL_DIGITS],
  'org-agenda': [
    PANEL_DIGITS,
    { cmds: ['org-agenda-redo', 'org-agenda-redo-all'], why: 'g 是到顶;清单是推过来的,不会过期', src: BARE, quote: '**org 的 `g`(刷新)没抄**' },
    { ...TOP_BOTTOM, keys: ['G'] },
    { ...MARKS, cmds: ['org-agenda-bulk-*'] },
    { keys: ['SPC'], why: '是开始 / 结束计时', src: BARE, quote: '**`toggle-clock` 只认 Space' },
    { keys: ['a', 'k'], why: 'a 是新建,和文件树、历史栏一致', src: BARE, quote: '**`a` 而不是 org 的 `k`(capture)**' },
    { keys: ['c'], why: '是勾掉,留给最顺手的位置', src: BARE, quote: '是**这块面板里最顺手的那个位置**' },
    { keys: ['s'], why: '是改期', src: BARE, quote: '`s` = schedule' },
    { keys: ['D'], why: '是删除,d / w 让给日 / 周视图', src: BARE, quote: '删除让给 d/w 做天/周视图切换,挪到 ⇧D' },
    { keys: ['F'], why: '是筛选', src: BARE, quote: '筛选浮层另给 `F`' },
    { keys: ['T', 'o'], why: '自己定的:回收站、换到时间栏', src: BARE, quote: '`T`(回收站)和 `o`(时间栏)是自己定的' },
    { keys: ['S-<up>', 'S-<down>'], why: '调优先级有 + 和 - 就够了', src: BARE, quote: '这儿**没抄**:那两记在这块清单里得先和 `listNavKey`' },
    { keys: ['?'], why: '是这块面板能按什么,照 magit', src: BARE, quote: '语义照 magit(`?` 和 `h` 都开 dispatch 总菜单)' }
  ],
  'query-replace': [{ keys: ['SPC'], why: '照用户自己的设置,空格不算「换」', src: 'src/renderer/src/emacs/query-replace.ts', quote: '空格不算「换」' }],
  comint: [{ keys: ['C-c C-c'], why: '是发送', src: PLAN, quote: '`⌃C ⌃C` 是发送' }]
}
