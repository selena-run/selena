// ─────────────────────────────────────────────────────────────────────────────
// root-guard —— 节点侧的**沙箱根闸门**。这一族判据只有这一份。
// ─────────────────────────────────────────────────────────────────────────────
//
// 三个函数原本散在两处:`isWithinRoot` 在 entry.ts(会话 cwd 守卫那一节),
// `rootWithin` / `relInRoot` 在 rpc.ts(入站路径那一节)。它们本来就是**同一件事的三半**
// ——「这个路径可不可以碰」——只是因为各自先在哪个文件里被需要,就住在了哪儿。
// 代价是 rpc.ts 为了拿 `isWithinRoot` 得反向 import entry.ts,于是
// `entry → rpc → entry` 成环(2026-09-21 之前挂在 `import-cycles.test.ts` 的
// `ALLOWED_CYCLES` 白名单里)。搬到这个叶子模块之后,三个文件都只单向依赖它。
//
// ── 依赖方向 ────────────────────────────────────────────────────────────────
// **只 import `node:path` / `node:fs`。** 不许 import 本目录里的任何文件 —— 一旦破例,
// 上面说的那条环就会以另一个形状长回来。它是叶子,这是它唯一的职责边界。
//
// ── 为什么闸只能有一份 ──────────────────────────────────────────────────────
// 「一份闸门写两遍、改了一处不改另一处」的失效是**静默的**:越界的那次不会报错,
// 只会悄悄成功。rpc.ts 顶注第 2 条、`fs-ipc.ts:relForRemote` 的 ★ 讲的都是这一条。

import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

/**
 * 入站值取字符串,不是字符串就 `null`。
 *
 * 💭 rpc.ts 里有一份一模一样的(它的 `op` / `dir` 等字段也要 coerce)。**这不算"闸门抄了
 * 两遍"**:闸是下面那三个函数,只有一份;这行是个 `typeof` 判断,把它导出去只会让这个
 * 叶子模块的名字和内容对不上。要是哪天节点侧攒够了这类 coerce,该另立一个 `coerce.ts`,
 * 而不是塞进闸门文件。
 */
const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** cwd 是否落在 root 之内(含等于 root)。用 path.relative 判,躲开 startsWith 前缀误判(/a 与 /ab)。 */
export function isWithinRoot(root: string, cwd: string): boolean {
  const r = resolve(root)
  const c = resolve(cwd)
  if (c === r) return true
  const rel = relative(r, c)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 一个**绝对路径**是否可以碰:必须绝对、必须在沙箱根内。回 `resolve` 后的规范路径,越界回 null。
 *
 * ⚠️ 这里只做词法判断 + 交给下游的 realpath;软链穿越那一层由 fs-core 的 `safeResolve`
 *    (它会 realpath 目标或最近的存在祖先)兜住。`raw.*` 服务的是 git 自己的内部文件,
 *    它们本来就住在 `.git` 里,不存在"指到根外的软链"这种正常情形。
 *
 * ★ 两个用途:`rootWithin` 的底座,以及 `rpc.ts` 里 `raw.*` / 直接收绝对路径的那 8 个分支。
 *   后者是它必须导出的原因 —— 搬家之前它是 rpc.ts 的文件私有函数。
 */
export function absWithin(cwdRoot: string, p: unknown): string | null {
  const s = asStr(p)
  if (s === null || !isAbsolute(s)) return null
  const abs = resolve(s)
  return isWithinRoot(cwdRoot, abs) ? abs : null
}

/**
 * 项目根:必须绝对且在沙箱根内。fs-core 的 root 参数要求是 realpath 过的,这里补上。
 *
 * ★ `rpc.ts`(`/rpc` 的 `fs.*`)和 `file-route.ts`(`GET /file`)用的是这同一个函数 ——
 *   **不许在任何一边抄一份**。这道闸和下面那道 `relInRoot` 是同一件事的两半。
 */
export function rootWithin(cwdRoot: string, p: unknown): string | null {
  const abs = absWithin(cwdRoot, p)
  if (abs === null) return null
  try {
    // realpath 之后仍要再判一次:根本身可能是一条指到沙箱外的软链。
    const real = realpathSync(abs)
    return isWithinRoot(cwdRoot, real) ? real : null
  } catch {
    return null // 根不存在 —— 对调用方就是"这个项目在这台机器上没有"
  }
}

/**
 * 项目内的相对路径。**绝对路径在这一侧一律拒**(见 rpc.ts 顶注「关于绝对路径」)—— 否则
 * fs-core 会把它交给 `resolveExternalFile`,那条路不认沙箱根。
 *
 * ★ 同 `rootWithin`:两个调用点共用这一份,不许抄第二份。
 */
export function relInRoot(p: unknown): string | null {
  const s = asStr(p)
  if (s === null) return null
  return isAbsolute(s) ? null : s
}

/**
 * 一个绝对路径落在 `roots` 里**哪一个**之内 → `{root, rel}`;一个都不沾回 null。
 *
 * ── 它为什么存在(`ext.*` 那组只读 op)─────────────────────────────────────────
 * 沙箱根之外确实有必须读得到的东西:harness 自己按项目写的那些文件(会话记录、计划、
 * **记忆**)住在节点用户的 `~/.claude/` 下,而沙箱根是 `$HOME/selena-node/work`。原来的
 * 后果是一句很贵的误导 —— 文件好端端躺在 VM 里,Selena 说「这个路径在本项目里不存在」。
 *
 * ⚠️ 它**不是** `absWithin` 的放宽版,两者的区别是结构性的:
 *   · `absWithin` 收**一个**根,服务 `raw.*`(含三个写方法),根只能是 `cwdRoot`;
 *   · 这一条收**一组显式声明的根**,只服务只读的 `ext.*`,而那组根由 rpc.ts 现算
 *     (`cwdRoot` + harness 自己的数据目录),控制面报什么路径都改不了这组根。
 *   换句话说:多出来的面是**节点自己声明**的,不是入参撑开的。`relInRoot` 一个字没动。
 *
 * ⚠️ 这里只做词法判断。软链穿越由调用方交给 fs-core 的 `safeResolve`(realpath + 前缀)关
 *   第二道 —— 所以必须回 `{root, rel}` 而不是只回一条绝对路径:`readFileIn('', abs)` 走的是
 *   `resolveExternalFile`,那条**不认任何根**,拿它读等于这道闸白关。
 *
 * ⚠️ 词法判断成立的前提是**根和入参是同一种形式**。唯一的调用方(`rpc.ts` 的 `extTarget`)
 *   因此把两头都 realpath 过了 —— mac 上 `/tmp` 和 `os.tmpdir()` 都是软链,混用两种形式的
 *   表现是「放行了,然后被第二道拒掉」,屏幕上和"根本没加这个根"一模一样。
 */
export function withinAnyRoot(roots: readonly string[], p: unknown): { root: string; rel: string } | null {
  const s = asStr(p)
  if (s === null || !isAbsolute(s)) return null
  const abs = resolve(s)
  for (const raw of roots) {
    if (!raw || !isAbsolute(raw)) continue
    const root = resolve(raw)
    if (!isWithinRoot(root, abs)) continue
    // `.` 是 fs-core 对「根目录本身」的既定写法(listDirIn 也是这么收的)。
    return { root, rel: abs === root ? '.' : relative(root, abs) }
  }
  return null
}
