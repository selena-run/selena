/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  applyArgv,
  applyFromCommit,
  applySelection,
  commitApplyArgv,
  commitHunks,
  fileHunks,
  rangeHunks,
  DIFF_BYTES_CAP
} from './git-apply'
import { snapshotWorktree, turnPairCommit } from './turn-snapshot'

// 真仓库端到端。纯变换规则那一层在 main/git-patch.test.ts —— 那边钉"补丁文本逐字等于什么",
// 这边钉"贴到真索引/真工作区上之后,**两侧**各变成了什么"。
//
// ⚠️ 只看一侧是这一层最容易犯的错:「暂存了这两行」如果只断言 `git diff --cached` 有那两行,
// 那么"把整个文件都暂存了"也照样通过。所以每一条都要**两侧都看**。

// 每条用例都真的 `git init` + 跑好几条 git,默认的 5s 不够(实测最慢的一条 9s)。
// 调大而不是想办法共用仓库:共用仓库会让用例之间**按顺序**耦合,那比慢更糟。
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

let repo = ''
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8' })
const write = (rel: string, body: string): void => writeFileSync(join(repo, rel), body, 'utf8')
const read = (rel: string): string => readFileSync(join(repo, rel), 'utf8')
/** 工作区侧还剩什么(索引 → 工作区)。 */
const unstaged = (): string => git('diff')
/** 索引侧有什么(HEAD → 索引)。 */
const staged = (): string => git('diff', '--cached')

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'selena-gitapply-'))
  git('init')
  git('checkout', '-b', 'main')
  git('config', 'user.email', 't@e.com')
  git('config', 'user.name', 'T')
  git('config', 'commit.gpgsign', 'false')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

/**
 * 三十行的文件。
 *
 * ⚠️ 行数不能少:`-U3` 下两处改动之间**至少要隔 7 行**才会是两个 hunk(各带 3 行上下文,
 * 中间还得剩一行)。第一版用了 10 行、改 line2 与 line8,两块直接合并成了一块 —— 于是
 * 「只暂存第一块」那条测的其实是「暂存整个文件」,而它**照样通过**。
 */
const TEN = Array.from({ length: 30 }, (_, i) => `line${i + 1}`).join('\n') + '\n'

function seedTen(): void {
  write('f.txt', TEN)
  git('add', '-A')
  git('commit', '-m', 'init')
}

/**
 * 改第 2 行和第 20 行 —— 中间隔 17 行,稳稳是两个 hunk。
 *
 * ⚠️ 两个标记词**不能互为子串**。第一版用的是 `CHANGED2` / `CHANGED20`,于是
 * `not.toContain('CHANGED2')` 在只有 `CHANGED20` 的时候也会命中 —— 断言恒假,
 * 而它骂的是产品代码。
 */
const twoSpots = (a = 'MARK_A', b = 'MARK_B'): string => TEN.replace('line2\n', `${a}\n`).replace('line20\n', `${b}\n`)

describe('applyArgv · 明确不给的那四个参数', () => {
  it.each(['stage', 'unstage', 'discard'] as const)('%s 的 argv 里不出现四个危险参数', (action) => {
    const a = applyArgv(action).join(' ')
    // ⚠️ `--recount` 是四个里最阴的:它让 git 按实际行数重算计数,等于把"我们算错了计数"
    // 这个 bug **静默掩盖**。要的正相反 —— 算错就让 git 响亮地报 corrupt patch。
    expect(a).not.toContain('--recount')
    expect(a).not.toContain('--3way')
    expect(a).not.toContain('--ignore-whitespace')
    expect(a).not.toContain('--reject')
  })

  it('stage / unstage 只碰索引(--cached);discard 只碰工作区', () => {
    expect(applyArgv('stage')).toContain('--cached')
    expect(applyArgv('unstage')).toContain('--cached')
    expect(applyArgv('discard')).not.toContain('--cached')
    // discard 也不给 `--index` —— 给了会连索引一起改,那不是丢弃是回退。
    expect(applyArgv('discard')).not.toContain('--index')
  })

  it('unstage / discard 是反着贴,stage 不是', () => {
    expect(applyArgv('stage')).not.toContain('--reverse')
    expect(applyArgv('unstage')).toContain('--reverse')
    expect(applyArgv('discard')).toContain('--reverse')
  })
})

describe('暂存选中的行', () => {
  it('★ 只暂存一块:索引里恰好只有那一处,工作区**还剩另一处**', async () => {
    seedTen()
    write('f.txt', twoSpots())
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    expect(diff.hunks).toHaveLength(2)
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
    expect([r.added, r.removed]).toEqual([1, 1])
    // ⚠️ **两侧都看**。只断言"索引里有 MARK_A"的话,"把整个文件都暂存了"也照样通过。
    expect(staged()).toContain('MARK_A')
    expect(staged()).not.toContain('MARK_B')
    expect(unstaged()).toContain('MARK_B')
    expect(unstaged()).not.toContain('MARK_A')
  })

  it('一块里只选那一对 −/+:索引拿到这一处改动,工作区原样', async () => {
    write('f.txt', 'a\nb\nc\nd\ne\n')
    git('add', '-A')
    git('commit', '-m', 'init')
    write('f.txt', 'a\nX\nc\nd\nZ\n') // b→X、e→Z,-U3 下合成一块
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    expect(diff.hunks).toHaveLength(1)
    const L = diff.hunks[0].lines
    const at = (k: '+' | '-', t: string): number => L.findIndex((l) => l.kind === k && l.text === t)
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0, lines: [at('-', 'b'), at('+', 'X')] }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
    expect(git('show', ':f.txt')).toBe('a\nX\nc\nd\ne\n')
    expect(read('f.txt')).toBe('a\nX\nc\nd\nZ\n') // 工作区没被碰
  })

  it('只选一个 `+`(不选它对应的 `-`)= 只加不删 —— 这正是行级暂存的语义', async () => {
    write('f.txt', 'a\nb\nc\n')
    git('add', '-A')
    git('commit', '-m', 'init')
    write('f.txt', 'a\nX\nc\n')
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    const L = diff.hunks[0].lines
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0, lines: [L.findIndex((l) => l.kind === '+')] }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
    // `-b` 没选中 ⇒ 降为上下文 ⇒ 索引里 b 还在,X 加在它后面。
    expect(git('show', ':f.txt')).toBe('a\nb\nX\nc\n')
  })

  it('★ 补丁是**按位置**贴的:选中的 −/+ 不相邻时,结果不是"就地替换"', async () => {
    // 这条不是 bug,是 unified diff 的本性,magit 也一样 —— 但它足够反直觉,
    // 值得钉住:有人"修"它的时候会去改变换规则,而那会把别的用例悄悄弄错。
    write('f.txt', 'a\nb\nc\n')
    git('add', '-A')
    git('commit', '-m', 'init')
    write('f.txt', 'a\nX\nY\n') // b→X、c→Y ⇒ diff 把两个 `-` 和两个 `+` 各自聚在一起
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    const L = diff.hunks[0].lines
    const at = (k: '+' | '-', t: string): number => L.findIndex((l) => l.kind === k && l.text === t)
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0, lines: [at('-', 'b'), at('+', 'X')] }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
    // 删掉 b、保留 c(降为上下文)、在 c **后面**加 X —— 而不是 `a X c`。
    expect(git('show', ':f.txt')).toBe('a\nc\nX\n')
  })
})

describe('取消暂存与丢弃', () => {
  it('取消暂存选中的一块:索引退回去,**工作区一个字节不动**', async () => {
    seedTen()
    write('f.txt', twoSpots())
    git('add', '-A')
    const before = read('f.txt')
    const diff = await fileHunks(repo, 'f.txt', 'staged')
    expect(diff.hunks).toHaveLength(2)
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'unstage',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
    expect(read('f.txt')).toBe(before) // 工作区没被碰
    expect(staged()).not.toContain('MARK_A')
    expect(staged()).toContain('MARK_B')
  })

  it('丢弃只动工作区,`--cached` 一个字节不变', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2\n', 'MARK_A\n'))
    git('add', '-A')
    // 索引里已经有 MARK_A;再在工作区上叠一处(隔得够远,是另一块)。
    write('f.txt', twoSpots('MARK_A', 'WORK_B'))
    const stagedBefore = staged()
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'discard',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token,
      confirmDestructive: true
    })
    expect(r.ok, r.error).toBe(true)
    expect(read('f.txt')).not.toContain('WORK_B')
    expect(staged()).toBe(stagedBefore)
  })

  it('★ 丢弃没带确认 ⇒ 拒绝,而且什么都没做', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2\n', 'X\n'))
    const before = read('f.txt')
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'discard',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token
    })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('确认')
    expect(read('f.txt')).toBe(before)
  })

  it('★ 丢弃前留下的后悔 sha 真的能把内容找回来', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2', 'PRECIOUS'))
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'discard',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token,
      confirmDestructive: true
    })
    expect(r.ok, r.error).toBe(true)
    expect(read('f.txt')).not.toContain('PRECIOUS')
    expect(r.undoSha).toMatch(/^[0-9a-f]{40}$/)
    // `stash create` 只造对象、不进 stash 列表 —— 所以它不该出现在 `stash list` 里。
    expect(git('stash', 'list').trim()).toBe('')
    // 但对象在,内容找得回来。
    expect(git('show', `${r.undoSha}:f.txt`)).toContain('PRECIOUS')
  })
})

describe('乐观并发', () => {
  it('★ 拿到 diff 之后文件又变了 ⇒ stale,索引一个字节不动', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2', 'FIRST'))
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    // 「在面板背后」再改一次。
    write('f.txt', TEN.replace('line2', 'SECOND'))
    const before = staged()
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token
    })
    expect(r.ok).toBe(false)
    expect(r.stale).toBe(true)
    expect(r.error).toContain('刷新')
    expect(staged()).toBe(before)
  })

  it('凭据是内容不是坐标:改回原样之后同一个 token 又对得上了', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2', 'X'))
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    write('f.txt', TEN.replace('line2', 'Y'))
    write('f.txt', TEN.replace('line2', 'X')) // 改回去
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
  })

  it('空 token ⇒ 拒(而不是当成"不校验")', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2', 'X'))
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: ''
    })
    expect(r.ok).toBe(false)
  })
})

describe('用户配置污染 —— 只在他自己的机器上发作的那一类', () => {
  it('★ `diff.noprefix=true` 下照样能用', async () => {
    // 不钉死这条的话 diff 里没有 `a/ b/`,我们按 `-p1` 剥前缀必然错位,
    // 报错长得像「文件不存在」,人会去查文件权限。
    git('config', 'diff.noprefix', 'true')
    seedTen()
    write('f.txt', TEN.replace('line2', 'X'))
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    expect(diff.fileHeader).toContain('a/f.txt')
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
  })

  it('★ `diff.mnemonicPrefix=true` 下照样能用', async () => {
    git('config', 'diff.mnemonicPrefix', 'true')
    seedTen()
    write('f.txt', TEN.replace('line2', 'X'))
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    expect(diff.fileHeader).toContain('a/f.txt') // 不是 `i/f.txt`
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
  })

  it('★ `diff.context=1` 改不动我们的上下文行数', async () => {
    git('config', 'diff.context', '1')
    seedTen()
    write('f.txt', TEN.replace('line5', 'X'))
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    // -U3 钉死 ⇒ 上下 3 行上下文 = 7 行。
    expect(diff.hunks[0].lines.filter((l) => l.kind === ' ')).toHaveLength(6)
  })

  it('★ 中文文件名 + 路径带空格', async () => {
    // `core.quotepath` 不关的话路径变成 `"\346\226\207"`,apply 报「文件不存在」。
    mkdirSync(join(repo, '有 空格'), { recursive: true })
    write('有 空格/中文.txt', 'a\nb\n')
    git('add', '-A')
    git('commit', '-m', 'init')
    write('有 空格/中文.txt', 'a\nX\n')
    const p = '有 空格/中文.txt'
    const diff = await fileHunks(repo, p, 'unstaged')
    expect(diff.hunks).toHaveLength(1)
    expect(diff.fileHeader).toContain('中文.txt')
    const r = await applySelection(repo, { path: p, action: 'stage', selection: { hunks: [{ index: 0 }] }, token: diff.token })
    expect(r.ok, r.error).toBe(true)
    expect(git('show', `:${p}`)).toBe('a\nX\n')
  })
})

describe('特殊文件 —— 每一种不特判都是一个死胡同', () => {
  it('未跟踪文件走 --no-index(退出码 1 不当失败),整个文件是一块全 `+`', async () => {
    seedTen()
    write('new.txt', 'x\ny\n')
    const diff = await fileHunks(repo, 'new.txt', 'untracked')
    expect(diff.ok).toBe(true)
    expect(diff.blocked).toBeUndefined()
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0].lines.every((l) => l.kind === '+')).toBe(true)
  })

  it('二进制文件:blocked=binary,不是一堆乱码 `+` 行', async () => {
    seedTen()
    writeFileSync(join(repo, 'b.bin'), Buffer.from([0, 1, 2, 3, 0, 255]))
    git('add', '-A')
    git('commit', '-m', 'bin')
    writeFileSync(join(repo, 'b.bin'), Buffer.from([0, 9, 9, 9, 0, 1]))
    const diff = await fileHunks(repo, 'b.bin', 'unstaged')
    expect(diff.blocked).toBe('binary')
    expect(diff.hunks).toHaveLength(0)
    expect(diff.blockedWhy).toBeTruthy()
  })

  it('★ 纯 chmod:0 个 hunk,但**说得出为什么** —— 否则就是「展开是空的、按什么都没反应」', async () => {
    write('s.sh', 'echo hi\n')
    git('add', '-A')
    git('commit', '-m', 'sh')
    chmodSync(join(repo, 's.sh'), 0o755)
    const diff = await fileHunks(repo, 's.sh', 'unstaged')
    expect(diff.hunks).toHaveLength(0)
    expect(diff.blocked).toBe('mode-only')
    expect(diff.blockedWhy).toContain('权限位')
  })

  it('★ 冲突文件是 combined diff,必须拒绝按 unified 解析', async () => {
    write('c.txt', 'base\n')
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', '-b', 'other')
    write('c.txt', 'theirs\n')
    git('commit', '-am', 'theirs')
    git('checkout', 'main')
    write('c.txt', 'ours\n')
    git('commit', '-am', 'ours')
    try {
      git('merge', 'other')
    } catch {
      /* 冲突了,正是要的 */
    }
    const diff = await fileHunks(repo, 'c.txt', 'unstaged')
    expect(diff.blocked).toBe('conflict')
    expect(diff.hunks).toHaveLength(0)
  })

  it('太大的 diff:说得出**多大**(「太大了」等于没说)', async () => {
    const big = Array.from({ length: 40_000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n') + '\n'
    write('big.txt', 'seed\n')
    git('add', '-A')
    git('commit', '-m', 'seed')
    write('big.txt', big)
    const diff = await fileHunks(repo, 'big.txt', 'unstaged')
    expect(diff.blocked).toBe('too-large')
    expect(diff.blockedWhy).toMatch(/\d+(\.\d+)? MB/)
    expect(DIFF_BYTES_CAP).toBeGreaterThan(0)
  })
})

describe('CRLF / .gitattributes —— 宁可说「我不做」,不要做一半', () => {
  it('★ `* text eol=crlf` 的仓库里,行级**工作区**丢弃被拒,并说清是哪个属性', async () => {
    write('.gitattributes', '* text eol=crlf\n')
    write('f.txt', 'a\nb\n')
    git('add', '-A')
    git('commit', '-m', 'init')
    write('f.txt', 'a\r\nX\r\n')
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    expect(diff.lineOpsBlockedWhy).toBeTruthy()
    expect(diff.lineOpsBlockedWhy).toContain('eol=crlf')
    const before = read('f.txt')
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'discard',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token,
      confirmDestructive: true
    })
    expect(r.ok).toBe(false)
    expect(read('f.txt')).toBe(before)
  })

  it('同一个仓库里**暂存**照样能做 —— 索引那条路是安全的', async () => {
    write('.gitattributes', '* text eol=crlf\n')
    write('f.txt', 'a\nb\n')
    git('add', '-A')
    git('commit', '-m', 'init')
    write('f.txt', 'a\r\nX\r\n')
    const diff = await fileHunks(repo, 'f.txt', 'unstaged')
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: diff.token
    })
    expect(r.ok, r.error).toBe(true)
  })
})

describe('仓库根 ≠ 项目目录', () => {
  it('从子目录发起也能操作仓库根下的文件(路径是仓库根相对的)', async () => {
    seedTen()
    mkdirSync(join(repo, 'packages', 'app'), { recursive: true })
    write('packages/app/keep.txt', 'x\n')
    git('add', '-A')
    git('commit', '-m', 'sub')
    write('f.txt', TEN.replace('line2', 'X'))
    const sub = join(repo, 'packages', 'app')
    // projectDir 是子目录,而 `f.txt` 在仓库根下 —— cwd 取的是 toplevel,所以找得到。
    const diff = await fileHunks(sub, 'f.txt', 'unstaged')
    expect(diff.hunks).toHaveLength(1)
    const r = await applySelection(sub, { path: 'f.txt', action: 'stage', selection: { hunks: [{ index: 0 }] }, token: diff.token })
    expect(r.ok, r.error).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 阶段 4:一条**已经提交的**改动的 hunk(`commitHunks`)
// ─────────────────────────────────────────────────────────────────────────────
//
// 与工作区那三侧共用同一个内核,所以这里**不重测**大小闸 / 二进制 / HUNK_CAP —— 那些上面
// 已经钉过了。这一段只钉真正不一样的那一格:**三种提交形状各自能不能取到、取到的是不是
// 对第一父的那一份**。合并提交是这里唯一的真陷阱(见 COMMIT_DIFF_ARGS 的注释)。

describe('commitHunks —— 三种提交形状', () => {
  const sha = (ref = 'HEAD'): string => git('rev-parse', ref).trim()

  it('普通提交:拿得到那一条自己的改动', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2\n', 'CHANGED\n'))
    git('commit', '-am', 'second')
    const d = await commitHunks(repo, sha(), 'f.txt')
    expect(d.ok).toBe(true)
    expect(d.blocked).toBeUndefined()
    expect(d.hunks).toHaveLength(1)
    const body = d.hunks[0].lines.map((l) => l.kind + l.text).join('\n')
    expect(body).toContain('+CHANGED')
    expect(body).toContain('-line2')
  })

  // 根提交没有父。不给 `--root` 的话 diff-tree **打印空**、退出码还是 0 —— 界面上就是
  // 「点进去是空的」,一个不报错的死胡同。
  it('★ 根提交:整份文件是一块全 + 的改动(靠 --root)', async () => {
    seedTen()
    const d = await commitHunks(repo, sha(), 'f.txt')
    expect(d.ok).toBe(true)
    expect(d.hunks).toHaveLength(1)
    expect(d.hunks[0].lines.every((l) => l.kind === '+')).toBe(true)
    expect(d.hunks[0].lines).toHaveLength(30)
  })

  // ★ 合并提交是这一段唯一的真陷阱,而且有**两种**错法,两种都不报错:
  //   ① 什么都不加 → diff-tree 对合并**打印空**;
  //   ② `-m --first-parent` → 它按**每个父**各出一段(只是省掉空的),于是这里会打出一段
  //      其实是 vs 第二父的 diff,而文件列表(commitDetail 用 `diff <h>^1 <h>` 算)是 vs 第一父。
  //      两边各说各的,而两边都"有内容"。
  //   所以这条同时断言:只在第一父上改过的文件**取到空**,而合并自己带进来的那个**取得到**。
  it('★ 合并提交:口径是**第一父**,和 commitDetail 的文件列表对得上', async () => {
    write('f.txt', TEN)
    write('g.txt', 'x\n')
    git('add', '-A')
    git('commit', '-m', 'root')
    const root = sha()
    write('f.txt', TEN.replace('line2\n', 'ON_MAIN\n'))
    git('commit', '-am', 'main side')
    git('checkout', '-q', '-b', 'topic', root)
    write('g.txt', 'y\n')
    git('commit', '-am', 'on topic')
    git('checkout', '-q', 'main')
    git('merge', '-q', '--no-ff', 'topic', '-m', 'merge')

    // g.txt 是合并**自己带进来**的(第一父上还是 'x')⇒ 取得到。
    const g = await commitHunks(repo, sha(), 'g.txt')
    expect(g.ok).toBe(true)
    expect(g.hunks).toHaveLength(1)
    expect(g.hunks[0].lines.map((l) => l.kind + l.text).join('\n')).toContain('+y')

    // f.txt 只在**第一父**上改过 ⇒ 相对第一父没有改动,这里必须是空的。
    // ⚠️ 这一条就是 `-m --first-parent` 那个错法的照妖镜:那种写法下它会打出一段 vs 第二父的 diff。
    const f = await commitHunks(repo, sha(), 'f.txt')
    expect(f.ok).toBe(true)
    expect(f.hunks).toEqual([])
    expect(f.blocked).toBeUndefined() // 「没有改动」不是 blocked

    // 与 commitDetail 的口径交叉验一次:那边列的文件里没有 f.txt。
    const listed = git('diff', '-M', '--name-only', `${sha()}^1`, sha()).trim().split('\n').filter(Boolean)
    expect(listed).toEqual(['g.txt'])
  })

  // ★ 改名必须**两侧一起给**。`-M` 要同时看得见新旧两个路径才配得成对,而我们按
  //   `-- <path>` 限定了 pathspec —— 只给新名字时 git 把整份文件当成**新增**打出来:
  //   一个改了一行的重命名显示成「新增 30 行」,而且 `ok` 为真、`blocked` 为空,**完全不报错**。
  //   所以这一条不只验"给了能认出来",还**反过来钉住不给时会退化成什么** —— 否则哪天有人
  //   把 origPath 那一路省掉,这条测试照样绿。
  it('★ 改名:两侧都给才认得出来;只给新名字会静默退化成「新增整份文件」', async () => {
    seedTen()
    git('mv', 'f.txt', 'renamed.txt')
    write('renamed.txt', TEN.replace('line2\n', 'CHANGED\n'))
    git('add', '-A')
    git('commit', '-m', 'rename + edit')

    const both = await commitHunks(repo, sha(), 'renamed.txt', 'f.txt')
    expect(both.ok).toBe(true)
    expect(both.fileHeader).toContain('rename from f.txt')
    expect(both.fileHeader).toContain('rename to renamed.txt')
    // 真实的改动只有一行 —— 这才是人要看的东西。
    const changed = both.hunks.flatMap((h) => h.lines).filter((l) => l.kind === '+')
    expect(changed.map((l) => l.text)).toEqual(['CHANGED'])

    const onlyNew = await commitHunks(repo, sha(), 'renamed.txt')
    expect(onlyNew.ok).toBe(true) // ⚠️ 不报错,这正是它危险的地方
    expect(onlyNew.fileHeader).toContain('new file mode')
    expect(onlyNew.hunks[0].lines.filter((l) => l.kind === '+')).toHaveLength(30)
  })

  // ★ 这一格是渲染层那道「不许对提交按 s」的**判据来源**。写成 'unstaged' 的话,渲染层看不出
  //   区别,于是 `s` 会真的走到 applySelection —— 那边按 action 反推侧、token 必然对不上,
  //   报出来的是一句「文件在这期间变过了」。**一句彻头彻尾的错话**,而且指向的方向完全不对。
  it('★ side 必须是 commit —— 渲染层那道拒绝是按它判的', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2\n', 'CHANGED\n'))
    git('commit', '-am', 'second')
    const d = await commitHunks(repo, sha(), 'f.txt')
    expect(d.side).toBe('commit')
    // 工作区那三侧一个都不许被写成 commit(反向也要钉住)。
    write('f.txt', TEN.replace('line3\n', 'WT\n'))
    expect((await fileHunks(repo, 'f.txt', 'unstaged')).side).toBe('unstaged')
  })

  it('提交里没有这个文件:空 hunk 而不是报错(「没改过」不是「读不到」)', async () => {
    seedTen()
    write('other.txt', 'a\n')
    git('add', '-A')
    git('commit', '-m', 'other')
    const d = await commitHunks(repo, sha(), 'f.txt')
    expect(d.ok).toBe(true)
    expect(d.hunks).toEqual([])
    expect(d.blocked).toBeUndefined()
  })

  it('sha 不合法 / 不是仓库:不抛,落进 blocked', async () => {
    seedTen()
    const bad = await commitHunks(repo, 'deadbeef1234', 'f.txt')
    expect(bad.ok).toBe(false)
    expect(bad.blocked).toBe('failed')
    expect(bad.blockedWhy).toBeTruthy()
    const nodir = await commitHunks(null, sha(), 'f.txt')
    expect(nodir.ok).toBe(false)
    expect(nodir.blocked).toBe('failed')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// `+` / `-` / `0` —— 可调的上下文行数
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一组真正要钉的**不是**"上下文行数变了"(那一眼就看得出来),而是它与 token 的关系:
// 上下文一变,token 就变 —— 于是拿旧上下文选中的坐标去 apply 会被**凭据闸拒掉**,而不是
// 拿新编号去贴旧选择。那是这个功能唯一可能弄坏用户代码的路径。

describe('可调的 diff 上下文行数', () => {
  it('上下文行数真的跟着走(0 / 1 / 3 / 10)', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15', 'X'))
    const ctxLines = async (n: number): Promise<number> =>
      (await fileHunks(repo, 'f.txt', 'unstaged', n)).hunks[0].lines.filter((l) => l.kind === ' ').length
    expect(await ctxLines(0)).toBe(0)
    expect(await ctxLines(1)).toBe(2)
    expect(await ctxLines(3)).toBe(6) // 默认
    expect(await ctxLines(10)).toBe(20)
  })

  it('不给就是 3 —— 默认值不能因为"参数可选了"而漂走', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15', 'X'))
    const a = await fileHunks(repo, 'f.txt', 'unstaged')
    const b = await fileHunks(repo, 'f.txt', 'unstaged', 3)
    expect(a.token).toBe(b.token)
  })

  it('★ 上下文一变 token 就变 —— 它是 diff 正文的 sha1,这是整条防线的前提', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15', 'X'))
    const t3 = (await fileHunks(repo, 'f.txt', 'unstaged', 3)).token
    const t5 = (await fileHunks(repo, 'f.txt', 'unstaged', 5)).token
    expect(t3).not.toBe(t5)
    expect(t3).toBeTruthy()
  })

  // ★★ 这一条是整组的重点。拿 -U5 那份 diff 的 token,却按默认 3 去 apply ——
  //    必须**整个拒绝**,而不是拿 3 的编号贴 5 的选择。
  it('★★ 上下文对不上时 apply 被凭据闸拒掉,索引一个字节不动', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15', 'X'))
    const wide = await fileHunks(repo, 'f.txt', 'unstaged', 5)
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: wide.token
      // context 故意不给 ⇒ 主进程按 3 重取 ⇒ token 对不上
    })
    expect(r.ok).toBe(false)
    expect(r.stale).toBe(true)
    expect(staged()).toBe('') // 索引没动
  })

  it('★ 带对了上下文就能过 —— 否则上一条可能只是"apply 永远失败"', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15', 'X'))
    const wide = await fileHunks(repo, 'f.txt', 'unstaged', 5)
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: wide.token,
      context: 5
    })
    expect(r.ok, r.error).toBe(true)
    expect(staged()).toContain('+X')
    expect(unstaged()).toBe('')
  })

  // ★★ -U0 是**只能看、不能贴**的一档 —— 这一条是写这组测试时才发现的。
  //    `git apply` 默认要求至少一行上下文,零上下文时报 `patch does not apply`;唯一的绕法
  //    是 `--unidiff-zero`,而那会关掉全部上下文校验(和 --recount / --3way 同一类)。
  //    所以要在**动手之前**拦住,并且说出该按哪个键 —— 让它撞到 git 那句英文报错等于死胡同。
  it('★★ -U0:看得了,但按 s 时在动手前被拦住,而且说清该按哪个键', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15', 'X'))
    const zero = await fileHunks(repo, 'f.txt', 'unstaged', 0)
    // 看:零上下文那份 diff 本身是好的,一行上下文都没有。
    expect(zero.ok).toBe(true)
    expect(zero.hunks[0].lines.every((l) => l.kind !== ' ')).toBe(true)
    // 贴:拒绝,而且指路。
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: [{ index: 0 }] },
      token: zero.token,
      context: 0
    })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('按 +')
    expect(staged()).toBe('') // 索引一个字节没动
  })

  // ⚠️ 上下文**够大**时两处改动会并成一块 —— 这不是 bug,但它意味着 hunk 的编号会变。
  //    这正是"换了上下文必须把缓存整个清掉"的原因:留着旧的,`index: 1` 会指向另一处改动。
  it('★ 上下文变大时两块并成一块 —— 所以 hunk 编号不能跨上下文复用', async () => {
    seedTen()
    write('f.txt', TEN.replace('line5', 'X').replace('line15', 'Y'))
    const narrow = await fileHunks(repo, 'f.txt', 'unstaged', 1)
    const wide = await fileHunks(repo, 'f.txt', 'unstaged', 6)
    expect(narrow.hunks).toHaveLength(2)
    expect(wide.hunks).toHaveLength(1)
  })

  it('一条提交里的文件也吃这个参数', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15', 'X'))
    git('add', '-A')
    git('commit', '-m', 'x')
    const h = git('rev-parse', 'HEAD').trim()
    const d1 = await commitHunks(repo, h, 'f.txt', undefined, 1)
    const d5 = await commitHunks(repo, h, 'f.txt', undefined, 5)
    expect(d1.hunks[0].lines.filter((l) => l.kind === ' ')).toHaveLength(2)
    expect(d5.hunks[0].lines.filter((l) => l.kind === ' ')).toHaveLength(10)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// `D` 那张菜单:忽略空白 / 差异算法
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ 这一组的重点**不是**"开关有没有传下去",而是那道 apply 闸。忽略空白之后 hunk 的坐标
// 来自一份「看不见空白差异」的 diff,而 `applySelection` 生成补丁按的是**普通** diff 的行 ——
// 两边对不上的地方恰恰就是那些只差空白的行。贴出去会少一行/多一行/贴到隔壁,而且
// **git apply 会成功**,肉眼看不出来。所以第三条(凭据闸兜底)比前两条更重要:就算渲染层
// 哪天忘了读 `applyBlockedWhy`,也必须贴不出错补丁。

describe('D 菜单:忽略空白与差异算法', () => {
  /** 只把 `line15` 前面加两个空格 —— **只差空白**,别的一个字节没动。 */
  const indentOnly = (): void => {
    seedTen()
    write('f.txt', TEN.replace('line15\n', '  line15\n'))
  }

  it('-w 真的把「只差空白」那条改动看没了(而默认设置下它是一条改动)', async () => {
    indentOnly()
    expect((await fileHunks(repo, 'f.txt', 'unstaged')).hunks).toHaveLength(1)
    expect((await fileHunks(repo, 'f.txt', 'unstaged', 3, { ignoreWhitespace: 'all' })).hunks).toHaveLength(0)
  })

  it('★ 探测那两条也带上了 tune —— 否则 numstat 说"有改动"而正文是空的', async () => {
    indentOnly()
    const d = await fileHunks(repo, 'f.txt', 'unstaged', 3, { ignoreWhitespace: 'all' })
    // 一片空白但**不报 blocked**,而且是"干净的空" —— 这一条钉的就是两条命令口径一致。
    expect(d.ok).toBe(true)
    expect(d.blocked).toBeUndefined()
    expect(d.hunks).toHaveLength(0)
  })

  it('★ 开着忽略空白就整份不可 apply —— 而且理由说得出「按 D w 关掉」', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15\n', '  line15\n').replace('line5\n', 'X\n'))
    const d = await fileHunks(repo, 'f.txt', 'unstaged', 3, { ignoreWhitespace: 'all' })
    expect(d.applyBlockedWhy).toBeTruthy()
    expect(d.applyBlockedWhy).toContain('D w')
    // 三档各自说的是哪一种,不是一句笼统的"忽略空白"。
    expect((await fileHunks(repo, 'f.txt', 'unstaged', 3, { ignoreWhitespace: 'change' })).applyBlockedWhy).toContain('空白量变化')
    expect((await fileHunks(repo, 'f.txt', 'unstaged', 3, { ignoreWhitespace: 'eol' })).applyBlockedWhy).toContain('行尾空白')
  })

  it('★ 换算法**不**挂闸 —— 它只改怎么切块,每一行照样贴得回去', async () => {
    seedTen()
    write('f.txt', twoSpots())
    for (const algorithm of ['patience', 'histogram', 'minimal'] as const) {
      const d = await fileHunks(repo, 'f.txt', 'unstaged', 3, { algorithm })
      expect(d.applyBlockedWhy).toBeUndefined()
      expect(d.hunks).toHaveLength(2)
    }
  })

  it('★ 提交那一档不挂这道闸 —— 它本来就不可 apply,再挂一条就成了两个理由抢同一个位置', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15\n', '  line15\n').replace('line5\n', 'X\n'))
    git('add', '-A')
    git('commit', '-m', 'x')
    const h = git('rev-parse', 'HEAD').trim()
    const d = await commitHunks(repo, h, 'f.txt', undefined, 3, { ignoreWhitespace: 'all' })
    expect(d.side).toBe('commit')
    expect(d.applyBlockedWhy).toBeUndefined()
  })

  it('★★ 凭据闸兜底:拿忽略空白的坐标去 apply,是**拒绝**而不是贴错', async () => {
    seedTen()
    write('f.txt', TEN.replace('line15\n', '  line15\n').replace('line5\n', 'X\n'))
    const loose = await fileHunks(repo, 'f.txt', 'unstaged', 3, { ignoreWhitespace: 'all' })
    expect(loose.hunks.length).toBeGreaterThan(0)
    const before = unstaged()
    const r = await applySelection(repo, {
      path: 'f.txt',
      action: 'stage',
      selection: { hunks: loose.hunks.map((_h, index) => ({ index })) },
      token: loose.token
    })
    expect(r.ok).toBe(false)
    // 一个字节都没动 —— 「拒绝」必须是真的什么都没做,不是"做了一半再回滚"。
    expect(staged()).toBe('')
    expect(unstaged()).toBe(before)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// `a` / `v` —— 把一条提交里的一块搬到工作区
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ 每一条都**两侧都看**:工作区变成了什么 **且** 索引一个字节没动。只看工作区的话,
// 「顺手把它也暂存了」照样通过 —— 而那正是这条路和 stage 唯一的区别。

describe('a / v:把一条提交里的一块搬到工作区', () => {
  /** 造一条「把 line5 改成 X」的提交,然后回到它之前的状态。返回那条提交的 sha。 */
  const commitThenRewind = (): string => {
    seedTen()
    const base = git('rev-parse', 'HEAD').trim()
    write('f.txt', TEN.replace('line5', 'X'))
    git('add', '-A')
    git('commit', '-m', '把 line5 改成 X')
    const h = git('rev-parse', 'HEAD').trim()
    // 退回去,但**只退 HEAD 和索引**,工作区也一起干净 —— 于是那条改动只存在于历史里。
    git('reset', '--hard', base)
    return h
  }

  it('argv:只动工作区 —— 没有 --cached,也没有 --index', () => {
    expect(commitApplyArgv('forward')).toEqual(['apply', '--whitespace=nowarn', '-p1', '-'])
    expect(commitApplyArgv('reverse')).toEqual(['apply', '--whitespace=nowarn', '-p1', '--reverse', '-'])
  })

  it('★ a:把那条提交里的改动搬进工作区,而索引一个字节没动', async () => {
    const h = commitThenRewind()
    const d = await commitHunks(repo, h, 'f.txt')
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'forward'
    })
    expect(r.ok, r.error).toBe(true)
    expect(read('f.txt')).toBe(TEN.replace('line5', 'X'))
    expect(staged()).toBe('') // ← 只动工作区
    expect(unstaged()).toContain('+X')
  })

  it('★ v:把那条提交里的改动**反做**掉', async () => {
    const h = commitThenRewind()
    // 先让工作区处在"那条改动已经在里面"的状态。
    write('f.txt', TEN.replace('line5', 'X'))
    const d = await commitHunks(repo, h, 'f.txt')
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'reverse'
    })
    expect(r.ok, r.error).toBe(true)
    expect(read('f.txt')).toBe(TEN) // 又回到没改过的样子
    expect(staged()).toBe('')
  })

  // ★★ 贴不上去时**一个字节都不动**,而且那句话要说清是"和现在的代码对不上",
  //    不是"仓库坏了"。这是这条路最常见的失败,报错说错了人会反复按。
  it('★★ 贴不上去:整个失败,工作区一个字节没动,而且说清原因', async () => {
    const h = commitThenRewind()
    const d = await commitHunks(repo, h, 'f.txt')
    // 把补丁期待的那一段改掉 —— 于是它贴不上。
    write('f.txt', TEN.replace('line5', '完全不一样的东西').replace('line4', '也不一样'))
    const before = read('f.txt')
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'forward'
    })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('对不上')
    expect(read('f.txt')).toBe(before)
    expect(staged()).toBe('')
  })

  it('★ 退路:工作区脏着时留的是 stash 快照,而且那个 sha 真的能把原样找回来', async () => {
    const h = commitThenRewind()
    write('f.txt', TEN.replace('line20', '我没提交的东西'))
    const dirtyBody = read('f.txt')
    const d = await commitHunks(repo, h, 'f.txt')
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'forward'
    })
    expect(r.ok, r.error).toBe(true)
    expect(r.undoKind).toBe('stash')
    expect(git('show', `${r.undoSha}:f.txt`)).toBe(dirtyBody)
    // 两处改动都在:历史里那条 + 我自己没提交的那条。
    expect(read('f.txt')).toContain('X')
    expect(read('f.txt')).toContain('我没提交的东西')
  })

  it('★ 退路:工作区干净时不造 stash(造不出来),退路换成 HEAD 那一句', async () => {
    const h = commitThenRewind()
    const d = await commitHunks(repo, h, 'f.txt')
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'forward'
    })
    expect(r.ok, r.error).toBe(true)
    expect(r.undoKind).toBe('head')
    expect(r.undoSha).toBe(git('rev-parse', 'HEAD').trim())
  })

  it('凭据对不上就整个拒绝(比如上下文行数在这期间被调过)', async () => {
    const h = commitThenRewind()
    const wide = await commitHunks(repo, h, 'f.txt', undefined, 5)
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: wide.token, // -U5 的凭据
      direction: 'forward'
      // context 不给 ⇒ 按 3 重取 ⇒ 对不上
    })
    expect(r.ok).toBe(false)
    expect(r.stale).toBe(true)
    expect(read('f.txt')).toBe(TEN)
  })

  it('0 行上下文这一档同样拒绝,并指路', async () => {
    const h = commitThenRewind()
    const zero = await commitHunks(repo, h, 'f.txt', undefined, 0)
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: zero.token,
      context: 0,
      direction: 'forward'
    })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('按 +')
  })

  it('★ 只搬一块:同一条提交里改了两处时,另一处**不动**', async () => {
    seedTen()
    const base = git('rev-parse', 'HEAD').trim()
    write('f.txt', TEN.replace('line5', 'X').replace('line25', 'Y'))
    git('add', '-A')
    git('commit', '-m', '两处')
    const h = git('rev-parse', 'HEAD').trim()
    git('reset', '--hard', base)
    const d = await commitHunks(repo, h, 'f.txt')
    expect(d.hunks.length).toBe(2)
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'forward'
    })
    expect(r.ok, r.error).toBe(true)
    expect(read('f.txt')).toContain('X')
    expect(read('f.txt')).not.toContain('Y') // ← 第二块没跟着来
  })

  it('不是仓库 / sha 不合法:不抛,回一句能读的话', async () => {
    const h = commitThenRewind()
    const nodir = await applyFromCommit(null, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: 'x',
      direction: 'forward'
    })
    expect(nodir.ok).toBe(false)
    expect(nodir.error).toBeTruthy()
  })
})

// ── 「逐块看这一轮的 diff」:暂存(target:'index')与丢弃 ─────────────────────────
//
// 对比提交是 turn-snapshot.ts 拼的:父 = 这一轮开头的工作区,自己 = 结尾的工作区。这一组
// 走的是真快照,不是手搓的提交 —— 快照里的上下文行和索引里的不一样(人自己有没暂存的改动)
// 正是这条路特有的失败面。

describe('一轮的 diff:按块暂存 / 丢弃', () => {
  /** 拍开头 → 跑 `act` 模拟这一轮 → 拍结尾 → 拼对比提交。 */
  async function turn(act: () => void): Promise<string> {
    const a = await snapshotWorktree(repo)
    act()
    const b = await snapshotWorktree(repo)
    if (!a.ok || !b.ok) throw new Error('拍快照失败')
    const p = await turnPairCommit(repo, a.sha, b.sha)
    if (!p.ok) throw new Error(p.error)
    return p.hash
  }

  it('argv:暂存那一档只有 --cached', () => {
    expect(commitApplyArgv('forward', 'index')).toEqual(['apply', '--whitespace=nowarn', '-p1', '--cached', '-'])
    expect(commitApplyArgv('reverse', 'index')).toEqual(['apply', '--whitespace=nowarn', '-p1', '--cached', '--reverse', '-'])
  })

  it('★ 暂存一块:只进索引,另一块不跟着进,工作区一个字节没动;反向 = 撤销暂存', async () => {
    seedTen()
    const h = await turn(() => write('f.txt', twoSpots()))
    const d = await commitHunks(repo, h, 'f.txt')
    expect(d.hunks.length).toBe(2)
    const worktree = read('f.txt')
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'forward',
      target: 'index'
    })
    expect(r.ok, r.error).toBe(true)
    expect(r.undoSha).toBeUndefined() // 索引上不留备份
    expect(staged()).toContain('+MARK_A')
    expect(staged()).not.toContain('MARK_B')
    expect(unstaged()).toContain('+MARK_B')
    expect(unstaged()).not.toContain('MARK_A')
    expect(read('f.txt')).toBe(worktree)

    const back = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'reverse',
      target: 'index'
    })
    expect(back.ok, back.error).toBe(true)
    expect(staged()).toBe('')
    expect(read('f.txt')).toBe(worktree)
  })

  it('★ 同一块暂存两次:第二次贴不上,索引不动,话里说的是索引', async () => {
    seedTen()
    const h = await turn(() => write('f.txt', twoSpots()))
    const d = await commitHunks(repo, h, 'f.txt')
    const req = { hash: h, path: 'f.txt', selection: { hunks: [{ index: 0 }] }, token: d.token, direction: 'forward' as const, target: 'index' as const }
    expect((await applyFromCommit(repo, req)).ok).toBe(true)
    const before = staged()
    const again = await applyFromCommit(repo, req)
    expect(again.ok).toBe(false)
    expect(again.error).toContain('索引')
    expect(staged()).toBe(before)
  })

  it('★ 这一轮之前就有没暂存的改动:离得远的那块照样暂存得进去,那段旧改动不会被一起带进索引', async () => {
    seedTen()
    write('f.txt', TEN.replace('line2\n', 'BEFORE_TURN\n')) // 人自己的,没暂存
    const h = await turn(() => write('f.txt', read('f.txt').replace('line25\n', 'IN_TURN\n')))
    const d = await commitHunks(repo, h, 'f.txt')
    expect(d.hunks.length).toBe(1)
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'forward',
      target: 'index'
    })
    expect(r.ok, r.error).toBe(true)
    expect(staged()).toContain('+IN_TURN')
    expect(staged()).not.toContain('BEFORE_TURN')
  })

  it('★ 这一轮新建的文件:暂存 = 进索引;丢弃 = 从工作区删掉', async () => {
    seedTen()
    const h = await turn(() => write('n.txt', 'fresh\n'))
    const d = await commitHunks(repo, h, 'n.txt')
    const add = await applyFromCommit(repo, {
      hash: h,
      path: 'n.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'forward',
      target: 'index'
    })
    expect(add.ok, add.error).toBe(true)
    expect(git('diff', '--cached', '--name-status')).toBe('A\tn.txt\n')
    // 撤销暂存,再丢弃 —— 文件从工作区消失
    const unstage = await applyFromCommit(repo, {
      hash: h,
      path: 'n.txt',
      selection: { hunks: [{ index: 0 }] },
      token: d.token,
      direction: 'reverse',
      target: 'index'
    })
    expect(unstage.ok, unstage.error).toBe(true)
    // 不带 sourceIsBackup:magit 那条老规矩 —— 未跟踪文件造不出 stash,拒绝,一个字节不动。
    const req = { hash: h, path: 'n.txt', selection: { hunks: [{ index: 0 }] }, token: d.token, direction: 'reverse' as const }
    const refused = await applyFromCommit(repo, req)
    expect(refused.ok).toBe(false)
    expect(read('n.txt')).toBe('fresh\n')
    const drop = await applyFromCommit(repo, { ...req, sourceIsBackup: true })
    expect(drop.ok, drop.error).toBe(true)
    expect(git('status', '--porcelain')).toBe('')
    // 后悔了:照同一条提交 forward 一次就回来(文件这会儿不存在、也没跟踪 —— 老路径会去造 stash)
    const redo = await applyFromCommit(repo, { ...req, direction: 'forward', sourceIsBackup: true })
    expect(redo.ok, redo.error).toBe(true)
    expect(read('n.txt')).toBe('fresh\n')
  })

  it('★ 更早一轮新建、这一轮又改过的未跟踪文件:丢弃 + 撤销丢弃都走得通', async () => {
    seedTen()
    write('u.txt', TEN) // 早先一轮建的,一直没 add
    const h = await turn(() => write('u.txt', twoSpots()))
    const d = await commitHunks(repo, h, 'u.txt')
    const req = { hash: h, path: 'u.txt', selection: { hunks: [{ index: 0 }] }, token: d.token, sourceIsBackup: true }
    expect((await applyFromCommit(repo, { ...req, direction: 'reverse' })).ok).toBe(true)
    expect(read('u.txt')).not.toContain('MARK_A')
    expect(read('u.txt')).toContain('MARK_B')
    const undo = await applyFromCommit(repo, { ...req, direction: 'forward' })
    expect(undo.ok, undo.error).toBe(true)
    expect(read('u.txt')).toBe(twoSpots())
    // 对照:不带 sourceIsBackup 的撤销撞上 stash 那堵墙 —— 证明上面那条走的确实是新路
    expect((await applyFromCommit(repo, { ...req, direction: 'reverse' })).ok).toBe(true)
    const old = await applyFromCommit(repo, { ...req, direction: 'forward', sourceIsBackup: false })
    expect(old.ok).toBe(false)
  })

  it('★ 丢弃一块(工作区反做):另一块留着,索引不动', async () => {
    seedTen()
    const h = await turn(() => write('f.txt', twoSpots()))
    const d = await commitHunks(repo, h, 'f.txt')
    const r = await applyFromCommit(repo, {
      hash: h,
      path: 'f.txt',
      selection: { hunks: [{ index: 1 }] },
      token: d.token,
      direction: 'reverse'
    })
    expect(r.ok, r.error).toBe(true)
    expect(read('f.txt')).toContain('MARK_A')
    expect(read('f.txt')).not.toContain('MARK_B')
    expect(staged()).toBe('')
  })
})

// ── rangeHunks:两条 ref 之间 ───────────────────────────────────────────────
//
// 这一组真正要钉的是**两个点和三个点不是一回事**。它俩在"分支落后主干"的时候差很多,
// 而两条命令都成功、都打出一份看起来正常的 diff —— 没有下面那条对照,把 `...` 写成 `..`
// 是一个永远不会有人发现的错。
describe('rangeHunks · 两条 ref 之间', () => {
  /** main 和 topic 各改一处:topic 改第 2 行,main 改第 25 行。两边都不知道对方。 */
  function diverge(): void {
    seedTen()
    git('checkout', '-b', 'topic')
    write('f.txt', TEN.replace('line2\n', 'ONLY_TOPIC\n'))
    git('commit', '-am', 'topic 那一处')
    git('checkout', 'main')
    write('f.txt', TEN.replace('line25\n', 'ONLY_MAIN\n'))
    git('commit', '-am', 'main 那一处')
  }

  const bodyOf = (d: Awaited<ReturnType<typeof rangeHunks>>): string =>
    d.hunks.flatMap((h) => h.lines.map((l) => l.kind + l.text)).join('\n')

  it('★★ 两个点里混着主干那一处的**反向**,三个点里根本没有它', async () => {
    diverge()
    const two = await rangeHunks(repo, 'main', 'topic', false, 'f.txt')
    const three = await rangeHunks(repo, 'main', 'topic', true, 'f.txt')
    expect(two.ok, two.blockedWhy).toBe(true)
    expect(three.ok, three.blockedWhy).toBe(true)
    // 两个点:topic 相对 main 少了 main 那一处 ⇒ 它以 `-ONLY_MAIN` 的样子出现。
    expect(bodyOf(two)).toContain('-ONLY_MAIN')
    // 三个点:从共同祖先算起,main 那一处根本不在这一段里 —— 连提都不该提。
    expect(bodyOf(three)).not.toContain('ONLY_MAIN')
    // 两边都该有 topic 自己干的那一处,否则上面那条"没有 ONLY_MAIN"可能只是因为整份是空的。
    expect(bodyOf(two)).toContain('+ONLY_TOPIC')
    expect(bodyOf(three)).toContain('+ONLY_TOPIC')
  })

  it('★ side 是 commit ⇒ 不可 apply;而且哪怕开着忽略空白也不挂那条理由(一个位置只说一个原因)', async () => {
    diverge()
    const d = await rangeHunks(repo, 'main', 'topic', true, 'f.txt', undefined, 3, { ignoreWhitespace: 'all' })
    expect(d.side).toBe('commit')
    expect(d.applyBlockedWhy ?? '').toBe('')
  })

  it('★ 改名要两侧一起给 —— 只给新名字时 -M 配不成对,整份会变成"新增"', async () => {
    seedTen()
    git('checkout', '-b', 'topic')
    git('mv', 'f.txt', 'g.txt')
    write('g.txt', TEN.replace('line2\n', 'RENAMED_AND_EDITED\n'))
    git('commit', '-am', '改名兼改一行')
    const good = await rangeHunks(repo, 'main', 'topic', false, 'g.txt', 'f.txt')
    const bad = await rangeHunks(repo, 'main', 'topic', false, 'g.txt')
    const plusOf = (d: Awaited<ReturnType<typeof rangeHunks>>): number =>
      d.hunks.reduce((n, h) => n + h.lines.filter((l) => l.kind === '+').length, 0)
    // 给了原名:git 认出这是改名,只有那一行是新的。
    expect(plusOf(good)).toBe(1)
    // 没给:整份 30 行都算新增 —— 而它 `ok` 为真、`blocked` 为空,一个字都不报错。
    expect(plusOf(bad)).toBeGreaterThan(20)
  })

  it('两端里有一个解析不了:不抛,落进 blocked 并说得出原因', async () => {
    seedTen()
    const d = await rangeHunks(repo, 'main', 'no-such-branch', false, 'f.txt')
    expect(d.ok).toBe(false)
    expect(d.blocked).toBe('failed')
    expect(d.blockedWhy).toBeTruthy()
  })

  it('两条 ref 之间没差别:是"没有 hunk",不是 blocked', async () => {
    seedTen()
    git('branch', 'same')
    const d = await rangeHunks(repo, 'main', 'same', false, 'f.txt')
    expect(d.ok).toBe(true)
    expect(d.blocked).toBeUndefined()
    expect(d.hunks).toEqual([])
  })
})
