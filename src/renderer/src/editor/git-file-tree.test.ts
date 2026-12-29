import { describe, it, expect } from 'vitest'
import {
  ancestorDirs,
  buildFileTree,
  flattenVisible,
  parentOf,
  treeFileName,
  type GitTreeDir,
  type GitTreeNode
} from './git-file-tree'
import type { GitStatusFile } from '../../../shared/git'

/** 一条改动 —— 只有 path 是这几个用例关心的,其余给默认值。 */
const f = (path: string, extra: Partial<GitStatusFile> = {}): GitStatusFile => ({
  path,
  status: 'M',
  staged: false,
  ...extra
})

/** 摊平成 "depth:label" 一行一条,便于整棵树一眼比对。 */
const shape = (nodes: GitTreeNode[], collapsed: string[] = []): string[] =>
  flattenVisible(nodes, new Set(collapsed)).map(
    (r) => `${r.depth}:${r.node.kind === 'dir' ? r.node.label + '/' : treeFileName(r.node.file)}`
  )

/** 截图里那份数据的缩样:两条在 online、一条在 pre,外加一个根下的文件。 */
const SAMPLE = [
  f('applications/monitoring/blackbox-exporter/online/blackbox.yml'),
  f('applications/monitoring/blackbox-exporter/online/deploy.yaml'),
  f('applications/monitoring/skydns/pre/deploy.yaml'),
  f('README.md')
]

describe('buildFileTree', () => {
  it('按路径段建树,目录在前、文件在后,各自按名字排', () => {
    expect(shape(buildFileTree(SAMPLE))).toEqual([
      '0:applications/monitoring/',
      '1:blackbox-exporter/online/',
      '2:blackbox.yml',
      '2:deploy.yaml',
      '1:skydns/pre/',
      '2:deploy.yaml',
      '0:README.md'
    ])
  })

  it('compact: false 时每一段目录各占一行', () => {
    expect(shape(buildFileTree(SAMPLE, { compact: false }))).toEqual([
      '0:applications/',
      '1:monitoring/',
      '2:blackbox-exporter/',
      '3:online/',
      '4:blackbox.yml',
      '4:deploy.yaml',
      '2:skydns/',
      '3:pre/',
      '4:deploy.yaml',
      '0:README.md'
    ])
  })

  it('压缩只吃"自己没有文件、且只有一个子目录"的那几层', () => {
    // a 下面既有文件又有一个子目录 —— 不能和 a/b 合成一行,否则 x.ts 会挂到一个不存在的层上。
    const nodes = buildFileTree([f('a/x.ts'), f('a/b/c/y.ts')])
    expect(shape(nodes)).toEqual(['0:a/', '1:b/c/', '2:y.ts', '1:x.ts'])
  })

  it('目录行的 path 是压缩链的**末段**(pathspec 用它)、count 含全部子孙', () => {
    const [top] = buildFileTree(SAMPLE) as [GitTreeDir]
    expect(top.label).toBe('applications/monitoring')
    expect(top.path).toBe('applications/monitoring')
    expect(top.count).toBe(3)
    expect(top.files.map((x) => x.path)).toEqual([
      'applications/monitoring/blackbox-exporter/online/blackbox.yml',
      'applications/monitoring/blackbox-exporter/online/deploy.yaml',
      'applications/monitoring/skydns/pre/deploy.yaml'
    ])
  })

  it('未跟踪的整个目录(isDir,带尾斜杠)是**叶子**,不是一个空目录行', () => {
    const nodes = buildFileTree([f('src/junk/', { status: 'U', isDir: true })])
    expect(shape(nodes)).toEqual(['0:src/', '1:junk/'])
    // 那一行是文件行 —— 点它走的是"这条改动"那条路,而不是折叠。
    const rows = flattenVisible(nodes, new Set())
    expect(rows[1].node.kind).toBe('file')
    expect(treeFileName(f('src/junk/', { isDir: true }))).toBe('junk/')
  })

  it('仓库根下没有斜杠的文件直接是顶层一行', () => {
    expect(shape(buildFileTree([f('README.md')]))).toEqual(['0:README.md'])
  })

  it('改名以**新路径**入树(renamedFrom 只是显示用)', () => {
    const nodes = buildFileTree([f('b/new.ts', { status: 'R', staged: true, renamedFrom: 'a/old.ts' })])
    expect(shape(nodes)).toEqual(['0:b/', '1:new.ts'])
  })
})

describe('flattenVisible', () => {
  it('折起来的目录:子孙一行都不出', () => {
    const nodes = buildFileTree(SAMPLE)
    expect(shape(nodes, ['applications/monitoring'])).toEqual(['0:applications/monitoring/', '0:README.md'])
  })

  it('折叠是逐层的 —— 折了里层,外层照旧展开', () => {
    const nodes = buildFileTree(SAMPLE)
    expect(shape(nodes, ['applications/monitoring/blackbox-exporter/online'])).toEqual([
      '0:applications/monitoring/',
      '1:blackbox-exporter/online/',
      '1:skydns/pre/',
      '2:deploy.yaml',
      '0:README.md'
    ])
  })

  it('collapsed 里有不存在的 path 时不影响任何一行(旧的折叠记录不该弄坏列表)', () => {
    const nodes = buildFileTree(SAMPLE)
    expect(shape(nodes, ['applications', 'nope/gone'])).toEqual(shape(nodes))
  })
})

describe('ancestorDirs', () => {
  it('给的是树里**真实存在**的那几个目录行(压缩之后 applications 不是一行)', () => {
    const nodes = buildFileTree(SAMPLE)
    expect(ancestorDirs(nodes, 'applications/monitoring/skydns/pre/deploy.yaml')).toEqual([
      'applications/monitoring',
      'applications/monitoring/skydns/pre'
    ])
  })

  it('顶层文件没有祖先;找不到的路径给空', () => {
    const nodes = buildFileTree(SAMPLE)
    expect(ancestorDirs(nodes, 'README.md')).toEqual([])
    expect(ancestorDirs(nodes, 'nope.md')).toEqual([])
  })
})

describe('parentOf', () => {
  const rows = flattenVisible(buildFileTree(SAMPLE), new Set())
  it('顶层给 null,里层给上一层那个目录行', () => {
    expect(parentOf(rows, 0)).toBeNull()
    expect(parentOf(rows, 1)).toBe('applications/monitoring')
    expect(parentOf(rows, 2)).toBe('applications/monitoring/blackbox-exporter/online')
    // skydns/pre 那一行的父是压缩过的顶层那一行 —— 它在数组里隔了两行,靠 depth 找而不是靠相邻。
    expect(parentOf(rows, 4)).toBe('applications/monitoring')
  })
})
