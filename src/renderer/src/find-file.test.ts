// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { FindEntry, NewEntry } from './find-file'
import type { FsEntry } from '../../shared/fs'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const { dirQuery, findFile, parseFindQuery, rankNames } = await import('./find-file')

// 期望值来自真 helm(scripts/helm-oracle),见 设计文档 §2。

const f = (name: string): FsEntry => ({ name, type: 'file', size: 0 })
const d = (name: string): FsEntry => ({ name, type: 'dir', size: 0 })
const TREE: Record<string, FsEntry[]> = {
  // fs.list 给的是目录在前;面板要混排按字母
  '': [d('docs'), d('src'), d('void'), f('README.md'), f('package.json')],
  src: [d('main'), f('app.ts'), f('main.ts')],
  'src/main': [f('index.ts')],
  docs: [f('a.md')],
  void: []
}
function make(): ReturnType<typeof findFile> & { list: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> } {
  const list = vi.fn(async (dir: string) => TREE[dir] ?? [])
  const create = vi.fn()
  return {
    ...findFile({ list, create, open: vi.fn(), openDir: vi.fn(), attach: vi.fn(), root: 'proj' }),
    list,
    create
  }
}
const names = (ff: ReturnType<typeof make>, es: readonly FindEntry[]): string[] => es.map((e) => ff.sources[0].keyOf(e))

describe('parseFindQuery', () => {
  it.each([
    ['', '', ''],
    ['src/', 'src', ''],
    ['src/ap', 'src', 'ap'],
    ['/src/ap', 'src', 'ap'],
    ['src/main//docs/a', 'docs', 'a'],
    ['src/main/../ap', 'src', 'ap'],
    ['../../x', '', 'x'],
    ['./src/./', 'src', ''],
    // 还没打斜杠的 `..` 是正在打的名字,不是走路
    ['src/..', 'src', '..']
  ])('%j → 目录 %j、名字 %j', (q, dir, base) => {
    expect(parseFindQuery(q)).toEqual({ dir, base })
  })
})

describe('rankNames', () => {
  it('一个字只认字面子串', () => {
    expect(rankNames('m', ['app.ts', 'main.ts', 'README.md'])).toEqual(['main.ts', 'README.md'])
  })
  it('以它开头的恒排最前', () => {
    expect(rankNames('ma', ['format.ts', 'main.ts'])[0]).toBe('main.ts')
  })
})

describe('列一级目录', () => {
  it('根下只有 `.`,没有 `..`;文件和目录混排按字母', async () => {
    const ff = make()
    expect(names(ff, await ff.sources[0].candidates(''))).toEqual(['.', 'README.md', 'docs', 'package.json', 'src', 'void'])
  })
  it('子目录里两个都有,抬头写着现在在哪', async () => {
    const ff = make()
    expect(names(ff, await ff.sources[0].candidates('src/'))).toEqual(['src/.', '/..', 'src/app.ts', 'src/main', 'src/main.ts'])
    expect(ff.sources[0].title).toBe('proj/src/')
  })
  it('打了名字就不列那两个点', async () => {
    const ff = make()
    expect(names(ff, await ff.sources[0].candidates('src/main'))).toEqual(['src/main', 'src/main.ts'])
  })
  it('同一级只问一趟;reset 之后重问', async () => {
    const ff = make()
    await ff.sources[0].candidates('src/')
    await ff.sources[0].candidates('src/a')
    expect(ff.list).toHaveBeenCalledTimes(1)
    ff.reset()
    await ff.sources[0].candidates('src/')
    expect(ff.list).toHaveBeenCalledTimes(2)
  })
})

describe('走路', () => {
  const dir: FindEntry = { path: 'src/main', kind: 'dir' }
  const file: FindEntry = { path: 'src/app.ts', kind: 'file' }
  const up: FindEntry = { path: '', kind: 'dotdot' }
  const dot: FindEntry = { path: 'src', kind: 'dot' }
  it('回车:目录进去、`..` 上去并停在刚离开的那个上、文件和 `.` 照常执行', () => {
    const [s] = make().sources
    expect(s.enter?.(dir, 'src/')).toEqual({ q: 'src/main/' })
    expect(s.enter?.(up, 'src/')).toEqual({ q: '', at: 'src' })
    expect(s.enter?.(file, 'src/')).toBeNull()
    expect(s.enter?.(dot, 'src/')).toBeNull()
  })
  it('⇥:文件第一次补全、第二次才轮到打开', () => {
    const [s] = make().sources
    expect(s.persist?.(file, 'src/a')).toEqual({ q: 'src/app.ts', at: 'src/app.ts' })
    expect(s.persist?.(file, 'src/app.ts')).toBeNull()
    expect(s.persist?.(dir, 'src/')).toEqual({ q: 'src/main/' })
  })
  it('上一级:打着字先退回这一级,再按才上去,到根说一句', () => {
    const ff = make()
    expect(ff.up('src/ma', dir)).toEqual({ q: 'src/', at: 'src/main' })
    expect(ff.up('src/main/', undefined)).toEqual({ q: dirQuery('src'), at: 'src/main' })
    expect(ff.up('', undefined)).toHaveProperty('say')
  })
  it('高亮停在「新建」那条上时退回这一级,不带位置', () => {
    const n: NewEntry = { path: 'src/zz', dir: false }
    expect(make().up('src/zz', n)).toEqual({ q: 'src/', at: undefined })
  })
})

describe('新建', () => {
  it('没有同名的才给;有就不给', async () => {
    const [, n] = make().sources
    expect(await n.candidates('src/new.ts')).toEqual([{ path: 'src/new.ts', dir: false }])
    expect(await n.candidates('src/app.ts')).toEqual([])
    expect(await n.candidates('src/')).toEqual([])
  })
  it('结尾是斜杠:目录不在才给;**空目录不算不在**', async () => {
    const [, n] = make().sources
    expect(await n.candidates('nope/')).toEqual([{ path: 'nope', dir: true }])
    expect(await n.candidates('void/')).toEqual([])
  })
  it('`.` 和 `..` 不是能新建的名字', async () => {
    const [, n] = make().sources
    expect(await n.candidates('src/..')).toEqual([])
    expect(await n.candidates('.')).toEqual([])
  })
})
