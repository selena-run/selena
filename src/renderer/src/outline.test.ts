// @vitest-environment jsdom
//
// ⌥G i 按光标在哪儿列什么。列表本身怎么画、怎么走在 helm 那边;这儿守的是分到哪一支、
// 看一眼有没有真滚、取消有没有回去 —— 分错了不报错,人只看见一张不相干的单子。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HelmSession } from './helm'
import type { OutlineCandidate } from './helm-sources'
import type { HelmSource } from './emacs/helm'
import type { CodeNavSite } from './editor/code-nav'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const opened = vi.hoisted(() => ({ session: null as unknown }))
vi.mock('./helm', async (orig) => ({
  ...(await orig<typeof import('./helm')>()),
  openHelm: (s: unknown) => ((opened.session = s), Promise.resolve(true))
}))

const { gotoOutline } = await import('./outline')
const { headingsOf } = await import('./md-visible')
const { currentMessage, resetEcho } = await import('./echo')
const { __resetCodeNavSites, registerCodeNavSite } = await import('./editor/code-nav')

const host = { prompts: vi.fn(), symbols: vi.fn() }
const session = (): HelmSession => opened.session as HelmSession
const source = (): HelmSource<OutlineCandidate> => session().sources[0] as unknown as HelmSource<OutlineCandidate>
const items = (): readonly OutlineCandidate[] => source().candidates('') as readonly OutlineCandidate[]
let scrolled: string[]

beforeEach(() => {
  opened.session = null
  scrolled = []
  vi.clearAllMocks()
  resetEcho()
  Element.prototype.scrollIntoView = function (this: Element): void {
    scrolled.push(this.id)
  }
  document.body.innerHTML = `
    <div data-focus-region="chat" tabindex="-1" id="chat"></div>
    <div data-focus-region="composer"><textarea id="box"></textarea></div>
    <div data-focus-region="doc"><div data-doc-path="a.md" id="doc"><h1 id="1-头">1. 头</h1><h3 id="深">深</h3>
      <a href="#" id="link">x</a></div></div>
    <button id="elsewhere"></button>`
})
afterEach(__resetCodeNavSites)

/** 登记一份开着的代码,光标在第 `line` 行。 */
function code(path: string, text: string, line = 1): { reveal: ReturnType<typeof vi.fn> } {
  const reveal = vi.fn()
  registerCodeNavSite((): CodeNavSite => ({
    path, projectId: 'p', text: () => text, focused: () => true, position: () => ({ line, column: 3 }), reveal
  }))
  return { reveal }
}

describe('⌥G i 列什么', () => {
  it('★ 对话和输入框里列我的提问,哪怕右边开着代码', () => {
    code('a.ts', '')
    for (const id of ['chat', 'box']) {
      document.getElementById(id)!.focus()
      gotoOutline(host)
    }
    expect(host.prompts).toHaveBeenCalledTimes(2)
    expect(host.symbols).not.toHaveBeenCalled()
  })

  it('★ 渲染好的文档里列标题:挪过去就滚,取消滚回原处', () => {
    const doc = document.getElementById('doc')!
    doc.scrollTop = 40
    document.getElementById('link')!.focus()
    gotoOutline(host)
    expect(items().map((c) => [c.text, c.depth])).toEqual([['1. 头', 0], ['深', 2]])
    source().follow!(items()[0])
    expect(scrolled).toEqual(['1-头'])
    doc.scrollTop = 900
    session().onCancel!()
    expect(doc.scrollTop).toBe(40)
    expect(host.symbols).not.toHaveBeenCalled()
  })

  it('★ 文档的源码列标题,看一眼不抢焦点,回车才抢;取消回到原来那一行', () => {
    const { reveal } = code('docs/a.md', '# 甲\n\n```sh\n# 不是标题\n```\n\n## 乙 **粗**\n\n正文', 9)
    document.getElementById('elsewhere')!.focus()
    document.getElementById('doc')!.remove()
    gotoOutline(host)
    expect(items().map((c) => [c.id, c.text, c.meta])).toEqual([['1', '甲', '第 1 行'], ['7', '乙 粗', '第 7 行']])
    expect(session().initialAt, '一开停在光标所在的那一节').toBe('7')
    source().follow!(items()[0])
    expect(reveal).toHaveBeenLastCalledWith(1, 1, { focus: false })
    void source().actions[0].run([items()[1]])
    expect(reveal).toHaveBeenLastCalledWith(7, 1, { focus: true })
    session().onCancel!()
    expect(reveal).toHaveBeenLastCalledWith(9, 3, { focus: false })
  })

  it('代码里还是符号;没有标题的文档说一声', () => {
    document.getElementById('doc')!.remove()
    document.getElementById('elsewhere')!.focus()
    const stop = registerCodeNavSite((): CodeNavSite => ({
      path: 'a.ts', projectId: 'p', text: () => '', focused: () => true, position: () => null
    }))
    gotoOutline(host)
    expect(host.symbols).toHaveBeenCalledOnce()
    stop()
    code('b.md', '一段话')
    gotoOutline(host)
    expect(currentMessage()).toContain('没有标题')
  })
})

describe('headingsOf', () => {
  it('两种写法的标题都收,代码块和 front matter 里的不算,行号照源文本数', () => {
    expect(headingsOf('---\nt: 1\n---\n\n甲\n===\n\n> ## 引用里的\n\n####\n')).toEqual([
      { text: '甲', depth: 1, line: 5 },
      { text: '引用里的', depth: 2, line: 8 }
    ])
  })
})
