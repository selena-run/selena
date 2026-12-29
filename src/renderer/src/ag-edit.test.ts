import { describe, expect, it } from 'vitest'
import type { FsReadResult } from '../../shared/fs'
import { describeSkips, describeWrite, lineBreach, loadAgRows, touchedRows, writeAgEdits, type AgEditFs, type AgRow } from './ag-edit'

/** 一块内存盘。`readonly` 里的写不进去;每写一次 mtime +1。 */
function disk(init: Record<string, string>, opts: { readonly?: string[]; binary?: string[] } = {}) {
  const files = new Map(Object.entries(init).map(([p, content]) => [p, { content, mtime: 1 }]))
  const writes: string[] = []
  const fs: AgEditFs = {
    read: async (p) => {
      const f = files.get(p)
      if (!f) return null
      const binary = !!opts.binary?.includes(p)
      return { content: binary ? '' : f.content, truncated: binary, binary, bytes: 1, mtime: f.mtime } as FsReadResult
    },
    write: async (p, content, expect) => {
      const f = files.get(p)!
      if (opts.readonly?.includes(p)) return { ok: false, conflict: false, mtime: 0 }
      if (f.mtime > expect) return { ok: false, conflict: true, mtime: f.mtime }
      writes.push(p)
      files.set(p, { content, mtime: f.mtime + 1 })
      return { ok: true, conflict: false, mtime: f.mtime + 1 }
    }
  }
  return {
    fs,
    writes,
    text: (p: string) => files.get(p)!.content,
    set: (p: string, content: string) => files.set(p, { content, mtime: files.get(p)!.mtime + 1 })
  }
}

const hit = (path: string, line: number, raw: string) => ({ path, line, preview: raw.trim().slice(0, 200) })
const none = new Set<number>()

async function rowsOf(d: ReturnType<typeof disk>, at: [string, number][]): Promise<AgRow[]> {
  const { rows, skipped } = await loadAgRows(
    at.map(([p, n]) => hit(p, n, d.text(p).split('\n')[n - 1])),
    d.fs
  )
  expect(skipped).toEqual([])
  return rows
}

describe('loadAgRows', () => {
  it('★★ 取的是整行:缩进和 200 字之后的都在(preview 两样都没有)', async () => {
    const long = `    ${'x'.repeat(300)} end`
    const d = disk({ a: `one\n${long}\n` })
    expect((await rowsOf(d, [['a', 2]]))[0].text).toBe(long)
  })

  it('CRLF 的 \\r 和首行的 BOM 不进编辑器,但原文里留着', async () => {
    const d = disk({ a: '\ufefffoo\r\nbar\r\n' })
    const rows = await rowsOf(d, [['a', 1], ['a', 2]])
    expect(rows.map((r) => r.text)).toEqual(['foo', 'bar'])
    expect(rows.map((r) => r.raw)).toEqual(['\ufefffoo\r', 'bar\r'])
  })

  it('★ 改不得的各有各的理由,别的照进', async () => {
    const d = disk({ ok: 'foo', bin: 'foo', enc: 'foo\n\ufffd', cr: 'foo\rbar', moved: 'new\nfoo' }, { binary: ['bin'] })
    const { rows, skipped } = await loadAgRows(
      [hit('ok', 1, 'foo'), hit('bin', 1, 'foo'), hit('enc', 1, 'foo'), hit('cr', 1, 'foo\rbar'), hit('moved', 1, 'foo'), hit('gone', 1, 'foo')],
      d.fs
    )
    expect(rows.map((r) => r.path)).toEqual(['ok'])
    expect(skipped.map((s) => s.path)).toEqual(['bin', 'enc', 'cr', 'moved', 'gone'])
    expect(new Set(skipped.map((s) => s.why)).size).toBe(5)
  })
})

describe('writeAgEdits', () => {
  it('★★ 只动改过的行;没改的文件一次都不写', async () => {
    const d = disk({ a: 'foo 1\nkeep\nfoo 2\n', b: 'foo 3\n' })
    const rows = await rowsOf(d, [['a', 1], ['a', 3], ['b', 1]])
    const r = await writeAgEdits(rows, ['foo 1', 'BAR 2', 'foo 3'], none, d.fs)
    expect(d.text('a')).toBe('foo 1\nkeep\nBAR 2\n')
    expect(d.writes).toEqual(['a'])
    expect(r).toEqual({ changed: 1, removed: 0, files: 1, failed: [] })
  })

  it('★★ CRLF、BOM、末尾没有换行 —— 三样都原样留着', async () => {
    const d = disk({ a: '\ufefffoo\r\nmid\r\nfoo' })
    const rows = await rowsOf(d, [['a', 1], ['a', 3]])
    await writeAgEdits(rows, ['bar', 'bar'], none, d.fs)
    expect(d.text('a')).toBe('\ufeffbar\r\nmid\r\nbar')
  })

  it('★★ 同一个文件里又删又改:删的不会把后面几行的行号带歪', async () => {
    const d = disk({ a: 'k0\nfoo 1\nk1\nfoo 2\nfoo 3\nk2\n' })
    const rows = await rowsOf(d, [['a', 2], ['a', 4], ['a', 5]])
    const r = await writeAgEdits(rows, ['foo 1', 'BAR 2', 'BAR 3'], new Set([0]), d.fs)
    expect(d.text('a')).toBe('k0\nk1\nBAR 2\nBAR 3\nk2\n')
    expect(r).toMatchObject({ changed: 2, removed: 1, files: 1 })
  })

  it('★★ 期间文件上面多了一行 → 一个字都不写,点名', async () => {
    const d = disk({ a: 'foo\nx\n' })
    const rows = await rowsOf(d, [['a', 1]])
    d.set('a', 'inserted\nfoo\nx\n')
    const r = await writeAgEdits(rows, ['bar'], none, d.fs)
    expect(d.text('a')).toBe('inserted\nfoo\nx\n')
    expect(r.files).toBe(0)
    expect(r.failed).toMatchObject([{ index: 0, line: 1 }])
  })

  it('★ 同一个文件里只有一行对不上:对得上的照写,剩下那条的行号跟着删掉的行挪', async () => {
    const d = disk({ a: 'foo 1\nfoo 2\nfoo 3\n' })
    const rows = await rowsOf(d, [['a', 1], ['a', 3]])
    d.set('a', 'foo 1\nfoo 2\nchanged\n')
    const r = await writeAgEdits(rows, ['foo 1', 'BAR'], new Set([0]), d.fs)
    expect(d.text('a')).toBe('foo 2\nchanged\n')
    expect(r.failed).toMatchObject([{ index: 1, line: 2 }])
  })

  it('★ 只读的写不进去:点名,别的文件不受影响', async () => {
    const d = disk({ a: 'foo\n', b: 'foo\n' }, { readonly: ['a'] })
    const rows = await rowsOf(d, [['a', 1], ['b', 1]])
    const r = await writeAgEdits(rows, ['bar', 'bar'], none, d.fs)
    expect([d.text('a'), d.text('b')]).toEqual(['foo\n', 'bar\n'])
    expect(r.failed.map((f) => f.index)).toEqual([0])
    expect(r.files).toBe(1)
  })

  it('★ 读完到写之间被人插了一脚:mtime 那道闸拦下来', async () => {
    const d = disk({ a: 'foo\n' })
    const rows = await rowsOf(d, [['a', 1]])
    const racing: AgEditFs = {
      ...d.fs,
      read: async (p) => {
        const r = await d.fs.read(p)
        d.set('a', 'hers\n')
        return r
      }
    }
    const r = await writeAgEdits(rows, ['bar'], none, racing)
    expect(d.text('a')).toBe('hers\n')
    expect(r.failed).toHaveLength(1)
  })
})

describe('lineBreach —— 第 N 行就是第 N 条命中', () => {
  it('多一行 / 少一行', () => {
    expect(lineBreach(['a', 'b'], ['a', '', 'b'])).toBe('count')
    expect(lineBreach(['a', 'b'], ['ab'])).toBe('count')
  })
  it('★ 行数没变但换了位置(⌥↓ 搬行、排序)', () => {
    expect(lineBreach(['a', 'b', 'c'], ['b', 'a', 'c'])).toBe('reorder')
    expect(lineBreach(['c', 'b', 'a'], ['a', 'b', 'c'])).toBe('reorder')
  })
  it('★ 正常的改不误伤:一行、几行一起替换、全部改成同一句', () => {
    expect(lineBreach(['a', 'b'], ['a', 'x'])).toBeNull()
    expect(lineBreach(['foo 1', 'foo 2'], ['bar 1', 'bar 2'])).toBeNull()
    expect(lineBreach(['a', 'b'], ['x', 'x'])).toBeNull()
    expect(lineBreach(['a', 'b'], ['a', 'b'])).toBeNull()
  })
})

describe('那几句话', () => {
  it('改过的和标了删的都算', () => {
    const rows = ['a', 'b', 'c'].map((t, i) => ({ path: 'p', line: i + 1, raw: t, text: t }))
    expect(touchedRows(rows, ['a', 'B', 'c'], new Set([2]))).toEqual([1, 2])
  })
  it('只说有的那一半;列不下的说还有几条', () => {
    expect(describeWrite({ changed: 2, removed: 0, files: 1 })).toBe('改了 2 行 · 1 个文件')
    expect(describeWrite({ changed: 2, removed: 1, files: 2 })).toBe('改了 2 行、删了 1 行 · 2 个文件')
    const s = Array.from({ length: 5 }, (_, i) => ({ path: 'a', line: i + 1, why: '太大了' }))
    expect(describeSkips(s, 2)).toBe('a:1 太大了;a:2 太大了;还有 3 条')
  })
})
