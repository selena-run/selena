// ─────────────────────────────────────────────────────────────────────────────
// 宿主执行通道的**词汇表** —— VM 里的 agent 请这台 mac 跑一条命令,结果回给她。
// 纯类型 + 常量 + 纯函数,零依赖:控制面(main)、执行节点(纯 Node bundle)、渲染层都能引。
// ─────────────────────────────────────────────────────────────────────────────
//
// 施工方案在仓库根 设计文档。这里只记**为什么这些字段长这样**:
//
// ── 为什么放 shared 而不是 transport.ts ──────────────────────────────────────────
// transport.ts 已经 `import type { SessionConfig } from './driver'`,而 driver.ts 的
// `SessionHandlers` 现在要长出 `requestHostExec` —— 类型放 transport 里就成了环。放在这个
// 叶子文件上,三方(driver 契约 / wire 协议 / 权限卡文案)引同一份形状,不会各写一份然后漂。
//
// ── 传的是**任意命令行**,不是命令 id(方案 §6.0)────────────────────────────────
// 排查过程天然即兴(e2e 红了要单跑某个探针、要带环境变量重跑一次),白名单等于要求人提前
// 枚举所有可能的排查步骤。而白名单在这里连隔离价值都没有 —— `npm run e2e` 跑的就是她自己
// 刚写的那份代码(方案 §7:开了这条通道,「agent 在沙箱里」这条收益归零)。
// 所以守卫是:**复用 isRedlineBash 挡手滑 + 权限卡显示命令全文 + 日志留全文**,不是白名单。
//
// ⚠️ `command` 全程 UNTRUSTED。它从 VM 里的模型嘴里出来,一路原样进权限卡给人看 ——
//    唯一真正的边界是**人看完整条命令再点头**,别在任何一层偷偷改写/截断它(截断会让人在
//    看不全的情况下批准,那比不显示更糟)。

/**
 * 一条审计**给人看的那一面**(2026-09-17)。
 *
 * 审计行本身(`audit(line)` 的 line)是一根为日志写的机器串:`[host-exec] 免确认(…):cmd`。
 * 它进会话时间线时长得像一句普通灰字状态话,而这几件事的性质是"**在这台机器上发生了一件有
 * 权限含义的事**" —— 用户 2026-09-17 指着截图问的就是这个落差。
 *
 * 于是给 audit 配一个可选的第二参数:同一件事,拆成「一句人话 + 几个字段」。渲染层拿它画一张
 * 金色的小卡(`noticeKind: 'guard'`),`line` 照旧进日志。
 *
 * ⚠️ 只有**进不去运行卡**的那几件事配得上它:判定(红线/名单/拒绝/自检/同步失败)、免确认、
 *    以及带 why 的那次开始。状态类(退出码/转后台/同步完成)走 host-exec.ts 的 `trace`,
 *    理由见那儿。
 */
export interface HostAuditGuard {
  /** 一句人话,卡片顶条:「这次没有问你 · 此类免问」。 */
  what: string
  /** 卡片下半的字段行,按给的顺序画。`v` 走等宽 —— 里面是命令和路径。 */
  meta?: { k: string; v: string }[]
  /**
   * 轻重。缺席 = `info`(金)。**和 `guard` 这个类别正交**:一次被拦下的红线是 guard+info,
   * 一次同步失败是 guard+error —— 卡片形状不变,描边跟着这个值走。
   */
  level?: 'info' | 'warn' | 'error'
}

/** 一次宿主执行请求的载荷(节点 → 控制面)。 */
export interface HostExecRequest {
  /** 要在这台 mac 上跑的完整命令行。UNTRUSTED,原样进权限卡。 */
  command: string
  /** 一句话说明为什么要跑(agent 自述)。只进界面和审计日志,**不参与任何判定**。 */
  why?: string
  /**
   * 明说这条命令是长跑的(dev server / watch)—— 一进执行阶段工具就返回,不等它结束。
   *
   * ⚠️ 它是**加速**不是开关:不给这个字段也会在执行阶段跑够一段时间后自动转后台
   * (见 host-exec.ts 的 `DETACH_AFTER_EXEC_MS`)。做成"她判断错了也不会吊死整段会话"
   * 是刻意的 —— `make dev` 到底长不长跑,她多半判不出来。
   */
  background?: boolean
  /**
   * 这一趟要不要先把代码重新同步一遍。缺席 = `'refresh'`(改动之前的唯一行为)。
   *
   * 见 {@link HostExecSync}。
   */
  sync?: HostExecSync
  /**
   * 跑完之后把哪些**产出文件**也带回来(相对镜像根的 glob)。缺席 = 一个都不带,同改动之前。
   *
   * 它补的是这条通道原来的一个洞:`tail` 只有命令的**标准输出**,而 e2e 跑完真正的证据常常
   * 在文件里(截图、报告、CSV)。没有这个字段时她只能再发一条 `cat`,而那条路有三个会
   * 悄悄骗人的缺陷 —— 见 {@link HostArtifact} 的头注。
   *
   * ⚠️ 和 `command` 一样 UNTRUSTED。glob 在控制面侧展开,展开结果**必须**仍落在验证镜像里
   * (`..` 逃逸由那一侧挡)。
   */
  artifacts?: string[]
}

/**
 * 一件带回来的产出物。**三类之间的分界线不是文件扩展名,是「模型到底能感知什么」** ——
 * 查过 SDK 类型之后,真正能进模型眼睛的只有 text 和 image 两种 content block
 * (`SDKMcpResourceLink` 存在,但 CLI 把它 render 成给宿主看的文本,喂不进内容)。
 *
 * ## 为什么不让她自己 `cat`
 *
 * 「要看文件就再发一条 `cat`」听起来够用,实际有三个**静默**的缺陷:
 *
 *  1. {@link tailOf} 是**从尾部**截的。一个一万行的 CSV,`cat` 回来的是最后两百行 ——
 *     **表头没了**,而输出里看不出表头被吃了。所以这一路用 {@link headTailOf}:头尾各留一段,
 *     中间打省略标记。
 *  2. 输出链路做**有损 UTF-8 解码**(runner 的 `buf.toString('utf8')`,以及 pty 那一路),
 *     非法字节变 U+FFFD 且不可逆。二进制从那儿过一遍就毁了,毁得还很安静。
 *  3. 那 24k 字符的预算是和命令**自己的输出**共享的 —— `npm ci` 的噪音会把文件内容挤出去。
 *
 * ## 二进制为什么只回元数据
 *
 * 把字节 base64 运回去要烧掉大量 token,而她看完仍然什么都不知道。正确做法是**在那台 mac 上
 * 转成文本或图片**(`lipo -info`、`sqlite3 .schema`、`unzip -l`、`plutil -p`、`xxd -l 256`、
 * `sips -s format png`…)—— 这条通道真正的独家资产是「那头有一台真 mac 带全套工具链」,
 * 不是「能搬文件」。所以这一档**故意**只给名字/大小/sha256/`file` 判型,并在工具描述里教她
 * 派个转换器过去。
 */
export interface HostArtifact {
  /** 相对镜像根的路径(永远是相对的 —— 绝对路径会把镜像的位置泄进她的上下文,没有用处)。 */
  path: string
  kind: HostArtifactKind
  /** 原文件的字节数。**不是**下面 `text`/`data` 的长度 —— 截没截、截掉多少看 `note`。 */
  bytes: number
  /** `text` 档:截窗之后的内容。 */
  text?: string
  /** `image` 档:base64。 */
  data?: string
  /** `image` 档:`image/png` 之类。 */
  mimeType?: string
  /** 截断/转换/判型的一句话。**没截也可能有**(比如二进制那档的 `file` 判型结果)。 */
  note?: string
}

/**
 * 分三档。判据是**内容嗅探**,不是扩展名 —— 一个叫 `.log` 的文件里塞着 protobuf、一个叫
 * `.txt` 的文件是 UTF-16,都不罕见。认不出时兜底到 `binary`(只回元数据):代价是她要多发
 * 一条命令,而反过来兜底到 `text` 的代价是一屏 U+FFFD,她会去怀疑自己的程序写坏了文件。
 * 同 `coerceHostExecSync` / `coerceHostExecResult`:**不确定时落到不会让人误信的那边。**
 */
export type HostArtifactKind = 'text' | 'image' | 'binary'

/**
 * 准备阶段的同步档。**默认永远是 `refresh`**,`reuse` 是要显式开口要的。
 *
 * ## 为什么要有这一档
 *
 * 2026-09-09 用户报的三种真实用法,踩的其实是**两个不同的失效**:
 *
 *  1. 在这台 mac 上编译/安装(工具条的按钮)—— 要最新代码,`refresh`,今天就是对的。
 *  2. 先跑一趟测试、**再跑一条命令去分析它产出的结果文件** —— 第二趟今天会重新 rsync,
 *     而那一步带 `--delete`,于是**第一趟的产出被删掉了**。这不是慢,是数据没了。
 *  3. 纯粹代人在 mac 上查点东西(`sw_vers`、`conda env list`)—— 根本不读项目代码,
 *     那趟 rsync 是纯浪费。
 *
 * `reuse` 治的是 2 的后半段和 3。⚠️ 但 2 **不能只靠 `reuse`**:她中间只要为了别的目的
 * refresh 一次,产出物照样会被 `--delete` 清掉。产出物真正的解法是写进 rsync 的排除项
 * (`host-exec.ts` 的 `RSYNC_EXCLUDES`,那儿有 `.selena-out`)—— **`reuse` 只是快,排除项
 * 才是正确性**,两者不能互相替代。
 *
 * ## `reuse` **不**放宽任何一道闸
 *
 * cwd 仍然是那份派生出来的验证镜像,四道闸(能力位 / 红线 / 镜像路径 / 权限卡)一条不少。
 * 它省掉的只有 rsync 那一步。刻意**不做**成"cwd 换到一个中性目录":那会动掉
 * 「agent 在这台 mac 上只能碰这一个派生目录」这条前提,而那是整套东西的安全性所在。
 *
 * ## 判错的后果,以及为什么兜底是 `refresh`
 *
 * 该 `refresh` 的场合给了 `reuse` ⇒ **跑的是旧代码,而输出里看不出来** —— 正是
 * `e2e/build-if-stale.mjs` 文件头痛斥的那类失效(测的东西不是你以为的那个)。所以
 * 认不出的值一律落回 `refresh`(见 {@link coerceHostExecSync}),多等一趟 rsync,
 * 好过让她拿着一份旧代码的结果去改东西。
 *
 * 另一个方向的兜底在 `prepareVerifyDir` 里:`reuse` 但镜像还不存在时**强制 refresh** ——
 * 第一次总得把代码弄过去,不然她会在一个空目录里跑命令然后困惑。
 */
export type HostExecSync = 'refresh' | 'reuse'

/**
 * 同步那一步的进展。**它跑在 pty 之外**(rsync 带 `--delete`,要那把进程内互斥锁,并不进
 * 那条脚本),所以它是整条链上唯一没有实时输出的一段 —— 不主动报一声,界面上它和
 * 「卡死了」长得一模一样:人刚点完权限卡,然后几秒到几十秒里什么都不发生。
 *
 * ⚠️ 刻意**不报百分比**。rsync 在这里的成本是两千多个文件的**列表比对**,不是传字节;
 * `--info=progress2` 那个数按"已传/待传字节"算,在整个慢的部分恒为 0、扫完之后瞬间跳到 100
 * (真要传的通常只有你刚改的那几个文件)。一个在慢的时候纹丝不动、然后一下子满格的条子,
 * 教给人的是"这个数字是假的"。所以只报**阶段 + 真实耗时**,那两个都不会骗人。
 */
export interface HostSyncPhase {
  /** `syncing` = rsync 开跑;`synced` = 拉完了;`reused` = 这趟压根没同步(`sync:'reuse'`)。 */
  phase: 'syncing' | 'synced' | 'reused'
  /** `synced` 才有:rsync 自己花的毫秒。**不含等人点权限卡那段** —— 那不是同步的成本。 */
  ms?: number
  /** 同步之前镜像**根本不存在**(真·第一次,或者她要了 `reuse` 但没得可 reuse)。 */
  first?: boolean
}

/**
 * 把 wire 上收到的 `sync` 收敛成两档。
 *
 * ⚠️ 和 `command` 一样,这个值**从 VM 里的模型嘴里出来**,是 UNTRUSTED 的。所以判据是
 * 白名单式的"只认 `'reuse'` 这一个字面量",不是 `!== 'refresh'` —— 协议以后加档位时,
 * 一个这儿读不懂的值该落到**多做一次同步**那边(同 `coerceHostExecResult` 的方向:
 * 不确定时落到那个不会让人误信的答案上)。
 */
export function coerceHostExecSync(v: unknown): HostExecSync {
  return v === 'reuse' ? 'reuse' : 'refresh'
}

/**
 * 为什么没跑成 —— 和 `RunError` 同一套词汇的动机:`remote-node` / `spawn-failed` 那次教训是
 * **把不同的失败合并成一个词,人就会去查错误的地方**。这里每一档都对应一个不同的下一步:
 *
 *  · `caps-off`       → 去设置页给这台引擎开 `hostExec`(不是命令的问题)
 *  · `redline`        → 命令本身被永久禁止(sudo / curl|sh …),换写法,别重试
 *  · `denied`         → 人拒了。她该问人为什么,而不是换个写法再试一次
 *  · `bad-verify-dir` → 派生出的镜像路径撞上了某个真项目 —— **配置问题,绝不能 rsync**
 *  · `sync-failed`    → VM → mac 的 rsync 挂了(隧道/ssh),代码根本没到 mac
 *  · `deps-failed`    → `npm ci` 挂了或超时。**不是她的代码问题**
 *  · `build-failed`   → build 红了 —— 这个才是她该看的
 *  · `spawn-failed`   → 进程压根没起来(命令超长、shell 找不到)
 *  · `timeout`        → 执行阶段墙钟到点,进程树已被杀
 */
export type HostExecError =
  | 'caps-off'
  | 'redline'
  | 'denied'
  | 'bad-verify-dir'
  | 'sync-failed'
  | 'deps-failed'
  | 'build-failed'
  | 'spawn-failed'
  | 'timeout'

/** 一次宿主执行的结果(控制面 → 节点)。 */
export interface HostExecResult {
  ok: boolean
  /**
   * 进程退出码;没起来时为 null。
   *
   * ⚠️ 信号杀死时它**常常是 0**(node-pty 的行为)。所以判超时**以自己的
   * 定时器为准**,永远别照抄退出码 —— 否则一次超时会被报成"成功"。
   */
  code: number | null
  error?: HostExecError
  /** 尾部输出(已在控制面侧截断到 HOST_EXEC_TAIL_LINES 行 / HOST_EXEC_TAIL_CHARS 字符)。 */
  tail: string
  /** 失败条目摘要(能提取时),给她定位用。 */
  failures?: string[]
  /**
   * 结果本身之外要她知道的话。今天只有一句:**运行期间镜像被另一次同步改动过**。
   *
   * 这条锁不掉(A 在跑、B 的 rsync 把 A 脚下的文件换了),所以走"不撒谎"这条路:不阻止、
   * 不失败,只是不让她拿着一个悄悄错掉的结果去改代码 —— 那正是本通道要消灭的失效类型。
   */
  warnings?: string[]
  /**
   * **还在跑** —— 这次调用已经返回,但那条命令还在用户的底部面板里跑着。
   *
   * 这一档的存在理由是「不吊死会话」:dev server 永远不会退出,同步等它等于把整段对话
   * 挂到墙钟到点为止。`ok` 在这一档是 true(起起来了、准备阶段全过了),`code` 是 null
   * (还没有退出码,不是"拿不到")。
   */
  running?: boolean
  /** 转后台时给的把手 —— 拿它去 `check_host_run` 看进度、`stop_host_run` 掐掉。 */
  handle?: string
  /** 她点名要的那些产出文件({@link HostArtifact})。没要 / 一个都没命中时缺席。 */
  artifacts?: HostArtifact[]
  /**
   * 采集附件这件事本身的一句话:命中几个、附了几个、为什么少了。
   *
   * ⚠️ **超预算时绝不静默丢**。一份"只附了 6 个"的结果看起来和"总共就 6 个"一模一样,
   * 而她会据此得出"另外那些没生成"的结论 —— 低报的清单比没有清单更坏。
   */
  artifactNote?: string
}

/**
 * 权限卡上这件事叫什么。**同时是三处的键,所以只能有一份**:
 *  ① 卡片的 `tool`(ipc-context 弹卡前用它判「永不允许」名单);
 *  ② 卡片的 `persistRule`(点「永久允许」时写进「额外放行」的那一条);
 *  ③ runner 判「这条要不要免问」时拿去匹配那份名单的名字。
 *
 * ⚠️ 刻意**不是** MCP 全名 `mcp__selena_host__run_on_host`:那个名字属于**节点侧**的工具注册
 * (`node/host-exec-tool.ts`),而这张卡是控制面自己发的,它不经 SDK 的工具名判定。写成全名会
 * 让人在设置里看到一串前缀、以为那是给 VM 里那个 MCP server 用的规则。
 */
export const HOST_EXEC_PERM_TOOL = 'run_on_host'

/**
 * 节点侧那个 in-process MCP server 的名字,和 `run_on_host` 在**工具流**里的全名。
 *
 * 和上面的 {@link HOST_EXEC_PERM_TOOL} 是**两个不同的名字**,别混:
 *  · `HOST_EXEC_PERM_TOOL`('run_on_host')—— 权限卡 / 放行名单那一侧的键(控制面自己发的卡,
 *    不经 SDK 的工具名判定);
 *  · 这两个 —— SDK 工具流里 `tool` 字段真正的值。渲染层靠它把「时间线里那张工具卡」和
 *    「这一路 pty」认成同一件事(见 renderer/host-run-claim.ts)。
 *
 * 放在 shared 而不是 `node/host-exec-tool.ts`:后者 import 了 SDK 和 zod,渲染层引不进来
 * (一引就把整个 agent SDK 拽进前端包)。那边现在从这里取,两边只有这一份真相。
 */
export const HOST_EXEC_MCP_SERVER = 'selena_host'
/** 工具全名(`parseMcpToolName` 按 `__` 切)。 */
export const HOST_EXEC_MCP_TOOL = `mcp__${HOST_EXEC_MCP_SERVER}__run_on_host`

/**
 * 命令长度上限。**不是形式主义**:权限卡要把命令全文显示给人看,一条 20KB 的命令能把关键部分
 * 挤出屏幕,让人在看不全的情况下点批准。超了直接 `spawn-failed` 拒掉,不截断。
 */
export const MAX_HOST_EXEC_COMMAND_LEN = 4096
/** `why` 的长度上限。它只是给人看的一句话,长了就是在卡片上跟命令抢地方。 */
export const MAX_HOST_EXEC_WHY_LEN = 500
/** 回给 agent 的尾部行数上限 —— 151 个 probe 的完整输出会吃掉她的上下文,她要的是"哪条红了"。 */
export const HOST_EXEC_TAIL_LINES = 200
/** 尾部字符上限(单行超长的兜底,比如一条打印了整个 JSON 的断言)。 */
export const HOST_EXEC_TAIL_CHARS = 24_000

// ── 附件的几把尺子 ──────────────────────────────────────────────────────────────
//
// ⚠️ **总量这把尺子是硬约束,不是口味**:这条结果经 ws 隧道从控制面回到节点,而节点侧的
//    `WebSocketServer` 挂着 `maxPayload = 16 MiB`(`harness/node/entry.ts`)。超了是**整帧被丢**,
//    而 `host-exec-reply` 被丢掉的后果是 `pendingHostExec` 一直挂着、她干等到会话拆除。
//    所以发送侧必须自己不越线 —— 这正是技能 blob 分帧那段注释已经写过的教训
//    (`remote-client.ts` 的 `SKILLS_FRAME_B64_BYTES`,那边取 6 MiB)。
//    这里取 4 MiB:比技能那条更保守,因为同一帧里还有 `tail` 和失败行。

/** 最多认几条 glob。她要带回二十种东西,说明该先在 mac 上归并成一个报告。 */
export const HOST_ARTIFACT_MAX_GLOBS = 8
/** 最多带回几个文件。按 mtime 倒序取 —— 刚产出的那批才是这一趟的证据。 */
export const HOST_ARTIFACT_MAX_FILES = 8
/** 文本档:开头留几行。**比尾巴留得多** —— 表头、JSON 的结构、报告的 summary 都在头上。 */
export const HOST_ARTIFACT_TEXT_HEAD_LINES = 60
/** 文本档:结尾留几行。 */
export const HOST_ARTIFACT_TEXT_TAIL_LINES = 40
/** 文本档:单文件字符上限(单行超长的兜底,比如一个没有换行的 minified JSON)。 */
export const HOST_ARTIFACT_TEXT_CHARS = 16_000
/** 图片档:压缩之后单张的字节上限。超了就降一档再压,还超就退回元数据。 */
export const HOST_ARTIFACT_IMAGE_MAX_BYTES = 400 * 1024
/** 图片档:长边压到多少像素。1280 够看清 UI 布局,也不至于让一张图吃掉上千 token。 */
export const HOST_ARTIFACT_IMAGE_MAX_EDGE = 1280
/** 所有附件编码后的总字节上限。见上面那段 ⚠️。 */
export const HOST_ARTIFACT_TOTAL_BYTES = 4 * 1024 * 1024
/** 嗅探读多少字节判类型。8 KiB 足够看出 NUL / UTF-8 破绽,又不至于为一个大文件白读一遍。 */
export const HOST_ARTIFACT_SNIFF_BYTES = 8192

/**
 * 头尾双窗口。**和 {@link tailOf} 的区别就是这个函数存在的全部理由** —— 那个只留尾巴,
 * 对命令输出是对的(最后几行才是结论),对**文件**是错的(表头、schema、summary 在头上)。
 *
 * 中间省掉时打一行明白话,而不是静默接起来:一份被无声拼接的 CSV 会让她把第 60 行和第
 * 9960 行读成相邻两行,然后得出一个完全错误的结论。宁可说"这里省了",也别给一个会被误读的。
 */
export function headTailOf(
  text: string,
  head = HOST_ARTIFACT_TEXT_HEAD_LINES,
  tail = HOST_ARTIFACT_TEXT_TAIL_LINES,
  chars = HOST_ARTIFACT_TEXT_CHARS
): { text: string; elided: boolean } {
  if (!text) return { text: '', elided: false }
  const lines = text.split('\n')
  let elided = false
  let out = text
  if (lines.length > head + tail) {
    const gap = lines.length - head - tail
    out = [...lines.slice(0, head), `…… 中间省略 ${gap} 行 ……`, ...lines.slice(lines.length - tail)].join('\n')
    elided = true
  }
  // 字符兜底同样**头尾各留一半**,不是粗暴 slice(0, chars):单行超长时若只留开头,
  // 一份 minified JSON 的收尾结构就看不见了。
  if (out.length > chars) {
    const half = Math.floor((chars - 24) / 2)
    out = `${out.slice(0, half)}\n…… 中间省略 ${out.length - half * 2} 字 ……\n${out.slice(out.length - half)}`
    elided = true
  }
  return { text: out, elided }
}

/** 命令形状合法吗(非空、不超长)。**只判形状,不判内容** —— 内容归红线闸和那张卡片。 */
export function isHostExecCommand(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_HOST_EXEC_COMMAND_LEN
}

/** 把一段输出截成尾部 N 行 / M 字符(行优先,再兜字符)。空输入回空串。 */
export function tailOf(text: string, lines = HOST_EXEC_TAIL_LINES, chars = HOST_EXEC_TAIL_CHARS): string {
  if (!text) return ''
  const all = text.split('\n')
  let out = all.length > lines ? all.slice(all.length - lines).join('\n') : text
  if (out.length > chars) out = out.slice(out.length - chars)
  return out
}

const HOST_EXEC_ERRORS: ReadonlySet<string> = new Set<HostExecError>([
  'caps-off',
  'redline',
  'denied',
  'bad-verify-dir',
  'sync-failed',
  'deps-failed',
  'build-failed',
  'spawn-failed',
  'timeout'
])

/**
 * 模型真正认得的图片类型。**白名单,不是"凡是 image/* 都放"** —— 一个 `image/tiff` 塞进
 * content block 的下场是整条消息被 API 退回(`TerminalReason` 里那个 `image_error`),
 * 而那次失败会落在**她的下一次工具调用**上,看起来像是模型抽风,没人会想到是一张图的锅。
 * 认不出的一律降级成 `binary`(只回元数据),她照样知道这个文件在、也知道去 mac 上转。
 */
export const HOST_ARTIFACT_IMAGE_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const ARTIFACT_KINDS: ReadonlySet<string> = new Set<HostArtifactKind>(['text', 'image', 'binary'])

/**
 * 控制面收到的那串 glob 的收敛(请求方向,**从 VM 里的模型嘴里出来**)。
 *
 * 只做形状:非数组 = 没要;丢掉空串和超长的;砍到 {@link HOST_ARTIFACT_MAX_GLOBS} 条。
 * **路径安全不在这一层** —— `..` 逃逸要等 glob 展开成真实路径之后、按"resolve 完还在不在
 * 镜像里"判,那是控制面的事(字符串层面判 `..` 挡不住软链接,挡得住的也只是让人安心)。
 */
export function coerceArtifactGlobs(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out = v
    .filter((x): x is string => typeof x === 'string')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 300)
    .slice(0, HOST_ARTIFACT_MAX_GLOBS)
  return out.length > 0 ? out : undefined
}

/**
 * 节点侧收到的附件的深校验(结果方向)。
 *
 * ⚠️ **兜底方向是"降级成 binary",不是"丢掉"**:一个 kind 说 image 却没带 data 的条目,
 * 丢掉等于告诉她"这个文件不存在",而降级成元数据说的是"文件在,内容没带回来" —— 后者是
 * 真的,而且她知道下一步该干什么(去 mac 上转)。同本文件通篇那条:**不确定时落到不会让人
 * 误信的那个答案上。**
 */
export function coerceHostExecArtifacts(v: unknown): HostArtifact[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: HostArtifact[] = []
  for (const raw of v.slice(0, HOST_ARTIFACT_MAX_FILES)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const o = raw as Record<string, unknown>
    const path = typeof o['path'] === 'string' ? o['path'].slice(0, 300) : ''
    if (!path) continue
    const bytes = typeof o['bytes'] === 'number' && Number.isFinite(o['bytes']) && o['bytes'] >= 0 ? o['bytes'] : 0
    const note = typeof o['note'] === 'string' && o['note'] ? o['note'].slice(0, 500) : undefined
    const declared = typeof o['kind'] === 'string' && ARTIFACT_KINDS.has(o['kind']) ? (o['kind'] as HostArtifactKind) : 'binary'
    const text = typeof o['text'] === 'string' ? o['text'].slice(0, HOST_ARTIFACT_TEXT_CHARS * 2) : undefined
    const data = typeof o['data'] === 'string' ? o['data'] : undefined
    const mimeType = typeof o['mimeType'] === 'string' ? o['mimeType'] : undefined
    if (declared === 'text' && text !== undefined) {
      out.push({ path, kind: 'text', bytes, text, ...(note ? { note } : {}) })
    } else if (declared === 'image' && data && mimeType && HOST_ARTIFACT_IMAGE_MIMES.has(mimeType)) {
      out.push({ path, kind: 'image', bytes, data, mimeType, ...(note ? { note } : {}) })
    } else {
      out.push({ path, kind: 'binary', bytes, ...(note ? { note } : {}) })
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * 节点侧收到一条 `host-exec-reply` 时的深校验。**fail-closed 的方向和权限卡相反,要想清楚**:
 *
 * 权限卡认不出就 deny(拒绝 = 安全);这里认不出就报**失败**(`spawn-failed` + 一句人话)——
 * 因为"没跑成"是她能读懂、且会去查的结论,而编一个 `ok:true` 会让她拿着一个不存在的绿灯继续走。
 * 两者是同一条原则:**不确定时,永远落到那个不会让人误信的答案上。**
 */
export function coerceHostExecResult(raw: unknown): HostExecResult {
  const bad: HostExecResult = { ok: false, code: null, error: 'spawn-failed', tail: '控制面回了一条读不懂的结果。' }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad
  const o = raw as Record<string, unknown>
  if (typeof o['ok'] !== 'boolean') return bad
  const code = typeof o['code'] === 'number' && Number.isFinite(o['code']) ? o['code'] : null
  const out: HostExecResult = { ok: o['ok'], code, tail: typeof o['tail'] === 'string' ? o['tail'] : '' }
  if (typeof o['error'] === 'string' && HOST_EXEC_ERRORS.has(o['error'])) out.error = o['error'] as HostExecError
  // ok:false 却没给出档位 —— 别让她看到一个没有原因的失败,兜到 spawn-failed。
  if (!out.ok && !out.error) out.error = 'spawn-failed'
  const strs = (v: unknown): string[] | undefined => {
    if (!Array.isArray(v)) return undefined
    const list = v.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 50)
    return list.length > 0 ? list : undefined
  }
  const failures = strs(o['failures'])
  if (failures) out.failures = failures
  const warnings = strs(o['warnings'])
  if (warnings) out.warnings = warnings
  // 「还在跑」只在**同时**给了把手时才认。少了把手她就查不了也停不了,那时说"在跑"
  // 等于告诉她一件她做不了任何事的事 —— 不如按普通结果处理。
  if (o['running'] === true && typeof o['handle'] === 'string' && o['handle']) {
    out.running = true
    out.handle = o['handle']
  }
  const artifacts = coerceHostExecArtifacts(o['artifacts'])
  if (artifacts) out.artifacts = artifacts
  // `artifactNote` **不跟着 artifacts 一起判**:命中 0 个也要能说话("那三条 glob 一个都没
  // 匹配上"),而那恰恰是她最需要知道的一种情况 —— 不然她会以为文件带回来了只是没写进去。
  if (typeof o['artifactNote'] === 'string' && o['artifactNote']) out.artifactNote = o['artifactNote'].slice(0, 1000)
  return out
}

/** 一档失败给人/给 agent 的一句话。`undefined`(即 ok)时回空串。 */
export function hostExecErrorText(e: HostExecError | undefined): string {
  switch (e) {
    case 'caps-off':
      return '这台节点没有开「宿主执行」能力(设置 → 连接 → 节点)。'
    case 'redline':
      return '这条命令撞上了安全红线,Selena 永远不会执行它。'
    case 'denied':
      return '用户拒绝了这次执行。'
    case 'bad-verify-dir':
      return '派生出的验证镜像路径和一个真实项目目录重合了,已拒绝执行(不会同步、不会删除任何东西)。'
    case 'sync-failed':
      return '把代码从执行节点同步到这台 mac 失败了 —— 代码根本没到 mac,和你的改动无关。'
    case 'deps-failed':
      return '在这台 mac 上装依赖(npm ci)失败或超时 —— 和你的改动无关。'
    case 'build-failed':
      return '在这台 mac 上 build 失败了。'
    case 'spawn-failed':
      return '进程没能起来。'
    case 'timeout':
      return '执行超时,进程树已被杀掉。'
    default:
      return ''
  }
}

// ── 结果 → 给模型看的块(**引擎无关**)─────────────────────────────────────────
//
// ⚠️ 这一段原来在 `main/harness/node/host-exec-tool.ts` 里。挪过来的理由只有一个:那个文件
//    `import … from '@anthropic-ai/claude-agent-sdk'`,放在那儿等于把「跑完之后怎么把证据给
//    模型看」做成了 Claude Code 独享的。而 `driver.ts` 头上那条硬前提说得很清楚 —— 第二个
//    引擎接进来时,边界**之上**一行都不该改;它自己那份 tool 注册(≈ headless-query-driver
//    那一侧)只该做一件事:把下面这个中立的 `HostExecBlock[]` 翻成它自家协议的块。
//
// 也就是说,接第二个引擎要写的代码是这么多:
//
//   const blocks = hostExecBlocks(r, { images: 引擎吃不吃内联图 })
//   return blocks.map(b => b.kind === 'text' ? 它的文本块(b.text) : 它的图片块(b.data, b.mimeType))
//
// 采集那一头(`main/harness/host-exec-artifacts.ts`)、协议那一头(本文件上面的 coerce)本来
// 就不认引擎,不用动。

/**
 * 一块"能进模型眼睛"的内容,**用我们自己的词**(`kind`,不是 MCP 的 `type`)。
 *
 * 只有文本和图片两种。查过 Claude SDK 的结论是那边也只有这两种真的喂得进去
 * (`SDKMcpResourceLink` 存在,但 CLI 把它 render 成给宿主看的文本);而换个引擎这个结论
 * 可能不一样 —— 所以这里**不是**在复述 MCP 的形状,是在声明"最小公分母"。某个引擎将来支持
 * 更多块型,是它自己那层去用,不该倒逼这儿。
 */
export type HostExecBlock = { kind: 'text'; text: string } | { kind: 'image'; data: string; mimeType: string }

/** 结果 → 给她的那段话。三个工具共用同一种形状,她只要认这一种。 */
export function hostExecResultText(r: HostExecResult): string {
  const head = r.running
    ? `⏳ 还在用户的 mac 上跑着(handle=${r.handle})。代码是转后台那一刻的快照,你之后的改动不会生效。`
    : r.ok
      ? `✅ 在用户的 mac 上执行完成,退出码 ${r.code ?? '无(已结束)'}。`
      : `❌ 没有成功(退出码 ${r.code ?? '无'})。${hostExecErrorText(r.error)}`
  const parts = [head]
  if (r.warnings?.length) parts.push(r.warnings.join('\n'))
  if (r.failures?.length) parts.push(`抽出来的失败行:\n${r.failures.join('\n')}`)
  parts.push(`输出尾部:\n${r.tail || '(没有输出)'}`)
  // ⚠️ 命中 0 个时这句**照样要说**。"没附件"和"找过了,一个都没有"在她那边长得一样,
  //    而后者几乎总是意味着产出物没写到她以为的地方 —— 那正是她该立刻知道的。
  if (r.artifactNote) parts.push(r.artifactNote)
  return parts.join('\n\n')
}

/** 一条附件的抬头。**图片块自己不带文件名**,少了这行她只看到一张不知道哪来的图。 */
export function hostExecArtifactHeader(a: HostArtifact): string {
  return `── 附件 ${a.path}(${a.kind},${a.bytes} 字节${a.note ? `;${a.note}` : ''})──`
}

/**
 * 结果 → 块数组。**每种引擎都走这一个函数**,区别只在 `images`。
 *
 * `images: false` 给的是"这台引擎喂不进内联图"那一档。这时图片档**不是丢掉,而是降级成一行
 * 文本**,并且那行里写明"这台引擎显示不了,文件在镜像里" —— 静默丢掉的后果是她看见抬头却
 * 永远等不到图,然后去怀疑截图没生成。同一条规矩在采集那头也写着:低报的清单比没有清单更坏。
 *
 * ⚠️ `mimeType` 的白名单在 `coerceHostExecArtifacts` 那一层已经把过了,这里拿到的 `image`
 *    档必然带着合法的 data + mimeType。别在这儿再"兜一下"——两处判同一件事,以后只会有一处
 *    被改到。
 */
export function hostExecBlocks(r: HostExecResult, o?: { images?: boolean }): HostExecBlock[] {
  const images = o?.images !== false
  const blocks: HostExecBlock[] = [{ kind: 'text', text: hostExecResultText(r) }]
  for (const a of r.artifacts ?? []) {
    blocks.push({ kind: 'text', text: hostExecArtifactHeader(a) })
    if (a.kind === 'image' && a.data && a.mimeType) {
      if (images) blocks.push({ kind: 'image', data: a.data, mimeType: a.mimeType })
      else blocks.push({ kind: 'text', text: `(这个引擎显示不了内联图片。文件在验证镜像的 ${a.path},${a.bytes} 字节。)` })
    } else if (a.kind === 'text') blocks.push({ kind: 'text', text: a.text ?? '(空文件)' })
  }
  return blocks
}
