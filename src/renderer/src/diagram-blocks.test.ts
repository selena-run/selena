// @vitest-environment jsdom
//
// Graphviz / Vega 图的渲染层一半:消毒、围栏语言表、DOM 后处理、Vega 真引擎。
// Graphviz 引擎在主进程(main/graphviz.test.ts 跑真 wasm),这里 IPC 那一跳是假的;
// Vega 引擎**不 mock**,跑的是真 vega + vega-lite + vega-interpreter。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ui-shared(diagram-figure 从它拿 fencedSourceOf)模块顶层就读 window.api.platform,得在 import 前铺好。
const { graphviz, d2 } = vi.hoisted(() => {
  const graphviz = vi.fn()
  const d2 = vi.fn()
  ;(window as unknown as { api: unknown }).api = {
    platform: 'darwin',
    diagram: { graphviz, d2 }
  }
  return { graphviz, d2 }
})
import { createElement } from 'react'
import { marked } from 'marked'
import { DIAGRAM_LANG, hasDiagramFence } from './diagram-langs'
import { currentD2Look, diagramSvg, renderDiagramBlocks, resolvePlotlySrc, sanitizeDiagramSvg } from './diagram-blocks'
import { setSkinsSnapshot } from './skins'
import type { FsReadResult } from '../../shared/fs'
import { isFullVega, vegaSvg } from './vegalite-render'
import { diagramSourceOf } from './diagram-figure'
import { parseMarkdown } from '../../shared/markdown-desktop'

const THEME = {
  fg: 'rgb(1, 1, 1)',
  muted: 'rgb(2, 2, 2)',
  border: 'rgb(3, 3, 3)',
  accent: 'rgb(200, 0, 0)',
  font: 'Inter'
}

describe('sanitizeDiagramSvg', () => {
  it('拆掉 <a>(含 javascript: 链接)但留下里面的图形', () => {
    const out = sanitizeDiagramSvg(
      '<svg xmlns="http://www.w3.org/2000/svg"><g class="node"><a xlink:href="javascript:alert(1)" href="javascript:alert(1)"><ellipse rx="3"/><text>甲</text></a></g></svg>'
    )
    expect(out).not.toMatch(/<a[\s>]/)
    expect(out).not.toContain('javascript:')
    expect(out).toContain('<ellipse')
    expect(out).toContain('甲')
  })

  it('script / style / foreignObject / image / 事件属性都不留', () => {
    const out = sanitizeDiagramSvg(
      '<svg><script>alert(1)</script><style>*{display:none}</style><foreignObject><div>x</div></foreignObject>' +
        '<image href="https://evil/x.png"/><rect onclick="alert(1)" width="1"/></svg>'
    )
    expect(out).not.toMatch(/<script|<style|<foreignObject|<image|onclick/i)
    expect(out).toContain('<rect')
  })

  it('正常的 Graphviz 输出形状不受影响(polygon fill / text 属性 / class)', () => {
    const src =
      '<svg width="62pt" viewBox="0 0 62 44"><g id="gvx-graph0" class="graph"><polygon fill="white" stroke="none" points="0,0 1,1"/>' +
      '<g class="node"><text text-anchor="middle" font-family="Helvetica" font-size="14.00">a</text></g></g></svg>'
    const out = sanitizeDiagramSvg(src)
    expect(out).toContain('class="graph"')
    expect(out).toContain('fill="white"')
    expect(out).toContain('font-family="Helvetica"')
    expect(out).toContain('viewBox="0 0 62 44"')
  })
})

describe('围栏语言表', () => {
  it('认哪几种写死在这里(下面那条是遍历这张表的,漏一种它看不出来)', () => {
    expect(DIAGRAM_LANG).toEqual({
      dot: 'graphviz',
      graphviz: 'graphviz',
      'vega-lite': 'vegalite',
      vegalite: 'vegalite',
      vega: 'vegalite',
      d2: 'd2',
      plotly: 'plotly'
    })
  })

  it('每一种语言:hasDiagramFence 认,diagramSourceOf 认成对应的种类', () => {
    for (const [lang, kind] of Object.entries(DIAGRAM_LANG)) {
      const html = parseMarkdown('```' + lang + '\nx\n```')
      expect(hasDiagramFence(html), lang).toBe(true)
      const el = createElement('code', { className: `language-${lang}` }, 'x\n')
      expect(diagramSourceOf(el), lang).toEqual({ kind, src: 'x\n' })
    }
  })

  it('不认:mermaid、没声明语言、vega 当前缀的别的语言', () => {
    for (const html of [
      parseMarkdown('```mermaid\nx\n```'),
      parseMarkdown('```\nx\n```'),
      '<code class="language-vegas">'
    ]) {
      expect(hasDiagramFence(html)).toBe(false)
    }
    expect(diagramSourceOf(createElement('code', { className: 'language-vegas' }, 'x'))).toBeNull()
    expect(diagramSourceOf(createElement('code', { className: 'language-dot' }, '  '))).toBeNull()
  })
})

describe('renderDiagramBlocks(md 预览那条后处理路)', () => {
  beforeEach(() => {
    graphviz.mockReset()
  })
  const host = (md: string): HTMLElement => {
    const el = document.createElement('div')
    el.innerHTML = marked.parse(md, { async: false })
    document.body.appendChild(el)
    return el
  }

  it('画成:<pre> 换成 div.md-diagram.md-graphviz,SVG 已消毒,源码挂在 data-diagram-src', async () => {
    graphviz.mockResolvedValue({
      svg: '<svg><a href="javascript:x"><text>甲</text></a></svg>'
    })
    const el = host('前\n\n```dot\ndigraph { 甲 }\n```\n\n后')
    await renderDiagramBlocks(el, () => true)
    expect(el.querySelector('pre')).toBeNull()
    const fig = el.querySelector('div.md-diagram.md-graphviz')!
    expect(fig).toBeTruthy()
    expect(fig.getAttribute('data-diagram-src')).toBe('digraph { 甲 }\n')
    expect(fig.innerHTML).toContain('甲')
    expect(fig.querySelector('a')).toBeNull()
    expect(graphviz).toHaveBeenCalledWith('digraph { 甲 }\n')
  })

  it('画不出来:代码块留着,前面一行红字(同一块不重复挂)', async () => {
    graphviz.mockResolvedValue({ err: "syntax error in line 1 near '}'" })
    const el = host('```graphviz\ndigraph { a -> }\n```')
    await renderDiagramBlocks(el, () => true)
    await renderDiagramBlocks(el, () => true)
    expect(el.querySelector('pre')).toBeTruthy()
    const tips = el.querySelectorAll('.md-diagram-err')
    expect(tips.length).toBe(1)
    expect(tips[0].textContent).toBe("Graphviz 画不出来:syntax error in line 1 near '}'")
    expect(tips[0].nextElementSibling?.tagName).toBe('PRE')
  })

  it('alive() 变假就停手,不动 DOM', async () => {
    graphviz.mockResolvedValue({ svg: '<svg></svg>' })
    const el = host('```dot\ndigraph { stop }\n```')
    await renderDiagramBlocks(el, () => false)
    expect(el.querySelector('pre')).toBeTruthy()
    expect(el.querySelector('.md-diagram')).toBeNull()
  })

  it('同一段源码只问一次主进程(缓存)', async () => {
    graphviz.mockResolvedValue({ svg: '<svg></svg>' })
    await diagramSvg('graphviz', 'digraph { once }')
    await diagramSvg('graphviz', 'digraph { once }')
    expect(graphviz).toHaveBeenCalledTimes(1)
  })
})

describe('resolvePlotlySrc(```plotly 的 src 读 csv / json)', () => {
  const CSV = 'lon,lat,depth\n1,2,3\n4,5,6\n'
  const okRead = (content = CSV): FsReadResult => ({ content, truncated: false, binary: false, bytes: content.length, mtime: 1 })
  /** 一个登记成「md 文件预览」的 host,返回它里面的一个子元素(图就画在那种地方)。 */
  async function previewAt(baseDir: string, read: (p: string) => Promise<FsReadResult | null>): Promise<HTMLElement> {
    const host = document.createElement('div')
    const child = document.createElement('p')
    host.appendChild(child)
    document.body.appendChild(host)
    await renderDiagramBlocks(host, () => true, { baseDir, read })
    return child
  }
  const spec = (src: string, extra: object = {}): string => JSON.stringify({ data: [{ type: 'scatter3d', src, x: 'lon', y: 'lat', z: 'depth', ...extra }] })

  it('没有 src:原样,不 parse、不读', async () => {
    const read = vi.fn(async () => okRead())
    const at = await previewAt('docs', read)
    const src = '{"data":[{"type":"surface","z":[[1]]}]}'
    expect(await resolvePlotlySrc(src, at)).toEqual({ src, expanded: false })
    expect(read).not.toHaveBeenCalled()
  })
  it('按 md 所在目录解析路径、读进来铺好;同一个 host 的同一个文件只读一次', async () => {
    const read = vi.fn(async () => okRead())
    const at = await previewAt('docs', read)
    const r = await resolvePlotlySrc(spec('data/p.csv'), at)
    expect(read).toHaveBeenCalledWith('docs/data/p.csv')
    if (!('src' in r)) throw new Error(r.err)
    expect(r.expanded).toBe(true)
    expect(JSON.parse(r.src)).toEqual({ data: [{ type: 'scatter3d', x: [1, 4], y: [2, 5], z: [3, 6] }] })
    await resolvePlotlySrc(spec('./data/p.csv', { mode: 'markers' }), at)
    expect(read).toHaveBeenCalledTimes(1)
  })
  it('不在 md 文件预览里(聊天 / 秘书):报错,说清楚只在哪能用', async () => {
    const loose = document.createElement('div')
    document.body.appendChild(loose)
    const r = await resolvePlotlySrc(spec('p.csv'), loose)
    expect('err' in r && r.err).toMatch(/只在 md 文件预览里能用/)
  })
  it('网址、/ 开头、跑出项目:拒,且一次都不读(读口对任何路径都给好数据,红只能来自闸)', async () => {
    const read = vi.fn(async () => okRead())
    const at = await previewAt('docs', read)
    for (const bad of ['https://example.com/p.csv', '/etc/p.csv', '../../p.csv']) {
      const r = await resolvePlotlySrc(spec(bad), at)
      expect('err' in r && r.err).toMatch(/只读本地文件/)
    }
    expect(read).not.toHaveBeenCalled()
    // 对照:同一个 host、合法路径能读到(说明上面不是读口本身坏了)
    expect('src' in (await resolvePlotlySrc(spec('../p.csv'), at))).toBe(true)
    expect(read).toHaveBeenCalledWith('p.csv')
  })
  it('读不到 / 太大 / 二进制:各说各的', async () => {
    const big: FsReadResult = { content: '', truncated: true, binary: false, bytes: 12 * 1024 * 1024, mtime: 1 }
    const bin: FsReadResult = { content: '', truncated: true, binary: true, bytes: 10, mtime: 1 }
    const read = vi.fn(async (p: string) => (p === 'big.csv' ? big : p === 'bin.csv' ? bin : null))
    const at = await previewAt('', read)
    expect(await resolvePlotlySrc(spec('none.csv'), at)).toEqual({ err: 'src「none.csv」读不到(none.csv)' })
    expect(await resolvePlotlySrc(spec('big.csv'), at)).toEqual({ err: 'src「big.csv」有 12.0 MB,超过 10.0 MB 的读取上限' })
    expect(await resolvePlotlySrc(spec('bin.csv'), at)).toEqual({ err: 'src「bin.csv」是二进制文件' })
  })
  it('换了读口(换项目 / 验证镜像)= 清掉已读的重读', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const r1 = vi.fn(async () => okRead())
    const r2 = vi.fn(async () => okRead('lon,lat,depth\n9,9,9\n'))
    await renderDiagramBlocks(host, () => true, { baseDir: '', read: r1 })
    await resolvePlotlySrc(spec('p.csv'), host)
    await renderDiagramBlocks(host, () => true, { baseDir: '', read: r1 })
    await resolvePlotlySrc(spec('p.csv'), host)
    expect(r1).toHaveBeenCalledTimes(1)
    await renderDiagramBlocks(host, () => true, { baseDir: '', read: r2 })
    const r = await resolvePlotlySrc(spec('p.csv'), host)
    expect(r2).toHaveBeenCalledTimes(1)
    expect('src' in r && JSON.parse(r.src).data[0].x).toEqual([9])
    // 不再给 files(比如这块变成了不是文件的正文):登记撤掉,src 报错
    await renderDiagramBlocks(host, () => true)
    expect('err' in (await resolvePlotlySrc(spec('p.csv'), host))).toBe(true)
  })
})

describe('D2:手绘 / 深浅两个开关', () => {
  // 手绘开关是皮清单的 `diagramSketch`。手账第 4 期迁成了插件,这里造一份插件皮快照:
  // 一套开手绘(sketch-skin),一套不开(plain-skin)。
  const entry = (id: string, diagramSketch?: boolean) => ({
    skin: { id, name: id, modes: ['light' as const], bootBg: { light: '#fff', dark: '#000' }, diagramSketch },
    plugin: { id: `p-${id}`, name: id },
    rev: '1',
    problems: []
  })
  beforeEach(() => {
    d2.mockReset()
    d2.mockResolvedValue({ svg: '<svg></svg>' })
    delete document.documentElement.dataset.skin
    setSkinsSnapshot({ entries: [entry('sketch-skin', true), entry('plain-skin')] })
  })
  afterEach(() => setSkinsSnapshot(null))

  it('清单开了 diagramSketch 的皮 → sketch;别的皮(含没设 data-skin、目录里没有的)→ 不手绘', () => {
    expect(currentD2Look().sketch).toBe(false)
    for (const id of ['selena', 'plain-skin', 'not-installed']) {
      document.documentElement.dataset.skin = id
      expect(currentD2Look().sketch, id).toBe(false)
    }
    document.documentElement.dataset.skin = 'sketch-skin'
    expect(currentD2Look().sketch).toBe(true)
  })

  // dark(看 scope 里字色深浅)jsdom 测不了:它不解析 var(),探针读到的永远是哨兵。真 Electron 里
  // 由 e2e/labs/_md-desktop-syntax-probe.mjs 的 D2 那几条验。

  it('换皮(手绘开关变了)要重新问主进程;同一个样子只问一次', async () => {
    await diagramSvg('d2', 'a -> b')
    await diagramSvg('d2', 'a -> b')
    expect(d2).toHaveBeenCalledTimes(1)
    expect(d2).toHaveBeenLastCalledWith('a -> b', {
      sketch: false,
      dark: false
    })
    document.documentElement.dataset.skin = 'sketch-skin'
    await diagramSvg('d2', 'a -> b')
    expect(d2).toHaveBeenCalledTimes(2)
    expect(d2).toHaveBeenLastCalledWith('a -> b', {
      sketch: true,
      dark: false
    })
  })

  it('md 预览那条路:```d2 换成 div.md-diagram.md-d2', async () => {
    d2.mockResolvedValue({
      svg: '<svg><text class="fill-N1">网关</text></svg>'
    })
    const el = document.createElement('div')
    el.innerHTML = marked.parse('```d2\napi: 网关\n```', { async: false })
    document.body.appendChild(el)
    await renderDiagramBlocks(el, () => true)
    const fig = el.querySelector('div.md-diagram.md-d2')!
    expect(fig).toBeTruthy()
    expect(fig.querySelector('text.fill-N1')?.textContent).toBe('网关')
    el.remove()
  })

  it('有图标这次没取到(iconsMissing):图照给,但下次再问主进程;取齐了就只问一次', async () => {
    d2.mockResolvedValueOnce({ svg: '<svg><text>一</text></svg>', iconsMissing: 1 })
    expect((await diagramSvg('d2', 'icon-miss')).svg).toContain('一')
    await diagramSvg('d2', 'icon-miss')
    expect(d2).toHaveBeenCalledTimes(2)
    await diagramSvg('d2', 'icon-miss')
    expect(d2).toHaveBeenCalledTimes(2)
  })
})

describe('sanitizeDiagramSvg(…, "d2"):link 能点、图标只认内联的', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo='
  it('<a href> 留着(http / 相对路径),javascript: 的 href 被剥', () => {
    const out = sanitizeDiagramSvg(
      '<svg><a href="https://x.com/a" xlink:href="https://x.com/a"><text>甲</text></a>' +
        '<a href="./docs/b.md"><text>乙</text></a><a href="javascript:alert(1)"><text>丙</text></a></svg>',
      'd2'
    )
    const doc = new DOMParser().parseFromString(out, 'text/html')
    expect([...doc.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://x.com/a', './docs/b.md', null])
    expect(out).not.toContain('javascript:')
  })

  it('<image>:data:image/…;base64 留,远程 / 别的 data 类型 / 非 base64 整个删', () => {
    const out = sanitizeDiagramSvg(
      `<svg><image href="${PNG}" width="1"/><image href="https://icons.terrastruct.com/dev%2Fdocker.svg"/>` +
        '<image href="data:text/html;base64,PHNjcmlwdD4="/><image xlink:href="data:image/svg+xml,%3Csvg%3E"/><image width="2"/></svg>',
      'd2'
    )
    const imgs = out.match(/<image\b[^>]*>/g) ?? []
    expect(imgs).toHaveLength(1)
    expect(imgs[0]).toContain(PNG)
  })

  it('别的图(Graphviz / Vega)照旧:<a> 拆、<image> 连 data URI 也不要', () => {
    const out = sanitizeDiagramSvg(`<svg><a href="https://x.com"><text>甲</text></a><image href="${PNG}"/></svg>`, 'graphviz')
    expect(out).not.toMatch(/<a[\s>]|<image/)
    expect(out).toContain('甲')
  })

  it('D2 那个实例的钩子不漏到全局 DOMPurify(正文 renderMarkdown 用的是全局那个)', async () => {
    sanitizeDiagramSvg('<svg/>', 'd2')
    const { default: DOMPurify } = await import('dompurify')
    const out = DOMPurify.sanitize('<svg><image href="https://a.com/x.png"/></svg>', { USE_PROFILES: { svg: true } })
    expect(out).toContain('https://a.com/x.png')
  })
})

describe('Vega-Lite(真引擎)', () => {
  const bar = JSON.stringify({
    data: {
      values: [
        { k: '甲', v: 3 },
        { k: '乙', v: 5 }
      ]
    },
    mark: 'bar',
    encoding: {
      x: { field: 'k', type: 'nominal' },
      y: { field: 'v', type: 'quantitative' }
    }
  })

  it('画出 SVG,两根柱子,主题色用上了', async () => {
    const r = await vegaSvg(bar, THEME)
    expect(r.err).toBeUndefined()
    expect(r.svg).toMatch(/^<svg/)
    expect(r.svg).toContain('甲')
    expect(r.svg!.match(/fill="rgb\(200, 0, 0\)"/g)?.length).toBe(2)
  })

  it('带表达式的 spec(calculate / filter)照样出图 —— 走的是 interpreter', async () => {
    const spec = JSON.parse(bar) as Record<string, unknown>
    spec.transform = [{ calculate: 'datum.v * 2', as: 'w' }, { filter: 'datum.w > 7' }]
    const r = await vegaSvg(JSON.stringify(spec), THEME)
    expect(r.err).toBeUndefined()
    expect(r.svg).toContain('乙')
    expect(r.svg).not.toContain('>甲<')
  })

  it('data.url:**根本不发请求**,报一句让作者改写 values', async () => {
    // 只看报错分不出「我们拒了」和「网络本来就不通」(测试环境里 fetch 也会失败,报的是同一句),
    // 所以钉副作用:fetch 一次都没被叫到。
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'))
    try {
      const r = await vegaSvg(
        JSON.stringify({
          data: { url: 'https://example.com/x.json' },
          mark: 'bar'
        }),
        THEME
      )
      expect(r.svg).toBeUndefined()
      expect(r.err).toMatch(/不加载外部数据/)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('不是 JSON / 不是对象', async () => {
    expect((await vegaSvg('{mark: bar}', THEME)).err).toMatch(/^不是合法的 JSON/)
    expect((await vegaSvg('[1,2]', THEME)).err).toBe('spec 要是一个 JSON 对象')
  })

  it('width: "container" 换成定宽(不换的话 Vega 退回 300,图缩成一小块)', async () => {
    const spec = { ...(JSON.parse(bar) as object), width: 'container' }
    const r = await vegaSvg(JSON.stringify(spec), THEME)
    expect(r.err).toBeUndefined()
    expect(Number(/width="(\d+)"/.exec(r.svg!)?.[1])).toBeGreaterThan(480)
  })

  it('isFullVega:看 $schema,没写就看形状', () => {
    expect(
      isFullVega({
        $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
        marks: []
      })
    ).toBe(false)
    expect(isFullVega({ $schema: 'https://vega.github.io/schema/vega/v5.json' })).toBe(true)
    expect(isFullVega({ marks: [] })).toBe(true)
    expect(isFullVega({ mark: 'bar' })).toBe(false)
    expect(isFullVega({ marks: [], layer: [] })).toBe(false)
  })
})
