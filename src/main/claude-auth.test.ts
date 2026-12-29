import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'

// spawn 要拦下来:这个模块唯一会起进程的地方是 `claudeAuthStatus`,而下面那一组测的正是
// **它给子进程的那份 env**(2026-09-02 的 PATH 坑)。其余测试都是纯函数,不受影响。
const spawnCalls: { file: string; args: string[]; env?: NodeJS.ProcessEnv }[] = []
let stdoutText = '{"loggedIn":true}'
vi.mock('child_process', () => ({
  spawn: (file: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
    spawnCalls.push({ file, args, env: opts?.env })
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; kill: () => void }
    child.stdout = new EventEmitter()
    child.kill = (): void => {}
    // 下一个 tick 再吐,免得监听器还没挂上
    setImmediate(() => {
      child.stdout.emit('data', stdoutText)
      child.emit('close', 0)
    })
    return child
  }
}))

import { authExpired, claudeAuthStatus, claudeBinPath, claudeBinResolution, loginCommand, noteAuthExpired, parseAuthStatus, takeAuthExpired } from './claude-auth'

describe('parseAuthStatus — 读 `claude auth status --json`', () => {
  it('认得出真输出(CLI 2.1.220 实测抄回来的那份)', () => {
    const out = `{
      "loggedIn": true,
      "authMethod": "claude.ai",
      "apiProvider": "firstParty",
      "email": "someone@example.com",
      "orgId": "a4b1f3ad-674c-4b1a-a6ed-a20906679270",
      "orgName": "Example",
      "subscriptionType": "team"
    }`
    expect(parseAuthStatus(out)).toEqual({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.com' })
  })

  it('没登录就是 false', () => {
    expect(parseAuthStatus('{"loggedIn": false}')).toEqual({ loggedIn: false })
  })

  it('JSON 前面先打了别的行也认(同 lark 那边的信封解析)', () => {
    expect(parseAuthStatus('warning: something\n{"loggedIn":true}')?.loggedIn).toBe(true)
  })

  // ★ 认不出来必须给 null,**不能猜成 false**:调用方(auth:precheck)拿 null 会退回原来的
  //   启发式,而猜成 false 就是"探测自己坏了 → 告诉用户你没登录",凭空弹一个登录框。
  it.each(['', 'command not found: claude', '{"loggedIn": "yes"}', '{ not json'])('认不出就给 null: %s', (out) => {
    expect(parseAuthStatus(out)).toBeNull()
  })
})

describe('「撞上过期」那一格', () => {
  beforeEach(() => {
    takeAuthExpired() // 清干净再测(模块级状态)
  })

  it('默认是干净的', () => {
    expect(authExpired()).toBe(false)
    expect(takeAuthExpired()).toBe(false)
  })

  it('记一下就立起来,幂等', () => {
    noteAuthExpired()
    noteAuthExpired()
    expect(authExpired()).toBe(true)
  })

  // 这一格决定"点完『我已登录』要不要拆会话"。取走即清 —— 否则第二次点会把秘书那段对话
  // 白白重开一次(她要丢上下文)。
  it('取走一次就清掉', () => {
    noteAuthExpired()
    expect(takeAuthExpired()).toBe(true)
    expect(takeAuthExpired()).toBe(false)
    expect(authExpired()).toBe(false)
  })
})

// ⚠️ 这一组钉的是**子进程实际拿到的 PATH**,不是"我们调了 augmentedPath"。
// 2026-09-02 一次性调用全挂的根因就是这半边:`CLI_FALLBACKS` 里 homebrew 那份 `claude` 是
// `#!/usr/bin/env node` 的脚本,PATH 里没 node ⇒ 退出码 127、stdout 零字节 ⇒ 这里返回 null
// ⇒ 调用方退回读 `~/.claude.json` 的启发式。**它坏掉的样子和"没装"一模一样**,所以不会有人
// 报这个 bug —— 只能靠一条测试拦住。
describe('claudeAuthStatus 的子进程环境', () => {
  const realPath = process.env['PATH']
  beforeEach(() => {
    spawnCalls.length = 0
    stdoutText = '{"loggedIn":true}'
  })
  afterEach(() => {
    process.env['PATH'] = realPath
  })

  it('★ launchd 那份极简 PATH → 后面补上 homebrew 两个前缀(不然 shebang 找不到 node)', async () => {
    process.env['PATH'] = '/usr/bin:/bin:/usr/sbin:/sbin'
    await claudeAuthStatus()
    const dirs = (spawnCalls[0]?.env?.['PATH'] ?? '').split(':')
    expect(dirs).toContain('/opt/homebrew/bin')
    expect(dirs).toContain('/usr/local/bin')
    expect(spawnCalls[0]?.env?.['PATH']?.startsWith('/usr/bin:/bin:/usr/sbin:/sbin')).toBe(true)
  })

  it('已经在 PATH 里的不重复加(排查"用的哪个 claude"时不该有噪声)', async () => {
    process.env['PATH'] = '/opt/homebrew/bin:/usr/bin:/usr/local/bin'
    await claudeAuthStatus()
    const dirs = (spawnCalls[0]?.env?.['PATH'] ?? '').split(':')
    expect(dirs.filter((d) => d === '/opt/homebrew/bin')).toHaveLength(1)
    expect(dirs.filter((d) => d === '/usr/local/bin')).toHaveLength(1)
  })

  it('CLAUDE_CONFIG_DIR 之类的其余 env 照旧原样带过去', async () => {
    process.env['CLAUDE_CONFIG_DIR'] = '/tmp/x-claude-home'
    await claudeAuthStatus()
    expect(spawnCalls[0]?.env?.['CLAUDE_CONFIG_DIR']).toBe('/tmp/x-claude-home')
    delete process.env['CLAUDE_CONFIG_DIR']
  })

  it('argv 仍是 `auth status --json`(env 那一改不许动到命令本身)', async () => {
    await claudeAuthStatus()
    expect(spawnCalls[0]?.args).toEqual(['auth', 'status', '--json'])
  })

  it('输出不是 JSON(127 那种零输出也归这一档)→ null,绝不猜成"没登录"', async () => {
    stdoutText = ''
    await expect(claudeAuthStatus()).resolves.toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// sdkPackageVersion / sdkTreeRoot —— **刻意不 mock 任何东西**
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ 这一组是 2026-10-22 补的,起因是一个**单测全绿、功能全死**的 bug:
//    第一版写的是 `require.resolve('@anthropic-ai/claude-agent-sdk/package.json')`,
//    而这个包的 `exports` 里**没有** `./package.json` ⇒ Node 恒抛
//    `ERR_PACKAGE_PATH_NOT_EXPORTED` ⇒ 两个函数恒 `null` ⇒ 版本两格恒「问不出来」、
//    一键升级恒「找不到依赖树」。用到它们的那几份测试都 mock 掉了这两个函数,
//    于是没有任何一条断言碰得到真正的解析路径。是在真节点上 curl 一条 `node.versions`
//    看见 `sdkOnDisk: null` 才发现的。
//
// 所以这一组的价值**全在"不 mock"**:它跑的是真的 `require.resolve` + 真的磁盘。
// 任何人再把那句写回去,下面第一条立刻红。
describe('sdkPackageVersion / sdkTreeRoot — 真解析,不 mock', () => {
  it('★ 读得出仓库这棵树里 SDK 的版本(不是 null)', async () => {
    const { sdkPackageVersion } = await import('./claude-auth')
    const v = sdkPackageVersion()
    // 不钉具体版本号 —— 那会在每次升级时红。钉的是"读得出来而且长得像版本号"。
    expect(v, 'SDK 版本读成了 null —— 多半是 require.resolve 那一句又被写成了 /package.json').toBeTruthy()
    expect(v).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('★ 树根指到真的依赖树根上,而且那儿真有 package.json', async () => {
    const { sdkTreeRoot } = await import('./claude-auth')
    const root = sdkTreeRoot()
    expect(root).toBeTruthy()
    const { existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    // 这个值会被当成 `npm install` 的 cwd。指错一层的后果是装到另一棵树上 ——
    // 正是这个功能本身要防的那件事。
    expect(existsSync(join(root as string, 'package.json'))).toBe(true)
    expect(existsSync(join(root as string, 'node_modules', '@anthropic-ai', 'claude-agent-sdk'))).toBe(true)
  })

  it('★ 平台包就在磁盘上时,绝不许回落到 PATH', async () => {
    const { claudeBinResolution } = await import('./claude-auth')
    const { existsSync, readdirSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { sdkTreeRoot } = await import('./claude-auth')
    const root = sdkTreeRoot()
    if (!root) return expect.fail('树根都读不到,前一条测试会先红')
    const anthropicDir = join(root, 'node_modules', '@anthropic-ai')
    const tag = `${process.platform}-${process.arch}`
    const pick = readdirSync(anthropicDir)
      .filter((n) => n.startsWith('claude-agent-sdk-') && n.includes(tag))
      .find((n) => !n.endsWith('-musl'))
    // 条件断言:这台机器上压根没装本平台的平台包时跳过 —— 那是**环境**缺东西,
    // 不是代码坏了,红在这儿只会训练人忽略它。有包才问"找到了没"。
    if (!pick || !existsSync(join(anthropicDir, pick, 'claude'))) return
    // `fresh: true` 绕开缓存真解析一遍。
    const r = claudeBinResolution({ fresh: true })
    // ★ 2026-10-22 实测:这里曾经恒 `path` —— 平台包好端端在磁盘上,而 `require.resolve`
    //   那一句恒抛让它永远找不到,于是节点一直在跑 PATH 上旧 49 个小版本的 claude
    //   (自带 2.1.308 vs PATH 2.1.259)。§1.1 把这类现象归因于"平台包 UNMET",
    //   至少这台机器上的真病因是那句 resolve。
    expect(r.source, `平台包在 ${join(anthropicDir, pick)} 却没被选中,回落成了 ${r.source}`).toBe('bundled')
    expect(r.path).toBe(join(anthropicDir, pick, 'claude'))
  })
})

describe('loginCommand —— 给人拿去自己终端里跑的那条', () => {
  const saved = process.env['CLAUDE_CONFIG_DIR']
  afterEach(() => {
    if (saved === undefined) delete process.env['CLAUDE_CONFIG_DIR']
    else process.env['CLAUDE_CONFIG_DIR'] = saved
  })

  it('★ 带上 Selena 自己的 CLAUDE_CONFIG_DIR(人自己的终端继承不到),路径带引号', () => {
    process.env['CLAUDE_CONFIG_DIR'] = "/Users/a b/Library/Application Support/Selena/claude-home"
    expect(loginCommand()).toBe(`CLAUDE_CONFIG_DIR='/Users/a b/Library/Application Support/Selena/claude-home' '${claudeBinPath()}' auth login`)
  })

  it('路径里的单引号转义掉,整条仍是一个参数', () => {
    process.env['CLAUDE_CONFIG_DIR'] = "/tmp/it's"
    expect(loginCommand().startsWith(`CLAUDE_CONFIG_DIR='/tmp/it'\\''s' `)).toBe(true)
  })

  it('没设(单测之类)就不带前缀,不编一个', () => {
    delete process.env['CLAUDE_CONFIG_DIR']
    expect(loginCommand()).toBe(`'${claudeBinPath()}' auth login`)
  })
})

describe('SELENA_E2E_CLAUDE_BIN —— 探针换掉 claude 的口子', () => {
  afterEach(() => {
    delete process.env['SELENA_E2E_CLAUDE_BIN']
  })
  it('★ 设了就用它,连缓存也绕过(自带那份是绝对路径,PATH 上放假的拦不住)', () => {
    const real = claudeBinPath()
    process.env['SELENA_E2E_CLAUDE_BIN'] = '/tmp/fake/claude'
    expect(claudeBinResolution().path).toBe('/tmp/fake/claude')
    expect(loginCommand()).toContain("'/tmp/fake/claude' auth login")
    delete process.env['SELENA_E2E_CLAUDE_BIN']
    expect(claudeBinPath()).toBe(real)
  })
})
