// @vitest-environment jsdom
//
// 分级取消的闸。
//
// 这台分发器唯一的存在理由是那条不变式:**任何时候按它,都回到一个已知的安全状态**。
// 所以断言的重心是**顺序**(最内层先)和**兜底**(一个注册方炸了不许让整条链断掉),
// 不是"能不能调到"。

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CANCEL_LEVEL,
  cancelStackDepth,
  fireCancel,
  registerCancel,
  configureCancelRouting,
  resetCancelStack
} from './cancel-stack'

afterEach(() => resetCancelStack())

describe('fireCancel —— 从最内层往外', () => {
  it('★ 层高的先来(浮层盖过面板,面板盖过正在跑的活儿)', () => {
    const order: string[] = []
    registerCancel(CANCEL_LEVEL.RUNNING, () => {
      order.push('running')
      return true
    })
    registerCancel(CANCEL_LEVEL.OVERLAY, () => {
      order.push('overlay')
      return true
    })
    registerCancel(CANCEL_LEVEL.PANEL, () => {
      order.push('panel')
      return true
    })
    expect(fireCancel()).toBe(true)
    expect(order, '只该有最内那一层被调到').toEqual(['overlay'])
  })

  it('★ 同一层里**后挂载的先取消**(它盖在上面)', () => {
    const order: string[] = []
    registerCancel(CANCEL_LEVEL.OVERLAY, () => {
      order.push('先挂的')
      return true
    })
    registerCancel(CANCEL_LEVEL.OVERLAY, () => {
      order.push('后挂的')
      return true
    })
    fireCancel()
    expect(order).toEqual(['后挂的'])
  })

  it('★★ 返回 false = "我此刻没什么可取消的" → 继续往外找', () => {
    const order: string[] = []
    registerCancel(CANCEL_LEVEL.RUNNING, () => {
      order.push('running')
      return true
    })
    registerCancel(CANCEL_LEVEL.OVERLAY, () => {
      order.push('overlay')
      return false // 浮层此刻其实没开
    })
    expect(fireCancel()).toBe(true)
    expect(order).toEqual(['overlay', 'running'])
  })

  it('★ 谁都没处理 → 返回 false(调用方据此**不** preventDefault)', () => {
    registerCancel(CANCEL_LEVEL.OVERLAY, () => false)
    expect(fireCancel(), '没人处理时那一记 Esc 该照它本来的意思走(比如让 IME 收候选框)').toBe(
      false
    )
  })

  it('空栈也不抛', () => {
    expect(fireCancel()).toBe(false)
  })

  it('★★ 一个注册方抛异常,链条要继续往外走 —— 那正是"总能回到已知状态"的意思', () => {
    const outer = vi.fn().mockReturnValue(true)
    registerCancel(CANCEL_LEVEL.RUNNING, outer)
    registerCancel(CANCEL_LEVEL.OVERLAY, () => {
      throw new Error('这个浮层自己炸了')
    })
    expect(fireCancel()).toBe(true)
    expect(outer, '内层炸了不该让外层也取消不了').toHaveBeenCalled()
  })
})

describe('fireCancel —— 聚焦落在哪个 region 里,那个 region 自己的登记优先', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  const focusIn = (region: string): HTMLElement => {
    const el = document.createElement('div')
    el.setAttribute('data-focus-region', region)
    el.tabIndex = -1
    document.body.appendChild(el)
    el.focus()
    return el
  }

  it('★★ 待办详情(SUBPANEL)和草稿纸(PANEL)同时开着,焦点在草稿纸里 → 数字表让路,先关草稿纸', () => {
    const order: string[] = []
    registerCancel(
      CANCEL_LEVEL.SUBPANEL,
      () => {
        order.push('待办详情')
        return true
      },
      'tasks'
    )
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('草稿纸')
        return true
      },
      'scratch'
    )
    focusIn('scratch')
    expect(fireCancel()).toBe(true)
    expect(order, '数字表本身 SUBPANEL(35) > PANEL(30),但焦点在草稿纸里,该先关它').toEqual([
      '草稿纸'
    ])
  })

  it('焦点在待办里 → 待办自己那条(SUBPANEL)照原来的档位关,不受草稿纸影响', () => {
    const order: string[] = []
    registerCancel(
      CANCEL_LEVEL.SUBPANEL,
      () => {
        order.push('待办详情')
        return true
      },
      'tasks'
    )
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('草稿纸')
        return true
      },
      'scratch'
    )
    focusIn('tasks')
    expect(fireCancel()).toBe(true)
    expect(order).toEqual(['待办详情'])
  })

  it('都没聚焦(比如焦点在 body 上)→ 落回原来的数字表顺序,不受 region 影响', () => {
    const order: string[] = []
    registerCancel(
      CANCEL_LEVEL.SUBPANEL,
      () => {
        order.push('待办详情')
        return true
      },
      'tasks'
    )
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('草稿纸')
        return true
      },
      'scratch'
    )
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(fireCancel()).toBe(true)
    expect(order, '没有焦点信号时,SUBPANEL(35) 数字表本身比 PANEL(30) 内,照旧先试它').toEqual([
      '待办详情'
    ])
  })

  it('★★ 三者都开着(待办 INLINE=50 打标、magit OVERLAY=40 没打标、草稿纸 PANEL=30 打标),焦点在草稿纸里 → magit 原地不动,草稿纸只跳过待办', () => {
    const order: string[] = []
    registerCancel(
      CANCEL_LEVEL.INLINE,
      () => {
        order.push('待办搜索框')
        return false // 焦点不在待办里,它自己也该判定"没什么可取消"
      },
      'tasks'
    )
    registerCancel(CANCEL_LEVEL.OVERLAY, () => {
      order.push('magit 的 transient')
      return false
    })
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('草稿纸')
        return true
      },
      'scratch'
    )
    focusIn('scratch')
    expect(fireCancel()).toBe(true)
    // magit 没打标,必须原地不动(仍按 40 排在 30 前面);草稿纸只需要跳过待办(50→打标未命中),
    // 不需要、也不能跳到 magit 前面。三条两两比较都要能同时成立,不能是"就凑巧对了"。
    expect(order).toEqual(['待办搜索框', 'magit 的 transient', '草稿纸'])
  })

  it('没打 region 的登记方(比如 magit)不受这套聚焦优先影响,顺序和以前一样', () => {
    const order: string[] = []
    registerCancel(CANCEL_LEVEL.OVERLAY, () => {
      order.push('magit 的 transient')
      return true
    })
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('草稿纸')
        return true
      },
      'scratch'
    )
    focusIn('scratch')
    expect(fireCancel()).toBe(true)
    expect(order, 'magit 没打 region,数字表本身 OVERLAY(40) > PANEL(30) 照旧先来').toEqual([
      'magit 的 transient'
    ])
  })

  // 查找栏(find-bar.tsx)、管家聊天抽屉(butler-hub.tsx)和草稿纸是同一种处境:都登记在
  // PANEL=30,和待办详情的 SUBPANEL=35 不是同一棵树,却共享这张数字表 —— 见
  // 设计文档。草稿纸那两条(上面)已经证实过打标
  // 管用,这两条是同一个根因在另外两个登记方上的复现。

  it('★★ 待办详情(SUBPANEL)和查找栏(PANEL)同时开着,焦点在查找栏里 → 数字表让路,先关查找栏', () => {
    const order: string[] = []
    registerCancel(
      CANCEL_LEVEL.SUBPANEL,
      () => {
        order.push('待办详情')
        return true
      },
      'tasks'
    )
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('查找栏')
        return true
      },
      'find-bar'
    )
    focusIn('find-bar')
    expect(fireCancel()).toBe(true)
    expect(order, '数字表本身 SUBPANEL(35) > PANEL(30),但焦点在查找栏里,该先关它').toEqual([
      '查找栏'
    ])
  })

  it('★★ 待办详情(SUBPANEL)和管家聊天抽屉(PANEL)同时开着,焦点在抽屉里 → 数字表让路,先关抽屉', () => {
    const order: string[] = []
    registerCancel(
      CANCEL_LEVEL.SUBPANEL,
      () => {
        order.push('待办详情')
        return true
      },
      'tasks'
    )
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('管家聊天抽屉')
        return true
      },
      'butler-chat'
    )
    focusIn('butler-chat')
    expect(fireCancel()).toBe(true)
    expect(order, '数字表本身 SUBPANEL(35) > PANEL(30),但焦点在管家聊天抽屉里,该先关它').toEqual([
      '管家聊天抽屉'
    ])
  })

  it('焦点在待办里,查找栏/管家抽屉也开着 → 待办自己那条(SUBPANEL)照原来的档位关', () => {
    const order: string[] = []
    registerCancel(
      CANCEL_LEVEL.SUBPANEL,
      () => {
        order.push('待办详情')
        return true
      },
      'tasks'
    )
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('查找栏')
        return true
      },
      'find-bar'
    )
    registerCancel(
      CANCEL_LEVEL.PANEL,
      () => {
        order.push('管家聊天抽屉')
        return true
      },
      'butler-chat'
    )
    focusIn('tasks')
    expect(fireCancel()).toBe(true)
    expect(order).toEqual(['待办详情'])
  })
})

describe('键盘路由 —— 两个键一条链', () => {
  // 监听由模块在"栈从空变非空"时自挂(同 emacs-scroll.ts 的先例),这里只配置 ⌃G 那条。
  // `mount` 返回一个 noop,只是让下面几处 `off()` 读起来仍然对称。
  const mount = (bound = 'ctrl+g') => {
    configureCancelRouting({
      signatureOf: () => bound,
      signatureFor: (e) => (e.ctrlKey && e.key === 'g' ? 'ctrl+g' : e.key),
      capturing: () => false
    })
    return () => {}
  }

  const key = (init: KeyboardEventInit): KeyboardEvent =>
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })

  it('★ Esc 和 ⌃G 都走同一条链', () => {
    const fn = vi.fn().mockReturnValue(true)
    registerCancel(CANCEL_LEVEL.OVERLAY, fn)
    const off = mount()
    window.dispatchEvent(key({ key: 'Escape' }))
    window.dispatchEvent(key({ key: 'g', ctrlKey: true }))
    expect(fn).toHaveBeenCalledTimes(2)
    off()
  })

  it('★★ 有人处理了才 preventDefault;没人处理就放行', () => {
    const off = mount()
    const passed = key({ key: 'Escape' })
    window.dispatchEvent(passed)
    expect(passed.defaultPrevented, '没人处理时该放行').toBe(false)

    registerCancel(CANCEL_LEVEL.OVERLAY, () => true)
    const eaten = key({ key: 'Escape' })
    window.dispatchEvent(eaten)
    expect(eaten.defaultPrevented, '有人处理时该拦下').toBe(true)
    off()
  })

  it('★★ 输入法组合中的 Escape 不算 —— 那一记是给候选框的', () => {
    const fn = vi.fn().mockReturnValue(true)
    registerCancel(CANCEL_LEVEL.OVERLAY, fn)
    const off = mount()
    window.dispatchEvent(key({ key: 'Escape', isComposing: true }))
    expect(fn, '组合中不该触发取消').not.toHaveBeenCalled()
    off()
  })

  it('★ 录制快捷键时完全让路', () => {
    const fn = vi.fn().mockReturnValue(true)
    registerCancel(CANCEL_LEVEL.OVERLAY, fn)
    configureCancelRouting({
      signatureOf: () => 'ctrl+g',
      signatureFor: (e) => e.key,
      capturing: () => true // 正在录
    })
    window.dispatchEvent(key({ key: 'Escape' }))
    expect(fn).not.toHaveBeenCalled()
  })

  it('★ cancel 键被解绑(空串)时,不会把随便一记键当成它', () => {
    const fn = vi.fn().mockReturnValue(true)
    registerCancel(CANCEL_LEVEL.OVERLAY, fn)
    const off = mount('') // 用户把 ⌃G 解绑了
    window.dispatchEvent(key({ key: 'g', ctrlKey: true }))
    expect(fn, '解绑之后 ⌃G 不该再触发').not.toHaveBeenCalled()
    // Esc 仍然管用 —— 它是平台惯例,不受这条绑定影响
    window.dispatchEvent(key({ key: 'Escape' }))
    expect(fn).toHaveBeenCalledTimes(1)
    off()
  })

  it('★★ 没配过 ⌃G 时 Esc 照样管用 —— 组件单测里就是这种情况', () => {
    // 刻意**不调 mount()**:Esc 是平台惯例,模块自己就该认。
    // (这条是被 project-toolbar 那两条红逼出来的:最初要求 App 显式挂监听,
    //  于是任何只渲染一个组件的单测里 Escape 直接失灵。)
    const fn = vi.fn().mockReturnValue(true)
    registerCancel(CANCEL_LEVEL.OVERLAY, fn)
    window.dispatchEvent(key({ key: 'Escape' }))
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('注册方全摘掉之后不再拦', () => {
    const off = registerCancel(CANCEL_LEVEL.OVERLAY, () => true)
    mount()
    off()
    const e = key({ key: 'Escape' })
    window.dispatchEvent(e)
    expect(e.defaultPrevented).toBe(false)
  })
})

describe('注销', () => {
  it('注销之后不再被调到', () => {
    const fn = vi.fn().mockReturnValue(true)
    const off = registerCancel(CANCEL_LEVEL.OVERLAY, fn)
    off()
    fireCancel()
    expect(fn).not.toHaveBeenCalled()
    expect(cancelStackDepth()).toBe(0)
  })

  it('重复注销不炸,也不误删别人', () => {
    const a = vi.fn().mockReturnValue(true)
    const offA = registerCancel(CANCEL_LEVEL.OVERLAY, a)
    registerCancel(CANCEL_LEVEL.OVERLAY, () => false)
    offA()
    offA()
    expect(cancelStackDepth()).toBe(1)
  })

  it('★ 注销中间那个之后,顺序仍然对', () => {
    const order: string[] = []
    registerCancel(CANCEL_LEVEL.RUNNING, () => {
      order.push('running')
      return true
    })
    const offMid = registerCancel(CANCEL_LEVEL.PANEL, () => {
      order.push('panel')
      return true
    })
    registerCancel(CANCEL_LEVEL.OVERLAY, () => {
      order.push('overlay')
      return false
    })
    offMid()
    fireCancel()
    expect(order).toEqual(['overlay', 'running'])
  })
})
