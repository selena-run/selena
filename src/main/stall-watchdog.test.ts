// 卡顿归因那条判据 —— `attribute()` 是纯函数,这里只测它。
//
// 为什么单独拎出来测:整个 watchdog 要真连 inspector、真起采样,在单测里跑不动;而真正
// 容易写错、写错了又**看起来完全正常**的只有这一条规则。判反的后果是界面反过来诬告应用:
// 人点开一条"应用自己卡的",翻出来的却是一份主线程全程 idle 的 profile,什么都找不到。
//
// 变异验证(要真跑一遍确认变红):
//   ① 把 `busyMs >= stallMs * APP_BUSY_RATIO` 的不等号反过来 → 「忙满了算 app」「几乎没忙算
//      machine」两条同时变红。
//   ② 把 `busyMs == null` 的分支改成 `busyMs <= 0` → 「全程 idle 要判成 machine」变红
//      (它会被误记成"说不好")。
//   ③ rotateProfiler 里把"先开新的"挪到收旧的之后 → 「滚动时份数不归零」变红。

import { console as inspectorConsole } from 'node:inspector'
import { afterEach, describe, expect, it, vi } from 'vitest'

// 这个模块顶层 import 了 electron 链上的东西(store-file → electron)。归因是纯计算,
// 用不着它们,但 import 本身得过得去。
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/selena-stall-wd-test' } }))

const added = vi.hoisted(() => [] as Array<{ stallMs: number; files: string[]; cause: string }>)
const written = vi.hoisted(() => [] as string[])
vi.mock('./stall-store', () => ({ addStallEvent: (e: (typeof added)[number]) => added.push(e), diagDir: () => '/tmp/selena-stall-wd-test' }))
vi.mock('./store-file', () => ({ writeFileAtomic: (_p: string, s: string) => (written.push(s), true) }))

const { attribute, startStallWatchdog, stopStallWatchdog } = await import('./stall-watchdog')

/** 搭一份最小 profile:`spans` 是 [是不是忙, 多少个 1ms 样本]。 */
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

describe('attribute', () => {
  it('循环停了 2600ms、主线程也确实忙了 2600ms ⇒ 是应用自己', () => {
    const r = attribute(profileOf([[false, 500], [true, 2600]]), 2600)
    expect(r.cause).toBe('app')
    expect(r.busyMs).toBeGreaterThanOrEqual(2500)
  })

  it('循环停了 520ms 但主线程全程空着 ⇒ 是机器,不是"说不好"', () => {
    // 这就是他那 45 条历史里的 43 条:别的程序在抢 CPU,应用一行代码都没错。
    const r = attribute(profileOf([[false, 3000]]), 520)
    expect(r.cause).toBe('machine')
    expect(r.busyMs).toBe(0)
  })

  it('忙了一点点但远不够 ⇒ 仍然算机器(忙 100ms 解释不了停 1000ms)', () => {
    expect(attribute(profileOf([[false, 2000], [true, 100], [false, 50]]), 1000).cause).toBe('machine')
  })

  it('刚过一半 ⇒ 算应用(阈值就是 0.5,写在 APP_BUSY_RATIO)', () => {
    expect(attribute(profileOf([[false, 2000], [true, 600], [false, 50]]), 1000).cause).toBe('app')
  })

  it('profile 读不出来 ⇒ 说不好,不猜', () => {
    expect(attribute(null, 800)).toEqual({ cause: 'unknown', busyMs: 0 })
    expect(attribute({ nodes: 'x' }, 800)).toEqual({ cause: 'unknown', busyMs: 0 })
  })
})

// 这一段真连 inspector、真采样、真堵主线程,不 mock 采样那一层 —— 滚动改成了重叠式,
// "名字对不上所以 profile 永远收不回来"这种错只有真跑才看得见。
describe('滚动采样(真 inspector)', () => {
  afterEach(() => {
    stopStallWatchdog()
    vi.restoreAllMocks()
    added.length = 0
    written.length = 0
  })

  function blockMs(ms: number): void {
    const end = performance.now() + ms
    while (performance.now() < end);
  }
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

  it('连着堵两次:每次都留下一份现场、判成应用自己,滚动时份数不归零', async () => {
    const open = new Set<string>()
    let min = Infinity
    const p = inspectorConsole.profile.bind(inspectorConsole)
    const pe = inspectorConsole.profileEnd.bind(inspectorConsole)
    vi.spyOn(inspectorConsole, 'profile').mockImplementation((t) => (open.add(t!), p(t)))
    vi.spyOn(inspectorConsole, 'profileEnd').mockImplementation((t) => {
      open.delete(t!)
      min = Math.min(min, open.size)
      pe(t)
    })

    startStallWatchdog()
    await wait(300)
    blockMs(700)
    await wait(2300)
    expect(added).toHaveLength(1)
    blockMs(900)
    await wait(2300)

    expect(added).toHaveLength(2)
    expect(added.map((e) => e.cause)).toEqual(['app', 'app'])
    expect(written.every((s) => (JSON.parse(s) as { samples: number[] }).samples.length > 100)).toBe(true)
    expect(min).toBe(1)
  }, 15_000)
})
