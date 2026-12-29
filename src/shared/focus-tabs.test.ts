import { describe, expect, it } from 'vitest'
import { directKeyAt, followFocus, homeLayer, RIGHT_TAB_LAYERS, TABLESS_LAYERS, tabFamilyAt } from './focus-tabs'
import { CONCRETE_LAYER_IDS, type ConcreteLayerId } from './layers'
import { defaultKeybindings, KEYBIND_ACTIONS } from './store'

const on = (...l: ConcreteLayerId[]): ConcreteLayerId[] => ['global', ...l]
/** 对话那一边,和哪一排标签都不沾的地方(通知中心):说的都是对话。 */
const CHAT_SIDE: readonly ConcreteLayerId[] = ['global', 'composer', 'chat', 'perm', 'ask', 'history', 'notif']
const MAC = defaultKeybindings('darwin')
const WIN = defaultKeybindings('win32')

// 焦点在哪一块 → 三记各是什么。
const TABLE: readonly (readonly [layers: readonly ConcreteLayerId[], num: string, close: string, reopen: string])[] = [
  [CHAT_SIDE, 'select-tab', 'close-tab', 'reopen-tab'],
  [RIGHT_TAB_LAYERS, 'select-right-tab', 'close-right-tab', 'reopen-right-tab'],
  [TABLESS_LAYERS, 'select-tab', 'close-panel', 'reopen-tab']
]

describe('★ ⌘1–9 / ⌘W / ⇧⌘T 跟着焦点走', () => {
  for (const [layers, num, close, reopen] of TABLE) {
    it(`${layers.join('、')}:${num} / ${close} / ${reopen}`, () => {
      for (const l of layers) {
        const got = (['select-tab', 'close-tab', 'reopen-tab'] as const).map((a) => followFocus(a, on(l)))
        expect(got, l).toEqual([num, close, reopen])
      }
    })
  }

  it('每一层都在表里算过一次,没有漏的、没有两头都占的', () => {
    // 这几层是叠在别的上面的,或者说的是同一块(见 homeLayer)。
    const stacked: ConcreteLayerId[] = ['minibuffer', 'helm', 'scroll', 'task-text']
    const seen = [...CHAT_SIDE, ...RIGHT_TAB_LAYERS, ...TABLESS_LAYERS, ...stacked]
    expect(seen.length).toBe(new Set(seen).size)
    expect([...seen].sort()).toEqual([...CONCRETE_LAYER_IDS].sort())
  })

  it('别的命令一条都不换;没有命令还是没有', () => {
    const moves = ['select-tab', 'close-tab', 'reopen-tab']
    for (const l of CONCRETE_LAYER_IDS)
      for (const a of KEYBIND_ACTIONS) if (!moves.includes(a)) expect(followFocus(a, on(l)), `${a} @ ${l}`).toBe(a)
    expect(followFocus(null, on('editor'))).toBeNull()
  })

  it('★ 开着底栏、搜索面板时仍算在原来那块地方', () => {
    for (const top of ['minibuffer', 'helm'] as const) {
      expect(homeLayer(on('editor', top))).toBe('editor')
      expect(followFocus('close-tab', on('doc', top))).toBe('close-right-tab')
      expect(followFocus('close-tab', on('terminal', top))).toBe('close-panel')
    }
  })

  it('★ 助理里不管落在哪一格都是助理', () => {
    for (const inner of ['composer', 'chat', 'scroll'] as const) {
      expect(homeLayer(on('butler', inner)), inner).toBe('butler')
      expect(followFocus('close-tab', on('butler', inner)), inner).toBe('close-panel')
    }
  })
})

describe('编号亮哪一排', () => {
  it('★ ⌘ 在右侧亮右侧那排,别处亮对话;⌘⌥ 永远是项目', () => {
    for (const [kb, mods, proj] of [
      [MAC, { meta: true }, { meta: true, alt: true }],
      [WIN, { ctrl: true }, { ctrl: true, alt: true }]
    ] as const) {
      expect(tabFamilyAt(mods, kb, on('composer'))).toBe('chat')
      expect(tabFamilyAt(mods, kb, on('editor'))).toBe('right')
      expect(tabFamilyAt(mods, kb, on('terminal'))).toBe('chat')
      expect(tabFamilyAt(proj, kb, on('editor'))).toBe('project')
    }
  })

  it('没绑键的那几种按法什么都不亮', () => {
    expect(tabFamilyAt({}, MAC, on('editor'))).toBeNull()
    expect(tabFamilyAt({ ctrl: true }, MAC, on('editor'))).toBeNull()
    expect(tabFamilyAt({ alt: true }, MAC, on('composer'))).toBeNull()
  })

  it('用户给右侧那排绑过键:在哪儿按都亮右侧', () => {
    const kb = { ...MAC, 'select-right-tab': 'ctrl+num' }
    for (const l of ['composer', 'editor', 'terminal'] as const) expect(tabFamilyAt({ ctrl: true }, kb, on(l)), l).toBe('right')
    expect(tabFamilyAt({ meta: true }, kb, on('composer'))).toBe('chat')
  })
})

describe('directKeyAt —— 提示里画哪一记', () => {
  it('★ 焦点在哪边,哪边画直接键;另一边没有', () => {
    expect(directKeyAt('select-tab', MAC, on('composer'))).toBe('meta+num')
    expect(directKeyAt('select-right-tab', MAC, on('composer'))).toBe('')
    expect(directKeyAt('select-tab', MAC, on('editor'))).toBe('')
    expect(directKeyAt('select-right-tab', MAC, on('editor'))).toBe('meta+num')
  })

  it('自己有键的先画自己的', () => {
    expect(directKeyAt('close-right-tab', MAC, on('editor'))).toBe(MAC['close-right-tab'])
    expect(directKeyAt('close-right-tab', { ...MAC, 'close-right-tab': '' }, on('editor'))).toBe('meta+w')
    expect(directKeyAt('close-panel', MAC, on('terminal'))).toBe('meta+w')
    expect(directKeyAt('close-panel', MAC, on('composer'))).toBe('')
  })

  it('★ 画的键按下去就是这一条', () => {
    for (const kb of [MAC, WIN])
      for (const l of CONCRETE_LAYER_IDS)
        for (const a of ['select-tab', 'close-tab', 'reopen-tab', 'select-right-tab', 'close-right-tab', 'reopen-right-tab', 'close-panel'] as const) {
          const key = directKeyAt(a, kb, on(l))
          if (!key) continue
          const bound = KEYBIND_ACTIONS.filter((x) => kb[x] === key)
          expect(bound.map((x) => followFocus(x, on(l))), `${a} @ ${l}`).toContain(a)
        }
  })
})
