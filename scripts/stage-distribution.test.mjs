import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { allowedUrl, availablePlugins, planDistribution, pluginRequires } from './stage-distribution.mjs'

const A = 'https://plugins.example.com/index.json'

describe('planDistribution', () => {
  it('没给 profile:空配置', () => {
    expect(planDistribution(null, ['calendar'])).toEqual({ ok: true, dist: { name: '', plugins: [], marketSources: [] } })
  })
  it('好的 profile 原样回来;"//" 开头的键当注释', () => {
    expect(planDistribution({ '//': '说明', name: ' 默认版 ', plugins: ['calendar'], marketSources: [A] }, ['issues', 'calendar'])).toEqual({
      ok: true,
      dist: { name: '默认版', plugins: ['calendar'], marketSources: [A] }
    })
  })
  it('任何一处写错都整份失败,每处各报一句', () => {
    const r = planDistribution({ plugins: ['calendar', 'nope', 'calendar', 'Bad'], marketSources: ['http://x.com/i.json', A, A], extra: 1 }, ['calendar'])
    expect(r.ok).toBe(false)
    expect(r.errors).toHaveLength(6)
    expect(r.errors.join('\n')).toMatch(/没有插件 nope.*calendar/)
    expect(r.errors.join('\n')).toContain('不认识的字段 extra')
  })
  it('带了插件就得带它 requires 的插件', () => {
    expect(planDistribution({ plugins: ['agenda'] }, ['agenda', 'calendar'], { agenda: ['calendar'] })).toEqual({ ok: false, errors: ['agenda 依赖 calendar,plugins 里也得有它'] })
    expect(planDistribution({ plugins: ['agenda', 'calendar'] }, ['agenda', 'calendar'], { agenda: ['calendar'] }).ok).toBe(true)
  })
  it('类型不对', () => {
    expect(planDistribution([], []).ok).toBe(false)
    expect(planDistribution({ plugins: 'calendar' }, ['calendar']).errors).toEqual(['plugins 要是数组'])
  })
})

describe('allowedUrl(和 shared/plugin-market 的 isAllowedMarketUrl 同一条规矩)', () => {
  it.each([
    [A, true],
    ['http://127.0.0.1:8080/i.json', true],
    ['http://example.com/i.json', false],
    ['https://u:p@example.com/i.json', false],
    ['not a url', false]
  ])('%s → %s', (u, want) => expect(allowedUrl(u)).toBe(want))
})

describe('availablePlugins', () => {
  const root = mkdtempSync(join(tmpdir(), 'stage-dist-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  it('各组都看,只认有清单 + src/index.ts 的目录;一组都没有时是空', () => {
    expect(availablePlugins(root)).toEqual([])
    const mk = (group, id, files) => {
      for (const f of files) {
        mkdirSync(join(root, 'plugins', group, id, f, '..'), { recursive: true })
        writeFileSync(join(root, 'plugins', group, id, f), '{}')
      }
    }
    mk('mine', 'b', ['selena-plugin.json', 'src/index.ts'])
    mk('team', 'a', ['selena-plugin.json', 'src/index.ts'])
    mk('public', 'half', ['selena-plugin.json'])
    expect(availablePlugins(root)).toEqual(['a', 'b'])
  })
  it('pluginRequires 按 id 去它所在的组里读清单', () => {
    writeFileSync(join(root, 'plugins/team/a/selena-plugin.json'), JSON.stringify({ requires: ['b', 7] }))
    expect(pluginRequires(['a', 'b', 'nope'], root)).toEqual({ a: ['b'], b: [], nope: [] })
  })
  it('外观插件(清单没有 main、有 skins)有 src/ 就算;有 main 却没有 src/index.ts 的不算', () => {
    const mk = (id, manifest, files) => {
      mkdirSync(join(root, 'plugins/mine', id, 'src'), { recursive: true })
      writeFileSync(join(root, 'plugins/mine', id, 'selena-plugin.json'), JSON.stringify(manifest))
      for (const f of files) writeFileSync(join(root, 'plugins/mine', id, f), '')
    }
    mk('skin-x', { id: 'skin-x', skins: [{ id: 'x', css: 'dist/x.css' }] }, ['src/x.css'])
    mk('fake', { id: 'fake', main: 'dist/main.cjs', skins: [{ id: 'y', css: 'dist/y.css' }] }, ['src/y.css'])
    mk('noskins', { id: 'noskins', skins: [] }, [])
    expect(availablePlugins(root)).toEqual(['a', 'b', 'skin-x'])
  })
})
