// 聊天时间线(react-markdown)里的公式。MarkdownView 那条路是 DOM 后处理(math-render.ts 的
// renderMathIn),这儿是 React 组件 —— 和 mermaid 的 MermaidFigure / mermaid-blocks.ts 两条路同一个分法。
//
// KaTeX 是懒加载的(math-render.ts 文件头);第一次 import 回来之前,公式显示成 TeX 源码的代码样子。
// 回来之后模块级存一份同步入口 `texSync`:后挂载的(虚拟滚动滚回来、流式每个 token 重渲)这一帧就
// 直接排好,不再经过「先代码、下一帧变公式」那一跳。
import { useContext, useEffect, useState, type ReactNode } from 'react'
import { MdStreaming } from './ui-shared'
import type { TexResult } from './math-render'

let texSync: ((src: string, display: boolean) => TexResult) | null = null
let loading: Promise<void> | null = null

function loadTex(): Promise<void> {
  loading ??= import('./math-render').then((m) => {
    texSync = m.texToHtml
  })
  return loading
}

/**
 * 一段公式。`display` = 块级(`$$` 独占几行 / ```math);否则是行内(`\(…\)` / 一行里的 `$$…$$`)。
 *
 * 排不出来(TeX 写错了,或者流式中途只来了半截):退回 `fallback`(就是原来那个代码的样子)。
 * 封口之后还排不出来,块级的在上面挂一行原因(同 mermaid);行内的把原因放进 title,
 * 不往正文里塞一整行打断句子。流式中途不挂 —— 每个残缺 token 都会经过一次语法错误。
 */
export function MathTex({ src, display, fallback }: { src: string; display: boolean; fallback: ReactNode }): React.JSX.Element {
  const [, setReady] = useState(texSync !== null)
  const streaming = useContext(MdStreaming)
  useEffect(() => {
    if (texSync) return
    let live = true
    void loadTex().then(() => live && setReady(true))
    return () => {
      live = false
    }
  }, [])
  const r = texSync?.(src, display)
  if (!r?.html) {
    if (!r?.err || streaming) return <>{fallback}</>
    if (!display) return <span title={`公式排不出来:${r.err}`}>{fallback}</span>
    return (
      <>
        <div className="md-math-err">公式排不出来:{r.err}</div>
        {fallback}
      </>
    )
  }
  const Tag = display ? 'div' : 'span'
  return (
    <Tag
      className={`md-math md-math--${display ? 'display' : 'inline'}`}
      data-tex={src}
      dangerouslySetInnerHTML={{ __html: r.html }}
    />
  )
}
