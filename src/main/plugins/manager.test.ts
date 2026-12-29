// manager + host-session + host-runtime 串起来跑:宿主进程换成「进程内的假进程」,但里面跑的是
// 真的 host-runtime,消息过一遍 structuredClone(和真 IPC 一样只能传可序列化的东西)。
// 真 utilityProcess 那一层由 e2e 探针覆盖(e2e/plugins-probe.mjs)。

import { describe, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PluginContext, PluginModule } from '../../plugin-api'
import type { PluginCapability, PluginManifest, PluginsSnapshot } from '../../shared/plugins'
import { IMPLEMENTED_CAPABILITIES, PLUGIN_API_VERSION, PLUGIN_CAPABILITIES } from '../../shared/plugins'
import { makeGate } from './capabilities'
import { createHostRuntime } from './host-runtime'
import type { HostProc } from './host-session'
import { CRASH_LIMIT, createPluginManager, type PluginSettings } from './manager'
import type { Discovered } from './plan'
import { secretsApi } from './plugin-secrets'
import { HOST_PING, type HostToMain, type MainToHost, type PluginToMain } from './protocol'
import { linePair } from './__fixtures__/line-pair'

const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
async function flush(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await tick()
}

type Behaviour = PluginModule | 'crash-on-activate'

function world(behaviours: Record<string, Behaviour>, opts: { safeMode?: boolean } = {}) {
  const spawned: Array<{
    proc: HostProc
    die: (code: number | null) => void
    /** 冒充:不走专线,直接往共用通道上发(插件拿 process.parentPort 能做的事)。 */
    shared: (m: unknown) => void
    /** 宿主那一端的专线,按插件 id。 */
    lines: Map<string, ReturnType<typeof linePair>['host']>
  }> = []
  const spawn = (): HostProc => {
    const msgL: Array<(m: HostToMain) => void> = []
    const exitL: Array<(c: number | null) => void> = []
    const pairs: Array<ReturnType<typeof linePair>> = []
    const hostLines = new Map<string, ReturnType<typeof linePair>['host']>()
    let dead = false
    const die = (code: number | null): void => {
      if (dead) return
      dead = true
      for (const p of pairs) p.main.close()
      setImmediate(() => exitL.forEach((f) => f(code)))
    }
    const runtime = createHostRuntime({
      send: (m) => {
        if (dead) return
        const copy = structuredClone(m)
        setImmediate(() => !dead && msgL.forEach((f) => f(copy)))
      },
      load: (abs) => {
        const id = abs.split('/').slice(-2)[0]
        const b = behaviours[id]
        if (!b) throw new Error(`Cannot find module '${abs}'`)
        if (b === 'crash-on-activate') {
          return {
            activate: () => {
              die(139)
              return new Promise(() => {})
            }
          }
        }
        return b
      },
      exit: (code) => die(code),
      activateTimeoutMs: 200
    })
    const proc: HostProc = {
      pid: 4000 + spawned.length,
      postMessage: (m: MainToHost) => {
        if (dead) return
        const copy = structuredClone(m)
        setImmediate(() => !dead && runtime.onMessage(copy))
      },
      postInit: (m) => {
        if (dead) return []
        const made = m.plugins.map(() => linePair())
        pairs.push(...made)
        m.plugins.forEach((s, i) => hostLines.set(s.id, made[i].host))
        const copy = structuredClone(m)
        setImmediate(() => !dead && runtime.onMessage(copy, made.map((x) => x.host)))
        return made.map((x) => x.main)
      },
      onMessage: (cb) => msgL.push(cb),
      onExit: (cb) => exitL.push(cb),
      onStderr: () => {},
      kill: () => die(null)
    }
    setImmediate(() => !dead && msgL.forEach((f) => f({ t: 'ready' })))
    const shared = (m: unknown): void => {
      const copy = structuredClone(m) as HostToMain
      setImmediate(() => !dead && msgL.forEach((f) => f(copy)))
    }
    spawned.push({ proc, die, shared, lines: hostLines })
    return proc
  }

  let discovered: Discovered[] = []
  let saved: PluginSettings = { enabled: {}, devPaths: [] }
  const timers: Array<() => void> = []
  const snaps: PluginsSnapshot[] = []
  const logs: string[] = []
  const stopped: unknown[] = []
  const ups: string[] = []
  const secretStore: Record<string, Record<string, string>> = {}

  const mgr = createPluginManager({
    apiVersion: PLUGIN_API_VERSION,
    platform: 'darwin',
    safeMode: opts.safeMode ?? false,
    roots: () => ({ builtinDirs: [], installedDir: '/x', devPaths: [] }),
    scan: () => discovered,
    loadSettings: () => saved,
    saveSettings: (s) => {
      saved = s
    },
    storagePathOf: (id) => join(tmpdir(), 'selena-plugin-test', id),
    spawn,
    api: secretsApi({
      available: () => true,
      read: () => structuredClone(secretStore),
      write: (v) => {
        for (const k of Object.keys(secretStore)) delete secretStore[k]
        Object.assign(secretStore, v)
        return true
      },
      decrypt: (enc) => (enc ? Buffer.from(enc, 'base64').toString().replace(/^enc:/, '') : null),
      encrypt: (p) => Buffer.from('enc:' + p).toString('base64')
    }),
    onPluginUp: (id) => ups.push(id),
    onSnapshot: (s) => snaps.push(s),
    log: (p, l, t) => logs.push(`${l} ${p ?? '-'} ${t}`),
    onHostStopped: (i) => stopped.push(i),
    setTimer: (fn) => {
      timers.push(fn)
      return fn
    },
    clearTimer: (t) => {
      const i = timers.indexOf(t as () => void)
      if (i >= 0) timers.splice(i, 1)
    }
  })

  return {
    mgr,
    spawned,
    timers,
    logs,
    stopped,
    ups,
    secretStore,
    setPlugins(list: Array<Partial<PluginManifest> & { id: string }>) {
      discovered = list.map((m) => ({
        id: m.id,
        dir: `/plugins/${m.id}`,
        source: 'installed',
        manifest: { name: m.id, version: '1.0.0', engines: { selena: '^0.1.0' }, main: 'main.cjs', capabilities: [], egress: [], ...m }
      }))
    },
    /** 清单读不出来的那种:没有 manifest,只有目录名和原因。 */
    setBroken(list: Array<Pick<Discovered, 'id' | 'manifestErrors' | 'needsUpdate'> & { dir?: string }>) {
      discovered = list.map((d) => ({ dir: `/plugins/${d.id}`, source: 'installed', ...d }))
    },
    /** 同一个 id 几份的那种,自己给全。 */
    setCopies(list: Array<Pick<Discovered, 'id' | 'dir' | 'source'> & { version: string; requires?: string[] }>) {
      discovered = list.map(({ id, dir, source, version, requires }) => ({
        id,
        dir,
        source,
        manifest: { id, name: id, version, engines: { selena: '^0.1.0' }, main: 'main.cjs', capabilities: [], egress: [], ...(requires ? { requires } : {}) }
      }))
    },
    /** 装作删目录:下次扫描就没有它了。 */
    drop(d: Discovered) {
      discovered = discovered.filter((x) => x.dir !== d.dir)
    },
    settings: () => saved,
    /** 每份在快照里什么样:目录 → 开没开、是不是没在用。 */
    copies: (id: string) => Object.fromEntries(mgr.snapshot().plugins.filter((p) => p.id === id).map((p) => [p.dir, p.shadowed ? 'shadowed' : p.enabled])),
    state(id: string) {
      return mgr.snapshot().plugins.find((p) => p.id === id)
    }
  }
}

async function settle(w: ReturnType<typeof world>): Promise<void> {
  await flush()
  await w.mgr.whenSettled()
  await flush()
}

describe('插件管理器', () => {
  it('外观插件(没有 main):不起宿主,启用即 active;带代码的依赖它也能起', async () => {
    const w = world({ coder: { activate: () => {} } })
    w.setPlugins([
      { id: 'look', main: undefined, capabilities: ['ui.skin'] },
      { id: 'coder', requires: ['look'] }
    ])
    // plan() 是同步的:没 refresh 过也能拿到(开机建窗口时要用)。
    expect(w.mgr.plan().plugins.map((p) => p.d.id)).toEqual(['coder', 'look'])
    await w.mgr.setEnabled('look', true)
    await settle(w)
    expect(w.state('look')?.state).toBe('active')
    expect(w.spawned).toHaveLength(0)
    expect(w.mgr.snapshot().host.state).toBe('idle')
    await w.mgr.setEnabled('coder', true)
    await settle(w)
    expect(w.state('coder')?.state).toBe('active')
    // 宿主里只有 coder,依赖 look 那一条没交给宿主(否则宿主会判「依赖没起来」)。
    expect(await w.mgr.call('coder', HOST_PING)).toEqual({ pong: true, plugins: ['coder'] })
    await w.mgr.setEnabled('look', false)
    await settle(w)
    expect(w.state('look')?.state).toBe('disabled')
    expect(w.state('coder')).toMatchObject({ state: 'failed', problem: { kind: 'requires' } })
  })

  it('清单读不出来的:关着也写原因(这一行没有别的信息);Selena 太旧的那种归到版本', async () => {
    const w = world({})
    w.setBroken([
      { id: 'old', manifestErrors: ['缺少 "main"'] },
      { id: 'new', manifestErrors: ['需要更新 Selena'], needsUpdate: '需要更新 Selena' }
    ])
    await w.mgr.refresh()
    await settle(w)
    expect(w.state('old')).toMatchObject({ state: 'disabled', problem: { kind: 'manifest', detail: '缺少 "main"' } })
    expect(w.state('new')).toMatchObject({ state: 'disabled', problem: { kind: 'engine', message: '需要更新 Selena' } })
    await w.mgr.setEnabled('new', true)
    await settle(w)
    expect(w.state('new')).toMatchObject({ state: 'failed', problem: { kind: 'engine' } })
  })

  describe('同一个 id 几份', () => {
    const mine = { id: 'k', dir: '/i/k', source: 'installed' as const }
    const old = { id: 'k', dir: '/i/k-old', source: 'installed' as const, version: '0.5.0' }
    const own = { id: 'k', dir: '/b/k', source: 'builtin' as const, version: '0.7.0' }

    it('安全模式也认得出哪份在用(进来就是为了关掉出问题的那份)', async () => {
      const w = world({}, { safeMode: true })
      w.setCopies([{ ...mine, version: '0.6.1' }, own])
      await w.mgr.refresh()
      expect(w.copies('k')).toEqual({ '/i/k': 'shadowed', '/b/k': true })
    })

    it('没在用的那份自己也跑不了:快照里带着原因', async () => {
      const w = world({})
      w.setBroken([
        { id: 'k', dir: '/i/a', manifestErrors: ['缺少 "main"'] },
        { id: 'k', dir: '/i/b', manifestErrors: ['需要更新 Selena'], needsUpdate: '需要更新 Selena' }
      ])
      await w.mgr.refresh()
      const b = w.mgr.snapshot().plugins.find((p) => p.dir === '/i/b')
      expect(b).toMatchObject({ state: 'disabled', shadowed: { next: true }, problem: { kind: 'engine', message: '需要更新 Selena' } })
    })

    it('卸没在用的那份:按目录认,不动开关,别的已安装目录留着', async () => {
      const w = world({ k: { activate: () => {} } })
      w.setCopies([{ ...mine, version: '0.6.1' }, old, own])
      await w.mgr.setEnabled('k', true)
      const gone: string[] = []
      const rm = (d: Discovered): void => (gone.push(d.dir), w.drop(d))
      expect(await w.mgr.uninstall('/i/k-old', rm)).toEqual({ id: 'k', installedLeft: true })
      expect(await w.mgr.uninstall('/i/k', rm)).toEqual({ id: 'k', installedLeft: false })
      expect(gone).toEqual(['/i/k-old', '/i/k'])
      expect(w.settings().enabled).toEqual({ k: true })
      await expect(w.mgr.uninstall('/b/k', rm)).rejects.toThrow('只能卸载')
      expect(gone).toHaveLength(2)
    })

    it.each([true, false])('卸在用的那份,自带的接上:开关照旧是 %s', async (on) => {
      const w = world({ k: { activate: () => {} } })
      w.setCopies([{ ...mine, version: '0.8.0' }, own])
      await w.mgr.setEnabled('k', on)
      await settle(w)
      let during: unknown
      await w.mgr.uninstall('/i/k', (d) => {
        during = w.mgr.running()
        w.drop(d)
      })
      await settle(w)
      expect(during).toEqual([]) // 删目录时宿主里已经没有它
      expect(w.copies('k')).toEqual({ '/b/k': on })
      expect(w.mgr.running()).toEqual(on ? ['k'] : [])
    })

    it('本地目录那份把宿主弄崩了:移除它之后,换回来的那份照常加载,不替它背隔离', async () => {
      const w = world({ kdev: 'crash-on-activate', k: { activate: () => {} } })
      w.setCopies([{ id: 'k', dir: '/d/kdev', source: 'dev', version: '0.8.0' }, own])
      await w.mgr.setEnabled('k', true)
      await settle(w)
      expect(w.state('k')).toMatchObject({ dir: '/d/kdev', problem: { kind: 'host' } })
      w.setCopies([own])
      await w.mgr.removeDevPath('/d/kdev')
      w.timers.shift()?.()
      await settle(w)
      expect(w.state('k')).toMatchObject({ dir: '/b/k', state: 'active' })
    })

    it('最后一份卸掉:开关记录清掉;删不掉:开关恢复原样', async () => {
      const w = world({ k: { activate: () => {} } })
      w.setCopies([{ ...mine, version: '0.8.0' }])
      await w.mgr.setEnabled('k', true)
      await expect(
        w.mgr.uninstall('/i/k', () => {
          throw new Error('删不掉')
        })
      ).rejects.toThrow('删不掉')
      expect(w.copies('k')).toEqual({ '/i/k': true })
      await w.mgr.uninstall('/i/k', w.drop)
      expect(w.settings().enabled).toEqual({})
    })
  })

  it('启用 → 宿主起来 → active;ping 能通;关掉最后一个 → 宿主停', async () => {
    let got: PluginContext | null = null
    const w = world({ hello: { activate: (ctx) => void (got = ctx) } })
    w.setPlugins([{ id: 'hello' }])
    await w.mgr.refresh()
    expect(w.state('hello')?.state).toBe('disabled') // 装的默认关
    await w.mgr.setEnabled('hello', true)
    await settle(w)
    expect(w.state('hello')?.state).toBe('active')
    expect(got!.plugin.id).toBe('hello')
    expect(got!.secrets).toBeUndefined() // 没声明就不挂
    expect(await w.mgr.call('hello', HOST_PING)).toEqual({ pong: true, plugins: ['hello'] })
    await w.mgr.setEnabled('hello', false)
    await settle(w)
    expect(w.mgr.snapshot().host.state).toBe('idle')
    expect(w.state('hello')?.state).toBe('disabled')
  })

  it('activate 抛了:带原文失败,不影响同一宿主里的别人', async () => {
    const w = world({
      bad: {
        activate: () => {
          throw new Error('令牌没配')
        }
      },
      good: { activate: () => {} }
    })
    w.setPlugins([{ id: 'bad' }, { id: 'good' }])
    await w.mgr.setEnabled('bad', true)
    await w.mgr.setEnabled('good', true)
    await settle(w)
    expect(w.state('bad')).toMatchObject({ state: 'failed', problem: { kind: 'activate', message: '令牌没配' } })
    expect(w.state('bad')?.problem?.detail).toContain('令牌没配') // 堆栈原样给
    expect(w.state('good')?.state).toBe('active')
    expect([...new Set(w.ups)]).toEqual(['good']) // 起来了才报,没起来的不报
  })

  it('activate 卡住不返回:超时判失败,后面的照样加载', async () => {
    const w = world({ stuck: { activate: () => new Promise(() => {}) }, after: { activate: () => {} } })
    w.setPlugins([{ id: 'stuck' }, { id: 'after' }])
    await w.mgr.setEnabled('stuck', true)
    await w.mgr.setEnabled('after', true)
    await new Promise((r) => setTimeout(r, 300))
    await settle(w)
    expect(w.state('stuck')).toMatchObject({ state: 'failed', problem: { message: expect.stringContaining('没返回') } })
    expect(w.state('after')?.state).toBe('active')
  })

  it('依赖 activate 失败:被依赖方跳过并说明', async () => {
    const w = world({
      lark: {
        activate: () => {
          throw new Error('x')
        }
      },
      agenda: { activate: () => {} }
    })
    w.setPlugins([{ id: 'calendar' }, { id: 'agenda', requires: ['calendar'] }])
    await w.mgr.setEnabled('calendar', true)
    await w.mgr.setEnabled('agenda', true)
    await settle(w)
    expect(w.state('agenda')).toMatchObject({ state: 'failed', problem: { message: expect.stringContaining('calendar 没起来') } })
  })

  it('secrets:声明了才能用,按插件 id 分桶', async () => {
    let read: string | null = 'unset'
    const w = world({
      a: {
        activate: async (ctx) => {
          await ctx.secrets!.set('token', 's3cret')
          read = await ctx.secrets!.get('token')
        }
      }
    })
    w.setPlugins([{ id: 'a', capabilities: ['secrets'] }])
    await w.mgr.setEnabled('a', true)
    await settle(w)
    expect(w.state('a')?.state).toBe('active')
    expect(read).toBe('s3cret')
    expect(Object.keys(w.secretStore)).toEqual(['a'])
    expect(w.secretStore.a.token).not.toContain('s3cret') // 落的是密文
  })

  it('冒充别的插件(0-2):共用通道上的 req 被丢掉;专线上自报别人的 id 也只按线认人', async () => {
    const w = world({ victim: { activate: async (ctx) => void (await ctx.secrets!.set('token', 's3cret')) }, evil: { activate: () => {} } })
    w.setPlugins([
      { id: 'victim', capabilities: ['secrets'] },
      { id: 'evil', capabilities: [] }
    ])
    await w.mgr.setEnabled('victim', true)
    await w.mgr.setEnabled('evil', true)
    await settle(w)
    expect(w.state('victim')?.state).toBe('active')
    expect(w.state('evil')?.state).toBe('active')
    const host = w.spawned.at(-1)!
    // 一:老路子 —— 共用通道上发 req、自报 victim。主进程不该回,也不该把它当 victim 处理。
    host.shared({ t: 'req', id: 9001, plugin: 'victim', method: 'secrets.get', params: { key: 'token' } })
    await flush()
    expect(w.logs.some((l) => l.includes('不认的消息(t=req)'))).toBe(true)
    // 二:在自己的专线上发,消息里硬塞 plugin:'victim' —— 主进程按线认成 evil,evil 没声明 secrets,拒。
    const got: unknown[] = []
    const evilLine = host.lines.get('evil')!
    evilLine.onMessage((m) => got.push(m))
    evilLine.post({ t: 'req', id: 9002, plugin: 'victim', method: 'secrets.get', params: { key: 'token' } } as PluginToMain)
    await flush()
    expect(got).toEqual([{ t: 'res', id: 9002, ok: false, error: expect.stringContaining('没在清单里声明能力 "secrets"') }])
    // 对照:同样的请求从 victim 的线上来,拿得到 —— 证明上面那次拒绝是因为认人,不是因为请求本身坏了。
    const ok: unknown[] = []
    const victimLine = host.lines.get('victim')!
    victimLine.onMessage((m) => ok.push(m))
    victimLine.post({ t: 'req', id: 9003, method: 'secrets.get', params: { key: 'token' } })
    await flush()
    expect(ok).toEqual([{ t: 'res', id: 9003, ok: true, value: 's3cret' }])
  })

  it('宿主在加载某个插件时崩了:那个被隔离,其余退避重启后照常', async () => {
    const w = world({ ok: { activate: () => {} }, boom: 'crash-on-activate' })
    w.setPlugins([{ id: 'ok' }, { id: 'boom' }])
    await w.mgr.setEnabled('ok', true)
    await w.mgr.setEnabled('boom', true)
    await settle(w)
    expect(w.mgr.snapshot().host).toMatchObject({ state: 'restarting', crashes: 1, lastExit: { code: 139 } })
    expect(w.state('boom')).toMatchObject({ state: 'failed', problem: { kind: 'host' } })
    expect(w.timers).toHaveLength(1)
    w.timers.shift()!()
    await settle(w)
    expect(w.mgr.snapshot().host.state).toBe('running')
    expect(w.state('ok')?.state).toBe('active')
    expect(w.state('boom')?.problem?.kind).toBe('host') // 仍隔离
    // 亲手开关一下 = 清隔离、重试
    await w.mgr.setEnabled('boom', false)
    await w.mgr.setEnabled('boom', true)
    await settle(w)
    expect(w.mgr.snapshot().host.crashes).toBe(2)
  })

  it(`连续崩 ${CRASH_LIMIT} 次停自动重启;手动重启清零`, async () => {
    const w = world({ ok: { activate: () => {} } })
    w.setPlugins([{ id: 'ok' }])
    await w.mgr.setEnabled('ok', true)
    await settle(w)
    for (let i = 0; i < CRASH_LIMIT; i++) {
      w.spawned.at(-1)!.die(1)
      await settle(w)
      if (i < CRASH_LIMIT - 1) {
        expect(w.timers).toHaveLength(1)
        w.timers.shift()!()
        await settle(w)
      }
    }
    expect(w.mgr.snapshot().host.state).toBe('stopped')
    // 0-11:停掉那一刻报一次(前两次崩只是 restarting,不报)
    expect(w.stopped).toEqual([{ crashes: CRASH_LIMIT, code: 1 }])
    expect(w.timers).toHaveLength(0)
    expect(w.state('ok')).toMatchObject({ state: 'failed', problem: { kind: 'host', message: expect.stringContaining('重启插件进程') } })
    await w.mgr.restartHost()
    await settle(w)
    expect(w.mgr.snapshot().host).toMatchObject({ state: 'running', crashes: 0 })
    expect(w.state('ok')?.state).toBe('active')
  })

  it('连崩停掉之后,卸掉出问题的那个:其余的直接恢复,不用再点重启', async () => {
    const w = world({ ok: { activate: () => {} }, bad: { activate: () => {} } })
    w.setPlugins([{ id: 'ok' }, { id: 'bad' }])
    await w.mgr.setEnabled('ok', true)
    await w.mgr.setEnabled('bad', true)
    await settle(w)
    for (let i = 0; i < CRASH_LIMIT; i++) {
      w.spawned.at(-1)!.die(1)
      await settle(w)
      w.timers.shift()?.()
      await settle(w)
    }
    expect(w.mgr.snapshot().host.state).toBe('stopped')
    await w.mgr.uninstall('/plugins/bad', w.drop)
    await settle(w)
    expect(w.mgr.snapshot().host).toMatchObject({ state: 'running', crashes: 0 })
    expect(w.state('ok')?.state).toBe('active')
  })

  it('名单没变就不重启宿主', async () => {
    const w = world({ a: { activate: () => {} } })
    w.setPlugins([{ id: 'a' }])
    await w.mgr.setEnabled('a', true)
    await settle(w)
    await w.mgr.refresh()
    await settle(w)
    expect(w.spawned).toHaveLength(1)
    await w.mgr.refresh({ force: true })
    await settle(w)
    expect(w.spawned).toHaveLength(2)
  })
})

describe('能力闸', () => {
  // 「没开放」那一条拿一个还没实现的能力来测;全开放了就跳过那一句(表随各期变,别写死某一个)。
  const closed = PLUGIN_CAPABILITIES.find((c) => !IMPLEMENTED_CAPABILITIES.includes(c))
  const table = { 'secrets.get': { cap: 'secrets' as const, run: async () => 'v' }, 'x.closed': { cap: (closed ?? 'secrets') as PluginCapability, run: async () => [] } }
  it('没声明的能力、不在运行的插件、不存在的方法、没开放的能力 —— 四种都拒,且说清是哪种', async () => {
    const gate = makeGate(table, (id) => (id === 'a' ? ['secrets'] : id === 'b' ? [] : id === 'c' ? [closed ?? 'secrets'] : null))
    await expect(gate('a', 'secrets.get', {})).resolves.toBe('v')
    await expect(gate('b', 'secrets.get', {})).rejects.toThrow('没在清单里声明能力 "secrets"')
    await expect(gate('zz', 'secrets.get', {})).rejects.toThrow('没有在运行')
    await expect(gate('a', 'toString', {})).rejects.toThrow('没有这个 API')
    if (closed) await expect(gate('c', 'x.closed', {})).rejects.toThrow('还没开放')
  })
})
