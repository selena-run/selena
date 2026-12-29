import { describe, it, expect } from 'vitest'
import { BUILTIN_SKINS, DEFAULT_SKIN_ID, fillMe, findBuiltinSkin, isSkinIdShape, resolveBrand, resolveSkin } from './skin-catalog'
import { chatelaineTagline } from './profile'

describe('resolveSkin —— 目录里没有就画 selena', () => {
  it('有就用它', () => {
    const mint = { id: 'mint', name: '薄荷', modes: ['light' as const], bootBg: { light: '#fff', dark: '#000' } }
    expect(resolveSkin([...BUILTIN_SKINS, mint], 'mint')).toBe(mint)
    expect(findBuiltinSkin('selena').id).toBe('selena')
  })
  it('没有(插件停用 / 卸载 / 没过闸)、undefined 都回落默认皮', () => {
    expect(findBuiltinSkin('not-installed').id).toBe(DEFAULT_SKIN_ID)
    expect(findBuiltinSkin(undefined).id).toBe(DEFAULT_SKIN_ID)
    expect(resolveSkin([], 'x').id).toBe(DEFAULT_SKIN_ID)
  })
})

describe('内置表', () => {
  it('id 唯一、形状合法、默认皮排第一(它是 brand 的兜底)', () => {
    const ids = BUILTIN_SKINS.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.every(isSkinIdShape)).toBe(true)
    expect(ids[0]).toBe(DEFAULT_SKIN_ID)
  })
  it('带 {me} 的句子都配了没名字那一句(否则没填名字时会露出半句「\'s Chatelaine」)', () => {
    for (const s of BUILTIN_SKINS) {
      const b = s.brand
      if (b?.tagline?.includes('{me}')) expect(b.taglineNoName, `${s.id}.taglineNoName`).toBeTruthy()
      if (b?.butlerHeader?.sub.includes('{me}')) expect(b.butlerHeader.subNoName, `${s.id}.subNoName`).toBeTruthy()
    }
  })
})

describe('resolveBrand —— 模板和原来的 TS 函数逐字一致', () => {
  // 原来 selena 的题注是 profile.ts 里的函数;改成 JSON 能写的模板之后,有名字 / 没名字
  // 两种情况都必须和原函数输出一字不差 —— 用户看到的东西不能变。(另一个用 {me} 模板的皮
  // 搬成外观插件以后,它那条对照跟着清单搬进了插件自己的测试。)
  it('selena', () => {
    for (const me of ['Ada', '', '张三']) {
      const b = resolveBrand(findBuiltinSkin('selena'), me)
      expect(b.tagline).toBe(chatelaineTagline(me))
      expect(b.butlerHeader.sub).toBe(chatelaineTagline(me))
    }
  })

  it('缺字段回落 selena 那份;tagline 和它的 NoName 成对回落', () => {
    const b = resolveBrand({ id: 'bare', name: 'Bare', modes: ['light'], bootBg: { light: '#fff', dark: '#000' } }, '')
    expect(b.wordmark).toBe('Selena')
    expect(b.tagline).toBe('Your Chatelaine')
    // 皮给了不带 {me} 的 tagline、没给 NoName:没名字时也用它,不会借 selena 的「Your Chatelaine」
    const c = resolveBrand({ id: 'c', name: 'C', modes: ['light'], bootBg: { light: '#fff', dark: '#000' }, brand: { tagline: '固定' } }, '')
    expect(c.tagline).toBe('固定')
  })

  it('fillMe 单趟替换:名字里带 {me} 不会再展开', () => {
    expect(fillMe('{me}!', 'x', '{me}')).toBe('{me}!')
    expect(fillMe('{me}!', 'x', '')).toBe('x')
  })
})
