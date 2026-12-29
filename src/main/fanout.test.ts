// 扇出:窗口 + 非窗口客户端。
//
// 变异验证:把 fanout.ts 的 broadcast 改回"只发窗口"(删掉 extra 那一段)
//   → 「非窗口客户端也收得到」「一个客户端挂了不影响别人」等条变红。

import { beforeEach, describe, expect, it, vi } from 'vitest'

/** 假窗口。isDestroyed 为真的那个不该收到任何东西。 */
const windows: Array<{ isDestroyed: () => boolean; webContents: { send: (c: string, p: unknown) => void } }> = []
const winSends: Array<{ channel: string; payload: unknown }> = []

// `broadcast()` 里挂着 `noteTabBroadcast`(tab-log.ts),非 butler 的 `agent:event` 都会碰一下
// `app.getPath('userData')` 再落盘 —— 这里不关心落没落、落成什么样,只求别碰真文件系统。
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => windows },
  app: { getPath: () => '/tmp/selena-fanout-test' }
}))
vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  existsSync: () => false,
  readFileSync: () => {
    throw new Error('ENOENT')
  },
  openSync: () => 1,
  writeSync: () => 0,
  fsyncSync: () => undefined,
  closeSync: () => undefined,
  renameSync: () => undefined,
  rmSync: () => undefined,
  unlinkSync: () => undefined,
  copyFileSync: () => undefined,
  readdirSync: () => []
}))

const { addPeer, broadcast, peerCount, removePeer, __resetPeersForTest } = await import('./fanout')
const { isRunBusy } = await import('./run-busy')
const { hasBgWork } = await import('./bg-work')
const { runSuggestion } = await import('./run-suggestion')

function fakeWindow(destroyed = false): void {
  windows.push({
    isDestroyed: () => destroyed,
    webContents: { send: (channel, payload) => winSends.push({ channel, payload }) }
  })
}

/** 一个假的远程客户端,记下它收到的东西。 */
function fakePeer(id: string, opts: { alive?: boolean; throws?: boolean } = {}) {
  const got: Array<{ channel: string; payload: unknown }> = []
  addPeer({
    id,
    alive: () => opts.alive !== false,
    send: (channel, payload) => {
      if (opts.throws) throw new Error('socket 挂了')
      got.push({ channel, payload })
    }
  })
  return got
}

beforeEach(() => {
  windows.length = 0
  winSends.length = 0
  __resetPeersForTest()
})

describe('broadcast', () => {
  it('推给每个活着的窗口,跳过已销毁的', () => {
    fakeWindow()
    fakeWindow(true)
    fakeWindow()
    broadcast('tasks:event', { kind: 'change' })
    expect(winSends).toHaveLength(2)
    expect(winSends[0]).toEqual({ channel: 'tasks:event', payload: { kind: 'change' } })
  })

  it('非窗口客户端也收得到同一条', () => {
    fakeWindow()
    const phone = fakePeer('r:d-1')
    broadcast('butler:event', { kind: 'notice' })
    expect(winSends).toHaveLength(1)
    expect(phone).toEqual([{ channel: 'butler:event', payload: { kind: 'notice' } }])
  })

  // ★ 「在不在跑」的电平就挂在这条咽喉上(run-busy)。少了这条,把 broadcast 里那一行删掉
  //   不会有任何测试变红,而后果是手机点进一段正在跑的对话看不出它在跑(用户实测过一次)。
  //   ⚠️ 一个窗口、一个 peer 都没有时也要记 —— 手机没连着的那段时间正是 run 在跑的时候。
  it('顺手记下"在不在跑"的电平 —— 没有任何客户端连着也要记', () => {
    broadcast('agent:event', { kind: 'busy', runId: 't1', busy: true })
    expect(isRunBusy('t1')).toBe(true)
    broadcast('agent:event', { kind: 'busy', runId: 't1', busy: false })
    expect(isRunBusy('t1')).toBe(false)
  })

  // ★ 「猜你下一句」也挂在这条咽喉上(run-suggestion)—— 手机一轮跑完才打开对话,靠它在
  //   chat.open 回包里拿到那行灰字。删掉 broadcast 里那一行,只有这条会红。
  it('顺手记下「猜你下一句」—— 没有任何客户端连着也要记', () => {
    broadcast('agent:event', { kind: 'prompt-suggestion', runId: 't1', text: '跑一下测试' })
    expect(runSuggestion('t1')).toBe('跑一下测试')
    broadcast('agent:event', { kind: 'user', runId: 't1', text: '好' })
    expect(runSuggestion('t1')).toBeUndefined()
  })

  // ★ 中途被误清的电平要自己回来:自动压缩上报的 compact_result、SDK 的
  //   session_state_changed:idle 都会在**一轮中间**发一条 busy:false,而 busy:true 一轮
  //   只发一条。少了这段自愈,手机点进那段对话读到的是"闲着"(渲染层同一个洞:标签不转圈)。
  it('中途被清掉的电平,正在产出的事件把它抬回来', () => {
    broadcast('agent:event', { kind: 'busy', runId: 't1', busy: true })
    broadcast('agent:event', { kind: 'busy', runId: 't1', busy: false })
    broadcast('agent:event', { kind: 'thinking-start', runId: 't1' })
    expect(isRunBusy('t1')).toBe(true)
    // 一轮结束后照样会来的那些不算 —— 否则电平永远落不下去。
    broadcast('agent:event', { kind: 'busy', runId: 't1', busy: false })
    broadcast('agent:event', { kind: 'title', runId: 't1', title: '自动摘要' })
    broadcast('agent:event', { kind: 'tool', runId: 't1', toolUseId: 'x', status: 'done', label: 'run ✓' })
    expect(isRunBusy('t1')).toBe(false)
  })

  // ★ 后台活的电平挂的是**同一条**咽喉(bg-work)。和上面那条一样,把 broadcast 里那一行
  //   删掉不会有别的测试变红,而后果是手机上那条品牌流光在她派完子代理之后就熄了 ——
  //   而子代理还要再跑两分钟。
  it('顺手记下"名下还有后台活"的电平 —— 和 busy 是两条独立的线', () => {
    broadcast('agent:event', { kind: 'busy', runId: 't1', busy: true })
    broadcast('agent:event', { kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    // 这一轮结束了,但后台那件活还在 —— 两条电平各说各的,`busy:false` 动不了它。
    broadcast('agent:event', { kind: 'busy', runId: 't1', busy: false })
    expect(isRunBusy('t1')).toBe(false)
    expect(hasBgWork('t1')).toBe(true)
    broadcast('agent:event', { kind: 'bg-tasks', runId: 't1', tasks: [] })
    expect(hasBgWork('t1')).toBe(false)
  })

  it('一个窗口都没有时,客户端照样收得到(远程不依赖窗口)', () => {
    const phone = fakePeer('r:d-1')
    broadcast('memory:event', { kind: 'change' })
    expect(phone).toHaveLength(1)
  })

  it('alive() 为假的客户端被摘掉,而且不再收', () => {
    const dead = fakePeer('r:dead', { alive: false })
    expect(peerCount()).toBe(1)
    broadcast('tasks:event', {})
    expect(dead).toHaveLength(0)
    expect(peerCount()).toBe(0)
  })

  // 一个客户端的 socket 挂了,不能让别人收不到 —— 这是把四处循环收成一处之后的新失效面。
  it('一个客户端 send 抛错,其余照收,而且它被摘掉', () => {
    const boom = fakePeer('r:boom', { throws: true })
    const ok = fakePeer('r:ok')
    fakeWindow()
    broadcast('tasks:event', { n: 1 })
    expect(boom).toHaveLength(0)
    expect(ok).toHaveLength(1)
    expect(winSends).toHaveLength(1)
    expect(peerCount()).toBe(1)
  })

  it('同 id 重复登记 = 替换,不会收到两遍(重连就是这个语义)', () => {
    fakePeer('r:d-1')
    const second = fakePeer('r:d-1')
    expect(peerCount()).toBe(1)
    broadcast('tasks:event', {})
    expect(second).toHaveLength(1)
  })

  it('removePeer 之后不再收', () => {
    const phone = fakePeer('r:d-1')
    removePeer('r:d-1')
    broadcast('tasks:event', {})
    expect(phone).toHaveLength(0)
    expect(peerCount()).toBe(0)
  })
})
