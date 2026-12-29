// findLatestHtml —— 「载入最新产物」翻整棵树的那一步。
//
// 真建目录、真写文件、真改 mtime(utimesSync):这个函数除了 fs 什么都没有,桩掉 fs 就是
// 在测桩。mtime 一律显式设定 —— 连着写两个文件常常落在同一毫秒,靠写入顺序断"谁更新"
// 会随机失败。

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { findLatestHtml, listRecentHtml } from './latest-html'

let root = ''

beforeEach(() => {
  // macOS 上 /var 是 /private/var 的软链 —— 不解开的话 rel 的比对会莫名其妙。
  root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-latest-html-')))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** 写一个文件并把 mtime 钉在 `epochSec`(越大越新)。 */
function write(rel: string, epochSec: number, body = '<h1>x</h1>'): string {
  const p = join(root, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
  utimesSync(p, epochSec, epochSec)
  return p
}

describe('扫描范围', () => {
  it('★ 子目录里的 html 能找到 —— 这正是从"只扫顶层"改过来的理由', () => {
    write('design-mockups/2026-07/hanger.html', 1000)
    const got = findLatestHtml(root)
    expect(got?.rel).toBe('design-mockups/2026-07/hanger.html')
  })

  it('跨目录比 mtime,深的那个更新就选深的', () => {
    write('index.html', 1000)
    write('report/out/latest.html', 2000)
    expect(findLatestHtml(root)?.rel).toBe('report/out/latest.html')
  })

  it('顶层更新时仍然选顶层(没把顺序搞反)', () => {
    write('index.html', 3000)
    write('report/out/latest.html', 2000)
    expect(findLatestHtml(root)?.rel).toBe('index.html')
  })

  it('.htm / .xhtml 也算', () => {
    write('a/page.htm', 1000)
    expect(findLatestHtml(root)?.rel).toBe('a/page.htm')
    write('b/page.xhtml', 2000)
    expect(findLatestHtml(root)?.rel).toBe('b/page.xhtml')
  })

  it('大小写不敏感(.HTML)', () => {
    write('A/PAGE.HTML', 1000)
    expect(findLatestHtml(root)?.rel).toBe('A/PAGE.HTML')
  })

  it('一个 html 都没有 → null,不抛', () => {
    write('readme.md', 1000)
    expect(findLatestHtml(root)).toBeNull()
  })

  it('目录根本不存在 → null,不抛', () => {
    expect(findLatestHtml(join(root, 'nope'))).toBeNull()
  })
})

describe('忽略哪些目录', () => {
  it('★ coverage 里的 html 不算 —— 跑完测试它永远是最新的,不跳就永久顶掉真产物', () => {
    write('demo.html', 1000)
    write('coverage/lcov-report/index.html', 9999)
    expect(findLatestHtml(root)?.rel).toBe('demo.html')
  })

  it('node_modules 里的 html 不算', () => {
    write('demo.html', 1000)
    write('node_modules/some-pkg/docs/index.html', 9999)
    expect(findLatestHtml(root)?.rel).toBe('demo.html')
  })

  it('隐藏目录(.git / .next / .venv)一律不进', () => {
    write('demo.html', 1000)
    write('.git/x.html', 9999)
    write('.next/server/page.html', 9998)
    write('.venv/share/doc.html', 9997)
    expect(findLatestHtml(root)?.rel).toBe('demo.html')
  })

  it('venv / vendor / __pycache__ 不进', () => {
    write('demo.html', 1000)
    write('venv/a.html', 9999)
    write('vendor/b.html', 9998)
    write('__pycache__/c.html', 9997)
    expect(findLatestHtml(root)?.rel).toBe('demo.html')
  })

  it('★ dist / out / build **不跳** —— 构建产物就住在那儿,跳了这功能就名不副实', () => {
    write('src/index.html', 1000)
    write('dist/index.html', 2000)
    expect(findLatestHtml(root)?.rel).toBe('dist/index.html')
    write('out/renderer/index.html', 3000)
    expect(findLatestHtml(root)?.rel).toBe('out/renderer/index.html')
    write('build/index.html', 4000)
    expect(findLatestHtml(root)?.rel).toBe('build/index.html')
  })

  it('★ 打包好的 .app 包内部不进 —— dist/…/Selena.app/Contents/… 里有整份产物副本,实测撞到过', () => {
    write('demo.html', 1000)
    write('dist/mac-arm64/Selena.app/Contents/Resources/app/out/renderer/index.html', 9999)
    expect(listRecentHtml(root, 10).map((f) => f.rel)).toEqual(['demo.html'])
  })

  it('.framework / .bundle 同理', () => {
    write('demo.html', 1000)
    write('build/Foo.framework/x.html', 9999)
    write('build/Bar.bundle/y.html', 9998)
    expect(listRecentHtml(root, 10).map((f) => f.rel)).toEqual(['demo.html'])
  })

  it('但 dist 本身照常扫(只拦包内部,不是把 dist 一起拦了)', () => {
    write('demo.html', 1000)
    write('dist/index.html', 2000)
    write('dist/mac-arm64/Selena.app/Contents/x.html', 9999)
    expect(listRecentHtml(root, 10).map((f) => f.rel)).toEqual([join('dist', 'index.html'), 'demo.html'])
  })

  it('名字里带 node_modules 但不是那个目录的,照常扫(整段比对,不是子串)', () => {
    write('node_modules_notes/a.html', 2000)
    expect(findLatestHtml(root)?.rel).toBe('node_modules_notes/a.html')
  })
})

describe('上限 —— 同步 IO 跑在主进程,不能没有闸', () => {
  it('超过 8 层的不再下潜', () => {
    write('a/b/c/d/e/f/g/h/deep.html', 5000) // 第 8 层目录里,够得着
    expect(findLatestHtml(root)?.rel).toBe(join('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'deep.html'))

    write('a/b/c/d/e/f/g/h/i/toodeep.html', 9999) // 第 9 层,够不着
    expect(findLatestHtml(root)?.rel).toBe(join('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'deep.html'))
  })
})

describe('listRecentHtml —— 候选列表', () => {
  it('新的在前', () => {
    write('a.html', 1000)
    write('sub/b.html', 3000)
    write('sub/deep/c.html', 2000)
    expect(listRecentHtml(root, 10).map((f) => f.rel)).toEqual([
      join('sub', 'b.html'),
      join('sub', 'deep', 'c.html'),
      'a.html'
    ])
  })

  it('limit 截断,且截的是**旧的**那头', () => {
    write('old.html', 1000)
    write('mid.html', 2000)
    write('new.html', 3000)
    expect(listRecentHtml(root, 2).map((f) => f.rel)).toEqual(['new.html', 'mid.html'])
  })

  it('第一条和 findLatestHtml 是同一个 —— 两个入口不能各说各话', () => {
    write('a.html', 1000)
    write('x/y/z.html', 5000)
    write('dist/q.html', 3000)
    expect(listRecentHtml(root, 5)[0]?.rel).toBe(findLatestHtml(root)?.rel)
  })

  it('忽略规则和 findLatestHtml 共用(coverage 不出现在列表里)', () => {
    write('demo.html', 1000)
    write('coverage/lcov-report/index.html', 9999)
    expect(listRecentHtml(root, 10).map((f) => f.rel)).toEqual(['demo.html'])
  })

  it('没有 html → 空数组;limit 为 0 → 空数组', () => {
    expect(listRecentHtml(root, 10)).toEqual([])
    write('a.html', 1000)
    expect(listRecentHtml(root, 0)).toEqual([])
  })
})

describe('返回值', () => {
  it('path 是绝对路径、rel 是相对根的路径、mtimeMs 跟着文件走', () => {
    const abs = write('sub/page.html', 1234)
    const got = findLatestHtml(root)
    expect(got?.path).toBe(abs)
    expect(got?.rel).toBe(join('sub', 'page.html'))
    expect(got?.mtimeMs).toBe(1234 * 1000)
  })
})
