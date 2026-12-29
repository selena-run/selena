// 目录信不信任由用户定:开线程不许带可写沙箱(带了 Codex 就把目录记成受信任),自带的配置没生效要说一声。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentMode } from '../../../shared/agent'
import { note, rig, started, tick, until, type Responder } from './codex-session.testutil'
import { CODEX_UNTRUSTED_NOTICE } from './codex-trust'

type Rig = ReturnType<typeof rig>
const policy = (r: Rig, i: number): unknown => (r.params('turn/start', i)['sandboxPolicy'] as { type?: string } | undefined)?.type
const settle = async (r: Rig): Promise<void> => {
  r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
  await until(() => (r.events[r.events.length - 1] as { busy?: boolean }).busy === false)
}
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const ticks = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await tick()
}

describe('开新线程不带可写沙箱', () => {
  it.each(['manual', 'edit', 'plan'] as AgentMode[])('%s 模式:thread/start 一律 read-only', async (mode) => {
    const r = rig({ config: { mode } })
    await started(r)
    expect(r.params('thread/start')['sandbox']).toBe('read-only')
    // 计划模式就该只读,不用再带;别的模式由第一轮带上可写的,否则第一轮什么都写不了。
    expect(policy(r, 0)).toBe(mode === 'plan' ? undefined : 'workspaceWrite')
  })

  it('可写的只带一次:第二轮线程已经是可写的了', async () => {
    const r = rig()
    await started(r)
    await settle(r)
    await started(r, 'again')
    expect([policy(r, 0), policy(r, 1)]).toEqual(['workspaceWrite', undefined])
  })

  it('第一轮没开成:线程还停在只读,下一轮接着带', async () => {
    let n = 0
    const r = rig({ responders: { 'turn/start': () => (++n === 1 ? { __error: 'x' } : { turn: { id: 'U1' } }) } })
    await started(r)
    await started(r, 'b')
    expect([policy(r, 0), policy(r, 1)]).toEqual(['workspaceWrite', 'workspaceWrite'])
  })

  it('第一句就是 /goal:可写沙箱走 thread/settings/update(下一轮是 Codex 自己开的,没有 turn/start 可带)', async () => {
    const r = rig({ responders: { 'thread/settings/update': () => ({}), 'thread/goal/set': () => ({ goal: {} }) } })
    r.session.send('/goal 把测试修绿')
    await until(() => r.sent('thread/settings/update').length > 0)
    expect(r.params('thread/start')['sandbox']).toBe('read-only')
    expect(r.params('thread/settings/update')['sandboxPolicy']).toMatchObject({ type: 'workspaceWrite' })
  })

  it('★ 可写沙箱照用户自己配的填:策略是整份覆盖,写死会让配了联网的人断网、配了不许写 /tmp 的反而能写', async () => {
    const cases: Array<[unknown, Record<string, unknown>]> = [
      [{ network_access: true, writable_roots: ['/x'] }, { networkAccess: true }],
      [{ exclude_slash_tmp: true, exclude_tmpdir_env_var: true }, { excludeSlashTmp: true, excludeTmpdirEnvVar: true }],
      [null, {}],
      [undefined, {}]
    ]
    for (const [cfg, over] of cases) {
      const r = rig({ responders: { 'config/read': () => ({ config: { sandbox_workspace_write: cfg } }) } })
      await started(r)
      expect(r.params('turn/start')['sandboxPolicy']).toEqual({ type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false, ...over })
      expect(r.sent('config/read').map((m) => m['params'])).toContainEqual({ cwd: '/w' })
    }
    // 问不出来(老版本没有这个方法):按 Codex 的默认,照样能写
    const r = rig({ responders: { 'config/read': () => ({ __error: 'x' }) } })
    await started(r)
    expect(r.params('turn/start')['sandboxPolicy']).toMatchObject({ type: 'workspaceWrite', networkAccess: false })
  })

  it('接回旧对话照模式带:resume 不会改信任', async () => {
    const r = rig({ config: { resume: 'OLD' } })
    await started(r)
    expect(r.params('thread/resume')['sandbox']).toBe('workspace-write')
    expect(policy(r, 0)).toBeUndefined()
  })
})

describe('项目自带的 Codex 配置没生效:说一声', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const dotCodex = (...files: string[]): string => {
    const d = mkdtempSync(join(tmpdir(), 'codex-trust-'))
    dirs.push(d)
    for (const f of files) {
      if (f.endsWith('/')) mkdirSync(join(d, f))
      else writeFileSync(join(d, f), '{}')
    }
    return d
  }
  const OFF = 'To load project-local config, hooks, and exec policies, add /w as a trusted project in …'
  const layer = (over: Record<string, unknown> = {}, dir = '/nope'): Responder => () => ({ config: {}, layers: [{ name: { type: 'user', file: '/h' }, config: { model: 'm' } }, { name: { type: 'project', dotCodexFolder: dir }, disabledReason: OFF, config: { mcp_servers: {} }, ...over }] })
  const notices = (events: Array<{ kind: string }>): unknown[] => events.filter((e) => e.kind === 'notice')
  const run = async (read: Responder, config = {}): Promise<Rig> => {
    const r = rig({ config, responders: { 'config/read': read } })
    await started(r)
    await ticks()
    return r
  }
  const SAID = [{ kind: 'notice', runId: 'r', level: 'info', text: CODEX_UNTRUSTED_NOTICE }]

  it('config.toml 里有东西、没受信任 ⇒ 一条提示', async () => {
    const r = await run(layer())
    expect(notices(r.events)).toEqual(SAID)
    expect(r.params('config/read')).toEqual({ cwd: '/w', includeLayers: true })
  })

  it('只有 hooks.json / 只有规则 / 只有子代理:回包里看不到键,也要说', async () => {
    expect(notices((await run(layer({ config: {} }, dotCodex('hooks.json')))).events)).toEqual(SAID)
    expect(notices((await run(layer({ config: {} }, dotCodex('rules/')))).events)).toEqual(SAID)
    expect(notices((await run(layer({ config: {} }, dotCodex('agents/')))).events)).toEqual(SAID)
  })

  it('只有技能、受信任了、停用的不是项目那层、没有 .codex、问不出来 ⇒ 不出声', async () => {
    const quiet: Responder[] = [layer({ config: {} }, dotCodex('skills/')), layer({ disabledReason: null }), layer({ name: { type: 'system' } }), () => ({ config: {}, layers: [] }), () => ({ config: {} }), () => ({ __error: 'x' })]
    for (const read of quiet) expect(notices((await run(read)).events)).toEqual([])
  })

  it('他明着标过 untrusted 的:不说(终端里也不会再问,照提示做走不通)', async () => {
    const MARKED = '/w is marked as untrusted in the effective configuration. To load project-local config, …'
    expect(notices((await run(layer({ disabledReason: MARKED }))).events)).toEqual([])
  })

  it('★ 说这一句不算「模型有回音」:一直没动静照样提醒', async () => {
    const r = rig({ deps: { stallMs: 40 }, responders: { 'config/read': layer() } })
    await started(r)
    await wait(90)
    expect(notices(r.events)).toEqual([...SAID, expect.objectContaining({ level: 'warn', text: expect.stringContaining('还没开始回') })])
  })

  it('接回旧对话不问', async () => {
    const r = await run(layer(), { resume: 'OLD' })
    expect(r.sent('turn/start')).toHaveLength(1)
    expect(notices(r.events)).toEqual([])
    expect(r.sent('config/read').filter((m) => (m['params'] as { includeLayers?: boolean }).includeLayers)).toEqual([])
  })

  it('同一个目录一台引擎只说一次', async () => {
    const r = await run(layer())
    await r.session.end()
    const fresh = r.reopen({}, { resume: undefined })
    fresh.session.send('hi')
    await until(() => r.sent('thread/start').length === 2)
    await ticks()
    expect(notices(fresh.events)).toEqual([])
  })
})
