// resume 之后步骤清单变成「任务 1 / 任务 2 / 任务 3」(用户 2026-11-11 截图)。
//
// 根因:CLI 的任务表跨 resume 活着,我们实时那份累加器是新会话对象里的空数组,恢复后第一条
// TaskUpdate {taskId:'1'} 找不到人,foldTaskUse 只能合成占位。修法是建会话时用 transcript 垫底。
//
// 钉三层:① replayTaskState 回放(含子代理、挂账两条边界);② resumedTasks 读盘的退路;
// ③ 三处建会话的地方真的拿它垫底(源码层 —— 真 resume 要起 CLI,单测够不着)。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { foldTaskResult, foldTaskUse, taskAccumToTodos, type TaskFoldState } from './agent-translate'
import { replayTaskState } from './transcript-parse'
import { resumedTasks } from './resume-tasks'
import { transcriptDirFor } from './transcript-dir'

const L = (o: unknown): string => JSON.stringify(o)
const create = (id: string, subject: string, extra: Record<string, unknown> = {}): string =>
  L({ type: 'assistant', ...extra, message: { content: [{ type: 'tool_use', id, name: 'TaskCreate', input: { subject, description: 'd', activeForm: `${subject}中` } }] } })
const created = (toolUseId: string, n: number, extra: Record<string, unknown> = {}): string =>
  L({ type: 'user', ...extra, message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: `Task #${n} created successfully: x` }] } })
const update = (id: string, taskId: string, status: string): string =>
  L({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'TaskUpdate', input: { taskId, status } }] } })

/** 本会话那份 jsonl 的形状:三条 create,第一条 update 正好死在中途(没有结果行也无所谓)。 */
const BEFORE_CRASH = [
  create('c1', 'quit-guard 改成 ⌘Q 每次都问'),
  created('c1', 1),
  create('c2', '更新单测'),
  created('c2', 2),
  create('c3', '跑测试'),
  created('c3', 3),
  update('u1', '1', 'in_progress')
].join('\n')

describe('replayTaskState —— 从 JSONL 回放步骤清单', () => {
  it('★ create 的标题、activeForm、#N id 和最后的状态都回来了', () => {
    const s = replayTaskState(BEFORE_CRASH)
    expect(s.tasks.map((t) => [t.id, t.content, t.status])).toEqual([
      ['1', 'quit-guard 改成 ⌘Q 每次都问', 'in_progress'],
      ['2', '更新单测', 'pending'],
      ['3', '跑测试', 'pending']
    ])
    expect(s.tasks[0].activeForm).toBe('quit-guard 改成 ⌘Q 每次都问中')
  })

  it('子代理(isSidechain)的任务工具不进主线清单', () => {
    const raw = [BEFORE_CRASH, create('s1', '子代理自己的', { isSidechain: true }), created('s1', 9, { isSidechain: true })].join('\n')
    expect(replayTaskState(raw).tasks.map((t) => t.content)).not.toContain('子代理自己的')
  })

  it('结果没落盘的 create(进程死在那一刻)不带进新会话', () => {
    const s = replayTaskState([BEFORE_CRASH, create('c4', '没等到结果')].join('\n'))
    expect(s.tasks).toHaveLength(3)
    expect(s.pendingCreates.size).toBe(0)
  })

  it('坏行、空行、无关行一律跳过,不抛', () => {
    const raw = ['{bad json', '', L({ type: 'assistant', message: { content: 'Task 纯文本' } }), BEFORE_CRASH].join('\n')
    expect(replayTaskState(raw).tasks).toHaveLength(3)
  })
})

describe('★ 垫底之后,恢复后的 TaskUpdate 落在真标题上(对照组:不垫底就是「任务 N」)', () => {
  const resumeThenUpdate = (seed: TaskFoldState['tasks']): string[] => {
    const st: TaskFoldState = { tasks: seed, pendingCreates: new Map() }
    foldTaskUse(st, 'r1', 'TaskUpdate', { taskId: '1', status: 'completed' })
    foldTaskUse(st, 'r2', 'TaskUpdate', { taskId: '2', status: 'completed' })
    return taskAccumToTodos(st.tasks).map((t) => t.content)
  }
  it('不垫底(修之前)', () => {
    expect(resumeThenUpdate([])).toEqual(['任务 1', '任务 2'])
  })
  it('垫底(修之后)', () => {
    expect(resumeThenUpdate(replayTaskState(BEFORE_CRASH).tasks)).toEqual(['quit-guard 改成 ⌘Q 每次都问', '更新单测', '跑测试'])
  })
})

describe('★ 一段会话里有多张清单', () => {
  it('同一会话第二批:编号接着往上(#4、#5),两批各自落在自己的标题上', () => {
    const raw = [
      BEFORE_CRASH,
      update('u2', '2', 'completed'),
      update('u3', '3', 'completed'),
      update('u4', '1', 'completed'),
      create('c4', '第二批 A'),
      created('c4', 4),
      create('c5', '第二批 B'),
      created('c5', 5),
      update('u5', '5', 'in_progress')
    ].join('\n')
    const s = replayTaskState(raw)
    expect(s.tasks.map((t) => [t.id, t.content, t.status])).toEqual([
      ['1', 'quit-guard 改成 ⌘Q 每次都问', 'completed'],
      ['2', '更新单测', 'completed'],
      ['3', '跑测试', 'completed'],
      ['4', '第二批 A', 'pending'],
      ['5', '第二批 B', 'in_progress']
    ])
  })

  it('分叉出来的会话:抄过来的历史(forkedFrom)不垫底 —— CLI 那边是新表,编号从 #1 重来', () => {
    const forked = (line: string): string => L({ ...JSON.parse(line), forkedFrom: { sessionId: 'old', messageUuid: 'x' } })
    const raw = [...BEFORE_CRASH.split('\n').map(forked), create('n1', '分叉后的新任务'), created('n1', 1), update('n2', '1', 'in_progress')].join('\n')
    expect(replayTaskState(raw).tasks.map((t) => [t.id, t.content, t.status])).toEqual([['1', '分叉后的新任务', 'in_progress']])
    // 分叉后还没建过任务:撞号兜底救不到这一种(没有新的 create),只能靠跳过 forkedFrom
    expect(replayTaskState(BEFORE_CRASH.split('\n').map(forked).join('\n')).tasks).toEqual([])
  })

  it('兜底:新建的任务撞上已有编号 ⇒ 换了新表,旧条目整张清掉,之后的更新不会落到旧任务上', () => {
    const st: TaskFoldState = { tasks: replayTaskState(BEFORE_CRASH).tasks, pendingCreates: new Map() }
    foldTaskUse(st, 'n1', 'TaskCreate', { subject: '新表的第一条' })
    foldTaskResult(st, 'n1', 'Task #1 created successfully: 新表的第一条')
    foldTaskUse(st, 'n2', 'TaskUpdate', { taskId: '1', status: 'completed' })
    expect(st.tasks.map((t) => [t.id, t.content, t.status])).toEqual([['1', '新表的第一条', 'completed']])
  })

  it('不撞号就不清(同一张表里正常往上编)', () => {
    const st: TaskFoldState = { tasks: replayTaskState(BEFORE_CRASH).tasks, pendingCreates: new Map() }
    foldTaskUse(st, 'n4', 'TaskCreate', { subject: '第四条' })
    foldTaskResult(st, 'n4', 'Task #4 created successfully: 第四条')
    expect(st.tasks.map((t) => t.id)).toEqual(['1', '2', '3', '4'])
  })
})

describe('resumedTasks —— 读盘', () => {
  let home: string
  let prev: string | undefined
  const cwd = '/work/proj'
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'resume-tasks-'))
    prev = process.env['CLAUDE_CONFIG_DIR']
    process.env['CLAUDE_CONFIG_DIR'] = home
    mkdirSync(transcriptDirFor(cwd), { recursive: true })
    writeFileSync(join(transcriptDirFor(cwd), 'sess-1.jsonl'), BEFORE_CRASH)
  })
  afterEach(() => {
    if (prev === undefined) delete process.env['CLAUDE_CONFIG_DIR']
    else process.env['CLAUDE_CONFIG_DIR'] = prev
    rmSync(home, { recursive: true, force: true })
  })

  it('按 cwd 的会话目录找到那份 jsonl 并回放', () => {
    expect(resumedTasks(cwd, 'sess-1').map((t) => t.content)).toEqual(['quit-guard 改成 ⌘Q 每次都问', '更新单测', '跑测试'])
  })

  it.each([
    ['没有 resume(新会话)', undefined],
    ['文件不在', 'nope'],
    ['id 带路径穿越', '../sess-1'],
    ['id 是 ..', '..']
  ])('%s ⇒ 空数组,不抛', (_n, id) => {
    expect(resumedTasks(cwd, id)).toEqual([])
  })
})

describe('三处建会话的地方都拿它垫底', () => {
  it.each([
    ['agent.ts', './agent.ts', 'resumedTasks(cwd, resume)'],
    ['headless-query-driver.ts', './harness/node/headless-query-driver.ts', 'resumedTasks(cwd, resume)'],
    ['butler-session.ts', './butler-session.ts', 'resumedTasks(config.cwd, config.resume)']
  ])('%s', (_n, rel, call) => {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    expect(src).toContain(`const tasks: TaskAccum[] = ${call}`)
    expect(src, '不该还留着一个空数组初值').not.toMatch(/const tasks: TaskAccum\[\] = \[\]/)
  })
})
