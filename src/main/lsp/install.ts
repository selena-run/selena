// ─────────────────────────────────────────────────────────────────────────────
// 装一个 server —— **控制面和执行节点跑的是这同一份**。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §4 + §12.3 ①。
//
// ## 为什么和 `ask.ts` 一样要共用
//
// 两侧唯一的差别是**装到哪个目录**:控制面是 `app.getPath('userData')`,节点是
// `~/.selena-lsp`(宿主的 userData 在那台机器上不存在)。除此之外,「装哪些包、
// 怎么接到发现链上、怎么算装成功了」必须**一个字都不差** —— 抄第二遍的表现是
// 「同一个 server 在 mac 上装好了、在 VM 里装完还是说没装」,而两边的日志都干干净净。
// 所以这个文件只收一个 `userDataDir` 入参,不去碰 `app` 也不去碰 `homedir()`。
//
// ## 三条纪律(照抄 `android-runtime.ts`,§4)
//
//  ① **隔离。** 装进 `<userDataDir>/lsp/<id>/`,不往用户的全局 npm / brew 里写一个字节。
//     理由是那句老话:用户手上的开发环境是他的,我们没资格改。
//  ② **装完要复核,不信退出码。** `npm` 装一个**没有 bin 的包**退出码同样是 0。只认
//     `resolveCommand` 能不能在 **managed** 那一档重新找到它 —— 见 `verify()`。
//  ③ **失败不留半成品接到发现链上。** bin 软链**只在 npm 成功之后**才建。半装状态下
//     发现链落空 = 界面上写「没装」,那是真话;而一个指向坏文件的 managed 路径会让
//     界面写「Selena 装的 · <路径>」然后每次跳转都失败 —— 那种坏要难查一个数量级。
//
// ## `download` 这一档(§16,2026-10-22 补上)
//
// 它是联网出口里最危险的一档:任意 URL + 往用户机器上落可执行文件。所以它的前提是
// **钉死版本 + sha256 硬失败**,两样缺一样这一档就不该存在。真正干活的在 `download.ts`,
// 这里只负责「挑哪台机器的产物、拆完接到发现链上、失败不留半成品」。
//
// ⚠️ 上游**不出某个平台的构建**是常态(clangd 没有 linux-arm64、serve-d 只有 x86_64)。
//    那一档要说成「上游没出这台机器的构建」,不是「装失败了」—— 前者用户能据此换条路
//    (改用系统包管理器),后者只会让他重试三遍。

import { spawn } from 'node:child_process'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  LspDownloadAsset,
  LspInstallOutcome,
  LspInstallProgress,
  LspInstallSpec,
  LspPlatform,
  LspRuntime,
  LspRuntimeNeed,
  LspRuntimeTrouble,
  LspServerSpec,
  LspToolchain
} from '../../shared/lsp'
import {
  LSP_RUNTIME_BIN,
  LSP_RUNTIME_HOME_ENV,
  LSP_RUNTIME_LABEL,
  LSP_RUNTIMES,
  LSP_TOOLCHAINS,
  runtimeTroubleFix,
  runtimeTroubleLine
} from '../../shared/lsp'
import { augmentedPath, resolveTool } from '../bin-path'
import { resolveCommand } from './catalog'
import { fetchAndUnpack, makeExecutable, thisPlatform, wipe } from './download'

/**
 * 一个 server 装在哪儿。
 *
 * ⚠️ **必须和 `catalog.ts` 的 managed 档拼法对齐**(那边是
 *    `join(userDataDir, 'lsp', spec.id, 'bin', cmd)`)。两处各写各的话,装是装进去了、
 *    发现链却找不到 —— 全程零报错,界面上就是"装完了还是说没装"。
 */
export function installDir(userDataDir: string, serverId: string): string {
  return join(userDataDir, 'lsp', serverId)
}

/** npm 的上限。实测装 typescript-language-server + typescript 约 21s(npmmirror 源),
 *  给到 10 分钟是留给慢网络和冷 cache 的,不是预期值。 */
const NPM_TIMEOUT_MS = 10 * 60_000

/** 一行输出留多少给界面。多了会把设置页撑开,而这行的全部用处是"还活着"。 */
const NOTE_MAX = 200

/**
 * `toolchain` 档的上限(P5-c)。**比 npm 那档长得多,这是机制决定的**:
 * `cargo install nil` 是**从源码编译**一个 Rust 工程,冷 cache 的机器上十分钟打不住;
 * npm 那边下的是预编译好的 tarball。沿用 10 分钟的表现是"装到一半被 SIGKILL,
 * 留下一个半成品目录",而用户看到的只是一句超时。
 */
const TOOLCHAIN_TIMEOUT_MS = 30 * 60_000

/** `runNpm` 的形状。单测拿它换掉真 npm —— 不然一条用例要跑二十秒还要联网。 */
export type RunNpm = (
  args: string[],
  cwd: string,
  onLine: (line: string) => void,
  signal?: AbortSignal
) => Promise<{ code: number | null; tail: string }>

/**
 * `toolchain` 档的 runner 形状。比 {@link RunNpm} 多两格:**跑哪个程序**和**环境变量**。
 *
 * ⚠️ `bin` 这一格**只可能是四个写死的值**(见 `TOOL_PLANS` 的键 + venv 里那个 pip 的
 *    绝对路径),不是一个能从线上来的自由字符串。整条红线在 `LspToolchain` 上面。
 */
export type RunTool = (
  bin: string,
  args: string[],
  cwd: string,
  onLine: (line: string) => void,
  signal?: AbortSignal,
  env?: Record<string, string>,
  timeoutMs?: number
) => Promise<{ code: number | null; tail: string }>

export interface LspInstallDeps {
  /** 控制面 = `app.getPath('userData')`;节点 = `~/.selena-lsp`。见文件头。 */
  userDataDir: string
  onProgress?: (p: LspInstallProgress) => void
  signal?: AbortSignal
  runNpm?: RunNpm
  /** 同 `runNpm`,换 toolchain 那四档的真进程(不然一条用例要真跑一遍 `cargo install`)。 */
  runTool?: RunTool
  /**
   * 「这台机器上有没有这个工具链」换成一个假答案。
   *
   * ⚠️ 这个替身不是锦上添花,是**必需的**:toolchain 档的第一判读的是真机器,而
   *    CI / 这台沙箱上 cargo / dotnet / gem 一个都没有 —— 不注入的话那几条用例全会
   *    停在"这台机器上没有 cargo"上,**全绿,而且一行被测逻辑都没跑到**。反过来在
   *    用户的 mac 上这四个可能都有,于是"没有工具链时该报什么"那条又测不到。
   *    读真机器的用例要么两头都假绿,要么跟着机器变 —— 两样都不是测试。
   */
  hasTool?: (tool: LspToolchain) => boolean
  /**
   * download 档挑哪个平台的产物。**缺席 = 这台机器自己那档**。
   *
   * ⚠️ 不是给"替另一台机器装"用的 —— 装总是装在本进程所在的机器上(远程那一档是让
   *    节点自己跑这同一份代码)。它存在只为了让单测能在 Linux 上验 mac 那一支。
   */
  platform?: LspPlatform
  /** 单测拿它换掉真网络(同 `runNpm`)。 */
  fetchImpl?: typeof fetch
  /**
   * 真跑之前问一次**这台机器**上的运行时版本(`run()` 里那道闸,见下面)。
   *
   * ⚠️ 缺席 = 真探(`probeRuntimes`)。这里和 `isInstallable` 的 `runtimes` 参数是
   *    **反过来的**纪律:那个函数替**另一台**机器回答,所以不许有默认值;这个函数
   *    跑在**要装的那台**上(远程那档是节点自己跑这同一份代码),所以默认就该真探。
   */
  probeRuntimesImpl?: () => Promise<LspRuntimeProbe>
}

/**
 * 这条条目 Selena 装不装得了。
 *
 * 设置页拿它决定画「安装」按钮还是画一条让用户自己抄的命令 —— 画一个点了会失败的
 * 按钮,比不画更糟。
 */
export function isInstallable(
  spec: LspServerSpec,
  platform = thisPlatform(),
  /**
   * 目标机器上有哪几个工具链。**两态,和 `LspStatus.targetToolchains` 同构**:
   * 数组 = 探过了;`undefined` = 没问出来(节点连不上 / 那一版还不报这个字段)。
   *
   * ⚠️ 缺省值**不是** `probeToolchains()`。拿控制面这台顶的话,我的 mac 上有 cargo
   *    就会让那台没有 rust 的 VM 也画出「安装」按钮 —— 同 `platform` 那条红线。
   */
  toolchains?: LspToolchain[],
  /**
   * 目标机器上有哪几个运行时、什么版本。两态同 `toolchains`。
   *
   * ⚠️ 缺省(不传)= 没问出来 ⇒ **A′ 档那几条一律判成不能装**。这是故意的保守侧:
   *    传漏了的后果是"按钮不画",用户看得见;反过来默认成"能装"的话,漏传的后果是
   *    装完一个跑不起来的 server 而全程零报错。
   */
  runtimes?: Partial<Record<LspRuntime, string>>
): boolean {
  const i = spec.install
  if (i?.kind === 'npm') return true
  // ⚠️ A′ 档:平台有产物**还不够**,运行时那一关也要过。这两件事是 and 不是 or ——
  //    漏掉后半句的表现是一台没有 java 的机器上照样画出 kotlin 的「安装」按钮,
  //    点下去 87MB 下得好好的,然后 server 起不来(整段在 `LspRuntimeNeed`)。
  // ⚠️ 运行时那一关**两档都要过**,所以这一句在分档之前。2026-10-24 之前它写的是
  //    `i?.kind === 'download' && !runtimeSatisfied(...)`,于是 ruby 那条漏了:
  //    那台 mac 上 gem 在、按钮画出来、点下去 470 秒后被 RubyGems 拒掉(§16.11 ⑤)。
  if (!runtimeSatisfied(spec, runtimes)) return false
  // ⚠️ download 档要**连平台一起判**。只看 `kind === 'download'` 的话,Apple Silicon 上
  //    serve-d 那一行会画出一个「安装」按钮,点下去必然失败 —— 而上游根本不出那个构建。
  //    `platform` 为 null(我们不认识这台机器)同样是"按钮不该画"。
  if (i?.kind === 'download') return !!platform && !!i.assets[platform]
  // ⚠️ 同一条规则推到工具链上:没有 cargo 的机器不该画 cargo 那一行的按钮。
  //    `undefined`(没问出来)也算"不该画" —— 画一个可能失败的按钮比不画更糟。
  //    但**这一行在界面上要说的话和 download 那档不一样**:缺产物是上游的事,用户
  //    只能换条路;缺工具链是他自己装得上的,所以那句必须是「这台机器上没有 cargo」
  //    + `hint`。那句话在设置页的 `howToInstall` 里,不在这儿。
  if (i?.kind === 'toolchain') return !!toolchains?.includes(i.tool)
  return false
}

// ── A′ 档的运行时前提(§16.2 的 A′,P5-d)──────────────────────────────────────

/**
 * 怎么在命令行上问出一个运行时的版本。表的键是 {@link LspRuntime},**加一门语言就
 * 在这儿加一行**(外加 shared 那两处枚举)。
 *
 * ⚠️⚠️ `java -version` 的输出在 **stderr** 不在 stdout —— 这是 JDK 的老毛病(JDK 9
 *    之后 `--version` 才走 stdout,但 JDK 8 不认那个参数)。只读 stdout 的实现会在
 *    **每一台机器上**都探不到 java,而表现是"所有人的 kotlin 都装不了",没有任何
 *    报错指向这件事。{@link realTool} 把两个流合到一起喂 `onLine`,所以这里天然躲掉了;
 *    这条注释是写给下一个想"优化成只读 stdout"的人看的。
 */
const RUNTIME_PROBES: Record<LspRuntime, { args: string[]; parse: (lines: string[]) => string | null }> = {
  jvm: {
    args: ['-version'],
    parse: (lines) => {
      // `openjdk version "21.0.5" 2024-10-15 LTS` / `java version "1.8.0_391"`
      for (const l of lines) {
        const m = /version "([^"]+)"/.exec(l)
        if (m) return normalizeJavaVersion(m[1])
      }
      return null
    }
  },
  ruby: {
    // ⚠️ 不用 `ruby --version`(回 `ruby 2.6.10p210 (2022-04-12 revision 67958) [...]`,
    //    要从 `2.6.10p210` 里把 `p210` 抠掉)。`-e` 直接把 `RUBY_VERSION` 打出来,
    //    回的就是干净的 `2.6.10`。这个常量从 ruby 1.8 年代就在,不会没有。
    args: ['-e', 'print RUBY_VERSION'],
    parse: (lines) => {
      for (const l of lines) {
        const m = /^\s*(\d+(?:\.\d+){0,3})\s*$/.exec(l)
        if (m) return m[1]
      }
      return null
    }
  }
}

/**
 * JDK 的版本号有两套写法,合不到一起去不行。
 *
 * ⚠️ Java 8 及以前是 `1.8.0_391` —— **真正的大版本是第二段**。照字面取第一段的话
 *    一台 JDK 8 的机器会被读成"版本 1",然后和 `min: '11'` 一比 → 判成装不了。
 *    那个结论碰巧是**对的**(8 确实不够),所以这个 bug 在 kotlin 这条上永远不会
 *    暴露 —— 它要等到哪天有一条 `min: '1'` 的条目才发作。先写对。
 */
function normalizeJavaVersion(raw: string): string | null {
  // `21.0.5` / `1.8.0_391` / `25.0.4.1`:先砍掉 `_391` 这种后缀,只留点分数字。
  const cut = raw.split(/[_+-]/)[0]
  if (!/^\d+(\.\d+)*$/.test(cut)) return null
  const segs = cut.split('.')
  return segs[0] === '1' && segs.length > 1 ? segs.slice(1).join('.') : cut
}

/**
 * 点分版本号比大小。`a >= b` 回 true。
 *
 * ⚠️ **不能用字符串比**。`'9' > '11'` 在字典序下是真的,而那个错的表现是一台装着
 *    JDK 21 的机器被判成"版本不够,装不了 kotlin" —— 用户看着自己的 `java -version`
 *    一脸问号。段数不一样时短的那边补 0(`'21'` vs `'21.0.5'` → 相等起步)。
 */
export function versionAtLeast(have: string, min: string): boolean {
  // ⚠️ 逐段 `/^\d+$/`,不是 `Number.parseInt`。`parseInt('11-ea')` 回 11 —— 不报错、
  //    不是 NaN,于是 `11-ea`(抢先体)会被当成一个正经的 11 通过。这个值是**从节点
  //    过线来的**,宽进一点就等于把判断权交给对面,所以读不懂的一律 false。
  const seg = (v: string): number[] | null => {
    const parts = v.split('.')
    if (!parts.length || parts.some((p) => !/^\d+$/.test(p))) return null
    return parts.map((p) => Number.parseInt(p, 10))
  }
  const a = seg(have)
  const b = seg(min)
  if (!a || !b) return false
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return true
}

/** {@link probeRuntimes} 的读数:能跑的那几门 + 探出确切坏消息的那几门。 */
export interface LspRuntimeProbe {
  versions: Partial<Record<LspRuntime, string>>
  problems: Partial<Record<LspRuntime, LspRuntimeTrouble>>
}

/**
 * 这台机器上有哪几个运行时、各自什么版本。
 *
 * ⚠️ 同 {@link probeToolchains}:这是**跑这段代码的那台机器**的事实,节点那头要自己
 *    调一次、随 `lsp.status` 回传(见 `LspStatus.targetRuntimes`)。控制面不许拿自己
 *    这次的结果去顶远程那一格。
 *
 * ⚠️ 探不出版本号(程序在、但输出形状不认识)**当成没有**。理由是这一档的全部用途
 *    就是和 `min` 比大小,比不了就没法回答"装下去跑不跑得起来" —— 而那种情况下画出
 *    按钮是在赌。「探到了但读不懂」和「没装」在界面上说的话一样,这是刻意的收窄。
 *
 * ⚠️ 回**两格**不是一格(2026-10-24 §16.12 ④):`versions` 是"能跑,版本是这个",
 *    `problems` 是"探出了确切的坏消息"。第三种状态("有 Java 但按启动脚本的口径跑不到
 *    它")在一格的词汇里说不出来,只能被说成"没有 Java" —— 然后用户去装一个他已经
 *    装着的 JDK。整段理由在 `shared/lsp.ts` 的 `LspRuntimeProblem`。
 */
export async function probeRuntimes(env?: NodeJS.ProcessEnv): Promise<LspRuntimeProbe> {
  const versions: Partial<Record<LspRuntime, string>> = {}
  const problems: Partial<Record<LspRuntime, LspRuntimeTrouble>> = {}
  for (const r of LSP_RUNTIMES) {
    const p = RUNTIME_PROBES[r]
    const found = resolveRuntimeBin(r, env ?? process.env)
    if ('problem' in found) {
      problems[r] = found
      continue
    }
    if (!found.bin) continue
    const lines: string[] = []
    const { code } = await realTool(found.bin, p.args, process.cwd(), (l) => lines.push(l), undefined, undefined, PROBE_TIMEOUT_MS)
    // ⚠️ 退出码不判。`java -version` 在某些发行版的包装脚本下回非 0 却照样打出了版本行,
    //    而我们要的只是那一行。读不出来才算没有。
    void code
    const v = p.parse(lines)
    if (v) versions[r] = v
  }
  return { versions, problems }
}

/**
 * 这门运行时的可执行文件在哪 —— **按启动脚本的口径找,不是按我们自己方便的口径找**。
 *
 * 顺序是 `$JAVA_HOME/bin/java` → PATH,和 Gradle 启动脚本完全一致(整段理由在
 * `shared/lsp.ts` 的 {@link LSP_RUNTIME_HOME_ENV})。
 *
 * ⚠️⚠️ **`JAVA_HOME` 坏了的时候不许退回 PATH。** 退回去就是把口径又改回了我们自己
 *    方便的那一套:探到一个能跑的 java(真的能跑)、画出按钮、下 83MB、然后启动脚本
 *    照着坏掉的 `JAVA_HOME` 去找、报一句 Gradle 的英文、起不来 —— 原封不动就是
 *    2026-10-24 那个 bug。这里**必须和它一起失败**,失败才是对的答案。
 *
 * ⚠️ 判据是 `$HOME/bin/<bin>` **这个文件在不在**,不是目录在不在。jenv 的
 *    `versions/system` 那种留着个空壳目录的情形很常见,只查目录会放过去。
 */
export function resolveRuntimeBin(
  runtime: LspRuntime,
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean = existsSync
): { bin: string | null } | LspRuntimeTrouble {
  const bin = LSP_RUNTIME_BIN[runtime]
  const key = LSP_RUNTIME_HOME_ENV[runtime]
  const home = key ? (env[key] ?? '').trim() : ''
  if (!home) return { bin: resolveTool(bin) }
  const abs = join(home, 'bin', bin)
  if (exists(abs)) return { bin: abs }
  return { problem: 'home-invalid', detail: home }
}

/**
 * 这台机器上的运行时够不够跑这条条目。
 *
 * 三态收成布尔,但**三种 false 在界面上要说三句不同的话**(设置页的 `howToInstall`):
 * · 没声明 `needsRuntime` → true(A 档那十条,下下来就能跑)
 * · `runtimes === undefined` → false,说的是「没问出来」
 * · 没有那一门 → false,说的是「这台机器上没有 Java」
 * · 有但版本低 → false,说的是「Java 8,要 11+」—— 这一句最不能丢,它是唯一一种
 *   用户看着自己装了 java 却被拒的情形。
 */
export function runtimeSatisfied(
  spec: LspServerSpec,
  runtimes?: Partial<Record<LspRuntime, string>>
): boolean {
  // ⚠️ 两档都查,不是只查 `download`。写成 `i?.kind !== 'download'` 的那一版在
  //    2026-10-24 的宿主实测里漏掉了 ruby:`gem` 在 ⇒ 按钮画出来 ⇒ 点下去等 470 秒
  //    才被 RubyGems 拒掉(§16.11 ⑤)。判据按**有没有声明前提**走,不按档走。
  const need = needOf(spec)
  if (!need) return true
  const have = runtimes?.[need.runtime]
  return !!have && versionAtLeast(have, need.min)
}

/** 一条条目声明的运行时前提(两档都可能有)。没声明回 undefined。 */
export function needOf(spec: LspServerSpec): LspRuntimeNeed | undefined {
  const i = spec.install
  if (i?.kind === 'download' || i?.kind === 'toolchain') return i.needsRuntime
  return undefined
}

/**
 * 真跑一个外部程序(npm / cargo / dotnet / python3 / gem 共用这一份)。
 *
 * ⚠️ 把**它自己所在的目录**前置到 PATH。起因是 npm:它的 shebang 是
 *    `#!/usr/bin/env node`,而 Electron 主进程继承到的 PATH 在 mac GUI 下窄得可能
 *    没有 node。`resolveTool('npm')` 解出来的是绝对路径,能跑起来 npm 自己,但它
 *    第一件事就是去 PATH 找 node —— 那一步失败的报错是
 *    `env: node: No such file or directory`,和"装不上"看起来毫无关系。
 *    node 和 npm 同目录是所有主流安装方式的事实(官方包、nvm、brew、fnm)。
 *
 *    这**不是 npm 独有的**,所以 P5-c 把它提成了通用的一条:`gem` 的 shebang 是
 *    `#!/usr/bin/env ruby`,同一类坏;rbenv/rvm 装的 ruby 尤其不在 GUI 的 PATH 里。
 */
const realTool: RunTool = (bin, args, cwd, onLine, signal, extraEnv, timeoutMs = NPM_TIMEOUT_MS) =>
  new Promise((resolve) => {
    // 绝对路径跑绝对路径(venv 里那个 pip),否则去四档发现链里解。
    const abs = bin.includes('/') ? bin : resolveTool(bin)
    const extra = abs ? dirname(abs) : null
    const base = augmentedPath()
    const child = spawn(abs ?? bin, args, {
      cwd,
      env: {
        ...process.env,
        PATH: extra && !base.split(':').includes(extra) ? `${extra}:${base}` : base,
        ...extraEnv
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })

    // 尾部留着给失败时的 `error` —— npm 真正有用的那句话几乎总在最后几行。
    let tail = ''
    const take = (buf: Buffer): void => {
      const s = buf.toString()
      tail = (tail + s).slice(-4000)
      for (const line of s.split('\n')) {
        const t = line.trim()
        if (t) onLine(t)
      }
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)

    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    const onAbort = (): void => {
      child.kill('SIGKILL')
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const done = (code: number | null): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, tail: tail.trim() })
    }
    child.on('close', done)
    // spawn 本身失败(这个程序压根不在这台机器上)也要走同一个出口,否则这个 Promise
    // 永远不 settle —— 表现是设置页上那个「安装」转圈转到天荒地老。
    child.on('error', (e) => {
      tail = `${tail}\n起不了 ${bin}:${e.message}`
      done(null)
    })
  })

/**
 * 真 npm。只是 {@link realTool} 的一层壳 —— 保留它是因为 npm 档的调用点和单测都按
 * {@link RunNpm} 那个四参数形状写的,没必要为了统一去改一堆用例。
 */
const realNpm: RunNpm = (args, cwd, onLine, signal) => realTool('npm', args, cwd, onLine, signal)

// ── toolchain 档(§16.2 的 B 档,P5-c)──────────────────────────────────────────

/**
 * 这台机器上有哪几个工具链。
 *
 * ⚠️ 这是**跑这段代码的那台机器**的事实。远程项目要的是节点那台的答案,所以这个
 *    函数在节点里也要被调一次、结果随 `lsp.status` 回来(见 `LspStatus.targetToolchains`)。
 *    控制面**不许**拿自己这次的结果去顶远程那一格 —— 我的 mac 上有 cargo 不代表那台
 *    Linux VM 上有,而照着顶的后果是界面画出一个点下去必然失败的「安装」按钮。
 *
 * ⚠️ 对 cargo / dotnet / gem,判据只是"这个程序在不在",**不是"它能不能装成"**。
 *    `cargo` 在但 rust 工具链坏掉的机器上这里仍然回 true —— 那种失败由真安装时的
 *    退出码和 tail 说清楚。再探一层的代价是每次刷新都 spawn 四个进程,而它挡的是
 *    一种罕见状态。
 *
 * ⚠️⚠️ **`python3` 是例外,要多跑一次。** 2026-10-23 在本沙箱真装 cmake-language-server
 *    时逮到:`python3` 在 PATH 里,`python3 -m venv` 却直接失败 ——
 *    「ensurepip is not available … apt install python3.12-venv」。Debian/Ubuntu 把
 *    `venv`/`ensurepip` 拆成了**单独的包,默认不装**,而 Debian 系正是节点/VM 最常见
 *    的那个 OS。
 *
 *    所以这里"少跑一个进程"的省法在 python3 上不成立:它挡的不是罕见的坏机器,
 *    而是**默认状态**。只看 `resolveTool('python3')` 的后果就是 §4 反复说的那一条 ——
 *    画出一个点下去必然失败的「安装」按钮。
 */
export async function probeToolchains(): Promise<LspToolchain[]> {
  const out: LspToolchain[] = []
  for (const t of LSP_TOOLCHAINS) {
    if (!resolveTool(t)) continue
    if (t === 'python3' && !(await canMakeVenv())) continue
    out.push(t)
  }
  return out
}

/** 这台机器的 `python3` 建得出带 pip 的 venv 吗。见 {@link probeToolchains} 的第二条 ⚠️。 */
async function canMakeVenv(): Promise<boolean> {
  // 两个模块一起 import:`venv` 是建目录那一步,`ensurepip` 是往里放 pip 那一步,
  // Debian 的 `python3-venv` 包同时提供这两个,但分开判才说得清是哪一步没了。
  // 不真跑 `-m venv`(那要落盘、要几百毫秒),import 得到就够了。
  const { code } = await realTool('python3', ['-c', 'import venv, ensurepip'], process.cwd(), () => {}, undefined, undefined, PROBE_TIMEOUT_MS)
  return code === 0
}

/** 探测类调用的上限。探一次工具链不该让设置页卡住 —— 超时就当"没有",和真的没有同一个结论。 */
const PROBE_TIMEOUT_MS = 10_000

/**
 * gem 那一档要的外壳脚本。
 *
 * ⚠️ 不能像其它三档那样直接软链 binstub。rubygems 生成的 binstub 第一件事是
 *    `gem "<pkg>", version` —— 那句话去 `GEM_HOME`/`GEM_PATH` 指的地方找 gemspec,
 *    而我们把 gem 装在了一个非标准目录里。不设这两个环境变量的话,binstub 抛
 *    `Gem::MissingSpecError`,而**安装那一步的退出码是 0** —— 表现是"装好了,
 *    一按 ⌥. 就报错",和 typescript-language-server 缺 `extraPkgs` 是同一种坏。
 */
function gemWrapper(gemsDir: string, cmd: string): string {
  // 路径里有空格是常态(mac 的 "Application Support"),所以一律加引号。
  // userDataDir 来自 app.getPath/homedir、cmd 来自我们自己的条目表,都不是线上来的。
  return [
    '#!/bin/sh',
    `export GEM_HOME="${gemsDir}"`,
    `export GEM_PATH="${gemsDir}"`,
    `exec "${join(gemsDir, 'bin', cmd)}" "$@"`,
    ''
  ].join('\n')
}

/**
 * 同一个 (目录, serverId) 不许同时装两遍。
 *
 * ⚠️ 不是性能考虑。两个 `npm i --prefix` 并发写同一个 `node_modules` 会互相拆对方的
 *    半成品,产物是**随机损坏**的 —— 而两边的退出码都可能是 0。用户要触发它只需要
 *    在设置页上把「安装」连点两下。
 */
const inflight = new Map<string, Promise<LspInstallOutcome>>()

export async function installServer(
  spec: LspServerSpec,
  deps: LspInstallDeps
): Promise<LspInstallOutcome> {
  // 分隔符用 NUL:路径里出现不了,拼 key 不会撞。⚠️ 必须写**转义**,不是真的敲一个
  // NUL 进源码 —— `source-hygiene.test.ts` 有一条专门挡裸 NUL(git/grep 会把那个文件
  // 当二进制,从此 `git diff` 里只剩一句 "Binary files differ")。2026-10-21 踩过。
  const key = `${deps.userDataDir}\u0000${spec.id}`
  const running = inflight.get(key)
  // 第二个调用方**跟着同一次安装**,而不是收到一句"正在装,稍后再试"。对用户来说
  // 连点两下的预期就是"装好了",不是"第二下失败了"。
  if (running) return running
  const p = run(spec, deps).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

/** 正在装的有哪些(节点侧的 `lsp.installStatus` 要照着回)。 */
export function installInflight(userDataDir: string, serverId: string): boolean {
  return inflight.has(`${userDataDir}\u0000${serverId}`)
}

/**
 * 运行时那道闸,**在主进程、在真跑之前**(2026-10-24)。过了回 `null`,没过回那句话。
 *
 * ⚠️ 这道闸之前只长在设置页的 `canInstall` 和 `isInstallable` 里 —— 两个都只决定
 *    **画不画按钮**,一个都拦不住真正的安装。下载同意卡是同一条规矩:
 *    闸在主进程、不在渲染层 —— 以后多一个安装入口,只认界面检查会被静默绕过去。
 *    `needsRuntime` 当时漏了这一条。拦得住的不止"界面状态过期"这一种:`.selena/lsp.json`
 *    里用户自己写的条目、节点那条路、以后任何新入口,走的都是这儿。
 *
 * ⚠️ 两档的后果不一样,所以两句话也不一样(同设置页):download 档是**装完起不来**
 *    (哑巴);toolchain 档是**让包管理器空转几分钟再失败** —— 那台 mac 上 ruby 那条
 *    等了 470 秒(§16.11 ⑤)。这道闸把那 470 秒换成不到一秒。
 *
 * ⚠️ **调用点在各档自己里面,不在 `run()` 的分档之前。** 理由是顺序:一台既没有 `gem`
 *    又只有 ruby 2.6 的机器上,该先说的是「没有 gem」—— 那是他要修的第一件事。
 *    放在分档之前的话这两句的优先级会和设置页的 `howToInstall` 反着来,同一台机器上
 *    同一个问题,界面和报错给的下一步不是同一件事。
 */
async function runtimeGate(
  spec: LspServerSpec,
  deps: LspInstallDeps,
  why: string
): Promise<string | null> {
  const need = needOf(spec)
  if (!need) return null
  const probe = await (deps.probeRuntimesImpl ?? probeRuntimes)()
  const have = probe.versions[need.runtime]
  const label = LSP_RUNTIME_LABEL[need.runtime]
  const tail = need.hint ? ` —— 先自己装上:${need.hint}` : ''
  // ⚠️ 这一条排在「没探到」前面。两者在 `versions` 里长得一模一样(都是没有那一格),
  //    但要说的话完全相反:一个是"去装一个 Java",另一个是"你的 Java 好好的,是
  //    JAVA_HOME 指错了"。顺序反了的话,第二种永远说不出口(§16.12 ④)。
  //
  // ⚠️ 这一支**不接 `why`、也不接 `hint`**。`why` 说的是"装下去会怎么个失败法",
  //    而这里失败的原因已经说完了;`hint` 说的是"去装一个",而他**已经装了** ——
  //    照着 hint 再装一个 JDK,JAVA_HOME 还是指着那个空壳,按钮还是不出来。
  const trouble = probe.problems[need.runtime]
  if (trouble) {
    return `这台机器上的 ${runtimeTroubleLine(need.runtime, trouble)} —— 「${spec.name}」要 ${label} ${need.min}+,装下去也跑不到它。${runtimeTroubleFix(need.runtime)}`
  }
  if (!have) {
    return `这台机器上没有 ${label}(或者版本读不出来),「${spec.name}」要 ${label} ${need.min}+ —— ${why}${tail}`
  }
  // ⚠️ 两个版本号都要摆出来。只说"版本不够"的话,他看着自己 `ruby -v` 的输出
  //    没法判断我们是不是读错了那台机器。
  if (!versionAtLeast(have, need.min)) {
    return `这台机器上的 ${label} 是 ${have},「${spec.name}」要 ${need.min}+ —— ${why}${tail}`
  }
  return null
}

async function run(spec: LspServerSpec, deps: LspInstallDeps): Promise<LspInstallOutcome> {
  const say = (phase: LspInstallProgress['phase'], note?: string): void =>
    deps.onProgress?.({ serverId: spec.id, phase, ...(note ? { note: note.slice(0, NOTE_MAX) } : {}) })

  const bad = (error: string): LspInstallOutcome => {
    say('failed', error)
    return { serverId: spec.id, ok: false, error }
  }

  const i = spec.install
  // 四种"装不了"**各有各的话**。合成一句「不支持安装」的话,`system` 那档(最常见)
  // 就把那条能照抄的命令吃掉了,用户除了干瞪眼没别的办法。
  if (!i) return bad(`「${spec.name}」这条条目没写怎么装 —— 要自己把可执行文件放进 PATH`)
  if (i.kind === 'system') return bad(`Selena 装不了「${spec.name}」,要自己来:${i.hint}`)

  if (i.kind === 'download') return runDownload(spec, i.assets, i.hint, deps, say, bad)
  if (i.kind === 'toolchain') return runToolchain(spec, i, deps, say, bad)

  const cmd = spec.command.argv[0]
  if (!cmd) return bad(`「${spec.name}」这条条目的 command.argv 是空的,不知道该把哪个文件接出来`)

  const dir = installDir(deps.userDataDir, spec.id)
  say('preparing')
  try {
    await mkdir(dir, { recursive: true })
    // ⚠️ 这个 package.json 不是摆设:没有它,`npm i --prefix` 会**往上找**到一个祖先
    //    目录的 package.json(控制面那边 userData 上面就是用户的 home,节点那边同理),
    //    然后把依赖记进别人的文件里。`private` 顺带挡住手滑 publish。
    await writeFile(
      join(dir, 'package.json'),
      `${JSON.stringify({ name: `selena-lsp-${spec.id}`, private: true, version: '0.0.0' }, null, 2)}\n`
    )
  } catch (e) {
    return bad(`建不了安装目录 ${dir}:${(e as Error).message}`)
  }

  if (deps.signal?.aborted) return bad('取消了')

  const pkgs = [i.version ? `${i.pkg}@${i.version}` : i.pkg, ...(i.extraPkgs ?? [])]
  say('installing', `npm install ${pkgs.join(' ')}`)
  const runNpm = deps.runNpm ?? realNpm
  const { code, tail } = await runNpm(
    ['install', '--prefix', dir, ...pkgs, '--no-audit', '--no-fund'],
    dir,
    (line) => say('installing', line),
    deps.signal
  )
  if (deps.signal?.aborted) return bad('取消了')
  if (code !== 0) return bad(`npm 退出码 ${code ?? '(没退出码,被杀掉或起不来)'}:${tail.slice(-600)}`)

  // ── 接到发现链上 ──────────────────────────────────────────────────────────────
  say('linking')
  const from = join(dir, 'node_modules', '.bin', cmd)
  if (!existsSync(from)) {
    // 真实会发生的配置错:条目写的 `command.argv[0]` 和 npm 包里 `bin` 的名字对不上。
    // 不说清楚的话,表现是"装完了还是没装",而 npm 那边一切正常。
    return bad(
      `npm 装完了,但包里没有叫「${cmd}」的可执行文件(找的是 ${from})—— ` +
        `条目的 command.argv[0] 和 npm 包的 bin 名字对不上`
    )
  }
  const to = join(dir, 'bin', cmd)
  try {
    await mkdir(join(dir, 'bin'), { recursive: true })
    // 先删再建:重装/升级时 `symlink` 碰到已存在的文件会 EEXIST,而那一次的失败
    // 看起来会像"装不上",其实只是上一次装过。
    await rm(to, { force: true })
    await symlink(from, to)
  } catch (e) {
    return bad(`接不上可执行文件 ${to}:${(e as Error).message}`)
  }

  // ── 复核,见文件头纪律 ② ──────────────────────────────────────────────────────
  //
  // `root` 传 `userDataDir` 是有意的:发现链第二档找的是 `<root>/node_modules/.bin/<cmd>`,
  // 传真实项目根的话那一档可能先命中(项目自己装过同一个 server),于是这次复核就
  // **测不到我们刚装的那一份**。传一个确定没有 node_modules 的目录,`managed` 是唯一
  // 可能命中的档 —— 这样 `from === 'managed'` 这句断言才真的在证明那件事。
  const re = await resolveCommand(spec, { userDataDir: deps.userDataDir, root: deps.userDataDir })
  if (!re || re.from !== 'managed') {
    return bad(`装完了但发现链还是找不到它(期望 managed 档的 ${join(dir, 'bin', cmd)})`)
  }

  say('done')
  return { serverId: spec.id, ok: true, resolvedPath: re.argv[0] as string }
}

// ── download 档(§16)─────────────────────────────────────────────────────────

/**
 * 下一个二进制包装上。和 npm 档共用同一套纪律(隔离 / 复核 / 不留半成品)。
 *
 * ⚠️ **整个 `<dir>` 先清空再装**,这一条和 npm 档不一样。npm 那边重装是增量的
 *    (`npm i --prefix` 自己处理),而这边上一次装的是另一个版本的解包产物 —— 不清的话
 *    新旧文件混在一个目录里,而 `binPath` 恰好指到新的那个,于是「看起来装对了」,
 *    但同目录里还躺着上一版的动态库。clangd 那种带 `lib/` 的包尤其会中招。
 */
async function runDownload(
  spec: LspServerSpec,
  assets: Partial<Record<LspPlatform, LspDownloadAsset>>,
  hint: string | undefined,
  deps: LspInstallDeps,
  say: (phase: LspInstallProgress['phase'], note?: string) => void,
  bad: (error: string) => LspInstallOutcome
): Promise<LspInstallOutcome> {
  const platform = deps.platform ?? thisPlatform()
  if (!platform) {
    return bad(
      `认不出这台机器(${process.platform}-${process.arch})—— 下载档只出 mac / Linux 的 arm64 与 x64`
    )
  }
  const asset = assets[platform]
  if (!asset) {
    // ⚠️ 这句话必须说成「上游没出」,不是「装失败了」。它们指向两种完全不同的下一步。
    const have = Object.keys(assets).join(' / ') || '(一个都没有)'
    return bad(
      `「${spec.name}」的上游不出 ${platform} 的构建(只有 ${have})—— 这台机器上只能自己装` +
        (hint ? `:${hint}` : '')
    )
  }

  const cmd = spec.command.argv[0]
  if (!cmd) return bad(`「${spec.name}」这条条目的 command.argv 是空的,不知道该把哪个文件接出来`)

  // 产物有了,还要问这台机器上有没有那门运行时(整段在 `runtimeGate`)。
  const gate = await runtimeGate(spec, deps, '包里不带运行时,装下来也起不来')
  if (gate) return bad(gate)

  const dir = installDir(deps.userDataDir, spec.id)
  // ⚠️ 这个目录**装完之后要留着**,名字里的 tmp 只说它在安装期间是乱的。
  //    下面建的是**软链**,指向的就是这里面解出来的那个文件 —— 顺手"清理临时目录"
  //    的话,每一条 download 档的 server 都会变成一条断掉的软链:设置页写着装好了,
  //    一按 ⌥. 报 ENOENT。
  const payload = join(dir, 'pkg-tmp')
  say('preparing')
  try {
    await rm(dir, { recursive: true, force: true })
    await mkdir(payload, { recursive: true })
  } catch (e) {
    return bad(`建不了安装目录 ${dir}:${(e as Error).message}`)
  }
  if (deps.signal?.aborted) return bad('取消了')

  say('installing', `下载 ${asset.url}`)
  const got = await fetchAndUnpack(asset, {
    scratchDir: payload,
    onNote: (note) => say('installing', note),
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
  })
  if (deps.signal?.aborted) {
    await wipe(dir)
    return bad('取消了')
  }
  if (!got.ok) {
    // 失败就把整个目录清掉 —— 留着的后果见 `installDir` 上面那段:一个半成品目录里
    // 可能正好有个同名文件,发现链会把它当成"装好了"。
    await wipe(dir)
    return bad(got.error)
  }

  // ── 接到发现链上(纪律 ③:只在全部成功之后)────────────────────────────────
  say('linking')
  const to = join(dir, 'bin', cmd)
  try {
    await makeExecutable(got.binAbs)
    await mkdir(join(dir, 'bin'), { recursive: true })
    await rm(to, { force: true })
    // ⚠️ 建**软链**不是拷贝。lua-language-server / clangd 这类要读同目录下的兄弟文件
    //    (`main.lua`、`lib/clang/...`),拷一个孤零零的可执行文件出来会起得来、
    //    回答全是空的 —— 和 npm 档 `extraPkgs` 那个坑是同一种坏。
    await symlink(got.binAbs, to)
  } catch (e) {
    await wipe(dir)
    return bad(`接不上可执行文件 ${to}:${(e as Error).message}`)
  }

  // ── 复核,同 npm 档的纪律 ② ────────────────────────────────────────────────
  const re = await resolveCommand(spec, { userDataDir: deps.userDataDir, root: deps.userDataDir })
  if (!re || re.from !== 'managed') {
    await wipe(dir)
    return bad(`装完了但发现链还是找不到它(期望 managed 档的 ${to})`)
  }

  say('done')
  return { serverId: spec.id, ok: true, resolvedPath: re.argv[0] as string }
}

// ── toolchain 档的四个 runner ─────────────────────────────────────────────────

/** 一个工具链档装完之后,可执行文件**真身**落在哪儿(还没接到发现链上)。 */
interface ToolPlan {
  /** 要跑的几步。按顺序跑,任何一步非 0 就整个失败。 */
  steps: { bin: string; args: string[] }[]
  /** 真身的绝对路径。 */
  binAbs: string
  /** 怎么接到 `<dir>/bin/<cmd>`:原地(装的时候就落在那儿)/ 软链 / 外壳脚本。 */
  link: 'in-place' | 'symlink' | 'wrapper'
}

/**
 * 四个包管理器各自"装进我们自己的目录"的写法。
 *
 * ⚠️ 四条路各不相同,**不是一个 `--prefix` 能抹平的**:
 *    · cargo   `--root <dir>` 自己就会落到 `<dir>/bin/`,原地可用。
 *    · dotnet  `--tool-path` 同理原地可用,但它在目标已存在时**直接报错**(不是覆盖),
 *              所以这一档靠外面那层 wipe 兜着。
 *    · python3 没有"装进任意目录"的干净写法 —— `pip --target` 装出来的是库不是入口点。
 *              只能先造 venv 再往里 pip,产物在 `<dir>/venv/bin/`,要软链出来。
 *              venv 的入口点 shebang 写的是**绝对路径**,所以软链过去照样跑得起来。
 *    · gem     `--install-dir` 的产物必须配 `GEM_HOME` 才跑得动,只能包一层外壳(见
 *              {@link gemWrapper})。
 */
function toolPlan(
  tool: LspToolchain,
  dir: string,
  pkg: string,
  cmd: string,
  args: string[],
  /**
   * 跟主包一起装的额外包 / 版本约束(cmake 的 `pygls<2`)。整段理由在 spec 的
   * `extraPkgs` 上。⚠️ 四个包管理器对"多个包"的支持不一样,下面逐档处理 ——
   * 其中 **dotnet 一次只认一个包**,所以那一档是拆成多步,语义也只能是"再装几个工具"。
   */
  extraPkgs: string[] = []
): ToolPlan {
  switch (tool) {
    case 'cargo':
      // `cargo install` 认多个 crate。
      return {
        steps: [{ bin: 'cargo', args: ['install', '--root', dir, ...args, pkg, ...extraPkgs] }],
        binAbs: join(dir, 'bin', cmd),
        link: 'in-place'
      }
    case 'dotnet':
      // `dotnet tool install` **一次只认一个包**,多写一个是报错不是装两个。拆成多步。
      return {
        steps: [
          { bin: 'dotnet', args: ['tool', 'install', pkg, '--tool-path', join(dir, 'bin'), ...args] },
          ...extraPkgs.map((p) => ({
            bin: 'dotnet',
            args: ['tool', 'install', p, '--tool-path', join(dir, 'bin'), ...args]
          }))
        ],
        binAbs: join(dir, 'bin', cmd),
        link: 'in-place'
      }
    case 'python3':
      return {
        steps: [
          { bin: 'python3', args: ['-m', 'venv', join(dir, 'venv')] },
          // ⚠️ 用 venv 里那个 pip 的**绝对路径**,不是 `pip`。`python3 -m pip` 装到的是
          //    系统 site-packages —— 那就违反了纪律 ①(不往用户的全局环境里写)。
          //
          // ⚠️ `extraPkgs` 放在 `pkg` **前面**。pip 是一次性把所有参数丢给解析器统一解的,
          //    所以先后其实不影响结果 —— 写在前面是为了让 `pygls<2` 这种**约束**在命令行上
          //    一眼看得见,而不是藏在主包后面。
          { bin: join(dir, 'venv', 'bin', 'pip'), args: ['install', ...args, ...extraPkgs, pkg] }
        ],
        binAbs: join(dir, 'venv', 'bin', cmd),
        link: 'symlink'
      }
    case 'gem':
      return {
        steps: [
          {
            bin: 'gem',
            args: [
              'install',
              pkg,
              // `gem install` 认多个 gem 名。⚠️ 但 RubyGems 的版本约束走的是 `-v`,
              //    **不能**写成 `foo<2` 那种 pip 语法 —— 真要钉的话得靠 `args` 里的 `-v`,
              //    而那个开关会作用到这一条命令里的所有 gem 上。今天没人用,记着这个坑。
              ...extraPkgs,
              '--install-dir',
              join(dir, 'gems'),
              '--bindir',
              join(dir, 'gems', 'bin'),
              // 文档占的体积比 gem 本身大得多,而我们一行都不会显示。
              '--no-document',
              ...args
            ]
          }
        ],
        binAbs: join(dir, 'gems', 'bin', cmd),
        link: 'wrapper'
      }
  }
}

/**
 * 用那门语言自己的包管理器装一个 server,装进我们自己的目录。
 *
 * 和另外两档共用同一套纪律(隔离 / 复核 / 不留半成品),差别只有三处:
 *  ① **前提会不成立**。机器上没有那个工具链是常态,那一句必须说成「这台机器上没有
 *     cargo」+ 能抄的命令,**不是**「装失败了」—— 同 download 档「上游不出这个构建」。
 *  ② **超时长得多**,见 {@link TOOLCHAIN_TIMEOUT_MS}。
 *  ③ **整个 `<dir>` 先清空**,同 download 档。代价说清楚:装失败的话,上一次装好的
 *     那一份也没了。接受它是因为 `dotnet tool install` 在目标已存在时直接报错,而
 *     "重装修不好"比"重装丢旧版"坏得多。
 */
async function runToolchain(
  spec: LspServerSpec,
  i: Extract<LspInstallSpec, { kind: 'toolchain' }>,
  deps: LspInstallDeps,
  say: (phase: LspInstallProgress['phase'], note?: string) => void,
  bad: (error: string) => LspInstallOutcome
): Promise<LspInstallOutcome> {
  const cmd = spec.command.argv[0]
  if (!cmd) return bad(`「${spec.name}」这条条目的 command.argv 是空的,不知道该把哪个文件接出来`)

  // ⚠️ 这一步是**这台机器**的事实(节点上跑的是节点那台)。见 `probeToolchains`。
  //
  // ⚠️ 这里**故意只判"程序在不在",没走 `probeToolchains` 那条深一层的**。python3 缺
  //    venv/ensurepip 的话,下面第一步 `python3 -m venv` 自己会失败,而它那句原话是
  //    「apt install python3.12-venv」—— **比我们能写的任何一句都准**(它连版本号都带着)。
  //    在这儿先拦一道,只会把那句话换成一句更含糊的。按钮画不画是 `probeToolchains`
  //    的事,这儿是真跑。
  const has = deps.hasTool ?? ((t: LspToolchain) => !!resolveTool(t))
  if (!has(i.tool)) {
    return bad(
      `这台机器上没有 ${i.tool},装不了「${spec.name}」` + (i.hint ? ` —— 先自己装上:${i.hint}` : '')
    )
  }

  // 工具链在了,还要问它那门语言够不够新(整段在 `runtimeGate`)。
  const gate = await runtimeGate(spec, deps, `${i.tool} 会把能装的旧版本挨个试一遍,几分钟之后才失败`)
  if (gate) return bad(gate)

  const dir = installDir(deps.userDataDir, spec.id)
  say('preparing')
  try {
    await rm(dir, { recursive: true, force: true })
    await mkdir(join(dir, 'bin'), { recursive: true })
  } catch (e) {
    return bad(`建不了安装目录 ${dir}:${(e as Error).message}`)
  }
  if (deps.signal?.aborted) return bad('取消了')

  const plan = toolPlan(i.tool, dir, i.pkg, cmd, i.args ?? [], i.extraPkgs ?? [])
  const runTool = deps.runTool ?? realTool
  for (const step of plan.steps) {
    say('installing', `${step.bin} ${step.args.join(' ')}`)
    const { code, tail } = await runTool(
      step.bin,
      step.args,
      dir,
      (line) => say('installing', line),
      deps.signal,
      undefined,
      TOOLCHAIN_TIMEOUT_MS
    )
    if (deps.signal?.aborted) {
      await wipe(dir)
      return bad('取消了')
    }
    if (code !== 0) {
      await wipe(dir)
      return bad(
        `${step.bin} 退出码 ${code ?? '(没退出码,被杀掉或起不来)'}:${tail.slice(-600)}`
      )
    }
  }

  // ── 接到发现链上(纪律 ③:只在全部成功之后)────────────────────────────────
  say('linking')
  if (!existsSync(plan.binAbs)) {
    // 真实会发生的配置错:条目写的 `command.argv[0]` 和包里可执行文件的名字对不上。
    // 不说清楚的话,表现是"装完了还是没装",而包管理器那边一切正常。
    await wipe(dir)
    return bad(
      `${i.tool} 装完了,但包里没有叫「${cmd}」的可执行文件(找的是 ${plan.binAbs})—— ` +
        `条目的 command.argv[0] 和 ${i.pkg} 的可执行文件名对不上`
    )
  }
  const to = join(dir, 'bin', cmd)
  try {
    if (plan.link === 'symlink') {
      await rm(to, { force: true })
      await symlink(plan.binAbs, to)
    } else if (plan.link === 'wrapper') {
      await writeFile(to, gemWrapper(join(dir, 'gems'), cmd))
      await makeExecutable(to)
    }
    // 'in-place':装的时候就落在 `<dir>/bin/<cmd>`,再软链一次会变成自己指自己。
  } catch (e) {
    await wipe(dir)
    return bad(`接不上可执行文件 ${to}:${(e as Error).message}`)
  }

  // ── 复核,见文件头纪律 ② ──────────────────────────────────────────────────────
  const re = await resolveCommand(spec, { userDataDir: deps.userDataDir, root: deps.userDataDir })
  if (!re || re.from !== 'managed') {
    await wipe(dir)
    return bad(`装完了但发现链还是找不到它(期望 managed 档的 ${to})`)
  }

  say('done')
  return { serverId: spec.id, ok: true, resolvedPath: re.argv[0] as string }
}

/** 单测要的内部件。产品代码别从这儿拿。 */
export const __testing = {
  realNpm,
  realTool,
  toolPlan,
  gemWrapper,
  NPM_TIMEOUT_MS,
  TOOLCHAIN_TIMEOUT_MS,
  NOTE_MAX
}
