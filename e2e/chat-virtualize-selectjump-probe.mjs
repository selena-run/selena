// 现场复现:「在会话里拖动选择文字,实际选中的范围比拖过的大得多」(2026-09-16 用户报的)。
//
// 假设:阶段 7 的「选区期间临时扩容」(chat-views.tsx 的 `selectExpand`)在翻 true 的那一帧
// **没有任何滚动锚点补偿**。虚拟化时窗口上方是一块 spacer,高度 = 未挂载行的**估计**高度
// 之和(`CHAT_ROW_H_FALLBACK = 80px` × 行数);扩容成全量渲染之后那些行按**真实**高度布局。
// 会话里但凡有长代码块/长工具输出(真实行高几百到两千 px),这两个数差一个数量级 ⇒ `scrollTop`
// 不变的情况下,眼前的内容在扩容那一瞬间整体位移几千甚至几万 px。
//
// 于是人的操作变成:
//   ① 在 A 处按下 —— anchor 落在 A 这个 DOM 文本节点上(正确)
//   ② 挪 6px 过阈值 —— 扩容,画面整个跳走,鼠标底下已经不是 A 附近的内容了
//   ③ 拖到 B 处松手 —— focus 落在跳变之后那个位置的内容上
// 选区 = anchor..focus,横跨的是「跳变量」那么长的一段,而不是人眼看到的那个小框。
//
// 这支探针量的就是 ② 那一下:扩容前后**同一行**(data-row 不变)的 rect.top 差了多少。
//
// ⚠️ 已有的 `e2e/chat-virtualize-textselect-probe.mjs` 测不出这个 —— 它造的 950 行**全是
//    短文本**,真实行高和 80px 的估计值本来就接近,跳变量小到看不出来。行高不均匀才是这个
//    缺陷的触发条件,所以这里刻意造「短文本里插长代码块」的形状。
//
// 修在 chat-views.tsx 的 `expandAnchor` + 紧跟它的那个 `useLayoutEffect`(按住按下时那一行,
// 全量渲染落地后把位移差补回 `scrollTop`)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-selectjump-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选 —— selectExpand 扩容那一帧的滚动跳变')

// ── 会话形状:1000 条 body,每 10 条插一条带 40 行代码块的(真实高度远超 80px 的估计值)。
const BODY = 1000
const CODE = Array.from({ length: 40 }, (_, i) => `log show --start "$T0" --info --debug --predicate 'process == "X${i}"' 2>/dev/null \\`).join('\n')
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第1问:一轮很长的排查,中间夹着大段 host-exec 输出。' })
  for (let b = 0; b < BODY; b++) {
    const text = b % 10 === 0 ? `第${b}段:\n\n\`\`\`bash\n${CODE}\n\`\`\`` : `第${b}段说明,交代这一步做了什么。`
    log.push({ id: n++, kind: 'assistant', text })
  }
  return log
})()

const TABS = [
  { id: 'huge', title: '长会话', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: hugeLog }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'huge' } }
})

const rowCount = () =>
  api(page, () => document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    return el ? { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null
  })

/** 挂载行里**离视口中央最近**的那一行 —— 不要求它真的跨过中线(虚拟化窗口本身就可能算偏,
 *  那是同一个根因的另一个症状,不该把这支探针的前置条件卡死在它身上)。 */
const rowAtCenter = () =>
  api(page, () => {
    const box = document.querySelector('.chat__body')
    if (!box) return null
    const v = box.getBoundingClientRect()
    const midY = v.top + v.height / 2
    let best = null
    for (const el of document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')) {
      const r = el.getBoundingClientRect()
      if (r.height <= 0) continue
      const d = Math.abs((r.top + r.bottom) / 2 - midY)
      if (!best || d < best.d) {
        best = { d, id: el.getAttribute('data-row'), top: Math.round(r.top), left: Math.round(r.left), h: Math.round(r.height), inView: r.bottom > v.top && r.top < v.bottom }
      }
    }
    return best
  })

/** 诊断:视口矩形 + 所有挂载行的 (id, top, bottom) —— 只印首尾各几条,别刷屏。 */
const dumpRows = () =>
  api(page, () => {
    const box = document.querySelector('.chat__body')
    const v = box.getBoundingClientRect()
    const rows = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')].map((el) => {
      const r = el.getBoundingClientRect()
      return { id: el.getAttribute('data-row'), top: Math.round(r.top), bot: Math.round(r.bottom) }
    })
    // 上下垫片 —— `.chat__log` 的直接子 div 里没有 class、只有 aria-hidden 的那两个
    // (chat-views.tsx 里 `chatSpacer.padTop/padBottom` 渲染出来的),就是估高失真的载体。
    const pads = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] > div[aria-hidden="true"]')].map(
      (el) => Math.round(el.getBoundingClientRect().height)
    )
    return { view: { top: Math.round(v.top), bottom: Math.round(v.bottom) }, n: rows.length, head: rows.slice(0, 3), tail: rows.slice(-3), pads }
  })

const rowTop = (id) =>
  api(
    page,
    (v) => {
      const el = document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${v}"]`)
      return el ? Math.round(el.getBoundingClientRect().top) : null
    },
    id
  )

const selInfo = () =>
  api(page, () => {
    const s = document.getSelection()
    if (!s || s.rangeCount === 0) return { len: 0, h: 0 }
    const r = s.getRangeAt(0).getBoundingClientRect()
    return { len: s.toString().length, h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom) }
  })

await until(async () => (await rowCount()) > 0, { timeout: 30_000, label: '长会话先挂出来' })
await until(
  async () => {
    const a = await geom()
    await sleep(200)
    const b = await geom()
    return a && b && a.scrollHeight === b.scrollHeight
  },
  { timeout: 20_000, label: '滚动高度收敛' }
)

// 滚到中段 —— 上方要有足够多的未挂载行,spacer 的估高误差才攒得起来(贴顶时上方 spacer 为 0,
// 这个缺陷看不见,正是它平时不是每次都犯的原因)。
await api(page, () => {
  const box = document.querySelector('.chat__body')
  box.scrollTop = Math.round(box.scrollHeight * 0.55)
})
await sleep(600)

const before = await geom()
const anchor = await rowAtCenter()
const baseRows = await rowCount()
console.log(`  \x1b[2m滚到中段:scrollTop=${before.top} / scrollHeight=${before.scrollHeight},挂载 ${baseRows} 行`)
console.log(`  锚点行 data-row=${anchor?.id},rect.top=${anchor?.top},在视口内=${anchor?.inView}\x1b[0m`)
console.log('  \x1b[2m扩容前 DOM:\x1b[0m', JSON.stringify(await dumpRows()))

await check('J-1', '★ 扩容(拖拽过阈值)那一帧,眼前这一行不该跳走', async () => {
  ok(anchor, '前置:量得到视口中央那一行')
  // 在锚点行内部按下 —— 贴左边距,落点在文字里(同 textselect 探针的头注)。
  const x = anchor.left + 12
  const y = anchor.top + Math.min(10, Math.max(2, Math.round(anchor.h / 2)))
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(30) // down 和第一下 move 之间留缝,不然被 CDP 并成一条
  await page.mouse.move(x + 20, y + 20, { steps: 4 }) // 过 6px 阈值 ⇒ setSelectExpand(true)
  await until(async () => (await rowCount()) > baseRows * 3, { timeout: 5000, label: '扩容生效(挂载行数暴涨)' })
  await sleep(400) // 让全量渲染那一轮布局落地

  const after = await geom()
  const nowTop = await rowTop(anchor.id)
  const jump = nowTop == null ? null : nowTop - anchor.top
  console.log(
    `  \x1b[2m扩容后:挂载 ${await rowCount()} 行,scrollTop=${after.top}(未变=${after.top === before.top}),` +
      `scrollHeight ${before.scrollHeight} → ${after.scrollHeight}`
  )
  console.log(`  锚点行 rect.top:${anchor.top} → ${nowTop}  ⇒ 跳变 ${jump} px\x1b[0m`)
  console.log('  \x1b[2m扩容后 DOM:\x1b[0m', JSON.stringify(await dumpRows()))
  ok(nowTop != null, '扩容后锚点行还在 DOM 里')
  ok(Math.abs(jump) <= 4, `锚点行在扩容前后不该位移(实际跳了 ${jump} px)`)
})

await check('J-2', '★ 松手后选区的高度应该和拖过的距离同量级,不是几千 px', async () => {
  await page.mouse.up()
  await sleep(300)
  const s = await selInfo()
  console.log(`  \x1b[2m选区:${s.len} 字,矩形高 ${s.h}px(拖过的纵向距离 = 20px)\x1b[0m`)
  ok(s.h <= 200, `选区矩形高度该在拖过的距离量级(实际 ${s.h}px,选中 ${s.len} 字)`)
})

await app.close()
report()
