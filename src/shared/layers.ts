// **层的家谱** —— 「哪些层是同一类地方」的唯一登记处。
//
// P4-3:emacs 那批纯逻辑模块(avy/helm/kill-ring/minibuffer/…)已经搬去
// `renderer/src/emacs/` 了,这一份**没有跟着搬** —— 它被 `./commands.ts`/`./keymap.ts`/
// `./leader.ts` 引用,而这三个文件本身是 `main/index.ts` 会 import 的(主进程要按层过滤能
// 执行哪些命令),所以它是主进程真正可达的代码,搬去 renderer-only 目录会破坏 main 的构建。
//
// 它和隔壁 `./keymap.ts` 分工明确,两个文件都别越界:
//   · **layers.ts(本文件)**:层与层的关系。text 是什么、谁继承谁。不认识"键"这个概念。
//   · **keymap.ts**:一记按键此刻是哪条命令。不认识"继承"这个概念 —— 它拿到的
//     `Command.layers` 已经是展开好的具体层。
//
// ── 为什么要有它 ────────────────────────────────────────────────────────────
// 分层之前,「这一族命令活在哪几层」是**手抄**的:commands.ts 里并排躺着 POINT_LAYERS、
// KILL_LAYERS、KILL_READONLY_LAYERS、ISEARCH_LAYERS 四份名单,每份都把 editor / chat /
// composer / scratch 这几个词再写一遍。手抄名单的问题不是啰嗦,是**新增一层时没有任何东西
// 提醒你去改它们** —— 加一块新的正文面板,四份名单全都默默地漏掉它,表现是"新面板里 emacs
// 键位全不好使",而且不报错。
//
// 换成继承之后,一块新面板只需要回答一个问题:**你是哪一类地方**。答 `['text-edit']`,
// 上面那四族当场全部生效,一份名单都不用改。
//
// ── 与 emacs 的差别:有序多父 ────────────────────────────────────────────────
// emacs 是单链(`set-keymap-parent` 只有一个 parent)+ minor-mode 列表补充。本仓允许一层
// 声明**多个**父层,因为 `chat` 确实同时是两类地方:它是一串气泡(行列表,n/p 走行),
// 也是一片只读正文(⌃F 走字、⌃S 能搜)。用单链表达它就得在 list 和 text 之间二选一,
// 另一半只能再手抄回去 —— 那正是这次要消掉的东西。
//
// 代价是要说死顺序:**深度优先、按声明顺序、先命中先赢**。`chat: ['list','text']` 意味着
// 同一记裸键 list 和 text 都登记过时,list 那条赢。这条由 layers.test.ts 钉着。
//
// ── 依赖方向 ────────────────────────────────────────────────────────────────
//     panels.ts → store.ts → keybinds.ts → **layers.ts** → commands.ts → leader.ts / keymap.ts
//
// `LAYER_IDS` 和 `LayerId` 从 commands.ts 搬到了这里(commands.ts 仍然 re-export 它们,
// 所以既有的几十处 import 一个字都不用改)。搬家的理由很实在:parents 表要写 LayerId,
// 而 commands.ts 要读 parents 表 —— 留在原处就是一个环。

/**
 * **抽象层** —— 它们不是界面上的任何一块地方,只是「这一类地方」的名字。
 *
 * ⚠️ 抽象层**永远不进层栈**。渲染层报不上来(它只会报 `data-focus-region` 翻译出的具体层),
 * 就算被伪造报上来也会被 `coerceLayerStack` 丢掉(见 keymap.ts,那条由单测钉着)。
 * 它们只出现在两个地方:别的层的 `parents` 里,以及一条命令的**声明**里。
 */
export const ABSTRACT_LAYER_IDS = [
  /**
   * **有正文可走、可搜** —— 光标能在字里移动的地方。
   *
   * 判据是「有正文」,不是「能改」:对话记录是只读的,但 ⌃F 走一个字、⌃S 搜一段话、
   * ⌃⎵ 选中再 ⌥W 拿走,这些在只读正文上全都成立。能改的那半边在 `text-edit`。
   */
  'text',
  /**
   * **正文还能改** —— 继承 `text`,再多出「杀死环」那一族(⌃K 剪到行尾、⌃Y 粘回来)。
   *
   * 它的存在就是为了让 `chat` 停在 `text` 上:那两族的差别原先是靠 KILL_LAYERS 比
   * POINT_LAYERS「少写一个 chat」表达的,而"少写一个"这种事看不见,也没人守。
   * 现在它变成一句能读出来的话:**对话记录是正文,但不是可改的正文。**
   */
  'text-edit',
  /**
   * **一行可以打字的地方** —— 底栏的 minibuffer、helm 的查询框那种单行输入。
   *
   * ⚠️ 它**不是 `text-edit` 的父**,尽管名字听着像"更小的 text-edit"。家谱是反过来的:
   *    `text-edit` 声明 `['text', 'text-line']`,也就是「多行可改的地方 = 一片正文 + 一行
   *    能打字的地方」。这个方向是**唯一能同时满足两条**的:
   *      ① 单行框拿到单行编辑键(⌃A/⌃E/⌃K/⌃Y/⌃D/⌃T…),但**拿不到** ⌃N/⌃P/段落/⌃⎵ ——
   *         那些属于 `text`,而 minibuffer / helm 不是 `text` 的后代;
   *      ② `expandLayers(['text'])` 和 `expandLayers(['text-edit'])` 的结果**一个字不变**
   *         (composer/chat/editor/scratch 和 composer/editor/scratch)—— 加这一层没有把
   *         任何一条既有命令悄悄扩散到新地方去,而这正是加抽象层最容易犯的错。
   *    反过来把 text-line 当 text-edit 的父,minibuffer 就会连 ⌃N 一起继承下去 ——
   *    而 helm 的 ⌃N 是「下一条候选」,那是它最核心的一记键。
   *
   * ⚠️ 于是 `text-edit` 和 minibuffer / helm 是**兄弟**(同为 text-line 的子),不是父子。
   *    加第三个单行地方时照抄 minibuffer 那一行就行。
   */
  'text-line',
  /**
   * **一串可以逐行走的东西** —— n/p 上下、Enter 打开这一行、`/` 就地找。
   *
   * ⚠️ 它和 `text` **刻意没有任何继承关系**,两边都不是对方的父。一块面板可以两个都是
   * (见 `chat`),但"行"和"字"是两个正交的轴 —— 把 list 挂到 text 底下的话,输入框
   * (纯 text)会莫名其妙地继承到 `/`、`?` 这些裸键,而那正是打字要用的字符。
   */
  'list'
] as const
export type AbstractLayerId = (typeof ABSTRACT_LAYER_IDS)[number]

/**
 * **具体层** —— 界面上一块**能拿到键盘焦点**的区域,渲染层报得上来的就是这些。
 *
 * ⚠️ 加一层就要回答一个问题:**渲染层怎么知道它此刻活着**。答不上来的层不要加 ——
 * 一个永远不会进活跃栈的层,等于把它下面的命令永久禁用掉了。
 */
export const CONCRETE_LAYER_IDS = [
  'global',
  /** 输入框(主对话 / 秘书对话共用这一层)。 */
  'composer',
  /** 对话记录本身 —— 光标在消息之间走的那块。 */
  'chat',
  /** 代码编辑器(Monaco)。 */
  'editor',
  /**
   * **批量编辑**(搜索结果摊成一份能改的正文,editor/ag-edit-pane.tsx)。
   *
   * 里头也是一个 Monaco,单独一层是因为 ⌃C 在这儿是它自己的前缀(⌃C ⌃C 写回):前缀根 ⌃C 得
   * 对它让路(leader.ts 的 yieldTo),而代码编辑器里那一记要开树。
   */
  'agedit',
  /**
   * 编辑器左边那棵**文件树**。
   *
   * 它是 `editor` 的一块子区域,而不是另一块面板 —— 这一点由 `LAYER_PARENTS.filetree`
   * 认 editor 当父来表达,别把它改成平级(理由写在那儿)。
   */
  'filetree',
  /** 代码库管理的经典改动列表(editor/git.tsx)。magit 是另一层,见下一条。 */
  'git',
  /**
   * **magit**(magit/magit.tsx)。
   *
   * 和 'git' 分开,判据同 perm / helm:**这块地方的键位表不一样**。magit 整套键归它自己
   * (shared/magit/keys.ts),`C-x` 也是 —— 前缀根得对它让路(leader.ts 的 yieldTo),而经典
   * 改动列表没有自己的 `C-x`,跟着让路就连 `C-x C-f` 都没了。
   *
   * 父和 'git' 一样是 list:M-x 与 ⌥M 里能用的命令两边逐条相同(commands.test.ts 钉着),
   * 哪条命令都不用登记两遍。
   */
  'magit',
  /** 底部集成终端。 */
  'terminal',
  /**
   * 终端旁边那几页里的**诊断**(editor/diag-panel.tsx)。
   *
   * 为它单开一层只为答一句「人在哪一块」:⌥M w d / ⌃X 0 收的是光标所在的那一块,没有层就答不上来。
   * 渲染层认的是面板容器上的 `data-layer="diag"`。
   */
  'diag',
  /** 待办面板。 */
  'tasks',
  /**
   * **待办里正在打字的地方**:备注、标题、录入框。
   *
   * 渲染层把它**垫在 `tasks` 底下**报(layer-report.ts),不盖在上面:待办自己的键照旧先算,「人在哪块面板」
   * 答的也还是待办。有了它,主进程才分得清人停在清单上还是在写字 —— ⌥M x 那几条只该在写字的时候列出来。
   *
   * ⚠️ 不认任何父。正文那几族的直接键在这些框里由渲染层自己接;认了 text-edit,面板就会列出一堆备注里
   * 还没做的。做得了的由 commands.ts 逐条点名。
   */
  'task-text',
  /**
   * 左边那条**历史会话**列表。
   *
   * ⚠️ 它是这一轮**新加的层** —— 在此之前这块面板一条键盘路径都没有:全文只有一处
   * onKeyDown,还是重命名输入框上的 Enter。也就是说它此前只能用鼠标。
   */
  'history',
  /** 秘书面板。 */
  'butler',
  /**
   * **权限确认卡**(「AI 想动你的东西,先问一句」那张卡)。
   *
   * 它是一层而不是"chat 里的一块",判据同 helm 与 minibuffer 那条:**这块地方的键位表
   * 不一样**。`n` 在 chat 层是「下一个气泡」(从 list 继承的),而在这张卡上必须是「拒绝」
   * —— 同一记键两个意思,只有分层分得开。最内层覆盖外层正是这套机制存在的理由。
   *
   * ⚠️ 它**不认任何父**(`LAYER_PARENTS.perm = []`)。认 list 的话会把 n/p/g/G/Enter 一起
   * 继承过来,而这张卡上没有"行"可走;认 text 的话 y/n 就一条都登记不了(text 层禁裸键)。
   */
  'perm',
  /** **提问卡**(AI 问你几个选择题那张)。单独一层的理由同上:`n` 在这儿是「下一个选项」。 */
  'ask',
  /** 通知中心那块浮层。 */
  'notif',
  /** 原生预览视图拿着焦点时 —— **这一层由主进程自己判定**,不等渲染层上报。 */
  'preview',
  /**
   * **右面板里那份文档** —— md 文件预览、方案(doc)标签。
   *
   * 它和上面那个 `preview` 是**同一块地方的两种东西**,但必须分开:`preview` 是原生
   * `WebContentsView`(文档不在渲染进程里,只能请 Chromium 去找),而这一层是渲染层自己
   * 画出来的一大块 HTML —— 找法完全不同(见 store.ts 的 FindScope)。
   *
   * ⚠️ 它是 2026-09-14 补的,补的是一个**从来没接上过**的洞:在这之前 md / 方案 标签
   *    压根没有自己的层,`findScopeFor` 于是只能落到 `chat` —— 表现是"在预览页按 ⌘F,
   *    查找框弹在会话面板上"。不是竞态,是这条路当初就没修。
   */
  'doc',
  /**
   * **右侧面板里没有自己那一层的地方** —— 站点标签的地址栏和工具条、图片、源码档。
   *
   * 只为了答一句「人在左边还是右边」:⌃X K 在右边关右侧标签,别处关对话标签
   * (key-aliases.ts)。没有它,在地址栏里按就把对话关掉了。渲染层认的是右侧面板容器上的
   * `data-layer="right"`(layer-report.ts),离焦点更近的锚点恒优先。
   */
  'right',
  /**
   * 草稿纸浮层(emacs 的 `*scratch*`)。
   *
   * 它是本仓**第一层"局部键位只在这块浮层里活着"** —— `⌘S` 在这儿是「存成 junk 文件」,
   * 出了这张纸就还是「保存文件」。这正是分层 keymap 要证明的那件事。
   */
  'scratch',
  /**
   * 草稿纸里的**结果抽屉**(「可视化」摆出来的那棵树)。
   *
   * 它嵌在草稿纸里,却得单独一层:纸上每个字母都是打字,这儿 `n` 是下一行、`q` 是收起。
   * 草稿纸自己那几条命令(存、工具菜单、换大小)在这儿照样算数,是那几条自己多声明了这一层
   * (commands.ts 的 CONTEXT_LAYERS)—— 不能靠认 `scratch` 当父,那会把打字那一族也继承过来。
   */
  'scratch-result',
  /**
   * **minibuffer**(问一句话的那条底栏)。
   *
   * ⚠️ 它和别的层的关系是**叠加,不是替换** —— 开着的时候层栈是
   * `[global, 你来的那层, minibuffer]`,而不是 `[global, minibuffer]`。
   * 这正是 emacs 的语义:`M-x` 在**你来的那个 buffer** 里执行命令,minibuffer 只是多
   * 长了一层自己的 keymap。渲染层那侧靠 layer-report.ts 的 pushLayer 实现。
   *
   * 它存在的理由有两条,而且**两条都还在**:
   *  · 那两条历史键 `M-p` / `M-n`(现在是 ⌥P / ⌥N)只在这条底栏里是「翻这条提示的历史」,
   *    出了它就没有这条提示了。同样两记键在输入框里翻的是发过的话(composer-history-*),
   *    靠层分辨。
   *  · **递归 minibuffer 的闸**(2026-08-16):底栏问着分支名的时候按 ⌘P,不该再弹一个
   *    文件搜索框出来 —— emacs 的 `enable-recursive-minibuffers` 默认就是 nil。
   *    这条闸认的就是这一层,见 commands.ts 的 READS_MINIBUFFER_ACTIONS。
   */
  'minibuffer',
  /**
   * **helm**(源 / 动作 / 标记那块贴底面板)。
   *
   * 它和 minibuffer 是**两层**,不是一层的两档 —— 判据是"这块地方的键位表一不一样":
   * minibuffer 里 ⇥ 是补全、⌃⎵ 什么都不是;helm 里 ⇥ 是「看一眼」(没东西可看的源才退回
   * 补全/动作菜单)、⌃Z 是「这一条还能怎么用」、⌃⎵ 是标记。
   * 合成一层的话这四记键要在同一张表里按"有没有候选"分叉,而那正是分层机制要消掉的东西。
   *
   * ⚠️ 它和 minibuffer 一样是**叠**上去的:层栈是 `[global, 你来的那层, helm]`。
   * 面板根节点要同时带 `data-layer-transparent` **和** `pushLayer('helm')`,缺一不可
   * (理由逐字同 minibuffer,见 minibuffer.tsx 文件头)。
   */
  'helm',
  /**
   * 翻屏那一族的特殊层。它们的归属是**动态**的:renderer/emacs-scroll.ts 用一套栈式注册,
   * 由最近挂载的滚动容器接管(这其实是本仓早就有的一次分层实践,先于本文件)。
   * 所以不把它们钉在 'chat' 上 —— 那会说谎。
   */
  'scroll'
] as const
export type ConcreteLayerId = (typeof CONCRETE_LAYER_IDS)[number]

/**
 * 一条命令**能声明**的层 —— 具体层 + 抽象层。
 *
 * ⚠️ 顺序 = 具体层在前、抽象层在后,而这个顺序是有用处的:`expandLayers` 按本表的下标
 * 排展开结果,于是「一条命令属于哪几层」的答案在任何输入顺序下都一样。自省面板和
 * `⌥M h k` 都会把它读给人看,顺序抖动就是空间记忆抖动。
 */
export const LAYER_IDS = [...CONCRETE_LAYER_IDS, ...ABSTRACT_LAYER_IDS] as const
export type LayerId = (typeof LAYER_IDS)[number]

const CONCRETE_SET: ReadonlySet<string> = new Set<string>(CONCRETE_LAYER_IDS)
const ABSTRACT_SET: ReadonlySet<string> = new Set<string>(ABSTRACT_LAYER_IDS)

/**
 * 这一层是界面上真实的一块地方吗(= 层栈里可以出现吗)。
 *
 * 收 `unknown` 而不是 `LayerId`:它的两类调用方需求不同 —— 一类手里已经有 LayerId
 * (问"这个是抽象的还是具体的"),另一类手里是**跨进程来的垃圾**(coerceLayerStack)。
 * 收窄成 LayerId 的话后者得先 `as never` 骗过去,而那种写法会把一道真实的闸伪装成杂音。
 */
export function isConcreteLayer(v: unknown): v is ConcreteLayerId {
  return typeof v === 'string' && CONCRETE_SET.has(v)
}

/** 这一层只是「一类地方」的名字吗。 */
export function isAbstractLayer(v: unknown): v is AbstractLayerId {
  return typeof v === 'string' && ABSTRACT_SET.has(v)
}

/**
 * **每一层继承谁**。这张表就是这个文件的全部内容,别的都是围着它转的工具。
 *
 * 读法:`chat: ['list', 'text']` = 「对话记录既是行列表,也是只读正文」。
 * 写法只有一条纪律:**回答"你是哪一类地方",不要回答"你需要哪些命令"**。
 * 后者是从结果倒推,写出来的表会在下一次加命令时立刻过期。
 */
export const LAYER_PARENTS: Readonly<Record<LayerId, readonly LayerId[]>> = {
  // ── 抽象层自己 ────────────────────────────────────────────────────────────
  text: [],
  // 「多行可改的地方」= 一片正文 + 一行能打字的地方。**两个父的顺序在这里不重要**
  // (它们没有共同的后代,也不登记同一记裸键),但方向很重要 —— 见 text-line 上那段。
  'text-edit': ['text', 'text-line'],
  'text-line': [],
  list: [],

  // ── 具体层 ────────────────────────────────────────────────────────────────
  /**
   * **global 不继承任何东西,也没有任何层继承它。**
   *
   * 这看着别扭,但它是对的:global 的语义是「哪块面板拿着焦点都能按」,那件事由
   * `normalizeStack` 把 'global' 永远垫在栈底兑现(keymap.ts),不是由继承兑现。
   * 让别的层 `parents: ['global']` 的话,`expandLayers(['global'])` 会展开成全部层,
   * 那张表就再也回答不了「这条命令到底是全局的还是局部的」。
   */
  global: [],

  composer: ['text-edit'],
  editor: ['text-edit'],
  // 正文那一族归它,`editor` 点名的那几条(存盘除外)不归:新建文件、关右侧标签说的都不是这一块。
  agedit: ['text-edit'],
  scratch: ['text-edit'],
  'scratch-result': ['list'],

  /**
   * **有序多父的那一个**,也是这套机制存在的原因。列表在前:同一记裸键两边都有时,
   * 「n = 下一个气泡」赢过「n = 下一行字」—— 对话记录是一串东西,不是一篇文章。
   */
  chat: ['list', 'text'],

  git: ['list'],
  magit: ['list'],
  tasks: ['list'],
  'task-text': [],
  butler: ['list'],
  history: ['list'],

  /**
   * **权限确认卡一个父都不认** —— 理由逐条写在 CONCRETE_LAYER_IDS 里那段上。
   *
   * 一句话版本:这张卡上只有「答应 / 不答应」两个动作,没有行、也不是正文。继承过来的
   * 每一记键在这儿都按不动,而"表里有、按不动"正是本仓一直在防的那种撒谎。
   */
  perm: [],

  /** 同 perm:不继承 list,⏎ 在这儿是「下一题」,`g` / `/` 也都没有东西可对。 */
  ask: [],
  notif: ['list'],

  /**
   * 文件树**只认 list**。
   *
   * ⚠️ 这里试过 `['list', 'editor']`,理由是"文件树是编辑器面板的一块,所以 ⌘S / ⌘N
   * 在这儿也该能按"。**那是错的,而且错得很有代表性** —— 记下来省得再试一次:
   *
   * 继承是**传递**的。editor 自己继承 text-edit → text,于是文件树顺着这条链变成了
   * 一块"正文",光标那一族(⌃F 前进一个字、⌃K 剪到行尾)当场全部展开到了文件树头上。
   * 单测里 11 条一起红,说的就是这件事。
   *
   * 回头看,"文件树是编辑器的一部分"这个理由是**倒推**出来的:我先想要 ⌘S 在这儿能按,
   * 再去找一句听起来成立的话。本表开头那条纪律(「回答'你是哪一类地方',别回答'你需要
   * 哪些命令'」)拦的正是这个,只是我先违反了它才看见。
   *
   * 真正的问题是 `editor` 这个层同时担着两个角色 —— 编辑器**面板**、以及 Monaco **正文**。
   * 要用继承表达"文件树属于编辑器",得先把这两个角色拆成两层;而拆开会动到 emacs 那族
   * 命令在编辑器里的登记,代价远大于收益。
   *
   * 所以 ⌘S / ⌘N 走另一条更精确的路:**那两条命令自己声明两层**
   * (见 commands.ts 的 CONTEXT_LAYERS)。只有两条命令、两个层,不是会长大的那种名单,
   * 而且"这条命令在哪儿能按"本来就是那张表管的事。
   */
  filetree: ['list'],

  /**
   * **终端一个父都不认 —— 这是终端安全从此说得出口的地方。**
   *
   * 在这之前,「终端里 ⌃S 还是 XOFF」靠的是一条**否定式**纪律:四份手抄名单里都别写
   * 'terminal'。否定式纪律的问题是它没有正面的样子 —— 你没法指着某一行说"喏,就是它保证的",
   * 只能靠单测在事后抓住违反者,而单测只抓得住它想得到的那几条。
   *
   * 现在它是一行肯定句:**终端不是文本层,也不是列表层,它就是终端。**
   * ⌃S(XOFF)、⌃A/⌃E/⌃K/⌃W/⌃Y(readline)、⌃L(清屏)全都留给终端自己,
   * 不需要任何一族命令主动记得躲开它。
   */
  terminal: [],
  /** 走条目靠 ↑↓,单键只有 `q` 和 `?`(自己登记着)—— 认 `list` 等于登记一堆按不动的键。 */
  diag: [],

  /**
   * 原生 WebContentsView 拿着焦点时。**不继承任何东西**:渲染层在那种时候一个键盘事件
   * 都收不到,而 text / list 底下的命令全是渲染层就地执行的(renderer-local)。
   * 继承过来等于登记一堆按不动的命令 —— 本仓一直在防的那种撒谎。
   */
  preview: [],

  /**
   * 右面板那份文档**一个父都不认**。
   *
   * 它看着很像 `text`(一整篇可以读的正文),但那一族命令 —— ⌃F 走一个字、⌃N 走一行、
   * ⌃⎵ 打标记 —— 全都建立在 `point.ts` 的 `(row, offset)` 地址上,而 `data-row` 在这块
   * 是**查找时才现打**的(理由在 find-doc.ts:mermaid/svgbob 的后处理会异步换掉顶层节点)。
   * 认 text 当父等于登记一整族"表里有、按不动"的命令 —— 同 `perm` / `terminal` 那两条。
   *
   * 也不认 `list`:这儿没有「行」,n / p / ⏎ 列出来按了没反应。能按的那几记(翻屏、头尾、
   * `/`、`q`、`?`)登记在 bare-keys.ts 的 `doc` 表里;命令只承自己点名的那几条 —— `find-in-page`、
   * 保存、新建(commands.ts 的 CONTEXT_LAYERS)和「跳到两头」(同文件的 POINT_EDGE_LAYERS)。
   * 哪天真把 `data-row` 改成常驻的,再回来认 `text` —— 那时候这段注释就是判据。
   */
  doc: [],

  /** 不是正文也不是列表,只标出「在右边」这件事。 */
  right: [],

  /**
   * 底栏那个输入框 = **一行能打字的地方**(2026-08-17 从"一个父都不认"改过来)。
   *
   * 原文写的是「这是保守选择,不是结论」,并且给了改的前提:「连着 minibuffer.tsx 的
   * 键盘处理一起改」。这次正是按那句话做的 —— 光改这张表**一记键都不会变**,因为
   * minibuffer.tsx 的 onKey 此前根本没调用过 `emacsCommandFor`(层只决定"登记在哪儿",
   * 不决定"谁去执行")。两处一起改才是完整的一步。
   *
   * ⚠️ 认的是 `text-line` 而**不是** `text-edit`:前者只带来单行里说得通的那批键
   * (⌃A/⌃E/⌃K/⌃Y/⌃D/⌃T/⌥U…),后者会把 ⌃N/⌃P/段落/⌃⎵ 一起塞进来 —— 那正是原文
   * 担心的"两套怎么叠没验过"。哪几条算"单行里说得通",名单和判据在 store.ts 的
   * POINT_LINE_OK 上,每一条排除都写了理由。
   *
   * ⚠️ 原文那句提醒照旧成立、而且是这次设计的依据:本仓的 minibuffer 是**叠**上去的一层
   * (它上面还压着你来的那块面板)。所以"谁赢"不能靠层栈顺序 —— 见 minibuffer.tsx 里
   * 那一段:emacs 那几族接在 onKey 的**最末尾**,底栏自己的键(⌥P/⌥N/⌃G/⇥/Enter)
   * 全部先处理并 return,赢家由**处理器里的先后**写死,看得见。
   */
  minibuffer: ['text-line'],

  /**
   * helm 的查询框,同 minibuffer(2026-08-17 一起改的)。
   *
   * 原文的理由是「这块面板自己有一套完整的键位(⌃N/⌃P 走候选、⌃O 换源、⌃Z 动作、
   * ⌃⎵ 标记、⌃J 预览),认了 text-edit 就等于让两族在同一记键上打架,而**打架的赢家
   * 取决于层栈顺序**,那是一条看不见的规则」。
   *
   * 那句话没说错,它描述的是**当时的**两个问题,现在两个都答了:
   *   ① **不打架了** —— 继承的是 `text-line`,而 POINT_LINE_OK 那张名单是照着 helm 这五记
   *      键裁的:⌃N/⌃P(上下行)、⌃⎵(set-mark)、⌃U(前缀参数)全部**没收进来**,
   *      六条继承键(⌃F/⌃B/⌃A/⌃E/⌥F/⌥B)与 helm 自己那五记零交集。
   *   ② **赢家看得见** —— helm.tsx 的 onKey 里,helm 自己那五记先判并 return,emacs 那几族
   *      接在最末尾。顺序写在一个函数里,不再取决于层栈。
   *
   * ⚠️ 仍然有**一处遮蔽**,而且是具名的:helm 的 ⌥A/⌥U(全标 / 全不标)盖住继承来的
   *    `upcase-word`。emacs 里 helm-map 遮蔽继承来的绑定本来就是常态(`C-h k` 报的是
   *    helm 的命令),接受;记在这里是为了下次有人问"⌥U 在 helm 里怎么不管用"。
   * ⚠️ 原文最后那句「输入框是单行的,走一个字在单行查询框里本来就没有内容」是**不对的** ——
   *    单行框里 ⌃F 走一个字当然有内容。真正没有内容的是"走一行"和"到缓冲区末尾",
   *    而那两类正是 POINT_LINE_OK 排除掉的。
   */
  helm: ['text-line'],

  /**
   * 翻屏那一族的动态层。**不继承**:它压根不是"一块地方",是一个由 emacs-scroll.ts
   * 的栈式注册决定归属的动态标记(见 CONCRETE_LAYER_IDS 里那段)。
   */
  scroll: []
}

/** 展开结果的排序键 —— 下标越小越靠前。模块级常量,别每次调用重建。 */
const LAYER_ORDER: ReadonlyMap<LayerId, number> = new Map(LAYER_IDS.map((l, i) => [l, i]))

/**
 * 这一层自己 + 它的全部祖先,**深度优先、按声明顺序、自己在最前**。
 *
 * 这就是 emacs 那条 `major-mode-map → parent → parent…` 的查找链,而「先命中先赢」的
 * 「先」指的就是本函数返回的顺序。`chat` 的链是 `[chat, list, text]`:先看对话记录自己
 * 登记了什么,再看它作为行列表继承了什么,最后才是作为正文继承的那些。
 *
 * ⚠️ **防环**:表写错成环时不抛,走到重复的那一层就停 —— 这个函数在按键路径上,
 * 抛异常的代价是整个应用的键盘当场失灵。真正的闸在 layers.test.ts 那条「家谱里没有环」。
 */
export function parentChain(layer: LayerId): readonly LayerId[] {
  const out: LayerId[] = []
  const seen = new Set<LayerId>()
  const walk = (l: LayerId): void => {
    if (seen.has(l)) return
    seen.add(l)
    out.push(l)
    for (const p of LAYER_PARENTS[l] ?? []) walk(p)
  }
  walk(layer)
  return out
}

/**
 * 一条命令**声明**的层 → 它实际活在哪些**具体**层。
 *
 * 「声明 `['text']`」的意思是「凡是正文的地方都算」,所以这里要反过来问每一个具体层:
 * 你的祖先链里有 text 吗?有就算你一个。
 *
 * 结果按 `LAYER_IDS` 的顺序排、去重 —— **顺序不跟着调用方写参数的顺序走**。
 * 理由是它会被读给人看(`⌥M h k` 的「这条命令在哪几层」、自省面板的分组),
 * 而同一条命令每次报出来的层序不一样的话,那两块面板的空间记忆就白建了。
 */
export function expandLayers(declared: readonly LayerId[]): readonly ConcreteLayerId[] {
  const want = new Set(declared)
  const out = CONCRETE_LAYER_IDS.filter((c) => parentChain(c).some((a) => want.has(a)))
  return [...out].sort((a, b) => (LAYER_ORDER.get(a) ?? 0) - (LAYER_ORDER.get(b) ?? 0))
}

/**
 * 反过来问:这个抽象层底下挂着哪些具体层。自省面板拿它答「这一组是从哪儿继承来的」。
 * 就是 `expandLayers([l])` 去掉 `l` 自己那一项 —— 单独给个名字是为了让调用处读起来是句人话。
 */
export function descendantsOf(layer: LayerId): readonly ConcreteLayerId[] {
  return expandLayers([layer]).filter((c) => c !== layer)
}
