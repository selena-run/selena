// @vitest-environment jsdom
//
// glyphs.tsx 拆成 barrel + glyphs/*.tsx(A6,2026-10-31)之后的围栏。钉三件事:
//  ① barrel 的导出名清单**一个不多一个不少** —— 外面 17 个文件都从 `./glyphs` 拿,
//     子文件里画好了却忘了登记 re-export,typecheck 只会在第一个用它的地方才红;
//     反过来多导出了内部零件(SelenaMarkPixel / pxDisc 这类)就是把实现细节摆上货架。
//  ② 每一枚都真渲得出一颗 `<svg>`(SSR,不靠排版)—— 搬家时漏了一个 import 的话
//     typecheck 会拦,但 `Multi`/`Svg` 这种"拿错了同名东西"只有真渲才看得见。
//  ③ 子文件的组件写法必须是行首 `function Xxx(` —— e2e 的 PI1/DI1 按 `\nfunction Xxx(`
//     切段静态扫像素版/倒影版,改成 `export function` 那一枚会**静默**从扫描里消失
//     (missing 恒为空 = 一片绿)。
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// 桥必须先立:glyphs → ui-shared 在模块顶层读 window.api.platform(同 mermaid-viewer.test.tsx)。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const G = (await import('./glyphs')) as unknown as Record<string, ComponentType<Record<string, unknown>>>

// 拆分前(HEAD d09caef2 那份单文件)的导出名,按字母序。改这张表 = 有意增删图标,要连着改调用点。
// 2026-12-21 皮肤插件化第 4 期:BrandCoinPixel → BrandCoin(只剩一个空的槽位,画什么由外观插件定)。
const EXPECTED = [
  'BrandCoin', 'BrandVine', 'IconArrowDownGlyph', 'IconArrowRightGlyph', 'IconArrowUpGlyph', 'IconBell',
  'IconBgCheckerGlyph', 'IconBgDarkGlyph', 'IconBgLightGlyph', 'IconBranchGlyph',
  'IconCaretDownGlyph', 'IconCartridgeGlyph', 'IconChatGlyph', 'IconCheckGlyph', 'IconStampGlyph',
  'IconClockGlyph', 'IconCode', 'IconCodeGlyph', 'IconContrastGlyph', 'IconDiffGlyph', 'IconDocGlyph',
  'IconDotsGlyph', 'IconDumbbell', 'IconEditModeGlyph', 'IconEyeGlyph', 'IconFetchGlyph', 'IconFileGlyph',
  'IconFitHeightGlyph', 'IconFitWholeGlyph', 'IconFitWidthGlyph', 'IconFlame', 'IconFolderGlyph', 'IconGear', 'IconGift',
  'IconGlobeGlyph', 'IconGrow', 'IconHand', 'IconHistoryGlyph', 'IconImageGlyph', 'IconInfo', 'IconKeyGlyph',
  'IconKeyboardGlyph', 'IconLayersGlyph', 'IconListGlyph', 'IconMemoryGlyph', 'IconMic', 'IconMinus',
  'IconMonitor', 'IconMoto', 'IconPanelLeft', 'IconPanelRight', 'IconPencilGlyph', 'IconPhone', 'IconPlan', 'IconPlayGlyph',
  'IconPlug', 'IconPlus', 'IconPopoutGlyph', 'IconPullGlyph', 'IconPushGlyph', 'IconRefreshDoubleGlyph', 'IconRefreshGlyph',
  'IconRocketGlyph',
  'IconSaveGlyph', 'IconSearchGlyph', 'IconShrink', 'IconSmoothGlyph', 'IconStairsGlyph', 'IconStopGlyph', 'IconTasks',
  'IconStopwatchGlyph', 'IconSunGlyph', 'IconTablet', 'IconTokens', 'IconTreeGlyph',
  'IconVideoGlyph', 'IconWarnGlyph', 'IconXGlyph', 'IconZap', 'IconZoomInGlyph',
  'SelenaMark'
]

const DIR = join(__dirname, 'glyphs')
const SUBFILES = readdirSync(DIR).filter((f) => f.endsWith('.tsx'))

describe('glyphs barrel', () => {
  it('① 导出名清单与拆分前逐个一致(81 个;2026-12-21 加了 IconRefreshDoubleGlyph,12-29 加了 IconRocketGlyph)', () => {
    expect(Object.keys(G).sort()).toEqual([...EXPECTED].sort())
    expect(EXPECTED).toHaveLength(81)
  })

  it('② 每一枚都渲得出一颗 svg', () => {
    for (const [name, C] of Object.entries(G)) {
      // 面板开合那两枚要 filled;卡带要 open —— 其余吃默认 props
      const props = /^IconPanel/.test(name) ? { filled: true } : /Cartridge/.test(name) ? { open: false } : {}
      const html = renderToStaticMarkup(createElement(C, props))
      expect(html, name).toMatch(/^<svg[\s>]/)
    }
  })
})

describe('手账马克笔底(S2′:Multi 的 .glyph--mk + barrel 的 TONE 表)', () => {
  const render = (name: string): string => {
    const props = /^IconPanel/.test(name) ? { filled: true } : /Cartridge/.test(name) ? { open: false } : {}
    return renderToStaticMarkup(createElement(G[name], props))
  }
  const BRAND = new Set(['SelenaMark', 'BrandVine', 'BrandCoin']) // 品牌槽位不走 Multi,外观插件整张换图
  // 卡带是项目标签的备用图标(.ptabs__ico-alt),核心里默认藏着,不走 Multi
  const PIXEL_ONLY = new Set(['IconCartridgeGlyph'])

  it('每枚 Icon* 恰好一层底,而且垫在矢量组前面(DOM 在前 = 画在下面)', () => {
    const bad: string[] = []
    for (const name of Object.keys(G)) {
      if (BRAND.has(name) || PIXEL_ONLY.has(name)) continue
      const html = render(name)
      const n = html.match(/class="glyph--mk"/g)?.length ?? 0
      if (n !== 1) bad.push(`${name}: ${n} 层`)
      else if (html.indexOf('glyph--mk') > html.indexOf('glyph--v')) bad.push(`${name}: 底层在矢量组后面`)
    }
    expect(bad).toEqual([])
  })

  it('语义色:表里登记的落成 data-tone,没登记的不带(= CSS 默认桃色)', () => {
    const tone = (name: string): string | undefined => render(name).match(/class="glyph--mk" data-tone="(\w+)"/)?.[1]
    expect(tone('IconWarnGlyph')).toBe('butter')
    expect(tone('IconStopGlyph')).toBe('rose')
    expect(tone('IconCheckGlyph')).toBe('mint')
    expect(tone('IconPushGlyph')).toBe('cyan')
    expect(tone('IconDocGlyph')).toBe('lav')
    expect(tone('IconGear')).toBeUndefined()
    // 判据自检:五种色都真出现过,而且不是全员都上了色(表名拼错会让那一枚静默回落桃色)
    const all = Object.keys(G).filter((n) => !BRAND.has(n) && !PIXEL_ONLY.has(n)).map(tone)
    expect(new Set(all.filter(Boolean))).toEqual(new Set(['lav', 'butter', 'mint', 'cyan', 'rose']))
    expect(all.filter((t) => !t).length).toBeGreaterThan(10)
  })
})

describe('glyphs/*.tsx 子文件', () => {
  it('③ 组件一律行首 `function Xxx(`,没有 `export function`(PI1/DI1 靠前者切段)', () => {
    expect(SUBFILES.length).toBeGreaterThan(0)
    for (const f of SUBFILES) {
      const src = readFileSync(join(DIR, f), 'utf8')
      expect(src, f).not.toMatch(/^export (default )?function /m)
      expect(src, f).toMatch(/\nfunction [A-Za-z]/)
    }
  })

  it('③ 子文件里每个 Icon* 组件都经 barrel 导出了(画了却没登记 = 外面拿不到)', () => {
    const unexported: string[] = []
    for (const f of SUBFILES) {
      const src = readFileSync(join(DIR, f), 'utf8')
      for (const m of src.matchAll(/^function (Icon[A-Za-z0-9]*)\(/gm)) if (!(m[1] in G)) unexported.push(`${m[1]}(${f})`)
    }
    expect(unexported).toEqual([])
  })
})
