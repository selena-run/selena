// 「鼠标拖动的是这一段的轨迹,选中的却是别处」——第三轮(2026-09-25 用户报,附截图:绿箭头
// 从某一行往下划,高亮却把**上面**好几条消息一起框进去了)。
//
// 前两轮都收在虚拟化那条路上(扩容那一帧的滚动跳变,chat-virtualize-selectjump / selectfight),
// 这一轮不是。查的时候先用 1000 条带 mermaid 图的长会话复现,量到的 anchor/focus 是这样:
//
//   anchor: #text("第551段说明…")@1  row=553      ← 按下那一刻,对的
//   focus:  #text("第 550 张图 · 第 0 步")@0  row=552   ← 手往**下**拖,焦点却落到了**上一条**
//   落点(107,649)上是 DIV.chat__section row=null
//   行 552=-301..572 / 553=580..609 / 554=617..646
//
// 649 既不在 554(…646 结束)里、也不在 555(654 才开始)里 —— 它卡在两行之间那条 **8px 的
// flex gap** 上。落在缝里时 `elementFromPoint` 命中的是 `DIV.chat__section` 这个容器,浏览器
// 于是把 caret 定到**容器的开头**,选区当场从"划过的那 80px"炸成"这一整段的开头到这里"。
//
// 关键是:**这跟虚拟化、跟 mermaid 都没关系**。缝是 `.chat__section` 里行与行之间的常规间距,
// 任何一条会话、任何长度都有。这支探针因此刻意用 20 条消息的小会话(远低于
// CHAT_VIRTUALIZE_MIN=900,虚拟化那条路根本不存在),把缺陷从那两轮的结论里摘干净。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-select-gap-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选 —— 终点落在两条消息之间的缝里')

const log = []
let n = 1
log.push({ id: n++, kind: 'user', text: '你的改动提交吧,另外再排查下是否还有类似的漏洞存在' })
for (let b = 0; b < 19; b++) {
  log.push({
    id: n++,
    kind: 'assistant',
    text: `第${b}段:这一步做了什么,为什么这么做,以及它和上一步的关系——写长一点,好让这一行本身足够宽,拖选有地方下手。`
  })
}

const TABS = [
  { id: 'small', title: '小会话', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'small' } }
})

const rowCount = () =>
  api(page, () => document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length)

/**
 * 在视口里找一对**上下相邻、中间真的有一条命不中任何行的缝**的消息行,并给出:
 *   · `downX/downY` —— 上面那行的文字里,按下的地方
 *   · `gapY`        —— 那条缝的正中(`elementFromPoint` 在这儿落不到 `.chat__row` 上)
 * 找不到就返回 null(那说明缝已经被填上了 —— 修好之后正是这个样子)。
 */
const findGap = () =>
  api(page, () => {
    const box = document.querySelector('.chat__body')
    if (!box) return null
    const v = box.getBoundingClientRect()
    const rows = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
      .map((el) => ({ el, r: el.getBoundingClientRect(), id: el.getAttribute('data-row') }))
      .filter((o) => o.r.height > 0 && o.r.top > v.top + 10 && o.r.bottom < v.bottom - 40)
    for (let i = 0; i + 1 < rows.length; i++) {
      const a = rows[i]
      const b = rows[i + 1]
      if (b.r.top - a.r.bottom < 2) continue // 贴着的,没缝
      const gapY = Math.round((a.r.bottom + b.r.top) / 2)
      const x = Math.round(a.r.left + 40)
      const hit = document.elementFromPoint(x, gapY)
      if (hit?.closest?.('.chat__row')) continue // 这条缝命得中行 —— 不是要找的那种
      const p = a.el.querySelector('p') ?? a.el
      const pr = p.getBoundingClientRect()
      return {
        upperId: a.id,
        lowerId: b.id,
        downX: Math.round(pr.left + 20),
        downY: Math.round(pr.top + Math.min(10, pr.height / 2)),
        gapY,
        gapPx: Math.round(b.r.top - a.r.bottom),
        hit: hit ? hit.nodeName + (typeof hit.className === 'string' && hit.className ? '.' + hit.className.split(' ')[0] : '') : 'null'
      }
    }
    return null
  })

const selInfo = () =>
  api(page, () => {
    const s = document.getSelection()
    if (!s || s.rangeCount === 0) return { len: 0, h: 0 }
    const r = s.getRangeAt(0)
    const rect = r.getBoundingClientRect()
    const where = (node, off) => {
      if (!node) return 'null'
      const el = node instanceof Element ? node : node.parentElement
      const row = el?.closest?.('.chat__row')?.getAttribute('data-row')
      const tag = node.nodeType === 3 ? `#text(${JSON.stringify((node.textContent ?? '').slice(0, 14))})` : node.nodeName
      return `${tag}@${off} ${row ? 'row=' + row : '不在任何 row 里'}`
    }
    return {
      len: s.toString().length,
      h: Math.round(rect.height),
      anchor: where(s.anchorNode, s.anchorOffset),
      focus: where(s.focusNode, s.focusOffset),
      common: r.commonAncestorContainer.nodeName
    }
  })

await until(async () => (await rowCount()) > 5, { timeout: 30_000, label: '小会话挂出来' })
await sleep(600)

const gap = await findGap()
console.log(
  `  \x1b[2m挂载 ${await rowCount()} 行(远低于 CHAT_VIRTUALIZE_MIN=900,没走虚拟化)\n` +
    `  相邻两行 ${gap?.upperId} / ${gap?.lowerId} 之间有 ${gap?.gapPx}px 的缝,缝正中(y=${gap?.gapY})上是 ${gap?.hit}\x1b[0m`
)

await check('G-1', '★ 从一行里往下拖到紧邻的那条缝上松手,选区不该越过按下的那一行往上炸', async () => {
  ok(gap, '前置:找得到一条"命不中任何行"的缝(找不到 = 缝已经不存在了,这条断言本身就没意义了)')
  await page.mouse.move(gap.downX, gap.downY)
  await page.mouse.down()
  await sleep(30)
  await page.mouse.move(gap.downX + 40, gap.gapY, { steps: 6 })
  await sleep(150)
  await page.mouse.up()
  await sleep(250)
  const s = await selInfo()
  const dragged = Math.round(gap.gapY - gap.downY)
  console.log(
    `  \x1b[2m往下拖 ${dragged}px(从 row=${gap.upperId} 里拖到它和 row=${gap.lowerId} 之间的缝上)\n` +
      `   选区:${s.len} 字 / 矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\n   common: ${s.common}\x1b[0m`
  )
  ok(s.h <= dragged + 60, `选区高度该和拖过的 ${dragged}px 同量级(实际 ${s.h}px,选中 ${s.len} 字)`)
})

await app.close()
report()
