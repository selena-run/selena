// 引擎在执行节点上的那几件事,控制面这一头。只假了「真把一条 RPC 送过去」和两张表(引擎记录、账号);
// 回包校验、失败那句话、登录命令怎么拼成 ssh 都走真的。
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../../shared/account'
import type { NodeEngineStatus } from '../../shared/engine-detect'
import type { Harness } from '../../shared/harness'
import type { CoreTerminalRequest } from '../core-terminal'
import type { NodeRpcRequest, NodeRpcResponse, RemoteRpcOpts } from '../harness-fs'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getAppPath: () => '/repo' }, safeStorage: { isEncryptionAvailable: () => false } }))
vi.mock('../claude-auth', () => ({ sdkPackageVersion: () => null }))

const vm = (id: string, runtime: Harness['runtime'], profile: string): Harness => ({
  id,
  name: `${profile} · ${runtime}`,
  runtime,
  location: 'remote',
  transport: { kind: 'colima', profile, localPort: 60100 }
})
const TABLE: Harness[] = [
  { id: 'local', name: '本机', runtime: 'claude-code', location: 'local' },
  { id: 'cx-here', name: '本机 Codex', runtime: 'codex', location: 'local' },
  vm('vm-claude', 'claude-code', 'dev'),
  vm('vm-codex', 'codex', 'dev'),
  vm('vm-codex-2', 'codex', 'dev'),
  vm('other-codex', 'codex', 'spare')
]
const find = (id: string): Harness | undefined => TABLE.find((h) => h.id === id)
const node = (id: string): Harness => find(id)!

const account = (id: string, over: Partial<Account>): Account => ({ id, name: id, short: id, protocol: 'openai', kind: 'gateway', models: {}, ...over })
const ACCOUNTS = [
  account('sub', { kind: 'subscription' }),
  account('gw', { modelCatalog: { fetchedAt: 1, items: [{ id: 'gw-model' }] } as Account['modelCatalog'] })
]

const asked: Array<{ id: string; op: NodeRpcRequest['op']; runtime: unknown; ifLive: boolean }> = []
/** 每条 op 怎么答;没写的 = 送不到(节点没连着)。 */
let replies: Partial<Record<NodeRpcRequest['op'], () => NodeRpcResponse | null>> = {}
vi.mock('./registry', async () => {
  const { codexAccountModels } = await import('./codex/codex-one-shot')
  return {
    getHarness: (id: string) => find(id),
    engineAccountModels: (_rt: string, a: Account) => codexAccountModels(a),
    remoteRpc: async (id: string, req: NodeRpcRequest, _ms: number, opts: RemoteRpcOpts = {}) => {
      asked.push({ id, op: req.op, runtime: (req as { runtime?: unknown }).runtime, ifLive: opts.ifLive === true })
      return replies[req.op]?.() ?? null
    }
  }
})
vi.mock('../harness-store', () => ({ harnessRecord: (id: string) => find(id) }))
vi.mock('../account-store', () => ({ accountRecord: (id: string) => ACCOUNTS.find((a) => a.id === id), listAccounts: () => ACCOUNTS }))

/** 上那台机器看 Claude 登录文件的探针回什么。 */
let claudeProbe = 'missing'
const { __setClaudeLoginProbeForTest } = await import('./colima-node')
const { remoteEngineDailyUsage, remoteEngineGap, remoteEngineInstall, remoteEngineLogin, remoteEngineModels, remoteEngineStatus, remoteEngineUsage } =
  await import('./remote-engine')

const ok = (value: unknown) => (): NodeRpcResponse => ({ ok: true, value }) as NodeRpcResponse
const refuse = (reason: string) => (): NodeRpcResponse => ({ ok: false, reason })
const STATUS: NodeEngineStatus = {
  detect: { state: 'ok', path: '/home/dev/.selena-node/codex', version: '0.180.0' },
  login: { state: 'out' },
  loginCommand: ['/home/dev/.selena-node/codex', 'login', '--device-auth'],
  install: null
}
const USAGE = { usage: { available: true, subscriptionType: 'pro', windows: [] }, at: 5, vouchers: null }
const opened: CoreTerminalRequest[] = []
const open = async (req: CoreTerminalRequest) => {
  opened.push(req)
  return { code: 0, reason: 'exit' as const }
}

beforeEach(() => {
  asked.length = 0
  opened.length = 0
  replies = {}
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

describe('换过来之后还差哪一步', () => {
  const said = (detect: Partial<NodeEngineStatus['detect']>, login: NodeEngineStatus['login'] = { state: 'out' }): void => {
    replies['engine.status'] = ok({ ...STATUS, detect: { ...detect } as NodeEngineStatus['detect'], login })
  }
  const OK = STATUS.detect

  it('★★ 没装 / 太旧 / 跑不起来:说去哪儿、按哪颗按钮,点名那条记录;走网关账号的也一样要说', async () => {
    for (const accountId of ['', 'gw']) {
      said({ state: 'missing', hint: '' })
      const missing = await remoteEngineGap('vm-codex', accountId)
      expect(missing).toContain('还没有装 Codex')
      expect(missing).toContain('设置 → 连接 → 节点')
      expect(missing).toContain('「dev · codex」')
      said({ state: 'old', path: '/x', version: '0.90.0', min: '0.180.0', hint: '' })
      expect(await remoteEngineGap('vm-codex', accountId)).toMatch(/0\.90\.0.*0\.180\.0/)
      said({ state: 'broken', path: '/x', error: '缺 libssl' })
      expect(await remoteEngineGap('vm-codex', accountId)).toContain('缺 libssl')
    }
  })

  it('★★ 装好了、没登录:用自己的登录时才说;走 key / 网关的用不到那份登录', async () => {
    said(OK, { state: 'out' })
    expect(await remoteEngineGap('vm-codex', '')).toContain('还没有登录')
    expect(await remoteEngineGap('vm-codex', 'sub')).toContain('还没有登录')
    expect(await remoteEngineGap('vm-codex', 'gw')).toBeNull()
    said(OK, { state: 'in', via: 'ChatGPT', subscription: true })
    expect(await remoteEngineGap('vm-codex', '')).toBeNull()
  })

  it('★ 登录没问出来、节点问不到:不猜成「没登录」「没装」', async () => {
    said(OK, { state: 'unknown', error: 'x' })
    expect(await remoteEngineGap('vm-codex', '')).toBeNull()
    delete replies['engine.status']
    expect(await remoteEngineGap('vm-codex', '')).toBeNull()
    expect(asked.every((a) => a.ifLive)).toBe(true)
  })

  it('★★ 换成 Claude Code:看那台机器登没登 Claude,不问节点;本机的记录什么都不问', async () => {
    let probed = 0
    __setClaudeLoginProbeForTest(async () => (probed++, claudeProbe))
    try {
      claudeProbe = 'missing'
      expect(await remoteEngineGap('vm-claude', '')).toContain('没有 Claude 凭据')
      claudeProbe = 'login 512'
      expect(await remoteEngineGap('vm-claude', '')).toBeNull()
      expect(probed).toBe(2)
      expect(await remoteEngineGap('local', '')).toBeNull()
      expect(await remoteEngineGap('cx-here', '')).toBeNull()
      expect([probed, asked.length]).toEqual([2, 0])
    } finally {
      __setClaudeLoginProbeForTest(null)
    }
  })
})

describe('额度', () => {
  it('★★ 引擎自己的登录,账号键带机器:同一台 VM 的两条记录是一份,两台 VM 是两份,都不等于本机那份', async () => {
    replies['engine.usage'] = ok(USAGE)
    const key = async (id: string, accountId = ''): Promise<string> => (await remoteEngineUsage(node(id), accountId)).account
    const dev = await key('vm-codex')
    expect(await key('vm-codex-2')).toBe(dev)
    expect(await key('other-codex')).not.toBe(dev)
    // 订阅账号只是「用引擎自己的登录」的另一种说法,和没钉账号是同一份。
    expect(await key('vm-codex', 'sub')).toBe(dev)
    // codex-local 给本机自己登录的那份用的键。
    expect([dev, await key('other-codex')]).not.toContain('codex:own')
  })

  it('问到了原样带回来,只补上是哪个账号', async () => {
    replies['engine.usage'] = ok(USAGE)
    expect(await remoteEngineUsage(node('vm-codex'), '')).toEqual({ account: 'codex:own@colima:dev', ...USAGE })
  })

  it('★★ key / 网关账号没有套餐额度:这一头直接答,不去问节点(问到的会是那台机器自己登录的那份)', async () => {
    replies['engine.usage'] = ok(USAGE)
    replies['engine.usageDays'] = ok([{ date: '2026-12-23', tokens: 7 }])
    // 删掉了的账号也算:它不是「引擎自己的登录」。
    for (const id of ['gw', 'gone']) {
      expect(await remoteEngineUsage(node('vm-codex'), id)).toMatchObject({ account: `codex:${id}`, usage: { available: false, windows: [] }, vouchers: null })
      expect(await remoteEngineDailyUsage(node('vm-codex'), id)).toBeNull()
    }
    expect(asked).toEqual([])
  })

  it('★★ 问不到(没连着 / 引擎还没起过 / 被拒 / 回包坏了)⇒ usage:null,账号键照旧是那台机器的', async () => {
    const unknown = { account: 'codex:own@colima:dev', usage: null, at: 0, vouchers: null }
    for (const reply of [undefined, ok(null), refuse('节点内部错误:x'), ok({ usage: '坏的' })]) {
      replies = reply ? { 'engine.usage': reply, 'engine.usageDays': reply } : {}
      expect(await remoteEngineUsage(node('vm-codex'), '')).toEqual(unknown)
      expect(await remoteEngineDailyUsage(node('vm-codex'), '')).toBeNull()
    }
  })
})

describe('模型', () => {
  it('★ 网关账号的目录在这台 mac 上,不问节点;自己的登录问那台', async () => {
    replies['engine.models'] = ok([{ id: 'vm-model', name: 'VM', desc: '' }])
    expect((await remoteEngineModels(node('vm-codex'), 'gw')).map((m) => m.id)).toEqual(['', 'gw-model'])
    expect(asked).toEqual([])
    for (const id of ['', 'sub']) expect((await remoteEngineModels(node('vm-codex'), id)).map((m) => m.id)).toEqual(['vm-model'])
    expect(asked.map((a) => a.id)).toEqual(['vm-codex', 'vm-codex'])
  })

  it('★ 问不到就抛,话里说清是哪台、为什么', async () => {
    await expect(remoteEngineModels(node('vm-codex'), '')).rejects.toThrow('连不上节点「dev · codex」')
    replies['engine.models'] = refuse('节点内部错误:这台 VM 上还没有装 codex。')
    await expect(remoteEngineModels(node('vm-codex'), '')).rejects.toThrow('这台 VM 上还没有装 codex。')
  })
})

describe('只看一眼的都不叫醒节点', () => {
  it('★★ 额度、按天、模型、设置页展开时问状态:都带 ifLive;人点了安装 / 登录才允许把节点叫起来', async () => {
    replies = { 'engine.usage': ok(USAGE), 'engine.usageDays': ok([]), 'engine.models': ok([]), 'engine.status': ok(STATUS), 'engine.install': ok({ phase: 'installing' }) }
    await remoteEngineUsage(node('vm-codex'), '')
    await remoteEngineDailyUsage(node('vm-codex'), '')
    await remoteEngineModels(node('vm-codex'), '')
    await remoteEngineStatus('vm-codex', true)
    expect(asked.map((a) => [a.op, a.ifLive])).toEqual([
      ['engine.usage', true],
      ['engine.usageDays', true],
      ['engine.models', true],
      ['engine.status', true]
    ])
    expect(asked.every((a) => a.runtime === 'codex')).toBe(true)
    asked.length = 0
    await remoteEngineStatus('vm-codex')
    await remoteEngineInstall('vm-codex')
    await remoteEngineLogin('vm-codex', open)
    expect(asked.length).toBeGreaterThan(3)
    expect(asked.filter((a) => a.ifLive)).toEqual([])
  })
})

describe('装没装、登没登录', () => {
  it('问到了原样回', async () => {
    replies['engine.status'] = ok(STATUS)
    expect(await remoteEngineStatus('vm-codex')).toEqual({ ok: true, status: STATUS })
  })

  it('★★ 只有没连着才标 offline(界面据此说「节点没开」);别的失败各说各的话', async () => {
    const off = await remoteEngineStatus('vm-codex', true)
    expect(off).toMatchObject({ ok: false, offline: true })
    const said = [(off as { why: string }).why]
    for (const reply of [refuse('不认识的 op:engine.status'), refuse('节点内部错误:x'), ok({ detect: null }), ok(null)]) {
      replies['engine.status'] = reply
      const r = (await remoteEngineStatus('vm-codex', true)) as { ok: boolean; why: string; offline?: true }
      expect(r.ok).toBe(false)
      expect(r.offline).toBeUndefined()
      said.push(r.why)
    }
    expect(new Set(said).size).toBe(5)
    // 只看一眼的那一趟没去连:说「还没连上」,不说「连不上」;人按了检测、真去连过的才说连不上。
    expect(said[0]).toContain('还没连上')
    delete replies['engine.status']
    const tried = (await remoteEngineStatus('vm-codex')) as { why: string; offline?: true }
    expect(tried.offline).toBe(true)
    expect(tried.why).not.toContain('还没连上')
    for (const why of said) expect(why).toContain('「dev · codex」')
    // 说的是在查哪个引擎,不是「查版本」。
    for (const why of said.slice(1, 4)) expect(why).toContain('查 Codex')
  })

  it('★ 安装:发出去之后重新问一遍状态;没装成的那句说的是「安装」', async () => {
    replies['engine.install'] = ok({ phase: 'installing' })
    replies['engine.status'] = ok({ ...STATUS, install: { phase: 'installing' } })
    expect(await remoteEngineInstall('vm-codex')).toMatchObject({ ok: true, status: { install: { phase: 'installing' } } })
    expect(asked.map((a) => a.op)).toEqual(['engine.install', 'engine.status'])
    replies['engine.install'] = refuse('节点内部错误:EACCES')
    const r = await remoteEngineInstall('vm-codex')
    expect((r as { why: string }).why).toContain('安装 Codex')
    expect((r as { why: string }).why).toContain('EACCES')
  })

  it('★★ 本机记录、VM 上的 Claude 记录、没有的记录:三件事都不办,一条 RPC 都不发', async () => {
    replies = { 'engine.status': ok(STATUS), 'engine.install': ok({ phase: 'installing' }) }
    for (const id of ['local', 'cx-here', 'vm-claude', 'gone', '']) {
      for (const r of [await remoteEngineStatus(id), await remoteEngineInstall(id)]) {
        expect(r.ok, id).toBe(false)
        expect((r as { why: string }).why).toBeTruthy()
      }
      expect(await remoteEngineLogin(id, open), id).toBeNull()
    }
    expect(asked).toEqual([])
    expect(opened).toEqual([])
  })
})

describe('登录', () => {
  /** 真跑一遍那一行:假 ssh 只把最后一个参数交给 sh(sshd 就是这么干的),看远端程序收到什么。 */
  async function runThroughSsh(command: string, dir: string): Promise<{ ssh: string[]; out: string }> {
    const bin = join(dir, 'fake-bin')
    mkdirSync(bin)
    const log = join(dir, 'ssh-argv')
    writeFileSync(join(bin, 'ssh'), `#!/bin/bash\nprintf '%s\\n' "$@" > '${log}'\nexec sh -c "\${@: -1}"\n`)
    chmodSync(join(bin, 'ssh'), 0o755)
    const out = await new Promise<string>((res, rej) => {
      execFile('/bin/bash', ['-c', command], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }, (e, stdout) => (e ? rej(e) : res(stdout)))
    })
    const { readFileSync } = await import('node:fs')
    return { ssh: readFileSync(log, 'utf8').split('\n'), out }
  }

  it('★★ 在那台机器上跑节点给的那条命令:包成 ssh 一行,带空格 / 引号 / $ 的参数一个字不变地到那头', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'selena-remote-login-'))
    try {
      const tool = join(dir, "it's my tools")
      mkdirSync(tool)
      const codex = join(tool, 'codex')
      writeFileSync(codex, '#!/bin/sh\npwd\nfor a in "$@"; do printf "<%s>\\n" "$a"; done\n')
      chmodSync(codex, 0o755)
      const args = ['login', '--device-auth', "a 'b' c", '$HOME `id` "x"', '']
      replies['engine.status'] = ok({ ...STATUS, loginCommand: [codex, ...args] })
      await remoteEngineLogin('vm-codex', open)
      expect(opened).toHaveLength(1)
      expect(opened[0]!.title).toBe('登录 Codex(dev · codex)')
      expect(opened[0]!.command.startsWith('ssh -tt ')).toBe(true)
      const { ssh, out } = await runThroughSsh(opened[0]!.command, dir)
      expect(ssh).toContain('lima-colima-dev')
      expect(out).toBe(['/', ...args.map((a) => `<${a}>`), ''].join('\n'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('★ 成没成看跑完之后重新问到的状态', async () => {
    const states: NodeEngineStatus['login'][] = [{ state: 'out' }, { state: 'in', via: 'ChatGPT 账号', subscription: true }]
    replies['engine.status'] = () => ok({ ...STATUS, login: states.shift() })()
    expect(await remoteEngineLogin('vm-codex', open)).toEqual({ message: '登录好了。', login: { state: 'in', via: 'ChatGPT 账号', subscription: true } })
  })

  it('那台机器上没装:不开终端,把节点那句带回来', async () => {
    replies['engine.status'] = ok({ ...STATUS, login: { state: 'no-cli', hint: '这台 VM 上还没有装 codex。' }, loginCommand: null })
    expect((await remoteEngineLogin('vm-codex', open))?.message).toBe('这台 VM 上还没有装 codex。')
    expect(opened).toEqual([])
  })

  it('★ 问不到那台机器:说的是连不上,不是「没找到命令行」', async () => {
    const r = await remoteEngineLogin('vm-codex', open)
    expect(r?.login.state).toBe('unknown')
    expect(r?.message).toContain('连不上节点「dev · codex」')
    expect(opened).toEqual([])
  })
})
