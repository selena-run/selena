// 布局预设那张表的**接线闸**。
//
// 这一族命令的坏法只有一种,而且没有任何报错:**八处接线漏了一处**(清单在 layouts.ts 的
// 头注上)。表现全都是同一句话 —— "设置页里看得见、按下去没反应"。所以这里逐处钉。
//
// 另有两条是表本身的自洽:三条预设的开合两两不同(否则 matchLayout 有歧义),以及每条
// 都写全了四块面板(漏一块的话那块会在预设之间随机残留,下拉常年显示「自定」)。

import { describe, expect, it } from 'vitest'
import {
  LAYOUTS,
  LAYOUT_ACTIONS,
  LAYOUT_IDS,
  isLayoutAction,
  layoutForAction,
  matchLayout,
  type LayoutDef
} from './layouts'
import { PANEL_IDS, type PanelId } from './panels'
import { KEYBIND_ACTIONS, KEYBIND_KINDS, defaultKeybindings } from './store'
import { KEYBIND_LABELS, KEYBIND_SHORT } from './keybinds'
import { DEFAULT_LEADER_KEYS, effectiveLeaderKeys, leaderSteps } from './leader'

/** 每条预设的开合,摊成一个能比较的字符串。 */
const shape = (l: LayoutDef): string => PANEL_IDS.map((id) => `${id}=${l.open[id] ? 1 : 0}`).join(',')

describe('layouts · 表本身', () => {
  it('id 与 action 都不重复', () => {
    expect(new Set(LAYOUT_IDS).size).toBe(LAYOUTS.length)
    expect(new Set(LAYOUT_ACTIONS).size).toBe(LAYOUTS.length)
  })

  it('每条都写全了四块面板', () => {
    // `Record<PanelId, boolean>` 在类型上已经逼着写全,这条守的是**加一块新面板**那一刻:
    // 那时编译器会红,而这条测试会把"红在哪儿"说成人话。
    for (const l of LAYOUTS) {
      for (const id of PANEL_IDS) {
        expect(typeof l.open[id], `预设「${l.label}」没说 ${id} 这块开不开`).toBe('boolean')
      }
    }
  })

  it('三条预设的开合两两不同', () => {
    // 两条一样的话 matchLayout 只会返回排在前面那条 —— 于是排在后面那条**永远选不中**,
    // 点它一下下拉上的名字跳到另一个,读起来像界面坏了。
    const shapes = LAYOUTS.map(shape)
    expect(new Set(shapes).size, `重复的开合组合:${shapes.join(' | ')}`).toBe(LAYOUTS.length)
  })

  it('名字与说明都不为空', () => {
    for (const l of LAYOUTS) {
      expect(l.label.length, `${l.id} 没有名字`).toBeGreaterThan(0)
      expect(l.hint.length, `${l.id} 没有说明 —— 设置页那张表是平铺的,没有说明就得先按一次才知道它干什么`).toBeGreaterThan(0)
    }
  })
})

describe('layouts · 守卫与查表', () => {
  it('isLayoutAction 认得每条、挡得住别的', () => {
    for (const a of LAYOUT_ACTIONS) expect(isLayoutAction(a)).toBe(true)
    for (const junk of ['layout-nope', 'toggle-terminal', '', 'layout', null, undefined, 42, {}]) {
      expect(isLayoutAction(junk), `${String(junk)} 不该被放行`).toBe(false)
    }
  })

  it('layoutForAction 回环;不认识的给 undefined', () => {
    for (const l of LAYOUTS) expect(layoutForAction(l.action)).toBe(l)
    expect(layoutForAction('layout-nope')).toBeUndefined()
  })
})

describe('layouts · matchLayout', () => {
  it('每条预设自己的开合都能被认出来', () => {
    for (const l of LAYOUTS) expect(matchLayout({ ...l.open })?.id).toBe(l.id)
  })

  it('判据是四块**全对**,不是"包含"', () => {
    // 「开发」= 工具条 + 右侧。在它基础上多开一块终端,就**不该**再显示成「开发」——
    // 一个"当前值"控件显示着一个按下去还会变的值,是这块界面唯一不能犯的错。
    const dev = LAYOUTS.find((l) => l.id === 'dev')!
    expect(matchLayout({ ...dev.open, terminal: !dev.open.terminal })).toBeNull()
  })

  it('不对应任何预设时给 null(下拉上的「自定」)', () => {
    // 只开历史栏 —— 三条预设里没有这一套(专注全关、开发是工具条+右侧、全开是四块)。
    const custom = Object.fromEntries(PANEL_IDS.map((id) => [id, id === 'history'])) as Record<PanelId, boolean>
    expect(matchLayout(custom)).toBeNull()
  })
})

describe('layouts · 八处接线', () => {
  it('① 每条都是可改绑动作(KEYBIND_ACTIONS)', () => {
    for (const a of LAYOUT_ACTIONS) expect(KEYBIND_ACTIONS, `${a} 没并进 KEYBIND_ACTIONS`).toContain(a)
  })

  it('② 每条都是 global(哪个 view 拿着焦点都按得动)', () => {
    // 「专注」要做的第一件事就是把右侧那块原生预览视图收掉,而按下它的那一刻焦点常常
    // 正在那块 view 里 —— 归 context 的话它在最该用的那一刻按不动。
    for (const a of LAYOUT_ACTIONS) expect(KEYBIND_KINDS[a], `${a} 不是 global`).toBe('global')
  })

  it('③ 默认不占直接键(⌘1/2/3 那三族已经整族给了标签条)', () => {
    // 两个平台都验:defaultKeybindings 是按平台现算的,而空串这条在两边都该成立。
    for (const platform of ['darwin', 'win32']) {
      const kb = defaultKeybindings(platform)
      for (const a of LAYOUT_ACTIONS) {
        expect(kb[a], `${a} 在 ${platform} 上抢了一记直接键 —— 理由见 layouts.ts 的 leaderKey`).toBe('')
      }
    }
  })

  it('④ 两张中文名表都补齐了', () => {
    for (const l of LAYOUTS) {
      expect(KEYBIND_LABELS[l.action], `${l.action} 没有长名`).toContain(l.label)
      // 短名进的是 which-key 那一屏(并排的方块),必须**只有名字**、不带说明。
      expect(KEYBIND_SHORT[l.action]).toBe(l.label)
    }
  })

  it('⑤ 前缀键路径进了 DEFAULT_LEADER_KEYS,而且和表里写的一致', () => {
    for (const l of LAYOUTS) expect(DEFAULT_LEADER_KEYS[l.action]).toBe(l.leaderKey)
  })

  it('⑤b 三条都在面板组(`w`)底下,而且各自的末段互不相同', () => {
    // 同组是刻意的:它们和四块面板操作的是同一个对象。真正的冲突(一个键既是组又是叶子)
    // 由 leader.test.ts 全局把关,这里只钉"它们没被顺手挪出面板组"。
    const tails = LAYOUTS.map((l) => {
      const steps = leaderSteps(l.leaderKey)
      expect(steps[0], `${l.id} 不在面板组里`).toBe('w')
      expect(steps.length, `${l.id} 的路径不是两段`).toBe(2)
      return steps[1]
    })
    expect(new Set(tails).size).toBe(LAYOUTS.length)
  })

  it('⑤c 没有用户覆盖时,生效的前缀路径就是表里那条', () => {
    // effectiveLeaderKeys 会把不合格的路径默默丢掉(coerceLeaderKeys 那一层)——
    // 丢掉的表现是"设置页里第二列是空的",而那没有任何报错。
    const eff = effectiveLeaderKeys({})
    for (const l of LAYOUTS) expect(eff[l.action], `${l.action} 的前缀路径被丢掉了`).toBe(l.leaderKey)
  })
})
