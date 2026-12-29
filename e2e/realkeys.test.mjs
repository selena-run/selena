// 真键那一层(realkeys.mjs)的自测。这几样判错时探针不会红:闸放行了错的窗口、键码写错一位、还原漏了
// 一步 —— 都是把事情做到用户的桌面上去,跑完还一片绿。
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { appleKey, clipboardLoss, gated, inputEvents, inputSources, makeKeyboard, parseKey, readFailure } from './realkeys.mjs'

const PID = 4242
/** 假的 System Events:前台是谁由 `front` 说了算;按闸那段脚本的意思办。 */
function desk(front) {
  const sent = []
  const run = (script) => {
    const want = Number(/if f is not (\d+)/.exec(script)[1])
    if (state.front !== want) throw Object.assign(new Error('Command failed'), { stderr: `37:120: execution error: front:${state.front} (9001)\n` })
    if (state.broken) throw Object.assign(new Error('Command failed'), { stderr: `0:1: execution error: System Events got an error: ${state.broken}\n` })
    sent.push(script.split('\n')[3].trim())
  }
  const state = { front, broken: '', sent, run }
  return state
}

describe('键的写法', () => {
  it('要按给谁在最前,再是那个键,修饰键按写的次序跟在后面', () => {
    expect(appleKey('meta+alt+w', '/t/k', PID)).toBe(`do shell script "'/t/k' 4242 13 55 58"`)
    expect(appleKey('y', '/t/k', PID)).toBe(`do shell script "'/t/k' 4242 16"`)
    expect(appleKey('alt+shift+5', '/t/k', PID)).toBe(`do shell script "'/t/k' 4242 23 58 56"`)
    expect(appleKey('ctrl+space', '/t/k', PID)).toBe(`do shell script "'/t/k' 4242 49 59"`)
    expect(appleKey('escape', '/t/k', PID)).toBe(`do shell script "'/t/k' 4242 53"`)
  })
  it('修饰键的键码只在这两边各写了一份,对得上', () => {
    const swift = readFileSync(new URL('press-key.swift', import.meta.url), 'utf8')
    for (const [mod, flag] of [['meta', 'maskCommand'], ['shift', 'maskShift'], ['alt', 'maskAlternate'], ['ctrl', 'maskControl']]) {
      const code = /(\d+)"$/.exec(appleKey(`${mod}+a`, ''))[1]
      expect(swift).toContain(`${code}: .${flag}`)
    }
  })
  it('键码和 deadkey 那支在真机上问过的两个对得上(⌥U = 32、⌥C = 8)', () => {
    expect([parseKey('u').mac, parseKey('c').mac]).toEqual([32, 8])
  })
  it('没有两个键共用一个键码', () => {
    const all = [..."abcdefghijklmnopqrstuvwxyz0123456789=-][';\\,/.`", 'enter', 'tab', 'space', 'backspace', 'escape', 'f3', 'f4', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown']
    expect(new Set(all.map((k) => parseKey(k).mac)).size).toBe(all.length)
  })
  it('认不得的键、修饰键当场抛', () => {
    expect(() => appleKey('meta+num')).toThrow('meta+num')
    expect(() => appleKey('cmd+z')).toThrow('cmd+z')
  })
  it('合成键:可见字符带一条 char,带 ⌘⌃⌥ 的不带', () => {
    expect(inputEvents('ctrl+k')).toEqual([
      { type: 'keyDown', keyCode: 'k', code: 'KeyK', modifiers: ['control'] },
      { type: 'keyUp', keyCode: 'k', code: 'KeyK', modifiers: ['control'] }
    ])
    expect(inputEvents('shift+a').map((e) => [e.type, e.keyCode])).toEqual([['keyDown', 'a'], ['char', 'A'], ['keyUp', 'a']])
    expect(inputEvents('space').map((e) => e.keyCode)).toEqual(['Space', ' ', 'Space'])
    expect(inputEvents('arrowleft').map((e) => e.type)).toEqual(['keyDown', 'keyUp'])
  })
})

describe('闸', () => {
  it('看前台和发键在同一段脚本里,前台那一问排在前面', () => {
    const s = gated(PID, appleKey('w', '/t/k', PID)).split('\n')
    expect(s[0]).toBe('tell application "System Events"')
    expect(s.findIndex((l) => l.includes('frontmost is true'))).toBeLessThan(s.findIndex((l) => l.includes('/t/k')))
    expect(s.find((l) => l.includes('9001'))).toContain(`f is not ${PID}`)
  })

  it('★ 前台是被测的应用才发', async () => {
    const d = desk(PID)
    const kb = makeKeyboard({ pid: PID, run: d.run, tool: '/t/k', stop: vi.fn() })
    await kb.press('ctrl+f')
    expect(d.sent).toEqual([appleKey('ctrl+f', '/t/k', PID)])
  })

  it('★ 前台换了人:一记都不发、立刻收场;人切回来也不再发', async () => {
    const d = desk(999)
    const stop = vi.fn()
    const kb = makeKeyboard({ pid: PID, run: d.run, tool: '/t/k', stop, who: () => '备忘录' })
    await expect(kb.press('ctrl+f')).rejects.toThrow('备忘录')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(stop.mock.calls[0][0]).toMatch(/备忘录.*999.*4242.*没有发出去/)
    d.front = PID
    await expect(kb.press('ctrl+f')).rejects.toThrow('已经停下了')
    await expect(kb.menu('Edit', 'Undo')).rejects.toThrow('已经停下了')
    expect(d.sent).toEqual([])
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('★ 前台没变、键盘焦点在浮窗里(聚焦搜索):同样一记都不发', async () => {
    const d = desk(PID)
    const stop = vi.fn()
    let blocked = '键盘焦点不在它的窗口上'
    const kb = makeKeyboard({ pid: PID, run: d.run, tool: '/t/k', stop, ready: async () => blocked })
    await expect(kb.press('ctrl+f')).rejects.toThrow('键盘焦点不在')
    expect(stop.mock.calls[0][0]).toMatch(/键盘焦点不在.*ctrl\+f 没有发出去/)
    blocked = ''
    await expect(kb.press('ctrl+f')).rejects.toThrow('已经停下了')
    expect(d.sent).toEqual([])
  })

  it('点菜单也过同一道闸;点不到只红这一条,不停整支', async () => {
    const d = desk(PID)
    const stop = vi.fn()
    const kb = makeKeyboard({ pid: PID, run: d.run, tool: '/t/k', stop })
    d.broken = "Can't get menu item"
    await expect(kb.menu('Edit', 'Undo')).rejects.toThrow("Can't get menu item")
    d.broken = ''
    await kb.menu('Edit', 'Undo')
    expect(d.sent).toEqual([`click menu item "Undo" of menu 1 of menu bar item "Edit" of menu bar 1 of (first process whose unix id is ${PID})`])
    d.front = 1
    await expect(kb.menu('Edit', 'Undo')).rejects.toThrow('pid=1')
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('没有辅助功能权限:停,并说去哪儿给', async () => {
    const d = desk(PID)
    const stop = vi.fn()
    d.broken = 'not allowed to post keys (Accessibility)'
    await expect(makeKeyboard({ pid: PID, run: d.run, tool: '/t/k', stop }).press('ctrl+f')).rejects.toThrow('not allowed')
    expect(stop.mock.calls[0][0]).toContain('辅助功能')
  })

  it('★ 收不回来的那几记要在调用处写明', async () => {
    const d = desk(PID)
    const kb = makeKeyboard({ pid: PID, run: d.run, tool: '/t/k', stop: vi.fn() })
    for (const k of ['meta+q', 'meta+h', 'meta+alt+w', 'meta+w']) await expect(kb.press(k)).rejects.toThrow('danger')
    expect(d.sent).toEqual([])
    await kb.press('meta+h', { danger: true })
    expect(d.sent).toEqual([appleKey('meta+h', '/t/k', PID)])
  })

  it('读得懂 osascript 的两种报错', () => {
    expect(readFailure('12:40: execution error: front:501 (9001)\n')).toEqual({ front: 501 })
    expect(readFailure('Command failed\n1:2: execution error: System Events got an error: nope (-1728)\n')).toEqual({ error: 'System Events got an error: nope (-1728)' })
  })
})

describe('还原', () => {
  /** 假的输入源小工具。`deaf` = 换不动(系统没理)。 */
  const tool = (now, enabled, deaf = false) => {
    const calls = []
    const run = (cmd, id) => {
      if (cmd === 'current') return now
      calls.push(`${cmd} ${id}`)
      if (cmd === 'enabled') return enabled.has(id) ? 'yes' : 'no'
      if (cmd === 'select' && !deaf) enabled.add((now = id))
      if (cmd === 'disable') enabled.delete(id)
      return 'ok'
    }
    return { run, calls }
  }

  it('★ 换回原来那个,只关掉我们自己打开的', () => {
    const on = new Set(['rime', 'pinyin'])
    const src = inputSources(tool('rime', on).run)
    src.select('abc')
    src.select('pinyin')
    expect(src.restore()).toContain('rime')
    expect([...on]).toEqual(['rime', 'pinyin'])
    expect(src.current()).toBe('rime')
  })
  it('没换过就不动它', () => {
    const t = tool('rime', new Set(['rime']))
    expect(inputSources(t.run).restore()).toBe('')
    expect(t.calls).toEqual([])
  })
  it('★ 没换回去要抛,不能装作还原了', () => {
    let now = 'rime'
    const src = inputSources((cmd, id) => (cmd === 'current' ? now : cmd === 'enabled' ? 'yes' : id === 'abc' ? (now = id) : 'ok'))
    src.select('abc')
    expect(() => src.restore()).toThrow('现在是 abc')
  })
  it('临时启用的那个关不上:说清是它没关上,别说成输入法没换回去', () => {
    let now = 'rime'
    const src = inputSources((cmd, id) => {
      if (cmd === 'current') return now
      if (cmd === 'enabled') return 'no'
      if (cmd === 'disable') throw new Error('disable failed: -50')
      return (now = id)
    })
    src.select('wubi')
    expect(src.restore()).toMatch(/已经换回 rime.*wubi.*没关上/)
  })
  it('剪贴板里还原不了的东西点得出名', () => {
    expect(clipboardLoss('«class utf8», 12, «class ut16», 26, string, 12, Unicode text, 24')).toEqual([])
    expect(clipboardLoss('«class PNGf», 9000, «class 8BPS», 1, TIFF picture, 88')).toEqual(['图片'])
    expect(clipboardLoss('«class furl», 80, «class HTML», 5, string, 3')).toEqual(['文件', '文字的格式'])
  })
})

// 还原挂在进程退出上,所以得让一个真的进程真的退一次:假的 osascript / pbcopy / 输入源小工具摆在 PATH 最前面,
// 平台说成 darwin,跑的就是 Mac 上那条路。harness 那句「不是清理失败就原样抛」也照着挂上 —— 就是它让
// node 以 7 退出、一个 exit 钩子都不跑。
describe('一整场:怎么停都要把输入法和剪贴板还回去', () => {
  const dirs = []
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

  /** 起一支假探针。`body` 是它的正文;返回它的输出、退出码,和退出以后桌面上剩下的样子。 */
  const stage = (body, { cap = 600, clip = '他复制的字', osa = 'echo 1' } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'selena-realkeys-'))
    dirs.push(dir)
    const at = (n) => join(dir, n)
    const bin = (name, sh) => {
      writeFileSync(at(name), `#!/bin/sh\n${sh}\n`)
      chmodSync(at(name), 0o755)
    }
    writeFileSync(at('source'), 'rime')
    writeFileSync(at('clip'), clip)
    writeFileSync(at('copied'), '')
    bin('tool', `case "$1" in current) cat "${at('source')}";; enabled) echo yes;; select) printf %s "$2" > "${at('source')}";; esac`)
    bin('swiftc', `cp "${at('tool')}" "$3"`)
    bin('pbpaste', `cat "${at('clip')}"`)
    bin('pbcopy', `cat > "${at('clip')}"; echo x >> "${at('copied')}"`)
    bin('osascript', osa)
    writeFileSync(
      at('probe.mjs'),
      `Object.defineProperty(process, 'platform', { value: 'darwin' })
       const real = setTimeout
       globalThis.setTimeout = (fn, ms) => real(fn, ms / 20)
       process.on('uncaughtException', (e) => { throw e })
       const { ABC, openStage, writeClipboard } = await import(${JSON.stringify(new URL('realkeys.mjs', import.meta.url).href)})
       const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
       const stage = await openStage({ seconds: 1, cap: ${cap}, report: () => console.log('打出跑过的那几条') })
       const app = { evaluate: async () => 1, close: () => new Promise(() => {}) }
       ${body}`
    )
    const r = spawnSync(process.execPath, [at('probe.mjs')], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir } })
    return { out: r.stdout, err: r.stderr, code: r.status, source: readFileSync(at('source'), 'utf8'), clip: readFileSync(at('clip'), 'utf8'), copied: readFileSync(at('copied'), 'utf8') }
  }

  it('★ 断言外面抛了(等不到某个选择器):照样还原,打出跑过的,非零退出', () => {
    const r = stage(`stage.source.select(ABC); writeClipboard('布景的字'); throw new Error('等不到 .magit')`)
    expect(r.out).toContain('等不到 .magit')
    expect(r.out).toContain('打出跑过的那几条')
    expect({ code: r.code, source: r.source, clip: r.clip }).toEqual({ code: 1, source: 'rime', clip: '他复制的字' })
  })

  it('★ 到时长上限:说了停,主流程就一步都不再走 —— 不然它会把刚还原的输入法又切走', () => {
    const r = stage(`await stage.keyboard({ app }); for (;;) { stage.source.select(ABC); writeClipboard('布景的字'); console.log('走了一步'); await sleep(200) }`, { cap: 10 })
    const [before, after] = r.out.split('停下了')
    expect(before).toContain('走了一步')
    expect(after).not.toContain('走了一步')
    expect(after).toContain('打出跑过的那几条')
    expect({ code: r.code, source: r.source, clip: r.clip }).toEqual({ code: 1, source: 'rime', clip: '他复制的字' })
  })

  it.each(['SIGINT', 'SIGTERM'])('★ 被 %s 打断(Ctrl+C、从外面停掉):照样还原', (sig) => {
    const r = stage(`stage.source.select(ABC); writeClipboard('布景的字'); process.kill(process.pid, '${sig}'); await sleep(9000)`)
    expect({ code: r.code, source: r.source, clip: r.clip }).toEqual({ code: 130, source: 'rime', clip: '他复制的字' })
  })

  it.each([
    ['访达', true],
    ['微信', false]
  ])('★ 自己切去访达再回来,切过去之后前台是「%s」(不是访达 = 人自己切走了,不去抢):接着走 %s', (front, on) => {
    const osa = `case "$*" in *com.apple.finder*) echo 访达;; *'name of first process whose frontmost'*) echo ${front};; *) echo 1;; esac`
    const r = stage(`const kb = await stage.keyboard({ app }); await kb.away(); console.log('接着走'); process.exit(0)`, { osa })
    expect({ 接着走: r.out.includes('接着走'), 说了是谁: r.out.includes(`前台却是「${front}」`), code: r.code }).toEqual({ 接着走: on, 说了是谁: !on, code: on ? 0 : 1 })
  })

  it('★ 剪贴板没被动过就不写它:写一遍等于把里面的图片、格式抹掉', () => {
    const r = stage(`stage.restore(); process.exit(0)`)
    expect(r.code).toBe(0)
    expect(r.copied).toBe('')
  })
})
