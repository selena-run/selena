// @vitest-environment jsdom
//
// 弹出菜单里的键盘导航(ui-shared 的 menuNavKeyDown)。
//
// 为什么值得一份单测:这块东西**在 e2e 里看不见**。焦点落在哪一颗按钮上,截图和 DOM 断言
// 都读不出"用户感觉得到"这件事;而三条真实的报障全都是焦点问题 ——
//   ① Tab 走到菜单末尾之后焦点出了窗口(Electron 里表现成"键盘从此不响应");
//   ② 打开模型菜单后 ↓ 不动(根本没有导航);
//   ③ 用心程度那条轨要的是"挪一格 = 切一档",不是"挪完再补一记 Enter"。
// 这三条各对应下面一组用例。
//
// 跟着 project-toolbar.test.tsx 的做法:文件级 docblock 单开 jsdom、不引 @testing-library。
// ⚠️ ui-shared 在**模块加载时**就读 window.api.platform,所以桥必须在 import 之前立好 ——
//    静态 import 会被提到文件顶,只能动态 import。

import { beforeEach, describe, expect, it, vi } from 'vitest'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

const { menuNavKeyDown } = await import('./ui-shared')

// ── 造一棵菜单 ────────────────────────────────────────────────────────────────
// 形状照 ModelPicker:根里有触发按钮、一列选项(竖)、一条档位轨(横)。
function mount(optCount = 3, dotCount = 4): {
  root: HTMLElement
  trigger: HTMLElement
  opts: HTMLElement[]
  dots: HTMLElement[]
} {
  document.body.innerHTML = ''
  const root = document.createElement('div')
  root.className = 'picker'
  const trigger = document.createElement('button')
  trigger.className = 'picker__btn'
  root.append(trigger)
  const menu = document.createElement('div')
  menu.className = 'picker__menu picker__menu--model'
  for (let i = 0; i < optCount; i++) {
    const b = document.createElement('button')
    b.className = 'picker__opt'
    b.textContent = `opt${i}`
    menu.append(b)
  }
  const track = document.createElement('div')
  track.className = 'modes__effort'
  for (let i = 0; i < dotCount; i++) {
    const b = document.createElement('button')
    b.className = 'effort__dot'
    track.append(b)
  }
  menu.append(track)
  root.append(menu)
  document.body.append(root)
  return {
    root,
    trigger,
    opts: [...root.querySelectorAll<HTMLElement>('.picker__opt')],
    dots: [...root.querySelectorAll<HTMLElement>('.effort__dot')]
  }
}

const GROUPS = [
  { sel: '.picker__menu--model .picker__opt', axis: 'col' as const },
  { sel: '.modes__effort .effort__dot', axis: 'row' as const }
]

/** 造一记假的 React KeyboardEvent —— 只带 menuNavKeyDown 真正会看的那几样。 */
function press(
  root: HTMLElement,
  key: string,
  mods: { ctrl?: boolean; shift?: boolean; meta?: boolean; alt?: boolean; composing?: boolean } = {}
): { prevented: boolean; stopped: boolean } {
  const base = {
    key,
    ctrlKey: mods.ctrl === true,
    metaKey: mods.meta === true,
    altKey: mods.alt === true,
    shiftKey: mods.shift === true,
    isComposing: mods.composing === true
  }
  let prevented = false
  let stopped = false
  const e = {
    ...base,
    currentTarget: root,
    nativeEvent: base as unknown as KeyboardEvent,
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => {
      stopped = true
    }
  }
  menuNavKeyDown(e as unknown as Parameters<typeof menuNavKeyDown>[0], GROUPS)
  return { prevented, stopped }
}

beforeEach(() => {
  // scrollIntoView 在 jsdom 里没有实现,而导航每走一步都会调它。
  Element.prototype.scrollIntoView = vi.fn()
})

describe('竖列表:↑↓ / ⌃N ⌃P', () => {
  it('焦点还在触发按钮上时,任何方向键都读作「走进菜单」', () => {
    const m = mount()
    m.trigger.focus()
    const r = press(m.root, 'ArrowDown')
    expect(document.activeElement).toBe(m.opts[0])
    expect(r.prevented).toBe(true)
  })

  it('在选项之间走,⌃N/⌃P 与 ↑↓ 同义', () => {
    const m = mount()
    m.opts[0].focus()
    press(m.root, 'ArrowDown')
    expect(document.activeElement).toBe(m.opts[1])
    press(m.root, 'n', { ctrl: true })
    expect(document.activeElement).toBe(m.opts[2])
    press(m.root, 'p', { ctrl: true })
    expect(document.activeElement).toBe(m.opts[1])
  })

  it('到头没有相邻组时就停,不环绕(同 moveActive 的纪律)', () => {
    const m = mount()
    m.opts[0].focus() // 上面没有别的组了
    const r = press(m.root, 'ArrowUp')
    expect(document.activeElement).toBe(m.opts[0])
    expect(r.prevented).toBe(true) // 归菜单管:不该漏下去把页面滚一格
  })

  it('竖列表里的 ←→ 不接管 —— 留给别人,也不 preventDefault', () => {
    const m = mount()
    m.opts[1].focus()
    const r = press(m.root, 'ArrowRight')
    expect(document.activeElement).toBe(m.opts[1])
    expect(r.prevented).toBe(false)
  })

  it('★ 接管了就必须 stopPropagation —— 菜单坐在 .chat__log 里,那层的消息光标认的也是 ↑↓', () => {
    const m = mount()
    m.opts[0].focus()
    const r = press(m.root, 'ArrowDown')
    expect(r.prevented).toBe(true)
    expect(r.stopped).toBe(true)
  })
})

describe('竖列表:裸 n / p(同 Emacs 菜单和 Git 面板)', () => {
  it('在选项之间走,到头也归菜单管', () => {
    const m = mount(3, 0)
    m.opts[0].focus()
    press(m.root, 'n')
    expect(document.activeElement).toBe(m.opts[1])
    press(m.root, 'p')
    expect(document.activeElement).toBe(m.opts[0])
    expect(press(m.root, 'p').prevented).toBe(true)
    expect(document.activeElement).toBe(m.opts[0])
  })

  it('焦点还在触发按钮上时,n 也能走进菜单', () => {
    const m = mount()
    m.trigger.focus()
    press(m.root, 'n')
    expect(document.activeElement).toBe(m.opts[0])
  })

  it('★ 菜单里那颗输入框(模型筛选)里 n / p 是字,不动', () => {
    const m = mount()
    const input = document.createElement('input')
    m.root.prepend(input)
    input.focus()
    const r = press(m.root, 'n')
    expect(r.prevented).toBe(false)
    expect(document.activeElement).toBe(input)
  })

  it('带 ⌘ / ⌥ / ⇧ 的,以及组字中的,都不是这一记', () => {
    const m = mount()
    m.opts[0].focus()
    for (const mods of [{ meta: true }, { alt: true }, { shift: true }, { composing: true }]) {
      expect(press(m.root, 'n', mods).prevented).toBe(false)
      expect(document.activeElement).toBe(m.opts[0])
    }
  })
})

describe('横排轨道:←→ / ⌃F ⌃B', () => {
  it('⌃F / ⌃B 在点之间走', () => {
    const m = mount()
    m.dots[1].focus()
    press(m.root, 'f', { ctrl: true })
    expect(document.activeElement).toBe(m.dots[2])
    press(m.root, 'b', { ctrl: true })
    expect(document.activeElement).toBe(m.dots[1])
  })

  it('★ 挪只是挪,一记都不点 —— 生效交给 Enter(和模型单子同一套)', () => {
    const m = mount()
    let clicks = 0
    m.dots.forEach((d) => d.addEventListener('click', () => clicks++))
    m.dots[0].focus()
    press(m.root, 'ArrowRight')
    press(m.root, 'ArrowRight')
    expect(document.activeElement).toBe(m.dots[2]) // 焦点走到了
    expect(clicks).toBe(0) // 但一档都没换
  })

  it('★ 竖着按 = 离开这一组,回到上面那列 —— 否则焦点进了轨道就是死胡同', () => {
    const m = mount()
    m.dots[2].focus()
    const r = press(m.root, 'ArrowUp')
    expect(document.activeElement).toBe(m.opts[m.opts.length - 1])
    expect(r.prevented).toBe(true)
  })

  it('跨组时不点 —— 离开不等于选中', () => {
    const m = mount()
    let clicks = 0
    m.opts.forEach((o) => o.addEventListener('click', () => clicks++))
    m.dots[0].focus()
    press(m.root, 'ArrowUp')
    expect(clicks).toBe(0)
  })

  it('没有下一组时原地不动(轨道已经是最后一组),但这记键仍归菜单管', () => {
    const m = mount()
    m.dots[1].focus()
    const r = press(m.root, 'ArrowDown')
    expect(document.activeElement).toBe(m.dots[1])
    // 吞掉:菜单开着的时候按 ↓ 把底下的页面滚一格,比"什么都没发生"更让人摸不着头脑。
    expect(r.prevented).toBe(true)
  })

  it('空组要跳过 —— 两个视图共用一个根时,同一时刻只有一组在场', () => {
    const m = mount(0, 3) // 选项那一组一个都没有
    m.dots[1].focus()
    press(m.root, 'ArrowUp')
    expect(document.activeElement).toBe(m.dots[1]) // 没有可去的组,原地不动
  })
})

// 用户 2026-08-11 的第二次报障:「⌘K m m 之后 ⌃N 切不到 effort」「从 effort ⌃P 出去就
// 回不来了」。根因是跨组只写了"从横排组出去"这一半。这一组用例锁的就是**两个方向都通**。
describe('★ 跨组的对称性 —— 竖方向在两组之间来回都走得通', () => {
  it('竖列表走到底,再按一次 ↓ 就进下面那条轨道', () => {
    const m = mount()
    m.opts[m.opts.length - 1].focus()
    const r = press(m.root, 'ArrowDown')
    expect(m.dots).toContain(document.activeElement)
    expect(r.prevented).toBe(true)
  })

  it('⌃N 与 ↓ 同义(用户要的就是 emacs 那一套)', () => {
    const m = mount()
    m.opts[m.opts.length - 1].focus()
    press(m.root, 'n', { ctrl: true })
    expect(m.dots).toContain(document.activeElement)
  })

  it('★ 一来一回:轨道 →(⌃P)→ 列表 →(⌃N)→ 轨道', () => {
    const m = mount()
    m.dots[2].focus()
    press(m.root, 'p', { ctrl: true })
    expect(m.opts).toContain(document.activeElement)
    press(m.root, 'n', { ctrl: true })
    expect(m.dots).toContain(document.activeElement)
  })

  it('★ 走进档位轨时落在**当前那一档**,不是最边上那一档', () => {
    const m = mount()
    m.dots[2].classList.add('is-current') // 当前档位在中间
    m.opts[m.opts.length - 1].focus()
    press(m.root, 'ArrowDown')
    // 落在第 0 档的话:焦点在 0、is-current 在 2,而你以为自己还在第 2 档 ——
    // 随手一记回车就把档位按到最低了。
    expect(document.activeElement).toBe(m.dots[2])
  })

  it('★ 走进一组不点击 —— 跨组是"走过去看看",不是"选中"', () => {
    const m = mount()
    m.dots[2].classList.add('is-current')
    let clicks = 0
    m.dots.forEach((d) => d.addEventListener('click', () => clicks++))
    m.opts[m.opts.length - 1].focus()
    press(m.root, 'ArrowDown')
    expect(clicks).toBe(0)
  })

  it('进入竖列表也认 is-active(同一条规则,两组一视同仁)', () => {
    const m = mount()
    m.opts[0].classList.add('is-active')
    m.dots[0].focus()
    press(m.root, 'ArrowUp')
    expect(document.activeElement).toBe(m.opts[0])
  })
})

describe('★ Tab 焦点陷阱 —— 这条是用户报的「tab 跳到窗口外面」', () => {
  it('末尾的 Tab 绕回开头,而且一定 preventDefault', () => {
    const m = mount()
    m.dots[m.dots.length - 1].focus()
    const r = press(m.root, 'Tab')
    expect(document.activeElement).toBe(m.opts[0])
    expect(r.prevented).toBe(true)
  })

  it('⇧Tab 从开头绕到末尾', () => {
    const m = mount()
    m.opts[0].focus()
    press(m.root, 'Tab', { shift: true })
    expect(document.activeElement).toBe(m.dots[m.dots.length - 1])
  })

  it('Tab 会跨组走(两组接成一圈,不是各转各的)', () => {
    const m = mount()
    m.opts[m.opts.length - 1].focus()
    press(m.root, 'Tab')
    expect(document.activeElement).toBe(m.dots[0])
  })

  it('焦点还在触发按钮上时,Tab 走进菜单第一项', () => {
    const m = mount()
    m.trigger.focus()
    press(m.root, 'Tab')
    expect(document.activeElement).toBe(m.opts[0])
  })
})

describe('trapTab:false —— 长在面板里的那种菜单(Git 分支列表)', () => {
  /** 同 press,但把 Tab 陷阱关掉。 */
  function pressLoose(root: HTMLElement, key: string): { prevented: boolean } {
    const base = { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }
    let prevented = false
    const e = {
      ...base,
      currentTarget: root,
      nativeEvent: base as unknown as KeyboardEvent,
      preventDefault: () => {
        prevented = true
      },
      stopPropagation: () => undefined
    }
    menuNavKeyDown(e as unknown as Parameters<typeof menuNavKeyDown>[0], [GROUPS[0]], { trapTab: false })
    return { prevented }
  }

  it('★ Tab 原样放行 —— 锁上会把没写进 groups 的按钮(删除/新建)变成键盘够不着的', () => {
    const m = mount()
    m.opts[m.opts.length - 1].focus()
    const r = pressLoose(m.root, 'Tab')
    expect(r.prevented).toBe(false)
    expect(document.activeElement).toBe(m.opts[m.opts.length - 1]) // 焦点没被我们挪走
  })

  it('方向键照常接管 —— 关掉的只是 Tab', () => {
    const m = mount()
    m.opts[0].focus()
    pressLoose(m.root, 'ArrowDown')
    expect(document.activeElement).toBe(m.opts[1])
  })
})

describe('菜单没开的时候不碰任何按键', () => {
  it('一项都查不到就原样放行 —— 关着的下拉不该吃掉 Tab', () => {
    document.body.innerHTML = ''
    const root = document.createElement('div')
    const trigger = document.createElement('button')
    root.append(trigger)
    document.body.append(root)
    trigger.focus()
    const r = press(root, 'Tab')
    expect(document.activeElement).toBe(trigger)
    expect(r.prevented).toBe(false)
  })
})
