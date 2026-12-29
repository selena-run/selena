// md 预览右缘那条**悬浮目录** —— 默认收起成一列刻度,光标移上去才展开成目录。
//
// 2026-08-31 用户:「我想给 md 的预览增加一个悬浮(光标放上再展示,默认收起)的目录索引,
// 方便快速定位」。它接的是同一天刚修好的那条链路(标题的 id + 委托里的 anchorJump):
// **目录项就是一个普通的 `<a href="#slug">`**,点下去走的是正文里锚点的同一条路 ——
// 没有第二套滚动逻辑,于是"正文里点得动、目录里点不动"这种分叉从一开始就不存在。
//
// ── 为什么从**渲染好的 DOM** 里扫标题,而不是再解析一遍 markdown ──────────────
// 目录要跳,靠的是标题上那个 id。id 是 `shared/markdown.ts` 的 slug 规则算出来的,
// 而那套规则里有重名让位(`做法` / `做法-1`)、有"整条都进不了 slug 就不挂 id"。
// 自己再扫一遍源文本 = 把那套规则抄第二份,而两份一旦分叉,表现是**目录里那一条点了不动**
// (点得动的是另一个同名标题)。从 DOM 里读则**天然一致**:那儿的 id 就是正文里的 id。
// 代价是必须等 innerHTML 落地之后再扫 —— 所以是 effect 里做,不是 render 里算。
//
// ── 收起态为什么是"刻度"而不是一颗按钮 ────────────────────────────────────────
// 收起时那一列短横已经在回答两个问题:这份文档有多长、我此刻在哪一段(当前那道用
// `--accent` 画、并且更长)。一颗 ≡ 按钮要 hover 之后才开始回答第一个字。
//
// ⚠️ 刻度**不占固定高度**:每道横线是 `flex: 1 1 0` 且封顶 6px —— 设计文档 那种
//    70 个标题的文档,固定 `gap` 会让这一列直接溢出面板。项少时按 6px 排,项多时自动变薄。

import { useCallback, useEffect, useRef, useState } from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'

/** 目录里的一条:正文里那个标题的 id、显示文本、层级(h1→1)。 */
export interface TocItem {
  id: string
  text: string
  depth: number
}

/** 缩进和刻度长度只分到第几层为止 —— 再深下去视觉上已经分不出,只是把目录挤窄。 */
const MAX_DEPTH = 4

/**
 * 从**已经渲染好的**那块正文里扫出目录。
 *
 * ⚠️ **没有 id 的标题跳过,不列。** 那是 slug 规则判定"整条都进不了 slug"的标题
 * (纯 emoji、纯标点),它没有落点、点了只能弹一句"没有这个锚点" ——
 * 列一条点不动的目录项是在骗手指(同 mobile/src/md.ts 里 `fixLinks` 摘掉死链的理由)。
 * 这类标题在真实文档里几乎不存在,而"目录里每一条都点得动"是这块面板的全部价值。
 */
export function collectHeadings(host: Element): TocItem[] {
  const out: TocItem[] = []
  for (const h of Array.from(host.querySelectorAll('h1, h2, h3, h4, h5, h6'))) {
    if (!h.id) continue
    out.push({ id: h.id, text: h.textContent?.trim() ?? '', depth: Number(h.tagName.slice(1)) })
  }
  return out
}

/**
 * 每个标题的顶边**相对滚动容器上沿**的偏移(可以是负的 —— 已经滚过去了)。
 *
 * 取不到那个标题(正文刚换、id 变了)给 `+∞` —— {@link activeHeading} 的判据是
 * "顶边越过上沿",给 +∞ 就等于"还在下面很远",既不会被误判成当前节,也不会让整表偏移。
 *
 * 提出来是因为**跳转栈也要问同一个问题**(见 jump-sites.ts 的 currentSite:"我此刻停在
 * 文档的哪一节"就是这块面板高亮的那一条)。写第二份的表现是:目录高亮在 §7,而 ⌥, 记下
 * 的是 §6 —— 两套量法差一个容差就能对不上,而这种错没有任何报错。
 */
export function headingTops(host: Element, items: readonly TocItem[]): number[] {
  // 「上沿」是**看得见的**上沿:全屏读 md 时工具条浮在正文上面(styles.css `[data-doc-glass]`),
  // 容器顶上那一截被它盖着,同一个高度写在 `scroll-padding-top` 上 —— 锚点跳转(scrollIntoView)
  // 停在那条线上,这里也得按那条线量,否则刚跳到的那一节高亮的是上一节。平时它是 0。
  const top = host.getBoundingClientRect().top + (parseFloat(getComputedStyle(host).scrollPaddingTop) || 0)
  return items.map((it) => {
    const el = host.querySelector(`[id="${cssAttr(it.id)}"]`)
    return el ? el.getBoundingClientRect().top - top : Number.POSITIVE_INFINITY
  })
}

/**
 * 这块正文**此刻停在哪一节** —— 那个标题的 id(= 悬浮目录高亮的那一条)。没有标题给 null。
 *
 * 跳转栈的采集点用它(`JumpSite.anchor`)。走的是 collectHeadings + headingTops +
 * activeHeading 这一串**现成的**,所以和右缘那条目录永远说的是同一节。
 */
export function activeHeadingId(host: Element): string | null {
  const items = collectHeadings(host)
  if (!items.length) return null
  const i = activeHeading(headingTops(host, items))
  return items[i]?.id ?? null
}

/**
 * 该高亮第几条:**最后一个顶边已经越过容器上沿的**标题。空表返回 -1。
 *
 * @param tops 每个标题的顶边相对滚动容器上沿的偏移(可以是负的 —— 已经滚过去了)
 * @param edge 容差。0 会让"标题正好贴着上沿"那一帧反复横跳(滚动是亚像素的),
 *             给几个像素的余量之后,高亮是在标题真的滚出去之后才让位。
 *
 * 为什么是"最后一个越过的"而不是"离上沿最近的":读者停在一段正文中间时,那一段的
 * 标题早就滚到上面去了 —— 离上沿最近的往往是**下一节**的标题,高亮那个是错的。
 */
export function activeHeading(tops: number[], edge = 8): number {
  if (!tops.length) return -1
  let idx = 0 // 还没滚到第一个标题(在它上面的前言里)时,高亮第一条
  for (let i = 0; i < tops.length; i++) if ((tops[i] ?? 0) <= edge) idx = i
  return idx
}

/**
 * 悬浮目录本体。挂在**滚动容器的外面**(见 MarkdownView 里那层 `mdview-wrap`)——
 * 放进容器里面它会跟着正文一起滚走,而 `position: sticky` 在这儿救不回来:
 * 那块正文是 `dangerouslySetInnerHTML` 直出的,任何塞进去的 DOM 都会被下一次渲染抹掉。
 *
 * @param hostRef **滚动容器**(`.editor__mdview`)。目录从它里面扫标题、量偏移、也监听
 *   它的滚动 —— 三件事都要求它是**真正在滚的那一层**。传成里面那层正文(2026-09-04
 *   捏合缩放加的 `.mdview-zoom`)会让这块面板安静地失效:scroll 不冒泡所以监听器不触发,
 *   而标题相对它的偏移是常量、于是高亮恒定停在第一条。整段在 ui-shared.tsx 的 scrollRef 上。
 *   标题在它的后代里,所以扫得到 —— 不需要再单独拿正文那一层。
 * @param html    正文的 HTML。**只当"重扫一遍"的信号用** —— 它一变就说明正文换了。
 */
export function MdToc({
  hostRef,
  html
}: {
  hostRef: React.RefObject<HTMLElement | null>
  html: string
}): React.JSX.Element | null {
  const [items, setItems] = useState<TocItem[]>([])
  const [active, setActive] = useState(-1)
  const listRef = useRef<HTMLDivElement>(null)

  // 正文换了就重扫。依赖是 html 而不是 items —— 见文件头「从渲染好的 DOM 里扫」那段:
  // 这一步必须排在 innerHTML 落地之后,而 effect 正好是那个时机。
  useEffect(() => {
    const host = hostRef.current
    setItems(host ? collectHeadings(host) : [])
  }, [hostRef, html])

  /** 量一遍「现在停在哪一节」。**读 DOM 不写 DOM**,滚动时按帧节流着调。 */
  const measure = useCallback(() => {
    const host = hostRef.current
    if (!host) return
    // ⚠️ 走 headingTops 而**不是**上面那个 activeHeadingId:这儿要的是**已经扫好的**
    //    `items` 对应的下标(渲染刻度和目录项都按它),而 activeHeadingId 会自己重扫一遍
    //    标题 —— 那既是白做一次 querySelectorAll,更要紧的是它扫出来的表和 `items` 可能
    //    差一条(正文刚换、effect 还没跑),于是下标就落到另一条上去了。
    setActive(activeHeading(headingTops(host, items)))
  }, [hostRef, items])

  useEffect(() => {
    const host = hostRef.current
    if (!host || !items.length) return
    measure() // 先量一次:文档刚打开时高亮就该是对的,不必等第一次滚动
    // 按帧节流。滚动事件在触控板上一秒能来上百次,而这里每次都要量 N 个标题的位置 ——
    // 不节流的话长文档滚起来会掉帧(rAF 里做正好和浏览器的合成节奏对齐)。
    let raf = 0
    const onScroll = (): void => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        measure()
      })
    }
    host.addEventListener('scroll', onScroll, { passive: true })
    // 面板拖宽/拖窄会让正文重排 ⇒ 每个标题的位置全变了。不听这个的话,拖完分栏之后
    // 高亮会一直停在拖之前那一节上,直到你再滚一下。
    const ro = new ResizeObserver(onScroll)
    ro.observe(host)
    return () => {
      host.removeEventListener('scroll', onScroll)
      ro.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [hostRef, items, measure])

  /**
   * 展开的那一下:把当前那条滚进目录的视野,并让目录项进入 Tab 序列。
   *
   * ⚠️ **展开本身是纯 CSS**(`:hover` / `:focus-within`),这个 state 不管显隐 —— 用 JS 管开合
   * 会在指针刚进来那一帧闪一下。它只管两件 CSS 管不了的事:
   *
   *  · 上面那次 scrollIntoView;
   *  · `tabIndex`。收起态那几十条目录项**不能都待在 Tab 序列里**(在编辑器里按 Tab 会先
   *    穿过一整份目录),而 `visibility: hidden` 又不能用 —— 不可见的元素聚焦不了,
   *    `:focus-within` 就永远不会成立,键盘一辈子打不开这块面板(死锁)。于是:收起时
   *    只有外壳那一个 Tab 位,聚焦到它 ⇒ 展开 ⇒ 目录项才进序列。
   */
  const [open, setOpen] = useState(false)
  const enter = useCallback(() => {
    setOpen(true)
    listRef.current?.querySelector('.mdtoc__item.is-active')?.scrollIntoView({ block: 'nearest' })
  }, [])
  /**
   * 键盘 Tab 到外壳那一下才把当前项滚进视野;点目录项本身也会让 focus 冒泡到这儿
   * (`onFocus` 在 React 里等价 `focusin`,会冒泡),用 `e.target === e.currentTarget`
   * 把那种情况挡掉。
   *
   * 2026-09-21 用户报:把目录**滚**出当前项、再点另一条,预览没跳、目录却弹回红框那条。
   * 根因是这儿原先直接把 `enter` 挂在 `onFocus` 上 —— 点击目录项时,浏览器先把焦点
   * 移到那个 `<a>` 上(mousedown 那一刻),这一下 focus 冒泡上来又跑了一次
   * `scrollIntoView('.is-active')`,把列表**滚回**当前高亮那条。此时鼠标坐标没变,
   * 但列表内容已经被这次意外滚动挪走了,`mouseup` 落下时命中的就不再是用户点的那一条 ——
   * 于是"点击"要么落空、要么点到了别处,而目录看起来就是"弹回了原来那条"。
   */
  const navFocus = useCallback((e: React.FocusEvent<HTMLElement>) => {
    setOpen(true)
    if (e.target === e.currentTarget) {
      listRef.current?.querySelector('.mdtoc__item.is-active')?.scrollIntoView({ block: 'nearest' })
    }
  }, [])
  /** 焦点**真的离开**整块面板才算收起 —— 从外壳移到某个目录项时 focusout 也会来一发。 */
  const blurOut = useCallback((e: React.FocusEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false)
  }, [])

  /**
   * 鼠标点完一条之后**把焦点撤走**。
   *
   * 2026-09-03 用户:点完目录项面板不收 —— 点击会让那个 `<a>` 拿到焦点,于是 `:focus-within`
   * 一直成立,鼠标移开也照样开着,盖住的正是你刚跳过去那一段(菜单改成竖直居中之后更碍事)。
   * 撤掉焦点之后就只剩 `:hover` 撑着,指针一离开面板自己就收了。
   *
   * ⚠️ **只对鼠标点的那一下收**(`detail > 0`)。键盘敲 Enter 激活链接时 `detail` 是 0,
   *    那时 blur 等于把焦点扔回 body:目录里那一路 Tab 走到哪儿全丢了,下一次 Tab 从整个
   *    文档的开头重来 —— 键盘用户跳一条就得重走一遍目录。这条判据是 Chromium/WebKit/Gecko
   *    都遵守的老约定(`UIEvent.detail` = 连击次数,程序化/键盘激活是 0),不是嗅探。
   *
   * ⚠️ 这里**只动焦点,不动显隐**。鼠标还停在面板上时它应该照旧开着(hover 的语义),
   *    强行收会和 `:hover` 打架:CSS 把它藏起来 ⇒ 指针底下的命中目标变了 ⇒ 又一轮
   *    mouseenter/leave ⇒ 闪。同一条纪律见上面 useCancelable 里那段。
   */
  const clickItem = useCallback((e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.detail > 0) e.currentTarget.blur()
  }, [])

  // Esc 收起 —— 进统一的取消链(cancel-stack),不自己拦键。焦点在这块面板里的时候才算
  // "我处理了":否则它会把别处的 Esc 吃掉(同 link-open 里 LinkLayer 按 `menu` 判开没开的理由)。
  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    if (!open) return false
    // 焦点撤走 = `:focus-within` 不再成立 = CSS 自己收起来。别在这儿改显隐,
    // 那会和 hover 打架(鼠标还停在上面时应该照旧是展开的)。
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    setOpen(false)
    return true
  })

  // **少于两个标题就不出现。** 没有标题的文档(一段纯正文、一张图)不该在右缘多出一条竖线;
  // 只有一个标题的也不该 —— 那条目录唯一能带你去的地方就是你已经在的地方。
  if (items.length < 2) return null

  return (
    <nav
      className="mdtoc"
      aria-label="文档目录"
      // 收起态**唯一**的 Tab 位(见 enter 那段):按到它就展开,再按 Tab 才进目录项。
      tabIndex={0}
      onMouseEnter={enter}
      onMouseLeave={() => setOpen(false)}
      onFocus={navFocus}
      onBlur={blurOut}
    >
      {/* 收起态:一列刻度。`aria-hidden` —— 它是同一份目录的另一种画法,
          读屏器念一遍下面那个真列表就够了。 */}
      <div className="mdtoc__rail" aria-hidden="true">
        {items.map((it, i) => (
          <span
            key={`${it.id}-${i}`}
            className={`mdtoc__tick${i === active ? ' is-active' : ''}`}
            data-depth={Math.min(it.depth, MAX_DEPTH)}
          />
        ))}
      </div>
      <div className="mdtoc__list" ref={listRef}>
        {items.map((it, i) => (
          // href 就是那个锚点 —— 点击由 link-open.tsx 的委托接管(anchorJump)。
          // ⚠️ 这儿**不要**自己写 onClick 去 scrollIntoView:那会变成第二套跳转逻辑,
          //    而委托那套还管着「锚点不存在时说一句」和「只在自己那块正文里找」。
          <a
            key={`${it.id}-${i}`}
            className={`mdtoc__item${i === active ? ' is-active' : ''}`}
            data-depth={Math.min(it.depth, MAX_DEPTH)}
            href={`#${encodeURIComponent(it.id)}`}
            title={it.text}
            tabIndex={open ? 0 : -1}
            // 只收焦点,跳转仍旧由 link-open.tsx 的委托接管(见上一段注释)。
            onClick={clickItem}
          >
            {it.text}
          </a>
        ))}
      </div>
    </nav>
  )
}

/**
 * 把 id 转义成能放进 `[id="…"]` 的样子。
 *
 * ⚠️ 不用 `CSS.escape` —— 那是给**标识符**用的(`11-实施` 会被转成 `\31 1-实施`),
 * 放进属性选择器的字符串里反而是错的。属性值里要挡的只有 `"` 和 `\`。
 * (同 link-open.tsx 的 anchorJump 里那段注释;那边是遍历比对,这边要按 id 精确取,
 *  于是只能转义 —— slug 规则出来的 id 里本来就没有这两个字符,这一手是防以后。)
 */
function cssAttr(id: string): string {
  return id.replace(/["\\]/g, '\\$&')
}
