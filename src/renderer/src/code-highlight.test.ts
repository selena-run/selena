// @vitest-environment jsdom
// code-highlight.ts:语言解析、分词、「拼回原文」保险丝、DOM 着色。
// 真 shiki 跑(JS 正则引擎在 node 里一样能用),不 mock —— 被 mock 的那层恒绿是踩过的坑。
import { describe, it, expect } from 'vitest'
import {
  declaredLangOf,
  ensureLang,
  highlightCodeIn,
  isLangReady,
  MAX_CHARS,
  resolveLang,
  tokenize,
  tokenStyle
} from './code-highlight'

describe('resolveLang', () => {
  it('别名落到 shiki 的语言 id,大小写不敏感,只看第一个词', () => {
    expect(resolveLang('ts')).toBe('typescript')
    expect(resolveLang('TS')).toBe('typescript')
    expect(resolveLang('sh')).toBe('shellscript')
    expect(resolveLang('py title="x.py"')).toBe('python')
  })
  it('图、纯文本、不认识的、没声明的 → null(不着色)', () => {
    for (const l of ['mermaid', 'svgbob', 'bob', 'text', 'plaintext', 'ascii', 'no-such-lang', '', null, undefined])
      expect(resolveLang(l)).toBeNull()
  })
})

describe('tokenize', () => {
  it('语法没加载 → null', () => {
    expect(tokenize('x', 'rust')).toBeNull()
  })

  it('关键字/字符串/注释落到对应的 --hl-* 档;拼回来一个字不差', async () => {
    expect(await ensureLang('typescript')).toBe(true)
    expect(isLangReady('typescript')).toBe(true)
    const src = "// hi\nconst a = 'x' // 尾注\n"
    const lines = tokenize(src, 'typescript')
    expect(lines).not.toBeNull()
    expect(lines!.length).toBe(2) // 末尾换行不多吐一行
    const colorOf = (text: string) => lines!.flat().find((t) => t.text.includes(text))?.color
    expect(colorOf('const')).toBe('var(--hl-keyword)')
    expect(colorOf("'x'") ?? colorOf('x')).toBe('var(--hl-string)')
    expect(colorOf('// hi') ?? colorOf('hi')).toBe('var(--hl-comment)')
    expect(lines!.map((l) => l.map((t) => t.text).join('')).join('\n') + '\n').toBe(src)
  })

  it('没有尾换行的也原样拼回', async () => {
    await ensureLang('json')
    const src = '{ "a": 1 }'
    const lines = tokenize(src, 'json')!
    expect(lines.map((l) => l.map((t) => t.text).join('')).join('\n')).toBe(src)
  })

  it('拼不回原文就不着色(CRLF 会被 shiki 吃掉 \\r)', async () => {
    await ensureLang('typescript')
    expect(tokenize('const a = 1\r\nconst b = 2\r\n', 'typescript')).toBeNull()
  })

  it('超过 MAX_CHARS 不着色', async () => {
    await ensureLang('typescript')
    expect(tokenize('a'.repeat(MAX_CHARS + 1), 'typescript')).toBeNull()
  })
})

describe('tokenStyle', () => {
  it('素色那档不写 color(从 pre 继承)', () => {
    expect(tokenStyle({ text: 'x', color: 'var(--hl-fg)' })).toEqual({})
    expect(tokenStyle({ text: 'x', color: 'var(--hl-keyword)', fontStyle: 2 })).toEqual({
      color: 'var(--hl-keyword)',
      fontWeight: 'bold'
    })
  })
})

describe('highlightCodeIn', () => {
  it('带语言的块着色、文字不变;mermaid/无语言/不认识的不碰', async () => {
    const root = document.createElement('div')
    root.innerHTML = [
      '<pre><code class="language-ts">const a = 1\n</code></pre>',
      '<pre><code class="language-mermaid">graph TD; A--&gt;B\n</code></pre>',
      '<pre><code>plain const\n</code></pre>',
      '<pre><code class="language-nope">const x\n</code></pre>'
    ].join('')
    document.body.append(root)
    const before = [...root.querySelectorAll('code')].map((c) => c.textContent)
    await highlightCodeIn(root, () => true)
    const codes = [...root.querySelectorAll('code')]
    expect(codes.map((c) => c.textContent)).toEqual(before)
    expect(declaredLangOf(codes[0])).toBe('ts')
    expect(codes[0].hasAttribute('data-hl')).toBe(true)
    const kw = [...codes[0].querySelectorAll('span')].find((s) => s.textContent === 'const')
    expect(kw?.style.color).toBe('var(--hl-keyword)')
    for (const c of codes.slice(1)) {
      expect(c.hasAttribute('data-hl')).toBe(false)
      expect(c.querySelector('span')).toBeNull()
    }
    root.remove()
  })

  it('alive() 为假就一块都不动', async () => {
    const root = document.createElement('div')
    root.innerHTML = '<pre><code class="language-ts">const a = 1\n</code></pre>'
    await highlightCodeIn(root, () => false)
    expect(root.querySelector('span')).toBeNull()
  })
})
