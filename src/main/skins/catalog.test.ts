import { describe, expect, it } from 'vitest'
import type { PluginManifest, PluginProblem } from '../../shared/plugins'
import type { PluginSkinDecl } from '../../shared/skin-plugin'
import type { Plan, PlannedPlugin } from '../plugins/plan'
import { createSkinCatalog } from './catalog'

const CSS = `:root[data-skin='mint'] { --bg: #eef8f3; }\n:root[data-skin='mint'][data-theme='dark'] { --bg: #10201a; }\n`
const skin = (over: Partial<PluginSkinDecl> = {}): PluginSkinDecl => ({
  id: 'mint',
  name: '薄荷',
  css: 'mint.css',
  modes: ['light', 'dark'],
  bootBg: { light: '#eef8f3', dark: '#10201a' },
  ...over
})
const manifest = (id: string, skins: PluginSkinDecl[]): PluginManifest => ({
  id,
  name: `插件${id}`,
  version: '1.0.0',
  engines: { selena: '^0.1.1' },
  capabilities: ['ui.skin'],
  egress: [],
  skins
})
const planned = (id: string, skins: PluginSkinDecl[], o: { enabled?: boolean; problem?: PluginProblem; shadowed?: boolean } = {}): PlannedPlugin => ({
  d: { id, dir: `/p/${id}`, source: 'installed', manifest: manifest(id, skins) },
  enabled: o.enabled ?? true,
  ...(o.problem ? { problem: o.problem } : {}),
  ...(o.shadowed ? { shadowed: { next: true } } : {})
})

function make(plugins: PlannedPlugin[], files: Record<string, string> = { '/p/a/mint.css': CSS }, disabled?: 'no-plugin-skins') {
  let plan: Plan = { plugins, runOrder: [] }
  let reads = 0
  let mtime = 1
  const fs = { ...files }
  const c = createSkinCatalog({
    plan: () => plan,
    disabled: () => disabled,
    stat: (p) => {
      if (!(p in fs)) throw new Error('ENOENT')
      return { size: fs[p].length, mtimeMs: mtime }
    },
    read: (p) => {
      reads++
      return fs[p]
    }
  })
  return { c, setPlan: (p: PlannedPlugin[]) => (plan = { plugins: p, runOrder: [] }), fs, touch: () => mtime++, reads: () => reads }
}

describe('皮肤目录(主进程)', () => {
  it('启用、过闸的插件皮进目录,能取 CSS,resolve 认它', () => {
    const { c } = make([planned('a', [skin()])])
    expect(c.snapshot().entries).toEqual([{ skin: expect.objectContaining({ id: 'mint', bootBg: { light: '#eef8f3', dark: '#10201a' } }), plugin: { id: 'a', name: '插件a' }, rev: expect.any(String), problems: [] }])
    expect(c.snapshot().entries[0].skin).not.toHaveProperty('css')
    expect(c.available().map((s) => s.id)).toContain('mint')
    expect(c.resolve('mint').id).toBe('mint')
    expect(c.css('mint')).toBe(CSS)
  })

  it('插件停用 / 起不来:列出来、写原因,但不能用;resolve 回落 selena', () => {
    for (const p of [planned('a', [skin()], { enabled: false }), planned('a', [skin()], { problem: { kind: 'engine', message: '版本不符' } })]) {
      const { c } = make([p])
      const e = c.snapshot().entries[0]
      expect(e.unavailable).toMatch(/已停用|起不来:版本不符/)
      expect(c.css('mint')).toBeNull()
      expect(c.resolve('mint').id).toBe('selena')
    }
  })

  it('被同 id 压住的那份不列', () => {
    const { c } = make([planned('a', [skin()]), planned('a', [skin()], { shadowed: true })])
    expect(c.snapshot().entries).toHaveLength(1)
  })

  it('没过闸:problems 带编号,不能用', () => {
    const { c } = make([planned('a', [skin({ bootBg: { light: '#ffffff', dark: '#10201a' } })])])
    expect(c.snapshot().entries[0].problems.map((p) => p.gate)).toEqual(['G4'])
    expect(c.css('mint')).toBeNull()
  })

  it('G7:和内置皮重名 / 两个插件同一个 id —— 后来的那份不加载', () => {
    const dup = skin({ id: 'selena', css: 'mint.css' })
    const { c } = make([planned('a', [skin()]), planned('b', [skin()]), planned('c', [dup])], { '/p/a/mint.css': CSS, '/p/b/mint.css': CSS, '/p/c/mint.css': CSS })
    const [a, b, cc] = c.snapshot().entries
    expect(a.problems).toEqual([])
    expect(b.problems[0]).toMatchObject({ gate: 'G7', message: expect.stringContaining('插件「插件a」的皮重名') })
    expect(cc.problems[0]).toMatchObject({ gate: 'G7', message: expect.stringContaining('内置皮重名') })
    expect(c.css('mint')).toBe(CSS)
  })

  it('CSS 文件不存在 / 解析到目录外 → G7', () => {
    expect(make([planned('a', [skin({ css: 'nope.css' })])]).c.snapshot().entries[0].problems[0]).toMatchObject({ gate: 'G7', message: expect.stringContaining('不存在') })
  })

  it('SELENA_NO_PLUGIN_SKINS:插件皮一律不列,快照带原因', () => {
    const { c } = make([planned('a', [skin()])], undefined, 'no-plugin-skins')
    expect(c.snapshot()).toEqual({ entries: [], disabled: 'no-plugin-skins' })
    expect(c.resolve('mint').id).toBe('selena')
  })

  it('CSS 按 rev 缓存:没变不重读,改了重判(开发模式改文件)', () => {
    const m = make([planned('a', [skin()])])
    m.c.snapshot()
    m.c.snapshot()
    m.c.css('mint')
    expect(m.reads()).toBe(1)
    // 同样长度的改动:rev 只靠修改时间区分(真文件系统上保存一次 mtime 就变)。
    m.fs['/p/a/mint.css'] = CSS.replace('#eef8f3', '#000000')
    m.touch()
    expect(m.c.snapshot().entries[0].problems.map((p) => p.gate)).toEqual(['G4'])
    expect(m.reads()).toBe(2)
  })
})
