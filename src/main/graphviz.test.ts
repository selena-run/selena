// Graphviz 管线:**真引擎**(@viz-js/viz,不 mock)+ 输出整理 + IPC 入口的上限。
// 引擎那一层不 mock 是有意的:包的导出形状、wasm 能不能在 Node 里起来,都只有真跑才知道。

import { describe, it, expect, vi, beforeEach } from 'vitest'

const handlers = new Map<string, (e: unknown, raw: unknown) => unknown>()
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, raw: unknown) => unknown) => handlers.set(ch, fn) },
  app: { getAppPath: () => process.cwd() }
}))

import { GRAPHVIZ_MAX, renderGraphviz, tidyGraphvizSvg } from './graphviz'
import { registerDiagramHandlers } from './diagram-ipc'
import { CH } from '../shared/api/channels'

describe('renderGraphviz(真引擎)', () => {
  it('画出 <svg>,中文标签原样在里面,默认字体换成了无衬线', async () => {
    const r = await renderGraphviz('digraph { a [label="渲染层"]; b [label="主进程"]; a -> b [label="IPC 调用"] }')
    expect(r.err).toBeUndefined()
    expect(r.svg).toMatch(/^<svg[\s>]/)
    expect(r.svg).toContain('渲染层')
    expect(r.svg).toContain('IPC 调用')
    expect(r.svg).toContain('font-family="Helvetica,Arial,sans-serif"')
    expect(r.svg).not.toContain('Times,serif')
  })

  it('作者自己写的 fontname 优先于默认', async () => {
    const r = await renderGraphviz('digraph { node [fontname="Courier"]; a }')
    expect(r.svg).toContain('font-family="Courier,monospace"')
  })

  it('语法错:不抛,给一行 Graphviz 原文', async () => {
    const r = await renderGraphviz('digraph { a -> }')
    expect(r.svg).toBeUndefined()
    expect(r.err).toMatch(/syntax error/i)
    expect(r.err).not.toContain('\n')
  })

  it('输出已经整理过(没有 xml 头 / 注释,id 带前缀)', async () => {
    const r = await renderGraphviz('digraph { a -> b }')
    expect(r.svg).not.toContain('<?xml')
    expect(r.svg).not.toContain('<!--')
    expect(r.svg).toMatch(/id="gv[0-9a-z]+-graph0"/)
  })
})

describe('tidyGraphvizSvg', () => {
  const raw =
    '<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "x" "y">\n<!-- Generated -->\n' +
    '<svg><defs><linearGradient id="l_0"/></defs><g id="node1"><polygon fill="url(#l_0)"/><use href="#l_0"/><use xlink:href="#l_0"/></g></svg>'

  it('剥掉文件头和注释', () => {
    const out = tidyGraphvizSvg(raw, 'src')
    expect(out.startsWith('<svg>')).toBe(true)
    expect(out).not.toMatch(/<\?xml|<!DOCTYPE|<!--/)
  })

  it('id 和对它的引用(url(#) / href / xlink:href)一起加前缀', () => {
    const out = tidyGraphvizSvg(raw, 'src')
    const pre = /id="(gv[0-9a-z]+-)l_0"/.exec(out)?.[1]
    expect(pre).toBeTruthy()
    expect(out).toContain(`id="${pre}node1"`)
    expect(out).toContain(`fill="url(#${pre}l_0)"`)
    expect(out).toContain(` href="#${pre}l_0"`)
    expect(out).toContain(`xlink:href="#${pre}l_0"`)
    expect(out).not.toMatch(/"#l_0"|url\(#l_0\)/)
  })

  it('不同源码的前缀不同(同一页两张图不撞)', () => {
    const a = /id="(gv[^"]+?)node1"/.exec(tidyGraphvizSvg(raw, 'digraph{a}'))?.[1]
    const b = /id="(gv[^"]+?)node1"/.exec(tidyGraphvizSvg(raw, 'digraph{b}'))?.[1]
    expect(a).toBeTruthy()
    expect(a).not.toBe(b)
  })
})

describe('IPC 入口', () => {
  beforeEach(() => {
    handlers.clear()
    registerDiagramHandlers()
  })
  const call = (raw: unknown): Promise<{ svg?: string; err?: string }> =>
    Promise.resolve(handlers.get(CH.diagram.graphviz)!(null, raw) as { svg?: string; err?: string })

  it('非字符串 / 空:不进引擎', async () => {
    expect(await call(42)).toEqual({ err: '空的' })
    expect(await call('  ')).toEqual({ err: '空的' })
  })

  it('超过上限:拒绝并说原因;正好在上限内照画', async () => {
    const body = 'digraph { a -> b }'
    const over = body + ' '.repeat(GRAPHVIZ_MAX - body.length + 1)
    expect((await call(over)).err).toMatch(new RegExp(`太长了\\(${GRAPHVIZ_MAX + 1} 字符,上限 ${GRAPHVIZ_MAX}\\)`))
    const at = body + ' '.repeat(GRAPHVIZ_MAX - body.length)
    expect((await call(at)).svg).toMatch(/^<svg/)
  })
})
