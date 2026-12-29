// 往 html 预览响应里注桥 —— 这份测试钉的全是**注错了不会报错、只会静默改坏页面**的事。
//
// 为什么值得一份专门的测试:这段代码碰的是"用户自己写的那份 html 的字节"。注错的后果不是
// 抛异常,而是:
//   ① 整页乱码(把 `<meta charset>` 挤出了 Chromium 前 1024 字节的嗅探窗口);
//   ② 页面自己的脚本被劈成两半(插入点算到了某段内联脚本的中间);
//   ③ 非 utf8 的老稿子被 decode → encode 一趟弄坏;
//   ④ 观感变了(插进了 `<body>`,`body > *:first-child` 那类规则跟着变)。
// 四条各有一条测试,理由都写在那一条上。

import { describe, it, expect } from 'vitest'
import { bridgeInjectingStream, bridgeInsertOffset, injectable, spliceBridge } from './preview-bridge'
import { PREVIEW_BRIDGE_KEY } from '../shared/preview-bridge'

const buf = (s: string): Buffer => Buffer.from(s, 'utf8')

/**
 * 把注进去的那一段**抠掉**,拿回本该一字不差的原文。
 *
 * 这是这份测试里最有价值的一个断言方式:「抠掉插入片段之后逐字节等于原文」一次性钉住了
 * 「没多改一个字节」「没 decode 过」「插的就是一整块」三件事。
 */
const withoutTag = (out: Buffer): Buffer => {
  const s = out.toString('latin1')
  const a = s.indexOf('\n<script>')
  const b = s.indexOf('</script>\n') + '</script>\n'.length
  expect(a).toBeGreaterThanOrEqual(0)
  return Buffer.concat([out.subarray(0, a), out.subarray(b)])
}

describe('injectable', () => {
  it('只认 text/html', () => {
    expect(injectable('text/html; charset=utf-8')).toBe(true)
    expect(injectable('TEXT/HTML')).toBe(true)
    // ★ xhtml **不注**:XML 解析下 script 里的 `<` 要 CDATA 包着才合法(shared/preview-bridge.ts 的 ③)。
    expect(injectable('application/xhtml+xml; charset=utf-8')).toBe(false)
    expect(injectable('text/css; charset=utf-8')).toBe(false)
    expect(injectable('application/pdf')).toBe(false)
    expect(injectable('')).toBe(false)
  })
})

describe('bridgeInsertOffset', () => {
  it('插在 <head> 的后面', () => {
    const src = buf('<!doctype html><html><head><title>x</title></head><body>hi</body></html>')
    expect(bridgeInsertOffset(src)).toBe(src.indexOf('<title>'))
  })

  it('★ 有 <meta charset> 时插在**它后面** —— 不然整页乱码(见文件头 ①)', () => {
    const src = buf('<!doctype html><html><head><meta charset="gb18030"><title>x</title></head>')
    expect(bridgeInsertOffset(src)).toBe(src.indexOf('<title>'))
  })

  it('★ `charset` 出现在 head 里某段内联脚本的字符串里 ⇒ 不认(见文件头 ②)', () => {
    // 这里"下一个 `>`"是 `a>b` 里的那个 —— 认了就把人家的脚本劈成两半。
    const src = buf('<html><head><script>var a="charset";if(a>b){}</script></head>')
    expect(bridgeInsertOffset(src)).toBe(src.indexOf('<script>'))
  })

  it('没有 head 就退 <html>,没有 html 就退 doctype,什么都没有就插最前面', () => {
    expect(bridgeInsertOffset(buf('<html><body>hi'))).toBe('<html>'.length)
    expect(bridgeInsertOffset(buf('<!DOCTYPE html>\n<body>hi'))).toBe('<!DOCTYPE html>'.length)
    expect(bridgeInsertOffset(buf('<div>片段</div>'))).toBe(0)
  })

  it('大小写不敏感(HEAD / Meta CharSet 都算)', () => {
    const src = buf('<HTML><HEAD><META CharSet="utf-8"><P>x')
    expect(bridgeInsertOffset(src)).toBe(src.indexOf('<P>'))
  })
})

describe('spliceBridge', () => {
  it('插进去的是 <script>,而且带着那把钥匙', () => {
    const out = spliceBridge(buf('<html><head></head><body>hi</body></html>')).toString('utf8')
    expect(out).toContain('<script>')
    expect(out).toContain(PREVIEW_BRIDGE_KEY)
    // ★ 不许出现 `</script` 之外的第二个闭合(那说明脚本自己把注入块截断了)。
    expect(out.match(/<\/script>/g)).toHaveLength(1)
  })

  it('★ 一个字节都不插进 <body>(见文件头 ④)', () => {
    const out = spliceBridge(buf('<html><head></head><body><p>first</p></body></html>')).toString('utf8')
    // body 开始之后的部分必须和原文一模一样 —— `body > *:first-child` 还得是那个 <p>。
    expect(out.slice(out.indexOf('<body>'))).toBe('<body><p>first</p></body></html>')
  })

  it('★ 非 utf8 的字节原样保留:抠掉插入片段之后**逐字节**等于原文(见文件头 ③)', () => {
    // 「你好」的 GB18030 字节(0xc4e3 0xbac3)。decode→encode 一趟的写法在这里会变成 U+FFFD。
    const cn = Buffer.from([0xc4, 0xe3, 0xba, 0xc3])
    const src = Buffer.concat([buf('<html><head><meta charset="gb18030"></head><body>'), cn, buf('</body>')])
    const out = spliceBridge(src)
    expect(out.length).toBeGreaterThan(src.length)
    expect(withoutTag(out).equals(src)).toBe(true)
  })

  it('空响应体也不炸(0 字节 ⇒ 就只剩那段脚本)', () => {
    const out = spliceBridge(Buffer.alloc(0))
    expect(out.toString('utf8')).toContain(PREVIEW_BRIDGE_KEY)
    expect(withoutTag(out).length).toBe(0)
  })
})

describe('bridgeInjectingStream(远程那条链路)', () => {
  /** 把几个 chunk 灌进流,拿回拼好的结果。 */
  async function through(chunks: Buffer[]): Promise<Buffer> {
    const ts = bridgeInjectingStream()
    const w = ts.writable.getWriter()
    const done = (async (): Promise<Buffer> => {
      const out: Uint8Array[] = []
      const r = ts.readable.getReader()
      for (;;) {
        const { done: fin, value } = await r.read()
        if (fin) break
        if (value) out.push(value)
      }
      return Buffer.concat(out.map((u) => Buffer.from(u)))
    })()
    for (const c of chunks) await w.write(new Uint8Array(c))
    await w.close()
    return done
  }

  it('开头那一截攒起来找插入点,剩下的原样穿过去', async () => {
    const out = await through([buf('<html><head>'), buf('<title>x</title></head><body>'), buf('尾巴</body>')])
    expect(out.toString('utf8')).toContain(PREVIEW_BRIDGE_KEY)
    // 插入片段前后各带一个换行(view-source 里不像被拼过),所以找的是 `\n<script>`。
    expect(out.toString('utf8').indexOf('\n<script>')).toBe('<html><head>'.length)
    expect(out.toString('utf8')).toContain('尾巴</body>')
  })

  it('★ 跨 chunk 的 `<head>` 也认得出来(边界不许把标签劈开算)', async () => {
    const out = (await through([buf('<html><he'), buf('ad><p>x')])).toString('utf8')
    expect(out.indexOf('\n<script>')).toBe('<html><head>'.length)
  })

  it('★ chunk 里的多字节汉字跨边界也不坏(全程 Buffer,不 decode)', async () => {
    const cn = Buffer.from('中', 'utf8') // 3 字节
    const out = await through([
      Buffer.concat([buf('<html><head></head><body>'), cn.subarray(0, 1)]),
      Buffer.concat([cn.subarray(1), buf('</body>')])
    ])
    expect(out.includes(cn)).toBe(true)
  })
})
