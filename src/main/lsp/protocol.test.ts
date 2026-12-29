// `protocol.ts` 的单测 —— 分帧 + id 配对,全程不起任何真 server。
//
// 这正是把 protocol.ts 和 client.ts 分开的收益(方案 §2):喂字节进去,断言解出几个消息,
// 毫秒级跑完。

import { describe, expect, it, vi } from 'vitest'
import { LspFraming, LspResponseError, LspRpc, encodeMessage, type LspMessage } from './protocol'

/** 测试里手搓一条原始帧,不走 encodeMessage——两边都用同一份编码逻辑会让"编错了"测不出来。 */
function rawFrame(body: string): Buffer {
  const bodyBuf = Buffer.from(body, 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${bodyBuf.length}\r\n\r\n`, 'ascii'), bodyBuf])
}

describe('encodeMessage', () => {
  it('Content-Length 按字节数算,不按字符数——中文 payload 下两者不相等', () => {
    const msg: LspMessage = { jsonrpc: '2.0', id: 1, method: 'test', params: { text: '你好,世界' } }
    const json = JSON.stringify(msg)
    // 这条断言本身就是在证明"坑确实存在":如果写成 json.length 会漏字节。
    expect(Buffer.byteLength(json, 'utf8')).not.toBe(json.length)

    const encoded = encodeMessage(msg)
    const headerEnd = encoded.indexOf('\r\n\r\n')
    const header = encoded.subarray(0, headerEnd).toString('ascii')
    const declaredLength = Number(header.split(':')[1].trim())
    const body = encoded.subarray(headerEnd + 4)

    expect(declaredLength).toBe(Buffer.byteLength(json, 'utf8'))
    expect(body.length).toBe(declaredLength)
    expect(JSON.parse(body.toString('utf8'))).toEqual(msg)
  })

  it('能被 LspFraming 原样解析回来(编码/解码是同一套契约)', () => {
    const msg: LspMessage = { jsonrpc: '2.0', id: 'abc', method: 'foo', params: [1, 2, 3] }
    const framing = new LspFraming()
    expect(framing.push(encodeMessage(msg))).toEqual([msg])
  })
})

describe('LspFraming —— 分帧', () => {
  it('① 一次 chunk 里来一整条消息', () => {
    const framing = new LspFraming()
    const out = framing.push(rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })))
    expect(out).toEqual([{ jsonrpc: '2.0', id: 1, method: 'ping' }])
  })

  it('② 半包 —— 头被切断', () => {
    const framing = new LspFraming()
    const frame = rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))
    const cut = 'Content-Le'.length // 切在头部中间
    expect(framing.push(frame.subarray(0, cut))).toEqual([])
    expect(framing.push(frame.subarray(cut))).toEqual([{ jsonrpc: '2.0', id: 1, method: 'ping' }])
  })

  it('② 半包 —— body 被切断', () => {
    const framing = new LspFraming()
    const frame = rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: { n: 42 } }))
    const headerEnd = frame.indexOf('\r\n\r\n') + 4
    const cut = headerEnd + 3 // body 只收到前 3 字节
    expect(framing.push(frame.subarray(0, cut))).toEqual([])
    expect(framing.push(frame.subarray(cut))).toEqual([
      { jsonrpc: '2.0', id: 2, method: 'ping', params: { n: 42 } }
    ])
  })

  it('② 半包 —— \\r\\n\\r\\n 分隔符本身被切断', () => {
    const framing = new LspFraming()
    const frame = rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }))
    const sepIndex = frame.indexOf('\r\n\r\n')
    const cut = sepIndex + 2 // 切在 \r\n | \r\n 中间
    expect(framing.push(frame.subarray(0, cut))).toEqual([])
    expect(framing.push(frame.subarray(cut))).toEqual([{ jsonrpc: '2.0', id: 3, method: 'ping' }])
  })

  it('③ 粘包 —— 一个 chunk 里有三条完整消息', () => {
    const framing = new LspFraming()
    const msgs: LspMessage[] = [
      { jsonrpc: '2.0', id: 1, method: 'a' },
      { jsonrpc: '2.0', id: 2, method: 'b' },
      { jsonrpc: '2.0', id: 3, method: 'c' }
    ]
    const combined = Buffer.concat(msgs.map((m) => rawFrame(JSON.stringify(m))))
    expect(framing.push(combined)).toEqual(msgs)
  })

  it('④ 粘包 + 半包混合 —— 前一条的尾巴 + 完整一条 + 下一条的头', () => {
    const framing = new LspFraming()
    const first = rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'a' }))
    const second = rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'b' }))
    const third = rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'c' }))

    const firstCut = 5
    // chunk1: first 的前半
    expect(framing.push(first.subarray(0, firstCut))).toEqual([])
    const thirdCut = 8
    // chunk2: first 的尾巴(补完后 first 也解得出来)+ second 整条 + third 的头
    const chunk2 = Buffer.concat([first.subarray(firstCut), second, third.subarray(0, thirdCut)])
    expect(framing.push(chunk2)).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'a' },
      { jsonrpc: '2.0', id: 2, method: 'b' }
    ])
    // chunk3: third 的尾巴
    expect(framing.push(third.subarray(thirdCut))).toEqual([{ jsonrpc: '2.0', id: 3, method: 'c' }])
  })

  it('⑤ Content-Length 算字节数不算字符数 —— 中文 payload', () => {
    const framing = new LspFraming()
    const msg: LspMessage = {
      jsonrpc: '2.0',
      id: 1,
      method: 'textDocument/definition',
      params: { text: '中文测试字符串,每个字占三个字节' }
    }
    const json = JSON.stringify(msg)
    expect(Buffer.byteLength(json, 'utf8')).not.toBe(json.length) // 前提:这条坑真的存在

    // 故意拆成好几个随机大小的 chunk,逼 push() 必须按字节而不是字符去定位 body 边界。
    const frame = rawFrame(json)
    const mid = Math.floor(frame.length / 2)
    expect(framing.push(frame.subarray(0, mid))).toEqual([])
    expect(framing.push(frame.subarray(mid))).toEqual([msg])
  })

  it('⑥ 头部大小写不敏感 + 多行头(Content-Type 之类)', () => {
    const framing = new LspFraming()
    const msg: LspMessage = { jsonrpc: '2.0', id: 1, result: 'ok' }
    const body = Buffer.from(JSON.stringify(msg), 'utf8')
    const frame = Buffer.concat([
      Buffer.from(
        `content-length: ${body.length}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n`,
        'ascii'
      ),
      body
    ])
    expect(framing.push(frame)).toEqual([msg])
  })

  it('⑦ body 不是合法 JSON —— 跳过这一条,继续解后面的,错误记在 errors 里', () => {
    const framing = new LspFraming()
    const good1 = rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'a' }))
    const bad = rawFrame('{ this is not json')
    const good2 = rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'b' }))

    const out = framing.push(Buffer.concat([good1, bad, good2]))

    // 两条好消息都在,坏的那条没有把它们挤掉、也没有把流卡住
    expect(out).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'a' },
      { jsonrpc: '2.0', id: 2, method: 'b' }
    ])
    // 调用方能通过公开的 errors 数组知道"刚才丢了一条"
    expect(framing.errors).toHaveLength(1)
    expect(framing.errors[0]?.raw.toString('utf8')).toBe('{ this is not json')
    expect(framing.errors[0]?.error).toBeInstanceOf(Error)

    // 后续还能继续正常解析——证明"坏消息"没有让分帧器进入任何坏状态
    const out2 = framing.push(rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'c' })))
    expect(out2).toEqual([{ jsonrpc: '2.0', id: 3, method: 'c' }])
  })
})

describe('LspRpc', () => {
  function makeRpc(onNotification?: (m: string, p: unknown) => void, onRequest?: (m: string, p: unknown, id: number | string) => void) {
    const sent: Buffer[] = []
    const rpc = new LspRpc({ send: (data) => sent.push(data), onNotification, onRequest })
    return { rpc, sent }
  }

  /** 把 rpc 发出去的最后一条消息解出 id,方便测试里伪造"server 的回应"。 */
  function lastSentId(sent: Buffer[]): number | string {
    const last = sent[sent.length - 1]
    if (!last) throw new Error('没有发出任何消息')
    const headerEnd = last.indexOf('\r\n\r\n')
    const body = JSON.parse(last.subarray(headerEnd + 4).toString('utf8')) as LspMessage
    if (body.id === undefined) throw new Error('最后一条消息没有 id')
    return body.id
  }

  it('请求-响应配对:并发发三个,server 乱序回,各自拿到对的结果', async () => {
    const { rpc, sent } = makeRpc()

    const p1 = rpc.request<string>('m1', { n: 1 }, 1000)
    const p2 = rpc.request<string>('m2', { n: 2 }, 1000)
    const p3 = rpc.request<string>('m3', { n: 3 }, 1000)

    expect(sent).toHaveLength(3)
    const ids = sent.map((buf) => {
      const headerEnd = buf.indexOf('\r\n\r\n')
      return (JSON.parse(buf.subarray(headerEnd + 4).toString('utf8')) as LspMessage).id
    })

    // 乱序回:先回第三个,再回第一个,最后回第二个
    rpc.receive(rawFrame(JSON.stringify({ jsonrpc: '2.0', id: ids[2], result: 'three' })))
    rpc.receive(rawFrame(JSON.stringify({ jsonrpc: '2.0', id: ids[0], result: 'one' })))
    rpc.receive(rawFrame(JSON.stringify({ jsonrpc: '2.0', id: ids[1], result: 'two' })))

    expect(await p1).toBe('one')
    expect(await p2).toBe('two')
    expect(await p3).toBe('three')
  })

  it('server 回 error 时 promise reject,错误带 code 和 message', async () => {
    const { rpc, sent } = makeRpc()
    const p = rpc.request('m', {}, 1000)
    const id = lastSentId(sent)

    rpc.receive(
      rawFrame(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } }))
    )

    await expect(p).rejects.toMatchObject({ message: 'method not found', code: -32601 })
  })

  it('server 回 error 时抛的是**可判别类型** LspResponseError,带上是哪个 method', async () => {
    const { rpc, sent } = makeRpc()
    const p = rpc.request('initialize', {}, 1000)
    const id = lastSentId(sent)

    rpc.receive(rawFrame(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'isNeovim', data: { a: 1 } } })))

    // 分辨力:上一条用 toMatchObject 验的是**形状**,一个裸 `new Error()` 挂两个属性也照样绿。
    // 这条钉的是类型 —— client.ts 要靠 `instanceof` 把"被拒"和"超时"分成两句话,
    // 退回鸭子判别(`'code' in err`)会把 ENOENT 那种也收进来。
    await expect(p).rejects.toBeInstanceOf(LspResponseError)
    const err = (await p.catch((e: unknown) => e)) as LspResponseError
    expect(err.method).toBe('initialize')
    expect(err.code).toBe(-32603)
    expect(err.data).toEqual({ a: 1 })
  })

  it('超时:reject,且之后迟到的响应到了不炸(不对已 settle 的 promise 再 resolve)', async () => {
    vi.useFakeTimers()
    try {
      const { rpc, sent } = makeRpc()
      const p = rpc.request('slow', {}, 50)
      const id = lastSentId(sent)

      const assertion = expect(p).rejects.toThrow(/slow/)
      await vi.advanceTimersByTimeAsync(60)
      await assertion

      // 迟到的响应——不应该抛异常,也不应该让 promise 的状态发生任何变化(它已经 reject 过了)
      expect(() => {
        rpc.receive(rawFrame(JSON.stringify({ jsonrpc: '2.0', id, result: 'too late' })))
      }).not.toThrow()
    } finally {
      vi.useRealTimers()
    }
  })

  it('超时错误里带得上 method 和毫秒数', async () => {
    vi.useFakeTimers()
    try {
      const { rpc } = makeRpc()
      const p = rpc.request('textDocument/definition', {}, 123)
      const assertion = expect(p).rejects.toThrow(/textDocument\/definition/)
      const assertion2 = expect(p).rejects.toThrow(/123/)
      await vi.advanceTimersByTimeAsync(130)
      await assertion
      await assertion2
    } finally {
      vi.useRealTimers()
    }
  })

  it('dispose 把所有在途请求全部 reject,理由带上 reason', async () => {
    const { rpc } = makeRpc()
    const p1 = rpc.request('a', {}, 10000)
    const p2 = rpc.request('b', {}, 10000)

    rpc.dispose('进程退出')

    await expect(p1).rejects.toThrow(/进程退出/)
    await expect(p2).rejects.toThrow(/进程退出/)
  })

  it('通知(无 id)走 onNotification,不走请求配对', () => {
    const onNotification = vi.fn()
    const { rpc } = makeRpc(onNotification)

    rpc.receive(rawFrame(JSON.stringify({ jsonrpc: '2.0', method: 'window/logMessage', params: { msg: 'hi' } })))

    expect(onNotification).toHaveBeenCalledWith('window/logMessage', { msg: 'hi' })
  })

  it('server 反向请求(有 id 有 method)走 onRequest', () => {
    const onRequest = vi.fn()
    const { rpc } = makeRpc(undefined, onRequest)

    rpc.receive(
      rawFrame(
        JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'window/workDoneProgress/create', params: { token: 't' } })
      )
    )

    expect(onRequest).toHaveBeenCalledWith('window/workDoneProgress/create', { token: 't' }, 'srv-1')
  })

  it('respond() 把结果带着 id 发回去(回应 server 的反向请求)', () => {
    const { rpc, sent } = makeRpc()
    rpc.respond(42, { ok: true })

    expect(sent).toHaveLength(1)
    const headerEnd = sent[0]!.indexOf('\r\n\r\n')
    const body = JSON.parse(sent[0]!.subarray(headerEnd + 4).toString('utf8'))
    expect(body).toEqual({ jsonrpc: '2.0', id: 42, result: { ok: true } })
  })

  it('id 自增,且不和 server 自己发来的反向请求 id 撞', async () => {
    const onRequest = vi.fn()
    const { rpc, sent } = makeRpc(undefined, onRequest)

    // 两个请求故意不 await、也不处理结果——这条用例只关心 id 怎么分配,真正的收尾
    // (避免遗留定时器 / unhandled rejection)靠最后的 dispose() + catch 兜底。
    const p1 = rpc.request('a', {}, 1000).catch(() => {})
    const p2 = rpc.request('b', {}, 1000).catch(() => {})

    const ids = sent.map((buf) => {
      const headerEnd = buf.indexOf('\r\n\r\n')
      return (JSON.parse(buf.subarray(headerEnd + 4).toString('utf8')) as LspMessage).id
    })
    expect(ids[0]).toBe(1)
    expect(ids[1]).toBe(2)

    // server 用它自己的 id 空间发反向请求,即便数值上和我们的请求 id 撞了也不会被误配对成响应
    rpc.receive(rawFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'window/showMessageRequest', params: {} })))
    expect(onRequest).toHaveBeenCalledWith('window/showMessageRequest', {}, 1)

    rpc.dispose('test cleanup')
    await Promise.all([p1, p2])
  })
})
