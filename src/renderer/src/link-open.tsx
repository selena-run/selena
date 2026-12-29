// 全应用的链接接管:一个 document 级捕获委托 + 链接右键菜单。
//
// WHY 委托而不是每处覆写 <a>:此前只有主对话的 react-markdown 覆写了 `a`,于是每一个
// dangerouslySetInnerHTML 面板(秘书抽屉消息 / Plan「方案」/ 代码 tab 的 md 预览)里的链接
// 都是裸 <a href> —— 点它就是主窗口 top-level 导航,被 main 的 will-navigate 守卫拦掉,表现
// 为**静默什么都不发生**。三处一起漏掉正因为没有单一入口。委托挂在捕获阶段的 document 上,
// 任何未来新增的面板、任何第三方富文本渲染出的链接都自动被覆盖,不需要谁记得补一遍。
//
// 打开方式由用户定(links.ts 的 LinkPref,存 localStorage):默认系统默认浏览器,右键可选
// 内置窗口 / 指定程序 / 复制,并可把选择设为默认。localhost 始终进右侧预览面板(那是 agent
// 自己起的服务的正确落点,不该跳出应用)。

import { useEffect, useRef, useState } from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { message } from './echo'
import type { OpenWithApp } from '../../shared/api/system'
// 正文里可点的文件名用的是同一个注册点(App 挂载时注册的 openFileMentionAt)—— md 的相对
// 链接解析出来是**精确**路径,走它只是多一次已缓存的索引查询,不值得再开一个注册点。
import { openFileMention } from './file-mentions'
import { resolveChatLink, resolveDocLink } from './md-links'
import {
  classifyLink,
  coerceLinkPref,
  DEFAULT_LINK_PREF,
  LINK_PREF_KEY,
  plainClickAction,
  prefAppId,
  type LinkKind,
  type LinkPref
} from './links'

/**
 * 「跳走之前把当前位置记进跳转栈」。默认 noop —— 由 App 注入(见下面 configureLinkJump)。
 *
 * 为什么要注入:这个文件是**模块**(委托挂在 document 上,不属于任何组件),够不着 App()
 * 里的 `jumpRef`。同 cancel-stack 的 `configureCancelRouting`、isearch 的 `configureIsearch`
 * 那两个先例。
 */
let noteJump: () => void = () => {}

/**
 * 注入跳转栈的采集口。**只该由 App 在挂载时调一次。**
 *
 * 没注过就是 noop:单测里(md-link-click.test.tsx)只挂 LinkLayer 不挂 App,那儿点链接的
 * 行为一个字都不该因为跳转栈而变。
 */
function configureLinkJump(note: () => void): void {
  noteJump = note
}

function readPref(): LinkPref {
  try {
    return coerceLinkPref(localStorage.getItem(LINK_PREF_KEY))
  } catch {
    return DEFAULT_LINK_PREF
  }
}

function writePref(pref: LinkPref): void {
  try {
    localStorage.setItem(LINK_PREF_KEY, pref)
  } catch {
    /* private mode / quota — the choice just doesn't stick */
  }
}

/** Open a non-localhost link according to the user's saved preference. Also the fallback
 *  for a localhost URL when there is no preview pane to load it into. */
function openByPref(url: string): void {
  const pref = readPref()
  if (pref === 'inapp') window.api.browser.open(url)
  else if (pref.startsWith('app:')) void window.api.browser.openWith(url, prefAppId(pref)).then((ok) => {
    // 用户选定的程序被删掉/改名了 —— 别静默失败,退回系统默认浏览器。
    if (!ok) window.api.browser.openExternal(url)
  })
  else window.api.browser.openExternal(url)
}

type MenuState = { x: number; y: number; url: string; kind: LinkKind | null }

/** HTML 的 `<a>`,或内联 SVG 里的 `<a>`(D2 的 `link:`,2026-12-17)。 */
type Anchor = HTMLAnchorElement | SVGAElement

/** 这一记点在哪个 `<a href>` 上(没点在链接上就是 null)。 */
function anchorOf(e: MouseEvent): Anchor | null {
  const target = e.target as Element | null
  const a = target && typeof target.closest === 'function' ? target.closest('a[href]') : null
  return a instanceof HTMLAnchorElement || a instanceof SVGAElement ? a : null
}

/**
 * 绝对 URL。⚠️ SVG 的 `<a>` 上 `.href` 不是字符串而是 SVGAnimatedString —— 直接拿去 classifyLink
 * 会是 `[object SVGAnimatedString]`,于是被当成拒绝的 scheme 静默吞掉。按页面 base 自己解析,
 * 和 HTML `<a>.href` 的口径一致。
 */
function absHref(a: Anchor, raw: string): string {
  if (a instanceof HTMLAnchorElement) return a.href
  try {
    return new URL(raw, document.baseURI).href
  } catch {
    return ''
  }
}

/** The clicked anchor's absolute URL, or null if this event isn't ours to handle. */
function linkFromEvent(e: MouseEvent): { a: Anchor; url: string; raw: string } | null {
  const a = anchorOf(e)
  if (!a) return null
  const raw = a.getAttribute('href') ?? ''
  if (raw.startsWith('#')) return null // 页内锚点走 anchorJump,不进打开策略(也不弹右键菜单)
  return { a, url: absHref(a, raw), raw }
}

/**
 * 一块正文的边界。锚点只在**它自己那份文档里**找 —— 见 anchorJump。
 *
 * `.mdview-wrap` 是给**悬浮目录**的那一项(md-toc.tsx):目录项也是 `<a href="#slug">`,
 * 但它住在滚动容器**外面**(必须如此,否则跟着正文滚走)。少了这一项,`closest` 从目录里
 * 往上找不到任何一块正文 ⇒ 返回 false ⇒ 目录点了不动 —— 正是这条链路原本的那个坏法。
 */
const MD_SCOPE = '.markdown-body, .chat__log, [data-md-base], .mdview-wrap'

/**
 * 页内锚点(`[§11 阶段 0](#11-实施…)`)—— **自己滚**,不交给浏览器。返回 true = 这一下归我们了。
 *
 * 2026-08-31 用户报「预览文档中的链接为什么点击不跳转」。这儿原先一行 `return null` 把 `#`
 * 开头的一律放给浏览器(注释写着 "let the browser scroll"),而那时**标题连 id 都没有**
 * (marked v5 起不再生成,修在 shared/markdown.ts)—— 于是浏览器只给 `file://…/index.html`
 * 挂了个 hash,一动不动。两处缺一个都不够。
 *
 * 为什么修好 id 之后还要自己滚,不接着交给浏览器:
 *  · 主窗口的 URL 不该被正文里的一次跳转改掉(打包版是 `file://`,dev 版是 vite 的 SPA ——
 *    挂上 hash 之后刷新/复原都得多想一层);
 *  · 落点限定在**点击那个链接所在的那块正文里**。同屏可能有好几块 markdown(会话时间线 +
 *    右侧预览),按 document 找会跳到另一块里同名的标题上去。
 *
 * 找不到就在回显区说一句 —— 这个 bug 之所以拖到现在才报,正因为它的坏法是**静默**的。
 *
 * @param before 真的要滚之前那一刻跑一次(= 把当前位置压进跳转栈,好让 ⌥, 回得来)。
 *
 *   ⚠️ **收回调而不是让调用方在外面先调一次**,两个理由都是"顺序/判据不许分叉":
 *    · 记的是「你**离开**的那个点」,滚过去之后再记就是记到了落点上 —— 而这个函数里那两次
 *      滚动都是 `behavior: 'smooth'`(异步),在外面调"看起来"也对,靠的却是平滑滚动还没
 *      开始这个巧合。真正的保证是"在同一句之前";
 *    · 哪几下算"接管了"只有这儿知道(不在任何一块正文里 ⇒ 不接管;锚点不存在 ⇒ 接管但
 *      不滚)。在外面重算一遍判据,迟早和这儿分叉,而分叉的表现是栈里多出几条"原地"的
 *      位置 —— 按 ⌥, 没反应,却又不报错。
 */
function anchorJump(a: Anchor, raw: string, before: () => void): boolean {
  const scope = a.closest(MD_SCOPE)
  if (!scope) return false // 不是正文里的锚点(UI 自己的 `<a href="#">` 之类)—— 行为一个字不变
  let id = raw.slice(1)
  try {
    id = decodeURIComponent(id) // marked 把 href 里的中文百分号转义了,标题的 id 没有
  } catch {
    /* 半截的百分号转义 —— 按字面找 */
  }
  // `#` 和 `#top` 是「回到顶部」(GitHub 同)。
  //
  // ⚠️ 这两支不能合成一句 `scope.scrollIntoView()`:**这块正文自己往往就是那个滚动容器**
  //    (md 预览的 `.editor__mdview` 是 `overflow: auto`,styles.css:6198)。对滚动容器自己
  //    调 scrollIntoView 是「把它滚进**它父级**的视野」,而父级不滚 —— 于是什么都不发生,
  //    又是一次静默失败。会话时间线那边则相反(`.chat__log` 住在别人的滚动容器里),所以
  //    两支都要留着。
  if (!id || id.toLowerCase() === 'top') {
    before()
    if (scope.scrollHeight > scope.clientHeight) scope.scrollTo({ top: 0, behavior: 'smooth' })
    else scope.scrollIntoView({ block: 'start', behavior: 'smooth' })
    return true
  }
  // ⚠️ **遍历比对,不要拼选择器。** GitHub 规则出来的 slug 常以数字开头(`11-实施…`),
  //    `querySelector('#11-…')` 是非法选择器、当场抛 SyntaxError;而 `CSS.escape` 是给
  //    **标识符**用的(它会把它转成 `\31 1-…`),放进 `[id="…"]` 的字符串里反而是错的。
  //    一份文档里带 id 的元素就是那几十个标题,点一下遍历一次不值钱。
  const el = Array.from(scope.querySelectorAll('[id]')).find((n) => n.id === id)
  if (!el) {
    message(`这份文档里没有「#${id}」这个锚点 —— 标题的 id 按 GitHub 规则生成(标点和 § 会被删掉)`)
    // ⓘ 这一支**不调** before():接管了但没跳,压一条"当前位置"进栈只会让 ⌥, 原地踏步。
    return true // 仍然接管:让它去给页面挂个没用的 hash 更糟
  }
  before()
  openAncestorDetails(el)
  el.scrollIntoView({ block: 'start', behavior: 'smooth' })
  return true
}

/**
 * 折叠的 `<details>` 里,内容是浏览器原生的 `display: none`(不是我们哪层 CSS 关的)——
 * 对着这种元素调 `scrollIntoView` 是静默的空操作,和"锚点不存在"长得一模一样,但成因
 * 完全不同(2026-09-30 用户报「右侧菜单有些菜单项点击没有反应」,根因就是这个:TOC 靠
 * `querySelectorAll` 找标题,深度不论、折没折都找得到,可折叠的那些渲染不出来)。
 *
 * 一路把 `el` 头上所有折叠着的 `<details>` 展开(可能不止一层,`<details>` 能嵌 `<details>`)——
 * 不判断"到底是不是这一次跳转需要展开它":用户点的就是要去看这个锚点,折起来挡着路的
 * 那几层没有理由继续挡着。
 */
function openAncestorDetails(el: Element): void {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p instanceof HTMLDetailsElement && !p.open) p.open = true
  }
}

/**
 * 这个链接是**它所在那份文档里的相对链接**吗?是的话给出它指向的项目内路径。
 *
 * `a.href` 到这儿已经被 DOM 按**页面自己的 base URL** 解析过了(打包版是 `file://…/out/renderer/`,
 * dev 版是 `http://localhost:5173/`),两条都和这份 md 住在哪毫无关系 —— 所以判据只能是**原样**的
 * href 加上面板挂的 `data-md-base`(MarkdownView 的 baseDir)。没挂的面板一律 null,行为不变。
 *
 * `data-md-root` 只挂在**会话时间线**上(`.chat__log`,值是那个项目的绝对根目录)—— 有它就多放行
 * 一支「项目根开头的绝对路径」,因为会话正文不是一份文档,她在那儿写的 `/Users/…/x.ts` 是真文件。
 */
function docLinkFromEvent(hit: { a: Anchor; raw: string }): string | null {
  const host = hit.a.closest('[data-md-base]')
  if (!host) return null
  const base = host.getAttribute('data-md-base') ?? ''
  const root = host.getAttribute('data-md-root')
  return root == null ? resolveDocLink(base, hit.raw) : resolveChatLink(root, base, hit.raw)
}

/**
 * 这个链接指着什么。`address` 是拿去复制的那一串:文档内的相对链接给项目里的路径,锚点给原样的 `#…`,别的给
 * 绝对地址;`kind` 是 null = 这种地址点了不开(协议不在白名单里)。
 */
export function linkTarget(a: Element): { address: string; kind: LinkKind | 'file' | 'anchor' | null } {
  const raw = a.getAttribute('href') ?? ''
  if (raw.startsWith('#')) return { address: raw, kind: 'anchor' }
  const doc = docLinkFromEvent({ a: a as Anchor, raw })
  if (doc) return { address: doc, kind: 'file' }
  const url = absHref(a as Anchor, raw)
  return { address: url || raw, kind: classifyLink(url) }
}

/** Is this anchor inside a rich-text editor? There a plain click means "put the caret
 *  here", so we must not steal it — 待办详情 的 MDXEditor 有自己的链接弹层(它那个
 *  target=_blank 现在能用了,见 main/index.ts 的 window-open 路由)。右键仍然接管。 */
function inEditable(e: MouseEvent): boolean {
  const target = e.target as Element | null
  return Boolean(target && typeof target.closest === 'function' && target.closest('[contenteditable="true"]'))
}

/**
 * Mount once, near the app root. `onLocal` receives localhost URLs (App loads them into
 * the right preview pane and knows the tab state); everything else is handled here.
 */
function LinkLayer({ onLocal }: { onLocal: (url: string) => void }): React.JSX.Element | null {
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [apps, setApps] = useState<OpenWithApp[]>([])
  const [pref, setPref] = useState<LinkPref>(() => readPref())
  // Listeners are installed once; props/state they need are read through refs so the
  // handlers never close over a stale render.
  const onLocalRef = useRef(onLocal)
  onLocalRef.current = onLocal
  const menuElRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    function run(url: string, how: ReturnType<typeof plainClickAction>, at?: { x: number; y: number }, kind?: LinkKind | null): void {
      if (how === 'pane') onLocalRef.current(url)
      else if (how === 'menu') setMenu({ x: at?.x ?? 40, y: at?.y ?? 40, url, kind: kind ?? null })
      else openByPref(url)
    }
    function onClick(e: MouseEvent): void {
      if (e.defaultPrevented || e.button !== 0) return
      if (inEditable(e)) return
      // ⓿ 页内锚点 —— 排在最前面,它和「打开」那一整套策略毫无关系(见 anchorJump)。
      const a = anchorOf(e)
      const raw = a?.getAttribute('href') ?? ''
      // 编辑模式(2026-09-30):这块正文的宿主挂着 `data-md-edit-mode="1"`(见 ui-shared.tsx 的
      // MarkdownView)—— 链接的所有打开策略(页内锚点 / 文档内相对链接 / 外部链接)一律短路,
      // 只挡默认导航,**不** preventDefault 之外再做任何事:点击要冒泡到宿主上,让
      // useBlockEdit 的单击监听把这一下当块编辑打开(整段取舍见 md-block-edit.tsx 的 editMode)。
      if (a?.closest('[data-md-edit-mode="1"]')) {
        e.preventDefault()
        return
      }
      if (a && raw.startsWith('#')) {
        // `noteJump` 交给 anchorJump 自己在**真的要滚之前**那一刻调 —— 顺序和判据都锁在
        // 它里面,理由见那个函数的 @param before。
        if (anchorJump(a, raw, noteJump)) e.preventDefault()
        return
      }
      const hit = linkFromEvent(e)
      if (!hit) return
      // ① 文档内的相对链接 → 在编辑器里打开那个文件(.md 进预览、.html 进 iframe,
      //    editor 的 doOpen 自己按扩展名分)。**必须排在 classifyLink 前面**:走到那儿
      //    时看的已经是 DOM 拿页面 base 解析出来的假绝对 URL 了。
      const doc = docLinkFromEvent(hit)
      if (doc) {
        e.preventDefault()
        // 跳去另一份文档 —— 同上,记的是**来处**,所以在 openFileMention 之前。
        // 这是"看文档时一路点下去,然后想退回来"那条路唯一的采集点。
        noteJump()
        openFileMention(doc)
        return
      }
      const kind = classifyLink(hit.url)
      // preventDefault even for a refused scheme: a `javascript:` href must not run, and a
      // file:// one must not navigate the UI away.
      e.preventDefault()
      if (!kind) return
      run(hit.url, plainClickAction(kind, readPref()), { x: e.clientX, y: e.clientY }, kind)
    }
    function onContextMenu(e: MouseEvent): void {
      const hit = linkFromEvent(e)
      if (!hit) return
      // 文档内链接指的是**项目里的一个文件**,菜单里那几项(系统浏览器 / 内置窗口 / 用某个
      // 程序打开)对它一条都不成立 —— 尤其别把 dev 下那个假的 localhost URL 摆出来。
      if (docLinkFromEvent(hit)) return
      const kind = classifyLink(hit.url)
      if (!kind) return // nothing in the menu would be safe to offer
      e.preventDefault()
      setPref(readPref())
      setMenu({ x: e.clientX, y: e.clientY, url: hit.url, kind })
    }
    // Capture phase: runs before React's own root listener, so it also covers third-party
    // components (and it means the removed MD_COMPONENTS.a override can't double-fire).
    document.addEventListener('click', onClick, true)
    document.addEventListener('contextmenu', onContextMenu, true)
    return () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('contextmenu', onContextMenu, true)
    }
  }, [])

  // Probe the installed apps ONCE, a moment after launch — not on first menu open. The
  // probe is a handful of mdfind spawns and takes a second or two; doing it lazily made
  // the first right-click render a short menu that then grew under the cursor. Empty on
  // non-macOS → the「用 X 打开」/「用其他程序打开」rows simply don't render.
  useEffect(() => {
    let alive = true
    const t = setTimeout(() => {
      void window.api.browser.apps().then((list) => {
        if (alive) setApps(list.slice(0, 8))
      })
    }, 2000)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [])

  // Dismissal: outside click, Escape, scroll, resize.
  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    function onDown(e: MouseEvent): void {
      if (!menuElRef.current?.contains(e.target as Node)) close()
    }
    // Escape 走统一的取消链(见下面那句 useCancelable)—— 不在这儿各拦各的。
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('resize', close)
    document.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('resize', close)
      document.removeEventListener('scroll', close, true)
    }
  }, [menu])

  // 进取消链。**这个组件常驻挂载**(它是全应用的链接接管),所以要按 `menu` 判开没开 ——
  // 恒返回 true 的话,菜单没开时它也会把 Esc 吃掉,底下的浮层就撤不动了。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!menu) return false
    setMenu(null)
    return true
  })

  if (!menu) return null
  const { url, kind } = menu
  const isMail = kind === 'mail'
  // Keep the menu inside the viewport (rows are ~26px; the estimate only has to be close).
  const width = 260
  const height = 92 + (isMail ? 0 : (apps.length + 2) * 27)
  const left = Math.max(6, Math.min(menu.x, window.innerWidth - width - 6))
  const top = Math.max(6, Math.min(menu.y, window.innerHeight - height - 6))

  function pick(how: LinkPref | 'pane' | 'choose'): void {
    setMenu(null)
    if (how === 'pane') onLocalRef.current(url)
    else if (how === 'choose') void window.api.browser.openWith(url, 'choose')
    else if (how === 'inapp') window.api.browser.open(url)
    else if (how === 'system') window.api.browser.openExternal(url)
    else void window.api.browser.openWith(url, prefAppId(how))
  }
  function setDefault(next: LinkPref): void {
    writePref(next)
    setPref(next)
    setMenu(null)
  }

  /** One openable destination: the action, plus a hover pin that makes it the default. */
  function Row({ label, how }: { label: string; how: LinkPref }): React.JSX.Element {
    return (
      <div className={`linkmenu__row${pref === how ? ' is-default' : ''}`}>
        <button type="button" className="gitmenu__item" onClick={() => pick(how)}>
          {label}
        </button>
        <button
          type="button"
          className="linkmenu__pin"
          title={pref === how ? '当前默认打开方式' : '设为默认打开方式'}
          aria-label={pref === how ? '当前默认打开方式' : '设为默认打开方式'}
          onClick={() => setDefault(how)}
        >
          {pref === how ? '●' : '○'}
        </button>
      </div>
    )
  }

  return (
    <div className="gitmenu linkmenu" ref={menuElRef} style={{ left, top }}>
      <div className="gitmenu__head" title={url}>
        {url}
      </div>
      {isMail ? (
        <button type="button" className="gitmenu__item" onClick={() => pick('system')}>
          用邮件程序打开
        </button>
      ) : (
        <>
          {kind === 'local' && (
            <button type="button" className="gitmenu__item" onClick={() => pick('pane')}>
              在右侧预览里打开
            </button>
          )}
          <Row label="用系统默认浏览器打开" how="system" />
          <Row label="在 Selena 里打开" how="inapp" />
          {apps.map((a) => (
            <Row key={a.id} label={`用 ${a.name} 打开`} how={`app:${a.id}`} />
          ))}
          {apps.length > 0 && (
            <button type="button" className="gitmenu__item" onClick={() => pick('choose')}>
              用其他程序打开…
            </button>
          )}
        </>
      )}
      <button
        type="button"
        className="gitmenu__item"
        onClick={() => {
          window.api.clipboard.writeText(url)
          setMenu(null)
        }}
      >
        复制链接
      </button>
    </div>
  )
}

export { LinkLayer, openByPref, configureLinkJump }
