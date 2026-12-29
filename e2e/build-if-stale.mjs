// `npm run e2e` 前的增量 build 判断 —— src/ 没动过就别再 build 一遍(实测一次 ~10s)。
//
// ⚠️ **刻意不提供 `--no-build` 之类的手动开关。** 那种开关的问题不是它偶尔用错,而是它一定
// 会在某次"我确定没改代码"里骗人 —— 拿旧的 out/ 跑出一片绿,而绿的是上一版代码。这个仓库
// 已经在同类陷阱上栽过两次(harness 铁律 4 的 CLAUDE_CODE_*、铁律 5 的 ELECTRON_RENDERER_URL),
// 两次的共同点都是"测的东西不是你以为的那个"。所以要不要 build 只由文件时间决定,人说了不算。
//
// 判据用 **stamp 文件**而不是 out/ 自己的 mtime:build 失败时 out/ 里可能残留上一次的产物,
// 那时若拿 out/ 的时间去比,会得出"已经是新的"这个恰恰相反的结论。stamp 只在 build **成功**
// 之后才写,所以失败必然导致下一次重新 build。
//
// 判 stale 的方向也是刻意偏保守的:`git checkout` 会把文件 mtime 刷新成"现在",于是切分支
// 一定触发 build —— 多花 10 秒,好过拿另一个分支的产物测。
//
// 同样偏保守的还有「未来的 stamp 一律当脏的」(2026-09-15 加,整段理由在 `buildFreshness`
// 的 ⚠️⚠️):时间戳自己也会骗人,而那种骗法正好落在"人说了不算"管不到的地方 —— 不是有人
// 跳过 build,是判据在里面就算错了。判据拆成了纯函数 `freshVerdict`,它有单测。

import { execSync } from 'child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, renameSync } from 'fs'
import { join } from 'path'

const STAMP = 'out/.build-stamp'
export const BUILD_STAMP = STAMP
/** 改了会影响产物的东西。`package.json` 在内 —— 依赖变了产物就得重出。 */
const WATCH_FILES = ['package.json', 'package-lock.json', 'electron.vite.config.ts', 'tsconfig.node.json', 'tsconfig.web.json', 'vite.mobile.config.ts', 'tsconfig.mobile.json']
const WATCH_DIRS = ['src']

/** 一棵树里最新的那个文件:`{ t, path }`。跳过 node_modules 这类不该看的。
 *  回路径而不只是时间,是为了下面那条「时钟超前」的告警能**点名**到具体文件 —— 少了名字,
 *  症状就退化成"它怎么每次都在 build",没人会去查。 */
function newestIn(dir) {
  let best = { t: 0, path: dir }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const p = join(dir, entry.name)
    const hit = entry.isDirectory() ? newestIn(p) : { t: statSync(p).mtimeMs, path: p }
    if (hit.t > best.t) best = hit
  }
  return best
}

/**
 * out/ 是不是这份 src 的产物。
 *
 * harness 每次起应用都问一次 —— 因为 **build 失败时 out/ 里留着上一次的产物**,而那时套件
 * 照样跑得动、跑出一片绿,绿的是上一版代码。2026-08-03 做变异验证时真的被骗过一轮:两个
 * 变异都过不了 typecheck,build 抛错、stamp 没写,探针拿旧 bundle 跑,两条本该变红的断言
 * 全绿 —— 险些据此认定"探针不敏感"。判据放在**起应用那一刻**,人怎么串命令都绕不过去。
 *
 * ⚠️⚠️ **未来的 stamp 一律当脏的**(2026-09-15 加)。stamp 记的是 build 前量到的
 * `srcNewest`,所以只要那一刻 src 下有**一个**文件带着超前的 mtime(这个工作区常有另一个
 * session 在干活,时钟/写法都不归我管),stamp 就会落在未来 —— 此后不管源码怎么改,
 * `stamped >= srcNewest` 恒成立,这里永远回 fresh。实测后果:源码改完 19 分钟,探针拿的还是
 * 改之前那份 bundle,三条新断言全红,差一点就去"修"一个本来是对的实现。那正是本文件头注
 * 要防的那件事,只不过坏在判据**里面**,不是坏在有人手动跳过。
 *   所以这里加的不是开关,是把判据修好:`stamped` 超过此刻就不认。代价有上限(超前文件还
 * 在的那段时间里每次多 build 一次,墙钟一过自愈),而拿错 bundle 跑绿没有上限。
 *   ⚠️ **别改成"把 `srcNewest` 夹到 now 以内"** —— 看着更省事,方向却是反的:那样一个被
 *      超前标记的源文件会显得比 build 还早,等于主动制造静默的 stale,正是要修的这个 bug。
 */
export function buildFreshness() {
  const newestSrc = WATCH_DIRS.filter(existsSync).map(newestIn)
  const newestCfg = WATCH_FILES.filter(existsSync).map((f) => ({ t: statSync(f).mtimeMs, path: f }))
  const newest = [...newestSrc, ...newestCfg].reduce((a, b) => (b.t > a.t ? b : a), { t: 0, path: '(没有可看的源文件)' })
  const stamped = existsSync(STAMP) ? Number(readFileSync(STAMP, 'utf8').trim()) : 0
  return freshVerdict({
    srcNewest: newest.t,
    stamped,
    now: Date.now(),
    outPresent: existsSync('out/renderer') && existsSync('out/mobile'),
    newestPath: newest.path
  })
}

/**
 * 判据本身 —— **纯函数,不碰 fs**。单独拆出来是为了能测:这道闸的对立面(判错 = 拿旧 bundle
 * 跑一片绿)恰恰是没有任何断言会红的那种坏法,所以它自己必须有测试;而在这个工作区里靠
 * 真写 `out/.build-stamp` + 改源码 mtime 来测,等于让单测去动别人正在用的产物。
 */
export function freshVerdict({ srcNewest, stamped, now, outPresent, newestPath = '' }) {
  /** stamp 落在未来多少毫秒(0 = 正常)。根因必然是 src 里有超前 mtime 的文件,见上面 ⚠️⚠️。 */
  const stampSkew = stamped > now ? stamped - now : 0
  /** 此刻 src 里最新那个文件超前多少毫秒(0 = 正常)—— 告警要点名的就是 `newestPath`。 */
  const srcSkew = srcNewest > now ? srcNewest - now : 0
  const fresh = outPresent && stamped > 0 && !stampSkew && stamped >= srcNewest
  return { fresh, srcNewest, stamped, stampSkew, srcSkew, newestPath }
}

/**
 * 「时钟超前」那一档的人话。没超前回 `null` —— 调用方据此决定要不要多打这一行。
 *
 * ⚠️ 分两种,**说法不能混**:
 *   · `srcSkew > 0` —— 罪魁还在盘上,就是 `newestPath`。`touch` 它就好,而且不 touch 的话
 *     这一趟 build 写下去的 stamp 又是未来的,下一趟继续重 build。
 *   · 只有 `stampSkew > 0` —— 罪魁**已经不在了**(它的 mtime 后来被覆盖掉了,今晚实测就是
 *     这一种)。这时 `newestPath` 只是"此刻最新的那个文件",跟脏 stamp 没关系,**不能点它的
 *     名**,更不能叫人去 touch 它 —— 那是让人去改一个无辜的文件。这一档不需要人做任何事:
 *     重 build 会把 stamp 写回正常值。
 */
export function skewNote({ stampSkew, srcSkew, newestPath }) {
  if (!stampSkew && !srcSkew) return null
  const secs = (ms) => `${Math.round(ms / 1000)}s`
  if (srcSkew) {
    return (
      `src 里有文件的 mtime 比现在还晚 ${secs(srcSkew)}(最新那个:${newestPath})` +
      `${stampSkew ? `,out/.build-stamp 也跟着晚了 ${secs(stampSkew)}` : ''} —— 当脏的重 build。` +
      `\`touch ${newestPath}\` 一下,否则这趟写下去的 stamp 还是未来的,下一趟接着重 build。`
    )
  }
  return (
    `out/.build-stamp 比现在还晚 ${secs(stampSkew)} —— 当脏的重 build。` +
    `成因是它写下去那一刻 src 里有超前 mtime 的文件,那个文件此刻已经不超前了(mtime 被覆盖过),` +
    `所以**不用去动任何源文件**:这趟 build 会把 stamp 写回正常值。`
  )
}

// 被 import 时只导出判据,不去 build(harness 要问它)。
if (process.argv[1] && process.argv[1].endsWith('build-if-stale.mjs')) {
  const info = buildFreshness()
  const { fresh, srcNewest } = info
  // 超前的话这一行**必须打**,而且不能是 dim —— 否则症状退化成"它怎么每次都在 build",
  // 没人会去查,而它下面藏着的是"可能拿旧 bundle 跑绿"。
  const skew = skewNote(info)
  if (skew) console.log(`\x1b[33m⚠ ${skew}\x1b[0m`)
  if (fresh) {
    const age = Math.round((Date.now() - srcNewest) / 1000)
    console.log(`\x1b[2m✓ out/ 已是最新(src 最后改动在 ${age}s 前,build 在那之后)—— 跳过 build\x1b[0m`)
  } else {
    console.log('\x1b[2m▶ src/ 有改动,先 build\x1b[0m')
    // ⚠️ **这里不再自己定 V8 堆上限**(2026-09-04 删掉)。原来这一行写死
    //    `--max-old-space-size=6144` 追加进 NODE_OPTIONS,而 `scripts/vite-build.mjs`
    //    (2026-08-29 加的,那才是这件事的主人)会按机器内存算一个"够用 + 给系统留活路"的值 ——
    //    **node 取最后一个同名选项,追加的赢**,于是那套计算永远不生效,谁也看不出来。
    //    后果不是"慢一点":6144 比这台 7.9GB 机器上能拿到的还大,V8 于是一路涨到内核
    //    OOM killer 出手 —— SIGKILL 没有任何输出(vite-build 里那段 `r.signal` 的注释说的
    //    就是它),而且**挑的进程不一定是这个 build**,同机器上别人的活也可能被顺手杀掉。
    //    正确的失败方向是让 V8 自己先 abort(FATAL ERROR 那句人看得懂,还能照着调
    //    `SELENA_BUILD_HEAP_MB`)—— 那正是 vite-build.mjs 在做的事。这里让开。
    execSync('npm run build', { stdio: 'inherit' })
    // 记的是**开始 build 之前**量到的 src 时间:build 期间若有人再改一次源码,下一轮仍会重
    // build(记成 Date.now() 就会把那次改动吞掉)。
    //
    // P4-9:tmp → rename 而不是直接 writeFileSync 到 STAMP —— 这份 stamp 是"build 成功"的
    // 唯一凭证,写文件那一刻如果这个进程被杀(比如 CI 超时砍掉),裸写会留下一个内容错乱
    // 的 stamp(比如截断成空串),下一次 `Number('')` 是 NaN,`stamped >= srcNewest` 判 false,
    // 仍然会触发重 build ——不是数据损坏那种坏结果,但用 rename 让这一步跟仓库里其余落盘点
    // (main/store-file.ts 的 writeFileAtomic)同一套纪律,而不是"这一个刚好没事"。
    const tmp = `${STAMP}.${process.pid}.tmp`
    writeFileSync(tmp, String(srcNewest))
    renameSync(tmp, STAMP)
  }
  // 插件(plugins/<组>/)不在 out/ 里,也不归上面那道 stamp 管:它们的产物在各自的
  // dist/,由 build-plugins 自己比 mtime(--if-stale,几十毫秒)。不跑的话 e2e 实例里自带插件「入口文件不存在」,
  // 放点音乐、外部集成这些静默不加载 —— 探针测到的是缺了插件的 Selena。
  execSync('node scripts/build-plugins.mjs --if-stale', { stdio: 'inherit' })
}
