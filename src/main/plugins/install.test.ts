import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginManifest } from '../../shared/plugins'
import { commit, previewOf, stage, stagingRoot, uninstall, type Staged } from './install'
import type { Discovered } from './plan'

const man = (version: string, over: Partial<PluginManifest> = {}): PluginManifest => ({
  id: 'x',
  name: 'x',
  version,
  engines: { selena: '^0.1.0' },
  main: 'main.js',
  capabilities: [],
  egress: [],
  ...over
})

describe('previewOf:装完用的到底是哪一份', () => {
  const have = (version: string, source: Discovered['source'], dir = `/p/${source}/x`): Discovered => ({ id: 'x', dir, source, manifest: man(version) })
  const warn = (m: PluginManifest, all: Discovered[], kind: Staged['kind'] = 'install'): string[] => {
    const s: Staged = { token: 't', kind, dir: '/new', from: '/new', manifest: m }
    return previewOf(s, all, '0.1.4', 'darwin').warnings
  }

  it.each<[string, string[], RegExp[]]>([
    ['什么都没有', warn(man('1.0.0'), []), []],
    ['升级已装的', warn(man('1.1.0'), [have('1.0.0', 'installed')]), []],
    ['换成更旧的一版:已装的那份会被替换掉,不拿它来比', warn(man('1.0.0'), [have('2.0.0', 'installed')]), []],
    ['比自带的新', warn(man('1.1.0'), [have('1.0.0', 'builtin')]), [/会盖过自带的 1\.0\.0/]],
    ['和自带的一样新', warn(man('1.0.0'), [have('1.0.0', 'builtin')]), [/会盖过自带的/]],
    ['比自带的旧', warn(man('0.9.0'), [have('1.0.0', 'builtin')]), [/自带的 1\.0\.0 比这份新.*用不上/]],
    ['在用的已经是装的那份:不再说盖过自带的', warn(man('1.2.0'), [have('1.0.0', 'builtin'), have('1.1.0', 'installed')]), []],
    ['装过的那份旧、在用的是自带的', warn(man('1.2.0'), [have('1.1.0', 'builtin'), have('1.0.0', 'installed')]), [/会盖过自带的 1\.1\.0/]],
    ['本地目录在用', warn(man('9.0.0'), [have('0.1.0', 'dev')]), [/本地目录那份优先.*用不上/]],
    ['加本地目录,盖过已装的', warn(man('0.1.0'), [have('1.0.0', 'installed')], 'dev'), [/会盖过已装的 1\.0\.0.*移除本地目录后/]],
    ['加本地目录,盖过自带的', warn(man('0.1.0'), [have('1.0.0', 'builtin')], 'dev'), [/会盖过自带的 1\.0\.0.*移除本地目录后/]],
    ['要更新的 Selena,没有别的份', warn(man('2.0.0', { engines: { selena: '^0.2.0' } }), []), [/需要更新 Selena.*0\.2\.0.*起不来/]],
    ['要更新的 Selena,自带的还在', warn(man('2.0.0', { engines: { selena: '^0.2.0' } }), [have('1.0.0', 'builtin')]), [/需要更新 Selena/, /用的还是自带的 1\.0\.0/]],
    ['不支持这台', warn(man('2.0.0', { platforms: ['win32'] }), []), [/只支持 win32.*起不来/]],
    ['下限低于这个 Selena、写成精确版本', warn(man('1.0.0', { engines: { selena: '0.1.1' } }), []), []]
  ])('%s', (_n, got, want) => {
    expect(got).toHaveLength(want.length)
    want.forEach((re, i) => expect(got[i]).toMatch(re))
  })
})

describe('previewOf:和哪份比、列什么', () => {
  const net = { host: 'a.com', when: '开着时', why: '取数' }
  const of = (version: string, source: Discovered['source'], over: Partial<PluginManifest> = {}, dir = `/p/${source}/x`): Discovered => ({ id: 'x', dir, source, manifest: man(version, over) })
  const m = man('1.1.0', { capabilities: ['tools', 'secrets'], egress: [net] })
  const view = (kind: Staged['kind'], all: Discovered[]) => {
    const { kind: k, addedCapabilities, addedEgress, previousVersion } = previewOf({ token: 't', kind, dir: '/new', from: '/new', manifest: m }, all, '0.1.4', 'darwin')
    return { k, caps: addedCapabilities, net: addedEgress.length, prev: previousVersion }
  }
  const same = { capabilities: ['tools'] as never, egress: [net] }

  it('升级:只列新增的;同 id 有几个已安装目录时和在用的那个比', () => {
    expect(view('install', [of('1.0.0', 'installed', same)])).toEqual({ k: 'upgrade', caps: ['secrets'], net: 0, prev: '1.0.0' })
    expect(view('install', [of('0.6.0', 'installed', {}, '/p/a'), of('0.6.5', 'installed', same, '/p/b'), of('0.7.0', 'builtin')])).toEqual({ k: 'upgrade', caps: ['secrets'], net: 0, prev: '0.6.5' })
  })
  it('加本地开发目录:全列,不管已经有没有一份(卡片按「会连哪里」写,只列新增会写成不联网)', () => {
    const all = { k: 'dev', caps: ['tools', 'secrets'], net: 1, prev: undefined }
    expect(view('dev', [])).toEqual(all)
    expect(view('dev', [of('1.0.0', 'builtin', same)])).toEqual(all)
  })
})

describe('commit', () => {
  let inst: string
  beforeEach(() => {
    inst = mkdtempSync(join(tmpdir(), 'plugin-commit-'))
  })
  afterEach(() => rmSync(inst, { recursive: true, force: true }))
  const put = (name: string, version: string, id = 'x'): Discovered => {
    const dir = join(inst, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'v'), version)
    return { id, dir, source: 'installed', manifest: { ...man(version), id } }
  }
  const dirs = (): Record<string, string> =>
    Object.fromEntries(readdirSync(inst).filter((n) => !n.startsWith('.')).map((n) => [n, readFileSync(join(inst, n, 'v'), 'utf8')]))
  const next = (): Staged => ({ token: 't', kind: 'install', dir: put('.staging/t', '0.6.3').dir, from: '/x.tgz', manifest: man('0.6.3') })

  it('同 id 的已安装目录全换掉,不留版本更高的手拷那份;别的插件不动', () => {
    const all = [put('x', '0.6.0'), put('x-old', '0.6.5'), put('y', '1.0.0', 'y')]
    commit(next(), inst, all)
    expect(dirs()).toEqual({ x: '0.6.3', y: '1.0.0' })
    expect(readdirSync(join(inst, '.trash'))).toEqual([])
  })
  it('换不进去:挪走的都放回原处', () => {
    const all = [put('x', '0.6.0'), put('x-old', '0.6.5')]
    expect(() => commit({ ...next(), dir: join(inst, 'nope') }, inst, all)).toThrow()
    expect(dirs()).toEqual({ x: '0.6.0', 'x-old': '0.6.5' })
  })
  it('只动已安装目录里的:本地目录和放在外面的那份都不碰', () => {
    const all: Discovered[] = [put('x-dev', '0.7.0'), put(`../${basename(inst)}-out`, '0.7.0')]
    all[0].source = 'dev'
    try {
      commit(next(), inst, all)
      expect(dirs()).toEqual({ x: '0.6.3', 'x-dev': '0.7.0' })
      expect(existsSync(all[1].dir)).toBe(true)
    } finally {
      rmSync(all[1].dir, { recursive: true, force: true })
    }
  })
  it('要换进去的位置就是在用的本地目录:不装,源码原样', () => {
    const dev: Discovered = { ...put('x', '0.7.0'), source: 'dev' }
    expect(() => commit(next(), inst, [dev])).toThrow('先移除本地目录')
    // 路径写法不同、其实是同一个目录(Mac 上只差大小写就是这样;Linux 造不出来,用父目录的链接代替)。
    const alias = `${inst}-alias`
    symlinkSync(inst, alias)
    try {
      expect(() => commit(next(), inst, [{ ...dev, dir: join(alias, 'x') }])).toThrow('先移除本地目录')
    } finally {
      rmSync(alias)
    }
    expect(dirs()).toEqual({ x: '0.7.0' })
  })
  it('卸载只删已安装目录底下的', () => {
    const near = `${inst}-2`
    mkdirSync(near)
    try {
      const d = put('x', '0.6.0')
      expect(() => uninstall({ ...d, dir: near }, inst)).toThrow('只能卸载')
      expect(() => uninstall({ ...d, dir: inst }, inst)).toThrow('只能卸载')
      expect(() => uninstall({ ...d, source: 'dev' }, inst)).toThrow('只能卸载')
      expect(existsSync(near)).toBe(true)
      expect(dirs()).toEqual({ x: '0.6.0' })
      uninstall(d, inst)
      expect(dirs()).toEqual({})
    } finally {
      rmSync(near, { recursive: true, force: true })
    }
  })
})

describe('stage', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plugin-install-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function pkg(selena: string): string {
    const dir = join(root, 'src', 'package')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'selena-plugin.json'), JSON.stringify(man('1.0.0', { engines: { selena }, capabilities: ['brand.new'] as never })))
    writeFileSync(join(dir, 'main.js'), '')
    const tgz = join(root, 'x.tgz')
    execFileSync('tar', ['-czf', tgz, '-C', join(root, 'src'), 'package'])
    return tgz
  }

  it('包要更新的 Selena、又写了认不出的能力:第一句就说要更新,不说「不是能用的插件」;暂存区不留东西', async () => {
    const inst = join(root, 'plugins')
    const r = await stage(pkg('^99.0.0'), 'copy', inst)
    expect(r).toEqual({ ok: false, message: expect.stringMatching(/^需要更新 Selena.*99\.0\.0/), detail: expect.stringContaining('brand.new') })
    expect(existsSync(stagingRoot(inst)) ? readdirSync(stagingRoot(inst)) : []).toEqual([])
  })

  it('下限够得到、能力认不出:照旧是包有问题,带明细', async () => {
    const r = await stage(pkg('^0.1.0'), 'copy', join(root, 'plugins'))
    expect(r).toMatchObject({ ok: false, message: '这不是一个能用的插件', detail: expect.stringContaining('brand.new') })
  })

  it('本地目录同一句话', async () => {
    pkg('^99.0.0')
    const r = await stage(join(root, 'src', 'package'), 'dev', join(root, 'plugins'))
    expect(r.ok ? '' : r.message).toMatch(/^需要更新 Selena/)
  })
})
