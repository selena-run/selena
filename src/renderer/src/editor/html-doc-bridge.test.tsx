// @vitest-environment jsdom
//
// html 预览那座桥的**父侧**(html-doc-bridge.ts)—— 收 iframe 的上报、下发 goto、接住
// iframe 内部指向另一份文件的那些链接。
//
// 这份测试钉的这几件事,前两件是**安全判据**,其余都是"错了没有任何报错"的时序:
//
//  ① **只认 `event.source`。** 不透明源的 `event.origin` 是字符串 `"null"` —— 谁都能是。
//     用 origin 当判据的话,任何一个 iframe(或者页面自己的脚本)都能伪造一条 pos 把
//     跳转环里的位置改掉。所以这里显式测一条"形状完全正确、只是 source 不对"的消息。
//  ② **上报里的 `path` 对不上 iframe 的 src 时,一个字都不许往当前外壳上写。** 那条锚点属于
//     **另一份**文档,而外壳上的 `data-doc-path` 还是原来这一份 —— 写下去就是一个"文件是 A、
//     锚点是 B"的对不上的位置(⌥, 回去之后停在文档开头,而且没有任何报错)。
//  ③ **goto 早于 iframe 就绪时要攒着。** 「退回一份还没加载完的 html」走的正是这条路:
//     发早了那条消息是**静默丢失**的(document 还没起来),表现是"回去了但停在顶上"。
//  ④ **押环押的是「离开前」那一处。** noteJump 必须在改写属性**之前**调 —— 反了就记成目的地,
//     ⌥, 回不去(同一条纪律在 App 的 noteJumpRef 和 link-open 的 anchorJump 上)。
//  ⑤ **跨文件那一跳要接住**(2026-09-09 用户报的第 1、3 条):交给**这块面板自己的**
//     打开动作(原地换文件),而**接不了的那些要原样退回去** —— 不然它们会因为桥
//     preventDefault 过而变成死链。
//  ⑥ **那一跳带的 `#` 要活过这次导航。** 那一跳会让下面那个 effect 整个重跑一遍(换元素、
//     或者只换 src —— 两块面板各占一种)⇒ 锚点存在 effect 的局部变量里的话当场就丢了,
//     表现是"点进去了但停在文档开头"。
//
// 照 jump-nav.test.tsx 的路子:文件级 docblock 开 jsdom,真挂载 + act(),不引 testing-library。

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { PREVIEW_BRIDGE_KEY } from '../../../shared/preview-bridge'

// jump-sites → ui-shared,而 ui-shared 在**模块加载那一刻**就读 window.api.platform
// (同 jump-nav.test.tsx / md-toc.test.tsx 里那段)⇒ 先装桩,再动态 import。
vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { DOC_ANCHOR_ATTR, DOC_GOTO_EVENT, DOC_SCROLL_ATTR } = await import('../jump-sites')
type DocGoto = import('../jump-sites').DocGoto
const { configureHtmlDocJump, docLookFrom, useHtmlDocBridge } = await import('./html-doc-bridge')
const { installSwipeNav, __resetSwipeGateForTest } = await import('../gesture-zoom')
type SwipeNav = import('../../../shared/gestures').SwipeNav

/** 这份文档:项目根 `/home/me`,项目相对路径 `proj/a b.html`(带空格 ⇒ 顺带钉住转义那一档)。 */
const SRC = 'selena-preview://f/home/me/proj/a%20b.html'
/** iframe 内部点过去的那一份(同一个项目里)。 */
const SRC2 = 'selena-preview://f/home/me/proj/sub/x.html'
const note = vi.fn()
/** 面板自己那个「原地换成这份文件」—— 桥收到跨文件那一跳时该调的就是它。 */
const opened = vi.fn()
/** 第一次打开请求的那个路径(项目相对)。 */
const rel = (): unknown => opened.mock.calls[0]?.[0]

/** 那个 iframe 的 contentWindow —— 只需要 postMessage 和一个可比较的身份。 */
const win = { postMessage: vi.fn() }
/** 冒充"别的窗口"。 */
const other = { postMessage: vi.fn() }

function Pane({ src }: { src: string }): React.ReactElement {
  const ref = useHtmlDocBridge(src, opened)
  return (
    <div className="editor__htmlzoom" data-doc-path="proj/a b.html">
      <iframe ref={ref} src={src} title="预览" sandbox="allow-scripts" />
    </div>
  )
}

let host: HTMLDivElement
let root: Root | undefined
let shell: HTMLElement

function mount(src = SRC): void {
  root ??= createRoot(host)
  act(() => root?.render(<Pane src={src} />))
  const frame = host.querySelector('iframe')
  if (!frame) throw new Error('没挂出 iframe')
  // jsdom 的 iframe 不会真去加载 selena-preview:,contentWindow 是一份 about:blank ——
  // 换成一个认得出身份的假 window(hook 读它是**懒的**,所以挂载之后再换来得及)。
  Object.defineProperty(frame, 'contentWindow', { value: win, configurable: true })
  shell = host.querySelector('.editor__htmlzoom') as HTMLElement
}

/**
 * 「app 把那一跳走完了」—— 换 src、**不换元素**(真机上就是这样,见 useHtmlDocBridge 的
 * `@param src`)。外壳的 `data-doc-path` 这里刻意**不跟着改**:这份测试要钉的是桥自己认得
 * 出新那份文件,而外壳属性由 EditorPane 的 `selected` 管,不是这个 hook 的事。
 */
function navigate(src: string): void {
  mount(src)
}

/** 派一条 iframe → 父窗口的上报。`source` 只能事后 defineProperty(构造器只收真 Window)。 */
function report(d: { hash: string; top?: number; nav?: boolean; path?: string }, source: unknown = win): void {
  const ev = new MessageEvent('message', {
    data: { k: PREVIEW_BRIDGE_KEY, t: 'pos', path: new URL(SRC).pathname, top: 0, nav: false, ...d }
  })
  Object.defineProperty(ev, 'source', { value: source, configurable: true })
  act(() => void window.dispatchEvent(ev))
}

/** 派一条「人点了一条指向另一份文件的链接」。`url` 不给就按 `path` 拼一条同 scheme 的。 */
function clickTo(path: string, hash = '', url?: string): void {
  const ev = new MessageEvent('message', {
    data: { k: PREVIEW_BRIDGE_KEY, t: 'open', url: url ?? `selena-preview://f${path}`, path, hash }
  })
  Object.defineProperty(ev, 'source', { value: win, configurable: true })
  act(() => void window.dispatchEvent(ev))
}

/**
 * 派一条「iframe 里滚了一下滚轮」(2026-10-04)。`l`/`r` = 那条滚动链上还能不能横滚。
 * 识别器在父侧跑,所以这里要连着发几条才攒得够 `SWIPE_PX`(240) —— 一条 wheel 只有几十上百 px,
 * 这正是真机上的形状。
 */
function wheelIn(dx: number, over: { dy?: number; l?: boolean; r?: boolean } = {}, source: unknown = win): void {
  const ev = new MessageEvent('message', {
    data: { k: PREVIEW_BRIDGE_KEY, t: 'wheel', dx, dy: over.dy ?? 0, l: !!over.l, r: !!over.r }
  })
  Object.defineProperty(ev, 'source', { value: source, configurable: true })
  act(() => void window.dispatchEvent(ev))
}

const goto = (detail: DocGoto): void => {
  act(() => void shell.dispatchEvent(new CustomEvent<DocGoto>(DOC_GOTO_EVENT, { detail })))
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  note.mockClear()
  opened.mockClear()
  win.postMessage.mockClear()
  configureHtmlDocJump(note)
  // 横扫那道去重闸(SWIPE_DEDUP_MS)是模块级的一格状态 —— 不拨回去的话,上一条用例刚落
  // 过一步,这一条里 250ms 内的那一步会被静静吞掉(表现是一条和改动无关的红)。
  __resetSwipeGateForTest()
})

afterEach(() => {
  if (root) act(() => root?.unmount())
  root = undefined
  host.remove()
})

describe('useHtmlDocBridge', () => {
  it('上报落到**外壳**的两个 data 属性上(采集只读 DOM,见 jump-sites 的契约那节)', () => {
    mount()
    expect(shell.hasAttribute(DOC_ANCHOR_ATTR)).toBe(false) // 还没报话 ⇒ 属性不在 = 桥没活
    report({ hash: 'sec-3', top: 742 })
    expect(shell.getAttribute(DOC_ANCHOR_ATTR)).toBe('sec-3')
    expect(shell.getAttribute(DOC_SCROLL_ATTR)).toBe('742')
  })

  it('★ source 不是这个 iframe 的 window ⇒ 整条丢掉(见文件头 ①)', () => {
    mount()
    report({ hash: 'sec-9', top: 10 }, other)
    expect(shell.hasAttribute(DOC_ANCHOR_ATTR)).toBe(false)
  })

  it('★ path 和 iframe 的 src 对不上(页面自己换了文件)⇒ 不往这个外壳上写,改成追过去(②⑤)', () => {
    mount()
    report({ hash: 'sec-1' }) // 先让桥活起来
    report({ hash: 'sec-9', path: '/home/me/proj/sub/x.html' })
    expect(shell.getAttribute(DOC_ANCHOR_ATTR), '这个外壳还指着上一份文件').toBe('sec-1')
    expect(rel()).toBe('proj/sub/x.html')
  })

  it('★ iframe 里点了指向另一份文件的链接 ⇒ 走打开路径,而且先押环再打开(⑤ + ④)', () => {
    mount()
    report({ hash: 'sec-1' })
    note.mockImplementation(() => {
      expect(opened, 'noteJump 必须在打开**之前**:采集读的是离开前那一处').not.toHaveBeenCalled()
    })
    clickTo('/home/me/proj/sub/x.html', 'sec-9')
    expect(note).toHaveBeenCalledTimes(1)
    expect(rel()).toBe('proj/sub/x.html')
    expect(win.postMessage, '接住了就不该再把这一跳退回去').not.toHaveBeenCalled()
  })

  it('★ 同一跳来两条(点击 + 页面自己又报一次)只请一次打开', () => {
    mount()
    report({ hash: 'sec-1' })
    clickTo('/home/me/proj/sub/x.html', 'sec-9')
    report({ hash: 'sec-9', path: '/home/me/proj/sub/x.html' })
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('★ 接不了的那一跳**原样退回去**让 iframe 自己走 —— 不然它变成死链(见文件头 ⑤)', () => {
    mount()
    report({ hash: 'sec-1' })
    const url = 'selena-preview://f/etc/passwd.html'
    clickTo('/etc/passwd.html', '', url) // 推不出项目相对路径(在项目根之外)
    expect(opened).not.toHaveBeenCalled()
    expect(note).not.toHaveBeenCalled()
    expect(win.postMessage).toHaveBeenCalledWith({ k: PREVIEW_BRIDGE_KEY, t: 'nav', url }, '*')
  })

  it('★ 那一跳带的 `#` 活过这次导航:新那份报第一条话时补一条 goto(见文件头 ⑥)', () => {
    mount()
    report({ hash: 'sec-1' })
    clickTo('/home/me/proj/sub/x.html', 'sec-9')
    win.postMessage.mockClear()
    // app 把那一跳走完 —— 这里用"只换 src"这一种(右侧文件标签那块面板就是这样)。
    navigate(SRC2)
    expect(win.postMessage, '新文档还没报话 ⇒ 现在发就是静默丢失').not.toHaveBeenCalled()
    report({ hash: '', path: new URL(SRC2).pathname })
    expect(win.postMessage).toHaveBeenCalledTimes(1)
    expect(win.postMessage.mock.calls[0][0]).toMatchObject({ t: 'goto', hash: 'sec-9' })
  })

  it('★ 换过 src 之后这座桥还认得出新那份文件(`src` 必须是 effect 的依赖)', () => {
    mount()
    report({ hash: 'sec-1' })
    navigate(SRC2)
    report({ hash: 'sec-3', top: 88, path: new URL(SRC2).pathname })
    expect(shell.getAttribute(DOC_ANCHOR_ATTR)).toBe('sec-3')
    expect(shell.getAttribute(DOC_SCROLL_ATTR)).toBe('88')
  })

  it('★ 人点出来的锚点跳转才押环,而且押的是**离开前**那一处(见文件头 ④)', () => {
    mount()
    report({ hash: 'sec-1' }) // 第一条 = "我加载好了",不是一次跳转
    expect(note).not.toHaveBeenCalled()
    report({ hash: 'sec-1', top: 300 }) // 只是滚动
    expect(note).not.toHaveBeenCalled()
    report({ hash: 'sec-7', nav: false }) // 锚点变了但不是人点的(scrollspy 改 hash)
    expect(note).not.toHaveBeenCalled()

    note.mockImplementation(() => {
      // 调 note 的那一刻,属性上必须还是**上一处**的锚点 —— currentSite 读的就是它。
      expect(shell.getAttribute(DOC_ANCHOR_ATTR)).toBe('sec-7')
    })
    report({ hash: 'sec-9', nav: true })
    expect(note).toHaveBeenCalledTimes(1)
    expect(shell.getAttribute(DOC_ANCHOR_ATTR)).toBe('sec-9')
  })

  it('goto → 一条 postMessage(锚点 + 兜底的滚动量都带上,选哪个由 iframe 那边定)', () => {
    mount()
    report({ hash: 'sec-1' }) // 先让桥活起来
    goto({ anchor: 'sec-5', scrollTop: 480 })
    expect(win.postMessage).toHaveBeenCalledWith(
      { k: PREVIEW_BRIDGE_KEY, t: 'goto', hash: 'sec-5', top: 480 },
      '*'
    )
  })

  it('★ iframe 还没报话时 goto 攒着,第一条上报之后补发(见文件头 ③)', () => {
    mount()
    goto({ anchor: 'sec-5', scrollTop: 480 })
    expect(win.postMessage).not.toHaveBeenCalled() // 现在发出去就是静默丢失
    report({ hash: '' })
    expect(win.postMessage).toHaveBeenCalledTimes(1)
    expect(win.postMessage.mock.calls[0][0]).toMatchObject({ t: 'goto', hash: 'sec-5', top: 480 })
    // 只补一次 —— 再来一条上报不该把它又发一遍
    report({ hash: '', top: 20 })
    expect(win.postMessage).toHaveBeenCalledTimes(1)
  })

  // ── 横扫(2026-10-04,用户报的「html 里前进后退无效」)─────────────────────────
  it('★ iframe 里横着扫 ⇒ 攒够了就落一步跳转(事件跨不过 iframe 那道墙,只能走桥)', () => {
    const seen: SwipeNav[] = []
    const off = installSwipeNav((n) => seen.push(n))
    mount()
    wheelIn(-100)
    wheelIn(-100)
    expect(seen, '才攒了 200px,不到 SWIPE_PX(240)').toEqual([])
    wheelIn(-100)
    // 往右划 ⇒ deltaX 为负 ⇒ 后退(符号那条在 feedSwipeWheel 的注释上,反了不报错)。
    expect(seen).toEqual(['back'])
    off()
  })

  it('★ 横向还滚得动的时候那一划不算横扫 —— 那时人要的是滚动(第 ③ 道闸)', () => {
    const seen: SwipeNav[] = []
    const off = installSwipeNav((n) => seen.push(n))
    mount()
    for (let i = 0; i < 3; i++) wheelIn(-100, { l: true })
    expect(seen).toEqual([])
    off()
  })

  it('★ 竖滚不许翻页(纵向占优那条闸),source 不对的 wheel 整条丢掉(同文件头 ①)', () => {
    const seen: SwipeNav[] = []
    const off = installSwipeNav((n) => seen.push(n))
    mount()
    for (let i = 0; i < 3; i++) wheelIn(-100, { dy: -300 })
    expect(seen, '斜着滚一下不该跳页').toEqual([])
    for (let i = 0; i < 3; i++) wheelIn(-100, {}, other)
    expect(seen, '别的窗口 post 来的一律不认').toEqual([])
    off()
  })

  it('★ 卸载时把那两个属性摘掉 —— 留着会让采集把上一份文档的锚点当成此刻的位置', () => {
    mount()
    report({ hash: 'sec-3', top: 10 })
    const kept = shell
    act(() => root?.unmount())
    root = undefined
    expect(kept.hasAttribute(DOC_ANCHOR_ATTR)).toBe(false)
    expect(kept.hasAttribute(DOC_SCROLL_ATTR)).toBe(false)
  })
})

// 全屏阅读时工具条跟 html 页面的颜色走(2026-12-04)。桥报上来的是两串原始的计算色,这里归一。
describe('docLookFrom', () => {
  it('★ 页面设了不透明底色 ⇒ 原样用;明暗按底色判', () => {
    expect(docLookFrom('rgb(245, 247, 250)', 'rgb(31, 41, 55)')).toEqual({
      bg: 'rgb(245, 247, 250)',
      fg: 'rgb(31, 41, 55)',
      dark: false
    })
    expect(docLookFrom('rgb(13, 17, 23)', 'rgb(230, 237, 243)')).toMatchObject({ bg: 'rgb(13, 17, 23)', dark: true })
  })
  it('★ html / body 都没设底色 ⇒ 按字色推 UA 默认画布:黑字 = 白纸,亮字 = #121212', () => {
    expect(docLookFrom('', 'rgb(0, 0, 0)')).toMatchObject({ bg: 'rgb(255, 255, 255)', dark: false })
    expect(docLookFrom('', 'rgb(255, 255, 255)')).toMatchObject({ bg: 'rgb(18, 18, 18)', dark: true })
  })
  it('★ 半透明底色叠到默认画布上再给出去(原样给会让全屏层透出底下的界面)', () => {
    expect(docLookFrom('rgba(0, 0, 0, 0.5)', 'rgb(0, 0, 0)')).toMatchObject({ bg: 'rgb(128, 128, 128)' })
  })
  it('★ 字色和底色同极性(读不出来)⇒ 换一支保底字色', () => {
    expect(docLookFrom('rgb(13, 17, 23)', 'rgb(0, 0, 0)')).toMatchObject({ fg: '#f0f6fc', dark: true })
  })
  it('★ 解析不了的颜色格式 ⇒ null(工具条保持皮肤色,不跟错)', () => {
    expect(docLookFrom('color(display-p3 1 1 1)', 'rgb(0, 0, 0)')).toBe(null)
  })
})
