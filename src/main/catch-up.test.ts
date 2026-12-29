// 窗口关着的时候发生的事,回来要看得见 —— 而且**只补它真的错过的那一段**。
//
// 两个方向都会静默出错:
//  · 补少了 = 手机上聊的那段在电脑上凭空消失(而手机上明明还在,最难解释的一种);
//  · 补多了 = 同一段话画两遍(applyEvent 不幂等,重放一条 tool start 会多一张卡)。
// 范围只能是「上一次 store:save → 建这个窗口那一刻」:再往后的它已经实时收过了。
//
// 2026-12-10 起来源是 tab-journal.ts 的落盘日志(不是事件环),所以**跨重启**也要成立:
// 关窗 → 手机上聊 → 重启电脑 → 开窗,那几轮照样要回来。

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { BUTLER_RUN_ID } from '../shared/butler'

let userData = mkdtempSync(join(tmpdir(), 'selena-catchup-'))
const dirs = [userData]

vi.mock('electron', () => ({
  app: { getPath: () => userData },
  BrowserWindow: { getAllWindows: () => [] }
}))

const fanout = await import('./fanout')
const journal = await import('./tab-journal')
const { broadcast, noteStateSaved, noteWindowOpened, forgetWindow, catchUpFor, __resetPeersForTest } = fanout

const ev = (runId: string, t: string, kind = 'notice'): Record<string, unknown> => ({ kind, runId, t })
const texts = (r: { events: unknown[] }): unknown[] => r.events.map((e) => (e as { t?: unknown }).t ?? (e as { kind: string }).kind)

/** 模拟一次重启:先把待写的刷掉(= 退出前的 flushAllStores),再把进程级状态全清掉。 */
function restart(): void {
  journal.__resetTabJournalForTest({ flush: true })
  __resetPeersForTest()
}

beforeEach(() => {
  // 先刷再换目录:上一条用例没跑完的去抖写入要落在它自己的目录里,不能落进新的。
  journal.__resetTabJournalForTest({ flush: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-catchup-'))
  dirs.push(userData)
  __resetPeersForTest()
})

afterAll(() => {
  journal.__resetTabJournalForTest({ flush: true })
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

describe('窗口的补齐范围', () => {
  it('只补「上一次落盘 → 建窗口那一刻」这一段', () => {
    broadcast('agent:event', ev('tab-1', '落盘前'))
    noteStateSaved() // ← 冷底稿写到这儿
    broadcast('agent:event', ev('tab-1', '窗口关着时发生的'))
    noteWindowOpened(1) // ← 新窗口从这儿开始收实时
    broadcast('agent:event', ev('tab-1', '窗口开了之后的'))

    expect(texts(catchUpFor(1))).toEqual(['窗口关着时发生的'])
  })

  // ★ 补多了就是重复画 —— 窗口开着期间的每一条它都实时收过
  it('窗口开着期间的一条都不补', () => {
    noteStateSaved()
    noteWindowOpened(1)
    for (let i = 0; i < 5; i++) broadcast('agent:event', ev('tab-1', String(i)))
    expect(catchUpFor(1).events).toEqual([])
  })

  // ★ 原来这里是「还没有过水位线 → 不补」:分不清「什么都没错过」和「错过了全部」,只好一条不补,
  //   于是重启之后、开窗之前手机上聊的那些在桌面上永远看不到。日志只装冷底稿之后的那段
  //   (落盘就清),这个歧义不存在了。
  it('这个进程还没落过盘(刚启动、还没开窗)→ 手机上聊的照样补', () => {
    broadcast('agent:event', ev('tab-1', '开窗前在手机上说的'))
    noteWindowOpened(1)
    expect(texts(catchUpFor(1))).toEqual(['开窗前在手机上说的'])
  })

  it('没登记过的窗口 → 什么都不补(宁可少补也不重复画)', () => {
    noteStateSaved()
    broadcast('agent:event', ev('tab-1', 'x'))
    expect(catchUpFor(999).events).toEqual([])
  })

  it('只补主对话的 agent:event —— 别的通道、秘书那半边、不带 runId 的都不补', () => {
    noteStateSaved()
    broadcast('agent:event', ev('tab-1', '要的'))
    broadcast('tasks:event', ev('tab-1', '别的通道'))
    broadcast('agent:event', ev(BUTLER_RUN_ID, '助理的'))
    broadcast('agent:event', { kind: 'notice', t: '没有 runId' })
    noteWindowOpened(1)
    expect(texts(catchUpFor(1))).toEqual(['要的'])
  })

  it('窗口没了就把它的登记忘掉(别攒着)', () => {
    noteStateSaved()
    broadcast('agent:event', ev('tab-1', 'x'))
    noteWindowOpened(1)
    forgetWindow(1)
    expect(catchUpFor(1).events).toEqual([])
  })

  // 同一个进程里窗口在流式半路打开:已经吐出来的半句要先画上,后面实时的 delta 才接得上。
  it('同一个进程里 delta 照补(内存里留着)', () => {
    noteStateSaved()
    broadcast('agent:event', { kind: 'assistant-delta', runId: 'tab-1', text: '前半' })
    noteWindowOpened(1)
    expect(catchUpFor(1).events).toMatchObject([{ kind: 'assistant-delta', runId: 'tab-1', text: '前半' }])
  })

  it('超过上限丢了最早的 ⇒ 报 gap(少补要说出来)', () => {
    noteStateSaved()
    for (let i = 0; i <= journal.JOURNAL_MAX; i++) broadcast('agent:event', { kind: 'assistant-delta', runId: 'tab-1', text: 'x' })
    noteWindowOpened(1)
    const r = catchUpFor(1)
    expect(r.gap).toBe(true)
    expect(r.events).toHaveLength(journal.JOURNAL_MAX)
    // 落一次盘 gap 就清了 —— 冷底稿已经是全部
    noteStateSaved()
    expect(catchUpFor(1).gap).toBe(false)
  })
})

describe('跨重启', () => {
  // ★ 这次要修的那件事本身:关窗 → 手机上聊 → 重启 → 开窗
  it('上一个进程窗口关着时的那几轮,重启后开窗照样补回来', () => {
    noteStateSaved()
    broadcast('agent:event', ev('tab-1', '手机上问的', 'user'))
    broadcast('agent:event', ev('tab-1', '她答的', 'assistant-text'))
    restart()

    noteWindowOpened(1)
    expect(texts(catchUpFor(1))).toEqual(['手机上问的', '她答的'])
  })

  it('上一个进程留下的排在前面,这个进程开窗前的接在后面,开窗后的不补', () => {
    noteStateSaved()
    broadcast('agent:event', ev('tab-1', '上一个进程'))
    restart()

    broadcast('agent:event', ev('tab-1', '这个进程开窗前'))
    noteWindowOpened(1)
    broadcast('agent:event', ev('tab-1', '开窗后'))
    expect(texts(catchUpFor(1))).toEqual(['上一个进程', '这个进程开窗前'])
  })

  // 盘上那份不存 delta:进程一死流式不会再有下文,定稿事件带全文
  it('盘上不存 delta,定稿事件留着', () => {
    noteStateSaved()
    broadcast('agent:event', { kind: 'assistant-delta', runId: 'tab-1', text: '半' })
    broadcast('agent:event', { kind: 'assistant-text', runId: 'tab-1', text: '半句完整' })
    restart()

    noteWindowOpened(1)
    expect(catchUpFor(1).events).toMatchObject([{ kind: 'assistant-text', runId: 'tab-1', text: '半句完整' }])
    expect(catchUpFor(1).events).toHaveLength(1)
  })

  // ★ 落盘就清:冷底稿已经有了,重启后再补一遍就是同一段画两遍
  it('落过盘的那段重启后不再补', () => {
    noteStateSaved()
    broadcast('agent:event', ev('tab-1', '已经进了冷底稿'))
    noteStateSaved()
    restart()

    noteWindowOpened(1)
    expect(catchUpFor(1).events).toEqual([])
  })

  it('重启后开窗、落了盘,盘上那份也清掉(再重启一次不会又补一遍)', () => {
    noteStateSaved()
    broadcast('agent:event', ev('tab-1', '一次'))
    restart()
    noteWindowOpened(1)
    expect(texts(catchUpFor(1))).toEqual(['一次'])
    noteStateSaved()
    restart()
    noteWindowOpened(1)
    expect(catchUpFor(1).events).toEqual([])
  })

  // 上一个进程死的时候还在跑的那一路:不替它收工,转圈会一直转
  it('死在半路的那一路,读回来末尾补一条 busy:false;正常收工的不补', () => {
    noteStateSaved()
    broadcast('agent:event', { kind: 'busy', runId: 'tab-dead', busy: true })
    broadcast('agent:event', { kind: 'busy', runId: 'tab-done', busy: true })
    broadcast('agent:event', { kind: 'busy', runId: 'tab-done', busy: false })
    restart()

    noteWindowOpened(1)
    const tail = catchUpFor(1).events.slice(-1)
    expect(tail).toEqual([{ kind: 'busy', runId: 'tab-dead', busy: false }])
    expect(catchUpFor(1).events).toHaveLength(4)
  })

  it('盘上的东西不可信:形状不对的条目丢掉,秘书的不认', () => {
    noteStateSaved()
    broadcast('agent:event', ev('tab-1', 'ok'))
    journal.__resetTabJournalForTest({ flush: true })
    const path = join(userData, 'tab-journal.json')
    expect(existsSync(path)).toBe(true)
    const disk = JSON.parse(readFileSync(path, 'utf8')) as { events: unknown[] }
    expect(disk.events).toHaveLength(1)
    // 手工往盘上塞几条坏的
    writeFileSync(path, JSON.stringify({ version: 1, events: [...disk.events, null, 'x', { kind: 'user' }, { kind: 'user', runId: BUTLER_RUN_ID }] }))
    __resetPeersForTest()
    noteWindowOpened(1)
    expect(texts(catchUpFor(1))).toEqual(['ok'])
  })
})
