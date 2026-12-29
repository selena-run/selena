// @vitest-environment jsdom
//
// **html 预览那条查找的父侧接线**(find-html.ts)。
//
// 这个文件里没有一行查找逻辑 —— 真正的找在墙那边(shared/preview-bridge.ts 的注入脚本,
// 那份有自己的单测)。所以这里钉的是**接线上那三件会安静出错的事**:
//  ① 认哪枚 iframe —— `.editor__htmlview` 这个类名 pdf 也在用,判据必须是外面那层 doc 外壳;
//  ② **`event.source` 那道判据** —— 不透明源的 origin 是字符串 "null",谁都能是,所以
//     origin 在这条链路上不是判据。漏了这一道,页面里任何一个 iframe 都能改查找栏上的数字;
//  ③ 退订 —— 查找栏一关就得摘干净,不然切一次标签就多挂一个监听器。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { PREVIEW_BRIDGE_KEY } from '../../shared/preview-bridge'
import { clearHtmlFind, htmlFrameIn, onHtmlFound, runHtmlFind } from './find-html'
import type { FindTally } from './find-chat'

/** 造一块「右面板此刻那份 html 文档」的 DOM,返回那层 doc 外壳。 */
function mountHtmlDoc(): HTMLElement {
  document.body.innerHTML = `
    <div class="editor__doc" data-focus-region="doc" tabindex="-1">
      <div class="editor__htmlzoom" data-doc-path="a.html">
        <iframe class="editor__htmlview is-paper"></iframe>
      </div>
    </div>`
  return document.querySelector<HTMLElement>('[data-focus-region="doc"]')!
}

/** 冒充 iframe 报一条战果上来。`source` 是这几条测试的主角。 */
function post(data: unknown, source: unknown): void {
  const ev = new MessageEvent('message', { data })
  // MessageEvent 的构造器只收真 Window 当 source,自己按上去(同 preview-bridge.test.ts)。
  Object.defineProperty(ev, 'source', { value: source, configurable: true })
  window.dispatchEvent(ev)
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('htmlFrameIn', () => {
  it('★ 在那层 doc 外壳里找得到 html 预览那枚 iframe', () => {
    const anchor = mountHtmlDoc()
    expect(htmlFrameIn(anchor)?.tagName).toBe('IFRAME')
  })

  it('★★ pdf 那一枝选不中 —— 它共用同一个类名,但**没有那层 doc 外壳**', () => {
    // 这正是"判据不是类名,是调用方传进来的容器"那句话要挡的:pdf 也长着
    // `.editor__htmlview`,选中它的后果是 ⌘F 往一枚 PDFium 的 iframe 里 post 一句没人接的话,
    // 而查找栏就那么空着 —— 没有任何报错。
    document.body.innerHTML = `
      <div class="editor">
        <iframe class="editor__htmlview is-paper"></iframe>
      </div>`
    expect(htmlFrameIn(document.querySelector<HTMLElement>('[data-focus-region="doc"]'))).toBe(null)
  })

  it('★ 容器是 null(那块面板此刻没画)⇒ null,不许抛', () => {
    expect(htmlFrameIn(null)).toBe(null)
  })
})

describe('runHtmlFind / clearHtmlFind', () => {
  it('★ 递过去的是完整的 `(q, i)`,不是"往下走一步"(FindDriver 那条纪律)', () => {
    const frame = htmlFrameIn(mountHtmlDoc())!
    const send = vi.fn()
    Object.defineProperty(frame, 'contentWindow', { value: { postMessage: send }, configurable: true })

    runHtmlFind(frame, '照月', 2)
    expect(send).toHaveBeenCalledWith({ k: PREVIEW_BRIDGE_KEY, t: 'find', q: '照月', i: 2 }, '*')

    clearHtmlFind(frame)
    expect(send).toHaveBeenLastCalledWith({ k: PREVIEW_BRIDGE_KEY, t: 'findstop' }, '*')
  })

  it('★ iframe 还没加载好(contentWindow 为空)⇒ 静默落空,不许抛', () => {
    const frame = htmlFrameIn(mountHtmlDoc())!
    Object.defineProperty(frame, 'contentWindow', { value: null, configurable: true })
    expect(() => runHtmlFind(frame, '照月', 0)).not.toThrow()
    expect(() => clearHtmlFind(frame)).not.toThrow()
  })
})

describe('onHtmlFound', () => {
  /** 装好订阅,返回 [收到的战果, 退订]。 */
  function listen(anchor: HTMLElement | null): [FindTally[], () => void] {
    const got: FindTally[] = []
    const off = onHtmlFound(() => htmlFrameIn(anchor), (t) => got.push(t))
    return [got, off]
  }

  it('★ 那枚 iframe 报上来的战果接得住', () => {
    const anchor = mountHtmlDoc()
    const win = { postMessage(): void {} }
    Object.defineProperty(htmlFrameIn(anchor)!, 'contentWindow', { value: win, configurable: true })
    const [got, off] = listen(anchor)
    post({ k: PREVIEW_BRIDGE_KEY, t: 'found', total: 17, at: 3 }, win)
    off()
    expect(got).toEqual([{ total: 17, at: 3 }])
  })

  it('★★ 别的窗口报的一律不理 —— 判据是 `source`,不是 origin(不透明源的 origin 谁都能是)', () => {
    const anchor = mountHtmlDoc()
    Object.defineProperty(htmlFrameIn(anchor)!, 'contentWindow', {
      value: { postMessage(): void {} },
      configurable: true
    })
    const [got, off] = listen(anchor)
    post({ k: PREVIEW_BRIDGE_KEY, t: 'found', total: 9999, at: 1 }, { postMessage(): void {} })
    off()
    expect(got, '漏了这道判据,页面里任何一个 iframe 都能改查找栏上的数字').toEqual([])
  })

  it('★ 钥匙不对 / 不是 found / 数不是数 —— 三种都不理(预览页面自己也在 postMessage)', () => {
    const anchor = mountHtmlDoc()
    const win = { postMessage(): void {} }
    Object.defineProperty(htmlFrameIn(anchor)!, 'contentWindow', { value: win, configurable: true })
    const [got, off] = listen(anchor)
    post({ k: 'someone-elses-bus', t: 'found', total: 1, at: 1 }, win)
    post({ k: PREVIEW_BRIDGE_KEY, t: 'pos', path: '/a.html', hash: '', top: 0, nav: false }, win)
    post({ k: PREVIEW_BRIDGE_KEY, t: 'found', total: '17', at: 3 }, win)
    post('一个字符串', win)
    off()
    expect(got).toEqual([])
  })

  it('★ 退订之后不再回调(查找栏一关就得摘干净)', () => {
    const anchor = mountHtmlDoc()
    const win = { postMessage(): void {} }
    Object.defineProperty(htmlFrameIn(anchor)!, 'contentWindow', { value: win, configurable: true })
    const [got, off] = listen(anchor)
    off()
    post({ k: PREVIEW_BRIDGE_KEY, t: 'found', total: 5, at: 1 }, win)
    expect(got).toEqual([])
  })

  it('★★ iframe 是**每次现问**的 —— 刷新换掉一枚新的之后,数字还得跟着动', () => {
    // 定住那枚元素的表现:刷新 / 切源码 / 换文件之后查找栏上的数字再也不动了,而且没有报错。
    const anchor = mountHtmlDoc()
    const [got, off] = listen(anchor)

    const old = htmlFrameIn(anchor)!
    Object.defineProperty(old, 'contentWindow', { value: { postMessage(): void {} }, configurable: true })

    // 一次「刷新」= 换掉一枚全新的 iframe(React 那边是 `key={previewKey}` 变了)。
    old.remove()
    const fresh = document.createElement('iframe')
    fresh.className = 'editor__htmlview'
    const win2 = { postMessage(): void {} }
    Object.defineProperty(fresh, 'contentWindow', { value: win2, configurable: true })
    anchor.querySelector('.editor__htmlzoom')!.appendChild(fresh)

    post({ k: PREVIEW_BRIDGE_KEY, t: 'found', total: 4, at: 2 }, win2)
    off()
    expect(got).toEqual([{ total: 4, at: 2 }])
  })
})
