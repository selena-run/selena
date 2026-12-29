// ```plotly 图的全屏查看层(P1,2026-12-17)—— 能拖转、滚轮缩放、悬停看数值的**活图**。
//
// 入口和外壳都借 mermaid 的「看大图」(mermaid-viewer.tsx):同一颗悬停按钮、同一个 `.mzv` 全屏层、
// 同一条 App 接线(Esc 走 CANCEL_LEVEL.OVERLAY、useLeaving 退场)。`DiagramView.plotly` 有值时
// MermaidViewer 把整块交给这里。
//
// ── 为什么页面上是快照、只有这里是活图 ──
// 每页 16 个 WebGL context(plotly-render.ts 文件头)。查看层同时只有一个,活图最多一张。
//
// ── 关掉时视角写回快照──
// 关的那一刻读每个 scene 的机位:和作者 / 默认机位一样 → 清掉覆盖;不一样 → 存进 plotly-camera.ts。
// 存了就发事件,聊天和 md 预览里这段源码的快照按新角度重画。只存角度(eye / center / up / projection),
// 不存缩放画布尺寸这类查看层自己的东西。读机位放在**开始退场**那一拍,不等卸载:快照重画早 0.18s 开始。

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useFocusReturn } from './focus-return'
import { IconXGlyph } from './glyphs'
import { camerasToStore, plotlyCamerasOf, setPlotlyCameras } from './plotly-camera'
import type { LiveHandle } from './plotly-render'
import type { PlotlyTheme } from './plotly-spec'

export function PlotlyViewer({
  src,
  camKey = src,
  expanded = false,
  theme,
  paper,
  leaving,
  onClose
}: {
  src: string
  /** 视角存取用的键:作者写的那段源码。`src` 是读完 csv / json 展开过的时,两者不同。 */
  camKey?: string
  /** `src` 是展开过文件的:不按手写源码的长度封顶。 */
  expanded?: boolean
  theme: PlotlyTheme
  paper?: string
  leaving?: boolean
  onClose: () => void
}): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const plotRef = useRef<HTMLDivElement | null>(null)
  const live = useRef<LiveHandle | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | { err: string }>('loading')
  const leavingRef = useRef(leaving)
  leavingRef.current = leaving

  useFocusReturn(rootRef, !leaving)
  useEffect(() => {
    rootRef.current?.focus()
  }, [])

  /** 读机位、写回、拆图。退场开始时和卸载时都会来;拿走 live.current 就是「只做一次」。
   *  (不用单独的「做过了」标记:StrictMode 下 effect 会挂-拆-再挂,标记会把第二趟挂上的图也拦掉。) */
  const commit = (): void => {
    const h = live.current
    live.current = null
    if (!h) return
    try {
      setPlotlyCameras(camKey, camerasToStore(h.cameras(), h.base))
    } finally {
      h.dispose()
    }
  }

  useLayoutEffect(() => {
    const stage = stageRef.current
    const box = plotRef.current
    if (!stage || !box) return
    // 每一趟自己一个节点:StrictMode 的头一趟拆掉时它那次加载可能还没回来,回来后的 purge 不能打到第二趟的图上
    const el = document.createElement('div')
    el.className = 'mzv__plot'
    box.appendChild(el)
    let alive = true
    let ro: ResizeObserver | null = null
    let settled = false
    setState('loading')
    let raf = 0
    void import('./plotly-render')
      .then(({ mountLive }) => mountLive(el, src, theme, plotlyCamerasOf(camKey), stage.clientWidth, stage.clientHeight, expanded ? Infinity : undefined))
      .then((h) => {
        settled = true
        if ('err' in h) {
          if (alive) setState({ err: h.err })
          else el.remove()
          return
        }
        // 加载期间已经关了 / 这一趟 effect 已经拆了:直接拆,不写回(没人转过)
        if (!alive || leavingRef.current) {
          h.dispose()
          el.remove()
          return
        }
        live.current = h
        setState('ready')
        if (typeof ResizeObserver === 'undefined') return
        ro = new ResizeObserver(() => {
          if (raf) return
          raf = requestAnimationFrame(() => {
            raf = 0
            live.current?.resize(stage.clientWidth, stage.clientHeight)
          })
        })
        ro.observe(stage)
      })
      .catch((e: unknown) => {
        settled = true
        if (!alive) el.remove()
        if (alive) setState({ err: e instanceof Error ? e.message : String(e) })
      })
    return () => {
      alive = false
      ro?.disconnect()
      if (raf) cancelAnimationFrame(raf)
      commit()
      // 加载还没回来的那一趟,节点留给上面的 then 去摘(它要先 purge)
      if (settled) el.remove()
    }
    // src / theme 在一次查看里不变(换一张图是卸载重挂)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (leaving) commit()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaving])

  const err = typeof state === 'object' ? state.err : ''
  return createPortal(
    <div
      ref={rootRef}
      className={`mzv mzv--plotly${leaving ? ' is-leaving' : ''}`}
      data-md-theme={paper}
      role="dialog"
      aria-modal="true"
      aria-label="查看三维图"
      tabIndex={-1}
    >
      <div ref={stageRef} className="mzv__stage mzv__stage--plotly">
        <div ref={plotRef} className="mzv__plotbox" />
        {state === 'loading' && <div className="mzv__msg">正在载入…</div>}
        {err && <div className="mzv__msg is-err">三维图画不出来:{err}</div>}
      </div>
      <button className="mzv__close" type="button" title="关闭(Esc)— 转到的角度会留在页面上的图里" aria-label="关闭" onClick={onClose}>
        <IconXGlyph size={16} />
      </button>
      {state === 'ready' && (
        <div className="imgtools mzv__tools" role="toolbar" aria-label="三维图的视图">
          <span className="mzv__hint">拖动旋转 · 滚轮缩放</span>
          <span className="imgtools__sep" aria-hidden="true" />
          <button
            className="imgtools__pct"
            type="button"
            title="回到作者写的(或默认的)角度;关掉后页面上的图也回去"
            onClick={() => live.current?.reset()}
          >
            复位视角
          </button>
        </div>
      )}
    </div>,
    document.body
  )
}
