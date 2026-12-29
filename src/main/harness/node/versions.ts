// ─────────────────────────────────────────────────────────────────────────────
// 节点侧:这台机器上 SDK / CLI 的真实版本。  (版本检测 P1)
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要有这个文件 —— 2026-10-22 的一次真实事故:仓库的 SDK 升到 0.3.308、四道闸全绿、
// 反编译复核都做了,**而实际在跑的节点还是 0.3.245**,装于两个月前、之后无人维护。
// 病根是有两棵独立的依赖树(bundle 把 SDK 标成 external,运行时从节点自己的 node_modules
// 解析),而没有任何东西知道它们该一致。详见 设计文档 §1。
//
// ── 这里只报事实,不做判断 ────────────────────────────────────────────────────
// 「落后了没有」是**控制面**的事:判据要拿节点的版本和控制面自己装的那份比,而节点压根
// 不知道控制面装的是什么。让节点回一个 `outdated: true` 等于让同一件事有两个出处 ——
// 和 `lsp.status` 不回传开关档是同一条理由(见 harness-fs.ts 那条 op 的注释)。
//
// ── 为什么 sdk 有两个版本字段,不是一个 ───────────────────────────────────────
// `sdkAtBoot` 是本进程**启动时**加载的那份,`sdkOnDisk` 是**此刻磁盘上**那份。平时两者相同;
// 它们分开的那段时间恰恰是最需要说清楚的状态:**升级装完了,但节点还没重启**。
// 这时 node_modules 里已经是新版,而正在服务的这个进程仍然跑着旧代码 —— 它持有旧文件的
// inode,npm 的 unlink+write 动不了它(2026-10-22 实测)。
//
// 只报一个数的话,这个状态必然被说成另外两件事之一,而两句都是假的:
//   · 只报 onDisk → "已经是新版了" —— 重启之前根本不生效;
//   · 只报 atBoot → "还没升" —— 装过了,再点一次就是第二个 npm 并发写同一个 node_modules。
// 两个都报,控制面才说得出那句对的:「已装 X,重启节点后生效」。

import { spawn } from 'node:child_process'

import { claudeBinResolution, sdkPackageVersion } from '../../claude-auth'
import type { NodeVersions } from '../../harness-fs'

/**
 * 问 `claude --version` 的超时。
 *
 * ⚠️ 必须有:这条 RPC 是一问一答,二进制要是坏了/挂住(架构不对的那份在某些内核上会卡死
 *    而不是立刻退),没有超时就是控制面那边一直转圈。超时回 `null` —— 它和"问出来是 2.1.245"
 *    是两句话,**不是** 0 也不是空串。
 */
const VERSION_TIMEOUT_MS = 5000

/**
 * 本进程启动时的那份 —— 模块加载时取一次快照,之后**永不更新**。
 *
 * 它刻意是个模块级常量而不是函数:一旦变成"查的时候再算",它就和 `sdkOnDisk` 是同一个数了,
 * 而这两个数要能分开,整个「装完了但没重启」的状态才说得出来。
 *
 * ⓘ `sdkPackageVersion()` 和控制面读自己版本用的是**同一个函数**(claude-auth.ts) ——
 *    两个 bundle 各自 resolve 到自己那棵树,正好是判据要比的两边。
 */
const SDK_AT_BOOT = sdkPackageVersion()

/** 从 `claude --version` 的输出里抠版本号。实测输出形如 `2.1.245 (Claude Code)`。 */
function parseCliVersion(out: string): string | null {
  const m = /\b(\d+\.\d+\.\d+)\b/.exec(out)
  return m ? m[1] : null
}

/** 跑一次 `<bin> --version`。拿不到(找不到、跑不起来、超时)一律 `null`。 */
function askCliVersion(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    let timer: ReturnType<typeof setTimeout>
    try {
      const child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(null)
      }, VERSION_TIMEOUT_MS)
      child.stdout.on('data', (c: Buffer | string) => {
        out += String(c)
      })
      // `error` 是"压根没跑起来"(ENOENT —— source 是 'path' 而 PATH 里没有时就走这条)。
      child.on('error', () => finish(null))
      child.on('close', () => finish(parseCliVersion(out)))
    } catch {
      finish(null)
    }
  })
}

/**
 * 这台节点上 SDK / CLI 的实际版本。
 *
 * ⚠️ `binResolution` 用 `fresh: true` —— 要的是磁盘现状,不是本进程启动时缓存下来的结论。
 *    升级装完之后,平台包可能**从没有变成有**(正是 2026-10-22 仓库那棵树的情形),
 *    那一刻 `binSource` 会从 `'path'` 翻成 `'bundled'`,而缓存会把这个翻转藏起来。
 */
export async function nodeVersions(): Promise<NodeVersions> {
  const { path, source } = claudeBinResolution({ fresh: true })
  return {
    sdkOnDisk: sdkPackageVersion(),
    sdkAtBoot: SDK_AT_BOOT,
    claudeBin: path,
    claudeVersion: await askCliVersion(path),
    binSource: source
  }
}
