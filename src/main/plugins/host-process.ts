// HostProc 的生产实现:Electron utilityProcess。和 host-session 分开,是为了 host-session / manager
// 的单测不碰 electron(单测用进程内的假进程,见 manager.test.ts)。
//
// 产物:electron.vite.config.ts 的 main 多一个入口 `plugin-host` → out/main/plugin-host.js,
// 和 index.js 同目录,所以这里用 __dirname 拼。

import { MessageChannelMain, utilityProcess, type MessagePortMain } from 'electron'
import { join } from 'node:path'
import type { HostProc, MainLine } from './host-session'
import type { HostToMain, MainToHost, PluginToMain } from './protocol'

export function spawnPluginHost(): HostProc {
  const child = utilityProcess.fork(join(__dirname, 'plugin-host.js'), [], {
    serviceName: 'Selena Plugin Host',
    stdio: 'pipe'
  })
  const exitCbs: Array<(code: number | null) => void> = []
  const errCbs: Array<(chunk: string) => void> = []
  let exited = false

  child.on('exit', (code) => {
    if (exited) return
    exited = true
    for (const cb of exitCbs) cb(code)
  })
  // 插件的 console.log 也走 stdout —— 不往主进程的日志里灌(它有 ctx.log),只把 stderr 留作崩溃现场。
  child.stdout?.on('data', () => {})
  child.stderr?.on('data', (b: Buffer) => {
    const s = b.toString('utf8')
    for (const cb of errCbs) cb(s)
  })

  return {
    get pid() {
      return child.pid
    },
    postMessage(msg: MainToHost) {
      if (exited) return
      child.postMessage(msg)
    },
    postInit(msg) {
      if (exited) return []
      const chans = msg.plugins.map(() => new MessageChannelMain())
      // port2 转交给宿主,主进程只留 port1。
      child.postMessage(msg, chans.map((c) => c.port2))
      return chans.map((c) => mainLine(c.port1))
    },
    onMessage(cb) {
      child.on('message', (m: unknown) => cb(m as HostToMain))
    },
    onExit(cb) {
      exitCbs.push(cb)
    },
    onStderr(cb) {
      errCbs.push(cb)
    },
    kill() {
      if (!exited) child.kill()
    }
  }
}

function mainLine(p: MessagePortMain): MainLine {
  return {
    post: (m) => p.postMessage(m),
    onMessage: (cb) => {
      p.on('message', (e) => cb(e.data as PluginToMain))
      p.start()
    },
    close: () => p.close()
  }
}
