// 离线分析 .cpuprofile 的算法 —— 和 e2e/cpuprof-top.mjs 同一套逻辑,这里用一份手搭的最小
// profile 钉住行为:构造「idle → 忙 400 个 1ms 样本(含一段明显的热点函数)→ idle」,
// 断言找到了那一段、且热点函数排在第一。
//
// 变异验证:把 `MIN_RUN_MS` 判据删掉 → 「短于阈值的段不报」变红;把 isIdle 的判断改错
// (比如只认 '(idle)' 不认 '(root)')→ 「root 节点本身不算忙」会把 root 自己也当成热点。

import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyzeCpuProfile, peakBusyMs } from './stall-analyze'

/** 搭一份最小 profile:`spans` 是 [是不是忙, 多少个 1ms 样本] 的序列。 */
function profileOf(spans: Array<[busy: boolean, n: number]>): object {
  const nodes = [
    { id: 0, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [1, 2] },
    { id: 1, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
    { id: 2, callFrame: { functionName: 'work', url: 'file:///app/m.js', lineNumber: 0 } }
  ]
  const samples: number[] = []
  const timeDeltas: number[] = []
  for (const [busy, n] of spans) {
    for (let i = 0; i < n; i++) {
      samples.push(busy ? 2 : 1)
      timeDeltas.push(1000)
    }
  }
  return { nodes, samples, timeDeltas, startTime: 0, endTime: timeDeltas.length * 1000 }
}

function fixture(path: string): void {
  // 三个节点:root(0,忙的时候不计入任何函数)、idle(1)、hot(2,一个假装很贵的函数)。
  const nodes = [
    { id: 0, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [1, 2] },
    { id: 1, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
    { id: 2, callFrame: { functionName: 'expensiveWork', url: 'file:///app/main.js', lineNumber: 41 } }
  ]
  // 10 个 idle 样本(每个 1000μs)+ 400 个 hot 样本(连续忙 400ms)+ 10 个 idle 样本。
  const samples: number[] = []
  const timeDeltas: number[] = []
  const IDLE_N = 10
  const HOT_N = 400
  for (let i = 0; i < IDLE_N; i++) {
    samples.push(1)
    timeDeltas.push(1000)
  }
  for (let i = 0; i < HOT_N; i++) {
    samples.push(2)
    timeDeltas.push(1000)
  }
  for (let i = 0; i < IDLE_N; i++) {
    samples.push(1)
    timeDeltas.push(1000)
  }
  const profile = { nodes, samples, timeDeltas, startTime: 0, endTime: timeDeltas.reduce((a, b) => a + b, 0) }
  writeFileSync(path, JSON.stringify(profile))
}

describe('analyzeCpuProfile', () => {
  it('找到连续忙的那一段,起点在 idle 样本之后,且热点函数是那个贵的', () => {
    const dir = mkdtempSync(join(tmpdir(), 'selena-stall-analyze-'))
    try {
      const p = join(dir, 'x.cpuprofile')
      fixture(p)
      const runs = analyzeCpuProfile(p)
      expect(runs).toHaveLength(1)
      const [run] = runs
      // 10 个 1ms 的 idle 样本之后才开始忙;startMs 取的是第一个忙样本自己的累计时间戳
      // (含它自己那一格 delta),所以是 11 不是 10。
      expect(run.startMs).toBe(11)
      // 400 个 1ms 的忙样本,首尾两次 timeDelta 之间少算一格,399ms 合理。
      expect(run.runMs).toBeGreaterThanOrEqual(398)
      expect(run.hot[0].label).toContain('expensiveWork')
      expect(run.hot[0].label).toContain('main.js:42') // lineNumber 是 0-based,显示要 +1
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('短于 300ms 的忙段不报 —— 日常宏任务不该被当成卡顿证据', () => {
    const dir = mkdtempSync(join(tmpdir(), 'selena-stall-analyze-short-'))
    try {
      const p = join(dir, 'short.cpuprofile')
      const nodes = [
        { id: 0, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [1, 2] },
        { id: 1, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
        { id: 2, callFrame: { functionName: 'quickWork', url: 'file:///app/x.js', lineNumber: 1 } }
      ]
      const samples = [1, 2, 2, 2, 1] // 只忙 3ms
      const timeDeltas = [1000, 1000, 1000, 1000, 1000]
      writeFileSync(p, JSON.stringify({ nodes, samples, timeDeltas, startTime: 0, endTime: 5000 }))
      expect(analyzeCpuProfile(p)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// 卡顿归因全押在这个函数上(stall-watchdog 的 `attribute`)。判错的代价不对称:
// 把机器的锅记成应用的,人就去翻一份主线程全程 idle 的 profile,什么也找不到。
describe('peakBusyMs(落盘那一刻的定性)', () => {
  it('主线程真忙过:报出那一段的长度', () => {
    // 尾部 1 秒内有一段连续忙 400ms。
    expect(peakBusyMs(profileOf([[false, 2000], [true, 400], [false, 10]]), 2500)).toBeGreaterThanOrEqual(398)
  })

  it('全程 idle:回 0 而不是 null —— 这是"不是我们的锅"的证据,不是"不知道"', () => {
    expect(peakBusyMs(profileOf([[false, 3000]]), 2500)).toBe(0)
  })

  it('忙段在窗口之前(早几十秒的另一件事)不算数', () => {
    // 开头忙 2 秒,之后 10 秒全 idle;只看最后 2.5 秒 ⇒ 那一段够不着。
    expect(peakBusyMs(profileOf([[true, 2000], [false, 10_000]]), 2500)).toBe(0)
  })

  it('形状不认识就回 null,绝不抛 —— 这段跑在刚卡完的主进程上', () => {
    expect(peakBusyMs(null, 2500)).toBeNull()
    expect(peakBusyMs({}, 2500)).toBeNull()
    expect(peakBusyMs({ nodes: [], samples: [], timeDeltas: [] }, 2500)).toBeNull() // 缺 startTime/endTime
    expect(peakBusyMs('这不是 profile', 2500)).toBeNull()
  })
})
