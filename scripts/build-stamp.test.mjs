// build-stamp 的判据。★ 的几条是**变异测试逼出来的** —— 去掉对应那行实现,只有它们会红。

import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectSources, fingerprint, formatBuildStamp, gitInfo, writeBuildStamp } from './build-stamp.mjs'

const b = (s) => Buffer.from(s)

describe('fingerprint —— 一组文件 → 一个短指纹', () => {
  it('同样的输入给同样的指纹,长度 12', () => {
    const e = [{ path: 'a.ts', bytes: b('x') }]
    expect(fingerprint(e)).toBe(fingerprint(e))
    expect(fingerprint(e)).toHaveLength(12)
  })

  it('内容变了,指纹就变', () => {
    expect(fingerprint([{ path: 'a.ts', bytes: b('x') }])).not.toBe(fingerprint([{ path: 'a.ts', bytes: b('y') }]))
  })

  // ★ 少了「路径进哈希」这一行就会红。把两个文件的内容对调是个**完全不同的程序**,
  //   而只哈希内容的话指纹纹丝不动。
  it('★ 内容对调(路径没动)也要换指纹', () => {
    const before = fingerprint([
      { path: 'a.ts', bytes: b('AAA') },
      { path: 'b.ts', bytes: b('BBB') }
    ])
    const after = fingerprint([
      { path: 'a.ts', bytes: b('BBB') },
      { path: 'b.ts', bytes: b('AAA') }
    ])
    expect(after).not.toBe(before)
  })

  // ★ 少了 `\0` 分隔符就会红:拼起来都是 "abc",于是两份不同的源码树撞成同一个指纹 ——
  //   而指纹相同正是这个戳用来宣布"就是同一份代码"的唯一依据。
  it('★ 路径与内容的边界不能糊:{ab|c} 和 {a|bc} 不是同一份', () => {
    expect(fingerprint([{ path: 'ab', bytes: b('c') }])).not.toBe(fingerprint([{ path: 'a', bytes: b('bc') }]))
  })

  // ★ 少了排序就会红(或者更糟:时红时绿)。readdir 的顺序不保证跨平台一致,
  //   不排序的话同一份代码在 linux 和 mac 上会算出两个指纹 —— 而这个戳存在的全部意义
  //   就是拿来跨机器比对。
  it('★ 顺序不影响结果', () => {
    const x = { path: 'a.ts', bytes: b('1') }
    const y = { path: 'b.ts', bytes: b('2') }
    expect(fingerprint([x, y])).toBe(fingerprint([y, x]))
  })

  it('空输入也给得出一个指纹(不抛)', () => {
    expect(fingerprint([])).toHaveLength(12)
  })
})

describe('collectSources —— 收哪些文件', () => {
  let tmp = ''
  const setup = (files) => {
    tmp = mkdtempSync(join(tmpdir(), 'selena-bs-'))
    for (const [p, text] of Object.entries(files)) {
      const full = join(tmp, p)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, text)
    }
    return tmp
  }
  const paths = (root) => collectSources(root).map((e) => e.path)

  afterEach(() => tmp && rmSync(tmp, { recursive: true, force: true }))

  // ★ 这条钉的是和 build-targets 的 `sourcesIn` **刻意不同**的那一点:那份只收 ts/tsx
  //   (它判的是要不要重打),这份要收全 —— 少收一类,那类文件的改动就永远显示成"没变"。
  it('★ 不只是 ts:css / html / sw.js / webmanifest 都要进', () => {
    const root = setup({
      'a.ts': '1',
      'style.css': '2',
      'index.html': '3',
      'sw.js': '4',
      'manifest.webmanifest': '5'
    })
    expect(paths(root).sort()).toEqual(['a.ts', 'index.html', 'manifest.webmanifest', 'style.css', 'sw.js'])
  })

  it('测试文件不进(它不进产物,改它不该换版本号)', () => {
    const root = setup({ 'a.ts': '1', 'a.test.ts': '2', 'b.test.mjs': '3' })
    expect(paths(root)).toEqual(['a.ts'])
  })

  it('点开头的和 node_modules 跳过', () => {
    const root = setup({ 'a.ts': '1', '.hidden/x.ts': '2', 'node_modules/p/i.ts': '3' })
    expect(paths(root)).toEqual(['a.ts'])
  })

  it('子目录用 / 拼,而且是相对路径(跨平台比对的前提)', () => {
    const root = setup({ 'main/deep/x.ts': '1' })
    expect(paths(root)).toEqual(['main/deep/x.ts'])
  })
})

describe('gitInfo', () => {
  // ★ 镜像里没有 .git(rsync 排除项),这是**正常状态不是故障**。返回 null 让调用方
  //   显示「无 git」,而不是画一个空的 commit 号。
  it('★ 不是 git 仓库 → null,不抛', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'selena-bs-nogit-'))
    try {
      expect(gitInfo(tmp)).toBeNull()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('writeBuildStamp', () => {
  it('没有 src/ 时也落得下来(srcHash = no-src),不抛', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'selena-bs-w-'))
    try {
      const s = writeBuildStamp(tmp)
      expect(s.srcHash).toBe('no-src')
      expect(s.builtAt).toMatch(/^\d{4}-/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('有 src/ 时 srcHash 是真指纹,且改一个字就变', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'selena-bs-w2-'))
    try {
      mkdirSync(join(tmp, 'src'), { recursive: true })
      writeFileSync(join(tmp, 'src/a.ts'), 'export const x = 1')
      const first = writeBuildStamp(tmp).srcHash
      writeFileSync(join(tmp, 'src/a.ts'), 'export const x = 2')
      expect(writeBuildStamp(tmp).srcHash).not.toBe(first)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('formatBuildStamp', () => {
  // ★ 「没有戳」和「有戳但没 git」是**两件完全不同的事**,写成同一句的话,
  //   一个根本没经过 build 的产物会被读成"正常的、只是没 git 信息"。
  it('★ 没有戳 → 说清楚这个产物不是 build 出来的', () => {
    expect(formatBuildStamp(null)).toContain('不是 npm run build 打的')
  })

  it('有戳没 git → 「无 git」,不是空 sha', () => {
    const s = formatBuildStamp({ srcHash: 'abc123', builtAt: '2026-10-09T00:00:00.000Z', git: null })
    expect(s).toContain('abc123')
    expect(s).toContain('无 git')
  })

  it('脏工作区要标出来 —— 否则 sha 会被当成"就是这个 commit"', () => {
    const s = formatBuildStamp({
      srcHash: 'abc123',
      builtAt: '2026-10-09T00:00:00.000Z',
      git: { sha: 'deadbee', branch: 'main', dirty: true }
    })
    expect(s).toContain('deadbee+脏@main')
  })
})
