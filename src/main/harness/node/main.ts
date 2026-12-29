// ─────────────────────────────────────────────────────────────────────────────
// main —— colima 执行节点的**可执行入口(bootstrap shim)**。纯 Node、零 electron。
// ─────────────────────────────────────────────────────────────────────────────
//
// entry.ts 当初**故意**不含顶层「起服务」块(它对打包格式敏感),把这块留给 H4d。这里就是那块:
// 一个极薄的引导 —— 读 env → runHarnessNode → 打印监听地址 → 挂 SIGTERM/SIGINT 优雅关停。
//
// 打包:由 `scripts/build-harness-node.mjs` 以本文件为 entryPoint、esbuild 打成**自包含 CJS**
//       (`dist/harness-node/selena-harness-node.cjs`),连同 `ws` 一起 bundle,不需要 node_modules。
//       产物拷进 colima VM 的**内部磁盘**(如 /home/<user>.guest/selena-node/,在 /dev/root,
//       宿主上的文件扫描碰不到),`node selena-harness-node.cjs` 直接跑。见 设计文档 H4d。
//
// ⚠️ 当前 driver 是 headless-driver 的**接缝**:进程能起、/health 能探活、/ws 能收控制面连接,
//    但真正 create 一段会话会 fatal(去 electron 化的收窄 createSession 归 H4e 现场接线)。
//    这对 H4d 的目标(代码落在 VM 不透明磁盘 + 进程可达)已经足够。

import type { AddressInfo } from 'node:net'
import { runCursorHost } from '../cursor/host/entry'
import { runHarnessNode, type HarnessNodeServer } from './entry'
import { CURSOR_HOST_ARG } from './node-cursor-sdk'

function describeAddress(addr: AddressInfo | string | null): string {
  if (addr && typeof addr === 'object') return `${addr.address}:${addr.port}`
  return String(addr)
}

/**
 * 兜底:已经开始服务之后,任何漏网的异常都**不许**打死这个进程。
 *
 * 为什么值得破一次「不要吞 uncaughtException」的规矩:这是个长驻的单进程服务,控制面的
 * 文件树、编辑器、搜索、Git 全挂在它一个人身上。它一死,Selena 那边不会弹任何东西 ——
 * 每个请求变成 ECONNREFUSED,`remoteFs` 按三态约定回 `null`(=「读不到」),界面就是**一片
 * 空白的文件树**,人只会以为"这项目是空的"。真机上已经这样死过一次:`git --version` 的
 * stdin EPIPE(见 rpc.ts 那处注释),一条命令带走整个节点,后面 25 条判定全废。
 *
 * 装的时机是**监听成功之后**,所以「配置非法」「端口被占」这类起步期的致命错误照旧退出 ——
 * 那些必须让人看见,不能带病运行。
 */
function installLastResort(): void {
  process.on('uncaughtException', (err) => {
    console.error('[selena-harness-node] 未捕获异常(已记录,节点继续服务):', err instanceof Error ? err.stack : String(err))
  })
  process.on('unhandledRejection', (reason) => {
    console.error(
      '[selena-harness-node] 未处理的 Promise 拒绝(已记录,节点继续服务):',
      reason instanceof Error ? reason.stack : String(reason)
    )
  })
}

function main(): void {
  let node: HarnessNodeServer
  try {
    node = runHarnessNode(process.env)
    // 配置已经读完。留在环境里会被每段会话的 shell 继承:agent 跑一句 `env`,节点的令牌就进了对话。
    delete process.env['SELENA_NODE_TOKEN']
  } catch (err) {
    // 配置非法(令牌缺失/端口越界/cwdRoot 非绝对路径):宁可起不来,不带病运行。
    console.error('[selena-harness-node] 启动失败:', err instanceof Error ? err.message : String(err))
    process.exit(1)
    return
  }

  const logListening = (): void => {
    console.log(
      `[selena-harness-node] 已监听 ${describeAddress(node.server.address())};` +
        ' /health 探活,/ws 收控制面连接(令牌鉴权)。'
    )
    installLastResort()
  }
  // listen 是异步的:address() 要等 'listening' 事件后才有端口(和 entry.test.ts 同一个坑)。
  if (node.server.listening) logListening()
  else node.server.once('listening', logListening)

  // 监听失败(如 EADDRINUSE):打清楚原因并非 0 退出。
  node.server.on('error', (err) => {
    console.error('[selena-harness-node] 服务错误:', err instanceof Error ? err.message : String(err))
    process.exit(1)
  })

  // 容器/进程停机信号:优雅关停(先关 wss 再关 http;serve 桥的 dispose 会 fail-closed 解挂权限)。
  let closing = false
  const shutdown = (sig: string): void => {
    if (closing) return
    closing = true
    console.log(`[selena-harness-node] 收到 ${sig},正在优雅关停…`)
    node.close().then(
      () => {
        console.log('[selena-harness-node] 已关停。')
        process.exit(0)
      },
      (err) => {
        console.error('[selena-harness-node] 关停出错:', err instanceof Error ? err.message : String(err))
        process.exit(1)
      }
    )
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

// 同一份程序也当 Cursor 的宿主进程用(node-cursor-sdk.ts):VM 里只推这一个文件。
if (process.argv[2] === CURSOR_HOST_ARG) {
  runCursorHost(process.argv.slice(3)).catch((e) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
} else main()
