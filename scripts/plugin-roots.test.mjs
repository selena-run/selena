// plugin-roots 是插件放在哪的唯一出口;这里钉住它和运行期那一份(TS,import 不了它)一致,
// 以及各组之间 id 不重名(pluginDir 按 id 找,重名就只会找到第一组那个,另一个静默失踪)。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { devBuiltinDirs, devBuiltinSkins } from '../src/main/plugins/scan'
import { builtinSkinDirs, LOCAL_PLUGIN_ROOTS, PLUGIN_ROOTS, pluginDir, pluginDirs, pluginGroups } from './plugin-roots.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

describe('这份仓库里的插件', () => {
  it('public 一定在、排第一;其余的都算本地组', () => {
    expect(PLUGIN_ROOTS[0]).toBe('plugins/public')
    expect(LOCAL_PLUGIN_ROOTS).toEqual(PLUGIN_ROOTS.slice(1))
  })
  it('各组之间 id 不重名,目录名 = 清单 id', () => {
    const all = pluginDirs(ROOT)
    expect(all.length).toBeGreaterThan(0)
    const seen = new Map()
    for (const p of all) {
      expect(seen.get(p.id), `${p.id} 在 ${seen.get(p.id)} 和 ${p.group} 两组里都有`).toBeUndefined()
      seen.set(p.id, p.group)
      expect(JSON.parse(readFileSync(join(p.dir, 'selena-plugin.json'), 'utf8')).id, p.rel).toBe(p.id)
    }
  })
})

describe('分组 / pluginDirs / pluginDir(写死的小目录)', () => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-roots-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const mk = (rel) => {
    mkdirSync(join(root, rel), { recursive: true })
    writeFileSync(join(root, rel, 'selena-plugin.json'), '{}')
  }

  it('一组都没有 ⇒ 空;只收有清单的子目录;public 在前、其余按名字;lib 不是组', () => {
    expect(pluginGroups(root)).toEqual(['public'])
    expect(pluginDirs(root)).toEqual([])
    mk('plugins/team/b')
    mk('plugins/mine/z')
    mk('plugins/mine/a')
    mk('plugins/public/p')
    mkdirSync(join(root, 'plugins/public/no-manifest'), { recursive: true })
    mk('plugins/lib/shared')
    writeFileSync(join(root, 'plugins/README.md'), '')
    expect(pluginGroups(root)).toEqual(['public', 'mine', 'team'])
    expect(pluginDirs(root).map((p) => `${p.group}/${p.id}`)).toEqual(['public/p', 'mine/a', 'mine/z', 'team/b'])
    expect(pluginDirs(root, { roots: ['plugins/team'] }).map((p) => p.rel)).toEqual(['plugins/team/b'])
  })

  it('运行期 dev 自带插件目录 = 本地组(和这里同一条规矩)', () => {
    expect(devBuiltinDirs(root)).toEqual(['mine', 'team'].map((g) => join(root, 'plugins', g)))
    expect(devBuiltinDirs(ROOT)).toEqual(LOCAL_PLUGIN_ROOTS.map((r) => join(ROOT, r)))
    expect(devBuiltinDirs(join(root, 'nope'))).toEqual([])
  })

  it('dev 自带的外观:本地组全算,public 里样例和带代码的不算;运行期那份只管 public 这一半', () => {
    const r = mkdtempSync(join(tmpdir(), 'plugin-roots-skins-'))
    const put = (rel, m) => {
      mkdirSync(join(r, rel), { recursive: true })
      writeFileSync(join(r, rel, 'selena-plugin.json'), JSON.stringify(m))
    }
    put('plugins/public/skin-z', { category: 'skin', skins: [{}] })
    put('plugins/public/sample', { category: 'sample', skins: [{}] })
    put('plugins/public/both', { category: 'skin', main: 'main.cjs', skins: [{}] })
    put('plugins/public/code', { main: 'main.cjs' })
    put('plugins/mine/skin-a', { category: 'sample', skins: [{}] })
    expect(builtinSkinDirs(r).map((p) => p.rel)).toEqual(['plugins/mine/skin-a', 'plugins/public/skin-z'])
    expect(devBuiltinSkins(r)).toEqual([join(r, 'plugins/public/skin-z')])
    rmSync(r, { recursive: true, force: true })
    // 真仓库:运行期(本地组 + public 外观)认得出的外观,和探针那份名单是同一批
    const local = devBuiltinDirs(ROOT)
    const probe = builtinSkinDirs(ROOT).map((p) => p.dir)
    expect(probe.filter((d) => !local.some((g) => d.startsWith(g + '/')))).toEqual(devBuiltinSkins(ROOT))
  })

  it('pluginDir 按 id 跨组找,找不到回 null', () => {
    expect(pluginDir(root, 'b')).toBe('plugins/team/b')
    expect(pluginDir(root, 'shared')).toBeNull()
    expect(pluginDir(root, 'nope')).toBeNull()
  })
})
