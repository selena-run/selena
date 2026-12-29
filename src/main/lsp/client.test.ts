// client + transport + protocol 的**端到端**测试:起一个真进程、说真协议。
//
// 为什么不 mock transport:`protocol.test.ts` 已经把分帧和 id 配对单独验透了,这里要验的
// 恰恰是**三层接起来之后**那些单独看都对、接起来才错的东西 —— spawn 的 env/cwd、握手的
// 时序、didOpen 发没发、1-based↔0-based 转换、以及进程没了之后在途请求的下场。
// 把 transport 换成假的,这些就一条都验不到了。
//
// 假 server 是一个临时目录里的 .mjs,行为由 argv 决定。它说的是真 LSP 线格式,
// 所以这条链路上任何一环写错了这里都会红。

import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LspClient, LspStartError, LspDeadError, DEFAULT_HOVER_TIMEOUT_MS } from './client'
import type { LspServerSpec } from '../../shared/lsp'

const SPEC: LspServerSpec = {
  id: 'fake',
  name: '假 server',
  languages: ['typescript'],
  fileMatch: ['.ts'],
  rootMarkers: ['tsconfig.json'],
  command: { argv: ['node'] }
}

/**
 * 假 server 的源码。`mode` 决定它怎么作妖:
 *   normal           —— 正常握手,definition 回单个 Location
 *   array            —— definition 回 Location[]
 *   link             —— definition 回 LocationLink[](带 targetSelectionRange)
 *   null             —— definition 回 null(= 这里没有定义)
 *   custom-scheme    —— definition 回一个非 file:// 的 uri
 *   no-handshake     —— 收到 initialize 装死(验握手超时)
 *   reject-handshake —— initialize 回一条 JSON-RPC error(验「被拒」≠「超时」)
 *   crash            —— 握手完成后立刻退出(验崩溃)
 *   reverse          —— 握手后反向请求我们一次(验 onRequest 不回会卡死那条)
 *   caps             —— initialize 回四个 provider 能力位,true/false/对象三种都占一个
 *   refs-single      —— references 回单个对象(不是数组)
 *   (其它模式下 references 默认回两条 Location[])
 *   symbols-flat     —— documentSymbol 回扁平 SymbolInformation[]
 *   (其它模式下 documentSymbol 默认回层级 DocumentSymbol[],两层嵌套)
 *   hover-string / hover-markedstring / hover-markdown / hover-plaintext /
 *   hover-array / hover-empty / hover-no-reply —— hover 的各种 contents 形状
 *
 * 它还会把**收到的每一条消息的 method** 按顺序写进 `<dir>/log.txt`,
 * 测试据此断言 didOpen / didChange 到底发了没有、发了几次。`references` 请求额外
 * 多写一行 `refs-context:<json>`,把 `context.includeDeclaration` 原样记下来,
 * 用来验证它真的被塞进了 params,而不是被吞掉或写死。
 */
const FAKE_SERVER = `
import { appendFileSync } from 'node:fs'
const mode = process.argv[2]
const logPath = process.argv[3]
let buf = Buffer.alloc(0)
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(\`Content-Length: \${body.length}\\r\\n\\r\\n\`)
  process.stdout.write(body)
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  for (;;) {
    const sep = buf.indexOf('\\r\\n\\r\\n')
    if (sep < 0) return
    const head = buf.slice(0, sep).toString('utf8')
    const m = /content-length:\\s*(\\d+)/i.exec(head)
    if (!m) return
    const len = Number(m[1])
    const start = sep + 4
    if (buf.length < start + len) return
    const msg = JSON.parse(buf.slice(start, start + len).toString('utf8'))
    buf = buf.slice(start + len)
    appendFileSync(logPath, (msg.method ?? '?') + '\\n')
    handle(msg)
  }
})
function handle(msg) {
  if (msg.method === 'initialize') {
    if (mode === 'no-handshake') return
    if (mode === 'reject-handshake') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: "Cannot read properties of null (reading 'isNeovim')" } })
      return
    }
    let capabilities = { definitionProvider: true }
    if (mode === 'caps') {
      capabilities = {
        definitionProvider: true,
        referencesProvider: true,
        documentSymbolProvider: false,
        hoverProvider: { workDoneProgress: true },
        // prepareProvider:true ⇒ 两个能力位都该是 true(§5 独立性的"都有"那一端)。
        renameProvider: { prepareProvider: true }
      }
    } else if (mode === 'caps-rename-bool') {
      // 现实里**最常见**的那种:renameProvider 是光秃秃的 true,没有 prepareProvider。
      // 能改名,但答不了"这儿能不能改"这一问 —— 两个能力位必须独立判断。
      capabilities = { renameProvider: true }
    } else if (mode === 'caps-rename-object-no-prepare') {
      // 对象形式但没有 prepareProvider:true ⇒ 同上,hasRenameProvider 该是 true、
      // hasPrepareRenameProvider 该是 false。
      capabilities = { renameProvider: { workDoneProgress: true } }
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities } })
    return
  }
  if (msg.method === 'initialized') {
    if (mode === 'crash') process.exit(3)
    if (mode === 'reverse') send({ jsonrpc: '2.0', id: 9001, method: 'window/workDoneProgress/create', params: {} })
    return
  }
  if (msg.method === 'textDocument/definition') {
    // LSP 全程 0-based。回第 4 行第 6 列 ⇒ 我们这边应该读成第 5 行第 7 列。
    const r = { start: { line: 4, character: 6 }, end: { line: 4, character: 9 } }
    const uri = 'file:///tmp/target.ts'
    let result = { uri, range: r }
    if (mode === 'array') result = [{ uri, range: r }, { uri: 'file:///tmp/other.ts', range: r }]
    else if (mode === 'link')
      result = [{
        targetUri: uri,
        // 整个定义范围是第 1 行,符号名在第 4 行。开了 linkSupport 就该取后者。
        targetRange: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } },
        targetSelectionRange: r
      }]
    else if (mode === 'null') result = null
    else if (mode === 'custom-scheme') result = { uri: 'sourcekit-lsp://decompiled/Foo.swift', range: r }
    send({ jsonrpc: '2.0', id: msg.id, result })
    return
  }
  if (msg.method === 'textDocument/references') {
    appendFileSync(logPath, 'refs-context:' + JSON.stringify(msg.params.context) + '\\n')
    const loc1 = {
      uri: 'file:///tmp/ref1.ts',
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } }
    }
    const loc2 = {
      uri: 'file:///tmp/ref2.ts',
      range: { start: { line: 9, character: 0 }, end: { line: 9, character: 3 } }
    }
    const result = mode === 'refs-single' ? loc1 : [loc1, loc2]
    send({ jsonrpc: '2.0', id: msg.id, result })
    return
  }
  if (msg.method === 'textDocument/documentSymbol') {
    let result
    if (mode === 'symbols-flat') {
      result = [
        {
          name: 'Foo',
          kind: 5,
          location: {
            uri: 'file:///tmp/a.ts',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }
          }
        },
        {
          name: 'bar',
          kind: 6,
          containerName: 'Foo',
          location: {
            uri: 'file:///tmp/a.ts',
            range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } }
          }
        }
      ]
    } else {
      // 层级形状,两层嵌套:Outer(类) > inner(方法) > local(局部变量)。
      result = [
        {
          name: 'Outer',
          kind: 5,
          range: { start: { line: 0, character: 0 }, end: { line: 10, character: 0 } },
          selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
          children: [
            {
              name: 'inner',
              kind: 6,
              range: { start: { line: 1, character: 2 }, end: { line: 5, character: 2 } },
              selectionRange: { start: { line: 1, character: 4 }, end: { line: 1, character: 9 } },
              children: [
                {
                  name: 'local',
                  kind: 13,
                  range: { start: { line: 2, character: 4 }, end: { line: 2, character: 10 } },
                  selectionRange: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } }
                }
              ]
            }
          ]
        }
      ]
    }
    send({ jsonrpc: '2.0', id: msg.id, result })
    return
  }
  if (msg.method === 'textDocument/hover') {
    if (mode === 'hover-no-reply') return // 验超时:故意不回
    let result
    if (mode === 'hover-string') result = { contents: '纯字符串说明' }
    else if (mode === 'hover-markedstring') result = { contents: { language: 'ts', value: 'const x = 1' } }
    else if (mode === 'hover-markdown') result = { contents: { kind: 'markdown', value: '**bold**' } }
    else if (mode === 'hover-plaintext') result = { contents: { kind: 'plaintext', value: 'a*b*c' } }
    else if (mode === 'hover-array')
      result = { contents: ['第一段', { language: 'ts', value: 'code()' }] }
    else if (mode === 'hover-empty') result = { contents: '' }
    else result = { contents: 'default hover' }
    send({ jsonrpc: '2.0', id: msg.id, result })
    return
  }
  if (msg.method === 'textDocument/prepareRename') {
    // 四种形状,见 client.ts normalizePrepareRename 的注释:
    //   ① 光秃秃 Range  ② {range,placeholder}  ③ {defaultBehavior}  ④ null
    let result = null
    if (mode === 'prepare-range-only') {
      result = { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } }
    } else if (mode === 'prepare-range-placeholder') {
      result = {
        range: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } },
        placeholder: 'foo'
      }
    } else if (mode === 'prepare-default-behavior') {
      // ⚠️ 陷阱本体:defaultBehavior:false 依然是"能改",**不是**"不能改"。
      result = { defaultBehavior: false }
    } else if (mode === 'prepare-null') {
      result = null // ④ —— 唯一真正的"不能改"
    }
    send({ jsonrpc: '2.0', id: msg.id, result })
    return
  }
  if (msg.method === 'textDocument/rename') {
    let result = null
    if (mode === 'rename-changes') {
      // 老装法:changes
      result = {
        changes: {
          'file:///tmp/a.ts': [
            { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' }
          ]
        }
      }
    } else if (mode === 'rename-documentchanges') {
      // 新装法:documentChanges
      result = {
        documentChanges: [
          {
            textDocument: { uri: 'file:///tmp/a.ts', version: 1 },
            edits: [
              { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' }
            ]
          }
        ]
      }
    } else if (mode === 'rename-both') {
      // 两样都给:规范要求只认 documentChanges,changes 里这条**不该出现**在结果里。
      result = {
        changes: {
          'file:///tmp/wrong.ts': [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
              newText: 'SHOULD_NOT_APPEAR'
            }
          ]
        },
        documentChanges: [
          {
            textDocument: { uri: 'file:///tmp/right.ts', version: 1 },
            edits: [
              { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' }
            ]
          }
        ]
      }
    } else if (mode === 'rename-fileops') {
      // 两件文件级操作夹着一条真 edit —— 文件级操作只数个数,不执行。
      result = {
        documentChanges: [
          { kind: 'rename', oldUri: 'file:///tmp/a.ts', newUri: 'file:///tmp/a2.ts' },
          {
            textDocument: { uri: 'file:///tmp/a.ts', version: 1 },
            edits: [
              { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'bar' }
            ]
          },
          { kind: 'delete', uri: 'file:///tmp/old.ts' }
        ]
      }
    } else if (mode === 'rename-sort') {
      // a.ts 两处(line1/line4,0-based)+ b.ts 一处。排序规则:不同文件按路径升序,
      // 同一文件内按行**降序**。
      result = {
        documentChanges: [
          {
            textDocument: { uri: 'file:///tmp/b.ts', version: 1 },
            edits: [
              { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'B' }
            ]
          },
          {
            textDocument: { uri: 'file:///tmp/a.ts', version: 1 },
            edits: [
              { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } }, newText: 'A2' },
              { range: { start: { line: 4, character: 0 }, end: { line: 4, character: 1 } }, newText: 'A5' }
            ]
          }
        ]
      }
    }
    send({ jsonrpc: '2.0', id: msg.id, result })
    return
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null })
    return
  }
  if (msg.method === 'exit') process.exit(0)
}
`

let dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })))
  dirs = []
})

async function startFake(
  mode: string,
  opts: { handshakeTimeoutMs?: number; onExit?: LspClientOptionsOnExit } = {}
): Promise<{ client: LspClient; dir: string; logPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'lsp-client-'))
  dirs.push(dir)
  const serverPath = join(dir, 'fake-server.mjs')
  const logPath = join(dir, 'log.txt')
  await writeFile(serverPath, FAKE_SERVER, 'utf8')
  await writeFile(logPath, '', 'utf8')
  const client = await LspClient.start({
    spec: SPEC,
    argv: [process.execPath, serverPath, mode, logPath],
    root: dir,
    handshakeTimeoutMs: opts.handshakeTimeoutMs ?? 10_000,
    requestTimeoutMs: 5_000,
    onExit: opts.onExit
  })
  return { client, dir, logPath }
}

type LspClientOptionsOnExit = (info: {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
}) => void

async function readLog(p: string): Promise<string[]> {
  const { readFile } = await import('node:fs/promises')
  return (await readFile(p, 'utf8')).split('\n').filter(Boolean)
}

describe('LspClient 握手', () => {
  it('握完手就能用,能力位和冷启动耗时都拿得到', async () => {
    const { client, logPath } = await startFake('normal')
    expect(client.alive).toBe(true)
    expect(client.hasDefinitionProvider).toBe(true)
    expect(client.startupMs).toBeGreaterThan(0)
    // initialized 是**通知**,必须发 —— 不发的话有的 server 永远不进入工作状态。
    // 通知没有回执:start() 发完就返回,假 server 那边可能还没读到、没写日志 —— 要轮询,不能读一次。
    // (12-21 全量跑实测红过一次:读到 ['initialize']。下面文档同步那条不用,它前面有个请求的回包压着顺序。)
    await vi.waitFor(async () => expect(await readLog(logPath)).toEqual(['initialize', 'initialized']))
    await client.dispose()
  })

  it('server 不回 initialize ⇒ handshake-timeout,而不是一直挂着', async () => {
    await expect(startFake('no-handshake', { handshakeTimeoutMs: 400 })).rejects.toSatisfy(
      (e: unknown) => e instanceof LspStartError && e.reason === 'handshake-timeout'
    )
  })

  it('server 明确拒绝 initialize ⇒ handshake-rejected,原话原样带出来(不能报成超时)', async () => {
    let caught: LspStartError | null = null
    try {
      // 超时给得很宽:要是实现把"被拒"也走成超时那条路,这里会**等满 5 秒**才红 ——
      // 慢本身就是症状。真被当成拒绝的话毫秒级就回来了。
      await startFake('reject-handshake', { handshakeTimeoutMs: 5_000 })
    } catch (e) {
      caught = e as LspStartError
    }
    expect(caught).toBeInstanceOf(LspStartError)
    // 分辨力一:2026-10-22 之前的实现在这里报的是 `handshake-timeout`(进程还活着 ⇒ 通吃),
    // 于是屏幕上那句话是「0 秒内没回话」,让人去查机器性能。
    expect(caught?.reason).toBe('handshake-rejected')
    expect(caught?.reason).not.toBe('handshake-timeout')
    // 分辨力二:server 自己说的那句话必须完整留在手上 —— 整条链上只有它知道真原因。
    //    (真实案例:vim-language-server 的 isNeovim。)
    expect(caught?.rejected).toEqual({
      code: -32603,
      message: "Cannot read properties of null (reading 'isNeovim')"
    })
    // 耗时记的是真实耗时,不是超时上限 —— 写成 timeout 的话这里会是 5000。
    expect(caught?.ms).toBeLessThan(5_000)
  })

  it('命令根本不存在 ⇒ spawn-failed,而且 stderr 里带得上原因', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lsp-client-'))
    dirs.push(dir)
    let caught: LspStartError | null = null
    try {
      await LspClient.start({
        spec: SPEC,
        argv: [join(dir, '不存在的东西')],
        root: dir,
        handshakeTimeoutMs: 2_000
      })
    } catch (e) {
      caught = e as LspStartError
    }
    expect(caught?.reason).toBe('spawn-failed')
    // §11:「server 起不来」那一行要的是退出码 + stderr。stderr 空着等于没告诉用户原因。
    expect(caught?.stderr).toMatch(/ENOENT|不存在的东西/)
  })
})

describe('LspClient definition 的三种返回形态', () => {
  it('单个 Location —— 0-based 要翻成 1-based', async () => {
    const { client } = await startFake('normal')
    const locs = await client.definition({
      absPath: '/tmp/a.ts',
      line: 1,
      column: 1,
      text: 'x',
      languageId: 'typescript'
    })
    // server 回的是 line:4/character:6(0-based),我们对外必须是 5/7。
    expect(locs).toEqual([{ absPath: '/tmp/target.ts', line: 5, column: 7 }])
    await client.dispose()
  })

  it('Location[] —— 多条都要', async () => {
    const { client } = await startFake('array')
    const locs = await client.definition({
      absPath: '/tmp/a.ts',
      line: 1,
      column: 1,
      text: 'x',
      languageId: 'typescript'
    })
    expect(locs.map((l) => l.absPath)).toEqual(['/tmp/target.ts', '/tmp/other.ts'])
    await client.dispose()
  })

  it('LocationLink[] —— 取 targetSelectionRange(符号名),不是 targetRange(整个定义)', async () => {
    const { client } = await startFake('link')
    const locs = await client.definition({
      absPath: '/tmp/a.ts',
      line: 1,
      column: 1,
      text: 'x',
      languageId: 'typescript'
    })
    // targetRange 是第 1 行,targetSelectionRange 是第 5 行。取错的话跳到函数体开头,
    // 不是跳到函数名上 —— 这种错不报错,只是"跳得不准",最容易被当成 server 的毛病。
    expect(locs).toEqual([{ absPath: '/tmp/target.ts', line: 5, column: 7 }])
    await client.dispose()
  })

  it('null ⇒ 空数组(这是「这里找不到定义」,不是错误)', async () => {
    const { client } = await startFake('null')
    const locs = await client.definition({
      absPath: '/tmp/a.ts',
      line: 1,
      column: 1,
      text: 'x',
      languageId: 'typescript'
    })
    expect(locs).toEqual([])
    await client.dispose()
  })

  it('非 file:// 的 uri ⇒ 跳过,不炸', async () => {
    const { client } = await startFake('custom-scheme')
    // sourcekit-lsp 回反编译内容时就是这种 uri。fileURLToPath 会抛,没接住的话
    // 整个请求变成一个异常,屏幕上成了"跳转出错"——而它其实只是够不到。
    const locs = await client.definition({
      absPath: '/tmp/a.ts',
      line: 1,
      column: 1,
      text: 'x',
      languageId: 'typescript'
    })
    expect(locs).toEqual([])
    await client.dispose()
  })
})

describe('LspClient 文档同步(§6 脏 buffer)', () => {
  it('第一次发 didOpen;内容没变不发 didChange;内容变了才发', async () => {
    const { client, logPath } = await startFake('normal')
    const base = { absPath: '/tmp/a.ts', line: 1, column: 1, languageId: 'typescript' }

    await client.definition({ ...base, text: 'v1' })
    expect(await readLog(logPath)).toEqual([
      'initialize',
      'initialized',
      'textDocument/didOpen',
      'textDocument/definition'
    ])

    // 同样的内容再问一次 —— 不该再发任何同步消息。每条 didChange 都会让 server
    // 重新分析一遍,大工程上连按几次 ⌥. 会一次比一次慢。
    await client.definition({ ...base, text: 'v1' })
    expect((await readLog(logPath)).filter((m) => m === 'textDocument/didChange')).toHaveLength(0)

    // 内容变了才发。
    await client.definition({ ...base, text: 'v2' })
    expect((await readLog(logPath)).filter((m) => m === 'textDocument/didChange')).toHaveLength(1)
    await client.dispose()
  })
})

describe('LspClient 崩溃与关闭', () => {
  it('server 自己退了 ⇒ onExit 带得上退出码,client 变成 not alive', async () => {
    // 用数组收而不是 `let x = null` —— 后者 TS 会把它窄化成 never(它看不出回调跑过)。
    const seen: Array<{ code: number | null; stderr: string }> = []
    const { client } = await startFake('crash', { onExit: (info) => void seen.push(info) })
    await new Promise((r) => setTimeout(r, 400))
    expect(client.alive).toBe(false)
    expect(seen[0]?.code).toBe(3)
  })

  it('进程没了之后再发请求 ⇒ 立刻报「崩了」,不是等满超时报「超时」', async () => {
    const { client } = await startFake('crash')
    await new Promise((r) => setTimeout(r, 400))
    // ⚠️ 这条断言的**两半都要**:
    //   · 类型是 LspDeadError —— 第一版没判死活,这里拿到的是超时错误,于是屏幕上
    //     会把一次崩溃说成一次性能问题(§11 里是两行不同的话)
    //   · 耗时远小于 requestTimeoutMs —— 只断言"会 reject"的话,一个等满 5 秒再
    //     reject 的实现也能过,而那正是第一版的 bug
    const t0 = Date.now()
    await expect(
      client.definition({
        absPath: '/tmp/a.ts',
        line: 1,
        column: 1,
        text: 'x',
        languageId: 'typescript'
      })
    ).rejects.toBeInstanceOf(LspDeadError)
    expect(Date.now() - t0).toBeLessThan(1_000)
  })

  it('server 反向请求我们,必须回 —— 不回的话下一次请求会卡死', async () => {
    const { client } = await startFake('reverse')
    await new Promise((r) => setTimeout(r, 200))
    // 真正验的是这一句:如果 onRequest 没接/没回,有的 server 会一直等着,
    // 表现是**握手之后第一次请求就超时**,看起来像我们的超时设短了。
    const locs = await client.definition({
      absPath: '/tmp/a.ts',
      line: 1,
      column: 1,
      text: 'x',
      languageId: 'typescript'
    })
    expect(locs).toHaveLength(1)
    await client.dispose()
  })

  it('dispose 走 shutdown→exit,进程真的没了', async () => {
    const { client, logPath } = await startFake('normal')
    const pid = client.pid
    expect(pid).toBeGreaterThan(0)
    await client.dispose()
    expect(await readLog(logPath)).toContain('shutdown')
    // 进程真没了:kill 0 探活会抛 ESRCH。
    let gone = false
    try {
      process.kill(pid, 0)
    } catch {
      gone = true
    }
    expect(gone).toBe(true)
  })
})

describe('LspClient 能力位 getter —— true/false/对象三种', () => {
  it('referencesProvider:true、documentSymbolProvider:false、hoverProvider:对象', async () => {
    const { client } = await startFake('caps')
    expect(client.hasReferencesProvider).toBe(true)
    expect(client.hasDocumentSymbolProvider).toBe(false)
    expect(client.hasHoverProvider).toBe(true) // 对象形式也算"支持"(LSP 允许用对象带选项)
    await client.dispose()
  })

  it('没声明的能力位(normal 模式只给了 definitionProvider)全部是 false', async () => {
    const { client } = await startFake('normal')
    expect(client.hasReferencesProvider).toBe(false)
    expect(client.hasDocumentSymbolProvider).toBe(false)
    expect(client.hasHoverProvider).toBe(false)
    // 分辨力(对照组):这条钉住"没声明 renameProvider 时两个改名能力位也一样是 false"——
    // 下面独立性那组用的是"声明了但只给其中一个"的现场,这条是"压根没声明"的现场,
    // 两者必须一起看,才知道 hasRenameProvider/hasPrepareRenameProvider 不是永远 true。
    expect(client.hasRenameProvider).toBe(false)
    expect(client.hasPrepareRenameProvider).toBe(false)
    await client.dispose()
  })

  // ⚠️ hasRenameProvider / hasPrepareRenameProvider **必须互相独立**(client.ts
  //    `hasPrepareRenameProvider` getter 注释的全部意义)。下面三条钉住三种组合,
  //    缺一种就留一个"两个 getter 其实是同一个布尔"的回归缺口。
  describe('改名两个能力位相互独立', () => {
    it('renameProvider:{prepareProvider:true} → 两个都 true', async () => {
      const { client } = await startFake('caps')
      expect(client.hasRenameProvider).toBe(true)
      expect(client.hasPrepareRenameProvider).toBe(true)
      await client.dispose()
    })

    it('renameProvider:true(裸布尔,现实中最常见的那种)→ 能改名,但没有 prepare', async () => {
      const { client } = await startFake('caps-rename-bool')
      // 分辨力:把 hasPrepareRenameProvider 写成"renameProvider 真值就算支持"的实现,
      // 这条会把 false 错报成 true —— 后果是 ⌥⇧R 对这整个语言永远发一条必然
      // MethodNotFound 的 prepareRename,然后把它错报成"这儿不能改名"。
      expect(client.hasRenameProvider).toBe(true)
      expect(client.hasPrepareRenameProvider).toBe(false)
      await client.dispose()
    })

    it('renameProvider 是对象但没有 prepareProvider:true → 同上,不能因为"是对象"就放行', async () => {
      const { client } = await startFake('caps-rename-object-no-prepare')
      // 分辨力:把判据写成 `typeof v === 'object'`(照抄另外四个能力位 getter 的写法)
      // 会在这条上把 false 错报成 true —— 这正是 hasPrepareRenameProvider 和另外四个
      // getter 判据不同的唯一理由,这条钉住"不同"真的生效了。
      expect(client.hasRenameProvider).toBe(true)
      expect(client.hasPrepareRenameProvider).toBe(false)
      await client.dispose()
    })
  })
})

describe('LspClient references', () => {
  const base = { absPath: '/tmp/a.ts', line: 1, column: 1, text: 'x', languageId: 'typescript' }

  it('默认 includeDeclaration=true,而且真的进了 params(不是写死不发)', async () => {
    const { client, logPath } = await startFake('normal')
    await client.references(base)
    const line = (await readLog(logPath)).find((l) => l.startsWith('refs-context:'))
    expect(line).toBe('refs-context:{"includeDeclaration":true}')
    await client.dispose()
  })

  it('显式传 includeDeclaration:false 也要如实带到 params 里', async () => {
    const { client, logPath } = await startFake('normal')
    await client.references({ ...base, includeDeclaration: false })
    const line = (await readLog(logPath)).find((l) => l.startsWith('refs-context:'))
    expect(line).toBe('refs-context:{"includeDeclaration":false}')
    await client.dispose()
  })

  it('正常情况回 Location[],0-based 翻成 1-based', async () => {
    const { client } = await startFake('normal')
    const refs = await client.references(base)
    expect(refs).toEqual([
      { absPath: '/tmp/ref1.ts', line: 2, column: 3 },
      { absPath: '/tmp/ref2.ts', line: 10, column: 1 }
    ])
    await client.dispose()
  })

  it('server 回单个对象(不是数组)也要认,不能静默读成空结果', async () => {
    const { client } = await startFake('refs-single')
    const refs = await client.references(base)
    expect(refs).toEqual([{ absPath: '/tmp/ref1.ts', line: 2, column: 3 }])
    await client.dispose()
  })

  it('进程已经没了 ⇒ 抛 LspDeadError,不等满超时', async () => {
    const { client } = await startFake('crash')
    await new Promise((r) => setTimeout(r, 400))
    await expect(client.references(base)).rejects.toBeInstanceOf(LspDeadError)
  })
})

describe('LspClient documentSymbol', () => {
  const base = { absPath: '/tmp/a.ts', text: 'x', languageId: 'typescript' }

  it('层级形状(DocumentSymbol[])展平:depth 和 container 要对,位置取 selectionRange', async () => {
    const { client } = await startFake('normal') // normal 模式默认吐层级形状
    const syms = await client.documentSymbol(base)
    expect(syms).toEqual([
      // Outer:顶层,selectionRange.start = {line:0,character:6} ⇒ 1,7
      // range 是整个符号(连函数体),不是名字那一小段
      { name: 'Outer', kind: 5, container: undefined, line: 1, column: 7, depth: 0, range: { startLine: 1, startColumn: 1, endLine: 11, endColumn: 1 } },
      // inner:Outer 的孩子,depth 1,container 是父节点的名字
      { name: 'inner', kind: 6, container: 'Outer', line: 2, column: 5, depth: 1, range: { startLine: 2, startColumn: 3, endLine: 6, endColumn: 3 } },
      // local:inner 的孩子,depth 2 —— 验的就是"至少两层嵌套"这条要求
      { name: 'local', kind: 13, container: 'inner', line: 3, column: 5, depth: 2, range: { startLine: 3, startColumn: 5, endLine: 3, endColumn: 11 } }
    ])
    await client.dispose()
  })

  it('扁平形状(SymbolInformation[])靠 location 字段判别,depth 一律 0,container 取 containerName', async () => {
    const { client } = await startFake('symbols-flat')
    const syms = await client.documentSymbol(base)
    expect(syms).toEqual([
      { name: 'Foo', kind: 5, container: undefined, line: 1, column: 1, depth: 0, range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4 } },
      { name: 'bar', kind: 6, container: 'Foo', line: 2, column: 3, depth: 0, range: { startLine: 2, startColumn: 3, endLine: 2, endColumn: 6 } }
    ])
    await client.dispose()
  })

  it('进程已经没了 ⇒ 抛 LspDeadError', async () => {
    const { client } = await startFake('crash')
    await new Promise((r) => setTimeout(r, 400))
    await expect(client.documentSymbol(base)).rejects.toBeInstanceOf(LspDeadError)
  })
})

describe('LspClient hover', () => {
  const base = { absPath: '/tmp/a.ts', line: 1, column: 1, text: 'x', languageId: 'typescript' }

  it('contents 是 string(老 MarkedString)—— 原样当 markdown', async () => {
    const { client } = await startFake('hover-string')
    expect(await client.hover(base)).toBe('纯字符串说明')
    await client.dispose()
  })

  it('contents 是 {language,value}(老 MarkedString 对象形式)—— 包成对应语言的代码块', async () => {
    const { client } = await startFake('hover-markedstring')
    expect(await client.hover(base)).toBe('```ts\nconst x = 1\n```')
    await client.dispose()
  })

  it('contents 是 {kind:"markdown",value}—— 原样透传,不额外包代码块', async () => {
    const { client } = await startFake('hover-markdown')
    expect(await client.hover(base)).toBe('**bold**')
    await client.dispose()
  })

  it('contents 是 {kind:"plaintext",value}—— 必须包成代码块,否则 * _ 会被当成 markdown 格式符', async () => {
    const { client } = await startFake('hover-plaintext')
    expect(await client.hover(base)).toBe('```\na*b*c\n```')
    await client.dispose()
  })

  it('contents 是数组 —— 每段按各自形状归一,用分隔线接起来', async () => {
    const { client } = await startFake('hover-array')
    expect(await client.hover(base)).toBe('第一段\n\n---\n\n```ts\ncode()\n```')
    await client.dispose()
  })

  it('contents 是空字符串 ⇒ null,不是空字符串的 markdown', async () => {
    const { client } = await startFake('hover-empty')
    expect(await client.hover(base)).toBeNull()
    await client.dispose()
  })

  it('超时用 DEFAULT_HOVER_TIMEOUT_MS,不是 requestTimeoutMs 那条更长的 fallback', async () => {
    // startFake 配的 requestTimeoutMs 是 5000ms;hover 必须在 DEFAULT_HOVER_TIMEOUT_MS(2000ms)
    // 附近就超时,而不是等满 5000ms —— 这是「超时和实例配置脱钩」那条要求的可观测证据。
    const { client } = await startFake('hover-no-reply')
    const t0 = Date.now()
    await expect(client.hover(base)).rejects.toThrow()
    const elapsed = Date.now() - t0
    expect(elapsed).toBeGreaterThanOrEqual(DEFAULT_HOVER_TIMEOUT_MS - 200)
    expect(elapsed).toBeLessThan(DEFAULT_HOVER_TIMEOUT_MS + 1_500)
    // 请求超时了,进程还活着(它只是没回那一条请求)—— 走正常 dispose,别留孤儿进程。
    await client.dispose()
  }, 10_000)

  it('进程已经没了 ⇒ 抛 LspDeadError', async () => {
    const { client } = await startFake('crash')
    await new Promise((r) => setTimeout(r, 400))
    await expect(client.hover(base)).rejects.toBeInstanceOf(LspDeadError)
  })
})

describe('LspClient prepareRename —— normalizePrepareRename 的四种形状', () => {
  const base = { absPath: '/tmp/a.ts', line: 1, column: 1, text: 'x', languageId: 'typescript' }

  it('① 光秃秃 Range → canRename:true、placeholder:null、range 按 0-based→1-based 翻好', async () => {
    const { client } = await startFake('prepare-range-only')
    const r = await client.prepareRename(base)
    // server 回 line:0/character:4..7(0-based)⇒ 我们这边必须是 1/5..8。
    expect(r).toEqual({ range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 }, placeholder: null, canRename: true })
    await client.dispose()
  })

  it('② {range,placeholder} → 两样都要拿到', async () => {
    const { client } = await startFake('prepare-range-placeholder')
    const r = await client.prepareRename(base)
    expect(r).toEqual({
      range: { startLine: 1, startColumn: 5, endLine: 1, endColumn: 8 },
      placeholder: 'foo',
      canRename: true
    })
    await client.dispose()
  })

  it('③ ⚠️ {defaultBehavior:false} —— 陷阱本体:canRename 必须是 true,不是 false', async () => {
    // 分辨力:这是整个 normalizePrepareRename 里最容易写反的一格。把"没有 start 字段
    // 也没有 range"误判成"没给东西就是不能改"的实现,会让 canRename 在这里变成 false ——
    // 而 defaultBehavior(无论 true 还是 false)在 LSP 3.16 里的意思都是"能改,只是
    // 位置/占位符你自己按词边界算",和 ④ null(明确拒绝)是相反的答案。
    const { client } = await startFake('prepare-default-behavior')
    const r = await client.prepareRename(base)
    expect(r).toEqual({ range: null, placeholder: null, canRename: true })
    await client.dispose()
  })

  it('④ null —— 唯一真正的"不能改",canRename:false', async () => {
    const { client } = await startFake('prepare-null')
    const r = await client.prepareRename(base)
    expect(r).toEqual({ range: null, placeholder: null, canRename: false })
    await client.dispose()
  })

  it('进程已经没了 ⇒ 抛 LspDeadError,不是等满超时', async () => {
    const { client } = await startFake('crash')
    await new Promise((r) => setTimeout(r, 400))
    await expect(client.prepareRename(base)).rejects.toBeInstanceOf(LspDeadError)
  })
})

describe('LspClient rename —— normalizeWorkspaceEdit 的 changes/documentChanges', () => {
  const base = { absPath: '/tmp/a.ts', line: 1, column: 1, text: 'x', languageId: 'typescript', newName: 'bar' }

  it('老装法 changes → 正常解析出一条 edit', async () => {
    const { client } = await startFake('rename-changes')
    const r = await client.rename(base)
    expect(r).toEqual({
      edits: [{ absPath: '/tmp/a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }],
      fileOps: 0
    })
    await client.dispose()
  })

  it('新装法 documentChanges → 同样解析出一条 edit', async () => {
    const { client } = await startFake('rename-documentchanges')
    const r = await client.rename(base)
    expect(r).toEqual({
      edits: [{ absPath: '/tmp/a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }],
      fileOps: 0
    })
    await client.dispose()
  })

  it('★ 两样都给 → 只认 documentChanges,changes 里那条绝不能混进来(合并 = 同一处改两遍)', async () => {
    const { client } = await startFake('rename-both')
    const r = await client.rename(base)
    // 分辨力:写成"两边都收"或者"changes 优先"的实现,这里会多出 wrong.ts 那一条,
    // 或者 right.ts 那条缺席、换成 wrong.ts —— 任何一种都会被下面的 toEqual 抓到。
    expect(r.edits).toEqual([
      { absPath: '/tmp/right.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }
    ])
    expect(r.edits.some((e) => e.newText === 'SHOULD_NOT_APPEAR')).toBe(false)
    await client.dispose()
  })

  it('★ 文件级操作只数个数,不进 edits —— 两件操作夹一条真 edit,fileOps:2、edits 只剩那一条', async () => {
    const { client } = await startFake('rename-fileops')
    const r = await client.rename(base)
    expect(r.fileOps).toBe(2)
    expect(r.edits).toEqual([
      { absPath: '/tmp/a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }
    ])
    await client.dispose()
  })

  it('★ 排序:不同文件按路径升序,同一文件内按行降序', async () => {
    const { client } = await startFake('rename-sort')
    const r = await client.rename(base)
    // a.ts(line1/line4,0-based ⇒ 1-based 是 2/5)排在 b.ts 前面(路径升序);
    // a.ts 内部 line5 的那条排在 line2 前面(同文件内降序 —— 从后往前应用才不会让
    // 后一处 edit 的行列号被前一处挪过)。
    expect(r.edits.map((e) => ({ absPath: e.absPath, startLine: e.startLine, newText: e.newText }))).toEqual([
      { absPath: '/tmp/a.ts', startLine: 5, newText: 'A5' },
      { absPath: '/tmp/a.ts', startLine: 2, newText: 'A2' },
      { absPath: '/tmp/b.ts', startLine: 1, newText: 'B' }
    ])
    await client.dispose()
  })

  it('null ⇒ 空 edits + fileOps:0(server 说这儿没有可改的,不是错误)', async () => {
    const { client } = await startFake('normal') // normal 模式的 rename 分支落到默认 null
    const r = await client.rename(base)
    expect(r).toEqual({ edits: [], fileOps: 0 })
    await client.dispose()
  })

  it('进程已经没了 ⇒ 抛 LspDeadError', async () => {
    const { client } = await startFake('crash')
    await new Promise((r) => setTimeout(r, 400))
    await expect(client.rename(base)).rejects.toBeInstanceOf(LspDeadError)
  })
})
