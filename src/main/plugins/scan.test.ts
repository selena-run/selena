import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readPluginDir, scanPlugins } from './scan'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'plugin-scan-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function plugin(parent: string, id: string, opts: { built?: boolean } = {}): string {
  const dir = join(parent, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'selena-plugin.json'), JSON.stringify({ id, name: id, version: '0.1.0', engines: { selena: '^0.1.0' }, main: 'dist/main.cjs', capabilities: [], egress: [] }))
  if (opts.built !== false) {
    mkdirSync(join(dir, 'dist'))
    writeFileSync(join(dir, 'dist', 'main.cjs'), 'exports.activate = () => {}')
  }
  return dir
}

describe('scan', () => {
  it('入口没构建出来:不给 manifest,错误里说清怎么构建', () => {
    const d = readPluginDir(plugin(root, 'raw', { built: false }), 'dev')
    expect(d.manifest).toBeUndefined()
    expect(d.manifestErrors?.[0]).toContain('入口文件不存在')
    expect(d.manifestErrors?.[0]).toContain('build-plugins.mjs raw')
  })

  it('清单读不懂是因为 Selena 太旧:带 needsUpdate,id 照样认清单里的', () => {
    const dir = plugin(root, 'folder')
    const write = (selena: string): void =>
      writeFileSync(join(dir, 'selena-plugin.json'), JSON.stringify({ id: 'future', name: 'F', version: '2.0.0', engines: { selena }, main: 'dist/main.cjs', capabilities: ['brand.new'], egress: [] }))
    write('^99.0.0')
    expect(readPluginDir(dir, 'installed')).toMatchObject({ id: 'future', needsUpdate: expect.stringContaining('99.0.0') })
    write('^0.1.0')
    expect(readPluginDir(dir, 'installed').needsUpdate).toBeUndefined()
  })

  it('自带插件可以来自几个目录;都扫,来源都是 builtin', () => {
    const a = join(root, 'resources-plugins')
    const b = join(root, 'private-plugins')
    plugin(a, 'music')
    plugin(b, 'feishu-project')
    const found = scanPlugins({ builtinDirs: [a, b, join(root, 'nope')], installedDir: join(root, 'installed'), devPaths: [] })
    expect(found.map((d) => [d.id, d.source, !!d.manifest])).toEqual([
      ['music', 'builtin', true],
      ['feishu-project', 'builtin', true]
    ])
  })

  it('本地目录就放在已安装目录底下:只列一次,算本地目录(列成已安装的话,卸载删的是源码)', () => {
    const inst = join(root, 'inst')
    const dev = plugin(inst, 'mine')
    plugin(inst, 'other')
    const got = scanPlugins({ builtinDirs: [], installedDir: inst, devPaths: [dev] })
    expect(got.map((d) => [d.id, d.source])).toEqual([
      ['other', 'installed'],
      ['mine', 'dev']
    ])
  })

  it('builtinPlugins:单个列的目录也算自带,同样受 builtinIds 管', () => {
    const team = join(root, 'team')
    plugin(team, 'lark')
    const skin = plugin(join(root, 'public'), 'skin-x')
    const ids = (builtinIds?: readonly string[]): string[] =>
      scanPlugins({ builtinDirs: [team], builtinPlugins: [skin], builtinIds, installedDir: join(root, 'none'), devPaths: [] }).map((d) => `${d.source}:${d.id}`)
    expect(ids()).toEqual(['builtin:lark', 'builtin:skin-x'])
    expect(ids([])).toEqual([])
  })

  it('builtinIds:自带插件只认清单里的;空清单 = 一个都不带;已安装 / 本地目录不受影响', () => {
    const a = join(root, 'company')
    const b = join(root, 'personal')
    plugin(a, 'lark')
    plugin(a, 'gitlab')
    plugin(b, 'music')
    const inst = join(root, 'installed')
    plugin(inst, 'hello')
    const dev = plugin(root, 'mine')
    const ids = (builtinIds: readonly string[] | null | undefined): string[] =>
      scanPlugins({ builtinDirs: [a, b], builtinIds, installedDir: inst, devPaths: [dev] }).map((d) => `${d.source}:${d.id}`)
    expect(ids(['lark', 'music'])).toEqual(['builtin:lark', 'builtin:music', 'installed:hello', 'dev:mine'])
    expect(ids([])).toEqual(['installed:hello', 'dev:mine'])
    // 对照:不给 / null = 全部(原来的样子)
    expect(ids(undefined)).toEqual(['builtin:gitlab', 'builtin:lark', 'builtin:music', 'installed:hello', 'dev:mine'])
    expect(ids(null)).toEqual(ids(undefined))
  })
})
