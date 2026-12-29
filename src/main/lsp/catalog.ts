// LSP server 注册表 —— 方案 设计文档 §3。
//
// ⚠️ 这个文件**不依赖 pool.ts / client.ts / protocol.ts**(方案 §2 的硬边界),
//    不 import 任何会 spawn 子进程、起长连接的东西 —— 唯一的例外是 resolveCommand()
//    里第 4 档发现链要 `xcrun -f` 探一下路径,那是一次性、立刻退出的子进程,
//    跟"起一个常驻 server"不是一回事。
//
//    理由:注册表是纯数据 + 解析逻辑,它必须能在**没有任何 server 装着**的情况下回答
//    「这个 .rs 文件归谁管」「那个东西装没装」—— 设置页要画的就是这张表。如果 catalog
//    依赖 pool,设置页想画这张表就得先有一个活的进程池,这是本末倒置。
//
// 三层来源(§3.2):内置(builtinSpecs)→ 用户 userData/lsp/servers.json →
// 项目 .selena/lsp.json,用 mergeSpecs() 按 id 合并,后面盖前面。

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve as resolvePath } from 'node:path'
import { promisify } from 'node:util'
import type { LspInstallSpec, LspResolvedFrom, LspServerSpec } from '../../shared/lsp'
import { resolveTool } from '../bin-path'

const execFileAsync = promisify(execFile)

// ─────────────────────────────────────────────────────────────────────────────
// ① 内置条目(§3.2 第一层)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 内置的那一层。纯数据,不读盘、不碰任何环境变量 —— 这张表在任何机器上长得都一样,
 * "装没装"是 resolveCommand() 的事,不是这里的事。
 *
 * 每次调用都回新数组:调用方(尤其是 mergeSpecs)可能会把它和用户层拼在一起,
 * 回同一个引用容易让人误以为能原地改。
 */
export function builtinSpecs(): LspServerSpec[] {
  return [
    {
      id: 'typescript',
      name: 'TypeScript',
      // ⚠️ 这是 LSP 的词表,不是 Monaco 的(monaco.ts 的 monacoLangFor() 回的是另一套,
      //    两边同名不同义的坑见 languageIdFor 的注释,§3.5)。
      languages: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
      fileMatch: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
      // package.json 放最后:tsconfig/jsconfig 没有时,package.json 兜底(没有 tsconfig 的
      // 纯 JS 项目也该有一个 root,而不是退到 null)。
      rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
      command: { argv: ['typescript-language-server', '--stdio'] },
      // ⚠️ `typescript` 这一条不是顺手多装的。2026-10-21 实测:
      //    `typescript-language-server` 的 package.json 里 dependencies 和
      //    peerDependencies **都是空的**,它靠 node 的模块解析去上层找
      //    `typescript/lib/tsserver.js`。装进 `<userData>/lsp/typescript/` 之后那条路上
      //    一个 typescript 都没有,于是 server 起得来、握得上手、**回答全是空的** ——
      //    设置页写着「Selena 装的 · <绝对路径>」,按 ⌥. 却说"这里没有定义"。
      //
      // ⚠️⚠️ 那个 `@5` 是**必须的**,不是保守。2026-10-21 实测:`npm i typescript` 现在
      //    解出来是 **7.0.2**(Go 重写的那一版),它的包里**根本没有 `lib/tsserver.js`**
      //    (换成了 `@typescript/typescript-<平台>` 的原生二进制)。而
      //    `typescript-language-server` 干的事就是去 spawn `tsserver.js` —— 于是装是装上了、
      //    路径也对、设置页一切正常,**server 起来就死**,按 ⌥. 收到的是一条
      //    `handshake-timeout`(实测 73ms 就"超时"了,因为进程已经没了)。
      //    e2e/lsp-node-probe.mjs 的 L11b/L12 当场抓到的就是这个。
      //    ⚠️ TS 7 真要支持的那天,**不是把这个 `5` 往上调** —— 7 自带的是另一个 LSP
      //    (`tsgo --lsp`),那是换一条 `command.argv`,等于换一个条目,不是升个版本。
      install: { kind: 'npm', pkg: 'typescript-language-server', extraPkgs: ['typescript@5'] },
    },
    {
      id: 'sourcekit',
      name: 'SourceKit (Swift)',
      languages: ['swift'],
      fileMatch: ['.swift'],
      // ⚠️ 后四条是 **P1-b 补的生成式项目标记**。原来只有前三条(SwiftPM / clangd 式
      //    编译库 / BSP),而 §5.1 实测本仓的 Swift 一个都不命中 —— `ios/` 下只有
      //    xcodegen 的源 `project.yml`,`.xcodeproj` 是生成物还常常不在。
      //
      //    那次实测当时的结论是「只能靠项目层自己指定 root」。**那是把一个通用缺口
      //    写成了本项目的配置负担**:iOS/macOS 工程里 root 的真实标志就是
      //    `.xcworkspace` / `.xcodeproj` / 生成器的声明文件,这四个名字和本仓没有关系,
      //    任何一个 Xcode 项目都长这样。judge 的是"这个目录是不是一个 Swift 工程根",
      //    不是"这个目录有没有编译参数" —— 后者是下面 `compileDb` 那件独立的事。
      //
      //    代价说清楚:`project.yml` 是个通用文件名,一个**非 Swift** 项目里恰好有它、
      //    而且底下有 .swift 文件时,root 会判到那一层。后果只是 root 偏高一层,
      //    比回 null(整条路断掉)轻得多。
      rootMarkers: [
        'Package.swift',
        'compile_commands.json',
        'buildServer.json',
        '*.xcworkspace',
        '*.xcodeproj',
        'project.yml', // xcodegen
        'Project.swift' // Tuist
      ],
      // ⚠️ **第二道关**,和上面那条 `install` 是两件事(整段在 `LspServerSpec.compileDb`)。
      //    xcodegen 项目上 root 判出来了、sourcekit-lsp 也起得来,但没有 BSP 的话它
      //    拿不到编译参数,跨文件跳转静默空手而归。
      compileDb: {
        markers: ['compile_commands.json', 'buildServer.json'],
        hint: 'xcode-build-server config -project <你的>.xcodeproj -scheme <scheme>(先 `brew install xcode-build-server`);SwiftPM 项目不需要这一步'
      },
      command: { argv: ['sourcekit-lsp'] },
      // Selena 装不了它 —— 它在 Xcode 里面,只能靠用户自己有 Xcode。
      install: { kind: 'system', hint: '随 Xcode 自带;确保已安装 Xcode 并执行过一次 `xcode-select -p` 能看到路径' },
    },
    {
      id: 'gopls',
      name: 'gopls (Go)',
      languages: ['go'],
      fileMatch: ['.go'],
      rootMarkers: ['go.mod'],
      command: { argv: ['gopls'] },
      install: { kind: 'system', hint: 'go install golang.org/x/tools/gopls@latest' },
    },
    {
      id: 'rust-analyzer',
      name: 'rust-analyzer',
      languages: ['rust'],
      fileMatch: ['.rs'],
      rootMarkers: ['Cargo.toml'],
      command: { argv: ['rust-analyzer'] },
      install: { kind: 'system', hint: 'rustup component add rust-analyzer' },
    },
    {
      id: 'pyright',
      name: 'Pyright (Python)',
      languages: ['python'],
      fileMatch: ['.py'],
      rootMarkers: ['pyproject.toml', 'setup.py', 'requirements.txt'],
      command: { argv: ['pyright-langserver', '--stdio'] },
      install: { kind: 'npm', pkg: 'pyright' },
    },
    {
      id: 'json',
      name: 'JSON',
      languages: ['json'],
      fileMatch: ['.json'],
      rootMarkers: ['package.json'],
      command: { argv: ['vscode-json-language-server', '--stdio'] },
      // §13 实测:这个包其实是 vscode-langservers-extracted 的一部分,装一次就有
      // json/html/css/eslint 那一批,写在 pkg 里只是让装的那一个条目名字对得上。
      install: { kind: 'npm', pkg: 'vscode-langservers-extracted' },
    },
    {
      id: 'yaml',
      name: 'YAML',
      languages: ['yaml'],
      fileMatch: ['.yaml', '.yml'],
      rootMarkers: ['package.json'],
      command: { argv: ['yaml-language-server', '--stdio'] },
      install: { kind: 'npm', pkg: 'yaml-language-server' },
    },
  ]
}

// ─────────────────────────────────────────────────────────────────────────────
// ② 三层合并(§3.2)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 三层合并,后面的按 id **整条覆盖**前面的(不是字段级深合并 —— 字段级那种"只写 command
 * 就只换命令"的体验,是靠用户/项目层的 json 在写入前就已经把完整 spec 填好来实现的,
 * 不是这个函数的职责;这个函数只管"同 id 谁赢、顺序怎么排")。
 *
 * 顺序稳定:结果的排列按 id **第一次出现**的位置,后来的同 id 条目只换内容、不挪位置
 * —— 否则设置页那张表每次保存用户配置,行的顺序都会跳一下,体验很差。
 */
export function mergeSpecs(layers: LspServerSpec[][]): LspServerSpec[] {
  const order: string[] = []
  const byId = new Map<string, LspServerSpec>()
  for (const layer of layers) {
    for (const spec of layer) {
      if (!byId.has(spec.id)) order.push(spec.id)
      byId.set(spec.id, spec)
    }
  }
  return order.map((id) => byId.get(id)!)
}

// ─────────────────────────────────────────────────────────────────────────────
// ③ 读用户 / 项目层的 json(§3.2 第②③层)
// ─────────────────────────────────────────────────────────────────────────────

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

/** 校验一条从 json 里读出来的原始对象够不够格当 LspServerSpec。够格回 spec,不够回错误文案。 */
function validateSpecEntry(raw: unknown, sourcePath: string, index: number): { spec: LspServerSpec } | { error: string } {
  const where = `${sourcePath} 第 ${index} 条`
  if (typeof raw !== 'object' || raw === null) return { error: `${where}:不是对象` }
  const o = raw as Record<string, unknown>
  if (typeof o['id'] !== 'string' || o['id'] === '') return { error: `${where}:缺 id(或不是字符串)` }
  if (typeof o['name'] !== 'string' || o['name'] === '') return { error: `${where}(id=${String(o['id'])}):缺 name` }
  if (!isStringArray(o['languages'])) return { error: `${where}(id=${String(o['id'])}):languages 必须是字符串数组` }
  if (!isStringArray(o['fileMatch'])) return { error: `${where}(id=${String(o['id'])}):fileMatch 必须是字符串数组` }
  if (!isStringArray(o['rootMarkers'])) return { error: `${where}(id=${String(o['id'])}):rootMarkers 必须是字符串数组` }
  const command = o['command'] as { argv?: unknown } | undefined
  if (!command || !isStringArray(command.argv) || command.argv.length === 0) {
    return { error: `${where}(id=${String(o['id'])}):command.argv 必须是非空字符串数组` }
  }
  const spec: LspServerSpec = {
    id: o['id'],
    name: o['name'],
    languages: o['languages'] as string[],
    fileMatch: o['fileMatch'] as string[],
    rootMarkers: o['rootMarkers'] as string[],
    command: { argv: command.argv as string[] },
  }
  if (o['install'] !== undefined) spec.install = o['install'] as LspInstallSpec
  if (o['initializationOptions'] !== undefined) spec.initializationOptions = o['initializationOptions']
  return { spec }
}

/**
 * 读一个 json 配置文件(userData/lsp/servers.json 或 <project>/.selena/lsp.json)。
 *
 * 契约(调用方 —— 多半是设置页 —— 靠这几条拿到的都是"能展示的东西",不是异常):
 * - 文件不存在 → `{ specs: [], errors: [] }`,这是最常见的状态(大多数项目没有
 *   `.selena/lsp.json`),**不是错误**。
 * - json 语法错 / 字段缺了 → 收进 errors,**绝不抛**。一个用户手滑的配置文件
 *   不该让整条注册表读取链路炸掉,其余层(内置、另外两层)必须照常可用。
 *
 * 顶层形状接受两种:一个 spec 数组,或者 `{ servers: [...], added: [...] }`。
 *
 * `added` 是用户在设置页「添加语言」挑出来的那些(§3.2 扩容):**只是一串 id**,
 * 对应 `known.ts` 里那张表。存 id 不存整条 spec 的理由见 `applyAdded` 那段注释。
 */
export async function loadSpecFile(
  path: string
): Promise<{ specs: LspServerSpec[]; added: string[]; errors: string[] }> {
  const empty = { specs: [] as LspServerSpec[], added: [] as string[] }
  let raw: string
  try {
    raw = await readFile(path, 'utf-8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { ...empty, errors: [] }
    return { ...empty, errors: [`读取 ${path} 失败:${String(err)}`] }
  }

  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (err) {
    return { ...empty, errors: [`${path} 不是合法 JSON:${(err as Error).message}`] }
  }

  const errors: string[] = []

  // `added` 只存在于对象形状里 —— 数组形状是最早那版的写法,没地方放它。
  let added: string[] = []
  if (!Array.isArray(json) && typeof json === 'object' && json !== null && 'added' in json) {
    const rawAdded = (json as { added: unknown }).added
    if (isStringArray(rawAdded)) added = rawAdded
    // ⚠️ 形状不对要**说出来**。沉默地当成空数组的话,用户在设置页加的那几个语言
    //    会"自己消失",而他手上没有任何线索(那个文件是他自己手改坏的)。
    else errors.push(`${path}:added 必须是字符串数组(这一层加的语言整个没生效)`)
  }

  const list = Array.isArray(json) ? json : (json as { servers?: unknown })?.servers
  if (!Array.isArray(list)) {
    // `servers` 缺席但 `added` 合法时不是错:`{ "added": ["kotlin"] }` 是设置页
    // 自己写出来的最常见形状,它一条手写条目都没有。
    if (added.length === 0 && errors.length === 0) {
      errors.push(`${path} 既不是数组,也没有 servers 字段`)
    }
    return { specs: [], added, errors }
  }

  const specs: LspServerSpec[] = []
  list.forEach((item, idx) => {
    const result = validateSpecEntry(item, path, idx)
    if ('spec' in result) specs.push(result.spec)
    else errors.push(result.error)
  })
  return { specs, added, errors }
}

// ─────────────────────────────────────────────────────────────────────────────
// ④ 「这个文件归谁管」(§3.1 fileMatch / §3.4 多认领)
// ─────────────────────────────────────────────────────────────────────────────

/** 把一个 fileMatch 条目(后缀或 glob)转成能测 basename 的正则。 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

function matchesFileMatch(pattern: string, filePath: string): boolean {
  const name = basename(filePath)
  // 不含通配符的当后缀匹配('.ts' 匹配 'index.ts'),这是 fileMatch 里最常见的写法;
  // 含 '*' 的才真的按 glob 编译 —— 没必要的话别把简单后缀也拖进正则引擎。
  if (!pattern.includes('*') && !pattern.includes('?')) return name.endsWith(pattern)
  return globToRegExp(pattern).test(name)
}

/**
 * 这个文件归哪些 server 管。**注意是"哪些"**(§3.4):多个 server 认领同一个文件
 * 是常态("App.tsx" 在 VSCode 里同时被 TS/ESLint/Tailwind 处理),这里不做"选一个赢家"
 * 的事 —— 排序、去重、聚合都是调用方(pool.ts)的事,catalog 只负责"谁举手了"。
 */
export function specsForFile(specs: LspServerSpec[], filePath: string): LspServerSpec[] {
  return specs.filter((spec) => spec.fileMatch.some((pattern) => matchesFileMatch(pattern, filePath)))
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ languageId 映射(§3.5)—— 独立于 Monaco 的那一套
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 后缀 → LSP languageId 的标准映射。
 *
 * ⚠️ 这是 LSP 规范那套词表,**不是** `renderer/src/monaco.ts` 的 `monacoLangFor()`。
 *    两边大部分撞名、少数不撞(Monaco 的 'shell' ↔ LSP 的 'shellscript'),复用 Monaco
 *    那张表的代价是哪天 Monaco 改了 id,语言服务会跟着静默错配 —— 表现是"这个文件的
 *    跳转突然不工作了",没有任何报错,排查成本极高。所以宁可在这里单独维护一张。
 *
 * 一个 spec 的 `languages` 可能对应好几个 ext(typescript 的 .tsx 和 .ts 就不是同一个
 * languageId),所以"后缀→ id"之后还要反查一遍 spec.languages 确认这个 id 确实是
 * 这个 spec 认领的 —— 不然万一注册表里哪天出现一个只收 .ts 不收 .tsx 的变体 spec,
 * 这里会把 .tsx 错配成不属于它的 languageId。
 */
const EXT_LANGUAGE_ID: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.swift': 'swift',
  '.go': 'go',
  '.rs': 'rust',
  '.py': 'python',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',

  // ── 下面这些是 `known.ts` 里**一条条目认好几种语言**的那几个(§3.2 的扩容表)──
  //
  // ⚠️ 只有多语言条目要写在这儿。单语言条目(Kotlin、Zig、Lua…)不用:`ask.ts` 那句
  //    `languageIdFor(...) ?? spec.languages[0]` 已经兜住了,而且兜得**一定对** ——
  //    条目只认一种语言,那就是它。给单语言条目也抄一遍的代价是这张表变成第二份
  //    真相,加一个语言要改两处,漏了一处的表现是静默错配。
  //
  // clangd 一条认四种:`.h` 归 'c'(照抄 VSCode 的取舍 —— C++ 的头文件更常写成
  // `.hpp`/`.hh`,而 clangd 自己会按内容再判一次,这里给错的代价很小)。
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.m': 'objective-c',
  '.mm': 'objective-cpp',
  // css 一条认三种。少了这两行,`.scss` / `.less` 会全退成 'css',而 server 会按
  // 纯 CSS 去解析它们 —— 满屏语法错误,而文件本身没问题。
  '.scss': 'scss',
  '.less': 'less',
  // texlab 一条认三种。`.bib` 和 `.tex` 是两套完全不同的语法。
  '.tex': 'latex',
  '.cls': 'latex',
  '.sty': 'latex',
  '.bib': 'bibtex'
}

/** 给这个文件在这个 spec 下用哪个 LSP languageId。认不出(后缀没表,或这个 spec 根本不认领这个 id)回 null。 */
export function languageIdFor(spec: LspServerSpec, filePath: string): string | null {
  const id = EXT_LANGUAGE_ID[extname(filePath)]
  if (!id) return null
  return spec.languages.includes(id) ? id : null
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ root 判定(§5)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `dir` 里有没有这个标记。
 *
 * ⚠️ **带 `*` / `?` 的标记要走 readdir,`existsSync('a/*.csproj')` 永远是 false。**
 *    2026-10-21 踩到:`known.ts` 给 C# 写的是 `*.csproj`、Haskell 是 `*.cabal`、
 *    OCaml 是 `*.opam` —— 这些语言**就是**靠一个名字不固定的文件标识工程根的,
 *    没有别的写法。按字面去 `existsSync` 的下场不是报错,是这几条标记**静默失效**,
 *    于是 root 一路退到 `.git`(monorepo 里就是整个仓库根),而 server 会老老实实
 *    地去索引几万个无关文件 —— 表现是"第一次跳转要等很久",没有任何一句话解释。
 *
 * 不含通配符的那一路仍然走 `existsSync`:它是绝大多数情况,没必要为了统一写法
 * 让每一层目录都多一次 readdir。
 */
export function hasMarker(dir: string, marker: string): boolean {
  if (!marker.includes('*') && !marker.includes('?')) return existsSync(join(dir, marker))
  try {
    const re = globToRegExp(marker)
    return readdirSync(dir).some((name) => re.test(name))
  } catch {
    // 读不动这一层(权限 / 竞态里被删了)就当没有标记,继续往上走。
    return false
  }
}

/**
 * 从 absFilePath 所在目录往上走,找 spec.rootMarkers 里任意一个文件,第一个命中的
 * 目录就是 root。走到 projectRoot(含)为止,**绝不越过 projectRoot 往上走**——
 * 否则会把用户主目录甚至文件系统根上的某个同名文件误认成 root,范围完全失控。
 *
 * 一个都没命中回 null —— §5.1 实测过,这是生成式项目(xcodegen/CMake/Bazel)的常态,
 * 不是异常,调用方(pool.ts)要把它当成"判不出 root"的正常分支处理(对应 LspProblem
 * 里的 'no-root'),不是当成 bug 记日志。
 */
export async function findRoot(spec: LspServerSpec, absFilePath: string, projectRoot: string): Promise<string | null> {
  if (spec.rootMarkers.length === 0) return null

  const root = resolvePath(projectRoot)
  let dir = resolvePath(dirname(absFilePath))

  // 安全阀:正常的目录树深度不会无限;防止 projectRoot 传了个和 absFilePath 不相关的
  // 路径(比如拼错了)导致往上走到文件系统根都碰不到 projectRoot,从而死循环。
  for (let guard = 0; guard < 1024; guard++) {
    for (const marker of spec.rootMarkers) {
      if (hasMarker(dir, marker)) return dir
    }
    if (dir === root) return null
    const parent = dirname(dir)
    if (parent === dir) return null // 到文件系统根了,还没见到 projectRoot,放弃
    dir = parent
  }
  return null
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑦ 四档发现链(§3.3)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 第 4 档「平台特例」钩子表。
 *
 * 为什么按 id 查一张私有表,而不是在 `LspServerSpec` 里加一个 `resolve` 字段:
 *
 * ① `shared/lsp.ts` 不让改,而且就算能改也不该改 —— spec 要能整个 `JSON.stringify`
 *    发给渲染层画设置页那张表,函数没法序列化,硬塞一个字段只会在跨 IPC 的那一刻报错。
 * ② 目前这张表只有一个用户(sourcekit 的 `xcrun -f sourcekit-lsp`,它在 Xcode 的
 *    工具链目录里,不在 PATH,前三档必然落空),没必要为一个用户设计通用扩展点。
 * ③ 这和方案 §3.3 原文"条目里可以写一个 resolve 钩子"等价,只是钩子的落点挪到了
 *    catalog.ts 内部 —— spec 对象本身仍然是能跨 IPC 传的纯数据。
 *
 * 每个钩子自己负责"找不到就回 null,不抛" —— resolveCommand 不替它兜底任何异常。
 */
const PLATFORM_HOOKS: Record<string, () => Promise<string | null>> = {
  sourcekit: () => resolveViaXcrun('sourcekit-lsp'),
}

/** `xcrun -f <tool>` 把工具名解析成绝对路径。查不到(没装 Xcode / 没这个工具)统一回 null。 */
async function resolveViaXcrun(tool: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('xcrun', ['-f', tool])
    const path = stdout.trim()
    return path && existsSync(path) ? path : null
  } catch {
    // xcrun 本身不存在(非 mac / 没装 Xcode)或 `-f` 查不到这个工具,都归一成"没装",
    // 不往上抛 —— 这一档本来就是"碰运气"的最后一档,失败是预期分支。
    return null
  }
}

/**
 * managed 档那条路径只是个**稳定入口**,真正要执行的是它指向的那个文件 —— 所以
 * 这里解一次软链,让 `argv[0]` 落在解包出来的真实目录里。
 *
 * ⚠️ 这不是洁癖,是 **macOS 上的一个真 bug 修复**(2026-10-22 在那台 mac 上量到的):
 *
 *   很多 server 要靠"我自己在哪"去找同目录/上级目录的伴随文件 ——
 *   lua-language-server 要 `<exe 同级>/main.lua` 和 `../script/`,clangd 要 `../lib/clang/`。
 *   它们推断自己位置的办法**两个平台不一样**:
 *     · Linux  读 `/proc/self/exe` —— 内核给的是**解过软链**的真实路径,所以是对的
 *     · macOS  没有 `/proc`,退回用 `argv[0]` 的目录
 *   于是同一份安装产物,Linux 上绿得好好的,mac 上 88ms 就死,报的是
 *   「`<...>/lsp/lua/bin/main.lua`: No such file or directory」——
 *   因为 `<dir>/bin/` 里只有我们建的那一条孤零零的软链,伴随文件都在 `pkg-tmp/pkg/bin/`。
 *
 * 所以**别把这行改回 `managedPath`**,也别想着"在 `<dir>/bin/` 里把同级文件也链一遍"
 * —— lua 的依赖不止 `bin/` 一层(还有 `../script/`),链不完。让 argv[0] 进到真实的
 * 包目录里,所有相对路径才一次性全对,而且不用去赌每个 server 用的是哪种自我定位法。
 *
 * `realpathSync` 对不是软链的路径是幂等的,所以 npm 档(链进 `node_modules/.bin/`)
 * 和将来别的档走这儿都安全。
 */
function realBin(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    // 纯粹的保险丝:`existsSync` 和这里之间链被删了(别的进程在重装)。
    //
    // ⚠️ 别指望靠这条分支处理"managed 是条断链" —— 那种情况**根本走不到这儿**:
    //    上面那道 `existsSync` 是跟着软链走的,断链它就回 false,于是整条 managed 档
    //    直接落空、掉到 project/global 去。那是改这个函数之前就有的行为,不是这次引入的。
    //    代价是:自己装的那个坏了之后,会**静默**改用全局那个,设置页上只看到 from 变了。
    //    真要让它吵起来,得去改上面那道闸(用 lstat 判"链在不在"而不是"目标在不在"),
    //    那是另一个决定,不在这次修复的范围里。
    return p
  }
}

/**
 * 四档发现链(§3.3),把 `spec.command.argv[0]` 解析成绝对路径,顺序固定、
 * 前面命中就不往后找:
 *
 *   1 managed —— `<userDataDir>/lsp/<id>/bin/<cmd>`(§4 装的产物)
 *   2 project —— `<root>/node_modules/.bin/<cmd>`
 *   3 global  —— `bin-path.ts` 的 `resolveTool`(PATH + Homebrew 两个前缀)
 *   4 platform —— `PLATFORM_HOOKS` 按 id 查到的钩子
 *
 * 四档都没命中回 null —— 这是"没装"的正常表达,不是错误,调用方要把它画成
 * 设置页里"没装"的那一行,而不是报个异常。
 *
 * 只验"在不在"不验"x 权限位"(同 `bin-path.ts` 里 `resolveTool` 的取舍:`existsSync`
 * 已经比 `which` 更可靠,再深究执行权限留给真 spawn 失败时的 `spawn-failed` problem
 * 去报告,这里没必要重复判断一遍)。
 */
export async function resolveCommand(
  spec: LspServerSpec,
  opts: { userDataDir: string; root: string }
): Promise<{ argv: string[]; from: LspResolvedFrom } | null> {
  const cmd = spec.command.argv[0]
  if (!cmd) return null
  const rest = spec.command.argv.slice(1)

  const managedPath = join(opts.userDataDir, 'lsp', spec.id, 'bin', cmd)
  if (existsSync(managedPath)) return { argv: [realBin(managedPath), ...rest], from: 'managed' }

  const projectPath = join(opts.root, 'node_modules', '.bin', cmd)
  if (existsSync(projectPath)) return { argv: [projectPath, ...rest], from: 'project' }

  const globalPath = resolveTool(cmd)
  if (globalPath) return { argv: [globalPath, ...rest], from: 'global' }

  const hook = PLATFORM_HOOKS[spec.id]
  if (hook) {
    const platformPath = await hook()
    if (platformPath) return { argv: [platformPath, ...rest], from: 'platform' }
  }

  return null
}
