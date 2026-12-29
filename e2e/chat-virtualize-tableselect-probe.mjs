// 复测(2026-09-22 用户报「只框了红框里一小段文字,实际选区又大了」,和 09-16 selectjump 那次
// 现象一样,但 DevTools 里 `document.getSelection().getRangeAt(0)` 显示
// `commonAncestorContainer: div.chat__log`——start/endContainer 都是 text 节点、offset 都只有
// 20~45,却隔着老远,和 selectjump 探针里"锚点行整体跳走"那条签名完全一致)。
//
// selectjump/selectfight 两支探针都还是绿的,说明不是那两次已知场景的回归。这次用户实际选中的
// 内容形状是一张 **markdown 表格**(`| 问题 | 改动 | 文件 |` 三列,单元格里还套着行内 code)——
// 现有探针造的都是"长代码块",没测过表格这种形状。这支探针把内容换成表格,其它照抄 selectjump
// 那一套,看行高误估 + 锚点补偿这条链子在表格身上还灵不灵。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-tableselect-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选(markdown 表格形状)—— selectExpand 扩容那一帧的滚动跳变')

// ── 会话形状:1000 条 body,每 10 条插一条带 6 行、3 列的表格(单元格里带行内 code,
//    真实行高受表格换行影响,和 80px 的估计值可能差得比长代码块更不规律)。
const BODY = 1000
const TABLE = [
  '| 问题 | 改动 | 文件 |',
  '| --- | --- | --- |',
  "| #28 | 结论加 `kind: 'diagnosis'\\|'answer'`,`missing` 允许为空 | `shared/src/diagnosis.ts` |",
  '| 后台被 answer 冲 | `listUnresolved`/`aggregateMissing`/`modelStats` 三处同步 | `store/src/diagnoses.ts:70` |',
  '| #29 上一轮结论回流 | `loadConversation` 改 LEFT JOIN diagnoses | `store/src/messages.ts:113` |',
  '| #24 模型不主动收敛 | `prepareStep` 在最后一步同时喂 `activeTools` + `toolChoice` | `core/src/engine/vercel-engine.ts:340` |'
].join('\n')
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第1问:一轮很长的排查,中间夹着大段表格总结。' })
  for (let b = 0; b < BODY; b++) {
    const text = b % 10 === 0 ? `第${b}段:\n\n${TABLE}` : `第${b}段说明,交代这一步做了什么。`
    log.push({ id: n++, kind: 'assistant', text })
  }
  return log
})()

const TABS = [
  { id: 'huge', title: '长会话(表格)', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: hugeLog }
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

/** 挂载行里离视口中央最近、且落在一张表格 <td> 里的那一行——要的就是"落点在表格单元格内"
 *  这个精确场景,不是随便哪个挂载行。 */
const tableRowAtCenter = () =>
  api(page, () => {
    const box = document.querySelector('.chat__body')
    if (!box) return null
    const v = box.getBoundingClientRect()
    const midY = v.top + v.height / 2
    let best = null
    for (const el of document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')) {
      const td = el.querySelector('td')
      if (!td) continue
      const r = el.getBoundingClientRect()
      if (r.height <= 0) continue
      const tr = td.getBoundingClientRect()
      const d = Math.abs((r.top + r.bottom) / 2 - midY)
      if (!best || d < best.d) {
        best = {
          d,
          id: el.getAttribute('data-row'),
          top: Math.round(r.top),
          h: Math.round(r.height),
          tdLeft: Math.round(tr.left),
          tdTop: Math.round(tr.top),
          tdH: Math.round(tr.height),
          inView: r.bottom > v.top && r.top < v.bottom
        }
      }
    }
    return best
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
    if (!s || s.rangeCount === 0) return { len: 0, h: 0, sameRow: null }
    const r = s.getRangeAt(0)
    const rect = r.getBoundingClientRect()
    const rowOf = (n) => (n instanceof Element ? n : n.parentElement)?.closest?.('.chat__row')?.getAttribute('data-row') ?? null
    return {
      len: s.toString().length,
      h: Math.round(rect.height),
      commonAncestor: r.commonAncestorContainer.nodeName + (r.commonAncestorContainer.className ? '.' + r.commonAncestorContainer.className : ''),
      startRow: rowOf(r.startContainer),
      endRow: rowOf(r.endContainer)
    }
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

await api(page, () => {
  const box = document.querySelector('.chat__body')
  box.scrollTop = Math.round(box.scrollHeight * 0.55)
})
await sleep(600)

const before = await geom()
const anchor = await tableRowAtCenter()
const baseRows = await rowCount()
console.log(`  \x1b[2m滚到中段:scrollTop=${before.top} / scrollHeight=${before.scrollHeight},挂载 ${baseRows} 行`)
console.log(`  锚点行 data-row=${anchor?.id},落在 <td> 里,rect.top=${anchor?.top},在视口内=${anchor?.inView}\x1b[0m`)

await check('TB-1', '★ 在表格单元格内按下拖选,扩容那一帧这一行不该跳走', async () => {
  ok(anchor, '前置:量得到一行落在 <td> 里的挂载行')
  const x = anchor.tdLeft + 8
  const y = anchor.tdTop + Math.min(8, Math.max(2, Math.round(anchor.tdH / 2)))
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(30)
  await page.mouse.move(x + 20, y + 15, { steps: 4 }) // 过 6px 阈值,仍然落在同一格附近
  await until(async () => (await rowCount()) > baseRows * 3, { timeout: 5000, label: '扩容生效(挂载行数暴涨)' })
  await sleep(400)

  const after = await geom()
  const nowTop = await rowTop(anchor.id)
  const jump = nowTop == null ? null : nowTop - anchor.top
  console.log(
    `  \x1b[2m扩容后:挂载 ${await rowCount()} 行,scrollTop=${after.top}(未变=${after.top === before.top}),` +
      `scrollHeight ${before.scrollHeight} → ${after.scrollHeight}`
  )
  console.log(`  锚点行 rect.top:${anchor.top} → ${nowTop}  ⇒ 跳变 ${jump} px\x1b[0m`)
  ok(nowTop != null, '扩容后锚点行还在 DOM 里')
  ok(Math.abs(jump) <= 4, `锚点行在扩容前后不该位移(实际跳了 ${jump} px)`)
})

await check('TB-2', '★ 松手后选区应该还在同一行(表格单元格)里,不该横跨到别的行', async () => {
  await page.mouse.up()
  await sleep(300)
  const s = await selInfo()
  console.log(
    `  \x1b[2m选区:${s.len} 字,矩形高 ${s.h}px,commonAncestor=${s.commonAncestor},` +
      `startRow=${s.startRow} endRow=${s.endRow}(拖过的纵向距离 = 15px,落点行=${anchor?.id})\x1b[0m`
  )
  ok(s.startRow === anchor.id && s.endRow === anchor.id, `选区不该跨行(实际 startRow=${s.startRow} endRow=${s.endRow},落点行=${anchor.id})`)
  ok(s.h <= 100, `选区矩形高度该在拖过的距离量级(实际 ${s.h}px,选中 ${s.len} 字)`)
})

await app.close()
report()
