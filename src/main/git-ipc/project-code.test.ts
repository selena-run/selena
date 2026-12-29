// 真 git;只替身「项目 id → 目录 / 机器」。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ dirs: {} as Record<string, string> }))
vi.mock('../projects', () => ({ dirForProject: (id: string) => h.dirs[id] ?? null, harnessForProject: () => 'local', remoteHarnessForPath: () => null }))
vi.mock('../harness-store', () => ({ isRemoteHarness: () => false }))

import { openProjectCode, type ProjectCode } from './project-code'

let root = ''
let code: ProjectCode
let first = ''
let second = ''
const g = (...a: string[]): string => execFileSync('git', a, { cwd: root, stdio: 'pipe' }).toString().trim()
const put = (p: string, s: string | Buffer): void => {
  mkdirSync(join(root, p, '..'), { recursive: true })
  writeFileSync(join(root, p), s)
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-code-')))
  g('init', '-q')
  g('config', 'user.name', 'a')
  g('config', 'user.email', 'a@b.c')
  put('svc/src/A.java', 'class A {\n  int timeout = 3;\n}\n')
  put('svc/big.txt', Array.from({ length: 1000 }, (_, i) => `row ${i + 1}`).join('\n'))
  put('shared/conf.yml', 'timeout: 5\nrepo: https://me:s3cret@git.example.com/x.git\n')
  put('logo.bin', Buffer.from([0, 1, 2, 0]))
  g('add', '-A')
  g('commit', '-qm', '第一版')
  first = g('rev-parse', 'HEAD')
  put('svc/src/A.java', 'class A {\n  int timeout = 30;\n}\n')
  g('commit', '-qam', '调大超时')
  second = g('rev-parse', 'HEAD')
  put('.env', 'TOKEN=abc')
  put('svc/src/A.java', '没提交的')
  // 仓库自己配的外部程序:一条都不许被跑起来。
  put('.git/info/attributes', '*.java diff=evil\n')
  g('config', 'diff.evil.textconv', `touch ${root}/pwned;cat`)
  g('config', 'diff.external', `touch ${root}/pwned`)
  h.dirs = { p: join(root, 'svc'), none: mkdtempSync(join(tmpdir(), 'selena-code-none-')) }
  const r = await openProjectCode('p', 'test')
  if (!r.ok) throw new Error(r.error)
  code = r.code
})
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(h.dirs.none!, { recursive: true, force: true })
})

describe('项目代码(只读)', () => {
  it('看的是那个提交,不是工作区;路径从仓库根写起(项目是子目录也一样)', async () => {
    expect(await code.file({ rev: first, path: 'svc/src/A.java' })).toBe('1\tclass A {\n2\t  int timeout = 3;\n3\t}')
    expect(await code.file({ rev: second, path: './svc/src/A.java' })).toContain('timeout = 30')
    await expect(code.file({ rev: 'HEAD', path: '.env' })).rejects.toThrow('里没有 .env')
  })

  it('长文件分段给,写明一共多少行', async () => {
    const a = await code.file({ rev: first, path: 'svc/big.txt' })
    expect(a).toContain('400\trow 400\n…(一共 1000 行,接着看传 from: 401)')
    expect(await code.file({ rev: first, path: 'svc/big.txt', from: 990 })).toMatch(/^990\trow 990\n[\s\S]*1000\trow 1000$/)
    expect(await code.file({ rev: first, path: 'svc/big.txt', from: 5000 })).toBe('(这个文件一共 1000 行)')
  })

  it('搜索:回仓库根的路径,不带提交号;没有就说没搜到;可以限定目录', async () => {
    expect(await code.search({ rev: second, pattern: 'timeout' })).toBe('shared/conf.yml:1:timeout: 5\nsvc/src/A.java:2:  int timeout = 30;')
    expect(await code.search({ rev: second, pattern: 'timeout', path: 'shared' })).toBe('shared/conf.yml:1:timeout: 5')
    expect(await code.search({ rev: second, pattern: 'timeout', path: '*.java' })).toBe('svc/src/A.java:2:  int timeout = 30;')
    expect(await code.search({ rev: second, pattern: '没这个' })).toBe('没搜到')
    await expect(code.search({ rev: second, pattern: '(' })).rejects.toThrow('搜索没成')
    expect(await code.search({ rev: first, pattern: 'row' })).toContain('只给了前 200 处')
  })

  it('像选项的搜索内容当内容搜,不当选项', async () => {
    expect(await code.search({ rev: second, pattern: `--open-files-in-pager=touch ${root}/pwned` })).toBe('没搜到')
    expect(existsSync(join(root, 'pwned'))).toBe(false)
  })

  it('列目录、看历史、看改动', async () => {
    expect(await code.list({ rev: second })).toBe('logo.bin\nshared/\nsvc/')
    expect(await code.list({ rev: second, dir: 'svc', recursive: true })).toBe('big.txt\nsrc/A.java')
    expect(await code.log({ rev: second, since: first })).toMatch(/调大超时/)
    expect(await code.log({ rev: second, since: first })).not.toMatch(/第一版/)
    expect(await code.log({ rev: second, since: second })).toBe('没有提交')
    expect(await code.diff({ from: first, to: second })).toContain('-  int timeout = 3;\n+  int timeout = 30;')
    expect(await code.diff({ from: first, to: second, stat: true })).toContain('svc/src/A.java')
    expect(await code.diff({ from: first, to: second, path: 'shared' })).toBe('没有改动')
    expect(existsSync(join(root, 'pwned'))).toBe(false)
  })

  it('地址里的凭据去掉;二进制说一声', async () => {
    expect(await code.file({ rev: second, path: 'shared/conf.yml' })).not.toContain('s3cret')
    await expect(code.file({ rev: second, path: 'logo.bin' })).rejects.toThrow('二进制')
  })

  it('提交和路径不许带选项、冒号、..', async () => {
    for (const rev of ['--output=x', '-n', 'HEAD:.env', 'a..b', '', 'a b']) {
      await expect(code.file({ rev, path: 'logo.bin' })).rejects.toThrow('提交写得不对')
      await expect(code.diff({ from: rev, to: second })).rejects.toThrow('提交写得不对')
    }
    await expect(code.file({ rev: second, path: '../x' })).rejects.toThrow('不能带 ..')
  })

  it('本地没有的提交列得出来', async () => {
    const ghost = 'f'.repeat(40)
    expect(await code.missing([first, ghost, 'HEAD', '-x'])).toEqual([ghost, '-x'])
    await expect(code.file({ rev: ghost, path: 'logo.bin' })).rejects.toThrow('本地没有这个提交')
  })

  it('不是仓库 / 目录没了', async () => {
    expect(await openProjectCode('none', 'test')).toEqual({ ok: false, error: '这个项目不是 git 仓库' })
    expect(await openProjectCode('没有', 'test')).toEqual({ ok: false, error: '项目目录现在打不开' })
  })
})
