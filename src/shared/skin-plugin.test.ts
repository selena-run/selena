import { describe, expect, it } from 'vitest'
import { validateManifest } from './plugins'

/** 一份合法的外观插件清单。每条反例只破一条。 */
const good = () => ({
  id: 'skin-mint',
  name: '薄荷',
  version: '1.0.0',
  engines: { selena: '^0.1.1' },
  capabilities: ['ui.skin'],
  egress: [],
  skins: [
    {
      id: 'mint',
      name: '薄荷',
      css: 'skins/mint.css',
      modes: ['light', 'dark'],
      bootBg: { light: '#eef8f3', dark: '#10201a' },
      brand: { tagline: '{me} 的薄荷', taglineNoName: '薄荷', butlerHeader: { title: '', sub: '薄荷' } },
      butlerShell: 'panel',
      defaultDiffTheme: 'auto',
      defaultIconTheme: 'catppuccin',
      diagramSketch: false
    }
  ]
})

const errs = (o: unknown): string[] => {
  const r = validateManifest(o)
  return r.ok ? [] : r.errors
}

describe('清单 skins 段(G7 白名单)+ main 可选', () => {
  it('合法的外观插件清单通过,main 缺省,skins 原样带出(对照组)', () => {
    const r = validateManifest(good())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.manifest.main).toBeUndefined()
    expect(r.manifest.skins?.[0]).toMatchObject({ id: 'mint', css: 'skins/mint.css', butlerShell: 'panel' })
  })

  it('既没有 main 也没有 skins', () => {
    const o = good() as Record<string, unknown>
    delete o.skins
    o.capabilities = []
    expect(errs(o)).toEqual([expect.stringContaining('缺少 "main"')])
  })

  it('写了 skins 没声明 ui.skin / 声明了 ui.skin 没写 skins', () => {
    expect(errs({ ...good(), capabilities: [] })).toEqual([expect.stringContaining('ui.skin')])
    const o = good() as Record<string, unknown>
    delete o.skins
    o.main = 'main.cjs'
    expect(errs(o)).toEqual([expect.stringContaining('没写 "skins"')])
  })

  it('没有 main 的插件只能声明 ui.skin', () => {
    expect(errs({ ...good(), capabilities: ['ui.skin', 'tools'] })).toEqual([expect.stringContaining('"tools"')])
    // 有 main 就可以同时带皮和代码。
    expect(errs({ ...good(), main: 'main.cjs', capabilities: ['ui.skin', 'tools'] })).toEqual([])
  })

  const skinWith = (over: Record<string, unknown>) => {
    const g = good()
    return { ...g, skins: [{ ...g.skins[0], ...over }] }
  }

  it.each([
    ['认不出的字段', { glyphAttrs: {} }, '认不出的字段 "glyphAttrs"'],
    ['id 是 selena', { id: 'selena' }, '保留给内置默认皮'],
    ['id 形状不对', { id: 'Mint' }, '.id 只能用'],
    ['css 往外跳', { css: '../x.css' }, '.css 要是'],
    ['css 不是 .css', { css: 'skins/mint.txt' }, '.css 要是'],
    ['modes 空', { modes: [] }, '.modes'],
    ['modes 重复', { modes: ['dark', 'dark'] }, '.modes'],
    ['bootBg 缺一档', { bootBg: { light: '#fff' } }, 'bootBg.dark'],
    ['bootBg 不是十六进制', { bootBg: { light: 'white', dark: '#000' } }, 'bootBg.light'],
    ['butlerShell 不认识', { butlerShell: 'handheld' }, 'butlerShell'],
    ['defaultDiffTheme 不认识', { defaultDiffTheme: 'sepia' }, 'defaultDiffTheme'],
    ['diagramSketch 不是布尔', { diagramSketch: 'yes' }, 'diagramSketch'],
    ['brand 里有函数位的字段', { brand: { taglineFn: 'x' } }, '认不出的字段 "taglineFn"'],
    ['taglineNoName 单独写', { brand: { taglineNoName: 'x' } }, '要和 tagline 一起写'],
    ['greeting 缺一句', { brand: { greeting: { general: 'x' } } }, '.greeting'],
    ['butlerHeader 多字段', { brand: { butlerHeader: { title: '', sub: '', extra: 1 } } }, '.butlerHeader']
  ])('%s', (_name, over, want) => {
    const e = errs(skinWith(over))
    expect(e).toHaveLength(1)
    expect(e[0]).toContain(want)
  })

  it('同一个插件里两套皮同 id', () => {
    const g = good()
    expect(errs({ ...g, skins: [g.skins[0], { ...g.skins[0] }] })).toEqual([expect.stringContaining('写了两遍')])
  })

  it('skins 不是非空数组', () => {
    expect(errs({ ...good(), skins: [] })).toEqual([expect.stringContaining('"skins" 要是非空数组')])
  })
})
