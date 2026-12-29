import { describe, expect, it } from 'vitest'
import {
  isAllowedMarketUrl,
  manifestMismatch,
  MARKET_MAX_SOURCES,
  MARKET_SCHEMA,
  normalizeMarketSettings,
  parseMarketIndex,
  pickMarketVersion,
  validateMarketSources,
  type MarketPlugin
} from './plugin-market'

const SHA = 'a'.repeat(64)
const BASE = 'https://plugins.example.com/v1/index.json'

const ver = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: '1.0.0',
  engines: { selena: '^0.1.0' },
  url: 'pkgs/hello-1.0.0.tgz',
  sha256: SHA,
  capabilities: ['tools'],
  egress: [],
  ...over
})
const plug = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ id: 'hello', name: 'Hello', versions: [ver()], ...over })
const idx = (plugins: unknown[], over: Record<string, unknown> = {}): Record<string, unknown> => ({ schema: 1, plugins, ...over })

function ok(raw: unknown): Extract<ReturnType<typeof parseMarketIndex>, { ok: true }> {
  const r = parseMarketIndex(raw, BASE)
  if (!r.ok) throw new Error('期望解析成功:' + r.message)
  return r
}

describe('isAllowedMarketUrl', () => {
  it.each([
    ['https://a.example.com/index.json', true],
    ['http://127.0.0.1:8123/index.json', true],
    ['http://localhost/index.json', true],
    ['http://[::1]:9/index.json', true],
    ['http://a.example.com/index.json', false],
    ['http://localhost.evil.com/index.json', false],
    ['http://127.0.0.2/index.json', false],
    ['https://user:pw@a.example.com/index.json', false],
    ['https://tok@a.example.com/index.json', false],
    ['file:///etc/passwd', false],
    ['ftp://a.example.com/x', false],
    ['不是地址', false],
    ['', false]
  ])('%s → %s', (u, want) => expect(isAllowedMarketUrl(u)).toBe(want))
})

describe('parseMarketIndex:整份不认的几种', () => {
  it.each([
    ['null', null],
    ['数组', []],
    ['字符串', 'x'],
    ['缺 schema', { plugins: [] }],
    ['schema 是字符串', { schema: '1', plugins: [] }],
    ['schema 是 0', { schema: 0, plugins: [] }],
    ['缺 plugins', { schema: 1 }],
    ['plugins 不是数组', { schema: 1, plugins: {} }]
  ])('%s', (_n, raw) => expect(parseMarketIndex(raw, BASE).ok).toBe(false))

  it('schema 比这个 Selena 新 → 整份不认,话里叫他升级', () => {
    const r = parseMarketIndex(idx([plug()], { schema: MARKET_SCHEMA + 1 }), BASE)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('升级 Selena')
  })

  it('schema 等于当前版本 → 认', () => {
    expect(parseMarketIndex(idx([plug()], { schema: MARKET_SCHEMA }), BASE).ok).toBe(true)
  })
})

describe('parseMarketIndex:正常解析', () => {
  it('相对包地址按索引地址补全;sha256 统一成小写;能力去重', () => {
    const r = ok(idx([plug({ versions: [ver({ sha256: 'AB'.repeat(32), capabilities: ['tools', 'tools', 'notify'] })] })], { name: '测试源' }))
    expect(r.skipped).toEqual([])
    expect(r.index.name).toBe('测试源')
    const v = r.index.plugins[0]!.versions[0]!
    expect(v.url).toBe('https://plugins.example.com/v1/pkgs/hello-1.0.0.tgz')
    expect(v.sha256).toBe('ab'.repeat(32))
    expect(v.capabilities).toEqual(['tools', 'notify'])
  })

  it('绝对包地址原样(可以在别的域名上)', () => {
    const r = ok(idx([plug({ versions: [ver({ url: 'https://cdn.example.net/h.tgz' })] })]))
    expect(r.index.plugins[0]!.versions[0]!.url).toBe('https://cdn.example.net/h.tgz')
  })

  it('版本按新到旧排,同版本只认第一条', () => {
    const r = ok(
      idx([
        plug({
          versions: [ver({ version: '1.2.0' }), ver({ version: '1.10.0' }), ver({ version: '1.2.0', sha256: 'b'.repeat(64) }), ver({ version: '0.9.0' })]
        })
      ])
    )
    const vs = r.index.plugins[0]!.versions
    expect(vs.map((v) => v.version)).toEqual(['1.10.0', '1.2.0', '0.9.0'])
    expect(vs[1]!.sha256).toBe(SHA)
  })

  it('用途 / 能做什么 / 用之前 / 出口的 who、via:可选;写错的当没写,插件照收', () => {
    const eg = { host: 'a.com', when: '点同步', why: '拉数据' }
    const r = ok(
      idx([
        plug({ id: 'p-a', category: 'work', features: ['一'], setup: ['二'], versions: [ver({ egress: [{ ...eg, who: '甲', via: '乙' }] })] }),
        plug({ id: 'p-b', category: 3, features: '一', setup: [1], versions: [ver({ egress: [{ ...eg, who: 1 }] })] })
      ])
    )
    expect(r.skipped).toEqual([])
    const [a, b] = r.index.plugins
    expect(a).toMatchObject({ category: 'work', features: ['一'], setup: ['二'] })
    expect(a!.versions[0]!.egress).toEqual([{ ...eg, who: '甲', via: '乙' }])
    expect(['category', 'features', 'setup'].filter((k) => k in b!)).toEqual([])
    expect(b!.versions[0]!.egress).toEqual([eg])
  })

  it('egress 不认识的字段不带', () => {
    const r = ok(idx([plug({ versions: [ver({ egress: [{ host: 'api.example.com', when: '点同步', why: '拉数据', extra: 1 }] })] })]))
    expect(r.index.plugins[0]!.versions[0]!.egress).toEqual([{ host: 'api.example.com', when: '点同步', why: '拉数据' }])
  })

  it('主页只认 https(市场页会做成可点的链接)', () => {
    const r = ok(
      idx([
        plug({ id: 'p-a', homepage: 'https://a.example.com' }),
        plug({ id: 'p-b', homepage: 'javascript:alert(1)' }),
        plug({ id: 'p-c', homepage: 'http://c.example.com' })
      ])
    )
    expect(r.index.plugins.map((p) => p.homepage)).toEqual(['https://a.example.com', undefined, undefined])
  })
})

describe('parseMarketIndex:宽进 —— 坏的那一条跳过,别的照常', () => {
  // 每一条都和一个好插件放在一起:断言「好的还在 + 坏的进了 skipped」,不然「全都被丢」也能绿。
  const cases: [string, Record<string, unknown>][] = [
    ['id 不合规', plug({ id: 'Bad Id' })],
    ['缺 name', plug({ name: undefined })],
    ['没有版本', plug({ versions: [] })],
    ['版本号不对', plug({ versions: [ver({ version: 'v1' })] })],
    ['缺 engines.selena', plug({ versions: [ver({ engines: {} })] })],
    ['sha256 太短', plug({ versions: [ver({ sha256: 'abc' })] })],
    ['sha256 非十六进制', plug({ versions: [ver({ sha256: 'z'.repeat(64) })] })],
    ['缺 url', plug({ versions: [ver({ url: undefined })] })],
    ['包地址是 http', plug({ versions: [ver({ url: 'http://evil.example.com/x.tgz' })] })],
    ['包地址带凭据', plug({ versions: [ver({ url: 'https://u:p@cdn.example.com/x.tgz' })] })],
    ['认不出的平台', plug({ versions: [ver({ platforms: ['beos'] })] })],
    ['requires 不是 id', plug({ versions: [ver({ requires: ['Not An Id'] })] })],
    ['认不出的能力', plug({ versions: [ver({ capabilities: ['root'] })] })],
    ['egress 缺 why', plug({ versions: [ver({ egress: [{ host: 'a.com', when: 'x' }] })] })]
  ]
  it.each(cases)('%s', (_n, bad) => {
    const r = ok(idx([{ ...bad, id: typeof bad.id === 'string' && bad.id !== 'hello' ? bad.id : 'bad' }, plug({ id: 'good' })]))
    expect(r.index.plugins.map((p) => p.id)).toEqual(['good'])
    expect(r.skipped.length).toBeGreaterThan(0)
  })

  it('一个插件里坏一个版本:只丢那个版本', () => {
    const r = ok(idx([plug({ versions: [ver({ version: '2.0.0', sha256: 'nope' }), ver({ version: '1.0.0' })] })]))
    expect(r.index.plugins[0]!.versions.map((v) => v.version)).toEqual(['1.0.0'])
    expect(r.skipped).toEqual([expect.stringContaining('2.0.0')])
  })

  it('重复 id:只认第一条', () => {
    const r = ok(idx([plug({ name: '第一' }), plug({ name: '第二' })]))
    expect(r.index.plugins.map((p) => p.name)).toEqual(['第一'])
    expect(r.skipped).toEqual([expect.stringContaining('重复')])
  })

  it('非对象条目不炸', () => {
    const r = ok(idx([null, 3, 'x', plug()]))
    expect(r.index.plugins.map((p) => p.id)).toEqual(['hello'])
    expect(r.skipped).toHaveLength(3)
  })
})

describe('parseMarketIndex:要更新的 Selena 才能装的版本,认不出的内容剔掉、版本留着', () => {
  const strange = {
    platforms: ['darwin', 'beos'],
    requires: ['lark', 'Not An Id'],
    capabilities: ['tools', 'root', 7],
    egress: [{ host: 'a.com', when: 'w', why: 'y' }, { host: 'b.com', until: 'x' }],
    externalSchemes: [{ scheme: 'lark', why: 'x' }, { scheme: 'lark', why: 'y' }, { scheme: 'file', why: 'x' }]
  }
  const parse = (selena: string): ReturnType<typeof parseMarketIndex> =>
    parseMarketIndex(idx([plug({ versions: [ver({ version: '2.0.0', engines: { selena }, ...strange }), ver()] })]), BASE, '0.1.4')

  it('下限更高:留着,剩下的都是认得的,认不出的有名字', () => {
    const r = parse('^0.2.0')
    if (!r.ok) throw new Error(r.message)
    expect(r.skipped).toEqual([])
    const v = r.index.plugins[0]!.versions[0]!
    expect(v).toMatchObject({
      version: '2.0.0',
      platforms: ['darwin'],
      requires: ['lark'],
      capabilities: ['tools'],
      egress: [{ host: 'a.com', when: 'w', why: 'y' }],
      externalSchemes: [{ scheme: 'lark', why: 'x' }]
    })
    expect(v.unread).toEqual(['平台 beos', '依赖 Not An Id', '能力 root', '能力', '联网出口 b.com', '外部协议 file'])
    const k = pickMarketVersion(r.index.plugins[0]!, '0.1.4', 'darwin')
    expect(k.ok && [k.v.version, k.v.unread, k.latestProblem]).toEqual(['1.0.0', undefined, expect.stringContaining('0.2.0')])
  })

  it('下限够得到:是源写错了,照旧跳过这一版', () => {
    const r = parse('^0.1.4')
    if (!r.ok) throw new Error(r.message)
    expect(r.index.plugins[0]!.versions.map((v) => v.version)).toEqual(['1.0.0'])
    expect(r.skipped).toEqual([expect.stringContaining('2.0.0')])
  })

  it('整项换了形状也不丢版本;平台全认不出就不写平台(写成空 = 哪都不支持)', () => {
    const r = parseMarketIndex(
      idx([plug({ versions: [ver({ engines: { selena: '^0.2.0' }, platforms: ['beos'], capabilities: { a: 1 }, egress: 'x' })] })]),
      BASE,
      '0.1.4'
    )
    const v = r.ok ? r.index.plugins[0]!.versions[0]! : null
    expect(v).toMatchObject({ capabilities: [], egress: [], unread: ['平台 beos', '能力', '联网出口'] })
    expect(v && 'platforms' in v).toBe(false)
  })

  it.each([['sha256', { sha256: 'x' }], ['url', { url: 'http://evil.example.com/x.tgz' }]])('下载和核对要用的 %s 不放宽', (_n, bad) => {
    const r = parseMarketIndex(idx([plug({ versions: [ver({ version: '2.0.0', engines: { selena: '^0.2.0' }, ...bad }), ver()] })]), BASE, '0.1.4')
    expect(r.ok && r.index.plugins[0]!.versions.map((v) => v.version)).toEqual(['1.0.0'])
  })
})

describe('pickMarketVersion', () => {
  const p = (versions: Record<string, unknown>[]): MarketPlugin => ok(idx([plug({ versions })])).index.plugins[0]!

  it('挑满足 API 版本的里面最新的', () => {
    const r = pickMarketVersion(
      p([ver({ version: '2.0.0', engines: { selena: '^0.2.0' } }), ver({ version: '1.5.0' }), ver({ version: '1.0.0' })]),
      '0.1.0',
      'darwin'
    )
    expect(r.ok && r.v.version).toBe('1.5.0')
    expect(r.ok && r.latestProblem).toMatch(/需要更新 Selena/)
  })

  it('最新的就能装:不挂 latestProblem;Selena 比它写的下限新也算能装', () => {
    expect(pickMarketVersion(p([ver({ version: '1.5.0', engines: { selena: '0.1.0' } }), ver()]), '0.2.3', 'darwin')).toEqual({
      ok: true,
      v: expect.objectContaining({ version: '1.5.0' })
    })
  })

  it('平台对不上的跳过', () => {
    const r = pickMarketVersion(p([ver({ version: '1.5.0', platforms: ['linux'] }), ver({ version: '1.0.0' })]), '0.1.0', 'darwin')
    expect(r.ok && [r.v.version, r.latestProblem]).toEqual(['1.0.0', '只支持 linux'])
  })

  it('一个都不行:回最新那个 + 原因(API)', () => {
    const r = pickMarketVersion(p([ver({ version: '2.0.0', engines: { selena: '^0.2.0' } })]), '0.1.0', 'darwin')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.latest.version).toBe('2.0.0')
      expect(r.reason).toMatch(/需要更新 Selena.*0\.2\.0.*0\.1\.0/)
    }
  })

  it('一个都不行:原因(平台)', () => {
    const r = pickMarketVersion(p([ver({ platforms: ['win32'] })]), '0.1.0', 'darwin')
    expect(!r.ok && r.reason).toContain('win32')
  })

  it('认不出的 engines 范围 = 不兼容,不是格式错', () => {
    const r = pickMarketVersion(p([ver({ engines: { selena: '>>>' } })]), '0.1.0', 'darwin')
    expect(r.ok).toBe(false)
  })
})

describe('manifestMismatch', () => {
  const v = ok(idx([plug({ versions: [ver({ capabilities: ['tools', 'notify'], egress: [{ host: 'a.com', when: 'w', why: 'y' }] })] })])).index.plugins[0]!
    .versions[0]!
  const m = { id: 'hello', version: '1.0.0', capabilities: ['notify', 'tools'], egress: [{ host: 'a.com', when: '别的说法', why: '也行' }] }

  it('一致(顺序、文案不同不算)', () => expect(manifestMismatch(m, 'hello', v)).toBeNull())
  it('id 不同', () => expect(manifestMismatch({ ...m, id: 'other' }, 'hello', v)).toContain('id'))
  it('版本不同', () => expect(manifestMismatch({ ...m, version: '1.0.1' }, 'hello', v)).toContain('版本'))
  it('包里多一项能力', () => expect(manifestMismatch({ ...m, capabilities: [...m.capabilities, 'secrets'] }, 'hello', v)).toContain('能力'))
  it('包里少一项能力', () => expect(manifestMismatch({ ...m, capabilities: ['tools'] }, 'hello', v)).toContain('能力'))
  it('包里多一个出口', () => expect(manifestMismatch({ ...m, egress: [...m.egress, { host: 'b.com', when: 'w', why: 'y' }] }, 'hello', v)).toContain('出口'))
  it('出口换了主机', () => expect(manifestMismatch({ ...m, egress: [{ host: 'evil.com', when: 'w', why: 'y' }] }, 'hello', v)).toContain('evil.com'))

  // 外部协议:索引没写 = 空集。包里声明了 lark 而索引漏抄,同样拒装(市场页上会少一行)。
  const lark = [{ scheme: 'lark', why: '拉起客户端' }]
  const vLark = ok(idx([plug({ versions: [ver({ capabilities: ['tools', 'notify'], egress: [{ host: 'a.com', when: 'w', why: 'y' }], externalSchemes: lark })] })]))
    .index.plugins[0]!.versions[0]!
  it('外部协议一致(why 文案不同不算)', () => expect(manifestMismatch({ ...m, externalSchemes: [{ scheme: 'lark', why: '别的说法' }] }, 'hello', vLark)).toBeNull())
  it('包里声明了协议、索引漏抄', () => expect(manifestMismatch({ ...m, externalSchemes: lark }, 'hello', v)).toContain('外部协议(lark)'))
  it('索引写了协议、包里没有', () => expect(manifestMismatch(m, 'hello', vLark)).toContain('外部协议'))
  it('协议换了一个', () => expect(manifestMismatch({ ...m, externalSchemes: [{ scheme: 'feishu', why: 'x' }] }, 'hello', vLark)).toContain('feishu'))
})

describe('parseMarketIndex:externalSchemes', () => {
  it('原样抄 scheme/why,多余字段丢掉;没写 / 空数组 ⇒ 不挂这个字段', () => {
    const r = ok(idx([plug({ versions: [ver({ externalSchemes: [{ scheme: 'lark', why: '拉起客户端', extra: 1 }] }), ver({ version: '0.9.0' }), ver({ version: '0.8.0', externalSchemes: [] })] })]))
    const [a, b, c] = r.index.plugins[0]!.versions
    expect(a!.externalSchemes).toEqual([{ scheme: 'lark', why: '拉起客户端' }])
    expect('externalSchemes' in b!).toBe(false)
    expect('externalSchemes' in c!).toBe(false)
  })

  it.each([
    ['不是数组', 'lark'],
    ['缺 why', [{ scheme: 'lark' }]],
    ['带冒号', [{ scheme: 'lark:', why: 'x' }]],
    ['http 不用声明', [{ scheme: 'https', why: 'x' }]],
    ['file 不许', [{ scheme: 'file', why: 'x' }]],
    ['重复', [{ scheme: 'lark', why: 'x' }, { scheme: 'lark', why: 'y' }]]
  ])('%s ⇒ 只跳过这个版本,别的版本照常', (_name, bad) => {
    const r = ok(idx([plug({ versions: [ver({ version: '2.0.0', externalSchemes: bad }), ver()] })]))
    expect(r.index.plugins[0]!.versions.map((x) => x.version)).toEqual(['1.0.0'])
    expect(r.skipped.join('\n')).toContain('2.0.0:externalSchemes')
  })
})

describe('normalizeMarketSettings:落盘文件 → 设置', () => {
  const A = 'https://a.example.com/index.json'
  const B = 'https://b.example.com/index.json'
  it('旧格式 {url} 迁成一个启用的源', () => {
    expect(normalizeMarketSettings({ url: A }, [])).toEqual({ sources: [{ url: A, enabled: true }], origin: {} })
  })
  it('文件不在 / 不是对象:空列表', () => {
    expect(normalizeMarketSettings(undefined, [])).toEqual({ sources: [], origin: {} })
    expect(normalizeMarketSettings('x', [])).toEqual({ sources: [], origin: {} })
  })
  it('坏地址、重复地址跳过;enabled 只有写死 false 才算停用;前后空白去掉', () => {
    const r = normalizeMarketSettings({ sources: [{ url: ' ' + A + ' ', enabled: 0 }, { url: 'http://evil.com/i.json' }, { url: A, enabled: false }, { url: B, enabled: false }, 'x'] }, [])
    expect(r.sources).toEqual([{ url: A, enabled: true }, { url: B, enabled: false }])
  })
  it('默认源不在列表里:补到最前面;已经在(哪怕停用)就不动', () => {
    expect(normalizeMarketSettings({ sources: [{ url: B, enabled: true }] }, [A]).sources).toEqual([{ url: A, enabled: true }, { url: B, enabled: true }])
    expect(normalizeMarketSettings({ sources: [{ url: B, enabled: true }, { url: A, enabled: false }] }, [A]).sources).toEqual([{ url: B, enabled: true }, { url: A, enabled: false }])
  })
  it('好几个默认源:缺的按给定顺序补到最前面,已有的不动、不重复', () => {
    const C = 'https://c.example.com/index.json'
    expect(normalizeMarketSettings({ sources: [{ url: C, enabled: true }] }, [A, B]).sources.map((x) => x.url)).toEqual([A, B, C])
    expect(normalizeMarketSettings({ sources: [{ url: B, enabled: false }] }, [A, B, A]).sources).toEqual([{ url: A, enabled: true }, { url: B, enabled: false }])
  })
  it(`最多 ${MARKET_MAX_SOURCES} 个;补默认源挤掉的是最后一个`, () => {
    const many = Array.from({ length: MARKET_MAX_SOURCES + 3 }, (_, i) => ({ url: `https://s${i}.example.com/i.json`, enabled: true }))
    expect(normalizeMarketSettings({ sources: many }, []).sources).toHaveLength(MARKET_MAX_SOURCES)
    const r = normalizeMarketSettings({ sources: many }, [A]).sources
    expect(r).toHaveLength(MARKET_MAX_SOURCES)
    expect(r[0].url).toBe(A)
    expect(r.at(-1)?.url).toBe(`https://s${MARKET_MAX_SOURCES - 2}.example.com/i.json`)
  })
  it('origin:只留合法插件 id → 非空字符串', () => {
    expect(normalizeMarketSettings({ url: A, origin: { hello: A, 'Bad Id': A, x: 3, y: '' } }, []).origin).toEqual({ hello: A })
  })
})

describe('validateMarketSources:设置页送来的整张列表', () => {
  const A = 'https://a.example.com/index.json'
  const B = 'https://b.example.com/index.json'
  it('正常:去空白、保序', () => {
    expect(validateMarketSources([{ url: ` ${B}`, enabled: false }, { url: A, enabled: true }], [])).toEqual({
      ok: true,
      sources: [{ url: B, enabled: false }, { url: A, enabled: true }]
    })
  })
  it.each([
    ['不是数组', 'x', '参数不对'],
    ['enabled 不是布尔', [{ url: A, enabled: 1 }], '参数不对'],
    ['空地址', [{ url: '  ', enabled: true }], '不能是空的'],
    ['外网 http', [{ url: 'http://a.example.com/i.json', enabled: true }], 'https://'],
    ['带用户名密码', [{ url: 'https://u:p@a.example.com/i.json', enabled: true }], 'https://'],
    ['重复', [{ url: A, enabled: true }, { url: A + ' ', enabled: false }], '已经在列表里']
  ])('%s → 拒', (_, raw, msg) => {
    const r = validateMarketSources(raw, [])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain(msg)
  })
  it('超过上限 → 拒', () => {
    const many = Array.from({ length: MARKET_MAX_SOURCES + 1 }, (_, i) => ({ url: `https://s${i}.example.com/i.json`, enabled: true }))
    expect(validateMarketSources(many, [])).toMatchObject({ ok: false, message: expect.stringContaining(String(MARKET_MAX_SOURCES)) })
  })
  it('默认源:能停用,不能删', () => {
    expect(validateMarketSources([{ url: A, enabled: false }], [A]).ok).toBe(true)
    expect(validateMarketSources([{ url: B, enabled: true }], [A])).toMatchObject({ ok: false, message: expect.stringContaining('不能删') })
    // 发行配置可以给好几个默认源:少了哪个都不行,回话点名少的那个
    expect(validateMarketSources([{ url: A, enabled: true }], [A, B])).toMatchObject({ ok: false, message: expect.stringContaining(B) })
    expect(validateMarketSources([{ url: B, enabled: false }, { url: A, enabled: true }], [A, B]).ok).toBe(true)
  })
})
