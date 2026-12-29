import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  apiNeedText,
  defaultMcpKey,
  engineProblem,
  MANIFEST_FILE,
  PLUGIN_API_VERSION,
  PLUGIN_CATEGORIES,
  satisfiesRange,
  urlScheme,
  validateManifest
} from './plugins'

const good = {
  id: 'hello',
  name: '你好',
  version: '1.0.0',
  engines: { selena: '^0.1.0' },
  main: 'dist/main.cjs'
}

describe('validateManifest', () => {
  it('最小清单通过,缺省值补齐', () => {
    const r = validateManifest(good)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.manifest.capabilities).toEqual([])
      expect(r.manifest.egress).toEqual([])
      expect(r.manifest.requires).toBeUndefined()
    }
  })

  it('一次收集全部错误,不是遇到第一个就停', () => {
    const r = validateManifest({ id: 'Bad_ID', version: '1', main: '../x.js', capabilities: ['nope'] })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      const all = r.errors.join('\n')
      expect(all).toContain('"id"')
      expect(all).toContain('"name"')
      expect(all).toContain('"version"')
      expect(all).toContain('"main"')
      expect(all).toContain('engines.selena')
      expect(all).toContain('"nope"')
    }
  })

  it.each([['/abs/main.js'], ['a/../../main.js'], ['C:\\x.js']])('main 不能逃出插件目录:%s', (main) => {
    const r = validateManifest({ ...good, main })
    expect(r.ok).toBe(false)
  })

  it('egress 每条都要 host/when/why', () => {
    expect(validateManifest({ ...good, egress: [{ host: 'a.com', when: '点了才发' }] }).ok).toBe(false)
    expect(validateManifest({ ...good, egress: [{ host: 'a.com', when: '点了才发', why: '查天气' }] }).ok).toBe(true)
  })

  it('egress 的 who / via 可选:写了带出来,空白或类型不对当没写,多余字段不带', () => {
    const e = { host: 'a.com', when: '每天\n点了才发', why: '查天气' }
    const r = validateManifest({ ...good, egress: [{ ...e, who: '天气服务', via: '由脚本发出', x: 1 }, { ...e, who: ' ', via: 3 }] })
    expect(r.ok && r.manifest.egress).toEqual([{ ...e, who: '天气服务', via: '由脚本发出' }, e])
  })

  it('用途 / 能做什么 / 用之前:可选,没写不挂字段;表外的用途照收', () => {
    const none = validateManifest({ ...good, features: [], setup: [] })
    expect(none.ok && ['category', 'features', 'setup'].filter((k) => k in none.manifest)).toEqual([])
    const r = validateManifest({ ...good, category: '以后的新分组', features: ['一'], setup: ['二', '三'] })
    expect(r.ok && r.manifest).toMatchObject({ category: '以后的新分组', features: ['一'], setup: ['二', '三'] })
  })

  it('这几样类型写错要报出来,三条一次报完', () => {
    const r = validateManifest({ ...good, category: 1, features: '一句', setup: ['', '二'] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.map((m) => m.split(' ')[0])).toEqual(['"category"', '"features"', '"setup"'])
  })

  it('externalSchemes:scheme + why 必填,只收小写协议名,http(s) 不用写、file/javascript 这类不许写', () => {
    const ok = validateManifest({ ...good, externalSchemes: [{ scheme: 'lark', why: '直接拉起飞书' }] })
    expect(ok.ok && ok.manifest.externalSchemes).toEqual([{ scheme: 'lark', why: '直接拉起飞书' }])
    // 没写 / 空数组 ⇒ 清单上不挂这个字段
    const none = validateManifest({ ...good, externalSchemes: [] })
    expect(none.ok && 'externalSchemes' in none.manifest).toBe(false)
    for (const bad of [
      [{ scheme: 'lark' }],
      [{ scheme: 'lark', why: ' ' }],
      [{ scheme: 'lark:', why: 'x' }],
      [{ scheme: 'Lark', why: 'x' }],
      [{ scheme: 'lark://x', why: 'x' }],
      [{ scheme: 'https', why: 'x' }],
      [{ scheme: 'file', why: 'x' }],
      [{ scheme: 'javascript', why: 'x' }],
      [{ scheme: 'lark', why: 'x' }, { scheme: 'lark', why: 'y' }],
      'lark'
    ]) {
      expect(validateManifest({ ...good, externalSchemes: bad }).ok, JSON.stringify(bad)).toBe(false)
    }
  })

  it('urlScheme:取协议名并转小写,不是 URL 的回 null', () => {
    expect(urlScheme('LARK://applink.feishu.cn/x')).toBe('lark')
    expect(urlScheme('mailto:a@b.c')).toBe('mailto')
    expect(urlScheme('/etc/passwd')).toBeNull()
    expect(urlScheme(' lark://x')).toBeNull()
  })

  it('requires 不能写自己', () => {
    expect(validateManifest({ ...good, requires: ['hello'] }).ok).toBe(false)
  })

  it('mcpKey 不许带 -(MCP 工具名里放不下)', () => {
    expect(validateManifest({ ...good, mcpKey: 'feishu-project' }).ok).toBe(false)
    expect(validateManifest({ ...good, mcpKey: 'feishu_project' }).ok).toBe(true)
    expect(defaultMcpKey('feishu-project')).toBe('plugin_feishu_project')
  })

  it('webLogin 和 web.login 要成对;去哪登、哪个域、哪枚 cookie 都要写对', () => {
    const w = { url: 'https://sso.example.com/login', domain: 'example.com', cookie: 'tok', why: '查进度' }
    const with_ = (webLogin: unknown, capabilities = ['web.login']): boolean => validateManifest({ ...good, capabilities, webLogin }).ok
    expect(validateManifest({ ...good, capabilities: ['web.login'], webLogin: w })).toMatchObject({ ok: true, manifest: { webLogin: w } })
    expect(with_(w, [])).toBe(false)
    expect(with_(undefined)).toBe(false)
    for (const bad of [
      { why: ' ' },
      { url: 'http://sso.example.com/login' },
      { url: 'https://example.com.evil.net/' },
      { url: 'https://notexample.com/' },
      { domain: 'com' },
      { domain: '.example.com' },
      { cookie: 'a b' }
    ])
      expect([bad, with_({ ...w, ...bad })]).toEqual([bad, false])
    expect(with_({ ...w, url: 'http://127.0.0.1:8080/login', domain: '127.0.0.1' })).toBe(true)
  })

  it('agentModel 只认 opus,而且要有 agent.read 或 agent.session', () => {
    const m = { ...good, capabilities: ['agent.read'] }
    expect(validateManifest({ ...m, agentModel: 'opus' })).toMatchObject({ ok: true, manifest: { agentModel: 'opus' } })
    expect(validateManifest({ ...good, capabilities: ['agent.session'], agentModel: 'opus' }).ok).toBe(true)
    expect(validateManifest(m)).not.toHaveProperty('manifest.agentModel')
    expect(validateManifest({ ...m, agentModel: 'claude-opus-5-6' }).ok).toBe(false)
    expect(validateManifest({ ...good, capabilities: [], agentModel: 'opus' }).ok).toBe(false)
  })

  it('认不出的平台 / 能力是错误,不是静默丢掉', () => {
    expect(validateManifest({ ...good, platforms: ['darwin', 'beos'] }).ok).toBe(false)
    expect(validateManifest({ ...good, capabilities: ['secrets', 'root'] }).ok).toBe(false)
  })

  describe('清单要的插件 API 比这个 Selena 新', () => {
    const newer = { ...good, engines: { selena: '^0.3.0' }, capabilities: ['tools', 'root'], platforms: ['beos'], externalSchemes: 3 }
    it('主句是要更新 Selena;逐条的错照样留着(下限写高了的作者靠它看见别处的错)', () => {
      const r = validateManifest(newer, '0.1.4')
      expect(r).toEqual({ ok: false, errors: expect.any(Array), needsUpdate: expect.stringMatching(/^需要更新 Selena.*0\.3\.0.*0\.1\.4/) })
      expect(r.ok ? [] : r.errors).toEqual([expect.stringContaining('beos'), expect.stringContaining('root'), expect.stringContaining('externalSchemes')])
    })
    it('同一份内容、下限够得到:照旧一条条报,不说要更新', () => {
      const r = validateManifest({ ...newer, engines: { selena: '^0.1.4' } }, '0.1.4')
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.needsUpdate).toBeUndefined()
      expect(r.errors).toHaveLength(3)
    })
    it('内容都认得:照常有效(名字、版本都在),能不能跑由 plan.ts 说', () => {
      expect(validateManifest({ ...good, engines: { selena: '^0.3.0' } }, '0.1.4').ok).toBe(true)
    })
    it('engines.selena 本身写错:是清单错,不是 Selena 旧', () => {
      const r = validateManifest({ ...good, engines: { selena: 'latest' } }, '0.1.4')
      expect(r.ok).toBe(false)
      if (!r.ok) expect([r.needsUpdate, r.errors[0]]).toEqual([undefined, expect.stringContaining('认不出')])
    })
  })
})

describe('satisfiesRange:只看最低版本', () => {
  it.each([
    ['0.1.0', '^0.1.0', true],
    ['0.1.5', '^0.1.0', true],
    ['0.2.0', '^0.1.0', true],
    ['0.1.3', '^0.1.4', false],
    ['1.4.0', '^1.2.0', true],
    ['2.0.0', '^1.2.0', true],
    ['1.1.9', '^1.2.0', false],
    ['1.2.9', '~1.2.0', true],
    ['1.3.0', '~1.2.0', true],
    ['1.1.9', '~1.2.0', false],
    ['0.1.0', '0.1.0', true],
    ['0.1.1', '0.1.0', true],
    ['0.1.0', '0.1.1', false],
    ['0.1.10', '=0.1.9', true],
    ['3.0.0', '>=0.1.0', true],
    ['0.0.9', '>=0.1.0', false],
    ['9.9.9', '*', true],
    ['0.1.0', 'latest', false],
    ['latest', '^0.1.0', false]
  ])('%s 满足 %s → %s', (v, r, want) => {
    expect(satisfiesRange(v, r)).toBe(want)
  })

  it('不够时的一句话:写最低要哪一版,不写 ^', () => {
    expect(engineProblem('^0.1.0', '0.2.0')).toBeNull()
    expect(engineProblem('^0.3.0', '0.1.4')).toBe('需要更新 Selena(要插件 API 0.3.0 或更新,这个 Selena 是 0.1.4)')
    expect(engineProblem('>>>', '0.1.4')).toContain('">>>"')
    expect(['^0.1.4', '0.1.4', '*', '>>>'].map(apiNeedText)).toEqual(['0.1.4 或更新', '0.1.4 或更新', '不限版本', '>>>'])
  })
})

it('PLUGIN_API_VERSION 还没有过破坏性改动', () => {
  expect(
    PLUGIN_API_VERSION,
    '插件 API 第一次做不兼容的升级:engines.selena 只看最低版本,旧插件不会自动停。同一个提交里定下来哪些已发布的版本会坏、怎么拦,' +
      '再改这一条(设计文档 §3)'
  ).toMatch(/^0\.1\.\d+$/)
})

// 列表一行只放得下名字和一句话 —— 长说明进 features / setup(见 PluginManifest.description)。
describe('仓库里每个插件的清单', () => {
  const root = join(__dirname, '../../plugins')
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((g) => g.isDirectory())
    .flatMap((g) => readdirSync(join(root, g.name)).map((id) => join(root, g.name, id)))
    .filter((d) => existsSync(join(d, MANIFEST_FILE)))

  it('找得到插件(目录挪了这一组就空跑了)', () => expect(dirs.length).toBeGreaterThanOrEqual(4))

  it.each(dirs)('%s', (dir) => {
    const r = validateManifest(JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8')))
    if (!r.ok) throw new Error(r.errors.join('\n'))
    const m = r.manifest
    expect(PLUGIN_CATEGORIES.map((c) => c.id as string)).toContain(m.category)
    expect(m.name.length).toBeLessThanOrEqual(14)
    expect(m.description?.length ?? 0).toBeGreaterThan(5)
    expect(m.description!.length).toBeLessThanOrEqual(40)
    expect(m.description!.match(/。/g)).toHaveLength(1)
    expect(m.features?.length ?? 0).toBeGreaterThan(0)
    // 出口的 host 是地址,说明写在 via / why
    for (const e of m.egress) expect(e.who, e.host).toBeTruthy()
  })
})
