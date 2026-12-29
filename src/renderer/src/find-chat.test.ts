// @vitest-environment jsdom
//
// ⌘F 在对话记录这一侧的内核(find-chat.ts)。
//
// ⚠️ **先说清楚这里测得了什么、测不了什么**(同 point.test.ts 的分工):
//   · jsdom 没有布局引擎 ⇒ 滚动(revealPoint / recenterPoint)在这儿全是对 0 做算术,
//     测它只是在验 mock;真手感由真 Electron 里的探针钉。
//   · jsdom 也**没有** `CSS.highlights` / `Highlight` ⇒ 那两层高亮在这儿一段都画不出来。
//     这恰恰是要测的一件事:**画不出来时功能不能塌** —— 计数、落点、环形取模一样不少。
//     换句话说,下面每一条绿的都是在"没有高亮"的前提下绿的,这正是老 Chromium 上的处境。
//
// 剩下能钉死、又最容易悄悄错掉的是**那个分数**和**落点**:它们错了不报错,只是抬头上
// 那个 `3/17` 变成一句假话,而人正照着它决定"还要不要接着按下一个"。

import { beforeEach, describe, expect, it } from 'vitest'

// ⚠️ isearch 在模块加载时读 `window.api.platform`,而 find-chat 静态 import 了它 ——
//    桥必须先立、再动态 import(同 isearch.test.ts)。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

// ⚠️ 补一个 jsdom **没实现**的浏览器原语:`Range.getBoundingClientRect`。
//    runChatFind 的最后一步是"要不要滚"(pointVisible → reveal/recenter),它必然会问这个 ——
//    jsdom 里那个方法压根不存在,于是整条路 TypeError,连计数都拿不到。
//    这补的是**环境的洞,不是我们自己的代码**(没有布局引擎 ⇒ 一切矩形都是 0),
//    和"造一个假的 runChatFind 去测它"是两回事。返回全 0 的后果是 pointVisible 恒 false ⇒
//    走 recenter 那一支 —— 滚动本身在这儿测不了(见文件头),这里只要它别抛。
// ⚠️ 走一个 `unknown` 形状而不是直接给 `Range.prototype` 赋值:TS 认为这两个方法**一定存在**
//    (lib.dom 里声明过),于是 `in` 判否的那一支被窄化成 `never`,赋值编译不过 ——
//    而"类型说有、运行时没有"正是这个补丁存在的全部理由。
const rp = Range.prototype as unknown as Record<string, unknown>
if (typeof rp['getBoundingClientRect'] !== 'function') {
  rp['getBoundingClientRect'] = () => new DOMRect(0, 0, 0, 0)
  rp['getClientRects'] = () => Object.assign([], { item: () => null })
}

const { runChatFind, clearChatFind } = await import('./find-chat')
const { pointOf } = await import('./point')
const { currentMessage, resetEcho } = await import('./echo')

/** 造一块「对话记录」。每个参数是一格的正文,格与格之间 flatten 会插一个 `\n`。 */
function makeLog(...rows: string[]): HTMLElement {
  const log = document.createElement('div')
  for (const [i, text] of rows.entries()) {
    const el = document.createElement('div')
    el.className = 'chat__row'
    el.setAttribute('data-row', `r${i}`)
    el.textContent = text
    log.appendChild(el)
  }
  document.body.appendChild(log)
  return log
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('runChatFind:那个分数', () => {
  it('没打字(空串)时是 0/0,不是"全都命中"', () => {
    // allHits('') 给空数组 —— 这条守的是"空串别被当成匹配任何位置"那个经典错。
    expect(runChatFind(makeLog('随便什么'), '', 0)).toEqual({ total: 0, at: 0 })
  })

  it('一个都没有时是 0/0', () => {
    expect(runChatFind(makeLog('foo bar'), 'zzz', 0)).toEqual({ total: 0, at: 0 })
  })

  it('`at` 从 1 数(给人看的序号,不是下标)', () => {
    const log = makeLog('foo bar foo')
    expect(runChatFind(log, 'foo', 0)).toEqual({ total: 2, at: 1 })
    expect(runChatFind(log, 'foo', 1)).toEqual({ total: 2, at: 2 })
  })

  it('跨格数:命中在第二格里也算', () => {
    expect(runChatFind(makeLog('前面', 'foo', '后面'), 'foo', 0)).toEqual({ total: 1, at: 1 })
  })

  /**
   * ★ 格与格之间那个 `\n` 是**分隔**,不是内容 —— 命中不许横跨两格。
   *
   * 少插这个 `\n` 的话,「…结束」+「开始…」两格会被当成一整串,在里面搜「束开」能命中,
   * 而那一段在屏幕上根本不存在(两个气泡之间)。换算回 PointAddr 时也无处安放。
   * 这条口径写在 isearch.ts 的 flatten 头注上,这里钉住它对 ⌘F 也成立。
   */
  it('★ 命中不横跨两格(格间那个 \\n 是分隔符)', () => {
    expect(runChatFind(makeLog('结束', '开始'), '束开', 0)).toEqual({ total: 0, at: 0 })
    // 而 `\n` 本身在平串里确实存在 —— 这一条只是说明上一条不是"因为搜不到换行"。
    expect(runChatFind(makeLog('结束', '开始'), '束', 0)).toEqual({ total: 1, at: 1 })
  })
})

describe('runChatFind:环形取模(`index` 允许越界)', () => {
  /**
   * ★ 「最后一个再按下一个 → 回到第一个」。这是浏览器查找栏的语义,而**取模在这里做**
   * 不在栏里做 —— 栏那头存的 `idxRef` 是一路加下去的裸数(见 find-bar.tsx 的 FindDriver)。
   * 少了这一步的表现是:按到最后一个之后再按,分数停住不动,像是坏了。
   */
  it('★ 越过末尾回到第一个', () => {
    const log = makeLog('a a a')
    expect(runChatFind(log, 'a', 3)).toEqual({ total: 3, at: 1 })
    expect(runChatFind(log, 'a', 7)).toEqual({ total: 3, at: 2 })
  })

  /**
   * ★ **负数也要回绕**。`i % n` 在 JS 里对负数给负结果(-1 % 3 === -1),照着取会拿到
   * `starts[-1] === undefined` ⇒ 分数变 NaN。⇧⏎ 从第一个往上按就会走到这里,
   * 而那是人第一次按"上一个"时必然发生的事。
   */
  it('★ 从第一个往上按,回到最后一个(负数取模)', () => {
    const log = makeLog('a a a')
    expect(runChatFind(log, 'a', -1)).toEqual({ total: 3, at: 3 })
    expect(runChatFind(log, 'a', -4)).toEqual({ total: 3, at: 3 })
  })
})

describe('runChatFind:smart case(和 ⌃S 同一条规矩)', () => {
  // 两边若漂了,表现是"⌘F 数出来 17 个、⌃S 按下去只有 16 次" —— 而两边看起来都对。
  it('全小写不分大小写', () => {
    expect(runChatFind(makeLog('TODO todo ToDo'), 'todo', 0).total).toBe(3)
  })
  it('带大写就精确', () => {
    expect(runChatFind(makeLog('TODO todo ToDo'), 'TODO', 0).total).toBe(1)
  })
})

describe('runChatFind:落点', () => {
  /**
   * ★ 光标要真的落到命中那一格上。高亮是给眼睛的,光标是给**后续操作**的 ——
   * 收起查找栏之后 ⌃N/⌃P 从这儿接着走、⌥W 拿走这一段,这两件事只认光标。
   */
  it('★ 光标落到命中所在的那一格', () => {
    const log = makeLog('第一格', '这里有 foo', '第三格')
    runChatFind(log, 'foo', 0)
    expect(pointOf(log)).toEqual({ row: 'r1', offset: 4 })
  })

  it('★ 走到下一个命中时,光标跟着换格', () => {
    const log = makeLog('foo', '中间', 'foo')
    runChatFind(log, 'foo', 0)
    expect(pointOf(log)?.row).toBe('r0')
    runChatFind(log, 'foo', 1)
    expect(pointOf(log)?.row).toBe('r2')
  })

  /**
   * ★★ **落点只记地址,绝不搬走浏览器的活选区。**
   *
   * 这条守的是 2026-09-04 用户报的那个失效:「会话框搜索,输入一个字母后立即失焦,
   * 无法继续输入」。真相不是失焦 —— 两支真 Electron 探针量出来的是:
   *
   *   焦点在 `<input>` 里时把文档选区搬到别的节点上,`document.activeElement` **一动不动**,
   *   但那个输入框的**插入点没了**,之后每一记按键都被安静地丢掉。
   *
   * 而 runChatFind 每敲一个字就跑一趟(防抖 120ms 之后),那一趟原来最后调的是 `placeAt`
   * —— 它连活选区一起搬。于是:第一个字进得去(那时防抖还没跑),第二个字开始全丢。
   *
   * 所以这里断言的是"**没动过**",不是"动到了哪儿"。整段账在 point.ts 的 `setPoint` 上。
   */
  it('★★ 跑完一趟,文档选区一动不动(搬走 = 查找栏里第二个字打不进去)', () => {
    const log = makeLog('foo', 'foo')
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    const sel = window.getSelection()
    sel?.removeAllRanges()
    // 前提本身要成立,不然下面那条是空绿。
    expect(sel?.rangeCount, '前提:这一刻文档里没有选区').toBe(0)

    runChatFind(log, 'foo', 0)

    expect(sel?.rangeCount, 'runChatFind 把活选区搬走了 —— 查找栏会当场变成只能输一个字').toBe(0)
    // 焦点本来就不会动(那正是这个 bug 骗过第一轮排查的原因),顺带钉一下:
    // 哪天有人"修"成 blur+refocus,这条会红。
    expect(document.activeElement, '焦点不该被动过').toBe(input)
  })
})

it('命中不在眼前、可又滚不过去:查找栏自己有数,底栏不冒一句 ⌃L 才说的话', () => {
  resetEcho()
  const log = makeLog('foo')
  const real = Range.prototype.getBoundingClientRect
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 400, 10, 20)
  Object.defineProperty(log, 'scrollTop', { get: () => 0, set: () => {} })
  try {
    expect(runChatFind(log, 'foo', 0)).toEqual({ total: 1, at: 1 })
    expect(currentMessage()).toBe('')
  } finally {
    Range.prototype.getBoundingClientRect = real
  }
})

describe('没有 CSS.highlights 时不塌(jsdom = 老 Chromium 的处境)', () => {
  it('registry 确实不存在(前提本身要成立,不然下面几条是空绿)', () => {
    // 这一条是**元断言**:哪天 jsdom 补上了 Highlight,上面所有"降级路径"的覆盖会
    // 无声消失,而测试还是全绿。那时该来改的是这一行。
    expect(typeof (globalThis as { Highlight?: unknown }).Highlight).toBe('undefined')
  })

  it('照样数得出、照样落点(前面每一条都是这个前提下绿的)', () => {
    const log = makeLog('foo foo')
    expect(() => runChatFind(log, 'foo', 0)).not.toThrow()
    expect(runChatFind(log, 'foo', 1)).toEqual({ total: 2, at: 2 })
  })

  it('clearChatFind 幂等,没画过也能叫', () => {
    expect(() => {
      clearChatFind()
      clearChatFind()
    }).not.toThrow()
  })
})

describe('命中落在折叠里那一档', () => {
  // 判据本身(哪一档算折叠、返回哪一层)在 reveal-fold.test.ts 里钉;这儿钉的是**接线**:
  // runChatFind 有没有真的去问、问出来的结果有没有走到查找栏和那张卡上。
  //
  // ⚠️ jsdom 里 Range 的矩形恒是 0×0(文件头那个补丁)⇒ 在这儿"有裁切祖先"就一定判折叠。
  //    "看得见的那一截不算折叠"这种要真几何的分支在 reveal-fold.test.ts 里喂矩形测。

  /**
   * 造一格:格里是「卡」,卡里才是裁切容器 + 那颗「展开全部」——
   * 这正是 `.toolbody.is-clipped` / `.msg--user--clipped` 的真实层次(见 foldCardOf)。
   */
  function makeClippedLog(text: string): { log: HTMLElement; card: HTMLElement; clip: HTMLElement } {
    const log = document.createElement('div')
    const row = document.createElement('div')
    row.className = 'chat__row'
    row.setAttribute('data-row', 'r0')
    const card = document.createElement('div')
    const clip = document.createElement('div')
    // ⚠️ 长写法:jsdom 不把 `overflow` 简写展开成 `overflowX/Y`(reveal-fold.test.ts 文件头)。
    clip.style.overflowY = 'hidden'
    clip.textContent = text
    const more = document.createElement('button')
    more.textContent = '展开全部'
    card.append(clip, more)
    row.appendChild(card)
    log.appendChild(row)
    document.body.appendChild(log)
    return { log, card, clip }
  }

  it('★ 折叠里的命中要报 folded,并在那张卡上打记号', () => {
    const { log, card, clip } = makeClippedLog('工具输出里有 foo')
    expect(runChatFind(log, 'foo', 0)).toEqual({ total: 1, at: 1, folded: true })
    expect(card.hasAttribute('data-find-folded'), '卡上没记号 ⇒ 这一档只剩栏上三个字').toBe(true)
    // ★ 记号打在**卡**上而不是裁切容器上:「展开全部」是裁切容器的兄弟,
    //   框在裁切容器上那圈边就正好切在按钮上沿(用户 2026-09-04 报的第二眼)。
    expect(clip.hasAttribute('data-find-folded'), '框在裁切容器上 ⇒ 描边不含「展开全部」').toBe(
      false,
    )
  })

  it('★ 走到一个不折叠的命中时,上一张卡的记号要摘掉', () => {
    // 漏掉的话那圈边框会一直亮着,而人正照着它判断"⌘F 现在指着哪儿"。
    const log = document.createElement('div')
    const r0 = document.createElement('div')
    r0.setAttribute('data-row', 'r0')
    const clip = document.createElement('div')
    clip.style.overflowY = 'hidden'
    clip.textContent = 'foo 在折叠里'
    r0.appendChild(clip)
    const r1 = document.createElement('div')
    r1.setAttribute('data-row', 'r1')
    r1.textContent = 'foo 在明面上'
    log.append(r0, r1)
    document.body.appendChild(log)

    expect(runChatFind(log, 'foo', 0).folded).toBe(true)
    // 记号落在 r0(裁切容器往上一层那张卡),不是 clip 自己 —— 见 foldCardOf。
    expect(r0.hasAttribute('data-find-folded')).toBe(true)
    const next = runChatFind(log, 'foo', 1)
    expect('folded' in next, '不折叠时连这个键都不该出现(见 runChatFind 末尾)').toBe(false)
    expect(document.querySelectorAll('[data-find-folded]').length, '上一张卡还亮着').toBe(0)
  })

  it('★ 收起查找栏要把记号一起摘掉', () => {
    const { log, card } = makeClippedLog('foo')
    runChatFind(log, 'foo', 0)
    expect(card.hasAttribute('data-find-folded'), '前提:先得真打上记号').toBe(true)
    clearChatFind()
    expect(card.hasAttribute('data-find-folded')).toBe(false)
  })

  it('★ 收着的思考块**就地展开**(这一档不退到卡片,和浏览器 ⌘F 一样)', () => {
    const log = document.createElement('div')
    const row = document.createElement('div')
    row.setAttribute('data-row', 'r0')
    const d = document.createElement('details')
    const s = document.createElement('summary')
    s.textContent = '想了想'
    d.append(s, document.createTextNode('里面提到 foo'))
    row.appendChild(d)
    log.appendChild(row)
    document.body.appendChild(log)

    const tally = runChatFind(log, 'foo', 0)
    expect(d.open, '思考块没被展开 ⇒ 命中在 DOM 里、屏幕上一个字都没有').toBe(true)
    expect('folded' in tally, '展开了就不该再说"在折叠里"').toBe(false)
  })
})

describe('HL_CAP:截的是"亮不亮",不是那个数字', () => {
  /**
   * ★ 抬头上的 `3/8621` **不许是假话**。一次最多只画 400 段高亮(每段两趟 TreeWalker,
   * 全画等于每敲一个字卡半秒),但 `total` 走的是另一条路(平串上一次 indexOf 扫描),
   * 不受那个上限影响。
   *
   * 哪天有人"顺手"把计数也并进画高亮那个循环里,这条会红 —— 那正是它存在的理由。
   */
  it('★ 命中数远超上限(400)时,total 仍是真实总数', () => {
    const n = 1000
    const log = makeLog('x'.repeat(n))
    expect(runChatFind(log, 'x', 0)).toEqual({ total: n, at: 1 })
    // 而且停得到窗口以外的那些(第 900 个)——窗口跟着当前命中走,不是钉在开头。
    expect(runChatFind(log, 'x', 899)).toEqual({ total: n, at: 900 })
  })
})
