// 从进程输出里认监听地址。
//
// 重心全在**假阳性和切块**上:认错一个端口("预览一片连接失败")比认不出来更难查,
// 而认不出来("点了 dev,预览 tab 永远不出现")是这条功能的全部价值所在。

import { describe, it, expect } from 'vitest'
import { createUrlSniffer, findLocalUrl, normalizeLocalUrl, stripAnsi } from './dev-url'

/**
 * ★ **真机 vite 的字节,一个不改。** 2026-08-21 抓的:`script -q /dev/null node -e '…'` 给一个真
 * TTY,`picocolors` 才上色(管道里 `isColorSupported` 是 false —— 这正是这个 bug 能躲过三层测试
 * 的原因)。vite 7.3.6 的 `colorUrl`(dist/node/chunks/logger.js:322)把**端口号单独加粗**:
 *
 * ```
 * const colorUrl = (url) => pc.cyan(url.replace(/:(\d+)\//, (_, port) => `:${pc.bold(port)}/`))
 * ```
 *
 * ⚠️ 谁想"顺手简化"这个常量:别把 `\x1b[1m` 挪到 URL 外面去。这条用例的全部价值就在于转义码
 * 落在 `localhost:` 和 `4173` **之间** —— 挪出去它就退化成下面那条,而真机照旧打不开预览。
 */
const VITE_PREVIEW_LINE =
  '  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m4173\x1b[22m/\x1b[39m\r\n'

describe('findLocalUrl —— 真实 dev server 的启动横幅', () => {
  it('★ vite(端口号被单独加粗,ESC 就插在 `:` 和数字之间)', () => {
    expect(findLocalUrl(VITE_PREVIEW_LINE)).toBe('http://localhost:4173/')
  })

  it('ANSI 只包在 URL 外面时,别把 \\x1b[0m 吞进 URL', () => {
    expect(findLocalUrl('  \x1b[32m➜\x1b[0m  \x1b[1mLocal\x1b[0m:   \x1b[36mhttp://localhost:5173/\x1b[0m\r\n')).toBe(
      'http://localhost:5173/'
    )
  })

  it('next / webpack-dev-server 那种带 path 的', () => {
    expect(findLocalUrl('ready - started server on http://localhost:3000/app/')).toBe('http://localhost:3000/app/')
  })

  it('★ 0.0.0.0 重写成 127.0.0.1 —— 不重写预览那道闸会整条拒掉', () => {
    // python -m http.server / flask / 一大堆 go 服务都这么打。
    expect(findLocalUrl('Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...')).toBe('http://127.0.0.1:8000/')
    expect(normalizeLocalUrl('http://0.0.0.0:8080')).toBe('http://127.0.0.1:8080')
  })

  it('IPv6 回环', () => {
    expect(findLocalUrl('listening on http://[::1]:4000')).toBe('http://[::1]:4000')
  })

  it('日志里被括号 / 引号包着的', () => {
    expect(findLocalUrl('open (http://localhost:3000) to view')).toBe('http://localhost:3000')
    expect(findLocalUrl('{"url":"http://localhost:9000/x"}')).toBe('http://localhost:9000/x')
  })

  it('中英文句末标点不算 URL 的一部分', () => {
    expect(findLocalUrl('已启动 http://localhost:5173/。')).toBe('http://localhost:5173/')
    expect(findLocalUrl('up at http://localhost:5173/.')).toBe('http://localhost:5173/')
  })

  it('取第一条(vite 的 Local 在 Network 前面)', () => {
    const banner = '➜  Local:   http://localhost:5173/\n➜  Network: http://192.168.1.9:5173/\n'
    expect(findLocalUrl(banner)).toBe('http://localhost:5173/')
  })
})

describe('findLocalUrl —— 不该认的', () => {
  it('非本机地址', () => {
    expect(findLocalUrl('deploying to http://10.0.0.4:8080/health')).toBeNull()
    expect(findLocalUrl('GET https://api.example.com:443/v1')).toBeNull()
  })

  it('没有端口的本机地址 —— 认不出监听在哪,不如不认', () => {
    expect(findLocalUrl('see http://localhost/docs')).toBeNull()
  })

  it('端口位数离谱的(时间戳、哈希里截出来的一段)', () => {
    expect(findLocalUrl('http://localhost:1234567')).not.toBe('http://localhost:1234567')
    expect(findLocalUrl('http://localhost:7')).toBeNull()
  })

  it('空输出', () => {
    expect(findLocalUrl('')).toBeNull()
    expect(findLocalUrl('npm warn config production Use `--omit=dev`')).toBeNull()
  })
})

describe('stripAnsi', () => {
  it('剥完整 CSI,块尾没收尾的片段单独交回', () => {
    expect(stripAnsi('\x1b[36mhttp://localhost:\x1b[1m4173\x1b[22m/\x1b[39m')).toEqual({
      text: 'http://localhost:4173/',
      pending: ''
    })
    expect(stripAnsi('a\x1b[1m')).toEqual({ text: 'a', pending: '' })
    expect(stripAnsi('a\x1b[')).toEqual({ text: 'a', pending: '\x1b[' })
    expect(stripAnsi('a\x1b')).toEqual({ text: 'a', pending: '\x1b' })
    expect(stripAnsi('a\x1b[1')).toEqual({ text: 'a', pending: '\x1b[1' })
  })

  it('**不**剥 OSC —— OSC 8 超链接里装着的就是一条 URL', () => {
    // 剥掉整段 OSC 会把地址一起吞掉。它落在 URL 之外时,LOCAL_URL_RE 的控制字符排除兜得住。
    const line = '\x1b]8;;http://localhost:4173/\x07点我\x1b]8;;\x07'
    expect(findLocalUrl(line)).toBe('http://localhost:4173/')
  })

  it('攒过头的片段不再当转义序列 —— 免得一段二进制垃圾把尾巴撑爆', () => {
    const junk = `\x1b[${'1;'.repeat(30)}`
    expect(stripAnsi(`a${junk}`).pending).toBe('')
  })
})

describe('createUrlSniffer —— 跨块', () => {
  it('★ URL 被切在两块之间,仍然认得出来', () => {
    const sniff = createUrlSniffer()
    expect(sniff('  ➜  Local:   http://localho')).toBeNull()
    expect(sniff('st:5173/\r\n')).toBe('http://localhost:5173/')
  })

  it('★ 切点落在端口数字中间,不许认成一个假端口', () => {
    const sniff = createUrlSniffer()
    // 这一块自己 match 得到 `http://localhost:517` —— 认了就打开一个没人听的端口。
    expect(sniff('ready at http://localhost:517')).toBeNull()
    expect(sniff('3/\r\n')).toBe('http://localhost:5173/')
  })

  it('只抓第一条:抓到之后再来什么都不认', () => {
    const sniff = createUrlSniffer()
    expect(sniff('Local: http://localhost:5173/\n')).toBe('http://localhost:5173/')
    expect(sniff('Network: http://localhost:5174/\n')).toBeNull()
    expect(sniff('restarted on http://localhost:5175/\n')).toBeNull()
  })

  it('一直没有地址的一路命令(测试、构建),永远返回 null', () => {
    const sniff = createUrlSniffer()
    for (const line of ['> vitest run\n', ' ✓ src/a.test.ts (3)\n', 'Test Files  1 passed\n']) {
      expect(sniff(line)).toBeNull()
    }
  })

  it('★ 真机 vite 的一整行(端口带加粗),一块喂进去就该认出来', () => {
    const sniff = createUrlSniffer()
    expect(sniff(VITE_PREVIEW_LINE)).toBe('http://localhost:4173/')
  })

  it('★ 切点落在转义序列中间 —— 前半截 `\\x1b[` 不许留在文本里害下一次匹配', () => {
    const sniff = createUrlSniffer()
    // `\x1b[1m` 被切成 `\x1b[` + `1m`。留着不管的话文本是 `localhost:\x1b[`,又一次失配,
    // 而且只在机器忙、恰好切在这儿时才出 —— 最难查的那类。
    expect(sniff('  \x1b[32m➜\x1b[39m  Local:   \x1b[36mhttp://localhost:\x1b[')).toBeNull()
    expect(sniff('1m4173\x1b[22m/\x1b[39m\r\n')).toBe('http://localhost:4173/')
  })

  it('切点落在 `\\x1b` 和 `[` 之间(只剩一个裸 ESC)也一样', () => {
    const sniff = createUrlSniffer()
    expect(sniff('ready at \x1b[36mhttp://localhost:\x1b')).toBeNull()
    expect(sniff('[1m5173\x1b[22m/\r\n')).toBe('http://localhost:5173/')
  })

  it('尾巴不会无限攒 —— 灌 100 块之后仍然只靠最后一截拼接', () => {
    const sniff = createUrlSniffer()
    for (let i = 0; i < 100; i++) expect(sniff(`line ${i} ${'x'.repeat(200)}\n`)).toBeNull()
    expect(sniff('➜ Local: http://localhost:5173/')).toBeNull() // 紧贴块尾,等下一块
    expect(sniff('\r\n')).toBe('http://localhost:5173/')
  })
})
