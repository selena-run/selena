// 插件宿主进程的入口(electron-vite 打成 out/main/plugin-host.js,主进程用 utilityProcess.fork 起它)。
//
// ⚠️ 跑在 utilityProcess 里,见 host-runtime.ts 文件头的 import 限制。
//
// 插件里没接住的异常 / promise 拒绝:**记一笔、不退出**(同 VS Code extension host)。一个插件的
// 一次失手不该把所有插件一起带走;真把进程弄死的(原生模块段错误、OOM、process.exit)由主进程的
// supervisor 接住并重启。

// ⚠️ 必须是默认导入:`import * as` 打包后是一份冻住的命名空间拷贝,改它既改不到插件 require 到的那个对象、
// 还会在写属性时抛错(宿主起不来)。默认导入拿到的才是 module.exports 本身。
import childProcess from 'node:child_process'
import { appendFileSync } from 'node:fs'
import type { MainToHost, MainToPlugin, PluginToMain } from './protocol'
import { trackChildren } from './host-children'
import { createHostRuntime, type HostLine } from './host-runtime'

const port = process.parentPort
if (!port) {
  // 被人用裸 node 直接跑了。没有 parentPort 就没有任何事可做。
  console.error('[plugin-host] 没有 parentPort —— 这个文件只能由 Selena 主进程用 utilityProcess.fork 启动')
  process.exit(2)
}

// e2e 用:探针设 SELENA_E2E_HOST_FETCH_LOG=<文件>,宿主进程里的 fetch 换成「记下 URL 然后抛」。
// 插件跑在这个进程里,探针在主进程里换 globalThis.fetch 够不着它们(探针 integrations-probe 的 I6)。
const fetchLog = process.env.SELENA_E2E_HOST_FETCH_LOG
if (fetchLog) {
  globalThis.fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    try {
      appendFileSync(fetchLog, url + '\n')
    } catch {
      /* 记不下也照样拦 */
    }
    throw new TypeError('fetch failed (e2e: 网络已拦)')
  }
}

const runtime = createHostRuntime({ send: (msg) => port.postMessage(msg) })

// 插件还没 require(要等 init),这时包上 child_process,插件拿到的就是包过的。
trackChildren(childProcess, {
  onSpawn: (n) => port.postMessage({ t: 'child', ...n }),
  onExit: (pid) => port.postMessage({ t: 'child-exit', pid }),
  attribute: (stack) => runtime.attribute(stack)
})

/** MessagePortMain → HostLine。方法在这里就取下来绑好:插件是在这之后才 require 的,事后改原型改不到这几条线。 */
interface PortMain {
  postMessage(m: unknown): void
  on(ev: 'message', cb: (e: { data: unknown }) => void): void
  start(): void
  close(): void
}
function wrapLine(p: PortMain): HostLine {
  const post = p.postMessage.bind(p)
  const on = p.on.bind(p)
  const start = p.start.bind(p)
  const close = p.close.bind(p)
  return {
    post: (m: PluginToMain) => post(m),
    onMessage: (cb) => {
      on('message', (e) => cb(e.data as MainToPlugin))
      start()
    },
    close: () => close()
  }
}

port.on('message', (e: { data: MainToHost; ports?: PortMain[] }) => {
  runtime.onMessage(e.data, e.data?.t === 'init' ? (e.ports ?? []).map(wrapLine) : undefined)
})

function report(kind: string, err: unknown): void {
  const e = err instanceof Error ? err : new Error(String(err))
  const plugin = runtime.attribute(e.stack)
  port.postMessage({ t: 'log', plugin, level: 'error', text: `${kind}: ${e.stack ?? e.message}` })
}
process.on('uncaughtException', (e) => report('uncaughtException', e))
process.on('unhandledRejection', (e) => report('unhandledRejection', e))

port.postMessage({ t: 'ready' })
