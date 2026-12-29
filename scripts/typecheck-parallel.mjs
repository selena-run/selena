// ─────────────────────────────────────────────────────────────────────────────
// typecheck-parallel —— 4 个 tsconfig(node/web/mobile/ios)并发跑,而不是 `&&` 串起来。
// ─────────────────────────────────────────────────────────────────────────────
//
// 原来 `npm run typecheck` 是 `typecheck:node && typecheck:web && typecheck:mobile`——
// 三个互不相干的 tsc 进程,却硬串成前一个全绿才敢起下一个。三份加起来的时间是三份之和,
// 而三台 tsc 各自吃的是不同的 tsconfig(main / renderer / mobile 三棵互不重叠的源码树),
// 并发跑并不会互相踩(各自的 `--composite false` 也保证没有共享的 `.tsbuildinfo`)。
//
// 不用 `a & b & c & wait` 这种 shell 写法:那样三个进程的 stdout/stderr 会**交错打印**,
// 一旦有人报错,读起来分不清哪条错误属于哪个 tsconfig —— 排查体验比串行还差。这里用
// `child_process.spawn` 各自攒下输出,等进程退出后按**固定顺序**(node → web → mobile → ios)
// 整块打印,失败的那个块打红色标题,方便一眼定位。
//
// 只给 package.json 用:`node scripts/typecheck-parallel.mjs`。
//
// ── 增量(2026-10-04)────────────────────────────────────────────────────────
// 三个 tsc 都带 `--incremental` + **各自独立**的 `.tsbuildinfo`。实测(这台 4 核机):
//   web   冷 12.6s → 没改动 1.7s → 真改一次 App.tsx 4.5s
//   node  冷  8.4s → 没改动 1.8s
// 整条 `npm run typecheck` 从 16.9s 掉到 ~5s。
//
// ⚠️ `--composite false` 要留着,它和 `--incremental` 不是一回事:composite 会强制
//    `declaration: true` 并要求工程引用那一套;我们只要"记住上次查到哪儿"这半边。
//
// ⚠️ buildinfo 落 `node_modules/.cache/` 而不是仓库里,有两个具体理由:
//    ① 这个工作区常有别的 session 在干活,放仓库里就会进到别人的 `git status`/stash;
//    ② node_modules 不进 rsync,所以宿主镜像那边不会收到一份**别的机器**写的 buildinfo
//       (路径和 mtime 都对不上,那种缓存只会帮倒忙)。
//
// ⚠️ 并发写同一个 buildinfo 会不会把它写坏、进而让 tsc 挂掉?实测**不会**:故意灌一个
//    `{"corrupt` 进去,tsc 原样 exit=0,静默退回全量再把它写回正常 —— 失败方向是
//    "多花一趟全量",不是"漏报类型错误"。所以这里不加锁。
//
// 退回全量:`SELENA_TSC_FULL=1 npm run typecheck`。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const CONFIGS = [
  { name: 'node', tsconfig: 'tsconfig.node.json' },
  { name: 'web', tsconfig: 'tsconfig.web.json' },
  { name: 'mobile', tsconfig: 'tsconfig.mobile.json' },
  // ios/web —— 原生壳子里那张内容层网页。**不在别的 tsconfig 里**(理由见那份文件头注):
  // 不单列的话它从来不会被检查,而 vite 那趟只转译不查类型。没有这份 tsconfig 时跳过。
  ...(existsSync('tsconfig.ios.json') ? [{ name: 'ios', tsconfig: 'tsconfig.ios.json' }] : []),
  // 插件(utilityProcess 里跑,不准碰 electron)—— 见 tsconfig.plugins.json 头注。总是跑:没有本地插件组时,
  // 但 src/plugin-api 和 plugins/public 一直在(include 不会空,不会 TS18003),样例插件的类型就靠这一路查。
  { name: 'plugins', tsconfig: 'tsconfig.plugins.json' }
]

const CACHE_DIR = join('node_modules', '.cache', 'selena-tsc')
const FULL = process.env.SELENA_TSC_FULL === '1'
if (!FULL) mkdirSync(CACHE_DIR, { recursive: true })

/** 跑一个 tsc,攒下它的输出和退出码,**不**边跑边打印(避免和另外两个交错)。 */
function runOne({ name, tsconfig }) {
  return new Promise((resolve) => {
    const args = ['tsc', '--noEmit', '-p', tsconfig, '--composite', 'false']
    if (!FULL) args.push('--incremental', '--tsBuildInfoFile', join(CACHE_DIR, `${name}.tsbuildinfo`))
    const child = spawn('npx', args, {
      shell: process.platform === 'win32' // npx 在 Windows 上得走 shell 才找得到
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => resolve({ name, code: code ?? 1, out }))
  })
}

const results = await Promise.all(CONFIGS.map(runOne))

let anyFailed = false
for (const { name, code, out } of results) {
  const ok = code === 0
  if (!ok) anyFailed = true
  const label = ok ? `\x1b[32m✓ typecheck:${name}\x1b[0m` : `\x1b[31m✗ typecheck:${name}\x1b[0m`
  console.log(label)
  if (out.trim()) console.log(out.trim())
}

process.exit(anyFailed ? 1 : 0)
