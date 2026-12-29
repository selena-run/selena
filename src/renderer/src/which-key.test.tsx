// @vitest-environment jsdom
//
// 提示面板的**时机**与**代价**。画什么由 shared/keybinds.test.ts 守(纯数据),这里守的是
// 只有真跑一遍 React 才验得到的四件事:
//   ① 延迟语义 —— 按得快就根本不弹(而不是"弹了再藏");
//   ② 三道硬熄灭 + Esc/普通键 那半张网,一条都不能漏(漏一条 = 面板赖在屏幕上);
//   ③ ★ **按前缀键不会让 App 重渲染** —— 这条是 tab-numbers.tsx 那段注释的机制化,见下;
//   ④ portal 到 body + 四种位置的类名。
//
// 跟着 project-toolbar.test.tsx 的做法:文件级 docblock 单独开 jsdom,不引 @testing-library,
// 直接 react-dom/client。⚠️ ui-shared 在**模块加载时**就读 window.api.platform,桥必须在
// import 之前立好 —— 静态 import 会被提到文件顶,所以下面用动态 import。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { LeaderSignal } from '../../shared/keybinds'

/** 主进程那一路的假桥:测试自己拿着 emit,想什么时候推就什么时候推。 */
let emit: (signal: LeaderSignal | null) => void = () => undefined
let emitUndefined: (sequence: string) => void = () => undefined
const cancelLeader = vi.fn()
const api = {
  platform: 'darwin',
  shortcuts: {
    onLeader: (cb: (s: LeaderSignal | null) => void) => {
      emit = cb
      return () => {
        emit = () => undefined
      }
    },
    onLeaderUndefined: (cb: (sequence: string) => void) => {
      emitUndefined = cb
      return () => {
        emitUndefined = () => undefined
      }
    },
    onDescribeArm: () => () => undefined,
    onDescribeKey: () => () => undefined,
    cancelLeader
  }
}
;(window as unknown as { api: unknown }).api = api
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { LeaderPanel, useLeaderPrefix, setLeaderPrefs, getLeaderPrefs, LEADER_DELAY_DEFAULT } =
  await import('./which-key')
const { currentMessage, clearMessage } = await import('./echo')
const { withArg } = await import('./prefix-arg')
const { useLeaderImePark } = await import('./leader-ime')

const SIGNAL: LeaderSignal = {
  prefix: 'meta+k',
  path: [],
  next: [
    { kind: 'group', key: 'w', name: '面板' },
    { kind: 'action', key: ',', action: 'open-settings' }
  ]
}
/** 下沉一层之后那张表。 */
const INNER: LeaderSignal = {
  prefix: 'meta+k',
  path: ['w'],
  next: [{ kind: 'action', key: 't', action: 'toggle-toolbar' }]
}

let host: HTMLDivElement
let root: Root

/** 面板的宿主。它 portal 到 body,所以断言一律查 document,不查这个容器。 */
function Harness(): React.JSX.Element {
  useLeaderPrefix()
  return <LeaderPanel />
}

const panel = (): Element | null => document.querySelector('.whichkey')

function mount(node: React.JSX.Element): void {
  act(() => {
    root.render(node)
  })
}

/** 推一个等待态信号。 */
function send(signal: LeaderSignal | null): void {
  act(() => {
    emit(signal)
  })
}

function tick(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

/** 改偏好。组件已经挂着时它会通知订阅者,所以得包 act。 */
function setPrefs(next: Parameters<typeof setLeaderPrefs>[0]): void {
  act(() => {
    setLeaderPrefs(next)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  cancelLeader.mockClear()
  setLeaderPrefs({ delayMs: LEADER_DELAY_DEFAULT, placement: 'bar' })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  host.remove()
  vi.useRealTimers()
})

describe('什么时候浮出来', () => {
  it('到点之前一个像素都没有,到点才出现', () => {
    mount(<Harness />)
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT - 1)
    expect(panel(), '还没到点就画出来了 —— 那这个延迟等于没有').toBeNull()
    tick(1)
    expect(panel()).not.toBeNull()
  })

  // 按得快的人一辈子看不到这块面板 —— 这正是它该有的样子。
  it('★ 手快:到点前主进程说退出了,面板从头到尾没出现过', () => {
    mount(<Harness />)
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT - 50)
    send(null)
    // 把时钟推很远:timer 要是没被真正 clear 掉,它会在这儿冒出来。
    tick(LEADER_DELAY_DEFAULT * 10)
    expect(panel()).toBeNull()
  })

  it('延迟设成 0 就立刻弹(不排一个 0ms 的 timer 白掉一帧)', () => {
    setLeaderPrefs({ delayMs: 0, placement: 'bar' })
    mount(<Harness />)
    send(SIGNAL)
    expect(panel()).not.toBeNull()
  })

  it('已经在屏上时换一层前缀:立刻换内容,不重新计时', () => {
    mount(<Harness />)
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT)
    expect(panel()).not.toBeNull()
    send({ prefix: 'meta+j', path: [], next: [{ kind: 'action', key: '.', action: 'toggle-butler' }] })
    expect(panel(), '换内容时不该闪一下消失').not.toBeNull()
    expect(document.querySelector('.whichkey__prefix')?.textContent).toContain('⌘J')
  })

  it('抬头写着前缀键,live 组列出能按的那几条', () => {
    mount(<Harness />)
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT)
    expect(document.querySelector('.whichkey__prefix')?.textContent).toContain('⌘K')
    expect(document.querySelectorAll('.whichkey__cols .whichkey__row').length).toBe(2)
  })
})

describe('多级', () => {
  const shown = (s: LeaderSignal): void => {
    mount(<Harness />)
    send(s)
    tick(LEADER_DELAY_DEFAULT)
    expect(panel()).not.toBeNull()
  }

  // `+` 前缀是 emacs which-key 的写法 —— 一眼分得出「按下去还有一层」和「按下去就执行了」。
  it('组画成 +名字,而且和叶子在视觉上分开', () => {
    shown(SIGNAL)
    const rows = [...document.querySelectorAll('.whichkey__cols .whichkey__row')]
    const group = rows.find((r) => r.querySelector('.whichkey__name')?.textContent === '+面板')
    expect(group, '组没画出来').toBeTruthy()
    expect(group?.classList.contains('is-group'), '组行少了 is-group,视觉上和叶子分不开').toBe(true)
    const leaf = rows.find((r) => r.querySelector('.whichkey__cap')?.textContent === ',')
    expect(leaf?.classList.contains('is-group'), '叶子不该标 is-group').toBe(false)
  })

  // 深一层之后「我是怎么走到这儿的」是用户唯一会问的问题。
  //
  // ⚠️ 断言的是**小写** `w`。2026-08-15 之前这里写的是 `W` —— 那时路径里每一记都过
  // formatSignature,它的兜底分支是 `toUpperCase()`。现在走 formatLeaderStep,小写照原样,
  // 因为 `w` 和 `shift+w` 得是看得出区别的两条路径(见下面那条)。
  it('★ 下沉之后抬头把走过的路都摆出来', () => {
    shown(INNER)
    const head = document.querySelector('.whichkey__prefix')?.textContent ?? ''
    expect(head).toContain('⌘K')
    expect(head, '抬头没写出已经按过的 w').toContain('w')
  })

  it('下沉时面板不闪 —— 立刻换内容,不重新计时', () => {
    shown(SIGNAL)
    send(INNER)
    expect(panel(), '换层时不该消失再出现').not.toBeNull()
    expect(document.querySelector('.whichkey__prefix')?.textContent).toContain('w')
  })

  it('读屏那一行也把路径念全', () => {
    shown(INNER)
    expect(document.querySelector('.whichkey__sr')?.textContent).toContain('w')
  })

  // ★★ 大小写敏感(用户 2026-08-15 要的)在**界面上**的兑现。
  //
  // 状态机那边早就分得开(leader.test.ts 里那三条钉着),但两条路径在面板上都画成 `G` 的话,
  // 用户看到的是一模一样的两行 —— 能力等于没做。这条测就是 formatLeaderStep 存在的全部理由:
  // 只要有人把它换回 formatSignature,两个键帽会立刻变成同一个字符,这里当场红。
  it('★★ 同一层的 g 与 shift+g 画成两个**不同**的字符', () => {
    shown({
      prefix: 'meta+k',
      path: [],
      next: [
        { kind: 'action', key: 'g', action: 'toggle-toolbar' },
        { kind: 'action', key: 'shift+g', action: 'toggle-butler' }
      ]
    })
    const caps = [...document.querySelectorAll('.whichkey__cols .whichkey__cap')].map(
      (c) => c.textContent
    )
    expect(caps, 'g 该画成小写 g、shift+g 该画成大写 G').toEqual(['g', 'G'])
  })

  // ⚠️ 只对**单个字母**特判。带别的修饰键的一概原样转发给 formatSignature ——
  // 那儿 ⌃ / ⌥ 必须画出来,不然 `ctrl+d` 和裸 `d` 也就分不开了。
  it('带别的修饰键的后续键仍按签名画', () => {
    shown({
      prefix: 'meta+k',
      path: [],
      next: [{ kind: 'action', key: 'ctrl+d', action: 'toggle-butler' }]
    })
    expect(document.querySelector('.whichkey__cols .whichkey__cap')?.textContent).toBe('⌃D')
  })
})

describe('具名键与上档标点', () => {
  it('空格 / Tab / 方向键画成符号,Shift+标点画成打出来的那个字符', () => {
    mount(<Harness />)
    send({
      prefix: 'alt+m',
      path: [],
      next: ['space', 'tab', 'arrowleft', 'ctrl+space', 'shift+/', 'shift+=', 'shift+['].map((key) => ({
        kind: 'group' as const,
        key,
        name: key
      }))
    })
    tick(LEADER_DELAY_DEFAULT)
    const caps = [...document.querySelectorAll('.whichkey__cols .whichkey__cap')].map((c) => c.textContent)
    expect(caps).toEqual(['⎵', '⇥', '←', '⌃⎵', '?', '+', '{'])
  })
})

describe('⌃H / ? 全部摊开', () => {
  const FULL: LeaderSignal = {
    prefix: 'alt+m',
    path: [],
    full: true,
    next: [
      { kind: 'action', key: 'w t', action: 'toggle-toolbar' },
      { kind: 'action', key: ',', action: 'open-settings' }
    ]
  }
  const esc = (): string => document.querySelector('.whichkey__esc')?.textContent ?? ''

  it('★ 立刻画,不等那段停顿 —— 那一记就是「拿给我看」', () => {
    mount(<Harness />)
    send(SIGNAL)
    expect(panel(), '前提:还在停顿里').toBeNull()
    send(FULL)
    expect(panel()).not.toBeNull()
    // 停顿里排着的那个 timer 也得撤掉:它到点会把面板又换一遍。
    expect(vi.getTimerCount()).toBe(0)
  })

  it('一行是一整串,一记一个键帽', () => {
    mount(<Harness />)
    send(FULL)
    const rows = [...document.querySelectorAll('.whichkey__cols .whichkey__row')].map((r) =>
      [...r.querySelectorAll('.whichkey__cap')].map((c) => c.textContent)
    )
    expect(rows).toEqual([['w', 't'], [',']])
  })

  it('摊开时一律用整宽的横条,位置在顶部的留在顶部', () => {
    const at = (): string => document.querySelector('.whichkey__box.is-full')?.parentElement?.className ?? ''
    setPrefs({ delayMs: 0, placement: 'card' })
    mount(<Harness />)
    send(SIGNAL)
    expect(document.querySelector('.whichkey--card')).not.toBeNull()
    send(FULL)
    expect(at()).toBe('whichkey whichkey--bar')
    setPrefs({ delayMs: 0, placement: 'top' })
    expect(at()).toBe('whichkey whichkey--top')
  })

  it('有组才提示 ⌃H;摊开之后说一声已经是全部了', () => {
    mount(<Harness />)
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT)
    expect(esc()).toContain('⌃H 全部摊开')
    send(INNER)
    expect(esc(), '这一层没有组,画出来就是一记按了没变化的键').not.toContain('⌃H')
    send({ ...INNER, full: true })
    expect(esc()).toContain('已全部摊开')
  })

  // 版式照着真 Chromium 量出来的那一组写:一栏 277 宽、栏距 18,一页两栏,一共五栏 —— jsdom 不排版。
  describe('一屏装不下', () => {
    let tall = true
    const spies: Array<{ mockRestore: () => void }> = []
    beforeEach(() => {
      tall = true
      const stub = (prop: 'scrollHeight' | 'clientHeight' | 'scrollWidth' | 'clientWidth', v: () => number): void => {
        spies.push(vi.spyOn(Element.prototype, prop, 'get').mockImplementation(v))
      }
      stub('scrollHeight', () => (tall ? 2195 : 667))
      stub('clientHeight', () => 667)
      stub('scrollWidth', () => 1457)
      stub('clientWidth', () => 572)
      const real = window.getComputedStyle.bind(window)
      spies.push(
        vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) =>
          el.className === 'whichkey__cols' ? ({ columnGap: '18px' } as CSSStyleDeclaration) : real(el, pseudo)
        )
      )
    })
    afterEach(() => {
      for (const s of spies.splice(0)) s.mockRestore()
    })
    const shift = (): string => document.querySelector<HTMLElement>('.whichkey__cols')?.style.transform ?? ''

    it('★ 抬头写第几页 / 共几页和翻页的键,翻过头绕回来', () => {
      mount(<Harness />)
      send(FULL)
      expect(esc()).toContain('第 1 / 3 页 ⌃N⌃P 翻页')
      expect(shift()).toBe('')
      send({ ...FULL, page: 1 })
      expect(esc()).toContain('第 2 / 3 页')
      expect(shift(), '挪的是整整一页的宽').toBe('translateX(-590px)')
      send({ ...FULL, page: 3 })
      expect(esc()).toContain('第 1 / 3 页')
      send({ ...FULL, page: -1 })
      expect(esc()).toContain('第 3 / 3 页')
      tall = false
      send({ ...FULL, path: ['w'] })
      expect(esc(), '换了一层又装得下了').toContain('已全部摊开')
      expect(shift()).toBe('')
    })

    it('⌃N 在这一层绑着命令时,写的是 PageDown / PageUp', () => {
      mount(<Harness />)
      send({ ...FULL, next: [...FULL.next, { kind: 'action', key: 'ctrl+n', action: 'new-tab' }] })
      expect(esc()).toContain('PgDnPgUp 翻页')
    })

    it('没摊开的那块也装不下时照实说,并指到 ⌃H', () => {
      mount(<Harness />)
      send(INNER)
      tick(LEADER_DELAY_DEFAULT)
      expect(esc()).toContain('没列全 · ⌃H 全部摊开')
    })
  })
})

describe('⌫ 退一层', () => {
  const esc = (path: string[]): string => {
    send({ prefix: 'alt+m', path, next: [{ kind: 'action', key: 't', action: 'toggle-toolbar' }] })
    tick(LEADER_DELAY_DEFAULT)
    return document.querySelector('.whichkey__esc')?.textContent ?? ''
  }
  it('刚按完唤醒键时没有上一层可退 —— ⌃X 那棵树的 path 里带着根,也一样', () => {
    mount(<Harness />)
    expect(esc([])).not.toContain('退一层')
    expect(esc(['ctrl+x'])).not.toContain('退一层')
    expect(esc(['w'])).toContain('退一层')
    expect(esc(['ctrl+x', 'w'])).toContain('退一层')
  })
})

describe('★ 连按态', () => {
  const STAY: LeaderSignal = {
    prefix: 'alt+m',
    path: [],
    stay: '对话标签',
    next: [
      { kind: 'action', key: '] n arrowright', action: 'next-tab' },
      { kind: 'action', key: 'd', action: 'close-tab' }
    ]
  }

  it('不等延迟当场摆出来;一行几种按法用 / 隔开,说清别的键照常执行', () => {
    mount(<Harness />)
    send(STAY)
    expect(panel(), '它会改几个裸键的意思,不能等').not.toBeNull()
    expect(document.querySelector('.whichkey__prefix')?.textContent).toContain('对话标签')
    const rows = [...document.querySelectorAll('.whichkey__row')].map((r) => r.textContent)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatch(/^\]\/n\/→/)
    expect(document.querySelector('.whichkey__esc')?.textContent).toMatch(/照常执行.*Esc 退出/)
    send(null)
    expect(panel()).toBeNull()
  })

  it('焦点跑进网页预览(窗口自己没失焦):面板收掉,也告诉主进程;普通等待态不用', () => {
    mount(<Harness />)
    send(STAY)
    act(() => void window.dispatchEvent(new Event('blur')))
    expect(panel()).toBeNull()
    expect(cancelLeader).toHaveBeenCalledTimes(1)
    send(SIGNAL)
    act(() => void window.dispatchEvent(new Event('blur')))
    expect(cancelLeader).toHaveBeenCalledTimes(1)
  })

  // ⌃X z 重复的是「列表往下一行」这种时,那条命令是替人合成一记 ⌃N 做的(context-commands.ts)。
  it('★ 替人按的那一记不算人按了别的键:面板还在,点鼠标照样告诉主进程', () => {
    mount(<Harness />)
    send(STAY)
    const press = (): void =>
      void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }))
    act(() => withArg(null, press))
    expect(panel()).not.toBeNull()
    act(() => void window.dispatchEvent(new MouseEvent('mousedown')))
    expect(cancelLeader).toHaveBeenCalledTimes(1)
    send(STAY)
    act(press)
    expect(panel(), '人自己按的照旧撤掉').toBeNull()
  })
})

describe('没绑的键', () => {
  it('★ 在底栏说一句「⌃X ⌃K 没有绑定」', () => {
    mount(<Harness />)
    clearMessage()
    act(() => emitUndefined('ctrl+x ctrl+k'))
    expect(currentMessage()).toBe('⌃X ⌃K 没有绑定')
    // 打头那记按完整签名画,后面的按路径画(小写就是小写)。
    act(() => emitUndefined('alt+m g shift+/'))
    expect(currentMessage()).toBe('⌥M g ? 没有绑定')
  })
})

describe('怎么熄灭', () => {
  const shown = (): void => {
    mount(<Harness />)
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT)
    expect(panel()).not.toBeNull()
  }

  it('主进程的退出信号(第一顺位)', () => {
    shown()
    send(null)
    expect(panel()).toBeNull()
  })

  it('窗口失焦', () => {
    shown()
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(panel()).toBeNull()
  })

  it('页面切走', () => {
    shown()
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(panel()).toBeNull()
  })

  it('鼠标按下 —— 而且要告诉主进程(它自己看不见鼠标)', () => {
    shown()
    act(() => {
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(panel()).toBeNull()
    expect(cancelLeader).toHaveBeenCalledTimes(1)
  })

  it('Esc 与普通键各熄一次', () => {
    for (const key of ['Escape', 'z']) {
      shown()
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      })
      expect(panel(), `${key} 没能熄灭它`).toBeNull()
      send(null)
    }
  })

  // 用户按着 ⌘ 犹豫的那一刻 —— 面板正是为他准备的,不能自己跑掉。
  it('★ 纯修饰键的 keydown **不**熄灭', () => {
    shown()
    for (const key of ['Meta', 'Control', 'Alt', 'Shift', 'CapsLock']) {
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      })
      expect(panel(), `按住 ${key} 时面板不该消失`).not.toBeNull()
    }
  })

  // 那边的组字事件不经过 DOM,键上的 isComposing 恒是 false。
  it('★ 代码编辑器里拼音打到一半的键**不**熄灭,选完字的照常熄', () => {
    const ime = createRoot(document.createElement('div'))
    const Ime = (): null => (useLeaderImePark(), null)
    act(() => ime.render(<Ime />))
    const context = new EventTarget()
    const code = Object.assign(document.createElement('div'), { editContext: context, tabIndex: 0 })
    document.body.append(code)
    code.focus()
    const press = (): void =>
      act(() => void code.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true })))

    shown()
    context.dispatchEvent(new Event('compositionstart'))
    press()
    expect(panel()).not.toBeNull()
    context.dispatchEvent(new Event('compositionend'))
    press()
    expect(panel()).toBeNull()
    act(() => ime.unmount())
    code.remove()
  })

  it('armed 状态下卸载:之后推时钟不抛、也不会凭空冒出面板', () => {
    mount(<Harness />)
    send(SIGNAL)
    act(() => {
      root.unmount()
    })
    expect(() => tick(LEADER_DELAY_DEFAULT * 3)).not.toThrow()
    expect(panel()).toBeNull()
    // afterEach 会再 unmount 一次 —— 重新建一个 root 顶上,免得它对着已卸载的树报错。
    root = createRoot(host)
  })
})

// ★★ 这条是本文件存在的最大理由。
//
// 它锁的不是功能,是**代价**:哪天有人把「此刻在不在等待态」挪回 App 的 useState,一切照常
// 工作、所有别的测试照样绿 —— 只是每按一次前缀键就重渲染一次全应用。而那件事在这个仓库里
// 有前科:它当过「秘书回答复制不了」那个 bug 的引信(重渲染重写 innerHTML、把用户刚拖好的
// 选区折叠掉,而最容易撞上的一次正是他按下 ⌘C 的那个 ⌘)。整段在 tab-numbers.tsx:31-44。
describe('★ 代价:按前缀键不该惊动 App', () => {
  it('面板从无到有,外面那棵树一帧都不掉', () => {
    let renders = 0
    function Probe(): React.JSX.Element {
      renders++
      return <div>app</div>
    }
    mount(
      <>
        <Probe />
        <Harness />
      </>
    )
    const before = renders
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT)
    expect(panel(), '前提:面板确实画出来了').not.toBeNull()
    expect(renders, 'App 因为一次前缀键重渲染了 —— 状态是不是被挪回 useState 了?').toBe(before)
    send(null)
    expect(panel()).toBeNull()
    expect(renders, '退出等待态同样不该惊动 App').toBe(before)
  })
})

describe('长相', () => {
  it('portal 到 body,不留在宿主容器里', () => {
    mount(<Harness />)
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT)
    const el = panel()
    expect(el).not.toBeNull()
    expect(document.body.contains(el as Node)).toBe(true)
    expect(host.contains(el as Node), '留在容器里的话,壁纸模式的 backdrop-filter 会把它拖出窗口').toBe(false)
  })

  it('四种位置各给各的类名', () => {
    for (const placement of ['bar', 'top', 'card', 'center'] as const) {
      setPrefs({ delayMs: 0, placement })
      mount(<Harness />)
      send(SIGNAL)
      expect(document.querySelector(`.whichkey--${placement}`), placement).not.toBeNull()
      send(null)
    }
  })

  it('读屏那一行常驻 DOM(等要念的时候才插进去,多数读屏根本不播)', () => {
    mount(<Harness />)
    const sr = document.querySelector('.whichkey__sr')
    expect(sr, '面板没出现时它也该在').not.toBeNull()
    expect(sr?.textContent).toBe('')
    send(SIGNAL)
    tick(LEADER_DELAY_DEFAULT)
    expect(document.querySelector('.whichkey__sr')?.textContent).toContain('⌘K')
    // 面板本体对读屏隐藏 —— 二十几行键帽念出来是灾难(同 TabNum 的做法)。
    expect(panel()?.getAttribute('aria-hidden')).toBe('true')
  })

  it('偏好改了就地生效(设置页调滑块时不用重开面板)', () => {
    expect(getLeaderPrefs().placement).toBe('bar')
    setLeaderPrefs({ delayMs: 0, placement: 'center' })
    mount(<Harness />)
    send(SIGNAL)
    expect(document.querySelector('.whichkey--center')).not.toBeNull()
  })
})
