// 插件边界(设计文档 §4.1 / Q4):三条 import 规矩。
//
//   B1 插件代码(plugins/<组>/<id>/**、plugins/lib/**)只能 import:
//        自己目录里的文件、src/plugin-api、src/shared、node 内置、插件自带的 npm 包;
//        本地组(public 以外的)另外还能用 plugins/lib(public 组不行:随仓库发布的插件不能依赖只在本地的代码)。
//      不许碰 src/main、src/renderer、src/preload,也不许 import 'electron' —— 插件跑在
//      utilityProcess 里,Selena 的能力只经 ctx 进来;一旦直接 import 了主进程模块,插件就跟着核心的
//      内部重构一起碎。
//   B2 核心(src/**)不 import 任何插件目录。插件是运行时从目录装进来的,没有「登记点」需要 import ——
//      所以这条**没有例外**:本地插件组和 plugins/lib 都不在时,核心照样要编得过。
//   B3 宿主进程入口(host-entry.ts)的整棵 import 树里只有 node 内置、protocol / host-runtime / host-children / host-panels、
//      shared、plugin-api。拉进任何主进程模块 = 那个模块的顶层副作用(app.getPath、ipcMain…)
//      在 utilityProcess 里执行,轻则崩、重则悄悄在第二个进程里多开一份状态。
//
// 判据的分辨力:最后一组用例拿合成的源码喂同一个检查函数,每条规矩各红一次。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../..')
const LIB = 'plugins/lib'
/** plugins/ 下的各组 + lib(分组规矩见 scripts/plugin-roots.mjs 头注)。 */
const PLUGIN_ROOTS = readdirSync(join(ROOT, 'plugins'), { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
  .map((e) => `plugins/${e.name}`)
const CODE_RE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/

/** import / export from / require / 动态 import 的字面量说明符。 */
export function specifiers(src: string): string[] {
  const out: string[] = []
  const re = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (const m of src.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

const isBuiltin = (s: string): boolean => s.startsWith('node:') || builtinModules.includes(s.split('/')[0])
const under = (abs: string, rel: string): boolean => {
  const base = join(ROOT, rel)
  return abs === base || abs.startsWith(base + sep)
}
const rel = (abs: string): string => relative(ROOT, abs).split(sep).join('/')

/** 插件根目录:plugins/<组>/<id>,或整个 plugins/lib。每个插件单独算根 —— 同组的两个插件也不许互相 import。 */
function pluginHome(file: string): string | null {
  if (under(file, LIB)) return join(ROOT, LIB)
  const [top, group, id] = rel(file).split('/')
  return top === 'plugins' && group && id ? join(ROOT, top, group, id) : null
}

/** B1:一个插件文件里的一条说明符合不合规。返回违规原因或 null。 */
export function checkPluginImport(file: string, spec: string): string | null {
  if (spec === 'electron' || spec.startsWith('electron/')) return `插件不能 import electron(${spec})`
  if (isBuiltin(spec)) return null
  if (!spec.startsWith('.') && !spec.startsWith('/')) return null // 插件自带的 npm 包
  const target = resolve(dirname(file), spec)
  const home = pluginHome(file)
  if (home && (target === home || target.startsWith(home + sep))) return null
  if (under(target, 'src/plugin-api') || under(target, 'src/shared')) return null
  const libOk = under(file, 'plugins') && !under(file, 'plugins/public')
  if (libOk && under(target, LIB)) return null
  if (under(target, LIB)) return `public 组的插件不能 import plugins/lib(它只在本地):${spec} → ${rel(target)}`
  return `插件只能 import 自己的目录、src/plugin-api、src/shared${libOk ? '、plugins/lib' : ''}:${spec} → ${rel(target)}`
}

/** B2:核心文件里的一条说明符有没有伸进插件目录。 */
export function checkCoreImport(file: string, spec: string): string | null {
  if (!spec.startsWith('.') && !spec.startsWith('/')) return null
  const target = resolve(dirname(file), spec)
  if (under(target, 'plugins')) return `核心不能 import 插件目录:${spec} → ${rel(target)}`
  if (under(target, 'private')) return `核心不能 import private/:${spec} → ${rel(target)}`
  return null
}

const HOST_ALLOWED_MAIN = new Set([
  'src/main/plugins/host-entry.ts',
  'src/main/plugins/host-runtime.ts',
  'src/main/plugins/host-children.ts',
  'src/main/plugins/host-panels.ts',
  'src/main/plugins/protocol.ts'
])

function resolveTs(target: string): string | null {
  for (const c of [target, `${target}.ts`, `${target}.tsx`, join(target, 'index.ts')]) {
    if (existsSync(c) && statSync(c).isFile()) return c
  }
  return null
}

/** B3:从 entry 起整棵树。`read` 可替换(分辨力用例喂合成源码)。 */
export function checkHostTree(entry: string, read: (abs: string) => string | null): string[] {
  const bad: string[] = []
  const seen = new Set<string>()
  const walk = (abs: string): void => {
    if (seen.has(abs)) return
    seen.add(abs)
    const src = read(abs)
    if (src === null) return
    for (const spec of specifiers(src)) {
      if (isBuiltin(spec)) continue
      if (!spec.startsWith('.')) {
        bad.push(`${rel(abs)}: 宿主进程里不能 import 包 ${spec}`)
        continue
      }
      const t = resolve(dirname(abs), spec)
      const r = rel(t.replace(/\.(ts|tsx)$/, '') + '.ts')
      const okMain = HOST_ALLOWED_MAIN.has(r)
      if (under(t, 'src/main') && !okMain) {
        bad.push(`${rel(abs)}: 宿主进程把主进程模块拉进来了 ${spec} → ${rel(t)}`)
        continue
      }
      if (!under(t, 'src/main') && !under(t, 'src/shared') && !under(t, 'src/plugin-api')) {
        bad.push(`${rel(abs)}: 宿主进程只能 import shared / plugin-api / 宿主自己的文件:${spec}`)
        continue
      }
      const f = resolveTs(t)
      if (f) walk(f)
    }
  }
  walk(entry)
  return bad
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    // dist/:插件的构建产物(scripts/build-plugins.mjs 打的包,npm 依赖都在里面),不是源码
    if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walkFiles(p, out)
    else if (CODE_RE.test(e.name)) out.push(p)
  }
  return out
}

function scan(files: string[], check: (file: string, spec: string) => string | null): string[] {
  const bad: string[] = []
  for (const f of files) {
    for (const s of specifiers(readFileSync(f, 'utf8'))) {
      const why = check(f, s)
      if (why) bad.push(`${rel(f)}: ${why}`)
    }
  }
  return bad
}

describe('插件边界', () => {
  it('B1 插件代码只 import 允许的东西', () => {
    const files = PLUGIN_ROOTS.flatMap((r) => walkFiles(join(ROOT, r)))
    expect(files.some((f) => under(f, 'plugins/public'))).toBe(true) // 扫到的不是空集
    expect(scan(files, checkPluginImport)).toEqual([])
  })

  it('B2 核心不 import 插件目录', () => {
    const files = walkFiles(join(ROOT, 'src'))
    expect(files.length).toBeGreaterThan(100) // 扫到的不是空集
    expect(scan(files, checkCoreImport)).toEqual([])
  })

  it('B3 宿主进程入口的整棵 import 树不碰主进程模块和 electron', () => {
    const entry = join(ROOT, 'src/main/plugins/host-entry.ts')
    const seen: string[] = []
    const bad = checkHostTree(entry, (abs) => {
      seen.push(rel(abs))
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    })
    expect(bad).toEqual([])
    // 真走到了树上(host-runtime、protocol、shared/plugins 都该被读到)。
    expect(seen).toEqual(expect.arrayContaining(['src/main/plugins/host-entry.ts', 'src/main/plugins/host-runtime.ts', 'src/main/plugins/protocol.ts']))
  })
})

describe('插件边界 —— 判据的分辨力(合成源码,各红一次)', () => {
  const pf = join(ROOT, 'plugins/team/chat/src/index.ts')
  it('B1:插件 import 主进程 / electron / 别的插件 → 红;plugin-api、shared、plugins/lib、自己目录、npm 包 → 绿', () => {
    expect(checkPluginImport(pf, '../../../../src/main/secret-box')).toMatch(/只能 import/)
    expect(checkPluginImport(pf, 'electron')).toMatch(/electron/)
    expect(checkPluginImport(pf, '../../issues/src/x')).toMatch(/只能 import/) // 同组
    expect(checkPluginImport(pf, '../../../mine/agenda/src/x')).toMatch(/只能 import/) // 跨组
    expect(checkPluginImport(pf, '../../../../src/plugin-api')).toBeNull()
    expect(checkPluginImport(pf, '../../../../src/shared/plugins')).toBeNull()
    expect(checkPluginImport(pf, '../../../lib/http')).toBeNull()
    expect(checkPluginImport(pf, './util')).toBeNull()
    expect(checkPluginImport(pf, 'node:fs')).toBeNull()
    expect(checkPluginImport(pf, 'undici')).toBeNull()
  })
  it('B1:public 组 import plugins/lib → 红;lib 自己内部互相 import → 绿', () => {
    const hf = join(ROOT, 'plugins/public/hello/main.cjs')
    expect(checkPluginImport(hf, '../../lib/chat/cli')).toMatch(/public 组/)
    expect(checkPluginImport(hf, '../../../src/plugin-api')).toBeNull()
    expect(checkPluginImport(join(ROOT, 'plugins/lib/chat/cli.ts'), './events')).toBeNull()
    expect(checkPluginImport(join(ROOT, 'plugins/mine/agenda/src/a.ts'), '../../../lib/chat/cli')).toBeNull()
  })
  it('B2:核心 import plugins/ 下任何一组(或 private/)→ 红', () => {
    const cf = join(ROOT, 'src/main/index.ts')
    expect(checkCoreImport(cf, '../../plugins/team/chat')).toMatch(/插件目录/)
    expect(checkCoreImport(cf, '../../plugins/public/hello/main.cjs')).toMatch(/插件目录/)
    expect(checkCoreImport(cf, '../../plugins/lib/chat/cli')).toMatch(/插件目录/)
    expect(checkCoreImport(cf, '../../private/x.mjs')).toMatch(/private/)
    expect(checkCoreImport(cf, './plugins')).toBeNull()
  })
  it('B3:宿主树里间接拉进主进程模块 / electron → 红', () => {
    const entry = join(ROOT, 'src/main/plugins/host-entry.ts')
    const fake: Record<string, string> = {
      [entry]: "import { createHostRuntime } from './host-runtime'",
      [join(ROOT, 'src/main/plugins/host-runtime.ts')]: "import { x } from '../secret-store'\nimport type { P } from '../../shared/plugins'",
      [join(ROOT, 'src/shared/plugins.ts')]: "import { app } from 'electron'"
    }
    const bad = checkHostTree(entry, (abs) => fake[abs] ?? null)
    expect(bad.some((b) => b.includes('secret-store'))).toBe(true)
    expect(bad.some((b) => b.includes('electron'))).toBe(true)
  })
})
