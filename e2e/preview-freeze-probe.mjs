// 让位冻结帧(方案 C,2026-11-05)—— 标题栏浮层 / 模态盖上来时,原生预览藏起来之前先拍一帧
// 铺进 DOM,浮层底下不再是一片空白。方案对比见 设计文档。
//
// 为什么非真跑:这件事的全部现场在**两个进程之间的先后顺序**上 —— 渲染层的 <img> 什么时候
// 上屏、主进程什么时候 setVisible(false)。顺序反了就是"先空白一下再出图",单测碰不到。
//
// 判据的分辨力:
//   · 像素用**主窗口的 capturePage** 采。它只拍 DOM 那一层,原生 WebContentsView 不在里面
//     (e2e/labs/_webview-dom-spike.mjs 实测过:宿主 capturePage 在原生视图上读到的是底下的
//     DOM)。所以 host 区域采到靶子页那种品红,只可能来自冻结帧那张 <img> —— 改之前那里是
//     面板底色,这条断言在 HEAD 上必红。
//   · 先后顺序:主进程把预览 view 的 setVisible 包起来记时间戳,渲染层用 MutationObserver 记
//     <img> 挂上 + decode 完的时间,两边都是 Date.now()(同一台机器同一个钟)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/preview-freeze-probe.mjs

import { mkdirSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { check, eq, group, launchApp, ok, openPreviewTab, openSettings, pushAgentEvent, report, sleep, until, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('让位冻结帧:浮层开着时预览区不空白')

const P = projects()
const PAGE = join(P.dirA, 'freeze.html')
mkdirSync(dirname(PAGE), { recursive: true })
// 品红满屏:面板底色、浮层、任何一套皮都不会是这个颜色。
const MAGENTA = { r: 200, g: 0, b: 160 }
writeFileSync(
  PAGE,
  `<!doctype html><html style="background:rgb(200,0,160)"><body style="margin:0;background:rgb(200,0,160);color:#fff"><h1>FREEZE</h1></body></html>`
)

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }],
      activeTabId: 't1',
    }
  }
})
const { page, app } = M
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')

await openPreviewTab(page)
await pushAgentEvent(app, {
  kind: 'tool',
  runId: 't1',
  toolUseId: 'tu1',
  tool: 'Write',
  status: 'start',
  label: '写文件…',
  change: { filePath: PAGE, created: true, hunks: [{ oldText: '', newText: 'x' }] }
})
await pushAgentEvent(app, { kind: 'result', runId: 't1', ok: true, summary: '' })
await page.waitForSelector('.preview-site__name[title]', { timeout: 10_000 })
await sleep(800)

// ── 主进程:预览 view 的 setVisible 记账(带时间戳)─────────────────────────────
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  globalThis.__vis = []
  for (const c of w.contentView.children) {
    if (!c.webContents || c.__fzWrapped) continue
    const url = c.webContents.getURL()
    if (!url.includes('freeze.html')) continue
    const orig = c.setVisible.bind(c)
    c.__fzWrapped = true
    c.setVisible = (v) => {
      globalThis.__vis.push({ v, t: Date.now() })
      return orig(v)
    }
  }
})
const viewState = () =>
  app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const v = w.contentView.children.find((c) => c.webContents && c.webContents.getURL().includes('freeze.html'))
    return { visible: v ? v.getVisible() : null, log: globalThis.__vis ?? [] }
  })
const clearVis = () => app.evaluate(() => (globalThis.__vis = []))

// ── 渲染层:冻结帧 <img> 挂上 / 解码完 / 撤掉的时间 ──────────────────────────────
await page.evaluate(() => {
  window.__fz = []
  const seen = new WeakSet()
  new MutationObserver(() => {
    const img = document.querySelector('.preview-site__frozen')
    if (img && !seen.has(img)) {
      seen.add(img)
      window.__fz.push({ e: 'mount', t: Date.now() })
      img.decode().then(
        () => window.__fz.push({ e: 'decoded', t: Date.now(), w: img.naturalWidth }),
        () => window.__fz.push({ e: 'decode-fail', t: Date.now() })
      )
    }
    if (!img && window.__fz.length && window.__fz[window.__fz.length - 1].e !== 'unmount') window.__fz.push({ e: 'unmount', t: Date.now() })
  }).observe(document.body, { childList: true, subtree: true })
})
const fzLog = () => page.evaluate(() => window.__fz)
const clearFz = () => page.evaluate(() => (window.__fz = []))

/** host 里**没被浮层盖住**的一小块,在主窗口 DOM 那一层的平均色。 */
async function hostColor() {
  const host = await page.locator('.preview-site__host').boundingBox()
  // 取 host 左下角那一块:布局浮层贴着右上角展开,够不着这里。
  const rect = { x: Math.round(host.x + 20), y: Math.round(host.y + host.height - 80), width: 60, height: 40 }
  const c = await app.evaluate(async ({ BrowserWindow }, r) => {
    const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage(r)
    const b = img.toBitmap()
    let R = 0, G = 0, B = 0
    for (let i = 0; i < b.length; i += 4) { B += b[i]; G += b[i + 1]; R += b[i + 2] }
    const n = b.length / 4 || 1
    return { r: Math.round(R / n), g: Math.round(G / n), b: Math.round(B / n) }
  }, rect)
  return { c, rect }
}
const near = (a, b, tol = 25) => Math.abs(a.r - b.r) <= tol && Math.abs(a.g - b.g) <= tol && Math.abs(a.b - b.b) <= tol

const btn = page.locator('.titlebar .layoutpick__btn')
const menu = page.locator('.layoutpick__menu')

await check('FZ0', '基线:原生预览显示着,没有冻结帧;DOM 那一层 host 区域不是品红(量具自检)', async () => {
  const s = await viewState()
  ok(s.visible === true, `预览 view 该显示着:${JSON.stringify(s)}`)
  eq(await page.locator('.preview-site__frozen').count(), 0, '冻结帧 <img> 个数')
  const { c } = await hostColor()
  ok(!near(c, MAGENTA), `原生视图不在主窗口 capturePage 里,这里本该是面板底色,读到 ${JSON.stringify(c)} —— 量具没有分辨力`)
})

let t0
await check('FZ1', '★ 开布局浮层 ⇒ 冻结帧铺上、原生视图藏起来,host 区域是页面本身的颜色', async () => {
  await clearVis()
  await clearFz()
  t0 = Date.now()
  await btn.click()
  await menu.waitFor({ timeout: 5_000 })
  await until(async () => (await viewState()).visible === false, { timeout: 3_000, label: '原生视图藏起来' })
  const img = page.locator('.preview-site__frozen')
  eq(await img.count(), 1, '冻结帧 <img> 个数')
  ok((await img.evaluate((el) => el.naturalWidth)) > 0, '冻结帧有像素')
  const { c } = await hostColor()
  ok(near(c, MAGENTA), `host 区域该是靶子页的品红(来自冻结帧),读到 ${JSON.stringify(c)}`)
})

await check('FZ1b', '★ 冻结帧四角是直角(和原生视图一样),不被 host 的圆角 + overflow:hidden 裁掉', async () => {
  // 原生视图钉在 host 的 border-box 上、不受 CSS 裁剪,四角是直角;冻结帧要和它一模一样。
  // 量四个角最外那 2×2 像素:直角 ⇒ 品红;被圆角裁了 ⇒ 露出 host 的边框色 / 外面的底色。
  const h = await page.locator('.preview-site__host').boundingBox()
  const x0 = Math.round(h.x), y0 = Math.round(h.y)
  const x1 = Math.round(h.x + h.width) - 2, y1 = Math.round(h.y + h.height) - 2
  const corners = await app.evaluate(async ({ BrowserWindow }, pts) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    const out = []
    for (const [x, y] of pts) {
      const b = (await wc.capturePage({ x, y, width: 2, height: 2 })).toBitmap()
      let R = 0, G = 0, B = 0
      for (let i = 0; i < b.length; i += 4) { B += b[i]; G += b[i + 1]; R += b[i + 2] }
      const n = b.length / 4 || 1
      out.push({ r: Math.round(R / n), g: Math.round(G / n), b: Math.round(B / n) })
    }
    return out
  }, [[x0, y0], [x1, y0], [x0, y1], [x1, y1]])
  const names = ['左上', '右上', '左下', '右下']
  const bad = corners.map((c, i) => ({ c, n: names[i] })).filter(({ c }) => !near(c, MAGENTA))
  ok(bad.length === 0, `这几个角不是品红(被圆角裁了):${bad.map(({ n, c }) => `${n}=${JSON.stringify(c)}`).join(' ')}`)
})

await check('FZ2', '★ 先后顺序:<img> 解码完在前,原生视图 setVisible(false) 在后(中间不露空白)', async () => {
  const vis = (await viewState()).log
  const fz = await fzLog()
  const hide = vis.find((e) => e.v === false)
  const decoded = fz.find((e) => e.e === 'decoded')
  ok(hide && decoded, `两边都该有记录:vis=${JSON.stringify(vis)} fz=${JSON.stringify(fz)}`)
  ok(decoded.t <= hide.t, `decode ${decoded.t - t0}ms、hide ${hide.t - t0}ms(相对点击)—— hide 跑到了前面`)
  console.log(`      ⓘ 点击 → 冻结帧解码完 ${decoded.t - t0}ms,→ 原生视图藏起 ${hide.t - t0}ms(上限 FREEZE_WAIT_MS=200 之外还有点击本身的开销)`)
})

await check('FZ3', '浮层里点面板开关(浮层不收)⇒ 原生视图不会中途冒出来,冻结帧还在', async () => {
  await clearVis()
  await menu.locator('[aria-label="项目工具条"]').click()
  await sleep(500)
  await menu.locator('[aria-label="项目工具条"]').click()
  await sleep(500)
  const s = await viewState()
  ok(!s.log.some((e) => e.v === true), `浮层开着期间原生视图被显示过:${JSON.stringify(s.log)}`)
  eq(await page.locator('.preview-site__frozen').count(), 1, '冻结帧 <img> 个数')
})

await check('FZ4', '★ 关浮层 ⇒ 原生视图回来,冻结帧随后撤掉', async () => {
  await clearFz()
  await btn.click()
  await menu.waitFor({ state: 'detached', timeout: 5_000 })
  await until(async () => (await viewState()).visible === true, { timeout: 3_000, label: '原生视图回来' })
  await until(async () => (await page.locator('.preview-site__frozen').count()) === 0, { timeout: 2_000, label: '冻结帧撤掉' })
})

await check('FZ5', '模态(设置)同样铺冻结帧;关掉后撤', async () => {
  await openSettings(page)
  await until(async () => (await viewState()).visible === false, { timeout: 3_000, label: '原生视图藏起来' })
  await until(async () => (await page.locator('.preview-site__frozen').count()) === 1, { timeout: 2_000, label: '冻结帧铺上' })
  await page.keyboard.press('Escape')
  await until(async () => (await viewState()).visible === true, { timeout: 3_000, label: '原生视图回来' })
  await until(async () => (await page.locator('.preview-site__frozen').count()) === 0, { timeout: 2_000, label: '冻结帧撤掉' })
})

await check('FZ6', '反面:切到「代码」档再开浮层 ⇒ 不拍(预览区不在屏幕上),原生视图照旧藏着', async () => {
  await page.locator('.pane--preview .tab--code').click()
  await sleep(500)
  ok((await viewState()).visible === false, '代码档下原生视图该藏着')
  await btn.click()
  await menu.waitFor({ timeout: 5_000 })
  await sleep(500)
  eq(await page.locator('.preview-site__frozen').count(), 0, '冻结帧 <img> 个数')
  await btn.click()
  await menu.waitFor({ state: 'detached', timeout: 5_000 })
})

report()
await app.close()
