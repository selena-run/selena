import { afterEach, describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createHash } from 'crypto'

// colima-node 顶层 import electron(app.getAppPath)+ harness-secrets(也 import electron)。
// 纯函数不碰 app,但 import 阶段要有 electron —— 给最小桩(safeStorage 也补上,免 harness-secrets 挂)。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/repo' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

import {
  __setClaudeLoginProbeForTest,
  __setNodeStarterForTest,
  clearNodeCooldown,
  colimaBackend,
  colimaCwdRoot,
  ensureColimaNode,
  forgetClaudeLogin,
  hasLiveColimaNode,
  stopAllColimaNodes,
  stopColimaNode,
  baseSshArgs,
  buildTunnelSshArgs,
  buildRemoteNodeCommand,
  buildCredentialProbeCommand,
  buildSshConfigDeployCommand,
  bundleSearchPaths,
  coerceDirListing,
  describeCredentialProbe,
  describeReclaim,
  isStaleTunnelCommand,
  parseLsofPids,
  pickFreeLocalPort,
  reclaimLocalPort,
  parseCredentialProbe,
  classifySshFailure,
  describeVmDown,
  firstSshLine,
  sha256File,
  sshConfigFileContent,
  pollHealth,
  limaInstance,
  colimaSshConfig,
  colimaSshHost,
  resolveColimaTarget,
  NodePortBusyError
} from './colima-node'
import { EngineRefusedError } from './remote-backend'
import { HarnessConnectError } from './driver'
import type { ChildProcess } from 'child_process'
import type { Harness, HarnessRuntime } from '../../shared/harness'

/** 凭证探针那句「去哪儿登」用的坐标(测里固定一台,免得断言跟着环境变)。 */
const HINT = { sshConfig: '/cfg-b/ssh.config', host: 'lima-colima-b' }

/** 起成功的那份回包。`kill` 只记账 —— 单测里一次都不该真杀进程。 */
function startedNode(over: { runtimes?: string[]; localPort?: number; cwdRoot?: string } = {}) {
  const kill = vi.fn((_sig?: string) => true)
  const localPort = over.localPort ?? 8791
  return {
    child: { kill, pid: undefined, exitCode: null, signalCode: null } as unknown as ChildProcess,
    url: `ws://127.0.0.1:${localPort}/ws`,
    token: 't',
    localPort,
    cwdRoot: over.cwdRoot ?? '/work',
    runtimes: over.runtimes ?? ['claude-code', 'codex'],
    kill
  }
}

/** 同一台 VM 上的两条引擎记录:名字和引擎不同,transport 一字不差。 */
function pairOn(profile: string): { claude: Harness; codex: Harness; vmKey: string } {
  const row = (id: string, name: string, runtime: HarnessRuntime): Harness => ({
    id,
    name,
    runtime,
    location: 'remote',
    transport: { kind: 'colima', profile, localPort: 8791 }
  })
  return { claude: row('vm-claude', 'VM', 'claude-code'), codex: row('vm-codex', 'VM · Codex', 'codex'), vmKey: `colima:${profile}` }
}

describe('colima-node · ssh argv 组装', () => {
  it('baseSshArgs:独立连接(ControlMaster=no/ControlPath=none)+ BatchMode + 主机结尾', () => {
    const a = baseSshArgs('/cfg', 'lima-colima')
    expect(a).toEqual(['-F', '/cfg', '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', 'lima-colima'])
    // 独立连接是硬性:挂上 colima 共享 master 会拆不干净
    expect(a).toContain('ControlPath=none')
  })

  // ★ agent 转发**默认不开**。这一条钉的是「不说就没有」:`-A` 把宿主 ssh-agent 的 socket 递进
  //   VM,VM 里任何能读它的进程都能拿用户的 key 代签(§3.3.1 坑③)。默认值错了不会有任何症状,
  //   只是悄悄多送出去一份代签能力 —— 正是那种没测试就永远发现不了的位。
  it('★ baseSshArgs:-A 默认不加,只有显式要求才加,且加在主机之前', () => {
    expect(baseSshArgs('/cfg', 'h')).not.toContain('-A')
    expect(baseSshArgs('/cfg', 'h', { forwardAgent: false })).not.toContain('-A')
    const on = baseSshArgs('/cfg', 'h', { forwardAgent: true })
    expect(on).toContain('-A')
    expect(on.indexOf('-A')).toBeLessThan(on.indexOf('h')) // 选项在 host 之后就不是选项了
    expect(on[on.length - 1]).toBe('h')
  })

  it('buildTunnelSshArgs:含 -L 端口转发、转发失败即退、远端命令在主机之后', () => {
    const args = buildTunnelSshArgs({
      sshConfig: '/cfg',
      host: 'lima-colima',
      localPort: 8790,
      vmPort: 8790,
      remoteCommand: 'REMOTE'
    })
    expect(args).toContain('-L')
    expect(args).toContain('8790:127.0.0.1:8790') // mac 回环 ⇢ VM 回环
    expect(args).toContain('-tt') // 强制 PTY:SIGHUP 干净拆除的前提,没它远端 node 变孤儿
    expect(args).toContain('ExitOnForwardFailure=yes') // 本地口占用/隧道建不起 → ssh 立刻退
    expect(args).toContain('ServerAliveInterval=15') // VM 静默 → 探测到并断开触发重连
    // 远端命令必须是最后一个,且排在 host 之后
    expect(args[args.length - 1]).toBe('REMOTE')
    expect(args.indexOf('lima-colima')).toBe(args.length - 2)
    expect(args).not.toContain('-A') // 同 baseSshArgs:默认不转发
  })

  // 隧道这条尤其要紧:**节点里的 git 用的就是它**(SSH_AUTH_SOCK 由 sshd 为这条会话建、被 exec node
  // 继承)。`-A` 只加到一次性命令上、忘了加到隧道上,症状是「VM 里 ssh-add -l 列得出 key,可 agent
  // 自己 push 就是认证失败」—— 查不出来,因为两处 argv 在界面上从不并排出现。
  it('★ buildTunnelSshArgs:-A 要求时插在 -L 之前(选项必须早于 host)', () => {
    const args = buildTunnelSshArgs({ sshConfig: '/cfg', host: 'h', localPort: 8790, remoteCommand: 'R', forwardAgent: true })
    expect(args).toContain('-A')
    expect(args.indexOf('-A')).toBeLessThan(args.indexOf('-L'))
    expect(args[args.length - 1]).toBe('R')
  })
})

describe('colima-node · 远端启动命令', () => {
  it('令牌读 .token 文件(不进 argv)、节点绑 127.0.0.1、exec 顶替 shell', () => {
    const cmd = buildRemoteNodeCommand()
    expect(cmd).toContain('PATH="$HOME"/node/bin:"$PATH"') // 非交互 ssh 不 source rc,得显式补 node 目录
    expect(cmd).toContain('SELENA_NODE_TOKEN="$(cat .token)"') // 令牌走文件,ps 看不到
    expect(cmd).toContain('SELENA_NODE_HOST=127.0.0.1') // 只绑 VM 回环,靠隧道对 mac 可达
    expect(cmd).toContain('SELENA_NODE_PORT=8790')
    expect(cmd).toContain('SELENA_NODE_CWD_ROOT=')
    expect(cmd).toContain('exec node selena-harness-node.cjs') // exec:SIGHUP 直达 node
    expect(cmd.startsWith('cd "$HOME"/selena-node')).toBe(true)
  })

  // ★★ 凭据注入是**条件**的,而且条件的方向不能反 —— 这一条钉的就是那个方向(§3.4 / B4)。
  //
  // 为什么不能无条件注入 `CLAUDE_CODE_OAUTH_TOKEN`:env 和 `.credentials.json` 谁优先,我们**没有
  // 实测依据**。硬注入一把老的 `sk-ant-oat01` 万一压过了刚 `claude auth login` 拿到的好凭据,症状是
  // 「向导四步全绿、`claude auth status` 说 loggedIn,一说话就 Not logged in」—— 两个都对着的诊断,
  // 谁也想不到去怀疑 env。所以:`.credentials.json` 在就一个字节都不注入,两种优先级下都对。
  it('★ credentials.json 在就不注入 env,只有它不在、老 token 在时才注入', () => {
    const cmd = buildRemoteNodeCommand()
    expect(cmd).toContain('if [ ! -s "$HOME"/.claude/.credentials.json ] && [ -s "$HOME"/.claude/.oauth-token ]; then')
    expect(cmd).toContain('export CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME"/.claude/.oauth-token)"')
    // ⛔ 「赋值前缀 + exec」那种写法是**错的**:shell 在参数展开**之前**就解析完赋值前缀,
    //    `${OAT:+FOO="$OAT"} exec node …` 展开出来的东西不会被重新当成赋值,而是被当成命令名。
    expect(cmd).not.toContain('${OAT:+')
    // 条件那句必须排在 exec 之前(排后面就永远跑不到)
    expect(cmd.indexOf('CLAUDE_CODE_OAUTH_TOKEN')).toBeLessThan(cmd.indexOf('exec node'))
  })

  it('自定义端口/目录能透传', () => {
    const cmd = buildRemoteNodeCommand({ vmDir: 'other', bundle: 'x.cjs', vmPort: 9999, cwdRoot: '/root' })
    expect(cmd).toContain('cd "$HOME"/other')
    expect(cmd).toContain('SELENA_NODE_PORT=9999')
    expect(cmd).toContain('SELENA_NODE_CWD_ROOT=/root')
    expect(cmd).toContain('exec node x.cjs')
  })
})

describe('colima-node · sha256File(部署幂等的依据)', () => {
  it('算出的 hash 与标准 sha256 一致', () => {
    const dir = mkdtempSync(join(tmpdir(), 'selena-colima-node-'))
    const f = join(dir, 'bundle.cjs')
    const body = 'console.log("hi")\n'
    writeFileSync(f, body)
    const expected = createHash('sha256').update(Buffer.from(body)).digest('hex')
    expect(sha256File(f)).toBe(expected)
  })
})

describe('colima-node · pollHealth', () => {
  const noSleep = (): Promise<void> => Promise.resolve()

  it('前几次连不上、之后 200 → true,且不超过应有尝试数', async () => {
    let calls = 0
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      attempts: 10,
      sleep: noSleep,
      fetchImpl: async () => {
        calls++
        if (calls < 3) throw new Error('ECONNREFUSED') // 隧道起了但 node 还没 listen
        return { ok: true }
      }
    })
    expect(r.ok).toBe(true)
    expect(calls).toBe(3)
  })

  it('始终连不上 → false,尝试满 attempts 次', async () => {
    let calls = 0
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      attempts: 5,
      sleep: noSleep,
      fetchImpl: async () => {
        calls++
        throw new Error('ECONNREFUSED')
      }
    })
    expect(r.ok).toBe(false)
    expect(calls).toBe(5)
  })

  it('拿到非 200(res.ok=false)也继续等,不误判成就绪', async () => {
    let calls = 0
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      attempts: 4,
      sleep: noSleep,
      fetchImpl: async () => {
        calls++
        return { ok: false } // 比如 502:隧道在、节点半死
      }
    })
    expect(r.ok).toBe(false)
    expect(calls).toBe(4)
  })

  // ── 沙箱根:控制面切引擎时唯一的来源 ─────────────────────────────────────────
  //
  // 为什么读得到很重要:切引擎要把项目 dir 落进这个根里。读不到时**不能**猜一个
  // (VM 用户名、家目录形状都不该由 mac 侧推),只能拒绝改绑定 —— 所以下面三条把
  // 「拿到了」「body 里没有」「body 不是 JSON」分清楚,而它们都不影响 `ok`。

  it('★ health 的 body 带 cwdRoot → 解析出来给控制面', async () => {
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      sleep: noSleep,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, cwdRoot: '/home/vm-user/selena-node/work' }) })
    })
    expect(r).toEqual({ ok: true, cwdRoot: '/home/vm-user/selena-node/work', imposter: null, runtimes: ['claude-code'] })
  })

  it('body 里没有 cwdRoot(或不是绝对路径)→ 节点仍算就绪,根记 null', async () => {
    const bare = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      sleep: noSleep,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) })
    })
    expect(bare).toEqual({ ok: true, cwdRoot: null, imposter: null, runtimes: ['claude-code'] })
    // 相对路径是坏值,不给下游一个半信半疑的根
    const rel = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      sleep: noSleep,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, cwdRoot: 'selena-node/work' }) })
    })
    expect(rel).toEqual({ ok: true, cwdRoot: null, imposter: null, runtimes: ['claude-code'] })
  })

  it('body 不是 JSON(json() 抛)→ 不把整次 health 判失败', async () => {
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      sleep: noSleep,
      fetchImpl: async () => ({
        ok: true,
        json: async () => {
          throw new Error('Unexpected token')
        }
      })
    })
    expect(r).toEqual({ ok: true, cwdRoot: null, imposter: null, runtimes: ['claude-code'] })
  })

  // ── 身份牌:「端口上应答的,是不是我刚起的那个进程」──────────────────────────
  //
  // ★ 这一组钉的是**推演出来、尚未在真机上观察到**的一条路:mac 的 8790 还被上一条没死透的
  //   ssh 占着 ⇒ 新 ssh 因 `ExitOnForwardFailure=yes` 立刻退,而 health 打的 127.0.0.1:8790
  //   走的是旧那条隧道 ⇒ 200、`cwdRoot` 还一模一样(同一台 harness 的常量)⇒ 控制面认为
  //   "就绪了",实际连的是旧节点、跑的是**旧代码**,还看不出任何异常。
  //   `harness-degrade.ts` 那句「最坏的失效不是起不来,是起在了别的地方」的又一种形状。
  //   ⚠️ 别把这段读成事故复盘 —— 没有实例;它是 `cwdRoot` 认不出实例身份这一事实的直接推论。

  it('★ 身份牌对得上 → 就绪', async () => {
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      sleep: noSleep,
      expectInstanceId: 'mine-1',
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, cwdRoot: '/work', instanceId: 'mine-1' }) })
    })
    expect(r).toEqual({ ok: true, cwdRoot: '/work', imposter: null, runtimes: ['claude-code'] })
  })

  it('★ 应答的是别人的节点 → 不算就绪,并把"是谁"带出来', async () => {
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      attempts: 2,
      sleep: noSleep,
      expectInstanceId: 'mine-1',
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, cwdRoot: '/work', instanceId: 'someone' }) })
    })
    expect(r.ok).toBe(false)
    // 没有这一格,错误信息只能说"没就绪",人会去查隧道和防火墙 —— 而原因在端口上蹲着的那位。
    expect(r.imposter).toContain('someone')
  })

  it('★ 应答的是不报身份牌的旧版本节点 → 同样不算就绪', async () => {
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      attempts: 2,
      sleep: noSleep,
      expectInstanceId: 'mine-1',
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, cwdRoot: '/work' }) })
    })
    expect(r.ok).toBe(false)
    expect(r.imposter).toContain('旧版本')
  })

  // ── 这份节点程序会跑哪些引擎 ──
  // 缺席**不是**「不知道」:不报这一格的只有还没有它的旧节点,而旧 bundle 里只有 Claude。
  it('★ runtimes:报了就照报的来(坏项滤掉),没报 / 不是数组 → 只会跑 Claude', async () => {
    const ask = async (body: Record<string, unknown>) =>
      (
        await pollHealth({
          healthUrl: 'http://127.0.0.1:8790/health',
          sleep: noSleep,
          fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, ...body }) })
        })
      ).runtimes
    expect(await ask({ runtimes: ['claude-code', 'codex', 42, null] })).toEqual(['claude-code', 'codex'])
    expect(await ask({ runtimes: [] })).toEqual([]) // 明说一个都不会,就别替它补一个
    expect(await ask({})).toEqual(['claude-code'])
    expect(await ask({ runtimes: 'codex' })).toEqual(['claude-code'])
  })

  // 不传 expectInstanceId = 不校验。旧调用点(和手工探活)照常工作,不会因为这格新字段全盘拒绝。
  it('没要求校验时,身份牌是什么都不影响就绪判定', async () => {
    const r = await pollHealth({
      healthUrl: 'http://127.0.0.1:8790/health',
      sleep: noSleep,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, cwdRoot: '/work', instanceId: 'whoever' }) })
    })
    expect(r).toEqual({ ok: true, cwdRoot: '/work', imposter: null, runtimes: ['claude-code'] })
  })
})

// ── A1:bundle 在打包后也找得到 ──────────────────────────────────────────────────
//
// 这一条钉的是 2026-08-23 查出来的那个洞:装好的 Selena.app 里**一个 harness 字都没有**
// (`find /Applications/Selena.app -iname '*harness*'` 空、`grep -c colima out/main/*.js` 全 0),
// 因为 `dist/harness-node` 既不在 `files` 也不在 `extraResources` 里。所以用户之前试 colima
// 用的只能是 dev 模式。修法是 extraResources → Contents/Resources/harness-node/,这里锁落点。
describe('colima-node · bundle 找得到(A1 打包链)', () => {
  it('dev:仓库根下的 dist/harness-node 排第一', () => {
    const paths = bundleSearchPaths({ appPath: '/repo', resourcesPath: '/repo/node_modules/electron/dist/…/Resources', packaged: false })
    expect(paths[0]).toBe('/repo/dist/harness-node/selena-harness-node.cjs')
  })

  it('★ 打包后:Contents/Resources/harness-node 排第一(= extraResources 的落点)', () => {
    const paths = bundleSearchPaths({
      appPath: '/Applications/Selena.app/Contents/Resources/app',
      resourcesPath: '/Applications/Selena.app/Contents/Resources',
      packaged: true
    })
    expect(paths[0]).toBe('/Applications/Selena.app/Contents/Resources/harness-node/selena-harness-node.cjs')
  })

  // 两种形态混着出现是常事(同一台机上既跑 dev 又装了 .app),所以两条都留着 —— 顺序变、集合不变。
  it('两种形态下候选集合相同,只是顺序对调', () => {
    const arg = { appPath: '/a', resourcesPath: '/b' }
    const dev = bundleSearchPaths({ ...arg, packaged: false })
    const packed = bundleSearchPaths({ ...arg, packaged: true })
    expect(dev).toHaveLength(2)
    expect([...dev].reverse()).toEqual(packed)
  })

  it('bundle 名可覆写(给别的执行节点形态留口)', () => {
    expect(bundleSearchPaths({ appPath: '/a', resourcesPath: '/b', packaged: false, bundle: 'x.cjs' })[0]).toBe('/a/dist/harness-node/x.cjs')
  })
})

// ── A2:VM 内 Claude 凭证自检 ────────────────────────────────────────────────────
//
// 为什么值得一条专门的探针:远端启动命令里 `CLAUDE_CODE_OAUTH_TOKEN="$(cat …)"` 在文件不存在时
// **不会**让启动失败 —— 变量取空串,节点起、health 200、隧道通,坏在之后每一轮都认证失败,
// 而那个错要穿过 ssh→ws→翻译层才到人眼前。所以要在起节点前问一句、拒得干脆。
describe('colima-node · VM 凭证自检(A2)', () => {
  it('探针只输出一行五形态,且**不回显凭证内容**', () => {
    const cmd = buildCredentialProbeCommand()
    expect(cmd).toContain('"$HOME"/.claude/.credentials.json')
    expect(cmd).toContain('"$HOME"/.claude/.oauth-token')
    for (const s of ['echo missing', 'echo empty', 'echo empty-login', 'echo "login ', 'echo "token ']) {
      expect(cmd).toContain(s)
    }
    expect(cmd).toContain('wc -c') // 字节数够判空,而且泄露不了什么
    expect(cmd).not.toContain('cat "$c"') // ⛔ 凭证内容一旦进 stdout 就落进日志/回滚缓冲
    expect(cmd).not.toContain('cat "$t"')
  })

  // ★ 探针的五个分支顺序 = 优先级,必须和 buildRemoteNodeCommand 里那个 `if` **同向**。
  //   反了的下场不是崩,是一句自相矛盾的诊断:「自检说走 token 那条」而启动时走了 login 那条。
  it('★ 探针的优先级顺序:credentials.json 先于 oauth-token', () => {
    const cmd = buildCredentialProbeCommand()
    expect(cmd.indexOf('echo "login ')).toBeLessThan(cmd.indexOf('echo "token '))
    // 「非空」判在「存在」判之前 —— 反了就永远报 empty(空文件也满足 -f)
    expect(cmd.indexOf('[ -s "$c" ]')).toBeLessThan(cmd.indexOf('[ -f "$c" ]'))
    expect(cmd.indexOf('[ -s "$t" ]')).toBeLessThan(cmd.indexOf('[ -f "$t" ]'))
    // 路径可覆写(测里注入假路径)
    expect(buildCredentialProbeCommand({ credentialsPath: '/x/c', tokenPath: '/x/t' })).toContain('c=/x/c; t=/x/t;')
  })

  it('parseCredentialProbe:五形态各归各位,读不懂的记 unknown 并留原文', () => {
    expect(parseCredentialProbe('login 412')).toEqual({ kind: 'login', bytes: 412, raw: 'login 412' })
    expect(parseCredentialProbe('token 108\n')).toEqual({ kind: 'token', bytes: 108, raw: 'token 108' })
    expect(parseCredentialProbe('empty-login')).toEqual({ kind: 'empty-login', bytes: null, raw: 'empty-login' })
    expect(parseCredentialProbe('empty')).toEqual({ kind: 'empty', bytes: null, raw: 'empty' })
    expect(parseCredentialProbe('missing')).toEqual({ kind: 'missing', bytes: null, raw: 'missing' })
    expect(parseCredentialProbe('bash: syntax error').kind).toBe('unknown')
    // ssh 常在正文前塞 banner / Warning:判据取**最后一行**
    expect(parseCredentialProbe('Warning: Permanently added …\nlogin 412').kind).toBe('login')
  })

  it('凭证正常(百来字节)→ null,即放行 —— 两条路都算正常', () => {
    expect(describeCredentialProbe('login 412', HINT)).toBeNull()
    expect(describeCredentialProbe('token 108', HINT)).toBeNull()
    expect(describeCredentialProbe('token 108\n', HINT)).toBeNull()
  })

  it('★ 文件不在 / 是空的 → 拒,且说清去**哪一台** VM 里敲什么', () => {
    for (const raw of ['missing', 'empty', 'empty-login']) {
      const msg = describeCredentialProbe(raw, HINT)
      expect(msg).toBeTruthy()
      // 修法首推向导(它把 URL 递出来、把 code 递回去),手工那条 `claude auth login` 留着兜底 ——
      // 向导起不来的时候人还得有路走。⛔ 不再指 `claude setup-token`:那条拿到的是不会自动续期的
      // 长期令牌,过期时的症状(说话就 Not logged in)和"没登录"长得一样。
      expect(msg).toContain('向导')
      expect(msg).toContain('claude auth login')
      // ★ 多台引擎之后:这句必须指向出问题的那台。糊上默认那台的坐标,人照着敲就登错机器,
      //   登完毛病还在。
      expect(msg).toContain('lima-colima-b')
      expect(msg).toContain('/cfg-b/ssh.config')
    }
    // ★ 三档必须说**不一样**的话。钉的是这个区分,不是某个具体措辞 —— 文案精简过一轮
    //   (2026-08-25),锚点换成各档独有的那个词。
    expect(describeCredentialProbe('missing', HINT)).toContain('没有 Claude 凭据')
    expect(describeCredentialProbe('empty', HINT)).toContain('.oauth-token 是空文件')
    // 空的 credentials.json 是「授权中途断了」的独有痕迹,和"从没登过"分开说
    expect(describeCredentialProbe('empty-login', HINT)).toContain('上次授权没走完')
  })

  it('文件在但小得不像令牌(占位符/空行)→ 拒,并把字节数和**是哪个文件**说出来', () => {
    expect(describeCredentialProbe('token 3', HINT)).toContain('3 字节')
    expect(describeCredentialProbe('token 3', HINT)).toContain('.oauth-token')
    expect(describeCredentialProbe('login 5', HINT)).toContain('.credentials.json')
  })

  // 探针的输出形状变了 / ssh 吐了别的东西 —— fail closed:不认识就不放行,别猜。
  it('看不懂的输出 → 拒(fail closed),并声明什么都没动', () => {
    const msg = describeCredentialProbe('bash: line 1: syntax error', HINT)
    expect(msg).toContain('问不出')
    // ★ 这半句是 fail closed 的**声明**,不是客套:探针看不懂时人最想知道的是"那你动了没"。
    //   别精简成只剩「问不出」。
    expect(msg).toContain('这条没连')
    // 同一台 VM 上别的引擎记录可能正连着,节点是起着的。
    expect(msg).not.toContain('没起节点')
  })
})

// ── §3.3.1 坑②:算法兼容行进 VM ────────────────────────────────────────────────
//
// `~/.ssh/config` 的 per-host 配置**不跟着 agent 转发走**。宿主上那行 `PubkeyAcceptedAlgorithms
// +ssh-rsa`(说明用户遇到过只认 SHA-1 的服务端)在 VM 里不存在 ⇒ agent 转发通了、key 也列得出,
// push 照样被拒。所以要把那几行推进去。
describe('colima-node · sshConfigLines 推进 VM', () => {
  it('sshConfigFileContent:空也出内容(带「别手改」的头),有行则挂在 Host * 下', () => {
    const empty = sshConfigFileContent([])
    expect(empty).toContain('Selena')
    expect(empty).not.toContain('Host *') // 一行都没有时不留空的 Host 块
    const one = sshConfigFileContent(['PubkeyAcceptedAlgorithms +ssh-rsa'])
    expect(one).toContain('Host *') // 转发进来的 key 要对所有目标生效
    expect(one).toContain('  PubkeyAcceptedAlgorithms +ssh-rsa') // 缩进是 ssh_config 的块语义
  })

  it('★ 部署命令:内容走 stdin(不进 argv)、Include 只加一次、且加在文件最前面', () => {
    const cmd = buildSshConfigDeployCommand()
    expect(cmd).toContain('cat > "$HOME"/.ssh/selena.conf') // 从 stdin 读 —— 行内容不进 argv/ps
    expect(cmd).toContain('umask 077') // 私密目录/文件权限
    expect(cmd).toContain('chmod 700 "$HOME"/.ssh')
    expect(cmd).toContain("grep -qxF 'Include ~/.ssh/selena.conf'") // 幂等:已有就不再加
    // ssh_config 是 first-obtained-value-wins ⇒ 我们的行必须在最前面才赢得了用户自己写的。
    // `cat - "$f"` 就是"新行在前、旧内容在后";写成 `>>` 追加的话这行永远赢不了,
    // 而症状是「配了兼容行还是连不上」—— 文件里明明有那一行。
    expect(cmd).toContain('cat - "$f"')
    expect(cmd).not.toContain('>> "$f"')
  })
})

// ── /ls 回包的入站校验(H4i)────────────────────────────────────────────────────
//
// 这是一道**入站边界**:回包来自 VM 里那个进程,和手机那条一样按 UNTRUSTED 待。它的价值全在
// 「宁可回 null 也不补默认值」—— 补出来的那一页会被界面当真画出来,人照着它选目录、去撞沙箱闸。
//
// 变异验证:把 `o['truncated'] === true` 改成 `!!o['truncated']` → 「字符串 'false' 不算真」变红。
describe('colima-node · coerceDirListing(/ls 回包是 UNTRUSTED)', () => {
  const good = { ok: true, root: '/w', dir: '/w/p', parent: '/w', dirs: ['a', 'b'], truncated: false }

  it('形状齐全 → 收窄成 HarnessDirListing(ok 这类多余字段不带出来)', () => {
    expect(coerceDirListing(good)).toEqual({ root: '/w', dir: '/w/p', parent: '/w', dirs: ['a', 'b'], truncated: false })
  })

  it('parent 可以是 null(那是「已经在根上」)', () => {
    expect(coerceDirListing({ ...good, parent: null })?.parent).toBeNull()
  })

  it('root/dir/parent 不是绝对路径、或 dirs 不是数组 → null,不补默认值', () => {
    expect(coerceDirListing({ ...good, root: 'w' })).toBeNull()
    expect(coerceDirListing({ ...good, dir: 42 })).toBeNull()
    expect(coerceDirListing({ ...good, parent: 'w' })).toBeNull()
    expect(coerceDirListing({ ...good, dirs: 'a,b' })).toBeNull()
    expect(coerceDirListing(null)).toBeNull()
    expect(coerceDirListing('nope')).toBeNull()
  })

  it('dirs 里的非字符串被过滤掉(整条不作废 —— 目录名坏一个不该毁掉这一页)', () => {
    expect(coerceDirListing({ ...good, dirs: ['a', 42, null, 'b'] })?.dirs).toEqual(['a', 'b'])
  })

  it("★ truncated 只认 true —— 字符串 'false' 是 truthy,一错「被截断了」这件事就悄悄反了", () => {
    expect(coerceDirListing({ ...good, truncated: 'false' })?.truncated).toBe(false)
    expect(coerceDirListing({ ...good, truncated: 1 })?.truncated).toBe(false)
    expect(coerceDirListing({ ...good, truncated: true })?.truncated).toBe(true)
  })
})

// ── B2:「哪台 VM」的解析 ───────────────────────────────────────────────────────
//
// 这一组钉的是**实证**出来的命名公式(colima 0.10.3 / lima 2.2.0):
//   $ colima ssh-config -p selena-b
//   fatal … open /Users/zhangsan/.colima/_lima/colima-selena-b/ssh.config: no such file
// 即 default 那台的 lima 实例名就叫 `colima`(没有 -default 后缀,历史包袱),其余是 `colima-<profile>`;
// host 别名是 lima 的固定格式 `lima-<实例名>`。
//
// 变异验证:把 `profile === 'default'` 那个分支删掉(一律 `colima-${profile}`)→ 第一条变红。
// 那一位错了的症状是默认那台**连不上**(ssh 拿不到配置文件),不是连错机器 —— 这一点上它是安全的。
describe('colima-node · profile → ssh 坐标(B2 多实例)', () => {
  it('★ default 的 lima 实例名不带后缀,其余是 colima-<profile>', () => {
    expect(limaInstance('default')).toBe('colima')
    expect(limaInstance('selena-b')).toBe('colima-selena-b')
  })

  it('ssh 配置用 lima 那份 per-instance 的,不是 colima 全局那份', () => {
    expect(colimaSshConfig('default')).toMatch(/\.colima\/_lima\/colima\/ssh\.config$/)
    expect(colimaSshConfig('selena-b')).toMatch(/\.colima\/_lima\/colima-selena-b\/ssh\.config$/)
    // ⛔ ~/.colima/ssh_config 全局只一份、Host 一律叫 colima(多 profile 分不出谁是谁),
    //    而且文件头自己写着「重启即丢」。
    expect(colimaSshConfig('default')).not.toMatch(/\.colima\/ssh_config$/)
  })

  it('host 别名 = lima-<实例名>', () => {
    expect(colimaSshHost('default')).toBe('lima-colima')
    expect(colimaSshHost('selena-b')).toBe('lima-colima-selena-b')
  })

  it('一条记录 → 一组坐标(端口来自 transport,不是常量)', () => {
    const h: Harness = {
      id: 'vm-b',
      name: 'VM B',
      runtime: 'claude-code',
      location: 'remote',
      transport: { kind: 'colima', profile: 'selena-b', localPort: 8791 }
    }
    expect(resolveColimaTarget(h)).toEqual({
      id: 'vm-b',
      vmKey: 'colima:selena-b',
      sshConfig: colimaSshConfig('selena-b'),
      host: 'lima-colima-selena-b',
      localPort: 8791,
      forwardAgent: false, // 没配 git ⇒ 不转发。默认值见 ColimaTarget.forwardAgent
      sshConfigLines: []
    })
  })

  // ★ git 三档 → 转发位。三条路的失败模式完全不同,所以是三档而不是一个开关:
  //   agent 要转 socket;token 走 env + 一次性 credential.helper(不需要 socket);none 什么都不给。
  it('★ 只有 git.mode === "agent" 才转发 agent;token/none 都不转', () => {
    const base: Harness = {
      id: 'vm-b',
      name: 'VM B',
      runtime: 'claude-code',
      location: 'remote',
      transport: { kind: 'colima', profile: 'selena-b', localPort: 8791 }
    }
    expect(resolveColimaTarget({ ...base, git: { mode: 'agent' } }).forwardAgent).toBe(true)
    expect(resolveColimaTarget({ ...base, git: { mode: 'token' } }).forwardAgent).toBe(false)
    expect(resolveColimaTarget({ ...base, git: { mode: 'none' } }).forwardAgent).toBe(false)
    // 算法兼容行原样带过去 —— ⛔ 这里**不过滤** IdentityFile(由 UI 那一格拦)。真有人手工塞进来,
    // 让它照写、报错照报,比悄悄吞掉一行更好排查。
    expect(resolveColimaTarget({ ...base, git: { mode: 'agent', sshConfigLines: ['PubkeyAcceptedAlgorithms +ssh-rsa'] } }).sshConfigLines).toEqual([
      'PubkeyAcceptedAlgorithms +ssh-rsa'
    ])
  })

  it('没 transport / 是 ssh 承载 → 抛,不拿默认那台顶上', () => {
    const base: Harness = { id: 'x', name: 'X', runtime: 'claude-code', location: 'remote' }
    expect(() => resolveColimaTarget(base)).toThrow(/transport/)
    // ssh 的机械部分一样,缺的是「谁在那台机器上装 node 和凭证」—— 连得上然后炸 not found,
    // 不如在这里说清楚。
    expect(() => resolveColimaTarget({ ...base, transport: { kind: 'ssh', host: 'h', localPort: 8792 } })).toThrow(/colima/)
  })
})

// ── 端口自愈:踢掉上一个 Selena 实例留下的孤儿隧道 ─────────────────────────────────
//
// 背景(2026-08-26 真机踩到的):Selena 主进程没走 before-quit 就没了(崩溃/强杀),那条
// `ssh -L 8888:…` 被 launchd 收养成孤儿继续占着端口。下次启动新 ssh 因 ExitOnForwardFailure
// 静默自杀,而 health 打到的是旧隧道 ⇒ 「instanceId 对不上」。macOS 没有内核级的父死子死,
// 所以唯一能覆盖崩溃这条路的修法是启动时自愈 —— 这一节钉的就是「杀得准、且不杀错」。

describe('colima-node · 孤儿隧道的判据(isStaleTunnelCommand)', () => {
  /** 真机上抓到的那条(2026-08-26,PPID=1 的孤儿),截到判据用得着的部分。 */
  const REAL =
    'ssh -F /Users/zhangsan/.colima/_lima/colima-stable/ssh.config -tt -o BatchMode=yes ' +
    '-o ControlMaster=no -o ControlPath=none -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 ' +
    '-o ServerAliveCountMax=3 -L 8888:127.0.0.1:8790 lima-colima-stable cd "$HOME"/selena-node || exit 1; ' +
    'export PATH="$HOME"/node/bin:"$PATH"; exec node selena-harness-node.cjs'

  it('认得出真机上那条孤儿隧道', () => {
    expect(isStaleTunnelCommand(REAL, 8888)).toBe(true)
  })

  // ★ 这一条是整节的重点。判据宁严勿宽的理由是**代价不对称**:漏判只是退回到「报错让人手工处理」,
  //   误判是把用户自己开的一条 ssh 静默杀掉 —— 那种连接中断他完全无从解释。
  it('★ 用户自己开的 ssh -L(同一个端口)绝不能杀 —— 没有 bundle 名就不是我们的', () => {
    expect(isStaleTunnelCommand('ssh -L 8888:127.0.0.1:8790 someserver', 8888)).toBe(false)
    expect(isStaleTunnelCommand('ssh -N -L 8888:127.0.0.1:8790 jumphost', 8888)).toBe(false)
  })

  it('端口/VM 口对不上不算(哪怕命令行长得一模一样)', () => {
    expect(isStaleTunnelCommand(REAL, 8889)).toBe(false) // 本地口不同 = 另一台引擎的隧道
    expect(isStaleTunnelCommand(REAL, 8888, 8791)).toBe(false) // VM 口不同
  })

  it('可执行文件必须真是 ssh —— sshd / ssh-agent 这类前缀相同的排掉', () => {
    expect(isStaleTunnelCommand(REAL.replace(/^ssh /, 'sshd '), 8888)).toBe(false)
    expect(isStaleTunnelCommand(REAL.replace(/^ssh /, 'ssh-agent '), 8888)).toBe(false)
    // 带路径的照认(有人把 ssh 装在别处)
    expect(isStaleTunnelCommand(`/opt/homebrew/bin/${REAL}`, 8888)).toBe(true)
  })
})

describe('colima-node · lsof pid 解析(parseLsofPids)', () => {
  it('一行一个、去重', () => {
    expect(parseLsofPids('62360\n62360\n70001\n')).toEqual([62360, 70001])
  })

  // ★ `Number('')` 是 **0**,而 POSIX 里 `kill(0, sig)` 是「杀整个进程组」—— 会连 Selena 自己
  //   一起带走。0 和 1(launchd)必须在成为 kill 参数之前就被挡掉,不能指望调用方记得。
  it('★ 空行/非数字/0/1 全部挡掉(kill(0) = 杀整个进程组)', () => {
    expect(parseLsofPids('\n\n')).toEqual([])
    expect(parseLsofPids('0\n1\n-1\nabc\n')).toEqual([])
    expect(parseLsofPids('0\n62360\n')).toEqual([62360])
  })
})

describe('colima-node · 端口自愈(reclaimLocalPort)', () => {
  const REAL =
    'ssh -F /cfg -tt -o ExitOnForwardFailure=yes -L 8888:127.0.0.1:8790 lima-colima-stable ' +
    'cd "$HOME"/selena-node || exit 1; exec node selena-harness-node.cjs'

  /** 一套注入桩:端口上有谁、每个 pid 的 argv 是什么;kill 只记账不真杀。 */
  function harness(opts: { pids: number[]; cmd: (pid: number) => string; freeAfterKill?: boolean }) {
    const killed: number[] = []
    let alive = [...opts.pids]
    return {
      killed,
      args: {
        localPort: 8888,
        listPids: async () => [...alive],
        describePid: async (pid: number) => opts.cmd(pid),
        kill: (pid: number) => {
          killed.push(pid)
          if (opts.freeAfterKill !== false) alive = alive.filter((p) => p !== pid)
        },
        sleep: async () => {},
        waitAttempts: 3
      }
    }
  }

  it('端口空着 → 什么都不做', async () => {
    const h = harness({ pids: [], cmd: () => '' })
    expect(await reclaimLocalPort(h.args)).toEqual({ killed: [], owned: [], foreign: [], stillTaken: false })
  })

  it('孤儿隧道 → 杀掉,并等到端口真释放才返回', async () => {
    const h = harness({ pids: [62360], cmd: () => REAL })
    const r = await reclaimLocalPort(h.args)
    expect(r.killed).toEqual([62360])
    expect(r.stillTaken).toBe(false)
    expect(h.killed).toEqual([62360])
  })

  // ★ 免杀名单。这条路正常走不到(harness-store 的 portTakenBy 在建/改引擎时就拦了同端口),
  //   但"正常走不到"和"永远走不到"之间隔着一次重构 —— 而杀错的后果是把另一台引擎上**正在跑的
  //   会话**掐断,且毛病下一秒就复现(它会自己重连回来)。
  it('★ 本进程正在管的那条隧道:一个字都不动,回 owned', async () => {
    const h = harness({ pids: [62360], cmd: () => REAL })
    const r = await reclaimLocalPort({ ...h.args, ownedPids: [62360] })
    expect(r.owned).toEqual([62360])
    expect(r.killed).toEqual([])
    expect(h.killed).toEqual([]) // 真的一刀都没发
  })

  it('别人的进程 → 不碰,原样记下来给人看(argv 截断,免得淹掉结论)', async () => {
    const long = 'nc -l 8888 ' + 'x'.repeat(300)
    const h = harness({ pids: [999], cmd: () => long })
    const r = await reclaimLocalPort(h.args)
    expect(r.killed).toEqual([])
    expect(r.foreign).toEqual([{ pid: 999, command: long.slice(0, 120) }])
    expect(h.killed).toEqual([])
  })

  // ★ 杀了但端口没释放,必须**如实报告**。谎称自愈成功的下场是上层照常起 ssh,撞一次
  //   ExitOnForwardFailure,然后报一句和自愈完全无关的错。
  it('★ 杀不动时 stillTaken=true,不假装成功', async () => {
    const h = harness({ pids: [62360], cmd: () => REAL, freeAfterKill: false })
    const r = await reclaimLocalPort(h.args)
    expect(r.killed).toEqual([62360])
    expect(r.stillTaken).toBe(true)
  })

  it('混着来:孤儿杀掉、自己的放过、别人的留证据', async () => {
    const h = harness({
      pids: [111, 222, 333],
      cmd: (pid) => (pid === 333 ? 'redis-server *:8888' : REAL)
    })
    const r = await reclaimLocalPort({ ...h.args, ownedPids: [222] })
    expect(r.killed).toEqual([111])
    expect(r.owned).toEqual([222])
    expect(r.foreign.map((f) => f.pid)).toEqual([333])
  })
})

describe('colima-node · 自愈之后仍失败时的说法(describeReclaim)', () => {
  const empty = { killed: [], owned: [], foreign: [], stillTaken: false }

  // ★ 老文案里那句「可能是上一个 Selena 的 ssh 没死透,去 lsof 查一下」现在**必须消失** ——
  //   那条路已经自动试过了,再让人去查,他会查到一个干净的端口然后更糊涂(这正是 2026-08-26
  //   那次排查绕远路的原因)。
  it('★ 端口自愈时是干净的 → 把矛头指向 VM 那头,不再让人查 mac 的 lsof', () => {
    const s = describeReclaim(empty, 8888)
    expect(s).toMatch(/VM/)
    expect(s).toMatch(/pgrep/)
    expect(s).not.toMatch(/上一个 Selena/)
  })

  it('两台 VM 撞端口 → 指向设置页那一格,并说明为什么不自动杀', () => {
    const s = describeReclaim({ ...empty, owned: [62360] }, 8888)
    // 同一台 VM 上的几条引擎记录本来就共用一个端口,撞车只可能发生在两台不同的机器之间
    expect(s).toMatch(/两台不同的 VM/)
    // 指路必须精确到**那一格**:那个入口 2026-08-26 才补上(在此之前这句话指向的是一个
    // 界面上不存在的操作 —— 卡上 profile/端口两行只是只读的字)。
    expect(s).toMatch(/设置/)
    expect(s).toMatch(/本地端口/)
    expect(s).toMatch(/62360/)
    expect(s).toMatch(/会话/) // 不杀的理由:那条隧道上可能正跑着会话
  })

  it('别人的进程 → 报 pid 和 argv,并说明没敢动它', () => {
    const s = describeReclaim({ ...empty, foreign: [{ pid: 999, command: 'nc -l 8888' }] }, 8888)
    expect(s).toMatch(/999/)
    expect(s).toMatch(/nc -l 8888/)
  })

  it('杀了但没释放 → 说清楚杀过谁,再给手工那条', () => {
    const s = describeReclaim({ ...empty, killed: [62360], stillTaken: true }, 8888)
    expect(s).toMatch(/62360/)
    expect(s).toMatch(/lsof/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 端口自动避让(pickFreeLocalPort)
// ─────────────────────────────────────────────────────────────────────────────
//
// 它存在的理由不是"端口撞了很烦",而是有一类占用者**根本不该让用户去处置**:lima 自己的
// ssh mux master 把 VM 内的 8790 自动转发到了宿主同名口。让人去 kill 它 = 打断那台 VM 的
// ssh 复用。所以这里挑一个能用的、回写配置,比在设置页里让人试数字诚实。
//
// 变异验证:
//   ① 去掉 `if (p === HARNESS_VM_PORT) continue` →「跳过 8790」变红。避让挑中它 = 白挪一次。
//   ② 去掉 `taken.includes(p)` 那一跳 →「跳过别的引擎占着的端口」变红。那些引擎此刻可能没在跑,
//      试绑会成功 —— 于是避让"成功"地挪到了另一台引擎的口上,把 §3.5 那个病又造了一遍。
//   ③ 把找不到时的 `return null` 改成回 `from` →「全都绑不上时回 null」变红。回一个绑不上的口
//      只是把失败推迟到 ExitOnForwardFailure,而那条报错看不出真因。
describe('colima-node · 端口自动避让(pickFreeLocalPort)', () => {
  /** 只有列表里那些能绑上。 */
  const only = (free: number[]) => async (p: number) => free.includes(p)

  it('从 from 起往上找第一个能绑的', async () => {
    expect(await pickFreeLocalPort({ from: 60790, canBind: only([60793]) })).toBe(60793)
    expect(await pickFreeLocalPort({ from: 60790, canBind: only([60790, 60793]) })).toBe(60790)
  })

  // ★ 这一条是整个避让的意义所在:8790 在真机上**试绑会成功**(lima 的转发绑的是别的地址),
  //   于是不显式跳过的话,避让会挑中那个「配了就一定坏」的口 —— 白挪一次,症状一模一样。
  it('★ 永远跳过 8790(VM 内那个口),哪怕它此刻绑得上', async () => {
    expect(await pickFreeLocalPort({ from: 8790, canBind: async () => true })).toBe(8791)
  })

  // ★ 试绑管不到这一层:另一台引擎配着 60791 但此刻没在跑,60791 就是绑得上的。
  //   挪过去 = 两台引擎配了同一个本地端口,正是 §3.5「连的是 B、活在 A 上」。
  it('★ 跳过别的引擎已经占着的端口(它们此刻没跑,试绑照样成功)', async () => {
    expect(await pickFreeLocalPort({ from: 60790, taken: [60790, 60791], canBind: async () => true })).toBe(60792)
  })

  it('限定次数内全都绑不上 → 回 null,不猜一个', async () => {
    expect(await pickFreeLocalPort({ from: 60790, limit: 5, canBind: async () => false })).toBe(null)
  })

  it('起点被夹进合法区间(手改过的配置可能给出越界值)', async () => {
    const seen: number[] = []
    await pickFreeLocalPort({
      from: 70000,
      limit: 3,
      canBind: async (p) => {
        seen.push(p)
        return false
      }
    })
    expect(seen.every((p) => p >= 1024 && p <= 65535)).toBe(true)
    expect(await pickFreeLocalPort({ from: 1, canBind: only([1024]) })).toBe(1024)
  })
})

// ── 起不来的引擎:30 秒冷却 ────────────────────────────────────────────────────────
//
// 背景(2026-08-26 用户实测「PWA 里看不到历史会话,显示超时」):VM 没起来时 `startNode` 要走到
// `pollHealth` 才判死,那一档是 24×500ms ≈ 12 秒。而手机端列一份对话是**按项目扇出**的 ——
// 同一台死引擎上挂两个项目就是两次 12 秒,而 `chat.list` 只有 10 秒预算,整份列表红掉。
// 冷却省的正是"第二次起及以后"的那 12 秒。
describe('colima-node · ensureColimaNode 的失败冷却', () => {
  const H: Harness = {
    id: 'vm-cool',
    name: 'VM',
    runtime: 'claude-code',
    location: 'remote',
    transport: { kind: 'colima', profile: 'selena-cool', localPort: 8791 }
  }

  afterEach(() => {
    __setNodeStarterForTest(null) // 顺带清掉冷却与在途表
  })

  it('★ 起失败之后,冷却窗口内不再去起 —— 而且抛的是上一次那句原话', async () => {
    let tries = 0
    __setNodeStarterForTest(() => {
      tries++
      return Promise.reject(new Error('隧道起不来:ssh 子进程退出 code=255'))
    })
    await expect(ensureColimaNode(H)).rejects.toThrow(/code=255/)
    expect(tries).toBe(1)
    // 第二个项目也来问 —— 这一趟必须**立刻**回,不能再付一次 12 秒
    await expect(ensureColimaNode(H)).rejects.toThrow(/code=255/)
    await expect(ensureColimaNode(H)).rejects.toThrow(/code=255/)
    expect(tries).toBe(1)
  })

  it('冷却到期后照旧再试一次(它是省时间的,不是把这台引擎拉黑)', async () => {
    let tries = 0
    __setNodeStarterForTest(() => {
      tries++
      return Promise.reject(new Error('炸了'))
    })
    await expect(ensureColimaNode(H)).rejects.toThrow(/炸了/)
    // 30 秒的窗口:给一个越过它的"现在"(时钟从参数进来,正是为了能这么测)
    await expect(ensureColimaNode(H, Date.now() + 31_000)).rejects.toThrow(/炸了/)
    expect(tries).toBe(2)
  })

  // ★ 人在设置页点「连接」时那条路会 clearNodeCooldown。不清的下场是一句秒回的旧错误,
  //   在人眼里就是「点了没反应」—— 冷却只该替背景路径省时间,不该替人做决定。
  it('★ clearNodeCooldown 之后立刻会再试一次', async () => {
    let tries = 0
    __setNodeStarterForTest(() => {
      tries++
      return Promise.reject(new Error('炸了'))
    })
    await expect(ensureColimaNode(H)).rejects.toThrow()
    clearNodeCooldown('colima:selena-cool')
    await expect(ensureColimaNode(H)).rejects.toThrow()
    expect(tries).toBe(2)
  })

  // 上一个节点的端口还没放开(mac 睡醒、上一次 Selena 被强杀):几秒内自己会好。照 30 秒冷却的话,
  // 错误文案让人「过几秒再试一次」,而他再试时秒回的还是同一句。
  it('★ 端口还被上一个节点占着 ⇒ 3 秒后就真的再试,别的错照旧 30 秒', async () => {
    let tries = 0
    let err: Error = new NodePortBusyError('端口还被占着,过几秒再试一次')
    __setNodeStarterForTest(() => {
      tries++
      return Promise.reject(err)
    })
    await expect(ensureColimaNode(H)).rejects.toThrow(/过几秒/)
    await expect(ensureColimaNode(H, Date.now() + 1_000)).rejects.toThrow(/过几秒/)
    expect(tries).toBe(1)
    err = new Error('炸了')
    await expect(ensureColimaNode(H, Date.now() + 3_500)).rejects.toThrow(/炸了/)
    expect(tries).toBe(2)
    await expect(ensureColimaNode(H, Date.now() + 7_500)).rejects.toThrow(/炸了/)
    expect(tries).toBe(2)
  })

  it('起成功就把冷却撤掉(留着它只会在下次真死时给出一个过期的理由)', async () => {
    let tries = 0
    let ok = false
    __setNodeStarterForTest(() => {
      tries++
      return ok
        ? Promise.resolve(startedNode())
        : Promise.reject(new Error('还没起'))
    })
    await expect(ensureColimaNode(H)).rejects.toThrow(/还没起/)
    ok = true
    clearNodeCooldown('colima:selena-cool') // 模拟人点了「连接」
    await expect(ensureColimaNode(H)).resolves.toMatchObject({ localPort: 8791 })
    // 成功那次把冷却清了 ⇒ 节点停掉之后再来,要真的去试(而不是回上一次的旧理由)
    stopColimaNode('colima:selena-cool')
    ok = false
    await expect(ensureColimaNode(H)).rejects.toThrow(/还没起/)
    expect(tries).toBe(3)
  })

  it('冷却是**按台**记的:A 起不来不该让 B 也不许试', async () => {
    const tried: string[] = []
    __setNodeStarterForTest((t) => {
      tried.push(t.id)
      return Promise.reject(new Error('炸了'))
    })
    const B: Harness = { ...H, id: 'vm-b', transport: { kind: 'colima', profile: 'selena-b', localPort: 8792 } }
    await expect(ensureColimaNode(H)).rejects.toThrow()
    await expect(ensureColimaNode(B)).rejects.toThrow()
    expect(tried).toEqual(['vm-cool', 'vm-b'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 一台 VM 一条隧道:几条引擎记录共用一个节点进程
// ─────────────────────────────────────────────────────────────────────────────
//
// VM 内的节点固定听一个端口、只认一个令牌。同一台上起第二个 ⇒ EADDRINUSE,而 mac 这头打到的是先起的
// 那个 —— 症状是「instanceId 对不上」,看不出是自己人撞自己人。
//
// 变异验证(做过):
//   ① `nodes` / `starting` 改回按 `target.id` 分桶 →「并发只起一次」红(起了两次)
//   ② `beginStart` 里去掉 `abort.signal.aborted` 那一支 →「作废的启动不落表」红
//   ③ 冷却里存改写过的那句而不是原始错 →「各点各的名」红(一句套一句)
describe('colima-node · 一台 VM 上的几条引擎记录共用一个节点', () => {
  const { claude, codex, vmKey } = pairOn('selena-pair')

  afterEach(() => {
    __setNodeStarterForTest(null)
    __setClaudeLoginProbeForTest(null)
  })

  it('★ 两条同时来 → 只起一次,拿到的是同一条隧道;起完再来也不重起', async () => {
    const started: string[] = []
    __setNodeStarterForTest(async (t) => {
      started.push(t.id)
      await new Promise((r) => setTimeout(r, 5))
      return startedNode()
    })
    const [a, b] = await Promise.all([ensureColimaNode(claude), ensureColimaNode(codex)])
    expect(started).toHaveLength(1)
    expect(b.url).toBe(a.url)
    expect(b.token).toBe(a.token)
    await ensureColimaNode(codex)
    expect(started).toHaveLength(1)
    expect(hasLiveColimaNode(vmKey)).toBe(true)
    expect(colimaCwdRoot(vmKey)).toBe('/work')
    // 键是机器,不是记录:拿记录 id 来问什么都没有
    expect(hasLiveColimaNode(claude.id)).toBe(false)
  })

  it('不同的 VM 互不挡:各起各的', async () => {
    const started: string[] = []
    __setNodeStarterForTest(async (t) => {
      started.push(t.vmKey)
      return startedNode()
    })
    await Promise.all([ensureColimaNode(claude), ensureColimaNode(pairOn('selena-other').claude)])
    expect(started).toEqual([vmKey, 'colima:selena-other'])
  })

  it('★ VM 没在跑:冷却按机器共用(第二条不再去撞),但各点各的名', async () => {
    let tries = 0
    __setNodeStarterForTest(() => {
      tries++
      return Promise.reject(new Error('ssh: connect to host 127.0.0.1 port 51234: Connection refused'))
    })
    const [a, b] = await Promise.all([
      ensureColimaNode(claude).catch((e: Error) => e.message),
      ensureColimaNode(codex).catch((e: Error) => e.message)
    ])
    expect(tries).toBe(1)
    expect(a).toContain('「VM」')
    expect(b).toContain('「VM · Codex」')
    expect(b).not.toContain('「VM」')
    // 冷却窗口内:照样不去试,而且说的和头一次**一字不差** —— 冷却里要是存了改写过的那句,
    // 再改写一遍就成了一句套一句,里面还夹着别的记录的名字。
    await expect(ensureColimaNode(codex)).rejects.toThrow(expect.objectContaining({ message: b }))
    await expect(ensureColimaNode(claude)).rejects.toThrow(expect.objectContaining({ message: a }))
    expect(tries).toBe(1)
  })

  it('★ 在途的启动被停掉 / 重启 → 旧结果不落表、起出来的进程收掉、不进冷却', async () => {
    const first = startedNode({ localPort: 8791 })
    const second = startedNode({ localPort: 8899 })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const signals: AbortSignal[] = []
    __setNodeStarterForTest(async (_t, signal) => {
      signals.push(signal)
      if (signals.length === 1) {
        await gate // 第一次卡在半路(相当于还在等 health)
        return first
      }
      return second
    })
    const old = ensureColimaNode(claude)
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    stopColimaNode(vmKey)
    expect(signals[0].aborted).toBe(true)
    // 人点的是「重启」:停完紧接着就起新的,这时旧的那次还没回来
    await expect(ensureColimaNode(codex)).resolves.toMatchObject({ localPort: 8899 })
    release()
    await expect(old).rejects.toThrow(/重启或停掉/)
    expect(first.kill).toHaveBeenCalled() // 没人要的那条隧道不能留着占端口
    expect(second.kill).not.toHaveBeenCalled()
    // 表里仍是新的那条;也没有因为「旧的那次失败了」把机器记成起不来
    await expect(ensureColimaNode(claude)).resolves.toMatchObject({ localPort: 8899 })
    expect(signals).toHaveLength(2)
  })

  it('作废的那次就算自己报了错,也不进冷却(是我们停的,不是机器坏了)', async () => {
    let n = 0
    __setNodeStarterForTest((_t, signal) => {
      n++
      if (n > 1) return Promise.resolve(startedNode())
      return new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('AbortError')), { once: true }))
    })
    const old = ensureColimaNode(claude)
    await vi.waitFor(() => expect(n).toBe(1))
    stopColimaNode(vmKey)
    await expect(old).rejects.toThrow(/重启或停掉/)
    await expect(ensureColimaNode(claude)).resolves.toMatchObject({ localPort: 8791 })
    expect(n).toBe(2)
  })

  it('退出兜底:活着的和还在起的一起停', async () => {
    const live = startedNode()
    const pending = startedNode()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    __setNodeStarterForTest(async (t) => {
      if (t.vmKey === vmKey) return live
      await gate
      return pending
    })
    await ensureColimaNode(claude)
    const other = ensureColimaNode(pairOn('selena-other').codex)
    await Promise.resolve()
    stopAllColimaNodes()
    release()
    await expect(other).rejects.toThrow(/重启或停掉/)
    expect(live.kill).toHaveBeenCalled()
    expect(pending.kill).toHaveBeenCalled()
    expect(hasLiveColimaNode(vmKey)).toBe(false)
    expect(hasLiveColimaNode('colima:selena-other')).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 机器起来了,但这一条引擎记录用不了
// ─────────────────────────────────────────────────────────────────────────────
//
// 两件事只属于某一条记录:节点程序会不会跑这个引擎、这台机器上登没登 Claude。它们不过关时机器是好的,
// 所以隧道要留着(文件树 / Git / 别的引擎还在用),也不许进机器的冷却。
//
// 变异验证(做过):
//   ① connect 里去掉 `engineMissingOnNode` 那一问 →「旧节点」红(Codex 被放行,会照旧拿 Claude 去跑)
//   ② 把登录那一问挪进 ensureColimaNode →「没登 Claude」红(Codex 和 ensure 一起被拦)
describe('colima-node · 只断这一条引擎记录,不断机器', () => {
  const { claude, codex, vmKey } = pairOn('selena-refuse')

  afterEach(() => {
    __setNodeStarterForTest(null)
    __setClaudeLoginProbeForTest(null)
  })

  it('★ 旧节点(health 不报 runtimes = 只会跑 Claude):Claude 放行,Codex 拒绝,节点照常可用', async () => {
    let tries = 0
    const node = startedNode({ runtimes: ['claude-code'] })
    __setNodeStarterForTest(() => {
      tries++
      return Promise.resolve(node)
    })
    const err = await colimaBackend.connect(codex).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EngineRefusedError)
    expect(err).toBeInstanceOf(HarnessConnectError) // 承载层认这个类型,把这句原样送进对话
    expect((err as Error).message).toMatch(/还不会跑 Codex,到 设置 → 连接 → 节点 里重装一次节点/)
    expect(classifySshFailure((err as Error).message)).toBeNull() // 不许被当成「VM 停了」去开机
    await expect(colimaBackend.connect(claude)).resolves.toMatchObject({ localPort: 8791 })
    // 机器没进冷却、隧道没停、没重起:列目录 / Git / rpc 走的 ensure 照样拿得到
    await expect(ensureColimaNode(codex)).resolves.toMatchObject({ localPort: 8791 })
    expect(hasLiveColimaNode(vmKey)).toBe(true)
    expect(node.kill).not.toHaveBeenCalled()
    expect(tries).toBe(1)
  })

  it('节点报了会跑 Codex → 放行', async () => {
    __setNodeStarterForTest(() => Promise.resolve(startedNode({ runtimes: ['claude-code', 'codex'] })))
    await expect(colimaBackend.connect(codex)).resolves.toMatchObject({ localPort: 8791 })
  })

  it('★ 机器上没登 Claude:只断问了登录的那条;Codex 和文件那条路照连', async () => {
    const probe = vi.fn(async () => 'missing')
    let tries = 0
    __setNodeStarterForTest(() => {
      tries++
      return Promise.resolve(startedNode())
    })
    __setClaudeLoginProbeForTest(probe)
    const err = await colimaBackend.connect(claude, { claudeLogin: true }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EngineRefusedError)
    expect((err as Error).message).toMatch(/^这台执行节点上没有 Claude 凭据。/) // 对话里看到的还是这一句
    expect(tries).toBe(0) // 先问登录再起节点:等上十几秒换来同一句话没有意义

    await expect(colimaBackend.connect(codex)).resolves.toMatchObject({ localPort: 8791 })
    await expect(ensureColimaNode(claude)).resolves.toMatchObject({ localPort: 8791 })
    expect(probe).toHaveBeenCalledTimes(1) // 后两条都没去问
  })

  it('登录确认过就记住(按机器);登录动作之后 / 节点停掉之后重新问;没登的答案不记', async () => {
    let answer = 'missing'
    const probe = vi.fn(async () => answer)
    __setNodeStarterForTest(() => Promise.resolve(startedNode()))
    __setClaudeLoginProbeForTest(probe)
    const connect = () => colimaBackend.connect(claude, { claudeLogin: true })
    await expect(connect()).rejects.toThrow(/没有 Claude 凭据/)
    answer = 'login 512' // 人在终端里登完了,没经过向导:下一次必须看得见
    await connect()
    await connect()
    expect(probe).toHaveBeenCalledTimes(2)
    forgetClaudeLogin(vmKey)
    await connect()
    expect(probe).toHaveBeenCalledTimes(3)
    stopColimaNode(vmKey)
    await connect()
    expect(probe).toHaveBeenCalledTimes(4)
  })

  it('问登录的那条 ssh 自己没通 → 不当成「没登录」,交给起节点那一步说「VM 没在跑」', async () => {
    const down = new Error('ssh: connect to host 127.0.0.1 port 51234: Connection refused')
    __setClaudeLoginProbeForTest(() => Promise.reject(down))
    __setNodeStarterForTest(() => Promise.reject(down))
    const err = await colimaBackend.connect(claude, { claudeLogin: true }).catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(EngineRefusedError)
    expect((err as Error).message).toMatch(/「VM」的 VM 没在跑/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 「那台 VM 没在跑」认得出来、说得清楚(2026-09-03 用户报的那件事)
// ─────────────────────────────────────────────────────────────────────────────
//
// 变异验证(都要能过 typecheck):
//   ① classifySshFailure 里把 `permission denied` 那条先判去掉 → 1 红(密钥错被说成"VM 没在跑")
//   ② describeVmDown 里 profile 那段换成恒定的 `colima start` → 1 红(★ 起错机器那条)
//   ③ ensureColimaNode 的 catch 里去掉 vmDownError → 1 红(★ 端到端那条)
describe('colima-node · VM 没在跑的判据(classifySshFailure)', () => {
  it('★ 端口上没人听 = VM 停着 —— lima 那个 127.0.0.1:<port> 的原话', () => {
    expect(classifySshFailure('ssh: connect to host 127.0.0.1 port 51234: Connection refused')).toBe('vm-stopped')
  })

  it('lima 那份 ssh 配置不在 = 这台没建过', () => {
    expect(classifySshFailure("Can't open user config file /Users/x/.colima/_lima/colima/ssh.config: No such file or directory")).toBe('no-vm')
    expect(classifySshFailure('/Users/x/.colima/_lima/colima/ssh.config: no such file or directory')).toBe('no-vm')
  })

  it('名字解析不了 / 路由不通 / 超时 → no-route', () => {
    expect(classifySshFailure('ssh: Could not resolve hostname lima-colima: nodename nor servname provided')).toBe('no-route')
    expect(classifySshFailure('ssh: connect to host 192.168.5.2 port 22: Operation timed out')).toBe('no-route')
  })

  it('握手半路断(正在开机 / 刚被停掉)→ half-dead', () => {
    expect(classifySshFailure('kex_exchange_identification: Connection closed by remote host')).toBe('half-dead')
  })

  // ★ 这两句恰恰证明 ssh **已经连上**了那台机器。说成"VM 没在跑"会把人送去 colima start
  //   一台正在跑的 VM,然后困在原地 —— 比不认识这句错误糟得多。
  it('★ 密钥/主机密钥的失败一律不算(那说明 VM 活着,只是没让我们进)', () => {
    expect(classifySshFailure('lima-colima: Permission denied (publickey).')).toBeNull()
    expect(classifySshFailure('Host key verification failed.')).toBeNull()
    // 两种定式同时出现时也按"连上了"算(先判那条)
    expect(classifySshFailure('Permission denied (publickey).\nConnection refused')).toBeNull()
  })

  it('连上了之后的普通失败不算(远端命令自己说 no such file)', () => {
    expect(classifySshFailure('bash: line 1: /home/x/foo.sh: No such file or directory')).toBeNull()
    expect(classifySshFailure('ssh「c="$HOME"/.claude/.credentials.json; t=…」失败:')).toBeNull()
  })
})

describe('colima-node · 那句话怎么说(describeVmDown)', () => {
  it('★ 点名是哪一台,并把 profile 带进 colima start —— 不带 -p 起的是 default 那台', () => {
    const msg = describeVmDown({ name: '办公 VM', profile: 'selena-b', kind: 'vm-stopped' })
    expect(msg).toContain('「办公 VM」')
    expect(msg).toContain('colima start -p selena-b')
    expect(msg).toContain('设置 → 连接 → 节点') // 界面上那一页叫「节点」,不叫「引擎」
  })

  it('default 那台不写 -p(colima 自己的历史包袱,写了也对但人会以为要建新的)', () => {
    expect(describeVmDown({ name: 'VM', profile: 'default', kind: 'vm-stopped' })).toContain('`colima start`')
  })

  it('没建过那一档说的是"跑向导",不是"去启动"', () => {
    const msg = describeVmDown({ name: 'VM', profile: 'default', kind: 'no-vm' })
    expect(msg).toContain('打开向导')
    expect(msg).not.toContain('colima start')
  })

  it('ssh 原话跟在后面(用户是工程师,主机名和端口是排查时唯一有用的东西)', () => {
    const msg = describeVmDown({
      name: 'VM',
      profile: 'default',
      kind: 'vm-stopped',
      detail: 'ssh: connect to host 127.0.0.1 port 51234: Connection refused'
    })
    expect(msg).toContain('port 51234')
  })

  // 这句会走到对话里那条 notice。撞上 agent-helpers 的宽口径 isAuthMessage(它匹配
  // oauth / login / credential / 401)就会被上层当成"登录挂了" —— 那正是这次要修掉的误导。
  it('★ 这句话里不许有能被当成"认证问题"的词', () => {
    const msg = describeVmDown({ name: 'VM', profile: 'default', kind: 'vm-stopped', detail: 'Connection refused' })
    expect(/api[_ ]?key|unauthorized|401|403|forbidden|authenticat|credential|not logged in|log ?in|oauth/i.test(msg)).toBe(false)
  })
})

describe('colima-node · 挑给人看的那一行(firstSshLine)', () => {
  it('优先 ssh 自己那行(主机名和端口在里面)', () => {
    const raw = 'Warning: something\nssh: connect to host 127.0.0.1 port 51234: Connection refused\nlost connection'
    expect(firstSshLine(raw)).toBe('ssh: connect to host 127.0.0.1 port 51234: Connection refused')
  })

  it('没有 ssh: 那行就取第一行非空;太长的截断', () => {
    expect(firstSshLine('\n\n  炸了  \n后面还有')).toBe('炸了')
    expect(firstSshLine('x'.repeat(400))).toHaveLength(161) // 160 + 省略号
  })
})

describe('colima-node · ensureColimaNode 把"连不上"翻成人话', () => {
  const H: Harness = {
    id: 'vm-down',
    name: '办公 VM',
    runtime: 'claude-code',
    location: 'remote',
    transport: { kind: 'colima', profile: 'selena-b', localPort: 8793 }
  }

  afterEach(() => {
    __setNodeStarterForTest(null)
  })

  // ★ 端到端的那条:VM 停着时第一条 ssh 就失败,而它抛的原话里最显眼的是那条远端命令 ——
  //   照原样送上去,人会去查命令里提到的那个文件,而真正要做的是把 VM 启动。
  it('★ ssh 连不上 → 抛的是「VM 没在跑 + 去启动它」,而不是那句带远端命令的原话', async () => {
    __setNodeStarterForTest(() =>
      Promise.reject(
        new Error(
          'ssh「c="$HOME"/.claude/.credentials.json; t=…」失败:ssh: connect to host 127.0.0.1 port 51234: Connection refused'
        )
      )
    )
    await expect(ensureColimaNode(H)).rejects.toThrow(/「办公 VM」的 VM 没在跑/)
    clearNodeCooldown('colima:selena-b')
    await expect(ensureColimaNode(H)).rejects.toThrow(/colima start -p selena-b/)
  })

  it('人话那句带 name(承载层据此把它原样送进对话),机器原文留在 detail 里', async () => {
    const raw = 'ssh: connect to host 127.0.0.1 port 51234: Connection refused'
    __setNodeStarterForTest(() => Promise.reject(new Error(raw)))
    const err = await ensureColimaNode(H).catch((e: unknown) => e)
    expect((err as Error).name).toBe('HarnessConnectError')
    expect((err as { detail?: string }).detail).toBe(raw)
  })

  it('不是"连不上那台机器"的失败原样放过(别把所有失败都说成 VM 没启动)', async () => {
    __setNodeStarterForTest(() => Promise.reject(new Error('bundle 推入后校验不符:VM=abc 本地=def')))
    await expect(ensureColimaNode(H)).rejects.toThrow(/校验不符/)
  })
})
