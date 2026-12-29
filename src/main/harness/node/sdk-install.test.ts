import { EventEmitter } from 'node:events'

import { describe, it, expect, beforeEach, vi } from 'vitest'

const ROOT = '/home/u/selena-node'
const OLD = '0.3.245'
const NEW = '0.3.308'

/** 假 npm 子进程 —— 测试自己决定它什么时候、以什么退出码收场。 */
class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  killed = false
  kill(): void {
    this.killed = true
  }
}

let spawned: Array<{ cmd: string; args: readonly string[]; cwd?: string }> = []
let children: FakeChild[] = []
/** `sdkPackageVersion()` 每次被叫时回什么 —— 复核那一步读的就是它。 */
let diskVersion: string | null = OLD
let treeRoot: string | null = ROOT

vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: readonly string[], opts: { cwd?: string }) => {
    spawned.push({ cmd, args, ...(opts?.cwd ? { cwd: opts.cwd } : {}) })
    const c = new FakeChild()
    children.push(c)
    return c
  }
}))

vi.mock('../../claude-auth', () => ({
  sdkPackageVersion: () => diskVersion,
  sdkTreeRoot: () => treeRoot
}))

const { sdkInstall, sdkInstallStatus, __resetSdkInstall } = await import('./sdk-install')

/** 让最近那个假 npm 收场,并把 microtask 放完(状态是在 .then 里落的)。 */
async function finishNpm(code: number, err = ''): Promise<void> {
  const c = children[children.length - 1]
  // 不是形式主义:没有 `!` 的话,"根本没 spawn"这种失败会在这里以 `undefined` 爆开,
  // 而那和它要测的东西(闸挡住了 / 单飞挡住了)长得一模一样。这一句把它说清楚。
  if (!c) throw new Error('没有任何 npm 子进程可以收场 —— 调用方以为 spawn 了,其实没有')
  if (err) c.stderr.emit('data', err)
  c.emit('close', code)
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  spawned = []
  children = []
  diskVersion = OLD
  treeRoot = ROOT
  __resetSdkInstall()
})

describe('sdkInstall', () => {
  it('★ 闸没过时**一个 npm 都不许起**', () => {
    // 这条才是闸的分辨力所在:光看返回 failed 不够 —— 真正要命的是有没有 spawn 出去。
    for (const evil of ['https://evil.example/x.tgz', 'latest', '0.3.308 && rm -rf /', '']) {
      const s = sdkInstall(evil)
      expect(s.phase, evil).toBe('failed')
      __resetSdkInstall()
    }
    expect(spawned).toEqual([])
  })

  it('闸拦的和 npm 失败的要说成两句话', () => {
    const s = sdkInstall('latest')
    // 下一步完全不同:一个是"这个输入不合法",一个是"去看 npm 的错"。
    expect(s.error).toContain('版本号格式')
  })

  it('正常起:在那棵树的根上跑 npm install,参数走数组', () => {
    const s = sdkInstall(NEW)
    expect(s).toEqual({ phase: 'installing', version: NEW })
    expect(spawned).toEqual([
      { cmd: 'npm', args: ['install', `@anthropic-ai/claude-agent-sdk@${NEW}`], cwd: ROOT }
    ])
  })

  it('★ 单飞:正在装的时候再点一次,不另起一个 npm', async () => {
    // 两个 npm 并发写同一棵 node_modules 是随机损坏,而两边退出码都可能是 0。
    sdkInstall(NEW)
    const again = sdkInstall(NEW)
    expect(spawned.length).toBe(1)
    expect(again.phase).toBe('installing')
    // 换个版本号点也一样 —— "同时装两个版本"不是一种合法状态。
    sdkInstall('0.4.0')
    expect(spawned.length).toBe(1)
    // 装完之后就该能再点了。
    diskVersion = NEW
    await finishNpm(0)
    sdkInstall('0.4.0')
    expect(spawned.length).toBe(2)
  })

  it('找不到依赖树就不装 —— 不猜路径', () => {
    treeRoot = null
    const s = sdkInstall(NEW)
    expect(s.phase).toBe('failed')
    expect(spawned).toEqual([])
  })

  it('装成了 → done,而且必带 needsRestart', async () => {
    sdkInstall(NEW)
    diskVersion = NEW // npm 写完了盘
    await finishNpm(0)
    const s = sdkInstallStatus()
    expect(s).toEqual({ phase: 'done', version: NEW, installed: NEW, needsRestart: true })
  })

  it('★ 退出码 0 但磁盘上不是这个版本 → failed,不许报成功', async () => {
    // npm 可能被 lock / peer 约束解析到别的版本上,退出码照样是 0。少了这一步复核,
    // 界面会说"升级成功",而下一次检查还是同一个旧版本,没有一句话解释为什么。
    sdkInstall(NEW)
    diskVersion = OLD // 盘上没变
    await finishNpm(0)
    const s = sdkInstallStatus()
    expect(s?.phase).toBe('failed')
    expect(s?.installed).toBe(OLD)
    expect(s?.error).toContain(OLD)
  })

  it('npm 失败 → failed,带它的原话', async () => {
    sdkInstall(NEW)
    await finishNpm(1, 'npm ERR! code ETARGET\nnpm ERR! notarget No matching version')
    const s = sdkInstallStatus()
    expect(s?.phase).toBe('failed')
    expect(s?.error).toContain('ETARGET')
    // 失败时不许挂 needsRestart —— 那会让人去重启一台什么都没变的节点。
    expect(s?.needsRestart).toBeUndefined()
  })

  it('轮询在没起过任务时回 null,不是失败', () => {
    expect(sdkInstallStatus()).toBeNull()
  })
})
