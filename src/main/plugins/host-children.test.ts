import * as realCp from 'node:child_process'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reapChildren, trackChildren, type ChildNote } from './host-children'
import { startHostSession, type HostProc } from './host-session'
import type { HostToMain, MainToHost } from './protocol'

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function fakeCp(pid: number | undefined) {
  const children: EventEmitter[] = []
  const make = vi.fn((..._args: unknown[]) => {
    const c = Object.assign(new EventEmitter(), { pid })
    children.push(c)
    return c
  })
  const exec = Object.assign(vi.fn(make), { [promisify.custom]: () => 'custom' })
  return { mod: { spawn: make, exec, execFile: vi.fn(make), fork: vi.fn(make) }, children }
}

describe('trackChildren', () => {
  it('起一个报一个:pid、归到哪个插件、detached 记成进程组;退了报退出', () => {
    const { mod, children } = fakeCp(4242)
    const onSpawn = vi.fn()
    const onExit = vi.fn()
    trackChildren(mod as never, { onSpawn, onExit, attribute: (s) => (s?.includes('host-children.test') ? 'p1' : null) })
    mod.spawn('sleep', ['1'], { detached: true })
    mod.execFile('x', [])
    expect(onSpawn.mock.calls.map((c) => c[0])).toEqual([
      { pid: 4242, group: process.platform !== 'win32', plugin: 'p1' },
      { pid: 4242, group: false, plugin: 'p1' }
    ])
    children[0].emit('exit', 0)
    expect(onExit).toHaveBeenCalledWith(4242)
  })

  it('spawn 失败(pid 是 undefined)不登记', () => {
    const { mod } = fakeCp(undefined)
    const onSpawn = vi.fn()
    trackChildren(mod as never, { onSpawn, onExit: vi.fn(), attribute: () => null })
    mod.spawn('nope')
    expect(onSpawn).not.toHaveBeenCalled()
  })

  it('exec 身上的 promisify.custom 跟过去;重复安装不包两层', () => {
    const { mod } = fakeCp(1)
    const onSpawn = vi.fn()
    trackChildren(mod as never, { onSpawn, onExit: vi.fn(), attribute: () => null })
    trackChildren(mod as never, { onSpawn, onExit: vi.fn(), attribute: () => null })
    expect((mod.exec as unknown as Record<symbol, () => string>)[promisify.custom]()).toBe('custom')
    mod.spawn('a')
    expect(onSpawn).toHaveBeenCalledTimes(1)
  })
})

describe('reapChildren', () => {
  afterEach(() => vi.useRealTimers())

  it('活着的发 SIGTERM(进程组用负 pid),死了的跳过;宽限期后还活着的补 SIGKILL', () => {
    vi.useFakeTimers()
    const live = new Set([10, -20])
    const kill = vi.fn((pid: number, sig?: NodeJS.Signals | 0) => {
      if (!live.has(pid)) throw new Error('ESRCH')
      if (sig === 'SIGTERM' && pid === 10) live.delete(10) // 10 听 SIGTERM,-20 不听
      return true
    })
    const kids: ChildNote[] = [
      { pid: 10, group: false, plugin: 'a' },
      { pid: 20, group: true, plugin: 'b' },
      { pid: 30, group: false, plugin: 'c' }
    ]
    const got = reapChildren(kids, kill, 2000)
    expect(got.map((k) => k.pid)).toEqual([10, 20])
    expect(kill).toHaveBeenCalledWith(10, 'SIGTERM')
    expect(kill).toHaveBeenCalledWith(-20, 'SIGTERM')
    expect(kill).not.toHaveBeenCalledWith(30, 'SIGTERM')
    expect(kill).not.toHaveBeenCalledWith(expect.anything(), 'SIGKILL')
    vi.advanceTimersByTime(2000)
    expect(kill).toHaveBeenCalledWith(-20, 'SIGKILL')
    expect(kill).not.toHaveBeenCalledWith(10, 'SIGKILL')
  })

  // 不 mock 的那一条:真 child_process(浅拷贝,不动 worker 里那份)、真进程、真信号。
  it('真跑:包过的 spawn 起的 sleep(普通的 + detached 的),reap 之后都没了', async () => {
    if (process.platform === 'win32') return
    const cp = { ...realCp }
    const notes: ChildNote[] = []
    trackChildren(cp, { onSpawn: (n) => notes.push(n), onExit: () => {}, attribute: () => 'real' })
    const a = cp.spawn('sleep', ['30'], { stdio: 'ignore' })
    const b = cp.spawn('sleep', ['31'], { stdio: 'ignore', detached: true })
    b.unref()
    const [pa, pb] = [a.pid ?? -1, b.pid ?? -1]
    expect(notes.map((n) => [n.pid, n.group])).toEqual([
      [pa, false],
      [pb, true]
    ])
    expect(alive(pa) && alive(pb)).toBe(true)
    const gone = Promise.all([a, b].map((c) => new Promise((r) => c.once('exit', r))))
    expect(reapChildren(notes).length).toBe(2)
    await gone
    expect(alive(pa)).toBe(false)
    expect(alive(pb)).toBe(false)
  })
})

describe('host-session 记账 + 宿主退出后回收', () => {
  function fakeProc() {
    let onMsg: (m: HostToMain) => void = () => {}
    let onExit: (c: number | null) => void = () => {}
    const proc: HostProc = {
      pid: 1,
      postMessage: (_m: MainToHost) => {},
      postInit: () => [],
      onMessage: (cb) => (onMsg = cb),
      onExit: (cb) => (onExit = cb),
      onStderr: () => {},
      kill: () => onExit(null)
    }
    return { proc, send: (m: HostToMain) => onMsg(m), exit: (c: number | null) => onExit(c) }
  }

  it('报过退出的不收;没报的收掉并记一条 warn 给那个插件', () => {
    const f = fakeProc()
    const kill = vi.fn(() => true)
    const logs: Array<[string | null, string, string]> = []
    startHostSession({
      spawn: () => f.proc,
      apiVersion: '0.1.0',
      specs: [],
      handleRequest: async () => null,
      killPid: kill,
      events: {
        onActivating() {},
        onActivated() {},
        onSettled() {},
        onLog: (p, l, t) => logs.push([p, l, t]),
        onExit() {}
      }
    })
    f.send({ t: 'ready' })
    f.send({ t: 'child', pid: 501, group: false, plugin: 'lark' })
    f.send({ t: 'child', pid: 502, group: true, plugin: 'agenda' })
    f.send({ t: 'child-exit', pid: 501 })
    f.exit(9)
    expect(kill).not.toHaveBeenCalledWith(501, expect.anything())
    expect(kill).toHaveBeenCalledWith(-502, 'SIGTERM')
    expect(logs).toEqual([['agenda', 'warn', expect.stringContaining('502(进程组)')]])
  })
})
