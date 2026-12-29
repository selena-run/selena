#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// 把 `codex app-server generate-ts --experimental` 的输出收成一个文件:
//   src/main/harness/codex/codex-protocol.gen.ts
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么不整份进仓库(多引擎 P1b-0,2026-12-22):0.179.0 一份 844 个文件、3.5MB,驱动用得到的
// (下面 ROOTS 的传递闭包)不到一半。整份进来 typecheck 要多扫几百个文件,diff 也没法看。
//
// 怎么收:从 ROOTS 出发沿 `import type` 走传递闭包,每个文件去掉文件头注释和 import 行,剩下的
// `export type X = …` 依次拼起来。generate-ts 的根目录(协议 v1)和 v2/ 有同名类型
// (ExecPolicyAmendment 等):v2 的保留原名,根目录那份改名 `V1<名字>`,引用它的地方跟着改(只改字符串字面量之外)。
//
// 用法:
//   node scripts/gen-codex-protocol.mjs --codex <codex 可执行文件>      # 现跑 generate-ts,版本取 `codex --version`
//   node scripts/gen-codex-protocol.mjs --from <generate-ts 输出目录> --version 0.179.0
//   加 --check:只比对,不写;产物和仓库里的不一致就退出码 1。
//
// 升级 codex 时重跑这一条,diff 就是协议的变化;ROOTS 不够用了往里加。

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const OUT = join(REPO, 'src/main/harness/codex/codex-protocol.gen.ts')

/** 驱动直接用到的类型(相对 generate-ts 输出目录,不带 .ts)。 */
export const ROOTS = [
  'ServerNotification',
  'ServerRequest',
  'InitializeParams',
  'InitializeResponse',
  ...[
    'ThreadStart',
    'ThreadResume',
    'ThreadFork',
    'ThreadList',
    'ThreadRead',
    'ThreadTurnsList',
    'ThreadItemsList',
    'ThreadArchive',
    'ThreadDelete',
    'ThreadRevert',
    'ThreadCompactStart',
    'TurnStart',
    'TurnSteer',
    'TurnInterrupt',
    'ModelList',
    'GetAccount',
    'GetAccountRateLimits',
    'CommandExecutionRequestApproval',
    'FileChangeRequestApproval',
    'PermissionsRequestApproval',
    'ToolRequestUserInput',
    'ReviewStart',
    'ThreadGoalSet',
    'ThreadGoalGet',
    'ThreadGoalClear',
    'ThreadSettingsUpdate',
    'ThreadBackgroundTerminalsList',
    'ThreadBackgroundTerminalsTerminate',
    'SkillsList'
  ].flatMap((n) => [`v2/${n}Params`, `v2/${n}Response`])
]

const IMPORT_RE = /^import type \{ ([A-Za-z0-9_]+) \} from "(\.{1,2}\/[^"]+)";$/
const STRING_RE = /("(?:[^"\\]|\\.)*")/

/**
 * @param {Map<string, string>} files  相对路径(posix,带 .ts)→ 内容
 * @param {readonly string[]} roots
 * @param {string} version
 * @returns {string}
 */
export function bundleProtocol(files, roots, version) {
  // 1. 闭包 + 每个文件的 import 表。
  /** @type {Map<string, { body: string, imports: Map<string, string> }>} */
  const parsed = new Map()
  const stack = roots.map((r) => {
    const p = `${r}.ts`
    if (!files.has(p)) throw new Error(`ROOTS 里的 ${r} 在 generate-ts 输出里不存在(协议改名了?)`)
    return p
  })
  while (stack.length) {
    const p = /** @type {string} */ (stack.pop())
    if (parsed.has(p)) continue
    const src = files.get(p)
    if (src === undefined) throw new Error(`缺文件 ${p}`)
    const imports = new Map()
    const body = []
    for (const line of src.split('\n')) {
      if (line.startsWith('import ')) {
        const m = IMPORT_RE.exec(line)
        if (!m) throw new Error(`${p}: 认不得的 import 形状:${line}`)
        const target = posix.normalize(posix.join(posix.dirname(p), m[2])) + '.ts'
        imports.set(m[1], target)
        stack.push(target)
        continue
      }
      if (body.length === 0 && (line.startsWith('//') || line.trim() === '')) continue
      body.push(line)
    }
    const own = posix.basename(p, '.ts')
    if (!new RegExp(`^export type ${own}\\b`, 'm').test(body.join('\n'))) throw new Error(`${p}: 没有 export type ${own}`)
    parsed.set(p, { body: body.join('\n').trimEnd(), imports })
  }

  // 2. 起名:同名时 v2 的留原名,其余加 V1 前缀。
  /** @type {Map<string, string[]>} */
  const byBase = new Map()
  for (const p of parsed.keys()) {
    const b = posix.basename(p, '.ts')
    byBase.set(b, [...(byBase.get(b) ?? []), p])
  }
  /** @type {Map<string, string>} */
  const nameOf = new Map()
  for (const [b, ps] of byBase) {
    if (ps.length === 1) {
      nameOf.set(ps[0], b)
      continue
    }
    const v2 = ps.filter((p) => p.startsWith('v2/'))
    if (v2.length !== 1 || ps.length !== 2) throw new Error(`同名类型 ${b} 有 ${ps.join(', ')},不知道怎么分`)
    for (const p of ps) nameOf.set(p, p.startsWith('v2/') ? b : `V1${b}`)
  }

  // 3. 改名(只改字符串字面量之外)并按路径排序拼起来 —— 排序让 diff 稳定。
  const chunks = []
  for (const p of [...parsed.keys()].sort()) {
    const { body, imports } = /** @type {{ body: string, imports: Map<string, string> }} */ (parsed.get(p))
    /** @type {Map<string, string>} */
    const renames = new Map()
    const own = posix.basename(p, '.ts')
    if (nameOf.get(p) !== own) renames.set(own, /** @type {string} */ (nameOf.get(p)))
    for (const [local, target] of imports) {
      const n = /** @type {string} */ (nameOf.get(target))
      if (n !== local) renames.set(local, n)
    }
    let out = body
    if (renames.size > 0) {
      const re = new RegExp(`\\b(${[...renames.keys()].join('|')})\\b`, 'g')
      out = body
        .split(STRING_RE)
        .map((part, i) => (i % 2 === 1 ? part : part.replace(re, (w) => /** @type {string} */ (renames.get(w)))))
        .join('')
    }
    chunks.push(`// ${p}\n${out}`)
  }

  return [
    '// GENERATED by scripts/gen-codex-protocol.mjs — DO NOT EDIT BY HAND.',
    `// 来源:codex-cli ${version} 的 \`codex app-server generate-ts --experimental\`(ts-rs),只收 ROOTS 的传递闭包。`,
    '// 升级 codex 后重跑脚本;运行时的版本容错见 R3(方案稿 设计文档 §4.5)。',
    '// 行数跟着 ROOTS 的闭包走,拆不了也不该手拆。',
    '/* eslint-disable max-lines */',
    '',
    `export const CODEX_PROTOCOL_VERSION = '${version}'`,
    '',
    chunks.join('\n\n'),
    ''
  ].join('\n')
}

/** @param {string} dir */
function readTree(dir) {
  /** @type {Map<string, string>} */
  const files = new Map()
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (name.endsWith('.ts')) files.set(relative(dir, full).split(sep).join('/'), readFileSync(full, 'utf8'))
    }
  }
  walk(dir)
  return files
}

function main() {
  const args = process.argv.slice(2)
  const opt = (k) => {
    const i = args.indexOf(k)
    return i === -1 ? undefined : args[i + 1]
  }
  const check = args.includes('--check')
  const codex = opt('--codex')
  let from = opt('--from')
  let version = opt('--version')
  let tmp
  try {
    if (codex) {
      const v = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim()
      const m = /(\d+\.\d+\.\d+\S*)$/.exec(v)
      if (!m) throw new Error(`认不得 codex --version 的输出:${v}`)
      version = m[1]
      tmp = mkdtempSync(join(tmpdir(), 'codex-proto-'))
      execFileSync(codex, ['app-server', 'generate-ts', '--experimental', '--out', tmp], { stdio: 'inherit' })
      from = tmp
    }
    if (!from || !version) {
      console.error('用法:--codex <bin> | --from <dir> --version <x.y.z>  [--check]')
      process.exit(2)
    }
    const text = bundleProtocol(readTree(from), ROOTS, version)
    if (check) {
      const cur = existsSync(OUT) ? readFileSync(OUT, 'utf8') : ''
      if (cur !== text) {
        console.error(`${relative(REPO, OUT)} 和 codex ${version} 的 generate-ts 不一致,重跑脚本`)
        process.exit(1)
      }
      console.log(`${relative(REPO, OUT)} 是最新的(codex ${version})`)
      return
    }
    writeFileSync(OUT, text)
    console.log(`写了 ${relative(REPO, OUT)}(codex ${version},${text.length} 字)`)
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
