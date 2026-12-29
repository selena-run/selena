// ─────────────────────────────────────────────────────────────────────────────
// 节点侧:把这台机器的 SDK 装到指定版本。  (版本检测 P4 · 一键升级)
// ─────────────────────────────────────────────────────────────────────────────
//
// ## 这个一键比 LSP 那个危险,危险在三处
//
// LSP 装的是一个**旁边的**东西(`~/.selena-lsp` 里一个独立的 server),装坏了节点照样跑。
// 这里装的是**节点自己正在用的那个包**:
//
//   ① 装到一半断了 ⇒ `node_modules/@anthropic-ai/claude-agent-sdk` 处在半残状态,
//      节点下次重启直接起不来 —— 而它就是那台机器上跑一切任务的东西。
//   ② 两次点击 ⇒ 两个 npm 并发写同一棵树,产物是随机损坏,**两边退出码都可能是 0**。
//      所以下面那个 `current` 单飞表不是优化,是正确性。
//   ③ 装完**不等于生效**:npm 是 unlink + 写新文件,正在跑的进程持有旧 inode,
//      它会继续跑旧代码直到重启(2026-10-22 实测)。
//
// ③ 不需要额外的通知机制:装完之后 `sdkOnDisk` 变了而 `sdkAtBoot` 没变,控制面第一格
// 自动变成 `needs-restart`(见 versions.ts 文件头「为什么 sdk 有两个版本字段」)。
//
// ## 装到哪棵树 —— 必须是**正在用的那一棵**
//
// 不靠 cwd,也不靠约定路径,而是从 `require.resolve('@anthropic-ai/claude-agent-sdk')`
// 反推:`<根>/node_modules/@anthropic-ai/claude-agent-sdk/package.json` → `<根>`。
// 这不是图方便 —— 它保证了"我们检测的那棵树"和"我们装的那棵树"是同一棵。
// 2026-10-22 那次事故的病根恰恰就是两棵树没人对齐,换成猜路径等于把同一个洞再挖一遍。
//
// ## 为什么命令里带 `@<精确版本>` 而不是 `npm update`
//
// 节点那棵树的 package.json 写的是 `"^0.3.245"`,而 0.3.308 **在这个 range 之内** ——
// 把它钉死在 0.3.245 的是 package-lock.json。所以 `npm install`(按 lock 装)什么也不会变,
// 得显式给版本。给精确版本还有第二个好处:控制面说要装哪个就是哪个,不让 registry 的
// `latest` 在这两秒里飘。

import { isExactVersion } from '../../../shared/harness-version'
import { sdkPackageVersion, sdkTreeRoot } from '../../claude-auth'
import type { NodeSdkInstall } from '../../harness-fs'
import { npmErrorTail, npmInstall } from './npm-install'

/** 写死的包名。控制面**只能**报版本号,包名不过线 —— 见 harness-fs.ts 那条 op 的警告。 */
const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'

/**
 * 进行中的那一次。**整台节点只有一个** —— 见文件头 ②。
 *
 * 和 lsp 那张 `installs` 表的区别:那边按 serverId 分桶(可以同时装好几个不同的 server),
 * 这边不分 —— 要装的永远是同一个包、同一棵树,"同时装两个版本"不是一种合法状态。
 */
let current: NodeSdkInstall | null = null

/** 失败状态的小工具 —— 顺手把单飞表放掉,免得漏一处就再也点不动。 */
function fail(version: string, error: string): NodeSdkInstall {
  const s: NodeSdkInstall = { phase: 'failed', version, error }
  current = s
  return s
}

/**
 * 起一次升级。**立刻回**当前状态,npm 在后台跑。
 *
 * 已经在装了就**跟着这一次**,不另起 —— 见文件头 ②。
 */
export function sdkInstall(rawVersion: unknown): NodeSdkInstall {
  if (!isExactVersion(rawVersion)) {
    // 这句话要能让人看出是**闸**拦的,不是 npm 失败了 —— 两者的下一步完全不同。
    return fail(typeof rawVersion === 'string' ? rawVersion : '', '版本号格式不对:只接受 1.2.3 这种三段数字')
  }
  const version = rawVersion

  if (current?.phase === 'installing') return current

  // ⚠️ 必须是**正在用的那一棵**(见文件头「装到哪棵树」)。解析不出来就不装 ——
  //    回 null 是真实状态(SDK 压根没装),而那时候猜一个路径就可能在别人的树里 npm install。
  const root = sdkTreeRoot()
  if (!root) {
    return fail(version, '找不到这台节点的依赖树(SDK 还没装过?)—— 不猜路径,免得装到别人的树里')
  }

  const start: NodeSdkInstall = { phase: 'installing', version }
  current = start

  void npmInstall(root, `${SDK_PACKAGE}@${version}`)
    .then((r) => {
      // ★ 独立复核:npm 退出码 0 ≠ 装成了这个版本。真去读一遍磁盘上的 package.json。
      //    `sdkPackageVersion()` 只拿 require.resolve **定位路径**,内容是 readFileSync
      //    真读盘的(见 claude-auth.ts 那条注释) —— 换成 `require(p)` 的话模块缓存会让它
      //    一直回旧版本号,这次复核就恒等于"没装成",或者更糟:恒等于装之前那个数。
      const installed = sdkPackageVersion()
      if (r.code !== 0) {
        current = { phase: 'failed', version, ...(installed ? { installed } : {}), error: npmErrorTail(r) }
        return
      }
      if (installed !== version) {
        // 退出码是 0,磁盘上却不是这个版本。多半是 lock / peer 约束把它解析到别处了。
        current = {
          phase: 'failed',
          version,
          ...(installed ? { installed } : {}),
          error: `npm 说装完了,但磁盘上是 ${installed ?? '读不出来'} —— 没装成 ${version}`
        }
        return
      }
      // ⚠️ `needsRestart` 恒为 true:到这儿**一定**是"装好了但没生效"。见文件头 ③。
      current = { phase: 'done', version, installed, needsRestart: true }
    })
    .catch((e: unknown) => {
      // 吞掉的话状态永远停在 installing,轮询转圈、单飞表占死。
      current = { phase: 'failed', version, error: `安装过程异常:${String(e)}` }
    })

  return start
}

/** 轮询。`null` = 这台机器上没有记录(节点重启过,或压根没起过)——**不是**失败。 */
export function sdkInstallStatus(): NodeSdkInstall | null {
  return current
}

/** 只给测试用:把单飞表清掉。 */
export function __resetSdkInstall(): void {
  current = null
}
