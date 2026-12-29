// ─────────────────────────────────────────────────────────────────────────────
// fix-node-pty-spawn-helper —— postinstall:给 node-pty 预编译产物里的 spawn-helper 补执行位。
// ─────────────────────────────────────────────────────────────────────────────
//
// 事故(2026-12-13 在 selena-verify(mac)上实测):
//   `node-pty@1.1.0` 发布的 tarball 里 `prebuilds/darwin-*/spawn-helper` 就是 0644
//   (`npm pack node-pty@1.1.0 && tar tvzf` 可证,和 npm/Node 版本无关)。macOS 上 pty.fork
//   要 posix_spawn 这个 helper,没有 x 位就抛 `posix_spawnp failed.` —— Node 23.8 / 26 都一样。
//
// 谁受影响:
//   node-pty 加载顺序是 build/Release → build/Debug → prebuilds/<平台>。打包出来的 app 走
//   electron-builder 的 npmRebuild 自己编出 build/Release(那份 helper 有 x 位),所以不受影响;
//   受影响的是**没 rebuild 过、直接吃 prebuilds 的**那些 node_modules —— 验证镜像里的探针/e2e、
//   刚 `npm ci` 完的开发目录。
//
// 刻意的写法:
//   · 永远 exit 0。这是个补丁,不是闸:node-pty 不在(--omit=optional、换了实现)、目录结构
//     哪天变了,都只打一行说明然后放行 —— 不许把一次装依赖拖挂。
//   · 只补 x 位(| 0o111),不整个改成 0755:别顺手动别的权限位。
//   · 全平台都跑:Linux 上 prebuilds/darwin-* 也在包里,补了无害;Windows 没有这个 helper。

import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const prebuilds = join(root, 'node_modules', 'node-pty', 'prebuilds')

try {
  if (!existsSync(prebuilds)) process.exit(0)
  const fixed = []
  for (const dir of readdirSync(prebuilds)) {
    const helper = join(prebuilds, dir, 'spawn-helper')
    if (!existsSync(helper)) continue
    const mode = statSync(helper).mode
    if ((mode & 0o111) === 0o111) continue
    chmodSync(helper, mode | 0o111)
    fixed.push(dir)
  }
  if (fixed.length) console.log(`[postinstall] node-pty spawn-helper 补上执行位:${fixed.join(', ')}`)
} catch (err) {
  console.warn(`[postinstall] node-pty spawn-helper 补执行位失败(放行,不影响安装):${err instanceof Error ? err.message : err}`)
}
