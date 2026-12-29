// ─────────────────────────────────────────────────────────────────────────────
// build-targets —— `npm run build` 的编排器:**只重打真的脏了的那几个 target**。
// ─────────────────────────────────────────────────────────────────────────────
//
//   node scripts/build-targets.mjs          ← package.json 的 `build` 就是它
//   SELENA_BUILD_ALL=1 npm run build        ← 一律全量(不信判据的时候用这个)
//
// ── 为什么要有它 ─────────────────────────────────────────────────────────────
// 2026-10-04 在这台 4 核机和他的 10 核 mac 上分别量过一趟全量 `npm run build`:
//
//            4 核 linux    10 核 mac
//   typecheck     16.9s        11s
//   electron      36.5s        34s   ← 其中 renderer 独占 34.8s / main 1.2s / preload 0.12s
//   mobile        17.8s        11s
//   harness-node   0.2s         0s
//   ─────────────────────────────────────
//   合计          ~71s         ~56s
//
// 两条结论决定了这个文件的形状:
//  ① **renderer 那 34s 在 10 核上和 4 核上一样慢** —— 它是单线程串行的 transform
//     (实测占 renderer 全程 87%,minify 只有 3.6s;`minify:false` 一秒都没省)。
//     所以"加并行"买不到东西:把 typecheck ∥ electron ∥ mobile 摆开实测 **74.4s,比串行还慢**,
//     而且可用内存被压到 1.23GB(这台机器 7.9GB,OOM 的账见 scripts/vite-build.mjs)。
//     退一档 (typecheck∥mobile)→electron 是 64.2s,只省 7s —— 不值得拿内存去换。
//  ② 打包那一侧**根本不是瓶颈**:mac 上 electron-builder 6s(其中 npmRebuild 只值 1s)、
//     codesign --deep 561MB 不到 1s、整包 cp 1s。95% 的时间就在这个 build 里。
//
// 既然加核没用、打包也没用,剩下唯一的杠杆就是**别重复做已经做过的事**:改一行主进程代码,
// 不该再等 renderer 那 34s。
//
// ── 判据的纪律(这是本文件最要紧的部分)────────────────────────────────────────
// 这道闸判错的后果和 `e2e/build-if-stale.mjs` 是同一种:**没有任何断言会红** —— 装出来的
// app 跑的是上一版代码,而构建一路绿灯。所以:
//
//  · 判据直接**复用** `build-if-stale.mjs` 的 `freshVerdict`,不另写一套。它已经处理了
//    "stamp 落在未来一律当脏"这种会静默骗人的情况(那段 ⚠️⚠️ 值得一读),而且有单测。
//  · **不提供"跳过某个 target"的手动开关**。`SELENA_BUILD_TARGETS` 是本文件算出来传给
//    electron.vite.config.ts 的内部接口,不是给人敲的;唯一的人工开关是反方向的
//    `SELENA_BUILD_ALL=1`(一律全量)—— 让人能多做,不能少做。
//  · stamp 记的是 **build 开始之前**量到的 srcNewest(不是 Date.now())。build 期间有人
//    再改一次源码,下一趟仍然重打。
//  · 跳过之前先跑一次**越界自检**(见 `scopeViolations`):整套判据的前提是"每个 target 的
//    产物只可能依赖它自己那个目录 + src/shared",前提一旦破了就静默漏判,所以每趟都验。
//
// ── 和 e2e/build-if-stale.mjs 的关系 ─────────────────────────────────────────
// 两层,不冲突:那边判"要不要跑 npm run build"(整个 src/ 的粗判),这边判"build 内部哪几个
// target 要动"(细判)。改一个 .test.ts 的典型后果是:那边判脏 → 跑到这里 → 这边四个全跳过
// → 零点几秒出来。
//
// ⚠️ 这边**排除 `*.test.ts(x)`**,那边不排除。理由是这两道闸的代价不对称:测试文件不可能
//    被产物代码 import(真有人那么写,src/**/boundary 那几支单测会红),所以排掉它不会漏判;
//    而不排掉的代价是"改一行单测等 34s 重打 renderer",每天要付很多次。

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freshVerdict, skewNote } from '../e2e/build-if-stale.mjs'
import { formatBuildStamp, writeBuildStamp } from './build-stamp.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const STAMP = 'out/.targets-stamp.json'

/** 改了会影响**所有** target 的东西。依赖树一动,产物就得全出。 */
const COMMON = ['package.json', 'package-lock.json']

/**
 * 四个 target 各自的「源范围」。
 *
 * ⚠️ `dirs` 不是随手写的目录清单,它是一条**断言**:这个 target 的产物只可能由这些目录里的
 *    文件决定。下面的 `scopeViolations` 每趟都去验它 —— 验不过就不敢跳过任何东西。
 *    加新的顶层源目录(src/ 下又多一个)时,这里和那边的 `OWNER` 都要跟着加。
 */
export const TARGETS = {
  main: { out: 'out/main', dirs: ['src/main', 'src/shared'], files: [...COMMON, 'electron.vite.config.ts'] },
  preload: { out: 'out/preload', dirs: ['src/preload', 'src/shared'], files: [...COMMON, 'electron.vite.config.ts'] },
  renderer: { out: 'out/renderer', dirs: ['src/renderer', 'src/shared'], files: [...COMMON, 'electron.vite.config.ts'] },
  mobile: { out: 'out/mobile', dirs: ['src/mobile', 'src/shared'], files: [...COMMON, 'vite.mobile.config.ts'] }
}

/** electron-vite 一次能打的那三个(mobile 是另一条 vite 构建)。顺序跟着它的 build 走。 */
const ELECTRON_TARGETS = ['main', 'preload', 'renderer']

// ── 文件时间 ────────────────────────────────────────────────────────────────

/** `*.test.ts` / `*.test.tsx` —— 不进任何产物,见文件头那条 ⚠️。 */
const IS_TEST = /\.test\.tsx?$/

/**
 * 一棵树里最新的那个文件(跳过 `.` 开头、node_modules、测试文件)。
 *
 * 和 `build-if-stale.mjs` 的 `newestIn` 是同一件事,只多了排除测试文件这一条 —— 所以没有
 * 复用它,而是在这儿重写一遍并把差异写在这里。回路径而不只是时间,是为了"时钟超前"那条
 * 告警能点名到具体文件。
 */
function newestIn(dir) {
  let best = { t: 0, path: dir }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      const hit = newestIn(p)
      if (hit.t > best.t) best = hit
      continue
    }
    if (IS_TEST.test(entry.name)) continue
    const t = statSync(p).mtimeMs
    if (t > best.t) best = { t, path: p }
  }
  return best
}

/** 一个 target 的源范围里,最新的那个文件。`scripts/ios-content-if-stale.mjs` 也用它。 */
export function newestForTarget({ dirs, files }) {
  const hits = [
    ...dirs.filter(existsSync).map(newestIn),
    ...files.filter(existsSync).map((f) => ({ t: statSync(f).mtimeMs, path: f }))
  ]
  return hits.reduce((a, b) => (b.t > a.t ? b : a), { t: 0, path: '(没有可看的源文件)' })
}

// ── 越界自检 ────────────────────────────────────────────────────────────────

/** src/ 下每个顶层目录归谁。`shared` 是公共的,谁都可以引。 */
const OWNER = ['main', 'preload', 'renderer', 'mobile', 'shared']

/**
 * 一个文件引了哪些模块 —— **只算会进产物的那些**。
 *
 * 仿 `src/mobile/src/boundary.test.ts` 的 `importsOf`,但多做一件事:**滤掉 `import type` /
 * `export type`**。类型 import 被 esbuild 整条抹掉,不进产物,而 main 和 renderer 之间共享
 * 类型是正当写法 —— 不滤的话这道自检会天天误报,然后被人关掉,那比没有还糟。
 */
export function runtimeImports(text) {
  return [
    // 第一条同时管住静态 import 和副作用 import(`import './x.css'`)—— 中间那段 `[^'"]*`
    // 允许为空,所以不需要为后者再写一条(写了就会重复命中同一个说明符)。
    ...[...text.matchAll(/(?:^|\n)\s*import\s+(?!type\s)[^'"]*['"]([^'"]+)['"]/g)].map((m) => m[1]),
    ...[...text.matchAll(/(?:^|\n)\s*export\s+(?!type\s)[^'"]*from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]),
    ...[...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
    ...[...text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1])
  ]
}

/**
 * 一个 import 说明符落在 src/ 的哪个顶层目录下;落不到就回 `null`(第三方、node 内置、资源)。
 *
 * `fromFile` 是**相对仓库根**的 posix/平台路径,用来解析相对说明符。别名两条:
 * `@renderer/*` → src/renderer(electron.vite.config.ts 里配的),`@shared/*` → src/shared
 * (vite.mobile.config.ts 里配的)。
 */
export function ownerOf(spec, fromFile) {
  let rel
  if (spec.startsWith('@renderer/') || spec === '@renderer') rel = 'src/renderer'
  else if (spec.startsWith('@shared/') || spec === '@shared') rel = 'src/shared'
  else if (spec.startsWith('.')) rel = resolve(dirname(fromFile), spec).slice(resolve('.').length + 1)
  else return null
  const parts = rel.split(sep).join('/').split('/')
  return parts[0] === 'src' && OWNER.includes(parts[1]) ? parts[1] : null
}

/** 递归列出一棵树里会进产物的源文件(相对仓库根)。 */
function sourcesIn(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const p = join(dir, entry.name)
    if (entry.isDirectory()) sourcesIn(p, out)
    else if (/\.tsx?$/.test(entry.name) && !IS_TEST.test(entry.name)) out.push(p)
  }
  return out
}

/**
 * 判据的前提还成不成立:**有没有哪个 target 的源码,运行时引到了它范围之外的目录**。
 *
 * 举个会出事的例子:`src/main/x.ts` 里写了 `import { f } from '../renderer/y'`。这时改
 * `src/renderer/y.ts` 会让 main 的产物也变,而 main 的源范围里没有 src/renderer ——
 * 于是 main 被判成 fresh、跳过,装出来的 app 里主进程跑的是旧代码,**全程没有任何报错**。
 *
 * 纯函数(吃 `[{path, text}]`),好测。返回越界清单,空数组 = 前提成立。
 */
export function scopeViolations(entries) {
  const bad = []
  for (const { path, text } of entries) {
    const top = path.split(sep).join('/').split('/')[1] // src/<top>/...
    if (!OWNER.includes(top)) continue
    for (const spec of runtimeImports(text)) {
      const owner = ownerOf(spec, path)
      if (!owner) continue
      // shared 谁都能引;引自己人当然可以。shared 自己**只能**引 shared。
      if (owner === 'shared' || owner === top) continue
      bad.push({ path, spec, owner, from: top })
    }
  }
  return bad
}

// ── 跑 ──────────────────────────────────────────────────────────────────────

function readStamp() {
  try {
    const raw = JSON.parse(readFileSync(STAMP, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {} // 没有 / 坏了 —— 都当成"从没 build 过",方向是保守的
  }
}

function writeStamp(next) {
  mkdirSync('out', { recursive: true })
  // tmp → rename,和 build-if-stale.mjs / main/store-file.ts 同一套纪律:这份 stamp 是
  // "build 成功"的唯一凭证,裸写到一半被杀会留下一个解析不了的文件。
  const tmp = `${STAMP}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2))
  renameSync(tmp, STAMP)
}

/**
 * 跑一步,失败就**原地退出**。
 *
 * ⚠️ 不让 execFileSync 的异常往上抛:子进程是 `stdio: 'inherit'`,真正的错误(tsc 的那几行、
 *    vite 的 FATAL ERROR)**已经原样打在屏幕上了**,再糊一屏 node 的 stack trace 只会把它
 *    挤出可视区。在这个工作区里最常见的失败就是"别人半成品的 typecheck 错误"
 *,那种时候人要看的是那几行错,不是这儿的栈。
 *    退出码原样透传 —— `e2e/build-if-stale.mjs` 的 execSync 和 package.sh 的 `set -e` 都认它。
 */
function run(bin, args, env = {}) {
  const r = spawnSync(bin, args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } })
  if (r.error) {
    console.error(`✗ 起不来:${bin} ${args.join(' ')} —— ${r.error.message}`)
    process.exit(1)
  }
  if (r.signal) {
    // vite-build.mjs 自己会把 SIGKILL/SIGABRT 解释成人话(内存那两种相反的死法),这里不抢它的词,
    // 只负责别把信号静默翻译成一个没头没尾的 exit 1。
    console.error(`✗ ${bin} ${args.join(' ')} 被信号 ${r.signal} 打死`)
    process.exit(1)
  }
  if (r.status !== 0) process.exit(r.status ?? 1)
}

const dim = (s) => `\x1b[2m${s}\x1b[0m`
const yellow = (s) => `\x1b[33m${s}\x1b[0m`

function main() {
  const all = process.env.SELENA_BUILD_ALL === '1'
  const stamp = readStamp()
  const now = Date.now()

  // 1. 先按文件时间给每个 target 判一次。
  const plan = Object.entries(TARGETS).map(([name, spec]) => {
    const newest = newestForTarget(spec)
    const v = freshVerdict({
      srcNewest: newest.t,
      stamped: Number(stamp[name]) || 0,
      now,
      outPresent: existsSync(spec.out),
      newestPath: newest.path
    })
    return { name, spec, srcNewest: newest.t, verdict: v }
  })

  for (const { verdict } of plan) {
    const note = skewNote(verdict)
    if (note) console.log(yellow(`⚠ ${note}`))
  }

  // 2. 真要跳过谁之前,先验判据的前提。验不过就全量 —— 不中断(越界 import 该由单测去红),
  //    但必须**说出来**,否则现象会退化成"它怎么每次都全量",没人会去查。
  let skipping = plan.filter((p) => p.verdict.fresh).map((p) => p.name)
  if (!all && skipping.length) {
    const entries = sourcesIn('src').map((path) => ({ path, text: readFileSync(path, 'utf8') }))
    const bad = scopeViolations(entries)
    if (bad.length) {
      console.log(
        yellow(
          '⚠ 有源码引到了自己 target 范围之外 —— per-target 判据的前提破了,这一趟全量 build。\n' +
            bad.slice(0, 5).map((b) => `    ${b.path} → '${b.spec}'(${b.from} 引了 ${b.owner})`).join('\n') +
            (bad.length > 5 ? `\n    …还有 ${bad.length - 5} 处` : '')
        )
      )
      skipping = []
    }
  }
  const skip = new Set(all ? [] : skipping)

  const dirty = Object.keys(TARGETS).filter((n) => !skip.has(n))
  for (const { name, verdict } of plan) {
    if (skip.has(name)) {
      const age = Math.round((now - verdict.srcNewest) / 1000)
      console.log(dim(`✓ ${name} 已是最新(源码最后改动在 ${age}s 前)—— 跳过`))
    }
  }
  if (dirty.length) console.log(dim(`▶ 要重打:${dirty.join(' ')}`))

  // 3. typecheck 永远跑(它自己是增量的,没改动约 2s),理由和原来的 `npm run build` 一样:
  //    类型错误和"产物新不新"是两回事,跳过的 target 一样可能被别处的类型改动打挂。
  run('npm', ['run', 'typecheck'])

  // 4. harness-node 永远跑 —— 实测 0.2s(esbuild 单文件 bundle),为它做判据不值。
  //    而它漏了的后果很重:装好的 app 里一切 colima 都报「找不到 bundle」(见 package.sh)。
  run('npm', ['run', 'build:harness-node'])

  // 5. electron 那三个:有脏的才起 electron-vite,并且只把脏的留在 config 里
  //    (electron.vite.config.ts 末尾按这个环境变量过滤;它对缺失的 target 直接跳过)。
  const electronDirty = ELECTRON_TARGETS.filter((n) => dirty.includes(n))
  if (electronDirty.length) {
    run('node', ['scripts/vite-build.mjs', 'electron'], { SELENA_BUILD_TARGETS: electronDirty.join(',') })
  }

  // 6. renderer 的第三方预构建(mermaid + monaco)。**必须排在 electron 那趟之后** —— renderer 的
  //    `emptyOutDir` 会把 out/renderer 整个清空,包括 vendor。顺序反了的症状是产物里
  //    `out/renderer/vendor/` 直接不在,点开一张图 404。
  //
  //    ⚠️ 不受 `dirty` 管,每趟都调。它自己有两道闸决定要不要重打(见那个文件的头),而
  //    **同步进 out/ 这一步是无条件的**:renderer 刚被清过的话,vendor 新不新都得再拷一遍。
  run('node', ['scripts/vendor-renderer.mjs'])

  // 7. mobile 是另一条 vite 构建(target 不同,见 vite.mobile.config.ts 的文件头)。
  if (dirty.includes('mobile')) run('node', ['scripts/vite-build.mjs', 'mobile'])

  // 8. 落 stamp。只动这一趟真打过的那几个;跳过的保持原值(它们本来就是最新的)。
  //    ⚠️ 记的是 **build 之前**量到的 srcNewest,不是此刻 —— build 期间有人再改一次源码,
  //    下一趟仍然要重打。写错成 Date.now() 会把那次改动悄悄吞掉。
  const next = { ...stamp }
  for (const { name, srcNewest } of plan) if (!skip.has(name)) next[name] = srcNewest
  writeStamp(next)

  // 9. 落**版本戳**。和上面那份 stamp 是两件事,别合并:
  //    · `.targets-stamp.json` → 「要不要重打」(build 自己的簿记,点前缀,没人读)
  //    · `build-stamp.json`    → 「我现在跑的是哪一份源码」(主进程、关于页、探针都读它)
  //
  //    ⚠️ **每趟都写,哪怕四个 target 全跳过**。跳过意味着产物还是上一趟那份 —— 而 srcHash
  //       算的是源码,源码没变它本来就一样;真正要防的是反过来:源码变了却因为判据漏判而
  //       跳过,那时 srcHash 会变、产物没变,下次在真机上一比就露馅。写得越勤,露馅越早。
  const built = writeBuildStamp(ROOT)
  console.log(dim(`▣ 版本戳 ${formatBuildStamp(built)}`))
}

// 被 import 时只导出纯函数(单测要它们),不去 build。
if (process.argv[1] && process.argv[1].endsWith('build-targets.mjs')) main()
