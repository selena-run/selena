// 工具条按钮的**默认**那条路:在执行节点(VM)里跑。这里钉的全是**拼字符串**的部分 ——
// 真起进程那一半归 e2e/colima 的探针(它有一台真 VM)。
//
// 为什么拼字符串值得一整个测试文件:这条路上没有任何"跑之前先校验一下"的机会。命令行拼错
// 的症状是 pty 里一行 `bash: -c: line 1: unexpected EOF`(引用少一层)、或者更糟 ——
// 在 `$HOME` 里跑了一条 `make build`(`cd` 那行被吃掉了)。两种都长得跟"命令自己有 bug"
// 一模一样。所以每一条不变式都得有一条测试压着。

import { describe, it, expect, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'

// node-run 顶层 import harness-store + colima-node,两条都会 import electron。纯函数不碰
// app,但 import 阶段要有(同 colima-node.test.ts 那段注释)。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/repo' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

/** 引擎表。用例往里塞;`nodeRunTargetFor` 是唯一读它的地方。 */
const { records } = vi.hoisted(() => ({ records: new Map<string, unknown>() }))
vi.mock('../harness-store', () => ({ harnessRecord: (id: string) => records.get(id) }))

const { buildNodeRunScript, buildNodeRunCommand, buildNodeShellCommand, nodeRunTargetFor, nodeRunLauncherCwd } =
  await import('./node-run')
const { colimaSshConfig } = await import('./colima-node')
const { shQuote } = await import('../tree-migrate')

const TARGET = {
  id: 'vm-a',
  vmKey: 'colima:default',
  sshConfig: '/Users/me/.colima/_lima/colima/ssh.config',
  host: 'lima-colima',
  localPort: 8790,
  forwardAgent: false,
  sshConfigLines: [] as string[]
}

// ── 远端那段脚本 ──────────────────────────────────────────────────────────────

describe('远端脚本', () => {
  it('三件事按固定顺序:补 PATH → cd → 用户命令(在最后一行)', () => {
    const s = buildNodeRunScript({ dir: '/home/dev/work/selena', exec: 'make build' })
    expect(s.split('\n')).toEqual(['export PATH="$HOME"/node/bin:"$PATH"', "cd '/home/dev/work/selena' || exit 1", 'make build'])
  })

  // ★ PATH 那行必须**在最前**。VM 里的 node 装在 `$HOME/node/bin`,而 `bash -l` 只读第一个
  //   存在的 login rc —— 那台 VM 上只要有人建过 `~/.bash_profile`,装机脚本写进 `~/.profile`
  //   的那行 PATH 就整份被跳过,`npm run build` 当场 command not found。
  it('★ PATH 那行补的是 $HOME/node/bin,且**没被展开成这台 mac 的 home**', () => {
    const s = buildNodeRunScript({ dir: '/w', exec: 'true' })
    expect(s.startsWith('export PATH="$HOME"/node/bin:"$PATH"')).toBe(true)
    // 这串是给**远端** shell 展开的。真在这边展开了,远端就会去找一个 /Users/... 的目录。
    expect(s).not.toContain(homedir())
  })

  // ★ `|| exit 1` 是这个文件里最重要的四个字符。目录不在(项目被搬走 / 换了一台 VM)时,
  //   少了它 `cd` 只是打一行 stderr,然后 `make clean` 就在 `$HOME` 里跑了 —— 真实副作用、
  //   落在错的地方、报的错还看不懂。
  it('★ cd 失败立刻退,不许 fallthrough 到用户命令', () => {
    expect(buildNodeRunScript({ dir: '/home/dev/x', exec: 'make clean' })).toContain("cd '/home/dev/x' || exit 1")
  })

  it('cwdRel 拼到 dir 后面;两边多余的斜杠都不留', () => {
    expect(buildNodeRunScript({ dir: '/home/dev/x/', cwdRel: '/frontend', exec: 'true' })).toContain(
      "cd '/home/dev/x/frontend' || exit 1"
    )
    expect(buildNodeRunScript({ dir: '/home/dev/x', cwdRel: 'frontend', exec: 'true' })).toContain(
      "cd '/home/dev/x/frontend' || exit 1"
    )
  })

  it('cwdRel 是空串 = 项目根(不许拼出一个尾斜杠)', () => {
    expect(buildNodeRunScript({ dir: '/home/dev/x', cwdRel: '', exec: 'true' })).toContain("cd '/home/dev/x' || exit 1")
  })

  // functree 就是这个形状(前端在 frontend/、脚本叫 serve:dev)。带空格的路径在 VM 上照样合法。
  it('路径里带空格 / 单引号都不炸(cd 那行是 shQuote 过的)', () => {
    const s = buildNodeRunScript({ dir: "/home/dev/my work/it's", exec: 'true' })
    expect(s).toContain("cd '/home/dev/my work/it'\\''s' || exit 1")
  })

  it('只有长驻命令才补 BROWSER=none,且在用户命令**之前**', () => {
    const plain = buildNodeRunScript({ dir: '/w', exec: 'make build' })
    expect(plain).not.toContain('BROWSER')
    const dev = buildNodeRunScript({ dir: '/w', exec: 'npm run dev', longRunning: true })
    expect(dev.indexOf('export BROWSER=none')).toBeLessThan(dev.indexOf('npm run dev'))
  })

  // ★ 各行用 `\n` 连而不是 `'; '`,理由和 buildHostExecScript 那条一样 —— 2026-08-25 就是
  //   `'; '` 拼出 `then;` / `;;` 炸的。用户命令**可以是多行**(Makefile 里抄来的 recipe),
  //   也可能自己以 `;` 收尾,`'; '` 两种都拼成语法错误。判据是"shell 认不认",不是"像不像"。
  it('★ 多行 exec 拼出来的脚本在 bash 里语法合法(-n 解析)', async () => {
    const s = buildNodeRunScript({
      dir: '/home/dev/x',
      exec: 'if [ -f go.mod ]; then\n  go build ./...\nfi',
      longRunning: true
    })
    const r = await new Promise<{ code: number; err: string }>((resolve) => {
      const p = execFile('/bin/bash', ['-n'], (e, _o, stderr) =>
        resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, err: stderr })
      )
      p.stdin?.end(s)
    })
    expect(`${r.code} ${r.err}`.trim()).toBe('0')
  })
})

// ── 完整命令行 ────────────────────────────────────────────────────────────────

describe('本机命令行', () => {
  const cmd = buildNodeRunCommand({ target: TARGET, dir: '/home/dev/work/selena', exec: 'make build' })

  // ★ `-tt` 不是"顺手加的"。没有它远端进程没有控制终端、收不到 SIGHUP —— 杀掉本机这个 ssh
  //   之后,VM 里那条 `make build` 会被 init 收养成孤儿继续跑。症状:点了停止、按钮变回去了,
  //   而端口还被占着 / 编译还在往盘上写。
  it('★ 走 ssh -tt(停止按钮全靠它把远端一起带走)', () => {
    expect(cmd.startsWith('ssh -tt ')).toBe(true)
  })

  it('坐标来自 baseSshArgs:带那台 VM 的 ssh.config、BatchMode、独立连接', () => {
    expect(cmd).toContain(TARGET.sshConfig)
    expect(cmd).toContain('BatchMode=yes')
    expect(cmd).toContain('ControlPath=none')
  })

  it('agent 转发跟着 target 走 —— 默认那份不该出现 -A', () => {
    expect(cmd).not.toContain(' -A ')
    expect(buildNodeRunCommand({ target: { ...TARGET, forwardAgent: true }, dir: '/w', exec: 'true' })).toContain(' -A ')
  })

  it('远端是 bash -lc(非交互 ssh 两个 rc 都不 source,工具链的 PATH 全在 rc 里)', () => {
    expect(cmd).toContain('bash -lc')
  })

  // ★ 两层引用。少一层的症状是**只在带空格的路径上**炸,而"我的项目路径没空格"是一种会
  //   突然失效的假设(哪天克隆到 `~/my work/` 下面就完了)。所以判据不是"看着像",而是真跑
  //   两遍解析:
  //     ① 本机那层 —— 把整行交给 `bash -c` 解析,ssh 收到的**最后一个** argv 必须是
  //        完整的 `bash -lc '<脚本>'`(而不是被空格切成好几段);
  //     ② 远端那层 —— ssh 会把尾部 argv 用空格拼起来交给远端 shell,所以再解一遍,
  //        `bash` 拿到的第三个 argv 必须是原样那段脚本。
  it('★ 两层引用都在:本机解一遍、远端再解一遍,脚本仍然是原样一整段', async () => {
    const dir = "/home/dev/my work/it's"
    const script = buildNodeRunScript({ dir, exec: 'make build' })
    const line = buildNodeRunCommand({ target: TARGET, dir, exec: 'make build' })

    // 把 `ssh` 换成 printf,就能看到本机 shell 解析后 ssh 本该收到的那串 argv(\0 分隔,
    // 免得输出里的空格被我们自己再切一次)。
    const argvOf = async (cmdline: string): Promise<string[]> =>
      new Promise((resolve, reject) => {
        execFile('/bin/bash', ['-c', cmdline], (e, stdout) => (e ? reject(e) : resolve(stdout.split('\0').slice(0, -1))))
      })

    const local = await argvOf(line.replace(/^ssh /, "printf '%s\\0' "))
    expect(local[0]).toBe('-tt')
    expect(local[local.length - 1]).toBe(`bash -lc ${shQuote(script)}`)

    // ② 远端:ssh 拼起来的那串再解一次,脚本必须完整落到 `bash -lc` 的第三个参数上。
    const remote = await argvOf(local[local.length - 1].replace(/^bash /, "printf '%s\\0' "))
    expect(remote).toEqual(['-lc', script])
  })

  it('引号只在必要处加 —— 这行会显示在 pty 第一行给人看(也常被抄去手敲)', () => {
    // `-F` / `-o` / `-tt` 这些不该被包成 `'-F'`:一屏引号会把真正要看的东西淹掉。
    expect(cmd).toContain(' -o BatchMode=yes ')
    expect(cmd).not.toContain("'-o'")
    expect(cmd).not.toContain("'-tt'")
  })
})

// ── 底部终端那一路(§3.4)────────────────────────────────────────────────────────

describe('buildNodeShellCommand(远端交互 shell)', () => {
  const line = buildNodeShellCommand({ target: TARGET, dir: '/home/dev/work/selena' })

  /**
   * 把命令行**真解析两遍**,还原出远端 bash 最终拿到的那段脚本。
   *
   * ⚠️ 这个 describe 里不许直接对 `line` 断言脚本内容:整段脚本在命令行里是被 shQuote 过两次的
   *    (`cd '/x'` 会长成 `cd '\''/x'\''`),`toContain("cd '/x'")` 必然假红 —— 第一版就是这么
   *    红的。判据只能是"远端解完之后长什么样"。
   */
  const remoteScript = async (cmdline: string): Promise<string> => {
    const argvOf = async (s: string): Promise<string[]> =>
      new Promise((resolve, reject) => {
        execFile('/bin/bash', ['-c', s], (e, stdout) => (e ? reject(e) : resolve(stdout.split('\0').slice(0, -1))))
      })
    const local = await argvOf(cmdline.replace(/^ssh /, "printf '%s\\0' "))
    const remote = await argvOf((local.at(-1) as string).replace(/^bash /, "printf '%s\\0' "))
    return remote[1] as string
  }

  it('和按钮路同一个形状:ssh -tt + 远端 bash -lc', () => {
    expect(line.startsWith('ssh -tt ')).toBe(true)
    expect(line).toContain('bash -lc')
  })

  // ★ 这条是整格功能的意义所在。少了 `cd`(或者它没落在项目里),人打开终端拿到的是 VM 的
  //   `$HOME` —— 而屏幕上那个 tab 写着的是这个项目,于是他在错的目录里 `git status`、
  //   `rm -rf build`。`|| exit 1` 同理:项目被搬走时要立刻退,不许退化成一个 $HOME 的 shell。
  it('★ 落点是项目目录,且进不去就退(不许退化成 $HOME 的 shell)', async () => {
    expect(await remoteScript(line)).toContain("cd '/home/dev/work/selena' || exit 1")
  })

  // ★ exec:让那个 shell 顶替掉外面这层 `bash -lc`。少了它,中间多一个 bash ——
  //   Ctrl-C 打给的是中间那个,而人以为打给了自己正在跑的东西。
  // ★ 同时钉住 `${SHELL…}` 原样活着:要是被**本机**展开了,远端 exec 的就是这台 mac 的
  //   /bin/zsh 那个路径,VM 里大概率没有 —— 一开终端就是一行 command not found。
  //   (判据是"这四个字符在不在",不是"结果里没有本机的 $SHELL 值" —— 兜底那半 `:-/bin/bash`
  //    本身就常常等于本机 SHELL,后一种写法会在别人机器上假红。)
  it('★ 最后一行是 exec 一个 login shell,且 ${SHELL} 留给远端展开', async () => {
    expect((await remoteScript(line)).split('\n').at(-1)).toBe('exec "${SHELL:-/bin/bash}" -l')
  })

  it('PATH 那行照旧在最前(VM 里 node 装在 $HOME/node/bin,交互 shell 也要用)', async () => {
    expect((await remoteScript(line)).startsWith('export PATH="$HOME"/node/bin:"$PATH"')).toBe(true)
  })

  it('路径带空格 / 单引号照样是一整段(两层引用都在)', async () => {
    const s = await remoteScript(buildNodeShellCommand({ target: TARGET, dir: "/home/dev/my work/it's" }))
    expect(s).toBe(buildNodeRunScript({ dir: "/home/dev/my work/it's", exec: 'exec "${SHELL:-/bin/bash}" -l' }))
  })

  it('没有 BROWSER=none(那是长驻命令的事,一个人用的 shell 不该被改环境)', () => {
    expect(line).not.toContain('BROWSER')
  })
})

// ── 坐标与落脚点 ──────────────────────────────────────────────────────────────

describe('nodeRunTargetFor', () => {
  it('一台 colima 引擎 → 一组坐标(端口来自它自己的 transport)', () => {
    records.set('vm-b', {
      id: 'vm-b',
      name: 'VM B',
      runtime: 'claude-code',
      location: 'remote',
      transport: { kind: 'colima', profile: 'selena-b', localPort: 8791 }
    })
    expect(nodeRunTargetFor('vm-b')).toEqual({
      id: 'vm-b',
      vmKey: 'colima:selena-b',
      sshConfig: colimaSshConfig('selena-b'),
      host: 'lima-colima-selena-b',
      localPort: 8791,
      forwardAgent: false,
      sshConfigLines: []
    })
  })

  // 抛出来的话上层变成 `vm-failed` 那一档给人看。回一个"默认那台"会把命令跑到别的 VM 上。
  it('★ 引擎记录没了 → 抛,且话里带得出是哪台', () => {
    expect(() => nodeRunTargetFor('gone')).toThrow(/gone/)
  })

  it('不是 colima 承载 → 抛(ssh 承载上没人装 node 和凭证)', () => {
    records.set('sshbox', {
      id: 'sshbox',
      name: 'SSH',
      runtime: 'claude-code',
      location: 'remote',
      transport: { kind: 'ssh', host: 'h', localPort: 8792 }
    })
    expect(() => nodeRunTargetFor('sshbox')).toThrow(/colima/)
  })
})

describe('nodeRunLauncherCwd', () => {
  // 项目的 dir 是**节点上**的路径,拿它当本机 cwd 的话 pty 起都起不来(或者更糟:mac 上
  // 恰好有个同名目录)。真正的 cwd 在远端脚本的 cd 那一行。
  it('是这台 mac 上一定存在的目录($HOME),和项目路径无关', () => {
    expect(nodeRunLauncherCwd()).toBe(homedir())
  })
})
