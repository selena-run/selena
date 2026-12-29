// LSP(语言服务)的线格式与类型契约 —— 渲染层和主进程共用。
//
// 方案:设计文档。这里只放**形状**,不放任何实现:
// 发现链在 main/lsp/catalog.ts、分帧在 main/lsp/protocol.ts、聚合去重在 main/lsp-ipc.ts。
//
// ⚠️ 两条贯穿全文件的纪律,改这里之前先读:
//
// ① **失败不是一个布尔。** 静默的假成功是最坏的失效,所以列成一张
//    清单:「没配 server」「没装」「起不来」「握手超时」「请求超时」「这里确实没有定义」
//    「目标在项目外」「远程项目第一期不支持」—— **每一种在屏幕上都是不同的一句话**。
//    所以 definition 不回 `Location[] | null`,回一个带 `problems` 的结构体。
//
// ② **一个文件可能被多个 server 认领,这是常态不是异常**(§3.4)。于是:
//    - 结果是**合并**的,`locations` 里可能有两个 server 各给的答案
//    - 错误是**隔离**的,一个 server 崩了不影响另一个的结果 ⇒ `locations` 非空和
//      `problems` 非空**可以同时成立**。任何「有错就当全错」的读法都是错的

/**
 * 下载档认的机器。就是 `${process.platform}-${process.arch}`,但**只枚举我们真支持的四种** ——
 * 写成 string 的话,一个 `freebsd-x64` 会一路走到"这条没有这台机器的产物",那句话是对的
 * 但来得太晚;枚举让它在编清单的时候就说不出口。
 *
 * ⚠️ 判当前机器是哪一档的那个函数**不在 shared**:它要读 `process.platform`,而渲染层
 *    没有 `process`。见 `main/lsp/download.ts` 的 `thisPlatform()`。
 */
export type LspPlatform = 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'linux-arm64'

/** 下载档里**一台机器**的那个产物(§16.3)。 */
export interface LspDownloadAsset {
  /** 下载地址。**钉死版本**,不用 `latest` —— 见 `scripts/lsp-download-manifest.mjs` 文件头。 */
  url: string
  /**
   * 产物的 sha256(小写 hex)。**不是可选项**,对不上就整个失败。
   *
   * ⚠️ 这是整个 download 档存在的前提。没有它,一条 RPC 就是「往用户机器上落一个
   *    任意来源的可执行文件」—— 而我们连 TLS 之外的任何一道证据都拿不出来。
   */
  sha256: string
  /**
   * 怎么拆。`gz` = **单个文件**直接 gzip(taplo 那种),解开就是可执行文件本身;
   * `raw` = 下下来就是可执行文件,不用拆。
   */
  unpack: 'zip' | 'tar.gz' | 'tar.xz' | 'gz' | 'raw'
  /**
   * 解开之后可执行文件在包里的相对路径(`clangd_23.1.0/bin/clangd` 这种)。
   * `gz` / `raw` 那两档没有包内路径,缺席。
   *
   * ⚠️ 这个值是生成器**解开包量出来的**,不是照着 README 抄的 —— 带版本号的前缀
   *    抄一次错一次,而错的表现是"装完了发现链还是找不到它"。
   */
  binPath?: string
}

/**
 * `LspPlatform` 的全部取值。跨隧道来的 spec 要按它认白名单(`remote-fs.ts`)。
 *
 * ⚠️ 和上面那个类型**必须同步**。只改一边的后果:类型那边多出来的那一档在运行期被
 *    coerce 判废,表现是"节点回的条目里那个平台凭空消失了",而两边都不报错。
 */
export const DOWNLOAD_PLATFORMS: readonly LspPlatform[] = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64'
]

/** `LspDownloadAsset['unpack']` 的全部取值。同上,和类型必须同步。 */
export const DOWNLOAD_UNPACK: readonly LspDownloadAsset['unpack'][] = ['zip', 'tar.gz', 'tar.xz', 'gz', 'raw']

/**
 * `toolchain` 档认的那几个包管理器(§16.2 的 B 档,P5-c)。
 *
 * ## 为什么是一个**封闭枚举**而不是一个命令名字符串
 *
 * 这个值会跨节点 RPC 过线(`lsp.status` 回包里带「这台机器上有哪几个」)。写成自由
 * 字符串的那一刻,控制面就能让执行节点去 spawn 一个任意名字的程序 —— 而 `/rpc` 的
 * 鉴权只有一个 Bearer 令牌。枚举让这条线上只可能流过四个写死的值,**即使对面那头
 * 完全不可信**,它能点的也只有这四个。这和 `LspPlatform` 是同一条理由。
 *
 * ⚠️ `python3` 这一档的名字是**解释器**不是包管理器,这是故意的:实际走的是
 *    `python3 -m venv` 造一个独立环境再用**那个环境里的** pip 装。写成 `pip` 的话,
 *    探测时会去 PATH 里找 `pip` —— 而很多机器(Debian 系的 `python3-venv` 没装全、
 *    或者只装了 `python3-minimal`)上有 python3 却没有全局 `pip`,于是这一档会被
 *    判成"这台机器装不了",而它其实装得了。
 */
export type LspToolchain = 'cargo' | 'dotnet' | 'python3' | 'gem'

/**
 * `LspToolchain` 的全部取值。跨隧道回来的那份要按它认白名单(`remote-fs.ts`)。
 *
 * ⚠️ 和上面那个类型**必须同步**,理由同 {@link DOWNLOAD_PLATFORMS}:只改类型的话,
 *    新那一档会在运行期被 coerce 悄悄滤掉,表现是"节点上明明有 cargo,界面却说没有"。
 */
export const LSP_TOOLCHAINS: readonly LspToolchain[] = ['cargo', 'dotnet', 'python3', 'gem']

/**
 * `download` 档里那种「下完还得有这门语言的运行时」的前提(§16.2 的 A′ 档,P5-d)。
 *
 * ## 和 {@link LspToolchain} 差在哪 —— 两个字段都要,不能合并
 *
 * | | 缺席的后果 | 屏幕上该说的话 |
 * |---|---|---|
 * | `toolchain` | **装不了**(没有 cargo 就跑不了 `cargo install`) | 「这台机器上没有 cargo」 |
 * | `runtime`   | **装得了,但装完是个哑巴** | 「装了也起不来」 |
 *
 * 第二行才是危险的那个:下载那一步会**成功**,退出码 0,发现链也找得到那个文件,
 * 设置页堂堂正正写着「Selena 装的 · <绝对路径>」—— 然后按 ⌥. 什么都没有。又一次
 * 「失败长得和成功一样」。所以这个前提必须在**画按钮之前**判,不是装完之后报。
 *
 * ## 为什么这一档要**版本**,而工具链只要「在不在」
 *
 * `cargo` 在就能装。`java` 在**不代表**能跑 —— kotlin-language-server 要 JVM 11+,
 * 一台只有 Java 8 的机器上下 87MB 下去照样是个哑巴。所以这一档探出来的是
 * **版本字符串**,不是一个布尔(见 {@link LspStatus.targetRuntimes})。
 *
 * ## ⚠️ 这一格**不是 `download` 档专用的**(2026-10-24 实测逼出来的)
 *
 * 原话曾经是「`download` 档里那种……」。宿主 mac 上真装了一趟之后发现 `toolchain` 档
 * 缺的是同一样东西(§16.11 ⑤):那台机器上 `gem` **真的在**,所以按钮画了出来,
 * 点下去 470 秒之后才失败 ——
 * `prism requires Ruby version >= 2.7.0. The current ruby version is 2.6.10.210`。
 * 也就是说 `toolchain` 档只问了**「这个工具在不在」**,没问**「它背后那门语言够不够新」**。
 *
 * 这两个问题本来就该分开问,而且答案在同一台机器上可以一真一假:
 * `gem` 在(工具链 ✓)+ ruby 2.6(运行时 ✗)。所以 `needsRuntime` 现在两档都能挂。
 *
 * ⚠️ 封闭枚举的理由同 {@link LspToolchain}:这个值会跨节点 RPC 过线,写成自由字符串
 *    就等于让控制面指使执行节点去 spawn 任意名字的程序。加一个成员要同步改三处:
 *    这里、下面的 `LSP_RUNTIMES`、`install.ts` 的 `RUNTIME_PROBES` 表。
 */
export type LspRuntime = 'jvm' | 'ruby'

/**
 * `LspRuntime` 的全部取值。跨隧道回来的那份要按它认白名单(`remote-fs.ts`)。
 *
 * ⚠️ 和上面那个类型**必须同步**,理由同 {@link DOWNLOAD_PLATFORMS}。
 */
export const LSP_RUNTIMES: readonly LspRuntime[] = ['jvm', 'ruby']

/**
 * 在界面和报错里管这门运行时叫什么。
 *
 * ⚠️ 放 shared 是因为**同一件事会被三个地方说出来**:设置页那一行字、主进程真跑前
 *    那道闸的报错、节点那头转发的同一句。三份各写一份的话,同一台机器上的同一个问题
 *    会有三种叫法(`jvm` / `Java` / `JVM`),而用户不知道那是一件事。
 */
export const LSP_RUNTIME_LABEL: Record<LspRuntime, string> = { jvm: 'Java', ruby: 'Ruby' }

/**
 * 这门运行时**优先于 PATH**的那个环境变量,没有就不填。
 *
 * ## 这一格是 2026-10-24 宿主实测逼出来的(§16.12 ④)
 *
 * kotlin-language-server 下完了、校验和对、解包好、`resolvedPath` 指着一个真实存在的
 * 可执行文件 —— 然后起不来:
 * `ERROR: JAVA_HOME is set to an invalid directory: /Users/…/.jenv/versions/system`。
 *
 * 根因在**我们自己的探测口径**上:`probeRuntimes()` 跑的是 PATH 上的 `java`,探到
 * `25.0.3`,这个读数**不假**;但 Gradle 生成的启动脚本(kotlin-language-server 的
 * `bin/` 就是这种)一律是「`JAVA_HOME` 有就用 `$JAVA_HOME/bin/java`,没有才退回 PATH」。
 * 也就是说我们探的那个 java **根本不是它要跑的那个 java** —— 读数回答的不是那个问题。
 *
 * 所以探测必须和启动脚本**同口径**。而一个指着已删版本的 `JAVA_HOME` 不是这台 mac 的
 * 怪癖:jenv / sdkman / 手写 `.zshrc` 换过 JDK 的人里,这是常见状态。
 *
 * ⚠️ 加一门带 HOME 变量的运行时要同步改 `install.ts` 的 `RUNTIME_PROBES`。ruby 不填 ——
 *    `RUBY_HOME` 不是 ruby 自己认的变量(rbenv/rvm 是改 PATH 的),填上去就是编一个
 *    不存在的机制,而它造成的错判会以"这台机器上没有 Ruby"的形状出现。
 */
export const LSP_RUNTIME_HOME_ENV: Partial<Record<LspRuntime, string>> = { jvm: 'JAVA_HOME' }

/**
 * 运行时探测**探出了一个确切的坏消息**时,坏在哪。
 *
 * ⚠️ 这和"探不到"是两件事,合并就等于把 §16.12 ④ 那个 bug 的**提示**也一起丢掉:
 *    · 探不到      → 「这台机器上没有 Java」→ 用户该去装一个
 *    · `home-invalid` → 「你的 JAVA_HOME 指着 X,那儿没有 java」→ 用户该去**改一行配置**
 *    第二句对一台明明装着 JDK 25 的机器才是可行动的;说成第一句,他会去装一个已经有的
 *    东西,然后发现按钮还是不出来。
 *
 * ⚠️ 封闭枚举,理由同 {@link LspRuntime} —— 这个值跨节点 RPC 过线。自由串从对面收
 *    就是把措辞权交给执行节点。
 */
export type LspRuntimeProblem = 'home-invalid'

/** `LspRuntimeProblem` 的全部取值。跨隧道回来的那份按它认白名单(`remote-fs.ts`)。 */
export const LSP_RUNTIME_PROBLEMS: readonly LspRuntimeProblem[] = ['home-invalid']

/**
 * 一条"探出了坏消息"的读数。
 *
 * ⚠️⚠️ `detail` 是**自由字符串**(那个坏掉的目录路径),所以它**只在本机档有值** ——
 *    `remote-fs.ts` 的 coerce 会把节点报上来的这一格**直接丢掉**。理由是那边的注释已经
 *    写死的那条红线:不信对面。远程档因此少一句路径,但它仍然说得出「那台机器上的
 *    JAVA_HOME 坏了」—— 而那正是和「没装 java」分得开的那一半,也是这个类型存在的理由。
 */
export interface LspRuntimeTrouble {
  problem: LspRuntimeProblem
  /** 本机档:坏掉的那个目录。远程档恒为 undefined(coerce 丢掉了)。 */
  detail?: string
}

/**
 * 这门运行时的可执行文件叫什么。
 *
 * ⚠️ 放 shared 的理由同 {@link LSP_RUNTIME_LABEL}:`install.ts` 的探测表要用它去找文件,
 *    报错那句话也要用它说"那底下没有 bin/java"。两份各写一份的话,哪天多一门运行时、
 *    只改了其中一处,表现是**报错指着一个和实际找的不是同一个文件**。
 */
export const LSP_RUNTIME_BIN: Record<LspRuntime, string> = { jvm: 'java', ruby: 'ruby' }

/**
 * 把一条 {@link LspRuntimeTrouble} 说成人话 —— **只说中间那半句**,前后由调用方接。
 *
 * 前半句是"这台/那台机器上的"(本机档 vs 远程档不一样),后半句是各档自己的理由
 * (设置页说"所以按钮画不出来",主进程的闸说"所以装下去起不来")。中间这半句
 * 是同一件事,所以只在这儿写一次 —— 同 {@link LSP_RUNTIME_LABEL} 那条纪律。
 *
 * ⚠️ 必须带上**"它比 PATH 优先"**这句。少了它,一个 `java -version` 明明好好的用户
 *    会认为我们读错了他的机器 —— 而他是对的:PATH 上那个 java 确实能跑,只是
 *    启动脚本不走 PATH。这句话是整条提示里唯一解释"为什么你没错但它还是起不来"的。
 */
export function runtimeTroubleLine(runtime: LspRuntime, t: LspRuntimeTrouble): string {
  const key = LSP_RUNTIME_HOME_ENV[runtime] ?? ''
  const bin = LSP_RUNTIME_BIN[runtime]
  const where = t.detail ? `指着 ${t.detail}` : '指着一个不存在的目录'
  return `${key} ${where},那底下没有 bin/${bin} —— ${key} 比 PATH 优先,PATH 上那个${LSP_RUNTIME_LABEL[runtime]}用不上`
}

/**
 * 该改哪一行。和 {@link runtimeTroubleLine} 分开是因为**中间那半句各档共用、这半句
 * 永远在最后**,拼在一起的话"后果"就被挤到了两句之间。
 *
 * ⚠️ 这一句**不能换成 `LspRuntimeNeed.hint`**(那句是"去装一个 Java")。他已经装了 ——
 *    照着 hint 再装一个 JDK,`JAVA_HOME` 还是指着那个空壳,按钮还是不出来。整条提示
 *    里唯一真能让他把事办成的就是这半句。
 */
export function runtimeTroubleFix(runtime: LspRuntime): string {
  const key = LSP_RUNTIME_HOME_ENV[runtime]
  if (!key) return ''
  return `把 ${key} 改成一个真的 ${LSP_RUNTIME_LABEL[runtime]} 目录,或者 unset ${key}`
}

/**
 * 一条条目声明的运行时前提。整段理由在 {@link LspRuntime}。
 *
 * `download` 档(kotlin 要 JVM 11+)和 `toolchain` 档(ruby-lsp 要 ruby 2.7+)都用它。
 * 两档的**失败形状不一样**,但前提这件事是同一件:
 * · `download` 不满足 → 装得下去,起不来(哑巴)
 * · `toolchain` 不满足 → 装到一半被包管理器拒掉(响,但白等几分钟)
 * 两种都该在**画按钮之前**就判掉。
 */
export interface LspRuntimeNeed {
  /** 要哪个运行时。封闭枚举。 */
  runtime: LspRuntime
  /**
   * 最低版本,点分十进制(`'11'` / `'1.16'`)。比较按段比大小,不是字符串比 ——
   * 字符串比的话 `'9' > '11'`,而那个错的表现是"有 JDK 21 的机器被判成装不了"。
   */
  min: string
  /** 这台机器上**没有**那个运行时(或版本不够)时能抄的那一句。同 `download` 档 `hint` 的理由。 */
  hint: string
}

/** 怎么装一个 server(§4)。缺席 = Selena 装不了,只能靠用户自己装。 */
export type LspInstallSpec =
  /**
   * npm 包,装进 userData/lsp/<id>/(照抄 android-runtime.ts 的隔离:不碰用户的全局环境)。
   *
   * ⚠️ `extraPkgs` 不是"顺手多装点",是**有的 server 单装主包起不来**。
   *    实测 2026-10-21:`typescript-language-server` 的 package.json 里
   *    `dependencies` / `peerDependencies` **都是空的** —— 它靠运行时去模块树里找
   *    `typescript/lib/tsserver.js`。装进 `~/.selena-lsp/lsp/typescript/` 之后那条路上
   *    一个 `typescript` 都没有,于是 server 能 spawn、能握手,**回答却全是空的**。
   *    那是最难查的一种坏:装没装那一列写着"Selena 装的 · <绝对路径>",按 ⌥. 却说
   *    "这里没有定义"。
   */
  | { kind: 'npm'; pkg: string; version?: string; extraPkgs?: string[] }
  /**
   * 直接下二进制(§16)。**按平台分产物**。
   *
   * ⚠️ 为什么不是一个 `url` 字段:同一条 server 在四种机器上是四个**完全不同的包**,
   *    连 sha256 带包内路径都不一样。塞一个 url 进去的话,「装到 VM 里」那一档拿到的
   *    是 mac 的包 —— 装得好好的,一跑 `Exec format error`,而安装流程全程零报错。
   *
   * ⚠️ 平台键**缺席 = 上游真的不出那个构建**,不是漏填。实测两条(2026-10-22):
   *    clangd 没有 linux-arm64(所以 Apple Silicon 上的 colima 装不了它);
   *    serve-d 只有 x86_64,mac 和 Linux 的 arm64 都没有。
   *    这一档在界面上必须说成「上游没出这台机器的构建」,不是「装失败了」。
   */
  | {
      kind: 'download'
      assets: Partial<Record<LspPlatform, LspDownloadAsset>>
      /**
       * 这台机器没有产物时那句能抄的命令(就是 `system` 档的 `hint`)。
       *
       * ⚠️ 不是可有可无的客套。缺产物是**常态**(clangd 没有 linux-arm64),而没有这一句
       *    的话,Apple Silicon 上点 serve-d 得到的是一句「上游不出这个构建」然后**没有下文** ——
       *    用户手上明明还有 `dub fetch serve-d` 这条路,我们却把它吞了。
       */
      hint?: string
      /**
       * **A′ 档**(§16.2,P5-d):下载这一步和 A 档一模一样,但下完还得有那门语言的
       * 运行时才跑得起来。缺席 = 这条下下来就能跑(A 档那十条)。
       *
       * ⚠️ 这不是「顺手多声明一句」。缺运行时的那种坏**没有任何外在表现**:
       *    下载成功、校验通过、软链建好、设置页写着「Selena 装的 · <绝对路径>」,
       *    然后 server 起不来。所以这个字段的用途是**在画安装按钮之前就把按钮收掉**,
       *    不是装完之后补一句道歉。整段在 {@link LspRuntimeNeed}。
       */
      needsRuntime?: LspRuntimeNeed
    }
  /**
   * 用**那门语言自己的包管理器**装,但装进我们自己的目录(§16.2 的 B 档,P5-c)。
   *
   * ## 它和 `npm` / `download` 两档的分界
   *
   * - `npm`:包管理器是我们自带的前提(Selena 本身就跑在 node 上,npm 必然在)。
   * - `download`:我们自己下一个二进制,**不需要**用户机器上有任何工具链。
   * - `toolchain`:**前提是用户机器上已经有那门语言的工具链**。这是一个真实的、
   *   会不成立的前提 —— 而且"有没有"是**那台机器**的事实,不是这台(远程项目的
   *   安装发生在节点上)。所以它必须和 `LspPlatform` 走同一条路:由跑在那台机器上
   *   的代码探出来、随 `lsp.status` 回传(见 {@link LspStatus.targetToolchains})。
   *
   * ## 为什么这一档不需要 sha256
   *
   * `download` 档是我们自己从一个 URL 拖字节下来,除了 TLS 没有第二道证据,所以必须
   * 钉版本 + 校验和。这一档是**调用用户自己已经信任并且天天在用的那个包管理器**,
   * registry 是他自己配的、签名校验是 cargo/nuget/pip/gem 自己做的 —— 我们在中间
   * 再加一层 sha256 既做不到(版本是解析出来的)也不增加任何保障。
   *
   * ⚠️ 代价说清楚:这一档**不钉版本**。装到的是那个 registry 此刻的最新版,下个月
   *    再点一次可能是另一个版本。和 `download` 档「钉死版本」是**相反**的取舍,因为
   *    两档的信任根本就不是一回事。
   *
   * @property tool 哪个包管理器。封闭枚举,见 {@link LspToolchain}。
   * @property pkg  包名。**写死在条目里**,和 `npm` 档的 `pkg` 同样不过线。
   * @property args 额外的 argv(taplo 的 `--locked --features lsp` 这种)。
   *                ⚠️ **不包含** `--root` / `--tool-path` / `--install-dir` 那几个
   *                "装到哪儿"的开关 —— 那是 `install.ts` 的事,写进条目里就等于让
   *                条目能指定往哪儿写文件。
   * @property extraPkgs 跟主包一起装的**额外包 / 版本约束**。
   *                ⚠️ 这一格是 2026-10-24 实测逼出来的(§16.11 ④),不是"顺手多装点"。
   *                `cmake-language-server 0.1.11` 声明的是 `pygls>=1.1.1` —— **漏了上界**,
   *                pip 解到 pygls 2.x,而 2.x 把 `LanguageServer` 从 `pygls.server` 挪走了。
   *                后果:安装**完全成功**(退出码 0、软链建好、设置页写着「Selena 装的 ·
   *                <绝对路径>」),一起就 `ImportError`。又一次「失败长得和成功一样」,
   *                而且这一次是在 `toolchain` 档上。所以这条写 `['pygls<2']`。
   *                ⚠️ 这些串会进 argv。来源和 `pkg` 一样是**我们自己的 known.ts**,
   *                不跨 `/rpc`(过线的只有 server id),红线没有松。
   *                ⚠️ 四个包管理器对"多个包"的支持不一样,见 `install.ts` 的 `toolPlan`:
   *                pip/cargo/gem 是同一条命令多个参数,dotnet tool **一次只认一个包**,
   *                所以那一档是拆成多步装 —— 对 dotnet 来说它的意思只能是"再装几个工具",
   *                **不是**"给依赖钉上界"(dotnet tool 是自包含的,没有那个概念)。
   * @property hint 这台机器上**没有**那个工具链时能抄的那一条命令。
   *                ⚠️ 不是客套。工具链缺席是常态(谁的机器上都不会四个全有),
   *                没有这一句的话,用户得到的是一句「这台机器上没有 cargo」然后
   *                **没有下文**。同 `download` 档 `hint` 的那段理由。
   * @property needsRuntime 这个工具链背后那门语言的最低版本(ruby-lsp 要 ruby 2.7+)。
   *                整段理由在 {@link LspRuntimeNeed} —— 简短版:`gem` 在 ≠ ruby 够新。
   */
  | {
      kind: 'toolchain'
      tool: LspToolchain
      pkg: string
      args?: string[]
      extraPkgs?: string[]
      hint?: string
      needsRuntime?: LspRuntimeNeed
    }
  /** 装不了,只能提示用户自己来。`hint` 是照着能抄的那一条命令。 */
  | { kind: 'system'; hint: string }

/**
 * 一个 server 条目(§3.1)。设置页要画的就是这张表,所以它在 shared 而不是 main。
 *
 * 三层来源、后面覆盖前面(§3.2):内置 → 用户(`userData/lsp.json`)→ 项目(`.selena/lsp.json`)。
 */
export interface LspServerSpec {
  /** 稳定标识,用户配置覆盖时按它匹配。'typescript' | 'sourcekit' | 'gopls' … */
  id: string
  /** 界面里的名字。 */
  name: string
  /**
   * LSP 的 languageId,握手和 `didOpen` 要用。
   *
   * ⚠️ **不是 Monaco 的 language id**,两套词表不重合(§3.5)。renderer/src/monaco.ts 的
   *    `monacoLangFor()` 回的是 Monaco 那套,直接传进来会让 server 认不出语言。
   */
  languages: string[]
  /** 这个 server 管哪些文件(后缀或 glob)。判「归谁管」只看它,不看 `languages`。 */
  fileMatch: string[]
  /**
   * 决定 rootUri 的标记文件。从**当前文件**往上走,第一个命中的目录就是 root。
   *
   * ⚠️ 这是整份方案最不确定的一块(§5)。生成式项目(xcodegen / CMake / Bazel)上
   *    标准 marker 会**整个落空** —— 本仓的 Swift 就是 0 个(§5.1 实测)。所以项目层
   *    必须能自己指定 root,不能只靠这张表。
   */
  rootMarkers: string[]
  /**
   * 这个 server 要靠**编译数据库**才能跨文件工作时,写在这儿(P1-b,§5.1)。
   *
   * `markers` 是 root 下任意一个在就算数的文件名;`hint` 是生成它的那条命令。
   *
   * ⚠️ **这不是"装没装"的事,是第二道独立的关。** sourcekit-lsp / clangd 这类
   *    server 在没有编译数据库的时候**照样起得来、照样握手成功**,只是退化成单文件
   *    模式:同一个文件里的跳转多半还行,**跨文件静默跳不过去**。这两道关必须分开说
   *    (§5.1 的原话:「拿不拿得到 server」和「它认不认得出这个工程」是独立的两道关)——
   *    合成一句「没装」会让人去重装一个已经装好的东西。
   *
   * ⚠️ 没有这个字段 = 这个 server 不吃编译数据库(tsserver / gopls 那一类自己读
   *    `tsconfig.json` / `go.mod`),**不是**"它需要但我们还没填"。
   */
  compileDb?: { markers: string[]; hint: string }
  /** 启动命令。argv[0] 走 §3.3 的四档发现链解析成绝对路径,其余原样传。 */
  command: { argv: string[] }
  /** 怎么装。 */
  install?: LspInstallSpec
  /** 握手时塞给 server 的私货(每种 server 自己定义)。 */
  initializationOptions?: unknown
}

/** `argv[0]` 是在哪一档找到的(§3.3)。界面上要显示来源,否则「装了但用的不是那个」查不出来。 */
export type LspResolvedFrom =
  /** userData/lsp/<id>/bin/ —— Selena 自己装的 */
  | 'managed'
  /** <root>/node_modules/.bin/ —— 项目本地 */
  | 'project'
  /** PATH + Homebrew 前缀(bin-path.ts 的 resolveTool) */
  | 'global'
  /** 条目自带的 resolve 钩子。目前唯一用户:`xcrun -f sourcekit-lsp`(它不在 PATH 里) */
  | 'platform'

/** 一条定义位置。多个 server 可能各给一条,合并后按 (path,line,column) 去重(§3.4)。 */
export interface LspLocation {
  /**
   * 项目相对路径。⚠️ `outside` 为 true 时是**绝对路径** —— 因为它压根不在项目里,
   * 没有可用的相对路径可言。
   */
  path: string
  /** 1-based,和 `openFileMentionAt(path, line)` 对齐。 */
  line: number
  /**
   * 1-based。
   *
   * ⚠️ 现成的落点 `openFileMentionAt` **只吃行号**,列号它用不上。留着是因为多候选的
   *    helm 单子要靠它区分同一行上的两个符号,别因为"下游没用"就删掉。
   */
  column: number
  /** 哪个 server 给的。多 server 时单子上要显示来源,否则两条长得一样的候选分不清。 */
  serverId: string
  /**
   * true = 目标在项目外,**够不到**(§7:会撞 fs 沙箱)。
   *
   * ⚠️ 这不是「不返回」的理由。要把它显示出来并说明为什么够不到 —— 直接丢掉就成了
   *    「跳不过去,也不知道为什么」,正是 §11 要消灭的那种失效。
   */
  outside?: boolean
}

/**
 * 一个 server 在这次请求里出了什么事(§11 那张表)。
 *
 * ⚠️ 判别联合,不是 `{ code, message }` —— 消息文案由渲染层根据 `kind` 自己组织,
 *    主进程不拼人话。这样「屏幕上说什么」改起来不用动 IPC。
 */
export type LspProblem =
  /** 这个后缀没有任何 server 条目。`ext` 用来拼「`.rs` 还没有配语言服务」。 */
  | { kind: 'no-spec'; ext: string }
  /** 有条目但四档发现链都没找到。`install` 决定画「安装」按钮还是画那条命令。 */
  | { kind: 'not-installed'; serverId: string; serverName: string; install?: LspInstallSpec }
  /** 子进程起不来。⚠️ `exitCode` 和 `stderr` 必须原样带出来给用户看,不许藏。 */
  | { kind: 'spawn-failed'; serverId: string; exitCode: number | null; stderr: string }
  /** `initialize` 没在 `ms` 内回。 */
  | { kind: 'handshake-timeout'; serverId: string; ms: number }
  /**
   * `initialize` **被拒了** —— server 回了一条 JSON-RPC error。
   *
   * ⚠️ 和 `handshake-timeout` 分开是这条的全部意义:超时那句话让人「再等等/再试试」,
   *    而这条已经有了确定的答案,再试一百次还是同一个错。`message` 是 server 自己说的
   *    那句(多半是英文),必须原样带到屏幕上 —— 这条链上只有它知道真原因。
   *    典型:vim-language-server 要求 `initializationOptions` 是个对象,给 null 就回
   *    `-32603 Cannot read properties of null (reading 'isNeovim')`。
   */
  | { kind: 'handshake-rejected'; serverId: string; code: number; message: string }
  /** `textDocument/definition` 没在 `ms` 内回。 */
  | { kind: 'request-timeout'; serverId: string; ms: number }
  /** 跑着跑着崩了(和 spawn-failed 分开:这条意味着它之前是好的,重启可能有用)。 */
  | { kind: 'crashed'; serverId: string; exitCode: number | null; stderr: string }
  /** 判不出 root —— 生成式项目的典型下场(§5.1)。`tried` 是找过的 marker,用来说人话。 */
  | { kind: 'no-root'; serverId: string; tried: string[] }
  /**
   * root 判出来了、server 也起来了、握手也过了,但这个 root 下**没有编译数据库**
   * ({@link LspServerSpec.compileDb})—— 它只能按单文件模式工作,跨文件跳转会空手而归。
   *
   * ⚠️ 和 `not-installed` 分开是这条的全部意义。它**已经装好、正跑着**,
   *    照 `not-installed` 那句话去重装一百遍也不会变好。该说的是「去生成一份编译数据库」,
   *    `hint` 里就是那条命令。
   *
   * ⚠️ 和 `no-root` 也不是一回事:`no-root` 是**连问都没问**(进程都没起);
   *    这条是问过了、它答了、答案是空的 —— 而空答案和「这儿真的没有定义」长得一模一样。
   *    这正是这条 problem 存在的理由。
   *
   * ⚠️ **只在一条结果都没有的时候说**(`ask.ts` 收尾那段)。跳成功了还追一句
   *    「你没有编译数据库」是正确但没用的噪音,而且每次跳转都来一遍。
   */
  | { kind: 'no-compile-db'; serverId: string; serverName: string; wanted: string[]; hint: string }
  /** 这个 server 在这个项目上被**明确关掉**了(§9 的 `项目 × server` 开关)。 */
  | { kind: 'disabled'; serverId: string }
  /**
   * 这个项目的这个 server **从来没被问过**(§9「默认全关 + 就地开」)。
   *
   * ⚠️ 和 `disabled` 分开是这条的全部意义。两者此刻的行为一样(都没跑),但屏幕上是
   *    相反的两句话:这条该当场弹「这个项目要开 <server 名> 吗」,而 `disabled` 是用户
   *    已经说过不要了 —— 再问就是**骚扰**。合成一个布尔的实现只有两种下场:要么不敢问
   *    (功能永远开不起来,而用户以为自己按的键坏了),要么问个没完。
   *
   * 问得**具体**:带 `serverName` 是为了能说「这个项目的 Swift 要不要开」,而不是
   * 「这个项目要不要开语言服务」—— 后者让人没法回答,因为他不知道代价落在哪儿。
   */
  | { kind: 'needs-opt-in'; serverId: string; serverName: string }
  /**
   * 这个 server 起来了、也认领了这个文件,但它**不会改名**(没有 `renameProvider`)。
   *
   * ⚠️ 只有 ⌥⇧R 那条路会出现。它和 `no-spec` / `not-installed` 是三件不同的事,
   *    合并任意两件都会把人指向一个解决不了问题的方向:
   *    · `no-spec`       ⇒ 「去 .selena/lsp.json 加一条」—— 加了也没用,条目已经有了
   *    · `not-installed` ⇒ 「去装」—— 装了也没用,它已经装好、正跑着
   *    · 这一条          ⇒ **没有修法**。这个语言的这个 server 就是不提供改名
   *                         (yaml/json/bash 那几个 server 全都没有),该说的是
   *                         「<名字> 不提供改名」,然后闭嘴。
   *
   * ⚠️ 带 `serverName` 不是多余:ID 是 `typescript-language-server` 这种一长串,
   *    而这句话是说给用户听的最终文案(同 `needs-opt-in` 的理由)。
   */
  | { kind: 'rename-unsupported'; serverId: string; serverName: string }
  /** 全局总开关关着(§9 第一档)。和上面两条的区别:这条跟项目无关,要去设置页开。 */
  | { kind: 'globally-disabled' }
  /**
   * **这个项目**整个关掉了语言服务(§9 第二档,`ProjectLspSettings.enabled === false`)。
   *
   * ⚠️ 不能用 `disabled` 顶替。`disabled` 说的是「<serverId> 在这个项目上关着」,而这条的
   *    真相是「这个项目**整个**关着」—— 照 `disabled` 那句话去设置页找那一个 server 的开关,
   *    会发现它根本没关,然后以为是程序坏了。而且项目关着时一个 server 都跑不了,逐个 server
   *    各报一条 `disabled` 等于把同一件事说三遍。
   */
  | { kind: 'project-disabled' }
  /**
   * 项目在远程/VM 上,而**和那台机器上的节点没说成话**(§12)。
   *
   * ⚠️ 2026-10-21 之前这条叫 `remote-unsupported`,意思是「远程项目不支持跳转」。
   *    那一期的限制**已经没有了** —— server 现在跑在节点里(§12.1),远程项目和本机项目
   *    走同一条路。留下的只有"这一趟没说成话"。
   *
   * ⚠️ **`why` 不许合成一句话。** 四种的修法毫无关系:
   *   · `unreachable`  —— VM 没在跑 / 隧道断了 ⇒ 去把引擎开起来
   *   · `stale-node`   —— VM 里那份节点程序比控制面旧,压根不认识 `lsp.*` 这几条 op
   *                       ⇒ **断开重连一次**会自动推新的(推 bundle,不是重启隧道)
   *   · `refused`      —— 节点收到了,但拒绝了(路径越界 / 形状不对)⇒ 看 `detail`
   *   · `malformed`    —— 回包形状不对 ⇒ 两侧版本对不上,查日志
   *    合成一句「远程跳转失败」的话,`stale-node` 那种(最常见、最好修)会让人去重启 VM,
   *    而真正该做的只是断开重连。
   */
  | { kind: 'remote-failed'; harnessId: string; why: 'unreachable' | 'stale-node' | 'refused' | 'malformed'; detail?: string }

/**
 * 「问过谁、谁出了什么事」—— **每一个** LSP 请求的结果里都有这两半。
 *
 * ⚠️ 下面那张四格真值表对 definition / references / documentSymbol / hover **全部成立**,
 *    只是「有没有结果」那一列换成各自的数组。别在某个请求上重新发明一套失败语义。
 */
export interface LspAsked {
  /**
   * 这次问过哪些 server。
   *
   * ⚠️ 别用 `结果.map(x => x.serverId)` 代替 —— 回了空结果的 server 不在那里面,
   *    而「问过了,它说没有」和「压根没问」在屏幕上是两句话。
   */
  asked: string[]
  /** 每个出问题的 server 自己的话。空数组 = 一个问题都没有。 */
  problems: LspProblem[]
}

/**
 * ⌥. 的结果。
 *
 * ⚠️ **`locations` 空不等于失败,`problems` 非空也不等于失败。** 四种组合都有意义:
 *
 * | locations | problems | 这是什么 |
 * |---|---|---|
 * | 非空 | 空 | 正常跳转(一条直接跳,多条进 helm) |
 * | 非空 | 非空 | **部分成功** —— 一个 server 给了答案,另一个崩了。跳,同时把问题提一句 |
 * | 空 | 空 | **「这里找不到定义」** —— server 正常回了个空。§11 明说这不是错误 |
 * | 空 | 非空 | 真失败。按 problems 逐条说人话 |
 */
export interface LspDefinitionResult extends LspAsked {
  /** 合并 + 去重后的候选,按 server 在 catalog 里的顺序排。 */
  locations: LspLocation[]
}

/**
 * 「在这个文件的这个位置上」—— definition / references / hover 共用的四个字段。
 *
 * 提成一个接口不是为了省几行,是为了让主进程那边的「决定问谁」(`askServers`)
 * 只认一种请求形状:那段逻辑(三档开关 → 远程 → 后缀 → root → 可执行文件)
 * 抄第二遍的那一刻,两条路就会开始各自漂移,而漂移的表现是**某个请求的开关不生效**。
 */
export interface LspPositionRequest {
  /** 项目相对路径。 */
  path: string
  /** 1-based 行。 */
  line: number
  /** 1-based 列。 */
  column: number
  /**
   * 编辑器里**此刻**的内容(§6)。
   *
   * ⚠️ 必选,而且**没改动也要送**。方案 ① 已定:送 buffer 内容,不走「提示先存」——
   *    不处理脏 buffer 的后果不是跳不过去,是**静默跳错行**,比跳不过去坏得多。
   *    主进程拿它和上一次的内容比,决定发不发 `didChange`。
   */
  text: string
  /** 缺省 = 当前项目。 */
  projectId?: string
}

/** 发一次 ⌥. 要带的东西。 */
export type LspDefinitionRequest = LspPositionRequest

// ── 找引用(⌥⇧/ = M-?) ───────────────────────────────────────────────────────────

/**
 * 一条引用位置。形状和 {@link LspLocation} 一样,多一个 {@link preview}。
 *
 * ⚠️ **`preview` 不是锦上添花,是这个功能能不能用的分界线。** 跳定义的候选通常只有
 *    一两条,`foo.ts 第 12 行` 就够挑;找引用一来就是几十条,全是
 *    `foo.ts 第 12 行 / foo.ts 第 48 行 / bar.ts 第 7 行` 的话,用户**没有任何依据**
 *    挑其中一条 —— 他只能一条条跳过去看,那还不如全文搜索。
 */
export interface LspReference extends LspLocation {
  /**
   * 那一行的文本(两头已 trim,过长会截断)。读不到文件时是 undefined。
   *
   * 由主进程读磁盘拿 —— **不是** server 给的(LSP 的 `references` 只回位置)。
   * 所以它反映的是**磁盘上**那一行,引用落在一份没保存的 buffer 里时可能和屏幕不一致。
   */
  preview?: string
}

/**
 * 找引用的结果。四格真值表同 {@link LspDefinitionResult},把 `locations` 换成 `references`。
 */
export interface LspReferencesResult extends LspAsked {
  /** 合并 + 去重后的引用,按 (path, line, column) 排序 —— 同一个文件的挨在一起才读得下去。 */
  references: LspReference[]
  /**
   * server 一共给了多少条(截断前)。`undefined` = 没截断。
   *
   * ⚠️ 有值时界面上**必须说出来**。一个常用符号能有上千处引用,全塞进 helm 单子会把它
   *    卡住;但悄悄只给前 200 条,用户会以为"一共就这么多",然后据此下一个错结论
   *    (比如"没人用这个函数了,可以删")。截断本身可以接受,不说才不可以。
   */
  truncated?: number
}

/** 找引用要带的东西。 */
export type LspReferencesRequest = LspPositionRequest & {
  /**
   * 结果里带不带**定义自己**那一处。缺省 true(照抄 VSCode)。
   *
   * 给 true 的理由:按 ⌥⇧/ 的人想看的是"这个符号在哪些地方出现",定义是其中最重要的
   * 一处。而且少一条的表现是**计数对不上** —— 他数到 7 处引用,搜索里却是 8 个,
   * 然后开始怀疑是不是漏了别的。
   */
  includeDeclaration?: boolean
}

// ── 文件内跳符号(⌥M j s) ───────────────────────────────────────────────────────

/**
 * 文件里的一个符号。
 *
 * LSP 的 `textDocument/documentSymbol` 有**两种返回形状**(和 definition 的三种同类):
 * 层级的 `DocumentSymbol[]`(带 `children`)和扁平的 `SymbolInformation[]`(带 `containerName`)。
 * 这里是**展平之后**的统一形状 —— 层级信息压进 {@link depth} 和 {@link container}。
 */
export interface LspSymbol {
  /** 符号名,单子上的主文本。 */
  name: string
  /**
   * LSP 的 `SymbolKind`,**1-based**(File=1 … TypeParameter=26)。
   *
   * ⚠️ **Monaco 的 `languages.SymbolKind` 是 0-based**(File=0 … TypeParameter=25),
   *    两套枚举**整体差 1**。直接把这个数塞给 Monaco 的 provider,画出来的每一个图标
   *    都是邻居那个 —— 类显示成接口、函数显示成常量。而且它**不会报错**,只是图标一直
   *    不对,排查时很容易去怀疑图标表。转换只能在 monaco-lsp.ts 那一处做。
   */
  kind: number
  /** 容器名(类名 / 命名空间)。扁平形状里 server 直接给,层级形状里是父节点的 `name`。 */
  container?: string
  /** 1-based 行。 */
  line: number
  /** 1-based 列。 */
  column: number
  /** 哪个 server 给的。 */
  serverId: string
  /** 展平前的层级深度,0 = 顶层。单子上靠它缩进,不然一个类的方法和顶层函数混成一片。 */
  depth: number
  /**
   * 整个符号从哪儿到哪儿(函数就是连函数体一起),1-based,末尾不含。⌃⌥A / ⌃⌥E / ⌃⌥H 靠它。
   * 可缺:远端跑着旧版本的节点不给,有的 server 给的只是名字那一小段。
   */
  range?: { startLine: number; startColumn: number; endLine: number; endColumn: number }
}

/** 文件内符号的结果。 */
export interface LspSymbolsResult extends LspAsked {
  /** 按 server 顺序合并;**不跨 server 去重** —— 见 `lsp-ipc.ts` 里那条注释。 */
  symbols: LspSymbol[]
}

/**
 * 问一份文件里有哪些符号。
 *
 * ⚠️ 没有 `line` / `column` —— 它问的是**整份文件**,不是某个位置。这是它和另外三个
 *    请求唯一的形状差异,也是 `askServers` 要把「位置」做成可选的原因。
 */
export interface LspSymbolsRequest {
  /** 项目相对路径。 */
  path: string
  /** 编辑器里此刻的内容(同 {@link LspPositionRequest.text})。 */
  text: string
  /** 缺省 = 当前项目。 */
  projectId?: string
}

// ── 悬停说明(鼠标,没有键位) ───────────────────────────────────────────────────

/** 一个 server 给的悬停说明。 */
export interface LspHover {
  /**
   * markdown。LSP 允许三种形状(`MarkedString` / `MarkedString[]` / `MarkupContent`),
   * 主进程全部归一成这一种 —— 渲染层不该认识协议的历史包袱。
   */
  markdown: string
  serverId: string
}

/**
 * 悬停结果。
 *
 * ⚠️ **这个请求的失败语义和另外三个不一样,别照抄。** hover 是鼠标划过就触发的,
 *    一次移动能打出十几次;另外三个都是按键触发的、低频、用户正等着答案。于是:
 *
 *    · `needs-opt-in`(这个项目还没开这个 server)在这条路上**不回 problem** ——
 *      回了的话,鼠标随便划过一个符号就弹一张「要不要开 Swift」,那是骚扰。
 *      要开 server 得由 ⌥. 或设置页那条明确的路来开。
 *    · 超时比别的请求短得多:鼠标早就移走了,等 8 秒没有任何意义。
 *
 *    `problems` 字段仍然留着,是因为「起不来 / 崩了」这类**仍然值得记**;但渲染层
 *    对 hover 的 problems 应该只记日志,不往屏幕上弹。
 */
export interface LspHoverResult extends LspAsked {
  /** 每个 server 一段。多段时渲染层用分隔线隔开,**不合并成一段** —— 两个 server 说的
   *  可能是互相矛盾的话,拼在一起会读成一句自相矛盾的说明。 */
  hovers: LspHover[]
}

/** 问悬停说明要带的东西。 */
export type LspHoverRequest = LspPositionRequest

// ── 改名(⌥⇧R = emacs 的 M-x lsp-rename) ────────────────────────────────────────
//
// ## ⚠️ 这一族是整套语言服务里**唯一会写文件**的,它的纪律和上面四条都不一样
//
// ① **只问一个 server**,不是「并发问所有人,合并去重」(§3.4 那条的**明文例外**)。
//    理由不是性能:两个 server 各回一份 `WorkspaceEdit`,两份都落盘 = 同一处被改两遍。
//    `foo` → `bar` 改两遍就是 `bar` 改成 `bar`(看着没事)或者偏移量错位之后乱砍一刀
//    (文件坏了),而**两边都不会报错** —— 去重也救不了:两份 edit 的区间可能只是
//    部分重叠,`(path,line,column)` 那把钥匙对不上。
//    见 {@link LspRenameResult.by}:到底是谁改的要报出来,不能含糊成"语言服务改的"。
//
// ② **文件级操作一律拒绝**。LSP 的 `WorkspaceEdit` 里除了 `changes`/`documentChanges`
//    还能带 `CreateFile` / `RenameFile` / `DeleteFile`(改一个 Java 类名会顺手改文件名)。
//    我们**不执行**它们,而且要**说出来**(见 {@link LspRenameResult.refusedFileOps})——
//    静默跳过的后果是 Java 里改完类名、文件名还是旧的,编译不过,而屏幕上写着"改好了"。
//
// ③ **改名之前先 `prepareRename`**。它回的是「这个位置能不能改、原来那个词是什么」,
//    用来**预填输入框**。省掉它的话,用户得自己把旧名字敲一遍(光标在词中间时连选都选不中),
//    而且"这个位置根本不能改名"会等到他敲完新名字、按完回车才说。

/**
 * 一处文本改动。**项目相对路径 + 1-based 闭开区间**。
 *
 * ⚠️ 坐标系和这个文件里其它所有东西一致(1-based),**不是** LSP 原生的 0-based ——
 *    转换只在 `lsp/client.ts` 的 `toLspPosition`/`fromLspPosition` 两个函数里发生。
 *    在这儿留一个 0-based 的字段,等于把那条纪律变成"看注释记着点"。
 *
 * ⚠️ `end` 是**开区间**(和 Monaco 的 `IRange` 同构):`startColumn=1, endColumn=4`
 *    盖住的是第 1~3 个字符。这是为了让渲染层能原样塞进 `editor.executeEdits`,
 *    中间不做任何 ±1 —— 这种地方的 off-by-one 表现是"改名之后少/多吃一个字符",
 *    而它不报错。
 */
export interface LspTextEdit {
  /** 项目相对路径。⚠️ 项目外的编辑**到不了这儿**:`ask.ts` 那层已经把它们拒了(见
   *  {@link LspRenameResult.refusedOutside})—— 文件沙箱只认项目内。 */
  path: string
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
  /** 替换成什么。空串 = 删掉这一段(协议允许,虽然改名场景下基本不出现)。 */
  newText: string
}

/**
 * 改名之前那一问:这个位置能不能改、原来那个词是什么。
 *
 * ⚠️ `range` 为 null 有**两种**完全不同的来源,而它们在屏幕上是两句话:
 *    · server 明确说"这儿不能改"(回了 null)—— 比如光标停在关键字 / 字符串里
 *    · server 压根**没有** `prepareProvider`(只有 `renameProvider: true`)——
 *      这种情况**不是拒绝**,照样可以改,只是预填不了旧名字。
 *    所以 {@link canRename} 是独立的一格,别拿 `range !== null` 去推它。
 */
export interface LspPrepareRenameResult extends LspAsked {
  /** 要改的那个词在文件里的位置(1-based,闭开)。null = 没拿到(见上面两种来源)。 */
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | null
  /**
   * 预填进输入框的旧名字。null = 拿不到,渲染层就留空。
   *
   * ⚠️ 别用"从 buffer 里按 range 切一刀"代替:server 回的 `placeholder` 可能和源码里
   *    那段字**不一样**(Rust 的 `r#type`、TS 的 `"quoted-prop"`),切出来的那一刀
   *    带着语法噪声,用户得先删掉它才能打字。
   */
  placeholder: string | null
  /**
   * 这个位置**能不能**改名。
   *
   * false 的唯一来源是 server 明确说不行。「没问到任何 server」那一格看 `asked`
   * (空 = 压根没问),和四格真值表同一条纪律。
   */
  canRename: boolean
  /** 答这一问的那个 server。null = 一个都没答上。 */
  by: string | null
}

/** 问「这儿能不能改名」要带的东西。 */
export type LspPrepareRenameRequest = LspPositionRequest

/**
 * 改名的结果 —— **一份还没落盘的改动清单**。
 *
 * ⚠️ 主进程**不替你落盘**。edits 回到渲染层,由它分两路走:开着的文件走
 *    `editor.executeEdits`(留在脏 buffer 里,⌘Z 能撤),没开的走 `lsp:applyRename`
 *    写磁盘。全走磁盘的后果是**吃掉没保存的改动**,而且更坏:偏移量是按脏 buffer
 *    算出来的,拿去改磁盘上那份旧的,改的是**错的位置**,不报错。
 *
 * 四格真值表照旧成立(`edits` 空 / 非空 × `problems` 空 / 非空),空 edits 那一格的
 * 话是「这个 server 说这儿没有可改的」—— 不是错误。
 */
export interface LspRenameResult extends LspAsked {
  /** 按 `path` 分好组、同一文件内**从后往前**排好序的改动(见 {@link LspTextEdit})。
   *
   *  ⚠️ 倒序不是风格:从前往后应用的话,第二处 edit 的行列号已经被第一处改动挪过了。
   *     排序在主进程做一次,渲染层和磁盘那两条落盘路才能都原样用。 */
  edits: LspTextEdit[]
  /**
   * **这一次是谁改的。** null = 一个 server 都没答上。
   *
   * ⚠️ 必须报出来,而且界面上要说。一个文件被 tsserver 和 eslint 同时认领时,
   *    「谁改的」决定了用户该不该信这一刀 —— 含糊成"语言服务改的"等于让他闭着眼睛接受。
   */
  by: string | null
  /**
   * server 要求的**文件级操作**(建/删/改名文件)被拒掉了几件。
   *
   * ⚠️ 非 0 时界面上**必须说**(见这一节顶上的 ②):Java/Kotlin 改类名会连带要求改文件名,
   *    我们不执行 —— 不说的话,用户看到"改好了",而工程编译不过。
   */
  refusedFileOps: number
  /**
   * 落在**项目外**、因此被拒掉的编辑有几处。
   *
   * ⚠️ 同样必须说。改一个被 `node_modules` 里的 .d.ts 引用的符号时真会出现 ——
   *    这一刀没改全,而"改名"这个操作最怕的就是改了一半。
   */
  refusedOutside: number
}

/** 发一次 ⌥⇧R 要带的东西。 */
export interface LspRenameRequest extends LspPositionRequest {
  /**
   * 新名字。
   *
   * ⚠️ 主进程**不校验它是不是合法标识符** —— 合法性是**每种语言各自**的事
   *    (Rust 能用 `r#match`、Scala 能用反引号包任意字符、Erlang 的原子又是另一套)。
   *    在控制面写一套"通用标识符规则"的结果是把合法的改名拒掉,而这个仓库的纪律是
   *    让懂的那一方说话:server 自己会在 `rename` 里回 error,那条原样报给用户。
   *
   * ⚠️ 空串在这儿**直接拒**(渲染层就该拦住),理由不是语法:空串的
   *    `WorkspaceEdit` 是一份"把这个符号的每一处都删掉"的清单。
   */
  newName: string
}

/**
 * 把改动写到**磁盘**上(= 那些此刻没在编辑器里开着的文件)。
 *
 * ⚠️ 这条通道**刻意不带位置、不带 server**:它不问 LSP 任何东西,只是"按这份清单改字"。
 *    谁该走这条、谁该走 `executeEdits`,由渲染层按"这个文件开着没"分 —— 它是唯一知道
 *    哪些 buffer 开着、哪些是脏的那一层。
 */
export interface LspApplyRenameRequest {
  projectId?: string
  /** 只放**没开着**的那些文件的改动。开着的放进来 = 脏 buffer 被磁盘上那份覆盖。 */
  edits: LspTextEdit[]
}

/**
 * 落盘的结果。
 *
 * ⚠️ 这是整条改名路上**唯一会留下一半**的一步,所以它的回包必须能把"改了哪几份、
 *    哪几份没改成"说清楚。一个布尔在这儿是说假话:改名改了一半的工程编译不过,而
 *    用户需要知道该去修哪几个文件。
 */
export interface LspApplyRenameResult {
  /** 全部写成了。false 时看下面两张名单。 */
  ok: boolean
  /** 真正写成功的文件(项目相对路径)。**失败时这几份已经改了**,不会回滚。 */
  written: string[]
  /**
   * 写的时候发现磁盘上那份比我们读到的新 —— 有人(多半是 AI)在这几十毫秒里改了它。
   *
   * ⚠️ 和 `failed` 分开报,理由是修法不同:冲突该重做一次改名(文件已经变了,
   *    偏移量作废),读不到该去看那个文件还在不在。
   */
  conflicts: string[]
  /** 读不到 / 写不进(越界、隧道断了、文件没了)。 */
  failed: string[]
}

/** 一个 server 此刻的样子。设置页那张表 + 观察期要看的 RSS 都从这儿来。 */
export interface LspServerStatus {
  spec: LspServerSpec
  /** 四档发现链解析出来的绝对路径;null = 没找到(= 没装)。 */
  resolvedPath: string | null
  /** 在哪一档找到的。`resolvedPath` 为 null 时是 undefined。 */
  resolvedFrom?: LspResolvedFrom
  /** 这个项目上开没开(§9 的 `项目 × server` 交叉开关)。 */
  enabled: boolean
  /** 此刻活着的实例,一个 root 一个。 */
  running: LspInstanceStatus[]
}

/** 一个活着的 server 实例 —— 池子的键是 `(serverId, root)`,不是 server,也不是项目。 */
export interface LspInstanceStatus {
  /** 绝对路径。 */
  root: string
  pid: number
  /** 握手完成没有。false = 还在 initialize。 */
  ready: boolean
  /**
   * 当前 RSS(字节)。
   *
   * ⚠️ 决策 ⑥ 2026-10-20:内存预算的阈值**刻意留空,先观察**。这个字段和下面的
   *    `peakRss` 就是那段观察期要产出的数 —— 没有它,「用一段时间再定」到时候
   *    依然没有依据,只能再编一个。
   */
  rss: number
  /** 这个实例活着期间 RSS 的峰值(字节)。 */
  peakRss: number
  /** 上次从 spawn 到 `initialize` 返回花了多久(毫秒)。§8.2 拿它当「冷启动有多贵」的粗代理。 */
  startupMs: number
  /** 上次被用到的时间戳。驱逐排序的最后一档(§8.2)。 */
  lastUsedAt: number
}

/** 整体状态。 */
export interface LspStatus {
  /**
   * 全局总开关(§9 第一档)。关了的话整个 Selena 都不跑语言服务。
   *
   * ⚠️ 和 `projectEnabled` **必须分开两个字段**,不许合并成一个 `enabled: 全局 && 项目`。
   *    合并之后设置页画出来的那个开关是个**说不出自己在说谁**的开关:用户看到它是关的,
   *    打开它(开的是项目那一档),界面上却还是关的 —— 因为真正关着的是全局那一档。
   *    他会认为这个开关坏了,而程序一个字都没说错。
   */
  globalEnabled: boolean
  /** 这个项目开没开(§9 第二档)。全局开着时才有意义。 */
  projectEnabled: boolean
  /**
   * 第二档那个开关管的是**哪个项目**。null = 此刻没有打开的项目。
   *
   * ⚠️ 设置页是全局的,而这一档是项目级的 —— 不把名字说出来,那个开关就是在问
   *    「要不要给某个项目开」。用户按下去之后不知道自己改了谁的设置。
   */
  projectName: string | null
  /**
   * 这个项目跑在远程/VM 节点上(§12)。
   *
   * ⚠️ 2026-10-21 之前这一位的意思是「整页的开关都是空操作」。**现在不是了** ——
   *    server 跑在节点里,远程项目和本机项目走同一条路,开关照样有用(它决定每趟请求
   *    带过去的 gates)。
   *
   * 它现在要说的是另一件事:**下面那张表说的是哪台机器**。`servers`/`configErrors`/
   * `totalRss` 全部来自节点 —— 不标出来的话,用户会拿 VM 里的「装没装」去对照 mac 上的
   * `which gopls`,然后得出一个完全错误的结论。
   */
  remote: boolean
  /** `remote` 为 true 时,是哪台。界面上要把名字说出来(见 `remote`)。 */
  harnessId?: string
  /**
   * 下面那张表说的是**哪台机器**(§16.4)。默认跟着项目走,用户可以在设置页上改。
   *
   * ⚠️ 和 `projectHarnessId` 不是一回事。两个值不同 = 用户正在看**另一台机器**上的
   *    装机情况(常见用法:项目在本机,但想先把 server 装进 VM 里备着)。界面上必须
   *    看得出来,否则他会拿这张表去解释自己项目里的跳转为什么不工作。
   */
  target: string
  /** 这个项目自己跑在哪台机器上。`target` 不等于它的时候,那张表就不是在说这个项目。 */
  projectHarnessId: string
  /**
   * 能挑的机器:本机那条 + 已配置的每一台引擎。
   *
   * ⚠️ 这张单子来自**控制面的引擎表**,不是去每台机器上探活探出来的。连不上的引擎
   *    照样在单子里 —— 挑中它会得到一句「连不上节点 xx」,那比它凭空消失好查
   *    (消失的话用户只会以为自己记错了)。
   */
  targets: { id: string; name: string; remote: boolean }[]
  /**
   * 问节点要这张表的那一趟**没说成话**(VM 没开机、节点比控制面旧、回包形状不对)。
   *
   * ⚠️ 这时 `servers` 是空的 —— 而「这台机器上一个条目都没有」和「没问出来」在屏幕上
   *    是两句完全不同的话。不给这个字段的话,设置页会画成前者,用户会去 VM 里装 server,
   *    而真相可能只是 VM 没开机。
   */
  remoteProblem?: LspProblem
  /**
   * **`target` 那台机器**算哪一档下载产物(§16.3)。设置页据此判一条 `download` 档
   * 条目在那台机器上能不能装。
   *
   * 三态,界面上是三句不同的话 —— 合并任意两个都会说错:
   * · `LspPlatform`  —— 认出来了。有没有产物按它查。
   * · `null`         —— 认出来了,但不是我们支持的四种(freebsd / 32 位 arm):
   *                     **永远不会有产物**,该让用户去看那条 `hint`。
   * · `undefined`    —— **没问出来**:那台引擎连不上,或者它的节点比控制面旧、
   *                     那一版压根不报这个字段。该说的是"升级/连上那台引擎",
   *                     不是"没有产物"。
   *
   * ⚠️ 缺席时**不许拿控制面这台顶**。mac 控制面 + linux VM 节点是最常见的配置,
   *    顶上去的后果是给用户画一个能点的「安装」按钮,点完下一个跑不了的包 ——
   *    而全程零报错。
   */
  targetPlatform?: LspPlatform | null
  /**
   * **`target` 那台机器**上有哪几个语言工具链(P5-c)。设置页据此判一条 `toolchain`
   * 档条目在那台机器上能不能装。
   *
   * 两态,和 `targetPlatform` 同构:
   * · `LspToolchain[]` —— 探过了,这就是有的那几个。**空数组 = 探过了,一个都没有**,
   *                       是一个确切的答案,不是"没问出来"。
   * · `undefined`      —— **没问出来**:那台节点连不上,或者它上面的节点程序比控制面
   *                       旧、那一版还不报这个字段。
   *
   * ⚠️ `[]` 和 `undefined` 分开,和 `items: null` ≠ `items: []` 是同一条纪律。合并的
   *    后果:一台连不上的机器会被说成"这台机器上没有 cargo",用户据此去装 rust ——
   *    而真相是那台 VM 没开机。
   *
   * ⚠️ 同 `targetPlatform`:缺席时**不许拿控制面这台顶**。我的 mac 上有 cargo 不代表
   *    那台 Linux VM 上有。
   *
   * ⚠️ 过线的只有**这个枚举数组**,没有路径、没有版本号、没有 argv。节点报的是
   *    「我这儿有 cargo」,不是「我的 cargo 在 /usr/local/bin/cargo」—— 后者没有任何
   *    界面用得上,却把一条机器内部路径送过了线。
   */
  targetToolchains?: LspToolchain[]
  /**
   * **`target` 那台机器**上有哪几个语言运行时、各自什么版本(P5-d)。设置页据此判
   * 一条带 `needsRuntime` 的 A′ 档条目在那台机器上装下去**跑不跑得起来**。
   *
   * 两态,和 `targetToolchains` 同构:
   * · `{}`        —— 探过了,一个都没有。是确切答案。
   * · `undefined` —— 没问出来(节点连不上 / 它那一版还不报这个字段)。
   *
   * 值是**版本字符串**不是布尔,理由在 {@link LspRuntime}:`java` 在不等于能跑,
   * kotlin 那条要 11+,而一台只有 Java 8 的机器上下 87MB 下去照样是个哑巴。
   *
   * ⚠️⚠️ **这个版本号只许用来和 `min` 比大小。** 不许拼进 URL、不许拼进 argv、
   *    不许用来索引任何表。它是从**对面那台机器**回来的字符串,而 `/rpc` 的鉴权
   *    只有一个 Bearer 令牌 —— 当成路径片段用的那一刻,一个回 `../../x` 的节点就能
   *    指使控制面去取任意东西。`remote-fs.ts` 的 coerce 会按
   *    `/^[0-9]+(\.[0-9]+){0,3}$/` 卡一道,但那是第二道闸,不是让这儿可以放松。
   *
   * ⚠️ 同 `targetToolchains`:缺席时**不许拿控制面这台顶**。我的 mac 上有 JDK 21,
   *    不代表那台 VM 上有 java。
   */
  targetRuntimes?: Partial<Record<LspRuntime, string>>
  /**
   * **`target` 那台机器**上哪几门运行时探出了确切的坏消息(§16.12 ④)。
   *
   * 和 `targetRuntimes` 是**互补**的两格,不是一格的两种写法:
   * · `targetRuntimes.jvm` 有值        → 能跑,版本是这个
   * · 两格都空                          → 这台机器上没有 Java
   * · 这一格有 `home-invalid`           → **有 Java,但按启动脚本的口径跑不到它**
   *
   * 第三种是 2026-10-24 真遇上的那种,而它在前两种的词汇里**说不出来** —— 只能被说成
   * 「没有 Java」,然后用户去装一个他已经有的 JDK。整段理由在 {@link LspRuntimeProblem}。
   *
   * 两态同 `targetRuntimes`:`{}` = 探过了没毛病,`undefined` = 没问出来。
   */
  targetRuntimeProblems?: Partial<Record<LspRuntime, LspRuntimeTrouble>>
  /** catalog 里的全部条目,装没装都在。设置页要画「没装」那一行。 */
  servers: LspServerStatus[]
  /**
   * 读 `userData/lsp/servers.json` / `<项目>/.selena/lsp.json` 时出的错(一条一句)。
   *
   * ⚠️ 这是用户**手写**的两份 json。写坏了的后果是那一层的条目整个不生效,而他刚加的
   *    那个 server 就这么"没反应" —— 不在界面上说,他只能靠猜。条目表是空的时候尤其要说:
   *    「没有条目」和「条目文件第 7 行少个逗号」是完全不同的两件事。
   */
  configErrors: string[]
  /**
   * 所有活着的实例 RSS 之和(字节)。
   *
   * 封顶按这个量,不按 server 个数(决策 ⑪):tsserver 吃几百 MB、bash-language-server
   * 吃几十 MB,按个数封顶等于把这两个当一回事。
   */
  totalRss: number
  /**
   * 内存预算上限(字节);**null = 不封顶**。
   *
   * ⚠️ 默认就是 null,这是决策 ⑥ 的原话落地:「阈值先不定,等使用一段时间根据实际情况来定」。
   *    机制(§8.1 求和 + §8.2 防颠簸驱逐)照常实现,**但不许在这里填一个没量过的默认值**
   *    —— 那样它会静悄悄变成「调优过的默认值」,而它不是。
   */
  budgetBytes: number | null
  /**
   * 「允许从上游下载 server 的二进制」这件事,用户同意过没有(§4 的权限卡,方案 B)。
   * null = 没问过 / 已撤销。
   *
   * ⚠️ 和上面那些**不一样**:它不跟着 `target` 变。方案 B 的一次同意管住所有后续下载,
   *    含装进虚拟机的那些 —— 所以这一位在哪台机器的表上都是同一个值。设置页要据此
   *    画出「已允许」那一行和撤销的入口:一次管到底的同意,**必须有一个收回去的地方**,
   *    否则它是一扇只能开不能关的门。
   */
  downloadConsent: LspDownloadConsent | null
}

// ── 扩容语言:可以挑的那张单子(§3.2)──────────────────────────────────────────

/**
 * 挑拣单子里的一行。**不是** {@link LspServerSpec} ——
 * 这是"要不要加它"这个决定需要的全部信息,仅此而已。
 *
 * ⚠️ 为什么不直接把 spec 发过去:单子上有五十来条,每条的 `rootMarkers` /
 *    `initializationOptions` / `command.argv` 对**做这个决定**毫无帮助,而且
 *    `argv` 一旦落进渲染层,"渲染层能不能指定装什么"就又成了一个要回答的问题。
 *    少发等于少一条要守的边界。
 */
export interface LspKnownEntry {
  id: string
  /** 界面上的名字,比如 'C / C++ / Objective-C (clangd)'。 */
  name: string
  /** 认哪些文件。单子上要显示它 —— 「Kotlin」这个名字回答不了"我的 .kts 算不算"。 */
  fileMatch: string[]
  /**
   * 搜索别名('c++' / 'js' / 'k8s' / '前端')。
   *
   * ⚠️ 渲染层**要拿它参与过滤**,不只是显示。用户敲的是心里那个名字,而它常常
   *    既不是 id 也不是 name —— 只按 name 过滤的话,搜「c++」的人会得出
   *    「这里没有 C++」的结论,而表里明明有 clangd。
   */
  keywords: string[]
  /** 怎么装。`undefined` = 这条条目没说(要自己把可执行文件放进 PATH)。 */
  install?: LspInstallSpec
  /**
   * 这一条此刻是什么处境。三种在界面上是**三句不同的话**,不能合成"能不能点":
   * - `builtin`   —— 内置的,一直在表里,**没法加也没法移除**
   * - `added`     —— 已经挑过了,在表里;能移除
   * - `available` —— 还没挑;能加
   */
  state: 'builtin' | 'added' | 'available'
}

// ── 安装(§4)────────────────────────────────────────────────────────────────────

/**
 * 装到哪一步了。
 *
 * ⚠️ **没有百分比,这是机制决定的,不是偷懒。** 远程那一档走节点 RPC,而 `/rpc` 是严格的
 *    一问一答、没有推送通道(`harness/node/entry.ts` 只在收完整个 body 后一次性回包)。
 *    控制面能做的是**轮询**「现在到哪一步了」,拿不到 npm 的字节进度。所以这里给的是
 *    **阶段 + 最近一行输出**:它能回答「还活着吗」和「卡在哪一步」,回答不了「还要多久」。
 *    硬编一个假的百分比比没有更坏 —— 它会在 90% 上停三分钟。
 */
export type LspInstallPhase =
  /** 排队/建目录,还没碰网络。 */
  | 'preparing'
  /** npm 正在跑。实测装 typescript-language-server + typescript 约 21s(npmmirror)。 */
  | 'installing'
  /** 装完了,正在把可执行文件接到发现链的 managed 那一档上。 */
  | 'linking'
  | 'done'
  | 'failed'

/** 安装进度的一拍。`note` 是给人看「还活着」的,不要拿它做判断。 */
export interface LspInstallProgress {
  serverId: string
  phase: LspInstallPhase
  /** 最近一行 npm 输出(已截断)。没有就是没有,不要填占位文案。 */
  note?: string
}

/**
 * 一个安装任务此刻的样子。
 *
 * ⚠️ 这是**节点那一档专用**的形状:`lsp.install`(起)和 `lsp.installStatus`(轮询)
 *    回的是同一个它。本机那一档不需要 —— 控制面直接 await 那个 Promise,进度走事件通道。
 *    两条路最后都收敛到 {@link LspInstallOutcome},渲染层只认那一个。
 */
export interface LspInstallState extends LspInstallProgress {
  resolvedPath?: string
  error?: string
}

/** 一次安装的终局。 */
export interface LspInstallOutcome {
  serverId: string
  ok: boolean
  /**
   * 成功时:**重新走一遍发现链**解出来的绝对路径,而且必然在 managed 那一档。
   *
   * ⚠️ 这个字段不是"我把文件写到哪儿了"的回声,是一次**独立复核**:装完之后
   *    `resolveCommand` 真的能在 managed 档找到它吗?少了这一步,"npm 退出码是 0"
   *    就被当成了"装好了" —— 而 npm 装完一个**没有 bin 的包**退出码同样是 0,
   *    表现是设置页刷新后那一行还写着「没装」,没有任何一句话解释为什么。
   */
  resolvedPath?: string
  /** 失败时:一句能照着查的话(npm 的错误尾部 / 哪一档不支持)。 */
  error?: string
  /**
   * **什么都没发生,因为还没问过用户**(§4 的权限卡)。
   *
   * ⚠️ 这不是一种失败,尽管 `ok` 是 false。渲染层必须**先判这个字段再判 `error`** ——
   *    当成失败画出来的话,用户看到一条红色的「装不上」,而真相是 Selena 在等他点"好"。
   *    `error` 那一行照样填着,是给任何没认识这个字段的旧渲染层留的退路(它至少会
   *    把「要先同意」这句话摆出来,而不是一片空白)。
   */
  needsConsent?: LspDownloadAsk
}

/**
 * 那张权限卡上要印的东西 —— **用户点"好"之前必须看见的全部事实**。
 *
 * 2026-10-22 用户在 A/B/C 三个方案里选了 **B**:只在第一次下载时问一次,之后记住。
 * 这决定了这张卡的内容和 A 不一样:它不只要说"这一次要下什么",还必须说**这次同意
 * 覆盖多大范围** —— 以后每一条 download 档的 server(包括以后才加进单子的)都不会再问。
 * 不把这句话印在卡上的话,这次点击就不是知情同意,而是一张被用一次之后悄悄续期的票。
 */
export interface LspDownloadAsk {
  serverId: string
  /** 人能认的名字('TOML (Taplo)'),不是 id。 */
  serverName: string
  /** 下载地址**原文**。版本号就在这串里,所以不单独拆一个 version 字段出来 —— 拆了就有两个出处,而用户真正会去核对的是这一串。 */
  url: string
  /** 内容校验和。对不上就硬失败(不是警告),见 `lsp/download.ts`。 */
  sha256: string
  /** 装到**哪台机器**上(名字,不是 harness id)。§16.4 的目标机器选择器选的那台。 */
  targetName: string
}

/**
 * 用户同意过那一次留下的凭据。null = 没问过 / 已撤销。
 *
 * ⚠️ 落盘在 `userData/lsp/settings.json`,**只在控制面这一台**。它不跟着项目走、也不
 *    跟着目标机器走:方案 B 的意思就是一次同意管住所有后续下载,含装进虚拟机的那些。
 */
export interface LspDownloadConsent {
  /** Unix ms。 */
  at: number
  /** 第一次是为哪条 server 同意的。 */
  serverId: string
  /** 当时卡上印的那个 url。 */
  url: string
}

// ── 诊断(P3-c2:**推送模型**,方案 §17)───────────────────────────────────────────
//
// 和上面七个请求都不一样:没有"按一下"那个时刻,server 什么时候吐我们什么时候收。
// 三件事在这一段里定死,每一件都有一个"写错了不报错"的失效形态:
//   ① severity 用**字符串**,不用数字(见 LspSeverity 的注释);
//   ② 一次推送是某个 server 对某个文件的**全量快照**,不是增量(见 LspDiagnosticsPush);
//   ③ 文档版本号的编号源是**渲染层**,主进程原样透传(见 LspDocSyncRequest)。

/**
 * 问题的严重程度。
 *
 * ⚠️ **刻意用字符串,不用数字** —— 这条链路上有**两套互不相同的数**:
 *    LSP 的 `DiagnosticSeverity` 是 `1=Error 2=Warning 3=Information 4=Hint`,
 *    Monaco 的 `MarkerSeverity` 是 `Error=8 Warning=4 Info=2 Hint=1`。
 *    两头都是"小整数",传串了**不会报错**,表现只是屏幕上全部变成同一个颜色
 *    (或者错误被画成提示)。用字符串过线,两次映射就都得显式写出来、各自能单测。
 */
export type LspSeverity = 'error' | 'warning' | 'info' | 'hint'

/**
 * LSP 的数字 → 我们的字符串。
 *
 * ⚠️ 下标从 1 开始,`[0]` 是占位。LSP 规范里没有 0 这一档,但 server 真的会漏发这个字段
 *    (它是可选的),那时按规范要当成 `error` —— 所以缺省落在 `'error'` 而不是 `'hint'`:
 *    把一条错误显示成提示,用户会直接忽略它。
 */
export const LSP_SEVERITY: readonly LspSeverity[] = ['error', 'error', 'warning', 'info', 'hint']

/** 一条诊断。行列全是 **1-based**,和本文件其它位置一致。 */
export interface LspDiagnostic {
  /** 1-based 行。 */
  line: number
  /** 1-based 列。 */
  column: number
  /** 1-based,闭区间的末尾(画波浪线要画到哪)。 */
  endLine: number
  /** 1-based。 */
  endColumn: number
  severity: LspSeverity
  message: string
  /** server 的规则号 / 错误码(ts 的 `2304`、eslint 的规则名)。没有就是 null。 */
  code: string | null
  /** server **自报**的来源名(`ts` / `eslint`)。⚠️ 和 serverId 是两回事,见下。 */
  source: string | null
}

/**
 * 一次诊断推送 —— 某个 server 对某个文件的**最新全量快照**。
 *
 * ⚠️ **`items` 是全量,不是增量。** 空数组是有意义的:它说"这个 server 认为这个文件干净了",
 *    收到它必须真的把那一组 marker 清掉。当成"没变化"跳过的话,修好的错误会一直挂在屏幕上。
 *
 * ⚠️ **按 `serverId` 分组,一组都不许和别组合并或去重。** 这和决策 ⑨(读类结果要去重)
 *    **方向相反**,理由在 §17.3:TypeScript 报「declared but never read」、ESLint 报
 *    「assigned a value but never used」,位置一样、话也几乎一样,但**修法不同**
 *    (一个改代码,一个可能是改配置)。合并掉就把"该去动哪儿"弄丢了。
 *    Monaco 的 `setModelMarkers(model, owner, markers)` 天生按这个维度切 —— `owner`
 *    放 `serverId`,互不覆盖,某个 server 挂了只清它自己那一组。
 */
export interface LspDiagnosticsPush {
  projectId: string
  /** 项目相对路径。 */
  path: string
  /** 哪个 server 说的 —— 这就是 Monaco `setModelMarkers` 的 `owner`。 */
  serverId: string
  /** 这个 server 眼里这个文件的**全部**问题。空数组 = 干净。 */
  items: LspDiagnostic[]
  /**
   * 这包空数组是**收摊**,不是「它看过了,干净」(P3-c2-3 补,2026-10-23 真 Electron
   * 探针逮到)。
   *
   * ## 为什么必须分开
   *
   * `items: []` 身上压着两件意思完全相反的事:
   *  · server 真的说「这份文件我看过了,没有问题」—— 这是**结论**;
   *  · 这个 server 的进程被收掉了(关总开关 / 关项目 / 关这一条 / 重启),它画过的红线
   *    得跟着清走 —— 这是**没有结论了**。
   *
   * 不分的后果实测过:关掉总开关的那一秒,`DocBuffers.clear()` 逐 server 推一包空的,
   * 渲染层把它记成"看过了、零个问题",底部那行字于是写**「没有问题」**。而真相是
   * 从这一刻起再没有任何人在看这份文件 —— **一句假话,长得和好消息一模一样**,
   * 正是 §17 整节要消灭的那种失效。
   *
   * ⚠️ 收摊的那一包**不能干脆不推**:红线还挂在屏幕上,不推就永远清不掉。所以只能
   *    推一包空的 + 一个说明它是哪种空的标记。
   */
  cleared?: true
}

/**
 * 把一份 buffer 的状态同步给 server(`didOpen` / `didChange` 共用这个形状)。
 *
 * ⚠️ **`version` 的编号源是渲染层,主进程原样透传,绝不在中间重编。** 这是 §6 决策 ①
 *    带来的那条纪律在推送模型下的样子,也是 §17.2 那个静默坑:
 *    读请求(`definition` / `rename` …)的签名里**仍然带 `text`**,它们进来也会同步文档。
 *    两条路都给同一个 uri 编号的话号会撞,而撞了之后 server 按规范可以直接丢掉那条
 *    `didChange` —— 它手上停在几次编辑之前的内容,红线画在错的行、⌥. 跳到错的行,
 *    **两边都不报错**。所以一份文档只能有一个编号源,靠 `owner` 钉住(见 `lsp/client.ts`)。
 */
export interface LspDocSyncRequest {
  /** 项目相对路径。 */
  path: string
  /** 编辑器里此刻的内容。全量,不是增量(§6:增量要在主进程维护逐字符一致的镜像)。 */
  text: string
  /** **渲染层编的号**,每次改动递增。主进程透传。 */
  version: number
  /** 缺省 = 当前项目。 */
  projectId?: string
}

/**
 * 关掉一份 buffer。
 *
 * ⚠️ 这一条**现在完全没有** —— 按需模型从来不关文档(`client.ts` 的 `docs` 只增不删),
 *    是诊断把这笔欠账变成了必须还的:不发 `didClose`,server 手上"打开着的文档"越攒越多,
 *    而且 §17.2 那个 `owner` 也降不回 `'ondemand'`。
 */
export interface LspDocCloseRequest {
  /** 项目相对路径。 */
  path: string
  /** 缺省 = 当前项目。 */
  projectId?: string
}

/**
 * 这份文件此刻**有没有人在替它看病**(P3-c2-3,方案 §17.7)。
 *
 * ## 为什么要有这一条
 *
 * §11 那张失败表整张的形状是「**你按了 ⌥.,然后……**」—— 每一种失败都有一个"按下去"的
 * 时刻可以挂一句话。诊断**没有那个时刻**,所以它的失败形态是「屏幕上干干净净,什么都
 * 没有」,而那同时也是「代码没问题」的样子。**用户分不出这两件事**:
 *
 * | 为什么没红线 | 不说的话看到的 |
 * |---|---|
 * | 代码真的没问题 | 干净 ✅ |
 * | 这个语言没配 server | 干净 ❌ |
 * | server 开关没开(§9) | 干净 ❌ |
 * | server 还没起来(搭便车,没按过 ⌥.) | 干净 ❌ |
 * | server 挂了 / 被驱逐 | 干净 ❌ |
 * | 远程轮询断了 | 干净 ❌ |
 *
 * 所以要一个**常驻**的指示 —— 它守的是"没有东西"这个状态,而**任何瞬时提示都守不住它**。
 *
 * ## 为什么是一组正交的格子,不是一个 union
 *
 * 这几件事**会同时成立**:一个 `.tsx` 可以同时被 typescript(开着)和 eslint(没表过态)
 * 认领。做成 union 就得在主进程里替用户挑一个"最重要的",而那个挑法会把另一件事藏掉 ——
 * 正是这条指示要消灭的病。
 *
 * ⚠️ **这里面一格都不是"有没有红线"。** 红线的数目渲染层自己数得出来(它手上就是那些
 *    marker),跨线再报一份的话两份一定会不一致,而表现是指示牌上写着"没有问题"、
 *    屏幕上却画着三条红线。
 */
export interface LspDocState {
  /** 整个关着。`null` = 没关。 */
  disabled: 'global' | 'project' | null
  /** 这个后缀压根没有条目时的后缀(`.f90`),否则 `null`。 */
  noSpec: string | null
  /** 认领了这个文件、而且开关**开着**的那些 server。空 = 没人管这个文件。 */
  ready: string[]
  /** 认领了、但用户**还没表过态**的(§9 那张 opt-in 卡该出现的地方)。 */
  needsOptIn: string[]
  /**
   * 远程项目才有。
   *
   * · `pending` —— 第一趟 `lsp.docSync` 还在路上。**是一个真实状态,不是"不知道"**:
   *   远程档最坏要 ≈2s 才见红线(节流 + 轮询),这两秒里屏幕是干净的。
   * · `ok` —— 那台机器收下了这份 buffer。
   * · `unreachable` —— 够不到那台机器。这一种最要紧:它和"代码没问题"长得一模一样。
   */
  remote: { harnessId: string; status: 'pending' | 'ok' | 'unreachable' } | null
}

/** 某份文件的 {@link LspDocState} 变了(主进程 → 渲染层的事件)。 */
export interface LspDocStatePush {
  projectId: string
  /** 项目相对路径。和 `LspDiagnosticsPush.path` 逐字一致。 */
  path: string
  state: LspDocState
}
