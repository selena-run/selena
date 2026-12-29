import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MARKET_INDEX_MAX_BYTES, type MarketSettings } from '../../shared/plugin-market'
import { createMarket, type MarketDeps } from './market'

const SRC = 'https://plugins.example.com/index.json'
const SRC2 = 'https://team.example.com/plugins/index.json'
const PKG = Buffer.from('pretend this is a tgz')
const PKG2 = Buffer.from('the team build')
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

const index = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 1,
  name: '测试源',
  plugins: [
    {
      id: 'hello',
      name: 'Hello',
      versions: [{ version: '1.0.0', engines: { selena: '^0.1.0' }, url: 'pkgs/hello.tgz', sha256: sha(PKG), capabilities: ['tools'], egress: [] }]
    },
    {
      id: 'future',
      name: 'Future',
      versions: [{ version: '9.0.0', engines: { selena: '^9.0.0' }, url: 'pkgs/future.tgz', sha256: sha(PKG) }]
    }
  ],
  ...over
})

/** 第二个源:也发了 hello(版本更高),外加一个自己独有的。 */
const index2 = (): Record<string, unknown> => ({
  schema: 1,
  name: '团队源',
  plugins: [
    { id: 'hello', name: 'Hello(团队版)', versions: [{ version: '5.0.0', engines: { selena: '^0.1.0' }, url: 'hello.tgz', sha256: sha(PKG2) }] },
    { id: 'oncall', name: '值班', versions: [{ version: '0.1.0', engines: { selena: '^0.1.0' }, url: 'oncall.tgz', sha256: sha(PKG2) }] }
  ]
})

type Route = { status?: number; body: Buffer | string; url?: string; headers?: Record<string, string> }

/** 假 fetch:按地址回包,记下每一次请求。 */
function fakeFetch(routes: Record<string, Route | (() => Route)>): { f: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const f = (async (input: string | URL | Request) => {
    const u = String(input)
    calls.push(u)
    const r0 = routes[u]
    if (!r0) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const r = typeof r0 === 'function' ? r0() : r0
    const res = new Response(typeof r.body === 'string' ? r.body : new Uint8Array(r.body), { status: r.status ?? 200, headers: r.headers })
    Object.defineProperty(res, 'url', { value: r.url ?? u })
    return res
  }) as typeof fetch
  return { f, calls }
}

/** 一个门:对 `gated` 那个地址的请求要等 `release()` 才回。 */
function gatedFetch(routes: Record<string, Route>, gated: string): { f: typeof fetch; calls: string[]; release: () => void } {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const { f: inner } = fakeFetch(routes)
  const calls: string[] = []
  const f = (async (u: string) => {
    calls.push(String(u))
    if (String(u) === gated) await gate
    return inner(u)
  }) as typeof fetch
  return { f, calls, release }
}

const on = (...urls: string[]): MarketSettings => ({ sources: urls.map((url) => ({ url, enabled: true })), origin: {} })

function setup(routes: Record<string, Route | (() => Route)>, over: Partial<MarketDeps> = {}, initial: unknown = on(SRC)) {
  let saved: unknown = initial
  const writes: { path: string; data: Buffer }[] = []
  let t = 1_000_000
  const { f, calls } = fakeFetch(routes)
  const m = createMarket({
    apiVersion: '0.1.0',
    platform: 'darwin',
    load: () => saved,
    save: (s) => {
      saved = s
    },
    downloadDir: () => '/dl',
    writeFile: (path, data) => writes.push({ path, data }),
    fetchImpl: f,
    now: () => t,
    defaultUrls: [],
    ...over
  })
  return { m, calls, writes, tick: (ms: number) => (t += ms), saved: () => saved as MarketSettings }
}

const ok = (o: unknown): Route => ({ body: JSON.stringify(o) })

describe('market.view', () => {
  it('给人看的几样(用途 / 能做什么 / 用之前)透传给界面', async () => {
    const about = { category: 'work', features: ['一'], setup: ['二'] }
    const base = index() as { plugins: Record<string, unknown>[] }
    const s = setup({ [SRC]: ok({ ...base, plugins: [{ ...base.plugins[0], ...about }, base.plugins[1]] }) })
    const [h, fu] = (await s.m.view(false)).entries
    expect(h).toMatchObject(about)
    expect(Object.keys(fu!)).not.toContain('features')
  })

  it('没配源:一个请求都不发', async () => {
    const s = setup({}, {}, null)
    expect(await s.m.view(true)).toEqual({ sources: [], entries: [], origin: {} })
    expect(s.calls).toEqual([])
  })

  it('取到索引:可装的给 pick,不兼容的给原因;源上挂名字 / 条数 / 时刻', async () => {
    const s = setup({ [SRC]: ok(index()) })
    const v = await s.m.view(false)
    expect(v.sources).toEqual([{ url: SRC, enabled: true, builtin: false, name: '测试源', fetchedAt: 1_000_000, count: 2, skipped: [] }])
    const [h, fu] = v.entries
    expect(h!.pick?.version).toBe('1.0.0')
    expect(h!.pick?.url).toBe('https://plugins.example.com/pkgs/hello.tgz')
    expect(h!.source).toBe(SRC)
    expect(h!.alsoIn).toEqual([])
    expect(fu!.pick).toBeNull()
    expect(fu!.incompatible).toMatch(/需要更新 Selena.*9\.0\.0/)
    expect(fu!.latest.version).toBe('9.0.0')
    expect(h).not.toHaveProperty('latestProblem')
  })

  it('有能装的、但更新的那版这台用不了:给 pick,也带上原因;那版里认不出的能力不让它消失', async () => {
    const base = index() as { plugins: { versions: Record<string, unknown>[] }[] }
    base.plugins[0]!.versions.push({ ...base.plugins[0]!.versions[0]!, version: '2.0.0', engines: { selena: '^0.1.1' }, capabilities: ['tools', 'brand.new'] })
    const s = setup({ [SRC]: ok(base) })
    const [h] = (await s.m.view(false)).entries
    expect([h!.pick?.version, h!.latest.version, h!.latest.unread]).toEqual(['1.0.0', '2.0.0', ['能力 brand.new']])
    expect(h!.latestProblem).toMatch(/需要更新 Selena.*0\.1\.1/)
    expect(h).not.toHaveProperty('incompatible')
  })

  it('10 分钟内再开不重取;刷新 / 过期才重取', async () => {
    const s = setup({ [SRC]: ok(index()) })
    await s.m.view(false)
    await s.m.view(false)
    expect(s.calls).toHaveLength(1)
    await s.m.view(true)
    expect(s.calls).toHaveLength(2)
    s.tick(10 * 60_000 + 1)
    await s.m.view(false)
    expect(s.calls).toHaveLength(3)
  })

  it('同时来两次只发一趟', async () => {
    const s = setup({ [SRC]: ok(index()) })
    const [a, b] = await Promise.all([s.m.view(true), s.m.view(true)])
    expect(s.calls).toHaveLength(1)
    expect(a.entries).toHaveLength(2)
    expect(b.entries).toHaveLength(2)
  })

  it('取失败:报错但旧列表照给', async () => {
    let fail = false
    const s = setup({ [SRC]: () => (fail ? { status: 503, body: 'down' } : ok(index())) })
    await s.m.view(true)
    fail = true
    const v = await s.m.view(true)
    expect(v.sources[0]!.error).toContain('503')
    expect(v.sources[0]!.fetchedAt).toBe(1_000_000)
    expect(v.entries).toHaveLength(2)
  })

  it.each([
    ['HTTP 404', { status: 404, body: '' }, '404'],
    ['不是 JSON', { body: '<html>' }, 'JSON'],
    ['schema 太新', ok(index({ schema: 99 })), '升级'],
    ['重定向到 http', { body: JSON.stringify(index()), url: 'http://evil.example.com/i.json' }, '重定向']
  ] as [string, Route, string][])('%s → 源上 error,无列表', async (_n, route, want) => {
    const s = setup({ [SRC]: route })
    const v = await s.m.view(true)
    expect(v.sources[0]!.error).toContain(want)
    expect(v.sources[0]!.fetchedAt).toBeNull()
    expect(v.entries).toEqual([])
  })

  it('断网:说人话', async () => {
    const s = setup({})
    const v = await s.m.view(true)
    expect(v.sources[0]!.error).toBeTruthy()
    expect(v.entries).toEqual([])
  })

  it('content-length 超上限:不读包体', async () => {
    const s = setup({ [SRC]: { body: '{}', headers: { 'content-length': String(MARKET_INDEX_MAX_BYTES + 1) } } })
    expect((await s.m.view(true)).sources[0]!.error).toContain('上限')
  })

  it('不报长度但实际超上限:边收边数掐断', async () => {
    const big = Buffer.alloc(MARKET_INDEX_MAX_BYTES + 10, 0x20)
    const s = setup({ [SRC]: { body: big } })
    expect((await s.m.view(true)).sources[0]!.error).toContain('上限')
  })

  it('盘上存着 http 的源:丢掉,不发请求', async () => {
    const s = setup({}, {}, on('http://plugins.example.com/i.json'))
    expect(await s.m.view(true)).toEqual({ sources: [], entries: [], origin: {} })
    expect(s.calls).toEqual([])
  })

  it('v1 的 { url } 读成一个启用的源', async () => {
    const s = setup({ [SRC]: ok(index()) }, {}, { url: SRC })
    expect(s.m.settings()).toEqual(on(SRC))
    expect((await s.m.view(false)).entries).toHaveLength(2)
  })
})

describe('多个源', () => {
  it('两个源都取;同 id 排前面的源说了算,另一个记在 alsoIn', async () => {
    const s = setup({ [SRC]: ok(index()), [SRC2]: ok(index2()) }, {}, on(SRC, SRC2))
    const v = await s.m.view(false)
    expect([...s.calls].sort()).toEqual([SRC, SRC2].sort())
    expect(v.sources.map((x) => [x.name, x.count])).toEqual([
      ['测试源', 2],
      ['团队源', 2]
    ])
    const hello = v.entries.find((e) => e.id === 'hello')!
    expect(hello.source).toBe(SRC)
    expect(hello.pick?.version).toBe('1.0.0') // 不按「谁的版本号高」
    expect(hello.alsoIn).toEqual([SRC2])
    expect(v.entries.find((e) => e.id === 'oncall')?.source).toBe(SRC2)
    expect(v.entries).toHaveLength(3)
  })

  it('调顺序:同 id 换成新的第一名,不重取', async () => {
    const s = setup({ [SRC]: ok(index()), [SRC2]: ok(index2()) }, {}, on(SRC, SRC2))
    await s.m.view(false)
    expect(s.m.setSources(on(SRC2, SRC).sources)).toEqual({ ok: true })
    const v = await s.m.view(false)
    expect(v.entries.find((e) => e.id === 'hello')?.source).toBe(SRC2)
    expect(s.calls).toHaveLength(2)
  })

  it('装它的源记着:哪怕排在后面,升级也只从它来', async () => {
    const s = setup({ [SRC]: ok(index()), [SRC2]: ok(index2()) }, {}, on(SRC, SRC2))
    s.m.noteOrigin('hello', SRC2)
    const v = await s.m.view(false)
    const hello = v.entries.find((e) => e.id === 'hello')!
    expect(hello.source).toBe(SRC2)
    expect(hello.alsoIn).toEqual([SRC])
    expect(hello.movedFrom).toBeUndefined()
  })

  it('装它的源被停用:按顺序用别的源,并点名 movedFrom', async () => {
    const s = setup({ [SRC]: ok(index()), [SRC2]: ok(index2()) }, {}, on(SRC, SRC2))
    s.m.noteOrigin('hello', SRC2)
    s.m.setSources([
      { url: SRC, enabled: true },
      { url: SRC2, enabled: false }
    ])
    const v = await s.m.view(false)
    expect(s.calls).toEqual([SRC]) // 停用的源不联网
    const hello = v.entries.find((e) => e.id === 'hello')!
    expect(hello.source).toBe(SRC)
    expect(hello.movedFrom).toBe(SRC2)
    expect(v.entries.some((e) => e.id === 'oncall')).toBe(false)
    expect(v.sources[1]).toMatchObject({ url: SRC2, enabled: false })
  })

  it('一个源挂了不连累别的源', async () => {
    const s = setup({ [SRC2]: ok(index2()) }, {}, on(SRC, SRC2))
    const v = await s.m.view(true)
    expect(v.sources[0]!.error).toBeTruthy()
    expect(v.sources[1]!.error).toBeUndefined()
    expect(v.entries.map((e) => [e.id, e.source])).toEqual([
      ['hello', SRC2],
      ['oncall', SRC2]
    ])
  })

  it('新加的源:下次打开只取它,老的还新鲜就不重取', async () => {
    const s = setup({ [SRC]: ok(index()), [SRC2]: ok(index2()) })
    await s.m.view(false)
    s.m.setSources(on(SRC, SRC2).sources)
    await s.m.view(false)
    expect(s.calls).toEqual([SRC, SRC2])
  })

  it('删掉的源:它的插件不再列', async () => {
    const s = setup({ [SRC]: ok(index()), [SRC2]: ok(index2()) }, {}, on(SRC, SRC2))
    await s.m.view(false)
    s.m.setSources(on(SRC).sources)
    const v = await s.m.view(false)
    expect(v.entries.some((e) => e.id === 'oncall')).toBe(false)
    expect(v.sources).toHaveLength(1)
  })

  it('noteOrigin:记 / 忘;没变就不写盘', () => {
    let saved: unknown = on(SRC)
    let writes = 0
    const m = createMarket({
      apiVersion: '0.1.0',
      platform: 'darwin',
      load: () => saved,
      save: (s) => {
        writes++
        saved = s
      },
      downloadDir: () => '/dl',
      writeFile: () => {},
      defaultUrls: []
    })
    m.noteOrigin('hello', null)
    expect(writes).toBe(0)
    m.noteOrigin('hello', SRC)
    m.noteOrigin('hello', SRC)
    expect(writes).toBe(1)
    expect((saved as MarketSettings).origin).toEqual({ hello: SRC })
    m.noteOrigin('hello', null)
    expect((saved as MarketSettings).origin).toEqual({})
  })
})

describe('market.setSources', () => {
  it.each([
    ['http 非本机', [{ url: 'http://plugins.example.com/i.json', enabled: true }], 'https'],
    ['带凭据', [{ url: 'https://u:p@plugins.example.com/i.json', enabled: true }], 'https'],
    [
      '重复',
      [
        { url: SRC, enabled: true },
        { url: SRC, enabled: false }
      ],
      '已经在'
    ],
    ['空地址', [{ url: '  ', enabled: true }], '空'],
    ['不是数组', { url: SRC }, '参数'],
    ['少字段', [{ url: SRC }], '参数'],
    ['太多', Array.from({ length: 21 }, (_, i) => ({ url: `https://s${i}.example.com/i.json`, enabled: true })), '最多']
  ] as [string, unknown, string][])('%s:拒,不落盘', (_n, list, want) => {
    const s = setup({})
    const r = s.m.setSources(list)
    expect(!r.ok && r.message).toContain(want)
    expect(s.saved()).toEqual(on(SRC))
  })

  it('地址前后的空白去掉;origin 保留', () => {
    const s = setup({})
    s.m.noteOrigin('hello', SRC)
    expect(s.m.setSources([{ url: '  ' + SRC2 + ' ', enabled: false }])).toEqual({ ok: true })
    expect(s.saved()).toEqual({ sources: [{ url: SRC2, enabled: false }], origin: { hello: SRC } })
  })

  it('默认源:总在列表里、标 builtin、删不掉但能停用', async () => {
    const DEF = 'https://default.example.com/index.json'
    const s = setup({ [DEF]: ok(index()) }, { defaultUrls: [DEF] }, null)
    expect(s.m.settings().sources).toEqual([{ url: DEF, enabled: true }])
    expect((await s.m.view(false)).sources[0]!.builtin).toBe(true)
    expect(s.m.setSources([{ url: SRC, enabled: true }]).ok).toBe(false)
    expect(s.m.setSources([{ url: DEF, enabled: false }])).toEqual({ ok: true })
    expect((await s.m.view(true)).entries).toEqual([])
  })

  it('旧地址那趟还没回来就把它换掉了:新地址照样自己取一趟', async () => {
    const g = gatedFetch({ [SRC]: ok(index()), [SRC2]: ok(index2()) }, SRC)
    const s = setup({}, { fetchImpl: g.f })
    const first = s.m.view(true)
    s.m.setSources(on(SRC2).sources)
    const v = await s.m.view(true)
    g.release()
    await first
    expect(g.calls).toEqual([SRC, SRC2])
    expect(v.sources.map((x) => x.name)).toEqual(['团队源'])
  })
})

describe('market.download', () => {
  const PKG_URL = 'https://plugins.example.com/pkgs/hello.tgz'
  const PKG2_URL = 'https://team.example.com/plugins/hello.tgz'

  it('sha256 对上:落盘,回文件、版本和源', async () => {
    const s = setup({ [SRC]: ok(index()), [PKG_URL]: { body: PKG } })
    await s.m.view(false)
    const r = await s.m.download('hello')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.version.version).toBe('1.0.0')
      expect(r.source).toBe(SRC)
      expect(r.movedFrom).toBeUndefined()
      expect(r.file).toMatch(/^\/dl\/market-[0-9a-f]{12}\.tgz$/)
    }
    expect(s.writes).toHaveLength(1)
    expect(s.writes[0]!.data.equals(PKG)).toBe(true)
  })

  it('sha256 对不上:硬失败,一个字节都不落盘', async () => {
    const s = setup({ [SRC]: ok(index()), [PKG_URL]: { body: Buffer.from('tampered') } })
    await s.m.view(false)
    const r = await s.m.download('hello')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.message).toContain('sha256')
      expect(r.detail).toContain(sha(PKG))
      expect(r.detail).toContain(sha(Buffer.from('tampered')))
    }
    expect(s.writes).toEqual([])
  })

  it('下的是合并后赢的那一条(装它的源)', async () => {
    const s = setup({ [SRC]: ok(index()), [SRC2]: ok(index2()), [PKG2_URL]: { body: PKG2 } }, {}, on(SRC, SRC2))
    s.m.noteOrigin('hello', SRC2)
    await s.m.view(false)
    const r = await s.m.download('hello')
    expect(r.ok && [r.source, r.version.version]).toEqual([SRC2, '5.0.0'])
    expect(s.calls).toContain(PKG2_URL)
    expect(s.calls).not.toContain(PKG_URL)
  })

  it('装它的源用不了:从别的源下,带 movedFrom', async () => {
    const s = setup({ [SRC]: ok(index()), [PKG_URL]: { body: PKG } }, {}, on(SRC, SRC2))
    s.m.noteOrigin('hello', SRC2)
    await s.m.view(false) // SRC2 取不到
    const r = await s.m.download('hello')
    expect(r.ok && [r.source, r.movedFrom]).toEqual([SRC, SRC2])
  })

  it('没取过索引:不下(只认缓存里的地址)', async () => {
    const s = setup({ [SRC]: ok(index()), [PKG_URL]: { body: PKG } })
    const r = await s.m.download('hello')
    expect(r.ok).toBe(false)
    expect(s.calls).toEqual([])
  })

  it('列表里没有的 id:不发请求', async () => {
    const s = setup({ [SRC]: ok(index()) })
    await s.m.view(false)
    const r = await s.m.download('https://evil.example.com/x.tgz')
    expect(r.ok).toBe(false)
    expect(s.calls).toEqual([SRC])
  })

  it('不兼容的插件:不发请求', async () => {
    const s = setup({ [SRC]: ok(index()) })
    await s.m.view(false)
    const r = await s.m.download('future')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('装不了')
    expect(s.calls).toEqual([SRC])
  })

  it('停用 / 删掉的源缓存里的插件下不了', async () => {
    const s = setup({ [SRC]: ok(index()), [PKG_URL]: { body: PKG } })
    await s.m.view(false)
    s.m.setSources([{ url: SRC, enabled: false }])
    expect((await s.m.download('hello')).ok).toBe(false)
    s.m.setSources([{ url: SRC2, enabled: true }])
    expect((await s.m.download('hello')).ok).toBe(false)
    expect(s.writes).toEqual([])
  })

  it('删源时它那趟还在路上、删完才回来:回来的列表也不能拿来下,再加回来也要重取', async () => {
    const g = gatedFetch({ [SRC]: ok(index()), [PKG_URL]: { body: PKG } }, SRC)
    const s = setup({}, { fetchImpl: g.f })
    const first = s.m.view(true)
    s.m.setSources(on(SRC2).sources)
    g.release()
    await first // 旧那趟回来了
    expect((await s.m.download('hello')).ok).toBe(false)
    s.m.setSources(on(SRC).sources)
    await s.m.view(false)
    expect(g.calls.filter((u) => u === SRC)).toHaveLength(2)
    expect(s.writes).toEqual([])
  })

  it('暂存区写不进去:回错误,不当成功', async () => {
    const s = setup(
      { [SRC]: ok(index()), [PKG_URL]: { body: PKG } },
      {
        writeFile: () => {
          throw new Error('ENOSPC')
        }
      }
    )
    await s.m.view(false)
    const r = await s.m.download('hello')
    expect(!r.ok && r.message).toContain('ENOSPC')
  })

  it('包下载 HTTP 失败:不落盘', async () => {
    const s = setup({ [SRC]: ok(index()), [PKG_URL]: { status: 404, body: '' } })
    await s.m.view(false)
    const r = await s.m.download('hello')
    expect(!r.ok && r.message).toContain('404')
    expect(s.writes).toEqual([])
  })
})
