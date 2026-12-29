import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 手账皮把主对话时间线的左轨和节点整套换了载体(头像 + 名字 + 气泡,状态点挪进卡里 / 描墨),
 * 而 `.tl__node` 是**状态的唯一出口**:跑着 / 失败 / 警告 / 守卫 / 元信息 / 分隔…… 十来种,
 * 每一种在基座里各有一条 `.tl--x.is-y > .tl__node`。
 *
 * 危险的方向是**以后**:基座哪天新加一档状态(比如 `.tl--notice.is-info`),它在其他皮里照常
 * 显示;到了手账皮,皮里那条通用的 `.tl.chat__row > .tl__node`(墨线圈 + 默认色)特指度更高,
 * 会把新状态的颜色整条吃掉 —— 没报错,所有测试全绿,只是这套皮下那颗点永远是默认色。
 * 浏览器照规矩层叠,人眼停在写着期望值的那条上,所以要靠这条用例。
 *
 * 判据:基座里每一个**带状态的**节点规则(类集合去掉 tl / tl__node 之后非空),手账皮里都要有
 * 一条节点规则,类集合是它的超集(= 同一种状态,可以再加 `.chat__row` 限定)。
 * 不查"颜色对不对" —— 那是设计,不是机制;这里只拦"根本没人想到它"。
 */

// 基座的 styles.css / chat-log.ts 按路径**读文本**,
// 不 import —— 插件边界 B1 不许插件代码 import src/renderer。
const HERE = fileURLToPath(new URL('.', import.meta.url))
const CORE = join(HERE, '..', '..', '..', '..', '..', 'src', 'renderer', 'src')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
const BASE = strip(readFileSync(join(CORE, 'styles.css'), 'utf8'))
const SKIN = strip(readFileSync(join(HERE, '..', 'shouzhang.css'), 'utf8'))
const CHAT_LOG = readFileSync(join(CORE, 'chat-log.ts'), 'utf8')

/** 顶层逗号切分(不切 `:is(a, b)` / `:not(a, b)` 里面的逗号)。 */
function topSplit(s: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out
}

/** 所有叶子规则里、提到 `.tl__node` 的选择器,各自拆出 class 集合(只取 `:not()/:has()` 之外的)。 */
function nodeSelectors(src: string): { sel: string; classes: Set<string> }[] {
  const out: { sel: string; classes: Set<string> }[] = []
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== '{') continue
    const close = src.indexOf('}', i)
    if (close === -1) break
    const nextOpen = src.indexOf('{', i + 1)
    if (nextOpen !== -1 && nextOpen < close) continue
    const prev = Math.max(src.lastIndexOf('}', i - 1), src.lastIndexOf('{', i - 1))
    const selList = src.slice(prev + 1, i)
    i = close
    if (!selList.includes('.tl__node')) continue
    for (const raw of topSplit(selList)) {
      const sel = raw.trim().replace(/\s+/g, ' ')
      if (!sel.includes('.tl__node')) continue
      // `:not(...)` / `:has(...)` 里的类不算"这条规则命中的状态"—— 先整段剥掉再数。
      const positive = sel.replace(/:(not|has)\((?:[^()]|\([^()]*\))*\)/g, '')
      out.push({ sel, classes: new Set((positive.match(/\.[\w-]+/g) ?? []).map((c) => c.slice(1))) })
    }
  }
  return out
}

const NOISE = new Set(['tl', 'tl__node', 'chat__row'])
const variantKey = (classes: Set<string>) => [...classes].filter((c) => !NOISE.has(c)).sort().join('.')

describe('手账皮 · 时间线每一档状态都有人接(第二期棘轮)', () => {
  const base = nodeSelectors(BASE).filter((r) => !r.classes.has('butler-drawer'))
  const skin = nodeSelectors(SKIN).filter((r) => !r.classes.has('butler-drawer'))

  it('能从两边扫出东西(扫描器坏了这条先红,别让下面那条空跑成绿)', () => {
    expect(base.length).toBeGreaterThan(10)
    expect(skin.length).toBeGreaterThan(0)
  })

  it('基座的每个状态组合,皮里都有一条同状态(类集合超集)的节点规则', () => {
    const variants = new Map<string, Set<string>>()
    for (const r of base) {
      const k = variantKey(r.classes)
      if (k) variants.set(k, new Set(k.split('.')))
    }
    const missing = [...variants]
      .filter(([, need]) => !skin.some((s) => [...need].every((c) => s.classes.has(c))))
      .map(([k]) => `.${k}`)
    expect(
      missing,
      '这些状态在手账皮里会被通用节点规则吃成默认色(不报错)。在 shouzhang.css「时间线」段补一条:\n  ' +
        missing.join('\n  ')
    ).toEqual([])
  })

  it('tlClassFor 产出的每个 tl--* 类别,基座和皮里都认识', () => {
    // 上一条只从基座 CSS 往下推;要是有人在 tlClassFor 里加了新类别却**两边 CSS 都没写**,
    // 上一条拦不住(基座里压根没这个组合)。这条从源头直接枚举。
    const fn = /function tlClassFor[\s\S]*?\n}\n/.exec(CHAT_LOG)?.[0] ?? ''
    expect(fn, '找不到 chat-log.ts 里的 tlClassFor —— 改名了的话这条在守空气').not.toBe('')
    const kinds = [...new Set(fn.match(/tl--[\w-]+/g) ?? [])]
    expect(kinds.length).toBeGreaterThan(5)
    const unknown = kinds.filter((k) => !skin.some((s) => s.classes.has(k)))
    expect(unknown, '这些类别手账皮里没有节点规则(正文那行也要写:它的点是刻意藏掉的,藏也得写出来)').toEqual([])
  })
})
