// **落盘的 tab 字段,改了必须能触发落盘** —— 守 optimization-review-2026-11-06 B19 / AR-6 那一类缺口。
//
// ── 它守的是哪一类 bug ──────────────────────────────────────────────────────
// App.tsx 的存盘 effect 只认 `[persistSig]`:签名不变就不存,而退出时没有绕过签名的 flush。
// 签名里的 tabs 是**手工挑的投影**(为了不在流式 delta 上每秒序列化整份状态),于是只要某个
// 字段进了 `toPersistedTab`(会落盘)却没进这份投影,**只改了它**的那次更新就永远存不下来:
// 内存里一直是对的、界面一切正常,重启才回到旧值,而且查不到是谁吃的。
//
// 活例(2026-11-07 修):会话级 MCP 覆盖 `layer`。McpChip 拨开关只改 `t.layer`,签名纹丝不动 ——
// 拨完不发消息直接 ⌘Q,重启后这段对话的 MCP 开关静默回到旧值,续聊时拿旧 layer 建会话。
// 当时的顶层 AST 比对(AR-6)把 tabs 内部整体忽略了,所以这一级没人守。
//
// ── 判据 ────────────────────────────────────────────────────────────────────
// `toPersistedTab` 返回的对象字面量的键(含条件展开 `...(x ? { k } : {})` 里的)
//   ⊆ `persistSig` 里 `tabs:` 投影的键 ∪ 下面的豁免表。
// 豁免表**双向**核:豁免的键必须真的会落盘、真的不在签名里 —— 过期的豁免会被点名,别让这张
// 表慢慢变成"什么都能往里塞"的地方。
//
// 用 TS AST 而不是正则:两处都是注释密度很高的代码,正则分不清注释里引用的键和真键
// (理由同 shared/api/channels.test.ts 头注)。

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

/**
 * 有意不进签名的落盘字段 —— 每一条都要说清楚「它变的时候,是谁替它让签名变」。
 * ⚠️ 往这里加一条之前先想:它真的不会被**原地**改吗?(`projectId` 就是反例:看着像建出来
 *    就定了,其实 useTabs 会把老存档里没有项目的 tab 原地收编进当前项目 —— 所以它进了签名。)
 */
const NOT_IN_SIG: Record<string, string> = {
  // emptyTab 建出来那一刻定下(读盘/手机存根也都是"建 tab"那一下带进来),全仓没有原地改它的
  // 地方。它变 ⇔ 多了一条 tab ⇔ 签名里的 `id` 列表变了。
  createdAt: '建 tab 时一次定死;它出现 = 新 tab 出现 = 签名里多一个 id'
  // 聊天记录不在 toPersistedTab 里了(2026-12-15 拆到 tab-cold/,走 store.save 的第二个参数
  // dirtyTabLogs),但它仍然**只在签名变的时候**才跟着那次保存发出去 —— 签名里的
  // n / last / streaming / imgIds / running 就是它的代理(整份聊天序列化进签名等于每个 delta
  // 存一次盘,0d697103 量过)。已知漏的三类原地更新(工具完成、子代理嵌套、后台子任务 summary)
  // 是 RS-6 的事,改法是给 Tab 加 rev —— 不在这里补。
}

const HERE = __dirname

function parse(file: string): ts.SourceFile {
  const src = readFileSync(join(HERE, file), 'utf8')
  return ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

/** 第一个(深度优先)对象字面量。 */
function firstObjectLiteral(node: ts.Node): ts.ObjectLiteralExpression | null {
  let found: ts.ObjectLiteralExpression | null = null
  const visit = (n: ts.Node): void => {
    if (found) return
    if (ts.isObjectLiteralExpression(n)) found = n
    else ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

/** 键 → 值表达式的源码。条件展开 `...(c ? { k: v } : {})` 里的键也算(它们照样会落盘)。 */
function keysOf(obj: ts.ObjectLiteralExpression, sf: ts.SourceFile): Map<string, string> {
  const out = new Map<string, string>()
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p)) out.set(p.name.getText(sf), p.initializer.getText(sf))
    else if (ts.isShorthandPropertyAssignment(p)) out.set(p.name.getText(sf), p.name.getText(sf))
    else if (ts.isSpreadAssignment(p)) {
      const walk = (x: ts.Node): void => {
        if (ts.isObjectLiteralExpression(x)) for (const [k, v] of keysOf(x, sf)) out.set(k, v)
        else ts.forEachChild(x, walk)
      }
      walk(p.expression)
    }
  }
  return out
}

/** App.tsx:`const persistSig = useMemo(() => JSON.stringify({ …, tabs: tabs.map((t) => ({ ← 这个 })) }))`。 */
function sigTabKeys(): Map<string, string> {
  const sf = parse('App.tsx')
  let tabsInit: ts.Expression | null = null
  const visit = (n: ts.Node): void => {
    if (tabsInit) return
    if (ts.isVariableDeclaration(n) && n.name.getText(sf) === 'persistSig' && n.initializer) {
      const inSig = (x: ts.Node): void => {
        if (tabsInit) return
        if (ts.isPropertyAssignment(x) && x.name.getText(sf) === 'tabs') tabsInit = x.initializer
        else ts.forEachChild(x, inSig)
      }
      inSig(n.initializer)
      return
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  const obj = tabsInit ? firstObjectLiteral(tabsInit) : null
  if (!obj) throw new Error('App.tsx 里找不到 persistSig 的 tabs 投影 —— 签名换了写法,这道闸要跟着改')
  return keysOf(obj, sf)
}

/** chat-log.ts:`function toPersistedTab(t) { return { ← 这个 } }`。 */
function persistedTabKeys(): Map<string, string> {
  const sf = parse('chat-log.ts')
  let fn: ts.FunctionDeclaration | null = null
  const visit = (n: ts.Node): void => {
    if (fn) return
    // 认带函数体的那一个:前面有重载签名(没有 body,抓到它就是抓空)。
    if (ts.isFunctionDeclaration(n) && n.name?.text === 'toPersistedTab' && n.body) fn = n
    else ts.forEachChild(n, visit)
  }
  visit(sf)
  const obj = fn ? firstObjectLiteral(fn) : null
  if (!obj) throw new Error('chat-log.ts 里找不到 toPersistedTab 的返回字面量 —— 换了写法,这道闸要跟着改')
  return keysOf(obj, sf)
}

describe('persistSig 的 tabs 投影 ⊇ toPersistedTab 的键(B19 / AR-6)', () => {
  const sig = sigTabKeys()
  const persisted = persistedTabKeys()

  it('量具自检:两边都抓到了该抓的那个字面量(抓错/抓空的话下面全绿也什么都没证明)', () => {
    // 签名投影里的代理字段只有它有;落盘那份里的 createdAt 只有它有(豁免表里那个)。
    expect([...sig.keys()]).toEqual(expect.arrayContaining(['id', 'n', 'last', 'running']))
    expect([...persisted.keys()]).toEqual(expect.arrayContaining(['id', 'createdAt', 'sessionId', 'acctId']))
  })

  it('★ 每个落盘的键要么在签名里,要么在豁免表里(带理由)', () => {
    const missing = [...persisted.keys()].filter((k) => !sig.has(k) && !(k in NOT_IN_SIG))
    expect(missing, `落盘了却不在 persistSig 的 tabs 投影里:只改这些字段的更新永远存不下来`).toEqual([])
  })

  it('签名里那一项读的确实是这个字段(不是同名的占位)', () => {
    const wrong = [...persisted.keys()]
      .filter((k) => sig.has(k))
      .filter((k) => !new RegExp(`\\.${k}\\b`).test(sig.get(k) ?? ''))
      .map((k) => `${k}: ${sig.get(k)}`)
    expect(wrong).toEqual([])
  })

  it('豁免表没有过期:豁免的键真的会落盘、也真的不在签名里', () => {
    for (const k of Object.keys(NOT_IN_SIG)) {
      expect(persisted.has(k), `豁免了 ${k},但 toPersistedTab 已经不落它了 —— 删掉这条豁免`).toBe(true)
      expect(sig.has(k), `豁免了 ${k},但签名里已经有它了 —— 删掉这条豁免`).toBe(false)
    }
  })
})
