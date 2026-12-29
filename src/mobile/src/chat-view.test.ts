// @vitest-environment jsdom
/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
//
// 会话那一屏里几个**纯判断**,外加列表那一层的三件事(关掉一段 / 呼吸点 / 新对话开在哪)。
// UI 的其余部分靠手机探针在真页面上验(那儿才有真实布局),这里只钉那几件"错了不会报错、
// 只会让人烦"的事。
//
// ⚠️ 文件级开 jsdom 是为了下半截那三组:它们要真渲染一遍列表才验得到(比如"按钮不能套按钮"
//    那条 —— 结构写错时浏览器会悄悄改 DOM,而字符串断言看不出来)。上半截那几个纯函数在
//    jsdom 里跑和在 node 里跑没有区别。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  ALL,
  anchorAt,
  BOTTOM_SLACK,
  ChatView,
  fileHint,
  hydrateMentions,
  msgHtml,
  nearBottom,
  rowIndex,
  syncRows,
  wireToolToggles
} from './chat-view'
import type { Line } from '@shared/chat-lines'
import { wireCopy } from './copy'

describe('该不该跟着滚到底', () => {
  const el = (scrollTop: number, scrollHeight = 2000, clientHeight = 600): Parameters<typeof nearBottom>[0] => ({
    scrollTop,
    scrollHeight,
    clientHeight
  })

  it('已经贴着底 ⇒ 跟', () => {
    expect(nearBottom(el(1400))).toBe(true)
  })

  // ★ 这条就是用户报的那件事:她一边输出一边把屏幕拽到底,人就没法往上翻历史。
  it('人翻上去看历史了 ⇒ 不跟', () => {
    expect(nearBottom(el(200))).toBe(false)
  })

  it('差一点点(松量之内)也算贴底', () => {
    expect(nearBottom(el(1400 - BOTTOM_SLACK))).toBe(true)
    expect(nearBottom(el(1400 - BOTTOM_SLACK - 1))).toBe(false)
  })

  it('内容还没超过一屏 ⇒ 算贴底(那时没有"翻上去"这回事)', () => {
    expect(nearBottom(el(0, 400, 600))).toBe(true)
  })
})

// 视口顶边压着第几行 —— 「重画之后把这一行放回原处」全靠它认人。
// ⚠️ 只能在这儿测:jsdom 里所有 rect 都是 0,拿真 DOM 测这段等于什么都没测。
describe('视口顶边压着第几行', () => {
  /** 每行高 100:第 i 行占 [100i, 100i+100)。 */
  const bottom = (i: number): number => 100 * i + 100

  it('顶边落在某一行中间 ⇒ 就是那一行', () => {
    expect(anchorAt(10, bottom, 250)).toBe(2)
  })

  it('顶边正好压在两行的缝上 ⇒ 算下面那一行(缝上那一行已经看不见了)', () => {
    expect(anchorAt(10, bottom, 300)).toBe(3)
  })

  it('还在最上面 ⇒ 第 0 行', () => {
    expect(anchorAt(10, bottom, -20)).toBe(0)
  })

  // ★ 整段都滚到视口上方去了(比如内容突然短了一大截)⇒ 说"没有",别硬指一行。
  it('全在视口上方 ⇒ -1', () => {
    expect(anchorAt(10, bottom, 5000)).toBe(-1)
  })

  it('一行都没有 ⇒ -1', () => {
    expect(anchorAt(0, bottom, 0)).toBe(-1)
  })

  // ★ 二分不许多问:800 行只问 10 次 rect,这是它能挂在每个 token 上的前提。
  it('只问 log₂N 次', () => {
    let asked = 0
    const counted = (i: number): number => {
      asked += 1
      return bottom(i)
    }
    anchorAt(800, counted, 12345)
    expect(asked).toBeLessThanOrEqual(12)
  })
})

// 文件行右边那半句。**Read 那一路是重点**:有文件行的卡不再印 argSummary,
// 而 Read 的 argSummary 正是「(lines 12-40)」—— 这儿不说,"读了哪一段"就没了。
describe('文件行的那半句', () => {
  it('新建 / 改了几处', () => {
    expect(fileHint({ path: '/a.ts', created: true })).toBe('新建')
    expect(fileHint({ path: '/a.ts', hunks: 3 })).toBe('改了 3 处')
  })

  it('Read 带范围就说范围,只有起点就说起点', () => {
    expect(fileHint({ path: '/a.ts', startLine: 12, endLine: 40 })).toBe('第 12–40 行')
    expect(fileHint({ path: '/a.ts', startLine: 12 })).toBe('第 12 行起')
  })

  // ★ 整份读完的空着才对 —— 硬凑一句「读了整份」是纯噪音。
  it('整份读完的不说话', () => {
    expect(fileHint({ path: '/a.ts' })).toBe('')
  })
})

// ⚠️ 这儿原来有一组「值班条那一行的 class」(dutyClass)。2026-08-05 值班条整个拆了,
//    "她正在工作"改由品牌条带的流光表达 —— 那组测试搬去了 busy.test.ts,判据也从
//    "这一段在不在跑"升成全局的"她在不在忙"。

// ── 列表那一层(2026-08-09 的三件事)────────────────────────────────────────

// ⚠️ 这份列表的**顺序是有意义的**:它就是「全部」时屏幕上那几节的顺序(电脑那头已经排好了,
//    见 main/phone-chat.ts 的 listChats),而项目的先后现在读的正是它 —— 所以这里刻意让
//    `p1` 排在 `p-top` 前面,和下面 PROJECTS(注册表原序,日常工作台在前)**故意相反**:
//    两者一致的话,"到底读的哪一份"这件事就测不出来了。
const LIST = [
  { id: 'tab-1', title: '改预览', projectId: 'p1', projectName: '甲项目', current: true, preview: '好', count: 2, at: 0 },
  { id: 'tab-2', title: '写文档', projectId: 'p1', projectName: '甲项目', current: true, preview: '嗯', count: 1, at: 0 },
  { id: 'tab-3', title: '记一笔', projectId: 'p-top', projectName: '日常工作台', current: false, preview: '好', count: 1, at: 0 }
]
// ⚠️ 两个项目都在**就地那台**引擎上 = 今天的常态,所以默认这几组里一枚引擎徽标都不该出现
//    (它存在的意义是"这一个跟别的不一样")。要验徽标的那一组自己换掉 `projectRows`。
const PROJECTS = [
  { id: 'p-top', name: '日常工作台', general: true, chats: 12, harnessId: 'local' },
  { id: 'p1', name: '甲项目', general: false, chats: 3, harnessId: 'local' }
]
/** `harness.list` 的回包 —— 引擎清单(id → 名字)。可换:有一组要验"问不到名字"。 */
const HARNESSES = [
  { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local' },
  { id: 'colima', name: 'Colima 执行节点', runtime: 'claude-code', location: 'remote' }
]

const asked: Array<{ op: string; arg: unknown }> = []
let failOps: string[] = []
/** 这两份是**可换的**:有几组要拿"项目交错着排"的列表(见「一个项目一张卡」那组)。 */
let listRows: unknown = LIST
let histRows: unknown = []
/** 项目单子和引擎清单也是可换的 —— 引擎徽标那一组要拿"绑在 colima 上的项目"来验。 */
let projectRows: unknown = PROJECTS
let harnessRows: unknown = HARNESSES
/** `chat.open` 的回包 —— 可换(默认还是原来那份空的新对话)。 */
let openReply: unknown = null
/** 在 `chat.open` 那一趟往返里跑一下 —— 模拟"回包还没到,实时事件先到了"。 */
let duringOpen: (() => void) | null = null
/**
 * 把**下一趟** `chat.open` 按在路上,直到你解开它。
 *
 * ⚠️ 为什么必须能按住:真机上这一趟最长等 10 秒,而"返回列表、点进另一段"是一下的事 ——
 *    也就是说**回包可以在你换了段之后才到**。而假 conn 是立即 resolve 的,微任务顺序恰好让
 *    "认归属"和"不认归属"两种写法给出同一个结果:测不出任何东西(2026-09-02 实测,变异
 *    验证当场证明那条断言是白写的)。一次性:被这一趟消费掉,后面那几趟照常立即回。
 */
let openGate: Promise<void> | null = null
const conn = {
  // 历史走的是 `askSlow`(它可能要几十秒)—— 两条路在这儿是同一个假的。
  askSlow: vi.fn(async (op: string, arg: unknown) => conn.ask(op, arg)),
  ask: vi.fn(async (op: string, arg: unknown) => {
    if (failOps.includes(op)) throw new Error('连不上')
    asked.push({ op, arg })
    if (op === 'chat.list') return listRows
    if (op === 'chat.history') return histRows
    if (op === 'chat.projects') return { projects: projectRows, current: 'p1' }
    if (op === 'harness.list') return harnessRows
    if (op === 'chat.new') return { id: 'tab-new', projectName: '日常工作台' }
    if (op === 'chat.open') {
      // 这一趟往返**期间**发生的事(实时事件到了、去问一句 wants)—— 「打底在路上」那一组用它。
      duringOpen?.()
      // ⚠️ 回包**先定下来再等**:被按住的这几百毫秒里 `openReply` 会被换成下一段的那份,
      //    等完再读就等于这一趟回了别人的内容(那不是任何真实服务端的行为)。
      const reply = openReply ?? { id: 'tab-new', title: '新对话', lines: [], gap: false, busy: false, options: { model: '', effort: 'high', mode: 'edit' } }
      const gate = openGate
      openGate = null // 一次性 —— 只按住这一趟
      if (gate) await gate
      return reply
    }
    // 历史那一段是只读快照,**刻意不带 options** —— 那儿没有会话可落(见 ChatView.options)。
    if (op === 'chat.open-session') return { id: 's-1', title: '历史', lines: [], gap: false, busy: false }
    if (op === 'chat.models') return [{ id: 'claude-opus-5', name: 'Opus', desc: '最强' }]
    return { ok: true }
  })
}

let host: HTMLElement
let view: ChatView

/** 建一个已经拉过一次数的列表页。 */
async function mount(): Promise<void> {
  document.body.innerHTML = '<div class="pane" id="h"></div>'
  host = document.getElementById('h')!
  asked.length = 0
  failOps = []
  listRows = LIST
  histRows = []
  projectRows = PROJECTS
  harnessRows = HARNESSES
  openReply = null
  duringOpen = null
  openGate = null
  view = new ChatView(host, () => conn as never, () => {})
  await view.refresh()
  asked.length = 0
}

beforeEach(mount)

describe('关掉一段', () => {
  // ★ 这一条守的是**结构**:一行现在有两颗按钮,外层必须是 div。写成 button 套 button 的话
  //   浏览器会把内层甩出去 —— 表现是"点标题也把这段关掉了",而 HTML 不会报任何错。
  it('每行两颗按钮,而且没有按钮套按钮', () => {
    const row = host.querySelector('.crow')!
    expect(row.tagName).toBe('DIV')
    expect(row.querySelector('[data-open]')).not.toBeNull()
    expect(row.querySelector('[data-close]')).not.toBeNull()
    expect(host.querySelector('button button')).toBeNull()
  })

  // ★ 「关闭」藏在左滑后面(误点一下的代价太大)。守的是**手势那一层认得出这一行** ——
  //   swipe-row.ts 全靠这三个 data 属性做委托,少一个就变成"划不开,而且那颗按钮再也点不到"。
  it('一行摆得出手势要的三层:行 / 跟手层 / 动作区', () => {
    const row = host.querySelector('.crow[data-swipe]')!
    const slide = row.querySelector('[data-swipe-slide]')!
    const act = row.querySelector('[data-swipe-act]')!
    // 「点进去」在跟手那一层里,「关闭」在被盖住的动作区里 —— 反了的话滑开露出来的是标题。
    expect(slide.querySelector('[data-open]')).not.toBeNull()
    expect(act.querySelector('[data-close]')).not.toBeNull()
    expect(slide.contains(act)).toBe(false)
  })

  it('点 × → 当场从列表上消失,并且发出 chat.close', async () => {
    ;(host.querySelector('[data-close="tab-1"]') as HTMLElement).click()
    // ★ 先消失再等回包:一次往返里那行还杵着会被读成"没生效",于是人再点一次。
    expect(host.querySelector('[data-open="tab-1"]')).toBeNull()
    expect(host.querySelector('[data-open="tab-2"]')).not.toBeNull()
    await Promise.resolve()
    expect(asked).toEqual([{ op: 'chat.close', arg: { id: 'tab-1' } }])
  })

  // ★ 静默回滚比不回滚更莫名其妙 —— 那一行自己飘回来而没有一句解释。
  it('关不掉就把那行放回去,并且说出来', async () => {
    failOps = ['chat.close']
    ;(host.querySelector('[data-close="tab-1"]') as HTMLElement).click()
    await Promise.resolve()
    await Promise.resolve()
    expect(host.querySelector('[data-open="tab-1"]')).not.toBeNull()
    expect(host.textContent).toContain('没关掉')
  })
})

describe('哪一段在等你答', () => {
  // 卡不再全局弹(见 prompt-sheet.ts),所以列表这一层是"她停在那儿等着"唯一的出口。
  it('在等的那一行有呼吸点,别的没有', () => {
    view.setWaiting(['tab-2'])
    const row = (id: string): Element => host.querySelector(`[data-open="${id}"]`)!.closest('.crow')!
    expect(row('tab-2').querySelector('.crow__wait')).not.toBeNull()
    expect(row('tab-1').querySelector('.crow__wait')).toBeNull()
  })

  it('答完就没了', () => {
    view.setWaiting(['tab-2'])
    view.setWaiting([])
    expect(host.querySelector('.crow__wait')).toBeNull()
  })
})

// 2026-08-10 改版:列表顶上那颗「＋ 新对话」拆了,开一段新的**只走底下那个输入框**。
// 这一组钉的是那条路上的三个判断(问不问 / 问的时候摆哪几行 / 默认是谁)—— 单子本身由
// main.ts 画在浮层里(#sendproj),它的布局归 e2e/phone-newproj-probe.mjs 管。
describe('新对话开在哪个项目', () => {
  // ★ 那颗键必须是**真的没了**:留着一个入口不改,就会出现"两个地方开新对话、规矩还不一样"。
  it('列表上没有「＋ 新对话」那颗键了', () => {
    expect(host.querySelector('[data-new]')).toBeNull()
    expect(host.querySelector('[data-newproj]')).toBeNull()
    expect(host.textContent).toContain('全部对话')
  })

  // ★ 停在「全部」= 去处还没定 ⇒ 发送时要问一句。
  it('停在「全部」时,发送前要问一句', () => {
    expect(view.needsProjectPick()).toBe(true)
    expect(view.composeHint()).toBe('说点什么,发送时挑项目')
  })

  // ★ 顶栏筛过一次之后**不再问第二遍**(2026-08-09 用户实测:"我已经按照项目筛选了")。
  it('筛到某个项目 ⇒ 不问了,那一句直接开在那儿', async () => {
    view.pickProject('p1')
    expect(view.needsProjectPick()).toBe(false)
    // 输入框那句提示读的是同一条规矩(defaultProjectId)—— 提示说开在 A、真开在 B 最难查。
    expect(view.composeHint()).toBe('说点什么,开在「甲项目」')
    await view.say('那就聊这个')
    expect(asked.filter((a) => a.op === 'chat.new')).toEqual([{ op: 'chat.new', arg: { projectId: 'p1' } }])
  })

  // ★ 单子上的先后 = 屏幕上那几节的先后(2026-08-10 用户要的),**不是注册表顺序**:
  //   LIST 里 p1 先出现,所以「甲项目」在前 —— 而注册表里日常工作台才是第一个。
  it('单子的顺序跟着「全部」时那几节走,默认是最上面那个', () => {
    expect(view.projectPicks()).toEqual([
      // `engine` 空串 = 就地那台,不画徽标(见「引擎徽标」那一组)。
      { id: 'p1', name: '甲项目', def: true, engine: '' },
      { id: 'p-top', name: '日常工作台', def: false, engine: '' }
    ])
    // 顶栏那个下拉读的是同一份顺序 —— 两处不一样的话,"最上面那个"就有两个答案。
    expect(view.projectMenu().map((i) => i.name)).toEqual(['全部', '甲项目', '日常工作台'])
    // 屏幕上那几组确实也是这个先后(判据取自真渲染出来的**卡上那枚标签**,不是自己再排一遍)。
    expect(Array.from(host.querySelectorAll('.card__tag')).map((s) => s.textContent)).toEqual(['甲项目', '日常工作台'])
    // 而节头**只剩一层**了 —— 项目名从节头里拿掉,换成了卡上的标签,所以这一屏的
    // `.sec__head` 仍然和待办/秘书那两屏是同一个东西(层级不靠调重一级来分)。
    expect(Array.from(host.querySelectorAll('.sec__head span')).map((s) => s.textContent)).toEqual([
      '全部对话',
      '以前的对话'
    ])
  })

  // ★ 标签必须在**卡里面**:`.card` 是 overflow:hidden(行的圆角靠它裁),挂在卡外面
  //   压着边框的那种做法会被裁掉一半 —— 而 DOM 上看不出任何异常。
  it('项目标签长在卡里,不是卡外面', () => {
    const tag = host.querySelector('.card__tag')!
    expect(tag.closest('.card')).not.toBeNull()
    // 而且是卡里的第一个孩子:它是这张卡的名字,不能夹在两行对话中间。
    expect(tag.parentElement!.firstElementChild).toBe(tag)
  })

  // 筛到某个项目之后不再出标签 —— 顶栏就写着是哪个,每张卡上再贴一遍是纯噪音
  // (同"选了项目就不出节头"那条老规矩,只是载体换了)。
  it('筛到某个项目 ⇒ 卡上不再贴标签', () => {
    view.pickProject('p1')
    expect(host.querySelector('.card__tag')).toBeNull()
  })

  // 项目在电脑那头被移出去之后,顶栏那个 id 就指着一个不存在的项目 —— 这时**退回问一句**,
  // 而不是让默认值悄悄落到别的项目上(开在哪儿是不能猜的)。
  it('筛的那个项目已经不认得了 ⇒ 退回问一句,不猜', () => {
    view.pickProject('p-gone')
    expect(view.needsProjectPick()).toBe(true)
  })

  it('挑了哪个就开在哪个', async () => {
    await view.create('第一句', [], 'p-top')
    expect(asked[0]).toEqual({ op: 'chat.new', arg: { projectId: 'p-top' } })
    // 挑完那一下要把话一起带走 —— 只开一段空对话的话,人还得再打一遍。
    expect(asked.find((a) => a.op === 'chat.send')).toEqual({
      op: 'chat.send',
      arg: { id: 'tab-new', text: '第一句', imageIds: [] }
    })
  })

  // ★ 项目单子还没取回来时**不能弹一张空单子** —— 那是一张点不动的纸,而这一下人已经按了发送。
  //   退回老路:直接开一段,由 main 兜底成日常工作台。
  it('还没有项目单子时不问,照旧直接开一段', async () => {
    document.body.innerHTML = '<div class="pane" id="h2"></div>'
    const bare = new ChatView(document.getElementById('h2')!, () => conn as never, () => {})
    bare.render()
    asked.length = 0
    expect(bare.needsProjectPick()).toBe(false)
    expect(bare.composeHint()).toBe('说点什么,开一段新的')
    await bare.say('先说着')
    expect(asked[0]).toEqual({ op: 'chat.new', arg: {} })
  })

  // ★ 详情页里不问:收件人就是眼前这一段,再问一句"开在哪个项目"是把人从对话里拽出去。
  it('进了某一段之后不问', async () => {
    await view.create()
    expect(view.needsProjectPick()).toBe(false)
  })
})

// ── 改档位(模型 / 用心程度 / 编辑模式)──────────────────────────────────────
// 这一组钉的是"这一层给不给改"和"改失败了会不会静默" —— 两种坏法都不会报错,而后者
// 恰恰最贵:你以为已经调到「尽力」了,于是把一件难事甩下去。
describe('改这一段的档位', () => {
  /** 开一段(走 chat.new → chat.open,和手机上那颗「＋ 新对话」同一条路)。 */
  async function opened(): Promise<void> {
    await view.create()
    asked.length = 0
  }

  it('停在列表上时不给改(没有收件人)', () => {
    expect(view.options()).toBeNull()
  })

  it('进了某一段 ⇒ 拿得到它此刻的档位', async () => {
    await opened()
    expect(view.options()).toEqual({ model: '', effort: 'high', mode: 'edit' })
  })

  // ★ 历史那一段只读:给一颗改不动的键比不给糟得多。
  it('历史那一段不给改', async () => {
    // 打开历史那条路在界面上是「以前的对话」里的一行(要先翻一遍历史),这儿直接走它的函数体。
    await (view as unknown as { openOne(id: string, history: boolean): Promise<void> }).openOne('s-1', true)
    expect(view.options()).toBeNull()
  })

  // ★ 只发这次改的那一样 —— 主进程那边**缺席 = 别动它**,整份发过去等于每次都把另外两样重申一遍。
  it('改一样就只发一样,而且屏上当场就变', async () => {
    await opened()
    const p = view.setOptions({ effort: 'ultracode' })
    // 先改屏再等回包:一次往返里胶囊还写着旧档会读成"点了没反应"。
    expect(view.options()?.effort).toBe('ultracode')
    await p
    expect(asked).toEqual([{ op: 'chat.set-options', arg: { id: 'tab-new', effort: 'ultracode' } }])
  })

  // ★ 静默回滚是这条链路上最坏的失效:档位自己弹回去,而你以为已经改了。
  it('改不成 ⇒ 弹回原档,并且在时间线里说出来', async () => {
    await opened()
    failOps = ['chat.set-options']
    await view.setOptions({ mode: 'auto' }).catch(() => undefined)
    expect(view.options()?.mode).toBe('edit')
    expect(host.textContent).toContain('档位没改成')
  })

  // ★ 电脑那头还是旧版本(给不出 options)⇒ 这一层就不给改。画一颗永远显示默认档、
  //   点了还报错的键,比没有它糟得多。
  it('电脑那头给不出档位时,这一层也不给改', async () => {
    await opened()
    ;(view as unknown as { open: { options?: unknown } }).open.options = undefined
    expect(view.options()).toBeNull()
    await view.setOptions({ effort: 'low' })
    expect(asked.filter((a) => a.op === 'chat.set-options')).toEqual([])
  })

  // ★ 模型单子问一次就存着(它是账号级的);取不到不缓存失败,下次点开再问。
  it('模型单子只问一次;问不到时退回内置那份', async () => {
    await opened()
    expect((await view.models()).some((m) => m.name === 'Opus')).toBe(true)
    await view.models()
    expect(asked.filter((a) => a.op === 'chat.models')).toHaveLength(1)

    failOps = ['chat.models']
    const bare = new ChatView(host, () => conn as never, () => {})
    const rows = await bare.models()
    // 内置那份里「不指定模型」永远在第一行 —— 没有它,换过模型就再也回不去默认。
    expect(rows[0]!.id).toBe('')
    expect(rows.length).toBeGreaterThan(1)
  })
})

// ── 打底和实时之间那道门(seq)────────────────────────────────────────────────
//
// 用户 2026-08-19 截图:同一句提问在手机上渲染成两条一模一样的紫气泡。根因不是"发了两次" ——
// 手机端**刻意不乐观上屏**(见 say()),那条 me 气泡只可能来自电脑那头的 `user` 事件。
// 真正的原因是 `chat.open` 的回包和 WS 上的实时/补齐事件是**两股各自到达的流**,而
// `pushEvent` 不幂等:没有共同坐标时,同一条事件被折两遍就多一行。
// 秘书屏 2026-08-04 栽的是一模一样的症状,解法就是这道门(histSeq + 往返期间的缓冲)——
// `butler.history` 早就带 seq 回来了,主对话这半边一直漏着。
describe('★ 打底和实时之间那道门', () => {
  const reply = (id: string, lines: Line[], seq: number): unknown => ({
    id,
    title: '一段',
    lines,
    gap: false,
    busy: false,
    cursor: 0,
    seq,
    options: { model: '', effort: 'high', mode: 'edit' }
  })
  const me = (): string[] => Array.from(host.querySelectorAll('.msg--me')).map((n) => n.textContent!)

  it('★ 打底里已经有的那条,实时再来一遍不折第二次', async () => {
    openReply = reply('tab-1', [{ who: 'me', text: '第四条你给个预览我看看' }], 12)
    await view.openById('tab-1')
    expect(me()).toEqual(['第四条你给个预览我看看'])
    // 序号不比接缝大 = 打底里已经吃过它了(补齐帧、别的设备触发的重播都会这样到)。
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '第四条你给个预览我看看' }, 12)
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '第四条你给个预览我看看' }, 11)
    expect(me()).toEqual(['第四条你给个预览我看看'])
    // 接缝之后的照收 —— 这道门只挡"已经吃过的",不是把实时整个关掉。
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '下一句' }, 13)
    expect(me()).toEqual(['第四条你给个预览我看看', '下一句'])
  })

  // ★ 判据必须是**序号**,不能是"文字一样就算重复":同一句话说两遍是常事(改一版、再改一版),
  //   按文字去重会把第二次真说的那句悄悄吃掉 —— 比多一条气泡难查得多。
  it('★ 同一句话真说两遍 ⇒ 两条都在(去重认的是序号,不是文字)', async () => {
    openReply = reply('tab-1', [], 12)
    await view.openById('tab-1')
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '再改一版' }, 13)
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '再改一版' }, 14)
    expect(me()).toEqual(['再改一版', '再改一版'])
  })

  // 不带序号的调用(老路径、别处的直调)一律当"最新的" —— 被这道门静默吃掉的话,
  // 表现是"她在说话但手机上不动",而没有任何报错。
  it('不带序号的一律当最新的,不被这道门吃掉', async () => {
    openReply = reply('tab-1', [], 999)
    await view.openById('tab-1')
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '没带序号' })
    expect(me()).toEqual(['没带序号'])
  })

  // ★★ 这一趟往返(几百毫秒)里她照样在说。不攒着的话,这期间的事件谁都不收 ——
  //    界面上**永久缺一截而且看不出来**(分派原本只认已经开着的那一段)。
  it('★★ 回包还没到就来的事件:按序号重放,不重不漏', async () => {
    openReply = reply('tab-1', [{ who: 'me', text: '打底里已经有了' }], 12)
    duringOpen = (): void => {
      view.onEvent({ kind: 'user', runId: 'tab-1', text: '打底里已经有了' }, 12) // 打底已含 ⇒ 丢
      view.onEvent({ kind: 'user', runId: 'tab-1', text: '路上说的' }, 13) // 打底之后 ⇒ 重放
    }
    await view.openById('tab-1')
    expect(me()).toEqual(['打底里已经有了', '路上说的'])
  })

  it('打开中的那一段,分派就要认它了(不然那一趟里的事件没人收)', async () => {
    const seen: boolean[] = []
    openReply = reply('tab-1', [], 12)
    duringOpen = (): void => void seen.push(view.wants('tab-1'), view.wants('tab-别的'))
    await view.openById('tab-1')
    expect(seen).toEqual([true, false])
    expect(view.wants('tab-1')).toBe(true)
    expect(view.wants('')).toBe(false)
  })

  // ⚠️ 换一段时**上一段可能还在跑**。它的事件混进这份缓冲,会被重放进新那一段的时间线里
  //    (那才是真正的"凭空多出来的节点")—— 所以缓冲判的是 runId,不是"此刻在不在打开中"。
  it('⚠️ 上一段还在跑,它的事件不许重放进新这一段', async () => {
    openReply = reply('tab-2', [], 12)
    duringOpen = (): void => view.onEvent({ kind: 'user', runId: 'tab-1', text: '上一段还在说' }, 99)
    await view.openById('tab-2')
    expect(me()).toEqual([])
  })

  // ★ 接缝是**跟着这一段**的:换一段之后,序号比上一段接缝小的事件必须照收 ——
  //   全局序号是单调的,但每一段的打底停在各自不同的位置。
  it('★ 换一段之后接缝重来(不拿上一段的序号挡新这一段)', async () => {
    openReply = reply('tab-1', [], 100)
    await view.openById('tab-1')
    openReply = reply('tab-2', [], 5)
    await view.openById('tab-2')
    view.onEvent({ kind: 'user', runId: 'tab-2', text: '序号比上一段小,但它是新的' }, 6)
    expect(me()).toEqual(['序号比上一段小,但它是新的'])
  })

  // 电脑那头还是旧版本、回包里没有 `seq` ⇒ 退回 -1 = 谁都不挡(宁可偶尔重一条,也不能整段不动)。
  it('回包不带 seq(电脑那头旧版本)⇒ 不挡任何东西', async () => {
    openReply = { id: 'tab-1', title: '一段', lines: [], gap: false, busy: false }
    await view.openById('tab-1')
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '照样进来' }, 1)
    expect(me()).toEqual(['照样进来'])
  })

  // 重取(断线重连回来、切回前台)走的是 refresh 那一支 —— **同一道门**,漏在那儿一样会重。
  it('重取那一趟里的事件也照样按序号重放', async () => {
    openReply = reply('tab-1', [], 12)
    await view.openById('tab-1')
    openReply = reply('tab-1', [{ who: 'me', text: '打底里已经有了' }], 20)
    duringOpen = (): void => {
      view.onEvent({ kind: 'user', runId: 'tab-1', text: '打底里已经有了' }, 20)
      view.onEvent({ kind: 'user', runId: 'tab-1', text: '重取途中说的' }, 21)
    }
    await view.refresh()
    expect(me()).toEqual(['打底里已经有了', '重取途中说的'])
  })

  // ── 同一条**实时**事件到两遍(2026-09-02)────────────────────────────────────
  //
  // 上面那几条挡的是"打底 vs 实时"这一种重叠。这几条挡的是另一种:**同一条实时事件被投递
  // 两次**。它真发生过 —— `net.ts` 漏出了第二条 socket(排着的那次重连没被取消 / 握手中
  // 回前台),而服务端按 deviceId 把广播发给该设备**全部活着的** socket,于是一个页面收两份。
  //
  // 两份带着**同一个 seq**,所以接缝只要跟着实时事件往前挪,第二份就自动被挡住 ——
  // 序号是全局单调的,"同一个 seq 只吃一次"该由吃它的人守住,不假定投递方不会重发。
  // 根因那条闸在 net.test.ts 的「一个页面只许一条 socket」。
  //
  // ⚠️ 指纹要记住:重的是 `user` / `notice` / `assistant-text` 这些**无条件 append** 的分支;
  //    工具卡(按 toolUseId 挡)和思考点(末条是 live think 就吞)自带去重,看着反而正常。
  //    2026-09-02 用户那张截图正是这个形状:两条紫气泡 + 两句「已停止。」+ 一张问话卡 +
  //    一个「思考中…」。
  const notes = (): string[] => Array.from(host.querySelectorAll('.msg--note')).map((n) => n.textContent!)

  it('★★ 同一个 seq 到两遍(一个页面两条 socket)⇒ 只折一次', async () => {
    openReply = reply('tab-1', [], 12)
    await view.openById('tab-1')
    const ev = { kind: 'user', runId: 'tab-1', text: '我的思路是按键固定不变' }
    view.onEvent(ev, 13)
    view.onEvent(ev, 13)
    expect(me()).toEqual(['我的思路是按键固定不变'])
    // 「已停止。」走 `notice` —— 一轮最多一条(agent-translate 的 terminal_reason 分支),
    // 所以两条挨在一起只可能是投递重了。
    view.onEvent({ kind: 'notice', runId: 'tab-1', text: '已停止。' }, 14)
    view.onEvent({ kind: 'notice', runId: 'tab-1', text: '已停止。' }, 14)
    expect(notes()).toEqual(['已停止。'])
  })

  // ★ 接缝必须算上**重放过的那几条**,不是只写回包那个数。漏了的话:打开那一趟里到的事件
  //   (序号 > 回包)被重放上屏,可接缝还停在回包那儿 —— 第二条 socket 送来的同一条照样过门。
  it('★ 重放上去的那几条也算进接缝(openOne)', async () => {
    openReply = reply('tab-1', [], 12)
    duringOpen = (): void => view.onEvent({ kind: 'user', runId: 'tab-1', text: '路上说的' }, 13)
    await view.openById('tab-1')
    expect(me()).toEqual(['路上说的'])
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '路上说的' }, 13)
    expect(me()).toEqual(['路上说的'])
  })

  it('★ 重放上去的那几条也算进接缝(refresh)', async () => {
    openReply = reply('tab-1', [], 12)
    await view.openById('tab-1')
    openReply = reply('tab-1', [], 20)
    duringOpen = (): void => view.onEvent({ kind: 'user', runId: 'tab-1', text: '重取途中说的' }, 21)
    await view.refresh()
    expect(me()).toEqual(['重取途中说的'])
    view.onEvent({ kind: 'user', runId: 'tab-1', text: '重取途中说的' }, 21)
    expect(me()).toEqual(['重取途中说的'])
  })

  // ★★ 重取这一趟最长等 10 秒,而返回列表、点进另一段是一下的事。回来时不认一认归属,
  //    就会把**另一段**的内容整份装进屏幕(标题、档位、时间线),读起来是"它自己跳回去了";
  //    顺带把接缝退回那一段的位置。同 `setOptions` / `loadHistory` 里那两处检查。
  it('★★ 重取回来时你已经点进另一段了 ⇒ 这一份整份丢掉', async () => {
    openReply = reply('tab-1', [{ who: 'me', text: 'A 段说的' }], 12)
    await view.openById('tab-1')

    // A 段的重取卡在路上(重连回来那次就是这么发的)。
    let release = (): void => {}
    openGate = new Promise<void>((r) => (release = r))
    const refreshing = view.refresh()

    // 这期间人返回列表、点进了 B 段 —— 这一趟正常回。
    openReply = reply('tab-2', [{ who: 'me', text: 'B 段说的' }], 14)
    await view.openById('tab-2')
    expect(view.openedId()).toBe('tab-2')

    // A 段那一趟这才回来。★ 它必须整份丢掉。
    release()
    await refreshing

    expect(view.openedId()).toBe('tab-2')
    expect(me()).toEqual(['B 段说的'])
  })
})

// ── 一个项目一张卡 ──────────────────────────────────────────────────────────
// 2026-08-13 用户截图报的:「日常工作台」在一屏上出现了两次,中间隔着 FuncTree。列表是按
// 时间混排的,而原来那版**按相邻合并** —— 项目被隔开一次就多摊出一张卡。
// 排序那条规矩(各自最新那一段的时间 + 5 分钟闸门)在 chat-order.test.ts 里单独钉,这儿
// 只验它**确实接到了屏幕上**。
describe('一个项目一张卡', () => {
  const MIN = 60_000
  const now = Date.now()
  /** 项目交错着排的一份列表:甲、日常、甲 —— 老做法会摊成三张卡。 */
  const woven = [
    { id: 't1', title: '改预览', projectId: 'p1', projectName: '甲项目', current: true, preview: '好', count: 1, at: now },
    { id: 't2', title: '记一笔', projectId: 'p-top', projectName: '日常工作台', current: false, preview: '好', count: 1, at: now - 20 * MIN },
    { id: 't3', title: '写文档', projectId: 'p1', projectName: '甲项目', current: true, preview: '嗯', count: 1, at: now - 30 * MIN }
  ]

  const tags = (): string[] => Array.from(host.querySelectorAll('.card__tag')).map((t) => t.textContent!)
  const cards = (): Element[] => Array.from(host.querySelectorAll('.chatgrp'))

  it('★★ 中间隔着别的项目,也还是一张卡', async () => {
    listRows = woven
    await view.refresh()
    expect(tags()).toEqual(['甲项目', '日常工作台'])
    expect(cards()).toHaveLength(2)
    // 那两段确实都在甲项目那张卡里(合并不能把谁弄丢)。
    expect(cards()[0]!.querySelectorAll('.crow')).toHaveLength(2)
  })

  // ★ 项目的先后 = 各自**最新那一段**的时间。甲项目最新的是刚才,日常是 20 分钟前 ⇒ 甲在前
  //   (差 20 分钟,远够那道 5 分钟的闸门)。
  it('★ 最近动过的项目排前面', async () => {
    listRows = [woven[1]!, woven[0]!, woven[2]!]
    await view.refresh()
    expect(tags()).toEqual(['甲项目', '日常工作台'])
  })

  // ★★ 闸门接上了没有:日常那边刚聊了一句(比甲新 1 分钟)——**不到 5 分钟就别动**,
  //    否则人正读着的那张卡会在眼皮底下换地方。
  it('★★ 只新了一分钟 ⇒ 卡片不换位', async () => {
    listRows = woven
    await view.refresh()
    expect(tags()).toEqual(['甲项目', '日常工作台'])
    listRows = [{ ...woven[1]!, at: now + 1 * MIN }, woven[0]!, woven[2]!]
    await view.refresh()
    expect(tags()).toEqual(['甲项目', '日常工作台'])
  })

  it('★ 新够了就换', async () => {
    listRows = woven
    await view.refresh()
    listRows = [{ ...woven[1]!, at: now + 6 * MIN }, woven[0]!, woven[2]!]
    await view.refresh()
    expect(tags()).toEqual(['日常工作台', '甲项目'])
  })

  // 顶栏下拉、发送时那张单子、"默认开在哪"三处读的是**同一份先后**(2026-08-10 的老规矩)——
  // 卡片换了位它们就得跟着换,不然"最上面那个"有两个答案。
  it('★ 下拉里的先后跟着卡片走', async () => {
    listRows = woven
    await view.refresh()
    expect(view.projectMenu().map((i) => i.name)).toEqual(['全部', '甲项目', '日常工作台'])
    expect(view.projectPicks()[0]!.def).toBe(true)
    expect(view.composeHint()).toBe('说点什么,发送时挑项目')
  })
})

// ── 引擎徽标(H6:手机多 harness 目标)─────────────────────────────────────────
//
// 手机上关于"这活儿在哪台机器上跑"的唯一痕迹就是这枚徽标,而它错的方式**全是静默的**:
// 藏掉徽标读作"跑在本机",而它恰恰是解释权限卡里那些陌生路径(`/home/…` 而不是 `/Users/…`)
// 的唯一线索。所以三件事都钉在这儿:就地那台不画、别的引擎一定画、名字问不到时画 id。
describe('引擎徽标', () => {
  /** 屏幕上真渲染出来的那几枚徽标(判据取真 DOM,不是再调一遍那个方法)。 */
  const badges = (): string[] => Array.from(host.querySelectorAll('.card__eng')).map((s) => s.textContent ?? '')

  it('都在就地那台时,一枚都不画 —— 常态不该长出装饰', () => {
    expect(badges()).toEqual([])
    // 「全部」那一格永远没有引擎:它横跨几台机器,挂谁的名字都是错的。
    expect(view.projectMenu().map((i) => i.engine)).toEqual(['', '', ''])
    expect(view.projectPicks().map((p) => p.engine)).toEqual(['', ''])
  })

  it('绑在别的引擎上 ⇒ 卡上、下拉里、发送单子里都写着引擎名', async () => {
    projectRows = [PROJECTS[0], { ...PROJECTS[1]!, harnessId: 'colima' }]
    await view.refresh()
    // 「甲项目」那张卡(它排第一,见 LIST 的顺序);另一个项目在就地那台,还是不画。
    expect(badges()).toEqual(['Colima 执行节点'])
    expect(view.projectMenu().map((i) => [i.name, i.engine])).toEqual([
      ['全部', ''],
      ['甲项目', 'Colima 执行节点'],
      ['日常工作台', '']
    ])
    // ★ 发送单子上最要紧:那一下决定这句话派给谁,而两台引擎能碰到的文件不是同一批。
    expect(view.projectPicks().find((p) => p.id === 'p1')!.engine).toBe('Colima 执行节点')
  })

  // ★ 这一条最值钱:引擎名问不到(电脑那头是旧版本、不认 `harness.list`)时,
  //   ① 徽标退回画 harnessId 本身 —— **绝不藏掉**(藏掉 = 静默说成"在本机跑");
  //   ② 对话列表照样出来 —— 它和列表是同一趟 `Promise.all`,一个 reject 混进去就是
  //     "引擎名问不到 ⇒ 一段对话都看不见"(历史那条已经付过这个学费)。
  it('引擎清单问不到:徽标退回画 id,而且不拖累对话列表', async () => {
    view = new ChatView(host, () => conn as never, () => {})
    failOps = ['harness.list']
    projectRows = [PROJECTS[0], { ...PROJECTS[1]!, harnessId: 'colima' }]
    await view.refresh()
    expect(badges()).toEqual(['colima'])
    expect(host.querySelectorAll('[data-open]')).toHaveLength(3)
  })

  it('引擎清单只问一次 —— 它是注册表数据,不像会话数那样一直在变', async () => {
    view = new ChatView(host, () => conn as never, () => {})
    asked.length = 0
    await view.refresh()
    await view.refresh()
    expect(asked.filter((a) => a.op === 'harness.list')).toHaveLength(1)
    // 项目那份**每次都重取**(里面的会话数一直在变)—— 两条规矩不能互相污染。
    expect(asked.filter((a) => a.op === 'chat.projects')).toHaveLength(2)
  })
})

// ── 「N 段」数不出来时(§5.6 / B4.5)────────────────────────────────────────────
//
// 项目下拉里那个数来自**那台引擎上的** `~/.claude/projects`。够不着时电脑那头回的是
// `chats: null` ——「数不出来」。它必须和 `0`(那个项目真没聊过)分得开:合成一种的话,
// 一次隧道断掉会在手机上显示「0 段」,而用户照着它下结论"这项目我还没聊过"。
describe('会话数数不出来:null 不是 0', () => {
  it('某个项目 null ⇒ 那一格原样是 null,别的项目照旧', async () => {
    projectRows = [PROJECTS[0], { ...PROJECTS[1]!, chats: null }]
    await view.refresh()
    expect(view.projectMenu().map((i) => [i.name, i.n])).toEqual([
      // ★ 「全部」这一格也得是 null:里面掺了一个数不出来的,那个总和就是错的
      //   ——「15 段」会被读成"一共就这些",而真相是"至少 15,还有一摊不知道"。
      ['全部', null],
      ['甲项目', null],
      ['日常工作台', 12]
    ])
  })

  it('全都数得出来 ⇒ 「全部」是真的总和(别顺手把这条也 null 掉)', async () => {
    expect(view.projectMenu().map((i) => i.n)).toEqual([15, 3, 12])
  })

  it('0 段照旧是 0 —— 那是「这个项目真没聊过」,是句真话', async () => {
    projectRows = [PROJECTS[0], { ...PROJECTS[1]!, chats: 0 }]
    await view.refresh()
    expect(view.projectMenu().map((i) => i.n)).toEqual([12, 0, 12])
  })
})

// ── 「以前的对话」那一节 ────────────────────────────────────────────────────
// 2026-08-13 用户:"历史会话列表样式有点丑,参考打开的会话列表样式实现"。丑的根因是结构:
// `.crow` 被直接挂在那颗 <button> 上,而它是个 display:flex 的横排容器(要摆下"跟手层 +
// 动作区")—— 于是标题行和项目名被并排摆成两列,而且少了 .crow__go 那份 padding,整行贴着
// 卡片边框。
describe('以前的对话:和上面那节同一套骨架', () => {
  const MIN = 60_000
  const now = Date.now()
  const HIST = [
    { id: 's1', title: '预匹配模式', projectId: 'p1', projectName: '甲项目', at: now },
    { id: 's2', title: '构建报警配置', projectId: 'p-top', projectName: '日常工作台', at: now - 30 * MIN },
    { id: 's3', title: '禁用弹窗权限', projectId: 'p1', projectName: '甲项目', at: now - 60 * MIN }
  ]

  /** 展开那一节(它是点开才拉的)。 */
  async function expand(): Promise<void> {
    histRows = HIST
    ;(host.querySelector('[data-hist]') as HTMLElement).click()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  const histRow = (): Element => host.querySelector('[data-hopen]')!.closest('.crow')!

  it('★★ 行是 .crow > .crow__go 两层,不是把 .crow 挂在按钮上', async () => {
    await expand()
    const row = histRow()
    expect(row.tagName).toBe('DIV')
    expect(row.querySelector('.crow__go')!.tagName).toBe('BUTTON')
    // 标题行是 .crow__go 的孩子 —— 挂在 .crow 上就会被那个横排容器摆成第二列。
    expect(host.querySelector('.crow__h')!.closest('.crow__go')).not.toBeNull()
    expect(host.querySelector('button button')).toBeNull()
  })

  // ★ 也按项目分卡,项目名收进卡上的标签 —— 每行再印一遍是纯噪音(同上面那节的规矩)。
  it('★ 按项目分卡,项目名在标签里而不在行里', async () => {
    await expand()
    // 只看这一节自己的标签(上面那节也有,混在一起数就成了"数总数")。
    expect(Array.from(host.querySelectorAll('#histsec .card__tag')).map((t) => t.textContent)).toEqual([
      '甲项目',
      '日常工作台'
    ])
    // 行里不再有项目名那一条副行(历史那份数据本来也没有 preview)。
    expect(histRow().querySelector('.crow__s')).toBeNull()
  })

  // ★ 点得开 —— 换结构最容易顺手弄丢的就是那个 data 属性(而界面上只表现为"点了没反应")。
  it('★ 点一行还是能打开那段历史', async () => {
    await expand()
    asked.length = 0
    ;(host.querySelector('[data-hopen]') as HTMLElement).click()
    await Promise.resolve()
    expect(asked.find((a) => a.op === 'chat.open-session')).toEqual({ op: 'chat.open-session', arg: { id: 's1' } })
  })
})

// ── 要说的话摆在哪儿 ────────────────────────────────────────────────────────
// 2026-08-13 用户实测:"提示放在最上面,打开是看不到了,得划了对话的最顶端才能看到"。
// 打开一段对话时视口贴到底(renderOne 的 jumpToEnd),而两条横幅原来都在滚动区最上面 ——
// 于是它们只对**已经往回滚了一整屏的人**可见,而那恰恰是正安心读着内容的人;要拦住/告知的
// 那一个,眼睛落在最后一句和输入框之间。「停一下」2026-08-06 就是照这条挪下去的。
describe('横幅摆在对话下面', () => {
  const openHistory = (): Promise<void> =>
    (view as unknown as { openOne(id: string, history: boolean): Promise<void> }).openOne('s-1', true)

  /**
   * 判据是**相对 `#chat` 的先后**,不是"第几个孩子":上面有「再往前」那一块,下面还可能
   * 跟着「停一下」,数下标会被它们带偏。
   */
  const below = (text: string): boolean => {
    const banner = Array.from(host.querySelectorAll('.banner--warn')).find((b) => b.textContent!.includes(text))
    if (!banner) throw new Error(`没画出那条横幅:${text}`)
    const chat = host.querySelector('#chat')!
    return !!(chat.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING)
  }

  it('★ 「只能看」那条在对话下面(一打开就在眼前)', async () => {
    await openHistory()
    expect(below('只能看')).toBe(true)
  })

  // ★ 缺的是**尾巴**那一截(实时那段没补上)—— 位置在尾巴上也更对得上它说的那件事。
  //   "以为看到了全部"是这条链路上最坏的失效,而看不到的提示等于没有提示。
  it('★ 「缺了一截」那条也在对话下面', async () => {
    await view.create()
    ;(view as unknown as { open: { gap: boolean } }).open.gap = true
    view.render()
    expect(below('没能补上')).toBe(true)
  })

  // ★ "永远在眼前"那一份挂在输入框上 —— 横幅翻两页就滚走了。说的是**后果**(会另开一段)
  //   而不是"发不出去":say() 在历史里确实会开一段新的。
  it('★ 输入框那句提示说的是"会另开一段新的"', async () => {
    await openHistory()
    expect(view.composeHint()).toBe('在这儿说话会另开一段新的')
  })

  // 普通那一段这一层不插话(空字符串 ⇒ main.ts 落回它自己那几句)。
  it('普通那一段不插话', async () => {
    await view.create()
    expect(view.composeHint()).toBe('')
  })
})

// ── 复制 ────────────────────────────────────────────────────────────────────
describe('复制', () => {
  /** jsdom 里没有剪贴板,也没有 execCommand —— 两条路都替掉,只看"取到的是哪段文字"。 */
  const stubClipboard = (): string[] => {
    const got: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (s: string) => (got.push(s), Promise.resolve()) }
    })
    return got
  }

  it('她的回话末尾有一颗复制键', () => {
    expect(msgHtml({ who: 'her', text: '写完了' })).toContain('data-copy="msg"')
  })

  // ★★ 那颗键上**不带下标**。带了的话同一条消息的 HTML 就随它在数组里的位置变,而对话满了
  //     之后每来一句就整体左移一格 —— 于是"每一行都变了",syncRows 的增量对账全部作废。
  it('★★ 键上不带下标(带了就毁掉增量重画)', () => {
    const h = msgHtml({ who: 'her', text: '写完了' })
    expect(h).not.toContain('data-i')
    // 同一条内容,画两次必须逐字相同 —— 这是 syncRows 拿 HTML 当指纹的前提。
    expect(msgHtml({ who: 'her', text: '写完了' })).toBe(h)
  })

  // ★ 流式期间不给:半截话复制走没有用,而那颗键会在每个 token 的重画里一直跳。
  it('★ 正在输出时不给这颗键', () => {
    expect(msgHtml({ who: 'her', text: '写到一半', live: true })).not.toContain('data-copy')
  })

  it('我说的那句、状态行都没有这颗键', () => {
    expect(msgHtml({ who: 'me', text: '帮我改一下' })).not.toContain('data-copy')
    expect(msgHtml({ who: 'note', text: '恢复点' })).not.toContain('data-copy')
  })

  // ★★ 复制的是**原始 markdown**,不是渲染完的纯文本(同电脑端 getText={() => item.text})。
  //    这一条同时钉住"取文本是现取的",不是把正文抄进 data 属性。
  it('★★ 复制到的是原文,不是渲染后的字', async () => {
    const got = stubClipboard()
    const box = document.createElement('div')
    box.innerHTML = msgHtml({ who: 'her', text: '**粗的** 和 `码`' })
    wireCopy(box, (btn) => (rowIndex(box, btn) === 0 ? '**粗的** 和 `码`' : undefined))
    ;(box.querySelector('.msgcopy') as HTMLElement).click()
    await Promise.resolve()
    expect(got).toEqual(['**粗的** 和 `码`'])
  })

  // ★★ 键上没有下标之后,"这颗键属于第几行"只能从 DOM 上数 —— 数错了就是**复制到别人的话**
  //     (而点下去看不出来:剪贴板里是另一条,屏幕上什么都没变)。
  it('★★ 第几行是从 DOM 上数出来的,不是读属性', () => {
    const box = document.createElement('div')
    const lines: Line[] = [
      { who: 'me', text: '你看看' },
      { who: 'her', text: '第一句' },
      { who: 'note', text: '恢复点' },
      { who: 'her', text: '第二句' }
    ]
    box.innerHTML = lines.map(msgHtml).join('')
    const btns = Array.from(box.querySelectorAll<HTMLElement>('.msgcopy'))
    expect(btns).toHaveLength(2)
    expect(btns.map((b) => rowIndex(box, b))).toEqual([1, 3])
    // 不在这个容器里的东西一律 -1(比如文件预览那块里的代码块键) —— 宁可复制不到,
    // 也不能拿一个瞎猜的下标去 lines 里取。
    const stray = document.createElement('button')
    expect(rowIndex(box, stray)).toBe(-1)
  })

  // ★ 代码块那颗取的是旁边 pre 里的正文。jsdom 的 innerText 不实现,退回 textContent ——
  //   这条断言只关心"取的是这一块代码",不关心换行细节。
  it('代码块那颗取到的是这块代码', async () => {
    const got = stubClipboard()
    const box = document.createElement('div')
    box.innerHTML = '<div class="codeblock"><button class="mdcopy" data-copy="code"></button><pre>npm run build</pre></div>'
    const pre = box.querySelector('pre') as HTMLElement
    Object.defineProperty(pre, 'innerText', { value: 'npm run build' })
    wireCopy(box, () => undefined)
    ;(box.querySelector('.mdcopy') as HTMLElement).click()
    await Promise.resolve()
    expect(got).toEqual(['npm run build'])
  })

  // ★★ 工具卡里的代码块也有这颗键,而工具卡的展开/收起挂在同一块 box 上。不拦住这一下,
  //     "复制一下"会顺手把整张卡折起来 —— 而那正是最难查的那类交互 bug。
  it('★★ 点复制不会顺手把工具卡折起来', async () => {
    stubClipboard()
    const box = document.createElement('div')
    box.innerHTML =
      '<div class="tl tl--tool is-open" data-tool="t1"><div class="codeblock">' +
      '<button class="mdcopy" data-copy="code"></button><pre>x</pre></div></div>'
    const { wireToolToggles } = await import('./chat-view')
    wireToolToggles(box)
    wireCopy(box, () => undefined)
    ;(box.querySelector('.mdcopy') as HTMLElement).click()
    await Promise.resolve()
    expect((box.querySelector('.tl--tool') as HTMLElement).classList.contains('is-open')).toBe(true)
  })
})

// ── 清单卡:折叠归折叠,数目是真的 ────────────────────────────────────────────
//
// 用户 2026-08-13 报的:同一份清单电脑端「21/22」,PWA 上「8/8」。根子在 chat-lines.ts
// (数据层砍到 8 条,砍完才算分子分母),那条钉在 shared/chat-lines.test.ts;这一组钉的是
// 手机这一层的补偿:**摊开的行可以少,头上那个数不能少**。
describe('清单卡', () => {
  const list = (n: number, done: number): Line[] => [
    {
      who: 'todos',
      text: '',
      todos: Array.from({ length: n }, (_, i) => ({
        text: `第 ${i} 件`,
        status: i < done ? 'completed' : 'pending'
      }))
    }
  ]
  const card = (n: number, done: number): HTMLElement => {
    const box = document.createElement('div')
    box.innerHTML = msgHtml(list(n, done)[0]!)
    return box
  }

  // ★★ 这一条就是那张截图。22 条做完 21 条,头上必须是 21/22 —— 哪怕只摊得出 8 行。
  it('★★ 长清单:头上是全量的 21/22,不是摊出来那几条的 8/8', () => {
    const box = card(22, 21)
    expect((box.querySelector('.tl__name') as HTMLElement).textContent).toBe('21/22')
    expect(box.querySelectorAll('.tl__todo')).toHaveLength(22)
    // 第 9 条起收起来(CSS 认 is-more);而「还有几条」得说出来 —— 不说的话
    // 「摊到第 8 条就没了」和「清单只有 8 条」在屏幕上长得一模一样。
    expect(box.querySelectorAll('.tl__todo.is-more')).toHaveLength(14)
    expect((box.querySelector('.tl__todo-more') as HTMLElement).textContent).toContain('还有 14 条')
    expect((box.querySelector('.tl--todos') as HTMLElement).classList.contains('is-open')).toBe(false)
  })

  it('八条以内不折叠,也不挂那句提示', () => {
    const box = card(8, 3)
    expect(box.querySelectorAll('.tl__todo.is-more')).toHaveLength(0)
    expect(box.querySelector('.tl__todo-more')).toBeNull()
    expect((box.querySelector('.tl--todos') as HTMLElement).classList.contains('is-open')).toBe(true)
  })

  // ★ 展开挂在和工具卡同一个委托上(data-tool = 这张卡的展开键)。原来那个 handler 只
  //   `closest('.tl--tool')`,清单卡点了没反应 —— 那 14 条就真的谁也看不到。
  // ⚠️ 这一条会**留下痕迹**(展开态记在模块级的 openTools 里,清不掉),所以用一份和上面
  //    两条都不一样的清单 —— 展开键从内容算,内容不撞,上面那两条就不会被这一下弄成开着的。
  it('★ 点一下就展开,重画之后还是开着', () => {
    const box = card(21, 20)
    wireToolToggles(box)
    ;(box.querySelector('.tl__todo-more') as HTMLElement).click()
    expect((box.querySelector('.tl--todos') as HTMLElement).classList.contains('is-open')).toBe(true)
    // 重画时这张卡会被重建(它的 HTML 变了):展开态记在模块里(openTools),不是 DOM 上的
    // 类名 —— 否则就是"点开了又自己合上"。
    expect(msgHtml(list(21, 20)[0]!)).toContain('is-open')
  })
})

// ── 增量重画 ────────────────────────────────────────────────────────────────
//
// 这一组钉的东西**看不见** —— 画错了屏幕上也没异样,只有手机发烫和"翻不到更早的对话"
// (它们是同一件事:每个 token 把整段对话拆了重建,所以 MAX_LINES 才只能卡在 200)。
// 所以断言的不是"画出来长什么样",而是**哪些节点被留下了** —— 用节点身份(===)验,
// 那是"没重建"的唯一硬证据。
describe('对话增量重画', () => {
  /** 每行画一个顶层元素,和 msgHtml 的约定一致。 */
  const rows = (...t: string[]): string[] => t.map((s) => `<div class="tl">${s}</div>`)
  const boxOf = (html: string[]): HTMLElement => {
    const box = document.createElement('div')
    syncRows(box, html, [])
    return box
  }
  const ids = (box: HTMLElement): Element[] => Array.from(box.children)
  const texts = (box: HTMLElement): string[] => Array.from(box.children).map((e) => e.textContent ?? '')

  it('空容器:全画出来,返回的就是新插的那些', () => {
    const box = document.createElement('div')
    const fresh = syncRows(box, rows('一', '二'), [])
    expect(texts(box)).toEqual(['一', '二'])
    expect(fresh).toEqual(ids(box))
  })

  // ★★ 流式:她那句在长,前面几十行一个都不许动。
  it('★★ 只有最后一行在长 ⇒ 前面的节点原封不动', () => {
    const before = rows('一', '二', '写到一')
    const box = boxOf(before)
    const keep = ids(box).slice(0, 2)
    const fresh = syncRows(box, rows('一', '二', '写到一半'), before)
    expect(texts(box)).toEqual(['一', '二', '写到一半'])
    // 前两个是**同一批对象** —— 重建过的话这里会是新节点。
    expect(ids(box).slice(0, 2)).toEqual(keep)
    expect(fresh).toHaveLength(1)
  })

  it('末尾追加:老的全留着,只插新的', () => {
    const before = rows('一', '二')
    const box = boxOf(before)
    const keep = ids(box)
    syncRows(box, rows('一', '二', '三'), before)
    expect(ids(box).slice(0, 2)).toEqual(keep)
    expect(texts(box)).toEqual(['一', '二', '三'])
  })

  // ★★ 这一条是抬 MAX_LINES 的**前提**:满了之后每来一行,整份数组就左移一格。认不出这
  //     一下的话,每一帧都是"每一行都对不上" —— 也就是退回全片重建,越长越慢。
  it('★★ 数组左移一格:只掉队首那个,其余原样留着', () => {
    const before = rows('一', '二', '三')
    const box = boxOf(before)
    const keep = ids(box).slice(1)
    const fresh = syncRows(box, rows('二', '三', '四'), before)
    expect(texts(box)).toEqual(['二', '三', '四'])
    expect(ids(box).slice(0, 2)).toEqual(keep)
    expect(fresh).toHaveLength(1)
  })

  // ★★ 往前翻一页:头上插进来几百行,而**屏幕上原有的那些一个都不许动** —— 动了的话
  //     滚动位置那一下补偿(loadEarlier 里 scrollTop += 高度差)就补在一堆新节点上,
  //     人正读着的那一行会跳走。
  it('★★ 头部插入:老的那些原封不动,只在前面补', () => {
    const before = rows('三', '四')
    const box = boxOf(before)
    const keep = ids(box)
    const fresh = syncRows(box, rows('一', '二', '三', '四'), before)
    expect(texts(box)).toEqual(['一', '二', '三', '四'])
    expect(ids(box).slice(2)).toEqual(keep)
    expect(fresh).toHaveLength(2)
  })

  // 头部插入的同时尾巴也变了(翻页那一趟网络回来时她又说了一句)⇒ 走不了快路径,
  // 但结果仍然要对。
  it('头部插入 + 尾巴也变了:画出来还是对的', () => {
    const before = rows('三', '四')
    const box = boxOf(before)
    syncRows(box, rows('一', '二', '三', '四改了'), before)
    expect(texts(box)).toEqual(['一', '二', '三', '四改了'])
  })

  it('中间那行变了:它和它后面的重建,前面的不动', () => {
    const before = rows('一', '二', '三')
    const box = boxOf(before)
    const keep = ids(box)[0]!
    syncRows(box, rows('一', '改了', '三'), before)
    expect(texts(box)).toEqual(['一', '改了', '三'])
    expect(ids(box)[0]).toBe(keep)
  })

  it('变短了(比如换了一段对话):多出来的节点删掉', () => {
    const before = rows('一', '二', '三')
    const box = boxOf(before)
    syncRows(box, rows('一'), before)
    expect(texts(box)).toEqual(['一'])
  })

  it('一行都没变 ⇒ 一个节点都不碰,也没有新节点', () => {
    const before = rows('一', '二')
    const box = boxOf(before)
    const keep = ids(box)
    expect(syncRows(box, before, before)).toEqual([])
    expect(ids(box)).toEqual(keep)
  })

  // ★ 平移认错了也只是白重建一遍,**不能画错**。两行内容一模一样时 indexOf 会找到前一个,
  //   这条钉的就是那时候结果仍然对得上。
  it('★ 有重复内容时:最坏只是多重建,画出来仍然是对的', () => {
    const before = rows('同', '同', '尾')
    const box = boxOf(before)
    syncRows(box, rows('同', '尾', '新'), before)
    expect(texts(box)).toEqual(['同', '尾', '新'])
  })

  // ⚠️ 容器被整屏重画换掉时,底稿必须清零(ChatView.renderOne 里那一句)。这条把"忘了清"
  //    的后果钉死:打开一段对话只看得见最后几行。
  it('⚠️ 拿着旧底稿对一个空容器 = 只补个尾巴(所以 renderOne 必须清零)', () => {
    const before = rows('一', '二', '三')
    const empty = document.createElement('div')
    syncRows(empty, rows('一', '二', '三', '四'), before)
    expect(texts(empty)).toEqual(['四'])
  })
})

// 上面那组用的 `ALL` 就是"不筛"那个哨兵 —— 引一下,免得它被当成没人用的导出删掉。
describe('「全部」是个哨兵,不是项目 id', () => {
  it('不会撞上真的项目 id', () => {
    expect(PROJECTS.some((p) => p.id === ALL)).toBe(false)
  })
})

// ── 正文里的文件提及:落地 ───────────────────────────────────────────────────
//
// 标记那一半在 md.test.ts。这一组钉的是**落到哪一档**:「已知」(data-file,这段会话碰过)
// 还是「待现查」(data-chat,格式像但没碰过 —— 2026-09 起也可点,点了让电脑按项目根现查,
// 见 phone-ops.ts 的 mention.resolve)。两档**都**加 `is-file`,视觉上刻意不区分。
describe('正文里的文件提及:落到哪一档', () => {
  const ABS = '/Users/me/work/selena/src/mobile/src/chat-view.ts'
  const CHAT_ID = 'chat-1'
  /** 一屏:一张画着文件行的工具卡 + 一句带提及的正文。 */
  const screen = (mention: string, files: string[] = [ABS]): HTMLElement => {
    const box = document.createElement('div')
    box.innerHTML =
      files.map((f) => `<button class="tl__file" data-file="${f}">x</button>`).join('') +
      `<div class="msg md"><p>改了 <code data-mention="${mention}">${mention}</code></p></div>`
    return box
  }

  it('对得上屏幕上那条文件行 ⇒ 打上 data-file(浮层认的就是它)', () => {
    const box = screen('chat-view.ts')
    hydrateMentions(box, CHAT_ID)
    const code = box.querySelector('code') as HTMLElement
    expect(code.dataset.file).toBe(ABS)
    expect(code.dataset.chat).toBeUndefined()
    expect(code.classList.contains('is-file')).toBe(true)
  })

  // 这段会话没碰过的文件:落不到 data-file,但一样可点 —— 打上 data-chat,点了让
  // file-view.ts 发 mention.resolve 去问电脑「这个项目根里真有没有这个文件」。
  it('这段会话没碰过的文件 ⇒ 打上 data-chat,一样可点', () => {
    const box = screen('package.json')
    hydrateMentions(box, CHAT_ID)
    const code = box.querySelector('code') as HTMLElement
    expect(code.dataset.file).toBeUndefined()
    expect(code.dataset.chat).toBe(CHAT_ID)
    expect(code.classList.contains('is-file')).toBe(true)
  })

  it('★ 好几个同名的 ⇒ 不许猜(手机上没有 ⌘P 那种摊开让人挑的东西),转去待现查那档', () => {
    const box = screen('index.ts', ['/w/a/index.ts', '/w/b/index.ts'])
    hydrateMentions(box, CHAT_ID)
    const code = box.querySelector('code') as HTMLElement
    expect(code.dataset.file).toBeUndefined()
    expect(code.dataset.chat).toBe(CHAT_ID)
  })

  it('行号跟着落到浮层认的那两个属性上', () => {
    const box = document.createElement('div')
    box.innerHTML =
      `<button class="tl__file" data-file="${ABS}">x</button>` +
      `<code data-mention="chat-view.ts" data-mention-line="12" data-mention-end-line="20">x</code>`
    hydrateMentions(box, CHAT_ID)
    const code = box.querySelector('code') as HTMLElement
    // file-view.ts 的 wire 读的是 data-line / data-line-end(不是 mention 那两个)。
    expect(code.dataset.line).toBe('12')
    expect(code.dataset.lineEnd).toBe('20')
  })

  it('这一屏一个文件行都没有 ⇒ 全部转去待现查那档', () => {
    const box = document.createElement('div')
    box.innerHTML = '<code data-mention="a.ts">a.ts</code>'
    hydrateMentions(box, CHAT_ID)
    const code = box.querySelector('code') as HTMLElement
    expect(code.dataset.file).toBeUndefined()
    expect(code.dataset.chat).toBe(CHAT_ID)
    expect(code.classList.contains('is-file')).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 正读着历史,别把屏幕拽走(2026-08-31,用户实测)
// ─────────────────────────────────────────────────────────────────────────────
//
// 原话:「pwa 中,我将会话向上翻页查看历史会话,仍然会受到会话更新的影响,被往下拉一些」。
//
// 最狠的一条是 `renderOne` 里那句无条件的 `host.innerHTML = …` + `jumpToEnd = true`:
// 它把整屏推倒重建、并**强制吸底**。而走到它的不只是"点开一段对话" ——
//   · `refresh()`(切回这一屏、重连、下拉刷新)每次都走;
//   · `onEvent` 收到一条 `busy`(她开始/结束干活)也走。
// 于是她一开口,正往上翻着读的人就被一把拽到最新。
//
// ⚠️ 判据是**节点身份**(`toBe`,同一个对象),不是"长得一样"。这是 jsdom 里唯一测得到的
//    那一半:滚动位置要真实布局才有意义(那半在真机上,而实时事件没法从探针注进手机页面,
//    见 e2e/README 里那条),但"节点有没有被换掉"恰恰是位置丢失的**充分条件** ——
//    整片重建之后,scrollTop 指的已经不是同一处了,补都没得补。
describe('正读着历史,别把屏幕拽走', () => {
  const lines = (n: number, mark = 'x'): Line[] =>
    Array.from({ length: n }, (_, i) => ({ who: i % 2 ? 'her' : 'me', text: `${mark} 第 ${i} 句` }) as Line)

  const flush = async (): Promise<void> => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  /** 点进 tab-1,拿到 #chat 里那批节点。 */
  async function open(extra: Record<string, unknown> = {}): Promise<HTMLElement[]> {
    openReply = { id: 'tab-1', title: '一段', lines: lines(8), gap: false, busy: false, ...extra }
    ;(host.querySelector('[data-open="tab-1"]') as HTMLElement).click()
    await flush()
    return Array.from(host.querySelector('#chat')!.children) as HTMLElement[]
  }

  const rowsNow = (): HTMLElement[] => Array.from(host.querySelector('#chat')!.children) as HTMLElement[]

  it('她开始干活(busy)⇒ 只多一颗「停一下」,时间线一个节点都没换', async () => {
    const was = await open()
    expect(was.length).toBe(8)
    view.onEvent({ kind: 'busy', runId: 'tab-1', busy: true })
    expect(host.querySelector('[data-stop]')).not.toBeNull()
    const now = rowsNow()
    expect(now.length).toBe(was.length)
    now.forEach((el, i) => expect(el).toBe(was[i]))
  })

  it('她干完了 ⇒ 那颗键收掉,时间线还是原来那批节点', async () => {
    const was = await open({ busy: true })
    expect(host.querySelector('[data-stop]')).not.toBeNull()
    view.onEvent({ kind: 'busy', runId: 'tab-1', busy: false })
    expect(host.querySelector('[data-stop]')).toBeNull()
    rowsNow().forEach((el, i) => expect(el).toBe(was[i]))
  })

  // ★ 切回这一屏 / 重连都走 refresh() —— 它也曾经是一次整屏重建 + 吸底。
  it('重新拉一遍这一段(refresh)⇒ 老那几行还是老节点,只补新的', async () => {
    const was = await open()
    openReply = { id: 'tab-1', title: '一段', lines: [...lines(8), { who: 'her', text: '刚说的新的一句' }], gap: false, busy: false }
    await view.refresh()
    await flush()
    const now = rowsNow()
    expect(now.length).toBe(9)
    was.forEach((el, i) => expect(now[i]).toBe(el))
    expect(now[8]!.textContent).toContain('刚说的新的一句')
  })

  // ★ 反过来也要成立:真换了一段对话时**必须**推倒重建(不然新旧两段的行会对错账)。
  it('换到另一段对话 ⇒ 整片重建', async () => {
    const was = await open()
    openReply = { id: 'tab-2', title: '另一段', lines: lines(5, 'y'), gap: false, busy: false }
    await view.openById('tab-2')
    await flush()
    const now = rowsNow()
    expect(now.length).toBe(5)
    expect(now[0]).not.toBe(was[0])
    expect(host.querySelector('#chat')!.textContent).toContain('y 第 0 句')
    expect(host.querySelector('#chat')!.textContent).not.toContain('x 第 0 句')
  })

  // ★ 三条尾巴仍然在对话**下面**(2026-08-06 用户拍板的位置),别在重构里搬家。
  it('「停一下」和两条横幅都在 #chat 后面', async () => {
    await open({ gap: true, busy: true })
    const kids = Array.from(host.children)
    const chat = kids.findIndex((k) => k.id === 'chat')
    const tail = kids.findIndex((k) => k.id === 'tail')
    expect(chat).toBeGreaterThanOrEqual(0)
    expect(tail).toBeGreaterThan(chat)
    expect(host.querySelector('#tail')!.textContent).toContain('停一下')
    expect(host.querySelector('#tail')!.textContent).toContain('没能补上')
    // 「再往前」照旧在对话**上面**。
    expect(kids.findIndex((k) => k.id === 'earlier')).toBeLessThan(chat)
  })
})

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 冷启动先画盘上那份旧清单(见 snapshot.ts)。
//
// 这一组钉的全是**"它会不会把旧的说成新的"** —— 屏幕上有内容、不报错、而人是照着它点进去的。
describe('冷启动先画盘上那份旧的', () => {
  const STALE = [{ id: 'tab-old', title: '上次那段', projectId: 'p1', projectName: '甲项目', current: true, preview: '…', count: 1, at: 0 }]
  /** 刚 new 出来、**一次数都没拉过**的那一刻 —— 冷启动就是这个状态。 */
  const bare = (): ChatView => {
    document.body.innerHTML = '<div class="pane" id="cold"></div>'
    return new ChatView(document.getElementById('cold')!, () => conn as never, () => {})
  }
  const shown = (): string[] => Array.from(document.querySelectorAll('[data-open]')).map((e) => e.textContent ?? '')

  it('还没连上也有内容,而且**明说**它是旧的', () => {
    bare().seed(STALE, Date.now() - 90 * 60_000)
    expect(shown().join('')).toContain('上次那段')
    const b = document.querySelector('.banner--warn')!
    expect(b.textContent).toContain('还没连上')
    expect(b.textContent).toContain('1 小时前')
  })

  it('真数据回来 ⇒ 横幅下去、内容换掉', async () => {
    const v = bare()
    v.seed(STALE, Date.now() - 90 * 60_000)
    await v.refresh()
    expect(document.querySelector('.banner--warn')).toBeNull()
    expect(shown().join('')).not.toContain('上次那段')
    expect(shown().join('')).toContain('改预览')
  })

  // ★ 赛跑:本地读是同步的、网络那趟几百毫秒,但重连会再走一次 `start()`。
  //   用三天前的盖掉刚拉回来的 = 界面自己往回退,而且不报错。
  it('已经有真数据了就不让旧的盖上去', async () => {
    const v = bare()
    await v.refresh()
    v.seed(STALE, Date.now() - 3 * 24 * 3600_000)
    expect(shown().join('')).toContain('改预览')
    expect(shown().join('')).not.toContain('上次那段')
    expect(document.querySelector('.banner--warn')).toBeNull()
  })

  // ★★ 这一条守的是 snapshot.ts 里 `Stamped` 那条不变量:时间戳**跟着数据走**。
  //    从盘上捞出来的那一份交出去时带的仍然是它当初那个 `at`,不是"现在" ——
  //    否则下一次落盘会把三天前的清单重新说成是刚拿到的。
  it('盘上那份交出去时,带的还是它当初那个时间', () => {
    const v = bare()
    const at = Date.now() - 3 * 24 * 3600_000
    v.seed(STALE, at)
    expect(v.summaries()).toEqual({ at, rows: STALE })
  })

  it('真数据交出去时带的是此刻', async () => {
    const v = bare()
    const t0 = Date.now()
    await v.refresh()
    const got = v.summaries()!
    expect(got.rows.length).toBe(LIST.length)
    expect(got.at).toBeGreaterThanOrEqual(t0)
  })

  // ★★ 这一条是那条不变量真正要挡的事:在某一段对话里待着时,`refresh()` 刷的是**那一段**,
  //    列表一个字都没动 —— 它的时间戳就必须停在原处。早一版是落盘时写 `Date.now()`,
  //    于是一小时前拉的列表下次冷启动会自称「不到一分钟前」。
  it('在一段对话里刷新 ⇒ 列表的时间戳**不动**', async () => {
    const v = bare()
    await v.refresh()
    const was = v.summaries()!.at
    await (v as unknown as { openOne(id: string, history: boolean): Promise<void> }).openOne('tab-1', false)
    await new Promise((r) => setTimeout(r, 2))
    // 这一趟走的是"刷新打开着的那一段"那一支,列表一个字都没动。
    await v.refresh()
    expect(v.summaries()!.at).toBe(was)
  })

  it('什么都没有时回 null', () => {
    expect(bare().summaries()).toBeNull()
  })

  it('空的那份不画(满屏空白加一句「1 小时前」只会让人以为电脑上真没开着对话)', () => {
    bare().seed([], Date.now() - 60_000)
    expect(document.querySelector('.banner--warn')).toBeNull()
  })

  it('取数失败时横幅**留着** —— 屏幕上那份确实还是旧的', async () => {
    const v = bare()
    v.seed(STALE, Date.now() - 90 * 60_000)
    failOps = ['chat.list']
    await v.refresh()
    failOps = []
    expect(document.querySelector('.banner--bad')?.textContent).toContain('连不上')
    expect(document.querySelector('.banner--warn')?.textContent).toContain('1 小时前')
    expect(shown().join('')).toContain('上次那段')
  })
})
