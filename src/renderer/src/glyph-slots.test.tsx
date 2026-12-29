// @vitest-environment jsdom
//
// 图形槽位(皮肤插件化第 3 期)的围栏。`shared/glyph-slots.ts` 是插件皮的公开 API,
// 这里钉住"表上写的"和"界面上真有的"是同一套:
//  ① 每个 `Icon*` 组件的根 `<svg>` 都带 `data-glyph`(静态扫全部渲染层源码,局部组件也算)。
//     漏一枚的后果是插件皮换不到它,不报错 —— 只能在这儿拦。
//  ② 扫出来的名字集合 = GLYPH_NAMES,不多不少;同一个名字只被一个组件占。
//  ③ barrel 和 ui-shared 导出的那批真渲一遍(SSR):落到 DOM 上的就是表里的名字,变体属性形状对。
//  ④ 品牌槽位:SelenaMark / BrandVine / BrandCoin / Avatar 的主图带 data-slot,名字在 SLOT_NAMES 里。
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { GLYPH_NAMES, GLYPH_VARIANTS, SLOT_NAMES } from '../../shared/glyph-slots'
import { PANEL_IDS } from '../../shared/panels'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const G = (await import('./glyphs')) as unknown as Record<string, ComponentType<Record<string, unknown>>>
const U = (await import('./ui-shared')) as unknown as Record<string, ComponentType<Record<string, unknown>>>
const { Avatar } = await import('./butler-avatar')

const SRC = __dirname

function walk(dir: string): string[] {
  const out: string[] = []
  for (const f of readdirSync(dir)) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (/\.tsx$/.test(f) && !/\.test\.tsx$/.test(f)) out.push(p)
  }
  return out
}

/** 每个 `function IconXxx(` 的函数体(到下一个顶层声明为止)。 */
function iconBodies(): { file: string; name: string; body: string }[] {
  const out: { file: string; name: string; body: string }[] = []
  for (const file of walk(SRC)) {
    const text = readFileSync(file, 'utf8')
    const re = /^(?:export )?function (Icon[A-Za-z0-9]*)\b/gm
    const hits = [...text.matchAll(re)]
    for (const h of hits) {
      const start = h.index ?? 0
      const rest = text.slice(start + h[0].length)
      const next = rest.search(/^(?:export )?(?:function|const|let|type|interface|class) /m)
      out.push({ file: relative(SRC, file), name: h[1], body: next < 0 ? rest : rest.slice(0, next) })
    }
  }
  return out
}

describe('图形槽位 data-glyph', () => {
  const bodies = iconBodies()

  it('① 每个 Icon* 的根 svg 都带名字(转手给另一个 Icon* 的包装组件除外)', () => {
    const bad: string[] = []
    for (const { file, name, body } of bodies) {
      const root = body.match(/<(Svg|svg|Icon[A-Za-z]*)\b[^>]*/)
      if (!root) {
        bad.push(`${file} ${name}: 找不到根元素`)
        continue
      }
      if (root[1].startsWith('Icon')) continue // IconPanelRight → <IconPanel …>,名字在被包的那枚上
      const attr = root[1] === 'Svg' ? 'glyph' : 'data-glyph'
      if (!new RegExp(`\\b${attr}=`).test(root[0])) bad.push(`${file} ${name}: 根 <${root[1]}> 没有 ${attr}`)
    }
    expect(bad).toEqual([])
    expect(bodies.length).toBeGreaterThan(90) // 扫描器自己别静默扫空
  })

  it('② 扫出来的名字 = GLYPH_NAMES,一个名字只归一个组件', () => {
    const seen = new Map<string, string>()
    const dup: string[] = []
    const add = (n: string, who: string): void => {
      const prev = seen.get(n)
      if (prev && prev !== who) dup.push(`${n}: ${prev} / ${who}`)
      seen.set(n, who)
    }
    for (const { file, name, body } of bodies) {
      for (const m of body.matchAll(/\b(?:data-glyph|glyph)=(?:"([a-z0-9-]+)"|\{`panel-\$\{side\}`\})/g)) {
        if (m[1]) add(m[1], `${file} ${name}`)
        else for (const s of ['left', 'right', 'bottom', 'top']) add(`panel-${s}`, `${file} ${name}`)
      }
    }
    expect(dup).toEqual([])
    expect([...seen.keys()].sort()).toEqual([...GLYPH_NAMES].sort())
    expect(new Set(GLYPH_NAMES).size).toBe(GLYPH_NAMES.length)
  })

  it('③ 真渲:落到 DOM 上的名字在表里,变体只出现在登记过的槽位上', () => {
    const props = (name: string): Record<string, unknown> =>
      /^IconPanel/.test(name) ? { filled: true } : /Cartridge/.test(name) ? { open: true } : {}
    const got: Record<string, { glyph: string | null; variant: string | null }> = {}
    const read = (html: string): { glyph: string | null; variant: string | null } => {
      const host = document.createElement('div')
      host.innerHTML = html
      const svg = host.querySelector('svg')
      return { glyph: svg?.getAttribute('data-glyph') ?? null, variant: svg?.getAttribute('data-glyph-variant') ?? null }
    }
    for (const [name, C] of Object.entries(G)) {
      if (!name.startsWith('Icon')) continue
      got[name] = read(renderToStaticMarkup(createElement(C, props(name))))
    }
    for (const name of ['IconCopy', 'IconCheck', 'IconPanelBottom', 'IconPanelTop']) {
      got[name] = read(renderToStaticMarkup(createElement(U[name], props(name))))
    }
    const open = Object.fromEntries(PANEL_IDS.map((p, i) => [p, i % 2 === 0]))
    got.IconLayout = read(renderToStaticMarkup(createElement(U.IconLayout, { open })))

    const bad: string[] = []
    for (const [name, { glyph, variant }] of Object.entries(got)) {
      if (!glyph || !(GLYPH_NAMES as readonly string[]).includes(glyph)) bad.push(`${name}: data-glyph=${glyph}`)
      else if (variant && !(glyph in GLYPH_VARIANTS)) bad.push(`${name}: ${glyph} 没登记变体却带了 ${variant}`)
    }
    expect(bad).toEqual([])
    expect(got.IconPanelLeft).toEqual({ glyph: 'panel-left', variant: 'filled' })
    expect(got.IconCartridgeGlyph).toEqual({ glyph: 'cartridge', variant: 'open' })
    expect(got.IconLayout.variant).toBe(PANEL_IDS.filter((_, i) => i % 2 === 0).join(' '))
    // 关着的面板 / 全关的布局:不带变体属性(而不是带个空串 —— `~=` 选不中空串,但属性在就会让 [data-glyph-variant] 误中)
    const closed = read(renderToStaticMarkup(createElement(G.IconPanelLeft, { filled: false })))
    expect(closed).toEqual({ glyph: 'panel-left', variant: null })
    const none = read(renderToStaticMarkup(createElement(U.IconLayout, { open: Object.fromEntries(PANEL_IDS.map((p) => [p, false])) })))
    expect(none).toEqual({ glyph: 'layout', variant: null })
  })
})

describe('品牌槽位 data-slot', () => {
  const slots = (html: string): string[] => [...html.matchAll(/data-slot="([a-z-]+)"/g)].map((m) => m[1])

  it('④ 每个主图恰好一个槽位,名字在 SLOT_NAMES 里', () => {
    expect(slots(renderToStaticMarkup(createElement(G.SelenaMark)))).toEqual(['brand-mark'])
    expect(slots(renderToStaticMarkup(createElement(G.BrandVine)))).toEqual(['brand-vine'])
    expect(slots(renderToStaticMarkup(createElement(G.BrandCoin)))).toEqual(['brand-coin'])
    const av = renderToStaticMarkup(createElement(Avatar, { avatar: { kind: 'preset', id: 'crescent' } }))
    expect(slots(av)).toEqual(['butler-avatar'])
    expect(av).toContain('data-slot-variant="panel"')
    const launcher = renderToStaticMarkup(createElement(Avatar, { avatar: { kind: 'preset', id: 'crescent' }, site: 'launcher' }))
    expect(launcher).toContain('data-slot-variant="launcher"')
    // 头像设置器的候选磁贴画的是"这张图本身",不进槽位(否则皮一换,一排磁贴全成同一张)
    const tile = renderToStaticMarkup(createElement(Avatar, { avatar: { kind: 'preset', id: 'crescent' }, site: 'picker' }))
    expect(slots(tile)).toEqual([])
    expect([...SLOT_NAMES].sort()).toEqual(['brand-coin', 'brand-mark', 'brand-vine', 'butler-avatar'])
  })
})
