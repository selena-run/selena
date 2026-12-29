// 聊天时间线里的 ```dot / ```graphviz / ```vega-lite / ```vega / ```d2 / ```plotly 图(2026-12-17)。
//
// 形状照抄 ui-shared.tsx 的 `MermaidFigure`(同一套账:拖选期间不许长高、流式中途不报错、
// 换主题重画),区别只在「画」这一步交给 diagram-blocks.ts 的 `diagramSvg`(Graphviz 走主进程,
// Vega 在渲染层懒加载),以及失败提示的措辞。md 预览 / 秘书 / 方案 tab 走的是
// diagram-blocks.ts 的 `renderDiagramBlocks`(DOM 后处理),两条路画出来的是同一串 SVG。

import { type ReactNode, useContext, useEffect, useState } from 'react'
import { DRAG_SELECT_END, dragSelecting, fencedSourceOf, MdStreaming } from './ui-shared'
import { DIAGRAM_LABEL, DIAGRAM_LANG, type DiagramKind } from './diagram-langs'
import { plotlyBox } from './plotly-box'
import { PLOTLY_CAMERA_EVENT } from './plotly-camera'

/** `children` 是不是一个 Graphviz / Vega 代码块?是就给出种类和源码。 */
export function diagramSourceOf(children: ReactNode): { kind: DiagramKind; src: string } | null {
  for (const [lang, kind] of Object.entries(DIAGRAM_LANG)) {
    const src = fencedSourceOf(children, [lang])
    if (src) return { kind, src }
  }
  return null
}

let readySync: ((kind: DiagramKind, src: string) => string) | null = null

export function DiagramFigure({ kind, src, fallback }: { kind: DiagramKind; src: string; fallback: ReactNode }): React.JSX.Element {
  const [svg, setSvg] = useState('')
  const [err, setErr] = useState('')
  const streaming = useContext(MdStreaming)
  // Vega 的配色烤在 SVG 里,换皮要重画;Graphviz 的配色在 CSS 里,重跑一遍全命中缓存。
  const [themeTick, setThemeTick] = useState(0)
  useEffect(() => {
    const bump = (): void => setThemeTick((n) => n + 1)
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    mq?.addEventListener?.('change', bump)
    window.addEventListener('selena:themechange', bump)
    // Plotly:查看层关掉时写回了这张图的视角 → 按新视角重画(旧快照留在屏上直到新的出来,不闪)
    const onCam = (e: Event): void => {
      if (kind === 'plotly' && (e as CustomEvent<{ src?: string }>).detail?.src === src) bump()
    }
    window.addEventListener(PLOTLY_CAMERA_EVENT, onCam)
    return () => {
      mq?.removeEventListener?.('change', bump)
      window.removeEventListener('selena:themechange', bump)
      window.removeEventListener(PLOTLY_CAMERA_EVENT, onCam)
    }
  }, [kind, src])
  const [thawTick, setThawTick] = useState(0)
  useEffect(() => {
    let live = true
    let deferredOff: (() => void) | null = null
    // 拖选期间不画(画完会把这一行撑高,拖选的 focus 按当前帧布局算)。整段账在 ui-shared 的 `dragSelecting`。
    if (dragSelecting.on) {
      const thaw = (): void => setThawTick((n) => n + 1)
      window.addEventListener(DRAG_SELECT_END, thaw, { once: true })
      return () => window.removeEventListener(DRAG_SELECT_END, thaw)
    }
    void import('./diagram-blocks').then(({ diagramSvg, diagramReady }) => {
      readySync ??= diagramReady
      return diagramSvg(kind, src).then((r) => {
        if (!live) return
        if (!r.svg) {
          setErr(r.err ?? '')
          return
        }
        const svgOk = r.svg
        if (dragSelecting.on) {
          const thaw = (): void => {
            setSvg(svgOk)
            setErr('')
          }
          window.addEventListener(DRAG_SELECT_END, thaw, { once: true })
          deferredOff = () => window.removeEventListener(DRAG_SELECT_END, thaw)
          return
        }
        setSvg(svgOk)
        setErr('')
      })
    })
    return () => {
      live = false
      deferredOff?.()
    }
  }, [kind, src, themeTick, thawTick])
  const shown = svg || readySync?.(kind, src) || ''
  // Plotly 的快照要排队画,头一次可能要几百毫秒。JSON 已经完整(不在流式中途)就先按最终宽高比占位,
  // 出图前后这一行高度不变 —— 虚拟列表「挂上才量高」,高度一跳拖着滚动条就丢一步(见 thumbFreeze)。
  const box = !shown && !err && !streaming && kind === 'plotly' ? plotlyBox(src) : null
  if (box)
    return (
      <div
        className="md-diagram md-plotly is-pending"
        data-diagram-src={src}
        style={{ aspectRatio: `${box.w} / ${box.h}`, maxWidth: box.w }}
        aria-busy="true"
      />
    )
  if (!shown)
    return (
      <>
        {err && !streaming && (
          <div className="md-diagram-err">
            {DIAGRAM_LABEL[kind]} 画不出来:{err}
          </div>
        )}
        {fallback}
      </>
    )
  return <div className={`md-diagram md-${kind}`} data-diagram-src={src} dangerouslySetInnerHTML={{ __html: shown }} />
}
