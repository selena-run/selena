import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { fileURLToPath } from 'node:url'

/**
 * P1-1(设计文档)—— 循环依赖静态扫描。
 *
 * **为什么是单测,不是 eslint 规则**:`eslint-plugin-import` 和它的 flat-config 版
 * `eslint-plugin-import-x` 都自带 `no-cycle`,本该直接在 `eslint.config.mjs` 里开一条完事。
 * 但实测过——这份仓库的 eslint 10.9.1 + flat config 组合下,不管配哪种 resolver
 * (`import/resolver` / `import-x/resolver` / 新接口 `import-x/resolver-next`),这条规则连
 * 手造的两文件互相 `import` 这种保真必中的样例都测不出来,静默 0 报警。挂一条看着配上了、
 * 实际测不出任何东西的规则比不挂更危险(假装有护栏)。于是退回到这份文件开头那句夹注说的
 * 套路——`butler-sections.test.ts` 早示范过:"项目没有 eslint,否则这该是条
 * no-restricted-syntax"——只是这次反过来:eslint 装了,但这一条具体规则在这个版本下不管用,
 * 所以还是落回自己扫源码的单测(2026-12-22 起按 TypeScript AST 扫,不再是正则,见 buildGraph 上方)。
 *
 * **只认静态 import/export,不追动态 `import()`**:和真正的 `no-cycle` 规则语义一致——
 * `butler-tools.ts` 那几处 `await import()` 规避补丁(`git-fs.ts`/`session-repo.ts`/
 * `git-run.ts`)存在的意义就是把静态环打断成运行时才连上的边,这份扫描理应看不见它们,
 * 不然会把"已经修好的环"重新判成红。
 */

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
// 只扫桌面 main/renderer/preload/shared 与手机端源码——不进 e2e/scripts/architecture 这些
// 非产品代码,也不进 icons/material(供应的图标包,不是手写代码)。
const SCAN_DIRS = ['src/main', 'src/renderer/src', 'src/shared', 'src/preload', 'src/mobile/src']

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) {
      if (name === 'node_modules' || name === 'icons') continue
      walk(p, out)
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) {
      out.push(p)
    }
  }
}

// 2026-12-22(评审 §0 循环检测那条):这里原来是两条正则 —— `import ... from '...'` 要求整句写在
// **同一行**(`[^;\n]*?`),而 prettier 把长 import 折成多行之后(`import {\n  a,\n  b\n} from './x'`)
// 那一行里根本没有 `from`,于是约 389 条边整条漏掉,"白名单是空的"有一半是量具的盲区。
// 现在用 TypeScript 自己的解析器(仓库本来就有 typescript,不加依赖)按 AST 收边:
//   · ImportDeclaration / ExportDeclaration(含 `import type` / `export type`、纯副作用 import)
//     / `import x = require('...')` —— 都算静态边;
//   · 动态 `import('...')` **不算**(语义同 no-cycle:那是有意把静态环打断成运行时才连上的边,
//     见文件头),只单列出来,供下面的自检确认"确实认得、确实没算进去"。
// 相对路径之外,四个 tsconfig alias(`@renderer/` `@shared/` `@main/` `@preload/`)也解析 ——
// 之前"alias 不参与任何环"是一个会过期的推断(见白名单注释末尾),现在不用再靠它。
const ALIASES: Record<string, string> = {
  '@renderer/': 'src/renderer/src/',
  '@shared/': 'src/shared/',
  '@main/': 'src/main/',
  '@preload/': 'src/preload/'
}

function resolveSpec(fromFile: string, spec: string, fileSet: Set<string>): string | null {
  let base: string
  if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec)
  else {
    const alias = Object.keys(ALIASES).find((a) => spec.startsWith(a))
    if (!alias) return null
    base = path.join(ROOT, ALIASES[alias]!, spec.slice(alias.length))
  }
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]
  for (const c of candidates) if (fileSet.has(c)) return c
  return null
}

/** 一个文件里写着的模块说明符:静态(算进环)和动态 `import()`(不算)分开。 */
function moduleSpecs(fileName: string, src: string): { static: string[]; dynamic: string[] } {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, false, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const out = { static: [] as string[], dynamic: [] as string[] }
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      out.static.push(n.moduleSpecifier.text)
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression)) {
      out.static.push(n.moduleReference.expression.text)
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) {
      out.dynamic.push(n.arguments[0].text)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

function buildGraph(files: string[]): Map<string, Set<string>> {
  const fileSet = new Set(files)
  const graph = new Map<string, Set<string>>()
  for (const f of files) {
    const deps = new Set<string>()
    for (const spec of moduleSpecs(f, readFileSync(f, 'utf8')).static) {
      const resolved = resolveSpec(f, spec, fileSet)
      if (resolved && resolved !== f) deps.add(resolved)
    }
    graph.set(f, deps)
  }
  return graph
}

/** Tarjan 强连通分量——size > 1 的分量就是一个环(互相能到达对方,不分先后)。 */
function stronglyConnectedComponents(graph: Map<string, Set<string>>): string[][] {
  let counter = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Map<string, boolean>()
  const stack: string[] = []
  const sccs: string[][] = []

  function strongconnect(v: string): void {
    indices.set(v, counter)
    lowlink.set(v, counter)
    counter++
    stack.push(v)
    onStack.set(v, true)
    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.get(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = []
      let w: string
      do {
        w = stack.pop()!
        onStack.set(w, false)
        scc.push(w)
      } while (w !== v)
      sccs.push(scc)
    }
  }

  for (const f of graph.keys()) if (!indices.has(f)) strongconnect(f)
  return sccs.filter((s) => s.length > 1)
}

function toRel(files: string[]): string[] {
  return files.map((f) => path.relative(ROOT, f).split(path.sep).join('/')).sort()
}

/**
 * 现存的环——**显式债务清单**,和文件头 `eslint-disable max-lines` 那一批是同一种纪律。
 * 新出现的环(不在这张表里的任意一个成员集合)会让下面的测试红;这张表本身的每一条也会被
 * 反向校验"现在还真环着"——环被拆掉之后,这里要跟着删,不然测试等于允许了一个已经不存在
 * 的东西,失去意义。
 *
 * 每条的出口(拆环计划)见 设计文档:
 *  · P2-1 原挂着一条 10 个文件的大环(`butler-tools.ts`/`mcp.ts`/两个外部集成模块/
 *    `episodic.ts`/`session-repo.ts`/`agent.ts`/`harness/{claude-code-driver,registry,remote-fs}.ts`)。
 *    2026-09-05 已拆掉,分两处外科手术,**没有等整份 butler-tools.ts 按域拆完才生效**:
 *      ① 那两个集成模块反向 import `mcp.ts` 只为了一个函数 `ccServerEnv`
 *         (从用户 `~/.claude.json` 读某个 MCP server 的 env)——把它挪进零依赖的叶子模块,
 *         两边都改成从那儿导入,`mcp.ts` 不再是必经之路;
 *      ② `session-repo.ts` 反向 import `harness/remote-fs.ts` 只为了一个类型 `RemoteFsFailure`
 *         (标一个字段的类型,运行时从没用过那次 import 里的任何值)——挪进
 *         `main/harness-fs.ts`(它只依赖同文件里的 `NodeRpcRequest`,没有任何主进程符号),
 *         `harness/remote-fs.ts` 原样 `export type {...} from` 转发保住旧的引用路径。
 *    两处加起来消掉了这条环里唯一两条"反向"的边;`butler-tools.ts` 按域拆成 7 文件本身
 *    (P2-1 的另一半)是可维护性重构,和这条环已经无关。
 *  · harness/node 三文件环、renderer 的 minibuffer/kill-ring/emacs-keys 三文件环:
 *    **2026-09-21 都拆掉了**,白名单因此是空的。两条的形状一模一样——共用的小零件住在环里
 *    某一个"大"文件里,于是别人要用它就得反向 import。修法也一样:把零件搬进一个双方都只
 *    单向依赖的叶子模块。
 *      ① harness/node:`rpc.ts → entry.ts` 那条反向边只为了一个 7 行纯函数 `isWithinRoot`。
 *         连同 `rootWithin` / `relInRoot`(它们本来就是同一族闸门,只是先在 rpc.ts 被需要)
 *         一起搬进新的 `harness/node/root-guard.ts`,三个文件都从那儿 import。
 *      ② renderer:`kill-ring.ts → minibuffer.tsx` 那条反向边只是一句 `import type`
 *         (**运行时根本不存在**,是这份扫描有意把 `import type` 也算进去才成环的)。
 *         把 `ReadStringOptions` + 新的 `CompletingRead` 类型搬进纯逻辑叶子
 *         `renderer/emacs/minibuffer.ts`,`minibuffer.tsx` 原样 re-export 保住旧引用路径。
 *         ⚠️ **这条的价值不在破环**:kill-ring 是底层模块,不该有任何一条通向 React 的
 *         静态边、连类型的也不该——有那条边在,IDE 的自动导入随时会把 `import type` 改成
 *         值 import,而那一刻单测会开始要求伪造 `window.api`。
 *    当时的量法和逐条调用点见已归档的 设计文档。
 *
 * 💭 **白名单空着不是"以后不会再有环"**,是"现在一条都没有"。再冒出来的话,先照上面两条
 *    的形状问一句「是不是某个小零件住错了文件」——三条环里三次都是这个答案。往这张表里加
 *    条目是下策,加之前先读一遍那份归档单子的「方法论」一节。
 *
 * ⚠️ 2026-12-22 起 alias 也直接解析了(见 ALIASES),「alias 不参与环」不再是要靠人记着复核的前提。
 *    当时同一次换 AST 才发现:正则漏掉了所有折成多行的 import,白名单"空着"有一部分是量具盲区。
 */
const ALLOWED_CYCLES: string[][] = [
  // 2026-12-22 换成 AST 扫描后浮出来的(正则时代漏掉了:keybind-defaults.ts 那句 import 折成了多行)。
  // 两边模块顶层都不碰对方的绑定,只在 defaultKeybindings() 函数体里读 store.ts 的常量,所以运行时
  // 安全 —— keybind-defaults.ts 文件头当初就写明了这一点和"什么时候必须拆"。拆法照上面的套路:把
  // EMACS_*_ACTIONS / ISEARCH_ACTIONS 和对应类型搬进一个叶子模块,store.ts 原样 re-export。
  ['src/shared/keybind-defaults.ts', 'src/shared/store.ts']
]

describe('import-cycles · 量具自检', () => {
  // 正则时代的盲区就是这几种写法 —— 每种都要认得,动态 import 认得但不算静态边。
  it('多行 import / import type / export from / 副作用 import / require 都算静态边;动态 import() 单列', () => {
    const src = [
      'import {',
      '  a,',
      '  type B',
      "} from './multi'",
      "import type { C } from './typeonly'",
      "export { d } from './reexport'",
      "export * from './star'",
      "import './side'",
      "import e = require('./req')",
      "const f = await import('./lazy')",
      "// import { g } from './comment'",
      "const h = 'import { i } from \\'./string\\''"
    ].join('\n')
    const got = moduleSpecs('x.ts', src)
    expect(got.static.sort()).toEqual(['./multi', './reexport', './req', './side', './star', './typeonly'])
    expect(got.dynamic).toEqual(['./lazy'])
  })
})

describe('import-cycles(P1-1)', () => {
  const files: string[] = []
  for (const d of SCAN_DIRS) walk(path.join(ROOT, d), files)
  const graph = buildGraph(files)
  const found = stronglyConnectedComponents(graph).map((scc) => toRel(scc))
  const foundKeys = new Set(found.map((f) => f.join('|')))
  const allowedKeys = new Set(ALLOWED_CYCLES.map((f) => [...f].sort().join('|')))

  it('没有超出白名单的新环', () => {
    const unexpected = found.filter((f) => !allowedKeys.has(f.join('|')))
    expect(
      unexpected,
      unexpected.length
        ? `发现 ${unexpected.length} 条不在白名单里的循环依赖——要么是新引入的环(改动改回单向依赖),\n` +
          `要么是现存环的成员变了(把 ALLOWED_CYCLES 更新成下面这份实际内容):\n${JSON.stringify(unexpected, null, 2)}`
        : ''
    ).toEqual([])
  })

  it('白名单里的每一条现在依然是真环(环被拆掉就该把对应条目删掉)', () => {
    const stale = ALLOWED_CYCLES.map((c) => [...c].sort().join('|')).filter((k) => !foundKeys.has(k))
    expect(
      stale,
      stale.length ? `白名单里这几条已经不是环了,说明对应的拆分已经做完,请从 ALLOWED_CYCLES 里删掉:\n${stale.join('\n')}` : ''
    ).toEqual([])
  })
})
