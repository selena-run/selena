// @vitest-environment jsdom
//
// 会话标签(P3-1 从 App() 拆出来的第 4 簇)。跟 useProjects.test.tsx 一个路子:真挂载
// createRoot + act(),用一个 Probe 组件把 hook 返回值捞进闭包变量,不引 testing-library。
//
// 钉的是状态机:newTab/reorderTabsForProject/selectTab/stepTab 只在"当前项目的可见标签"里
// 生效、跨项目互不干扰;answer/answerQuestion 只答自己那批、不碰别的;resumeSessionInNewTab
// 的 loading→载入历史两段式;以及"标签集合跟当前项目保持一致"那条纠正 effect(切项目补
// 空标签 / 切回来落到上次那条)。closeTab/reopenTab/…(⌘⇧T 撤销栈)留在 App.tsx,不在
// 这份的范围内(见 useTabs.ts 头注释)。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Project } from '../../shared/project'

const P1: Project = { id: 'p1', name: 'P1', kind: 'managed', dir: '/p1' }
const P2: Project = { id: 'p2', name: 'P2', kind: 'managed', dir: '/p2' }

const respondPermission = vi.fn()
const respondQuestion = vi.fn()
const sessionTranscript = vi.fn()

;(window as unknown as { api: unknown }).api = {
  agent: { respondPermission, respondQuestion, sessionTranscript }
}

const { useTabs } = await import('./useTabs')
type UseTabsResult = ReturnType<typeof useTabs>

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let latest: UseTabsResult | null = null
let pidProp = 'p1'
let projectsProp: Project[] = [P1, P2]

function Probe(): null {
  latest = useTabs(pidProp, projectsProp)
  return null
}

function render(): void {
  act(() => root.render(<Probe />))
}

beforeEach(() => {
  pidProp = 'p1'
  projectsProp = [P1, P2]
  respondPermission.mockReset()
  respondQuestion.mockReset()
  sessionTranscript.mockReset()
  sessionTranscript.mockResolvedValue({ items: [] })
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
    root.render(<Probe />)
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('useTabs · newTab', () => {
  it('新标签归属当前项目并成为活跃标签', () => {
    act(() => latest?.newTab())
    const created = latest?.tabs.find((t) => t.id === latest?.activeId)
    expect(created?.projectId).toBe('p1')
    expect(created?.items).toEqual([])
  })
})

describe('useTabs · patchTab', () => {
  it('只改命中 id 的那条,其余原样', () => {
    act(() => latest?.newTab())
    const id = latest?.activeId ?? ''
    act(() => latest?.patchTab(id, (t) => ({ ...t, title: '改过的标题' })))
    expect(latest?.tabs.find((t) => t.id === id)?.title).toBe('改过的标题')
    expect(latest?.tabs.find((t) => t.id === 'tab-1')?.title).toBeNull()
  })
})

describe('useTabs · reorderTabsForProject', () => {
  it('只重排目标项目占的槽位,其他项目的标签一个不动', () => {
    // tab-1 是 p1 的(初始),再各开一个 p1/p2 的标签。
    act(() => latest?.newTab()) // tab-2, p1
    pidProp = 'p2'
    render()
    act(() => latest?.newTab()) // tab-3, p2
    const before = latest?.tabs.map((t) => t.id) ?? []
    act(() => latest?.reorderTabsForProject('p1', ['tab-2', 'tab-1']))
    const after = latest?.tabs.map((t) => t.id) ?? []
    // p2 的那条(tab-3)位置不变,p1 的两条按新顺序落回原来的槽位。
    expect(after.filter((id) => id === 'tab-3')).toEqual(before.filter((id) => id === 'tab-3'))
    expect(after.filter((id) => id === 'tab-1' || id === 'tab-2')).toEqual(['tab-2', 'tab-1'])
  })

  it('orderedIds 跟这个项目现有标签对不上时整体放弃', () => {
    const before = latest?.tabs.map((t) => t.id) ?? []
    act(() => latest?.reorderTabsForProject('p1', ['not-a-real-id']))
    expect(latest?.tabs.map((t) => t.id)).toEqual(before)
  })
})

describe('useTabs · selectTab', () => {
  it('只在当前项目的可见标签里数,越界夹到首尾', () => {
    act(() => latest?.newTab()) // tab-2, p1 —— 现在 p1 有 tab-1、tab-2
    act(() => latest?.selectTab(1))
    expect(latest?.activeId).toBe('tab-1')
    act(() => latest?.selectTab(2))
    expect(latest?.activeId).toBe('tab-2')
    act(() => latest?.selectTab(99))
    expect(latest?.activeId).toBe('tab-2') // 夹到最后一个
  })
})

describe('useTabs · stepTab', () => {
  it('少于两个可见标签时不动', () => {
    act(() => latest?.stepTab('next-tab'))
    expect(latest?.activeId).toBe('tab-1')
  })

  it('走到头绕回去,且只在当前项目的可见标签里走', () => {
    act(() => latest?.newTab()) // tab-2, p1
    act(() => latest?.selectTab(1)) // 回到 tab-1
    act(() => latest?.stepTab('next-tab'))
    expect(latest?.activeId).toBe('tab-2')
    act(() => latest?.stepTab('next-tab')) // 绕回去
    expect(latest?.activeId).toBe('tab-1')
    act(() => latest?.stepTab('prev-tab')) // 反向也绕
    expect(latest?.activeId).toBe('tab-2')
  })

  it('⌃U N:一次跨 N 个,跨过头照样绕', () => {
    for (let i = 0; i < 4; i++) act(() => latest?.newTab()) // tab-2…tab-5
    act(() => latest?.selectTab(1))
    act(() => latest?.stepTab('next-tab', 3))
    expect(latest?.activeId).toBe('tab-4')
    act(() => latest?.stepTab('next-tab', 13)) // 13 = 绕两圈再走 3 个
    expect(latest?.activeId).toBe('tab-2')
    act(() => latest?.stepTab('prev-tab', 12))
    expect(latest?.activeId).toBe('tab-5')
  })
})

describe('useTabs · answer / answerQuestion', () => {
  it('answer 只清掉命中 requestId 的那些 perms,respondPermission 逐条调用', () => {
    const id = latest?.activeId ?? ''
    act(() =>
      latest?.patchTab(id, (t) => ({
        ...t,
        perms: [
          { requestId: 'r1', toolName: 'x', input: {} } as never,
          { requestId: 'r2', toolName: 'y', input: {} } as never
        ]
      }))
    )
    act(() => latest?.answer(id, [{ requestId: 'r1', toolName: 'x', input: {} } as never], 'allow'))
    expect(respondPermission).toHaveBeenCalledWith('r1', { behavior: 'allow' })
    expect(latest?.tabs.find((t) => t.id === id)?.perms.map((p) => p.requestId)).toEqual(['r2'])
  })

  it('answer 的 deny 带文字时把 message 一起递给 respondPermission', () => {
    const id = latest?.activeId ?? ''
    act(() => latest?.answer(id, [{ requestId: 'r3', toolName: 'x', input: {} } as never], 'deny', '  换个办法  '))
    expect(respondPermission).toHaveBeenCalledWith('r3', { behavior: 'deny', message: '换个办法' })
  })

  it('answerQuestion 清掉命中 requestId 的那条 ask,respondQuestion 收到原样 reply', () => {
    const id = latest?.activeId ?? ''
    act(() =>
      latest?.patchTab(id, (t) => ({
        ...t,
        asks: [{ requestId: 'q1', questions: [] } as never]
      }))
    )
    const reply = { kind: 'answer', answers: [] } as never
    act(() => latest?.answerQuestion(id, { requestId: 'q1', questions: [] } as never, reply))
    expect(respondQuestion).toHaveBeenCalledWith('q1', reply)
    expect(latest?.tabs.find((t) => t.id === id)?.asks).toEqual([])
  })
})

describe('useTabs · resumeSessionInNewTab', () => {
  it('先开一个带 loading 提示的新标签,历史载入后替换成正文并调 after', async () => {
    sessionTranscript.mockResolvedValue({ items: [{ kind: 'user', text: '你好' }] })
    let afterTabId: string | null = null
    act(() => latest?.resumeSessionInNewTab('sess-1', '继续对话', { after: (id) => (afterTabId = id) }))
    const id = latest?.activeId ?? ''
    expect(latest?.tabs.find((t) => t.id === id)?.items[0]?.kind).toBe('notice')
    await vi.waitFor(() => expect(latest?.tabs.find((t) => t.id === id)?.items.some((it) => it.kind === 'user')).toBe(true))
    expect(afterTabId).toBe(id)
  })

  it('inherit 时延续原标签的 model/effort/mode/projectId', async () => {
    const srcId = latest?.activeId ?? ''
    act(() => latest?.patchTab(srcId, (t) => ({ ...t, model: 'opus', effort: 'low', mode: 'plan' })))
    act(() => latest?.resumeSessionInNewTab('sess-2', '分叉', { inherit: srcId }))
    const newId = latest?.activeId ?? ''
    const t = latest?.tabs.find((x) => x.id === newId)
    expect(t?.model).toBe('opus')
    expect(t?.effort).toBe('low')
    expect(t?.mode).toBe('plan')
    await vi.waitFor(() => expect(sessionTranscript).toHaveBeenCalledWith('sess-2'))
  })

  it('sessionId=null(改写的是第一条):空白标签、继承设置、不载历史,after 跑时新标签已在 state 里', async () => {
    const srcId = latest?.activeId ?? ''
    act(() => latest?.patchTab(srcId, (t) => ({ ...t, model: 'opus', effort: 'low', mode: 'plan' })))
    sessionTranscript.mockClear()
    let seenInState: boolean | null = null
    act(() =>
      latest?.resumeSessionInNewTab(null, '改写', {
        inherit: srcId,
        // sendTurn 按 id 从 App 的 stateRef 现找标签 —— after 跑时新标签必须已经提交进 state。
        after: (id) => (seenInState = !!latest?.tabs.some((t) => t.id === id))
      })
    )
    const id = latest?.activeId ?? ''
    const t = latest?.tabs.find((x) => x.id === id)
    expect(id).not.toBe(srcId)
    expect(t?.sessionId ?? null).toBeNull()
    expect(t?.items).toEqual([])
    expect(t?.model).toBe('opus')
    expect(t?.mode).toBe('plan')
    expect(seenInState).toBe(true)
    expect(sessionTranscript).not.toHaveBeenCalled()
  })

  it('历史载入失败时留一句提示,仍然调 after', async () => {
    sessionTranscript.mockRejectedValue(new Error('nope'))
    let called = false
    act(() => latest?.resumeSessionInNewTab('sess-3', '继续对话', { after: () => (called = true) }))
    const id = latest?.activeId ?? ''
    await vi.waitFor(() => expect(called).toBe(true))
    const first = latest?.tabs.find((t) => t.id === id)?.items[0]
    expect(first?.kind === 'notice' ? first.text : '').toContain('没能载入')
  })
})

describe('useTabs · loadTabPast(手机上接回来的历史会话)', () => {
  const texts = (id: string): string[] =>
    (latest?.tabs.find((t) => t.id === id)?.items ?? []).filter((it) => it.kind === 'user').map((it) => ('text' in it ? it.text : ''))

  it('★★ 旧记录补在前面,这期间已经来的实时内容留在后面;接回来之后才说的那几条不重复取', async () => {
    let give = (_: unknown): void => {}
    sessionTranscript.mockReturnValue(new Promise((r) => (give = r)))
    const id = latest?.activeId ?? ''
    act(() => latest?.loadTabPast(id, 'p2', { sessionId: 's-old', items: 2 }))
    expect(sessionTranscript).toHaveBeenCalledWith('s-old', 'p2') // 按它自己的项目读,不按当前项目
    expect(latest?.tabs.find((t) => t.id === id)?.items).toHaveLength(1)
    // 手机接回来就问了一句,已经从实时那条路画上了;记录里也有了它。
    act(() => latest?.patchTab(id, (t) => ({ ...t, items: [...t.items, { id: 9001, kind: 'user', text: '新问的' }] })))
    await act(async () =>
      give({ items: [{ kind: 'user', text: '旧一' }, { kind: 'user', text: '旧二' }, { kind: 'user', text: '新问的' }] })
    )
    expect(texts(id)).toEqual(['旧一', '旧二', '新问的'])
    const items = latest?.tabs.find((t) => t.id === id)?.items ?? []
    expect(items.some((it) => it.kind === 'notice' && it.noticeKind === 'progress')).toBe(false)
    expect(new Set(items.map((it) => it.id)).size).toBe(items.length)
  })

  it('读不出来 ⇒ 换成一句话,实时内容不动', async () => {
    sessionTranscript.mockRejectedValue(new Error('nope'))
    const id = latest?.activeId ?? ''
    act(() => latest?.patchTab(id, (t) => ({ ...t, items: [{ id: 9001, kind: 'user', text: '新问的' }] })))
    await act(async () => latest?.loadTabPast(id, 'p1', { sessionId: 's-old', items: 2 }))
    const items = latest?.tabs.find((t) => t.id === id)?.items ?? []
    expect(items[0]?.kind === 'notice' ? items[0].text : '').toContain('没能载入')
    expect(texts(id)).toEqual(['新问的'])
  })
})

describe('useTabs · 标签集合跟当前项目保持一致', () => {
  it('切到一个还没有标签的项目,自动补一条空标签并激活它', () => {
    pidProp = 'p2'
    render()
    const visible = latest?.tabs.filter((t) => t.projectId === 'p2')
    expect(visible?.length).toBe(1)
    expect(latest?.activeId).toBe(visible?.[0].id)
  })

  it('切回来落到切走前那一条,而不是这个项目的第一条', () => {
    act(() => latest?.newTab()) // tab-2, p1, 且激活
    pidProp = 'p2'
    render() // 补出 p2 的标签并激活
    pidProp = 'p1'
    render() // 切回 p1
    expect(latest?.activeId).toBe('tab-2')
  })
})
