// 壳的兜底 —— **只剩一条规矩:文档永远不该滚**;`shortBy` 只服务于读数。
//
// 由来:那 50px 空白为了在 JS 里解决试过四版(照着 visualViewport 画 / 抖 meta / 拉高壳 /
// 启动时重载一次),**全部失败**,最后是在 index.html 里去掉 `viewport-fit=cover` 解决的 ——
// 把安全区还给 iOS。所以这个文件里现在一行都不参与布局。这里守的是另一件事:iOS 给输入框
// 让位时把布局视口滚走、收起键盘后不滚回来(表现:整屏上移 + 底下露白 + 触摸坐标错位 =
// "滑不动")。`shortBy` 留着是因为读数面板要显示"视口和屏幕差多少" —— 万一空白还在,
// 那个数就是下一步的判据。
//
// 不用 jsdom:要造的是 `scrollY` 非 0、`visualViewport` 缺席这些形态,喂一个假 window 更准。

import { describe, it, expect, vi } from 'vitest'
import { guardViewport, keyboardInset, shortBy } from './viewport'

/** 假的 visualViewport(键盘那几条要它)。事件另起 `vv:` 前缀,好和 window 的 resize 分开点。 */
function fakeVV(
  over: Partial<{ height: number; offsetTop: number; scale: number }>,
  handlers: Array<{ type: string; fn: () => void }>
): VisualViewport {
  return {
    width: 375,
    height: 812,
    offsetTop: 0,
    scale: 1,
    ...over,
    addEventListener: (type: string, fn: () => void) => handlers.push({ type: `vv:${type}`, fn }),
    removeEventListener: (type: string, fn: () => void) => {
      const i = handlers.findIndex((h) => h.type === `vv:${type}` && h.fn === fn)
      if (i >= 0) handlers.splice(i, 1)
    }
  } as unknown as VisualViewport
}

function fakeWin(
  scrollY = 0,
  vvOver?: Partial<{ height: number; offsetTop: number; scale: number }>,
  docOver?: Record<string, unknown>
): {
  win: Window
  fire: (type: string, target?: unknown) => void
  scrolls: Array<[number, number]>
  listeners: number
} {
  const handlers: Array<{ type: string; fn: () => void }> = []
  const scrolls: Array<[number, number]> = []
  const state = {
    scrollY,
    innerWidth: 375,
    innerHeight: 812,
    devicePixelRatio: 3,
    location: { hash: '' },
    matchMedia: () => ({ matches: true }),
    getComputedStyle: () => ({ getPropertyValue: () => '0px' }),
    scrollTo: (x: number, y: number) => {
      scrolls.push([x, y])
      state.scrollY = y
    },
    addEventListener: (type: string, fn: () => void) => handlers.push({ type, fn }),
    removeEventListener: (type: string, fn: () => void) => {
      const i = handlers.findIndex((h) => h.type === type && h.fn === fn)
      if (i >= 0) handlers.splice(i, 1)
    },
    setInterval: () => 1,
    clearInterval: () => undefined,
    setTimeout: () => 2,
    clearTimeout: () => undefined,
    screen: { width: 375, height: 812, availHeight: 812 },
    visualViewport: vvOver ? fakeVV(vvOver, handlers) : undefined,
    document: {
      addEventListener: (type: string, fn: () => void) => handlers.push({ type, fn }),
      removeEventListener: (type: string, fn: () => void) => {
        const i = handlers.findIndex((h) => h.type === type && h.fn === fn)
        if (i >= 0) handlers.splice(i, 1)
      },
      documentElement: {
        clientWidth: 375,
        clientHeight: 812,
        style: { setProperty: vi.fn(), removeProperty: vi.fn() }
      },
      body: { appendChild: vi.fn() },
      createElement: () => ({ style: {}, remove: vi.fn() }),
      activeElement: { tagName: 'BODY' },
      querySelector: (sel: string) =>
        sel.includes('viewport')
          ? { getAttribute: () => 'width=device-width, initial-scale=1, viewport-fit=cover', setAttribute: vi.fn() }
          : null,
      // 键盘那几条要盖掉 activeElement / querySelector('.pane') —— 放在最后才盖得住。
      ...docOver
    }
  }
  return {
    win: state as unknown as Window,
    scrolls,
    fire: (type, target) =>
      handlers
        .filter((h) => h.type === type)
        // touchstart 那个要读 `e.target.closest('.topbar')` —— 给它一个"落在顶栏上"的假事件
        .forEach((h) => (h.fn as (e?: unknown) => void)({ target: target ?? { closest: () => ({}) } })),
    get listeners() {
      return handlers.length
    }
  }
}

describe('文档不该滚', () => {
  it('挂上时就把已经滚出去的位置归零', () => {
    const f = fakeWin(56)
    guardViewport(f.win)
    expect(f.scrolls).toEqual([[0, 0]])
  })

  // ★ 无条件 scrollTo 会和 iOS 自己的动画打架 —— 没滚出去就别动它。
  it('没滚出去就一次都不动', () => {
    const f = fakeWin(0)
    guardViewport(f.win)
    f.fire('resize')
    f.fire('pageshow')
    expect(f.scrolls).toEqual([])
  })

  // ★ `focusout` 是关键的那一个:iOS 正是在收起键盘时把文档留在挪过的位置上。
  it('失焦(键盘收起)时归零', () => {
    const f = fakeWin(0)
    guardViewport(f.win)
    ;(f.win as unknown as { scrollY: number }).scrollY = 120
    f.fire('focusout')
    expect(f.scrolls).toEqual([[0, 0]])
  })

  // ★★ 2026-08-05 用户实测补上的:「键盘弹出后还是看不到输入框,**要自己向上滑一下**才看得
  //    到」。那句"滑一下就看到了"说明内容确实被挪到位过 —— 是我们又扯回去的:键盘弹着时
  //    `visualViewport` 的 resize/scroll 一直在报,每报一次就把文档拽回 y=0。
  it('正在打字就一律不归零(别跟 iOS 抢那一下)', () => {
    const f = fakeWin(0, undefined, { activeElement: { tagName: 'INPUT' } })
    guardViewport(f.win)
    ;(f.win as unknown as { scrollY: number }).scrollY = 120
    for (const t of ['resize', 'orientationchange', 'pageshow', 'visibilitychange']) f.fire(t)
    expect(f.scrolls).toEqual([])
  })

  // ★ 但归零本来要收拾的那个场景(**收起键盘之后**没滚回来)一点没丢:那一下
  //   `activeElement` 已经是 body。上面「失焦时归零」那条钉的就是它。
  it('转屏 / 回到前台 / 可视视口变了,都会再看一眼', () => {
    for (const t of ['orientationchange', 'pageshow', 'resize', 'visibilitychange']) {
      const f = fakeWin(0)
      guardViewport(f.win)
      ;(f.win as unknown as { scrollY: number }).scrollY = 30
      f.fire(t)
      expect(f.scrolls, `${t} 应触发归零`).toEqual([[0, 0]])
    }
  })

  it('没有 visualViewport 的老 Safari 也不炸', () => {
    const f = fakeWin(10)
    expect(() => guardViewport(f.win)()).not.toThrow()
  })

  it('摘掉之后监听清零', () => {
    const f = fakeWin()
    const stop = guardViewport(f.win)
    expect(f.listeners).toBeGreaterThan(0)
    stop()
    expect(f.listeners).toBe(0)
  })

  // ★ 读数面板是取证用的,平时**一个节点都不该有** —— 它只在 URL 带 #dbg 时挂。
  it('没有 #dbg 时不挂读数面板', () => {
    const f = fakeWin()
    guardViewport(f.win)
    expect((f.win.document.body.appendChild as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0)
  })

  // ★ 装到主屏之后**没有地址栏**,`#dbg` 加不上去 —— 长按顶栏是那时唯一的入口。
  //   第一版只做了 #dbg,等于把工具放在了它唯一用不上的地方。
  it('长按顶栏能调出读数', () => {
    const f = fakeWin()
    // 假 window 的 setTimeout 立刻执行,好让"长按满 700ms"这件事在测试里确定发生
    ;(f.win as unknown as { setTimeout: (fn: () => void) => number }).setTimeout = (fn) => {
      fn()
      return 2
    }
    guardViewport(f.win)
    const appended = f.win.document.body.appendChild as unknown as { mock: { calls: unknown[] } }
    expect(appended.mock.calls).toHaveLength(0)
    f.fire('touchstart')
    expect(appended.mock.calls).toHaveLength(1)
  })

  it('带 #dbg 时挂上,摘掉时收走', () => {
    const f = fakeWin()
    ;(f.win as unknown as { location: { hash: string } }).location.hash = '#dbg'
    const stop = guardViewport(f.win)
    expect((f.win.document.body.appendChild as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(1)
    stop()
  })
})


describe('布局视口被报短了没有', () => {
  const win = (over: Record<string, unknown> = {}): Window =>
    ({
      matchMedia: () => ({ matches: true }),
      innerWidth: 375,
      innerHeight: 760,
      screen: { width: 375, height: 812 },
      document: { activeElement: { tagName: 'BODY' } },
      ...over
    }) as unknown as Window

  // ★ 用户实测那一次:壳 760、屏幕 812。
  it('standalone 下矮 52px ⇒ 认', () => {
    expect(shortBy(win())).toBe(52)
  })

  it('一样高 ⇒ 不认', () => {
    expect(shortBy(win({ innerHeight: 812 }))).toBe(0)
  })

  // ★ 浏览器里窗口本来就比屏幕矮(地址栏/工具栏)—— 用户实测"浏览器从不出现"。
  it('浏览器里一律不管', () => {
    expect(shortBy(win({ matchMedia: () => ({ matches: false }) }))).toBe(0)
  })

  // ★ 键盘弹起时缩水是对的,不该去"纠正"。
  it('键盘那么大的缩水不认(超过上限)', () => {
    expect(shortBy(win({ innerHeight: 500 }))).toBe(0)
  })

  it('输入框聚焦时一律不管', () => {
    expect(shortBy(win({ document: { activeElement: { tagName: 'TEXTAREA' } } }))).toBe(0)
  })

  // ★ iPad 分屏 / 某些 iOS 版本横屏时 screen 不跟着转 —— 宽度对不上就别猜。
  it('窗口不是整宽(分屏/横屏)一律不管', () => {
    expect(shortBy(win({ innerWidth: 320 }))).toBe(0)
  })
})

// ── 键盘吃掉了底下多少 ─────────────────────────────────────────────────────
// 由来:iOS 不实现 `interactive-widget=resizes-content`(WebKit bug 259770),键盘弹起时
// 布局视口一点不动 —— 壳照旧铺满整屏,语音输入框和底部导航压在键盘底下(用户报:PWA 里
// 键盘一弹看不见输入框)。所以高度只能自己量,而"量错了"的代价是底下凭空一条空白 ——
// 这一带正是为那条空白栽过六次的地方,所以四条排除法一条一条钉住。
describe('键盘吃掉了底下多少', () => {
  const vv = (over: Partial<{ height: number; offsetTop: number; scale: number }>): Window =>
    ({ innerHeight: 812, visualViewport: { height: 812, offsetTop: 0, scale: 1, ...over } }) as unknown as Window

  // ★ iPhone 竖屏中文键盘实测量级。
  it('可视视口矮 336 ⇒ 键盘 336', () => {
    expect(keyboardInset(vv({ height: 476 }))).toBe(336)
  })

  it('没弹 ⇒ 0', () => {
    expect(keyboardInset(vv({}))).toBe(0)
  })

  // ★ 最容易误伤的那一条:浏览器里 Safari 的工具栏也让可视视口矮一截(60~90px),
  //   把它当键盘就等于在浏览器里凭空多出一条空白。
  it('只矮 88(Safari 工具栏那一档)⇒ 不认', () => {
    expect(keyboardInset(vv({ height: 724 }))).toBe(0)
  })

  // ★ 捏合放大时可视视口本来就小一圈 —— 那是人自己放大的,不该动布局。
  it('捏合放大 ⇒ 不认', () => {
    expect(keyboardInset(vv({ height: 476, scale: 1.6 }))).toBe(0)
  })

  // ★ iOS 真会把可视视口整体下移,那时底下剩的空间比 `innerHeight - height` 还要少。
  it('offsetTop 要扣掉', () => {
    expect(keyboardInset(vv({ height: 476, offsetTop: 20 }))).toBe(316)
  })

  it('老 Safari 没有 visualViewport ⇒ 0(不是 NaN)', () => {
    expect(keyboardInset({ innerHeight: 812 } as unknown as Window)).toBe(0)
  })
})

describe('键盘弹起时把壳收紧', () => {
  /** 内容区(贴着底部)+ 一个聚焦在内容区里的输入框。 */
  const paneDoc = (): { pane: Record<string, number>; input: { tagName: string; scrollIntoView: ReturnType<typeof vi.fn> }; doc: Record<string, unknown> } => {
    const pane = { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 }
    const input = { tagName: 'INPUT', scrollIntoView: vi.fn() }
    return {
      pane,
      input,
      doc: { activeElement: input, querySelector: (sel: string) => (sel === '.pane' ? pane : null) }
    }
  }
  const styleOf = (win: Window): { setProperty: ReturnType<typeof vi.fn>; removeProperty: ReturnType<typeof vi.fn> } =>
    win.document.documentElement.style as unknown as { setProperty: ReturnType<typeof vi.fn>; removeProperty: ReturnType<typeof vi.fn> }

  it('键盘一弹就把高度写进 --kb', () => {
    const f = fakeWin(0, { height: 476 })
    guardViewport(f.win)
    expect(styleOf(f.win).setProperty).toHaveBeenCalledWith('--kb', '336px')
  })

  // ★ iOS 上**只有 visualViewport 报**这一下 —— window 的 resize 在键盘弹起时根本不发
  //   (布局视口没变)。所以这条监听必须挂在 vv 上。
  it('vv 的 resize 也走同一条路', () => {
    const f = fakeWin(0, { height: 812 })
    guardViewport(f.win)
    const style = styleOf(f.win)
    style.setProperty.mockClear()
    ;(f.win.visualViewport as unknown as { height: number }).height = 476
    f.fire('vv:resize')
    expect(style.setProperty).toHaveBeenCalledWith('--kb', '336px')
  })

  it('键盘收起就把 --kb 摘掉(不留死内边距)', () => {
    const f = fakeWin(0, { height: 476 })
    guardViewport(f.win)
    const style = styleOf(f.win)
    style.removeProperty.mockClear()
    ;(f.win.visualViewport as unknown as { height: number }).height = 812
    f.fire('vv:resize')
    expect(style.removeProperty).toHaveBeenCalledWith('--kb')
  })

  // ★ 同一个数不该反复写 —— 打字时候选词条会让 vv 抖,每抖一次都拉一下内容区的话,
  //   人正在看的那段就会被扯走。
  it('数没变就一次都不写', () => {
    const f = fakeWin(0, { height: 476 })
    guardViewport(f.win)
    const style = styleOf(f.win)
    style.setProperty.mockClear()
    f.fire('vv:resize')
    f.fire('vv:scroll')
    expect(style.setProperty).not.toHaveBeenCalled()
  })

  // ★ 收紧壳会让内容区当场矮一截:本来贴着底的要重新贴回底(不然最新那条消息被顶出视野),
  //   而聚焦的输入框在内容区**里面**时(秘书草稿框 / 待办详情里那几格)得自己拉进视野。
  it('贴底的内容区重新贴底,聚焦的输入框拉进视野', () => {
    const { pane, input, doc } = paneDoc()
    const f = fakeWin(0, { height: 476 }, doc)
    guardViewport(f.win)
    expect(pane.scrollTop).toBe(2000)
    expect(input.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
  })

  // ★ 人自己翻到上面在看历史 —— 别把他扯回底部。
  it('没贴底就不动内容区', () => {
    const { pane, doc } = paneDoc()
    pane.scrollTop = 200
    const f = fakeWin(0, { height: 476 }, doc)
    guardViewport(f.win)
    expect(pane.scrollTop).toBe(200)
  })

  // ★★ iOS 报键盘不可靠(动画中途报旧值、偶尔一次都不报)。聚焦之后无条件补量一次,
  //    而且 `reveal()` 要**单独**叫一遍 —— 那一次的意义正是"数一次都没变过"时的兜底,
  //    只叫 syncKb 会被"数没变就返回"那条挡掉。
  it('聚焦之后补量一次,并且把框拉进视野', () => {
    const { input, doc } = paneDoc()
    const f = fakeWin(0, { height: 476 }, doc)
    // 假 window 的 setTimeout 立刻执行,好让"等 350ms"这件事在测试里确定发生
    ;(f.win as unknown as { setTimeout: (fn: () => void) => number }).setTimeout = (fn) => {
      fn()
      return 9
    }
    guardViewport(f.win)
    input.scrollIntoView.mockClear()
    f.fire('focusin', input)
    expect(input.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
  })

  it('聚焦的不是输入框就不补量', () => {
    const { input, doc } = paneDoc()
    const f = fakeWin(0, { height: 476 }, doc)
    ;(f.win as unknown as { setTimeout: (fn: () => void) => number }).setTimeout = (fn) => {
      fn()
      return 9
    }
    guardViewport(f.win)
    input.scrollIntoView.mockClear()
    f.fire('focusin', { tagName: 'BUTTON' })
    expect(input.scrollIntoView).not.toHaveBeenCalled()
  })

  // ★ 摘监听必须连 `--kb` 一起收走 —— 留着就是一条谁也不会再更新的死内边距。
  it('摘掉时清掉 --kb', () => {
    const f = fakeWin(0, { height: 476 })
    guardViewport(f.win)()
    expect(styleOf(f.win).removeProperty).toHaveBeenCalledWith('--kb')
  })

  it('vv 上的监听摘干净', () => {
    const f = fakeWin(0, { height: 476 })
    const stop = guardViewport(f.win)
    expect(f.listeners).toBeGreaterThan(0)
    stop()
    expect(f.listeners).toBe(0)
  })
})
