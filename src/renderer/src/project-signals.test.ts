// 守 project-signals 的两件事:**判据算得对**,以及**签名跟得上判据**。
//
// 第二件才是这个文件真正的理由。签名是 App 里那个 useMemo 的唯一触发条件 —— 加了新判据
// 却没加进签名,useMemo 永远返回上一份,新判据一辈子不生效。那种坏法没有报错、类型全对,
// 现场表现只是"改了但不亮",而人第一反应会去查渲染、查 CSS、查事件,最后才想到这儿。
// 所以每加一条判据,下面「签名对每条判据都敏感」那组就该多一条。

import { describe, expect, it } from 'vitest'
import { emptyTab } from './chat-log'
import type { BgTask, Tab } from './chat-types'
import { projectBusy, projectSignalsOf, tabSignalsSignature } from './project-signals'

/** 一条属于 `pid` 的标签,再按需要盖上几个状态。 */
function tab(pid: string, over: Partial<Tab> = {}): Tab {
  return { ...emptyTab(`t-${pid}-${Math.abs(hash(JSON.stringify(over)))}`, pid), ...over }
}

/** 造 id 用的小散列 —— 只要同一份 over 得到同一个 id 就够(别用随机数,测试要可重放)。 */
function hash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return h
}

const site = (over: Partial<Tab['rightTabs'][number]> = {}): Tab['rightTabs'] => [
  { id: 'r1', kind: 'site', title: '预览', termId: 'pty-1', ...over } as Tab['rightTabs'][number]
]


/** n 件假后台活;0 件就是缺席(和 reducer 的存法同形)。 */
const bgN = (n: number): BgTask[] | undefined =>
  n ? Array.from({ length: n }, (_, i) => ({ taskId: `t${i}`, taskType: 'local_bash', description: `cmd ${i}` })) : undefined

describe('projectSignalsOf', () => {
  it('列出来的项目即使一条标签都没有也有一份全 false 的底子', () => {
    const s = projectSignalsOf(['p1', 'p2'], [])
    expect(s['p1']).toEqual({ dev: false, busy: false, attention: false, busyTabs: 0, attentionTabs: 0, tabCount: 0 })
    expect(Object.keys(s)).toEqual(['p1', 'p2'])
  })

  it('不认识的 projectId(以及没有 projectId 的标签)直接跳过,不凭空造一份', () => {
    const s = projectSignalsOf(['p1'], [tab('p1'), tab('不在列表里'), tab('')])
    expect(Object.keys(s)).toEqual(['p1'])
    expect(s['p1'].tabCount).toBe(1)
  })

  it('★ busy 合并前台和后台:这一轮在跑、或者后台还有活,都算', () => {
    const s = projectSignalsOf(
      ['p1'],
      [tab('p1', { running: true }), tab('p1', { running: false, bgTasks: bgN(2) }), tab('p1')]
    )
    expect(s['p1'].busy).toBe(true)
    // 数的是**标签数**不是活儿数 —— 第二条标签后台有 2 件活,但它只算一条。
    expect(s['p1'].busyTabs).toBe(2)
    expect(s['p1'].tabCount).toBe(3)
  })

  it('后台清单为空 / 缺席 ⇒ 不算在跑', () => {
    const s = projectSignalsOf(['p1'], [tab('p1', { bgTasks: bgN(0) }), tab('p1')])
    expect(s['p1'].busy).toBe(false)
    expect(s['p1'].busyTabs).toBe(0)
  })

  it('attention:权限卡或提问,数的同样是标签数', () => {
    const s = projectSignalsOf(
      ['p1'],
      [
        tab('p1', { perms: [{ id: 'x' }] as unknown as Tab['perms'] }),
        tab('p1', { asks: [{ id: 'y' }] as unknown as Tab['asks'] }),
        tab('p1')
      ]
    )
    expect(s['p1'].attention).toBe(true)
    expect(s['p1'].attentionTabs).toBe(2)
  })

  it('attention:ExitPlanMode 的方案在等确认也算 —— 它不进 perms(见 planPending)', () => {
    const s = projectSignalsOf(['p1'], [tab('p1', { plan: { requestId: 'r1', markdown: '# 方案' } }), tab('p1')])
    expect(s['p1'].attention).toBe(true)
    expect(s['p1'].attentionTabs).toBe(1)
  })

  it('attention:方案已经 decided 之后不再算', () => {
    const s = projectSignalsOf(['p1'], [tab('p1', { plan: { requestId: 'r1', markdown: '# 方案', decided: 'allow' } })])
    expect(s['p1'].attention).toBe(false)
  })

  it('dev:有一个预览标签还绑着没退出的 pty 才算;stopped / 没 termId 都不算', () => {
    expect(projectSignalsOf(['p1'], [tab('p1', { rightTabs: site() })])['p1'].dev).toBe(true)
    expect(projectSignalsOf(['p1'], [tab('p1', { rightTabs: site({ stopped: true }) })])['p1'].dev).toBe(false)
    expect(projectSignalsOf(['p1'], [tab('p1', { rightTabs: site({ termId: undefined }) })])['p1'].dev).toBe(false)
  })

  it('各项目各算各的,不串味', () => {
    const s = projectSignalsOf(['p1', 'p2'], [tab('p1', { running: true }), tab('p2')])
    expect(s['p1'].busy).toBe(true)
    expect(s['p2'].busy).toBe(false)
  })
})

describe('projectBusy —— 关项目要不要拦一下', () => {
  it('在跑(含后台)或在等回答都拦', () => {
    const s = projectSignalsOf(['a', 'b', 'c', 'd'], [
      tab('a', { running: true }),
      tab('b', { bgTasks: bgN(1) }),
      tab('c', { perms: [{ id: 'x' }] as unknown as Tab['perms'] }),
      tab('d')
    ])
    expect(projectBusy(s, 'a')).toBe(true)
    expect(projectBusy(s, 'b')).toBe(true)
    expect(projectBusy(s, 'c')).toBe(true)
    expect(projectBusy(s, 'd')).toBe(false)
  })

  it('不认识的项目 id ⇒ false(别把 undefined 当成"在跑"去拦)', () => {
    expect(projectBusy({}, '没有这个项目')).toBe(false)
  })
})

describe('★★ 签名对每一条判据都敏感 —— 漏一条就是「改了但不亮」', () => {
  // 加新判据时,这里跟着加一条。判据的**每一个**输入都必须能单独把签名撬动。
  const base = tab('p1')
  const cases: Array<[string, Partial<Tab>]> = [
    ['running', { running: true }],
    ['bgTasks', { bgTasks: bgN(1) }],
    ['perms', { perms: [{ id: 'x' }] as unknown as Tab['perms'] }],
    ['asks', { asks: [{ id: 'y' }] as unknown as Tab['asks'] }],
    ['plan(待确认方案)', { plan: { requestId: 'r1', markdown: '# 方案' } }],
    ['dev(活着的预览 pty)', { rightTabs: site() }]
  ]
  for (const [name, over] of cases) {
    it(`${name} 一变,签名就变`, () => {
      expect(tabSignalsSignature([{ ...base, ...over }])).not.toBe(tabSignalsSignature([base]))
    })
  }

  it('标签增减也要变(不然新开一条对话,项目条上的计数不动)', () => {
    expect(tabSignalsSignature([base, tab('p2')])).not.toBe(tabSignalsSignature([base]))
  })

  it('换了项目归属也要变', () => {
    expect(tabSignalsSignature([{ ...base, projectId: 'p2' }])).not.toBe(tabSignalsSignature([base]))
  })
})

describe('签名对无关的变动**不**敏感 —— 它存在的另一半理由', () => {
  // 流式期间 tabs 的引用每 16ms 变一次。签名要是跟着正文变,useMemo 就等于没有,
  // 顶栏每帧重建一次 signals 引用、跟着重渲染。
  it('正文、标题、草稿变了,签名不动', () => {
    const a = tab('p1')
    const b: Tab = { ...a, title: '改了个标题', items: [{ id: 1, kind: 'assistant', text: '正在流式输出…' }] as Tab['items'] }
    expect(tabSignalsSignature([b])).toBe(tabSignalsSignature([a]))
  })

  it('★ 同一条标签上多一张权限卡,签名不动 —— attentionTabs 数的是标签不是卡', () => {
    const one = { ...tab('p1'), perms: [{ id: 'x' }] as unknown as Tab['perms'] }
    const two = { ...one, perms: [{ id: 'x' }, { id: 'z' }] as unknown as Tab['perms'] }
    expect(tabSignalsSignature([two])).toBe(tabSignalsSignature([one]))
    expect(projectSignalsOf(['p1'], [two])['p1'].attentionTabs).toBe(1)
  })
})
