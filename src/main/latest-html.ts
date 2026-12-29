// ─────────────────────────────────────────────────────────────────────────────
// 「载入最新产物」扫什么 —— 纯 fs,不认识 electron,所以能直接单测。
// ─────────────────────────────────────────────────────────────────────────────
//
// 以前只 readdir 顶层一层。那对「AI 刚写了个 demo.html 丢在根目录」够用,但真实的
// 生成物几乎都在子目录里 —— mockups/、dist/、report/、随手建的 tmp/ ——
// 于是按钮点下去只会说「工作区里还没有可预览的网页」,而文件就在眼前。现在整棵树都扫。
//
// ## 忽略哪些目录:**不能直接复用 fs-ipc 那份 IGNORED**
//
// 文件树那份把 `dist` / `out` 也忽略掉了(看源码时它们是噪音)。放到这里恰好是反的 ——
// **构建产物就住在 dist/**,跳过它这个功能就名不副实。所以这里是另一张单子,取舍不同:
//
//   跳:`node_modules`(体积)、`coverage`(lcov-report 是几百个 html,且跑完测试
//       mtime 永远最新 —— 不跳的话它会**永久顶掉**用户真正想看的那个)、
//       `venv`/`vendor`/`__pycache__`(依赖,不是本项目的产物)、以及所有 `.` 开头的
//       目录(`.git`/`.cache`/`.next`/`.turbo`/`.venv` 一网打尽,它们要么是版本库要么
//       是框架中间态,后者的正主是 dev server 而不是这里)。
//   留:`dist`/`out`/`build`/`public`/`docs` —— 这些正是要找的东西。
//
// 代价说清楚:nuxt3 的 `.output/` 会被隐藏目录规则误伤。接受它 —— 用那套的人看的是
// 实时预览,而为一个框架破例就得维护一张越来越长的例外表。
//
// ## 为什么有上限
//
// 这是**同步** IO,跑在主进程里 —— 一个 monorepo 递归到底就是整个 App 卡住(所有窗口,
// 不只是当前项目)。所以两道闸:深度 ≤ MAX_DEPTH、访问目录数 ≤ MAX_DIRS,撞到就带着
// 已经找到的最优解返回。用 `withFileTypes` 拿类型,只对 `.html` 做 stat —— 一次遍历
// 里的 syscall 从「每个条目一次」降到「每个 html 一次」。
//
// 符号链接一律不跟(dirent.isDirectory() 对软链是 false):目录软链会绕圈,文件软链则
// 交给 preview.ts 的 realpath 闸门去判,这里没必要抢它的活。

import { readdirSync, statSync, type Dirent } from 'fs'
import { join, relative } from 'path'

/** 目录名黑名单。隐藏目录另有规则(见文件头),不重复列 `.git` 之类。 */
const SKIP_DIRS = new Set(['node_modules', 'coverage', 'venv', 'vendor', '__pycache__'])

const MAX_DEPTH = 8
const MAX_DIRS = 4000

/**
 * 是不是要下潜的目录。
 *
 * `.app` 那条是实测撞出来的:`dist/mac-arm64/Selena.app/Contents/Resources/app/out/`
 * 里躺着一整份 renderer/mobile 的 index.html 副本。它不以 `.` 开头,隐藏目录规则漏得掉,
 * 而它绝无可能是你想预览的东西 —— 那是**打包好的应用包内部**,不是这次改出来的产物。
 * 同理拦掉 `.framework` / `.bundle` 这类 macOS 包。
 */
function shouldEnter(name: string): boolean {
  if (name.startsWith('.') || SKIP_DIRS.has(name)) return false
  return !/\.(app|framework|bundle|xcarchive)$/i.test(name)
}

function isHtmlName(name: string): boolean {
  return /\.x?html?$/i.test(name)
}

export interface LatestHtml {
  /** 绝对路径。 */
  path: string
  /** 相对工作区根的路径 —— 拿来显示。子目录一多,basename 全是 `index.html`,分不清哪个。 */
  rel: string
  mtimeMs: number
}

/** 收集上限。一个文档站的 dist/ 里几千个 html 是常事,而这里的用途是"最近改的那几个",
 *  多出来的既排不上号也白占内存。撞到就停 —— 见 {@link listRecentHtml} 的返回契约。 */
const MAX_FILES = 2000

/** 走一遍树,收齐所有 html。**不排序**,顺序即遍历顺序。 */
function scanHtml(root: string): LatestHtml[] {
  const out: LatestHtml[] = []
  let visited = 0
  // 显式栈,不用递归:深目录下递归栈没意义地涨,而且这样 MAX_DIRS 好数。
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]

  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur) break
    if (++visited > MAX_DIRS) break

    // 显式写成 Dirent[]:`ReturnType<typeof readdirSync>` 挑中的是重载里的 Buffer 版。
    let entries: Dirent[]
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true })
    } catch {
      continue // 没权限 / 正好被删了 —— 跳过这一枝,别让整次扫描失败
    }

    for (const e of entries) {
      if (e.isDirectory()) {
        if (cur.depth < MAX_DEPTH && shouldEnter(e.name)) {
          stack.push({ dir: join(cur.dir, e.name), depth: cur.depth + 1 })
        }
        continue
      }
      if (!e.isFile() || !isHtmlName(e.name)) continue
      const p = join(cur.dir, e.name)
      let mtimeMs: number
      try {
        mtimeMs = statSync(p).mtimeMs
      } catch {
        continue
      }
      out.push({ path: p, rel: relative(root, p), mtimeMs })
      if (out.length >= MAX_FILES) return out
    }
  }
  return out
}

/**
 * 工作区里 mtime 最新的那个 html(含子目录),没有则 null。
 *
 * 平手时(同一毫秒写出来的两个文件)取先遇到的,遍历顺序即 readdir 顺序 —— 不稳定,
 * 但这种情况下"哪个更新"本来就没有答案,不值得为它排序。
 */
export function findLatestHtml(root: string): LatestHtml | null {
  let best: LatestHtml | null = null
  // 走 scanHtml 而不是自己边扫边比:两条路各写一份遍历,忽略规则迟早会漂。多出来的
  // 代价只是一个数组 —— 这是同一次 IO,不是扫两遍。
  for (const f of scanHtml(root)) {
    if (!best || f.mtimeMs > best.mtimeMs) best = f
  }
  return best
}

/**
 * 最近改动的前 `limit` 个 html,新的在前。
 *
 * ⚠️ 收集阶段撞上 MAX_FILES 就停,所以文件极多时**这不保证是全局最新的那几个** ——
 * 停下的位置由遍历顺序决定,不由 mtime 决定。会踩到这条的是 dist 里几千页的文档站,
 * 而那种项目本来就该看实时预览。为它做一个全局 top-k 堆,复杂度换不回体验。
 */
export function listRecentHtml(root: string, limit: number): LatestHtml[] {
  if (limit <= 0) return []
  return scanHtml(root)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
}
