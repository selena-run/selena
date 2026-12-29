// 可改绑动作的**人话** —— 中文名,以及那几条压根不可改绑的固定行为。
//
// 为什么单开一个文件而不是并进 store.ts:那边是**契约**(什么会落盘、什么会路由),这边是
// **呈现**。更实际的理由是这两张表现在有了第二个消费方:除了 设置→快捷键 那张列表,还有
// 按下前缀键之后弹出来的提示面板(见 renderer/which-key.tsx)。
//
// 它们此前是 settings.tsx 里的模块私有 const。面板要用就只剩两条路:renderer 之间互相
// import(把一个 3000 行的设置页拖进面板的依赖链),或者抄一份 —— 而抄一份的意思是
// 「以后加一个动作,两处里必然有一处会漏」。
//
// ⚠️ 这个文件必须是**叶子**:它 import ./store 和 ./panels,不能有任何模块反过来 import 它,
// 否则 shared 里会出现环。

import { LAYOUTS, type LayoutAction } from './layouts'
import { PANELS, type PanelAction } from './panels'
import { KEYBIND_ACTIONS, RESERVED_SIGNATURES, type KeybindAction } from './store'

// ⚠️ 2026-08-16 这儿曾有个 `isEmacsFamily`(光标 / 杀死环 / 增量搜索三族),用来把那二十条
//    挡在提示面板的参考组外面。参考组整个撤了(见 buildLeaderView),它也就没有消费方了 ——
//    三个族判据本身还在 store.ts 里,设置→快捷键那张长表照旧按族分节。

/**
 * 每个可改绑动作的中文名。
 *
 * ⚠️ **这张表的键序 = 两处界面的行序**:设置→快捷键那张列表(`Object.keys` 直接 map),以及
 * 提示面板里每一组的顺序。面板的行序必须**恒定** —— 它是块空间记忆(「新建对话在左上角
 * 第二行」),按「谁能按谁排前面」之类的规则排,同一个动作每次落在不同位置,这块面板就白画了。
 *
 * 面板那一族从 shared/panels.ts 派生并整块插在这儿,所以加一块面板不用回来改这里。
 */
export const KEYBIND_LABELS: Record<KeybindAction, string> = {
  leader: '前缀键(按下后再按一个键)',
  'close-tab': '关闭当前对话',
  // 名字里要点明「这个项目里」和「接着聊」两件事:前者是它的作用范围(不会把你拽去别的
  // 项目),后者是人最想知道的那一点 —— 恢复回来的对话**AI 那边的记忆是全的**(sessionId
  // 留着,下一轮 resume)。只写「重开」的话,人会以为拿回来的是一份读不动的存档。
  'reopen-tab': '重开刚关掉的对话(这个项目里,能接着聊)',
  'new-tab': '新建对话',
  // 名字里要写「右边 / 左边」而不是「下一个 / 上一个」—— 标签是横排的,而「下一个」在一排
  // 横着的东西上指哪边全靠猜。括号里点明它**绕回去**:走到最后一个还能按,这是它和
  // 「第 N 个对话」最实际的区别。
  'next-tab': '切到右边那个对话(到头绕回第一个)',
  'prev-tab': '切到左边那个对话(到头绕回最后一个)',
  // 括号里写的是这一族共有的那件事:按完它不退出,接着单按几个键就行。
  'tab-transient': '连着切换 / 关闭对话(按完不退出)',
  'last-tab': '回到刚才那个对话(连着按就是两个来回)',
  'focus-input': '聚焦输入框',
  'focus-chat': '跳到对话记录',
  'focus-git': '跳到代码库管理(改动列表)',
  'focus-editor': '跳到代码编辑器(文件树)',
  'focus-doc': '跳到文档预览(md 预览 / 方案 / 记忆)',
  'focus-tasks': '跳到待办',
  'focus-terminal': '跳到底部终端',
  'focus-history': '跳到对话历史',
  'focus-pending': '跳到等你答复的那张卡(提问 / 权限 / 方案)',
  'open-notifications': '打开通知中心',
  'capture-task': '记待办(在哪儿都能叫出录入框,记完收回)',
  'clock-out': '停止计时',
  'clock-goto': '跳到正在计时的那条待办',
  // 「哪一条」写进名字:待办面板里就是光标那条,别处按要先挑。
  'clock-in': '开始计时(待办面板里就是光标那一条,别处先挑一条)',
  'clock-cancel': '取消这次计时(不留记录,先问一句)',
  'task-open-link': '打开这条待办里的链接(会议链接,没有就开备注里第一个)',
  'task-add-note': '给这条待办写备注(光标落在末尾)',
  'task-deadline': '改这条待办的截止时间',
  // 代码库管理的七条。名字里带上对应的 git 子命令 —— 这块面板的用户认得它们,而「取回」
  // 与「拉取」光看中文两个字实在太像(一个只更新记录、一个会动工作区)。
  // 头一条只开页面、不动暂存区(Spacemacs 的 `SPC g s` = magit-status);id 里的 stage 是历史名字。
  // 真去暂存的是第二条(`SPC g S` = magit-stage-files),而且先问是哪几个文件。
  'git-stage': '打开 Git 状态页(magit)',
  'git-stage-files': '暂存文件(stage,先问暂存哪几个)',
  'git-commit': '写提交说明(聚焦提交框)',
  'git-push': '推送(push,要按两下确认)',
  'git-pull': '拉取(pull,只允许快进)',
  'git-fetch': '取回远端(fetch,不动工作区)',
  'git-branch': '分支菜单(切换 / 新建 / 删除)',
  'pick-model': '选模型(摆出单子)',
  'pick-effort': '调用心程度(摆出轨道)',
  'pick-mode': '选工作方式(谨慎 / 放手做 / 先给方案 / 智能)',
  // 「这一条」= 对话记录里光标所在那条;没有光标时是最后一条(见 shared/leader.ts 的注释)。
  'copy-message': '复制这条回答',
  'message-actions': '这条消息的分叉 / 回退',
  'toggle-composer-big': '展开 / 收起输入框(对话里,写长需求时)',
  'prev-prompt': '上一条提问(对话记录里)',
  'next-prompt': '下一条提问(对话记录里)',
  // 「另一侧」随光标在哪儿变,名字里得说清,不然没人猜得到会滚哪块。
  'scroll-other': '另一侧往下一屏(光标不动:在对话这边滚右侧面板,在别处滚对话)',
  'scroll-other-down': '另一侧往上一屏(光标不动)',
  'quick-open': '项目里找文件(按文件名)',
  // 名字里要说清「按名字找」——「运行命令」四个字单看,人不知道自己该输入什么。
  // 它和上面那条是同一个形状两种内容:那个找文件,这个找**能力**。
  'run-command': '运行命令(按名字找,emacs 的 M-x)',
  // helm 三条。名字里都要说清**里面装什么** —— 「helm-mini」四个字对着这个仓库的用户
  // (他自己)是有意义的,但设置页那张全表是照名字扫的,不写内容就得靠记。
  'helm-mini': '一个框找任何东西(对话 / 文件 / 命令)',
  'find-file': '找文件(一级一级走目录,没有的就新建)',
  'helm-ls-git': '这个仓库的东西(改动的文件 / 分支 / 开着的 / 全部文件 / 放一边的改动)',
  'helm-resume': '把上一块面板开回来(查询串一起)',
  'helm-swoop': '在这条对话里找(列出全部命中)',
  'helm-ag': '在这个项目里搜内容(按文件分组)',
  'helm-ag-at-point': '拿选中的字去搜这个项目(没选就用光标处的词)',
  // 名字里必须写出「这一屏」和那两块地方 —— 设置页那张全表里,它和上面 `helm-swoop`
  // 「在这条对话里找」挨着排,只写「查找」的话两条读起来是同一件事。真正的分工是:
  // 那条把命中**列出来**挑,这条**就地高亮**逐个走,而且是唯一搜得到预览容器的。
  'find-in-page': '在这一屏里找(对话记录 / 预览容器,浏览器那条查找栏)',
  // 名字里必须带上「再按一记」—— 这个动作按下去屏幕上只出现一句提示,不说清楚的话
  // 人会以为它坏了(同 avy-jump 那条的处理)。
  'describe-key': '这记键是什么(按下后再按一记,emacs 的 C-h k)',
  'describe-key-briefly': '这记键是什么,只在底栏答一行(emacs 的 C-h c)',
  // 名字里要说出「去哪儿看」—— 它不自己画表,而是把设置里那张全表摆到面前,
  // 说成"显示全部键位"会让人以为又是一块浮层。
  'describe-bindings': '全部键位(打开设置里那张表,emacs 的 C-h b)',
  // 名字里必须点明「**这块**面板」—— 和上一条只差两个字,说成"面板键位"的话,
  // 在 M-x 里两条挨着排,人挑不出哪条答的是"我现在站的地方"。
  'describe-mode': '这块面板能按什么(emacs 的 C-h m)',
  'describe-at-point': '光标处的类型和文档(代码编辑器里,⌃G 收掉)',
  // 名字里要说清不记打的字 —— 「记下你按过的键」这句话不解释的话谁都会愣一下。
  'view-lossage': '最近按过的快捷键和跑了什么(不记打的字,emacs 的 C-h l)',
  'complete-at-point': '光标处的补全单子(代码编辑器里,emacs 的 C-M-i)',
  // 名字里要说出「不保存」—— 这是它和「新建文件」最大的区别,也是它敢零摩擦的原因。
  'toggle-scratch': '草稿纸(随手写,不保存)',
  'scratch-save-junk': '把草稿存成文件(草稿纸里)',
  'scratch-tools': '选中文字后呼出工具菜单(草稿纸里,JSON / 计算 / 编码 / 文本)',
  'scratch-fullscreen': '铺满 / 左半屏 / 右半屏(草稿纸里)',
  'scratch-eval': '算出选中的式子或光标那一行(草稿纸里,带 ⌃U 写在后面)',
  'terminal-copy-mode': '终端拷贝模式(在终端里用键盘选、复制输出)',
  // 名字里带上「录/放」这两个字 —— 宏这东西不说清是哪一头,按错一次就要重录。
  'macro-record': '录宏 / 结束录制(同一条键开关)',
  'macro-start': '开始录宏(emacs 的 F3)',
  'macro-end': '停止录宏',
  'macro-end-or-play': '停止录宏;没在录就重放(emacs 的 F4)',
  'macro-play': '重放刚才那个宏',
  'macro-play-n': '重放 N 遍(问你几遍)',
  'macro-play-lines': '选中的每一行重放一遍宏',
  'macro-save': '给刚录的宏起个名字存下来',
  'macro-play-saved': '从存过的宏里挑一个放(问你放哪个)',
  'repeat-last': '重复上一条命令(接着按 z 再来)',
  // 名字里带上「刚才那儿」—— 「后退」两个字容易被读成浏览器的后退(那是网页历史)。
  'jump-back': '回到刚才那儿(跳转栈往回)',
  'jump-forward': '再跳回去(跳转栈往前)',
  // 名字里说清**落点**是"定义那儿",而不是"声明"或"引用" —— 后两样是另外的命令,
  // 第一期没做。叫「跳到定义」而不是「跳转」,是因为屏幕上这一条旁边就坐着上面两条
  // 跳转栈命令,名字里不带"定义"两个字的话三条读起来是一回事。
  'goto-definition': '跳到定义(光标底下那个符号)',
  // 落点是"还有哪些地方用了它"——结果可能一条直接跳,可能一屏走 helm 单子挑,
  // 和上面「跳到定义」(落点是声明处)刻意用不同的动词区分开,免得两条读起来像一件事。
  'find-references': '找引用(光标底下这个符号,谁在用它)',
  // 落点**永远在光标所在的这一份里**(不会跳到别的文件)——和上面两条"可能换文件"的 LSP 跳转
  // 不是一回事。光标在哪儿列的东西不一样,名字里把三种都说出来。
  'goto-symbol': '跳符号(代码的符号、文档的标题、对话里我的提问)',
  // 名字里必须带「所有用到的地方」—— 这条和编辑器自带的"改这一处"不是一回事,而那正是
  // 它的全部价值。只写「改名」的话,人会以为它等于双击选中再打字。
  'rename-symbol': '改名(光标底下这个符号,所有用到的地方一起改)',
  'next-error': '跳到下一条诊断(编译错误 / 告警)',
  'previous-error': '跳到上一条诊断(编译错误 / 告警)',
  'list-errors': '打开诊断列表',
  'goto-line': '转到第几行(也认「行:列」,emacs 的 M-g g)',
  'goto-last-change': '回到上次改动的地方(当前文件里,连着按再往前翻)',
  // 名字要说清它**不是"再来一次后退"**:一格格按的每一步都真的落地,而这张单子上下走
  // 只是看一眼(follow),回车才跳。emacs 里它叫 helm-mark-ring。
  'jump-list': '走过的位置(挑一个跳回去,上下走先看一眼)',
  // 名字里必须写「含没打开的」—— 它和 ⌘/ ⌘⇧/ 的分工全在这四个字上:那对只在**标签条上**
  // 那几个之间绕,关掉的项目它们一个都到不了。这条是关掉之后唯一的键盘回头路。
  'switch-project': '切换项目(含没打开的)',
  // 名字里必须有「这条会话」—— `⌥M p f` 的「新文件 / 最近打开」是**按项目、跨会话**的,
  // 这条只看活跃那条会话自己碰过什么。两个都叫"最近的文件"就分不清了。
  'session-files': '本对话文件(这条对话里她新建 / 改过 / 读过的)',
  'recent-files': '这个项目最近打开过的文件',
  'search-open-files': '在右侧开着的那几个文件里搜内容',
  'search-dir': '在当前文件所在的目录里搜内容',
  // 名字要说清它是**分级**的 —— 只写「取消」的话,人不知道它和 Esc 有什么区别。
  cancel: '算了(逐层撤:浮层 → 前缀键 → 录音和正在放的宏,emacs 的 C-g)',
  // 名字里必须带上「两个字符」和那个例子 —— 这个动作光看名字猜不出怎么用,而它是本仓
  // 唯一一个「按下去之后还要再打几记」的跳转。
  'avy-jump': '跳到屏幕上任意处(打两个字符,汉字按拼音首字母:周报 = z b)',
  // ── emacs 基础键位:光标与标记 ──────────────────────────────────────────────
  //
  // 中文名的写法有讲究,别改成 emacs 的英文名:这张表同时喂**设置页那张长表**和
  // **M-x 面板**,而看这两处的人未必知道 `forward-char` 是什么。括号里那半句写的是
  // 「它在哪儿管用」—— 这一族全是分层的,不说清就会有人以为它在终端里也该有反应。
  //
  // 「(正文里)」= 编辑器 / 对话记录 / 输入框 / 草稿纸这四层。写全称太长,而这四处
  // 的共同点恰好就是"有正文可走"。
  'forward-char': '后一个字(正文里)',
  'backward-char': '前一个字(正文里)',
  'next-line': '下一行(正文里)',
  'previous-line': '上一行(正文里)',
  'beginning-of-line': '行首(正文里)',
  'end-of-line': '行尾(正文里)',
  'forward-word': '后一个词(正文里)',
  'backward-word': '前一个词(正文里)',
  'forward-sentence': '到句尾(能打字的地方,emacs 的 M-e)',
  'backward-sentence': '到句首(能打字的地方,emacs 的 M-a)',
  // 「一段」是什么每条都写出来:M-x 里只看得见这一行。
  'forward-sexp': '往后一段:一对括号、一对引号或一个词(emacs 的 C-M-f)',
  'backward-sexp': '往前一段:一对括号、一对引号或一个词(emacs 的 C-M-b)',
  'forward-list': '到后面那对括号的末尾(emacs 的 C-M-n)',
  'backward-list': '到前面那对括号的开头(emacs 的 C-M-p)',
  'backward-up-list': '往外一层,到外面那个左括号(emacs 的 C-M-u)',
  'down-list': '往里一层,进到后面那对括号里(emacs 的 C-M-d)',
  'beginning-of-buffer': '到最上面(正文里)',
  'end-of-buffer': '到最下面(正文里)',
  // 名字里要说出「气泡」—— 「段」这个字在对话记录里指的就是一个气泡,而在编辑器里
  // 指的是一段文本。写「下一段 / 下一个气泡」把两处都说到了。
  'forward-paragraph': '下一段 / 下一个气泡',
  'backward-paragraph': '上一段 / 上一个气泡',
  // 名字必须说清**按了之后会发生什么**:光写「设标记」的话没人知道它有什么用。
  'set-mark': '开始选(设标记,之后移动就是选中);原地再按不选了,⌃U ⌃⎵ 跳回之前的标记',
  // 名字里要点出「和上一行是同一件事」—— 设置页里两行挨着,不说的话像两条不同的命令。
  'set-mark-alt': '开始选的另一个键(emacs 的 C-@,⌃⎵ 被输入法占掉时用)',
  // 名字里必须写死**它是干嘛用的**(「选多了想改起点」),不能只说「交换标记与光标」——
  // 后者是 emacs 手册的说法,对没用过的人等于没说。也要点出它只有 ⌃X ⌃X 这一条路,
  // 因为设置页那张表在「直接键」那一栏对它是空的,不解释的话看着像一条绑丢了的命令。
  'exchange-point-and-mark': '跳到选中那段的另一头(选多了想改起点时用,按 ⌃X ⌃X);已经不选了的会重新选上',
  'mark-paragraph': '选中这一段,连按一段段往下扩(对话里是一个气泡)',
  'mark-sexp': '选中后面一段括号、引号或词,连按往后扩(emacs 的 C-M-SPC)',
  // 对话里选的是哪些字要写明:那儿按「全选」的人多半以为是整段对话。
  'mark-whole-buffer': '全选(对话里是选中当前这条消息,emacs 的 C-x h)',
  recenter: '把光标那行滚到屏幕中间,连按轮到最上面、最下面(emacs 的 C-l)',
  'move-to-window-line-top-bottom': '光标去这一屏的正中(画面不动;连按去最上、最下一行)',
  // 名字里必须给出**一个完整的例子** —— 「前缀参数」四个字对没用过 emacs 的人是天书,
  // 而 `⌃U 5 ⌃N` 一看就懂。
  'universal-argument': '重复几次(先按它再打数字:⌃U 5 ⌃N = 下移五行;打 - 是反着来)',
  'digit-argument': '重复几次,一记数字就说清(⌃5 ⌃N = 下移五行;0–9 都算,接着打还能续成 12)',
  'negative-argument': '后面那条命令反着来(⌃- ⌃N = 上移一行;⌃- ⌃5 ⌃N = 上移五行)',
  // ── 杀死环 ────────────────────────────────────────────────────────────────
  // ⚠️ 中文名里**一律不用「剪切 / 粘贴」这两个词**,用「剪 / 粘」加一句限定 ——
  // 因为它们和系统的 ⌘X / ⌘V **不是一回事**:这一族走的是杀死环(最近 60 条,⌥Y 能往回翻)。
  // 叫成"剪切"会让人以为按了它系统剪贴板里就只剩这一份,而实际上两边是通着的。
  'kill-line': '剪到行尾(连按会接在一起,⌃U 3 剪三整行,emacs 的 C-k)',
  'kill-sentence': '剪到句尾(连按会接在一起,emacs 的 M-k)',
  'kill-sexp': '剪掉后面一段括号、引号或词(连按会接在一起,emacs 的 C-M-k)',
  // 按完还要再打一个字,名字里得说出来。
  'zap-to-char': '剪到某个字,连它一起剪(按完再打那个字)',
  'kill-region': '剪掉选中那段(没选中就往回剪一个词)',
  // 名字里要说清它在只读的对话记录里**也管用** —— 那正是「用命令选文字」的收尾动作,
  // 而人会以为"复制"这种词只在能编辑的地方才有。
  'kill-ring-save': '复制选中那段,没选中就复制到行尾(对话记录里也能用)',
  // ⚠️ 名字里必须点出「外面复制的也粘得到」:人第一反应会以为它只粘 Selena 里剪过的东西。
  // (2026-08-15 之前 ⌘V 让位给了「上一屏」,这一条是唯一的粘贴路;⌘V 还回去之后这句话的
  //  分量降了一级,但没作废 —— 环和系统剪贴板通着本身就是 emacs 的行为。)
  yank: '粘(在别的应用里复制的也粘得到,emacs 的 C-y)',
  'yank-pop': '粘上一条(粘完立刻按);单独按是打开粘贴列表',
  'kill-word': '剪掉后面一个词',
  // ⚠️ 名字里要点出「进粘贴环」—— macOS 原生的 ⌥⌫ 本来就删前一个词,这一条看着像重复登记;
  // 它多出来的价值全在这四个字上:删掉的那个词能用 ⌃Y 粘回来,原生那条不能。
  'backward-kill-word': '剪掉前面一个词(进粘贴环,⌃Y 粘得回来)',
  'append-next-kill': '下一次剪切、复制接到上一条后面(⌃Y 粘出来是一整段)',
  'kill-back-to-indentation': '剪到这一行的头一个字(kill-back-to-indentation)',
  // ── 一行里的编辑 ──────────────────────────────────────────────────────────
  // 这一族在**单行输入框里也活着**(底栏问话、helm 的查询框),这是 2026-08-17 加 text-line
  // 那一层买来的。名字里不用写"只在…时",因为它反过来 —— 凡是能打字的地方都有。
  'delete-char': '删掉光标后面那个字(emacs 的 C-d)',
  // ⚠️ 「对调」这个词单独立着没人知道指什么,必须给例子。⌃T 是 emacs 里手指最熟的一条:
  // 打错字了 `teh` → 光标停在 h 后面按一下变 `the`。
  'transpose-chars': '对调光标两侧的字(打成 teh 时按一下变 the)',
  'transpose-words': '对调光标两侧的词',
  // ⚠️ 三条大小写都必须写清**从光标到词尾**,不是"整个词" —— emacs 的语义就是从 point 起,
  // 光标停在词中间时只改后半截。不写的话人会当成 bug 报上来。
  'upcase-word': '把光标到词尾变大写',
  'downcase-word': '把光标到词尾变小写',
  'capitalize-word': '把词首字母变大写、其余变小写',
  'upcase-region': '把选中那段变大写',
  'downcase-region': '把选中那段变小写',
  'delete-horizontal-space': '删掉光标两侧的空白',
  'just-one-space': '光标两侧的空白并成一个空格',
  'delete-indentation': '这一行并到上一行(选中几行就并成一行)',
  'delete-blank-lines': '连着几个空行并成一个',
  'transpose-lines': '和上一行对调',
  // 「硬换行」要给例子:从终端、邮件里粘进来的字就是这样,每行都断开。
  'unfill-paragraph': '把一段里断开的几行接成一行(粘进来的字一行一断时用)',
  // 「前文」要说清是哪儿:人会以为它只认这一份文件,而对话和别的文件里的词也补得出来。
  'dabbrev-expand': '把写了一半的词补全(照前文、对话和打开的文件里有过的;再按换下一个)',
  'goto-match-paren': '跳到配对的括号(不在括号上就打一个 %)',
  'transpose-sexps': '光标前后两段对调(一段 = 一对括号、一对引号或一个词)',
  'transpose-sentences': '这一句和后一句对调',
  'transpose-paragraphs': '这一段和后一段对调',
  'open-line': '在光标处断开一行,光标留在原处',
  'quoted-insert': '下一个键照字面插进去(Tab 是制表符,⌃ 加字母是控制字符;打数字按八进制编码插)',
  // ── 撤销/重做 ──────────────────────────────────────────────────────────────
  // 范围要说清:打字和改字命令在同一条历史里,按先后一步步往回走。不写的话人会以为它只管
  // 剪切粘贴那几条。
  // 待办面板里是另一份历史:撤最近一次改动(勾掉、改期、标签、删除……)。
  undo: '撤销上一步改动(打字、剪切、粘贴、大小写都在同一条历史里);待办里撤最近一次改动',
  redo: '重做刚撤销的那一步',
  // ── 增量搜索 ──────────────────────────────────────────────────────────────
  // ⚠️ 两条不再是同一件事的两个方向(2026-12-25):⌃S 在有正文可列的地方是 swoop(列出全部
  // 命中),只有别的地方才边打边找;⌃R 是逐字搜索,往下的那一半是 ⌃⌥S。名字里得写出来,不然人会拿
  // ⌃R 当「⌃S 反过来」。
  'isearch-forward': '找(对话 / 编辑器 / 草稿纸 / 文档预览里列出全部命中,待办里进搜索框,别处边打边找;⌃G 回到出发的地方)',
  'isearch-backward': '边打边找(往上)',
  'isearch-forward-regexp': '边打边找(往下,按正则;emacs 的 C-M-s)',
  'isearch-backward-regexp': '边打边找(往上,按正则;emacs 的 C-M-r)',
  'isearch-toggle-word': '只找整个的词(边打边找时开关,emacs 的 M-s w;还没搜就从光标往下搜起来)',
  // ── minibuffer 的历史环 ───────────────────────────────────────────────────
  // 名字里必须写死「只在…时」:设置页那张表是**平铺的**,看不出分层。
  // ⚠️ 输入框里那一对(composer-history-*)和对话记录里走提问的那一对(prev-prompt / next-prompt)
  //    绑着同样的 ⌥P / ⌥N,于是表上真有三行同键 —— 分得开它们的只有这句限定语。
  'minibuffer-history-prev': '上一条输过的(只在底栏问你话时,emacs 的 M-p)',
  'minibuffer-history-next': '下一条输过的(只在底栏问你话时,emacs 的 M-n)',
  'minibuffer-history-search': '在输过的里面搜(只在底栏问你话时,emacs 的 M-r)',
  ...(Object.fromEntries(PANELS.map((p) => [p.action, `展开 / 收起${p.label}`])) as Record<PanelAction, string>),
  // 布局预设:长名里必须带上 hint。设置页那张表是**平铺的**,一行只写「布局:开发」的话,
  // 人得先按一次才知道"开发"到底摆成什么样 —— 而这条命令按下去会把四块面板全动一遍,
  // 是这张表里少数几条"按错了要花几秒才能收拾回来"的。
  ...(Object.fromEntries(
    LAYOUTS.map((l) => [l.action, `布局:${l.label}(${l.hint})`])
  ) as Record<LayoutAction, string>),
  'open-settings': '打开设置',
  // 按标签顺序循环(不是最近使用):MRU 三个项目以上就只在最近两个之间弹。日常也在环里。
  'toggle-workspace': '切到下一个项目(循环)',
  'cycle-project-back': '切到上一个项目(循环)',
  // 说的是**关标签**,不是"从列表里移出" —— 项目还在「+」菜单里,对话也留着。名字里
  // 写死「仍在列表里」,免得有人以为这是删除。
  'close-project': '关闭当前项目(仍在列表里)',
  // 名字里必须写「刚才待过的」而不是「上一个」—— 设置页那张表里它和 `cycle-project-back`
  // 「切到上一个项目(循环)」挨着排,只写「上一个」的话两条读起来是同一件事。
  'last-project': '回到刚才待过的那个项目',
  // 名字里必须写「文件夹不动」—— 「重命名项目」五个字最容易被读成"在盘上重命名那个目录",
  // 而那是一件完全不同的、不可撤销的事。
  'rename-project': '给项目改个名(只改显示名,文件夹不动)',
  // 这两条之前只有标签条「+」菜单那两颗按钮能按到。名字照抄那两颗按钮的措辞,免得设置页
  // 里的名字和鼠标那边对不上号。
  'new-project': '新建项目(在 Selena 里新建一个空项目文件夹)',
  'open-project-folder': '打开文件夹(用电脑上已有的项目目录)',
  // 名字里写「跑这个项目的…」而不是「运行测试」—— 它跑的不是一条写死的命令,而是**这个
  // 项目工具条上归在那一档里**的那几条(只有一条就直接跑,多条才摆出来挑)。
  'run-test': '跑这个项目的测试命令',
  'run-build': '跑这个项目的构建命令',
  // 「运行」这一档在工具条上叫「开发」(KIND_INFO.dev.label),两处必须是同一个词 ——
  // 否则设置页说「运行」、工具条上找不到叫这个名字的那一格。
  'run-dev': '跑这个项目的开发命令(dev server)',
  'rerun-command': '重跑这个项目上一条命令(还在跑就先停掉)',
  'stop-command': '停掉这个项目正在跑的命令',
  // 名字里写「跳到」而不是「打开」—— 它是**双向**的,在测试里按就回到被测的那个文件。
  'toggle-impl-test': '在这个文件和它的测试之间跳',
  'toggle-butler': '展开 / 收起助理面板',
  // 说的是**铺满主区**,不是"全屏" —— 标题栏还在(它盖的是 `.panes`,同 magit / 待办)。
  // 名字里写死这一条,免得有人按下去以为坏了。
  'maximize-preview': '右侧面板铺满 / 还原',
  // 走的次序写进名字:面板是分散在四边的,不说的话按两下才猜得出它往哪儿走。
  'other-panel': '光标换到下一块(输入框 → 右侧 → 文件树 → 终端 → 历史,只走看得见的)',
  'close-panel': '收起光标所在的那块面板(光标回输入框)',
  // 「再按一次还原」是这条和「专注」预设的分别。
  'toggle-maximize': '光标所在那一块占满 / 还原(再按一次,面板照原样回来)',
  'open-right-panel': '打开右侧面板(已经开着就把光标送过去)',
  'last-panel': '光标回到上一块待过的面板',
  'panel-left': '光标到左边那块面板',
  'panel-down': '光标到下面那块面板',
  'panel-up': '光标到上面那块面板',
  'panel-right': '光标到右边那块面板',
  'layout-undo': '撤回上一次面板变动(开合、布局、最大化)',
  'select-panel': '光标到第 N 块面板(1 = 输入框)',
  // 和上一条的分别写在名字里:那条标题栏还在,这条是**整个窗口**只剩这份文档。
  'doc-fullscreen': '右侧文档全屏阅读 / 退出(md / html / pdf / svg / csv)',
  // 「光标所在」—— 调的是焦点那一栏,同 emacs 的「选中的那个窗口」。
  'pane-narrower': '光标所在那一栏变窄',
  'pane-wider': '光标所在那一栏变宽',
  'pane-shorter': '光标所在那一栏变矮(要开着终端)',
  'pane-taller': '光标所在那一栏变高(要开着终端)',
  'font-bigger': '代码编辑器字号加大',
  'font-smaller': '代码编辑器字号减小',
  'font-reset': '代码编辑器字号恢复默认',
  'pick-skin': '换风格包(摆出来挑一套)',
  'next-skin': '换到下一套风格包',
  'prev-skin': '换到上一套风格包',
  'toggle-dark': '切换深色 / 浅色',
  'toggle-word-wrap': '编辑器自动换行 开 / 关',
  'rename-chat': '给当前对话改个名',
  'stop-answer': '停下正在写的回答',
  'mute-attention': '「需要你关注」静音 30 分钟 / 取消静音',
  'open-plugin-panel': '打开插件面板(摆出这个项目能用的)',
  'zoom-in': '界面放大',
  'zoom-out': '界面缩小',
  'zoom-reset': '界面恢复实际大小',
  'font-transient': '连着调代码编辑器字号(按完不退出)',
  'zoom-transient': '连着放大 / 缩小界面(按完不退出)',
  'select-tab': '切换第 N 个对话',
  'select-right-tab': '切换右侧第 N 个标签(「代码」「记忆」也算号)',
  'close-right-tab': '关闭右侧当前标签',
  // 名字里**必须**写「重新打开」而不是「重开刚关掉的」(会话那条的措辞):预览(site)标签的
  // 原生视图在关闭那一下就销毁了,恢复只能是**照同一个地址重新载一遍** —— 页面里的滚动
  // 位置、登录态、SPA 路由全不在了。叫「撤销关闭」的话,人拿回一个白纸重来的页面,读到的
  // 是"撤销坏了"。文件 / 方案 / 常驻标签那三种没有这个问题,但名字要照最坏那种起。
  'reopen-right-tab': '重新打开刚关掉的右侧标签(预览会重新载入)',
  'new-right-tab': '新建右侧预览标签',
  // 绕回去这一点同 next-tab / prev-tab,理由也一样。
  'next-right-tab': '切到右边那个右侧标签(到头绕回第一个)',
  'prev-right-tab': '切到左边那个右侧标签(到头绕回最后一个)',
  'select-project': '切换第 N 个项目(1 = 日常)',
  'cycle-mode': '循环切换模式(输入框内)',
  send: '发送消息(输入框内)',
  // emacs 的 C-j——换行并缩进,不发送。输入框里发送键占了裸回车之后,这是唯一
  // 一条"只换行、绝不触发发送"的备用键(⇧⏎ 一样能换行,这条是给记 emacs 手感的人)。
  'insert-newline': '换行并缩进,不发送(emacs 的 C-j)',
  'comment-line': '注释 / 取消注释(代码编辑器,没选中就是当前行)',
  'indent-region': '重排缩进(代码编辑器,没选中就是整个文件)',
  'mark-next-like-this': '多光标:下一处同样的字也放一个光标(代码编辑器,mc/mark-next-like-this)',
  'mark-previous-like-this': '多光标:上一处同样的字也放一个光标(代码编辑器,mc/mark-previous-like-this)',
  'mark-all-like-this': '多光标:每一处同样的字都放一个光标(代码编辑器,mc/mark-all-like-this)',
  'edit-lines': '多光标:选中的每一行各放一个光标(代码编辑器,mc/edit-lines)',
  'beginning-of-defun': '到函数开头(代码编辑器,emacs 的 C-M-a)',
  'end-of-defun': '到函数结尾(代码编辑器,emacs 的 C-M-e)',
  'mark-defun': '选中整个函数(代码编辑器,emacs 的 C-M-h)',
  'expand-region': '扩大选区:词 → 括号 → 语句(代码编辑器,er/expand-region)',
  'contract-region': '缩小选区,退回上一次扩大之前(代码编辑器,er/contract-region)',
  'fold-toggle': '折叠 / 展开光标所在的这一块(代码编辑器,hs-toggle-hiding)',
  'fold-all': '全部折叠(代码编辑器,hs-hide-all)',
  'unfold-all': '全部展开(代码编辑器,hs-show-all)',
  // 括号里是 Emacs 的原名:照那个名字也要搜得到。
  'sort-lines': '给行排序,没选中就是全文(sort-lines)',
  'reverse-region': '把行倒过来排,没选中就是全文(reverse-region)',
  'delete-duplicate-lines': '删掉重复的行,留第一次出现的,没选中就是全文(delete-duplicate-lines)',
  'duplicate-line': '复制当前这一行到下面(duplicate-line)',
  'delete-trailing-whitespace': '删掉行尾的空白,没选中就是全文(delete-trailing-whitespace)',
  'json-pretty-print': '把 JSON 排整齐,没选中就是全文(json-pretty-print)',
  'count-words': '数一数有几行、几个词、几个字,没选中就是全文(count-words)',
  'indent-rigidly': '选中的几行一起挪缩进:← → 一格,按住 ⇧ 按制表位;⌃U n 直接挪 n 格(indent-rigidly)',
  'indent-rigidly-left': '选中的几行往左挪一格(indent-rigidly-left)',
  'indent-rigidly-right': '选中的几行往右挪一格(indent-rigidly-right)',
  'indent-rigidly-left-to-tab-stop': '选中的几行往左挪到制表位(indent-rigidly-left-to-tab-stop)',
  'indent-rigidly-right-to-tab-stop': '选中的几行往右挪到制表位(indent-rigidly-right-to-tab-stop)',
  align: '对齐等号、键值的冒号、行尾注释,⌃U 连逗号一起;没选中就是光标这一段(align)',
  'align-current': '同「对齐」,选没选中都只管光标这一段(align-current)',
  'align-repeat': '问一个正则,把它的每一处都对齐;⌃U 空白补在后面(align-repeat)',
  'align-repeat-math-oper': '对齐加减乘除号(align-repeat-math-oper)',
  'align-repeat-percent': '对齐每个 %(align-repeat-percent)',
  'align-repeat-ampersand': '对齐每个 &,LaTeX 表格用(align-repeat-ampersand)',
  'align-repeat-left-paren': '对齐每个左圆括号(align-repeat-left-paren)',
  'align-repeat-right-paren': '对齐每个右圆括号(align-repeat-right-paren)',
  'align-repeat-comma': '对齐每个逗号后面的字,表格、CSV 用(align-repeat-comma)',
  'align-repeat-decimal': '选中的几行里,数字按小数点对齐(align-repeat-decimal)',
  'align-repeat-colon': '对齐每个冒号后面的字(align-repeat-colon)',
  'align-repeat-semicolon': '对齐每个分号后面的字(align-repeat-semicolon)',
  'align-repeat-equal': '对齐每个等号(align-repeat-equal)',
  'align-repeat-left-square-brace': '对齐每个左方括号(align-repeat-left-square-brace)',
  'align-repeat-backslash': '对齐每个反斜杠(align-repeat-backslash)',
  'align-repeat-right-square-brace': '对齐每个右方括号(align-repeat-right-square-brace)',
  'align-repeat-left-curly-brace': '对齐每个左花括号(align-repeat-left-curly-brace)',
  'align-repeat-bar': '对齐每个竖线,markdown 表格用(align-repeat-bar)',
  'align-repeat-right-curly-brace': '对齐每个右花括号(align-repeat-right-curly-brace)',
  'sort-lines-reverse': '给行倒着排序,没选中就是全文(sort-lines-reverse)',
  'sort-lines-by-column': '按选区两头那几列里的字给行排序(sort-lines-by-column)',
  'sort-lines-by-column-reverse': '按选区两头那几列里的字给行倒着排序(sort-lines-by-column-reverse)',
  'randomize-lines': '随机打乱几行,没选中就是全文(randomize-lines)',
  'randomize-words': '随机打乱选中的词,标点不动(randomize-words)',
  'string-inflection-kebab-case': '把光标处的名字写成 kebab-case(string-inflection-kebab-case)',
  'string-inflection-lower-camelcase': '把光标处的名字写成 lowerCamelCase(string-inflection-lower-camelcase)',
  'string-inflection-camelcase': '把光标处的名字写成 CamelCase(string-inflection-camelcase)',
  'string-inflection-underscore': '把光标处的名字写成 snake_case(string-inflection-underscore)',
  'string-inflection-upcase': '把光标处的名字写成 UPPER_CASE(string-inflection-upcase)',
  'string-inflection-all-cycle': '把光标处的名字换成下一种写法(string-inflection-all-cycle)',
  'drag-stuff-down': '把光标这一行(或选中的几行)往下挪一行(drag-stuff-down)',
  'drag-stuff-up': '把光标这一行(或选中的几行)往上挪一行(drag-stuff-up)',
  'drag-stuff-left': '把光标处的词往左挪过一个词,选中了就往左挪一个字(drag-stuff-left)',
  'drag-stuff-right': '把光标处的词往右挪过一个词,选中了就往右挪一个字(drag-stuff-right)',
  'multi-line': '光标外面那对括号里的几项:写成一行,或者一项一行(multi-line)',
  'drag-stuff-transient': '连着挪行、挪词(按完不退出,drag-stuff-transient-state)',
  'inflection-transient': '连着换命名写法(按完不退出,string-inflection-transient-state)',
  'multi-line-transient': '连着拆并括号里的几项(按完不退出,multi-line-transient-state)',
  // 「只填回文字」要写明:当时一起发的图和附件不会跟着回来。
  'composer-history-prev': '翻出上一条发过的话,只填回文字(输入框内,emacs 的 M-p)',
  'composer-history-next': '往回翻到下一条发过的话,到底是没发出去的草稿(输入框内,emacs 的 M-n)',
  'save-file': '保存文件(代码编辑器)',
  'write-file': '另存为(把当前文件存到别处,再切过去)',
  'file-history': '当前文件的提交历史',
  // 名字里必须说清**建在哪儿** —— 这条命令没有"问你路径"那一步(它在文件树里就地长出一个
  // 输入框),不写明落点的话人按下去会以为它建在项目根上。规则同右键菜单那条:选中的是
  // 文件夹就建在里面,选中的是文件就建在它旁边。
  'new-file': '新建文件(代码编辑器,建在选中项所在的文件夹里)',
  'reveal-in-tree': '在文件树中定位当前文件(切到文件档、摊开它所在的文件夹、滚到正中)',
  // 「当前文件」= 编辑器里开着的那个;焦点在文件树上时是光标那一行。
  'copy-path': '复制当前文件的完整路径',
  'copy-path-relative': '复制当前文件的路径(从项目根算起)',
  'copy-path-line': '复制当前文件的完整路径:行号',
  'copy-path-relative-line': '复制当前文件的路径:行号(从项目根算起)',
  'copy-path-name': '复制当前文件的文件名',
  'copy-path-line-column': '复制当前文件的完整路径:行号:列号',
  'copy-path-dir': '复制当前文件所在目录的完整路径',
  'copy-file': '把当前文件复制一份(问新名字)',
  'reveal-in-finder': '在访达里显示当前文件',
  'rename-file': '给当前文件改名',
  'delete-file': '删除当前文件(会先问一句)',
  'send-to-chat': '把选中的代码 / 当前文件加进输入框',
  'query-replace': '逐个问的替换(一处一处问换不换,按正则找;编辑器 / 输入框 / 草稿纸)',
  'bookmark-set': '在这儿记一枚书签(文件的某一行 / 文档的某一节 / 对话的某一条)',
  'bookmark-jump': '跳到一枚书签(打名字)',
  'bookmark-list': '这个项目的书签(跳过去 / 改名 / 删掉)',
  'link-open': '打开眼前的一个链接(给看得见的链接都贴上标签,按标签挑)',
  'link-copy': '复制眼前一个链接的地址(按标签挑)',
  'link-open-at-point': '打开光标处的链接',
  'link-copy-at-point': '复制光标处链接的地址',
  'link-open-many': '挑几个网址一起打开(按标签挑,回车打开)',
  'link-open-all': '打开眼前所有的网址(多于 5 个先问一句)',
  'quickrun': '跑当前文件(按扩展名;选中了代码就只跑选中的那段)',
  'look-up-word': '在系统词典里查光标处的词(仅 Mac)',
  'string-edit': '把光标处的字符串拿到单独的框里改(去掉转义,放回去时再转义)',
  'open-externally': '用系统程序打开当前文件',
  // 「光标在哪就翻哪」不是修辞:待办、文档(md 预览 / 方案 / 记忆)、设置、通知、代码编辑器各翻
  // 各的,光标在对话或输入框里翻当前那条对话(一行输入框用不上翻屏)。写死成"对话"的话,人在
  // 别处按下去会以为这条键位坏了。接了哪几块看 renderer 的 emacs-scroll.ts。
  'page-down': '下一屏(光标所在的那块:对话、待办、文档、代码、设置、通知)',
  'page-up': '上一屏(光标所在的那块:对话、待办、文档、代码、设置、通知)'
}

/**
 * 不可改绑的固定行为 —— 它们不在 KEYBIND_ACTIONS 里,所以没有签名、也录不了。
 *
 * `keys` 已经是**给人看的字面键帽**,不要再过 formatSignature(那个函数吃的是签名)。
 * 因为要按平台给不同的字面串,这里是个函数而不是常量。
 */
export function fixedKeyRows(mac: boolean): Array<[name: string, keys: string, hint: string]> {
  return [
    ['换行(输入框内)', mac ? '⇧Enter' : 'Shift+Enter', '当「发送」不是 Enter 时,直接按 Enter 也换行'],
    ['关闭弹层 / 取消', 'Esc', '系统惯例;录制取消也依赖它']
  ]
}

/** 编辑菜单那几条:⌘(别的平台是 Ctrl)加这个键。 */
const EDIT_KEYS: Readonly<Record<string, readonly [what: string, note: string]>> = {
  c: ['复制', '复制选中的那一段。'],
  x: ['剪切', '剪切选中的那一段。'],
  v: ['粘贴', '粘贴剪贴板里的内容。'],
  a: ['全选', '选中光标所在那一块的全部内容。'],
  z: ['撤销', '撤回光标所在那个框里的上一步改动。'],
  'shift+z': ['重做', '重做刚撤销的那一步。']
}

/** 到处都有、含义由光标落在哪儿定的那几个键。 */
const COMMON_KEYS: Readonly<Record<string, readonly [what: string, note: string]>> = {
  escape: ['取消', '从最里面往外撤一层:浮层、选中、录音。没有可撤的就照它原本的意思走。'],
  enter: ['确认', '按下光标所在的按钮、打开选中的那一行;在代码编辑器里是换行。'],
  'shift+enter': ['换行', '在输入框里换行,不发送。'],
  tab: ['下一个', '光标移到下一个能按的地方;在代码编辑器、草稿纸里是缩进。'],
  'shift+tab': ['上一个', '光标移回上一个能按的地方;在代码编辑器、草稿纸里是减少缩进。'],
  space: ['空格', '打一个空格;光标在按钮上就是按下它。'],
  backspace: ['删除', '删掉光标前面的一个字。'],
  delete: ['删除', '删掉光标后面的一个字。'],
  arrowup: ['往上', '光标或选中的那一行往上走。'],
  arrowdown: ['往下', '光标或选中的那一行往下走。'],
  arrowleft: ['往左', '光标往左走。'],
  arrowright: ['往右', '光标往右走。'],
  pagedown: ['下一屏', '光标所在的那块往下翻一屏。'],
  pageup: ['上一屏', '光标所在的那块往上翻一屏。'],
  home: ['到开头', '回到这一行(或这一块)的开头。'],
  end: ['到末尾', '去到这一行(或这一块)的末尾。']
}

/** mac 菜单栏里「显示」那几条。⌘+ 要按着 ⇧ 才打得出来。 */
const ZOOM_KEYS: Readonly<Record<string, readonly [what: string, note: string]>> = {
  'meta+0': ['实际大小', '界面缩放回到 100%。'],
  'meta+shift+=': ['放大', '整个界面放大一档。'],
  'meta+-': ['缩小', '整个界面缩小一档。']
}

/**
 * 不在命令表里、按下去却真有事的键:编辑菜单、系统菜单、Esc / Enter / Tab 那些通用键。
 * 「这记键是什么」(⌥M h k)与设置页的反查读它 —— 答一句「没有绑」的话就是假话。
 *
 * ⚠️ 只在**没有命令认下这一记**时才问:用户把 ⌘M 录给了前缀键,它就不再是「最小化」了。
 */
export function builtinKey(sig: string, mac: boolean): { what: string; note: string } | null {
  const mod = mac ? 'meta+' : 'ctrl+'
  const hit = COMMON_KEYS[sig] ?? (sig.startsWith(mod) ? EDIT_KEYS[sig.slice(mod.length)] : undefined) ?? (mac ? ZOOM_KEYS[sig] : undefined)
  if (hit) return { what: hit[0], note: hit[1] }
  const reserved = RESERVED_SIGNATURES.find((r) => r.darwin === mac && r.sig === sig)
  return reserved ? { what: reserved.what, note: '写死的键,不在快捷键列表里。' } : null
}

// ⚠️ `signaturesConflict` **搬到 shared/store.ts 了**(2026-08-11)。它是一条**签名规则**,
// 而这个文件是"呈现"那一侧;搬家的直接原因是 shared/leader.ts 的 leaderPathConflict 要用它,
// 而规则层去 import 呈现层既是反的、也会给 shared 埋一条环(见本文件头那条纪律)。
// 设置页从 store 取它,调用处一个字没变。

// ── 前缀键提示面板的数据 ──────────────────────────────────────────────────────

/**
 * 主进程推来的等待态。`null` = 退出等待态。
 *
 * **「能按的键」为什么必须由主进程给,而不是渲染层自己查表**:路由归主进程管。渲染层猜一遍,
 * 就会出现「面板列了一个键、按下去主进程不认」—— **面板撒谎比面板不存在更糟**
 * (familyForMods 做成两边共用的,也是这个理由)。
 *
 * 反过来,family / context / 固定行为这三类**不经前缀**,渲染层从当前生效键位自己推得出来,
 * 那是同一份数据源、不存在分岔,不必让主进程把二十行小字符串搬过来。
 */
export interface LeaderSignal {
  /** 前缀键自己的签名('meta+k'),画在面板抬头。 */
  prefix: string
  /** 已经按到哪一层了(顶层是空数组)。抬头显示成 `⌥M w …`。 */
  path: readonly string[]
  /**
   * **这一层**能按什么。`kind: 'group'` 是下沉一层(面板上写成 `+面板`),
   * `kind: 'action'` 是执行。
   */
  next: readonly LeaderNextItem[]
  /**
   * 按了 ⌃H / `?`:`next` 换成了这一层底下的**全部**命令,每条的 `key` 是从这一层起的一整串
   * (`g p`),没有 group。按键的意思不变 —— 接着按还是一记一记来。
   */
  full?: true
  /** 全摊开之后翻了几下(往前翻是负数)。一共几页由面板自己量,取余之后才是第几页。 */
  page?: number
  /**
   * 停在一个连按态里(shared/transient.ts):这个态的名字。`next` 按表里的先后给,每条的 `key` 是
   * 空格分开的**几种按法**(`] n`),按哪个都行。
   */
  stay?: string
}

export type LeaderNextItem =
  | { kind: 'action'; key: string; action: KeybindAction }
  | { kind: 'group'; key: string; name: string }

const ACTION_SET: ReadonlySet<string> = new Set<string>(KEYBIND_ACTIONS)

/** IPC 载荷跨进程来 —— 进面板之前先过这道(同 isPanelId 的理由)。形状不对给 null。 */
export function coerceLeaderSignal(raw: unknown): LeaderSignal | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (typeof o.prefix !== 'string' || !o.prefix) return null
  const path: string[] = []
  if (Array.isArray(o.path)) {
    for (const s of o.path) if (typeof s === 'string' && s) path.push(s)
  }
  const next: LeaderNextItem[] = []
  if (Array.isArray(o.next)) {
    for (const item of o.next) {
      if (!item || typeof item !== 'object') continue
      const { kind, key, action, name } = item as Record<string, unknown>
      if (typeof key !== 'string' || !key) continue
      if (kind === 'group') {
        if (typeof name !== 'string' || !name) continue
        next.push({ kind: 'group', key, name })
        continue
      }
      if (typeof action !== 'string' || !ACTION_SET.has(action)) continue
      next.push({ kind: 'action', key, action: action as KeybindAction })
    }
  }
  return {
    prefix: o.prefix,
    path,
    next,
    ...(o.full === true ? { full: true as const } : {}),
    ...(Number.isInteger(o.page) ? { page: o.page as number } : {}),
    ...(typeof o.stay === 'string' && o.stay ? { stay: o.stay } : {})
  }
}

/**
 * ⌘/ ⌘⇧/ 的「预览再提交」信号(main/project-switch.ts 推的那三种)。`step` 只带方向 ——
 * 「下一个/上一个是谁」不在这儿算,那是渲染层的事(它才掌握已打开项目的顺序)。
 */
export type ProjectSwitchSignal =
  | { kind: 'step'; delta: 1 | -1 }
  | { kind: 'commit' }
  | { kind: 'cancel' }

/** IPC 载荷跨进程来 —— 同 coerceLeaderSignal 的理由,桥这一层就把 unknown 收成窄类型。 */
export function coerceProjectSwitchSignal(raw: unknown): ProjectSwitchSignal | null {
  if (!raw || typeof raw !== 'object') return null
  const { kind, delta } = raw as Record<string, unknown>
  if (kind === 'step') return delta === 1 || delta === -1 ? { kind: 'step', delta } : null
  if (kind === 'commit') return { kind: 'commit' }
  if (kind === 'cancel') return { kind: 'cancel' }
  return null
}

export interface LeaderRow {
  /** 固定行为不可改绑、组不是动作 —— 这两种给 ''。 */
  action: KeybindAction | ''
  label: string
  /** 要按的键的**签名**('t' / 'shift+g' / 'meta+num';全摊开时是空格分开的一整串,连按态里是空格
   *  分开的几种按法)。渲染时才过
   *  formatLeaderStep —— **不是** formatSignature:这是前缀路径里的一段,`g` 和 `shift+g` 得画成
   *  `g` / `G`。 */
  sig: string
  /** 这一行是**组**(按下去下沉一层),面板上写成 `+面板`。 */
  group?: boolean
}

export interface LeaderGroup {
  title: string
  /**
   * 恒为 'live' —— 面板只画此刻真按得动的东西。
   *
   * 2026-08-16 之前还有一档 'ref'(「顺带告诉你有这个键」),那四组参考随面板一起撤了,
   * 见 buildLeaderView 上那段。这个字段留着是因为它是**渲染要读的判据**:哪天再往面板上
   * 加"不是此刻这一层"的东西,该走的是加一档 tone,而不是把两种东西画成一模一样。
   */
  tone: 'live'
  rows: LeaderRow[]
}

export interface LeaderView {
  prefix: string
  /** 已按到哪一层。抬头画成 `⌥M w …`;空数组 = 顶层。 */
  path: readonly string[]
  groups: LeaderGroup[]
  /** 这一层底下的全摊开了(见 LeaderSignal.full)。 */
  full?: true
  /** 见 LeaderSignal.page。 */
  page?: number
  /** 停在哪个连按态里 —— 它的名字(见 LeaderSignal.stay)。 */
  stay?: string
}

/**
 * 短名 —— **只给 which-key 与 M-x 用**,设置页那张长表照旧用 KEYBIND_LABELS。
 *
 * 两张表的读者不是同一个人,更准确地说不是同一个**时刻**的同一个人:
 *  · 设置→快捷键 是**坐下来读**的。那儿要说清作用范围、后果、和相近命令的差别 ——
 *    `重开刚关掉的对话(这个项目里,能接着聊)` 里括号那半句正是它存在的理由。
 *  · which-key 是**手停在半空中扫一眼**的。它一列宽 190px,上面那条中文必然被切成
 *    `重开刚关掉的对话(这个…` —— **截掉的恰好是真信息**,而剩下的那半句还占满了一整行。
 *
 * emacs 的 which-key 从来只写 `+file` / `save` / `quit` 这种极短的动词,不是因为它简陋,
 * 而是因为那块面板的工作是**认出来**(你已经知道这条命令干什么,只是忘了按哪个键),
 * 不是**教会你**。
 *
 * ⚠️ **全量表,不是 Partial**:少写一条就是编译错误。做成"长名太长时才写短名"的话,
 * 下一个人加动作时不会想起这张表,而漏掉的表现是那一行忽然变长、把别的挤掉 ——
 * 没有任何报错。keybinds.test.ts 里另有一条钉着「短名一律不超过 7 个字」。
 */
export const KEYBIND_SHORT: Record<KeybindAction, string> = {
  leader: '前缀键',
  'close-tab': '关掉这个',
  'reopen-tab': '重开刚关的',
  'new-tab': '新对话',
  'next-tab': '右边那个',
  'prev-tab': '左边那个',
  'tab-transient': '连着切',
  'last-tab': '刚才那个标签',
  'focus-input': '输入框',
  'focus-chat': '对话记录',
  'focus-git': '代码库',
  'focus-editor': '编辑器',
  'focus-doc': '文档预览',
  'focus-tasks': '待办',
  'focus-terminal': '终端',
  'focus-history': '对话历史',
  'focus-pending': '等你答复的',
  'open-notifications': '通知中心',
  'capture-task': '记待办',
  'clock-out': '停止计时',
  'clock-goto': '正在计时的',
  'clock-in': '开始计时',
  'clock-cancel': '取消计时',
  'task-open-link': '开这条的链接',
  'task-add-note': '写备注',
  'task-deadline': '改截止',
  'git-stage': 'Git 状态页',
  'git-stage-files': '挑文件暂存',
  'git-commit': '写提交',
  'git-push': '推送',
  'git-pull': '拉取',
  'git-fetch': '取回',
  'git-branch': '分支菜单',
  'pick-model': '选模型',
  'pick-effort': '用心程度',
  'pick-mode': '工作方式',
  'copy-message': '复制回答',
  'message-actions': '分叉/回退',
  'toggle-composer-big': '展开输入框',
  'prev-prompt': '上一条提问',
  'next-prompt': '下一条提问',
  'scroll-other': '另一侧下翻',
  'scroll-other-down': '另一侧上翻',
  'quick-open': '项目里找文件',
  'run-command': '运行命令',
  'helm-mini': '找任何东西',
  'find-file': '找文件',
  'helm-ls-git': '这个仓库',
  'helm-resume': '开回上一块',
  'helm-swoop': '在对话里找',
  'helm-ag': '搜项目内容',
  'helm-ag-at-point': '搜这个词',
  'find-in-page': '在这屏里找',
  'describe-key': '这记键是啥',
  'describe-key-briefly': '是啥(一行)',
  'describe-bindings': '全部键位',
  'describe-mode': '这块能按啥',
  'describe-at-point': '类型和文档',
  'view-lossage': '最近按的键',
  'complete-at-point': '补全单子',
  'toggle-scratch': '草稿纸',
  'scratch-save-junk': '存成文件',
  'scratch-tools': '工具菜单',
  'scratch-fullscreen': '铺满/左/右',
  'scratch-eval': '算这一行',
  'terminal-copy-mode': '终端拷贝模式',
  'macro-record': '录宏/停',
  'macro-start': '开始录宏',
  'macro-end': '停止录宏',
  'macro-end-or-play': '停录/重放',
  'macro-play': '重放',
  'macro-play-n': '重放 N 遍',
  'macro-play-lines': '每行放一遍',
  'macro-save': '存这个宏',
  'macro-play-saved': '放存过的宏',
  'repeat-last': '再来一次',
  'jump-back': '回刚才那儿',
  'jump-forward': '再跳回去',
  'goto-definition': '跳到定义',
  'find-references': '找引用',
  'goto-symbol': '跳符号',
  'rename-symbol': '改名',
  'next-error': '下一条诊断',
  'previous-error': '上一条诊断',
  'list-errors': '诊断列表',
  'goto-line': '转到行',
  'goto-last-change': '上次改动处',
  'jump-list': '走过的位置',
  'switch-project': '切项目',
  'session-files': '本对话文件',
  'recent-files': '最近打开的',
  'search-open-files': '搜开着的文件',
  'search-dir': '搜这个目录',
  cancel: '算了',
  'avy-jump': '跳到屏上',
  'forward-char': '后一个字',
  'backward-char': '前一个字',
  'next-line': '下一行',
  'previous-line': '上一行',
  'beginning-of-line': '行首',
  'end-of-line': '行尾',
  'forward-word': '后一个词',
  'backward-word': '前一个词',
  'forward-sentence': '到句尾',
  'backward-sentence': '到句首',
  'forward-sexp': '后一段括号',
  'backward-sexp': '前一段括号',
  'forward-list': '后一对括号',
  'backward-list': '前一对括号',
  'backward-up-list': '往外一层',
  'down-list': '往里一层',
  'beginning-of-buffer': '到最上面',
  'end-of-buffer': '到最下面',
  'forward-paragraph': '下一段',
  'backward-paragraph': '上一段',
  'set-mark': '开始选',
  'set-mark-alt': '开始选 C-@',
  'exchange-point-and-mark': '跳到另一头',
  'mark-paragraph': '选这一段',
  'mark-sexp': '选后一段括号',
  'mark-whole-buffer': '全选',
  recenter: '这行居中',
  'move-to-window-line-top-bottom': '屏中/顶/底行',
  'universal-argument': '重复几次',
  'digit-argument': '重复 N 次',
  'negative-argument': '反着来',
  'kill-line': '剪到行尾',
  'kill-sentence': '剪到句尾',
  'kill-sexp': '剪后一段括号',
  'zap-to-char': '剪到某个字',
  'kill-region': '剪掉选中',
  'kill-ring-save': '复制选中',
  yank: '粘',
  'yank-pop': '粘上一条',
  'kill-word': '剪掉后一词',
  'backward-kill-word': '剪掉前一词',
  'append-next-kill': '下次剪接上',
  'kill-back-to-indentation': '剪到行首的字',
  'delete-char': '删后一个字',
  'transpose-chars': '对调两个字',
  'transpose-words': '对调两个词',
  'upcase-word': '变大写',
  'downcase-word': '变小写',
  'capitalize-word': '首字母大写',
  'upcase-region': '选中变大写',
  'downcase-region': '选中变小写',
  'delete-horizontal-space': '删两侧空白',
  'just-one-space': '并成一个空格',
  'delete-indentation': '并到上一行',
  'delete-blank-lines': '并空行',
  'transpose-lines': '对调两行',
  'unfill-paragraph': '接成一行',
  'dabbrev-expand': '补全这个词',
  'goto-match-paren': '配对括号',
  'transpose-sexps': '对调括号段',
  'transpose-sentences': '对调两句',
  'transpose-paragraphs': '对调两段',
  'open-line': '断开一行',
  'quoted-insert': '照字面插入',
  undo: '撤销',
  redo: '重做',
  'isearch-forward': '列出来找',
  'isearch-backward': '往上找',
  'isearch-forward-regexp': '正则往下找',
  'isearch-backward-regexp': '正则往上找',
  'isearch-toggle-word': '只找整词',
  'minibuffer-history-prev': '上一条输过',
  'minibuffer-history-next': '下一条输过',
  'minibuffer-history-search': '搜输过的',
  // 面板那四条:短名就是面板自己的名字。长名里那个「展开 / 收起」在 which-key 里是废字 ——
  // 这块面板列的**全都是**"按下去会发生什么",没有哪一条不是动作。
  ...(Object.fromEntries(PANELS.map((p) => [p.action, p.label])) as Record<PanelAction, string>),
  // 布局预设:短名**只有两个字**,hint 不进 which-key —— 这三条和上面那四块面板同在 `w` 组里,
  // 那一屏是并排的方块,一条长出去整屏都要跟着变宽。想知道"开发"摆成什么样,面板列
  // 就在旁边亮着,按一下就看见了。
  ...(Object.fromEntries(LAYOUTS.map((l) => [l.action, l.label])) as Record<LayoutAction, string>),
  'open-settings': '设置',
  'toggle-workspace': '下个项目',
  'cycle-project-back': '上个项目',
  'close-project': '关闭项目',
  'last-project': '刚才那个',
  'rename-project': '改项目名',
  'new-project': '新建项目',
  'open-project-folder': '打开文件夹',
  'run-test': '跑测试',
  'run-build': '跑构建',
  'run-dev': '起开发',
  'rerun-command': '重跑上一条',
  'stop-command': '停掉命令',
  'toggle-impl-test': '跳测试',
  'toggle-butler': '助理面板',
  'maximize-preview': '面板铺满',
  'other-panel': '换一块',
  'close-panel': '收起这块',
  'toggle-maximize': '占满 / 还原',
  'open-right-panel': '打开右侧',
  'last-panel': '上一块',
  'panel-left': '左边那块',
  'panel-down': '下面那块',
  'panel-up': '上面那块',
  'panel-right': '右边那块',
  'layout-undo': '撤回变动',
  'select-panel': '第 N 块面板',
  'doc-fullscreen': '文档全屏',
  'pane-narrower': '变窄',
  'pane-wider': '变宽',
  'pane-shorter': '变矮',
  'pane-taller': '变高',
  'font-bigger': '加大',
  'font-smaller': '减小',
  'font-reset': '恢复默认',
  'pick-skin': '换风格包',
  'next-skin': '下一套风格',
  'prev-skin': '上一套风格',
  'toggle-dark': '深色 / 浅色',
  'toggle-word-wrap': '自动换行',
  'rename-chat': '给对话改名',
  'stop-answer': '停下回答',
  'mute-attention': '静音',
  'open-plugin-panel': '插件面板',
  'zoom-in': '放大',
  'zoom-out': '缩小',
  'zoom-reset': '实际大小',
  'font-transient': '编辑器字号',
  'zoom-transient': '界面缩放',
  'select-tab': '第 N 个对话',
  'select-right-tab': '右侧第 N 个',
  // 这五条的短名**刻意和 `t` 组那五条一字不差** —— 它们只出现在 which-key 的行文字里,而
  // 那时抬头上已经写着走过的路径(`v`)、组名也画着「右侧标签」,组内不可能歧义。两组长得
  // 一样正是"对称"这件事在面板上唯一看得见的地方:按 `t` 和按 `v` 之后见到的是同一张表。
  'close-right-tab': '关掉这个',
  // 例外的就这一条:会话那边是「重开刚关的」,这边是「重新打开」—— 见上面 KEYBIND_LABELS
  // 里那段,预览标签拿回来的是重新载入的一页,不是撤销。
  'reopen-right-tab': '重新打开',
  'new-right-tab': '新预览',
  'next-right-tab': '右边那个',
  'prev-right-tab': '左边那个',
  'select-project': '第 N 个项目',
  'cycle-mode': '换模式',
  send: '发送',
  'insert-newline': '插入换行',
  'comment-line': '注释',
  'indent-region': '重排缩进',
  'mark-next-like-this': '下一处也选',
  'mark-previous-like-this': '上一处也选',
  'mark-all-like-this': '每一处都选',
  'edit-lines': '每行一个光标',
  'beginning-of-defun': '函数开头',
  'end-of-defun': '函数结尾',
  'mark-defun': '选整个函数',
  'expand-region': '扩大选区',
  'contract-region': '缩小选区',
  'fold-toggle': '折叠这一块',
  'fold-all': '全部折叠',
  'unfold-all': '全部展开',
  'sort-lines': '行排序',
  'reverse-region': '行倒序',
  'delete-duplicate-lines': '去重复行',
  'duplicate-line': '复制这一行',
  'delete-trailing-whitespace': '去行尾空白',
  'json-pretty-print': '排版 JSON',
  'count-words': '数字数',
  'indent-rigidly': '挪缩进',
  'indent-rigidly-left': '左挪一格',
  'indent-rigidly-right': '右挪一格',
  'indent-rigidly-left-to-tab-stop': '左挪到制表位',
  'indent-rigidly-right-to-tab-stop': '右挪到制表位',
  align: '对齐',
  'align-current': '对齐这一段',
  'align-repeat': '按正则对齐',
  'align-repeat-math-oper': '对齐加减乘除',
  'align-repeat-percent': '对齐 %',
  'align-repeat-ampersand': '对齐 &',
  'align-repeat-left-paren': '对齐 (',
  'align-repeat-right-paren': '对齐 )',
  'align-repeat-comma': '对齐逗号',
  'align-repeat-decimal': '对齐小数点',
  'align-repeat-colon': '对齐冒号',
  'align-repeat-semicolon': '对齐分号',
  'align-repeat-equal': '对齐 =',
  'align-repeat-left-square-brace': '对齐 [',
  'align-repeat-backslash': '对齐 \\',
  'align-repeat-right-square-brace': '对齐 ]',
  'align-repeat-left-curly-brace': '对齐 {',
  'align-repeat-bar': '对齐 |',
  'align-repeat-right-curly-brace': '对齐 }',
  'sort-lines-reverse': '行反着排',
  'sort-lines-by-column': '按列排行',
  'sort-lines-by-column-reverse': '按列反着排',
  'randomize-lines': '打乱行',
  'randomize-words': '打乱词',
  'string-inflection-kebab-case': '短横连写',
  'string-inflection-lower-camelcase': '小驼峰',
  'string-inflection-camelcase': '大驼峰',
  'string-inflection-underscore': '下划线连写',
  'string-inflection-upcase': '大写下划线',
  'string-inflection-all-cycle': '换种写法',
  'drag-stuff-down': '行往下挪',
  'drag-stuff-up': '行往上挪',
  'drag-stuff-left': '词往左挪',
  'drag-stuff-right': '词往右挪',
  'multi-line': '拆并括号',
  'drag-stuff-transient': '连着挪',
  'inflection-transient': '连着换写法',
  'multi-line-transient': '连着拆并',
  'composer-history-prev': '上一条发过的话',
  'composer-history-next': '下一条发过的话',
  'save-file': '保存',
  'write-file': '另存为',
  'file-history': '文件历史',
  'new-file': '新建文件',
  'reveal-in-tree': '在树中定位',
  'copy-path': '完整路径',
  'copy-path-relative': '项目内路径',
  'copy-path-line': '完整路径:行',
  'copy-path-relative-line': '项目内路径:行',
  'copy-path-name': '文件名',
  'copy-path-line-column': '路径:行:列',
  'copy-path-dir': '所在目录',
  'copy-file': '复制一份',
  'reveal-in-finder': '在访达里显示',
  'rename-file': '文件改名',
  'delete-file': '删除文件',
  'send-to-chat': '加进输入框',
  'query-replace': '逐个替换',
  'bookmark-set': '记书签',
  'bookmark-jump': '跳书签',
  'bookmark-list': '书签列表',
  'link-open': '打开链接',
  'link-copy': '复制链接',
  'link-open-at-point': '打开光标处链接',
  'link-copy-at-point': '复制光标处链接',
  'link-open-many': '挑几个网址打开',
  'link-open-all': '打开所有网址',
  'quickrun': '跑这个文件',
  'look-up-word': '查词典',
  'string-edit': '单独改字符串',
  'open-externally': '用系统程序打开',
  'page-down': '下一屏',
  'page-up': '上一屏'
}

/**
 * 把「等待态 + 当前生效键位」摊成面板要画的组。
 *
 * ── 2026-08-16:面板只画「接着按」这一组 ────────────────────────────────────
 * 在这之前,顶层除了「接着按」还挂着四组**参考**:「不用前缀,直接按」(17 条)、
 * 「标签编号」(9 条)、「只在某处生效」、「固定不变」。撤掉它们的理由不是嫌长,是
 * **它们把这块面板要回答的问题搅混了**:
 *
 *  ① 顶层真正要读的只有 11 行(9 个组 + `x` + `s`),而参考区有三十多行。多列布局下
 *    (`.whichkey__cols` 是 `columns`,见 styles.css)那 11 行因为 `break-inside: avoid`
 *    整块挤在第一栏里,右边五栏全是此刻**不用**按 ⌥M 也能按的东西 —— 面板问的是
 *    「我刚按了 ⌥M,接下来按什么」,参考区答的是别的问题。
 *  ② 参考区随 global 动作数**线性增长**。原先那道 LEADER_MAX_ROWS 软闸(40 → 48)每加
 *    几条动作就要抬一次,而抬到 CSS 裁得到的高度之后面板就不再报 hidden —— 那时它是
 *    真的在撒谎。撤掉参考区之后这道闸连同 `hidden` 计数一起退休了:能按的那几行从来
 *    不该被砍,而它们从来不会超过一屏。
 *  ③ 全表并没有消失,只是挪回了它本来的家:`⌥M h b`(describe-bindings)一步打开
 *    设置→输入→快捷键。**撤掉参考区的前提就是这条路存在** —— 否则是藏信息,不是理干净。
 *
 * 两条不变式,都有单测锁着:
 *  ① **行序恒定** —— 组按主进程给的先后,动作按 KEYBIND_LABELS 的键序(全摊开和连按态整张都按
 *    主进程走的先后),不按「谁能按谁排前面」。面板是块**空间记忆**(「新建对话在第二行」),同一个动作每次落在不同格子里,
 *    这块面板就白画了。
 *  ② **未绑定的行不出现** —— 画一个按不出来的键帽比不画更糟(同 tab-numbers 那条
 *    「第 10 个标签不给编号」)。这条现在由主进程那侧保证:signal.next 本来就只装得下
 *    此刻按得出来的东西。
 *
 * ⚠️ 行文字用的是 **KEYBIND_SHORT**(短名)不是 KEYBIND_LABELS:多列窄栏里
 *    「这记键是什么(按下后再按一记,emacs 的 C-h k)」会折成三行,把网格撑歪。
 *    长名照旧在设置页那张表里 —— 那儿有整行宽度,也正是人要读全的地方。
 */
export function buildLeaderView(signal: LeaderSignal): LeaderView {
  const top = signal.path.length === 0
  const ordered = (Object.keys(KEYBIND_LABELS) as KeybindAction[]).filter((a) => ACTION_SET.has(a))

  // 行序:组按主进程给的先后(leaderLevel 已经按 KEYBIND_ACTIONS 排过),动作按
  // KEYBIND_LABELS 的键序 —— 两者都稳定,而组排在它第一个成员出现的位置上。
  const liveRows: LeaderRow[] = []
  const actionOrder = new Map(ordered.map((a, i) => [a, i]))
  // 全摊开时不排:主进程是一组一组走下来的,打散了就看不出哪几条是一组。连按态同理,那张小表的
  // 先后就是要人读的先后(大一点在前、小一点在后)。
  const items = signal.full || signal.stay ? signal.next : [...signal.next].sort((x, y) => {
    const ix = x.kind === 'action' ? (actionOrder.get(x.action) ?? 0) : signal.next.indexOf(x)
    const iy = y.kind === 'action' ? (actionOrder.get(y.action) ?? 0) : signal.next.indexOf(y)
    return ix - iy
  })
  for (const it of items) {
    if (it.kind === 'group') {
      // `+` 前缀是 emacs which-key 的写法 —— 一眼分得出「按下去还有一层」和「按下去就执行了」。
      liveRows.push({ action: '', label: `+${it.name}`, sig: it.key, group: true })
    } else {
      liveRows.push({ action: it.action, label: KEYBIND_SHORT[it.action], sig: it.key })
    }
  }

  // 空组整块省略 —— 一个只有标题的组读作「这里本该有东西但没渲染出来」。
  const groups: LeaderGroup[] = [{ title: top ? '接着按' : '这一组里', tone: 'live', rows: liveRows }]
  return {
    prefix: signal.prefix,
    path: signal.path,
    groups: groups.filter((g) => g.rows.length > 0),
    ...(signal.full ? { full: true as const } : {}),
    ...(signal.page ? { page: signal.page } : {}),
    ...(signal.stay ? { stay: signal.stay } : {})
  }
}
