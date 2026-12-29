// ─────────────────────────────────────────────────────────────────────────────
// 默认键位表 —— 从 shared/store.ts 原样搬出(A4,2026-10-30),行为零变化。
// ─────────────────────────────────────────────────────────────────────────────
//
// 搬家的理由只有一个:这一个函数近 450 行,和 store.ts 里的持久化类型混在一起,改一处键位要在
// 2300 行的文件里翻。**对外接口不变**:store.ts 仍然 re-export `defaultKeybindings`,
// 50 来个调用方一个都不用改(e2e/harness.mjs 的 macKeybindings() 也是从 store.ts 打包取它)。
//
// ⚠️ 这里 import 了 store.ts,store.ts 又 re-export 这里 —— 是个环,但只在**调用时**才读
//    那些常量(函数体里),两边的模块顶层都不碰对方的绑定,所以 ESM / esbuild / rollup 都安全。
//    以后要是有人在 store.ts 的**模块顶层**调 defaultKeybindings(),就得把这个环拆掉。

import { LAYOUTS, type LayoutAction } from './layouts'
import { PANELS, type PanelAction } from './panels'
import {
  ARG_ACTIONS,
  EMACS_EDIT_ACTIONS,
  EMACS_KILL_ACTIONS,
  EMACS_POINT_ACTIONS,
  EMACS_UNDO_ACTIONS,
  ISEARCH_ACTIONS,
  type ArgAction,
  TEXT_ACTIONS,
  type EmacsEditAction,
  type EmacsKillAction,
  type EmacsPointAction,
  type EmacsUndoAction,
  type IsearchAction,
  type KeybindAction,
  type TextAction
} from './store'

/**
 * A key signature: canonical modifier order `meta+ctrl+alt+shift+` then the key
 * (lowercase; letters/digits from `code` when alt is held, so macOS composed
 * glyphs like ⌥+letter still record/route as the letter). Built identically by
 * the settings recorder (KeyboardEvent) and the main-process router (Electron
 * Input) — the string IS the contract.
 */
export function defaultKeybindings(platform: string): Record<KeybindAction, string> {
  const mod = platform === 'darwin' ? 'meta' : 'ctrl'
  return {
    // 面板显隐:⌘⌥L / ⌘⌥R / ⌘⌥B(左 / 右 / 下),整族从 PANELS 的 defaultKey 展开。
    // `mod+` 是表里写的占位,这里按平台换成 meta+ / ctrl+。
    ...(Object.fromEntries(
      PANELS.map((p) => [p.action, p.defaultKey.replace(/^mod\+/, `${mod}+`)])
    ) as Record<PanelAction, string>),
    // 布局预设(专注 / 开发 / 全开)**默认不占直接键**,只走前缀树的 `w f` / `w d` / `w a`。
    //
    // ⚠️ backlog 里写的 `⌘1/2/3` 做不了:那几族数字键(⌘ / ⌘⌥ + 1-9)已经整族分给了
    //    三条标签条(见上面的 TAB_NUM_FAMILIES),抢一记就是在那一族里挖个洞。理由的全文
    //    写在 shared/layouts.ts 的 `leaderKey` 那条注释上。
    ...(Object.fromEntries(LAYOUTS.map((l) => [l.action, ''])) as Record<LayoutAction, string>),
    // 前缀键。**⌥M**(2026-08-15 用户拍板;2026-08-12 到 08-15 之间是 ⌘M,更早是 ⌘K)——
    // 取的是 emacs / Spacemacs 那个 `M-m` 的助记(M = leader 那一记),而不是 VSCode 的
    // chord 前缀。⌥ 接过 Meta 之后 `M-m` **字面上就是 ⌥M**,不用再拿系统的键去换。
    //
    // ⚠️ **⌘M 仍然是设置页里的一个合法选项**(用户 2026-08-15 明确要保留这条路)——
    //    RESERVED_SIGNATURES 是**警告不是禁止**:设置页查到保留项只 setWarn,随后照样存。
    //    选它的代价原样成立:⌘M 是 macOS 默认菜单的「最小化」,before-input-event 抢在
    //    菜单加速键之前,preventDefault 会把菜单那一记一起吃掉 —— 按下去窗口**不会**缩进
    //    Dock(菜单栏 窗口 → 最小化 仍然点得到)。设置页那一行的 hint 要把两个选项都说出来。
    //
    // 非 mac 上照旧 ⌃M。⌘K 在 2026-08-12 就还给 Monaco 了(⌘K ⌘C 注释、⌘K ⌘0 折叠),
    // 那一笔这一轮不动。
    leader: platform === 'darwin' ? 'alt+m' : `${mod}+m`,
    // ⌘W / ⌃W 关闭标签。**2026-08-15 拿回来的**:2026-08-14 那次「⌘ 就是 Meta」把它让给了
    // `M-w`(复制区域),而现在 M-w 落在 ⌥W 上,⌘ 这一整档还给现代键位。
    // ⚠️ 关闭**窗口**没有跟着退回裸 ⌘W,在 ⌥⌘W(main/menu.ts 的 CLOSE_WINDOW_ACCELERATOR):
    //    多一个修饰键是用户自己要的防误触(他原话:「很容易误操作」),和 Meta 归谁无关。
    //    本来是 ⇧⌘W,2026-08-17 换成 ⌥⌘W —— ⇧⌘W 在 Electron 里根本收不到(见 shared/store.ts
    //    同日那段)。于是 ⌘W 关标签 / ⌥⌘W 关窗。
    // 前缀路径 `⌥M t w` 原样保留(见 leader.ts 的 DEFAULT_LEADER_KEYS)。
    'close-tab': `${mod}+w`,
    // ⌘⇧T 重开刚关的那条 —— 浏览器惯例,和 ⌘W 正好一对。
    'reopen-tab': `${mod}+shift+t`,
    'new-tab': `${mod}+t`,
    // 相邻标签切换(2026-08-16 新增)。⌘⇧] / ⌘⇧[ —— Safari / Chrome / Terminal / iTerm
    // 在 macOS 上统一的那一对,非 mac 上 Ctrl+Shift+] / [ 同样是浏览器惯例。
    //
    // ⚠️ 与 `forward-paragraph` / `backward-paragraph`(alt+shift+] / alt+shift+[)**不冲突**:
    //    那两条是 alt,这两条是 meta。⌥⇧] 走一个气泡、⌘⇧] 换一个对话,两记差一个修饰键 ——
    //    这是本轮唯一一处"字面相邻"的地方,改任何一边之前先回来看这一句。
    // ⚠️ `]` / `[` 的签名靠 keySignature 从 `code` 取(BracketRight / BracketLeft 在
    //    CODE_PUNCT 里)—— shift 按着时 `key` 会变成 `}` / `{`,不回取就永远对不上。
    'next-tab': `${mod}+shift+]`,
    'prev-tab': `${mod}+shift+[`,
    'tab-transient': '', // 走 ⌥M t .
    'last-tab': '', // 走 ⌥M ⇥
    // ⌘I 留着(它是老用户的肌肉记忆);同一个动作在前缀键里也有一条路径(⌥M j i)。
    'focus-input': `${mod}+i`,
    // 其余跳转**默认没有直接键** —— 走前缀键的 j 组就够,别为它们各占一组修饰键。
    // 空串是架构支持的合法值:它不路由、也不落盘(见本文件顶上那段)。
    'focus-chat': '',
    'focus-git': '',
    'focus-editor': '',
    'focus-doc': '',
    'focus-tasks': '',
    'focus-terminal': '',
    'focus-history': '',
    'focus-pending': '',
    'open-notifications': '',
    // 记待办 —— 只走前缀键 `⌥M a a`(2026-12-18 用户定),不占直接键。
    'capture-task': '',
    'clock-out': '',
    'clock-goto': '',
    'clock-in': '',
    'clock-cancel': '',
    'task-open-link': '', // 这三条走 ⌃C ⌃O / ⌃C ⌃Z / ⌃C ⌃D
    'task-add-note': '',
    'task-deadline': '',
    // 代码库管理的七条命令同理:只走前缀键的 g 组(⌥M g s / g S / g c / g p …)。
    'git-stage': '',
    'git-stage-files': '',
    'git-commit': '',
    'git-push': '',
    'git-pull': '',
    'git-fetch': '',
    'git-branch': '',
    // 模型 / 消息那两组同理:只走前缀键的 m 组与 c 组。
    'pick-model': '',
    'pick-effort': '',
    'pick-mode': '',
    'copy-message': '',
    'message-actions': '',
    // ⌘E 放大/收起输入框(2026-12-15 用户要的;E = Expand)。和上面那一族不同,它**有**直接键 ——
    // 用户点名要的就是这一记;前缀路径 `⌥M c e` 照样有。
    // ⓘ 不撞 `end-of-line`(⌃E):mac 上那条是 ctrl,这条是 meta;非 mac 上 emacs 那一族默认
    //   不绑(见下面那段),⌃E 是空的。
    // ⓘ 编辑器里 ⌘E 归 Monaco(用选中的字查找)—— 层名单不含 editor,主进程在那儿放行。
    'toggle-composer-big': `${mod}+e`,
    // comint 的 `M-p` / `M-n`:对话记录里走到上 / 下一条自己的提问,光标落在它上面。
    // 同一对签名在底栏里是翻历史(minibuffer-history-*),靠层分开 —— 见下面那段。
    'prev-prompt': platform === 'darwin' ? 'alt+p' : '',
    'next-prompt': platform === 'darwin' ? 'alt+n' : '',
    // `C-M-v` / `C-M-S-v`(scroll-other-window)。非 mac 上不给:Windows 的 ⌃⌥ 就是 AltGr,打字要用。
    'scroll-other': platform === 'darwin' ? 'ctrl+alt+v' : '',
    'scroll-other-down': platform === 'darwin' ? 'ctrl+alt+shift+v' : '',
    // **M-x** —— emacs 用户手指上最深的一记,必须有直接键。
    // 2026-08-15 从 ⌘X 挪到 ⌥X(⌥ 接过 Meta 之后这才是字面对应),**⌘X 还给了「剪切」**。
    // 两套剪切并存不打架:emacs 这边是 `C-w`(kill-region,区域用 ⌃⎵ 选),现代那边是 ⌘X。
    // 前缀键那条是 `⌥M ⎵`(Spacemacs 的 `SPC SPC`),两条路通向同一条命令。
    // 非 mac 上不给默认值:那边 Alt 是菜单加速键的地盘,`alt+x` 多半先拉开某个菜单。
    'run-command': platform === 'darwin' ? 'alt+x' : '',
    // C-h k / C-h c。不占直接键 —— ⌃H 那棵树(key-aliases.ts)和 ⌥M h 都到得了。
    'describe-key': '',
    'describe-key-briefly': '',
    // C-h b。同上,走 ⌥M h b。
    'describe-bindings': '',
    // C-h m。同上,走 ⌥M h m。它在**能打字的地方**(输入框、Monaco、终端)是唯一的入口 ——
    // 裸键的 `?` 故意没登记在 text 层(见 renderer/emacs/bare-keys.ts),那儿 `?` 必须打得出来。
    'describe-mode': '',
    'describe-at-point': '',
    // C-h l。只走 ⌃H l。
    'view-lossage': '',
    // C-M-i。非 mac 不给:那边 Ctrl+Alt 就是 AltGr,打字要用。
    'complete-at-point': platform === 'darwin' ? 'ctrl+alt+i' : '',
    // 草稿纸。走 ⌥M b s,不占直接键。
    'toggle-scratch': '',
    // 宏那几条走前缀键的 `k` 组(⌥M k s / k k / k n / k r / k w / k l)。F3 / F4 是附加键
    // (key-aliases.ts):笔记本键盘上那两个键出厂归系统(调度中心 / 聚焦),要按着 fn 才到得了这儿。
    'macro-record': '',
    'macro-start': '', // 走 ⌃X (
    'macro-end': '', // 走 ⌃X )
    'macro-end-or-play': '', // F4
    'macro-play': '',
    'macro-play-n': '',
    'macro-play-lines': '', // 走 ⌥M k r
    'macro-save': '',
    'macro-play-saved': '', // 走 leader 序列 ⌥M k l —— l 取「load / list」
    'repeat-last': '', // 走 ⌃X z
    // `M-,` / `M-.` —— emacs 的 **xref 标准键**(`M-.` 跳到定义、`M-,` 跳回来)。
    // 2026-08-15 从 ⌥B / ⌥F 挪到这里:⌥ 接过 Meta 之后,alt+b / alt+f 得让给
    // `backward-word` / `forward-word` —— 那才是 M-b / M-f 的本职。
    // 挪过来反而更正统:原先那对取的是他 emacs 里自定义的 `s-b`/`s-f`,而 xref 这一对
    // 是 emacs 出厂就有的。
    // ⚠️ 不冲突的三处:`⌘,`(设置)/ `⌘.`(秘书)是 meta 不是 alt;`M-<` / `M->`
    //    (alt+shift+, / alt+shift+.)带 shift,签名不同;Monaco 没绑 ⌥, / ⌥.。
    // ⚠️ ⌥, 打出 `≤`、⌥. 打出 `≥`,签名靠 keySignature 从 `code` 回取(Comma / Period
    //    都在 CODE_PUNCT 里)。
    // ⚠️ 非 mac 上 ⌥ 是 Alt,在有些桌面环境里是菜单加速键;这里照样给,
    //    因为它不在 RESERVED_SIGNATURES 里,而且用户随时能在设置里改。
    'jump-back': 'alt+,',
    // `C-M-,` —— emacs 29 的 `xref-go-forward`,和 `M-,` 是出厂的一对。
    //
    // ⚠️ 非 mac 上是 ⌥/:那边 ⌃⌥ 就是 AltGr,欧洲键盘上是打字用的;而 ⌥/ 的本职(按前文补全)
    //    在非 mac 上没有默认键,空着。
    // ⚠️ 只改默认值。自己设过这条键的人不受影响 —— 落盘的只有他改过的那几条。
    'jump-forward': platform === 'darwin' ? 'ctrl+alt+,' : 'alt+/',
    // ⌥. —— emacs 的 `M-.`(xref-find-definitions)。和 ⌥,(跳回来)正好一对,
    // 这一对是 emacs 出厂就有的,不是谁的自定义。
    'goto-definition': 'alt+.',
    // ⌥⇧/ —— emacs 的 `M-?`(xref-find-references)。两个平台都给:理由同 `jump-back` 的
    // ⌥,——不在 RESERVED_SIGNATURES 里,用户随时能在设置里改。
    // ⚠️ 查过没撞:`ctrl+shift+/` 是 redo(只在 darwin 分支、修饰键是 ctrl 不是 alt)、
    //    `${mod}+shift+/` 是 cycle-project-back(mod 是 meta/ctrl,也不是 alt)、
    //    `${mod}+/` 是 toggle-workspace(没有 shift)——三条都和 `alt+shift+/` 签名不同。
    //    RESERVED_SIGNATURES 里也没有任何 `/` 相关项,Monaco 没绑 ⌥⇧/。
    'find-references': 'alt+shift+/',
    // 只给前缀路径 `⌥M j s`,**不给直接键**(用户:emacs 里 imenu 没有出厂全局键,先不占
    // 一个位置,用一阵子再看要不要升)。现在它是跳转这一族里**唯一**没有直接键的一条。
    'goto-symbol': '',
    // ⌥⇧R —— emacs lsp-mode 的改名(`lsp-rename`,那边出厂挂在 `s-l r r` 上)。
    // 挑 R 不挑别的字母:rename 的首字母,而且**不在跳转那三个相邻键上** —— 这是有意的,
    // 跳转那几记按错只是跳了一下,这一记按错会改文件,不该和它们挨着误触。
    // ⚠️ 查过没撞:`${mod}+alt+shift+r` 是 maximize-preview、`mod+alt+r` 是右侧面板的
    //    toggle-preview —— 两条都带 mod,签名不同。RESERVED_SIGNATURES 里 `r` 相关的
    //    三条(`meta+alt+r` / `meta+ctrl+r` / `meta+shift+r`)全带 meta。Monaco 没绑 ⌥⇧R。
    'rename-symbol': 'alt+shift+r',
    // 诊断三条只走前缀键的 `e` 组。
    'next-error': '',
    'previous-error': '',
    'list-errors': '',
    // 转到行走 ⌥G g,上次改动处走 ⌥G l。
    'goto-line': '',
    'goto-last-change': '',
    // ⌃G —— 两个平台都一样(它不是 ⌘/⌃ 那种"平台主修饰键",emacs 的 C-g 本来就是 Ctrl)。
    cancel: 'ctrl+g',
    // 层内那条**给直接键**,而且刻意挑了一个"在别处已经有别的意思"的键:⌘S 在编辑器里
    // 是「保存文件」。它在草稿层里是另一件事,这正是分层 keymap 的意义;出了这张纸,
    // 它回到原本的含义。
    'scratch-save-junk': `${mod}+s`,
    // 同一层里再给一记直接键:⌘K 在编辑器 / 对话记录里没有默认含义,挑它没有「同一记键两层
    // 两个意思」那种可读性负担 —— 单纯是因为这一档修饰键还空着。
    'scratch-tools': `${mod}+k`,
    // 第三记局部键:⌘⇧F —— 挑 F(fullscreen)不挑别的字母,是因为设置页里改绑时人要靠
    // 这个字母联想,而「铺满」这件事本身就是 fullscreen。
    'scratch-fullscreen': `${mod}+shift+f`,
    'scratch-eval': '',
    'terminal-copy-mode': '',
    // 「快速打开文件」**默认没有直接键**(2026-08-17 用户拍板从 ⌘P 解绑)——
    // 它的入口是 ⌥M p f,见 shared/leader.ts 的 DEFAULT_LEADER_KEYS。
    //
    // ⚠️ ⌘P 空出来之后**没有分配给别人**。理由写在那条前缀路径旁边:用户的手指还记得 ⌘P,
    //    按下去什么都不发生远好过按下去开出一块他没想要的东西。谁将来想要这一记,
    //    先去看那段注释。
    'quick-open': '',
    // helm 的五条入口(⌥M b b / ⌥M r l / ⌥M s s / ⌥M / / ⌥M j l)**默认都没有直接键**。
    //
    // 不是没想好,是刻意的:⌘ 那一档此刻只剩下 ⌘P 一个空位(2026-08-17 从 quick-open 上
    // 解绑的那记),而"新入口一上来就抢那个空位"正是前面几次搬家的成因。先在前缀树上活
    // 一阵,手指自己会说哪一条值得升舱。
    'helm-mini': '',
    // 「找文件」只走 ⌃X ⌃F(两记和弦,本来就不是一个直接键)。
    'find-file': '',
    // ⌃X ⌃L。
    'helm-ls-git': '',
    'helm-resume': '',
    'helm-swoop': '',
    'helm-ag': '',
    'helm-ag-at-point': '',
    // 「走过的位置」(2026-09-08)照这一族的规矩:前缀树上一格(⌥M j l),不占直接键。
    // ⚠️ 顺手能想到的 `⌥⇧,` / `⌥⇧.` **是占着的** —— 那是 `M-<` / `M->`
    //    (beginning-of-buffer / end-of-buffer),emacs 出厂键位,不能动。
    'jump-list': '',
    // 切项目(含没打开的)—— 只走 leader `p p`。⌘/ ⌘⇧/ 那对相邻步进留着,
    // 这条要的是「直接跳到哪一个」,不是「一格一格挪」。
    'switch-project': '',
    // 本对话文件(2026-10-31)—— 只走 leader `f r`,同这一族的规矩先不占直接键。
    'session-files': '',
    // 最近打开过的(⌥M p r)、搜开着的文件(⌥M s b)、搜这个目录(⌥M s d)。
    'recent-files': '',
    'search-open-files': '',
    'search-dir': '',
    // **⌘F / ⌃F —— 在这一屏里找**(2026-09-04)。这一族里唯一一条上来就占 ⌘ 的新入口,
    // 理由是它不是"新能力等手指投票",而是**每个人的手指早就投过票了**:任何一个窗口里
    // ⌘F 都是查找,而这块面板里此前按下去毫无反应。
    //
    // ⚠️ **非 mac 上是 `ctrl+f`,而 ⌃F 在 mac 上是 `forward-char`(往后一个字)** ——
    //    两者不冲突,因为 emacs 那一族**只有 macOS 有默认值**(见下面那段);非 mac 上
    //    forward-char 默认是空串,这一记不会被抢走。哪天给非 mac 补 emacs 默认键位,
    //    这两条要一起想:signaturesConflict 会当场报出来(key-signature.test.ts 那条
    //    「默认键位互不冲突」的断言)。
    'find-in-page': `${mod}+f`,
    // ⌘J 归 avy 跳转。**这一条必须有直接键**,不能像 focus-* 那族那样只走前缀 ——
    // 它在 emacs 里是 `M-j` 一记的东西,走前缀就是三记(⌥M j j),而"看一眼、打两个字符、
    // 跳过去"的全部价值就在于比伸手去够鼠标更快。三记之后它就不如鼠标了。
    // 代价:编辑器里的 ⌘J 被全局路由吞掉(同 ⌘/ 那条的取舍)。Monaco 核心默认没绑 ⌘J
    // (VSCode 里那个「切换面板」是 workbench 层的),所以这一记的代价比 ⌘/ 小。
    'avy-jump': `${mod}+j`,
    // ── emacs 基础键位:**只有 macOS 有默认值** ────────────────────────────────
    //
    // ⚠️ 这一族的 ⌃ 与 ⌥ 都是**字面的**,不能走 `${mod}`:emacs 的 `C-n` 就是 Control+n
    //    (不是"主修饰键+n"),而 ⌥ 在 macOS 版 Emacs 里**出厂就是 Meta**
    //    (`ns-alternate-modifier` 的默认值就是 `meta`)。两半各占一个真实的物理修饰键,
    //    这是整套能成立的前提 —— 而且这一对**完全不碰 ⌘**,所以 ⌘C/⌘V/⌘X/⌘W/⌘A/⌘Z
    //    那一整档现代键位原封不动。
    //    (2026-08-14 到 08-15 之间试过让 ⌘ 当 Meta,代价是那几个键全得让位;
    //     ⌥ 接过 Meta 之后五笔全还回去了。)
    //
    // ⚠️ ⌥+字母 在 macOS 上会合成字形(⌥F→ƒ、⌥B→∫、⌥W→∑、⌥D→∂、⌥Y→¥ …),
    //    但**签名不受影响**:keySignature 在 alt/shift 按着时一律改从 `code` 取键(见那儿)。
    //    渲染层要记得 preventDefault,否则那个字符会落进输入框。
    //
    // ⚠️ **非 mac 上这一族默认不绑**,理由是那个前提在那边不成立:
    //    ① Ctrl 在 Windows/Linux 是**应用主修饰键**,`⌃P` 已经是「快速打开」——
    //       照搬过去 `previous-line` 会在输入框/编辑器里把它顶掉(内层先赢),
    //       而「⌃P 在某些地方按不出来」正是本仓一直在防的那种没有报错的失效。
    //    ② Alt 那半边在那边是**菜单加速键**的地盘(Alt+F 拉开「文件」菜单),
    //       `M-f` 绑上去要么打不开菜单、要么两件事一起发生。
    //    十四条里坏一条,比整族不给默认值更糟 —— 「有时候不好使」是最难查的一类。
    //    空串是架构支持的合法值(见本文件顶上那段):动作照样在设置→快捷键里列着,
    //    想用的人录一套自己的就是了。
    //
    // ⚠️ **`beginning-of-buffer` / `end-of-buffer` 是这一族唯一的例外**(2026-09-14 用户
    //    要求补齐):两个平台都给 `alt+shift+,` / `alt+shift+.`(M-< / M->)。上面两条
    //    风险在这两记上不成立 —— Comma/Period 不是 Windows/Linux 菜单常用的加速字母
    //    (不像 `alt+f` 会撞「文件」菜单),而它们不带 Ctrl,也不占「快速打开」那一档。
    //    见下面 ternary 结束之后的显式覆盖 —— 非 mac 分支先把整族(含这两条)填成空串,
    //    这两行再把它们盖回来,顺序不能反。
    ...(platform === 'darwin'
      ? {
          'forward-char': 'ctrl+f',
          'backward-char': 'ctrl+b',
          'next-line': 'ctrl+n',
          'previous-line': 'ctrl+p',
          'beginning-of-line': 'ctrl+a',
          'end-of-line': 'ctrl+e',
          // `M-f` / `M-b` —— ⌥ 就是 Meta,字面对应。
          // ⚠️ ⌥F 在 macOS 上打出 `ƒ`、⌥B 打出 `∫`,签名靠 keySignature 从 `code` 回取,
          //    不受影响;渲染层必须 preventDefault 才不会漏字符进去。
          // ⚠️ **⌘F 不再空着**(2026-09-04)。这里原先写的是「⌘F 这一轮空着(2026-08-15
          //    用户明确要的):查找的唯一入口是 ⌃S(isearch)」—— 那条前提在预览容器上不
          //    成立(那块 WebContentsView 里的网页不在这份 DOM 里,isearch 搜不到一个字),
          //    所以用户 2026-09-04 要了 ⌘F。它现在绑在 `find-in-page` 上,见上面那条。
          // ⓘ 编辑器里的 ⌘F 是 Monaco 自己的查找框(monaco.ts):`find-in-page` 的层名单里没有
          //    editor,主进程不收那一记,两边不打架。
          'forward-word': 'alt+f',
          'backward-word': 'alt+b',
          // `M-e` / `M-a`。⚠️ ⌥E 是死键(`´`,接着打字母就合成 é),⌥A 打出 å;绑上之后这两记归我们,
          //    要打带音标的字母走系统的长按菜单。
          'forward-sentence': 'alt+e',
          'backward-sentence': 'alt+a',
          // `C-M-` 加 f b n p u d。
          'forward-sexp': 'ctrl+alt+f',
          'backward-sexp': 'ctrl+alt+b',
          'forward-list': 'ctrl+alt+n',
          'backward-list': 'ctrl+alt+p',
          'backward-up-list': 'ctrl+alt+u',
          'down-list': 'ctrl+alt+d',
          // `M-{` / `M-}`。⚠️ 与 `⌘.`(秘书)不冲突:那条是 `meta+.`,这两条是 alt+shift+方括号。
          'backward-paragraph': 'alt+shift+[',
          'forward-paragraph': 'alt+shift+]',
          // `C-SPC`。依赖 keySignature 认得空格(见那儿的注释)—— 没有那一行这条存不进去。
          'set-mark': 'ctrl+space',
          // `C-@` —— 同一条 set-mark 的第二个键(⌃⎵ 在 macOS 上常被「切换输入法」吃掉)。
          // 签名是 `ctrl+shift+2`:shift 按着,keySignature 从 code(Digit2)取键,和 `@` 字形无关。
          // `ctrl+shift+num` 这一族没人占;终端层不在这一族的层里,终端里 ⌃@(NUL)照旧原样发给 shell。
          'set-mark-alt': 'ctrl+shift+2',
          // `C-x C-x`(换端)—— **只有前缀路径,没有直接键**,见 EMACS_POINT_ACTIONS 里
          // 它上面那段。空串在这套系统里是正经取值(= 解绑),不是"忘了填"。
          'exchange-point-and-mark': '',
          'mark-paragraph': 'alt+h',
          // `C-M-SPC`。⚠️ macOS 上这一记可能被系统的「选择下一个输入法」先吃掉;代码编辑器里补全框开着时
          // 它归 Monaco(把说明换个地方摆)。
          'mark-sexp': 'ctrl+alt+space',
          // `C-x h`,只有前缀路径。⌘A 是系统的全选,两条不一样:这条光标停在开头,而且留着 mark。
          'mark-whole-buffer': '',
          recenter: 'ctrl+l',
          // `M-r`。底栏里同一记是翻历史(minibuffer-history-search),搜索条开着时是切正则 —— 层各不相同。
          // 终端里 readline 的 M-r 照旧归 shell(TERMINAL_ALT_ACTIONS 没收它)。
          'move-to-window-line-top-bottom': 'alt+r',
          'universal-argument': 'ctrl+u',
          // `C-5` / `C--`:直接敲数字参数,`num` 在这一条上占 0–9(见 digit-arg.ts)。⌥数字归 magit,
          // ⌘数字归标签,只有 ⌃ 这一档空着。别的平台不给:那边 ⌃数字就是切对话标签。
          'digit-argument': 'ctrl+num',
          'negative-argument': 'ctrl+-',
          // ── 杀死环 ────────────────────────────────────────────────────────
          'kill-line': 'ctrl+k',
          'kill-sentence': 'alt+k',
          'kill-sexp': 'ctrl+alt+k',
          'zap-to-char': 'alt+z',
          'kill-region': 'ctrl+w',
          // `M-w`(复制区域)。⌥W 打出 `∑`,同样靠 `code` 回取。
          // 2026-08-15 从 ⌘W 挪过来,⌘W 还给了「关闭标签」。
          'kill-ring-save': 'alt+w',
          // `C-y`。⚠️ kill-ring.ts 的 adoptClipboard 保证它**永远粘得到系统剪贴板里那份** ——
          //    从 Safari 复制一个 URL 回来按 ⌃Y 能粘进去,靠的就是那一句。
          //    ⌘V 已经在 2026-08-15 还给了系统的「粘贴」,所以这条不再是"唯一的救命条款",
          //    但**别删**:它让 kill-ring 和系统剪贴板保持一致,emacs 用户按的就是 ⌃Y。
          yank: 'ctrl+y',
          'yank-pop': 'alt+y',
          'kill-word': 'alt+d',
          // `M-DEL`(往回剪一个词)。**这一条 2026-08-17 之前根本存不进来** —— `backspace`
          // 那时不是合法的键 token,见 PLAIN_KEY 上那段和 EMACS_KILL_ACTIONS 里它的条目。
          // ⚠️ macOS 原生的 ⌥⌫ 也删一个词,但**不进杀死环**;我们接管这一记正是为了 ⌃Y 取得回来。
          'backward-kill-word': 'alt+backspace',
          // `C-M-w`
          'append-next-kill': 'ctrl+alt+w',
          'kill-back-to-indentation': '',
          // ── 就地改字 ──────────────────────────────────────────────────────
          // `C-d`。⚠️ 终端里这是 EOF —— 靠层挡住(这一族够不着 terminal),不是靠这儿。
          'delete-char': 'ctrl+d',
          // `C-t` / `M-t`。⌃T 在 macOS 文本框里本来也是"对调字符",但**只在 Cocoa 原生控件里**;
          // Chromium 的 textarea 不实现它(实测:按下去什么都不发生),所以这条要自己做。
          'transpose-chars': 'ctrl+t',
          'transpose-words': 'alt+t',
          // `M-u` / `M-l` / `M-c`。
          // ⚠️ **这三记里有两记是 dead key,不是普通合字**:⌥U 在 macOS 上是组合变音符 `¨`
          //    (按完在等下一个字母),⌥C 打出 `ç`。合字漏出来是多一个字符,dead key 漏出来是
          //    **进了一个组字态** —— 后者更难看出是我们的锅。渲染层必须吞掉这一记;冒泡末端
          //    还有 alt-glyph-guard 兜底,而 helm / 底栏那两块因为 stopPropagation 够不着它,
          //    2026-08-17 在它们自己的 onKey 末尾各补了一次(见那两个文件)。
          // ⚠️ ⌥U 在 helm 里被 helm 自己的「全不标记」遮蔽 —— 这是一处**具名的**遮蔽,
          //    emacs 里 helm-map 盖住继承来的绑定本来就是常态(`C-h k` 报的是 helm 的命令)。
          'upcase-word': 'alt+u',
          'downcase-word': 'alt+l',
          'capitalize-word': 'alt+c',
          // `C-x C-u` / `C-x C-o` / `C-x C-t`:只有前缀路径,emacs 里就没有单记键。
          'upcase-region': '',
          'downcase-region': '',
          'delete-horizontal-space': 'alt+\\',
          // `M-SPC`。⌥⎵ 在 macOS 上打出一个**不换行空格**(U+00A0),长得和空格一样、搜的时候却对不上 ——
          // 不吞掉的话,并完空白还会多出那么一个。
          'just-one-space': 'alt+space',
          // `M-^`
          'delete-indentation': 'alt+shift+6',
          'delete-blank-lines': '',
          'transpose-lines': '',
          'unfill-paragraph': 'alt+q',
          // `M-/`。打出的是 `÷`,和别的 ⌥ 键一样由字形闸吞掉;终端里归 shell。
          'dabbrev-expand': 'alt+/',
          // `M-%`
          'goto-match-paren': 'alt+shift+5',
          // `C-M-t`。后两条 emacs 里就没有键,走 ⌥M x t s / ⌥M x t p。
          'transpose-sexps': 'ctrl+alt+t',
          'transpose-sentences': '',
          'transpose-paragraphs': '',
          // `C-o`。⚠️ 渲染层必须吞掉这一记:macOS 的文本框和 Monaco 自己都认得 ⌃O,放过去就断开两行。
          'open-line': 'ctrl+o',
          // `C-q`。⌘Q 才是退出;终端里 ⌃Q 是 XON,这一族够不着那一层。
          'quoted-insert': 'ctrl+q',
          // ── 撤销/重做 ─────────────────────────────────────────────────────
          // `C-/`。⚠️ **只在 darwin 上给默认值**:非 mac 上 `mod+/`(= `ctrl+/`)已经是
          // 「切换工作区」(下面 toggle-workspace 那条),`mod+shift+/` 也已经是
          // 「切回上一个项目」——这两条都是早于这两条命令、各自带着完整取舍记录的绑定,
          // 不能为了凑 emacs 的字面对应把它们挤掉。非 darwin 上这两条留空,跟
          // EMACS_POINT/KILL/EDIT_ACTIONS 整族「Alt 是菜单加速键的地盘、Ctrl 组合被
          // 占用就留空,让用户自己在设置里挑」的既有政策一致 —— 不是新例外。
          undo: 'ctrl+/',
          // `C-_` 的字面对应,但真跑起来 `ctrl+shift+-` 在大多数键盘布局上够别扭,
          // `C-?`(= `ctrl+shift+/`)是很多现代 emacs 配置(undo-fu / undo-tree)
          // 实际给 redo 用的键,选它是抄这个更常用的先例,不是抄字面。
          redo: 'ctrl+shift+/',
          // ── 增量搜索 ──────────────────────────────────────────────────────
          // `C-s` / `C-r` / `C-M-s` / `C-M-r`。⌃S 在代码编辑器、草稿纸和输入框里是 swoop,往下逐字找的
          // 那一半就在 ⌃⌥S 上。编辑器的查找框是另一回事,走 ⌘F(monaco.ts)。
          // ⚠️ 它们在**终端层不注册**(layersOf 里那支),所以终端里 ⌃S 照旧是 XOFF。
          'isearch-forward': 'ctrl+s',
          'isearch-backward': 'ctrl+r',
          'isearch-forward-regexp': 'ctrl+alt+s',
          'isearch-backward-regexp': 'ctrl+alt+r'
        }
      : (Object.fromEntries(
          [
            ...EMACS_POINT_ACTIONS,
            ...ARG_ACTIONS,
            ...EMACS_KILL_ACTIONS,
            ...EMACS_EDIT_ACTIONS,
            ...EMACS_UNDO_ACTIONS,
            ...ISEARCH_ACTIONS
          ].map((a) => [a, ''])
        ) as Record<
          EmacsPointAction | ArgAction | EmacsKillAction | EmacsEditAction | EmacsUndoAction | IsearchAction,
          string
        >)),
    // `M-<` / `M->` —— 缓冲区两头跳转,**两个平台都给默认值**(2026-09-14 用户要求补齐;
    // 上面 EMACS_POINT_ACTIONS 那一族其余十二条仍然只在 darwin 上有默认键,这两条是例外,
    // 理由见上面那段注释)。签名是 shift+标点,keySignature 从 `code` 取键(Comma / Period),
    // 所以 `<` 与 `>` 拼得出来 —— 那条路 2026-08-10 修过一次,见 CODE_PUNCT 那段。
    // ⚠️ 与 `jump-back` / `goto-definition`(alt+, / alt+.)**不冲突**:这两条带 shift。
    // ⚠️ 必须写在上面那个 ternary spread **之后**:非 darwin 分支把整族(含这两条)填成了
    //    空串,这两行是显式覆盖,顺序颠倒的话就被空串盖回去了。
    'beginning-of-buffer': 'alt+shift+,',
    'end-of-buffer': 'alt+shift+.',
    // 没有直接键,走 ⌥S w(emacs 的 `M-s w`)。
    'isearch-toggle-word': '',
    // ── minibuffer 的历史环:`M-p` / `M-n` ────────────────────────────────────
    //
    // 2026-08-15 从 ⌘P / ⌘N 挪到 ⌥P / ⌥N(⌥ 接过 Meta 之后这才是 `M-p` / `M-n` 的字面
    // 对应),⌘P 整个还给了「快速打开」。
    // 输入框里同样这两记翻的是发过的话(`composer-history-*`,在下面 `insert-newline` 旁边),对话记录
    // 里是上 / 下一条提问(`prev-prompt` / `next-prompt`)。各层各查各的,不冲突 —— 具名写在
    // panels.test.ts 的跨层共用白名单里。
    // ⚠️ **⌥N 是 macOS 的 dead key**(组合波浪号 `~`):按下去系统会先进组字状态。
    //    渲染层必须 preventDefault 才挡得住,这一条要在真机上验(e2e 的 sendInputEvent
    //    走不到 IME 那条路,测不出来)。挡不住的话退到 `alt+shift+n` 或该层直接用裸 ↑/↓。
    // ⚠️ 非 mac 上不给默认值:那边 Alt 是菜单加速键的地盘,同 emacs 那两族的理由。
    'minibuffer-history-prev': platform === 'darwin' ? 'alt+p' : '',
    'minibuffer-history-next': platform === 'darwin' ? 'alt+n' : '',
    'minibuffer-history-search': platform === 'darwin' ? 'alt+r' : '',
    'open-settings': `${mod}+,`,
    // ⌘/ 是刻意的:全局路由会在 Monaco 收到之前吞掉它,所以编辑器里的「切换注释」
    // 让位给「切换项目」。⌘. 让给秘书(最常按的那个)。
    // 循环是**按标签顺序**的(不是最近使用):MRU 只在两个项目时好用,三个以上就在最近两个
    // 之间弹、其余的键盘到不了。⇧ 反向。
    'toggle-workspace': `${mod}+/`,
    'cycle-project-back': `${mod}+shift+/`,
    // 空串 = **没有直接键**,只能从 leader 的 `p d` 走(`quick-open` 和 helm 那四条也是
    // 这个写法)。这张表是 total 的 —— 不填不是"没有默认值",是编译不过。
    'close-project': '',
    'last-project': '',
    'rename-project': '',
    // 同上:没有直接键,只挂在 leader 的 `p n` / `p o` 上 —— ⌘N 在这个仓库里早就是
    // 「新建文件」(2026-08-16),不能再抢。
    'new-project': '',
    'open-project-folder': '',
    // 同上,只挂在 leader 的 `p T` / `p c` / `p u` 上。**不给直接键是刻意的**:这三条
    // 按下去会真的起一个进程,而 ⌘ 那一片剩下的空位都紧挨着编辑器里高频的那些。
    'run-test': '',
    'run-build': '',
    'run-dev': '',
    'rerun-command': '',
    'stop-command': '',
    'toggle-impl-test': '',
    'toggle-butler': `${mod}+.`,
    // 铺满右侧面板 —— **⌘⌥⇧R,和右侧面板开关(⌘⌥R)差一记 ⇧**。助记是"同一块面板的
    // 两档":R 把它叫出来,加 ⇧ 让它铺满。这一族(`mod+alt+*`)本来就是面板的地盘
    // (panels.ts 的 T / B / L / R),带上 ⇧ 之后签名和那四条都不同,不冲突。
    // ⚠️ `mod+alt+shift+num` 没被占(select-project 是不带 shift 的 `mod+alt+num`)。
    'maximize-preview': `${mod}+alt+shift+r`,
    // 文档全屏阅读 —— **⌘⇧F,和草稿纸的 scratch-fullscreen 同一记**(2026-11-20 用户拍板)。
    // 不是撞键,是分层:F = fullscreen,两处说的都是「铺满」,只是对象不同。草稿层是 context
    // 而且更靠内,纸拿着焦点时 resolveKey 先命中那条;出了纸就是这条(global)。
    // ⚠️ 查过没撞:全仓带 `shift+f` 的默认值只有 scratch-fullscreen 那一条;不选 ⌃⌘F 是因为
    //    那是 macOS 的「窗口全屏」,两个全屏挨着会按串。
    'doc-fullscreen': `${mod}+shift+f`,
    // 这四条是 emacs 的 C-x o / 0 / 1 / 3,没有直接键,走前缀(shared/leader.ts)。
    'other-panel': '',
    'close-panel': '',
    'toggle-maximize': '',
    'open-right-panel': '',
    // ⌥M w ⇥ 和 ⌥M w 加方向键。
    'last-panel': '',
    'panel-left': '',
    'panel-down': '',
    'panel-up': '',
    'panel-right': '',
    // ⌥M w u 和 ⌥M 1–9。
    'layout-undo': '',
    'select-panel': '',
    // 调大小、字号、缩放都**不给直接键**:从连按态里按(⌥M w ] / z x / z f),或者 M-x。
    // 缩放的 ⌘+ / ⌘- / ⌘0 是菜单自己的加速键(main/menu.ts),不归这张表。
    'pane-narrower': '',
    'pane-wider': '',
    'pane-shorter': '',
    'pane-taller': '',
    'font-bigger': '',
    'font-smaller': '',
    'font-reset': '',
    // 主要从 M-x 叫的那几条(store.ts 的 MX_COMMANDS):直接键、主路径都不给。
    'pick-skin': '',
    'next-skin': '',
    'prev-skin': '',
    'toggle-dark': '',
    'toggle-word-wrap': '',
    'rename-chat': '',
    'stop-answer': '',
    'mute-attention': '',
    'open-plugin-panel': '',
    'zoom-in': '',
    'zoom-out': '',
    'zoom-reset': '',
    'font-transient': '',
    'zoom-transient': '',
    'select-tab': `${mod}+num`,
    // 不占直接键:焦点在右侧时 ⌘1–9 说的就是右侧那排(shared/focus-tabs.ts),别处走 ⌥M v 1–9。
    // 用户自己绑的照旧认,编号也照旧跟着亮。
    'select-right-tab': '',
    // 右侧标签的「关 / 重开」——**⌃⇧W / ⌃⇧T**。焦点在右侧时 ⌘W / ⌘⇧T 说的就是它们;这两记
    // 不看焦点,人在输入框里也关得掉右侧那枚。
    //
    // ⚠️ **为什么不是 ⌃W**:`ctrl+w`
    //    是 `kill-region`(⌃W 剪掉选中那段)。两者签名会一模一样,而这一族是 `global`、
    //    kill 那族是 `context` —— global 走 before-input-event,**抢在渲染层之前**,于是在
    //    输入框里选中一段按 ⌃W 关掉的会是右侧标签。那正是 store.ts 那条历史 bug
    //    (kill-ring-save 当年在 ⌘W 上,被路由吞掉后落进 NSMenu 关掉整扇窗)的翻版。
    //    ⌥⌘W 同样不行,它是 menu.ts 的 CLOSE_WINDOW_ACCELERATOR。
    //
    // 于是多一记 shift,而这一记 shift 换来一条说得出口的规则:
    //   **⌃+字母 = emacs 的文本编辑,⌃⇧+字母 = 右侧标签。**
    'close-right-tab': 'ctrl+shift+w',
    // ⚠️ **非 mac 上不是 ⌃⇧T**,这不是手滑:那边 `mod` = ctrl,于是会话族的 `reopen-tab`
    //    (`${mod}+shift+t`)**本身就是** ⌃⇧T —— 两条会字面撞上(panels.test.ts 那条
    //    「跨层共用签名的只有具名的那几条」当场就红了)。退到 ⌃⇧U:u = undo,和这一族的
    //    前缀路径 `v u` 是同一个助记,而且仍在 ⌃⇧+字母 这一族里。
    //    mac 上没有这个问题(会话族在 ⌘ 那边),所以那边保留和 ⇧⌘T 对称的 ⌃⇧T。
    'reopen-right-tab': platform === 'darwin' ? 'ctrl+shift+t' : 'ctrl+shift+u',
    // 另外三条**只给前缀键**(`v n` / `v l` / `v h`,见 leader.ts),默认不占直接键。空串在
    // 这套系统里是正经取值(= 解绑),不是"忘了填" —— 同 exchange-point-and-mark。
    // 理由:这三条的会话族对应物(⌘T / ⌃⇧Tab 那种)已经把手指最先想到的位置用掉了,而再往
    // 下摸到的 ⌃⇧N / ⌃⇧L / ⌃⇧H 三记都是"能按但不会有人记得"的档 —— 与其铺三条没人按的
    // 默认键(还要各自去核一遍冲突),不如留空:想要的人在 设置→快捷键 里录一记就有。
    'new-right-tab': '',
    'next-right-tab': '',
    'prev-right-tab': '',
    // 项目标签(1 = 日常, 2.. = 标签顺序)。mod+num 归对话 / 右侧标签,
    // mod+alt+num 空着;`${mod}` 而不是写死 meta —— 非 mac 上 Win+Alt+数字 是系统任务栏
    // 快捷键,before-input-event 收不到。
    // ⚠️ 它带 meta,所以和让给 magit 的裸 `alt+num` **不冲突**(magit 那侧判 `!e.metaKey`)。
    'select-project': `${mod}+alt+num`,
    'cycle-mode': 'shift+tab',
    send: 'enter',
    // `C-j`。⚠️ **只在 darwin 上给默认值**:非 mac 上 `avy-jump` 已经占了 `mod+j`
    // (= `ctrl+j`,上面的 `${mod}+j` 那条)—— 这条字面上想要的正是裸 `ctrl+j`,
    // 撞上了。跟 undo/redo 撞 toggle-workspace/cycle-project-back 是同一处境、同一个
    // 政策:早到的绑定不为了凑字面对应让路,非 darwin 上留空,用户自己在设置里挑。
    // darwin 上不冲突——avy-jump 那边是 `meta+j`(⌘J),这条走的是裸 Ctrl。
    'insert-newline': platform === 'darwin' ? 'ctrl+j' : '',
    // `M-;` / `C-M-\`。非 mac 留空,理由同上面那几族(Alt 是菜单加速键的地盘)。
    'comment-line': platform === 'darwin' ? 'alt+;' : '',
    'indent-region': platform === 'darwin' ? 'ctrl+alt+\\' : '',
    // 多光标用的是 multiple-cursors 的 `C->` `C-<` `C-S-c`。⚠️ ⌃⇧+字母 归右侧标签(见 close-right-tab),
    // C 是唯一的例外:它只在编辑器层活着,右侧标签那几条没有一条叫 C。
    'mark-next-like-this': platform === 'darwin' ? 'ctrl+shift+.' : '',
    'mark-previous-like-this': platform === 'darwin' ? 'ctrl+shift+,' : '',
    'mark-all-like-this': '',
    'edit-lines': platform === 'darwin' ? 'ctrl+shift+c' : '',
    'beginning-of-defun': platform === 'darwin' ? 'ctrl+alt+a' : '',
    'end-of-defun': platform === 'darwin' ? 'ctrl+alt+e' : '',
    'mark-defun': platform === 'darwin' ? 'ctrl+alt+h' : '',
    // 从这儿往下,到换命名写法、挪行那几条,都没有单独的键:走 ⌥M x 底下的,或者只从 M-x 叫。
    'expand-region': '',
    'contract-region': '',
    'fold-toggle': '',
    'fold-all': '',
    'unfold-all': '',
    'sort-lines': '',
    'reverse-region': '',
    'delete-duplicate-lines': '',
    'duplicate-line': '',
    'delete-trailing-whitespace': '',
    'json-pretty-print': '',
    'count-words': '',
    ...(Object.fromEntries(TEXT_ACTIONS.map((a) => [a, ''])) as Record<TextAction, string>),
    // 输入框里翻发过的话,`M-p` / `M-n`。和 minibuffer 那一对同键不同层;⌥N 是死键那件事、
    // 非 mac 上不给默认值的理由,也都同那一处。
    'composer-history-prev': platform === 'darwin' ? 'alt+p' : '',
    'composer-history-next': platform === 'darwin' ? 'alt+n' : '',
    'save-file': `${mod}+s`,
    // C-x C-w / C-x v l,同样只走前缀。
    'write-file': '',
    'file-history': '',
    // **⌘N 新建文件**(2026-08-16)。macOS 上「新建」恒是这一记,而本仓的应用菜单里
    // 压根没有「文件」那一档(main/menu.ts 只排了 app / 编辑 / 显示 / 窗口),所以 ⌘N
    // 此前是**完全空着**的 —— 不用从谁手里要。
    //
    // ⚠️ 它是 context 类、只在 `editor` 层活着:焦点不在编辑器里时主进程压根不路由,
    //    ⌘N 原样放行。所以这一条**不会**把别处的 ⌘N 吃掉(今天别处也没有 ⌘N)。
    // ⚠️ 非 mac 上是 `ctrl+n`。那边 emacs 那一族整族默认不绑(见上面那支空串),
    //    所以不会和 `previous-line`/`next-line` 撞;mac 上 ⌃N 是 next-line、⌘N 是这条,
    //    两记差一个修饰键,互不相干。
    'new-file': `${mod}+n`,
    // 定位当前文件**不占直接键**,只走前缀键 ⌥M f t:VSCode 自己也没给 Reveal in Explorer
    // 默认键,而 ⌘ 那一层剩下的空位都比它更值钱。
    'reveal-in-tree': '',
    // 当前文件那几条只走前缀键的 `f` 组和 ⌥M c i。
    'copy-path': '',
    'copy-path-relative': '',
    'copy-path-line': '',
    'copy-path-relative-line': '',
    'copy-path-name': '',
    'copy-path-line-column': '',
    'copy-path-dir': '',
    'copy-file': '',
    'reveal-in-finder': '',
    'rename-file': '',
    'delete-file': '',
    'send-to-chat': '',
    // `C-M-%`。5 上面那个字符就是 %,签名按主键 5 记。
    'query-replace': platform === 'darwin' ? 'ctrl+alt+shift+5' : '',
    // 书签三条只走前缀键的 ⌃X r 组。
    'bookmark-set': '',
    'bookmark-jump': '',
    'bookmark-list': '',
    // 链接、跑文件、查词、改字符串只走前缀键的 ⌥M x 组。
    'link-open': '',
    'link-copy': '',
    'link-open-at-point': '',
    'link-copy-at-point': '',
    'link-open-many': '',
    'link-open-all': '',
    'quickrun': '',
    'look-up-word': '',
    'string-edit': '',
    'open-externally': '',
    // 会话翻页(emacs 的 C-v / M-v)。
    // ⚠️ **上一屏 2026-08-15 从 ⌘V 改成了 ⌥V** —— ⌥ 接过 Meta 之后 `M-v` 字面就是 ⌥V,
    //    而 ⌘V 整个还给了系统的「粘贴」。(⌘V 让位是 2026-08-14 那一轮里最重的一笔,
    //    现在还回去了;更早还试过 ⌃⇧V,那是 ⌥V 被"粘贴类习惯"占着时的退路,也不需要了。)
    // ⚠️ ⌥V 在 macOS 上打出 `√`,签名靠 keySignature 从 `code` 回取。
    // 非 mac 上 Ctrl+V / Ctrl+Shift+V 都是粘贴(后者是「粘为纯文本」),所以那边默认走 Alt。
    'page-down': platform === 'darwin' ? 'ctrl+v' : 'alt+v',
    'page-up': platform === 'darwin' ? 'alt+v' : 'alt+shift+v'
  }
}
