// @vitest-environment jsdom
//
// 摊开成标签的那个文件面板(`FilePreviewPane`)——这份测试钉的是 **2.4 那条**「源码 / 预览」
// 切换,不是"能不能编辑"(那部分见 file-preview-pane-editable.test.tsx,2026-09-30
// 「预览页可编辑」阶段 3 补的):
//
//   「远程项目的文件拖到右边标签条 ⇒ 能预览,也能切到源码看。」
//
// 2026-08-27 补了一颗「源码 / 预览」按钮 —— 起因是那个灰色的「预览」紧挨着「在编辑器中打开」
// 那颗真按钮,长得就是一颗**禁用坏了的按钮**;而为了看一眼源码要离开标签、把右侧整块换成
// 「代码」tab,这笔账不划算。**跟远程无关,本机项目一模一样。**
// ⚠️ 2026-09-30 之前这个面板的源码视图是硬只读的,`note()` 会是「源码 · 只读」/「只读预览」;
//    阶段 3 之后**非二进制、未超只读上限**的文件在这儿也能直接改了,`note()` 因此变成
//    「源码」/「源码」——下面几个断言跟着改了文案,不是把只读判据删掉了(截断/二进制那两条
//    还在,见 `binaryFile()` 那组反面用例)。
//
// ⚠️ 别信"「代码」tab 对远程项目不存在"那个说法(我在方案稿里写过,是错的):`fs:list` 等等
// 全有远程分支,远程项目那棵树就是 VM 里的树,`onOpenInEditor` 照样通。
//
// 这份测试钉三件事,每一件都对应一种**真会回归**的写法:
//   ① 有两种视图的类型(markdown / svg / html)必须有那颗按钮,而且点了真换视图;
//   ② **没有**源码那一侧的类型(pdf / 音视频 / 图片 / 纯文本)**不能**画出那颗按钮 ——
//      画一颗点过去只能看到"二进制,看不了源码"的按钮,比没有更糟;
//   ③ 换文件要归位到渲染视图 —— 停在源码上打开下一个 md,第一眼是一屏 `#`,和"预览坏了"没区别。
//
// 跟 project-toolbar.test.tsx 一个做法:文件级 docblock 开 jsdom,**不引 @testing-library**,
// 直接 react-dom/client;桥(window.api)必须在 import 被测模块**之前**立好,所以用动态 import。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsReadResult } from '../../../shared/fs'

// ── monaco 的替身 ─────────────────────────────────────────────────────────────
// `CodeEditor` 和 monaco 是焊死的(建编辑器、挂装饰、换 model 语言……)。这里不去逐个桩它用到
// 的 API —— 那份清单一改就得跟着改。用一个**万能 Proxy**:取任何属性、调用、new 都回它自己。
// 被测的是"切过去之后画的是不是 CodeEditor",不是 monaco 本身。
const anything = (): unknown =>
  new Proxy(function noop() {} as unknown as object, {
    get: (_t, k) => (k === 'then' ? undefined : anything()), // ← then 必须是 undefined,否则它会被当成 thenable
    apply: () => anything(),
    construct: () => anything() as object
  })
vi.mock('../monaco', () => ({ default: anything(), monacoLangFor: () => 'plaintext' }))
// ← 真身返回 `{ dispose }`(emacs-keys.ts:243),不是一个函数;卸载时 CodeEditor 会调它。
vi.mock('./emacs-keys', () => ({ attachEmacsKeys: () => ({ dispose: () => {} }) }))

// 不立这面旗,每个 act() 都会往 stderr 吐一句「not configured to support act」。同库里
// project-toolbar.test.tsx / project-engine.test.tsx 等十几份都是这么立的。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom 没有 ResizeObserver,而 md 预览现在带一条悬浮目录(md-toc.tsx),它靠这个在面板
// 拖宽/拖窄后重新量标题位置。空实现够用:这份测试一个像素都不看。
// 同 harness-transport-edit.test.tsx:76 / md-toc.test.tsx 的做法。
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** 这一轮 `fs.read` 回什么。 */
let read: FsReadResult | null = null
/** `fs.previewUrl` 回什么(html/pdf/音视频那条路要它)。 */
let previewUrl: string | null = 'selena-preview://f/x'

const api = {
  platform: 'darwin',
  clipboard: { writeText: () => {} },
  fs: {
    read: async () => read,
    readImage: async () => ({ mime: 'image/png', dataBase64: 'AA==', size: 3 }),
    previewUrl: async () => previewUrl,
    onChanged: () => () => {}
  }
}

const textFile = (content: string): FsReadResult => ({
  content,
  mtime: 1,
  truncated: false,
  binary: false,
  bytes: content.length
})
// ⚠️ binary 为真时 truncated 必为真(见 shared/fs.ts 对 binary 的注释:它是 truncated 的**原因**,
// truncated 为假时 binary 恒为 false)。造一份不可能出现的组合去测,测出来的绿是假的。
const binaryFile = (): FsReadResult => ({ content: '', mtime: 1, truncated: true, binary: true, bytes: 999 })

let host: HTMLDivElement
let root: Root
let Pane: typeof import('./monaco-views').FilePreviewPane

beforeEach(async () => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  Pane = (await import('./monaco-views')).FilePreviewPane
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/**
 * 跳转环那一整包(App 递下来的)。`ends` 两头都空时 JumpNav 自己不画,所以给一头是通的。
 * `menu` 回 null = "还没走过别的位置",点钟会退回 `list` —— 这份测试测的是工具条上**有没有
 * 这一组**,菜单本身在 jump-nav.test.tsx 里测。
 */
const jump = {
  ends: { back: true, forward: false, history: true },
  back: () => {},
  forward: () => {},
  list: () => {},
  menu: () => null
}

/** 挂上去并把首次 `fs.read`(异步)跑完。`withJump` = 模拟"环里已经走过一步"。 */
async function mount(path: string, withJump = false): Promise<void> {
  await act(async () => {
    root.render(
      <Pane
        projectId="p1"
        path={path}
        onOpenInEditor={() => {}}
        jump={withJump ? jump : undefined}
        autoSave={false}
      />
    )
  })
  // load() 里串了两次 await(read → previewUrl),让微任务队列排空
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

// 「源码 / 预览」那颗切换按钮现在是图标(2026-09-15 收进 icon-only 工具条),文案不再随状态
// 变了 —— 图标才是,`title` 是常量。查按钮因此改按 `title` 找,不再按 `textContent` 找。
// ⚠️ 2026-09-30 起这里不再提"只读"——「预览页可编辑」阶段 3 之后这个面板本身就能编辑了,
//    title 里那句"要改按右边那颗「在编辑器中打开」"跟着一起去掉,别再当常量抄回来。
const TOGGLE_TITLE = '渲染出来的样子 / 文件本身的源码'
const buttons = (): HTMLButtonElement[] => [...host.querySelectorAll('button')]
const btn = (title: string): HTMLButtonElement | undefined =>
  buttons().find((b) => b.getAttribute('title') === title)
/** 要它必须在 —— 不在就把**当前实际有哪几颗按钮**报出来,别只丢一句 undefined。 */
const click = async (title: string): Promise<void> => {
  const b = btn(title)
  if (!b) throw new Error(`没找到 title="${title}" 的按钮,当前这几颗:${JSON.stringify(buttons().map((x) => x.getAttribute('title')))}`)
  await act(async () => b.click())
}
const note = (): string => host.querySelector('.editor__note')?.textContent?.trim() ?? ''

describe('FilePreviewPane 的「源码 / 预览」切换(2.4)', () => {
  it('markdown:默认渲染,有「源码」按钮,点了换成只读 Monaco', async () => {
    read = textFile('# 标题\n\n正文')
    previewUrl = null
    await mount('doc.md')

    expect(note()).toBe('预览')
    expect(host.querySelector('.editor__mdview')).not.toBeNull()

    await click(TOGGLE_TITLE)
    expect(note()).toBe('源码')
    // 渲染视图让位,画的是编辑器宿主(CodeEditor 的外层 div)。
    expect(host.querySelector('.editor__mdview')).toBeNull()

    // 按钮图标跟 EditorPane 那几颗同一个约定:画的是当前视图,所以此刻(源码)它画 </>。
    await click(TOGGLE_TITLE)
    expect(note()).toBe('预览')
    expect(host.querySelector('.editor__mdview')).not.toBeNull()
  })

  it('html(远程项目摊开的那一类):预览是 iframe,同样切得到源码', async () => {
    read = textFile('<!doctype html><p>hi</p>')
    previewUrl = 'selena-preview://f/%2Fvm%2Fgantt-demo.html'
    await mount('gantt-demo.html')

    expect(host.querySelector('iframe')).not.toBeNull()
    await click(TOGGLE_TITLE)
    expect(note()).toBe('源码')
    expect(host.querySelector('iframe')).toBeNull()
  })

  it('svg:同样两种视图', async () => {
    read = textFile('<svg xmlns="http://www.w3.org/2000/svg"/>')
    previewUrl = null
    await mount('logo.svg')

    expect(host.querySelector('.editor__imgview img')).not.toBeNull()
    expect(btn(TOGGLE_TITLE)).toBeTruthy()
  })

  it('csv / tsv:默认表格档(只读),切得到源码', async () => {
    read = textFile('名字,金额\n张三,10\n李四,9')
    previewUrl = null
    await mount('data.csv')

    expect(note()).toBe('表格 · 只读')
    expect(host.querySelectorAll('.csvview [role="row"]')).toHaveLength(3)
    await click(TOGGLE_TITLE)
    expect(note()).toBe('源码')
    expect(host.querySelector('.csvview')).toBeNull()
  })

  it('★ csv 超过读取上限:正文是空串,不给表格档(画出来就是一张假的「空文件」)', async () => {
    read = { content: '', mtime: 1, truncated: true, binary: false, bytes: 11 * 1024 * 1024 }
    previewUrl = null
    await mount('huge.csv')
    expect(host.querySelector('.csvview')).toBeNull()
    expect(host.textContent).not.toContain('空文件')
    expect(btn(TOGGLE_TITLE)).toBeUndefined()
  })

  // ── 反面:没有源码那一侧的,一颗按钮都不该画 ────────────────────────────────
  it('★ pdf / 音视频:读回来就是 binary,没有源码可切 ⇒ 不给那颗按钮', async () => {
    for (const path of ['spec.pdf', 'clip.mp4', 'note.m4a']) {
      read = binaryFile()
      previewUrl = 'selena-preview://f/x'
      await mount(path)
      expect(btn(TOGGLE_TITLE), `${path} 不该有「源码」按钮`).toBeUndefined()
      await act(async () => root.unmount())
      host.remove()
      host = document.createElement('div')
      document.body.appendChild(host)
      root = createRoot(host)
    }
  })

  it('纯文本:CodeEditor 本来就是它唯一的展示形式 ⇒ 不给那颗按钮', async () => {
    read = textFile('plain')
    previewUrl = null
    await mount('a.txt')
    expect(note()).toBe('源码')
    expect(btn(TOGGLE_TITLE)).toBeUndefined()
  })

  // ── 跳转环那两颗 ←→(2026-09-08)────────────────────────────────────────────
  //
  // 用户报的是「我希望前进、后退支持 html 文档预览」:md 正文里 `[比稿](x.html)` 这类链接
  // 跳进 html 预览之后,那两颗当场消失 —— 而"刚跳进来、想退回刚才那份文档"正是最需要它的
  // 一刻。判据是**正在渲染预览一份文档**,不是 `kind === 'markdown'`。
  it('★ html 预览也画 ←→ —— 从 md 里点链接跳进来之后要退得回去', async () => {
    read = textFile('<!doctype html><p>hi</p>')
    previewUrl = 'selena-preview://f/x'
    await mount('design-mockups/x.html', true)

    expect(host.querySelector('iframe')).not.toBeNull()
    expect(host.querySelector('.jumpnav'), 'html 预览上也该有那两颗箭头').not.toBeNull()
    // 跳转栈的采集点挂在**外壳**上(iframe 是不透明源,里面读不到)—— 见 jump-sites.ts 文件头。
    expect(host.querySelector('.editor__htmlzoom')?.getAttribute('data-doc-path')).toBe('design-mockups/x.html')

    // 切到源码照样有(2026-10-01 起):CodeEditor 现在也接了位置桥(monaco-views.tsx 的
    // mount effect),「所有文档类型都支持前进后退」这条不该在切源码这一下就断掉。
    await click(TOGGLE_TITLE)
    expect(host.querySelector('.jumpnav'), '切到源码之后 ←→ 也该还在').not.toBeNull()
  })

  it('md 预览照旧有;pdf 那类没有(previewSrc 非空,但没有"我刚才在哪儿"可言)', async () => {
    read = textFile('# 一')
    previewUrl = null
    await mount('doc.md', true)
    expect(host.querySelector('.jumpnav')).not.toBeNull()

    await act(async () => root.unmount())
    host.remove()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)

    read = binaryFile()
    previewUrl = 'selena-preview://f/x'
    await mount('spec.pdf', true)
    expect(host.querySelector('.jumpnav')).toBeNull()
  })

  it('★ 纯文本/代码(yaml 这一类)也画 ←→ —— 用户报的「从 md 点进 yaml 没有回退按钮」', async () => {
    read = textFile('key: value')
    previewUrl = null
    await mount('config.yaml', true)
    expect(host.querySelector('.editor__monaco')).not.toBeNull()
    expect(host.querySelector('.jumpnav'), '纯代码档也该有那两颗箭头').not.toBeNull()
  })

  // ── 横扫:Monaco 那一档(2026-10-04 第二轮)──────────────────────────────────
  // 用户报的是「json 里前进后退无效」。10-01 那次只补了"登记 + 挂监听",漏了真正的根因:
  // Monaco 的 `scrollbar.alwaysConsumeMouseWheel` 默认为 true ⇒ 它在自己那层
  // `e.preventDefault(); e.stopPropagation()`,**每一条** wheel 都到不了冒泡阶段。
  // 这条用例造的就是那堵墙:host 里面一个子元素在冒泡阶段 stopPropagation —— 捕获阶段挂着
  // 才收得到。它和那堵墙的真伪无关,钉的是"我们这条监听穿不穿得过去"。
  it('★ json 这类纯代码档:有东西在冒泡阶段截停 wheel,横扫照样认得出来', async () => {
    const seen: string[] = []
    const { installSwipeNav, __resetSwipeGateForTest } = await import('../gesture-zoom')
    __resetSwipeGateForTest()
    const off = installSwipeNav((n) => seen.push(n))
    read = textFile('{"a":1}')
    previewUrl = null
    await mount('pkg.json')

    const shell = host.querySelector('[data-doc-anchor]')
    if (!shell) throw new Error('CodeEditor 没挂出宿主(那是横扫监听挂的地方)')
    // Monaco 真身在这里面建自己那棵 DOM;替身下是空的,自己放一个子元素当"事件起点"。
    const inner = document.createElement('div')
    shell.appendChild(inner)
    inner.addEventListener('wheel', (e) => e.stopPropagation()) // ← 那堵墙

    for (let i = 0; i < 3; i++) {
      inner.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: -100 }))
    }
    expect(seen, '攒够 240px(SWIPE_PX)就该落一步后退').toEqual(['back'])
    off()
  })

  it('★ 换文件要归位到渲染 —— 停在源码上打开下一个 md,第一眼不该是一屏井号', async () => {
    read = textFile('# 一')
    previewUrl = null
    await mount('one.md')
    await click(TOGGLE_TITLE)
    expect(note()).toBe('源码')

    read = textFile('# 二')
    await act(async () => {
      root.render(<Pane projectId="p1" path="two.md" onOpenInEditor={() => {}} autoSave={false} />)
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(note()).toBe('预览')
    expect(host.querySelector('.editor__mdview')).not.toBeNull()
  })
})

// 单键的动作与让路在 doc-keys.test.tsx 测过;这里只钉「哪几档接了线」—— 漏接的表现是整块没反应。
describe('单键(空格 / < > / q)接在渲染那一档上', () => {
  /** 在这块面板拿着焦点的那一层上按空格,回「有人接吗」。 */
  const space = (): boolean => {
    const at = host.contains(document.activeElement) ? document.activeElement! : host.querySelector('.editor')!
    const e = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    act(() => void at.dispatchEvent(e))
    return e.defaultPrevented
  }

  it('md 渲染档接,切到源码就不接了(那儿空格是打字)', async () => {
    read = textFile('# 标题')
    previewUrl = null
    await mount('doc.md')
    expect(space()).toBe(true)
    await click(TOGGLE_TITLE)
    expect(space()).toBe(false)
  })

  it('html 预览接(至少说得出为什么翻不动),pdf 不接', async () => {
    read = textFile('<p>hi</p>')
    previewUrl = 'selena-preview://f/a.html'
    await mount('a.html')
    expect(space()).toBe(true)
    act(() => root.render(<></>))
    read = binaryFile()
    await mount('a.pdf')
    expect(space()).toBe(false)
  })
})
