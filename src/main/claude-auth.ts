// Claude Code 的登录状态:地面真相 + 「这次运行里有没有撞上过期」的一格标志。
//
// 为什么单独一个文件:认证是**跨会话**的一件事 —— 主对话的某个标签页撞上,和秘书在后台任务里
// 撞上,是同一件事(同一份令牌),重新登录一次也该把两边一起救活。放在 agent.ts 或 butler.ts
// 里都会变成"另一边不知道"。
//
// ⚠️ 这里**只读状态、不做登录**。真正的登录是一个交互式 OAuth 流程(要开浏览器、要粘贴回调),
// 由人在终端里完成:登录框给出 `loginCommand()` 那条命令让人在自己的终端里跑;装了提供登录入口的
// 插件时,也可以由插件在应用里弹终端跑(插件 `terminal.open`,见 plugins/index.ts)。

import { spawn } from 'child_process'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { augmentedPath } from './bin-path'
import { shQuote } from './tree-migrate'
import type { ClaudeBinSource } from '../shared/harness-version'

/** GUI 启动的 Electron 继承不到用户 shell 的 PATH,所以先按已知安装位置找(插件那边找 CLI 也是这么做)。
 *  这份只在 `resolveBundledClaudeBinary()` 找不到时兜底(老开发机、包坏了之类)。 */
const CLI_FALLBACKS = [
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
  join(homedir(), '.local', 'bin', 'claude'),
  join(homedir(), '.claude', 'local', 'claude')
]

let bundledBinCache: string | null | undefined // undefined = 还没找过;null = 找过、没有

/**
 * Selena 自己打包内的 `claude` 二进制(设计文档 §3.P2)——
 * `@anthropic-ai/claude-agent-sdk-<platform>-<arch>[-musl]` 这个可选依赖包里那份。
 * `electron-builder.yml` 特意把 `asar` 关了就是为了让它能以真实磁盘路径存在、能被 spawn
 * (asar 里的文件不能 execve)。
 *
 * 找法:从 SDK 主包 `package.json` 的位置反推出 `node_modules/@anthropic-ai/` 目录,
 * 在里面挑名字里带当前 `platform-arch` 的那个包;同架构下优先非 musl(和线上机型更接近)。
 * 找不到就返回 null,调用方回落到 `CLI_FALLBACKS`/PATH ——不是"必须有",是"有就用这份,
 * 不依赖用户机器上是否单独装过 Claude Code"(P2 的核心诉求)。
 */
function resolveBundledClaudeBinary(fresh = false): string | null {
  if (!fresh && bundledBinCache !== undefined) return bundledBinCache
  let found: string | null
  try {
    // ⚠️ 这里**曾经**是 `require.resolve('@anthropic-ai/claude-agent-sdk/package.json')`,
    //    而那一句恒抛(这个包的 exports 没有 `./package.json`)⇒ 整个 try 块恒走 catch ⇒
    //    `bundled` 永远是 null ⇒ **每一次都回落到 PATH 上那份 claude**。
    //    2026-10-22 实测后果:节点上自带的是 2.1.308,实际 spawn 的却是 PATH 上的 2.1.259。
    //    §1.1 当初把这种现象归因于"平台包 UNMET",至少这台机器上的真病因是这一句。
    //    解析细节见 `sdkPackageDir()`。
    const pkgDir = sdkPackageDir()
    if (!pkgDir) throw new Error('解析不到 SDK 主包目录')
    const anthropicDir = dirname(pkgDir) // .../node_modules/@anthropic-ai
    const candidates = readdirSync(anthropicDir).filter((n) => n.startsWith('claude-agent-sdk-'))
    const tag = `${process.platform}-${process.arch}`
    const matches = candidates.filter((n) => n.includes(tag))
    const pick = matches.find((n) => !n.endsWith('-musl')) ?? matches[0]
    const bin = pick ? join(anthropicDir, pick, 'claude') : null
    found = bin && existsSync(bin) ? bin : null
  } catch {
    found = null
  }
  // `fresh` 那条**不写缓存**:它的调用方(版本检测)要的是磁盘现状,写回去会把
  // 这次的瞬时结果固化给后面所有正常调用。
  if (!fresh) bundledBinCache = found
  return found
}

// 类型的家在 shared(判据和渲染层都要认它,而 shared 不反向依赖 main);这里 re-export
// 一次,既有的 `import type { ClaudeBinSource } from './claude-auth'` 不受影响。
export type { ClaudeBinSource }

let binCache: { path: string; source: ClaudeBinSource } | undefined

/**
 * `claude` 可执行文件 **和它的来路**。
 *
 * ⚠️ `source` 不是锦上添花的一格,它是**唯一**能挡住 2026-10-22 那次误判的东西:那次
 *    8 个平台包全是 `UNMET OPTIONAL`,`claudeCodeExecutable()` 返回 undefined,SDK 静默
 *    回落到 PATH 上的全局 `claude` —— 而那份**恰好也是同一个版本**,于是任何一个版本号
 *    读数都正常,人以为在跑自带的那份,其实跑的是机器上另装的。
 *    版本号挡不住这种事,只有"这份是从哪来的"能。详见
 *    设计文档 §1.1。
 *
 * ⓘ `fresh` —— 绕过缓存重新解析一遍,**不写回缓存**。给版本检测用:升级装完之后、节点还没
 *    重启的那段时间里,缓存里躺的是启动时的结论,而那正是要和磁盘现状比对的另一边
 *    (见 harness/node/versions.ts)。默认 `false`,所有既有调用方行为一个字节没变。
 */
export function claudeBinResolution(opts?: { fresh?: boolean }): { path: string; source: ClaudeBinSource } {
  // e2e 用:探针设 SELENA_E2E_CLAUDE_BIN=<假 claude>。自带那份是**绝对路径**,PATH 上放假的拦不住 ——
  // 登录类探针不设它就会真跑 `claude auth login`(开浏览器、走 OAuth)。
  const e2eBin = process.env['SELENA_E2E_CLAUDE_BIN']
  if (e2eBin) return { path: e2eBin, source: 'fallback' }
  const fresh = opts?.fresh === true
  if (!fresh && binCache) return binCache
  const bundled = resolveBundledClaudeBinary(fresh)
  const fallback = bundled ? null : (CLI_FALLBACKS.find((p) => existsSync(p)) ?? null)
  const hit: { path: string; source: ClaudeBinSource } = bundled
    ? { path: bundled, source: 'bundled' }
    : fallback
      ? { path: fallback, source: 'fallback' }
      : { path: 'claude', source: 'path' }
  if (!fresh) binCache = hit
  return hit
}

/** `claude` 可执行文件 —— 自带的那份优先,都找不到时返回裸名字,留给 spawn 去解析 PATH。 */
export function claudeBinPath(): string {
  return claudeBinResolution().path
}

/**
 * **这个进程所在那棵依赖树里** SDK 主包的版本。读不出来回 `null`。
 *
 * ⓘ 同一份代码在两个 bundle 里会解析到**不同的树**,而这正是版本判据要的两边:
 *   控制面(electron 主进程)解析出 Selena 自己装的那份,执行节点(harness bundle)解析出
 *   VM 上那份。2026-10-22 之前没人知道这两个数可以差两个月。
 *
 * ⚠️ 不用 `require(p)` 读 —— Node 的模块缓存会让它在升级之后仍然回旧版本号,
 *    而这个函数的用处全在于反映**磁盘现状**。`readFileSync` 每次都真读盘。
 */
const SDK_PKG = '@anthropic-ai/claude-agent-sdk'

/**
 * SDK 主包在磁盘上的那个目录(含它的 `package.json`)。找不到回 `null`。
 *
 * ⚠️⚠️ **绝不能写成 `require.resolve('<包名>/package.json')`。** 那一句**恒抛**:
 *    这个包的 `exports` 里没有 `./package.json` 这一项,Node 直接给
 *    `ERR_PACKAGE_PATH_NOT_EXPORTED`。2026-10-22 第一版就是那么写的,后果不是"偶尔读不到",
 *    而是**整个版本功能是死的** —— 两边的 SDK 版本恒 `null`、两格恒「问不出来」、
 *    一键升级恒「找不到依赖树」。单测一片绿(它们 mock 了这两个函数),是在真节点上
 *    curl 一条 `node.versions` 才看见 `sdkOnDisk: null` 的。
 *
 * 改成解析**入口**(`exports` 的 `"."` 一定有)再往上走到包根。认包根的判据是
 * **`package.json` 里的 `name` 对得上**,不是数几层 `dirname` ——
 * 入口将来从 `./sdk.mjs` 挪到 `./dist/sdk.mjs`,数层数的写法会悄悄指到上一级目录去。
 */
function sdkPackageDir(): string | null {
  let dir: string
  try {
    dir = dirname(require.resolve(SDK_PKG))
  } catch {
    return null
  }
  // 入口文件通常就在包根,但别赌这个。往上找到名字对得上的那一层为止(最多 5 层,够深了)。
  for (let i = 0; i < 5; i++) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown }
      if (raw.name === SDK_PKG) return dir
    } catch {
      // 这一层没有 package.json / 读不动 —— 继续往上。
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

/**
 * **这个进程所在那棵依赖树的根** —— 也就是那个含 `node_modules/` 和 `package.json` 的目录。
 * 解析不出来(SDK 压根没装)回 `null`。
 *
 * ⚠️ 这个函数存在的意义是让"升级"和"检测"落在**同一棵树**上。节点侧的一键升级要拿它当
 *    `npm install` 的 cwd —— 换成猜路径(cwd、约定目录)的话,就可能检测的是 A 树、装的是
 *    B 树,而 2026-10-22 那次事故的病根恰恰就是两棵树没人对齐。
 *
 * ⚠️ 根上**必须真有一份 `package.json`** 才认。少了这一句,一棵残缺的树也会被当成根,
 *    而 `npm install` 在那里会自己往上走 —— 于是装到了一棵谁也没检测过的树上,
 *    正好把这个函数要防的事情又做了一遍。宁可回 `null` 让界面说"找不到依赖树"。
 */
export function sdkTreeRoot(): string | null {
  const pkgDir = sdkPackageDir()
  if (!pkgDir) return null
  // <根>/node_modules/@anthropic-ai/claude-agent-sdk → 去掉包名 / @scope / node_modules
  const root = dirname(dirname(dirname(pkgDir)))
  return existsSync(join(root, 'package.json')) ? root : null
}

/** SDK 包随附的那份 CLI 的版本号(SDK package.json 的 `claudeCodeVersion`)。 */
export function bundledCliVersion(): string | null {
  const pkgDir = sdkPackageDir()
  if (!pkgDir) return null
  try {
    const raw = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { claudeCodeVersion?: unknown }
    return typeof raw.claudeCodeVersion === 'string' ? raw.claudeCodeVersion : null
  } catch {
    return null
  }
}

export function sdkPackageVersion(): string | null {
  const pkgDir = sdkPackageDir()
  if (!pkgDir) return null
  try {
    const raw = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof raw.version === 'string' ? raw.version : null
  } catch {
    return null
  }
}

/**
 * 登录框里给人**拿去自己的终端里跑**的那条命令。
 *
 * 用 Selena 自带那份二进制而不是裸 `claude` —— PATH 里可能压根没装,或者装的是另一个版本;
 * `shQuote` 同 `tree-migrate.ts` 的用法,防路径里带空格/引号(打包路径、用户名带空格的 macOS 账户都见过)。
 *
 * ⚠️ 必须带 `CLAUDE_CONFIG_DIR=…` 前缀:人自己开的终端不是 Selena 派生的,继承不到 `initClaudeConfigDir`
 *    设的那份 env。不带的话登录记进 `~/.claude`,Selena 读的 `<userData>/claude-home` 照样是没登录 ——
 *    人照着做完了、回来点「我已登录」还是不行,而且看不出为什么。
 */
export function loginCommand(): string {
  const dir = process.env['CLAUDE_CONFIG_DIR']
  const bin = `${shQuote(claudeBinPath())} auth login`
  return dir ? `CLAUDE_CONFIG_DIR=${shQuote(dir)} ${bin}` : bin
}

/**
 * Selena 自己持有的 Claude Code 配置目录 —— 钉死成 `<userData>/claude-home`。
 * 只在主进程启动早期(`index.ts`,紧跟 `applyUserDataProfile()`)调这一次,全进程共享。
 *
 * 设完之后 CLI/SDK 的凭据解析、`~/.claude/projects` 落点全部跟着这个目录走(实测见
 * `e2e/claude-config-dir-probe.mjs`);`transcript-dir.ts` 的 `claudeHomeDir()` 只读这同一个
 * env,两边靠它对齐,不用另外传参。
 *
 * ⚠️ 只设一次,不重入。子进程(`terminal.ts` 的 pty、`agent.ts`/`butler-session.ts` 的 SDK
 * 调用)全靠 `env: {...process.env, ...}` 的展开自动继承 —— 不需要各自记得单独传一遍
 * (那正是这类"到处传一个参数"设计容易漏掉调用点的地方)。
 */
export function initClaudeConfigDir(userDataPath: string): void {
  process.env['CLAUDE_CONFIG_DIR'] = join(userDataPath, 'claude-home')
}

/** `claude auth status --json` 的那几个字段(只取我们要的)。 */
export interface ClaudeAuthStatus {
  loggedIn: boolean
  /** 'claude.ai' / 'console' / … —— 排查用,不参与判断。 */
  authMethod?: string
  email?: string
}

/**
 * 问一次 CLI 自己:现在到底登没登录。
 *
 * 这是**地面真相**,比读 `~/.claude.json` 有没有 `oauthAccount` 那个启发式强:后者在"登录过、
 * 但令牌已经过期且刷不动"时照样是 true —— 也就是用户撞上的这个场景,预检恰恰看不出来。
 *
 * ⚠️ 我没能在"令牌真过期"的机器上验过它会不会翻成 `loggedIn:false`(手头这台是好的,输出
 * `{"loggedIn":true,…}`)。所以它只用来**加一道判断**,拿不到答案(没装 / 超时 / 输出不是
 * JSON)时返回 null,由调用方退回原来的启发式 —— 绝不能因为探测本身失败就说人家没登录。
 */
export async function claudeAuthStatus(timeoutMs = 6_000): Promise<ClaudeAuthStatus | null> {
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const done = (r: ClaudeAuthStatus | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(claudeBinPath(), ['auth', 'status', '--json'], {
        // ⚠️ PATH 必须增广(见 bin-path.ts)。`CLI_FALLBACKS` 里那两个 —— homebrew 装的
        // `claude` —— 是 `#!/usr/bin/env node` 的**脚本**,PATH 里没 node 就连启动都做不到:
        // `env` 往 stderr 打一行、退出码 127、stdout 一个字节都没有,`parseAuthStatus` 找不到
        // `{` → null → 调用方退回"读 ~/.claude.json 有没有 oauthAccount"那个启发式。也就是说
        // 这条**地面真相**在从 Dock 起的 app 里一直是哑的,而它哑掉的方式恰好和"没装"一样,
        // 谁都不会发现。2026-09-02 会议室插件全挂就是同一个坑(它调的外部 CLI),那次查了半天。
        // 自带那份(`resolveBundledClaudeBinary`)是编译好的二进制、不需要 node —— 但走到
        // fallback 的老开发机上就需要,而这里恰恰不知道自己走的是哪一支。
        env: { ...process.env, PATH: augmentedPath() },
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      resolve(null)
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* 已经没了 */
      }
      done(null)
    }, timeoutMs)
    child.stdout?.on('data', (c) => (out += String(c)))
    child.on('error', () => done(null))
    child.on('close', () => done(parseAuthStatus(out)))
  })
}

/** 从 CLI 输出里挑出那个 JSON(前面可能先打了别的行)。认不出来给 null,不猜。 */
export function parseAuthStatus(out: string): ClaudeAuthStatus | null {
  const start = out.indexOf('{')
  if (start === -1) return null
  try {
    const o = JSON.parse(out.slice(start)) as Record<string, unknown>
    if (typeof o['loggedIn'] !== 'boolean') return null
    return {
      loggedIn: o['loggedIn'],
      ...(typeof o['authMethod'] === 'string' ? { authMethod: o['authMethod'] } : {}),
      ...(typeof o['email'] === 'string' ? { email: o['email'] } : {})
    }
  } catch {
    return null
  }
}

// ── 「撞上过期」这一格 ────────────────────────────────────────────────────────
// 有它才知道用户点完「我已登录,继续」之后**该不该拆会话**:拆会话对主对话几乎无代价
// (下一轮带 resume 重建),但秘书那段是要丢上下文的 —— 只是路过点开登录框看一眼的人,
// 不该被顺手清掉秘书的记忆。

let expired = false

/** 有会话报了认证失败。**幂等**,重复调只是保持这一格是 true。 */
export function noteAuthExpired(): void {
  expired = true
}

/** 现在是不是处在"认证挂了"的状态(不清标志)。 */
export function authExpired(): boolean {
  return expired
}

/** 取走并清掉这一格 —— 重新登录成功后调一次,返回值决定要不要拆会话。 */
export function takeAuthExpired(): boolean {
  const was = expired
  expired = false
  return was
}
