// @vitest-environment jsdom
//
// `fs:changed` 渲染端去抖 —— 主进程 watcher(fs-ipc)已经有 150ms 去抖,但那是**跨项目共用
// 的一次**:AI 一口气改十几个文件时,这个项目的 `onChanged` 仍然会在几毫秒内连响十几次,
// 每一次原来都直接 `refreshFromDisk()`(重读整棵树 + 打开的那个文件)。这份测试钉的是
// 窗口内连响几次,落地的只有最后一次。
//
// 跟 file-preview-pane.test.tsx / project-toolbar.test.tsx 一个做法:文件级 docblock 开
// jsdom,**不引 @testing-library**,直接 react-dom/client;monaco / xterm 是焊死的重依赖,
// 用万能 Proxy 顶替(被测的是「点了文件之后去抖生不生效」,不是 Monaco 或 xterm 本身)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, FsReadResult } from '../../../shared/fs'

// ── monaco / xterm 的替身 ─────────────────────────────────────────────────────
// 同 file-preview-pane.test.tsx:取任何属性、调用、new 都回它自己,不逐个桩真实 API。
const anything = (): unknown =>
  new Proxy(function noop() {} as unknown as object, {
    get: (_t, k) => (k === 'then' ? undefined : anything()),
    apply: () => anything(),
    construct: () => anything() as object
  })
vi.mock('../monaco', () => ({ default: anything(), monacoLangFor: () => 'plaintext' }))
vi.mock('./emacs-keys', () => ({ attachEmacsKeys: () => ({ dispose: () => {} }), emacsCommandFor: () => null }))
vi.mock('@xterm/xterm', () => ({ Terminal: anything() }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: anything() }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
// jsdom 没有 matchMedia(motion.ts 的 prefersStill 问 prefers-reduced-motion,挂载就问)。
// 同 tasks-search.test.tsx / motion.test.tsx 的做法:答 false = 动画照开。
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
})) as unknown as typeof window.matchMedia
// 打开文件会把它「在树里揭开」(reveal),jsdom 不做布局、没有这个方法。
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const textFile = (content: string): FsReadResult => ({
  content,
  mtime: 1,
  truncated: false,
  binary: false,
  bytes: content.length
})

/** 项目里唯一一份文件(`a.ts`),固定在根目录下。 */
const ENTRIES: FsEntry[] = [{ name: 'a.ts', type: 'file', size: 5 }]

const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: {
    list: vi.fn(async () => ENTRIES),
    read: vi.fn(async () => textFile('hello')),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null),
    findFiles: vi.fn(async () => []),
    findDirs: vi.fn(async () => []),
    watch: vi.fn(),
    unwatch: vi.fn(),
    // 真实实现(project-scope.ts 的 useProjectFs)把这条包成
    // `fs.onChanged((changedId) => { if (changedId === pid) callback() })` ——
    // 测试直接拿到桩上记下的那个 `(changedId) => void` 回调,自己按 pid 触发。
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  },
  // 「验证」那一档开机就问一次 main 有没有镜像(editor/index.tsx 的 verify.state)。
  // 本机项目没有镜像 ⇒ `dir: null` ⇒ 那一档整个不画,和这些用例的前提一致。
  verify: {
    state: vi.fn(async () => ({ dir: null, exists: false })),
    findFiles: vi.fn(async () => []),
    list: vi.fn(async () => []),
    read: vi.fn(async () => null),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null)
  },
  git: {
    status: vi.fn(async () => ({ isRepo: false })),
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  }
}

let host: HTMLDivElement
let root: Root
let EditorPane: typeof import('./index').EditorPane

beforeEach(async () => {
  vi.useFakeTimers()
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = api
  EditorPane = (await import('./index')).EditorPane
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.clearAllMocks()
})

/** 挂上去,把首轮 `fs.list`(树)和 `git.status` 的异步排空。
 *  `onSendToChat` 可选传入——「让 AI 改这个文件」那颗按钮的测试要接这一位,
 *  去抖那两个 it() 不需要,保持原样不传。 */
async function mount(onSendToChat?: (rel: string) => void): Promise<void> {
  await act(async () => {
    root.render(
      <EditorPane
        active
        autoSave={false}
        projectId="p1"
        projectDir="/proj"
        cmdRef={{ current: null }}
        pendingOpen={{ current: null }}
        onSendToChat={onSendToChat}
      />
    )
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** 点开树上那一行文件,把 `doOpen` 里那串 await 排空。 */
async function openA(): Promise<void> {
  const row = host.querySelector<HTMLDivElement>('[data-rel="a.ts"]')
  if (!row) throw new Error('没找到 a.ts 那一行')
  await act(async () => {
    row.click()
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** project-scope 包过的那个 `(changedId) => void`——`fs.onChanged` 唯一一次调用的参数。 */
function fireFsChanged(): void {
  const cb = api.fs.onChanged.mock.calls[0]?.[0] as ((id: string) => void) | undefined
  if (!cb) throw new Error('fs.onChanged 还没被登记')
  act(() => cb('p1'))
}

describe('EditorPane 的 fs:changed 去抖', () => {
  it('窗口内连响几次只落地一次 refreshFromDisk(仅一次 fs.read)', async () => {
    await mount()
    await openA()

    const readCallsAfterOpen = api.fs.read.mock.calls.length
    expect(readCallsAfterOpen).toBe(1) // 打开时那一次

    // 模拟 AI 一次写盘十几个文件:同一个项目的 onChanged 在几毫秒内连响三次。
    fireFsChanged()
    act(() => vi.advanceTimersByTime(50))
    fireFsChanged()
    act(() => vi.advanceTimersByTime(50))
    fireFsChanged()

    // 窗口还没过 —— 一次都不该落地。
    act(() => vi.advanceTimersByTime(50))
    expect(api.fs.read.mock.calls.length).toBe(readCallsAfterOpen)

    // 从最后一次往后数,过了去抖窗口 —— 这一串只应该落地一次。
    await act(async () => {
      vi.advanceTimersByTime(250)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.fs.read.mock.calls.length).toBe(readCallsAfterOpen + 1)
  })

  it('不连响、只响一次时照常刷新(去抖不吞掉单发事件)', async () => {
    await mount()
    await openA()
    const before = api.fs.read.mock.calls.length

    fireFsChanged()
    await act(async () => {
      vi.advanceTimersByTime(250)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.fs.read.mock.calls.length).toBe(before + 1)
  })
})

// 编辑器工具条上「让 AI 改这个文件」
// 按钮 —— 反方向那半桥,插入/聚焦 composer 的活儿仍在 App.tsx(那边有自己的单测钉
// attachSink/inputRef 那组 ref 桥接),这里只钉「按了它,回调收到当前打开的那个相对路径」
// 这一件事,不重复验证 composer 那一侧。
describe('EditorPane 的「让 AI 改这个文件」按钮(P1-10b)', () => {
  it('打开一个项目内文件后,按下工具条按钮回调收到它的相对路径', async () => {
    const onSendToChat = vi.fn()
    await mount(onSendToChat)
    await openA()

    const btn = host.querySelector<HTMLButtonElement>('[aria-label="把这个文件附加到对话"]')
    if (!btn) throw new Error('没找到「让 AI 改这个文件」按钮')
    act(() => btn.click())

    expect(onSendToChat).toHaveBeenCalledTimes(1)
    expect(onSendToChat).toHaveBeenCalledWith('a.ts')
  })

  it('没传 onSendToChat 时按钮不画(可选 prop,没给就不该有一颗点了没反应的按钮)', async () => {
    await mount()
    await openA()

    expect(host.querySelector('[aria-label="把这个文件附加到对话"]')).toBeNull()
  })
})
