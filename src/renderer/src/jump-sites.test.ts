// @vitest-environment jsdom
//
// 跳转栈**碰 DOM 的那一半**(jump-sites.ts):「我此刻在哪儿」与「把我送回那儿」。
// 规则那一半是纯函数,单测在 emacs/jump-ring.test.ts —— 那份全绿,而用户报的
// 「预览文档的后退和前进没有效果」整个坏在这一半上,因为这个文件一条测试都没有。
//
// 坏法(2026-09-08 定位):采集当前位置时,「我在看哪份文档」是从**焦点所在那块区域**
// (`data-focus-region`)里 querySelector 出来的,而 `data-focus-region="editor"` 只挂在
// 「代码」tab 的**左列文件树**上(editor/index.tsx:1652);md 预览住在它的**兄弟**
// `.editor__main` 里,压根不在任何区域里面。于是:
//   · 采集到的 JumpSite 是 region/file/anchor/scrollTop **全空**的一条;
//   · 全空 ⇒ sameSite 恒等 ⇒ pushJump 的去重把同一份文档里每一次锚点跳转都吞掉;
//   · 全空 ⇒ restoreSite 无事可做 ⇒ 工具条上那两颗 ←→ 点了**一点反应都没有**。
// 而且它是静默的:按钮照旧画出来(环里有过一条空位置),ends 也照旧是 true。
//
// 这份测试钉三件事,都按**真实 DOM 形状**搭(左列带区域锚点、文档在兄弟节点里):
//  ① 焦点在正文里(点了链接)⇒ 采得到那份文档 + 停在哪一节;
//  ② 焦点在工具条按钮上(**点 ← 的那一下就是这个状态**)⇒ 采的还是那份文档;
//  ③ 同一份文档里两处采出来的位置**不相等**(否则 pushJump 去重吞掉,环永远是空的);
//  ④ restoreSite 拿着这样一条位置,真的把那一节滚进视野。
//
// 代码 / 输入框 / 对话记录三种地方另有一组:回来时**光标**得在原处,不只是滚动条在原处。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { sameSite } from './emacs/jump-ring'

// jump-sites → ui-shared(focusRegion),而 ui-shared 在**模块加载那一刻**就读
// window.api.platform(同 md-toc.test.tsx / jump-nav.test.tsx 里那段)。
vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})

const { currentSite, currentSiteAt, noteDocText, restoreSite, DOC_GOTO_EVENT } = await import('./jump-sites')
const { registerLocalRunner } = await import('./local-command')
const { pointOf, setPoint } = await import('./point')
type DocGoto = import('./jump-sites').DocGoto

/** 被 scrollIntoView 的元素(jsdom 没有这个方法 —— 自己插一个,它也是判据)。 */
let scrolled: Element[] = []

/**
 * 「代码」tab 的真实骨架(editor/index.tsx:1639-1881):
 *
 *   .editor
 *     .editor__top
 *       .editor__tree[data-focus-region="editor"]   ← 区域锚点**只在这一列上**
 *         .editor__tree-files[data-focus-region="filetree"] > .ftree__row.is-selected[data-rel]
 *       .editor__main                               ← 文档在这儿,和上面那列是**兄弟**
 *         .editor__bar > button                     ← 工具条(← → 就在这儿)
 *         .editor__mdview[data-doc-path]            ← 滚动容器(ui-shared.tsx:336)
 *           .mdview-zoom > 正文
 */
function mountCodeTab(path = 'docs/a.md'): void {
  document.body.innerHTML = `
    <div class="editor" data-project="p1">
      <div class="editor__top">
        <div class="editor__tree" data-focus-region="editor" tabindex="-1">
          <div class="editor__tree-files" data-focus-region="filetree">
            <div class="ftree__row is-selected" data-rel="${path}" tabindex="-1"></div>
          </div>
        </div>
        <div class="editor__main">
          <div class="editor__bar"><button id="back" type="button">←</button></div>
          <div class="mdview-wrap">
            <div class="editor__mdview" data-md-base="docs" data-doc-path="${path}">
              <div class="mdview-zoom">
                <h2 id="s1">第一节</h2>
                <p><a id="lnk" href="#s2">去第二节</a></p>
                <h2 id="s2">第二节</h2>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>`
}

/**
 * 同一块面板换成 **html 预览**(editor/index.tsx:2115 / monaco-views.tsx:743):
 * `data-doc-path` 挂在 `.editor__htmlzoom` 那层外壳上,里面是一枚 sandbox 的 iframe。
 * 那是个**不透明源** —— 里面的标题/滚动位置从这边一个字都读不到。
 *
 * `reported` = iframe 里那座桥(html-doc-bridge.ts)报上来的位置。**不给就是桥没跑起来**
 * (页面自带 CSP 禁内联脚本、或者还没报第一条话):那一档只该采到"哪一份 html"。
 */
function mountHtmlPreview(path = 'design-mockups/x.html', reported?: { anchor: string; top: number }): void {
  const bridged = reported ? ` data-doc-anchor="${reported.anchor}" data-doc-scroll="${reported.top}"` : ''
  document.body.innerHTML = `
    <div class="editor" data-project="p1">
      <div class="editor__top">
        <div class="editor__tree" data-focus-region="editor" tabindex="-1"></div>
        <div class="editor__main">
          <div class="editor__bar"><button id="back" type="button">←</button></div>
          <div class="editor__htmlzoom" data-doc-path="${path}"${bridged}>
            <iframe id="frame" class="editor__htmlview" sandbox="allow-scripts"></iframe>
          </div>
        </div>
      </div>
    </div>`
}

/**
 * 「代码」tab 里的代码编辑器(editor/index.tsx 的 `.editor__code` + monaco-views 的 CodeEditor)。
 * 滚动是编辑器自己报到壳上的,行列问登记在壳上的那一个 —— Monaco 的光标从 DOM 上一个字都读不到。
 */
function mountCodeEditor(at: { line: number; column: number; top: number }, path = 'src/a.ts'): void {
  document.body.innerHTML = `
    <div class="editor" data-project="p1">
      <div class="editor__tree" data-focus-region="editor" tabindex="-1"></div>
      <div class="editor__code" data-focus-region="code">
        <div class="editor__monaco" data-doc-path="${path}" data-doc-anchor="" data-doc-scroll="${at.top}"
        ><textarea id="ime"></textarea></div>
      </div>
    </div>`
  registerLocalRunner(doc(), {
    run: () => 'unknown',
    where: () => ({ path, line: at.line, column: at.column, selection: null, text: '' })
  })
}

const doc = (): HTMLElement => document.querySelector<HTMLElement>('[data-doc-path]')!

/**
 * 「这一块**在屏幕上**」。jsdom 不做布局,`getClientRects()` 恒为空 —— 也就是默认状态下
 * 一切都算"看不见"(那正好是 firstVisible / showingSite 那两处退回第一个的兜底路径)。
 * 要测"看得见"这一档就得自己按住。
 */
function show(el: Element): void {
  el.getClientRects = (() => [{}]) as unknown as () => DOMRectList
}

/**
 * jsdom 不做布局(所有 rect 都是 0),而「停在哪一节」量的就是标题相对滚动容器上沿的偏移
 * —— 不摆一下的话 activeHeading 永远给最后一条,①③ 两条都测不出真东西。
 *
 * 摆法:`at` 那个标题及它之前的贴在上沿(0),之后的都在下面很远(999)。
 */
function stopAt(at: string): void {
  const host = doc()
  host.getBoundingClientRect = (() => ({ top: 0 })) as unknown as () => DOMRect
  const hs = [...host.querySelectorAll('h2')]
  let past = false
  for (const h of hs) {
    const top = past ? 999 : 0
    h.getBoundingClientRect = (() => ({ top })) as unknown as () => DOMRect
    if (h.id === at) past = true
  }
}

beforeEach(() => {
  scrolled = []
  Element.prototype.scrollIntoView = function scrollIntoViewStub(this: Element): void {
    scrolled.push(this)
  }
  // seek() 走 rAF —— 别让它真等一帧:同步跑就行。配一个**会走的** performance.now
  // (每问一次前进 100ms),这样"找不到 ⇒ 一路重试到 1500ms 超时再兜底"那条路也走得完
  // (同步 rAF + 恒定的 now = 无限递归爆栈)。
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
    cb(0)
    return 0
  })
  let now = 0
  vi.stubGlobal('performance', { now: () => (now += 100) })
  mountCodeTab()
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('currentSite —— 我此刻在哪儿', () => {
  it('★ 焦点在正文里的链接上 ⇒ 采到「哪份文档 + 哪一节」', () => {
    stopAt('s1')
    document.querySelector<HTMLElement>('#lnk')!.focus()
    const site = currentSite('p1', 't1')
    expect(site.file, '这条是链接点下去那一刻的采集点(link-open 的 noteJump)').toBe('docs/a.md')
    expect(site.anchor).toBe('s1')
  })

  it('★ 焦点在工具条那颗按钮上 ⇒ 采的还是那份文档(**点 ← 的那一下就是这个状态**)', () => {
    stopAt('s2')
    document.querySelector<HTMLElement>('#back')!.focus()
    const site = currentSite('p1', 't1')
    expect(site.file, '按钮不在任何 data-focus-region 里 —— 这正是那个 bug 的入口').toBe('docs/a.md')
    expect(site.anchor).toBe('s2')
  })

  it('★ 焦点在对话区、右侧只是**恰好**摊着一份文档 ⇒ 采的是对话那块,不是那份文档', () => {
    document.body.innerHTML = `
      <div class="panes">
        <div class="chat__log" data-focus-region="chat" tabindex="-1"><div id="row">话</div></div>
        <div class="editor__mdview" data-doc-path="docs/a.md"><h2 id="s1">第一节</h2></div>
      </div>`
    document.querySelector<HTMLElement>('.chat__log')!.focus()
    const site = currentSite('p1', 't1')
    expect(site.region).toBe('chat')
    expect(site.file, '往上爬找文档不能爬出焦点所在那块区域(见 docHostNear 的 ⚠️)').toBeUndefined()
    expect(site.anchor).toBeUndefined()
  })

  // ⌥M j e 之后焦点就在这儿(树行),再跳走时采的就是这一格。
  it('★ 焦点在文件树的行上 ⇒ 采到「代码编辑器 + 选中的那个文件」,⌥, 回得来', () => {
    const row = document.querySelector<HTMLElement>('.ftree__row')!
    row.focus()
    const site = currentSite('p1', 't1')
    expect(site).toMatchObject({ region: 'editor', file: 'docs/a.md' })
    row.blur()
    restoreSite(site, vi.fn(), { focus: true })
    expect(document.querySelector('.editor__tree')!.contains(document.activeElement), '焦点真的回到这一列').toBe(true)
  })

  // 左列和代码各滚各的。记成左列的滚动量,回来时会被当成代码的,正看着的第 500 行就丢了。
  it('★ 焦点在树行上、右边开着代码:记的是代码滚到哪儿,不是文件树滚到哪儿', () => {
    mountCodeTab()
    document.querySelector('.editor__main')!.innerHTML =
      '<div class="editor__monaco" data-doc-path="docs/a.md" data-doc-anchor="" data-doc-scroll="9000"></div>'
    const tree = document.querySelector('.editor__tree')!
    Object.defineProperties(tree, { scrollHeight: { value: 800 }, clientHeight: { value: 200 } })
    tree.scrollTop = 40
    const sent = vi.fn()
    doc().addEventListener(DOC_GOTO_EVENT, (e) => sent((e as CustomEvent<DocGoto>).detail.scrollTop))
    document.querySelector<HTMLElement>('.ftree__row')!.focus()
    restoreSite(currentSite('p1', 't1'), vi.fn(), { focus: true })
    expect(sent.mock.calls).toEqual([[9000]])
  })

  it('★ 别的项目那块常驻面板排在前面也不认错:选中的文件只在焦点所在那一列里找', () => {
    const other = '<div class="editor is-hidden"><div class="editor__tree"><div class="ftree__row is-selected" data-rel="other.ts"></div></div></div>'
    document.body.insertAdjacentHTML('afterbegin', other)
    document.querySelector<HTMLElement>('.ftree__row[tabindex]')!.focus()
    expect(currentSite('p1', 't1').file).toBe('docs/a.md')
  })

  it('★ html 预览、桥没跑起来:采到那份 html,anchor 只能是空(从这边读不到 iframe 内部)', () => {
    mountHtmlPreview()
    document.querySelector<HTMLElement>('#back')!.focus()
    const site = currentSite('p1', 't1')
    expect(site.file).toBe('design-mockups/x.html')
    expect(site.anchor, '页面自带 CSP 把桥拦下时就是这一档 —— 退回"哪一份文件"的粒度').toBeUndefined()
  })

  it('★ html 预览、桥报过话:锚点和滚动量都取**iframe 报上来的那两个数**', () => {
    mountHtmlPreview('design-mockups/x.html', { anchor: 'sec-3', top: 742 })
    document.querySelector<HTMLElement>('#back')!.focus()
    const site = currentSite('p1', 't1')
    expect(site.anchor).toBe('sec-3')
    // ⚠️ **不是外壳的 scrollTop**(那个只有捏合放大到溢出才非 0)—— 是那份 html 内部滚到哪儿。
    expect(site.scrollTop).toBe(742)
  })

  it('★ 同一份 html 里的两处**不是同一个位置** —— 这一条就是"html 内部跳转能入环"本身', () => {
    mountHtmlPreview('design-mockups/x.html', { anchor: 'sec-3', top: 742 })
    document.querySelector<HTMLElement>('#back')!.focus()
    const a = currentSite('p1', 't1')
    mountHtmlPreview('design-mockups/x.html', { anchor: 'sec-9', top: 1980 })
    document.querySelector<HTMLElement>('#back')!.focus()
    const b = currentSite('p1', 't1')
    expect(sameSite(a, b), '相等的话 pushJump 的去重当场吞掉,环里永远只有一条').toBe(false)
  })

  it('★ html 预览:焦点在 iframe 里(点了页面内部)⇒ 采的还是那份 html', () => {
    mountHtmlPreview()
    // 焦点进 iframe 时,**父文档**的 activeElement 就是那枚 <iframe> 元素本身。
    document.querySelector<HTMLElement>('#frame')!.focus()
    expect(currentSite('p1', 't1').file).toBe('design-mockups/x.html')
  })

  it('★ md 里的一处和 html 那一份**不是同一个位置**(跨文件这一档必须是全的)', () => {
    stopAt('s1')
    document.querySelector<HTMLElement>('#lnk')!.focus()
    const inMd = currentSite('p1', 't1')
    mountHtmlPreview()
    document.querySelector<HTMLElement>('#back')!.focus()
    const inHtml = currentSite('p1', 't1')
    // 「md 正文里点 [比稿](x.html) 跳进去,再按 ← 退回来」全靠这一条:两处不同 ⇒ 入得了栈。
    expect(sameSite(inMd, inHtml)).toBe(false)
  })

  it('★ 同一份文档里的两处**不是同一个位置** —— 否则 pushJump 的去重全吞掉', () => {
    document.querySelector<HTMLElement>('#lnk')!.focus()
    stopAt('s1')
    const a = currentSite('p1', 't1')
    stopAt('s2')
    const b = currentSite('p1', 't1')
    expect(sameSite(a, b)).toBe(false)
  })
})

describe('currentSiteAt —— 按「扫的 / 点的那块面板」取,不按键盘焦点', () => {
  /** 在代码 tab 骨架旁边挂一个对话输入框,焦点放进去 —— 用户报的那个状态。 */
  function focusComposer(): void {
    const c = document.createElement('div')
    c.setAttribute('data-focus-region', 'composer')
    c.innerHTML = '<textarea id="ta"></textarea>'
    document.body.appendChild(c)
    document.querySelector<HTMLElement>('#ta')!.focus()
  }

  it('★ 焦点在输入框里、在预览上横扫 ⇒ 采的是那份文档(不是「输入框」)', () => {
    stopAt('s2')
    focusComposer()
    // 对照:按焦点取答的就是输入框 —— 这正是 2026-12-09 那条「前进落到输入框上、预览不动」的来源。
    expect(currentSite('p1', 't1').region).toBe('composer')
    expect(currentSite('p1', 't1').file).toBeUndefined()
    const site = currentSiteAt('p1', 't1', document.querySelector('.mdview-zoom'))
    expect(site.file).toBe('docs/a.md')
    expect(site.anchor).toBe('s2')
    expect(site.region, '预览不在任何区域里 ⇒ restoreSite 不会去抢焦点').toBe('')
  })

  it('★ `from` 是整块面板(文件树点开文件那条)⇒ 取面板里摊着的那份文档', () => {
    stopAt('s1')
    focusComposer()
    const site = currentSiteAt('p1', 't1', document.querySelector('.editor'))
    expect(site.file).toBe('docs/a.md')
    expect(site.anchor).toBe('s1')
  })

  it('★ 面板里没有渲染预览(图片 / 纯源码)⇒ 退到文件树选中那一行', () => {
    doc().removeAttribute('data-doc-path')
    focusComposer()
    const site = currentSiteAt('p1', 't1', document.querySelector('.editor'))
    expect(site.file).toBe('docs/a.md')
  })

  it('`from` 为 null(IPC 那条取不到指针下的元素)⇒ 退回按焦点取', () => {
    focusComposer()
    expect(currentSiteAt('p1', 't1', null)).toEqual(currentSite('p1', 't1'))
  })
})

describe('restoreSite —— 把我送回那儿', () => {
  it('★ 有 anchor 的位置:开那个文件 + 把那一节滚进视野', () => {
    const openFile = vi.fn()
    restoreSite(
      { region: '', projectId: 'p1', file: 'docs/a.md', anchor: 's2', scrollTop: 40 },
      openFile,
      { focus: true }
    )
    expect(openFile).toHaveBeenCalledWith('p1', 'docs/a.md')
    expect(scrolled.map((e) => e.id)).toEqual(['s2'])
  })

  it('★ 目标还没就位(切对话 / 切项目都是异步的)⇒ 等就位了再落地,不碰旧那块面板', () => {
    // 用户报的「历史列表里"会话"那条跳不过去」的另一半:切对话是异步的,而
    // `[data-focus-region="chat"]` 在切之前也命中(旧那条对话的时间线)⇒ 焦点和滚动会落在
    // 一个马上要被卸载的元素上,seek 还因为"找到了"立刻收工。整段在 restoreSite 的
    // `@param opts.ready`。
    //
    // 这里换成**可控 rAF**:默认那个同步 rAF 会一路自旋到超时,中途没机会把 ready 翻真。
    let frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => frames.push(cb))
    const flush = (): void => {
      const q = frames
      frames = []
      for (const cb of q) cb(0)
    }
    const tree = document.querySelector('.editor__tree')
    let ready = false
    const openFile = vi.fn()
    restoreSite(
      { region: 'editor', projectId: 'p1', tabId: 't9', file: 'docs/a.md', anchor: 's2' },
      openFile,
      { focus: true, ready: () => ready }
    )
    // 开文件那一记**立刻**发 —— 它自己就是"让目标就位"的动作之一。
    expect(openFile).toHaveBeenCalledTimes(1)
    flush()
    expect(scrolled, '没就位 ⇒ 一下都不动').toEqual([])
    expect(document.activeElement, '焦点也不许先送过去').not.toBe(tree)

    ready = true
    flush()
    expect(
      scrolled.some((e) => e.id === 's2'),
      '就位之后才按节定位'
    ).toBe(true)
    expect(document.activeElement, '焦点这时候才跟过去').toBe(tree)
  })

  it('★ html 预览那一档:不自己滚,派一个 goto 出去 —— 而且**只派一次**', () => {
    // 位置在另一个 document 里(iframe),这边只能请它自己滚(整段在 askDocGoto)。
    // "只派一次"是这条测试的重点:seek 每帧都会问一次 land,每帧派一遍就是 90 条重复消息。
    mountHtmlPreview('design-mockups/x.html', { anchor: 'sec-1', top: 0 })
    const shell = doc()
    const got: DocGoto[] = []
    shell.addEventListener(DOC_GOTO_EVENT, (e) => got.push((e as CustomEvent<DocGoto>).detail))
    restoreSite(
      { region: '', projectId: 'p1', file: 'design-mockups/x.html', anchor: 'sec-9', scrollTop: 1980 },
      vi.fn(),
      { focus: false }
    )
    expect(got).toEqual([{ anchor: 'sec-9', scrollTop: 1980 }])
    // 外壳自己一动不动 —— 滚的是 iframe 里那份文档(外壳的 scrollTop 只跟捏合放大有关)。
    expect(shell.scrollTop).toBe(0)
  })

  it('★ 那份文档已经摊在眼前 ⇒ **不再 open 一遍**(open 那条路会重新导航 = 一次白闪)', () => {
    // 用户报的第 2 条:「后退或前进时,有时颜色会变成浅色」。整段病因在 restoreSite 里
    // openFile 那句上 —— 同一份文档里前后跳本来一次导航都不需要,位置由 goto 负责。
    mountHtmlPreview('design-mockups/x.html', { anchor: 'sec-1', top: 0 })
    show(doc())
    const openFile = vi.fn()
    restoreSite(
      { region: '', projectId: 'p1', file: 'design-mockups/x.html', anchor: 'sec-9', scrollTop: 1980 },
      openFile,
      { focus: false }
    )
    expect(openFile).not.toHaveBeenCalled()
  })

  it('★ 但项目/对话还没切过去时照旧 open —— 眼前那份同名文档可能是**另一个项目**的', () => {
    // `README.md` 这种名字到处都有。ready() 为假 = 还没切过去 ⇒ 这时候的"眼前"不算数,
    // 必须把请求打到目标项目自己的编辑器桥上(切完由那边的 pending 兑现)。
    mountHtmlPreview('design-mockups/x.html', { anchor: 'sec-1', top: 0 })
    show(doc())
    const openFile = vi.fn()
    restoreSite(
      { region: '', projectId: 'p2', file: 'design-mockups/x.html', anchor: 'sec-9' },
      openFile,
      { focus: false, ready: () => false }
    )
    expect(openFile).toHaveBeenCalledWith('p2', 'design-mockups/x.html')
  })

  it('★ 同一个路径摊在好几处(后台项目那几块面板常驻挂载)⇒ 定位落在**看得见**那一份上', () => {
    document.body.innerHTML = `
      <div class="editor is-hidden">
        <div class="editor__mdview" data-doc-path="docs/a.md"><h2 id="s2">藏着那一份</h2></div>
      </div>
      <div class="editor">
        <div class="editor__mdview" data-doc-path="docs/a.md"><h2 id="s2">看得见那一份</h2></div>
      </div>`
    const hosts = [...document.querySelectorAll<HTMLElement>('[data-doc-path]')]
    show(hosts[1]!) // 第二块才在屏幕上
    restoreSite({ region: '', projectId: 'p1', file: 'docs/a.md', anchor: 's2' }, vi.fn(), { focus: false })
    // 取 DOM 序第一个的话滚的是藏着那一份,而 placeAtAnchor 还会返回 true(重试当场收工)
    // —— 表现是"跳过去了但画面一动不动"。
    expect(scrolled.map((e) => e.textContent)).toEqual(['看得见那一份'])
  })

  it('anchor 落空(那一节被删了)⇒ 退回 scrollTop', () => {
    const openFile = vi.fn()
    restoreSite(
      { region: '', projectId: 'p1', file: 'docs/a.md', anchor: '没这一节', scrollTop: 40 },
      openFile,
      { focus: true }
    )
    // seek 的超时是按**时间**算的(1500ms),这里 rAF 被打成同步 ⇒ 一路空转到超时再兜底。
    expect(doc().scrollTop).toBe(40)
    expect(scrolled).toEqual([])
  })
})

describe('代码 / 输入框 / 对话记录 —— 光标也得回到原处', () => {
  /** 派到编辑器壳上的 goto。 */
  function gotos(): DocGoto[] {
    const got: DocGoto[] = []
    doc().addEventListener(DOC_GOTO_EVENT, (e) => got.push((e as CustomEvent<DocGoto>).detail))
    return got
  }

  it('★★ 代码编辑器:采到第几行第几列,同一份文件里两行是两个位置', () => {
    const at = { line: 42, column: 7, top: 630 }
    mountCodeEditor(at)
    document.querySelector<HTMLElement>('#ime')!.focus()
    const a = currentSite('p1', 't1')
    expect(a).toMatchObject({ region: 'code', file: 'src/a.ts', line: 42, column: 7, scrollTop: 630 })
    at.line = 90
    expect(sameSite(a, currentSite('p1', 't1'))).toBe(false)
  })

  it('★★ 回到代码:行、列、滚动一起交给编辑器,⌥, 那条路还要它接过焦点', () => {
    mountCodeEditor({ line: 1, column: 1, top: 0 })
    const got = gotos()
    const site = { region: 'code', projectId: 'p1', file: 'src/a.ts', line: 42, column: 7, scrollTop: 630 }
    restoreSite(site, vi.fn(), { focus: true })
    expect(got).toEqual([{ line: 42, column: 7, scrollTop: 630, focus: true }])
    // 列表里上下走只是看一眼:焦点一离开那张单子,上下键就按不动了。
    restoreSite(site, vi.fn(), { focus: false })
    expect(got[1]!.focus).toBe(false)
  })

  it('★ 还没落下、文件先重载了(上头加了两行)⇒ 落点跟着挪', () => {
    mountCodeEditor({ line: 1, column: 1, top: 0 }, 'src/fly.ts')
    const got = gotos()
    const old = Array.from({ length: 60 }, (_, i) => `l${i}`).join('\n')
    // 那块面板藏着(jsdom 里默认就是)⇒ 先把它摆出来,露面时补一次磁盘重载,之后才轮到落。
    const show = (): void => void noteDocText('p1', 'src/fly.ts', `x\ny\n${old}`, old)
    restoreSite({ region: 'code', projectId: 'p1', file: 'src/fly.ts', line: 40, column: 3 }, show, { focus: false })
    expect(got).toMatchObject([{ line: 42, column: 3 }])
  })

  it('★★ 同一份 md 从源码翻成了预览(或反过来)⇒ 不算摊在眼前,重开成当时那种看法', () => {
    // 光标在源码的第 42 行;眼前这份是渲染好的预览 —— 里头没有「第 42 行」。
    mountCodeTab('docs/a.md')
    show(doc())
    const open = vi.fn(() => mountCodeEditor({ line: 1, column: 1, top: 0 }, 'docs/a.md'))
    let got: DocGoto[] = []
    restoreSite({ region: 'code', projectId: 'p1', file: 'docs/a.md', line: 42 }, () => void (open(), (got = gotos())), { focus: true })
    expect(open).toHaveBeenCalledTimes(1)
    expect(got).toMatchObject([{ line: 42 }])
    // 反过来:记的是预览里的一节,眼前是源码。
    show(doc())
    const back = vi.fn(() => mountCodeTab('docs/a.md'))
    restoreSite({ region: '', projectId: 'p1', file: 'docs/a.md', anchor: 's2' }, back, { focus: false })
    expect(back).toHaveBeenCalledTimes(1)
    expect(scrolled.map((e) => e.id)).toEqual(['s2'])
  })

  it('★ 等不到源码那种看法(预览标签切走再切回来,默认开成预览)⇒ 不拿源码的像素去滚预览', () => {
    mountCodeTab('docs/a.md')
    restoreSite({ region: '', projectId: 'p1', file: 'docs/a.md', line: 42, column: 1, scrollTop: 630 }, () => {}, { focus: false })
    expect(doc().scrollTop, '晚一秒半突然跳一下,还是个没意义的位置').toBe(0)
  })

  it('★ 编辑器刚挂上、桥还没接好 ⇒ 等它,别把这一次当成落地了', () => {
    mountCodeEditor({ line: 1, column: 1, top: 0 })
    const got = gotos()
    doc().removeAttribute('data-doc-anchor')
    let frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => frames.push(cb))
    const flush = (): void => {
      const q = frames
      frames = []
      for (const cb of q) cb(0)
    }
    restoreSite({ region: 'code', projectId: 'p1', file: 'src/a.ts', line: 42, scrollTop: 630 }, vi.fn(), { focus: true })
    flush()
    expect(got).toEqual([])
    doc().setAttribute('data-doc-anchor', '')
    flush()
    expect(got).toHaveLength(1)
  })

  it('★★ 输入框:记下光标 / 选区,回去时焦点和选区都在原处(焦点得落在能打字的那一格上)', () => {
    document.body.innerHTML = `
      <div data-focus-region="composer"><textarea>一二三四五六</textarea></div>
      <button id="away">x</button>`
    const ta = document.querySelector('textarea')!
    ta.focus()
    ta.setSelectionRange(2, 4)
    const site = currentSite('p1', 't1')
    expect(site).toMatchObject({ region: 'composer', caret: [2, 4] })
    ta.setSelectionRange(0, 0)
    document.querySelector<HTMLElement>('#away')!.focus()
    restoreSite(site, vi.fn(), { focus: true })
    expect(document.activeElement).toBe(ta)
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([2, 4])
  })

  it('★ 那一格输入框已经收掉了(提交信息、评论框)⇒ 焦点回到那块区域,不是哪儿都不去', () => {
    document.body.innerHTML = `
      <div data-focus-region="magit" tabindex="-1"><p>状态</p></div>
      <button id="away">x</button>`
    document.querySelector<HTMLElement>('#away')!.focus()
    restoreSite({ region: 'magit', projectId: 'p1', caret: [3, 3] }, vi.fn(), { focus: true })
    expect(document.activeElement).toBe(document.querySelector('[data-focus-region="magit"]'))
  })

  it('★ 列表里预览到「输入框」那条:焦点和光标都不动', () => {
    document.body.innerHTML = `
      <div data-focus-region="composer"><textarea>一二三四五六</textarea></div>
      <input id="helm" />`
    const ta = document.querySelector('textarea')!
    ta.setSelectionRange(1, 1)
    const helm = document.querySelector<HTMLElement>('#helm')!
    helm.focus()
    restoreSite({ region: 'composer', projectId: 'p1', caret: [4, 4] }, vi.fn(), { focus: false })
    expect(document.activeElement).toBe(helm)
    expect(ta.selectionStart).toBe(1)
  })

  describe('对话记录', () => {
    /** `.chat__log` 自己不滚,滚的是外面那层 `.chat__body`。 */
    function mountChat(): { log: HTMLElement; body: HTMLElement } {
      document.body.innerHTML = `
        <div class="chat__body" style="overflow-y: auto">
          <div class="chat__log" data-focus-region="chat" tabindex="-1">
            <div class="chat__row" data-row="4">第一条</div>
            <div class="chat__row" data-row="9">第二条</div>
          </div>
        </div>`
      const body = document.querySelector<HTMLElement>('.chat__body')!
      Object.defineProperty(body, 'scrollHeight', { value: 5000, configurable: true })
      Object.defineProperty(body, 'clientHeight', { value: 600, configurable: true })
      body.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect
      return { log: document.querySelector<HTMLElement>('.chat__log')!, body }
    }
    /** 光标那一行画在视口里 / 画在下面很远。 */
    const caretAt = (top: number): void => {
      Range.prototype.getBoundingClientRect = () => ({ top, bottom: top + 20, height: 20, width: 1 }) as DOMRect
    }
    afterEach(() => {
      delete (Range.prototype as Partial<Range>).getBoundingClientRect
    })

    it('★★ 记光标落在哪一句 + 外面那层真正在滚的滚到哪儿', () => {
      const { log, body } = mountChat()
      setPoint(log, { row: '9', offset: 2 })
      caretAt(100)
      body.scrollTop = 1200
      log.focus()
      expect(currentSite('p1', 't1')).toMatchObject({ region: 'chat', point: { row: '9', offset: 2 }, scrollTop: 1200 })
    })

    it('光标早就滚出屏幕了(人用滚轮在读)⇒ 不记它,只记滚到哪儿', () => {
      const { log, body } = mountChat()
      setPoint(log, { row: '9', offset: 2 })
      caretAt(9000)
      body.scrollTop = 1200
      log.focus()
      const site = currentSite('p1', 't1')
      expect(site.point).toBeUndefined()
      expect(site.scrollTop).toBe(1200)
    })

    it('★★ 回来:先等那一格挂出来(长对话里它可能没画),再放光标、摆滚动', () => {
      const { log, body } = mountChat()
      caretAt(100)
      const mountRow = vi.fn((_scope: HTMLElement, _row: string | null, done: () => void) => {
        expect(pointOf(log), '没挂出来之前不放').toBeNull()
        done()
      })
      restoreSite(
        { region: 'chat', projectId: 'p1', tabId: 't1', point: { row: '9', offset: 2 }, scrollTop: 1200 },
        vi.fn(),
        { focus: true, mountRow }
      )
      expect(mountRow).toHaveBeenCalledTimes(1)
      expect(mountRow.mock.calls[0]![1]).toBe('9')
      expect(pointOf(log)).toEqual({ row: '9', offset: 2 })
      expect(body.scrollTop).toBe(1200)
      expect(document.activeElement).toBe(log)
    })

    it('记下的滚动位置已经照不到那一句(上头长高了)⇒ 以光标为准,把它滚进来', () => {
      const { log, body } = mountChat()
      // 那一句画在第 3000px 上,而记下的滚动位置还是长高之前的。
      Range.prototype.getBoundingClientRect = () => {
        const top = 3000 - body.scrollTop
        return { top, bottom: top + 20, height: 20, width: 1 } as DOMRect
      }
      restoreSite(
        { region: 'chat', projectId: 'p1', tabId: 't1', point: { row: '9', offset: 2 }, scrollTop: 1200 },
        vi.fn(),
        { focus: true }
      )
      expect(pointOf(log)).toEqual({ row: '9', offset: 2 })
      expect(3000 - body.scrollTop).toBeGreaterThan(0)
      expect(3000 - body.scrollTop).toBeLessThan(600)
    })

    it('只是看一眼(焦点还在列表的输入框里)⇒ 记住那一句,不碰人正在打字的选区', () => {
      const { log } = mountChat()
      caretAt(100)
      getSelection()?.removeAllRanges()
      restoreSite({ region: 'chat', projectId: 'p1', tabId: 't1', point: { row: '9', offset: 2 } }, vi.fn(), { focus: false })
      expect(pointOf(log)).toEqual({ row: '9', offset: 2 })
      expect(getSelection()?.rangeCount).toBe(0)
    })

    it('没记光标的那种也要过 mountRow(它顺带让自动贴底让开),照旧摆滚动', () => {
      const { body } = mountChat()
      const mountRow = vi.fn((_scope: HTMLElement, _row: string | null, done: () => void) => done())
      restoreSite({ region: 'chat', projectId: 'p1', tabId: 't1', scrollTop: 700 }, vi.fn(), { focus: true, mountRow })
      expect(mountRow.mock.calls[0]![1]).toBeNull()
      expect(body.scrollTop).toBe(700)
    })
  })
})
