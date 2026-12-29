// Bridge contract fragment: the `harness` namespace of window.api. See ./index.ts.
//
// 执行面(harness)= 一台跑 agent 回合的引擎/位置的描述。renderer 只拿纯值(Harness /
// HarnessCaps,都可 clone 过 contextBridge),据 caps 决定 UI 显什么(§5.1 #3);driver 留在 main。

import type { Harness, HarnessCaps, HarnessDirListing, HarnessPatch, ProvisionVmSpec } from '../harness'
import type { ProjectList } from '../project'
import type { NodeVersionReport, SdkInstallAnswer, UpstreamReport } from '../harness-version'
import type { EngineDetect, EngineInstall, EngineLogin, EngineLoginRun, NodeEngineAnswer } from '../engine-detect'

/**
 * 「把项目绑到某台引擎」的结果 —— 刻意**不是**裸 `ProjectList | null`。
 *
 * 因为这条操作真会失败,而且失败的理由只有 main 侧知道(那台引擎起不起来、这个项目的文件在谁的
 * 机器上、沙箱根是什么)。裸 null 的时代,设置页只能瞎猜一句「登记不了」;而真实的失败是
 * 「日常工作台得留在本机」这种**得原样说给人听**的事。见 `projects.ts:setProjectHarness`。
 */
export interface HarnessBindOutcome {
  /** 成功 → 新的项目列表;失败 → null,且**绑定一个字节都没改**(fail closed)。 */
  projects: ProjectList | null
  /** 失败原因(人话,直接显示)。成功时不带。 */
  reason?: string
  /**
   * 拒的原因是「不知道该把它搬回本机哪儿」—— UI 该做的是让人挑一个父目录(`pickLocalParent`),
   * 再带 `localDest` 重来一次。没有这一位,那条 `reason` 只是一句死路。
   */
  needsLocalDest?: boolean
  /**
   * 成功且**换了工作目录**时的新路径(远程引擎的沙箱根之下,或切回本机时的本机位置)。
   *
   * ⚠️ 这条只说「登记项换到哪了」。**文件搬没搬看 `filesMoved`** —— B5 之前这里永远是「没搬」,
   * 现在是人在账单上选的:搬了就有 `filesMoved.ok`,选了「只换绑定」就没有这个字段。
   */
  movedTo?: string
  /**
   * 「这一下会动到已有东西,先问一句」——`projects` 为 null 且**绑定一个字节都没改**。
   * UI 必须把这份账显示出来,人点了确认才允许再调一次(`confirmMigration: true`)。
   */
  needsConfirm?: SessionMigrationAsk
  /** 会话迁移真的做完之后的账(只在这次确实搬了会话记录时带)。 */
  migrated?: SessionMigrationDone
  /**
   * 命令历史(`~/.claude/history.jsonl`)里指向旧目录的行**跟着改了多少**(B5.1)。
   * 只在真改了行、或者没改成的时候带 —— 0 行是常态,不值得占一句话。
   */
  historyFixed?: HistoryFixDone
  /** 项目文件真的搬完之后的账(只在这次带了 `moveFiles: true` 时有;失败时 `ok:false` + `error`)。 */
  filesMoved?: TreeMoveDone
  /**
   * 换了工作目录(`movedTo`)却**一个文件都没搬**时,这一句说**为什么**。UI 必须把它接在
   * 「这次只换了绑定」后面 —— 单独那半句话是本次最典型的困惑源。
   *
   * 为什么它不能只靠 `needsConfirm.tree.blocked`:那句解释只活在**确认账单**里,而源目录
   * 根本不存在时账单压根不弹(`treeHasContent` 为假 ⇒ 一次调用直通到底),于是那条原因永远
   * 到不了人眼前。2026-08-25 现场:一句「工作目录换成了 …,这次只换了绑定,文件没动」,
   * 下文全无,而真相是本机那个源目录从来没被创建过。
   */
  bindOnly?: string
  /**
   * 搬完之后**源目录还在**(默认不删,见 tree-migrate.ts 文件头)。UI 据此显示那颗
   * 「删掉源目录」按钮 —— 路径原样写在按钮旁边,不许省略成「原目录」。
   */
  sourceLeftAt?: string
}

/**
 * 换引擎会动到已有会话时,**动手前**摆给人看的那份账(「用户确定」这一步)。
 *
 * 为什么非问不可:切引擎会连项目的工作目录一起搬,而 CLI 的会话仓库是**按 cwd 分目录**的 ——
 * 目录一换,这个项目过去说的话就全落在一个没人指向的目录里(历史侧栏空掉、手机端会话数变 0)。
 * 所以要么搬,要么明说不搬;而搬这件事会**改写记录里的路径**,那是不可逆的,必须由人点头。
 */
export interface SessionMigrationAsk {
  /** 旧工作目录 → 新工作目录。 */
  from: string
  to: string
  /** 有多少条历史会话(顶层 jsonl 数)。 */
  sessions: number
  /** 连子目录一起,一共多少个文件会被搬(memory / 工具输出存档都算)。 */
  files: number
  /** 这个项目有没有攒下 `memory/`(长期记忆)—— 它丢了最安静,值得单独说一句。 */
  hasMemory: boolean
  /** 当前引擎名 → 目标引擎名(给人看的)。 */
  fromEngine: string
  toEngine: string
  /**
   * 两台引擎是不是**同一种运行时**。false = 搬不了(会话记录格式不通用,§设计文档三轴模型的
   * 运行时轴),那些会话会留在原处 —— UI 得把这句说出来,而不是让人以为它们会跟过去。
   */
  sameRuntime: boolean
  /**
   * 这次换引擎**跨了机器**吗(两端有任意一边不在本机)。
   *
   * true ⇒ 上面那 `sessions` 条历史**不搬也不删**,留在原引擎上(§5.5 拍板)。理由:B4.5 之后
   * 远程项目的历史是走 RPC 去那台机器读的,把宿主 `~/.claude/projects/<slug>` 搬到一个没人指向的
   * 新 slug 纯粹是可见性损失 —— 切回来就再也看不到了。UI 必须说「留在原引擎,切回来还能看到」,
   * 而不是那句「会跟着搬」。
   */
  crossMachine: boolean
  /**
   * 这次要动的**项目文件**那笔账(没有 = 这次不动文件,比如只是修一条错绑定)。
   * 和会话那笔是两笔独立的账:会话记录在 `~/.claude/projects/`,项目文件在 `dir` 下面。
   */
  tree?: TreeMoveAsk
}

/**
 * 换引擎时**项目文件**那笔账(B5 / §5.2)——「要搬多少东西、搬去哪、什么不搬」。
 *
 * 这是 B5 的全部意义所在:B5 之前只换登记项,UI 上那句「注意文件不会跟着搬,原来目录里的东西
 * 还在原处」就是那个缺口的墓碑。现在换成:摆出这份账,人自己选「搬过去」还是「只换绑定」。
 */
export interface TreeMoveAsk {
  /** `in` = 本机 → 那台引擎;`out` = 那台引擎 → 本机;`local` = 都在本机(只换目录)。 */
  direction: 'in' | 'out' | 'local'
  /** 从哪搬到哪(完整路径,**必须原样显示** —— 这两个路径是人判断「对不对」的唯一依据)。 */
  from: string
  to: string
  /** 会搬走的普通文件数 / 字节数。 */
  files: number
  bytes: number
  /** 被排除规则挡掉的文件数 / 字节数(「省了多少」)。 */
  exFiles: number
  exBytes: number
  /** 真的命中了的排除目录名(规则里写了但树里没有的不列)。 */
  exDirs: string[]
  /** 符号链接数(会原样带过去,不跟随)。 */
  links: number
  /** 上面这些数字只是**下限**(扫描撞到深度/条目上限了)。 */
  truncated: boolean
  /** 生效的排除规则(照原样显示 —— 人得能看出 `.git` 不在里面)。 */
  exclude: string[]
  /**
   * 源路径**根本不存在**(不是"空目录",是没有这个目录)。
   *
   * 和 `files === 0` 刻意分开:两者对"能不能搬"是同一个答案,但对**人**不是 —— 「空目录」
   * 读作"我知道它在,里面没东西",而「不存在」读作"上一次切换把 dir 改成了一个没人创建过的
   * 路径"(2026-08-25 那次就是后者)。这个区别是 {@link HarnessBindOutcome.bindOnly} 那句
   * 话唯一的信息来源。
   */
  srcMissing?: boolean
  /**
   * 非空 = 这次**搬不了**,原因在这句话里(目标目录已经有东西 / 那台机器问不出来 / 承载不支持)。
   * UI 这时只该给「只换绑定,文件我自己弄」那一颗按钮 —— 而不是把「搬过去」画成灰色让人猜。
   */
  blocked?: string
  /**
   * 非空 = 「只换绑定」这条路**这次走不通**,原因在这句话里。
   *
   * 只有一种情形:你自己选的文件夹(`opened`)要绑到远程引擎,而那台机器上的落点是空的 ——
   * 换了绑定不搬文件,等于让这个项目指着一个空目录,之后每一句话都在空仓库里跑。这正是 B5 之前
   * 那条硬拒(「那台引擎看不到它」)所保护的东西,现在保留成一句话 + 只留「搬过去」那颗按钮。
   *
   * `blocked` 和它**同时**非空 = 死路(比如 VM 根本没起来):两句都得显示,一颗按钮都不给。
   */
  bindOnlyBreaks?: string
}

/** 项目文件搬完之后的账。`ok: false` 时 `error` 是人话(直接显示)。 */
export interface TreeMoveDone {
  ok: boolean
  /** 落地之后**重新数目标端**得到的文件数(不是 tar 自己报的)。 */
  files: number
  bytes: number
  /** 失败原因(人话)。 */
  error?: string
  /** tar / ssh 的原始 stderr(截断)。失败时是唯一线索 —— 折叠起来给,但别丢。 */
  stderr?: string
}

/** 迁移做完的账。`kept`/`failed` 不为 0 时 UI 必须让人看见(不是所有东西都过去了)。 */
export interface SessionMigrationDone {
  /** 真的搬过去的文件数。 */
  moved: number
  /** 其中被改写了路径的(`.jsonl` 会话记录 / `.md` 记忆文档)。 */
  rewritten: number
  /** 目标已有同名文件、没敢覆盖,留在原处的。 */
  kept: number
  /** 搬失败的(权限/磁盘)。 */
  failed: number
}

/**
 * 命令历史修补完之后的账(B5.1)。`~/.claude/history.jsonl` 是**全局共享**的一份文件,
 * 里面每行按绝对路径记着"这条命令属于哪个项目" —— 换了目录不改,归属就永久错了。
 *
 * `unparsed`/`error` 不为 0/空时**必须让人看见**:那意味着有几行命令历史没跟着走。
 */
export interface HistoryFixDone {
  /** 一共过了多少行(空行不算)。 */
  lines: number
  /** 真的改到新目录的行数。 */
  changed: number
  /** `JSON.parse` 不过、原样留着的行数。 */
  unparsed: number
  /** 非空 = 这次没改成(读不出来 / 写不下去)。 */
  error?: string
}

// ── B5b:项目文件里写死的旧绝对路径 ──────────────────────────────────────────────

/**
 * 一个候选文件该怎么处理(判据住在 `main/path-rewrite.ts:classifyForRewrite`,**只看路径**)。
 *
 * · `auto`   默认勾上:`.md` 文档、`.claude/` `.vscode/` `.idea/` 里的配置。这些文件里的绝对
 *            路径**就是**"指向这个项目"的意思,搬了不改一定是错的;改错的代价只有一行字。
 * · `ask`    列出来、默认不勾:`.json`/`.yml`/`.sh` 这类。同一份文件里的绝对路径完全可能指的是
 *            别人(挂载源、系统路径),得人看一眼。
 * · `manual` 列出来、**不给一键改**:源码。里面的绝对路径改一个字符就是改行为(测试基线、
 *            fixture、硬编码常量)—— 但也绝不能不告诉他有。
 */
export type PathRefClass = 'auto' | 'ask' | 'manual'

/** 一个还在提旧路径的文件。 */
export interface PathRefFile {
  /** 项目相对路径。 */
  path: string
  cls: PathRefClass
  /** 命中数 —— **用改写用的同一条边界判据数出来的**,不是搜索返回的行数(见 `pathRefRegex`)。 */
  hits: number
  /** 前几条命中行(证据,不是全部)。 */
  lines: { line: number; text: string }[]
}

/** 扫描结果。`files: []` = 扫过了、干净的;整条 `null`(见 `scanPathRefs`)= 这件事没得做。 */
export interface PathRefScan {
  /** 旧路径(**界面上要原样写出来**:人得看见到底在把什么换成什么)。 */
  from: string
  /** 新路径。 */
  to: string
  files: PathRefFile[]
  /** 撞到了搜索/读取上限 —— 列出来的是真的,但**不一定是全部**。这句必须显示。 */
  truncated: boolean
  /** 整件事做不了时的人话原因(此时 `files` 恒空)。 */
  error?: string
}

/** 一个文件的改写结果。 */
export interface PathRewriteDone {
  path: string
  ok: boolean
  /** 真的换掉了几处。`ok` 但为 0 = 扫完之后引用已经不在了(据实说,不算失败)。 */
  replaced: number
  /** `ok: false` 时的人话原因。 */
  reason?: string
}

/**
 * 「列一台远程引擎上的目录」的结果 —— 同 `HarnessBindOutcome`,**刻意不是**裸 `listing | null`。
 *
 * 因为这条会失败,而且失败的理由只有 main 侧知道(那台引擎起不起来、这个路径在不在它的沙箱里)。
 * 而它的失败**必须看得见**:一棵空目录树和一句「问不出来」在屏幕上长得一样,但前者会让人得出
 * 「那台机器上什么都没有」的错结论,然后手输一个路径去撞沙箱闸。
 */
export interface HarnessDirOutcome {
  /** 成功 → 这一页;失败 → null。 */
  listing: HarnessDirListing | null
  /** 失败原因(人话,直接显示)。成功时不带。 */
  reason?: string
}

/**
 * 增 / 改 / 删一台引擎的结果 —— 同 `HarnessBindOutcome`,**刻意不是** `boolean`。
 *
 * 三件事必须一次带回来:
 *  · `error` 是**人话**(「本地端口 8790 被『Colima 执行节点』占了,换一个」),直接显示。
 *    这些拒绝理由只有 main 侧知道(它才看得见整张表和所有项目绑定),UI 编不出来。
 *  · `harnesses` 成功失败**都带**:成功时省一次 `list()` 往返;失败时让页面回到**真实现状** ——
 *    删失败却把那条从列表里划掉,是比不报错更糟的一种错。
 *  · `blockedBy` 是「删不掉」那条闸的证据(§3.1):还绑在这台引擎上的项目。只说一句「还有项目
 *    绑着」等于让人自己去一个个项目上翻。
 */
export interface HarnessMutateOutcome {
  ok: boolean
  /** 失败原因(人话,直接显示)。成功时不带。 */
  error?: string
  /** 这一刻盘上那张表(成功=写完之后,失败=一个字节都没动的现状)。 */
  harnesses: Harness[]
  /** 删不掉时:还绑在它上面的项目。给名字是为了能直接说出是哪几个。 */
  blockedBy?: Array<{ id: string; name: string }>
}

/**
 * 「这台引擎现在够得着吗」—— 工具条最左那颗连接灯(§6.2)。
 *
 * 为什么单开一条而不复用 `caps` / `listDir`:caps 是**静态声明**(driver 自己说它能干什么),
 * 和"此刻连不连得上"无关;`listDir` 会把节点叫起来(推 bundle、起 ssh、等 health,首次十几秒)。
 * 而这颗灯要答的恰恰是「我现在点下去会不会转圈」——它自己转十几秒就把问题变成了答案。
 *
 * 所以分两档,由 `connect` 这一位选:
 *  · 缺席/false = **只读缓存**,零副作用。灯是「连着」/「还没连」,不是「连不上」。
 *  · true = 真去连一次(人按了「连一下试试」)。这一次可能很慢,UI 得有个「正在…」。
 */
export interface HarnessProbe {
  /** 本机引擎 —— 它就是这个进程,没有"连不连"这件事(`live` 恒 true)。 */
  local: boolean
  /** 控制面手里有一条活着的连接(隧道建着 + 节点报过 health)。 */
  live: boolean
  /** 它自己报的沙箱根(只有 live 才有;远程项目的目录必须落其内)。 */
  cwdRoot: string | null
  /** `connect: true` 那次没连上时的原因(人话,直接显示)。 */
  reason?: string
}

/**
 * colima 向导的五步(方案 §3.4)。**每一步都是独立、幂等、可重跑的一条 IPC** —— 刻意不做成
 * 「按一下,全自动跑完」。
 *
 * 因为这几步的失败率不低而且原因五花八门(brew 没装、磁盘不够、镜像下不来、VPN 掐了网、
 * 端口撞了、浏览器授权超时),一条大命令跑到一半失败之后,人唯一能做的就是**再按一次**,
 * 而前面已经成功的部分要么白跑十分钟(拉镜像),要么被重跑搞出新状态。分开之后,失败只需要
 * 重跑那一步。
 *
 *  · `tooling`  —— 只读探测:工具装了没、这个 profile 的 VM 什么状态、宿主 ssh-agent 里有 key 吗
 *  · `vm`       —— `colima start`(分钟级,输出流式回来)
 *  · `runtime`  —— VM 里装 node / Claude CLI / 执行节点依赖,顺带把 apt 和 npm 指到国内源
 *  · `auth`     —— VM 内 `claude auth login`:先拿 URL、人去 mac 浏览器授权、再把 code 粘回来(只有 Claude 节点有这一步)
 *  · `node`     —— 推 bundle + 起隧道 + 等 health(复用运行时那条 `ensureColimaNode`)
 *
 * ⚠️ 这个 union 的字面顺序只是给人读的,**人按按钮的真实顺序在渲染层的 `PROVISION_STEPS`**
 *    (settings.tsx)。两处都按 tooling → vm → runtime → auth → node 排,改一处就得改另一处。
 *
 * ⚠️ `runtime` 是 2026-08-25 补的,**顺序在 `node` 之前**。原来只有四步,而 `colima start` 建出来的
 *    是一台空 Ubuntu —— 于是 `node` 报「没有 Claude 凭据」、`auth` 报 `claude: command not found`,
 *    两条都是「VM 里什么都没装」的下游症状。`default` 那台能用是因为当初手工装过(P0b),不是
 *    向导做的。加这一步之前,这个向导建不出一台能用的引擎。
 *
 * ⚠️ `auth` 排在 `node` **前面**(同日改)。补了 `runtime` 之后 `auth` 的 `command not found` 好了,
 *    但 `node` 的「没有 Claude 凭据」还在 —— 因为那个报错的原因从来不是"什么都没装",而是
 *    **两步的依赖方向被排反了**:`node` 硬依赖 `auth` 的产出(`.credentials.json`),`auth` 却不
 *    依赖 `node` 的任何东西(它只裸 ssh 跑一条 CLI)。原来的补法是让 UI 事后提示「你该先跑后面
 *    那步」,于是向导按顺序把人领进一个必然失败的步骤,再指回去 —— 而提示里的编号和界面上的
 *    对不上,人在两步之间绕圈。顺序摆对之后那段提示只剩一个用途:接住**跳着点**的人。
 */
export type ProvisionStep = 'tooling' | 'vm' | 'runtime' | 'auth' | 'node'

/**
 * 建 VM 时的规格。**定义搬到了 `shared/harness.ts`** —— 它从 2026-08-25 起也是磁盘上的
 * 一格(`Harness.vmSpec`),两处各写一份迟早差字段。这里原样 re-export,老 import 不用改。
 */
export type { ProvisionVmSpec } from '../harness'

/** 第 ① 步探到的工具链现状。四格都可能是「没有」,而**它们的意义各不相同**(见各字段)。 */
export interface ProvisionTooling {
  /** `colima --version` 的第一行;null = 没装(整条路走不了)。 */
  colima: string | null
  /**
   * `limactl --version`;null = **能起 VM 但连不上** —— B2 那套 ssh 坐标
   * (`~/.colima/_lima/<实例>/ssh.config`)是 lima 写的,少了它引擎起来也没人够得着。
   */
  limactl: string | null
  /** `docker --version`;null **不影响 Selena**(我们在 VM 里跑 node,不跑容器)。UI 要明说它可选。 */
  docker: string | null
  /** `colima list` 里这个 profile 的状态(`Running` / `Stopped` / …);null = 这个 profile 还不存在。 */
  vmStatus: string | null
  /**
   * 这台 VM **现在实际是多少**(从 `colima list --json` 的 cpus/memory/disk 换算)。
   * 缺席 = profile 还不存在,或者这个 colima 不认 `--json`。
   *
   * 为什么它和 `Harness.vmSpec` 两格都要有,不是二选一:
   *  · 这一格是**现状**,权威在 colima —— 人完全可能在终端 `colima start --cpu 8` 改过,
   *    Selena 的记录不会知道。
   *  · `Harness.vmSpec` 是**意图**(人在表单里填的、还没建/要改成的那份)。VM 还不存在时
   *    只有意图,而这正是向导的主场景。
   * 拿现状去盖意图 = 人刚填的 32G 被一次探测抹掉;拿意图当现状显示 = 表单骗人(这台
   * `default` 实际 30G,而表单默认写 60)。所以两格并存,UI 把差异**明说**出来。
   */
  vmSpec?: ProvisionVmSpec
  /**
   * 宿主 `ssh-add -l` 里有几把 key。**`-1` 不是 0**:-1 = agent 连不上/问不出来,0 = agent 在但空的。
   *
   * 为什么这一格值得占位:`-A` 只转发**已经在 agent 里**的 key(§3.3.1 坑①)。是 0 的话,
   * VM 里 git 一定认证失败,而那个报错长得像网络问题。Selena 替不了用户 `ssh-add`(要 passphrase),
   * 所以只能在这里先说一句。
   */
  agentKeys: number
  /** 缺东西时那行该自己跑的命令(`brew install colima lima`)。**Selena 不代跑**:它改系统、要网络。 */
  installHint?: string
}

/** `harness:delete-moved-source` 的结果。没有待删的源、或删除本身失败,都落在 `error` 里。 */
export interface DeleteMovedSourceResult {
  ok: boolean
  error?: string
}

/**
 * 向导任一步的结果。**`command` 和 `output` 无论成功失败都带**,这是刻意的:
 *
 * 这几步的失败原因只存在于工具自己的输出里。把它折叠成一句「建不起来」等于把唯一的线索扔了,
 * 而人接下来要做的第一件事恰好就是「把那条命令抄到终端里自己跑一遍」—— 所以 `command` 得是
 * **能直接粘的一行**,`output` 得是**原样**的(只剥了终端转义、按 16KB 截断并注明)。
 */
export interface ProvisionResult {
  ok: boolean
  /** 这一步真正执行的那条命令(可直接复制到终端)。内部步骤(③)给的是等价说明。 */
  command: string
  /** 那条命令的真实输出,stdout/stderr 合流(`colima start` 把进度写 stderr、结论写 stdout)。 */
  output: string
  /** 失败原因(人话,直接显示)。成功时不带。 */
  reason?: string
  /** 只有第 ① 步带。 */
  tooling?: ProvisionTooling
  /** 只有第 ③ 步成功时带:节点自己报的沙箱根(远程项目的目录必须落其内)。 */
  cwdRoot?: string | null
  /**
   * 只有 `provisionAuthStart` 成功时带:要人在 **mac 浏览器**里打开的那个授权地址。
   *
   * 回调落在 `platform.claude.com`(实测)⇒ VM 不需要浏览器、不需要入站端口、不需要再开一条
   * 端口转发。所以这一步的形状就是「我给你 URL,你把 code 粘回来」,而不是本机常见的自动跳转。
   */
  authUrl?: string
  /** 只有 `provisionAuthStatus` 带:`claude auth status` 的解析结果(这是向导的验收闸)。 */
  authStatus?: { loggedIn: boolean; authMethod: string }
}

/** 向导某一步的实时输出(第 ② 步是分钟级的,不流式就只剩一个转圈)。 */
export interface ProvisionLogEvent {
  harnessId: string
  step: ProvisionStep
  chunk: string
}

export interface HarnessApi {
  /** 有哪些执行面(项目绑定选择器、设置页清单用)。目前只有内建本机 Claude 一台。 */
  list: () => Promise<Harness[]>
  /**
   * 某台 harness 的控制能力矩阵 —— UI 据它降级(§5.1 #3:不许写死「总是显示回退/改写/思考面板」)。
   * 不传 id = 内建本机 Claude(全绿)。未知/未实现的 harness 安全回落到本机能力,绝不抛给页面。
   */
  caps: (harnessId?: string) => Promise<HarnessCaps>
  /**
   * 把一个项目绑到一台 harness,写进 projects.json(main 独占)。绑到内建 'local' 会把该字段抹掉
   * (unset==local 是唯一真相,json 里不留默认值)。
   *
   * ★ 绑到**远程**引擎时,main 会连项目的工作目录一起搬进那台引擎的沙箱根 —— 不搬就等于绑了一条
   * 注定被节点拒掉的 cwd(见 HarnessBindOutcome)。所以这条是 async 的**真异步**:要先把那台引擎
   * 叫起来、问出它的沙箱根,才知道往哪搬。失败时 `projects` 为 null 且带 `reason`(照原文显示)。
   *
   * ★★ **两段式**:目录一搬,这个项目已有的会话就落在一个没人指向的仓库目录里(CLI 按 cwd 分目录),
   * 而项目文件更是实打实要跨机器搬的东西。所以当**真有东西要动**时,第一次调用**什么都不改**,
   * 只回一份 `needsConfirm` 账单(会话那笔 + 项目文件那笔);UI 把它显示给人,人点头后带
   * `confirmMigration: true` 再调一次,那一次才真的改绑定 + 搬。空项目走不到这一步。
   *
   * ★★★ `moveFiles` **默认 false**,和 `confirmMigration` 同一条纪律:忘了传的后果是「只换了
   * 绑定」(看得见、可补救),而不是「悄悄搬了 20GB」(不可撤销)。账单上那两颗按钮就是它:
   * 「搬过去(N 个文件)」= true,「只换绑定,文件我自己弄」= 省略。
   */
  setForProject: (
    projectId: string,
    harnessId: string,
    confirmMigration?: boolean,
    opts?: {
      /** 真把项目文件搬过去(默认 false = 只换登记项)。 */
      moveFiles?: boolean
      /** 覆盖默认排除规则(单段目录名;`.git` 无论怎么传都不会被排掉)。 */
      exclude?: string[]
      /**
       * 从远程搬回本机、而这个项目**没有老家**(`originDir` 不在)时,把它落到哪个**父目录**下 ——
       * 由 `pickLocalParent` 挑。缺了就拒(不去猜一个 userData 里的路径把人的仓库埋掉)。
       */
      localDest?: string
    }
  ) => Promise<HarnessBindOutcome>
  /**
   * 挑一个**本机父目录**(系统文件选择器)。取消 → null。原本只为「把远程项目搬回本机」
   * 当落点这一件事开的,现在还给「新建项目卡」的存放目录、以及设置里的默认存放目录复用 ——
   * 三处要的都只是一个路径,`title` 让对话框的措辞对上各自的场景(省略 = 搬迁那句老词)。
   *
   * 为什么不复用 `project.open`:那一条会**顺手登记一个新项目**,而这里要的只是一个路径 ——
   * 用它就会在项目列表里多出一个指向空目录的僵尸项。
   */
  pickLocalParent: (title?: string) => Promise<string | null>
  /**
   * 删掉**上一次搬迁留下的源目录**(那颗独立的按钮)。没有待删的源 → `ok:false` + 原因。
   *
   * ⚠️ 渲染层**给不了路径**,只能说「删掉这个项目那次搬迁的源」—— 路径由 main 从它自己那份
   *    「刚搬完」的记忆里取(见 main/tree-migrate.ts)。这是刻意的:一颗能删任意路径的 IPC
   *    等于把 `rm -rf` 的参数交给了渲染进程。
   */
  deleteMovedSource: (projectId: string) => Promise<DeleteMovedSourceResult>
  /**
   * 搬完之后扫一遍:这个项目**自己的文件里**还有谁在提旧的绝对路径(B5b / §5.3)。**只看不改。**
   *
   * `null` 的意思是「这件事现在没得做」—— 没搬过、Selena 重启过、或者项目的文件够不着。和
   * 「扫过了、干净的」(`files: []`)是两回事:后者可以说"没有需要改的",前者只能整块不出现。
   *
   * ⚠️ 渲染层**给不了 from/to**(同 `deleteMovedSource` 的纪律):换的是哪条路径由 main 从它
   *    自己那份「刚搬完」的记忆里取。一条能收任意 from/to 的接口等于开了个"把这个项目里所有
   *    X 换成 Y"的通用改写口。
   */
  scanPathRefs: (projectId: string) => Promise<PathRefScan | null>
  /**
   * 真改这几个文件(勾选之后那一下)。逐个文件独立:一个失败不影响其余,每个都回一条结果。
   *
   * `cls` 是 `manual`(源码)的文件在这里会被**再拦一次** —— 界面上的复选框不给源码打勾,但一道
   * 只长在界面上的闸不算闸。
   */
  rewritePathRefs: (projectId: string, files: string[]) => Promise<PathRewriteDone[]>
  /**
   * 登记一个**在执行节点上**的项目:`dir` 是那台机器/VM 里的绝对路径,宿主上不存在(§8 代码跟着
   * 执行面走)。解析新的项目列表;路径空/非绝对、或 harnessId 不是已知的**远程** harness 时返回 null。
   *
   * 为什么不用 `project.open`:那条走系统文件选择器 + realpath,要求目录在本机真实存在。
   */
  addRemoteProject: (dir: string, harnessId: string, name?: string) => Promise<ProjectList | null>
  /**
   * 列一台**远程**引擎上的目录 —— 新建/打开一个跑在它上面的项目时,要挑的目录在**那台机器上**,
   * 系统文件选择器帮不上(§8 代码跟着执行面走)。`dir` 省略 = 从它的沙箱根那一页开始。
   *
   * 天花板是沙箱根(节点侧硬闸):根之外的目录列不出来 —— 也不该列,那种 cwd 每一句话都会被拒。
   * 第一次调用可能**很慢**(要把执行节点叫起来:推 bundle、起隧道、等 health),UI 得有个「正在…」。
   */
  listDir: (harnessId: string, dir?: string) => Promise<HarnessDirOutcome>
  /**
   * 建一台节点(设置→连接→节点的「＋新建节点」)。入参过 `coerceHarness`,不合法一律拒并说
   * 拒在哪一格(id 形状 / 名字空 / 远程却没说怎么连 / 本地端口撞了)。
   *
   * ⚠️ 这条只**登记一条记录**,不去起 VM、不装节点 —— 那是 colima 向导的事(方案 §3.4 / B4)。
   *    所以新建完一台 colima 引擎,它能不能真跑起来取决于那个 profile 的 VM 存不存在。
   */
  create: (input: Partial<Harness>) => Promise<HarnessMutateOutcome>
  /** 改一台引擎。身份三件套(id/runtime/location)改不了,见 `HarnessPatch`。 */
  update: (id: string, patch: HarnessPatch) => Promise<HarnessMutateOutcome>
  /**
   * 删一台引擎。三道闸(§3.1):内建的删不了、还有项目绑在它上面 → 拒并回 `blockedBy`、
   * 它是默认引擎 → 先指定另一台。
   *
   * ⚠️ 删的只是**这条记录**:VM 本身(`colima delete`)和那台机器上的项目文件、会话历史
   *    一个字节都不动 —— 那是不可逆的破坏性操作,不该藏在一条设置页按钮后面。
   */
  remove: (id: string) => Promise<HarnessMutateOutcome>
  /**
   * 这台引擎现在够得着吗(见 {@link HarnessProbe})。`connect` 缺席 = 只读缓存、零副作用;
   * `true` = 真去连一次(**可能十几秒**,只在人显式按了那颗按钮时传)。
   */
  probe: (id: string, connect?: boolean) => Promise<HarnessProbe>

  // ── 版本检测(设计文档)───────────────────
  //
  // 两格刻意是**两条 IPC**,不是一条回两个结果:第一格读节点本地文件(毫秒),第二格要出网
  // (实测 1.1~1.9s)。合成一条的话,每次打开设置页都得等那趟网络才看得见第一格。

  //
  // ★ 那两条查的都带 `ifLive`,而且**展开卡片时的那一趟必须传 true**:默认路径(`ifLive`
  //   缺席)在引擎没起来时会去 `ensureColimaNode` —— 那是**开一台 VM**,分钟级。把「我点开
  //   了设置页看看」变成「我启动了一台虚拟机」是这个功能最不该付的代价。人按下「检查」那颗
  //   按钮时才不传,那一次他要的就是答案,十几秒也认(同 `probe` 的 `connect`)。

  /**
   * 本机上某种引擎的 CLI 找不找得到、版本够不够(多引擎 R3)。`null` = 这个引擎不需要检测
   * (Claude Code 随包附带)或不认识这个 runtime。不抛:失败就是 `broken` 那一档,话在里面。
   */
  detectEngine: (runtime: string) => Promise<EngineDetect | null>
  /**
   * 把这个引擎的本体装进 Selena 自己的目录(描述表 `selfInstall` 的那些)。**立刻回**,进度问下一条。
   * `null` = 这个引擎不由 Selena 装。
   */
  engineInstall: (runtime: string) => Promise<EngineInstall | null>
  /** 进行中 / 最近一次的安装;这次启动以来没装过 → null。 */
  engineInstallState: (runtime: string) => Promise<EngineInstall | null>
  /** 这个引擎的 CLI 自己登录了没有(§4.7)。`null` = 这个引擎没有自己的登录(或不认识)。不抛。 */
  engineLogin: (runtime: string) => Promise<EngineLogin | null>
  /**
   * 弹应用内终端跑这个引擎的登录命令,终端结束 / 关掉后回来(带重新问过的状态)。命令只在主进程里拼。
   * `null` = 这个引擎没有自己的登录。不抛。
   */
  engineLoginRun: (runtime: string) => Promise<EngineLoginRun | null>
  /**
   * 执行节点上那个引擎(Codex)装没装、登没登录、装到哪一步。`ifLive` = 节点没连着就不去叫它
   * (规矩同下面那两条版本检查)。Claude Code 的记录不走这里。不抛。
   */
  nodeEngine: (harnessId: string, ifLive?: boolean) => Promise<NodeEngineAnswer>
  /** 让那台机器装(或升到)最新版。**立刻回**,进度再问上一条。 */
  nodeEngineInstall: (harnessId: string) => Promise<NodeEngineAnswer>
  /** 弹应用内终端,在那台机器上跑这个引擎的登录命令(设备码)。`null` = 这条记录不是执行节点上的外部引擎。 */
  nodeEngineLogin: (harnessId: string) => Promise<EngineLoginRun | null>
  /** ① 这台节点和控制面对得上吗。带原始读数,排查要看的是数本身。 */
  versionCheck: (harnessId: string, ifLive?: boolean) => Promise<NodeVersionReport>
  /**
   * ② 它的 registry 上有没有更新的。
   *
   * ⚠️ 要先拿到 ① 的 `node.sdkOnDisk` 再调这条 —— 第二格比的是**节点装的** vs
   *    **节点的 registry**,控制面装了什么跟它无关。
   */
  versionUpstream: (harnessId: string, nodeSdk: string | null, ifLive?: boolean) => Promise<UpstreamReport>
  /**
   * ③ 让那台节点把 SDK 装到 `version`。**立刻回**,npm 在节点后台跑,用 ④ 轮进度。
   *
   * ⚠️ `version` 必须来自 ①② 的结论(`behind.control` / `upgradable.latest`),
   *    不是输入框。main 和节点两侧各有一道 `isExactVersion` 兜底,但那是防线不是来源。
   */
  versionInstall: (harnessId: string, version: string) => Promise<SdkInstallAnswer>
  /** ④ 轮进度。`{ ok: true, state: null }` = 节点上没有记录(重启过),**不是**失败。 */
  versionInstallStatus: (harnessId: string) => Promise<SdkInstallAnswer>

  // ── colima 向导(§3.4 / B4)。四步各一条,见 {@link ProvisionStep} ────────────────

  /**
   * ① 只读探测:工具链 + 这台引擎那个 profile 的 VM 状态 + 宿主 agent 里的 key 数。什么都不改。
   *
   * ★ 四步全部只收 `harnessId`,profile 一律由 main 从那条记录的 `transport` 里取 —— **不让渲染层
   *   传 profile**。让它传的下场是「向导把 `selena-b` 那台 VM 建好了,而引擎记录里写的是
   *   `selena-c`」:向导四步全绿,一发话却连不上,而两个名字在界面上从来不并排出现过。
   */
  provisionTooling: (harnessId: string) => Promise<ProvisionResult>
  /**
   * ② `colima start -p <profile>`。**幂等**(已 Running 就是 no-op),但首次要下镜像,
   * **可能十几分钟** —— UI 必须订 `onProvisionLog` 把进度显出来。
   */
  provisionVm: (harnessId: string, spec: ProvisionVmSpec) => Promise<ProvisionResult>
  /**
   * ③ VM 里装运行时:node(国内镜像下 tarball)、Claude CLI、执行节点的依赖,顺带把 apt 和 npm
   * 指到国内源。**幂等**——每一段先探再装,重跑只补上次没装完的那截。
   *
   * ⚠️ 这一步是 2026-08-25 补的。在它之前,`colima start` 建出来的空 Ubuntu 直接进 ④ 会报
   *    「没有 Claude 凭据」、进 ⑤ 会报 `claude: command not found` —— 向导根本建不出一台能用的引擎。
   */
  provisionRuntime: (harnessId: string) => Promise<ProvisionResult>
  /**
   * ④ 装执行节点(复用运行时那条 `ensureColimaNode`,不是另一套)。
   *
   * ⚠️ VM 里还没有 Claude 凭据时**这一步就该失败** —— 那不是 bug,第 ⑤ 步就是去解决它。
   *    所以 UI 在 `reason` 里看到凭据字样时,该做的是先走 ⑤ 再回来重跑 ④,而不是报「装不上」。
   */
  provisionNode: (harnessId: string) => Promise<ProvisionResult>
  /**
   * ⑤a VM 内起 `claude auth login --claudeai`,拿回 `authUrl` 让人在 **mac 浏览器**里授权。
   *
   * 那个 ssh 子进程会**留在 main 里等着**(有 5 分钟 TTL),因为下一步要往它的 stdin 里粘 code。
   * 再调一次会先把上一条杀掉:两条 login 抢同一个 `~/.claude/` 只会换出一句看不懂的失败。
   */
  provisionAuthStart: (harnessId: string) => Promise<ProvisionResult>
  /** ④b 把浏览器给的 code 交给那条在等的进程。输出里那份**回显的 code 会被抹掉**才回来。 */
  provisionAuthCode: (harnessId: string, code: string) => Promise<ProvisionResult>
  /**
   * ④c 验收:`claude auth status`。**`ok` 为 true 才算这台引擎建完了。**
   *
   * 它刻意**不**顺手试「能不能真答出一句话」—— 那要花一次真实回合(实测 7s / $0.04)并记进
   * 用户的套餐窗口。真说话由人自己在项目里发第一句。
   */
  provisionAuthStatus: (harnessId: string) => Promise<ProvisionResult>
  /** 取消这台在途的授权会话(向导关掉/切走时调,幂等)。别在系统里留一条等着粘 code 的 ssh。 */
  provisionAuthCancel: (harnessId: string) => Promise<void>
  /** 订某一步的实时输出。返回退订函数(**组件卸载必须调** —— 不然向导开一次多一个监听)。 */
  onProvisionLog: (cb: (e: ProvisionLogEvent) => void) => () => void
}
