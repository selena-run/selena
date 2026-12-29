// 宿主执行通道的**闸**和**派生规则**。这里钉的是"在起进程之前必须拦住的那几件事",而那正好是
// 全部安全性所在;真的把命令派到 VM 上跑的那一半归 `e2e/colima/` 的裸客户端探针(它有一台真 VM
// 可以对着)。
//
// ⚠️ 一个例外:「准备脚本在 %s 里语法是合法的」那条**会真的起 shell 进程**(`zsh -n` / `bash -n`,
//    只解析不执行)。这是刻意的 —— 判据必须是"shell 认不认",不能是"我觉得像不像",详见那条
//    自己的注释。文件头原来写着"没有一条测试会真的起进程",那句话在它加进来之后就不成立了,
//    2026-09-04 改掉。

import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
// ⚠️ 静态 import,不在测试体里 `await import(...)`(2026-09-04 改)。理由见下面那条 `-n` 解析
//    测试的 ⚠️ ③ —— 满载时那句动态 import 要走一趟 vitest 模块运行器的 RPC,而它恰好落在
//    被计时的区间里。
import { execFile } from 'node:child_process'
import {
  buildHostExecScript,
  classifyFailure,
  createHostExecRunner,
  createHostPrep,
  extractFailures,
  hostTermId,
  lastPhase,
  hostExecPermissionRequest,
  hostExecSudoConfirmRequest,
  loginShellArgv,
  scriptShellArgs,
  shouldReuseMirror,
  reuseWarning,
  procSpawnOptions,
  buildRsyncArgs,
  verifyDirConflict,
  hostExecVerdict,
  verifyDirFor,
  watchPty,
  __resetHostExecStateForTest
} from './host-exec'
import type { HostExecContext, HostTermIo } from './host-exec'
import type { PermissionDecision, PermissionRequest, SudoAskpassRequest } from '../../shared/agent'
import type { HostAuditGuard } from '../../shared/host-exec'
import { emptyPermRules } from '../../shared/perm-rules'
import type { GatePerms } from '../permission-core'

// ── shell-env:默认走真实现(没热好 → 降级),用例往 hot.env 里塞就是"热好了"那一档 ────
//
// ⚠️ 只桩 `runCommandArgv` 这一个出口,**不能**去 mock `node:child_process` —— 上面那条
//    `zsh -n` / `bash -n` 的语法测试是真起进程的,桩掉 execFile 它就变成一条什么都没验的测试。
const { hot } = vi.hoisted(() => ({ hot: { env: null as Record<string, string> | null } }))
vi.mock('../shell-env', async (orig) => {
  const real = await orig<typeof import('../shell-env')>()
  return {
    ...real,
    // 第三个参数(agent shell)必须透传:漏掉它,「降级路径 spawn 的就是配置的 shell」那条
    // 会在 $SHELL 里照常跑通 —— 第一版就是这么假绿/假红的。
    runCommandArgv: (cmd: string, fallback: readonly string[], override?: string | null) =>
      hot.env
        ? { file: '/bin/zsh', args: ['--no-rcs', '-c', cmd], env: hot.env }
        : real.runCommandArgv(cmd, fallback, override)
  }
})

const TARGET = { sshConfig: '/Users/me/.colima/_lima/colima/ssh.config', host: 'lima-colima' }

/**
 * 「闸 ④ 过了」的哨兵:走到 rsync 就抛,免得单测真去 spawn 一个 rsync。
 * 结果落成 `sync-failed` —— 只要不是 `denied`,就说明权限那一关是过了的。
 */
const NO_RSYNC = (): never => {
  throw new Error('到此为止')
}

/** 一个"绝不该被调用"的 ask:所有闸测试都断言执行没走到弹卡那一步,或反过来。 */
function makeCtx(opts: { nodeDir?: string; decision?: PermissionDecision } = {}) {
  const asked: PermissionRequest[] = []
  const audited: string[] = []
  // audit 的第二个参数:同一件事**给人看的那一面**(见 shared/host-exec 的 HostAuditGuard)。
  const guards: HostAuditGuard[] = []
  const abort = new AbortController()
  return {
    asked,
    audited,
    guards,
    abort,
    ctx: {
      runId: 'tab-1',
      requestId: 'tab-1:hx:1',
      perms: emptyPermRules,
      nodeDir: opts.nodeDir ?? '/home/dev/work/selena',
      signal: abort.signal,
      ask: async (req: PermissionRequest): Promise<PermissionDecision> => {
        asked.push(req)
        return opts.decision ?? { behavior: 'deny', message: '不行' }
      },
      audit: (line: string, guard?: HostAuditGuard): void => {
        audited.push(line)
        if (guard) guards.push(guard)
      }
    }
  }
}

beforeEach(() => __resetHostExecStateForTest())

describe('验证镜像路径的派生', () => {
  it('取节点路径的 basename,拼到 workspace 下加 -verify', () => {
    expect(verifyDirFor('/home/dev/work/selena', '/Users/me/workspace')).toBe('/Users/me/workspace/selena-verify')
  })

  it('尾斜杠不影响结果 —— 否则会派生出一个空名字的目录', () => {
    expect(verifyDirFor('/home/dev/work/selena/', '/Users/me/workspace')).toBe('/Users/me/workspace/selena-verify')
  })

  it('拿不到目录名时抛,而不是回一个 workspace 根 —— 那会让 --delete 清掉整个 workspace', () => {
    expect(() => verifyDirFor('/', '/Users/me/workspace')).toThrow()
    expect(() => verifyDirFor('', '/Users/me/workspace')).toThrow()
  })
})

describe('镜像路径自检(闸 ③)', () => {
  it('镜像正好是某个项目目录 → 撞上', () => {
    expect(verifyDirConflict('/Users/me/workspace/selena-verify', ['/Users/me/workspace/selena-verify'])).toBe(
      '/Users/me/workspace/selena-verify'
    )
  })

  it('镜像是某个项目的祖先 → 撞上(--delete 会清掉那个项目)', () => {
    expect(verifyDirConflict('/Users/me/workspace', ['/Users/me/workspace/selena'])).toBe('/Users/me/workspace/selena')
  })

  it('镜像落在某个项目里面 → 也撞上(那是往人的工作树里塞副本)', () => {
    expect(verifyDirConflict('/Users/me/workspace/selena/mirror', ['/Users/me/workspace/selena'])).toBe(
      '/Users/me/workspace/selena'
    )
  })

  it('只是名字前缀相同(selena / selena-verify)**不算**撞 —— 否则常规命名会被误拦', () => {
    expect(verifyDirConflict('/Users/me/workspace/selena-verify', ['/Users/me/workspace/selena'])).toBeNull()
  })

  it('没有项目时不撞', () => {
    expect(verifyDirConflict('/Users/me/workspace/selena-verify', [])).toBeNull()
  })
})

describe('rsync 的 argv', () => {
  const args = buildRsyncArgs({ target: TARGET, nodeDir: '/home/dev/work/selena', verifyDir: '/Users/me/workspace/selena-verify' })

  it('带 --delete,且源和目标**两头都有尾斜杠**(少一个,--delete 作用的层级就错了)', () => {
    expect(args).toContain('--delete')
    expect(args).toContain('lima-colima:/home/dev/work/selena/')
    expect(args).toContain('/Users/me/workspace/selena-verify/')
  })

  it('排掉 node_modules / out / .git / e2e/shots —— shots 是 mac 这边产出的,不该被 VM 那份覆盖', () => {
    for (const e of ['node_modules', 'out', 'dist', 'coverage', 'e2e/shots', '.git']) {
      expect(args).toContain(`--exclude=${e}`)
    }
  })

  // 截图目录不止一个。rsync 里带斜杠的 pattern 锚在传输根上,`e2e/shots` 匹配不到
  // `e2e/labs/shots` —— 这条单独钉住,免得以后有人"去重"把它删了(2026-10-22 实测 61MB)。
  it('第二个截图目录 e2e/labs/shots 也排掉 —— 带斜杠的 pattern 不会递归匹配', () => {
    expect(args).toContain('--exclude=e2e/labs/shots')
  })

  // ── 产出物持久区(2026-09-09)────────────────────────────────────────────────
  //
  // 用户报的:agent 跑完测试,下一趟去读结果文件,文件不见了 —— 因为那一趟重新 rsync,
  // 而它带 `--delete`。产出物落在排除项**之外**就会被删。

  it.each(['.selena-out', 'test-results', 'playwright-report'])('产出物区 %s 在排除项里', (d) => {
    expect(args).toContain(`--exclude=${d}`)
  })

  // ★ 整个保护机制就挂在这一个否定条件上。`--exclude` 的路径对 rsync 不可见,所以 `--delete`
  //   碰不到它们 —— **除非**加上 `--delete-excluded`,那一个选项会把上面所有目录连
  //   node_modules 一起删掉。它今天不在 argv 里,而"不在"这件事没有别的地方能被看见。
  it('★ 绝不能出现 --delete-excluded —— 那一个选项会把整个持久区反过来清掉', () => {
    expect(args).toContain('--delete')
    expect(args).not.toContain('--delete-excluded')
    expect(args.some((a) => a.includes('delete-excluded'))).toBe(false)
  })

  it('-e 里带上那台 VM 的 ssh 配置,且 BatchMode=yes(永不弹密码而挂死)', () => {
    const e = args[args.indexOf('-e') + 1]
    expect(e).toContain(TARGET.sshConfig)
    expect(e).toContain('BatchMode=yes')
  })
})

describe('shouldReuseMirror —— 这一趟能不能跳过 rsync', () => {
  it("明确要了 reuse、镜像也在盘上 → 跳过", () => {
    expect(shouldReuseMirror('reuse', true)).toBe(true)
  })

  // ★ 这条兜底是整个 reuse 档能不能上线的前提。第一次跑时镜像压根没建过,少了它就是让
  //   agent 在一个不存在的目录里跑命令,然后拿一句 `No such file or directory` 去怀疑
  //   自己的代码 —— 而真正的原因("代码还没同步过来")在输出里一个字都看不到。
  it('★ reuse 但镜像还不存在 → 必须照旧同步(降级 refresh)', () => {
    expect(shouldReuseMirror('reuse', false)).toBe(false)
  })

  it.each([
    ['refresh', 'refresh' as const],
    ['缺席', undefined]
  ])('%s → 照旧同步,哪怕镜像已经在了', (_why, sync) => {
    expect(shouldReuseMirror(sync, true)).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// reuseWarning —— 「这一趟没同步」要说给 **agent** 听
// ─────────────────────────────────────────────────────────────────────────────
//
// ★ 这一组钉的是 2026-09-16 那次事故的补丁。当时连烧三轮:编译成功、退出码 0、探针照常
//   出数,三趟输出一模一样,而镜像冻在 91 分钟前。跳过同步**是设计**(shouldReuseMirror
//   的头注写着),契约里也警告过 —— 但那个事实当时只走 `onSync` → renderer,**agent 什么
//   都看不到**,而选 `reuse` 的恰恰是 agent。
describe('reuseWarning —— reuse 那一趟给 agent 的那句话', () => {
  it('知道多旧时,把秒数说出来', () => {
    const s = reuseWarning(91 * 60 * 1000)
    expect(s).toContain('没有重新同步代码')
    expect(s).toContain('5460 秒前')
  })

  // ★ 这条是整组里最重的。`syncedAt` 是进程内簿记,重开 app 就归零 —— 那时「不知道多旧」
  //   必须原样说出来。退化成 `0` 的话这句话会变成「上次同步在 0 秒前」,也就是
  //   **把最该警惕的那一档读成最安全的那一档**,比没有这句话还坏。
  it.each([
    ['null(这个进程没同步过它)', null],
    ['undefined(prep 根本没带这个字段)', undefined]
  ])('★ %s → 说「不知道」,绝不说成 0 秒前', (_why, ago) => {
    const s = reuseWarning(ago)
    expect(s).toContain('不知道')
    expect(s).not.toContain('0 秒前')
  })

  // 这句话的全部价值在于「下一步该干什么」。少了它就只是一句免责声明。
  it('给出可操作的下一步:重跑、别给 sync', () => {
    expect(reuseWarning(1000)).toContain('别给')
  })
})

describe('起进程用 login shell', () => {
  it('是 $SHELL -l -c,不是直接 spawn 那个程序(/opt/homebrew/bin 不在非登录 shell 的 PATH 里)', () => {
    const { args } = loginShellArgv('npm run e2e')
    expect(args).toEqual(['-l', '-c', 'npm run e2e'])
  })

  // ★ 降级档的 `-i` 之所以不能加,理由和 pty 那一路是**相反**的:这儿没有 tty,zsh 的交互
  //   模式会抱怨 job control。所以这两处的降级形状必须各自给,shell-env 不替它们选。
  it('★ 没热好时降级形状是 -l,绝不是 -i -l(这一路没有 tty)', () => {
    expect(loginShellArgv('npm run e2e').args).not.toContain('-i')
    expect(loginShellArgv('npm run e2e').env).toBeNull()
  })

  describe('shell 环境缓存热好之后', () => {
    // `-l` 不是"便宜的那一档":实测 0.400s(`.zprofile` 吃 394ms),而准备阶段每步都付一次。
    it('换成 --no-rcs -c,并把环境一起带出来', () => {
      hot.env = { PATH: '/opt/homebrew/bin:/usr/bin' }
      try {
        const r = loginShellArgv('npm run e2e')
        expect(r.args).toEqual(['--no-rcs', '-c', 'npm run e2e'])
        // ★ 这一路的 shell 一个 rc 都不读,`env` 是 PATH 唯一的来源。它要是 null 而 argv 却
        //   已经换成 `--no-rcs`,结果就是本文件 §6.8 那句"栽过三次"的 `npm: command not found`。
        expect(r.env).toEqual({ PATH: '/opt/homebrew/bin:/usr/bin' })
      } finally {
        hot.env = null
      }
    })
  })
})

// ── 中间那一步:env 有没有从 loginShellArgv 传到 runProc ─────────────────────
//
// 这一段是 2026-09-09 变异测试**逼出来**的:两端(loginShellArgv 给 env、procSpawnOptions
// 收 env)都有测试,而把中间那行传递删掉时全绿 —— 实际跑的是一个没有 PATH 的 `--no-rcs`
// shell。所以那一步现在自己就是一个可断言的函数。
describe('scriptShellArgs —— argv 和环境一起交给 runProc', () => {
  it('没热好:argv 是 -l -c,且不带 env 字段(继承 process.env)', () => {
    const a = scriptShellArgs('npm run e2e')
    expect(a.args).toEqual(['-l', '-c', 'npm run e2e'])
    expect('env' in a).toBe(false)
  })

  it('★ 热好了:argv 换成 --no-rcs 的同时,env 必须跟着一起过去', () => {
    hot.env = { PATH: '/opt/homebrew/bin' }
    try {
      const a = scriptShellArgs('npm run e2e')
      expect(a.args).toEqual(['--no-rcs', '-c', 'npm run e2e'])
      expect(a.env).toEqual({ PATH: '/opt/homebrew/bin' })
    } finally {
      hot.env = null
    }
  })
})

// ── spawn 选项(§6.8 那个坑的最后一段:环境有没有真的到子进程手里) ─────────────
describe('procSpawnOptions', () => {
  it('进程组那三件套照旧:cwd / detached / stdio', () => {
    const o = procSpawnOptions({ cwd: '/verify' })
    expect(o.cwd).toBe('/verify')
    expect(o.detached).toBe(true)
    expect(o.stdio).toEqual(['ignore', 'pipe', 'pipe'])
  })

  // ★ 不给 env 时**连字段都不能出现** —— 给一个 `env: undefined` 和不给,在 spawn 那儿
  //   不是一回事:前者是"用空环境",后者才是"继承 process.env"。改动之前是后者,不能变。
  it('★ 不给 env 就不出现这个字段(= 继承 process.env,同改动之前)', () => {
    expect('env' in procSpawnOptions({ cwd: '/verify' })).toBe(false)
  })

  // ★ 整条链的终点。`--no-rcs` 的 shell 一个 rc 都不读,这份 env 就是它 PATH 的唯一来源。
  it('★ 给了 env 就压在 process.env 上面(缓存的 PATH 赢)', () => {
    const before = process.env['PATH']
    process.env['PATH'] = '/usr/bin:/bin' // GUI 启动那份贫瘠的 PATH
    process.env['SELENA_PROBE_KEEP'] = 'inherited'
    try {
      const env = procSpawnOptions({ cwd: '/verify', env: { PATH: '/opt/homebrew/bin' } }).env ?? {}
      expect(env['PATH']).toBe('/opt/homebrew/bin')
      // 继承那一半还在 —— 是"压上去",不是"整份替换"。
      expect(env['SELENA_PROBE_KEEP']).toBe('inherited')
    } finally {
      if (before === undefined) delete process.env['PATH']
      else process.env['PATH'] = before
      delete process.env['SELENA_PROBE_KEEP']
    }
  })
})

describe('权限卡(§6.3)', () => {
  const req = hostExecPermissionRequest({
    runId: 'tab-1',
    requestId: 'r1',
    command: 'npm run e2e -- --grep "宿主执行"',
    why: '本地跑不了 e2e',
    cwd: '/Users/me/workspace/selena-verify'
  })

  it('命令**全文**在卡上,不截断、不摘要', () => {
    expect(req.technical).toContain('npm run e2e -- --grep "宿主执行"')
  })

  it('说清楚是「这台 mac」', () => {
    expect(req.summary).toContain('这台 mac')
  })

  it('cwd 全路径在卡上', () => {
    expect(req.summary).toContain('/Users/me/workspace/selena-verify')
    expect(req.technical).toContain('/Users/me/workspace/selena-verify')
  })

  it('agent 给的理由原样显示', () => {
    expect(req.summary).toContain('本地跑不了 e2e')
  })

  // 2026-09-02 用户拍板放开(原先只有「这一次 / 拒绝」)。放开的**只有闸 ④** —— 下面「四道闸」
  // 那组里钉着红线/能力位/镜像路径在免问状态下照样拦得住。
  it('给两档免问:「本次运行始终允许」+「永久允许」', () => {
    expect(req.allowAlways).toBe(true)
    // 规则字符串必须和卡片的 `tool` 一致:ipc-context 拿 tool 判 deny 名单,runner 拿同一个
    // 名字判 allow 名单。不一致 = 点了「永久允许」写进去了却不生效,而且看不出来。
    expect(req.persistRule).toBe(req.tool)
  })

  it('summary 里不带 markdown 星号(那一格是纯文本 <p>,写了会原样显示)', () => {
    expect(req.summary).not.toContain('**')
  })
})

// P3(2026-10-20,需求文档 §10 决策项 1):裸 sudo/doas 降级成 forceAsk 之后,这条通道接住它的
// 不是闸 ④ 的 `hostExecPermissionRequest`,是独立的一张卡 —— 关键性质是**不可免掉**。
describe('闸 ②-forceAsk 的确认卡(§10 决策项 1)', () => {
  const req = hostExecSudoConfirmRequest({ runId: 'tab-1', requestId: 'r1', command: 'sudo apt install x' })

  it('命令全文在卡上', () => {
    expect(req.technical).toContain('sudo apt install x')
  })

  it('★ 没有「始终允许」/「永久允许」—— 这一步永远不能被免掉', () => {
    expect(req.allowAlways).toBe(false)
    expect(req.persistRule).toBeUndefined()
  })

  it('tool 和闸 ④ 共用同一个,好让「永不允许」名单也挡得住它', () => {
    expect(req.tool).toBe(hostExecPermissionRequest({ runId: 'x', requestId: 'y', command: 'x', cwd: '/x' }).tool)
  })
})

describe('四道闸', () => {
  const deps = {
    target: () => TARGET,
    hostExecEnabled: () => true,
    knownProjectDirs: () => [] as string[],
    workspaceRoot: '/Users/me/workspace'
  }

  it('① 能力位关着 → caps-off,连权限卡都不弹', async () => {
    const run = createHostExecRunner({ ...deps, hostExecEnabled: () => false })
    const { ctx, asked } = makeCtx()
    const r = await run({ command: 'npm run e2e' }, ctx)
    expect(r.error).toBe('caps-off')
    expect(r.ok).toBe(false)
    expect(asked).toHaveLength(0)
  })

  it('② 红线在**权限卡之前** —— 弹一张"要不要 sudo 一下"的卡片就是在训练人点是', async () => {
    const run = createHostExecRunner(deps)
    const { ctx, asked } = makeCtx({ decision: { behavior: 'allow' } })
    const r = await run({ command: 'sudo rm -rf /var/log' }, ctx)
    expect(r.error).toBe('redline')
    expect(asked).toHaveLength(0)
  })

  it('③ 镜像路径撞上真项目 → bad-verify-dir,**不弹卡也不 rsync**', async () => {
    const run = createHostExecRunner({ ...deps, knownProjectDirs: () => ['/Users/me/workspace/selena-verify'] })
    const { ctx, asked } = makeCtx()
    const r = await run({ command: 'npm run e2e' }, ctx)
    expect(r.error).toBe('bad-verify-dir')
    expect(r.tail).toContain('--delete')
    expect(asked).toHaveLength(0)
  })

  it('④ 用户拒绝 → denied,把他的话带回去', async () => {
    const run = createHostExecRunner(deps)
    const { ctx, asked } = makeCtx({ decision: { behavior: 'deny', message: '现在别跑,我在开会' } })
    const r = await run({ command: 'npm run e2e' }, ctx)
    expect(r.error).toBe('denied')
    expect(r.tail).toBe('现在别跑,我在开会')
    expect(asked).toHaveLength(1)
  })

  // ★ 2026-08-29 用户报的:「弹窗选择始终允许会被当成拒绝」。当时这张卡刻意不给那颗按钮
  //   (allowAlways:false),但**手机端那张 sheet 是另一套 DOM**,它给过 —— 于是一次明确的
  //   同意被报成「你拒绝了这次执行」。卡片那半边后来放开了(2026-09-02),这一条钉的仍是
  //   另一半、而且和放开无关:不管答复从哪块屏幕、哪一档来,**四档 allow 都是同意**。
  it('④ 四档 allow 都算批准 —— 「始终允许」不许被当成拒绝', async () => {
    for (const behavior of ['allow', 'allow-always', 'allow-persist', 'allow-all'] as const) {
      // 每一档一个新 runner + 清一次进程内状态:上一轮的 allow-always 会被记住(那是刻意的,
      // 见下面那组),留着会让这一轮压根不弹卡,把这条断言测成空转。
      __resetHostExecStateForTest()
      const run = createHostExecRunner({ ...deps, target: NO_RSYNC })
      const { ctx, asked } = makeCtx({ decision: { behavior } })
      const r = await run({ command: 'npm run e2e' }, ctx)
      expect(asked).toHaveLength(1)
      expect(r.error).toBe('sync-failed') // ≠ 'denied'
    }
  })

  it('权限卡本身抛异常 → fail-closed 到 denied,绝不当成批准了', async () => {
    const run = createHostExecRunner(deps)
    const abort = new AbortController()
    const r = await run(
      { command: 'npm run e2e' },
      {
        runId: 'tab-1',
        requestId: 'r1',
        perms: emptyPermRules,
        nodeDir: '/home/dev/work/selena',
        signal: abort.signal,
        ask: () => Promise.reject(new Error('连接断了'))
      }
    )
    expect(r.error).toBe('denied')
  })

  it('闸的顺序是固定的:红线命令 + 能力位关着 → 报 caps-off(先判的那个)', async () => {
    const run = createHostExecRunner({ ...deps, hostExecEnabled: () => false })
    const { ctx } = makeCtx()
    const r = await run({ command: 'sudo reboot' }, ctx)
    expect(r.error).toBe('caps-off')
  })

  it('能力位是**现读**的:同一个 runner,关掉之后立刻失效(不用重开会话)', async () => {
    let on = true
    const run = createHostExecRunner({ ...deps, hostExecEnabled: () => on })
    const { ctx } = makeCtx({ decision: { behavior: 'deny' } })
    expect((await run({ command: 'npm run e2e' }, ctx)).error).toBe('denied') // 开着:走到了第 ④ 道
    on = false
    expect((await run({ command: 'npm run e2e' }, ctx)).error).toBe('caps-off')
  })

  it('ssh 坐标解析失败(比如 ssh 承载)→ sync-failed,而不是在建 runner 时就抛', async () => {
    const run = createHostExecRunner({
      ...deps,
      target: () => {
        throw new Error('节点「x」用的是 ssh 承载')
      }
    })
    const { ctx } = makeCtx({ decision: { behavior: 'allow' } })
    const r = await run({ command: 'echo hi' }, ctx)
    expect(r.error).toBe('sync-failed')
    expect(r.tail).toContain('ssh 承载')
  })
})

// P3(2026-10-20,需求文档 §10 决策项 1):裸 sudo/doas 从闸 ② 的硬拒降级成「每次必须确认」。
// 这组钉住的是**窄口**本身 —— 组合了其他红线的 sudo 仍然硬拒(上面「四道闸」那组已经钉过),
// 这里专钉"只对裸 sudo 松了一个口,而且那个口不能被攒成以后都不问"。
describe('闸 ②-forceAsk 窄口(agent 那条路,createHostExecRunner)', () => {
  const deps = {
    target: NO_RSYNC, // 过了 confirmSudo + 闸 ④ 之后再往下一步就该撞这个哨兵
    hostExecEnabled: () => true,
    knownProjectDirs: () => [] as string[],
    workspaceRoot: '/Users/me/workspace'
  }

  it('确认通过 + 闸 ④ 也批准 → 继续往下走(撞到 rsync 哨兵,不是 redline/denied)', async () => {
    const run = createHostExecRunner(deps)
    const { ctx, asked } = makeCtx({ decision: { behavior: 'allow' } })
    const r = await run({ command: 'sudo apt install x' }, ctx)
    expect(r.error).toBe('sync-failed')
    // 两张卡都弹了:先是 forceAsk 确认,再是闸 ④ 的权限卡。
    expect(asked).toHaveLength(2)
    expect(asked[0]?.title).toBe('这条命令要在你这台 mac 上申请管理员权限')
    expect(asked[0]?.allowAlways).toBe(false)
    expect(asked[1]?.title).toBe('在你这台 mac 上跑一条命令')
  })

  it('确认被拒 → redline,闸 ④ 的权限卡压根不会弹', async () => {
    const run = createHostExecRunner(deps)
    const { ctx, asked } = makeCtx({ decision: { behavior: 'deny', message: '现在不行' } })
    const r = await run({ command: 'sudo apt install x' }, ctx)
    expect(r.error).toBe('redline')
    expect(r.tail).toBe('现在不行')
    expect(asked).toHaveLength(1) // 只问了一次(forceAsk 那张),没有走到闸 ④
  })

  it('★ 批准从不缓存:连续两次裸 sudo,每一次都重新弹确认卡(不是只问第一次)', async () => {
    const run = createHostExecRunner(deps)
    const { ctx, asked } = makeCtx({ decision: { behavior: 'allow' } })
    await run({ command: 'sudo apt install x' }, ctx)
    await run({ command: 'sudo systemctl restart nginx' }, ctx)
    // 每次 2 张(confirmSudo + 闸 ④),两次共 4 张 —— 第二次没有因为第一次批过就跳过。
    expect(asked).toHaveLength(4)
    expect(asked[2]?.title).toBe('这条命令要在你这台 mac 上申请管理员权限')
  })

  it('哪怕 ctx.ask 回了 allow-persist,confirmSudo 这一步也不会被记住(下一条裸 sudo 照样问)', async () => {
    // ⚠️ 这里刻意不断言 `asked` 总长度:`allow-persist` 会让**闸 ④ 自己**的免问表
    //    (`alwaysAllowed`)在第二轮生效,那是闸 ④ 早就有的、独立于这次改动的行为
    //    (「四道闸」那组的「本次运行始终允许」测试钉着它)。这里只钉 confirmSudo 自己
    //    那一半 —— 不管闸 ④ 缓不缓存,它的那张确认卡必须每一轮都重新出现。
    const run = createHostExecRunner(deps)
    const { ctx, asked } = makeCtx({ decision: { behavior: 'allow-persist' } })
    await run({ command: 'sudo apt install x' }, ctx)
    await run({ command: 'sudo apt install y' }, ctx)
    const confirmAsks = asked.filter((r) => r.title === '这条命令要在你这台 mac 上申请管理员权限')
    expect(confirmAsks).toHaveLength(2)
  })

  it('组合了其他红线的 sudo 仍然硬拒,confirmSudo 不会被调用(forceAsk 没有被设置)', async () => {
    const run = createHostExecRunner(deps)
    const { ctx, asked } = makeCtx({ decision: { behavior: 'allow' } })
    const r = await run({ command: 'sudo rm -rf /var/log' }, ctx)
    expect(r.error).toBe('redline')
    expect(asked).toHaveLength(0)
  })
})

// 工具条那条路(createHostPrep)today 没有接 confirmSudo —— 没有确认通道就不能当作"确认过了",
// fail-closed 维持老的硬拦行为。不是遗漏,是 confirmSudo 的头注写明的范围边界。
describe('闸 ②-forceAsk 窄口(工具条那条路,createHostPrep):没接确认通道 → fail-closed 硬拦', () => {
  const deps = {
    target: () => TARGET,
    hostExecEnabled: () => true,
    knownProjectDirs: () => [] as string[],
    workspaceRoot: '/Users/me/workspace'
  }

  it('裸 sudo 照样被拦 —— 没有退化成"默认放行"', async () => {
    const prep = createHostPrep(deps)
    const r = await prep({ command: 'sudo apt install x', nodeDir: '/home/dev/work/selena' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe('redline')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// sync=reuse —— 跳过 rsync 那一趟(2026-09-09)
// ─────────────────────────────────────────────────────────────────────────────
//
// 判据全靠**两个探针**,所以这一批一个真进程都不用起:
//
//  ① `target: NO_RSYNC` —— 那个 thunk 是在 rsync **之前**求值的,走到就抛。于是
//     「结果是不是 sync-failed」精确地等于「有没有走到同步那一步」。
//  ② `$SHELL` 指到一个不存在的路径 —— 跳过同步之后照样会进执行阶段,ENOENT 让它立刻
//     回 spawn-failed。所以 `spawn-failed` 读作「同步跳过了,而且真的往下走了」。
//
// 两个探针配起来,`sync-failed` / `spawn-failed` 就是「同步了 / 没同步」这一位的读数。
describe('sync=reuse', () => {
  const deps = {
    target: NO_RSYNC,
    hostExecEnabled: () => true,
    knownProjectDirs: () => [] as string[],
    // 免掉闸 ④:这一批测的不是权限,那一组在上面。
    askPolicy: () => 'exempt' as const
  }

  let tmp = ''
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'selena-hx-'))
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  /** 跑一趟。`mirror` = 要不要先把镜像目录建出来(= 「不是第一次跑」)。 */
  async function attempt(
    sync: 'refresh' | 'reuse' | undefined,
    o: { mirror: boolean }
  ): Promise<{ error?: string; audited: string[]; traced: string[] }> {
    // makeCtx 的 nodeDir 是 /home/dev/work/selena ⇒ 镜像是 <tmp>/selena-verify。
    if (o.mirror) mkdirSync(join(tmp, 'selena-verify'), { recursive: true })
    const before = process.env['SHELL']
    process.env['SHELL'] = join(tmp, 'no-such-shell')
    // 状态类那几笔走 `trace`(= console.log,只进主进程日志,不进会话时间线)。测试要够得着
    // 它,否则"改成 trace"和"整条删了"在测试里长得一模一样。
    const traced: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      traced.push(a.map(String).join(' '))
    })
    try {
      const run = createHostExecRunner({ ...deps, workspaceRoot: tmp })
      const { ctx, audited } = makeCtx()
      const r = await run({ command: 'true', ...(sync ? { sync } : {}) }, ctx)
      return { ...(r.error ? { error: r.error } : {}), audited, traced }
    } finally {
      spy.mockRestore()
      if (before === undefined) delete process.env['SHELL']
      else process.env['SHELL'] = before
    }
  }

  it('reuse + 镜像已经在 → 不发 rsync,直接往下走', async () => {
    const { error } = await attempt('reuse', { mirror: true })
    expect(error).not.toBe('sync-failed')
    expect(error).toBe('spawn-failed') // 走到了执行阶段(那个假 shell 的 ENOENT)
  })

  // ★ 用户报的原始问题就是这一条的反面:第一趟跑测试产出结果,第二趟去读 —— 而第二趟
  //   重新 rsync 把结果删了。`reuse` 治的是这里。
  it('★ reuse 那一趟留一笔「没有重新同步」—— 留在日志里,不在会话时间线上', async () => {
    const { traced, audited } = await attempt('reuse', { mirror: true })
    expect(traced.join('\n')).toContain('没有重新同步')
    // 2026-09-17:这件事运行卡上写着「未同步 · 沿用上次的镜像」(chat-views 的 syncText),
    // 再发一条 notice 就是同一句话在同一屏上说两遍。
    expect(audited.join('\n')).not.toContain('没有重新同步')
  })

  // ★ 降级。少了它 agent 会在一个不存在的目录里跑命令,而拿到的错跟真正的原因
  //   (代码还没同步过来)完全对不上。
  it('★ reuse 但镜像还不存在 → 照旧同步(这是唯一的兜底)', async () => {
    const { error } = await attempt('reuse', { mirror: false })
    expect(error).toBe('sync-failed')
  })

  // ★ 对照组,钉的是「镜像存在」这一条**本身不足以**跳过同步 —— 判据必须两条都成立。
  //   缺了这两条,把 shouldReuseMirror 写成"镜像在就跳过"也能过前面那些测试。
  it.each([
    ['显式 refresh', 'refresh' as const],
    ['缺席(默认 refresh)', undefined]
  ])('★ %s + 镜像已经在 → 照旧同步', async (_why, sync) => {
    const { error } = await attempt(sync, { mirror: true })
    expect(error).toBe('sync-failed')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 工具条那条路(createHostPrep)—— 永远 refresh
// ─────────────────────────────────────────────────────────────────────────────
//
// ★ 这一组是变异测试逼出来的,而且它是那批里**最重的**一条:把 createHostPrep 里写死的
//   `sync: 'refresh'` 改成 `'reuse'`,全仓测试一条都不红,但人点顶部「构建」时会拿上一趟
//   的旧代码去编译 —— 编出来的东西跟他刚改的源码不是一回事,而且没有任何报错提示他。
//   这条路上以前一条测试都没有(createHostPrep 在 src/main 里只被 host-prep.ts 用),
//   所以这里连它的"外壳"一起钉:workspaceRoot 默认值不测(那要动 WORKSPACE_ROOT),
//   测的是**每次都同步**这一位。
describe('createHostPrep(人点按钮那条路)', () => {
  let tmp = ''
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'selena-hp-'))
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  /** 探针跟 sync=reuse 那批同一个:走到 rsync 就抛 ⇒ `sync-failed` 读作"同步了"。 */
  const prep = (): ReturnType<typeof createHostPrep> =>
    createHostPrep({
      target: NO_RSYNC,
      hostExecEnabled: () => true,
      knownProjectDirs: () => [],
      workspaceRoot: tmp
    })

  it('★ 镜像已经在也照样重新同步 —— 人要的是他刚改的那份代码', async () => {
    mkdirSync(join(tmp, 'selena-verify'), { recursive: true })
    const r = await prep()({ command: 'npm run build', nodeDir: '/home/dev/work/selena' })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.error).toBe('sync-failed')
  })

  it('镜像不存在时当然也同步(对照,免得上一条只是碰巧)', async () => {
    const r = await prep()({ command: 'npm run build', nodeDir: '/home/dev/work/selena' })
    expect(r.ok === false && r.error).toBe('sync-failed')
  })

  // 闸 ①②③ 在这条路上一样管事:HostPrep 少的只有闸 ④(同意在别处给过 —— 是人自己点的按钮)。
  it('闸 ① 照样管:能力位关着 → caps-off,连同步都不发', async () => {
    const p = createHostPrep({
      target: NO_RSYNC,
      hostExecEnabled: () => false,
      knownProjectDirs: () => [],
      workspaceRoot: tmp
    })
    const r = await p({ command: 'npm run build', nodeDir: '/home/dev/work/selena' })
    expect(r.ok === false && r.error).toBe('caps-off')
  })

  it('闸 ③ 照样管:镜像路径撞上真项目 → bad-verify-dir', async () => {
    const p = createHostPrep({
      target: NO_RSYNC,
      hostExecEnabled: () => true,
      knownProjectDirs: () => [join(tmp, 'selena-verify')],
      workspaceRoot: tmp
    })
    const r = await p({ command: 'npm run build', nodeDir: '/home/dev/work/selena' })
    expect(r.ok === false && r.error).toBe('bad-verify-dir')
  })
})

// 2026-09-02 用户拍板:「每次都点太麻烦」。放开的**只有闸 ④** —— 这一组钉的正是"放开了什么、
// 没放开什么",因为这里判错的代价不是一次报错,是一条本该拦住的命令跑在了他自己的机器上。
describe('免问(「本次运行始终允许」/「永久允许」)', () => {
  const deps = {
    target: NO_RSYNC,
    hostExecEnabled: () => true,
    knownProjectDirs: () => [] as string[],
    workspaceRoot: '/Users/me/workspace'
  }

  it('点过「本次运行始终允许」之后,同一台引擎的下一条命令不再弹卡', async () => {
    const run = createHostExecRunner({ ...deps, harnessId: 'h-colima' })
    const first = makeCtx({ decision: { behavior: 'allow-always' } })
    expect((await run({ command: 'npm run e2e' }, first.ctx)).error).toBe('sync-failed')
    expect(first.asked).toHaveLength(1)

    // 换一条完全不同的命令:这一档是整条通道免问,不是"同一条命令免问"。
    const second = makeCtx({ decision: { behavior: 'deny' } })
    expect((await run({ command: 'node e2e/magit-probe.mjs' }, second.ctx)).error).toBe('sync-failed')
    expect(second.asked).toHaveLength(0)
  })

  it('那次批准按引擎分 —— 另一台引擎照旧弹卡', async () => {
    const a = createHostExecRunner({ ...deps, harnessId: 'h-a' })
    const b = createHostExecRunner({ ...deps, harnessId: 'h-b' })
    await a({ command: 'npm run e2e' }, makeCtx({ decision: { behavior: 'allow-always' } }).ctx)
    const onB = makeCtx({ decision: { behavior: 'deny', message: '不' } })
    expect((await b({ command: 'npm run e2e' }, onB.ctx)).error).toBe('denied')
    expect(onB.asked).toHaveLength(1)
  })

  it('「允许这一次」不留下任何记忆 —— 下一条照旧弹卡', async () => {
    const run = createHostExecRunner({ ...deps, harnessId: 'h-colima' })
    await run({ command: 'npm run e2e' }, makeCtx({ decision: { behavior: 'allow' } }).ctx)
    const next = makeCtx({ decision: { behavior: 'deny', message: '不' } })
    expect((await run({ command: 'npm run e2e' }, next.ctx)).error).toBe('denied')
    expect(next.asked).toHaveLength(1)
  })

  it('放行名单里有 run_on_host → 一次都不弹(「永久允许」落盘后的那条路)', async () => {
    const run = createHostExecRunner({ ...deps, askPolicy: () => 'exempt' as const })
    const { ctx, asked } = makeCtx({ decision: { behavior: 'deny' } })
    expect((await run({ command: 'npm run e2e' }, ctx)).error).toBe('sync-failed')
    expect(asked).toHaveLength(0)
  })

  it('放行名单是**现读**的:人在设置里删掉那条之后,下一次立刻恢复弹卡', async () => {
    let exempt = true
    const run = createHostExecRunner({ ...deps, askPolicy: () => (exempt ? ('exempt' as const) : null) })
    const first = makeCtx({ decision: { behavior: 'deny' } })
    await run({ command: 'npm run e2e' }, first.ctx)
    expect(first.asked).toHaveLength(0)
    exempt = false
    const second = makeCtx({ decision: { behavior: 'deny', message: '不' } })
    expect((await run({ command: 'npm run e2e' }, second.ctx)).error).toBe('denied')
    expect(second.asked).toHaveLength(1)
  })

  it('askPolicy 拿得到命令全文 —— 参数限定规则 `run_on_host(npm run e2e*)` 才可能生效', async () => {
    const seen: string[] = []
    const run = createHostExecRunner({
      ...deps,
      askPolicy: (c) => {
        seen.push(c)
        return c.startsWith('npm run e2e') ? 'exempt' : null
      }
    })
    const yes = makeCtx({ decision: { behavior: 'deny' } })
    await run({ command: 'npm run e2e -- --grep x' }, yes.ctx)
    expect(yes.asked).toHaveLength(0)
    const no = makeCtx({ decision: { behavior: 'deny', message: '不' } })
    expect((await run({ command: 'rm -rf out' }, no.ctx)).error).toBe('denied')
    expect(no.asked).toHaveLength(1)
    expect(seen).toEqual(['npm run e2e -- --grep x', 'rm -rf out'])
  })

  it('★ 判的是这段会话合好的名单:哪一层写的「永不允许」都拦;读不出设置文件时放行名单不算数', async () => {
    const run = createHostExecRunner({ ...deps, askPolicy: hostExecVerdict })
    const go = async (perms: GatePerms): Promise<{ asked: number; tail: string }> => {
      const { ctx, asked } = makeCtx({ decision: { behavior: 'deny', message: '人说不' } })
      const r = await run({ command: 'npm run e2e' }, { ...ctx, perms: () => perms })
      return { asked: asked.length, tail: r.tail }
    }
    const allow = ['run_on_host(npm run*)']
    expect((await go({ allow, deny: [] })).asked).toBe(0)
    expect(await go({ allow, deny: ['run_on_host'] })).toEqual({ asked: 0, tail: expect.stringContaining('永不允许') })
    expect(await go({ allow: [], deny: [] })).toEqual({ asked: 1, tail: expect.stringContaining('人说不') })
    expect((await go({ allow, deny: [], unreadable: '坏了' })).asked).toBe(1)
    expect((await go({ allow, deny: ['run_on_host'], unreadable: '坏了' })).asked).toBe(0)
  })

  // ★ 「永不允许」压过一切,**包括进程内那份「本次运行始终允许」**。它是唯一不用重开 app 就能
  //   收回那次批准的入口(另一个是设置 → 连接 → 节点 关掉能力位)。漏了这条,人就只剩"重启 Selena"
  //   这一招 —— 而他多半想不到批准还活着。
  it('deny 名单压过「本次运行始终允许」—— 不弹卡,直接 denied', async () => {
    let forbid = false
    const run = createHostExecRunner({
      ...deps,
      harnessId: 'h-colima',
      askPolicy: () => (forbid ? 'forbid' : null)
    })
    await run({ command: 'npm run e2e' }, makeCtx({ decision: { behavior: 'allow-always' } }).ctx)
    forbid = true
    const { ctx, asked } = makeCtx({ decision: { behavior: 'allow' } })
    const r = await run({ command: 'npm run e2e' }, ctx)
    expect(r.error).toBe('denied')
    expect(r.tail).toContain('永不允许')
    expect(asked).toHaveLength(0)
  })

  it('deny 也压过 allow 名单(perm-rules 的不变式在这条通道上同样成立)', async () => {
    const run = createHostExecRunner({ ...deps, askPolicy: () => 'forbid' as const })
    const { ctx, asked } = makeCtx({ decision: { behavior: 'allow' } })
    expect((await run({ command: 'npm run e2e' }, ctx)).error).toBe('denied')
    expect(asked).toHaveLength(0)
  })

  // ★ 这三条是免问之后**仅剩**的保护。它们红了就说明「不再问我」被读成了「什么都不判了」。
  it('免问跳过的只有闸 ④:红线照样永不执行', async () => {
    const run = createHostExecRunner({ ...deps, askPolicy: () => 'exempt' as const })
    const { ctx, asked } = makeCtx()
    expect((await run({ command: 'sudo rm -rf /var/log' }, ctx)).error).toBe('redline')
    expect(asked).toHaveLength(0)
  })

  it('免问跳过的只有闸 ④:能力位关着照样 caps-off', async () => {
    const run = createHostExecRunner({ ...deps, hostExecEnabled: () => false, askPolicy: () => 'exempt' as const })
    expect((await run({ command: 'npm run e2e' }, makeCtx().ctx)).error).toBe('caps-off')
  })

  it('免问跳过的只有闸 ④:镜像路径撞上真项目照样拒(不 rsync、不 --delete)', async () => {
    const run = createHostExecRunner({
      ...deps,
      knownProjectDirs: () => ['/Users/me/workspace/selena-verify'],
      askPolicy: () => 'exempt' as const
    })
    expect((await run({ command: 'npm run e2e' }, makeCtx().ctx)).error).toBe('bad-verify-dir')
  })

  // 2026-09-17 这条掉了个头。**原来**钉的是「免确认那行照写命令全文」;现在钉的是它
  //   **只回答自己那个问题**(为什么没弹卡 + 跑在哪),命令全文归紧随其后的「开始」那条。
  //   理由是同一条命令原先在同一屏上出现三次:运行卡的 `hostrun__cmd`、免确认、开始。
  //   ⚠️ 没有被放宽的是"免问之后仍然留得下痕":`cwd` 还在,而命令全文在 `[host-exec] 开始`
  //      那条上(它还带 why)。这里测不到那条 —— 沙箱里没有真 VM,rsync 必然失败,走不到
  //      「开始」;它的存在由上面那一批闸测试之外的真机路径兜着。
  it('免问那行只说「为什么没弹卡」和 cwd —— 命令全文不在这儿重复第三遍', async () => {
    const run = createHostExecRunner({ ...deps, askPolicy: () => 'exempt' as const })
    const { ctx, audited } = makeCtx()
    await run({ command: 'SELENA_E2E_FOREGROUND=1 node e2e/magit-probe.mjs' }, ctx)
    const line = audited.find((l) => l.includes('免确认'))
    expect(line).toBeDefined()
    expect(line).toContain('放行名单')
    expect(line).toContain('/Users/me/workspace/selena-verify')
    expect(line).not.toContain('magit-probe.mjs')
  })

  // ★ 审计的**给人看的那一面**(2026-09-17)。少了它,这几件事在时间线上就退回成一行灰字,
  //   和「正在载入历史…」同重 —— 而它们是事后唯一能回答"她刚在我机器上做了什么"的东西。
  it('★ 闸类审计都带上结构:一句人话 + 字段(免确认 / 红线两档抽查)', async () => {
    const run = createHostExecRunner({ ...deps, askPolicy: () => 'exempt' as const })
    const { ctx, guards } = makeCtx()
    await run({ command: 'npm run e2e', why: '验一下那个探针' }, ctx)
    const exempt = guards.find((g) => g.what.includes('没有问你'))
    expect(exempt).toMatchObject({ what: '这次没有问你 · 放行名单' })
    expect(exempt?.meta).toEqual([{ k: 'cwd', v: '/Users/me/workspace/selena-verify' }])

    const { ctx: ctx2, guards: g2 } = makeCtx()
    await createHostExecRunner({ ...deps, askPolicy: () => 'exempt' as const })(
      { command: 'sudo rm -rf /var/log' },
      ctx2
    )
    const red = g2.find((g) => g.what.includes('红线'))
    expect(red).toMatchObject({ what: '红线拦截 · 没有执行' })
    // 命令全文归 meta,不再和那句人话糊在一行里。
    expect(red?.meta?.[0]).toEqual({ k: '命令', v: 'sudo rm -rf /var/log' })
  })
})

describe('失败行抽取', () => {
  it('从尾巴里捞出 FAIL / ✘ 那几类行,并剥掉 ANSI', () => {
    const out = ['ok 一切正常', '[31m✘ e2e/foo.spec.ts:12 崩了[0m', 'FAIL src/bar.test.ts', '普通日志'].join('\n')
    const f = extractFailures(out)
    expect(f).toEqual(['✘ e2e/foo.spec.ts:12 崩了', 'FAIL src/bar.test.ts'])
  })

  it('捞不到就不给这个字段(agent 照样有 tail 可读)', () => {
    expect(extractFailures('全部通过\n耗时 3s')).toBeUndefined()
  })

  it('最多 20 条 —— 一次全崩不该把回包撑爆', () => {
    const many = Array.from({ length: 50 }, (_, i) => `FAIL case-${i}`).join('\n')
    expect(extractFailures(many)).toHaveLength(20)
  })
})

describe('准备脚本与阶段哨兵', () => {
  it('脚本把用户命令原样放在最后一行 —— 中间任何一步都不许改写它', () => {
    const s = buildHostExecScript('npm run e2e -- --grep "a b"')
    expect(s.endsWith('\nnpm run e2e -- --grep "a b"')).toBe(true)
  })

  it('三个阶段哨兵都在,且顺序是 deps → build → exec', () => {
    const s = buildHostExecScript('true')
    const seen = [...s.matchAll(/__p (deps|build|exec)/g)].map((m) => m[1])
    expect(seen).toEqual(['deps', 'build', 'exec'])
  })

  it('依赖那步靠 lock 文件的 sha 比对,没有 package-lock.json 就整段跳过', () => {
    const s = buildHostExecScript('true')
    expect(s).toContain('if [ -f package-lock.json ]')
    expect(s).toContain('npm ci || exit 92')
  })

  // ── build 那步按命令分档(2026-09-09)──────────────────────────────────────────
  //
  // 起因:`npm run dev` 压根不读 `out/`(electron-vite dev 自己现打 main/preload、renderer
  // 走 dev server),而 rsync `-a` 保 mtime ⇒ "改完代码去点调试"必然触发一趟全量 build。
  // 实测那趟里光 `build:mobile` 一段就 9.49s,而且会被并发会话写到一半的 typecheck 错误
  // 打挂成退出码 93 —— dev 于是根本起不来。判据在 `shared/run-commands.ts`,这里钉脚本形状。

  it('★ npm run dev:整段 build 不进脚本(那趟对它是纯浪费)', () => {
    const s = buildHostExecScript('npm run dev')
    expect(s).not.toContain('build-if-stale')
    expect(s).not.toContain('exit 93')
  })

  it('★ 跳过时**打一行说明**,不做静默跳过', () => {
    // 静默跳过会把"我明明改了代码,它怎么没重新构建"变成查不出来的问题。
    expect(buildHostExecScript('npm run dev')).toContain('跳过 build')
  })

  it('跳过 build 时三个哨兵照旧齐全 —— lastPhase/classifyFailure 的阶段序列不许变形', () => {
    const s = buildHostExecScript('npm run dev')
    expect([...s.matchAll(/__p (deps|build|exec)/g)].map((m) => m[1])).toEqual(['deps', 'build', 'exec'])
  })

  it('★ npm start 照旧 build —— 它真的读 out/,跳过就是静默跑上一版的产物', () => {
    const s = buildHostExecScript('npm start')
    expect(s).toContain('node e2e/build-if-stale.mjs || exit 93')
  })

  it('e2e 与认不出的命令照旧 build', () => {
    expect(buildHostExecScript('npm run e2e')).toContain('build-if-stale')
    expect(buildHostExecScript('frobnicate')).toContain('build-if-stale')
  })

  // ★ 这一条是**真把脚本喂给 shell** 做语法检查(`-n` 只解析不执行)。上面那些 `toContain`
  //   看的是"某几个字在不在",而脚本是被 `.join()` 拼出来的 —— 分隔符错了字全在、脚本却
  //   一行都跑不了。2026-08-25 就是这样炸的:`'; '` 连接拼出 `then;` 和 `;;`,pty 里
  //   `zsh:1: parse error`,退出码 1。判据必须是"shell 认不认",不能是"我觉得像不像"。
  //
  //   两种 shell 都过一遍:pty 用的是 `$SHELL`(见 terminal.ts 的 commandShell),那是用户
  //   的东西,mac 上默认 zsh、别人可能是 bash。`;;` 恰好是**只有 zsh 报错**的那一类。
  //   ⚠️ 只挑**这台机器上真有**的那几个:开发机是 Linux 容器时 `/bin/zsh` 根本不存在,
  //      写死两个的话这一条在那儿永远红(2026-08-27 实测 `ENOENT`)。但"挑不到就不跑"会让它
  //      静默变空转,所以下面单独钉一条"至少得有一个"。
  const SHELLS = ['/bin/zsh', '/bin/bash'].filter((p) => existsSync(p))

  it('★ 至少有一种 shell 能拿来解析 —— 一个都没有的话上面那条是空转的', () => {
    expect(SHELLS.length).toBeGreaterThan(0)
  })

  // ⚠️ 这条 2026-09-04 在自举重装的单测闸上挂满超时(先是 vitest 默认的 5s,提到 30s 照样挂),
  //    而**真因至今没查实**。下面这些是已经**实测排除**掉的,不是推断 —— 写下来是为了让下一个
  //    撞见它的人别再把这几条重走一遍:
  //      · 不是 zsh 起得慢 —— `/usr/bin/time -p /bin/zsh -n </dev/null` 空载三次都是 0.00s;
  //        这台 mac 上没有 `/etc/zshenv`,`~/.zshenv` 是 oh-my-zsh 那份,加不加都一样快。
  //        (我一开始就是照"启动文件重"这个方向把超时从 5s 提到 30s 的 —— 拧错了旋钮。)
  //      · 不是喂法 —— 探针 `e2e/zsh-stdin-probe.mjs` 把 stdin 小脚本 / stdin 100KB 脚本 /
  //        临时文件当参数 / `zsh -f`(跳过启动文件)/ `bash -n` 五种排列都量过,5~46ms。
  //        管道缓冲区(mac 上 64KB)撑满也不死锁。
  //      · 不是 launchd 那个环境 —— 同一支探针 `launchctl submit` 派出去(ppid=1、无控制终端、
  //        stdin 非 tty)跑了 4 轮共 18 次测量,全在毫秒级。
  //    唯一没能复现的条件是**launchd + 309 个 vitest worker 满载**(那一轮整体 109s,而同一份
  //    代码走宿主执行通道是 72s —— 差 50%,说明那边确实更挤)。
  //
  //    所以现在的写法不再赌病因,只保证"就算再挂,也要挂得能看懂":
  //      ① `execFile` 自带 15s 硬超时 + **SIGKILL**。SIGKILL 不是可选项:默认的 SIGTERM 会被
  //         卡住的子进程排进队里不处理,超时就形同虚设(2026-09-04 起真 Electron 探针时栽过
  //         一次,那个探针后来因为验的功能被删而一起删了,但这条坑本身跟那次改动无关)。
  //         失败信息于是是 `KILLED …`,而不是 vitest 那句没有信息量的 "Test timed out"。
  //      ② `p.stdin` 拿不到时**明确报出来**。原来写的是 `p.stdin?.end(s)` —— stdin 万一是 null,
  //         这行静默什么都不做,而 shell 在等一个永远不来的 EOF,外表和"挂住"一模一样。
  //      ③ `execFile` 挪成文件顶部的静态 import。原来是测试体内 `await import('node:child_process')`,
  //         满载时 vitest 的模块运行器要为它走一趟 RPC,而那正好落在被计时的区间里 ——
  //         这是目前**最像**的一条嫌疑,但没证实,所以只当顺手消除变量,不当结论。
  // ⚠️ **两种脚本形状都要过这一闸**:2026-09-09 起 build 那段会按命令跳过(见上面那组),
  //    跳过那一档插的是一行 `printf`,是**另一份**脚本 —— 只检"照旧 build"那份等于漏检一半。
  const SCRIPT_SHAPES = SHELLS.flatMap((sh) => [
    [sh, '照旧 build', 'npm run build'] as const,
    [sh, '跳过 build', 'npm run dev'] as const
  ])

  it.each(SCRIPT_SHAPES)(
    '准备脚本在 %s 里语法是合法的(%s 那一档,-n 解析)',
    async (sh, _shape, cmd) => {
      const s = buildHostExecScript(cmd)
      // 脚本走 stdin,不落临时文件 —— `-n` 从 stdin 读和从文件读是同一个解析器(探针实测两者同速)。
      const r = await new Promise<{ code: number | string; err: string; killed: boolean }>((resolve) => {
        // ⚠️ 2026-10-19:`reinstall-detached.sh` 的单测闸正是在 launchd + 满载并发下跑这条 ——
        //    就是上面注释里"唯一没能复现"的那个条件,这里撞上了。15s/30s 没改掉根因(依旧没查实),
        //    只是给满载下的资源争用多留点余量,降低闸上误杀的概率。
        const p = execFile(sh, ['-n'], { timeout: 25_000, killSignal: 'SIGKILL' }, (e, _o, stderr) =>
          resolve({
            code: e ? ((e as { code?: number }).code ?? 'ERR') : 0,
            err: stderr,
            killed: (e as { killed?: boolean } | null)?.killed === true
          })
        )
        if (!p.stdin) {
          resolve({ code: 'NO-STDIN', err: 'execFile 没给出 stdin —— 脚本一个字节都没喂进去', killed: false })
          return
        }
        p.stdin.on('error', (e) => resolve({ code: 'STDIN-ERR', err: String(e), killed: false }))
        p.stdin.end(s)
      })
      expect(`${r.killed ? 'KILLED(25s 没跑完) ' : ''}${r.code} ${r.err}`.trim()).toBe('0')
    },
    40_000
  )

  // ── npm ci 的跨进程锁(2026-12-12)──────────────────────────────────────────────
  //
  // 现场:两个会话前后脚 run_on_host,两边都判"戳不对",两个 npm ci 同时对着同一个
  // node_modules;失败那趟回滚把成功那趟装的包删光,戳却留着 —— 此后每趟都跳过 npm ci 直接
  // build 挂掉。这组是**真起 shell 跑整段脚本**,`npm` 换成 PATH 上的假货:它记一行 start、
  // 睡一下、再记一行 end。有锁 + 锁内重读戳 ⇒ 日志只有一对 start/end;没锁 ⇒ start,start,end,end。
  describe.each(SHELLS)('npm ci 跨进程锁(%s 真跑)', (sh) => {
    let dir = ''
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'selena-depslock-'))
      mkdirSync(join(dir, 'bin'))
      writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3}')
      // 假 npm:只认 ci。sleep 1 足够让第二趟在它装到一半时进来。
      const fake = join(dir, 'bin', 'npm')
      writeFileSync(fake, '#!/bin/sh\necho start >> npm.log\nsleep 1\nmkdir -p node_modules/pkg\necho end >> npm.log\n')
      chmodSync(fake, 0o755)
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))

    const runScript = (): Promise<{ code: number; out: string }> =>
      new Promise((resolve) => {
        execFile(
          sh,
          ['-c', buildHostExecScript('true')],
          {
            cwd: dir,
            env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}` },
            timeout: 30_000,
            killSignal: 'SIGKILL'
          },
          (e, stdout, stderr) =>
            resolve({ code: e ? Number((e as { code?: number }).code ?? -1) : 0, out: stdout + stderr })
        )
      })
    const npmLog = (): string[] => readFileSync(join(dir, 'npm.log'), 'utf8').trim().split('\n')

    it('★ 两趟同时跑:npm ci 只跑一次,第二趟排队后重读戳就跳过', async () => {
      const [a, b] = await Promise.all([runScript(), runScript()])
      expect([a.code, b.code]).toEqual([0, 0])
      expect(npmLog()).toEqual(['start', 'end'])
      // 排队的那一趟要说出来自己在等谁 —— 不然界面上几分钟没动静,和卡死一样。
      expect(a.out + b.out).toContain('另一趟正在装依赖')
      // 锁用完要还:留着的话下一次 lock 变更会白等 60s。
      expect(existsSync(join(dir, '.selena-out', '.deps-lock'))).toBe(false)
    }, 40_000)

    it('持有者已经死了的残留锁会被收走,而不是永远等下去', async () => {
      // 一个确定不存在的 pid(远超 pid_max)。
      mkdirSync(join(dir, '.selena-out', '.deps-lock'), { recursive: true })
      writeFileSync(join(dir, '.selena-out', '.deps-lock', 'pid'), '999999999')
      const r = await runScript()
      expect(r.code).toBe(0)
      expect(npmLog()).toEqual(['start', 'end'])
      expect(readFileSync(join(dir, 'node_modules', '.selena-deps-stamp'), 'utf8')).toMatch(/^[0-9a-f]{64}$/)
    }, 40_000)

    it('npm ci 失败照旧退 92、不写戳,并且把锁还掉', async () => {
      writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\nexit 1\n')
      const r = await runScript()
      expect(r.code).toBe(92)
      expect(existsSync(join(dir, 'node_modules', '.selena-deps-stamp'))).toBe(false)
      expect(existsSync(join(dir, '.selena-out', '.deps-lock'))).toBe(false)
    }, 40_000)
  })

  // ── Electron 二进制补装(2026-12-23)───────────────────────────────────────────
  //
  // 现场:升 claude-agent-sdk 改了 lock ⇒ 镜像 npm ci ⇒ electron 44 只剩 JS 壳(它没有
  // postinstall),戳却写上了 ⇒ 点调试死在 check:electron「找不到 path.txt」。这组真起 shell,
  // install.js 换成假货:记一行日志(带它看到的 ELECTRON_MIRROR)、睡一下、再照真货的样子写
  // path.txt 和 dist/ 下那个文件。
  describe.each(SHELLS)('Electron 二进制补装(%s 真跑)', (sh) => {
    let dir = ''
    const lock = '{"lockfileVersion":3}'
    const el = (...p: string[]): string => join(dir, 'node_modules', 'electron', ...p)
    const fakeInstall = (body: string): void => {
      mkdirSync(el(), { recursive: true })
      writeFileSync(el('install.js'), body)
    }
    const GOOD_INSTALL = [
      `const fs = require('fs'), path = require('path')`,
      `fs.appendFileSync(path.join(process.cwd(), 'electron.log'), 'install ' + process.env.ELECTRON_MIRROR + '\\n')`,
      `const t = Date.now(); while (Date.now() - t < 800) {}`,
      `fs.mkdirSync(path.join(__dirname, 'dist', 'Electron.app'), { recursive: true })`,
      `fs.writeFileSync(path.join(__dirname, 'dist', 'Electron.app', 'Electron'), '')`,
      `fs.writeFileSync(path.join(__dirname, 'path.txt'), 'Electron.app/Electron')`
    ].join('\n')
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'selena-electron-'))
      mkdirSync(join(dir, 'bin'))
      writeFileSync(join(dir, 'package-lock.json'), lock)
      // 默认戳是对的 —— 现场那个"npm ci 已成功、只缺二进制"的状态。
      mkdirSync(join(dir, 'node_modules'))
      writeFileSync(join(dir, 'node_modules', '.selena-deps-stamp'), createHash('sha256').update(lock).digest('hex'))
      // 假 npm:被调就记一笔。戳对的用例里它一次都不该出现。
      writeFileSync(join(dir, 'bin', 'npm'), '#!/bin/sh\necho ci >> npm.log\n')
      chmodSync(join(dir, 'bin', 'npm'), 0o755)
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))

    const runScript = (cmd = 'true', env: Record<string, string | undefined> = {}): Promise<{ code: number; out: string }> =>
      new Promise((resolve) => {
        const base = { ...process.env }
        delete base.ELECTRON_MIRROR
        execFile(
          sh,
          ['-c', buildHostExecScript(cmd)],
          {
            cwd: dir,
            env: { ...base, ...env, PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}` },
            timeout: 30_000,
            killSignal: 'SIGKILL'
          },
          (e, stdout, stderr) =>
            resolve({ code: e ? Number((e as { code?: number }).code ?? -1) : 0, out: stdout + stderr })
        )
      })
    const log = (f: string): string[] => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').trim().split('\n') : [])

    it('★ 戳对、electron 只剩壳 ⇒ 补装一次,不重跑 npm ci,默认走 npmmirror', async () => {
      fakeInstall(GOOD_INSTALL)
      const r = await runScript()
      expect(r.code).toBe(0)
      expect(log('electron.log')).toEqual(['install https://npmmirror.com/mirrors/electron/'])
      expect(log('npm.log')).toEqual([])
      // check-electron-binary 的两道判据都过:path.txt 在、它指的文件也在。
      expect(existsSync(el('dist', readFileSync(el('path.txt'), 'utf8')))).toBe(true)
      expect(existsSync(join(dir, '.selena-out', '.deps-lock'))).toBe(false)
    }, 40_000)

    it('path.txt 在但它指的文件不在(装了半截)⇒ 也补装', async () => {
      fakeInstall(GOOD_INSTALL)
      writeFileSync(el('path.txt'), 'Electron.app/Electron')
      await runScript()
      expect(log('electron.log')).toHaveLength(1)
    }, 40_000)

    it('已经装好 ⇒ install.js 一次都不跑', async () => {
      fakeInstall(GOOD_INSTALL)
      mkdirSync(el('dist', 'Electron.app'), { recursive: true })
      writeFileSync(el('dist', 'Electron.app', 'Electron'), '')
      writeFileSync(el('path.txt'), 'Electron.app/Electron')
      const r = await runScript()
      expect(r.code).toBe(0)
      expect(log('electron.log')).toEqual([])
      expect(r.out).not.toContain('Electron 二进制缺失')
    }, 40_000)

    it('不是 Electron 项目(没有 node_modules/electron)⇒ 整段不碰', async () => {
      const r = await runScript()
      expect(r.code).toBe(0)
      expect(r.out).not.toContain('Electron')
      expect(existsSync(join(dir, '.selena-out', '.deps-lock'))).toBe(false)
    }, 40_000)

    it('宿主自己配了 ELECTRON_MIRROR ⇒ 听它的', async () => {
      fakeInstall(GOOD_INSTALL)
      await runScript('true', { ELECTRON_MIRROR: 'https://example.invalid/e/' })
      expect(log('electron.log')).toEqual(['install https://example.invalid/e/'])
    }, 40_000)

    it('★ 现场顺序:lock 变了 ⇒ 先 npm ci(装出壳)再补二进制', async () => {
      writeFileSync(join(dir, 'node_modules', '.selena-deps-stamp'), 'stale')
      // 假 npm ci:记一笔,再像真货一样只把 JS 壳(install.js)放进去。
      const installSrc = join(dir, 'install.js.src')
      writeFileSync(installSrc, GOOD_INSTALL)
      writeFileSync(
        join(dir, 'bin', 'npm'),
        `#!/bin/sh\necho ci >> npm.log\necho ci >> electron.log\nmkdir -p node_modules/electron\ncp '${installSrc}' node_modules/electron/install.js\n`
      )
      const r = await runScript()
      expect(r.code).toBe(0)
      expect(log('electron.log')).toEqual(['ci', 'install https://npmmirror.com/mirrors/electron/'])
      expect(existsSync(el('path.txt'))).toBe(true)
    }, 40_000)

    it('★ 补装失败不拦命令:退出码照旧、命令照跑、打一行黄字、锁还掉', async () => {
      fakeInstall('process.exit(1)')
      const r = await runScript('echo RAN-MY-COMMAND')
      expect(r.code).toBe(0)
      expect(r.out).toContain('RAN-MY-COMMAND')
      expect(r.out).toContain('Electron 二进制补装失败')
      expect(existsSync(join(dir, '.selena-out', '.deps-lock'))).toBe(false)
    }, 40_000)

    it('两趟同时跑:install.js 只跑一次,排队那趟进锁后重判就跳过', async () => {
      fakeInstall(GOOD_INSTALL)
      const [a, b] = await Promise.all([runScript(), runScript()])
      expect([a.code, b.code]).toEqual([0, 0])
      expect(log('electron.log')).toHaveLength(1)
    }, 40_000)
  })

  it('lastPhase 取**最后**一条哨兵 —— 输出里三条都在时答案是 exec', () => {
    const out = '··· selena deps ···\n··· selena build ···\n··· selena exec ···\nrunning'
    expect(lastPhase(out)).toBe('exec')
  })

  it('一条哨兵都没有时回 null(比如脚本还没跑起来就被杀了)', () => {
    expect(lastPhase('')).toBeNull()
    expect(lastPhase('boom')).toBeNull()
  })

  it('进了 exec 才失败 ⇒ 不是准备阶段的错,分类回 null(那是她该看的失败)', () => {
    expect(classifyFailure('··· selena deps ···\n··· selena build ···\n··· selena exec ···\nFAIL', 1)).toBeNull()
  })

  it('停在 build 哨兵 ⇒ build-failed', () => {
    expect(classifyFailure('··· selena deps ···\n··· selena build ···\ntsc 炸了', 93)).toBe('build-failed')
  })

  it('停在 deps 哨兵 ⇒ deps-failed', () => {
    expect(classifyFailure('··· selena deps ···\nnpm ERR!', 92)).toBe('deps-failed')
  })

  it('**哨兵优先于退出码** —— 命令自己 exit 92 不会被误报成装依赖失败', () => {
    const out = '··· selena deps ···\n··· selena build ···\n··· selena exec ···\n我自己 exit 92'
    expect(classifyFailure(out, 92)).toBeNull()
  })

  it('一条哨兵都没有时才拿退出码兜底', () => {
    expect(classifyFailure('', 92)).toBe('deps-failed')
    expect(classifyFailure('', 93)).toBe('build-failed')
    expect(classifyFailure('', 1)).toBeNull()
  })
})

describe('后台把手的编号', () => {
  it('同一段会话里 seq 不同就是两路,前缀和 run-ipc 的 `run-` 刻意不撞', () => {
    expect(hostTermId('tab-1', 1)).toBe('hostexec-tab-1-1')
    expect(hostTermId('tab-1', 2)).not.toBe(hostTermId('tab-1', 1))
    expect(hostTermId('tab-1', 1).startsWith('run-')).toBe(false)
  })
})

describe('回合被停', () => {
  it('signal 已经 abort 时,批准后也不会真的开始 —— 走 timeout 分支', async () => {
    const run = createHostExecRunner({
      target: () => TARGET,
      hostExecEnabled: () => true,
      knownProjectDirs: () => [],
      workspaceRoot: '/Users/me/workspace'
    })
    const abort = new AbortController()
    abort.abort()
    const spy = vi.fn()
    const r = await run(
      { command: 'npm run e2e' },
      {
        runId: 'tab-1',
        requestId: 'r1',
        perms: emptyPermRules,
        nodeDir: '/home/dev/work/selena',
        signal: abort.signal,
        ask: async () => {
          spy()
          return { behavior: 'allow' as const }
        }
      }
    )
    // 已 abort ⇒ rsync 那个子进程一起来就被杀 ⇒ 我们报 timeout(而不是谎报成功)。
    expect(r.ok).toBe(false)
    expect(['timeout', 'sync-failed']).toContain(r.error)
  })
})

describe('B 族密码探测(watchPty 的轮询循环,§7.4,task #14)', () => {
  // `watchPty` 的轮询间隔(PHASE_POLL_MS)和静默阈值(SUDO_PROMPT_SILENCE_MS)都是真实毫秒数
  // (1000/1500),挨个真等太慢也太脆 —— 全程假钟,靠 `vi.advanceTimersByTimeAsync` 推进。
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** 一个最小的假 pty:`output` 靠直接改 `state.out`,`write` 把写进去的字节记下来。 */
  function makeFakeTermIo(): {
    io: HostTermIo
    state: { out: string; alive: boolean }
    writes: string[]
    fireExit: (code: number) => void
  } {
    const state = { out: '', alive: true }
    const writes: string[] = []
    let onExit: ((info: { code: number; reason: 'exit' | 'signal' }) => void) | null = null
    const io: HostTermIo = {
      start: (opts) => {
        onExit = opts.onExit
        return true
      },
      stop: () => {
        state.alive = false
      },
      output: () => state.out,
      alive: () => state.alive,
      write: (_termId, data) => {
        writes.push(data)
        return true
      }
    }
    return {
      io,
      state,
      writes,
      fireExit: (code) => {
        state.alive = false
        onExit?.({ code, reason: 'exit' })
      }
    }
  }

  function makeWatchCtx(
    opts: { requestAskpassPassword?: (info: SudoAskpassRequest, signal: AbortSignal) => Promise<string | null> } = {}
  ): { ctx: HostExecContext; audited: string[] } {
    const audited: string[] = []
    const abort = new AbortController()
    const ctx: HostExecContext = {
      runId: 'r1',
      requestId: 'req-1',
      ask: async () => ({ behavior: 'deny' }),
      signal: abort.signal,
      perms: emptyPermRules,
      nodeDir: '/x',
      audit: (line: string) => audited.push(line),
      ...(opts.requestAskpassPassword ? { requestAskpassPassword: opts.requestAskpassPassword } : {})
    }
    return { ctx, audited }
  }

  /** 推进到"命令已经进了 exec 阶段"那一刻 —— 大多数用例的公共前置,这一步本身不该触发弹卡。 */
  async function enterExecPhase(term: ReturnType<typeof makeFakeTermIo>): Promise<void> {
    term.state.out = '\n··· selena exec ···\n'
    await vi.advanceTimersByTimeAsync(1000)
  }

  const RUN_OPTS = { verifyDir: '/verify', label: 'sudo apt install x', detachAfterMs: 60_000, totalMs: 120_000 }

  it('裸 sudo + 静默超阈值 + 尾行撞上白名单 → 弹卡要密码,拿到后原样写回 pty(带换行)', async () => {
    const term = makeFakeTermIo()
    // ⚠️ **holder 对象,不是裸 `let`**(和 `headless-askpass.test.ts` 同一个写法):TS 对"只在
    //    嵌套闭包里被赋值过一次的 `let`"有一个narrow-to-null 的坑 —— 读取点会被收窄成
    //    `never`(实测复现:`resolvePw?.(...)` 报「Type never has no call signatures」,
    //    和本文件的配置无关)。包进对象属性就不会被那套收窄逻辑盯上。
    const holder: { resolve: ((v: string | null) => void) | null } = { resolve: null }
    const askCalls: SudoAskpassRequest[] = []
    const { ctx, audited } = makeWatchCtx({
      requestAskpassPassword: (info) => {
        askCalls.push(info)
        return new Promise<string | null>((res) => {
          holder.resolve = res
        })
      }
    })

    const p = watchPty(term.io, 'hostexec-r1-1', { ...RUN_OPTS, script: 'sudo apt install x', command: 'sudo apt install x', ctx })

    await enterExecPhase(term)
    expect(askCalls).toHaveLength(0) // 还没出现提示符,不该问

    term.state.out += 'Password: '
    // 提示符刚出现那一刻(字节数刚变)不算"静默"—— 还要再等够 SUDO_PROMPT_SILENCE_MS。
    await vi.advanceTimersByTimeAsync(1000)
    expect(askCalls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(2000)
    expect(askCalls).toHaveLength(1)
    expect(askCalls[0].commandPreview).toBe('sudo apt install x')
    expect(askCalls[0].kind).toBe('sudo')
    expect(askCalls[0].attempt).toBe(1)
    expect(askCalls[0].maxAttempts).toBe(3)
    // H 注入器恒在这台 mac 上跑,不是 N 那种要判归属的场景。
    expect(askCalls[0].target).toMatchObject({ scope: 'local' })

    holder.resolve?.('hunter2')
    await vi.advanceTimersByTimeAsync(0)
    expect(term.writes).toEqual(['hunter2\n'])
    // §6.5 硬性:审计只记事实,绝不记密码本身。
    expect(audited.some((l) => l.includes('已提供'))).toBe(true)
    expect(audited.every((l) => !l.includes('hunter2'))).toBe(true)

    term.fireExit(0)
    await p
  })

  it('★ 中文提示符「密码：」也武装 —— 白名单里写着它,但原先的 `\\b` 让它一次都没认出来过', async () => {
    const term = makeFakeTermIo()
    const askCalls: SudoAskpassRequest[] = []
    const { ctx } = makeWatchCtx({
      requestAskpassPassword: (info) => {
        askCalls.push(info)
        return Promise.resolve('hunter2')
      }
    })
    const p = watchPty(term.io, 'hostexec-r1-zh', { ...RUN_OPTS, script: 'sudo apt install x', command: 'sudo apt install x', ctx })
    await enterExecPhase(term)
    term.state.out += '密码：'
    await vi.advanceTimersByTimeAsync(3000)
    expect(askCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(term.writes).toEqual(['hunter2\n'])
    term.fireExit(0)
    await p
  })

  it('没有裸 sudo 的命令:尾行长得再像提示符也不武装,一次都不问', async () => {
    const term = makeFakeTermIo()
    const askCalls: unknown[] = []
    const { ctx } = makeWatchCtx({
      requestAskpassPassword: (info) => {
        askCalls.push(info)
        return Promise.resolve(null)
      }
    })
    const p = watchPty(term.io, 'hostexec-r1-2', { ...RUN_OPTS, script: 'npm run e2e', command: 'npm run e2e', ctx })
    await enterExecPhase(term)
    term.state.out += 'Password: '
    await vi.advanceTimersByTimeAsync(5000)
    expect(askCalls).toHaveLength(0)
    term.fireExit(0)
    await p
  })

  it('控制面没接 requestAskpassPassword:检测到提示符也不动作,fail-silent 不是回归', async () => {
    const term = makeFakeTermIo()
    const { ctx, audited } = makeWatchCtx()
    const p = watchPty(term.io, 'hostexec-r1-3', { ...RUN_OPTS, script: 'sudo apt install x', command: 'sudo apt install x', ctx })
    await enterExecPhase(term)
    term.state.out += 'Password: '
    await vi.advanceTimersByTimeAsync(5000)
    expect(term.writes).toHaveLength(0)
    expect(audited).toHaveLength(0)
    term.fireExit(0)
    await p
  })

  it('同一段静默不会被重复问(按字节数去重,不是按提示符文本)', async () => {
    const term = makeFakeTermIo()
    const askCalls: unknown[] = []
    const { ctx } = makeWatchCtx({
      requestAskpassPassword: (info) => {
        askCalls.push(info)
        return new Promise<string | null>(() => {}) // 故意不 resolve —— 这条用例只关心问了几次
      }
    })
    const p = watchPty(term.io, 'hostexec-r1-4', { ...RUN_OPTS, script: 'sudo apt install x', command: 'sudo apt install x', ctx })
    await enterExecPhase(term)
    term.state.out += 'Password: '
    await vi.advanceTimersByTimeAsync(3000)
    expect(askCalls).toHaveLength(1)
    // 再等很久,输出字节数没有变化 —— 不该追加第二次询问。
    await vi.advanceTimersByTimeAsync(10_000)
    expect(askCalls).toHaveLength(1)
    term.fireExit(0)
    await p
  })

  it('★ sudo 答错重试:提示符文本逐字节相同,但字节数增长过 → 算新的一轮,会再问一次', async () => {
    const term = makeFakeTermIo()
    const resolvers: Array<(v: string | null) => void> = []
    const askCalls: SudoAskpassRequest[] = []
    const { ctx } = makeWatchCtx({
      requestAskpassPassword: (info) => {
        askCalls.push(info)
        return new Promise<string | null>((res) => resolvers.push(res as (v: string | null) => void))
      }
    })
    const p = watchPty(term.io, 'hostexec-r1-5', { ...RUN_OPTS, script: 'sudo apt install x', command: 'sudo apt install x', ctx })
    await enterExecPhase(term)
    term.state.out += 'Password: '
    await vi.advanceTimersByTimeAsync(3000)
    expect(askCalls).toHaveLength(1)
    resolvers[0]?.('wrong-pw')
    await vi.advanceTimersByTimeAsync(0)
    // sudo 自己打回「Sorry, try again.」再吐一遍一模一样的提示符文本 —— 字节数变了,
    // 字符串和第一次**逐字相同**。按文本去重会把这次误判成"还是上次那次没结束",漏问。
    term.state.out += '\nSorry, try again.\nPassword: '
    await vi.advanceTimersByTimeAsync(3000)
    expect(askCalls).toHaveLength(2)
    expect(askCalls[1].attempt).toBe(2)
    term.fireExit(0)
    await p
  })

  it('重试上限(3 次)用光就不再问,不是卡死也不是报错', async () => {
    const term = makeFakeTermIo()
    const askCalls: unknown[] = []
    const { ctx } = makeWatchCtx({
      requestAskpassPassword: (info) => {
        askCalls.push(info)
        return Promise.resolve(null) // 每次都当场取消,逼它一直往下一轮走
      }
    })
    const p = watchPty(term.io, 'hostexec-r1-6', { ...RUN_OPTS, script: 'sudo apt install x', command: 'sudo apt install x', ctx })
    await enterExecPhase(term)
    for (let i = 0; i < 5; i++) {
      term.state.out += `\n[attempt ${i}]\nPassword: `
      await vi.advanceTimersByTimeAsync(3000)
    }
    expect(askCalls).toHaveLength(3)
    term.fireExit(0)
    await p
  })

  // P6(2026-10-20,H+S 组合,§7.3/§7.4,task #20):`ssh vmB sudo …` 里的 `sudo` 字面量
  // 同样会让 `containsBareSudo` 命中,但这个提示符是 **vmB** 弹出来的,密码不该按
  // `localCredentialTarget()` 发给这台 mac —— 这是 §6.1 要堵的误报,归属判成 remote 时
  // B 族必须整个不武装(ssh 对端那一半交给 S 注入器,见下面「P6 · H+S 组合」那组)。
  it('ssh 对端的 sudo:归属是 remote → 不武装 B 族,一次都不问(就算尾行撞上提示符白名单)', async () => {
    const term = makeFakeTermIo()
    const askCalls: unknown[] = []
    const { ctx } = makeWatchCtx({
      requestAskpassPassword: (info) => {
        askCalls.push(info)
        return Promise.resolve('hunter2')
      }
    })
    const p = watchPty(term.io, 'hostexec-r1-7', {
      ...RUN_OPTS,
      script: 'ssh vmb.internal sudo systemctl restart x',
      command: 'ssh vmb.internal sudo systemctl restart x',
      ctx
    })
    await enterExecPhase(term)
    term.state.out += 'Password: '
    await vi.advanceTimersByTimeAsync(5000)
    expect(askCalls).toHaveLength(0)
    expect(term.writes).toHaveLength(0)
    term.fireExit(0)
    await p
  })
})

// P6(2026-10-20,§7.3/§7.4,场景 5:VM A → VM B 经 run_on_host,task #20)——
// 「H+S 组合」:`run_on_host` 收到的命令本身就是 `ssh vmB sudo …` 时,不走上面那组的 B 族
// (已经钉过「归属 remote 就不武装」),而是复用 S 注入器(`sudo-askpass-ssh.ts`,场景 2/7
// 用的同一份改写逻辑)把命令本身换成 `-R` 反向转发 + 对端现写 helper 的形状,再交给 pty 跑。
// 这里只钉「命令确实被换了」和「没有凭据总线时原样放行」两条 —— S 注入器自己的改写细节、
// token 校验、重试上限已经在 `sudo-askpass-ssh.test.ts` 里钉过,不在这儿重复。
describe('P6 · H+S 组合(ssh 对端 sudo 复用 S 注入器改写命令,§7.3/§7.4,task #20)', () => {
  const deps = {
    target: NO_RSYNC, // reuse 命中时根本不会调用它
    hostExecEnabled: () => true,
    knownProjectDirs: () => [] as string[]
  }

  let tmp = ''
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'selena-hx-ssh-'))
    // nodeDir 走 makeCtx 的默认值(/home/dev/work/selena)⇒ 镜像是 <tmp>/selena-verify,
    // 预先建出来 + sync:'reuse' 就能跳过 rsync,直接走到「起 pty」这一步(和「sync=reuse」
    // 那组同一个手法)。
    mkdirSync(join(tmp, 'selena-verify'), { recursive: true })
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  /** 只关心最终喂给 pty 的那条命令文本长什么样,立刻报退出,不卡在 watchPty 的轮询上。 */
  function fakeTermCapturingCommand(): { io: HostTermIo; captured: { command: string } } {
    const captured = { command: '' }
    const io: HostTermIo = {
      start: (opts) => {
        captured.command = opts.command
        queueMicrotask(() => opts.onExit({ code: 0, reason: 'exit' }))
        return true
      },
      stop: () => {},
      output: () => '',
      alive: () => false,
      write: () => true
    }
    return { io, captured }
  }

  it('ssh 对端 sudo + 接了凭据总线 → 命令被 S 注入器改写(带 -R 反向转发 + 一次性 token)', async () => {
    const run = createHostExecRunner({ ...deps, workspaceRoot: tmp })
    const { ctx, asked } = makeCtx({ decision: { behavior: 'allow' } })
    const { io, captured } = fakeTermCapturingCommand()
    await run(
      { command: 'ssh vmb.internal sudo systemctl restart x', sync: 'reuse' },
      { ...ctx, term: io, requestAskpassPassword: async () => null }
    )
    // 两张卡都弹了(forceAsk 确认 + 闸④),和「闸②-forceAsk 窄口」那组的既有断言同一个判据。
    expect(asked.length).toBe(2)
    expect(captured.command).toContain('-R ')
    expect(captured.command).toContain('SELENA_ASKPASS_TOKEN')
    expect(captured.command).toContain('vmb.internal')
    // 裸命令整体已经不在了——它被包进了改写后的 remoteSetup 里,不是原样追加在脚本末尾。
    expect(captured.command.trim().endsWith('ssh vmb.internal sudo systemctl restart x')).toBe(false)
  })

  it('控制面没接凭据总线 → 原样放行,不强行改写(fail-safe,不是回归)', async () => {
    const run = createHostExecRunner({ ...deps, workspaceRoot: tmp })
    const { ctx } = makeCtx({ decision: { behavior: 'allow' } })
    const { io, captured } = fakeTermCapturingCommand()
    await run({ command: 'ssh vmb.internal sudo systemctl restart x', sync: 'reuse' }, { ...ctx, term: io })
    expect(captured.command.trim().endsWith('ssh vmb.internal sudo systemctl restart x')).toBe(true)
  })

  it('本机裸 sudo(非 ssh)不受影响:命令原样追加在脚本末尾,照旧走 B 族', async () => {
    const run = createHostExecRunner({ ...deps, workspaceRoot: tmp })
    const { ctx } = makeCtx({ decision: { behavior: 'allow' } })
    const { io, captured } = fakeTermCapturingCommand()
    await run(
      { command: 'sudo apt install x', sync: 'reuse' },
      { ...ctx, term: io, requestAskpassPassword: async () => null }
    )
    expect(captured.command.trim().endsWith('sudo apt install x')).toBe(true)
  })
})

// 设置→扩展「agent 命令用的 shell」(shared/agent-shell.ts)。runner 现读 `deps.agentShell`,
// pty 和降级两条路都要用上它 —— 只接一条的下场是"窗口开着跑 bash、关着跑 zsh"。
describe('agent shell:pty / 降级两条路都换 shell,配错时第一行说出来', () => {
  const deps = {
    target: NO_RSYNC,
    hostExecEnabled: () => true,
    knownProjectDirs: () => [] as string[],
    askPolicy: () => 'exempt' as const
  }
  let tmp = ''
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'selena-hx-shell-'))
    mkdirSync(join(tmp, 'selena-verify'), { recursive: true })
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  function capturingTerm(): { io: HostTermIo; seen: { command: string; shellFile?: string }[] } {
    const seen: { command: string; shellFile?: string }[] = []
    const io: HostTermIo = {
      start: (opts) => {
        seen.push({ command: opts.command, ...(opts.shellFile ? { shellFile: opts.shellFile } : {}) })
        queueMicrotask(() => opts.onExit({ code: 0, reason: 'exit' }))
        return true
      },
      stop: () => {},
      output: () => '',
      alive: () => false,
      write: () => true
    }
    return { io, seen }
  }

  it('没配:pty 拿不到 shellFile,脚本第一行也不多一句(= 以前)', async () => {
    const run = createHostExecRunner({ ...deps, workspaceRoot: tmp, agentShell: () => ({ path: '', resolved: null, problem: null }) })
    const { ctx } = makeCtx()
    const { io, seen } = capturingTerm()
    await run({ command: 'true', sync: 'reuse' }, { ...ctx, term: io })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.shellFile).toBeUndefined()
    expect(seen[0]!.command).toBe(buildHostExecScript('true'))
  })

  it('配了可用的 → pty 拿到 shellFile', async () => {
    const run = createHostExecRunner({
      ...deps,
      workspaceRoot: tmp,
      agentShell: () => ({ path: '/opt/homebrew/bin/bash', resolved: '/opt/homebrew/bin/bash', problem: null })
    })
    const { ctx } = makeCtx()
    const { io, seen } = capturingTerm()
    await run({ command: 'true', sync: 'reuse' }, { ...ctx, term: io })
    expect(seen[0]!.shellFile).toBe('/opt/homebrew/bin/bash')
    expect(seen[0]!.command).toBe(buildHostExecScript('true'))
  })

  it('★ 配了但不可用 → 照常跑在 $SHELL,第一行点名说出来', async () => {
    const run = createHostExecRunner({
      ...deps,
      workspaceRoot: tmp,
      agentShell: () => ({ path: '/gone/bash', resolved: null, problem: '这个路径不存在,或者不可执行' })
    })
    const { ctx } = makeCtx()
    const { io, seen } = capturingTerm()
    await run({ command: 'true', sync: 'reuse' }, { ...ctx, term: io })
    expect(seen[0]!.shellFile).toBeUndefined()
    const first = seen[0]!.command.split('\n')[0]!
    expect(first).toMatch(/^printf /)
    expect(first).toContain('/gone/bash')
    expect(seen[0]!.command.endsWith(buildHostExecScript('true'))).toBe(true)
  })

  // ★ 降级那条路(没有窗口):真起进程,file 必须是配置的那个 shell。用一个不存在的
  //   override 路径当探针 —— spawn 它就 ENOENT,错误原文里带着它的名字。
  it('★ 降级路径(没窗口)spawn 的就是配置的 shell', async () => {
    const before = process.env['SHELL']
    process.env['SHELL'] = '/bin/sh'
    try {
      const probe = join(tmp, 'probe-dir', 'bash')
      const run = createHostExecRunner({ ...deps, workspaceRoot: tmp, agentShell: () => ({ path: probe, resolved: probe, problem: null }) })
      const { ctx } = makeCtx()
      // shell-env 缓存没热:走 `$SHELL -l -c 'exec "$1" …' _ <probe> <script>` 接力,
      // exec 一个不存在的文件 ⇒ /bin/sh 报出 probe 路径、非零退出。
      const r = await run({ command: 'true', sync: 'reuse' }, ctx)
      expect(r.ok).toBe(false)
      expect(r.tail ?? '').toContain(probe)
    } finally {
      if (before === undefined) delete process.env['SHELL']
      else process.env['SHELL'] = before
    }
  })
})
