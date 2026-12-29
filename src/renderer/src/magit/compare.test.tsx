// @vitest-environment jsdom
//
// magit 的并排比:光标在里头时算哪个文件(⌥M f y / f d / c i 拿的就是它)。

import { afterEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Host } from './host'
import type { Pane } from './model'

const shown = vi.hoisted(() => [] as { path: string; place?: string | null }[])
vi.mock('../monaco', () => ({ default: { editor: { getDiffEditors: () => [] } } }))
vi.mock('../editor/monaco-views', () => ({
  MonacoDiffHost: (p: { path: string; place?: string | null }) => {
    shown.push(p)
    return null
  }
}))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const { Compare } = await import('./compare')

const root = createRoot(document.createElement('div'))
afterEach(() => act(() => root.render(null)))

it.each<[string, string, string, string]>([
  ['★ 项目是仓库里的一个子目录:报项目相对路径', '/repo', 'pkg/web/README.md', 'README.md'],
  ['★ 项目目录之外的:报绝对路径,不冒充项目里的同名文件', '/repo', 'README.md', '/repo/README.md'],
  ['别的仓库(子模块)里的:也是绝对路径', '/repo/pkg/web/lib', 'a.ts', '/repo/pkg/web/lib/a.ts']
])('%s', (_name, bufRoot, path, want) => {
  const host = { root: '/repo', prefix: 'pkg/web/', onCompare: null } as unknown as Host
  const pane = { buf: { root: bufRoot, pair: { before: 'a', after: 'b', path, a: 'a', b: 'b' } } } as unknown as Pane
  act(() => root.render(<Compare host={host} pane={pane} />))
  expect(shown.at(-1)!.place).toBe(want)
})
