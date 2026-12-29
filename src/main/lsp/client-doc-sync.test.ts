// LspClient 的**文档同步 + 诊断入口**,端到端:起真进程、说真 LSP 线格式。
//
// 方案 设计文档 §17.2(编号源只能有一个)/ §17.5。
//
// 为什么也不 mock transport:这里要钉的全是"发没发、发的号是几"—— 必须看**线上真正
// 收到了什么**。mock 掉 rpc.notify 的话,断言的就是实现自己的内部调用,而不是 server
// 手上最终拿到的东西。
//
// 假 server 把收到的每一条 `didOpen` / `didChange` / `didClose` 追加成一行 JSON 写进
// 文件(`{method, uri, version, text}`),测试读文件断言。
//
// ⚠️ 通知没有回包,读文件之前得有个"栅栏"保证 server 已经处理完。`flush()` 借用一条
//    读请求:stdin 是有序的,读请求的回包一到,排在它前面的通知必然已经写进文件了。
//    栅栏用的是**另一个文档**(`barrier.ts`,内容永远不变),所以它自己不会往被测文档
//    的记录里掺东西。
//
// 本文件每条断言的注释写的是「它的分辨力在哪、实现怎么写错会让它红」。

import { describe, it, expect, afterEach, onTestFinished, vi } from 'vitest'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LspClient } from './client'
import type { LspDiagnostic, LspServerSpec } from '../../shared/lsp'

const SPEC: LspServerSpec = {
  id: 'fake',
  name: '假 server',
  languages: ['typescript'],
  fileMatch: ['.ts'],
  rootMarkers: ['tsconfig.json'],
  command: { argv: ['node'] }
}

/**
 * 假 server。argv: `<mode> <recPath>`。
 *   record(缺省) —— 握手 + definition 回 null,并记录所有文档同步通知
 *   diag          —— 同上;`initialized` 之后主动发一串 publishDiagnostics(见下),
 *                    最后一条是 `diag-end.ts` 的空包,当作"这一串发完了"的哨兵
 *   diag-echo     —— 同上;收到 didOpen/didChange 就对同一个 uri 回一包诊断,带一个
 *                    **比刚收到的小 1** 的 version(= 故意过时)
 */
const FAKE_SERVER = `
import { appendFileSync } from 'node:fs'
const mode = process.argv[2]
const recPath = process.argv[3]
let buf = Buffer.alloc(0)
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(\`Content-Length: \${body.length}\\r\\n\\r\\n\`)
  process.stdout.write(body)
}
const R = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  for (;;) {
    const sep = buf.indexOf('\\r\\n\\r\\n')
    if (sep < 0) return
    const m = /content-length:\\s*(\\d+)/i.exec(buf.slice(0, sep).toString('utf8'))
    if (!m) return
    const len = Number(m[1])
    const start = sep + 4
    if (buf.length < start + len) return
    const msg = JSON.parse(buf.slice(start, start + len).toString('utf8'))
    buf = buf.slice(start + len)
    handle(msg)
  }
})
function record(msg) {
  const td = msg.params.textDocument
  appendFileSync(recPath, JSON.stringify({
    method: msg.method,
    uri: td.uri,
    version: td.version ?? null,
    text: msg.method === 'textDocument/didOpen' ? td.text : (msg.params.contentChanges?.[0]?.text ?? null),
    languageId: td.languageId ?? null
  }) + '\\n')
}
function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { definitionProvider: true } } })
    return
  }
  if (msg.method === 'initialized') {
    if (mode === 'diag') {
      const d = (sev, message, extra) => ({ range: R(4, 6, 5, 9), severity: sev, message, ...extra })
      // ① 四档 severity + 缺省 + 越界 + 一条坏条目(没有 message);version 故意写 99,
      //    和这边任何一份文档都对不上。位置 (4,6)-(5,9) 里 line 和 character 都不是 0,
      //    而且互不相等 —— 行列写反、漏转基数、只转一边都会读出不同的数。
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
        uri: 'file:///tmp/diag-a.ts', version: 99,
        diagnostics: [
          d(1, 'sev1', { code: 2304, source: 'ts' }),
          d(2, 'sev2', { code: 'no-unused-vars', source: 'eslint' }),
          d(3, 'sev3'),
          d(4, 'sev4'),
          { range: R(0, 0, 0, 1), message: 'no-severity' },
          { range: R(0, 0, 0, 1), severity: 9, message: 'sev9' },
          { range: R(0, 0, 0, 1), severity: 1 }
        ]
      } })
      // ② 非 file: scheme(rust-analyzer 真会这么发)。fileURLToPath 会抛。
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
        uri: 'rust-analyzer://x', diagnostics: [d(1, 'unreachable')]
      } })
      // ③ 哨兵:空包也要原样报(空数组 = 干净了)。
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
        uri: 'file:///tmp/diag-end.ts', diagnostics: []
      } })
    }
    return
  }
  if (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange' || msg.method === 'textDocument/didClose') {
    record(msg)
    if (mode === 'diag-echo' && msg.method !== 'textDocument/didClose') {
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
        uri: msg.params.textDocument.uri, version: msg.params.textDocument.version - 1,
        diagnostics: [{ range: R(1, 2, 1, 5), severity: 2, message: 'echo-v' + msg.params.textDocument.version }]
      } })
    }
    return
  }
  if (msg.method === 'textDocument/definition') {
    send({ jsonrpc: '2.0', id: msg.id, result: null })
    return
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null })
    return
  }
  if (msg.method === 'exit') process.exit(0)
}
`

interface Rec {
  method: string
  uri: string
  version: number | null
  text: string | null
  languageId: string | null
}

let dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })))
  dirs = []
})

interface Rig {
  client: LspClient
  dir: string
  /** 被测文档的绝对路径 / uri。 */
  doc: string
  uri: string
  /** 栅栏之后,读出 server 对**被测文档**收到的全部同步通知(按到达序)。 */
  recs: () => Promise<Rec[]>
  /** 只要 didChange 的线上号。 */
  changeVersions: () => Promise<Array<number | null>>
}

async function startRig(
  mode: string,
  onDiagnostics?: (absPath: string, items: LspDiagnostic[]) => void
): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'lsp-docsync-'))
  dirs.push(dir)
  const serverPath = join(dir, 'fake-server.mjs')
  const recPath = join(dir, 'rec.jsonl')
  await writeFile(serverPath, FAKE_SERVER, 'utf8')
  await writeFile(recPath, '', 'utf8')
  const client = await LspClient.start({
    spec: SPEC,
    argv: [process.execPath, serverPath, mode, recPath],
    root: dir,
    handshakeTimeoutMs: 10_000,
    requestTimeoutMs: 5_000,
    onDiagnostics
  })
  const doc = join(dir, 'a.ts')
  const uri = pathToFileURL(doc).toString()
  const barrier = join(dir, 'barrier.ts')
  const flush = async (): Promise<void> => {
    await client.definition({ absPath: barrier, line: 1, column: 1, text: 'barrier', languageId: 'typescript' })
  }
  const recs = async (): Promise<Rec[]> => {
    await flush()
    const lines = (await readFile(recPath, 'utf8')).split('\n').filter(Boolean)
    return (lines.map((l) => JSON.parse(l)) as Rec[]).filter((r) => r.uri === uri)
  }
  const changeVersions = async (): Promise<Array<number | null>> =>
    (await recs()).filter((r) => r.method === 'textDocument/didChange').map((r) => r.version)
  // 用完关进程,别留孤儿(onTestFinished 在 afterEach 的目录清理之前跑)。
  onTestFinished(() => client.dispose())
  return { client, dir, doc, uri, recs, changeVersions }
}

/** 走读请求(按需路)把 `text` 同步过去。读请求本身的回包不重要。 */
function read(r: Rig, text: string): Promise<unknown> {
  return r.client.definition({ absPath: r.doc, line: 1, column: 1, text, languageId: 'typescript' })
}

describe('owner 闸:推送路接管之后,读请求不许再往线上发 didChange(§17.2)', () => {
  it('A1 openDoc 直接托管的文档:带不同 text 的读请求 → 线上一条 didChange 都没有', async () => {
    const r = await startRig('record')
    r.client.openDoc({ absPath: r.doc, text: 'pushed', languageId: 'typescript', version: 5 })
    // 读请求带的 text 和 server 手上的**不一样** —— 没有 owner 闸的话 syncDoc 会走到
    // "内容变了 ⇒ 发 didChange"。
    await read(r, 'stale text from the read request')
    await read(r, 'another stale text')
    const recs = await r.recs()
    // 分辨力:删掉 syncDoc 里 `if (known.owner === 'push') return` 这一行,这里会多出两条
    // didChange(号 2、3),和推送路自己编的号混在一起 —— 正是 §17.2 的静默坑。
    expect(recs.filter((x) => x.method === 'textDocument/didChange')).toEqual([])
    // 同时钉住"didOpen 发了、而且是推送路发的那份内容":只断言"没 didChange"的话,
    // 一个压根什么都不发的实现也能过。
    expect(recs.map((x) => [x.method, x.text])).toEqual([['textDocument/didOpen', 'pushed']])
  })

  it('A1b 先被按需路 open、之后 openDoc 接管(搭便车的常态):接管之后的读请求同样不发', async () => {
    const r = await startRig('record')
    await read(r, 'same')
    // 内容一致 ⇒ 只接管编号、不发通知(见 openDoc 的注释)。
    r.client.openDoc({ absPath: r.doc, text: 'same', languageId: 'typescript', version: 7 })
    await read(r, 'different from what push owns')
    const recs = await r.recs()
    // 分辨力:接管那一步(`known.owner = 'push'`)漏掉的话,owner 还停在 'ondemand',
    // 第二次读就会发出 didChange。这是 A1 之外**另一条**能把 owner 闸绕开的路。
    expect(recs.map((x) => x.method)).toEqual(['textDocument/didOpen'])
  })

  it('A2 对照组:owner=ondemand 的文档,读请求内容变了照旧发 didChange,没变不发', async () => {
    const r = await startRig('record')
    await read(r, 'v1')
    await read(r, 'v2')
    await read(r, 'v2')
    const recs = await r.recs()
    // 分辨力:A1 断言的是"没有",这条证明"没有"不是因为 didChange 在这个假 server/栅栏
    // 下根本记不下来 —— 同一套装置里,ondemand 的 didChange 必须看得见。另外钉住
    // "内容没变不发":漏掉 `known.text === text` 判断的实现会多一条号 3 的 didChange。
    expect(recs.map((x) => [x.method, x.version, x.text])).toEqual([
      ['textDocument/didOpen', 1, 'v1'],
      ['textDocument/didChange', 2, 'v2']
    ])
  })
})

describe('线上版本号:永远是这边单调自增的,和渲染层给的号无关(§17.2)', () => {
  it('A3 按需路已经把线上号推到 3,再 openDoc({version:2}):didChange 的号是 4,不是 2', async () => {
    const r = await startRig('record')
    await read(r, 'v1') // didOpen,线上号 1
    await read(r, 'v2') // didChange,2
    await read(r, 'v3') // didChange,3
    r.client.openDoc({ absPath: r.doc, text: 'pushed', languageId: 'typescript', version: 2 })
    expect(await r.changeVersions()).toEqual([2, 3, 4])
    // 分辨力:openDoc 里把 `known.version += 1` 写成 `known.version = args.version`(原样透传
    // 渲染层的号)⇒ 末位是 2,小于上一条的 3 —— 按 LSP 规范 server 可以直接丢掉它,
    // 而且不报错。数组整体断言(不只看末位)是为了同时钉住"严格单调、中间没跳号"。
  })

  it('A3b 渲染层号很大(900):线上号照样从 1 起编,changeDoc 之后是 2,不跟着跳到 901', async () => {
    const r = await startRig('record')
    r.client.openDoc({ absPath: r.doc, text: 't0', languageId: 'typescript', version: 900 })
    r.client.changeDoc({ absPath: r.doc, text: 't1', version: 901 })
    const recs = await r.recs()
    // 分辨力:另一个方向的透传 —— didOpen 或 didChange 里写 `version: args.version`,
    // 这里会读到 900 / 901。(号偏大的后果是之后按需路再发就"永远追不上"。)
    expect(recs.map((x) => [x.method, x.version])).toEqual([
      ['textDocument/didOpen', 1],
      ['textDocument/didChange', 2]
    ])
  })
})

describe('changeDoc 的定序', () => {
  it('A4 pushVersion 没增加的(重放/迟到)丢掉;内容没变的不发,也不消耗线上号', async () => {
    const r = await startRig('record')
    r.client.openDoc({ absPath: r.doc, text: 't0', languageId: 'typescript', version: 10 })
    r.client.changeDoc({ absPath: r.doc, text: 't1', version: 10 }) // 等号 = 重放,丢
    r.client.changeDoc({ absPath: r.doc, text: 't1', version: 9 }) // 更小 = 迟到,丢
    r.client.changeDoc({ absPath: r.doc, text: 't1', version: 11 }) // 真的新一版 → 线上 2
    r.client.changeDoc({ absPath: r.doc, text: 't1', version: 12 }) // 号新但内容没变(挪光标)→ 不发
    r.client.changeDoc({ absPath: r.doc, text: 't2', version: 13 }) // → 线上 3(不是 4)
    const recs = await r.recs()
    // 分辨力三合一:
    //   · `args.version <= known.pushVersion` 写成 `<`:重放那条(10)会漏过去,多一条 t1;
    //   · 去掉这道比较:迟到的 9 也会发出,多一条 t1;
    //   · 去掉 `known.text === args.text`:12 那条会多发一条,且 t2 的号变成 4。
    expect(recs.map((x) => [x.method, x.version, x.text])).toEqual([
      ['textDocument/didOpen', 1, 't0'],
      ['textDocument/didChange', 2, 't1'],
      ['textDocument/didChange', 3, 't2']
    ])
  })

  it('A4b 被丢掉的迟到包不能污染本地记的 text:之后回到原内容的那一版应当"没变"', async () => {
    const r = await startRig('record')
    r.client.openDoc({ absPath: r.doc, text: 't0', languageId: 'typescript', version: 10 })
    r.client.changeDoc({ absPath: r.doc, text: 'STALE', version: 10 }) // 丢
    r.client.changeDoc({ absPath: r.doc, text: 't0', version: 11 }) // 和 server 手上的一致 → 不发
    const recs = await r.recs()
    // 分辨力:先写 `known.text = args.text` 再比版本号的实现(注释里点名的那个坏法),
    // 本地 text 被退回到 STALE,于是这里的 t0 被当成"变了"而发出 —— 而 server 手上
    // 本来就是 t0,发了反而让它重新分析。
    expect(recs.map((x) => x.method)).toEqual(['textDocument/didOpen'])
  })

  it('A5 changeDoc 对没 open 过的路径:什么都不发(包括 closeDoc 之后)', async () => {
    const r = await startRig('record')
    r.client.changeDoc({ absPath: r.doc, text: 'orphan', version: 1 })
    expect(await r.recs()).toEqual([])
    // closeDoc 之后条目没了,changeDoc 同样得丢,而不是"顺手重新 open"。
    r.client.openDoc({ absPath: r.doc, text: 't0', languageId: 'typescript', version: 1 })
    r.client.closeDoc(r.doc)
    r.client.changeDoc({ absPath: r.doc, text: 't1', version: 2 })
    // 分辨力:`if (!known) return` 删掉会抛 TypeError;写成"没有就当 open"会多出 didOpen。
    // 这里 recs 里只该有 open + close 两条 —— 第一段的 orphan 一条都没有。
    expect((await r.recs()).map((x) => [x.method, x.text])).toEqual([
      ['textDocument/didOpen', 't0'],
      ['textDocument/didClose', null]
    ])
  })

  it('A5b closeDoc 把编号权还回去:之后按需路再来是一份全新的文档(号从 1 起,发 didOpen)', async () => {
    const r = await startRig('record')
    r.client.openDoc({ absPath: r.doc, text: 'pushed', languageId: 'typescript', version: 3 })
    r.client.closeDoc(r.doc)
    await read(r, 'ondemand again')
    await read(r, 'ondemand changed')
    // 分辨力:closeDoc 没把条目删掉(owner 还是 push)的话,后两次读请求一条通知都不发,
    // 这里就只有 open+close;删掉了才会重新 didOpen 并且恢复按需路的 didChange。
    expect((await r.recs()).map((x) => [x.method, x.version])).toEqual([
      ['textDocument/didOpen', 1],
      ['textDocument/didClose', null],
      ['textDocument/didOpen', 1],
      ['textDocument/didChange', 2]
    ])
  })
})

describe('publishDiagnostics → onDiagnostics(A6)', () => {
  it('行列 0-based → 1-based、severity 四档映射、version 对不上照报、非 file: 的 uri 安静跳过', async () => {
    const got: Array<{ absPath: string; items: LspDiagnostic[] }> = []
    await startRig('diag', (absPath, items) => void got.push({ absPath, items }))
    // 哨兵到了 = 前面那串都处理完了(同一条管子,有序)。
    await vi.waitFor(() => expect(got.some((g) => g.absPath === '/tmp/diag-end.ts')).toBe(true), { timeout: 5_000 })

    // 分辨力:`rust-analyzer://x` 那一包要是让 fileURLToPath 的异常漏出去,onNotification
    // 里抛的错会把整条 rpc 打断,哨兵就永远到不了 —— 上面 waitFor 先红。再断言它没被
    // 当成某个路径报出来。
    expect(got.map((g) => g.absPath)).toEqual(['/tmp/diag-a.ts', '/tmp/diag-end.ts'])

    const a = got[0]?.items ?? []
    // 坏条目(没有 message)逐条跳过而不是整包作废:7 条里剩 6 条。
    expect(a.map((d) => d.message)).toEqual(['sev1', 'sev2', 'sev3', 'sev4', 'no-severity', 'sev9'])

    // 位置:server 发 (4,6)-(5,9)(0-based)⇒ 我们这边 1-based 是 行5 列7 – 行6 列10。
    // 分辨力:漏转基数得 (4,6);行列写反得 line 7;只转起点不转终点得 endLine 5。
    expect(a[0]).toMatchObject({ line: 5, column: 7, endLine: 6, endColumn: 10 })

    // severity 四档(LSP 1..4 → error/warning/info/hint),各占一条:
    // 分辨力:映射表错位(比如按 0-based 下标读)会让每一档都差一格;
    // 缺省(没发)和越界(9)按规范/保守落在 'error',不是 'hint'。
    expect(a.map((d) => d.severity)).toEqual(['error', 'warning', 'info', 'hint', 'error', 'error'])

    // code:数字转字符串、字符串原样、没有就 null;source 同理。
    expect(a[0]).toMatchObject({ code: '2304', source: 'ts' })
    expect(a[1]).toMatchObject({ code: 'no-unused-vars', source: 'eslint' })
    expect(a[2]).toMatchObject({ code: null, source: null })

    // 空包也要报出来(= 干净了):丢掉空数组的实现会让下游永远清不掉旧红线。
    expect(got[1]?.items).toEqual([])
  })

  it('A6b version 比我们手上的小也照报,不丢(连续打字时 server 永远落后一两拍)', async () => {
    const got: Array<{ absPath: string; items: LspDiagnostic[] }> = []
    const r = await startRig('diag-echo', (absPath, items) => void got.push({ absPath, items }))
    r.client.openDoc({ absPath: r.doc, text: 't0', languageId: 'typescript', version: 40 })
    r.client.changeDoc({ absPath: r.doc, text: 't1', version: 41 })
    await vi.waitFor(() => expect(got).toHaveLength(2), { timeout: 5_000 })
    // 分辨力:server 回的 version 总是比它刚收到的小 1(0、1),而我们手上是 1、2。
    // 加了"version 过时就丢"的实现会一条都收不到,这里 waitFor 超时红。
    expect(got.map((g) => g.items.map((d) => d.message))).toEqual([['echo-v1'], ['echo-v2']])
    expect(got.every((g) => g.absPath === r.doc)).toBe(true)
  })
})
