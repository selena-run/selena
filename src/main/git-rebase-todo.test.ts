import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parseTodoFile, writeRebaseTodo } from './git-rebase-todo'

// 这一份守的是**唯一一处我们直接写 git 自己状态文件**的地方。写错的后果不是报错,
// 是「`--continue` 之后跑的顺序和你看到的不一样」—— 而那时已经在改历史了。

let dir = ''
const todoPath = (): string => join(dir, 'rebase-merge', 'git-rebase-todo')
const put = (text: string): void => writeFileSync(todoPath(), text, 'utf8')
const read = (): string => readFileSync(todoPath(), 'utf8')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'selena-todo-'))
  mkdirSync(join(dir, 'rebase-merge'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)

describe('parseTodoFile', () => {
  it('认全写,也认单字母简写(终端里编辑过的 todo 全是简写)', () => {
    const { items, unsupported } = parseTodoFile(`pick ${A} 一\nf ${B} 二\nd ${C} 三\n`)
    expect(unsupported).toEqual([])
    expect(items.map((i) => i.cmd)).toEqual(['pick', 'fixup', 'drop'])
  })

  it('注释与空行跳过', () => {
    const { items } = parseTodoFile(`# 这是帮助文本\n\npick ${A} 一\n#\n`)
    expect(items).toHaveLength(1)
  })

  // ★ `exec` 会**原样丢给 shell 跑**。它必须被认成"不支持",而不是被当成一条普通指令
  //   混进列表 —— 混进去之后重写文件时我们会把它原样写回,等于替一个我们不理解的东西背书。
  it('★ exec / label / merge / reset / break 一律算不支持', () => {
    for (const line of ['exec echo hi', 'label onto', 'merge -C abc branch', 'reset onto', 'break']) {
      const { unsupported } = parseTodoFile(`pick ${A} 一\n${line}\n`)
      expect(unsupported, line).toContain(line)
    }
  })
})

describe('writeRebaseTodo', () => {
  it('重排:顺序按新列表写回,标题原样带着', async () => {
    put(`pick ${A} 一\npick ${B} 二\npick ${C} 三\n`)
    const r = await writeRebaseTodo(dir, [
      { oid: C, cmd: 'pick' },
      { oid: A, cmd: 'pick' },
      { oid: B, cmd: 'pick' }
    ])
    expect(r.ok).toBe(true)
    expect(read()).toBe(`pick ${C} 三\npick ${A} 一\npick ${B} 二\n`)
  })

  it('改动作:写全写形式', async () => {
    put(`pick ${A} 一\npick ${B} 二\n`)
    await writeRebaseTodo(dir, [
      { oid: A, cmd: 'reword' },
      { oid: B, cmd: 'fixup' }
    ])
    expect(read()).toBe(`reword ${A} 一\nfixup ${B} 二\n`)
  })

  it('drop 就是把那一行去掉(不写 `drop <oid>`)', async () => {
    put(`pick ${A} 一\npick ${B} 二\n`)
    await writeRebaseTodo(dir, [
      { oid: A, cmd: 'drop' },
      { oid: B, cmd: 'pick' }
    ])
    expect(read()).toBe(`pick ${B} 二\n`)
  })

  // ★ 这是这一层最重要的闸:渲染层**造不出新行**。没有它的话,一个坏掉的(或被注入的)
  //   渲染层可以往 todo 里塞任何东西 —— 而 todo 里的 `exec` 是直接跑 shell 的。
  it('★ oid 必须是现有 todo 里已经有的 —— 造不出新行', async () => {
    put(`pick ${A} 一\n`)
    const r = await writeRebaseTodo(dir, [{ oid: B, cmd: 'pick' }])
    expect(r.ok).toBe(false)
    expect(r.error).toContain('todo 里没有这条提交')
    expect(read()).toBe(`pick ${A} 一\n`) // 一个字节都没动
  })

  it('★ 现有 todo 里有 exec 之类时,整个拒绝编辑并说出是哪一条', async () => {
    put(`pick ${A} 一\nexec rm -rf /tmp/whatever\n`)
    const r = await writeRebaseTodo(dir, [{ oid: A, cmd: 'reword' }])
    expect(r.ok).toBe(false)
    expect(r.error).toContain('exec rm -rf')
    expect(read()).toContain('exec rm -rf') // 没动
  })

  it('同一条出现两次 → 拒', async () => {
    put(`pick ${A} 一\npick ${B} 二\n`)
    const r = await writeRebaseTodo(dir, [
      { oid: A, cmd: 'pick' },
      { oid: A, cmd: 'pick' }
    ])
    expect(r.ok).toBe(false)
    expect(r.error).toContain('两次')
  })

  it('把剩下的全 drop 掉 → 拒,并指路到「放弃」', async () => {
    put(`pick ${A} 一\n`)
    const r = await writeRebaseTodo(dir, [{ oid: A, cmd: 'drop' }])
    expect(r.ok).toBe(false)
    expect(r.error).toContain('放弃')
    expect(read()).toBe(`pick ${A} 一\n`)
  })

  it('空列表 → 拒', async () => {
    put(`pick ${A} 一\n`)
    expect((await writeRebaseTodo(dir, [])).ok).toBe(false)
  })

  it('没有正在进行的 rebase → 拒,不抛', async () => {
    rmSync(join(dir, 'rebase-merge'), { recursive: true, force: true })
    const r = await writeRebaseTodo(dir, [{ oid: A, cmd: 'pick' }])
    expect(r.ok).toBe(false)
    expect(r.kind).toBe('nothing-to-do')
  })

  // ⚠️ 末尾换行不能省:git 按行读,最后一行没换行时某些版本会漏掉它 —— 最后一条提交
  //    凭空消失,而且不报错。
  it('★ 末尾一定有换行', async () => {
    put(`pick ${A} 一\n`)
    await writeRebaseTodo(dir, [{ oid: A, cmd: 'pick' }])
    expect(read().endsWith('\n')).toBe(true)
  })
})

// ── 端到端:真的跑一次 rebase,改完 todo 再 --continue ────────────────────────
//
// 上面那些钉的是文件内容;这一段钉的是**git 真的照它执行了**。两者缺一不可 ——
// 文件写对了但 git 不认(比如写进了错的目录、或者少了末尾换行)是完全可能的。

// ⚠️ **别用 sed 当 GIT_SEQUENCE_EDITOR**(2026-09-03 在 linux 上栽过):原来这里写的是
//    `sed -i '' '1s/^pick/edit/'` —— 那是 **BSD sed** 的写法(`-i` 要一个单独的备份后缀参数,
//    空串表示不备份)。GNU sed 的 `-i` 不吃后缀,`''` 就被当成**文件名**,于是
//    `sed: can't read 1s/^pick/edit/: No such file or directory`,git 报
//    "There was a problem with the editor",整条用例红,而且报文完全不指向 sed 方言。
//    在 mac 上一直是绿的,所以这个坑能藏很久。
//
//    修法不是给 sed 分平台传参,而是**根本不碰 sed** —— 用当前这个 node 自己改。git 把
//    editor 交给 `sh -c "<editor> <todo 路径>"`,所以 `node -e <脚本>` 后面会自动跟上文件路径,
//    在 `node -e` 里它就是 `process.argv[1]`。两段都过 JSON.stringify,shell 引号不用自己操心。
const EDIT_FIRST_LINE = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
  "const fs=require('fs');const f=process.argv[1];fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace(/^pick/m,'edit'))"
)}`

describe('端到端:改完 todo,git 真的照新顺序走', () => {
  let repo = ''
  const git = (...a: string[]): string =>
    execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'selena-todo-e2e-'))
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 't@e.com')
    git('config', 'user.name', 'T')
    git('config', 'commit.gpgsign', 'false')
    for (const n of ['c1', 'c2', 'c3', 'c4']) {
      writeFileSync(join(repo, `${n}.txt`), n, 'utf8')
      git('add', '-A')
      git('commit', '-qm', n)
    }
  })
  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  it('★ 把剩下那条改成 drop,--continue 之后它真的没了', async () => {
    // 停在 c2 上(edit),剩下 c3 / c4 在 todo 里。
    execFileSync('git', ['rebase', '-i', 'HEAD~3'], {
      cwd: repo,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_SEQUENCE_EDITOR: EDIT_FIRST_LINE }
    })
    const gitDir = join(repo, '.git')
    const { items } = parseTodoFile(readFileSync(join(gitDir, 'rebase-merge', 'git-rebase-todo'), 'utf8'))
    expect(items).toHaveLength(2) // c3 / c4

    const r = await writeRebaseTodo(gitDir, [
      { oid: items[0].oid, cmd: 'drop' },
      { oid: items[1].oid, cmd: 'pick' }
    ])
    expect(r.ok).toBe(true)

    execFileSync('git', ['rebase', '--continue'], {
      cwd: repo,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_EDITOR: 'true' }
    })
    const subjects = git('log', '--format=%s').trim().split('\n')
    expect(subjects).not.toContain('c3')
    expect(subjects).toContain('c4')
    expect(subjects).toContain('c2')
  })
})
