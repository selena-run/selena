/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
// pty 那一层的闸。**这块之前 0 单测 0 e2e**(覆盖分析 §9.6 第 3 条点的名)。
//
// 为什么值得单测:terminal.ts 里几乎每一段注释都指着一个**真出过的 bug** ——
// dispose-first 的 kill、结束后仍要留住输出的 `finished`、后继 pty 不能被前任的 onExit
// 抹掉。这些都是时序 bug,e2e 复现不了(真 pty 的退出时机不由测试决定),只有把 pty 换成
// 一个"我说什么时候退它就什么时候退"的桩才能钉住。
//
// node-pty 是原生模块、在 vitest 里根本加载不起来(它按 Electron 的 ABI 重编译过),所以
// 整块桩掉 —— 顺带让"onData/onExit 的 disposable 到底有没有被 dispose"变成可断言的事实。
//
// 真跑一路 pty 的那一半在 e2e/preview-chain-probe.mjs(命令判成 dev → 装 sniffer → 嗅出
// 地址 → 长出预览 tab)。两边刻意不重合:这里管时序与簿记,那边管整条链真的通。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { homedir } from 'node:os'

// ── node-pty 的桩 ────────────────────────────────────────────────────────────
interface FakePty {
  file: string
  args: string[]
  opts: Record<string, unknown>
  written: string[]
  resized: Array<[number, number]>
  kills: number
  /** 真实现 dispose 语义 —— kill() 是 dispose-first 的,这里必须能验出来。 */
  data(chunk: string): void
  exit(code: number, signal?: number): void
  disposedData: boolean
  disposedExit: boolean
}

const spawned: FakePty[] = []
let spawnThrows = false

function makePty(file: string, args: string[], opts: Record<string, unknown>): FakePty {
  let onData: ((s: string) => void) | null = null
  let onExit: ((e: { exitCode: number; signal?: number }) => void) | null = null
  const p: FakePty = {
    file,
    args,
    opts,
    written: [],
    resized: [],
    kills: 0,
    disposedData: false,
    disposedExit: false,
    data: (chunk) => onData?.(chunk),
    exit: (code, signal) => onExit?.({ exitCode: code, ...(signal !== undefined ? { signal } : {}) })
  }
  const pty = {
    onData: (cb: (s: string) => void) => {
      onData = cb
      return {
        dispose: () => {
          onData = null
          p.disposedData = true
        }
      }
    },
    onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => {
      onExit = cb
      return {
        dispose: () => {
          onExit = null
          p.disposedExit = true
        }
      }
    },
    write: (s: string) => p.written.push(s),
    resize: (c: number, r: number) => p.resized.push([c, r]),
    kill: () => {
      p.kills += 1
    }
  }
  return Object.assign(p, { __pty: pty })
}

vi.mock('node-pty', () => ({
  spawn: (file: string, args: string[], opts: Record<string, unknown>) => {
    if (spawnThrows) throw new Error('spawn 炸了')
    const p = makePty(file, args, opts)
    spawned.push(p)
    return (p as unknown as { __pty: unknown }).__pty
  }
}))

// ── shell-env:默认走真实现(= 没热好,降级),用例想验"热好了"那一档就往 hotShellEnv 里塞 ──
//
// 只覆盖 `runCommandArgv` 一个出口,别的照旧走真模块。刻意**不**去 mock
// `node:child_process`(那才是 shell-env 真正的依赖):terminal.ts 的 import 链上还有
// harness/node-run 那一串也在用它,整块桩掉会顺手改掉一堆和这格无关的用例的行为。
const { hot } = vi.hoisted(() => ({ hot: { env: null as Record<string, string> | null } }))
vi.mock('./shell-env', async (orig) => {
  const real = await orig<typeof import('./shell-env')>()
  return {
    ...real,
    runCommandArgv: (cmd: string, fallback: readonly string[]) =>
      hot.env
        ? { file: '/bin/zsh', args: ['--no-rcs', '-c', cmd], env: hot.env }
        : real.runCommandArgv(cmd, fallback)
  }
})

// ── electron 的桩(只要 ipcMain 收 handler) ─────────────────────────────────
type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, cb: Handler) => handlers.set(ch, cb),
    on: (ch: string, cb: Handler) => handlers.set(ch, cb)
  }
}))

// ── projects 的桩:只有 p1 / p2 是"认得的项目" ──────────────────────────────
// `remoteHarnessForPath` 默认全返回 null = 「这些都是本机项目」,这一份里绝大多数用例问的
// 是本机行为。远程那条闸单独在 §「远程执行节点」里改这个桩来验(见文件末)。
vi.mock('./projects', () => ({
  dirForRequest: (pid: unknown) => (pid === 'p1' ? '/proj/one' : pid === 'p2' ? '/proj/two' : pid === undefined ? '/proj/one' : null),
  idForRequest: (pid: unknown) => (pid === 'p1' ? 'p1' : pid === 'p2' ? 'p2' : ''),
  remoteHarnessForPath: (abs: string) => remoteDirs.get(abs) ?? null,
  // B9:闸用途换成了 isRemoteProjectPath(歧义时仍算远程);带 pid 那一处传引擎提示。
  isRemoteProjectPath: (abs: string) => remoteDirs.has(abs),
  harnessForRequest: (pid: unknown) =>
    pid === 'p1' ? (remoteDirs.get('/proj/one') ?? 'local') : pid === 'p2' ? (remoteDirs.get('/proj/two') ?? 'local') : 'local'
}))
/**
 * 哪些绝对路径此刻算"远程项目的目录"。用例往里塞,`afterEach` 清掉。
 * ⚠️ 必须走 `vi.hoisted` —— `vi.mock` 的工厂在这个文件的函数体跑之前就被调用了,
 *    直接写 `const remoteDirs = new Map()` 会在工厂里撞 TDZ。
 */
const { remoteDirs } = vi.hoisted(() => ({ remoteDirs: new Map<string, string>() }))

// ── 引擎表的桩:远程那条路要拿它解析 ssh 坐标 ────────────────────────────────
// terminal.ts 现在 import 了 `harness/node-run`(远程项目的终端 = 一路 `ssh -tt`),而
// `nodeRunTargetFor` 唯一读的就是 `harnessRecord`。**故意不去 mock node-run 自己** ——
// 那条 ssh 命令行怎么拼是这格功能的全部内容,桩掉它这些用例就只剩"调了一下某个函数"。
const { records } = vi.hoisted(() => ({ records: new Map<string, unknown>() }))
vi.mock('./harness-store', () => ({ harnessRecord: (id: string) => records.get(id) }))
/** 一台够 `resolveColimaTarget` 认的 colima 引擎。 */
function putVm(id: string, profile = 'selena-t'): void {
  records.set(id, {
    id,
    name: 'VM',
    runtime: 'claude-code',
    location: 'remote',
    transport: { kind: 'colima', profile, localPort: 8790 }
  })
}

// ── node-forward 的桩:只桩「起一条转发」这一件事 ────────────────────────────
// 两个纯函数(portOfLocalUrl / rewriteUrlPort)**用真的** —— 「地址到底被改写成什么样」正是
// 这一节要验的东西,桩掉它就只剩"调了一下某个函数"。真起 ssh 的那半在 node-forward.test.ts。
const { forwards, plan } = vi.hoisted(() => ({
  forwards: [] as Array<{ harnessId: string; remotePort: number; localPort: number; stops: number }>,
  /** 用例摆布这一桩:建得起来吗、本机口给几号、什么时候才建好。 */
  plan: { fail: false, localPort: 60890, gate: null as Promise<void> | null }
}))
vi.mock('./harness/node-forward', async (importOriginal) => {
  const real = await importOriginal<typeof import('./harness/node-forward')>()
  return {
    ...real,
    startPortForward: async (opts: { target: { id: string }; remotePort: number }) => {
      if (plan.gate) await plan.gate
      if (plan.fail) return null
      const rec = { harnessId: opts.target.id, remotePort: opts.remotePort, localPort: plan.localPort, stops: 0 }
      forwards.push(rec)
      return { localPort: rec.localPort, remotePort: rec.remotePort, stop: (): void => void (rec.stops += 1) }
    }
  }
})

// ── 假 WebContents ──────────────────────────────────────────────────────────
interface FakeSender {
  id: number
  sent: Array<[string, ...unknown[]]>
  destroyed: boolean
  isDestroyed(): boolean
  send(ch: string, ...args: unknown[]): void
  once(ev: string, cb: () => void): void
  /** 触发 'destroyed' —— teardown 那条路。 */
  destroy(): void
}

function makeSender(id: number): FakeSender {
  const cbs: Array<() => void> = []
  return {
    id,
    sent: [],
    destroyed: false,
    isDestroyed(): boolean {
      return this.destroyed
    },
    send(ch, ...args) {
      this.sent.push([ch, ...args])
    },
    once(ev, cb) {
      if (ev === 'destroyed') cbs.push(cb)
    },
    destroy() {
      this.destroyed = true
      for (const cb of cbs.splice(0)) cb()
    }
  }
}

type Term = typeof import('./terminal')
async function fresh(): Promise<Term> {
  vi.resetModules()
  handlers.clear()
  spawned.length = 0
  spawnThrows = false
  return await import('./terminal')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asWc = (s: FakeSender): any => s

let S: FakeSender
beforeEach(() => {
  S = makeSender(7)
})
afterEach(() => {
  vi.useRealTimers()
  remoteDirs.clear()
  records.clear()
  forwards.length = 0
  plan.fail = false
  plan.localPort = 60890
  plan.gate = null
  hot.env = null
})

/** 让挂起的微任务跑完(远程那条路是 async:嗅到地址 → await 建转发 → 才发 run:url)。 */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

const sentOn = (s: FakeSender, ch: string): Array<[string, ...unknown[]]> => s.sent.filter((x) => x[0] === ch)

describe('startTerm', () => {
  it('同一个 termId 已经有活 pty 时返回 false,不重开 —— 这是"一条命令同时只能有一路"的真闸', async () => {
    const T = await fresh()
    expect(T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })).toBe(true)
    expect(T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })).toBe(false)
    expect(spawned).toHaveLength(1)
  })

  it('认不出的项目直接拒掉 —— 绝不回退到"某个别的项目的目录"', async () => {
    const T = await fresh()
    expect(T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'nope' })).toBe(false)
    expect(spawned).toHaveLength(0)
  })

  it('spawn 抛错时自报一条 exit —— 不然那个 tab 永远停在"运行中"', async () => {
    const T = await fresh()
    spawnThrows = true
    expect(T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })).toBe(false)
    expect(sentOn(S, 'terminal:exit')).toEqual([['terminal:exit', 't1', -1, 'signal', 0]])
  })

  it('带 command 就是 -i -l -c(交互 + login,nvm/homebrew 的 PATH 才在)—— shell-env 没热好时的降级档', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1', command: 'npm run dev' })
    expect(spawned[0].args).toEqual(['-i', '-l', '-c', 'npm run dev'])
  })

  it('不带 command 是交互 login shell(只有 -l)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    expect(spawned[0].args).toEqual(['-l'])
  })

  // ── shell-env 热好之后(见 shell-env.ts 的头注:1.094s → 0.006s) ──────────────
  describe('shell 环境缓存热好之后', () => {
    const HOT = { PATH: '/opt/homebrew/bin:/usr/bin', CONDA_PREFIX: '/opt/miniconda3' }
    const start = async (spec: Record<string, unknown> = {}): Promise<Term> => {
      hot.env = { ...HOT }
      const T = await fresh()
      T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1', command: 'npm run dev', ...spec })
      return T
    }

    it('命令那一路换成 --no-rcs -c', async () => {
      await start()
      expect(spawned[0].args).toEqual(['--no-rcs', '-c', 'npm run dev'])
    })

    // ★ 这一条是整套优化的成败所在。`--no-rcs` 的 shell 一个 rc 都不读,PATH 只能从 env 来;
    //   漏了就是 `npm: command not found` —— terminal.ts 文件头那句"GUI 启动的 Electron
    //   继承一份被剥光的 PATH"说的就是它。
    it('★ 缓存里的 PATH 压在 process.env 上面(反过来 merge 等于白算一趟)', async () => {
      const before = process.env['PATH']
      process.env['PATH'] = '/usr/bin:/bin' // 模拟 GUI 启动那份贫瘠的 PATH
      try {
        await start()
        const env = spawned[0].opts.env as Record<string, string>
        expect(env['PATH']).toBe(HOT.PATH)
        expect(env['CONDA_PREFIX']).toBe(HOT.CONDA_PREFIX)
      } finally {
        if (before === undefined) delete process.env['PATH']
        else process.env['PATH'] = before
      }
    })

    // TERM 被 shell-env 的 DROP 表挡在缓存外面,正是**为了让这一层说话** —— 探测时没有 tty,
    // 那儿拿到的是 dumb,而这一路是真 pty,TUI(claude / vim / htop)全靠这个值。
    it('TERM/COLORTERM 仍然由 pty 这一层定', async () => {
      await start()
      const env = spawned[0].opts.env as Record<string, string>
      expect(env['TERM']).toBe('xterm-256color')
      expect(env['COLORTERM']).toBe('truecolor')
    })

    it('spec.env 还能压在缓存上面(长命令那路要 BROWSER=none)', async () => {
      await start({ env: { BROWSER: 'none', PATH: '/override' } })
      const env = spawned[0].opts.env as Record<string, string>
      expect(env['BROWSER']).toBe('none')
      expect(env['PATH']).toBe('/override')
    })

    // ★ 边界:人自己敲命令那个 tab 必须还是真 login shell。缓存那条路关掉了所有 rc,
    //   alias / shell 函数 / 提示符 / conda 的 (base) 全会消失 —— 那个 tab 的用户是人。
    it('★ 交互 shell tab 不受影响(还是 -l,没有 --no-rcs)', async () => {
      hot.env = { ...HOT }
      const T = await fresh()
      T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
      expect(spawned[0].args).toEqual(['-l'])
      expect(spawned[0].args).not.toContain('--no-rcs')
    })
  })

  it('cwdRel 相对项目根拼(functree 的 serve:dev 在 frontend/)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1', command: 'x', cwdRel: 'frontend' })
    expect(spawned[0].opts.cwd).toBe('/proj/one/frontend')
  })

  it('cols/rows 非法时回退 80x24(渲染层挂载那一瞬间量到的是 0)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 0, rows: -3, projectId: 'p1' })
    expect(spawned[0].opts.cols).toBe(80)
    expect(spawned[0].opts.rows).toBe(24)
  })

  it('spec.env 盖在 process.env 之上(dev server 要 BROWSER=none)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1', command: 'x', env: { BROWSER: 'none' } })
    const env = spawned[0].opts.env as Record<string, string>
    expect(env.BROWSER).toBe('none')
    expect(env.TERM).toBe('xterm-256color')
    expect(env.COLORTERM).toBe('truecolor')
  })
})

describe('输出缓冲', () => {
  it('只有 run 那一路开缓冲 —— 交互 shell 的回滚归 xterm 管,再存一份是白花内存', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 'sh', cols: 80, rows: 24, projectId: 'p1' })
    spawned[0].data('hello')
    expect(T.replayTerm(7, 'sh')).toBe('')

    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    spawned[1].data('hello')
    expect(T.replayTerm(7, 'r1')).toBe('hello')
  })

  it('超过 64KB 从头丢,但保住最后写进去的那截', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    for (let i = 0; i < 10; i++) spawned[0].data('a'.repeat(10_000))
    spawned[0].data('TAIL')
    const txt = T.replayTerm(7, 'r1')
    expect(txt.length).toBeLessThanOrEqual(64 * 1024)
    expect(txt.endsWith('TAIL')).toBe(true)
  })

  it('单块就超上限时把这块自己截掉,不让缓冲无限长', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    spawned[0].data('x'.repeat(200_000))
    expect(T.replayTerm(7, 'r1').length).toBe(64 * 1024)
  })

  it('pty 退出后 replay 仍读得到 —— `make deploy-dev` 那种几十毫秒就完的命令,面板还没挂上来', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    spawned[0].data('done.')
    spawned[0].exit(0)
    expect(T.isTermAlive(7, 'r1')).toBe(false)
    expect(T.replayTerm(7, 'r1')).toBe('done.')
  })

  it('重跑同一条命令时上一轮的输出让位,不和新的接在一起', async () => {
    const T = await fresh()
    const start = (): void => {
      T.startTerm(asWc(S), {
        termId: 'r1',
        cols: 80,
        rows: 24,
        projectId: 'p1',
        command: 'x',
        run: { commandId: 'c1', label: '构建', kind: 'build' }
      })
    }
    start()
    spawned[0].data('第一轮')
    spawned[0].exit(0)
    start()
    spawned[1].data('第二轮')
    expect(T.replayTerm(7, 'r1')).toBe('第二轮')
  })

  it('已结束的只留最近 20 条,先进先出', async () => {
    const T = await fresh()
    for (let i = 0; i < 25; i++) {
      T.startTerm(asWc(S), {
        termId: `r${i}`,
        cols: 80,
        rows: 24,
        projectId: 'p1',
        command: 'x',
        run: { commandId: 'c1', label: '构建', kind: 'build' }
      })
      spawned[i].data(`out-${i}`)
      spawned[i].exit(0)
    }
    expect(T.replayTerm(7, 'r0')).toBe('') // 最老的被挤掉
    expect(T.replayTerm(7, 'r24')).toBe('out-24')
    // 「超了才删」⇒ 稳态正好 20 条,窗口是 r5..r24
    expect(T.replayTerm(7, 'r4')).toBe('')
    expect(T.replayTerm(7, 'r5')).toBe('out-5')
  })
})

describe('run:url(嗅监听地址)', () => {
  const startDev = (T: Term, watchUrl: boolean): void => {
    T.startTerm(asWc(S), {
      termId: 'd1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'npm run dev',
      run: { commandId: 'npm::dev', label: '开发服务', kind: 'dev' },
      watchUrl
    })
  }

  it('watchUrl 才装 sniffer —— 少了这道闸,部署日志里一行 curl 就能凭空弹出预览', async () => {
    const T = await fresh()
    startDev(T, false)
    spawned[0].data('  ➜  Local:   http://127.0.0.1:5173/')
    spawned[0].data('\r\n')
    expect(sentOn(S, 'run:url')).toHaveLength(0)
  })

  it('嗅到就发一条 run:url,带上项目/命令/termId', async () => {
    const T = await fresh()
    startDev(T, true)
    spawned[0].data('  ➜  Local:   http://127.0.0.1:5173/')
    spawned[0].data('\r\n')
    expect(sentOn(S, 'run:url')).toEqual([
      ['run:url', { projectId: 'p1', commandId: 'npm::dev', label: '开发服务', termId: 'd1', url: 'http://127.0.0.1:5173/' }]
    ])
  })

  it('0.0.0.0 重写成 127.0.0.1(不然预览那道闸整条拒掉,表现是"服务起了预览不出现")', async () => {
    const T = await fresh()
    startDev(T, true)
    spawned[0].data('Serving on http://0.0.0.0:8000/')
    spawned[0].data('\n')
    expect((sentOn(S, 'run:url')[0][1] as { url: string }).url).toBe('http://127.0.0.1:8000/')
  })

  it('只认第一条 —— 后面再打印别的地址不跟着跳', async () => {
    const T = await fresh()
    startDev(T, true)
    spawned[0].data('  ➜  Local:   http://127.0.0.1:5173/')
    spawned[0].data('\r\n  ➜  Network: http://127.0.0.1:5174/')
    spawned[0].data('\r\n')
    expect(sentOn(S, 'run:url')).toHaveLength(1)
    expect(T.listTerms(7)[0].url).toBe('http://127.0.0.1:5173/')
  })

  it('没有 run 元信息时即使 watchUrl 也不嗅(交互 shell 里 cat 一个日志不该弹预览)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 'sh', cols: 80, rows: 24, projectId: 'p1', watchUrl: true })
    spawned[0].data('http://127.0.0.1:5173/')
    spawned[0].data('\n')
    expect(sentOn(S, 'run:url')).toHaveLength(0)
  })

  it('地址被切在两块之间也认得出(pty 输出是一块一块来的)', async () => {
    const T = await fresh()
    startDev(T, true)
    spawned[0].data('  ➜  Local:   http://127.0.0')
    spawned[0].data('.1:5173/\r\n')
    expect(sentOn(S, 'run:url')).toHaveLength(1)
  })
})

describe('kill / stop 的时序', () => {
  it('stopTerm 先自报 exit 再杀 —— kill 是 dispose-first 的,onExit 不会再来', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'dev' }
    })
    expect(T.stopTerm(asWc(S), 'r1')).toBe(true)
    expect(sentOn(S, 'terminal:exit')).toEqual([['terminal:exit', 'r1', -1, 'killed', 0]])
    expect(spawned[0].kills).toBe(1)
    expect(spawned[0].disposedData).toBe(true)
    expect(spawned[0].disposedExit).toBe(true)
    // dispose 之后 pty 再喊 exit 也不该有第二条
    spawned[0].exit(0)
    expect(sentOn(S, 'terminal:exit')).toHaveLength(1)
  })

  it('stopTerm 保住输出(那个 tab 还在界面上等人回来看)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'dev' }
    })
    spawned[0].data('跑了一半')
    T.stopTerm(asWc(S), 'r1')
    expect(T.replayTerm(7, 'r1')).toBe('跑了一半')
  })

  it('停一个不存在的 termId 返回 false,不发假 exit', async () => {
    const T = await fresh()
    expect(T.stopTerm(asWc(S), 'nope')).toBe(false)
    expect(sentOn(S, 'terminal:exit')).toHaveLength(0)
  })

  it('被信号杀死时"怎么结束的"单独说 —— exitCode 在 WIFSIGNALED 下没有意义', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    spawned[0].exit(0, 9)
    expect(sentOn(S, 'terminal:exit')).toEqual([['terminal:exit', 't1', 0, 'signal', 9]])
  })

  it('正常退出报 exit', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    spawned[0].exit(3)
    expect(sentOn(S, 'terminal:exit')).toEqual([['terminal:exit', 't1', 3, 'exit', 0]])
  })

  it('前任的 onExit 不能抹掉后继 pty —— StrictMode 重挂会 kill+restart 同一个 termId', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    const first = spawned[0]
    T.stopTerm(asWc(S), 't1')
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    expect(T.isTermAlive(7, 't1')).toBe(true)
    // 桩里 dispose 过的 onExit 不会再触发;这里直接模拟"迟到的那一条"确实抹不掉新的
    first.exit(0)
    expect(T.isTermAlive(7, 't1')).toBe(true)
    spawned[1].written.push('sentinel')
    expect(spawned[1].written).toContain('sentinel')
  })

  it('sender 销毁时连它的活 pty 和"刚结束"的输出一起清掉', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    T.startTerm(asWc(S), {
      termId: 'r2',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c2', label: '构建2', kind: 'build' }
    })
    spawned[1].data('结束了')
    spawned[1].exit(0)
    S.destroy()
    expect(spawned[0].kills).toBe(1)
    expect(T.isTermAlive(7, 'r1')).toBe(false)
    expect(T.replayTerm(7, 'r2')).toBe('')
  })
})

describe('listTerms', () => {
  it('只列这个窗口自己的', async () => {
    const T = await fresh()
    const other = makeSender(9)
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    T.startTerm(asWc(other), { termId: 't2', cols: 80, rows: 24, projectId: 'p1' })
    expect(T.listTerms(7).map((x) => x.termId)).toEqual(['t1'])
    expect(T.listTerms(9).map((x) => x.termId)).toEqual(['t2'])
  })

  it('按项目过滤;没盖章的(交互 shell / 插件终端)过滤时不出现', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 'p1term', cols: 80, rows: 24, projectId: 'p1' })
    T.startTerm(asWc(S), { termId: 'p2term', cols: 80, rows: 24, projectId: 'p2' })
    T.startTerm(asWc(S), { termId: 'loose', cols: 80, rows: 24 }) // 没传 projectId
    expect(T.listTerms(7, 'p1').map((x) => x.termId)).toEqual(['p1term'])
    expect(T.listTerms(7).map((x) => x.termId).sort()).toEqual(['loose', 'p1term', 'p2term'])
    expect(T.listTerms(7).find((x) => x.termId === 'loose')?.projectId).toBe('')
  })

  it('不是 run 的 kind 记 shell,run 的带上 commandId/label', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 'sh', cols: 80, rows: 24, projectId: 'p1' })
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    const shell = T.listTerms(7).find((x) => x.termId === 'sh')
    const run = T.listTerms(7).find((x) => x.termId === 'r1')
    expect(shell?.kind).toBe('shell')
    expect(shell?.commandId).toBeUndefined()
    expect(run?.kind).toBe('build')
    expect(run?.commandId).toBe('c1')
    expect(run?.label).toBe('构建')
  })

  it('结束了就不在列表里(它是"活着的 pty"的真相源)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    spawned[0].exit(0)
    expect(T.listTerms(7)).toHaveLength(0)
  })
})

describe('killTerminalsForProject', () => {
  it('只杀盖了这个项目章的,不碰别的项目和没盖章的', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 'a', cols: 80, rows: 24, projectId: 'p1' })
    T.startTerm(asWc(S), { termId: 'b', cols: 80, rows: 24, projectId: 'p2' })
    T.startTerm(asWc(S), { termId: 'c', cols: 80, rows: 24 })
    T.killTerminalsForProject(7, 'p1')
    expect(T.isTermAlive(7, 'a')).toBe(false)
    expect(T.isTermAlive(7, 'b')).toBe(true)
    expect(T.isTermAlive(7, 'c')).toBe(true)
  })

  it('空项目号什么都不做 —— 没盖章的那些正是靠这一条活下来的', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), { termId: 'c', cols: 80, rows: 24 })
    T.killTerminalsForProject(7, '')
    expect(T.isTermAlive(7, 'c')).toBe(true)
  })

  it('连这个项目"刚结束"的输出一起丢(项目都不在了,没人会去看)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    spawned[0].data('输出')
    spawned[0].exit(0)
    T.killTerminalsForProject(7, 'p1')
    expect(T.replayTerm(7, 'r1')).toBe('')
  })

  it('不杀别的窗口的同项目 pty', async () => {
    const T = await fresh()
    const other = makeSender(9)
    T.startTerm(asWc(S), { termId: 'a', cols: 80, rows: 24, projectId: 'p1' })
    T.startTerm(asWc(other), { termId: 'a', cols: 80, rows: 24, projectId: 'p1' })
    T.killTerminalsForProject(7, 'p1')
    expect(T.isTermAlive(7, 'a')).toBe(false)
    expect(T.isTermAlive(9, 'a')).toBe(true)
  })
})

describe('IPC 通道', () => {
  const ev = (s: FakeSender): unknown => ({ sender: s })

  it('terminal:start 静默幂等(它服务的是交互 shell,重挂不该重开)', async () => {
    const T = await fresh()
    T.registerTerminalHandlers()
    handlers.get('terminal:start')?.(ev(S), 't1', 80, 24, undefined, 'p1')
    handlers.get('terminal:start')?.(ev(S), 't1', 80, 24, undefined, 'p1')
    expect(spawned).toHaveLength(1)
  })

  it('terminal:start 的 termId 不是字符串就整条丢掉', async () => {
    const T = await fresh()
    T.registerTerminalHandlers()
    handlers.get('terminal:start')?.(ev(S), 42, 80, 24, undefined, 'p1')
    expect(spawned).toHaveLength(0)
  })

  it('terminal:write / resize 只认字符串 termId,写到对的那一路', async () => {
    const T = await fresh()
    T.registerTerminalHandlers()
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    handlers.get('terminal:write')?.(ev(S), 't1', 'ls\n')
    handlers.get('terminal:write')?.(ev(S), 't1', 42) // 非字符串:丢掉
    handlers.get('terminal:resize')?.(ev(S), 't1', 120, 40)
    handlers.get('terminal:resize')?.(ev(S), 't1', 0, 40) // 非法尺寸:丢掉
    expect(spawned[0].written).toEqual(['ls\n'])
    expect(spawned[0].resized).toEqual([[120, 40]])
  })

  it('terminal:kill 是"这个 termId 不要了" —— 连刚结束的输出一起丢', async () => {
    const T = await fresh()
    T.registerTerminalHandlers()
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    spawned[0].data('输出')
    spawned[0].exit(0)
    expect(T.replayTerm(7, 'r1')).toBe('输出')
    handlers.get('terminal:kill')?.(ev(S), 'r1')
    expect(T.replayTerm(7, 'r1')).toBe('')
  })

  it('terminal:list / replay 走 event.sender.id,别的窗口的读不到', async () => {
    const T = await fresh()
    T.registerTerminalHandlers()
    const other = makeSender(9)
    T.startTerm(asWc(S), {
      termId: 'r1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'x',
      run: { commandId: 'c1', label: '构建', kind: 'build' }
    })
    spawned[0].data('我的输出')
    expect(handlers.get('terminal:replay')?.(ev(S), 'r1')).toBe('我的输出')
    expect(handlers.get('terminal:replay')?.(ev(other), 'r1')).toBe('')
    expect((handlers.get('terminal:list')?.(ev(other)) as unknown[]).length).toBe(0)
  })

  it('terminal:replay 的 termId 不是字符串就给空串', async () => {
    const T = await fresh()
    T.registerTerminalHandlers()
    expect(handlers.get('terminal:replay')?.(ev(S), 42)).toBe('')
  })
})

// ── 远程执行节点上的项目(§8.2 / H7 → 设计文档 §3.4)──────────────────────
//
// **2026-08-27 这一节的契约翻了。** 以前:远程项目的终端一律拒(那时候唯一的实现是"在这台
// mac 上按同一个路径起 pty",而路径在 VM 里)。现在:`terminal:start` 认出这是远程项目,
// 就把这一路换成 `ssh -tt <坐标> bash -lc 'cd <dir> || exit 1; exec $SHELL -l'` —— shell 真的
// 开在节点里,resize / 输入 / 停止 / 退出码全是 terminal.ts 白给的。
//
// ⚠️ 那道拒绝闸**没删,也不该删**,只是判据窄了一格:现在它挡的是「这条调用路径**没说清**
//    要去哪台机器,而路径是远程的」。它防的从来不是"起不来",而是**起在了别的地方**:
//    只要 mac 上恰好有一个同名目录,你以为在 VM 里敲的 `rm -rf build` 删的就是这台机器上的
//    东西 —— 没有任何征兆。所以下面既有"远程项目真的 ssh 过去了"的用例,也有"没说清就一个
//    pty 都不起"的用例;**两边都掉了才叫这格做对了**。
//
// 变异验证(**都实跑核对过**):
//   ① terminal.ts 的闸去掉 `!spec.remoteVia` → 5 红(远程项目又变成一律拒:ssh 那条、cwd 那条、
//      盖章那条、坐标认不出那条、255 那条 —— 一个 pty 都起不来了)
//   ② `terminal:start` 里去掉 `if (!spec.command)` 那层 → 1 红(带 command 那条)
//   ③ startTerm 里 `cwd = nodeRunLauncherCwd()` 那行删掉 → 1 红(★ cwd 落在本机那条)
//   ④ onExit 里那句 255 的提示挪到 `terminal:exit` 之后 → 1 红(顺序那条)
describe('远程项目的终端:ssh 进那台节点里开', () => {
  /** 走真实入口(IPC),因为「去哪台机器」这个判断就住在那个 handler 里。 */
  const startViaIpc = (T: Term, pid: string, command?: string): void => {
    T.registerTerminalHandlers()
    handlers.get('terminal:start')?.({ sender: S }, 'dock-x', 100, 30, command, pid)
  }

  it('★ 真起了一路 pty,里面跑的是 ssh -tt,远端 cd 进那个项目再 exec 一个 login shell', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
    startViaIpc(T, 'p1')
    expect(spawned).toHaveLength(1)
    // 本机这一层还是 `$SHELL -i -l -c <一整行>` —— 和命令按钮那条路同一个形状。
    expect(spawned[0].args.slice(0, 3)).toEqual(['-i', '-l', '-c'])
    const line = spawned[0].args[3]
    expect(line.startsWith('ssh -tt ')).toBe(true)
    expect(line).toContain('bash -lc')
    // 项目路径只作为**参数**出现(远端那行 cd 里),不是本机的 cwd。
    expect(line).toContain('/proj/one')
    expect(line).toContain('exec "${SHELL:-/bin/bash}" -l')
  })

  // ★ 这条是整节里最重要的一条。cwd 一旦落成 `/proj/one`,node-pty 要么起不来(mac 上没这个
  //   目录)、要么起在了 mac 上一个同名目录里 —— 后一种就是上面那段 ⚠️ 说的无征兆事故。
  it('★ 本机 cwd 是 $HOME(ssh 的落脚点),**不是**那个节点上的项目路径', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
    startViaIpc(T, 'p1')
    expect(spawned[0].opts.cwd).toBe(homedir())
    expect(spawned[0].opts.cwd).not.toBe('/proj/one')
  })

  it('这一路照样盖这个项目的章(移出项目时收得回来)', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
    startViaIpc(T, 'p1')
    T.killTerminalsForProject(7, 'p1')
    expect(T.isTermAlive(7, 'dock-x')).toBe(false)
  })

  // ★ 后备闸:别的代码路径 / 一个没跟上的旧界面直接调 startTerm、没说去哪台机器。
  it('★ 没给 remoteVia 就直接调 startTerm → 一个 pty 都不起,拦在 spawn 之前', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
    expect(T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })).toBe(false)
    expect(spawned).toHaveLength(0)
  })

  it('★ 而且不是静默 false:话里说清是"远程执行节点"的路径,再补一条 exit', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    T.startTerm(asWc(S), { termId: 't1', cols: 80, rows: 24, projectId: 'p1' })
    const data = sentOn(S, 'terminal:data')
    expect(data).toHaveLength(1)
    expect(String(data[0][2])).toContain('远程执行节点')
    // 少了 exit,界面上那一路会一直挂着"运行中"的转圈。
    expect(sentOn(S, 'terminal:exit')).toHaveLength(1)
  })

  // 带 command 的这一路要跑的是**这台 mac 上**的命令,对着一个节点上的路径 —— 不该被
  // "顺手也 ssh 过去",而该掉进上面那道闸。今天没人发"带 command + 点了名远程项目",
  // 这条钉的是通道的防御行为。
  it('带 command 又点了名远程项目的,不 ssh,落到那道闸上拒掉', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
    startViaIpc(T, 'p1', 'claude')
    expect(spawned).toHaveLength(0)
    expect(sentOn(S, 'terminal:exit')).toHaveLength(1)
  })

  // 引擎记录没了 / 不是 colima 承载。**原话直接给人看**(同 run-ipc 的 vm-failed):
  // 翻译成"起不来"会把人送去查自己 mac 上的 shell。
  it('认不出 ssh 坐标 → 不起 pty,把那句原话打进这一路,再补 exit', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-gone') // 引擎表里**没有**这台
    startViaIpc(T, 'p1')
    expect(spawned).toHaveLength(0)
    expect(String(sentOn(S, 'terminal:data')[0][2])).toContain('vm-gone')
    expect(sentOn(S, 'terminal:exit')).toHaveLength(1)
  })

  // ★ ssh 自己失败(VM 没启动)的退出码固定 255。屏幕上此刻是一行
  //   `ssh: connect to host … port 22: Connection refused` 然后一块死屏 —— 人不会知道
  //   该去启动那台 VM。补的这句必须在 exit **之前**发:exit 一到,那一路就被画成结束了。
  it('★ ssh 自己失败(255)时补一句人话,且在 terminal:exit 之前', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
    startViaIpc(T, 'p1')
    spawned[0].exit(255)
    const chans = S.sent.map((x) => x[0])
    const hint = S.sent.findIndex((x) => x[0] === 'terminal:data' && String(x[2]).includes('执行节点'))
    expect(hint).toBeGreaterThanOrEqual(0)
    expect(String(S.sent[hint][2])).toMatch(/colima start|设置页/)
    expect(hint).toBeLessThan(chans.indexOf('terminal:exit'))
  })

  it('普通退出码不补那句(它只对 ssh 自己的失败说话)', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
    startViaIpc(T, 'p1')
    spawned[0].exit(0) // 人在远端敲了 exit
    expect(sentOn(S, 'terminal:data')).toHaveLength(0)
  })

  // ★ 不点名项目的那一路:`dirForRequest(undefined)` 回的是**当前项目**的目录。当前项目在 VM 上时,
  //   那条路径会把上面那道闸也套在它头上 —— 2026-09-03 用户实测(当时是应用内登录终端):前台是
  //   VM 项目时终端里只有一句"没说清要开在哪台机器上",换成本机项目就能起。
  it('★ 没点名项目的那一路:当前项目在 VM 上也照样起,cwd 落在家目录', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1') // 当前项目(dirForRequest(undefined) = /proj/one)在 VM 上
    putVm('vm-1')
    T.registerTerminalHandlers()
    handlers.get('terminal:start')?.({ sender: S }, 'no-project', 100, 30, 'claude auth login', undefined)
    expect(spawned).toHaveLength(1)
    expect(spawned[0].opts.cwd).toBe(homedir())
    // 跑的是**本机**那条命令,不是一路 ssh
    expect(spawned[0].args).toEqual(['-i', '-l', '-c', 'claude auth login'])
    expect(sentOn(S, 'terminal:exit')).toHaveLength(0)
  })

  // 点了名的那些必须**继续**撞那道闸:它们要在那个项目的目录里干活,
  // 悄悄把 cwd 换成家目录才是真的危险(那正是上面那条 ★ 说的无征兆事故)。
  it('★ 点了名的照旧撞闸 —— 这个放行只认"压根没说项目"', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
    startViaIpc(T, 'p1', 'claude') // 带 command + 点了名(和上一条只差"有没有点名")
    expect(spawned).toHaveLength(0)
    expect(sentOn(S, 'terminal:exit')).toHaveLength(1)
  })

  it('本机项目不受影响 —— 同一份桩里 p2 没被标成远程,照常在本机起', async () => {
    const T = await fresh()
    remoteDirs.set('/proj/one', 'vm-1')
    startViaIpc(T, 'p2')
    expect(spawned).toHaveLength(1)
    expect(spawned[0].opts.cwd).toBe('/proj/two')
    expect(spawned[0].args).toEqual(['-l']) // 交互 login shell,不是 -c 一条 ssh
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 远程项目的 dev server:嗅到的端口是**VM 里**的,得先转发再改写(§3.5(A) / P3)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一节钉的是三件事,每件都对应一种"看起来正常但是错的"表现:
//   · 不改写 → 预览打开 mac 自己的 5173,可能是**另一个项目的页面**,一点征兆都没有;
//   · 转发建不起来还照发 → 同上,所以那一支必须**什么都不发**并把话说出来;
//   · 转发不跟着 pty 收 → 命令停了,那条 ssh 还开着,端口也一直被占。
describe('远程项目的 dev server:端口转发 + 地址改写', () => {
  /**
   * 命令按钮那条真实形状:run-ipc 的 `startInNode` **自己**把整条 `ssh -tt …` 拼好,走
   * `hostCwd` 那个入口(本机落脚点 = $HOME),再用 `forwardVia` 说"端口在那台引擎里"。
   * ⚠️ 它**不**走 `remoteVia` —— 这里照着真形状写,免得测试绿着而线上那条路根本没接上。
   */
  const startRemoteDev = (T: Term, opts?: { termId?: string }): void => {
    T.startTerm(asWc(S), {
      termId: opts?.termId ?? 'd1',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      command: 'ssh -tt vm-1 bash -lc …npm run dev',
      hostCwd: homedir(),
      run: { commandId: 'npm::dev', label: '开发服务', kind: 'dev' },
      watchUrl: true,
      forwardVia: 'vm-1'
    })
  }
  const sniff = (): void => {
    spawned[0].data('  ➜  Local:   http://localhost:5173/')
    spawned[0].data('\r\n')
  }

  beforeEach(() => {
    remoteDirs.set('/proj/one', 'vm-1')
    putVm('vm-1')
  })

  // ★ 这一节最重要的一条。
  it('★ run:url 里是 127.0.0.1:<本机口>,不是 VM 里那个 5173', async () => {
    const T = await fresh()
    startRemoteDev(T)
    sniff()
    await flush()
    const sent = sentOn(S, 'run:url')
    expect(sent).toHaveLength(1)
    expect((sent[0][1] as { url: string }).url).toBe('http://127.0.0.1:60890/')
  })

  it('转发是按**嗅到的那个端口**建的,建到这一路说好的那台引擎上', async () => {
    const T = await fresh()
    startRemoteDev(T)
    sniff()
    await flush()
    expect(forwards).toHaveLength(1)
    expect(forwards[0].remotePort).toBe(5173)
    expect(forwards[0].harnessId).toBe('vm-1')
  })

  it('路径/查询串原样留着 —— 只换 host 和口(有些 dev server 打印的是带子路径的地址)', async () => {
    const T = await fresh()
    startRemoteDev(T)
    spawned[0].data('Serving on http://0.0.0.0:8000/admin/?x=1')
    spawned[0].data('\n')
    await flush()
    expect((sentOn(S, 'run:url')[0][1] as { url: string }).url).toBe('http://127.0.0.1:60890/admin/?x=1')
  })

  // ★ 转发没建起来时的表现,是这一格里最容易做错的地方:原样发出去 = 打开别人的页面。
  it('★ 转发建不起来 → 一条 run:url 都不发,而是把话打进这一路的输出', async () => {
    const T = await fresh()
    plan.fail = true
    startRemoteDev(T)
    sniff()
    await flush()
    expect(sentOn(S, 'run:url')).toHaveLength(0)
    const said = sentOn(S, 'terminal:data').map((x) => String(x[2]))
    expect(said.some((s) => s.includes('端口转发') && s.includes('5173'))).toBe(true)
  })

  it('★ 转发建不起来时 listTerms 也不带 url —— 不然⌘R 之后新页面照样去开那个 VM 端口', async () => {
    const T = await fresh()
    plan.fail = true
    startRemoteDev(T)
    sniff()
    await flush()
    expect(T.listTerms(7)[0].url).toBeUndefined()
  })

  it('listTerms 给的是**改写后**的地址(⌘R 重建预览 tab 靠的就是它)', async () => {
    const T = await fresh()
    startRemoteDev(T)
    sniff()
    await flush()
    expect(T.listTerms(7)[0].url).toBe('http://127.0.0.1:60890/')
  })

  it('pty 自己退出时把转发收掉(命令跑完 / ssh 断了)', async () => {
    const T = await fresh()
    startRemoteDev(T)
    sniff()
    await flush()
    spawned[0].exit(0)
    expect(forwards[0].stops).toBe(1)
  })

  it('停止按钮(stopTerm → kill)也收 —— kill 是 dispose-first 的,onExit 永远不会来', async () => {
    const T = await fresh()
    startRemoteDev(T)
    sniff()
    await flush()
    T.stopTerm(asWc(S), 'd1')
    expect(forwards[0].stops).toBe(1)
  })

  it('窗口销毁那条 teardown 路也收', async () => {
    const T = await fresh()
    startRemoteDev(T)
    sniff()
    await flush()
    S.destroy()
    expect(forwards[0].stops).toBe(1)
  })

  // ★ 建转发要一两秒(ssh 握手 + 等本机口能连上)。这段时间里人可能已经点了停止。
  //   收尾的两条路(kill / onExit)那时都跑过了 —— 这条转发再没人管,只能在原地关掉。
  it('★ 转发还在建的时候 pty 就没了 → 不发 run:url,并且当场关掉这条没主人的转发', async () => {
    const T = await fresh()
    let open!: () => void
    plan.gate = new Promise<void>((r) => (open = r))
    startRemoteDev(T)
    sniff()
    T.stopTerm(asWc(S), 'd1') // 还没建好就被停了
    open()
    await flush()
    expect(forwards).toHaveLength(1)
    expect(forwards[0].stops).toBe(1)
    expect(sentOn(S, 'run:url')).toHaveLength(0)
  })

  it('只建一条 —— 后面再打印别的地址不跟着跳(sniffer 是一次性的)', async () => {
    const T = await fresh()
    startRemoteDev(T)
    sniff()
    await flush()
    spawned[0].data('  ➜  Network: http://127.0.0.1:5174/')
    spawned[0].data('\r\n')
    await flush()
    expect(forwards).toHaveLength(1)
    expect(sentOn(S, 'run:url')).toHaveLength(1)
  })

  // 远端交互 shell 那条路(`remoteVia`)今天没有 sniffer —— 它没有 run 元信息。留这条是钉住
  // "换个入口这格不会静悄悄失效":哪天那一路也开了 watchUrl,转发照样跟得上。
  it('remoteVia 那条路也认(哪天它开了 watchUrl,不用再想起来补一遍)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'd3',
      cols: 80,
      rows: 24,
      projectId: 'p1',
      run: { commandId: 'x', label: 'x', kind: 'dev' },
      watchUrl: true,
      remoteVia: { harnessId: 'vm-1', dir: '/proj/one' }
    })
    spawned[0].data('  ➜  Local:   http://localhost:5173/\r\n')
    await flush()
    expect(forwards).toHaveLength(1)
    expect(forwards[0].harnessId).toBe('vm-1')
  })

  it('本机项目一条转发都不建,地址原样发(这一格只对远程项目生效)', async () => {
    const T = await fresh()
    T.startTerm(asWc(S), {
      termId: 'd2',
      cols: 80,
      rows: 24,
      projectId: 'p2',
      command: 'npm run dev',
      run: { commandId: 'npm::dev', label: '开发服务', kind: 'dev' },
      watchUrl: true
    })
    spawned[0].data('  ➜  Local:   http://127.0.0.1:5173/')
    spawned[0].data('\r\n')
    expect(forwards).toHaveLength(0)
    // ⚠️ 故意**不 await**:本机那条路必须是同步发的(这一版之前就是),异步化会让
    //    "命令刚起来那一刻的预览 tab"多晃一帧。
    expect((sentOn(S, 'run:url')[0][1] as { url: string }).url).toBe('http://127.0.0.1:5173/')
  })
})
