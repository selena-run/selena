// @vitest-environment jsdom
//
// ```plotly 接进 diagram 管线的那几处:语言表、消毒、diagramSvg 的分支。画图本身要 WebGL,jsdom 没有,
// 在 e2e/labs/_plotly-snapshot-probe.mjs 里用真 Electron 跑;这里 plotly-render 是假的。

import { describe, it, expect, vi } from 'vitest'

const { plotlyImg } = vi.hoisted(() => {
  ;(window as unknown as { api: unknown }).api = { platform: 'darwin', diagram: {} }
  return { plotlyImg: vi.fn() }
})
vi.mock('./plotly-render', () => ({ plotlyImg }))

import { DIAGRAM_LANG, hasDiagramFence } from './diagram-langs'
import { diagramSvg, renderDiagramBlocks, sanitizeDiagramSvg } from './diagram-blocks'

const PNG = 'data:image/png;base64,iVBORw0KGgo='

describe('语言表', () => {
  it('只认 plotly 这一个名字', () => {
    expect(DIAGRAM_LANG.plotly).toBe('plotly')
    expect(hasDiagramFence('<pre><code class="language-plotly">{}</code></pre>')).toBe(true)
    expect(Object.entries(DIAGRAM_LANG).filter(([, k]) => k === 'plotly').map(([l]) => l)).toEqual(['plotly'])
  })
})

describe('sanitizeDiagramSvg(plotly)', () => {
  it('留下 img 和那五个属性,data: 的 png / svg 都留', () => {
    const out = sanitizeDiagramSvg(`<img class="md-plotly-shot" src="${PNG}" width="640" height="480" alt="甲">`, 'plotly')
    expect(out).toContain(`src="${PNG}"`)
    expect(out).toMatch(/width="640"/)
    expect(out).toMatch(/alt="甲"/)
    const svgUrl = 'data:image/svg+xml,%3Csvg%3E%3C%2Fsvg%3E'
    expect(sanitizeDiagramSvg(`<img src="${svgUrl}">`, 'plotly')).toContain(svgUrl)
  })
  it('别的标签和事件属性全拆', () => {
    const out = sanitizeDiagramSvg(
      `<img src="${PNG}" onerror="alert(1)" style="position:fixed"><script>alert(1)</script><a href="javascript:x">链</a><svg><circle/></svg>`,
      'plotly'
    )
    expect(out).not.toMatch(/onerror|style=|<script|<a |<svg|javascript:/)
    expect(out).toContain('<img')
  })
  it('非 data: 的远程地址不留', () => {
    expect(sanitizeDiagramSvg('<img src="javascript:alert(1)">', 'plotly')).not.toContain('javascript:')
  })
})

describe('diagramSvg 走 plotly 分支', () => {
  it('把皮的颜色递过去,结果过消毒', async () => {
    plotlyImg.mockResolvedValueOnce({ html: `<img src="${PNG}" width="640" height="480" onload="x()">`, via: 'composite' })
    const r = await diagramSvg('plotly', '{"data":[{"type":"surface"}],"n":1}')
    expect(r.svg).toContain(PNG)
    expect(r.svg).not.toContain('onload')
    const theme = plotlyImg.mock.calls[0][1]
    expect(Object.keys(theme).sort()).toEqual(['accent', 'border', 'fg', 'font', 'muted'])
  })
  it('报错原样给出', async () => {
    plotlyImg.mockResolvedValueOnce({ err: '第 1 个 trace:没写 type' })
    expect(await diagramSvg('plotly', '{"data":[{"z":[[1]]}],"n":2}')).toEqual({ err: '第 1 个 trace:没写 type' })
  })
  it('B/C 的 DOM 后处理把代码块换成 .md-diagram.md-plotly 里的 img', async () => {
    plotlyImg.mockResolvedValueOnce({ html: `<img src="${PNG}" width="640" height="480">`, via: 'composite' })
    const root = document.createElement('div')
    root.innerHTML = '<pre><code class="language-plotly">{"data":[{"type":"surface"}],"n":3}</code></pre>'
    document.body.appendChild(root)
    await renderDiagramBlocks(root, () => true)
    const wrap = root.querySelector('.md-diagram.md-plotly')
    expect(wrap?.querySelector('img')?.getAttribute('src')).toBe(PNG)
    expect(wrap?.getAttribute('data-diagram-src')).toContain('"surface"')
    expect(root.querySelector('pre')).toBeNull()
  })
})
