// diagnostics.ts 渲染层这一半,分两大块:
//   A. createDocSync —— 往下推 buffer 的 300ms 节流(用假计时器)
//   B. toMarkers / applyDiagnostics / installDiagnosticsOnce —— 往上收 marker
//
// severity 那张写死的映射表**不在这个文件里测**:它必须对真的 monaco 验,不能 mock,
// 见 diagnostics-severity.test.ts。
//
// 照 code-nav.test.ts 的规矩:每条断言写"它的分辨力在哪、实现怎么写错会让它红",
// 不写"测试 xxx 正常工作"。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createDocSync,
  toMarkers,
  applyDiagnostics,
  installDiagnosticsOnce,
  __uninstallDiagnostics,
  DID_CHANGE_THROTTLE_MS,
  type DocSyncApi,
  type DocSyncDoc
} from './diagnostics'
import { registerCodeNavSite, __resetCodeNavSites, type CodeNavSite } from './code-nav'
import type { LspDiagnostic, LspDiagnosticsPush } from '../../../shared/lsp'

// ── A. createDocSync ─────────────────────────────────────────────────────────

/** 假 api。三个端点都往同一份 `log` 里记,这样能断言**跨端点的先后顺序**(先 didClose 再 didOpen)。 */
function fakeApi(): { api: DocSyncApi; log: string[]; didOpen: ReturnType<typeof vi.fn>; didChange: ReturnType<typeof vi.fn>; didClose: ReturnType<typeof vi.fn> } {
  const log: string[] = []
  const rec = (name: string) =>
    vi.fn((req: { path: string }) => {
      log.push(`${name}:${req.path}`)
      return Promise.resolve()
    })
  const didOpen = rec('open')
  const didChange = rec('change')
  const didClose = rec('close')
  return { api: { didOpen, didChange, didClose } as unknown as DocSyncApi, log, didOpen, didChange, didClose }
}

/** 一份会"被编辑"的假文档:`buf.text` / `buf.version` 随时可以改,getter 每次现读。 */
function fakeDoc(over: Partial<DocSyncDoc> = {}): { doc: DocSyncDoc; buf: { text: string; version: number } } {
  const buf = { text: 'v0', version: 1 }
  const doc: DocSyncDoc = {
    projectId: 'p1',
    path: 'src/a.ts',
    text: () => buf.text,
    version: () => buf.version,
    ...over
  }
  return { doc, buf }
}

describe('createDocSync —— 300ms 节流', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('默认窗口就是 DID_CHANGE_THROTTLE_MS(300),边界精确:299ms 还没发,300ms 发了', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)
    sync.changed()
    // 分辨力:把常量悄悄改成 500 / 100,或者把 setTimeout 写成别的延迟,这两个断言必有一个红。
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS - 1)
    expect(didChange).toHaveBeenCalledTimes(0)
    vi.advanceTimersByTime(1)
    expect(didChange).toHaveBeenCalledTimes(1)
    expect(DID_CHANGE_THROTTLE_MS).toBe(300)
  })

  it('是节流不是去抖:t=0/100/200 各 changed 一次,t=300 必须已经发出一条', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)

    sync.changed() // t=0
    vi.advanceTimersByTime(100)
    sync.changed() // t=100 —— 窗口内,不许把计时器往后推
    vi.advanceTimersByTime(100)
    sync.changed() // t=200
    vi.advanceTimersByTime(100) // t=300

    // 分辨力:去抖实现(每次 changed 先 clearTimeout 再重设)此刻计时器被推到 t=500,
    // 这里是 0 条 —— 表现就是"一直打字红线一直不出现"。
    expect(didChange).toHaveBeenCalledTimes(1)
  })

  it('持续打字 1s(每 50ms 一下):每个 300ms 窗口都有一条,不会等到停手', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)
    for (let t = 0; t < 1000; t += 50) {
      sync.changed()
      vi.advanceTimersByTime(50)
    }
    // 分辨力:此刻他**还没停手**。节流:t=300/600/900 三次;去抖:0 次。
    // 同一个数字也是上界:"每次 changed 都发"的无节流实现这里是 20 条。
    expect(didChange).toHaveBeenCalledTimes(3)
  })

  it('一个窗口里最多一条:连叫 10 次 changed,只发一条 didChange', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)
    for (let i = 0; i < 10; i++) sync.changed()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)
    // 分辨力:没有 `timer !== null` 守卫(每次 changed 都起一个新计时器)的实现会发 10 条。
    expect(didChange).toHaveBeenCalledTimes(1)
    // 窗口过了不会再有"尾巴"。
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS * 3)
    expect(didChange).toHaveBeenCalledTimes(1)
  })

  it('发完之后下一次 changed 开新窗口(发出去的那一刻 timer 要归零)', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)
    sync.changed()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)
    expect(didChange).toHaveBeenCalledTimes(1)
    sync.changed()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)
    // 分辨力:fire 里漏了 `timer = null` ⇒ 之后每一次 changed 都被守卫挡掉,
    // 编辑器**只会推第一次**,第二次起红线永远停在旧内容上。
    expect(didChange).toHaveBeenCalledTimes(2)
  })

  it('发的时候才取 text()/version(),不是 changed() 那一刻 —— 发出去的是最后那份', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    const { doc, buf } = fakeDoc()
    sync.open(doc)

    buf.text = 'v1'
    buf.version = 2
    sync.changed() // 窗口在这里打开
    buf.text = 'v2'
    buf.version = 3
    sync.changed()
    buf.text = 'v3-最后一份'
    buf.version = 4
    sync.changed()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)

    // 分辨力(本文件最高的一条):在 changed() 里取快照的实现,发出去的是窗口打开那一刻的
    // 'v1'/2(守卫把后两次挡掉了)—— 内容和号对不上,而且不是最新。
    expect(didChange).toHaveBeenCalledTimes(1)
    expect(didChange).toHaveBeenCalledWith({ projectId: 'p1', path: 'src/a.ts', text: 'v3-最后一份', version: 4 })
  })

  it('text 和 version 取自同一次发送,而且 changed() 本身一次都不读它们', () => {
    const { api } = fakeApi()
    const sync = createDocSync(() => api)
    const text = vi.fn(() => 't')
    const version = vi.fn(() => 1)
    sync.open({ projectId: 'p1', path: 'a.ts', text, version })
    text.mockClear()
    version.mockClear()
    sync.changed()
    sync.changed()
    // 分辨力:快照实现会在 changed() 里就叫 text(),这里不是 0。大文件每次击键都 getValue() 一遍
    // 的开销也正是节流想省的。
    expect(text).not.toHaveBeenCalled()
    expect(version).not.toHaveBeenCalled()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)
    expect(text).toHaveBeenCalledTimes(1)
    expect(version).toHaveBeenCalledTimes(1)
  })

  it('没 open 过就 changed:什么都不发(doc 为空时守卫生效)', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    sync.changed()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS * 2)
    // 分辨力:`changed()` 的 `!doc` 守卫 + `fire` 里的 `!d` 兜底两层都被去掉时,
    // fire 会读 null.path 抛 TypeError(假计时器里表现为 advance 抛出)。单去掉一层
    // 看不出来 —— 这条钉的是"不抛 + 不发"的可观察结果,不是某一层守卫。
    expect(didChange).not.toHaveBeenCalled()
  })

  it('自定义 delayMs 生效(第二个参数不被忽略)', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api, 50)
    sync.open(fakeDoc().doc)
    sync.changed()
    vi.advanceTimersByTime(50)
    expect(didChange).toHaveBeenCalledTimes(1)
  })
})

describe('createDocSync —— open / 换文件', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('open() 立即发 didOpen,不走节流,带上当时的 text/version', () => {
    const { api, didOpen } = fakeApi()
    const sync = createDocSync(() => api)
    const { doc, buf } = fakeDoc()
    buf.text = 'hello'
    buf.version = 7
    sync.open(doc)
    // 分辨力:没有推进任何计时器。把 didOpen 也塞进 setTimeout 的实现,这里是 0 次 ——
    // 表现就是"刚点开文件要等 300ms 才有红线"。
    expect(didOpen).toHaveBeenCalledTimes(1)
    expect(didOpen).toHaveBeenCalledWith({ projectId: 'p1', path: 'src/a.ts', text: 'hello', version: 7 })
  })

  it('open() 把待发的 didChange 取消掉:窗口里 changed 之后再 open,过了窗口也不发 change', () => {
    const { api, didOpen, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    const { doc } = fakeDoc()
    sync.open(doc)
    sync.changed()
    vi.advanceTimersByTime(100)
    sync.open(doc) // 同一个文件重开:不发 didClose,但待发的 change 必须作废
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS * 2)
    // 分辨力:open 里漏了 cancel() ⇒ 刚发过 didOpen(最新内容)又补一条冗余的 didChange,
    // 更糟的是换文件时它会对着新文件发。
    expect(didOpen).toHaveBeenCalledTimes(2)
    expect(didChange).not.toHaveBeenCalled()
  })

  it('open() 之后窗口是干净的:取消过一次不影响之后的 changed 照常发', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)
    sync.changed()
    sync.open(fakeDoc().doc)
    sync.changed()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)
    // 分辨力:cancel() 若只 clearTimeout 不把 timer 置 null,后面的 changed 会被守卫永远挡住 → 0。
    expect(didChange).toHaveBeenCalledTimes(1)
  })

  it('换到另一个 path:先对旧的 didClose,再对新的 didOpen(顺序钉死)', () => {
    const { api, log, didClose } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc({ path: 'src/a.ts' }).doc)
    sync.open(fakeDoc({ path: 'src/b.ts' }).doc)
    // 分辨力:先 open 新的再 close 旧的(或者干脆漏 close)的实现,log 的顺序/内容都对不上。
    // 漏 close 的表现:主进程那张文档表一直留着旧文件,直到 48 条上限才淘汰。
    expect(log).toEqual(['open:src/a.ts', 'close:src/a.ts', 'open:src/b.ts'])
    expect(didClose).toHaveBeenCalledWith({ projectId: 'p1', path: 'src/a.ts' })
  })

  it('同一个 path、换了 projectId:也算换文件,要 didClose 旧的', () => {
    const { api, log, didClose } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc({ projectId: 'p1', path: 'src/a.ts' }).doc)
    sync.open(fakeDoc({ projectId: 'p2', path: 'src/a.ts' }).doc)
    // 分辨力:只比较 path 的实现会漏掉这一条 —— 两个项目里同名 `src/index.ts` 很常见,
    // 漏 close 之后 p1 的那份永远残留。close 的参数必须是**旧**文档的 projectId。
    expect(log).toEqual(['open:src/a.ts', 'close:src/a.ts', 'open:src/a.ts'])
    expect(didClose).toHaveBeenCalledWith({ projectId: 'p1', path: 'src/a.ts' })
  })

  it('同一个 path、同一个 project 再 open:不发 didClose', () => {
    const { api, didClose, didOpen } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)
    sync.open(fakeDoc().doc)
    // 分辨力:无条件先 close 的实现这里是 1 条 —— 同文件重开(比如保存后重载)会让 server
    // 把文档关了再开,刚画好的红线闪一下。
    expect(didClose).not.toHaveBeenCalled()
    expect(didOpen).toHaveBeenCalledTimes(2)
  })

  it('换文件时旧文件待发的 change 不会漏到新文件头上', () => {
    const { api, log } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc({ path: 'src/a.ts' }).doc)
    sync.changed() // 旧文件的窗口开着
    sync.open(fakeDoc({ path: 'src/b.ts' }).doc)
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS * 2)
    // 分辨力:没有 change 出现。若计时器没被取消,窗口到点 fire 会读到新的 doc,
    // 发一条 change:src/b.ts —— 内容是对的,但紧挨着 didOpen 发一次纯冗余的全量分析。
    expect(log.filter((l) => l.startsWith('change:'))).toEqual([])
  })
})

describe('createDocSync —— close', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('close() 发 didClose,而且待发的那条 didChange 作废', () => {
    const { api, log, didChange, didClose } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)
    sync.changed()
    sync.close()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS * 2)
    // 分辨力:钉的是**可观察的结果**(close 之后 log 里没有任何 change、didClose 恰好一条)。
    // 注意 close 里的 cancel() 和 fire 里的 `!d` 是两层冗余防线,单删 cancel 这条仍绿
    // (fire 到点见 doc 为 null 自己丢掉);删掉 didClose 或者让它重复发才会红。
    expect(didChange).not.toHaveBeenCalled()
    expect(didClose).toHaveBeenCalledTimes(1)
    expect(didClose).toHaveBeenCalledWith({ projectId: 'p1', path: 'src/a.ts' })
    expect(log).toEqual(['open:src/a.ts', 'close:src/a.ts'])
  })

  it('close() 之后再 changed():一条都不发,过多久都不发', () => {
    const { api, didChange } = fakeApi()
    const sync = createDocSync(() => api)
    sync.open(fakeDoc().doc)
    sync.close()
    sync.changed()
    sync.changed()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS * 5)
    // 分辨力:close 没把 doc 置 null ⇒ 之后的 changed 照样起计时器,对着一个已经 didClose
    // 的文档发 didChange,server 会把它当成未打开的文档(按规范是协议错误)。
    expect(didChange).not.toHaveBeenCalled()
  })

  it('没 open 就 close / 连续 close 两次:不发 didClose,也不抛', () => {
    const { api, didClose } = fakeApi()
    const sync = createDocSync(() => api)
    expect(() => sync.close()).not.toThrow()
    sync.open(fakeDoc().doc)
    sync.close()
    sync.close()
    // 分辨力:第二次 close 若不看 doc 是否为空就发,server 会收到重复的 didClose。
    expect(didClose).toHaveBeenCalledTimes(1)
  })
})

describe('createDocSync —— getApi() 回 null(preload 还没就绪)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('open / changed / 换文件 / close 全程一条都不发,而且不抛', () => {
    const { api, didOpen, didChange, didClose } = fakeApi()
    let cur: DocSyncApi | null = null
    const sync = createDocSync(() => cur)
    expect(() => {
      sync.open(fakeDoc({ path: 'src/a.ts' }).doc)
      sync.changed()
      vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)
      sync.open(fakeDoc({ path: 'src/b.ts' }).doc)
      sync.changed()
      vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)
      sync.close()
    }).not.toThrow()
    // 分辨力:去掉任何一处 `if (!api) return` / `api &&` 都会在这里抛 TypeError。
    // 然后 api 就绪:之前攒过的东西一条都不许补发(没有隐式队列)。
    cur = api
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS * 5)
    expect(didOpen).not.toHaveBeenCalled()
    expect(didChange).not.toHaveBeenCalled()
    expect(didClose).not.toHaveBeenCalled()
  })

  it('getApi 是每次发送时现取的:窗口里 api 消失了(回 null),到点那一发安静地丢掉', () => {
    const { api, didChange } = fakeApi()
    let cur: DocSyncApi | null = api
    const sync = createDocSync(() => cur)
    sync.open(fakeDoc().doc)
    sync.changed()
    cur = null
    // 分辨力:在 createDocSync 入口就把 getApi() 的结果存死的实现,这里会对着旧 api 发一条;
    // 而 fire 里漏了 null 判断的实现会抛。
    expect(() => vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)).not.toThrow()
    expect(didChange).not.toHaveBeenCalled()
  })

  it('api 在 open 之后才就绪:之后的 changed 能正常发(null 期间没把状态搞坏)', () => {
    const { api, didChange } = fakeApi()
    let cur: DocSyncApi | null = null
    const sync = createDocSync(() => cur)
    sync.open(fakeDoc().doc)
    cur = api
    sync.changed()
    vi.advanceTimersByTime(DID_CHANGE_THROTTLE_MS)
    // 分辨力:`open` 在 api 为空时提前 return 却没记下 doc ⇒ 后面 changed 永远被 `!doc` 挡掉。
    expect(didChange).toHaveBeenCalledTimes(1)
  })
})

// ── B. toMarkers / applyDiagnostics / installDiagnosticsOnce ─────────────────

function diag(over: Partial<LspDiagnostic> = {}): LspDiagnostic {
  return {
    line: 7,
    column: 3,
    endLine: 7,
    endColumn: 9,
    severity: 'error',
    message: 'x is not defined',
    code: null,
    source: null,
    ...over
  }
}

describe('toMarkers', () => {
  it('行列号原样搬,不 ±1:{7,3,7,9} → startLine 7 / startCol 3 / endLine 7 / endCol 9', () => {
    const [m] = toMarkers([diag({ line: 7, column: 3, endLine: 7, endColumn: 9 })])
    // 分辨力:四个数两两互不相同(7/3/7/9 里行相同但行≠列),任何一处 ±1 或者
    // 把 endLine 错填成 line + 1、start/end 列对调,都会让对应那一格红。
    expect(m!.startLineNumber).toBe(7)
    expect(m!.startColumn).toBe(3)
    expect(m!.endLineNumber).toBe(7)
    expect(m!.endColumn).toBe(9)
  })

  it('跨行范围:endLine 取自 endLine,不是 line', () => {
    const [m] = toMarkers([diag({ line: 2, column: 5, endLine: 4, endColumn: 1 })])
    // 分辨力:上一条 line === endLine,把 endLineNumber 写成 d.line 的实现在那条里是绿的。
    expect(m).toMatchObject({ startLineNumber: 2, startColumn: 5, endLineNumber: 4, endColumn: 1 })
  })

  it('code / source 为 null 时不出现这两个键(不是 code: null)', () => {
    const [m] = toMarkers([diag({ code: null, source: null })])
    // 分辨力:`code: d.code` 的实现会留下 `code: null` 键 —— toEqual 看不出 undefined/缺键
    // 的差别,所以直接数键。Monaco 对 null code 的处理不保证和缺省一样。
    expect(Object.keys(m!)).not.toContain('code')
    expect(Object.keys(m!)).not.toContain('source')
    expect(Object.keys(m!).sort()).toEqual(
      ['endColumn', 'endLineNumber', 'message', 'severity', 'startColumn', 'startLineNumber'].sort()
    )
  })

  it('code / source 有值时原样带上,且 source 取 server 自报的那个', () => {
    const [m] = toMarkers([diag({ code: '2304', source: 'ts' })])
    expect(m).toMatchObject({ code: '2304', source: 'ts' })
  })

  it('code 和 source 各自独立:只有 code 时不带 source,反之亦然', () => {
    const [onlyCode, onlySource] = toMarkers([diag({ code: 'no-undef', source: null }), diag({ code: null, source: 'eslint' })])
    // 分辨力:把两个条件并成一个 `d.code && d.source` 的实现,这两条都会丢掉有值的那一个。
    expect(onlyCode).toMatchObject({ code: 'no-undef' })
    expect(Object.keys(onlyCode!)).not.toContain('source')
    expect(onlySource).toMatchObject({ source: 'eslint' })
    expect(Object.keys(onlySource!)).not.toContain('code')
  })

  it('message 原样透传;数组一一对应、顺序不变;空数组 → 空数组', () => {
    const out = toMarkers([diag({ message: 'first' }), diag({ message: 'second', line: 9 })])
    expect(out.map((m) => m.message)).toEqual(['first', 'second'])
    expect(out[1]!.startLineNumber).toBe(9)
    // 分辨力:空数组必须产出空数组 —— 它是"这个 server 认为文件干净了"的语义,不能被当成 undefined/跳过。
    expect(toMarkers([])).toEqual([])
  })
})

function siteWith(over: Partial<CodeNavSite> = {}): CodeNavSite {
  return {
    position: () => ({ line: 1, column: 1 }),
    text: () => '',
    path: 'src/a.ts',
    projectId: 'p1',
    focused: () => false,
    ...over
  }
}

function push(over: Partial<LspDiagnosticsPush> = {}): LspDiagnosticsPush {
  return { projectId: 'p1', path: 'src/a.ts', serverId: 'ts', items: [diag()], ...over }
}

describe('applyDiagnostics —— 路由', () => {
  beforeEach(() => {
    __resetCodeNavSites()
  })
  afterEach(() => {
    __resetCodeNavSites()
  })

  it('同 projectId+path 的两个 site 都收到,不匹配的收不到;serverId 与 items 原样透传', () => {
    const a1 = vi.fn()
    const a2 = vi.fn()
    const otherPath = vi.fn()
    const otherProject = vi.fn()
    registerCodeNavSite(() => siteWith({ setMarkers: a1 }))
    registerCodeNavSite(() => siteWith({ setMarkers: a2 })) // 分屏:同一份文件开在第二块编辑器里
    registerCodeNavSite(() => siteWith({ path: 'src/b.ts', setMarkers: otherPath }))
    registerCodeNavSite(() => siteWith({ projectId: 'p2', setMarkers: otherProject }))

    const items = [diag({ message: 'm1' }), diag({ message: 'm2' })]
    applyDiagnostics(push({ serverId: 'eslint', items }))

    // 分辨力:① 只叫第一个 site 的实现(`sitesForDoc` 回单个)→ a2 是 0 次(分屏另一半没红线);
    // ② 只按 path 匹配 → otherProject 被叫;只按 projectId 匹配 → otherPath 被叫;
    // ③ serverId 被换成别的(比如固定 'ts' 或者 items[0].source)→ 这里的 'eslint' 对不上,
    //    而 serverId 就是 Monaco marker 的 owner,错了就是两个 server 的红线互相覆盖。
    expect(a1).toHaveBeenCalledTimes(1)
    expect(a2).toHaveBeenCalledTimes(1)
    expect(a1).toHaveBeenCalledWith('eslint', items)
    expect(a2).toHaveBeenCalledWith('eslint', items)
    expect(otherPath).not.toHaveBeenCalled()
    expect(otherProject).not.toHaveBeenCalled()
  })

  it('★ site 的 projectId 是空串时照样收到 —— 空串的意思是「当前项目」', () => {
    // 这条是 2026-10-23 真 Electron 探针(e2e/lsp-goto-probe.mjs 的 D 组)抓到的 bug 的闸。
    // 现场:`FilePreviewPane` 的 projectId prop 可选,给不出来就是 `''`;主进程
    // `idForRequest('')` 把它解析成当前项目的真 id,推送回来带的是解析后的 `'pA'` ——
    // 于是 `'' === 'pA'` 为假,**整个诊断功能在真应用里一条红线都画不出来**,而且
    // 全链路一声不吭(没异常、没回显、DOM 里一个节点都不多)。
    //
    // 为什么原来的单测拦不住:替身 site 的 projectId 是测试自己填的,两边天然一致 ——
    // 这条用例刻意让两边**不一致**,这才是真应用里的形状。
    const wild = vi.fn()
    const otherProject = vi.fn()
    registerCodeNavSite(() => siteWith({ projectId: '', setMarkers: wild }))
    registerCodeNavSite(() => siteWith({ projectId: 'p2', setMarkers: otherProject }))
    applyDiagnostics(push({ projectId: 'pA' }))
    expect(wild).toHaveBeenCalledTimes(1)
    // 对照:空串是通配,**别的具体 id** 不是 —— 不然就成了"谁都收到"。
    expect(otherProject).not.toHaveBeenCalled()
  })

  it('★ 空串这条通配不认错 path —— 只放宽 projectId 这一维', () => {
    const wrongPath = vi.fn()
    registerCodeNavSite(() => siteWith({ projectId: '', path: 'src/b.ts', setMarkers: wrongPath }))
    applyDiagnostics(push({ projectId: 'pA', path: 'src/a.ts' }))
    expect(wrongPath).not.toHaveBeenCalled()
  })

  it('空 items 也照样路由下去(它是"清掉这一组"的指令,不是"没变化")', () => {
    const set = vi.fn()
    registerCodeNavSite(() => siteWith({ setMarkers: set }))
    applyDiagnostics(push({ serverId: 'ts', items: [] }))
    // 分辨力:`if (!p.items.length) return` 的实现会让修好的错误一直挂在屏幕上。
    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith('ts', [])
  })

  it('没有任何 site(文件已关、推送在路上):什么都不做,不抛', () => {
    expect(() => applyDiagnostics(push())).not.toThrow()
  })

  it('没有 setMarkers 的 site(可选字段)不抛,而且不挡住排在它后面的 site', () => {
    const later = vi.fn()
    registerCodeNavSite(() => siteWith()) // 没有 setMarkers
    registerCodeNavSite(() => siteWith({ setMarkers: later }))
    // 分辨力:`site.setMarkers!(...)` 的实现这里抛 TypeError;在第一个缺口处 break/return
    // 的实现会让 later 是 0 次。
    expect(() => applyDiagnostics(push())).not.toThrow()
    expect(later).toHaveBeenCalledTimes(1)
  })
})

describe('installDiagnosticsOnce', () => {
  beforeEach(() => {
    __resetCodeNavSites()
    __uninstallDiagnostics()
  })
  afterEach(() => {
    __uninstallDiagnostics()
    __resetCodeNavSites()
  })

  it('叫两次只订阅一次(第二次不再叫 onDiagnostics)', () => {
    const unsub = vi.fn()
    const onDiagnostics = vi.fn(() => unsub)
    installDiagnosticsOnce({ onDiagnostics })
    installDiagnosticsOnce({ onDiagnostics })
    // 分辨力:没有 `if (installed) return` 的实现订阅两次 —— 一次推送画两遍,
    // 注销时只注销得掉最后一个,另一个永远收不走。
    expect(onDiagnostics).toHaveBeenCalledTimes(1)
  })

  it('订上去的回调真的把推送路由到 site(接线没断)', () => {
    const set = vi.fn()
    registerCodeNavSite(() => siteWith({ setMarkers: set }))
    let cb: ((p: LspDiagnosticsPush) => void) | null = null
    installDiagnosticsOnce({
      onDiagnostics: (c) => {
        cb = c
        return () => {}
      }
    })
    expect(cb).not.toBeNull()
    cb!(push({ serverId: 'ts' }))
    // 分辨力:订了个空回调 / 订的是别的函数,onDiagnostics 的次数断言看不出来,这里是 0 次。
    expect(set).toHaveBeenCalledTimes(1)
    expect(set.mock.calls[0]![0]).toBe('ts')
  })

  it('__uninstallDiagnostics 会真的退订,而且之后能重新订阅', () => {
    const unsub = vi.fn()
    const onDiagnostics = vi.fn(() => unsub)
    installDiagnosticsOnce({ onDiagnostics })
    __uninstallDiagnostics()
    // 分辨力:只把 installed 置 null 却不调退订函数 ⇒ unsub 是 0 次(泄漏订阅);
    // 调了退订却不置 null ⇒ 下面第二次 install 被挡掉,onDiagnostics 仍是 1 次。
    expect(unsub).toHaveBeenCalledTimes(1)
    installDiagnosticsOnce({ onDiagnostics })
    expect(onDiagnostics).toHaveBeenCalledTimes(2)
  })
})
