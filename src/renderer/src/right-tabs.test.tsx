// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RightTab } from './chat-types'

// 图标那条引用链在模块加载时就读 `window.api.platform`,得赶在 import 之前垫上。
const close = vi.hoisted(() => {
  const fn = vi.fn()
  ;(window as unknown as { api: unknown }).api = { platform: 'darwin', preview: { close: fn } }
  return fn
})

import { IconDocGlyph, IconFileGlyph, IconGlobeGlyph } from './glyphs'
import { renderToStaticMarkup } from 'react-dom/server'
import { PANEL_GLYPHS } from '../../shared/glyph-slots'
import { disposeRightTab, tabGlyph } from './right-tabs'

const site: RightTab = { id: 's1', kind: 'site', title: '预览', loadedName: null }
const doc: RightTab = { id: 'd1', kind: 'doc', title: '方案' }
const file: RightTab = { id: 'f1', kind: 'file', title: 'a.md', path: 'docs/a.md' }

describe('右侧标签按种类分支', () => {
  beforeEach(() => close.mockReset())

  it('图标:每个种类各是各的', () => {
    expect([doc, file, site].map((t) => tabGlyph(t).type)).toEqual([IconDocGlyph, IconFileGlyph, IconGlobeGlyph])
  })

  it('插件面板:内置图标的名字画成那枚图标,一个字的照旧写字', () => {
    const html = (glyph: string): string => renderToStaticMarkup(tabGlyph({ id: 'plugin:p/a', kind: 'plugin', title: '发布', glyph, at: { plugin: 'p', panel: 'a', projectId: 'A' } }))
    for (const g of PANEL_GLYPHS) expect(html(g)).toContain(`data-glyph="${g}"`)
    expect(html('发')).toBe('<span class="right-tab__glyph" aria-hidden="true">发</span>')
  })

  it('收尾:只有网页预览占着原生视图,按标签 id 关', () => {
    ;[doc, file, site].forEach((t) => disposeRightTab(t))
    expect(close.mock.calls).toEqual([['s1']])
  })

  it('没见过的种类当场抛,不悄悄当成别的画', () => {
    const odd = { id: 'x', kind: 'odd', title: '?' } as unknown as RightTab
    expect(() => tabGlyph(odd)).toThrow(/没有处理/)
    expect(() => disposeRightTab(odd)).toThrow(/没有处理/)
  })
})
