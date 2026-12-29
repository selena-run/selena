// @vitest-environment jsdom
//
// 历史列表「认哪一份回包」。远程项目的列表要等那台机器答,回来得慢:人已经切到别的项目了,
// 上一个项目的那份才到 —— 照收的话,这个项目的侧栏里全是别人的对话,点开还续错地方。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SessionListing, SessionSummary } from '../../shared/agent'
import { useHistory, type HistorySidebarState } from './useHistory'

type Reply = { ok: (r: SessionListing) => void; bad: (e: Error) => void }
let asked: Reply[] = []
const sessions = vi.fn((_limit?: number) => new Promise<SessionListing>((ok, bad) => void asked.push({ ok, bad })))
;(window as unknown as { api: unknown }).api = { platform: 'darwin', agent: { sessions } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const row = (id: string): SessionSummary => ({ id, title: id, realTitle: true, mtime: 1, tags: [] })

let host: HTMLDivElement
let root: Root
let got: HistorySidebarState

function Host({ project }: { project: string }): null {
  got = useHistory(null, project, false)
  return null
}
const show = (project: string): Promise<void> => act(async () => root.render(<Host project={project} />))
const settle = (f: () => void): Promise<void> =>
  act(async () => {
    f()
    await Promise.resolve()
  })
const ids = (): string[] => got.sessions.map((s) => s.id)

beforeEach(() => {
  asked = []
  sessions.mockClear()
  host = document.createElement('div')
  root = createRoot(host)
})
afterEach(() => act(() => root.unmount()))

describe('useHistory', () => {
  it('★ 切走之后才到的上一个项目那份不收,成功和失败都一样', async () => {
    await show('vm')
    await show('here')
    expect(asked).toHaveLength(2)
    await settle(() => asked[1]!.ok({ sessions: [row('mine')] }))
    await settle(() => asked[0]!.ok({ sessions: [row('theirs')] }))
    expect(ids()).toEqual(['mine'])

    await show('vm')
    await show('here')
    await settle(() => asked[3]!.ok({ sessions: [row('mine')] }))
    await settle(() => asked[2]!.bad(new Error('隧道断了')))
    expect(ids()).toEqual(['mine'])
    expect(got.sessionsError).toBeNull()
  })

  it('「缺了一个引擎的记录」跟着最新那份走:读全了就收掉,整个读不到时换成错误', async () => {
    await show('p')
    await settle(() => asked[0]!.ok({ sessions: [row('a')], partial: 'Codex 的历史没读到' }))
    expect([ids(), got.sessionsPartial, got.sessionsError]).toEqual([['a'], 'Codex 的历史没读到', null])

    act(() => got.loadSessions())
    await settle(() => asked[1]!.ok({ sessions: [row('a'), row('b')] }))
    expect([ids(), got.sessionsPartial]).toEqual([['a', 'b'], null])

    act(() => got.loadSessions())
    await settle(() => asked[2]!.ok({ sessions: [row('a')], partial: 'Codex 的历史没读到' }))
    act(() => got.loadSessions())
    await settle(() => asked[3]!.bad(new Error('桥断了')))
    expect([ids(), got.sessionsPartial, got.sessionsError]).toEqual([[], null, '桥断了'])
  })
})
