// 读 `out/build-stamp.json` —— 「我现在跑的是哪一份源码」。
//
// 形状和格式化在 `shared/build-stamp.ts`(三边共用),产出在 `scripts/build-stamp.mjs`。
// 这个文件只负责**找到那个文件并读一次**。
//
// ⚠️ 读一次就缓存:它在进程生命周期内不会变(变了意味着有人在 app 跑着的时候重打了 ——
//    那时你要的也是"启动时装的是哪一版",不是"盘上现在躺着哪一版")。

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import { coerceBuildStamp, formatBuildStamp, type BuildStamp } from '../shared/build-stamp'

/**
 * 戳可能在哪。**纯函数**,单测钉住打包后的落点 —— 同 `svgbob.ts` 的 `wasmSearchPaths`。
 *
 * `asar: false`(electron-builder.yml 的取舍①),所以 `out/` 是磁盘上的真实目录:
 *   · dev :`app.getAppPath()` = 仓库根          ⇒ `<repo>/out/build-stamp.json`
 *   · 打包:`app.getAppPath()` = `…/Resources/app` ⇒ 同一条相对路径
 * 两边同形。`resourcesPath` 那条是兜底(万一哪天 asar 开了)。
 *
 * ⚠️ `resourcesPath` 可能是 `undefined` —— 它是 **electron 注入的**,裸 node 下根本不存在
 *    (单测里就是这样)。`join(undefined, …)` 会抛 TypeError,而这个函数的调用方
 *    `buildStamp()` 对外承诺"绝不抛"。少了这道判空,一个本该静默降级的诊断信息会在
 *    主进程启动早期把整个 app 炸掉 —— 代价和它的价值完全不成比例。
 */
export function stampSearchPaths(o: { appPath: string; resourcesPath?: string }): string[] {
  const REL = join('out', 'build-stamp.json')
  return [join(o.appPath, REL), ...(o.resourcesPath ? [join(o.resourcesPath, 'app.asar.unpacked', REL)] : [])]
}

let cached: BuildStamp | null | undefined

/**
 * 读出来。**找不到 / 解析不了一律 `null`**,绝不抛 —— 它只是个诊断信息,
 * 不该有任何一条路径因为"版本戳坏了"而起不来。
 *
 * ⚠️ `null` 本身是**有意义的信息**,不是"没拿到":它表示这个产物不是 `npm run build`
 *    打出来的。调用方必须把这一档如实说出来(见 `formatBuildStamp` 的注释)。
 */
export function buildStamp(): BuildStamp | null {
  if (cached !== undefined) return cached
  cached = null
  for (const p of stampSearchPaths({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath })) {
    if (!existsSync(p)) continue
    try {
      cached = coerceBuildStamp(JSON.parse(readFileSync(p, 'utf8')))
    } catch {
      /* 坏文件 = 当没有。方向是保守的:宁可说"没有戳"也不猜一个版本号出来。 */
    }
    if (cached) break
  }
  return cached
}

/**
 * 启动时打一行。
 *
 * **为什么值得占一行启动日志**:iOS 那边要治的是同一类毛病(换了 appex 不等于换了代码),
 * 而在这台 mac 的验证镜像上,"跑的是旧代码"今天唯一的识别手段是人去数一句提示里的秒数。
 * 有了这一行,任何一次"怎么改了没反应"都可以先对一眼指纹,一秒钟排除掉半个方向。
 */
export function traceBuildStamp(trace: (s: string) => void): void {
  trace(`[build] ${formatBuildStamp(buildStamp())}`)
}

/** 测试用:清掉那次缓存。 */
export function __resetBuildStampForTest(): void {
  cached = undefined
}
