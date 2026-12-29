import { describe, expect, it } from 'vitest'
import type { AgentEvent, AgentQuestion, ModelChoice } from '../../../shared/agent'
import { activate, cmdItem, note, rig, started, tick, until } from './codex-session.testutil'
import type { SessionMcp, SessionMcpAuthorize, SessionMcpOpener } from '../session-mcp'
import type { CodexSession } from './codex-session'
import { MCP_TOOL_TIMEOUT_SEC } from './codex-mcp'
import { fileCallsOf } from './codex-translate'
import type { CodexCheckpoints, CodexSnap } from './codex-fork'
import type { CodexHookHandler, CodexSessionSecrets } from './codex-secrets'
import { createSecretVault } from '../../secret-vault'
import { CODEX_SUBAGENT_RELEASE_PROMPT, codexSubagentStopNotice } from './codex-subagents'
import type { ApprovalBroker } from '../../approval-broker'

/** 可写档的 turn/start 沙箱策略。 */
const WRITABLE = { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }

describe('codex-session:开 thread 与回合', () => {
  it('第一句:thread/start(untrusted + 只读沙箱 + developerInstructions)→ session 事件 → turn/start;turn/completed 收 busy', async () => {
    const r = rig({ config: { model: 'gpt-5' }, developerInstructions: 'SYS' })
    await started(r)
    expect(r.params('thread/start')).toEqual({ cwd: '/w', approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'read-only', model: 'gpt-5', developerInstructions: 'SYS' })
    expect(r.params('turn/start')).toEqual({ threadId: 'T1', input: [{ type: 'text', text: 'hi', text_elements: [] }], approvalPolicy: 'untrusted', approvalsReviewer: 'user', model: 'gpt-5', sandboxPolicy: WRITABLE })
    expect(r.events.slice(0, 2)).toEqual([
      { kind: 'busy', runId: 'r', busy: true },
      { kind: 'session', runId: 'r', sessionId: 'T1', procStart: true }
    ])
    expect(r.session.sessionId()).toBe('T1')
    r.c().send(note('item/agentMessage/delta', { itemId: 'm', delta: 'yo' }))
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => r.kinds().includes('busy') && r.events[r.events.length - 1]?.kind === 'busy')
    expect(r.events.slice(2)).toEqual([
      // ↩ / ✎ 的锚点 = 这一轮的 turnId(turn/start 回包时就发,挂到刚发的气泡上)
      { kind: 'rewindPoint', runId: 'r', uuid: 'U1' },
      { kind: 'assistant-delta', runId: 'r', text: 'yo' },
      { kind: 'busy', runId: 'r', busy: false, turnEnd: true }
    ])
    // 第二句:不再开 thread,也不再发 procStart 的 session
    await started(r, 'again')
    expect(r.sent('thread/start')).toHaveLength(1)
    expect(r.sent('turn/start')).toHaveLength(2)
    expect(r.events.filter((e) => e.kind === 'session')).toHaveLength(1)
  })

  it('「整理记忆」的 /compact:走 thread/compact/start,不当正文发;压完那一轮照常收 busy(0-7)', async () => {
    const r = rig({ responders: { 'thread/compact/start': () => ({}) }, config: { resume: 'OLD' } })
    r.session.send('/compact')
    await until(() => r.sent('thread/compact/start').length > 0)
    expect(r.params('thread/resume')).toMatchObject({ threadId: 'OLD' }) // 没说过话的恢复会话:先接上再压
    expect(r.params('thread/compact/start')).toEqual({ threadId: 'OLD' })
    expect(r.sent('turn/start')).toHaveLength(0)
    expect(r.events[0]).toEqual({ kind: 'busy', runId: 'r', busy: true })
    // 实测的序列(0.179.0):turn/started → contextCompaction → turn/completed
    const n = (method: string, p: Record<string, unknown>) => ({ method, params: { threadId: 'OLD', turnId: 'C1', ...p } })
    r.c().send(n('turn/started', { turn: { id: 'C1' } }))
    r.c().send(n('item/completed', { item: { type: 'contextCompaction', id: 'cc' } }))
    r.c().send(n('turn/completed', { turn: { id: 'C1', status: 'completed', error: null, items: [] } }))
    await until(() => r.events[r.events.length - 1]?.kind === 'busy')
    expect(r.kinds()).toContain('compacted')
    expect(r.events[r.events.length - 1]).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
  })

  it('/compact 失败:报错并收 busy;回合进行中点:不打断、说一声', async () => {
    const r = rig({ responders: { 'thread/compact/start': () => ({ __error: 'no' }) } })
    await started(r)
    r.session.send('/compact')
    await tick()
    expect(r.sent('thread/compact/start')).toHaveLength(0)
    expect(r.events.find((e) => e.kind === 'notice')).toMatchObject({ level: 'warn', text: expect.stringContaining('等它结束') })
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => r.events[r.events.length - 1]?.kind === 'busy')
    r.session.send('/compact')
    await until(() => r.events.some((e) => e.kind === 'notice' && e.level === 'error'))
    expect(r.events.find((e) => e.kind === 'notice' && e.level === 'error')).toMatchObject({ text: expect.stringContaining('Codex 没能整理') })
    await until(() => r.events[r.events.length - 1]?.kind === 'busy')
    expect(r.events[r.events.length - 1]).toMatchObject({ busy: false })
  })

  it('thread/start 回包和紧跟着的通知同一块到:通知不丢(引擎缓冲没认领的 thread)', async () => {
    const r = rig({ responders: { 'thread/start': () => 'hold' } })
    r.session.send('hi')
    const req = await (async () => {
      await until(() => r.sent('thread/start').length > 0)
      return r.sent('thread/start')[0] as Record<string, unknown>
    })()
    r.c().raw(JSON.stringify({ id: req['id'], result: { thread: { id: 'T1' }, model: 'm' } }) + '\n' + JSON.stringify({ method: 'warning', params: { threadId: 'T1', message: 'early' } }) + '\n')
    await until(() => r.events.some((e) => e.kind === 'notice'))
    expect(r.events.find((e) => e.kind === 'notice')).toMatchObject({ text: 'Codex:early' })
  })

  it('别的 thread 的通知不进这段会话', async () => {
    const r = rig()
    await started(r)
    r.c().send({ method: 'warning', params: { threadId: 'OTHER', message: 'x' } })
    r.c().send(note('warning', { message: 'mine' }))
    await until(() => r.events.some((e) => e.kind === 'notice'))
    expect(r.events.filter((e) => e.kind === 'notice').map((e) => (e as { text: string }).text)).toEqual(['Codex:mine'])
  })

  it('带 resume:走 thread/resume;失败时说「接不上」并收 busy', async () => {
    const ok = rig({ config: { resume: 'OLD' } })
    await started(ok)
    expect(ok.params('thread/resume')).toMatchObject({ threadId: 'OLD', cwd: '/w', approvalPolicy: 'untrusted', excludeTurns: true })
    expect(ok.sent('thread/start')).toHaveLength(0)
    expect(ok.session.sessionId()).toBe('OLD')

    const bad = rig({ config: { resume: 'GONE' }, responders: { 'thread/resume': () => ({ __error: 'no rollout found' }) } })
    bad.session.send('hi')
    await until(() => bad.events.some((e) => e.kind === 'notice'))
    await tick()
    expect(bad.events.find((e) => e.kind === 'notice')).toMatchObject({ level: 'error', text: '接不上上一段 Codex 会话:no rollout found' })
    expect(bad.events[bad.events.length - 1]).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
    expect(bad.session.resumeId?.()).toBe('GONE')
  })

  it('turn/start 出错:notice + busy:false', async () => {
    const r = rig({ responders: { 'turn/start': () => ({ __error: 'model not found' }) } })
    r.session.send('hi')
    await until(() => r.events.some((e) => e.kind === 'notice'))
    await tick()
    expect(r.events.find((e) => e.kind === 'notice')).toMatchObject({ text: 'Codex 没能开始这一轮:model not found' })
    expect(r.events[r.events.length - 1]).toMatchObject({ kind: 'busy', busy: false })
  })

  it('空输入不发', async () => {
    const r = rig()
    r.session.send('   ')
    await tick()
    expect(r.children).toHaveLength(0)
    expect(r.events).toEqual([{ kind: 'notice', runId: 'r', level: 'warn', text: '请先输入你想做的事情。' }])
  })
})

describe('codex-session:回合中', () => {
  it('回合进行中再发:turn/steer 带 expectedTurnId;turnId 还没到就先排着', async () => {
    const r = rig({ responders: { 'turn/start': () => 'hold' } })
    r.session.send('first')
    await until(() => r.sent('turn/start').length > 0)
    r.session.send('second') // turnId 还不知道
    await tick()
    expect(r.sent('turn/steer')).toHaveLength(0)
    r.c().send(note('turn/started', { turn: { id: 'U9' } }))
    await until(() => r.sent('turn/steer').length > 0)
    expect(r.params('turn/steer')).toEqual({ threadId: 'T1', input: [{ type: 'text', text: 'second', text_elements: [] }], expectedTurnId: 'U9' })
    r.session.send('third')
    await until(() => r.sent('turn/steer').length > 1)
    expect(r.params('turn/steer', 1)).toMatchObject({ expectedTurnId: 'U9' })
  })

  it('插话时回合恰好结束(turn/steer 报错):说一声让他重发,不静默吞掉', async () => {
    const r = rig({ responders: { 'turn/steer': () => ({ __error: 'no active turn' }) } })
    await started(r)
    await activate(r)
    r.session.send('late')
    await until(() => r.events.some((e) => e.kind === 'notice'))
    expect(r.events.find((e) => e.kind === 'notice')).toMatchObject({ level: 'warn', text: '这句话没能插进正在进行的这一轮:no active turn 请再发一次。' })
  })

  it('实测回归:turn/start 回包已带 turnId 但回合未激活 —— interrupt / steer 都等 turn/started 再发', async () => {
    const r = rig()
    await started(r) // turn/start 回了 U1,还没有 turn/started
    await r.session.interrupt()
    r.session.send('more')
    await tick()
    await tick()
    expect(r.sent('turn/interrupt')).toHaveLength(0)
    expect(r.sent('turn/steer')).toHaveLength(0)
    await activate(r)
    await until(() => r.sent('turn/interrupt').length > 0)
    expect(r.params('turn/interrupt')).toEqual({ threadId: 'T1', turnId: 'U1' })
    // interrupt 优先:排着的插话不再补发(这一轮要停了)
    expect(r.sent('turn/steer')).toHaveLength(0)
  })

  it('上一轮激活过,下一轮 turnId 还没到就点停:不能沿用上一轮的「已激活」把这次停丢掉', async () => {
    let hold = false
    const r = rig({ responders: { 'turn/start': () => (hold ? 'hold' : { turn: { id: 'U1' } }) } })
    await started(r)
    await activate(r, 'U1')
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => (r.events[r.events.length - 1] as { busy?: boolean }).busy === false)
    hold = true
    r.session.send('second')
    await until(() => r.sent('turn/start').length === 2)
    await r.session.interrupt()
    await activate(r, 'U2')
    await until(() => r.sent('turn/interrupt').length > 0)
    expect(r.params('turn/interrupt')).toEqual({ threadId: 'T1', turnId: 'U2' })
  })

  it('回合激活后:插话立刻发,停立刻发', async () => {
    const r = rig()
    await started(r)
    await activate(r)
    r.session.send('more')
    await until(() => r.sent('turn/steer').length > 0)
    await r.session.interrupt()
    expect(r.sent('turn/interrupt')).toHaveLength(1)
  })

  it('interrupt:有 turnId 发 turn/interrupt;turnId 没到就等到了再发', async () => {
    const r = rig({ responders: { 'turn/start': () => 'hold' } })
    r.session.send('x')
    await until(() => r.sent('turn/start').length > 0)
    await r.session.interrupt()
    expect(r.sent('turn/interrupt')).toHaveLength(0)
    r.c().send(note('turn/started', { turn: { id: 'U2' } }))
    await until(() => r.sent('turn/interrupt').length > 0)
    expect(r.params('turn/interrupt')).toEqual({ threadId: 'T1', turnId: 'U2' })
  })

  it('空闲时 interrupt 什么都不发', async () => {
    const r = rig()
    await r.session.interrupt()
    expect(r.children).toHaveLength(0)
  })
})

describe('codex-session:模式 / 模型 / 档位按回合带', () => {
  it('中途切 plan:turn/start 带 readOnly 沙箱 + collaborationMode plan;切回去带 default + 可写沙箱(覆盖是留在线程上的)', async () => {
    const r = rig({ responders: { 'model/list': () => ({ data: [], nextCursor: null }) } })
    await started(r)
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => r.events[r.events.length - 1]?.kind === 'busy')
    await r.session.setMode('plan')
    await r.session.setEffort('max', false)
    await started(r, 'p')
    expect(r.params('turn/start', 1)).toMatchObject({
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      effort: 'xhigh',
      collaborationMode: { mode: 'plan', settings: { model: 'gpt-x', reasoning_effort: 'xhigh', developer_instructions: null } }
    })
    expect(r.session.currentMode?.()).toBe('plan')
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => r.events[r.events.length - 1]?.kind === 'busy' && (r.events[r.events.length - 1] as { busy: boolean }).busy === false)
    await r.session.setMode('edit')
    await started(r, 'e')
    const p3 = r.params('turn/start', 2)
    expect(p3['collaborationMode']).toMatchObject({ mode: 'default' })
    expect(p3['sandboxPolicy']).toMatchObject({ type: 'workspaceWrite' })
    // 再下一轮:既不在 plan、上一轮也不是 plan → 不带 collaborationMode
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => (r.events[r.events.length - 1] as { busy?: boolean }).busy === false)
    await started(r, 'e2')
    expect('collaborationMode' in r.params('turn/start', 3)).toBe(false)
    expect('sandboxPolicy' in r.params('turn/start', 3)).toBe(false)
  })

  it('一开始就是 plan:thread/start 开 read-only,第一轮不再重复带沙箱', async () => {
    const r = rig({ config: { mode: 'plan' } })
    await started(r)
    expect(r.params('thread/start')['sandbox']).toBe('read-only')
    expect('sandboxPolicy' in r.params('turn/start')).toBe(false)
    expect(r.params('turn/start')['collaborationMode']).toMatchObject({ mode: 'plan' })
  })
})

describe('codex-session:审批', () => {
  it('命令:解掉外壳交给 Broker(Bash + 当前模式),allow → accept,deny → decline', async () => {
    let allow = true
    const r = rig({ decide: () => allow })
    await started(r)
    r.c().send(note('item/started', { item: cmdItem('c1', "/bin/bash -lc 'mkdir d1'") }))
    const a = await r.serverRequest(0, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c1', command: "/bin/bash -lc 'mkdir d1'", cwd: '/w' })
    expect(a['result']).toEqual({ decision: 'accept' })
    expect(r.calls[0]).toMatchObject({ tool: 'Bash', input: { command: 'mkdir d1' }, mode: 'edit' })
    allow = false
    const d = await r.serverRequest(1, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c1', command: "/bin/bash -lc 'rm -rf /'", cwd: '/w' })
    expect(d['result']).toEqual({ decision: 'decline' })
  })

  it('命令外壳解不开:按原文判(fail-closed);在别的目录跑:按 manual 判', async () => {
    const r = rig()
    await started(r)
    await r.serverRequest(0, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'x', command: "/bin/bash -lc 'a' ; rm -rf ~", cwd: '/w' })
    expect(r.calls[0]?.input['command']).toBe("/bin/bash -lc 'a' ; rm -rf ~")
    await r.serverRequest(1, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'y', command: "/bin/bash -lc 'touch a'", cwd: '/elsewhere' })
    expect(r.calls[1]).toMatchObject({ input: { command: 'touch a' }, mode: 'manual' })
  })

  it('命令请求没带 command:从 item/started 缓存里拿;两边都没有 → decline + 说明', async () => {
    const r = rig()
    await started(r)
    r.c().send(note('item/started', { item: cmdItem('c2', "/bin/zsh -lc 'ls'") }))
    await r.serverRequest(0, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c2', cwd: '/w' })
    expect(r.calls[0]?.input['command']).toBe('ls')
    const d = await r.serverRequest(1, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'nope', cwd: '/w' })
    expect(d['result']).toEqual({ decision: 'decline' })
    expect(r.calls).toHaveLength(1)
    expect(r.events.some((e) => e.kind === 'notice' && e.text.includes('没给出命令内容'))).toBe(true)
  })

  it('改文件:按缓存的条目逐文件判,一个不批整条 decline;没缓存到 → decline', async () => {
    const r = rig({ decide: (c) => c.input['file_path'] !== '/w/b' })
    await started(r)
    const item = {
      type: 'fileChange',
      id: 'f1',
      status: 'inProgress',
      changes: [
        { path: '/w/a', kind: { type: 'add' }, diff: 'A\n' },
        { path: '/w/b', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-x\n+y\n' }
      ]
    }
    r.c().send(note('item/started', { item }))
    const d = await r.serverRequest(0, 'item/fileChange/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'f1', reason: null, grantRoot: null })
    expect(d['result']).toEqual({ decision: 'decline' })
    expect(r.calls.map((c) => [c.tool, c.input['file_path']])).toEqual([
      ['Write', '/w/a'],
      ['Edit', '/w/b']
    ])
    const m = await r.serverRequest(1, 'item/fileChange/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'missing', reason: null, grantRoot: null })
    expect(m['result']).toEqual({ decision: 'decline' })
    expect(r.calls).toHaveLength(2)
  })

  it('改文件全批 → accept;grantRoot 当成往那里写一次', async () => {
    const r = rig()
    await started(r)
    r.c().send(note('item/started', { item: { type: 'fileChange', id: 'f2', status: 'inProgress', changes: [{ path: '/w/a', kind: { type: 'delete' }, diff: 'old\n' }] } }))
    const a = await r.serverRequest(0, 'item/fileChange/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'f2', reason: null, grantRoot: '/etc' })
    expect(a['result']).toEqual({ decision: 'accept' })
    expect(r.calls.map((c) => [c.tool, c.input['file_path']])).toEqual([
      ['Edit', '/w/a'],
      ['Write', '/etc']
    ])
  })

  it('改文件的条目里没有改动:不能因为「没东西可判」就批 → decline', async () => {
    const r = rig()
    await started(r)
    r.c().send(note('item/started', { item: { type: 'fileChange', id: 'f0', status: 'inProgress', changes: [] } }))
    const d = await r.serverRequest(0, 'item/fileChange/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'f0', reason: null, grantRoot: null })
    expect(d['result']).toEqual({ decision: 'decline' })
    expect(r.calls).toHaveLength(0)
  })

  it('改名:原路径和目标路径都过闸', () => {
    expect(fileCallsOf({ path: '/w/a', kind: { type: 'update', move_path: '/tmp/b' }, diff: '' }).map((c) => [c.tool, c.input['file_path']])).toEqual([
      ['Edit', '/w/a'],
      ['Write', '/tmp/b']
    ])
  })

  it('提问:有选项的映射成提问卡,自由输入也上卡(只剩「其他」栏),答案按 id 回;密文不问但说一声(0-6)', async () => {
    let asked: AgentQuestion | null = null
    const r = rig({
      answer: async (q) => {
        asked = q
        return { kind: 'answer', answers: { 'Which?': 'B', 'Free?': '随便写的' } }
      }
    })
    await started(r)
    const a = await r.serverRequest(0, 'item/tool/requestUserInput', {
      threadId: 'T1',
      turnId: 'U1',
      itemId: 'q',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        { id: 'q1', header: 'H', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
        { id: 'q2', header: 'P', question: 'Password?', isOther: false, isSecret: true, options: [{ label: 'x', description: '' }] },
        { id: 'q3', header: 'F', question: 'Free?', isOther: true, isSecret: false, options: null }
      ]
    })
    expect(a['result']).toEqual({ answers: { q1: { answers: ['B'] }, q3: { answers: ['随便写的'] } } })
    expect((asked as AgentQuestion | null)?.questions).toEqual([
      { question: 'Which?', header: 'H', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
      { question: 'Free?', header: 'F', multiSelect: false, options: [] }
    ])
    expect(r.events.filter((e) => e.kind === 'notice')).toEqual([expect.objectContaining({ level: 'warn', text: expect.stringContaining('密文(P)') })])
  })

  it('提问全是密文:不弹卡,回空答案,但有一条 warn', async () => {
    let asked = false
    const r = rig({
      answer: async () => {
        asked = true
        return { kind: 'cancel' }
      }
    })
    await started(r)
    const a = await r.serverRequest(0, 'item/tool/requestUserInput', {
      threadId: 'T1',
      turnId: 'U1',
      itemId: 'q',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [{ id: 'q2', header: '', question: 'API key?', isOther: false, isSecret: true, options: null }]
    })
    expect(a).toMatchObject({ result: { answers: {} } })
    expect(asked).toBe(false)
    expect(r.events.find((e) => e.kind === 'notice')).toMatchObject({ level: 'warn', text: expect.stringContaining('API key?') })
  })

  it('提问卡被取消:回空答案(不是报错)', async () => {
    const r = rig({ answer: async () => ({ kind: 'cancel' }) })
    await started(r)
    const a = await r.serverRequest(0, 'item/tool/requestUserInput', {
      threadId: 'T1',
      turnId: 'U1',
      itemId: 'q',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [{ id: 'q1', header: 'H', question: 'Which?', isOther: false, isSecret: false, options: [{ label: 'A', description: 'a' }] }]
    })
    expect(a).toMatchObject({ result: { answers: {} } })
    expect('error' in a).toBe(false)
  })

  it('还不支持的请求(权限提升):回错误 + 说一声;不认识的方法:-32601 + 说一声', async () => {
    const r = rig()
    await started(r)
    const p = await r.serverRequest(0, 'item/permissions/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'p' })
    expect(p['error']).toBeTruthy()
    const u = await r.serverRequest(1, 'item/brandNew/request', { threadId: 'T1' })
    expect((u['error'] as { code: number }).code).toBe(-32601)
    await until(() => r.events.filter((e) => e.kind === 'notice').length >= 2)
    expect(r.events.filter((e) => e.kind === 'notice').map((e) => (e as { text: string }).text)).toEqual([
      'Codex 请求了 Selena 还不支持的操作(item/permissions/requestApproval),已拒绝。',
      'Codex 发来了 Selena 不认识的请求(item/brandNew/request),已拒绝。可能是 Codex 升级了,Selena 还没跟上。'
    ])
    expect(r.calls).toHaveLength(0)
  })

  it('没人认领的 thread 来审批:回错误(不批)', async () => {
    const r = rig()
    await started(r)
    const x = await r.serverRequest(0, 'item/commandExecution/requestApproval', { threadId: 'NOBODY', turnId: 'U', itemId: 'c', command: 'ls' })
    expect(x['error']).toBeTruthy()
    expect(r.calls).toHaveLength(0)
  })
})

describe('codex-session:生命周期', () => {
  it('进程崩了:说一声、收 busy、isAlive=false、resumeId 是 threadId;再发不进死会话', async () => {
    const r = rig()
    await started(r)
    r.c().exit(null, 'SIGKILL')
    await until(() => r.session.isAlive?.() === false)
    expect(r.events.some((e) => e.kind === 'notice' && e.level === 'error' && e.text.includes('意外退出'))).toBe(true)
    expect(r.events[r.events.length - 1]).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
    expect(r.session.resumeId?.()).toBe('T1')
    const n = r.events.length
    r.session.send('again')
    // 末尾那拍 busy:false 是给发送方收尾用的:它一发就把标签页点亮了,没有这一拍会一直转。
    expect(r.events.slice(n)).toEqual([
      { kind: 'notice', runId: 'r', level: 'error', text: 'Codex 进程已经退出了,这一句没有发出去。再发一次会重新启动它。' },
      { kind: 'busy', runId: 'r', busy: false, turnEnd: true }
    ])
  })

  // 闲着的时候引擎被换掉(装了新版、登录变了、别的会话把进程带崩了):没有回合,一条事件都不会有。
  // 会话跑在节点上时,控制面只能靠 onStateChange 知道它死了;不叫的话,它往后每一句都打给一段死会话。
  it('★ 空闲时引擎没了 ⇒ 不出一条事件,但要叫一声 onStateChange,叫的那一刻 isAlive 已经是 false', async () => {
    const seen: Array<{ alive: boolean | undefined; events: number }> = []
    let probe: (() => void) | null = null
    const r = rig({ onStateChange: () => probe?.() })
    probe = () => seen.push({ alive: r.session.isAlive?.(), events: r.events.length })
    await started(r)
    await activate(r)
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed' } }))
    await until(() => r.events.some((e) => e.kind === 'busy' && !e.busy))
    const n = r.events.length
    seen.length = 0
    await r.engine.dispose()
    await until(() => seen.length > 0)
    expect(seen.map((s) => s.alive)).toEqual([false])
    expect(r.events.slice(n).filter((e) => e.kind === 'busy' && e.busy)).toEqual([])
    expect(r.session.isAlive?.()).toBe(false)
  })

  // 没装 / 版本太旧 / 账号缺东西:人在设置里装好之后再发一句,得重新去找引擎。会话不判死的话,
  // 它一直攥着起不来的那一个,装好了也还是报同一句,只有关掉标签页重开才行。
  it('★ 引擎起不来 ⇒ 第一句报错之后会话判死(下一句会重建),收一拍 busy:false', async () => {
    const r = rig({ spawn: () => { throw new Error('没找到 codex') } })
    r.session.send('hi')
    await until(() => r.session.isAlive?.() === false)
    expect(r.events.filter((e) => e.kind === 'notice').map((e) => (e as { level: string }).level)).toEqual(['error'])
    expect(r.events.at(-1)).toMatchObject({ kind: 'busy', busy: false })
  })

  it('一轮自己失败(引擎还在)不算:会话活着,下一句照发', async () => {
    let fail = true
    const r = rig({ responders: { 'turn/start': () => (fail ? { __error: 'boom' } : { turn: { id: 'U2' } }) } })
    r.session.send('hi')
    await until(() => r.events.some((e) => e.kind === 'busy' && !e.busy))
    expect(r.session.isAlive?.()).toBe(true)
    fail = false
    r.session.send('再来')
    await until(() => r.sent('turn/start').length === 2)
  })

  it('进程崩了之后:死会话不再接这个 thread 的审批(新进程上同一个 threadId 的请求没人认领 → 报错)', async () => {
    const r = rig()
    await started(r)
    r.c().exit(null, 'SIGKILL')
    await until(() => r.session.isAlive?.() === false)
    void r.engine.request('model/list', {}).catch(() => undefined) // 拉起新进程
    await until(() => r.children.length === 2)
    const x = await r.serverRequest(0, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c', command: 'ls', cwd: '/w' })
    expect(x['error']).toBeTruthy()
    expect(r.calls).toHaveLength(0)
  })

  it('end:回合中先 turn/interrupt,收 busy,之后的通知不再进来', async () => {
    const r = rig()
    await started(r)
    await activate(r)
    r.session.end()
    expect(r.events[r.events.length - 1]).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
    await until(() => r.sent('turn/interrupt').length > 0)
    const n = r.events.length
    r.c().send(note('warning', { message: 'late' }))
    await tick()
    await tick()
    expect(r.events.length).toBe(n)
    expect(r.session.isAlive?.()).toBe(false)
  })

  it('end 时回合还没激活:先不撤 sink,turn/started 一到就停掉它再撤;期间一个事件都不出', async () => {
    const r = rig()
    await started(r)
    r.session.end()
    await tick()
    expect(r.sent('turn/interrupt')).toHaveLength(0)
    const n = r.events.length
    r.c().send(note('item/agentMessage/delta', { itemId: 'm', delta: 'x' }))
    await activate(r, 'U1')
    await until(() => r.sent('turn/interrupt').length > 0)
    expect(r.params('turn/interrupt')).toEqual({ threadId: 'T1', turnId: 'U1' })
    expect(r.events.length).toBe(n)
    // 停完就撤:再来一个 turn/started 也不会再停一次
    await activate(r, 'U2')
    expect(r.sent('turn/interrupt')).toHaveLength(1)
    // 撤了:这个 thread 的审批没人接 → 报错
    const x = await r.serverRequest(0, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c', command: 'ls', cwd: '/w' })
    expect(x['error']).toBeTruthy()
    expect(r.calls).toHaveLength(0)
  })

  it('end 时 turn/start 还在飞、后来失败了:sink 也要撤(turn/started 永远不会来)', async () => {
    const r = rig({ responders: { 'turn/start': () => 'hold' } })
    r.session.send('x')
    await until(() => r.sent('turn/start').length > 0)
    const req = r.sent('turn/start')[0] as Record<string, unknown>
    r.session.end()
    r.c().send({ id: req['id'], error: { code: -32000, message: 'boom' } })
    await tick()
    await tick()
    await activate(r, 'U1') // 已经撤了:不再为它发 interrupt
    expect(r.sent('turn/interrupt')).toHaveLength(0)
    const x = await r.serverRequest(0, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c', command: 'ls', cwd: '/w' })
    expect(x['error']).toBeTruthy()
    expect(r.calls).toHaveLength(0)
    expect(r.events.filter((e) => e.kind === 'notice')).toHaveLength(0)
  })

  it('end 时回合没激活、接着进程没了:sink 撤掉(新进程上同一 thread 的 turn/started 不再触发 interrupt)', async () => {
    const r = rig()
    await started(r)
    r.session.end()
    r.c().exit(null, 'SIGKILL')
    await tick()
    void r.engine.request('model/list', {}).catch(() => undefined)
    await until(() => r.children.length === 2)
    await activate(r, 'U1')
    expect(r.sent('turn/interrupt')).toHaveLength(0)
  })

  it('onThread:start / resume 开出 thread 时报 id、cwd、rollout 路径;只报一次', async () => {
    const seen: unknown[][] = []
    const r = rig({ responders: { 'thread/start': () => ({ thread: { id: 'T1', cwd: '/real/w', path: '/h/r.jsonl' }, model: 'm' }) }, onThread: (...a) => seen.push(a) })
    await started(r)
    r.session.send('again')
    await tick()
    await tick()
    expect(seen).toEqual([['T1', '/real/w', '/h/r.jsonl']])
    // 回包缺 cwd / path(老版本):退回会话自己的 cwd、路径给 null
    const seen2: unknown[][] = []
    const r2 = rig({ config: { resume: 'OLD' }, onThread: (...a) => seen2.push(a) })
    await started(r2)
    expect(seen2).toEqual([['OLD', '/w', null]])
  })

  it('end 时 thread/start 还在飞:回来后不认领、不发 session 事件', async () => {
    const seen: unknown[] = []
    const r = rig({ responders: { 'thread/start': () => 'hold' }, onThread: (id) => seen.push(id) })
    r.session.send('x')
    await until(() => r.sent('thread/start').length > 0)
    const req = r.sent('thread/start')[0] as Record<string, unknown>
    r.session.end()
    r.c().send({ id: req['id'], result: { thread: { id: 'T1' }, model: 'm' } })
    await tick()
    await tick()
    expect(r.events.some((e) => e.kind === 'session')).toBe(false)
    expect(seen).toEqual([])
    expect(r.sent('turn/start')).toHaveLength(0)
    const x = await r.serverRequest(0, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c', command: 'ls', cwd: '/w' })
    expect(x['error']).toBeTruthy()
  })

  it('supportedModels:model/list 去掉隐藏的,前面加「默认」;rawLog 不记 delta', async () => {
    const r = rig({
      responders: {
        'model/list': () => ({
          data: [
            { id: 'a', model: 'gpt-a', displayName: 'GPT A', description: 'fast', hidden: false },
            { id: 'h', model: 'gpt-h', displayName: 'H', description: '', hidden: true }
          ],
          nextCursor: null
        })
      }
    })
    expect(await r.session.supportedModels()).toEqual([
      { id: '', name: '默认', desc: 'Codex 当前配置的默认模型' },
      { id: 'gpt-a', name: 'GPT A', desc: 'fast' }
    ])
    await started(r)
    r.c().send(note('item/agentMessage/delta', { itemId: 'm', delta: 'x' }))
    r.c().send(note('warning', { message: 'w' }))
    await until(() => r.events.some((e) => e.kind === 'notice'))
    const log = r.session.rawLog().map((e) => JSON.parse(e.json) as { method?: string })
    expect(log.map((e) => e.method)).toContain('warning')
    expect(log.map((e) => e.method)).not.toContain('item/agentMessage/delta')
  })

  it('supportedModels:账号给了单子(网关)就用它、不问 model/list;给 null 照问', async () => {
    let pinned: ModelChoice[] | null = [{ id: '', name: '默认', desc: 'd' }, { id: 'deepseek-v4-flash', name: 'deepseek-v4-flash', desc: 'x' }]
    let asked = 0
    const r = rig({
      models: () => pinned,
      responders: { 'model/list': () => (asked++, { data: [{ id: 'a', model: 'gpt-a', displayName: 'GPT A', description: '', hidden: false }], nextCursor: null }) }
    })
    expect(await r.session.supportedModels()).toEqual(pinned)
    expect(asked).toBe(0)
    pinned = null
    expect((await r.session.supportedModels())?.map((m) => m.id)).toEqual(['', 'gpt-a'])
    expect(asked).toBe(1)
  })
})


describe('codex-session:Selena 的 MCP(P3)', () => {
  function mcpRig(opts: { fail?: boolean; hold?: boolean } = {}) {
    const st = { opened: 0, closed: 0, authorize: null as SessionMcpAuthorize | null, release: null as (() => void) | null }
    const handle: SessionMcp = { servers: [{ key: 'selena', url: 'http://127.0.0.1:9/mcp/selena', headers: { Authorization: 'Bearer tok' } }], close: () => void st.closed++ }
    const mcp: SessionMcpOpener = async (authorize) => {
      st.opened++
      st.authorize = authorize
      if (opts.fail) throw new Error('bridge down')
      if (opts.hold) await new Promise<void>((r) => (st.release = r))
      return handle
    }
    return { st, mcp }
  }
  const elicit = (serverName: string, meta: Record<string, unknown> | null, mode = 'form') => ({ threadId: 'T1', turnId: 'U1', serverName, environmentId: null, mode, _meta: meta, message: 'm', requestedSchema: { type: 'object', properties: {} } })
  const toolMeta = (tool: string, params: Record<string, unknown>) => ({ codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: tool, tool_params: params })

  it('开 thread 前登记一次:thread/start 的 config.mcp_servers 带端点 / 鉴权头 / 长工具超时;resume 也带;end 时作废', async () => {
    const { st, mcp } = mcpRig()
    const r = rig({ mcp })
    await started(r)
    expect(r.params('thread/start')['config']).toEqual({ mcp_servers: { selena: { url: 'http://127.0.0.1:9/mcp/selena', http_headers: { Authorization: 'Bearer tok' }, tool_timeout_sec: MCP_TOOL_TIMEOUT_SEC } } })
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await started(r, 'again')
    expect(st.opened).toBe(1)
    r.session.end()
    expect(st.closed).toBe(1)
    r.session.end()
    expect(st.closed).toBe(1)

    const m2 = mcpRig()
    const r2 = rig({ mcp: m2.mcp, config: { resume: 'OLD' } })
    await started(r2)
    expect(r2.params('thread/resume')).toMatchObject({ threadId: 'OLD', config: { mcp_servers: { selena: { url: 'http://127.0.0.1:9/mcp/selena' } } } })
  })

  it('不给 opener / opener 回 null:不带 config(和 P3 之前逐字节一样)', async () => {
    const r = rig()
    await started(r)
    expect('config' in r.params('thread/start')).toBe(false)
    const r2 = rig({ mcp: async () => null })
    await started(r2)
    expect('config' in r2.params('thread/start')).toBe(false)
  })

  it('登记失败不挡这一轮:说一声,照常开 thread', async () => {
    const { mcp } = mcpRig({ fail: true })
    const r = rig({ mcp })
    await started(r)
    expect('config' in r.params('thread/start')).toBe(false)
    expect(r.events.find((e) => e.kind === 'notice')).toMatchObject({ level: 'warn', text: expect.stringContaining('bridge down') })
  })

  it('登记期间会话关了:立刻作废,不开 thread', async () => {
    const { st, mcp } = mcpRig({ hold: true })
    const r = rig({ mcp })
    r.session.send('hi')
    await until(() => st.release !== null)
    r.session.end()
    st.release!()
    await until(() => st.closed === 1)
    await tick()
    expect(r.sent('thread/start')).toHaveLength(0)
  })

  it('进程崩了:作废登记(下一句由新会话重新登记)', async () => {
    const { st, mcp } = mcpRig()
    const r = rig({ mcp })
    await started(r)
    expect(st.closed).toBe(0)
    r.c().exit(1, null)
    await until(() => st.closed === 1)
  })

  it('authorize 走 Broker:工具名 mcp__<key>__<tool>,按当前模式;不批的原话回给模型', async () => {
    const { st, mcp } = mcpRig()
    const r = rig({ mcp, decide: (c) => c.tool !== 'mcp__selena__forget' })
    await started(r)
    await r.session.setMode('plan')
    const sig = new AbortController().signal
    expect(await st.authorize!({ server: 'selena', tool: 'recall', args: { q: 'x' }, signal: sig })).toEqual({ ok: true })
    expect(await st.authorize!({ server: 'selena', tool: 'forget', args: {}, signal: sig })).toEqual({ ok: false, message: 'no' })
    expect(r.calls.map((c) => [c.tool, c.input, c.mode])).toEqual([
      ['mcp__selena__recall', { q: 'x' }, 'plan'],
      ['mcp__selena__forget', {}, 'plan']
    ])
  })

  it('Codex 来要 MCP 审批:bridge 托管的直接 accept(不弹第二张卡);别的 server 走 Broker;不回 persist', async () => {
    const { mcp } = mcpRig()
    const r = rig({ mcp, decide: (c) => c.tool === 'mcp__mine__ok' })
    await started(r)
    expect((await r.serverRequest(90, 'mcpServer/elicitation/request', elicit('selena', toolMeta('recall', {}))))['result']).toEqual({ action: 'accept', content: {}, _meta: null })
    expect(r.calls).toEqual([])
    expect((await r.serverRequest(91, 'mcpServer/elicitation/request', elicit('mine', toolMeta('ok', { a: 1 }))))['result']).toEqual({ action: 'accept', content: {}, _meta: null })
    expect((await r.serverRequest(92, 'mcpServer/elicitation/request', elicit('mine', toolMeta('rm', {}))))['result']).toEqual({ action: 'decline', content: null, _meta: null })
    expect(r.calls.map((c) => [c.tool, c.input])).toEqual([
      ['mcp__mine__ok', { a: 1 }],
      ['mcp__mine__rm', {}]
    ])
  })

  it('没有 opener 时同名 server 也不被当成 bridge 托管的(只认这段会话真登记过的)', async () => {
    const r = rig({ decide: () => false })
    await started(r)
    expect((await r.serverRequest(93, 'mcpServer/elicitation/request', elicit('selena', toolMeta('recall', {}))))['result']).toMatchObject({ action: 'decline' })
    expect(r.calls.map((c) => c.tool)).toEqual(['mcp__selena__recall'])
  })

  it('不是工具审批的征询(server 要填表 / 开网页)、没给工具名的:decline 并说一声,不问 Broker', async () => {
    const { mcp } = mcpRig()
    const r = rig({ mcp })
    await started(r)
    expect((await r.serverRequest(94, 'mcpServer/elicitation/request', elicit('selena', null)))['result']).toMatchObject({ action: 'decline' })
    expect((await r.serverRequest(95, 'mcpServer/elicitation/request', { ...elicit('selena', toolMeta('x', {}), 'url'), url: 'https://x' }))['result']).toMatchObject({ action: 'decline' })
    expect((await r.serverRequest(96, 'mcpServer/elicitation/request', elicit('mine', { codex_approval_kind: 'mcp_tool_call' })))['result']).toMatchObject({ action: 'decline' })
    expect(r.calls).toEqual([])
    expect(r.events.filter((e) => e.kind === 'notice')).toHaveLength(3)
  })
})

describe('codex-session:用户自配的 MCP 开关 / 启动状态 / 重连(12-23 B6 / B10)', () => {
  function userRig(over: { mounted?: string[] } = {}) {
    const st = { overrides: [] as Array<Record<string, boolean> | undefined>, toggles: [] as Array<[string, boolean]> }
    const keys = over.mounted ?? ['selena', 'cc:echo']
    const handle: SessionMcp = {
      servers: keys.map((key) => ({ key, url: `http://127.0.0.1:9/mcp/${key}`, headers: {} })),
      userKeys: keys.filter((k) => k !== 'selena'),
      label: (k) => (k === 'cc:echo' ? 'echo(本机 CC)' : k === 'mcp-new' ? '新加的' : null),
      setEnabled: (key, on) => {
        st.toggles.push([key, on])
        return keys.includes(key)
      },
      close: () => undefined
    }
    const mcp: SessionMcpOpener = async (_authorize, overrides) => {
      st.overrides.push(overrides)
      return handle
    }
    return { st, mcp }
  }
  const statusNote = (name: string, status: string, error: string | null = null): Record<string, unknown> => ({ method: 'mcpServer/startupStatus/updated', params: { threadId: 'T1', name, environmentId: null, status, durationMs: null, error, failureReason: null } })
  const warns = (r: ReturnType<typeof rig>): AgentEvent[] => r.events.filter((e) => e.kind === 'notice')

  it('开 thread 时按「此刻」的会话层开关挂:开会话后、开 thread 前拨过的也算', async () => {
    const { st, mcp } = userRig()
    const r = rig({ mcp, config: { mcpOverrides: { 'cc:echo': false } } })
    await r.session.setMcp!('cc:echo', true, { 'cc:echo': true, other: false })
    expect(st.toggles).toEqual([]) // 还没开 thread:什么都不动
    await started(r)
    expect(st.overrides).toEqual([{ 'cc:echo': true, other: false }])
    // 没拨过:用开会话那一刻的
    const u2 = userRig()
    const r2 = rig({ mcp: u2.mcp, config: { mcpOverrides: { x: false } } })
    await started(r2)
    expect(u2.st.overrides).toEqual([{ x: false }])
  })

  it('开 thread 之后拨:关 / 开挂过的 → 交给闸,不出声;开没挂过的 → 如实说要新开对话', async () => {
    const { st, mcp } = userRig()
    const r = rig({ mcp })
    await started(r)
    await r.session.setMcp!('cc:echo', false, { 'cc:echo': false })
    await r.session.setMcp!('cc:echo', true, {})
    expect(warns(r)).toEqual([])
    await r.session.setMcp!('mcp-new', false, { 'mcp-new': false })
    expect(warns(r)).toEqual([])
    await r.session.setMcp!('mcp-new', true, { 'mcp-new': true })
    expect(st.toggles).toEqual([
      ['cc:echo', false],
      ['cc:echo', true],
      ['mcp-new', false],
      ['mcp-new', true]
    ])
    expect(warns(r)).toHaveLength(1)
    expect(warns(r)[0]).toMatchObject({ level: 'warn', text: expect.stringContaining('「新加的」要新开一段对话') })
  })

  it('启动状态:按 Codex 的通知攒(还没开 thread → 空表);没连上说一次,带原因(截断);恢复后再断再说;别人的 server 不管', async () => {
    const { mcp } = userRig()
    const r = rig({ mcp })
    const ctl = (r.session as CodexSession).mcpControl
    expect(ctl.status()).toEqual([])
    await started(r)
    expect(ctl.status().map((s) => [s.key, s.status, s.user])).toEqual([
      ['selena', 'unknown', false],
      ['cc:echo', 'unknown', true]
    ])
    const long = 'x'.repeat(1000)
    r.c().send(statusNote('cc:echo', 'starting'))
    r.c().send(statusNote('cc:echo', 'failed', long))
    r.c().send(statusNote('cc:echo', 'failed', long))
    r.c().send(statusNote('not-mine', 'failed', 'nope'))
    await until(() => ctl.status()[1]?.status === 'failed')
    await tick()
    expect(ctl.status()[1]).toEqual({ key: 'cc:echo', label: 'echo(本机 CC)', status: 'failed', error: long, user: true })
    expect(warns(r)).toHaveLength(1)
    const w = warns(r)[0] as AgentEvent & { text: string; detail: string }
    expect(w.text).toContain('「echo(本机 CC)」没连上')
    expect(w.detail.length).toBeLessThan(400)
    r.c().send(statusNote('cc:echo', 'ready'))
    r.c().send(statusNote('cc:echo', 'failed', 'again'))
    await until(() => warns(r).length === 2)
    expect((warns(r)[1] as AgentEvent & { detail: string }).detail).toBe('again')
  })

  it('reload:发 config/mcpServer/reload {}(带 threadId 会被拒),等那台在这之后报出 starting 以外的状态', async () => {
    const { mcp } = userRig()
    const r = rig({ mcp, responders: { 'config/mcpServer/reload': () => ({}) } })
    const ctl = (r.session as CodexSession).mcpControl
    await started(r)
    r.c().send(statusNote('cc:echo', 'failed', 'down'))
    await until(() => ctl.status()[1]?.status === 'failed')
    let done = false
    const p = ctl.reload(['cc:echo']).then(() => void (done = true))
    await until(() => r.sent('config/mcpServer/reload').length === 1)
    expect(r.params('config/mcpServer/reload')).toEqual({})
    await tick()
    await tick()
    expect(done).toBe(false) // 之前那条 failed 不算结果
    r.c().send(statusNote('cc:echo', 'starting'))
    await tick()
    await tick()
    expect(done).toBe(false)
    r.c().send(statusNote('cc:echo', 'ready'))
    await p
    expect(ctl.status()[1]?.status).toBe('ready')
  })

  it('reload:等不到就到点返回(状态照实是 starting);Codex 拒了就抛;没开 thread 什么都不发', async () => {
    const { mcp } = userRig()
    let reject = false
    const r = rig({ mcp, responders: { 'config/mcpServer/reload': () => (reject ? { __error: 'nope' } : {}) } })
    const ctl = (r.session as CodexSession).mcpControl
    await ctl.reload(['cc:echo'], 50)
    expect(r.sent('config/mcpServer/reload')).toHaveLength(0)
    await started(r)
    await ctl.reload(['cc:echo'], 50)
    expect(ctl.status()[1]?.status).toBe('starting')
    reject = true
    await expect(ctl.reload(['cc:echo'], 50)).rejects.toThrow('nope')
  })
})

describe('codex-session:分叉 / 回退(活会话)', () => {
  function fakeCheckpoints(order: string[], snap: CodexSnap = { sha: 'S0' }) {
    const notes: Array<[string, CodexSnap, string]> = []
    const rewinds: Array<[string, boolean]> = []
    const cp: CodexCheckpoints = {
      snap: async () => {
        order.push('snap')
        return snap
      },
      note: (t, s, cwd) => notes.push([t, s, cwd]),
      rewind: async (t, dry) => {
        rewinds.push([t, dry])
        return { canRewind: true, filesChanged: ['a', 'b'], insertions: 3, deletions: 1 }
      }
    }
    return { cp, notes, rewinds }
  }

  it('每轮先拍快照再 turn/start;回包的 turnId 记进表、发 rewindPoint', async () => {
    const order: string[] = []
    const { cp, notes } = fakeCheckpoints(order)
    const r = rig({ checkpoints: cp, responders: { 'turn/start': () => (order.push('turn/start'), { turn: { id: 'U1' } }) } })
    await started(r)
    expect(order).toEqual(['snap', 'turn/start'])
    expect(notes).toEqual([['U1', { sha: 'S0' }, '/w']])
    expect(r.events).toContainEqual({ kind: 'rewindPoint', runId: 'r', uuid: 'U1' })
  })

  it('快照没拍成(不是 git 仓库):这一轮照开,原因记进表', async () => {
    const { cp, notes } = fakeCheckpoints([], { error: '不是 git' })
    const r = rig({ checkpoints: cp })
    await started(r)
    expect(r.sent('turn/start')).toHaveLength(1)
    expect(notes).toEqual([['U1', { error: '不是 git' }, '/w']])
  })

  it('/compact 那一轮不拍、不挂锚点(它没有一句「你发的话」)', async () => {
    const order: string[] = []
    const { cp } = fakeCheckpoints(order)
    const r = rig({ checkpoints: cp, config: { resume: 'OLD' }, responders: { 'thread/compact/start': () => ({}) } })
    r.session.send('/compact')
    await until(() => r.sent('thread/compact/start').length > 0)
    expect(order).toEqual([])
    expect(r.kinds()).not.toContain('rewindPoint')
  })

  it('回退 / 预览交给表;回退结果折成 RewindResult', async () => {
    const { cp, rewinds } = fakeCheckpoints([])
    const r = rig({ checkpoints: cp })
    expect(await r.session.rewindPreview('U1')).toEqual({ canRewind: true, filesChanged: ['a', 'b'], insertions: 3, deletions: 1 })
    expect(await r.session.rewind('U1')).toEqual({ ok: true, filesChanged: 2 })
    expect(rewinds).toEqual([['U1', true], ['U1', false]])
  })

  it('★ 撤销凭据跟着结果出去,成功失败都带', async () => {
    const { cp } = fakeCheckpoints([])
    cp.rewind = async (t) => ({ canRewind: t === 'U1', filesChanged: ['a'], insertions: 0, deletions: 0, undo: `undo:${t}` })
    const r = rig({ checkpoints: cp })
    expect(await r.session.rewind('U1')).toEqual({ ok: true, filesChanged: 1, undo: 'undo:U1' })
    expect(await r.session.rewind('U2')).toEqual({ ok: false, filesChanged: 1, undo: 'undo:U2' })
  })

  it('没装表:回退照实说接不上,不假装成功', async () => {
    const r = rig()
    expect(await r.session.rewind('U1')).toMatchObject({ ok: false, filesChanged: 0 })
    expect(await r.session.rewindPreview('U1')).toMatchObject({ canRewind: false })
  })

  it('分叉:用当前 thread;新线程报给 onThread', async () => {
    const threads: string[] = []
    const r = rig({
      onThread: (id) => threads.push(id),
      responders: { 'thread/fork': () => ({ thread: { id: 'F1', cwd: '/w', path: '/p/F1' }, model: 'm' }), 'thread/name/set': () => ({}), 'thread/unsubscribe': () => ({}) }
    })
    await started(r)
    expect(await r.session.fork('U1', '分支')).toEqual({ ok: true, sessionId: 'F1' })
    expect(r.params('thread/fork')).toEqual({ threadId: 'T1', lastTurnId: 'U1', cwd: '/w', excludeTurns: true })
    expect(threads).toEqual(['T1', 'F1'])
  })

  it('分叉:恢复的标签还没开 thread 时用 resume 的那个;新标签什么都没有 ⇒ 明说', async () => {
    const r = rig({ config: { resume: 'OLD' }, responders: { 'thread/fork': () => ({ thread: { id: 'F2' }, model: 'm' }), 'thread/unsubscribe': () => ({}) } })
    expect(await r.session.fork('U9')).toEqual({ ok: true, sessionId: 'F2' })
    expect(r.params('thread/fork')).toMatchObject({ threadId: 'OLD', lastTurnId: 'U9' })
    expect(await rig().session.fork('U1')).toMatchObject({ ok: false, error: expect.stringContaining('发一句话之后') })
  })

  it('拍快照的那一下会话被关了:不再 turn/start', async () => {
    let release!: () => void
    const cp: CodexCheckpoints = { snap: () => new Promise<CodexSnap>((res) => (release = () => res({ sha: 'S' }))), note: () => {}, rewind: async () => ({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0 }) }
    const r = rig({ checkpoints: cp })
    r.session.send('hi')
    await until(() => typeof release === 'function' && r.sent('thread/start').length > 0)
    await tick()
    r.session.end()
    release()
    for (let i = 0; i < 10; i++) await tick()
    expect(r.sent('turn/start')).toHaveLength(0)
  })
})

describe('codex-session:上下文占用 / 侧问(12-23 A1 / A4)', () => {
  const usage = (input: number, win: number | null = 258400) => ({
    tokenUsage: {
      total: { totalTokens: 99999, inputTokens: 90000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 9999, reasoningOutputTokens: 0 },
      last: { totalTokens: input + 10, inputTokens: input, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 },
      modelContextWindow: win
    }
  })
  const done = (id = 'U1') => note('turn/completed', { turn: { id, status: 'completed', error: null, items: [] } })

  it('getContextUsage:没收到 tokenUsage ⇒ null;收到后按 last.inputTokens(不是累计 total)/ 窗口给两行', async () => {
    const r = rig()
    expect(await r.session.getContextUsage!()).toBeNull()
    await started(r)
    r.c().send(note('thread/tokenUsage/updated', usage(8500)))
    r.c().send(note('thread/tokenUsage/updated', usage(9100)))
    await tick()
    const b = await r.session.getContextUsage!()
    expect(b).toMatchObject({ model: 'gpt-x', totalTokens: 9100, maxTokens: 258400, autoCompactAt: null, autoCompactUnreported: true, messages: null })
    expect(b!.rows.map((x) => [x.id, x.tokens, x.kind])).toEqual([
      ['codex_context', 9100, 'used'],
      ['free_space', 258400 - 9100, 'free']
    ])
  })

  it('getContextUsage:窗口没报(null)⇒ null,不拿 0 当窗口', async () => {
    const r = rig()
    await started(r)
    r.c().send(note('thread/tokenUsage/updated', usage(8500, null)))
    await tick()
    expect(await r.session.getContextUsage!()).toBeNull()
  })

  it('askSide 空闲:锚点 = 刚结束的那轮,不带 allowInProgressTurn;history 叠进 prompt;不动 busy', async () => {
    const r = rig({ responders: { 'thread/sample': () => ({ sourceTurnId: 'U1', responseId: 'x', text: 'PONG', inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }) } })
    await started(r)
    r.c().send(done())
    await until(() => r.events[r.events.length - 1]?.kind === 'busy')
    const n = r.events.length
    const a = await r.session.askSide!('第二问', [{ question: '第一问', response: '第一答' }])
    expect(a).toEqual({ ok: true, text: 'PONG', synthetic: false })
    const p = r.params('thread/sample')
    expect(p).toMatchObject({ threadId: 'T1', expectedTurnId: 'U1' })
    expect('allowInProgressTurn' in p).toBe(false)
    expect(p['prompt']).toContain('第一问')
    expect(p['prompt']).toContain('第一答')
    expect(String(p['prompt']).endsWith('第二问')).toBe(true)
    expect(r.events.length).toBe(n) // 侧问不往主对话发任何事件
  })

  it('askSide 回合进行中:锚点 = 正在跑的那轮 + allowInProgressTurn', async () => {
    const r = rig({ responders: { 'thread/sample': () => ({ text: 'ok' }) } })
    await started(r)
    await activate(r, 'U1')
    expect(await r.session.askSide!('q', [])).toEqual({ ok: true, text: 'ok', synthetic: false })
    expect(r.params('thread/sample')).toMatchObject({ expectedTurnId: 'U1', allowInProgressTurn: true })
  })

  it('askSide:模型没给字(想调工具)⇒ text null,不编', async () => {
    const r = rig({ responders: { 'thread/sample': () => ({ text: null }) } })
    await started(r)
    r.c().send(done())
    await until(() => r.events[r.events.length - 1]?.kind === 'busy')
    expect(await r.session.askSide!('q', [])).toEqual({ ok: true, text: null, synthetic: false })
  })

  it('askSide 刚续上、还没说过话:先接上线程,再问 thread/turns/list 拿最新一轮', async () => {
    const r = rig({
      config: { resume: 'OLD' },
      responders: { 'thread/turns/list': () => ({ data: [{ id: 'Z9', status: 'completed' }] }), 'thread/sample': () => ({ text: 'A' }) }
    })
    expect(await r.session.askSide!('q', [])).toEqual({ ok: true, text: 'A', synthetic: false })
    expect(r.params('thread/resume')).toMatchObject({ threadId: 'OLD' })
    expect(r.params('thread/turns/list')).toMatchObject({ threadId: 'OLD', limit: 1 })
    expect(r.params('thread/sample')).toMatchObject({ threadId: 'OLD', expectedTurnId: 'Z9' })
  })

  it('askSide 新标签一句都没说过:不开线程,直接说没东西可问', async () => {
    const r = rig()
    const a = await r.session.askSide!('q', [])
    expect(a.ok).toBe(false)
    expect(r.sent('thread/start')).toHaveLength(0)
  })

  it('askSide 锚点过期(刚好换了一轮):换锚点重试一次;再错就如实回错', async () => {
    let n = 0
    const r = rig({ responders: { 'thread/sample': () => (++n === 1 ? { __error: 'sample source turn must be the latest finished turn' } : { text: 'ok' }) } })
    await started(r)
    r.c().send(done())
    await until(() => r.events[r.events.length - 1]?.kind === 'busy')
    expect(await r.session.askSide!('q', [])).toEqual({ ok: true, text: 'ok', synthetic: false })
    expect(r.sent('thread/sample')).toHaveLength(2)
    const r2 = rig({ responders: { 'thread/sample': () => ({ __error: 'boom' }) } })
    await started(r2)
    r2.c().send(done())
    await until(() => r2.events[r2.events.length - 1]?.kind === 'busy')
    expect(await r2.session.askSide!('q', [])).toEqual({ ok: false, error: 'boom' })
    expect(r2.sent('thread/sample')).toHaveLength(1)
  })

  it('askSide 取消:按那条 thread/sample 的 JSON-RPC id 发 thread/sample/cancel;回 cancelled', async () => {
    const r = rig({ responders: { 'thread/sample': () => 'hold', 'thread/sample/cancel': () => ({}) } })
    await started(r)
    r.c().send(done())
    await until(() => r.events[r.events.length - 1]?.kind === 'busy')
    const ac = new AbortController()
    const p = r.session.askSide!('q', [], ac.signal)
    await until(() => r.sent('thread/sample').length > 0)
    ac.abort()
    expect(await p).toEqual({ ok: false, error: '已取消。', cancelled: true })
    await until(() => r.sent('thread/sample/cancel').length > 0)
    expect(r.params('thread/sample/cancel')).toEqual({ requestId: r.sent('thread/sample')[0]!['id'] })
  })
})

describe('codex-session:子代理(12-23 A2)', () => {
  const spawnItem = (status: 'inProgress' | 'completed', receivers: string[], id = 'SP1', sender = 'T1') => ({
    type: 'collabAgentToolCall',
    id,
    tool: 'spawnAgent',
    status,
    senderThreadId: sender,
    receiverThreadIds: receivers,
    prompt: '只回复一个词 PONG\n第二行',
    model: '',
    reasoningEffort: 'medium',
    agentsStates: Object.fromEntries(receivers.map((r) => [r, { status: 'pendingInit', message: null }])),
    startedAtMs: 1,
    completedAtMs: status === 'completed' ? 2 : null
  })
  const child = (method: string, p: Record<string, unknown>, tid = 'C1') => ({ method, params: { threadId: tid, turnId: 'CT1', ...p } })
  const msg = (id: string, text: string) => ({ type: 'agentMessage', id, text, phase: null, memoryCitation: null, delivery: null, questions: null, moderation: null })

  /** 父那一轮里派出 C1(started → completed)。 */
  async function spawned(r: ReturnType<typeof rig>, receivers = ['C1']): Promise<void> {
    await started(r)
    await activate(r)
    r.c().send(note('item/started', { item: spawnItem('inProgress', []) }))
    r.c().send(note('item/completed', { item: spawnItem('completed', receivers) }))
    await tick()
    await tick()
  }
  const of = <K extends AgentEvent['kind']>(r: ReturnType<typeof rig>, k: K) => r.events.filter((e): e is Extract<AgentEvent, { kind: K }> => e.kind === k)

  it('spawn 画成「派一个子代理」卡(不是 Codex:collabAgentToolCall);完成后面板起一行、后台点亮', async () => {
    const r = rig()
    await spawned(r)
    const tools = of(r, 'tool')
    expect(tools.map((t) => [t.tool, t.status, t.toolUseId])).toEqual([
      ['Agent', 'start', 'SP1'],
      ['Agent', 'done', 'SP1']
    ])
    expect(tools[0]!.label).toBe('派一个子代理…')
    expect(of(r, 'subtask')[0]).toEqual({ kind: 'subtask', runId: 'r', taskId: 'C1', phase: 'started', toolUseId: 'SP1', description: '只回复一个词 PONG', status: 'pending', isBackgrounded: true })
    expect(of(r, 'bg-tasks').pop()!.tasks.map((t) => t.taskId)).toEqual(['C1'])
  })

  it('子线程的事件:running → 正文挂到 Agent 卡下 → 收尾带最后那句话、token、工具次数;后台点灭', async () => {
    const r = rig()
    await spawned(r)
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    r.c().send(child('item/started', { item: cmdItem('cmd1', "/bin/bash -lc 'ls'") }))
    r.c().send(child('item/completed', { item: { ...cmdItem('cmd1', "/bin/bash -lc 'ls'"), status: 'completed', exitCode: 0, aggregatedOutput: 'a' } }))
    r.c().send(child('item/completed', { item: msg('m1', 'PONG') }))
    r.c().send(child('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 6400 }, last: { inputTokens: 6000 }, modelContextWindow: 1 } }))
    r.c().send(child('turn/completed', { turn: { id: 'CT1', status: 'completed', error: null, items: [] } }))
    await until(() => of(r, 'subtask').some((e) => e.phase === 'notification'))
    expect(of(r, 'subagent').map((e) => [e.parentToolUseId, e.entry.kind, e.entry.text ?? e.entry.label, !!e.entry.done])).toEqual([
      ['SP1', 'tool', '运行一个命令…', false],
      ['SP1', 'tool', '运行一个命令 ✓', true],
      ['SP1', 'text', 'PONG', false]
    ])
    expect(of(r, 'subtask').find((e) => e.phase === 'updated')).toMatchObject({ taskId: 'C1', status: 'running' })
    expect(of(r, 'subtask').find((e) => e.phase === 'notification')).toMatchObject({ taskId: 'C1', status: 'completed', summary: 'PONG', totalTokens: 6400, toolUses: 1 })
    expect(of(r, 'bg-tasks').pop()!.tasks).toEqual([])
    // 子线程的流水不进父对话:没有父层的 assistant-text / busy 变化
    expect(of(r, 'assistant-text')).toEqual([])
    expect(r.session.isAlive!()).toBe(true)
  })

  it('spawn 完成之前子线程就到了的通知(进了引擎缓冲)挂上时回放', async () => {
    const r = rig()
    await started(r)
    await activate(r)
    r.c().send(note('item/started', { item: spawnItem('inProgress', []) }))
    r.c().send(child('item/completed', { item: msg('m0', '早到的') }))
    await tick()
    r.c().send(note('item/completed', { item: spawnItem('completed', ['C1']) }))
    await until(() => of(r, 'subagent').length > 0)
    expect(of(r, 'subagent')[0]!.entry).toEqual({ kind: 'text', text: '早到的' })
  })

  it('子线程的审批走同一个 Broker:批了 accept、拒了 decline(之前没人认领 ⇒ 一律被拒)', async () => {
    const r = rig({ decide: (c) => !String(c.input['command']).includes('rm') })
    await spawned(r)
    r.c().send(child('item/started', { item: cmdItem('k1', "/bin/bash -lc 'wc -c hello.txt'") }))
    r.c().send(child('item/started', { item: cmdItem('k2', "/bin/bash -lc 'rm -rf x'") }))
    await tick()
    const a = await r.serverRequest(70, 'item/commandExecution/requestApproval', { threadId: 'C1', turnId: 'CT1', itemId: 'k1', command: "/bin/bash -lc 'wc -c hello.txt'", cwd: '/w' })
    expect(a['result']).toEqual({ decision: 'accept' })
    const b = await r.serverRequest(71, 'item/commandExecution/requestApproval', { threadId: 'C1', turnId: 'CT1', itemId: 'k2', command: "/bin/bash -lc 'rm -rf x'", cwd: '/w' })
    expect(b['result']).toEqual({ decision: 'decline' })
    expect(r.calls.map((c) => [c.tool, c.input['command']])).toEqual([
      ['Bash', 'wc -c hello.txt'],
      ['Bash', 'rm -rf x']
    ])
  })

  it('子线程改文件的审批用子线程自己的条目缓存', async () => {
    const r = rig()
    await spawned(r)
    const fc = { type: 'fileChange', id: 'f1', status: 'inProgress', changes: [{ path: '/w/a.txt', kind: { type: 'add' }, diff: 'x' }] }
    r.c().send(child('item/started', { item: fc }))
    await tick()
    const a = await r.serverRequest(72, 'item/fileChange/requestApproval', { threadId: 'C1', turnId: 'CT1', itemId: 'f1' })
    expect(a['result']).toEqual({ decision: 'accept' })
    expect(r.calls[0]).toMatchObject({ tool: 'Write', input: { file_path: '/w/a.txt' } })
  })

  it('stopTask:停子线程正在跑的那一轮;不认识的 id / 没在跑的如实说', async () => {
    const r = rig()
    await spawned(r)
    expect(await r.session.stopTask!('NOPE')).toMatchObject({ ok: false })
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    await tick()
    expect(await r.session.stopTask!('C1')).toEqual({ ok: true })
    expect(r.sent('turn/interrupt').map((m) => m['params'])).toEqual([{ threadId: 'C1', turnId: 'CT1' }])
    r.c().send(child('turn/completed', { turn: { id: 'CT1', status: 'interrupted', error: null, items: [] } }))
    await until(() => of(r, 'subtask').some((e) => e.phase === 'notification'))
    expect(of(r, 'subtask').find((e) => e.phase === 'notification')).toMatchObject({ status: 'stopped' })
    // 放行轮:不补这一句,父那边的 wait 不返回(实测)
    const childStarts = () => r.sent('turn/start').filter((m) => (m['params'] as Record<string, unknown>)['threadId'] === 'C1')
    await until(() => childStarts().length === 1)
    expect(childStarts()[0]!['params']).toEqual({ threadId: 'C1', input: [{ type: 'text', text: CODEX_SUBAGENT_RELEASE_PROMPT, text_elements: [] }] })
    // v1 上 steer 父放不开 wait(实测),不插那句
    expect(r.sent('turn/steer')).toEqual([])
    // 放行轮的事件不进面板 / 嵌套记录,里面的审批一律拒
    const subN = of(r, 'subtask').length
    const nestN = of(r, 'subagent').length
    const bgN = of(r, 'bg-tasks').length
    r.c().send(child('turn/started', { turn: { id: 'RT' } }))
    r.c().send(child('item/started', { item: cmdItem('rk', "/bin/bash -lc 'ls'") }))
    await tick()
    const ap = await r.serverRequest(80, 'item/commandExecution/requestApproval', { threadId: 'C1', turnId: 'RT', itemId: 'rk', command: "/bin/bash -lc 'ls'", cwd: '/w' })
    expect(ap['error']).toBeTruthy()
    expect(r.calls).toEqual([])
    r.c().send(child('item/completed', { item: msg('rm', '已被用户停止') }))
    r.c().send(child('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 9 }, last: { inputTokens: 9 }, modelContextWindow: 1 } }))
    r.c().send(child('turn/completed', { turn: { id: 'RT', status: 'completed', error: null, items: [] } }))
    await tick()
    await tick()
    expect([of(r, 'subtask').length, of(r, 'subagent').length, of(r, 'bg-tasks').length]).toEqual([subN, nestN, bgN])
    expect(await r.session.stopTask!('C1')).toMatchObject({ ok: false, error: '这个子代理现在没在跑。' })
    // 放行轮过后父再唤起它(sendInput / followupTask):照常进面板
    r.c().send(child('turn/started', { turn: { id: 'CT2' } }))
    await tick()
    expect(of(r, 'subtask').pop()).toMatchObject({ phase: 'updated', status: 'running' })
  })

  it('stopTask 在子线程还没开跑时:等它 turn/started 到了就停', async () => {
    const r = rig()
    await spawned(r)
    expect(await r.session.stopTask!('C1')).toEqual({ ok: true })
    expect(r.sent('turn/interrupt')).toHaveLength(0)
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    await until(() => r.sent('turn/interrupt').length > 0)
    expect(r.params('turn/interrupt')).toEqual({ threadId: 'C1', turnId: 'CT1' })
  })

  it('停父那一轮连带停还在跑的子代理(实测父 interrupt 不会停子线程)', async () => {
    const r = rig()
    await spawned(r)
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    await tick()
    await r.session.interrupt()
    await until(() => r.sent('turn/interrupt').length === 2)
    expect(r.sent('turn/interrupt').map((m) => m['params'])).toEqual(
      expect.arrayContaining([
        { threadId: 'C1', turnId: 'CT1' },
        { threadId: 'T1', turnId: 'U1' }
      ])
    )
    // 随父停不补放行轮:父那一轮本来就要停
    r.c().send(child('turn/completed', { turn: { id: 'CT1', status: 'interrupted', error: null, items: [] } }))
    await tick()
    await tick()
    expect(r.sent('turn/start').filter((m) => (m['params'] as Record<string, unknown>)['threadId'] === 'C1')).toEqual([])
  })

  it('面板先点了停、子线程还没收尾父也停了:不再补放行轮', async () => {
    const r = rig()
    await spawned(r)
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    await tick()
    expect(await r.session.stopTask!('C1')).toEqual({ ok: true })
    await r.session.interrupt()
    r.c().send(child('turn/completed', { turn: { id: 'CT1', status: 'interrupted', error: null, items: [] } }))
    await until(() => of(r, 'subtask').some((e) => e.phase === 'notification'))
    await tick()
    await tick()
    expect(r.sent('turn/start').filter((m) => (m['params'] as Record<string, unknown>)['threadId'] === 'C1')).toEqual([])
  })

  it('会话结束:子代理一并停,停完再清它起的命令;之后子线程的通知不再出事件', async () => {
    const r = rig({ responders: { 'turn/interrupt': (p) => (p['threadId'] === 'C1' ? 'hold' : {}) } })
    const to = (method: string): unknown[] => r.sent(method).map((m) => (m['params'] as Record<string, unknown>)['threadId'])
    await spawned(r, ['C1', 'C2', 'C3'])
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    // C2 的那一轮早完了,起的命令还开着;C3 什么都没起过
    r.c().send(child('turn/started', { turn: { id: 'CT2' } }, 'C2'))
    r.c().send(child('item/started', { item: cmdItem('bg', 'npm run dev') }, 'C2'))
    r.c().send(child('turn/completed', { turn: { id: 'CT2', status: 'completed', error: null, items: [] } }, 'C2'))
    await until(() => of(r, 'subtask').some((e) => e.phase === 'notification'))
    r.session.end()
    await until(() => to('thread/backgroundTerminals/clean').includes('T1'))
    expect(to('turn/interrupt')).toEqual(['C1', 'T1'])
    expect(to('thread/backgroundTerminals/clean')).toEqual(['C2', 'T1'])
    r.reply('turn/interrupt')
    await until(() => to('thread/backgroundTerminals/clean').includes('C1'))
    expect(to('thread/backgroundTerminals/clean')).toHaveLength(3)
    const n = r.events.length
    r.c().send(child('item/completed', { item: msg('m9', '迟到的') }))
    await tick()
    expect(r.events.length).toBe(n)
  })

  it('孙代理:子线程里再 spawn,孙子的记录挂到最外层那张卡下', async () => {
    const r = rig()
    await spawned(r)
    r.c().send(child('item/completed', { item: spawnItem('completed', ['G1'], 'SP2', 'C1') }))
    await tick()
    r.c().send(child('item/completed', { item: msg('g1', '孙子说') }, 'G1'))
    await until(() => of(r, 'subagent').some((e) => e.entry.text === '孙子说'))
    expect(of(r, 'subagent').find((e) => e.entry.text === '孙子说')!.parentToolUseId).toBe('SP1')
    expect(of(r, 'subtask').filter((e) => e.phase === 'started').map((e) => [e.taskId, e.toolUseId])).toEqual([
      ['C1', 'SP1'],
      ['G1', 'SP1']
    ])
  })

  it('wait / closeAgent 有人话标题,结果带各子代理的状态和最后那句话', async () => {
    const r = rig()
    await spawned(r)
    const wait = { ...spawnItem('completed', ['C1'], 'W1'), tool: 'wait', prompt: null, agentsStates: { C1: { status: 'completed', message: 'PONG' } } }
    r.c().send(note('item/started', { item: { ...wait, status: 'inProgress', agentsStates: {} } }))
    r.c().send(note('item/completed', { item: wait }))
    await until(() => of(r, 'tool').some((t) => t.toolUseId === 'W1' && t.status === 'done'))
    const w = of(r, 'tool').filter((t) => t.toolUseId === 'W1')
    expect(w.map((t) => t.label)).toEqual(['等子代理…', '等子代理 ✓'])
    expect(w[1]!.output).toBe('completed:PONG')
  })

  // ── multi-agent v2(OpenAI 模型走这条;12-23 经 litellm 实测 gateway/gpt-6.3-astra,codex-subagents.ts 文件头)
  const v2Item = (kind: string, id = 'call_1', agent = 'C1', path = '/root/pong') => ({
    type: 'subAgentActivity',
    model: kind === 'started' ? 'gpt-x' : null,
    reasoningEffort: null,
    id,
    kind,
    agentThreadId: agent,
    agentPath: path,
    startedAtMs: 1,
    completedAtMs: 1
  })
  async function spawnedV2(r: ReturnType<typeof rig>): Promise<void> {
    await started(r)
    await activate(r)
    r.c().send(note('item/started', { item: v2Item('started') }))
    r.c().send(note('item/completed', { item: v2Item('started') }))
    await tick()
    await tick()
  }
  const v1Starts = (r: ReturnType<typeof rig>, tid: string) => r.sent('turn/start').filter((m) => (m['params'] as Record<string, unknown>)['threadId'] === tid)

  it('v2:subAgentActivity started 画成同一张 Agent 卡、面板一行(说明是 agentPath 的名字);completed 回执不另起卡', async () => {
    const r = rig()
    await spawnedV2(r)
    expect(of(r, 'tool').map((t) => [t.tool, t.status, t.toolUseId])).toEqual([
      ['Agent', 'start', 'call_1'],
      ['Agent', 'done', 'call_1']
    ])
    expect(of(r, 'subtask')[0]).toEqual({ kind: 'subtask', runId: 'r', taskId: 'C1', phase: 'started', toolUseId: 'call_1', description: 'pong', status: 'pending', isBackgrounded: true })
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    r.c().send(child('item/completed', { item: msg('m1', 'PONG') }))
    r.c().send(child('turn/completed', { turn: { id: 'CT1', status: 'completed', error: null, items: [] } }))
    r.c().send(note('item/started', { item: v2Item('completed', 'subagent-completed-CT1') }))
    r.c().send(note('item/completed', { item: v2Item('completed', 'subagent-completed-CT1') }))
    await until(() => of(r, 'subtask').some((e) => e.phase === 'notification'))
    await tick()
    expect(of(r, 'subagent').map((e) => [e.parentToolUseId, e.entry.text])).toEqual([['call_1', 'PONG']])
    expect(of(r, 'subtask').find((e) => e.phase === 'notification')).toMatchObject({ taskId: 'C1', status: 'completed', summary: 'PONG' })
    expect(of(r, 'tool')).toHaveLength(2)
  })

  it('v2:面板停了之后往父那一轮 steer 一句放开 wait,不往子线程补放行轮(v2 子线程不收外部输入)', async () => {
    const r = rig()
    await spawnedV2(r)
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    await tick()
    expect(await r.session.stopTask!('C1')).toEqual({ ok: true })
    expect(r.params('turn/interrupt')).toEqual({ threadId: 'C1', turnId: 'CT1' })
    r.c().send(child('turn/completed', { turn: { id: 'CT1', status: 'interrupted', error: null, items: [] } }))
    await until(() => r.sent('turn/steer').length > 0)
    expect(r.params('turn/steer')).toEqual({ threadId: 'T1', input: [{ type: 'text', text: codexSubagentStopNotice('pong', 'C1'), text_elements: [] }], expectedTurnId: 'U1' })
    expect(v1Starts(r, 'C1')).toEqual([])
    expect(of(r, 'subtask').find((e) => e.phase === 'notification')).toMatchObject({ status: 'stopped' })
  })

  it('v2:父那一轮已经结束就不 steer;孙代理停了也不 steer(它的 wait 在子线程里,插不进去)', async () => {
    const r = rig()
    await spawnedV2(r)
    r.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await tick()
    expect(await r.session.stopTask!('C1')).toEqual({ ok: true })
    r.c().send(child('turn/completed', { turn: { id: 'CT1', status: 'interrupted', error: null, items: [] } }))
    await until(() => of(r, 'subtask').some((e) => e.phase === 'notification'))
    await tick()
    await tick()
    expect(r.sent('turn/steer')).toEqual([])

    const g = rig()
    await spawnedV2(g)
    g.c().send(child('item/completed', { item: v2Item('started', 'call_2', 'G1', '/root/pong/sub') }))
    await tick()
    g.c().send(child('turn/started', { turn: { id: 'GT1' } }, 'G1'))
    await tick()
    expect(await g.session.stopTask!('G1')).toEqual({ ok: true })
    g.c().send(child('turn/completed', { turn: { id: 'GT1', status: 'interrupted', error: null, items: [] } }, 'G1'))
    await until(() => of(g, 'subtask').some((e) => e.phase === 'notification' && e.taskId === 'G1'))
    await tick()
    await tick()
    expect(g.sent('turn/steer')).toEqual([])
    expect(v1Starts(g, 'G1')).toEqual([])
    expect(of(g, 'subtask').find((e) => e.taskId === 'G1' && e.phase === 'started')).toMatchObject({ toolUseId: 'call_1', description: 'sub' })
  })

  it('引擎进程没了:还在跑的子代理标失败、后台点灭', async () => {
    const r = rig()
    await spawned(r)
    r.c().exit(1, null)
    await until(() => of(r, 'subtask').some((e) => e.phase === 'notification'))
    expect(of(r, 'subtask').find((e) => e.phase === 'notification')).toMatchObject({ taskId: 'C1', status: 'failed' })
    expect(of(r, 'bg-tasks').pop()!.tasks).toEqual([])
  })
})

describe('codex-session:密钥 / sudo 的 hook(B7)', () => {
  const HOOKS = { PreToolUse: ['x'], state: {} }
  const CMD = 'echo "$SELENA_SECRET_TOK"'
  function secretsRig(over: Parameters<typeof rig>[0] = {}, host: Partial<CodexSessionSecrets['host']> = {}) {
    const vault = createSecretVault({ remembered: { get: () => null, set: () => true, delete: () => undefined, list: () => [] }, sockDir: '/nonexistent/sv' })
    vault.put('r', 'TOK', 'zq9Secr3tVALUE7731')
    const handlers = new Map<string, CodexHookHandler>()
    const writes: Array<string | undefined> = []
    const secrets: CodexSessionSecrets = {
      vault,
      host: {
        envScript: '/ud/selena-codex-env.sh',
        scriptDir: '/ud',
        hooksConfig: async () => HOOKS,
        verify: async () => true,
        register: (id, _lane, h) => (handlers.set(id, h), () => handlers.delete(id)),
        writeValueFile: (_t, path) => (writes.push(path), path ?? '/v/1'),
        dispose: () => undefined,
        ...host
      }
    }
    const r = rig({ ...over, secrets })
    const hook = async (command: string, p: Partial<Parameters<CodexHookHandler>[0]> = {}): Promise<string> => {
      const h = handlers.get('T1')
      if (!h) throw new Error('没登记')
      const out = (await h({ hook_event_name: 'PreToolUse', session_id: 'T1', turn_id: 'U1', tool_name: 'Bash', tool_use_id: 'c1', cwd: '/w', tool_input: { command }, ...p }, new AbortController().signal)) as {
        hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { command?: string } }
      }
      return out.hookSpecificOutput?.updatedInput?.command ?? out.hookSpecificOutput?.permissionDecision ?? 'pass'
    }
    const approve = (id: number, command: string, p: Record<string, unknown> = {}) =>
      r.serverRequest(id, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c1', cwd: '/w', command, ...p })
    return { ...r, r, hook, approve, handlers, writes }
  }
  const go = async (x: ReturnType<typeof secretsRig>): Promise<void> => {
    await started(x.r)
    await activate(x.r)
  }
  const notices = (x: { events: AgentEvent[] }) => x.events.filter((e): e is Extract<AgentEvent, { kind: 'notice' }> => e.kind === 'notice')

  it('hooks 和 mcp_servers 并进同一个 config;没接密钥时 config 里没有 hooks', async () => {
    const mcp: SessionMcpOpener = async () => ({ servers: [{ key: 'selena', url: 'http://h', headers: {} }], close: () => undefined })
    const x = secretsRig({ mcp })
    await started(x.r)
    expect(x.params('thread/start')['config']).toEqual({ mcp_servers: { selena: { url: 'http://h', http_headers: {}, tool_timeout_sec: MCP_TOOL_TIMEOUT_SEC } }, hooks: HOOKS })
    const y = secretsRig({ config: { resume: 'T1' } })
    await started(y.r)
    expect(y.params('thread/resume')['config']).toEqual({ hooks: HOOKS })
    const z = rig()
    await started(z)
    expect(z.params('thread/start')).not.toHaveProperty('config')
  })

  it('hook 里判过的那条:审批直接过、不判第二遍;界面从头到尾是原命令', async () => {
    const x = secretsRig()
    await go(x)
    const rewritten = await x.hook(CMD)
    expect(rewritten).toContain('__selena_vf=')
    expect(x.calls.map((c) => c.input)).toEqual([{ command: CMD }])
    expect(await x.approve(1, `/bin/bash -lc '${rewritten.replace(/'/g, `'"'"'`)}'`)).toMatchObject({ result: { decision: 'accept' } })
    expect(x.calls).toHaveLength(1)
    x.c().send(note('item/started', { item: cmdItem('c1', rewritten) }))
    x.c().send(note('item/completed', { item: { ...cmdItem('c1', rewritten), status: 'completed', exitCode: 0, aggregatedOutput: 'ok' } }))
    await until(() => x.events.filter((e) => e.kind === 'tool').length === 2)
    expect(JSON.stringify(x.events)).not.toContain('__selena_vf')
    expect(x.events.find((e) => e.kind === 'tool')).toMatchObject({ detail: expect.stringContaining(CMD) })
  })

  it('沙箱外重跑(同一条目又来一次):按原命令重新判,批了补值、不批就拒', async () => {
    let allow = true
    const x = secretsRig({ decide: () => allow })
    await go(x)
    const rewritten = await x.hook(CMD)
    await x.approve(1, rewritten)
    const retry = { approvalId: 'sandbox-retry:1', reason: 'command failed; retry without sandbox?' }
    expect(await x.approve(2, rewritten, retry)).toMatchObject({ result: { decision: 'accept' } })
    expect(x.calls[1]?.input).toEqual({ command: CMD, description: retry.reason })
    expect(x.writes).toEqual([undefined, '/v/1'])
    allow = false
    expect(await x.approve(3, rewritten, retry)).toMatchObject({ result: { decision: 'decline' } })
    // 拒了就收掉:再来也不认了,哪怕这次会批。
    allow = true
    expect(await x.approve(4, rewritten)).toMatchObject({ result: { decision: 'decline' } })
  })

  it('同一条目换了命令:不借 hook 那次批准的光 —— 带密钥的直接拒,不带的按实际命令判', async () => {
    const x = secretsRig({ decide: (c) => !String(c.input['command']).includes('rm') })
    await go(x)
    const rewritten = await x.hook(CMD)
    expect(await x.approve(1, `${rewritten}; rm -rf /`)).toMatchObject({ result: { decision: 'decline' } })
    expect(x.calls).toHaveLength(1)
    expect(await x.approve(2, 'rm -rf /')).toMatchObject({ result: { decision: 'decline' } })
    expect(x.calls[1]?.input).toMatchObject({ command: 'rm -rf /' })
  })

  it('引用了密钥却没经过 hook:拒掉并说一声,不问人(没接密钥的会话也一样)', async () => {
    const x = secretsRig()
    await go(x)
    expect(await x.approve(1, `bash -lc '${CMD}'`)).toMatchObject({ result: { decision: 'decline' } })
    const y = rig()
    await started(y)
    expect(await y.serverRequest(1, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c1', cwd: '/w', command: CMD })).toMatchObject({ result: { decision: 'decline' } })
    expect([x.calls, y.calls]).toEqual([[], []])
    expect(notices(x)[0]?.text).toContain('没经过 Selena 的注入')
    expect(notices(y)[0]?.text).toContain('没经过 Selena 的注入')
  })

  it('hook 里拒掉:Codex 不发条目,补一张失败的 Bash 卡', async () => {
    const x = secretsRig({ decide: () => false })
    await go(x)
    expect(await x.hook(CMD)).toBe('deny')
    expect(x.events.filter((e) => e.kind === 'tool')).toMatchObject([
      { toolUseId: 'c1', tool: 'Bash', status: 'start', detail: expect.stringContaining(CMD) },
      { toolUseId: 'c1', status: 'done', isError: true, output: '用户拒绝了这条命令。' }
    ])
  })

  it('hook 挂不上 / 没受信:说一声,这一轮照跑', async () => {
    const x = secretsRig({}, { hooksConfig: async () => Promise.reject(new Error('旧版本')) })
    await started(x.r)
    expect(x.params('thread/start')).not.toHaveProperty('config')
    expect(x.handlers.size).toBe(0)
    expect(notices(x)).toMatchObject([{ level: 'warn', detail: '旧版本' }])
    const y = secretsRig({}, { verify: async () => false })
    await started(y.r)
    expect(notices(y)).toHaveLength(1)
    expect(y.sent('turn/start')).toHaveLength(1)
  })

  it('一轮结束后不再认那一轮判过的;会话关掉就撤登记', async () => {
    const x = secretsRig()
    await go(x)
    const rewritten = await x.hook(CMD)
    x.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => x.events.some((e) => e.kind === 'busy' && !e.busy))
    expect(await x.approve(1, rewritten)).toMatchObject({ result: { decision: 'decline' } })
    x.session.end()
    expect(x.handlers.size).toBe(0)
    const y = secretsRig()
    await go(y)
    expect(y.handlers.size).toBe(1)
    y.c().exit(null, 'SIGKILL')
    await until(() => y.events.some((e) => e.kind === 'busy' && !e.busy))
    expect(y.handlers.size).toBe(0)
  })

  it('停止:正挂着的卡撤掉', async () => {
    let card: AbortSignal | undefined
    const x = secretsRig({ decide: (c) => ((card = c.signal), true) })
    await go(x)
    await x.hook(CMD)
    expect(card?.aborted).toBe(false)
    await x.session.interrupt()
    expect(card?.aborted).toBe(true)
  })

  it('子代理:hook 走父会话登记的那一头;父那一轮结束不收它的;拒掉的进它自己的嵌套记录', async () => {
    let allow = true
    const x = secretsRig({ decide: () => allow })
    await go(x)
    const spawn = (status: string, ids: string[]) => ({ type: 'collabAgentToolCall', id: 'SP1', tool: 'spawnAgent', status, senderThreadId: 'T1', receiverThreadIds: ids, prompt: '干活', model: '', reasoningEffort: null, agentsStates: {}, startedAtMs: 1, completedAtMs: null })
    const child = (method: string, p: Record<string, unknown>) => ({ method, params: { threadId: 'C1', turnId: 'CT1', ...p } })
    x.c().send(note('item/completed', { item: spawn('completed', ['C1']) }))
    x.c().send(child('turn/started', { turn: { id: 'CT1' } }))
    await until(() => x.events.some((e) => e.kind === 'subtask' && e.status === 'running'))
    const rewritten = await x.hook(CMD, { turn_id: 'CT1', tool_use_id: 'k1' })
    x.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => x.events.some((e) => e.kind === 'busy' && !e.busy))
    const ask = (id: number) => x.serverRequest(id, 'item/commandExecution/requestApproval', { threadId: 'C1', turnId: 'CT1', itemId: 'k1', cwd: '/w', command: rewritten })
    expect(await ask(1)).toMatchObject({ result: { decision: 'accept' } })
    x.c().send(child('item/started', { item: cmdItem('k1', rewritten) }))
    await until(() => x.events.some((e) => e.kind === 'subagent'))
    expect(JSON.stringify(x.events)).not.toContain('__selena_vf')
    allow = false
    await x.hook(CMD, { turn_id: 'CT1', tool_use_id: 'k2' })
    expect(x.events.filter((e) => e.kind === 'tool' && e.tool === 'Bash')).toHaveLength(0)
    expect(x.events.some((e) => e.kind === 'subagent' && e.entry.kind === 'tool' && e.entry.toolUseId === 'k2' && e.entry.isError)).toBe(true)
    allow = true
    x.c().send(child('turn/completed', { turn: { id: 'CT1', status: 'completed', error: null, items: [] } }))
    await until(() => x.events.some((e) => e.kind === 'subtask' && e.phase === 'notification'))
    expect(await ask(2)).toMatchObject({ result: { decision: 'decline' } })
    expect(x.writes).toHaveLength(1)
  })
})

describe('codex-session:用户配的那些 + 看门狗 + 整理(12-23)', () => {
  const notices = (r: { events: AgentEvent[] }) => r.events.filter((e): e is Extract<AgentEvent, { kind: 'notice' }> => e.kind === 'notice')
  const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

  it('threadConfig 并进开线程的 config(和 mcp_servers 并列)', async () => {
    const mcp: SessionMcpOpener = async () => ({ servers: [{ key: 'selena', url: 'http://h', headers: {} }], close: () => undefined })
    const r = rig({ mcp, deps: { threadConfig: { web_search: 'disabled' } } })
    await started(r)
    expect(r.params('thread/start')['config']).toMatchObject({ web_search: 'disabled', mcp_servers: { selena: {} } })
  })

  it('自定义命令:进补全列表,发出去是展开后的正文', async () => {
    const r = rig({ responders: { 'skills/list': () => ({ __error: '没有这个方法' }) }, deps: { commands: [{ slug: 'ship', description: '发版', body: '发 $ARGUMENTS 版' }] } })
    await started(r, '/ship 1.2')
    expect(JSON.stringify(r.params('turn/start')['input'])).toContain('发 1.2 版')
    await until(() => r.events.some((e) => e.kind === 'commands'))
    expect(JSON.stringify(r.events.find((e) => e.kind === 'commands'))).toContain('"ship"')
  })

  it('提问工具关掉:不弹卡,按没回答回', async () => {
    let asked = 0
    const r = rig({ deps: { noAsk: true }, answer: async () => (asked++, { kind: 'cancel' }) })
    await started(r)
    const out = await r.serverRequest(9, 'item/tool/requestUserInput', { threadId: 'T1', turnId: 'U1', itemId: 'q', questions: [{ id: 'a', header: 'h', question: 'q?', isOther: false, isSecret: false, options: null }] })
    expect([out['result'], asked]).toEqual([{ answers: {} }, 0])
  })

  it('待办:主线程的清单按 turnId 留底,子线程的不留', async () => {
    const noted: unknown[] = []
    const r = rig({ deps: { plans: { note: (id, t) => noted.push([id, t]) } } })
    await started(r)
    await activate(r)
    r.c().send(note('turn/plan/updated', { explanation: null, plan: [{ step: '一', status: 'inProgress' }] }))
    r.c().send(note('turn/plan/updated', { threadId: 'C9', turnId: 'X', explanation: null, plan: [{ step: '子', status: 'pending' }] }))
    await until(() => r.events.some((e) => e.kind === 'todos'))
    await tick()
    expect(noted).toEqual([['U1', [expect.objectContaining({ content: '一', status: 'in_progress' })]]])
  })

  it('用户 hook:没接密钥也挂得上、只走 user 通道;会话结束跑 SessionEnd', async () => {
    const lanes: string[] = []
    const plans: unknown[] = []
    const ran: string[] = []
    const host = {
      hooksConfig: async (_e: unknown, _c: string, plan: unknown) => (plans.push(plan), { Stop: ['x'] }),
      verify: async () => true,
      register: (id: string, lane: string) => (lanes.push(`${lane}:${id}`), () => lanes.push(`off ${lane}:${id}`))
    } as unknown as CodexSessionSecrets['host']
    const list = [
      { event: 'Stop', command: 'a' },
      { event: 'SessionEnd', command: 'bye' }
    ]
    const r = rig({ deps: { userHooks: { host, list, run: async (c, _cwd, json) => (ran.push(`${c} ${(JSON.parse(json) as { session_id: string }).session_id}`), '') } } })
    await started(r)
    expect(plans).toEqual([{ gate: false, events: ['Stop'] }])
    expect(r.params('thread/start')['config']).toEqual({ hooks: { Stop: ['x'] } })
    r.session.end()
    await tick()
    expect(lanes).toEqual(['user:T1', 'off user:T1'])
    expect(ran).toEqual(['bye T1'])
  })

  it('用户 hook 挂不上:说一声,密钥那一对照挂', async () => {
    const lanes: string[] = []
    const host = {
      hooksConfig: async (_e: unknown, _c: string, plan: { events: string[] }) => {
        if (plan.events.length > 0) throw new Error('unknown event')
        return { PreToolUse: ['x'] }
      },
      verify: async () => true,
      register: (_id: string, lane: string) => (lanes.push(lane), () => undefined)
    } as unknown as CodexSessionSecrets['host']
    const vault = createSecretVault({ remembered: { get: () => null, set: () => true, delete: () => undefined, list: () => [] }, sockDir: '/nonexistent/sv' })
    const r = rig({ secrets: { vault, host }, deps: { userHooks: { host, list: [{ event: 'Stop', command: 'a' }], run: async () => '' } } })
    await started(r)
    expect(r.params('thread/start')['config']).toEqual({ hooks: { PreToolUse: ['x'] } })
    expect(lanes).toEqual(['gate'])
    expect(notices(r).map((n) => n.text)).toEqual([expect.stringContaining('用户 hooks')])
  })

  it('看门狗:发出去迟迟没动静就说一声,点名网关地址;有动静不说', async () => {
    const r = rig({ deps: { stallMs: 30, baseUrl: () => 'http://gw.example:4000/v1' } })
    await started(r)
    await wait(80)
    expect(notices(r)[0].text).toContain('gw.example')
    const q = rig({ deps: { stallMs: 60 } })
    await started(q)
    await activate(q)
    q.c().send(note('item/agentMessage/delta', { itemId: 'm', delta: '在' }))
    await wait(120)
    expect(notices(q)).toEqual([])
  })

  it('看门狗:等人批卡的时候不催', async () => {
    let release = (): void => undefined
    const held = new Promise<void>((done) => (release = done))
    const broker = { decide: async (c: { input: Record<string, unknown> }) => (await held, { behavior: 'allow', updatedInput: c.input, via: 'card', forceAsk: false }), allowAllReversible: false } as unknown as ApprovalBroker
    const r = rig({ deps: { stallMs: 60, broker } })
    await started(r)
    const reply = r.serverRequest(5, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c1', cwd: '/w', command: 'ls' })
    await wait(120)
    expect(notices(r)).toEqual([])
    release()
    await reply
  })

  it('整理:开始带预计时长,完成记一次耗时;中途进程没了要收掉、不记', async () => {
    const took: number[] = []
    const compactTiming = { etaMs: () => 45_000, note: (ms: number) => void took.push(ms) }
    const compacting = (r: { events: AgentEvent[] }) => r.events.filter((e) => e.kind === 'compacting')
    const r = rig({ deps: { compactTiming } })
    await started(r)
    await activate(r)
    r.c().send(note('item/started', { item: { type: 'contextCompaction', id: 'k' } }))
    await until(() => compacting(r).length === 1)
    expect(compacting(r)[0]).toMatchObject({ active: true, etaMs: 45_000 })
    r.c().send(note('item/completed', { item: { type: 'contextCompaction', id: 'k' } }))
    await until(() => compacting(r).length === 2)
    expect(compacting(r)[1]).toMatchObject({ active: false })
    expect(took).toHaveLength(1)

    const q = rig({ deps: { compactTiming } })
    await started(q)
    await activate(q)
    q.c().send(note('item/started', { item: { type: 'contextCompaction', id: 'k' } }))
    await until(() => compacting(q).length === 1)
    q.c().exit(1, null)
    await until(() => compacting(q).length === 2)
    expect(compacting(q)[1]).toMatchObject({ active: false, ok: false })
    expect(took).toHaveLength(1)
  })
})

describe('codex-session:关掉再开同一段(同一个 app-server 进程)', () => {
  const CLEAN = 'thread/backgroundTerminals/clean'
  const WATCH = new Set(['turn/interrupt', CLEAN, 'thread/unsubscribe', 'thread/resume'])
  const order = (r: ReturnType<typeof rig>): string[] => (r.children.flatMap((c) => c.lines) as Record<string, unknown>[]).map((l) => String(l['method'])).filter((m) => WATCH.has(m))
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await tick()
  }

  it('★ 续聊先放掉旧线程再 resume:还装着的话新的 MCP 端点不生效,工具全部失败', async () => {
    const r = rig({ config: { resume: 'T1' } })
    await started(r)
    expect(order(r)).toEqual(['thread/unsubscribe', 'thread/resume'])
    expect(r.params('thread/unsubscribe')).toEqual({ threadId: 'T1' })
    // 新对话没有旧线程可放
    const fresh = rig()
    await started(fresh)
    expect(order(fresh)).toEqual([])
  })

  it('★ 放旧线程出错、或者一直没回:照样接上', async () => {
    const bad = rig({ config: { resume: 'T1' }, responders: { 'thread/unsubscribe': () => ({ __error: 'no' }) } })
    await started(bad)
    expect(bad.session.sessionId()).toBe('T1')
    expect(bad.kinds()).not.toContain('notice')

    const mute = rig({ config: { resume: 'T1' }, responders: { 'thread/unsubscribe': () => 'hold' }, deps: { releaseWaitMs: 20 } })
    mute.session.send('hi')
    await settle()
    expect(mute.sent('thread/resume')).toHaveLength(0)
    await new Promise((done) => setTimeout(done, 40))
    await until(() => mute.sent('turn/start').length > 0)
  })

  it('★ 回合跑着时关:先停,停的回包到了再清它的命令(先清会漏掉刚批准的那条),最后放线程', async () => {
    const r = rig({ responders: { 'turn/interrupt': () => 'hold', [CLEAN]: () => 'hold' } })
    await started(r)
    await activate(r)
    r.session.end()
    await settle()
    expect(order(r)).toEqual(['turn/interrupt'])
    r.reply('turn/interrupt')
    await until(() => r.sent(CLEAN).length > 0)
    expect(r.params(CLEAN)).toEqual({ threadId: 'T1' })
    await settle()
    expect(order(r)).toEqual(['turn/interrupt', CLEAN])
    r.reply(CLEAN)
    await until(() => r.sent('thread/unsubscribe').length > 0)
    expect(r.params('thread/unsubscribe')).toEqual({ threadId: 'T1' })
  })

  it('停的时候说回合已经没了:线程照样放;进程没了:不为放线程再起一个', async () => {
    const r = rig({ responders: { 'turn/interrupt': () => ({ __error: 'no active turn' }), [CLEAN]: () => ({ __error: 'unknown method' }) } })
    await started(r)
    await activate(r)
    r.session.end()
    await until(() => r.sent('thread/unsubscribe').length > 0)
    expect(order(r)).toEqual(['turn/interrupt', CLEAN, 'thread/unsubscribe'])

    const dead = rig({ responders: { 'turn/interrupt': () => 'hold' } })
    await started(dead)
    await activate(dead)
    dead.session.end()
    await until(() => dead.sent('turn/interrupt').length > 0)
    dead.c().exit(1, null)
    await settle()
    expect(dead.children).toHaveLength(1)
  })

  // 停的回包先到、尾巴后到:这时候没有会话认领,引擎替它攒着;重开的那段一登记就会全收到。
  it('★ 关掉之后旧回合晚到的字,不进重开的那一段', async () => {
    const r = rig()
    await started(r)
    await activate(r)
    r.session.end()
    await until(() => r.sent('thread/unsubscribe').length > 0)
    await settle()
    r.c().send(note('item/agentMessage/delta', { itemId: 'old', delta: '上一轮没说完的' }))
    await settle()
    const again = r.reopen()
    again.session.send('接着来')
    await until(() => r.sent('turn/start').length === 2)
    await settle()
    expect(JSON.stringify(again.events)).not.toContain('上一轮没说完的')
  })

  it('★ 关掉马上重开:resume 排在停回合、放线程的后面', async () => {
    const r = rig({ responders: { 'turn/interrupt': () => 'hold', 'thread/unsubscribe': () => 'hold' } })
    await started(r)
    await activate(r)
    r.session.end()
    const again = r.reopen()
    again.session.send('接着来')
    await settle()
    expect(order(r)).toEqual(['turn/interrupt'])
    r.reply('turn/interrupt')
    await settle()
    expect(order(r)).toEqual(['turn/interrupt', CLEAN, 'thread/unsubscribe'])
    r.reply('thread/unsubscribe')
    await until(() => r.sent('thread/unsubscribe').length === 2) // 它自己接回之前那一次
    expect(r.sent('thread/resume')).toHaveLength(0)
    r.reply('thread/unsubscribe', {}, 1)
    await until(() => r.sent('thread/resume').length > 0)
    await until(() => again.session.sessionId() === 'T1')
  })

  it('停的回包一直不来:等到上限就接上,不永远卡着', async () => {
    const r = rig({ responders: { 'turn/interrupt': () => 'hold' } })
    await started(r)
    await activate(r)
    r.session.end()
    const again = r.reopen({ releaseWaitMs: 20 })
    again.session.send('接着来')
    await settle()
    expect(r.sent('thread/resume')).toHaveLength(0)
    await new Promise((done) => setTimeout(done, 40))
    await until(() => again.session.sessionId() === 'T1')
  })

  it('等着的时候又关了:不再去 resume', async () => {
    const r = rig({ responders: { 'turn/interrupt': () => 'hold' } })
    await started(r)
    await activate(r)
    r.session.end()
    const again = r.reopen()
    again.session.send('接着来')
    await settle()
    again.session.end()
    r.reply('turn/interrupt')
    await settle()
    expect(r.sent('thread/resume')).toHaveLength(0)
  })

  it('★ 回合发出去还没激活就关、马上重开:等那一轮停掉、放完才接', async () => {
    const r = rig({ responders: { 'turn/interrupt': () => 'hold' } })
    await started(r)
    r.session.end()
    const again = r.reopen()
    again.session.send('接着来')
    await settle()
    expect(order(r)).toEqual([])
    await activate(r)
    expect(order(r)).toEqual(['turn/interrupt'])
    r.reply('turn/interrupt')
    await until(() => again.session.sessionId() === 'T1')
    expect(order(r)).toEqual(['turn/interrupt', CLEAN, 'thread/unsubscribe', 'thread/unsubscribe', 'thread/resume'])
  })

  it('刚说完话同一刻就关(这一轮根本没发):重开不用干等', async () => {
    const r = rig()
    await started(r)
    r.c().send(note('turn/completed', { turn: { id: 'U1', status: 'completed', error: null, items: [] } }))
    await until(() => (r.events[r.events.length - 1] as { busy?: boolean }).busy === false)
    r.session.send('第二句')
    r.session.end()
    const again = r.reopen()
    again.session.send('接着来')
    await until(() => again.session.sessionId() === 'T1')
    expect(r.sent('turn/interrupt')).toHaveLength(0)
  })
})

describe('codex-session:收尾和用量只认当前这一轮', () => {
  const done = (id: string, status = 'completed') => note('turn/completed', { turnId: id, turn: { id, status, error: null, items: [] } })
  const usage = (turnId: string, total: number, last: number) =>
    note('thread/tokenUsage/updated', {
      turnId,
      tokenUsage: {
        total: { totalTokens: total, inputTokens: total, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
        last: { totalTokens: last, inputTokens: last, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
        modelContextWindow: 1000
      }
    })
  const edges = (r: ReturnType<typeof rig>): boolean[] => r.events.flatMap((e) => (e.kind === 'busy' ? [e.busy] : []))
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await tick()
  }

  it('★ 停掉的旧回合晚到的收尾不结束新回合(回包之前、激活之前、激活之后都一样);自己的收尾照常', async () => {
    const r = rig({ responders: { 'turn/start': () => 'hold' } })
    r.session.send('新的一句')
    await until(() => r.sent('turn/start').length > 0)
    r.c().send(done('OLD', 'interrupted'))
    await settle()
    expect(edges(r)).toEqual([true])
    r.reply('turn/start', { turn: { id: 'U1' } })
    await settle()
    r.c().send(done('OLD', 'interrupted'))
    await activate(r)
    r.c().send(done('OLD', 'interrupted'))
    await settle()
    expect(edges(r)).toEqual([true])
    expect(r.kinds()).not.toContain('notice') // 也不冒一句「已停止」
    // 还当它在跑:插话走 steer,不是另开一轮
    r.session.send('补一句')
    await until(() => r.sent('turn/steer').length > 0)
    r.c().send(done('U1'))
    await until(() => edges(r).length === 2)
    expect(edges(r)).toEqual([true, false])
  })

  it('★ 整轮的通知都排在 turn/start 回包前面:内容不丢、收得了尾,之后不留着这一轮的 id', async () => {
    const r = rig({ responders: { 'turn/start': () => 'hold' } })
    r.session.send('hi')
    await until(() => r.sent('turn/start').length > 0)
    const id = r.sent('turn/start')[0]?.['id']
    const chunk = [note('turn/started', { turn: { id: 'U1' } }), note('item/agentMessage/delta', { itemId: 'm', delta: 'yo' }), done('U1'), { id, result: { turn: { id: 'U1' } } }]
    r.c().raw(chunk.map((m) => JSON.stringify(m) + '\n').join(''))
    await until(() => r.kinds().includes('rewindPoint'))
    expect(edges(r)).toEqual([true, false])
    expect(r.events).toContainEqual({ kind: 'assistant-delta', runId: 'r', text: 'yo' })
    // 留着的话,关会话会去等一轮不会再来的 turn/started,重开就得干等
    r.session.end()
    const again = r.reopen()
    again.session.send('接着来')
    await until(() => again.session.sessionId() === 'T1')
  })

  it('没有 turn/started、收尾又比回包先处理到:知道是自己的之后补上,不会一直转', async () => {
    const r = rig({ responders: { 'turn/start': () => 'hold' } })
    r.session.send('hi')
    await until(() => r.sent('turn/start').length > 0)
    r.c().send(done('OLD', 'interrupted'))
    r.c().send(done('U1', 'interrupted'))
    await settle()
    expect(edges(r)).toEqual([true])
    r.reply('turn/start', { turn: { id: 'U1' } })
    await until(() => edges(r).length === 2)
    expect(r.events.filter((e) => e.kind === 'notice')).toHaveLength(1)
  })

  it('★ 评审收尾报的是 review/start 回包那个 id(实测):认;回包和收尾同一块到也认;别的回合的不认', async () => {
    const r = rig({ responders: { 'thread/settings/update': () => ({}), 'review/start': () => 'hold' } })
    r.session.send('/review')
    await until(() => r.sent('review/start').length > 0)
    await activate(r, 'REAL')
    r.c().send(done('OLD', 'interrupted'))
    await settle()
    expect(edges(r)).toEqual([true])
    const id = r.sent('review/start')[0]?.['id']
    r.c().raw([{ id, result: { turn: { id: 'R' }, reviewThreadId: 'T1' } }, done('R')].map((m) => JSON.stringify(m) + '\n').join(''))
    await until(() => edges(r).length === 2)
  })

  it('★ 接回对话时重报的旧用量:不算进这一轮;这一轮自己的照算', async () => {
    const r = rig({ responders: { 'turn/start': () => 'hold' } })
    r.session.send('hi')
    await until(() => r.sent('turn/start').length > 0)
    r.c().send(usage('OLD', 1000, 400))
    await settle()
    expect((await r.session.getContextUsage?.())?.totalTokens).toBe(400) // 上下文占用照样更新
    r.reply('turn/start', { turn: { id: 'U1' } })
    await activate(r)
    r.c().send(usage('U1', 1100, 100))
    r.c().send(done('U1'))
    await until(() => r.kinds().includes('usage'))
    expect(r.events.find((e) => e.kind === 'usage')).toMatchObject({ turnTokens: 100, sessionTokens: 1100, contextTokens: 100 })
  })

  it('★ 接回之后这一轮一条用量都没来(请求前就停了):记 0,不把以前的累计算成这一轮的', async () => {
    const r = rig()
    await started(r)
    r.c().send(usage('OLD', 1000, 400))
    await activate(r)
    r.c().send(done('U1', 'interrupted'))
    await until(() => r.kinds().includes('usage'))
    expect(r.events.find((e) => e.kind === 'usage')).toMatchObject({ turnTokens: 0, sessionTokens: 1000 })
  })
})
