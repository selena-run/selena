// ─────────────────────────────────────────────────────────────────────────────
// colima-node —— colima 执行节点的「承载管理器」:一条长驻 SSH 子进程 = 隧道 + 前台 node。
// MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// remote-connection.ts 只认 `connect(): Promise<{url, token}>` 吐出的地址,不关心底下怎么承载。
// 这个文件就是 colima 那条承载:把「起隧道 + 拉起 VM 内节点 + 等它 health」收进一个 `ensureColimaNode()`。
//
// ── 为什么是「一条 ssh 子进程同时干两件事」(v1 常态,可平滑升级)────────────────────────
//   `ssh -F <config> -L <本地口>:127.0.0.1:<VM口> lima-colima 'exec node selena-harness-node.cjs'`
//   · `-L` 起隧道:mac 的 127.0.0.1:<本地口> ⇢ VM 的 127.0.0.1:<VM口>(节点只绑 VM 回环,不外露)。
//   · 远端命令**前台**跑 node:这条 ssh 会话活多久,隧道就在多久、node 也在多久。三者同生共死。
//   · 杀掉这个子进程 ⇒ ssh 断开 ⇒ 内核给远端 node 的前台进程组发 SIGHUP ⇒ 无 nohup 的 node 应声退出。
//     VM 里不留孤儿、隧道自动拆除 —— 干净收尾不靠额外的远端清理脚本。这是选它当 v1 的关键性质。
//   · **这条拆除依赖 `-tt` 强制分配 PTY**(见 buildTunnelSshArgs)。实测:没有 PTY 时远端 node 无控制
//     终端(`TT=?`),连接断开时内核无从发 SIGHUP、node 也不读 stdin/不写 stdout 察觉不到管道关,于是
//     被 init 收养成孤儿。给了 PTY,node 的控制终端就是 pty(`TT=pts/N`),断开即 HUP → 干净退出。
//
// ── 应用层永远 HTTP/WS,承载可换 ────────────────────────────────────────────────────
//   上层(remote-connection / remote-client)只见 `ws://127.0.0.1:<本地口>/ws`。今天底下是 SSH 隧道;
//   将来 colima 若给 VM 配上宿主可达地址(`--network-address`),把本文件换成「直连那个地址」即可,
//   `connect()` 的返回形状不变、dispatch 一行不改(设计文档 H4g)。
//
// ── 动态端口不用自己解析 ────────────────────────────────────────────────────────────
//   colima 重启会重写 `~/.colima/_lima/colima/ssh.config` 里的 Port。我们只传 `-F <该文件> lima-colima`,
//   端口/用户/私钥全由 ssh 从**当次**配置里读 —— 只要文件路径稳定,就永远连的是当前那台 VM。
//
// ── 一台 VM 一条隧道 ──────────────────────────────────────────────────────────────
//   一条引擎记录 = 一个引擎 + 一个位置,所以同一台 VM 上可以有好几条记录(Claude 一条、Codex 一条)。
//   它们共用**一条 ssh 子进程、一个节点进程**:状态按 `vmKeyOf(harness)` 分桶,不按记录 id
//   (见 `nodes` / `starting` / `downUntil`)。各记录自己的那条 ws 在 registry 里,按记录 id 记。
//
// ── 令牌:安全 & 同源 ───────────────────────────────────────────────────────────────
//   令牌来自控制面 safeStorage(harness-secrets.ts),mac 侧做 Bearer、VM 侧做 SELENA_NODE_TOKEN,
//   同一份 ⇒ 天然匹配。经 ssh 写进 VM 的 `.token`(umask 077,mode 600),**不进 argv**(免得 `ps`
//   看得到)。safeStorage 不可用 → ensureColimaNode 直接抛 → 上层 fail-closed,绝不明文降级。

import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { getHarnessToken } from './harness-secrets'
import { HarnessConnectError } from './driver'
// 只用它的两个纯查/纯写接口(读端口表、回写实际端口)。不成环:harness-store 只依赖 electron + store-file。
import { listHarnessRecords, setHarnessLocalPort } from '../harness-store'
import {
  buildRemoteCreateCommand,
  buildRemoteExtractCommand,
  buildRemoteStatCommand,
  buildTarCreateArgs,
  buildTarExtractArgs,
  parseTreeStat,
  shQuote,
  spawnPipe,
  statLocalTree,
  type TreeMoveReport,
  type TreeStat
} from '../tree-migrate'
import {
  DEFAULT_HARNESS_LOCAL_PORT,
  HARNESS_VM_PORT,
  vmKeyOf,
  type Harness,
  type HarnessDirListing,
  type HarnessRuntime
} from '../../shared/harness'
import { engineLabel } from '../../shared/engines'
import type { NodeRpcRequest, NodeRpcResponse } from '../harness-fs'
import { EngineRefusedError, type RemoteBackend } from './remote-backend'
import {
  BUNDLE,
  VM_DIR,
  VM_PORT,
  baseSshArgs,
  buildRemoteNodeCommand,
  buildSshConfigDeployCommand,
  buildTunnelSshArgs,
  isStaleTunnelCommand,
  parseLsofPids,
  resolveColimaTarget,
  sshConfigFileContent,
  type ColimaTarget
} from './colima-ssh'
import {
  buildCredentialProbeCommand,
  classifySshFailure,
  describeCredentialProbe,
  describeNodeOutput,
  describeReclaim,
  describeVmDown,
  firstSshLine,
  type PortReclaim
} from './colima-diagnose'

// ── 搬走了的纯函数,原样转出口 ──────────────────────────────────────────────────
//
// 2026-10-31(A3):常量 / ssh 坐标 / argv / 远端命令 → colima-ssh.ts;凭证自检 / 连不上的分类 /
// 端口自愈的说法 → colima-diagnose.ts。一行没改,只是搬家。调用方**照旧从这里 import**:
// registry.test.ts 的 `vi.mock('./colima-node', …)` 是整模块替身,改指新文件会让替身漏掉一半。
export {
  baseSshArgs,
  buildRemoteNodeCommand,
  buildSshConfigDeployCommand,
  buildTunnelSshArgs,
  colimaSshConfig,
  colimaSshHost,
  isStaleTunnelCommand,
  limaInstance,
  parseLsofPids,
  resolveColimaTarget,
  sshConfigFileContent,
  type ColimaTarget
} from './colima-ssh'
export {
  buildCredentialProbeCommand,
  classifySshFailure,
  describeCredentialProbe,
  describeReclaim,
  describeVmDown,
  firstSshLine,
  parseCredentialProbe,
  type CredentialProbe,
  type PortReclaim,
  type SshUnreachable
} from './colima-diagnose'

/** 本地 bundle 的 sha256(hex)。用于和 VM 侧比对,决定是否需要重推(幂等部署)。 */
export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 起节点失败时,把「连不上那台机器」这一类换成一句点名到台的人话;**其余原样放过**。
 *
 * 放在 `ensureColimaNode` 的出口上(而不是每个 `runSsh` 调用点):那儿是所有失败的必经之路,
 * 而且手上有 `harness`(名字 + profile 都在它身上,`ColimaTarget` 只有坐标)。冷却表(`downUntil`)和
 * 在途那次启动里放的都是**没改写过的**错:同一台 VM 上几条记录名字不同,谁来问就点谁的名。
 */
function vmDownError(harness: Harness, err: Error): Error {
  const kind = classifySshFailure(err.message)
  if (!kind) return err
  const profile = harness.transport?.kind === 'colima' ? harness.transport.profile : 'default'
  const detail = firstSshLine(err.message)
  return new HarnessConnectError(describeVmDown({ name: harness.name, profile, kind, detail }), err.message)
}

/**
 * 轮询 `<healthUrl>` 直到 200 或次数耗尽。fetch/sleep 可注入(单测用)。
 * 默认 ~12s(24×0.5s),和 VM 侧 run-e2e.sh 的等待窗口一致。
 */
export async function pollHealth(opts: {
  healthUrl: string
  attempts?: number
  intervalMs?: number
  /**
   * 期望的身份牌。给了就**必须对上**才算就绪 —— 端口上应答的若是别人(上一轮的孤儿、
   * 手工起的、压根不是 harness 的东西),继续等,等到超时也不认。不给 = 不校验(旧调用点)。
   */
  expectInstanceId?: string
  fetchImpl?: (url: string, init?: { signal?: AbortSignal }) => Promise<HealthResponse>
  sleep?: (ms: number) => Promise<void>
  /** 这次启动被作废了就别再等下去。 */
  signal?: AbortSignal
}): Promise<{ ok: boolean; cwdRoot: string | null; imposter: string | null; runtimes: string[] }> {
  const {
    healthUrl,
    attempts = 24,
    intervalMs = 500,
    expectInstanceId,
    fetchImpl = (url, init) => fetch(url, init) as unknown as Promise<HealthResponse>,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    signal
  } = opts
  // 最后一次看到的"不是我要的那个"是什么样 —— 失败时要把它说出口,否则人只看到「没就绪」,
  // 会去查隧道/防火墙,而真正的原因是端口上蹲着另一个进程。
  let imposter: string | null = null
  for (let i = 0; i < attempts && !signal?.aborted; i++) {
    try {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 2000)
      try {
        const res = await fetchImpl(healthUrl, { signal: ac.signal })
        if (res.ok) {
          const body = await readHealthBody(res)
          if (!expectInstanceId || body.instanceId === expectInstanceId) {
            return { ok: true, cwdRoot: body.cwdRoot, imposter: null, runtimes: body.runtimes }
          }
          // 应答了,但不是我起的那个。**不能**当成就绪:那正是「起在了别的地方」——
          // 新节点可能已经 EADDRINUSE 退掉了,而我们会拿着旧代码继续跑,一切看起来都正常。
          imposter = body.instanceId ? `instanceId=${body.instanceId}` : '一个不报 instanceId 的旧版本节点'
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // 连不上 / 超时:还没起来,继续等。
    }
    if (i < attempts - 1) await sleep(intervalMs)
  }
  return { ok: false, cwdRoot: null, imposter, runtimes: [] }
}

/** 不报 `runtimes` 的旧节点会跑的引擎:那一版的 bundle 里只有 Claude 的 SDK。 */
const LEGACY_NODE_RUNTIMES: readonly string[] = ['claude-code']

/** `/health` 的形状。`json` 可选 —— 单测的 fake 只给 `ok`,而那些用例本来也不关心沙箱根。 */
interface HealthResponse {
  ok: boolean
  json?: () => Promise<unknown>
}

/**
 * 读 `/health` 的 body:沙箱根 + 这次启动的身份牌 + 这份节点程序会跑哪些引擎。
 *
 * 读不到一律回 `null`,**不猜**。对 `instanceId` 尤其如此:猜一个值出来就等于宣称
 * 「端口那头是我起的那个进程」,而这整格字段存在的意义正是不许这么宣称。
 *
 * **`cwdRoot` 读不到不在这里抛**:节点就绪与"能不能拿到根"是两件事 —— 隧道通了就该算就绪
 * (ws 照连、已登记好的远程项目照跑)。要不要因为拿不到根而拒绝某个操作,由调用方按自己的
 * 需要决定(切引擎那条路会拒,见 harness-ipc)。`instanceId` 不同,它是就绪判据本身。
 *
 * **`runtimes` 缺席不是「不知道」**:不报它的就是还没有这个字段的旧节点,而旧节点会跑什么是确定的。
 */
async function readHealthBody(
  res: HealthResponse
): Promise<{ cwdRoot: string | null; instanceId: string | null; runtimes: string[] }> {
  try {
    const body = (await res.json?.()) as { cwdRoot?: unknown; instanceId?: unknown; runtimes?: unknown } | undefined
    const root = body?.cwdRoot
    const id = body?.instanceId
    const runtimes = body?.runtimes
    return {
      // 非绝对路径一律当没拿到,不给下游一个半信半疑的值。
      cwdRoot: typeof root === 'string' && root.startsWith('/') ? root : null,
      instanceId: typeof id === 'string' && id ? id : null,
      runtimes: Array.isArray(runtimes)
        ? runtimes.filter((r): r is string => typeof r === 'string')
        : [...LEGACY_NODE_RUNTIMES]
    }
  } catch {
    return { cwdRoot: null, instanceId: null, runtimes: [...LEGACY_NODE_RUNTIMES] }
  }
}

// ── 编排(spawn / scp / fs / electron;薄,真机在 #34 验)──────────────────────────

/**
 * bundle 的候选路径,**按该先看哪个排序**(纯函数,可单测 —— 不碰 electron、不摸盘)。
 *
 * 两种运行形态,产物落点不同:
 *  · **dev**(`electron-vite dev`):`app.getAppPath()` = 仓库根 ⇒ `<repo>/dist/harness-node/<bundle>`,
 *    就是 `npm run build:harness-node` 的原地产物。
 *  · **打包后**:`dist/` 不在 app 包里(`directories.output` 也叫 `dist`,那是 builder 的输出目录,
 *    不是被打进去的内容)。bundle 由 `electron-builder.yml` 的 `extraResources` 拷进
 *    `Selena.app/Contents/Resources/harness-node/<bundle>` ⇒ `process.resourcesPath/harness-node/<bundle>`。
 *
 * ★ 为什么两条都返回、而不是按 `packaged` 二选一:这一步失败的代价是「切到 colima 就报一句看不懂的
 *   ENOENT」,而两种形态混着出现是常事(开发机上既有 dev 又有装好的 .app)。全试一遍、都没有时把
 *   **找过的路径连同修法**一起说出来,比赌对一个位置有用。`extraResources` 而不是把 `dist/harness-node`
 *   塞进 `files`:bundle 是要 scp 出去的**数据文件**,放 Contents/Resources 语义正,也不和
 *   `directories.output: dist` 抢同一个父目录。
 */
export function bundleSearchPaths(opts: { appPath: string; resourcesPath: string; packaged: boolean; bundle?: string }): string[] {
  const { appPath, resourcesPath, packaged, bundle = BUNDLE } = opts
  const dev = join(appPath, 'dist/harness-node', bundle)
  const packed = join(resourcesPath, 'harness-node', bundle)
  return packaged ? [packed, dev] : [dev, packed]
}

/**
 * 本地 bundle 的真实路径。找不到就抛 —— 带上找过的位置和那一条修法。
 * electron 惰性 require —— 让本文件的纯 builder(buildTunnelSshArgs 等)能被 mac 侧 e2e 脚本直接
 * import 复用而不拽上 electron;`app` 只在这里(仅真机 main 进程会走的部署路径)才真用到。
 */
function localBundlePath(): string {
  const { app } = require('electron') as typeof import('electron')
  const candidates = bundleSearchPaths({
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    packaged: app.isPackaged
  })
  for (const p of candidates) if (existsSync(p)) return p
  throw new Error(
    `找不到执行节点的 bundle(${BUNDLE})。找过:${candidates.join(' 、 ')}。` +
      `开发时跑一次 npm run build:harness-node;这是装好的 Selena.app 的话,说明打包时漏了它(见 electron-builder.yml 的 extraResources)。`
  )
}

/**
 * 跑一条一次性 ssh 命令,拿 stdout(trim)。失败(非 0 退出)抛,带 stderr 便于排障。
 * `signal` 中止时直接杀掉这条 ssh(起节点那几步传它,免得作废的启动还在往 VM 里写东西)。
 */
function runSsh(target: ColimaTarget, remoteCommand: string, input?: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [...baseSshArgs(target.sshConfig, target.host, { forwardAgent: target.forwardAgent }), remoteCommand]
    const child = execFile('ssh', args, { maxBuffer: 8 * 1024 * 1024, signal }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`ssh「${remoteCommand.slice(0, 40)}…」失败:${stderr || err.message}`))
        return
      }
      resolve(String(stdout).trim())
    })
    if (input !== undefined) {
      // 同 git-run.ts / node/rpc.ts:对端(ssh 或它那头的命令)提前收摊时 end() 会 EPIPE,
      // 没有 'error' 监听就是 Unhandled 'error' event ⇒ 打死 Selena 主进程。这里尤其要防 ——
      // 走这条路的正是「推令牌」,而令牌是用 stdin 传的(不落 argv),对端是 `cat > 文件`。
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    }
  })
}

/** scp 本地文件到 VM 的 `~/<VM_DIR>/<name>`(专用连接)。失败抛。 */
function scpToVm(target: ColimaTarget, localPath: string, name: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-F',
      target.sshConfig,
      '-o',
      'BatchMode=yes',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      localPath,
      `${target.host}:${VM_DIR}/${name}`
    ]
    execFile('scp', args, { signal }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`scp 推 ${name} 进 VM 失败:${stderr || err.message}`))
      else resolve()
    })
  })
}

/**
 * 幂等部署:确保 VM 内目录存在、bundle 是最新(sha256 比对差异才推)、令牌就位(600)。
 * 首次跑会真推 bundle(= 用户要批的那一次「把 bundle 推进 VM」);之后 sha 相同即空过。
 */
async function ensureDeployed(target: ColimaTarget, token: string, signal: AbortSignal): Promise<void> {
  // 目录 + 沙箱 work 目录
  await runSsh(target, `mkdir -p "$HOME"/${VM_DIR}/work`, undefined, signal)

  // bundle:本地 sha vs VM sha,不同才推
  const local = localBundlePath()
  const localSha = sha256File(local)
  const vmSha = await runSsh(target, `sha256sum "$HOME"/${VM_DIR}/${BUNDLE} 2>/dev/null | cut -d' ' -f1 || true`, undefined, signal)
  if (vmSha !== localSha) {
    await scpToVm(target, local, BUNDLE, signal)
    const after = await runSsh(target, `sha256sum "$HOME"/${VM_DIR}/${BUNDLE} | cut -d' ' -f1`, undefined, signal)
    if (after !== localSha) throw new Error(`bundle 推入后校验不符:VM=${after} 本地=${localSha}`)
  }

  // 令牌写 .token(umask 077 → mode 600),经 stdin 传,不落 argv/历史
  // ★ 令牌一台机器一份(harness-secrets 按 vmKey 分桶):节点进程只有一个,它只认一个令牌,
  //   这台机器上的几条引擎记录拿的是同一份。
  await runSsh(target, `umask 077 && cat > "$HOME"/${VM_DIR}/.token`, token, signal)

  // VM 内 git 用的 ssh 片段。**无条件跑**(哪怕 sshConfigLines 是空的):
  // 「上次配了三行、这次在设置页删干净」必须真的把 VM 里那三行也清掉,否则取消勾选永远
  // 不生效、而且是静默不生效。代价是每次起节点多一趟 ~0.3s 的 ssh 往返。
  await runSsh(target, buildSshConfigDeployCommand(), sshConfigFileContent(target.sshConfigLines), signal)
}

// ── 每台 VM 一条 ssh 子进程 ─────────────────────────────────────────────────────
//
// 分桶的键一律是 **vmKey**(`vmKeyOf`:`colima:<profile>`),不是引擎记录的 id,也不是端口:
//  · VM 内的节点固定听一个端口,同一台上起第二个节点必然 EADDRINUSE —— 所以一台机器只能有一条隧道,
//    几条引擎记录共用它;
//  · 端口是**可改**的(设置页能改 transport.localPort),拿它当键会在改完之后认不出旧那条。

interface NodeState {
  child: ChildProcess
  url: string
  token: string
  /**
   * 隧道 mac 这一头**实际**用上的端口。
   *
   * ⚠️ 它未必等于 `transport.localPort`:配置里那个被别人占着时,`startNode` 会自动挪一个
   * (见那儿的 3.5)。挪完会回写配置,但**回写是异步落盘的**,而且调用方手里的 `Harness` 对象
   * 可能是回写之前拿的 —— 所以节点起来之后的每一次 http(`/ls`、`/rpc`)都必须读这里,
   * 不许再去 `resolveColimaTarget()` 现算。算错的下场不是报错,是打到别的节点上。
   */
  localPort: number
  /** 这台节点的沙箱根(它自己在 `/health` 里报的绝对路径)。见 `colimaCwdRoot()`。 */
  cwdRoot: string | null
  /** 这份节点程序会跑哪些引擎(它自己在 `/health` 里报的)。见 `colimaBackend.connect`。 */
  runtimes: readonly string[]
}
/** 起一台节点的回包:`localPort` 是**实际**那个(可能和配置不同,理由见 NodeState)。 */
type NodeHandle = Pick<NodeState, 'url' | 'token' | 'localPort' | 'runtimes'>
/** vmKey → 活着的节点。 */
const nodes = new Map<string, NodeState>()
/**
 * vmKey → 在途的启动(并发去重;**按台**去重,别让 A 的启动挡住 B 的)。
 * `abort` 是给「重启 / 停掉这台」用的:作废的那次启动不许把结果写回 `nodes`。
 */
interface Starting {
  promise: Promise<NodeState>
  abort: AbortController
}
const starting = new Map<string, Starting>()

/**
 * 刚刚起不来的那些机器,**这段时间内不再试**(vmKey → 到期时刻 + 上次的原始错误)。
 *
 * ── 为什么必须有 ────────────────────────────────────────────────────────────────
 * `startNode` 走到 `pollHealth` 才判死,而那一档是 24×500ms ≈ **12 秒**(隧道起不来时这 12 秒
 * 一秒不少:ssh 已经 255 退了,我们还在打一个没人应答的本地口)。而调用它的路径**不是一条**:
 * 手机端列一份对话要按项目扇出(`mtimesAt` / `sessionsAt` 每个远程项目各一次)、episodic 每轮
 * 扫一遍、标题轮询按档重试。VM 没起来的时候,同一个 12 秒被**逐个项目重付一遍**:
 * 2026-08-26 用户实测「PWA 里看不到历史会话,显示超时」,真因就是这个 —— `chat.list` 那一趟
 * 在手机端只有 10 秒预算,而它光在两个远程项目上就串着白等了 23 秒(logs.jsonl 里那两条
 * 「ssh 子进程退出 code=255」到「会话记录读不到」正好隔 11.6 秒)。
 *
 * ── 为什么放在这一层 ────────────────────────────────────────────────────────────
 * 起不来是**那台机器**的事实,不是某个调用方的事实。放在这儿,所有调用点(枚举、轮询、扫描、
 * 真派活)自动共享同一个判断;放在任何一个调用方那儿都会变成"每个调用方各记一份"。
 * 反过来,只属于某一条引擎记录的失败(节点不会跑它 / 没登录)**不进这张表** —— 见 `EngineRefusedError`。
 *
 * ── 为什么它不是静默降级 ────────────────────────────────────────────────────────
 * 冷却期内抛的是**上一次那个原因**(按来问的这条记录点名,见 `vmDownError`),不是一句新的「冷却中」——
 * 屏幕上的话和真去试一次得到的完全一样,只是快了 12 秒。§5.6 那条「不许有静默降级路径」照旧成立。
 */
const downUntil = new Map<string, { until: number; err: Error }>()

/**
 * 冷却多久。
 *
 * 定 30 秒的理由是两头夹出来的:下限得盖住**一趟扇出**(手机端一次刷新会连着问十几个项目,
 * 每个都可能撞上这台机器),上限不能长到"VM 已经起来了 Selena 还当它死着" —— 而人把 VM 拉
 * 起来之后的第一个动作几乎总是在界面上点一下,那条路会 `clearNodeCooldown` 把它当场清掉。
 */
const DOWN_COOLDOWN_MS = 30_000

/**
 * VM 里那个端口还被上一个节点占着时的冷却。它是几秒内自己会好的事,而且报错里就写着「过几秒再试一次」:
 * 按 30 秒算的话,人照做只会秒回同一句旧错误。这种失败本身也快(见 `startNode` 第 5 步),扇出时重付得起。
 */
const PORT_BUSY_COOLDOWN_MS = 3_000

/** 节点自己说了 `EADDRINUSE`:机器好好的,只是上一个节点还没退干净。 */
export class NodePortBusyError extends HarnessConnectError {}

/**
 * `GET /file` 等**响应头**最多等多久。只管到头,不管 body —— 见 `colimaFileFetch` 的 ②。
 *
 * 15s 而不是 `/ls` 那个 5s:这条路的第一次请求常常紧跟在 `ensureColimaNode` 之后,VM 刚起来
 * 时磁盘冷、node 进程也在预热;而它失败的代价是一个白屏的预览面板,不是一个可以再点一次的按钮。
 */
const FILE_HEAD_TIMEOUT_MS = 15_000

/**
 * 忘掉「这台起不来」——**每一条显式的连接动作都必须调它**。
 *
 * 不清的下场是一个看得见的 bug:人在设置页点「连接」,而 30 秒的冷却把这次点击变成一句
 * 秒回的旧错误 —— 读作「点了没反应」。冷却是给**背景路径**省时间的,不该替人做决定。
 */
export function clearNodeCooldown(vmKey: string): void {
  downUntil.delete(vmKey)
}

// ── 这台机器上登着 Claude 吗 ─────────────────────────────────────────────────────
//
// 只有「claude-code 引擎、不走网关账号」的记录才问(`RemoteConnectOpts.claudeLogin`)。它是**那一条记录**
// 能不能用的条件,不是那台机器能不能用的条件:没登 Claude 的 VM 照样能跑 Codex、列目录、看 Git。

/** 已经确认登着 Claude 的机器(vmKey)。节点停了、死了、或者有人动过登录就清掉,下次重新问。 */
const claudeLoginOk = new Set<string>()

/** 忘掉「这台登着 Claude」。登录 / 重新登录之后必须调,否则一直信着旧答案。 */
export function forgetClaudeLogin(vmKey: string): void {
  claudeLoginOk.delete(vmKey)
}

type ClaudeLoginProbe = (target: ColimaTarget) => Promise<string>
let claudeLoginProbe: ClaudeLoginProbe | null = null

/** 仅供测试:替掉「上那台机器看一眼登录文件」那条 ssh(传 null 还原)。顺带清空记住的答案。 */
export function __setClaudeLoginProbeForTest(fn: ClaudeLoginProbe | null): void {
  claudeLoginProbe = fn
  claudeLoginOk.clear()
}

/**
 * 这台机器上没有能用的 Claude 登录 → 回那句给人看的话;没问题回 null。
 *
 * ssh 自己没通时也回 null:那说明不了登录,而紧接着的 `ensureColimaNode` 会撞上同一个失败,
 * 由它说「VM 没在跑」(也由它触发自动开机)。冷却期内同理,不白跑这一趟。
 */
export async function claudeLoginProblem(target: ColimaTarget): Promise<string | null> {
  if (claudeLoginOk.has(target.vmKey)) return null
  const down = downUntil.get(target.vmKey)
  if (down && down.until > Date.now()) return null
  let raw: string
  try {
    raw = await (claudeLoginProbe ?? ((t) => runSsh(t, buildCredentialProbeCommand())))(target)
  } catch {
    return null
  }
  const problem = describeCredentialProbe(raw, target)
  if (!problem) claudeLoginOk.add(target.vmKey)
  return problem
}

/**
 * 真正去起一个节点的那个动作 —— 平时就是 `startNode`,测试里可以替掉。
 *
 * 这个缝**只为**冷却/去重那几条规则存在:它们全在 `ensureColimaNode` 里,而 `startNode` 要
 * spawn ssh、挑端口、算 sha256、等 `/health`,在单测里根本跑不起来。把这一层挪成一个变量,
 * 「起不来的机器 30 秒内不再试」这条就能真的被钉住(而不是只钉一个纯函数版的仿制品)。
 *
 * `signal` 中止 = 这次启动作废:收掉自己起的子进程、尽快退出。结果写不写进 `nodes` 由 `beginStart` 定。
 */
type NodeStarter = (target: ColimaTarget, signal: AbortSignal) => Promise<NodeState>
let nodeStarter: NodeStarter | null = null

/** 仅供测试:替掉启动动作(传 null 还原)。顺带把几张表清空,免得测试之间互相串。 */
export function __setNodeStarterForTest(fn: NodeStarter | null): void {
  nodeStarter = fn
  downUntil.clear()
  starting.clear()
  nodes.clear()
}

/**
 * 本进程此刻**真在跑**的 ssh 子进程 pid —— 端口自愈的免杀名单(`reclaimLocalPort` 的 `ownedPids`)。
 *
 * 为什么要滤掉已退出的:一条退了的 `ChildProcess` 仍然留着它的 `pid` 属性,而那个号码**系统可以
 * 立刻重新分配给别人**。拿它当免杀名单,等于随机给某个陌生进程发了张金牌 —— 症状是自愈"偶尔
 * 不生效",查起来会以为是判据写错了。`nodes` 表在 `exit` 事件里会自清,但事件是异步的,这里
 * 不能依赖它已经跑过。
 */
function liveOwnedPids(): number[] {
  const out: number[] = []
  for (const n of nodes.values()) {
    const { pid, exitCode, signalCode } = n.child
    if (typeof pid === 'number' && exitCode === null && signalCode === null) out.push(pid)
  }
  return out
}

/** 一条一次性本地命令 → stdout。**非 0 退出不抛**:`lsof`/`ps` 查不到东西时退 1,那是正常结果不是错误。 */
function runLocal(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 1024 * 1024 }, (_err, stdout) => resolve(String(stdout ?? '')))
  })
}

/**
 * 起隧道**之前**先把本地口收回来:占着它的若是我们自己留下的孤儿隧道,验明正身后 kill 掉。
 *
 * ── 为什么放在启动之前,而不是 health 失败之后重试 ──
 * 放在之后的代价是每次都要先白等一轮 `pollHealth`(~12s),而且期间日志里会先冒一条
 * 「ssh 子进程退出 code=255」—— 人看到的第一条线索是个假象(真因是端口被占,不是 ssh 坏了)。
 * 放在之前的代价只是一次 `lsof`(实测个位数 ms),而且绝大多数时候它什么都不做。
 *
 * ── 三类占用者,三种处置 ──
 *  · **孤儿隧道**(argv 对得上、pid 不属于本进程)→ kill。这是要修的那个。
 *  · **本进程正在管的隧道**(pid 在 `ownedPids` 里)→ **不杀**,回 `owned`。这不是残留,是
 *    「两台不同的 VM 配了同一个本地端口」;杀掉等于把另一台正在用的会话掐断,而毛病下一秒就复现。
 *    这条路正常走不到(`harness-store` 的 `portTakenBy` 在建/改节点时就拦了),留着是因为
 *    "正常走不到"和"永远走不到"之间隔着一次重构。
 *  · **别人的进程** → 不碰,回 `foreign` 让报错文案把它的 argv 原样端给人看。
 *
 * 依赖全部可注入 —— 这个函数会 `kill` 真实进程,单测里一次都不该真杀。
 */
export async function reclaimLocalPort(opts: {
  localPort: number
  vmPort?: number
  /** 本进程正在管的 ssh 子进程 pid(`nodes` 表里的)。 */
  ownedPids?: readonly number[]
  listPids?: (port: number) => Promise<number[]>
  describePid?: (pid: number) => Promise<string>
  kill?: (pid: number) => void
  sleep?: (ms: number) => Promise<void>
  /** kill 之后等端口释放的轮数(默认 20 × 100ms = 2s)。 */
  waitAttempts?: number
}): Promise<PortReclaim> {
  const {
    localPort,
    vmPort = VM_PORT,
    ownedPids = [],
    listPids = async (port: number) =>
      parseLsofPids(await runLocal('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])),
    describePid = (pid: number) => runLocal('ps', ['-o', 'command=', '-p', String(pid)]),
    kill = (pid: number) => process.kill(pid, 'SIGTERM'),
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    waitAttempts = 20
  } = opts

  const result: PortReclaim = { killed: [], owned: [], foreign: [], stillTaken: false }
  for (const pid of await listPids(localPort)) {
    if (ownedPids.includes(pid)) {
      result.owned.push(pid)
      continue
    }
    const command = (await describePid(pid)).trim()
    if (!isStaleTunnelCommand(command, localPort, vmPort)) {
      // 截断:这串东西会进报错卡片,而完整的隧道 argv 有 400+ 字符,足够把结论淹掉。
      result.foreign.push({ pid, command: command.slice(0, 120) })
      continue
    }
    try {
      kill(pid)
      result.killed.push(pid)
    } catch {
      // 已经退了 / 不是我们能杀的 —— 下面的等待循环会照出真相,这里不猜。
    }
  }
  if (result.killed.length === 0) return result

  // kill 是异步的:信号送到和进程真正释放监听套接字之间有间隔。不等就直接起 ssh,
  // 会撞上一次**随机**的 ExitOnForwardFailure —— 那种偶发失败比稳定失败难查得多。
  for (let i = 0; i < waitAttempts; i++) {
    const left = (await listPids(localPort)).filter((p) => !ownedPids.includes(p))
    if (left.length === 0) return result
    await sleep(100)
  }
  result.stillTaken = true
  return result
}

/**
 * 这个本地端口现在能不能 bind(默认实现:真去 `listen(port, '127.0.0.1')` 试一下,立刻关掉)。
 *
 * 为什么不复用 `reclaimLocalPort` 里那次 `lsof`:两者问的**不是同一个问题**。`lsof -sTCP:LISTEN`
 * 回答「谁在监听」,而这里要回答的是「`ssh -L` 待会儿 bind 得上吗」。差别在 `SO_REUSEADDR`、
 * 在只绑了 `*:port` 而没绑 `127.0.0.1:port` 的进程(实测:Docker 的 `com.docker.backend` 绑
 * `*:18888`,而 ssh -L 绑 `127.0.0.1` —— 两者能共存,lsof 看着"被占"其实能起来)。
 * 试绑是**同一个 syscall 同一个地址**,不会有这类偏差。
 */
async function canBindLocal(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const srv = createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, '127.0.0.1')
  })
}

/**
 * 从 `from` 起往上找第一个能 bind 的本地端口。找不到就回 null(**不猜**:随便回一个 bind 不上的
 * 端口,只会把失败推迟到 `ExitOnForwardFailure` 那一步,而那条报错看不出真因)。
 *
 * ⚠️ 天然带 TOCTOU:试绑成功和 ssh 真去 bind 之间,理论上能被别人抢走。不加锁是刻意的 ——
 * 这个窗口是毫秒级、抢它的前提是对方也恰好在挑同一个高位端口,而代价只是这次启动失败一次
 * (下次再挑就躲开了)。为消除它去引一把跨进程锁,复杂度和收益完全不成比例。
 */
export async function pickFreeLocalPort(opts: {
  from: number
  /** 已被**别的 VM** 占用的端口(store 里的),直接跳过 —— 它们此刻可能没在跑,试绑会成功。 */
  taken?: readonly number[]
  /** 最多往上试多少个。试满了回 null。 */
  limit?: number
  canBind?: (port: number) => Promise<boolean>
}): Promise<number | null> {
  const { from, taken = [], limit = 64, canBind = canBindLocal } = opts
  // 起点夹进合法区间:65535 往上没有端口,而 `from` 可能来自一条手工编辑过的配置。
  const start = Math.min(Math.max(from, 1024), 65535 - limit)
  for (let p = start; p < start + limit; p++) {
    if (p === HARNESS_VM_PORT) continue // 那个口配了就一定坏,见 shared 里那段
    if (taken.includes(p)) continue
    if (await canBind(p)) return p
  }
  return null
}

/**
 * 起这台 VM 上的节点:部署 → 收端口 → 起 ssh(隧道 + 前台 node)→ 等 health。
 *
 * ⚠️ 它是**整台机器**共用的,报错里只说机器、不说是哪条引擎记录:同一次失败会被几条记录各读一遍。
 *    「登没登 Claude」这类只属于某个引擎的条件不许放进来 —— 那会让没登 Claude 的 VM 连 Codex 也跑不了。
 */
async function startNode(target: ColimaTarget, signal: AbortSignal): Promise<NodeState> {
  /** 人叫得出的那个名字:colima 的 profile。 */
  const vm = target.vmKey.replace(/^[^:]+:/, '')
  const token = getHarnessToken(target.vmKey)
  if (!token) {
    throw new Error(`无法为 VM「${vm}」上的节点取得令牌:safeStorage 不可用(fail-closed,绝不明文降级)。`)
  }

  // 1) 幂等部署(首次会真推 bundle)
  await ensureDeployed(target, token, signal)

  // 日志前缀带上是哪台 —— 两台 VM 同时在跑时,`[colima-node]` 一个前缀会把两条隧道的输出搅在一起,
  // 而这些行是承载失败时的**唯一**线索。
  const tag = `[colima-node:${vm}]`

  // 2) 端口自愈:上一次 Selena 崩了/被强杀的话,本地口上还蹲着那条孤儿隧道。
  //    不先收回来,下面这条 ssh 会因 ExitOnForwardFailure 静默自杀,而 health 打到的是旧节点。
  const reclaim = await reclaimLocalPort({ localPort: target.localPort, ownedPids: liveOwnedPids() })
  if (reclaim.killed.length) {
    console.warn(`${tag} 端口 ${target.localPort} 上是上一个 Selena 实例留下的孤儿隧道,已清掉:pid ${reclaim.killed.join(', ')}`)
  }

  // 3) 自愈之后**仍然**用不了这个口(占着它的不是我们的隧道,或者杀了没释放)⇒ 换一个。
  //
  // 为什么是「换」而不是「报错让人去改」:占用者里最常见的那一类**根本不该让人去处置** ——
  // lima 自己的 ssh mux master 把 VM 内的 8790 自动转发到了宿主同名口,人去 kill 它等于把
  // 那台 VM 的 ssh 复用打断。端口是**实现细节**,不是用户该有的决策;这里挑一个能用的、回写
  // 到配置里让界面和 lsof 都对得上,比让人在设置页里试数字要诚实得多。
  //
  // ⚠️ 回写而不是只在内存里用:不回写就是 registry.ts 里骂的那条病(界面一个数、实际另一个数,
  //    而且不报错)。回写之后端口是稳定的 —— 只有真撞车的那一次会挪。
  let localPort = target.localPort
  if (reclaim.foreign.length || reclaim.stillTaken || !(await canBindLocal(localPort))) {
    // 只避开**别的机器**的口:同一台 VM 上的另一条引擎记录和这条本来就是同一个端口。
    const taken = listHarnessRecords()
      .filter((h) => h.transport && vmKeyOf(h) !== target.vmKey)
      .map((h) => h.transport!.localPort)
    const picked = await pickFreeLocalPort({ from: Math.max(localPort, DEFAULT_HARNESS_LOCAL_PORT), taken })
    if (picked === null) {
      throw new HarnessConnectError(
        `VM「${vm}」上的节点起不来:本地端口 ${localPort} 用不上,而从 ${DEFAULT_HARNESS_LOCAL_PORT} 起往上 64 个口也全都绑不上。` +
          describeReclaim(reclaim, localPort)
      )
    }
    const who = reclaim.foreign.length ? reclaim.foreign.map((f) => `pid ${f.pid}(${f.command})`).join(' 、 ') : '(绑不上)'
    console.warn(`${tag} 本地端口 ${localPort} 被占着:${who} —— 改用 ${picked},并把这台机器上几条引擎记录的配置一起改过去。`)
    // 已经作废的启动不许再写配置:人可能正是刚改了端口才重启的,这里一写就把他填的那个盖掉了。
    signal.throwIfAborted()
    setHarnessLocalPort(target.vmKey, picked)
    localPort = picked
  }

  // 4) 起长驻 ssh 子进程:隧道 + 前台 node
  //
  // ★ 每次启动发一张新的身份牌,`/health` 会原样回出来。没有它,「端口上应答的是不是我起的
  //   那个」就无从判断 —— 见 NodeConfig.instanceId 里推演的那条路。
  const instanceId = randomUUID()
  const args = buildTunnelSshArgs({
    sshConfig: target.sshConfig,
    host: target.host,
    localPort,
    forwardAgent: target.forwardAgent,
    remoteCommand: buildRemoteNodeCommand({ instanceId })
  })
  signal.throwIfAborted() // 上面几步里被作废了就别再起一条隧道去占那个口
  const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  signal.addEventListener('abort', () => killChild(child), { once: true })
  let said = ''
  const portBusy = new AbortController()
  const keep = (d: unknown): void => {
    said = `${said}${String(d)}`.slice(-4096)
    if (said.includes('EADDRINUSE')) portBusy.abort()
  }
  child.stdout?.on('data', (d) => {
    keep(d)
    process.stdout.write(`${tag} ${d}`)
  })
  child.stderr?.on('data', (d) => {
    keep(d)
    process.stderr.write(`${tag} ${d}`)
  })
  child.on('exit', (code, signal) => {
    // 只在「表里那条还是我」时清 —— 否则一条晚到的 exit 会把接替它的新节点从表里抹掉。
    if (nodes.get(target.vmKey)?.child === child) {
      nodes.delete(target.vmKey)
      forgetClaudeLogin(target.vmKey)
    }
    if (code || signal) console.error(`${tag} ssh 子进程退出 code=${code} signal=${signal}`)
  })

  // 5) 等 health(经隧道打 mac 本地口 —— 用**实际**那个,不是配置里那个)
  const url = `ws://127.0.0.1:${localPort}/ws`
  const health = await pollHealth({
    healthUrl: `http://127.0.0.1:${localPort}/health`,
    expectInstanceId: instanceId,
    signal: AbortSignal.any([signal, portBusy.signal]) // 节点已经说了起不来,别再等满 12 秒
  })
  if (!health.ok) {
    killChild(child)
    // 排在 imposter 前面:这时经隧道应答 /health 的正是那个没退的旧节点,照 imposter 说会把人引去查 mac 上的端口。
    if (portBusy.signal.aborted) throw new NodePortBusyError(`VM「${vm}」上的节点没起来:${describeNodeOutput(said)}`)
    // 两种失败要分开说。混成一句「没就绪」的代价是人去查隧道和防火墙,而真正的原因是
    // 端口上应答的是另一个节点 —— 我们刚起的那条 ssh 多半已经因端口占用退掉了。
    //
    // ★ 走到这里时**第 2 步的自愈已经跑过了**,所以文案不能再让人去手工 `lsof` 找孤儿隧道 ——
    //   那条路刚刚自动试过。剩下的可能性只有三种,`reclaim` 的账正好把它们分开(见 describeReclaim)。
    if (health.imposter) {
      throw new HarnessConnectError(
        `VM「${vm}」上的节点没起来:${localPort} 端口上应答的是另一个节点(${health.imposter}),不是这次起的那个。` +
          describeReclaim(reclaim, localPort)
      )
    }
    throw new HarnessConnectError(`VM「${vm}」上的节点没起来:隧道起了,节点程序没应答。${describeNodeOutput(said)}`)
  }

  return { child, url, token, localPort, cwdRoot: health.cwdRoot, runtimes: health.runtimes }
}

/** 收掉一条 ssh 子进程(隧道拆除 + 远端 node 收 SIGHUP 退出)。已经退了也不抛。 */
function killChild(child: ChildProcess): void {
  try {
    child.kill('SIGTERM')
  } catch {
    // 已经退了
  }
}

/**
 * 问节点「这个目录下面有哪些子目录」(H4i:远程引擎的目录选择)。
 *
 * 三件事值得写下来:
 *  · **先 ensureColimaNode()**:第一次浏览往往就是节点这辈子第一次被叫起来(推 bundle、起隧道、
 *    等 health,首次可能十几秒)。不 ensure 就是一个「点了没反应」的空列表。
 *  · **走隧道上的 http,不走 ws**:这是节点级的一次读,和任何一段会话无关 —— 编进 `ControlMsg`
 *    就得给它发明一个假 runId,而那套协议每条消息都以「哪段会话」为前提(transport.ts 不变式 2)。
 *  · **带 Bearer**:节点侧 `/ls` 要令牌(它读的是远端文件系统的内容,不是一个常量)。
 *
 * 返回 null = 「此刻问不出来」(节点起不来 / 越界 / 目录不在 / 回包不是这个形状)。**不猜**:
 * 猜出来的目录树会让人挑中一个根本不存在的路径,然后在发第一句话时才炸。
 */
export async function listColimaDir(harness: Harness, dir?: string): Promise<HarnessDirListing | null> {
  // 端口取**节点起来时实际用的那个**,不是 `resolveColimaTarget(harness).localPort` —— 见 NodeState.localPort
  const { token, localPort } = await ensureColimaNode(harness)
  const url = `http://127.0.0.1:${localPort}/ls${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 5000)
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal })
    if (!res.ok) return null
    return coerceDirListing(await res.json())
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 往节点发一条**节点级 RPC**(H7:远程项目的文件 / Git)。走的是 `/ls` 那条隧道上的 http。
 *
 * 和 `listColimaDir` 的三点不同,都是被 op 的性质逼出来的:
 *  · **超时由调用方给**。`fs.list` 该在 200ms 内回来,一次 `git fetch` 可能要 25s,一次全项目
 *    搜索在大仓上要十几秒 —— 用一个 5s 常量套住所有 op,等于把慢的那几条变成必然失败。
 *  · **POST + JSON body**。请求里有 `content`(写文件)和 `argv`,塞不进 query。
 *  · **回的是信封**(`{ok:true,value}` / `{ok:false,reason}`),形状校验留给 `remote-fs.ts`
 *    的逐 op coerce —— 那一层才知道 `fs.list` 该长什么样。
 *
 * 返回 null = 「这条根本没送到 / 没回来」(节点起不来、隧道断、超时、回包不是信封)。
 * ⚠️ 它和 `{ok:false}` **不是**一回事:后者是节点明确说「这条我拒了」。两者在上层都会变成
 * 「读不到」,但只有 null 值得去看隧道。
 */
export async function colimaRpc(harness: Harness, req: NodeRpcRequest, timeoutMs: number): Promise<NodeRpcResponse | null> {
  // 同 listColimaDir:端口读节点实际那个(NodeState.localPort),不现算
  const { token, localPort } = await ensureColimaNode(harness)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Math.max(1000, timeoutMs))
  try {
    const res = await fetch(`http://127.0.0.1:${localPort}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(req),
      signal: ac.signal
    })
    if (!res.ok) return null
    const raw: unknown = await res.json()
    if (!raw || typeof raw !== 'object') return null
    const o = raw as Record<string, unknown>
    if (o.ok === true) return { ok: true, value: o.value }
    if (o.ok === false) return { ok: false, reason: typeof o.reason === 'string' ? o.reason : '' }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 从节点取一个文件的**字节**(§3.5(B):远程项目的预览)。走隧道上那条 `GET /file`。
 *
 * 和上面两条最要紧的不同:**回的是没被读过的 `Response`**,body 还是一条流。调用方
 * (`html-preview.ts` 的 protocol handler)会把 `res.body` 原样接到自己那个 Response 上 ——
 * 一份 200MB 的录屏因此不会在 mac 的堆里落成一个 Buffer。
 *
 * ── 三条不许动的 ─────────────────────────────────────────────────────────────
 *  ① **用全局 `fetch`(undici),不许换成 `net.fetch`。** 2026-08-26 实测(Electron 39.8.10 /
 *     Chromium 142):`net.fetch` 会把响应写进 `userData/Cache/Cache_Data`(那次抓到的是
 *     `b2420fb150f137bb_0`),也就是**项目代码落到了 mac 的盘上** —— 这一整条链路存在的前提
 *     就是不许发生这件事。undici 不碰 Chromium 的磁盘缓存。探针在 `e2e/preview-cache-probe.mjs`。
 *  ② **超时只管到响应头**。fetch 在头到齐时就 resolve,所以计时器在那一刻必须 clear:
 *     不 clear 的话,15 秒后那次 `ac.abort()` 会把**正在下载的 body** 掐断 —— 表现是大文件
 *     预览到一半白屏,而且只在慢的机器上出现。
 *  ③ **Range 原样透传**。`<video>` 的拖动就是靠它;这里做任何"归一化"都是在替浏览器发明需求。
 *
 * 返回 null = 「这条没送到/没回来」(节点起不来、隧道断、超时)。**404 不是 null** —— 它是
 * 一个正常回包,调用方要靠它头上有没有 `x-selena-file` 分辨「文件真没了」和「节点太旧」。
 */
export async function colimaFileFetch(
  harness: Harness,
  root: string,
  rel: string,
  range?: string
): Promise<Response | null> {
  // 同 listColimaDir:端口读节点实际那个(NodeState.localPort),不现算
  const { token, localPort } = await ensureColimaNode(harness)
  const url = `http://127.0.0.1:${localPort}/file?root=${encodeURIComponent(root)}&path=${encodeURIComponent(rel)}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), FILE_HEAD_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, ...(range ? { range } : {}) },
      signal: ac.signal
    })
    return res
  } catch {
    return null
  } finally {
    // ★ 见上面 ②:头到齐即停表,别让它去掐 body。
    clearTimeout(timer)
  }
}

/**
 * `/ls` 的回包也是 UNTRUSTED(同 remote.ts 那条纪律):形状不对返回 null,**不补默认值**。
 *
 * 为什么不许补:补出来的那一页会被界面当真画出来 —— 一个空的 `dirs`、一个瞎猜的 `root`,
 * 而人会照着它去选目录、去撞节点侧那道沙箱闸。宁可回 null,让上层说一句「问不出来」。
 * `truncated` 用 `=== true` 而不是 truthy:字符串 `"false"` 是 truthy,那正是这类回包最容易
 * 出的岔子(而它一错,「目录被截断了」这件事就悄悄反了)。
 *
 * 导出只为可测(它是入站边界,值得单独钉住);别在别处调用。
 */
export function coerceDirListing(raw: unknown): HarnessDirListing | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const { root, dir, parent, dirs } = o
  if (typeof root !== 'string' || !root.startsWith('/')) return null
  if (typeof dir !== 'string' || !dir.startsWith('/')) return null
  if (parent !== null && (typeof parent !== 'string' || !parent.startsWith('/'))) return null
  if (!Array.isArray(dirs)) return null
  return {
    root,
    dir,
    parent: parent as string | null,
    dirs: dirs.filter((d): d is string => typeof d === 'string'),
    truncated: o['truncated'] === true
  }
}

/**
 * 这台节点的沙箱根 —— 会话 cwd 必须落其内(节点侧 `sandboxDriver` 硬闸)。
 *
 * 只有节点**活着并报过 health** 时才有值:那个路径是远端 shell 展开 `"$HOME"/selena-node/work`
 * 的结果,控制面无从自己算(见 `node/entry.ts` 的 `/health` 注释)。null 的意思是「现在不知道」,
 * **不是**「没有」—— 调用方该做的是先 `ensureColimaNode()` 再问,拿不到就别改任何绑定。
 *
 * ⚠️ 键是 **vmKey**(哪台机器):两台 VM 的根都叫 `/home/<user>/selena-node/work`,长得一模一样却是
 * 两台机器上的两个目录。拿错一台的根去校验另一台的项目路径,校验会通过。
 */
export function colimaCwdRoot(vmKey: string): string | null {
  return nodes.get(vmKey)?.cwdRoot ?? null
}

/**
 * 这台机器此刻**有一条活着的节点连接吗** —— 纯读表,一个副作用都没有。
 *
 * ⚠️ 和 `colimaCwdRoot(vmKey) !== null` **不等价**:一台起来了但 `/health` 没报根的节点,那条是
 *    null 而这条是 true。拿前者当"活着"用,会把一台活节点判成死的(它的 cwdRoot 是 null 的
 *    合法原因写在 NodeState 里),于是远程项目的会话记录明明读得到却被跳过。
 */
export function hasLiveColimaNode(vmKey: string): boolean {
  return nodes.has(vmKey)
}

/** 起一次节点,并把它登记成「在途」。结果落不落表由这里定:中途被停掉 / 重启的那次一律不算数。 */
function beginStart(target: ColimaTarget): Starting {
  const key = target.vmKey
  const abort = new AbortController()
  const run = async (): Promise<NodeState> => {
    try {
      const state = await (nodeStarter ?? startNode)(target, abort.signal)
      if (abort.signal.aborted) {
        killChild(state.child)
        throw new Error('aborted') // 换成给人看的那句在下面
      }
      nodes.set(key, state)
      // 起来了就把冷却撤掉 —— 留着它只会在这台机器下一次真的死掉时给出一个过期的理由。
      downUntil.delete(key)
      return state
    } catch (e: unknown) {
      if (abort.signal.aborted) {
        // 是我们自己停的,不是这台机器起不来 —— 不进冷却。
        throw new HarnessConnectError('这台机器上的节点刚被重启或停掉了,这次连接没等到结果。再试一次就好。')
      }
      const err = e instanceof Error ? e : new Error(String(e))
      const cooldown = err instanceof NodePortBusyError ? PORT_BUSY_COOLDOWN_MS : DOWN_COOLDOWN_MS
      downUntil.set(key, { until: Date.now() + cooldown, err })
      throw err
    } finally {
      if (starting.get(key)?.abort === abort) starting.delete(key)
    }
  }
  // 推迟一拍再跑:`run` 收尾要从表里删自己,必须等下面这行登记完。
  const entry: Starting = { promise: Promise.resolve().then(run), abort }
  starting.set(key, entry)
  return entry
}

/**
 * 确保**这台机器上**的执行节点在跑,返回上层拨 ws 用的 `{url, token}`。**幂等**:
 * 子进程还活着就直接返回缓存;并发调用按 vmKey 去重 —— 同一台 VM 上的两条引擎记录同时来,
 * 共用同一个在途 start(各起各的会让第二个节点 EADDRINUSE);不同的机器互不挡。
 *
 * 只管机器,不管来问的是哪个引擎:文件树 / Git / rpc 也走这条。引擎自己的条件在 `colimaBackend.connect` 里核。
 */
export function ensureColimaNode(harness: Harness, now = Date.now()): Promise<NodeHandle> {
  const target = resolveColimaTarget(harness) // 形状不对在这里就抛,别等到 spawn
  const live = nodes.get(target.vmKey)
  if (live) return Promise.resolve(live)
  let inflight = starting.get(target.vmKey)
  if (!inflight) {
    // 刚试过、刚失败 ⇒ 直接把那次的原因再说一遍(见 downUntil:省的是 pollHealth 那 12 秒)。
    const down = downUntil.get(target.vmKey)
    if (down && down.until > now) return Promise.reject(vmDownError(harness, down.err))
    inflight = beginStart(target)
  }
  return inflight.promise.catch((e: unknown) => {
    // 「连不上那台机器」在这里换成一句点名到台的人话(见 vmDownError);其余原样。
    throw vmDownError(harness, e as Error)
  })
}

/**
 * 关掉**某一台机器**上的执行节点:杀 ssh 子进程(隧道拆除 + 远端 node 收 SIGHUP 退出)。幂等。
 * 正在起的那次一起作废 —— 不作废的话,改完端口点「重启」会等来一条按旧端口起的隧道。
 */
export function stopColimaNode(vmKey: string): void {
  forgetClaudeLogin(vmKey)
  const inflight = starting.get(vmKey)
  starting.delete(vmKey)
  inflight?.abort.abort()
  const live = nodes.get(vmKey)
  nodes.delete(vmKey)
  if (live) killChild(live.child)
}

/**
 * 关掉所有执行节点(app 退出兜底)。幂等 —— before-quit 可能触发多次。
 *
 * 为什么要单独一个而不是让调用方遍历:退出路径上「有哪些活着」的真相只在这个模块里
 * (`registry` 那张 `remoteConnections` 只记**连过 ws 的**,一台刚起隧道还没拨 ws 的不在其中,
 * 漏掉它就是一条留在系统里的 ssh + 一个 VM 里的孤儿 node)。还在起的那些一起停,同一个理由。
 */
export function stopAllColimaNodes(): void {
  for (const vmKey of new Set([...nodes.keys(), ...starting.keys()])) stopColimaNode(vmKey)
}

// ── 搬项目文件(B5 / §5.2)────────────────────────────────────────────────────────────
//
// 这三条是这个文件里**唯一不需要执行节点**的能力:只要 ssh 通就行,不推 bundle、不起隧道、
// 不拨 ws。所以它们走 `runSsh`/`spawn('ssh')` 直连,**刻意不调 `ensureColimaNode()`** ——
// 为了搬一棵目录树去起一个 node 进程加一条 WebSocket,是纯浪费,而且会把「VM 在跑但节点起不来
// (比如 Claude 凭证没配)」这种情况错误地变成「搬不了文件」。
//
// tar 的参数、排除模式、远端命令串全部来自 `tree-migrate.ts` 的纯函数 —— 两端的 flag 必须成对
// 正确(bsdtar 认 `--no-mac-metadata`、GNU tar 不认),分在两个文件里写就会漂。

/** 数一数那台 VM 上某个目录里有什么(搬之前给人看的账)。null = 此刻问不出来,**不猜**。 */
export async function statColimaTree(harness: Harness, dir: string, exclude: readonly string[]): Promise<TreeStat | null> {
  try {
    const target = resolveColimaTarget(harness)
    const out = await runSsh(target, buildRemoteStatCommand(dir, exclude))
    return parseTreeStat(out)
  } catch {
    return null // ssh 起不来(VM 没跑 / 配置不对)—— 让调用方报「问不出来」,别画一个 0
  }
}

/**
 * 真搬:`in` = 本机 → VM,`out` = VM → 本机。**全程管道,宿主上一个临时文件都不落**
 * (归档文件落在宿主上最容易触发文件扫描,见 tree-migrate.ts 文件头)。
 *
 * 落地之后**重新数一遍目标端**当 `files`,而不是解析 `tar -v` 的输出:两种 tar 的 verbose 格式
 * 不一样,而结果账单必须能回答「哪些在新位置」—— 那个答案只有目标端自己知道。
 */
export async function moveColimaTree(
  harness: Harness,
  opts: { direction: 'in' | 'out'; localPath: string; remotePath: string; exclude: readonly string[] }
): Promise<TreeMoveReport> {
  const { direction, localPath, remotePath, exclude } = opts
  let target: ColimaTarget
  try {
    target = resolveColimaTarget(harness)
  } catch (e) {
    return { ok: false, files: 0, bytes: 0, error: (e as Error).message }
  }
  const ssh = baseSshArgs(target.sshConfig, target.host, { forwardAgent: target.forwardAgent })
  const r =
    direction === 'in'
      ? await spawnPipe(
          // 打包端是 mac 的 bsdtar ⇒ 带 --no-mac-metadata
          { cmd: 'tar', args: buildTarCreateArgs({ dir: localPath, exclude, bsd: true }) },
          { cmd: 'ssh', args: [...ssh, buildRemoteExtractCommand(remotePath)] }
        )
      : await spawnPipe(
          // 打包端是 VM 的 GNU tar ⇒ **不能**带 --no-mac-metadata(它会当场报 unrecognized option)
          { cmd: 'ssh', args: [...ssh, buildRemoteCreateCommand(remotePath, exclude)] },
          { cmd: 'tar', args: buildTarExtractArgs(localPath) },
          { mkdir: localPath }
        )
  if (!r.ok) {
    return {
      ok: false,
      files: 0,
      bytes: 0,
      error: `搬文件失败(${direction === 'in' ? '本机 → ' + harness.name : harness.name + ' → 本机'}):${r.error ?? '未知原因'}`,
      stderr: r.stderr
    }
  }
  // 重新数目标端。数不出来(ssh 又断了)也不推翻「搬成功了」—— tar 两端都退了 0 才走到这里。
  const after =
    direction === 'in'
      ? await statColimaTree(harness, remotePath, [])
      : await statLocalTree(localPath, [])
  return {
    ok: true,
    files: after?.files ?? 0,
    bytes: after?.bytes ?? 0,
    ...(r.stderr ? { stderr: r.stderr } : {})
  }
}

/**
 * 删掉 VM 上某个目录(搬完之后那颗独立的「删掉源目录」按钮)。
 *
 * ⚠️ 这是这个文件里唯一一条 `rm -rf`。三道闸:
 *  · 路径由 main 从「上一次搬的源」那份记忆里取,**渲染层给不了任意路径**(见 tree-migrate.ts);
 *  · 这里再挡一次明显危险的目标(根、`$HOME`、相对路径);
 *  · `shQuote` 包住 —— 一个没转义的空格就能把 `rm -rf /a b` 变成删两个东西。
 */
export async function removeColimaTree(harness: Harness, dir: string): Promise<{ ok: boolean; error?: string }> {
  const clean = dir.replace(/\/+$/, '')
  if (!clean.startsWith('/') || clean.split('/').filter(Boolean).length < 3) {
    // `/home/user/x` 是 3 段 —— 比这更浅的一律不删(`/`、`/home`、`/home/user` 全在此列)
    return { ok: false, error: `这个路径太靠上,不删:${dir}` }
  }
  try {
    const target = resolveColimaTarget(harness)
    await runSsh(target, `rm -rf ${shQuote(clean)}`)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: `删 ${dir} 失败:${(e as Error).message}` }
  }
}

/**
 * colima 对 {@link RemoteBackend} 的实现。P3-5(见 设计文档,
 * 2026-09-06):registry.ts 从这里挑出这一个对象,而不是分别 import 上面 9 个函数——纯粹是
 * 「registry 按 transport.kind 选后端」那道缝的落点,方法体全是**原样转发**,一行业务逻辑
 * 都没有(`rpc` 那条唯一多做的事是把 `remoteRpc` 原来在 registry.ts 里的 `opts.ifLive` 判断
 * 收进来——那本来就是"要不要连节点都不连就答"的调用时机判断,理应是后端自己的活,不是
 * registry 该替每种后端做一遍的事)。
 *
 * `connect` 是例外,它在机器起来之外还核两件**只关乎这一条引擎记录**的事:登没登 Claude、节点会不会跑
 * 这个引擎。不过关抛 {@link EngineRefusedError},机器和隧道原样留着给别的引擎用。
 */
export const colimaBackend: RemoteBackend = {
  connect: async (harness, opts = {}) => {
    // 登录**先问**:没登的话,这条记录等部署 + 起节点等上十几秒,换来的还是同一句「去登录」。
    if (opts.claudeLogin) {
      const problem = await claudeLoginProblem(resolveColimaTarget(harness))
      if (problem) throw new EngineRefusedError(problem) // 人话 + 修法,原样进对话(见 describeCredentialProbe)
    }
    const { url, token, localPort, runtimes } = await ensureColimaNode(harness)
    const problem = engineMissingOnNode(harness.runtime, runtimes)
    if (problem) throw new EngineRefusedError(problem)
    return { url, token, localPort }
  },
  cwdRoot: (vmKey) => colimaCwdRoot(vmKey),
  rpc: async (harness, req, timeoutMs, opts = {}) => {
    // 「不许为了这一条把一台 VM 叫起来」——colimaRpc 开头就是 ensureColimaNode,而那条路在
    // 引擎没起来时要白等 pollHealth 那 12 秒(理由和代价的完整版在上面 downUntil 的注释)。
    if (opts.ifLive && !hasLiveColimaNode(resolveColimaTarget(harness).vmKey)) return null
    return colimaRpc(harness, req, timeoutMs)
  },
  listDir: (harness, dir) => listColimaDir(harness, dir),
  fileFetch: (harness, root, rel, range) => colimaFileFetch(harness, root, rel, range),
  moveTree: (harness, opts) => moveColimaTree(harness, opts),
  removeTree: (harness, dir) => removeColimaTree(harness, dir),
  statTree: (harness, dir, exclude) => statColimaTree(harness, dir, exclude),
  stop: (vmKey) => stopColimaNode(vmKey)
}

/**
 * 节点报的那份引擎名单里没有这一个 → 回一句给人看的话;有就回 null。
 * 不核的下场是**跑错引擎**:旧节点不认识开会话时带的引擎名,会照旧拿 Claude 去跑,而界面上写着别的。
 */
function engineMissingOnNode(runtime: HarnessRuntime, runtimes: readonly string[]): string | null {
  if (runtimes.includes(runtime)) return null
  return `这台机器上的节点程序还不会跑 ${engineLabel(runtime)},到 设置 → 连接 → 节点 里重装一次节点。`
}
