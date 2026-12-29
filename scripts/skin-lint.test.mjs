// scripts/skin-lint.mjs 的判据:作者工具 `npm run skin -- check` 报的每一类,都在这里用写死的小 CSS 钉住。
import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  blankUrls,
  butlerColorTokens,
  butlerReadiness,
  classCoverage,
  coreNameIndex,
  leakOfSkin,
  scanContrast,
  skinClasses,
  unknownSlotNames
} from './skin-lint.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

describe('blankUrls', () => {
  it('data: URL 里的分号整段抹掉,url() 之外不动', () => {
    const css = `.a{background:url("data:image/svg+xml;utf8,<svg a='1;2'/>") no-repeat;color:red}`
    expect(blankUrls(css)).toBe('.a{background:url() no-repeat;color:red}')
  })
})

describe('scanContrast', () => {
  // #777 on #fff = 4.48,差一点不到 4.5
  const BASE = `:root{--bg:#ffffff;--fg:#777777}
:root[data-theme='dark']{--bg:#000000;--fg:#ffffff}
.a{color:var(--fg);background:var(--bg)}`

  it('基座自己不达标 ⇒ 报出来,带上算出来的色号和比值', () => {
    const { findings } = scanContrast({ baseCss: BASE, skinId: 'x', mode: 'light' })
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ sel: '.a', fg: '#777777', bg: '#ffffff', need: 4.5 })
    expect(findings[0].r).toBeCloseTo(4.48, 2)
  })

  it("浅档不收 [data-theme='dark'] 的 token(收了会拿深色的 --bg 去配浅色的字)", () => {
    const base = BASE.replace('--fg:#777777', '--fg:#111111')
    expect(scanContrast({ baseCss: base, skinId: 'x', mode: 'light' }).findings).toHaveLength(0)
  })

  it('皮在根上改 token ⇒ 按皮的值算', () => {
    const skin = `:root[data-skin='x']{--fg:#555555}`
    expect(scanContrast({ baseCss: BASE, skinCss: skin, skinId: 'x', mode: 'light' }).findings).toHaveLength(0)
    // 别的皮的根块不算进来
    expect(scanContrast({ baseCss: BASE, skinCss: skin, skinId: 'y', mode: 'light' }).findings).toHaveLength(1)
  })

  it('皮在使用处覆盖(:root[data-skin] .a)⇒ 剥掉前缀并到 .a 上', () => {
    const skin = `:root[data-skin='x'] .a{color:#000000}`
    expect(scanContrast({ baseCss: BASE, skinCss: skin, skinId: 'x', mode: 'light' }).findings).toHaveLength(0)
  })

  it('深档吃 :root[data-skin][data-theme=dark] 的使用处覆盖', () => {
    const skin = `:root[data-skin='x'][data-theme='dark'] .a{color:#333333}`
    const { findings } = scanContrast({ baseCss: BASE, skinCss: skin, skinId: 'x', mode: 'dark' })
    expect(findings.map((f) => [f.sel, f.fg, f.bg])).toEqual([['.a', '#333333', '#000000']])
  })

  it('规则自己声明的自定义属性压过全局表', () => {
    const base = `:root{--bg:#fff;--fg:#777}\n.a{--fg:#000;color:var(--fg);background:var(--bg)}`
    expect(scanContrast({ baseCss: base, skinId: 'x', mode: 'light' }).findings).toHaveLength(0)
  })

  it('大字只要 3:1', () => {
    const base = `:root{--bg:#fff;--fg:#777}\n.a{color:var(--fg);background:var(--bg);font-size:24px}`
    expect(scanContrast({ baseCss: base, skinId: 'x', mode: 'light' }).findings).toHaveLength(0)
  })

  it('刻痕字照常算,但进 engraved 不进 findings', () => {
    const r = scanContrast({ baseCss: BASE, skinId: 'x', mode: 'light', engravedSel: new Map([['.a', '凹槽']]) })
    expect(r.findings).toHaveLength(0)
    expect(r.engraved.map((e) => [e.sel, e.why])).toEqual([['.a', '凹槽']])
  })

  it('半透明底 / 渐变底 / 解不开的 var() 不猜', () => {
    const base = `:root{--fg:#777}
.a{color:var(--fg);background:rgba(255,255,255,.5)}
.b{color:var(--fg);background:linear-gradient(#fff,#fff)}
.c{color:var(--fg);background:var(--nope)}`
    expect(scanContrast({ baseCss: base, skinId: 'x', mode: 'light' }).findings).toHaveLength(0)
  })
})

describe('butlerColorTokens / butlerReadiness', () => {
  const BASE = `.butler-drawer{
  /* 注释在最前:each() 回调返回 false 会让后面的声明全丢,这一行钉住那次回归 */
  --butler-ink:#123456;
  --butler-gap:4px;
  --butler-glass:var(--panel);
  --butler-ink-soft:var(--butler-ink);
  --butler-edge:color-mix(in srgb, var(--border) 50%, transparent);
}`

  it('只收颜色类:写色值的、转发非抽屉全局 token 的;几何和抽屉内部转发不收', () => {
    expect(butlerColorTokens(BASE)).toEqual(['--butler-edge', '--butler-glass', '--butler-ink'])
  })

  it('全没给 ⇒ 三张清单全满', () => {
    expect(butlerReadiness({ baseCss: BASE, skinCss: '' })).toEqual({
      butlerMissing: ['--butler-edge', '--butler-glass', '--butler-ink'],
      localMissing: ['--fill-1', '--hover', '--border-soft'],
      taskcheckMissing: ['--tc-line', '--tc-hi', '--tc-ok']
    })
  })

  it('局部重定义要写在 .butler-drawer / .taskcheck 的规则里才算;写在根上不算', () => {
    const skin = `:root[data-skin='x']{--butler-ink:#000;--fill-1:#111;--tc-ok:#0f0}
:root[data-skin='x'] .butler-drawer{--butler-glass:#fff;--hover:#222}
@media (prefers-color-scheme: dark){:root[data-skin='x'] .taskcheck{--tc-line:#333}}`
    expect(butlerReadiness({ baseCss: BASE, skinCss: skin })).toEqual({
      butlerMissing: ['--butler-edge'],
      localMissing: ['--fill-1', '--border-soft'],
      taskcheckMissing: ['--tc-hi', '--tc-ok']
    })
  })
})

describe('skinClasses / classCoverage', () => {
  it('只取选择器里的类名;属性值里的点、声明里的 .5s 不算', () => {
    const css = `:root[data-skin='a.b'] .foo:hover > .bar__x, :is(.baz, .qux){transition:all .5s}`
    expect(skinClasses(css)).toEqual(['foo', 'bar__x', 'baz', 'qux'])
  })

  it('核心里有词、或有模板前缀、或是第三方生成的 ⇒ 不算缺', () => {
    const index = { words: new Set(['foo']), prefixes: new Set(['tv-sect--']) }
    const css = `.foo{} .tv-sect--warn{} .tv-sect--{} .task-list-item{} .gone{}`
    expect(classCoverage(css, index).missing).toEqual(['tv-sect--', 'gone'])
  })

  it('真核心:几个稳定在用的类名都在索引里', () => {
    const index = coreNameIndex(ROOT)
    const { missing } = classCoverage(`.titlebar{} .butler-drawer{} .taskcheck{} .settings__title{}`, index)
    expect(missing).toEqual([])
  })
})

describe('unknownSlotNames', () => {
  it('名字表外的 glyph / slot 名报出来;注释和 url() 里的不算', () => {
    const css = `/* [data-glyph='nope-in-comment'] */
[data-glyph='search']{} [data-glyph="serach"]{} [data-slot=brand-mark]{} [data-slot='brand-mrak']{}
.x{background:url("data:,[data-glyph='in-url']")}`
    expect(unknownSlotNames(css, { glyphs: ['search'], slots: ['brand-mark'] })).toEqual(['data-glyph=serach', 'data-slot=brand-mrak'])
  })
})

describe('leakOfSkin', () => {
  it('使用处的字面色算,token 定义里的不算;按选择器聚', () => {
    const css = `:root[data-skin='x']{--accent:#123456}
:root[data-skin='x'] .a{color:#ff0000;border-color:#00ff00}
:root[data-skin='x'] .b{color:var(--accent)}`
    const color = leakOfSkin(css).find((r) => r.key === 'color')
    expect(color.count).toBe(2)
    expect(color.top).toEqual([[":root[data-skin='x'] .a", 2]])
  })
})
