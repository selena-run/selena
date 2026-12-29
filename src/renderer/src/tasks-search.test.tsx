/* eslint-disable max-lines -- 这一份是待办面板的**交互**总账(搜索框 / Esc 分级 / org 那批键 /
   焦点接住 / 优先级 / 筛选),拆开的代价是那套 render + type + esc + press 的脚手架要复制四份,
   而它们正是"改一处别处静默变味"最容易出事的地方。 */
// @vitest-environment jsdom
//
// **head 中央那个搜标题的框**(2026-09-02 从筛选浮层里搬出来)。
//
// 为什么这一份必须真渲染、而且不能只靠 e2e:搬出来之后多了一记**层级**上的约定 ——
// 光标在框里时 Esc 是「撤掉这次搜索」,不是「关掉待办」。那条约定活在 cancel-stack 的档位
// 里(INLINE=50 vs App 注册的 PANEL=30),读源码断言不了,而 e2e 里它长得像"Esc 没反应"。
// 这儿的做法是**替 App 挂一个 PANEL 假身**:第一记 Esc 它不该被叫到,第二记才该。
//
// 跟 task-row.test.tsx 同一套:文件级 docblock 开 jsdom,不引 @testing-library。
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { OrgTask, TasksSnapshot, TaskWorkflow } from '../../shared/tasks'

// ⚠️ **钉住系统时钟,只钉 Date 这一个面**(`toFake: ['Date']`,不带 setTimeout/rAF)——
//    下面 `task()` 造的两条待办排期是「NOW + 1 小时」,而 TasksPane 内部自己也调一次
//    `Date.now()` 去算"今天"这一格(task-scope.ts 的 dayStart)。两边算的是同一个真实时钟时,
//    这条假设(+1 小时还在同一个自然日)在**每天 23:00~24:00 那一小时**里是假的:排期跨到
//    明天,gran='day' 的默认视图里这条待办就被判成"不在今天",清单当场是空的,连带这份文件
//    的全部断言(它们都建立在"清单里有那两条"上)一起红——2026-09-04 23:2x 就是这么栽的,
//    隔着一天看像是"随机挂了",其实每天那一小时必挂。钉在中午,谁也碰不到这根线。
//    只钉 Date(不钉 setTimeout/requestAnimationFrame):这份测试靠 React 的 act() 和真实的
//    ResizeObserver/scrollIntoView 桩子推进,连 setTimeout 一起冻住只会让这些路径悬空。
vi.useFakeTimers({ toFake: ['Date'] })
vi.setSystemTime(new Date(2026, 0, 15, 12, 0, 0))
afterAll(() => {
  vi.useRealTimers()
})

// ⚠️ 桥必须在 import 之前立好(ui-shared 在模块加载时就读 window.api.platform)—— 同
//    task-row.test.tsx 那条注释,所以下面用动态 import。
;(window as unknown as { api: unknown }).api = { platform: 'darwin', tasks: {} }
// jsdom 没有 ResizeObserver,而 motion.ts 的滑动指示条无条件用它(粒度那排格子)。
// 空壳就够:这一份测的是"框在哪儿、键往哪儿走",不量任何尺寸。
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
// jsdom 也没有 scrollIntoView(它不做布局)。`focusCard` 聚焦之后紧跟着就调它 —— 不补的话
// 「↓ 进清单」那一条会在断言**之后**抛,测试看着是绿的、控制台一片红。
Element.prototype.scrollIntoView = function scrollIntoView(): void {}
// 同理 matchMedia(motion.ts 的 prefersStill 问 prefers-reduced-motion)。答 false = 动画照开,
// 那是用户的常态;答 true 会让 FLIP 那几条整段跳过,测出来的就不是他看到的那一版了。
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
})) as unknown as typeof window.matchMedia
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const TasksPane = (await import('./tasks')).default
const { CANCEL_LEVEL, registerCancel } = await import('./cancel-stack')

const WF: TaskWorkflow = { active: ['TODO'], done: ['DONE', 'CANCELLED'] }
const NOW = Date.now()
const iso = (msFromNow: number): string => new Date(NOW + msFromNow).toISOString()
const task = (id: string, title: string): OrgTask => ({
  id,
  title,
  state: 'TODO',
  tags: [],
  recurrence: null,
  scheduled: iso(60 * 60 * 1000),
  createdAt: iso(-24 * 60 * 60 * 1000),
  source: { kind: 'manual' }
})
const snapshot: TasksSnapshot = {
  version: 2,
  tasks: [task('a', '交周报'), task('b', '巡检 nginx')],
  clocks: [],
  workflow: WF
}

let host: HTMLDivElement
let root: Root
const q = (): HTMLInputElement => {
  const el = host.querySelector<HTMLInputElement>('.tv-head .tv-search--head input')
  if (!el) throw new Error('head 里没有搜标题的框')
  return el
}
const titles = (): string[] =>
  [...host.querySelectorAll('.tv-stream .tv-title')].map((e) => e.textContent ?? '')
/**
 * 敲进搜索框。
 *
 * ⚠️ **必须走 HTMLInputElement.prototype 上那个 setter**,不能 `el.value = x`。React 给每个
 *    受控节点挂了一份自己的 `value` 追踪器(节点上的 own property),直接赋值会把追踪器一起
 *    改掉 —— 于是它认为"值没变"、`onChange` 压根不触发,而 DOM 里那个字还在。表现是
 *    "打了字但没筛",一个假绿(第一版这么写,三条断言里两条骗过去了)。
 */
const type = (text: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    const el = q()
    setter.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
/** 走**真实**那条路:cancel-stack 挂在 window 的捕获阶段(见那个文件的 attach)。 */
const esc = (): void => {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
}

/** 重画一次。`active` 是这一份的主角:面板**常驻**,关掉只是 `active` 变假。 */
const render = (active: boolean, snap: TasksSnapshot = snapshot): void => {
  act(() => {
    root.render(
      <TasksPane active={active} snapshot={snap} running={null} />
    )
  })
}

beforeEach(() => {
  localStorage.clear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  render(true)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('待办 · head 中央的搜标题', () => {
  it('框在 head 上,浮层里**没有**第二个(同一个 filter.q 不能有两个光标)', () => {
    expect(q()).toBeTruthy()
    act(() => host.querySelector<HTMLButtonElement>('.tv-filtbtn')!.click())
    const pop = document.querySelector('.tv-pop')
    expect(pop, '筛选浮层该开着').toBeTruthy()
    expect(pop!.textContent).toContain('状态')
    expect(pop!.textContent, '搜标题搬到 head 了,别在浮层里写回来').not.toContain('搜标题')
    expect(pop!.querySelectorAll('input').length, '浮层里不该再有输入框').toBe(0)
  })

  it('边打字边筛', () => {
    expect(titles()).toEqual(['交周报', '巡检 nginx'])
    type('周报')
    expect(titles()).toEqual(['交周报'])
  })

  it('搜索词**不**在「正在筛」里再摊一遍,也不进「筛选」角标(浮层里没有它)', () => {
    type('周报')
    expect(host.querySelector('.tv-active'), '只筛了一个词时这一条不该出现').toBe(null)
    const filt = host.querySelector('.tv-filtbtn')!
    expect(filt.querySelector('b'), '角标只数浮层自己那三组').toBe(null)
    expect(filt.className, '按钮也不该亮起来 —— 点开是一项没选').not.toContain('is-on')
    // 换成浮层里的东西 → 那一条与角标都该回来(这两半是一对,少哪半都看不出跑偏)
    act(() => host.querySelector<HTMLButtonElement>('.tv-filtbtn')!.click())
    act(() => {
      const chip = [...document.querySelectorAll<HTMLButtonElement>('.tv-pop .tv-chip')].find((b) =>
        b.textContent?.includes('TODO')
      )!
      chip.click()
    })
    expect(host.querySelector('.tv-active')?.textContent).toContain('TODO')
    expect(host.querySelector('.tv-filtbtn b')?.textContent).toBe('1')
  })

  it('框里那颗 ✕:清掉词并把光标送回框里(它是这个词唯一的鼠标出口)', () => {
    expect(host.querySelector('.tv-search__x'), '没词时不该有一颗点了没反应的 ✕').toBe(null)
    type('周报')
    const x = host.querySelector<HTMLButtonElement>('.tv-search__x')
    expect(x, '有词就该有 ✕').toBeTruthy()
    // ⚠️ 必须**先把焦点搬到按钮上**再点。真鼠标按下去时浏览器会聚焦这颗按钮(tabIndex=-1
    //    只挡 Tab,不挡点击),而 jsdom 的 `.click()` 不搬焦点 —— 少这一步,光标还留在
    //    「打开即落焦点」那记 effect 放好的位置上,下面那条断言是白送的假绿(删掉源码里的
    //    refocus 变异,它照样绿)。
    act(() => x!.focus())
    act(() => x!.click())
    expect(q().value).toBe('')
    expect(titles(), '清完列表回来').toEqual(['交周报', '巡检 nginx'])
    expect(document.activeElement, '光标回到框里 —— 你按它是想换个词').toBe(q())
    expect(host.querySelector('.tv-search__x'), '词清了,✕ 也该收掉').toBe(null)
  })

  it('打开待办(active 假→真)时,光标默认落在清单第一行上,不是搜索框', () => {
    expect(document.activeElement, '首次挂载即打开那一下').toBe(
      host.querySelector('.tv-stream .tv-card')
    )
    // 关掉再打开 —— 面板是常驻的,所以判据必须是 active 的跳变而不是"挂载即抢"
    act(() => q().focus())
    render(false)
    render(true)
    expect(document.activeElement, '第二次打开也该落回清单第一行').toBe(
      host.querySelector('.tv-stream .tv-card')
    )
  })

  it('已经开着时的重画**不**抢焦点(快照是订阅回来的,别把光标从清单上拽走)', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    // 别处勾掉一条 / 秘书新建一条 → 新快照进来重画
    render(true, { ...snapshot, tasks: [...snapshot.tasks, task('c', '临时加的一条')] })
    expect(document.activeElement, '光标该留在那一行上').toBe(row)
  })

  it('↓ / ⏎ 从框里进清单(打开就落在框里的配套出路:输入框里裸键一律让路)', () => {
    for (const key of ['ArrowDown', 'Enter']) {
      act(() => q().focus())
      act(() => {
        q().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      })
      expect(document.activeElement, `${key} 该把焦点送进清单`).toBe(
        host.querySelector('.tv-stream .tv-card')
      )
    }
  })

  it('输入法组合中的 ⏎ / ↓ 放行(中文打一半,那两记是确认候选和翻候选)', () => {
    act(() => q().focus())
    for (const key of ['Enter', 'ArrowDown']) {
      act(() => {
        q().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, isComposing: true }))
      })
      expect(document.activeElement, `组合中的 ${key} 不该把焦点抢走`).toBe(q())
    }
  })

  it('`/` 把光标送进这个框(list 层的 find-in-panel 在待办里的落点)', () => {
    const body = host.querySelector<HTMLElement>('.tv-body')!
    act(() => {
      body.focus()
      // 裸键走面板容器上的 onKeyDown(React 合成事件 → 派原生的就够)
      body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }))
    })
    expect(document.activeElement).toBe(q())
  })

  // 2026-09-24 用户定的契约(它取代了原先"第一记 Esc 撤词"):
  //   搜索框 --Esc--> 清单 --Esc--> [详情开着先收详情] --Esc--> 关掉待办
  // 理由是面板里那套键**只在清单上生效**(输入框里裸键一律让路),不给一条"出来"的路,
  // 打开待办之后就只能先用鼠标点一下清单才开得了工。
  it('光标在框里时:第一记 Esc 把焦点交给清单(词留着、面板不关),第二记才关面板', () => {
    // App 那记「关掉待办」的假身(真身在 App.tsx,同一个档位)
    let panelClosed = 0
    const off = registerCancel(CANCEL_LEVEL.PANEL, () => {
      panelClosed++
      return true
    })
    try {
      type('周报')
      act(() => q().focus())
      esc()
      expect(
        document.activeElement,
        '第一记 Esc 该把焦点送进清单 —— 那儿才是快捷键生效的地方'
      ).toBe(host.querySelector('.tv-stream .tv-card'))
      expect(q().value, '词不该被撤 —— 它看得见,旁边就是那颗 ✕').toBe('周报')
      expect(panelClosed, '第一记不该穿到「关掉待办」那一层').toBe(0)
      esc()
      expect(panelClosed, '焦点已经在清单上 → 这一记轮到面板').toBe(1)
    } finally {
      off()
    }
  })

  it('清单是空的时候 Esc 落在容器上(层还在),不是直接关面板', () => {
    let panelClosed = 0
    const off = registerCancel(CANCEL_LEVEL.PANEL, () => {
      panelClosed++
      return true
    })
    try {
      type('没有这条待办')
      expect(titles(), '这个词筛不出任何一条').toEqual([])
      act(() => q().focus())
      esc()
      expect(document.activeElement).toBe(host.querySelector('.tv-body'))
      expect(panelClosed).toBe(0)
    } finally {
      off()
    }
  })

  it('★ 焦点在搜索框里时,面板那套裸键一记都不许生效(那儿是在打字)', () => {
    act(() => q().focus())
    const before = host.querySelector('.tv-when-rel')?.textContent
    for (const k of ['f', 'b', '.', 'v', 'd', 'a', 'j', 'R', 'l', 'D']) {
      act(() => {
        q().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
      })
    }
    expect(host.querySelector('.tv-when-rel')?.textContent, '时间窗不该被动过').toBe(before)
    expect(document.querySelector('.tv-pop--danger'), '⇧D 不该在框里弹出删除确认').toBe(null)
    expect(host.querySelector('.tv-side .tc'), 'R 不该收起时间栏').toBeTruthy()
    expect(document.activeElement, '焦点也不该被挪走').toBe(q())
  })

  it('框是空的、而光标不在框里时,Esc 一记就该轮到面板(存着的搜索词不会被莫名清掉)', () => {
    let panelClosed = 0
    const off = registerCancel(CANCEL_LEVEL.PANEL, () => {
      panelClosed++
      return true
    })
    try {
      type('周报')
      act(() => host.querySelector<HTMLElement>('.tv-body')!.focus())
      esc()
      expect(q().value, '手不在框里,那个词不该被撤').toBe('周报')
      expect(panelClosed).toBe(1)
    } finally {
      off()
    }
  })
})

// `q` 在清单上就是 Esc:走同一条取消链,于是「先收详情、再关面板」的顺序不用再写一份。
describe('待办 · q = Esc', () => {
  const q$ = (el: HTMLElement): void => {
    act(() => {
      el.focus()
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true, cancelable: true }))
    })
  }
  it('清单上按 q 关面板;搜索框里的 q 是在打字', () => {
    let panelClosed = 0
    const off = registerCancel(CANCEL_LEVEL.PANEL, () => {
      panelClosed++
      return true
    })
    try {
      q$(q())
      expect(panelClosed, '框里打一个 q 就把面板关了').toBe(0)
      q$(host.querySelector<HTMLElement>('.tv-stream .tv-card')!)
      expect(panelClosed).toBe(1)
    } finally {
      off()
    }
  })
})

// 2026-09-07:计时是这块面板最高频的动作,只留 Space 一记(`t` 腾出来改做状态快选,
// 见下面那组)。故意不改 Enter —— 见 bare-keys.ts 里 `toggle-clock` 那条注释。
describe('待办 · 计时的 Space 键', () => {
  it('选中一行按 Space 触发开始计时', () => {
    const clockIn = vi.fn()
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.clockIn = clockIn
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    act(() => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    })
    expect(clockIn, 'Space 该调用 clockIn').toHaveBeenCalledWith('a')
  })

  it('t 不再触发计时(挪去做状态快选了)', () => {
    const clockIn = vi.fn()
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.clockIn = clockIn
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    act(() => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }))
    })
    expect(clockIn, 't 不该再调用 clockIn').not.toHaveBeenCalled()
  })
})

// 2026-09-07:用户要的「参考 org-agenda 的 t,按了之后快速选择要切到的状态」。
// 2026-09-29:键位从数字序号改成状态首字母(撞车的下一个改大写),见 tasks.tsx 的
// `stateKeyBadges` —— 「键位在前、说明在后」这套格式里,徽标画的就是实际能按的那个键。
describe('待办 · 状态快选弹层(t,首字母秒选)', () => {
  it('按 t 弹出状态 chip,首字母 d 选中 DONE(workflow.active 之后接的第一个 done)', () => {
    const setState = vi.fn()
    const complete = vi.fn()
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.setState = setState
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.complete = complete
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    act(() => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }))
    })
    const pop = document.querySelector('.tv-pop--state')
    expect(pop, 't 该弹出状态快选层').toBeTruthy()
    // 默认工作流 { active: ['TODO'], done: ['DONE', 'CANCELLED'] } → 序列是 TODO(t) DONE(d) CANCELLED(c),
    // 三个首字母不撞车,都是小写。DONE 是 done[0],走 complete 而不是 setState
    // (task-detail.tsx 那条注释解释的坑)。
    act(() => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }))
    })
    expect(complete, '选中 done[0] 该走 complete,不是 setState').toHaveBeenCalledWith('a')
    expect(setState, 'done[0] 不该走 setState').not.toHaveBeenCalled()
    expect(document.querySelector('.tv-pop--state'), '选完该收起弹层').toBe(null)
  })

  it('选中已经就是当前状态的那个首字母:关掉弹层,但不调用任何改状态的 IPC', () => {
    const setState = vi.fn()
    const complete = vi.fn()
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.setState = setState
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.complete = complete
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    act(() => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }))
    })
    // 两条种子待办的默认状态都是 TODO,首字母是 't'。
    act(() => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }))
    })
    expect(setState).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
    expect(document.querySelector('.tv-pop--state')).toBe(null)
    // 回归:onClose 曾经内联同步调 returnFocusTo,那时浮层还没真的卸载、焦点还在浮层盒子上,
    // 两道闸都判"不是我的"/"不是无主的",焦点就静静地掉在 body 上不再认键盘。
    expect(document.activeElement, '关掉弹层该把焦点还给光标那一行,不是掉在 body 上').toBe(row)
  })
})

// 2026-09-07:用户报的「详情开着按 Esc,结果把整块待办都关了」—— 该先收起详情。
describe('待办 · 详情面板的 Esc 分级(SUBPANEL,比面板自己更内)', () => {
  it('详情展开着:第一记 Esc 只收起详情,第二记才关面板', () => {
    // App 那记「关掉待办」的假身(真身在 App.tsx,同一个档位)—— 同上面搜索框那两条的做法。
    let panelClosed = 0
    const off = registerCancel(CANCEL_LEVEL.PANEL, () => {
      panelClosed++
      return true
    })
    try {
      const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
      // ⚠️ `focus()` 不能省,而且它**不是**在迁就实现:真浏览器里点一个带 tabindex 的元素
      //    会把焦点给它(卡片是 `tabIndex={-1}`,鼠标可聚焦、只是不进 Tab 序列),而 jsdom 的
      //    `.click()` 只派发 click、不走 mousedown→focus 那一段。不补这一下,`row.click()`
      //    测出来的就不是"鼠标点开一行详情之后焦点该在哪儿"这件事了。
      act(() => row.focus())
      act(() => row.click())
      expect(host.querySelector('.tv-detail'), '点开一行该展开详情').toBeTruthy()
      esc()
      expect(host.querySelector('.tv-detail'), '第一记 Esc 该收起详情,不该穿到面板那层').toBe(null)
      expect(panelClosed, '第一记不该关掉整块待办').toBe(0)
      esc()
      expect(panelClosed, '详情已经收起了,第二记才轮到面板').toBe(1)
    } finally {
      off()
    }
  })
})

// 2026-09-18:用户报的「备注编辑器里按 ⌃N/⌃P 会被列表当成选下一条/上一条」——详情面板里的
// 标题框和 MDXEditor 走的是同一道 shouldYield 闸(task-detail.tsx 的 <input> 和 MDXEditor 的
// contentEditable 对这道闸是同一类目标),用标题框就够测,不用真的挂载 MDXEditor。
//
// ⚠️ 断言不能盯"选中的待办有没有变":`moveCard` 在焦点还没落在任何一张卡片上时
//    (`rows.indexOf(document.activeElement) < 0`,从输入框按键正是这种情况),`from` 直接取
//    "当前选中那一行"本身、不叠加 nav —— 第一下按键只是把 DOM 焦点送回那一行卡片,不换选中项,
//    真按了两下才会挪。真正的破坏是**这一下就把焦点从输入框抢走**,以及 `e.preventDefault()`
//    会让原生文本框自己的 ⌃N(macOS 上 WebKit 输入控件原生认的 emacs 键位,等号右边就是用户
//    在其他原生应用里习惯的"下一行")处理不到这一下 —— 断言要盯这两件事。
// 2026-09-24:照 org-agenda 补的第二批键(用户从建议单里挑的)。
//
// 这一组测的是**键→界面变化**那一跳,不是键表本身(那归 emacs/bare-keys.test.ts)。
// 分工写清楚:表里登记了 `f` 和表里的 `f` 真的翻了一天,是两件会各自坏掉的事。
describe('待办 · org-agenda 那批键', () => {
  /** 光标落在清单第一行上(这批键全是"光标在清单里"时才成立的)。 */
  const onFirstRow = (): HTMLElement => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    return row
  }
  const key = (el: Element, k: string): void => {
    act(() => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
    })
  }
  /** head 上那句相对说法(「今天」「明天」「本周」…)—— 时间窗那几记键改的就是它。 */
  const rel = (): string => host.querySelector('.tv-when-rel')?.textContent ?? ''
  const granOn = (): string => host.querySelector('.tv-seg button.is-on')?.textContent ?? ''

  it('f / b 按当前粒度前后翻,. 回到今天', () => {
    const row = onFirstRow()
    expect(rel()).toBe('今天')
    key(row, 'f')
    expect(rel(), 'f 该往后翻一天').toBe('明天')
    key(host.querySelector('.tv-body')!, 'b')
    key(host.querySelector('.tv-body')!, 'b')
    expect(rel(), 'b 该往回翻').toBe('昨天')
    key(host.querySelector('.tv-body')!, '.')
    expect(rel(), '. 该回到今天').toBe('今天')
  })

  it('v 换粒度:日 → 周 → 全部 → 日,不经过排期看板', () => {
    const body = host.querySelector('.tv-body')!
    onFirstRow()
    expect(granOn()).toBe('日')
    key(body, 'v')
    expect(granOn()).toBe('周')
    key(body, 'v')
    expect(granOn()).toBe('全部')
    key(body, 'v')
    expect(granOn(), '循环回来').toBe('日')
    expect(host.querySelector('.tp-board'), '看板是另一种视图,不是第四档粒度').toBe(null)
    expect(host.querySelectorAll('.tv-seg[aria-label="时间粒度"] button').length, '粒度只有三格').toBe(3)
  })

  // 2026-11-11 方案 B:最左一组「清单 | 排期」开关 + ⇧V,切过去再切回来,两边各翻到哪儿都记着。
  it('⇧V 切清单 ⇄ 排期:两边的粒度 / 翻到哪儿都记着;看板上 v 放行', () => {
    const body = host.querySelector('.tv-body')!
    const viewOn = (): string => host.querySelector('.tv-view [aria-checked="true"]')?.textContent ?? ''
    onFirstRow()
    expect(viewOn()).toBe('清单')
    key(body, 'v')
    key(body, 'f')
    const listRel = rel()
    expect(granOn()).toBe('周')
    key(body, 'V')
    expect(viewOn()).toBe('排期')
    expect(host.querySelector('.tp-board'), '看板挂出来了').toBeTruthy()
    expect(host.querySelector('.tv-seg[aria-label="时间粒度"]'), '看板上没有粒度那排').toBe(null)
    expect(host.querySelector('.tv-seg[aria-label="看几周"] [aria-checked="true"]')?.textContent).toBe('1 周')
    key(body, 'f')
    const boardRel = rel()
    expect(boardRel, '看板按周翻').toBe('下周')
    let evt!: KeyboardEvent
    act(() => {
      evt = new KeyboardEvent('keydown', { key: 'v', bubbles: true, cancelable: true })
      body.dispatchEvent(evt)
    })
    expect(evt.defaultPrevented, '看板上没有粒度可换,v 不吞').toBe(false)
    key(body, 'V')
    expect(viewOn()).toBe('清单')
    expect(granOn(), '回到清单还是「周」').toBe('周')
    expect(rel(), '而且还停在刚才翻到的那一周').toBe(listRel)
    act(() => host.querySelector<HTMLButtonElement>('.tv-view button:last-child')!.click())
    expect(rel(), '点开关和 ⇧V 是同一件事:看板也还停在下周').toBe(boardRel)
  })

  it('「全部」里 f / b / . 放行(不吞)—— 那一格没有"后一天"可言', () => {
    const body = host.querySelector('.tv-body')!
    onFirstRow()
    key(body, 'v')
    key(body, 'v')
    expect(granOn()).toBe('全部')
    let evt!: KeyboardEvent
    act(() => {
      evt = new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true })
      body.dispatchEvent(evt)
    })
    expect(evt.defaultPrevented, '接不住的键该原样放行,不是变成哑键').toBe(false)
    expect(granOn(), '而且什么都不该变').toBe('全部')
  })

  it('R 收起 / 展开右边的时间栏,而且记住', () => {
    const row = onFirstRow()
    expect(host.querySelector('.tv-side .tc'), '默认在').toBeTruthy()
    key(row, 'R')
    expect(host.querySelector('.tv-side'), 'R 该把整列收起').toBe(null)
    expect(localStorage.getItem('selena.tasks.timeColHidden')).toBe('1')
    key(host.querySelector('.tv-body')!, 'R')
    expect(host.querySelector('.tv-side .tc'), '再按一次展开').toBeTruthy()
    expect(localStorage.getItem('selena.tasks.timeColHidden')).toBe('0')
  })

  it('| 清掉全部筛选(连搜索词一起)', () => {
    type('巡检')
    expect(titles()).toEqual(['巡检 nginx'])
    const row = onFirstRow()
    key(row, '|')
    expect(q().value, '| 该把搜索词也清掉 —— 它说的是"全部"').toBe('')
    expect(titles().length).toBe(2)
  })

  it('a 打开右下角的录入框(2026-11-09 起不再直接建空白待办)', async () => {
    const add = vi.fn(async () => ({ id: 'new', title: '未命名待办' }))
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.add = add
    expect(host.querySelector('.tp-qa'), '开局录入框是收着的').toBe(null)
    expect(host.querySelector('.tp-fab'), '收着时右下角是那颗 FAB').toBeTruthy()
    const row = onFirstRow()
    key(row, 'a')
    expect(host.querySelector('.tp-qa textarea'), 'a 该把录入框展开').toBeTruthy()
    expect(add, '不该再直接建一条「未命名待办」').not.toHaveBeenCalled()
    expect(host.querySelector('.tv-new'), 'head 上的「＋ 新建」已撤').toBe(null)
    await act(async () => {})
  })

  it('J 跳到正在计时的那条(它不是光标所在的那条)', () => {
    const runningTask = snapshot.tasks[1]
    act(() => {
      root.render(
        <TasksPane
          active
          snapshot={snapshot}
          running={{ entry: { id: 'c1', taskId: 'b', start: iso(-600000) }, task: runningTask }}
        />
      )
    })
    const row = onFirstRow()
    expect(row.dataset.tid).toBe('a')
    key(row, 'J')
    expect(
      (document.activeElement as HTMLElement).dataset.tid,
      'J 该把光标挪到在跑的那条上'
    ).toBe('b')
    expect(host.querySelector('.tv-detail'), '详情也该摊开 —— 那条可能根本不在这一格里,它是保底反馈').toBeTruthy()
  })

  it('没在计时时 J 放行', () => {
    const row = onFirstRow()
    let evt!: KeyboardEvent
    act(() => {
      evt = new KeyboardEvent('keydown', { key: 'J', bubbles: true, cancelable: true })
      row.dispatchEvent(evt)
    })
    expect(evt.defaultPrevented).toBe(false)
  })

  it('j 弹出月历,而且焦点进到格子里(不然 n/p 会在浮层背后接着动列表)', () => {
    const row = onFirstRow()
    key(row, 'j')
    expect(document.querySelector('.tv-pop--cal'), 'j 该弹出月历').toBeTruthy()
    const focused = document.activeElement as HTMLElement
    expect(focused.className, '焦点该落在月历的格子上').toContain('wp-cal__d')
    expect(focused.className, '落在当前这一天上,不是 1 号').toContain('is-on')
  })

  // 月历里的手势照 emacs calendar-mode:⌃F/⌃B 走一天、⌃N/⌃P 走一周(用户 2026-09-24 要的),
  // 方向键是同一件事的另一条键路 —— 两条都走仓里现成的 rowNavKey / listNavKey。
  it('月历里方向键走格:→ 一天,↓ 一周', () => {
    const row = onFirstRow()
    key(row, 'j')
    const day = (): string => (document.activeElement as HTMLElement).textContent ?? ''
    expect(day()).toBe('15')
    key(document.activeElement!, 'ArrowRight')
    expect(day()).toBe('16')
    key(document.activeElement!, 'ArrowDown')
    expect(day(), '↓ 是 +7 天').toBe('23')
  })

  it('月历里 ⌃F / ⌃B / ⌃N / ⌃P 和方向键等价(emacs calendar 的手势)', () => {
    const row = onFirstRow()
    key(row, 'j')
    const day = (): string => (document.activeElement as HTMLElement).textContent ?? ''
    const ctrl = (k: string): void => {
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: k, ctrlKey: true, bubbles: true, cancelable: true })
        )
      })
    }
    expect(day()).toBe('15')
    ctrl('f')
    expect(day(), '⌃F 走一天').toBe('16')
    ctrl('n')
    expect(day(), '⌃N 走一周').toBe('23')
    ctrl('p')
    ctrl('b')
    expect(day(), '⌃P 回一周、⌃B 回一天').toBe('15')
  })

  it('月历里 ⌃V / ⌃⇧V 翻月,焦点停在原来那一格(格子是按下标做 key 的)', () => {
    const row = onFirstRow()
    key(row, 'j')
    const cellAt = (): number =>
      [...document.querySelectorAll('.tv-pop--cal .wp-cal__d')].indexOf(document.activeElement!)
    const mo = (): string => document.querySelector('.tv-pop--cal .wp-cal__mo')?.textContent ?? ''
    const before = cellAt()
    expect(mo()).toContain('1 月')
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true })
      )
    })
    expect(mo(), '⌃V 该翻到下个月').toContain('2 月')
    expect(cellAt(), '焦点不该在换月的重画里掉了').toBe(before)
  })
})

// 2026-09-24 用户报的:「b 之后,就失焦了」。
//
// 根因不在 `b` 上 —— 光标那一行被拆掉(翻到别的一天、勾掉、删掉、别处推回一份新快照)时
// 焦点掉到 body,而层栈是顺着 activeElement 往上找 data-focus-region 算的,掉到 body 就塌成
// global,整块面板不认键盘。所以这一组测的是**守门人**,不是某一记键。
describe('待办 · 光标那一行没了的时候,焦点要接住', () => {
  const key = (el: Element, k: string): void => {
    act(() => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
    })
  }

  it('⌃U N:n / ⌃P / ⌃V 走 N 张卡', () => {
    render(true, { ...snapshot, tasks: ['a', 'b', 'c', 'd', 'e'].map((id) => task(id, id)) })
    const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.tv-stream .tv-card')]
    const press = (k: string, init: KeyboardEventInit = {}): void => {
      act(() => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }))
      })
    }
    const C_U = (n: string): void => {
      press('u', { code: 'KeyU', ctrlKey: true })
      press(n, { code: `Digit${n}` })
    }
    act(() => rows()[0].focus())
    C_U('3')
    press('n')
    expect(document.activeElement).toBe(rows()[3])
    C_U('2')
    press('p', { code: 'KeyP', ctrlKey: true })
    expect(document.activeElement).toBe(rows()[1])
    C_U('2')
    press('v', { code: 'KeyV', ctrlKey: true })
    expect(document.activeElement).toBe(rows()[3])
  })

  it('b 翻到空的一天:焦点停在清单容器上(层还在,接着按 . 照旧回得来)', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    key(row, 'b')
    expect(titles(), '昨天没有安排 —— 这一格是空的').toEqual([])
    expect(
      document.activeElement,
      '焦点掉到 body 上 = 层栈塌成 global,整块面板不认键盘(这正是用户报的那一下)'
    ).toBe(host.querySelector('.tv-body'))
    // 键盘没瞎的证明:从容器上按 . 还能回到今天。
    key(document.activeElement!, '.')
    expect(host.querySelector('.tv-when-rel')?.textContent).toBe('今天')
    expect(titles().length).toBe(2)
  })

  it('光标那一行被勾掉(新快照里它完成了):焦点落回清单里,不是 body', () => {
    const rows = host.querySelectorAll<HTMLElement>('.tv-stream .tv-card')
    act(() => rows[0].focus())
    // 主进程推回来的那份新快照:第一条已完成 →「已完成」默认折叠,那张卡直接从清单里消失。
    const done = {
      ...snapshot,
      tasks: [{ ...snapshot.tasks[0], state: 'DONE', closedAt: iso(0) }, snapshot.tasks[1]]
    }
    render(true, done)
    expect(document.activeElement, '焦点该接在剩下的那一行上').toBe(
      host.querySelector('.tv-stream .tv-card')
    )
    expect((document.activeElement as HTMLElement).dataset.tid).toBe('b')
  })

  // 2026-09-24 用户报的第二下:「j 打开日历,选中日期,回车,又失去焦点了」。
  //
  // 同一个洞的另一条路,但守门人接不住:焦点进过月历(它 portal 在 `.tv-body` 外面),
  // `.tv-body` 的 onBlur 已经把 `hadFocus` 销了账。所以这条要靠浮层自己那笔"从哪儿来的"。
  // 而月历这条路上"还不回去"是**常态**——你挑的就是别的一天,叫它出来的那一行当然没了。
  it('j → 挑一天 → 回车:焦点该回到清单,不是掉在 body 上', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    key(row, 'j')
    const on = document.querySelector<HTMLElement>('.tv-pop--cal .wp-cal__d.is-on')!
    expect(document.activeElement, '焦点先进到月历里').toBe(on)
    key(on, 'ArrowLeft') // 走到昨天(空的一天)
    // ⚠️ 用 `.click()` 而不是派发 Enter:格子是真的 `<button>`,回车在浏览器里就是由它自己
    //    翻译成 click 的,而 jsdom 不做这一步。测的是 onPick 之后的焦点归属,不是这段翻译。
    act(() => (document.activeElement as HTMLElement).click())
    expect(document.querySelector('.tv-pop--cal'), '挑完该收起').toBe(null)
    expect(titles(), '昨天是空的 —— 叫月历出来的那一行已经不在清单里了').toEqual([])
    expect(
      document.activeElement,
      '掉到 body = 层栈塌成 global,下一记键就没人接(这正是用户报的那一下)'
    ).toBe(host.querySelector('.tv-body'))
    // 键盘没瞎的证明:接着按 . 还能回到今天。
    key(document.activeElement!, '.')
    expect(host.querySelector('.tv-when-rel')?.textContent).toBe('今天')
  })

  it('鼠标点开月历、挑一天:焦点回到那颗按钮(同一个洞,只是鼠标用户不容易察觉)', () => {
    const btn = host.querySelector<HTMLElement>('.tv-when-lbl')!
    act(() => btn.focus())
    act(() => btn.click())
    const on = document.querySelector<HTMLElement>('.tv-pop--cal .wp-cal__d.is-on')!
    expect(document.activeElement, '鼠标点开**不**把焦点送进浮层 —— 它本来就在那颗按钮上').toBe(btn)
    // ⚠️ `focus()` 不能省,理由同上面详情那条:格子是真的 `<button>`,真浏览器里点它会先把
    //    焦点给它(于是浮层一拆焦点就无家可归),jsdom 的 `.click()` 不走 mousedown→focus。
    //    不补这一下,焦点从头到尾没离开过那颗按钮 —— 测出来的是一句永远成立的空话。
    act(() => on.focus())
    act(() => on.click())
    expect(document.activeElement, '收起之后该还给那颗按钮').toBe(
      host.querySelector('.tv-when-lbl')
    )
  })

  // ── 「一按就把自己按没」那一类按钮 ──────────────────────────────────────────
  //
  // 上面三条都是**清单里那一行**没了。还有一类形状完全不同、后果一样的:某颗按钮的出现条件
  // 就是它自己要改的那个状态(`off !== 0` 才有「回到今天」、有搜索词才有 ✕、标签还在才有
  // 它的 ×)—— 你点它 = 它当场把自己从 DOM 上摘掉,而鼠标按下那一刻焦点正在它身上。
  it('点「回到今天」:这颗按钮自己会消失,焦点不能跟着掉到 body 上', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    key(row, 'f') // 翻到明天 →「回到今天」才出现
    const today = host.querySelector<HTMLElement>('.tv-today')!
    expect(today, 'off !== 0 时 head 上该有这颗').toBeTruthy()
    // ⚠️ 先 focus 再 click:真鼠标按下去会聚焦这颗按钮,jsdom 的 `.click()` 不走那一段。
    act(() => today.focus())
    act(() => today.click())
    expect(host.querySelector('.tv-today'), '回到今天了,这颗自己该收掉').toBe(null)
    expect(
      document.activeElement,
      '焦点掉 body = 层栈塌成 global;它在 head 里,清单那个守门人看不见它'
    ).not.toBe(document.body)
    expect(
      host.contains(document.activeElement),
      '至少得还在这块面板里'
    ).toBe(true)
  })

  it('★ 详情里删一枚标签:焦点别被拽到清单上去(守门人不能管到详情里)', () => {
    const tagged = {
      ...snapshot,
      tasks: [{ ...snapshot.tasks[0], tags: ['SRE'] }, snapshot.tasks[1]]
    }
    render(true, tagged)
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    act(() => row.click()) // 摊开详情
    const x = host.querySelector<HTMLElement>('.tv-detail .tv-tag.is-ed button')!
    expect(x, '详情里该有那枚标签的 ×').toBeTruthy()
    act(() => x.focus())
    // 点完主进程推回一份没这枚标签的快照 —— 那颗 × 随 span 一起卸载。
    render(true, snapshot)
    expect(host.querySelector('.tv-detail'), '详情还开着').toBeTruthy()
    expect(
      document.activeElement,
      '你正在详情里改标签 —— 把光标拽到清单某一行上(还 scrollIntoView 滚一下)比失焦更烦'
    ).not.toBe(host.querySelector('.tv-stream .tv-card'))
    expect(document.activeElement, '也不能掉 body').not.toBe(document.body)
  })

  it('★ 焦点本来不在待办清单里时,重画**不许**抢焦点', () => {
    // 手动把光标挪到 head 那个搜索框上(它不在 .tv-body 里)。这时收到一份新快照 ——
    // 抢焦点的话,人正在别处打的字就断了,那比失焦更坏。
    act(() => q().focus())
    expect(document.activeElement).toBe(q())
    render(true, { ...snapshot, tasks: [snapshot.tasks[1]] })
    expect(document.activeElement, '不该被拽进清单').toBe(q())
  })
})

// `⇧D` 单开一节:它是这批里唯一有**真实副作用且不可撤销**的那记键。
// 2026-09-29:横幅+按两次换成危险色弹层(d/y 确认、n/Esc 取消),删除本身也从硬删变软删
// (进回收站,main 那边的 remove 早已是 mock,这儿只管交互,不管 main 的真实语义)。
// 2026-09-30:裸的 `d` 让给了天/周视图切换(见 emacs/bare-keys.ts),删除挪到 `⇧D`;
// 打开之后手多半还按着 ⇧,所以这儿弹层内的「再按一次」也按大写 D 来测。
describe('待办 · ⇧D 删除(危险色弹窗确认)', () => {
  const remove = vi.fn()
  beforeEach(() => {
    remove.mockClear()
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.remove = remove
  })
  const press = (k: string, opts: Partial<KeyboardEventInit> = {}): void => {
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts })
      )
    })
  }

  it('按 ⇧D 弹出危险色确认层,光弹出来不删,焦点带着任务标题', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    press('D')
    expect(remove, '光弹出来不该就删').not.toHaveBeenCalled()
    const pop = document.querySelector('.tv-pop--danger')
    expect(pop, '该弹出危险色确认层,而不是横幅').toBeTruthy()
    expect(pop?.textContent).toContain('交周报')
  })

  it('弹层里再按 D 才真删,并收起弹层', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    press('D')
    press('D')
    expect(remove).toHaveBeenCalledWith('a')
    expect(document.querySelector('.tv-pop--danger'), '删完该收起弹层').toBe(null)
  })

  it('弹层里按 y 也能确认(不必是同一个键)', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    press('D')
    press('y')
    expect(remove).toHaveBeenCalledWith('a')
  })

  it('弹层里按 n 取消,不删除', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    press('D')
    press('n')
    expect(remove, 'n 取消不该删').not.toHaveBeenCalled()
    expect(document.querySelector('.tv-pop--danger')).toBe(null)
    expect(document.activeElement, '取消该把焦点还给光标那一行').toBe(row)
  })

  it('e.repeat 不算数 —— 长按同一次物理键触发的自动重复不会被当成确认', () => {
    // 这正是原来那个 bug:"按两次上膛/确认"靠的是第二次 keydown,而长按一次物理键就会
    // 由系统自动重复出第二个 keydown,一次按键就把待办删没了、还看不到任何提示。
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    press('D') // 第一下:弹出确认层(这一下不经过 TaskDeleteConfirm 的 onKeyDown)
    press('D', { repeat: true }) // 系统自动重复的第二个 keydown —— 必须被原样吞掉
    expect(remove, '自动重复不该被当成一次独立的确认').not.toHaveBeenCalled()
    expect(document.querySelector('.tv-pop--danger'), '弹层还得开着').toBeTruthy()
    press('D') // 真正独立的第二次按键才确认
    expect(remove).toHaveBeenCalledWith('a')
  })

  it('Esc 取消(走统一取消链的 OVERLAY 档,同 t/, 那两个弹层一个道理)', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    press('D')
    expect(document.querySelector('.tv-pop--danger')).toBeTruthy()
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(remove, 'Esc 取消不该删').not.toHaveBeenCalled()
    expect(document.querySelector('.tv-pop--danger'), 'Esc 该收起弹层').toBe(null)
    expect(document.activeElement, 'Esc 取消该把焦点还给光标那一行').toBe(row)
  })
})

// ── 优先级(org 的 `,` / `+` / `-`)──────────────────────────────────────────
//
// 语义那一摊(没标 ≡ B、环绕、起手给 A/C)钉在 shared/tasks.test.ts;这一组只测**这一层**:
// 键→送出什么补丁、弹层长什么样、以及排序真的按它排了。分工同这份文件里 org-agenda 那批键。
describe('待办 · 优先级', () => {
  const update = vi.fn()
  beforeEach(() => {
    update.mockClear()
    ;(window as unknown as { api: { tasks: Record<string, unknown> } }).api.tasks.update = update
  })
  const press = (k: string): void => {
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
    })
  }
  const onFirstRow = (): HTMLElement => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.focus())
    return row
  }

  // ★ 起手给 A 而不是默认档 B —— 照 org 的 `(1- org-priority-default)`。给 B 的话这一记键
  //   在排序上什么也没做(没标已经就是 B),而人按 `+` 明明是想让它往上走。
  it('★ 没标的按 `+` → A(不是先给一个 B)', () => {
    onFirstRow()
    press('+')
    expect(update).toHaveBeenCalledWith('a', { priority: 'A' })
  })

  it('没标的按 `-` → C', () => {
    onFirstRow()
    press('-')
    expect(update).toHaveBeenCalledWith('a', { priority: 'C' })
  })

  it('★ 环绕:已经是 A 的再按 `+` 回到 C(org 那段注释的原话)', () => {
    render(true, { ...snapshot, tasks: [{ ...snapshot.tasks[0], priority: 'A' }, snapshot.tasks[1]] })
    onFirstRow()
    press('+')
    expect(update).toHaveBeenCalledWith('a', { priority: 'C' })
  })

  it('`,` 弹出四颗(A/B/C + 清除),焦点进到弹层里', () => {
    onFirstRow()
    press(',')
    const pop = document.querySelector('.tv-pop--prio')
    expect(pop, '`,` 该弹出优先级快选').toBeTruthy()
    // A/B/C 三颗前面挂了小写字母徽标,「清除」挂 `␣`(2026-09-29,和 t/d 两个弹层统一
    // 「键位在前」格式,见 TaskPriorityPopover 上那条注释)。
    expect([...pop!.querySelectorAll('.tv-prio-pick')].map((b) => b.textContent)).toEqual([
      'a#A',
      'b#B',
      'c#C',
      '␣清除'
    ])
    expect(document.activeElement, '焦点得进去,不然字母键落在清单上').toBe(
      pop!.querySelector('.tv-prios')
    )
  })

  it('弹层里按字母就定(照 org 那句 "Priority A/B/C")', () => {
    onFirstRow()
    press(',')
    press('c')
    expect(update).toHaveBeenCalledWith('a', { priority: 'C' })
    expect(document.querySelector('.tv-pop--prio'), '选完该收起').toBe(null)
  })

  // ★ 清除必须送 null:undefined 会被 JSON 序列化整个丢掉,主进程的 `'priority' in o`
  //   判成"这次没碰这个字段" —— 表现是"点了清除,什么也没发生"。
  it('★ 弹层里按空格 = 清除,而且送的是 null 不是 undefined', () => {
    render(true, { ...snapshot, tasks: [{ ...snapshot.tasks[0], priority: 'A' }, snapshot.tasks[1]] })
    onFirstRow()
    press(',')
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
    expect(update).toHaveBeenCalledWith('a', { priority: null })
  })

  it('焦点不在任何一行上时三记都放行(不吞)', () => {
    act(() => host.querySelector<HTMLElement>('.tv-body')!.focus())
    for (const k of [',', '+', '-']) {
      let evt!: KeyboardEvent
      act(() => {
        evt = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
        document.activeElement!.dispatchEvent(evt)
      })
      expect(evt.defaultPrevented, `${k} 不该被吞`).toBe(false)
    }
    expect(update).not.toHaveBeenCalled()
  })

  // 行上那枚 cookie。没标不画是刻意的(见 task-row.tsx 那段注释)—— 93 条里带 cookie 的
  // 只会是个位数,给其余每条都画一枚"默认档"等于加噪点,还把这枚记号本身的意思稀释掉。
  it('行上画 cookie;没标的**不画**', () => {
    render(true, { ...snapshot, tasks: [{ ...snapshot.tasks[0], priority: 'A' }, snapshot.tasks[1]] })
    const cookies = [...host.querySelectorAll('.tv-stream .tv-prio')]
    expect(cookies.length, '只有标了的那一条该有').toBe(1)
    expect(cookies[0].textContent).toBe('#A')
    expect(cookies[0].className).toContain('tv-prio--a')
  })

  // ★ org-agenda 的默认策略是 `(time-up priority-down ...)` —— **时刻在前**。让优先级越过
  //   时刻的话,三点那条会跑到一点那条前面,一个按时间读的清单就读不通了。
  //
  // ⚠️ 三条**必须落在同一个分段里**(都是下午:12:00–18:00,见 task-types 的 dayPart)。
  //    第一版拿"上午九点 vs 下午三点"写,两条被分段先拆开了,段内根本碰不到 —— 把
  //    `ma - mb || prio` 改成 `prio || ma - mb` 那条测试照样绿(实测),一个白送的假绿。
  it('★ 排序:时刻在前,优先级只是同刻时的 tie-breaker', () => {
    const at = (h: number): string => new Date(2026, 0, 15, h, 0, 0).toISOString()
    render(true, {
      ...snapshot,
      tasks: [
        { ...task('早', '一点没标'), scheduled: at(13) },
        { ...task('晚A', '三点标了A'), scheduled: at(15), priority: 'A' },
        { ...task('晚C', '三点标了C'), scheduled: at(15), priority: 'C' },
        { ...task('晚B', '三点没标'), scheduled: at(15) }
      ]
    })
    expect(titles()).toEqual([
      '一点没标', // 同一段里、时刻靠前 —— A 也插不到它前面
      '三点标了A',
      '三点没标', // 没标 ≡ B,排在 A 和 C 中间
      '三点标了C'
    ])
  })

  // 用户 2026-11-10 截图:排期看板排好的(只有日期、没钟点)在「日」视图里和没排期的混在「随时」里;
  // 跨两天的那件第二天还掉进「逾期」。日视图要把它们单收一段,先后同看板(段名 2026-11-12 起叫「超出」)。
  // 2026-11-14:只有日期的改成**和看板同一份 layColumn 估出来的时段**入段 —— 放得下的按估的起点落进
  // 上午 / 下午 / 晚上(行尾一个「≈ 13:00」),排不下的才进「超出」(见下一条)。原来整段都进「超出」,
  // 而看板上同一件事明明排得下,两处一个说放得下、一个说超出。
  //
  // 读数(默认工作时间 10:00–12:30 / 14:00–19:00,此刻 12:00):跨天那件今天分到半小时 → 12:00、看板第一
  // 14:00、15:00 被那条带钟点的占掉、看板第二 16:00 —— 带钟点那条夹在中间就是在验"估的时段绕开了
  // 真占着的那段",同看板。
  it('★ 日视图:只排到今天、没钟点的按看板估的时段落进时段分组(行尾 ≈ 钟点),没排期的才是「随时」;跨天第二段不算逾期', () => {
    const day = (d: number): string => new Date(2026, 0, d).toISOString()
    render(true, {
      ...snapshot,
      tasks: [
        { ...task('p2', '看板第二'), scheduled: day(15), rank: 2048 },
        { ...task('p1', '看板第一'), scheduled: day(15), rank: 1024 },
        { ...task('sp', '昨天起跨两天'), scheduled: day(14), spanDays: 2 },
        { ...task('od', '昨天单天'), scheduled: day(14) },
        (() => {
          const t = task('sd', '没排期')
          delete (t as { scheduled?: string }).scheduled
          return t
        })(),
        { ...task('pm', '下午三点'), scheduled: new Date(2026, 0, 15, 15).toISOString() }
      ]
    })
    const sects = [...host.querySelectorAll('.tv-stream .tv-sect:not(.tv-sect--done)')].map((s) => [
      (s.querySelector('.tv-sect-h')?.firstChild?.nextSibling?.textContent ?? '').trim(),
      [...s.querySelectorAll('.tv-title')].map((e) => e.textContent).join(',')
    ])
    expect(sects).toEqual([
      ['逾期', '昨天单天'],
      ['下午', '昨天起跨两天,看板第一,下午三点,看板第二'],
      ['随时', '没排期']
    ])
    const when = (title: string): string =>
      ([...host.querySelectorAll('.tv-stream .tv-card')].find((c) => c.querySelector('.tv-title')?.textContent === title)
        ?.querySelector('.tv-when')?.textContent ?? '').trim()
    expect(
      ['昨天起跨两天', '看板第一', '下午三点', '看板第二'].map(when),
      '估的标 ≈、真钟点不标;日视图里都不带日期前缀(C11)'
    ).toEqual(['≈ 12:00', '≈ 14:00', '15:00', '≈ 16:00'])
  })

  // 和上一条成对:放不下的才进「超出」。没有这一条的话,"整段都塞进时段分组"(把 over 也当成放得下)
  // 上一条照样绿。
  it('★ 日视图:今天剩下的工作时间放不下的,进「超出」而不是假装排进了某个时段', () => {
    const day = (d: number): string => new Date(2026, 0, d).toISOString()
    render(true, {
      ...snapshot,
      tasks: [
        { ...task('fit', '放得下'), scheduled: day(15), rank: 1024, effortMin: 60 },
        { ...task('big', '一整天的活'), scheduled: day(15), rank: 2048, effortMin: 600 }
      ]
    })
    const sects = [...host.querySelectorAll('.tv-stream .tv-sect:not(.tv-sect--done)')].map((s) => [
      (s.querySelector('.tv-sect-h')?.firstChild?.nextSibling?.textContent ?? '').trim(),
      [...s.querySelectorAll('.tv-title')].map((e) => e.textContent).join(',')
    ])
    expect(sects).toEqual([
      ['下午', '放得下'],
      ['超出', '一整天的活']
    ])
  })

  // ★ 优先级真正起作用的地方:整段都没有时刻(「随时」)。一堆没时刻的事,"先做哪个"
  //   本来就只能靠优先级回答 —— 这是这个功能的主场,而上面那条测的是它的边界。
  it('★ 「随时」那段(都没时刻)完全按优先级排', () => {
    const anytime = (id: string, title: string, priority?: string): OrgTask => {
      const t = { ...task(id, title), priority }
      delete (t as { scheduled?: string }).scheduled
      return t
    }
    render(true, {
      ...snapshot,
      tasks: [
        anytime('c', '标了C', 'C'),
        anytime('none', '没标'),
        anytime('a', '标了A', 'A'),
        anytime('b', '标了B', 'B')
      ]
    })
    // ⚠️ 中间那两条(显式 B 和没标)**同档** —— 这份 fixture 里四条 createdAt 又是同一个值,
    //    所以它俩谁前谁后没有定义。钉一个具体顺序就是在钉 Array.sort 的实现细节,
    //    换个 node 版本就可能红。只断言"它俩在中间那两格里"。
    expect(titles()[0]).toBe('标了A')
    expect(titles()[3]).toBe('标了C')
    expect([...titles().slice(1, 3)].sort()).toEqual(['标了B', '没标'].sort())
  })

  // ── 筛选浮层里的「优先级」那一组 ───────────────────────────────────────────
  // ⚠️ 这里钉的是**筛选口径 ≠ 排序口径**:排序里没标 ≡ B(上面那条),筛选里它自成一档。
  //    把 priorityFacet 写成 `?? 'B'` 的话,下面第二条当场红(task-scope.test 那边也红)。
  const openFilter = (): HTMLElement => {
    act(() => host.querySelector<HTMLButtonElement>('.tv-filtbtn')!.click())
    return document.querySelector<HTMLElement>('.tv-pop')!
  }
  const clickChip = (text: string): void => {
    act(() => {
      const c = [...document.querySelectorAll<HTMLButtonElement>('.tv-pop .tv-chip')].find(
        (b) => b.textContent?.startsWith(text)
      )
      if (!c) throw new Error(`浮层里没有写着「${text}」的 chip`)
      c.click()
    })
  }

  it('浮层里有「优先级」一组:A/B/C + 「没标」,每颗后面带条数', () => {
    render(true, { ...snapshot, tasks: [{ ...snapshot.tasks[0], priority: 'A' }, snapshot.tasks[1]] })
    const pop = openFilter()
    expect(pop.textContent).toContain('优先级')
    const chips = [...pop.querySelectorAll<HTMLElement>('.tv-pop__grp')]
      .find((g) => g.querySelector('b')?.textContent === '优先级')!
      .querySelectorAll<HTMLElement>('.tv-chip')
    expect([...chips].map((c) => c.textContent)).toEqual(['#A1', '#B0', '#C0', '没标1'])
    // 一条都没有的那两档压淡 —— "这一档你从来没用过",不用点进去才发现筛完是空的
    expect(chips[1].className).toContain('is-zero')
    expect(chips[0].className).not.toContain('is-zero')
  })

  it('★ 筛「没标」筛不出显式的 [#B](两者在排序里同档,在筛选里不是一档)', () => {
    render(true, {
      ...snapshot,
      tasks: [{ ...task('b1', '显式标了B'), priority: 'B' }, task('n1', '压根没标')]
    })
    openFilter()
    clickChip('没标')
    expect(titles()).toEqual(['压根没标'])
    // 反过来同理:筛 B 不该把没标的捎上
    clickChip('没标') // 关掉
    clickChip('#B')
    expect(titles()).toEqual(['显式标了B'])
  })

  it('优先级算进「筛选」角标,也摊进「正在筛」,| 一记清掉', () => {
    render(true, { ...snapshot, tasks: [{ ...snapshot.tasks[0], priority: 'A' }, snapshot.tasks[1]] })
    openFilter()
    clickChip('#A')
    expect(host.querySelector('.tv-filtbtn b')?.textContent, '角标要数这一档').toBe('1')
    expect(host.querySelector('.tv-active')?.textContent).toContain('#A')
    expect(titles()).toEqual(['交周报'])
    // `|` 走的是 EMPTY_FILTER —— 新加一档 facet 时最容易漏掉的就是它(清不干净 = 清单
    // 看着还是短的,而「正在筛」已经没了,人会以为待办丢了)。
    act(() => host.querySelector<HTMLButtonElement>('.tv-filtbtn')!.click()) // 再点一次 = 收浮层
    onFirstRow()
    press('|')
    expect(host.querySelector('.tv-active')).toBe(null)
    expect(titles()).toHaveLength(2)
  })
})

describe('待办 · 详情面板可编辑区域里的 ⌃N/⌃P 不该被列表抢走', () => {
  it('标题框聚焦时按 ⌃N,焦点不该被抢走,也不该被 preventDefault', () => {
    const row = host.querySelector<HTMLElement>('.tv-stream .tv-card')!
    act(() => row.click())
    const titleInput = host.querySelector<HTMLInputElement>('.tv-detail .tv-title-in')!
    act(() => titleInput.focus())
    let evt!: KeyboardEvent
    act(() => {
      evt = new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true })
      titleInput.dispatchEvent(evt)
    })
    expect(document.activeElement, '焦点不该被列表的 moveCard 抢去卡片行上').toBe(titleInput)
    expect(evt.defaultPrevented, '不该被拦下 —— 原生输入框自己认的 ⌃N 处理不到这一下').toBe(false)
  })
})

// 2026-11-10 用户报的:点标题栏的计时药丸 → 详情是那一条,左边实线框却在**另一条**上。
// 实线框是键盘焦点(`.tv-card:focus`),选中只是一层 11% 的洗色 —— 所以判据是 activeElement。
describe('待办 · 外面点名要看某一条(focus prop):光标也要落到它那一行', () => {
  const tid = (): string | undefined => (document.activeElement as HTMLElement | null)?.dataset.tid
  const renderFocus = (active: boolean, f: { id: string; nonce: number } | null, snap = snapshot): void => {
    act(() => {
      root.render(<TasksPane active={active} snapshot={snap} running={null} focus={f} />)
    })
  }

  it('★ 关着时点药丸打开:光标在它那行,不是上次停的那行', () => {
    // 上次光标停在第一行 'a'(lastRow=0)—— 对照组:不修的话重开会落回这里。
    expect(tid()).toBe('a')
    render(false)
    renderFocus(true, { id: 'b', nonce: 1 })
    expect(host.querySelector('.tv-card.is-sel')?.getAttribute('data-tid'), '选中的是 b').toBe('b')
    expect(tid(), '实线框(焦点)也要在 b 上').toBe('b')
  })

  it('面板开着时被点名:光标从原来那行挪过去', () => {
    expect(tid()).toBe('a')
    renderFocus(true, { id: 'b', nonce: 1 })
    expect(tid()).toBe('b')
  })

  it('同一条再点一次(选中/时间窗都没变,setState 是空操作):光标照样回到它', () => {
    renderFocus(true, { id: 'b', nonce: 1 })
    act(() => host.querySelector<HTMLElement>('.tv-stream .tv-card[data-tid="a"]')!.focus())
    renderFocus(true, { id: 'b', nonce: 2 })
    expect(tid()).toBe('b')
  })

  it('它不在这一屏里(排在后天):光标停容器上,不留在别人那行', () => {
    const far: OrgTask = { ...task('c', '后天的事'), scheduled: iso(2 * 24 * 60 * 60 * 1000) }
    const snap = { ...snapshot, tasks: [...snapshot.tasks, far] }
    renderFocus(true, null, snap)
    expect(tid()).toBe('a')
    renderFocus(true, { id: 'c', nonce: 1 }, snap)
    expect(document.activeElement, '没有它那行 → 停在容器上').toBe(host.querySelector('.tv-body'))
    expect(host.querySelector('.tv-detail'), '详情照样摊开').toBeTruthy()
  })
})

// 用户 2026-11-10:「待办排期,对于已经完成的任务不会显示,我希望可以显示已经分配在当天的待办,可以通过一个开关控制」。
// 开关只管「看」:做完的在列底出一张(置灰、拖不动),待排池 / 逾期 / 容量账一概不认它们 —— 否则一按开关,
// 「剩 Xh」就跟着变,看个热闹改了账。
describe('排期看板 · 显示已完成', () => {
  const day = (d: number): string => new Date(2026, 0, d).toISOString()
  const TODAY = new Date(2026, 0, 15).getTime()
  const snap: TasksSnapshot = {
    ...snapshot,
    tasks: [
      { ...task('o1', '还要做'), scheduled: day(15), rank: 1024, effortMin: 60 },
      { ...task('d2', '做完第二'), state: 'DONE', scheduled: day(15), rank: 2048, effortMin: 120, closedAt: day(15) },
      { ...task('d1', '做完第一'), state: 'DONE', scheduled: day(15), rank: 1024, effortMin: 90 },
      { ...task('cx', '取消了'), state: 'CANCELLED', scheduled: day(15), rank: 4096 },
      { ...task('dy', '昨天做完'), state: 'DONE', scheduled: day(14) },
      { ...task('dold', '上周做完'), state: 'DONE', scheduled: day(5) },
      (() => {
        const t: OrgTask = { ...task('dnone', '没排期做完'), state: 'DONE' }
        delete (t as { scheduled?: string }).scheduled
        return t
      })()
    ]
  }
  const col = (ms: number): HTMLElement => host.querySelector<HTMLElement>(`.tp-day[data-zone="${ms}"]`)!
  const cardTitles = (el: ParentNode): string[] => [...el.querySelectorAll('.tp-card .tp-card__t')].map((e) => (e.textContent ?? '').trim())
  const toggle = (): HTMLButtonElement =>
    [...host.querySelectorAll<HTMLButtonElement>('.tv-head .tp-seg button')].find((b) => b.textContent === '已完成')!

  beforeEach(() => {
    act(() => root.unmount())
    localStorage.setItem('selena.tasks.mode', 'board')
    root = createRoot(host)
    render(true, snap)
  })

  it('★ 默认关:一张已完成的都不出;打开后排在那天的在列底(按看板先后),关掉又没了', () => {
    expect(toggle().getAttribute('aria-pressed')).toBe('false')
    expect(host.querySelectorAll('.tp-card.is-done')).toHaveLength(0)
    expect(cardTitles(col(TODAY))).toEqual(['还要做'])
    const capBefore = col(TODAY).querySelector('.tp-cap__lbl')?.textContent

    act(() => toggle().click())
    expect(toggle().getAttribute('aria-pressed')).toBe('true')
    expect(cardTitles(col(TODAY))).toEqual(['还要做', '做完第一', '做完第二', '取消了'])
    expect(cardTitles(col(new Date(2026, 0, 14).getTime()))).toEqual(['昨天做完'])
    // 不吃容量:「会 / 活 / 总」那行一个字都不变(做完的两条估了 3.5h,要是算进去这里必变)
    expect(col(TODAY).querySelector('.tp-cap__lbl')?.textContent).toBe(capBefore)
    // 待排池里没有它们(没排期的、排在这一屏之外的都不进池子,也不算逾期)
    expect(cardTitles(host.querySelector('.tp-pool')!)).toEqual([])
    const done = [...col(TODAY).querySelectorAll<HTMLElement>('.tp-card.is-done')]
    expect(done).toHaveLength(3)
    for (const el of done) {
      expect(el.getAttribute('draggable'), '做完的拖不动').toBe('false')
      expect(el.hasAttribute('data-ord'), '不参与落点下标').toBe(false)
    }
    expect(done.map((el) => el.querySelector('.tp-card__state')?.textContent)).toEqual(['✓ 已完成', '✓ 已完成', 'CANCELLED'])

    act(() => toggle().click())
    expect(host.querySelectorAll('.tp-card.is-done')).toHaveLength(0)
  })

  it('开关记在 localStorage,重开面板还是开着', () => {
    act(() => toggle().click())
    expect(localStorage.getItem('selena.tasks.boardShowDone')).toBe('1')
    act(() => root.unmount())
    root = createRoot(host)
    render(true, snap)
    expect(toggle().getAttribute('aria-pressed')).toBe('true')
    expect(col(TODAY).querySelectorAll('.tp-card.is-done')).toHaveLength(3)
  })
})
