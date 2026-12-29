// 第三轮复现:「鼠标拖动的是这一段的轨迹,选中的却是别处」(2026-09-25 用户报,截图里的会话
// 正文夹着**渲染好的 mermaid 图**)。
//
// 已有的两支探针(selectjump=长代码块、tableselect=markdown 表格)造的形状都是**同步布局**的:
// 扩容那一帧 DOM 一挂上,高度当场就是终值,所以 chat-views.tsx 那个补偿 layout effect 盯到
// `CALM_FRAMES=20` 帧不动就能正确收工。
//
// 假设:mermaid 不是这样。`MermaidFigure`(ui-shared.tsx:511)把画好的 svg 存在**组件自己的
// useState** 里:
//   ① `selectExpand` 翻 true ⇒ 全量渲染 ⇒ 上方几百行头一回挂载,里面每个 MermaidFigure 都是
//      **新实例**,`svg === ''`,先按 fallback(原样的 ```mermaid 代码块)那点高度布局;
//   ② `mermaidSvg()` 是 async 的(动态 import + 真渲染),而且每张图源码不同 ⇒ shared/mermaid.ts
//      那个 Promise 缓存一张都不命中,全是冷渲染,几十张下来要好几秒;
//   ③ 补偿循环撑死 `MAX_FRAMES=180`(~3s),而且只要连着 20 帧不动就提前收工 —— 它会在头几张
//      图画完之前就认定"布局稳了"然后退出;
//   ④ 之后每一张图从代码块高度变成 svg 高度,锚点**上方**的内容持续变高,画面在人手底下往下漂,
//      而此刻已经没有人补 scrollTop 了。
// 人还按着鼠标在拖,于是 focus 落在漂移之后的内容上 —— 选区横跨的又是"漂移量",不是拖过的距离。
//
// 这支探针把一次拖拽拆成三段量:M-1 扩容瞬间(已有补偿,应该绿)、M-2 扩容之后 8 秒(新指标,
// 就是上面 ④)、M-3 端到端的选区形状(人实际感知到的那个)。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-virtualize-mermaidselect-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选(正文夹 mermaid 图)—— 扩容之后异步画图造成的持续漂移')

// ── 会话形状:1000 条 body,每 10 条插一张 mermaid 图。
//    ⚠️ 每张图的源码必须**各不相同** —— shared/mermaid.ts 的 `cache` 以源码为 key,造一百张
//    一样的图等于只冷渲染一次,那就把要测的东西测没了。真实会话里每张图当然也都不一样。
const BODY = 1000
const mermaidBlock = (i) => {
  const n = 8 + (i % 5)
  const lines = ['flowchart TD']
  for (let k = 0; k < n; k++) {
    lines.push(`  N${i}_${k}["第 ${i} 张图 · 第 ${k} 步:这一步在干什么"] --> N${i}_${k + 1}["下一步 ${k} 的结论"]`)
  }
  return '```mermaid\n' + lines.join('\n') + '\n```'
}
/** 对照语料:同样每 10 条插一块,但插的是**同步布局**的代码块而不是图。`PROBE_SHAPE=code`
 *  切过去 —— 用来分离"是图的问题"还是"长会话/扩容本身的问题"。 */
const codeBlock = (i) =>
  '```bash\n' + Array.from({ length: 20 }, (_, k) => `第 ${i} 段 · 第 ${k} 行:log show --predicate 'process == "X${k}"' \\`).join('\n') + '\n```'
const SHAPE = process.env.PROBE_SHAPE === 'code' ? 'code' : 'mermaid'
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第1问:一轮很长的排查,中间夹着好些流程图。' })
  for (let b = 0; b < BODY; b++) {
    const block = SHAPE === 'code' ? codeBlock(b) : mermaidBlock(b)
    const text = b % 10 === 0 ? `第${b}段,画成图是这样:\n\n${block}` : `第${b}段说明,交代这一步做了什么。`
    log.push({ id: n++, kind: 'assistant', text })
  }
  return log
})()

const TABS = [
  { id: 'huge', title: '长会话(mermaid)', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: hugeLog }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'huge' } }
})

const rowCount = () =>
  api(page, () => document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length)

/** 画出来的图有几张 —— 用它区分"扩容那一帧"和"图陆续画完"这两个时刻。 */
const svgCount = () => api(page, () => document.querySelectorAll('.chat__log .md-mermaid svg').length)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    return el ? { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null
  })

/**
 * 视口**上三分之一**处、**纯文本**(不含图/代码块)的那一行 —— 用户就是在这样一段说明
 * 文字上按下的。
 *
 * ⚠️ 为什么不取正中间:下面要往下拖 ~190px,从正中间起手会拖出 `.chat__body` 的下沿,落到
 *    输入框/模型选择器上 —— 那时选区当然横跨整个 pane(实测 focus 落在 `.picker__btn-name`
 *    的"订阅"两个字上,选区高 51199px)。那是探针自己拖错了地方,不是产品的毛病,但两种
 *    失败长得一模一样,很容易读反。
 */
const plainRowAtCenter = () =>
  api(page, () => {
    const box = document.querySelector('.chat__body')
    if (!box) return null
    const v = box.getBoundingClientRect()
    const midY = v.top + v.height / 3
    let best = null
    for (const el of document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')) {
      // ⚠️ 不能写成 `querySelector('svg')` —— 每一行的角色标记自己就是个 <svg>,那样会把
      //    **所有**候选行都筛掉(第一版就是这么空手而归的)。要排的是图和代码块这两种形状。
      if (el.querySelector('.md-mermaid, pre')) continue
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
    /** 端点长什么样 —— 落在哪一行里、是文本节点还是元素、offset 多少。`.chat__row` 查不到
     *  时(端点落在垫片/容器上)把它的 nodeName + 类名原样报出来,那正是要抓的形状。 */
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

// ⚠️ 不能一步把 `scrollTop` 设到中段 —— 那等于跳进一片**从没挂载过**的行,它们的高度在
//    高度表里还是 80px 的估值,窗口按估值算出来的那十几行真实高度只有 ~29px,盖不住 522px
//    的视口(实测:视口里一行都没有,而且它稳定地停在那儿不动)。那是另一条路上的事,不是
//    用户的路径 —— 他是**滚**过去的。这里照着滚:一屏一屏往上退,每一屏都让行挂载、被量。
{
  const H = (await geom()).scrollHeight
  const target = Math.round(H * 0.55)
  for (let t = H; t > target; t -= 400) {
    await api(page, (v) => { document.querySelector('.chat__body').scrollTop = v }, t)
    await sleep(40)
  }
  await api(page, (v) => { document.querySelector('.chat__body').scrollTop = v }, target)
  await sleep(300)
  // 落点可能正好被一张图占满整屏 —— 那儿没有"一段说明文字"可按。往下挪到有为止。
  for (let k = 0; k < 40 && (await plainRowAtCenter()) == null; k++) {
    await api(page, () => { document.querySelector('.chat__body').scrollTop += 200 })
    await sleep(150)
  }
}
// ⚠️ 不能只 sleep 一下就量 —— 跳着设 `scrollTop` 之后虚拟窗口要隔一拍才重算,这中间挂载的
//    十几行**全在视口上方**(实测 rect.top 一路 -315…-100),挑锚点会空手而归。而且光等到
//    "有行落进视口"也不够:那一瞬拿到的行下一拍又被推走了(内容还在动)。判据得是**稳定**:
//    连着两次(隔 400ms)挑中同一行、位置差不超过 2px,才算画面定下来了,人也才可能在上面按下。
const anyRowId = () =>
  api(page, () => document.querySelector('.chat__log[data-focus-region="chat"] .chat__row')?.getAttribute('data-row') ?? null)
if (process.env.PROBE_DUMP === '1') {
  // 诊断档:盯住**固定一行**采 12 秒,看是"虚拟窗口在重算"还是"内容真的在持续漂"。
  const watch = (await plainRowAtCenter())?.id ?? (await anyRowId())
  const rows = []
  for (let i = 0; i < 24; i++) {
    const g = await geom()
    const win = await api(page, () => {
      const rs = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
      const pads = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] > div[aria-hidden="true"]')]
      const box = document.querySelector('.chat__body')
      return {
        first: rs[0]?.getAttribute('data-row') ?? null,
        last: rs[rs.length - 1]?.getAttribute('data-row') ?? null,
        pads: pads.map((p) => Math.round(p.getBoundingClientRect().height)),
        rectH: box ? Math.round(box.getBoundingClientRect().height) : null,
        zoom: box ? getComputedStyle(box).transform : null
      }
    })
    rows.push(
      `${i * 500}ms:top=${await rowTop(watch)}/图${await svgCount()}/行${await rowCount()}` +
        `/窗口[${win.first}..${win.last}]/垫片${JSON.stringify(win.pads)}/scrollTop=${g.top}/H=${g.scrollHeight}` +
        `/clientH=${g.clientHeight}/rectH=${win.rectH}/zoom=${win.zoom}`
    )
    await sleep(500)
  }
  console.log(`  \x1b[2m[盯住 data-row=${watch}]\n   ` + rows.join('\n   ') + `\x1b[0m`)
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
if (process.env.PROBE_DUMP === '1') {
  const dump = await api(page, () => {
    const box = document.querySelector('.chat__body')
    const v = box?.getBoundingClientRect()
    return {
      v: v ? { top: Math.round(v.top), bottom: Math.round(v.bottom), h: Math.round(v.height) } : null,
      logs: document.querySelectorAll('.chat__log').length,
      logsFocus: document.querySelectorAll('.chat__log[data-focus-region="chat"]').length,
      rows: [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')].map((el) => {
        const r = el.getBoundingClientRect()
        return {
          id: el.getAttribute('data-row'),
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          h: Math.round(r.height),
          fig: !!el.querySelector('.md-mermaid, pre'),
          text: (el.textContent ?? '').slice(0, 24)
        }
      })
    }
  })
  console.log('  [dump] ' + JSON.stringify(dump, null, 1))
}
const anchor = await plainRowAtCenter()
const baseRows = await rowCount()
const baseSvg = await svgCount()
console.log(`  \x1b[2m滚到中段:scrollTop=${before.top} / scrollHeight=${before.scrollHeight},挂载 ${baseRows} 行、已画出 ${baseSvg} 张图`)
console.log(`  锚点行 data-row=${anchor?.id},rect.top=${anchor?.top}\x1b[0m`)

/** M-2/M-3 都接着 M-1 那一次按下往下走,所以这几个量在 check 之间传递。 */
let topAfterExpand = null

await check('M-1', '扩容那一帧锚点行不该跳走(已有补偿,这条是回归位)', async () => {
  ok(anchor, '前置:量得到一行纯文本挂载行')
  const x = anchor.textLeft + 12
  const y = anchor.textTop + Math.min(8, Math.max(2, Math.round(anchor.textH / 2)))
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(30)
  await page.mouse.move(x + 20, y + 12, { steps: 4 }) // 过 6px 阈值
  await until(async () => (await rowCount()) > baseRows * 3, { timeout: 8000, label: '扩容生效(挂载行数暴涨)' })
  await sleep(400)

  topAfterExpand = await rowTop(anchor.id)
  const jump = topAfterExpand == null ? null : topAfterExpand - anchor.top
  console.log(
    `  \x1b[2m扩容后 0.4s:挂载 ${await rowCount()} 行、画出 ${await svgCount()} 张图,` +
      `scrollHeight ${before.scrollHeight} → ${(await geom()).scrollHeight}`
  )
  console.log(`  锚点行 rect.top:${anchor.top} → ${topAfterExpand}  ⇒ 跳变 ${jump} px\x1b[0m`)
  const s = await selInfo()
  console.log(`  \x1b[2m刚过阈值时的选区:${s.len} 字 / 高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\n   common: ${s.common}\x1b[0m`)
  ok(topAfterExpand != null, '扩容后锚点行还在 DOM 里')
  ok(Math.abs(jump) <= 4, `锚点行在扩容前后不该位移(实际跳了 ${jump} px)`)
  ok(s.h <= 200, `刚过阈值(只拖了 ~23px)时选区就不该大(实际高 ${s.h}px,${s.len} 字)`)
})

await check('M-2', '★ 扩容之后的 8 秒里(图陆续画完),鼠标底下的内容不该继续漂', async () => {
  // 人按着鼠标慢慢拖的那几秒。什么都不做,只等 —— 漂移全部来自 mermaid 异步画完撑高。
  const marks = []
  for (let i = 0; i < 8; i++) {
    await sleep(1000)
    marks.push({ t: i + 1, top: await rowTop(anchor.id), svg: await svgCount() })
  }
  console.log(`  \x1b[2m` + marks.map((m) => `${m.t}s:top=${m.top}/图${m.svg}`).join('  ') + `\x1b[0m`)
  const last = marks[marks.length - 1].top
  const drift = last == null ? null : last - topAfterExpand
  console.log(`  \x1b[2m锚点行 rect.top:${topAfterExpand}(扩容落地) → ${last}(+8s)  ⇒ 漂移 ${drift} px\x1b[0m`)
  ok(last != null, '8 秒后锚点行还在 DOM 里')
  ok(Math.abs(drift) <= 8, `扩容落地之后锚点行不该继续漂(实际漂了 ${drift} px)`)
})

await check('M-3', '★ 松手后选区应该只有拖过的那么大,不该横跨几屏', async () => {
  const x = anchor.textLeft + 12
  const y = anchor.textTop + Math.min(8, Math.max(2, Math.round(anchor.textH / 2)))
  // 终点夹在 `.chat__body` 里侧 —— 拖出下沿就落到输入框/模型选择器上了,见 `plainRowAtCenter`
  // 头上那条 ⚠️。
  // ⚠️ 终点还得**落在某一行里面**,不能卡在两行之间那条 8px 的 flex gap 上:落在缝里时
  //    `elementFromPoint` 命中的是 `DIV.chat__section`(容器),浏览器于是把 focus 定到这一
  //    段的开头 —— 选区当场往上炸到上一条消息。那是另一个缺陷(单独一条 M-4 守),混在这条
  //    里会把"漂移修没修好"这个结论污染掉。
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
  const dragged = Math.round(Math.hypot(60, endY - y))
  // 落点那儿到底是什么 —— 往下拖却选到上一条消息,先得确认"下面 86px 处"这块屏幕归谁。
  const at = await api(
    page,
    (v) => {
      const el = document.elementFromPoint(v.x, v.y)
      const row = el?.closest?.('.chat__row')?.getAttribute('data-row') ?? null
      const rect = (id) => {
        const r = document.querySelector(`.chat__row[data-row="${id}"]`)?.getBoundingClientRect()
        return r ? `${Math.round(r.top)}..${Math.round(r.bottom)}` : '不在 DOM'
      }
      return {
        tag: el ? el.nodeName + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : '') : 'null',
        row,
        r552: rect(552),
        r553: rect(553),
        r554: rect(554)
      }
    },
    { x: x + 60, y: endY }
  )
  console.log(`  \x1b[2m落点(${x + 60},${endY})上是 ${at.tag} row=${at.row};行 552=${at.r552} / 553=${at.r553} / 554=${at.r554}\x1b[0m`)
  await page.mouse.move(x + 60, endY, { steps: 8 })
  await sleep(200)
  await page.mouse.up()
  await sleep(300)
  const s = await selInfo()
  console.log(`  \x1b[2m选区:${s.len} 字,矩形高 ${s.h}px(拖过的距离 ≈ ${dragged}px)\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\n   common: ${s.common}\x1b[0m`)
  ok(s.h <= 600, `选区矩形高度该在拖过的距离量级(实际 ${s.h}px,选中 ${s.len} 字)`)
})

await check('M-4', '★ 终点落在两条消息之间那条缝上,选区不该往上炸到这一段的开头', async () => {
  // 先把上一次的选区清掉,不然 `selectExpand` 还没收回、判据会读到旧选区。
  await api(page, () => document.getSelection()?.removeAllRanges())
  await sleep(400)
  // ⚠️ 别去猜缝长在哪(行与行之间?段与段之间?)—— 直接按**落点**的定义扫:在时间线里、
  //    但 `elementFromPoint` 命不中任何 `.chat__row` 的那个 y。第一版只找相邻行之间的缝,
  //    一条都没找着,而 M-3 明明在 y=649 撞到过 `DIV.chat__section`。
  const gap = await api(page, () => {
    const box = document.querySelector('.chat__body')
    const v = box.getBoundingClientRect()
    const rows = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')]
      .map((el) => ({ el, r: el.getBoundingClientRect(), id: el.getAttribute('data-row') }))
      .filter((o) => o.r.height > 0)
      .sort((p, q) => p.r.top - q.r.top)
    const anchorRow = rows.find((o) => {
      const p = (o.el.querySelector('p') ?? o.el).getBoundingClientRect()
      return !o.el.querySelector('.md-mermaid, pre') && p.top > v.top + 20 && p.bottom < v.bottom - 60
    })
    if (!anchorRow) return null
    const pr = (anchorRow.el.querySelector('p') ?? anchorRow.el).getBoundingClientRect()
    const x = Math.round(pr.left + 20)
    for (let yy = Math.round(pr.bottom) + 2; yy < v.bottom - 10; yy += 2) {
      const hit = document.elementFromPoint(x, yy)
      if (!hit || !hit.closest('.chat__log')) continue
      if (hit.closest('.chat__row')) continue
      const below = rows.find((o) => o.r.top > yy)
      return {
        upperId: anchorRow.id,
        lowerId: below?.id ?? null,
        downX: x,
        downY: Math.round(pr.top + Math.min(10, pr.height / 2)),
        gapY: yy,
        hit: hit.nodeName + (typeof hit.className === 'string' && hit.className ? '.' + hit.className.split(' ')[0] : '')
      }
    }
    return null
  })
  ok(gap, '前置:视口里找得到一条"命不中任何行"的缝')
  await page.mouse.move(gap.downX, gap.downY)
  await page.mouse.down()
  await sleep(30)
  await page.mouse.move(gap.downX + 40, gap.gapY, { steps: 6 })
  await sleep(200)
  await page.mouse.up()
  await sleep(300)
  const s = await selInfo()
  const dragged = gap.gapY - gap.downY
  console.log(
    `  \x1b[2m语料=${SHAPE};从 row=${gap.upperId} 往下拖 ${dragged}px 到它和 row=${gap.lowerId} 之间的缝(缝上是 ${gap.hit})\n` +
      `   选区:${s.len} 字 / 矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\n   common: ${s.common}\x1b[0m`
  )
  ok(s.h <= dragged + 60, `选区高度该和拖过的 ${dragged}px 同量级(实际 ${s.h}px,选中 ${s.len} 字)`)
})

await app.close()
report()
