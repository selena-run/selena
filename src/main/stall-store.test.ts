// 卡顿诊断的落盘面(userData/diagnostics/index.json)—— 开关、事件列表、清理。
//
// 变异验证(要真跑一遍确认变红):
//   ① 把 `coerce()` 里 `enabled` 的判定从 `=== true` 改成 `!== false` → 「默认关」那条变红。
//   ② 把 `addStallEvent` 里的裁剪循环删掉 → 「超过上限裁掉最旧的并删它的文件」变红。
//   ③ 把 `clearStallEvents` 里的 `deleteEventFiles` 调用删掉 → 「清空要带走盘上的 .cpuprofile」变红。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

async function loadModule(): Promise<typeof import('./stall-store')> {
  vi.resetModules()
  return import('./stall-store')
}

let base = ''
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'selena-stall-'))
  userData = join(base, 'userData')
  mkdirSync(userData, { recursive: true })
})
afterEach(async () => {
  try {
    const { flushAllStores } = await import('./store-file')
    flushAllStores()
  } catch {
    /* 没加载过就没什么要刷的 */
  }
  rmSync(base, { recursive: true, force: true })
})

/** 归因那几列在这一组里不是被测对象 —— 统一给一份,免得每行都拖一截噪音。 */
const ATTR = { cause: 'machine' as const, busyMs: 0, load1: 0, cpus: 8 }

describe('开关', () => {
  it('默认关 —— 不该替用户决定一直常驻采样', async () => {
    const m = await loadModule()
    expect(m.isStallEnabled()).toBe(false)
  })

  it('打开之后落盘,下次读表仍是开着的', async () => {
    const m = await loadModule()
    m.setStallEnabled(true)
    const { flushAllStores } = await import('./store-file')
    flushAllStores()

    const m2 = await loadModule()
    expect(m2.isStallEnabled()).toBe(true)
  })
})

describe('历史事件', () => {
  it('最新的在前', async () => {
    const m = await loadModule()
    m.addStallEvent({ id: 'a', at: '2026-01-01T00:00:00.000Z', stallMs: 600, files: [], ...ATTR })
    m.addStallEvent({ id: 'b', at: '2026-01-02T00:00:00.000Z', stallMs: 900, files: [], ...ATTR })
    expect(m.listStallEvents().map((e) => e.id)).toEqual(['b', 'a'])
  })

  it('超过上限时裁掉最旧的一条,并删它名下的 .cpuprofile', async () => {
    const m = await loadModule()
    mkdirSync(m.diagDir(), { recursive: true })
    const oldFile = join(m.diagDir(), 'old.cpuprofile')
    writeFileSync(oldFile, '{}')
    m.addStallEvent({ id: 'old', at: '2026-01-01T00:00:00.000Z', stallMs: 500, files: ['old.cpuprofile'], ...ATTR })
    for (let i = 0; i < 50; i++) {
      m.addStallEvent({ id: `e${i}`, at: '2026-01-02T00:00:00.000Z', stallMs: 500, files: [], ...ATTR })
    }
    expect(m.listStallEvents().find((e) => e.id === 'old')).toBeUndefined()
    expect(existsSync(oldFile)).toBe(false)
  })

  it('清空历史时把盘上的 .cpuprofile 一起带走', async () => {
    const m = await loadModule()
    mkdirSync(m.diagDir(), { recursive: true })
    const f = join(m.diagDir(), 'x.cpuprofile')
    writeFileSync(f, '{}')
    m.addStallEvent({ id: 'x', at: '2026-01-01T00:00:00.000Z', stallMs: 700, files: ['x.cpuprofile'], ...ATTR })
    m.clearStallEvents()
    expect(m.listStallEvents()).toEqual([])
    expect(existsSync(f)).toBe(false)
  })

  it('坏数据(缺 id/at/stallMs)被丢弃,不读进内存', async () => {
    const m = await loadModule()
    mkdirSync(m.diagDir(), { recursive: true })
    writeFileSync(
      join(m.diagDir(), 'index.json'),
      JSON.stringify({ enabled: false, events: [{ id: 'bad' }, { id: 'ok', at: '2026-01-01T00:00:00.000Z', stallMs: 1, files: [] }], ...ATTR })
    )
    const m2 = await loadModule()
    expect(m2.listStallEvents().map((e) => e.id)).toEqual(['ok'])
  })
})
