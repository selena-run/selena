import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { CH } from './channels'

/**
 * P4-1(设计文档,2026-09-06)—— 退役 P1-2 那条过渡护栏。
 *
 * 旧版靠"preload 调用点扫描 + main 字符串形状扫描"两边分别猜字符串,猜对了才算过;通道名
 * 拼错只会在**运行期**某一次 invoke 静默 timeout 才暴露。现在 preload/main 两侧都 import
 * 同一个 `CH` 常量(./channels.ts),拼错从此是 **tsc 报红**,不再需要这条测试去猜。
 *
 * 这里换了两条**不同性质**的护栏:
 *  1. `CH` 表本身的结构完整性(没有两个不同通道意外共用同一个字符串、形状没走样)——
 *     这条防的是"改错了常量表本身"。
 *  2. 通道名不会从常量表**倒退回**裸字符串字面量——这条防的是"以后新增一处 IPC 调用,
 *     图省事直接写字符串,把刚建好的这层保护绕过去"。
 *
 * 第 2 条**必须用 TS AST 认字符串字面量节点,不能用正则扫源码文本**:这份代码库的注释
 * 密度很高,大量注释里用反引号或引号原样引用通道名做说明(比如这个文件自己上面这段就是
 * 例子)——正则扫描分不清"这是代码里的一个真字面量"还是"这只是注释里提到的例子",
 * 会把后者也当成命中,产生持续误报。TS 的 scanner/parser 天然跳过注释(trivia),用它来
 * 认字面量节点就没有这个问题。
 */

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) {
      if (name === 'node_modules') continue
      walk(p, out)
    } else if (/\.tsx?$/.test(name)) {
      out.push(p)
    }
  }
}

// 把 CH 摊平成 { 值 -> "CH.domain.key" 这样的引用路径 },同时收集"这张表里到底有多少条,
// 有没有两条不同的路径指向了同一个字符串"。
function flatten(obj: unknown, refPath: string, out: Map<string, string[]>): void {
  if (typeof obj === 'string') {
    const refs = out.get(obj) ?? []
    refs.push(refPath)
    out.set(obj, refs)
    return
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) flatten(v, refPath ? `${refPath}.${k}` : k, out)
  }
}

describe('shared/api/channels.ts —— IPC 通道名常量表(P4-1)', () => {
  const flat = new Map<string, string[]>()
  flatten(CH, '', flat)

  it('表里没有两条不同路径意外共用同一个通道字符串', () => {
    const collisions = [...flat.entries()].filter(([, refs]) => refs.length > 1)
    expect(
      collisions,
      collisions.length
        ? '同一个通道字符串被两个不同的 CH 路径引用,说明其中至少一条起错了名字,或者两个本该\n' +
          '不同的操作被误合并到了同一条通道上:\n' +
          collisions.map(([value, refs]) => `  '${value}' ← ${refs.join(', ')}`).join('\n')
        : ''
    ).toEqual([])
  })

  it('每条通道值都是 `word:word` 形状(或者就是 ping),不是空字符串/不小心带了引号之类的手误', () => {
    const bad = [...flat.keys()].filter((v) => v !== 'ping' && !/^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)+$/.test(v))
    expect(bad, bad.length ? `这些值形状不对:\n${bad.join('\n')}` : '').toEqual([])
  })

  it('量级下限——防止表本身悄悄塌成空对象而这条测试因为"没什么好比较"假绿', () => {
    expect(flat.size).toBeGreaterThan(300)
  })

  it('preload/main 的生产代码里,这张表里的每个字符串都不会再以裸字面量出现(只能通过 CH 引用)', () => {
    const preloadFiles: string[] = []
    walk(path.join(ROOT, 'src/preload'), preloadFiles)
    const mainFiles: string[] = []
    walk(path.join(ROOT, 'src/main'), mainFiles)
    const targets = [...preloadFiles, ...mainFiles].filter(
      (f) => !f.endsWith('.test.ts') && !f.endsWith('.d.ts')
    )

    const values = new Set(flat.keys())
    const offenders: string[] = []

    for (const file of targets) {
      const src = readFileSync(file, 'utf8')
      const sourceFile = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

      function visit(node: ts.Node): void {
        if (
          (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
          values.has(node.text)
        ) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          offenders.push(`${path.relative(ROOT, file)}:${line + 1}  '${node.text}'`)
        }
        ts.forEachChild(node, visit)
      }
      visit(sourceFile)
    }

    expect(
      offenders,
      offenders.length
        ? '这些地方绕开了 CH 常量表,直接手写了通道名字面量——改成 import { CH } 引用同一个常量:\n' +
          offenders.join('\n')
        : ''
    ).toEqual([])
  })
})
