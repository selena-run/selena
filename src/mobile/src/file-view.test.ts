// @vitest-environment jsdom
//
// 点开会话里的文件。这里钉六件"错了不会报错"的事:
//  ① ⚠️ **iframe 的 sandbox 不带 `allow-same-origin`** —— 这是整条路上唯一的真风险:带了的话
//     她生成的那份 HTML 就跑在同源里,一行 `localStorage.getItem` 把长期令牌拿走。
//     这条断言比这个文件里其余全部加起来都重要;
//  ② 点文件行真的会开(委托认的是 `data-file`,而对话那块每个 token 都在重画);
//  ③ 慢回来的那一份不能盖掉已经关掉、或者已经切走的那一屏;
//  ④ 关掉时 iframe 必须真的被摘掉(留着它就还在后台跑,而我们看不见也管不着);
//  ⑤ 太大 / 不是文本时**说人话**,不是一片空白;
//  ⑥ **每种格式走的是哪条路**(2026-08-09 补齐到和电脑端一档):图片/svg 不该去 `files.open`
//     那条只回文本的路,markdown 反过来不该去要一张预览票 —— 走错了的表现是"点开一片空白"
//     或者"图变成了一句'这不是文本文件'",而两边都不会报错。

import { describe, it, expect, vi } from 'vitest'
import { codeHtml, FileView, windowStart } from './file-view'
import { fmtBytes } from '@shared/fs'
import type { Conn } from './net'

/** 一条假连接:记下问了什么,按 `answers` 回答。 */
function fakeConn(answers: Record<string, unknown | Promise<unknown>>): { conn: Conn; asked: string[] } {
  const asked: string[] = []
  const ask = async (op: string): Promise<unknown> => {
    asked.push(op)
    const a = answers[op]
    if (a === undefined) throw new Error(`没有准备 ${op} 的回答`)
    return a
  }
  return { conn: { ask, askSlow: ask } as unknown as Conn, asked }
}

function mount(conn: Conn | null): { box: HTMLElement; host: HTMLElement; fv: FileView } {
  document.body.innerHTML = '<div id="box"></div><div id="host"></div>'
  const box = document.getElementById('box') as HTMLElement
  const host = document.getElementById('host') as HTMLElement
  const fv = new FileView(host, () => conn)
  fv.wire(box)
  return { box, host, fv }
}

const fileRow = (path: string): string => `<button class="tl__file" data-file="${path}">x</button>`
/** 等异步的 paint 落地(两跳:ask 的 await + 后面的赋值)。 */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('预览', () => {
  // ★★ 这一条是安全边界本身。改 file-view.ts 里那一行之前,先把它文件头③读完。
  it('iframe 是 allow-scripts,且**不带** allow-same-origin', async () => {
    const { conn } = fakeConn({ 'preview.grant': { url: 'preview/p-x/a.html', expiresAt: '' } })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/a.html')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    const frame = host.querySelector('iframe') as HTMLIFrameElement
    expect(frame).toBeTruthy()
    expect(frame.getAttribute('src')).toBe('preview/p-x/a.html')
    const sandbox = frame.getAttribute('sandbox') ?? ''
    expect(sandbox).toContain('allow-scripts')
    expect(sandbox).not.toContain('allow-same-origin')
  })

  // .html 默认落在预览页签(那才是你在手机上点它的原因);别的文件根本没有这个页签。
  it('.html 默认看预览,别的文件直接看源码、没有页签', async () => {
    const { conn, asked } = fakeConn({
      'preview.grant': { url: 'preview/p-x/a.html', expiresAt: '' },
      'files.open': { path: '/work/a.ts', content: 'const a = 1', truncated: false, binary: false, bytes: 11, kind: 'text' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/a.html') + fileRow('/work/a.ts')
    ;(box.querySelectorAll('.tl__file')[0] as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['preview.grant'])
    expect((host.querySelector('.fview__tabs') as HTMLElement).hidden).toBe(false)

    ;(box.querySelectorAll('.tl__file')[1] as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['preview.grant', 'files.open'])
    expect((host.querySelector('.fview__tabs') as HTMLElement).hidden).toBe(true)
  })

  // ★ 票五分钟就过期,而「重新载入」必须**重新要一张票** —— 让 iframe 自己 reload 是拿着
  //   已经死掉的 URL 再试一次,看起来就是"刷新了还是白的"。
  it('重新载入会再要一张票', async () => {
    const { conn, asked } = fakeConn({ 'preview.grant': { url: 'preview/p-x/a.html', expiresAt: '' } })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/a.html')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    ;(host.querySelector('[data-act="reload"]') as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['preview.grant', 'preview.grant'])
  })

  // ★ 关掉之后那枚 iframe 必须真的没了:留着的话它还在后台跑(定时器、动画、甚至声音),
  //   而它的文档我们**看不见也管不着**(不透明源)。
  it('关掉时把 iframe 摘掉', async () => {
    const { conn } = fakeConn({ 'preview.grant': { url: 'preview/p-x/a.html', expiresAt: '' } })
    const { box, host, fv } = mount(conn)
    box.innerHTML = fileRow('/work/a.html')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.querySelector('iframe')).toBeTruthy()
    ;(host.querySelector('[data-act="close"]') as HTMLElement).click()
    expect(fv.isOpen()).toBe(false)
    expect(host.hidden).toBe(true)
    expect(host.querySelector('iframe')).toBeNull()
  })
})

describe('源码', () => {
  it('画出行号和正文', async () => {
    const { conn } = fakeConn({
      'files.open': { path: '/work/a.ts', content: 'let a\nlet b', truncated: false, binary: false, bytes: 11, kind: 'text' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/a.ts')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.querySelectorAll('.fview__ln').length).toBe(2)
    expect(host.textContent).toContain('let b')
  })

  // ★ 从工具卡那一行到浮层,行号得一路传下来(`data-line` → `Focus` → 高亮 + 副标题)。
  //   断的话表现是"点开了,但落在文件开头,也没说她读的是哪一段"。
  it('Read 那种行点开后落在那一段上,副标题也说出来', async () => {
    const { conn } = fakeConn({
      'files.open': { path: '/work/a.ts', content: 'a\nb\nc\nd', truncated: false, binary: false, bytes: 7, kind: 'text' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = `<button class="tl__file" data-file="/work/a.ts" data-line="2" data-line-end="3">x</button>`
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.querySelectorAll('.fview__code.is-focus').length).toBe(2)
    expect((host.querySelector('.fview__sub') as HTMLElement).textContent).toContain('第 2–3 行')
  })

  // ★ 正文里 `:37,88` 那种逗号写法 —— 落到手机上是 data-lines(不是 data-line/-line-end),
  //   好几行都要高亮,而且是**不连续**的(见 md.ts 的 markMentions / chat-view 的 hydrateMentions)。
  it('data-lines 落下来的离散行号 —— 每一行都标,中间不标', async () => {
    const { conn } = fakeConn({
      'files.open': { path: '/work/a.ts', content: 'a\nb\nc\nd', truncated: false, binary: false, bytes: 7, kind: 'text' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = `<button class="tl__file" data-file="/work/a.ts" data-lines="2,4">x</button>`
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.querySelectorAll('.fview__code.is-focus').length).toBe(2)
    // 第 3 行(夹在 2、4 中间)不该被"连续区间"那套逻辑捎带上。
    const rows = Array.from(host.querySelectorAll('.fview__ln'))
    expect(rows[1].classList.contains('is-focus')).toBe(true) // 第 2 行
    expect(rows[2].classList.contains('is-focus')).toBe(false) // 第 3 行
    expect(rows[3].classList.contains('is-focus')).toBe(true) // 第 4 行
    expect((host.querySelector('.fview__sub') as HTMLElement).textContent).toContain('第 2、4 行')
  })

  // ★ Edit 那种行没有 data-line —— 不能凭空标一段出来(标了就是在说"她读了第 1 行")。
  it('没有 data-line 的行不标任何东西', async () => {
    const { conn } = fakeConn({
      'files.open': { path: '/work/a.ts', content: 'a\nb', truncated: false, binary: false, bytes: 3, kind: 'text' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/a.ts')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.querySelectorAll('.is-focus').length).toBe(0)
    expect((host.querySelector('.fview__sub') as HTMLElement).textContent).toBe('/work/a.ts')
  })

  // ★ 「太大」和「不是文本」是**两句不同的话**。合成一个布尔的话,那行字必然有一半时候是假话。
  it('太大 / 不是文本各说各的', async () => {
    const big = fakeConn({
      'files.open': { path: '/work/big.log', content: '', truncated: true, binary: false, bytes: 1_500_000, kind: 'text' }
    })
    const m1 = mount(big.conn)
    m1.box.innerHTML = fileRow('/work/big.log')
    ;(m1.box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(m1.host.textContent).toContain('1.4 MB')
    expect(m1.host.querySelector('.fview__src')).toBeNull()

    // ⚠️ 拿一个**认不出后缀**的文件来试(`.bin`)。别用 `.png` —— 那种现在走的是图片那条路,
    //    压根不会来问 `files.open`。这句"不是文本"如今只服务于剩下的那些:.zip / .woff /
    //    一个叫 dump.txt 的二进制。
    const bin = fakeConn({
      'files.open': { path: '/work/a.bin', content: '', truncated: false, binary: true, bytes: 900, kind: 'text' }
    })
    const m2 = mount(bin.conn)
    m2.box.innerHTML = fileRow('/work/a.bin')
    ;(m2.box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(m2.host.textContent).toContain('不是文本文件')
  })

  // 预览那一侧失败了要**说人话**,而且源码那个页签还得在(它是这时候唯一的退路)。
  it('要不到票时说人话,源码页签还留着', async () => {
    const { conn } = fakeConn({
      'preview.grant': Promise.reject(new Error('这个文件读不出来了 —— 多半是刚才被删掉或改名了。')),
      'files.open': { path: '/work/a.html', content: 'x', truncated: false, binary: false, bytes: 1, kind: 'html' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/a.html')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.textContent).toContain('被删掉或改名')
    expect((host.querySelector('.fview__tabs') as HTMLElement).hidden).toBe(false)
    ;(host.querySelector('[data-mode="source"]') as HTMLElement).click()
    await settle()
    expect(host.querySelector('.fview__src')).toBeTruthy()
  })
})

// 「待现查」那档(chat-view.ts 的 hydrateMentions 打的 data-chat/data-mention,没有 data-file)。
// 点了先发 mention.resolve 现问电脑,查到了才落到跟已知文件完全一样的那条开文件的路。
const mentionMark = (mention: string, chatId: string, extra = ''): string =>
  `<code data-chat="${chatId}" data-mention="${mention}" ${extra}>x</code>`

describe('待现查(mention.resolve)', () => {
  it('查到了就跟已知文件一样打开', async () => {
    const { conn, asked } = fakeConn({
      'mention.resolve': { path: '/work/a.ts' },
      'files.open': { path: '/work/a.ts', content: 'let a', truncated: false, binary: false, bytes: 5, kind: 'text' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = mentionMark('a.ts', 'chat-1')
    ;(box.querySelector('code') as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['mention.resolve', 'files.open'])
    expect(host.textContent).toContain('let a')
  })

  // 行号走的是 data-mention-line 那三个字段(不是 data-line 那三个,那些是已知那档专用的)。
  it('行号从 data-mention-line 那三个字段落到 Focus 上', async () => {
    const { conn } = fakeConn({
      'mention.resolve': { path: '/work/a.ts' },
      'files.open': { path: '/work/a.ts', content: 'a\nb\nc', truncated: false, binary: false, bytes: 5, kind: 'text' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = mentionMark('a.ts', 'chat-1', 'data-mention-line="2" data-mention-end-line="3"')
    ;(box.querySelector('code') as HTMLElement).click()
    await settle()
    expect(host.querySelectorAll('.fview__code.is-focus').length).toBe(2)
  })

  // ★ 查不到(这个项目根里真没有 / 不是这段对话认识的项目)—— 说人话,不是白屏。
  it('查不到就说人话', async () => {
    const { conn, asked } = fakeConn({
      'mention.resolve': Promise.reject(new Error('这个项目里找不到这个文件。'))
    })
    const { box, host } = mount(conn)
    box.innerHTML = mentionMark('package.json', 'chat-1')
    ;(box.querySelector('code') as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['mention.resolve'])
    expect(host.textContent).toContain('找不到这个文件')
  })

  it('连不上就说连不上', async () => {
    const { box, host } = mount(null)
    box.innerHTML = mentionMark('a.ts', 'chat-1')
    ;(box.querySelector('code') as HTMLElement).click()
    await settle()
    expect(host.textContent).toContain('连不上')
  })

  // ★ 慢回来的那一份不能盖掉已经关掉的屏(同「对账与说人话」那组里 files.open 那条)。
  it('mention.resolve 回来时已经关掉了就不画', async () => {
    let release = (v: unknown): void => void v
    const slow = new Promise((r) => (release = r))
    const { conn } = fakeConn({ 'mention.resolve': slow })
    const { box, host, fv } = mount(conn)
    box.innerHTML = mentionMark('a.ts', 'chat-1')
    ;(box.querySelector('code') as HTMLElement).click()
    fv.close()
    release({ path: '/work/a.ts' })
    await settle()
    expect(host.hidden).toBe(true)
  })
})

// ⑥ 每种格式走哪条路。这一组钉的是**分岔本身** —— 走错了不报错,只是屏幕上看着不对。
describe('格式', () => {
  const grant = { 'preview.grant': { url: 'preview/p-x/a', expiresAt: '' } }

  it('图片走 <img> + 票,不去 files.open 那条只回文本的路', async () => {
    const { conn, asked } = fakeConn(grant)
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/shot.png')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['preview.grant'])
    const img = host.querySelector('.fview__img') as HTMLImageElement
    expect(img?.getAttribute('src')).toBe('preview/p-x/a')
    // 图片没有源码可看 —— 给两个页签等于给一个必然落空的按钮。
    expect((host.querySelector('.fview__tabs') as HTMLElement).hidden).toBe(true)
  })

  // ★ svg 是**又能看又能读**的那一种:默认看图(这一屏是只读的),但源码页签得在。
  it('svg 默认看图,源码页签还在', async () => {
    const { conn, asked } = fakeConn({
      ...grant,
      'files.open': { path: '/work/i.svg', content: '<svg/>', truncated: false, binary: false, bytes: 6, kind: 'svg' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/i.svg')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.querySelector('.fview__img')).toBeTruthy()
    expect((host.querySelector('.fview__tabs') as HTMLElement).hidden).toBe(false)
    ;(host.querySelector('[data-mode="source"]') as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['preview.grant', 'files.open'])
    expect(host.querySelector('.fview__src')).toBeTruthy()
  })

  // pdf 交给浏览器自带的阅读器(iframe),另外**必须**留一颗 ↗:iOS 上塞在 iframe 里的 PDF
  // 常常只给第一页、还滚不动,而同一个 URL 在 Safari 里开就是完整的。
  it('pdf 走 iframe,并给出「用浏览器打开」', async () => {
    const { conn } = fakeConn(grant)
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/spec.pdf')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.querySelector('iframe')).toBeTruthy()
    const pop = host.querySelector('[data-act="pop"]') as HTMLAnchorElement
    expect(pop.hidden).toBe(false)
    expect(pop.getAttribute('href')).toBe('preview/p-x/a')
  })

  // 音视频用**媒体元素**,不是"塞进 iframe 让浏览器自己长个播放器"—— 后者能不能成取决于
  // 内建媒体文档在 sandbox 里的行为,没实测过的不该写进产品路径(见 file-view.ts 的注释)。
  it.each([
    ['/work/clip.mp4', 'video'],
    ['/work/talk.m4a', 'audio']
  ])('%s 走 <%s controls> + 票', async (path, tag) => {
    const { conn, asked } = fakeConn(grant)
    const { box, host } = mount(conn)
    box.innerHTML = fileRow(path)
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['preview.grant'])
    const el = host.querySelector(`${tag}.fview__media`) as HTMLMediaElement
    expect(el?.getAttribute('src')).toBe('preview/p-x/a')
    expect(el.controls).toBe(true)
    // 没有源码可看 ⇒ 不给页签(同图片那条)。
    expect((host.querySelector('.fview__tabs') as HTMLElement).hidden).toBe(true)
    expect(host.querySelector('iframe')).toBeNull()
  })

  // ★ markdown **不要票**:它的正文就是文本,多开一条没有 Authorization 的路是白开。
  it('markdown 在本地渲染,一张票都不要', async () => {
    const { conn, asked } = fakeConn({
      'files.open': { path: '/work/a.md', content: '# 标题\n\n正文', truncated: false, binary: false, bytes: 12, kind: 'markdown' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/a.md')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(asked).toEqual(['files.open'])
    expect(host.querySelector('.fview__md h1')?.textContent).toBe('标题')
    // 切到源码不该再往返一次以外的事:同一条 op,画的是带行号的正文。
    ;(host.querySelector('[data-mode="source"]') as HTMLElement).click()
    await settle()
    expect(host.querySelector('.fview__src')).toBeTruthy()
    expect(host.querySelector('.fview__md')).toBeNull()
  })

  // 票五分钟就过期,而过期的表现是 `<img>` 一声不吭地空着 —— 得把话说出来。
  it('图取不回来时说人话', async () => {
    const { conn } = fakeConn(grant)
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/shot.png')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    ;(host.querySelector('.fview__img') as HTMLImageElement).dispatchEvent(new Event('error'))
    expect(host.textContent).toContain('票可能过期了')
  })

  // ↗ 指的是**这一次**那张票。切到源码之后它必须收起来 —— 留着就是指向上一屏的死链接。
  it('切到源码时把 ↗ 收起来', async () => {
    const { conn } = fakeConn({
      ...grant,
      'files.open': { path: '/work/a.html', content: 'x', truncated: false, binary: false, bytes: 1, kind: 'html' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = fileRow('/work/a.html')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    const pop = host.querySelector('[data-act="pop"]') as HTMLAnchorElement
    expect(pop.hidden).toBe(false)
    ;(host.querySelector('[data-mode="source"]') as HTMLElement).click()
    await settle()
    expect(pop.hidden).toBe(true)
    expect(pop.hasAttribute('href')).toBe(false)
  })
})

describe('对账与说人话', () => {
  // ★ 同 Lightbox 那条:慢回来的那一份不能画到一个已经关掉、或者已经换了文件的屏上。
  it('回来时已经关掉了就不画', async () => {
    let release = (v: unknown): void => void v
    const slow = new Promise((r) => (release = r))
    const { conn } = fakeConn({ 'files.open': slow })
    const { box, host, fv } = mount(conn)
    box.innerHTML = fileRow('/work/a.ts')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    fv.close()
    release({ path: '/work/a.ts', content: 'late', truncated: false, binary: false, bytes: 4, kind: 'text' })
    await settle()
    expect(host.querySelector('.fview__src')).toBeNull()
  })

  it('连不上就说连不上,不是一片空白', async () => {
    const { box, host } = mount(null)
    box.innerHTML = fileRow('/work/a.ts')
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect(host.textContent).toContain('连不上')
  })

  // ★ 文件行落在工具卡里,而工具卡的展开/收起是委托在**更靠里**的 #chat 上 —— 这一下必须
  //   在捕获阶段掐断,否则点开文件会顺手把那张卡折起来。
  it('里层那条委托一次都收不到', () => {
    const { conn } = fakeConn({ 'files.open': { content: '', truncated: false, binary: false, bytes: 0, html: false, path: '' } })
    const { box } = mount(conn)
    box.innerHTML = `<div id="chat"><div class="tl tl--tool">${fileRow('/work/a.ts')}</div></div>`
    const inner = vi.fn()
    ;(box.querySelector('#chat') as HTMLElement).addEventListener('click', inner)
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    expect(inner).not.toHaveBeenCalled()
  })
})

describe('纯函数', () => {
  it('codeHtml 每行一个行号,空行也占一行', () => {
    const html = codeHtml('a\n\nb')
    expect([...html.matchAll(/fview__ln/g)].length).toBe(3)
    expect(html).toContain('&nbsp;')
  })

  it('codeHtml 转义,不让文件内容变成 HTML', () => {
    expect(codeHtml('<script>x</script>')).not.toContain('<script>')
  })

  // ★ 截断必须**说出来**。「看着完整其实不是」是这份代码库反复栽过的那类坑。
  it('codeHtml 超过上限就截断,并说还有多少行', () => {
    const html = codeHtml(Array.from({ length: 3100 }, (_, i) => `line ${i}`).join('\n'))
    expect([...html.matchAll(/fview__ln/g)].length).toBe(3000)
    expect(html).toContain('还有 100 行')
  })

  // ★★ Read 带行号那一路。整份画不下的时候,窗口不挪过去 = "打开了但看不到" ——
  //    她读的是第 4200 行,而你看到的永远是文件开头那 3000 行。
  it('窗口挪到她读的那一段(往上留一点上下文)', () => {
    expect(windowStart(10_000, { startLine: 4200 })).toBe(4180)
  })

  it('文件整份装得下时不挪窗口', () => {
    expect(windowStart(500, { startLine: 400 })).toBe(1)
    expect(windowStart(5000, undefined)).toBe(1)
  })

  // ★ 末尾要夹住:不夹的话读第 4990 行只画得出 30 行,下面一大片空,而窗口装得下 3000 行。
  it('贴着文件末尾时把窗口夹回来,这一屏是满的', () => {
    expect(windowStart(5000, { startLine: 4990 })).toBe(2001)
    expect(codeHtml(Array.from({ length: 5000 }, (_, i) => `L${i + 1}`).join('\n'), { startLine: 4990 }).match(/fview__ln/g)?.length).toBe(3000)
  })

  it('开头附近不会越界到 0 行', () => {
    expect(windowStart(5000, { startLine: 3 })).toBe(1)
  })

  // ★ 行号是真实行号。窗口挪走了还从 1 数,那个数字就是假的 —— 拿它跟电脑上的编辑器对行,
  //   对不上比没有更糟。
  it('行号从真实行号起算,不是这一屏的第几行', () => {
    const html = codeHtml(Array.from({ length: 10_000 }, (_, i) => `L${i + 1}`).join('\n'), { startLine: 4200, endLine: 4210 })
    expect(html).toContain('>4180<')
    expect(html).toContain('>7179<') // 4180 + 3000 - 1,窗口的最后一行
    expect(html).not.toContain('>1<')
  })

  it('焦点那几行(含首尾)标出来,别的行不标', () => {
    const html = codeHtml('a\nb\nc\nd', { startLine: 2, endLine: 3 })
    expect([...html.matchAll(/fview__code is-focus/g)].length).toBe(2)
    expect([...html.matchAll(/fview__ln is-focus/g)].length).toBe(2)
  })

  // ★ `lines` 是离散集合,不是连续区间 —— 37、88 都标,中间那些一个都不该沾上。
  //   和上面那条「区间」的差别就是这条测试存在的理由:改错了(比如退化成 min..max 全涂)
  //   这条会先炸。
  it('lines 给的是离散行号,不是 min..max 那段区间', () => {
    const html = codeHtml('a\nb\nc\nd\ne', { startLine: 2, lines: [2, 5] })
    expect([...html.matchAll(/fview__code is-focus/g)].length).toBe(2)
    expect([...html.matchAll(/fview__ln is-focus/g)].length).toBe(2)
  })

  // ★ 只给起点时高亮**只标起点那一行**(那种 Read 一直读到文件末尾,整段全涂等于没涂)——
  //   代价是副标题必须说「第 2 行**起**」,不然这一行高亮读起来像"她只读了这一行"。
  it('只给起点时只标那一行,而那个「起」字由副标题补上', async () => {
    expect([...codeHtml('a\nb\nc', { startLine: 2 }).matchAll(/fview__code is-focus/g)].length).toBe(1)

    const { conn } = fakeConn({
      'files.open': { path: '/work/a.ts', content: 'a\nb\nc', truncated: false, binary: false, bytes: 5, kind: 'text' }
    })
    const { box, host } = mount(conn)
    box.innerHTML = `<button class="tl__file" data-file="/work/a.ts" data-line="2">x</button>`
    ;(box.querySelector('.tl__file') as HTMLElement).click()
    await settle()
    expect((host.querySelector('.fview__sub') as HTMLElement).textContent).toContain('第 2 行起')
  })

  // ★ 两头都要说。只说下面截了多少的话,窗口一挪,上面凭空少掉的几千行是无声的 ——
  //   这一屏看起来就像"这个文件是从第 4180 行开始的"。
  it('上下两头各说截掉了多少', () => {
    const html = codeHtml(Array.from({ length: 8000 }, (_, i) => `L${i + 1}`).join('\n'), { startLine: 4200 })
    expect(html).toContain('上面还有 4179 行')
    expect(html).toContain('还有 821 行没画出来')
  })

  it('fmtBytes', () => {
    expect(fmtBytes(999)).toBe('999 B')
    expect(fmtBytes(1536)).toBe('1.5 KB')
    expect(fmtBytes(1_500_000)).toBe('1.4 MB')
    expect(fmtBytes(NaN)).toBe('?')
  })
})
