// @vitest-environment jsdom
//
// 折叠可见性判据(reveal-fold.ts)。
//
// ⚠️ **这里量不了真的布局,几何是我喂进去的。** jsdom 没有布局引擎:所有
// `getBoundingClientRect()` 恒返回全 0,`overflow: hidden` 这条简写也**不会**被展开成
// `overflowX/Y`(实测:`getComputedStyle(el).overflowY === 'visible'`,而真 Chromium 给
// `'hidden'`)。所以下面每一条都手动写死矩形、手动写长写法的 `style.overflowY` ——
// 补的是环境的洞,不是把判据换成一个假的。
//
// 于是分工是:**判据本身**(哪一档算折叠、返回哪一层)在这儿钉死,因为它错了不报错,
// 只是查找栏上多一句 / 少一句「在折叠里」;**它接的是不是真的 `.toolbody__clip`**
// 由 e2e/findbar-probe.mjs 的 C 组在真 Electron 里钉。两头都要有,少哪头都能悄悄坏:
// 只有单测 ⇒ 类名改了没人知道;只有探针 ⇒ 边界情形(挨着边、嵌套、0×0)没人覆盖。
//
// ── 变异核对(2026-09-04 逐条实跑,每一条都只红了对应那一条)────────────────
//   `gone` 分支删掉                     → ★ 0×0 的矩形一律算折叠
//   `overlaps` 严格不等号改成 `>=`/`<=` → ★ 只挨着边不算交叠
//   `clipsOverflow` 放宽成 `!== visible`→ ★ overflow:auto 不算折叠
//   不看矩形、见到裁切容器就 return     → ★ 同一张卡里看得见那一截不算折叠
//   `openDetailsAt` 开完一个就 break    → ★ 嵌套的两层都要开
//   `openDetailsAt` 恒 `return true`    → 本来就开着时返回 false / ★ 走到 scope 就停
//   `foldCardOf` 原地返回不往上退       → ★ 退到父元素 / 只退一层 / find-chat 那三条记号
//   `foldCardOf` 不管 scope 边界        → ★ 父元素就是 scope 时退回自己 / 父元素在 scope 外

import { beforeEach, describe, expect, it } from 'vitest'
import { clipperOf, foldCardOf, openDetailsAt } from './reveal-fold'

/** 给元素喂一个矩形 —— jsdom 里它恒是全 0,不喂的话所有几何判断都在对 0 做算术。 */
function rect(el: Element, x: number, y: number, w: number, h: number): void {
  el.getBoundingClientRect = () => new DOMRect(x, y, w, h)
}

/** 造一个裁切容器。⚠️ 长写法:jsdom 不展开 `overflow` 简写(见文件头)。 */
function clip(el: HTMLElement, axis: 'overflowY' | 'overflowX' = 'overflowY'): HTMLElement {
  el.style[axis] = 'hidden'
  return el
}

function div(parent: Element): HTMLDivElement {
  const el = document.createElement('div')
  parent.appendChild(el)
  return el
}

let scope: HTMLElement

beforeEach(() => {
  document.body.innerHTML = ''
  scope = document.createElement('div')
  document.body.appendChild(scope)
})

describe('openDetailsAt:收着的思考块就地展开', () => {
  it('把没 open 的 details 打开,并报"确实动了手"', () => {
    const d = document.createElement('details')
    scope.appendChild(d)
    const hit = div(d)
    expect(d.open).toBe(false)
    expect(openDetailsAt(hit, scope)).toBe(true)
    expect(d.open).toBe(true)
  })

  it('★ 嵌套的两层都要开 —— 只开最外面那层,里面照样看不见', () => {
    const outer = document.createElement('details')
    scope.appendChild(outer)
    const inner = document.createElement('details')
    outer.appendChild(inner)
    const hit = div(inner)
    openDetailsAt(hit, scope)
    expect([outer.open, inner.open], '沿途每一个都要开,不能找到一个就收工').toEqual([true, true])
  })

  it('本来就开着的时候返回 false —— 谎报"动过手"会让上面白重算一次布局', () => {
    const d = document.createElement('details')
    d.open = true
    scope.appendChild(d)
    expect(openDetailsAt(div(d), scope)).toBe(false)
  })

  it('★ 走到 scope 就停 —— 对话记录外面那些折叠块不归 ⌘F 管', () => {
    const outside = document.createElement('details')
    document.body.appendChild(outside)
    outside.appendChild(scope)
    const hit = div(scope)
    expect(openDetailsAt(hit, scope)).toBe(false)
    expect(outside.open, '把整块对话记录的外层折叠也掰开了').toBe(false)
  })

  it('传文本节点(命中落在字上,不是元素上)照样往上走', () => {
    const d = document.createElement('details')
    scope.appendChild(d)
    const t = document.createTextNode('命中在这儿')
    d.appendChild(t)
    expect(openDetailsAt(t, scope)).toBe(true)
    expect(d.open).toBe(true)
  })
})

describe('clipperOf:这一个命中被谁裁掉了', () => {
  it('没有裁切祖先 —— null,照常滚过去', () => {
    const hit = div(scope)
    rect(hit, 0, 500, 100, 20)
    expect(clipperOf(hit, scope, new DOMRect(0, 500, 100, 20))).toBe(null)
  })

  it('命中落在被裁掉的那一截(整个在容器矩形外)—— 返回那个容器', () => {
    const card = clip(div(scope))
    rect(card, 0, 100, 400, 214) // 工具卡裁到 214px
    const hit = div(card)
    const box = new DOMRect(0, 400, 60, 20) // 第 300 行:在 DOM 里,画不出来
    rect(hit, 0, 400, 60, 20)
    expect(clipperOf(hit, scope, box)).toBe(card)
  })

  it('★ 同一张卡里**看得见**那一截不算折叠 —— 判成折叠是反过来的假话', () => {
    // 判据必须是"**这一个命中**被裁掉了吗",不是"这个容器裁了东西吗"。
    // 用 `scrollHeight > clientHeight` 写的话这一条会红:卡片确实裁了下半截,
    // 但命中在前三行、就在眼前 —— 那时栏上跳出「在折叠里」,人会去找一个不存在的折叠。
    const card = clip(div(scope))
    rect(card, 0, 100, 400, 214)
    const hit = div(card)
    const box = new DOMRect(0, 120, 60, 20)
    rect(hit, 0, 120, 60, 20)
    expect(clipperOf(hit, scope, box)).toBe(null)
  })

  it('★ 只挨着边不算交叠 —— 那是"刚好被裁掉的第一行",一个像素都看不见', () => {
    const card = clip(div(scope))
    rect(card, 0, 100, 400, 214)
    const hit = div(card)
    const box = new DOMRect(0, 314, 60, 20) // top 正好 = 卡片 bottom
    rect(hit, 0, 314, 60, 20)
    expect(clipperOf(hit, scope, box)).toBe(card)
  })

  it('★ overflow:auto 不算折叠 —— 那种是滚过去就看得见的,归滚动那条路管', () => {
    const box_ = div(scope)
    box_.style.overflowY = 'auto'
    rect(box_, 0, 100, 400, 200)
    const hit = div(box_)
    const box = new DOMRect(0, 900, 60, 20)
    rect(hit, 0, 900, 60, 20)
    expect(clipperOf(hit, scope, box), 'auto/scroll 被当成裁切 ⇒ 长对话里到处都是「在折叠里」').toBe(
      null,
    )
  })

  it('横向裁切也算(代码块那类)', () => {
    const card = clip(div(scope), 'overflowX')
    rect(card, 0, 100, 400, 200)
    const hit = div(card)
    const box = new DOMRect(900, 120, 60, 20)
    rect(hit, 900, 120, 60, 20)
    expect(clipperOf(hit, scope, box)).toBe(card)
  })

  it('★ 0×0 的矩形一律算折叠 —— 那是"没参与布局",几何上的"包含"是假的', () => {
    // 没展开的 <details> 里就是这个形状。这一条守的是 `gone` 那个分支:摘掉它以后
    // 下面这个 0×0 的点在几何上"落在容器里" ⇒ 判成看得见 ⇒ 退回"界面纹丝不动"。
    const card = clip(div(scope))
    rect(card, 0, 0, 400, 200)
    const hit = div(card)
    const box = new DOMRect(10, 10, 0, 0)
    rect(hit, 10, 10, 0, 0)
    expect(clipperOf(hit, scope, box)).toBe(card)
  })

  it('★ 嵌套两层裁切时返回**最内层** —— 人该被带到那张卡,不是整条时间线', () => {
    const outer = clip(div(scope))
    rect(outer, 0, 0, 400, 600)
    const inner = clip(div(outer))
    rect(inner, 0, 100, 400, 214)
    const hit = div(inner)
    const box = new DOMRect(0, 400, 60, 20) // 在 inner 外、在 outer 里
    rect(hit, 0, 400, 60, 20)
    expect(clipperOf(hit, scope, box)).toBe(inner)
  })

  it('scope 自己不算(它就是滚动容器,裁切是它的本职)', () => {
    clip(scope)
    rect(scope, 0, 0, 400, 600)
    const hit = div(scope)
    const box = new DOMRect(0, 9000, 60, 20)
    rect(hit, 0, 9000, 60, 20)
    expect(clipperOf(hit, scope, box), '把滚动容器本身当折叠 ⇒ 每一个屏幕外的命中都成了折叠').toBe(
      null,
    )
  })
})

describe('foldCardOf:描边该框住的是"卡",不是裁切容器', () => {
  // 用户 2026-09-04:「高亮框没有包含"展开更多"部分」。截图核对过:框在 `.toolbody__clip`
  // 上时那圈边正好切在「展开全部」按钮的上沿(e2e/_fold-shot 那两张)。

  it('★ 退到父元素 —— 「展开全部」是裁切容器的**兄弟**,不是它的孩子', () => {
    const card = div(scope) // = .toolbody.is-clipped
    const clipper = clip(div(card)) // = .toolbody__clip
    const more = div(card) // = .toolbody__more(「展开全部」)
    expect(foldCardOf(clipper, scope)).toBe(card)
    expect(card.contains(more) && !clipper.contains(more), '前提:那颗按钮在裁切容器外面').toBe(true)
  })

  it('★ 父元素就是 scope 时退回自己 —— 不许把整块对话记录框起来', () => {
    const clipper = clip(div(scope))
    expect(foldCardOf(clipper, scope)).toBe(clipper)
  })

  it('父元素在 scope 外面时也退回自己(裁切容器就挂在 scope 上那种)', () => {
    const outside = document.createElement('div')
    document.body.appendChild(outside)
    const clipper = clip(div(outside))
    expect(foldCardOf(clipper, scope)).toBe(clipper)
  })

  it('只退**一层** —— 再往上就框到别的格上去了', () => {
    const row = div(scope)
    const card = div(row)
    const clipper = clip(div(card))
    expect(foldCardOf(clipper, scope)).toBe(card)
  })
})
