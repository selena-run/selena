// project:close / project:remove 的 sweepProjectResources —— 关掉/移出一个项目要真的
// 把它名下在跑的 agent 会话杀掉,不能只是看着像杀了。
//
// 2026-10-16 发现:b0307f8(会话键从 `${webContentsId}:${tabId}` 改成 `local:<tabId>`)之后,
// 这里按 `${senderId}:` 前缀筛 sessionProjects 的那道判断就再也匹配不上任何 key 了 ——
// 关闭/移出项目从那天起就没有真正杀过一个会话,只是文件监听/终端那两步还在生效,
// 看起来像是起作用的。这个文件此前不存在,没有任何测试盖过这条路径。
//
// 变异验证:把 `if (projectId !== id) continue` 换回 `if (projectId !== id || !key.startsWith(prefix)) continue`
// (prefix = `${senderId}:`)→ 下面「真的杀掉」那条用例当场变红。

import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  ipcMain: {
    handle: (ch: string, fn: (...a: unknown[]) => unknown) => invokes.set(ch, fn),
    on: () => undefined
  }
}))

const invokes = new Map<string, (...a: unknown[]) => unknown>()

vi.mock('./projects', () => ({
  createManagedProject: () => undefined,
  createProjectInFolder: () => undefined,
  listProjects: () => [],
  openFolderProject: async () => null,
  removeProject: (id: string) => (id === 'p1' ? [] : null),
  renameProject: () => null,
  reorderProjects: () => [],
  setCurrentProject: () => false,
  setOpenProjectIds: () => undefined,
  setProjectLayer: () => null
}))
vi.mock('./butler-attention', () => ({ noteProjectSwitched: () => undefined }))
const watchStopped: string[] = []
vi.mock('./fs-ipc', () => ({ stopWatchForProject: (id: string) => watchStopped.push(id) }))
const killedTerminals: Array<{ senderId: number; projectId: string }> = []
vi.mock('./terminal', () => ({
  killTerminalsForProject: (senderId: number, projectId: string) => killedTerminals.push({ senderId, projectId })
}))
vi.mock('./run-store', () => ({ removeProjectRunConfig: () => undefined }))

const { registerProjectHandlers } = await import('./project-ipc')
const { noteBroadcastForBusy, isRunBusy } = await import('./run-busy')

/** 建一个够用的假会话对象 —— 只关心 `end()` 有没有被调到。 */
function fakeSession(): { ended: boolean; end: () => void } {
  const rec = { ended: false, end: () => undefined }
  rec.end = () => {
    rec.ended = true
  }
  return rec
}

describe('project:close / project:remove —— 真的杀掉该项目名下的会话', () => {
  it('不同窗口(不同 senderId)开出来的会话,照样被收 —— 判据是 projectId,不是谁发的请求', () => {
    const sessions = new Map<string, ReturnType<typeof fakeSession>>()
    const sessionProjects = new Map<string, string>()
    const sessionAccounts = new Map<string, string>()

    // 两个 tab 都属于项目 p1,但它们的会话键里不含任何 senderId 信息(local:<tabId>)——
    // 这正是 b0307f8 之后的真实形状。关闭请求本身来自 senderId=7。
    const s1 = fakeSession()
    const s2 = fakeSession()
    sessions.set('local:tab-a', s1)
    sessions.set('local:tab-b', s2)
    sessionProjects.set('local:tab-a', 'p1')
    sessionProjects.set('local:tab-b', 'p1')
    sessionAccounts.set('local:tab-a', 'acc-1')
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 'tab-a', busy: true })

    registerProjectHandlers({
      sessions,
      sessionProjects,
      sessionAccounts
    } as unknown as Parameters<typeof registerProjectHandlers>[0])

    const closeHandler = invokes.get('project:close')!
    closeHandler({ sender: { id: 7 } }, 'p1')

    expect(s1.ended).toBe(true)
    expect(s2.ended).toBe(true)
    expect(sessions.size).toBe(0)
    expect(sessionProjects.size).toBe(0)
    expect(sessionAccounts.size).toBe(0)
    expect(isRunBusy('tab-a')).toBe(false)
    expect(watchStopped).toContain('p1')
    expect(killedTerminals).toContainEqual({ senderId: 7, projectId: 'p1' })
  })

  it('别的项目的会话不受影响', () => {
    const sessions = new Map<string, ReturnType<typeof fakeSession>>()
    const sessionProjects = new Map<string, string>()
    const sessionAccounts = new Map<string, string>()

    const mine = fakeSession()
    const other = fakeSession()
    sessions.set('local:tab-a', mine)
    sessions.set('local:tab-c', other)
    sessionProjects.set('local:tab-a', 'p1')
    sessionProjects.set('local:tab-c', 'p-other')

    registerProjectHandlers({
      sessions,
      sessionProjects,
      sessionAccounts
    } as unknown as Parameters<typeof registerProjectHandlers>[0])

    invokes.get('project:close')!({ sender: { id: 1 } }, 'p1')

    expect(mine.ended).toBe(true)
    expect(other.ended).toBe(false)
    expect(sessionProjects.get('local:tab-c')).toBe('p-other')
  })
})
