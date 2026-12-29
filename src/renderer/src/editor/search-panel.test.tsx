// @vitest-environment jsdom
//
// 编辑器左列「搜索」档(editor/index.tsx 的 `SearchPanel`)的回包守卫 —— B6 / B14
//(设计文档)。
//
// 渲染的是**真的** EditorPane(SearchPanel 不导出,从切档按钮进去),mock 只落在 IPC 边界
// `window.api.fs.search` 上:每一次调用都拿到一个测试手里的 deferred,谁先回、谁后回由用例决定。
// 之前那份复现(.selena-out/opt1106/bugs/verify-bug-recent-refactor/search-race-verify.test.ts)
// 是照抄 effect 写的模型;模型和组件一分叉,它就绿在模型上了,所以这里不再抄。
//
// 钉的几格:
//   · B6 —— 两次搜索并发,并且**旧的那次更慢**:旧回包不许盖掉新结果(对照组:按顺序回时照常)。
//   · B14 —— 打一个字、去抖窗口内删空:状态栏不许一直挂「搜索中…」。
//   · B14 那条读码推出来的变体 —— 请求已经发出去、回包落在清空之后:空框下不许冒出旧结果。
//
// 搭法跟 index.test.tsx 一样(react-dom/client + act,monaco / xterm 用万能 Proxy 顶替)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, SearchFlags, SearchHit, SearchResult } from '../../../shared/fs'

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
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

/** SearchPanel 的去抖窗口(组件里写死的 250ms)。 */
const DEBOUNCE_MS = 250

/** 一次 `fs.search` 调用:发出去时的查询串 + 测试手里决定它何时、以什么回来的那对开关。 */
interface PendingSearch {
  query: string
  flags: SearchFlags | undefined
  resolve: (r: SearchResult) => void
  reject: (e: unknown) => void
}
let pending: PendingSearch[] = []

const ENTRIES: FsEntry[] = [{ name: 'a.ts', type: 'file', size: 5 }]

const api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn() },
  fs: {
    list: vi.fn(async () => ENTRIES),
    read: vi.fn(async () => ({ content: '', mtime: 1, truncated: false, binary: false, bytes: 0 })),
    readImage: vi.fn(async () => null),
    previewUrl: vi.fn(async () => null),
    findFiles: vi.fn(async () => []),
    findDirs: vi.fn(async () => []),
    // IPC 边界:真实 preload 是 `ipcRenderer.invoke('fs:search', …)` —— **一次请求一次回包**,
    // 不是多次推送(本机走 fs-core 的 searchInAsync,远程项目走节点 RPC 的 `fs.search`,
    // 两条都在主进程里收成一个 SearchResult 再回)。所以这里一次调用 = 一个 deferred。
    search: vi.fn(
      (query: string, flags?: SearchFlags) =>
        new Promise<SearchResult>((resolve, reject) => {
          pending.push({ query, flags, resolve, reject })
        })
    ),
    watch: vi.fn(),
    unwatch: vi.fn(),
    onChanged: vi.fn((_cb: (changedId: string) => void) => () => undefined)
  },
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
  pending = []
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

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })
}

/** 挂上 EditorPane,点左列的「搜索」档。 */
async function openSearch(): Promise<void> {
  await act(async () => {
    root.render(
      <EditorPane
        active
        autoSave={false}
        projectId="p1"
        projectDir="/proj"
        cmdRef={{ current: null }}
        pendingOpen={{ current: null }}
      />
    )
  })
  await flush()
  const tab = [...host.querySelectorAll<HTMLButtonElement>('.editor__treemode-btn')].find(
    (b) => b.textContent?.trim() === '搜索'
  )
  if (!tab) throw new Error('没找到左列的「搜索」档')
  act(() => tab.click())
  if (!input()) throw new Error('切到「搜索」档后没有搜索框')
}

function input(): HTMLInputElement | null {
  return host.querySelector<HTMLInputElement>('.search__input')
}

// 受控 input:直接赋 `.value` 会被 React 的值追踪吞掉,得走原型上那个 setter 再发 input 事件。
const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set

/** 把搜索框的内容整个换成 `v`(打字 / 退格 / 全选删除都落到这一步)。 */
function typeInto(v: string): void {
  const el = input()
  if (!el) throw new Error('搜索框不在了')
  if (!setNativeValue) throw new Error('jsdom 的 HTMLInputElement 没有 value setter')
  act(() => {
    setNativeValue.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

/** 状态栏那一行(「搜索中…」/「N 处匹配」/ 错误文案 / 空)。 */
function meta(): string {
  return host.querySelector('.search__meta')?.textContent ?? ''
}

/** 列表里画出来的每一处命中,按 `path:line` 读(就是那颗按钮的 title)。 */
function shownHits(): string[] {
  return [...host.querySelectorAll<HTMLButtonElement>('.search__hit')].map((b) => b.title)
}

const hit = (path: string, line: number): SearchHit => ({ path, line, preview: `line ${line} of ${path}` })

/** 宽查询 `common` 的回包:三个文件各一处。 */
const BROAD: SearchResult = { hits: [hit('a.ts', 1), hit('b.ts', 2), hit('c.ts', 3)], truncated: false }
/** 窄查询 `commonX` 的回包:只有一处。 */
const NARROW: SearchResult = { hits: [hit('x.ts', 9)], truncated: false }

async function reply(p: PendingSearch | undefined, r: SearchResult): Promise<void> {
  if (!p) throw new Error('这次搜索根本没发出去')
  await act(async () => {
    p.resolve(r)
  })
  await flush()
}

describe('SearchPanel —— 两次搜索并发(B6)', () => {
  it('旧查询比新查询回得晚:旧回包不许盖掉新结果', async () => {
    await openSearch()

    // 先打窄查询,停够去抖窗口 —— 请求 A 出门(它要遍历完全部文件,慢)。
    typeInto('commonX')
    advance(DEBOUNCE_MS)
    expect(pending.map((p) => p.query)).toEqual(['commonX'])

    // 退一格成宽查询,再停够一个窗口 —— 请求 B 出门,A 还没回来。
    typeInto('common')
    advance(DEBOUNCE_MS)
    expect(pending.map((p) => p.query)).toEqual(['commonX', 'common'])
    const [a, b] = pending

    // B 先回:屏上是宽查询的三处。
    await reply(b, BROAD)
    expect(meta()).toBe('3 处匹配')
    expect(shownHits()).toEqual(['a.ts:1', 'b.ts:2', 'c.ts:3'])

    // A 晚回 —— 它属于一个已经不在框里的查询,必须丢掉。
    await reply(a, NARROW)
    expect(input()?.value).toBe('common')
    expect(meta()).toBe('3 处匹配')
    expect(shownHits()).toEqual(['a.ts:1', 'b.ts:2', 'c.ts:3'])
  })

  it('对照组:按顺序回时,最后画出来的就是框里那个查询的结果', async () => {
    await openSearch()

    typeInto('commonX')
    advance(DEBOUNCE_MS)
    typeInto('common')
    advance(DEBOUNCE_MS)
    const [a, b] = pending

    await reply(a, NARROW)
    await reply(b, BROAD)
    expect(meta()).toBe('3 处匹配')
    expect(shownHits()).toEqual(['a.ts:1', 'b.ts:2', 'c.ts:3'])
  })

  it('旧请求还在路上时,新请求没回之前状态栏仍是「搜索中…」(旧回包不许把它提前收掉)', async () => {
    await openSearch()

    typeInto('commonX')
    advance(DEBOUNCE_MS)
    typeInto('common')
    advance(DEBOUNCE_MS)
    const [a, b] = pending

    await reply(a, NARROW)
    // 新的那次还没回 —— 这时候说「1 处匹配」就是把旧查询的答案当成新查询的报出来。
    expect(meta()).toBe('搜索中…')
    expect(shownHits()).toEqual([])

    await reply(b, BROAD)
    expect(meta()).toBe('3 处匹配')
  })
})

describe('SearchPanel —— 删空搜索框(B14)', () => {
  it('打一个字、去抖窗口内删空:状态栏不挂「搜索中…」,也没有请求出门', async () => {
    await openSearch()

    typeInto('a')
    expect(meta()).toBe('搜索中…') // 去抖中,这一句是对的
    advance(100)
    typeInto('')
    advance(DEBOUNCE_MS * 4)

    expect(input()?.value).toBe('')
    expect(api.fs.search).not.toHaveBeenCalled()
    expect(meta()).toBe('')
    expect(shownHits()).toEqual([])
  })

  it('请求已经出门、回包落在清空之后:空框下不冒出旧结果,状态栏也不留「搜索中…」', async () => {
    await openSearch()

    typeInto('common')
    advance(DEBOUNCE_MS)
    expect(pending.map((p) => p.query)).toEqual(['common'])

    typeInto('')
    const metaBeforeReply = meta()

    await reply(pending[0], BROAD)
    // 先钉「旧结果画回空框下」这一格(它是这条用例存在的理由),再钉状态栏。
    expect(input()?.value).toBe('')
    expect(shownHits()).toEqual([])
    expect(meta()).toBe('')
    expect(metaBeforeReply).toBe('')
  })

  it('对照组:不删空,回包照常画出来', async () => {
    await openSearch()

    typeInto('common')
    advance(DEBOUNCE_MS)
    await reply(pending[0], BROAD)
    expect(meta()).toBe('3 处匹配')
    expect(shownHits()).toEqual(['a.ts:1', 'b.ts:2', 'c.ts:3'])
  })
})

describe('SearchPanel —— 请求本身失败', () => {
  it('IPC 抛错:状态栏说失败了,而不是退回上一次查询的「N 处匹配」', async () => {
    await openSearch()

    // 先有一次成功的结果垫底 —— 失败如果是静默的,屏上留下的就是它。
    typeInto('common')
    advance(DEBOUNCE_MS)
    await reply(pending[0], BROAD)
    expect(meta()).toBe('3 处匹配')

    typeInto('commonX')
    advance(DEBOUNCE_MS)
    await act(async () => {
      pending[1].reject(new Error('boom'))
    })
    await flush()

    expect(meta()).toContain('搜索失败')
    expect(meta()).toContain('boom')
    expect(shownHits()).toEqual([])
  })

  // 集成复核(g-search 复核者的 R7):catch 现在会写 error,而状态栏是 `error ? error : busy ? …`
  // —— 不在新查询开始时清掉,失败一次以后每打一个新查询,在路上那段都还挂着上一次的「搜索失败」。
  // HEAD 的 catch 从不写 error,那一段显示的是「搜索中…」。
  it('失败之后再打新查询:在路上那段是「搜索中…」,不是上一次的「搜索失败」', async () => {
    await openSearch()

    typeInto('common')
    advance(DEBOUNCE_MS)
    await act(async () => {
      pending[0].reject(new Error('boom'))
    })
    await flush()
    expect(meta()).toContain('搜索失败')

    typeInto('commonX')
    expect(meta()).toBe('搜索中…') // 去抖中
    advance(DEBOUNCE_MS)
    expect(meta()).toBe('搜索中…') // 请求已出门、还没回

    await reply(pending[1], NARROW)
    expect(meta()).toBe('1 处匹配')
  })

  it('过期请求的失败同样丢掉:不许把新请求的「搜索中…」提前收掉', async () => {
    await openSearch()

    typeInto('commonX')
    advance(DEBOUNCE_MS)
    typeInto('common')
    advance(DEBOUNCE_MS)
    const [a, b] = pending

    await act(async () => {
      a.reject(new Error('stale boom'))
    })
    await flush()
    expect(meta()).toBe('搜索中…')

    await reply(b, BROAD)
    expect(meta()).toBe('3 处匹配')
  })
})
