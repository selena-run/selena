// 通用输入通道:真 socket + 真 helper 脚本,命令真的经 sh 跑一遍(helper 的探测链 nc → socat → python3,
// 沙盒里有哪个用哪个;一个都没有就跳过 —— 探测链的几条分支各自在文件末尾那组里单测)。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { connect, createServer, type Server } from 'net'
import { spawn, spawnSync } from 'child_process'
import { attachAskpassSteps, beginEnvAskpassSession, ensureEnvAskpassHelper, wrapEnvAskpassCommand, type EnvAskpassSession } from './env-askpass'

const hasBridge = ['nc', 'socat', 'python3'].some((b) => spawnSync('sh', ['-c', `command -v ${b}`]).status === 0)

function sh(command: string): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolve) => {
    const p = spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    p.stdout.on('data', (d) => (stdout += String(d)))
    p.on('exit', (code) => resolve({ stdout, code }))
  })
}

describe('env-askpass', () => {
  it('只套 env、命令正文原样(sh -c 重放),引号转义正确', () => {
    expect(wrapEnvAskpassCommand(`echo 'a'`, 'MY_X', '/tmp/s.sock', '/tmp/h.sh')).toBe(
      `env MY_X_SOCK='/tmp/s.sock' MY_X_HELPER='/tmp/h.sh' sh -c 'echo '\\''a'\\'''`
    )
  })

  it('前缀不合规当场抛', () => {
    const ac = new AbortController()
    expect(() =>
      beginEnvAskpassSession({ command: 'x', signal: ac.signal, helperDir: tmpdir(), prefix: 'bad', helperName: 'h', sockTag: 't', onNeeded: async () => null })
    ).toThrow('前缀不合规')
  })

  it.skipIf(!hasBridge)('两条步骤链式套上:脚本各自执行自己的 helper,拿到的是各自那条的值;取消时 helper 什么也不输出', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'selena-envask-'))
    const ac = new AbortController()
    const asked: string[] = []
    try {
      const inner = `a=$("$AA_CODE_HELPER") && b=$("$BB_PASS_HELPER") && echo "$a|$b"; c=$("$CC_NO_HELPER"); [ -z "$c" ] && echo cancelled`
      const command = attachAskpassSteps(
        [
          { env: 'AA_CODE', maxAttempts: 3, v: '123456' },
          { env: 'BB_PASS', maxAttempts: 3, v: 'p w' },
          { env: 'CC_NO', maxAttempts: 3, v: null }
        ],
        {
          command: inner,
          signal: ac.signal,
          helperDir: dir,
          onNeeded: async (step, attempt, max) => {
            asked.push(`${step.env}:${attempt}/${max}`)
            return step.v
          }
        }
      )
      expect(command.startsWith('env CC_NO_SOCK=')).toBe(true)
      const r = await sh(command)
      expect(r.stdout).toBe('123456|p w\ncancelled\n')
      expect(asked).toEqual(['AA_CODE:1/3', 'BB_PASS:1/3', 'CC_NO:1/3'])
    } finally {
      ac.abort()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('没有步骤 ⇒ 命令原样', () => {
    const ac = new AbortController()
    expect(attachAskpassSteps([], { command: 'ls', signal: ac.signal, helperDir: tmpdir(), onNeeded: async () => null })).toBe('ls')
  })
})

describe('beginEnvAskpassSession:一次连接换一次答案', () => {
  let dir: string
  const PREFIX = 'ACME_ASKPASS'
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'selena-envask-sess-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const open = (signal: AbortSignal, onNeeded: (attempt: number, max: number) => Promise<string | null>): { session: EnvAskpassSession; sock: string } => {
    const session = beginEnvAskpassSession({ command: 'remote-run.sh h -c id', signal, helperDir: dir, prefix: PREFIX, helperName: 'acme-askpass', sockTag: 'acme', onNeeded })
    const m = session.command.match(/ACME_ASKPASS_SOCK='([^']+)'/)
    expect(m).toBeTruthy()
    return { session, sock: m![1]! }
  }
  const readOnce = (sock: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const c = connect(sock)
      let buf = ''
      c.on('data', (d) => (buf += d.toString()))
      c.on('close', () => resolve(buf))
      c.on('error', reject)
    })
  const refused = (sock: string): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const c = connect(sock)
      c.on('connect', resolve)
      c.on('error', reject)
    })

  it('把 onNeeded 返回的值交给连上来的那一端(带换行)', async () => {
    const ac = new AbortController()
    const { session, sock } = open(ac.signal, async (attempt) => {
      expect(attempt).toBe(1)
      return 'hunter2'
    })
    expect(await readOnce(sock)).toBe('hunter2\n')
    session.dispose()
  })

  it('用户取消(返回 null)之后就收手,不会继续监听', async () => {
    const ac = new AbortController()
    const { sock } = open(ac.signal, async () => null)
    expect(await readOnce(sock)).toBe('')
    await new Promise((r) => setTimeout(r, 20))
    await expect(refused(sock)).rejects.toBeTruthy()
  })

  it('问满 maxAttempts(缺省 3)次之后不再问', async () => {
    let calls = 0
    const ac = new AbortController()
    const { sock } = open(ac.signal, async (attempt) => {
      calls += 1
      return 'wrong'.repeat(attempt)
    })
    for (let i = 0; i < 4; i++) await readOnce(sock).catch(() => '')
    expect(calls).toBe(3)
  })

  it('abort 之后拆掉 socket', async () => {
    const ac = new AbortController()
    const { sock } = open(ac.signal, () => new Promise(() => {}))
    ac.abort()
    await new Promise((r) => setTimeout(r, 20))
    await expect(refused(sock)).rejects.toBeTruthy()
  })
})

/** `command -v <bin>` 在当前真实 PATH 下找到的绝对路径;沙盒里没有就返回 null。 */
function which(bin: string): string | null {
  const out = spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).stdout.trim()
  return out.length > 0 ? out : null
}

// 必须 spawn(异步):execSync 会堵死事件循环,假 socket 服务端就永远等不到连接。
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

describe('ensureEnvAskpassHelper 的探测链', () => {
  let dir: string
  let scriptPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'selena-envask-probe-'))
    scriptPath = ensureEnvAskpassHelper(dir, 'ACME_ASKPASS', 'acme-askpass')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('只读自己那个前缀的变量(不和 sudo-askpass 的 SELENA_ASKPASS_SOCK 撞),三个分支按 nc → socat → python3 排列', () => {
    const content = readFileSync(scriptPath, 'utf8')
    expect(content).toContain('ACME_ASKPASS_SOCK')
    expect(content).not.toContain('SELENA_ASKPASS_SOCK')
    const atNc = content.indexOf('nc_supports_unix')
    const atSocat = content.indexOf('socat -u')
    const atPython = content.indexOf('python3 -c')
    expect(atNc).toBeGreaterThan(-1)
    expect(atSocat).toBeGreaterThan(atNc)
    expect(atPython).toBeGreaterThan(atSocat)
  })

  it('PATH 上只有 python3 → 走 python3 分支,真的把值转发出来', async () => {
    const py = which('python3')
    if (!py) return
    const bin = mkdtempSync(join(tmpdir(), 'selena-envask-bin-'))
    let srv: Server | null = null
    try {
      symlinkSync(py, join(bin, 'python3'))
      const sockPath = join(dir, 'py.sock')
      srv = createServer((c) => c.end('hunter2\n'))
      srv.listen(sockPath)
      const { stdout, code } = await runHelperScript(scriptPath, { PATH: bin, ACME_ASKPASS_SOCK: sockPath })
      expect(stdout).toBe('hunter2\n')
      expect(code).toBe(0)
    } finally {
      srv?.close()
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('三样都没有 → exit 非 0,stderr 写清楚原因', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'selena-envask-bin-empty-'))
    try {
      const { stdout, stderr, code } = await runHelperScript(scriptPath, { PATH: bin, ACME_ASKPASS_SOCK: join(dir, 'none.sock') })
      expect(stdout).toBe('')
      expect(code).not.toBe(0)
      expect(stderr).toContain('没有 nc -U / socat / python3')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('没设 <前缀>_SOCK → 直接报错退出,不去瞎猜', async () => {
    const { stdout, stderr, code } = await runHelperScript(scriptPath, { PATH: '/usr/bin:/bin' })
    expect(stdout).toBe('')
    expect(code).not.toBe(0)
    expect(stderr).toContain('ACME_ASKPASS_SOCK 未设置')
  })
})
