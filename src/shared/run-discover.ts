// 从项目里的构建文件解析出「可以点一下就跑的命令」—— 纯文本 in / 数组 out。
//
// 这个模块**只吃字符串**:哪些文件、下潜几层、mtime 缓存全在 main/run-store.ts。分家的理由
// 很实际 —— 这样单测可以直接拿一份**真实的 Makefile 文本**当 fixture,不用 mkdtemp、不用桩 fs,
// 而那份 fixture(functree 的 Makefile)恰好把四个经典误伤点占全了:
//   · `SHELL := /bin/bash`          裸 /^(\S+):/ 会把它当成一个叫 SHELL 的目标
//   · `.PHONY: deploy deploy-dev …` 会冒出一颗叫 .PHONY 的按钮
//   · `\t@grep -E '^## ' $(MAKEFILE_LIST)`  配方行里也有冒号
//   · `## deploy    : 部署线上机…`  说明写在**前置行**,而且冒号前的空格数不一致
//
// ⚠️ 零依赖(不 import React、不碰 window、不碰 fs)—— 它要能在 main / renderer / 单测三处
// 原样跑。同 src/shared/task-sources.ts 的纪律。
//
// ## 故意不支持(别当 bug 修,修它们要引进一整套 make 语义)
//  ① `include` 不递归 —— 要递归就得先解 $(MAKEFILE_LIST) 和通配,那是个无底洞;
//  ② 不做变量展开 —— 含 `$` 的目标一律丢(`$(BIN)/x:` 展开不出来,列出来也点不动);
//  ③ 不认 `.RECIPEPREFIX`(改过配方前缀的 Makefile,配方行认不出来);
//  ④ 模式规则 / 后缀规则(`%.o: %.c`、`.c.o:`)—— 那不是给人点的;
//  ⑤ `ifeq` 块内的目标**无条件收**(不求值条件)。代价是可能多出几个当前配置跑不了的目标 ——
//     比"少一个用户天天点的目标"轻得多;
//  ⑥ 递归 make(`$(MAKE) -C sub`)不追。

// ── 形状 ──────────────────────────────────────────────────────────────────────

/**
 * 命令的出处。排序权重在 run-commands.ts 的 SOURCE_RANK 里。
 *
 * `custom` 不是从盘上认出来的(用户自己加的),但它和那四种共用同一套 id 与排序 —— 分成
 * 两个类型只会让每个用到 id 的地方都写一次「或者是自定义的」。
 */
export type RunSource = 'make' | 'just' | 'npm' | 'sh' | 'custom'

/** 从盘上认出来的一条命令。用户配置(改名/钉住/隐藏)不在这里,合并在 run-commands.ts。 */
export interface DiscoveredCommand {
  /** 稳定 id,见 makeCommandId。 */
  id: string
  source: RunSource
  /** 目标名 / script 名 / 脚本文件名。 */
  name: string
  /** 相对项目根的工作目录;项目根本身是 ''。functree 的 serve:dev 在 'frontend'。 */
  cwdRel: string
  /** 真正要交给 shell 的那一条(`make deploy-dev` / `npm run serve:dev` / `./dev.sh`)。 */
  exec: string
  /** 配方首行 / script 的值。分类的兜底证据(名字沉默时读它),也进 tooltip。 */
  body: string
  /** 作者写的说明(Makefile 的 `##`、justfile 的 `#`、脚本头部注释)。没有就是 ''。 */
  doc: string
}

// ── 扫盘的口径 ────────────────────────────────────────────────────────────────
//
// 这五条**必须**本机和远程共用一份。它们不是性能旋钮,是「这个项目有哪些按钮」的定义:
// 各写一份的话,同一个项目搬进 VM 之后工具条会**悄悄少几个按钮**,而屏幕上和「这个项目
// 本来就只有这几条」完全一样。放在 shared 而不是 main:远程那条路(run-remote.ts)扫的是
// 另一台机器的盘,和本机扫盘唯一该共享的就是口径。

/** package.json 往下找几层。0 = 只有项目根。functree 的 frontend/ 在第 1 层。 */
export const SCAN_MAX_DEPTH = 2

/** 一个 Makefile 读多少算多少的上限(1MB),超了当它不是给人看的。 */
export const SCAN_MAX_FILE_BYTES = 1024 * 1024

/** 一眼就不用进去的目录。不是穷举,是把"必然很大且必然没有用户命令"的挡在外面。 */
export const SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'coverage',
  'target',
  'vendor',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'tmp',
  '.idea',
  '.vscode'
])

/** Makefile 的三个惯用名。**一个项目只认第一个命中的**(顺序即优先级)。 */
export const MAKEFILE_NAMES = ['Makefile', 'makefile', 'GNUmakefile'] as const
/** justfile 的三个惯用名,同上。 */
export const JUSTFILE_NAMES = ['justfile', 'Justfile', '.justfile'] as const

/** 太长的名字不是给人点的按钮,是某种生成物。 */
const MAX_NAME_LEN = 60

// ── 稳定 id ───────────────────────────────────────────────────────────────────
//
// `${source}:${cwdRel}:${name}` —— 配置文件靠它长期指代同一条命令。
//
// **不是下标**:Makefile 改一次顺序,钉住/改名/排序就全错位了 —— 那正是要防的。
// **不是命令正文的 hash**:`deploy.sh backend dev` 加个 `--fast`,id 就变,用户改过的名字
//   当场作废。**内容会变,名字不会**。
// **必须带 cwdRel**:functree 的根 Makefile 有 `build`,`frontend/package.json` 也有 `build`。

/**
 * 拼一条命令的 id。**任何地方都不许手拼**,否则 name 里自带的冒号(`serve:dev`)迟早切错。
 *
 * `cwdRel` 里的冒号会被换成 `_` —— 路径里带冒号本身就是病态情况,而放它进来会让 parse 切错段。
 */
export function makeCommandId(source: RunSource, cwdRel: string, name: string): string {
  return `${source}:${cwdRel.replace(/:/g, '_')}:${name}`
}

/** id → 三段。用两次 indexOf 切,**第三段整个当 name**(`npm:frontend:serve:dev` 的 name 是
 *  `serve:dev`)。认不出来给 null —— 手改过配置文件的脏 id 不该把整张表带崩。 */
export function parseCommandId(id: string): { source: RunSource; cwdRel: string; name: string } | null {
  const a = id.indexOf(':')
  if (a <= 0) return null
  const b = id.indexOf(':', a + 1)
  if (b < a + 1) return null
  const source = id.slice(0, a)
  if (source !== 'make' && source !== 'just' && source !== 'npm' && source !== 'sh' && source !== 'custom') return null
  const name = id.slice(b + 1)
  if (!name) return null
  return { source, cwdRel: id.slice(a + 1, b), name }
}

// ── 公用的小工具 ──────────────────────────────────────────────────────────────

/**
 * 把行尾 `\` 的续行并成一行。**必须在一切判断之前做** —— 否则
 * `deploy: build \` + `      extra` 的第二行会被当成一条独立的规则行。
 */
function joinContinuations(text: string): string[] {
  const out: string[] = []
  let buf = ''
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.endsWith('\\')) {
      buf += `${line.slice(0, -1)} `
      continue
    }
    out.push(buf + line)
    buf = ''
  }
  if (buf) out.push(buf)
  return out
}

/**
 * 把作者写的说明里的目标名剥掉。
 *
 * 两种约定都收:`## deploy    : 部署线上机…`(前置行,名字 + 冒号 + 正文)和
 * `## 显示可用目标`(整条就是正文)。名字对不上的当整条正文 —— 那多半是作者在写一句普通的话。
 *
 * 名字那一段只认 ASCII 词字符,所以「部署到 A:B 机器」这种正文里带冒号的不会被误切
 * (`\w` 不含中文,第一步就匹配不上)。
 */
function stripDocName(doc: string, name: string): string {
  const m = /^([\w.:/-]+?)\s*:\s*(.+)$/.exec(doc)
  if (m && m[1] === name) return m[2].trim()
  return doc
}

/** 配方首行 → 分类用的证据。去掉 make 的 `@`(静默)/`-`(忽略错误)/`+`(总是执行)前缀。 */
function recipeBody(line: string): string {
  return line.replace(/^\t+/, '').replace(/^[@\-+]+/, '').trim()
}

// ── Makefile ──────────────────────────────────────────────────────────────────

/** 变量赋值:`X = 1` / `X := 1` / `X ::= 1` / `X ?= 1` / `X += 1` / `X != date`,含 export/override。 */
const MAKE_ASSIGN = /^\s*(?:export\s+|override\s+)?[A-Za-z_][\w.]*\s*(?::{0,2}|\?|\+|!)=/
/**
 * 指令行。`define` 单独在下面开块,这里只用来跳过。
 *
 * 收尾用 `(?=\s|$)` 而不是 `\b`:`\b` 在 `include-all:` 的 `e|-` 之间是成立的,于是一个叫
 * `include-all` 的正经目标会被当成 include 指令丢掉。
 */
const MAKE_DIRECTIVE =
  /^\s*(?:[-s]?include|ifeq|ifneq|ifdef|ifndef|else|endif|endef|export|unexport|vpath|undefine)(?=\s|$)/
/**
 * 规则行。首字符排除 `\t`(配方)、`#`(注释)、`=`(畸形);整段排除 `#` 与 `=`,所以
 * 上面那条赋值检查漏掉的形态也进不来。`::?(?!=)` 认单/双冒号但拒 `:=`。
 */
const MAKE_RULE = /^([^\t#=][^#=]*?)\s*::?(?!=)\s*(.*)$/

/** 一个 target 名能不能当按钮。`phony` 里的豁免"看着像文件"这两条 —— `.PHONY` 就是作者在说
 *  "这些是动作不是文件",那是比我们的启发式强得多的信号。 */
function usableTarget(name: string, phony: ReadonlySet<string>): boolean {
  if (!name || name.length > MAX_NAME_LEN) return false
  if (name.startsWith('.')) return false // .PHONY / .DEFAULT_GOAL / .SUFFIXES —— 全是给 make 看的
  if (name.includes('%')) return false // 模式规则
  if (name.includes('$')) return false // 未展开的变量,点了也跑不动
  if (phony.has(name)) return true
  if (name.includes('/')) return false // dist/app —— 文件目标
  if (/\.[A-Za-z0-9]{1,5}$/.test(name)) return false // main.o / app.jar —— 文件目标
  return true
}

/** 从所有 `.PHONY:` 行里收集"作者声明为动作"的目标名。 */
function phonyTargets(lines: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const line of lines) {
    if (line.startsWith('\t')) continue
    const m = /^\.PHONY\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    for (const t of m[1].split(/\s+/)) if (t) out.add(t)
  }
  return out
}

/** 解析一份 Makefile 的文本。永不抛;认不出来就是空数组。 */
export function parseMakefile(text: string, cwdRel = ''): DiscoveredCommand[] {
  const lines = joinContinuations(text)
  const phony = phonyTargets(lines)
  const out: DiscoveredCommand[] = []
  const seen = new Set<string>()
  /** 紧邻上一行的 `##` 说明。中间隔一个空行就作废 —— 隔着空行的注释是在说别的事。 */
  let pendingDoc = ''
  /** 刚发出的那条规则的目标们,等它们的配方首行来填 body。 */
  let awaitingBody: DiscoveredCommand[] = []
  let inDefine = false

  for (const line of lines) {
    // ① 配方行 —— make 的硬约定:TAB 开头就是配方,里面的冒号一概不是规则。
    if (line.startsWith('\t')) {
      if (awaitingBody.length > 0) {
        const body = recipeBody(line)
        if (body) {
          for (const c of awaitingBody) c.body = body
          awaitingBody = []
        }
      }
      continue
    }

    // 走到这儿说明配方段结束了。
    awaitingBody = []

    // ② define … endef:块里什么都可能有,整块跳过。
    if (inDefine) {
      if (/^\s*endef\b/.test(line)) inDefine = false
      continue
    }
    if (/^\s*define\b/.test(line)) {
      inDefine = true
      pendingDoc = ''
      continue
    }

    // ③ 说明行。只有 `##` 算(单个 `#` 是普通注释,收进来会把满屏的分隔线当成按钮名)。
    const doc = /^##\s?(.*)$/.exec(line)
    if (doc) {
      pendingDoc = doc[1].trim()
      continue
    }
    if (line.startsWith('#') || line.trim() === '') {
      pendingDoc = ''
      continue
    }

    // ④ 指令与变量赋值。`SHELL := /bin/bash` 死在这一条上。
    if (MAKE_DIRECTIVE.test(line) || MAKE_ASSIGN.test(line)) {
      pendingDoc = ''
      continue
    }

    // ⑤ 规则行。
    const m = MAKE_RULE.exec(line)
    if (!m) {
      pendingDoc = ''
      continue
    }
    const docForRule = pendingDoc
    pendingDoc = ''
    // 静态模式规则 `objs: %.o: %.c` —— 第一个冒号前就是目标,后面整段是依赖,天然正确。
    for (const name of m[1].trim().split(/\s+/)) {
      if (!usableTarget(name, phony)) continue
      const id = makeCommandId('make', cwdRel, name)
      if (seen.has(id)) continue // `a:: x` / `a:: y` 双冒号同名,合成一条
      seen.add(id)
      const cmd: DiscoveredCommand = {
        id,
        source: 'make',
        name,
        cwdRel,
        exec: `make ${name}`,
        body: '',
        doc: docForRule ? stripDocName(docForRule, name) : ''
      }
      out.push(cmd)
      awaitingBody.push(cmd)
    }
  }
  return out
}

// ── package.json ──────────────────────────────────────────────────────────────

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

/**
 * 这个包该用哪个包管理器跑。**不看这个的话 pnpm workspace 项目跑出来全是错的**(`npm run`
 * 在 workspace 根目录多半直接失败)。`packageManager` 字段优先,没有就看锁文件。
 *
 * `lockNames` 是**同目录**下存在的文件名(run-store 传进来),顺序无关。
 */
export function detectPackageManager(pkgText: string, lockNames: readonly string[]): PackageManager {
  const declared = /"packageManager"\s*:\s*"([a-z]+)@/.exec(pkgText)?.[1]
  if (declared === 'pnpm' || declared === 'yarn' || declared === 'bun' || declared === 'npm') return declared
  if (lockNames.includes('pnpm-lock.yaml')) return 'pnpm'
  if (lockNames.includes('bun.lockb') || lockNames.includes('bun.lock')) return 'bun'
  if (lockNames.includes('yarn.lock')) return 'yarn'
  return 'npm'
}

function runScript(pm: PackageManager, name: string): string {
  // yarn 的 `run` 可省(yarn 1 与 berry 都认 `yarn <script>`),其余三个都要 `run`。
  return pm === 'yarn' ? `yarn ${name}` : `${pm} run ${name}`
}

/**
 * npm 的生命周期脚本 —— 它们由 `install` / `publish` 自己触发,当按钮点毫无意义
 * (点 `postinstall` 不等于装依赖)。这批**无条件丢**,不管有没有同名主脚本。
 */
const LIFECYCLE = new Set([
  'install',
  'preinstall',
  'postinstall',
  'prepare',
  'prepublish',
  'prepublishOnly',
  'postpublish',
  'prepack',
  'postpack',
  'preversion',
  'version',
  'postversion'
])

/**
 * 解析一份 package.json 的文本。永不抛(坏 JSON → 空数组)。
 *
 * 只过滤三类,**别再多过滤** —— "新写的脚本能自动冒出来"正是用户选自动解析而不是手填配置的
 * 唯一理由:
 *   · 生命周期脚本(上面那张表);
 *   · `pre<x>` / `post<x>` 且同名 `<x>` 确实存在 —— 那是钩子,点了会被主命令再跑一遍;
 *     孤儿的(比如只有 `prebuild` 没有 `build`)保留,它多半就是作者当命令在用;
 *   · `_` 开头(社区约定的私有)与空串。
 */
export function parsePackageScripts(pkgText: string, cwdRel: string, pm: PackageManager): DiscoveredCommand[] {
  let scripts: Record<string, unknown>
  try {
    const raw = JSON.parse(pkgText) as { scripts?: unknown }
    if (!raw || typeof raw !== 'object' || !raw.scripts || typeof raw.scripts !== 'object') return []
    scripts = raw.scripts as Record<string, unknown>
  } catch {
    return []
  }
  const names = Object.keys(scripts).filter((n) => typeof scripts[n] === 'string')
  const present = new Set(names)
  const out: DiscoveredCommand[] = []
  for (const name of names) {
    const body = (scripts[name] as string).trim()
    if (!body || name.startsWith('_') || name.length > MAX_NAME_LEN) continue
    if (LIFECYCLE.has(name)) continue
    const hook = /^(pre|post)(.+)$/.exec(name)
    if (hook && present.has(hook[2])) continue
    out.push({
      id: makeCommandId('npm', cwdRel, name),
      source: 'npm',
      name,
      cwdRel,
      exec: runScript(pm, name),
      body,
      doc: '' // package.json 没有说明的位置 —— 中文名交给 run-labels 的词表那一级
    })
  }
  return out
}

// ── justfile ──────────────────────────────────────────────────────────────────

/** just 的赋值:`x := "y"`(它没有 make 那几种变体)。 */
const JUST_ASSIGN = /^[A-Za-z_][\w-]*\s*:=/
const JUST_DIRECTIVE = /^\s*(?:set|alias|export|import|mod)\b/
/** 配方行:`name:` / `@name:` / `name dep1 dep2:`(依赖在冒号**后**,参数在冒号**前**)。 */
const JUST_RULE = /^@?([A-Za-z_][\w-]*)([^:=]*):(?!=)/

/**
 * 解析一份 justfile。语法比 Makefile 简单一个数量级:顶格 = 配方名,缩进 = 配方体,`#` 是注释。
 *
 * **带参数的配方直接丢**(`deploy target:`)—— 不给参数点下去必然报错,一颗注定失败的按钮
 * 比没有这颗按钮更糟。
 */
export function parseJustfile(text: string, cwdRel = ''): DiscoveredCommand[] {
  const lines = joinContinuations(text)
  const out: DiscoveredCommand[] = []
  const seen = new Set<string>()
  let pendingDoc = ''
  let awaitingBody: DiscoveredCommand | null = null

  for (const line of lines) {
    if (/^\s/.test(line)) {
      // 缩进 = 配方体(just 不要求 TAB)。
      if (awaitingBody && !awaitingBody.body) {
        const body = line.trim().replace(/^[@-]+/, '').trim()
        if (body && !body.startsWith('#')) awaitingBody.body = body
      }
      continue
    }
    awaitingBody = null
    if (line.trim() === '') {
      pendingDoc = ''
      continue
    }
    if (line.startsWith('#')) {
      // just 只有单个 `#`,所以这里不能像 Makefile 那样只认 `##`。整行分隔线(`###…`)剔掉。
      const body = line.replace(/^#+/, '').trim()
      pendingDoc = /^[-=*_#]{3,}$/.test(body) ? '' : body
      continue
    }
    if (line.startsWith('[')) continue // [private] / [group('x')] 之类的属性,不清 pendingDoc
    if (JUST_ASSIGN.test(line) || JUST_DIRECTIVE.test(line)) {
      pendingDoc = ''
      continue
    }
    const m = JUST_RULE.exec(line)
    if (!m) {
      pendingDoc = ''
      continue
    }
    const docForRule = pendingDoc
    pendingDoc = ''
    if (m[2].trim() !== '') continue // 冒号前还有东西 = 带参数,见上面的说明
    const name = m[1]
    const id = makeCommandId('just', cwdRel, name)
    if (seen.has(id)) continue
    seen.add(id)
    const cmd: DiscoveredCommand = {
      id,
      source: 'just',
      name,
      cwdRel,
      exec: `just ${name}`,
      body: '',
      doc: docForRule ? stripDocName(docForRule, name) : ''
    }
    out.push(cmd)
    awaitingBody = cmd
  }
  return out
}

// ── 项目根的可执行 *.sh ───────────────────────────────────────────────────────

/**
 * 项目根那几个 `./dev.sh` 式的脚本。**不下潜** —— functree 的 `scripts/` 里 13 个 .sh
 * 全是 Makefile 目标的实现,列出来是把同一件事说两遍。
 *
 * `head` 是文件开头几行;从 shebang 之后的第一段 `#` 注释里取说明(空注释行、`#!/…`、
 * 以及 `set -e` 之后的都不算)。
 */
export function parseShScripts(files: readonly { name: string; head: string }[], cwdRel = ''): DiscoveredCommand[] {
  const out: DiscoveredCommand[] = []
  for (const f of files) {
    if (!f.name.endsWith('.sh') || f.name.length > MAX_NAME_LEN) continue
    out.push({
      id: makeCommandId('sh', cwdRel, f.name),
      source: 'sh',
      name: f.name.replace(/\.sh$/, ''),
      cwdRel,
      exec: `./${f.name}`,
      body: '',
      doc: shDoc(f.head)
    })
  }
  return out
}

function shDoc(head: string): string {
  for (const raw of head.split('\n').slice(0, 10)) {
    const line = raw.trim()
    if (!line || line.startsWith('#!')) continue
    if (!line.startsWith('#')) return '' // 注释段结束了还没找到说明
    const body = line.replace(/^#+/, '').trim()
    if (!body || /^[-=*_#]{3,}$/.test(body)) continue
    return body
  }
  return ''
}
