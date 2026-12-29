import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActivityContext } from '../shared/activity'
import { DEFAULT_WORK_SPANS } from '../shared/task-capacity'

// 按习惯建议丢掉:键怎么分、连击怎么记 / 清零、过期、坏文件。走真的磁盘(临时目录)。

const h = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => h.userData } }))

import { HABIT_MIN_DROPS, HABIT_TTL_DAYS, coerceHabits, habitKey, habitLookup, noteDecisions } from './activity-habits'

const SPANS = DEFAULT_WORK_SPANS // 10:00–12:30、14:00–19:00
const at = (hh: number, mm = 0, d = 17): string => new Date(2026, 10, d, hh, mm).toISOString()
const NOW = new Date(2026, 10, 17, 23, 0).getTime()
const B = (host: string, hh: number): { start: string; minutes: number; context: ActivityContext } => ({
  start: at(hh),
  minutes: 30,
  context: { kind: 'browser', app: 'Chrome', host }
})
const file = (): string => join(h.userData, 'activity', 'drop-habits.json')

beforeEach(() => {
  h.userData = mkdtempSync(join(tmpdir(), 'selena-habits-'))
})
afterEach(() => {
  rmSync(h.userData, { recursive: true, force: true })
})

describe('habitKey', () => {
  it('网站按 host(去 www、小写),应用按 bundleId 没有就用名字;工作时间内外分开', () => {
    expect(habitKey(B('www.Bilibili.com', 21), SPANS)).toBe('off:host:bilibili.com')
    expect(habitKey(B('bilibili.com', 15), SPANS)).toBe('work:host:bilibili.com')
    expect(habitKey({ start: at(21), minutes: 30, context: { kind: 'app', app: '网易云音乐', bundleId: 'com.netease.music' } }, SPANS)).toBe('off:app:com.netease.music')
    expect(habitKey({ start: at(21), minutes: 30, context: { kind: 'app', app: 'Steam' } }, SPANS)).toBe('off:app:Steam')
  })
  it('Selena 项目 / IM / 视频会 / 离开 / 没有 host 的浏览器 ⇒ 不参与', () => {
    for (const context of [
      { kind: 'selena', projectId: 'p' },
      { kind: 'im', label: '某某 IM' },
      { kind: 'vc' },
      { kind: 'away' },
      { kind: 'browser', app: 'Firefox' }
    ] as ActivityContext[]) {
      expect(habitKey({ start: at(21), minutes: 30, context }, SPANS)).toBeNull()
    }
  })
})

describe('noteDecisions + habitLookup', () => {
  it(`连续丢 ${HABIT_MIN_DROPS} 次才建议;算给一次就清零`, () => {
    const seg = B('bilibili.com', 21)
    noteDecisions([{ seg, dropped: true }, { seg, dropped: true }], SPANS, NOW)
    expect(habitLookup(SPANS, NOW)(seg)).toBeUndefined()
    noteDecisions([{ seg, dropped: true }], SPANS, NOW)
    expect(habitLookup(SPANS, NOW)(seg)).toEqual({ by: 'habit', why: '工作时间以外的 bilibili.com 你最近连续丢了 3 次' })
    noteDecisions([{ seg, dropped: false }], SPANS, NOW)
    expect(habitLookup(SPANS, NOW)(seg)).toBeUndefined()
  })

  it('下班后丢的不连坐上班时间的同一个网站', () => {
    const eve = B('github.com', 21)
    noteDecisions([eve, eve, eve].map((seg) => ({ seg, dropped: true })), SPANS, NOW)
    expect(habitLookup(SPANS, NOW)(eve)?.by).toBe('habit')
    expect(habitLookup(SPANS, NOW)(B('github.com', 15))).toBeUndefined()
  })

  it(`${HABIT_TTL_DAYS} 天没再碰过的键作废`, () => {
    const seg = B('bilibili.com', 21)
    noteDecisions([seg, seg, seg].map((s) => ({ seg: s, dropped: true })), SPANS, NOW)
    expect(habitLookup(SPANS, NOW + (HABIT_TTL_DAYS - 1) * 86_400_000)(seg)?.by).toBe('habit')
    expect(habitLookup(SPANS, NOW + (HABIT_TTL_DAYS + 1) * 86_400_000)(seg)).toBeUndefined()
  })

  it('不参与习惯的段不写文件', () => {
    noteDecisions([{ seg: { start: at(21), minutes: 30, context: { kind: 'im' } }, dropped: true }], SPANS, NOW)
    expect(() => readFileSync(file())).toThrow()
  })

  it('坏文件 / 手改的垃圾条目:逐条丢掉,不抛,好的照用', () => {
    mkdirSync(join(h.userData, 'activity'), { recursive: true })
    writeFileSync(file(), '{not json')
    expect(habitLookup(SPANS, NOW)(B('bilibili.com', 21))).toBeUndefined()
    writeFileSync(
      file(),
      JSON.stringify({
        'off:host:bilibili.com': { n: 5, at: new Date(NOW).toISOString() },
        'off:host:x.com': { n: 'lots', at: new Date(NOW).toISOString() },
        'off:host:y.com': { n: 4, at: 'yesterday' },
        'off:host:z.com': null
      })
    )
    expect(habitLookup(SPANS, NOW)(B('bilibili.com', 21))?.why).toMatch(/连续丢了 5 次/)
    expect(habitLookup(SPANS, NOW)(B('x.com', 21))).toBeUndefined()
    expect(coerceHabits([1, 2])).toEqual({})
    expect(coerceHabits({ k: { n: 0, at: at(1) } })).toEqual({})
  })
})
