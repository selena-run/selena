// ─────────────────────────────────────────────────────────────────────────────
// 双指轻点缩放 / 横扫 —— 真 Electron 探针(2026-09-09)
// ─────────────────────────────────────────────────────────────────────────────
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/gesture-zoom-probe.mjs
//      (不用 xvfb-run 前缀 —— harness.mjs 自己 import 了 xvfb.mjs)
//
// ── 这支为什么存在 ──────────────────────────────────────────────────────────
// 单测(zoom-focal.test.ts / preview-zoom-state.test.tsx / chat-zoom 那几支)跑在 jsdom 里,
// 而 jsdom **不做布局**:rect 全 0、没有 overflow、`scrollHeight === clientHeight`。于是这个
// 功能里最容易坏的两件事在那儿一条都验不到:
//
//   ① **不动点**:放大之后光标底下那个内容点还在原处吗 —— 这是"倍率 × 滚动量"两个量在
//      两个坐标系之间的换算(zoom-focal.ts),算错了只会表现成"放大后视野飘到别处",
//      没有任何报错。要验它必须有真实排版 + 真的能滚。
//   ② **动画**:220ms 的 rAF 补间到底跑了没有 —— jsdom 里 rAF 的时间戳和
//      `performance.now()` 甚至不同基(那个坑本身由 zoom-focal.test.ts 钉着),而"一步跳到
//      终值"和"补间了 14 帧"在那儿看起来一模一样。
//
// ── 这支**测不到**什么(别把它当"手势全链路已验证")────────────────────────────
// **macOS 到底发不发那个手势,这里验不了。** `NSEventTypeSmartMagnify` / `NSEventTypeSwipe`
// 是系统级 NSEvent,`webContents.sendInputEvent` 只收 mouse / mouseWheel / keyboard 三类,
// 没有 gesture 类型 —— 造不出来。所以这支从**手势已经到了**那一刻切进去:
//   · 双指轻点 → 直接发 `gesture:double-tap` 那条 IPC(= main/index.ts 里 attachDoubleTap
//     的回调做的事);
//   · 横扫 → 直接 `win.emit('swipe', {}, dir)`(= Electron 那个事件真的触发时的样子)。
// 「系统发不发」那一环只有真机能答,而它已经在 2026-09-09 的真机日志里对 Magic Mouse
// 证实过(`[gesture] input-event type=gestureDoubleTap wc=1`);**内置触摸板那条仍未证实**。
//
// ⚠️ 因此 T4(伴生 wheel)这一条的输入是"我们自己造的一条 ctrl+wheel",不是"系统真的补发的
//    那一条"。它守的是**我们这侧的行为**(收到这种事件时不许把动画顶掉),而"系统会补发它"
//    这个前提来自真机日志的反推(见 preview-zoom.tsx 里 onWheel 那道闸门上的推导)。

// 让 attachSwipe / attachDoubleTap 在 Linux 上也挂上(gestures.ts 的 gesturesWorthAttaching:
// 非 darwin 只在调试档下挂)。⚠️ 必须在 launchApp 之前设 —— 它是 `{...process.env}` 快照。
process.env.SELENA_GESTURE_DEBUG = '1'

import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, armPageSink, check, eq, launchApp, ok, report, shot, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const dir = mkdtempSync(join(tmpdir(), 'selena-gesture-'))

/**
 * 靶子:必须**又长又有宽内容**。
 *   · 长 —— 纵向真的能滚,不动点补偿才有余量(顶到 scrollTop=0 会被 clamp 掉,那时不动点
 *     算术是对的、断言却会红);
 *   · 宽 —— 放大到 1.5 倍时横向真的溢出,横向那半边才量得到。
 */
const WIDE = '宽内容'.repeat(30)
/**
 * 表格是**按需缩放**那一条的靶子:一格 `<td>` 只有几十像素宽,而正文段落是满宽的 —— 同一份
 * 文档里两个宽度差一个数量级的块,"光标在不同组件比例不一样"才量得出来(见 smart-zoom.ts)。
 */
const md = [
  '# 手势缩放靶子',
  '',
  '| 甲 | 乙 |',
  '| --- | --- |',
  '| 一 | 二 |',
  '',
  ...Array.from({ length: 60 }, (_, i) => [`## 第 ${i + 1} 节`, '', `${WIDE} — 第 ${i + 1} 节的正文。`, ''].join('\n'))
].join('\n')
writeFileSync(join(dir, 'doc.md'), md)

/**
 * 图片那块面板的靶子(2026-09-10 用户:「当前对于图片,double tap 并没有效果」)。
 * 640×48 的真 PNG —— 借 phone-image-probe.mjs 里那张(每 64px 一条竖纹)。**必须比可视区宽**:
 * `max-width:100%` 会把它压到可视区宽,于是"放大之后横向真的溢出"这件事才成立。
 */
const WIDE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAoAAAAAwCAIAAAAO+lwoAAAB5ElEQVR42u3VAQkAQAgEQeN8CJMY9gtZwhzigAlGlot8f/V15erjz58/f/43/cMDBMCfP3/+/A2wAPjz58+fvwH2AAHw58+fP38DLAD+/Pnz52+APUAA/Pnz58/fAAuAP3/+/PkbYA8QAH/+/PnzN8AC4M+fP3/+BlgA/Pnz58/fAHuAAPjz58+fvwEWAH/+/PnzN8AC4M+fP3/+BtgDBMCfP3/+/A2wAPjz58+fvwH2AAHw58+fP38DLAD+/Pnz52+APUAA/Pnz58/fAAuAP3/+/PkbYA8QAH/+/PnzN8AC4M+fP3/+BlgA/Pnz58/fAHuAAPjz58+fvwEWAH/+/PnzN8AeIAD+/Pnz52+ABcCfP3/+/A2wBwiAP3/+/PkbYAHw58+fP38D7AEC4M+fP3/+BlgA/Pnz58/fAAuAP3/+/PkbYA8QAH/+/PnzN8AC4M+fP3/+BtgDBMCfP3/+/A2wAPjz58+fvwH2AAHw58+fP38DLAD+/Pnz52+APUAA/Pnz58/fAAuAP3/+/PkbYAHw58+fP/+L/gOkVD1DnrLmjwAAAABJRU5ErkJggg==',
  'base64'
)
writeFileSync(join(dir, 'wide.png'), WIDE_PNG)

/**
 * 横扫在**另外两档预览**上的靶子(2026-10-04,用户报的「json 和 html 里前进后退无效」)。
 *
 * ⚠️ 两份都**不许有超宽的行** —— 横向一旦真能滚,横扫第 ③ 道闸(到边了才算)就该把它挡掉,
 *    那时红的不是这条链路而是靶子造错了。行短、内容长(纵向能滚)才是这两条要的形状。
 */
writeFileSync(
  join(dir, 'data.json'),
  JSON.stringify({ 名字: '靶子', 列表: Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 项`) }, null, 2)
)
writeFileSync(
  join(dir, 'page.html'),
  [
    '<!doctype html><html><head><meta charset="utf-8"><title>横扫靶子</title>',
    '<style>body{font:14px system-ui;margin:16px}p{max-width:40ch}</style></head><body>',
    '<h1>横扫靶子</h1>',
    ...Array.from({ length: 60 }, (_, i) => `<p>第 ${i + 1} 段正文。</p>`),
    '</body></html>'
  ].join('\n')
)

const M = await launchApp({
  // 不节流:这支要逐帧看 transform,而 Chromium 会把"被遮挡的窗口"的 rAF 掐到 ~1.3/s
  // (harness.mjs launchApp 里那段实测)。Linux 上默认已经是前台,这三个开关是纵深防御。
  noThrottle: true,
  seed: {
    ...defaultSeed(),
    'projects.json': { projects: [{ id: 'pG', name: '手势', kind: 'opened', dir }], currentProjectId: 'pG' },
    // 塞一条小对话 —— 对话缩放那半边要有气泡。
    'selena-state.json': {
      version: 1,
      activeTabId: 'chatG',
      tabs: [
        {
          id: 'chatG',
          title: '手势对话',
          model: '',
          effort: 'medium',
          mode: 'manual',
          projectId: 'pG',
          sessionId: null,
          log: Array.from({ length: 24 }, (_, i) => ({
            id: i + 1,
            kind: i % 2 ? 'assistant' : 'user',
            text: `第 ${i + 1} 条消息。${'气泡正文'.repeat(12)}`
          }))
        }
      ]
    }
  }
})
const page = M.page
// 卡在哪一步得一眼看出来 —— 这支的开场有 6 步 UI 操作,任何一步选择器变了都会变成"干等"。
const T0 = Date.now()
const step = (s) => console.log(`  \x1b[2m··· ${String(Date.now() - T0).padStart(6)}ms ${s}\x1b[0m`)
page.setDefaultTimeout(20_000)

step('launched')
await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pG'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await armPageSink(page) // reload 之后必须重装(harness 里那段注释)
await sleep(800)
step('reloaded')
await clickPanelToggle(page, '展开预览')
step('预览展开')
await page.locator('.tab--code').first().click()
step('代码 tab')
await page.waitForSelector('.editor[data-project="pG"]', { timeout: 20_000 })
step('editor 挂上')
await page.locator('.editor[data-project="pG"] .ftree__row', { hasText: 'doc.md' }).first().click()
step('点了 doc.md')
await page.waitForSelector('.editor__mdview', { timeout: 15_000 })
await sleep(600) // 等 md 后处理(mermaid / katex 扫一遍)把排版定下来
step('md 预览就绪')

// ── 小工具 ──────────────────────────────────────────────────────────────────

/** 主进程侧:发那条「双指轻点」IPC —— 等价于 attachDoubleTap 的回调。 */
const sendDoubleTap = () =>
  M.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('gesture:double-tap')
  })

/** 主进程侧:让那扇窗真的发一次 `swipe` 事件(Electron 的事件,不是 NSEvent)。 */
const emitSwipe = (dir) =>
  M.app.evaluate(({ BrowserWindow }, d) => {
    BrowserWindow.getAllWindows()[0].emit('swipe', {}, d)
  }, dir)

/**
 * 一条 **ctrl+wheel**(macOS 轻点手势伴生的那种)—— 走 CDP,不走 `sendInputEvent`。
 *
 * ⚠️ **`webContents.sendInputEvent` 的 `modifiers: ['control']` 到不了 DOM 的 `ctrlKey`。**
 *    实测(2026-09-09,Electron 44.1.1):这样派进去,页面里的 wheel 监听收到的是
 *    `{ctrlKey: false, deltaY: 0}` —— 事件本身到了、修饰键丢了。而 `ctrlKey` 恰恰是
 *    preview-zoom.tsx 那条监听的唯一入场判据,丢了就等于这一条什么都没测到(第一版就是
 *    这么"绿"过的边上:断言红在修饰键这一条上,幸好那条断言在)。
 *    CDP 的 `Input.dispatchMouseEvent` 用**位掩码**给修饰键:Alt=1 / Ctrl=2 / Meta=4 / Shift=8。
 */
const cdp = await M.app.context().newCDPSession(page)
const ctrlWheel = (x, y, deltaY) =>
  cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX: 0,
    deltaY,
    modifiers: 2 // Ctrl
  })

/** 指针挪到某处(真 pointermove —— gesture-zoom.ts 记的就是它)。 */
const moveTo = (x, y) => page.mouse.move(x, y)

/** 一块面板的中心(命中判定按指针位置,所以每次都现读 rect)。 */
const centerOf = (sel) =>
  api(page, (s) => {
    const el = document.querySelector(s)
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) }
  }, sel)

/** 预览那块的缩放状态:倍率(按 rect/offsetWidth 反推)、内联 transform、滚动量。 */
const prev = () =>
  api(page, () => {
    const host = document.querySelector('.editor__mdzoom')
    if (!host) return { err: 'no-host' }
    const layer = host.hasAttribute('data-zoom-layer') ? host : host.querySelector('[data-zoom-layer]')
    if (!layer) return { err: 'no-layer' }
    // 照 scrollerOf 的判据找真正滚动的那一层(computed overflow-y,不是 scrollHeight 比较)
    let sc = host
    for (let el = layer.parentElement; el; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY
      if (oy === 'auto' || oy === 'scroll') { sc = el; break }
      if (el === host) break
    }
    const r = layer.getBoundingClientRect()
    const tf = layer.style.transform || ''
    return {
      transform: tf,
      // ⚠️ 倍率读**内联 transform**,不读 `rect.width / offsetWidth`。第一版读的是后者,结果
      //    1.5 量成 **1.4977**、1 量成 0.9985 —— 因为 `offsetWidth` 是**取整**的(渲染层
      //    render-zoom.ts 拿这个比值是为了"外面套了多少倍",那种用法容得下 0.15% 的误差,
      //    而"这一档到底是 1 还是 1.5"容不下)。rect 那个比值留着当**旁证**印出来。
      scale: Number(/scale\(([\d.]+)\)/.exec(tf)?.[1] ?? 1),
      scaleByRect: layer.offsetWidth > 0 ? Number((r.width / layer.offsetWidth).toFixed(4)) : null,
      scrollTop: Math.round(sc.scrollTop),
      scrollLeft: Math.round(sc.scrollLeft),
      canScrollY: sc.scrollHeight - sc.clientHeight,
      canScrollX: sc.scrollWidth - sc.clientWidth,
      echo: document.querySelector('.echobar__note')?.textContent ?? ''
    }
  })

/** 对话那块:transform 由 chat-zoom.ts 命令式写在 `.chat__body` 上。 */
const chat = () =>
  api(page, () => {
    const body = document.querySelector('.chat__body')
    const wrap = document.querySelector('.chat__bodywrap')
    if (!body || !wrap) return { err: 'no-chat' }
    const m = /scale\(([\d.]+)\)/.exec(body.style.transform || '')
    const p = /translateX\((-?[\d.]+)px\)/.exec(body.style.transform || '')
    return {
      transform: body.style.transform || '',
      scale: m ? Number(m[1]) : 1,
      pan: p ? Number(p[1]) : 0,
      zoomAttr: wrap.getAttribute('data-zoom'),
      scrollTop: Math.round(body.scrollTop),
      echo: document.querySelector('.echobar__note')?.textContent ?? ''
    }
  })

/** 回显清空(轻点自己会回显一句,横扫那两条要在干净的底子上判)。 */
const clearEcho = async () => {
  const x = page.locator('.echobar__x')
  if (await x.count()) await x.first().click({ timeout: 2000 }).catch(() => {})
}

/**
 * 逐帧记 transform 的采样器 —— 装一次,之后每次读走 `window.__tf`。
 * 只在 transform **变了**的那一帧记一条,所以条数直接等于"这段动画画了几个不同的样子"。
 */
const armSampler = (sel) =>
  api(page, (s) => {
    const host = document.querySelector(s)
    const layer = host?.hasAttribute?.('data-zoom-layer') ? host : (host?.querySelector('[data-zoom-layer]') ?? host)
    window.__tf = []
    // 重装时先掐掉上一轮那个 rAF 循环:不掐的话每次 armSampler 都多留一条常驻循环在跑,
    // 后面几支的采样会被前面那些一起往 `window.__tf` 里写。
    if (window.__tfLoop) cancelAnimationFrame(window.__tfLoop)
    const loop = () => {
      const tf = layer?.style?.transform || ''
      const last = window.__tf[window.__tf.length - 1]
      if (!last || last.tf !== tf) window.__tf.push({ t: Math.round(performance.now()), tf })
      window.__tfLoop = requestAnimationFrame(loop)
    }
    window.__tfLoop = requestAnimationFrame(loop)
  }, sel)

const drainSamples = () => api(page, () => { const v = window.__tf ?? []; window.__tf = []; return v })

/**
 * 光标底下那个点,在**缩放层自己的内容坐标系**里是哪一点。
 *
 * `transform-origin` 钉在 `0 0`,transform 又直接套在这一层上,所以它的
 * `getBoundingClientRect()` 已经把"滚动 + 缩放"两件事都算进去了 ⇒
 *     内容坐标 = (视口坐标 − rect 左上角) ÷ 倍率
 * 「不动点成立」这件事的完整表述就是:缩放前后,同一个视口坐标算出来的**内容坐标不变**。
 *
 * ⚠️ 这里刻意**不给 DOM 元素打标记**再去问它挪了多少。第一版那么写的,结果整条红在
 *    「Cannot read properties of null」—— md 预览是 `dangerouslySetInnerHTML` 的一大块,
 *    两次 evaluate 之间只要 React 重渲染过一次(回显那句话自己会过期,那就是一次 setState),
 *    打上去的属性就跟着整棵子树一起没了。而 rect + 倍率这两个读数不依赖任何一个具体节点。
 */
const contentAt = (x, y) =>
  api(page, (p) => {
    const host = document.querySelector('.editor__mdzoom')
    if (!host) return null
    const layer = host.hasAttribute('data-zoom-layer') ? host : host.querySelector('[data-zoom-layer]')
    if (!layer) return null
    const r = layer.getBoundingClientRect()
    const k = Number(/scale\(([\d.]+)\)/.exec(layer.style.transform || '')?.[1] ?? 1)
    return { cx: (p.x - r.left) / k, cy: (p.y - r.top) / k, k }
  }, { x, y })

// ── 断言 ────────────────────────────────────────────────────────────────────

const P = await centerOf('.editor__mdzoom')
const C = await centerOf('.chat__bodywrap')

await check('T0', '靶子成立:预览块有尺寸、纵向真的能滚', async () => {
  ok(P && P.w > 200 && P.h > 200, `预览块 ${P?.w}×${P?.h}`)
  const s = await prev()
  ok(!s.err, `缩放层找得到(${s.err ?? 'ok'})`)
  ok(s.canScrollY > 200, `纵向可滚 ${s.canScrollY}px`)
  eq(s.scale, 1, '起点倍率')
  eq(s.transform, '', '起点不留恒等 transform')
  console.log(`      \x1b[2mrect/offsetWidth 反推的旁证:${s.scaleByRect}(取整误差,见 prev() 的注释)\x1b[0m`)
})

/** 一次轻点(指针先落到位),返回稳定后的状态。 */
async function tapPreview(x = P.x, y = P.y) {
  await moveTo(x, y)
  await sendDoubleTap()
  await sleep(400) // 220ms 动画 + 余量
  return prev()
}

await check('T1', '★ 连着轻点五下:1 → 1.5 → 1 → 1.5 → 1(真机上第三下起就不动了)', async () => {
  const seen = []
  for (let i = 0; i < 5; i++) seen.push((await tapPreview()).scale)
  eq(seen.join(' '), '1.5 1 1.5 1 1.5', '五下之后的倍率序列')
})

await check('T2', '★ 不动点:放大之后光标底下那个内容点还在原处', async () => {
  // 从原大开始(T1 结束在 1.5)
  if ((await prev()).scale !== 1) await tapPreview()
  eq((await prev()).scale, 1, '先回到原大')
  // 刻意不取正中:取偏下偏右,这样不动点补偿要的滚动量是正的、不会被 clamp 到 0
  const x = P.x + Math.round(P.w * 0.2)
  const y = P.y + Math.round(P.h * 0.25)
  const s0 = await prev()
  const before = await contentAt(x, y)
  ok(before, '读到了缩放层的 rect')
  await moveTo(x, y)
  await sendDoubleTap()
  await sleep(400)
  const after = await contentAt(x, y)
  const s = await prev()
  eq(s.scale, 1.5, '真的放大了')
  // 漂移量换回**屏幕像素**看:内容坐标差 × 放大后的倍率 = 那个内容点在屏幕上跑了多远。
  const dx = Math.abs(after.cx - before.cx) * after.k
  const dy = Math.abs(after.cy - before.cy) * after.k
  console.log(`      \x1b[2m光标底下的内容点:(${before.cx.toFixed(1)}, ${before.cy.toFixed(1)}) → (${after.cx.toFixed(1)}, ${after.cy.toFixed(1)})\x1b[0m`)
  console.log(`      \x1b[2m换成屏幕漂移 dx=${dx.toFixed(1)}px dy=${dy.toFixed(1)}px(scroll ${s0.scrollLeft},${s0.scrollTop} → ${s.scrollLeft},${s.scrollTop} / 放大后可滚 ${s.canScrollX}×${s.canScrollY})\x1b[0m`)
  /**
   * ⚠️ 判据**不是**"漂移必须小于几个像素"。第一版那么写的,横向红在 29.8px 上,而那 29.8
   *    是对的 —— `overflow-x` 那一路只剩 96px 可滚,而不动点要求的是 125.75px:
   *
   *      要滚多少 = (k − 1) × 光标处的内容坐标     ← origin 钉在 0 0,所以就是这么简单一条
   *      滚不动的那部分 = max(0, 要滚的 − 还能滚的)  ← 就是那个内容点会在屏幕上跑掉的量
   *
   *    125.75 − 96 = 29.75,量到 29.8。所以这一条改成**按这个公式算出期望值再比** ——
   *    它同时钉住了两件事:不动点算术(zoom-focal.ts)**和**边界钳位。写成"必须小于 8px"
   *    的话,要么在这种没余量的方向上假红,要么把阈值放大到掩盖真正的算错。
   */
  const drift = (needed, from, maxAfter) => Math.max(0, needed - (maxAfter - from))
  const expectDx = drift((1.5 - 1) * before.cx, s0.scrollLeft, s.canScrollX)
  const expectDy = drift((1.5 - 1) * before.cy, s0.scrollTop, s.canScrollY)
  console.log(`      \x1b[2m按公式该漂 dx=${expectDx.toFixed(1)}px dy=${expectDy.toFixed(1)}px(要滚 ${((1.5 - 1) * before.cx).toFixed(1)}/${((1.5 - 1) * before.cy).toFixed(1)},还能滚 ${s.canScrollX - s0.scrollLeft}/${s.canScrollY - s0.scrollTop})\x1b[0m`)
  ok(Math.abs(dy - expectDy) <= 3, `纵向漂移 ${dy.toFixed(1)}px 对上公式的 ${expectDy.toFixed(1)}px`)
  ok(Math.abs(dx - expectDx) <= 3, `横向漂移 ${dx.toFixed(1)}px 对上公式的 ${expectDx.toFixed(1)}px`)
  // 纵向余量充足,所以那一路的期望值必须是 0 —— 不然这条断言就退化成"公式和自己相等"。
  eq(expectDy, 0, '纵向余量足够(这一路真的在验不动点,不是在验钳位)')
})

await check('T3', '★ 是一段动画,不是一步到位(逐帧看 transform)', async () => {
  if ((await prev()).scale !== 1) await tapPreview()
  await armSampler('.editor__mdzoom')
  await sleep(120) // 让采样器空转几帧,基线记一条
  await drainSamples()
  await moveTo(P.x, P.y)
  await sendDoubleTap()
  await sleep(500)
  const s = await drainSamples()
  const scales = s.map((r) => Number(/scale\(([\d.]+)\)/.exec(r.tf)?.[1] ?? 1))
  console.log(`      \x1b[2m${s.length} 个不同的 transform:${scales.map((v) => v.toFixed(3)).join(' → ')}\x1b[0m`)
  ok(s.length >= 4, `补间帧数 ${s.length} ≥ 4(一步到位只会有 1 条)`)
  const mid = scales.filter((v) => v > 1.01 && v < 1.49)
  ok(mid.length >= 2, `中间倍率 ${mid.length} 个(证明真的在插值)`)
  eq(Number(scales[scales.length - 1].toFixed(2)), 1.5, '收尾落在终值')
  const span = s[s.length - 1].t - s[0].t
  console.log(`      \x1b[2m这段动画走了 ${span}ms(设计值 ZOOM_ANIM_MS=220)\x1b[0m`)
  ok(span > 60 && span < 600, `时长 ${span}ms 落在合理区间`)
})

await check('T4', '★ 轻点伴生的 ctrl+wheel 不许把刚切的那一档顶回去(2026-09-09 真机根因)', async () => {
  if ((await prev()).scale !== 1) await tapPreview()
  eq((await prev()).scale, 1, '先回到原大')
  // 页面侧记一份:那条 wheel 到底有没有进 DOM、ctrlKey/deltaY 是什么。
  await api(page, () => {
    window.__wheels = []
    window.addEventListener('wheel', (e) => window.__wheels.push({ ctrl: e.ctrlKey, dy: e.deltaY }), { capture: true })
  })
  await moveTo(P.x, P.y)
  await sendDoubleTap()
  await sleep(30) // 真机日志里那条伴生 wheel 落在轻点之后 0～34ms
  await ctrlWheel(P.x, P.y, 0)
  await sleep(450)
  const w = await api(page, () => window.__wheels)
  console.log(`      \x1b[2mDOM 收到的 wheel:${JSON.stringify(w)}\x1b[0m`)
  ok(w.length >= 1, '那条 ctrl+wheel 真的进了 DOM(否则这一条什么都没测到)')
  ok(w.some((e) => e.ctrl && e.dy === 0), '而且它是 ctrlKey + deltaY=0(和真机那条同形)')
  eq((await prev()).scale, 1.5, '倍率仍然是 1.5(没被顶回 1)')
  // 更关键的一条:**下一下轻点必须换方向**。真机上坏的就是这里(target 被按回 1 ⇒ 永远算出 1.5)
  eq((await tapPreview()).scale, 1, '下一下轻点回到原大 —— 方向没被卡住')
})

await check('T5', '角标:缩放态才画出来,点它回 100%', async () => {
  if ((await prev()).scale !== 1) await tapPreview()
  const badge = page.locator('.pane__header-btn[title*="双指轻点"]')
  eq(await badge.count(), 0, '原大时不留一颗按钮')
  await tapPreview()
  eq(await badge.count(), 1, '放大后出现')
  eq((await badge.first().textContent())?.trim(), '150%', '角标读数')
  await badge.first().click()
  await sleep(400)
  eq((await prev()).scale, 1, '点一下回到原大')
})

await check('T6', '★ 对话:轻点放大 + 两指左右滑动能平移', async () => {
  ok(C && C.w > 200, `对话壳 ${C?.w}×${C?.h}`)
  const c0 = await chat()
  eq(c0.scale, 1, '起点倍率')
  eq(c0.transform, '', '起点不留恒等 transform')
  await moveTo(C.x, C.y)
  await sendDoubleTap()
  await sleep(400)
  const c1 = await chat()
  eq(c1.scale, 1.5, '轻点放大到 1.5')
  eq(c1.zoomAttr, 'on', '壳上挂了 data-zoom(裁剪层生效)')
  // 横向平移:两指左右滑 = deltaX 为主的 wheel。⚠️ 必须走真输入通道派到那块壳上。
  //
  // ⚠️ **`sendInputEvent` 的 deltaX 符号和 DOM 的 `WheelEvent.deltaX` 相反。** 实测
  //    (2026-09-09):`deltaX: 120` 派进去,页面里收到的是 `deltaX: -120`,于是 pan 从
  //    -160 变成 -40(往回走)。所以这里不按"我发的方向"判,按**位移量**判 —— 方向那半边
  //    由下面"顶到上界就停住"那一条来钉(pan 的上界是 0,那是产品语义,不受符号影响)。
  const wheelX = (dx) =>
    M.app.evaluate(({ BrowserWindow }, a) => {
      BrowserWindow.getAllWindows()[0].webContents.sendInputEvent({
        type: 'mouseWheel', x: a.x, y: a.y, deltaX: a.dx, deltaY: 0,
        wheelTicksX: a.dx > 0 ? 1 : -1, wheelTicksY: 0, canScroll: false
      })
    }, { x: C.x, y: C.y, dx })
  await wheelX(120)
  await sleep(200)
  const c2 = await chat()
  console.log(`      \x1b[2m平移:pan ${c1.pan} → ${c2.pan}(位移 ${Math.abs(c2.pan - c1.pan)}px)\x1b[0m`)
  ok(Math.abs(c2.pan - c1.pan) > 60, `横向真的平移了 ${Math.abs(c2.pan - c1.pan)}px`)
  eq(c2.scale, 1.5, '平移不改倍率')
  // ★ 上界:pan 不许为正(那会把左边缘拉进可视区里、露出一条空白)。往同一个方向再推三下。
  for (let i = 0; i < 3; i++) await wheelX(120)
  await sleep(200)
  const c2b = await chat()
  console.log(`      \x1b[2m同方向再推三下:pan=${c2b.pan}\x1b[0m`)
  ok(c2b.pan <= 0.5, `pan=${c2b.pan} 没有越过上界 0`)
  // ★ 下界:反方向推到底,pan 不许小于 panFloor(= -(k-1)×宽,再往下就是右边缘之外的空白)
  for (let i = 0; i < 8; i++) await wheelX(-120)
  await sleep(200)
  const c2c = await chat()
  const floor = -(1.5 - 1) * C.w
  console.log(`      \x1b[2m反方向推到底:pan=${c2c.pan}(理论下界 ${floor.toFixed(0)})\x1b[0m`)
  ok(c2c.pan >= floor - 2, `pan=${c2c.pan} 没有越过下界 ${floor.toFixed(0)}`)
  ok(c2c.pan < c2b.pan - 60, '两个方向都真的能滑(不是一边死的)')
  await shot(page, 'gesture-chat-zoomed')
  // 再轻点还原
  await moveTo(C.x, C.y)
  await sendDoubleTap()
  await sleep(400)
  const c3 = await chat()
  eq(c3.scale, 1, '再轻点回到原大')
  eq(c3.transform, '', '原大时把内联 transform 抹掉(不留恒等 transform)')
  eq(c3.zoomAttr, null, 'data-zoom 也摘掉')
})

await check('T7', '★ 横扫只在预览上生效,在对话上一个字都不做', async () => {
  // 对话上横扫 —— 回显必须一直是空的(既不跳,也不哑火提示)
  await clearEcho()
  await moveTo(C.x, C.y)
  await emitSwipe('left')
  await emitSwipe('right')
  await sleep(300)
  eq((await chat()).echo, '', '对话上横扫:回显一个字都没有')
  // 预览上横扫 —— 跳转环要么真的走一步、要么回显"走到头了"那句;总之**有反应**
  await clearEcho()
  await moveTo(P.x, P.y)
  await emitSwipe('right') // 右扫 = 后退(shared/gestures.ts 的 navOfSwipe)
  await sleep(300)
  const e1 = (await prev()).echo
  console.log(`      \x1b[2m预览上右扫之后的回显:「${e1}」\x1b[0m`)
  ok(e1.length > 0, '预览上横扫有反应(走了一步或回显走到头了)')
})

await check('T8', '轻点回显那一句(缩放生效了要说一声)', async () => {
  if ((await prev()).scale !== 1) await tapPreview()
  await clearEcho()
  const s = await tapPreview()
  eq(s.scale, 1.5, '放大了')
  ok(/预览.*150%/.test(s.echo), `回显「${s.echo}」`)
  const s2 = await tapPreview()
  ok(/预览.*原大/.test(s2.echo), `还原时的回显「${s2.echo}」`)
})

// ── 2026-09-10 那三条 ───────────────────────────────────────────────────────
// 用户报的:① 预览里左右扫没反应;② 轻点的倍率定死在 150%,想要浏览器那种按需缩放;
// ③ 预览铺满(会话隐藏)之后轻点时灵时不灵。

/** 横向 wheel —— 这才是 Magic Mouse / 触控板横扫真正走的那条路(见 swipe-wheel.ts)。 */
const hWheel = (x, y, deltaX) =>
  cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY: 0, modifiers: 0 })

/** 一块元素(选择器 + 序号)的中心与宽度。 */
const rectOf = (sel, i = 0) =>
  api(
    page,
    (a) => {
      const el = document.querySelectorAll(a.sel)[a.i]
      if (!el) return null
      const r = el.getBoundingClientRect()
      return {
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        w: Math.round(r.width),
        left: Math.round(r.left)
      }
    },
    { sel, i }
  )

await check('T9', '★ 按需缩放:窄块比宽块放得多(不再定死 150%)', async () => {
  if ((await prev()).scale !== 1) await tapPreview()
  eq((await prev()).scale, 1, '先回到原大')
  const view = await centerOf('.editor__mdview')
  const cell = await rectOf('.mdview-zoom td')
  const para = await rectOf('.mdview-zoom p')
  ok(cell && cell.w > 0, `表格单元量到了(${cell?.w}px)`)
  ok(para && para.w > 0, `正文段落量到了(${para?.w}px)`)
  console.log(`      \x1b[2m可视区 ${view.w}px · 单元格 ${cell.w}px · 段落 ${para.w}px\x1b[0m`)

  const onCell = await tapPreview(cell.x, cell.y)
  await tapPreview() // 还原
  const onPara = await tapPreview(para.x, para.y)
  console.log(`      \x1b[2m点单元格 → ${onCell.scale}x · 点段落 → ${onPara.scale}x\x1b[0m`)
  ok(onCell.scale > onPara.scale, `窄块 ${onCell.scale}x > 宽块 ${onPara.scale}x —— 这就是"按需"`)
  ok(onCell.scale > 1.5, `窄块比原来那个定档 1.5 大(${onCell.scale}x)`)
  ok(onCell.scale <= 4.0001, `不超过上限 SMART_MAX=4(${onCell.scale}x)`)
  await tapPreview() // 收拾干净
})

await check('T10', '★ 按需缩放会把那一块横向居中', async () => {
  if ((await prev()).scale !== 1) await tapPreview()
  const cell = await rectOf('.mdview-zoom td', 1) // 第二格:它不在最左边,居中才看得出位移
  const view = await centerOf('.editor__mdview')
  const viewLeft = await api(page, () => Math.round(document.querySelector('.editor__mdview').getBoundingClientRect().left))
  await tapPreview(cell.x, cell.y)
  const after = await rectOf('.mdview-zoom td', 1)
  const s = await prev()
  const gapL = after.left - viewLeft
  const gapR = viewLeft + view.w - (after.left + after.w)
  console.log(`      \x1b[2m缩放后那一格:左余白 ${gapL}px · 右余白 ${gapR}px(可视区 ${view.w}px,格宽 ${after.w}px)\x1b[0m`)
  console.log(`      \x1b[2m横向滚动量 ${s.scrollLeft}px / 上界 ${s.canScrollX}px(顶到上界就居不了中,同 T2 的 drift)\x1b[0m`)
  // 两侧余白该一样宽 —— **除非滚动量被夹住了**。夹住的判据是"已经顶到某一端":
  // 需要卷 122px 而上界只有 94px 时,差的那 28px 就是屏幕上看得见的偏移(和 T2 一个道理)。
  const clamped = s.scrollLeft <= 1 || s.scrollLeft >= s.canScrollX - 1
  ok(
    Math.abs(gapL - gapR) <= 6 || clamped,
    `两侧余白差 ${Math.abs(gapL - gapR)}px(滚动量 ${s.scrollLeft}/${s.canScrollX},夹住了吗:${clamped})`
  )
  await tapPreview()
})

await check('T11', '★ 横扫走 wheel 那条路(NSEventTypeSwipe 在 Magic Mouse 上压根不来)', async () => {
  if ((await prev()).scale !== 1) await tapPreview()
  const s0 = await prev()
  eq(s0.canScrollX, 0, '原大时横向没有可滚的余量(边界闸因此放行)')

  await clearEcho()
  await moveTo(P.x, P.y)
  await hWheel(P.x, P.y, -300) // deltaX 为负 = 手指往右划 = 后退(单条就过 SWIPE_PX=240)
  await sleep(300)
  const back = (await prev()).echo
  console.log(`      \x1b[2m右划(deltaX<0)之后的回显:「${back}」\x1b[0m`)
  ok(/更早/.test(back), `右划 = 后退(回显「${back}」)`)

  // 反方向。⚠️ 得等过去去重窗口(SWIPE_DEDUP_MS=250),不然这一下会被闸门吃掉。
  //    (T14 专门测"连着扫两下都算",那儿是按真人的节奏一条条发的。)
  await sleep(450)
  await clearEcho()
  await hWheel(P.x, P.y, 300)
  await sleep(300)
  const fwd = (await prev()).echo
  console.log(`      \x1b[2m左划(deltaX>0)之后的回显:「${fwd}」\x1b[0m`)
  ok(/最新/.test(fwd), `左划 = 前进(回显「${fwd}」)`)
})

await check('T12', '★ 横扫的三道闸:纵向为主 / 攒不够 / 横向还能滚', async () => {
  await sleep(450)
  await clearEcho()
  await moveTo(P.x, P.y)
  // ① 纵向为主
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: P.x, y: P.y, deltaX: -200, deltaY: -600, modifiers: 0 })
  await sleep(250)
  eq((await prev()).echo, '', '纵向为主的那一下不算横扫')
  // ② 攒不够(单条 120px < SWIPE_PX=240,而且隔开发,不让它累积)。120 是刻意挑的:旧阈值 90 下它会翻页。
  await hWheel(P.x, P.y, -120)
  await sleep(250)
  eq((await prev()).echo, '', '120px 攒不够,不算横扫')
  // ③ 横向还能滚 —— 放大之后横向真的有余量,那时横扫要的是滚动
  const z = await tapPreview()
  ok(z.canScrollX > 20, `放大后横向可滚 ${z.canScrollX}px`)
  await api(page, () => {
    // 滚到中间:两头都还能滚 ⇒ 两个方向都该被边界闸挡掉
    const sc = document.querySelector('.editor__mdview')
    sc.scrollLeft = Math.round((sc.scrollWidth - sc.clientWidth) / 2)
  })
  await sleep(450)
  await clearEcho()
  await hWheel(P.x, P.y, -300)
  await sleep(250)
  eq((await prev()).echo, '', '横向还能往左滚 ⇒ 右划不翻页(该滚动)')
  await sleep(450)
  await clearEcho()
  await hWheel(P.x, P.y, 300)
  await sleep(250)
  eq((await prev()).echo, '', '横向还能往右滚 ⇒ 左划不翻页')
  await tapPreview() // 收拾:回到原大
})

await check('T13', '★ 预览铺满(会话隐藏)之后,轻点缩放的仍然是预览', async () => {
  if ((await prev()).scale !== 1) await tapPreview()
  await page.locator('.tabbar__max').first().click()
  await sleep(400)
  const maxed = await api(page, () => !!document.querySelector('.pane--preview.is-max'))
  ok(maxed, '预览真的铺满了(.pane--preview.is-max)')
  // 铺满时对话面板**照样占着满尺寸矩形**(absolute 盖上去,不是 display:none)——
  // 于是两块容器同时命中,而改之前谁赢取决于**登记顺序**。整段账在 gesture-zoom.ts 的
  // pickTapZoom 注释里。
  const P2 = await centerOf('.editor__mdzoom')
  const c0 = await chat()
  const s = await tapPreview(P2.x, P2.y)
  const c1 = await chat()
  console.log(`      \x1b[2m铺满后轻点:预览 ${s.scale}x · 对话 ${c1.scale}x(轻点前 ${c0.scale}x)\x1b[0m`)
  ok(s.scale > 1.01, `预览放大了(${s.scale}x)`)
  eq(c1.scale, 1, '对话一动没动(改之前缩放的是被盖住的对话,屏幕上什么都不动)')
  await tapPreview(P2.x, P2.y)
  await page.locator('.tabbar__max').first().click()
  await sleep(300)
})

await check('T14', '★ 一扫一步:惯性尾巴还在流的时候,第二下横扫照样出一步', async () => {
  // 用户 2026-09-10:「目前左右扫只能触发一次,我希望的是左扫等价于前进按钮,右扫等价于
  // 后退按钮」。根因是 macOS 的**惯性滚动**:手指抬起后 wheel 还会连着发一秒多,而原来那版
  // 要"相邻两条间隔超过 180ms"才肯重新上膛 —— 第二下永远落在尾巴里被吞掉。
  //
  // ⓘ 判据用**控制台那一行**(`fireSwipeNav` 里那句常开 glog)数触发次数,不用回显 ——
  //   两次同方向横扫写的是同一句话("没有更早的位置了"),回显区分不出一次和两次。
  if ((await prev()).scale !== 1) await tapPreview()
  const fires = []
  const dedups = []
  const onMsg = (m) => {
    const t = m.text()
    if (/swipe (back|forward) → 跳转环/.test(t)) fires.push(t)
    if (/被去重闸挡掉/.test(t)) dedups.push(t)
  }
  page.on('console', onMsg)
  try {
    await sleep(400)
    await clearEcho()
    await moveTo(P.x, P.y)
    /**
     * 一串**连着发**的横向 wheel。回相邻两条的最大间隔 —— 它必须小于 `SWIPE_IDLE_MS`(180),
     * 否则这一串在识别器眼里就断成了几串,那时测的不再是"尾巴里能不能扫第二下"。
     *
     * ⚠️ 40ms 一条不是"慢一点保险",是**必须**:两次触发之间还隔着 `SWIPE_DEDUP_MS`
     *    (250ms)那道闸。CDP 全速发(~3ms 一条)的话第二步会被去重闸吃掉 —— 而那是对的
     *    (真人两下之间有三四百毫秒),探针得按真人的节奏来。
     */
    const stream = async (deltas) => {
      let max = 0
      let last = null
      for (const d of deltas) {
        await hWheel(P.x, P.y, d)
        const t = Date.now()
        if (last !== null) max = Math.max(max, t - last)
        last = t
        await sleep(40)
      }
      return max
    }
    // 一划(6×60px,第 4 条攒够 SWIPE_PX=240)+ 惯性尾巴(单调衰减到 1px 以下)+ 又一划。
    const tail = [-28, -19.6, -13.8, -9.6, -6.8, -4.8, -3.2, -2.4, -1.6, -1.2, -0.8]
    const gap = await stream([...Array(6).fill(-60), ...tail, ...Array(6).fill(-60)])
    await sleep(300)
    console.log(`      \x1b[2m相邻两条 wheel 最大间隔 ${gap}ms(必须 < 180 才算"连着")· 触发 ${fires.length} 次 · 被去重 ${dedups.length} 次\x1b[0m`)
    ok(gap < 180, `这一串确实是连着的(最大间隔 ${gap}ms)`)
    eq(fires.length, 2, '两划各出一步 —— 尾巴既没吞掉第二下,自己也没多冒一步')
    // 反向那一下不用等尾巴耗完(swipe-wheel.ts 的 ⓑ):方向反了就当场重新上膛。
    await sleep(300)
    fires.length = 0
    const gap2 = await stream([...Array(6).fill(-60), -28, -19.6, ...Array(6).fill(60)])
    await sleep(300)
    console.log(`      \x1b[2m反向那一串:触发 ${fires.length} 次 → ${fires.map((t) => (/forward/.test(t) ? '前进' : '后退')).join(' · ')}\x1b[0m`)
    ok(gap2 < 180, `第二串也是连着的(最大间隔 ${gap2}ms)`)
    eq(fires.length, 2, '后退一步、前进一步(尾巴才发了两条,靠的是"方向反了就上膛")')
    ok(/back/.test(fires[0]) && /forward/.test(fires[1]), '方向也对得上(先后退再前进)')
  } finally {
    page.off('console', onMsg)
  }
})

/** 图片那块面板的缩放状态。和 `prev()` 同一套判据,只是 host 换成 `.editor__imgview`。 */
const imgv = () =>
  api(page, () => {
    const host = document.querySelector('.editor__imgview')
    if (!host) return { err: 'no-host' }
    const layer = host.hasAttribute('data-zoom-layer') ? host : host.querySelector('[data-zoom-layer]')
    if (!layer) return { err: 'no-layer' } // 少标 data-zoom-layer:缩放一个字都写不进 DOM
    const tf = layer.style.transform || ''
    const r = layer.getBoundingClientRect()
    const hr = host.getBoundingClientRect()
    return {
      transform: tf,
      scale: Number(/scale\(([\d.]+)\)/.exec(tf)?.[1] ?? 1),
      // 这块面板"是谁在滚" —— 图片那层的 overflow 若是 hidden,不动点补偿会写进一个不滚动的
      // 元素里被静静丢掉(表现:放大了但视野不跟光标)。
      overflow: getComputedStyle(host).overflowY,
      canScrollX: host.scrollWidth - host.clientWidth,
      imgW: Math.round(r.width),
      viewW: Math.round(hr.width),
      echo: document.querySelector('.echobar__note')?.textContent ?? ''
    }
  })

await check('T15', '★ 图片预览:轻点一下也要放大(用户 2026-09-10:「对于图片 double tap 并没有效果」)', async () => {
  await page.locator('.editor[data-project="pG"] .ftree__row', { hasText: 'wide.png' }).first().click()
  await page.waitForSelector('.editor__imgview img', { timeout: 15_000 })
  await sleep(500) // 等图片解码 + 排版定下来(rect 是命中判定的输入)
  const s0 = await imgv()
  console.log(`      \x1b[2m图片那块:${s0.err ?? `图宽 ${s0.imgW}px / 可视区 ${s0.viewW}px · overflow-y=${s0.overflow} · transform=「${s0.transform}」\x1b[0m`}`)
  ok(!s0.err, `图片那层能找到(${s0.err ?? 'ok'})`)
  eq(s0.scale, 1, '一开始是原大')

  const PI = await centerOf('.editor__imgview img')
  await moveTo(PI.x, PI.y)
  await clearEcho()
  await sendDoubleTap()
  await sleep(500)
  const s1 = await imgv()
  console.log(`      \x1b[2m轻点之后:${s1.scale}x(transform「${s1.transform}」)· 回显「${s1.echo}」\x1b[0m`)
  ok(s1.scale > 1.01, `图片放大了(${s1.scale}x)`)
  // 再轻点还原 —— 和 md 那块同一条来回(T1)。
  await sendDoubleTap()
  await sleep(500)
  eq((await imgv()).scale, 1, '再轻点回到原大')
})

// ─────────────────────────────────────────────────────────────────────────────
// T16 / T17 —— 横扫在**另外两档预览**上(2026-10-04)
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户报的原话:「右侧页面的前进后退鼠标操作时只有在 md 文档中有效果,在 json 和 html 中无效」。
// 两档各有一个**独立的**根因,而且都长成"按了一点反应都没有":
//   · json(纯代码档,画的是 Monaco)—— Monaco 的 `scrollbar.alwaysConsumeMouseWheel` 默认
//     为 true,它在自己那层 `preventDefault + stopPropagation`,**每一条** wheel 都到不了
//     冒泡阶段。10-01 那次补的监听挂在冒泡阶段 ⇒ 一条都收不到。改挂捕获阶段。
//   · html —— 预览是个跨源 iframe,事件在**它自己的文档**里起灭,根本不冒泡到父窗口。
//     改成由注进去的那座桥把原始增量 postMessage 上来,识别仍在父侧跑(shared/preview-bridge.ts
//     的 BridgeWheel)。
//
// 判据同 T14:**控制台那一行**(`fireSwipeNav` 里那句常开 glog)。不用回显 —— 环里有没有
// 东西会改变回显的措辞,而这两条要钉的是"这一划到底有没有变成一步",跟环的内容无关。
const swipeFires = async (label, prep, sel) => {
  await prep()
  const P3 = await centerOf(sel)
  ok(P3 && P3.w > 0, `${label}:那块面板量到了(${P3?.w}px 宽)`)
  const fires = []
  const onMsg = (m) => {
    if (/swipe (back|forward) → 跳转环/.test(m.text())) fires.push(m.text())
  }
  page.on('console', onMsg)
  try {
    await sleep(400)
    await clearEcho()
    await moveTo(P3.x, P3.y)
    // 同 T14 的节奏:40ms 一条(< SWIPE_IDLE_MS=180 才算"连着的一串"),6 条 ×60px 在第 4 条
    // 上攒够 SWIPE_PX=240。
    for (let i = 0; i < 6; i++) {
      await hWheel(P3.x, P3.y, -60)
      await sleep(40)
    }
    await sleep(300)
    console.log(`      \x1b[2m${label}:触发 ${fires.length} 次${fires.length ? ` → ${fires[0]}` : ''}\x1b[0m`)
    return fires
  } finally {
    page.off('console', onMsg)
  }
}

await check('T16', '★ json(纯代码档):横扫要穿得过 Monaco 那层 stopPropagation', async () => {
  const fires = await swipeFires(
    'json',
    async () => {
      await page.locator('.editor[data-project="pG"] .ftree__row', { hasText: 'data.json' }).first().click()
      await page.waitForSelector('.editor .monaco-editor', { timeout: 15_000 })
      await sleep(600) // 等 Monaco 把布局摆好(rect 是命中判定的输入)
    },
    '.editor .monaco-editor'
  )
  eq(fires.length, 1, '这一划变成了一步(改之前是 0 —— Monaco 把每一条 wheel 都吃了)')
  ok(/back/.test(fires[0] ?? ''), '方向对得上:右划 = 后退')
})

await check('T17', '★ html 预览:事件在 iframe 自己的文档里,得靠那座桥送出来', async () => {
  const fires = await swipeFires(
    'html',
    async () => {
      await page.locator('.editor[data-project="pG"] .ftree__row', { hasText: 'page.html' }).first().click()
      await page.waitForSelector('iframe.editor__htmlview', { timeout: 15_000 })
      await sleep(900) // 等 iframe 真的加载完 —— 桥是注在它的 <head> 里的
    },
    'iframe.editor__htmlview'
  )
  eq(fires.length, 1, '这一划变成了一步(改之前是 0 —— 事件跨不过 iframe 那道墙)')
  ok(/back/.test(fires[0] ?? ''), '方向对得上:右划 = 后退')
})

await shot(page, 'gesture-preview-final')
report()
// ⚠️ 不关这一路,进程不退(playwright 那条 ws 连着 Electron)—— 第一版就是这么"卡"了 200 秒,
//    而 report() 早就打完了。别把它省掉。
await M.app.close()
