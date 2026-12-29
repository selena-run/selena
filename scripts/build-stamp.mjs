// ─────────────────────────────────────────────────────────────────────────────
// build-stamp —— 「我现在跑的到底是哪一份源码」的唯一凭证。
// ─────────────────────────────────────────────────────────────────────────────
//
// 治的是这一类失效:**同步了、也 build 了,但跑起来的还是旧的**。它和
// `src/main/harness/host-exec.ts` 里那条 `reuseWarning` 互补,别搞混:
//   · reuseWarning  → 「这一趟压根没同步」
//   · build-stamp   → 「同步了,但我装的/跑的还是旧包」
// 两种 2026-09 都真的发生过(后者是小组件那次:chronod 保活复用扩展进程,换了 appex
// 不等于换了代码,而日志一切正常)。
//
// ── 为什么不用 git sha 当主键 ────────────────────────────────────────────────
// **`.git` 在 rsync 排除项里**(见 host-exec.ts 的 `RSYNC_EXCLUDES`)。而这个戳最该管用的
// 场合恰恰就是那台 mac 上的验证镜像 —— 那儿根本没有 git,`git rev-parse` 只会失败。
//
// 还有第二条更日常的理由:开发期**绝大多数时候工作区是脏的**。git sha 描述的是上一次提交,
// 而你正在调的是未提交的改动 —— 拿 sha 当版本号,连着改五次它一动不动,正好在最需要它的
// 时候失灵。
//
// 所以主键是 `srcHash`:**源码内容自己的指纹**。它跟着文件走,穿得过 rsync、不需要 git、
// 未提交的改动照样反映得出来。git 信息仍然记一笔,但只是给人看的辅助,取不到就是 `null`。
//
// ── 为什么是内容而不是 mtime ─────────────────────────────────────────────────
// mtime 也能用(rsync `-a` 保 mtime,build-targets 的判据就吃这个)。但这个戳的职责是
// **在别的东西都在骗你的时候仍然可信**,而 mtime 恰恰是那条最容易被"碰一下"弄脏、
// 又最容易被某种复制方式悄悄抹平的信息。读一遍 src/ 大约 100ms,一趟 build 付一次,不值得省。

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** 戳落在哪。**不带点前缀** —— 它要被人、被探针、被 app 自己读,不是内部簿记。 */
export const BUILD_STAMP_PATH = 'out/build-stamp.json'

/** 测试文件不进产物,所以也不该进指纹:改一行单测不该让 app 报一个新版本。 */
const IS_TEST = /\.test\.[cm]?[jt]sx?$/

/**
 * 收集要进指纹的文件。
 *
 * ⚠️ **不是只收 `.ts`**。`sourcesIn`(build-targets.mjs)那份只管 ts/tsx,因为它判的是
 * "要不要重打";而这里要回答的是"产物是不是同一份",css / html / sw.js / webmanifest
 * 改了一样会换出一个不同的 app。少收一类文件 = 那类文件的改动永远显示成"没变"。
 *
 * 跳过 `.` 开头和 node_modules,和 `sourcesIn` 一致。
 */
export function collectSources(dir, root = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const p = join(dir, entry.name)
    if (entry.isDirectory()) collectSources(p, root, out)
    else if (!IS_TEST.test(entry.name)) out.push({ path: relative(root, p).split(sep).join('/'), bytes: readFileSync(p) })
  }
  return out
}

/**
 * 一组文件 → 一个短指纹。**纯函数**,所以"换了文件会不会换指纹"能被单测直接钉住。
 *
 * ⚠️ 路径也要进哈希,而且要**先按路径排序**(`collectSources` 已经排了,这里不依赖它、
 *    自己再排一次)。只哈希内容的话,把 `a.ts` 和 `b.ts` 的内容对调,指纹纹丝不动 ——
 *    而那是两个完全不同的程序。
 *
 * ⚠️ 路径和内容之间要有**不可能出现在路径里的分隔符**(这里用 `\0`)。少了它,
 *    `{path:"ab", bytes:"c"}` 和 `{path:"a", bytes:"bc"}` 会撞成同一个指纹。
 *
 * 12 位十六进制(48 bit)—— 够人一眼比对,撞的概率在这个用途上可以忽略。
 */
export function fingerprint(entries) {
  const h = createHash('sha256')
  for (const e of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(e.path)
    h.update('\0')
    h.update(e.bytes)
    h.update('\0')
  }
  return h.digest('hex').slice(0, 12)
}

/**
 * git 那一笔 —— **拿不到就 `null`,不编**。
 *
 * 镜像里没有 `.git`(rsync 排除),所以 `null` 是**正常状态**,不是故障。调用方据此显示
 * 「源码指纹 xxx(无 git 信息)」,而不是把它画成一个空的 commit 号。
 */
export function gitInfo(cwd) {
  const run = (args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
    return r.status === 0 ? r.stdout.trim() : null
  }
  const sha = run(['rev-parse', '--short', 'HEAD'])
  if (sha === null) return null
  // `--porcelain` 空 = 干净。拿不到状态时**当脏**(保守方向:宁可多说一句"有未提交改动")。
  const status = run(['status', '--porcelain'])
  return { sha, branch: run(['rev-parse', '--abbrev-ref', 'HEAD']) ?? '?', dirty: status === null || status !== '' }
}

/**
 * 算出这一趟的戳并落盘。返回落下去的那份(调用方要打印)。
 *
 * `builtAt` 用的是**此刻**,这和 `.targets-stamp.json` 刻意记 `srcNewest` 不是一回事 ——
 * 那份回答"源码停在什么时候"(用来判要不要重打),这份回答"这个产物是什么时候产出来的"。
 */
export function writeBuildStamp(root = process.cwd()) {
  const srcDir = join(root, 'src')
  const stamp = {
    srcHash: existsSync(srcDir) ? fingerprint(collectSources(srcDir)) : 'no-src',
    builtAt: new Date().toISOString(),
    git: gitInfo(root)
  }
  mkdirSync(join(root, 'out'), { recursive: true })
  // tmp → rename,同 build-targets 的 writeStamp:裸写到一半被杀会留下一个解析不了的文件,
  // 而"解析不了"在读的那头会退化成"没有版本信息",正是这个戳要消灭的那种沉默。
  const dst = join(root, BUILD_STAMP_PATH)
  const tmp = `${dst}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(stamp, null, 2)}\n`)
  renameSync(tmp, dst)
  return stamp
}

/** 一行人话。主进程启动、build 收尾、探针都打它,三处一致才比得出来。 */
export function formatBuildStamp(s) {
  if (!s) return '(没有版本戳 —— 这个产物不是 npm run build 打的)'
  const git = s.git ? `${s.git.sha}${s.git.dirty ? '+脏' : ''}@${s.git.branch}` : '无 git'
  return `${s.srcHash} · ${git} · ${s.builtAt}`
}
