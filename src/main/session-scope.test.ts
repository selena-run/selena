// 会话的归属:**这台机器,不是某个窗口**。
//
// 这两条规则各自错了都很贵、而且都看不见,所以钉在这儿:
//  · 键的形状:`local:<tabId>`。以前是 `${webContentsId}:${tabId}` —— 开第二个窗口会给
//    同一个 tab 起**第二段**会话,两个 SDK 子进程 resume 同一个 sessionId、往同一个 JSONL
//    里写。那不是"两个窗口看同一段对话",是共用文件名的分叉。
//  · 什么时候结束:最后一个窗口关掉**且**没有远程连接。该收没收 = 泄漏 245MB 子进程且没有
//    窗口能让人发现;不该收收了 = 手机还连着,你在路上派的活被电脑那边关个窗就掐了。

import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('./agent', () => ({ createSession: () => ({}) }))
vi.mock('./devserver', () => ({ DevServerManager: class {} }))
vi.mock('./fanout', () => ({ broadcast: () => undefined, peerCount: () => 0 }))

const { ipcContext, shouldReapSessions } = await import('./ipc-context')

describe('会话键', () => {
  it('只认 tabId —— 同一个 tab 在任何窗口都是同一段对话', () => {
    expect(ipcContext.sessionKey('tab-1')).toBe('local:tab-1')
    expect(ipcContext.sessionKey('tab-1')).toBe(ipcContext.sessionKey('tab-1'))
    expect(ipcContext.sessionKey('tab-2')).not.toBe(ipcContext.sessionKey('tab-1'))
  })
})

describe('什么时候结束所有对话', () => {
  it('还有窗口开着 → 不动', () => {
    expect(shouldReapSessions(1, 0)).toBe(false)
    expect(shouldReapSessions(2, 3)).toBe(false)
  })

  // ★ 这条是"关窗不掐手机"的全部内容
  it('窗口全关了但手机还连着 → 不动', () => {
    expect(shouldReapSessions(0, 1)).toBe(false)
  })

  it('窗口全关了、也没人连 → 收', () => {
    expect(shouldReapSessions(0, 0)).toBe(true)
  })
})
