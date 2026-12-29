// 「鼠标拖动的是这一段的轨迹,选中的却是别处」—— 第三轮(2026-09-25)的**量具**。
//
// 前面几支探针都靠"真拖一次然后看选区",可拖拽的结果同时受滚动漂移、落点、时序三样影响,
// 一趟数据分不清是哪一样,连着几轮在方差里打转(实测同一份代码三趟量到 -1px / +632px / -1px)。
//
// 这支换个问法,把"选区"整个绕开:**鼠标停在某个 y 上,光标会落到哪一行?**
// 浏览器拖选时 focus 就是这么定的(`caretRangeFromPoint` 走的是同一套 hit-test),所以
//
//     光标落点那一行离鼠标有多远  ==  这一下拖选会偏多少
//
// 一趟扫完视口里每一个 y(步长 4px),偏得离谱的落点全部列出来。没有拖拽、没有时序,
// 同一份代码跑两趟结果一致 —— 这才量得出修没修好。
//
// 语料可切(`PROBE_SHAPE`):mermaid(默认)/ code / plain。用来分离"是图的问题"还是
// "长会话本身的问题"。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-caretmap-probe.mjs
//      PROBE_SHAPE=code ... 换对照语料

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const SHAPE = ['code', 'plain'].includes(process.env.PROBE_SHAPE ?? '') ? process.env.PROBE_SHAPE : 'mermaid'
group(`鼠标 y → 光标落在哪一行(语料=${SHAPE})`)

const BODY = 1000
const mermaidBlock = (i) => {
  const n = 8 + (i % 5)
  const lines = ['flowchart TD']
  for (let k = 0; k < n; k++) {
    lines.push(`  N${i}_${k}["第 ${i} 张图 · 第 ${k} 步:这一步在干什么"] --> N${i}_${k + 1}["下一步 ${k} 的结论"]`)
  }
  return '```mermaid\n' + lines.join('\n') + '\n```'
}
const codeBlock = (i) =>
  '```bash\n' + Array.from({ length: 20 }, (_, k) => `第 ${i} 段 · 第 ${k} 行:log show --predicate 'process == "X${k}"' \\`).join('\n') + '\n```'
const blockOf = (i) => (SHAPE === 'mermaid' ? mermaidBlock(i) : SHAPE === 'code' ? codeBlock(i) : `第${i}段的补充说明,只是一段长文字,没有任何图或代码块。`.repeat(6))

const hugeLog = (() => {
  const out = []
  let n = 1
  out.push({ id: n++, kind: 'user', text: '第1问:一轮很长的排查。' })
  for (let b = 0; b < BODY; b++) {
    out.push({ id: n++, kind: 'assistant', text: b % 10 === 0 ? `第${b}段:\n\n${blockOf(b)}` : `第${b}段说明,交代这一步做了什么。` })
  }
  return out
})()

const TABS = [
  { id: 'huge', title: `长会话(${SHAPE})`, model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: hugeLog }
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

/**
 * 扫视口里每个 y:鼠标停在这儿,光标会落到哪一行、那一行离这儿多远。
 *
 * `off` 的口径是"光标落点那一行的**矩形**到这个 y 的距离":y 落在那一行里就是 0,落在行外
 * 就是差出去的像素数。拖选偏多少,偏的就是这个数。
 */
const scan = (expand) =>
  api(
    page,
    (opts) => {
      const box = document.querySelector('.chat__body')
      const v = box.getBoundingClientRect()
      const anyRow = document.querySelector('.chat__log[data-focus-region="chat"] .chat__row')
      if (!anyRow) return null
      // ⚠️ 不能只扫一条竖线:缝在横向上不是处处都空的,x 挑得偏一点就整趟全绿(第一版
      //    沿 x=左+40 扫了 119 个点一个坏点都没有,而真拖那次的坏落点在 x=107)。
      const ar = anyRow.getBoundingClientRect()
      const xs = [Math.round(ar.left + 40), Math.round(ar.left + ar.width / 2), Math.round(ar.right - 40)]
      const bad = []
      let probed = 0
      let noCaret = 0
      for (const x of xs)
      for (let y = Math.round(v.top) + 8; y < v.bottom - 8; y += 4) {
        const r = document.caretRangeFromPoint(x, y)
        if (!r) {
          noCaret++
          continue
        }
        const hit = document.elementFromPoint(x, y)
        // 视口顶上压着一条工具条(按钮 + svg),那儿本来就不是时间线 —— 不算数。
        if (!hit || !hit.closest('.chat__log[data-focus-region="chat"]')) continue
        probed++
        const node = r.startContainer
        const el = node instanceof Element ? node : node.parentElement
        const row = el?.closest?.('.chat__row')
        if (!row) {
          bad.push({ x, y, off: -1, why: '光标没落在任何行里', hit: hit ? hit.nodeName : 'null' })
          continue
        }
        const rr = row.getBoundingClientRect()
        const off = y < rr.top ? Math.round(rr.top - y) : y > rr.bottom ? Math.round(y - rr.bottom) : 0
        if (off > opts.tol) {
          bad.push({
            x,
            y,
            off,
            row: row.getAttribute('data-row'),
            rowRect: `${Math.round(rr.top)}..${Math.round(rr.bottom)}`,
            hit: hit ? hit.nodeName + (typeof hit.className === 'string' && hit.className ? '.' + hit.className.split(' ')[0] : '') : 'null',
            text: (node.textContent ?? '').slice(0, 18)
          })
        }
      }
      return { xs, probed, noCaret, bad, viewport: `${Math.round(v.top)}..${Math.round(v.bottom)}` }
    },
    { tol: expand }
  )

await until(async () => (await rowCount()) > 0, { timeout: 30_000, label: '长会话挂出来' })
await until(
  async () => {
    const a = await geom()
    await sleep(200)
    const b = await geom()
    return a && b && a.scrollHeight === b.scrollHeight
  },
  { timeout: 30_000, label: '滚动高度收敛' }
)

// 一屏一屏退到中段(跳着设 scrollTop 会落进一片从没量过高度的行里,那是另一条路上的事)。
{
  const H = (await geom()).scrollHeight
  const target = Math.round(H * 0.55)
  for (let t = H; t > target; t -= 400) {
    await api(page, (v) => { document.querySelector('.chat__body').scrollTop = v }, t)
    await sleep(40)
  }
  await api(page, (v) => { document.querySelector('.chat__body').scrollTop = v }, target)
  await sleep(600)
}

/** 偏多少才算"人能看出来跑偏了" —— 一行正文约 29px,超过两行就肯定不是手滑。 */
const TOL = 60

const before = await scan(TOL)
console.log(
  `  \x1b[2m视口 ${before?.viewport},沿 x=${before?.xs?.join('/')} 三条竖线扫了 ${before?.probed} 个点(${before?.noCaret} 个取不到光标)` +
    `,偏 >${TOL}px 的有 ${before?.bad.length} 个\x1b[0m`
)
for (const b of (before?.bad ?? []).slice(0, 8)) {
  console.log(`  \x1b[2m   (${b.x},${b.y}) ⇒ 光标落到 row=${b.row}(${b.rowRect}),偏 ${b.off}px;这个点上是 ${b.hit};「${b.text}」\x1b[0m`)
}

await check('C-1', '★ 虚拟化态:鼠标停在视口任何一处,光标都该落在那一处的行上', async () => {
  ok(before, '前置:扫得到')
  ok(before.bad.length === 0, `有 ${before.bad.length} 个落点会让光标跑到别的行上(最远偏 ${Math.max(0, ...before.bad.map((b) => b.off))}px)`)
})

// ── 拖选时会临时扩容成全量渲染(chat-views.tsx 的 selectExpand)。那之后再扫一遍:
//    用户真正在拖的那几秒,面对的是**这一份**布局。
/** C-2 按下的那个点 —— C-3 接着同一次拖拽往下走,算"拖过多远"要用它。 */
let start = null
await check('C-2', '★ 拖选扩容成全量渲染之后,这个映射同样不该坏', async () => {
  // ⚠️ 要**视口里**的那一行 —— 虚拟窗口挂着的行有一半在视口上方(rect.top 是负的),
  //    按在那儿等于按在别的元素上,扩容压根不会触发(第一版就这么超时了)。
  start = await api(page, () => {
    const v = document.querySelector('.chat__body').getBoundingClientRect()
    for (const el of document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row p')) {
      const r = el.getBoundingClientRect()
      if (r.height > 0 && r.top > v.top + 30 && r.bottom < v.bottom - 60) {
        return { x: Math.round(r.left + 20), y: Math.round(r.top + 6) }
      }
    }
    return null
  })
  ok(start, '前置:找得到一个可以按下的点')
  // ⚠️ App.tsx 的 `settle()`(「随时按住最新记忆」)靠 **pointerdown** 判"人手按着了,这段
  //    别跟他抢滚动";chat-views 的拖选扩容靠 **mousedown**。CDP 派发的鼠标事件要是只出
  //    其中一种,这支探针量到的就是个假阳性(真人一定两种都发)。先钉死这件事。
  await api(page, () => {
    window.__evt = { pointerdown: 0, mousedown: 0, pointerup: 0, mouseup: 0 }
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      window.addEventListener(t, () => { window.__evt[t]++ }, true)
    }
  })
  const base = await rowCount()
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  console.log(`  \x1b[2m按下之后收到的事件:${JSON.stringify(await api(page, () => window.__evt))}\x1b[0m`)
  await sleep(30)
  await page.mouse.move(start.x + 20, start.y + 12, { steps: 4 }) // 过 6px 阈值 ⇒ 扩容
  await until(async () => (await rowCount()) > base * 3, { timeout: 8000, label: '扩容生效' })
  await sleep(1200)

  const after = await scan(TOL)
  console.log(
    `  \x1b[2m扩容后挂载 ${await rowCount()} 行;扫 ${after?.probed} 个点,偏 >${TOL}px 的有 ${after?.bad.length} 个\x1b[0m`
  )
  for (const b of (after?.bad ?? []).slice(0, 8)) {
    console.log(`  \x1b[2m   (${b.x},${b.y}) ⇒ 光标落到 row=${b.row}(${b.rowRect}),偏 ${b.off}px;这个点上是 ${b.hit};「${b.text}」\x1b[0m`)
  }
  // ⚠️ 这里**不松手** —— C-3 接着这一次拖拽往下走。用户的操作是一次连续的拖,扩容发生在
  //    他按下之后、拖到终点之前;把它拆成两次独立的拖就把要查的那个条件洗掉了(实测拆开
  //    之后怎么拖都是对的)。
  ok(after, '前置:扩容后扫得到')
  ok(after.bad.length === 0, `扩容后有 ${after.bad.length} 个落点会让光标跑到别的行上(最远偏 ${Math.max(0, ...after.bad.map((b) => b.off))}px)`)
})

// ── C-1/C-2 全绿说明**静态**的 caret 映射是好的(`caretRangeFromPoint` 在任何一点都给得出
//    附近那一行)。但真拖那次明明偏了 —— 所以坏的不是静态 hit-test,是**拖拽中扩展选区**
//    那条路:Chromium 的 "extend selection to point" 和 caretRangeFromPoint 不是同一套。
//    下面这条就只能真拖,而且要把终点精确放在"命不中任何行"的那个点上。
await check('C-3', '★ 同一次拖拽里跨过扩容继续往下拖,focus 该一路跟着手走', async () => {
  // 一次拖拽里每走 20px 量一次 —— 要看的是 focus **在哪一步**跳走的,而不是松手之后的总账。
  // 之前每次只量终局,拖到哪儿全凭运气,同一份代码三趟量出三种结果。
  ok(start, '前置:C-2 已经按下并触发了扩容')
  const focusOf = () =>
    api(page, () => {
      const sel = document.getSelection()
      if (!sel || sel.rangeCount === 0) return null
      const r = sel.getRangeAt(0)
      const rowOf = (n) => {
        const el = n instanceof Element ? n : n?.parentElement
        return el?.closest?.('.chat__row')?.getAttribute('data-row') ?? null
      }
      const frow = rowOf(sel.focusNode)
      const rect = frow ? document.querySelector(`.chat__row[data-row="${frow}"]`)?.getBoundingClientRect() : null
      return {
        anchorRow: rowOf(sel.anchorNode),
        focusRow: frow,
        focusTop: rect ? Math.round(rect.top) : null,
        focusBottom: rect ? Math.round(rect.bottom) : null,
        len: sel.toString().length,
        h: Math.round(r.getBoundingClientRect().height)
      }
    })
  const trail = []
  for (let k = 1; k <= 10; k++) {
    const y = start.y + k * 20
    await page.mouse.move(start.x + 30, y, { steps: 2 })
    await sleep(120)
    const f = await focusOf()
    const env = await api(page, () => ({
      rows: document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length,
      figs: document.querySelectorAll('.chat__log .md-mermaid svg').length,
      pads: document.querySelectorAll('.chat__log[data-focus-region="chat"] > div[aria-hidden="true"]').length,
      scrollTop: Math.round(document.querySelector('.chat__body').scrollTop),
      H: document.querySelector('.chat__body').scrollHeight
    }))
    trail.push({ y, ...f, ...env })
  }
  await page.mouse.up()
  await sleep(200)
  // 判据:鼠标那个 y 必须**落在** focus 所在行的矩形里(或只差一点)。
  // ⚠️ 不能写成 `|行.top - y|` —— 一张 mermaid 图就是一"行",高八百多像素,鼠标停在它
  //    中间时那个差值本来就有好几百,判据会恒红(第一版就是这么误判的)。
  const offOf = (t) =>
    t.focusTop == null ? 0 : t.y < t.focusTop ? t.focusTop - t.y : t.y > t.focusBottom ? t.y - t.focusBottom : 0
  console.log('  \x1b[2m拖拽轨迹(鼠标 y ⇒ focus 落在哪一行 / 那一行现在在屏幕哪儿 / 选区多高):')
  for (const t of trail) {
    console.log(
      `     y=${t.y} ⇒ row=${t.focusRow}(${t.focusTop}..${t.focusBottom},偏 ${offOf(t)}px) 选区 ${t.len} 字 / ${t.h}px` +
        `  |  挂 ${t.rows} 行 / 画出 ${t.figs} 张图 / 垫片 ${t.pads} 块 / scrollTop=${t.scrollTop} / H=${t.H}`
    )
  }
  console.log('\x1b[0m')
  const worst = trail.reduce((m, t) => Math.max(m, offOf(t)), 0)
  ok(
    worst <= 80,
    `拖拽途中鼠标最远落在 focus 那一行外面 ${worst}px(该一直贴着手走)`
  )
})

await app.close()
report()
