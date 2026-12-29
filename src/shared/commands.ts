// **命令注册表** —— 「Selena 能干的每一件事」的单一登记处。
//
// emacs 的地基是:一切能力都是具名的 `interactive` 命令,**键位只是命令的一个可选属性**。
// 绝大多数命令根本没有键位,靠 `M-x` 按名字调出来。这带来三样别处买不到的东西:
// 命令可被**搜索**(M-x)、可被**自省**(C-h w「这个命令绑在哪」)、可被**录进宏**。
//
// 本仓此前是反过来的:`store.ts` 的 KEYBIND_ACTIONS 是一张「**可绑键的动作**」表 ——
// 一个能力之所以在表里,是因为它要占一个键位。于是界面上上百条真实能力(新建待办、
// 计时、切主题、跑项目命令…)既搜不到、也绑不了、更进不了前缀树。
//
// ── 依赖方向(别弄反,shared 里不许有环)────────────────────────────────────
//
//     panels.ts(叶子)→ store.ts → keybinds.ts(呈现)→ **commands.ts** → leader.ts / keymap.ts
//
// 本文件可以 import 上游任何一个;上游任何一个都**不许**反过来 import 它。
// keybinds.ts 头上那条「必须是叶子」说的是 store / panels 不能反向依赖它,
// commands 站在它上面不构成环 —— 但那条纪律的精神在这里同样成立:**只出不进**。
//
// ⚠️ `leader.ts` 站在本文件**上面**(经 key-aliases.ts)。所以本文件**不许** import leader.ts —— 那会成环。
//
// ⚠️ **第一版刻意只收 KEYBIND_ACTIONS 里那 40 条**,一条新的都不加。
// 理由是本仓那条反复出现的纪律:**面板撒谎比面板不存在更糟**(shared/keybinds.ts 的
// LeaderSignal、main/index.ts 的 canFire 都写着同一句)。M-x 面板列出一条执行不了的命令,
// 比它压根不列更坏。新命令(待办的计时、编辑器的格式化、项目命令条那些)要连着**执行器**
// 一起加 —— 那是 M-x 那一阶段的事,不是这一阶段的。
//
// ⚠️ **magit 的命令不登记在这儿。** 它有自己的一整套(shared/magit:命令、菜单、键位都以
// magit 原名为键),而且只在 magit 那一层里有意义;那边按 `M-x` 列得全。

import { KEYBIND_LABELS } from './keybinds'
import { expandLayers, LAYER_IDS, type ConcreteLayerId, type LayerId } from './layers'
import {
  ARG_ACTIONS,
  isArgAction,
  CODE_ACTIONS,
  EMACS_EDIT_ACTIONS,
  EMACS_KILL_ACTIONS,
  EMACS_POINT_ACTIONS,
  EMACS_UNDO_ACTIONS,
  isCodeAction,
  isEmacsEditAction,
  isEmacsKillAction,
  isEmacsPointAction,
  isEmacsUndoAction,
  isIsearchAction,
  isLineAction,
  isMinibufferAction,
  isTextAction,
  ISEARCH_ACTIONS,
  KEYBIND_ACTIONS,
  KILL_READONLY_OK,
  LINE_ACTIONS,
  MINIBUFFER_ACTIONS,
  POINT_EDGE_OK,
  POINT_LINE_OK,
  RESIZE_COMMANDS,
  RICH_TEXT_ACTIONS,
  TAB_STEPS,
  TEXT_ACTIONS,
  type EmacsPointAction,
  type KeybindAction
} from './store'

/**
 * 一条命令属于哪一层。
 *
 * 这是 emacs `global-map → major-mode-map → minor-mode-map` 那条查找链在本仓的对应物:
 * **同一记按键在不同上下文解析成不同命令**。查找顺序与解析规则在 ./keymap.ts,
 * 层与层的继承关系(谁是"一类地方")在 ./layers.ts。
 *
 * ⚠️ **这两个名字 2026-08-17 搬到了 ./layers.ts**,这里只是转出去 —— 几十处 import 因此
 * 一个字都不用改。搬家的理由:parents 表要写 `LayerId`,而本文件要读 parents 表,
 * 留在原处就是一个环。
 */
export { LAYER_IDS, type LayerId }

/**
 * 命令 id。**第一版等于 KeybindAction** —— 见文件头那条「只收 40 条」。
 *
 * 写成一个独立的类型别名而不是直接用 KeybindAction,是因为这两个概念注定要分家:
 * 命令表会长出大量 `bindable: false` 的条目,而 KeybindAction 永远只是它的可绑子集。
 * 先把名字立起来,调用方从第一天就写 CommandId,后面扩表时调用处一个字都不用动。
 */
export type CommandId = KeybindAction

/**
 * 这条命令**怎么执行**。
 *
 * - `'channel'` —— 主进程解析到之后,经 `KEYBIND_CHANNELS` 那张表推给渲染层(今天全部如此)。
 * - `'renderer-local'` —— 主进程**只解析、不投递**:它认得这一记(所以 `⌥M h` 描述得出来、
 *   设置→快捷键 改得动、which-key 列得出来),但按下时**原样放行**,由渲染层就地执行。
 *
 * 为什么必须有这一档:移动类命令(⌃N / ⌃F / ⌥F …)一记一趟 IPC 是不能接受的 ——
 * 光标迟一帧就等于"键盘发涩"。而它们又必须是**命令**,否则就退回到本仓重构前那个世界:
 * 键位散在各自 surface 里、搜不到、描述不出来、改不了绑定。
 *
 * ⚠️ 主进程那条「解析得出来 ≠ 发得出去,发不出去就返回 false 放行」的纪律
 * (main/index.ts 的 routeShortcut)**本来就是这个语义**,这个字段只是把它从
 * 「碰巧没登记通道」变成一件说出口的事 —— 顺带让 canFire 不再把它们从提示面板上抹掉。
 *
 * 从 M-x、前缀键、宏重放来的时候没有那一记键,主进程就把命令 id 送过去,由渲染层找到焦点所在的
 * 那块界面执行(renderer/context-commands.ts)。
 *
 * ⚠️ 按键那条路不经过主进程的 `fireAction`,而录制的挂钩点就在那儿 —— 渲染层执行完之后**只在
 * 录制中**捎一条记账 IPC 回来(emacs-keys.ts 的 noteMacroStep)。别给每一记移动都加一趟 IPC。
 */
export type CommandDeliver = 'channel' | 'renderer-local'

export interface Command {
  id: CommandId
  /** 中文名。M-x 面板、which-key、设置页读的是同一个串。 */
  label: string
  /**
   * 属于哪几层 —— 决定它此刻可不可用,见 ./keymap.ts。**恒为非空数组**。
   *
   * ⚠️ **是复数**(2026-08-14 从单个 LayerId 改的)。理由是 emacs 基础键位那一批:
   * 「前进一个字」在编辑器、对话记录、输入框、草稿纸里**是同一条命令**,而不是四条
   * 长得一样的命令。拆成四条的代价是设置页会出现四行「前进一个字」、M-x 里也是四条,
   * 而人心里想的只有一件事。
   *
   * ⚠️ **装的是展开之后的具体层**(2026-08-17)。声明的时候可以写抽象层
   * (`['text-edit']` = 凡是可改正文的地方),但存进这个字段的永远是 layers.ts 的家谱
   * 展开出来的那一串具体层。这样 keymap.ts 那三个函数一行都不用懂"继承"——
   * 它们拿到手的就已经是最终答案。顺序统一按 `LAYER_IDS` 排。
   *
   * ⚠️ 它曾经是**终端安全的全部保障**(靠"emacs 那批命令的 layers 里别写 terminal"),
   * 现在那件事挪到了正面:`LAYER_PARENTS.terminal = []` —— 终端不是文本层也不是列表层,
   * 所以任何声明抽象层的命令都展不到它头上。这里的断言(commands.test.ts)从此是
   * **第二道**闸,专防有人直接手写 `'terminal'`。
   */
  layers: readonly ConcreteLayerId[]
  /**
   * 能不能绑直接键 / 进前缀树。
   *
   * 今天恒为 true(表里就这 40 条,它们全都在设置→快捷键里列着)。字段先立起来:
   * 扩表之后绝大多数新命令是 `false` —— 只能被 M-x 搜到、被录进宏,不占键位空间。
   */
  bindable: boolean
  /** 见 CommandDeliver。 */
  deliver: CommandDeliver
}

/**
 * `context` 那几条各自属于哪一层。
 *
 * 它们此前的语义是「只在自己那块界面里生效」,而**具体是哪块界面从来没有被数据表达过**
 * —— 只写在各自 surface 的代码里,以及 KEYBIND_LABELS 那几个中文名的括号里
 * (「发送消息(输入框内)」「保存文件(代码编辑器)」)。这张表就是把那句括号里的话
 * 变成机器读得懂的东西,`shared/leader.ts` 的 isLeaderEligible 才有可能放开它们。
 *
 * ⚠️ **这张表的完整性由单测守,不是由编译器守 —— 我试过让编译器管,管不了。**
 * `KEYBIND_KINDS` 标注成了 `Record<KeybindAction, KeybindKind>`,所以
 * `(typeof KEYBIND_KINDS)[A]` 取到的是**联合类型 `KeybindKind` 而不是那一条的字面量**;
 * 拿它写 `extends 'context' ? A : never` 的话条件恒假,整个类型静默塌成 `never`,
 * 而下面这个对象字面量会因为「多余属性」报一堆看不懂的错。
 * 于是改成显式登记 + commands.test.ts 里一条双向断言(见那儿的「context 层登记完整」)。
 * 这正是本仓「登记表 + 单测守住派生完整性」那个模式本来的样子。
 */
// ── 四族命令各自活在哪儿 ────────────────────────────────────────────────────
//
// 2026-08-17 之前这里躺着四份**手抄**名单,每份都把 editor / chat / composer / scratch
// 这几个词再写一遍。手抄的问题不是啰嗦,是**新增一层时没有任何东西提醒你去改它们** ——
// 加一块新的正文面板,四份名单全都默默漏掉它,表现是"新面板里 emacs 键位全不好使",不报错。
//
// 现在它们只声明**自己是哪一类地方**,具体落到哪几层由 layers.ts 的家谱展开。
// 展开结果与手抄那四份**逐条相同**(layers.test.ts 有一条断言专门钉这次迁移的等价性),
// 唯一的差别是**顺序**:现在统一按 LAYER_IDS 排,不再跟着当初手写的顺序。

/**
 * emacs 那一族光标命令 —— 判据是「**有正文可走**」,所以是 `text`。
 *
 * 展开成 composer / chat / editor / scratch 四块。三个"没有"仍然成立,只是现在都由
 * layers.ts 的家谱**正面**保证,不再靠这里少写几个词:
 *  · 没有 `terminal` —— 它一个父都不认(见 LAYER_PARENTS 里那段"终端安全说得出口了")。
 *  · 没有 `preview` —— 同样不认父:那儿渲染层收不到键盘事件,而这族全是 renderer-local。
 *  · 没有 `git` / `tasks` / `butler` —— 它们的父是 `list` 不是 `text`。那三块是**行列表**,
 *    上下移动早就有自己那套(list-nav.ts 的 ⌃N/⌃P),两套叠在一起是"一下走两格"。
 *
 * ⚠️ 最后那条**被挖了一个口子**(2026-09-14):`M-<` / `M->` / `⌃U` 走 POINT_EDGE_LAYERS,
 *    在 `list` 那几块里也活着。那条理由本身没被推翻 —— 它说的是**上下移动**会撞
 *    list-nav.ts,而这三条不在那对里。
 *    细账在下面 POINT_EDGE_LAYERS 和 store.ts 的 POINT_EDGE_OK 上。
 */
const POINT_LAYERS = expandLayers(['text'])

/**
 * 光标族里**在单行框里也说得通**的那几条多出来的地盘 —— `text` 之外再加 `text-line`,
 * 于是多出 minibuffer 和 helm 两块。
 *
 * 名单和每一条排除的理由在 store.ts 的 `POINT_LINE_OK`(形状照 KILL_READONLY_OK 的先例)。
 * ⚠️ 这里必须**两个抽象层都写**:`text-line` 的子孙里有 composer/editor/scratch
 *    (它们顺着 `text-edit → text-line` 那条边下来),**但没有 `chat`** —— 对话记录认的
 *    父只有 `text`。只写 `['text-line']` 的话,「⌃F 走一个字」会从对话记录里凭空消失。
 */
const POINT_LINE_LAYERS = expandLayers(['text', 'text-line'])

/**
 * 按句走(⌥A ⌥E)、按括号走(⌃⌥ 那几个)的 —— 凡是能改字的地方,不含对话记录:那儿的光标交给浏览器
 * 按行、按词挪,浏览器的「一句」和这边的断句规则对不上,括号它压根不认。
 */
const SENTENCE_LAYERS = expandLayers(['text-line'])
const SENTENCE_LIKE: ReadonlySet<KeybindAction> = new Set<EmacsPointAction>([
  'forward-sentence',
  'backward-sentence',
  'forward-sexp',
  'backward-sexp',
  'forward-list',
  'backward-list',
  'backward-up-list',
  'down-list',
  'mark-sexp'
])

/**
 * 光标族里**「跳到两头」和 ⌃U** 多出来的地盘 —— `text` 之外再加 `list`,于是多出
 * git / magit / tasks / butler / history / filetree 六块(`chat` 本来就两边都算,不重复);
 * 再加 `doc`:文档预览没有光标可走,但一篇文档当然有开头和结尾,一次翻几屏也数得出来。
 *
 * 名单和判据在 store.ts 的 `POINT_EDGE_OK`。一句话版本:**判据是「这块地方有没有两头」,
 * 不是「有没有字可走」** —— 行列表没有"前一个字",但它有第一行和最后一行,而 emacs 里
 * `M-<` 在 magit buffer / dired / ibuffer 跳的正是那儿。
 *
 * ⚠️ **这是 `list` 第一次拿到 emacs 光标族里的东西**,所以把闸说清楚:能过来的只有这三条,
 *    靠的是 layersOf 里那支**三岔**按 POINT_EDGE_OK 挑人。整族挪过来的话
 *    `next-line`/`previous-line` 会和 list-nav.ts 的 ⌃N/⌃P 叠成"一下走两格"(见
 *    POINT_LAYERS 上那段),而 `forward-char`/`forward-word` 在行列表上压根没有落点。
 *
 * ⚠️ **声明了层就得真接上**:这五块面板各自的 onKeyDown 里要调
 *    `emacsCommandFor(e, <自己那层>)`(照 chat-views.tsx 的先例)。只改这里不接线的话,
 *    设置页 / which-key / M-x / describe-mode 会说"这儿能按"而按下去没反应 ——
 *    那正是本仓反复写的「面板撒谎比面板不存在更糟」。接线处一律挨着已有的 `listNavKey`
 *    调用点,它们是同一个问题的两半。
 */
const POINT_EDGE_LAYERS = expandLayers(['text', 'list', 'doc'])

/** `⌃5` / `⌃-` 的地盘:`⌃U` 那几块,再加底栏和搜索面板的查询框。理由见 store.ts 的 ARG_ACTIONS。 */
const ARG_LAYERS = expandLayers(['text', 'list', 'doc', 'text-line'])

/**
 * 杀死环那一族 —— 判据严了一档:「正文**还得能改**」,所以是 `text-edit`。
 *
 * 差的那一块正是 `chat`:对话记录是**只读**的,「剪到行尾」「粘」在那儿按下去什么都不会
 * 发生,而登记一条按下去没反应的命令正是本仓反复写的那句「面板撒谎比面板不存在更糟」。
 *
 * 这个差别原先是靠 KILL_LAYERS 比 POINT_LAYERS「少写一个 chat」表达的 —— 而"少写一个"
 * 这种事看不见、也没人守。现在它是一句读得出来的话:**对话记录是正文,但不是可改的正文。**
 */
const KILL_LAYERS = expandLayers(['text-line'])
/**
 * 「复制选中那段」(`M-w`)多的那一层 —— 它只**读**不改,所以判据退回 `text`。
 * 读一段对话 → ⌃⎵ 选中 → ⌥W 拿走,那正是用户 2026-08-14 要的「用命令选文字」的收尾动作。
 * 草稿纸的结果抽屉没有光标可走,但每一行有一个值可拿,单独点名。
 */
const KILL_READONLY_LAYERS = expandLayers(['text', 'text-line', 'scratch-result'])

/**
 * 就地改字那一族(store.ts 的 `EMACS_EDIT_ACTIONS`:⌃D ⌃T ⌥T ⌥U ⌥L ⌥C、并行、并空白……)——
 * 判据是「**这一行的字能改**」,所以是 `text-line`。
 *
 * 展开出来是 composer / editor / scratch / minibuffer / helm 五块。前三块是顺着
 * `text-edit → text-line` 那条边下来的,后两块是直接子 —— 这正是 2026-08-17 加 text-line
 * 这一层要买的东西:单行框拿到「删一个字 / 对调 / 变大小写」,但拿不到 ⌃N/⌃P 和段落跳。
 *
 * ⚠️ 少的那一块是 `chat`,而且必须少:对话记录只读,在那儿按 ⌃D「删一个字」是撒谎。
 */
const EDIT_LAYERS = expandLayers(['text-line'])

/**
 * 撤销(⌃/)—— 判据是「**这块地方有一份自己的撤销历史**」。能改字的地方都有;待办面板也有一份
 * (task-undo.ts:勾掉、改期、删除……撤最近一次)。重做没跟着来:那份历史不记「撤掉的是哪几步」。
 */
const UNDO_LAYERS = expandLayers(['text-line', 'tasks'])

/**
 * 增量搜索 —— 判据是「有正文可搜」,同样是 `text`。
 *
 * ⚠️ **这里推翻了一条 2026-08-14 写下的纪律**,所以得把话说清楚。原注释坚持这一族不复用
 * POINT_LAYERS,理由是"四层相同是巧合,判据不同(可走 vs 可搜),写成 `= POINT_LAYERS`
 * 的话改一族会**静默地**改掉另一族"。那个顾虑在手抄名单的世界里完全成立。
 *
 * 换成家谱之后它不再成立,因为两族现在共用的不是**一份名单**,是**一个谓词** ——
 * "这块地方有正文吗"。而"可走"和"可搜"在**层**这个粒度上确实是同一个谓词的两种用法:
 * 有正文就两样都成立,没正文就两样都不成立。
 *
 * 那句顾虑真正指向的情况(某一族要偏离)也有了正面的答法:给它一个**自己的抽象层**,
 * 就像 `text-edit` 之于杀死环那样。草稿纸哪天想去掉搜索,加一层 `text-search` 把 scratch
 * 排除在外,改的是家谱一行,而不是把某份名单里的某个词删掉。
 *
 * 待办和对话历史不在 `text` 底下,是单独点名的:它们有自己的搜索框,在那儿按 ⌃S 就是把光标放进去(同裸键 `/`)。
 * 文档预览(`doc`)也单独点名:它有正文可搜,却没有光标可走,整层归进 `text` 会带上移动和剪贴那几族。
 */
const ISEARCH_LAYERS = expandLayers(['text', 'tasks', 'history', 'doc'])

/**
 * 历史环那两条只在**这一层**里活着,而且是**唯一**只在这一层里的东西。
 *
 * ⚠️ 这个"唯一"是有意义的:minibuffer 层不是一块界面,是**叠在你那块界面上的一小片键位**
 * (见 LAYER_IDS 里那段)。往这一层里塞第三条命令之前先问一句:它在 emacs 里真的是
 * minibuffer-local-map 里的东西吗?不是的话它该归它自己那块界面。
 */
const MINIBUFFER_LAYERS = ['minibuffer'] as const satisfies readonly LayerId[]

/**
 * 多光标、函数、折叠(CODE_ACTIONS)只有代码编辑器会;按行整理(LINE_ACTIONS)、挪缩进和对齐那一批
 * (TEXT_ACTIONS)是能写多行字的地方都行。
 *
 * ⚠️ 批量编辑(`agedit`)里每一行来自不同的文件,写回时按第几行认:挪了行,甲文件的字就写进乙文件。所以那儿
 * 会挪行、增减行的都不放;多光标正合用,函数、折叠在那儿没有意义。
 */
const CODE_LAYERS = expandLayers(['editor'])
const CURSOR_LAYERS = expandLayers(['editor', 'agedit'])
const MULTI_CURSOR = ['mark-next-like-this', 'mark-previous-like-this', 'mark-all-like-this', 'edit-lines'] as readonly string[]
const LINE_LAYERS = expandLayers(['text-edit'])
const LINE_LAYERS_MOVING = LINE_LAYERS.filter((l) => l !== 'agedit')
const LINES_STAY_PUT = ['delete-trailing-whitespace', 'count-words'] as readonly string[]
/** 就地改字那一族里会把几行换个次序的,批量编辑里同样不给。 */
const EDITS_MOVING_LINES = ['transpose-sentences', 'transpose-paragraphs'] as readonly string[]
const EDIT_LAYERS_MOVING = EDIT_LAYERS.filter((l) => l !== 'agedit')

/** 草稿纸自己那几条。光标在它的结果抽屉里时照样算数,不然 ⌘S 会落到底下那个代码文件上。 */
const SCRATCH_PAD = ['scratch', 'scratch-result'] as const
const TEXT_MOVES_LINES = /^(sort-lines|randomize-lines|drag-stuff|multi-line)/

// ⚠️ 值可以写成**一个层**,也可以写成**一串层**(见 Command.layers),也可以写**抽象层**
// (会被 expandLayers 展开)。多条命令共用同一组层的那些整族走 layersOf 里的分支。
const CONTEXT_LAYERS = {
  send: 'composer',
  'cycle-mode': 'composer',
  // `C-j`。凡是写多行字的地方都有 —— 见 store.ts 的 `insert-newline` 上那段。
  'insert-newline': 'text-edit',
  // 注释、重排缩进:都得认得这是什么语言,只有代码编辑器知道。
  'comment-line': 'editor',
  'indent-region': 'editor',
  // 有多行输入框、有代码,⌃R 边打边找得起来的地方。
  'isearch-toggle-word': ['composer', 'chat', 'scratch', 'tasks', 'doc', 'editor', 'agedit'],
  'composer-history-prev': 'composer',
  'composer-history-next': 'composer',
  /**
   * 保存文件 —— **编辑器正文和文件树里都能按**。
   *
   * 写成两个层而不是让 `filetree` 去继承 `editor`:继承是传递的,而 editor 自己继承
   * text-edit → text,文件树会顺着那条链变成一块"正文",光标那一族当场全部展开到它头上
   * (真试过,单测 11 条一起红 —— 详情记在 layers.ts 的 `filetree` 那段)。
   *
   * 这里只有两条命令、两个层,不是会长大的那种名单;而且"这条命令在哪儿能按"本来
   * 就是这张表管的事,不是家谱管的事。
   */
  // ⓘ `doc` 是 2026-09-14 第二轮补的第三个层,补的是一处**当场就会被发现的倒退**:
  //   「代码」tab 里那份渲染出来的 md 现在挂着 `data-focus-region="doc"`(⌘F 要用),而
  //   锚点是**就近取一个**的 —— 于是人在读一份 md 时活跃层从 editor 翻成了 doc,⌘S / ⌘N
  //   当场按不动。这两条的执行器认的是 `editorRefsFor(pid).cmd`(App.tsx),和焦点在哪儿
  //   无关,所以在 doc 层上它们是**真按得动**的,不是为了消红补一格。
  //   ⚠️ 右侧那两种 doc 标签(md 文件标签 / 方案)上同样会放行:保存先问那块文件标签自己
  //   有没有没存的,没有再问**这个项目常驻的那块编辑器**(它一直挂着),仍然有答案,不是空按。
  //   这里管的是直接键与 M-x;前缀路径在哪一层都按得动(key-aliases.ts 的 PATH_LAYERS)。
  // `agedit`(批量编辑)里的保存就是写回,落点也是 `editorRefsFor(pid).cmd`。
  'save-file': ['editor', 'agedit', 'filetree', 'doc'],
  // 新建文件同上。**必须是 editor / filetree 而不是 global**:它落在文件树里选中的那个
  // 位置上,而"选中了什么"只有编辑器面板知道 —— 编辑器没开时这条命令没有落点,归 global
  // 就等于登记了一条按下去什么都不发生的命令(本仓一直在防的那种撒谎)。
  'new-file': ['editor', 'filetree', 'doc'],
  // 定位当前文件同上:落点是"这个项目的编辑器里开着的那个文件",编辑器没开就没有答案。
  'reveal-in-tree': ['editor', 'filetree', 'doc'],
  'page-down': 'scroll',
  'page-up': 'scroll',
  /**
   * ⌘F「在这一屏里找」—— **四个具体层,而且刻意不写抽象层**。
   *
   * 为什么不是 `['text']`:那会展开成 composer / chat / editor / scratch —— 多出来的
   * editor 和 scratch 各有各的麻烦(编辑器里 ⌘F 该是 Monaco 自己那个查找 widget;草稿纸
   * 上这条查找栏还没有落点),而少了的正是最要紧的那两个:**preview 和 tasks 都不是任何
   * 抽象层的后代**(preview 的 LAYER_PARENTS 是空的,tasks 只认 list)。抽象层在这条上
   * 既多给又少给,所以这里逐个写死。
   *
   * 四层各是什么意思:
   *  · `chat` —— 焦点在对话记录里,搜的就是脚下这份时间线。
   *  · `composer` —— 焦点在输入框里(**最常见的那一种**:人打着字忽然想翻上面说过的话)。
   *    它和 chat 搜的是同一块内容 —— 输入框不是一块可搜的容器,它是"我此刻站在对话这边"。
   *  · `preview` —— 焦点在那块原生 WebContentsView 里。这一层**只有主进程报得上来**
   *    (index.ts 的 PREVIEW_LAYERS),而它也是这条命令存在的全部理由:那块视图里的网页
   *    不在渲染层的 DOM 里,isearch / swoop 一个字都搜不到。
   *  · `tasks` —— 待办面板(2026-09-04 加的第四层)。⚠️ **这一层不开那条查找栏**:待办
   *    自己 head 上就有一个「搜标题」框(tasks.tsx 的 `qInput`,边打字边筛),⌘F 在这儿
   *    是把光标送进**那个**框。理由写在 App.tsx 收这条载荷的地方,一句话是:同一块面板上
   *    两个搜索框会各自持有光标,而 2026-09-02 把那个框从筛选浮层搬出来时踩的正是这个。
   *
   * ⚠️ 搜哪一块**不由渲染层猜**:主进程知道这一记来自哪儿(预览视图 / 层栈里有没有
   *    tasks),载荷里直接写明('chat' | 'preview' | 'tasks',见 main/index.ts 的
   *    fireAction)。渲染层这边没有任何一处读得出"焦点在不在那块原生视图里" ——
   *    猜的话表现是"在预览里按 ⌘F,搜的是对话"。
   */
  'find-in-page': ['chat', 'composer', 'doc', 'preview', 'tasks'],
  /**
   * ⌘E 放大/收起输入框(2026-12-15)—— 只在**对话这一侧**:输入框里、对话记录里。
   *
   * ⚠️ 刻意**不写 `text`**:那会展开出 editor / scratch,而编辑器里 ⌘E 是 Monaco 的
   *    「用选中的字查找」(mac 上的默认键位),这一层登记上它,主进程就会把那一记吞掉。
   *    终端、预览、待办、改动列表同理 —— 不在这两层时主进程放行,原主照常收到这一记。
   * ⓘ `chat` 那一层是「读着上面的对话、决定写一段长需求」:落点是同一个框,角标的
   *    onClick 顺手把光标送进去(见 App.tsx 的 runUiCommand)。
   * ⓘ 秘书那块视图报的是 `butler`,不在名单里 —— 它有自己的输入框,这一记不该隔空去
   *    展开主窗口那份。
   */
  'toggle-composer-big': ['chat', 'composer'],
  // 对话记录里按提问走。不带 composer:输入框里这一对键是翻自己发过的话。
  'prev-prompt': 'chat',
  'next-prompt': 'chat',
  // 草稿纸里那条。⌘S 在这一层是「存成 junk 文件」,出了这张纸还是「保存文件」——
  // 同一记键在两层是两条命令,这就是分层要证明的事。
  'scratch-save-junk': SCRATCH_PAD,
  // 草稿纸里呼出工具菜单(JSON / 计算 / 编码 / 文本,见 renderer/scratch-tools.ts)。
  'scratch-tools': SCRATCH_PAD,
  // 草稿纸里在铺满 / 右半屏 / 左半屏之间循环。
  'scratch-fullscreen': SCRATCH_PAD,
  // 算的是正文里光标那一行,光标在结果抽屉里时没有「那一行」。
  'scratch-eval': 'scratch',
  // 待办那三条(TASK_COMMANDS):说的都是「这一条待办」。
  'task-open-link': 'tasks',
  'task-add-note': 'tasks',
  'task-deadline': 'tasks',
  // 终端的拷贝模式 —— 终端层里唯一的一条命令。它只作用在终端上,而且没有直接键,抢不走 shell 的任何一记。
  'terminal-copy-mode': 'terminal',
  // C-g 归 **global 层** —— 它哪儿都该按得动。
  // 它之所以是 `context` 类,不是因为作用域窄,而是因为它**不能被主进程发走**:
  // 终端里 ⌃G 有自己的含义,得让得掉。见 store.ts 的 KEYBIND_KINDS 那条注释。
  cancel: 'global'
  // ⚠️ **emacs 那几族不写在这张表里** —— 它们整族共用同一组层(POINT_LAYERS /
  // KILL_LAYERS / EDIT_LAYERS…),由 layersOf 里那几支直接答。摊进这张表试过,`Object.fromEntries`
  // 的返回类型是 `{[k: string]: …}`,往 `as const satisfies` 的对象字面量里一摊就把
  // 整张表的字面量类型塌掉了(TS2352)。**分开写不是重复登记**:这张表管的是
  // "一条一个样"的那几个,那两族管的是"十几条一个样"。
} as const satisfies Partial<Record<KeybindAction, LayerId | readonly LayerId[]>>

/**
 * 登记了层归属的动作 —— 单测拿它和「KEYBIND_KINDS 里真正是 context 的」对撞。
 *
 * 两个来源:手写那张表 + emacs 那一族(见 layersOf)。**两处都要算进来**,
 * 否则那条双向断言会把整族报成"漏登记",而它们其实登记在另一条路上。
 */
export const CONTEXT_LAYERED_ACTIONS: readonly KeybindAction[] = [
  ...(Object.keys(CONTEXT_LAYERS) as KeybindAction[]),
  ...EMACS_POINT_ACTIONS,
  ...EMACS_KILL_ACTIONS,
  ...EMACS_EDIT_ACTIONS,
  ...EMACS_UNDO_ACTIONS,
  ...ISEARCH_ACTIONS,
  ...MINIBUFFER_ACTIONS,
  ...CODE_ACTIONS,
  ...LINE_ACTIONS,
  ...TEXT_ACTIONS,
  'negative-argument'
]

/**
 * 走 `renderer-local` 投递的那些命令(见 CommandDeliver)。
 *
 * ⚠️ **今天是空的,而这是设计不是遗漏。** 现有那 40 条全都有 `KEYBIND_CHANNELS` 里的通道,
 * 一条都不该改走这一路 —— 改了它们就不再被主进程投递,而那正是它们能在**原生预览视图**
 * 拿着焦点时仍然生效的唯一原因(渲染层那时一个键盘事件都收不到)。
 *
 * 这张表是给 emacs 那批移动/编辑命令留的位置:它们必须就地执行(一记一趟 IPC 等于键盘发涩),
 * 而且天生只在渲染层的某块区域里有意义。**往这里加一条之前先问一句:它在预览视图里
 * 还需不需要生效?需要的话它就不该走这一路。**
 */
const RENDERER_LOCAL_ACTIONS: ReadonlySet<KeybindAction> = new Set<KeybindAction>([
  // emacs 那两族。它们**必须**走这一路:一记移动一趟 IPC 等于键盘发涩,
  // 而且它们操作的是渲染层的选区 / textarea / 杀死环,主进程手里根本没有那些东西。
  ...EMACS_POINT_ACTIONS,
  ...EMACS_KILL_ACTIONS,
  // 行内编辑那一族(⌃D ⌃T ⌥T ⌥U ⌥L ⌥C)同理,而且它们改的是 textarea 里的字 ——
  // 那正是「主进程手里根本没有的东西」最字面的意思。
  ...EMACS_EDIT_ACTIONS,
  // 撤销/重做同理:它们翻的是某个 textarea 自己的那份历史环,那份环整个长在渲染层
  // (undo-ring.ts 的 WeakMap),主进程手里同样什么都没有。
  ...EMACS_UNDO_ACTIONS,
  // 增量搜索同理,而且更硬:它按下去是**进入一个临时态**,之后每一记裸字母都归那个态 ——
  // 那个态整个长在渲染层(选区、提示串、起点),主进程手里一样都没有。
  ...ISEARCH_ACTIONS,
  'isearch-toggle-word',
  // 注释和重排缩进改的是编辑器里那份字,同上。
  'comment-line',
  'indent-region',
  ...CODE_ACTIONS,
  ...LINE_ACTIONS,
  ...TEXT_ACTIONS,
  // 攒着的参数在渲染层(prefix-arg.ts),和它后面那条命令在一处。
  ...ARG_ACTIONS,
  // 历史环那两条同理:它们操作的是底栏那个输入框里的字,主进程手里没有那个东西。
  // 而且它们**必须**不被投递 —— 走通道的话主进程就替 minibuffer 做主了,
  // 而它们要动的是那个输入框自己的历史环(见 defaultKeybindings 里那段)。
  ...MINIBUFFER_ACTIONS
])

/** 这条命令走哪条投递路。 */
export function deliverOf(action: KeybindAction): CommandDeliver {
  return RENDERER_LOCAL_ACTIONS.has(action) ? 'renderer-local' : 'channel'
}

/**
 * 终端拿着焦点时,不带 ⌘ 的 ⌥ 键(含 ⌃⌥)**只有这几条**还归 Selena,别的一律原样交给 shell:
 * ⌥. 是取上一条命令的参数,⌥B / ⌥F 是跳词。前两条是进别的一切的门,⌥⇧/ 在 shell 里没有用处;
 * 拷贝模式出厂没有直接键,但它只在终端里有用 —— 谁给它绑了 ⌥ 键,那一记就该算数。
 *
 * 是白名单,所以新命令配了 ⌥ 键**默认不进终端**。让出去的只是那一记直接键:前缀键和 M-x
 * 在终端里照样发得出去(它们问的是 isCommandActive)。带 ⌘ 的不管 —— 终端里的程序本来就收不到。
 */
export const TERMINAL_ALT_ACTIONS: readonly KeybindAction[] = [
  'leader',
  'run-command',
  'find-references',
  'terminal-copy-mode'
]

/** 这一记是不是「默认归终端」的那种:有 ⌥、没有 ⌘。 */
export const isTerminalAltKey = (sig: string): boolean => sig.includes('alt+') && !sig.includes('meta+')

/**
 * **这条命令自己要读一句输入** —— 按下去会再开一个"问一句话"的框。
 *
 * 它兑现的是 emacs 的 `enable-recursive-minibuffers`(出厂 nil):minibuffer 已经开着的
 * 时候再调用一条要读 minibuffer 的命令,emacs 报 "Command attempted to use minibuffer
 * while in minibuffer" 并**什么都不做**。本仓在 2026-08-15「⌥ 接管 Meta」那一轮欠下了
 * 这条 —— M-p 从 ⌘P 搬走之后 minibuffer 层与外层不再撞签名,于是在底栏输分支名的时候
 * 按 ⌘P 会**穿过**这一层落到 global 的「快速打开」上,当场弹出文件搜索框。
 *
 * ── 判据严格照 emacs:只拦「命令自己要读 minibuffer」──────────────────────────
 * **不是**「凡是抢焦点的都拦」。反例都在表外,而且都是故意的:
 *  · `git-commit` 只是把焦点送进说明框、`git-branch` 只是展开菜单(editor/git.tsx:570/591)
 *    —— 它们不问话,emacs 里对应的也不是 read-from-minibuffer;
 *  · `new-file` 在文件树里开一个内联输入框,那不是 minibuffer;
 *  · `scratch-save-junk` 自动生成文件名(同 open-junk-file),压根不问;
 *  · `describe-key` / `avy-jump` 读的是**一记按键**(read-key-sequence / read-char),
 *    emacs 里这两类在 minibuffer 中本来就用得了。
 * 扩大成"抢焦点就拦"的代价是:在底栏问话时那些命令会变成哑键,而它们此刻本该照常能按。
 *
 * ── 拦在哪儿 ────────────────────────────────────────────────────────────────
 * 主进程 main/index.ts 的 `canFire`(直接键 + 面板列表)和 leader 的 fire 分支各调一次
 * `readsMinibuffer` —— **两处都要**:leader 的 `resolveLeaderKey` 只认层,而「正问着话」不是一层,只堵 canFire
 * 的话盲按 `⌥M p f` 照样开得出文件搜索框(前缀面板只是不列它,没有不让按)。
 */
const READS_MINIBUFFER_ACTIONS: ReadonlySet<KeybindAction> = new Set<KeybindAction>([
  // 「项目里找文件」,读一个文件名。本条就是那个 bug 本人。
  'quick-open',
  // 「找文件」(⌃X ⌃F)、「这个仓库」(⌃X ⌃L)。同上。
  'find-file',
  'helm-ls-git',
  // M-x 本人。emacs 里在 minibuffer 中按 M-x 报的就是上面那句话。
  'run-command',
  // helm 的四条入口(2026-08-17)。它们和上面两条是**同一个形状**:开一块贴底面板、
  // 焦点进它自己的输入框、读一个串。底栏正问着话的时候再开一块出来,两块面板会叠在同一条
  // 底栏上 —— 而 helm 那边 `openHelm` 的独占守卫只拦 helm 自己,拦不住"minibuffer 开着"。
  //
  // ⚠️ `helm-resume` 也在表里。它看起来"不读串"(串是上次留下的),但它开出来的那块面板
  //    照样把焦点吃进去、照样等你接着打字 —— 判据是**这条命令会不会让你落进一个要打字的
  //    地方**,不是"它自己有没有 prompt"。
  'helm-mini',
  'helm-resume',
  'helm-swoop',
  'helm-ag',
  'helm-ag-at-point',
  // 「走过的位置」(2026-09-08)。同一个形状 —— 它开的就是一块 helm(见 store.ts 的
  // HELM_COMMANDS:那张表按投递方式分族,所以这条没有 `helm-` 前缀却在里面)。
  'jump-list',
  // 「切换项目(含没打开的)」(2026-09-18,leader `p p`)。同上 —— 开的是一块 helm。
  'switch-project',
  // 「本对话文件」(2026-10-31,leader `f r`)。同上 —— 开的是一块 helm。
  'session-files',
  // 最近打开过的、搜开着的文件、搜这个目录。同上。
  'recent-files',
  'search-open-files',
  'search-dir',
  // 「给项目改个名」(2026-09-18,leader `p R`)—— 它开的是底栏那个 readString。
  'rename-project',
  // 「暂存文件」(leader `g S`)在底栏问暂存哪几个(magit 的 readString;经典改动列表里是一块 helm)。
  'git-stage-files',
  // 「给当前对话改个名」「换风格包」—— 前者开 readString,后者开 completingRead。
  'rename-chat',
  'pick-skin',
  // 跑测试 / 构建 / dev(2026-09-19,leader `p T` / `p c` / `p u`)。
  //
  // ⚠️ 这三条是这张表里**唯一"有时候才读"**的:这一档只有一条命令时它们直接就跑了,
  //    撞上多条才开一块 helm 出来挑。按上面那条严格判据它们本该在表外,收进来是**故意
  //    偏保守**一档 —— 两种错的代价不对称:漏掉的表现是"在底栏输分支名时按 `p T`,
  //    一块 helm 叠在同一条底栏上"(两块面板抢同一个位置,而 openHelm 的独占守卫只拦
  //    helm 自己);多收的表现是"正在输分支名时这三记是哑的",而那一刻本来也不该跑测试。
  'run-test',
  'run-build',
  'run-dev',
  // 另存为、复制一份:问存到哪儿。
  'write-file',
  'copy-file',
  // 开始计时:光标不在哪条待办上就开一块 helm 出来挑。取消计时:先开一块问一句。
  'clock-in',
  'clock-cancel',
  // 逐个问的替换:先问换什么、换成什么。
  'query-replace',
  // 书签:问叫什么名字 / 开一块 helm 出来挑。
  'bookmark-set',
  'bookmark-jump',
  'bookmark-list',
  // 眼前的网址全打开:多了先问一句。
  'link-open-all',
  // 停命令:同时跑着好几条时开一块 helm 出来挑,同上那三条的理由。
  'stop-command',
  // 对齐哪个正则。
  'align-repeat',
  // 转到行:没给 ⌃U 参数时问行号。
  'goto-line',
  // 最近按过的键:列在一块 helm 里。
  'view-lossage',
  // 给刚录的宏起名(App.tsx 里 readString『给这个宏起个名字』)。
  'macro-save',
  // 重放几遍(App.tsx 里 readNumber『重放几遍?』)。
  'macro-play-n',
  // 放哪个存过的宏(App.tsx 里 completingRead『放哪个存过的宏』)。
  'macro-play-saved'
])

/**
 * minibuffer 已经开着的时候,这条命令该不该被拒掉。
 *
 * ⚠️ 拒掉 ≠ 吞掉:主进程那边 `routeShortcut` 因此返回 false,**这一记原样放行到渲染层**,
 *    由底栏那个输入框自己处理(⌘P 在里面没绑任何东西,于是就是一记没人要的键)。
 *    这正是 emacs 的表现 —— 提示一句、光标不动、缓冲区不变。
 */
export function readsMinibuffer(action: KeybindAction): boolean {
  return READS_MINIBUFFER_ACTIONS.has(action)
}

/** 登记表的完整性由单测守(同 CONTEXT_LAYERED_ACTIONS)—— 导出的就是这一份,不另抄。 */
export const MINIBUFFER_READING_ACTIONS: readonly KeybindAction[] = [...READS_MINIBUFFER_ACTIONS]

/**
 * ⌃X z(重复上一条)**肯重复的**那些。白名单,不是「推送、提交、删除、发送除外」的黑名单:
 * 两种写法漏登记一条的代价不一样 —— 白名单漏了,底栏说一句「不重复」;黑名单漏了,多按一下 z
 * 就再推送一次。所以新命令默认不重复,要重复的自己进来。
 *
 * 收的判据:来一次和来五次是同一件事的多少之分(走几格、删几个字、宽几格),而且退得回来。
 * 关标签、发送、git 那几条、宏,一条都不收;开面板、进搜索那种再来一次也没有意义,也不收。
 * `universal-argument` 不收:它是参数,不是命令。
 */
export const REPEATABLE_ACTIONS: ReadonlySet<KeybindAction> = new Set<KeybindAction>([
  ...EMACS_POINT_ACTIONS.filter((a) => a !== 'universal-argument'),
  ...EMACS_KILL_ACTIONS,
  ...EMACS_EDIT_ACTIONS,
  ...EMACS_UNDO_ACTIONS,
  'insert-newline',
  'mark-next-like-this',
  'mark-previous-like-this',
  'beginning-of-defun',
  'end-of-defun',
  'expand-region',
  'contract-region',
  'duplicate-line',
  // 自己不做事、只进连按态的那三条除外:「再来一次」没有意义。
  ...TEXT_ACTIONS.filter((a) => !a.endsWith('-transient')),
  'composer-history-prev',
  'composer-history-next',
  'page-down',
  'page-up',
  'scroll-other',
  'scroll-other-down',
  'prev-prompt',
  'next-prompt',
  ...TAB_STEPS,
  'reopen-tab',
  'next-right-tab',
  'prev-right-tab',
  'reopen-right-tab',
  'toggle-workspace',
  'cycle-project-back',
  'jump-back',
  'jump-forward',
  'last-tab',
  'other-panel',
  'last-panel',
  'panel-left',
  'panel-down',
  'panel-up',
  'panel-right',
  'layout-undo',
  'next-error',
  'previous-error',
  'goto-last-change',
  ...RESIZE_COMMANDS,
  'zoom-in',
  'zoom-out'
])

/** `layersOf` 的兜底值。模块级常量:每次调用新建数组会让上层那些 memo 白白失效。 */
const GLOBAL_ONLY: readonly ConcreteLayerId[] = ['global']

/**
 * CONTEXT_LAYERS 那张表里每一项展开之后的样子。**在模块加载时算一次**。
 *
 * 同 GLOBAL_ONLY 的理由,只是更硬:`layersOf` 在按键热路径上被调用(renderer 的
 * emacs-keys.ts 每记键都问一次),而 `expandLayers` 要走一遍全部具体层的祖先链。
 * 那点开销单次不算什么,但每次都返回**新数组**会让上层的 memo 全部失效 —— 这才是真代价。
 *
 * 今天表里全是具体层,展开等于它自己;预先展开是为了让**将来往表里写抽象层**这件事
 * 不需要再动 layersOf 一行(比如某条命令想登记成"凡是列表的地方都能按")。
 */
const CONTEXT_LAYERS_EXPANDED: Readonly<Partial<Record<KeybindAction, readonly ConcreteLayerId[]>>> =
  Object.fromEntries(
    Object.entries(CONTEXT_LAYERS).map(([k, v]) => [k, expandLayers(typeof v === 'string' ? [v] : v)])
  )

/**
 * 一个可绑键动作属于**哪几层**。恒为非空数组。
 *
 * `global` 与 `family` 两类都归 `['global']`:前者本来就是「哪个 view 拿着焦点都得能按」,
 * 后者(⌘1-9 标签编号)同理。只有 `context` 需要查表。`digit-argument` 例外:它是编号那一类,
 * 但终端里 `⌃数字` 归 shell。
 *
 * ⚠️ 查不到时给 `['global']` 是**兜底,不是设计** —— 一条 context 命令落到 global 上,
 * 就成了 leader.ts 警告过的那种更坏的情况(只该在自己那块里跑的命令,在哪儿都按得动)。
 * 真正的闸在单测里:漏登记一条,「context 层登记完整」当场红。
 *
 * ⚠️ **返回的是新数组还是表里那一份,调用方都不许改** —— 它是 COMMANDS 的一部分。
 */
export function layersOf(action: KeybindAction): readonly ConcreteLayerId[] {
  return TASK_TEXT_LAYERS.get(action) ?? familyLayers(action)
}

function familyLayers(action: KeybindAction): readonly ConcreteLayerId[] {
  // emacs 那几族整族同层,单独几支(理由见 CONTEXT_LAYERS 末尾那条注释)。
  //
  // 光标族分**三档**(按句、按括号走的另算)、杀死族分两档,而两处的形状是同一个:整族一个默认层集,再由一张
  // 小名单(POINT_EDGE_OK / POINT_LINE_OK / KILL_READONLY_OK)把「判据更松的那几条」
  // 挑出来给更大的层集。三张名单和每一条的理由都写在 store.ts 里,别在这儿重述。
  //
  // ⚠️ **EDGE 必须排在 LINE 前面**,尽管两张名单今天不交叠(缓冲区两头正是 POINT_LINE_OK
  //    明确没收的那一对)。写死一个顺序是为了「哪天真交叠了,赢的是哪张」有个确定答案 ——
  //    而答案该是 EDGE:它给的层集更大(text+list ⊋ text+text-line 在列表那一侧)。
  //    commands.test.ts 有一条钉着两张名单互斥。
  if (isEmacsPointAction(action)) {
    if (SENTENCE_LIKE.has(action)) return SENTENCE_LAYERS
    if (POINT_EDGE_OK.includes(action)) return POINT_EDGE_LAYERS
    return POINT_LINE_OK.includes(action) ? POINT_LINE_LAYERS : POINT_LAYERS
  }
  if (isArgAction(action)) return ARG_LAYERS
  if (isEmacsKillAction(action)) {
    return KILL_READONLY_OK.includes(action) ? KILL_READONLY_LAYERS : KILL_LAYERS
  }
  if (isEmacsEditAction(action)) return EDITS_MOVING_LINES.includes(action) ? EDIT_LAYERS_MOVING : EDIT_LAYERS
  // 重做和就地改字那一族同一组层(「这一行的字能改」),见 store.ts 的 EMACS_UNDO_ACTIONS 上那段;
  // 撤销多一块待办面板。
  if (isEmacsUndoAction(action)) return action === 'undo' ? UNDO_LAYERS : EDIT_LAYERS
  if (isIsearchAction(action)) return ISEARCH_LAYERS
  if (isMinibufferAction(action)) return MINIBUFFER_LAYERS
  if (isCodeAction(action)) return MULTI_CURSOR.includes(action) ? CURSOR_LAYERS : CODE_LAYERS
  if (isTextAction(action)) return TEXT_MOVES_LINES.test(action) ? LINE_LAYERS_MOVING : LINE_LAYERS
  if (isLineAction(action)) return LINES_STAY_PUT.includes(action) ? LINE_LAYERS : LINE_LAYERS_MOVING
  return CONTEXT_LAYERS_EXPANDED[action] ?? GLOBAL_ONLY
}

/** 自己那一族的层之外,待办里打字的地方也做得了的(见 layers.ts 的 `task-text`)。只能靠前缀键、M-x 走到的才要点名。 */
const TASK_TEXT_LAYERS: ReadonlyMap<KeybindAction, readonly ConcreteLayerId[]> = new Map(
  [...RICH_TEXT_ACTIONS, 'upcase-region' as const, 'downcase-region' as const, 'kill-back-to-indentation' as const].map((a) => [
    a,
    expandLayers([...familyLayers(a), 'task-text'])
  ])
)

/**
 * 全部命令。**顺序 = KEYBIND_ACTIONS 的顺序**,而那一条又等于 KEYBIND_LABELS 的键序。
 *
 * 为什么顺序要说死:它是 M-x 面板在「没有输入任何筛选词」时的行序,而那块面板和 which-key
 * 一样是**空间记忆**(见 shared/keybinds.ts 那三条不变式)。按「谁能按谁排前面」之类的规则
 * 排,同一条命令每次落在不同格子里,那块面板就白画了。
 */
export const COMMANDS: readonly Command[] = KEYBIND_ACTIONS.map((id) => ({
  id,
  label: KEYBIND_LABELS[id],
  layers: layersOf(id),
  bindable: true,
  deliver: deliverOf(id)
}))

const BY_ID = new Map<CommandId, Command>(COMMANDS.map((c) => [c.id, c]))

/** 按 id 取一条。不认识给 null —— 调用方多半来自跨进程载荷或落盘数据,不值得为它抛。 */
export function commandById(id: string): Command | null {
  return BY_ID.get(id as CommandId) ?? null
}

/** 这坨东西是不是一个认识的命令 id。IPC / 存档载荷进状态机之前先过这道(同 isPanelId 的理由)。 */
export function isCommandId(v: unknown): v is CommandId {
  return typeof v === 'string' && BY_ID.has(v as CommandId)
}

// ── 命令 id 在 IPC 上的两种附加写法 ──────────────────────────────────────────
//
// `shortcut:run-command` 和 `shortcut:local-command` 传的都是一个字符串(命令 id)。下面两种
// 局面 id 自己说不清,各加一点点 —— 两头共用同一对函数,写法只有这一处。

/** 编号那一族(⌘1-9)带着数字执行:`select-tab 3`。没有数字的 id = 还不知道是第几个。 */
export const numberedCommand = (id: CommandId, n: number): string => `${id} ${n}`

/** 拆开 `shortcut:run-command` 的载荷(跨进程来的,不可信)。不认识的给 null。 */
export function parseRunCommand(raw: unknown): { id: CommandId; digit: number | null } | null {
  if (isCommandId(raw)) return { id: raw, digit: null }
  const m = typeof raw === 'string' ? /^(\S+) ([1-9]\d?)$/.exec(raw) : null
  return m && isCommandId(m[1]) ? { id: m[1], digit: Number(m[2]) } : null
}

/**
 * 主进程**没有执行**这一条,捎回渲染层让它在底栏说一句为什么:`!save-file`。
 *
 * 加个 `!` 而不是原样发 id:原样发的意思是「请你就地执行」(见 CommandDeliver),两件事
 * 相反。不认识这个写法的一方查不到这条命令,什么都不会做 —— 那正是安全的一侧。
 */
export const refusedCommand = (id: string): string => `!${id}`

/** 拆开 `shortcut:local-command` 的载荷。 */
export function parseLocalCommand(raw: string): { id: string; refused: boolean } {
  return raw.startsWith('!') ? { id: raw.slice(1), refused: true } : { id: raw, refused: false }
}
