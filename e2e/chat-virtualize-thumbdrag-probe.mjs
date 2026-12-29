// 现场复现:「会话右侧的滚动条拖动柄不跟手 —— 从下往上拖,光标已经到了上面,柄还落在下面;
// 从上往下拖也慢」(2026-11-18 用户报)。
//
// 根因(隔离实验量出来的,整段在 chat-views.tsx `thumbFreeze` 的头注):Blink 按住拖动柄期间,
// 滚动容器内容总高只要变一次(哪怕 1px),紧接着那一步位移就被吞掉。虚拟化每挂上一行新的、
// 量到的真高和 80px 估值不等,总高就变一次 —— 每一步都踩中,柄只走光标的一半。
//
// 量的是:每一步光标的累计位移 vs 拖动柄(按当前 scrollTop/scrollHeight 反算的)累计位移,
// 差值就是"柄落后光标多少像素";同时记 scrollHeight 的变化,以及松手那一下顶行跳没跳。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-virtualize-thumbdrag-probe.mjs
//   · `PROBE_BODY=800`:阈值以下、不虚拟化的对照组。
//   · `PROBE_REAL_MOUSE=1`(仅 macOS,手动跑的诊断):CDP 派发的鼠标事件不经过 WindowServer,
//     验不了"Mac 上按下/松开滚动条时页面收到什么"。这一档用 Python Quartz 的 `CGEventPost`
//     在 HID 层发真鼠标(会接管真指针约一分钟、要「辅助功能」权限、窗口会被顶到最前),记下
//     页面收到的事件序列;对照组靠注入一条 CSS 撤掉冻结时钉的高度,同一次启动里交替跑。

import { execFileSync } from 'child_process'
import { launchApp, api, group, check, report, ok, until, sleep, macOnly, skip } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const REAL = process.env.PROBE_REAL_MOUSE === '1'
if (REAL) {
  macOnly('PROBE_REAL_MOUSE 靠 Quartz CGEventPost 发真鼠标,Linux 上没有 WindowServer')
  // 真鼠标要打到窗口上,窗口就得真上屏(harness 在 mac 上默认后台、不 show)。
  process.env.SELENA_E2E_FOREGROUND = '1'
}

group('会话滚动条 —— 拖动柄要跟手')

// 行高故意不均匀、平均值又不等于 80:短的一行字、中等的几段话、偶尔一大段代码。
// 真实会话就是这个形状(工具卡/小结一行几十 px,长回复几百 px,代码块上千 px)。
// PROBE_BODY=800 ⇒ 阈值(900)以下、不虚拟化的对照组:同样的行形状,全量渲染。
const BODY = Number(process.env.PROBE_BODY || 1200)
const CODE = Array.from({ length: 30 }, (_, i) => `echo "line ${i}" && some --long --command ${i}`).join('\n')
const PARA = Array.from({ length: 6 }, (_, i) => `第 ${i} 段:这是一段中等长度的说明文字,交代这一步做了什么、为什么这么做、下一步打算怎么办。`).join('\n\n')
const hugeLog = (() => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第1问:很长的一轮。' })
  for (let b = 0; b < BODY; b++) {
    let text
    if (b % 25 === 0) text = `第${b}段:\n\n\`\`\`bash\n${CODE}\n\`\`\``
    else if (b % 7 === 0) text = `第${b}段\n\n${PARA}`
    else text = `第${b}段一句话。`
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

const ROWS = '.chat__log[data-focus-region="chat"] .chat__row'
const rowCount = () => api(page, (s) => document.querySelectorAll(s).length, ROWS)

/** 滚动容器几何 + 按 Blink 的公式反算拖动柄 top(轨道 = clientHeight 扣掉上下两个箭头按钮)。 */
const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    const bl = parseFloat(cs.borderLeftWidth) || 0
    const br = parseFloat(cs.borderRightWidth) || 0
    const sbw = el.offsetWidth - el.clientWidth - bl - br
    return {
      top: el.scrollTop,
      sh: el.scrollHeight,
      ch: el.clientHeight,
      rTop: r.top,
      rRight: r.right - br,
      sbw
    }
  })

/** 拖动柄 top(视口坐标)。`btn` = 箭头按钮高度(Aura 下是方的,= 滚动条宽;没有按钮就传 0)。 */
const thumbTop = (g, btn) => {
  const track = g.ch - 2 * btn
  const thumbLen = Math.max(Math.min(track, 2 * g.sbw), Math.round((track * g.ch) / g.sh))
  const max = g.sh - g.ch
  return g.rTop + btn + (max > 0 ? (g.top / max) * (track - thumbLen) : 0)
}

await until(async () => (await rowCount()) > 0, { timeout: 30_000, label: '长会话先挂出来' })
await until(
  async () => {
    const a = await geom()
    await sleep(250)
    const b = await geom()
    return a && b && a.sh === b.sh && a.top === b.top
  },
  { timeout: 20_000, label: '滚动高度收敛' }
)
const windowed = await rowCount()
if (BODY >= 900) ok(windowed < 500, `前置:这条会话要走虚拟化(挂载 ${windowed} 行,远小于 ${BODY + 1})`)
else ok(windowed > BODY, `前置(对照组):不虚拟化,全量挂载(${windowed} 行)`)

// 诊断:拦 `.chat__body` 的 scrollTop setter,看拖的过程中有没有程序在写。
await api(page, () => {
  const el = document.querySelector('.chat__body')
  const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
  window.__stWrites = []
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get() {
      return d.get.call(this)
    },
    set(v) {
      const before = d.get.call(this)
      d.set.call(this, v)
      const st = new Error().stack.split('\n').slice(2, 5).map((s) => s.trim()).join(' | ')
      window.__stWrites.push({ before: Math.round(before), v: Math.round(v), after: Math.round(d.get.call(this)), st })
    }
  })
})

/**
 * 把视口摆到 `frac` 处、等稳定,按住拖动柄中心,分 `steps` 步把光标挪 `dy` 像素,每步之间
 * 留一帧多让 RO 量完、窗口重算。返回逐步的(光标累计位移,柄累计位移,scrollHeight)。
 */
let release = null
const dragThumb = async (frac, dy, steps = 40) => {
  await api(page, (f) => {
    const box = document.querySelector('.chat__body')
    box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) * f)
  }, frac)
  await sleep(600)
  await api(page, () => (window.__stWrites = []))
  const g0 = await geom()
  const btn = g0.sbw // Aura:箭头按钮是方的
  const x = Math.round(g0.rRight - g0.sbw / 2)
  const t0 = thumbTop(g0, btn)
  const thumbLen = Math.max(Math.min(g0.ch - 2 * btn, 2 * g0.sbw), Math.round(((g0.ch - 2 * btn) * g0.ch) / g0.sh))
  const y0 = Math.round(t0 + thumbLen / 2)
  await page.mouse.move(x, y0)
  await page.mouse.down()
  await sleep(50)
  const trace = []
  for (let i = 1; i <= steps; i++) {
    const y = y0 + Math.round((dy * i) / steps)
    await page.mouse.move(x, y)
    await sleep(34)
    const g = await geom()
    trace.push({ mouse: y - y0, thumb: Math.round(thumbTop(g, btn) - t0), sh: g.sh, top: Math.round(g.top) })
  }
  const writes = await api(page, () => window.__stWrites.slice())
  // 松手那一下:解冻(高度表换回实测值、垫片变)时,视口顶行不该在屏幕上跳。
  const topRowNow = () =>
    api(page, (s) => {
      const v = document.querySelector('.chat__body').getBoundingClientRect()
      for (const el of document.querySelectorAll(s)) {
        const r = el.getBoundingClientRect()
        if (r.height > 0 && r.bottom > v.top) return { id: el.getAttribute('data-row'), top: Math.round(r.top) }
      }
      return null
    }, ROWS)
  const anchor = await topRowNow()
  const gUp = await geom()
  await api(page, () => (window.__stWrites = []))
  await page.mouse.up()
  await sleep(400)
  const gRel = await geom()
  const relWrites = await api(page, () => window.__stWrites.slice())
  console.log(
    `  \x1b[2m松手前 scrollTop=${Math.round(gUp.top)} sh=${gUp.sh} → 松手后 scrollTop=${Math.round(gRel.top)} sh=${gRel.sh};松手后程序写 ${relWrites.length} 次`
  )
  for (const w of relWrites.slice(0, 6)) console.log(`     ${w.before}→${w.v}(落地 ${w.after}) ${w.st}`)
  process.stdout.write('\x1b[0m')
  const after = anchor
    ? await api(page, ({ s, id }) => {
        const el = document.querySelector(`${s}[data-row="${id}"]`)
        return el ? Math.round(el.getBoundingClientRect().top) : null
      }, { s: ROWS, id: anchor.id })
    : null
  const logStyle = await api(page, (s) => document.querySelector(s.replace(' .chat__row', '')).getAttribute('style'), ROWS)
  release = { anchor, after, logStyle }
  console.log(`  \x1b[2m按着期间程序写 scrollTop ${writes.length} 次${writes.length ? ':' : ''}`)
  for (const w of writes.slice(0, 6)) console.log(`     ${w.before}→${w.v}(落地 ${w.after}) ${w.st}`)
  process.stdout.write('\x1b[0m')
  return { g0, trace }
}

const summarize = (name, { g0, trace }) => {
  const last = trace[trace.length - 1]
  const worst = trace.reduce((m, s) => Math.max(m, Math.abs(s.mouse - s.thumb)), 0)
  const shs = trace.map((s) => s.sh)
  console.log(
    `  \x1b[2m${name}: 起点 scrollTop=${Math.round(g0.top)} scrollHeight=${g0.sh} clientHeight=${g0.ch} 滚动条宽=${g0.sbw}\n` +
      `   光标累计 ${last.mouse}px,柄累计 ${last.thumb}px,最大偏差 ${worst}px\n` +
      `   scrollHeight 拖动中 ${Math.min(...shs)}..${Math.max(...shs)}(起点 ${g0.sh})\n` +
      `   逐步(每 5 步):${trace.filter((_, i) => i % 5 === 4).map((s) => `${s.mouse}/${s.thumb}`).join(' ')}\x1b[0m`
  )
  return { worst, last, shs }
}

// ── Mac 真鼠标档(PROBE_REAL_MOUSE=1)──────────────────────────────────────────────
//
// 要回答的两件事(CDP 档回答不了,它的事件不经过 WindowServer):
//   ① 按在 Mac 的滚动条上,`pointerdown` 的 target 是不是 `.chat__body` 本身(冻结的判据);
//   ② 拖完松手,页面收不收得到 `pointerup`(解冻的判据)。
// 顺带量修复组 vs 对照组的柄/光标比。

/** 用 Quartz 在 HID 层发一串鼠标事件。`ops`:[类型, x, y, 之后睡几秒]。 */
const cg = (ops) =>
  execFileSync(
    'python3',
    [
      '-c',
      `
import sys, json, time, Quartz
T = {'move': Quartz.kCGEventMouseMoved, 'down': Quartz.kCGEventLeftMouseDown,
     'drag': Quartz.kCGEventLeftMouseDragged, 'up': Quartz.kCGEventLeftMouseUp}
for kind, x, y, pause in json.loads(sys.argv[1]):
    if kind == 'wheel':
        # 光标停在 (x, y) 时滚 y 像素:浮层滚动条只在滚过之后才显形、才能被按中
        e = Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitPixel, 1, int(y))
    else:
        e = Quartz.CGEventCreateMouseEvent(None, T[kind], (x, y), Quartz.kCGMouseButtonLeft)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, e)
    time.sleep(pause)
`,
      JSON.stringify(ops)
    ],
    { encoding: 'utf8' }
  )
const cursorNow = () =>
  JSON.parse(
    execFileSync('python3', ['-c', 'import json, Quartz; p = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None)); print(json.dumps([p.x, p.y]))'], {
      encoding: 'utf8'
    })
  )

/** 窗口内容区的屏幕原点(和 CGEvent 同一套坐标:主屏左上角为原点、单位 point),顺手顶到最前。 */
const raise = () =>
  app.evaluate(({ BrowserWindow, app: a }) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.setAlwaysOnTop(true, 'screen-saver')
    w.show()
    w.focus()
    a.focus({ steal: true })
    return w.getContentBounds()
  })

/** 页面侧的事件记录器:按下/松开/失焦,以及按下时 target 是不是滚动容器。 */
if (REAL) await api(page, () => {
  const sc = document.querySelector('.chat__body')
  window.__evlog = []
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'pointercancel', 'blur']) {
    window.addEventListener(
      type,
      (e) =>
        window.__evlog.push({
          type,
          t: performance.now(),
          targetIsSc: e.target === sc,
          tag: e.target?.className?.toString?.().slice(0, 30) ?? String(e.target)
        }),
      true
    )
  }
  // 带时间戳:按下之前那一下显形用的滚轮也会触发 scroll,判"按中了柄"只认按下之后的。
  window.__shLog = []
  sc.addEventListener('scroll', () => window.__shLog.push({ t: performance.now(), sh: sc.scrollHeight }), { passive: true })
  // 对照组开关:撤掉冻结时钉的高度 ⇒ 总高重新跟着挂载的行变(= 修复前的行为)。
  const st = document.createElement('style')
  st.id = '__nofreeze'
  st.textContent = '.chat__log[style*="clip"]{height:auto!important;overflow-y:visible!important;flex:0 1 auto!important}'
  document.head.appendChild(st)
  // ⚠️ 必须插进文档**之后**再关:没插之前还没有样式表,`disabled = true` 是空操作。
  st.disabled = true
})

const realDrag = async (frac, dy, control) => {
  await api(page, (on) => (document.getElementById('__nofreeze').disabled = !on), control)
  await api(page, (f) => {
    const box = document.querySelector('.chat__body')
    box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) * f)
  }, frac)
  await sleep(700)
  const cb = await raise()
  await sleep(300)
  const g0 = await geom()
  // Mac:没有箭头按钮;浮层滚动条 sbw=0、常显滚动条 sbw≈15。最短柄长按 20 估(只影响换算的
  // 几个百分点,修没修是 50% 对 100% 的差别)。
  const track = g0.ch
  const L = Math.max(20, Math.round((track * g0.ch) / g0.sh))
  const tTop = (g) => g.rTop + (g.top / (g.sh - g.ch)) * (track - L)
  const t0 = tTop(g0)
  const x = cb.x + Math.round(g0.sbw > 0 ? g0.rRight - g0.sbw / 2 : g0.rRight - 5)
  const yIn = Math.round(t0 + L / 2) // 页面坐标,按柄的中点
  const y0 = cb.y + yIn
  const back = cursorNow()
  await api(page, () => {
    window.__evlog.length = 0
    window.__shLog.length = 0
  })
  const STEPS = 40
  // 浮层滚动条(sbw=0)平时是隐藏的,隐藏时按不中 —— 按下去只是点在 .chat__body 的空白上,
  // target 照样是 sc,所以"target 是 sc"本身不能证明按中了柄。先停到柄上来回滚 3px
  // 让它显形(净位移 0,柄位置几乎不变),光标不离开它就一直显着,再按下、分步拖。
  cg([
    ['move', x, y0, 0.15],
    ['wheel', x, -3, 0.05],
    ['wheel', x, 3, 0.35],
    ['down', x, y0, 0.12],
    ...Array.from({ length: STEPS }, (_, i) => ['drag', x, y0 + Math.round((dy * (i + 1)) / STEPS), 0.03])
  ])
  await sleep(250)
  const gHeld = await geom()
  const heldStyle = await api(page, () => document.querySelector('.chat__log[data-focus-region="chat"]').getAttribute('style'))
  const mouse = dy
  const thumb = Math.round(tTop(gHeld) - t0)
  cg([['up', x, y0 + dy, 0.3], ['move', back[0], back[1], 0]])
  await sleep(500)
  const afterStyle = await api(page, () => document.querySelector('.chat__log[data-focus-region="chat"]').getAttribute('style'))
  const ev = await api(page, () => window.__evlog.slice())
  const down = ev.find((e) => e.type === 'pointerdown')
  const up = ev.find((e) => e.type === 'pointerup')
  const log = await api(page, () => window.__shLog.slice())
  // 只认按下到松开之间的 scroll:那才是拖柄拖出来的
  const shs = down ? log.filter((s) => s.t > down.t && (!up || s.t < up.t)).map((s) => s.sh) : []
  return { g0, mouse, thumb, heldStyle, afterStyle, ev, shs, sbw: g0.sbw }
}

if (REAL) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 700))
  await sleep(500)
  const runs = []
  for (const [name, frac, dy] of [
    ['R-up', 0.85, -200],
    ['R-down', 0.15, 200]
  ]) {
    for (const control of [true, false, true, false]) {
      const r = await realDrag(frac, dy, control)
      runs.push({ name, control, ...r })
      const evs = r.ev.map((e) => `${e.type}${e.type.endsWith('down') ? (e.targetIsSc ? '[sc]' : `[${e.tag}]`) : ''}`).join(' ')
      console.log(
        `  \x1b[2m${name} ${control ? '对照(撤冻结)' : '修复'}: 光标 ${r.mouse}px 柄 ${r.thumb}px(比 ${(r.thumb / r.mouse).toFixed(2)}),` +
          `sh ${r.shs.length ? `${Math.min(...r.shs)}..${Math.max(...r.shs)}` : '无 scroll'},滚动条宽 ${r.sbw}\n` +
          `     按着时 style=${JSON.stringify(r.heldStyle)} 松手后=${JSON.stringify(r.afterStyle)}\n     事件:${evs}\x1b[0m`
      )
    }
  }
  const fixed = runs.filter((r) => !r.control)
  const ctl = runs.filter((r) => r.control)
  await check('R-1', '按在 Mac 滚动条上:pointerdown 的 target 是 .chat__body 本身', async () => {
    for (const r of runs) {
      ok(r.ev.some((e) => e.type === 'pointerdown' && e.targetIsSc), `${r.name}:收到 target=.chat__body 的 pointerdown`)
      // 没这条,上一条也会在"点到了 .chat__body 的空白"时成立
      ok(r.shs.length > 0, `${r.name}:按住期间真的滚了(= 按中的是柄,不是空白)`)
    }
  })
  await check('R-2', '拖完松手:页面收得到 pointerup,冻结随之解开', async () => {
    for (const r of fixed) {
      ok(r.ev.some((e) => e.type === 'pointerup'), `${r.name}:收到 pointerup(事件:${r.ev.map((e) => e.type).join(' ')})`)
      ok(/clip/.test(r.heldStyle ?? ''), `${r.name}:按着时真的冻结了(style=${JSON.stringify(r.heldStyle)})`)
      ok(!/clip/.test(r.afterStyle ?? ''), `${r.name}:松手后解冻(style=${JSON.stringify(r.afterStyle)})`)
    }
  })
  await check('R-3', '柄跟手:修复组柄/光标比 ≥ 0.9,对照组明显更低(分辨力)', async () => {
    for (const r of fixed) ok(r.thumb / r.mouse >= 0.9, `${r.name} 修复:比 ${(r.thumb / r.mouse).toFixed(2)}`)
    // 分辨力只要求"至少有一枪对照明显落后":丢不丢步取决于那一段拖动里有没有新挂上的行量出
    // 跟估值不同的高度,不是每枪都碰得上(11-18 实测 Mac 上往上拖两枪对照都是 1.00,往下 0.56/0.64)。
    const worstCtl = Math.min(...ctl.map((r) => r.thumb / r.mouse))
    ok(worstCtl <= 0.8, `对照组最差一枪比 ${worstCtl.toFixed(2)}(该明显落后,否则这台机器上验不出差别)`)
  })
  await app.close()
  report()
  process.exit(0)
}

// mac 的滚动条浮在内容上、不占宽,CDP 派发的鼠标按不到柄:那边用 PROBE_REAL_MOUSE=1 验
const overlayBar = process.platform === 'darwin' && (await geom()).sbw === 0
for (const [name, frac, dy] of [
  ['T-up', 0.85, -220],
  ['T-down', 0.15, 220]
]) {
  if (overlayBar) {
    skip(name, '拖动柄跟手', '浮层滚动条按不到,用 PROBE_REAL_MOUSE=1 跑')
    continue
  }
  await check(name, `★ 从 ${Math.round(frac * 100)}% 处${dy < 0 ? '往上' : '往下'}拖 ${Math.abs(dy)}px:柄要一直压在光标下`, async () => {
    const res = await dragThumb(frac, dy)
    const { worst, last } = summarize(name, res)
    ok(Math.abs(last.thumb) > 50, `前置:拖动柄真被拖动了(柄累计 ${last.thumb}px)`)
    ok(worst <= 6, `柄和光标的偏差 ≤ 6px(实测最大 ${worst}px)`)
    const { anchor, after, logStyle } = release
    console.log(`  \x1b[2m松手:顶行 row=${anchor?.id} ${anchor?.top} → ${after},.chat__log style=${JSON.stringify(logStyle)}\x1b[0m`)
    ok(after !== null && Math.abs(after - anchor.top) <= 4, `松手那一下顶行不跳(row=${anchor?.id}: ${anchor?.top} → ${after})`)
    ok(!/height/.test(logStyle ?? ''), `松手后 .chat__log 不再钉高度(style=${JSON.stringify(logStyle)})`)
  })
}

await app.close()
report()
