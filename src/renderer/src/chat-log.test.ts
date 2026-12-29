import { describe, it, expect } from 'vitest'
import {
  emptyTab,
  tabFromStub,
  applyPhonePatches,
  applyEvent,
  applyBatch,
  sealLog,
  restoreLog,
  appendDelta,
  finalizeStream,
  summarizeTitle,
  summarizeActivity,
  imageSrc,
  isLocalhostUrl,
  transcriptToChatItems,
  linesToChatItems,
  groupSections,
  findDupSectionKeys,
  attachmentMeta,
  attachmentKey,
  buildWireText,
  rewindCtxFor,
  thinkStamper,
  tlClassFor,
  tabFromPersisted,
  toPersistedTab,
  dirtyTabLogs,
  restoreRewritesLog
} from './chat-log'
import { bgCountOf, type Attachment, type ChatItem, type Tab } from './chat-types'
import type { AgentEvent, ImageInput, SubagentEntry } from '../../shared/agent'
import type { LoadedTab, PersistedTab } from '../../shared/store'
import { linesFromLog } from '../../shared/chat-lines'
import { needsCloseGrace } from './close-grace'

const idc = () => ({ current: 1000 })

/** 存盘再读盘那一圈:元数据走 toPersistedTab,日志走 dirtyTabLogs(主进程原样写进 tab-cold/),
 *  过一遍 JSON 再拼回 store:load 给的形状。 */
const roundTrip = (t: Tab): LoadedTab =>
  JSON.parse(JSON.stringify({ ...toPersistedTab(t), log: dirtyTabLogs([t], new Map())[0]!.log })) as LoadedTab

// ── small pure helpers ───────────────────────────────────────────────────────

describe('summarizeTitle', () => {
  it('takes the first line and truncates past 18 chars', () => {
    expect(summarizeTitle('hello world')).toBe('hello world')
    expect(summarizeTitle('line one\nline two')).toBe('line one')
    expect(summarizeTitle('x'.repeat(30))).toBe('x'.repeat(18) + '…')
  })
})

describe('composer attachments', () => {
  const projA: Attachment = { kind: 'project-file', path: 'src/foo.ts' }
  const projB: Attachment = { kind: 'project-file', path: 'src/bar.ts' }
  const dirA: Attachment = { kind: 'project-dir', path: 'src/main' }
  const upl: Attachment = { kind: 'upload-text', name: 'notes.txt', content: 'hello', truncated: false }
  const uplCut: Attachment = { kind: 'upload-text', name: 'big.log', content: 'partial', truncated: true }

  it('attachmentKey is stable per identity (path / name)', () => {
    expect(attachmentKey(projA)).toBe('p:src/foo.ts')
    expect(attachmentKey(upl)).toBe('u:notes.txt')
    expect(attachmentKey(projA)).not.toBe(attachmentKey(projB))
  })

  it('attachmentMeta drops inlined content, keeps only metadata', () => {
    expect(attachmentMeta(projA)).toEqual({ kind: 'project-file', path: 'src/foo.ts' })
    expect(attachmentMeta(uplCut)).toEqual({ kind: 'upload-text', name: 'big.log', truncated: true })
    // content must never survive into persisted metadata
    expect(JSON.stringify(attachmentMeta(upl))).not.toContain('hello')
  })

  it('buildWireText returns the text unchanged with no attachments', () => {
    expect(buildWireText('just text', [])).toBe('just text')
  })

  it('buildWireText lists project files by path for the agent to read', () => {
    const out = buildWireText('fix the bug', [projA, projB])
    expect(out).toContain('fix the bug')
    expect(out).toContain('参考文件')
    expect(out).toContain('- src/foo.ts')
    expect(out).toContain('- src/bar.ts')
  })

  it('★ 同名的文件和文件夹是两枚 chip —— 身份前缀不同', () => {
    const fileSameName: Attachment = { kind: 'project-file', path: 'src/main' }
    expect(attachmentKey(dirA)).toBe('d:src/main')
    expect(attachmentKey(fileSameName)).toBe('p:src/main')
  })

  it('★ 目录在 wire 文本里单列一段,不混进「参考文件」', () => {
    const out = buildWireText('看看这块', [projA, dirA])
    expect(out).toContain('参考文件（请查看）：\n- src/foo.ts')
    expect(out).toContain('参考目录')
    expect(out).toContain('- src/main/')
    // 「请查看」对目录是句错话(引擎会直接 Read 然后 EISDIR)——两段的抬头不能是同一句。
    expect(out.match(/参考文件/g)).toHaveLength(1)
  })

  it('目录也只留路径,不内联任何内容', () => {
    expect(attachmentMeta(dirA)).toEqual({ kind: 'project-dir', path: 'src/main' })
  })

  it('buildWireText inlines uploaded text in a fenced block, noting truncation', () => {
    const out = buildWireText('', [uplCut])
    expect(out).toContain('文件「big.log」')
    expect(out).toContain('节选')
    expect(out).toContain('```')
    expect(out).toContain('partial')
  })
})

describe('summarizeActivity', () => {
  it('joins labels, appending ×N only when >1', () => {
    expect(summarizeActivity({ '修改文件': 3, '安装组件': 1 })).toBe('修改文件 ×3 · 安装组件')
    expect(summarizeActivity({})).toBe('')
  })
})

describe('imageSrc', () => {
  it('inlines base64 while live', () => {
    expect(imageSrc({ mediaType: 'image/png', dataBase64: 'AAAA' })).toBe('data:image/png;base64,AAAA')
  })
  it('uses the sidecar protocol for a restored (id-only) image', () => {
    expect(imageSrc({ mediaType: 'image/png', id: 'abc.png' })).toBe('selena-img://i/abc.png')
  })
  it('returns empty string when neither is present', () => {
    expect(imageSrc({ mediaType: 'image/png' })).toBe('')
  })
})

describe('isLocalhostUrl', () => {
  it.each(['http://localhost:5173', 'https://127.0.0.1/', 'http://[::1]:3000/x'])('accepts %s', (u) => {
    expect(isLocalhostUrl(u)).toBe(true)
  })
  it.each(['http://example.com', 'ftp://localhost', 'not a url', 'file:///etc/passwd'])('rejects %s', (u) => {
    expect(isLocalhostUrl(u)).toBe(false)
  })
})

describe('transcriptToChatItems', () => {
  it('maps each transcript kind and assigns incrementing ids', () => {
    const id = { current: 5 }
    const out = transcriptToChatItems(
      [
        { kind: 'user', text: 'hi', images: 2 },
        { kind: 'assistant', text: 'yo' },
        { kind: 'tool', toolUseId: 't', tool: 'Bash', output: 'ok', isError: false }
      ],
      id
    )
    expect(out.map((i) => i.id)).toEqual([5, 6, 7])
    expect(out[0]).toMatchObject({ kind: 'user', text: 'hi', images: 2 })
    expect(out[2]).toMatchObject({ kind: 'tool', done: true, output: 'ok' })
    expect(id.current).toBe(8)
  })

  // 2026-08-19:会话导航条(TurnHud)在历史会话里只剩 ⌖ 和摘要两格,根因是这三个字段
  // 在过河的路上被丢掉。四格各自的门槛:`rewindUuid` → ↩/✎,`tool.change` → ⛁,
  // `kind:'todos'` → ○。所以这里逐个盯字段有没有过来。
  it('把 TurnHud 那几格的门槛字段带过来:rewindUuid / change / todos', () => {
    const out = transcriptToChatItems(
      [
        { kind: 'user', text: '改一下', rewindUuid: 'u-7' },
        {
          kind: 'tool',
          toolUseId: 't1',
          tool: 'Edit',
          change: { filePath: '/p/a.ts', hunks: [{ oldText: 'a', newText: 'b' }] }
        },
        { kind: 'todos', todos: [{ content: '第一步', status: 'completed' }] }
      ],
      idc()
    )
    expect(out[0]).toMatchObject({ kind: 'user', rewindUuid: 'u-7' })
    expect(out[1]).toMatchObject({ kind: 'tool', change: { filePath: '/p/a.ts' } })
    expect(out[2]).toMatchObject({ kind: 'todos', todos: [{ content: '第一步', status: 'completed' }] })
  })

  it('图有引用就画真图,没引用才留「🖼 ×N」占位 —— 两个字段不同时出现', () => {
    const withRefs = transcriptToChatItems(
      [{ kind: 'user', text: '如图', images: 1, imageData: [{ mediaType: 'image/png', id: 'abc.png' }] }],
      idc()
    )
    expect(withRefs[0]).toMatchObject({ imageData: [{ id: 'abc.png' }] })
    expect(withRefs[0]).not.toHaveProperty('images')

    const placeholder = transcriptToChatItems([{ kind: 'user', text: '如图', images: 1 }], idc())
    expect(placeholder[0]).toMatchObject({ images: 1 })
    expect(placeholder[0]).not.toHaveProperty('imageData')
  })
})

// 回退 / 分叉的 IPC 上随手带的那对 `{resume, projectId}`。它决定的是**历史标签**上 ↩/✎
// 点下去主进程能不能找到那条会话:`resume` 错 ⇒ CLI 报 "No conversation found",
// `projectId` 错 ⇒ 去错的目录里找 JSONL。所以三条门槛值得钉住。
describe('rewindCtxFor', () => {
  const tab = (over: Partial<Tab>): Tab => ({ ...emptyTab(over.id ?? 't', over.projectId ?? ''), ...over })

  it('历史标签(有 sessionId)⇒ 给出 {resume, projectId}', () => {
    expect(rewindCtxFor([tab({ id: 'tab-1', sessionId: 's-9', projectId: 'p-2' })], 'tab-1')).toEqual({
      resume: 's-9',
      projectId: 'p-2'
    })
  })

  it('projectId 为空就不带这个键(主进程那边落到当前项目)', () => {
    expect(rewindCtxFor([tab({ id: 'tab-1', sessionId: 's-9', projectId: '' })], 'tab-1')).toEqual({ resume: 's-9' })
  })

  it('一句话都没发过(sessionId 为空)/ 标签不存在 ⇒ undefined —— 那时确实无处可退', () => {
    expect(rewindCtxFor([tab({ id: 'tab-1', sessionId: null })], 'tab-1')).toBeUndefined()
    expect(rewindCtxFor([tab({ id: 'tab-1', sessionId: 's-9' })], 'tab-nope')).toBeUndefined()
  })
})

describe('groupSections', () => {
  it('splits the flat log into one section per user turn', () => {
    const items: ChatItem[] = [
      { id: 1, kind: 'notice', level: 'info', text: 'lead' },
      { id: 2, kind: 'user', text: 'q1' },
      { id: 3, kind: 'assistant', text: 'a1' },
      { id: 4, kind: 'user', text: 'q2' }
    ]
    const secs = groupSections(items)
    expect(secs).toHaveLength(3)
    expect(secs[0].user).toBeNull() // lead section
    expect(secs[1].user?.text).toBe('q1')
    expect(secs[1].body.map((b) => b.id)).toEqual([3])
    expect(secs[2].user?.text).toBe('q2')
  })
  it('后台回报叫醒的一轮(唤醒铃铛)自成一段,铃铛是段首;插队的铃铛留在原段里', () => {
    const n = [{ taskId: 't', summary: 's' }]
    const items: ChatItem[] = [
      { id: 1, kind: 'user', text: 'q1' },
      { id: 2, kind: 'assistant', text: 'a1' },
      { id: 3, kind: 'bgnote', place: 'mid', notes: n },
      { id: 4, kind: 'bgnote', place: 'wake', notes: n },
      { id: 5, kind: 'assistant', text: 'a2' }
    ]
    const secs = groupSections(items)
    expect(secs.map((s) => [s.key, s.user?.id ?? null, s.body.map((b) => b.id)])).toEqual([
      ['u1', 1, [2, 3]],
      ['n4', null, [4, 5]]
    ])
  })

  it('打头就是唤醒铃铛 ⇒ 不留一个空的 lead 段', () => {
    const items: ChatItem[] = [{ id: 7, kind: 'bgnote', place: 'wake', notes: [{ taskId: 't', summary: 's' }] }]
    expect(groupSections(items).map((s) => s.key)).toEqual(['n7'])
  })
})

describe('applyBatch · 一批事件落到各自的标签', () => {
  const ev = (o: Record<string, unknown>): AgentEvent => ({ runId: 'a', ...o }) as unknown as AgentEvent
  const delta = (runId: string, text: string): AgentEvent => ev({ runId, kind: 'assistant-delta', text })
  const texts = (t: Tab): string[] => t.items.map((i) => (i.kind === 'assistant' ? i.text : i.kind))

  it('★ 没有标签认领、或认领了却没变 ⇒ 返回原数组(setTabs 靠引用相等跳过重渲染)', () => {
    const tabs = [emptyTab('a'), emptyTab('b')]
    expect(applyBatch(tabs, [], idc())).toBe(tabs)
    expect(applyBatch(tabs, [delta('gone', 'x'), delta('gone', 'y')], idc())).toBe(tabs)
    // reducer 不认识的信号类事件:标签原样放过
    expect(applyBatch(tabs, [ev({ kind: 'signal-only' })], idc())).toBe(tabs)
  })

  it('按到达顺序落(多路交错也不乱),没沾边的标签保持原引用,入参不被改写', () => {
    const tabs = [emptyTab('a'), emptyTab('b'), emptyTab('c')]
    const before = [...tabs]
    const out = applyBatch(tabs, [delta('a', '一'), delta('b', '甲'), delta('a', '二'), delta('gone', '丢'), delta('b', '乙')], idc())
    expect(out).not.toBe(tabs)
    expect(texts(out[0]!)).toEqual(['一二'])
    expect(texts(out[1]!)).toEqual(['甲乙'])
    expect(out[2]).toBe(before[2])
    expect(tabs).toEqual(before)
    expect(tabs[0]).toBe(before[0])
  })
})

describe('applyEvent · bg-note', () => {
  const ev = (o: Record<string, unknown>): AgentEvent => ({ runId: 'r', ...o }) as unknown as AgentEvent
  const note = (id: string) => ({ taskId: id, summary: `Background command "${id}" completed (exit code 0)`, status: 'completed' })

  it('插在末尾开着的思考节点之前,并自己盖上时刻(stampNewItems 从尾巴往回找,走不到插在中间的它)', () => {
    let t: Tab = { ...emptyTab('r'), items: [{ id: 1, kind: 'assistant', text: 'done' }, { id: 2, kind: 'thinking', text: '', streaming: true }] }
    t = applyEvent(t, ev({ kind: 'bg-note', place: 'wake', notes: [note('a')], ts: 5000 }), idc())
    expect(t.items.map((i) => i.kind)).toEqual(['assistant', 'bgnote', 'thinking'])
    expect(t.items[1]).toMatchObject({ kind: 'bgnote', place: 'wake', at: 5000 })
    expect(t.items[2]).toMatchObject({ kind: 'thinking', streaming: true })
  })

  it('紧挨着的同处铃铛并成一枚;不同处的不并', () => {
    const id = idc()
    let t: Tab = emptyTab('r')
    t = applyEvent(t, ev({ kind: 'bg-note', place: 'mid', notes: [note('a')] }), id)
    t = applyEvent(t, ev({ kind: 'bg-note', place: 'mid', notes: [note('b')] }), id)
    t = applyEvent(t, ev({ kind: 'bg-note', place: 'wake', notes: [note('c')] }), id)
    expect(t.items.map((i) => (i.kind === 'bgnote' ? `${i.place}:${i.notes.map((n) => n.taskId).join('+')}` : i.kind))).toEqual([
      'mid:a+b',
      'wake:c'
    ])
  })

  it('历史回放:transcript 的 bgnote 带着时刻进来,tlClassFor 分得出唤醒那条', () => {
    const items = transcriptToChatItems([{ kind: 'bgnote', place: 'wake', notes: [note('a')], at: 42 }], idc())
    expect(items[0]).toMatchObject({ kind: 'bgnote', place: 'wake', at: 42 })
    expect(tlClassFor(items[0])).toBe('tl--bgnote is-wake')
  })
})

// ── seal / restore persistence round-trip (the crown jewel) ──────────────────

describe('sealLog ↔ restoreLog round-trip', () => {
  it('sealLog drops the transient streaming flag', () => {
    const items: ChatItem[] = [{ id: 1, kind: 'assistant', text: 'hi', streaming: true }]
    const sealed = sealLog(items)
    expect(sealed[0]).toMatchObject({ kind: 'assistant', streaming: false })
  })

  it('sealLog drops the transient heartbeat field off a tool item', () => {
    const items: ChatItem[] = [
      { id: 1, kind: 'tool', toolUseId: 'x', tool: 'Bash', label: 'run…', done: false, heartbeat: { elapsedSeconds: 12 } }
    ]
    const sealed = sealLog(items) as Array<ChatItem & { heartbeat?: unknown }>
    expect(sealed[0].heartbeat).toBeUndefined()
    // ⚠️ 但 `done:false` **在存盘这一侧照原样留着**(B18 封卡只在读盘那侧做,见 restoreLog)。
    //    盘上这份同时是手机冷底稿(main/phone-chat.ts 的 openChat 回退那条路):这一刻工具
    //    确实还在跑,存成 done:true 手机上就会看见一张"跑完了"的卡,而后面的实时事件里没有
    //    tool start 能把它改回来 —— 和 `streaming` 那一次(reopenTail 头注)是同一类坑。
    expect(sealed[0]).toMatchObject({ kind: 'tool', done: false })
  })

  it('★ 撤销到一半退出:存成还能撤销(凭据在、「撤销中」不在);别的通知原样', () => {
    const items: ChatItem[] = [
      { id: 1, kind: 'notice', level: 'info', text: 'x', undo: 'undo:abc', undoing: true },
      { id: 2, kind: 'notice', level: 'info', text: 'y', undo: 'undo:def' }
    ]
    const sealed = sealLog(items)
    expect(sealed[0]).toEqual({ id: 1, kind: 'notice', level: 'info', text: 'x', undo: 'undo:abc' })
    expect(sealed[1]).toBe(items[1])
  })

  it('sealLog keeps image content-id refs but drops the multi-MB base64', () => {
    const items: ChatItem[] = [
      { id: 1, kind: 'user', text: 'pic', imageData: [{ mediaType: 'image/png', dataBase64: 'HUGE', id: 'h.png' }] }
    ]
    const sealed = sealLog(items) as Array<ChatItem & { imageData?: ImageInput[] }>
    expect(sealed[0].imageData).toEqual([{ mediaType: 'image/png', id: 'h.png' }])
    expect(JSON.stringify(sealed)).not.toContain('HUGE')
  })

  it('sealLog drops imageData entirely when no id has landed yet (base64-only)', () => {
    const items: ChatItem[] = [
      { id: 1, kind: 'user', text: 'pic', imageData: [{ mediaType: 'image/png', dataBase64: 'X' }] }
    ]
    const sealed = sealLog(items) as Array<ChatItem & { imageData?: unknown }>
    expect(sealed[0].imageData).toBeUndefined()
  })

  it('restoreLog skips malformed entries and re-seals', () => {
    const raw: unknown[] = [
      { id: 1, kind: 'assistant', text: 'ok', streaming: true },
      { kind: 'assistant', text: 'no id' }, // malformed → dropped
      null,
      'garbage'
    ]
    const restored = restoreLog(raw)
    expect(restored).toHaveLength(1)
    expect(restored[0]).toMatchObject({ id: 1, streaming: false })
  })

  // ★ 跨层的那一条:**盘上那份读不出"她还在说"**。手机端(main/phone-chat.ts 的 openChat)
  //   拿这份日志打底,再续水位线之后的实时事件 —— 而这里证明了打底那一侧**没有任何线索**
  //   可用,所以接缝只能在 openChat 里按"补齐序列的首条是不是在续写尾部"判(`reopenTail`)。
  //   2026-08-17 修的是 linesFromLog 里那个 `streaming → live` 分支,它在真实盘上恒假,
  //   于是用户 2026-08-19 又拍到同一张截图(半截一张卡、完整一张卡)。
  //   ⚠️ 这一条别删:它是"那个分支为什么不能修在那儿"的现场证据。
  it('★ 落盘之后那条半截线读成了定稿 —— 接缝别指望 linesFromLog', () => {
    const items: ChatItem[] = [
      { id: 1, kind: 'thinking', text: '思考中…', seconds: 4, streaming: true },
      { id: 2, kind: 'assistant', text: '趁', streaming: true }
    ]
    const onDisk = JSON.parse(JSON.stringify(sealLog(items))) as unknown[]
    expect(linesFromLog(onDisk)).toEqual([
      { who: 'think', text: '思考了 4 秒' },
      // ← 没有 live:续上来的 assistant-delta 会另起一行。
      // `orphan` 则是**对的**:存盘这一刻权威版本还没来,这个「趁」字就只有屏幕上有 ——
      // 它进不了 jsonl,模型下一轮看不见(见 chat-types 上 `orphaned` 那段)。
      { who: 'her', text: '趁', orphan: true }
    ])
  })

  it('is stable across a full seal → serialize → restore cycle', () => {
    const items: ChatItem[] = [
      { id: 1, kind: 'user', text: 'q', imageData: [{ mediaType: 'image/png', id: 'a.png' }] },
      { id: 2, kind: 'assistant', text: 'answer', streaming: true },
      { id: 3, kind: 'result', ok: true, summary: 'done' }
    ]
    const once = sealLog(items)
    const roundTripped = restoreLog(JSON.parse(JSON.stringify(once)))
    expect(roundTripped).toEqual(once)
  })
})

// ── 退出/崩溃时有工具在跑,重开后那张卡不能一直转圈(optimization-review-2026-11-06 B18)──────
//
// 转圈只看 `item.done`(chat-views.tsx 的 ToolItem:`!item.done && <… toolitem__spin>`),不看
// 标签在不在跑。上一次运行留在盘上的 done:false 是进程已经没了的那一次调用,永远等不来 done
// 事件 —— 修之前它要转到**下一轮结束**(busy:false 那一下才封),而下一轮开始后 currentActivity
// 从后往前找到的第一张工具卡就是它,状态栏还会被钉在它的标签上。
//
// 夹具走真路径:真 applyEvent 造一张在跑的卡 → 真 toPersistedTab 存 → JSON 往返 → 真 tabFromPersisted。
describe('恢复路径:上一次运行留下的工具卡封成 done(B18)', () => {
  const ev = (o: Partial<AgentEvent> & { kind: AgentEvent['kind'] }): AgentEvent => ({ runId: 'tab-1', ...o }) as AgentEvent
  /** 一个正在跑 Bash 的标签 —— 这一刻 ⌘Q / 崩溃。另带一张早就跑完、报了错的卡作对照。 */
  function liveMidTool(): Tab {
    const id = idc()
    let t = emptyTab('tab-1', 'p', '2026-11-01T00:00:00.000Z')
    t = applyEvent(t, ev({ kind: 'busy', busy: true }), id)
    t = applyEvent(t, ev({ kind: 'user', text: '跑一下测试' }), id)
    t = applyEvent(t, ev({ kind: 'tool', status: 'start', toolUseId: 'u0', tool: 'Read', label: '读取文件…' }), id)
    t = applyEvent(t, ev({ kind: 'tool', status: 'done', toolUseId: 'u0', tool: 'Read', label: '读取文件 ✗', isError: true, output: 'ENOENT' }), id)
    t = applyEvent(t, ev({ kind: 'tool', status: 'start', toolUseId: 'u1', tool: 'Bash', label: '运行命令…', detail: 'npm test' }), id)
    t = applyEvent(t, ev({ kind: 'tool-heartbeat', toolUseId: 'u1', elapsedSeconds: 12 }), id)
    return t
  }
  const tools = (items: readonly ChatItem[]): Array<Extract<ChatItem, { kind: 'tool' }>> =>
    items.filter((it): it is Extract<ChatItem, { kind: 'tool' }> => it.kind === 'tool')

  it('夹具自检:存盘前那张卡确实在跑(不然下面全绿也什么都没证明)', () => {
    const live = liveMidTool()
    expect(live.running).toBe(true)
    expect(tools(live.items).find((x) => x.toolUseId === 'u1')).toMatchObject({ done: false })
  })

  it('★ toPersistedTab → JSON → tabFromPersisted:那张卡读回来是 done,不再转圈', () => {
    const restored = tabFromPersisted(roundTrip(liveMidTool()))
    const [read, bash] = tools(restored.items)
    expect(bash).toMatchObject({ toolUseId: 'u1', done: true, detail: 'npm test' })
    // 封成**普通的 done**,不编一个失败:那次调用到底成没成,谁也不知道(同 busy:false 的封法、
    // 也同手机/秘书那两条恢复路径 —— linesToChatItems 和 main 的 coerceTool)。
    expect(bash?.isError).toBeUndefined()
    expect(bash && 'heartbeat' in bash).toBe(false)
    // 早就跑完的那张原样:错误标记和输出都在。
    expect(read).toMatchObject({ toolUseId: 'u0', done: true, isError: true, output: 'ENOENT' })
  })

  it('★ 下一轮开始后,最近那张工具卡不再是"未完成"(状态栏不会被它钉住)', () => {
    const id = idc()
    let t = tabFromPersisted(roundTrip(liveMidTool()))
    id.current = Math.max(...t.items.map((it) => it.id)) + 1
    t = applyEvent(t, ev({ kind: 'busy', busy: true }), id)
    t = applyEvent(t, ev({ kind: 'user', text: '接着来' }), id)
    // currentActivity 从后往前停在第一张工具卡上:它是 !done 就报「运行命令…」。
    const all = tools(t.items)
    const lastTool = all[all.length - 1]
    expect(lastTool).toMatchObject({ toolUseId: 'u1', done: true })
  })

  it('restoreLog 直接喂一张 done:false 的卡 —— 封成 done,其它字段不动', () => {
    const raw: unknown[] = [
      { id: 1, kind: 'tool', toolUseId: 'x', tool: 'Bash', label: 'run…', done: false, output: '半截输出' }
    ]
    expect(restoreLog(raw)[0]).toEqual({ id: 1, kind: 'tool', toolUseId: 'x', tool: 'Bash', label: 'run…', done: true, output: '半截输出' })
  })

  it('盘上那份(手机冷底稿)仍然说"在跑" —— 封卡只发生在桌面读盘这一侧', () => {
    const onDisk = dirtyTabLogs([liveMidTool()], new Map())[0]!.log
    const bash = linesFromLog(JSON.parse(JSON.stringify(onDisk)) as unknown[]).find((l) => l.who === 'tool' && l.tool?.id === 'u1')
    expect(bash?.tool).toMatchObject({ running: true })
  })
})

// ── streaming bubble helpers ─────────────────────────────────────────────────

describe('appendDelta / finalizeStream', () => {
  it('appends contiguous deltas into one streaming bubble', () => {
    let tab = emptyTab('t')
    tab = appendDelta(tab, 'assistant', 'Hel', idc())
    tab = appendDelta(tab, 'assistant', 'lo', { current: tab.items[tab.items.length - 1].id + 1 })
    const last = tab.items[tab.items.length - 1]
    expect(tab.items).toHaveLength(1)
    expect(last).toMatchObject({ kind: 'assistant', text: 'Hello', streaming: true })
  })

  it('finalizeStream seals the open bubble to the authoritative text', () => {
    let tab = emptyTab('t')
    tab = appendDelta(tab, 'assistant', 'partial', idc())
    tab = finalizeStream(tab, 'assistant', 'the full text', idc())
    const last = tab.items[tab.items.length - 1]
    expect(last).toMatchObject({ kind: 'assistant', text: 'the full text', streaming: false })
  })

  it('finalizeStream with no open bubble appends a fresh sealed item', () => {
    let tab = emptyTab('t')
    tab = finalizeStream(tab, 'assistant', 'standalone', idc())
    expect(tab.items).toHaveLength(1)
    expect(tab.items[0]).toMatchObject({ kind: 'assistant', text: 'standalone' })
  })

  it('a new assistant block seals the open thinking node (no-thinking requests seal on first text)', () => {
    const tab: Tab = { ...emptyTab('t'), items: [{ id: 1, kind: 'thinking', text: '', streaming: true, startedAt: Date.now() - 3000, tokens: 120 }] }
    const out = appendDelta(tab, 'assistant', 'Hello', idc())
    const think = out.items[0] as { streaming?: boolean; seconds?: number; tokens?: number }
    expect(think.streaming).toBe(false)
    expect(think.seconds).toBeGreaterThanOrEqual(3)
    expect(think.tokens).toBe(120) // live-ticked count survives the seal
    expect(out.items[1]).toMatchObject({ kind: 'assistant', text: 'Hello', streaming: true })
  })
})

// ── applyEvent reducer (all event kinds) ─────────────────────────────────────

describe('applyEvent reducer', () => {
  const ev = (o: Partial<AgentEvent> & { kind: AgentEvent['kind'] }): AgentEvent => ({ runId: 'r', ...o }) as AgentEvent

  // ★ `commands` 是**整体替换**,不是合并 —— SDK 那条推送的语义就是 REPLACE
  //   (sdk.d.ts:3381)。合并会让删掉的技能永远留在 `/` 菜单里,而且删不掉。
  //   开场会连来两条(init 那份只有名字 / supportedCommands 那份带描述),后者盖掉前者。
  it('★ commands:整体替换,不合并', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'commands', commands: [{ name: 'compact', description: '', argumentHint: '' }] }), idc())
    expect(tab.commands).toEqual([{ name: 'compact', description: '', argumentHint: '' }])
    tab = applyEvent(tab, ev({ kind: 'commands', commands: [{ name: 'usage', description: '看额度', argumentHint: '' }] }), idc())
    expect(tab.commands).toEqual([{ name: 'usage', description: '看额度', argumentHint: '' }])
    // 时间线一个字都不多 —— 命令清单是补全菜单的数据,不是对话内容。
    expect(tab.items).toEqual([])
  })

  // ★ 灰字「猜你下一句」:照收、不进时间线;新一轮一有动静就清,否则上一轮的旧猜测会在
  //   这一轮结束、新建议还没到(或 CLI 这轮根本不发)的那段时间里重新冒出来。
  it('★ prompt-suggestion:存进 tab.suggestion,时间线一条不多', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'prompt-suggestion', text: '跑一下测试' }), idc())
    expect(tab.suggestion).toBe('跑一下测试')
    expect(tab.items).toEqual([])
    // 不是"正在产出"的事件 —— 收到它不能把 running 抬回来(它在 result 之后才到)。
    expect(tab.running).toBe(false)
  })

  it.each<[string, AgentEvent]>([
    ['busy:true', ev({ kind: 'busy', busy: true })],
    ['user', ev({ kind: 'user', text: '下一句' })],
    ['assistant-delta', ev({ kind: 'assistant-delta', text: '好' })],
    ['thinking-start', ev({ kind: 'thinking-start' })],
    ['tool start', ev({ kind: 'tool', status: 'start', toolUseId: 'x', tool: 'Read', label: '读' } as Partial<AgentEvent> & { kind: 'tool' })]
  ])('★ 新一轮的信号 %s ⇒ 清掉 suggestion', (_name, e) => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'prompt-suggestion', text: '旧的猜测' }), idc())
    expect(applyEvent(tab, e, idc()).suggestion).toBeUndefined()
  })

  it('收尾类事件(busy:false / usage / title)不清 suggestion', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'prompt-suggestion', text: '留着' }), idc())
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false }), idc())
    tab = applyEvent(tab, ev({ kind: 'title', title: '标题' }), idc())
    expect(tab.suggestion).toBe('留着')
  })

  it('suggestion 不落盘(toPersistedTab 白名单挑不到)', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'prompt-suggestion', text: '别存我' }), idc())
    expect(JSON.stringify(toPersistedTab(tab))).not.toContain('别存我')
  })

  // 冷启动兜底(agent:commands-cache)只该在"**没收到过**"时出手。收到过一份空的是另一回事:
  // 那是引擎真的报了"我这儿没有命令"。两者都不弹菜单,但兜底只认前者。
  it('★ 没收到过 = undefined,收到空清单 = [] —— 两者不能长得一样', () => {
    expect(emptyTab('t').commands).toBeUndefined()
    expect(applyEvent(emptyTab('t'), ev({ kind: 'commands', commands: [] }), idc()).commands).toEqual([])
  })

  // ★ 手机发图过来的 `user` 事件带 `imageIds`(同 shared/chat-lines 的 pushEvent 那条规矩),
  //   桌面这半边原先只认 `images`(纯数量),把 id 丢了 ⇒ 电脑那屏只看得见「🖼 ×1」占位,
  //   点不开、看不见图。有 id 就该画真图。
  it('★ user 事件带 imageIds ⇒ 画真图,不退化成「🖼 ×N」占位', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'user', text: '如图', images: 1, imageIds: ['abc.png'] }), idc())
    expect(tab.items[0]).toMatchObject({ kind: 'user', text: '如图', imageData: [{ mediaType: '', id: 'abc.png' }] })
    expect(tab.items[0]).not.toHaveProperty('images')
  })

  // ★ 桌面这半边和 shared/chat-lines 的判据**必须一致**(那边同一条也是空就不落),否则同
  //   一段历史在电脑上多一条线、在手机上没有 —— 而分隔线的全部意义就是"它标的位置是真的"。
  it('★ boundary:空时间线上不落线,有内容时才落', () => {
    expect(applyEvent(emptyTab('t'), ev({ kind: 'boundary', mode: 'new' }), idc()).items).toEqual([])
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-text', text: '好' }), idc())
    tab = applyEvent(tab, ev({ kind: 'boundary', mode: 'resumed' }), idc())
    expect(tab.items[tab.items.length - 1]).toMatchObject({ kind: 'boundary', mode: 'resumed' })
  })

  // ★★ 复现原 bug:发话那一端先乐观画自己的气泡(带 echoId),main 才懒建会话、把 boundary
  //    广播回来 —— 那条线到得晚,如果只会 push 到末尾就会画到"开启这段新会话的那句话"后面,
  //    读起来像"这句提问是上一段的尾巴"。boundary 到达时若末尾正是这条还没被回声吃掉的乐观
  //    气泡,应该插到它前面。
  it('★★ boundary 到达时,末尾是本端乐观画的 user 气泡 ⇒ 线插到它前面而不是后面', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-text', text: '上一段聊完了' }), idc())
    // 模拟 send() 里的乐观回显:直接把这条 user 气泡塞进 items,IPC 还没打来回。
    tab = { ...tab, items: [...tab.items, { id: 999, kind: 'user', text: '每天10:30分析下…', echoId: 'e1' }] }
    tab = applyEvent(tab, ev({ kind: 'boundary', mode: 'new' }), idc())
    const kinds = tab.items.map((it) => it.kind)
    expect(kinds).toEqual(['assistant', 'boundary', 'user'])
    expect(tab.items[tab.items.length - 1]).toMatchObject({ kind: 'user', echoId: 'e1' })
  })

  it('usage → sets the tab usage snapshot', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'usage', turnTokens: 5, sessionTokens: 9, turnCostUsd: 0.1, sessionCostUsd: 0.2 }), idc())
    expect(tab.usage).toEqual({ turnTokens: 5, sessionTokens: 9, turnCostUsd: 0.1, sessionCostUsd: 0.2 })
  })

  it('usage → ticks the open thinking node to the live thinking-token estimate', () => {
    let tab: Tab = { ...emptyTab('t'), items: [{ id: 1, kind: 'thinking' as const, text: '', streaming: true, tokenStart: 0 }] }
    tab = applyEvent(tab, ev({ kind: 'usage', turnTokens: 25, thinkingTokens: 150, sessionTokens: 25, turnCostUsd: 0, sessionCostUsd: 0 }), idc())
    expect((tab.items[0] as { tokens?: number }).tokens).toBe(150)
    // A later frame keeps ticking it up (not frozen at the first value).
    tab = applyEvent(tab, ev({ kind: 'usage', turnTokens: 40, thinkingTokens: 300, sessionTokens: 40, turnCostUsd: 0, sessionCostUsd: 0 }), idc())
    expect((tab.items[0] as { tokens?: number }).tokens).toBe(300)
  })

  it('thinking-start opens a live node; thinking-stop seals it with a duration', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'thinking-start' }), idc())
    const node = tab.items[0] as { kind: string; streaming?: boolean; startedAt?: number }
    expect(node.kind).toBe('thinking')
    expect(node.streaming).toBe(true)
    expect(typeof node.startedAt).toBe('number')
    // A second start while one is open is a no-op (no duplicate node).
    tab = applyEvent(tab, ev({ kind: 'thinking-start' }), idc())
    expect(tab.items.filter((i) => i.kind === 'thinking')).toHaveLength(1)
    // Stop seals it: streaming off, a seconds duration set.
    tab = applyEvent(tab, ev({ kind: 'thinking-stop' }), idc())
    const sealed = tab.items[0] as { streaming?: boolean; seconds?: number }
    expect(sealed.streaming).toBe(false)
    expect(sealed.seconds).toBeGreaterThanOrEqual(1)
  })

  // ── 延后投递的 thinking-stop 只封它自己那个节点(B11)───────────────────────────
  // App.tsx 的 onEvent 用 `thinkStamper()` 在事件**到达时**盖戳,再把 stop 按 MIN_THINK_MS
  // 往后压。这里照那个顺序:先按到达顺序全部过一遍 stamper,再按"stop 被压到后面"的顺序喂
  // reducer。主进程的发法见 agent-translate:每个请求 status:requesting 一条 start,真思考块
  // content_block_start 再一条,content_block_stop 一条 stop。
  describe('★ 延后的 thinking-stop 认身份(B11)', () => {
    const thinkingNodes = (t: Tab) => t.items.filter((i): i is ChatItem & { kind: 'thinking' } => i.kind === 'thinking')

    it('★ 请求 A 的 stop 拖到请求 B 的 start 之后才到 ⇒ B 不被封、A 是封着的、B 不长出第二个节点', () => {
      const stamp = thinkStamper()
      const id = idc()
      // 到达顺序(主进程发的顺序)。思考块很短、工具很快,两样加起来不到 800ms ——
      // 于是 A 的 stop 还压在 setTimeout 里,B 的 requesting start 已经到了。
      const aReq = stamp(ev({ kind: 'thinking-start' }))
      const aBlock = stamp(ev({ kind: 'thinking-start' }))
      const aDelta = stamp(ev({ kind: 'thinking-delta', text: '读一下配置' }))
      const aStop = stamp(ev({ kind: 'thinking-stop' })) // ← 这条被 MIN_THINK_MS 压住
      const toolStart = stamp(ev({ kind: 'tool', status: 'start', toolUseId: 'tu1', tool: 'Read', label: '读文件' }))
      const toolEnd = stamp(ev({ kind: 'tool', status: 'done', toolUseId: 'tu1', tool: 'Read', label: '读文件' }))
      const bReq = stamp(ev({ kind: 'thinking-start' }))
      const bBlock = stamp(ev({ kind: 'thinking-start' }))

      let tab = emptyTab('t')
      for (const e of [aReq, aBlock, aDelta, toolStart, toolEnd, bReq]) tab = applyEvent(tab, e, id)
      expect(thinkingNodes(tab)).toHaveLength(2) // 前提:A 已被工具封口,B 的「思考中…」开着
      tab = applyEvent(tab, aStop, id) // A 的 stop 这时候才投递
      let [a, b] = thinkingNodes(tab)
      expect(a).toMatchObject({ text: '读一下配置', streaming: false })
      expect(a).not.toHaveProperty('thinkSeq') // 被工具 sealStreaming 封的那条也摘戳(不落盘)
      expect(b.streaming).toBe(true) // ★ B 还在「思考中」,没有被提前写成「思考了 1 秒」
      // B 的真思考块开始 —— 应当并进 B 那个还开着的节点,而不是另起一个。
      tab = applyEvent(tab, bBlock, id)
      expect(thinkingNodes(tab)).toHaveLength(2) // ★ A 一个、B 一个;B 没有两个点
      ;[a, b] = thinkingNodes(tab)
      expect(a.streaming).toBe(false)
      expect(b.streaming).toBe(true)
    })

    it('★ 两个节点都开着时(中间隔的是不封口的 subtask),A 的 stop 只封 A', () => {
      const stamp = thinkStamper()
      const id = idc()
      const aStart = stamp(ev({ kind: 'thinking-start' }))
      const aStop = stamp(ev({ kind: 'thinking-stop' }))
      const sub = stamp(ev({ kind: 'subtask', taskId: 's1', phase: 'started', description: '查一下' }))
      const bStart = stamp(ev({ kind: 'thinking-start' }))
      let tab = emptyTab('t')
      for (const e of [aStart, sub, bStart]) tab = applyEvent(tab, e, id)
      expect(thinkingNodes(tab).map((n) => n.streaming)).toEqual([true, true]) // 前提
      tab = applyEvent(tab, aStop, id)
      expect(thinkingNodes(tab).map((n) => n.streaming)).toEqual([false, true])
    })

    it('★ 带戳的 stop 找不到自己的节点 ⇒ 什么都不做(不退回去封最后一个)', () => {
      const stamp = thinkStamper()
      const id = idc()
      const aStart = stamp(ev({ kind: 'thinking-start' }))
      const aStop = stamp(ev({ kind: 'thinking-stop' }))
      const toolStart = stamp(ev({ kind: 'tool', status: 'start', toolUseId: 'tu1', tool: 'Read', label: '读文件' }))
      const bStart = stamp(ev({ kind: 'thinking-start' }))
      let tab = emptyTab('t')
      for (const e of [aStart, toolStart, bStart]) tab = applyEvent(tab, e, id)
      const before = tab
      tab = applyEvent(tab, aStop, id)
      expect(tab.items).toBe(before.items)
    })

    it('按时到的 stop 照常封口;封口后戳不留在节点上(不落盘)', () => {
      const stamp = thinkStamper()
      const id = idc()
      let tab = emptyTab('t')
      for (const e of [ev({ kind: 'thinking-start' }), ev({ kind: 'thinking-start' }), ev({ kind: 'thinking-delta', text: '想' }), ev({ kind: 'thinking-stop' })]) {
        tab = applyEvent(tab, stamp(e), id)
      }
      const [n] = thinkingNodes(tab)
      expect(thinkingNodes(tab)).toHaveLength(1)
      expect(n).toMatchObject({ text: '想', streaming: false })
      expect(n.seconds).toBeGreaterThanOrEqual(1)
      expect(n).not.toHaveProperty('thinkSeq')
    })

    it('思考块中途被 notice 封口、后续 delta 另起的那个节点 ⇒ 仍被自己的 stop 封上', () => {
      const stamp = thinkStamper()
      const id = idc()
      let tab = emptyTab('t')
      const seq = [
        ev({ kind: 'thinking-start' }),
        ev({ kind: 'thinking-delta', text: '前半' }),
        ev({ kind: 'notice', level: 'info', text: '提示' }),
        ev({ kind: 'thinking-delta', text: '后半' }),
        ev({ kind: 'thinking-stop' })
      ]
      for (const e of seq) tab = applyEvent(tab, stamp(e), id)
      expect(thinkingNodes(tab).map((n) => [n.text, n.streaming])).toEqual([
        ['前半', false],
        ['后半', false]
      ])
    })

    it('没戳的 stop(秘书那条 reduce、补齐 backlog)走老规矩:封最后一个还开着的', () => {
      const id = idc()
      let tab = applyEvent(emptyTab('t'), ev({ kind: 'thinking-start' }), id)
      tab = applyEvent(tab, ev({ kind: 'thinking-stop' }), id)
      expect(thinkingNodes(tab)[0].streaming).toBe(false)
      // 节点是带戳的 start 开的、stop 却没戳(这个窗口的 stamper 没见过它那次 start)⇒ 同样封。
      const stamp = thinkStamper()
      tab = applyEvent(emptyTab('t'), stamp(ev({ kind: 'thinking-start' })), id)
      tab = applyEvent(tab, ev({ kind: 'thinking-stop' }), id)
      expect(thinkingNodes(tab)[0].streaming).toBe(false)
    })

    it('thinkStamper:按 run 分开记;没见过 start 的 run 原样放过', () => {
      const stamp = thinkStamper()
      const s1 = stamp({ runId: 'r1', kind: 'thinking-start' })
      const s2 = stamp({ runId: 'r2', kind: 'thinking-start' })
      expect(s1.thinkSeq).not.toBe(s2.thinkSeq)
      expect(stamp({ runId: 'r1', kind: 'thinking-stop' }).thinkSeq).toBe(s1.thinkSeq)
      expect(stamp({ runId: 'r2', kind: 'thinking-delta', text: 'x' }).thinkSeq).toBe(s2.thinkSeq)
      expect(stamp({ runId: 'r3', kind: 'thinking-stop' } as AgentEvent)).not.toHaveProperty('thinkSeq')
      const other = { runId: 'r1', kind: 'assistant-delta', text: 'y' } as AgentEvent
      expect(stamp(other)).toBe(other)
    })
  })

  it('usage → leaves a sealed (non-streaming) thinking bubble untouched', () => {
    let tab: Tab = { ...emptyTab('t'), items: [{ id: 1, kind: 'thinking' as const, text: 'x', tokens: 15 }] }
    tab = applyEvent(tab, ev({ kind: 'usage', turnTokens: 99, sessionTokens: 99, turnCostUsd: 0, sessionCostUsd: 0 }), idc())
    expect((tab.items[0] as { tokens?: number }).tokens).toBe(15)
  })

  it('todos → updates the pinned list and drops an inline block; consecutive updates collapse', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'todos', todos: [{ content: 'a', status: 'pending' }] }), idc())
    expect(tab.todos).toHaveLength(1)
    expect(tab.items.filter((i) => i.kind === 'todos')).toHaveLength(1)
    tab = applyEvent(tab, ev({ kind: 'todos', todos: [{ content: 'a', status: 'completed' }] }), idc())
    expect(tab.items.filter((i) => i.kind === 'todos')).toHaveLength(1) // collapsed, not stacked
    expect(tab.todos[0].status).toBe('completed')
  })

  it('tool start → appends a running tool item and tallies turn activity', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'start', label: '运行命令…', detail: 'ls' }), idc())
    const item = tab.items.find((i) => i.kind === 'tool')
    expect(item).toMatchObject({ toolUseId: 'x', done: false })
    expect(tab.turnActivity['运行命令']).toBe(1)
  })

  it('tool done → marks the matching tool complete with output', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'start', label: 'run…' }), idc())
    tab = applyEvent(tab, ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'done', label: 'run ✓', output: 'result' }), idc())
    const item = tab.items.find((i) => i.kind === 'tool') as { done: boolean; output?: string }
    expect(item).toMatchObject({ done: true, output: 'result' })
  })

  it('tool-heartbeat → tags the matching running tool with elapsed seconds + retry info; no-op if the tool is gone', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'start', label: 'run…' }), idc())
    tab = applyEvent(tab, ev({ kind: 'tool-heartbeat', toolUseId: 'x', elapsedSeconds: 7 }), idc())
    expect(tab.items.find((i) => i.kind === 'tool')).toMatchObject({ heartbeat: { elapsedSeconds: 7 } })
    tab = applyEvent(
      tab,
      ev({ kind: 'tool-heartbeat', toolUseId: 'x', elapsedSeconds: 14, retry: { attempt: 2, maxRetries: 5, errorCategory: 'timeout' } }),
      idc()
    )
    expect(tab.items.find((i) => i.kind === 'tool')).toMatchObject({
      heartbeat: { elapsedSeconds: 14, retry: { attempt: 2, maxRetries: 5, errorCategory: 'timeout' } }
    })
    // 目标工具卡不存在(已封存/嵌在没渲染的子代理里)—— 静默丢弃,不炸时间线。
    const before = tab
    tab = applyEvent(tab, ev({ kind: 'tool-heartbeat', toolUseId: 'gone', elapsedSeconds: 1 }), idc())
    expect(tab).toBe(before)
  })

  // ── 子代理嵌套记录(§7 A′ 批,forwardSubagentText)─────────────────────────────────
  it('subagent → 挂进父工具卡的 nested,工具条目按 toolUseId 合并 start→done 成一行', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'tool', toolUseId: 'task-1', tool: 'Task', status: 'start', label: '派子代理…' }), idc())
    const sa = (entry: SubagentEntry): Parameters<typeof ev>[0] => ({ kind: 'subagent', parentToolUseId: 'task-1', entry })

    tab = applyEvent(tab, ev(sa({ kind: 'text', text: '我先看看依赖' })), idc())
    tab = applyEvent(tab, ev(sa({ kind: 'tool', toolUseId: 'c1', label: '读取文件…' })), idc())
    let card = tab.items.find((i) => i.kind === 'tool') as { nested?: unknown[] }
    expect(card.nested).toEqual([
      { kind: 'text', text: '我先看看依赖' },
      { kind: 'tool', toolUseId: 'c1', label: '读取文件…' }
    ])

    // 同一次调用的结果回来 —— 就地更新那一行,不是再追加一行。
    tab = applyEvent(tab, ev(sa({ kind: 'tool', toolUseId: 'c1', label: '读取文件 ✓', done: true })), idc())
    card = tab.items.find((i) => i.kind === 'tool') as { nested?: unknown[] }
    expect(card.nested).toHaveLength(2)
    expect(card.nested?.[1]).toEqual({ kind: 'tool', toolUseId: 'c1', label: '读取文件 ✓', done: true })

    // 嵌套记录只挂在自己那张卡上,不外溢到时间线(主线一条消息都不该多出来)。
    expect(tab.items.map((i) => i.kind)).toEqual(['tool'])
  })

  it('subagent 找不到父工具卡 → 静默丢弃,不在时间线上凭空多出一条无主消息', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-text', text: '主线' }), idc())
    const after = applyEvent(tab, ev({ kind: 'subagent', parentToolUseId: 'nope', entry: { kind: 'text', text: '孤儿' } }), idc())
    expect(after).toBe(tab)
  })

  it('★ sealLog 保留 nested(和 heartbeat 相反)—— 子代理这段工作没有第二个地方能重新拿到', () => {
    const items: ChatItem[] = [
      {
        id: 1,
        kind: 'tool',
        toolUseId: 'task-1',
        tool: 'Task',
        label: '派子代理 ✓',
        done: true,
        heartbeat: { elapsedSeconds: 12 },
        nested: [{ kind: 'text', text: '查完了' }]
      }
    ]
    const sealed = sealLog(items) as Array<ChatItem & { heartbeat?: unknown; nested?: unknown[] }>
    expect(sealed[0].heartbeat).toBeUndefined() // 瞬时的,照旧剥掉
    expect(sealed[0].nested).toEqual([{ kind: 'text', text: '查完了' }]) // 内容,必须留下
  })

  // 设计文档 §1.2/§2 的 C 批:模型拒答重试(assistant.supersedes)/
  // model_refusal_fallback.retracted_message_uuids 撤回的是**已经产出的聊天项**,按
  // "当时产出它的那条 SDK 消息的 uuid"(assistant-text/thinking/tool 的 `uuid` 字段)找。
  it('assistant-text/thinking/tool 带 uuid 时,落进时间线的 item 上会记一份 sourceUuid', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-text', text: '好的', uuid: 'm1' }), idc())
    expect(tab.items[0]).toMatchObject({ kind: 'assistant', sourceUuid: 'm1' })
    tab = applyEvent(tab, ev({ kind: 'thinking', text: '想一下', uuid: 'm2' }), idc())
    expect(tab.items[1]).toMatchObject({ kind: 'thinking', sourceUuid: 'm2' })
    tab = applyEvent(tab, ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'start', label: 'run…', uuid: 'm3' }), idc())
    expect(tab.items.find((i) => i.kind === 'tool')).toMatchObject({ sourceUuid: 'm3' })
  })

  it('没带 uuid 的老路径不受影响——item 上压根不会出现 sourceUuid 这个键', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-text', text: '好的' }), idc())
    expect(tab.items[0]).not.toHaveProperty('sourceUuid')
  })

  it('retract → 按 uuids 整条移除匹配的聊天项(其余不受影响)', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-text', text: '被拒答的半句', uuid: 'old-1' }), idc())
    tab = applyEvent(tab, ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'start', label: 'run…', uuid: 'old-2' }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: '不该被撤的', uuid: 'keep' }), idc())
    tab = applyEvent(tab, ev({ kind: 'retract', uuids: ['old-1', 'old-2'] }), idc())
    expect(tab.items.map((i) => i.kind)).toEqual(['assistant'])
    expect((tab.items[0] as { text: string }).text).toBe('不该被撤的')
  })

  it('retract 找不到匹配项(空数组 / 未知 uuid / 没带 sourceUuid 的旧记录)→ 空操作,原样返回同一个 tab', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-text', text: '没有 uuid 的老记录' }), idc())
    const a = applyEvent(tab, ev({ kind: 'retract', uuids: [] }), idc())
    expect(a).toBe(tab)
    const b = applyEvent(tab, ev({ kind: 'retract', uuids: ['does-not-exist'] }), idc())
    expect(b).toBe(tab)
  })

  it('subtask → 按 taskId 合并进同一个 subtasks 面板,晚到的事件缺字段时不清掉早先已知的信息', () => {
    let tab = applyEvent(
      emptyTab('t'),
      ev({ kind: 'subtask', taskId: 't1', phase: 'started', description: '查一下依赖', subagentType: 'Explore', status: 'running' }),
      idc()
    )
    expect(tab.items.filter((i) => i.kind === 'subtasks')).toHaveLength(1)
    let panel = tab.items.find((i) => i.kind === 'subtasks') as Extract<ChatItem, { kind: 'subtasks' }>
    expect(panel.tasks['t1']).toMatchObject({ description: '查一下依赖', subagentType: 'Explore', status: 'running' })

    tab = applyEvent(tab, ev({ kind: 'subtask', taskId: 't1', phase: 'progress', totalTokens: 500, toolUses: 3, durationMs: 2000 }), idc())
    // 同一个 taskId 的第二条事件合并进**同一个**面板,不再新起一块。
    expect(tab.items.filter((i) => i.kind === 'subtasks')).toHaveLength(1)
    panel = tab.items.find((i) => i.kind === 'subtasks') as Extract<ChatItem, { kind: 'subtasks' }>
    // progress 事件没带 description/subagentType,但早先已知的没被清掉。
    expect(panel.tasks['t1']).toMatchObject({
      description: '查一下依赖',
      subagentType: 'Explore',
      totalTokens: 500,
      toolUses: 3,
      durationMs: 2000
    })

    tab = applyEvent(tab, ev({ kind: 'subtask', taskId: 't1', phase: 'notification', status: 'completed', summary: '找到 3 处' }), idc())
    panel = tab.items.find((i) => i.kind === 'subtasks') as Extract<ChatItem, { kind: 'subtasks' }>
    expect(panel.tasks['t1']).toMatchObject({ status: 'completed', summary: '找到 3 处', totalTokens: 500 })

    // 第二个子代理(不同 taskId)进同一块面板,按 taskId 分行,不是各起一块。
    tab = applyEvent(tab, ev({ kind: 'subtask', taskId: 't2', phase: 'started', description: '跑测试', status: 'running' }), idc())
    expect(tab.items.filter((i) => i.kind === 'subtasks')).toHaveLength(1)
    panel = tab.items.find((i) => i.kind === 'subtasks') as Extract<ChatItem, { kind: 'subtasks' }>
    expect(Object.keys(panel.tasks)).toEqual(['t1', 't2'])
  })

  // ── Tab.bgTasks / bgCountOf:标签第三档状态位的读数 ──────────────────────────────────────
  // 这一组钉的是「等后台任务的标签不许和真空闲的标签长得一样」。⌘W 直接掐 session,
  // 数错一个方向的代价不对称:多数了只是标签上多一枚淡点,少数了就是那几件活被人随手关掉,
  // 而屏幕上没有任何迹象。
  //
  // ⚠️ 这个数**只认 `bg-tasks` 那条电平**,不看 subtask 的 isBackgrounded。第一版按边沿数,
  //    2026-09-29 真机复现了 SDK 类型注释里预告的坏法(见下面那条 ★★)。
  const bgEv = (ids: Array<string | { id: string; ambient?: boolean }>): Parameters<typeof ev>[0] => ({
    kind: 'bg-tasks',
    tasks: ids.map((x) =>
      typeof x === 'string'
        ? { taskId: x, taskType: 'local_agent', description: x }
        : { taskId: x.id, taskType: 'local_agent', description: x.id, ...(x.ambient ? { ambient: true } : {}) }
    )
  })

  it('★ bg-tasks 是电平:整盘替换,不是增减', () => {
    let tab = applyEvent(emptyTab('t'), ev(bgEv(['a', 'b'])), idc())
    expect(bgCountOf(tab)).toBe(2)
    // 换成一个只剩 c 的集合 ⇒ 就是 1,不是 3。
    tab = applyEvent(tab, ev(bgEv(['c'])), idc())
    expect(bgCountOf(tab)).toBe(1)
    tab = applyEvent(tab, ev(bgEv([])), idc())
    expect(bgCountOf(tab)).toBe(0)
  })

  // ★★ 这条钉的就是 2026-09-29 真机那个毛病:子代理跑完了,它的 task_notification 没到,
  //     卡片永远停在「进行中」。按边沿数的话这个数就下不来,标签那颗点再也灭不掉 —— 而点一亮,
  //     ⌘W 每次都要走一遍 8 秒宽限期,两个功能一起废。电平不配对边沿,所以不受它影响。
  it('★★ subtask 的边沿卡在「进行中」也拖不住这个数 —— 电平说空就是空', () => {
    let tab = applyEvent(
      emptyTab('t'),
      ev({ kind: 'subtask', taskId: 'stuck', phase: 'started', status: 'running', isBackgrounded: true }),
      idc()
    )
    tab = applyEvent(tab, ev(bgEv(['stuck'])), idc())
    expect(bgCountOf(tab)).toBe(1)
    // 引擎那头它已经没了,但收边(notification)永远不来 —— 电平照样把数清掉。
    tab = applyEvent(tab, ev(bgEv([])), idc())
    expect(bgCountOf(tab)).toBe(0)
    // 那张卡仍然停在 running:卡片是边沿的事,这里不越权替它改状态(SDK 明说两条流别对账)。
    const panel = tab.items.find((i) => i.kind === 'subtasks') as Extract<ChatItem, { kind: 'subtasks' }>
    expect(panel.tasks['stuck'].status).toBe('running')
  })

  it('★ 光有 subtask 边沿、没有电平 ⇒ 这个数不动(反过来也一样,两条流互不相干)', () => {
    const tab = applyEvent(
      emptyTab('t'),
      ev({ kind: 'subtask', taskId: 'bg1', phase: 'started', status: 'running', isBackgrounded: true }),
      idc()
    )
    expect(bgCountOf(tab)).toBe(0)
  })

  // ★ `running` 是一轮 turn 的电平,后台任务的命**跨轮** —— 主循环把活转到后台之后这一轮就
  //   收工了。跟着 busy:false 一起清的话,这个标记恰好在唯一需要它的那一刻消失。
  it('★★ 一轮收工(busy:false)⇒ running 落回 false,但后台清单原样留着', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'busy', busy: true }), idc())
    tab = applyEvent(tab, ev(bgEv(['bg1'])), idc())
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false }), idc())
    expect(tab.running).toBe(false)
    expect(bgCountOf(tab)).toBe(1)
  })

  it('★ ambient 的不数 —— 秘书的后台巡检不该把每条对话都点亮', () => {
    // SDK 原话:ambient 覆盖每一条 skip_transcript 的任务外加自动起的 live-update 监视器,
    // host 应该把它们排除在活动指示器之外。这颗点数的是"关掉会牺牲什么",杂务不在其列。
    const tab = applyEvent(emptyTab('t'), ev(bgEv([{ id: 'amb', ambient: true }, 'real'])), idc())
    expect(bgCountOf(tab)).toBe(1)
  })

  // ★★ 这条电平是**按 CLI 进程**的、启动时不发任何东西,所以进程一换必须由消费方自己清零,
  //     等下一次成员变化填回来。判据不能写成"换了 session id":resume 起的新进程完全可能
  //     沿用同一个 id,那时旧计数会一直挂着,而新进程并不会主动补一条电平来纠正它。
  it('★★ session 事件(= CLI 进程起了新的)⇒ 后台清单清空,哪怕 id 没变', () => {
    let tab = applyEvent(emptyTab('t'), ev(bgEv(['a', 'b'])), idc())
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1' }), idc())
    expect(bgCountOf(tab)).toBe(0)

    tab = applyEvent(tab, ev(bgEv(['c'])), idc())
    expect(bgCountOf(tab)).toBe(1)
    // 同一个 id 再来一条 init(resume 起的新进程沿用旧 id)⇒ 照样归零。
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1' }), idc())
    expect(bgCountOf(tab)).toBe(0)
  })

  // ★★ 2026-10-30 真机:两个后台子代理在跑,用户追问一句「进度如何」,标签那圈慢转就没了。
  //     `session` 来自 `system/init`,而 init **每一轮**都发 —— 同一个进程的那几条不能清零,
  //     活还在跑,成员没变 SDK 就不会再发电平,清掉就再也回不来。
  it('★★ 同一进程新一轮的 session(procStart:false)⇒ 后台清单原样留着', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'session', sessionId: 's-1', procStart: true }), idc())
    tab = applyEvent(tab, ev(bgEv(['a', 'b'])), idc())
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false }), idc())
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1', procStart: false }), idc())
    expect(bgCountOf(tab)).toBe(2)
    // 真换了进程(procStart:true)⇒ 照样清。
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1', procStart: true }), idc())
    expect(bgCountOf(tab)).toBe(0)
  })

  // 「记忆」条的分母是 CLI 按进程报的天花板。同一进程每轮 init 都会再报一遍;换进程要清掉旧的,
  // 等新进程自己报(新进程可能吃了新的压缩设置 / 换了模型)。
  it('context-ceiling → 存到 tab;同值不换对象;同进程的 init 不清;换进程清掉;整理记忆不动它', () => {
    const ceil = (ceiling: number, autoCompact = true) => ev({ kind: 'context-ceiling', ceiling, autoCompact })
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'session', sessionId: 's-1', procStart: true }), idc())
    tab = applyEvent(tab, ceil(217_000), idc())
    expect(tab.ctxCeiling).toEqual({ ceiling: 217_000, autoCompact: true })
    expect(applyEvent(tab, ceil(217_000), idc())).toBe(tab)
    // 同一进程下一轮的 init
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1', procStart: false }), idc())
    expect(tab.ctxCeiling).toEqual({ ceiling: 217_000, autoCompact: true })
    // 整理记忆清的是读数,天花板不因压缩而变
    tab = applyEvent(tab, ev({ kind: 'compacted' }), idc())
    expect(tab.ctxCeiling).toEqual({ ceiling: 217_000, autoCompact: true })
    // 同一个会话 id 被 resume 进新进程 ⇒ 旧天花板作废(只看 id 换没换就漏了这条)
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1', procStart: true }), idc())
    expect(tab.ctxCeiling).toBeUndefined()
    tab = applyEvent(tab, ceil(1_000_000, false), idc())
    expect(tab.ctxCeiling).toEqual({ ceiling: 1_000_000, autoCompact: false })
  })

  it('session.suggestGate(灰字闸的章)→ 存到 tab;同进程后续轮不带也不动;新进程没表态就清掉旧章', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'session', sessionId: 's-1', procStart: true, suggestGate: 'off' }), idc())
    expect(tab.suggestGate).toBe('off')
    // 同一个进程的下一轮 init:章是同一枚(或者被 IPC 丢了 undefined)—— 不动,还是同一个对象。
    const same = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1', procStart: false }), idc())
    expect(same).toBe(tab)
    // 新进程、这次没表态(用量判不了):旧的 'off' 描述的是上一个进程,留着就会误报「这段对话关了灰字」。
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1', procStart: true }), idc())
    expect(tab.suggestGate).toBeUndefined()
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1', procStart: true, suggestGate: 'on' }), idc())
    expect(tab.suggestGate).toBe('on')
  })

  it('★ bgTasks 原样存非 ambient 的那几件;空集存成缺席,换了进程也清成缺席', () => {
    let tab = applyEvent(emptyTab('t'), ev(bgEv([{ id: 'amb', ambient: true }, 'a', 'b'])), idc())
    expect(tab.bgTasks?.map((t) => t.taskId)).toEqual(['a', 'b'])
    tab = applyEvent(tab, ev(bgEv(['c'])), idc())
    expect(tab.bgTasks).toEqual([{ taskId: 'c', taskType: 'local_agent', description: 'c' }])
    tab = applyEvent(tab, ev(bgEv([])), idc())
    expect(tab.bgTasks).toBeUndefined()
    tab = applyEvent(tab, ev(bgEv(['d'])), idc())
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's-1', procStart: true }), idc())
    expect(tab.bgTasks).toBeUndefined()
  })

  it('checkpoint / notice / result → append their items', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'checkpoint', uuid: 'u', fileCount: 2 }), idc())
    tab = applyEvent(tab, ev({ kind: 'notice', level: 'warn', text: 'heads up' }), idc())
    tab = applyEvent(tab, ev({ kind: 'result', ok: false, summary: 'failed' }), idc())
    expect(tab.items.map((i) => i.kind)).toEqual(['checkpoint', 'notice', 'result'])
  })

  // ★ 2026-09-17:通知的第二个轴。`level` 说轻重,`noticeKind` 说这是哪一类话 ——
  //   「她在你机器上跑了一条没弹卡的命令」和「正在载入历史…」在此之前是同一档灰字。
  it('★ notice 的 noticeKind / meta 一路透传到条目上', () => {
    const tab = applyEvent(
      emptyTab('t'),
      ev({
        kind: 'notice',
        level: 'info',
        text: '这次没有问你 · 本次运行始终允许',
        noticeKind: 'guard',
        meta: [{ k: 'cwd', v: '/Users/me/workspace/selena-verify' }]
      }),
      idc()
    )
    expect(tab.items[0]).toMatchObject({
      kind: 'notice',
      noticeKind: 'guard',
      meta: [{ k: 'cwd', v: '/Users/me/workspace/selena-verify' }]
    })
  })

  // ★ 缺席**本身就是一档**(普通系统状态话),所以不许补默认值:补了的话落盘/快照比较会
  //   凭空多一格,而落盘的老历史全落在这一档上。
  it('★ 没给 noticeKind/meta 就不长出这两个键', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'notice', level: 'info', text: '已停止。' }), idc())
    expect(tab.items[0]).toEqual({ id: expect.any(Number), kind: 'notice', level: 'info', text: '已停止。' })
  })

  it('busy true starts the turn timer; busy false ends it and appends a 本轮小结 when work happened', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'busy', busy: true }), idc())
    expect(tab.running).toBe(true)
    expect(tab.startedAt).not.toBeNull()
    tab = applyEvent(tab, ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'start', label: '修改文件…' }), idc())
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false }), idc())
    expect(tab.running).toBe(false)
    const summary = tab.items.find((i) => i.kind === 'summary') as { text: string } | undefined
    expect(summary?.text).toContain('修改文件')
    expect(tab.turnActivity).toEqual({})
    expect(tab.endedByCompact).toBe(false) // 真结束:另一头(App.tsx)照常报「任务完成」
  })

  // ★ 整理记忆的收尾**不是**一轮的终点 —— 自动压缩发生在一轮中间,而它必须清 running
  //   (否则输入框一直转圈、「整理记忆」点不动)。不区分的话每次压缩都会:落一张说了半截话的
  //   「本轮小结」卡 + 弹一条「任务完成」,而她紧接着就继续干了(2026-08-17 用户实测截图)。
  it('整理记忆的收尾:清 running 但不落小结卡、账留着、标上 endedByCompact', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'busy', busy: true }), idc())
    tab = applyEvent(tab, ev({ kind: 'tool', toolUseId: 'x', tool: 'Read', status: 'start', label: '查看文件…' }), idc())
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false, reason: 'compact' }), idc())
    expect(tab.running).toBe(false) // 输入框得能用 —— 这一条不能因为修通知就改掉
    expect(tab.items.some((i) => i.kind === 'summary')).toBe(false)
    expect(tab.turnActivity['查看文件']).toBe(1) // 账接着记,等这一轮真结束时一次落完整的
    expect(tab.endedByCompact).toBe(true)
  })

  it('压缩之后接着跑:真结束时才落小结卡,而且是整轮的账', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'busy', busy: true }), idc())
    tab = applyEvent(tab, ev({ kind: 'tool', toolUseId: 'a', tool: 'Read', status: 'start', label: '查看文件…' }), idc())
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false, reason: 'compact' }), idc())
    tab = applyEvent(tab, ev({ kind: 'compacted' }), idc())
    // 压缩完继续:自愈把电平抬回来(busy:true 一轮只发一条,不会再来第二条)
    tab = applyEvent(tab, ev({ kind: 'tool', toolUseId: 'b', tool: 'Edit', status: 'start', label: '修改文件…' }), idc())
    expect(tab.running).toBe(true)
    expect(tab.endedByCompact).toBe(false)
    tab = applyEvent(tab, ev({ kind: 'result', ok: true, summary: 'done' }), idc())
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false }), idc())
    const summary = tab.items.find((i) => i.kind === 'summary') as { text: string } | undefined
    expect(summary?.text).toContain('查看文件') // 压缩之前那一半没丢
    expect(summary?.text).toContain('修改文件')
    expect(tab.endedByCompact).toBe(false) // 这次是真结束,通知照发
  })

  // 兜底那一路:清 busy 的路不止 compact_result 一条(还有 SDK 的 session_state_changed:idle),
  // 那些路上没有 reason 可打 —— 但 compact_boundary 发的 `compacted` 自动压缩必有。
  it('compacted 事件也标上 endedByCompact,而 result 会把它撤掉', () => {
    let tab: Tab = { ...emptyTab('t'), running: true, startedAt: Date.now() }
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false }), idc()) // idle 抢先清,没有 reason
    expect(tab.endedByCompact).toBe(false)
    tab = applyEvent(tab, ev({ kind: 'compacted' }), idc())
    expect(tab.endedByCompact).toBe(true)
    // ⚠️ 撤标只认 result:万一压缩之后这一轮再没产出流式内容(自愈抬不回 running),标挂着
    //    就会把这一轮**真正**完成的通知也吞掉 —— 误报只是噪音,吞掉才是查不出来的失效。
    tab = applyEvent(tab, ev({ kind: 'result', ok: true, summary: 'done' }), idc())
    expect(tab.endedByCompact).toBe(false)
  })

  // ── `lastLiveAt`:守"关标签掐不掐 session"那道闸的时刻(close-grace 的 needsCloseGrace)──
  // 它存在的**全部理由**是 `running` 会在一轮中间塌陷。所以每一条用例的判据都钉在
  // "此刻 running 已经是 false 了,而时刻必须还在"上 —— 只验"有没有这个字段"是测不出东西的。
  it('★★ 产出事件盖时刻;一轮中间电平被误清,时刻不跟着塌', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'busy', busy: true }), idc())
    tab = applyEvent(tab, ev({ kind: 'thinking-delta', text: '想…' }), idc())
    const stamped = tab.lastLiveAt
    expect(stamped).toBeGreaterThan(0)
    // SDK 的 session_state_changed:idle —— 没有 reason,一轮中间把电平打掉
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false }), idc())
    expect(tab.running).toBe(false) // 电平照旧误清(这一条是刻意的,别改)
    expect(tab.lastLiveAt).toBe(stamped) // 时刻还在 ⇒ 这时候关标签仍然欠得起一刀
  })

  // ⚠️ 下面这条喂的是主进程**成功收工时真实发出的那一串**:usage + 带 turnEnd 的 busy:false,
  //    **没有** `result` —— 翻译层成功那一支只回 usage(agent-translate.test 的 'result messages'
  //    钉着)。2026-10-30 之前这里喂的是一条 `result ok:true`,主进程从来不发,于是这条一直绿,
  //    而线上每一轮成功收工后时刻都挂着:聊完 5 分钟内关任何一条对话都被报成「正在跑」。
  it('★★ 成功收工(usage + busy:false turnEnd,没有 result)清掉时刻', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'busy', busy: true }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-delta', text: 'hi' }), idc())
    expect(tab.lastLiveAt).toBeGreaterThan(0)
    tab = applyEvent(
      tab,
      ev({ kind: 'usage', turnTokens: 1, thinkingTokens: 0, sessionTokens: 1, turnCostUsd: 0, sessionCostUsd: 0 }),
      idc()
    )
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false, turnEnd: true }), idc())
    expect(tab.running).toBe(false)
    expect(tab.lastLiveAt).toBeNull()
    expect(needsCloseGrace(tab, Date.now())).toBe(false)
  })

  it('★ 报错收场(result ok:false + busy:false turnEnd)也清 —— 不能留下一枚永远不过期的时刻', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: 'hi' }), idc())
    tab = applyEvent(tab, ev({ kind: 'result', ok: false, summary: '出错了' }), idc())
    expect(tab.lastLiveAt).toBeNull()
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false, turnEnd: true }), idc())
    expect(tab.lastLiveAt).toBeNull()
  })

  it('★ 中断(SDK 的 aborted 收场只发 notice、不发 result)靠 turnEnd 清', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'busy', busy: true }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-delta', text: 'hi' }), idc())
    tab = applyEvent(tab, ev({ kind: 'notice', level: 'info', text: '已停止。' }), idc())
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false, turnEnd: true }), idc())
    expect(tab.lastLiveAt).toBeNull()
  })

  // ★ 压缩可以跑好几分钟,靠上一条 delta 的时刻会熬过窗口 —— 所以假收尾自己也盖一次。
  //   两条路都要盖:带 reason 的 busy:false,和没有 reason 时兜底的 `compacted`。
  it('★★ 压缩的假收尾自己盖一次时刻(两条路都盖)', () => {
    let tab: Tab = { ...emptyTab('t'), running: true, startedAt: Date.now(), lastLiveAt: null }
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false, reason: 'compact' }), idc())
    expect(tab.running).toBe(false)
    expect(tab.lastLiveAt).toBeGreaterThan(0) // 这一轮没完,关掉它仍然要欠一刀

    // 没有 reason 的那一路(idle 抢先清)由 compacted 兜底
    let other: Tab = { ...emptyTab('t'), running: true, startedAt: Date.now(), lastLiveAt: null }
    other = applyEvent(other, ev({ kind: 'busy', busy: false }), idc())
    expect(other.lastLiveAt ?? null).toBeNull() // 普通 idle 不盖 —— 盖了就分不清真结束
    other = applyEvent(other, ev({ kind: 'compacted' }), idc())
    expect(other.lastLiveAt).toBeGreaterThan(0)
  })

  // ── 整理记忆那根进度条的起点 ──────────────────────────────────────────────────
  // 记的是**时刻**不是布尔:读数由"已经等了多久"算出来(shared/compact-progress),起点活在
  // 状态里,切走再切回来条子才不会从头再走一遍。
  it('compacting:开跑记下时刻,收工置空', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'compacting', active: true }), idc())
    expect(tab.compactingSince).toBeGreaterThan(0)
    tab = applyEvent(tab, ev({ kind: 'compacting', active: false }), idc())
    expect(tab.compactingSince).toBeNull()
  })

  it('重复的开跑不覆盖时刻(否则条子会往回跳一截)', () => {
    const since = Date.now() - 30_000
    const tab: Tab = { ...emptyTab('t'), compactingSince: since }
    expect(applyEvent(tab, ev({ kind: 'compacting', active: true }), idc()).compactingSince).toBe(since)
  })

  // ★ eta 是**主进程按本机学到的耗时**下发的(main/compact-eta.ts),条子拿它标定读数(eta 处
  //   读 90%)。它只在开跑那一条事件上出现一次 —— 不存进状态,切走再切回来就只能退回默认值。
  it('开跑带来的 etaMs 存下来,收工连同时刻一起清', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'compacting', active: true, etaMs: 88_000 }), idc())
    expect(tab.compactingEtaMs).toBe(88_000)
    tab = applyEvent(tab, ev({ kind: 'compacting', active: false }), idc())
    expect(tab.compactingEtaMs).toBeNull()
  })

  // ★ 收工停留(App.tsx 的 useCompactBar):曲线封顶 95、走不到 100,所以"压完了"这件事只能由
  //   这个时刻画出来 —— 推满 100% 停 0.7 秒再收,而不是爬到九成就凭空消失(用户报的读感)。
  it('成功收工记下 compactDoneAt;失败(ok:false)不记 —— 推满 100% 会是句假话', () => {
    const since = Date.now() - 10_000
    const mid: Tab = { ...emptyTab('t'), compactingSince: since }
    expect(applyEvent(mid, ev({ kind: 'compacting', active: false }), idc()).compactDoneAt).toBeGreaterThan(0)
    const failed = applyEvent(mid, ev({ kind: 'compacting', active: false, ok: false }), idc())
    expect(failed.compactingSince).toBeNull()
    expect(failed.compactDoneAt ?? null).toBeNull()
  })

  // 收工事件会重复到(compact_result 与 compact_boundary 各一条)。不判"当时真的在整理"的话,
  // 第二条会把停留期一遍遍续上 —— 那根 100% 的条子就赖在状态栏上不走了。
  it('重复的收工不续命停留期(第二条落空)', () => {
    const one = applyEvent({ ...emptyTab('t'), compactingSince: Date.now() - 10_000 }, ev({ kind: 'compacting', active: false }), idc())
    const doneAt = one.compactDoneAt
    const two = applyEvent(one, ev({ kind: 'compacting', active: false }), idc())
    expect(two).toBe(one)
    expect(two.compactDoneAt).toBe(doneAt)
  })

  // 上一次的 100% 不能压在这一次刚起步的条子上(同一个 StatusBar 实例复用)。
  it('新一次开跑清掉上一次的 compactDoneAt', () => {
    const tab: Tab = { ...emptyTab('t'), compactDoneAt: Date.now() - 100 }
    expect(applyEvent(tab, ev({ kind: 'compacting', active: true }), idc()).compactDoneAt).toBeNull()
  })

  // ★ 自动压缩发生在**一轮中间**,而 SDK 的 session_state_changed 在一轮中间也发 busy:true ——
  //   不判 false→true 的边沿的话,压到一半来一条重复的 busy:true 就把进度条掐了。
  it('一轮中间重复的 busy:true 掐不掉进度条,新一轮开跑才清', () => {
    const since = Date.now() - 10_000
    let tab: Tab = { ...emptyTab('t'), running: true, startedAt: since, compactingSince: since }
    tab = applyEvent(tab, ev({ kind: 'busy', busy: true }), idc())
    expect(tab.compactingSince).toBe(since)
    // 真的从头开一轮(running 是 false 时来的 busy:true)⇒ 上一次整理早翻篇了
    tab = applyEvent({ ...tab, running: false }, ev({ kind: 'busy', busy: true }), idc())
    expect(tab.compactingSince).toBeNull()
  })

  // 没有收尾事件的那两条路:压到一半点停止 / 那一路崩了。不兜底的话条子会挂在屏幕上
  // 永远爬到 95% 停住,而后台早就什么都不做了。
  it('busy:false 与 result 都兜底清掉进度条', () => {
    const since = Date.now() - 10_000
    const mid: Tab = { ...emptyTab('t'), running: true, startedAt: since, compactingSince: since }
    expect(applyEvent(mid, ev({ kind: 'busy', busy: false }), idc()).compactingSince).toBeNull()
    expect(applyEvent(mid, ev({ kind: 'result', ok: false, summary: '中断' }), idc()).compactingSince).toBeNull()
  })

  // ★ 一轮中途被误清的 busy 要自己回来。自动压缩上报 `compact_result:'success'`(翻译层那条
  //   安全网不分手动/自动)、SDK 的 `session_state_changed:idle` 都会在**一轮中间**发一条
  //   busy:false,而 busy:true 一轮只发一条 —— 少了这段自愈,会话还在跑、标签却停着不转
  //   (2026-08-13 用户实测截图:正文停在「思考中…」,标签停成一枚不动的月亮;那枚月亮
  //   09-08 已经摘了,今天的表现是标签上**什么都不剩**)。
  it('中途被清掉的 busy:正在产出的事件把它抬回来', () => {
    const t0 = Date.now() - 60_000
    let tab: Tab = { ...emptyTab('t'), running: true, startedAt: t0 }
    tab = applyEvent(tab, ev({ kind: 'busy', busy: false }), idc()) // 自动压缩清掉了电平
    expect(tab.running).toBe(false)
    tab = applyEvent(tab, ev({ kind: 'thinking-start' }), idc()) // 这一轮其实还在跑
    expect(tab.running).toBe(true)
    expect(tab.startedAt).toBe(t0) // 计时从这一轮开跑算起,不因中途那次误清而重置
    // 工具开跑同样算,正文流出来也算。
    expect(applyEvent({ ...tab, running: false }, ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'start', label: 'run…' }), idc()).running).toBe(true)
    expect(applyEvent({ ...tab, running: false }, ev({ kind: 'assistant-delta', text: 'hi' }), idc()).running).toBe(true)
  })

  it('一轮结束之后照样会来的事件不算「在跑」', () => {
    const done: Tab = { ...emptyTab('t'), running: false }
    for (const e of [
      ev({ kind: 'notice', level: 'warn', text: '等了 40 秒还没开始回' }), // 看门狗
      ev({ kind: 'title', title: '自动摘要' }), // result 之后才生成
      ev({ kind: 'usage', turnTokens: 1, sessionTokens: 1, turnCostUsd: 0, sessionCostUsd: 0 }), // result 帧也带
      ev({ kind: 'result', ok: true, summary: 'done' }),
      ev({ kind: 'tool', toolUseId: 'x', tool: 'Bash', status: 'done', label: 'run ✓' })
    ])
      expect(applyEvent(done, e, idc()).running).toBe(false)
  })

  it('session → records sessionId + meta; title → replaces the title', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'session', sessionId: 's1' }), idc())
    expect(tab.sessionId).toBe('s1')
    tab = applyEvent(tab, ev({ kind: 'title', title: '一个新标题' }), idc())
    expect(tab.title).toBe('一个新标题')
  })

  // 2026-09-10:主进程在 session 事件上盖的账号章 —— composer 那颗 chip / 「默认」模型行 /
  // 活会话模型单子三处都以它为准。会话被改绑重建时 sessionId 可能一个字不变,只有这枚章会换。
  it('★ session 带 accountId ⇒ 记在 tab.acctId 上;换了一枚章要认出来(改绑后 sessionId 可能没变)', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'session', sessionId: 's1', accountId: 'gw' }), idc())
    expect(tab.acctId).toBe('gw')
    // 同一个 sessionId、同一枚章 ⇒ 原样返回(引用不变,别白白重渲染)。
    expect(applyEvent(tab, ev({ kind: 'session', sessionId: 's1', accountId: 'gw' }), idc())).toBe(tab)
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's1', accountId: 'sub' }), idc())
    expect(tab.acctId).toBe('sub')
  })

  it('session 没带 accountId(老节点/老日志)⇒ 不动手上那一枚', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'session', sessionId: 's1', accountId: 'gw' }), idc())
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's2' }), idc())
    expect(tab.sessionId).toBe('s2')
    expect(tab.acctId).toBe('gw')
  })

  it('session 带 runtime ⇒ 记在 tab.runtime 上;同一枚不换对象;缺席不动手上那枚(多引擎 §4.6)', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'session', sessionId: 's1', runtime: 'codex' }), idc())
    expect(tab.runtime).toBe('codex')
    expect(applyEvent(tab, ev({ kind: 'session', sessionId: 's1', runtime: 'codex' }), idc())).toBe(tab)
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's2' }), idc())
    expect(tab.runtime).toBe('codex')
    // sessionId 没变、只换了运行时章(项目改绑引擎后重建)也要认出来。
    tab = applyEvent(tab, ev({ kind: 'session', sessionId: 's2', runtime: 'claude-code' }), idc())
    expect(tab.runtime).toBe('claude-code')
  })

  it('assistant-delta then assistant-text → one finalized bubble', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: 'par' }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: 'partial done' }), idc())
    const bubbles = tab.items.filter((i) => i.kind === 'assistant')
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0]).toMatchObject({ text: 'partial done', streaming: false })
  })

  // ★ 2026-09-18 断网丢内容那条的渲染侧锁(翻译侧的锁在 agent-translate.test.ts)。
  //   断流占位消息改走 notice 之后,已经流出来的正文必须**原样留在时间线上** —— 它只活在
  //   这个气泡里(SDK 不落盘 partial text),被盖掉就是永久丢失。
  it('断流报错走 notice 时,已经流出来的正文封口保留,不被报错盖掉', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: '我建议按这张表开工,' }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-delta', text: '第一步先做 p T。' }), idc())
    tab = applyEvent(tab, ev({ kind: 'notice', level: 'error', text: '这一轮说到一半断了(服务端出错了)。' }), idc())
    const bubbles = tab.items.filter((i) => i.kind === 'assistant')
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0]).toMatchObject({ text: '我建议按这张表开工,第一步先做 p T。', streaming: false })
    // 报错另起一条,排在正文后面 —— "上面可能不完整"这句话才成立。
    expect(tab.items[tab.items.length - 1]).toMatchObject({ kind: 'notice' })
    // 而且这段得标上「只有你看得见」:权威版本永远不来 ⇒ 它进不了 jsonl ⇒ 模型下一轮
    // 看不见它。不标的话用户会按错误的前提往下问(以为她记得刚才那段)。
    expect(bubbles[0]).toMatchObject({ orphaned: true })
  })

  // 反面 —— 这一条比上面那条更要紧:标错了和不标一样坏。权威版本来了就是进了 jsonl,
  // 模型看得见,一个字的说明都不该有。
  it('权威版本按时到达的正文不标 orphaned', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: 'par' }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: 'partial done' }), idc())
    tab = applyEvent(tab, ev({ kind: 'notice', level: 'info', text: '这一轮完了' }), idc())
    expect(tab.items.filter((i) => i.kind === 'assistant')[0]).not.toHaveProperty('orphaned')
  })

  // 抢跑那一路的兜底:气泡被中途来的事件抢先封口(于是打了标),而权威版本随后还是到了。
  // 认前缀复用同一条,并把标清掉 —— 否则屏幕上是同一段话两份,先那份还挂着一句假话。
  it('气泡被抢先封口后权威版本才到 → 复用同一条并清掉 orphaned', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: '我先看' }), idc())
    tab = applyEvent(tab, ev({ kind: 'notice', level: 'warn', text: '服务正忙,正在自动重试' }), idc())
    expect(tab.items.filter((i) => i.kind === 'assistant')[0]).toMatchObject({ orphaned: true })
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: '我先看一下文件。' }), idc())
    const bubbles = tab.items.filter((i) => i.kind === 'assistant')
    expect(bubbles).toHaveLength(1) // ← 不许另起第二条
    expect(bubbles[0]).toMatchObject({ text: '我先看一下文件。' })
    expect(bubbles[0]).not.toHaveProperty('orphaned')
  })

  // ★★ 2026-09-21 真机复现(一条长会话,jsonl line 10402-10406):她正吐正文时用户
  //    插话,App.tsx 会**乐观地把 user 气泡追加到 items 末尾**(见它的 echoId 那段)。此后
  //    再来的 delta 如果只看"最后一条"就接不上正在流的那个气泡 —— 于是另起一条,顺手把
  //    前一条封口成 orphaned。结果:屏幕上同一段话两份,先那份还挂着「只有你看得见」,而
  //    那段话**明明进了 jsonl**(实测 stop_reason=end_turn,一个字不缺)。
  //    用户气泡不是内容块的边界:它只是排进了队列,这一轮还在往下写。
  it('★★ 她说到一半你插话 ⇒ 后续 delta 仍接同一条,不另起、不标 orphaned', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: '两个 commit 都在本地分支,' }), idc())
    // 插话:乐观回显直接进 items(IPC 还没打来回),排在正在流的那条正文后面。
    tab = { ...tab, items: [...tab.items, { id: 999, kind: 'user', text: 'pre rta也没有了', echoId: 'e1' }] }
    tab = applyEvent(tab, ev({ kind: 'assistant-delta', text: '都没 push。' }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: '两个 commit 都在本地分支,都没 push。' }), idc())
    const bubbles = tab.items.filter((i) => i.kind === 'assistant')
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0]).toMatchObject({ text: '两个 commit 都在本地分支,都没 push。', streaming: false })
    expect(bubbles[0]).not.toHaveProperty('orphaned')
    // 插话那条还在,而且仍排在正文后面 —— jsonl 里的先后就是这个(assistant 先落盘,
    // 排队那句随后才作为下一轮的 user 消息写进去)。
    expect(tab.items.map((it) => it.kind)).toEqual(['assistant', 'user'])
  })

  // 同上,思考节点那一路:插话不该让「思考中…」变成两个点。
  it('★ 思考中插话 ⇒ 不另起第二个思考节点', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'thinking-start' }), idc())
    tab = { ...tab, items: [...tab.items, { id: 999, kind: 'user', text: '顺便看下 pre', echoId: 'e1' }] }
    tab = applyEvent(tab, ev({ kind: 'thinking-start' }), idc())
    expect(tab.items.filter((i) => i.kind === 'thinking')).toHaveLength(1)
  })

  // 反面 —— 跨过去的只有 user 气泡。工具一开就说明那个 text block 结束了,之后的 delta
  // 是**新的一段**,必须另起一条;认错了会把两段话粘成一段。
  it('★ 工具插在中间时照旧另起一条(只跨 user 气泡,不跨工具)', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: '我先看一眼文件。' }), idc())
    tab = applyEvent(tab, ev({ kind: 'tool', status: 'start', toolUseId: 'tu1', tool: 'Read', label: '读文件' }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-delta', text: '看完了,是这样:' }), idc())
    const bubbles = tab.items.filter((i) => i.kind === 'assistant')
    expect(bubbles).toHaveLength(2)
    expect(bubbles[0]).toMatchObject({ text: '我先看一眼文件。' })
    expect(bubbles[1]).toMatchObject({ text: '看完了,是这样:' })
  })

  // 前缀对不上就不是同一段话 —— 那是新的一段,照常另起一条,先那条的标留着。
  it('前缀对不上时不复用,先那条的标留着', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: '我先看' }), idc())
    tab = applyEvent(tab, ev({ kind: 'notice', level: 'warn', text: '断了' }), idc())
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: '换个说法重答一遍。' }), idc())
    const bubbles = tab.items.filter((i) => i.kind === 'assistant')
    expect(bubbles).toHaveLength(2)
    expect(bubbles[0]).toMatchObject({ text: '我先看', orphaned: true })
    expect(bubbles[1]).not.toHaveProperty('orphaned')
  })

  // ★「按停止」**不该标** —— 这条是拿真实事件流量出来的,别照直觉改回去。
  //
  //   直觉(我一开始也这么想)是:中断时正在写的那个 block 没写完,所以不落盘、模型看不见。
  //   实测不是:2026-09-19 用 e2e/labs/_interrupt-trace.mjs 抓了一次真的(流式输入 +
  //   `q.interrupt()`,和 agent.ts:875/1070 同一套调法),CLI 在 interrupt 之后**补了一条
  //   完整的 assistant 消息**,text 和已流出的那 160 字一字不差,而且进了 jsonl:
  //
  //     ▸ assistant  model=claude-haiku-4-5  stop=null  blocks=text(160)   ← 中断后补的
  //     ▸ user       [Request interrupted by user]
  //     ▸ result/error_during_execution  terminal=aborted_streaming
  //
  //   所以那段正文**在**下一轮的上下文里,标了就是一句假话。差别在于中断是 CLI 本地能感知
  //   的事(补得了消息),而断网是连接断了(补不了)—— 后者才是 `orphaned` 的正主。
  it('★ 正吐正文时按停止 → 补齐消息随后就到,不标(真实序列,见 _interrupt-trace.mjs)', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: '我先把这几处改了:' }), idc())
    // CLI 补的那条 —— 内容和已流出的一字不差。
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: '我先把这几处改了:' }), idc())
    tab = applyEvent(tab, ev({ kind: 'notice', level: 'info', text: '已停止。' }), idc())
    const bubbles = tab.items.filter((i) => i.kind === 'assistant')
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0]).not.toHaveProperty('orphaned')
  })

  // 空壳不标:一条还没长出字就被封口的气泡,标了只是噪音。
  it('空气泡不标 orphaned', () => {
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: '  ' }), idc())
    tab = applyEvent(tab, ev({ kind: 'notice', level: 'warn', text: '断了' }), idc())
    expect(tab.items.filter((i) => i.kind === 'assistant')[0]).not.toHaveProperty('orphaned')
  })

  it('rewindPoint → attaches the uuid to the most recent user bubble lacking one', () => {
    const base = emptyTab('t')
    const tab0 = {
      ...base,
      items: [
        { id: 1, kind: 'user', text: 'first', rewindUuid: 'old' },
        { id: 2, kind: 'assistant', text: 'a' },
        { id: 3, kind: 'user', text: 'second' }
      ] as ChatItem[]
    }
    const tab1 = applyEvent(tab0, ev({ kind: 'rewindPoint', uuid: 'new-uuid' }), idc())
    expect((tab1.items[2] as { rewindUuid?: string }).rewindUuid).toBe('new-uuid') // newest user
    expect((tab1.items[0] as { rewindUuid?: string }).rewindUuid).toBe('old') // earlier one untouched
  })

  it('rewindPoint → no-op when there is no un-tagged user bubble', () => {
    const tab0 = { ...emptyTab('t'), items: [{ id: 1, kind: 'assistant', text: 'a' }] as ChatItem[] }
    expect(applyEvent(tab0, ev({ kind: 'rewindPoint', uuid: 'x' }), idc())).toBe(tab0)
  })

  it('is immutable — never mutates the input tab', () => {
    const tab0 = emptyTab('t')
    const frozenItems = tab0.items
    applyEvent(tab0, ev({ kind: 'notice', level: 'info', text: 'x' }), idc())
    expect(tab0.items).toBe(frozenItems)
    expect(tab0.items).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 重复条目探测(dev 专用)——把 React 那句没头没尾的 duplicate-key 警告翻成人话。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么值得单测:这东西自己就是排错工具,它坏了不会有任何症状 —— 只会在下一次真出问题时
// **什么都不说**,而那正是它存在的唯一场合。
describe('findDupSectionKeys', () => {
  const sec = (key: string, body: ChatItem[]) => ({ key, body })
  const note = (id: number, text = 'x'): ChatItem => ({ id, kind: 'notice', level: 'info', text })

  it('没重复时返回空串', () => {
    expect(findDupSectionKeys([sec('lead', [note(1), note(2)]), sec('u3', [note(4)])])).toBe('')
  })

  it('同一段里 id 撞了 —— 说出是哪一段、哪个 id、两条各是什么 kind', () => {
    const out = findDupSectionKeys([sec('u9', [note(1), { id: 1, kind: 'assistant', text: 'a' }])])
    expect(out).toContain('u9')
    expect(out).toContain('id=1')
    expect(out).toContain('notice')
    expect(out).toContain('assistant')
  })

  // 跨段同 id 不是 React 会报的那种(key 只在同一个父节点里比),所以这里也不能报 ——
  // 多报一条假的会把真问题淹掉。
  it('不同段里的同一个 id 不算重复', () => {
    expect(findDupSectionKeys([sec('lead', [note(1)]), sec('u2', [note(1)])])).toBe('')
  })

  it('段自己的 key 撞了也要报(React 那边报的是 `u123`,同样没有上下文)', () => {
    expect(findDupSectionKeys([sec('u5', [note(1)]), sec('u5', [note(2)])])).toContain('section key「u5」')
  })

  // 一次刷 509 条的场景真实发生过 —— 全倒出来等于把控制台再淹一遍。
  it('最多列 5 条,剩下的只报个数', () => {
    const body: ChatItem[] = []
    for (let i = 0; i < 10; i++) body.push(note(1000 + i), note(1000 + i))
    const out = findDupSectionKeys([sec('u1', body)])
    expect(out.split(';').filter((s) => s.includes('id=')).length).toBe(5)
    expect(out).toContain('另有 5 处')
  })
})

// ── 秘书历史打底:盘上的 Line[] → 桌面时间线 ──────────────────────────────────────
//
// 用户报的是「秘书会话过一段时间打开发现历史为空,但 PWA 上看得到」—— 桌面这半边从来没读过
// 权威日志。这一组盯的是那次搬运:每种行都要落到对得上的条目,以及三件**故意丢掉**的东西
// (它们重建不出来,拿半份数据拼一个看着像真的的更糟)。
describe('linesToChatItems(秘书历史打底)', () => {
  const idc = (): { current: number } => ({ current: 0 })

  it('每种行都落到对得上的条目上', () => {
    const items = linesToChatItems(
      [
        { who: 'me', text: '在吗' },
        { who: 'her', text: '在' },
        { who: 'think', text: '想了想' },
        { who: 'todos', todos: [{ text: '甲', status: 'in_progress' }], text: '' },
        { who: 'result', text: '这轮完了', ok: false },
        { who: 'note', text: '一行状态' },
        { who: 'meta', text: '换了模型' }
      ],
      idc()
    )
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'thinking', 'todos', 'result', 'notice', 'summary'])
    // id 由共享计数器发,不能有重号(重号 = React 里两行抢同一个 key)。
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length)
    const todos = items[3] as Extract<(typeof items)[number], { kind: 'todos' }>
    expect(todos.todos).toEqual([{ content: '甲', status: 'in_progress' }])
    expect(items[4]).toMatchObject({ ok: false, summary: '这轮完了' })
  })

  it('工具卡:一律 done(那些"还在跑"的卡属于上一次运行,进程都换了)', () => {
    const [it0] = linesToChatItems(
      [{ who: 'tool', text: '', tool: { id: 'tu1', name: 'Bash', label: '跑命令', command: 'ls -la', output: 'a\nb', running: true } }],
      idc()
    )
    expect(it0).toMatchObject({ kind: 'tool', toolUseId: 'tu1', tool: 'Bash', label: '跑命令', done: true, argSummary: 'ls -la', output: 'a\nb' })
  })

  it('Read 的文件行 → fileRef(那一行在桌面上是可点开的链接)', () => {
    const [it0] = linesToChatItems(
      [{ who: 'tool', text: '', tool: { id: 'tu2', name: 'Read', label: '读文件', files: [{ path: '/a/b.ts', startLine: 12, endLine: 40 }] } }],
      idc()
    )
    expect(it0).toMatchObject({ fileRef: { filePath: '/a/b.ts', startLine: 12, endLine: 40 } })
  })

  it('图只有 content-id,但 imageSrc 恰好只认 id ⇒ 缩略图照常能开', () => {
    const [it0] = linesToChatItems([{ who: 'me', text: '看这个', images: ['abc.png'] }], idc())
    const u = it0 as Extract<typeof it0, { kind: 'user' }>
    expect(imageSrc(u.imageData![0])).toBe('selena-img://i/abc.png')
  })

  it('认不出的 todo 状态退回 pending,而不是把一个野值塞进联合类型里', () => {
    const [it0] = linesToChatItems([{ who: 'todos', text: '', todos: [{ text: '甲', status: '乱写的' }] }], idc())
    expect(it0).toMatchObject({ todos: [{ content: '甲', status: 'pending' }] })
  })

  it('没有 tool 正主的工具行整行不要(它的 text 恒为空,留下就是个哑节点)', () => {
    expect(linesToChatItems([{ who: 'tool', text: '' }], idc())).toEqual([])
  })

  // ★★ 分隔线按 `boundary` 字段认,**不按 text 认**:文案改一个字,所有已落盘的历史里那条
  //    线就悄悄退化成一行普通状态字(而且是"本轮:新会话"这种读不通的样子),不会有人报错。
  it('★★ 带 boundary 的 meta 行是分隔线,不带的还是小结', () => {
    expect(linesToChatItems([{ who: 'meta', text: '新会话', boundary: 'new' }], idc())[0]).toMatchObject({
      kind: 'boundary',
      mode: 'new'
    })
    expect(linesToChatItems([{ who: 'meta', text: '这一轮改了三个文件' }], idc())[0]).toMatchObject({
      kind: 'summary',
      text: '这一轮改了三个文件'
    })
  })
})

// ── 通知那一行的 class:两个正交的轴都要落上去 ──────────────────────────────────
//
// 样式那头(styles.css 的 `.tl--notice.is-guard` 那段)按这两个 class 分别画"轻重"和"类别"。
// 少落一个的下场不是报错,是**一条金点静悄悄变回灰点** —— 没有任何测试会红,只有人在截图里
// 看出来(2026-09-17 那次就是这么被发现的)。
describe('tlClassFor · 通知', () => {
  const note = (over: Partial<Extract<ChatItem, { kind: 'notice' }>>): ChatItem =>
    ({ id: 1, kind: 'notice', level: 'info', text: 'x', ...over }) as ChatItem

  it('什么都不标 = 默认档(落盘的老历史全在这儿)', () => {
    expect(tlClassFor(note({}))).toBe('tl--notice')
  })

  it('两个轴各自落一个 class', () => {
    expect(tlClassFor(note({ noticeKind: 'progress' }))).toBe('tl--notice is-progress')
    expect(tlClassFor(note({ noticeKind: 'guard' }))).toBe('tl--notice is-guard')
    expect(tlClassFor(note({ level: 'warn' }))).toBe('tl--notice is-warn')
  })

  // ★ 正交:同步失败是 guard + error。两个 class 必须**同时**在 —— 卡片形状认 is-guard,
  //   描边和轨上那颗点认 is-err。只落一个就会出现"失败被画成金色的正常事件"。
  it('★ guard + error 两个 class 同时落上', () => {
    expect(tlClassFor(note({ noticeKind: 'guard', level: 'error' }))).toBe('tl--notice is-err is-guard')
  })
})

// ── 约定:`endedByCompact` 的另一头必须真的有人读 ────────────────────────────────
//
// 上面那些用例只证明了标**打得对**,证不了有人**照着做** —— 而这个标的全部用处就在 App.tsx
// 那一句 `continue` 上(跳过横幅 + 跳过「任务完成」)。删掉它,上面 52 条照样全绿,而每次整理
// 记忆又会弹一条假通知,没人看得出来。所以这条是源码文本测试,和 notify.test.ts 的
// 「别处不许 new Notification」同一个范式(项目没有 eslint)。
describe('约定', () => {
  it('App.tsx 的轮结束那段真的读了 endedByCompact', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const src = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8')
    expect(src, 'App.tsx 里那句 `if (t.endedByCompact) continue` 没了 —— 整理记忆又会报「任务完成」').toMatch(
      /endedByCompact\)\s*continue/
    )
  })
})

// 会话级「全放行」:主进程广播 session-allow-all,渲染层只把它记在 tab 上(画摩托 / 开关),绝不落盘。
describe('session-allow-all 事件', () => {
  it('打开 / 关掉落到 tab.allowAll;状态没变返回同一个对象(不白白重渲)', () => {
    const t0 = emptyTab('t', '')
    const on = applyEvent(t0, { kind: 'session-allow-all', runId: 't', on: true }, idc())
    expect(on.allowAll).toBe(true)
    expect(applyEvent(on, { kind: 'session-allow-all', runId: 't', on: true }, idc())).toBe(on)
    expect(applyEvent(on, { kind: 'session-allow-all', runId: 't', on: false }, idc()).allowAll).toBe(false)
    expect(applyEvent(t0, { kind: 'session-allow-all', runId: 't', on: false }, idc())).toBe(t0)
  })

  it('不进时间线、也不落盘(重启清零,D4)', () => {
    const t0 = emptyTab('t', '')
    const on = applyEvent(t0, { kind: 'session-allow-all', runId: 't', on: true }, idc())
    // 除了 allowAll 这一个字段,tab 上什么都没动(时间线留痕靠主进程另发的那条 notice)
    expect({ ...on, allowAll: undefined }).toEqual({ ...t0, allowAll: undefined })
    expect(JSON.stringify(toPersistedTab(on))).not.toContain('allowAll')
  })
})

// ── 时间线条目的时刻(2026-12-09:聊天里提问 / 回复挂时间)─────────────────────────────
describe('条目时刻 at / endAt', () => {
  const ev = (o: Record<string, unknown>): AgentEvent => ({ runId: 'r', ...o }) as unknown as AgentEvent

  it('事件带 ts ⇒ 新建的条目抄上它;后续 delta 不改开头那一刻', () => {
    const id = idc()
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'user', text: '问', ts: 1000 }), id)
    tab = applyEvent(tab, ev({ kind: 'tool', status: 'start', toolUseId: 'a', tool: 'Grep', label: '搜索', ts: 2000 }), id)
    tab = applyEvent(tab, ev({ kind: 'assistant-delta', text: '答', ts: 3000 }), id)
    tab = applyEvent(tab, ev({ kind: 'assistant-delta', text: '完', ts: 4000 }), id)
    expect(tab.items.map((it) => [it.kind, it.at])).toEqual([
      ['user', 1000],
      ['tool', 2000],
      ['assistant', 3000]
    ])
  })

  it('assistant-text 封口 ⇒ 盖 endAt(说完的时刻),at 仍是开始出字那一刻', () => {
    const id = idc()
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-delta', text: '答', ts: 3000 }), id)
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: '答完', ts: 9000 }), id)
    const a = tab.items[0]
    expect(a.kind === 'assistant' && [a.at, a.endAt, a.streaming]).toEqual([3000, 9000, false])
  })

  it('没有流式、直接来权威版本 ⇒ at 和 endAt 都是这一刻', () => {
    const tab = applyEvent(emptyTab('t'), ev({ kind: 'assistant-text', text: '一句', ts: 5000 }), idc())
    const a = tab.items[0]
    expect(a.kind === 'assistant' && [a.at, a.endAt]).toEqual([5000, 5000])
  })

  it('事件不带 ts(老节点 / 直接 reduce 的路)⇒ 不凭空造一个时刻', () => {
    const id = idc()
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'user', text: '问' }), id)
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: '答' }), id)
    expect(tab.items.every((it) => it.at === undefined)).toBe(true)
    const a = tab.items[1]
    expect(a.kind === 'assistant' && a.endAt).toBeUndefined()
  })

  it('已经有 at 的(乐观画的提问气泡)不被后来的事件覆盖', () => {
    const id = idc()
    const t0 = { ...emptyTab('t'), items: [{ id: id.current++, kind: 'user', text: '问', echoId: 'e1', at: 111 } as ChatItem] }
    const tab = applyEvent(t0, ev({ kind: 'user', text: '问', echoId: 'e1', ts: 999 }), id)
    expect(tab.items.map((it) => it.at)).toEqual([111])
  })

  it('存盘 → 读盘原样保留 at / endAt', () => {
    const id = idc()
    let tab = applyEvent(emptyTab('t'), ev({ kind: 'user', text: '问', ts: 1000 }), id)
    tab = applyEvent(tab, ev({ kind: 'assistant-text', text: '答', ts: 2000 }), id)
    const back = tabFromPersisted(roundTrip(tab))
    expect(back.items.map((it) => [it.at, it.kind === 'assistant' ? it.endAt : null])).toEqual([
      [1000, null],
      [2000, 2000]
    ])
  })

  it('历史回放:TranscriptItem.at 抄过来,正文同时当 endAt', () => {
    const items = transcriptToChatItems(
      [
        { kind: 'user', text: '问', at: 1000 },
        { kind: 'assistant', text: '答', at: 2000 },
        { kind: 'thinking', text: '想' }
      ],
      idc()
    )
    expect(items.map((it) => [it.kind, it.at, it.kind === 'assistant' ? it.endAt : null])).toEqual([
      ['user', 1000, null],
      ['assistant', 2000, 2000],
      ['thinking', undefined, null]
    ])
  })
})

// 2026-12-10:没窗口时手机新开、已经跑过的那段 —— 开窗认领时 sessionId 要一起落进 tab,
// 不然桌面上再说一句是一段空会话(main 那半见 phone-tabs.ts 的 noteRemoteTabMeta)。
describe('tabFromStub —— 手机新开的存根落成 tab', () => {
  it('★★ 存根带着 sessionId ⇒ 落进 tab(下一轮靠它 resume)', () => {
    const t = tabFromStub({ id: 'tab-r-1', projectId: 'p', createdAt: '2026-12-10T00:00:00.000Z', sessionId: 's-1' })
    expect(t).toMatchObject({ id: 'tab-r-1', projectId: 'p', createdAt: '2026-12-10T00:00:00.000Z', sessionId: 's-1' })
  })

  it('没带(有窗口那条路 / 还一句没跑过)⇒ 和 emptyTab 出厂一样', () => {
    const t = tabFromStub({ id: 'tab-r-2', projectId: 'p', createdAt: '2026-12-10T00:00:00.000Z' })
    expect(t).toEqual(emptyTab('tab-r-2', 'p', '2026-12-10T00:00:00.000Z'))
    expect(t.sessionId).toBeNull()
  })
})

// 跨重启补回来的那批(main 的 tab-journal.ts):盘上**不存 delta**,死在半路的那一路末尾补一条
// busy:false。这里钉的是「这样一串喂进同一个 reducer,画得出来、而且不会挂着转圈」。
describe('跨重启补齐的那批落在认领来的存根上', () => {
  it('★ 没有 delta 也画得出问答;补的那条 busy:false 把转圈、工具卡、思考节点都收掉', () => {
    const id = { current: 1 }
    const events = [
      { kind: 'busy', runId: 'tab-r-1', busy: true },
      { kind: 'user', runId: 'tab-r-1', text: '手机上问的' },
      { kind: 'thinking-start', runId: 'tab-r-1' },
      { kind: 'assistant-text', runId: 'tab-r-1', text: '她答的' },
      { kind: 'tool', runId: 'tab-r-1', status: 'start', toolUseId: 'u1', tool: 'Bash', label: '运行命令…', detail: 'ls' },
      // ← 进程死在这儿:没有 tool end、没有 busy:false。下面这条是 tab-journal 读回来时补的。
      { kind: 'busy', runId: 'tab-r-1', busy: false }
    ] as unknown as AgentEvent[]
    const tab = events.reduce((t, e) => applyEvent(t, e, id), tabFromStub({ id: 'tab-r-1', projectId: 'p', createdAt: '2026-12-10T00:00:00.000Z' }))
    expect(tab.running).toBe(false)
    expect(tab.items.filter((it) => it.kind === 'user' || it.kind === 'assistant').map((it) => ('text' in it ? it.text : ''))).toEqual(['手机上问的', '她答的'])
    expect(tab.items.some((it) => (it.kind === 'assistant' || it.kind === 'thinking') && it.streaming)).toBe(false)
    const tools = tab.items.filter((it) => it.kind === 'tool')
    expect(tools).toHaveLength(1) // 对照:不是「一张工具卡都没有」所以 every 恒真
    expect(tab.items.filter((it) => it.kind === 'tool').every((it) => it.kind === 'tool' && it.done)).toBe(true)
  })
})

// 开窗 hydrate:手机在没窗口那段时间攒下的档位 + 换上的会话 id,盖到刚载入的 tabs[] 上。
describe('applyPhonePatches —— 开窗认领没窗口时的改动', () => {
  const base = (id: string, over: Partial<PersistedTab> = {}): PersistedTab =>
    ({ id, title: null, projectId: 'p', model: '', effort: 'high', mode: 'edit', sessionId: null, ...over }) as PersistedTab

  it('★★ 会话 id 落进对应那条(桌面建的空 tab,关窗后手机上说过话)', () => {
    const got = applyPhonePatches([base('t1'), base('t2', { sessionId: 's-old' })], [], [{ id: 't2', sessionId: 's-new' }])
    expect(got.map((t) => t.sessionId)).toEqual([null, 's-new'])
  })

  it('档位只盖带了的字段;档位和会话 id 同一条也都盖上', () => {
    const got = applyPhonePatches([base('t1', { model: 'm0' })], [{ id: 't1', effort: 'low' }], [{ id: 't1', sessionId: 's-1' }])
    expect(got[0]).toMatchObject({ model: 'm0', effort: 'low', mode: 'edit', sessionId: 's-1' })
  })

  it('不认识的 id 静默丢;什么都没攒 ⇒ 原样返回同一个数组', () => {
    const tabs = [base('t1')]
    expect(applyPhonePatches(tabs, [{ id: 'gone', model: 'x' }], [{ id: 'gone', sessionId: 's' }])).toEqual(tabs)
    expect(applyPhonePatches(tabs, [], [])).toBe(tabs)
  })

  it('★★ 没窗口时生成的标题也盖上;只带标题的那条不动 sessionId', () => {
    const got = applyPhonePatches([base('t1', { sessionId: 's-1' })], [], [{ id: 't1', title: '智能标题' }])
    expect(got[0]).toMatchObject({ title: '智能标题', sessionId: 's-1' })
  })

  it('★ 也能盖在存根落成的 Tab 上(手机新开、没窗口时改过档位的那段)', () => {
    const got = applyPhonePatches([tabFromStub({ id: 'tab-r-1', projectId: 'p' })], [{ id: 'tab-r-1', model: 'opus' }], [])
    expect(got[0]).toMatchObject({ id: 'tab-r-1', model: 'opus' })
  })
})

describe('tabFromStub 带标题', () => {
  it('存根上的标题落进 tab', () => {
    expect(tabFromStub({ id: 'tab-r-3', projectId: 'p', title: '查日志' }).title).toBe('查日志')
  })
})

// 聊天记录和 state 分家(2026-12-15,切 tab 卡顿):每切一次 tab 都存一次,以前每次都把全部 tab
// 的日志整份过 IPC。现在 state 只带元数据,store.save 的第二个参数只带 items 换过引用的 tab 的日志
// —— 漏带一次就是那段对话的新内容永远落不了盘。
describe('dirtyTabLogs —— 只带 items 换过引用的 tab 的日志', () => {
  const mk = (id: string, text: string): Tab => ({ ...emptyTab(id), items: [{ id: 1, kind: 'user', text }] })
  const ids = (d: { id: string }[]): string[] => d.map((x) => x.id)

  it('第一次全带;什么都没变就全不带;换了 items 的那条才带,且带的是新内容', () => {
    const sent = new Map<string, Tab['items']>()
    const a = mk('a', 'A1')
    const b = mk('b', 'B1')
    expect(ids(dirtyTabLogs([a, b], sent))).toEqual(['a', 'b'])
    expect(dirtyTabLogs([a, b], sent)).toEqual([])
    const b2 = { ...b, title: '只改标题' } // 换了 tab 对象,items 没换
    expect(dirtyTabLogs([a, b2], sent)).toEqual([])
    const b3 = { ...b2, items: [...b2.items, { id: 2, kind: 'assistant' as const, text: 'B2' }] }
    const out = dirtyTabLogs([a, b3], sent)
    expect(ids(out)).toEqual(['b'])
    expect(out[0]!.log).toHaveLength(2)
  })

  it('带出去的是 sealLog 过的:streaming / 心跳 / hostRun / 图片 base64 都不上盘', () => {
    const t: Tab = {
      ...emptyTab('a'),
      items: [
        { id: 1, kind: 'user', text: '图', imageData: [{ mediaType: 'image/png', dataBase64: 'AAAA', id: 'sha' }] },
        { id: 2, kind: 'assistant', text: '半句', streaming: true },
        { id: 3, kind: 'tool', toolUseId: 'u', tool: 'Bash', label: 'x', done: false, heartbeat: 3 } as unknown as ChatItem
      ]
    }
    const log = JSON.stringify(dirtyTabLogs([t], new Map())[0]!.log)
    expect(log).not.toContain('AAAA')
    expect(log).not.toContain('"streaming":true')
    expect(log).not.toContain('heartbeat')
  })

  it('toPersistedTab 不再带 log(state 那份只剩元数据)', () => {
    expect('log' in toPersistedTab(mk('a', 'x'))).toBe(false)
  })

  // 类型闸:上面的判据成立的前提是 items 只换引用、不原地改。这几行靠 `@ts-expect-error` 钉住 ——
  // 哪天有人把 Tab.items 的 readonly 摘了,这里的指令就成了「多余的」,typecheck 当场变红。
  // ⚠️ 只挡得住经由 `tab.items` 的直接写;先赋给一个 `ChatItem` 变量再改字段,TS 的 readonly
  //    不参与可赋值性检查,挡不住 —— 那一类靠 reducer 的写法(先 slice/map 再换)。
  it('Tab.items 原地改不过编译:push / splice / 下标赋值 / 改条目字段', () => {
    const t = mk('a', 'x')
    const attempts = [
      // @ts-expect-error —— 原地 push 不换引用,dirtyTabLogs 看不出变化
      () => t.items.push({ id: 2, kind: 'user', text: 'y' }),
      // @ts-expect-error —— 同上
      () => t.items.splice(0, 1),
      // @ts-expect-error —— 同上
      () => { t.items[0] = { id: 3, kind: 'user', text: 'z' } },
      // @ts-expect-error —— 改条目字段同样不换数组引用
      () => { t.items[0].id = 9 }
    ]
    expect(attempts).toHaveLength(4) // 不执行:只要它们过不了编译
  })

  it('关掉的 tab 从表里清掉(不攥着它的整段聊天);同 id 再出现时重新全带', () => {
    const sent = new Map<string, Tab['items']>()
    const a = mk('a', 'A')
    const b = mk('b', 'B')
    dirtyTabLogs([a, b], sent)
    dirtyTabLogs([a], sent)
    expect([...sent.keys()]).toEqual(['a'])
    expect(ids(dirtyTabLogs([a, b], sent))).toEqual(['b'])
  })
})

// hydrate 时拿盘上那份预填 sent:**再存一遍和盘上逐字节一样**的 tab 才算已发,第一次保存不重发
// (他机器上 71 个 tab、15MB,否则重启后第一次保存就是整份)。判错往"不一样"那边是多写一次;
// 判错往"一样"那边是盘上那份永远不被纠正 —— 后者才是要钉死的。
describe('restoreRewritesLog —— 预填 sent 的那道判据', () => {
  const sealed = (raw: unknown[]): string =>
    JSON.stringify(dirtyTabLogs([tabFromPersisted({ id: 't', title: '', log: raw } as LoadedTab)], new Map())[0]!.log)

  it('★ 判"不会变"的,读回来再封一遍和盘上逐字节一样(这是预填的前提)', () => {
    const raw: unknown[] = [
      { id: 1, kind: 'user', text: '问', at: 1, imageData: [{ mediaType: 'image/png', id: 'sha' }] },
      { id: 2, kind: 'assistant', text: '答', at: 2, endAt: 3 },
      { id: 3, kind: 'tool', toolUseId: 'u', tool: 'Read', label: '读', done: true, output: 'x' }
    ]
    expect(restoreRewritesLog(raw)).toBe(false)
    expect(sealed(raw)).toBe(JSON.stringify(raw))
  })

  it('★ 有没 done 的工具卡 ⇒ 会变(读回来封成 done,手机读盘才不会一直转圈)', () => {
    const raw: unknown[] = [{ id: 1, kind: 'tool', toolUseId: 'u', tool: 'Bash', label: 'run', done: false }]
    expect(restoreRewritesLog(raw)).toBe(true)
    expect(sealed(raw)).not.toBe(JSON.stringify(raw))
    // done 缺席也算没 done(chat-lines 按 done!==true 画"在跑")
    expect(restoreRewritesLog([{ id: 1, kind: 'tool', toolUseId: 'u', tool: 'Bash', label: 'run' }])).toBe(true)
  })

  it('有过不了形状检查的条目 ⇒ 会变(读回来被丢掉)', () => {
    for (const bad of [null, 'str', { kind: 'user', text: '没 id' }, { id: '1', kind: 'user' }, { id: 1 }]) {
      const raw: unknown[] = [{ id: 1, kind: 'user', text: 'ok' }, bad]
      expect(restoreRewritesLog(raw), JSON.stringify(bad)).toBe(true)
      expect(sealed(raw)).not.toBe(JSON.stringify(raw))
    }
  })

  it('空日志 ⇒ 不会变', () => {
    expect(restoreRewritesLog([])).toBe(false)
  })

  it('预填之后:没变的 tab 第一次保存不带,带 done:false 的那个照带', () => {
    const disk = [
      { id: 'a', title: 'a', log: [{ id: 1, kind: 'user', text: '旧' }] },
      { id: 'b', title: 'b', log: [{ id: 1, kind: 'tool', toolUseId: 'u', tool: 'Bash', label: 'run', done: false }] }
    ] as LoadedTab[]
    const tabs = disk.map(tabFromPersisted)
    const sent = new Map<string, Tab['items']>()
    disk.forEach((d, i) => {
      if (!restoreRewritesLog(d.log)) sent.set(d.id, tabs[i]!.items)
    })
    const out = dirtyTabLogs(tabs, sent)
    expect(out.map((x) => x.id)).toEqual(['b'])
    expect(out[0]!.log[0]).toMatchObject({ done: true })
  })
})
