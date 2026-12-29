// diagnostics.ts 里 P3-c2-3 新增的那几处接线(往 diag-status 的表里记账)。
//
// 这几处接线错了都**不报错**:记账漏了的表现是底部那行字不画 / 永远停在「还没有结果」,
// 而不画和"一切正常"在屏幕上是同一件事。所以每条断言钉的是"表里到底有什么",不是"没抛"。
//
// 老的路由 / 节流用例在 diagnostics.test.ts,这里只放新增的。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  applyDiagnostics,
  applyDocState,
  installDiagnosticsOnce,
  __uninstallDiagnostics,
  createDocSync,
  type DocSyncApi,
  type DocSyncDoc
} from './diagnostics'
import { registerCodeNavSite, __resetCodeNavSites, type CodeNavSite } from './code-nav'
import { docStatusOf, noteDocOpen, recordDiagnostics, subscribeDocStatus, __resetDocStatus } from './diag-status'
import type { LspDiagnostic, LspDiagnosticsPush, LspDocState, LspDocStatePush } from '../../../shared/lsp'

function d(severity: LspDiagnostic['severity'] = 'error'): LspDiagnostic {
  return { line: 1, column: 1, endLine: 1, endColumn: 2, severity, message: 'm', code: null, source: null }
}
function push(over: Partial<LspDiagnosticsPush> = {}): LspDiagnosticsPush {
  return { projectId: 'p1', path: 'src/a.ts', serverId: 'ts', items: [d()], ...over }
}
function ds(over: Partial<LspDocState> = {}): LspDocState {
  return { disabled: null, noSpec: null, ready: [], needsOptIn: [], remote: null, ...over }
}
function site(over: Partial<CodeNavSite> = {}): CodeNavSite {
  return {
    position: () => null,
    text: () => '',
    path: 'src/a.ts',
    projectId: 'p1',
    focused: () => false,
    setMarkers: () => {},
    ...over
  }
}
function fakeDoc(over: Partial<DocSyncDoc> = {}): DocSyncDoc {
  return { projectId: 'p1', path: 'src/a.ts', text: () => 'x', version: () => 1, ...over }
}
function fakeApi(): DocSyncApi {
  return {
    didOpen: vi.fn(() => Promise.resolve()),
    didChange: vi.fn(() => Promise.resolve()),
    didClose: vi.fn(() => Promise.resolve())
  } as unknown as DocSyncApi
}

beforeEach(() => {
  __resetDocStatus()
  __resetCodeNavSites()
  __uninstallDiagnostics()
})
afterEach(() => {
  __resetDocStatus()
  __resetCodeNavSites()
  __uninstallDiagnostics()
})

describe('applyDiagnostics —— recordDiagnostics 在 site 循环之外,不看有没有命中', () => {
  // 用「订阅者被叫了几次」数记账次数:`seen.set` 是幂等的,记两遍从表的内容上看不出来,
  // 但每记一次就 emit 一次,这是唯一能数出"记了几遍"的地方。
  function countEmits(): { n: () => number } {
    let n = 0
    subscribeDocStatus(() => n++)
    return { n: () => n }
  }

  it('开零块编辑器:照样记一笔(预览面板之外、文件还开着的那种情形)', () => {
    noteDocOpen('p1', 'src/a.ts')
    applyDiagnostics(push({ items: [d('error'), d('warning')] }))
    // 分辨力:挪进 `for (const site of ...)` 里的实现,零块时一笔都不记 —— 表里 seen 是空的,
    // 于是那行字永远是「还没有结果」,哪怕 server 早就把错误推过来了。
    expect(docStatusOf('p1', 'src/a.ts')!.seen.get('ts')).toEqual({ errors: 1, warnings: 1, others: 0 })
  })

  it('开零块 / 一块 / 两块:同一包都**恰好记一次**', () => {
    const results: number[] = []
    for (const blocks of [0, 1, 2]) {
      __resetDocStatus()
      __resetCodeNavSites()
      noteDocOpen('p1', 'src/a.ts')
      for (let i = 0; i < blocks; i++) registerCodeNavSite(() => site())
      const c = countEmits()
      applyDiagnostics(push())
      results.push(c.n())
    }
    // 分辨力:挪进循环里 → [0, 1, 2];不管命中与否都记 → [1, 1, 1]。
    expect(results).toEqual([1, 1, 1])
  })

  it('没命中也记:site 开的是别的文件,这份文件的账照样记', () => {
    noteDocOpen('p1', 'src/a.ts')
    const other = vi.fn()
    registerCodeNavSite(() => site({ path: 'src/other.ts', setMarkers: other }))
    applyDiagnostics(push())
    expect(other).not.toHaveBeenCalled()
    expect(docStatusOf('p1', 'src/a.ts')!.seen.has('ts')).toBe(true)
  })

  it('空 items:marker 清空的同时,表里记一笔「干净」', () => {
    noteDocOpen('p1', 'src/a.ts')
    const set = vi.fn()
    registerCodeNavSite(() => site({ setMarkers: set }))
    applyDiagnostics(push({ items: [] }))
    expect(set).toHaveBeenCalledWith('ts', [])
    expect(docStatusOf('p1', 'src/a.ts')!.seen.get('ts')).toEqual({ errors: 0, warnings: 0, others: 0 })
  })

  it('文件没开着(没有条目):不建条目,也不抛', () => {
    expect(() => applyDiagnostics(push())).not.toThrow()
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()
  })

  it('画线和记账两件事都做了(同一包不同 serverId)', () => {
    noteDocOpen('p1', 'src/a.ts')
    const set = vi.fn()
    registerCodeNavSite(() => site({ setMarkers: set }))
    applyDiagnostics(push({ serverId: 'eslint' }))
    expect(set).toHaveBeenCalledTimes(1)
    expect(docStatusOf('p1', 'src/a.ts')!.seen.has('eslint')).toBe(true)
  })
})

describe('applyDocState', () => {
  it('把推来的处境写进已有条目', () => {
    noteDocOpen('p1', 'src/a.ts')
    const p: LspDocStatePush = { projectId: 'p1', path: 'src/a.ts', state: ds({ ready: ['ts'] }) }
    applyDocState(p)
    expect(docStatusOf('p1', 'src/a.ts')!.state).toEqual(ds({ ready: ['ts'] }))
  })

  it('文件没开着:不种条目', () => {
    applyDocState({ projectId: 'p1', path: 'src/a.ts', state: ds() })
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()
  })
})

describe('installDiagnosticsOnce —— onDocState 是可选的', () => {
  it('不给 onDocState:不抛,红线照画,记账照记', () => {
    const set = vi.fn()
    registerCodeNavSite(() => site({ setMarkers: set }))
    noteDocOpen('p1', 'src/a.ts')
    let cb: ((p: LspDiagnosticsPush) => void) | null = null
    // 分辨力:`api.onDocState(applyDocState)`(漏了 `?.`)的实现这里抛 TypeError,
    // 而且是在 onDiagnostics 订阅**之后**抛 —— 红线订上了,但整个编辑器挂载流程被打断。
    expect(() =>
      installDiagnosticsOnce({
        onDiagnostics: (c) => {
          cb = c
          return () => {}
        }
      })
    ).not.toThrow()
    cb!(push())
    expect(set).toHaveBeenCalledTimes(1)
    expect(docStatusOf('p1', 'src/a.ts')!.seen.has('ts')).toBe(true)
  })

  it('给了 onDocState:订的回调真的写进状态表', () => {
    noteDocOpen('p1', 'src/a.ts')
    let cb: ((p: LspDocStatePush) => void) | null = null
    installDiagnosticsOnce({
      onDiagnostics: () => () => {},
      onDocState: (c) => {
        cb = c
        return () => {}
      }
    })
    expect(cb).not.toBeNull()
    cb!({ projectId: 'p1', path: 'src/a.ts', state: ds({ noSpec: '.f90' }) })
    expect(docStatusOf('p1', 'src/a.ts')!.state!.noSpec).toBe('.f90')
  })

  it('叫两次只订一次 onDocState;__uninstallDiagnostics 把它也退订了', () => {
    const unsubDiag = vi.fn()
    const unsubState = vi.fn()
    const onDiagnostics = vi.fn(() => unsubDiag)
    const onDocState = vi.fn(() => unsubState)
    installDiagnosticsOnce({ onDiagnostics, onDocState })
    installDiagnosticsOnce({ onDiagnostics, onDocState })
    expect(onDocState).toHaveBeenCalledTimes(1)
    __uninstallDiagnostics()
    // 分辨力:只退 onDiagnostics 不退 onDocState 的实现,这里 unsubState 是 0 —— 泄漏订阅,
    // 之后重新 install 会让处境推送被收两遍。
    expect(unsubDiag).toHaveBeenCalledTimes(1)
    expect(unsubState).toHaveBeenCalledTimes(1)
    installDiagnosticsOnce({ onDiagnostics, onDocState })
    expect(onDocState).toHaveBeenCalledTimes(2)
  })
})

describe('createDocSync —— 记账', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('★ getApi() 回 null 时,open 照样建起条目(记账不依赖 api 在不在)', () => {
    const sync = createDocSync(() => null)
    sync.open(fakeDoc())
    // 分辨力:`noteDocOpen` 排在 `if (!api) return` 之后的实现,条目是 null —— 那行字从此
    // 不画,而不画和"一切正常"在屏幕上是同一件事。
    const e = docStatusOf('p1', 'src/a.ts')
    expect(e).not.toBeNull()
    expect(e!.state).toBeNull()
    expect(e!.seen.size).toBe(0)
  })

  it('★ 顺序钉死:第一次调 getApi() 的那一刻,条目已经在表里了', () => {
    let entryWhenApiAsked: boolean | null = null
    const sync = createDocSync(() => {
      if (entryWhenApiAsked === null) entryWhenApiAsked = docStatusOf('p1', 'src/a.ts') !== null
      return null
    })
    sync.open(fakeDoc())
    expect(entryWhenApiAsked).toBe(true)
  })

  it('api 在:open 建条目,didOpen 也发了', () => {
    const api = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc())
    expect(docStatusOf('p1', 'src/a.ts')).not.toBeNull()
    expect(api.didOpen).toHaveBeenCalledTimes(1)
  })

  it('close 要 noteDocClose:条目丢掉;api 为 null 时也一样', () => {
    const sync = createDocSync(() => null)
    sync.open(fakeDoc())
    expect(docStatusOf('p1', 'src/a.ts')).not.toBeNull()
    sync.close()
    // 分辨力:noteDocClose 漏了,或者排在 `if (d && api)` 里面的实现,这里条目还在 ——
    // 表只增不减,而且关掉的文件还会顶着旧结论被 currentDocStatus 挑中。
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()
  })

  it('换文件:旧的条目丢掉、新的建起来', () => {
    const sync = createDocSync(() => fakeApi())
    sync.open(fakeDoc({ path: 'src/a.ts' }))
    sync.open(fakeDoc({ path: 'src/b.ts' }))
    expect(docStatusOf('p1', 'src/a.ts')).toBeNull()
    expect(docStatusOf('p1', 'src/b.ts')).not.toBeNull()
  })

  it('同一个文件再 open:seen 被清掉(不接着用上一次的计数)', () => {
    const sync = createDocSync(() => fakeApi())
    sync.open(fakeDoc())
    recordDiagnostics(push())
    expect(docStatusOf('p1', 'src/a.ts')!.seen.size).toBe(1)
    sync.open(fakeDoc())
    expect(docStatusOf('p1', 'src/a.ts')!.seen.size).toBe(0)
  })

  it('没 open 就 close:不抛,不影响别的文件的条目', () => {
    noteDocOpen('p1', 'src/other.ts')
    const sync = createDocSync(() => fakeApi())
    expect(() => sync.close()).not.toThrow()
    expect(docStatusOf('p1', 'src/other.ts')).not.toBeNull()
  })
})
