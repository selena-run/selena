// 有界追加日志。这里钉死的是**上限本身** —— 它存在的理由就是"日志器没有能力搞垮磁盘"
// (设计文档 P0-1:2026-07-27 崩溃日志写了 25 GB)。所以最重要的一条是
// 「灌 10 万条也不会超过 maxBytes×2」,而不是任何单个函数的分支覆盖。
//
// 真读写磁盘,不桩 fs:这个模块的行为**就是**文件布局(滚了几代、尾巴读得对不对),桩掉等于不测。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { appendBounded, tailLines, resetFolds, DEFAULT_MAX_BYTES } from './logfile'

let dir = ''
const p = (name = 'x.log'): string => join(dir, name)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'selena-logfile-'))
  resetFolds()
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('appendBounded — 轮转', () => {
  it('未超限就一直追加,不滚代', () => {
    for (let i = 0; i < 50; i++) appendBounded(p(), `line ${i}\n`, { maxBytes: 10_000 })
    expect(readFileSync(p(), 'utf8').split('\n').filter(Boolean)).toHaveLength(50)
    expect(existsSync(`${p()}.1`)).toBe(false)
  })

  it('超限时滚成 .1,新文件从头开始', () => {
    appendBounded(p(), 'a'.repeat(200) + '\n', { maxBytes: 100 }) // 写完就超了
    expect(existsSync(`${p()}.1`)).toBe(false) // 第一次写时文件还不存在,不该滚
    appendBounded(p(), 'NEW\n', { maxBytes: 100 })
    expect(existsSync(`${p()}.1`)).toBe(true)
    expect(readFileSync(p(), 'utf8')).toBe('NEW\n')
    expect(readFileSync(`${p()}.1`, 'utf8')).toContain('aaa')
  })

  it('只留一代:第二次滚会覆盖旧的 .1,不会长出 .2', () => {
    appendBounded(p(), 'FIRST'.padEnd(200, '.') + '\n', { maxBytes: 100 })
    appendBounded(p(), 'SECOND'.padEnd(200, '.') + '\n', { maxBytes: 100 }) // 滚 #1
    appendBounded(p(), 'THIRD\n', { maxBytes: 100 }) // 滚 #2
    expect(existsSync(`${p()}.2`)).toBe(false)
    expect(readFileSync(`${p()}.1`, 'utf8')).toContain('SECOND') // 旧的 FIRST 已被覆盖
  })

  it('**核心不变式**:总写入量远超上限时,磁盘占用仍不超过 maxBytes×2', () => {
    // 判据是**倍数**而不是条数:写进去的总字节要远大于上限,才算真的验到了"轮转在兜住它"。
    // 这里 3000×~20B ≈ 60 KB vs 4 KB 上限 = 超出 15 倍,滚了十几代。
    //
    // ⚠️ 刻意用小数字:第一版灌 10 万条(6s)、第二版 2 万条(单独跑 1.3s)—— 后者在**全量
    // 套件并行**跑时会和别的 worker 抢磁盘 IO,撞 vitest 默认 5s 超时变成 flaky。
    // appendFileSync 实测约 60µs/次(瓶颈是它,不是 stat/mkdir,两者加起来在噪声内),
    // 所以"条数"这个维度买不到额外的信心,只买到 flaky。
    const MAX = 4 * 1024
    const N = 3000
    let written = 0
    for (let i = 0; i < N; i++) {
      const line = `[fatal] boom ${i}\n`
      written += line.length
      appendBounded(p(), line, { maxBytes: MAX })
    }
    const total = statSync(p()).size + (existsSync(`${p()}.1`) ? statSync(`${p()}.1`).size : 0)
    expect(written).toBeGreaterThan(MAX * 10) // 前提:确实往里灌了远超上限的量
    expect(total).toBeLessThanOrEqual(MAX * 2) // 结论:盘上仍然有界
  })

  it('轮转判在写之前:一条超大正文也不会把上限撑破一整代以上', () => {
    appendBounded(p(), 'x\n', { maxBytes: 100 })
    appendBounded(p(), 'y'.repeat(5000) + '\n', { maxBytes: 100 })
    // 大正文自己那一条允许超(不能截断日志内容),但下一条会立刻把它滚走
    appendBounded(p(), 'z\n', { maxBytes: 100 })
    expect(readFileSync(p(), 'utf8')).toBe('z\n')
  })

  it('默认上限是 8 MB', () => {
    expect(DEFAULT_MAX_BYTES).toBe(8 * 1024 * 1024)
  })
})

describe('appendBounded — 重复折叠', () => {
  it('窗口内同一份内容只落一条,后续返回 false', () => {
    expect(appendBounded(p(), 'same\n', { dedupeMs: 10_000 })).toBe(true)
    expect(appendBounded(p(), 'same\n', { dedupeMs: 10_000 })).toBe(false)
    expect(appendBounded(p(), 'same\n', { dedupeMs: 10_000 })).toBe(false)
    expect(readFileSync(p(), 'utf8')).toBe('same\n')
  })

  it('内容变了就补一行「上一条重复了 N 次」,计数不丢', () => {
    appendBounded(p(), 'A\n', { dedupeMs: 10_000 })
    appendBounded(p(), 'A\n', { dedupeMs: 10_000 })
    appendBounded(p(), 'A\n', { dedupeMs: 10_000 })
    appendBounded(p(), 'B\n', { dedupeMs: 10_000 })
    expect(readFileSync(p(), 'utf8')).toBe('A\n[上一条重复了 3 次]\nB\n')
  })

  it('dedupeKey 与正文分离 —— 带时间戳的正文也能按栈折叠', () => {
    // 真实用法:crash.log 的正文含 ISO 时间戳(每条都不同),判据只取 kind+stack。
    appendBounded(p(), '[10:00:00] boom\n', { dedupeMs: 10_000, dedupeKey: 'boom' })
    appendBounded(p(), '[10:00:01] boom\n', { dedupeMs: 10_000, dedupeKey: 'boom' })
    expect(readFileSync(p(), 'utf8')).toBe('[10:00:00] boom\n')
  })

  it('dedupeMs=0 = 不折叠(审计日志要的就是这个:批准两次就是两个事实)', () => {
    appendBounded(p(), 'same\n', {})
    appendBounded(p(), 'same\n', {})
    expect(readFileSync(p(), 'utf8')).toBe('same\nsame\n')
  })

  it('折叠状态按文件分开 —— 一个文件的洪水不压掉另一个的记录', () => {
    appendBounded(p('a.log'), 'X\n', { dedupeMs: 10_000 })
    appendBounded(p('b.log'), 'X\n', { dedupeMs: 10_000 })
    expect(readFileSync(p('a.log'), 'utf8')).toBe('X\n')
    expect(readFileSync(p('b.log'), 'utf8')).toBe('X\n')
  })
})

describe('appendBounded — 永不抛', () => {
  it('目标是个目录(写必失败)也只返回 false,不抛', () => {
    expect(() => appendBounded(dir, 'x\n')).not.toThrow()
    expect(appendBounded(dir, 'x\n')).toBe(false)
  })

  it('父目录不存在会自己建出来', () => {
    const deep = join(dir, 'a', 'b', 'c.log')
    expect(appendBounded(deep, 'hi\n')).toBe(true)
    expect(readFileSync(deep, 'utf8')).toBe('hi\n')
  })
})

describe('tailLines', () => {
  it('返回最后 N 行,顺序与文件一致(旧→新)', () => {
    writeFileSync(p(), Array.from({ length: 100 }, (_, i) => `l${i}`).join('\n') + '\n')
    expect(tailLines(p(), 3)) .toEqual(['l97', 'l98', 'l99'])
  })

  it('行数不足时全给,不报错', () => {
    writeFileSync(p(), 'a\nb\n')
    expect(tailLines(p(), 10)).toEqual(['a', 'b'])
  })

  it('跨块读:文件远大于 64KB 读块时,首行不会被切半', () => {
    // 每行 1KB × 500 = 500KB,远超单块 64KB,强制走多轮回读。
    const lines = Array.from({ length: 500 }, (_, i) => `${i}`.padStart(6, '0') + 'x'.repeat(1018))
    writeFileSync(p(), lines.join('\n') + '\n')
    const got = tailLines(p(), 5)
    expect(got).toHaveLength(5)
    expect(got[0]).toBe(lines[495])
    expect(got[4]).toBe(lines[499])
    expect(got.every((l) => l.length === 1024)).toBe(true) // 一行都没被切半
  })

  it('恰好读到文件开头时不丢第一行', () => {
    writeFileSync(p(), 'first\nsecond\n')
    expect(tailLines(p(), 5)).toEqual(['first', 'second'])
    expect(tailLines(p(), 2)).toEqual(['first', 'second'])
  })

  it('文件不存在 / limit<=0 → 空数组,不抛', () => {
    expect(tailLines(join(dir, 'nope.log'), 10)).toEqual([])
    writeFileSync(p(), 'a\n')
    expect(tailLines(p(), 0)).toEqual([])
    expect(tailLines(p(), -1)).toEqual([])
  })

  it('末尾没有换行符也读得对', () => {
    writeFileSync(p(), 'a\nb\nc')
    expect(tailLines(p(), 2)).toEqual(['b', 'c'])
  })
})
