// @vitest-environment jsdom
//
// 清单行的两种形态:真行 与 **重复预告**(`ghostAt`,2026-08-04 加的,见 task-row.tsx)。
//
// 为什么这一份必须真渲染:预告行的全部要点是"看得见但**动不了**" —— 它上面的完成键会作用在
// 落盘的那一条(把 scheduled 再往后推一格),所以在"后天的巡检"上点 ✓ 办掉的其实是明天那次,
// 界面上完全看不出。「有没有那颗按钮」这件事只有真渲染出来才断言得到;读源码断言挡不住"某天
// 有人把 `!ghost` 条件删了"这类改动。
//
// 跟着 error-boundary.test.tsx 的做法:文件级 docblock 单独开 jsdom(全局仍是 node),
// 不引 @testing-library,直接 react-dom/client。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { OrgTask, TaskWorkflow } from '../../shared/tasks'

// ⚠️ `ui-shared.tsx` 在**模块加载时**就读 `window.api.platform`(快捷键默认表),所以 preload
// 的桥必须在 import 之前立好 —— 静态 import 会被提到文件顶,只能动态 import。
// 桥上只放这一行渲染真的会碰的东西:动作键的 onClick 全在 `window.api.tasks.*`,而这一份测的
// 正是"预告行连那颗按钮都不该有",一个空壳就够(真被点到反而应该报错,那说明按钮还在)。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
// React 18+ 要这面旗才认 `act()`,否则每个用例都往 stderr 刷一行警告,真失败反而看不见。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const { TaskRow } = await import('./task-row')
const { setTagStampsForTest } = await import('./tag-stamps')

const WF: TaskWorkflow = { active: ['TODO'], done: ['DONE', 'CANCELLED'] }
const NOW = new Date(2026, 7, 3, 14, 36).getTime()
const at = (dayOff: number, h = 10): number => {
  const d = new Date(NOW)
  d.setDate(d.getDate() + dayOff)
  d.setHours(h, 0, 0, 0)
  return d.getTime()
}

const patrol: OrgTask = {
  id: 'patrol',
  title: '巡检',
  state: 'TODO',
  tags: [],
  recurrence: { every: 1, unit: 'day', from: 'scheduled' },
  scheduled: new Date(at(0)).toISOString(),
  createdAt: new Date(at(-3)).toISOString(),
  source: { kind: 'manual' }
}

let host: HTMLDivElement
let root: Root

function render(ghostAt?: number, task: OrgTask = patrol): void {
  act(() => {
    root.render(
      <TaskRow
        task={task}
        workflow={WF}
        compact={false}
        selected={false}
        isRunning={false}
        accumulatedMs={0}
        anotherRunning={false}
        now={NOW}
        {...(ghostAt === undefined ? {} : { ghostAt })}
        onSelect={() => {}}
      />
    )
  })
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('TaskRow · 真行', () => {
  it('有完成键、有计时键,时间是它自己的 scheduled', () => {
    render()
    expect(host.querySelector('.tv-check')).not.toBeNull()
    expect(host.querySelector('.tv-clockbtn')).not.toBeNull()
    expect(host.querySelector('.tv-ghost-lbl')).toBeNull()
    expect(host.querySelector('.tv-when')?.textContent).toBe('08-03 10:00')
  })
})

describe('TaskRow · 重复预告', () => {
  it('不给任何动作键 —— 那些动作只作用在落盘的那一条', () => {
    render(at(2))
    expect(host.querySelector('.tv-clockbtn')).toBeNull()
    expect(host.querySelector('.tv-waitbtn')).toBeNull()
    // 行首那一格从完成键换成重复图标:留着的是槽位,换掉的是它能不能点。
    expect(host.querySelector('.tv-check.tv-ghostmark')).not.toBeNull()
    expect(host.querySelector('button.tv-check')).toBeNull()
    expect(host.querySelector('.tv-card')?.className).toContain('is-ghost')
  })

  it('说出「预告」两个字,时间是**推算的那一次**而不是清单里的下一次', () => {
    render(at(2))
    expect(host.querySelector('.tv-ghost-lbl')?.textContent).toBe('预告')
    expect(host.querySelector('.tv-when')?.textContent).toBe('08-05 10:00')
    // tooltip 里得说清"清单里这条现在排在哪天",否则两行长得一样、读作排了两次。
    expect(host.querySelector('.tv-ghost-lbl')?.getAttribute('title')).toContain('08-03 10:00')
  })

  it('行尾那枚重复图标不再重复出现(行首已经是同一枚了)', () => {
    render(at(2))
    expect(host.querySelector('.tv-recur')).toBeNull()
    render()
    expect(host.querySelector('.tv-recur')).not.toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 秘书猜的标签(`autoTags`)在清单行里的样子。用户 2026-09-18 在
// design-mockups/task-autotag-display.html 上挑的 **B(点线下划线)+ L1(行内全平铺)**。
// ─────────────────────────────────────────────────────────────────────────────
const meeting = (over: Partial<OrgTask>): OrgTask => ({
  ...patrol,
  id: 'm',
  title: '过下各组件容量方案',
  recurrence: null,
  source: { kind: 'feishu-calendar' },
  ...over
})
const tagsOf = (): { text: string; auto: boolean }[] =>
  [...host.querySelectorAll('.tv-tag')].map((n) => ({
    text: n.textContent ?? '',
    auto: n.className.includes('is-auto')
  }))

describe('TaskRow · 自动标签', () => {
  it('行内就显示(L1),排在人打的后面,只多一个 is-auto', () => {
    render(undefined, meeting({ userTags: ['容量规划'], autoTags: ['多活架构', '方案评审'] }))
    expect(tagsOf()).toEqual([
      { text: '#容量规划', auto: false },
      { text: '#多活架构', auto: true },
      { text: '#方案评审', auto: true }
    ])
  })

  // ★★ 区分只能走形状轴。倒影皮的 muted/accent/text 是同一支蓝的三档明度(ΔE 40.5),
  //    哪天有人图省事改成 `style={{color:…}}`,这条会红。
  it('区分不靠内联颜色 —— 形状轴以外什么都不加', () => {
    render(undefined, meeting({ autoTags: ['多活架构'] }))
    const n = host.querySelector('.tv-tag.is-auto') as HTMLElement
    expect(n.getAttribute('style')).toBeNull()
    expect(n.getAttribute('title')).toContain('还没被认领')
  })

  // ★★ 同一个词实线一遍、点线一遍,读不出任何意思 —— 而人手打的词和秘书猜的词撞上很正常。
  it('已经在 tags / userTags 里的词不再重复挂一枚', () => {
    render(undefined, meeting({ tags: ['会议'], userTags: ['网关'], autoTags: ['网关', '项目对齐'] }))
    expect(tagsOf().map((t) => t.text)).toEqual(['#网关', '#项目对齐'])
  })

  // `AUTOTAG_FORBID` 已经在产出侧拦过一次,这儿是第二道 —— 那张禁词表是按这个人的语料定的。
  it('来源词照样被行内筛掉(行首图标已经说了它是会议)', () => {
    render(undefined, meeting({ tags: [], autoTags: ['会议', '方案评审'] }))
    expect(tagsOf().map((t) => t.text)).toEqual(['#方案评审'])
  })

  it('窄栏(compact)下和人工标签一起消失 —— 不留半排', () => {
    act(() => {
      root.render(
        <TaskRow task={meeting({ userTags: ['容量规划'], autoTags: ['多活架构'] })} workflow={WF}
          compact selected={false} isRunning={false} accumulatedMs={0}
          anotherRunning={false} now={NOW} onSelect={() => {}} />
      )
    })
    expect(host.querySelectorAll('.tv-tag')).toHaveLength(0)
  })
})

// 2026-11-14 B6 / C11 / B10:行尾时刻那一枚。
describe('TaskRow · 行尾时刻', () => {
  const plain: OrgTask = { ...patrol, id: 'p', title: '写方案', recurrence: null }
  const renderOn = (task: OrgTask, extra: { viewDay?: number; est?: [number, number][] } = {}): void => {
    act(() => {
      root.render(
        <TaskRow task={task} workflow={WF} compact={false} selected={false} isRunning={false}
          accumulatedMs={0} anotherRunning={false} now={NOW} onSelect={() => {}} {...extra} />
      )
    })
  }
  const when = (): Element | null => host.querySelector('.tv-when')

  it('今天只排了日期的:不上红(原来 00:00 < 此刻,一早就红)', () => {
    renderOn({ ...plain, scheduled: new Date(at(0, 0)).toISOString() })
    expect(when()?.className).toBe('tv-when')
  })
  it('昨天的:红(is-over);今天带钟点、已经过了:警示色(is-late),不是红', () => {
    renderOn({ ...plain, scheduled: new Date(at(-1)).toISOString() })
    expect(when()?.className).toContain('is-over')
    renderOn({ ...plain, scheduled: new Date(at(0, 10)).toISOString() })
    expect(when()?.className).toContain('is-late')
    expect(when()?.className).not.toContain('is-over')
  })
  it('日视图(给了 viewDay):落在那天的只写钟点,只有日期的整枚不画', () => {
    renderOn({ ...plain, scheduled: new Date(at(0, 16)).toISOString() }, { viewDay: at(0, 0) })
    expect(when()?.textContent).toBe('16:00')
    renderOn({ ...plain, scheduled: new Date(at(0, 0)).toISOString() }, { viewDay: at(0, 0) })
    expect(when()).toBeNull()
  })
  it('给了估的时段(est):画「≈ 起点」,tooltip 说清是估的、还没写进去', () => {
    renderOn({ ...plain, scheduled: new Date(at(0, 0)).toISOString() }, { viewDay: at(0, 0), est: [[at(0, 15), at(0, 16)]] })
    const w = host.querySelector('.tv-when.is-est')
    expect(w?.textContent).toBe('≈ 15:00')
    expect(w?.getAttribute('title')).toContain('还没写进去')
  })
})

// 4.8:图章只认插件声明的名单(shared/task-stamps.ts)。核心自己不认识任何具体的标签 —— 名单空 = 普通 #标签。
describe('TaskRow · 插件声明的图章', () => {
  const meeting: OrgTask = {
    ...patrol,
    id: 'm',
    title: '周会',
    tags: ['已确认', '评审'],
    recurrence: null,
    source: { kind: 'acme-cal', externalId: 'e1' },
    mirror: { event: true, noun: '会议', ownerName: 'Acme' }
  } as OrgTask
  const shownTags = (): string[] => Array.from(host.querySelectorAll('.tv-tag')).map((e) => e.textContent ?? '')
  afterEach(() => act(() => setTagStampsForTest([])))

  it('没人声明:不画图章,标签照常显示', () => {
    render(undefined, meeting)
    expect(host.querySelector('.tv-signed')).toBeNull()
    expect(shownTags()).toEqual(['#已确认', '#评审'])
  })

  it('声明了:画图章(悬停是插件给的说法),那枚 #标签 不再显示;名单撤了就退回来', () => {
    act(() => setTagStampsForTest([{ tag: '已确认', label: '房间确认过了' }]))
    render(undefined, meeting)
    expect(host.querySelector('.tv-signed')?.getAttribute('title')).toBe('房间确认过了')
    expect(shownTags()).toEqual(['#评审'])
    act(() => setTagStampsForTest([]))
    expect(host.querySelector('.tv-signed')).toBeNull()
    expect(shownTags()).toEqual(['#已确认', '#评审'])
  })

  it('手建待办上的同名标签不画', () => {
    act(() => setTagStampsForTest([{ tag: '已确认', label: '房间确认过了' }]))
    render(undefined, { ...patrol, tags: ['已确认'] })
    expect(host.querySelector('.tv-signed')).toBeNull()
    expect(shownTags()).toEqual(['#已确认'])
  })
})
