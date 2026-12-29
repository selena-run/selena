// **裸键表** —— 不带任何修饰键的那些按键,在每一层里各是什么。
//
// magit 那块 buffer 早就是这么工作的了(magit/magit.tsx,全部动作都是裸键),
// 这个文件只是把那套做法从一块面板推广到全部面板,并且让它**可自省** ——
// 「我此刻这块面板能按什么」有一张表答得上来,而不是散在 450 行 onKeyDown 里。
//
// ── 为什么裸键不能并进 COMMANDS ─────────────────────────────────────────────
// 键位那张表的形状是 `bindings: Record<CommandId, string>` —— **一条命令只能有一个签名**。
// 而裸键要表达的恰恰是反过来的事:`d` 在待办里是删待办、在历史里是删会话、在文件树里是
// 删文件。那是**三条不同的命令共用一记键**,靠层来分辨。硬塞进 bindings 只有两条路,
// 都不能走:要么三条命令抢同一个 key(表里存不下),要么造三条 `tasks-delete` /
// `history-delete` / `filetree-delete`,而那样设置页会出现三行「删除」、M-x 里也是三条,
// 人心里想的却只有一件事(commands.ts 里那条「不拆成四条长得一样的命令」是同一个道理)。
//
// 所以裸键另立一张表,用**动作名**(BareAction)而不是 CommandId 索引。同一个动作名在
// 不同层由不同面板各自提供实现 —— 见 renderer/use-keymap.ts 的「执行器就近注册」。
//
// ── 三条纪律 ────────────────────────────────────────────────────────────────
// ① **裸键永不进主进程。** 主进程 `preventDefault` 一记裸字母,后果是全应用的输入框都
//    打不出那个字母,而且**静默**。所以这张表只被渲染层读,主进程一行都不碰。
// ② **输入态一律让路。** input / textarea / contenteditable 里按 `d` 就是打一个 d。
//    这条由分发器统一兑现(不让每块面板自己记得),而且下面还有一道结构性保险 ——
// ③ **`text` 层里一条裸键都不许登记。** text 底下全是打字的地方(输入框、Monaco、草稿纸)。
//    哪怕分发器那道让路将来写漏了,一条都没登记的层也漏不出东西来。
//    这条由 bare-keys.test.ts 钉着。

import { parentChain, type LayerId } from '../../../shared/layers'

/**
 * 一个裸键动作的名字。
 *
 * ⚠️ **它不是 CommandId**(见文件头)。命名上刻意用「这件事是什么」而不是「在哪块面板」:
 * `delete-row` 而不是 `tasks-delete` —— 谁来删由**层**回答,不由名字回答。
 */
export type BareAction = string

export interface BareKey {
  /**
   * 按哪一记。取 `KeyboardEvent.key` 的**原值**,大小写敏感:`'g'` 与 `'G'` 天生是两记键
   * (后者要按住 ⇧),不需要额外的 shift 字段。方向键写 `'ArrowDown'` 这种全名。
   * ⇧ 按着 `key` 却不变的那几个(Tab、空格、功能键)写成 `'S-Tab'` / `'S- '` / `'S-F10'`。
   *
   * ⚠️ **一行可以登记好几记**(`['n', 'ArrowDown']`)—— 它们是同一个动作的不同按法,
   * 不是两条。分开写的话自省面板会画出两行一模一样的说明。
   *
   * 方向键这类按住 ⇧ 时 `key` 不变的,带 ⇧ 的那一记写成 `'S-ArrowLeft'`(见 bareActionFor)。
   *
   * 带 ⌥ 的写成 `'M-ArrowUp'` / `'M-S-ArrowLeft'` / `'M-0'` —— 只给方向键和数字用:⌥ 按着字母时
   * 打出来的是另一个字,而且那些键多半已经是全局命令了。
   */
  keys: readonly string[]
  /** 干什么。执行器按这个名字就近注册,见 renderer/use-keymap.ts。 */
  action: BareAction
  /** 中文说明。自省面板(`?` / `⌥M h m`)逐字读它,所以写给人看,别写实现细节。 */
  label: string
  /**
   * 只在这块面板的某一种样子里管用(待办的清单 / 排期看板)。不写 = 哪种样子都行。
   * 面板此刻是哪一种由它自己报(use-keymap 的 `view`);不是这一种的时候,自省面板不列这一行。
   */
  on?: BareView
}

/** 一块面板的两种样子:逐行的清单,一列一列的看板。 */
export type BareView = 'list' | 'board'

/**
 * **每一层自己登记的裸键**。继承来的不写在这儿 —— 那是 `bareKeysFor` 沿家谱收集的事。
 *
 * ⚠️ 只有需要裸键的层才出现在这张表里。没登记的层不是"漏了",是"这块地方没有裸键"
 * (终端、原生预览、Monaco 正文都属于这一类,而且必须属于这一类)。
 */
export const BARE_KEYMAPS: Readonly<Partial<Record<LayerId, readonly BareKey[]>>> = {
  /**
   * **一串可以逐行走的东西** —— 待办、历史会话、文件树、对话记录共用这一套。
   *
   * 这四块面板此前各写各的:待办在 tasks.tsx 的内联 onKeyDown 里认 ↑↓/⌃N⌃P/Enter,
   * 历史会话**一条行导航都没有**。同一个手势在其中一处不成立就是坑 —— 用户只会觉得
   * "有时候好使"(list-nav.ts 文件头写的是同一句话)。
   */
  list: [
    // ⌃N / ⌃P 那两记**不在这张表里**,它们带修饰键、早就由 list-nav.ts 的 listNavKey 认着。
    // 这张表只管裸的那一半;两处合起来才是完整的「下一行」,分发器会依次问过去。
    { keys: ['n', 'ArrowDown'], action: 'next-row', label: '下一行' },
    { keys: ['p', 'ArrowUp'], action: 'prev-row', label: '上一行' },
    // g / ⇧G 照抄 vi 与 magit(magit 里也是这两记)。不用 Home/End:那两记在这些面板里
    // 本来就没绑,但它们是**输入框**里的常用键,登记了会让"输入态让路"这条更难解释。
    { keys: ['g'], action: 'first-row', label: '到最上面' },
    { keys: ['G'], action: 'last-row', label: '到最下面' },
    { keys: ['Enter'], action: 'open-row', label: '打开这一行' },
    { keys: ['/'], action: 'find-in-panel', label: '在这块面板里找' },
    /**
     * ★ **`?` 只登记在 list 层,故意不进 text 层。**
     *
     * text 底下全是打字的地方 —— `?` 在那儿必须打得出来。这不是靠"分发器记得让路"
     * 兜住的,而是**结构上就没有这一条**:登记表里没有,再怎么让路失败也漏不出来。
     * 输入框 / Monaco 里想查键位走 `⌥M h m`,这正是那两条路都要有的原因。
     *
     * 语义照 magit(`?` 和 `h` 都开 dispatch 总菜单),
     * 本仓已经验证过 —— 这不是新发明的一记键。
     */
    { keys: ['?'], action: 'panel-help', label: '这块面板能按什么' },
    // emacs 的 `quit-window`:dired / magit / help / treemacs 里都是这一记。**离开**不等于
    // 关掉 —— 面板收不收由各面板自己说(文件树留着、待办收起),共同的是焦点还给来处。
    { keys: ['q'], action: 'quit-panel', label: '离开这块面板' }
  ],

  /**
   * 待办。照抄它自己界面上已有的那几个按钮(task-row.tsx 的 ✓ / ▶ 和详情栏的状态 chip /
   * 日期行)—— 键盘不该发明鼠标没有的动作。
   *
   * ⚠️ `c` 不是 "complete" 的 c,是**这块面板里最顺手的那个位置**。`s` = schedule。
   *
   * ⚠️ **`toggle-clock` 只认 Space,不认 `t`**(2026-09-07)。它是这块面板里最高频的动作 ——
   * 选中一条(⌃N/⌃P 或 n/p)之后直接按,不用挪手指去够字母键。故意**不改 Enter**:
   * `open-row` 是全 list 层共用的"确认/进入"惯例,挪去做计时会让"选完就手滑开/关一次计时"
   * 这种误触发变得廉价(计时有真实副作用,详情打开与否没有);而 Space 恰好是播放器
   * play/pause 的通用手势,语义比 Enter 更贴"开始/暂停计时"这件事。
   * `t` 曾经也绑过 toggle-clock,腾出来是因为下面这条更需要它。
   *
   * ⚠️ **`t` = 切换状态**(2026-09-07,照抄 org-agenda 的 `t` = `org-agenda-todo`,
   * 那本来就是"改 TODO 状态"的键,不是"计时"的键——用它记计时反而是误用了这个位置)。
   * 按下去弹出一小条状态 chip(工作流 active 在前、done 在后,和详情栏「状态」那一行
   * 同一份顺序),每个 chip 前面带着它的首字母,直接按那个字母就选中,不用再点鼠标;首字母撞上
   * 分不开时才给数字(tasks.tsx 的 stateKeyBadges)——
   * 这就是用户说的"参考 org-agent,t 之后快速选择要切到的状态"。
   */
  /**
   * ── 2026-09-24:照 org-agenda 的键表补了第二批(用户挑的)────────────────────
   *
   * 分三组,组内顺序 = 自省面板画出来的顺序:**这一条上的事**(c/Space/t/s/a/⇧D/J)、
   * **看哪一段**(f/b/./j/d/w/v)、**这一屏怎么摆**(F/|/R/l)。
   *
   * 时间窗那五记是这一批的主角 —— 它们对着的按钮 head 上**早就有**(那对箭头、
   * 「回到今天」、日期标题那个月历、粒度那排格子),此前一记键都没有,而这块面板手最忙的
   * 地方恰恰是"翻到明天看看"。org 里它们是 `org-agenda-later/earlier`(f/b)、
   * `goto-today`(.)、`goto-date`(j)、`v d`/`v w`(粒度)。
   *
   * ⚠️ **`v` 循环 = 「日 → 周 → 全部」,`d`/`w` 是照 org 老版本直接跳到具体那一档**
   *    (org 的 `v d` / `v w`,这儿拆成两记独立键而不是 `v` 后面接前缀,原因同上一条:
   *    这张表的 `keys` 是"多个等价键"不是"按键序列")。2026-09-30 之前 `d` 是删除,
   *    那时特意不占用 `d`/`w` 是因为会跟文件树、历史会话的 `d`=删除撞在一起;
   *    这一次改成把删除挪到 `⇧D`,腾出 `d`/`w` 给天/周视图 —— 见下面 delete-item 那行的注。
   * ⚠️ **`a` 而不是 org 的 `k`(capture)** —— 同样是跟仓内公约:`a` = 新建(文件树 / 历史)。
   * ⚠️ **org 的 `g`(刷新)没抄**:`g` 在 list 层是「到最上面」,而且快照是订阅推回来的,
   *    这块面板根本没有"过期"这回事 —— 那一记键在这儿无事可做。
   * ⚠️ **org 的 `/`(按标签筛)也没抄**:`/` 在 list 层是「在这块面板里找」,而 head 那个
   *    搜索框本来就认 `#标签` 语法 —— org 的 `/ tag` 我们已经有了,只是入口是同一记 `/`。
   *    筛选浮层另给 `F`,清筛选照抄 org 的 `|`(`org-agenda-filter-remove-all`)。
   * ⚠️ `R` / `l` 对着的是**底部时间统计**和**「已完成」那一段** —— 它们在 org 里分别是
   *    `R`(clockreport-mode,就是 clocktable)和 `l`(log mode,当天做完的那些)。
   *    语义对得上才拿过来,不是看着眼熟就占一记键。
   *
   * ── 2026-09-24 第三批:优先级(org 的 `[#A]` cookie)──────────────────────
   *
   * 三记键**逐字照搬 org-agenda**:`,` = `org-agenda-priority`(问 A/B/C,空格清除)、
   * `+` / `-` = `org-agenda-priority-up` / `-down`。org 另外还绑了 `S-↑` / `S-↓` 做同一件事,
   * 这儿**没抄**:那两记在这块清单里得先和 `listNavKey`(↑↓ 走行)谈好,而 `+`/`-` 已经够用。
   * (`S-←` / `S-→` 抄了,那是另一件事:把日期挪一天。)
   *
   * ⚠️ `+` 在美式布局上是 **⇧ + `=`** —— 见下面 `bareKeySignature` 里为它加的那一条。
   *    不加的话 `⌥M h k` 会安静地答一句假话(同 `|` 那个坑,那是这张表里的第二例)。
   * ⚠️ 排在最后而不是跟 `t`/`s` 挤在第一组:它们改的是**这一条的属性**没错,但 `,`/`+`/`-`
   *    连成一串在自省面板里读得出"这三记是一套",拆开就读不出来了。
   *
   * ── 2026-12-25 第四批:org-agenda 剩下的单键 ──────────────────────────────
   *
   * 逐字照 org:`I` / `O` / `X` = clock-in / clock-out / clock-cancel(Space 照旧是一键来回,
   * 这三记是「我就是要开 / 要停 / 不要这段」,已经是那个状态就说一句,不来回切)、`:` =
   * set-tags、⇧← / ⇧→ = do-date-earlier / later、`TAB` = 看这一条。org 的 `TAB` 会把光标带过去,
   * 这儿**光标留在清单**:详情就在旁边,要接着往下看几条的时候还能按 n。
   * `T`(回收站)和 `o`(时间栏)是自己定的:org 没有回收站,`o` 照 Emacs 的「换到另一扇窗」。
   * `z` = org 的 add-note。⌃C 打头的三条(⌃C ⌃O / ⌃C ⌃Z / ⌃C ⌃D)不在这儿,它们是命令
   * (shared/store.ts 的 TASK_COMMANDS)—— 这张表一行只写得下一记键,写不下两记连着按的。
   *
   * ── 清单和看板各有各的 ────────────────────────────────────────────────────
   *
   * 写了 `on` 的那几行只在一边管用。按在另一边不是没反应:面板照样接住,在底栏说一句去哪边按。
   */
  tasks: [
    { keys: ['c'], action: 'toggle-done', label: '勾掉 / 取消勾掉' },
    { keys: [' '], action: 'toggle-clock', label: '开始 / 结束计时' },
    { keys: ['I'], action: 'clock-in', label: '开始计时' },
    { keys: ['O'], action: 'clock-out', label: '结束计时' },
    { keys: ['X'], action: 'clock-cancel', label: '取消这段计时(不留记录,先问一句)' },
    { keys: ['t'], action: 'change-state', label: '切换状态(按首字母选)' },
    { keys: ['s'], action: 'reschedule', label: '改期(打开时间选择器)' },
    { keys: ['S-ArrowLeft'], action: 'date-earlier', label: '日期往前挪一天' },
    { keys: ['S-ArrowRight'], action: 'date-later', label: '日期往后挪一天' },
    { keys: ['Tab'], action: 'peek-item', label: '看详情(光标留在清单上)' },
    { keys: ['z'], action: 'add-note', label: '写备注(光标进到备注末尾)' },
    { keys: ['a'], action: 'new-item', label: '记待办(打开右下角的录入框)' },
    // 2026-09-30:删除让给 d/w 做天/周视图切换,挪到 ⇧D(弹窗确认逻辑不变)。
    // ⚠️ 与 filetree / history 的 `d` = 删除不再是同一记键 —— 待办这块面板是故意的例外,
    //    动作名(delete-item)没变,只是要多按一次 ⇧ 才碰得到,免得跟 d/w 这两记高频的
    //    视图切换挨得太近、手滑连按。
    { keys: ['D'], action: 'delete-item', label: '删除(弹窗确认;进回收站)' },
    { keys: ['T'], action: 'open-trash', label: '打开 / 收起回收站(里面 n / p 走,⏎ 恢复)' },
    { keys: ['J'], action: 'goto-running', label: '跳到正在计时的那条' },
    { keys: ['f'], action: 'scope-later', label: '后一天 / 后一周' },
    { keys: ['b'], action: 'scope-earlier', label: '前一天 / 前一周' },
    { keys: ['.'], action: 'scope-today', label: '回到今天' },
    { keys: ['j'], action: 'scope-jump', label: '跳到某一天(月历)', on: 'list' },
    { keys: ['d'], action: 'scope-day', label: '切到日视图' },
    { keys: ['w'], action: 'scope-week', label: '切到周视图' },
    { keys: ['v'], action: 'scope-gran', label: '换粒度(日 → 周 → 全部)', on: 'list' },
    { keys: ['V'], action: 'toggle-view', label: '清单 ⇄ 排期看板' },
    { keys: ['F'], action: 'open-filter', label: '筛选(状态 / 优先级 / 来源 / 标签)', on: 'list' },
    { keys: ['|'], action: 'clear-filter', label: '清掉全部筛选', on: 'list' },
    { keys: ['R'], action: 'toggle-timecol', label: '收起 / 展开右边的时间栏', on: 'list' },
    { keys: ['o'], action: 'swap-timecol', label: '光标换到时间栏 / 换回清单', on: 'list' },
    { keys: ['l'], action: 'toggle-done-list', label: '展开 / 收起「已完成」', on: 'list' },
    { keys: [','], action: 'set-priority', label: '设优先级(A / B / C,空格清除)' },
    // 「环绕」写进 label 里:A 再按 `+` 回到 C 是 org 的行为,但不说的话第一次撞上像是 bug。
    { keys: ['+'], action: 'priority-up', label: '升一档优先级(到顶环绕)' },
    { keys: ['-'], action: 'priority-down', label: '降一档优先级(到底环绕)' },
    { keys: [':'], action: 'edit-tags', label: '编辑标签' },
    // 2026-11-09 排期:预估(effort)。`e` 取 org 的 `C-c C-x e`(org-set-effort)那个字母;
    // 弹层里 1-5 = 15m/30m/1h/2h/4h,空格清除,同 `,` 那个弹层的形状。
    { keys: ['e'], action: 'set-effort', label: '设预估(1-5 = 15m/30m/1h/2h/4h,空格清除)' },
    // 列表通用的那一行在看板上不成立(看板没有搜索框),所以这儿自己写一行。
    { keys: ['/'], action: 'find-in-panel', label: '找标题', on: 'list' },
    // 看板上挪卡。卡片自己先接(task-board.tsx 的 cardKey),光标没停在卡上才轮到面板说一句。
    { keys: ['ArrowLeft', 'ArrowRight'], action: 'switch-column', label: '光标换到左边 / 右边那一列', on: 'board' },
    { keys: ['M-ArrowUp', 'M-ArrowDown'], action: 'card-order', label: '这一天里往前 / 往后挪', on: 'board' },
    { keys: ['M-ArrowLeft', 'M-ArrowRight'], action: 'card-day', label: '挪到前一天 / 后一天', on: 'board' },
    { keys: ['M-S-ArrowLeft', 'M-S-ArrowRight'], action: 'card-span', label: '少跨一天 / 多跨一天', on: 'board' },
    { keys: ['M-0'], action: 'card-unschedule', label: '放回待排', on: 'board' }
  ],

  /**
   * 文件树。它继承 list 拿到整套行导航,自己加的是**目录**才有的那几记(展开、折起、去上一层)
   * + 文件操作 + 预览 + 右键菜单。单键照 treemacs / dired:`^` `u` `⇥` `⇧⇥` `+` `w` `R` 都是那两边的键。
   *
   * ⚠️ `→` / `←` 没有登记在 list 层:待办和历史会话里没有"展开一层"这回事,
   * 而 list 层多一条按不动的键就是多一次撒谎(自省面板会照着列出来)。
   *
   * `a` / `r` / `d` 与历史会话**故意同名同义**(新建 / 改名 / 删除)。
   * ⚠️ 待办从 2026-09-30 起是例外:`d`/`w` 让给了天/周视图切换,删除挪到了 `⇧D`——
   * 动作名(delete-item)仍是同一个,只是按的那记键不再是裸的 `d`(见 tasks 表上方的注)。
   */
  filetree: [
    { keys: ['ArrowRight'], action: 'expand-row', label: '展开目录' },
    { keys: ['ArrowLeft'], action: 'collapse-row', label: '收起目录 / 到上一层' },
    { keys: ['Tab'], action: 'toggle-row', label: '展开 / 收起目录' },
    { keys: ['S-Tab'], action: 'collapse-all', label: '全部折起' },
    { keys: ['^', 'u'], action: 'parent-row', label: '到上一层目录' },
    { keys: [' '], action: 'preview-row', label: '预览(焦点留在树里)' },
    { keys: ['a'], action: 'new-item', label: '新建文件' },
    { keys: ['+'], action: 'new-folder', label: '新建文件夹' },
    { keys: ['r', 'R'], action: 'rename-item', label: '重命名' },
    { keys: ['w'], action: 'copy-path', label: '复制路径(再按一次换成相对路径)' },
    // 「按两次」写进 label 里,因为那是**这一记键的行为**,不是实现细节:
    // 只写"删除"的话,自省面板会让人以为按一下就没了。
    { keys: ['d'], action: 'delete-item', label: '删除(按两次;进回收站)' },
    { keys: ['o'], action: 'reveal-item', label: '在访达中显示' },
    { keys: ['S-F10'], action: 'open-menu', label: '打开这一行的右键菜单' }
  ],

  /**
   * 历史会话。**这一轮之前它一条键盘路径都没有** —— 全文只有一处 onKeyDown,
   * 还是重命名输入框上的 Enter。也就是说这块面板此前只能用鼠标。
   *
   * `a` / `r` / `d` 三记与文件树**故意统一**(新建 / 改名 / 删除),
   * 剩下的才是它自己的。手势在一处不成立就是坑,这条同 list-nav.ts 文件头那句。
   * ⚠️ 待办的删除从 2026-09-30 起改按 `⇧D`,不再是裸的 `d`(见 tasks 表上方的注)。
   */
  history: [
    { keys: ['a'], action: 'new-item', label: '新建对话' },
    { keys: ['r'], action: 'rename-item', label: '重命名' },
    { keys: ['d'], action: 'delete-item', label: '删除(有标记的就一起删)' },
    { keys: ['t'], action: 'tag-item', label: '打标签' },
    // 标几条再一起删:键和走法照 dired / org-agenda(标完、取消完都往下走一行)。
    { keys: ['m'], action: 'mark-row', label: '标记这一条,往下走' },
    { keys: ['u'], action: 'unmark-row', label: '取消这一条的标记,往下走' },
    { keys: ['U'], action: 'unmark-all', label: '全部取消标记' }
  ],

  /**
   * **权限确认卡。** 这张卡此前一条键盘路径都没有 —— 一个"AI 卡在这儿等你点一下"的地方,
   * 却非得把手从键盘挪到鼠标上,而它恰恰是全 app 打断频率最高的一张卡。
   *
   * ⚠️ `y` / `n` 能登记在这儿,靠的是 `LAYER_PARENTS.perm = []`:chat 层的 `n` 是
   * 「下一个气泡」,两个意思撞在一记键上,只有分层分得开(卡是 chat 里的一块 DOM,
   * 层却是它自己的 —— layer-report 认最近的那个锚点)。
   *
   * ⚠️ 卡上那个「或者,告诉 AI 该怎么做…」是个 input,在里面打 y/n 就是打字 ——
   * 由分发器的 `shouldYield` 统一让路,这儿不需要写任何东西。
   *
   * 每一记都对着卡上一个**看得见的东西**(键盘不发明鼠标没有的动作):y = 允许、n = 拒绝、
   * e = 那个写字的框。「此类免问」那几颗故意不给键,理由在 PermissionCard 的头注里。
   *
   * ⚠️ **`?` 得在这儿自己登记一遍,不能指望继承**(2026-09-30)—— `list` 层那条 `?` 只有
   *    认了 `list` 当父才够得到,而这张卡故意 `parents: []`(见上面那条 ⚠️)。别的非输入面板
   *    (chat/filetree/tasks/history)全靠继承 `list` 白拿 `panel-help`,perm 是唯一一个
   *    "已经接了键盘、却因为不认 list 而漏掉 `?`"的 —— 漏了不报错,只是这张卡按 `?` 没反应,
   *    人会以为它没有键位说明。
   */
  perm: [
    { keys: ['y'], action: 'confirm-yes', label: '允许' },
    { keys: ['n'], action: 'confirm-no', label: '拒绝' },
    { keys: ['e'], action: 'answer-other', label: '不允许,告诉它该怎么做' },
    { keys: ['?'], action: 'panel-help', label: '这块面板能按什么' }
  ],

  /**
   * 提问卡。和权限卡一样一个父都不认:chat 层的 `o`、`n` 在这儿是别的意思。`?` 也因此自己登记。
   *
   * 数字照 Emacs 补全菜单的「按几选几」;单选时它和点一下一样会翻到下一题,空格只勾不翻。
   */
  ask: [
    { keys: ['1', '2', '3', '4', '5', '6', '7', '8', '9'], action: 'pick-option', label: '选第几个(单选会接着到下一题)' },
    // 单选框自带「← → 换一个并选中」。不接住的话,按一下就等于答了这一题。
    { keys: ['n', 'ArrowDown', 'ArrowRight'], action: 'next-row', label: '下一个选项' },
    { keys: ['p', 'ArrowUp', 'ArrowLeft'], action: 'prev-row', label: '上一个选项' },
    { keys: [' '], action: 'toggle-option', label: '勾上 / 取消这一项' },
    { keys: ['Enter'], action: 'next-question', label: '下一步(最后一题是完成)' },
    { keys: ['Backspace'], action: 'prev-question', label: '上一步' },
    { keys: ['o'], action: 'answer-other', label: '都不合适,自己说' },
    { keys: ['?'], action: 'panel-help', label: '这块面板能按什么' }
  ],

  /**
   * 对话记录。走行、`/`、`q` 从 list 继承;翻看照 view-mode(同下面 `doc`),`w` 照 dired。
   *
   * `<` `>` 另起名字,不沿用 `g` / `G` 的 first-row / last-row:那两记是整块框住第一条、最后一条,
   * 这两记挪的是字上的光标,正选着就一路选过去 —— 和 ⌥< / ⌥> 是同一件事。
   */
  chat: [
    { keys: [' '], action: 'screen-down', label: '往下翻一屏' },
    { keys: ['S- ', 'Backspace'], action: 'screen-up', label: '往上翻一屏' },
    { keys: ['<'], action: 'buffer-start', label: '光标到对话开头' },
    { keys: ['>'], action: 'buffer-end', label: '光标到对话末尾,接着跟新内容' },
    { keys: ['w'], action: 'copy-item', label: '复制这一条(选着字就复制选中的)' }
  ],

  /** 通知中心。走行、⏎、`q` 从 list 继承;删了能放回来,所以 `d` 不问。 */
  notif: [
    { keys: ['d'], action: 'delete-item', label: '删掉这一条' },
    { keys: ['u'], action: 'undelete-item', label: '把刚删的放回来' }
  ],

  /**
   * 草稿纸的结果抽屉(JSON 展开成的树)。走行、`q` 从 list 继承;`⇥` 照 magit / org 的折叠段,
   * `w` 同对话记录那一记。⏎ 在这儿也是收放:每一行没有「打开」这回事,不接住就成了哑键。
   */
  'scratch-result': [
    { keys: ['Tab', 'Enter', ' '], action: 'toggle-row', label: '收起 / 展开这一行' },
    { keys: ['w'], action: 'copy-item', label: '复制这一行的值(选着字就复制选中的)' },
    { keys: ['v'], action: 'toggle-graph', label: '换成图形 / 换回树形' }
  ],

  /** 诊断列表。每一条是颗按钮,走行、⏎ 归按钮自己那一套;不认 `list` 当父,`q` `?` 自己登记。 */
  diag: [
    { keys: ['q'], action: 'quit-panel', label: '离开这块面板' },
    { keys: ['?'], action: 'panel-help', label: '这块面板能按什么' }
  ],

  /**
   * 文档预览(md 预览、方案、记忆)。照 view-mode:只读的正文里单键全是翻看。
   *
   * 不认 `list` 当父,因为这儿没有「行」—— n / p / ⏎ 列出来按了没反应。于是 `/` `q` `?`
   * 得自己登记一遍,动作名沿用列表那边的(同 perm 里 `?` 那条)。
   * 选着字、焦点在按钮 / 勾选框 / 视频上时整张表让路,那道闸在 doc-keys.ts。
   */
  doc: [
    { keys: [' '], action: 'screen-down', label: '往下翻一屏' },
    { keys: ['S- ', 'Backspace'], action: 'screen-up', label: '往上翻一屏' },
    { keys: ['<'], action: 'first-row', label: '到开头' },
    { keys: ['>'], action: 'last-row', label: '到结尾' },
    { keys: ['/'], action: 'find-in-panel', label: '在这份文档里找' },
    { keys: ['q'], action: 'quit-panel', label: '离开这份文档' },
    { keys: ['?'], action: 'panel-help', label: '这块面板能按什么' }
  ]
}

/**
 * 这一层**实际能按**的全部裸键 —— 自己的 + 沿家谱继承来的,**内层覆盖外层**。
 *
 * 「覆盖」的判据是**按键**不是动作名:待办层若也登记一记 `g`,那 list 层那条「到最上面」
 * 就在待办里失效。这与 keymap.ts 的 `resolveKey`「从内往外查、先命中先赢」是同一条规则,
 * 只是那边查签名、这边查裸键。
 *
 * 返回顺序 = 家谱顺序(自己在前,然后按 parents 的声明顺序)。自省面板直接照它分组,
 * 于是「这块面板自己的」总在最上面 —— 那正是人最想先看到的。
 */
export function bareKeysFor(layer: LayerId): readonly BareKey[] {
  const out: BareKey[] = []
  const taken = new Set<string>()
  for (const l of parentChain(layer)) {
    for (const bk of BARE_KEYMAPS[l] ?? []) {
      // 一行里的几记键**要么全留要么全丢**?不 —— 逐记判断,只丢被内层抢走的那几记。
      // `['n','ArrowDown']` 里内层只抢走了 `n` 的话,↓ 还该照旧能用。
      const keys = bk.keys.filter((k) => !taken.has(k))
      if (keys.length === 0) continue
      for (const k of keys) taken.add(k)
      out.push(keys.length === bk.keys.length ? bk : { ...bk, keys })
    }
  }
  return out
}

/**
 * 同一份东西,**按来源层分好组** —— 自省面板照它画,于是「这块面板自己的」总在最上面,
 * 「从列表继承来的」跟在后面。
 *
 * 分组不是为了好看:人在问「这块面板能按什么」的时候,真正想知道的是**这儿有什么特别的**。
 * 混在一起的话,四块列表面板的答案有 80% 是一样的,特别的那几条会被淹掉。
 *
 * 空组会被去掉(某一层一条都没继承到时不画标题)。
 */
export function bareKeyGroups(layer: LayerId): readonly { from: LayerId; rows: readonly BareKey[] }[] {
  let rest = bareKeysFor(layer)
  const out: { from: LayerId; rows: readonly BareKey[] }[] = []
  for (const l of parentChain(layer)) {
    const own = BARE_KEYMAPS[l] ?? []
    // 按**动作名**认领:`bareKeysFor` 可能把某一行的键削掉几记(被内层抢走),
    // 那时它已经不是表里那个对象了,用身份比会漏。认领过的不再给下一层:同一个动作里外两层都写了时
    // (待办自己那行 `/`),它只归里面那层。
    const actions = new Set(own.map((bk) => bk.action))
    const rows = rest.filter((bk) => actions.has(bk.action))
    rest = rest.filter((bk) => !actions.has(bk.action))
    if (rows.length > 0) out.push({ from: l, rows })
  }
  return out
}

/**
 * 这一记裸键在这一层里是哪个动作。不是就给 null。
 *
 * ⚠️ **它不判断"此刻该不该响应"** —— 输入态让路、修饰键、⌥ 合字全归分发器
 * (renderer/use-keymap.ts)。这里是纯查表,所以能被单测直接开一遍。
 */
export function resolveBareKey(key: string, layer: LayerId): BareAction | null {
  for (const bk of bareKeysFor(layer)) if (bk.keys.includes(key)) return bk.action
  return null
}

/**
 * 这一记按下去在这一层里是哪个动作 —— `resolveBareKey` 之上多一步「⇧ 按着没有」。
 *
 * 字母和标点的 ⇧ 已经体现在 `key` 里(`G`、`:`),不用问;方向键、Tab、空格这类**按不按 ⇧ `key` 都一样**,
 * 所以先查带 `S-` 的那一行。没有的话退回不带 ⇧ 的(⇧↓ 照样是「下一行」),唯独 Tab 不退:
 * ⇧Tab 是「往回走一站」,当成 Tab 接住的话人就退不出这块面板了。
 *
 * 按着 ⌥ 的只查 `M-` 那几行,绝不退回不带 ⌥ 的 —— ⌥↓ 不是「下一行」。数字从 `code` 取:mac 上 ⌥0
 * 打出来的是 `º`。
 */
export function bareActionFor(
  e: Pick<KeyboardEvent, 'key' | 'shiftKey'> & Partial<Pick<KeyboardEvent, 'altKey' | 'code'>>,
  layer: LayerId
): BareAction | null {
  if (e.altKey) {
    const key = /^Digit(\d)$/.exec(e.code ?? '')?.[1] ?? e.key
    return (e.shiftKey ? resolveBareKey(`M-S-${key}`, layer) : null) ?? resolveBareKey(`M-${key}`, layer)
  }
  if (!e.shiftKey) return resolveBareKey(e.key, layer)
  return resolveBareKey(`S-${e.key}`, layer) ?? (e.key === 'Tab' ? null : resolveBareKey(e.key, layer))
}

/** 按键 → 画在键帽上的样子。表里没有的原样返回(单个字母就是它自己)。`M-` 打头的在前面加一个 ⌥。 */
const KEY_GLYPH: Readonly<Record<string, string>> = {
  ArrowDown: '↓',
  ArrowUp: '↑',
  ArrowLeft: '←',
  ArrowRight: '→',
  Enter: '⏎',
  Escape: '⎋',
  Tab: '⇥',
  'S-ArrowLeft': '⇧←',
  'S-ArrowRight': '⇧→',
  'S-Tab': '⇧⇥',
  Backspace: '⌫',
  ' ': '⎵',
  'S- ': '⇧⎵',
  'S-F10': '⇧F10'
}

/** 一行裸键画成一个串:`['n','ArrowDown']` → `n / ↓`。自省面板与设置页共用,别各画各的。 */
export function bareKeyGlyph(bk: BareKey): string {
  // 一整排数字挨个写出来有半行长。
  if (bk.keys.length > 2 && bk.keys.every((k) => /^\d$/.test(k))) return `${bk.keys[0]}–${bk.keys.at(-1)}`
  const one = (k: string): string => (k.startsWith('M-') ? `⌥${one(k.slice(2))}` : KEY_GLYPH[k] ?? k)
  return bk.keys.map(one).join(' / ')
}

/**
 * 这一记裸键按下去,**主进程会把它算成哪个签名**(store.ts 的 `keySignature`)。
 *
 * 只有一个用处:`⌥M h k`(「这记键是什么」)的答案是主进程算的,而裸键**永不进主进程**
 * —— 于是主进程对每一记裸字母的回答恒是「没有绑任何命令」。渲染层要认出这是裸键,
 * 就得把手里的 key 翻成主进程那套写法再去对。
 *
 * ⚠️ 方向是**正向**的(key → sig),不是反过来。反向要面对任意签名,正向的输入只有这张表里
 *    那十几个值 —— 一个封闭集合,漏了哪种形状是看得见的。
 *
 * 规则照抄 keySignature 的三条:全小写;⇧ 按着时改从 `code` 取(于是 `G` 变成 `shift+g`、
 * `?` 变成 `shift+/`);空格是具名 token `space`,不是字面空格字符(keySignature 那段注释
 * 写得很清楚:裸空格既过不了 PLAIN_KEY,也没法在设置页里读给人看)。这里不 import
 * keySignature —— 那个函数要 `KeyboardEvent.code`,而我们手里只有 `key`,反推 code 比
 * 重述这三条规则更容易错。bare-keys.test.ts 钉着每一种形状。
 */
export function bareKeySignature(key: string): string {
  if (key.startsWith('M-')) return `alt+${bareKeySignature(key.slice(2))}`
  // `S-Tab` / `S- `:⇧ 按着 `key` 不变的那几个,⇧ 写在前缀里。
  if (key.startsWith('S-')) return `shift+${bareKeySignature(key.slice(2))}`
  // 大写字母 = 按住了 ⇧。
  if (/^[A-Z]$/.test(key)) return `shift+${key.toLowerCase()}`
  // `?` 就是 ⇧ + `/`(美式布局,同 keySignature 注释里提到的那个坑)。
  if (key === '?') return 'shift+/'
  // `|` 就是 ⇧ + `\` —— 同一个坑的第二例。⇧ 按着时 keySignature 改从 `code` 取(那边是
  // `Backslash`),所以答案是 `shift+\` 而不是字面的 `|`;照字面回答不会报错,只会让
  // `⌥M h k` 安静地说一句假话。
  if (key === '|') return 'shift+\\'
  // `+` 就是 ⇧ + `=` —— 同一个坑的第三例(org-agenda 的 `org-agenda-priority-up`)。
  // 注意它的**兄弟 `-` 不在这儿**:减号不用按 ⇧,`keySignature` 照常从 `key` 取,
  // 落到最后那行 `toLowerCase()` 就是对的。这对不对称正是照字面回答会出错的地方。
  if (key === '+') return 'shift+='
  // 同一个坑的另外四个:`^` 在 6 上,`<` `>` 在逗号、句号上,`:` 在分号上。
  if (key === '^') return 'shift+6'
  if (key === '<') return 'shift+,'
  if (key === '>') return 'shift+.'
  if (key === ':') return 'shift+;'
  // 空格键的 `key` 是字面空格字符,但 keySignature 无条件把它翻成 `space`(见那边注释)。
  if (key === ' ') return 'space'
  return key.toLowerCase()
}
