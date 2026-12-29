import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ensureSeqEditor, SEQ_EDITOR_JS, seqEditorCommand, seqEditorPath, shQuote } from './git-seq-editor'

// 这一份守的是「`r i` 到底停不停得下来」。它的失效**不报错**:sequence editor 没插上那行
// `break`,rebase 就一路跑到底 —— 屏幕上看到的是"变基成功",而人以为自己马上要去编排的那份
// todo 根本没出现过,历史已经按原顺序重写完了。
//
// 所以这里全程用**真东西**:真的把 SEQ_EDITOR_JS 写出去、真的用 node 跑它、最后真的起一次
// `git rebase -i`。断言"字符串里有 break"那种测法在这条路上等于没测。

let dir = ''
/** 脚本落在哪儿。测里把 userData 换成一个临时目录。 */
const script = (): string => seqEditorPath(dir)

/** 跑一次脚本(就是 git 会做的事:把 todo 的路径当唯一参数丢过去)。 */
const runEditor = (todo: string): { status: number | null; stderr: string } => {
  const r = spawnSync(process.execPath, [script(), todo], { encoding: 'utf8' })
  return { status: r.status, stderr: r.stderr }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'selena-seqed-'))
  expect(ensureSeqEditor(dir)).toBe(script())
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

describe('ensureSeqEditor', () => {
  it('写出去的就是 SEQ_EDITOR_JS 本身,路径在 userData/git/ 下', () => {
    expect(readFileSync(script(), 'utf8')).toBe(SEQ_EDITOR_JS)
    expect(script()).toBe(join(dir, 'git', 'seq-editor.cjs'))
  })

  // ★ 不做"存在就跳过":升级之后盘上那份是旧的,而这份脚本的错误形态是"rebase 没停下来",
  //   也就是一次静默的历史改写。几百字节的写盘换掉这种可能。
  it('★ 每次都重写 —— 盘上被人改过也会被顶回来', () => {
    writeFileSync(script(), '// 手改的\n')
    expect(ensureSeqEditor(dir)).toBe(script())
    expect(readFileSync(script(), 'utf8')).toBe(SEQ_EDITOR_JS)
  })

  it('写不动时回 null(调用方据此拒绝起这一趟,而不是起一次不会停的 rebase)', () => {
    // userData 指到一个**文件**上 ⇒ mkdir 必然失败。
    const f = join(dir, 'not-a-dir')
    writeFileSync(f, 'x')
    expect(ensureSeqEditor(f)).toBeNull()
  })
})

describe('脚本本体(真的用 node 跑)', () => {
  const todo = (): string => join(dir, 'git-rebase-todo')
  const put = (text: string): void => writeFileSync(todo(), text, 'utf8')
  const read = (): string => readFileSync(todo(), 'utf8')

  it('在第一条指令前插一行 break', () => {
    put(`pick ${A} 一\npick ${B} 二\n`)
    expect(runEditor(todo()).status).toBe(0)
    expect(read()).toBe(`break\npick ${A} 一\npick ${B} 二\n`)
  })

  // ★ git 生成的 todo **前面没有注释**、后面才有;但 `--edit-todo` 之后的、以及别的 git 版本
  //   的形状不保证。插到文件最前面而不是第一条指令前的话,`break` 会落在注释块里 —— git 照样
  //   把它当指令(它只跳过 `#` 开头的行),所以这一条其实是"顺序对不对",不是"能不能跑"。
  it('★ 前面有注释和空行时,插在第一条指令前而不是文件最前面', () => {
    put(`# 这是帮助文本\n\npick ${A} 一\n`)
    expect(runEditor(todo()).status).toBe(0)
    expect(read()).toBe(`# 这是帮助文本\n\nbreak\npick ${A} 一\n`)
  })

  // ★ 没有可排的东西时插了 break,rebase 会停在一次什么都不做的编排上 —— 而人按 `r i`
  //   的预期是"没东西可排就直接结束"。
  it('★ todo 是 noop(没有可排的东西)→ 一个字都不改', () => {
    put('noop\n')
    expect(runEditor(todo()).status).toBe(0)
    expect(read()).toBe('noop\n')
  })

  it('原样保留别的指令 —— 我们只加一行,不重写这份文件', () => {
    put(`pick ${A} 一\nexec make test\nfixup ${B} 二\n`)
    expect(runEditor(todo()).status).toBe(0)
    expect(read()).toBe(`break\npick ${A} 一\nexec make test\nfixup ${B} 二\n`)
  })

  // ★ 退出码非 0 时 git 会放弃整次 rebase。这正是我们要的:**大声失败**比"跑完一次没停下的
  //   rebase"好得多 —— 后者当场改写历史,而屏幕上写着"成功"。
  it('★ 没给路径 → 退 2', () => {
    const r = spawnSync(process.execPath, [script()], { encoding: 'utf8' })
    expect(r.status).toBe(2)
  })

  it('★ 路径读不到 → 退 1,并说出原因', () => {
    const r = runEditor(join(dir, '并不存在'))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('selena')
  })

  it('不留下临时文件(tmp + rename 那一步)', () => {
    put(`pick ${A} 一\n`)
    runEditor(todo())
    expect(existsSync(`${todo()}.selena-tmp`)).toBe(false)
  })
})

describe('shQuote / seqEditorCommand', () => {
  it('空格、单引号、`$`、中文都包得住', () => {
    for (const s of ["/Applications/My App.app/x", "/it's/here", '/a $HOME b', '/用户/文档/x']) {
      // 让 sh 自己说它收到了什么 —— 断言"引号拼得对不对"没有意义,能不能原样到达才有。
      const out = execFileSync('/bin/sh', ['-c', `printf %s ${shQuote(s)}`], { encoding: 'utf8' })
      expect(out).toBe(s)
    }
  })

  /**
   * ★ git 是这样起 editor 的(run-command.c 的 prepare_shell_cmd):字符串里有元字符就
   *   `sh -c "<它> \"$@\"" <它> <文件>`。这里照抄那个形状,钉的是**整条命令**在 shell 里
   *   解开之后,argv 恰好是 [脚本, todo 路径] —— 而且 ELECTRON_RUN_AS_NODE 那个前缀
   *   只作用在这一个进程上。
   */
  it('★ 照 git 的 `sh -c "<cmd> \\"$@\\""` 形状跑一遍,参数原样到达', () => {
    const probe = join(dir, 'probe.cjs')
    writeFileSync(probe, 'process.stdout.write(JSON.stringify([process.argv[2], process.env.ELECTRON_RUN_AS_NODE]))')
    const cmd = seqEditorCommand(process.execPath, probe)
    const todoPath = join(dir, "todo with space and ' quote")
    const out = execFileSync('/bin/sh', ['-c', `${cmd} "$@"`, cmd, todoPath], { encoding: 'utf8' })
    expect(JSON.parse(out)).toEqual([todoPath, '1'])
  })
})

// ── 端到端:真的起一次 `git rebase -i` ─────────────────────────────────────────
//
// 上面每一条都可能全绿而这一条红 —— 中间隔着 git 自己的行为(它认不认 `break`、退出码是几、
// 停下来之后 todo 文件里还剩什么)。那些只能问 git。

describe('★★ 端到端:真 git 的 rebase -i 停在 todo 上', () => {
  let repo = ''
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true', LC_ALL: 'C' } })

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'selena-seqed-repo-'))
    execFileSync('git', ['init', '-q', '.'], { cwd: repo })
    git('config', 'user.email', 'a@b.c')
    git('config', 'user.name', 't')
    for (const n of ['一', '二', '三']) {
      writeFileSync(join(repo, `${n}.txt`), n)
      git('add', '.')
      git('commit', '-qm', `提交${n}`)
    }
  })
  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  const rebase = (...args: string[]): void => {
    execFileSync('git', ['rebase', '-i', '--autostash', ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_EDITOR: 'true', LC_ALL: 'C', GIT_SEQUENCE_EDITOR: seqEditorCommand(process.execPath, script()) }
    })
  }
  const subjects = (): string[] => git('log', '--format=%s', '-3').trim().split('\n')

  it('★★ 停住了 —— 一条 pick 都没跑,剩下的 todo 原样等着', () => {
    rebase('HEAD~2')
    // 仍在 rebase 中间态里 ⇒ readSequencer 会把它读成「进行中」那一段。
    const todo = readFileSync(join(repo, '.git', 'rebase-merge', 'git-rebase-todo'), 'utf8')
    expect(todo).toContain('提交二')
    expect(todo).toContain('提交三')
    // `break` 已经被执行掉了,不会重复出现在剩下的 todo 里(否则 --continue 会再停一次)。
    expect(todo).not.toContain('break')
    // 还没动过历史:HEAD 停在起点上。
    expect(git('log', '--format=%s', '-1').trim()).toBe('提交一')
  })

  // ★ 这一条把整条路走完:停下来 → 我们改 todo(换顺序)→ continue → 顺序真的变了。
  //   前面那条只证明"停住了",而用户要的是"停住之后排的东西真的生效"。
  it('★★ 停下来之后改 todo 换顺序,--continue 真的按新顺序重放', () => {
    rebase('HEAD~2')
    const path = join(repo, '.git', 'rebase-merge', 'git-rebase-todo')
    const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'))
    expect(lines).toHaveLength(2)
    writeFileSync(path, `${lines[1]}\n${lines[0]}\n`)
    git('rebase', '--continue')
    expect(subjects()).toEqual(['提交二', '提交三', '提交一'])
  })

  // ★ 根提交没有父,`<它>^` 解析不出来 —— 主进程那边为此退到 `--root`。这条钉的是
  //   `--root` 那条路上 break 照样插得进去(它生成的 todo 形状和普通那次不一样)。
  it('★ --root:整段历史都进 todo,照样停住', () => {
    rebase('--root')
    const todo = readFileSync(join(repo, '.git', 'rebase-merge', 'git-rebase-todo'), 'utf8')
    for (const n of ['提交一', '提交二', '提交三']) expect(todo).toContain(n)
  })

  // ★ 反证:没有这个 editor(用 no-edit 档里的 `true`)时,同一条命令**一路跑完**。
  //   不放这条的话,上面那些绿灯可能只是因为 git 本来就会停 —— 而它不会。
  it('★ 反证:GIT_SEQUENCE_EDITOR=true 时同一条命令一路跑完,根本不停', () => {
    execFileSync('git', ['rebase', '-i', '--autostash', 'HEAD~2'], {
      cwd: repo,
      env: { ...process.env, GIT_EDITOR: 'true', LC_ALL: 'C', GIT_SEQUENCE_EDITOR: 'true' }
    })
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false)
    expect(subjects()).toEqual(['提交三', '提交二', '提交一'])
  })
})
