// 通知去处的守卫。这道校验守的是一条**跨进程**的路(渲染层 → 主进程 → 渲染层),载荷进
// 渲染层的状态机之前只有它一道 —— 所以除了"认得出正常的",更要钉住"认不出的一律拒"。
import { describe, it, expect } from 'vitest'
import { isNavTarget, NAV_KINDS, type NavTarget } from './nav'

describe('isNavTarget', () => {
  it('① 每种去处都认得', () => {
    const ok: NavTarget[] = [
      { kind: 'app' },
      { kind: 'butler' },
      { kind: 'chat', tabId: 'tab-3' },
      { kind: 'tasks' },
      { kind: 'tasks', taskId: 't-1' },
      { kind: 'plugin-panel', plugin: 'rel', panel: 'main', projectId: 'p1' }
    ]
    for (const t of ok) expect(isNavTarget(t), JSON.stringify(t)).toBe(true)
  })

  it('② 缺字段 / 字段类型不对 → 拒(点了什么都不做,好过跳到一个不存在的东西上)', () => {
    expect(isNavTarget({ kind: 'chat' })).toBe(false)
    expect(isNavTarget({ kind: 'chat', tabId: '' })).toBe(false)
    expect(isNavTarget({ kind: 'chat', tabId: 7 })).toBe(false)
    expect(isNavTarget({ kind: 'tasks', taskId: 7 })).toBe(false)
    expect(isNavTarget({ kind: 'tasks', taskId: '' })).toBe(false)
    const at = { kind: 'plugin-panel', plugin: 'rel', panel: 'main', projectId: 'p1' }
    for (const bad of [{ plugin: '' }, { panel: 'a@b' }, { panel: undefined }, { projectId: '' }, { projectId: 3 }]) {
      expect(isNavTarget({ ...at, ...bad }), JSON.stringify(bad)).toBe(false)
    }
  })

  it('③ 不是去处的东西一律拒', () => {
    for (const v of [null, undefined, 'butler', 42, [], {}, { kind: 'butler2' }, { kind: 42 }]) {
      expect(isNavTarget(v), String(v)).toBe(false)
    }
  })

  it('④ 原型链上的键不算数 —— constructor/toString 不是去处', () => {
    // 用 `in` 而不是 hasOwnProperty 的话这两条会被放行,而且取到的"校验函数"返回 truthy。
    expect(isNavTarget({ kind: 'constructor' })).toBe(false)
    expect(isNavTarget({ kind: 'toString' })).toBe(false)
    expect(isNavTarget({ kind: '__proto__' })).toBe(false)
  })

  it('⑤ NAV_KINDS 和联合类型没走散(每个 kind 都能构造出一个合法去处)', () => {
    expect(NAV_KINDS.sort()).toEqual(['app', 'butler', 'chat', 'plugin-panel', 'tasks'])
  })
})
