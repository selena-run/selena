// 本机学到的压缩耗时。落盘层薄,但有三件事非钉不可:脏磁盘不能让它炸、假样本不能进历史、
// 学到的数要真的换掉默认值。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DEFAULT_COMPACT_ETA_MS, ETA_MAX_MS, ETA_MIN_MS } from '../shared/compact-progress'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

async function fresh(): Promise<typeof import('./compact-eta')> {
  vi.resetModules()
  return await import('./compact-eta')
}

const file = (): string => join(userData, 'compact-eta.json')

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'compact-eta-'))
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
})

describe('compactEtaMs', () => {
  it('没历史 → 默认值(实测 p50)', async () => {
    const m = await fresh()
    expect(m.compactEtaMs()).toBe(DEFAULT_COMPACT_ETA_MS)
  })

  it('磁盘上是垃圾 → 也是默认值,不抛', async () => {
    for (const junk of ['not json', '{"samples":"nope"}', '[null,"x",-1,0]', '']) {
      writeFileSync(file(), junk)
      const m = await fresh()
      expect(m.compactEtaMs()).toBe(DEFAULT_COMPACT_ETA_MS)
    }
  })

  it('学到之后用学到的(中位数)', async () => {
    writeFileSync(file(), JSON.stringify([70_000, 80_000, 90_000]))
    const m = await fresh()
    expect(m.compactEtaMs()).toBe(80_000)
  })
})

describe('noteCompactDuration', () => {
  it('记下来,而且落盘', async () => {
    const m = await fresh()
    expect(m.noteCompactDuration(88_000)).toBe(true)
    expect(m.compactEtaMs()).toBe(88_000)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual([88_000])
  })

  // 这条是这个文件的正题:假样本(机器睡过去、压缩卡住、时钟被调)必须**扔掉**而不是夹住 ——
  // 夹住等于把一个不是压缩耗时的数记进 10 格历史里,之后 10 次都跟着偏。
  it('明显不是一次压缩的样本一律不收', async () => {
    const m = await fresh()
    for (const bad of [0, -1, 900, 4_999, 21 * 60_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(m.noteCompactDuration(bad), `${bad} 不该被收下`).toBe(false)
    }
    expect(m.compactEtaMs()).toBe(DEFAULT_COMPACT_ETA_MS)
  })

  it('只留最近 10 次', async () => {
    const m = await fresh()
    for (let i = 0; i < 14; i++) m.noteCompactDuration(60_000 + i * 1_000)
    const disk = JSON.parse(readFileSync(file(), 'utf8')) as number[]
    expect(disk).toHaveLength(10)
    expect(disk[0]).toBe(64_000) // 前 4 个被挤掉了
  })

  // 收进来的样本仍然要过 etaFromSamples 的夹钳:一台真的很慢(或很快)的机器不该把条子带到离谱。
  it('中位数出了区间会被夹住', async () => {
    const m = await fresh()
    for (let i = 0; i < 3; i++) m.noteCompactDuration(10_000)
    expect(m.compactEtaMs()).toBe(ETA_MIN_MS)
    const m2 = await fresh()
    m2.resetCompactEtaCache()
    writeFileSync(file(), JSON.stringify([15 * 60_000, 15 * 60_000, 15 * 60_000]))
    const m3 = await fresh()
    expect(m3.compactEtaMs()).toBe(ETA_MAX_MS)
  })
})

describe('按引擎分开学', () => {
  it('Codex 的样本不进 Claude 那份,反过来也是;各自落各自的文件', async () => {
    const m = await fresh()
    const codexDefault = m.compactEtaMs('codex')
    m.noteCompactDuration(88_000)
    expect(m.compactEtaMs('codex')).toBe(codexDefault)
    m.noteCompactDuration(50_000, 'codex')
    expect([m.compactEtaMs(), m.compactEtaMs('codex')]).toEqual([88_000, 50_000])
    expect(JSON.parse(readFileSync(join(userData, 'compact-eta-codex.json'), 'utf8'))).toEqual([50_000])
  })
})
