import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { connect, createServer, type Server } from 'net'
import { spawn, spawnSync } from 'child_process'

let userData: string

import { wrapSudoCommand, containsBareSudo, beginAskpassSession, ensureAskpassHelper } from './sudo-askpass'
import { envAskpassHelperScript } from './env-askpass'

/** `command -v <bin>` 在当前真实 PATH 下找到的绝对路径;沙盒里没有就返回 null(调用方据此跳过)。 */
function which(bin: string): string | null {
  const r = spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' })
  const out = r.stdout.trim()
  return out.length > 0 ? out : null
}

/**
 * 起一个真的 Unix socket server,行为和 `beginAskpassSession` 里的 `handleConnection` 一致:
 * 一连上就把密码写回去、`end()` 半关(模拟 sudo 真的调助手脚本要密码那一刻)。
 */
function servePasswordOnce(sockPath: string, password: string): Server {
  const srv = createServer((c) => c.end(`${password}\n`))
  srv.listen(sockPath)
  return srv
}

/**
 * 跑一遍探测链脚本,异步收集它的 stdout/stderr/退出码。**必须用 `spawn`(异步)而不是
 * `execSync`**——客户端进程和上面那个 socket server 同在这一个 vitest 的 Node 进程里,
 * `execSync` 会同步堵死事件循环,server 的 connection 回调永远排不上队,实测表现是
 * 「子进程很快退出但一个字节都没收到」,看着像探测链选错了分支,其实是测试工具本身的假阳性
 * (2026-10-20 调这份测试时真的踩了一次,备查)。
 */
function runHelperScript(scriptPath: string, env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
  // `spawn` 的第一个参数在传了自定义 `env` 时,也会用**那份 env 的 PATH**(不是当前进程的真
  // PATH)去找这个可执行文件本身——传 `'sh'` 会在我们故意收窄的测试 PATH 里找不到 `sh`,
  // 得先用真 PATH 把它解析成绝对路径。
  const shPath = which('sh')
  if (!shPath) throw new Error('这台机器上连 sh 都找不到,没法跑这组测试')
  return new Promise((resolve, reject) => {
    const child = spawn(shPath, [scriptPath], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d.toString()))
    child.stderr.on('data', (d) => (stderr += d.toString()))
    child.on('error', reject)
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('helper 脚本 5s 内没退出,大概率卡在某个探测分支里了'))
    }, 5000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, code })
    })
  })
}

describe('containsBareSudo / wrapSudoCommand', () => {
  it('detects a bare sudo invocation', () => {
    expect(containsBareSudo('sudo whoami')).toBe(true)
  })

  it('does not match sudo as a substring of another word', () => {
    expect(containsBareSudo('pseudo-thing')).toBe(false)
  })

  it('leaves doas untouched (not in v1 scope)', () => {
    expect(containsBareSudo('doas whoami')).toBe(false)
  })

  it('detects sudo chained after another command', () => {
    expect(containsBareSudo('echo hi && sudo apt-get install x')).toBe(true)
  })

  it('wraps with env + SUDO_ASKPASS and injects -A', () => {
    const out = wrapSudoCommand('sudo whoami', '/tmp/s.sock', '/tmp/helper.sh')
    expect(out).toBe(`env SELENA_ASKPASS_SOCK='/tmp/s.sock' SUDO_ASKPASS='/tmp/helper.sh' sh -c 'sudo -A whoami'`)
  })

  it('rewrites every standalone sudo in a chained command', () => {
    const out = wrapSudoCommand('sudo a && sudo b', '/s.sock', '/h.sh')
    expect(out).toContain('sudo -A a && sudo -A b')
  })

  it('escapes single quotes already present in the command', () => {
    const out = wrapSudoCommand(`sudo echo 'hi'`, '/s.sock', '/h.sh')
    expect(out).toBe(`env SELENA_ASKPASS_SOCK='/s.sock' SUDO_ASKPASS='/h.sh' sh -c 'sudo -A echo '\\''hi'\\'''`)
  })

  it('quotes paths that contain spaces (e.g. "Application Support")', () => {
    const out = wrapSudoCommand(
      'sudo whoami',
      '/tmp/s ock.sock',
      '/Users/x/Library/Application Support/selena/selena-askpass.sh'
    )
    expect(out).toBe(
      `env SELENA_ASKPASS_SOCK='/tmp/s ock.sock' SUDO_ASKPASS='/Users/x/Library/Application Support/selena/selena-askpass.sh' sh -c 'sudo -A whoami'`
    )
  })
})

describe('beginAskpassSession', () => {
  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), 'selena-askpass-userdata-'))
  })

  afterEach(() => {
    rmSync(userData, { recursive: true, force: true })
  })

  it('passes non-sudo commands through unchanged and does not listen on anything', () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r1',
      command: 'echo hi',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).toBe('echo hi')
    session.dispose()
  })

  it('本机 sudo 才改写命令,并带上本机身份当凭据卡的目标', () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r-local',
      command: 'sudo whoami',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async () => null
    })
    expect(session.command).toContain('sudo -A whoami')
    expect(session.target?.scope).toBe('local')
    expect(session.target?.host).toBeTruthy()
    session.dispose()
  })

  it('ssh 对端的 sudo 原样放行 —— 本机 socket 送不到对端,改写只会换一句更难懂的报错', () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r-ssh',
      command: 'ssh nas sudo reboot',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).toBe('ssh nas sudo reboot')
    expect(session.target).toEqual({ scope: 'remote', via: 'ssh', host: 'nas' })
    session.dispose()
  })

  it('一条命令里的 sudo 落在不同机器上 → 判不准,一律不改写', () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r-mixed',
      command: 'sudo id && ssh nas sudo id',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).toBe('sudo id && ssh nas sudo id')
    expect(session.target?.scope).toBe('unknown')
    session.dispose()
  })

  // 2026-12-13:提交信息 heredoc 里的字面 sudo 被改成了 `sudo -A`。文本里的 sudo 不是提权:
  // 命令一个字节不动、不开 socket(onPasswordNeeded 永远不会被调到)。
  it('sudo 只出现在 heredoc 正文 / 引号文本里 → 原样放行,不改写', () => {
    for (const cmd of [
      "git commit -F - <<'EOF'\nfix: 填了密码 sudo 仍报错\n\nsudo 调 helper 时\nEOF",
      'git commit -m "要先 sudo 一下"'
    ]) {
      const session = beginAskpassSession({
        runId: 'r-text',
        command: cmd,
        signal: new AbortController().signal,
        helperDir: userData,
        onPasswordNeeded: async () => 'never-called'
      })
      expect(session.command).toBe(cmd)
      session.dispose()
    }
  })

  // 2026-10-19 用户翻出的一张真实失败截图里那条命令就长这样(`colima ssh … -- env -i sudo
  // kill`)。那次挂的是另一个 bug(路径没加引号,见文档附录 A.2),但 `env -i` 这一层即使
  // 在本机也一样会把通道掐掉,而症状是一句看着像"配置坏了"的报错。
  it('命令自己带 env -i → 不挂通道,原样放行(我们设的环境变量会被它擦掉)', () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r-envi',
      command: 'env -i sudo whoami',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).toBe('env -i sudo whoami')
    // 归属还是本机 —— 不挂通道不等于判不出目标,卡片上那一行照样要能写对。
    expect(session.target?.scope).toBe('local')
    session.dispose()
  })

  it('delivers the password returned by onPasswordNeeded to the connecting socket', async () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r2',
      command: 'sudo whoami',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async (attempt) => {
        expect(attempt).toBe(1)
        return 'hunter2'
      }
    })
    const match = session.command.match(/SELENA_ASKPASS_SOCK='([^']+)'/)
    expect(match).toBeTruthy()
    const sockPath = match![1]

    const received = await new Promise<string>((resolve, reject) => {
      const sock = connect(sockPath)
      let buf = ''
      sock.on('data', (d) => (buf += d.toString()))
      sock.on('end', () => resolve(buf))
      sock.on('error', reject)
    })
    expect(received).toBe('hunter2\n')
    session.dispose()
  })

  // 2026-12-13 手机上两次 sudo 都秒败的那个形状:sudo 调 helper 时 stdin 是 /dev/null,`nc -U`
  // 一连上就半关闭写端;而人要过十几秒才在卡上填完。上面那条用例客户端从不半关、密码当场就回,
  // 所以 server 漏了 `allowHalfOpen` 它也一直绿。这条两样都造出来:先 `end()`,密码晚到。
  it('★ 客户端一连上就半关闭(nc 读到 stdin EOF),密码晚到也照样送得回去', async () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r-halfclose',
      command: 'sudo whoami',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: () => new Promise((r) => setTimeout(() => r('hunter2'), 150))
    })
    const sockPath = session.command.match(/SELENA_ASKPASS_SOCK='([^']+)'/)![1]

    const received = await new Promise<string>((resolve, reject) => {
      const sock = connect({ path: sockPath, allowHalfOpen: true })
      let buf = ''
      sock.on('connect', () => sock.end())
      sock.on('data', (d) => (buf += d.toString()))
      sock.on('end', () => resolve(buf))
      sock.on('error', reject)
    })
    expect(received).toBe('hunter2\n')
    session.dispose()
  })

  it('stops after the user cancels (returns null) instead of relistening', async () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r3',
      command: 'sudo whoami',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async () => null
    })
    const sockPath = session.command.match(/SELENA_ASKPASS_SOCK='([^']+)'/)![1]

    await new Promise<void>((resolve, reject) => {
      const sock = connect(sockPath)
      sock.resume()
      sock.on('close', () => resolve())
      sock.on('error', reject)
    })

    // Give dispose() a tick to actually remove the socket file / stop listening.
    await new Promise((r) => setTimeout(r, 20))
    await expect(
      new Promise((resolve, reject) => {
        const sock = connect(sockPath)
        sock.on('connect', resolve)
        sock.on('error', reject)
      })
    ).rejects.toBeTruthy()
  })

  it('destroys the connection without prompting once attempts exceed the cap', async () => {
    let calls = 0
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r4',
      command: 'sudo whoami',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async (attempt) => {
        calls += 1
        return 'wrong'.repeat(attempt)
      }
    })
    const sockPath = session.command.match(/SELENA_ASKPASS_SOCK='([^']+)'/)![1]

    const connectOnce = (): Promise<void> =>
      new Promise((resolve, reject) => {
        const sock = connect(sockPath)
        sock.resume() // put the stream in flowing mode so 'end'/'close' are actually emitted
        sock.on('close', () => resolve())
        sock.on('error', reject)
      })

    await connectOnce()
    await connectOnce()
    await connectOnce()
    // 4th attempt exceeds MAX_ATTEMPTS (3) — must be destroyed without calling onPasswordNeeded again.
    await connectOnce()
    expect(calls).toBe(3)
  })

  it('tears down the socket on abort', async () => {
    const controller = new AbortController()
    const session = beginAskpassSession({
      runId: 'r5',
      command: 'sudo whoami',
      signal: controller.signal,
      helperDir: userData,
      onPasswordNeeded: async () => new Promise(() => {}) // never resolves
    })
    const sockPath = session.command.match(/SELENA_ASKPASS_SOCK='([^']+)'/)![1]
    controller.abort()
    await new Promise((r) => setTimeout(r, 20))
    await expect(
      new Promise((resolve, reject) => {
        const sock = connect(sockPath)
        sock.on('connect', resolve)
        sock.on('error', reject)
      })
    ).rejects.toBeTruthy()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// P2 task #11:助手脚本自己的探测链(需求文档 §7.2/§7.3 —— colima 的 Ubuntu 镜像不保证有
// 支持 Unix domain socket 的 `nc`)。上面那组测的是 TypeScript 这一侧的逻辑;这一组测的是
// **落盘的那份 shell 脚本本身**,用 `spawn` 真的跑给不同的 PATH 看,不是读字符串猜它会怎么跑。
// ─────────────────────────────────────────────────────────────────────────────
describe('ensureAskpassHelper 的探测链(nc -U → socat → python3,P2 task #11)', () => {
  let dir: string
  let scriptPath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'selena-askpass-probe-'))
    scriptPath = ensureAskpassHelper(dir)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('落盘的脚本可执行,三个分支按 nc → socat → python3 的顺序出现', () => {
    const content = readFileSync(scriptPath, 'utf8')
    const atNc = content.indexOf('nc_supports_unix')
    const atSocat = content.indexOf('socat -u')
    const atPython = content.indexOf('python3 -c')
    expect(atNc).toBeGreaterThan(-1)
    expect(atSocat).toBeGreaterThan(atNc)
    expect(atPython).toBeGreaterThan(atSocat)
  })

  // 他 Mac 上 2026-12-13 还是 10-19 那份 44 字节初版(只有一句 `exec nc -U`)——原先是
  // existsSync 守卫,装过一次就再也不换。
  it('磁盘上已有一份旧版脚本 → 换成当前版本(按内容判,不按在不在判)', () => {
    writeFileSync(scriptPath, '#!/bin/sh\nexec nc -U "$SELENA_ASKPASS_SOCK"\n')
    const again = ensureAskpassHelper(dir)
    expect(again).toBe(scriptPath)
    expect(readFileSync(scriptPath, 'utf8')).toContain('socat -u')
  })

  it('PATH 上只有 python3 → 走 python3 分支,真的把密码转发出来', async () => {
    const py = which('python3')
    if (!py) return // 沙盒没有 python3 就跳过,别把环境缺陷误判成产品 bug
    const bin = mkdtempSync(join(tmpdir(), 'selena-askpass-bin-'))
    try {
      symlinkSync(py, join(bin, 'python3'))
      const sockPath = join(dir, 'py.sock')
      const srv = servePasswordOnce(sockPath, 'hunter2')
      try {
        const { stdout, code } = await runHelperScript(scriptPath, { PATH: bin, SELENA_ASKPASS_SOCK: sockPath })
        expect(stdout).toBe('hunter2\n')
        expect(code).toBe(0)
      } finally {
        srv.close()
      }
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('PATH 上没有 nc、只有 socat → 跳过 nc 分支直接走 socat,不会卡在中间', async () => {
    const socat = which('socat')
    if (!socat) return
    const bin = mkdtempSync(join(tmpdir(), 'selena-askpass-bin-'))
    try {
      symlinkSync(socat, join(bin, 'socat'))
      const sockPath = join(dir, 'socat.sock')
      const srv = servePasswordOnce(sockPath, 'hunter2')
      try {
        const { stdout, code } = await runHelperScript(scriptPath, { PATH: bin, SELENA_ASKPASS_SOCK: sockPath })
        expect(stdout).toBe('hunter2\n')
        expect(code).toBe(0)
      } finally {
        srv.close()
      }
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('三样都没有 → 不假装成功,exit 非 0 且 stderr 写清楚原因', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'selena-askpass-bin-empty-'))
    try {
      const sockPath = join(dir, 'none.sock')
      const { stdout, stderr, code } = await runHelperScript(scriptPath, { PATH: bin, SELENA_ASKPASS_SOCK: sockPath })
      expect(stdout).toBe('')
      expect(code).not.toBe(0)
      expect(stderr).toContain('没有 nc -U / socat / python3')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('假 nc 自称支持 -U(帮助文本里有 "Unix")→ 即使 socat 也在场,也优先走它而不是跳过去', async () => {
    const socat = which('socat')
    if (!socat) return
    const bin = mkdtempSync(join(tmpdir(), 'selena-askpass-bin-'))
    try {
      // 假 nc 自己用绝对路径调真 socat 转发(不依赖它被放进这个受限 PATH),并打一个
      // `NC:` 前缀——这是唯一能分辨「探测链真的选了 nc 分支」而不是侥幸殊途同归的办法。
      writeFileSync(
        join(bin, 'nc'),
        `#!/bin/sh\ncase "$1" in\n  -h) echo "usage: nc [-options] ... -U Use UNIX domain socket"; exit 0 ;;\n  -U) shift; printf 'NC:'; exec '${socat}' STDIO UNIX-CONNECT:"$1" ;;\nesac\nexit 1\n`,
        { mode: 0o755 }
      )
      const sockPath = join(dir, 'fakenc-ok.sock')
      const srv = servePasswordOnce(sockPath, 'hunter2')
      try {
        const { stdout, code } = await runHelperScript(scriptPath, { PATH: bin, SELENA_ASKPASS_SOCK: sockPath })
        expect(stdout).toBe('NC:hunter2\n')
        expect(code).toBe(0)
      } finally {
        srv.close()
      }
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('假 nc 不支持 -U(帮助文本里没有 "unix")→ 不瞎用它,摔给 socat', async () => {
    const socat = which('socat')
    if (!socat) return
    const bin = mkdtempSync(join(tmpdir(), 'selena-askpass-bin-'))
    try {
      // 模拟 netcat-traditional:-h 不提 Unix socket,真传 -U 会报「不认识这个选项」。
      writeFileSync(
        join(bin, 'nc'),
        `#!/bin/sh\ncase "$1" in\n  -h) echo "usage: nc [-hlnruz] [-i interval] [-p port] [hostname] [port]"; exit 1 ;;\n  *) echo "nc: invalid option -- 'U'" >&2; exit 1 ;;\nesac\n`,
        { mode: 0o755 }
      )
      symlinkSync(socat, join(bin, 'socat'))
      const sockPath = join(dir, 'fakenc-bad.sock')
      const srv = servePasswordOnce(sockPath, 'hunter2')
      try {
        const { stdout, code } = await runHelperScript(scriptPath, { PATH: bin, SELENA_ASKPASS_SOCK: sockPath })
        // 没有 `NC:` 前缀 —— 证明走的是 socat,不是那个不支持 -U 的假 nc。
        expect(stdout).toBe('hunter2\n')
        expect(code).toBe(0)
      } finally {
        srv.close()
      }
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })
})

// helper 继承的是 sudo 那条命令的 stdin。三种 stdin 都要:密码晚到也拿得到、拿到就退、不吞命令的输入。
// 2026-12-29:开源仓库的 CI 上有 nc、本机没有,才撞出来 nc 那条分支拿到密码也不退。
describe('helper 不碰命令自己的 stdin', () => {
  const ncHasUnix = /unix/i.test(spawnSync('sh', ['-c', 'nc -h 2>&1'], { encoding: 'utf8', timeout: 2_000 }).stdout ?? '')
  const bridges = [ncHasUnix && 'nc', which('socat') && 'socat', which('python3') && 'python3'].filter((x) => typeof x === 'string')
  const scripts = [
    ['sudo', 'SELENA_ASKPASS_SOCK', (d: string) => ensureAskpassHelper(d)],
    [
      '插件',
      'ACME_SOCK',
      (d: string) => {
        const p = join(d, 'acme.sh')
        writeFileSync(p, envAskpassHelperScript('ACME', 'acme'))
        return p
      }
    ]
  ] as const

  for (const bridge of bridges) {
    it.each(scripts)(`${bridge} · %s 的脚本`, async (_n, sockVar, make) => {
      const dir = mkdtempSync(join(tmpdir(), 'selena-askpass-stdin-'))
      const sockPath = join(dir, 's.sock')
      const srv = createServer({ allowHalfOpen: true }, (c) => {
        c.on('error', () => {}).resume()
        setTimeout(() => c.end('hunter2\n'), 900) // 晚于 socat 默认的 0.5s
      })
      try {
        const bin = join(dir, 'bin')
        mkdirSync(bin)
        symlinkSync(String(which(bridge)), join(bin, bridge))
        const env = { S: make(dir), CAT: String(which('cat')), PATH: bin, [sockVar]: sockPath }
        await new Promise<void>((r) => srv.listen(sockPath, r))
        const run = (script: string): Promise<string> =>
          new Promise((resolve) => {
            // stdin 是一根一直不关的管道
            const child = spawn(String(which('sh')), ['-c', script], { env, stdio: ['pipe', 'pipe', 'ignore'] })
            let out = ''
            child.stdout.on('data', (d) => (out += String(d)))
            const timer = setTimeout(() => {
              child.stdin.end()
              out += '(3s 没退)'
            }, 3_000)
            child.on('close', () => {
              clearTimeout(timer)
              resolve(out)
            })
          })
        const got = await Promise.all([
          run('/bin/sh "$S"'),
          run('/bin/sh "$S" </dev/null'),
          run('printf data | { /bin/sh "$S"; "$CAT"; }')
        ])
        expect(got).toEqual(['hunter2\n', 'hunter2\n', 'hunter2\ndata'])
      } finally {
        srv.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
})
