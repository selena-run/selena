// css-selector-list.mjs 的自测。它判错时**没有任何断言会红**:对比度探针拿到两截废选择器,
// 皮肤里用 :is() 写的覆盖悄悄并不上,照旧按基座报红(或者更糟:基座本来不红,皮肤 :is() 里
// 新写的低对比色根本没被扫到)。所以要进 verify。
import { describe, expect, it } from 'vitest'
import { expandIs, flattenSelectorList, splitSelectorList } from './css-selector-list.mjs'

describe('splitSelectorList · 只在深度 0 的逗号处切', () => {
  it('普通列表照常切', () => {
    expect(splitSelectorList('.a, .b ,.c')).toEqual(['.a', '.b', '.c'])
  })
  it(':is() / :not() 里的逗号不切', () => {
    expect(splitSelectorList(":root[data-skin='x'] :is(.a, .b), .c:not(.d, .e)")).toEqual([
      ":root[data-skin='x'] :is(.a, .b)",
      '.c:not(.d, .e)'
    ])
  })
  it('属性值引号里的逗号不切', () => {
    expect(splitSelectorList(`[data-x='a,b'], [data-y="c,(d"]`)).toEqual([`[data-x='a,b']`, `[data-y="c,(d"]`])
  })
})

describe('expandIs · 展开成能并到基座选择器上的平铺选择器', () => {
  it('复现用例(2026-12-09):倒影皮用 :is() 覆盖 .titlebar__badge-dot', () => {
    // 这一条就是当时在副本里复现 bug 的那条临时覆盖。修之前它被切成
    // `…:is(.titlebar__badge-dot` 和 `.zz-never)`,探针照报 3.84。
    expect(flattenSelectorList(":root[data-skin='ink'] :is(.titlebar__badge-dot, .zz-never)")).toEqual([
      ":root[data-skin='ink'] .titlebar__badge-dot",
      ":root[data-skin='ink'] .zz-never"
    ])
  })
  it('手账皮真实形状:多行 + 备选项里带 :not(a, b)', () => {
    expect(
      flattenSelectorList(":root[data-skin='journal'] :is(\n    .settings, .perm-card:not(.perm-card--danger, .x),\n .filepeek\n  )")
    ).toEqual([
      ":root[data-skin='journal'] .settings",
      ":root[data-skin='journal'] .perm-card:not(.perm-card--danger, .x)",
      ":root[data-skin='journal'] .filepeek"
    ])
  })
  it('贴在复合选择器上、备选项是属性 ⇒ 拼成同一个复合选择器', () => {
    expect(expandIs(":root[data-skin='s']:is([data-h='k1'], [data-h='k3']) .line")).toEqual([
      ":root[data-skin='s'][data-h='k1'] .line",
      ":root[data-skin='s'][data-h='k3'] .line"
    ])
  })
  it('多个 :is() / :where() 做笛卡尔积', () => {
    expect(expandIs(':where(.a, .b) :is(.c, .d)')).toEqual(['.a .c', '.a .d', '.b .c', '.b .d'])
  })
  it('嵌套 :is() 逐层展开', () => {
    expect(expandIs('.p :is(.a, :is(.b, .c))')).toEqual(['.p .a', '.p .b', '.p .c'])
  })
  it('贴着写、备选项以标签名开头或带组合符 ⇒ 拼不出等价选择器,原样留着', () => {
    expect(expandIs('.x:is(div, .y)')).toEqual(['.x:is(div, .y)'])
    expect(expandIs('.x:is(.y > .z, .w)')).toEqual(['.x:is(.y > .z, .w)'])
  })
  it(':not() / :has() 不展开', () => {
    expect(expandIs('.a:not(.b, .c)')).toEqual(['.a:not(.b, .c)'])
    expect(expandIs('.a:has(.b, .c)')).toEqual(['.a:has(.b, .c)'])
  })
})
