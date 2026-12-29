// @vitest-environment jsdom
//
// monaco-lsp.ts 的三件事分开测(照 code-nav.test.ts 的规矩:每条断言写"它的分辨力在哪、
// 实现怎么写错会让它红",不写"测试 xxx 正常工作"):
//   A. decodeTarget —— 我们自己编的 URI 怎么拆
//   B. provider(provideDefinition)—— 问谁、送什么、uri 怎么分流(同文件 vs 跨文件)
//   C. 回显去抖(say / shouldSay)—— 悬停不刷屏,但该说的话不漏
//   D. opener(openCodeEditor)—— 同文件交还 Monaco、跳转环顺序、行号取法
//   E. 装一次 / 卸载
//   F. provideReferences —— outside 过滤、truncated 的 console.warn、cancel token
//   G. toMonacoSymbolKind / toDocumentSymbolTree / provideDocumentSymbols —— P1 新加,
//      SymbolKind 差 1 的那条断言就在这一段
//   H. provideHover —— 多 server 不拼段、problems 只 console.debug 不上屏、cancel token
//
// ⚠️ `../monaco` 整个换成假的:真的 monaco-editor 是十几 MB 的包,import 一次测试就慢到
//    不可接受。假的只接住这个文件实际用到的几个口子:registerDefinitionProvider /
//    registerReferenceProvider / registerDocumentSymbolProvider / registerHoverProvider /
//    registerEditorOpener / Uri.from。

import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LspDefinitionResult } from '../../../shared/lsp'
import type { SelenaApi } from '../../../shared/api'
import { registerCodeNavSite, __resetCodeNavSites, setCodeNavDeps, explain, type CodeNavSite } from './code-nav'

// `vi.hoisted`:这几个 vi.fn() 要被 vi.mock 的工厂函数引用,而工厂会被提升到文件最顶上,
// 提升之后的位置看不到普通的 `const` —— 必须用 vi.hoisted 包一层。
const mocks = vi.hoisted(() => ({
  registerDefinitionProvider: vi.fn((_selector: unknown, _provider: unknown) => ({ dispose: vi.fn() })),
  registerReferenceProvider: vi.fn((_selector: unknown, _provider: unknown) => ({ dispose: vi.fn() })),
  registerDocumentSymbolProvider: vi.fn((_selector: unknown, _provider: unknown) => ({ dispose: vi.fn() })),
  registerHoverProvider: vi.fn((_selector: unknown, _provider: unknown) => ({ dispose: vi.fn() })),
  registerEditorOpener: vi.fn((_opener: unknown) => ({ dispose: vi.fn() })),
  uriFrom: vi.fn((c: { scheme: string; authority: string; path: string }) => ({ ...c }))
}))

vi.mock('../monaco', () => ({
  default: {
    languages: {
      registerDefinitionProvider: mocks.registerDefinitionProvider,
      registerReferenceProvider: mocks.registerReferenceProvider,
      registerDocumentSymbolProvider: mocks.registerDocumentSymbolProvider,
      registerHoverProvider: mocks.registerHoverProvider
    },
    editor: { registerEditorOpener: mocks.registerEditorOpener },
    Uri: { from: mocks.uriFrom }
  }
}))

import {
  decodeTarget,
  shouldSay,
  __resetSaid,
  installMonacoLsp,
  toMonacoSymbolKind,
  toDocumentSymbolTree
} from './monaco-lsp'

function site(over: Partial<CodeNavSite> = {}): CodeNavSite {
  return {
    position: () => ({ line: 1, column: 1 }),
    text: () => '',
    path: 'src/a.ts',
    projectId: 'p1',
    focused: () => false,
    ownsModel: () => true,
    ...over
  }
}

/** 单测用:把 window.api.lsp.definition 换成一个假实现。照抄 code-nav.test.ts。 */
function stubDefinition(impl: SelenaApi['lsp']['definition']): void {
  window.api = { lsp: { definition: impl } } as unknown as SelenaApi
}

/** 单测用:F/G/H 三段各自只需要 references/symbols/hover 其中一个,其余留空 vi.fn()。 */
function stubLsp(partial: Partial<SelenaApi['lsp']>): void {
  window.api = {
    lsp: { definition: vi.fn(), references: vi.fn(), symbols: vi.fn(), hover: vi.fn(), ...partial }
  } as unknown as SelenaApi
}

function fakeModel(value: string, uri: unknown = { scheme: 'inmemory', authority: '', path: '/model/1' }): any {
  return { uri, getValue: () => value }
}

/** 没被 cancel 的 token —— 多数用例要的默认状态。 */
function liveToken(): { isCancellationRequested: boolean } {
  return { isCancellationRequested: false }
}

/** 已经被 cancel 的 token —— 专门测"鼠标早移走了"那条分支。 */
function cancelledToken(): { isCancellationRequested: boolean } {
  return { isCancellationRequested: true }
}

/** 装一遍,把 provider 从 mock 的调用参数里抓出来。 */
function installAndGetProvider(): { provideDefinition: (model: any, position: any) => Promise<any> } {
  installMonacoLsp()
  const call = mocks.registerDefinitionProvider.mock.calls.at(-1)!
  return call[1] as { provideDefinition: (model: any, position: any) => Promise<any> }
}

/** 装一遍,把 opener 从 mock 的调用参数里抓出来。 */
function installAndGetOpener(): { openCodeEditor: (source: unknown, resource: unknown, sel: unknown) => boolean } {
  installMonacoLsp()
  const call = mocks.registerEditorOpener.mock.calls.at(-1)!
  return call[0] as { openCodeEditor: (source: unknown, resource: unknown, sel: unknown) => boolean }
}

/** 装一遍,把 references provider 从 mock 的调用参数里抓出来。 */
function installAndGetReferenceProvider(): {
  provideReferences: (model: any, position: any, context: any, token: any) => Promise<any>
} {
  installMonacoLsp()
  const call = mocks.registerReferenceProvider.mock.calls.at(-1)!
  return call[1] as { provideReferences: (model: any, position: any, context: any, token: any) => Promise<any> }
}

/** 装一遍,把 documentSymbol provider 从 mock 的调用参数里抓出来。 */
function installAndGetDocumentSymbolProvider(): {
  provideDocumentSymbols: (model: any, token: any) => Promise<any>
} {
  installMonacoLsp()
  const call = mocks.registerDocumentSymbolProvider.mock.calls.at(-1)!
  return call[1] as { provideDocumentSymbols: (model: any, token: any) => Promise<any> }
}

/** 装一遍,把 hover provider 从 mock 的调用参数里抓出来。 */
function installAndGetHoverProvider(): {
  provideHover: (model: any, position: any, token: any) => Promise<any>
} {
  installMonacoLsp()
  const call = mocks.registerHoverProvider.mock.calls.at(-1)!
  return call[1] as { provideHover: (model: any, position: any, token: any) => Promise<any> }
}

beforeEach(() => {
  __resetCodeNavSites()
  __resetSaid()
  setCodeNavDeps(null)
  stubDefinition(vi.fn())
})

// ── A. decodeTarget ──────────────────────────────────────────────────────────

describe('decodeTarget', () => {
  it('不是 selena-code 的 scheme(inmemory / file)→ 回 null', () => {
    expect(decodeTarget({ scheme: 'inmemory', authority: '', path: '/model/3' })).toBeNull()
    expect(decodeTarget({ scheme: 'file', authority: '', path: '/etc/hosts' })).toBeNull()
  })

  it('是我们的 scheme → 拆出 projectId 和去掉前导 / 的相对路径', () => {
    const r = decodeTarget({ scheme: 'selena-code', authority: 'p1', path: '/src/a.ts' })
    expect(r).toEqual({ projectId: 'p1', path: 'src/a.ts' })
  })

  it('projectId 里有需要转义的字符(a/b、带空格)时能原样还原 —— 守住"projectId 放 authority 不拼进 path"的决定', () => {
    const encoded = encodeURIComponent('a/b 带空格的项目')
    const r = decodeTarget({ scheme: 'selena-code', authority: encoded, path: '/src/a.ts' })
    // 分辨力:如果实现偷懒把 projectId 直接拼进 path(而不是单独放 authority),
    // 这里要么拆不出带 `/` 的 projectId,要么 path 会被污染 —— 两种坏法这条断言都抓得到。
    expect(r).toEqual({ projectId: 'a/b 带空格的项目', path: 'src/a.ts' })
  })
})

// ── B. provider(provideDefinition) ──────────────────────────────────────────

describe('provideDefinition', () => {
  it('没有登记过任何 site → 回空数组,且不调 window.api.lsp.definition', async () => {
    const definitionMock = vi.fn()
    stubDefinition(definitionMock)
    const provider = installAndGetProvider()

    const result = await provider.provideDefinition(fakeModel(''), { lineNumber: 1, column: 1 })

    expect(result).toEqual([])
    expect(definitionMock).not.toHaveBeenCalled()
  })

  it('site 登记了但 ownsModel 回 false(比如 diff 视图那块)→ 同样回空数组,不调 IPC', async () => {
    registerCodeNavSite(() => site({ ownsModel: () => false }))
    const definitionMock = vi.fn()
    stubDefinition(definitionMock)
    const provider = installAndGetProvider()

    const result = await provider.provideDefinition(fakeModel(''), { lineNumber: 1, column: 1 })

    expect(result).toEqual([])
    expect(definitionMock).not.toHaveBeenCalled()
  })

  it('送给 IPC 的 text 是 model 当下的 getValue(),line/column 原样来自 position', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    const definitionMock = vi.fn().mockResolvedValue({ locations: [], asked: [], problems: [] } satisfies LspDefinitionResult)
    stubDefinition(definitionMock)
    const provider = installAndGetProvider()
    const model = fakeModel('此刻编辑器里的脏 buffer 内容,不是磁盘上那份')

    await provider.provideDefinition(model, { lineNumber: 7, column: 3 })

    // 分辨力:送磁盘内容(或者送个空字符串占位)的实现,这条 text 断言会红;
    // line/column 顺序反了(比如 column/line 写反)也会红。
    expect(definitionMock).toHaveBeenCalledWith({
      path: 'src/a.ts',
      line: 7,
      column: 3,
      text: '此刻编辑器里的脏 buffer 内容,不是磁盘上那份',
      projectId: 'p1'
    })
  })

  describe('uri 分流:同文件交还 Monaco,跨文件走我们的 scheme', () => {
    it('同一份文件的 location(l.path === site.path)→ uri 就是 model.uri 本身(toBe,同一性)', async () => {
      registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
      stubDefinition(
        vi.fn().mockResolvedValue({
          locations: [{ path: 'src/a.ts', line: 5, column: 2, serverId: 'ts' }],
          asked: ['ts'],
          problems: []
        } satisfies LspDefinitionResult)
      )
      const provider = installAndGetProvider()
      const model = fakeModel('')

      const result = await provider.provideDefinition(model, { lineNumber: 1, column: 1 })

      // 分辨力(对照见下一条):toBe 而不是 toEqual —— 必须是 model.uri **这同一个对象**,
      // 不是一个长得像的新 uri。走 encodeTarget() 拼出来的 uri 会在这里被 toBe 抓出来。
      expect(result[0].uri).toBe(model.uri)
    })

    it('对照:跨文件的 location(path 不同)→ uri 不是 model.uri,scheme 是 selena-code', async () => {
      registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
      stubDefinition(
        vi.fn().mockResolvedValue({
          locations: [{ path: 'src/b.ts', line: 5, column: 2, serverId: 'ts' }],
          asked: ['ts'],
          problems: []
        } satisfies LspDefinitionResult)
      )
      const provider = installAndGetProvider()
      const model = fakeModel('')

      const result = await provider.provideDefinition(model, { lineNumber: 1, column: 1 })

      // 两条断言的读数必须和上一条不一样,否则这两条测试其实在量同一件事。
      expect(result[0].uri).not.toBe(model.uri)
      expect(result[0].uri.scheme).toBe('selena-code')
    })
  })

  it('outside:true 的 location 被滤掉;全是 outside 时回空数组', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubDefinition(
      vi.fn().mockResolvedValue({
        locations: [{ path: '/abs/outside/x.ts', line: 1, column: 1, serverId: 'ts', outside: true }],
        asked: ['ts'],
        problems: []
      } satisfies LspDefinitionResult)
    )
    const provider = installAndGetProvider()

    const result = await provider.provideDefinition(fakeModel(''), { lineNumber: 1, column: 1 })

    expect(result).toEqual([])
  })

  it('行列原样透传到 range 的 startLineNumber/startColumn(含 end 同值)', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubDefinition(
      vi.fn().mockResolvedValue({
        locations: [{ path: 'src/b.ts', line: 42, column: 9, serverId: 'ts' }],
        asked: ['ts'],
        problems: []
      } satisfies LspDefinitionResult)
    )
    const provider = installAndGetProvider()

    const result = await provider.provideDefinition(fakeModel(''), { lineNumber: 1, column: 1 })

    expect(result[0].range).toEqual({ startLineNumber: 42, startColumn: 9, endLineNumber: 42, endColumn: 9 })
  })
})

// ── C. 回显去抖 ────────────────────────────────────────────────────────────────

describe('回显去抖', () => {
  it('problems 为空 → message 一次都不调(悬停刷屏的那条纪律),即便 locations 也是空的', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    const message = vi.fn()
    setCodeNavDeps({ message, pushJump: vi.fn(), open: vi.fn() })
    // locations 空 + problems 空 + asked 非空 ⇒ explain() 本该回"这里没有定义",
    // 但 say() 在问 explain 之前就先看了 problems —— 这条断言专挑这一步。
    stubDefinition(vi.fn().mockResolvedValue({ locations: [], asked: ['ts'], problems: [] } satisfies LspDefinitionResult))
    const provider = installAndGetProvider()

    await provider.provideDefinition(fakeModel(''), { lineNumber: 1, column: 1 })

    expect(message).not.toHaveBeenCalled()
  })

  it('有 problem → message 调一次,内容是 explain() 给的那句', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    const message = vi.fn()
    setCodeNavDeps({ message, pushJump: vi.fn(), open: vi.fn() })
    const res: LspDefinitionResult = { locations: [], asked: ['ts'], problems: [{ kind: 'globally-disabled' }] }
    stubDefinition(vi.fn().mockResolvedValue(res))
    const provider = installAndGetProvider()

    await provider.provideDefinition(fakeModel(''), { lineNumber: 1, column: 1 })

    expect(message).toHaveBeenCalledTimes(1)
    expect(message).toHaveBeenCalledWith(explain(res))
  })

  it('shouldSay:同一句话 10 秒内第二次回 false,到 10 秒整再回 true', () => {
    const now = 1_000_000
    expect(shouldSay('hello', now)).toBe(true)
    // 分辨力:9999ms 还在窗口里 —— 如果实现用 `<=` 判定(而不是 `<`),这里会错误地回 true。
    expect(shouldSay('hello', now + 9_999)).toBe(false)
    // 到 10_000ms 整,窗口已经过去 —— 如果实现用 `>` 而不是 `>=` 来判定"该放行",
    // 这里会错误地继续回 false。
    expect(shouldSay('hello', now + 10_000)).toBe(true)
  })

  it('两句不同的话互不影响(一句被压住不该连带压住另一句)', () => {
    const now = 2_000_000
    expect(shouldSay('a', now)).toBe(true)
    expect(shouldSay('a', now + 100)).toBe(false) // a 被压住
    // 分辨力:如果实现用一个全局时间戳(而不是按 word 分开记),这里 b 会被 a 连累回 false。
    expect(shouldSay('b', now + 100)).toBe(true)
  })
})

// ── D. opener(openCodeEditor) ────────────────────────────────────────────────

describe('openCodeEditor', () => {
  it('不是我们的 uri → 回 false,且 pushJump/open 一次都不调', () => {
    const pushJump = vi.fn()
    const open = vi.fn()
    setCodeNavDeps({ message: vi.fn(), pushJump, open })
    const opener = installAndGetOpener()

    const result = opener.openCodeEditor({}, { scheme: 'inmemory', authority: '', path: '/model/1' }, undefined)

    expect(result).toBe(false)
    expect(pushJump).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it('是我们的 uri → 回 true;order 数组证明 pushJump 在 open 之前', () => {
    const order: string[] = []
    const pushJump = vi.fn(() => order.push('pushJump'))
    const open = vi.fn(() => order.push('open'))
    setCodeNavDeps({ message: vi.fn(), pushJump, open })
    const opener = installAndGetOpener()

    const result = opener.openCodeEditor({}, { scheme: 'selena-code', authority: 'p1', path: '/src/b.ts' }, { lineNumber: 3, column: 1 })

    expect(result).toBe(true)
    // 分辨力:只断言"两个都被调了"是废断言 —— 顺序反了(先 open 后 pushJump)会让
    // ⌥, 跳回来跳到目的地自己身上,必须用顺序数组才抓得到。
    expect(order).toEqual(['pushJump', 'open'])
  })

  describe('selectionOrPosition 的行号取法', () => {
    it('IRange 形状(有 startLineNumber)时取它', () => {
      const open = vi.fn()
      setCodeNavDeps({ message: vi.fn(), pushJump: vi.fn(), open })
      const opener = installAndGetOpener()

      opener.openCodeEditor(
        {},
        { scheme: 'selena-code', authority: 'p1', path: '/src/b.ts' },
        { startLineNumber: 55, startColumn: 1, endLineNumber: 55, endColumn: 1 }
      )

      expect(open).toHaveBeenCalledWith('src/b.ts', 55, 'p1')
    })

    it('IPosition 形状(只有 lineNumber)时取它', () => {
      const open = vi.fn()
      setCodeNavDeps({ message: vi.fn(), pushJump: vi.fn(), open })
      const opener = installAndGetOpener()

      opener.openCodeEditor({}, { scheme: 'selena-code', authority: 'p1', path: '/src/b.ts' }, { lineNumber: 77, column: 1 })

      expect(open).toHaveBeenCalledWith('src/b.ts', 77, 'p1')
    })

    it('undefined → 落到 1', () => {
      const open = vi.fn()
      setCodeNavDeps({ message: vi.fn(), pushJump: vi.fn(), open })
      const opener = installAndGetOpener()

      opener.openCodeEditor({}, { scheme: 'selena-code', authority: 'p1', path: '/src/b.ts' }, undefined)

      expect(open).toHaveBeenCalledWith('src/b.ts', 1, 'p1')
    })
  })

  it('setCodeNavDeps(null)(口子还没放进来)→ 回 false', () => {
    setCodeNavDeps(null)
    const opener = installAndGetOpener()

    const result = opener.openCodeEditor({}, { scheme: 'selena-code', authority: 'p1', path: '/src/b.ts' }, undefined)

    // 分辨力:和"不是我们的 uri"那条(test 13)不同 —— 这里 uri 解得出来,但口子是 null,
    // 两条红的原因必须不一样,否则两条测的是同一件事。
    expect(result).toBe(false)
  })
})

// ── E. 装一次 / 卸载 ───────────────────────────────────────────────────────────

describe('installMonacoLspOnce —— 全局只装一次', () => {
  it('连叫两次,registerDefinitionProvider 只被调一次(模块级 installed 旗子跨用例不重置,这里用独立模块实例)', async () => {
    // `installed` 是 monaco-lsp.ts 的模块级变量,一旦被这个测试文件的任何一次
    // installMonacoLspOnce() 调用翻成 true 就回不去了 —— 所以这条用例必须拿一份
    // 全新的模块实例(resetModules + 动态 import),而不是用文件顶部静态 import 的那份
    // (它可能已经被别的用例碰过,或者会被后面的用例碰到)。
    vi.resetModules()
    mocks.registerDefinitionProvider.mockClear()
    const fresh = await import('./monaco-lsp')

    fresh.installMonacoLspOnce()
    fresh.installMonacoLspOnce()

    // 分辨力:装两遍的话这里会是 2 —— 表现正是文件头注释说的"peek 列表里每条定义出现两遍"。
    expect(mocks.registerDefinitionProvider).toHaveBeenCalledTimes(1)
  })
})

describe('installMonacoLsp —— 卸载', () => {
  it('回的卸载函数会 dispose 掉全部五个:definition/opener + P1 新加的 reference/documentSymbol/hover', () => {
    mocks.registerDefinitionProvider.mockClear()
    mocks.registerEditorOpener.mockClear()
    mocks.registerReferenceProvider.mockClear()
    mocks.registerDocumentSymbolProvider.mockClear()
    mocks.registerHoverProvider.mockClear()

    const dispose = installMonacoLsp()
    const providerDisposable = mocks.registerDefinitionProvider.mock.results.at(-1)!.value as { dispose: ReturnType<typeof vi.fn> }
    const openerDisposable = mocks.registerEditorOpener.mock.results.at(-1)!.value as { dispose: ReturnType<typeof vi.fn> }
    const referenceDisposable = mocks.registerReferenceProvider.mock.results.at(-1)!.value as { dispose: ReturnType<typeof vi.fn> }
    const documentSymbolDisposable = mocks.registerDocumentSymbolProvider.mock.results.at(-1)!.value as {
      dispose: ReturnType<typeof vi.fn>
    }
    const hoverDisposable = mocks.registerHoverProvider.mock.results.at(-1)!.value as { dispose: ReturnType<typeof vi.fn> }

    dispose()

    expect(providerDisposable.dispose).toHaveBeenCalledTimes(1)
    expect(openerDisposable.dispose).toHaveBeenCalledTimes(1)
    // 分辨力:三个新 provider 的 dispose 没被调过(比如 return 语句里忘了加这一行)时,
    // 上面两条老断言依然全绿 —— 必须单独断言这三个才抓得到"漏卸载其中一个"。
    expect(referenceDisposable.dispose).toHaveBeenCalledTimes(1)
    expect(documentSymbolDisposable.dispose).toHaveBeenCalledTimes(1)
    expect(hoverDisposable.dispose).toHaveBeenCalledTimes(1)
  })
})

// ── F. provideReferences ─────────────────────────────────────────────────────

describe('provideReferences', () => {
  it('没有登记过任何 site → 回空数组,不调 IPC', async () => {
    const referencesMock = vi.fn()
    stubLsp({ references: referencesMock })
    const provider = installAndGetReferenceProvider()

    const result = await provider.provideReferences(fakeModel(''), { lineNumber: 1, column: 1 }, { includeDeclaration: true }, liveToken())

    expect(result).toEqual([])
    expect(referencesMock).not.toHaveBeenCalled()
  })

  it('context.includeDeclaration 原样透传给 IPC', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    const referencesMock = vi.fn().mockResolvedValue({ references: [], asked: [], problems: [] })
    stubLsp({ references: referencesMock })
    const provider = installAndGetReferenceProvider()

    await provider.provideReferences(fakeModel('buf'), { lineNumber: 1, column: 1 }, { includeDeclaration: false }, liveToken())

    expect(referencesMock).toHaveBeenCalledWith(expect.objectContaining({ includeDeclaration: false }))
  })

  it('outside:true 的引用被滤掉;全是 outside 时回空数组', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      references: vi.fn().mockResolvedValue({
        references: [{ path: '/abs/outside/x.ts', line: 1, column: 1, serverId: 'ts', outside: true }],
        asked: ['ts'],
        problems: []
      })
    })
    const provider = installAndGetReferenceProvider()

    const result = await provider.provideReferences(fakeModel(''), { lineNumber: 1, column: 1 }, { includeDeclaration: true }, liveToken())

    expect(result).toEqual([])
  })

  it('truncated 有值 → console.warn 恰好一次,文案里带上 truncated 的数字', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      references: vi.fn().mockResolvedValue({
        references: [{ path: 'src/a.ts', line: 1, column: 1, serverId: 'ts' }],
        asked: ['ts'],
        problems: [],
        truncated: 530
      })
    })
    const provider = installAndGetReferenceProvider()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await provider.provideReferences(fakeModel(''), { lineNumber: 1, column: 1 }, { includeDeclaration: true }, liveToken())

    // 分辨力:不读 truncated 字段的实现这里不会调 console.warn,或者调了但文案里没有
    // 530 这个数字 —— 两种坏法这条断言都抓得到。
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]!.join(' ')).toContain('530')
    warn.mockRestore()
  })

  it('truncated 是 undefined(没截断)→ 不调 console.warn', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      references: vi.fn().mockResolvedValue({ references: [], asked: ['ts'], problems: [] })
    })
    const provider = installAndGetReferenceProvider()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await provider.provideReferences(fakeModel(''), { lineNumber: 1, column: 1 }, { includeDeclaration: true }, liveToken())

    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('token 在 IPC 回来之后已经 cancel → 回空数组(鼠标/光标早移开了,不把过期结果塞回去)', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      references: vi.fn().mockResolvedValue({
        references: [{ path: 'src/a.ts', line: 1, column: 1, serverId: 'ts' }],
        asked: ['ts'],
        problems: []
      })
    })
    const provider = installAndGetReferenceProvider()

    const result = await provider.provideReferences(
      fakeModel(''),
      { lineNumber: 1, column: 1 },
      { includeDeclaration: true },
      cancelledToken()
    )

    expect(result).toEqual([])
  })
})

// ── G. toMonacoSymbolKind / toDocumentSymbolTree / provideDocumentSymbols ────

describe('toMonacoSymbolKind —— LSP 1-based 转 Monaco 0-based,整体差 1', () => {
  it('LSP File=1 → Monaco File=0', () => {
    // 分辨力(全文件最关键的一条):把实现改成恒等函数 `k => k` 的话,这里会回 1 而不是 0,
    // 这条断言必须红。已手动验证:改成恒等后本条从绿变红,其余各条见下面两个用例。
    expect(toMonacoSymbolKind(1)).toBe(0)
  })

  it('LSP TypeParameter=26(上界)→ Monaco TypeParameter=25', () => {
    // 同样是"差 1"的分辨力,换一个远离下界的值,确认不是只在 1 这个特例上凑巧对了
    // (比如实现写成 `k === 1 ? 0 : k` 这种只处理了 File 的半成品,这条能抓到)。
    expect(toMonacoSymbolKind(26)).toBe(25)
  })

  it('越界值被夹到合法范围:≤0 夹到 File=0,>26 夹到 TypeParameter=25', () => {
    expect(toMonacoSymbolKind(0)).toBe(0)
    expect(toMonacoSymbolKind(-5)).toBe(0)
    expect(toMonacoSymbolKind(99)).toBe(25)
  })
})

describe('toDocumentSymbolTree —— 按 depth 折树', () => {
  it('depth 0/1/0 → 两个顶层节点,中间那个挂在第一个顶层节点的 children 下', () => {
    const tree = toDocumentSymbolTree([
      { name: 'ClassA', kind: 5, line: 1, column: 1, serverId: 'ts', depth: 0 },
      { name: 'methodA', kind: 6, line: 2, column: 3, serverId: 'ts', depth: 1 },
      { name: 'ClassB', kind: 5, line: 10, column: 1, serverId: 'ts', depth: 0 }
    ])

    expect(tree).toHaveLength(2)
    expect(tree[0]!.name).toBe('ClassA')
    expect(tree[0]!.children).toHaveLength(1)
    expect(tree[0]!.children![0]!.name).toBe('methodA')
    expect(tree[1]!.name).toBe('ClassB')
    // 分辨力:全摊平成顶层的实现(不折树)会让这里变成 3 个顶层、tree[0] 没有 children。
    expect(tree[1]!.children ?? []).toHaveLength(0)
  })

  it('depth 跳着来(0 → 2,中间没有 1)→ 仍然落到最近的、depth 更小的那个祖先下面', () => {
    const tree = toDocumentSymbolTree([
      { name: 'Namespace', kind: 2, line: 1, column: 1, serverId: 'ts', depth: 0 },
      { name: 'deepFn', kind: 11, line: 5, column: 1, serverId: 'ts', depth: 2 }
    ])

    expect(tree).toHaveLength(1)
    expect(tree[0]!.children).toHaveLength(1)
    expect(tree[0]!.children![0]!.name).toBe('deepFn')
  })

  it('range 和 selectionRange 是同一个点造的退化范围(起止相同)—— 这是明确的降级,不是 bug', () => {
    const [node] = toDocumentSymbolTree([{ name: 'f', kind: 11, line: 7, column: 4, serverId: 'ts', depth: 0 }])

    const expected = { startLineNumber: 7, startColumn: 4, endLineNumber: 7, endColumn: 4 }
    expect(node!.range).toEqual(expected)
    expect(node!.selectionRange).toEqual(expected)
  })

  it('container 原样写进 containerName', () => {
    const [node] = toDocumentSymbolTree([
      { name: 'f', kind: 11, line: 1, column: 1, serverId: 'ts', depth: 0, container: 'ClassA' }
    ])

    expect(node!.containerName).toBe('ClassA')
  })
})

describe('provideDocumentSymbols', () => {
  it('没有登记过任何 site → 回空数组,不调 IPC', async () => {
    const symbolsMock = vi.fn()
    stubLsp({ symbols: symbolsMock })
    const provider = installAndGetDocumentSymbolProvider()

    const result = await provider.provideDocumentSymbols(fakeModel(''), liveToken())

    expect(result).toEqual([])
    expect(symbolsMock).not.toHaveBeenCalled()
  })

  it('送给 IPC 的 text 是 model.getValue(),没有 line/column(symbols 问的是整份文件)', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    const symbolsMock = vi.fn().mockResolvedValue({ symbols: [], asked: [], problems: [] })
    stubLsp({ symbols: symbolsMock })
    const provider = installAndGetDocumentSymbolProvider()

    await provider.provideDocumentSymbols(fakeModel('文件内容'), liveToken())

    expect(symbolsMock).toHaveBeenCalledWith({ path: 'src/a.ts', text: '文件内容', projectId: 'p1' })
  })

  it('IPC 回来的 symbol.kind 经过 toMonacoSymbolKind 转换(端到端再验一遍差 1)', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      symbols: vi.fn().mockResolvedValue({
        symbols: [{ name: 'f', kind: 12 /* LSP Variable */, line: 1, column: 1, serverId: 'ts', depth: 0 }],
        asked: ['ts'],
        problems: []
      })
    })
    const provider = installAndGetDocumentSymbolProvider()

    const result = await provider.provideDocumentSymbols(fakeModel(''), liveToken())

    // LSP Variable=12 → Monaco Variable=11。分辨力同上:恒等实现这里会是 12。
    expect(result[0].kind).toBe(11)
  })

  it('token 已 cancel → 回空数组', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      symbols: vi.fn().mockResolvedValue({
        symbols: [{ name: 'f', kind: 1, line: 1, column: 1, serverId: 'ts', depth: 0 }],
        asked: ['ts'],
        problems: []
      })
    })
    const provider = installAndGetDocumentSymbolProvider()

    const result = await provider.provideDocumentSymbols(fakeModel(''), cancelledToken())

    expect(result).toEqual([])
  })
})

// ── H. provideHover ───────────────────────────────────────────────────────────

describe('provideHover', () => {
  it('没有登记过任何 site → 回 undefined,不调 IPC', async () => {
    const hoverMock = vi.fn()
    stubLsp({ hover: hoverMock })
    const provider = installAndGetHoverProvider()

    const result = await provider.provideHover(fakeModel(''), { lineNumber: 1, column: 1 }, liveToken())

    expect(result).toBeUndefined()
    expect(hoverMock).not.toHaveBeenCalled()
  })

  it('多个 server 各给一段 → contents 是各自一项,不拼接成一段', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      hover: vi.fn().mockResolvedValue({
        hovers: [
          { markdown: 'ts server 说:这是个函数', serverId: 'ts' },
          { markdown: 'eslint server 说:这里有个 lint 规则', serverId: 'eslint' }
        ],
        asked: ['ts', 'eslint'],
        problems: []
      })
    })
    const provider = installAndGetHoverProvider()

    const result = await provider.provideHover(fakeModel(''), { lineNumber: 1, column: 1 }, liveToken())

    // 分辨力:拼接成一段的实现这里 contents.length 会是 1,且内容里两句话挤在同一个
    // value 字符串里;这条断言按"每个 server 一项"的形状逐项核对,拼接会红在 length 上。
    expect(result.contents).toEqual([{ value: 'ts server 说:这是个函数' }, { value: 'eslint server 说:这里有个 lint 规则' }])
  })

  it('hovers 为空数组 → 回 undefined(没什么可显示)', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({ hover: vi.fn().mockResolvedValue({ hovers: [], asked: ['ts'], problems: [] }) })
    const provider = installAndGetHoverProvider()

    const result = await provider.provideHover(fakeModel(''), { lineNumber: 1, column: 1 }, liveToken())

    expect(result).toBeUndefined()
  })

  it('有 problems → 不调 codeNavDeps().message(不许上屏),只 console.debug', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    const message = vi.fn()
    setCodeNavDeps({ message, pushJump: vi.fn(), open: vi.fn() })
    stubLsp({
      hover: vi.fn().mockResolvedValue({
        hovers: [],
        asked: ['ts'],
        problems: [{ kind: 'spawn-failed', serverId: 'ts', exitCode: 1, stderr: 'boom' }]
      })
    })
    const provider = installAndGetHoverProvider()
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})

    await provider.provideHover(fakeModel(''), { lineNumber: 1, column: 1 }, liveToken())

    // 分辨力:如果实现误把 hover 的 problems 也走 say()/message() 那条路(抄 definition
    // provider 抄错了地方),这条会抓到 —— message 一次都不该被调。
    expect(message).not.toHaveBeenCalled()
    expect(debug).toHaveBeenCalled()
    debug.mockRestore()
  })

  it('token 已 cancel → 回 undefined(即便 server 真的给了 hover 内容)', async () => {
    registerCodeNavSite(() => site({ path: 'src/a.ts', projectId: 'p1' }))
    stubLsp({
      hover: vi.fn().mockResolvedValue({
        hovers: [{ markdown: '还有内容', serverId: 'ts' }],
        asked: ['ts'],
        problems: []
      })
    })
    const provider = installAndGetHoverProvider()

    const result = await provider.provideHover(fakeModel(''), { lineNumber: 1, column: 1 }, cancelledToken())

    expect(result).toBeUndefined()
  })
})
