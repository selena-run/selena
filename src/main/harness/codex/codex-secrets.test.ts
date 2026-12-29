import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrokerOutcome } from '../../approval-broker'
import { createSecretVault, type SecretVault } from '../../secret-vault'
import type { CodexEngine } from './codex-engine'
import { unwrapShellCommand } from './codex-translate'
import {
  CODEX_ENV_FAIL_EXIT,
  createCodexHookHost,
  createCodexSecretGate,
  stripCodexWrappers,
  wrapWithSecretEnv,
  type CodexHookHost,
  type CodexHookInput,
  type CodexHookPlan,
  type CodexSecretGateOptions
} from './codex-secrets'

const GATE: CodexHookPlan = { gate: true, events: [] }
const SECRET = 'zq9Secr3tVALUE7731'
let dir: string
let vault: SecretVault
let host: CodexHookHost
const map = new Map<string, string>()

beforeEach(() => {
  map.clear()
  dir = mkdtempSync(join(tmpdir(), 'cx-sec-'))
  mkdirSync(join(dir, 'ud'))
  vault = createSecretVault({
    remembered: { get: (n) => map.get(n) ?? null, set: (n, v) => (map.set(n, v), true), delete: (n) => void map.delete(n), list: () => [...map.keys()] },
    sockDir: join(dir, 'sv')
  })
  host = createCodexHookHost({ scriptDir: join(dir, 'ud'), sockDir: join(dir, 'sock') })
})
afterEach(() => {
  host.dispose()
  vault.clearAll()
  if (existsSync(join(dir, 'sock', 'cx'))) chmodSync(join(dir, 'sock', 'cx'), 0o700)
  rmSync(dir, { recursive: true, force: true })
})

const ALLOW: BrokerOutcome = { behavior: 'allow', updatedInput: {}, via: 'card', forceAsk: false, card: { behavior: 'allow' } } as BrokerOutcome
const pre = (command: string, over: Partial<CodexHookInput> = {}): CodexHookInput => ({
  hook_event_name: 'PreToolUse',
  session_id: 'T1',
  turn_id: 'U1',
  tool_name: 'Bash',
  tool_use_id: 'c1',
  cwd: '/w',
  tool_input: { command },
  ...over
})
const post = (over: Partial<CodexHookInput> = {}): CodexHookInput => ({ ...pre(''), hook_event_name: 'PostToolUse', ...over })
const live = (): AbortSignal => new AbortController().signal

function gateRig(over: Partial<CodexSecretGateOptions> = {}) {
  const judge = vi.fn<CodexSecretGateOptions['judge']>(async () => ALLOW)
  const onDenied = vi.fn()
  const gate = createCodexSecretGate({ host, vault, runId: 'r', cwd: '/w', judge, onDenied, ...over })
  return { gate, judge, onDenied }
}
type Out = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } }
const rewrittenOf = (o: unknown): string => String((o as Out).hookSpecificOutput?.updatedInput?.['command'] ?? '')
const reasonOf = (o: unknown): string => {
  expect((o as Out).hookSpecificOutput?.permissionDecision).toBe('deny')
  return String((o as Out).hookSpecificOutput?.permissionDecisionReason)
}
const values = (): string[] => {
  chmodSync(join(dir, 'sock', 'cx'), 0o700)
  const out = readdirSync(join(dir, 'sock', 'cx'))
  chmodSync(join(dir, 'sock', 'cx'), 0o300)
  return out
}
/** 像 Codex 那样跑:`bash -lc <命令>`。 */
const run = (command: string, env: Record<string, string> = {}) => spawnSync('bash', ['-lc', command], { encoding: 'utf8', cwd: dir, env: { ...process.env, ...env } })

describe('取值脚本(fail-closed)', () => {
  it('成功和失败的输出都遮、退出码原样、值文件读完就删', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate } = gateRig()
    const ok = rewrittenOf(await gate.handle(pre('echo "v=$SELENA_SECRET_TOK"'), live()))
    expect(ok).not.toContain(SECRET)
    expect(values()).toHaveLength(1)
    const a = run(ok)
    expect([a.status, a.stdout, a.stderr]).toEqual([0, 'v=«secret:TOK»\n', ''])
    expect(values()).toHaveLength(0)

    const bad = rewrittenOf(await gate.handle(pre('echo "$SELENA_SECRET_TOK"; echo "err $SELENA_SECRET_TOK" >&2; exit 5', { tool_use_id: 'c2' }), live()))
    const b = run(bad)
    expect([b.status, b.stdout, b.stderr]).toEqual([5, '«secret:TOK»\n', 'err «secret:TOK»\n'])
  })

  it('值文件不在 → 97,命令不跑', () => {
    const r = run(wrapWithSecretEnv('echo RAN', join(dir, 'nope'), host.envScript))
    expect([r.status, r.stdout]).toEqual([CODEX_ENV_FAIL_EXIT, ''])
    expect(r.stderr).toContain('没取到')
  })

  it('取值脚本不在 → 命令不跑(不然碰过密钥的文件就是明文输出)', () => {
    const r = run(wrapWithSecretEnv('echo RAN', join(dir, 'nope'), join(dir, 'gone.sh')))
    expect([r.status, r.stdout]).toEqual([CODEX_ENV_FAIL_EXIT, ''])
  })

  it('过滤器挂不上(建不了临时目录)→ 97,命令不跑,值不出现', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate } = gateRig()
    const cmd = rewrittenOf(await gate.handle(pre('echo "RAN $SELENA_SECRET_TOK"'), live()))
    const r = run(cmd, { TMPDIR: join(dir, 'no-such') })
    expect(r.status).toBe(CODEX_ENV_FAIL_EXIT)
    expect(r.stdout + r.stderr).not.toContain('RAN')
    expect(r.stdout + r.stderr).not.toContain(SECRET)
    expect(r.stderr).toContain('过滤器没挂上')
  })

  it('写过密钥的文件再读:没引用变量也遮', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate } = gateRig()
    const f = join(dir, 'out.env')
    run(rewrittenOf(await gate.handle(pre(`printf '%s\\n' "$SELENA_SECRET_TOK" > ${f}`), live())))
    expect(readFileSync(f, 'utf8')).toBe(`${SECRET}\n`)
    const cat = rewrittenOf(await gate.handle(pre(`cat ${f}`, { tool_use_id: 'c2' }), live()))
    expect(run(cat).stdout).toBe('«secret:TOK»\n')
  })
})

describe('hook host', () => {
  const hookCommand = async (): Promise<string> => {
    const cfg = (await host.hooksConfig(fakeEngine().engine, '/w', GATE)) as { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
    return cfg.PreToolUse[0].hooks[0].command
  }
  const runHook = (command: string, input: unknown) => {
    const p = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'inherit'] })
    let out = ''
    p.stdout.on('data', (c: Buffer) => (out += c.toString()))
    p.stdin.end(JSON.stringify(input))
    return { p, done: new Promise<string>((r) => p.on('close', () => r(out))) }
  }

  it('按 session_id 找到那段会话;没登记的回 {}', async () => {
    const cmd = await hookCommand()
    const seen: string[] = []
    host.register('A', 'gate', async (i) => (seen.push(`A:${i.tool_use_id}`), { from: 'A' }))
    const off = host.register('B', 'gate', async (i) => (seen.push(`B:${i.tool_use_id}`), { from: 'B' }))
    expect(JSON.parse(await runHook(cmd, pre('x', { session_id: 'B', tool_use_id: 'b1' })).done)).toEqual({ from: 'B' })
    expect(JSON.parse(await runHook(cmd, pre('x', { session_id: 'A', tool_use_id: 'a1' })).done)).toEqual({ from: 'A' })
    expect(await runHook(cmd, pre('x', { session_id: 'Z' })).done).toBe('{}')
    off()
    expect(await runHook(cmd, pre('x', { session_id: 'B' })).done).toBe('{}')
    expect(seen).toEqual(['B:b1', 'A:a1'])
  })

  it('用户通道和密钥通道各走各的:同一段会话登记两个,命令带 `user` 的才到用户那边;用户那边抛了不当成拒绝', async () => {
    const cfg = (await host.hooksConfig(fakeEngine({ hooks: () => ['a', 'b', 'c', 'd'].map((k) => ({ key: k, source: 'sessionFlags', currentHash: k, trustStatus: 'untrusted' })) }).engine, '/w', { gate: true, events: ['PreToolUse', 'Stop'] })) as Record<
      string,
      Array<{ matcher?: string; hooks: Array<{ command: string }> }>
    >
    expect(cfg['PreToolUse'].map((e) => e.matcher)).toEqual(['Bash', '*'])
    expect([cfg['PostToolUse'].length, cfg['Stop'].length, cfg['Stop'][0].matcher]).toEqual([1, 1, undefined])
    host.register('T1', 'gate', async () => ({ from: 'gate' }))
    const off = host.register('T1', 'user', async () => ({ from: 'user' }))
    const [gateCmd, userCmd] = cfg['PreToolUse'].map((e) => e.hooks[0].command)
    expect(JSON.parse(await runHook(gateCmd, pre('x')).done)).toEqual({ from: 'gate' })
    expect(JSON.parse(await runHook(userCmd, pre('x')).done)).toEqual({ from: 'user' })
    off()
    host.register('T1', 'user', async () => {
      throw new Error('坏')
    })
    expect(await runHook(userCmd, pre('x')).done).toBe('{}')
  })

  it('token 不对 / socket 没了 → {}(命令原样往下走,由审批那一关拒)', async () => {
    const cmd = await hookCommand()
    const h = vi.fn(async () => ({ hit: 1 }))
    host.register('T1', 'gate', h)
    expect(await runHook(cmd.replace(/'[0-9a-f]{48}'/, `'${'0'.repeat(48)}'`), pre('x')).done).toBe('{}')
    expect(h).not.toHaveBeenCalled()
    host.dispose()
    expect(await runHook(cmd, pre('x')).done).toBe('{}')
  })

  it('hook 进程被杀(打断这一轮)→ 会话那头的 signal abort', async () => {
    const cmd = await hookCommand()
    let entered = (): void => undefined
    const inside = new Promise<void>((r) => (entered = r))
    const aborted = new Promise<string>((resolve) => {
      host.register('T1', 'gate', (_i, signal) => {
        entered()
        return new Promise((r) => signal.addEventListener('abort', () => (resolve('aborted'), r({}))))
      })
    })
    const p = spawn('sh', ['-c', cmd], { stdio: ['pipe', 'ignore', 'ignore'], detached: true })
    p.stdin.end(JSON.stringify(pre('x')))
    await inside
    process.kill(-(p.pid as number), 'SIGKILL')
    expect(await aborted).toBe('aborted')
  })

  it('会话那头抛了:PreToolUse 拒掉,不当没事放过去', async () => {
    const cmd = await hookCommand()
    host.register('T1', 'gate', async () => {
      throw new Error('盘满了')
    })
    expect(reasonOf(JSON.parse(await runHook(cmd, pre('x')).done))).toContain('盘满了')
    expect(await runHook(cmd, post()).done).toBe('{}')
  })

  it('值文件 0600、目录 0300;起来时只清过了期的', () => {
    const p = host.writeValueFile('x')
    expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'sock', 'cx')).mode & 0o777).toBe(0o300)
    const old = host.writeValueFile('old')
    utimesSync(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000))
    createCodexHookHost({ scriptDir: join(dir, 'ud'), sockDir: join(dir, 'sock') }).dispose()
    expect([existsSync(p), existsSync(old)]).toEqual([true, false])
  })
})

function fakeEngine(over: { hooks?: () => unknown[]; fail?: () => boolean } = {}) {
  const reqs: Array<{ method: string; params: Record<string, unknown> }> = []
  const own = (e: string, trustStatus = 'untrusted') => ({ key: `sessionFlags:${e}:0:0`, source: 'sessionFlags', currentHash: `h-${e}`, trustStatus })
  let trusted = 'trusted'
  const engine = {
    request: async (method: string, params: Record<string, unknown>) => {
      reqs.push({ method, params })
      if (over.fail?.()) throw new Error('起不来')
      if (method === 'thread/start') return { thread: { id: 'CAL' } }
      if (method === 'hooks/list') return { data: [{ hooks: over.hooks?.() ?? [{ key: 'u', source: 'user', currentHash: 'x', trustStatus: 'untrusted' }, own('pre_tool_use', trusted), own('post_tool_use', trusted)] }] }
      return {}
    },
    attach: () => () => undefined
  } as unknown as CodexEngine
  return { engine, reqs, setTrust: (v: string) => (trusted = v) }
}

describe('受信 hash 标定', () => {
  it('每台引擎只标定一次,同时开的两段共用;只取自己那两条', async () => {
    const e = fakeEngine()
    const [a, b] = await Promise.all([host.hooksConfig(e.engine, '/w', GATE), host.hooksConfig(e.engine, '/x', GATE)])
    await host.hooksConfig(e.engine, '/y', GATE)
    expect(e.reqs.map((r) => r.method)).toEqual(['thread/start', 'hooks/list', 'thread/unsubscribe'])
    expect(e.reqs[0].params).toMatchObject({ ephemeral: true })
    expect(a['state']).toEqual({ 'sessionFlags:pre_tool_use:0:0': { trusted_hash: 'h-pre_tool_use' }, 'sessionFlags:post_tool_use:0:0': { trusted_hash: 'h-post_tool_use' } })
    expect(b).toEqual(a)
    const other = fakeEngine()
    await host.hooksConfig(other.engine, '/w', GATE)
    expect(other.reqs).toHaveLength(3)
  })

  it('用户 hook 的组合不同就另标一次;同一组合共用;只有用户 hook 也能标', async () => {
    const list = (n: number) => () => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, source: 'sessionFlags', currentHash: `h${i}`, trustStatus: 'untrusted' }))
    let n = 1
    const e = fakeEngine({ hooks: () => list(n)() })
    const stop = { gate: false, events: ['Stop'] }
    expect(await host.hooksConfig(e.engine, '/w', stop)).toMatchObject({ Stop: [{}], state: { k0: { trusted_hash: 'h0' } } })
    await host.hooksConfig(e.engine, '/w', stop)
    expect(e.reqs).toHaveLength(3)
    n = 3
    await host.hooksConfig(e.engine, '/w', { gate: true, events: ['Stop'] })
    expect(e.reqs).toHaveLength(6)
  })

  it('标定失败不缓存;认出的条数不对也算失败', async () => {
    let bad = true
    const e = fakeEngine({ fail: () => bad })
    await expect(host.hooksConfig(e.engine, '/w', GATE)).rejects.toThrow('起不来')
    bad = false
    await expect(host.hooksConfig(e.engine, '/w', GATE)).resolves.toHaveProperty('state')
    await expect(host.hooksConfig(fakeEngine({ hooks: () => [] }).engine, '/w', GATE)).rejects.toThrow('0 条')
  })

  it('verify:没受信 → false,并且下一段会话重新标定', async () => {
    const e = fakeEngine()
    await host.hooksConfig(e.engine, '/w', GATE)
    expect(await host.verify(e.engine, 'T1', GATE)).toBe(true)
    e.setTrust('modified')
    expect(await host.verify(e.engine, 'T1', GATE)).toBe(false)
    e.setTrust('trusted')
    e.reqs.length = 0
    await host.hooksConfig(e.engine, '/w', GATE)
    expect(e.reqs.map((r) => r.method)).toContain('thread/start')
  })
})

describe('gate:PreToolUse', () => {
  it('和密钥 / sudo 无关的命令:不判、不改', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate, judge } = gateRig({ sudoPassword: async () => null })
    for (const c of ['ls -la', 'echo "sudo x"', 'ssh nas sudo reboot']) expect(await gate.handle(pre(c), live())).toEqual({})
    expect(judge).not.toHaveBeenCalled()
    expect(gate.claim('c1', 'ls -la', false)).toBeNull()
  })

  it('{{secret:X}} 和缺值:回原因、不弹卡;记住过的当场激活', async () => {
    const { gate, judge } = gateRig()
    expect(reasonOf(await gate.handle(pre('curl -H {{secret:TOK}} x'), live()))).toContain('"$SELENA_SECRET_TOK"')
    expect(reasonOf(await gate.handle(pre('echo "$SELENA_SECRET_TOK"'), live()))).toContain('TOK 还没有提供')
    expect(judge).not.toHaveBeenCalled()
    map.set('TOK', SECRET)
    expect(rewrittenOf(await gate.handle(pre('echo "$SELENA_SECRET_TOK"'), live()))).toContain('__selena_vf=')
  })

  it('判的是原命令;workdir 不是会话目录要说出来', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate, judge } = gateRig()
    await gate.handle(pre('echo "$SELENA_SECRET_TOK"', { cwd: '/elsewhere' }), live())
    expect(judge).toHaveBeenCalledWith('echo "$SELENA_SECRET_TOK"', expect.anything(), true)
  })

  it('拒了:原话给模型、通知界面补卡、不留值文件', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate, onDenied } = gateRig({ judge: async () => ({ behavior: 'deny', message: '别跑', via: 'card' }) as BrokerOutcome })
    expect(reasonOf(await gate.handle(pre('echo "$SELENA_SECRET_TOK"'), live()))).toBe('别跑')
    expect(onDenied).toHaveBeenCalledWith('c1', 'echo "$SELENA_SECRET_TOK"', '/w', 'U1')
    expect(values()).toHaveLength(0)
  })

  it('等卡的时候密钥被清了 → 不拿空值去跑', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate } = gateRig({
      judge: async () => {
        vault.clear('r')
        return ALLOW
      }
    })
    expect(reasonOf(await gate.handle(pre('echo "$SELENA_SECRET_TOK"'), live()))).toContain('还没有提供')
  })

  it('等卡的时候断开(打断)→ 卡的 signal abort,批了也不改写', async () => {
    vault.put('r', 'TOK', SECRET)
    const ac = new AbortController()
    let cardSignal: AbortSignal | undefined
    const { gate } = gateRig({
      judge: async (_c, signal) => {
        cardSignal = signal
        ac.abort()
        return ALLOW
      }
    })
    expect(reasonOf(await gate.handle(pre('echo "$SELENA_SECRET_TOK"'), ac.signal))).toBe('已停止。')
    expect(cardSignal?.aborted).toBe(true)
    expect(values()).toHaveLength(0)
  })
})

describe('gate:认领 / 显示 / 清理', () => {
  const CMD = 'echo "it\'s $SELENA_SECRET_TOK"'
  async function armed(over: Partial<CodexHookInput> = {}, g = gateRig()) {
    vault.put('r', 'TOK', SECRET)
    const rewritten = rewrittenOf(await g.gate.handle(pre(CMD, over), live()))
    return { ...g, rewritten }
  }

  it('同条目 + 同命令 + 同目录口径才认;第二次来(沙箱外重跑)要重新判,批了能把值补回去', async () => {
    const { gate, rewritten } = await armed()
    expect(gate.claim('c9', rewritten, false)).toBeNull()
    expect(gate.claim('c1', `${rewritten}; rm -rf /`, false)).toBeNull()
    expect(gate.claim('c1', rewritten, true)).toBeNull()
    expect(gate.claim('c1', rewritten, false)).toEqual({ original: CMD, fresh: true })
    expect(run(rewritten).stdout).toBe("it's «secret:TOK»\n")
    expect(gate.claim('c1', rewritten, false)).toEqual({ original: CMD, fresh: false })
    expect(run(rewritten).status).toBe(CODEX_ENV_FAIL_EXIT) // 读过就删了
    gate.renew('c1')
    expect(run(rewritten).stdout).toBe("it's «secret:TOK»\n")
  })

  it('Codex 拼的外壳剥开后就是改写的那条', async () => {
    const { gate, rewritten } = await armed()
    // Rust shlex 的拼法:单引号段 + 双引号包单引号。
    const wire = `/bin/bash -lc '${rewritten.replace(/'/g, `'"'"'`)}'`
    expect(gate.claim('c1', unwrapShellCommand(wire) ?? '', false)?.fresh).toBe(true)
  })

  it('界面换回原命令,命令跑完(清理)之后也认得;别的命令不动', async () => {
    const { gate, rewritten } = await armed()
    await gate.handle(post(), live())
    expect(gate.display('c1', rewritten)).toBe(CMD)
    expect(gate.display('c1', 'other')).toBe('other')
  })

  it('PostToolUse 收掉没被读走的值文件', async () => {
    const { gate, rewritten } = await armed()
    expect(values()).toHaveLength(1)
    await gate.handle(post(), live())
    expect(values()).toHaveLength(0)
    expect(gate.claim('c1', rewritten, false)).toBeNull()
  })

  it('一轮结束只收那一轮的;dispose 全收,之后不再认', async () => {
    const g = gateRig()
    await armed({}, g)
    await armed({ tool_use_id: 'k1', turn_id: 'CHILD' }, g)
    g.gate.settle('U1')
    expect(values()).toHaveLength(1)
    g.gate.settle('CHILD')
    expect(values()).toHaveLength(0)
    await armed({ tool_use_id: 'k2' }, g)
    g.gate.dispose()
    expect(values()).toHaveLength(0)
    expect(await g.gate.handle(pre(CMD), live())).toEqual({})
  })
})

describe('gate:本机 sudo', () => {
  const sudoAllow = { ...ALLOW, forceAsk: true } as BrokerOutcome
  const sockOf = (c: string): string => /SELENA_ASKPASS_SOCK='([^']+)'/.exec(c)?.[1] ?? ''

  it('点了「允许」才接密码卡;跑完收掉 socket', async () => {
    const { gate } = gateRig({ judge: async () => sudoAllow, sudoPassword: async () => 'pw' })
    const out = rewrittenOf(await gate.handle(pre('sudo id'), live()))
    expect(out).toContain('sudo -A id')
    expect(out).toContain(join(dir, 'ud', 'selena-askpass.sh'))
    await vi.waitFor(() => expect(existsSync(sockOf(out))).toBe(true))
    expect(gate.claim('c1', out, false)).toEqual({ original: 'sudo id', fresh: true })
    await gate.handle(post(), live())
    expect(existsSync(sockOf(out))).toBe(false)
  })

  it('名单 / 「总是允许」放行的:不改写,但已经判过,审批那边认得', async () => {
    const { gate } = gateRig({ judge: async () => ({ ...sudoAllow, card: { behavior: 'allow-always' } }) as BrokerOutcome, sudoPassword: async () => 'pw' })
    expect(await gate.handle(pre('sudo id'), live())).toEqual({})
    expect(gate.claim('c1', 'sudo id', false)).toEqual({ original: 'sudo id', fresh: true })
  })

  it('命令结束时密码卡还挂着 → 撤掉', async () => {
    let card: AbortSignal | undefined
    const { gate } = gateRig({
      judge: async () => sudoAllow,
      sudoPassword: (_c, _a, _m, signal) => {
        card = signal
        return new Promise(() => undefined)
      }
    })
    const out = rewrittenOf(await gate.handle(pre('sudo id'), live()))
    await vi.waitFor(() => expect(existsSync(sockOf(out))).toBe(true))
    const nc = spawn('python3', ['-c', 'import socket,sys;s=socket.socket(socket.AF_UNIX);s.connect(sys.argv[1]);s.recv(9)', sockOf(out)])
    await vi.waitFor(() => expect(card).toBeDefined(), { timeout: 5000 })
    await gate.handle(post(), live())
    expect(card?.aborted).toBe(true)
    nc.kill()
  })

  it('sudo + 密钥:两层都套,值也遮', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate } = gateRig({ judge: async () => sudoAllow, sudoPassword: async () => 'pw' })
    const cmd = 'sudo tee /etc/x <<< "$SELENA_SECRET_TOK"'
    const out = rewrittenOf(await gate.handle(pre(cmd), live()))
    expect(out).toMatch(/^__selena_vf=.*\nenv SELENA_ASKPASS_SOCK=/)
    expect(stripCodexWrappers(out)).toBe(cmd)
  })
})

describe('stripCodexWrappers(历史显示)', () => {
  it('两种壳都剥回原文,不认识的不动', async () => {
    vault.put('r', 'TOK', SECRET)
    const { gate } = gateRig({ judge: async () => ({ ...ALLOW, forceAsk: true }) as BrokerOutcome, sudoPassword: async () => 'pw' })
    for (const [i, c] of [`echo 'a'\\''b' "$SELENA_SECRET_TOK"\nsecond line`, `sudo sh -c 'echo "it'\\''s"' && sudo -k; echo sudo`].entries()) {
      const out = rewrittenOf(await gate.handle(pre(c, { tool_use_id: `s${i}` }), live()))
      expect(out).not.toBe(c)
      expect(stripCodexWrappers(out)).toBe(c)
    }
    for (const c of ['ls', "env A=1 sh -c 'x'", '__selena_vf=1; echo']) expect(stripCodexWrappers(c)).toBe(c)
  })
})

it('脚本里没有值,落在给的目录里', () => {
  expect(readdirSync(join(dir, 'ud')).sort()).toEqual(['selena-codex-env.sh', 'selena-codex-hook.sh'])
  writeFileSync(host.envScript, 'tampered')
  createCodexHookHost({ scriptDir: join(dir, 'ud'), sockDir: join(dir, 'sock') }).dispose()
  expect(readFileSync(host.envScript, 'utf8')).toContain('__selena_vf')
})
