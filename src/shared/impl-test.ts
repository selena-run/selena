// **实现文件 ↔ 测试文件**的命名规则 —— leader `p a`(spacemacs 的
// `projectile-toggle-between-implementation-and-test`)。
//
// ⚠️ **纯路径,不读盘、不看内容、没有配置**。这是刻意的边界:
//   · 不读内容 —— 「这个文件里有没有 describe(」这种判据在一个 4000 文件的项目里要读 4000 遍;
//   · 没有配置 —— 一条要人先去填一张表才能用的快捷键,等于没有(本仓待办池那条教训:
//     93 条里 92 条是同步来的,手动建的只有 1 条);
//   · 于是这个模块只回答**"按约定它该叫什么名字"**,「那个名字在不在盘上」由调用方拿
//     `fs.listAllFiles` 去对 —— 那一步天然就是对的,而且顺带把"猜了个不存在的名字"
//     变成一句能说出口的话(「按这套命名该叫 xxx,没找到」)。
//
// ⚠️ 候选是**有序**的:第一条是"最该是它的那个"。调用方按顺序取第一个存在的;一个都不
// 存在时,把 `candidates[0]` 念出来当作"你大概想建的是这个",所以第一条的顺序不是随意的。

/** 这个模块认得的几种源文件。别的扩展名一律回 `null`(而不是瞎猜一个名字)。 */
const JS_EXT = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts'] as const

export interface Counterpart {
  /** 手上这个文件是哪一头。`impl` = 实现,要去找它的测试;`test` = 测试,要回到被测的那个。 */
  kind: 'impl' | 'test'
  /** 按"最该是它"排好序的候选**项目相对路径**。至少一条。 */
  candidates: string[]
}

/** `a/b/c.ts` → `['a/b', 'c', 'ts']`;没有目录时第一项是空串。 */
function split(rel: string): { dir: string; base: string; ext: string } | null {
  const slash = rel.lastIndexOf('/')
  const dir = slash < 0 ? '' : rel.slice(0, slash)
  const file = slash < 0 ? rel : rel.slice(slash + 1)
  const dot = file.lastIndexOf('.')
  // 没有扩展名(Makefile / README)、或者 `.gitignore` 这种全是扩展名的,都不认。
  if (dot <= 0) return null
  return { dir, base: file.slice(0, dot), ext: file.slice(dot + 1) }
}

const join = (dir: string, file: string): string => (dir ? `${dir}/${file}` : file)

/**
 * 把 `__tests__/` / `tests/` / `test/` 那一段从目录里摘掉。
 * `src/a/__tests__` → `src/a`;没有那一段就回 null。
 */
function stripTestDir(dir: string): string | null {
  const parts = dir.split('/')
  const i = parts.findIndex((p) => p === '__tests__' || p === 'tests' || p === 'test')
  if (i < 0) return null
  return parts.filter((_, k) => k !== i).join('/')
}

/**
 * 这个文件的对面叫什么。认不出来(不是这几种源文件)回 `null`。
 *
 * ⚠️ 判据里**没有**「路径里有没有 test 这个词」这一条 —— `src/main/test-clock.ts` 是实现
 * 文件,`e2e/probes.mjs` 也是。只认扩展名前面那一小段(`.test.` / `.spec.` / `_test.`)
 * 和 `__tests__/` 那一级目录,别的都当实现。
 */
export function counterpartOf(rel: string): Counterpart | null {
  const p = split(rel)
  if (!p) return null
  const { dir, base, ext } = p

  // ── Go:`foo.go` ↔ `foo_test.go`。它只有这一种写法,单独走一支。 ─────────────
  if (ext === 'go') {
    return base.endsWith('_test')
      ? { kind: 'test', candidates: [join(dir, `${base.slice(0, -'_test'.length)}.go`)] }
      : { kind: 'impl', candidates: [join(dir, `${base}_test.go`)] }
  }

  // ── Python:`foo.py` ↔ `test_foo.py` / `foo_test.py`,外加 `tests/` 一级。 ────
  if (ext === 'py') {
    if (base.startsWith('test_') || base.endsWith('_test')) {
      const stem = base.startsWith('test_') ? base.slice('test_'.length) : base.slice(0, -'_test'.length)
      const up = stripTestDir(dir)
      // 同目录优先,再看"从 tests/ 里出来"那一层 —— 后者是 pytest 最常见的布局。
      return { kind: 'test', candidates: [join(dir, `${stem}.py`), ...(up === null ? [] : [join(up, `${stem}.py`)])] }
    }
    // 父目录里的 `tests/` —— `src/pkg/foo.py` ↔ `src/tests/test_foo.py`(pytest 最常见的
    // 那种布局)。`dir` 已经在根上时没有父级,这一档就不给。
    const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : dir ? '' : null
    return {
      kind: 'impl',
      candidates: [
        join(dir, `test_${base}.py`),
        join(dir, `${base}_test.py`),
        join(join(dir, 'tests'), `test_${base}.py`),
        ...(parent === null ? [] : [join(join(parent, 'tests'), `test_${base}.py`)])
      ]
    }
  }

  // ── JS / TS 一族 ────────────────────────────────────────────────────────────
  if (!(JS_EXT as readonly string[]).includes(ext)) return null

  const m = /^(.+)\.(test|spec)$/.exec(base)
  if (m) {
    const stem = m[1]
    const up = stripTestDir(dir)
    return {
      kind: 'test',
      candidates: [
        // 同名同扩展名最常见;再退到一族里别的扩展名(`Foo.test.tsx` 测的可能是 `Foo.ts`)。
        join(dir, `${stem}.${ext}`),
        ...JS_EXT.filter((e) => e !== ext).map((e) => join(dir, `${stem}.${e}`)),
        ...(up === null ? [] : [join(up, `${stem}.${ext}`)])
      ]
    }
  }

  const inTests = stripTestDir(dir)
  return {
    kind: 'impl',
    candidates: [
      // 本仓自己的约定排第一:`store.ts` 的测试就叫 `store.test.ts`,挨着放。
      join(dir, `${base}.test.${ext}`),
      join(dir, `${base}.spec.${ext}`),
      // `.ts` 的实现配 `.test.tsx`(要 jsdom 的那种)—— 本仓 project-toolbar 那一对就是。
      ...(ext === 'ts' ? [join(dir, `${base}.test.tsx`)] : []),
      ...(ext === 'tsx' ? [join(dir, `${base}.test.ts`)] : []),
      join(join(dir, '__tests__'), `${base}.test.${ext}`),
      join(join(dir, '__tests__'), `${base}.${ext}`),
      // 已经在 `__tests__/` 里的实现文件极少见,但真有的话它的测试多半在同一级。
      ...(inTests === null ? [] : [join(inTests, `${base}.test.${ext}`)])
    ]
  }
}
