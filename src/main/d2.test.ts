// @vitest-environment jsdom
//
// D2 管线:**真引擎**(@terrastruct/d2 的 worker + wasm,不 mock)+ 输出整理 + IPC 入口收窄,
// 再把真输出喂给渲染层的 DOMPurify,看消毒之后手绘纹理 / 箭头 / 遮罩还在不在 ——
// 「主进程整理」和「渲染层消毒」各自单测都绿、拼起来纹理没了,只有这样串起来才看得见。
// jsdom 环境只是为了 DOMPurify;worker_threads 照样是 Node 的。

import { describe, it, expect, vi, afterAll, afterEach } from 'vitest'

const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => handlers.set(ch, fn)
  },
  app: { getAppPath: () => process.cwd() }
}))
const render = vi.hoisted(() => ({
  spy: null as null | ((...a: unknown[]) => unknown)
}))
vi.mock('./d2', async (orig) => {
  const m = await orig<typeof import('./d2')>()
  return {
    ...m,
    renderD2: (...a: Parameters<typeof m.renderD2>) => (render.spy ? render.spy(...a) : m.renderD2(...a))
  }
})

import { D2 } from '@terrastruct/d2'
import { D2_MAX, d2ErrMsg, disposeD2ForTest, layoutFor, renderD2, tidyD2Svg } from './d2'
import { DIAGRAM_RULE } from './agent-system-prompt'
import { registerDiagramHandlers } from './diagram-ipc'
import { CH } from '../shared/api/channels'
import DOMPurify from 'dompurify'
import { D2_SANITIZE, d2AttrHook, dropD2Image } from '../shared/diagram-sanitize'
import { inlineD2Icons, resetD2IconCacheForTest } from './d2-icons'

afterAll(() => disposeD2ForTest())

// node 那份 tsconfig 不带 DOM 类型(main 进程本来就没有),jsdom 给的全局在这里按结构取。
type El = { getAttribute(n: string): string | null; textContent: string | null }
type Dom = {
  window: Parameters<typeof DOMPurify>[0]
  DOMParser: new () => { parseFromString(s: string, t: string): { querySelectorAll(q: string): ArrayLike<El> & Iterable<El> } }
}
const dom = globalThis as unknown as Dom

/** 渲染层 diagram-blocks.ts 的 sanitizeDiagramSvg(…, 'd2') 就是这几句(配置 + 钩子同源)。 */
const purify = DOMPurify(dom.window)
purify.addHook('uponSanitizeAttribute', d2AttrHook)
purify.addHook('afterSanitizeAttributes', dropD2Image)
const sanitizeDiagramSvg = (svg: string): string => purify.sanitize(svg, D2_SANITIZE)

const ARCH = 'web: 前端 {\n  ui: 页面\n}\napi: 网关\ndb: 库 {shape: cylinder}\nweb.ui -> api: 调用\napi -> db\n'
const LIGHT = { sketch: false, dark: false }

describe('renderD2(真引擎)', () => {
  it('画出 <svg>,中文原样在里面,自带的 <style>(内嵌字体 + 主题色规则)剥干净', async () => {
    const r = await renderD2(ARCH, LIGHT)
    expect(r.err).toBeUndefined()
    expect(r.svg).toMatch(/^<svg[\s>]/)
    for (const t of ['前端', '页面', '网关', '调用']) expect(r.svg).toContain(t)
    expect(r.svg).not.toContain('<style')
    expect(r.svg).not.toContain('@font-face')
    expect(r.svg).not.toContain('<?xml')
  })

  it('主题色元素带着类名(styles.css 靠它接管配色);作者写的颜色不带类名', async () => {
    const r = await renderD2('a: 甲\nb: 乙 {style.fill: "#ff0000"}\na -> b', LIGHT)
    expect(r.svg).toMatch(/class="[^"]*\bfill-B6\b/)
    expect(r.svg).toMatch(/class="[^"]*\bstroke-B1\b/)
    expect(r.svg).toMatch(/class="[^"]*\bfill-N1\b/)
    const red = r.svg!.match(/<rect\b[^>]*fill="#ff0000"[^>]*>/)?.[0] ?? ''
    expect(red).not.toBe('')
    expect(red).not.toMatch(/\bfill-[A-Z]/)
  })

  it('手绘:纹理层的 fill / 混合模式从 <style> 救回到元素上;浅底亮纹 darken,深底只用暗纹', async () => {
    const light = await renderD2(ARCH, { sketch: true, dark: false })
    const ov = light.svg!.match(/<rect\b[^>]*sketch-overlay-[^>]*>/g) ?? []
    expect(ov.length).toBeGreaterThan(0)
    for (const el of ov) expect(el).toMatch(/fill="url\(#streaks-bright-d2-\d+\)" style="mix-blend-mode:darken"/)

    const dark = await renderD2(ARCH, { sketch: true, dark: true })
    const ovd = dark.svg!.match(/<rect\b[^>]*sketch-overlay-[^>]*>/g) ?? []
    expect(ovd.length).toBeGreaterThan(0)
    // 深底时 D2 按各槽位底色深浅挑 dark / darker 两档纹理(混合模式也跟着变),但绝不会是亮纹。
    for (const el of ovd) expect(el).toMatch(/fill="url\(#streaks-dark(er)?-d2-\d+\)" style="mix-blend-mode:[a-z-]+"/)
    expect(dark.svg).not.toContain('streaks-bright')
  })

  it('不手绘就没有纹理层', async () => {
    const r = await renderD2(ARCH, LIGHT)
    expect(r.svg).not.toContain('sketch-overlay')
    expect(r.svg).not.toContain('<pattern')
  })

  it('语法错:不抛,给一行带行列号的原文', async () => {
    const r = await renderD2('a ->', LIGHT)
    expect(r.svg).toBeUndefined()
    expect(r.err).toMatch(/^第 1 行第 \d+ 列:/)
    expect(r.err).toContain('connection missing destination')
  })

  it('D2 自己拒掉的东西:javascript: 链接、读文件的导入', async () => {
    expect((await renderD2('a: x {link: "javascript:alert(1)"}', LIGHT)).err).toMatch(/unsafe URL/i)
    expect((await renderD2('...@/etc/passwd', LIGHT)).err).toBeTruthy()
  })

  it('超时:返回 err,卡住的 worker 扔掉,下一张图照常画(新 worker)', async () => {
    const dispose = vi.spyOn(D2.prototype, 'dispose')
    const spy = vi.spyOn(D2.prototype, 'renderSVG').mockReturnValueOnce(new Promise<string>(() => {}))
    try {
      const r = await renderD2('a -> b', LIGHT, 50)
      expect(r.err).toMatch(/超时/)
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(dispose.mock.contexts[0]).toBe(spy.mock.contexts[0])
      const again = await renderD2('a -> b', LIGHT)
      expect(again.svg).toMatch(/^<svg/)
      // 第二张图落在另一个实例上 —— 卡住的那个不再被用(它手里的请求永远不会回来)
      expect(spy.mock.contexts[1]).not.toBe(spy.mock.contexts[0])
    } finally {
      spy.mockRestore()
      dispose.mockRestore()
    }
  })
})

describe('排版:默认 ELK 直角折线', () => {
  // 一条线两头错开,dagre 必画曲线、ELK 必画折线。
  const SRC = 'a -> b\na -> c\na -> d\n'
  /** 连线里横竖都跨出 12px 以上的曲线段数;ELK 拐角的圆角只有 10px,不算。 */
  const curves = (svg: string): number => {
    let n = 0
    const lines = [...svg.matchAll(/<path d="([^"]+)"[^>]*class="connection/g)]
    expect(lines.length).toBe(3)
    for (const [, d] of lines) {
      let x = 0
      let y = 0
      for (const [, cmd, args] of d.matchAll(/([MLCS])\s*([-\d. ,]+)/g)) {
        const v = args.trim().split(/[ ,]+/).map(Number)
        const [nx, ny] = v.slice(-2)
        if ('CS'.includes(cmd) && Math.abs(nx - x) > 12 && Math.abs(ny - y) > 12) n++
        x = nx
        y = ny
      }
    }
    return n
  }

  it('什么都不写:没有弯线;源码里写了 dagre:照他的,是弯的', async () => {
    expect(curves((await renderD2(SRC, LIGHT)).svg!)).toBe(0)
    const own = await renderD2('vars: {d2-config: {layout-engine: dagre}}\n' + SRC, LIGHT)
    expect(curves(own.svg!)).toBeGreaterThan(0)
  })

  it('layoutFor:源码提到 layout-engine 就不传', () => {
    expect(layoutFor(SRC)).toBe('elk')
    expect(layoutFor('vars: {\n  d2-config: {\n    layout-engine: elk\n  }\n}')).toBeUndefined()
  })

  it('提示词里教的那行容器写法真能用:标题挪到左上,叶子不受影响', async () => {
    const line = DIAGRAM_RULE.match(/`(\*\*: \{&leaf: false;[^`]+\})`/)?.[1]
    expect(line).toBeTruthy()
    const body = 'box: 容器 {a: 甲叶子; b: 乙叶子; c: 丙叶子}\n'
    const x = (svg: string, t: string): number => Number(svg.match(new RegExp(`<text x="([\\d.]+)"[^>]*>${t}<`))?.[1])
    const plain = (await renderD2(body, LIGHT)).svg!
    const styled = (await renderD2(line + '\n' + body, LIGHT)).svg!
    expect(x(styled, '容器')).toBeLessThan(x(plain, '容器') - 50)
    expect(x(styled, '甲叶子')).toBe(x(plain, '甲叶子'))
  })
})

describe('真输出 → 渲染层消毒(串起来)', () => {
  it('普通图:箭头 marker、连线 mask 都还在', async () => {
    const out = sanitizeDiagramSvg((await renderD2(ARCH, LIGHT)).svg!)
    expect(out).toMatch(/<marker\b/)
    expect(out).toMatch(/marker-end="url\(#mk-d2-/)
    expect(out).toMatch(/<mask\b/)
    expect(out).toMatch(/mask="url\(#d2-/)
    expect(out).toMatch(/class="[^"]*\bfill-B6\b/)
  })

  it('手绘图:<pattern> 和纹理层的 fill=url() 都还在', async () => {
    const out = sanitizeDiagramSvg((await renderD2(ARCH, { sketch: true, dark: false })).svg!)
    expect(out).toMatch(/<pattern\b[^>]*id="streaks-bright-d2-/)
    expect(out).toMatch(/<pattern\b[^>]*>\s*<path\b/)
    expect(out).toMatch(/fill="url\(#streaks-bright-d2-\d+\)"/)
  })

  it('作者填了色的手绘图:纹理路径是 <use> 引用的,展开之后消毒完 pattern 里仍有图形', async () => {
    const raw = (
      await renderD2('a: 甲 {style.fill: "#ff0000"}\nb: 乙\na -> b', {
        sketch: true,
        dark: false
      })
    ).svg!
    expect(raw).not.toMatch(/<use\b/)
    const out = sanitizeDiagramSvg(raw)
    const pats = out.match(/<pattern\b[\s\S]*?<\/pattern>/g) ?? []
    expect(pats.length).toBeGreaterThan(1)
    for (const p of pats) expect(p).toMatch(/<path\b[^>]*\bd="M/)
  })
})

describe('link: / icon:(真引擎 → 整理 → 消毒)', () => {
  const LINKS =
    'a: 外部 {link: https://example.com/x?y=1&z=2; tooltip: 也有提示}\n' +
    'b: 相对 {link: ./docs/arch.md}\n' +
    'c: 板 {link: layers.detail}\n' +
    'e: 只有提示 {tooltip: 说明}\n' +
    'layers: { detail: { x -> y } }\n'

  it('http(s) / 相对路径的 <a> 留着且 href 原样;指向内部板的 <a> 拆掉、形状和字还在', async () => {
    const out = sanitizeDiagramSvg((await renderD2(LINKS, LIGHT)).svg!)
    const doc = new dom.DOMParser().parseFromString(out, 'image/svg+xml')
    const hrefs = [...doc.querySelectorAll('a')].map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual(['https://example.com/x?y=1&z=2', './docs/arch.md'])
    expect(out).not.toContain('root.layers')
    expect(out).toContain('>板</text>')
    // 能点的那两个,字在 <a> 里(CSS 下划线靠这个)
    expect([...doc.querySelectorAll('a text')].map((t) => t.textContent)).toEqual(['外部', '相对'])
  })

  it('链接角标删光,tooltip 角标(带 <title>)留着', async () => {
    const raw = (await renderD2(LINKS, LIGHT)).svg!
    expect(raw).not.toMatch(/class="appendix-icon"><svg/)
    const tips = raw.match(/class="appendix-icon"><title>([^<]*)<\/title>/g) ?? []
    expect(tips.length).toBe(2)
    const out = sanitizeDiagramSvg(raw)
    // (D2 另在形状自己的组里也放一份 <title>,所以只数角标上的)
    expect(out.match(/class="appendix-icon"><title>/g)?.length).toBe(2)
  })

  it('手绘也一样(角标结构不随手绘变)', async () => {
    const raw = (await renderD2(LINKS, { sketch: true, dark: false })).svg!
    expect(raw).not.toMatch(/class="appendix-icon"><svg/)
    expect(raw.match(/class="appendix-icon"><title>/g)?.length).toBe(2)
  })

  it('icon:没内联的远程 <image> 消毒后整个没了;内联成 data URI 的留着', async () => {
    const SRC = 'a: 库 {icon: https://icons.terrastruct.com/dev%2Fdocker.svg}\nb: {shape: image; icon: https://evil.com/x.svg}'
    const raw = (await renderD2(SRC, LIGHT)).svg!
    expect(raw.match(/<image\b/g)?.length).toBe(2)
    expect(sanitizeDiagramSvg(raw)).not.toMatch(/<image\b/)

    resetD2IconCacheForTest()
    const fetchImpl = async () => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/svg+xml' } })
    const { svg, missing } = await inlineD2Icons(raw, { fetchImpl, cacheDir: null })
    expect(missing).toBe(0)
    const out = sanitizeDiagramSvg(svg)
    const imgs = out.match(/<image\b[^>]*>/g) ?? []
    expect(imgs.length).toBe(1)
    expect(imgs[0]).toMatch(/href="data:image\/svg\+xml;base64,/)
    expect(out).not.toContain('evil.com')
  })
})

describe('tidyD2Svg', () => {
  const raw =
    '<?xml version="1.0"?><svg><style>.x{}</style><!-- c --><defs><path id="sp" d="M0 0L1 1" fill-rule="evenodd" />' +
    '<pattern id="pb"><use href="#sp" xlink:href="#sp" fill="rgba(0, 0, 0, 0.1)" /></pattern></defs>' +
    '<style>.sketch-overlay-B6{fill:url(#pb);mix-blend-mode:darken}</style>' +
    '<rect width="5" class=" sketch-overlay-B6" /><rect class="sketch-overlay-Q9" /></svg>'

  it('剥 xml 头 / 注释 / 全部 <style>', () => {
    const out = tidyD2Svg(raw)
    expect(out).not.toMatch(/<\?xml|<!--|<style/)
  })

  it('纹理规则写回元素;规则里没有的类名不动', () => {
    const out = tidyD2Svg(raw)
    expect(out).toContain('<rect width="5" fill="url(#pb)" style="mix-blend-mode:darken" class=" sketch-overlay-B6" />')
    expect(out).toContain('<rect class="sketch-overlay-Q9" />')
  })

  it('<use href="#路径"> 展开成那条路径(带上 use 自己的 fill),不认识的 use 原样留', () => {
    const out = tidyD2Svg(raw + '<use href="#nope" />')
    expect(out).toContain('<path d="M0 0L1 1" fill-rule="evenodd" fill="rgba(0, 0, 0, 0.1)" />')
    expect(out).not.toContain('href="#sp"')
    expect(out).toContain('<use href="#nope" />')
  })
})

describe('d2ErrMsg', () => {
  it('JSON 数组取第一条 errmsg;不是 JSON 原样给第一行', () => {
    expect(d2ErrMsg(new Error('[{"range":"x","errmsg":"index:3:7: bad"}]'))).toBe('第 3 行第 7 列:bad')
    expect(d2ErrMsg(new Error('boom\nstack'))).toBe('boom')
  })
})

describe('IPC 入口', () => {
  registerDiagramHandlers()
  afterEach(() => {
    vi.unstubAllGlobals()
    resetD2IconCacheForTest()
  })
  const call = (...a: unknown[]) =>
    handlers.get(CH.diagram.d2)!({}, ...a) as Promise<{
      svg?: string
      err?: string
    }>

  it('空 / 非字符串 / 超长:不进引擎', async () => {
    const seen: unknown[] = []
    render.spy = (...a) => (seen.push(a), { svg: '<svg/>' })
    expect((await call('  ', {})).err).toBe('空的')
    expect((await call(42, {})).err).toBe('空的')
    expect((await call('a'.repeat(D2_MAX + 1), {})).err).toMatch(/太长了/)
    expect((await call('a'.repeat(D2_MAX), {})).svg).toBe('<svg/>')
    expect(seen.length).toBe(1)
    render.spy = null
  })

  it('opts 只认两个真布尔,别的一律 false', async () => {
    const seen: unknown[] = []
    render.spy = (...a) => (seen.push(a[1]), { svg: '<svg/>' })
    await call('a', { sketch: true, dark: true, themeID: 3, layout: 'elk' })
    await call('a', { sketch: 'true', dark: 1 })
    await call('a', null)
    expect(seen).toEqual([
      { sketch: true, dark: true },
      { sketch: false, dark: false },
      { sketch: false, dark: false }
    ])
    render.spy = null
  })

  it('图标:白名单内的经全局 fetch 取回内联;取不到时回 iconsMissing,svg 照给', async () => {
    const SRC = 'a: 库 {icon: https://icons.terrastruct.com/dev%2Fdocker.svg}'
    const seen: string[] = []
    vi.stubGlobal('fetch', async (u: string) => {
      seen.push(u)
      return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/svg+xml' } })
    })
    const ok = (await call(SRC, {})) as { svg?: string; iconsMissing?: number }
    expect(seen).toEqual(['https://icons.terrastruct.com/dev%2Fdocker.svg'])
    expect(ok.svg).toMatch(/<image\b[^>]*href="data:image\/svg\+xml;base64,/)
    expect(ok.iconsMissing).toBeUndefined()

    resetD2IconCacheForTest()
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed')
    })
    const miss = (await call(SRC, {})) as { svg?: string; iconsMissing?: number }
    expect(miss.svg).toMatch(/^<svg/)
    expect(miss.iconsMissing).toBe(1)
  })
})
