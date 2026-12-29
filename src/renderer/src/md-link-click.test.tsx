// @vitest-environment jsdom
//
// md 预览里点一个**相对链接**到底发生了什么 —— 2026-08-18 用户报「md 文档中的链接点击
// 没有反应」(CHAT-UX-BACKLOG.md 里的 `[比稿](design-mockups/butler-tasks.html)`)。
//
// 为什么纯函数测试(md-links.test.ts)不够:那个 bug **不在解析上**,在接线上 ——
// `<a>` 的 `.href` 早就被 DOM 拿**页面自己的 base URL** 解析过了,而委托当时只看它:
//   · 打包版 base 是 `file://…/out/renderer/` ⇒ classifyLink 返回 null ⇒ preventDefault
//     之后直接 return,**一动不动**;
//   · dev 版 base 是 `http://localhost:5173/` ⇒ 判成 localhost ⇒ 摊进右侧预览面板。
// 两种坏法都不报错,而且**跑 dev 时看到的表现和用户装的那版不一样** —— 只能靠这份钉住:
// 判据必须是原样 href + 面板挂的 data-md-base,不是 a.href。
//
// 照 butler-leave.test.tsx 的路子:文件级 docblock 开 jsdom,真挂载 + act(),不引
// testing-library。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LinkLayer } from './link-open'
import { rehypeFileMentions, setFileMentionOpener } from './file-mentions'
import { currentMessage, resetEcho } from './echo'
import { MarkdownView } from './ui-shared'
import ReactMarkdown from 'react-markdown'
import { CHAT_REMARK_PLUGINS } from './md-chat-remark'

// ⚠️ `vi.hoisted` 而不是 beforeEach:ui-shared 在**模块加载那一刻**就读 `window.api.platform`
// (kbRef 的初值),而 ESM 的 import 全部排在 beforeEach 前面 —— 晚一步整个文件都 import 不进来。
const { openExternal, openInApp, opened, onLocal } = vi.hoisted(() => {
  const fns = {
    openExternal: vi.fn(),
    openInApp: vi.fn(),
    /** 落到编辑器的那一下(App 真正注册的是 openFileMentionAt)。 */
    opened: vi.fn(),
    /** localhost 那一下(App 真正接的是右侧预览面板)。 */
    onLocal: vi.fn()
  }
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    browser: {
      open: fns.openInApp,
      openExternal: fns.openExternal,
      openWith: vi.fn(async () => true),
      // LinkLayer 启动 2s 后探一次「用什么程序打开」的候选 —— 这里给空表就够。
      apps: vi.fn(async () => [])
    },
    clipboard: { writeText: vi.fn() }
  }
  return fns
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

/**
 * 一块 md 预览 + 全局链接委托,和真实运行时同一个组合。
 *
 * ⚠️ 参数仍然是**目录**(这一整份测试问的就是"相对链接顺着哪个目录解析"),而 MarkdownView
 * 2026-09-07 起收的是**文件**(`path`,它自己派生目录 —— 见那儿的 @param path)。所以在这里
 * 拼一个文件名进去:`''` ⇒ 根下的 `doc.md`、`'docs/arch'` ⇒ `docs/arch/doc.md`、
 * `undefined` ⇒ 仍然不传(方案 tab / 秘书那块那一支)。这么写而不是把 11 个调用点全改成
 * 路径,是因为测试名和断言里说的都是目录,改完之后它们就对不上了。
 */
function mount(baseDir: string | undefined, md: string): void {
  const path = baseDir === undefined ? undefined : baseDir ? `${baseDir}/doc.md` : 'doc.md'
  act(() => {
    root = createRoot(host)
    root.render(
      <>
        <MarkdownView className="markdown-body" path={path} text={md} />
        <LinkLayer onLocal={onLocal} />
      </>
    )
  })
}

/**
 * 一块**会话时间线** + 全局链接委托。
 *
 * ⚠️ 故意不复用 `MarkdownView`:时间线走的是它自己的 react-markdown + 模块级 MD_COMPONENTS,
 * 属性挂在 `.chat__log` 那一层(App.tsx)。这里复刻的就是那两个属性 —— 换了实现方式,
 * 只要这两个属性还在同一层上,这份测试就仍然成立。
 */
function mountChat(projectDir: string, html: string): void {
  act(() => {
    root = createRoot(host)
    root.render(
      <>
        <div className="chat__log" data-md-base="" data-md-root={projectDir} dangerouslySetInnerHTML={{ __html: html }} />
        <LinkLayer onLocal={onLocal} />
      </>
    )
  })
}

/** 真的派发一次左键点击(冒泡到 document 的捕获委托上)。 */
function click(a: Element): MouseEvent {
  const e = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
  act(() => {
    a.dispatchEvent(e)
  })
  return e
}

function anchor(href: string): HTMLAnchorElement {
  const a = host.querySelector(`a[href="${href}"]`)
  if (!(a instanceof HTMLAnchorElement)) throw new Error(`没渲染出 href=${href} 的链接`)
  return a
}

/**
 * 被滚进视图的那些元素的 id(没有 id 就记 className)。
 *
 * jsdom **没有** `scrollIntoView`(它不做布局),所以得自己插一个 —— 顺带这也是判据:
 * 「跳转成功」= 那个标题被滚了,而不是「有没有报错」。
 */
const scrolled: string[] = []
/** 同一批,但留着元素本身 —— 「滚的是哪一块正文里的那个」只有它答得上(见同名标题那条)。 */
const scrolledEls: Element[] = []

beforeEach(() => {
  vi.clearAllMocks()
  resetEcho()
  scrolled.length = 0
  scrolledEls.length = 0
  Element.prototype.scrollIntoView = function (this: Element): void {
    scrolled.push(this.id || this.className)
    scrolledEls.push(this)
  }
  setFileMentionOpener((path) => opened(path))
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setFileMentionOpener(null)
  resetEcho()
})

describe('md 预览里的相对链接', () => {
  it('★ 用户报的那条:落到项目里的那个文件,而不是一动不动', () => {
    mount('', '见 [比稿](design-mockups/butler-tasks.html)')
    const a = anchor('design-mockups/butler-tasks.html')
    // 前提复核:`.href` 已经被 DOM 按**页面自己的 base**解析成一个和这份 md 毫无关系的
    // 绝对 URL 了(jsdom 里是 http://localhost:3000/,真机是 file:// 或 vite 那个端口)
    // —— 委托要是看它,就是这个 bug 本身。
    expect(a.href).toMatch(/^https?:\/\/[^/]+\/design-mockups\/butler-tasks\.html$/)
    const e = click(a)
    expect(opened).toHaveBeenCalledWith('design-mockups/butler-tasks.html')
    expect(e.defaultPrevented).toBe(true) // 不许再走 top-level 导航
    expect(onLocal).not.toHaveBeenCalled() // 更不许当成 localhost 摊进右侧预览
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('子目录里的 md,顺着自己那一层解析', () => {
    mount('docs/arch', '见 [上一层](../DESIGN.md) 和 [同层](notes.md)')
    click(anchor('../DESIGN.md'))
    expect(opened).toHaveBeenCalledWith('docs/DESIGN.md')
    click(anchor('notes.md'))
    expect(opened).toHaveBeenCalledWith('docs/arch/notes.md')
  })

  it('外链照旧交给打开策略,没被这条新路吃掉', () => {
    mount('', '见 [文档](https://example.com/x.html)')
    click(anchor('https://example.com/x.html'))
    expect(openExternal).toHaveBeenCalledWith('https://example.com/x.html') // 默认档=系统浏览器
    expect(openInApp).not.toHaveBeenCalled()
    expect(opened).not.toHaveBeenCalled()
  })

  it('localhost 仍然进右侧预览', () => {
    mount('', '见 [本地](http://localhost:5173/)')
    click(anchor('http://localhost:5173/'))
    expect(onLocal).toHaveBeenCalledWith('http://localhost:5173/')
    expect(opened).not.toHaveBeenCalled()
  })

  it('没给 baseDir 的面板(方案 tab / 秘书)行为一个字没变', () => {
    // 那儿的正文不是某个文件的内容,"相对于哪"无从谈起 —— 老路(按页面 base 解析后
    // 交给链接策略)保持原样,别替人猜一个项目内路径去开。
    mount(undefined, '见 [比稿](design-mockups/butler-tasks.html)')
    click(anchor('design-mockups/butler-tasks.html'))
    expect(opened).not.toHaveBeenCalled()
    // jsdom 里 base 是 localhost ⇒ 走 onLocal;真机上是 file:// ⇒ 两条都不走。断言的是
    // "没落到编辑器",而不是它到底去了哪。
    expect(openExternal).not.toHaveBeenCalled()
  })
})

// —— 编辑模式下的链接短路(2026-09-30,「预览页可编辑」阶段 2)——
//
// `editMode` 开着时单击正文任意一块都该直接开块编辑,链接跳转这条老路得让路:`onClick`
// 命中 `data-md-edit-mode="1"` 的正文就只 `preventDefault()`(挡掉浏览器/系统层面的默认
// 导航),不再往下走 `opened`/`onLocal`/`openExternal` 那几条——同时**不 `stopPropagation`**,
// 让事件照常冒泡到 `useBlockEdit` 挂在 `host` 上的单击监听。这里只钉「链接不再导航」这一半,
// 「冒泡到块编辑」那一半在 md-block-edit.test.tsx 的 B8b。
describe('md 预览里编辑模式下的链接', () => {
  it('★ 单击链接不导航——不落编辑器,也不当 localhost/外链处理', () => {
    act(() => {
      root = createRoot(host)
      root.render(
        <>
          <MarkdownView className="markdown-body" path="doc.md" text="见 [比稿](design-mockups/butler-tasks.html)" onEdit={() => {}} editMode />
          <LinkLayer onLocal={onLocal} />
        </>
      )
    })
    const a = anchor('design-mockups/butler-tasks.html')
    const e = click(a)
    expect(e.defaultPrevented).toBe(true) // 挡掉默认导航
    expect(opened).not.toHaveBeenCalled()
    expect(onLocal).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('关掉编辑模式,同一个链接照常落编辑器——短路只在 editMode 开着时生效', () => {
    act(() => {
      root = createRoot(host)
      root.render(
        <>
          <MarkdownView className="markdown-body" path="doc.md" text="见 [比稿](design-mockups/butler-tasks.html)" onEdit={() => {}} />
          <LinkLayer onLocal={onLocal} />
        </>
      )
    })
    click(anchor('design-mockups/butler-tasks.html'))
    expect(opened).toHaveBeenCalledWith('design-mockups/butler-tasks.html')
  })
})

// —— A 组 · 页内锚点 ——
//
// 2026-08-31 用户报「预览文档中的链接为什么点击不跳转」(SKIN-DESIGN.md 顶部「先读这一节」
// 里那两条 `[§11 阶段 0](#…)`)。**两处各缺一半**,单修一处都还是不动:
//   · 解析层:marked v5 起不再给标题生成 id ⇒ 锚点压根没有落点(修在 shared/markdown.ts,
//     规则钉在 shared/markdown.test.ts);
//   · 接线层:委托对 `#` 开头的一律 `return null`「交给浏览器滚」,而浏览器找不到 id 就只是
//     给 `file://…/index.html` 挂个 hash —— **静默,一动不动**(修在 link-open.tsx 的 anchorJump)。
// 这一组钉的是后半截 + 两截接得上。

/** 那份文档顶部的形状:一条锚点链接 + 它指向的标题。 */
const DOC = '见 [§11 阶段 0](#11-实施一段骨架--一个循环不是五期瀑布)\n\n## §11 实施:一段骨架 + 一个循环,不是五期瀑布\n'

/** 正文里第一条页内锚点链接(marked 把 href 里的中文百分号转义了,按前缀找)。 */
function hashLink(scope: ParentNode = host): HTMLAnchorElement {
  const a = scope.querySelector('a[href^="#"]')
  if (!(a instanceof HTMLAnchorElement)) throw new Error('没渲染出页内锚点链接')
  return a
}

/** 一个**必须存在**的元素。比 `!` 好读:没渲染出来时报的是哪个选择器空了。 */
function one(scope: ParentNode, sel: string): HTMLElement {
  const el = scope.querySelector(sel)
  if (!(el instanceof HTMLElement)) throw new Error(`没渲染出 ${sel}`)
  return el
}

describe('md 预览里的页内锚点', () => {
  it('★ 用户报的那条:滚到那个标题,而不是一动不动', () => {
    mount('', DOC)
    const a = hashLink()
    // 前提复核:href 是**百分号转义过的**(marked 的输出),而标题 id 里是原样中文 ——
    // 少一次 decodeURIComponent 就又变成"找不到"。
    expect(a.getAttribute('href')).toContain('%')
    const e = click(a)
    expect(scrolled).toEqual(['11-实施一段骨架--一个循环不是五期瀑布'])
    expect(e.defaultPrevented).toBe(true) // 不许再给页面挂 hash(打包版那是个 file:// URL)
    expect(opened).not.toHaveBeenCalled()
    expect(onLocal).not.toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('★ 落点限定在**自己那块正文**里 —— 同屏另一块里的同名标题不算', () => {
    // 真实布局里同屏常有两块 markdown(会话时间线 + 右侧预览),标题重名很常见。
    act(() => {
      root = createRoot(host)
      root.render(
        <>
          <MarkdownView className="markdown-body" path="a.md" text={'## 做法\n'} />
          <MarkdownView className="markdown-body" path="docs/b.md" text={'跳 [做法](#做法)\n\n## 做法\n'} />
          <LinkLayer onLocal={onLocal} />
        </>
      )
    })
    const first = one(host, '.markdown-body:nth-of-type(1)')
    const second = one(host, '.markdown-body:nth-of-type(2)')
    click(hashLink(second))
    expect(scrolled).toEqual(['做法'])
    // 判据是**滚的那个元素住在哪块里**:两个标题的 id 一模一样,只对比 id 的话
    // "按 document 找、跳到另一块里去"照样绿。
    const jumped = scrolledEls[0] ?? null
    expect(second.contains(jumped)).toBe(true)
    expect(first.contains(jumped)).toBe(false)
  })

  it('★ 锚点不存在时在回显区说一句 —— 这个 bug 之所以拖到现在,就是因为它是静默的', () => {
    // 文档里手写成 `#§11-…`(带 § )正是用户那份 md 的原样写法:GitHub 会把 § 删掉,
    // 所以这条锚点在 GitHub 上也是坏的。我们不替它猜,但必须让点的人知道发生了什么。
    mount('', '见 [§11](#§11-实施一段骨架--一个循环不是五期瀑布)\n\n## §11 实施:一段骨架 + 一个循环,不是五期瀑布\n')
    const e = click(hashLink())
    expect(scrolled).toEqual([])
    expect(currentMessage()).toContain('没有')
    expect(currentMessage()).toContain('§11-实施一段骨架--一个循环不是五期瀑布')
    expect(e.defaultPrevented).toBe(true)
  })

  it('`#` 和 `#top` = 回到这块正文的顶部(它住在别人的滚动容器里时)', () => {
    mount('', '回 [顶部](#top) 和 [顶](#)\n\n## 章\n')
    click(one(host, 'a[href="#top"]'))
    click(one(host, 'a[href="#"]'))
    expect(scrolled).toEqual(['markdown-body', 'markdown-body']) // 记的是 className(那块正文自己)
  })

  it('★ 这块正文**自己**就是滚动容器时,回顶部走 scrollTo —— 不是 scrollIntoView', () => {
    // md 预览的 `.editor__mdview` 是 `overflow: auto`(styles.css:6198)。对滚动容器自己调
    // scrollIntoView = 「把它滚进它父级的视野」,父级不滚 ⇒ 什么都不发生。这条钉住那一支。
    mount('', '回 [顶部](#top)\n')
    const box = one(host, '.markdown-body')
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 600 })
    const scrollTo = vi.fn()
    Object.defineProperty(box, 'scrollTo', { configurable: true, value: scrollTo })
    click(one(host, 'a[href="#top"]'))
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })
    expect(scrolled).toEqual([]) // 没走那条在这儿无效的路
  })

  it('页内锚点右键**不弹**打开菜单 —— 那几项对它一条都不成立', () => {
    mount('', DOC)
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    act(() => {
      hashLink().dispatchEvent(e)
    })
    expect(e.defaultPrevented).toBe(false)
    expect(document.querySelector('.linkmenu')).toBeNull()
  })

  it('正文外的 `<a href="#">`(UI 自己的)行为一个字没变 —— 不接管、不报错', () => {
    act(() => {
      root = createRoot(host)
      root.render(
        <>
          <a href="#">按钮式链接</a>
          <LinkLayer onLocal={onLocal} />
        </>
      )
    })
    const e = click(hashLink())
    expect(scrolled).toEqual([])
    expect(currentMessage()).toBe('')
    expect(e.defaultPrevented).toBe(false)
  })

  // 2026-09-30 用户报「右侧菜单有些菜单项点击没有反应」:标题在折叠的 <details> 里,
  // querySelectorAll 照样能找到它(TOC 因此正常列出这一条),可折叠内容是浏览器原生
  // `display: none` —— scrollIntoView 在这种元素上是静默空操作,和"锚点不存在"长得
  // 一模一样。修法是滚之前先把挡路的 <details> 展开。
  it('★ 标题在折叠的 <details> 里:先展开再滚,不是静默不动', () => {
    const doc = [
      '见 [跳转](#目标标题)',
      '',
      '<details><summary>点开看</summary>',
      '',
      '## 目标标题',
      '',
      '</details>'
    ].join('\n')
    mount('', doc)
    const details = one(host, 'details')
    expect((details as HTMLDetailsElement).open).toBe(false) // 前提:渲染出来默认是折叠的
    const heading = one(host, '#目标标题')
    click(hashLink())
    expect((details as HTMLDetailsElement).open).toBe(true)
    expect(scrolledEls).toContain(heading)
  })

  it('折叠的 <details> 嵌套两层,两层都要展开', () => {
    const doc = [
      '见 [跳转](#目标标题)',
      '',
      '<details><summary>外层</summary>',
      '',
      '<details><summary>内层</summary>',
      '',
      '## 目标标题',
      '',
      '</details>',
      '',
      '</details>'
    ].join('\n')
    mount('', doc)
    const detailsEls = [...host.querySelectorAll('details')] as HTMLDetailsElement[]
    expect(detailsEls.every((d) => !d.open)).toBe(true)
    click(hashLink())
    expect(detailsEls.every((d) => d.open)).toBe(true)
  })
})

// —— H 组 · 会话时间线 ——
//
// 用户 2026-08-18 原话:「点击会话中的链接时(html、md)是在代码中打开对应文件,右侧显示内容,
// 不需要靠预览 tab 来展示」。病根和上面 md 预览那半一模一样(时间线没挂 data-md-base),
// 只是编辑器那半在 16ce6d1 修掉了、会话这半没修。

const PROJ = '/Users/zhangsan/workspace/selena'

describe('会话时间线里的文件链接', () => {
  it('★ 相对链接落编辑器,不摊进右侧预览', () => {
    mountChat(PROJ, '改在 <a href="src/main/devserver.ts">src/main/devserver.ts</a> 里')
    const a = anchor('src/main/devserver.ts')
    // 前提复核:`.href` 又一次被页面 base 污染了 —— 委托看的必须是原样 href。
    expect(a.href).toMatch(/^https?:\/\/[^/]+\/src\/main\/devserver\.ts$/)
    const e = click(a)
    expect(opened).toHaveBeenCalledWith('src/main/devserver.ts')
    expect(e.defaultPrevented).toBe(true)
    expect(onLocal).not.toHaveBeenCalled()
  })

  it('★ 项目根开头的绝对路径也落编辑器(她引用文件最常用的写法)', () => {
    mountChat(PROJ, `见 <a href="${PROJ}/README.md">README</a>`)
    click(anchor(`${PROJ}/README.md`))
    expect(opened).toHaveBeenCalledWith('README.md')
  })

  it('★ 项目外的绝对路径开不了 —— 正文里出现什么不完全由她决定', () => {
    mountChat(PROJ, '看 <a href="/etc/passwd">/etc/passwd</a>')
    click(anchor('/etc/passwd'))
    expect(opened).not.toHaveBeenCalled()
  })

  it('localhost 仍然进右侧预览 —— 这一条没被新路吃掉', () => {
    mountChat(PROJ, '起好了 <a href="http://127.0.0.1:5173/">127.0.0.1:5173</a>')
    click(anchor('http://127.0.0.1:5173/'))
    expect(onLocal).toHaveBeenCalledWith('http://127.0.0.1:5173/')
    expect(opened).not.toHaveBeenCalled()
  })

  it('外链照旧走打开策略', () => {
    mountChat(PROJ, '见 <a href="https://example.com/x">文档</a>')
    click(anchor('https://example.com/x'))
    expect(openExternal).toHaveBeenCalledWith('https://example.com/x')
    expect(opened).not.toHaveBeenCalled()
  })

  it('文件链接右键**不弹**「用系统浏览器打开」那张菜单', () => {
    // link-open.tsx 的 onContextMenu 里那句早退(docLinkFromEvent 命中就 return)——
    // 挂上属性之后自动生效,这份钉住它别被改回去。
    mountChat(PROJ, '改 <a href="src/main/devserver.ts">devserver.ts</a>')
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    act(() => {
      anchor('src/main/devserver.ts').dispatchEvent(e)
    })
    expect(e.defaultPrevented).toBe(false)
    expect(document.querySelector('.linkmenu')).toBeNull()
  })
})

// —— 反引号里的 URL(2026-12-21,shared/md-code-url.ts)——
//
// 这一组走**真的** react-markdown + 聊天那份 remark 清单 + rehypeFileMentions,而不是上面 mountChat
// 那种手写 HTML:要钉的正是"remark 包出来的 `<a><code>` 被 LinkLayer 接住",以及文件提及那一层
// 没把 `localhost:8181` 认成「localhost 文件第 8181 行」(那样 code 上会挂 data-file-path,
// 点一下既开链接又开文件)。
function mountChatMd(md: string): void {
  act(() => {
    root = createRoot(host)
    root.render(
      <>
        <div className="chat__log" data-md-base="" data-md-root={PROJ}>
          <ReactMarkdown remarkPlugins={CHAT_REMARK_PLUGINS} rehypePlugins={[rehypeFileMentions]}>
            {md}
          </ReactMarkdown>
        </div>
        <LinkLayer onLocal={onLocal} />
      </>
    )
  })
}

describe('会话时间线里反引号包着的 URL', () => {
  it('★ 外部地址:渲染成 <a><code>,点了走打开策略', () => {
    mountChatMd('服务在 `http://devhost:8181` 上')
    const a = anchor('http://devhost:8181')
    expect(a.querySelector('code')?.textContent).toBe('http://devhost:8181')
    const e = click(a.querySelector('code')!)
    expect(e.defaultPrevented).toBe(true)
    expect(openExternal).toHaveBeenCalledWith('http://devhost:8181/')
    expect(opened).not.toHaveBeenCalled()
  })

  it('★ 不带协议的 localhost:端口 进右侧预览,也没被当成文件', () => {
    mountChatMd('起好了:`localhost:8181`')
    const a = anchor('http://localhost:8181')
    expect(a.querySelector('code')?.hasAttribute('data-file-path')).toBe(false)
    click(a.querySelector('code')!)
    expect(onLocal).toHaveBeenCalledWith('http://localhost:8181/')
    expect(opened).not.toHaveBeenCalled()
  })

  it('命令和占位不变成链接', () => {
    mountChatMd('跑 `curl http://127.0.0.1:8181/a`,再开 `http://<NAS IP>:8181`')
    expect(host.querySelectorAll('.chat__log a')).toHaveLength(0)
    expect(host.querySelectorAll('.chat__log code')).toHaveLength(2)
  })
})
