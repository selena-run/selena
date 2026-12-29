// @vitest-environment jsdom
//
// 待办那一屏的**「以后」默认折叠**(2026-08-05 用户提)。只钉那几件"错了不会报错、只会让人
// 烦"的事:默认是不是收着、收着的时候数还在不在、点开/收回、以及**广播重画之后展开状态会不会
// 自己弹回去**(最后那条是这类改动最经典的漏法 —— 状态存在 DOM 上而 render() 每次都重写
// innerHTML,于是电脑上办掉一件事、手机上这一节就自己合上了)。
//
// 为什么用 jsdom 而不是抽个纯函数:判据全在 DOM 上(那一节的行到底在不在、节头是不是一颗
// 按钮),抽成纯函数就把"真的画出来了吗"这一半漏掉了 —— 秘书屏漏画整类节点那次正是这么
// 静默漏的。真实布局(点击区够不够 44pt、箭头转没转)在 jsdom 里量不了,归
// `e2e/phone-tasks-fold-probe.mjs`。

import { describe, it, expect } from 'vitest'
import { TasksView } from './tasks-view'
import type { Conn } from './net'

const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

/** 今天的 12:00 —— 不能用「现在 + 1 小时」:夜里跑就跨到明天,那件事会掉进「以后」。 */
const today = (): string => {
  const d = new Date()
  d.setHours(12, 0, 0, 0)
  return d.toISOString()
}
const yesterday = (): string => {
  const d = new Date()
  d.setDate(d.getDate() - 1)
  d.setHours(9, 0, 0, 0)
  return d.toISOString()
}
const inDays = (n: number): string => {
  const d = new Date()
  d.setDate(d.getDate() + n)
  d.setHours(10, 0, 0, 0)
  return d.toISOString()
}

const SNAP = {
  workflow: { done: ['DONE'] },
  clocks: [],
  tasks: [
    { id: 'o1', title: '交周报', state: 'TODO', scheduled: yesterday() },
    { id: 'n1', title: '和设计组对一版', state: 'TODO', scheduled: today() },
    { id: 'l1', title: '下周一的评审', state: 'TODO', scheduled: inDays(3) },
    { id: 'l2', title: '季度总结', state: 'TODO', scheduled: inDays(9) },
    // 没有时间的那种也归「以后」(bucketOf 的口径),所以这一节实际是 3 条
    { id: 'l3', title: '有空看看那本书', state: 'TODO' }
  ]
}

/** 问过的那些 op —— 「明细」那条链路要钉的是"先 add 再开详情",判据在这串里。 */
function mount(snap: unknown = SNAP): { view: TasksView; asked: Array<[string, unknown]> } {
  document.body.innerHTML = '<div class="pane" id="pane-tasks"></div><div id="taskview"></div>'
  const host = document.getElementById('pane-tasks') as HTMLElement
  const asked: Array<[string, unknown]> = []
  const conn = {
    ask: (op: string, arg?: unknown) => {
      asked.push([op, arg])
      if (op === 'tasks.list') return Promise.resolve(snap)
      // `tasks.add` 的回包是**新建那条待办**(引擎回的就是它)—— 「明细」拿它的 id 去开详情。
      if (op === 'tasks.add') return Promise.resolve({ id: 'new-1', title: (arg as { title: string }).title })
      return Promise.resolve({})
    }
  } as unknown as Conn
  return { view: new TasksView(host, () => conn, document.getElementById('taskview') as HTMLElement), asked }
}

/**
 * 等那条链路跑完 —— **等到条件成立,不是等固定几个 tick**。
 *
 * ⚠️ 这条踩过:一次「点开详情」中间有一次**按需 import**(那一屏 10kB,不进冷启动),而 import
 * 要真的去读盘 + 转译,几十毫秒。排几轮 `setTimeout(0)` 会全部在它之前就烧完 —— 表现是
 * "功能是好的,测试红在一个和它无关的断言上"。所以这里轮询到成立为止。
 */
const until = async (ok: () => boolean, ms = 2000): Promise<void> => {
  const t0 = Date.now()
  while (!ok() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 5))
}

/** 只是把排着的微任务放干(不涉及按需 import 的那几处用它就够)。 */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0))
}

const fold = (): HTMLElement | null => document.querySelector('.sec__head--fold')
const titles = (): string[] => Array.from(document.querySelectorAll('.row__t')).map((e) => e.textContent ?? '')
const heads = (): string[] => Array.from(document.querySelectorAll('.sec__head')).map((e) => e.tagName)

describe('「以后」默认折叠', () => {
  it('默认收着:那三条一行都不画,但计数还在节头上', async () => {
    const { view } = mount()
    await view.refresh()
    expect(fold()?.getAttribute('aria-expanded')).toBe('false')
    expect(fold()?.querySelector('b')?.textContent).toContain('3')
    expect(titles()).toEqual(['交周报', '和设计组对一版'])
    // 收着的时候连那张卡都不渲染 —— 只有逾期和今天两张
    expect(document.querySelectorAll('.card').length).toBe(2)
  })

  // ★ 这条是"为什么不用 hidden":行在 DOM 里就有被误按的可能,而这一节本来就不该被顺手勾掉。
  it('收着的时候,那三条的 ✓ 不在 DOM 里(不是只藏起来)', async () => {
    const { view } = mount()
    await view.refresh()
    expect(document.querySelectorAll('[data-act="done"]').length).toBe(2)
  })

  it('点节头 ⇒ 展开,箭头跟着转;再点一下收回去', async () => {
    const { view } = mount()
    await view.refresh()
    fold()?.click()
    expect(fold()?.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('.chev--open')).not.toBeNull()
    expect(titles()).toEqual(['交周报', '和设计组对一版', '下周一的评审', '季度总结', '有空看看那本书'])
    fold()?.click()
    expect(fold()?.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.chev--open')).toBeNull()
    expect(titles()).toEqual(['交周报', '和设计组对一版'])
  })

  // ★ 最容易漏的一条:tasks:event 广播会让这一屏整个重画(innerHTML 全换),展开状态必须
  //   活在实例上。漏了的症状是"电脑上办掉一件事,手机上这一节自己合上了"。
  it('展开着来一次广播重画 ⇒ 还是展开的', async () => {
    const { view } = mount()
    await view.refresh()
    fold()?.click()
    await view.refresh()
    expect(fold()?.getAttribute('aria-expanded')).toBe('true')
    expect(titles()).toContain('季度总结')
  })

  // ★ 只折叠「以后」一节。逾期和今天恰恰是打开这一屏要看的,做成可点等于白送一个把它们
  //   误触收掉的机会。
  it('逾期 / 今天的节头不是按钮,点不动', async () => {
    const { view } = mount()
    await view.refresh()
    expect(heads()).toEqual(['DIV', 'DIV', 'BUTTON'])
  })

  it('「以后」一条都没有 ⇒ 连那个节头都不该出现', async () => {
    const { view } = mount({ ...SNAP, tasks: SNAP.tasks.slice(0, 2) })
    await view.refresh()
    expect(fold()).toBeNull()
    expect(heads()).toEqual(['DIV', 'DIV'])
  })

  // 收起来是"少占屏",不是"少了几件事"。
  //
  // ⚠️ 这条原来断言的是值班条那句「1 件逾期 · 今天还有 1 件」—— 值班条 2026-08-05 拆了
  //    (太占地方),那两个数**没有搬到别处**:它们本来就是下面这两节的行。所以改成钉
  //    "展开/收起只动「以后」这一节,别的节一行不动"。
  it('折叠只动「以后」那一节,逾期和今天不受影响', async () => {
    const { view } = mount()
    await view.refresh()
    expect(titles()).toEqual(['交周报', '和设计组对一版'])
    fold()?.click()
    expect(titles()).toEqual(['交周报', '和设计组对一版', '下周一的评审', '季度总结', '有空看看那本书'])
    fold()?.click()
    expect(titles()).toEqual(['交周报', '和设计组对一版'])
  })
})

// 点一行 = 打开详情(2026-08-08 用户:"pwa的待办当前无法显示详情")。
//
// 这一节钉的是**清单和详情之间那条线**(详情自己那一屏归 task-sheet.test.ts):以前点一行是
// 就地展开 `sourceInfo + notes` 那段小字,于是**没有备注的待办点了什么都不发生** —— 绝大多数
// 待办都没有备注,所以那个功能在真实数据上等于不存在,而它不报错、不空白,只是"点了没反应"。
//
// ⚠️ "点开"这一下后面要 `await until(...)`:详情那一屏是**按需 import** 的(冷启动那道 125kB
//    的闸),那次 import 要真的读盘 + 转译。见 until 上面那条。
describe('点一行进详情', () => {
  const detail = (): HTMLElement => document.getElementById('taskview') as HTMLElement

  // ★ 一行都还没点过时,那个容器是**空的**(浮层是按需 import 的,连节点都还没建)——
  //   所以判据是 `detailOpen()`,不是 `#taskview.hidden`:一个还没被接管的空 div,
  //   `hidden` 本来就是 false。
  it('详情默认没建出来,点一行就盖上来,标题是那一条', async () => {
    const { view } = mount()
    await view.refresh()
    expect(view.detailOpen()).toBe(false)
    expect(detail().querySelector('[data-field="title"]')).toBeNull()
    ;(document.querySelector('.row') as HTMLElement).click()
    await until(() => view.detailOpen())
    expect(view.detailOpen()).toBe(true)
    expect(detail().hidden).toBe(false)
    expect((detail().querySelector('[data-field="title"]') as HTMLInputElement).value).toBe('交周报')
  })

  // ★ 行尾那三颗键(✓ / →明 / ⏱)都在 `.row` 里面 —— 它们必须**吃掉自己那一下**,
  //   否则点「→明」会顺手把详情也推开一屏(而那一屏正好盖住你刚点的清单)。
  it('点行上的动作键不会连详情一起打开', async () => {
    const { view } = mount()
    await view.refresh()
    ;(document.querySelector('[data-act="tomorrow"]') as HTMLElement).click()
    // 断言的是**没有发生**,所以这里要等够(按需 import 那一下有几十毫秒)——
    // `flush()` 那种立刻返回的等法会让这条测试在真出问题时也是绿的。
    await until(() => view.detailOpen(), 400)
    expect(view.detailOpen()).toBe(false)
  })

  // ★★ 真 bug 的回归:详情那一屏是按需 import 的,取代码那几十毫秒里再点一行,两次调用都会
  //    看到"还没有浮层",于是在**同一个宿主节点上建出两个**;后一个成了当前那个,而前一个的
  //    点击监听还挂在那个节点上、记着它自己那条待办的 id。之后在详情里点一下动作,两个监听都
  //    响 —— 屏幕上那条办了,**上一条也被悄悄办掉**,而界面一切正常。
  //    (把 tasks-view.ts 里那句 `this.loading ??=` 改回 `if (!this.sheet)` 这条就红。)
  it('取代码期间连点两行:只建出一个浮层,点一下完成只发一次', async () => {
    const { view, asked } = mount()
    await view.refresh()
    const rows = Array.from(document.querySelectorAll('#pane-tasks .row')) as HTMLElement[]
    rows[0]!.click()
    rows[1]!.click() // 第二下落在"还在取代码"的窗口里
    await until(() => view.detailOpen())
    // 宿主里只该有一套详情的 DOM(两个实例会各写一遍,后一个覆盖前一个 —— 数得出来的是监听)
    expect(document.querySelectorAll('#taskview .tsheet__body').length).toBe(1)
    asked.length = 0
    ;(document.querySelector('#taskview [data-act="waiting"]') as HTMLElement).click()
    await flush()
    // 一次点击 = 一条 op(僵尸监听会让这里冒出第二条,而且带的是**另一条待办**的 id)
    expect(asked.filter(([op]) => op === 'tasks.set-waiting')).toHaveLength(1)
  })

  it('详情里的 ← 收起来,清单还在', async () => {
    const { view } = mount()
    await view.refresh()
    ;(document.querySelector('.row') as HTMLElement).click()
    await until(() => view.detailOpen())
    ;(detail().querySelector('[data-act="close"]') as HTMLElement).click()
    expect(detail().hidden).toBe(true)
    expect(view.detailOpen()).toBe(false)
    expect(document.querySelectorAll('.row').length).toBeGreaterThan(0)
  })
})

// 记一件事 —— 「明细」= 记下**并且**去配时间(用户报的另一半:"新建待办也无法配置时间等
// 明细信息")。2026-08-09 清单顶上那一排拆了,输入框只剩壳底下那一条(main.ts),所以这里
// 钉的是**这一屏的开口** `say()`:哪颗键按下去、空着能不能按,归 main.ts 的 paintMore 管,
// 由 e2e 的 TD6 在真界面上量(那颗键和输入框已经不在这个宿主里,jsdom 里挂不出来)。
describe('记一件事', () => {
  // ★ 「明细」那条路:建出来的那条 id 得**拿回来**并开在它自己身上 —— 开成别的一条、
  //   或者开出一屏空详情,都比不开更糟。
  it('open:记一件事,再把详情打开在新建那条上', async () => {
    const { view, asked } = mount()
    await view.refresh()
    await view.say('订下周的会议室', { open: true })
    await until(() => view.detailOpen())
    expect(asked.some(([op, arg]) => op === 'tasks.add' && (arg as { title: string }).title === '订下周的会议室')).toBe(true)
    expect(view.detailOpen()).toBe(true)
  })

  // 回车/说一句仍然是"一秒钟记一件事" —— **不打断**,不进详情。
  it('不带 open 就只记下,不开详情', async () => {
    const { view, asked } = mount()
    await view.refresh()
    await view.say('路上想起的一件事')
    await flush()
    expect(asked.some(([op, arg]) => op === 'tasks.add' && (arg as { title: string }).title === '路上想起的一件事')).toBe(true)
    expect(view.detailOpen()).toBe(false)
  })

  // ★ 这一屏**不该再自带输入框**:壳底下那条常驻输入排在待办屏就是记一件事的,一屏两个
  //   占位符都写着「记一件事」的框,人得先猜哪个是真的(用户 2026-08-09 报的)。
  it('清单里不再有自己的输入框', async () => {
    const { view } = mount()
    await view.refresh()
    expect(document.querySelectorAll('#pane-tasks input').length).toBe(0)
  })
})

// 行首那枚来源图标(2026-08-07)。判据全在 DOM 上,所以和上面一样跑 jsdom:
// "画出来了吗"这一半抽成纯函数就漏掉了 —— 而这枚图标恰恰只有一个失效模式:没画出来 /
// 画成了空盒子。
describe('来源图标', () => {
  const SRC_SNAP = {
    workflow: { done: ['DONE'] },
    clocks: [],
    tasks: [
      { id: 'a', title: '和设计组对一版', state: 'TODO', scheduled: today(), source: { kind: 'feishu-calendar', label: '飞书会议', glyph: 'calendar', tone: 'info' }, mirror: MEETING_MIRROR },
      { id: 'b', title: '回小王那条', state: 'TODO', scheduled: today(), source: { kind: 'feishu-message', label: '飞书消息', glyph: 'bubbles', tone: 'info' } },
      { id: 'c', title: '助理记的', state: 'TODO', scheduled: today(), source: { kind: 'butler' } },
      { id: 'd', title: '自己记的', state: 'TODO', scheduled: today(), source: { kind: 'manual' } },
      // 没登记的 kind / 压根没有 source(旧数据)—— 都得走兜底,不能整枚消失
      { id: 'e', title: '天上掉的', state: 'TODO', scheduled: today(), source: { kind: 'from-mars' } },
      { id: 'f', title: '没有出处', state: 'TODO', scheduled: today() }
    ]
  }
  const srcs = (): HTMLElement[] => Array.from(document.querySelectorAll('.row__src'))

  it('每一行都有一枚,而且里面真的是画出来的 svg(不是空槽)', async () => {
    const { view } = mount(SRC_SNAP)
    await view.refresh()
    expect(srcs().length).toBe(6)
    for (const el of srcs()) {
      const svg = el.querySelector('svg')
      expect(svg).not.toBeNull()
      // 空的 <svg></svg> 在屏幕上和"没这枚图标"长得一模一样
      expect(svg?.children.length ?? 0).toBeGreaterThan(0)
    }
  })

  it('色档挂在 class 上(手机端的变量名和桌面端不是一套,颜色只能由 CSS 说了算)', async () => {
    const { view } = mount(SRC_SNAP)
    await view.refresh()
    expect(srcs().map((e) => e.className)).toEqual([
      'row__src row__src--info',
      'row__src row__src--info',
      'row__src row__src--brand-gold',
      'row__src row__src--muted',
      'row__src row__src--muted',
      'row__src row__src--muted'
    ])
  })

  it('来源的名字读得出来 —— 图标本身对读屏是哑的', async () => {
    const { view } = mount(SRC_SNAP)
    await view.refresh()
    expect(srcs().map((e) => e.getAttribute('aria-label'))).toEqual([
      '飞书会议', '飞书消息', '助理', '手工', 'from-mars', '手工'
    ])
  })

  // ★ ↻ 只画在**有重复规则**的那条上。漏判的症状不是报错,是"每条都在转"或"一条都不转",
  //   两种都读不出信息 —— 而这一屏没有别的地方说得出"这件事下次还来"。
  it('会重复的那条画 ↻,不重复的一枚都不画', async () => {
    const { view } = mount({
      workflow: { done: ['DONE'] },
      clocks: [],
      tasks: [
        { id: 'r', title: '每周巡检', state: 'TODO', scheduled: today(), recurrence: { every: 1, unit: 'week', from: 'scheduled' } },
        { id: 'n', title: '就这一次', state: 'TODO', scheduled: today(), recurrence: null },
        { id: 'u', title: '老数据没这个字段', state: 'TODO', scheduled: today() }
      ]
    })
    await view.refresh()
    const recs = Array.from(document.querySelectorAll('.row__rec'))
    expect(recs.length).toBe(1)
    // 画在标题里(跟着标题走),不是另起一格
    expect(recs[0].closest('.row__t')?.textContent).toContain('每周巡检')
    expect(recs[0].querySelector('svg')?.children.length).toBe(4)
    expect(recs[0].getAttribute('aria-label')).toBe('会重复')
  })

  // ★ 图标进来了,副行那颗「飞书会议」胶囊就该走 —— 同一个事实两个说法(见文件头)。
  it('副行不再复述来源', async () => {
    const { view } = mount(SRC_SNAP)
    await view.refresh()
    expect(document.body.innerHTML).not.toContain('pill--gold')
    expect(Array.from(document.querySelectorAll('.row__s')).map((e) => e.textContent ?? '').join('')).not.toContain('飞书会议')
  })
})

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 冷启动那份本地快照(见 snapshot.ts)。
//
// 这一组钉的全是**"它会不会把旧的说成新的"**:屏幕上有内容、不报错、而人是照着它去办事的。
// 待办这一屏尤其 —— 一份隔夜的快照会把昨天的「今天」照样画成「今天」。
describe('冷启动先画盘上那份旧的', () => {
  // ⚠️ 不带 `workflow` —— 盘上那份是**上一个版本的代码**写的,字段齐不齐本来就不能假定
  //    (`render` 对它是 `?? ['DONE','CANCELLED']` 兜底的)。顺手把这件事也钉住。
  const STALE = { clocks: [], tasks: [{ id: 's1', title: '盘上那条', state: 'TODO', scheduled: today() }] }

  it('还没连上也有内容,而且**明说**它是旧的、「今天/逾期」可能不准', async () => {
    const { view } = mount()
    view.seed(STALE, Date.now() - 90 * 60_000)
    expect(titles()).toContain('盘上那条')
    const banner = document.querySelector('.banner--warn')!
    expect(banner.textContent).toContain('还没连上')
    expect(banner.textContent).toContain('1 小时前')
    expect(banner.textContent).toContain('「今天/逾期」可能已经不准了')
  })

  it('真数据回来 ⇒ 横幅下去、内容换掉', async () => {
    const { view } = mount()
    view.seed(STALE, Date.now() - 90 * 60_000)
    await view.refresh()
    expect(document.querySelector('.banner--warn')).toBeNull()
    expect(titles()).not.toContain('盘上那条')
    expect(titles()).toContain('交周报')
  })

  // ★ 这一条是赛跑:本地读是同步的、网络那趟几百毫秒,但重连会再走一次 `start()`。
  //   用三天前的盖掉刚拉回来的 = 界面自己往回退,而且不报错。
  it('已经有真数据了就不让旧的盖上去', async () => {
    const { view } = mount()
    await view.refresh()
    view.seed(STALE, Date.now() - 3 * 24 * 3600_000)
    expect(titles()).toContain('交周报')
    expect(titles()).not.toContain('盘上那条')
    expect(document.querySelector('.banner--warn')).toBeNull()
  })

  // ★★ 守的是 snapshot.ts 里 `Stamped` 那条不变量:时间戳**跟着数据走**。盘上那份交出去时
  //    带的仍然是它当初那个 `at`,不是"现在" —— 否则下一次落盘会把三天前的清单说成刚拿到的。
  it('盘上那份交出去时,带的还是它当初那个时间', () => {
    const { view } = mount()
    const at = Date.now() - 3 * 24 * 3600_000
    view.seed(STALE, at)
    expect(view.snapshot()).toEqual({ at, rows: STALE })
  })

  it('真数据交出去时带的是此刻', async () => {
    const { view } = mount()
    const t0 = Date.now()
    await view.refresh()
    const got = view.snapshot()!
    expect(got.rows.tasks?.length).toBe(SNAP.tasks.length)
    expect(got.at).toBeGreaterThanOrEqual(t0)
  })

  it('什么都没有时回 null', () => {
    expect(mount().view.snapshot()).toBeNull()
  })

  it('一条都没有的快照不画(空清单和"连不上"长得一样 —— 这儿宁可当没有)', () => {
    const { view } = mount()
    view.seed({ tasks: [] }, Date.now() - 60_000)
    expect(document.querySelector('.banner--warn')).toBeNull()
  })
})
