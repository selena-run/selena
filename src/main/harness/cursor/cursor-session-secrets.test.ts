// 密钥注入、sudo、分叉、用量行:真会话 + 真宿主 + 假 SDK。跑命令的那层照 SDK 的样子接包装,底下真起 bash。
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrokerOutcome } from '../../approval-broker'
import { createSecretVault, type SecretVault } from '../../secret-vault'
import type { SudoPassword } from '../shell-secrets'
import type { CursorSessionSecrets } from './cursor-secrets'
import { rig, type BrokerCall, type Rig } from './cursor-session.testutil'
import type { FakeTurn } from './host/fake-sdk.testutil'
import type { ShellCore, ShellCoreOptions } from './host/shell-secrets'

const V = 'zq9Secr3tVALUE7731'
const CARD = { behavior: 'allow', updatedInput: {}, via: 'card', forceAsk: true, card: { behavior: 'allow' } } as BrokerOutcome
let r: Rig
let vault: SecretVault
const password = vi.fn<SudoPassword>()
beforeEach(() => {
  vault = createSecretVault({ remembered: { get: () => null, set: () => false, delete: () => undefined, list: () => [] } })
  password.mockReset()
  password.mockResolvedValue('hunter2')
})
afterEach(async () => {
  await r?.close()
  vault.clearAll()
})

const bash: ShellCore = {
  async *execute(_ctx, o) {
    const c = spawn('bash', ['-c', o.command], { env: { ...process.env, ...o.requestScopedEnv, PATH: `${r.dir}/bin:${process.env['PATH']}` }, stdio: ['ignore', 'pipe', 'pipe'] })
    const out: string[] = []
    const err: string[] = []
    c.stdout.on('data', (d) => out.push(String(d)))
    c.stderr.on('data', (d) => err.push(String(d)))
    const code = await new Promise<number | null>((res) => c.on('close', res))
    yield { type: 'stdout', data: out.join('') }
    yield { type: 'stderr', data: err.join('') }
    yield { type: 'exit', code }
  },
  getCwd: () => '/w',
  getWorkspacePath: () => '/w'
}

type Wrap = (c: ShellCore) => ShellCore
const wrapOf = (t: FakeTurn, sub = false): Wrap => {
  const local = t.agentOpts['local'] as Record<string, any>
  return (sub ? local['subagentInherit'] : local)['resourceProviderOptions']['shellCoreWrapper'] as Wrap
}
interface Ran { kind: string; reason?: string; out: string; code?: unknown; sent?: unknown }
/** 照引擎的次序:先问,批了才跑;`actual` = 真去跑的那条(默认就是批的那条)。 */
async function shell(t: FakeTurn, core: ShellCore, id: string, command: string, actual = command): Promise<Ran> {
  const d = await t.approve({ kind: 'shell', command, toolCallId: id })
  if (d.kind !== 'approved') return { kind: d.kind, reason: (d as { reason?: string }).reason, out: '' }
  let out = ''
  let code: unknown
  for await (const e of core.execute(null, { command: actual, toolCallId: id } as ShellCoreOptions)) {
    if (e.data) out += e.data
    if (e.type === 'exit') code = e['code']
  }
  return { kind: 'approved', out, code, sent: d }
}
const secrets = (sudo = true): { secrets: CursorSessionSecrets } => ({ secrets: { vault, helperDir: r.dir, ...(sudo ? { sudoPassword: password } : {}) } })

/** 每条命令跑一遍,结果按次序收好。 */
async function go(cmds: Array<string | [string, string]>, o: { decide?: (c: BrokerCall) => BrokerOutcome; wrap?: boolean; sub?: boolean; deps?: boolean } = {}): Promise<Ran[]> {
  const got: Ran[] = []
  r = rig({
    script: async (t) => {
      const core = o.wrap === false ? bash : wrapOf(t, o.sub)(bash)
      for (const [i, c] of cmds.entries()) {
        const [asked, actual] = typeof c === 'string' ? [c, c] : c
        got.push(await shell(t, core, `c${i}`, asked, actual))
      }
    },
    decide: (c) => (o.decide?.(c) ?? CARD) as { behavior: 'allow' }
  })
  mkdirSync(join(r.dir, 'bin'))
  // 像 sudo -A:找帮助脚本要密码,对了才跑。
  writeFileSync(join(r.dir, 'bin/sudo'), '#!/bin/sh\n[ "$1" = -A ] || { echo no-A; exit 9; }\nshift\n[ "$("$SUDO_ASKPASS")" = hunter2 ] || { echo refused; exit 1; }\nexec "$@"\n', { mode: 0o755 })
  r.open({}, o.deps === false ? {} : secrets()).send('跑')
  await r.idle()
  return got
}

describe('密钥', () => {
  it('★ 值进了那条命令,输出是遮过的;答复里的值不进记录', async () => {
    vault.put('r1', 'TOK', V)
    const [a, b] = await go(['test ${#SELENA_SECRET_TOK} = 18 && echo "v=$SELENA_SECRET_TOK"', 'echo "[$SELENA_SECRET_NAMES]"'])
    expect(a).toMatchObject({ code: 0, out: 'v=«secret:TOK»\n' })
    // 不引用密钥的命令原样跑,什么也不多带。
    expect(b).toMatchObject({ code: 0, out: '[]\n', sent: { kind: 'approved' } })
    await r.close()
    expect(JSON.stringify(r.events)).not.toContain(V)
  })

  it('★ 没提供的:不弹卡,直接拒,说清怎么要', async () => {
    const [a] = await go(['echo $SELENA_SECRET_NOPE'])
    expect(a).toMatchObject({ kind: 'rejected', reason: expect.stringContaining('NOPE 还没有提供') })
    expect(r.asked).toEqual([])
  })

  it('等卡的时候密钥被清掉:批了也不跑', async () => {
    vault.put('r1', 'TOK', V)
    const [a] = await go(['echo $SELENA_SECRET_TOK'], { decide: () => (vault.clearAll(), CARD) })
    expect(a).toMatchObject({ kind: 'rejected', reason: expect.stringContaining('TOK 还没有提供') })
  })

  it('★ SDK 没用上包装:用密钥的一律拒(不会拿着空变量去跑),普通命令照跑', async () => {
    vault.put('r1', 'TOK', V)
    const [a, b] = await go(['echo "x$SELENA_SECRET_TOK"', 'echo ok'], { wrap: false })
    expect(a!.kind).toBe('rejected')
    expect(b).toMatchObject({ code: 0, out: 'ok\n' })
  })

  it('批的和真跑的不是一条:不跑', async () => {
    vault.put('r1', 'TOK', V)
    const [a] = await go([['echo $SELENA_SECRET_TOK', 'echo $SELENA_SECRET_TOK | tee /dev/stderr']])
    expect(a).toMatchObject({ code: 1, out: expect.stringContaining('没有执行') })
  })

  it('子代理的命令走同一个包装', async () => {
    vault.put('r1', 'TOK', V)
    const [a] = await go(['echo "$SELENA_SECRET_TOK"'], { sub: true })
    expect(a).toMatchObject({ code: 0, out: '«secret:TOK»\n' })
  })

  it('这段会话没接密钥:引用了就拒', async () => {
    const [a] = await go(['echo $SELENA_SECRET_TOK'], { deps: false })
    expect(a).toMatchObject({ kind: 'rejected', reason: '这段对话里用不了 Selena 的密钥。' })
  })

  it('写过密钥的文件:引擎用读文件工具来读就拒,别的文件照常问', async () => {
    vault.put('r1', 'TOK', V)
    const got: unknown[] = []
    r = rig({
      script: async (t) => {
        await t.approve({ kind: 'shell', command: 'echo "$SELENA_SECRET_TOK" > /elsewhere/.env', toolCallId: 'c1' })
        for (const path of ['/elsewhere/.env', '/elsewhere/a']) got.push(await t.approve({ kind: 'read', path, toolCallId: path }))
      },
      decide: () => CARD as { behavior: 'allow' }
    })
    r.open({}, secrets()).send('写')
    await r.idle()
    expect(got).toEqual([{ kind: 'rejected', reason: expect.stringContaining('写过密钥') }, { kind: 'approved' }])
    expect(r.asked).toHaveLength(2)
  })
})

describe('sudo', () => {
  it('★ 点了允许 → 弹密码卡 → 真的带着密码跑成', async () => {
    const [a] = await go(['sudo echo root'])
    expect(a).toMatchObject({ code: 0, out: 'root\n' })
    expect(password).toHaveBeenCalledTimes(1)
    expect(password.mock.calls[0]![0]).toBe('sudo echo root')
  })

  it('密码卡点了取消:sudo 自己失败', async () => {
    password.mockResolvedValue(null)
    const [a] = await go(['sudo echo root'])
    expect(a).toMatchObject({ code: 1, out: 'refused\n' })
  })

  it('批了却没跑(引擎自己放弃了):这一轮完就关通道,通道文件不留', async () => {
    let cmd = ''
    r = rig({
      script: async (t) => {
        wrapOf(t)({
          ...bash,
          async *execute() {
            /* 不会被叫到 */
          }
        })
        cmd = JSON.stringify(await t.approve({ kind: 'shell', command: 'sudo ls', toolCallId: 'c1' }))
      },
      decide: () => CARD as { behavior: 'allow' }
    })
    const files: string[] = []
    const s = r.open({}, { secrets: { vault, helperDir: r.dir, sudoPassword: password } })
    // 通道的位置只在改写后的命令里,从送给宿主的那份抄出来。
    const child = async (): Promise<void> => {
      for (const c of r.children) {
        const raw = (c as unknown as { on(e: 'line', f: (m: unknown) => void): void })
        raw.on('line', (m) => files.push(...[...JSON.stringify(m).matchAll(/SELENA_ASKPASS_SOCK='([^']+)'/g)].map((x) => x[1]!)))
      }
    }
    s.send('跑')
    await child()
    await r.until((e) => e.kind === 'busy' && e.busy)
    await child()
    await r.idle()
    expect(cmd).toContain('approved')
    expect(files.length).toBeGreaterThan(0)
    await vi.waitFor(() => expect(existsSync(files[0]!)).toBe(false))
    expect(password).not.toHaveBeenCalled()
  })
})

const call = { type: 'model-call-completed', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } }

describe('记录里给用量和分叉用的那几行', () => {
  const lines = async (id: string): Promise<Array<Record<string, any>>> => {
    await r.engine.dispose()
    return readFileSync(join(r.dir, 'store', id, 'log.ndjson'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  }

  it('每句话记下发出去的模型、SDK 那边的编号;整理记忆单记一行', async () => {
    r = rig({
      script: (t) => (t.delta(call), { usage: call.usage }),
      summarize: () => ({ usage: { inputTokens: 40, outputTokens: 2, totalTokens: 42 } })
    })
    const s = r.open({ model: 'composer-2' })
    s.send('一')
    await r.idle()
    const n = r.events.length
    s.send('/compact')
    await r.idle(n)
    s.end()
    const id = r.of('session')[0]!.sessionId
    await vi.waitFor(async () => expect((await lines(id)).some((l) => l.t === 'compact')).toBe(true))
    const got = await lines(id)
    expect(got.map((l) => l.t).sort()).toEqual(['compact', 'end', 'run', 'up', 'user'])
    expect(got[0]).toMatchObject({ t: 'user', model: 'composer-2' })
    const run = got.find((l) => l.t === 'run')!.run
    expect(run).toMatch(/^run-/)
    expect(got[3]).toMatchObject({ t: 'end', run })
    expect(got[4]).toMatchObject({ model: 'composer-2', usage: { inputTokens: 40 } })
  })

  it('★ 从某一轮分叉:新会话只有到那一轮为止的内容,原来的不动;没说过话的不能分叉', async () => {
    r = rig({ script: (t) => void t.delta({ type: 'text-delta', text: `答${t.message}` }) })
    const s = r.open()
    expect(await s.fork!('turn-x')).toMatchObject({ ok: false })
    s.send('一')
    await r.idle()
    const n = r.events.length
    s.send('二')
    await r.idle(n)
    const id = r.of('session')[0]!.sessionId
    const [t1, t2] = r.of('rewindPoint').map((e) => e.uuid)
    // 假 SDK 不写存储,这里照它的样子补上:两轮各一个 run。
    const log = join(r.dir, 'store', id, 'log.ndjson')
    await vi.waitFor(() => expect(readFileSync(log, 'utf8').match(/"t":"end"/g)).toHaveLength(2))
    const runs = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.t === 'run').map((l) => l.run as string)
    const sdk = join(r.dir, 'store', id, 'sdk')
    const file = (name: string, rows: unknown[]): void => writeFileSync(join(sdk, name), rows.map((x) => `${JSON.stringify(x)}\n`).join(''))
    mkdirSync(sdk, { recursive: true })
    const ref = (b: string): object => ({ schemaVersion: 1, rootBlobId: b })
    file('agents.ndjson', [{ agentId: id, cwd: '/w', status: 'idle', name: null, createdAt: 1, updatedAt: 2, latestCheckpoint: ref('b2') }])
    file('runs.ndjson', runs.map((runId, i) => ({ runId, agentId: id, turnNumber: i + 1, status: 'finished', startCheckpointRef: i ? ref('b1') : null, latestCheckpointRef: ref(`b${i + 1}`) })))
    file('checkpoints.ndjson', ['b1', 'b2'].map((blobId) => ({ agentId: id, blobId, dataBase64: 'AA==' })))

    const f = await s.fork!(t1!, '另一条路', false)
    expect(f).toEqual({ ok: true, sessionId: expect.any(String) })
    const forked = (f as { sessionId: string }).sessionId
    expect(forked).not.toBe(id)
    const text = JSON.stringify(await r.store.transcript('/w', forked, {}))
    expect(text).toContain('答一')
    expect(text).not.toContain('答二')
    expect(JSON.stringify(await r.store.transcript('/w', id, {}))).toContain('答二')
    expect(await s.fork!(t1!, undefined, true)).toEqual({ ok: true, fresh: true })
    expect(t2).not.toBe(t1)
  })
})
