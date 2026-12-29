// 原生 `claude` 可执行文件的路径 —— 自己算一次、缓存住,然后**显式**传给每个 `query()` 的
// `pathToClaudeCodeExecutable`。
//
// ── 为什么必须自己算 ────────────────────────────────────────────────────────
// 不传这个选项时,SDK 会自己找,而它为了在 Linux 上分辨 glibc / musl 走的是这么一句:
//
// ⓘ 那个函数**没有稳定的名字,也没有稳定的落点**,别按名字去找:0.3.220/0.3.259 它叫 `tG`、
//   只在 `sdk.mjs` 里;0.3.308 改叫 `ns`,搬进了新拆出来的 `core.mjs`(`sdk.mjs` 里还有一份
//   副本)。认形状不认名字 —— 下面那句 `glibcVersionRuntime` 是它唯一没变过的特征,
//   `grep -l glibcVersionRuntime node_modules/@anthropic-ai/claude-agent-sdk/*.mjs` 一条就能定位。
//
//     process.report?.getReport()?.header?.glibcVersionRuntime === undefined
//
// `process.report.getReport()` 是 Node 的**诊断报告**:同步生成,里面有 JS 堆统计、所有 libuv
// 句柄、每条线程的原生调用栈、进程加载的**全部共享库**清单。在裸 node 里它 4.7ms;在 Electron
// 主进程里 2026-09-29 实测 **1721 / 2749 / 3596ms**(三趟 CPU profile,V8 采样器逐样本量的
// 自身耗时)—— 差三个数量级,因为 Electron 主进程加载的 .so 和句柄多得多。
//
// 而它是**每次 `query()` 都调**的,不缓存。于是每开一次会话 / 每问一次一次性问答,主进程就
// 同步冻 2~4 秒:那期间 IPC 全排队,渲染层却一帧不卡(它在自己的进程里),所以从界面上根本看不
// 出是主进程的锅。e2e 里唯一撞上这条的是 md-block-edit 的 MDB-3 —— 它在应用起来 ~3 秒就断言
// "自动保存已经落盘",而那一刻 suggestions 的第一次 `askOnce` 正好在发,于是 8s 闸偶尔超时。
//
// ── 这里怎么算 ──────────────────────────────────────────────────────────────
// 候选名单照抄 `tG` 的规则(平台-架构,Linux 上多一个 `-musl` 变体),唯一的区别是 musl 判定
// 不用诊断报告,改读 `/proc/self/maps` 找 `/ld-musl-`(几 KB 的一次读)。算完缓存,进程内只算一次。
//
// 解析失败就返回 `undefined` —— 调用方照旧把这个字段传下去,SDK 见到空值会退回它自己那套
// (慢,但能用)。也就是说这个模块**只可能让事情变快,不可能让它跑不起来**。
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

const PKG = '@anthropic-ai/claude-agent-sdk'

/**
 * 候选包名,顺序 = 优先级。**纯函数**,单测钉住它和 sdk.mjs 的 `tG` 同形。
 *
 * ⚠️ **别假设只有本机该装的那一个在**。两种都实测见过,所以顺序不是可有可无的摆设 ——
 *    挑错了会 spawn 一个跑不起来的二进制:
 *    · 2026-09-29(npm 10):glibc 和 musl 两个变体**同时装着**,npm 没按 libc 过滤
 *      optionalDependencies。
 *    · 2026-10-22(npm 11,升 0.3.308 那次):只装了 `-linux-arm64`,musl 变体不在。
 *    `cpu`/`os` 字段 npm 一直是过滤的,`libc` 这一维则跟着 npm 版本走。
 */
export function nativePkgCandidates(env: { platform: string; arch: string; musl: boolean }): string[] {
  if (env.platform !== 'linux') return [`${PKG}-${env.platform}-${env.arch}`]
  const glibc = `${PKG}-linux-${env.arch}`
  const musl = `${glibc}-musl`
  return env.musl ? [musl, glibc] : [glibc, musl]
}

/** 这台机器的 libc 是不是 musl。只在 Linux 上问得有意义。 */
export function isMusl(): boolean {
  if (process.platform !== 'linux') return false
  try {
    // 自己进程的内存映射里就写着动态链接器是哪个:glibc 是 ld-linux-*,musl 是 ld-musl-*。
    if (readFileSync('/proc/self/maps', 'utf8').includes('/ld-musl-')) return true
  } catch {
    /* 没有 procfs(容器里偶尔挂不上)—— 退到看文件在不在 */
  }
  const loader = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch
  return existsSync(`/lib/ld-musl-${loader}.so.1`)
}

let cached: string | undefined | null = null // null = 还没算过

/**
 * 原生 `claude` 的绝对路径;找不到时 `undefined`(调用方照传,SDK 自己兜底)。
 *
 * ⚠️ **每个 `query()` 都要带上它**,漏一个那条路径就还是每次冻 2~4 秒。`model-config.ts` 的
 * `sdkEnvOptions()` 已经替大多数调用点带上了;不走它的(用量探测那一处)得自己写。
 * `sdk-binary.test.ts` 里有一条扫源码的闸盯着这件事。
 */
export function claudeCodeExecutable(): string | undefined {
  if (cached !== null) return cached
  const suffix = process.platform === 'win32' ? '.exe' : ''
  // 解析起点用 `app.getAppPath()`,同 svgbob.ts 找 .wasm 那条路(见那边的注释):
  // dev 下它是仓库根,打包后是 `…/Resources/app`,两边都直接压着同一棵真实的 node_modules
  // (electron-builder.yml `asar: false`)。用 `__filename` 也行,但那个在单测里不存在。
  const req = createRequire(join(app.getAppPath(), 'package.json'))
  for (const name of nativePkgCandidates({ platform: process.platform, arch: process.arch, musl: isMusl() })) {
    try {
      const p = req.resolve(`${name}/claude${suffix}`)
      if (existsSync(p)) return (cached = p)
    } catch {
      /* 这个变体没装(optionalDependencies 按平台装)—— 试下一个 */
    }
  }
  return (cached = undefined)
}

/** 测试用:清掉缓存。 */
export function resetClaudeCodeExecutableCache(): void {
  cached = null
}
