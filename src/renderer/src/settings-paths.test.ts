// 界面文案里的「设置 → 某页」必须真有那一页;跑 agent 的机器一律叫「节点」。
//
// 页名以 settings-table.ts 的 CORE_PAGES 为准,插件页以各插件源码里声明的 settingsPage.name 为准。
// 主进程和插件不能 import 渲染层那张表,路径只能手写成字面量 —— 页一改名,它们就静默过期,
// 用户照着提示去找却找不到。所以在这儿把所有字面量扫一遍。
//
// 只核到「页」这一级:再往下(字段名、任务名)不全在表里,不核。只扫字符串 / 模板 / JSX 文本,不扫注释。
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { CORE_PAGES } from './settings-table'

const ROOT = join(__dirname, '..', '..', '..')
const SKIP_DIRS = new Set(['node_modules', 'dist', 'out', 'build', '__fixtures__', 'fixtures'])

function walk(dir: string, ext: RegExp): string[] {
  let entries
  try {
    entries = readdirSync(join(ROOT, dir), { withFileTypes: true })
  } catch {
    return [] // 这几个目录都可以不在
  }
  return entries.flatMap((e) => {
    if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) return []
    const p = join(dir, e.name)
    if (e.isDirectory()) return walk(p, ext)
    return ext.test(e.name) && !/\.test\.|\.d\.ts$/.test(e.name) ? [p] : []
  })
}

interface Text {
  at: string
  text: string
}

/** 一个 TS / JS 文件里所有给人看的文字:字符串、模板的各段(插值处换成 `${}`)、JSX 文本。 */
function tsTexts(file: string, src: string): Text[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const out: Text[] = []
  const push = (n: ts.Node, text: string): void => {
    out.push({ at: `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`, text })
  }
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteralLike(n) || ts.isJsxText(n)) push(n, n.text)
    else if (ts.isTemplateExpression(n)) push(n, n.head.text + n.templateSpans.map((s) => '${}' + s.literal.text).join(''))
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

function swiftTexts(file: string, src: string): Text[] {
  return src.split('\n').flatMap((line, i) => {
    if (/^\s*\/\//.test(line)) return []
    return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => ({ at: `${file}:${i + 1}`, text: m[1]! }))
  })
}

function allTexts(need: RegExp): Text[] {
  const code = [...walk('src', /\.tsx?$/), ...walk('plugins', /\.(tsx?|cjs)$/)]
  return [
    ...code.flatMap((f) => {
      const src = readFileSync(join(ROOT, f), 'utf8')
      return need.test(src) ? tsTexts(f, src) : []
    }),
    ...walk('ios/Selena', /\.swift$/).flatMap((f) => swiftTexts(f, readFileSync(join(ROOT, f), 'utf8'))),
    ...readFileSync(join(ROOT, 'PLUGINS.md'), 'utf8').split('\n').map((text, i) => ({ at: `PLUGINS.md:${i + 1}`, text }))
  ]
}

function pluginPageNames(): string[] {
  return walk('plugins', /\.(tsx?|cjs)$/).flatMap((f) =>
    [...readFileSync(join(ROOT, f), 'utf8').matchAll(/settingsPage:\s*\{\s*(?:\/\/[^\n]*\n\s*)*name:\s*'([^']+)'/g)].map((m) => m[1]!)
  )
}

/** 不是 Selena 桌面端设置的那些:手机系统设置,和手机 app 自己的设置页。逐条列全,别放宽成「手机端都不查」。 */
const ELSEWHERE = ['通知 → Selena', 'Selena → 麦克风', '通用 → 关于 → 证书信任设置', '这台电脑']

const START = /(系统|网站)?设置(?:页|面板)?里?\s*(?:→|->|›)\s*/g
const ARROW = /^\s*(?:→|->|›)\s*/
/** 页名后面允许紧跟的东西。「模型与服务」不能因为开头是「模型」就算对。 */
const AFTER_NAME = /^(?:$|[\s「里点打的看改选装重」】》)）*<,,。.;;:!?、→›\]|`]|->)/

/** 文字里站不住的设置路径(原样截一段);没有就是空数组。 */
export function badSettingsPaths(text: string, pluginPages: readonly string[]): string[] {
  const flat = text.replace(/\s+/g, ' ')
  const groups = new Set<string>(CORE_PAGES.map((p) => p.group))
  const pageNames = [...CORE_PAGES.map((p) => p.name), ...pluginPages]
  const take = (s: string, names: Iterable<string>): string | undefined =>
    [...names].sort((a, b) => b.length - a.length).find((n) => s.startsWith(n) && AFTER_NAME.test(s.slice(n.length)))
  const bad: string[] = []
  for (const m of flat.matchAll(START)) {
    if (m[1]) continue
    const rest = flat.slice(m.index + m[0].length)
    if (rest.startsWith('${}') || ELSEWHERE.some((e) => rest.startsWith(e))) continue
    if (take(rest, pageNames)) continue
    const group = take(rest, groups)
    const next = group && rest.slice(group.length)
    if (next && ARROW.test(next)) {
      const inGroup = [...CORE_PAGES.filter((p) => p.group === group).map((p) => p.name), ...(group === '插件' ? pluginPages : [])]
      const tail = next.replace(ARROW, '')
      if (tail.startsWith('${}') || take(tail, inGroup)) continue
    }
    bad.push(flat.slice(m.index, m.index + 40))
  }
  return bad
}

/** 拿「引擎」指机器的说法。真指 runtime 的写「这个引擎」。 */
const ENGINE_AS_MACHINE = /台(?:远程|执行)?引擎|(?:远程|本机|执行)引擎|引擎(?:「\$\{\}」| \$\{\})/

describe('设置路径', () => {
  const plugins = pluginPageNames()
  const bad = (s: string): number => badSettingsPaths(s, ['飞书', '评审']).length

  it('判据:真页名、组 → 页、插件页放行;不存在的页、只写到组、名字只对上开头的都拦', () => {
    for (const ok of ['设置 → 模型', '在设置 → 语言服务里打开', '设置→连接→扩展 里', '设置 › 待办 › 项目与容量', '「设置 → 连接 → 节点」', '设置 → 飞书 点「去授权」', '设置 → 插件 → 评审', '系统设置 → 网络', '设置 → ${}', '去设置里看'])
      expect(bad(ok), ok).toBe(0)
    for (const no of ['设置 → 模型与服务', '设置 → 扩展与工具 → 飞书', '设置 → 引擎', '去「设置 → 连接」点开', '设置 → 插件', '设置 → 使用 → 节点', '设置页 → 标签', '设置\n  → 代码导航'])
      expect(bad(no), no).toBe(1)
  })

  it('★ 仓库里每一处「设置 → …」都指着真有的页', () => {
    expect(plugins.length).toBeGreaterThan(0)
    const texts = allTexts(/设置/)
    const seen = texts.filter((t) => new RegExp(START.source).test(t.text))
    // 扫描器自己坏掉(一处都没扫到)时不能算通过。
    expect(seen.length).toBeGreaterThan(20)
    expect(seen.flatMap((t) => badSettingsPaths(t.text, plugins).map((b) => `${relative('.', t.at)}  ${b}`))).toEqual([])
  })
})

describe('节点 / 引擎', () => {
  it('★ 文案里不把跑 agent 的机器叫「引擎」', () => {
    for (const no of ['连不上这台引擎', '跑在远程引擎上', '引擎「${}」没回话']) expect(ENGINE_AS_MACHINE.test(no), no).toBe(true)
    for (const ok of ['这个引擎不支持侧问', '用哪个引擎和账号', '火山引擎', '${} 引擎还没接上']) expect(ENGINE_AS_MACHINE.test(ok), ok).toBe(false)
    const texts = allTexts(/引擎/)
    expect(texts.filter((t) => t.text.includes('引擎')).length).toBeGreaterThan(10)
    expect(texts.filter((t) => ENGINE_AS_MACHINE.test(t.text)).map((t) => `${t.at}  ${t.text.trim().slice(0, 80)}`)).toEqual([])
  })
})
