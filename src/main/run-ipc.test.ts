// run 域 handler 的闸(照 git-ipc.test.ts 那套:mock 掉 electron 收集 handler,再直接调)。
//
// 这里最要紧的一条是**注入面**:`run:start` 收到的是一个 id,不是一条命令行。主进程 spawn
// 的字符串永远来自这个项目自己的命令表 —— 渲染层递一个 `npm::rm -rf /` 进来必须被拒掉,
// 而不是被当成"没见过的命令,那就跑跑看"。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir, tmpdir } from 'os'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()

let userData = ''
// ⚠️ **在工厂里把这一轮的 userData 钉死**,不要写成 `() => userData`(现读那个 let)。
// run-store 的落盘是去抖的(~250ms),而每个用例结束就换一个新 userData 并把旧的删掉 ——
// 现读的话,上一轮模块图里那笔迟到的写会用**这一轮**的路径落下去,把上个用例改过的名字
// (「发测试」)带进下一个用例的配置里。机器空闲时看不见,全量跑满负载时偶发一次。
// `vi.resetModules()` 会让这个工厂在下次 import 时重跑,所以每一轮拿到的仍是自己那份。
vi.mock('electron', () => {
  const mine = userData
  return {
    app: { getPath: () => mine, getAppPath: () => '/repo' },
    // harness/node-run → colima-node → harness-secrets 也 import electron。纯函数不碰它,
    // 但 import 阶段得有(同 colima-node.test.ts 那段注释)。
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString('utf8')
    },
    ipcMain: {
      handle: (ch: string, cb: Handler) => handlers.set(ch, cb),
      on: (ch: string, cb: Handler) => handlers.set(ch, cb)
    }
  }
})

let proj = ''
/**
 * 这一轮把哪个 harness 当成"这个项目所在的远程节点"。`null` = 本机(绝大多数用例)。
 * ⚠️ 走 `vi.hoisted`:`vi.mock` 的工厂比这个文件的函数体先跑,普通 `let` 会在工厂里撞 TDZ。
 */
const state = vi.hoisted(() => ({ remote: null as string | null }))
vi.mock('./projects', () => ({
  dirForRequest: (pid: unknown) => (pid === 'p1' ? proj : null),
  idForRequest: (pid: unknown) => (pid === 'p1' ? 'p1' : ''),
  // §8.2 / H7:git-run 的 `runOnce` 每条命令都要问一句「这个 cwd 属于哪个远程 harness」。
  // 默认这里的项目是本机临时目录 → null(本机跑)。
  remoteHarnessForPath: () => state.remote,
  // B9:`resolve()` 现在把项目绑的引擎一起定死,下游不再按路径猜。
  harnessForRequest: () => state.remote ?? 'local',
  isRemoteProjectPath: () => state.remote != null
}))

vi.mock('./fanout', () => ({ broadcast: vi.fn() }))

/**
 * 远程那两块的桩。**必须桩掉**:真身会把 registry → driver → SDK 整条链拉进这份单测的
 * 模块图(还有 ssh / colima 的坐标解析),而这里要验的只是 run-ipc 自己的分支。
 * - `catalogRemote`:远程项目的命令表从执行节点上扫回来。`null` = 读不到那台引擎。
 * - `hostExecReady` / `hostPrepFor`:宿主执行通道开没开、准备阶段(rsync 出验证镜像)的结果。
 */
const remoteState = vi.hoisted(() => ({
  /** 那台引擎连不上(三趟隧道往返里的任意一趟失败)。真身此时回 null。 */
  offline: false,
  hostExecOn: false,
  hasRecord: true,
  prep: { ok: true, verifyDir: '/tmp/verify', seq: 1 } as Record<string, unknown>,
  prepCalls: [] as { command: string; nodeDir: string }[]
}))
vi.mock('./run-remote', () => ({
  // 远程节点上的仓库和这台 mac 上这份是同一个 —— 这里就照着本机那份目录扫,扫出来的表
  // 和真身回来的形状完全一致(真身也是 discoverForProject 那套口径,只是走隧道)。
  catalogRemote: async (projectId: string, dir: string, _harnessId: string, force?: boolean) => {
    if (remoteState.offline) return null
    const { catalogFor } = await import('./run-store')
    return catalogFor(projectId, dir, force)
  }
}))
/**
 * 「在 VM 里跑」那一路。**只桩 `nodeRunTargetFor`**(那是唯一要读引擎表的地方),
 * `buildNodeRunCommand` 留真身 —— 命令行拼得对不对由 node-run.test.ts 逐条钉,这里要验的是
 * run-ipc 真的把项目路径 / cwdRel / 长驻位交给了它。桩掉整个模块的话,这条接线就没人守了。
 */
const nodeState = vi.hoisted(() => ({ badTarget: false }))
vi.mock('./harness/node-run', async (orig) => {
  const actual = await orig<typeof import('./harness/node-run')>()
  return {
    ...actual,
    nodeRunTargetFor: (id: string) => {
      if (nodeState.badTarget) throw new Error(`节点「${id}」用的是 ssh 承载,那台机器上没人装 node`)
      return { id, sshConfig: '/cfg/ssh.config', host: 'lima-colima', localPort: 8790, forwardAgent: false, sshConfigLines: [] }
    }
  }
})
vi.mock('./harness/host-prep', () => ({
  hostExecReady: () => remoteState.hostExecOn,
  hostPrepFor: () =>
    remoteState.hasRecord
      ? async (o: { command: string; nodeDir: string }) => {
          remoteState.prepCalls.push({ command: o.command, nodeDir: o.nodeDir })
          return remoteState.prep
        }
      : null
}))

/** 起过的 pty:termId -> spec。node-pty 在单测环境里起不来,整块桩掉。 */
const spawned = new Map<string, Record<string, unknown>>()
const stopped: string[] = []
vi.mock('./terminal', () => ({
  startTerm: (_sender: unknown, spec: { termId: string }) => {
    if (spawned.has(spec.termId)) return false
    spawned.set(spec.termId, spec as unknown as Record<string, unknown>)
    return true
  },
  stopTerm: (_sender: unknown, termId: string) => {
    stopped.push(termId)
    return spawned.delete(termId)
  },
  isTermAlive: (_id: number, termId: string) => spawned.has(termId),
  listTerms: (_id: number, projectId?: string) =>
    [...spawned.entries()]
      .filter(([, s]) => !projectId || s.projectId === projectId)
      .map(([termId, s]) => ({
        termId,
        projectId: String(s.projectId ?? ''),
        startedAt: 0,
        kind: 'build',
        commandId: (s.run as { commandId?: string } | undefined)?.commandId,
        label: (s.run as { label?: string } | undefined)?.label
      }))
}))

const SENDER = { id: 7, isDestroyed: () => false }
const call = async <T>(ch: string, ...args: unknown[]): Promise<T> => {
  const h = handlers.get(ch)
  if (!h) throw new Error(`没有注册 ${ch}`)
  return (await h({ sender: SENDER }, ...args)) as T
}

/**
 * `run:list` / `run:refresh` 回的是 `{ list, error? }` 三态(见 shared/api/run.ts)——
 * 「读不到那台引擎」和「这个项目确实没有命令」在屏幕上都是一条空工具条,必须分开说。
 * 只关心内容的用例走这个,关心 error 的直接 `call` 拿整个对象。
 */
const rows = async (ch: string, pid: unknown): Promise<Row[]> => (await call<{ list: Row[] }>(ch, pid)).list

interface Row {
  id: string
  label: string
  pinned: boolean
  hidden: boolean
  missing: boolean
  confirm: boolean
  labelLocked: boolean
  cwdRel: string
  exec: string
}

/** functree 的布局:根 Makefile + frontend/package.json + 根上的可执行 .sh,**没有根 package.json**。 */
function makeFunctree(): void {
  writeFileSync(
    join(proj, 'Makefile'),
    [
      'SHELL := /bin/bash',
      '.PHONY: deploy deploy-dev build',
      '## deploy    : 部署线上机(web-prod-01) 的 后端+agent',
      'deploy: build',
      '\t@bash scripts/deploy.sh backend prod',
      '## deploy-dev: 部署开发机(dev-box-01) 的 后端+agent',
      'deploy-dev: build',
      '\t@bash scripts/deploy.sh backend dev',
      '## build     : 打包 agent',
      'build:',
      '\t@bash scripts/build_and_upload.sh'
    ].join('\n')
  )
  mkdirSync(join(proj, 'frontend'), { recursive: true })
  writeFileSync(join(proj, 'frontend', 'package.json'), JSON.stringify({ scripts: { 'serve:dev': 'FT_ENV=dev vite' } }))
  writeFileSync(join(proj, 'dev.sh'), '#!/usr/bin/env bash\n# 本地开发编排\n')
  chmodSync(join(proj, 'dev.sh'), 0o755)
}

beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'selena-runipc-'))
  proj = mkdtempSync(join(tmpdir(), 'selena-runproj-'))
  handlers.clear()
  spawned.clear()
  stopped.length = 0
  makeFunctree()
  vi.resetModules()
  const { registerRunHandlers } = await import('./run-ipc')
  registerRunHandlers()
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  rmSync(proj, { recursive: true, force: true })
  state.remote = null
  remoteState.offline = false
  remoteState.hostExecOn = false
  remoteState.hasRecord = true
  remoteState.prep = { ok: true, verifyDir: '/tmp/verify', seq: 1 }
  remoteState.prepCalls.length = 0
  nodeState.badTarget = false
})

describe('run:list —— functree 的布局', () => {
  it('根 Makefile 与 frontend/package.json 都在,各带自己的 cwdRel', async () => {
    const list = await rows('run:list', 'p1')
    const byId = new Map(list.map((c) => [c.id, c]))
    expect(byId.get('make::deploy')?.label).toBe('部署线上机')
    expect(byId.get('make::deploy-dev')?.label).toBe('部署开发机')
    expect(byId.get('npm:frontend:serve:dev')?.cwdRel).toBe('frontend')
    expect(byId.get('sh::dev.sh')?.label).toBe('本地开发编排')
  })

  it('只有打生产的那条要确认', async () => {
    const list = await rows('run:list', 'p1')
    expect(list.find((c) => c.id === 'make::deploy')?.confirm).toBe(true)
    expect(list.find((c) => c.id === 'make::deploy-dev')?.confirm).toBe(false)
  })

  it('不认识的项目 id 给空表,不抛', async () => {
    expect(await call('run:list', 'nope')).toEqual({ list: [] })
    expect(await call('run:list', undefined)).toEqual({ list: [] })
  })

  // ── 远程项目的命令表:从执行节点上扫回来(§8.2 / H7) ──────────────────────────
  it('远程项目也列得出命令 —— 表是从那台引擎上扫回来的', async () => {
    state.remote = 'colima'
    const r = await call<{ list: Row[]; error?: string }>('run:list', 'p1')
    expect(r.error).toBeUndefined()
    expect(r.list.find((c) => c.id === 'npm:frontend:serve:dev')?.cwdRel).toBe('frontend')
  })

  it('★ 引擎连不上时给的是一句话,不是"这个项目没有命令" —— 两者的下一步动作相反', async () => {
    state.remote = 'colima'
    remoteState.offline = true
    const r = await call<{ list: Row[]; error?: string }>('run:list', 'p1')
    expect(r.list).toEqual([])
    expect(r.error).toBeTruthy()
  })
})

describe('run:start —— 注入面', () => {
  it('★ 只认命令表里的 id;伪造的命令行被拒', async () => {
    const bad = await call<{ error?: string }>('run:start', 'npm::rm -rf /', 'p1')
    expect(bad.error).toBe('unknown-command')
    expect(spawned.size).toBe(0)
  })

  // §8.2 / H7:项目绑在远程执行节点上时,工具条这条命令的 cwd 不在这台 mac 上 —— 于是它
  // **在那台 VM 里跑**(下面那个 describe 逐条钉)。这里只钉一件事:不再回 `remote-node`。
  //
  // ⚠️ 2026-08-25 语义翻转。原先这里断言的是「一条都不起、报 remote-node」,那是「起进程
  //    只能起在这台 mac 上」时代的结论。现在有第二条路了,`remote-node` 只剩一种含义:
  //    「你把开关拨到了 Mac 上跑,可那条通道关着」。
  it('★ 远程项目照样跑得起来 —— 不再回 remote-node(那一档已经不是默认答案)', async () => {
    state.remote = 'colima'
    const r = await call<{ termId?: string; error?: string }>('run:start', 'npm:frontend:serve:dev', 'p1')
    expect(r.error).toBeUndefined()
    expect(r.termId).toBe('run-p1-npm:frontend:serve:dev')
  })

  it('远程也照样先认 id —— 伪造的命令行仍旧是 unknown-command', async () => {
    state.remote = 'colima'
    const bad = await call<{ error?: string }>('run:start', 'npm::rm -rf /', 'p1')
    expect(bad.error).toBe('unknown-command')
  })

  it('跑一条真的:termId 确定,exec 与 cwdRel 都从命令表来', async () => {
    const r = await call<{ termId: string; already: boolean }>('run:start', 'npm:frontend:serve:dev', 'p1')
    expect(r).toEqual({ termId: 'run-p1-npm:frontend:serve:dev', already: false })
    const spec = spawned.get('run-p1-npm:frontend:serve:dev')
    expect(spec?.command).toBe('npm run serve:dev')
    expect(spec?.cwdRel).toBe('frontend') // ★ 不带这个,functree 的前端根本起不来
    expect(spec?.projectId).toBe('p1')
  })

  it('长驻命令带 BROWSER=none,一次性的不带', async () => {
    await call('run:start', 'npm:frontend:serve:dev', 'p1')
    await call('run:start', 'make::deploy-dev', 'p1')
    expect(spawned.get('run-p1-npm:frontend:serve:dev')?.env).toEqual({ BROWSER: 'none' })
    expect(spawned.get('run-p1-make::deploy-dev')?.env).toEqual({})
  })

  it('★ 再点一次不新起一路,回一个 already —— 物理上开不出第二个 deploy', async () => {
    const a = await call<{ already: boolean }>('run:start', 'make::deploy', 'p1')
    const b = await call<{ already: boolean }>('run:start', 'make::deploy', 'p1')
    expect(a.already).toBe(false)
    expect(b.already).toBe(true)
    expect(spawned.size).toBe(1)
  })

  it('没有项目 -> no-project', async () => {
    expect(await call<{ error?: string }>('run:start', 'make::deploy', 'nope')).toEqual({ error: 'no-project' })
  })

  it('run:stop 停的是同一个 termId', async () => {
    await call('run:start', 'make::deploy', 'p1')
    await call('run:stop', 'make::deploy', 'p1')
    expect(stopped).toEqual(['run-p1-make::deploy'])
  })
})

// ── 跑手上这个文件(⌥M x x)──
//
// 命令怎么拼在 quickrun.test.ts;这儿守的是:先拼后跑、只认自己拼过的那条、跑在文件所在的那台机器。
describe('run:quick —— 跑手上这个文件', () => {
  it('拼好了只记下,`run:start` 才跑;在文件自己的目录里', async () => {
    const r = await call<{ cmd: Row }>('run:quick', 'scripts/a.py', null, 'p1')
    expect(r.cmd).toMatchObject({ id: 'quick::scripts/a.py', label: 'a.py', confirm: false })
    expect(spawned.size).toBe(0)
    expect(await call('run:start', r.cmd.id, 'p1')).toEqual({ termId: 'run-p1-quick::scripts/a.py', already: false })
    expect(spawned.get('run-p1-quick::scripts/a.py')).toMatchObject({ command: "python3 './a.py'", cwdRel: 'scripts', projectId: 'p1' })
  })

  it('★ 没拼过的 `quick::` 不跑;不是项目里的文件不拼', async () => {
    expect((await call<{ error?: string }>('run:start', 'quick::scripts/a.py', 'p1')).error).toBe('unknown-command')
    expect(await call('run:quick', '../../etc/a.py', null, 'p1')).toEqual({ error: 'bad-path' })
    expect(await call('run:quick', 'a.py', null, 'nope')).toEqual({ error: 'no-project' })
    expect(spawned.size).toBe(0)
  })

  it('★ 远程项目:在节点上跑,开关拨到「在 Mac 上跑」也一样 —— 文件在那边', async () => {
    state.remote = 'colima'
    remoteState.hostExecOn = true
    await call('run:set-on-host', 'p1', true)
    const { cmd } = await call<{ cmd: Row }>('run:quick', 'scripts/a b.py', null, 'p1')
    expect(await call('run:start', cmd.id, 'p1')).toEqual({ termId: 'run-p1-quick::scripts/a b.py', already: false })
    expect(remoteState.prepCalls).toEqual([])
    const spec = spawned.get('run-p1-quick::scripts/a b.py')
    expect(String(spec?.command)).toContain('ssh -tt')
    expect(String(spec?.command)).toContain('python3')
  })
})

// ── 工具条上的按钮走宿主执行(远程项目) ────────────────────────────────────────
//
// 项目在执行节点上、命令要跑的地方不在这台 mac 上,但这台引擎的宿主执行通道开着 —— 那就
// 在这台 mac 的验证镜像里跑(和 agent 的 run_on_host 同一条通道、同一道红线闸)。
// 这里守的是 run-ipc 自己的三件事:**问过才跑**、**答过一次就不再问**、**pty 起在镜像里**。
describe('run:start —— 远程项目 + 宿主执行', () => {
  beforeEach(async () => {
    state.remote = 'colima'
    remoteState.hostExecOn = true
    // ⚠️ 2026-08-25 起这一条是**前提**:工具条上那枚开关拨到「Mac 上跑」,配置里才有
    //    `runOnHost: true`。不拨的话整个 describe 都会走进 VM 那一路(那是新的默认)。
    await call('run:set-on-host', 'p1', true)
  })

  it('★ 没答过那一问:回 needs-host-consent,而且连 rsync 都不发', async () => {
    const r = await call<{ error?: string }>('run:start', 'make::deploy-dev', 'p1')
    expect(r.error).toBe('needs-host-consent')
    expect(spawned.size).toBe(0)
    // rsync 那一步带 --delete,问都没问就先同步一遍是最贵的一种"顺手"。
    expect(remoteState.prepCalls).toEqual([])
  })

  it('带 onHost 就跑:pty 起在验证镜像里,cwdRel 接在后面', async () => {
    const r = await call<{ termId: string; already: boolean }>('run:start', 'npm:frontend:serve:dev', 'p1', {
      onHost: true
    })
    expect(r).toEqual({ termId: 'run-p1-npm:frontend:serve:dev', already: false })
    const spec = spawned.get(r.termId)
    // ★ hostCwd 是终点:terminal.ts 拿到它就不再往下拼 cwdRel,所以这一段必须在这里 join。
    expect(spec?.hostCwd).toBe('/tmp/verify/frontend')
    expect(spec?.projectId).toBe('p1')
    expect(spec?.run).toMatchObject({ commandId: 'npm:frontend:serve:dev', kind: 'dev' })
    expect(spec?.env).toEqual({ BROWSER: 'none' }) // 长驻的照旧不许它自己开浏览器
    expect(spec?.watchUrl).toBe(true)
    // ⚠️ 这一路**不转发端口**:命令就跑在这台 mac 的验证镜像里,那个 5173 本来就在本机。
    //    多此一举地转一遍等于把地址指到一条通向 VM 的管子上 —— 打开的是另一份代码。
    expect(spec?.forwardVia).toBeUndefined()
    expect(remoteState.prepCalls).toEqual([{ command: 'npm run serve:dev', nodeDir: proj }])
  })

  it('★ 一个项目只问一次 —— 答过之后别的按钮直接跑', async () => {
    await call('run:start', 'make::deploy-dev', 'p1', { onHost: true })
    const { __configForTest } = await import('./run-ipc')
    expect(__configForTest('p1').hostExecOk).toBe(true)
    const second = await call<{ termId?: string; error?: string }>('run:start', 'npm:frontend:serve:dev', 'p1')
    expect(second.error).toBeUndefined()
    expect(second.termId).toBe('run-p1-npm:frontend:serve:dev')
  })

  it('★ 已经在跑的那条点第二次:回 already,不再发一趟带 --delete 的 rsync', async () => {
    await call('run:start', 'make::deploy', 'p1', { onHost: true })
    remoteState.prepCalls.length = 0
    const again = await call<{ already: boolean }>('run:start', 'make::deploy', 'p1')
    expect(again.already).toBe(true)
    expect(remoteState.prepCalls).toEqual([])
    expect(spawned.size).toBe(1)
  })

  it('★ 双击(或等得不耐烦又点一下):并发调用并成一趟 rsync,第二次等第一次的结果,不报空话 spawn-failed', async () => {
    const [r1, r2] = await Promise.all([
      call<{ termId?: string; error?: string }>('run:start', 'make::deploy', 'p1', { onHost: true }),
      call<{ termId?: string; error?: string }>('run:start', 'make::deploy', 'p1', { onHost: true })
    ])
    expect(r1.error).toBeUndefined()
    expect(r2.error).toBeUndefined()
    expect(r1.termId).toBe('run-p1-make::deploy')
    expect(r2.termId).toBe('run-p1-make::deploy')
    expect(spawned.size).toBe(1)
    // ★ 这是这条测试要钉的核心:带 --delete 的 rsync 只许发一趟,不是两趟各跑各的。
    expect(remoteState.prepCalls.length).toBe(1)
  })

  it('准备阶段失败:原话往上抬,而不是一句"起不来"', async () => {
    remoteState.prep = { ok: false, error: 'bad-verify-dir', message: '镜像目录撞上了真项目:~/workspace/x' }
    const r = await call<{ error?: string; message?: string }>('run:start', 'make::deploy', 'p1', { onHost: true })
    expect(r.error).toBe('host-failed')
    expect(r.message).toContain('镜像目录')
    expect(spawned.size).toBe(0)
  })

  // ★ 通道在设置页被关掉之后:**回落到 VM**,而不是回一句 remote-node 让按钮变成死的。
  //   开关拨在「Mac 上跑」上、通道却关了,这是一种一定会发生的状态(两个开关在两个地方),
  //   而此刻 VM 那条路是通的 —— 让按钮照跑、只是跑在另一边,比让它罢工更接近人的意图。
  //   开关本身会变灰并说明去哪儿开(hostChoiceFor 的 `ready && want`)。
  it('★ 通道被关掉时回落到 VM 里跑,不报 remote-node、更不问那一问', async () => {
    remoteState.hostExecOn = false
    const r = await call<{ termId?: string; error?: string }>('run:start', 'make::deploy', 'p1')
    expect(r.error).toBeUndefined()
    expect(String(spawned.get(r.termId!)?.command)).toContain('ssh -tt')
    // 没走宿主那条路 ⇒ 那趟带 --delete 的 rsync 一次都没发。
    expect(remoteState.prepCalls).toEqual([])
  })

  it('引擎记录没了:host-failed,说清是哪台', async () => {
    remoteState.hasRecord = false
    const r = await call<{ error?: string; message?: string }>('run:start', 'make::deploy', 'p1', { onHost: true })
    expect(r.error).toBe('host-failed')
    expect(r.message).toContain('colima')
  })
})

// ── 工具条上的按钮在 VM 里跑(远程项目的**默认**) ─────────────────────────────
//
// 代码、依赖、工具链都在那台 VM 上,所以这才是默认那条路;宿主那条(rsync 出一份快照、
// 用这台 mac 的工具链跑)是用户主动拨开关的例外。机制是一路本机 pty 跑 `ssh -tt`,于是
// 停止 / 退出码 / 输出缓冲 / 预览嗅探全部沿用本机命令那一套(见 harness/node-run.ts 文件头)。
//
// 这里守的是 run-ipc 自己的接线:**默认真的走这条**、**该带的三件事都带上了**、
// **认不出坐标时报 vm-failed 而不是 host-failed**。命令行本身怎么拼归 node-run.test.ts。
describe('run:start —— 远程项目 + 在 VM 里跑(默认)', () => {
  beforeEach(() => {
    state.remote = 'colima'
    // 宿主通道开着也不影响 —— 开关没拨,就还是走 VM。默认值错了不会有任何症状,只是命令
    // 悄悄跑在了另一台机器上,所以这一位必须由测试压着。
    remoteState.hostExecOn = true
  })

  it('★ 开关没拨过 ⇒ 走 VM:不问 needs-host-consent、也不发那趟 rsync', async () => {
    const r = await call<{ termId?: string; error?: string }>('run:start', 'make::deploy-dev', 'p1')
    expect(r.error).toBeUndefined()
    expect(r.termId).toBe('run-p1-make::deploy-dev')
    expect(remoteState.prepCalls).toEqual([])
  })

  it('★ pty 里跑的是 ssh -tt,远端脚本 cd 到**节点上**那个目录(cwdRel 接在后面)', async () => {
    const r = await call<{ termId: string }>('run:start', 'npm:frontend:serve:dev', 'p1')
    const command = String(spawned.get(r.termId)?.command)
    expect(command.startsWith('ssh -tt ')).toBe(true)
    // proj 在这份单测里既当"节点上的路径"又当"能扫到命令的真目录"(桩的 catalogRemote 就照它扫)。
    // ⚠️ 这里只看**路径本身接对了没有**(dir + cwdRel):`cd` 那行外面套着两层 shell 引用,
    //    照原文断言会变成一串反斜杠 —— 引用怎么套归 node-run.test.ts 逐层拆开验。
    expect(command).toContain(`${proj}/frontend`)
    expect(command).toContain('|| exit 1')
    expect(command).toContain('npm run serve:dev')
  })

  it('★ 本机 cwd 是 $HOME —— 拿节点上的路径当 cwd 的话 pty 起都起不来(或落到同名目录里)', async () => {
    const r = await call<{ termId: string }>('run:start', 'make::deploy', 'p1')
    expect(spawned.get(r.termId)?.hostCwd).toBe(homedir())
    // ⚠️ cwdRel **不能**同时交给 terminal.ts:那会让它去拼这台 mac 上的路径。
    expect(spawned.get(r.termId)?.cwdRel).toBeUndefined()
  })

  it('长驻命令:BROWSER=none 设在**远端脚本**里,本机这个 ssh 进程不带 env', async () => {
    const r = await call<{ termId: string }>('run:start', 'npm:frontend:serve:dev', 'p1')
    const spec = spawned.get(r.termId)
    expect(String(spec?.command)).toContain('export BROWSER=none')
    expect(spec?.env).toBeUndefined() // 给本机 ssh 设 BROWSER 毫无意义
    expect(spec?.watchUrl).toBe(true) // 嗅到地址就开预览 tab
  })

  // ★ 嗅到的那个 5173 在**VM 里**。少了这一位,预览打开的是这台 mac 上恰好同号的服务 ——
  //   一个看起来完全正常的、别的项目的页面。terminal.ts 靠它知道去哪台引擎建转发(§3.5(A))。
  it('★ 长驻命令带上 forwardVia = 那台引擎(端口要从 VM 里转过来)', async () => {
    const r = await call<{ termId: string }>('run:start', 'npm:frontend:serve:dev', 'p1')
    expect(spawned.get(r.termId)?.forwardVia).toBe('colima')
  })

  it('一次性命令不带 BROWSER=none、也不嗅地址', async () => {
    const r = await call<{ termId: string }>('run:start', 'make::deploy-dev', 'p1')
    expect(String(spawned.get(r.termId)?.command)).not.toContain('BROWSER')
    expect(spawned.get(r.termId)?.watchUrl).toBe(false)
  })

  it('run 那格照旧带上 —— 停止按钮和标签靠它', async () => {
    const r = await call<{ termId: string }>('run:start', 'npm:frontend:serve:dev', 'p1')
    expect(spawned.get(r.termId)?.run).toMatchObject({ commandId: 'npm:frontend:serve:dev', kind: 'dev' })
  })

  it('★ 再点一次回 already,不新起第二路 ssh', async () => {
    const a = await call<{ already: boolean }>('run:start', 'make::deploy', 'p1')
    const b = await call<{ already: boolean }>('run:start', 'make::deploy', 'p1')
    expect([a.already, b.already]).toEqual([false, true])
    expect(spawned.size).toBe(1)
  })

  it('★ 认不出坐标 → vm-failed + 原话,不是 host-failed(两者的下一步完全不同)', async () => {
    nodeState.badTarget = true
    const r = await call<{ error?: string; message?: string }>('run:start', 'make::deploy', 'p1')
    // host-failed 会把人送去查这台 mac 的镜像 / rsync;vm-failed 说的是「那台引擎没认出来」。
    expect(r.error).toBe('vm-failed')
    expect(r.message).toContain('ssh 承载')
    expect(spawned.size).toBe(0)
  })
})

// ── 那枚开关本身(run:set-on-host) ───────────────────────────────────────────
//
// main 是这枚开关的**唯一权威**:渲染层不做乐观翻转,回什么就画什么。所以这里钉的是
// 「什么时候不给开」和「回的那份实况准不准」。
describe('run:set-on-host', () => {
  it('本机项目回 null —— 本机没有"两个地方"这回事,渲染层照它决定不画开关', async () => {
    expect(await call('run:set-on-host', 'p1', true)).toBeNull()
  })

  it('不认识的项目 id 也回 null,不抛', async () => {
    expect(await call('run:set-on-host', 'nope', true)).toBeNull()
  })

  it('远程项目默认是关的(命令表里就带着这份实况)', async () => {
    state.remote = 'colima'
    remoteState.hostExecOn = true
    const r = await call<{ host?: unknown }>('run:list', 'p1')
    expect(r.host).toEqual({ remote: true, onHost: false, hostExecReady: true })
  })

  it('通道开着:拨上去 → onHost 真,落盘;再拨回来 → 字段整个删掉(缺席 = 默认那条路)', async () => {
    state.remote = 'colima'
    remoteState.hostExecOn = true
    expect(await call('run:set-on-host', 'p1', true)).toEqual({ remote: true, onHost: true, hostExecReady: true })
    const { __configForTest } = await import('./run-ipc')
    expect(__configForTest('p1').runOnHost).toBe(true)
    expect(await call('run:set-on-host', 'p1', false)).toEqual({ remote: true, onHost: false, hostExecReady: true })
    expect(__configForTest('p1').runOnHost).toBeUndefined()
  })

  it('★ 通道关着时拨不上去 —— 而且**不落盘**(存一个跑不通的 true 只会让人以为切过去了)', async () => {
    state.remote = 'colima'
    remoteState.hostExecOn = false
    expect(await call('run:set-on-host', 'p1', true)).toEqual({ remote: true, onHost: false, hostExecReady: false })
    const { __configForTest } = await import('./run-ipc')
    expect(__configForTest('p1').runOnHost).toBeUndefined()
  })

  // ★ 拨上去之后又在设置页把通道关了:落盘的 true 还在,但对外说的必须是 false ——
  //   否则开关显示「Mac 上跑」而命令实际跑在 VM 里,两处说法分叉。
  it('★ 拨上去之后通道被关:实况回 onHost false(和真正的分流判据一致)', async () => {
    state.remote = 'colima'
    remoteState.hostExecOn = true
    await call('run:set-on-host', 'p1', true)
    remoteState.hostExecOn = false
    const r = await call<{ host?: unknown }>('run:list', 'p1')
    expect(r.host).toEqual({ remote: true, onHost: false, hostExecReady: false })
    // 落盘那份**没被抹掉**:通道再打开就该回到「Mac 上跑」,不用重新拨一次。
    const { __configForTest } = await import('./run-ipc')
    expect(__configForTest('p1').runOnHost).toBe(true)
  })

  it('本机项目的命令表里没有 host 这一格', async () => {
    const r = await call<{ host?: unknown }>('run:list', 'p1')
    expect(r.host).toBeUndefined()
  })
})

describe('run:set-override —— 改名与锁', () => {
  it('改名之后 labelLocked 为真', async () => {
    const list = await call<Row[]>('run:set-override', 'make::deploy-dev', { label: '发测试' }, 'p1')
    const row = list.find((c) => c.id === 'make::deploy-dev')
    expect(row?.label).toBe('发测试')
    expect(row?.labelLocked).toBe(true)
  })

  it('★ 锁住之后改 Makefile 的说明,按钮名一个字不动', async () => {
    await call('run:set-override', 'make::deploy-dev', { label: '发测试' }, 'p1')
    writeFileSync(
      join(proj, 'Makefile'),
      ['## deploy-dev: 换了一句完全不同的说明', 'deploy-dev:', '\t@echo x'].join('\n')
    )
    const list = await rows('run:refresh', 'p1')
    expect(list.find((c) => c.id === 'make::deploy-dev')?.label).toBe('发测试')
  })

  it('传 null 清掉 label = 恢复自动命名', async () => {
    await call('run:set-override', 'make::deploy-dev', { label: '发测试' }, 'p1')
    const list = await call<Row[]>('run:set-override', 'make::deploy-dev', { label: null }, 'p1')
    const row = list.find((c) => c.id === 'make::deploy-dev')
    expect(row?.label).toBe('部署开发机')
    expect(row?.labelLocked).toBe(false)
  })

  it('清空最后一个字段时整条 override 删掉,不在盘上攒空对象', async () => {
    await call('run:set-override', 'make::deploy', { pinned: true }, 'p1')
    await call('run:set-override', 'make::deploy', { pinned: false }, 'p1')
    const { __configForTest } = await import('./run-ipc')
    expect(__configForTest('p1').overrides['make::deploy']).toBeUndefined()
  })

  it('白名单外的键、类型不对的值一概不落盘', async () => {
    await call(
      'run:set-override',
      'make::deploy',
      { label: '好的', kind: '瞎写的档', target: 'nowhere', evil: 'x', confirm: 'yes' },
      'p1'
    )
    const { __configForTest } = await import('./run-ipc')
    expect(__configForTest('p1').overrides['make::deploy']).toEqual({ label: '好的' })
  })

  it('隐藏一条之后它还在列表里(浮层要显示),但带着 hidden', async () => {
    const list = await call<Row[]>('run:set-override', 'make::build', { hidden: true }, 'p1')
    expect(list.find((c) => c.id === 'make::build')?.hidden).toBe(true)
  })
})

describe('预览命令这个概念(I4 已删)', () => {
  // 那三条用例钉的是 `run:set-preview` + `previewSpecFor` —— 主进程那个 DevServerManager
  // 该跑哪条命令。整条链删了,这里只留一条守着"通道真的没了",省得将来有人照着旧文档接回来。
  it('run:set-preview 这条通道已经不注册了', () => {
    expect(handlers.has('run:set-preview')).toBe(false)
  })

  it('functree 的 frontend/serve:dev 就是工具条上一条普通命令(点它就起服务)', async () => {
    const list = await rows('run:list', 'p1')
    expect(list.find((c) => c.id === 'npm:frontend:serve:dev')).toMatchObject({
      exec: 'npm run serve:dev',
      cwdRel: 'frontend',
      missing: false
    })
  })
})

describe('run:set-order / mark-seen / 自定义命令', () => {
  it('顺序覆写之后原样生效,而且可以再写回去(幂等)', async () => {
    const first = await rows('run:list', 'p1')
    const reversed = first.map((c) => c.id).reverse()
    const after = await call<Row[]>('run:set-order', reversed, 'p1')
    expect(after.map((c) => c.id)).toEqual(reversed)
    const again = await call<Row[]>('run:set-order', after.map((c) => c.id), 'p1')
    expect(again.map((c) => c.id)).toEqual(reversed)
  })

  it('mark-seen 之后不再算新', async () => {
    const list = await rows('run:list', 'p1')
    await call('run:mark-seen', list.map((c) => c.id), 'p1')
    const { __configForTest } = await import('./run-ipc')
    expect(__configForTest('p1').seen.length).toBe(list.length)
  })

  it('加一条自定义命令,能跑,能删', async () => {
    const added = await call<{ id: string; list: Row[] }>(
      'run:add-custom',
      { name: '一键发车', exec: './ship.sh', cwdRel: '', doc: '' },
      'p1'
    )
    expect(added.id.startsWith('custom:')).toBe(true)
    expect(added.list.find((c) => c.id === added.id)?.label).toBe('一键发车')
    const r = await call<{ termId: string }>('run:start', added.id, 'p1')
    expect(spawned.get(r.termId)?.command).toBe('./ship.sh')
    const after = await call<Row[]>('run:remove-custom', added.id, 'p1')
    expect(after.some((c) => c.id === added.id)).toBe(false)
  })

  it('没有 exec 的自定义命令不让存 —— 一颗点了没反应的按钮比没有更糟', async () => {
    expect(await call('run:add-custom', { name: '空的', exec: '   ' }, 'p1')).toBeNull()
  })

  it('两条自定义命令的 id 不撞', async () => {
    const a = await call<{ id: string }>('run:add-custom', { name: 'a', exec: './a.sh' }, 'p1')
    const b = await call<{ id: string }>('run:add-custom', { name: 'b', exec: './b.sh' }, 'p1')
    expect(a.id).not.toBe(b.id)
  })
})

describe('run:forget —— 消失了的那些', () => {
  it('动过的会复活成 missing,forget 之后彻底不见', async () => {
    await call('run:set-override', 'make::deploy-dev', { pinned: true }, 'p1')
    writeFileSync(join(proj, 'Makefile'), 'build:\n\t@echo x') // deploy-dev 没了
    const withGhost = await rows('run:refresh', 'p1')
    expect(withGhost.find((c) => c.id === 'make::deploy-dev')?.missing).toBe(true)

    const after = await call<Row[]>('run:forget', 'make::deploy-dev', 'p1')
    expect(after.some((c) => c.id === 'make::deploy-dev')).toBe(false)
  })

  it('★ forget 要连 override 一起删,否则下次扫描它又冒出来', async () => {
    await call('run:set-override', 'make::deploy-dev', { pinned: true }, 'p1')
    writeFileSync(join(proj, 'Makefile'), 'build:\n\t@echo x')
    await call('run:refresh', 'p1')
    await call('run:forget', 'make::deploy-dev', 'p1')
    const { __configForTest } = await import('./run-ipc')
    expect(__configForTest('p1').overrides['make::deploy-dev']).toBeUndefined()
  })
})

describe('runningCommandLabels —— 移出项目前把话说出来', () => {
  it('报得出正在跑的是哪几条', async () => {
    await call('run:start', 'make::deploy-dev', 'p1')
    await call('run:start', 'npm:frontend:serve:dev', 'p1')
    const { runningCommandLabels } = await import('./run-ipc')
    expect(runningCommandLabels(7, 'p1').sort()).toEqual(['开发服务', '部署开发机'])
  })
})
