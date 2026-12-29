// 同一条账,换个当事人:`SvgbobFigure`(ui-shared.tsx)在 2026-09-30 之前完全不认
// `dragSelecting` 标志——`MermaidFigure` 那边 2026-09-25 已经因为这个原因修过一轮(见
// chat-virtualize-mermaidselect-probe.mjs 的头注),但 svgbob 是后来才发现的同类缺口:
// 挂载时按 fallback(原样代码块)那点高度布局,异步画完(main 进程 wasm,IPC 一趟)之后
// 用 setSvg 撑到 svg 的实际高度,而这个 setSvg 之前完全没有检查有没有人正按着鼠标拖选。
//
// 这支探针照抄 mermaidselect 那支的骨架,只把语料从 ```mermaid 换成 ```svgbob——两者的
// 渲染管线不同(svgbob 走主进程 wasm、mermaid 走渲染层动态 import),但触发这个 bug 的
// 形状完全一样:异步画完 → 锚点上方的内容长高 → 拖选中途画面在手底下往上/下漂。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-virtualize-svgbobselect-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选(正文夹 svgbob 图)—— 扩容之后异步画图造成的持续漂移')

// ── 会话形状:1000 条 body,每 10 条插一张 svgbob 图。源码各不相同(标签文字里带序号),
//    避开 svgbob-blocks.ts 那个以源码为 key 的缓存——一百张一样的图等于只冷渲染一次。
const BODY = 1000
const svgbobBlock = (i) =>
  '```svgbob\n' +
  [
    `+-------+     +-------+     +-------+`,
    `| 第${i}A |---->| 第${i}B |---->| 第${i}C |`,
    `+-------+     +-------+     +-------+`,
    `                  |`,
    `                  v`,
    `              +-------+`,
    `              | 第${i}D |`,
    `              +-------+`
  ].join('\n') +
  '\n```'
const codeBlock = (i) =>
  '```bash\n' + Array.from({ length: 20 }, (_, k) => `第 ${i} 段 · 第 ${k} 行:log show --predicate 'process == "X${k}"' \\`).join('\n') + '\n```'
const SHAPE = process.env.PROBE_SHAPE === 'code' ? 'code' : 'svgbob'
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第1问:一轮很长的排查,中间夹着好些框图。' })
  for (let b = 0; b < BODY; b++) {
    const block = SHAPE === 'code' ? codeBlock(b) : svgbobBlock(b)
    const text = b % 10 === 0 ? `第${b}段,画成框图是这样:\n\n${block}` : `第${b}段说明,交代这一步做了什么。`
    log.push({ id: n++, kind: 'assistant', text })
  }
  return log
})()

const TABS = [
  { id: 'huge', title: '长会话(svgbob)', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: hugeLog }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'huge' } }
})

const rowCount = () =>
  api(page, () => document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length)

/** 画出来的图有几张——用它区分"扩容那一帧"和"图陆续画完"这两个时刻。 */
const svgCount = () => api(page, () => document.querySelectorAll('.chat__log .md-svgbob svg').length)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    return el ? { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null
  })

/** 视口上三分之一处、纯文本(不含图/代码块)的那一行。理由同 mermaidselect 那支的头注。 */
const plainRowAtCenter = () =>
  api(page, () => {
    const box = document.querySelector('.chat__body')
    if (!box) return null
    const v = box.getBoundingClientRect()
    const midY = v.top + v.height / 3
    let best = null
    for (const el of document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')) {
      if (el.querySelector('.md-svgbob, pre')) continue
      const r = el.getBoundingClientRect()
      if (r.height <= 0 || r.bottom <= v.top || r.top >= v.bottom) continue
      const p = el.querySelector('p') ?? el
      const pr = p.getBoundingClientRect()
      const d = Math.abs((r.top + r.bottom) / 2 - midY)
      if (!best || d < best.d) {
        best = { d, id: el.getAttribute('data-row'), top: Math.round(r.top), textLeft: Math.round(pr.left), textTop: Math.round(pr.top), textH: Math.round(pr.height) }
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
    if (!s || s.rangeCount === 0) return { len: 0, h: 0, note: '没有选区' }
    const r = s.getRangeAt(0)
    const rect = r.getBoundingClientRect()
    const where = (n, off) => {
      if (!n) return 'null'
      const el = n instanceof Element ? n : n.parentElement
      const row = el?.closest?.('.chat__row')?.getAttribute('data-row')
      const tag = n.nodeType === 3 ? `#text(${JSON.stringify((n.textContent ?? '').slice(0, 16))})` : n.nodeName + (el?.className ? '.' + String(el.className).split(' ')[0] : '')
      return `${tag}@${off} ${row ? 'row=' + row : '不在任何 row 里,最近祖先=' + (el?.closest?.('[class]')?.className ?? '?')}`
    }
    return {
      len: s.toString().length,
      h: Math.round(rect.height),
      anchor: where(s.anchorNode, s.anchorOffset),
      focus: where(s.focusNode, s.focusOffset),
      common: r.commonAncestorContainer.nodeName + (r.commonAncestorContainer.className ? '.' + String(r.commonAncestorContainer.className).split(' ')[0] : '')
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
  { timeout: 30_000, label: '滚动高度收敛' }
)

{
  const H = (await geom()).scrollHeight
  const target = Math.round(H * 0.55)
  for (let t = H; t > target; t -= 400) {
    await api(page, (v) => { document.querySelector('.chat__body').scrollTop = v }, t)
    await sleep(40)
  }
  await api(page, (v) => { document.querySelector('.chat__body').scrollTop = v }, target)
  await sleep(300)
  for (let k = 0; k < 40 && (await plainRowAtCenter()) == null; k++) {
    await api(page, () => { document.querySelector('.chat__body').scrollTop += 200 })
    await sleep(150)
  }
}

await until(
  async () => {
    const a = await plainRowAtCenter()
    if (!a) return false
    await sleep(400)
    const b = await plainRowAtCenter()
    return !!b && b.id === a.id && Math.abs(b.top - a.top) <= 2
  },
  { timeout: 40_000, label: '虚拟窗口跟上新位置且画面稳定' }
)

const before = await geom()
const anchor = await plainRowAtCenter()
const baseRows = await rowCount()
const baseSvg = await svgCount()
console.log(`  \x1b[2m滚到中段:scrollTop=${before.top} / scrollHeight=${before.scrollHeight},挂载 ${baseRows} 行、已画出 ${baseSvg} 张图`)
console.log(`  锚点行 data-row=${anchor?.id},rect.top=${anchor?.top}\x1b[0m`)

let topAfterExpand = null

// ⚠️ svgbob 是主进程 wasm、走一趟 IPC——比 mermaid(渲染层动态 import + 串行排队)快得多,
//    99 张图在真实机器上可能几十毫秒内就全部落地。粗粒度地"等 400ms 再量一次"会整段跨过
//    那个窗口,看到的永远是"早就画完了"。这里改成扩容落地那一刻起、每 15ms 采一次样,连续
//    采够 500ms,把"画到一半"那几帧也记下来——这才是 mermaid 探针里 M-2 真正想测的东西,
//    只是时间尺度从秒缩到十毫秒量级。
const fineTrace = []

await check('SB-1', '扩容那一帧锚点行不该跳走,期间(图陆续画完)也不该有瞬时漂移', async () => {
  ok(anchor, '前置:量得到一行纯文本挂载行')
  const x = anchor.textLeft + 12
  const y = anchor.textTop + Math.min(8, Math.max(2, Math.round(anchor.textH / 2)))
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(30)
  const t0 = await rowTop(anchor.id)
  await page.mouse.move(x + 20, y + 12, { steps: 4 }) // 过 6px 阈值——从这一刻起就采样,
  // 不等"扩容生效"这个里程碑先跑完:上一版探针在这儿等 until(),没等完 99 张图就已经
  // 全部悄悄画完了,后面的采样窗口永远只看得到"早就画完了"的稳态。
  fineTrace.push({ t: 0, rows: await rowCount(), top: await rowTop(anchor.id), svg: await svgCount() })
  for (let i = 0; i < 50; i++) {
    await sleep(10)
    fineTrace.push({ t: (i + 1) * 10, rows: await rowCount(), top: await rowTop(anchor.id), svg: await svgCount() })
  }
  topAfterExpand = fineTrace[fineTrace.length - 1].top

  console.log(`  \x1b[2m` + fineTrace.map((m) => `${m.t}ms:行${m.rows}/top=${m.top}/图${m.svg}`).join('  ') + `\x1b[0m`)
  const s = await selInfo()
  console.log(`  \x1b[2m刚过阈值时的选区:${s.len} 字 / 高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\n   common: ${s.common}\x1b[0m`)

  const tops = fineTrace.map((m) => m.top).filter((v) => v != null)
  ok(tops.length === fineTrace.length, '采样期间锚点行始终在 DOM 里')
  const maxJump = Math.max(...tops.map((v) => Math.abs(v - t0)))
  ok(maxJump <= 4, `扩容落地后 500ms 内,锚点行不该有瞬时跳变/漂移(实际最大偏移 ${maxJump}px)`)
  ok(s.h <= 200, `刚过阈值(只拖了 ~23px)时选区就不该大(实际高 ${s.h}px,${s.len} 字)`)
})

await check('SB-2', '拖着不放的这几百毫秒里,不该有任何一张新图偷偷画完撑高(该被冻住)', async () => {
  const last = fineTrace[fineTrace.length - 1]
  console.log(`  \x1b[2m收尾:top=${last.top}/图${last.svg},基线 2 张\x1b[0m`)
  // ⚠️ 这条断言在"没修之前"和"修好之后"的期望值是反的:没修时 99 张几十毫秒内就全画完
  // (见探针头注,靠这个才抓到 SB-1 的选区跳变);修好之后,拖着不放期间理应一张都不画
  // (`dragSelecting.on` 把渲染冻住了),只有基线那 2 张(滚动定位前就已经画过的)例外。
  ok(last.svg <= baseSvg + 1, `拖着没松手时,画面上的图不该比基线(${baseSvg} 张)多太多(实际 ${last.svg} 张)——没冻住`)
})

await check('SB-3', '★ 松手后选区应该只有拖过的那么大,不该横跨几屏', async () => {
  const x = anchor.textLeft + 12
  const y = anchor.textTop + Math.min(8, Math.max(2, Math.round(anchor.textH / 2)))
  const endY = await api(
    page,
    (v) => {
      const bottom = document.querySelector('.chat__body').getBoundingClientRect().bottom - 30
      let t = Math.min(v.y + 180, Math.round(bottom))
      for (let k = 0; k < 40; k++) {
        if (document.elementFromPoint(v.x, t)?.closest?.('.chat__row')) return t
        t -= 4
      }
      return t
    },
    { x: x + 60, y }
  )
  await page.mouse.move(x + 60, endY, { steps: 8 })
  await sleep(200)
  await page.mouse.up()
  await sleep(300)
  const s = await selInfo()
  console.log(`  \x1b[2m选区:${s.len} 字,矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\n   common: ${s.common}\x1b[0m`)
  ok(s.h <= 600, `选区矩形高度该在拖过的距离量级(实际 ${s.h}px,选中 ${s.len} 字)`)
})

await check('SB-4', '松手之后,冻住的那批图该补画出来(不是永久冻住,只是延后)', async () => {
  await until(async () => (await svgCount()) >= 90, { timeout: 8000, label: '松手后 DRAG_SELECT_END 补画剩下的图' })
  console.log(`  \x1b[2m松手后画出 ${await svgCount()} 张\x1b[0m`)
})

await app.close()
report()
