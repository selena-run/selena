import { describe, it, expect } from 'vitest'
import type { AppNotification } from '../../shared/store'
import type { ChatItem } from './chat-types'
import {
  ackByKey,
  addNotice,
  badgeCount,
  isPending,
  keysOf,
  LONG_TURN_MS,
  markSeen,
  NOTICE_CAP,
  NOTICE_MERGE_MS,
  resolveHandled,
  turnEndIsFinal,
  turnEndNotice,
  turnFailed
} from './notices'

const T0 = Date.parse('2026-07-29T10:00:00.000Z')
const at = (ms: number, over: Partial<AppNotification> = {}): AppNotification => ({
  id: `n${ms}`,
  ts: new Date(ms).toISOString(),
  title: '预览出错',
  body: 'x',
  read: false,
  level: 'warn',
  ...over
})

describe('addNotice', () => {
  it('新标题就新开一条,最新在前', () => {
    const out = addNotice([at(T0)], { title: '任务完成', body: 'a', level: 'info' }, T0 + 1000, 'new')
    expect(out.map((n) => n.title)).toEqual(['任务完成', '预览出错'])
    expect(out[0]!.id).toBe('new')
  })

  it('同标题同 level 且在合并窗口内 → 就地合并计数,不新开条目', () => {
    let feed = [at(T0)]
    feed = addNotice(feed, { title: '预览出错', body: '第二次', level: 'warn' }, T0 + 5_000, 'x')
    feed = addNotice(feed, { title: '预览出错', body: '第三次', level: 'warn' }, T0 + 9_000, 'y')
    expect(feed).toHaveLength(1)
    expect(feed[0]!.count).toBe(3)
    expect(feed[0]!.id).toBe('n' + T0) // 还是原来那条(不是每次换新 id)
    expect(feed[0]!.body).toBe('第三次') // 正文取最新的
    expect(feed[0]!.ts).toBe(new Date(T0 + 9_000).toISOString())
  })

  it('合并时重新标未读,并提到最前(它此刻确实是新消息)', () => {
    const feed = [at(T0 + 500, { title: '任务完成', level: 'info', id: 'newer' }), at(T0, { read: true })]
    const out = addNotice(feed, { title: '预览出错', body: '又来了', level: 'warn' }, T0 + 1_000, 'z')
    expect(out.map((n) => n.id)).toEqual(['n' + T0, 'newer'])
    expect(out[0]!.read).toBe(false)
  })

  it('超出合并窗口就另起一条', () => {
    const out = addNotice([at(T0)], { title: '预览出错', body: 'b', level: 'warn' }, T0 + NOTICE_MERGE_MS + 1, 'x')
    expect(out).toHaveLength(2)
  })

  it('同标题但 level 不同不合并(「任务完成」和「任务没跑完」不是一件事)', () => {
    const out = addNotice([at(T0, { title: '任务完成', level: 'info' })], { title: '任务完成', body: 'b', level: 'warn' }, T0 + 10, 'x')
    expect(out).toHaveLength(2)
  })

  it('缺 level 的旧条目按 info 算,能和新的 info 合并', () => {
    const legacy = { id: 'old', ts: new Date(T0).toISOString(), title: '任务完成', body: 'a', read: true }
    const out = addNotice([legacy], { title: '任务完成', body: 'b' }, T0 + 10, 'x')
    expect(out).toHaveLength(1)
    expect(out[0]!.count).toBe(2)
  })

  it('封顶 NOTICE_CAP 条', () => {
    let feed: AppNotification[] = []
    for (let i = 0; i < NOTICE_CAP + 20; i++) {
      // 标题各不相同,免得被合并规则吃掉
      feed = addNotice(feed, { title: `t${i}`, body: '', level: 'info' }, T0 + i, `id${i}`)
    }
    expect(feed).toHaveLength(NOTICE_CAP)
    expect(feed[0]!.title).toBe(`t${NOTICE_CAP + 19}`)
  })
})

describe('badgeCount', () => {
  it('只数未读的 warn/error —— info 再多也不点亮 dock 角标', () => {
    const feed: AppNotification[] = [
      at(T0, { id: 'a', title: '任务完成', level: 'info' }),
      at(T0, { id: 'b', title: '任务完成', level: 'info' }),
      at(T0, { id: 'c', level: 'warn' }),
      at(T0, { id: 'd', level: 'error' }),
      at(T0, { id: 'e', level: 'warn', read: true })
    ]
    expect(badgeCount(feed)).toBe(2)
  })

  it('缺 level 的旧条目按 info 算(不会让升级后角标突然挂一堆)', () => {
    expect(badgeCount([{ id: 'x', ts: new Date(T0).toISOString(), title: 't', body: '', read: false }])).toBe(0)
  })
})

describe('resolveHandled / markSeen —— 角标跟着"事情还成不成立"走', () => {
  const due = at(T0, { id: 'due', title: '到点了:交周报', src: 'task:t1:deadline:123' })
  const authBroken = at(T0, { id: 'auth', title: '飞书没读到' }) // warn,没有 src
  const done = at(T0, { id: 'done', title: '任务完成', level: 'info' })

  it('那件事还在列表里 → 打开面板也不清掉,角标继续亮着', () => {
    const live = new Set(['task:t1:deadline:123'])
    const seen = markSeen([due, authBroken, done], live)
    expect(seen.find((n) => n.id === 'due')!.read).toBe(false)
    expect(seen.find((n) => n.id === 'auth')!.read).toBe(true) // 没 src 的看过就算清掉
    expect(badgeCount(seen)).toBe(1)
  })

  it('把那件事办掉(不在列表里了)→ 自动从角标里扣除,不必回来点通知', () => {
    const out = resolveHandled([due, authBroken], new Set())
    expect(out.find((n) => n.id === 'due')!.read).toBe(true)
    expect(out.find((n) => n.id === 'auth')!.read).toBe(false) // 没 src 的不受列表影响
    expect(badgeCount(out)).toBe(1)
  })

  it('没有变化时原样返回同一个数组(setState 不会引起多余渲染 / 不自激)', () => {
    const feed = [due, authBroken]
    expect(resolveHandled(feed, new Set(['task:t1:deadline:123']))).toBe(feed)
    const allRead = [{ ...due, read: true }, { ...authBroken, read: true }]
    expect(markSeen(allRead, new Set())).toBe(allRead)
    expect(resolveHandled(allRead, new Set())).toBe(allRead)
  })

  it('isPending 只认"带 src 且仍在列表里"', () => {
    expect(isPending(due, new Set(['task:t1:deadline:123']))).toBe(true)
    expect(isPending(due, new Set())).toBe(false)
    expect(isPending(authBroken, new Set())).toBe(false)
  })

  // ★ 和 badgeCount 必须同口径:那边早就把 acked 扣掉了。少了这一格,一条你已经回应过的通知
  //   会**一边不计角标、一边挂着「待处理」** —— 面板上说它待处理,角标上说没事,自相矛盾。
  it('★ 回应过的不再算「待处理」—— 和 badgeCount 同一套口径', () => {
    const live = new Set(['task:t1:deadline:123'])
    expect(isPending({ ...due, acked: true }, live)).toBe(false)
    expect(badgeCount([{ ...due, acked: true }])).toBe(0)
  })

  it('markSeen 因此会放过已回应的那条 —— 它不再需要"留着未读逼你再点一次"', () => {
    const live = new Set(['task:t1:deadline:123'])
    expect(markSeen([due], live)[0]!.read).toBe(false) // 没回应过:留着
    expect(markSeen([{ ...due, acked: true }], live)[0]!.read).toBe(true)
  })

  // ⚠️ 这件事又发生了一次 ⇒ 上次那个「点过了」作废(addNotice 的 acked:false + read:false),
  //   于是「待处理」重新出现。不这样的话,持续报的那类(ops-mcp 连不上)会永远静音。
  it('同一件事又发生一次 ⇒ 「待处理」跟着回来', () => {
    const live = new Set(['task:t1:deadline:123'])
    const again = addNotice([{ ...due, acked: true }], { title: due.title, body: 'x', level: 'warn', src: due.src }, T0 + 1_000, 'x')
    expect(isPending(again[0]!, live)).toBe(true)
  })

  it('同题合并会换成最新那次的 src(角标跟着最近这一件消失)', () => {
    const feed = addNotice([due], { title: '到点了:交周报', body: 'x', level: 'warn', src: 'task:t1:deadline:999' }, T0 + 1_000, 'x')
    expect(feed).toHaveLength(1)
    expect(feed[0]!.src).toBe('task:t1:deadline:999')
  })
})

describe('turnFailed', () => {
  const user: ChatItem = { id: 1, kind: 'user', text: '干活' }
  it('成功的一轮没有 result 事件 → false', () => {
    expect(turnFailed([user, { id: 2, kind: 'assistant', text: '好了' }])).toBe(false)
  })
  it('result{ok:false} → true(summary 卡片在它之后也认得出)', () => {
    expect(
      turnFailed([user, { id: 2, kind: 'result', ok: false, summary: '出错' }, { id: 3, kind: 'summary', text: '读了 2 个文件' }])
    ).toBe(true)
  })
  it('notice{level:error} → true', () => {
    expect(turnFailed([user, { id: 2, kind: 'notice', level: 'error', text: '连不上' }])).toBe(true)
  })
  it('中断发的是 level=info 的「已停止。」→ 不算失败', () => {
    expect(turnFailed([user, { id: 2, kind: 'notice', level: 'info', text: '已停止。' }])).toBe(false)
  })
  it('只看本轮:上一轮失败过不影响这一轮', () => {
    expect(
      turnFailed([
        { id: 1, kind: 'user', text: '第一轮' },
        { id: 2, kind: 'result', ok: false, summary: '出错' },
        { id: 3, kind: 'user', text: '第二轮' },
        { id: 4, kind: 'assistant', text: '这次好了' }
      ])
    ).toBe(false)
  })
  it('空时间线不算失败', () => {
    expect(turnFailed([])).toBe(false)
  })
})

describe('turnEndIsFinal', () => {
  it('正常收尾、后台没活 → 算做完了', () => {
    expect(turnEndIsFinal(true, 0)).toBe(true)
  })

  it('正常收尾、子代理还在跑 → 不算(她只是交回话筒等回报)', () => {
    expect(turnEndIsFinal(true, 1)).toBe(false)
    expect(turnEndIsFinal(true, 5)).toBe(false)
  })

  it('失败照报,后台还有没有活都一样', () => {
    expect(turnEndIsFinal(false, 0)).toBe(true)
    expect(turnEndIsFinal(false, 3)).toBe(true)
  })
})

describe('turnEndNotice', () => {
  const base = { title: '做个网站', ok: true, wasActive: true, focused: true, durationMs: 3_000 }

  it('你正看着它跑完的短任务 → 不记(这就是原来的噪声源)', () => {
    expect(turnEndNotice(base)).toBeNull()
  })

  it('窗口没焦点 → 记一条 info', () => {
    const n = turnEndNotice({ ...base, focused: false })
    expect(n).toMatchObject({ title: '任务完成', level: 'info' })
    expect(n!.body).toContain('做个网站')
  })

  it('结束的不是你正在看的那个 tab → 记', () => {
    expect(turnEndNotice({ ...base, wasActive: false })?.level).toBe('info')
  })

  it('跑够久(≥LONG_TURN_MS)即使你在屏幕前也记', () => {
    expect(turnEndNotice({ ...base, durationMs: LONG_TURN_MS })).not.toBeNull()
    expect(turnEndNotice({ ...base, durationMs: LONG_TURN_MS - 1 })).toBeNull()
  })

  it('拿不到时长按"短"算,不因缺数据变吵', () => {
    expect(turnEndNotice({ ...base, durationMs: null })).toBeNull()
  })

  it('失败永远记,且是 warn(会点亮角标)', () => {
    const n = turnEndNotice({ ...base, ok: false })
    expect(n).toMatchObject({ title: '任务没跑完', level: 'warn' })
  })

  it('没有标题的新对话回落成「对话」而不是 null/undefined', () => {
    expect(turnEndNotice({ ...base, title: null, focused: false })!.body).toContain('对话')
  })
})


// ── 关联:一件事多个出口,点掉一个别处跟着暗 ─────────────────────────────────────
//
// 这一组守的是整个「智能通知」的主线(设计文档 §1.4)。
// 它的失效方式全是**静默**的:要么点了横幅角标不减(白点一下),要么反过来把不相干的两条
// 一起标掉(错过东西)。两个方向各钉一条。

describe('ackByKey', () => {
  const list = [
    at(T0, { id: 'a', key: 'mcp:down', title: '连不上 ops-mcp' }),
    at(T0 + 1, { id: 'b', key: 'mcp:down', title: '连不上 ops-mcp(第二次)' }),
    at(T0 + 2, { id: 'c', key: 'other', title: '别的事' }),
    at(T0 + 3, { id: 'd', title: '没有 key 的老通知' })
  ]

  it('同 key 的全部标上,别的一条都不碰', () => {
    const out = ackByKey(list, 'mcp:down')
    expect(out.map((n) => n.acked === true)).toEqual([true, true, false, false])
  })

  it('没命中就原样返回**同一个引用** —— 否则每次收到 ack 都白重渲一遍', () => {
    expect(ackByKey(list, 'nobody')).toBe(list)
    expect(ackByKey(list, '')).toBe(list)
  })

  it('已经 acked 的不再动(幂等:横幅点两下、再从 🔔 里点一次都安全)', () => {
    const once = ackByKey(list, 'mcp:down')
    expect(ackByKey(once, 'mcp:down')).toBe(once)
  })

  it('⚠️ 空 key 不许当通配 —— 没 key 的老通知会被一次点掉,那是"通知悄悄没了"', () => {
    expect(ackByKey(list, '').every((n) => !n.acked)).toBe(true)
  })
})

describe('badgeCount 与 acked', () => {
  it('acked 之后不再占角标(这就是"不必再点第二次")', () => {
    const list = [at(T0, { key: 'k' }), at(T0 + 1, { id: 'n2', key: 'k' })]
    expect(badgeCount(list)).toBe(2)
    expect(badgeCount(ackByKey(list, 'k'))).toBe(0)
  })

  it('info 本来就不点亮角标,acked 与否都一样', () => {
    expect(badgeCount([at(T0, { level: 'info', key: 'k' })])).toBe(0)
  })
})

describe('addNotice 合并时重开 acked', () => {
  it('同一件事又发生了一次 ⇒ 上次那个「点过了」作废,角标重新亮', () => {
    const prev = ackByKey([at(T0, { key: 'k' })], 'k')
    expect(badgeCount(prev)).toBe(0)
    const out = addNotice(prev, { title: '预览出错', body: 'y', level: 'warn', key: 'k' }, T0 + 1000, 'n2')
    expect(out).toHaveLength(1) // 同题 5 分钟内 → 合并成一条
    expect(badgeCount(out)).toBe(1)
  })
})

describe('keysOf', () => {
  it('去重、丢掉没有 key 的(「全部清空」逐个撤横幅用它)', () => {
    const list = [at(T0, { key: 'a' }), at(T0 + 1, { id: 'n2', key: 'a' }), at(T0 + 2, { id: 'n3' }), at(T0 + 3, { id: 'n4', key: 'b' })]
    expect(keysOf(list).sort()).toEqual(['a', 'b'])
  })

  it('一条 key 都没有时给空数组,不给 [undefined]', () => {
    expect(keysOf([at(T0)])).toEqual([])
  })
})
