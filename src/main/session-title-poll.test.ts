// 智能标题轮询(session-title-poll.ts)。时钟是手摇的:`setTimer` 只把回调攒进队列,`tick()` 放一档。
// 真正"远程项目的对话拿到了标题"那一半(挂在 ipc-context 的 onEvent 上、远程 driver 也走)在
// ipc-context.test.ts 的「智能标题」那组。

import { describe, it, expect } from 'vitest'
import { createTitlePoller, type TitleInfo } from './session-title-poll'
import type { AgentEvent } from '../shared/agent'

function rig(opts: { info?: (sid: string, call: number) => TitleInfo | null | Error; current?: () => boolean } = {}) {
  const timers: Array<() => void> = []
  const reads: string[] = []
  const emitted: string[] = []
  let current = true
  const poller = createTitlePoller({
    read: async (sid) => {
      reads.push(sid)
      const r = opts.info ? opts.info(sid, reads.length) : null
      if (r instanceof Error) throw r
      return r
    },
    emit: (t) => emitted.push(t),
    isCurrent: () => (opts.current ? opts.current() : current),
    delays: [1, 1, 1, 1],
    setTimer: (fn) => timers.push(fn)
  })
  /** 放一档,并等那一档的 read 回来。 */
  const tick = async (): Promise<void> => {
    const fn = timers.shift()
    fn?.()
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }
  const feed = (ev: Record<string, unknown>): void => poller.onEvent(ev as unknown as AgentEvent)
  return { timers, reads, emitted, tick, feed, setCurrent: (v: boolean) => (current = v) }
}

describe('智能标题轮询', () => {
  it('★ session 事件一到就去问;问到真标题发一次就收场', async () => {
    const r = rig({ info: () => ({ summary: '上下文丢失问题原因', firstPrompt: '为什么会出现这种看不到上文的情况' }) })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    await r.tick()
    expect(r.reads).toEqual(['s1'])
    expect(r.emitted).toEqual(['上下文丢失问题原因'])
    expect(r.timers).toHaveLength(0) // 收场了,没有下一档
  })

  it('summary 还等于第一句话(SDK 的退回值)⇒ 不算标题,接着下一档', async () => {
    const r = rig({
      info: (_s, n) => (n < 3 ? { summary: '为什么', firstPrompt: '为什么' } : { summary: '真标题', firstPrompt: '为什么' })
    })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    await r.tick()
    await r.tick()
    expect(r.emitted).toEqual([])
    await r.tick()
    expect(r.emitted).toEqual(['真标题'])
  })

  it('读失败 / 回 null ⇒ 接着下一档,不整串放弃', async () => {
    const r = rig({ info: (_s, n) => (n === 1 ? new Error('隧道断了') : n === 2 ? null : { summary: '有了' }) })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    await r.tick()
    await r.tick()
    await r.tick()
    expect(r.emitted).toEqual(['有了'])
  })

  it('★ busy:false(一轮结束)也会重开一串;标题没变就不重复发,变了再发', async () => {
    let title = 'A'
    const r = rig({ info: () => ({ summary: title }) })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    await r.tick()
    r.feed({ kind: 'busy', runId: 't1', busy: false })
    await r.tick()
    expect(r.emitted).toEqual(['A'])
    title = 'B'
    r.feed({ kind: 'busy', runId: 't1', busy: false })
    await r.tick()
    expect(r.emitted).toEqual(['A', 'B'])
  })

  it('busy:true 和别的事件不触发', () => {
    const r = rig()
    r.feed({ kind: 'busy', runId: 't1', busy: true })
    r.feed({ kind: 'assistant-text', runId: 't1', text: 'x' })
    expect(r.timers).toHaveLength(0)
  })

  it('还没拿到 session id ⇒ 这一档跳过、下一档再看(不整串收场)', async () => {
    const r = rig({ info: () => ({ summary: '标题' }) })
    r.feed({ kind: 'busy', runId: 't1', busy: false }) // init 之前就收到了收场
    await r.tick()
    expect(r.reads).toEqual([])
    expect(r.timers).toHaveLength(1) // 还在排着
  })

  it('★ 会话已经不是这个 tab 的那一段(isCurrent=false)⇒ 一个字都不发', async () => {
    const r = rig({ info: () => ({ summary: '旧会话的标题' }) })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    r.setCurrent(false)
    await r.tick()
    expect(r.reads).toEqual([])
    expect(r.emitted).toEqual([])
  })

  it('read 在路上时会话被换掉 ⇒ 回来的结果作废', async () => {
    let cur = true
    const r = rig({ info: () => ({ summary: '旧的' }), current: () => cur })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    const fn = r.timers.shift()!
    fn() // read 发出去了
    cur = false
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(r.reads).toEqual(['s1'])
    expect(r.emitted).toEqual([])
  })

  it('新一串开始 ⇒ 旧那串作废(不会两串一起问)', async () => {
    const r = rig({ info: () => null })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    r.feed({ kind: 'busy', runId: 't1', busy: false })
    expect(r.timers).toHaveLength(2)
    await r.tick() // 旧那串的第一档:作废,不读
    expect(r.reads).toEqual([])
    await r.tick() // 新那串的第一档
    expect(r.reads).toEqual(['s1'])
  })

  it('换了一段 session(resume 不到退成新会话)⇒ 去问新的那段,同名标题也重新发', async () => {
    const r = rig({ info: () => ({ summary: '同一个名字' }) })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    await r.tick()
    r.feed({ kind: 'session', runId: 't1', sessionId: 's2' })
    await r.tick()
    expect(r.reads).toEqual(['s1', 's2'])
    expect(r.emitted).toEqual(['同一个名字', '同一个名字'])
  })

  it('标题截到 120 字', async () => {
    const r = rig({ info: () => ({ summary: 'x'.repeat(300) }) })
    r.feed({ kind: 'session', runId: 't1', sessionId: 's1' })
    await r.tick()
    expect(r.emitted[0]).toHaveLength(120)
  })
})
