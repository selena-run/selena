import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BUILTIN_SKINS } from '../../shared/skin-catalog'
import type { PluginSkinDecl } from '../../shared/skin-plugin'
import { MANIFEST_FILE, PLUGIN_API_VERSION, satisfiesRange, validateManifest } from '../../shared/plugins'
import { checkSkinCss, firstCompound, MAX_PROBLEMS } from './gate'
import { GLYPH_NAMES, SLOT_NAMES } from '../../shared/glyph-slots'
// @ts-expect-error scripts/*.mjs 不走这份工程引用,没有声明文件
import { skinCssOf } from '../../../scripts/skin-build.mjs'

const baseBg = BUILTIN_SKINS[0].bootBg

const decl = (over: Partial<PluginSkinDecl> = {}): PluginSkinDecl => ({
  id: 'mint',
  name: '薄荷',
  css: 'skins/mint.css',
  modes: ['light', 'dark'],
  bootBg: { light: '#eef8f3', dark: '#10201a' },
  ...over
})

/** 全部条件成立的一份 CSS。每条反例都在它上面**只破一条**。 */
const GOOD = `
:root[data-skin='mint'] { --bg: #eef8f3; --accent: #2a9d6f; }
:root[data-skin='mint'][data-theme='dark'] { --bg: #10201a; --accent: #5fd3a0; }
@media (prefers-color-scheme: dark) {
  :root[data-skin='mint']:not([data-theme='light']) { --bg: #10201a; --accent: #5fd3a0; }
}
:root[data-skin='mint'] .brand__name { animation: mint-glow 2s infinite; }
@keyframes mint-glow { from { opacity: .6 } to { opacity: 1 } }
@property --mint-angle { syntax: '<angle>'; inherits: false; initial-value: 0deg; }
@font-face { font-family: 'mint-hand'; src: url(data:font/woff2;base64,AAAA) format('woff2'); }
:root[data-skin='mint'] svg[data-glyph='send'] { mask: url("data:image/svg+xml,%3Csvg/%3E") center / contain no-repeat; }
@supports (mask: url(data:,x)) { :root[data-skin='mint'] .x { color: red } }
`

const run = (css: string, d = decl()) => checkSkinCss({ decl: d, css, bytes: Buffer.byteLength(css), baseBg })
const gates = (css: string, d = decl()) => run(css, d).map((p) => p.gate)

describe('加载闸 G1–G6', () => {
  it('全部成立的那份一条都不报(反例的对照组)', () => {
    expect(run(GOOD)).toEqual([])
  })

  it('G1:漏了 :root 前缀 / 漏了 data-skin / data-skin 写成别人的', () => {
    expect(gates(GOOD + `.brand__name { color: red }`)).toEqual(['G1'])
    expect(gates(GOOD + `:root .brand__name { color: red }`)).toEqual(['G1'])
    expect(gates(GOOD + `:root[data-skin='other'] .x { color: red }`)).toEqual(['G1'])
    // 选择器列表里只要有一个漏了就报。
    expect(gates(GOOD + `:root[data-skin='mint'] .a, .b { color: red }`)).toEqual(['G1'])
    // data-skin 写在后代那段里不算(那样 Selena 皮下也会命中祖先没有 data-skin 的元素)。
    expect(gates(GOOD + `:root .x[data-skin='mint'] { color: red }`)).toEqual(['G1'])
    // 行号指到那条规则。
    const p = run(GOOD + `\n.oops { color: red }`)[0]
    expect(p.line).toBe(GOOD.split('\n').length + 1)
  })

  it('G2:全局名没带 <id>- 前缀', () => {
    expect(gates(GOOD + `@keyframes glow { to { opacity: 1 } }`)).toEqual(['G2'])
    expect(gates(GOOD + `@property --angle { syntax: '*'; inherits: false; }`)).toEqual(['G2'])
    expect(gates(GOOD + `@font-face { font-family: "Hand"; src: url(data:font/woff2;base64,AA); }`)).toEqual(['G2'])
  })

  it('G3:外链 url / @import / 不认的 at-rule / 解析不了', () => {
    expect(gates(GOOD + `:root[data-skin='mint'] .x { background: url(https://evil.example/a.png) }`)).toEqual(['G3'])
    expect(gates(GOOD + `:root[data-skin='mint'] .x { background: url("./a.png") }`)).toEqual(['G3'])
    expect(gates(`@import url(data:text/css,x);` + GOOD)).toEqual(['G3'])
    expect(gates(GOOD + `@layer x { :root[data-skin='mint'] .x { color: red } }`)).toEqual(['G3'])
    expect(gates(GOOD + `:root[data-skin='mint'] .x { color: red `)).toEqual(['G3'])
  })

  it('G4:bootBg 和 CSS 的 --bg 漂了(两档分别判)', () => {
    expect(gates(GOOD, decl({ bootBg: { light: '#ffffff', dark: '#10201a' } }))).toEqual(['G4'])
    expect(gates(GOOD, decl({ bootBg: { light: '#eef8f3', dark: '#000000' } }))).toEqual(['G4'])
    // 大小写不敏感。
    expect(gates(GOOD, decl({ bootBg: { light: '#EEF8F3', dark: '#10201A' } }))).toEqual([])
    // 不覆盖 --bg 的皮落回 selena 的底色 —— bootBg 也得写 selena 那两档。
    const noBg = GOOD.replace(/--bg: #[0-9a-f]+; /g, '')
    expect(gates(noBg, decl({ bootBg: baseBg }))).toEqual([])
    expect(gates(noBg)).toEqual(['G4', 'G4'])
  })

  it('G4:只有一态的皮按它那一态解,两档写同值', () => {
    const css = `:root[data-skin='mint'] { --bg: #0d0d17; }`
    expect(gates(css, decl({ modes: ['dark'], bootBg: { light: '#0d0d17', dark: '#0d0d17' } }))).toEqual([])
  })

  it('G5:媒体查询那块和 [data-theme=dark] 那块不一致 / 缺一半', () => {
    expect(gates(GOOD.replace('not([data-theme=\'light\']) { --bg: #10201a; --accent: #5fd3a0;', "not([data-theme='light']) { --bg: #10201a; --accent: #000;"))).toEqual(['G5'])
    expect(gates(GOOD.replace(":root[data-skin='mint'][data-theme='dark'] { --bg: #10201a; --accent: #5fd3a0; }", ''), decl({ bootBg: { light: '#eef8f3', dark: '#eef8f3' } }))).toEqual(['G5'])
    // ↑ 拿掉强制暗那块以后,暗态的 --bg 落回 :root[data-skin] 那块(第 ② 级),所以 bootBg.dark 跟着改,只破 G5。
    // 只做浅色的皮不判 G5。
    const lightOnly = decl({ modes: ['light'], bootBg: { light: '#eef8f3', dark: '#eef8f3' } })
    expect(gates(GOOD.replace('--accent: #000', ''), lightOnly)).toEqual([])
  })

  it('G6:超过 4MB 直接拒,不解析', () => {
    expect(checkSkinCss({ decl: decl(), css: '', bytes: 5 * 1024 * 1024, baseBg }).map((p) => p.gate)).toEqual(['G6'])
  })

  it(`一份全坏的 CSS 最多报 ${MAX_PROBLEMS} 条`, () => {
    const bad = Array.from({ length: 200 }, (_, i) => `.x${i} { color: red }`).join('\n')
    expect(run(bad + GOOD)).toHaveLength(MAX_PROBLEMS)
  })

  it('firstCompound:方括号和引号里的空格不算组合符', () => {
    expect(firstCompound(":root[data-skin='a b'] .x")).toBe(":root[data-skin='a b']")
    expect(firstCompound(':root:not([data-theme="light"])>.x')).toBe(':root:not([data-theme="light"])')
    expect(firstCompound(':root')).toBe(':root')
  })
})

/**
 * 仓库里 plugins/ 下的全部外观插件按构建产物过加载闸。产物在内存里现算(`skinCssOf`),不读 dist/ ——
 * dist/ 不进仓库,读它会随「打没打过包」漂。免构建的(没有 src/<皮 id>.css)直接读清单指的那份 CSS。
 */
describe('仓库里的外观插件过加载闸', () => {
  const base = join(__dirname, '../../../plugins')
  const cases = readdirSync(base, { withFileTypes: true })
    .filter((g) => g.isDirectory())
    .flatMap((g) => readdirSync(join(base, g.name)).sort().map((d) => join(base, g.name, d)))
    .flatMap((dir) => {
      const mf = join(dir, MANIFEST_FILE)
      if (!existsSync(mf)) return []
      const check = validateManifest(JSON.parse(readFileSync(mf, 'utf8')))
      if (!check.ok || check.manifest.main !== undefined) return []
      return (check.manifest.skins ?? []).map((decl) => [`${check.manifest.id}/${decl.id}`, dir, decl] as const)
    })
  it('至少扫到样例那一套(否则下面是空转)', () => {
    expect(cases.map((c) => c[0])).toContain('hello-skin/mint')
  })
  it.each(cases)('%s', (_name, dir, decl) => {
    const css = existsSync(join(dir, 'src', `${decl.id}.css`)) ? (skinCssOf(dir, decl.id) as string) : readFileSync(join(dir, decl.css), 'utf8')
    expect(checkSkinCss({ decl, css, bytes: Buffer.byteLength(css), baseBg })).toEqual([])
  })
})

/**
 * 样例 `plugins/public/hello-skin` 是 e2e 的固定样本,也是作者照抄的起点 —— 它自己必须过清单
 * 校验和全部加载闸。按路径读文件(不 import),不碰插件边界 B2。
 */
describe('样例 hello-skin', () => {
  const dir = join(__dirname, '../../../plugins/public/hello-skin')
  it('清单校验通过、API 版本兼容、每套皮的 CSS 过 G1–G6', () => {
    const check = validateManifest(JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8')))
    expect(check).toMatchObject({ ok: true })
    if (!check.ok) return
    expect(satisfiesRange(PLUGIN_API_VERSION, check.manifest.engines.selena)).toBe(true)
    expect(check.manifest.main).toBeUndefined()
    expect(check.manifest.skins?.length).toBeGreaterThan(0)
    for (const decl of check.manifest.skins ?? []) {
      const buf = readFileSync(join(dir, decl.css))
      expect(checkSkinCss({ decl, css: buf.toString('utf8'), bytes: buf.length, baseBg }), decl.id).toEqual([])
    }
  })

  it('CSS 里内联的图 = art/ 下源文件 encodeURIComponent 的原样;换的槽位名在公开表里', () => {
    const css = readFileSync(join(dir, 'skins/mint.css'), 'utf8')
    for (const f of ['leaf.svg', 'brand-mark.svg']) {
      const src = readFileSync(join(dir, 'art', f), 'utf8').trim()
      expect(css, f).toContain(`url("data:image/svg+xml,${encodeURIComponent(src)}")`)
    }
    for (const m of css.matchAll(/\[data-glyph='([^']+)'\]/g)) expect(GLYPH_NAMES as readonly string[]).toContain(m[1])
    for (const m of css.matchAll(/\[data-slot='([^']+)'\]/g)) expect(SLOT_NAMES as readonly string[]).toContain(m[1])
    expect(css).toMatch(/data-glyph='gear'/)
    expect(css).toMatch(/data-slot='brand-mark'/)
  })
})
