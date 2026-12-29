// @vitest-environment jsdom
//
// mermaidSourceOf:聊天气泡里的 CodeBlock 靠它分辨「这块该画成图还是照原样显示代码」。
//
// 为什么单独测这一个纯函数:图**画得对不对**由 e2e 保证(e2e/labs/_mermaid-probe.mjs,那儿才有
// 真的 mermaid 和真的布局);这儿要挡住的是另一类错 —— 把普通代码块误判成图(整块代码
// 从会话里消失,还没有报错),或者认不出真的 mermaid 块。这两件都只跟 children 的形状有关。
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'

// ⚠️ `vi.hoisted`:ui-shared 在**模块加载那一刻**就读 window.api.platform(kbRef 的初值),
//    而 ESM 的 import 排在所有 beforeEach 之前 —— 晚一步整个文件 import 不进来。
//    (同 md-link-click.test.tsx 的注释。)
vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})

import { mermaidSourceOf } from './ui-shared'

const code = (className: string | undefined, ...kids: string[]) =>
  createElement('code', { className }, ...kids)

describe('mermaidSourceOf', () => {
  it('认出 ```mermaid 块并给出原文', () => {
    expect(mermaidSourceOf(code('language-mermaid', 'flowchart LR\n  A --> B\n'))).toBe(
      'flowchart LR\n  A --> B\n'
    )
  })

  it('其它语言、无 class、空块一律不认', () => {
    expect(mermaidSourceOf(code('language-js', 'const a = 1'))).toBeNull()
    expect(mermaidSourceOf(code(undefined, 'plain'))).toBeNull()
    expect(mermaidSourceOf(code('language-mermaid', '   \n'))).toBeNull()
  })

  it('class 名只当整词匹配 —— language-mermaidish 不是 mermaid', () => {
    expect(mermaidSourceOf(code('language-mermaidish', 'x'))).toBeNull()
    // 高亮器常常再挂一个 class,那仍然是 mermaid
    expect(mermaidSourceOf(code('hljs language-mermaid', 'graph TD'))).toBe('graph TD')
  })

  it('children 不是单个 code 元素时不认(纯文本 / 多个子节点)', () => {
    expect(mermaidSourceOf('flowchart LR')).toBeNull()
    expect(mermaidSourceOf([code('language-mermaid', 'a'), code('language-mermaid', 'b')])).toBeNull()
  })
})
