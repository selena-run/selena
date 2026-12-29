// 阶段 7(聊天虚拟滚动)—— 文字选区跨虚拟化窗口(方案②:选区期间临时扩容,2026-09-05 用户拍板)
// 的真机验收。
//
// 设计稿 ### 阶段 7 说得很直白:原生 `Selection`/`Range` 选不中不在 DOM 里的文字——虚拟化窗口
// 外的行压根没渲染,不是藏起来。三个选项里用户选了②:检测到用户真的在拖选区(不是随手一点)
// 就临时把这条时间线降级成全量渲染,选区还活着就不收回,选区变空了才收回去。
//
// 这支探针要证的三件事:
//   TS-1 ★ 拖拽真的触发了扩容:`mousedown` + 位移过阈值,原本窗口外的深处那一行应该跟着冒出来
//          (不是"反正离得近侥幸也能选到")。
//   TS-2 ★ 扩容期间选区能真的跨过去:把选区末端挪到刚才还没挂载、这时候已经挂出来的深处那一行,
//          `Selection` 里的文字应该覆盖从起点到终点的整段(不是选到一半就断掉)。
//   TS-3 ★ 收回的时机是"选区变空",不是"松手":`mouseup` 之后选区还活着,时间线应该仍然是
//          全量渲染;点别处把选区收掉之后,才应该收回去、重新变回窗口化。
//   TS-4   阈值以下(未虚拟化)的会话,普通拖拽选字原样可用,没被这套新机制带崩。
//
// ⚠️ 真的用鼠标把选区拖过几百行、几千像素这件事本身,靠的是浏览器"拖到滚动容器边缘自动往下
//    滚"这个原生能力——那不是这个应用的代码,不需要在这里重新证明它存在。这支探针只管应用自己
//    的那部分:扩容触发得对、扩容期间目标行真的挂得出来、选区真的覆盖得到、收回的时机对。
//    所以"选区末端挪到深处那一行"这一步用 `setBaseAndExtent` 直接操作原生 Selection——这一步
//    只有在深处那一行**真的已经挂载**(扩容生效)时才可能成功,和真拖过去在能力验证上等价,
//    不是抄近路绕过了要测的东西。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-textselect-probe.mjs

import { launchApp, api, group, check, report, ok, eq, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('#1 阶段7 —— 文字选区跨虚拟化窗口(方案②:选区期间临时扩容)')

// ── 大对话:单个 section 装 950 条 body,首尾各埋一句独有标记(和其它几支阶段探针同款形状)。
const BIG_BODY = 950
const EARLY_MARK = 'TS选区起点标记独有文字'
const LATE_MARK = 'TS选区终点标记独有文字'
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第1问:巨大的一轮,后面跟着几百条说明。' })
  for (let b = 0; b < BIG_BODY; b++) {
    const text = b === 2 ? `${EARLY_MARK}。` : b === BIG_BODY - 1 ? `${LATE_MARK}。` : `第1轮第${b}段说明,交代这一步做了什么。`
    log.push({ id: n++, kind: 'assistant', text })
  }
  return log
})()
const TOTAL_ROWS = 1 + BIG_BODY
const EARLY_ROW_ID = 4 // 第 3 条 body(b=2),id = 1(问题) + 2(b=0,1) + 1 = 4
const LATE_ROW_ID = TOTAL_ROWS // 最后一条 body
console.log(
  `  \x1b[2m(合成历史:单 section 装 ${BIG_BODY} 条 body,展开后 ${TOTAL_ROWS} 行 > CHAT_VIRTUALIZE_MIN=900,` +
    `起点标记在 id=${EARLY_ROW_ID},终点标记在 id=${LATE_ROW_ID})\x1b[0m`
)

// 阈值以下的对照组:8 轮 × 15 body。
const MED_SECTIONS = 8
const MED_BODY = 15
const smallLog = (() => {
  const log = []
  let n = 1
  for (let s = 1; s <= MED_SECTIONS; s++) {
    log.push({ id: n++, kind: 'user', text: `第 ${s} 问:处理一下第 ${s} 项。` })
    for (let b = 0; b < MED_BODY; b++) {
      log.push({ id: n++, kind: 'assistant', text: `第 ${s} 轮第 ${b} 段说明。选中这句里的几个字试试。` })
    }
  }
  return log
})()

const mkTab = (id, title, log) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log
})

const TABS = [mkTab('small', '中对话(阈值以下)', smallLog), mkTab('huge', '大对话', hugeLog)]

const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'small' }
  }
})

const switchTo = (id) => page.click(`.pane--chat .tabbar .tab[data-flip="${id}"] .tab__title`)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    return { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })

const rowCount = () =>
  api(page, () => document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length)

const rowMounted = (id) =>
  api(
    page,
    (v) => !!document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`),
    id
  )

/** 某一行文字节点在屏幕上的一个可点坐标——挑靠左紧贴文字开头的一点,不是整行的几何中心。
 *  ⚠️ 这行 `.chat__row` 是横向撑满容器宽度的(1200+px),而里面的正文常常没几个字
 *  (尤其是本探针埋的独有标记,十几个字就完了)。真按整行几何中心点下去,点的地方多半
 *  落在文字末尾**之后**的空白——原生选区这时候会把 anchor 摆在"这一行最后一个字符之后",
 *  于是往后拖选到的东西完全不含这一行自己的文字(TS-2 第一版就是栽在这——anchorOffset
 *  刚好等于文字长度,选区从标记**之后**才开始)。贴着左边距量,才保证落点在文字**内部**,
 *  ancher 摆在标记文字中间或开头,后面延伸选区才能把这一行的内容也圈进去。 */
const rowCenter = (id) =>
  api(
    page,
    (v) => {
      const el = document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + 12), y: Math.round(r.top + r.height / 2) }
    },
    id
  )

const selectionText = () => api(page, () => document.getSelection()?.toString() ?? '')

/** 把原生选区的终点(focus)挪到某一行里含 `needle` 的文字节点上——只有那一行真的挂载了才会成功。 */
const extendSelectionTo = (id, needle) =>
  api(
    page,
    ([v, n]) => {
      const el = document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`)
      if (!el) return false
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        if (node.data.includes(n)) {
          const sel = document.getSelection()
          if (!sel || sel.rangeCount === 0) return false
          sel.extend(node, node.data.indexOf(n) + n.length)
          return true
        }
      }
      return false
    },
    [id, needle]
  )

await until(async () => (await geom()) !== null, { label: '小对话先起来' })

// ══════════════════════ 大对话:单 section 950 条 body ══════════════════════════
await switchTo('huge')
await until(async () => (await rowCount()) > 0, { timeout: 20_000, label: '大对话先挂出来' })
await until(
  async () => {
    const a = await geom()
    await sleep(150)
    const b = await geom()
    return a?.scrollHeight === b?.scrollHeight
  },
  { timeout: 5000, label: '大对话滚动高度收敛' }
)
await api(page, () => { document.querySelector('.chat__body').scrollTop = 0 })
await sleep(200)
const baseRowCount = await rowCount()

await check(
  'TS-0',
  '前置条件:滚到顶部之后,起点标记那一行挂载着,终点标记(深处)那一行还没挂载',
  async () => {
    ok(await rowMounted(EARLY_ROW_ID), `起点标记那一行(id=${EARLY_ROW_ID})此刻应该挂载着`)
    ok(!(await rowMounted(LATE_ROW_ID)), `终点标记那一行(id=${LATE_ROW_ID})此刻应该还没挂载`)
  }
)

await check(
  'TS-1',
  '★ mousedown + 位移过阈值(真的在拖,不是点一下)之后,时间线整个变成全量渲染',
  async () => {
    const c = await rowCenter(EARLY_ROW_ID)
    ok(c, '前置:起点标记那一行量得到坐标')
    await page.mouse.move(c.x, c.y)
    await page.mouse.down()
    // ⚠️ down 和第一下 move 之间必须留一点缝:紧挨着两条 CDP 合成事件,Chromium 会把它们
    // 并成一条(down 的坐标直接被后面的 move 覆盖,DOM 侧收不到"按下→移动"这两口气),
    // 真人手速再快,按下和挪动之间也天然隔着这个量级的操作系统事件间隔——这不是在放水,
    // 是把「真的在拖」这件事的因果关系如实还给合成事件。
    await sleep(30)
    await page.mouse.move(c.x + 20, c.y + 20, { steps: 4 }) // 越过 6px 阈值,真的在拖
    await until(async () => (await rowMounted(LATE_ROW_ID)), {
      timeout: 3000,
      label: '扩容之后终点标记那一行应该冒出来'
    })
    const expanded = await rowCount()
    ok(
      expanded > baseRowCount * 5,
      `扩容之后挂载行数应该显著变多(扩容前基线 ${baseRowCount} 行,此刻 ${expanded} 行)`
    )
  }
)

await check(
  'TS-2',
  '★ 扩容期间选区能真的跨过去:选区文字应该同时覆盖起点和终点标记',
  async () => {
    const extended = await extendSelectionTo(LATE_ROW_ID, LATE_MARK)
    ok(extended, '把选区终点挪到深处那一行(此刻应该已经挂载,能找到目标文字节点)')
    await sleep(100)
    const text = await selectionText()
    ok(text.includes(EARLY_MARK), `选区文字应该包含起点标记(实际长度 ${text.length} 字)`)
    ok(text.includes(LATE_MARK), `选区文字应该包含终点标记(实际长度 ${text.length} 字)`)
  }
)

await check(
  'TS-3',
  '★ 松手(mouseup)之后选区还活着,时间线应该仍是全量渲染;点别处清空选区之后才收回窗口化',
  async () => {
    await page.mouse.up()
    await sleep(200)
    ok((await selectionText()).length > 0, '前置:松手之后选区应该还留着')
    const stillExpanded = await rowCount()
    ok(
      stillExpanded > baseRowCount * 5,
      `松手之后选区没清空,时间线应该仍是全量渲染(此刻 ${stillExpanded} 行)`
    )

    // 点第一行的空白处(不点在按钮上),原生选区会被收起来(collapse)。
    const c = await rowCenter(EARLY_ROW_ID)
    await page.mouse.click(c.x, c.y)
    await until(async () => (await selectionText()).length === 0, {
      timeout: 2000,
      label: '点别处之后选区应该被清空'
    })
    await until(
      async () => {
        const n = await rowCount()
        return n < baseRowCount * 3
      },
      { timeout: 3000, label: '选区清空之后应该收回窗口化(挂载行数回落)' }
    )
  }
)

// ══════════════════ 中对话(阈值以下):非虚拟化,普通拖拽选字不受影响 ══════════════════
await check(
  'TS-4',
  '阈值以下(未虚拟化):普通拖拽选字原样可用',
  async () => {
    await switchTo('small')
    await until(async () => (await geom()) !== null, { label: '中对话先起来' })
    // 中对话默认贴底打开——目标行(靠前)这时候在视口之外,量出来的坐标会是负数,
    // 点不中。先滚回顶部,和大对话那组用同一个前提。
    await api(page, () => { document.querySelector('.chat__body').scrollTop = 0 })
    await sleep(150)
    const rowId = 10 // s=1,b=8 那一条 assistant 行,普通正文,坐标好量
    const c = await rowCenter(rowId)
    ok(c, '前置:目标行量得到坐标')
    await page.mouse.move(c.x, c.y)
    await page.mouse.down()
    await sleep(30) // 同 TS-1 头注:down 和第一下 move 之间得留一点缝,不然被 CDP 并成一条
    await page.mouse.move(c.x + 60, c.y, { steps: 6 })
    await page.mouse.up()
    await sleep(150)
    const text = await selectionText()
    ok(text.length > 0, `阈值以下拖拽应该选中一些文字(实际长度 ${text.length})`)
  }
)

await app.close()
report()
