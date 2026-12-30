// P4-7(2026-09-06):`agent:prompt-resolved` / `agent:tab-created` 以前是
// `(_e, value) => fn(value)` —— 类型标注哄的是 tsc,IPC 那头真给的是 `unknown`,形状漂了
// (main 那边改了字段名/换了个版本)渲染层拿到的就是 `undefined.xxx` 那种运行时炸裂,
// 而不是一次"认不出、丢掉"的静默降级(同 onHostExecTab 已经在守的那份规矩)。
//
// 这支测试只钉这两个纯函数,不 mock `electron` 走 createAgentApi() 的完整桥 —— 逻辑全在这
// 两个函数里,桥本身只是把它们接到 ipcRenderer.on 上,零逻辑,不值得为它搭一套 mock。
import { describe, expect, it } from 'vitest'
import {
  coerceHostExecTab,
  coerceHostSync,
  coerceLiveLevels,
  coerceLivePrompts,
  coerceLiveSessions,
  coercePromptResolved,
  coerceTabCreatedStub,
  coerceTabMetaNote
} from './agent'

describe('coercePromptResolved', () => {
  it('requestId/by 都齐、都是字符串才收', () => {
    expect(coercePromptResolved({ requestId: 'p1', by: 'phone' })).toEqual({ requestId: 'p1', by: 'phone' })
  })

  it('缺字段或类型不对 ⇒ 拒', () => {
    expect(coercePromptResolved({ requestId: 'p1' })).toBeNull()
    expect(coercePromptResolved({ by: 'phone' })).toBeNull()
    expect(coercePromptResolved({ requestId: 42, by: 'phone' })).toBeNull()
  })

  it('压根不是对象 ⇒ 拒,而不是抛', () => {
    for (const junk of [null, undefined, 'p1', 42, []]) expect(coercePromptResolved(junk)).toBeNull()
  })

  // 2026-10-15:方案确认(`tab.plan`)靠这个字段分清「批准」和「要求调整」,少了它就只能
  // 把别的屏幕批过的方案一律撤卡、读不出批的是哪一种(App.tsx 的 offResolved)。
  it('behavior 是字符串才带上;缺席/类型不对就不留这个键', () => {
    expect(coercePromptResolved({ requestId: 'p1', by: 'answered', behavior: 'allow' })).toEqual({
      requestId: 'p1',
      by: 'answered',
      behavior: 'allow'
    })
    expect(coercePromptResolved({ requestId: 'p1', by: 'aborted' })).toEqual({ requestId: 'p1', by: 'aborted' })
    expect(coercePromptResolved({ requestId: 'p1', by: 'answered', behavior: 7 })).toEqual({ requestId: 'p1', by: 'answered' })
  })
})

describe('coerceTabCreatedStub', () => {
  it('id/projectId 都齐、都是字符串才收', () => {
    expect(coerceTabCreatedStub({ id: 't1', projectId: 'proj1' })).toEqual({ id: 't1', projectId: 'proj1' })
  })

  it('缺字段或类型不对 ⇒ 拒', () => {
    expect(coerceTabCreatedStub({ id: 't1' })).toBeNull()
    expect(coerceTabCreatedStub({ projectId: 'proj1' })).toBeNull()
    expect(coerceTabCreatedStub({ id: 't1', projectId: 42 })).toBeNull()
  })

  it('压根不是对象 ⇒ 拒,而不是抛', () => {
    for (const junk of [null, undefined, 't1', 42, []]) expect(coerceTabCreatedStub(junk)).toBeNull()
  })

  // 没窗口时跑过的那段:sessionId 要跟着认领落进 tabs[],否则桌面上再说一句是空会话。
  it('sessionId 带着就收;空串 / 不是字符串 ⇒ 丢这个字段,整条照收', () => {
    expect(coerceTabCreatedStub({ id: 't1', projectId: 'p', sessionId: 's-1' })).toEqual({ id: 't1', projectId: 'p', sessionId: 's-1' })
    expect(coerceTabCreatedStub({ id: 't1', projectId: 'p', sessionId: '' })).toEqual({ id: 't1', projectId: 'p' })
    expect(coerceTabCreatedStub({ id: 't1', projectId: 'p', sessionId: 7 })).toEqual({ id: 't1', projectId: 'p' })
  })

  it('past 同上:形状对就收(只留这两样),不对丢这个字段', () => {
    const base = { id: 't1', projectId: 'p' }
    expect(coerceTabCreatedStub({ ...base, past: { sessionId: 's', items: 4, x: 1 } })).toEqual({ ...base, past: { sessionId: 's', items: 4 } })
    for (const past of [{ sessionId: '', items: 4 }, { sessionId: 's', items: 1.5 }, { sessionId: 's' }, 's', null])
      expect(coerceTabCreatedStub({ ...base, past })).toEqual(base)
  })

  it('title 同上:带着就收,形状不对丢这个字段', () => {
    expect(coerceTabCreatedStub({ id: 't1', projectId: 'p', title: '查日志' })).toEqual({ id: 't1', projectId: 'p', title: '查日志' })
    expect(coerceTabCreatedStub({ id: 't1', projectId: 'p', title: 0 })).toEqual({ id: 't1', projectId: 'p' })
  })
})

describe('coerceTabMetaNote —— 没窗口时换上的会话 id / 标题', () => {
  it('id + 至少一个非空字段才收,多余字段丢掉', () => {
    expect(coerceTabMetaNote({ id: 't1', sessionId: 's-1', x: 1 })).toEqual({ id: 't1', sessionId: 's-1' })
    expect(coerceTabMetaNote({ id: 't1', title: '标题' })).toEqual({ id: 't1', title: '标题' })
    expect(coerceTabMetaNote({ id: 't1', sessionId: 's-1', title: '标题' })).toEqual({ id: 't1', sessionId: 's-1', title: '标题' })
  })

  it('一个字段形状不对 ⇒ 丢那个字段(sessionId 会原样变成下一轮的 resume)', () => {
    expect(coerceTabMetaNote({ id: 't1', sessionId: 7, title: '标题' })).toEqual({ id: 't1', title: '标题' })
  })

  it('没 id、两个字段都没有 / 都空、不是对象 ⇒ 整条丢', () => {
    for (const junk of [{ id: 't1' }, { sessionId: 's' }, { id: 't1', sessionId: '', title: '' }, { id: '', sessionId: 's' }, { id: 't1', sessionId: 7 }, null, 's', []])
      expect(coerceTabMetaNote(junk)).toBeNull()
  })
})

describe('coerceHostExecTab', () => {
  const full = {
    termId: 'hostexec-t1-3',
    projectId: 'proj1',
    runId: 't1',
    command: 'npm run build',
    label: 'npm run build',
    kind: 'test',
    longRunning: false
  }

  it('全字段原样过', () => {
    expect(coerceHostExecTab(full)).toEqual(full)
  })

  it('termId 缺席/空串 ⇒ 拒(挂在空 id 上的面板永远是黑的)', () => {
    expect(coerceHostExecTab({ ...full, termId: '' })).toBeNull()
    expect(coerceHostExecTab({ ...full, termId: 42 })).toBeNull()
  })

  it('runId/command 缺席 ⇒ 退回空串,不整条丢掉', () => {
    const { runId: _r, command: _c, ...old } = full
    expect(coerceHostExecTab(old)).toEqual({ ...full, runId: '', command: '' })
    // 类型漂了也一样降级 —— 少一次联动好过让那一路 pty 在界面上整个消失。
    expect(coerceHostExecTab({ ...full, runId: 7, command: null })).toEqual({ ...full, runId: '', command: '' })
  })

  it('longRunning 只认真正的 true', () => {
    expect(coerceHostExecTab({ ...full, longRunning: 'yes' })?.longRunning).toBe(false)
    expect(coerceHostExecTab({ ...full, longRunning: true })?.longRunning).toBe(true)
  })

  it('压根不是对象 ⇒ 拒,而不是抛', () => {
    for (const junk of [null, undefined, 'x', 42, []]) expect(coerceHostExecTab(junk)).toBeNull()
  })
})

describe('coerceHostSync', () => {
  const full = { phase: 'synced', ms: 1234, first: true, runId: 't1', command: 'npm run build' }

  it('全字段原样过', () => {
    expect(coerceHostSync(full)).toEqual(full)
  })

  it('phase 不是那三个之一 ⇒ 整条丢掉(宁可不画,也不画一句看不懂的)', () => {
    for (const p of ['done', '', 42, undefined]) expect(coerceHostSync({ ...full, phase: p })).toBeNull()
  })

  it('三个合法相位都收', () => {
    for (const p of ['syncing', 'synced', 'reused']) expect(coerceHostSync({ ...full, phase: p })?.phase).toBe(p)
  })

  it('ms 不是有限非负数 ⇒ 丢掉这个键,别让 NaN 进 toFixed', () => {
    for (const ms of [NaN, Infinity, -1, '800', null]) expect(coerceHostSync({ ...full, ms })?.ms).toBeUndefined()
    expect(coerceHostSync({ ...full, ms: 0 })?.ms).toBe(0)
  })

  it('first 只认真正的 true,不是 true 就不留这个键', () => {
    expect(coerceHostSync({ ...full, first: 'yes' })?.first).toBeUndefined()
  })

  it('runId/command 缺席 ⇒ 退空串(和 tab 那条同一口径),不整条丢', () => {
    const { runId: _r, command: _c, ...old } = full
    expect(coerceHostSync(old)).toEqual({ ...full, runId: '', command: '' })
  })

  it('压根不是对象 ⇒ 拒,而不是抛', () => {
    for (const junk of [null, undefined, 'x', 42, []]) expect(coerceHostSync(junk)).toBeNull()
  })
})

// S3(2026-11-07):新渲染层 hydrate 完补拉还开着的卡。主进程给的是 pending 表里那几份
// `{ channel, payload }` 原样(和 park 广播出去的是同一份对象),这里按通道分拣、逐张过和
// onPermissionRequest / onQuestion **同一套** guard —— 补拉这条路不能比实时那条宽。
describe('coerceLivePrompts', () => {
  const p = { runId: 't1', requestId: 'r1', tool: 'Bash', title: '删除文件夹', summary: 's', danger: 'irreversible', technical: 'rm -rf x', allowAlways: false }
  const q = { runId: 't2', requestId: 'q1', questions: [] }

  it('按通道分进 perms / asks', () => {
    expect(
      coerceLivePrompts([
        { channel: 'agent:permission-request', payload: p },
        { channel: 'agent:question', payload: q }
      ])
    ).toEqual({ perms: [p], asks: [q] })
  })

  it('别的通道(sudo 密码卡等)一律不收 —— 即使主进程那头哪天放进来了', () => {
    expect(coerceLivePrompts([{ channel: 'sudo-askpass:request', payload: { requestId: 's1', runId: 't1' } }])).toEqual({ perms: [], asks: [] })
  })

  it('形状不对的单张丢掉,不连累同一批里好的那张', () => {
    expect(
      coerceLivePrompts([
        { channel: 'agent:permission-request', payload: { requestId: 'r0' } },
        { channel: 'agent:permission-request', payload: p },
        { channel: 'agent:question', payload: { requestId: 'q0', questions: 'x' } }
      ])
    ).toEqual({ perms: [p], asks: [] })
  })

  // runId 是落到哪条对话的唯一依据;guard 不查它(实时那条路靠 `t.id === req.runId` 自然落空),
  // 补拉这条路要把落不下的报出来,一个非字符串的 runId 会被报成 "undefined",干脆在这儿挡掉。
  it('runId 不是字符串 ⇒ 丢掉', () => {
    expect(coerceLivePrompts([{ channel: 'agent:permission-request', payload: { ...p, runId: 7 } }])).toEqual({ perms: [], asks: [] })
    expect(coerceLivePrompts([{ channel: 'agent:question', payload: { ...q, runId: null } }])).toEqual({ perms: [], asks: [] })
  })

  it('压根不是数组 / 条目不是对象 ⇒ 空的两份,而不是抛', () => {
    for (const junk of [null, undefined, 'x', 42, {}]) expect(coerceLivePrompts(junk)).toEqual({ perms: [], asks: [] })
    expect(coerceLivePrompts([null, 'x', 42])).toEqual({ perms: [], asks: [] })
  })
})

describe('coerceLiveSessions', () => {
  it('坏一条只丢那一条', () => {
    const ok = { runId: 't1', runtime: 'cursor' }
    expect(coerceLiveSessions([ok, null, { ...ok, runId: '' }, { ...ok, runId: 7 }, { ...ok, runtime: 'gemini' }, { runId: 't2' }])).toEqual([ok])
    expect(coerceLiveSessions({ 0: ok })).toEqual([])
  })
})

// `agent:live-levels`(2026-12-01):重载之后把「在跑」「后台还有活」灌回去。坏一条只丢那一条,
// 每条拒收用例只让**一个**字段坏,其余照好的给 —— 否则绿在别的字段上,那道检查删了也照样绿。
describe('coerceLiveLevels', () => {
  const task = { taskId: 'a', taskType: 'local_bash', description: '跑测试' }

  it('好的原样收', () => {
    expect(
      coerceLiveLevels({ busy: [{ runId: 't1', since: 1700 }], bg: [{ runId: 't2', tasks: [task] }] })
    ).toEqual({ busy: [{ runId: 't1', since: 1700 }], bg: [{ runId: 't2', tasks: [task] }] })
  })

  it('整包不是对象 / 两个字段不是数组 ⇒ 空的,不抛', () => {
    for (const junk of [null, undefined, 'x', 42, [], { busy: 'x', bg: {} }]) {
      expect(coerceLiveLevels(junk)).toEqual({ busy: [], bg: [] })
    }
  })

  it('busy:runId 不是非空字符串 ⇒ 丢那一条', () => {
    expect(coerceLiveLevels({ busy: [{ runId: '', since: 1 }, { runId: 7, since: 1 }, { runId: 't1', since: 1 }] }).busy).toEqual([
      { runId: 't1', since: 1 }
    ])
  })

  it('★ busy:since 不是有限正数 ⇒ 整条不要(它是计时器起点,NaN 进去就是「NaN 分钟」)', () => {
    for (const since of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, '1700', undefined]) {
      expect(coerceLiveLevels({ busy: [{ runId: 't1', since }] }).busy).toEqual([])
    }
  })

  it('bg:taskId 不是字符串的那件丢掉,另两个字段缺了退空串', () => {
    expect(
      coerceLiveLevels({ bg: [{ runId: 't1', tasks: [{ taskId: 9 }, null, { taskId: 'b' }, task] }] }).bg
    ).toEqual([{ runId: 't1', tasks: [{ taskId: 'b', taskType: '', description: '' }, task] }])
  })

  it('★ bg:丢完变空的那段整条不要 —— 空清单的意思是"没活",那只有 bg-tasks 电平有资格说', () => {
    expect(coerceLiveLevels({ bg: [{ runId: 't1', tasks: [{ taskId: 9 }] }, { runId: 't2', tasks: [] }] }).bg).toEqual([])
  })

  it('bg:runId 坏了 / tasks 不是数组 ⇒ 丢那一条,不连累别的', () => {
    expect(
      coerceLiveLevels({ bg: [{ runId: '', tasks: [task] }, { runId: 't1', tasks: 'x' }, { runId: 't2', tasks: [task] }] }).bg
    ).toEqual([{ runId: 't2', tasks: [task] }])
  })
})
