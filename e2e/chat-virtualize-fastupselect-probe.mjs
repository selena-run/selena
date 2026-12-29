// 现场复现:「长会话里快速从下向上拖选,几乎 100% 选中前面(上方)的卡片」(2026-10-10 用户报,
// 前三轮修的是扩容瞬间/松手瞬间的滚动补偿,这一轮的触发条件是**快**)。
//
// 假设:扩容(selectExpand)落地后布局还要再动好几轮(ClampBody 吸附、代码块字体量高……),
// 补偿循环是 rAF 节奏的;而浏览器对 mousemove 的选区命中测试发生在**事件派发那一刻**的布局上。
// 慢拖时错一两帧无所谓 —— 后续 mousemove 会在布局稳定后把 focus 拉回来;快拖时**最后一记
// mousemove(和 mouseup)正好落在布局翻腾的窗口里**,focus 钉死在一个人眼从未见过的布局坐标上,
// 选区因此横跨几千 px、吞进上方的卡片。
//
// 这支探针在页面里挂一个记录器:每次 selectionchange / mousemove 记下 performance.now、
// anchor/focus 落在哪一行(data-row)、scrollTop、已挂载行数 —— 松手后对账:
//   · 选区矩形高度该和拖过的纵向距离同量级(~350px),不该是几千 px
//   · focus 行该是鼠标终点视觉位置附近那一行,不该是"前面"的卡
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-virtualize-fastupselect-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('会话拖选 —— 快速上拉时选区吞进上方卡片')

// 会话形状同 selectfight 探针:每 4 条一张 host-exec 工具卡 —— 卡的高度要 ClampBody
// 渲染→量→吸附好几轮才收敛,扩容后的布局翻腾窗口最大,贴近真实会话。
const BODY = 1000
const CMD = Array.from(
  { length: 40 },
  (_, i) => `log show --start "$T0" --info --debug --predicate 'process == "SelenaWidget${i}"' 2>/dev/null \\`
).join('\n')
const OUT = Array.from({ length: 60 }, (_, i) => `2026-09-16 07:12:${String(i).padStart(2, '0')} SelenaWidget[${1000 + i}]: bootstrap 阶段 ${i},等待 WidgetHost 应答`).join('\n')
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第1问:一轮很长的排查,中间夹着大段 host-exec 输出。' })
  for (let b = 0; b < BODY; b++) {
    log.push(
      b % 4 === 0
        ? {
            id: n++,
            kind: 'tool',
            toolUseId: `tu-${b}`,
            label: '宿主执行',
            tool: 'mcp__selena_host__run_on_host',
            detail: `bash <<'SH'\n${CMD}\nSH`,
            output: OUT,
            done: true,
            brief: `[host-exec] 第 ${b} 轮`
          }
        : { id: n++, kind: 'assistant', text: `第${b}段说明,交代这一步做了什么。` }
    )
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

/** 视口内、离给定分位线(0=顶 1=底)最近的一行。 */
const rowAtFrac = (frac) =>
  api(
    page,
    (f) => {
      const box = document.querySelector('.chat__body')
      if (!box) return null
      const v = box.getBoundingClientRect()
      const wantY = v.top + v.height * f
      let best = null
      for (const el of document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')) {
        const r = el.getBoundingClientRect()
        if (r.height <= 0 || r.bottom <= v.top || r.top >= v.bottom) continue
        const d = Math.abs((r.top + r.bottom) / 2 - wantY)
        if (!best || d < best.d) {
          best = { d, id: el.getAttribute('data-row'), top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), h: Math.round(r.height) }
        }
      }
      return best
    },
    frac
  )

/** 页面内记录器:selectionchange / mousemove / 每帧 scrollTop,全记进 window.__fastsel。 */
const armRecorder = (anchorId) =>
  api(page, (ANCHOR_ID) => {
    const rowOf = (node) => {
      let el = node && (node.nodeType === 1 ? node : node.parentElement)
      el = el && el.closest ? el.closest('.chat__row') : null
      return el ? el.getAttribute('data-row') : null
    }
    const box = () => document.querySelector('.chat__body')
    const rec = { sel: [], move: [], frames: [], t0: performance.now() }
    window.__fastsel = rec
    document.addEventListener('selectionchange', () => {
      const s = document.getSelection()
      const b = box()
      if (!s || s.rangeCount === 0) {
        rec.sel.push({ t: Math.round(performance.now() - rec.t0), empty: true })
        return
      }
      const r = s.getRangeAt(0).getBoundingClientRect()
      rec.sel.push({
        t: Math.round(performance.now() - rec.t0),
        a: rowOf(s.anchorNode),
        f: rowOf(s.focusNode),
        len: s.toString().length,
        rt: Math.round(r.top),
        rh: Math.round(r.height),
        st: b ? Math.round(b.scrollTop) : -1
      })
    })
    const snapSel = () => {
      const s = document.getSelection()
      if (!s || s.rangeCount === 0) return null
      return { a: rowOf(s.anchorNode), f: rowOf(s.focusNode), len: s.toString().length, col: s.isCollapsed }
    }
    const onMouse = (e) => {
      const b = box()
      rec.move.push({
        t: Math.round(performance.now() - rec.t0),
        k: e.type,
        y: e.clientY,
        st: b ? Math.round(b.scrollTop) : -1,
        rows: document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length,
        sel: snapSel()
      })
    }
    window.addEventListener('mousemove', onMouse, true)
    window.addEventListener('mousedown', onMouse, true)
    window.addEventListener('mouseup', onMouse, true)
    const anchorTop = () => {
      const el = document.querySelector(`.chat__log[data-focus-region="chat"] .chat__row[data-row="${ANCHOR_ID}"]`)
      return el ? Math.round(el.getBoundingClientRect().top) : null
    }
    const tick = () => {
      const b = box()
      rec.frames.push({
        t: Math.round(performance.now() - rec.t0),
        st: b ? Math.round(b.scrollTop) : -1,
        sh: b ? b.scrollHeight : -1,
        at: anchorTop(),
        rows: document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length
      })
      if (rec.frames.length < 600) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    // 拦下 scrollTop 的 setter —— 谁在写、写成多少(selectfight 探针验证过的手法:光看漂移
    // 数值会误判,调用栈才能指认元凶)。
    const sc = box()
    if (sc) {
      const proto = Object.getPrototypeOf(sc)
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
      rec.writes = []
      Object.defineProperty(sc, 'scrollTop', {
        get() {
          return desc.get.call(this)
        },
        set(v) {
          const stack = (new Error().stack || '').split('\n').slice(2, 4).join(' | ')
          rec.writes.push({ t: Math.round(performance.now() - rec.t0), from: Math.round(desc.get.call(this)), to: Math.round(v), sh: this.scrollHeight, stack })
          desc.set.call(this, v)
        },
        configurable: true
      })
    }
  }, anchorId)

const selFinal = () =>
  api(page, () => {
    const s = document.getSelection()
    const rowOf = (node) => {
      let el = node && (node.nodeType === 1 ? node : node.parentElement)
      el = el && el.closest ? el.closest('.chat__row') : null
      return el ? el.getAttribute('data-row') : null
    }
    if (!s || s.rangeCount === 0 || s.isCollapsed) return { len: 0, h: 0, a: null, f: null }
    const r = s.getRangeAt(0).getBoundingClientRect()
    return { len: s.toString().length, h: Math.round(r.height), top: Math.round(r.top), bottom: Math.round(r.bottom), a: rowOf(s.anchorNode), f: rowOf(s.focusNode) }
  })

/** 鼠标终点视觉位置上现在是哪一行(布局稳定之后量)。 */
const rowAtPoint = (x, y) =>
  api(
    page,
    (p) => {
      const el = document.elementFromPoint(p.x, p.y)
      const row = el && el.closest ? el.closest('.chat__row') : null
      return row ? row.getAttribute('data-row') : null
    },
    { x, y }
  )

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

// 滚到中段:上方要有足够多的未挂载行(估高误差的燃料)。
await api(page, () => {
  const box = document.querySelector('.chat__body')
  box.scrollTop = Math.round(box.scrollHeight * 0.55)
})
await sleep(600)

const baseRows = await rowCount()
const start = await rowAtFrac(0.85) // 视口下部按下
const endRow = await rowAtFrac(0.25) // 视觉上要拖到的位置(视口上部)
console.log(`  \x1b[2m挂载 ${baseRows} 行;按下行 data-row=${start?.id}@${start?.top},目标行 data-row=${endRow?.id}@${endRow?.top}\x1b[0m`)

let drag = null

await check('F-1', '★ 快速上拉 ~350px:选区高度该和拖过的距离同量级', async () => {
  ok(start && endRow, '前置:视口上下部各量得到一行')
  await armRecorder(start.id)
  const x = start.left + 12
  const y0 = start.top + Math.min(10, Math.max(2, Math.round(start.h / 2)))
  const y1 = endRow.top + 8
  drag = { x, y0, y1 }
  // 手势走主进程 `sendInputEvent`(不等 renderer 处理,顺序有保证;playwright 的
  // page.mouse 两样都做不到:await 每步等 ack 等于慢拖,Promise.all 又会把 up 排到 move
  // 前面——两版都试过)。时序贴真实的快速一甩:
  //   ① down,歇一拍(renderer 空闲)
  //   ② move₁ 单独派发 —— 过 6px 阈值 ⇒ setSelectExpand ⇒ React 全量渲染长任务当场开跑
  //   ③ 其余 move + up 立刻全部入队 —— 长任务一结束,在布局还在翻腾的缝隙里一口气派发
  await app.evaluate(({ BrowserWindow }, g) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent({ type: 'mouseDown', x: g.x, y: g.y0, button: 'left', clickCount: 1 })
  }, { x, y0 })
  await sleep(30)
  await app.evaluate(({ BrowserWindow }, g) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent({ type: 'mouseMove', x: g.x, y: g.y0 - 12, modifiers: ['leftButtonDown'] })
  }, { x, y0 })
  await sleep(25) // 让 move₁ 派发、扩容长任务开跑
  await app.evaluate(({ BrowserWindow }, g) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    const STEPS = 6
    for (let i = 1; i <= STEPS; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: g.x, y: Math.round(g.y0 + ((g.y1 - g.y0) * i) / STEPS), modifiers: ['leftButtonDown'] })
    }
    wc.sendInputEvent({ type: 'mouseUp', x: g.x, y: g.y1, button: 'left', clickCount: 1 })
  }, { x, y0, y1 })
  // 松手后让扩容/补偿/ClampBody 全部演完再对账。
  await sleep(1500)

  const s = await selFinal()
  const draggedPx = Math.abs(y1 - y0)
  console.log(`  \x1b[2m拖过 ${draggedPx}px(${y0} → ${y1});选区:${s.len} 字,矩形 top=${s.top} h=${s.h}px,anchor 行=${s.a},focus 行=${s.f}\x1b[0m`)
  const rec = await api(page, () => window.__fastsel)
  const selTail = rec.sel.slice(-8)
  console.log(`  \x1b[2mselectionchange 尾部:\x1b[0m`, JSON.stringify(selTail))
  const moves = rec.move
  console.log(`  \x1b[2mmousemove 流(${moves.length} 条):\x1b[0m`, JSON.stringify(moves))
  // 扩容前后那段时间窗里,每帧的 scrollTop / scrollHeight / 锚点行 top —— 丢锚的现场。
  const hot = rec.frames.filter((f) => f.t > 30 && f.t < 1400)
  console.log(`  \x1b[2m逐帧(t∈(30,1400)):\x1b[0m`, JSON.stringify(hot))
  console.log(`  \x1b[2mscrollTop 写入(${(rec.writes || []).length} 次):\x1b[0m`, JSON.stringify((rec.writes || []).slice(0, 40)))
  ok(s.len > 0, '前置:确实选出了一个选区')
  ok(s.h <= draggedPx + 400, `选区矩形高度该 ≈ 拖过的 ${draggedPx}px(实际 ${s.h}px,${s.len} 字)`)
})

await check('F-2', '★ focus 该落在鼠标终点视觉位置那一行附近,不该是上方更早的卡', async () => {
  const s = await selFinal()
  const visRow = await rowAtPoint(drag.x, drag.y1)
  console.log(`  \x1b[2m鼠标终点 (${drag.x},${drag.y1}) 视觉上是行 ${visRow};选区 focus 行=${s.f}\x1b[0m`)
  ok(s.f != null && visRow != null, '前置:两头都量得到行')
  const diff = Math.abs(Number(s.f) - Number(visRow))
  ok(diff <= 3, `focus 行(${s.f})和终点视觉行(${visRow})该是同一片(差 ${diff} 行)`)
})

await app.close()
report()
