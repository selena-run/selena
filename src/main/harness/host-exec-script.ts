// ─────────────────────────────────────────────────────────────────────────────
// host-exec-script —— 宿主执行通道里「那条脚本」的**纯函数**:怎么拼(准备 + 执行)、用什么
// shell 起、起进程的选项,以及事后怎么**读它的输出**(阶段哨兵、失败分档、失败行、sudo 提示符)。
// MAIN PROCESS ONLY(跑在这台 mac 上)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 从 host-exec.ts 原样搬出来的(2026-10-31,优化方案 A3「纯函数先拆」)。真起进程的
// `runProc`、盯 pty 的 `watchPty` 仍然在 host-exec.ts —— 这里只放「给定输入,算出一个值」的那部分,
// 好让它们不必穿过整条 runner(它会先撞上 rsync)就能被单测钉住。
//
// ⚠️ 调用方照旧从 `./host-exec` import(那边原样 re-export)。`run-ipc.ts` 用的
//    `buildHostExecScript` 也是从那边拿的,别为了"少绕一层"改指到这儿 —— 两条路(agent 的
//    run_on_host、工具条的构建按钮)必须跑**同一段**脚本,入口只留一个,漂移就无从发生。
//
// ── 准备 + 执行的那条脚本 ─────────────────────────────────────────────────────
//
// 从「四次 child_process」改成「一次 rsync + 一条脚本」的理由:那条脚本要能跑在 **pty** 里,
// 而 pty 只跑一条命令。这一步换来的是人从第一秒就看得见 —— `npm ci` 要好几分钟,没有实时
// 输出的那几分钟里,界面上和"卡死了"完全一样。
//
// rsync **没有**并进来,那一步留在 JS 侧:它带 `--delete`,需要那把进程内互斥锁和
// 「我跑的时候镜像被换过」的计数,而这两样都是 JS 的状态,shell 里做不到。
// 反过来,`npm ci` 那一步的互斥**只能**在脚本里做(它跑在 pty 里,JS 侧看不到它什么时候完),
// 用的是 `.selena-out/.deps-lock` 那把 mkdir 锁,见 buildHostExecScript。

import { runCommandArgv } from '../shell-env'
import { buildSkipReason, type BuildSkipReason } from '../../shared/run-commands'
import { stripAnsi } from './colima-provision'

// ⚠️ `npm ci` 的那个戳(node_modules/.selena-deps-stamp)现在由脚本自己写,不再是 JS 常量 ——
//    整个准备阶段都搬进 buildHostExecScript 了,判据的说明也在那儿。

/** 阶段哨兵的前缀。人看到的是一行灰字,我们拿它判"死在哪一步"。 */
const PHASE_MARK = '··· selena '

/** 脚本里三个阶段的名字。**必须是 ASCII 单词** —— 它同时是给人看的标题和给我们的判据。 */
export type HostExecPhase = 'deps' | 'build' | 'exec'

/**
 * 跳过 build 时打给人看的那句话,一档一句。
 *
 * ⚠️ 两档分开写不是修辞:现场看到这行的人要据此决定去查哪张词表。而且这行是**唯一**的
 *    线索 —— 跳过之后一切正常,只有产物悄悄是旧的。文案里别出现分号(pty 原样打,但
 *    这串要经 `printf` 的单引号,`'` 更是不能有)。
 */
const SKIP_BUILD_NOTE: Record<BuildSkipReason, string> = {
  'self-compiling': '这条命令自己就是编译器,不读 out/',
  'other-toolchain': '这条命令走的是另一条工具链(iOS/Android 那边),不读 out/'
}

/**
 * 起进程的 argv:**login shell**(§6.8,这坑栽过三次)。
 *
 * 别写成 `spawn('npm', [...])`:`/opt/homebrew/bin` 不在非登录 shell 的 PATH 里,后果是
 * `npm: command not found` —— 而 agent 拿到这个输出会开始怀疑**自己的代码**,然后花十分钟
 * 去改一个根本没坏的东西。
 *
 * 用 `-l` 不用 terminal.ts 那个 `-i -l`:我们这里没有 tty,zsh 的交互模式会抱怨 job control
 * 并加载一堆和 tty 相关的 rc。homebrew 的 PATH 在 `~/.zprofile`(登录),`-l` 就够。
 *
 * ⚠️ 但 `-l` **不是"便宜的那一档"** —— 2026-09-09 实测它在 mac 上 0.400s,离 `--no-rcs` 的
 * 0.006s 差 65 倍(`.zprofile` 自己就吃 394ms)。这一路每个准备步骤都付一次,所以和 pty
 * 那一路合用同一份缓存(`shell-env.ts`);热好了走 `--no-rcs`,没热好才落回下面这个 `-l -c`。
 * 降级形状仍然是 `-l` 而不是 `-i -l`:上面那段"没有 tty"的理由一个字都没变。
 */
export function loginShellArgv(
  command: string,
  /** 设置里的「agent 命令用的 shell」(已解析的绝对路径)。缺席 = `$SHELL`,同以前。 */
  shellOverride?: string | null
): {
  file: string
  args: string[]
  env: Record<string, string> | null
} {
  return runCommandArgv(command, ['-l', '-c'], shellOverride)
}

/**
 * 从输出尾巴里捞失败行。**只做 tail 这一档**(§4.3):别为了把它做准而去改 151 个探针的
 * 输出格式 —— 那是在为一个「锦上添花」的字段动整套测试的契约。捞不到就不给这个字段,
 * agent 照样有 `tail` 可读。
 */
export function extractFailures(tail: string): string[] | undefined {
  const hits = tail
    .split('\n')
    // ⚠️ 符号标记(✘/✗/×)必须**另开一支、不能带 `\b`**:`\b` 是"单词边界",而这些符号不是
    //    word 字符,`✘ foo` 里的 `✘` 后面根本不存在单词边界 —— 和字母词写在同一支里会永远不匹配。
    .filter((l) => /(^|\s)(FAIL|AssertionError|Error:|failed)\b/i.test(l) || /[✘✗×]/.test(l))
    .map((l) => l.replace(/\[[0-9;]*m/g, '').trim())
    .filter((l) => l.length > 0 && l.length < 400)
  if (hits.length === 0) return undefined
  return hits.slice(0, 20)
}

/**
 * 准备 + 执行的完整脚本。**pty 路径和降级路径跑的是同一段** —— 两套实现的下场是
 * "窗口开着时能过、关着时报个别的错",而那种差异没人会想到去查。
 *
 * `command` 拼在**最末尾**,所以它自己带换行也不会破坏前面那一段。
 *
 * ⚠️ 各行用 **`\n`** 连,不要用 `'; '`。它跑在 `$SHELL -i -l -c <script>` 里(argv 传参),
 *    换行完全合法;而 `'; '` 连接会同时踩两个语法错误 —— `then` 后面多一个 `;`(`then;` 非法),
 *    以及本身就以 `;` 收尾的行拼出 `;;`(zsh 把它当 case 的结束符,直接 parse error)。
 *    2026-08-25 线上就是这么炸的:一点「构建」,pty 里 `zsh:1: parse error near \`__h=$(cat
 *    node_modul...'`,退出码 1,而准备阶段一个哨兵都没打印出来。`toContain` 那种断言看不见
 *    这一类问题 —— 所以下面钉着一条**真把脚本喂给 shell 做 `-n` 语法检查**的测试。
 *
 * ⚠️ 退出码 92/93 是给准备阶段的暗号,而 `command` 自己**也可能** `exit 92`。所以判定阶段
 *    以**哨兵行**为准、退出码只在没有哨兵时兜底:最后一个哨兵是 `exec` 就说明准备阶段全过了,
 *    那个 92 是她自己的。这不是安全边界(她能打印任何字符串),只是错误分类 —— 分错的代价
 *    是一句归因不准的提示,不是执行了不该执行的东西。
 */
export function buildHostExecScript(command: string): string {
  const skipReason = buildSkipReason(command)
  const prep = [
    // 哨兵函数。`\033[2m` 是暗淡:它是过程标记,不该和命令自己的输出抢注意力。
    `__p(){ printf '\\n\\033[2m${PHASE_MARK}%s ···\\033[0m\\n' "$1"; }`,
    `__p deps`,
    // Electron 二进制缺不缺(2026-12-23 加)。electron 44 的 package.json **没有 postinstall**,
    // `npm ci` 只装 JS 壳;二进制要等第一次 `require('electron')` 时由它的 index.js 现下 ——
    // 而 electron-vite 自己解析路径、不走那个函数。于是镜像每重跑一次 `npm ci`(lock 一变就会:
    // 那天是升 claude-agent-sdk),点调试就死在 `check:electron` 的「找不到 path.txt」上。
    //
    // 判据和 install.js 自己的 isInstalled() 对齐:path.txt 在、它指的文件也在。path.txt 缺时
    // 拼出来的是 `dist/` 这个目录,`-f` 照样判假 —— 一条式子盖住"从没装过"和"装了半截"两种。
    // 只在 install.js 存在时才算缺:非 Electron 项目、或者 electron 还没进 node_modules,都不归这里管。
    `__e(){ [ -f node_modules/electron/install.js ] && [ ! -f "node_modules/electron/dist/$(cat node_modules/electron/path.txt 2>/dev/null)" ]; }`,
    // 依赖判据是 **package-lock.json 的内容 hash**,不是 mtime(rsync -a 保 mtime,但被
    // touch 一下就白装两分钟)。戳写在 node_modules 里面:那个目录被删/被换,判据自动失效。
    // 用 `npm ci` 不用 `npm install`:后者会改写 lock,而镜像是只读副本,改了也留不下来。
    `if [ -f package-lock.json ]; then`,
    `  __w=$(shasum -a 256 package-lock.json | awk '{print $1}')`,
    `  __h=$(cat node_modules/.selena-deps-stamp 2>/dev/null)`,
    // 戳对但二进制缺也要进来:12-23 现场就是这个状态(npm ci 成功、戳已写),只在 npm ci 之后
    // 补的话,已经落进这个状态的镜像永远自愈不了。
    `  if [ "$__w" != "$__h" ] || __e; then`,
    // ⚠️ 跨进程锁(2026-12-12 加)。JS 侧那把互斥只包 rsync,两趟执行的准备阶段是并行的 ——
    //    lock 一变,两个会话前后脚调进来,两边都判"戳不对",于是**两个 npm ci 同时对着同一个
    //    node_modules**。实测现场:23:38 那趟 exit 1、23:42 那趟 exit 0 并写了戳,而 node_modules
    //    里只剩 `.bin`/`.package-lock.json`/戳这几个点文件、670 个包一个不剩 —— 失败那趟的回滚把
    //    成功那趟装的东西删光了。戳是对的、内容是空的,此后**每一趟**都跳过 npm ci 直接 build,
    //    报几百条 `Cannot find module 'vitest'` / `tsconfig.web.json not found`,看着像代码坏了。
    //
    //    · `mkdir` 当锁:原子、mac 和 Linux 都有(mac 没有 flock)。
    //    · 锁放 `.selena-out/`:它在 rsync 排除项里(`--delete` 碰不到),`npm ci` 也删不到它 ——
    //      放 node_modules 里会被 npm ci 自己清掉,放镜像根会被下一趟 rsync 删掉,两处都等于没锁。
    //    · 持有者死了(被 SIGKILL、pty 被关)trap 不会跑,所以锁里记 pid,`kill -0` 不通就收走。
    //      pid 还没写进去的那一瞬(mkdir 和 echo 之间)读到空串 —— 只等不收,空了 60s 才当残留。
    //    · 拿到锁之后**重读一遍戳**:排队等的那段时间里前一个人很可能已经装好了,那就不该再装一遍
    //      (再装一遍不止浪费几分钟,还会把正在用这份 node_modules 跑测试的那一趟打掉)。
    `    mkdir -p .selena-out; __L=.selena-out/.deps-lock; __n=0`,
    `    until mkdir "$__L" 2>/dev/null; do`,
    `      __o=$(cat "$__L/pid" 2>/dev/null)`,
    `      if [ -n "$__o" ] && ! kill -0 "$__o" 2>/dev/null; then rm -rf "$__L"; continue; fi`,
    `      if [ -z "$__o" ] && [ "$__n" -ge 30 ]; then rm -rf "$__L"; continue; fi`,
    `      if [ "$__n" = 0 ]; then printf '\\033[2m▷ 另一趟正在装依赖(pid %s),等它装完\\033[0m\\n' "$__o"; fi`,
    `      __n=$((__n + 1)); sleep 2`,
    `    done`,
    `    echo $$ > "$__L/pid"; trap 'rm -rf "$__L"' EXIT`,
    `    __h=$(cat node_modules/.selena-deps-stamp 2>/dev/null)`,
    // 戳**在 npm ci 成功之后**才写:装到一半失败留下的半份 node_modules 不该被判成"已最新"。
    `    if [ "$__w" != "$__h" ]; then npm ci || exit 92; mkdir -p node_modules; printf '%s' "$__w" > node_modules/.selena-deps-stamp; fi`,
    // 补 Electron 二进制。放在锁里:两趟同时解压进同一个 dist/ 会互相踩;排队那趟进来时重判
    // 一次 __e,前一趟装好了就不再碰。
    //
    // ⚠️ 失败**不退 92**,只打一行字。vitest/typecheck 这类命令根本用不到二进制,一次网络抖动
    //    不该把它们也拦下;真要用的 dev/e2e 自有 `check:electron` 在门口报清楚补救命令。
    //    镜像用 `${ELECTRON_MIRROR-…}`:宿主自己配了就听它的,没配才用 npmmirror(和
    //    scripts/check-electron-binary.mjs 给人的那条补救命令同一个地址)。
    `    if __e; then`,
    `      printf '\\033[2m▷ Electron 二进制缺失(npm ci 不会装它),补装\\033[0m\\n'`,
    `      ELECTRON_MIRROR="\${ELECTRON_MIRROR-https://npmmirror.com/mirrors/electron/}" node node_modules/electron/install.js || printf '\\033[33m▷ Electron 二进制补装失败 —— 用不到它的命令照常跑,dev/e2e 会在 check:electron 那步拦下\\033[0m\\n'`,
    `    fi`,
    `    rm -rf "$__L"; trap - EXIT`,
    `  fi`,
    `fi`,
    `__p build`,
    // 这条命令不读 `out/` ⇒ 整段跳过。判据和它的保守方向在 `shared/run-commands.ts` 的
    // `buildSkipReason` 里,那儿有实测数字和为什么不能用 kind。
    //
    // ⚠️ 哨兵照打、**并且打一行说明、还要说明是哪一档**:静默跳过会让"我明明改了代码,它怎么
    //    没重新构建"变成一个查不出来的问题。两档的误判原因完全不同(一个是认错了编译器,
    //    一个是认错了工具链),话写一样的话,现场就分不出该去查哪张表。
    //    哨兵留着也让 `lastPhase`/`classifyFailure` 的阶段序列不变。
    ...(skipReason
      ? [`printf '\\033[2m▷ ${SKIP_BUILD_NOTE[skipReason]} —— 跳过 build\\033[0m\\n'`]
      : [
          // 复用仓库现成的 build-if-stale:它比 src 的最后改动时间和 out/.build-stamp,新就跳过。
          // rsync `-a` 保 mtime,所以这个比对在镜像里依然精确(这正是用 -a 的理由之一)。
          `if [ -f e2e/build-if-stale.mjs ]; then node e2e/build-if-stale.mjs || exit 93; fi`
        ]),
    `__p exec`
  ].join('\n')
  return `${prep}\n${command}`
}

/** 输出里最后一个阶段哨兵。一个都没有 ⇒ null(脚本连第一行都没跑起来)。 */
export function lastPhase(out: string): HostExecPhase | null {
  let phase: HostExecPhase | null = null
  const re = new RegExp(`${PHASE_MARK}(deps|build|exec) `, 'g')
  for (const m of out.matchAll(re)) phase = m[1] as HostExecPhase
  return phase
}

/**
 * 「跑成这样该报哪一档」。阶段以哨兵为准,退出码只在哨兵缺席时兜底(见 buildHostExecScript)。
 * 已经到了 `exec` 就不再归准备阶段 —— 那之后的任何失败都是她那条命令自己的事。
 */
export function classifyFailure(out: string, code: number | null): 'deps-failed' | 'build-failed' | null {
  const phase = lastPhase(out)
  if (phase === 'exec') return null
  if (phase === 'build') return 'build-failed'
  if (phase === 'deps') return 'deps-failed'
  // 一个哨兵都没有:脚本没起来。退出码是唯一线索。
  return code === 92 ? 'deps-failed' : code === 93 ? 'build-failed' : null
}

// ── 起进程的选项 ──────────────────────────────────────────────────────────────

/**
 * `runProc` 给 `spawn` 的那份选项。**抽出来只有一个目的:让它可测。**
 *
 * `runProc`(在 host-exec.ts)自己起真进程、又不导出,而 host-exec.test.ts 刻意不 mock
 * `node:child_process`(那条 `zsh -n` 的语法测试是真起进程的)。于是"缓存的 PATH 到底有没有
 * 传到子进程手里"这一步就成了整条链上唯一没人看着的地方 —— 而它一错,症状就是
 * `npm: command not found`,也就是 {@link loginShellArgv} 头注里 §6.8 那句"栽过三次"的坑。
 * 所以把它拿出来当纯函数。
 *
 *  · `detached: true` 让子进程自成一个**进程组**。这是能杀干净的前提:`npm run e2e` 会
 *    fork 出 vitest / playwright / 一堆 browser,只杀那一个 pid 等于什么都没杀。
 *  · `env` 给了就**压在**继承的 `process.env` 上面(不是整份替换)。语义和 `terminal.ts`
 *    那一路逐字相同 —— 两处都吃 `shell-env.ts` 的缓存,行为分叉会让人以为是两套机制。
 *    不给就整个字段都不出现(继承 `process.env`),同改动之前。
 */
export function procSpawnOptions(o: { cwd: string; env?: Record<string, string> }): {
  cwd: string
  detached: true
  stdio: ['ignore', 'pipe', 'pipe']
  env?: NodeJS.ProcessEnv
} {
  return {
    cwd: o.cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(o.env ? { env: { ...process.env, ...o.env } } : {})
  }
}

/**
 * `runScript` 落到 `runProc` 上的 argv + 环境。
 *
 * ⚠️ 抽成函数纯粹是为了**堵一个盲区**:`loginShellArgv` 给出 env 这头有测试、
 * `procSpawnOptions` 把 env 交给 spawn 那头也有测试,而"中间这一步有没有把它传过去"
 * 原来夹在不导出的 `runScript` 里,谁都看不见 —— 2026-09-09 手工变异(把那行传递删掉)
 * 确实活了下来:两端全绿,而实际上跑的是一个**没有 PATH 的 `--no-rcs` shell**,
 * 症状就是 `npm: command not found`。
 *
 * `env` 是"给了才出现"的可选字段,理由见 {@link procSpawnOptions}。
 */
export function scriptShellArgs(
  script: string,
  shellOverride?: string | null
): {
  file: string
  args: string[]
  env?: Record<string, string>
} {
  const sh = loginShellArgv(script, shellOverride)
  return { file: sh.file, args: sh.args, ...(sh.env ? { env: sh.env } : {}) }
}

// ── B 族密码探测的「尾行像不像提示符」(P3,需求文档 §7.4)───────────────────────────
//
// 三条判据里只有第 ③ 条是纯文本判断,搬到这儿;另外两条(命令里有没有裸 sudo、静默了多久)
// 和它们的阈值仍然在 host-exec.ts 的 `watchPty` 旁边 —— 它们要读时钟、要读 pty 的状态。

/**
 * 提示符白名单。大小写不敏感(`Password`/`password` 都要认),`：`/`:` 两种冒号都收。
 *
 * 词尾用 `(?![A-Za-z])` 而不是 `\b`:要挡的只是 `passwordless` 这种拉丁半截词。原先的 `\b`
 * 让「密码」永远认不出 —— JS 的 `\b` 只把 [A-Za-z0-9_] 当单词字符(**带 `u` 标志也一样**),
 * 「码」和后面的冒号都不是,两者之间没有边界。
 */
const SUDO_PROMPT_RE = /^(password|密码|verify code)(?![A-Za-z]).*[:：]\s*$/i

/** 一段输出里**最后一个非空行**,去掉首尾空白。找不到(全是空行/空串)给空串。 */
function lastNonEmptyLine(s: string): string {
  const lines = s.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line) return line
  }
  return ''
}

/**
 * 这段 pty 输出的尾行(剥掉 ANSI、跳过空行)撞上提示符白名单了吗?—— B 族三条判据里的第 ③ 条。
 *
 * 只看**最后一个非空行**,不看全文:一条命令早先打印过一句 `Password:` 然后继续往下跑,
 * 此刻并不在等人。三步的顺序(剥 ANSI → 取尾行 → 对白名单)和搬出来之前 `watchPty` 里那一行
 * 内联表达式逐字相同,别调换。
 */
export function endsWithSudoPrompt(out: string): boolean {
  return SUDO_PROMPT_RE.test(lastNonEmptyLine(stripAnsi(out)))
}
