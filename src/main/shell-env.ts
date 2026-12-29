/**
 * 「用户 shell 里的环境」解析**一次**就缓存 —— 之后每条要跑的命令都用 `--no-rcs`。
 *
 * ## 为什么有这个模块
 *
 * 2026-09-09 在 mac(zsh + conda)上实测,同一个 `true`:
 *
 * | argv                        | 耗时   | 谁花的            |
 * | --------------------------- | ------ | ----------------- |
 * | `zsh --no-rcs -l -c true`   | 0.006s | zsh 本身的地板    |
 * | `zsh -l -c true`            | 0.400s | `.zprofile` 394ms |
 * | `zsh -i -l -c true`         | 1.094s | 再加 `.zshrc` 694ms |
 *
 * 而「点一次调试」要付一整个 `-i -l`(`terminal.ts` 的 `commandShell`),rsync / 探测那些
 * 步骤每步再付一个 `-l`(`harness/host-exec.ts` 的 `loginShellArgv`)。这 1.09s 全花在
 * **反复 source 同一组 rc** 上 —— 内容每次都一样,只有第一次是有信息量的。
 *
 * ## ⚠️ 为什么不能直接把 `-i` 删掉(这是最容易想到、且是错的那一手)
 *
 * 同一台 mac 上实测:
 *
 * ```
 * zsh -l    -c 'command -v node'  →  /opt/homebrew/bin/node
 * zsh -i -l -c 'command -v node'  →  /usr/local/bin/node
 * ```
 *
 * `.zshrc` 把 `/usr/local/bin` 提到了前面。删掉 `-i` **不是"PATH 少几条"、是换了一个
 * node 二进制** —— 版本可能不同,`node_modules` 里编译过的原生模块(better-sqlite3 那类)
 * 直接 ABI 对不上,而且人在终端里手敲同一条命令是好的,只有在 Selena 里跑才炸。
 * 所以这里的做法是**保住 `-i -l` 的结果、只是不再每次重算**。
 *
 * ## 这份缓存什么时候是错的
 *
 * 三种,都记在这儿别让人再去猜:
 *
 *  1. **人改了 rc**(`.zshrc` / `.zprofile` / `.zshenv`)。缓存活在进程里,要重启 Selena
 *     才会重解析。判据故意不做成 mtime 比对:zsh 的 rc 是一串文件(`.zshenv`/`.zprofile`/
 *     `.zshrc`/`.zlogin`,还能被 `ZDOTDIR` 改地方,还能互相 source),盯不全的 mtime 比
 *     "重启一下"更容易骗人。
 *  2. **rc 里有按目录变的逻辑** —— direnv 的 hook、nvm 的 `.nvmrc` 自动切换那类。它们靠
 *     `chpwd`/`precmd` 钩子,而这里跑的命令是 `--no-rcs`,钩子根本不存在。2026-09-09 这台
 *     机器上验过没这回事(node 落在 `/usr/local/bin`、`/opt/homebrew/bin` 这种固定路径,
 *     不是 `~/.nvm/versions/…`),所以按"没有"实现。以后要是有人的项目靠 direnv 拿
 *     环境变量,先看这一条。
 *  3. **rc 里定义的 shell 函数和 alias 带不过来** —— 只有变量会。所以凡是"要跑的其实是个
 *     shell 函数"的命令都会 `command not found`。已确认的两个真调用者都是二进制
 *     (`npm`、`claude` = `/opt/homebrew/bin/claude`),但这是**这台机器上的事实、不是保证**。
 *
 * 出了任何一种,`SELENA_SHELL_ENV=0` 能把整套关掉退回原行为(每次真跑 `-i -l`),不用改代码。
 *
 * ## 边界:交互 shell tab **不走**这儿
 *
 * `terminal.ts` 的 `defaultShell()`(人自己在里面敲命令那种)必须保持真 login shell:
 * alias、函数、提示符、conda 的 `(base)` 都得在。这个模块只服务"跑一条给定的命令"那一路,
 * 那一路的输出是给机器看的,alias 不参与。
 */

import { execFile } from 'node:child_process'

/**
 * 探测输出的护栏。rc 常常自己往 stdout 打东西(banner、fortune、node 版本提示),
 * 拿不到干净的流,所以只认这两个记号**之间**的部分。
 */
const MARK_BEGIN = '__selena_env_begin__'
const MARK_END = '__selena_env_end__'

/**
 * 探测脚本。两处刻意:
 *
 *  · `/usr/bin/env -0` 用 **NUL** 分隔,不用换行 —— 环境变量的值里合法地可以有换行
 *    (多行的 `LS_COLORS`、粘进去的 key),按 `\n` 切会把一条拆成两条、还会拼出假的变量名。
 *    走绝对路径是因为这条脚本正是在"PATH 还没确定"的语境里跑的。
 *  · `printf '%s\0'` 而不是把 `\0` 写进字面量:zsh 和 bash 的 builtin printf 对格式串里
 *    的八进制转义处理不完全一致,`%s` 这种写法两边都稳。
 */
const PROBE = `printf '%s\\0' ${MARK_BEGIN}; /usr/bin/env -0; printf '%s\\0' ${MARK_END}`

/** 探测本身的上限。实测 `-i -l` 1.09s,给到 8s 是留给"rc 里有网络请求"那种病态情况。 */
const PROBE_TIMEOUT_MS = 8_000

/**
 * 不能进缓存的变量。前四个是**位置信息**:探测那一刻的 `PWD` 要是被固化下来发给以后每个
 * 进程,那些读 `PWD` 而不是 `getcwd()` 的工具(不少 shell 脚本)就会在错的目录里干活 ——
 * 而我们明明给了 `cwd`。`TERM` 留给调用点定:探测时没有 tty,这里拿到的大概是 `dumb`,
 * 而 pty 那一路要的是 `xterm-256color`。
 */
const DROP = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'TERM'])

/** 关掉整套缓存(退回每次真跑 `-i -l`)。判据写成"显式等于 0",默认是开。 */
function enabled(): boolean {
  return process.platform !== 'win32' && process.env['SELENA_SHELL_ENV'] !== '0'
}

function userShell(): string {
  return process.env['SHELL'] || '/bin/zsh'
}

/**
 * 从探测的 stdout 里切出环境。**纯函数**,单测就打这儿。
 *
 * 两个记号都用"半匹配"找(`endsWith` / `startsWith`)而不是相等:rc 打的 banner 后面没有
 * NUL,会和 BEGIN 粘成同一段;END 后面 shell 还可能再打点什么,也粘在同一段里。要求相等
 * 就会在"某人 `.zshrc` 里有个 echo"时静悄悄拿不到环境。
 *
 * @returns 解析不出来(记号缺失、一条变量都没有)时给 `null` —— 调用方据此降级走老路,
 *          **不要**在这儿返回空对象:空环境跑出来的 `command not found` 比慢得多难查。
 */
export function parseShellEnv(stdout: string): Record<string, string> | null {
  const parts = stdout.split('\0')
  const b = parts.findIndex((p) => p.endsWith(MARK_BEGIN))
  if (b < 0) return null
  const e = parts.findIndex((p, i) => i > b && p.startsWith(MARK_END))
  if (e < 0) return null
  const out: Record<string, string> = {}
  for (const item of parts.slice(b + 1, e)) {
    const eq = item.indexOf('=')
    // `eq <= 0` 一起挡掉两种:没有等号的碎片,和 `=x` 这种空名字(POSIX 下不是合法变量名)。
    if (eq <= 0) continue
    const k = item.slice(0, eq)
    if (DROP.has(k)) continue
    out[k] = item.slice(eq + 1)
  }
  return Object.keys(out).length > 0 ? out : null
}

/** 探测用的 argv。导出只为让单测能钉住"探测本身仍然是 `-i -l`"。 */
export function shellEnvProbeArgv(): { file: string; args: string[] } {
  return { file: userShell(), args: ['-i', '-l', '-c', PROBE] }
}

let cached: Record<string, string> | null = null
let inflight: Promise<Record<string, string> | null> | null = null

/**
 * 同步读缓存。没热好就给 `null`,调用方走原来的 `-i -l`(慢,但对)。
 *
 * 故意不做成 async:`startTerm` 是同步的(要立刻回一个 boolean 给 IPC),把它改成 async
 * 会把 run-ipc / terminal 那一串调用点全拖成异步,为省 1s 不值。预热在 `whenReady` 之后
 * 就发车,而人点调试至少在那之后好几秒 —— 实际命中率接近 1,没命中也只是回到今天的速度。
 */
export function cachedShellEnv(): Record<string, string> | null {
  return cached
}

/**
 * 预热。`whenReady` 之后 fire-and-forget 调一次即可;重复调只会共用同一次探测
 * (`inflight`),不会真的多跑几个 shell。
 */
export function warmShellEnv(): Promise<Record<string, string> | null> {
  if (cached) return Promise.resolve(cached)
  if (inflight) return inflight
  if (!enabled()) return Promise.resolve(null)
  const { file, args } = shellEnvProbeArgv()
  const probe = new Promise<Record<string, string> | null>((resolve) => {
    execFile(
      file,
      args,
      // `-i` 在没有 tty 的地方会往 stderr 抱怨 job control —— 那是**预期**的噪音,不看
      // stderr、也不拿退出码当判据,只看 stdout 里有没有那两个记号。
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (_err, stdout) => resolve(parseShellEnv(typeof stdout === 'string' ? stdout : ''))
    )
  }).then((env) => {
    cached = env
    // 探完就把 `inflight` 放掉。**留着它不只是占内存**:探测失败(`env === null`)时
    // `cached` 还是 null,下一次调用就该真的再探一遍 —— 而 `inflight` 不清就会永远
    // 拿到那个已经失败的 Promise,于是"重试"变成"重放同一个 null"。
    inflight = null
    return env
  })
  // 存的是**整条 `.then` 链**而不是 `probe` 里那层:并发调用者要等到"缓存已经写好"
  // 那一刻,而不是"execFile 回调跑完"那一刻,否则先返回的那个还会看到空缓存。
  inflight = probe
  return probe
}

/** 只给测试用:把缓存清空,让下一次 {@link warmShellEnv} 真的再探一遍。 */
export function resetShellEnvForTests(): void {
  cached = null
  inflight = null
}

/**
 * 「一个 rc 都别读」这句话怎么说 —— **每个 shell 说法不一样,而说错的代价是命令根本没跑**。
 *
 * `zsh --no-rcs` 是 zsh 专有的。`bash --no-rcs -c true` 不是"多给一个没用的选项",是
 * `bash: --no-rcs: invalid option` 然后退出码 2 —— 于是"跑一下 dev"变成一句看不懂的
 * 用法错误。所以这里**按名字白名单**,认不出的一律给 `null`(调用方降级走原来那份
 * 慢 argv)。同 `run-commands.ts` 那条:多等 1s,好过跑不起来。
 *
 * `sh` / `dash` 不在表里是**故意**的:POSIX sh 非交互时本来就不读 rc(只看 `$ENV`),
 * 没有"关掉"的开关可给,拿它当 `[]` 会让人以为这里漏了。它走降级那路,而那路对它来说
 * 本来也就不慢。
 */
function noRcArgs(shellFile: string): string[] | null {
  const name = shellFile.replace(/\\/g, '/').split('/').pop() ?? ''
  // 只用 `-c` 不带 `-l`:`-l` 会去 source `.zprofile`,那正是要省掉的 394ms。
  if (name === 'zsh') return ['--no-rcs', '-c'] // `.zshenv` 也不读 —— 环境全靠缓存
  if (name === 'bash') return ['--norc', '--noprofile', '-c']
  if (name === 'fish') return ['--no-config', '-c']
  return null
}

/**
 * 「跑这条命令」的 argv + 要额外注入的环境。**两个调用点共用这一个决定**
 * (`terminal.ts` 的 `commandShell`、`harness/host-exec.ts` 的 `loginShellArgv`),
 * 免得以后只改一处、另一处悄悄留在慢路上。
 *
 * @param fallbackArgs 缓存没热好时用的 argv 尾巴 —— 就是各调用点原来那份(`-i -l -c` /
 *        `-l -c`)。它们**本来就不一样**(pty 那路要交互 rc,非 pty 那路没 tty 不能要),
 *        所以降级形状得由调用点自己给,这儿不替它们选。
 */
export function runCommandArgv(
  command: string,
  fallbackArgs: readonly string[],
  /**
   * 设置→扩展「agent 命令用的 shell」解析出来的绝对路径(shared/agent-shell.ts)。只有
   * run_on_host 那一路会给;人的终端 / 「运行」按钮不给,行为一个字节都不变。
   */
  shellOverride?: string | null
): { file: string; args: string[]; env: Record<string, string> | null } {
  if (shellOverride) return overrideArgv(command, fallbackArgs, shellOverride)
  const file = userShell()
  const env = cachedShellEnv()
  const noRc = env ? noRcArgs(file) : null
  // 两个条件缺一个就降级:没缓存(环境不全)、或者不认识这个 shell(说不出"别读 rc")。
  if (!env || !noRc) return { file, args: [...fallbackArgs, command], env: null }
  return { file, args: [...noRc, command], env }
}

/** 能用 `sh -c '<脚本>' _ a b` 把 a/b 当 `$1`/`$2` 传进去的 shell。fish 不是(它没有 `$1`)。 */
const POSIX_ARGV_SHELLS = new Set(['zsh', 'bash', 'sh', 'dash', 'ksh'])

/**
 * 换了 shell 之后的 argv。**环境仍然来自人的登录 shell**(`$SHELL`,`.zprofile` 里的 Homebrew
 * PATH 在那儿),只是执行换人 —— 一个 zsh 用户的 `~/.bash_profile` 多半是空的,让 bash 自己
 * `-l` 去读,拿到的就是一份没有 `/opt/homebrew/bin` 的 PATH。
 *
 *  · 缓存热了:直接 `<override> <别读 rc> -c <命令>` + 缓存的环境(同上面那条快路)。
 *  · 没热:让 `$SHELL` 照原样(调用点给的 `-l -c` / `-i -l -c`)登录一次拿环境,然后
 *    `exec` 给 override。路径和命令都走 `$1`/`$2` 传,**不拼进脚本串**,省掉一层引号转义。
 *  · `$SHELL` 不是 POSIX 系(fish 之类):没法这样接力,退成 override 自己 `-l -c`。
 *    PATH 可能不全,但那是这台机器上人自己选了 fish 又选了 bash 的组合,至少执行的 shell 是对的。
 */
function overrideArgv(
  command: string,
  fallbackArgs: readonly string[],
  override: string
): { file: string; args: string[]; env: Record<string, string> | null } {
  const noRc = noRcArgs(override)
  // 校验层只放 bash / zsh 过来,这里拿不到 noRc 说明有人绕过了它 —— 照没配处理,别瞎猜选项。
  if (!noRc) return runCommandArgv(command, fallbackArgs)
  const env = cachedShellEnv()
  if (env) return { file: override, args: [...noRc, command], env }
  const user = userShell()
  const userName = user.replace(/\\/g, '/').split('/').pop() ?? ''
  if (!POSIX_ARGV_SHELLS.has(userName)) return { file: override, args: ['-l', '-c', command], env: null }
  const handoff = `exec "$1" ${noRc.join(' ')} "$2"`
  return { file: user, args: [...fallbackArgs, handoff, '_', override, command], env: null }
}
