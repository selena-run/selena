// @vitest-environment jsdom
//
// catppuccin 图标是 dangerouslySetInnerHTML 内联的 SVG。这条钉的是**父组件重渲时不重写 innerHTML**:
// 文件树(FileTree 不是 memo 的)每重渲一次,几千行图标各重新解析一遍 SVG —— 2026-12-21 切项目的
// trace 里那是 51,894 次 ParseHTML、5.4s 主线程。理由详见 icons/index.tsx 的 ctpBody。
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ICON_THEMES } from './index'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  vi.restoreAllMocks()
})

describe('catppuccin 图标 · 父组件重渲不重写 innerHTML', () => {
  it('挂上各写一次;之后父组件重渲多少遍都不再写', () => {
    const ctp = ICON_THEMES.find((t) => t.id === 'catppuccin')
    if (!ctp) throw new Error('没有 catppuccin 主题')
    const set = vi.spyOn(Element.prototype, 'innerHTML', 'set')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    // 每次都是新的父元素 + 新的 props 对象 —— 模拟 FileTree 白重渲
    const tree = (n: number): React.JSX.Element => (
      <ul data-n={n}>
        <li>{ctp.folder('src', true)}</li>
        <li>{ctp.file('a.ts')}</li>
        <li>{ctp.file('b.ts')}</li>
      </ul>
    )
    try {
      act(() => root.render(tree(0)))
      expect(set).toHaveBeenCalledTimes(3)
      const svg = host.querySelector('svg.ftree__icon--ctp')
      expect(svg?.innerHTML).toContain('ctp-mk')
      for (let i = 1; i <= 5; i++) act(() => root.render(tree(i)))
      expect(set).toHaveBeenCalledTimes(3)
      // 图标真的换了(展开 → 收起换 key)还是要写:这不是"永远不更新"
      act(() =>
        root.render(
          <ul>
            <li>{ctp.folder('src', false)}</li>
            <li>{ctp.file('a.ts')}</li>
            <li>{ctp.file('b.ts')}</li>
          </ul>
        )
      )
      expect(set).toHaveBeenCalledTimes(4)
    } finally {
      act(() => root.unmount())
      host.remove()
    }
  })
})
