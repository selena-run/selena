// P3-5(见 设计文档)从 git-ipc.ts 挪出来的入参校验器 ——
// 全部**只做白名单/形状检查**,不问"这条 ref 是否存在"这类要问 git 才知道的事(那是各
// handler 自己的事,git 的报错本来就说得清楚)。原来散在 git-ipc.ts 各个域的代码块里,15
// 个校验器 + 1 个别名收在一起,一是省得同一件事(比如"这是不是一个合法分支名")在两个域
// 文件里各写一份,二是给将来 fs-ipc/run-ipc 这类兄弟 IPC 文件复用留一个现成的口子。

/** Reject traversal / absolute paths before handing anything to git. */
export function safeRelPath(p: unknown): string | null {
  if (typeof p !== 'string' || !p) return null
  if (p.startsWith('/') || p.includes('\\') || p.split('/').includes('..')) return null
  return p
}

/** Commit hashes only ever come from our own log/detail output, but validate anyway. */
export function safeHash(h: unknown): string | null {
  return typeof h === 'string' && /^[0-9a-f]{7,40}$/i.test(h) ? h : null
}

/**
 * `--author=` / `--grep=` 的值。
 *
 * ⚠️ **不能**拿 safeRef 顶这一格:safeRef 挡掉一切空白,而作者名里的空格是家常便饭
 * (`Wen Biao`),挡了等于这个筛子只对没有空格的名字有用 —— 而且失败得很安静(筛出 0 条,
 * 看着像"这个人没提交过")。空白在这里安全的理由是 argv:值整段塞进**一个** argv 元素
 * (`--author=Wen Biao`),全程没有 shell 参与,拆不出第二个参数来。
 *
 * 挡的是控制字符(换行会把一个参数劈成两个,给下游任何按行解析的东西留口子)和超长。
 * 前导 `-` 照样放行 —— 它被 `--author=` 包着,到不了 git 的参数位置上。
 */
export function safeLogPattern(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s || s.length > 200) return null
  if (/[\x00-\x1f\x7f]/.test(s)) return null
  return s
}

/** Branch names reach git as positional args — reject option-lookalikes ('-…'),
 *  whitespace/control chars and ref-format landmines; git validates the rest. */
export function safeBranchName(name: unknown): string | null {
  if (typeof name !== 'string') return null
  const n = name.trim()
  if (!n || n.length > 200) return null
  if (n.startsWith('-') || n.includes('..') || n.endsWith('.lock')) return null
  if (/[\s\x00-\x1f~^:?*[\\]/.test(n)) return null
  return n
}

/**
 * 标签名的闸。
 *
 * ⚠️ 复用 {@link safeBranchName} 而不是另写一套:git 的 ref 名规则对分支和标签**是同一套**
 * (`git check-ref-format` 也不分),另写一份的结果必然是两边慢慢漂开,而漂开的那一侧会放进去
 * 一个 git 自己会拒绝的名字 —— 那时报错来自 git,说的是 refs/tags/… 那一层的话。
 */
export const safeTagName = safeBranchName

/**
 * 合并策略的闸 —— **白名单**,不是"挡掉危险字符"。
 *
 * ⚠️ 这一格的值直接进 argv 的 `--strategy=<x>`。放开成"任意不含空格的串"的话,一个写错的
 * 策略名换来的是 git 一句 `Could not find merge strategy 'xxx'` + 一列可用值 —— 而那列值
 * 本来就该由界面给出。白名单同时把这件事变成"界面说得出有哪几种"。
 */
export function safeStrategy(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  return ['ort', 'recursive', 'resolve', 'octopus', 'ours', 'subtree'].includes(s) ? s : null
}

/** `--mainline=<n>`:反做/拣选一条**合并提交**时以第几个父为准。只认 1..16 的整数。 */
export function safeMainline(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : null
}

/** 补丁文件名的闸。**只收仓库根下的相对名** —— 不许 `..`、不许绝对路径。 */
export function safePatchName(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.length > 300) return null
  if (s.startsWith('-') || s.startsWith('/') || s.includes('..') || /[\x00-\x1f]/.test(s)) return null
  return s
}

/** worktree 的路径闸。**不做存在性判断** —— 那是 git 的事,它的报错也说得清楚。 */
export function safeWorktreePath(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.length > 500 || s.startsWith('-') || /[\x00-\x1f]/.test(s)) return null
  return s
}

/**
 * 子模块的路径闸 —— 比 {@link safeRelPath} 多挡一样:**不许以 `-` 开头**。
 *
 * 子模块的路径会直接跟在 `git submodule <cmd>` 后面,一个 `-x` 会被当成选项。别处那些
 * 路径参数都在 `--` 之后,这里也一律加 `--`,但两道都要 —— 后加的那条命令未必记得写 `--`。
 */
export function safeSubmodulePath(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim().replace(/\/+$/, '') : ''
  if (!s || s.startsWith('-')) return null
  return safeRelPath(s)
}

/** 地址闸(子模块和 subtree 共用)。同 `remote add` 那条:不能空、不能有空白、不能以 - 开头。 */
export function safeGitUrl(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.length > 500 || s.startsWith('-') || /[\s\x00-\x1f]/.test(s)) return null
  return s
}

/** `--depth`:1 到 100000 的整数。0 和负数 git 会拒,但那句拒绝是英文的 usage。 */
export function safeDepth(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 100000 ? n : null
}

/**
 * refspec / 分支名的闸(`main`、`main:main`、`+refs/heads/*:refs/remotes/origin/*`)。
 *
 * ⚠️ 比 {@link safeRef} 松:refspec 里 `:` `*` `+` 都是合法且必需的语法。所以这里只挡真正
 * 会出事的两样 —— 空白/控制字符(argv 里会被拆开)和开头的 `-`(会被 git 当成选项)。
 * 剩下的写法对不对由 git 判,它那句 `Invalid refspec` 本来就说得清楚。
 */
export function safeRefspec(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s || s.length > 300) return null
  if (s.startsWith('-') || /[\s\x00-\x1f]/.test(s)) return null
  return s
}

export function safeRemote(r: unknown): string | null {
  if (typeof r !== 'string' || !r) return null
  return /^[A-Za-z0-9._-]+$/.test(r) && !r.startsWith('-') ? r : null
}

/** N in stash@{N}, or null if it isn't one. */
export function safeStashIndex(index: unknown): number | null {
  return typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < 100 ? index : null
}

/**
 * 一个 refish 能不能进 argv。
 *
 * ⚠️ 比 {@link safeBranchName} **宽**,因为 reset 的目标本来就可以是 `HEAD~1` / `abc123^` /
 * `origin/main` 这种 —— 那些字符在分支名里是非法的,在 refish 里是语法。所以这里只做两件事:
 * 挡掉选项样子的(`-` 开头)和控制字符/空白,长度封顶;**能不能解析交给 git 自己**
 * (下面那句 `rev-parse --verify` 才是真判据)。
 *
 * ⚠️ `..` 在这里**不能**照 safeBranchName 那样一律拒:`HEAD~2..HEAD` 确实不是合法的 reset
 * 目标,但 `rev-parse --verify <x>^{commit}` 对它必然失败 —— 让 git 说"这不是一条提交"比在
 * 这里编一条自己的规则准,而且不会哪天误伤一个我们没想到的合法写法。
 */
export function safeRef(r: unknown): string | null {
  if (typeof r !== 'string') return null
  const s = r.trim()
  if (!s || s.length > 200) return null
  if (s.startsWith('-')) return null
  // 控制字符正是这里要挡的东西(同 safeBranchName 那条)。
  if (/[\s\x00-\x1f]/.test(s)) return null
  return s
}
