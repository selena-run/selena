import { describe, it, expect } from 'vitest'
import { defaultKeybindings, familyForMods, TAB_NUM_ACTION, type KeybindAction } from './store'

// 标签编号「按住才亮、松开就灭」的判断规则。
//
// 为什么这条非得有单测:主进程数键盘那一路**没有 e2e** —— CDP 派发的按键不经过
// before-input-event(offline.mjs P7 那条注释里已实测过),所以整套 e2e 里一条键盘快捷键
// 都跑不到。用户报的「切完编号赖着不走」根因就在这条路上,规则本身只能在这里保住。

const mac = (): Record<KeybindAction, string> => defaultKeybindings('darwin')
const win = (): Record<KeybindAction, string> => defaultKeybindings('win32')

describe('familyForMods', () => {
  it('mac 默认键位:⌘ → 对话,⌘⌥ → 项目;右侧那排出厂没有自己的键', () => {
    const kb = mac()
    expect(familyForMods({ meta: true }, kb)).toBe('chat')
    expect(familyForMods({ meta: true, alt: true }, kb)).toBe('project')
    expect(familyForMods({ ctrl: true }, kb)).toBeNull()
  })

  it('★ 没绑键的那一族哪种按法都对不上;用户给它绑了就照认', () => {
    for (const kb of [mac(), win()]) {
      expect(kb['select-right-tab']).toBe('')
      for (let m = 0; m < 16; m++) {
        const mods = { meta: !!(m & 1), ctrl: !!(m & 2), alt: !!(m & 4), shift: !!(m & 8) }
        expect(familyForMods(mods, kb), JSON.stringify(mods)).not.toBe('right')
      }
    }
    const own = { ...mac(), 'select-right-tab': 'ctrl+num' }
    expect(familyForMods({ ctrl: true }, own)).toBe('right')
    expect(familyForMods({ meta: true }, own)).toBe('chat')
  })

  // 右侧那一族出厂没有直接键。空着的绑定要是被当成「什么都不按也算」,编号会一直亮着。
  it('★ 右侧那一族不亮:mac 上 ⌃ 按着是在攒数字参数,别处 ⌃⇧ 也空着', () => {
    expect(mac()['select-right-tab']).toBe('')
    expect(win()['select-right-tab']).toBe('')
    expect(familyForMods({ ctrl: true }, mac())).toBeNull()
    expect(familyForMods({ ctrl: true, shift: true }, win())).toBeNull()
    expect(familyForMods({}, mac())).toBeNull()
  })

  it('自己绑回去的照样亮', () => {
    expect(familyForMods({ ctrl: true }, { ...mac(), 'select-right-tab': 'ctrl+num' })).toBe('right')
  })

  // ★ 这一条是那次让位的**回归**:裸 ⌥ 必须不亮任何一族,否则 tab-numbers 会在捕获阶段
  //   把 ⌥1–⌥4 吞掉(它按 `familyFor(e)` 判要不要吞),而 magit 那边就又是"按了没反应"。
  it('★ 裸 ⌥ 不属于任何一族 —— 它是让给 magit 的', () => {
    expect(familyForMods({ alt: true }, mac())).toBeNull()
    expect(familyForMods({ alt: true }, win())).toBeNull()
  })

  it('一个修饰键都没按 = 灭(松手那一刻走的就是这条)', () => {
    expect(familyForMods({}, mac())).toBeNull()
    expect(familyForMods({ meta: false, alt: false }, mac())).toBeNull()
  })

  it('没绑到任何一族的组合不亮(⇧ 单独、⌥ 单独都不是)', () => {
    const kb = mac()
    expect(familyForMods({ shift: true }, kb)).toBeNull()
    expect(familyForMods({ alt: true }, kb)).toBeNull()
    // ⌘⇧ 是「上一个项目」那类单键绑定,不是编号族
    expect(familyForMods({ meta: true, shift: true }, kb)).toBeNull()
  })

  it('非 mac 上「⌘ 的位置」是 Ctrl', () => {
    const kb = win()
    expect(familyForMods({ ctrl: true }, kb)).toBe('chat')
    expect(familyForMods({ ctrl: true, alt: true }, kb)).toBe('project')
    expect(familyForMods({ meta: true }, kb)).toBeNull() // Win 键没绑
  })

  it('用户改过键位就跟着改 —— 不是写死的 ⌘/⌥', () => {
    // 把「切换第 N 个对话」改绑成 ⌃1-9(设置→快捷键里录得出来的形状)
    const kb = { ...mac(), 'select-tab': 'ctrl+num' }
    expect(familyForMods({ ctrl: true }, kb)).toBe('chat')
    expect(familyForMods({ meta: true }, kb)).toBeNull() // 老键位不该再亮
  })

  it('修饰键顺序无关 —— 签名是规范化过的', () => {
    const kb = mac()
    expect(familyForMods({ alt: true, meta: true }, kb)).toBe('project')
    expect(familyForMods({ meta: true, alt: true }, kb)).toBe('project')
  })

  it('三族各自对应一个 family 绑定,没有重叠', () => {
    const actions = Object.values(TAB_NUM_ACTION)
    expect(new Set(actions).size).toBe(actions.length)
    // 默认键位下绑着的那几族修饰键组合互不相同(否则「按哪个键亮哪条」就是假的)
    const kb = mac()
    const sigs = actions.map((a) => kb[a]).filter(Boolean)
    expect(new Set(sigs).size).toBe(sigs.length)
  })
})
