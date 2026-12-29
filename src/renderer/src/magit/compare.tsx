// ediff 那类「两份并排比」:用编辑器自己的并排对比。
import { useEffect, useRef } from 'react'
import { MonacoDiffHost } from '../editor/monaco-views'
import monaco from '../monaco'
import type { Host } from './host'
import type { Pane } from './model'

export function Compare({ host, pane }: { host: Host; pane: Pane }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null), p = pane.buf.pair!, { root } = pane.buf
  // 路径是从仓库根算起的;项目里的换成项目相对,别处的给绝对路径。
  const place = root === host.root && p.path.startsWith(host.prefix) ? p.path.slice(host.prefix.length) : `${root}/${p.path}`
  useEffect(() => {
    host.onCompare = (what) => {
      const ed = monaco.editor.getDiffEditors().find((d) => ref.current?.contains(d.getContainerDomNode()))
      if (!ed) return
      const m = ed.getModifiedEditor()
      if (what === 'next' || what === 'previous') ed.goToDiff(what)
      else m.setScrollTop(m.getScrollTop() + (what === 'down' ? 0.9 : -0.9) * m.getLayoutInfo().height)
    }
    return () => { host.onCompare = null }
  }, [host])
  return (
    <div className="mg-compare" ref={ref}>
      <div className="mg-header">{p.a} ⟷ {p.b}</div>
      <MonacoDiffHost before={p.before} after={p.after} path={p.path} place={place} />
    </div>
  )
}
