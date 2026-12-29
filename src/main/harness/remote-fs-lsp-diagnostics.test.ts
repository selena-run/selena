// 远程诊断三条 op 的回包 coerce(`lsp.diagnostics` / `lsp.docSync` / `lsp.docClose`)。
//
// 这三个函数(`lspDiagnosticsOf`/`lspDocSync`/`lspDocClose`)没导出,所以和 remote-fs.test.ts
// 同一条路进:mock 掉 `./registry` 的 `remoteRpc`,走 `remoteFs`/`remoteFsTry` 看**出口**。
//
// 这几条的共同点:**错的实现不报错**。severity 兜个默认值、坐标缺一个按 0 办、`items: null`
// 兜成 `[]` —— 屏幕上只是红线颜色不对、画在文件开头、或者每 1.2s 闪一次。所以每条用例注释里
// 写明了它拿来分辨的是哪一种错误实现。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeRpcRequest, NodeRpcResponse } from '../harness-fs'

let reply: NodeRpcResponse | null = null
vi.mock('./registry', () => ({
  remoteRpc: async () => reply
}))

const { remoteFs, remoteFsTry } = await import('./remote-fs')

const ok = (value: unknown): void => {
  reply = { ok: true, value } as NodeRpcResponse
}

let errors: string[] = []
beforeEach(() => {
  reply = null
  errors = []
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(' '))
  })
})
afterEach(() => {
  vi.restoreAllMocks()
})

const goodDiag = {
  line: 3,
  column: 5,
  endLine: 3,
  endColumn: 9,
  severity: 'warning',
  message: '变量没用到',
  code: '6133',
  source: 'ts'
}

const diagnostics = (since?: number): Promise<unknown> =>
  remoteFs('h', { op: 'lsp.diagnostics', root: '/w', since } as Extract<NodeRpcRequest, { op: 'lsp.diagnostics' }>)

describe('lsp.symbols 的回包 —— 函数从哪儿到哪儿(⌃⌥A / ⌃⌥E 靠它)', () => {
  const sym = { name: 'foo', kind: 12, line: 3, column: 10, serverId: 'ts', depth: 0 }
  const range = { startLine: 3, startColumn: 1, endLine: 9, endColumn: 2 }
  const symbols = async (one: unknown): Promise<unknown> => {
    ok({ asked: ['ts'], problems: [], symbols: [one] })
    return remoteFs('h', { op: 'lsp.symbols', root: '/w', path: 'a.ts' } as Extract<NodeRpcRequest, { op: 'lsp.symbols' }>)
  }

  it('给了就原样过', async () => {
    expect(await symbols({ ...sym, range })).toMatchObject({ symbols: [{ ...sym, range }] })
  })

  it('★ 旧版本的节点不给:符号照收,不补一个假的', async () => {
    const { symbols: got } = (await symbols(sym)) as { symbols: object[] }
    expect(got).toEqual([sym])
  })

  it('★ 给了但缺一个坐标:整条不收 —— 当 0 用的话会跳到文件开头', async () => {
    const got = await symbols({ ...sym, range: { ...range, endLine: undefined } })
    expect(got).not.toMatchObject({ symbols: [sym] })
  })
})

describe('lsp.diagnostics 的回包 —— 外层', () => {
  it('形状对就逐字段原样过', async () => {
    ok({ rev: 4, items: [{ path: 'a.ts', serverId: 'ts', items: [goodDiag] }] })
    expect(await diagnostics()).toEqual({ rev: 4, items: [{ path: 'a.ts', serverId: 'ts', items: [goodDiag] }] })
  })

  it('★★ items: null 原样传到下游 —— 不许被兜成 []', async () => {
    ok({ rev: 4, items: null })
    // 分辨力:兜成 `[]` 的实现 toEqual 会红 —— 表现是每 1.2s 把全屏红线清一次再画回来。
    expect(await diagnostics(4)).toEqual({ rev: 4, items: null })
    // 严格:是 null 本身,不是别的"假值"
    expect(((await diagnostics(4)) as { items: unknown }).items).toBeNull()
  })

  it('★★ items: [] 原样传到下游 —— 不许被兜成 null(「全部清掉」≠「没变化」)', async () => {
    ok({ rev: 5, items: [] })
    // 分辨力:把空数组当成 null 的实现(`items.length ? items : null`)会让修好的错误永远留在屏幕上。
    expect(await diagnostics(4)).toEqual({ rev: 5, items: [] })
  })

  it('某一行 items: [](「这个 server 认为这个文件干净了」)要留着,不被滤掉', async () => {
    ok({ rev: 5, items: [{ path: 'a.ts', serverId: 'ts', items: [] }] })
    expect(await diagnostics()).toEqual({ rev: 5, items: [{ path: 'a.ts', serverId: 'ts', items: [] }] })
  })

  it.each([
    ['rev 缺席', { items: null }],
    ['rev 不是数', { rev: '4', items: null }],
    ['rev 是 NaN', { rev: Number.NaN, items: null }],
    ['items 是对象不是数组', { rev: 4, items: {} }],
    ['items 是字符串', { rev: 4, items: 'x' }],
    // ★ 缺席 ≠ null。`items: null` 是一句有分量的话(「别动屏幕」),把"压根没这个字段"
    //   也翻译成它,一个坏回包就被读成「没变化」—— 红线停在旧位置上再也不更新,一声不吭。
    //   判废至少会掉进下面那条日志,而且 1.2s 后就会重问。
    ['items 缺席(不是显式 null)', { rev: 4 }]
  ])('外层形状不对(%s)⇒ 整包判废,并且喊出来', async (_n, v) => {
    ok(v)
    const r = await remoteFsTry('h', { op: 'lsp.diagnostics', root: '/w' })
    expect(r).toEqual({ ok: false, failure: { kind: 'malformed' } })
    expect(errors.join('\n')).toContain('形状不对')
  })

  it.each([null, 'x', 42, []])('整个回包不是对象(%j)⇒ 判废', async (v) => {
    ok(v)
    expect(await diagnostics()).toBeNull()
  })
})

describe('lsp.diagnostics 的回包 —— 一行', () => {
  it('★ path/serverId 不是字符串、items 不是数组 ⇒ 丢掉那一行,别的行留着', async () => {
    ok({
      rev: 1,
      items: [
        { path: 1, serverId: 'ts', items: [goodDiag] },
        { path: 'a.ts', serverId: null, items: [goodDiag] },
        { path: 'b.ts', serverId: 'ts', items: 'oops' },
        null,
        'str',
        { path: 'ok.ts', serverId: 'ts', items: [goodDiag] }
      ]
    })
    expect(await diagnostics()).toEqual({ rev: 1, items: [{ path: 'ok.ts', serverId: 'ts', items: [goodDiag] }] })
  })
})

describe('lsp.diagnostics 的回包 —— 一条诊断', () => {
  const one = async (d: unknown): Promise<unknown[]> => {
    ok({ rev: 1, items: [{ path: 'a.ts', serverId: 'ts', items: [d] }] })
    const r = (await diagnostics()) as { items: Array<{ items: unknown[] }> }
    return r.items[0]!.items
  }

  it.each(['error', 'warning', 'info', 'hint'])('severity=%s 白名单内 ⇒ 原样过', async (severity) => {
    expect(await one({ ...goodDiag, severity })).toEqual([{ ...goodDiag, severity }])
  })

  it.each([
    ['LSP 的数字 1', 1],
    ['Monaco 的数字 8', 8],
    ['大写', 'Error'],
    ['自然语言', 'fatal'],
    ['空串', ''],
    ['缺席', undefined],
    ['null', null]
  ])('★★ severity 不在白名单(%s)⇒ 丢掉这一条,不兜默认值', async (_n, severity) => {
    // 分辨力:写成"是字符串就行"会放过 'fatal'/'Error'/'';兜 'error' 会留下一条被画成错误的提示,
    // 兜 'hint' 会留下一条被画成提示的错误 —— 三者都让这里的结果不是 []。
    expect(await one({ ...goodDiag, severity })).toEqual([])
  })

  it.each(['line', 'column', 'endLine', 'endColumn'])('★★ 坐标 %s 缺席 ⇒ 丢掉这一条,不按 0 办', async (k) => {
    const bad: Record<string, unknown> = { ...goodDiag }
    delete bad[k]
    expect(await one(bad)).toEqual([])
  })

  it.each(['line', 'column', 'endLine', 'endColumn'])('坐标 %s 是字符串/NaN ⇒ 同样丢掉', async (k) => {
    expect(await one({ ...goodDiag, [k]: '3' })).toEqual([])
    expect(await one({ ...goodDiag, [k]: Number.NaN })).toEqual([])
  })

  it('message 缺席/不是字符串 ⇒ 丢掉', async () => {
    expect(await one({ ...goodDiag, message: undefined })).toEqual([])
    expect(await one({ ...goodDiag, message: 42 })).toEqual([])
  })

  it('code/source 的 null 和缺席是合法值(= 没有规则号/没有来源);不是 null 就必须是字符串', async () => {
    const { code: _c, source: _s, ...bare } = goodDiag
    expect(await one(bare)).toEqual([{ ...bare, code: null, source: null }])
    expect(await one({ ...goodDiag, code: null, source: null })).toEqual([{ ...goodDiag, code: null, source: null }])
    // eslint 的规则号有时是数字;这一档认的是字符串 —— 数字不被悄悄转成串,而是丢掉那一条
    expect(await one({ ...goodDiag, code: 6133 })).toEqual([])
    expect(await one({ ...goodDiag, source: 7 })).toEqual([])
  })

  it('★ 一包里一条坏的不作废整包:好的留着,顺序不变', async () => {
    ok({
      rev: 1,
      items: [
        {
          path: 'a.ts',
          serverId: 'ts',
          items: [
            { ...goodDiag, message: '第一条' },
            { ...goodDiag, severity: 'fatal', message: '坏的' },
            null,
            { ...goodDiag, message: '第三条' }
          ]
        },
        { path: 'b.ts', serverId: 'ts', items: [goodDiag] }
      ]
    })
    const r = (await diagnostics()) as { rev: number; items: Array<{ path: string; items: Array<{ message: string }> }> }
    expect(r).not.toBeNull()
    expect(r.items.map((x) => x.path)).toEqual(['a.ts', 'b.ts'])
    expect(r.items[0]!.items.map((x) => x.message)).toEqual(['第一条', '第三条'])
  })

  it('一行里每条都坏 ⇒ 这一行仍然在(items: []),它是「干净了」的唯一说法,不能连行一起丢', async () => {
    ok({ rev: 1, items: [{ path: 'a.ts', serverId: 'ts', items: [{ ...goodDiag, severity: 'fatal' }] }] })
    expect(await diagnostics()).toEqual({ rev: 1, items: [{ path: 'a.ts', serverId: 'ts', items: [] }] })
  })

  it('多余字段不会被带过线(只拷白名单字段)', async () => {
    const r = await one({ ...goodDiag, evil: 'x', data: { a: 1 } })
    expect(r).toEqual([goodDiag])
  })
})

describe('lsp.docSync / lsp.docClose 的回包', () => {
  const docSync = (): Promise<unknown> =>
    remoteFs('h', { op: 'lsp.docSync', root: '/w', path: 'a.ts', text: 't', version: 1, gates: {} })
  const docClose = (): Promise<unknown> => remoteFs('h', { op: 'lsp.docClose', root: '/w', path: 'a.ts' })

  it('docSync:synced 必须是布尔;noSpec 缺席是常态,有就必须是字符串', async () => {
    ok({ synced: true })
    expect(await docSync()).toEqual({ synced: true })
    ok({ synced: false, noSpec: '.zzz' })
    expect(await docSync()).toEqual({ synced: false, noSpec: '.zzz' })
    // 分辨力:`noSpec` 被写成无条件透传的话,非字符串的值会过线;写成"synced 缺席按 false"
    // 会把坏回包说成"这个后缀没有语言服务"。
    ok({ synced: true, noSpec: 7 })
    expect(await docSync()).toEqual({ synced: true })
    ok({})
    expect(await docSync()).toBeNull()
    ok({ synced: 'yes' })
    expect(await docSync()).toBeNull()
    ok(null)
    expect(await docSync()).toBeNull()
  })

  it('docClose:closed 必须是布尔,别的 ⇒ 判废', async () => {
    ok({ closed: true })
    expect(await docClose()).toEqual({ closed: true })
    ok({ closed: false })
    expect(await docClose()).toEqual({ closed: false })
    ok({})
    expect(await docClose()).toBeNull()
    ok({ closed: 1 })
    expect(await docClose()).toBeNull()
  })

  it('docSync/docClose 的 null 不在 NULLABLE 里 ⇒ 要喊出来(和 diagnostics 同一条)', async () => {
    ok(null)
    expect(await docSync()).toBeNull()
    expect(errors.join('\n')).toContain('lsp.docSync')
    expect(errors.join('\n')).toContain('形状不对')
  })
})
