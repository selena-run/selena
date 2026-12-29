// changedSoon:150ms 合并一拍,带上这一拍变了的集成 id;有人说不清是谁(不带 id)就整拍发 null = 全部重拉。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const broadcast = vi.fn()
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
vi.mock('../fanout', () => ({ broadcast: (...a: unknown[]) => broadcast(...a) }))

const { changedSoon } = await import('./index')
const { CH } = await import('../../shared/api/channels')

beforeEach(() => {
  vi.useFakeTimers()
  broadcast.mockClear()
})

describe('changedSoon', () => {
  it('一拍里的 id 去重合并成一次广播;下一拍从空开始', () => {
    changedSoon('a')
    changedSoon('b')
    changedSoon('a')
    expect(broadcast).not.toHaveBeenCalled()
    vi.advanceTimersByTime(150)
    expect(broadcast).toHaveBeenCalledTimes(1)
    expect(broadcast).toHaveBeenLastCalledWith(CH.integrations.changed, ['a', 'b'])
    changedSoon('c')
    vi.advanceTimersByTime(150)
    expect(broadcast).toHaveBeenLastCalledWith(CH.integrations.changed, ['c'])
  })
  it('★ 这一拍里有一次说不清是谁:整拍发 null(不能只发带了 id 的那几家),下一拍恢复', () => {
    changedSoon('a')
    changedSoon()
    changedSoon('b')
    vi.advanceTimersByTime(150)
    expect(broadcast).toHaveBeenLastCalledWith(CH.integrations.changed, null)
    changedSoon('b')
    vi.advanceTimersByTime(150)
    expect(broadcast).toHaveBeenLastCalledWith(CH.integrations.changed, ['b'])
  })
})
