import { describe, it, expect } from 'vitest'
import { parseTranscript } from './transcript-parse'

const line = (o: unknown): string => JSON.stringify(o)

describe('parseTranscript — Q1 task family (TaskCreate/TaskUpdate/TaskList)', () => {
  // ★ 会话「磁盘问题」2026-10-14 复现的 bug:这条历史重建路径只认 TodoWrite,TaskCreate/
  //   TaskUpdate/TaskList(当前 SDK 用的那一族)全部掉进通用分支,渲成一张张扁平工具卡,
  //   而不是和实时会话一样折叠成一块清单面板。
  it('TaskCreate → tool_result(assign #id)→ TaskUpdate 折叠成一块清单,不是三张工具卡', () => {
    const raw = [
      line({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tc1', name: 'TaskCreate', input: { subject: '审查改动文件' } }] }
      }),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'Created task #8' }] } }),
      line({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tu1', name: 'TaskUpdate', input: { taskId: '8', status: 'completed' } }] }
      })
    ].join('\n')

    const items = parseTranscript(raw)
    expect(items).toEqual([{ kind: 'todos', todos: [{ content: '审查改动文件', status: 'completed', activeForm: undefined }] }])
  })

  // 旧版单发 TodoWrite 的历史还得照常回放,不能因为加了 task family 就退化。
  it('TodoWrite(legacy)仍然折叠成清单', () => {
    const raw = line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'td1', name: 'TodoWrite', input: { todos: [{ content: 'x', status: 'pending' }] } }] }
    })
    expect(parseTranscript(raw)).toEqual([{ kind: 'todos', todos: [{ content: 'x', status: 'pending' }] }])
  })

  // ★ 和 agent-translate.test.ts 里那条「补占位任务」对称:重放时如果 TaskUpdate 引用的
  //   id 在这份 transcript 里没见过(文件被截断、或 id 本身就对不上),也不该整条消失。
  it('TaskUpdate 引用一个没见过的 taskId → 补一条占位任务,不丢这次更新', () => {
    const raw = line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu1', name: 'TaskUpdate', input: { taskId: '8', status: 'completed' } }] }
    })
    expect(parseTranscript(raw)).toEqual([{ kind: 'todos', todos: [{ content: '任务 8', status: 'completed', activeForm: undefined }] }])
  })

  it('连续几次 TaskUpdate 折叠进同一块清单,不堆成好几块面板', () => {
    const raw = [
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tc1', name: 'TaskCreate', input: { subject: 'A' } }] } }),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'Created task #1' }] } }),
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tc2', name: 'TaskCreate', input: { subject: 'B' } }] } }),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc2', content: 'Created task #2' }] } }),
      line({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tu1', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }] }
      })
    ].join('\n')

    const items = parseTranscript(raw)
    expect(items).toHaveLength(1)
    expect(items[0]).toEqual({
      kind: 'todos',
      todos: [
        { content: 'A', status: 'completed', activeForm: undefined },
        { content: 'B', status: 'pending', activeForm: undefined }
      ]
    })
  })

  // TaskList 是只读查询,不该在历史里冒出任何面板或工具卡。
  it('TaskList 不产生任何 item', () => {
    const raw = line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tl1', name: 'TaskList', input: {} }] } })
    expect(parseTranscript(raw)).toEqual([])
  })

  // 普通工具(非 task family)照常走原来那条通用分支,没被这次改动误伤。
  it('普通工具(Bash)照常渲成工具卡', () => {
    const raw = [
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } }),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'a.txt' }] } })
    ].join('\n')
    expect(parseTranscript(raw)).toEqual([{ kind: 'tool', toolUseId: 'b1', tool: 'Bash', argSummary: 'ls', output: 'a.txt' }])
  })
})

describe('parseTranscript — 整块只有 U+FFFD 的 text 块(见 agent-helpers 的 isBlankText)', () => {
  it('历史里那条 `{"type":"text","text":"\\ufffd"}` 不重建成气泡;正文中间的 `\\uFFFD` 原样留着', () => {
    const raw = [
      line({ type: 'assistant', message: { content: [{ type: 'text', text: '\uFFFD' }] } }),
      line({ type: 'assistant', message: { content: '\uFFFD\n' } }),
      line({ type: 'assistant', message: { content: [{ type: 'text', text: '补了测试\uFFFDcovery' }] } })
    ].join('\n')
    expect(parseTranscript(raw)).toEqual([{ kind: 'assistant', text: '补了测试\uFFFDcovery' }])
  })
})

describe('parseTranscript — 每条带上 jsonl 行的 timestamp(at)', () => {
  it('提问 / 正文 / 工具卡各自拿自己那一行的时刻;工具结果不改工具卡的时刻', () => {
    const raw = [
      line({ type: 'user', timestamp: '2026-12-09T01:15:00.000Z', message: { content: '问一句' } }),
      line({
        type: 'assistant',
        timestamp: '2026-12-09T01:15:05.000Z',
        message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] }
      }),
      line({ type: 'user', timestamp: '2026-12-09T01:16:00.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
      line({ type: 'assistant', timestamp: '2026-12-09T01:18:00.000Z', message: { content: [{ type: 'text', text: '答完了' }] } })
    ].join('\n')
    const items = parseTranscript(raw)
    expect(items.map((it) => [it.kind, it.at])).toEqual([
      ['user', Date.parse('2026-12-09T01:15:00.000Z')],
      ['tool', Date.parse('2026-12-09T01:15:05.000Z')],
      ['assistant', Date.parse('2026-12-09T01:18:00.000Z')]
    ])
  })

  it('没有 / 坏掉的 timestamp ⇒ 不带 at(不拿相邻行凑)', () => {
    const raw = [
      line({ type: 'user', message: { content: '没戳' } }),
      line({ type: 'assistant', timestamp: 'not-a-date', message: { content: [{ type: 'text', text: '坏戳' }] } })
    ].join('\n')
    expect(parseTranscript(raw).map((it) => 'at' in it)).toEqual([false, false])
  })
})

// 行形状照抄本机真实 jsonl(2026-12-10):唤醒型是带 origin 的 user 行,插队型是 queued_command attachment。
describe('parseTranscript — 后台任务回报(task-notification)', () => {
  const xml = (id: string, status = 'completed', what = `Background command "job ${id}" completed (exit code 0)`): string =>
    `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_${id}</tool-use-id>\n<status>${status}</status>\n<summary>${what}</summary>\n</task-notification>`
  const wake = (id: string, ts = '2026-12-10T01:00:00.000Z', withOrigin = true): string =>
    line({
      type: 'user',
      timestamp: ts,
      ...(withOrigin ? { origin: { kind: 'task-notification', producer: 'session-task' }, promptSource: 'system' } : {}),
      message: { role: 'user', content: xml(id) }
    })
  const mid = (id: string, ts = '2026-12-10T01:00:05.000Z'): string =>
    line({ type: 'attachment', timestamp: ts, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: xml(id), source_uuid: 'u' } })
  const useBash = (id: string): string =>
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1' } }] } })
  const resultOf = (id: string): string => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
  const say = (t: string): string => line({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } })

  it('唤醒型 ⇒ 一条 bgnote(wake),不再是一个装着 XML 的提问气泡;at 取那一行的时刻', () => {
    const items = parseTranscript([wake('b1'), say('跑完了')].join('\n'))
    expect(items.map((i) => i.kind)).toEqual(['bgnote', 'assistant'])
    const n = items[0] as Extract<(typeof items)[number], { kind: 'bgnote' }>
    expect(n.place).toBe('wake')
    expect(n.at).toBe(Date.parse('2026-12-10T01:00:00.000Z'))
    expect(n.notes).toEqual([
      expect.objectContaining({ taskId: 'b1', toolUseId: 'toolu_b1', status: 'completed', at: Date.parse('2026-12-10T01:00:00.000Z') })
    ])
  })

  it('没有 origin 的老行:正文以 <task-notification> 开头也认;数组形 content 也认', () => {
    expect(parseTranscript(wake('b1', undefined, false))[0].kind).toBe('bgnote')
    const arr = line({ type: 'user', origin: { kind: 'task-notification' }, message: { content: [{ type: 'text', text: xml('b2') }] } })
    expect(parseTranscript(arr)[0]).toMatchObject({ kind: 'bgnote', place: 'wake' })
  })

  it('解析不出任何块 ⇒ 照旧当提问(不吞内容);正文中间提到 XML 的普通提问不受影响', () => {
    const broken = line({ type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>没闭合' } })
    expect(parseTranscript(broken)).toEqual([{ kind: 'user', text: '<task-notification>没闭合' }])
    const quoting = line({ type: 'user', message: { content: `为什么会出现这个:${xml('x')}` } })
    expect(parseTranscript(quoting)[0].kind).toBe('user')
  })

  it('插队型 ⇒ bgnote(mid),落在那次工具结果之后、她下一段话之前', () => {
    const items = parseTranscript([useBash('t1'), resultOf('t1'), mid('b9'), say('继续')].join('\n'))
    expect(items.map((i) => (i.kind === 'bgnote' ? `bgnote:${i.place}` : i.kind))).toEqual(['tool', 'bgnote:mid', 'assistant'])
  })

  it('相邻同处的合并成一条(×N);中间隔了东西、或一个 wake 一个 mid,都不并', () => {
    const merged = parseTranscript([useBash('t1'), resultOf('t1'), mid('a'), mid('b'), mid('c')].join('\n'))
    expect(merged.filter((i) => i.kind === 'bgnote').map((i) => (i.kind === 'bgnote' ? i.notes.map((n) => n.taskId) : []))).toEqual([['a', 'b', 'c']])
    expect(parseTranscript([wake('a'), wake('b')].join('\n')).length).toBe(1)

    const apart = parseTranscript([mid('a'), say('嗯'), mid('b')].join('\n'))
    expect(apart.map((i) => i.kind)).toEqual(['bgnote', 'assistant', 'bgnote'])
    expect(parseTranscript([wake('a'), mid('b')].join('\n')).length).toBe(2)
  })

  it('别的 attachment(含用户插话 commandMode:prompt)和 sidechain 的都不产 bgnote', () => {
    const other = line({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: xml('p') } })
    const side = line({ type: 'attachment', isSidechain: true, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: xml('s') } })
    const env = line({ type: 'attachment', attachment: { type: 'environment' } })
    expect(parseTranscript([other, side, env].join('\n'))).toEqual([])
  })
})
