import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { connect } from 'net'
import { spawn, spawnSync } from 'child_process'

import { wrapSshSudoCommand, beginSshAskpassSession, remoteHelperScript } from './sudo-askpass-ssh'

/** `command -v <bin>` 在当前真实 PATH 下找到的绝对路径;沙盒里没有就返回 null(调用方据此跳过)。 */
function which(bin: string): string | null {
  const r = spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' })
  const out = r.stdout.trim()
  return out.length > 0 ? out : null
}

/** 和 sudo-askpass.test.ts 同一个理由:必须 `spawn`(异步),`execSync` 会堵死同进程里的 socket server。 */
function runHelperScript(scriptPath: string, env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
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

/** 从改写后的命令里把 `-R <remoteSock>:<localSock>` 挖出来——这两段没被套进转义层,可以直接正则。 */
function extractForward(command: string): { remoteSock: string; localSock: string } {
  const m = command.match(/-R (\S+):(\S+) /)
  if (!m) throw new Error('rewritten command 里没找到 -R 转发')
  return { remoteSock: m[1], localSock: m[2] }
}

/**
 * token 落在转义层**里面**(`'\''` 这类序列包着),不值得逆向那层转义——它是 32 位十六进制,
 * 前后缀不会是十六进制字符,直接挖这一串数字最稳。
 */
function extractToken(command: string): string {
  const m = command.match(/SELENA_ASKPASS_TOKEN=[^0-9a-f]*([0-9a-f]{32})/)
  if (!m) throw new Error('rewritten command 里没找到 token')
  return m[1]
}

describe('wrapSshSudoCommand', () => {
  it('ssh 对端的 sudo:加 -R 反向转发 + 两个 -o + sudo -A,host 原样保留', () => {
    const out = wrapSshSudoCommand('ssh nas sudo reboot', {
      localSockPath: '/tmp/local.sock',
      remoteSockPath: '/tmp/remote.sock',
      token: 'tok123',
      helperScript: '#!/bin/sh\necho hi\n'
    })
    expect(out).toBeTruthy()
    expect(out).toContain('ssh -o StreamLocalBindUnlink=yes -o ExitOnForwardFailure=yes -R /tmp/remote.sock:/tmp/local.sock nas ')
    expect(out).toContain('sudo -A reboot')
    expect(out).toMatch(/SELENA_ASKPASS_TOKEN=\S*tok123/)
  })

  it('保留 user@host 和已有的选项(如 -p 2222)', () => {
    const out = wrapSshSudoCommand('ssh -p 2222 ops@nas sudo reboot', {
      localSockPath: '/tmp/l.sock',
      remoteSockPath: '/tmp/r.sock',
      token: 't',
      helperScript: 'x'
    })
    expect(out).toContain('ssh -p 2222 -o StreamLocalBindUnlink=yes')
    expect(out).toContain('ops@nas ')
  })

  it('slogin 也认', () => {
    const out = wrapSshSudoCommand('slogin nas sudo reboot', {
      localSockPath: '/tmp/l.sock',
      remoteSockPath: '/tmp/r.sock',
      token: 't',
      helperScript: 'x'
    })
    expect(out).toContain('slogin -o StreamLocalBindUnlink=yes')
  })

  it('不是 ssh/slogin 开头 → null,不猜', () => {
    expect(wrapSshSudoCommand('echo hi', { localSockPath: 'l', remoteSockPath: 'r', token: 't', helperScript: 'x' })).toBeNull()
  })

  it('对端命令里没有 sudo → null,没有东西要注入', () => {
    expect(wrapSshSudoCommand('ssh nas ls', { localSockPath: 'l', remoteSockPath: 'r', token: 't', helperScript: 'x' })).toBeNull()
  })

  it('对端命令里的单引号被转义,不会提前把外层引号闭合', () => {
    const out = wrapSshSudoCommand(`ssh nas sudo echo 'hi'`, {
      localSockPath: '/tmp/l.sock',
      remoteSockPath: '/tmp/r.sock',
      token: 't',
      helperScript: 'x'
    })
    expect(out).toBeTruthy()
    // 整条命令仍然是合法 shell 语法:交给 sh -c 解析不应该报语法错误。
    const r = spawnSync('sh', ['-n', '-c', out as string])
    expect(r.status).toBe(0)
  })
})

describe('beginSshAskpassSession', () => {
  it('本机 sudo(不是 ssh 对端)→ 原样放行', () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r1',
      command: 'sudo whoami',
      signal: controller.signal,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).toBe('sudo whoami')
    expect(session.target?.scope).toBe('local')
    session.dispose()
  })

  it('命令里压根没有 sudo → 原样放行,target 缺席', () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r2',
      command: 'ssh nas ls',
      signal: controller.signal,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).toBe('ssh nas ls')
    expect(session.target).toBeUndefined()
    session.dispose()
  })

  it('一条命令里的 sudo 落在不同机器上 → unknown,不改写', () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r3',
      command: 'sudo id && ssh nas sudo id',
      signal: controller.signal,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).toBe('sudo id && ssh nas sudo id')
    expect(session.target?.scope).toBe('unknown')
    session.dispose()
  })

  // §10 拍板记录第 2 条明确把 colima ssh 列进识别范围,但 colima 的 ssh 子命令不给 CLI
  // 留"塞一条额外 -R 选项"的口子——这里的网关只认 `via: 'ssh'`,colima 判出来是
  // `via: 'colima'`,两者对不上,按"识别不出就不注入"的默认路径原样放行。这是已知的、
  // 有意为之的缺口,不是遗漏(文件头有同一句话)。
  it('colima ssh -- sudo:归属判得出,但本注入器不认 —— 原样放行而不是假装覆盖', () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r4',
      command: 'colima ssh -- sudo reboot',
      signal: controller.signal,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).toBe('colima ssh -- sudo reboot')
    expect(session.target).toMatchObject({ scope: 'remote', via: 'colima' })
    session.dispose()
  })

  it('ssh 对端 sudo → 改写命令,target 是 remote/ssh', () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r5',
      command: 'ssh nas sudo reboot',
      signal: controller.signal,
      onPasswordNeeded: async () => 'never-called'
    })
    expect(session.command).not.toBe('ssh nas sudo reboot')
    expect(session.command).toContain('-R ')
    expect(session.target).toEqual({ scope: 'remote', via: 'ssh', host: 'nas' })
    session.dispose()
  })

  it('token 对了才回密码:直接连本地那头 socket,发对的 token,拿到密码', async () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r6',
      command: 'ssh nas sudo reboot',
      signal: controller.signal,
      onPasswordNeeded: async (attempt) => {
        expect(attempt).toBe(1)
        return 'hunter2'
      }
    })
    const { localSock } = extractForward(session.command)
    const token = extractToken(session.command)

    const received = await new Promise<string>((resolve, reject) => {
      const sock = connect(localSock)
      let buf = ''
      sock.on('connect', () => sock.write(`${token}\n`))
      sock.on('data', (d) => (buf += d.toString()))
      sock.on('end', () => resolve(buf))
      sock.on('error', reject)
    })
    expect(received).toBe('hunter2\n')
    session.dispose()
  })

  // 对端 helper 是 `printf token | nc -U`:token 发完 stdin 就 EOF,nc 半关闭写端;人要过十几秒
  // 才答。server 漏了 allowHalfOpen 时 Node 跟着把连接关掉,密码回不去(本机那档 2026-12-13 在
  // 手机上实测撞到的同一个坑,见 sudo-askpass.ts)。
  it('★ 发完 token 就半关闭、密码晚到 → 照样送得回去', async () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r6-half',
      command: 'ssh nas sudo reboot',
      signal: controller.signal,
      onPasswordNeeded: () => new Promise((r) => setTimeout(() => r('hunter2'), 150))
    })
    const { localSock } = extractForward(session.command)
    const token = extractToken(session.command)

    const received = await new Promise<string>((resolve, reject) => {
      const sock = connect({ path: localSock, allowHalfOpen: true })
      let buf = ''
      sock.on('connect', () => sock.end(`${token}\n`))
      sock.on('data', (d) => (buf += d.toString()))
      sock.on('end', () => resolve(buf))
      sock.on('error', reject)
    })
    expect(received).toBe('hunter2\n')
    session.dispose()
  })

  it('token 对不上:不回密码,不调 onPasswordNeeded,上报可疑事件(不含 token/密码本身)', async () => {
    const controller = new AbortController()
    let askCalls = 0
    const suspicious: string[] = []
    const session = beginSshAskpassSession({
      runId: 'r7',
      command: 'ssh nas sudo reboot',
      signal: controller.signal,
      onPasswordNeeded: async () => {
        askCalls += 1
        return 'hunter2'
      },
      onSuspiciousConnection: (reason) => suspicious.push(reason)
    })
    const { localSock } = extractForward(session.command)

    await new Promise<void>((resolve, reject) => {
      const sock = connect(localSock)
      sock.on('connect', () => sock.write('not-the-real-token\n'))
      sock.resume()
      sock.on('close', () => resolve())
      sock.on('error', reject)
    })

    expect(askCalls).toBe(0)
    expect(suspicious).toHaveLength(1)
    expect(suspicious[0]).not.toContain('hunter2')
    session.dispose()
  })

  it('取消(返回 null)之后不再重新监听', async () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r8',
      command: 'ssh nas sudo reboot',
      signal: controller.signal,
      onPasswordNeeded: async () => null
    })
    const { localSock } = extractForward(session.command)
    const token = extractToken(session.command)

    await new Promise<void>((resolve, reject) => {
      const sock = connect(localSock)
      sock.on('connect', () => sock.write(`${token}\n`))
      sock.resume()
      sock.on('close', () => resolve())
      sock.on('error', reject)
    })

    await new Promise((r) => setTimeout(r, 20))
    await expect(
      new Promise((resolve, reject) => {
        const sock = connect(localSock)
        sock.on('connect', resolve)
        sock.on('error', reject)
      })
    ).rejects.toBeTruthy()
  })

  it('超过重试上限(3 次)之后不再问,直接断开', async () => {
    let calls = 0
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r9',
      command: 'ssh nas sudo reboot',
      signal: controller.signal,
      onPasswordNeeded: async (attempt) => {
        calls += 1
        return 'wrong'.repeat(attempt)
      }
    })
    const { localSock } = extractForward(session.command)
    const token = extractToken(session.command)

    const connectOnce = (): Promise<void> =>
      new Promise((resolve, reject) => {
        const sock = connect(localSock)
        sock.on('connect', () => sock.write(`${token}\n`))
        sock.resume()
        sock.on('close', () => resolve())
        sock.on('error', reject)
      })

    await connectOnce()
    await connectOnce()
    await connectOnce()
    await connectOnce()
    expect(calls).toBe(3)
  })

  it('abort 之后那头 socket 被拆掉', async () => {
    const controller = new AbortController()
    const session = beginSshAskpassSession({
      runId: 'r10',
      command: 'ssh nas sudo reboot',
      signal: controller.signal,
      onPasswordNeeded: async () => new Promise(() => {})
    })
    const { localSock } = extractForward(session.command)
    controller.abort()
    await new Promise((r) => setTimeout(r, 20))
    await expect(
      new Promise((resolve, reject) => {
        const sock = connect(localSock)
        sock.on('connect', resolve)
        sock.on('error', reject)
      })
    ).rejects.toBeTruthy()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 对端 helper 脚本本身(探测链 + token 握手)。和 sudo-askpass.test.ts 对 L 注入器
// 的那组测试同一个思路:不读字符串猜它会怎么跑,真的 spawn 给不同的 PATH 看。
//
// 这里没有真的第二台机器——用「把 SELENA_ASKPASS_SOCK 直接指向本地那头 socket」模拟
// `ssh -R` 转发之后的效果:生产环境里反向转发本身就是让对端的这个路径透明地落到这头,
// 对脚本这一层毫无区别。
// ─────────────────────────────────────────────────────────────────────────────
describe('remoteHelperScript 的探测链 + token 握手', () => {
  it('脚本内容和 wrapSshSudoCommand 内联的 base64 解码后逐字节一致', () => {
    const script = remoteHelperScript()
    const out = wrapSshSudoCommand('ssh nas sudo reboot', {
      localSockPath: '/tmp/l.sock',
      remoteSockPath: '/tmp/r.sock',
      token: 't',
      helperScript: script
    }) as string
    // 整段 remoteSetup 被套了一层外层转义(ssh argv 那层),`printf '%s' '<b64>'` 里的引号
    // 也变成了 `'\''` 序列——与其逆向这层转义,不如直接扫所有形似 base64 的子串,挑解码后
    // 以 `#!` 开头的那一个(shebang 是脚本的第一行,唯一不会和其它转义噪声撞车的锚点)。
    const candidates = out.match(/[A-Za-z0-9+/]{16,}={0,2}/g) ?? []
    const b64 = candidates.find((c) => Buffer.from(c, 'base64').toString('utf8').startsWith('#!'))
    expect(b64).toBeTruthy()
    expect(Buffer.from(b64 as string, 'base64').toString('utf8')).toBe(script)
  })

  it('PATH 上只有 python3 → 走 python3 分支,握手之后真的转发回密码', async () => {
    const py = which('python3')
    if (!py) return // 沙盒没有 python3 就跳过
    const dir = mkdtempSync(join(tmpdir(), 'selena-ssh-askpass-'))
    const bin = mkdtempSync(join(tmpdir(), 'selena-ssh-askpass-bin-'))
    const scriptPath = join(dir, 'helper.sh')
    writeFileSync(scriptPath, remoteHelperScript(), { mode: 0o700 })
    try {
      const { symlinkSync } = await import('fs')
      symlinkSync(py, join(bin, 'python3'))
      const controller = new AbortController()
      const session = beginSshAskpassSession({
        runId: 'py1',
        command: 'ssh nas sudo reboot',
        signal: controller.signal,
        onPasswordNeeded: async () => 'hunter2'
      })
      const { localSock } = extractForward(session.command)
      const token = extractToken(session.command)
      const { stdout, code } = await runHelperScript(scriptPath, {
        PATH: bin,
        SELENA_ASKPASS_SOCK: localSock,
        SELENA_ASKPASS_TOKEN: token
      })
      expect(stdout).toBe('hunter2\n')
      expect(code).toBe(0)
      session.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('PATH 上没有 nc、只有 socat → 跳过 nc 分支走 socat,握手一样成立', async () => {
    const socat = which('socat')
    if (!socat) return
    const dir = mkdtempSync(join(tmpdir(), 'selena-ssh-askpass-'))
    const bin = mkdtempSync(join(tmpdir(), 'selena-ssh-askpass-bin-'))
    const scriptPath = join(dir, 'helper.sh')
    writeFileSync(scriptPath, remoteHelperScript(), { mode: 0o700 })
    try {
      const { symlinkSync } = await import('fs')
      symlinkSync(socat, join(bin, 'socat'))
      const controller = new AbortController()
      const session = beginSshAskpassSession({
        runId: 'socat1',
        command: 'ssh nas sudo reboot',
        signal: controller.signal,
        // 人答得慢:晚于 socat 默认的 0.5s 半关闭等待
        onPasswordNeeded: () => new Promise((r) => setTimeout(() => r('hunter2'), 900))
      })
      const { localSock } = extractForward(session.command)
      const token = extractToken(session.command)
      const { stdout, code } = await runHelperScript(scriptPath, {
        PATH: bin,
        SELENA_ASKPASS_SOCK: localSock,
        SELENA_ASKPASS_TOKEN: token
      })
      expect(stdout).toBe('hunter2\n')
      expect(code).toBe(0)
      session.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('三样都没有 → 不假装成功,exit 非 0 且 stderr 写清楚原因', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'selena-ssh-askpass-'))
    const bin = mkdtempSync(join(tmpdir(), 'selena-ssh-askpass-bin-empty-'))
    const scriptPath = join(dir, 'helper.sh')
    writeFileSync(scriptPath, remoteHelperScript(), { mode: 0o700 })
    try {
      const { stdout, stderr, code } = await runHelperScript(scriptPath, {
        PATH: bin,
        SELENA_ASKPASS_SOCK: '/tmp/whatever.sock',
        SELENA_ASKPASS_TOKEN: 'tok'
      })
      expect(stdout).toBe('')
      expect(code).not.toBe(0)
      expect(stderr).toContain('没有 nc -U / socat / python3')
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('缺 SOCK 或 TOKEN → 立刻报错退出,不往下探测', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'selena-ssh-askpass-'))
    const scriptPath = join(dir, 'helper.sh')
    writeFileSync(scriptPath, remoteHelperScript(), { mode: 0o700 })
    try {
      const { stdout, stderr, code } = await runHelperScript(scriptPath, { PATH: '/usr/bin:/bin', SELENA_ASKPASS_SOCK: '/tmp/x.sock' })
      expect(stdout).toBe('')
      expect(code).not.toBe(0)
      expect(stderr).toContain('SELENA_ASKPASS_SOCK/SELENA_ASKPASS_TOKEN')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
