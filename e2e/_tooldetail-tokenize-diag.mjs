// 诊断(不是守卫):工具详情弹窗里 Monaco diff 的语法着色要多久才到。
//
// `node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/_tooldetail-tokenize-diag.mjs`
//
// 三张 Python Write 卡 A/B/C。顺序:开 A → 关 → 再开 A → 关 → 开 B → 关 → 开 C。
// 每 50ms 采一次右侧(modified)编辑器可见行里出现了几种 mtk 颜色类:只有 1 种 = 没着色。

import { launchApp, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const pySrc = (tag) =>
  Array.from({ length: 120 }, (_, i) =>
    i % 6 === 0
      ? `# ${tag} comment line ${i}`
      : i % 6 === 1
        ? `def fn_${tag}_${i}(x, y=None):`
        : i % 6 === 2
          ? `    if x is not None and y:`
          : i % 6 === 3
            ? `        return "${tag}-%d" % (x + ${i})`
            : i % 6 === 4
              ? `    for k in range(${i}): pass`
              : ''
  ).join('\n')

let n = 1
const user = (text) => ({ id: n++, kind: 'user', text, rewindUuid: `td-uuid-${n}` })
const say = (text) => ({ id: n++, kind: 'assistant', text })
const write = (filePath, text) => ({
  id: n,
  kind: 'tool',
  toolUseId: `td-tu-${n++}`,
  label: 'Write',
  tool: 'Write',
  done: true,
  change: { filePath, created: true, hunks: [{ oldText: '', newText: text }] }
})
const LOG = [
  user('写三个文件'),
  write('/proj/a.py', pySrc('a')),
  write('/proj/b.py', pySrc('b')),
  write('/proj/c.py', pySrc('c')),
  say('写好了。')
]

const noThrottle = process.env.TD_THROTTLE !== '1'
const tdTab = { id: 'td', title: 'td', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log: LOG }
let state = {
  version: 1,
  tabs: [tdTab],
  activeTabId: 'td',
  ...(process.env.TD_SKIN ? { skinId: process.env.TD_SKIN } : {}),
  ...(process.env.TD_THEME ? { theme: process.env.TD_THEME } : process.env.TD_SKIN ? { theme: 'dark' } : {})
}
// TD_STATE=<selena-state.json 的拷贝>:拿真实用户状态复现。TD_STATE_PART=full|prefs|tabs 二分
if (process.env.TD_STATE) {
  const fs = await import('node:fs')
  const real = JSON.parse(fs.readFileSync(process.env.TD_STATE, 'utf8'))
  const part = process.env.TD_STATE_PART || 'full'
  const { tabs: realTabs, activeTabId: _a, ...prefs } = real
  state =
    part === 'prefs'
      ? { ...prefs, tabs: [tdTab], activeTabId: 'td' }
      : part === 'tabs'
        ? { ...state, tabs: [...realTabs, tdTab] }
        : { ...prefs, tabs: [...realTabs, tdTab], activeTabId: 'td' }
  console.log(`TD_STATE part=${part} tabs=${state.tabs.length} prefs=${Object.keys(state).filter((k) => k !== 'tabs').join(',')}`)
}
const L = await launchApp({ noThrottle, seed: { ...defaultSeed(), 'selena-state.json': state } })
if (process.env.TD_FOCUS)
  await L.app.evaluate(({ BrowserWindow, app }) => {
    const w = BrowserWindow.getAllWindows()[0]
    w?.show()
    app.focus({ steal: true })
    w?.focus()
  })
const { page } = L
await page.waitForSelector('.chat__body .msg--user', { timeout: 15_000 })
await sleep(1500)

const sample = () =>
  page.evaluate(() => {
    const host = document.querySelector('.tooldetail .editor__diff-host')
    if (window.__tdDiffTheme === undefined) window.__tdDiffTheme = document.documentElement.dataset.diffTheme
    const mod = document.querySelector('.tooldetail .editor.modified')
    const spans = mod ? [...mod.querySelectorAll('.view-line span span')] : []
    const cls = new Set(spans.map((s) => s.className).filter((c) => /mtk/.test(c)))
    return {
      opacity: host ? getComputedStyle(host).opacity : null,
      lines: mod ? mod.querySelectorAll('.view-line').length : 0,
      kinds: cls.size,
      names: [...cls].sort().join(' ')
    }
  })

// 记每个 requestIdleCallback:申请→执行等了多久、执行本身花多久。
// TD_IDLE=now:把它换成 setTimeout 0 + 假 deadline 50ms —— 因果实验:延迟若消失,就是"等空闲"造成的。
await page.evaluate((mode) => {
  window.__tdIdle = []
  const orig = window.requestIdleCallback.bind(window)
  const anims = () =>
    document
      .getAnimations()
      .filter((a) => a.playState === 'running')
      .map((a) => {
        const t = a.effect?.target
        const it = a.effect?.getTiming?.().iterations
        const who = t ? t.tagName.toLowerCase() + (typeof t.className === 'string' && t.className ? '.' + t.className.trim().split(/\s+/).slice(0, 2).join('.') : '') : '?'
        return `${a.animationName || a.transitionProperty || a.constructor.name}@${who}${it === Infinity ? '(∞)' : ''}`
      })
  window.requestIdleCallback = (cb, opts) => {
    const req = performance.now()
    // 对照:background 优先级任务不需要 idle period,主线程一空就跑
    const ent = { req, bg: null, anims: anims() }
    scheduler.postTask(() => (ent.bg = performance.now() - req), { priority: 'background' })
    const wrap = (dl) => {
      const fire = performance.now()
      cb(dl)
      window.__tdIdle.push(Object.assign(ent, { wait: fire - req, run: performance.now() - fire }))
    }
    if (mode === 'now') return setTimeout(() => wrap({ didTimeout: false, timeRemaining: () => 50 }), 0)
    // TD_IDLE=never:不带 timeout 的 rIC 一律不执行 —— 看不靠后台着色时,首屏到底有没有颜色
    // (Monaco 的视口启发式着色走的是 50ms setTimeout,不走 rIC)。
    if (mode === 'never' && !(opts && opts.timeout)) return 0
    return orig(wrap, opts)
  }
}, process.env.TD_IDLE || '')

// Monaco 换主题 = 重写 <style class="monaco-colors">。记下每次改写的时刻。
await page.evaluate(() => {
  window.__tdTheme = []
  const seen = new WeakSet()
  const hook = () => {
    for (const st of document.querySelectorAll('style.monaco-colors')) {
      if (seen.has(st)) continue
      seen.add(st)
      new MutationObserver(() => window.__tdTheme.push(performance.now())).observe(st, { childList: true, characterData: true, subtree: true })
    }
  }
  hook()
  new MutationObserver(hook).observe(document.head, { childList: true })
})

async function openAndWatch(idx, label) {
  // 带真实状态时别的标签也可能挂着工具卡:只找种进去的那条会话里的
  const btns = page.locator('.chat__body', { hasText: '写三个文件' }).locator('.toolbody__more')
  const cnt = await btns.count()
  if (cnt <= idx) throw new Error(`only ${cnt} expand buttons`)
  await btns.nth(idx).scrollIntoViewIfNeeded()
  // TD_WHEEL=<ms>:点之前先在对话上滚两下滚轮,隔 <ms> 再点(复现"刚滚完就点卡片")。
  // 滚轮在浏览器侧会被翻成 GestureScrollBegin/Update/End,调度器据此认为"2s 内还会有手势"。
  if (process.env.TD_WHEEL) {
    const box = await btns.nth(idx).boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y - 40)
    await page.mouse.wheel(0, 30)
    await sleep(30)
    await page.mouse.wheel(0, -30)
    await sleep(Number(process.env.TD_WHEEL))
  }
  const pt0 = await page.evaluate(() => performance.now())
  const t0 = Date.now()
  // 点底边那条而不是罩子中心:diff 卡的罩子不接指针(ClampBody liveRows,行要拿 hover 给评论的 +)。
  await btns.nth(idx).locator('.toolbody__more-label').click()
  const timeline = []
  let firstVisible = null
  let firstColored = null
  let last = ''
  while (Date.now() - t0 < 10000) {
    const s = await sample()
    const t = Date.now() - t0
    const key = `${s.opacity}|${s.lines}|${s.kinds}`
    if (key !== last) timeline.push(`${t}ms op=${s.opacity} lines=${s.lines} kinds=${s.kinds} [${s.names}]`)
    last = key
    if (firstVisible === null && s.opacity === '1' && s.lines > 0) firstVisible = t
    if (firstColored === null && s.kinds >= 5) firstColored = t
    if (firstColored !== null && t - firstColored > 300) break
    await sleep(50)
  }
  const flips = await page.evaluate((p) => window.__tdTheme.filter((x) => x >= p).map((x) => Math.round(x - p)), pt0)
  console.log(`\n[${label}] visible@${firstVisible}ms colored@${firstColored}ms themeRewrites@[${flips}]`)
  for (const l of timeline) console.log('   ', l)
  const pc = await page.evaluate(() => performance.now())
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tooldetail', { state: 'detached', timeout: 5000 }).catch(() => {})
  await sleep(800)
  const cf = await page.evaluate((p) => window.__tdTheme.filter((x) => x >= p).length, pc)
  console.log(`    close: themeRewrites=${cf}`)
  const idl = await page.evaluate((p) => window.__tdIdle.filter((x) => x.req >= p && x.req - p < 3000), pt0)
  const top = idl.sort((a, b) => b.wait - a.wait).slice(0, 3)
  console.log(`    idle callbacks=${idl.length} 最长等待=${top.map((x) => Math.round(x.wait)).join('/')}ms 执行最长=${Math.max(0, ...idl.map((x) => x.run)).toFixed(1)}ms`)
  if (top[0]) console.log(`    最长那次:background 对照 ${top[0].bg == null ? '没跑' : Math.round(top[0].bg) + 'ms'};申请时在跑的动画 ${top[0].anims.length} 个 ${top[0].anims.slice(0, 8).join(', ')}`)
}

// TD_PAUSE_ANIM=1:暂停全部 CSS 动画、关掉过渡(A/B:长 idle 是不是被动画挡住)
if (process.env.TD_PAUSE_ANIM)
  await page.evaluate(() => {
    const s = document.createElement('style')
    s.textContent = '*,*::before,*::after{animation-play-state:paused!important;transition:none!important}'
    document.head.appendChild(s)
  })

// TD_TRACE=<file>:主进程 contentTracing 录调度器 trace(DevTools 面板选不了这些 category)
const tracePath = process.env.TD_TRACE
if (tracePath)
  await L.app.evaluate(async ({ contentTracing }) => {
    await contentTracing.startRecording({
      included_categories: [
        'toplevel',
        'renderer.scheduler',
        'disabled-by-default-renderer.scheduler',
        'cc',
        'disabled-by-default-cc.debug.scheduler',
        'devtools.timeline',
        'blink',
        'viz',
        'gpu'
      ]
    })
  })
console.log(
  'window:',
  await L.app.evaluate(({ BrowserWindow, app }) => {
    const w = BrowserWindow.getAllWindows()[0]
    return JSON.stringify({ visible: w?.isVisible(), focused: w?.isFocused(), electron: process.versions.electron, chrome: process.versions.chrome, gpu: app.getGPUFeatureStatus?.().gpu_compositing })
  })
)

// TD_SPIN=1:页面上挂一个无限旋转的圈(合成器动画,和工具卡上那颗 .spin 同类)。
// TD_TICK=<ms>:每 <ms> 改一次一小段文字(模拟「思考了 N 秒」那种按秒刷新的计数)。
if (process.env.TD_SPIN || process.env.TD_TICK)
  await page.evaluate(({ spin, tick }) => {
    if (spin) {
      const st = document.createElement('style')
      st.textContent = '@keyframes tdspin{to{transform:rotate(360deg)}} .td-spin{position:fixed;left:4px;bottom:4px;width:10px;height:10px;border:2px solid #888;border-top-color:transparent;border-radius:50%;animation:tdspin 1s linear infinite;z-index:99999}'
      document.head.appendChild(st)
      const d = document.createElement('div')
      d.className = 'td-spin'
      document.body.appendChild(d)
    }
    if (tick) {
      const t = document.createElement('div')
      t.style.cssText = 'position:fixed;left:20px;bottom:4px;font-size:10px;z-index:99999'
      document.body.appendChild(t)
      let n = 0
      setInterval(() => (t.textContent = `思考了 ${++n} 秒`), tick)
    }
  }, { spin: !!process.env.TD_SPIN, tick: Number(process.env.TD_TICK || 0) })

// TD_RAF=1:常驻一个每帧都续约、什么也不改的 rAF 循环(和 PointCaret 拿着焦点时那条同形)。
if (process.env.TD_RAF)
  await page.evaluate(() => {
    const tick = () => requestAnimationFrame(tick)
    requestAnimationFrame(tick)
  })
// TD_CLOCK=1:建一条待办并开始计时 —— 标题栏挂出真的计时药丸(每秒走字)
if (process.env.TD_CLOCK) {
  const r = await page.evaluate(async () => {
    const t = await window.api.tasks.add({ title: 'Q4 攻坚' })
    const id = t?.id ?? t?.task?.id
    await window.api.tasks.clockIn(id)
    return id
  })
  await page.waitForSelector('.tasks__pill', { timeout: 5000 }).catch(() => {})
  console.log('计时药丸:', r, await page.evaluate(() => document.querySelector('.tasks__pill')?.textContent ?? '没挂出来'))
  await sleep(1500)
}
// 记录 PointCaret 在不在转:.pointcaret 有没有挂在 body 上
console.log('pointcaret 节点:', await page.evaluate(() => document.querySelectorAll('.pointcaret').length))

// TD_BUSY=<ms>:每 16ms 占住主线程 <ms> 毫秒,模拟对话流式输出时渲染层一直有活干。
const busy = Number(process.env.TD_BUSY || 0)
if (busy)
  await page.evaluate((ms) => {
    const tick = () => {
      const end = performance.now() + ms
      while (performance.now() < end);
    }
    window.__tdBusy = setInterval(tick, 16)
  }, busy)
console.log(
  `noThrottle=${noThrottle} busy=${busy}`,
  await page.evaluate(() => JSON.stringify({ skin: document.documentElement.dataset.skin, theme: document.documentElement.dataset.theme, diffTheme: document.documentElement.dataset.diffTheme, styles: document.querySelectorAll('style.monaco-colors').length }))
)
await openAndWatch(0, 'A 第一次')
await openAndWatch(0, 'A 第二次')
await openAndWatch(1, 'B 第一次')
await openAndWatch(2, 'C 第一次')
await openAndWatch(1, 'B 第二次')
if (tracePath) {
  const out = await L.app.evaluate(async ({ contentTracing }, p) => contentTracing.stopRecording(p), tracePath)
  console.log('trace 写到', out)
}
await L.app.close().catch(() => {})
process.exit(0)
