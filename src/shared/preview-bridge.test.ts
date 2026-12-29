// @vitest-environment jsdom
//
// **那段注进 iframe 里的脚本本身**(PREVIEW_BRIDGE_SCRIPT)。
//
// 为什么这一份非有不可:那是一个**字符串** —— tsc 不看它、eslint 不看它、编译器不会因为里面
// 写错一个字而说一句话,而它会被拼进用户自己那份 html 里在**另一个 document** 里跑起来。
// 唯一能在 CI 里抓住它的办法就是真把它 eval 起来。这里跑在 jsdom 上,`parent === window`,
// 所以它 post 给"父窗口"的那些消息我们自己就收得到。
//
// 钉这几件事:
//  ① 语法过得去、而且加载完就主动报一次位置(父侧靠这第一条判断"桥活了",见 html-doc-bridge)。
//  ② 收到 goto 且那个锚点在 ⇒ 把那个元素滚进视野。
//  ③ 收到 goto 但锚点不在了 ⇒ 退回 top(那份文档改过、那一节没了,这条路不能也失效)。
//  ④ 页面用**内层容器**滚(`body{overflow:hidden}` + 一个 overflow:auto 的 div,稿子里的
//     常见写法)⇒ 上报和 goto 认的是**同一个**容器,不是恒为 0 的 pageYOffset。
//  ⑤ **指向另一份文件的链接要拦下来交给父窗口**(用户报的第 1、3 条)——而**只拦平地左键**:
//     多拦一种(同页锚点、带修饰键、新窗口、download)就是把那种点击弄死,而且是静默的。
//  ⑥ 父窗口说"这一跳我接不了"⇒ 自己走过去。少了这条,父侧接不了的链接会因为我们
//     preventDefault 过而变成死链。

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { PREVIEW_BRIDGE_KEY, PREVIEW_BRIDGE_SCRIPT, type BridgePos } from './preview-bridge'

/** 收下这段脚本 post 给"父窗口"的所有消息(pos 和 open 混在一条流里)。 */
let posted: BridgePos[] = []
/**
 * 这一次 boot 装上的监听器 —— afterEach 要摘干净,理由在 boot 上。
 *
 * ⚠️ 第三格(那个 options)**必须一起记着**:`removeEventListener` 是按
 * 「type + 函数 + capture 这三样」配对的,摘的时候漏掉 capture 就摘不下**捕获阶段**那几条
 * (scroll / click / wheel 都是捕获的)。表现是从第二个用例起 window 上挂着 N 份脚本,
 * 同一下滚轮报上来 N 条 —— 2026-10-04 加那条 wheel 用例时当场撞上(前面的用例没撞上
 * 纯粹是因为它们断言的那几条消息恰好不是捕获监听器发的)。
 */
let handlers: [string, EventListener, boolean | AddEventListenerOptions | undefined][] = []
/** 被 scrollIntoView 的元素(jsdom 没这个方法)。 */
let scrolled: Element[] = []

/** 让出一轮宏任务:脚本里 scroll 那条上报是 120ms 节流的,别的都是同步的。 */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

/** 装一个"能滚"的元素:jsdom 的 scrollHeight/clientHeight 恒为 0,自己按住。 */
function makeScrollable(el: Element, scrollHeight: number, clientHeight: number): void {
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true })
}

/**
 * 冒充父窗口的那个 window —— 脚本里 `parent.postMessage` 打到这儿。
 * 同时它也是 goto 的 `source` 判据(脚本第一句就是 `e.source !== parent`)。
 */
const fakeParent = { postMessage: (data: unknown): void => void posted.push(data as BridgePos) }

/**
 * 冒充这份文档的 `location`。除了 `href` 可写(脚本收到 `nav` 就往它上面赋值,那是判据),
 * 其余几个字段照抄真的那一份 —— 链接的 protocol/host 判断要对得上 jsdom 的文档地址。
 */
let loc: { pathname: string; hash: string; protocol: string; host: string; href: string }

/**
 * 把脚本跑起来(等于 iframe 里解析到那个 `<script>` 的那一刻)。
 *
 * ⚠️ **`addEventListener` / `parent` / `location` 是当参数喂进去的**(函数参数在函数体里遮住
 * 同名全局)。三个理由:
 *   · 这份文件里每个用例都要 boot 一次,而 jsdom 的 window 是**整个文件共用一个** ——
 *     不把监听器记下来摘掉,第二个用例里就有两份脚本同时在跑(表现是一次 goto 滚两下,
 *     这条测试第一版就是这么红的);
 *   · `parent` 在 jsdom 里就是 window 自己,喂一个假的才分得出"父窗口发来的"和"别人发来的";
 *   · `location.href = …` 在 jsdom 里是**未实现的导航**(只会往虚拟控制台吐一条 not
 *     implemented,赋值本身没有任何可观察结果)⇒ 喂一个假的才看得见"它真的走过去了"。
 */
function boot(): void {
  const add = (type: string, fn: EventListener, opts?: boolean | AddEventListenerOptions): void => {
    handlers.push([type, fn, opts])
    window.addEventListener(type, fn, opts)
  }
  new Function('addEventListener', 'parent', 'location', PREVIEW_BRIDGE_SCRIPT)(add, fakeParent, loc)
}

/** 同 `makeScrollable`,横向那一对(jsdom 的 scrollWidth/clientWidth 同样恒为 0)。 */
function makeHScrollable(el: Element, scrollWidth: number, clientWidth: number): void {
  Object.defineProperty(el, 'scrollWidth', { value: scrollWidth, configurable: true })
  Object.defineProperty(el, 'clientWidth', { value: clientWidth, configurable: true })
}

/** 在某个元素上滚一下滚轮。脚本那条监听器挂在 window 的**捕获**阶段,所以要 bubbles。 */
function wheel(sel: string, init: WheelEventInit = {}): void {
  const el = document.querySelector(sel)
  if (!el) throw new Error(`没有这个元素:${sel}`)
  el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init }))
}

/** 这段脚本报上来的 wheel 消息,只留断言要看的四个数。 */
const wheels = (): { dx: number; dy: number; l: boolean; r: boolean }[] =>
  posted
    .filter((m) => (m as { t: string }).t === 'wheel')
    .map((m) => {
      const w = m as unknown as { dx: number; dy: number; l: boolean; r: boolean }
      return { dx: w.dx, dy: w.dy, l: w.l, r: w.r }
    })

/**
 * 冒充父窗口发一条 goto。
 *
 * ⚠️ **不能用 `window.postMessage`**:jsdom 那个实现不填 `event.source`(恒为 null),而脚本
 * 里第一句判据就是 `e.source !== parent`(那条判据是真的要有的 —— 见 html-doc-bridge.ts 的
 * 文件头 ①)。所以这里自己造事件、事后 defineProperty 一个 source(构造器只收真 Window)。
 */
function goto(d: { hash?: string; top?: number | null }, source: unknown = fakeParent): void {
  const ev = new MessageEvent('message', {
    data: { k: PREVIEW_BRIDGE_KEY, t: 'goto', hash: d.hash ?? '', top: d.top ?? null }
  })
  Object.defineProperty(ev, 'source', { value: source, configurable: true })
  window.dispatchEvent(ev)
}

/** 冒充父窗口发一条「这一跳我接不了,你自己去」。 */
function handBack(url: string): void {
  const ev = new MessageEvent('message', { data: { k: PREVIEW_BRIDGE_KEY, t: 'nav', url } })
  Object.defineProperty(ev, 'source', { value: fakeParent, configurable: true })
  window.dispatchEvent(ev)
}

/**
 * 点一下页面里的某条链接(冒泡到 window,脚本的拦截器就挂在那儿)。
 * `cancelable: true` 是必须的 —— MouseEvent 默认不可取消,那样 preventDefault 一声不吭地空转,
 * 而"拦没拦下来"正是这几条要测的东西。
 */
function clickLink(sel: string, init: MouseEventInit = {}): MouseEvent {
  const a = document.querySelector(sel)
  if (!a) throw new Error(`没有这条链接:${sel}`)
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true, ...init })
  a.dispatchEvent(ev)
  return ev
}

/** 最后一条位置上报(look 那条和它混在同一条流里,`posted.at(-1)` 不一定是它)。 */
const lastPos = (): BridgePos | undefined => posted.filter((m) => m.t === 'pos').at(-1)

/** 这段脚本报上来的 open 消息(拦下来那些)。 */
const opens = (): unknown[] => posted.filter((m) => (m as { t: string }).t === 'open')

/** 冒充父窗口发一条 find(同 goto,`source` 得自己按上 —— 理由在 goto 那儿)。 */
function find(q: string, i = 0, source: unknown = fakeParent): void {
  const ev = new MessageEvent('message', { data: { k: PREVIEW_BRIDGE_KEY, t: 'find', q, i } })
  Object.defineProperty(ev, 'source', { value: source, configurable: true })
  window.dispatchEvent(ev)
}

/** 冒充父窗口发一条 findstop。 */
function findStop(): void {
  const ev = new MessageEvent('message', { data: { k: PREVIEW_BRIDGE_KEY, t: 'findstop' } })
  Object.defineProperty(ev, 'source', { value: fakeParent, configurable: true })
  window.dispatchEvent(ev)
}

/** 查找战果那条流,只留下断言要看的两个数(`k`/`t` 每条都一样,留着只会让每条断言多两行噪音)。 */
const founds = (): { total: number; at: number }[] =>
  posted
    .filter((m) => (m as { t: string }).t === 'found')
    .map((m) => ({ total: (m as unknown as { total: number }).total, at: (m as unknown as { at: number }).at }))

/** 最后一次战果。 */
const lastFound = (): { total: number; at: number } | undefined => founds().at(-1)

beforeEach(() => {
  posted = []
  scrolled = []
  loc = {
    pathname: location.pathname,
    hash: '',
    protocol: location.protocol,
    host: location.host,
    href: location.href
  }
  Element.prototype.scrollIntoView = function stub(this: Element): void {
    scrolled.push(this)
  }
  // ⚠️ jsdom **没有** `Range.prototype.getBoundingClientRect`(CSSOM View 那一半没实现)——
  //    不按一个上去的话,脚本里 reveal() 那句 try 当场抛,catch 把它咽掉,于是"命中要滚进
  //    视野"这条测试会安静地变成一条什么都没测的绿。按一个全 0 的:那正好是脚本里
  //    「量不出矩形 ⇒ 退到命中所在的那个元素」那一支(真 Chromium 上量得出,走另一支)。
  Range.prototype.getBoundingClientRect = (): DOMRect =>
    ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 }) as DOMRect
  handlers = []
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
  document.body.innerHTML = '<h2 id="sec-1">一</h2><h2 id="sec-9">九</h2>'
})

afterEach(() => {
  for (const [type, fn, opts] of handlers) window.removeEventListener(type, fn, opts)
  handlers = []
})

describe('PREVIEW_BRIDGE_SCRIPT', () => {
  it('★★ 全 ASCII、而且不含 `</script`(那个文件头的 ① 和 ②)', () => {
    // 这两条是**注入机制本身**的前提,不是风格:
    //  ① 注入是在字节上做的拼接(main/preview-bridge.ts),而被预览的稿子可能是
    //     GB18030 / Shift-JIS —— 非 ASCII 的插入片段在那种编码里就是整页乱码;
    //  ② 脚本里出现 `</script` 会把注入的那个 script 块当场截断,后面半截变成正文。
    // 两样都**不会报错**,只会静默出错,所以只能由这一条钉着 —— 而这段脚本一直在加东西
    // (2026-09-15 那 ⌘F 那一截就加了六十行)。
    expect(PREVIEW_BRIDGE_SCRIPT.match(/[^\x00-\x7f]/g), '这几个字符不是 ASCII').toBe(null)
    expect(PREVIEW_BRIDGE_SCRIPT).not.toContain('</script')
  })

  it('★ 语法过得去,而且**一跑起来就报一次位置**(父侧靠这一条判断桥活了)', async () => {
    boot()
    await settle()
    expect(posted.length).toBeGreaterThanOrEqual(1)
    expect(posted[0]).toMatchObject({ k: PREVIEW_BRIDGE_KEY, t: 'pos', hash: '', nav: false })
    expect(posted[0].path).toBe(location.pathname)
    expect(typeof posted[0].top).toBe('number')
  })

  it('★ look:一跑起来就报页面底色 / 字色;页面改了 body 的 class(自己的主题开关)⇒ 重报,值没变不报', async () => {
    const st = document.createElement('style')
    st.textContent = 'body{background-color: rgb(245, 247, 250); color: rgb(31, 41, 55)} body.dk{background-color: rgb(13, 17, 23); color: rgb(230, 237, 243)}'
    document.head.appendChild(st)
    try {
      boot()
      await settle()
      const looks = (): { bg: string; fg: string }[] =>
        posted.filter((m) => (m as { t: string }).t === 'look') as unknown as { bg: string; fg: string }[]
      expect((posted[0] as { t: string }).t, '第一条仍是 pos(父侧靠它判断桥活了)').toBe('pos')
      expect(looks().at(-1)).toMatchObject({ bg: 'rgb(245, 247, 250)', fg: 'rgb(31, 41, 55)' })
      document.body.classList.add('dk')
      await settle()
      expect(looks().at(-1)).toMatchObject({ bg: 'rgb(13, 17, 23)', fg: 'rgb(230, 237, 243)' })
      // 改一个不影响颜色的属性 ⇒ 这一份脚本不再报(先清掉,只看之后那段)。
      posted = []
      document.body.setAttribute('data-x', '1')
      await settle()
      expect(looks()).toEqual([])
    } finally {
      document.body.classList.remove('dk')
      document.body.removeAttribute('data-x')
      st.remove()
    }
  })

  it('★ goto 带的锚点在 ⇒ 滚到那个元素', async () => {
    boot()
    await settle()
    goto({ hash: 'sec-9', top: 4000 })
    await settle()
    expect(scrolled.map((e) => e.id)).toEqual(['sec-9'])
    expect(window.scrollTo, '锚点找到了就不该再按像素值滚一遍').not.toHaveBeenCalled()
  })

  it('★ 锚点不在了(那一节被删了)⇒ 退回 top', async () => {
    boot()
    await settle()
    goto({ hash: '早没了的一节', top: 1980 })
    await settle()
    expect(scrolled).toEqual([])
    expect(window.scrollTo).toHaveBeenCalledWith(0, 1980)
  })

  it('★ 不是父窗口发来的消息一律不理(iframe 里也可能有别的东西在 postMessage)', async () => {
    boot()
    await settle()
    const before = posted.length
    goto({ hash: 'sec-9' }, { postMessage(): void {} }) // 别的什么窗口
    await settle()
    expect(scrolled).toEqual([])
    expect(posted.length).toBe(before)
  })

  it('★ `nav` 只在**人刚点过**的锚点跳转上为真 —— scrollspy 改 hash 不算', async () => {
    // 父侧只在 nav 为真时才往跳转环里押位置(html-doc-bridge.ts)。这一位错了的后果:
    // 一个滚一下就改 hash 的稿子会把 16 格的环冲干净,而"回到刚才那儿"从此指不到别处。
    boot()
    window.dispatchEvent(new Event('hashchange'))
    await settle()
    expect(lastPos()?.nav, '没人点过 ⇒ 不算一次跳转').toBe(false)

    window.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    window.dispatchEvent(new Event('hashchange'))
    await settle()
    expect(lastPos()?.nav).toBe(true)
  })

  it('★ 点指向**另一份文件**的链接 ⇒ 拦下来,报一条 open 给父窗口(见文件头 ⑤)', async () => {
    document.body.innerHTML = '<a id="go" href="/proj/sub/x.html#sec-9">架构图</a>'
    boot()
    await settle()
    const ev = clickLink('#go')
    expect(ev.defaultPrevented, '不拦的话 iframe 自己跳走,外面那层什么都不知道').toBe(true)
    expect(opens()).toEqual([
      {
        k: PREVIEW_BRIDGE_KEY,
        t: 'open',
        url: `${location.origin}/proj/sub/x.html#sec-9`,
        path: '/proj/sub/x.html',
        hash: 'sec-9'
      }
    ])
  })

  it('★ 同一份文件里的 `#` 锚点**不拦** —— 那条由浏览器自己滚,再由 hashchange 报上来', async () => {
    document.body.innerHTML = '<a id="go" href="#sec-1">第一节</a><h2 id="sec-1">一</h2>'
    boot()
    await settle()
    const ev = clickLink('#go')
    expect(ev.defaultPrevented).toBe(false)
    expect(opens()).toEqual([])
  })

  it('★ 带修饰键 / 具名窗口 / download / 站外的一律不碰(拦了就是把那种点击弄死,而且没有报错)', async () => {
    document.body.innerHTML = `
      <a id="mod" href="/proj/a.html">新标签打开</a>
      <a id="named" href="/proj/b.html" target="report">具名窗口</a>
      <a id="dl" href="/proj/c.zip" download>下载</a>
      <a id="ext" href="https://example.com/d.html">站外</a>`
    boot()
    await settle()
    expect(clickLink('#mod', { metaKey: true }).defaultPrevented).toBe(false)
    expect(clickLink('#mod', { shiftKey: true }).defaultPrevented).toBe(false)
    expect(clickLink('#named').defaultPrevented, '具名 target 交给主进程的路由表(开子窗)').toBe(false)
    expect(clickLink('#dl').defaultPrevented).toBe(false)
    expect(clickLink('#ext').defaultPrevented, '换了 host ⇒ 不是我们能打开的东西').toBe(false)
    expect(opens()).toEqual([])
  })

  it('★ target="_blank" 指向同项目的另一份文件 ⇒ 照拦、报 open(原地换过去,不开没外壳的子窗)', async () => {
    document.body.innerHTML = `
      <a id="blank" href="/proj/b.html" target="_blank">新窗口</a>
      <a id="blankExt" href="https://example.com/d.html" target="_blank">站外新窗口</a>`
    boot()
    await settle()
    expect(clickLink('#blank').defaultPrevented).toBe(true)
    expect(clickLink('#blankExt').defaultPrevented, '站外的 _blank 仍交给主进程(系统浏览器)').toBe(false)
    expect(opens()).toEqual([
      { k: PREVIEW_BRIDGE_KEY, t: 'open', url: `${location.origin}/proj/b.html`, path: '/proj/b.html', hash: '' }
    ])
  })

  it('★ 链接里套着别的元素(`<a><span>图</span></a>`)也认得出来 —— target 是那个 span', async () => {
    document.body.innerHTML = '<a id="go" href="/proj/sub/x.html"><span id="in">图</span></a>'
    boot()
    await settle()
    expect(clickLink('#in').defaultPrevented).toBe(true)
    expect(opens()).toHaveLength(1)
  })

  it('★ 父窗口说「这一跳我接不了」⇒ 自己走过去(见文件头 ⑥)', async () => {
    boot()
    await settle()
    handBack('http://example.test/x.html')
    expect(loc.href, '少了这条退路,父侧接不了的链接会因为我们 preventDefault 过而变成死链').toBe(
      'http://example.test/x.html'
    )
  })

  it('★ 不是父窗口发来的 nav 一律不理(不然页面里任何一个 iframe 都能替它导航)', async () => {
    boot()
    await settle()
    const before = loc.href
    const ev = new MessageEvent('message', {
      data: { k: PREVIEW_BRIDGE_KEY, t: 'nav', url: 'http://evil.test/' }
    })
    Object.defineProperty(ev, 'source', { value: { postMessage(): void {} }, configurable: true })
    window.dispatchEvent(ev)
    expect(loc.href).toBe(before)
  })

  // ── ⌘F(2026-09-15)────────────────────────────────────────────────────────
  // 这几条钉的是**语义对齐**:同一记 ⌘F 在 md 预览上和在 html 预览上,数出来的必须是
  // 同一个数。md 那条走 find-chat/isearch(有自己的单测),html 这条是墙那边的一份重写 ——
  // 两份实现之间没有任何编译期约束,只有这几条断言。
  //
  // ⚠️ jsdom 上 `CSS.highlights` / `Highlight` 都不存在 ⇒ 脚本里那一段静默跳过(它本来就
  //    写成"有就画,没有就算了")。所以这里测得到的是**数数、取模、跳过隐藏、滚动**,
  //    测不到高亮那层颜色 —— 那一层只有真 Chromium 里看得见,归 e2e。

  it('★ find:数命中 + `at` 从 1 数 + 越界环形取模(和 runChatFind 逐字同一套)', async () => {
    document.body.innerHTML = '<p>照月 照月</p><p>照月</p>'
    boot()
    await settle()
    find('照月', 0)
    expect(lastFound()).toEqual({ total: 3, at: 1 })
    find('照月', 2)
    expect(lastFound()).toEqual({ total: 3, at: 3 })
    find('照月', 3)
    expect(lastFound(), '第 3 个再按下一个 ⇒ 回到第一个').toEqual({ total: 3, at: 1 })
    find('照月', -1)
    expect(lastFound(), '负数也要取模(⇧⏎ 从第一个往上走)').toEqual({ total: 3, at: 3 })
  })

  it('★ smart case:全小写不分大小写,带了大写就是在筛(同 isearch 的 fold)', async () => {
    document.body.innerHTML = '<p>TODO todo ToDo</p>'
    boot()
    await settle()
    find('todo')
    expect(lastFound()?.total, '全小写 ⇒ 三个都算').toBe(3)
    find('TODO')
    expect(lastFound()?.total, '带了大写 ⇒ 只有精确那一个').toBe(1)
  })

  it('★ 命中**不重叠**:在 `aaaa` 里搜 `aa` 是 2 个,不是 3 个', async () => {
    document.body.innerHTML = '<p>aaaa</p>'
    boot()
    await settle()
    find('aa')
    expect(lastFound()?.total).toBe(2)
  })

  it('★ 命中可以**跨元素**(`<b>照</b>月` 也算一个)—— 平串是整篇拼起来的', async () => {
    document.body.innerHTML = '<p><b>照</b>月来了</p>'
    boot()
    await settle()
    find('照月')
    expect(lastFound()).toEqual({ total: 1, at: 1 })
  })

  it('★★ 藏起来的子树不算数(display:none / visibility:hidden / script / style)', async () => {
    // 稿子里"收起来的侧栏""没选中的那一页 tab"是常态。不跳的话 `3/17` 里有一多半按
    // ⏎ 过去什么都没有 —— 而那正是最难解释的一种坏:数字在动,眼前不动。
    document.body.innerHTML =
      '<p>照月</p>' +
      '<div style="display:none"><p>照月</p><p>照月</p></div>' +
      '<div style="visibility:hidden"><p>照月</p></div>' +
      '<script>var s="照月"</' +
      'script><style>/* 照月 */</style>'
    boot()
    await settle()
    find('照月')
    expect(lastFound()).toEqual({ total: 1, at: 1 })
  })

  it('★ 空查询串 / 没命中 ⇒ 老老实实报 0/0(查找栏靠它写「没找到」)', async () => {
    document.body.innerHTML = '<p>照月</p>'
    boot()
    await settle()
    find('')
    expect(lastFound()).toEqual({ total: 0, at: 0 })
    find('不存在的词')
    expect(lastFound()).toEqual({ total: 0, at: 0 })
  })

  it('★ 当前那个命中要滚进视野', async () => {
    // jsdom 里所有矩形都是 0×0 ⇒ 走的是"量不出来就退到命中所在的那个元素"那一支。
    // 真 Chromium 上量得出矩形,于是走的是"看得见就一格都不滚"那一支 —— 那一档归 e2e。
    document.body.innerHTML = '<p id="p1">照月</p><p id="p2">照月</p>'
    boot()
    await settle()
    find('照月', 1)
    expect(scrolled.map((e) => (e as HTMLElement).id)).toEqual(['p2'])
  })

  it('★ findstop 幂等:没画过的时候叫它也不许炸', async () => {
    document.body.innerHTML = '<p>照月</p>'
    boot()
    await settle()
    expect(() => findStop()).not.toThrow()
    find('照月')
    expect(() => findStop()).not.toThrow()
  })

  it('★ 不是父窗口发来的 find 一律不理(页面里别的 iframe 也能往这儿 post)', async () => {
    document.body.innerHTML = '<p>照月</p>'
    boot()
    await settle()
    find('照月', 0, { postMessage(): void {} })
    expect(founds(), '一条战果都不该报上去').toEqual([])
  })

  // ── 横扫那条(2026-10-04)────────────────────────────────────────────────────
  // 为什么要走桥:事件在 iframe 自己的文档里起灭,跨文档不冒泡,父窗口那条识别器一条都收
  // 不到 —— 在 html 预览上左右扫什么都不会发生(整段在 BridgeWheel 上)。
  it('★ 滚一下滚轮 ⇒ 把原始增量报上去(识别交给父侧,阈值只有一份)', async () => {
    boot()
    await settle()
    wheel('body', { deltaX: -40, deltaY: 2 })
    expect(wheels()).toEqual([{ dx: -40, dy: 2, l: false, r: false }])
  })

  it('★ ctrl+wheel **不报** —— 那是捏合缩放,不是横扫', async () => {
    boot()
    await settle()
    wheel('body', { deltaX: -40, deltaY: 0, ctrlKey: true })
    expect(wheels()).toEqual([])
  })

  it('★ 指针底下那条链上还能横滚 ⇒ `l`/`r` 如实报(父侧第 ③ 道闸:到边了才算横扫)', async () => {
    document.body.innerHTML = '<div id="pane" style="overflow-x:auto"><p id="t">x</p></div>'
    const pane = document.getElementById('pane')!
    makeHScrollable(pane, 2000, 800) // 能滚 1200
    pane.scrollLeft = 500

    boot()
    await settle()
    wheel('#t', { deltaX: -40 })
    expect(wheels().at(-1), '两边都还有余量').toMatchObject({ l: true, r: true })

    pane.scrollLeft = 0
    wheel('#t', { deltaX: -40 })
    expect(wheels().at(-1), '顶到最左了 ⇒ 这一划该交给后退').toMatchObject({ l: false, r: true })
  })

  it('★ 页面用内层容器滚:上报和 goto 认的是同一个容器', async () => {
    document.body.innerHTML = '<div id="wrap"><h2 id="sec-1">一</h2></div>'
    const wrap = document.getElementById('wrap')!
    makeScrollable(wrap, 5000, 800) // 差 4200
    makeScrollable(document.documentElement, 800, 800) // 文档自己不滚(body{overflow:hidden})
    wrap.scrollTop = 1234

    boot()
    await settle()
    expect(lastPos()?.top, '认的是那个内层容器,不是恒为 0 的 pageYOffset').toBe(1234)

    goto({ top: 2222 })
    await settle()
    expect(wrap.scrollTop).toBe(2222)
    expect(window.scrollTo, '内层容器在滚的时候不该去动 window').not.toHaveBeenCalled()
  })
})
