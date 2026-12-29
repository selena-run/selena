// Bridge contract fragments: the small system/misc namespaces of window.api that have
// no domain of their own — browser, clipboard, notify, store, images, background,
// skills, audit, auth. See ./index.ts.

import type { AuditEntry, ImageInput, ImageRef } from '../agent'
import type { BuildStamp } from '../build-stamp'
import type { ClaudeHomeMigrationReport, ClaudeHomeStatus } from '../claude-home'
import type { NavTarget } from '../nav'
import type { LoadedState, PersistedState, TabLogDelta } from '../store'

/** An installed application that can open http(s) URLs (macOS only today). */
export interface OpenWithApp {
  /** Opaque id — a bundle id, or `custom:<path>` for a user-picked .app. Only ids that
   *  main itself produced are accepted by `openWith`; the renderer can never name a path. */
  id: string
  name: string
}

/** 交给系统打开的网址最长这么多字,再长主进程不认(main/open-with.ts)。渲染层要先看一眼才知道该怎么说:那条通道没有回音。 */
export const MAX_EXTERNAL_URL = 2000

/** 查词的结果。`unsupported` = 这个系统没有自带的词典。 */
export type LookUpResult = 'ok' | 'not-a-word' | 'unsupported' | 'failed'

/** Opening links. `open` = Selena's built-in hardened window; `openExternal` = OS default
 *  handler; `apps`/`openWith` = the right-click「用其他程序打开」list (macOS only). */
export interface BrowserApi {
  open: (url: string) => void
  /** Hand the URL to the OS default handler (http/https/mailto only). */
  openExternal: (url: string) => void
  /** Apps that can open http(s). Empty array on non-macOS (menu item hides itself). */
  apps: () => Promise<OpenWithApp[]>
  /** Open with one of `apps()`'s ids, or the literal `'choose'` to pop a native picker
   *  (the picked app is remembered and shows up in `apps()` next time). False = refused. */
  openWith: (url: string, appId: string) => Promise<boolean>
  /** 在系统自带的词典里查一个词。只收一个词,地址由主进程拼(main/dictionary.ts)。 */
  lookUpWord: (word: string) => Promise<LookUpResult>
}

/**
 * 剪贴板一次最多读这么多字(约 1 MB),再长就截断。理由在主进程那头(main/system-ipc.ts)。
 * 渲染层也要知道它:自己刚写出去的一段读回来可能只剩开头,那不是别处复制的。
 */
export const CLIPBOARD_READ_MAX = 1_000_000

/** Read/write the system clipboard via the main process (robust in the sandbox). */
export interface ClipboardApi {
  writeText: (text: string) => void
  /**
   * 读系统剪贴板。
   *
   * ⚠️ 它是 `⌃Y`(yank)那条**硬不变式**的落点:从别的应用复制的东西,⌃Y 也要粘得到 ——
   * 而它之所以粘得到,是因为每次粘之前都先读一次这里、和杀死环的头对一下
   * (renderer/emacs/kill-ring.ts 的 adoptClipboard)。
   * (2026-08-14 到 08-15 之间 ⌘V 让位给了「上一屏」,那时 ⌃Y 是唯一的粘贴路;
   *  ⌘V 还回去之后这条降了一级,但没作废。)
   */
  readText: () => Promise<string>
  /**
   * 剪贴板此刻是不是**一张纯图片**?是就把它读成 PNG,不是给 `null`。
   *
   * 服务的是 `⌃Y` 的另一半(2026-08-16):⇧⌘4 截个图、或者从网页上拷一张图,回 Selena
   * 按 ⌃Y 应当和 ⌘V 一样把图贴进输入框。在这之前 ⌃Y 只认文本 —— 剪贴板里是图时它
   * 会**默默粘出环里那条旧文字**,那是个没有报错的坏法(人刚截的图凭空消失了)。
   *
   * ⚠️ 「纯」是判据的一部分,不是修辞:同时有文本时一律返回 `null`。从网页拷一段带图的
   *    富文本,macOS 会**同时**给出 TIFF flavor,而人要的是那段字。Chromium 的
   *    `clipboardData.files`(= ⌘V 那条路)也是这么判的,两条路的行为必须一致。
   *
   * 判断放在主进程做,所以渲染层一次 IPC 就能问出"这一记 ⌃Y 该粘图还是粘字"。
   */
  readImage: () => Promise<ClipboardImage | null>
}

/** 从剪贴板读出来的一张图。`dataBase64` 是 PNG 字节的 base64(IPC 传不了 Buffer)。 */
export interface ClipboardImage {
  mediaType: string
  dataBase64: string
}

/** 渲染层的诊断出口。目前只有一件事:把 ErrorBoundary 抓到的渲染异常送进主进程那份
 *  **有界**的崩溃日志(设计文档 P1-6)。渲染层自己没有耐久存储,不送就只剩
 *  一句 console —— 而目标用户根本打不开 console。 */
export interface DiagApi {
  reportRendererError: (area: string, detail: string) => void
  /**
   * 「我现在跑的是哪一份源码」(`out/build-stamp.json`,见 shared/build-stamp.ts)。
   *
   * ⚠️ `null` 是**有意义的回答**,不是"没拿到":它表示这个产物根本不是 `npm run build`
   *    打的。调用方必须把这一档如实显示出来,不能和"有戳但没 git"合并成一句。
   */
  buildStamp: () => Promise<BuildStamp | null>
}

/** Show a system notification (e.g. a long task finished while backgrounded). */
export interface NotifyApi {
  /**
   * 弹一张系统横幅。`target` = **点开它之后人落在哪儿**(见 shared/nav.ts)——
   * 主进程发的那些通知在自己那边直接传 target,这条是给渲染层自己发的那类(轮结束)用的。
   *
   * 没有更精确去处时显式写 `{ kind: 'app' }`(只把窗口叫到前台)。刻意做成必填:通知只会
   * 越加越多,而"加了一条却忘了说它点开去哪"没有任何报错,只表现为"点了没反应"。
   */
  show: (title: string, body: string | undefined, target: NavTarget, eventKey?: string) => void
  /** Set the dock/taskbar unread badge (macOS/Linux). 0 clears it. */
  setBadge: (count: number) => void
  /**
   * **轴 A**:「这条记录我不想看了」→ 只把它还挂在系统通知中心里的横幅撤掉,**不改事件状态**。
   *
   * 两个调用点:🔔 里删掉一条、点「全部清空」。
   * ⚠️ 删除也要撤,而且**只调它** —— 记录都没了还留着一张横幅就是个孤儿(点它跳向一条已经
   * 不存在的通知);但删除不该动事件状态:你删掉一条「会议要开始了」的记录,会议并不会因此
   * 不开(见 store.ts 的 `AppNotification.acked`)。幂等,横幅早就不在了也没关系。
   */
  dismiss: (eventKey: string) => void
  /**
   * **轴 B**:「**这件事我回应了**」。main 收到会一次做三件,这也是它和 `dismiss` 的全部区别:
   *   ① 撤掉它的系统横幅(和 `dismiss` 重合的那一件);
   *   ② 从此不再为这件事弹横幅(一小时静音期,见 notify.ts 的 `BANNER_ACK_MUTE_MS`);
   *   ③ 秘书「需要你关注」里对应那条降级 —— 沉底、不抢屏、不再计入 ✦ 角标。
   *
   * ⚠️ **别拿它当删除用**:acked 的记录留在 🔔 里可回溯,条目也照常留在抽屉里等你办。
   * 也别因为"看起来 dismiss 更轻"就在 ack 的场合发 dismiss —— 后两件会静默不发生,
   * 表现是"我点掉了 🔔 那条,✦ 那个红点还亮着"。
   */
  ackHere: (eventKey: string) => void
  /**
   * 用户点了某张系统横幅 → 同一件事的其它出口标成已响应(载荷 = eventKey)。返回退订函数。
   *
   * 这是「点掉一个别处跟着暗」的入口。窗口关着时点的那些会在 `ready()` 之后补投,
   * 所以**必须在 `ready()` 之前挂上**(同 `onGoto` 那条纪律,理由一模一样)。
   */
  onAck: (callback: (eventKey: string) => void) => () => void
  /**
   * 这扇窗在系统层面转成前台(true)/ 后台(false)。返回退订函数。
   *
   * 和 `document.hasFocus()` 的差别只在一处:焦点在子 view(预览 / 秘书)里时,页面读到 false,
   * 这里仍是 true。横幅的「人看不看得见」取两者之「或」(见 renderer/prompt-banner.ts 文件头)。
   * 转后台那一下也是「失焦补叫」的触发点。只推变化,不推初值以外的快照 —— 页面每次载入完
   * 主进程会补推一次当时的状态(main/window-active.ts)。
   */
  onWindowActive: (callback: (active: boolean) => void) => () => void
  /**
   * 用户点了某张横幅 → 界面该切到哪儿。返回退订函数。
   *
   * 载荷已在主进程过过 `isNavTarget`,但渲染层**再验一次**(同 usePanels 对 panelId 的做法):
   * 跨进程的载荷不该因为"上一跳验过了"就免验。
   */
  onGoto: (callback: (target: NavTarget) => void) => () => void
  /**
   * 「这边挂好监听了」。**必须在 `onGoto` 之后调** —— 窗口关着时点的那一跳存在主进程的
   * pending 里,等这一声才补投;顺序反了就补投给一个还没有监听的页面,那一跳静默消失。
   */
  ready: () => void
}

/**
 * 关整扇窗之前那句确认 —— **主进程发问、渲染层作答**。
 *
 * 为什么要跨进程绕这一圈,而不是主进程自己 `dialog.showMessageBox`:那是一扇系统面板
 * (Electron 图标、系统按钮),和 Selena 自己的界面完全两套皮。2026-08-16 之前正是那样,
 * 用户看到的是「测试过程中关闭窗口会有系统弹窗」。现在这句话由界面自己说。
 *
 * ⚠️ 三条通道缺一不可,**`showing` 尤其不能省**:主进程发完问就在等,而"渲染层挂了/白屏了"
 *    和"人还没决定"在它那边长得一模一样。`showing` 是那声「框已经在屏幕上了」——
 *    收到它才把兜底计时器撤掉;超时收不到就退回原生框(见 main/index.ts 的 close 守卫)。
 *    没有这一声的话,渲染层一崩,这扇窗就成了**关不掉也问不出来**的死窗。
 */
export interface CloseGuardApi {
  /**
   * 主进程在问「真要关掉整扇窗吗」。回调里把确认框挂上,然后**立刻**调 `showing()`。
   * 正文是主进程拼好的(2026-11-11 起带计数、按平台写后果,同 ⌘Q 那句),界面原样画。
   */
  onAsk: (callback: (q: CloseAsk) => void) => () => void
  /** 「框已经在屏幕上了」。挂上之后立刻调 —— 迟到就等于渲染层没响应,主进程会退回原生框。 */
  showing: () => void
  /** 人按了。true = 关掉整扇窗,false = 取消。 */
  answer: (confirmed: boolean) => void
  /**
   * 这份文档里**此刻有几个输入框带着没发出去的东西** —— ⌘Q 那句确认要数它(main/quit-guard.ts)。
   *
   * 草稿只住在渲染层(App 的 draftsRef / 秘书面板自己的 state),不落盘;主进程不问就不知道。
   * 走**推**不走**问**:退出那一刻主进程同步读自己记着的数,不 invoke、不等渲染层 —— 渲染层
   * 挂死或者根本没窗口时,退出也绝不会卡在一个等不到的回答上。代价是只在**数变了**时报一次,
   * 所以调用方要在挂载时先报一次初值(重载之后旧数才会被盖掉)。
   *
   * `source` 分开记,不合成一个数:主窗口和秘书 view 是两份文档,但谁也不能保证哪天同一份
   * 文档里不会同时挂着两种输入框 —— 合成一个数,后报的就会盖掉先报的。
   */
  reportDrafts: (source: DraftSource, count: number) => void
  /**
   * ⌘Q 那句「退出 Selena?」—— 和关窗那句同一个形状(发问 → showing → answer),由主进程的
   * `askQuitWithFallback`(main/quit-guard.ts)驱动。`detail` 是主进程拼好的正文(带计数),
   * 界面原样显示,不自己再数一遍。`quitShowing` 迟到(1.5s)主进程就撤掉这边、退回原生框。
   */
  onQuitAsk: (callback: (q: QuitAsk) => void) => () => void
  /** 主进程撤框(退回原生框了 / 系统要关机)。 */
  onQuitDismiss: (callback: () => void) => () => void
  quitShowing: () => void
  /** true = 退出,false = 取消。 */
  quitAnswer: (confirmed: boolean) => void
}

/** ⌘Q 确认框的内容。主进程拼好,界面只管画。 */
export interface QuitAsk {
  message: string
  detail: string
}

/** 关窗确认框的内容(main/quit-guard.ts 的 planCloseConfirm)。`ok` = 确认那颗按钮的字。 */
export interface CloseAsk {
  message: string
  detail: string
  ok: string
}

/** 草稿上报的来源。主进程按 (webContents, source) 分桶,见 main/quit-guard.ts 的 noteDraftCount。 */
export type DraftSource = 'chat' | 'butler'

/** Persisted app state (tabs, per-tab settings + resumable session, appearance prefs, …). */
export interface StoreApi {
  /** Read persisted state on launch (safe defaults if none/corrupt); each tab carries its chat log
   *  (assembled by main from tab-cold/). */
  load: () => Promise<LoadedState>
  /** Persist the settings/tab-metadata blob plus the chat logs that changed since the last save
   *  (one message on purpose — see TabLogDelta). Fire-and-forget; the main process debounces writes. */
  save: (state: PersistedState, logs: TabLogDelta[]) => void
}

/** Chat image sidecar store — persists pasted images so restored conversations render them. */
export interface ImagesApi {
  /**
   * Persist pasted images to the content-addressed store. Resolves a ref per input
   * slot (null when unsupported/invalid); the renderer stores the id in the log so a
   * restored conversation re-renders the thumbnail via selena-img:.
   */
  save: (images: ImageInput[]) => Promise<(ImageRef | null)[]>
}

/** Background wallpaper — the app's optional whole-window background image. */
export interface BackgroundApi {
  /**
   * Pick an image via the OS dialog and persist it to the content-addressed store.
   * Resolves the image ref (whose id the renderer stores + paints behind the panes),
   * or null if the user canceled or the file was unreadable/unsupported/too large.
   */
  pick: () => Promise<ImageRef | null>
}

/**
 * Skills —— 用户自己丢进 skills-plugin 的技能 + 她自己沉淀的那些。两批**同一个形状**
 * (`LearnedSkill`),列表组件才能共用一份渲染;区别只在 `learned` 那批多一档 'pending'。
 *
 * 除 `learned`/`approve`/`remove` 三个(它们专属 learned-skills)之外,其余方法都作用于
 * 用户自己的 `skills-plugin/skills/`。写入类的调用成功后,main 会顺手让全部活会话(秘书 +
 * 主对话)重读一遍技能目录(P1(c))——这里的返回值不用等那件事,它是 fire-and-forget。
 */
export interface SkillsApi {
  /** 结构化列出用户自己的技能(读 SKILL.md frontmatter)。恒 status:'active'。 */
  list: () => Promise<LearnedSkill[]>
  /** 新建或改写一份(同名即改写——不必先查存在与否)。`slug` 在 main 里校验,不信任这里传的串。 */
  write: (slug: string, description: string, body: string) => Promise<{ ok: boolean; reason?: string }>
  /** 删掉一份用户自己的技能(连同附带素材文件)。 */
  removeUser: (slug: string) => Promise<{ ok: boolean }>
  /**
   * 从本机一个目录导入一份技能——**没有 zip 那一半**(仓库里没有 zip/tar 库,为这一个入口
   * 引依赖不划算;目录导入已覆盖"从别处复制一份进来"的主诉求)。目录选择框由 main 自己弹,
   * 这里不传路径。`reason:'canceled'` = 用户在选择框里点了取消。
   */
  import: () => Promise<{ ok: boolean; slug?: string; reason?: string }>
  /** 她沉淀的技能(已批准的 + 等你过目的草稿)。 */
  learned: () => Promise<LearnedSkill[]>
  /** 「用起来」:把草稿挪进会被加载的目录,并让在跑的秘书会话立刻重读。 */
  approve: (slug: string) => Promise<{ ok: boolean }>
  /** 删掉一份沉淀技能(草稿或已批准的)。 */
  remove: (slug: string) => Promise<{ ok: boolean }>
  /**
   * 对齐社区 `npx skills add owner/repo --skill <name>` 的约定——「查找」一个 GitHub 仓库里
   * 所有的 SKILL.md(一个仓库可能挂多个技能),把 slug/说明/正文都解析好返回,不落盘。
   * `repoRef` 接受 `owner/repo`、`owner/repo@branch`,或完整 GitHub URL。
   */
  githubDiscover: (repoRef: string) => Promise<{ ok: true; skills: GithubSkillCandidate[] } | { ok: false; reason: string }>
  /**
   * 把「查找」里勾选的候选**整目录**装进去(SKILL.md + 同目录的 bin/assets/schemas/… 全部附件)。
   * 同名 slug 已存在的**跳过**——不覆盖用户已经改过的同名技能;下载中途失败的那份整份不装。
   */
  githubInstall: (candidates: GithubSkillCandidate[]) => Promise<GithubInstallReport>
}

/** 「从 GitHub 安装」查找到的一条候选(main/skills-github.ts 的对外形状)。 */
export interface GithubSkillCandidate {
  /** 仓库里的路径,如 `skills/frontend-design/SKILL.md`——纯展示用。 */
  path: string
  slug: string
  description: string
  body: string
  /** 技能在仓库里的目录前缀(根目录技能是空串);安装时按它圈定要下哪些文件。 */
  dir: string
  owner: string
  repo: string
  /** 已解析好的分支(用户没写就是默认分支)。 */
  branch: string
  /** 这份技能一共几个文件(含 SKILL.md)——装之前就让用户看见要下多少东西。 */
  fileCount: number
  /** 这份技能一共多少字节。 */
  byteCount: number
}

/** 装完一批的报告。**失败必须可见**:没装上的逐条给归因,装上的给实际落盘的文件数。 */
export interface GithubInstallReport {
  added: string[]
  /** 同名已存在,没动它。 */
  skipped: string[]
  failed: Array<{ slug: string; reason: string }>
  /** slug → 实际落了几个文件 / 多少字节。 */
  installed: Record<string, { files: number; bytes: number }>
}

/** 一份沉淀技能(main/learned-skills.ts 的对外形状)。 */
export interface LearnedSkill {
  slug: string
  description: string
  status: 'active' | 'pending'
  body: string
}

/** Read-only audit log of tool-permission decisions (§4.2). */
export interface AuditApi {
  list: () => Promise<AuditEntry[]>
}

/** Proactive login precheck (heuristic — real auth is proven on the first turn). */
export interface AuthApi {
  precheck: () => Promise<{ likelyLoggedIn: boolean }>
  /**
   * 登录框里给人拿去自己终端里跑的那条命令 —— 主进程说了算(它知道 Selena 自带的那份 `claude`
   * 二进制在哪,设计文档 §3.P2,也知道 Selena 自己的 `CLAUDE_CONFIG_DIR`)。
   * 渲染层不该自己拼一个裸 `claude auth login`:登的是另一份配置,Selena 读不到。
   */
  loginCommand: () => Promise<string>
  /**
   * 刚重新登录过 —— 把认证挂掉期间那些会话拆掉,让下一轮拿新凭据重开。
   *
   * 为什么必须有:登录写的是磁盘上的凭据,而**活着的 CLI 子进程是拿旧的那份起来的**,
   * 不换一个的话发下一句照样是同一句「OAuth session expired」。主对话拆了不心疼(下一轮
   * 带 `resume=<sessionId>` 重建,上下文由 SDK 那边接回来);秘书那段会丢上下文,所以
   * main 只在**真撞上过**认证失败时才拆(见 claude-auth.ts 的那一格标志)。
   *
   * 返回拆了几段,给调用方决定要不要说话。
   */
  relogin: () => Promise<{ restarted: number; butlerRestarted: boolean }>
  /**
   * 「系统那份 `~/.claude` 里还躺着多少旧会话」—— **只读**,随便调。
   *
   * 为什么这条存在:P2 把配置根钉死成 `<userData>/claude-home`(设计文档
   * §3.P2),而**老历史没有跟着搬** —— 表现是历史侧栏只剩升级之后新建的那几段,且没有任何
   * 报错(`listSessions` 如实回了"新根里就这几段")。2026-09-03 实地抓到一次,还被误诊成
   * 「换成网关账号把历史弄丢了」。判据与搬家范围见 `main/claude-home-migrate.ts` 顶注。
   */
  claudeHomePlan: () => Promise<ClaudeHomeStatus>
  /**
   * 真的搬(`projects/` + `file-history/` + `history.jsonl`,同名一律不覆盖)。
   *
   * ⚠️ **必须由人点了「确定」才调** —— 它会动盘,而且 `~/.claude` 那侧的东西会真的少掉
   *    (他在终端里直接跑 `claude` 的历史也一并进 Selena;这是用户知情后选的方案)。
   */
  claudeHomeMigrate: () => Promise<ClaudeHomeMigrationReport>
}
