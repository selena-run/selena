// ─────────────────────────────────────────────────────────────────────────────
// vendor-renderer —— mermaid / monaco 没变就别再打一遍,直接用上次那份。
// ─────────────────────────────────────────────────────────────────────────────
//
//   node scripts/vendor-renderer.mjs        # 脏了才打,然后把产物同步进 out/renderer/vendor/
//
// 由 `scripts/build-targets.mjs` 在 electron 那趟构建**之后**调用(顺序有讲究,见下面 ③)。
// 配置在 `vite.vendor.config.ts`,那儿写了为什么要有这一趟、省多少、代价多少。
//
// ── 判据分两半,缺一不可 ─────────────────────────────────────────────────────
//
//  ① **输入指纹**(不是源码时间)。和 `ios-content-if-stale.mjs` 走的 mtime 判据不一样,
//     这里的输入只有六七个文件,数得清,所以直接按**内容**算,比 mtime 精确而且不受
//     `npm ci` / rsync 重置时间的影响。输入是:
//       · `package-lock.json` —— mermaid / layout-elk / d3 / elkjs / monaco-editor 的版本全在里面
//       · 三个 entry(`src/renderer/vendor/*.ts`)
//       · `src/renderer/src/monaco.ts` —— **我们自己的源码**,但它是 monaco 那档真正的入口
//         (理由见 `src/renderer/vendor/monaco.ts` 的文件头)。漏了它的症状最阴:改了语言
//         高亮/键位却死活不生效,而且所有测试都绿,因为产物根本没重打。
//       · `src/shared/mermaid-elk.ts` —— 同样是我们自己的源码,layout-elk 那档真正的入口
//       · `vite.vendor.config.ts`
//       · **本文件自己** —— 改了这儿的逻辑就该重打一次,否则新逻辑永远验证不到
//
//     ⚠️ 这条判据**管不住直接改 node_modules**(`npm link`、手动打补丁、patch-package 之后
//        忘了重装)。lock 文件一个字节没变,指纹就不会变,于是改动被静默吃掉。要强制重打:
//        `SELENA_VENDOR_FORCE=1 npm run build`。这是有意留的缺口 —— 把整棵 node_modules
//        纳入指纹要扫几万个文件,那个代价比它挡住的风险大得多。
//
//  ② **产物指纹**:上一趟打完时 `.selena-out/vendor-renderer/` 长什么样,现在还是不是那样。
//     防的是产物被别的东西动过(手删、磁盘满写了一半、别的会话清了 .selena-out)。
//
// ── ③ 为什么产物不直接落 out/renderer/vendor/ ──────────────────────────────────
//
//  因为 renderer 那趟构建的 `emptyOutDir` 会把 `out/renderer/` **整个清空**。vendor 放进去的
//  话,每一次 renderer 重打都会连带删掉缓存 —— 而"renderer 重打"正是这个缓存要发挥作用的
//  唯一场合,等于命中的那一刻缓存就没了。所以:
//
//    .selena-out/vendor-renderer/   ← 真正的缓存,renderer 碰不到,rsync 也排除它(所以它
//                                      描述的始终是**本机**的产物,不会被别的机器盖回来)
//            │  syncInto()(每趟都跑,无论打没打)
//            ▼
//    out/renderer/vendor/           ← 给产物用的那份,被 electron-builder 打进 app 包
//
//  同步是**每趟都跑**的,不受上面那两半判据管 —— 判据管的是"要不要重新 build",
//  而 out/renderer/vendor 可能刚刚被 emptyOutDir 清掉,那和 vendor 新不新无关。
//
// ── 退化方向 ────────────────────────────────────────────────────────────────
// 任何一半判不出"新鲜"就照旧打一趟,也就是回到做这个优化之前的行为(慢,但对)。

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { filesIn, outSignature } from './out-signature.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 真正的缓存。`vite.vendor.config.ts` 的 `build.outDir` 必须和这里一致。 */
export const CACHE_DIR = '.selena-out/vendor-renderer'
/** 产物里的落点。`electron.vite.config.ts` 的外部化插件写死了 `../vendor/…`,两边要对上。 */
export const DEST_DIR = 'out/renderer/vendor'
const STAMP = '.selena-out/vendor-renderer-stamp.json'

/** 决定这份 vendor 长什么样的全部输入。见文件头 ①。少一项就是一条静默漏判的路,所以有单测钉着。 */
export const INPUTS = [
  'package-lock.json',
  'src/renderer/vendor/mermaid.ts',
  'src/renderer/vendor/layout-elk.ts',
  'src/renderer/vendor/monaco.ts',
  'src/renderer/src/monaco.ts',
  'src/shared/mermaid-elk.ts',
  'vite.vendor.config.ts',
  'scripts/vendor-renderer.mjs'
]

/**
 * 外部化插件写死的那三个入口文件名。少一个就说明 `vite.vendor.config.ts` 的 `lib.entry`
 * 或 `fileName` 被改过了 —— 那是**运行期**才会暴露的坏(点开一张图 / 开一个文件,白的,
 * 控制台一条 404),所以在这儿当场红。
 */
export const REQUIRED_ENTRIES = ['mermaid.js', 'layout-elk.js', 'monaco.js']

/**
 * 允许出现、而且**必须**出现的 CSS。
 *
 * lib 模式吐的 CSS 没有任何人去加载它(实测,`cssCodeSplit` 开关两档都一样)——
 * 加载它的是 `electron.vite.config.ts` 的 `vendorCssLink()` 往 index.html 写死的那条
 * `<link href="./vendor/monaco.css">`。两边字面量对字面量,所以这里两个方向都要钉:
 *   · 少了 monaco.css   → 编辑器一点样式都没有(而构建/单测/typecheck 全绿)
 *   · 多出别的 .css     → 有人给 vendor 加了新依赖并且它带样式,但没人引 ——
 *                         症状是"那个东西能用但长得不对",没人会往构建配置上想
 */
export const EXPECTED_CSS = ['monaco.css']

const dim = (s) => `\x1b[2m${s}\x1b[0m`
const yellow = (s) => `\x1b[33m${s}\x1b[0m`

/**
 * 输入指纹:每个输入文件的 `路径 + 内容 sha256`。缺文件也要进指纹(记成 `(缺)`),
 * 这样"删掉一个 entry"和"从来没有过这个 entry"算出来不一样。
 */
export function inputSignature(root = ROOT, inputs = INPUTS) {
  const h = createHash('sha256')
  for (const rel of inputs) {
    h.update(rel)
    const abs = join(root, rel)
    h.update(existsSync(abs) ? createHash('sha256').update(readFileSync(abs)).digest() : '(缺)')
  }
  return h.digest('hex').slice(0, 16)
}

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')

/**
 * 把 `src` 镜像到 `dest`:多的删掉、缺的补上、内容不同的覆盖。
 *
 * ⚠️ "内容不同"按 **size + 内容 sha256** 判,不按 mtime —— 和 `out-signature.mjs` 同一条
 *    理由。按 mtime 判的话,`emptyOutDir` 之后重建的文件 mtime 永远比缓存新,于是每趟全量
 *    复制 12MB;更坏的是反向:缓存被更新成了同样大小但内容不同的文件而 mtime 碰巧更旧,
 *    就会**漏拷**,产物里留着上一版。
 *
 * 回 `{ copied, removed, kept }` 给调用方打点,也给单测一个可断言的口径。
 */
export function syncInto(src, dest) {
  mkdirSync(dest, { recursive: true })
  const want = new Set(filesIn(src))
  const have = filesIn(dest)
  let copied = 0
  let removed = 0
  let kept = 0
  for (const rel of have) {
    if (!want.has(rel)) {
      rmSync(join(dest, rel))
      removed++
    }
  }
  for (const rel of want) {
    const from = join(src, rel)
    const to = join(dest, rel)
    if (existsSync(to) && statSync(to).size === statSync(from).size && sha(to) === sha(from)) {
      kept++
      continue
    }
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(from, to)
    copied++
  }
  // `filesIn` 只看文件,所以上面那轮删完会在 dest 里留下**空目录**。2026-10-22 实测到过一次:
  // 摘掉 monaco 内建 worker 之后 `out/renderer/vendor/assets/` 空着不走,跟进 .app 里就是
  // 一个没来由的空文件夹。它不影响指纹(指纹也只看文件),纯粹是对账时多一个要解释的东西。
  pruneEmptyDirs(dest)
  return { copied, removed, kept }
}

/** 自底向上删掉 `dir` 下的空目录(`dir` 自己留着)。 */
function pruneEmptyDirs(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const sub = join(dir, entry.name)
    pruneEmptyDirs(sub)
    if (readdirSync(sub).length === 0) rmSync(sub, { recursive: true })
  }
}

function readStamp() {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, STAMP), 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {} // 没有 / 坏了 —— 都当成"从没打过",方向是保守的
  }
}

function writeStamp(next) {
  mkdirSync(join(ROOT, '.selena-out'), { recursive: true })
  // tmp → rename,和 build-if-stale.mjs / build-targets.mjs / ios-content-if-stale.mjs 同一套纪律。
  const tmp = join(ROOT, `${STAMP}.${process.pid}.tmp`)
  writeFileSync(tmp, JSON.stringify(next, null, 2))
  renameSync(tmp, join(ROOT, STAMP))
}

/**
 * 产物自检。三条都是**运行期才会暴露、而且症状指向别处**的坏,所以在构建期当场红:
 *   · 少入口     → 控制台 404,图不出来 / 编辑器不出来,看着像 mermaid、monaco 自己挂了
 *   · 少 CSS     → 编辑器能用但一点样式都没有
 *   · 多出 .css  → 有人加了带样式的新依赖却没人引它
 */
function assertShape(dir) {
  const files = filesIn(dir)
  const missing = REQUIRED_ENTRIES.filter((n) => !files.includes(n))
  if (missing.length) {
    throw new Error(
      `vendor 产物里少了入口文件:${missing.join(', ')}\n` +
        `  多半是 vite.vendor.config.ts 的 lib.entry / fileName 改过了。\n` +
        `  这几个名字是和 electron.vite.config.ts 的外部化插件**字面量对字面量**约好的,` +
        `改一边不改另一边,构建全绿,点开一张图 / 开一个文件才 404。`
    )
  }
  const css = files.filter((n) => n.endsWith('.css')).sort()
  const want = [...EXPECTED_CSS].sort()
  if (css.join('|') !== want.join('|')) {
    throw new Error(
      `vendor 产物的 CSS 和约定对不上 —— 有 [${css.join(', ') || '无'}],要 [${want.join(', ')}]\n` +
        `  少了的那些:没有样式表可引,但 index.html 里那条 <link> 还在 → 404,` +
        `编辑器白底黑字、行号和光标全乱。\n` +
        `  多出来的那些:没有任何地方会去加载它 —— 表现是"那个东西能用但长得不对"。\n` +
        `  对应要改的两处:vite.vendor.config.ts 的 assetFileNames(固定文件名)、` +
        `electron.vite.config.ts 的 vendorCssLink()(往 index.html 写 <link>)。`
    )
  }
  // 产物里**不许有**独立的 worker 文件。我们那四个 worker 是 `?worker&inline` 打成 blob 的
  // (`src/renderer/src/monaco.ts:112-115`),不落单独文件;会落单独文件的只有一种来源 ——
  // monaco 自己 `workerManager.js:40` 那个**永远执行不到**的回落(`new Worker(new URL(…))`),
  // 2026-10-22 实测 2.1MB(css 1.05MB + html 714KB + json 404KB)。
  // 摘它的插件在 `vite.vendor.config.ts` 的 `dropMonacoFallbackWorkers()`,那里写了为什么它是死的。
  //
  // 这条断言守的是那个插件**静默失配**的那一档:monaco 升级改了第 40 行的写法,插件自己的
  // throw 能逮住"文件进了图但没匹配上";逮不住的是"这文件压根没进图、换了别的地方生成 worker"。
  // 那时构建、单测、探针**全绿**,只有多出来的 2.1MB 看得见 —— 所以判据下在产物形状这一层。
  const workers = files.filter((n) => /\.worker-[^/]*\.js$/.test(n)).sort()
  if (workers.length) {
    throw new Error(
      `vendor 产物里出现了独立的 worker 文件:${workers.join(', ')}\n` +
        `  我们自己那四个是 \`?worker&inline\`(blob),不该落盘;落盘的是 monaco 内建的回落,` +
        `而它被 MonacoEnvironment.getWorker 永久短路,一行都不会执行。\n` +
        `  去看 vite.vendor.config.ts 的 dropMonacoFallbackWorkers() —— 多半是 monaco 升级后` +
        `那条正则不再匹配了。`
    )
  }
}

function main() {
  process.chdir(ROOT)
  const cache = join(ROOT, CACHE_DIR)
  const force = process.env.SELENA_VENDOR_FORCE === '1'
  const stamp = readStamp()
  const inSig = inputSignature()
  const outSig = outSignature(cache)

  const fresh = !force && stamp.inputSig === inSig && stamp.outSig && outSig === stamp.outSig
  if (fresh) {
    console.log(dim(`✓ vendor(mermaid / monaco)没变 —— 跳过重打(${inSig})`))
  } else {
    // 两种"脏"的成因完全不同,说法不能混 —— 混了的话屏幕上那行字会把人推向错的方向。
    if (force) console.log(dim('▶ SELENA_VENDOR_FORCE=1 —— 强制重打 vendor'))
    else if (stamp.inputSig !== inSig)
      console.log(dim('▶ vendor 的输入变了(package-lock.json / monaco.ts / mermaid-elk.ts …)—— 重打'))
    else
      console.log(
        yellow(
          `⚠ 输入没变,但 ${CACHE_DIR} 和我上次打的那份对不上 —— 重打。\n` +
            `    常见成因:手动删过、磁盘写了一半、别的会话清了 .selena-out。`
        )
      )

    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/vite-build.mjs'), 'vendor'], {
      cwd: ROOT,
      stdio: 'inherit'
    })
    // vite-build.mjs 自己会把信号翻成人话(内存那两种相反的死法),这里不抢它的词,只透传。
    if (r.signal) {
      console.error(`✗ vendor 构建被信号 ${r.signal} 打死`)
      process.exit(1)
    }
    if (r.status !== 0) process.exit(r.status ?? 1)

    assertShape(cache)
    // ⚠️ `outSig` 必须是 **build 之后**重新量的 —— 它要描述的就是刚打出来这一份。
    writeStamp({ inputSig: inSig, outSig: outSignature(cache) })
  }

  // 同步**每趟都跑**,理由见文件头 ③:out/renderer/vendor 可能刚被 emptyOutDir 清掉,
  // 那和 vendor 新不新没关系。
  if (!existsSync(cache)) {
    console.error(`✗ ${CACHE_DIR} 不在 —— 上面那趟构建应该已经红了才对,这儿不该到得了。`)
    process.exit(1)
  }
  const { copied, removed, kept } = syncInto(cache, join(ROOT, DEST_DIR))
  console.log(dim(`▣ vendor → ${DEST_DIR}(拷 ${copied} / 删 ${removed} / 原样 ${kept})`))
}

// 被 import 时只导出纯函数(单测要它们),不去 build。
if (process.argv[1] && process.argv[1].endsWith('vendor-renderer.mjs')) main()
