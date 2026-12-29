// ─────────────────────────────────────────────────────────────────────────────
// 端口自愈 × 真进程 —— 让判据和 `ps -o command=` 的**真实输出**握一次手。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么单独一份:`colima-node.test.ts` 里那条孤儿隧道的 argv 是**手抄进常量的**。那份测试
// 证明的是「判据能认出我以为 ps 会打印的样子」—— 而要紧的是「判据能认出 ps **实际**打印的样子」。
// 这中间差着一整类 bug:ps 把多个空格并成一个、把命令行截断、把远端命令重新加一层引号……
// 假数据那份照样全绿,真机上却一条都认不出来 ⇒ 自愈静默失效,回到今天这个毛病。
//
// 同时它也是 `lsof → ps → kill → 等端口释放` 这条链**唯一**的真机证据(单测里这四步全是桩)。
//
// ⚠️ 默认 **skip**:没有 `LIVE_RECLAIM_PROFILE` 就整段跳过,`npm test` 不需要一台 VM。
//    跑法:`LIVE_RECLAIM_PROFILE=stable npx vitest run src/main/harness/colima-node.live.test.ts`
//
// ⚠️ 它会真的起一条 ssh 并真的 kill 掉。两道闸让它碰不到正在用的引擎:
//    · 端口写死 `LIVE_PORT`,不是任何引擎的 localPort;
//    · 远端命令是 `sleep`,不起 node —— 隧道形状一模一样,但那头什么都不做。

import { describe, it, expect, afterEach, vi } from 'vitest'
import { spawn, execFile, type ChildProcess } from 'node:child_process'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/repo' },
  safeStorage: { isEncryptionAvailable: () => false }
}))

import { isStaleTunnelCommand, reclaimLocalPort, colimaSshConfig, colimaSshHost } from './colima-node'

const PROFILE = process.env['LIVE_RECLAIM_PROFILE'] ?? ''
/**
 * 刻意不是任何引擎的 localPort —— 这个测试会往它开枪。
 *
 * ⚠️ 曾经是 18888,踩了一次:Docker 的 `com.docker.backend` 在那上头监听 `*:18888`。
 * 它和 `ssh -L`(绑 `127.0.0.1`)地址不同、能共存,于是 `lsof -iTCP:18888` **同时**列出两个 pid,
 * 而 Docker 那个 pid 更小、排在前面 —— 诱饵取 `listenerPids()[0]` 就取成了 Docker。
 * 判据本身没错(它没杀 Docker),错的是测试自己。教训写在下面 `startDecoyTunnel` 的 pid 取法上。
 */
const LIVE_PORT = 18790
const VM_PORT = 8790

function sh(cmd: string, args: string[]): Promise<string> {
  return new Promise((r) => execFile(cmd, args, (_e, out) => r(String(out ?? ''))))
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function listenerPids(port: number): Promise<number[]> {
  const out = await sh('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])
  return out
    .split('\n')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 1)
}

describe.skipIf(!PROFILE)('端口自愈 · 真进程(LIVE_RECLAIM_PROFILE)', () => {
  let child: ChildProcess | null = null

  afterEach(() => {
    try {
      child?.kill('SIGKILL')
    } catch {
      // 测试自己杀掉了就是它
    }
    child = null
  })

  /**
   * 起一条**形状与真隧道逐字对齐**的 ssh(见 buildTunnelSshArgs),但远端只 `sleep`。
   * bundle 名放在注释里 —— argv 里有它(判据要的就是这个),而那头不会真起一个 node。
   */
  async function startDecoyTunnel(): Promise<number> {
    const args = [
      '-F',
      colimaSshConfig(PROFILE),
      '-tt',
      '-o',
      'BatchMode=yes',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'ExitOnForwardFailure=yes',
      '-L',
      `${LIVE_PORT}:127.0.0.1:${VM_PORT}`,
      colimaSshHost(PROFILE),
      'sleep 120 # exec node selena-harness-node.cjs'
    ]
    child = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'ignore'] })
    const mine = child.pid
    if (typeof mine !== 'number') throw new Error('spawn 没给出 pid')
    // ★ 等的是「**我这条** ssh 出现在监听者名单里」,不是「名单非空」。
    //   `listenerPids()[0]` 会拿到别人 —— 同一个端口上可能有绑 `*:port` 的进程(Docker 就是),
    //   而 lsof 按 pid 排序,先出现的未必是我们刚起的这条。取错 pid 之后整份测试都在断言别人。
    for (let i = 0; i < 60; i++) {
      if ((await listenerPids(LIVE_PORT)).includes(mine)) return mine
      if (child.exitCode !== null) throw new Error(`诱饵 ssh 自己退了(code=${child.exitCode})—— ${LIVE_PORT} 被占了?`)
      await sleep(250)
    }
    throw new Error(`诱饵隧道 15s 内没在 ${LIVE_PORT} 上监听起来 —— colima profile「${PROFILE}」在跑吗?`)
  }

  // ★ 整份 live 测试的理由就是这一条:判据吃的是 ps 的真实输出,不是我手抄的常量。
  it('★ ps -o command= 的真实输出能被判据认出来', async () => {
    const pid = await startDecoyTunnel()
    const command = (await sh('ps', ['-o', 'command=', '-p', String(pid)])).trim()
    // 先把拿到的东西钉住,失败时报告里能直接看到 ps 到底打印了什么
    expect(command, 'ps 应该打印出完整的 ssh argv').toContain('-L')
    expect(isStaleTunnelCommand(command, LIVE_PORT, VM_PORT), `真实 argv 没被认出:${command}`).toBe(true)
    // 端口对不上就不认 —— 真实 argv 上再验一次(单测里是在假数据上验的)
    expect(isStaleTunnelCommand(command, LIVE_PORT + 1, VM_PORT)).toBe(false)
  }, 30_000)

  it('lsof → ps → kill → 等释放,整条链真跑一遍', async () => {
    const pid = await startDecoyTunnel()
    const r = await reclaimLocalPort({ localPort: LIVE_PORT, vmPort: VM_PORT })
    expect(r.killed, `应该认出并杀掉 pid ${pid}`).toContain(pid)
    expect(r.foreign).toEqual([])
    expect(r.owned).toEqual([])
    // stillTaken=false 意味着**函数返回时端口已经真的空了** —— 这正是它值得存在的理由:
    // 不等的话,紧接着的 ssh 会撞一次随机的 ExitOnForwardFailure。
    expect(r.stillTaken).toBe(false)
    expect(await listenerPids(LIVE_PORT)).toEqual([])
  }, 40_000)

  // ★ 免杀名单在真进程上再验一次。桩版本证明的是「代码里那个 if 走对了分支」,
  //   这一条证明的是「拿真 pid 进去,那把枪确实没响」。
  it('★ pid 在 ownedPids 里时,真进程不会被杀', async () => {
    const pid = await startDecoyTunnel()
    const r = await reclaimLocalPort({ localPort: LIVE_PORT, vmPort: VM_PORT, ownedPids: [pid] })
    expect(r.owned).toEqual([pid])
    expect(r.killed).toEqual([])
    expect(await listenerPids(LIVE_PORT), '它必须还活着').toContain(pid)
  }, 30_000)
})
