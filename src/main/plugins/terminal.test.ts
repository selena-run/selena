// 插件终端的状态机:open → 渲染层 attach → 退出 / 关掉 / 插件停。open() 的 Promise 四条路都要回来。
import { describe, expect, it, vi } from 'vitest'
import { createPluginTerminals, pluginTermId, type PluginTerminalStarter } from './terminal'

function setup(hasWindow = true) {
  const announce = vi.fn()
  const dismissed = vi.fn()
  const t = createPluginTerminals({ hasWindow: () => hasWindow, announce, dismissed })
  return { t, announce, dismissed }
}
const REQ = { plugin: 'p', owner: '插件 P', title: '登录', command: "'/x/claude' 'auth' 'login'", env: { A: '1' } }

/** 一个假的 pty:记下 start 收到的东西,能手动让它退出,stop 时按 terminal.ts 的 kill 那样叫一声 signal。 */
function fakePty() {
  let exit: ((i: { code: number; reason: 'exit' | 'signal' }) => void) | null = null
  const got: Array<{ command: string; env: Record<string, string> }> = []
  const stop = vi.fn(() => exit?.({ code: -1, reason: 'signal' }))
  const start: PluginTerminalStarter = (spec) => {
    got.push({ command: spec.command, env: spec.env })
    exit = spec.onExit
    return stop
  }
  return { start, stop, got, finish: (code: number) => exit?.({ code, reason: 'exit' }) }
}

describe('插件终端', () => {
  it('渲染层只拿到 termId / 标题 / 插件名;命令和 env 在 attach 时才从主进程这边交给 pty;退出码回给 open()', async () => {
    const { t, announce } = setup()
    const p = t.open(REQ)
    expect(announce).toHaveBeenCalledWith({ termId: pluginTermId('p'), plugin: 'p', owner: '插件 P', title: '登录' })
    expect(JSON.stringify(announce.mock.calls)).not.toContain('claude')
    expect(t.pending()).toHaveLength(1)
    const pty = fakePty()
    expect(t.attach(pluginTermId('p'), pty.start)).toBe(true)
    expect(pty.got).toEqual([{ command: REQ.command, env: { A: '1' } }])
    expect(t.pending()).toEqual([])
    // 同一路不许再 attach(重挂不重开)
    expect(t.attach(pluginTermId('p'), fakePty().start)).toBe(false)
    pty.finish(0)
    await expect(p).resolves.toEqual({ code: 0, reason: 'exit' })
  })

  it('不认识的 termId attach 不了(渲染层不能凭空起一路)', () => {
    const { t } = setup()
    const pty = fakePty()
    expect(t.attach('plugin-term:nobody', pty.start)).toBe(false)
    expect(pty.got).toEqual([])
  })

  it('用户关掉:回 closed(不被随后杀进程那声 signal 盖掉),pty 停掉,浮层收掉', async () => {
    const { t, dismissed } = setup()
    const p = t.open(REQ)
    const pty = fakePty()
    t.attach(pluginTermId('p'), pty.start)
    t.close(pluginTermId('p'))
    await expect(p).resolves.toEqual({ code: -1, reason: 'closed' })
    expect(pty.stop).toHaveBeenCalledTimes(1)
    expect(dismissed).toHaveBeenCalledWith(pluginTermId('p'))
  })

  it('还没起 pty 就关掉 / 插件停了 / 起不来:都回来', async () => {
    const a = setup()
    const p1 = a.t.open(REQ)
    a.t.close(pluginTermId('p'))
    await expect(p1).resolves.toEqual({ code: -1, reason: 'closed' })

    const b = setup()
    const p2 = b.t.open(REQ)
    const pty = fakePty()
    b.t.attach(pluginTermId('p'), pty.start)
    b.t.closeAllOf('p')
    await expect(p2).resolves.toEqual({ code: -1, reason: 'signal' })
    expect(pty.stop).toHaveBeenCalled()
    expect(b.dismissed).toHaveBeenCalledWith(pluginTermId('p'))

    const c = setup()
    const p3 = c.t.open(REQ)
    expect(c.t.attach(pluginTermId('p'), () => null)).toBe(false)
    await expect(p3).resolves.toEqual({ code: -1, reason: 'failed' })
  })

  it('每插件一路:还在跑时再开被拒;跑完了(浮层还开着)再开,旧浮层让位;没窗口当场拒', async () => {
    const { t, dismissed } = setup()
    const p = t.open(REQ)
    await expect(t.open(REQ)).rejects.toThrow('已经开着一路')
    const pty = fakePty()
    t.attach(pluginTermId('p'), pty.start)
    pty.finish(1)
    await expect(p).resolves.toEqual({ code: 1, reason: 'exit' })
    const again = t.open(REQ)
    expect(dismissed).toHaveBeenCalledWith(pluginTermId('p'))
    t.close(pluginTermId('p'))
    await expect(again).resolves.toMatchObject({ reason: 'closed' })
    await expect(setup(false).t.open(REQ)).rejects.toThrow('没有窗口')
  })
})
