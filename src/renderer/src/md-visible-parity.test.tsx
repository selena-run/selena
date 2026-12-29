// @vitest-environment jsdom
//
// md-visible 的**对照组**:同一段 markdown,一边过 visibleLines(swoop 的候选),一边交给
// **真的** ChatBubble(真 react-markdown + 真 MD_COMPONENTS)渲染出来取 DOM 文本 —— 两边的字
// 必须一样。md-visible.test.ts 里那些逐类规则是我照着 react-markdown 的行为写的预期,这里是
// 拿渲染器本身去核那些预期;渲染器哪天改了画法(换插件、MD_COMPONENTS 加了一层带字的壳),
// 这里先红。
//
// 比的是**去掉全部空白之后的字序列**:换行 / 格间隔这些分隔两边本来就不同(DOM 里块与块
// 之间是 `\n`,表格格与格之间什么都没有),要对上的是"哪些字、什么顺序"。
// 图(mermaid / svgbob)和旁注按 swoop 落点那边的同一个口径扣掉(`.codeblock--mermaid`、
// `.msg__orphan`);复制按钮是图标,没有字。
import { describe, it, expect } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

// svgbob 走主进程 IPC;这里只比字,图那块整块扣掉,给个永不落地的桩就行(不然是 unhandled rejection)。
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  diagram: { svgbob: () => new Promise(() => {}) }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const { ChatBubble } = await import('./chat-views')
const { visibleLines } = await import('./md-visible')

const SKIP = '.codeblock--mermaid, .msg__orphan'

function renderedText(md: string): string {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(<ChatBubble item={{ id: 1, kind: 'assistant', text: md }} />))
  let s = ''
  const w = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (n.parentElement?.closest(SKIP)) continue
    s += (n as Text).data
  }
  act(() => root.unmount())
  host.remove()
  return s
}

const squash = (s: string): string => s.replace(/\s+/g, '')

export const SAMPLES: string[] = [
  '**会议**纪要',
  '*斜*体 ~~删~~ 跑 `npm test`',
  '见[会议室](http://x/room)预订',
  '**适合做，但要收窄范围。**只做',
  '69~98 → 1649~1678',
  '看 https://example.com/a 这里',
  '前![示意图](a.png)后',
  '一\n二\n\n三',
  '一  \n二',
  '## 结论\n\n- 甲\n- [x] 乙\n\n1. 丙\n\n> 丁',
  '| 名 | 值 |\n| - | - |\n| 甲 | **1** |',
  '```ts\nconst a = 1\n**b**\n```',
  '```mermaid\ngraph TD\n  A --> B\n```\n\n后',
  '```svgbob\n+--+\n|  |\n+--+\n```',
  '```\n+-----+     +-----+\n| 甲  |---->| 乙  |\n+-----+     +-----+\n```',
  '```\nls -la\n```',
  'a <b>粗</b> c',
  '<details>\n<summary>点开</summary>\n</details>',
  '脚注[^1]\n\n[^1]: 注释内容',
  '甲[^b]乙[^a]丙[^b]\n\n[^a]: 阿\n[^b]: 贝\n[^c]: 没被引用',
  '没定义的[^x]照原样',
  '- 外\n  - 内 **粗**\n    ```\n    code\n    ```',
  '`src/main/episodic.ts:42` 里改',
  '[引用式][r]\n\n[r]: http://x',
  '\\*不是斜体\\*',
  // front matter(2026-12-17):过闸的画成 yaml 代码块,过不了闸的照旧 hr + setext 标题
  '---\ntitle: x\ntags: [a, b]\n---\n\n正文',
  '---\n**总结**:改了三处\n---\n后文',
  // 上下标 / emoji(2026-12-17)
  'H~2~O 和 2^10^ 是 :+1:',
  '3~5天和7~9天 10:30:45'
]

describe('visibleLines ≡ 真 ChatBubble 渲染出来的字', () => {
  for (const md of SAMPLES) {
    it(JSON.stringify(md).slice(0, 60), () => {
      expect(squash(visibleLines(md).join(''))).toBe(squash(renderedText(md)))
    })
  }
})
