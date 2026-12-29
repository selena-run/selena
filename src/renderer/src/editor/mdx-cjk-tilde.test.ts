// mdx-cjk-tilde.ts 的判据。CORE 那两组扩展照抄 MDXEditor corePlugin 的写法(gfmStrikethrough() 不带参数、
// gfmStrikethroughToMarkdown()),用 fromMarkdown / toMarkdown 走一遍 MDXEditor 两头做的同一件事。
// 接线(插件真的被 realm 用上)不在这里测,见 e2e/labs/_note-cjk-tilde-probe.mjs。
import { describe, expect, it } from 'vitest'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { toMarkdown } from 'mdast-util-to-markdown'
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough'
import { gfmStrikethroughFromMarkdown, gfmStrikethroughToMarkdown } from 'mdast-util-gfm-strikethrough'
import type { Root } from 'mdast'
import { swapSyntaxExtensions, swapToMarkdownExtensions } from './mdx-cjk-tilde'

// 一个不认 `~` 的旁路扩展,确认换的时候只动删除线那一个
const OTHER = { text: { 61: { tokenize: () => () => undefined } } } as never
const CORE_SYNTAX = [gfmStrikethrough(), OTHER]
const CORE_TO_MD = [gfmStrikethroughToMarkdown(), { handlers: {} }]

const parse = (md: string, syntax = swapSyntaxExtensions(CORE_SYNTAX)): Root =>
  fromMarkdown(md, { extensions: syntax, mdastExtensions: [gfmStrikethroughFromMarkdown()] })
const serialize = (tree: Root, out = swapToMarkdownExtensions(CORE_TO_MD)): string => toMarkdown(tree, { extensions: out }).trimEnd()
const roundTrip = (md: string): string => serialize(parse(md))
const kinds = (tree: Root): string[] => {
  const out: string[] = []
  const walk = (n: { type: string; children?: unknown[] }): void => {
    out.push(n.type)
    for (const c of (n.children ?? []) as (typeof n)[]) walk(c)
  }
  walk(tree)
  return out
}

describe('换掉的是哪一个', () => {
  it('解析:core 的 gfmStrikethrough 被拿掉,别的扩展原样留着,追加的两项在最后', () => {
    const out = swapSyntaxExtensions(CORE_SYNTAX)
    expect(out).not.toContain(CORE_SYNTAX[0])
    expect(out[0]).toBe(OTHER)
    expect(out).toHaveLength(3)
  })
  it('序列化:带 delete handler 的那个被拿掉,别的留着', () => {
    const out = swapToMarkdownExtensions(CORE_TO_MD)
    expect(out).not.toContain(CORE_TO_MD[0])
    expect(out[0]).toBe(CORE_TO_MD[1])
    expect(out.filter((e) => e.handlers?.delete)).toHaveLength(1)
  })
  it('@mdxeditor/editor 运行时还导出 toMarkdownExtensions$(类型里没有;升级把它拿掉了这条先红)', async () => {
    const mdx = (await import('@mdxeditor/editor')) as unknown as Record<string, unknown>
    expect(typeof mdx.toMarkdownExtensions$).toBe('symbol')
  })
})

describe('显示(解析)', () => {
  it('中文标点收尾的加粗认得出来', () => {
    expect(kinds(parse('**适合做，但要收窄范围。**只做'))).toContain('strong')
    // 对照:core 那套认不出来 —— 这条保证上一条不是白绿
    expect(kinds(parse('**适合做，但要收窄范围。**只做', CORE_SYNTAX))).not.toContain('strong')
  })
  it('单个 ~ 不划线,~~ 照常划', () => {
    const t = parse('69~98 和 ~不删~ 和 ~~真删~~')
    expect(kinds(t).filter((k) => k === 'delete')).toHaveLength(1)
    expect(kinds(parse('69~98 和 ~不删~ 和 ~~真删~~', CORE_SYNTAX)).filter((k) => k === 'delete')).toHaveLength(2)
  })
  it('中文标点收尾的 ~~ 也认得出来', () => {
    expect(kinds(parse('中文~~删除。~~后文'))).toContain('delete')
  })
})

describe('保存(序列化)不改写原文', () => {
  it.each([
    '**适合做，但要收窄范围。**只做',
    '69~98 和 ~不删~ 和 ~~真删~~',
    'a ~ b',
    '中文~~删除。~~后文',
    '`x~y` 和 *斜体。*后',
    '[x](https://a.com/~u)'
  ])('%s 原样回来', (md) => {
    expect(roundTrip(md)).toBe(md)
  })
  it('对照:core 那套会改写(上面那组不是白绿)', () => {
    const core = (md: string): string => serialize(parse(md, CORE_SYNTAX), CORE_TO_MD)
    expect(core('**适合做，但要收窄范围。**只做')).toBe('\\*\\*适合做，但要收窄范围。\\*\\*只做')
    expect(core('69~98 和 ~不删~')).toBe('69\\~98 和 ~~不删~~')
  })
  it('挨着别的 ~ 时仍转义,读回来还是同一棵树(含删除线内容以 ~ 开头、紧贴删除线两侧)', () => {
    const p = (children: unknown[]): Root => ({ type: 'root', children: [{ type: 'paragraph', children }] }) as Root
    const del = (v: string): unknown => ({ type: 'delete', children: [{ type: 'text', value: v }] })
    const txt = (v: string): unknown => ({ type: 'text', value: v })
    const trees = [p([del('~x~')]), p([del('~~x~~')]), p([txt('a~'), del('x'), txt('~b')]), p([txt('~~not~~')]), p([txt('~'), del('~'), txt('~')])]
    for (const tree of trees) {
      const md = serialize(tree)
      const back = parse(md)
      expect(JSON.stringify(stripPos(back)), md).toBe(JSON.stringify(tree))
    }
  })
})

function stripPos(n: unknown): unknown {
  if (Array.isArray(n)) return n.map(stripPos)
  if (n && typeof n === 'object') {
    const o: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(n)) if (k !== 'position') o[k] = stripPos(v)
    return o
  }
  return n
}
