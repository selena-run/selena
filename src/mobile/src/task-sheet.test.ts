// @vitest-environment jsdom
//
// 待办详情那一屏(2026-08-08)。钉的是那几件"错了不报错、只会静默做错事"的:
//
//  ① **时间的本地↔ISO 往返**。`datetime-local` 的 value 里没有时区,走 `toISOString().slice()`
//     会整整差 8 小时,而屏幕上只是"时间不对" —— 没有任何报错。这条是纯函数,单测最值钱。
//  ② **飞书会议那半边是只读的**:标题/时间/标签给的是纯文本,而不是一个禁用的输入框(桌面端
//     同一条取舍)。漏了这条 = 手机上改了、下一次同步默默覆盖回去,人以为自己改成功了。
//  ③ **完成走 tasks.complete,不是 set-state(DONE)**。重复待办只由 completeTask 推进下一次,
//     用 set-state 把它置成 DONE 会悄悄掐断那条循环 —— 桌面端详情面板踩过这个洞。
//  ④ **广播重画不许冲掉正在打的字**。这一屏有标题和备注两个文本框,而 tasks:event 每次写入都
//     回来一趟;手指还在框里时重画一次就丢一次内容和光标。
//  ⑤ **备注这条链路上不许出现"清空"**:空串是人真的删空了,但"字段没了"必须是错误。
//     引擎那边的把关在 remote-ops.test.ts,这里钉的是**界面发出去的到底是什么**。
//
// 布局本身(44pt 点得中不中、日期控件在真机上长什么样)在 jsdom 里量不了,归 e2e。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { TaskSheet, fmtDuration, fromLocalInput, toLocalInput, totalMs, type PhoneSnapshot } from './task-sheet'
import type { Conn } from './net'

const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

const SNAP: PhoneSnapshot = {
  workflow: { active: ['TODO', 'DOING'], done: ['DONE', 'CANCELLED'] },
  clocks: [{ taskId: 't1', start: '2026-08-08T01:00:00.000Z', end: '2026-08-08T02:30:00.000Z' }],
  tasks: [
    {
      id: 't1',
      title: '交周报',
      state: 'TODO',
      tags: ['周报'],
      notes: '上周三件事',
      scheduled: '2026-08-09T02:30:00.000Z',
      recurrence: { every: 2, unit: 'week', from: 'scheduled', weekdays: [1] },
      source: { kind: 'manual' }
    },
    {
      id: 'm1',
      title: '和设计组对一版',
      state: 'TODO',
      tags: ['已确认'],
      scheduled: '2026-08-08T06:00:00.000Z',
      scheduledEnd: '2026-08-08T07:00:00.000Z',
      room: '3层-NO.307 青松厅(6) Acme-A座',
      sourceInfo: '会议链接 https://vc.feishu.cn/j/123',
      source: { kind: 'feishu-calendar' }, mirror: MEETING_MIRROR,
      recurrence: null
    },
    {
      id: 't3',
      title: '过下各组件容量方案',
      state: 'TODO',
      tags: ['周报'],
      userTags: ['降本增效', '容量规划'],
      source: { kind: 'manual' }
    }
  ]
}

const asked: Array<[string, Record<string, unknown>]> = []
let fail = ''

/** 挂一份新的浮层。快照是 `open()` 那一下喂进去的(这一屏不自己取数),所以这里不需要它。 */
function mount(): TaskSheet {
  document.body.innerHTML = '<div id="taskview"></div>'
  asked.length = 0
  fail = ''
  const conn = {
    ask: (op: string, arg?: unknown) => {
      asked.push([op, (arg ?? {}) as Record<string, unknown>])
      return fail ? Promise.reject(new Error(fail)) : Promise.resolve({})
    }
  } as unknown as Conn
  return new TaskSheet(document.getElementById('taskview') as HTMLElement, () => conn, () => Promise.resolve())
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
const q = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T
const ops = (): string[] => asked.map(([op]) => op)

describe('时间的本地 ↔ ISO 往返', () => {
  // ★ 这一条是整份文件里最值钱的。`datetime-local` 的 value 没有时区,而"差 8 小时"在屏幕上
  //   长得完全正常 —— 不报错、不空白、只是时间是错的。
  it('往返一圈还是同一个瞬间(不是 UTC 那个)', () => {
    const iso = new Date(2026, 7, 9, 10, 30, 0, 0).toISOString()
    const local = toLocalInput(iso)
    expect(local).toBe('2026-08-09T10:30')
    expect(fromLocalInput(local)).toBe(iso)
  })

  it('输入框里的字面量就是本地时间的钟点(不做时区换算)', () => {
    const iso = fromLocalInput('2026-12-31T23:05')
    const d = new Date(iso as string)
    expect(d.getFullYear()).toBe(2026)
    expect(d.getMonth()).toBe(11)
    expect(d.getDate()).toBe(31)
    expect(d.getHours()).toBe(23)
    expect(d.getMinutes()).toBe(5)
  })

  it('空的 / 认不出的:回空串和 null,不猜一个日期出来', () => {
    expect(toLocalInput()).toBe('')
    expect(toLocalInput('明天下午')).toBe('')
    expect(fromLocalInput('')).toBeNull()
    expect(fromLocalInput('明天下午')).toBeNull()
  })
})

describe('累计计时', () => {
  it('算的是这条待办自己的那几段,跑着的那条算到现在', () => {
    const now = Date.parse('2026-08-08T03:00:00.000Z')
    expect(totalMs(SNAP.clocks, 't1', now)).toBe(90 * 60_000)
    // 别人的段不算进来
    expect(totalMs(SNAP.clocks, 'm1', now)).toBe(0)
    const running = [{ taskId: 't1', start: '2026-08-08T02:00:00.000Z', end: null }]
    expect(totalMs(running, 't1', now)).toBe(60 * 60_000)
  })

  // 写法和桌面端 `fmtDuration` 逐字一样 —— 同一条待办的工时不该有两种写法。
  it('写法和电脑上那份一样', () => {
    expect(fmtDuration(0)).toBe('0m')
    expect(fmtDuration(12 * 60_000)).toBe('12m')
    expect(fmtDuration(80 * 60_000)).toBe('1h 20m')
  })
})

describe('普通待办:这一屏到底能改什么', () => {
  beforeEach(() => vi.useRealTimers())

  it('打开就有标题、状态、计划、截止、标签、备注', () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    expect(q<HTMLInputElement>('[data-field="title"]').value).toBe('交周报')
    expect(q<HTMLInputElement>('[data-field="scheduled"]').value).toBe(toLocalInput('2026-08-09T02:30:00.000Z'))
    expect(document.querySelector('[data-field="deadline"]')).not.toBeNull()
    expect(q<HTMLTextAreaElement>('[data-field="notes"]').value).toBe('上周三件事')
    expect(Array.from(document.querySelectorAll('.tchip')).map((e) => e.textContent)).toContain('DOING')
  })

  // ★ 状态 chip 是照工作流画的,不是写死 TODO/DONE —— 自定义过状态的人打开这一屏不该少几档。
  it('状态那排照工作流画,活跃态和完成态之间有那道分隔', () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const chips = Array.from(document.querySelectorAll('.tchips .tchip')).map((e) => e.textContent)
    expect(chips).toEqual(['TODO', 'DOING', 'DONE', 'CANCELLED'])
    expect(document.querySelector('.tchips__sep')).not.toBeNull()
  })

  // ★★ 见文件头③。用 set-state 置 DONE 会把重复那条循环悄悄掐断,而界面上一点异常都没有。
  it('点第一个完成态走 tasks.complete;点别的活跃态才走 set-state', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    ;(document.querySelectorAll('.tchips .tchip')[2] as HTMLElement).click() // DONE
    await flush()
    expect(ops()).toEqual(['tasks.complete'])

    const s2 = mount()
    s2.open('t1', SNAP)
    ;(document.querySelectorAll('.tchips .tchip')[1] as HTMLElement).click() // DOING
    await flush()
    expect(asked[0]).toEqual(['tasks.set-state', { id: 't1', state: 'DOING' }])
  })

  // 「取消」是完成态里的第二个 —— 它**不该**推进重复(取消不是完成),所以走 set-state。
  it('「取消」走 set-state,不推进重复', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    ;(document.querySelectorAll('.tchips .tchip')[3] as HTMLElement).click() // CANCELLED
    await flush()
    expect(asked[0]).toEqual(['tasks.set-state', { id: 't1', state: 'CANCELLED' }])
  })

  it('改计划时间:发的是那个瞬间的 ISO,只带这一个字段', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const input = q<HTMLInputElement>('[data-field="scheduled"]')
    input.value = '2026-08-10T09:00'
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(asked[0]![0]).toBe('tasks.reschedule')
    expect(asked[0]![1]).toEqual({ id: 't1', scheduled: fromLocalInput('2026-08-10T09:00') })
  })

  // ★ 清空 = 显式 null(主进程用 `'scheduled' in patch` 判要不要动这个字段)。
  it('清空日期发的是 null,不是 undefined、也不是空串', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const input = q<HTMLInputElement>('[data-field="scheduled"]')
    input.value = ''
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(asked[0]![1]).toEqual({ id: 't1', scheduled: null })
    expect('scheduled' in asked[0]![1]).toBe(true)
  })

  // 日期控件**装不下**"下周三"这种字(浏览器和 jsdom 都会把它净化成空串)—— 所以那一下的
  // 语义就是"清除",和点「清除」走的是同一条。这条测试记着这个事实:代码里那道
  // `fromLocalInput` 的判空**不是**为了兜这种输入(它兜的是解析失败),别照着"用户能打进
  // 乱字符"的假设去改上面那段分支。真正的解析边界由最上面那节纯函数钉。
  it('日期框里塞不进乱字符 —— 净化成空之后走的是清除那条', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const input = q<HTMLInputElement>('[data-field="deadline"]')
    input.value = '下周三'
    expect(input.value).toBe('')
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(asked[0]).toEqual(['tasks.reschedule', { id: 't1', deadline: null }])
    // 关键是**没有把一个乱字符串当时间发出去**
    expect(asked.every(([, arg]) => arg['deadline'] === null || typeof arg['deadline'] === 'undefined')).toBe(true)
  })

  // 发的都是**改完之后的整份**,而且要说清动的是哪一份:`userTags`(人自己的,同步不碰)
  // 还是 `tags`(源头镜像)。少了 `field`,点 ✕ 去掉一枚 `tags` 里的标签会被主进程当成
  // "把 userTags 覆写成剩下的 tags" —— 那枚没删掉,人自己的标签反而没了。
  it('标签:回车加一个落 userTags,✕ 去一个动的是它自己那一份', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const tagin = q<HTMLInputElement>('[data-field="tagin"]')
    tagin.value = '#家里'
    tagin.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    // `#` 是界面上的装饰,不进标签本身;`#周报` 在 `tags` 里,不会被带进这一份
    expect(asked[0]).toEqual(['tasks.set-tags', { id: 't1', tags: ['家里'], field: 'userTags' }])

    // 手动待办的 `tags` 照旧删得掉(会议的那几枚才不给 ✕)
    const s2 = mount()
    s2.open('t1', SNAP)
    ;(q('[data-act="untag"]') as HTMLElement).click()
    await flush()
    expect(asked[0]).toEqual(['tasks.set-tags', { id: 't1', tags: [], field: 'tags' }])

    // 人自己那一份:✕ 只动 userTags,`tags` 里的 `#周报` 不受牵连
    const s3 = mount()
    s3.open('t3', SNAP)
    ;(q('[data-act="untag"][data-own="1"]') as HTMLElement).click()
    await flush()
    expect(asked[0]).toEqual(['tasks.set-tags', { id: 't3', tags: ['容量规划'], field: 'userTags' }])
  })

  it('备注:失焦(change)时才存,存的是原文', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const notes = q<HTMLTextAreaElement>('[data-field="notes"]')
    notes.value = '这周只有一件事'
    notes.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(asked[0]).toEqual(['tasks.set-notes', { id: 't1', notes: '这周只有一件事' }])
  })

  it('等别人:点一下立旗子,再点撤掉(发的是取反后的值)', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    ;(q('[data-act="waiting"]') as HTMLElement).click()
    await flush()
    expect(asked[0]).toEqual(['tasks.set-waiting', { id: 't1', waiting: true }])
  })

  it('重复:念的是那条规则的人话(含间隔),而且只念不给改', () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const body = document.body.textContent ?? ''
    // every=2 必须出现在那句里 —— 吞掉它就和真实行为差一倍
    expect(body).toContain('每 2 周的周一')
    expect(body).toContain('从计划日算')
    expect(body).toContain('重复规则和删除这条待办要在电脑上做')
  })

  it('主进程拒了要把那句话贴出来,不是点了没反应', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    fail = '这条已经不在了,下拉刷新看看。'
    ;(q('[data-act="waiting"]') as HTMLElement).click()
    await flush()
    expect(q('.banner--bad').textContent).toContain('不在了')
  })
})

describe('飞书会议:只读的那一半', () => {
  // ★★ 见文件头②。给一个禁用的输入框(或者更糟:一个能改的)都是在骗人 —— 改了会在下一次
  //    同步被覆盖回去,而界面上什么都不说。
  it('标题/时间是纯文本,一个输入框都不给', () => {
    const sheet = mount()
    sheet.open('m1', SNAP)
    expect(document.querySelector('[data-field="title"]')).toBeNull()
    expect(document.querySelector('[data-field="scheduled"]')).toBeNull()
    expect(document.querySelector('[data-field="deadline"]')).toBeNull()
    // ⚠️ 标签**不在**这份只读清单里了(2026-09-18):加标签的入口照给,写的是 `userTags`,
    // 同步一个字都不碰它。以前这儿也藏着,于是一场会永远只能带着飞书给的那枚,自己想按项目
    // 打标签无路可走 —— 而输入框收下了、刷新就没了,界面上什么都不说。
    expect(document.querySelector('[data-field="tagin"]')).not.toBeNull()
    // 但**源头那几枚仍然不给 ✕** —— 删了下一跳同步就贴回来,一颗按下去没反应的按钮比没有更坏。
    expect(document.querySelector('[data-act="untag"]')).toBeNull()
    expect(q('.tsheet__title--ro').textContent).toBe('和设计组对一版')
    // 时间读成一个区间(全天/解析不出时刻的会明说"未标注时刻",不留空白)
    expect(q('.tfield__ro').textContent).toMatch(/\d{2}-\d{2} \d{2}:\d{2}–\d{2}:\d{2}/)
  })

  it('为什么改不了当场说清楚,而不是让人猜界面坏了', () => {
    const sheet = mount()
    sheet.open('m1', SNAP)
    expect(document.body.textContent).toContain('由飞书上这条会议决定')
  })

  // 备注**不在**镜像字段里(它是人的地盘,同步一个字都不碰),所以会议的备注照样能写。
  it('备注照旧能写,而且标出来"同步不会覆盖"', async () => {
    const sheet = mount()
    sheet.open('m1', SNAP)
    expect(document.body.textContent).toContain('备注(你写的,同步不会覆盖)')
    const notes = q<HTMLTextAreaElement>('[data-field="notes"]')
    notes.value = '记得带上上次那版'
    notes.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(asked[0]).toEqual(['tasks.set-notes', { id: 'm1', notes: '记得带上上次那版' }])
  })

  it('会议室给全名、会议链接可点,会议的镜像标签照常显示但删不掉', () => {
    const sheet = mount()
    sheet.open('m1', SNAP)
    expect(document.body.textContent).toContain('3层-NO.307 青松厅(6) Acme-A座')
    expect(q<HTMLAnchorElement>('.tsheet__srcinfo a').href).toBe('https://vc.feishu.cn/j/123')
    const tag = Array.from(document.querySelectorAll('.ttag')).find((e) => e.textContent === '#已确认')
    expect(tag).toBeTruthy()
    expect(tag!.querySelector('button')).toBeNull()
  })
})

describe('广播回来的重画', () => {
  // ★ 电脑上改了什么,开着的这一屏当场跟上 —— 它自己不取数(清单那屏喂过来)。
  it('喂一份新快照 ⇒ 屏幕上跟着变', () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const next: PhoneSnapshot = {
      ...SNAP,
      tasks: [{ ...SNAP.tasks![0]!, title: '交周报(电脑上改过了)' }, SNAP.tasks![1]!]
    }
    sheet.sync(next)
    expect(q<HTMLInputElement>('[data-field="title"]').value).toBe('交周报(电脑上改过了)')
  })

  // ★★ 见文件头④。tasks:event 每次写入都回来一趟,而这一屏有两个文本框 —— 手指还在里面时
  //    重画一次就丢一次内容和光标(main.ts 的语音那一排栽过同一条:"根本打不进字")。
  it('手指还在备注里 ⇒ 那一次重画压后,打的字不动', async () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    const notes = q<HTMLTextAreaElement>('[data-field="notes"]')
    notes.focus()
    notes.value = '正在写到一半'
    sheet.sync({ ...SNAP, tasks: [{ ...SNAP.tasks![0]!, title: '别的设备改了标题' }, SNAP.tasks![1]!] })
    expect(q<HTMLTextAreaElement>('[data-field="notes"]').value).toBe('正在写到一半')
    // 标题也还没跟着变 —— 那一次重画整块压后了
    expect(q<HTMLInputElement>('[data-field="title"]').value).toBe('交周报')
    // 失焦之后把欠的那次补上
    notes.blur()
    await flush()
    expect(q<HTMLInputElement>('[data-field="title"]').value).toBe('别的设备改了标题')
  })

  // 别的设备把它删了。**不自动关掉**:一屏突然消失比一句解释更让人不确定刚才发生了什么。
  it('这条不在了 ⇒ 说出来,而不是空白或自己关掉', () => {
    const sheet = mount()
    sheet.open('t1', SNAP)
    sheet.sync({ ...SNAP, tasks: [SNAP.tasks![1]!] })
    expect(sheet.isOpen()).toBe(true)
    expect(q('.tsheet__say').textContent).toContain('已经不在了')
  })
})
