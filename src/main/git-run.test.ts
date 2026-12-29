import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { listGitProc, __resetGitProcForTest } from './git-proc-log'
import { execFile, execFileSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { hasHook, hookedTimeout, noEditEnv, run, HOOKED_TIMEOUT_MS, RUN_TIMEOUTS } from './git-run'

// 这一层不碰 electron 也不碰 projects,所以不用 mock 任何东西 —— 直接对着真仓库跑。

let repo = ''
const git = (...args: string[]): void => {
  execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
}
/** 装一个**会真的跑起来**的钩子(带执行位),body 自己给。 */
const installHook = (name: string, body: string): void => {
  const p = join(repo, '.git', 'hooks', name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`, 'utf8')
  chmodSync(p, 0o755)
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'selena-gitrun-'))
  git('init')
  git('checkout', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'a.txt'), 'one\n', 'utf8')
  git('add', 'a.txt')
  git('commit', '-m', 'init')
})
afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('run() 把 git 的三种「非成功」分开报', () => {
  // ★ `git diff --no-index` 在**有差异时退出码就是 1**,而那是未跟踪文件唯一的 diff 来源
  // (magit 的 Untracked 区靠它)。旧包装只留 `ok:!err`,于是"有改动"和"命令挂了"在调用方
  // 眼里一模一样 —— 那条路根本没法用。这条测试就是 `code` 必须暴露的全部理由。
  it('★ 退出码 1 不等于失败:diff --no-index 有差异时照样拿得到补丁正文', async () => {
    writeFileSync(join(repo, 'b.txt'), 'hello\n', 'utf8')
    const r = await run(['diff', '--no-index', '--', '/dev/null', 'b.txt'], { cwd: repo, class: 'read-fast' })
    expect(r.ok).toBe(false) // 退出码非 0
    expect(r.code).toBe(1) // …但它的含义是「有差异」
    expect(r.bufferOverflow).toBe(false)
    expect(r.timedOut).toBe(false)
    expect(r.stdout).toContain('+hello')
  })

  it('真正的失败:退出码给得出来,stderr 有话说', async () => {
    const r = await run(['rev-parse', '--verify', 'no-such-ref'], { cwd: repo, class: 'read-fast' })
    expect(r.ok).toBe(false)
    expect(r.code).toBeGreaterThan(0)
    expect(r.stderr).not.toBe('')
  })

  it('成功时 code 是 0、三个旗标都是假', async () => {
    const r = await run(['rev-parse', '--is-inside-work-tree'], { cwd: repo, class: 'read-fast' })
    expect([r.ok, r.code, r.timedOut, r.bufferOverflow]).toEqual([true, 0, false, false])
    expect(r.stdout.trim()).toBe('true')
    expect(r.argv).toEqual(['rev-parse', '--is-inside-work-tree']) // $ 那个面板直接显示它
  })

  // ★ ENOBUFS 在旧包装里长得和「命令失败」一模一样,而失败在 fileDiff 里的旧含义是
  // **未跟踪** —— 一个明明在 HEAD 里的大文件会被说成新文件。必须能单独认出来。
  it('★ 输出超出缓冲 → bufferOverflow,而不是退化成一次普通失败', async () => {
    const r = await run(['cat-file', '-p', 'HEAD'], { cwd: repo, class: 'read-fast', timeoutMs: 10_000 })
    expect(r.ok).toBe(true) // 先确认这条命令本身是好的
    // 把上限压到 1 字节:同一条命令这次必然撞缓冲
    const tiny = await run(['cat-file', '-p', 'HEAD'], { cwd: repo, class: 'read-fast', maxBuffer: 1 })
    expect(tiny.bufferOverflow).toBe(true)
    expect(tiny.timedOut).toBe(false) // 不许和超时混为一谈
  })

  it('撞墙钟 → timedOut,而且和「仓库拒绝了你」分得开', async () => {
    installHook('pre-commit', 'sleep 5')
    writeFileSync(join(repo, 'c.txt'), 'x\n', 'utf8')
    git('add', 'c.txt')
    const r = await run(['commit', '-m', 'slow'], { cwd: repo, class: 'write', timeoutMs: 600 })
    expect(r.timedOut).toBe(true)
    expect(r.ok).toBe(false)
    expect(r.bufferOverflow).toBe(false) // 三种非成功不许互相冒充
  })

  // 不写 stdin 的命令也必须自己走完 —— stdin 忘了 end() 的话,等着读输入的 git 会一直挂着,
  // 而那正是这一层拼命要避免的失效:不报错,只转圈。
  it('没给 stdin 的命令不会挂在等输入上', async () => {
    const r = await run(['hash-object', '--stdin'], { cwd: repo, class: 'read-fast', timeoutMs: 3000 })
    expect(r.timedOut).toBe(false)
    expect(r.ok).toBe(true)
  })

  it('stdin 喂得进去(apply / commit -F - 靠它)', async () => {
    const r = await run(['hash-object', '-w', '--stdin'], { cwd: repo, class: 'read-fast', stdin: 'hello magit\n' })
    expect(r.ok).toBe(true)
    const sha = r.stdout.trim()
    expect(sha).toMatch(/^[0-9a-f]{40}$/)
    expect(execFileSync('git', ['cat-file', '-p', sha], { cwd: repo, encoding: 'utf8' })).toBe('hello magit\n')
  })

  // ★★ 往**不读 stdin** 的命令里灌输入 ⇒ EPIPE。stdin 是个 Socket,漏了 'error' 监听就是
  // Unhandled 'error' event ⇒ **Selena 主进程当场退出**(不是这条 git 失败,是整个 app 没了)。
  //
  // 这不是假想题:同一段代码在 colima 执行节点上真死过 —— 真机探针的第一条 `git --version`
  // 打死了节点,后面 25 条判定全部 ECONNREFUSED。mac 上一直没发作只是竞态没赢:git 得先退出、
  // 把管道读端关掉,我们的写才会撞上。所以这里灌 1MB(远超管道缓冲,Linux 64KB / macOS 更小),
  // 让 git 一个字节都读不完就退出 —— **两个平台上都必然触发**,不靠运气。
  it('★ 给不读 stdin 的命令灌一大坨输入 ⇒ EPIPE 不许打死主进程', async () => {
    // ⚠️ 断言必须**自己**盯住 uncaughtException,不能靠"进程有没有死"来判 —— vitest 自己装了
    //    uncaughtException 兜底,漏掉这道闸时它只在报告末尾附一句 Unhandled Errors,用例照样
    //    显示绿的(2026-08-24 变异实测:摘掉监听后仍报「80 passed」,只有退出码是 1)。
    const seen: NodeJS.ErrnoException[] = []
    const onUncaught = (e: Error): void => void seen.push(e)
    process.on('uncaughtException', onUncaught)
    try {
      const r = await run(['--version'], { cwd: repo, class: 'read-fast', timeoutMs: 10_000, stdin: 'x'.repeat(1 << 20) })
      await new Promise((done) => setTimeout(done, 150)) // EPIPE 是下一个 tick 才冒出来的
      expect(seen.map((e) => e.code)).not.toContain('EPIPE')
      expect(r.ok).toBe(true)
      expect(r.stdout).toContain('git version')
      expect(r.timedOut).toBe(false)
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })
})

// ★★ 编辑器闸。这一段是**为这台机器写的**:用户是 emacs 用户,core.editor 是 emacsclient 之类,
// 而 `git commit`(不带 -m)/ `rebase --continue` / `merge` 都会去起它 —— 在 execFile 起的、
// 没有 tty 的子进程里那等于永远挂着,直到墙钟把它掐掉,留下一个做了一半的 .git 状态。
//
// ⚠️ 这种失效在装了"合适" EDITOR 的机器上**恰好不发作**,所以不能只靠碰运气的端到端用例。
describe('noEditEnv:git 绝不去起编辑器', () => {
  it('六格一个都不能少 —— 少一格就有一种起编辑器的路径', () => {
    const env = noEditEnv()
    // GIT_EDITOR 覆盖 core.editor,是强制的那一格
    expect(env['GIT_EDITOR']).toBe('true')
    // rebase -i 的 todo 走的是**另一个**变量,只设 GIT_EDITOR 挡不住它
    expect(env['GIT_SEQUENCE_EDITOR']).toBe('true')
    // 上面两条没设时 git 会退到这两个
    expect(env['EDITOR']).toBe('true')
    expect(env['VISUAL']).toBe('true')
    expect(env['GIT_PAGER']).toBe('cat')
    expect(env['PAGER']).toBe('cat')
    // merge 生成默认信息后不再叫编辑器出来确认
    expect(env['GIT_MERGE_AUTOEDIT']).toBe('no')
    // 语言那一格照旧钉死 —— classifyLocal 是按英文子串认的
    expect(env['LC_ALL']).toBe('C')
    expect(env['LANGUAGE']).toBe('')
  })

  // ★★ 只断言 env 等于只测了我们**以为**的那条链。真正要验的是「这套 env 确实被交给了
  // 那次 execFile,而且确实挡住了一个会阻塞的编辑器」。所以装一个真的会卡住的 core.editor。
  it('★★ 端到端反证:core.editor 是一个卡 60 秒的脚本,提交照样立刻完成', async () => {
    const stuck = join(repo, 'stuck-editor.sh')
    writeFileSync(stuck, '#!/bin/sh\nsleep 60\n', 'utf8')
    chmodSync(stuck, 0o755)
    execFileSync('git', ['config', 'core.editor', stuck], { cwd: repo, stdio: 'pipe' })
    writeFileSync(join(repo, 'e.txt'), 'x\n', 'utf8')
    git('add', 'e.txt')

    // 不带 -m:这正是 git 会去起 core.editor 的那条路。
    const r = await run(['commit', '-F', '-'], {
      cwd: repo,
      class: 'write',
      env: 'no-edit',
      stdin: 'from stdin, no editor\n',
      timeoutMs: 8000
    })
    expect(r.timedOut).toBe(false)
    expect(r.ok).toBe(true)
    expect(r.ms).toBeLessThan(8000) // 没在那个 sleep 上等过
    expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(
      'from stdin, no editor'
    )
  }, 30_000)

  // ★ 反证:证明「core.editor 会把 git 挂住」这件事**真的存在**,否则上面那条就是在挡一个
  // 不存在的威胁(而且会一直绿,永远发现不了)。
  //
  // ⚠️⚠️ 这一条**必须自己拼一个干净的 env,不能继承 process.env** —— 而理由本身就是这道闸
  // 存在的最好证据:跑测试的这个 shell 里**已经有 `GIT_EDITOR=true`**(2026-08-12 实测:
  // `env | grep GIT_EDITOR` → `GIT_EDITOR=true`,是外层工具设的)。继承它的话,git 压根不会去
  // 碰 core.editor,这条反证会「通过」得毫无意义。
  //
  // 这正是 noEditEnv 那段注释说的「在装了合适 EDITOR 的机器上恰好不发作」—— 连测试机自己
  // 都是那种机器。而**用户真实运行 Selena 时不是**:Electron 从 Finder 启动时继承的是 GUI
  // 环境,那里没有这一格;从终端启动时继承的是他 shell profile 里的 `EDITOR=emacsclient`。
  it('★ 反证:没有这道闸时,core.editor 真的会把 git 挂住', async () => {
    const stuck = join(repo, 'stuck-editor.sh')
    writeFileSync(stuck, '#!/bin/sh\nsleep 60\n', 'utf8')
    chmodSync(stuck, 0o755)
    execFileSync('git', ['config', 'core.editor', stuck], { cwd: repo, stdio: 'pipe' })
    writeFileSync(join(repo, 'f.txt'), 'x\n', 'utf8')
    git('add', 'f.txt')

    // 手工去掉那四格(不走 run,因为 run 的 env 是内部算的 —— 给它开一个测试后门反而会
    // 在生产 API 上留一个能关掉安全闸的口子)。
    const bare = { ...process.env }
    delete bare['GIT_EDITOR']
    delete bare['GIT_SEQUENCE_EDITOR']
    delete bare['EDITOR']
    delete bare['VISUAL']

    const t0 = Date.now()
    const timedOut = await new Promise<boolean>((res) => {
      execFile('git', ['commit'], { cwd: repo, timeout: 2500, env: bare }, (err) => {
        res(!!(err as NodeJS.ErrnoException & { killed?: boolean })?.killed)
      })
    })
    expect(timedOut).toBe(true) // 真的卡在那个 sleep 上了
    expect(Date.now() - t0).toBeGreaterThan(2000)
  }, 30_000)

  // ★ `sequenceEditor` 是那六格里**唯一**被允许顶掉的一格(`rebase -i` 要它,见
  //   git-seq-editor.ts)。这条钉两件事:顶得掉,而且**只顶那一格** —— 顺手把 GIT_EDITOR
  //   一起放开的话,一次 `rebase --continue` 就会挂在 emacsclient 上,而那时仓库已经在
  //   中间态里了。
  it('★ sequenceEditor 顶掉 GIT_SEQUENCE_EDITOR,其余五格原样还在', async () => {
    // core.editor 卡 60 秒:它要是被起了,这条测试会撞墙钟而不是通过。
    const stuck = join(repo, 'stuck-editor.sh')
    writeFileSync(stuck, '#!/bin/sh\nsleep 60\n', 'utf8')
    chmodSync(stuck, 0o755)
    execFileSync('git', ['config', 'core.editor', stuck], { cwd: repo, stdio: 'pipe' })
    writeFileSync(join(repo, 'g.txt'), 'x\n', 'utf8')
    git('add', 'g.txt')
    git('commit', '-m', 'g')

    const seen = join(repo, 'seq-editor-saw.txt')
    const probe = join(repo, 'probe.cjs')
    writeFileSync(probe, `require('fs').writeFileSync(${JSON.stringify(seen)}, process.argv[2])`, 'utf8')

    const r = await run(['rebase', '-i', 'HEAD~1'], {
      cwd: repo,
      class: 'write',
      env: 'no-edit',
      sequenceEditor: `'${process.execPath}' '${probe}'`
    })
    expect(r.ok).toBe(true)
    // 我们那个 editor 真的被 git 起了,而且收到的是 todo 文件的路径。
    expect(existsSync(seen)).toBe(true)
    expect(readFileSync(seen, 'utf8')).toContain('git-rebase-todo')
  }, 30_000)

  // ★ 反证:不给这一格时走的是 `true`(什么都不改就退出)—— 于是**同一条命令一路跑完**。
  //   这条红了说明上面那条其实什么都没证明(git 本来就会起那个 probe)。
  it('★ 反证:不给 sequenceEditor 时,那个 probe 根本不会被起', async () => {
    writeFileSync(join(repo, 'h.txt'), 'x\n', 'utf8')
    git('add', 'h.txt')
    git('commit', '-m', 'h')
    const seen = join(repo, 'seq-editor-saw2.txt')
    const probe = join(repo, 'probe2.cjs')
    writeFileSync(probe, `require('fs').writeFileSync(${JSON.stringify(seen)}, 'x')`, 'utf8')
    const r = await run(['rebase', '-i', 'HEAD~1'], { cwd: repo, class: 'write', env: 'no-edit' })
    expect(r.ok).toBe(true)
    expect(existsSync(seen)).toBe(false)
  }, 30_000)
})

// 这一层有一批「拿失败当判据」的探测(没有上游 / 仓库还没提交 / 文件未跟踪),它们在正常
// 使用中**每次刷新都会失败一遍**。它们必须进 `$`(那是"真正跑过的"),但绝不能上 log-bus 那条
// 桥 —— 否则一个没有上游的分支会让每次 fs-watch tick 都往全应用唯一"重启后还查得到"的
// 诊断流里打一条 warn。
describe('expectFailure:预期内的失败不占 log-bus', () => {
  beforeEach(() => __resetGitProcForTest())

  it('★ 标了 probe 的失败:进 $,但不上桥', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const r = await run(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], {
        cwd: repo,
        class: 'read-fast',
        expectFailure: true
      })
      expect(r.ok).toBe(false) // 这个仓库没有上游,确实失败了
      expect(warn).not.toHaveBeenCalled() // …但没有污染 log-bus
      // 而 `$` 里照样看得到 —— 它的语义是"真正跑过的",不是"我们认为值得给你看的"
      const seen = listGitProc().entries.some((e) => e.argv.includes('--left-right'))
      expect(seen).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('没标的失败照旧上桥', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await run(['rev-parse', '--verify', 'definitely-no-such-ref'], { cwd: repo, class: 'read-fast' })
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

// magit 的裸键让人连按十次 `s`,同时 fs-watch 每 300ms 刷新,同时 AI 在改文件,而用户自己
// 还可能在终端或 emacs magit 里操作同一个仓库 —— index.lock 竞争在这套界面下不是理论问题。
describe('index.lock 竞争', () => {
  it('★ 并发 20 条写操作,零 index.lock 失败', async () => {
    const rs = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        writeFileSync(join(repo, `f${i}.txt`), `${i}\n`, 'utf8')
        return run(['add', '--', `f${i}.txt`], { cwd: repo, class: 'write', env: 'no-edit' })
      })
    )
    expect(rs.every((r) => r.ok)).toBe(true)
    expect(rs.some((r) => r.stderr.includes('index.lock'))).toBe(false)
    // 20 个文件确实都进索引了(不是"都成功了但什么也没做")
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' })
    expect(staged.trim().split('\n')).toHaveLength(20)
  }, 60_000)

  // ★ 加锁失败的含义是「什么都没发生」,所以重试永远安全。但**三次之后要如实报**,
  // 而且**绝不自动删那把锁** —— 删掉别人正在用的锁会直接损坏索引。
  it('★ 锁一直在:如实失败,而且没有偷偷删掉它', async () => {
    const lock = join(repo, '.git', 'index.lock')
    writeFileSync(lock, '', 'utf8')
    try {
      writeFileSync(join(repo, 'x.txt'), 'x\n', 'utf8')
      const r = await run(['add', '--', 'x.txt'], { cwd: repo, class: 'write', env: 'no-edit' })
      expect(r.ok).toBe(false)
      expect(r.stderr.toLowerCase()).toContain('index.lock')
      expect(existsSync(lock)).toBe(true) // 那把锁**还在**
    } finally {
      rmSync(lock, { force: true })
    }
  }, 30_000)

  it('只读命令带 --no-optional-locks 时,即使有锁也读得动', async () => {
    const lock = join(repo, '.git', 'index.lock')
    writeFileSync(lock, '', 'utf8')
    try {
      const r = await run(['--no-optional-locks', 'status', '--porcelain=v2'], { cwd: repo, class: 'read-fast' })
      expect(r.ok).toBe(true)
    } finally {
      rmSync(lock, { force: true })
    }
  })
})

describe('钩子探测与墙钟分档', () => {
  it('没装钩子 → 用该档的基线上限', async () => {
    expect(await hasHook(repo, 'pre-commit')).toBe(false)
    expect(await hookedTimeout('write', repo, ['pre-commit', 'commit-msg'])).toBe(RUN_TIMEOUTS.write)
    expect(await hookedTimeout('net', repo, ['pre-push'])).toBe(RUN_TIMEOUTS.net)
  })

  it('装了其中任一个就放宽 —— 判据是「或」不是「与」', async () => {
    installHook('commit-msg', 'exit 0')
    expect(await hasHook(repo, 'pre-commit')).toBe(false)
    expect(await hasHook(repo, 'commit-msg')).toBe(true)
    expect(await hookedTimeout('write', repo, ['pre-commit', 'commit-msg'])).toBe(HOOKED_TIMEOUT_MS)
  })

  // ★ 钩子名由调用方**显式**给。按 class 一律探的话,`git add`(一个钩子都不跑)也会被放宽到
  // 五分钟 —— 那时一个卡住的暂存会让面板对着转五分钟,和挂住没有区别。
  it('★ 不给钩子名就是基线 —— 不跑钩子的命令不许蹭那个放宽', async () => {
    installHook('pre-commit', 'exit 0')
    expect(await hookedTimeout('write', repo, [])).toBe(RUN_TIMEOUTS.write)
    expect(await hookedTimeout('write', repo)).toBe(RUN_TIMEOUTS.write)
  })

  it('没有执行位的钩子不算 —— git 自己也会跳过它', async () => {
    const p = join(repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(p, 0o644)
    expect(await hasHook(repo, 'pre-commit')).toBe(false)
  })

  // ★★ 这一条就是 2026-08-12 修掉的那个缺陷本身的守卫。
  //
  // 在这之前**所有**本地命令共用 10s(git-ipc 的 `git()`),而 `PRE_PUSH_TIMEOUT_MS` 那条教训
  // ——「墙钟里包着本地钩子」—— 在 commit 上一字不差地成立:本仓自己的 pre-commit 要跑近百秒。
  // 后果比推送那次更重:被信号掐在写索引中途会留下 .git/index.lock,之后**每一条写操作永久失败**。
  //
  // ⚠️ 这条必须**真的跑一遍**,不能只断言 hookedTimeout 返回了 300000 —— 那只测了我们**以为**
  // 的那条链,而真正要验的是「算出来的这个上限确实被交给了那次 execFile」。
  //
  // ⚠️ 它验的**只是**「不再是 read-fast 那 10 秒」:`sleep 12` 跨过了 10s 却没跨过 write 的 30s
  // 基线,所以就算钩子探测整个失效,这条也会绿。「探到钩子就放宽到五分钟」由上面那条纯
  // hookedTimeout 用例守 —— 拆成两条是因为真跑一次 30s+ 的提交要把整个测试套拖慢半分钟,
  // 而那一段等待验不出任何这两条合起来验不到的东西。**别把这条的名字写成"钩子放宽生效"。**
  it('★★ 慢 pre-commit 钩子:提交不再被 read-fast 的 10 秒掐掉,而且不留下 index.lock', async () => {
    installHook('pre-commit', 'sleep 12')
    writeFileSync(join(repo, 'slow.txt'), 'x\n', 'utf8')
    git('add', 'slow.txt')
    const r = await run(['commit', '-m', 'behind a slow hook'], {
      cwd: repo,
      class: 'write',
      timeoutMs: await hookedTimeout('write', repo, ['pre-commit', 'commit-msg'])
    })
    expect(r.timedOut).toBe(false)
    expect(r.ok).toBe(true)
    expect(r.ms).toBeGreaterThan(11_000) // 钩子确实跑满了 —— 否则这条测试是假绿
    // 提交真的落地了,而且没留下那把会让后续写操作永久失败的锁
    expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(
      'behind a slow hook'
    )
    expect(existsSync(join(repo, '.git', 'index.lock'))).toBe(false)
  }, 40_000)

  it('core.hooksPath 改过的仓库照样探到(直接拼 .git/hooks 会漏)', async () => {
    execFileSync('git', ['config', 'core.hooksPath', '.myhooks'], { cwd: repo, stdio: 'pipe' })
    mkdirSync(join(repo, '.myhooks'), { recursive: true })
    const p = join(repo, '.myhooks', 'pre-commit')
    writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(p, 0o755)
    expect(await hasHook(repo, 'pre-commit')).toBe(true)
  })
})
