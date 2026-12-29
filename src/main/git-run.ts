// ─────────────────────────────────────────────────────────────────────────────
// 跑一条 git —— **全仓唯一的那个咽喉**。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 在这之前有两个几乎重复的 execFile 包装(`git` 与 `gitNet`),区别只有 env 和超时。magit
// 那一摊还要再来两种(带 stdin 的 `apply`、禁编辑器的写操作),四份各自维护的话,下面这些
// 只能挂在**每一份**上、漏一份就是一个静默的洞:
//
//   · 命令日志($ 那个 process buffer)—— 漏记的那条恰恰是你要查的那条;
//   · per-repo 写锁 / index.lock 重试 —— 漏一条就是一次「Unable to create index.lock」;
//   · 超时分档 —— 一个 10 秒打天下会掐死带 pre-commit 钩子的提交(见 PRE_PUSH 那条教训);
//   · env 那几道闸 —— 少一条就有一种挂住的情形。
//
// 所以这里只留 **一个** {@link run}。这和 `broadcast()` 只留一个出口是同一个理由:
// **只有一个入口才不会漏记。**
//
// ⚠️ 参数永远是 args 数组,**从不是 shell 字符串** —— 一个叫 `-i` 的分支名、一个带空格的
// 路径都不该有机会变成选项。(唯一的例外是 GIT_SEQUENCE_EDITOR 那条,见 git-ipc 里它自己的注释。)

// ── 这条 git 在哪台机器上跑(§8.2 / H7)────────────────────────────────────────
// 项目绑到**远程 harness**(colima)时,它的 `cwd` 是执行节点里的绝对路径 —— 在这台 mac 上
// 不存在,`execFile` 会直接 ENOENT。所以 `runOnce` 现在先问一句「这个 cwd 是谁的」。
//
// ⚠️ 判据是 `remoteHarnessForPath(cwd)` **前缀匹配**,而不是给 `GitRunOpts` 加一个 harnessId ——
//    后者要改 git-ipc 里九十多个调用点,漏掉任何一个都是**静默**走本机(见 projects.ts 那条注释)。
// ⚠️ 判据和「怎么摸那台机器的盘」都从 `./git-where` 拿,别直接 import projects / remote-fs:
//    这个文件也打进执行节点的 bundle(那里没有 electron),见那份的头注。
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'child_process'
import { accessSync, constants } from 'fs'
import { join, resolve } from 'path'
import { noteGitProc } from './git-proc-log'
import { touchesRemotes } from './git-remote-url'
import { GIT_SAFE_CONFIG } from './git-safe-config'
import { harnessAt, loadRemoteFs } from './git-where'
import type { NodeGitRun } from './harness-fs'

/** 一次**逻辑操作**的上下文 —— 只用于命令日志(`$`),不影响 git 怎么跑。 */
export interface GitOpContext {
  /** 触发它的 IPC 通道。 */
  channel: string
  /** 同一次逻辑操作里的所有命令共用一个 —— `$` 里按它折成一组。 */
  opId: string
  projectId: string
}

/**
 * 为什么是 AsyncLocalStorage 而不是一个模块级变量:主进程是并发的,四个常驻面板的刷新会
 * 交错在同一批 await 上。模块级变量在第一个 `await` 之后就不再属于发起它的那次调用了 ——
 * 表现是 `$` 里的 channel 张冠李戴,而那种日志比没有日志更糟。
 */
const opCtx = new AsyncLocalStorage<GitOpContext>()

let opCounter = 0

/**
 * 在一次逻辑操作的上下文里跑一段。**registerGitHandlers 里每个 handler 包一层**,于是
 * 这一层之下的每一条 git 都自动带上正确的归属 —— 不需要谁记得逐条传。
 */
export function withGitOp<T>(channel: string, projectId: string, fn: () => Promise<T>): Promise<T> {
  return opCtx.run({ channel, projectId, opId: `op${++opCounter}` }, fn)
}

// ── 仓库根在项目目录**之外**时,这条 git 在哪台机器上跑(B2,2026-11-07)──────────────────
// git-ipc 的通道从这天起 cwd 一律是**仓库根**(DECISIONS 08-12 那条定案,见 git-ipc/shared.ts 的
// withRepoDir)。子目录项目(monorepo 里把 `<repo>/pkg/web` 当项目打开)的仓库根在项目目录
// **上面**,而 {@link harnessAt} 是拿**项目目录**做前缀匹配的 —— 远程项目的仓库根
// 因此会被判成本机,在这台 mac 上 ENOENT。
//
// 所以 withRepoDir 在解出仓库根之后,把「这个仓库根归哪台机器」挂在这一次操作的上下文上:
// 落在这个根下面的路径(cwd、`.git` 里那些状态文件、钩子)一律跟着**项目**走 —— 项目是本机的
// 就是本机(null),是远程的就是那台节点。
//
// ⚠️ 为什么又是 AsyncLocalStorage 而不是给 `GitRunOpts` 加一格 harnessId:理由和文件头那条
//    一样 —— 九十多个调用点,漏一个就是静默走本机。挂在上下文上,withRepoDir 之下的每一条
//    git、每一次 git-fs 摸盘都自动拿到,不靠谁记得逐条传。
// ⚠️ 上下文**优先于**前缀匹配:两台机器上的路径可以重名(节点 A 的 `/work/mono` 是项目 B 的
//    目录,而这次操作是节点 C 上 `/work/mono/pkg/a` 那个项目的)。这一次操作属于哪个项目是
//    确定的,它的仓库根就在那个项目所在的机器上。
const repoRoute = new AsyncLocalStorage<{ root: string; harnessId: string | null }>()

/** 在「这个仓库根归 `harnessId` 那台机器(null = 本机)」的上下文里跑一段。只给 withRepoDir 用。 */
export function withRepoRoute<T>(root: string, harnessId: string | null, fn: () => Promise<T>): Promise<T> {
  return repoRoute.run({ root, harnessId }, fn)
}

/**
 * 这个路径(git 的 cwd、`.git` 里的状态文件)归哪台远程执行节点管;本机的回 null。
 *
 * 落在当前操作的仓库根下面 ⇒ 听 {@link withRepoRoute} 的;否则照旧按项目目录前缀匹配。
 */
export function gitHostFor(path: string): string | null {
  const r = repoRoute.getStore()
  if (r && (path === r.root || path.startsWith(`${r.root}/`))) return r.harnessId
  return harnessAt(path)
}

/**
 * git 的**报错文案必须钉死在英文**,这是那些「大白话」错误提示的前提。
 *
 * 渲染层的 `friendlyGitError`(editor/git.tsx)是按英文子串认失败类型的
 * (`would be overwritten` / `not fully merged` / `nothing to commit` …),而 git 的消息是
 * **跟着 locale 走的**:开发机上的 git 2.49 装了中文消息,同一个失败吐出来的是「您对下列
 * 文件的本地修改将被检出操作覆盖」—— 于是那五条大白话一条都不匹配,面板上直接甩一段生的
 * git 输出给用户,`checkout` 冲突时那颗「先放一边,再切到 X」的快捷按钮也不再出现。
 *
 * ⚠️ **这种失效是静默的**:代码没报错、测试机上又常常恰好是英文环境。2026-08-06 是靠
 * `git-ipc.test.ts` 那条断言在本机变红才发现的。
 *
 * `LANGUAGE` 要一起清掉 —— gettext 里它的优先级**高于** `LC_ALL`,只钉 `LC_ALL` 的话
 * `LANGUAGE=zh_CN` 仍然能把消息翻回中文。只影响消息文案:机器可读的输出(porcelain、
 * `%x1f` 分隔的 log 等)本来就与 locale 无关,路径的非 ASCII 由 `core.quotepath` 管。
 */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...gitOverrides(extra) }
}

/**
 * 同上,但**只有属于 git 的那几格**,不含 `process.env`。
 *
 * 为什么要把它单拆出来:远程项目那条路要把 env 送过隧道,而**整个 `process.env` 送过去是错的** ——
 * mac 的 `PATH` / `HOME` / `TMPDIR` / `SSH_AUTH_SOCK` 在 Linux VM 里全是坏值,`PATH` 那一格
 * 尤其致命(节点会找不到自己的 git)。节点侧把收到的这几格叠在**它自己的** `process.env` 上
 * (见 harness/node/rpc.ts 的 runGit)。
 */
function gitOverrides(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { LC_ALL: 'C', LANGUAGE: '', ...extra }
}

/**
 * 让 git **绝不停在交互提示上** —— 这一层唯一的真风险。
 *
 * 三件事各挡一种挂法(缺一条就会有一种情形挂住,别精简):
 *  · `GIT_TERMINAL_PROMPT=0` —— HTTPS 的用户名/密码提示直接失败而不是等输入;
 *  · `GIT_ASKPASS` / `SSH_ASKPASS` 置空 + `SSH_ASKPASS_REQUIRE=never` —— 不去弹图形密码框
 *    (弹了也没人看得见:我们是 execFile 起的,没有 tty 也没有把那个窗口带到前台);
 *  · `GIT_SSH_COMMAND` 带 `BatchMode=yes` —— ssh 的 passphrase / 首次连接的
 *    "Are you sure you want to continue connecting?" 都改成直接失败。
 *
 * ⚠️ 这里**刻意没有** `GIT_CONFIG_PARAMETERS` 那条(2026-08-12 更正:旧注释把它列成第四道闸,
 * 而代码里从来没设过 —— 一条不存在的防线比没有防线更坏,下一个人会以为它在)。真设了反而
 * 有害:关掉 credential helper 会把 osxkeychain 里**存过**的凭据一起掐掉,而那条路本来就
 * 不需要交互。HTTPS 的交互提示由上面第一条挡住,已经够了。
 *
 * ⚠️ 刻意**继承 `process.env`**:代理(`HTTPS_PROXY`)、`SSH_AUTH_SOCK`(ssh-agent 里的钥匙)、
 * `PATH` 都在里面 —— 清空环境等于把能用的凭据也一起掐掉。
 *
 * ⚠️ **导出只为了能被单测直接断言**。这几个变量是"永不挂住"的**全部**保障,而它们的失效是
 * 静默的:拿一个连不上的假地址去测,DNS 就失败了、git 压根走不到要凭据那一步 —— 那种用例
 * 摘掉 `GIT_TERMINAL_PROMPT` 照样绿(2026-08-05 变异验证实测)。所以这里必须能被**直接**看到。
 */
export function netEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ...netOverrides() }
}

/**
 * {@link netEnv} 里**只属于 git 的那几格**(见 {@link gitOverrides} 说明为什么要拆)。
 *
 * `sshBase` 默认取本机的 `GIT_SSH_COMMAND`(用户可能配了自己的 ssh 包装)。**远程那条要传
 * `'ssh'`**:mac 上那个包装脚本在 VM 里根本不存在,原样送过去 = 每一条联网 git 都失败,
 * 而失败信息会是「ssh: No such file」这种和真实原因隔了一层的东西。
 */
function netOverrides(sshBase: string = process.env['GIT_SSH_COMMAND'] ?? 'ssh'): NodeJS.ProcessEnv {
  // 语言那一格走 {@link gitOverrides}(联网失败的文案同样要被认出来:凭据、拒绝、超时)。
  return gitOverrides({
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    SSH_ASKPASS_REQUIRE: 'never',
    GIT_SSH_COMMAND: `${sshBase} -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new`
  })
}

/**
 * 让 git **绝不去起编辑器** —— {@link netEnv} 的同级兄弟,挡的是另一种挂法。
 *
 * ⚠️ **这台机器上一定会发作。** 用户是 emacs 用户,`core.editor` 是 `emacsclient` 之类;而
 * `git commit`(不带 `-m`)、`rebase --continue`、`merge`(要写合并信息时)都会去起它。我们是
 * execFile 起的子进程:没有 tty、那个窗口也不会被带到前台,于是 git **永远等下去**,直到墙钟
 * 把它掐掉 —— 留下一个做了一半的 `.git` 状态(rebase 停在半路、索引写了一半)。
 *
 * `GIT_EDITOR` **覆盖** `core.editor`,所以设它是强制的、不是可选的。六格各挡一处:
 *  · `GIT_EDITOR` —— commit / tag / merge 的信息编辑;
 *  · `GIT_SEQUENCE_EDITOR` —— `rebase -i` 的 todo 列表(和上面那条是**两个**变量,别只设一个);
 *  · `EDITOR` / `VISUAL` —— 上面两条没设时 git 会退到这里,清不干净等于没清;
 *  · `GIT_PAGER` / `PAGER` —— 分页器同样会等一个不存在的 tty(`less` 在没有 tty 时通常会
 *    直接透传,但用户可能配了别的);
 *  · `GIT_MERGE_AUTOEDIT=no` —— merge 生成的默认信息不再叫编辑器出来确认。
 *
 * ⚠️ 2026-08-12 明确过一次:**即便用户就是 emacs 用户,也不走 `emacsclient` 那条路。**
 * 需要他写文本的场景(提交说明、rebase todo、merge 信息)一律由 Selena 自己的界面承担,
 * git 那边始终收到 `-m` / `-F -` 这种非交互形式。理由不是嫌麻烦:让 git 阻塞在一个外部
 * 编辑器上,等于把"永不挂住"这条性质交给 emacs server 在不在 —— 而它不在的时候,失败的
 * 不是"打不开编辑器",是**提交本身做不了**。这是他自己选的(全部走 Selena 内置)。
 *
 * ⚠️ **导出只为了能被单测直接断言**,同 {@link netEnv} —— 这种失效在装了合适 `EDITOR` 的
 * 机器上恰好不发作,靠碰运气的端到端用例盯不住。
 */
export function noEditEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...noEditOverrides(extra) }
}

/** {@link noEditEnv} 里**只属于 git 的那几格**(见 {@link gitOverrides})。 */
function noEditOverrides(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return gitOverrides({
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    EDITOR: 'true',
    VISUAL: 'true',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_MERGE_AUTOEDIT: 'no',
    GIT_TERMINAL_PROMPT: '0',
    ...extra
  })
}

/**
 * 一条 git 要用哪套环境。`run` 只认这几个字面量,调用方不能自己拼 env。
 *
 *  · `plain`       只读、不会起编辑器的那些;
 *  · `net`         联网 —— {@link netEnv};
 *  · `no-edit`     本地写(commit / merge / rebase / cherry-pick)—— {@link noEditEnv};
 *  · `net-no-edit` 两样都要(`pull` 会 merge,那一步可能要写合并信息)。
 */
export type GitRunEnv = 'plain' | 'net' | 'no-edit' | 'net-no-edit'

/**
 * env 名 → **只属于 git 的那几格**。只有这一处做这个映射,免得某条路漏掉一道闸。
 *
 * `sshBase` 见 {@link netOverrides} —— 远程那条传 `'ssh'`。
 */
function overridesFor(kind: GitRunEnv | undefined, sshBase?: string): NodeJS.ProcessEnv {
  switch (kind) {
    case 'net':
      return netOverrides(sshBase)
    case 'no-edit':
      return noEditOverrides()
    case 'net-no-edit':
      // 两套合并:联网那几格 + 编辑器那几格。`pull` 就在这一档 —— 它既要连远端,
      // 又可能在 merge 那一步去叫编辑器。
      //
      // ⚠️ 这一档顺手补上了一个洞。旧写法是 `noEditEnv(netEnv())`,而 `netEnv()` 里**含着整个
      //    `process.env`** —— 它作为 `extra` 铺在最后,于是用户 shell 里的 `EDITOR` / `VISUAL` /
      //    `PAGER` 会把那三格 `'true'` / `'cat'` **压回去**。实际没发作是因为 `GIT_EDITOR` 优先级
      //    更高、而 shell 一般不设它;但这是运气,不是设计。拆成"只有 override"之后就不会了。
      return noEditOverrides(netOverrides(sshBase))
    default:
      return gitOverrides()
  }
}

/** env 名 → 本机跑的那份完整环境(= `process.env` 叠上 {@link overridesFor})。 */
function envFor(kind: GitRunEnv | undefined): NodeJS.ProcessEnv {
  return { ...process.env, ...overridesFor(kind) }
}

/**
 * 这条命令属于哪一类 —— **只决定墙钟上限**。
 *
 * 分档的理由是 `PRE_PUSH_TIMEOUT_MS` 那条教训的推广:一个数打天下,必然在某一类上误杀。
 *  · `read-fast`  status / diff / rev-parse —— 本地、无钩子,慢了就是真出事了;
 *  · `read-heavy` `log -S` / blame / range-diff —— 大仓上真的要几十秒,拿 10s 掐它等于这个
 *                 功能不存在。⚠️ 超时**必须说出等了多少秒**并建议缩小范围,绝不返回空列表;
 *  · `write`      commit / merge / rebase —— 墙钟里**包着本地钩子**(见 hasHook);
 *  · `net`        fetch / pull / push —— 同上,push 那段还包着 pre-push。
 */
export type GitRunClass = 'read-fast' | 'read-heavy' | 'write' | 'net'

/** 各档的默认墙钟(毫秒)。探到相关钩子时由 {@link hookedTimeout} 放宽。 */
export const RUN_TIMEOUTS: Record<GitRunClass, number> = {
  'read-fast': 10_000,
  'read-heavy': 60_000,
  write: 30_000,
  net: 25_000
}

/**
 * 装了钩子的仓库,写操作/推送用这个上限。
 *
 * 起因(2026-08-10):这个仓库自己的 pre-push 是 `npm run verify`(typecheck + lint + 3400 个
 * 单测),实测 93.8s —— 而 `git push` 是**先在本地跑完钩子、再联网**,两段共用一个墙钟。于是
 * 25s 那道闸永远先响,面板报「网络慢,或者远端没响应」,而网络根本还没被碰过。归因错得离谱:
 * 人会去查 VPN、去 ls-remote,查半天都是对的,却和真正的原因没关系。
 *
 * ⚠️ 同一条教训在 **commit** 上一字不差地成立(pre-commit / commit-msg 同样在墙钟里),
 * 而 commit 走的是 30s 那一档 —— 所以 {@link hookedTimeout} 对写操作也要探钩子。
 * 更糟的是:被信号掐在写索引中途会留下 `.git/index.lock`,之后**每一条写操作永久失败**。
 */
export const HOOKED_TIMEOUT_MS = 300_000

// 探到的结果记一小会儿:每次刷新都要问一遍,而那个刷新跟着**编辑器的 fs-watch tick** 走
// (AI 连着改文件时一秒能有好几下)—— 不记的话每一下都白起一个 git。而"钩子在不在"几乎不变。
//
// ⚠️ 代价说清楚:刚 `npm run hooks:install` 完的那 ≤5s 里,这儿还是旧答案(那一次推送会按没有
// 钩子的上限来算)。装钩子一辈子一次,这个窗口换掉每秒好几个 git 进程,值。
const HOOK_TTL = 5000
const hookMemo = new Map<string, { at: number; has: boolean }>()

/**
 * 这个仓库装了**会真的跑起来**的 `<name>` 钩子吗?
 *
 * 两处都不能省:
 *  · 目录问 `git rev-parse --git-path hooks` 而**不是**拼 `.git/hooks` —— `core.hooksPath` 改过的
 *    仓库(本仓库就是 `.githooks`)拼出来的路径是空的,于是探不到钩子、又回到短上限那道闸;
 *  · 要 `X_OK` 而不是"文件在不在" —— 没有执行位的钩子 git 直接跳过,那种仓库是快的,
 *    给它放宽上限等于白等。
 */
export async function hasHook(dir: string, name: string): Promise<boolean> {
  // ⚠️ 下面那个键分隔符必须写成 **转义**(`\u0000`),不要在源码里直接敲一个 NUL 字节。
  // 运行时一模一样,但一个字面 NUL 会让 grep / ripgrep 把整份文件判成二进制 —— 于是在这个
  // 文件里搜任何符号都是**零结果**,而且不报错,只是安静地跳过。(踩过:找 `run()` 的定义时
  // 这个文件凭空消失。)目录路径里不可能出现 NUL,所以它作为键分隔符仍然安全。
  const key = `${dir}\u0000${name}`
  const hit = hookMemo.get(key)
  const now = Date.now()
  if (hit && now - hit.at < HOOK_TTL) return hit.has
  // 探钩子这一步自己必须用最短的那一档,而且**绝不能再去探钩子**(否则无限递归)。
  // (这条 rev-parse 走 run → runOnce,远程项目上它自己就会跑到执行节点里去。)
  const r = await run(['rev-parse', '--git-path', 'hooks'], { cwd: dir, class: 'read-fast' })
  let has = false
  if (r.ok && r.stdout.trim()) {
    const hook = join(resolve(dir, r.stdout.trim()), name)
    // ⚠️ `resolve`/`join` 在 mac 上就是 posix 版,拼远端(Linux)路径是对的。
    const harnessId = gitHostFor(dir)
    if (harnessId) {
      // 远程:钩子文件在执行节点的盘上,`accessSync` 在这台 mac 上必然 ENOENT。
      // 走 `raw.stat` 读**执行位**(节点那边算的是 `mode & 0o111`)—— 判据和本机的
      // `X_OK` 保持同一个含义。读不到(隧道断/没回来)就当没有:回到基础上限,
      // 代价是钩子仓库上那一次可能被短闸掐掉,而反过来(误判成有)会让一个真卡住的
      // 写操作转满五分钟。
      const remoteFs = await loadRemoteFs()
      const st = await remoteFs(harnessId, { op: 'raw.stat', path: hook })
      has = st?.file === true && st.executable
    } else {
      try {
        accessSync(hook, constants.X_OK)
        has = true
      } catch {
        // 不在,或者没有执行位 —— 后一种 git 自己也会跳过,对耗时没影响。
      }
    }
  }
  hookMemo.set(key, { at: now, has })
  if (hookMemo.size > 128) for (const [k, v] of hookMemo) if (now - v.at >= HOOK_TTL) hookMemo.delete(k)
  return has
}

/**
 * 这一条该给多长的墙钟 —— **它会跑的那些钩子**里只要有一个真的装了,就放宽到
 * {@link HOOKED_TIMEOUT_MS}。
 *
 * ⚠️ 钩子名要**调用方显式给**,不由 class 猜:`commit` 跑 pre-commit / commit-msg,`push` 跑
 * pre-push,而 `stage` 一个都不跑 —— 按 class 一律探等于给 `git add` 也放宽到五分钟,那时候
 * 一个卡住的写操作会让面板对着转五分钟,和挂住没有区别。
 *
 * ⚠️ 同样不能反过来省:`run()` **刻意不**自己探钩子。一个"跑一条命令"的函数偷偷再起一个
 * git 子进程是意外行为,而且 hasHook 自己就走 run —— 那条路会绕回来。
 */
export async function hookedTimeout(cls: GitRunClass, dir: string, hooks: readonly string[] = []): Promise<number> {
  const base = RUN_TIMEOUTS[cls]
  if (hooks.length === 0) return base
  const found = await Promise.all(hooks.map((h) => hasHook(dir, h)))
  return found.some(Boolean) ? HOOKED_TIMEOUT_MS : base
}

export interface GitRunOpts {
  cwd: string
  class: GitRunClass
  /** 默认 `'plain'`。联网的一律 `'net'`。 */
  env?: GitRunEnv
  /** 喂给 git 的标准输入(`apply` 的补丁、`commit -F -` 的提交信息)。 */
  stdin?: string
  /**
   * 覆盖墙钟。**只在你知道自己在干什么时给** —— 正常路径应该让 {@link hookedTimeout} 按
   * class 算,那样钩子那条才不会被漏掉。
   */
  timeoutMs?: number
  /** 覆盖 {@link MAX_BUFFER}。给单测压出 `bufferOverflow` 用;正常路径不要给。 */
  maxBuffer?: number
  /**
   * 额外的环境变量,**叠在 {@link envFor} 之上**。
   *
   * ⚠️ 目前唯一的用途是 `GIT_INDEX_FILE`(magit 的 `X w`「只倒工作区」要拿一个**临时索引**
   * 去 `read-tree` + `checkout-index`,而真索引全程不能被碰)。
   * ⚠️ 别拿它去顶 `no-edit` 档里那六格(编辑器 / 分页器 / 交互提示)—— 那六格是"永不挂住"
   * 这条承诺的全部实现,顶掉任何一格都会让某条命令在子进程里等一个不存在的终端。
   * `GIT_SEQUENCE_EDITOR` 有它自己的口子({@link GitRunOpts.sequenceEditor}),别走这里。
   */
  extraEnv?: Record<string, string>
  /**
   * 这条命令的**失败本身就是一种答案**,别往 log-bus 那条桥上推。
   *
   * 这一层有一批"拿失败当判据"的探测:`rev-list @{upstream}...HEAD` 失败 = 没有上游、
   * `rev-parse --verify HEAD` 失败 = 仓库还没有提交、`ls-files --error-unmatch` 失败 = 未跟踪、
   * `cat-file -s HEAD:x` 失败 = 这个文件是新加的。它们在**正常使用中每次刷新都会失败一遍**。
   *
   * 不给这道闸的话:一个没有上游的分支,每次 fs-watch tick 都会往 log-bus 打一条 warn ——
   * 而 log-bus 是全应用唯一"重启后还查得到"的诊断流,把它填满正是这个文件头反对的事。
   *
   * ⚠️ **只影响那条桥,不影响 `$`**:process buffer 里照样逐条记着(它的语义是"真正跑过的",
   * 不是"我们认为值得给你看的")。
   */
  expectFailure?: boolean
  /**
   * 顶掉 `no-edit` 档里的 `GIT_SEQUENCE_EDITOR: 'true'` —— **全仓只有 `rebase -i` 那一条给**。
   *
   * 为什么要单开一格而不是让调用方自己拼 env:{@link envFor} 那六格是"永不挂住"的全部保障,
   * 开一个能传任意 env 的口子等于让下一条命令可以悄悄绕过它们。这一格只能改**一个**变量,
   * 而且改完之后 `GIT_EDITOR` / `EDITOR` / `PAGER` 那几道闸原样还在。
   *
   * ⚠️ 值是一段会被 **git 自己**丢进 `sh -c` 的字符串(它躲不掉,见 git-seq-editor.ts 文件头)。
   * 所以**只许给 git-seq-editor.ts 的 `seqEditorCommand()` 算出来的那个** —— 里面没有任何
   * 一段来自用户输入。
   */
  sequenceEditor?: string
  /** 子进程起来之后把「结束它」交出去(进程屏里按 `k`)。只有本机跑的有;交给执行节点的那些停不了。 */
  onStart?: (stop: () => void) => void
}

export interface GitRun {
  /** 退出码 0。**别拿它当"有没有输出"用** —— 见 `code`。 */
  ok: boolean
  /**
   * 真正的退出码;被信号杀掉或根本没起来时是 null。
   *
   * ⚠️ **必须暴露**:`git diff --no-index` 在**有差异时退出码就是 1**,而那是未跟踪文件唯一的
   * diff 来源。旧的包装只留了 `ok:!err`,于是那条路根本没法用 —— "有改动"和"命令挂了"
   * 在调用方眼里一模一样。
   */
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  /** 撞到墙钟被杀。和"仓库拒绝了你"要给不同的话(一个是网络/钩子,一个是你得改做法)。 */
  timedOut: boolean
  /**
   * 输出超过 {@link MAX_BUFFER} 被截断(Node 的 `ENOBUFS`)。
   *
   * ⚠️ **必须和普通失败分开**:在旧包装里它长得和"命令失败"一模一样,而 `fileDiff` 里
   * "失败"的旧含义是**未跟踪** —— 一个明明在 HEAD 里的大文件会被说成新文件。
   */
  bufferOverflow: boolean
  /** 墙上时间(毫秒)。process buffer 要显示它。 */
  ms: number
  /** 逐字的参数数组 —— `$` 那个 process buffer 直接显示它(纪律②:给命令原文)。 */
  argv: string[]
}

/** 单条命令的输出上限。超了给 {@link GitRun.bufferOverflow},不是"失败"。 */
export const MAX_BUFFER = 16 * 1024 * 1024

// ── index.lock 竞争 ──────────────────────────────────────────────────────────
//
// magit 的裸键让人**连按十次 `s`**;同时 fs-watch 每 300ms 触发一次刷新;同时 AI 在改文件;
// 而用户自己还可能在终端或 emacs magit 里操作同一个仓库。`git add` / `commit` 都要拿
// `.git/index.lock`,撞上就是 `fatal: Unable to create '…/index.lock': File exists`。
//
// 三道:①只读命令一律 `--no-optional-locks`(见 git-state/git-ipc 的调用点),不为刷新去抢锁;
//       ②per-repo 写锁(下面),同一个仓库的写操作排队;
//       ③还是撞上就重试(下面)—— **加锁失败意味着什么都没发生**,所以对所有命令重试都安全。

/** 重试的间隔。三次,总共不到 0.6 秒 —— 人感觉不到,而绝大多数竞争窗口比这短得多。 */
const LOCK_RETRY_MS = [50, 150, 400]

function isIndexLock(r: GitRun): boolean {
  const s = r.stderr.toLowerCase()
  return s.includes('index.lock') || s.includes('another git process')
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 每个**仓库根**一条写队列。
 *
 * ⚠️ 键取仓库根而**不是** projectId:两个项目可能指向同一个仓库(或者一个项目是另一个的
 * 子目录),只有按根键才是同一把锁。按 projectId 键的话,那两个面板会同时往一个索引里写。
 *
 * ⚠️ **只排写操作,读不进队** —— 一次 300 秒的 push(pre-push 钩子在跑)会让面板整整五分钟
 * 不刷新,而刷新是只读的、本来就不该等它。
 */
// ⚠️ 键用的是 **cwd**,这一层不去解析仓库根。git-ipc 的通道走 withRepoDir,cwd 本来就是
// 仓库根(2026-11-07 起;之前是项目目录,子目录项目和根项目于是排成两条队列 —— 这个缺口
// 随 cwd 统一一起合上了)。剩下的边界:不经 withRepoDir 的写(比如 initRepo 在项目目录上
// `git init`)仍按自己的 cwd 键。没在这一层再解析一遍是因为那要么多一次 spawn、要么再造
// 一份 repoLayout 的 memo("同一件事两处各算一遍"正是这一层反复在躲的)。真撞上时由上面
// 那三次重试兜住 —— 重试是真正的兜底,队列只是把常见情形的竞争压到零。
const writeQueues = new Map<string, Promise<unknown>>()

function enqueueWrite<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(repoRoot) ?? Promise.resolve()
  // 前一个失败不能把队列卡死,所以 catch 掉再接。
  const next = prev.then(fn, fn)
  writeQueues.set(
    repoRoot,
    next.catch(() => undefined)
  )
  // 队列空了就把键删掉(否则常驻进程里这张表只增不减)。
  void next.finally(() => {
    if (writeQueues.get(repoRoot) === undefined) writeQueues.delete(repoRoot)
  })
  return next
}

/**
 * 跑一条 git。**这个模块唯一的出口。**
 *
 * 永不 reject —— 失败、超时、连 git 都没起来,全都落在 {@link GitRun} 的字段上。理由是
 * 纪律①:一个抛出去的异常在上层很容易被 catch 成"没有数据",而"读不到"和"没有"必须分得开。
 */
export function run(argv: string[], opts: GitRunOpts): Promise<GitRun> {
  const exec = (): Promise<GitRun> => runWithLockRetry(argv, opts)
  // 写与联网进队列(`pull` 会改索引,`push` 那段里还包着可能动 git 的 pre-push 钩子);
  // 读**不进** —— 一次 300 秒的 push 不该让面板五分钟不刷新。
  if (opts.class === 'write' || opts.class === 'net') return enqueueWrite(opts.cwd, exec)
  return exec()
}

/**
 * 撞上 `index.lock` 就重试。
 *
 * **对所有命令都安全**:加锁失败的含义是「git 连锁都没拿到 ⇒ 什么都没发生」,不存在
 * "重试一个做了一半的操作"。这也是 classifyLocal 把 `index-lock` 排在最前面的理由。
 *
 * 三次都不行就原样返回 —— 让 classifyLocal 归成 `index-lock`,界面据此给出那句
 * 「另一个 git 正在写这个仓库(终端里?)」。**绝不自动删那把锁**:删掉别人正在用的锁会
 * 直接损坏索引。
 */
async function runWithLockRetry(argv: string[], opts: GitRunOpts): Promise<GitRun> {
  let r = await runOnce(argv, opts)
  for (const wait of LOCK_RETRY_MS) {
    if (r.ok || !isIndexLock(r)) return r
    await sleep(wait)
    r = await runOnce(argv, opts)
  }
  return r
}

/**
 * 一次执行的**原始结果**,还没组成 {@link GitRun}。
 *
 * 形状刻意等于 {@link NodeGitRun} + 一个 `ok` —— 两条路(本机 execFile / 远端 `git.run`)在这里
 * 汇合,后面组 GitRun、记命令日志、推 log-bus 那一段就只写一份。之前那些判据(缓冲溢出的两个
 * 错误码、三种非成功互斥、code 身兼两职)都是踩出来的,只能有一份实现。
 */
type RawRun = NodeGitRun & { ok: boolean }

function runOnce(argv: string[], opts: GitRunOpts): Promise<GitRun> {
  const started = Date.now()
  const timeout = opts.timeoutMs ?? RUN_TIMEOUTS[opts.class]
  const maxBuffer = opts.maxBuffer ?? MAX_BUFFER
  // ⚠️ 叠在 {@link overridesFor} **之上**,顺序不能反 —— `no-edit` 档里那格是 `'true'`
  //    (什么都不改就退出),被它压住的话 `rebase -i` 又变回"不停下来"。
  const extras = {
    ...(opts.sequenceEditor ? { GIT_SEQUENCE_EDITOR: opts.sequenceEditor } : {}),
    ...(opts.extraEnv ?? {})
  }
  const harnessId = gitHostFor(opts.cwd)
  const raw = harnessId
    ? execRemote(harnessId, argv, opts, { ...overridesFor(opts.env, 'ssh'), ...extras }, timeout, maxBuffer)
    : execLocal(argv, opts, { ...envFor(opts.env), ...extras }, timeout, maxBuffer)
  return raw.then((r) => finishRun(argv, opts, timeout, started, r))
}

function execLocal(
  argv: string[],
  opts: GitRunOpts,
  env: NodeJS.ProcessEnv,
  timeout: number,
  maxBuffer: number
): Promise<RawRun> {
  // 联网那档用 SIGKILL(远端卡死时 SIGTERM 可能被忽略);本地一律先 SIGTERM —— 给 git 一个
  // 清理 index.lock 的机会,被 SIGKILL 掐在写索引中途会留下那把锁,之后每条写操作永久失败。
  const killSignal = opts.env === 'net' || opts.env === 'net-no-edit' ? 'SIGKILL' : 'SIGTERM'
  return new Promise((resolve_) => {
    let stopped = false
    const child = execFile('git', [...GIT_SAFE_CONFIG, ...argv], { cwd: opts.cwd, maxBuffer, timeout, killSignal, env }, (err, stdout, stderr) => {
      const e = err as
        | (Omit<NodeJS.ErrnoException, 'code'> & { killed?: boolean; code?: number | string; signal?: string })
        | null
      // ⚠️ 缓冲溢出的错误码**跟着 Node 版本变**:老的是 `ENOBUFS`,Node 18+ 起是
      // `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`(本机 Node 23.8 实测)。两个都认 —— 只认一个的话,
      // 哪天 Electron 换 Node 大版本,这条就会静默退化成「命令失败」,而失败在 fileDiff 里的
      // 旧含义是**未跟踪**:一个明明在 HEAD 里的大文件会被说成新文件。
      const bufferOverflow = e?.code === 'ENOBUFS' || e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      resolve_({
        ok: !err,
        // execFile 的 err.code 身兼两职:进程正常退出但非 0 时是**退出码**(number),
        // 起不来或缓冲炸了时是**错误码**(string,'ENOENT' / 'ENOBUFS' / …)。分开认。
        code: typeof e?.code === 'number' ? e.code : err ? null : 0,
        signal: e?.signal ?? null,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        // 撞缓冲时 Node 也会去杀子进程,于是 `killed` 可能为真 —— 但那不是超时。三种非成功
        // 必须互斥,否则界面会对着一个"输出太多"的命令说「网络慢,或者远端没响应」。
        timedOut: !!e && e.killed === true && !bufferOverflow && !stopped,
        bufferOverflow
      })
    })
    // stdin 要**显式关掉**:不写也得 end(),否则等着读输入的 git 会一直挂着 —— 那正是这一层
    // 拼命要避免的那种失效,而且它不会报错,只会转圈。
    //
    // ⚠️ 但 end() 本身会炸:git 的绝大多数命令(`--version` / `status` / `log` …)根本不读
    // stdin,它们可能在我们写之前就退出并关掉管道 ⇒ `EPIPE`。stdin 是个 Socket,**不监听
    // 'error' 就是 Unhandled 'error' event ⇒ 整个进程当场退出** —— 在这里就是 Selena 主进程。
    // 这不是假想:同一段代码在 colima 节点里(rpc.ts)真机第一条 `git --version` 就把节点打死了。
    // mac 上一直没撞上只是竞态没赢,不是这里安全。对端不读 stdin 是完全正常的,吞掉。
    child.stdin?.on('error', () => {})
    child.stdin?.end(opts.stdin ?? '')
    // 钩子 / ssh 这些孙进程可能还攥着管道,不关掉的话要等它们也退了才算完。
    opts.onStart?.(() => { stopped = true; child.kill('SIGTERM'); child.stdout?.destroy(); child.stderr?.destroy() })
  })
}

/**
 * 同一条 git,交给**执行节点**去跑(§8.2 / H7)。节点那侧用的是逐字对齐 {@link execLocal} 的
 * 那段 execFile 判据(见 harness/node/rpc.ts 的 `runGit`)—— 两份判据一旦分叉,表现是同一个
 * 仓库在本机和远端对"这条算不算失败"给出不同答案,而且没有任何报错。
 *
 * ⚠️ 送不到 / 没回来(隧道断、节点没起来)不能装成「git 失败了」—— 那会让人去查仓库,而问题在
 *    隧道上。这里回一条 `code:null` + 明确写着「送不到执行节点」的 stderr,`ok:false`。
 */
async function execRemote(
  harnessId: string,
  argv: string[],
  opts: GitRunOpts,
  env: NodeJS.ProcessEnv,
  timeout: number,
  maxBuffer: number
): Promise<RawRun> {
  const remoteFs = await loadRemoteFs()
  const r = await remoteFs(harnessId, {
    op: 'git.run',
    cwd: opts.cwd,
    argv,
    ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
    // 只送**字符串**那些格:`NodeJS.ProcessEnv` 的值可以是 undefined,而那要过一次 JSON。
    env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string')),
    timeoutMs: timeout,
    maxBuffer
  })
  if (!r) {
    return {
      ok: false,
      code: null,
      signal: null,
      stdout: '',
      stderr: `这条 git 没能送到执行节点(${harnessId})—— 隧道或节点的问题,不是仓库的问题。`,
      timedOut: false,
      bufferOverflow: false
    }
  }
  // `ok` 由这边合成(节点刻意不报它,见 main/harness-fs.ts)。这个判据和本机那条的
  // `!err` **等价**:execFile 只在"退出码非 0 / 起不来 / 被信号杀掉 / 缓冲炸了"时给 err,
  // 而那四种在这里分别对应 code≠0 / code===null / signal≠null / bufferOverflow。
  return { ...r, ok: r.code === 0 && r.signal === null && !r.timedOut && !r.bufferOverflow }
}

/** 组 {@link GitRun} + 记命令日志 + 推 log-bus。本机和远端**共用这一份**。 */
/**
 * Selena 自己动过某个仓库的 remote(加 / 改 / 删、init、clone)。挂在这儿而不是各条 IPC 上:magit 和经典面板
 * 有好几个入口能改它。不看成没成 —— `remote add -f` 取回失败时远端已经加上了。
 */
const remoteWatchers = new Set<() => void>()
export function onRemotesTouched(fn: () => void): () => void {
  remoteWatchers.add(fn)
  return () => remoteWatchers.delete(fn)
}

function finishRun(argv: string[], opts: GitRunOpts, timeout: number, started: number, raw: RawRun): GitRun {
  const result: GitRun = { ...raw, ms: Date.now() - started, argv }
  // ── 命令日志(magit 的 `$`)────────────────────────────────────────────
  // 记在**这里**、而不是各个调用点:这是唯一跑 git 的地方,所以这一条挂上去就不存在
  // "某条命令忘了记"。内部命令(探钩子之类)照记不误 —— 它们确实跑了一个 git,
  // 而 `$` 的语义是"真正跑过的",不是"我们认为值得给你看的"。
  //
  // 远程跑的那些也照记 —— `cwd` 是执行节点里的路径,那本身就是"它在哪跑的"的答案。
  const c = opCtx.getStore()
  noteGitProc({
    channel: c?.channel ?? 'internal',
    opId: c?.opId ?? 'internal',
    projectId: c?.projectId ?? '',
    cwd: opts.cwd,
    argv,
    envKind: opts.env ?? 'plain',
    timeoutMs: timeout,
    ms: result.ms,
    code: result.code,
    signal: result.signal,
    timedOut: result.timedOut,
    bufferOverflow: result.bufferOverflow,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(opts.stdin === undefined ? {} : { stdin: opts.stdin })
  })
  if (remoteWatchers.size && (opts.class === 'write' || opts.class === 'net') && touchesRemotes(argv)) for (const fn of remoteWatchers) fn()
  // 通往 log-bus 的那条桥:**只有值得留痕的**才走(失败 / 联网 / 写)。海量成功的读
  // 操作留在内存环里就够 —— 全推过去会把 log-bus 那 3000 条环一分钟冲干净、把盘上
  // 那 4 MB 几分钟滚完,而那是全应用诊断唯一"重启后还查得到"的地方。
  const worthKeeping = opts.expectFailure ? false : !result.ok || opts.class === 'net' || opts.class === 'write'
  if (worthKeeping) {
    const why = result.timedOut ? 'timeout' : result.bufferOverflow ? 'overflow' : `exit=${result.code}`
    const tail = result.stderr.trim().split('\n')[0]?.slice(0, 200) ?? ''
    const line = `[git] ${c?.channel ?? 'internal'} ${argv.slice(0, 3).join(' ')} ${why} ${result.ms}ms${tail ? ` — ${tail}` : ''}`
    if (result.ok) console.log(line)
    else console.warn(line)
  }
  return result
}
