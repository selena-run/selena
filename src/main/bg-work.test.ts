// 「名下还有几件后台活」的主进程电平(bg-work.ts)。
//
// 变异验证(都真跑过):
//   · 把 `bg-tasks` 那格改成"只加不减"(去掉 else 分支)→ 「空集 = 全干完了」变红
//   · 把 `session` 那格删掉                          → 「换了 CLI 进程 ⇒ 清零」变红
//   · 把 ambient 过滤去掉                            → 「ambient 不算」变红

import { beforeEach, describe, expect, it } from 'vitest'
import { __resetBgWorkForTest, bgWorkRunIds, bgWorkSnapshot, clearBgWork, hasBgWork, noteBroadcastForBgWork } from './bg-work'

/** 发一条 agent 事件给这个旁听者。 */
function ev(p: Record<string, unknown>): void {
  noteBroadcastForBgWork('agent:event', p)
}

beforeEach(__resetBgWorkForTest)

describe('bg-tasks 电平', () => {
  it('收到一条非空的 ⇒ 这段对话名下有后台活', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }, { taskId: 'b' }] })
    expect(hasBgWork('t1')).toBe(true)
    expect(bgWorkRunIds()).toEqual(['t1'])
  })

  it('★ 空集 = 全干完了 —— 电平是整份替换,不是"只加不减"', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [] })
    expect(hasBgWork('t1')).toBe(false)
    // 归零的那些不该留在 map 里(它会随会话数无限长)。
    expect(bgWorkRunIds()).toEqual([])
  })

  it('整份替换:三件变一件还是"有活",不是累加也不是一减到底', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }, { taskId: 'b' }, { taskId: 'c' }] })
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'c' }] })
    expect(hasBgWork('t1')).toBe(true)
  })

  it('★ ambient 的不算 —— 它是 SDK 说"宿主应当排除在活动指示之外"的杂活', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a', ambient: true }] })
    expect(hasBgWork('t1')).toBe(false)
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a', ambient: true }, { taskId: 'b' }] })
    expect(hasBgWork('t1')).toBe(true)
  })

  it('各段对话各算各的', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'bg-tasks', runId: 't2', tasks: [] })
    expect(hasBgWork('t1')).toBe(true)
    expect(hasBgWork('t2')).toBe(false)
  })

  it('没见过的 runId = 没有后台活(而不是"不知道")', () => {
    expect(hasBgWork('从来没出现过')).toBe(false)
  })
})

describe('★★ session 事件 ⇒ 这一段清零', () => {
  // 电平是**每个 CLI 进程**的,而新进程起来时不会主动发一条空集打底 —— 少了这一格,
  // 上一个进程留下的非零计数永远没人推翻,手机上那条流光会一直亮着。
  it('换了 CLI 进程(session)⇒ 上一个进程留下的后台活清掉', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'session', runId: 't1', sessionId: 's-2' })
    expect(hasBgWork('t1')).toBe(false)
  })

  it('只清它自己那一段,不动别人', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'bg-tasks', runId: 't2', tasks: [{ taskId: 'b' }] })
    ev({ kind: 'session', runId: 't1', sessionId: 's-2' })
    expect(bgWorkRunIds()).toEqual(['t2'])
  })

  // init 每一轮都发:同一个进程新一轮的 session(procStart:false)清掉的话,后台子代理跑着时
  // 追问一句,手机那条流光就熄了 —— 活还在跑,成员不变电平不会再来(2026-10-30)。
  it('★★ 同一进程新一轮(procStart:false)⇒ 不清', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'session', runId: 't1', sessionId: 's-1', procStart: false })
    expect(hasBgWork('t1')).toBe(true)
    ev({ kind: 'session', runId: 't1', sessionId: 's-1', procStart: true })
    expect(hasBgWork('t1')).toBe(false)
  })
})

describe('旁听者的边界 —— 认不出的一律无视,不抛错', () => {
  it('别的频道不看', () => {
    noteBroadcastForBgWork('butler:event', { kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    expect(hasBgWork('t1')).toBe(false)
  })

  it('没有 runId / 载荷是 null / 别的 kind ⇒ 什么都不做', () => {
    noteBroadcastForBgWork('agent:event', null)
    ev({ kind: 'bg-tasks', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'assistant-delta', runId: 't1', text: '嗯' })
    expect(bgWorkRunIds()).toEqual([])
  })

  it('★ tasks 形状不对 ⇒ 当空集,不是维持旧值', () => {
    // 收到 `bg-tasks` 就说明后台状态变了。这时候维持旧值比归零更容易把电平卡在"长亮",
    // 而长亮是说假话 —— 宁可少报。
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'bg-tasks', runId: 't1', tasks: '不是数组' })
    expect(hasBgWork('t1')).toBe(false)
  })

  it('⚠️ 子任务的边沿(subtask)动不了这条电平 —— 两条流不许对账', () => {
    // SDK 明写边沿不保证配对(漏一条终止 bookend 是已知会发生的),那正是桌面那圈图标
    // 之前卡住不消失的根因。这里只认电平。
    ev({ kind: 'subtask', runId: 't1', taskId: 'a', status: 'running' })
    expect(hasBgWork('t1')).toBe(false)
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'subtask', runId: 't1', taskId: 'a', status: 'completed' })
    expect(hasBgWork('t1')).toBe(true)
  })
})

// ★ 控制面确认一段会话彻底没了(窗口关了/项目移除/重新登录拆会话/远程连接判它已死)时调的
// 那一下。这张表唯一的自愈路径是"收到 session 事件"或"收到空集"——两者都要靠那条 CLI
// 进程自己还活着才发得出来。进程已经被判死刑的话,没有它这条记录会一直 >0,直到进程重启。
describe('clearBgWork —— 会话被判定彻底没了时的收尾', () => {
  it('清掉之后这段就没有后台活了', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    expect(hasBgWork('t1')).toBe(true)
    clearBgWork('t1')
    expect(hasBgWork('t1')).toBe(false)
    expect(bgWorkRunIds()).toEqual([])
  })

  it('只清它自己那一段,不动别人', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'bg-tasks', runId: 't2', tasks: [{ taskId: 'b' }] })
    clearBgWork('t1')
    expect(bgWorkRunIds()).toEqual(['t2'])
  })

  it('没有后台活的 runId 清一下也不炸', () => {
    expect(() => clearBgWork('从没出现过')).not.toThrow()
  })
})

// ★ 渲染层重载之后靠它把 `Tab.bgTasks` 灌回去(agent:live-levels)。悬停提示要每件活的描述,
// 所以给的是整份清单,不是件数(2026-12-01:更新后整窗重载,三件后台活从界面上全部消失)。
describe('bgWorkSnapshot —— 给重载后的渲染层灌初值', () => {
  it('★ 给整份非 ambient 清单,字段原样', () => {
    ev({
      kind: 'bg-tasks',
      runId: 't1',
      tasks: [
        { taskId: 'a', taskType: 'local_bash', description: '跑测试' },
        { taskId: 'm', taskType: 'memory', description: '整理记忆', ambient: true },
        { taskId: 'b', taskType: 'local_agent', description: '查日志' }
      ]
    })
    expect(bgWorkSnapshot()).toEqual([
      {
        runId: 't1',
        tasks: [
          { taskId: 'a', taskType: 'local_bash', description: '跑测试' },
          { taskId: 'b', taskType: 'local_agent', description: '查日志' }
        ]
      }
    ])
  })

  it('跟着电平走:整份替换、空集删掉、session(procStart) 清零、clearBgWork 清掉', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }, { taskId: 'b' }] })
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'b' }] })
    ev({ kind: 'bg-tasks', runId: 't2', tasks: [{ taskId: 'c' }] })
    ev({ kind: 'bg-tasks', runId: 't3', tasks: [{ taskId: 'd' }] })
    expect(bgWorkSnapshot().map((s) => [s.runId, s.tasks.map((t) => t.taskId)])).toEqual([
      ['t1', ['b']],
      ['t2', ['c']],
      ['t3', ['d']]
    ])
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [] })
    ev({ kind: 'session', runId: 't2', sessionId: 's', procStart: true })
    clearBgWork('t3')
    expect(bgWorkSnapshot()).toEqual([])
  })

  it('★ 同一进程新一轮(procStart:false)不清 —— 那正是"后台活跑着时追问一句"', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }] })
    ev({ kind: 'session', runId: 't1', sessionId: 's', procStart: false })
    expect(bgWorkSnapshot().map((s) => s.runId)).toEqual(['t1'])
  })

  it('缺字段退空串,不整件丢 —— 件数才是判据,描述只影响措辞', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a' }, null] })
    expect(bgWorkSnapshot()).toEqual([
      {
        runId: 't1',
        tasks: [
          { taskId: 'a', taskType: '', description: '' },
          { taskId: '', taskType: '', description: '' }
        ]
      }
    ])
  })

  it('给的是拷贝:调用方改了不会动到表', () => {
    ev({ kind: 'bg-tasks', runId: 't1', tasks: [{ taskId: 'a', description: '原样' }] })
    const snap = bgWorkSnapshot()
    snap[0].tasks[0].description = '被改了'
    snap[0].tasks.length = 0
    expect(bgWorkSnapshot()[0].tasks).toEqual([{ taskId: 'a', taskType: '', description: '原样' }])
  })
})
