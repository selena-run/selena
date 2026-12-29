import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// 桩掉 execFile:这里验的是"osascript 回了什么 ⇒ 我们回什么",以及该不该 spawn。
// 真机上的 AppleScript 行为(授权框、脚本能不能编过)留到 Selena.app 身份下统一验。
type Reply = { err?: Error | null; stdout?: string; stderr?: string }
const calls: { file: string; args: string[]; opts: Record<string, unknown> }[] = []
let reply: Reply = {}

vi.mock('child_process', () => ({
  execFile: (
    file: string,
    args: string[],
    opts: Record<string, unknown>,
    cb: (err: Error | null, stdout: string, stderr: string) => void
  ) => {
    calls.push({ file, args, opts })
    const r = reply
    setTimeout(() => cb(r.err ?? null, r.stdout ?? '', r.stderr ?? ''), 0)
    return {}
  }
}))

import { readBrowserTab, isReadableBrowser, browserTabScript, _resetForTest, TITLE_MAX } from './browser-tab'

const SEP = '\u001f'
const realPlatform = process.platform
function setPlatform(p: string): void {
  Object.defineProperty(process, 'platform', { value: p, configurable: true })
}
function fail(stderr: string, extra: Record<string, unknown> = {}): Reply {
  const err = Object.assign(new Error(`Command failed: osascript\n${stderr}`), { code: 1, ...extra })
  return { err, stderr }
}

beforeEach(() => {
  calls.length = 0
  reply = {}
  _resetForTest()
  setPlatform('darwin')
})
afterEach(() => setPlatform(realPlatform))

describe('isReadableBrowser', () => {
  it('只认 Chrome 和 Safari', () => {
    expect(isReadableBrowser('com.google.Chrome')).toBe(true)
    expect(isReadableBrowser('com.apple.Safari')).toBe(true)
    expect(isReadableBrowser('org.mozilla.firefox')).toBe(false)
    expect(isReadableBrowser('toString')).toBe(false)
  })
})

describe('脚本', () => {
  it('按 bundle id 寻址,先判 running 再 tell,Chrome 用 active tab / title', () => {
    const s = browserTabScript('com.google.Chrome')
    expect(s).toContain('if application id "com.google.Chrome" is not running then return')
    expect(s).toContain('tell application id "com.google.Chrome"')
    expect(s).toContain('set t to title of active tab of front window')
    expect(s).toContain('set u to URL of active tab of front window')
    expect(s).toContain('character id 31')
    expect(s.indexOf('is not running')).toBeLessThan(s.indexOf('tell application'))
  })
  it('Safari 用 current tab / name', () => {
    const s = browserTabScript('com.apple.Safari')
    expect(s).toContain('tell application id "com.apple.Safari"')
    expect(s).toContain('set t to name of current tab of front window')
    expect(s).toContain('set u to URL of current tab of front window')
  })
})

describe('readBrowserTab', () => {
  it('Chrome 正常:一次 spawn,绝对路径 osascript,首次 90s 超时(等授权框)、读成功后 3s,去掉 ELECTRON_RUN_AS_NODE', async () => {
    reply = { stdout: `Pull requests · selena${SEP}https://github.com/org/selena/pulls?q=secret\n` }
    const r = await readBrowserTab('com.google.Chrome')
    expect(r).toEqual({ status: 'ok', host: 'github.com', title: 'Pull requests · selena' })
    expect(calls).toHaveLength(1)
    expect(calls[0].file).toBe('/usr/bin/osascript')
    expect(calls[0].args).toEqual(['-e', browserTabScript('com.google.Chrome')])
    expect(calls[0].opts.timeout).toBe(90_000)
    const env = calls[0].opts.env as Record<string, string | undefined>
    expect('ELECTRON_RUN_AS_NODE' in env ? env.ELECTRON_RUN_AS_NODE : undefined).toBeUndefined()
    await readBrowserTab('com.google.Chrome')
    expect(calls[1].opts.timeout).toBe(3000)
  })

  it('Safari 正常,标题里带特殊字符(引号、竖线、emoji、制表符)原样保留', async () => {
    const title = `"引号" & 'single' | a\tb — 🚀 <x>`
    reply = { stdout: `${title}${SEP}https://developer.apple.com/documentation/foo#bar\n` }
    const r = await readBrowserTab('com.apple.Safari')
    expect(r).toEqual({ status: 'ok', host: 'developer.apple.com', title })
  })

  it('URL 只剩 host:路径、查询串、片段、账号都不出现在结果里', async () => {
    reply = { stdout: `t${SEP}https://user:pw@docs.example.com:8443/d/SECRET-DOC?token=abc#frag\n` }
    const r = await readBrowserTab('com.google.Chrome')
    expect(r).toEqual({ status: 'ok', host: 'docs.example.com:8443', title: 't' })
    const s = JSON.stringify(r)
    for (const leak of ['SECRET-DOC', 'token', 'abc', 'frag', 'user', 'pw']) expect(s).not.toContain(leak)
  })

  it('URL 解析不了 / 空白页 / file:// ⇒ host 为空串', async () => {
    for (const url of ['', 'not a url', 'about:blank', 'file:///Users/me/secret.pdf']) {
      reply = { stdout: `新标签页${SEP}${url}\n` }
      const r = await readBrowserTab('com.google.Chrome')
      expect(r).toEqual({ status: 'ok', host: '', title: '新标签页' })
    }
  })

  it(`标题截到 ${TITLE_MAX} 个字符,不切坏 emoji`, async () => {
    const long = '🚀'.repeat(TITLE_MAX + 30)
    reply = { stdout: `${long}${SEP}https://a.com/\n` }
    const r = await readBrowserTab('com.google.Chrome')
    if (r.status !== 'ok') throw new Error(r.status)
    expect(Array.from(r.title)).toHaveLength(TITLE_MAX)
    expect(r.title).toBe('🚀'.repeat(TITLE_MAX))
  })

  it('-1743 ⇒ denied,之后对该浏览器不再 spawn;别的浏览器不受影响', async () => {
    reply = fail('0:120: execution error: Not authorized to send Apple events to Google Chrome. (-1743)')
    expect(await readBrowserTab('com.google.Chrome')).toEqual({ status: 'denied' })
    expect(calls).toHaveLength(1)

    reply = { stdout: `x${SEP}https://a.com/\n` }
    expect(await readBrowserTab('com.google.Chrome')).toEqual({ status: 'denied' })
    expect(await readBrowserTab('com.google.Chrome')).toEqual({ status: 'denied' })
    expect(calls).toHaveLength(1)

    expect(await readBrowserTab('com.apple.Safari')).toEqual({ status: 'ok', host: 'a.com', title: 'x' })
    expect(calls).toHaveLength(2)

    _resetForTest()
    expect((await readBrowserTab('com.google.Chrome')).status).toBe('ok')
    expect(calls).toHaveLength(3)
  })

  it('只有英文原话、没有错误码也认成 denied', async () => {
    reply = fail('execution error: Not authorized to send Apple events to Safari.')
    expect(await readBrowserTab('com.apple.Safari')).toEqual({ status: 'denied' })
  })

  it('没有窗口(脚本哨兵)⇒ error,不是 denied,下次照样 spawn', async () => {
    reply = { stdout: 'selena:no-window\n' }
    expect(await readBrowserTab('com.google.Chrome')).toEqual({ status: 'error', message: '浏览器没有打开的窗口' })
    await readBrowserTab('com.google.Chrome')
    expect(calls).toHaveLength(2)
  })

  it('没有窗口(AppleScript 报 -1719 兜底)⇒ error', async () => {
    reply = fail("0:80: execution error: Google Chrome got an error: Can't get window 1. Invalid index. (-1719)")
    expect(await readBrowserTab('com.google.Chrome')).toEqual({ status: 'error', message: '浏览器没有打开的窗口' })
  })

  it('浏览器已经退出 ⇒ error(脚本不会替他拉起来)', async () => {
    reply = { stdout: 'selena:not-running\n' }
    expect(await readBrowserTab('com.apple.Safari')).toEqual({ status: 'error', message: '浏览器已经不在运行' })
  })

  it('Firefox / 随便什么 App ⇒ unsupported,不 spawn', async () => {
    expect(await readBrowserTab('org.mozilla.firefox')).toEqual({ status: 'unsupported' })
    expect(await readBrowserTab('com.selena.app')).toEqual({ status: 'unsupported' })
    expect(calls).toHaveLength(0)
  })

  it('超时被掐 ⇒ error,不记 denied', async () => {
    reply = fail('', { killed: true, signal: 'SIGKILL', code: null })
    const r = await readBrowserTab('com.google.Chrome')
    expect(r.status).toBe('error')
    if (r.status === 'error') expect(r.message).toContain('超时')
    reply = { stdout: `x${SEP}https://a.com/\n` }
    expect((await readBrowserTab('com.google.Chrome')).status).toBe('ok')
  })

  it('其他报错 ⇒ error,message 取 stderr 最后一行', async () => {
    reply = fail('0:10: execution error: Google Chrome got an error: AppleEvent timed out. (-1712)')
    const r = await readBrowserTab('com.google.Chrome')
    expect(r).toEqual({
      status: 'error',
      message: '0:10: execution error: Google Chrome got an error: AppleEvent timed out. (-1712)'
    })
  })

  it('输出认不出来(没有分隔符)⇒ error', async () => {
    reply = { stdout: 'garbage\n' }
    expect((await readBrowserTab('com.google.Chrome')).status).toBe('error')
  })

  it('非 darwin ⇒ unsupported,不 spawn', async () => {
    for (const p of ['linux', 'win32']) {
      setPlatform(p)
      expect(await readBrowserTab('com.google.Chrome')).toEqual({ status: 'unsupported' })
      expect(await readBrowserTab('com.apple.Safari')).toEqual({ status: 'unsupported' })
    }
    expect(calls).toHaveLength(0)
  })
})
