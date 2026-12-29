// @vitest-environment jsdom
//
// 发件箱 —— 断线时你说的那句话。
//
// 这一套里**最要紧的不是"排上了"那几条,是"没排"那几条**:白名单一旦被"顺手"放宽,
// 症状不是报错,而是某天重连之后她替你答了一张权限卡、或者替你发了一条飞书消息。
// 那种事不会有人报 bug,只会让人再也不敢用手机端。所以危险的那几条一条一个用例。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { clear, enqueue, flush, isQueued, MAX, queueable, QUEUED, size, STALE_MS } from './outbox'
import type { RemoteOp } from '@shared/remote'

const T0 = 1_700_000_000_000

/**
 * 盘上那一份。**直接读它做断言**,不只信 `size()` —— 落盘本身就是这个功能的地基
 * (页面被 iOS 丢弃重建之后,localStorage 是唯一还剩下的东西),而"存进去了吗"和
 * "数得出来吗"是两件事:两边都只走 `read()` 的话,一处写坏了两处一起错、测试还全绿。
 */
const onDisk = (): Array<{ op: string; arg: { title?: string; text?: string }; at: number }> =>
  JSON.parse(localStorage.getItem(`selena.remote.outbox.${location.origin}`) ?? '[]')

beforeEach(() => {
  localStorage.clear()
  clear()
})

describe('哪些 op 能排队', () => {
  it('能排的就这三条:你产出的内容,丢了不可再生', () => {
    expect(queueable('chat.send')).toBe(true)
    expect(queueable('butler.send')).toBe(true)
    expect(queueable('tasks.add')).toBe(true)
  })

  // ★★ 下面这几条是这个文件存在的理由。每一条的坏处都写在用例名里 —— 有人想放宽白名单时,
  //     红的测试会把理由直接摆在他面前。
  it('答权限卡不排 —— 有时效,补发会落到一次你没看见的工具调用上', () => {
    expect(queueable('prompt.answer')).toBe(false)
  })

  it('发飞书不排 —— 那是对外说话,不能在你不知道的时刻替你发出去', () => {
    expect(queueable('butler.send-reply')).toBe(false)
  })

  it('「停一下」不排 —— 它是此刻的意思,晚五分钟会停掉一件你没想停的事', () => {
    expect(queueable('chat.interrupt')).toBe(false)
    expect(queueable('butler.interrupt')).toBe(false)
  })

  it('打卡不排 —— 带时间语义,晚发就是错的时长', () => {
    expect(queueable('tasks.clock-in')).toBe(false)
    expect(queueable('tasks.clock-out')).toBe(false)
  })

  it('要回包才能接着走的不排 —— 排了 UI 状态机就错乱', () => {
    expect(queueable('chat.new')).toBe(false)
    expect(queueable('chat.open')).toBe(false)
    expect(queueable('chat.close')).toBe(false)
    expect(queueable('chat.set-options')).toBe(false)
  })

  it('读操作一条都不排 —— 调用方在渲染路径上等着,而重连后本来就会重拉', () => {
    for (const op of ['tasks.list', 'chat.list', 'butler.snapshot', 'account.usage', 'files.open', 'runs.busy'] as RemoteOp[]) {
      expect(queueable(op)).toBe(false)
    }
  })

  it('不在白名单里的 op,enqueue 直接拒(不是静默存下)', () => {
    expect(enqueue('prompt.answer', { requestId: 'r1', decision: 'allow' }, T0)).toBe(false)
    expect(size()).toBe(0)
  })
})

describe('排上队这件事本身', () => {
  it('排上了 ⇒ 数得出来,而且**落了盘**(iOS 丢弃后台标签页之后还在)', () => {
    expect(enqueue('butler.send', { text: '帮我记一下' }, T0)).toBe(true)
    expect(size()).toBe(1)
    // 页面重建 = 模块状态全丢,只剩 localStorage。这一条是这个功能的全部意义所在:
    // 地铁里说完一句、锁屏十分钟再打开,页面是新的。
    expect(onDisk()).toEqual([{ op: 'butler.send', arg: { text: '帮我记一下' }, at: T0 }])
  })

  it('按 op 数 —— 待办那一屏说的是"有 N 件事",不能把给对话的话也算进去', () => {
    enqueue('tasks.add', { title: '买咖啡豆' }, T0)
    enqueue('tasks.add', { title: '交周报' }, T0)
    enqueue('chat.send', { id: 't1', text: '继续' }, T0)
    expect(size()).toBe(3)
    expect(size('tasks.add')).toBe(2)
    expect(size('chat.send')).toBe(1)
    expect(size('butler.send')).toBe(0)
  })

  // ★ 满了**拒收**,不是丢最老的:丢最老的是静默丢话,而这个功能的全部意义就是"话不丢"。
  //   拒收会让调用方走回错误路径,屏幕上说得出来。
  it('满了拒收,而且不动已经排着的那些', () => {
    for (let i = 0; i < MAX; i++) expect(enqueue('tasks.add', { title: `第 ${i} 件` }, T0)).toBe(true)
    expect(enqueue('tasks.add', { title: '这一件排不上' }, T0)).toBe(false)
    expect(size()).toBe(MAX)
    // 最老那条还在(没被挤掉)。
    expect(onDisk()[0]?.arg.title).toBe('第 0 件')
  })

  // localStorage 是**上一个版本的代码**写的,形状不能假定。认不出的整条丢掉 ——
  // 留着的话每次 flush 都会试一遍一条永远发不出去的东西。
  it('盘上那份坏了/是旧形状 ⇒ 认不出的整条丢掉,别整个崩', () => {
    localStorage.setItem(
      `selena.remote.outbox.${location.origin}`,
      JSON.stringify([{ op: 'tasks.add', arg: { title: '好的这条' }, at: T0 }, { op: 'tasks.add', arg: {} /* 没有 at */ }, { op: 'prompt.answer', arg: {}, at: T0 }, null, 'x'])
    )
    expect(size()).toBe(1)
  })

  it('整份不是 JSON ⇒ 当空队列,不抛', () => {
    localStorage.setItem(`selena.remote.outbox.${location.origin}`, '{{{')
    expect(size()).toBe(0)
  })
})

describe('QUEUED 这个回值', () => {
  it('判据是对象同一性 —— 服务端回一份长得像的东西不该被当成"没发出去"', () => {
    expect(isQueued(QUEUED)).toBe(true)
    expect(isQueued({ queued: true })).toBe(false)
    expect(isQueued(undefined)).toBe(false)
    expect(isQueued(null)).toBe(false)
  })
})

describe('倒出去', () => {
  it('按**发出的顺序**一条一条发 —— 顺序就是你说话的顺序', async () => {
    enqueue('butler.send', { text: '第一句' }, T0)
    enqueue('butler.send', { text: '第二句' }, T0)
    enqueue('tasks.add', { title: '第三件' }, T0)
    const seen: string[] = []
    const r = await flush(async (op, arg) => {
      seen.push(`${op}:${String((arg as { text?: string; title?: string }).text ?? (arg as { title?: string }).title)}`)
    }, T0 + 1000)
    expect(seen).toEqual(['butler.send:第一句', 'butler.send:第二句', 'tasks.add:第三件'])
    expect(r.sent).toBe(3)
    expect(r.dropped).toEqual([])
    expect(size()).toBe(0)
  })

  // ★★ 这一条守的是"同一句话说两遍"。flush **一开始就清空队列**,而不是发完一条删一条 ——
  //     后者在发到一半又断线时会留下"已经发出去了但还在队列里"的尾巴,下次连上重发一遍。
  it('发到一半又断线 ⇒ 已经发出去的那几条不会留在队列里(不然会说两遍)', async () => {
    enqueue('butler.send', { text: '这句发出去了' }, T0)
    enqueue('butler.send', { text: '这句赶上断线' }, T0)
    const r = await flush(async (_op, arg) => {
      if ((arg as { text: string }).text === '这句赶上断线') throw new Error('还没连上')
    }, T0 + 1000)
    expect(r.sent).toBe(1)
    expect(size()).toBe(0) // ★ 队列空了 —— 那条发出去的绝不能再来一遍
    expect(r.dropped).toEqual([{ op: 'butler.send', arg: { text: '这句赶上断线' }, why: 'failed' }])
  })

  // 服务端拒绝多半是永久性的(chat.send 的 id 已经不在 tabs 里 —— 那段对话在电脑上被关了)。
  // 中断后面的话,整条队列会永远卡在它后面。
  it('某一条被拒,后面那几条照发', async () => {
    enqueue('chat.send', { id: '关掉了的那段', text: 'A' }, T0)
    enqueue('butler.send', { text: 'B' }, T0)
    const sent: string[] = []
    const r = await flush(async (op, arg) => {
      if (op === 'chat.send') throw new Error('认不出这段对话')
      sent.push((arg as { text: string }).text)
    }, T0 + 1000)
    expect(sent).toEqual(['B'])
    expect(r.sent).toBe(1)
    expect(r.dropped.map((d) => d.why)).toEqual(['failed'])
  })

  // ★ 一句两小时前的话补发进对话里,上下文早就不是那个上下文了 —— 她会接着一件你已经忘了
  //   的事往下办。而地铁、电梯、开会这些真实的断网都远短于 2 小时。
  it('太老的不发,而且**报出来**(静默丢 = "我以为发出去了")', async () => {
    enqueue('butler.send', { text: '两小时前那句' }, T0)
    enqueue('butler.send', { text: '刚说的这句' }, T0 + STALE_MS)
    const sent: string[] = []
    const r = await flush(async (_op, arg) => void sent.push((arg as { text: string }).text), T0 + STALE_MS + 1)
    expect(sent).toEqual(['刚说的这句'])
    expect(r.sent).toBe(1)
    // 原样的 op 和 arg 都带回来 —— 界面要拿它落回**那一屏**并把原话说出来。
    expect(r.dropped).toEqual([{ op: 'butler.send', arg: { text: '两小时前那句' }, why: 'stale' }])
  })

  it('刚好卡在 2 小时那一刻算不老(边界不该把话丢掉)', async () => {
    enqueue('butler.send', { text: '正好两小时' }, T0)
    const r = await flush(async () => {}, T0 + STALE_MS)
    expect(r.sent).toBe(1)
    expect(r.dropped).toEqual([])
  })

  it('队列本来是空的 ⇒ 一次都不发,也不该报告什么', async () => {
    const send = vi.fn()
    const r = await flush(send, T0)
    expect(send).not.toHaveBeenCalled()
    expect(r).toEqual({ sent: 0, dropped: [] })
  })
})
