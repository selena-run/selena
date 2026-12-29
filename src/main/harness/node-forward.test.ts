// VM 里的 dev server 端口转到这台 mac 上(设计文档 §3.5(A))。
//
// 这份测试钉三件事,每一件挂了都不会报错、只会"预览打开是空白的/是别人的页面":
//   ① `ssh -N -L` 那串 argv 的形状(尤其**没有** `-tt`、**没有** `-A`、有 `ExitOnForwardFailure`);
//   ② 挑本机口时把**引擎隧道的口**和**我们自己已经开着的口**都排除掉 —— 撞上任一个的症状都是
//      "预览打开的是另一个东西",而且没有任何征兆;
//   ③ 建不起来/连不上时**回 null 并把 ssh 收掉**,让调用方照旧发原来那条地址,而不是留一个
//      永远转圈的 tab + 一个漏掉的 ssh 进程。
//
// 真起 ssh、真连 tcp 那一半归 e2e/colima 的探针(它有一台真 VM)。
//
// 变异验证(实跑核对,见每条 `★` 上面的记录)。

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'

// node-forward 顶层 import harness-store + colima-node,两条都会 import electron(同 node-run.test.ts)。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/repo' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

/** 引擎表。用例往里塞 —— `startPortForward` 只拿它算"哪些口不许挑"。 */
const { harnesses } = vi.hoisted(() => ({ harnesses: [] as unknown[] }))
vi.mock('../harness-store', () => ({ listHarnessRecords: () => harnesses }))

const {
  buildForwardSshArgs,
  portOfLocalUrl,
  rewriteUrlPort,
  startPortForward,
  forwardedVmOf,
  _resetForwardBookkeeping
} = await import('./node-forward')

const TARGET = {
  id: 'colima',
  vmKey: 'colima:default',
  sshConfig: '/Users/me/.colima/_lima/colima/ssh.config',
  host: 'lima-colima',
  localPort: 60790,
  forwardAgent: false,
  sshConfigLines: [] as string[]
}

/** 一个假的 ssh 子进程:记 kill 次数,能自己"死"。 */
class FakeProc extends EventEmitter {
  killed: string[] = []
  kill(sig: string): boolean {
    this.killed.push(sig)
    return true
  }
  die(): void {
    this.emit('exit', 0, null)
  }
}

let spawned: { file: string; args: readonly string[]; proc: FakeProc }[] = []
let logs: string[] = []
const spawnFn = (file: string, args: readonly string[]): never => {
  const proc = new FakeProc()
  spawned.push({ file, args, proc })
  return proc as never
}
const deps = (over?: Partial<Parameters<typeof startPortForward>[1]>): Parameters<typeof startPortForward>[1] => ({
  spawnFn,
  ready: async () => true,
  log: (m: string) => void logs.push(m),
  ...over
})

beforeEach(() => {
  harnesses.length = 0
  spawned = []
  logs = []
  _resetForwardBookkeeping()
})

// ── ① argv 的形状 ────────────────────────────────────────────────────────────

describe('ssh -N -L 那串 argv', () => {
  const argv = buildForwardSshArgs({
    sshConfig: '/cfg/ssh.config',
    host: 'lima-colima',
    localPort: 60912,
    remotePort: 5173
  })

  it('★ 转发那一格是 <本机口>:127.0.0.1:<VM 口>,而且远端写死 v4', () => {
    // 远端写 `localhost` 的话 VM 的 /etc/hosts 可能先给 ::1,而 vite 只听 v4 —— 表现是
    // 管子建起来了、一连就被拒。这是真机上最难猜的一种。
    expect(argv).toContain('-L')
    expect(argv[argv.indexOf('-L') + 1]).toBe('60912:127.0.0.1:5173')
  })

  it('★ 有 -N,而且**没有远端命令** —— host 是最后一个参数', () => {
    expect(argv).toContain('-N')
    expect(argv[argv.length - 1]).toBe('lima-colima')
  })

  it('★★ 没有 -tt(和节点隧道相反)', () => {
    // 节点隧道要 -tt 是为了让远端那个 node 收得到 SIGHUP。这根管子远端**没有进程**,
    // -tt 只会去要一个没人用的 pty,还把 mac 这头的 stdin 搅进来。
    expect(argv).not.toContain('-tt')
  })

  it('★★ 没有 -A —— 转个端口不该顺手把 ssh-agent 送进 VM', () => {
    // 转发和代签能力毫无关系。给了的话,VM 里任何能读那个 socket 的进程都能拿你的 key 签东西。
    expect(argv).not.toContain('-A')
  })

  it('转发建不起来就立刻退(ExitOnForwardFailure),不留一根假管子', () => {
    // 少了它,失败的样子是"预览 tab 打得开、永远转圈",比一句错话难查得多。
    expect(argv).toContain('ExitOnForwardFailure=yes')
    expect(argv).toContain('BatchMode=yes') // 永不弹密码提示而挂死
    expect(argv).toContain('ServerAliveInterval=15')
  })

  it('-F 指的是那台引擎自己的 ssh 配置', () => {
    expect(argv[0]).toBe('-F')
    expect(argv[1]).toBe('/cfg/ssh.config')
  })
})

// ── 地址那两把小刀 ────────────────────────────────────────────────────────────

describe('portOfLocalUrl / rewriteUrlPort', () => {
  it('取得出端口', () => {
    expect(portOfLocalUrl('http://localhost:5173/')).toBe(5173)
    expect(portOfLocalUrl('http://127.0.0.1:8080/app/')).toBe(8080)
    expect(portOfLocalUrl('http://[::1]:3000')).toBe(3000)
  })

  it('没写端口 ⇒ null(80 口不可能是 dev server,让调用方原样放行)', () => {
    expect(portOfLocalUrl('http://localhost/')).toBeNull()
    expect(portOfLocalUrl('不是个地址')).toBeNull()
  })

  it('★ 改写只换 host:port,path / query / hash 一个字不动', () => {
    // 有的 dev server 打印的是 `http://localhost:8080/app/`。砍掉那段 path 就加载到错的页面 ——
    // 和 main/dev-url.ts 保留 path 是同一条理由。
    expect(rewriteUrlPort('http://localhost:5173/app/?x=1#top', 60912)).toBe('http://127.0.0.1:60912/app/?x=1#top')
  })

  it('主机名也一起换成 127.0.0.1(localhost 在这台 mac 上可能先解析成 ::1)', () => {
    expect(rewriteUrlPort('http://localhost:5173/', 60912)).toBe('http://127.0.0.1:60912/')
  })

  it('给一个解析不了的字符串 ⇒ 原样回,不抛', () => {
    expect(rewriteUrlPort('不是个地址', 60912)).toBe('不是个地址')
  })
})

// ── ② 挑口:两类"不许挑"的 ────────────────────────────────────────────────────

describe('挑本机口', () => {
  it('★★ 引擎隧道的口一律排除(它们此刻可能没在跑,试绑会成功)', async () => {
    // 变异实跑:把 `taken` 里那半 harness 记录删掉 → 这条红。
    // 撞上的表现是这条转发把节点隧道那个口抢了 ⇒ 整台引擎断线,而人只是点了个"启动 dev server"。
    harnesses.push({ id: 'colima', transport: { localPort: 60790 } }, { id: 'b', transport: { localPort: 60791 } })
    let seen: readonly number[] = []
    await startPortForward(
      { target: TARGET, remotePort: 5173 },
      deps({
        pick: async (o) => {
          seen = o.taken
          return 60912
        }
      })
    )
    expect([...seen].sort()).toEqual([60790, 60791])
  })

  it('★★ 我们自己已经开着的口也排除(两个 VM 项目同时跑 5173 不会串)', async () => {
    // 变异实跑:`busy` 那个 Set 不加/不查 → 这条红。两条转发拿到同一个本机口时,
    // 后建的那条会被 ExitOnForwardFailure 顶掉,而预览打开的是**前一个项目**的页面。
    const picks = [60912, 60913]
    const takens: (readonly number[])[] = []
    const pick = async (o: { taken: readonly number[] }): Promise<number> => {
      takens.push(o.taken)
      return picks.shift() as number
    }
    await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick }))
    await startPortForward({ target: TARGET, remotePort: 5174 }, deps({ pick }))
    expect(takens[1]).toContain(60912)
  })

  it('起点在引擎口那一段之上 —— lsof 里一眼分得清谁是谁', async () => {
    let from = 0
    await startPortForward(
      { target: TARGET, remotePort: 5173 },
      deps({
        pick: async (o) => {
          from = o.from
          return 60912
        }
      })
    )
    expect(from).toBe(60890) // DEFAULT_HARNESS_LOCAL_PORT(60790) + 100
  })

  it('一个空口都挑不出来 ⇒ 回 null,而且**一个 ssh 都没起**', async () => {
    const r = await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick: async () => null }))
    expect(r).toBeNull()
    expect(spawned).toEqual([])
    expect(logs.join('\n')).toContain('挑不出来')
  })
})

// ── ③ 失败与收尾 ─────────────────────────────────────────────────────────────

describe('建起来 / 建不起来', () => {
  it('正路:回 localPort + remotePort,ssh 起了一条', async () => {
    const r = await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick: async () => 60912 }))
    expect(r).toEqual({ localPort: 60912, remotePort: 5173, stop: expect.any(Function) })
    expect(spawned).toHaveLength(1)
    expect(spawned[0].file).toBe('ssh')
    expect(spawned[0].args).toContain('60912:127.0.0.1:5173')
  })

  it('★★ 连不上 ⇒ 回 null,**而且那条 ssh 被收掉了**', async () => {
    // 变异实跑:`ready` 失败那支不叫 stop() → 这条红。漏掉的话每失败一次就漏一个 ssh 进程
    // + 一个再也放不回去的端口,而失败恰恰是最常发生的那种(dev server 只听了别的地址)。
    const r = await startPortForward(
      { target: TARGET, remotePort: 5173 },
      deps({ pick: async () => 60912, ready: async () => false })
    )
    expect(r).toBeNull()
    expect(spawned[0].proc.killed).toEqual(['SIGTERM'])
    expect(logs.join('\n')).toContain('连不上')
  })

  it('★ 连不上之后那个口放回去了 —— 下一次还能挑到它', async () => {
    const takens: (readonly number[])[] = []
    const pick = async (o: { taken: readonly number[] }): Promise<number> => {
      takens.push(o.taken)
      return 60912
    }
    await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick, ready: async () => false }))
    await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick }))
    expect(takens[1]).not.toContain(60912)
  })

  it('★ stop() 幂等 —— 重复杀一个 pid,在 pid 被复用之后就是杀错人', async () => {
    // pty 的 onExit 和 stopTerm 都可能叫它。变异实跑:去掉 `stopped` 那道闸 → 这条红。
    const r = await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick: async () => 60912 }))
    r?.stop()
    r?.stop()
    r?.stop()
    expect(spawned[0].proc.killed).toEqual(['SIGTERM'])
  })

  it('★ ssh 自己先死了(VM 断线)⇒ 那个口放回去,不会被永远当成占用', async () => {
    const takens: (readonly number[])[] = []
    const pick = async (o: { taken: readonly number[] }): Promise<number> => {
      takens.push(o.taken)
      return takens.length === 1 ? 60912 : 60913
    }
    const r = await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick }))
    spawned[0].proc.die()
    await startPortForward({ target: TARGET, remotePort: 5174 }, deps({ pick }))
    expect(takens[1]).not.toContain(60912)
    // 死了之后再 stop 也不该再补一刀。
    r?.stop()
    expect(spawned[0].proc.killed).toEqual([])
  })

  it('spawn 当场抛 ⇒ 回 null 并把口放回去,不把一路正在跑的命令带下水', async () => {
    const takens: (readonly number[])[] = []
    const pick = async (o: { taken: readonly number[] }): Promise<number> => {
      takens.push(o.taken)
      return 60912
    }
    const boom = (): never => {
      throw new Error('EAGAIN')
    }
    const r = await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick, spawnFn: boom }))
    expect(r).toBeNull()
    expect(logs.join('\n')).toContain('EAGAIN')
    await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick }))
    expect(takens[1]).not.toContain(60912)
  })
})

// ── ④ `forwardedVmOf` —— 预览那道闸问的就是它(2026-08-27,§3.5(A) 的最后一跳)────────
//
// 它回答的是「本机这个口是不是一条通往**这台机器**的管子」。`preview-ipc.ts` 的
// `preview:open-url` 在远程项目上只放行答案匹配的那些口 —— 所以这几条挂了的表现是:
// 要么预览 tab 永远空白(该放行的没放),要么加载到 mac 上/另一台 VM 上的同号端口(不该放的放了)。
describe('forwardedVmOf', () => {
  it('★ 建起来之后,那个口报得出它通向哪台机器', async () => {
    const r = await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick: async () => 60912 }))
    expect(r?.localPort).toBe(60912)
    expect(forwardedVmOf(60912)).toBe('colima:default')
  })

  it('★ 同一台 VM 上的另一条引擎记录建的管子,报的是同一台机器', async () => {
    await startPortForward({ target: { ...TARGET, id: 'colima-codex' }, remotePort: 5173 }, deps({ pick: async () => 60912 }))
    expect(forwardedVmOf(60912)).toBe('colima:default')
  })

  it('★ 没开过的口一律 null —— 判据是簿记,不是"号段在 60890 以上"', () => {
    expect(forwardedVmOf(60912)).toBeNull()
    expect(forwardedVmOf(5173)).toBeNull()
  })

  it('★ stop() 之后当场就不认了(管子停了,那个口就是普通的 mac 端口)', async () => {
    const r = await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick: async () => 60912 }))
    r?.stop()
    expect(forwardedVmOf(60912)).toBeNull()
  })

  it('★ ssh 自己死了也当场不认(VM 断线 / 转发被踢)', async () => {
    await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick: async () => 60912 }))
    spawned[0].proc.die()
    expect(forwardedVmOf(60912)).toBeNull()
  })

  it('★★ 两台机器各报各的 —— 混了的症状是"看到另一台 VM 的页面"', async () => {
    const T2 = { ...TARGET, id: 'colima-2', vmKey: 'colima:two', localPort: 60791 }
    await startPortForward({ target: TARGET, remotePort: 5173 }, deps({ pick: async () => 60912 }))
    await startPortForward({ target: T2, remotePort: 5173 }, deps({ pick: async () => 60913 }))
    expect(forwardedVmOf(60912)).toBe('colima:default')
    expect(forwardedVmOf(60913)).toBe('colima:two')
  })

  it('建不起来(连不上)⇒ 不认那个口', async () => {
    await startPortForward(
      { target: TARGET, remotePort: 5173 },
      deps({ pick: async () => 60912, ready: async () => false })
    )
    expect(forwardedVmOf(60912)).toBeNull()
  })
})
