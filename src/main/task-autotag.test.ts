import { describe, it, expect, vi } from 'vitest'
import type { OrgTask } from '../shared/tasks'
// `suggestTags` 2026-09-19 搬去了 shared(详情面板那排「+词」要用同一张表)。
// 测试跟着走,不跟着搬文件:它钉的是"喂给模型的词表怎么长出来",和这条链路是一回事。
import { suggestTags } from '../shared/tasks'
import type { classifySession } from './classify'
import {
  AUTOTAG_FORBID,
  MAX_PER_SWEEP,
  pendingGroups,
  stripUrls,
  sweepAutoTags,
  taskFingerprint,
  taskText
} from './task-autotag'

const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

// ─────────────────────────────────────────────────────────────────────────────
// 自动标签这条链路的判据,全部来自 `e2e/labs/_task-autotag-bench.mjs` 在真语料上量到的东西。
// 这个文件钉的是"那些结论对应的代码行为",离线 bench 钉的是"模型给的结果好不好" —— 两层。
// ─────────────────────────────────────────────────────────────────────────────

const task = (over: Partial<OrgTask> & { id: string; title: string }): OrgTask => ({
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: '2026-09-18T00:00:00.000Z',
  source: { kind: 'feishu-calendar' }, mirror: MEETING_MIRROR,
  ...over
})

const ACTIVE = ['TODO', 'NEXT']

describe('stripUrls（喂给模型之前必须剥掉）', () => {
  // ★★ 这不是省 token:飞书会议链接里带 `disposable_login_token=<base64>`,那是登录票据。
  it('飞书会议链接里的登录票据不会被喂出去', () => {
    const s = stripUrls('会议室 A · https://vc.feishu.cn/j/abc?disposable_login_token=eyJhbGciOi')
    expect(s).not.toContain('disposable_login_token')
    expect(s).not.toContain('http')
    expect(s).toBe('会议室 A')
  })

  it('markdown 链接只留文字 —— 说明里的真信息不能跟着链接一起没了', () => {
    expect(stripUrls('见[排期表](https://x.cn/a) 和 1、mongodb 为什么没采用双写')).toBe(
      '见排期表 和 1、mongodb 为什么没采用双写'
    )
  })
})

describe('taskFingerprint（判过没有）', () => {
  // ★★ 回归:带上 room 的话,同一个周会换间会议室就裂成新指纹,重判一次拿到不同标签,
  //    用户看到的是列表里三条同名会议标签各不相同(实测现场:Q3 攻关项目站会×8/×3/×2)。
  it('换了会议室不算换了一条 —— room / sourceInfo 不进指纹', () => {
    const a = task({ id: 'a', title: 'Q3 攻关项目站会', room: '匹克球(8)', sourceInfo: '链接 A' })
    const b = task({ id: 'b', title: 'Q3 攻关项目站会', room: '紫藤厅(10)', sourceInfo: '链接 B' })
    expect(taskFingerprint(a)).toBe(taskFingerprint(b))
  })

  it('备注不一样就是两条不同的事', () => {
    const a = task({ id: 'a', title: '对齐', notes: '问容量' })
    const b = task({ id: 'b', title: '对齐', notes: '问预算' })
    expect(taskFingerprint(a)).not.toBe(taskFingerprint(b))
  })
})

describe('taskText（喂给模型的正文）', () => {
  it('不给日期 —— 给了只会诱导模型把一次性细节写进标签', () => {
    const s = taskText(task({ id: 'a', title: '周会', scheduled: '2026-09-18T02:00:00.000Z' }))
    expect(s).not.toContain('2026-09-18')
  })

  it('出现 3 次以上说成「周期性例会」,只出现一次说成「一次性」', () => {
    expect(taskText(task({ id: 'a', title: '早会' }), 23)).toContain('周期性例会')
    expect(taskText(task({ id: 'a', title: '聊下云服务费' }), 1)).toContain('一次性')
  })

  it('备注和来源说明里的 URL 在这一层就被剥掉了', () => {
    const s = taskText(
      task({ id: 'a', title: '进度同步', notes: '看 https://x.cn/secret', sourceInfo: 'https://vc.feishu.cn/j/1' })
    )
    expect(s).not.toContain('http')
  })
})

describe('suggestTags（词表自己长出来）', () => {
  // `tags` 刻意不算:那是源头镜像,92/93 条都是 `#会议` —— 正要被 forbid 毙掉的词。
  it('只数 userTags + autoTags,不数镜像的 tags', () => {
    const got = suggestTags([
      task({ id: 'a', title: 'a', tags: ['会议'], userTags: ['容量规划'] }),
      task({ id: 'b', title: 'b', tags: ['会议'], autoTags: ['容量规划', '多云架构'] })
    ])
    expect(got).toEqual(['容量规划', '多云架构'])
  })

  it('按词频排,砍的是最冷的那几个', () => {
    const tasks = [
      task({ id: 'a', title: 'a', userTags: ['热'] }),
      task({ id: 'b', title: 'b', userTags: ['热'] }),
      task({ id: 'c', title: 'c', userTags: ['冷'] })
    ]
    expect(suggestTags(tasks, 1)).toEqual(['热'])
  })

  it('冷启动是空的 —— 那时就落回纯自由档(实测质量已经够用)', () => {
    expect(suggestTags([task({ id: 'a', title: 'a', tags: ['会议'] })])).toEqual([])
  })
})

describe('pendingGroups（还要判哪些）', () => {
  it('同名的归一组,判一次写给每一条', () => {
    const tasks = [
      task({ id: '1', title: '早会' }),
      task({ id: '2', title: '早会' }),
      task({ id: '3', title: '聊下云服务费' })
    ]
    const gs = pendingGroups(tasks, ACTIVE)
    expect(gs).toHaveLength(2)
    expect(gs.find((g) => g.sample.title === '早会')!.ids).toEqual(['1', '2'])
    expect(gs.find((g) => g.sample.title === '早会')!.repeat).toBe(2)
  })

  it('判过的、人打过的都不再判', () => {
    const tasks = [
      task({ id: '1', title: '判过的', autoTags: ['多云架构'] }),
      task({ id: '2', title: '人打过的', userTags: ['容量规划'] })
    ]
    expect(pendingGroups(tasks, ACTIVE)).toEqual([])
  })

  // ★★ 少了这一条,"人把建议全否了"和"从没判过"在数据上一模一样 —— 下一趟又贴回去。
  it('人把建议全否掉之后不会被重新贴回来', () => {
    const tasks = [task({ id: '1', title: '早会', autoTagsRejected: ['进度同步'] })]
    expect(pendingGroups(tasks, ACTIVE)).toEqual([])
  })

  // ★★ 判没判过按**整组**看:新同步进来的下一场「早会」不该让整组重判 —— 重判必然拿到
  //    不同的词(逐条一致性只有 64%),同名待办的标签又会各不相同。
  it('同名的里面只要有一条判过,新来的那条也不重判', () => {
    const tasks = [task({ id: '1', title: '早会', autoTags: ['进度同步'] }), task({ id: '2', title: '早会' })]
    expect(pendingGroups(tasks, ACTIVE)).toEqual([])
  })

  it('已经办掉的不判 —— 92/93 条是会议,历史只会越堆越多', () => {
    const tasks = [task({ id: '1', title: '上周的会', state: 'DONE' })]
    expect(pendingGroups(tasks, ACTIVE)).toEqual([])
  })

  it('没标题没备注的不判 —— 指纹是空的,判了也存不住', () => {
    expect(pendingGroups([task({ id: '1', title: '   ' })], ACTIVE)).toEqual([])
  })

  // B4:回收站里的 state 还是 TODO —— 只看 state 的话,一组全在回收站的同名待办照样花一次真调用。
  it('整组都在回收站 → 不判(对照:同一条不在回收站就判)', () => {
    expect(pendingGroups([task({ id: '1', title: '删掉的会' })], ACTIVE)).toHaveLength(1)
    expect(pendingGroups([task({ id: '1', title: '删掉的会', deletedAt: '2026-11-07T01:00:00.000Z' })], ACTIVE)).toEqual([])
  })

  it('同名里有活的 → 照判,样本取活的那条;回收站里那条照样跟着写(恢复回来时不至于光着)', () => {
    const tasks = [
      task({ id: '1', title: '早会', deletedAt: '2026-11-07T01:00:00.000Z' }),
      task({ id: '2', title: '早会' })
    ]
    const gs = pendingGroups(tasks, ACTIVE)
    expect(gs).toHaveLength(1)
    expect(gs[0].sample.id).toBe('2')
    expect(gs[0].ids).toEqual(['1', '2'])
  })
})

describe('sweepAutoTags（判一趟）', () => {
  const snapOf = (tasks: OrgTask[]) => () => ({ tasks, workflow: { active: [...ACTIVE] } })

  /** 记下每次调分类器时传的 preset / opts —— `vi.fn` 推不出这俩参数的类型,手记一份省事。 */
  const spy = (tags: string[] = ['进度同步']) => {
    const preset: string[][] = []
    const opts: { forbid: string[]; suggest: string[]; slot?: string }[] = []
    const fn: typeof classifySession = async (_text, p, o) => {
      preset.push(p)
      opts.push({ forbid: [...(o?.forbid ?? [])], suggest: [...(o?.suggest ?? [])], slot: o?.slot })
      return tags
    }
    return { fn, preset, opts }
  }

  it('同一个指纹下的每一条拿到同一份标签', async () => {
    const tasks = [task({ id: '1', title: '早会' }), task({ id: '2', title: '早会' })]
    const patch = vi.fn(() => ({}))
    const classify = vi.fn(async () => ['进度同步'])
    const n = await sweepAutoTags({ snapshot: snapOf(tasks), classify, patch })
    expect(classify).toHaveBeenCalledTimes(1) // 去重:两条只判一次
    expect(patch.mock.calls).toEqual([
      ['1', ['进度同步']],
      ['2', ['进度同步']]
    ])
    expect(n).toBe(2)
  })

  it('模型一个词都没给就什么都不写 —— 不留一个空数组占位', async () => {
    const patch = vi.fn(() => ({}))
    const n = await sweepAutoTags({
      snapshot: snapOf([task({ id: '1', title: '早会' })]),
      classify: async () => [],
      patch
    })
    expect(patch).not.toHaveBeenCalled()
    expect(n).toBe(0)
  })

  it('来源词一律禁掉 —— 92/93 条本来就带 #会议,再打一次等于没打', async () => {
    const seen = spy()
    await sweepAutoTags({ snapshot: snapOf([task({ id: '1', title: '早会' })]), classify: seen.fn, patch: () => ({}) })
    for (const w of AUTOTAG_FORBID) expect(seen.opts[0]!.forbid).toContain(w)
  })

  it('已经在用的词喂回去当建议 —— 自养成那个闭环靠的就是这一步', async () => {
    const tasks = [task({ id: '1', title: '早会' }), task({ id: '2', title: '别的', userTags: ['容量规划'] })]
    const seen = spy()
    await sweepAutoTags({ snapshot: snapOf(tasks), classify: seen.fn, patch: () => ({}) })
    expect(seen.opts[0]!.suggest).toContain('容量规划')
  })

  // ★★ 2026-09-19 单开的槽位。红了 = 待办打标签又搭回「会话自动打标签」那一格上去了 ——
  //    症状是用户在设置里给待办挑的模型**完全不生效**,而且没有任何报错。
  it('烧的是「待办自动打标签」那一格,不是会话那一格', async () => {
    const seen = spy()
    await sweepAutoTags({ snapshot: snapOf([task({ id: '1', title: '早会' })]), classify: seen.fn, patch: () => ({}) })
    expect(seen.opts[0]!.slot).toBe('tasktag')
  })

  it('刻意不读设置页那张清单 —— 它是照会话写的,对一池子会议只会硬凑出废词', async () => {
    const seen = spy()
    await sweepAutoTags({ snapshot: snapOf([task({ id: '1', title: '早会' })]), classify: seen.fn, patch: () => ({}) })
    expect(seen.preset).toEqual([[]]) // presetTags 永远是空数组 = 不要硬闸
  })

  it('一趟有上限 —— 冷启动不会把整库一口气烧掉', async () => {
    const tasks = Array.from({ length: MAX_PER_SWEEP + 8 }, (_, i) => task({ id: `t${i}`, title: `会议 ${i}` }))
    const classify = vi.fn(async () => ['进度同步'])
    await sweepAutoTags({ snapshot: snapOf(tasks), classify, patch: () => ({}) })
    expect(classify).toHaveBeenCalledTimes(MAX_PER_SWEEP)
  })

  it('没什么可判的时候一次模型都不调', async () => {
    const classify = vi.fn(async () => ['进度同步'])
    const n = await sweepAutoTags({
      snapshot: snapOf([task({ id: '1', title: '早会', autoTags: ['进度同步'] })]),
      classify,
      patch: () => ({})
    })
    expect(classify).not.toHaveBeenCalled()
    expect(n).toBe(0)
  })

  // ★★ 这是个后台旁支,它坏掉不该影响待办本身的任何一次读写;而且一条崩了不能连坐 ——
  //    `mapLimit` 底下是 Promise.all,不在每条里兜住的话一个 reject 会把整趟的结果全带走。
  it('一条判崩了只让那一条没标签,同趟其它的照写', async () => {
    const tasks = [task({ id: '1', title: '要崩的' }), task({ id: '2', title: '好好的' })]
    const patch = vi.fn(() => ({}))
    const n = await sweepAutoTags({
      snapshot: snapOf(tasks),
      classify: async (text) => {
        if (text.includes('要崩的')) throw new Error('boom')
        return ['进度同步']
      },
      patch
    })
    expect(n).toBe(1)
    expect(patch.mock.calls).toEqual([['2', ['进度同步']]])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 设置里那个开关(设置→待办→「待办自动打标签」)。它判在**触发那一层**(`sweepSoon` 的定时器),
// 不判在 `sweepAutoTags` 里 —— 所以这一组得走 `startAutoTagging()` 那条真路,顺带也钉住了
// 「订阅无条件挂、开关每趟现读」这条:关着启动之后再打开,不重启也得活。
// ─────────────────────────────────────────────────────────────────────────────

describe('自动打标签的开关', () => {
  // 用 `vi.doMock` + `vi.resetModules()` 而不是文件顶部的 `vi.mock`:后者会被提升、整个文件
  // 共用一份替身,而这一组要的正是"同一个模块在两种开关下各加载一次"。
  it.each([
    { on: false, want: 0, what: '关着的时候一次模型都不调' },
    { on: true, want: 1, what: '开着照旧判' }
  ])('$what', async ({ on, want }) => {
    vi.resetModules()
    const classify = vi.fn(async () => ['进度同步'])
    let fire: (() => void) | null = null
    vi.doMock('./store', () => ({ taskAutoTagEnabled: () => on }))
    vi.doMock('./tasks', () => ({
      getSnapshot: () => ({ tasks: [task({ id: '1', title: '周会' })], workflow: { active: ACTIVE } }),
      onTasksChanged: (fn: () => void) => {
        fire = fn
        return () => {}
      },
      updateTask: () => ({})
    }))
    vi.doMock('./classify', () => ({ classifySession: classify }))
    const mod = await import('./task-autotag')
    vi.useFakeTimers()
    try {
      mod.startAutoTagging() // 冷启动自己会排一趟
      await vi.advanceTimersByTimeAsync(60_000)
      expect(classify).toHaveBeenCalledTimes(want)
      // 订阅永远挂得上 —— 关着也不例外,否则"关着启动、之后打开"就得重启才活。
      expect(fire).toBeTypeOf('function')
      mod.stopAutoTagging()
    } finally {
      vi.useRealTimers()
      vi.doUnmock('./store')
      vi.doUnmock('./tasks')
      vi.doUnmock('./classify')
    }
  })
})
