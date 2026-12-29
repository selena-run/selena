// project-switch.ts 的单测 —— 仿 leader.test.ts:假 host,不起 BrowserWindow。
//
// ⚠️ **测不到的那一半,说清楚**:这台状态机本身从不 preventDefault、从不知道项目是什么,
// 真正吞住 keydown / 在 keyUp 上调 commit() 的接线在 index.ts 里,那半只能靠
// e2e/project-switch-probe.mjs 与手测守住。别以为这份文件绿了就等于路由是对的。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  commitKeysFor,
  PROJECT_SWITCH_TIMEOUT_MS,
  ProjectSwitchState,
  type ProjectSwitchHost,
  type ProjectSwitchSignal
} from './project-switch'

function makeHost(): ProjectSwitchHost & { pushes: ProjectSwitchSignal[] } {
  const h = {
    pushes: [] as ProjectSwitchSignal[],
    push(signal: ProjectSwitchSignal) {
      h.pushes.push(signal)
    }
  }
  return h
}

describe('ProjectSwitchState', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('一开始不在预览态', () => {
    expect(new ProjectSwitchState(makeHost()).active).toBe(false)
  })

  it('enter:进入预览态并推第一步', () => {
    const host = makeHost()
    const s = new ProjectSwitchState(host)
    s.enter(1)
    expect(s.active).toBe(true)
    expect(host.pushes).toEqual([{ kind: 'step', delta: 1 }])
  })

  it('step:预览态里再敲一下只挪一步,态不变', () => {
    const host = makeHost()
    const s = new ProjectSwitchState(host)
    s.enter(1)
    s.step(1)
    s.step(-1)
    expect(s.active).toBe(true)
    expect(host.pushes).toEqual([
      { kind: 'step', delta: 1 },
      { kind: 'step', delta: 1 },
      { kind: 'step', delta: -1 }
    ])
  })

  it('commit:退出预览态并推一条 commit', () => {
    const host = makeHost()
    const s = new ProjectSwitchState(host)
    s.enter(1)
    s.commit()
    expect(s.active).toBe(false)
    expect(host.pushes).toEqual([{ kind: 'step', delta: 1 }, { kind: 'commit' }])
  })

  it('cancel:退出预览态并推一条 cancel', () => {
    const host = makeHost()
    const s = new ProjectSwitchState(host)
    s.enter(1)
    s.cancel()
    expect(s.active).toBe(false)
    expect(host.pushes).toEqual([{ kind: 'step', delta: 1 }, { kind: 'cancel' }])
  })

  it('不在预览态时 commit / cancel 都是空操作(伪造的 keyUp / Esc 不该凭空提交或取消)', () => {
    const host = makeHost()
    const s = new ProjectSwitchState(host)
    s.commit()
    s.cancel()
    expect(host.pushes).toEqual([])
  })

  it('重复 commit 只生效一次(⌘ 松开之后 keyUp 理论上不会再来,但别信这个假设)', () => {
    const host = makeHost()
    const s = new ProjectSwitchState(host)
    s.enter(1)
    s.commit()
    s.commit()
    expect(host.pushes).toEqual([{ kind: 'step', delta: 1 }, { kind: 'commit' }])
  })

  // 安全阀:真机上 ⌘ 的 keyUp 偶尔会丢(和别的组合键/系统级手势撞在一起),没有这道闸的话
  // `on` 会永远卡在 true 上——渲染层那个高亮框(.projswitch)因此永远不会淡出。见
  // project-switch.ts 里 PROJECT_SWITCH_TIMEOUT_MS 那段注释,2026-09-17 的用户报告。
  describe('安全阀', () => {
    it('到点自动取消,不是提交——没等到的 keyUp 不该被当成用户确认切换了', () => {
      const host = makeHost()
      const s = new ProjectSwitchState(host)
      s.enter(1)
      vi.advanceTimersByTime(PROJECT_SWITCH_TIMEOUT_MS - 1)
      expect(s.active).toBe(true)
      vi.advanceTimersByTime(1)
      expect(s.active).toBe(false)
      expect(host.pushes).toEqual([{ kind: 'step', delta: 1 }, { kind: 'cancel' }])
    })

    it('每次 step 都重新计时——连按得慢一点的人不该被安全阀提前打断', () => {
      const host = makeHost()
      const s = new ProjectSwitchState(host)
      s.enter(1)
      vi.advanceTimersByTime(PROJECT_SWITCH_TIMEOUT_MS - 10)
      s.step(1)
      vi.advanceTimersByTime(20)
      expect(s.active, '旧闹钟把重新计时的这一步掐掉了').toBe(true)
      vi.advanceTimersByTime(PROJECT_SWITCH_TIMEOUT_MS)
      expect(s.active).toBe(false)
    })

    it('手动 commit 之后,那个闹钟不会再响一次(不会在提交完之后凭空补一条 cancel)', () => {
      const host = makeHost()
      const s = new ProjectSwitchState(host)
      s.enter(1)
      s.commit()
      vi.advanceTimersByTime(PROJECT_SWITCH_TIMEOUT_MS * 2)
      expect(host.pushes).toEqual([{ kind: 'step', delta: 1 }, { kind: 'commit' }])
    })

    it('手动 cancel 之后,那个闹钟不会再响一次', () => {
      const host = makeHost()
      const s = new ProjectSwitchState(host)
      s.enter(1)
      s.cancel()
      vi.advanceTimersByTime(PROJECT_SWITCH_TIMEOUT_MS * 2)
      expect(host.pushes).toEqual([{ kind: 'step', delta: 1 }, { kind: 'cancel' }])
    })
  })
})

describe('提交键从键位签名里取(不按平台写死)', () => {
  it('commitKeysFor:取签名里能按住的修饰键,Shift 不算、键本身不算', () => {
    expect(commitKeysFor('meta+/')).toEqual(['meta'])
    expect(commitKeysFor('meta+shift+/')).toEqual(['meta'])
    expect(commitKeysFor('ctrl+/')).toEqual(['control'])
    expect(commitKeysFor('ctrl+alt+/')).toEqual(['control', 'alt'])
    expect(commitKeysFor('shift+/')).toEqual([])
    expect(commitKeysFor('/')).toEqual([])
  })

  it('mac 上改绑成 ctrl+/:松开 Ctrl 才提交,松开 ⌘ 不算(写死平台时正好反过来)', () => {
    const s = new ProjectSwitchState(makeHost(), 'meta')
    s.enter(1, 'ctrl+/')
    expect(s.isCommitKey('Control')).toBe(true)
    expect(s.isCommitKey('Meta')).toBe(false)
  })

  it('Linux 上用 mac 键位 meta+/:松开 Meta 提交(e2e 灌 mac 键位走的就是这条)', () => {
    const s = new ProjectSwitchState(makeHost(), 'control')
    s.enter(1, 'meta+/')
    expect(s.isCommitKey('Meta')).toBe(true)
    expect(s.isCommitKey('Control')).toBe(false)
  })

  it('⌘⇧/ 进来的:松 Shift 不提交,松 ⌘ 提交', () => {
    const s = new ProjectSwitchState(makeHost(), 'meta')
    s.enter(-1, 'meta+shift+/')
    expect(s.isCommitKey('Shift')).toBe(false)
    expect(s.isCommitKey('Meta')).toBe(true)
  })

  it('签名里没有可按住的修饰键 → 退回平台默认', () => {
    const s = new ProjectSwitchState(makeHost(), 'control')
    s.enter(1, 'shift+/')
    expect(s.isCommitKey('Control')).toBe(true)
    expect(s.isCommitKey('Shift')).toBe(false)
  })
})
