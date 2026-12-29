// 文件悬停预览(peek)—— 「本对话文件」浮层里光标停在一行上,浮层旁边(哪边地方大放哪边,见 placePeek)贴出一张卡,
// 不点开就能瞄一眼这是什么:图片画缩略图,文本给开头几十行,其余说清为什么不预览。
//
// 只读、只看一眼:卡 `pointer-events: none`,不接焦点、不进取消链 —— 它跟着光标走,
// 光标离开清单就没了;要细看就点那一行(在右侧代码面板里打开)。
//
// 数据走编辑器同一对通道(`fs.read` / `fs.readImage`),所以本机 / 远程引擎、项目外的绝对路径
// 这几种情况和点开那一下的结果一致 —— 预览里读得到、点开却读不到(或反过来)是最坏的那种不一致。
//
// 纯逻辑(`peekFromRead` / `placePeek` / `loadPeek`)在 file-peek-model.ts,file-peek.test.ts 守着。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { fmtBytes, READ_CAP } from '../../shared/fs'
import { usePreviewTheme } from './editor/preview-theme'
import {
  HTML_PEEK_VIEW,
  loadPeek,
  PEEK_DELAY,
  PEEK_SWITCH_DELAY,
  placePeek,
  type PeekData,
  type PeekPlacement
} from './file-peek-model'
import { baseName, dirName, PopoverPortal } from './ui-shared'

interface PeekTarget {
  path: string
  /** 卡头显示用的路径(项目相对 / 项目外保持绝对)。 */
  label: string
  row: HTMLElement
}

/**
 * 悬停预览的状态机。挂在**浮层里面**那个组件上 —— 浮层一关整个卸载,计时器和缓存一起没了,
 * 下次打开读到的是盘上的新内容(她可能刚又改了一遍)。
 *
 * 用法:每一行 `{...peek.bind(path, label)}`,清单外壳 `onPointerLeave={peek.hide}`,
 * 拖拽开始时 `peek.hide()`,再把 `peek.card` 画出来。
 */
export function useFilePeek(projectId: string): {
  bind: (path: string, label: string) => { onPointerEnter: (e: PointerEvent<HTMLElement>) => void }
  hide: () => void
  card: ReactNode
} {
  const [target, setTarget] = useState<PeekTarget | null>(null)
  const shownRef = useRef(false)
  shownRef.current = target !== null
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cache = useRef(new Map<string, Promise<PeekData>>())
  /** 光标停着的那一行(卡已出 / 还在等延迟都算)。scroll 拿它判"滚的是不是它所在的那块"。 */
  const rowRef = useRef<HTMLElement | null>(null)

  const clearTimer = (): void => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }
  const hide = useCallback((): void => {
    clearTimer()
    rowRef.current = null
    setTarget(null)
  }, [])

  // 浮层自己滚了 / 窗口变了 ⇒ 那一行挪走了,卡还钉在原处就是指错了行。直接收掉,光标再动一下就回来。
  // ⚠️ 只认**包着那一行**的滚动(2026-12-09 用户报:会话跑着时,预览卡一出就没)。捕获阶段的
  //    window scroll 收得到整份文档里任何一块的滚动 —— 新回答一到 `.chat__body` 吸底滚一下,
  //    卡就被收了,而浮层是 portal 到 body 的,会话区滚不滚跟那一行在哪毫无关系。
  //    浮层内容变了(新文件插进来、浮层长高挪位)不归这里管,见 FilePeekCard 的 follow。
  useEffect(() => {
    const onScroll = (e: Event): void => {
      const row = rowRef.current
      const t = e.target
      if (row && (t === document || (t instanceof Node && t.contains(row)))) hide()
    }
    const onResize = (): void => hide()
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      clearTimer()
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [hide])

  const bind = (path: string, label: string) => ({
    onPointerEnter: (e: PointerEvent<HTMLElement>): void => {
      const row = e.currentTarget
      rowRef.current = row
      clearTimer()
      timer.current = setTimeout(
        () => {
          timer.current = null
          setTarget({ path, label, row })
        },
        shownRef.current ? PEEK_SWITCH_DELAY : PEEK_DELAY
      )
    }
  })

  const load = useCallback(
    (path: string): Promise<PeekData> => {
      let p = cache.current.get(path)
      if (!p) {
        p = loadPeek(path, projectId)
        cache.current.set(path, p)
      }
      return p
    },
    [projectId]
  )

  return {
    bind,
    hide,
    card: target ? <FilePeekCard key={target.path} target={target} load={load} projectId={projectId} onGone={hide} /> : null
  }
}

function FilePeekCard({
  target,
  load,
  projectId,
  onGone
}: {
  target: PeekTarget
  load: (path: string) => Promise<PeekData>
  projectId: string
  /** 那一行的节点不在了(换档重建 / 清单收起)⇒ 卡没地方贴,收掉。 */
  onGone: () => void
}) {
  const [data, setData] = useState<PeekData | null>(null)
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const [place, setPlace] = useState<PeekPlacement | null>(null)
  /** 文本卡被 maxH 截住时实际画几行。null = data.lines 全画。 */
  const [shown, setShown] = useState<number | null>(null)

  useEffect(() => {
    let alive = true
    void load(target.path).then((d) => {
      if (alive) setData(d)
    })
    return () => {
      alive = false
    }
  }, [target.path, load])

  // ── 落位:同 AnchoredPopover 的两阶段,先在屏外**不加约束**地量出自然尺寸,再挑位置 ──
  // 内容到货 / 图片解码完,自然尺寸就变了 ⇒ 撤掉旧位置回屏外重量一次。不撤的话量到的是
  // 被上一次 width/maxHeight 夹过的尺寸,缩过一次就永远放不回去。
  const sig = `${data?.kind ?? '-'}:${dims ? `${dims.w}x${dims.h}` : ''}`
  const placedSig = useRef('')
  /** 落位那一刻那一行的位置 —— 下面 follow 拿它判"那一行挪没挪"。 */
  const placedRow = useRef<{ top: number; left: number } | null>(null)
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    if (place) {
      if (placedSig.current === sig) return
      setPlace(null)
      setShown(null)
      return
    }
    const pop = target.row.closest('[data-anchored]') ?? target.row
    const r = box.getBoundingClientRect()
    const rowR = target.row.getBoundingClientRect()
    placedSig.current = sig
    placedRow.current = { top: rowR.top, left: rowR.left }
    setPlace(placePeek(rowR, pop.getBoundingClientRect(), { w: r.width, h: r.height }, { w: window.innerWidth, h: window.innerHeight }))
  }, [target, sig, place])

  // ── 跟着那一行走 ──
  // 会话跑着时清单会变:新文件插到那一行上面、浮层长高往上挪(AnchoredPopover 按新尺寸重新落位)。
  // 原来这种时候卡被那条全局 scroll 顺手收掉了;现在 scroll 只认包着那一行的滚动,这条得自己接:
  // 那一行挪了 ⇒ 撤掉旧位置回屏外重量一次(同上面 sig 变了那条路);节点不在了 ⇒ 收卡。
  // 两个触发点:清单重渲染(本组件跟着重渲染,无依赖的 layout effect 跑一次)和浮层尺寸变了
  // (AnchoredPopover 的 setPos 在它自己的 ResizeObserver 里,本组件不重渲染 —— 下一帧再量)。
  const follow = (): void => {
    if (!target.row.isConnected) {
      onGone()
      return
    }
    const was = placedRow.current
    if (!place || !was) return
    const now = target.row.getBoundingClientRect()
    if (Math.abs(now.top - was.top) < 0.5 && Math.abs(now.left - was.left) < 0.5) return
    placedRow.current = null
    setPlace(null)
    setShown(null)
  }
  const followRef = useRef(follow)
  followRef.current = follow
  useLayoutEffect(() => followRef.current())
  useEffect(() => {
    const pop = target.row.closest('[data-anchored]')
    if (!pop || typeof ResizeObserver === 'undefined') return
    let raf = 0
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => followRef.current())
    })
    ro.observe(pop)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [target.row])

  // ── 文本卡被 maxH 截住 ⇒ 少画几行,让卡底「前 N 行」说的是真话 ──
  // 只靠 overflow:hidden 的话,第 30 行被切了半截,卡底还写着「前 36 行」。量出放得下几整行,
  // 照那个数重画;卡底那行字一冒出来又会吃掉一行的高度,所以 shown 也在依赖里,再量一轮直到不溢出。
  useLayoutEffect(() => {
    if (!place || data?.kind !== 'text') return
    const pre = boxRef.current?.querySelector<HTMLElement>('.filepeek__text')
    if (!pre || pre.scrollHeight <= pre.clientHeight + 1) return
    const cs = getComputedStyle(pre)
    const lh = parseFloat(cs.lineHeight)
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
    if (!(lh > 0)) return
    const fit = Math.max(1, Math.floor((pre.clientHeight - pad) / lh))
    const cur = shown ?? data.lines.length
    if (fit < cur) setShown(fit)
  }, [place, shown, data])

  const dir = dirName(target.label)
  return (
    <PopoverPortal>
      <div
        ref={boxRef}
        className={`filepeek${data?.kind === 'image' ? ' is-image' : ''}`}
        data-peek-path={target.path}
        data-peek-side={place?.side}
        aria-hidden="true"
        style={
          place
            ? { left: place.left, top: place.top, width: place.w, maxHeight: place.maxH }
            : { left: -9999, top: -9999 }
        }
      >
        <div className="filepeek__head">
          <span className="filepeek__name">{baseName(target.label)}</span>
          {dir && (
            <span className="filepeek__dir">
              <span dir="ltr">{dir}</span>
            </span>
          )}
          <span className="filepeek__meta">{data ? peekMeta(data, dims) : ''}</span>
        </div>
        {!data ? (
          <p className="filepeek__note">读取中…</p>
        ) : data.kind === 'text' ? (
          data.total === 0 ? (
            <p className="filepeek__note">空文件</p>
          ) : (
            <>
              <pre className="filepeek__text">{data.lines.slice(0, shown ?? undefined).join('\n')}</pre>
              {data.total > (shown ?? data.lines.length) && (
                <p className="filepeek__more">
                  前 {shown ?? data.lines.length} 行 · 共 {data.total} 行
                </p>
              )}
            </>
          )
        ) : data.kind === 'image' ? (
          <img
            className="filepeek__img"
            src={data.src}
            alt=""
            onLoad={(e) => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          />
        ) : data.kind === 'html' ? (
          <HtmlThumb src={data.src} projectId={projectId} themeKey={target.label} />
        ) : (
          <p className="filepeek__note">{peekNote(data)}</p>
        )}
      </div>
    </PopoverPortal>
  )
}

/**
 * html 的缩略画面:一枚 `sandbox="allow-scripts"` 的 iframe,按 {@link HTML_PEEK_VIEW} 那么大的
 * 视口排版,再整体 `scale` 缩进卡里 —— 看到的是"这一页在一块普通屏幕上长什么样",而不是把
 * 页面塞进 436px 宽、按手机断点重排后的样子。
 *
 * 和右侧预览**同一张票、同一身 sandbox**(editor/index.tsx 那枚):内联脚本跑得起来(稿子大多靠
 * 它出画面),相对路径的 css/图顺着 selena-preview: 解析,远程项目也走隧道流式取 —— 预览和点开
 * 不一致是最坏的那种。不挂 html-doc-bridge:桥注进来的脚本照样在跑,但父窗口那两个 message
 * 监听都按 `e.source` 认自己那枚 iframe,这枚发的话没人接。
 *
 * 开销(2026-12-08 e2e/session-files-probe.mjs S6 量的):不透明源 ⇒ OOPIF,出卡时多起**一个**
 * 渲染进程(xvfb 下 RSS ~90MB),卡一收(换行 = key 换 = 旧文档整个拆掉)进程就回收,不累积。
 * 卡本身 pointer-events:none,iframe 跟着不进命中测试,也不接焦点(tabIndex -1)。
 * 首帧之前 iframe 透明(opacity 0,不用 visibility —— 不想让 Chromium 把它当不可见去节流加载),
 * 底下垫一句「渲染中…」,不然那段空白会读成"这页是白的"。
 */
function HtmlThumb({ src, projectId, themeKey }: { src: string; projectId: string; themeKey: string }) {
  const theme = usePreviewTheme(projectId, themeKey, 'html')
  const boxRef = useRef<HTMLDivElement | null>(null)
  const [scale, setScale] = useState(0)
  const [loaded, setLoaded] = useState(false)
  // 缩放比跟着**框的实际宽度**走:卡落位时可能被 placePeek 夹窄,屏外量尺寸那一帧又是自然宽度。
  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const fit = (): void => setScale(el.clientWidth / HTML_PEEK_VIEW.w)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return (
    <div ref={boxRef} className="filepeek__html" data-preview-theme={theme.effective}>
      {!loaded && <span className="filepeek__htmlwait">渲染中…</span>}
      <iframe
        className="editor__htmlview filepeek__htmlframe"
        src={src}
        sandbox="allow-scripts"
        tabIndex={-1}
        title=""
        onLoad={() => setLoaded(true)}
        style={{
          width: HTML_PEEK_VIEW.w,
          height: HTML_PEEK_VIEW.h,
          transform: `scale(${scale})`,
          opacity: loaded ? 1 : 0
        }}
      />
    </div>
  )
}

/** 卡头右端那一小串:多大、(图片)多少像素。 */
function peekMeta(d: PeekData, dims: { w: number; h: number } | null): string {
  switch (d.kind) {
    case 'text':
    case 'html':
    case 'binary':
    case 'big':
      return fmtBytes(d.bytes)
    case 'image':
      return dims ? `${dims.w}×${dims.h} · ${fmtBytes(d.bytes)}` : fmtBytes(d.bytes)
    default:
      return ''
  }
}

function peekNote(d: PeekData): string {
  switch (d.kind) {
    case 'binary':
      return '二进制文件,不预览 —— 点开看'
    case 'big':
      return `超过 ${fmtBytes(READ_CAP)} 的读取上限,不预览`
    case 'media':
      return `${d.label},卡里放不下 —— 点开在右侧看`
    case 'missing':
      return '读不到 —— 可能已经删了、改了名,或者远程节点没连上'
    default:
      return ''
  }
}
