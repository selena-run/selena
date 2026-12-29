// electron-vite 的入口(out/main/cursor-host.js)。节点 bundle 不经过这里,由 node/main.ts 分派到 runCursorHost。
import { runCursorHost } from './entry'

runCursorHost(process.argv.slice(2)).catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
