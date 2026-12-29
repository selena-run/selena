// 「她在不在干活」的全局电平 —— 品牌条带流不流就看它。
//
// 这块全是"改错了不会报错"的判断:条带该流的时候不流(她在忙你看不出来)、不该流的时候
// 一直流(它在说假话),两种都不会抛异常。所以逐条钉。
//
// 变异验证(逐条实测过):
//   · `seed()` 里的 `this.running.clear()` 删掉(改成合并)→「断线期间结束的那些必须消失」变红
//   · `note()` 的返回改成 `return true` → 「同一段重复 busy:true ⇒ 不算翻转」变红
//   · `edgeOf()` 里 `p['busy'] === true` 改成 `!!p['busy']` → 「busy 不是布尔真 ⇒ 当没在跑」变红
//   · 两个 Set 合成一个(bg 也写进 running)→ 「派完子代理那一轮结束了,条带不许熄」变红

import { beforeEach, describe, expect, it } from 'vitest'
import { brandClass, BusyLevel } from './busy'

let b: BusyLevel

beforeEach(() => {
  b = new BusyLevel()
})

describe('她在不在干活', () => {
  it('什么都没听说 ⇒ 闲着', () => {
    expect(b.active()).toBe(false)
  })

  it('开跑那条 busy 之后一直算在忙 —— 中间几百条别的事件都不影响', () => {
    b.note({ kind: 'busy', runId: 't1', busy: true })
    for (let i = 0; i < 300; i++) b.note({ kind: 'delta', runId: 't1', text: '嗯' })
    expect(b.active()).toBe(true)
  })

  // ★ 这条是"为什么记 Set 而不是一个布尔":同时有几段在跑时,一段结束不等于她闲了。
  it('几段同时跑 ⇒ 其中一段结束了还算在忙,全停了才闲', () => {
    b.note({ kind: 'busy', runId: 't1', busy: true })
    b.note({ kind: 'busy', runId: 'butler', busy: true })
    b.note({ kind: 'busy', runId: 't1', busy: false })
    expect(b.active()).toBe(true)
    b.note({ kind: 'busy', runId: 'butler', busy: false })
    expect(b.active()).toBe(false)
  })

  // ★ 秘书后台巡视也是她在办事,而条带是全局的一条 —— "只有你正看着的那段才算"会让
  //   "她在忙"取决于你站在哪一屏,那不是真相。
  it('秘书那段也算在干活', () => {
    b.note({ kind: 'busy', runId: 'butler', busy: true })
    expect(b.active()).toBe(true)
  })

  // ★ 整理记忆的收尾会清一次 busy(否则电脑那头输入框卡着转圈),但那是**一轮中间** ——
  //   跟着熄的话,条带会在压缩那几秒里说假话:她明明还在忙。
  it('整理记忆的收尾不熄条带 —— 那不是一轮的终点', () => {
    b.note({ kind: 'busy', runId: 't1', busy: true })
    expect(b.note({ kind: 'busy', runId: 't1', busy: false, reason: 'compact' })).toBe(false) // 没翻转 ⇒ 也不重画
    expect(b.active()).toBe(true)
    // 这一轮真结束时照常熄。
    b.note({ kind: 'busy', runId: 't1', busy: false })
    expect(b.active()).toBe(false)
  })

  it('认不出的事件一律无视,不炸', () => {
    for (const ev of [null, undefined, 'busy', 42, {}, { kind: 'busy' }, { kind: 'busy', runId: '' }, { kind: 'notice', runId: 't1', busy: true }])
      expect(b.note(ev)).toBe(false)
    expect(b.active()).toBe(false)
  })

  it('busy 不是布尔真 ⇒ 当没在跑(网线那头给什么都可能)', () => {
    b.note({ kind: 'busy', runId: 't1', busy: 'true' })
    expect(b.active()).toBe(false)
  })
})

// ★ 只有**翻转**才值得重画顶栏:一轮里 busy 边沿只有两条,但 note() 每条事件都会走到,
//   而这个文件头上写着"录音期间不许重画整页"。
describe('要不要重画', () => {
  it('从闲到忙 / 从忙到闲 ⇒ 翻转了', () => {
    expect(b.note({ kind: 'busy', runId: 't1', busy: true })).toBe(true)
    expect(b.note({ kind: 'busy', runId: 't1', busy: false })).toBe(true)
  })

  it('同一段重复 busy:true ⇒ 不算翻转', () => {
    b.note({ kind: 'busy', runId: 't1', busy: true })
    expect(b.note({ kind: 'busy', runId: 't1', busy: true })).toBe(false)
  })

  it('两段在跑时停掉一段 ⇒ 不算翻转(她还在忙)', () => {
    b.note({ kind: 'busy', runId: 't1', busy: true })
    b.note({ kind: 'busy', runId: 't2', busy: true })
    expect(b.note({ kind: 'busy', runId: 't2', busy: false })).toBe(false)
  })

  it('没在跑的那段收到 busy:false ⇒ 不算翻转', () => {
    expect(b.note({ kind: 'busy', runId: 'nobody', busy: false })).toBe(false)
  })
})

// ★ 手机是**中途入场**的(iOS 丢弃后台标签页、锁屏挂 socket)。只靠边沿的话,一段已经跑了
//   五分钟的对话在它眼里是闲着的 —— 值班条那版正是这么栽的(432c628)。
describe('连上时灌一份地面真相', () => {
  it('灌进来就算在忙', () => {
    expect(b.seed({ runs: ['t1'] })).toBe(true)
    expect(b.active()).toBe(true)
  })

  // ★ **整份替换,不是合并**:断线期间结束掉的那些必须消失,否则条带永远流着。
  it('断线期间结束的那些必须消失', () => {
    b.note({ kind: 'busy', runId: 't1', busy: true })
    expect(b.seed({ runs: [] })).toBe(true)
    expect(b.active()).toBe(false)
  })

  it('灌完之后边沿照样管用', () => {
    b.seed({ runs: ['t1'] })
    b.note({ kind: 'busy', runId: 't1', busy: false })
    expect(b.active()).toBe(false)
  })

  it('回包认不出(旧版 main / 取数失败)⇒ 当没人在跑,不炸', () => {
    for (const p of [null, undefined, {}, { runs: 't1' }, { runs: [1, 2] }, { runs: [''] }]) {
      b.seed(p)
      expect(b.active()).toBe(false)
    }
  })

  it('本来就在忙、灌进来还是那一段 ⇒ 不算翻转', () => {
    b.seed({ runs: ['t1'] })
    expect(b.seed({ runs: ['t1'] })).toBe(false)
  })
})

// ★★ 后台活那一条(2026-09-29 补)。她派出去一个子代理之后**这一轮就结束了** —— `busy:false`
//    照发,而子代理还要再跑两分钟。那两分钟里条带本来是熄的,而她在办事。
describe('★★ 后台活也算在干活 —— 而且它是第二个 Set', () => {
  const bgEv = (runId: string, n: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: 'bg-tasks',
    runId,
    tasks: Array.from({ length: n }, (_, i) => ({ taskId: `bg-${i}`, ...extra }))
  })

  it('派完子代理、这一轮结束了 ⇒ 条带不许熄', () => {
    b.note({ kind: 'busy', runId: 't1', busy: true })
    b.note(bgEv('t1', 1))
    b.note({ kind: 'busy', runId: 't1', busy: false })
    expect(b.active()).toBe(true) // ← 两个 Set 合成一个的话,这条边沿会把它删掉
    b.note(bgEv('t1', 0))
    expect(b.active()).toBe(false)
  })

  it('电平是整份替换:三件变一件还算在忙,空集才闲', () => {
    b.note(bgEv('t1', 3))
    expect(b.note(bgEv('t1', 1))).toBe(false) // 还在忙 ⇒ 没翻转 ⇒ 不重画
    expect(b.active()).toBe(true)
    expect(b.note(bgEv('t1', 0))).toBe(true)
  })

  it('ambient 的不算 —— 一次后台整理记忆不该让条带长亮', () => {
    b.note(bgEv('t1', 2, { ambient: true }))
    expect(b.active()).toBe(false)
  })

  // ★ 电平是**每个 CLI 进程**的,而新进程起来时不会主动发一条空集打底 —— 少了这一格,
  //   上一个进程留下的那个计数永远没人推翻,条带一直亮。
  it('换了 CLI 进程(session)⇒ 那一段的后台活清掉', () => {
    b.note(bgEv('t1', 1))
    expect(b.note({ kind: 'session', runId: 't1', sessionId: 's-2' })).toBe(true)
    expect(b.active()).toBe(false)
  })

  // init 每一轮都发 —— 同一进程新一轮的 session 不是"换进程",清了条带就在子代理跑着时熄掉。
  it('★ 同一进程新一轮(procStart:false)⇒ 不清', () => {
    b.note(bgEv('t1', 1))
    expect(b.note({ kind: 'session', runId: 't1', sessionId: 's-1', procStart: false })).toBe(false)
    expect(b.active()).toBe(true)
  })

  it('灌初值时两条分别灌 —— 老电脑端不给 bg ⇒ 退回旧行为,不是留残留', () => {
    expect(b.seed({ runs: [], bg: ['t1'] })).toBe(true)
    expect(b.active()).toBe(true)
    expect(b.seed({ runs: [] })).toBe(true) // 没有 bg 字段 ⇒ 清掉,不长亮
    expect(b.active()).toBe(false)
  })

  it('tasks 形状不对 ⇒ 当空集(宁可少报,长亮是说假话)', () => {
    b.note(bgEv('t1', 1))
    b.note({ kind: 'bg-tasks', runId: 't1', tasks: '不是数组' })
    expect(b.active()).toBe(false)
  })

  it('断开时两条一起清', () => {
    b.note(bgEv('t1', 1))
    expect(b.reset()).toBe(true)
    expect(b.active()).toBe(false)
  })
})

// ★ 条带那条 class。取值在这儿钉,**这个 class 到 CSS 之间的接线**由 e2e 量计算样式钉
//   (MU5:`.brandline--work` ⇒ animationName 是 sel-flow,而且那段 keyframes 真的在)。
//   两半都要:改错 class 名不会报错,界面照样长得对、只是不动了。
describe('条带那条 class', () => {
  it('在干活 ⇒ 加 --work', () => {
    expect(brandClass(true)).toBe('brandline brandline--work')
  })

  it('闲着 ⇒ 只有基础 class', () => {
    expect(brandClass(false)).toBe('brandline')
  })

  // ★ `--work` 那条规则只给高光层和动效 —— 2px 的高度、左右边距、底图那道渐变全在
  //   `.brandline` 上。换掉而不是追加,条带会当场消失(而"少了一条 2px 的发丝"没人会立刻发现)。
  it('两种情况都保留基础 class', () => {
    for (const a of [true, false]) expect(brandClass(a).split(' ')[0]).toBe('brandline')
  })
})

// ★ 断开时**不知道**她在不在忙,而不知道不能画成在忙(那条会一直流着说假话)。
describe('断开', () => {
  it('清空,而且报出"要重画"', () => {
    b.note({ kind: 'busy', runId: 't1', busy: true })
    expect(b.reset()).toBe(true)
    expect(b.active()).toBe(false)
  })

  it('本来就闲着 ⇒ 不用重画', () => {
    expect(b.reset()).toBe(false)
  })
})
