// @vitest-environment jsdom
//
// 冷启动那一屏的本地快照。
//
// 这一套里**最要紧的不是"存下来了"那几条,是"不说假话"那几条**:这个功能唯一可能真正伤到
// 人的方式,是让一份旧清单看起来像新的 —— 屏幕上照样有内容、照样不报错,而你是照着它去办事的。
// 所以 `at` 那几条用例一条都不能少。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { ageText, BUDGET, clear, coerceSnapshot, MAX_CHATS, MAX_TASKS, read, save, trim, type Snapshot } from './snapshot'
import type { ChatSummary } from '@shared/chat-lines'
import type { PhoneSnapshot } from './task-sheet'

const T0 = 1_700_000_000_000
const KEY = `selena.snapshot.${location.origin}`

/** 盘上那一份 —— **直接读它断言**,不只信 `read()`(两边都走 read 的话,写坏了也全绿)。 */
const onDisk = (): Record<string, unknown> | null => JSON.parse(localStorage.getItem(KEY) ?? 'null')

const chats = (n: number): ChatSummary[] =>
  Array.from({ length: n }, (_, i) => ({ id: `c${i}`, title: `第 ${i} 段`, projectId: 'p' }) as ChatSummary)

const tasks = (n: number): PhoneSnapshot => ({
  tasks: Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: `第 ${i} 件` }))
})

beforeEach(() => {
  localStorage.clear()
})

describe('它从不说自己是新的', () => {
  it('`at` 读不出来 ⇒ 那半作废,**不补成"现在"**', () => {
    // 补了的话,一份三天前的清单会被标成「刚刚」—— 恰恰在它最该说实话的时候撒谎。
    expect(coerceSnapshot({ chats: { rows: chats(2) } })).toBeNull()
    expect(coerceSnapshot({ chats: { at: 'x', rows: chats(2) } })).toBeNull()
    expect(coerceSnapshot({ chats: { at: 0, rows: chats(2) } })).toBeNull()
    expect(coerceSnapshot({ chats: { at: NaN, rows: chats(2) } })).toBeNull()
    // 没写成数组的那种(上个版本把 rows 直接摊在外面)也认不出来。
    expect(coerceSnapshot({ chats: chats(2) })).toBeNull()
  })

  it('最短那一档是「不到一分钟前」,**没有「刚刚」**', () => {
    // 哪怕只过了 3 秒,这份东西的性质也是"上一次看到的" —— 横幅存在的唯一理由就是
    // 让人别把它当成最新的。
    expect(ageText(T0, T0)).toBe('不到一分钟前')
    expect(ageText(T0, T0 + 3_000)).toBe('不到一分钟前')
    expect(ageText(T0, T0 + 59_999)).toBe('不到一分钟前')
  })

  it('分钟 / 小时 / 天三档', () => {
    expect(ageText(T0, T0 + 60_000)).toBe('1 分钟前')
    expect(ageText(T0, T0 + 59 * 60_000)).toBe('59 分钟前')
    expect(ageText(T0, T0 + 60 * 60_000)).toBe('1 小时前')
    expect(ageText(T0, T0 + 23 * 3600_000)).toBe('23 小时前')
    expect(ageText(T0, T0 + 24 * 3600_000)).toBe('1 天前')
    expect(ageText(T0, T0 + 72 * 3600_000)).toBe('3 天前')
  })

  it('时钟倒着走也不会说出未来的时间', () => {
    // 手机对过时间 / 跨时区回来,`now < at` 是真会发生的。负数分钟会渲染成「-3 分钟前」。
    expect(ageText(T0 + 10_000, T0)).toBe('不到一分钟前')
  })
})

describe('写进去的是整份,写不成就把键删掉', () => {
  it('存一半、再存另一半 —— 两样都在,互不覆盖', () => {
    // 调用方是两屏各自的 refresh,一次只知道自己那一半。
    save({ chats: { at: T0, rows: chats(3) } })
    save({ tasks: { at: T0 + 1000, rows: tasks(2) } })
    const s = read()!
    expect(s.chats!.rows.length).toBe(3)
    expect(s.tasks!.rows.tasks!.length).toBe(2)
  })

  // ★★ 这一条是整份设计的要害。早一版是整份一个 `at`、落盘时写 `Date.now()`,于是:你在
  //     某一段对话里待一小时,期间每次刷的是那段对话、列表没动过,但落盘会把一小时前的列表
  //     原样重写、`at` 记成现在 —— 下次冷启动它自称「不到一分钟前」。横幅还在,说的是假话。
  it('只刷了一半时,**另一半的时间戳原样不动**', () => {
    save({ chats: { at: T0, rows: chats(3) } })
    save({ tasks: { at: T0 + 3600_000, rows: tasks(2) } })
    expect(read()!.chats!.at).toBe(T0)
  })

  it('`setItem` 抛了 ⇒ **把旧那份删掉**,不是留着', () => {
    // 留着的话,屏幕上那句「N 分钟前」算的是旧 `at` —— 而写失败(配额满)恰恰最常发生在
    // 数据最大最新的时候,于是"你明明刚看过,它却说 3 天前"。
    save({ chats: { at: T0, rows: chats(3) } })
    expect(onDisk()).not.toBeNull()
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError')
    })
    expect(save({ chats: { at: T0 + 1000, rows: chats(3) } })).toBe(false)
    spy.mockRestore()
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('两样都没有 ⇒ 什么都不写', () => {
    expect(save({})).toBe(false)
    expect(onDisk()).toBeNull()
  })

  it('清单变空了也会把旧那份顶掉 —— 不会永远留着上古的几段', () => {
    save({ chats: { at: T0, rows: chats(3) } })
    save({ chats: { at: T0 + 1000, rows: [] }, tasks: { at: T0 + 1000, rows: tasks(1) } })
    // 空数组是真数据(电脑上一段都没开着),不该退回盘上那三段。
    expect(read()!.chats!.rows.length).toBe(0)
  })
})

describe('认不出的一律当没有', () => {
  it.each([
    ['null', 'null'],
    ['数组', '[1,2,3]'],
    ['字符串', '"hi"'],
    ['半截 JSON', '{"chats":{"at":17000'],
    ['空对象', '{}'],
    ['上个版本的形状(整份一个 at)', JSON.stringify({ at: T0, chats: chats(1) })],
    ['半边缺 at', JSON.stringify({ chats: { rows: chats(1) } })],
    ['半边的 rows 类型不对', JSON.stringify({ chats: { at: T0, rows: { id: 'c' } } })]
  ])('%s', (_name, raw) => {
    localStorage.setItem(KEY, raw)
    expect(read()).toBeNull()
  })

  // ★ 两半是两次独立的落盘,一半写坏了不该连累另一半。
  it('只有一半坏了 ⇒ 另一半照常用', () => {
    localStorage.setItem(KEY, JSON.stringify({ chats: { at: T0, rows: chats(2) }, tasks: { rows: tasks(2) } }))
    const s = read()!
    expect(s.chats!.rows.length).toBe(2)
    expect(s.tasks).toBeUndefined()
  })

  it('认得出的照常读回来,**各带各的时间**', () => {
    save({ chats: { at: T0, rows: chats(2) }, tasks: { at: T0 + 5000, rows: tasks(2) } })
    const s = read()!
    expect(s.chats!.at).toBe(T0)
    expect(s.chats!.rows.length).toBe(2)
    expect(s.tasks!.at).toBe(T0 + 5000)
    expect(s.tasks!.rows.tasks!.length).toBe(2)
  })

  it('多出来的字段不碍事 —— 新版本写的盘,老版本读得下去', () => {
    localStorage.setItem(KEY, JSON.stringify({ chats: { at: T0, rows: chats(1) }, 未来的字段: 42 }))
    expect(read()!.chats!.rows.length).toBe(1)
  })
})

describe('砍到预算以内', () => {
  it('截的是**头部**:重要的在前,从尾巴截等于把最该看见的扔掉', () => {
    const out = trim({ chats: { at: T0, rows: chats(MAX_CHATS + 10) }, tasks: { at: T0, rows: tasks(MAX_TASKS + 10) } })!
    expect(out.chats!.rows.length).toBe(MAX_CHATS)
    expect(out.chats!.rows[0].id).toBe('c0')
    expect(out.tasks!.rows.tasks!.length).toBe(MAX_TASKS)
    expect(out.tasks!.rows.tasks![0].id).toBe('t0')
  })

  it('超预算时先砍待办、再砍会话,最后整样丢掉', () => {
    const out = trim({ chats: { at: T0, rows: chats(40) }, tasks: { at: T0, rows: tasks(40) } }, 400)!
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(400)
  })

  it('**绝不超预算地硬写** —— 砍不动就返回 null,调用方删键', () => {
    // 超了还写的话,抛出来的会是**别人的** `setItem`(发件箱也在同一个 origin 的配额里),
    // 而那一条抛出去就是"你打的字丢了"。
    expect(trim({ chats: { at: T0, rows: chats(5) }, tasks: { at: T0, rows: tasks(5) } }, 10)).toBeNull()
  })

  it('没超就原样过(只做那两道上限)', () => {
    const s: Snapshot = { chats: { at: T0, rows: chats(2) }, tasks: { at: T0, rows: tasks(2) } }
    expect(trim(s, BUDGET)).toEqual(s)
  })

  it('`save` 真的会砍:一万段会话进去,盘上是 60 段', () => {
    expect(save({ chats: { at: T0, rows: chats(10_000) } })).toBe(true)
    expect(read()!.chats!.rows.length).toBe(MAX_CHATS)
    expect(localStorage.getItem(KEY)!.length).toBeLessThanOrEqual(BUDGET)
  })
})

describe('按 origin 存', () => {
  it('键里带着 origin —— 换一台电脑(同一个 IP:端口 换了主人)读不到上一台的东西', () => {
    save({ chats: { at: T0, rows: chats(1) } })
    expect(localStorage.getItem(KEY)).not.toBeNull()
    expect(KEY).toContain(location.origin)
  })

  it('`clear()` 删得干净', () => {
    save({ chats: { at: T0, rows: chats(1) } })
    clear()
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(read()).toBeNull()
  })
})
