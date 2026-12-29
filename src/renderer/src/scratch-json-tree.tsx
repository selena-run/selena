// **JSON 可视化** —— 草稿纸工具菜单里「可视化(展开成树)」那一条的只读渲染层。
//
// 这条工具是 `kind:'view'`(见 scratch-tools.ts):它不像别的工具那样把结果拼回选区文字,
// 而是弹一块只读的树,点一下就能收起/展开某个节点 —— 「看一眼这段 JSON 长什么样」跟
// 「把它变成别的文字」是两件事,硬把树形结构塞成缩进文本再塞回 value 字段,两头都不像。

import { useState } from 'react'

/** 每一行画的是哪个值。键盘那几条(收放、复制)认的是行元素,从这儿问回值来。 */
const VALUES = new WeakMap<Element, unknown>()
export const rowValue = (row: Element): unknown => VALUES.get(row)

function typeOf(v: unknown): 'null' | 'array' | 'object' | 'string' | 'number' | 'boolean' {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  return typeof v as 'object' | 'string' | 'number' | 'boolean'
}

function formatPrimitive(v: unknown, t: string): string {
  if (t === 'string') return `"${v as string}"`
  return String(v)
}

function JsonNode({
  data,
  name,
  depth
}: {
  data: unknown
  /** 顶层节点没有 key,不传。 */
  name?: string
  depth: number
}): React.JSX.Element {
  const t = typeOf(data)
  const isContainer = t === 'array' || t === 'object'
  // 默认只展开前两层 —— 深的结构一次性全摊开反而找不到东西,跟折叠面板同一个道理。
  const [open, setOpen] = useState(depth < 2)

  // 每一行都停得下光标(叶子也有值可拿),TAB 进来落在头一行;往下怎么走归外面那层键表。
  const row = {
    ref: (el: HTMLDivElement | null) => void (el && VALUES.set(el, data)),
    style: { paddingLeft: depth * 16 },
    role: 'treeitem',
    'aria-level': depth + 1,
    tabIndex: depth === 0 ? 0 : -1
  }

  if (!isContainer) {
    return (
      <div className="jtree__row jtree__row--leaf" {...row}>
        <span className="jtree__toggle jtree__toggle--spacer" />
        {name !== undefined && <span className="jtree__key">{name}: </span>}
        <span className={`jtree__val jtree__val--${t}`}>{formatPrimitive(data, t)}</span>
      </div>
    )
  }

  const entries: Array<readonly [string, unknown]> =
    t === 'array'
      ? (data as unknown[]).map((v, i) => [String(i), v] as const)
      : Object.entries(data as Record<string, unknown>)
  const count = entries.length

  return (
    <div className="jtree__node">
      <div
        className="jtree__row jtree__row--head"
        {...row}
        aria-expanded={count > 0 ? open : undefined}
        onClick={() => count > 0 && setOpen((o) => !o)}
      >
        <span className="jtree__toggle">{count === 0 ? ' ' : open ? '▾' : '▸'}</span>
        {name !== undefined && <span className="jtree__key">{name}: </span>}
        <span className="jtree__brace">
          {t === 'array' ? `[ ${count} 项 ]` : `{ ${count} 个键 }`}
        </span>
      </div>
      {open && entries.map(([k, v]) => <JsonNode key={k} data={v} name={k} depth={depth + 1} />)}
    </div>
  )
}

export function JsonTreeView({ data }: { data: unknown }): React.JSX.Element {
  return (
    <div className="jtree" role="tree">
      <JsonNode data={data} depth={0} />
    </div>
  )
}
