// **图标按钮必须有名字** —— 守 optimization-review-2026-10-30 §6 U8 那一类缺口。
//
// ── 它守的是哪一类 bug ──────────────────────────────────────────────────────
// `<button title="上移一格">↑</button>` 这种按钮,读屏拿到的可访问名是内容里的 "↑"(念成
// "向上箭头"),或者干脆是空的(内容只有 SVG / aria-hidden 的图标)。`title` 只是浏览器在
// 「名字为空」时的最后一层回退,而且回退出来的是整句 tooltip(连快捷键提示一起念)。
// 漏了它**没有任何报错**,鼠标用户也看不出区别 —— 所以要一道闸。
//
// ── 判据 ────────────────────────────────────────────────────────────────────
// 扫 `src/renderer/src/**/*.tsx`(不含测试)里所有 `<button>`:
//   有 `title`、没有 `aria-label` / `aria-labelledby`、**内容里静态看不出有字** ⇒ 红。
// 「有字」= 子树里有一个含字母/数字/汉字的文本(`\p{L}\p{N}`)。`×` `↺` `+↑` `📌` 这类
// 纯符号**不算字** —— 它们正是这条闸要抓的东西。
//
// ⚠️ 静态判不准的一律**放过**(算 unknown,不红):`{name}` `{label}` `{children}` 这类变量,
// 看不出渲染出来是字还是图标。实测(2026-10-31)这一类 59 处,逐条人工看过,全部是有字的
// (分支名、命令名、文件名…);**唯一**一类例外是「变量里装的是 JSX 图标」,而本仓那几处
// (TurnHudPop 的 `icon`)同一颗按钮上都还有 `count`/`label` 文本兜着。也就是说这道闸的
// 盲区是「内容全是变量、且变量里只有图标」—— 新写这种按钮请自己加 aria-label。
//
// 另外两条放过规则(都是判不准而不是判了没事):
//   - 带 `{...spread}` 属性的 —— aria-label 可能从 spread 进来;
//   - 子树里有 `<input>/<textarea>/<select>` 的分支 —— 那个控件自己有名字(run-popover 的
//     「改名」态就是这形状:平时是字,改名时换成一个输入框)。

import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

type Txt = 'yes' | 'no' | 'unknown'

const MEANINGFUL = /[\p{L}\p{N}]/u
const or = (a: Txt, b: Txt): Txt => (a === 'yes' || b === 'yes' ? 'yes' : a === 'unknown' || b === 'unknown' ? 'unknown' : 'no')
/** 三元的两支**都**得有字才算有字 —— `confirm ? '确认删除' : '×'` 平时那一支是光秃秃的 ×。 */
const and = (a: Txt, b: Txt): Txt => (a === 'no' || b === 'no' ? 'no' : a === 'yes' && b === 'yes' ? 'yes' : 'unknown')

function attrOf(el: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  for (const a of el.attributes.properties) if (ts.isJsxAttribute(a) && a.name.getText() === name) return a
  return undefined
}

function exprText(e: ts.Expression): Txt {
  while (ts.isParenthesizedExpression(e)) e = e.expression
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return MEANINGFUL.test(e.text) ? 'yes' : 'no'
  if (ts.isTemplateExpression(e)) {
    const lit = e.head.text + e.templateSpans.map((s) => s.literal.text).join('')
    return MEANINGFUL.test(lit) ? 'yes' : 'unknown'
  }
  if (ts.isNumericLiteral(e)) return 'yes'
  if (ts.isConditionalExpression(e)) return and(exprText(e.whenTrue), exprText(e.whenFalse))
  // `cond && <x/>`:那一半可能整个不在 ⇒ 它不能替按钮担保"有字",只交给兄弟节点去判。
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return 'no'
  if (ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)) return nodeText(e)
  if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return 'no'
  return 'unknown'
}

function childrenText(children: ts.NodeArray<ts.JsxChild>): Txt {
  let r: Txt = 'no'
  for (const c of children) {
    let k: Txt
    if (ts.isJsxText(c)) k = MEANINGFUL.test(c.text) ? 'yes' : 'no'
    else if (ts.isJsxExpression(c)) k = c.expression ? exprText(c.expression) : 'no' // `{/* 注释 */}` 没有 expression
    else k = nodeText(c)
    r = or(r, k)
  }
  return r
}

function nodeText(n: ts.JsxChild | ts.JsxFragment): Txt {
  if (ts.isJsxFragment(n)) return childrenText(n.children)
  if (!ts.isJsxElement(n) && !ts.isJsxSelfClosingElement(n)) return 'unknown'
  const op = ts.isJsxElement(n) ? n.openingElement : n
  const tag = op.tagName.getText()
  // aria-hidden 的子树不进可访问名 —— `<span aria-hidden>▶</span>` 有字也不算。
  const hidden = attrOf(op, 'aria-hidden')
  if (hidden && hidden.initializer?.getText() !== '{false}') return 'no'
  if (attrOf(op, 'aria-label') || attrOf(op, 'aria-labelledby')) return 'yes'
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return 'unknown'
  if (tag === 'img') {
    const alt = attrOf(op, 'alt')
    return alt?.initializer && alt.initializer.getText() !== '""' ? 'yes' : 'no'
  }
  // 自闭合的组件(`<IconXGlyph />`、`<Avatar …/>`)按图标算 —— 本仓的约定是图标组件自闭合。
  if (ts.isJsxSelfClosingElement(n)) return 'no'
  return childrenText(n.children)
}

interface Finding {
  file: string
  line: number
  title: string
}

/** 扫一段 TSX 源码,返回所有「只有 title、内容静态看不出有字」的 `<button>`。 */
function scanSource(file: string, src: string): { buttonsWithTitle: number; findings: Finding[] } {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const findings: Finding[] = []
  let buttonsWithTitle = 0
  const visit = (n: ts.Node): void => {
    let op: ts.JsxOpeningLikeElement | undefined
    let kids: ts.NodeArray<ts.JsxChild> | undefined
    if (ts.isJsxElement(n)) {
      op = n.openingElement
      kids = n.children
    } else if (ts.isJsxSelfClosingElement(n)) op = n
    if (op && op.tagName.getText(sf) === 'button' && attrOf(op, 'title')) {
      buttonsWithTitle++
      const props = op.attributes.properties
      const spread = props.some((a) => ts.isJsxSpreadAttribute(a))
      const named = attrOf(op, 'aria-label') || attrOf(op, 'aria-labelledby')
      if (!spread && !named && (kids ? childrenText(kids) : 'no') === 'no') {
        findings.push({
          file,
          line: sf.getLineAndCharacterOfPosition(op.getStart(sf)).line + 1,
          title: attrOf(op, 'title')!.initializer?.getText(sf) ?? ''
        })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return { buttonsWithTitle, findings }
}

const ROOT = join(__dirname)

function tsxFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...tsxFiles(p))
    else if (name.endsWith('.tsx') && !name.includes('.test.')) out.push(p)
  }
  return out
}

describe('判据本身(合成样例)', () => {
  const one = (jsx: string): number => scanSource('x.tsx', `const a = ${jsx}`).findings.length
  it('纯符号 / 纯图标 ⇒ 红', () => {
    expect(one('<button title="上移">↑</button>')).toBe(1)
    expect(one('<button title="关闭"><IconXGlyph /></button>')).toBe(1)
    expect(one('<button title="展开"><span aria-hidden="true">▶ 展开</span></button>')).toBe(1)
    expect(one('<button title="头像"><img src={u} alt="" /></button>')).toBe(1)
  })
  it('三元里有一支是纯符号 ⇒ 红(平时那一态就没有名字)', () => {
    expect(one("<button title=\"删\">{armed ? '确认删除' : '×'}</button>")).toBe(1)
  })
  it('有字 / 补了 aria-label / 判不准 ⇒ 放过', () => {
    expect(one('<button title="稍后再提醒"><IconClockGlyph />稍后</button>')).toBe(0)
    expect(one('<button title="上移" aria-label="上移">↑</button>')).toBe(0)
    expect(one('<button title="上移" aria-labelledby="l1">↑</button>')).toBe(0)
    expect(one('<button title={t}>{name}</button>')).toBe(0)
    expect(one('<button title={t} {...rest}>↑</button>')).toBe(0)
    expect(one('<button title="看图"><img src={u} alt="图片 1" /></button>')).toBe(0)
    expect(one('<button title="x">{editing ? <input value={v} /> : <span>{label}</span>}</button>')).toBe(0)
  })
  it('没有 title 的按钮不归这道闸管', () => {
    expect(one('<button>↑</button>')).toBe(0)
  })
})

describe('仓库里的按钮', () => {
  const files = tsxFiles(ROOT)
  const all = files.map((f) => scanSource(relative(ROOT, f), readFileSync(f, 'utf8')))

  it('扫到的面不是空的(防目录走错 / 判据退化成空跑一片绿)', () => {
    // 2026-10-31 实测 155 颗带 title 的按钮。下界取宽,只防「一颗都没扫到」那种退化。
    expect(all.reduce((s, r) => s + r.buttonsWithTitle, 0)).toBeGreaterThan(80)
  })

  it('只有 title、内容是图标/符号的按钮都补了 aria-label', () => {
    const bad = all.flatMap((r) => r.findings).map((f) => `${f.file}:${f.line}  title=${f.title}`)
    expect(bad, '补 aria-label(值取 title 里的动作名,去掉快捷键/补充说明);内容会随状态变成字的,aria-label 跟着同一个条件走').toEqual([])
  })
})
