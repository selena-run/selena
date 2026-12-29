// 前缀键那一格可变状态 —— 定时器、推送、退出时的善后。
//
// host 是注入的,所以整台状态机不用起 BrowserWindow 就能开一遍(这正是把它从 index.ts 拆出来
// 的理由:那个文件 import electron,单测碰不了)。
//
// ⚠️ **测不到的那一半,说清楚**:动作的分发(fireAction)留在 index.ts 里,因为它要 WebContents
// 和 focus()。它的两条纪律 —— family 直接键返回 false、前缀键返回 true —— 只能靠
// e2e/whichkey-probe.mjs 与手测 R1/R4 守住。别以为这份文件绿了就等于路由是对的。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LeaderState, type LeaderHost, type LeaderPush } from './leader'
import { LEADER_TIMEOUT_MS } from '../shared/leader'

const SIGNAL: LeaderPush = {
  prefix: 'meta+k',
  path: [],
  next: [
    { kind: 'group', key: 'w', name: '面板' },
    { kind: 'action', key: ',', action: 'open-settings' }
  ]
}
/** 下沉一层之后那张表。 */
const INNER: LeaderPush = {
  prefix: 'meta+k',
  path: ['w'],
  next: [{ kind: 'action', key: 't', action: 'toggle-toolbar' }]
}

function makeHost(): LeaderHost & { pushes: Array<LeaderPush | null>; clears: number } {
  const h = {
    pushes: [] as Array<LeaderPush | null>,
    clears: 0,
    push(signal: LeaderPush | null) {
      h.pushes.push(signal)
    },
    clearMods() {
      h.clears++
    }
  }
  return h
}

describe('LeaderState', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('一开始不在等待态', () => {
    expect(new LeaderState(makeHost()).active).toBe(false)
  })

  it('enter:进入等待态并把这一层推给渲染层', () => {
    const host = makeHost()
    const s = new LeaderState(host)
    s.enter(SIGNAL)
    expect(s.active).toBe(true)
    expect(s.path).toEqual([])
    expect(host.pushes).toEqual([SIGNAL])
  })

  describe('下沉', () => {
    it('descend:换一层、推新表,等待态继续活着', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.enter(SIGNAL)
      s.descend(INNER)
      expect(s.active).toBe(true)
      expect(s.path).toEqual(['w'])
      expect(host.pushes).toEqual([SIGNAL, INNER])
      expect(host.clears, '下沉不是退出,不该熄灭编号').toBe(0)
    })

    it('退出之后 path 清空(下次进来从顶层开始)', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.enter(SIGNAL)
      s.descend(INNER)
      s.exit('fired')
      expect(s.path).toEqual([])
      s.enter(SIGNAL)
      expect(s.path).toEqual([])
    })

    it('不在等待态时 descend 是空操作(伪造的 IPC 不该凭空造出一个等待态)', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.descend(INNER)
      expect(s.active).toBe(false)
      expect(host.pushes).toEqual([])
    })

    // ⌫ 退一层(2026-08-16)。和 descend 走同一条「换一层」的路,只是方向相反 ——
    // 所以那三条不变式(等待态还活着 / 不熄灭编号 / 重新计时)对它一样成立。
    it('ascend:退回上一层,等待态继续活着', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.enter(SIGNAL)
      s.descend(INNER)
      s.ascend(SIGNAL)
      expect(s.active).toBe(true)
      expect(s.path).toEqual([])
      expect(host.pushes).toEqual([SIGNAL, INNER, SIGNAL])
      expect(host.clears, '退一层不是退出,不该熄灭编号').toBe(0)
    })

    it('page:还在这一层,只把翻了几下记进去;换一层就从头数', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      const full = { ...INNER, full: true as const }
      s.enter(SIGNAL)
      expect(s.full).toBe(false)
      s.expand(full)
      expect(s.full).toBe(true)
      s.page(1)
      s.page(1)
      s.page(-1)
      expect(s.path).toEqual(['w'])
      expect(host.pushes.slice(2)).toEqual([1, 2, 1].map((page) => ({ ...full, page })))
      s.expand(full)
      s.page(-1)
      expect(host.pushes.at(-1)).toEqual({ ...full, page: -1 })
      s.exit('cancel')
      expect(s.full).toBe(false)
      s.page(1)
      expect(host.pushes.at(-1), '等待态已经结束').toBeNull()
    })

    it('不在等待态时 ascend 也是空操作', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.ascend(SIGNAL)
      expect(s.active).toBe(false)
      expect(host.pushes).toEqual([])
    })

    // 一棵深一点的树,用户读第二层要时间 —— 不重新计时的话安全阀会在他读的时候把等待态抽走。
    it('★ 每次下沉都重新计时', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.enter(SIGNAL)
      vi.advanceTimersByTime(LEADER_TIMEOUT_MS - 10)
      s.descend(INNER)
      vi.advanceTimersByTime(20)
      expect(s.active, '旧闹钟把新一层掐掉了').toBe(true)
      vi.advanceTimersByTime(LEADER_TIMEOUT_MS)
      expect(s.active).toBe(false)
    })
  })

  it('exit:退出、推一条 null、并熄灭标签编号', () => {
    const host = makeHost()
    const s = new LeaderState(host)
    s.enter(SIGNAL)
    s.exit('fired')
    expect(s.active).toBe(false)
    expect(host.pushes).toEqual([SIGNAL, null])
    expect(host.clears).toBe(1)
  })

  // ★ 这条就是坑① 的闸。等待态里被吞掉的每一记键都等于放弃了它的 keyUp,退出那一刻是
  // 最后一次能让标签编号灭掉的机会 —— 漏一条路径,用户就会看见数字赖在标签上。
  it('★ 每一条退出理由都调了 clearMods', () => {
    for (const reason of ['fired', 'cancel', 'unknown', 'passthrough', 'timeout', 'blur', 'capture', 'mouse'] as const) {
      const host = makeHost()
      const s = new LeaderState(host)
      s.enter(SIGNAL)
      s.exit(reason)
      expect(host.clears, `退出理由 ${reason} 没有熄灭编号`).toBe(1)
    }
  })

  it('不在等待态时 exit 是空操作(不推、不清)', () => {
    const host = makeHost()
    const s = new LeaderState(host)
    s.exit('blur')
    expect(host.pushes).toEqual([])
    expect(host.clears).toBe(0)
  })

  it('重复 exit 只生效一次', () => {
    const host = makeHost()
    const s = new LeaderState(host)
    s.enter(SIGNAL)
    s.exit('cancel')
    s.exit('blur')
    expect(host.pushes).toEqual([SIGNAL, null])
    expect(host.clears).toBe(1)
  })

  describe('安全阀', () => {
    it('到点自动退出', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.enter(SIGNAL)
      vi.advanceTimersByTime(LEADER_TIMEOUT_MS - 1)
      expect(s.active).toBe(true)
      vi.advanceTimersByTime(1)
      expect(s.active).toBe(false)
      expect(host.pushes).toEqual([SIGNAL, null])
    })

    it('enter 两次不会漏掉旧定时器(第二次重新计时,不会被第一次的闹钟提前掐掉)', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.enter(SIGNAL)
      vi.advanceTimersByTime(LEADER_TIMEOUT_MS - 10)
      s.enter(SIGNAL)
      vi.advanceTimersByTime(20)
      expect(s.active, '旧闹钟不该把新的等待态掐掉').toBe(true)
      vi.advanceTimersByTime(LEADER_TIMEOUT_MS)
      expect(s.active).toBe(false)
    })

    it('手动退出之后,那个闹钟不会再响一次', () => {
      const host = makeHost()
      const s = new LeaderState(host)
      s.enter(SIGNAL)
      s.exit('cancel')
      vi.advanceTimersByTime(LEADER_TIMEOUT_MS * 2)
      expect(host.pushes).toEqual([SIGNAL, null])
      expect(host.clears).toBe(1)
    })
  })
})
