// ─────────────────────────────────────────────────────────────────────────────
// colima 节点的「坐标与命令」:VM 布局常量 + harness 记录 → ssh 坐标 + 各条 ssh argv / 远端 shell。
// ─────────────────────────────────────────────────────────────────────────────
//
// 2026-10-31(A3)从 colima-node.ts 原样搬出来。这里的东西**不 spawn、不碰盘、不碰 electron**,
// 只把「哪台 VM」「怎么连」「到那头跑什么」算成字符串 —— spawn 它们、管隧道生命周期的那一半
// (nodes/starting/downUntil 三张表、startNode、runSsh、scp)留在 colima-node.ts。
//
// 调用方**照旧从 `./colima-node` import**(那边原样转出口):registry.test.ts 用
// `vi.mock('./colima-node', …)` 整模块替身,改指这里会让替身漏掉一半。
//
// 常量里只有 colima-node / colima-diagnose 真要用的那几个加了 `export`,其余照旧文件内私有。

import { homedir } from 'node:os'
import { join } from 'node:path'
import { HarnessConnectError } from './driver'
import { HARNESS_VM_PORT, vmKeyOf, type Harness } from '../../shared/harness'

// ── 常量(换 VM 布局改这里;「哪台 VM」不在这儿,在 harness.transport 里)──────────────

/** VM 内执行节点的家目录(相对远端 $HOME;scp/远端命令都从 $HOME 起算)。 */
export const VM_DIR = 'selena-node'
/** VM 内 bundle 文件名(build-harness-node.mjs 的产物名)。 */
export const BUNDLE = 'selena-harness-node.cjs'
/**
 * VM 内节点监听端口(隧道另一头)。**这一头可以对所有 VM 相同** —— 每台 colima 的回环互不相干;
 * 会撞车的是隧道 mac 那一头(`transport.localPort`,两台 VM 撞了由 harness-store 的 `portTakenBy`
 * 拦在建/改节点的时候)。
 *
 * 值本身在 shared —— 端口校验(「localPort 不许等于它」)发生在 store 层,而那一层不该 import 本文件。
 */
export const VM_PORT = HARNESS_VM_PORT
/** 沙箱根(VM 内绝对路径,会话 cwd 必须落其内)。用 $HOME 让远端 shell 展开成 /home/<user>/…。 */
const VM_CWD_ROOT = '"$HOME"/selena-node/work'
/**
 * VM 内 node 的安装目录(P0b 装的)。VM 的 `.profile`/`.bashrc` 里原话就是 `export PATH=$HOME/node/bin:$PATH`
 * —— 但**非交互 ssh 不 source 这些 rc**(`colima ssh` 会,裸 `ssh host 'cmd'` 不会),裸 `node` 会 not found。
 * 故远端命令里显式补这段 PATH:不是猜的魔法路径,而是照抄 VM 自己的 rc,确定性、无 login-shell 副作用。
 */
const VM_NODE_BIN = '"$HOME"/node/bin'
/**
 * VM 内 `claude auth login` 落的凭据(B4 向导第 ④ 步的成果,mode 600)。**这是主推的那条** ——
 * 它会自动续期,而 `setup-token` 那把长期令牌过期时的症状和「没登录」长得一模一样。
 *
 * ★★ 它在的时候,启动命令**一个字节的 env 都不注入**(见 buildRemoteNodeCommand)。理由:env 和
 *    这个文件谁优先,我们**没有实测依据**。硬注入一把老的 `sk-ant-oat01`,万一它压过了刚登好的
 *    credentials.json,症状是「向导四步全绿、`claude auth status` 说 loggedIn,一说话就
 *    `Not logged in`」—— 两个诊断都对着,没人会想到去怀疑 env。不赌,就没有这个失败模式。
 */
export const VM_CREDENTIALS_JSON = '"$HOME"/.claude/.credentials.json'
/**
 * VM 内 `claude setup-token` 那条老路的成果(mode 600)。留着是因为**现在那台上就只有它**
 * (实测 108 字节,`sk-ant-oat01` 打头,带 env 能真答出话)—— 向导之前建的引擎不该因为换了路就断。
 */
export const VM_OAUTH_TOKEN = '"$HOME"/.claude/.oauth-token'
/**
 * 认得出「这是一份真凭据」的最小字节数。真实那份 oat 是 108 字节;取 20 是**刻意保守** ——
 * 目的只是抓住「文件在但内容是空行/占位符」这一类,而不是去校验格式(格式会变,我们不赌)。
 */
export const MIN_OAUTH_TOKEN_BYTES = 20

// ── 「哪台 VM」:harness 记录 → ssh 坐标(纯函数)──────────────────────────────────

/**
 * 一台 colima 节点的全部坐标。所有 spawn/scp/http 都只认这个,不再读模块级常量 ——
 * 它就是 B2 的全部内容:把「那台 colima」换成「这台 colima」。
 */
export interface ColimaTarget {
  /** 触发这次操作的那条引擎记录的 id。**别拿它分桶** —— 一台 VM 上可以有几条记录,分桶用 `vmKey`。 */
  id: string
  /** 哪台机器(`vmKeyOf`)。令牌、节点进程、冷却都按它分桶:一台 VM 一条隧道、一个节点进程。 */
  vmKey: string
  /** lima 那份 per-instance 的 ssh 配置文件(`-F` 传它)。 */
  sshConfig: string
  /** 该文件里声明的主机别名。 */
  host: string
  /** 隧道 mac 这一头(上层 ws/health/rpc 全连它)。 */
  localPort: number
  /**
   * 要不要给 ssh 加 `-A`(把宿主的 ssh-agent 转发进 VM)—— `harness.git.mode === 'agent'` 才为 true。
   *
   * 为什么进 target 而不是每个调用点自己判:`-A` 要**同时**出现在一次性命令(部署、探测、将来的 tar)
   * 和长驻隧道(节点里的 git 靠的就是这条)两处 argv 上。分开判的下场是两处不一致 —— 症状是
   * 「我在设置页勾了 agent 转发,VM 里 `ssh-add -l` 也列得出 key,可 agent 自己 push 就是认证失败」,
   * 因为节点跑在**没加** `-A` 的那条隧道里。
   *
   * ⚠️ 默认 false。「默认把你的 agent 转发给所有引擎」不是一个可以替人做的决定:VM 里任何能读那个
   * socket 的进程都能拿你的 key 代签(§3.3.1 坑③)。
   */
  forwardAgent: boolean
  /**
   * 要写进那头 `~/.ssh/config` 的行(§3.3.1 坑②:`~/.ssh/config` 的 per-host 配置**不跟着 agent
   * 转发走**)。典型就一行 `PubkeyAcceptedAlgorithms +ssh-rsa` —— 宿主上这行存在,说明用户遇到过
   * 只认 SHA-1 的服务端;VM 里没有它。
   *
   * ⛔ 里面**不该有 `IdentityFile`**:私钥不在那台机器上,写了只会让报错更难看(ssh 去 stat 一个
   *    不存在的文件然后静默回落,而人以为自己配上了)。这条由 UI 那一格拦,这里**不过滤** ——
   *    真有人手工塞进来,让它照写、报错照报,比悄悄吞掉一行更好排查。
   */
  sshConfigLines: string[]
}

/**
 * colima profile → lima 实例名。**实证**(colima 0.10.3 / lima 2.2.0,没起第二台 VM):
 *
 * ```
 * $ colima ssh-config -p selena-b
 * fatal error retrieving Lima SSH config file for profile 'colima [profile=selena-b]':
 *   open /Users/someone/.colima/_lima/colima-selena-b/ssh.config: no such file or directory
 * ```
 *
 * 即默认那台的实例名就叫 `colima`(没有 `-default` 后缀,历史包袱),其余是 `colima-<profile>`。
 * 目录名一旦错,症状是 `ssh -F` 拿不到配置 ⇒ 「起不来」,不会连错机器 —— 这一点上它是安全的。
 */
export function limaInstance(profile: string): string {
  return profile === 'default' ? 'colima' : `colima-${profile}`
}

/**
 * 那台 VM 的 ssh 配置路径。用的是 **lima** 写的 per-instance 那份,不是 colima 写的
 * `~/.colima/ssh_config`:后者全局只一份、Host 一律叫 `colima`(多 profile 时分不出谁是谁),
 * 而且文件头自己写着「重启即丢」。lima 那份每实例一个目录,Host 别名是 `lima-<实例名>`。
 */
export function colimaSshConfig(profile: string): string {
  return join(homedir(), '.colima/_lima', limaInstance(profile), 'ssh.config')
}

/** 那台 VM 在 ssh 配置里的主机别名(lima 的固定格式 `lima-<实例名>`)。 */
export function colimaSshHost(profile: string): string {
  return `lima-${limaInstance(profile)}`
}

/**
 * 一条 harness 记录 → 它的 ssh 坐标。形状不对就**抛**,不猜。
 *
 * `transport.kind === 'ssh'` 现在也抛:ssh 的机械部分确实一模一样(`-F`/host/`-L` 都是同一套),
 * 但这个文件对那台机器有一整套「是我们装的」假设 —— `$HOME/node/bin` 有 node、
 * `~/.claude/.oauth-token` 在、`~/selena-node/` 是我们的目录。裸接一台别人的 ssh 主机,
 * 会连得上、然后在 `exec node` 那一步炸一句看不懂的 not found。等 B4 的向导能装这些了再开。
 */
export function resolveColimaTarget(harness: Harness): ColimaTarget {
  const t = harness.transport
  if (!t) throw new HarnessConnectError(`节点「${harness.name}」没有配连接方式(transport),连不上。`)
  if (t.kind !== 'colima') {
    throw new HarnessConnectError(
      `节点「${harness.name}」用的是 ${t.kind} 承载,现在只接了 colima —— ` +
        'ssh 承载的机械部分一样,缺的是「谁在那台机器上装 node 和 Claude 凭证」(等 colima 向导那一批)。'
    )
  }
  return {
    id: harness.id,
    vmKey: vmKeyOf(harness)!,
    sshConfig: colimaSshConfig(t.profile),
    host: colimaSshHost(t.profile),
    localPort: t.localPort,
    // `'token'` 和 `'none'` 都不转发:token 模式走的是 env + 一次性 credential.helper(§3.3),
    // 它不需要 agent,多转一个 socket 进去是白送出去的代签能力。
    forwardAgent: harness.git?.mode === 'agent',
    sshConfigLines: harness.git?.sshConfigLines ?? []
  }
}

// ── 纯函数(可单测,不 spawn / 不碰 electron 运行时)────────────────────────────────

/**
 * 一次性 ssh 命令的基础 argv(专用连接,不复用 colima 自己的 ControlMaster 套接字)。
 *  · `-o ControlMaster=no -o ControlPath=none`:强制独立连接 —— 否则会挂上 colima 的共享 master,
 *    杀我们的子进程可能拆不干净、还可能干扰 colima 自身的 ssh 复用。
 *  · `-o BatchMode=yes`:永不弹密码/确认提示而挂死(colima 用密钥认证,本就不需要)。
 *  · `-A`(可选,`forwardAgent`):转发宿主的 ssh-agent。一次性命令也要它 —— 部署那一步会在 VM 里
 *    写 `~/.ssh/config`,而将来 §5.2 的 `tar -c | ssh | tar -x` 之后紧跟的常常就是一次 `git status`。
 */
export function baseSshArgs(sshConfig: string, host: string, opts?: { forwardAgent?: boolean }): string[] {
  const base = ['-F', sshConfig, '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']
  if (opts?.forwardAgent) base.push('-A')
  return [...base, host]
}

/**
 * 长驻隧道子进程的完整 argv:基础参数 + 强制 PTY + 保活/转发失败即退 + `-L` 端口转发 + 远端前台命令。
 *  · `-tt`:强制分配 PTY(即便本地 stdin 非 tty)。**这是 SIGHUP 干净拆除的前提** —— 没它远端 node
 *    无控制终端、断开时收不到 HUP,会被 init 收养成孤儿(实测,见文件头注释)。
 *  · `-o ExitOnForwardFailure=yes`:本地口占用 / 转发建不起来时,ssh 立刻退(而不是连上却没隧道)。
 *  · `-o ServerAliveInterval/CountMax`:VM 侧异常静默时,~45s 内探测到并断开 → 触发上层重连。
 *  · `-A`(可选,`forwardAgent`):**节点里的 git 靠的就是这一条** —— 它是节点进程的父连接,
 *    `SSH_AUTH_SOCK` 由 sshd 为这条会话建、被 `exec node` 继承。生命周期天然对齐:会话断 ⇒ socket
 *    被清 ⇒ 节点同时收 SIGHUP 退出,不会出现「节点还活着但 socket 已失效」(§3.3.1)。
 */
export function buildTunnelSshArgs(opts: {
  sshConfig: string
  host: string
  localPort: number
  vmPort?: number
  remoteCommand: string
  forwardAgent?: boolean
}): string[] {
  const { sshConfig, host, localPort, vmPort = VM_PORT, remoteCommand, forwardAgent = false } = opts
  return [
    '-F',
    sshConfig,
    '-tt',
    '-o',
    'BatchMode=yes',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    ...(forwardAgent ? ['-A'] : []),
    '-L',
    `${localPort}:127.0.0.1:${vmPort}`,
    host,
    remoteCommand
  ]
}

// ── 端口自愈:认出并踢掉「上一个 Selena 实例留下的孤儿隧道」──────────────────────
//
// 为什么需要这一节(而不是靠退出时清理):退出路径**已经是对的**
// (`before-quit` → `shutdownRemoteHarnesses()` → `stopAllColimaNodes()`),但它只在
// 主进程**走完退出流程**时才跑。主进程被 SIGKILL、崩溃、或开发时 `kill -9` 掉,这条 ssh
// 就被 launchd 收养成孤儿(PPID=1)—— 而 macOS **没有**内核级的「父死子死」
// (Linux 的 `prctl(PDEATHSIG)` 在这儿没有对应物,`detached:false` 也只管进程组不管存活)。
//
// 于是孤儿隧道会一直占着本地口,下一次启动:新 ssh 因 `ExitOnForwardFailure=yes` 静默自杀,
// 而 health 打的正是旧那条隧道 ⇒ 「instanceId 对不上」。**唯一能覆盖崩溃这条路的修法是启动时自愈。**
//
// ⚠️ 自愈的全部风险在「杀错人」上,所以判据要严到不可能误伤 —— 见 isStaleTunnelCommand。

/**
 * 这条 ssh 是不是**我们自己**起的那种隧道。三条判据**同时**成立才算,一条都不能少:
 *
 *  1. 可执行文件叫 `ssh`(允许带路径,不允许 `sshd`/`ssh-agent` 这类前缀相同的);
 *  2. argv 里有一模一样的 `-L <本地口>:127.0.0.1:<VM 口>`;
 *  3. argv 里有 bundle 名 —— 远端命令是 `exec node selena-harness-node.cjs`,只有本程序会拼出它。
 *
 * 第 3 条是关键的那条。只靠端口匹配的话,任何一条**用户自己**开的 `ssh -L 8888:…`(转发别的
 * 服务、临时调试)都会被当成孤儿杀掉 —— 那是一次静默的、用户完全无从解释的连接中断。
 *
 * 反过来,漏判(该杀没杀)的代价只是回到今天的行为:报「端口上是另一个节点」让人手工处理。
 * **这个不对称决定了判据宁严勿宽。**
 */
export function isStaleTunnelCommand(command: string, localPort: number, vmPort = VM_PORT): boolean {
  const argv = command.trim()
  // `\s` 而不是 `$`:后面必然还跟着参数(至少有 `-F`),而 `ssh` 结尾要排掉 `ssh-agent`/`sshd`。
  if (!/(^|\/)ssh\s/.test(argv)) return false
  if (!argv.includes(`-L ${localPort}:127.0.0.1:${vmPort}`)) return false
  return argv.includes(BUNDLE)
}

/**
 * `lsof -t` 的输出(一行一个 pid)→ 去重的 pid 数组。
 *
 * `> 1` 不是防御性冗余:`lsof` 出错时可能吐出空行或非数字,`Number('')` 是 **0**,
 * 而 `process.kill(0, …)` 在 POSIX 里是「杀整个进程组」—— 那会连 Selena 自己一起带走。
 * pid 1 同理(launchd)。这两个值必须在成为 kill 参数之前就被挡掉。
 */
export function parseLsofPids(stdout: string): number[] {
  const out: number[] = []
  for (const line of stdout.split('\n')) {
    const n = Number(line.trim())
    if (Number.isInteger(n) && n > 1 && !out.includes(n)) out.push(n)
  }
  return out
}

/**
 * VM 内前台启动节点的 shell 命令(作为 ssh 的远端命令整体传入)。
 *  · 令牌读 `.token` 文件(部署时写好,mode 600),**不进 argv**。
 *  · Claude 凭据:`.credentials.json` 在就什么都不做(CLI 自己读文件);只有它不在、而老的
 *    `.oauth-token` 在时,才注入 `CLAUDE_CODE_OAUTH_TOKEN` —— 理由见 VM_CREDENTIALS_JSON 上面那段。
 *  · 节点只绑 `127.0.0.1`:靠隧道对 mac 可达即可,不在 VM 上多开一个监听面。
 *  · `exec node …`:让 node 顶替 shell 成为远端命令进程本身 —— ssh 断开时 SIGHUP 直达 node。
 *
 * ⚠️ 为什么改用 `export` 一行行摆、而不是原来那串「赋值前缀 + exec」:条件注入没法写成前缀。
 *    `${OAT:+CLAUDE_CODE_OAUTH_TOKEN="$OAT"} exec node …` 是**错的** —— shell 在展开**之前**就已经
 *    解析完赋值前缀了,展开结果不会被重新当成赋值,于是它会去找一个名叫 `CLAUDE_CODE_OAUTH_TOKEN=…`
 *    的命令。`export` + `if` 是唯一不靠 shell 冷知识的写法。
 */
export function buildRemoteNodeCommand(opts?: {
  vmDir?: string
  bundle?: string
  vmPort?: number
  cwdRoot?: string
  /** 这次启动的身份牌,`/health` 会原样回出来供比对(见 NodeConfig.instanceId)。 */
  instanceId?: string
}): string {
  const { vmDir = VM_DIR, bundle = BUNDLE, vmPort = VM_PORT, cwdRoot = VM_CWD_ROOT, instanceId = '' } = opts ?? {}
  return [
    // `|| exit 1`:目录不在就别往下走 —— 否则会在 $HOME 里 exec 一个找不到的 bundle,
    // 报错变成一句 "Cannot find module",而真正的毛病是「这台还没部署过」。
    `cd "$HOME"/${vmDir} || exit 1`,
    `export PATH=${VM_NODE_BIN}:"$PATH"`, // 非交互 ssh 不 source rc,补上 node 目录才找得到裸 `node`
    `export SELENA_NODE_TOKEN="$(cat .token)"`,
    `if [ ! -s ${VM_CREDENTIALS_JSON} ] && [ -s ${VM_OAUTH_TOKEN} ]; then export CLAUDE_CODE_OAUTH_TOKEN="$(cat ${VM_OAUTH_TOKEN})"; fi`,
    `export SELENA_NODE_HOST=127.0.0.1`,
    `export SELENA_NODE_PORT=${vmPort}`,
    `export SELENA_NODE_CWD_ROOT=${cwdRoot}`,
    // 清洗后才拼进远端 shell:这串东西会**整体**交给 ssh 当命令跑,留一个引号或 `;` 就是一次
    // 远程命令注入。真实来源是 randomUUID(只有 hex 和 `-`),清洗是给"以后有人改了来源"留的闸。
    `export SELENA_NODE_INSTANCE_ID=${instanceId.replace(/[^A-Za-z0-9-]/g, '')}`,
    `exec node ${bundle}`
  ].join('; ')
}

// ── VM 内的 ssh 客户端配置(给 VM 里的 git 用) ──────────────────────────────────
//
// 场景:VM 里 `git clone git@git.internal:…` 走的是**VM 自己的** ssh 客户端,它既不知道
// 中转机、也不知道要用哪个 Host 别名。引擎配置里的 `git.sshConfigLines` 就是补这几行。

/** VM 内那份片段的路径(会被 `~/.ssh/config` 的 `Include` 拉进来)。 */
const VM_SSH_INCLUDE = '~/.ssh/selena.conf'

/**
 * 把片段写进 VM 的 `~/.ssh/selena.conf`,并保证 `~/.ssh/config` 顶部有一行 `Include`。
 * 内容走 **stdin**(不进 argv,免去一层引号地狱,也不落进 ps)。
 *
 * 两个细节是有意的:
 *  · `Include` 那行放在**最前面**(`cat - "$f"`):ssh_config 是 first-obtained-value-wins,
 *    追加到末尾的话,用户已有的 `Host *` 里同名选项会**赢**,我们的行静默失效。
 *  · `grep -qxF` 判一次再插:这个命令每次起节点都会跑(见 ensureDeployed),不判就会插一摞。
 */
export function buildSshConfigDeployCommand(include = VM_SSH_INCLUDE): string {
  const cfg = '"$HOME"/.ssh/config'
  return (
    `mkdir -p "$HOME"/.ssh && chmod 700 "$HOME"/.ssh && ` +
    `umask 077 && cat > "$HOME"/.ssh/selena.conf && ` +
    `f=${cfg} && touch "$f" && chmod 600 "$f" && ` +
    `{ grep -qxF 'Include ${include}' "$f" || ` +
    `{ printf '%s\\n' 'Include ${include}' | cat - "$f" > "$f".selena-tmp && mv "$f".selena-tmp "$f"; }; }`
  )
}

/**
 * 片段的文件内容。**整份覆盖**,空数组也照写(只剩表头)——
 * 否则"把某一行取消掉"永远不生效,而且是**静默**不生效:VM 里还留着上一次写的东西,
 * 用户在设置页看到的和 VM 里实际生效的不是一回事。代价是每次起节点多一趟 ~0.3s 的 ssh。
 */
export function sshConfigFileContent(lines: readonly string[]): string {
  const head = `# 由 Selena 写入(节点的 sshConfigLines);整份文件会被覆盖,别在这里手工加东西。\n`
  if (lines.length === 0) return head
  return `${head}Host *\n${lines.map((l) => `  ${l}`).join('\n')}\n`
}
