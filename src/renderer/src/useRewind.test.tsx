// @vitest-environment jsdom
//
// 回退 / 分叉(P3-1 从 App() 拆出来的第 6/6 簇,也是最后一簇)。跟 useRightPane.test.tsx
// 一个路子:真挂载 createRoot + act(),用一个 Probe 组件把 hook 返回值捞进闭包变量,不引
// testing-library,`patchTab` 用 Probe 里一份本地 `useState<Tab[]>` 真实实现。
//
// 钉的是状态机:restoreCheckpoint 的成功/失败分支(含"回退成功后同步 AI 上下文"那条
// `agent.send`,尤其是它带的 resume/projectId/model/mode/effort 字段);previewRewind 的
// IPC 调用形状(和 restoreCheckpoint 共用同一条 rewindCtxFor,只是 dry-run);forkFromHere
// 的成功/失败分支;forkAndRewind 的先后顺序(先 restoreCheckpoint 再 forkFromHere);
// startEdit 的 editing 状态 + 填回输入框(没有 rewindUuid 时整个是空操作);resendEdited
// 的分叉→回退→在新标签里重发这个顺序,以及分叉失败时返回 false、原对话不受影响。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Tab, UserChatItem } from './chat-types'

function fixtureTab(id: string, projectId: string, over: Partial<Tab> = {}): Tab {
  return {
    id,
    projectId,
    title: null,
    items: [],
    perms: [],
    asks: [],
    running: false,
    model: '',
    effort: 'high',
    mode: 'edit',
    usage: null,
    startedAt: null,
    rightTabs: [],
    activeRightId: '',
    plan: null,
    sessionId: 'sess-src',
    todos: [],
    turnActivity: {},
    ...over
  } as Tab
}

const rewind = vi.fn()
const rewindPreview = vi.fn()
const fork = vi.fn()
const send = vi.fn()
const reload = vi.fn()

;(window as unknown as { api: unknown }).api = {
  agent: { rewind, rewindPreview, fork, send },
  preview: { reload }
}

const { useRewind } = await import('./useRewind')
type UseRewindResult = ReturnType<typeof useRewind>

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let latest: UseRewindResult | null = null
let currentTabs: Tab[] = []
let setTabsNow: (tabs: Tab[]) => void = () => {}
let pidProp = 'p1'
let activeIdProp = 't1'
let initialTabs: Tab[] = []

const resumeSessionInNewTab = vi.fn()
const sendTurn = vi.fn()
const setInputSpy = vi.fn()

function Probe({ initial }: { initial: Tab[] }): null {
  const [tabs, setTabs] = useState<Tab[]>(initial)
  currentTabs = tabs
  setTabsNow = setTabs
  const patchTab = (id: string, fn: (t: Tab) => Tab): void =>
    setTabs((prev) => prev.map((t) => (t.id === id ? fn(t) : t)))
  const idCounter = useRef(1000)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  latest = useRewind(pidProp, tabs, activeIdProp, patchTab, idCounter, {
    resumeSessionInNewTab,
    sendTurn,
    setInput: setInputSpy,
    inputRef
  })
  return null
}

// 每次 render() 都是**一次全新挂载**(`key` 递增,`useState` 的初值重新生效)——同
// useRightPane.test.tsx 的道理,测试改 initialTabs/pidProp/activeIdProp 后必须调它才生效。
let mountKey = 0
function render(): void {
  mountKey += 1
  act(() => root.render(<Probe key={mountKey} initial={initialTabs} />))
}

beforeEach(() => {
  pidProp = 'p1'
  activeIdProp = 't1'
  initialTabs = [fixtureTab('t1', 'p1')]
  rewind.mockReset()
  rewindPreview.mockReset()
  fork.mockReset()
  send.mockReset()
  reload.mockReset()
  resumeSessionInNewTab.mockReset()
  sendTurn.mockReset()
  setInputSpy.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
  render()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('useRewind · restoreCheckpoint', () => {
  it('成功:标记 restoring→restored,posts 通知,刷新预览,且带 resume/projectId 同步 AI 上下文', async () => {
    initialTabs = [
      fixtureTab('t1', 'p1', {
        items: [{ id: 1, kind: 'checkpoint', uuid: 'u1', fileCount: 2 }],
        rightTabs: [{ id: 'rt-1', kind: 'site', title: '预览', loadedName: null }],
        sessionId: 'sess-1',
        model: 'opus',
        mode: 'edit',
        effort: 'high'
      })
    ]
    render()
    rewind.mockResolvedValue({ ok: true, filesChanged: 3 })
    await act(async () => {
      latest?.restoreCheckpoint('u1')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(rewind).toHaveBeenCalledWith('t1', 'u1', { resume: 'sess-1', projectId: 'p1' })
    const t = currentTabs.find((x) => x.id === 't1')
    const cp = t?.items.find((it) => it.kind === 'checkpoint')
    expect(cp?.restoring).toBe(false)
    expect(cp?.restored).toBe(true)
    expect(t?.items.some((it) => it.kind === 'notice' && it.text.includes('还原了 3 个文件'))).toBe(true)
    expect(reload).toHaveBeenCalledWith('rt-1')
    expect(send).toHaveBeenCalledWith(
      't1',
      expect.stringContaining('回退到了之前的一个进度点'),
      expect.objectContaining({ resume: 'sess-1', projectId: 'p1', model: 'opus', mode: 'edit' })
    )
  })

  it('★ 失败:说一声(warn —— error 会让正在跑的这一轮被算成没跑完),不刷新预览,不同步 AI', async () => {
    initialTabs = [
      fixtureTab('t1', 'p1', {
        items: [{ id: 1, kind: 'checkpoint', uuid: 'u1', fileCount: 0 }],
        rightTabs: [{ id: 'rt-1', kind: 'site', title: '预览', loadedName: null }]
      })
    ]
    render()
    rewind.mockResolvedValue({ ok: false, error: '回退失败了' })
    await act(async () => {
      latest?.restoreCheckpoint('u1')
      await Promise.resolve()
      await Promise.resolve()
    })
    const t = currentTabs.find((x) => x.id === 't1')
    expect(t?.items.some((it) => it.kind === 'notice' && it.level === 'warn' && it.text === '回退失败了')).toBe(true)
    expect(reload).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('projectId 兜底:tab 没有 projectId 时用 pid 参数', async () => {
    initialTabs = [fixtureTab('t1', '', { sessionId: 'sess-1' })]
    render()
    rewind.mockResolvedValue({ ok: true, filesChanged: 0 })
    await act(async () => {
      latest?.restoreCheckpoint('u1')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(send).toHaveBeenCalledWith('t1', expect.any(String), expect.objectContaining({ projectId: 'p1' }))
  })
})

describe('useRewind · 撤销一次回退', () => {
  const settle = async (fn: () => void): Promise<void> => {
    await act(async () => {
      fn()
      for (let i = 0; i < 6; i++) await Promise.resolve()
    })
  }
  const notices = (): Array<Extract<Tab['items'][number], { kind: 'notice' }>> =>
    (currentTabs[0]?.items ?? []).flatMap((it) => (it.kind === 'notice' ? [it] : []))

  beforeEach(async () => {
    initialTabs = [fixtureTab('t1', 'p1', { sessionId: 'sess-1', rightTabs: [{ id: 'rt-1', kind: 'site', title: '预览', loadedName: null }] })]
    render()
    rewind.mockResolvedValue({ ok: true, filesChanged: 2, undo: 'undo:abc' })
    await settle(() => latest?.restoreCheckpoint('u1'))
    send.mockClear()
    reload.mockClear()
    rewind.mockReset()
  })

  it('★ 回退的通知带着凭据;撤销成了:按钮收走、说一声、刷新预览、告诉模型', async () => {
    expect(notices()).toMatchObject([{ level: 'info', undo: 'undo:abc' }])
    rewind.mockResolvedValue({ ok: true, filesChanged: 2 })
    await settle(() => latest?.restoreCheckpoint('undo:abc'))
    expect(rewind).toHaveBeenCalledWith('t1', 'undo:abc', { resume: 'sess-1', projectId: 'p1' })
    expect(notices().map((n) => [n.undo, n.undoing])).toEqual([[undefined, undefined], [undefined, undefined]])
    expect(notices()[1]).toMatchObject({ level: 'info', text: '已撤销回退(放回了 2 个文件)。' })
    expect(reload).toHaveBeenCalledWith('rt-1')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('t1', expect.stringContaining('撤销了上一次文件回退'), expect.objectContaining({ resume: 'sess-1', projectId: 'p1' }))
  })

  it('★ 等的那会儿标签关了:什么都不发(发了会在这个 id 下另开一段空会话)', async () => {
    let done: (r: unknown) => void = () => {}
    rewind.mockReturnValue(new Promise((r) => (done = r)))
    await settle(() => latest?.restoreCheckpoint('undo:abc'))
    await act(async () => setTabsNow([]))
    await settle(() => done({ ok: true, filesChanged: 1 }))
    expect(send).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('★ 那句提示可能就是建会话的第一句:带上这个标签的 MCP / 权限覆盖,和它是哪个引擎聊的', async () => {
    const layer = { mcp: { github: false }, perm: { allow: [], deny: ['Bash(rm:*)'] } }
    await act(async () => setTabsNow([{ ...currentTabs[0]!, layer, runtime: 'codex' }]))
    rewind.mockResolvedValue({ ok: true, filesChanged: 1 })
    await settle(() => latest?.restoreCheckpoint('undo:abc'))
    expect(send).toHaveBeenCalledWith('t1', expect.any(String), expect.objectContaining({ layer, engine: 'codex', resume: 'sess-1' }))
  })

  it('★ 从确认页拿回来的凭据(标签里没有那条通知):说的也是撤销', async () => {
    rewind.mockResolvedValue({ ok: true, filesChanged: 3 })
    await settle(() => latest?.restoreCheckpoint('undo:lost'))
    expect(notices()[1]).toMatchObject({ level: 'info', text: '已撤销回退(放回了 3 个文件)。' })
    expect(send).toHaveBeenCalledWith('t1', expect.stringContaining('撤销了上一次文件回退'), expect.anything())
  })

  it('★ 没撤成:说原话,按钮还在、能再点,不惊动模型', async () => {
    rewind.mockResolvedValue({ ok: false, filesChanged: 0, error: '回退之后 a.ts又改过' })
    await settle(() => latest?.restoreCheckpoint('undo:abc'))
    expect(notices()[0]).toMatchObject({ undo: 'undo:abc', undoing: undefined })
    expect(notices()[1]).toMatchObject({ level: 'warn', text: '回退之后 a.ts又改过' })
    expect(send).not.toHaveBeenCalled()
    rewind.mockRejectedValue(new Error('ipc'))
    await settle(() => latest?.restoreCheckpoint('undo:abc'))
    expect(notices()[0]).toMatchObject({ undo: 'undo:abc', undoing: undefined })
    expect(notices()[2]).toMatchObject({ level: 'warn', text: '撤销失败,请稍后再试。' })
  })

  it('★ 凭据作废了(用过 / 快照被回收):说原话,按钮收走', async () => {
    rewind.mockResolvedValue({ ok: false, filesChanged: 0, error: '用过了', undoGone: true })
    await settle(() => latest?.restoreCheckpoint('undo:abc'))
    expect(notices()[0]).toMatchObject({ undo: undefined, undoing: undefined })
    expect(notices()[1]).toMatchObject({ level: 'warn', text: '用过了' })
    expect(send).not.toHaveBeenCalled()
  })

  it('正在撤销时再点不重复发', async () => {
    let done: (r: unknown) => void = () => {}
    rewind.mockReturnValue(new Promise((r) => (done = r)))
    await settle(() => latest?.restoreCheckpoint('undo:abc'))
    expect(notices()[0]).toMatchObject({ undoing: true })
    await settle(() => latest?.restoreCheckpoint('undo:abc'))
    expect(rewind).toHaveBeenCalledTimes(1)
    await settle(() => done({ ok: true, filesChanged: 1 }))
    expect(notices()[0]?.undo).toBeUndefined()
  })

  it('★ 回退做到一半失败、但给了凭据:失败那条也能撤销', async () => {
    rewind.mockResolvedValue({ ok: false, filesChanged: 0, error: '写不进去', undo: 'undo:half' })
    await settle(() => latest?.restoreCheckpoint('u2'))
    expect(notices()[1]).toMatchObject({ level: 'warn', text: '写不进去', undo: 'undo:half' })
    expect(send).not.toHaveBeenCalled()
  })
})

describe('useRewind · previewRewind', () => {
  it('dry-run 走同一条 rewindCtxFor,原样透传 IPC 返回值', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { sessionId: 'sess-1' })]
    render()
    const preview = { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 2 }
    rewindPreview.mockResolvedValue(preview)
    const r = await latest?.previewRewind('u1')
    expect(rewindPreview).toHaveBeenCalledWith('t1', 'u1', { resume: 'sess-1', projectId: 'p1' })
    expect(r).toEqual(preview)
  })
})

describe('useRewind · forkFromHere', () => {
  it('成功:在新标签里 resumeSessionInNewTab(inherit 原标签)', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { title: '聊聊天', sessionId: 'sess-1' })]
    render()
    fork.mockResolvedValue({ ok: true, sessionId: 'sess-forked' })
    await act(async () => {
      latest?.forkFromHere('u1')
      await Promise.resolve()
    })
    expect(resumeSessionInNewTab).toHaveBeenCalledWith('sess-forked', '聊聊天(分支)', { inherit: 't1' })
  })

  it('失败:posts 错误通知,不开新标签', async () => {
    initialTabs = [fixtureTab('t1', 'p1')]
    render()
    fork.mockResolvedValue({ ok: false, error: '分叉出岔子了' })
    await act(async () => {
      latest?.forkFromHere('u1')
      await Promise.resolve()
    })
    expect(resumeSessionInNewTab).not.toHaveBeenCalled()
    const t = currentTabs.find((x) => x.id === 't1')
    expect(t?.items.some((it) => it.kind === 'notice' && it.text === '分叉出岔子了')).toBe(true)
  })

  it('★ 这一趟根本没回来(reject):也说一声,不是没反应', async () => {
    initialTabs = [fixtureTab('t1', 'p1')]
    render()
    fork.mockRejectedValue(new Error('ipc'))
    await act(async () => {
      latest?.forkFromHere('u1')
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
    expect(currentTabs[0]?.items).toMatchObject([{ kind: 'notice', level: 'error', text: '分叉失败,请稍后再试。' }])
  })

  it('无标题时用默认「对话分支」', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { title: '新对话', sessionId: 'sess-1' })]
    render()
    fork.mockResolvedValue({ ok: true, sessionId: 'sess-forked' })
    await act(async () => {
      latest?.forkFromHere('u1')
      await Promise.resolve()
    })
    expect(resumeSessionInNewTab).toHaveBeenCalledWith('sess-forked', '对话分支', { inherit: 't1' })
  })
})

describe('useRewind · forkAndRewind', () => {
  it('先 restoreCheckpoint 再 forkFromHere(两条 IPC 都发了,且 rewind 先于 fork 触发)', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { sessionId: 'sess-1' })]
    render()
    const order: string[] = []
    rewind.mockImplementation(async () => {
      order.push('rewind')
      return { ok: true, filesChanged: 0 }
    })
    fork.mockImplementation(async () => {
      order.push('fork')
      return { ok: true, sessionId: 'sess-forked' }
    })
    await act(async () => {
      latest?.forkAndRewind('u1')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(order).toEqual(['rewind', 'fork'])
  })
})

describe('useRewind · startEdit', () => {
  it('没有 rewindUuid 时是空操作', () => {
    const item: UserChatItem = { id: 1, kind: 'user', text: '你好' }
    act(() => latest?.startEdit(item))
    expect(latest?.editing).toBeNull()
    expect(setInputSpy).not.toHaveBeenCalled()
  })

  it('有 rewindUuid 时:进入 editing 状态,并把原文填回输入框', () => {
    const item: UserChatItem = { id: 2, kind: 'user', text: '改这句', rewindUuid: 'u2' }
    act(() => latest?.startEdit(item))
    expect(latest?.editing).toEqual({ tabId: 't1', uuid: 'u2', itemId: 2 })
    expect(setInputSpy).toHaveBeenCalledWith('改这句')
  })
})

describe('useRewind · resendEdited', () => {
  it('成功:先分叉,再回退,再在新标签里通过 after 重发', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { title: '聊聊天', sessionId: 'sess-1' })]
    render()
    fork.mockResolvedValue({ ok: true, sessionId: 'sess-forked' })
    rewind.mockResolvedValue({ ok: true, filesChanged: 0 })
    let ok: boolean | undefined
    await act(async () => {
      ok = await latest?.resendEdited('u1', '改写后的文字', [], [])
    })
    expect(ok).toBe(true)
    // ★ `{ before: true }`:切到原提问**之前**。少了它,分叉出来的会话里原话还在,
    //   改写后的那句挨着它再发一遍(截图里「你的改动提交吧」还挂在上面的那个 bug)。
    expect(fork).toHaveBeenCalledWith('t1', 'u1', '聊聊天(改写)', { resume: 'sess-1', projectId: 'p1' }, { before: true })
    expect(rewind).toHaveBeenCalledWith('t1', 'u1', { resume: 'sess-1', projectId: 'p1' })
    expect(resumeSessionInNewTab).toHaveBeenCalledWith(
      'sess-forked',
      '聊聊天(改写)',
      expect.objectContaining({ inherit: 't1', after: expect.any(Function) })
    )
    const opts = resumeSessionInNewTab.mock.calls[0][2] as { after: (id: string) => void }
    opts.after('new-tab-id')
    expect(sendTurn).toHaveBeenCalledWith('改写后的文字', [], [], 'new-tab-id')
    expect(latest?.editing).toBeNull()
  })

  it('★ 等分叉那会儿人切走了:回退仍落在原来那个标签上', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { title: '聊聊天', sessionId: 'sess-1' }), fixtureTab('t2', 'p2', { sessionId: 'sess-2' })]
    render()
    let forked: (r: unknown) => void = () => {}
    fork.mockReturnValue(new Promise((r) => (forked = r)))
    rewind.mockResolvedValue({ ok: true, filesChanged: 1, undo: 'undo:abc' })
    let done: Promise<boolean> | undefined
    act(() => void (done = latest?.resendEdited('u1', '改写后的文字', [], [])))
    activeIdProp = 't2'
    act(() => root.render(<Probe key={mountKey} initial={initialTabs} />))
    await act(async () => {
      forked({ ok: true, sessionId: 'sess-forked' })
      await done
    })
    expect(rewind.mock.calls).toEqual([['t1', 'u1', { resume: 'sess-1', projectId: 'p1' }]])
    expect(currentTabs.map((t) => t.items.length)).toEqual([1, 0])
  })

  it('改写的是第一条(fresh):回退照做,开**空白**标签(sessionId=null)再重发', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { title: '聊聊天', sessionId: 'sess-1' })]
    render()
    fork.mockResolvedValue({ ok: true, fresh: true })
    rewind.mockResolvedValue({ ok: true, filesChanged: 0 })
    let ok: boolean | undefined
    await act(async () => {
      ok = await latest?.resendEdited('u1', '改写后的文字', [], [])
    })
    expect(ok).toBe(true)
    expect(rewind).toHaveBeenCalledWith('t1', 'u1', { resume: 'sess-1', projectId: 'p1' })
    expect(resumeSessionInNewTab).toHaveBeenCalledWith(
      null,
      '聊聊天(改写)',
      expect.objectContaining({ inherit: 't1', after: expect.any(Function) })
    )
    const opts = resumeSessionInNewTab.mock.calls[0][2] as { after: (id: string) => void }
    opts.after('blank-tab')
    expect(sendTurn).toHaveBeenCalledWith('改写后的文字', [], [], 'blank-tab')
  })

  it('ok 但既没 sessionId 也不是 fresh:当失败处理,不开标签', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { sessionId: 'sess-1' })]
    render()
    fork.mockResolvedValue({ ok: true })
    let ok: boolean | undefined
    await act(async () => {
      ok = await latest?.resendEdited('u1', '改写后的文字', [], [])
    })
    expect(ok).toBe(false)
    expect(rewind).not.toHaveBeenCalled()
    expect(resumeSessionInNewTab).not.toHaveBeenCalled()
  })

  it('分叉失败:返回 false,posts 错误通知,不回退、不开新标签', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { sessionId: 'sess-1' })]
    render()
    fork.mockResolvedValue({ ok: false, error: '分叉失败了' })
    let ok: boolean | undefined
    await act(async () => {
      ok = await latest?.resendEdited('u1', '改写后的文字', [], [])
    })
    expect(ok).toBe(false)
    expect(rewind).not.toHaveBeenCalled()
    expect(resumeSessionInNewTab).not.toHaveBeenCalled()
    const t = currentTabs.find((x) => x.id === 't1')
    expect(t?.items.some((it) => it.kind === 'notice' && it.text === '分叉失败了')).toBe(true)
  })
})
