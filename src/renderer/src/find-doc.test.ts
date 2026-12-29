// @vitest-environment jsdom
//
// ⌘F 在「右面板那份文档」这一侧(find-doc.ts)。
//
// ⚠️ **这个文件里没有一条在测查找本身** —— 查找是 `runChatFind`,它已经被 find-chat.test.ts
//    从计数到环形取模钉了一遍。这里钉的只有 find-doc.ts 自己多做的那两件事:
//      ① `docRootIn` 在给定容器里找出那份可搜的文档根;
//      ② `stampDocRows` 给顶层块补上 `data-row` —— **`flatten` 只认这个属性**,
//         不补的表现是"栏开出来了,搜什么都是 0/0"(不报错)。
//    所以最后一条用例是 stamp → flatten 的**往返**:它同时钉住"打了标"和"打的标 flatten
//    真的认",而这两件事分开测的话,把前缀写成空串这种错会两边都绿。
//
// 环境的洞同 find-chat.test.ts:jsdom 没有 `Range.getBoundingClientRect`,而 runChatFind
// 最后一步必然会问它。整段理由在那个文件头上,这里只照抄那一小段补丁。

import { beforeEach, describe, expect, it } from 'vitest'

// isearch 在模块加载时读 `window.api.platform` —— 桥先立、再动态 import(同 find-chat.test.ts)。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

const rp = Range.prototype as unknown as Record<string, unknown>
if (typeof rp['getBoundingClientRect'] !== 'function') {
  rp['getBoundingClientRect'] = () => new DOMRect(0, 0, 0, 0)
  rp['getClientRects'] = () => Object.assign([], { item: () => null })
}

const { DOC_ATTR, docRootIn, runDocFind, stampDocRows } = await import('./find-doc')
const { flatten } = await import('./isearch')

/**
 * 造一份 `MarkdownView` 渲染出来的样子:一层带 `data-find-doc` 的正文壳,底下一串顶层块。
 * 刻意用 `innerHTML` 而不是 createElement —— 真实那份就是 `dangerouslySetInnerHTML` 直出的,
 * 一个 `data-row` 都没有,而那正是这个文件要补的那块拼图。
 */
function makeDoc(html: string): HTMLElement {
  const pane = document.createElement('div')
  pane.setAttribute('data-focus-region', 'doc')
  const root = document.createElement('div')
  root.setAttribute(DOC_ATTR, '')
  root.innerHTML = html
  pane.appendChild(root)
  document.body.appendChild(pane)
  return pane
}

/** 同上,但直接给那份文档根 —— 下面绝大多数用例要的是它(省掉一串 `!`)。 */
function makeRoot(html: string): HTMLElement {
  const root = docRootIn(makeDoc(html))
  if (!root) throw new Error('makeDoc 造出来的容器里没有文档根 —— 用例的前提就不成立')
  return root
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('docRootIn', () => {
  it('在容器里找出带 data-find-doc 的那一层', () => {
    const pane = makeDoc('<p>一</p>')
    expect(docRootIn(pane)?.getAttribute(DOC_ATTR)).toBe('')
  })

  it('容器里没有文档 → null(调用方据此退回"这一路没得搜",不是抛)', () => {
    const empty = document.createElement('div')
    expect(docRootIn(empty)).toBeNull()
  })

  it('容器本身是 null(面板还没挂出来)→ null,不抛', () => {
    expect(docRootIn(null)).toBeNull()
  })
})

describe('stampDocRows', () => {
  it('插在正文里的评论卡不算一行,也不占号', () => {
    const root = makeRoot('<p>一</p><div class="rvchat-slot">一</div><p>二</p>')
    stampDocRows(root)
    expect([...root.children].map((el) => el.getAttribute('data-row'))).toEqual(['d0', null, 'd1'])
  })

  it('★ 给每个顶层块打一个各不相同的 data-row', () => {
    const root = makeRoot('<h1>标题</h1><p>正文</p><pre>代码</pre>')
    stampDocRows(root)
    const ids = [...root.children].map((el) => el.getAttribute('data-row'))
    expect(ids).toHaveLength(3)
    // ⚠️ 钉"两两不同"而不是钉具体的字符串:前缀是实现细节,但**打成同一个 id** 是真错 ——
    //    `findRow` 会永远返回第一个,表现是"搜第二个命中时视野跳回文档开头"。
    expect(new Set(ids).size).toBe(3)
    expect(ids.every((v) => typeof v === 'string' && v.length > 0)).toBe(true)
  })

  /**
   * ★ **幂等**。同一篇文档里连按 ⏎ 走命中时,每一记按键都会重新 stamp 一遍(打标是惰性的,
   * 理由在 find-doc.ts:mermaid 后处理会异步换掉顶层节点)。上一记打的标必须原样留着 ——
   * 换掉的话 `addrAt` 上一轮算出来的地址在这一轮就指不回同一个节点了。
   */
  it('★ 再打一遍不动已有的标(幂等)', () => {
    const root = makeRoot('<p>一</p><p>二</p>')
    stampDocRows(root)
    const first = [...root.children].map((el) => el.getAttribute('data-row'))
    stampDocRows(root)
    expect([...root.children].map((el) => el.getAttribute('data-row'))).toEqual(first)
  })

  /**
   * ★ 后处理换过节点之后,新来的那个也得打上。
   *
   * 这是"惰性打标"要解决的那个具体场景:svgbob / mermaid 的 effect 是 `import().then()`
   * **异步**把顶层 `<pre>` 整个换成 SVG 的。渲染时打的标会跟着被换掉的节点一起消失,而症状
   * 是"这篇文档里有图的时候,搜索只能搜到图之前的内容" —— 隐蔽得要命。
   */
  it('★★ 顶层节点被换掉之后再 stamp,新节点也有标', () => {
    const root = makeRoot('<p>一</p><pre>图</pre><p>三</p>')
    stampDocRows(root)
    const svg = document.createElement('figure')
    svg.textContent = '换成图了'
    root.replaceChild(svg, root.children[1] as Element)
    expect(svg.hasAttribute('data-row')).toBe(false)
    stampDocRows(root)
    expect(svg.getAttribute('data-row')).toBeTruthy()
    expect(new Set([...root.children].map((el) => el.getAttribute('data-row'))).size).toBe(3)
  })
})

describe('stamp → flatten 往返', () => {
  /**
   * ★★★ 这条是整个文件的主角:`flatten` 是 `scope.querySelectorAll('[data-row]')`,
   * **打了标它才看得见内容**。不打的话它返回空串 —— 而空串不会报错,只会让那条栏上的
   * 数字恒为 `0/0`,人还以为是自己搜的词不对。
   */
  it('★ 不打标时 flatten 什么都看不见', () => {
    const root = makeRoot('<p>重构</p><p>那一段</p>')
    expect(flatten(root).text).toBe('')
  })

  it('★ 打完标 flatten 认得出每一块正文', () => {
    const root = makeRoot('<p>重构</p><p>那一段</p>')
    stampDocRows(root)
    expect(flatten(root).text).toContain('重构')
    expect(flatten(root).text).toContain('那一段')
  })
})

describe('runDocFind', () => {
  it('★ 自己先打标,调用方不用管 —— 直接给出命中数', () => {
    const root = makeRoot('<p>找我 找我</p><p>还有一个找我</p>')
    expect(runDocFind(root, '找我', 0)).toEqual({ total: 3, at: 1 })
  })

  it('序号语义和对话那条逐字相同(0 起、越界环形取模)', () => {
    const root = makeRoot('<p>a</p><p>a</p>')
    expect(runDocFind(root, 'a', 1).at).toBe(2)
    // 越界绕回第一个 —— 这一条由 runChatFind 兑现,这里只是确认 runDocFind 没自作主张。
    expect(runDocFind(root, 'a', 2).at).toBe(1)
  })

  it('搜不到 → 0/0,不抛', () => {
    const root = makeRoot('<p>正文</p>')
    expect(runDocFind(root, '没有这个词', 0)).toEqual({ total: 0, at: 0 })
  })
})
