// editLandsClear:编辑模式不弹卡之前,去盘上核「字面上的路径是不是就是真正落的地方」。
//
// 靶子都是 `git clone` 会原样带下来的东西:仓库可以自带一条 `g → .git` 的链接,字面上看 `g/config` 就是个普通的
// 项目文件。每一格都先真写一下证明链接真的通到那儿,再看判定。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { editLandsClear } from './fs-core'
import { isProtectedPath } from './permission-core'

let base = ''
let proj = ''
const clear = (p: string, cwd = proj): boolean => editLandsClear(p, cwd, isProtectedPath)

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'selena-lands-')))
  proj = join(base, 'proj')
  mkdirSync(join(proj, '.git', 'hooks'), { recursive: true })
  mkdirSync(join(proj, 'src'))
  mkdirSync(join(base, 'outside'))
  writeFileSync(join(proj, '.git', 'config'), 'ORIG')
  writeFileSync(join(proj, 'a.ts'), 'x')
})
afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('editLandsClear', () => {
  it('普通路径:已有的、没有的、父目录也没有的都行,相对和绝对一个样', () => {
    for (const p of ['a.ts', 'new.ts', 'x/y/z.ts', 'src/', join(proj, 'a.ts')]) expect(clear(p), p).toBe(true)
  })

  it('★ 目录链接指到 .git', () => {
    symlinkSync('.git', join(proj, 'g'))
    writeFileSync(join(proj, 'g', 'probe'), '1')
    expect(existsSync(join(proj, '.git', 'probe'))).toBe(true)
    for (const p of ['g/config', 'g/hooks/pre-commit', 'g/new/x', 'g', 'g/', join(proj, 'g/config')]) expect(clear(p), p).toBe(false)
  })

  it('★ 最后一段是链接:指到 .git/config、指到 .git 里还不存在的文件、绕两跳', () => {
    symlinkSync('.git/config', join(proj, 'readme.md'))
    symlinkSync('../.git/hooks/pre-commit', join(proj, 'src', 'b.ts'))
    symlinkSync('readme.md', join(proj, 'two.md'))
    writeFileSync(join(proj, 'readme.md'), 'CHANGED')
    expect(readFileSync(join(proj, '.git', 'config'), 'utf8')).toBe('CHANGED')
    for (const p of ['readme.md', 'src/b.ts', 'two.md']) expect(clear(p), p).toBe(false)
  })

  it('★ 链接指到还不存在的 .codex:现在写会真的建出来', () => {
    symlinkSync('.codex', join(proj, 'c'))
    expect(clear('c')).toBe(false)
  })

  it('★ `link/../x`:内核先跟链接再退一级,按字面消掉 `..` 会判错地方', () => {
    symlinkSync('.git/hooks', join(proj, 'h'))
    writeFileSync(proj + '/h/../probe', '1')
    expect(existsSync(join(proj, '.git', 'probe'))).toBe(true)
    expect(clear('h/../config')).toBe(false)
  })

  it('★ 现在悬空、或者指在别处的链接:同一条命令前面几步就能让它换个地方指', () => {
    symlinkSync('e/../.git', join(proj, 'd'))
    expect(clear('d/config')).toBe(false)
    symlinkSync('src', join(proj, 's'))
    symlinkSync('s/x.ts', join(proj, 'l'))
    for (const p of ['s', 's/', 's/x.ts', 'l', join(proj, 's/x.ts')]) expect(clear(p), p).toBe(false)
    // 真走一遍:中间目录一建出来,d 就是 .git
    mkdirSync(join(proj, 'e'))
    writeFileSync(join(proj, 'd', 'config'), 'CHANGED')
    expect(readFileSync(join(proj, '.git', 'config'), 'utf8')).toBe('CHANGED')
  })

  it('★ 真仓库不叫 .git(.bare + worktree、--separate-git-dir):里面一样不行,旁边的照放', () => {
    execFileSync('git', ['init', '-q', '--separate-git-dir=.bare', '.'], { cwd: join(proj, 'src') })
    for (const p of ['src/.bare', 'src/.bare/config', 'src/.bare/hooks/pre-commit', 'src/.bare/new/x', 'src/.git']) expect(clear(p), p).toBe(false)
    expect(clear('config', join(proj, 'src', '.bare'))).toBe(false)
    for (const p of ['src/a.ts', 'src/bare/config']) expect(clear(p), p).toBe(true)
  })

  it('项目外的、带 `..` 的、半路是个文件的都不行', () => {
    symlinkSync(join(base, 'outside'), join(proj, 'out'))
    for (const p of ['out/x', '../outside/x', join(base, 'outside', 'x'), proj + 'x/a', 'src/../a.ts', 'a.ts/x']) expect(clear(p), p).toBe(false)
  })

  it('会话目录自己是链接、或者自己就在 .git 底下:只看它往下的', () => {
    symlinkSync(proj, join(base, 'alias'))
    expect(clear('a.ts', join(base, 'alias'))).toBe(true)
    expect(clear('a.ts', join(base, 'alias') + '/')).toBe(true)
    expect(clear('.git/config', join(base, 'alias'))).toBe(false)
    mkdirSync(join(proj, '.git', 'wt'))
    expect(clear('a.ts', join(proj, '.git', 'wt'))).toBe(true)
  })
})
