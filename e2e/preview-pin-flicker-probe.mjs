// 常驻预览标签 · 切会话时那块原生视图不许「藏一下再显出来」(2026-10-09 用户报的「闪一下」)。
//
// 为什么非要真跑 —— 这条 bug 的全部现场都在**跨进程的两拍**里,渲染层单测看不见:
// `preview.sync` 是 `ipcRenderer.send`(单向、异步),渲染层那个 bounds effect 的依赖里有
// `activeId`(会话标签)。预览标签一旦钉成常驻(per-project),切会话时 `activeSiteId` /
// `previewVisible` 一个字都不变,变的只有 `activeId` ⇒ React 先跑清理再跑本体,于是**同一次
// 提交里连发两条**:`sync(null,…,false)`(全藏)紧跟着 `sync(id,rect,true)`(显出来)。
// 主进程分两拍处理,中间夹着至少一个合成帧 —— 那块 WebContentsView 真的消失再出现。
// 秘书那块原生 view 上的同款 bug 在 App.tsx 4970 那段里已经写过一次。
//
// 判据不能是截图(一帧的事,采样必漏),所以这条探针**在主进程里把每块原生 view 的
// `setVisible` 包起来记账**:切会话这一下,预览那块收到的布尔值序列里**不许出现 false**。
// 顺带钉住反面 —— 该藏的时候(切到「代码」档 / 收起右面板)仍然藏得住,否则"不闪"就成了
// "永远摘不掉",那是比闪更坏的回归(原生视图会盖在整块界面上)。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/preview-pin-flicker-probe.mjs

import { mkdirSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { check, eq, group, launchApp, ok, openPreviewTab, pushAgentEvent, report, sleep, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('常驻预览 · 切会话不闪')

const P = projects()
const PAGE = join(P.dirA, 'first.html')
mkdirSync(dirname(PAGE), { recursive: true })
writeFileSync(PAGE, '<h1>first</h1>')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] },
        { id: 't2', title: '对话2', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})
const { page, app } = M
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')

const chatTab = (title) => page.locator('.pane--chat .tabbar .tab', { hasText: title })
const previewSiteTabs = () => page.locator('.pane--preview .tabbar .tab[title^="预览"]')
const codeTab = () => page.locator('.pane--preview .tab--code')

// ── 建一个 site 标签,并让它真的载入一个页面 ──────────────────────────────────
// `PreviewManager.setVisible` 在 `currentUrl === null` 时恒按 false 处理(不显空白矩形),
// 所以没载入过东西的标签上这条 bug 根本不成立——必须有真内容。
await openPreviewTab(page)
const rtId = await previewSiteTabs().first().getAttribute('data-flip')
ok(typeof rtId === 'string' && rtId.length > 0, `拿到 site 标签 id:${rtId}`)
const rtSel = `.pane--preview .tabbar .tab[data-flip="${rtId}"]`

await pushAgentEvent(app, {
  kind: 'tool',
  runId: 't1',
  toolUseId: 'tu1',
  tool: 'Write',
  status: 'start',
  label: '写文件…',
  change: { filePath: PAGE, created: true, hunks: [{ oldText: '', newText: '<h1>first</h1>' }] }
})
await pushAgentEvent(app, { kind: 'result', runId: 't1', ok: true, summary: '' })
await page.waitForSelector('.preview-site__name[title]', { timeout: 10_000 })
await sleep(400)

// ── 把它钉成常驻(拖过标签条上的分隔线,手势细节见 right-pin-probe.mjs)────────────
async function dragStart(sel) {
  await page.evaluate((s) => {
    const el = document.querySelector(s)
    if (!el) throw new Error('找不到拖拽源:' + s)
    const dt = new DataTransfer()
    window.__pinDt = dt
    el.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
  }, sel)
}
async function dragDrop(targetSel, after, srcSel) {
  await page.waitForSelector(targetSel, { timeout: 5_000 })
  await page.evaluate(
    ([sel, isAfter]) => {
      const dt = window.__pinDt
      const dst = document.querySelector(sel)
      if (!dst) throw new Error('找不到落点:' + sel)
      const r = dst.getBoundingClientRect()
      const over = new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: isAfter ? r.left + r.width * 0.8 : r.left + r.width * 0.2,
        clientY: r.top + r.height / 2
      })
      dst.dispatchEvent(over)
      if (!over.defaultPrevented) throw new Error('dragover 没有 preventDefault ⇒ 浏览器判定"这里不收"')
      dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
    },
    [targetSel, after]
  )
  await page.evaluate((s) => {
    document
      .querySelector(s)
      ?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: window.__pinDt }))
  }, srcSel)
}

await dragStart(rtSel)
await dragDrop('.pane--preview .tabbar__pin-sep-wrap', false, rtSel)
await sleep(300)

// ── 主进程记账:把每块原生 view 的 setVisible 包起来 ─────────────────────────────
// 挂的是**实例自有属性**(影子掉原型上那个),`PreviewManager.setVisible` 里的
// `this.view.setVisible(on)` 因此一定走到这层包装。只记布尔值,真调用照常转发下去。
const armVisibleLog = () =>
  app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    globalThis.__visLog = []
    for (const c of w.contentView.children) {
      if (!c.webContents || typeof c.setVisible !== 'function') continue
      if (c.__visWrapped) continue
      const url = c.webContents.getURL()
      const orig = c.setVisible.bind(c)
      c.__visWrapped = true
      c.setVisible = (v) => {
        globalThis.__visLog.push({ url, v })
        return orig(v)
      }
    }
    return w.contentView.children.filter((c) => c.webContents).map((c) => c.webContents.getURL())
  })

const readLog = (urlPart) =>
  app.evaluate(({ BrowserWindow }, part) => {
    const w = BrowserWindow.getAllWindows()[0]
    const view = w.contentView.children.find((c) => c.webContents && c.webContents.getURL().includes(part))
    return {
      log: (globalThis.__visLog ?? []).filter((e) => e.url.includes(part)).map((e) => e.v),
      visible: view ? view.getVisible() : null,
      bounds: view ? view.getBounds() : null
    }
  }, urlPart)

const clearLog = () =>
  app.evaluate(() => {
    globalThis.__visLog = []
  })

const urls = await armVisibleLog()
ok(
  urls.some((u) => u.includes('first.html')),
  `主进程里找得到预览那块 view:${JSON.stringify(urls)}`
)

let base
await check('FL0', '基线:常驻的预览视图此刻是显示着的、有面积', async () => {
  base = await readLog('first.html')
  ok(base.visible === true, `预览 view 不可见:${JSON.stringify(base)}`)
  ok(base.bounds.width > 0 && base.bounds.height > 0, `预览 view 没有面积:${JSON.stringify(base.bounds)}`)
})

await check('FL1', '★ 切到对话2(常驻标签不属于任何会话)—— 预览那块原生视图一次都没被藏起来', async () => {
  await clearLog()
  await chatTab('对话2').click()
  await sleep(600)
  const r = await readLog('first.html')
  ok(
    !r.log.includes(false),
    `切会话时发给原生视图的可见性序列是 ${JSON.stringify(r.log)} —— 里头那个 false 就是用户看见的"闪一下"`
  )
  ok(r.visible === true, `切完之后预览该还显示着:${JSON.stringify(r)}`)
  eq(r.bounds.width, base.bounds.width, '切会话不该改预览宽度')
})

await check('FL2', '★ 切回对话1 —— 同样一次都不藏', async () => {
  await clearLog()
  await chatTab('对话1').click()
  await sleep(600)
  const r = await readLog('first.html')
  ok(!r.log.includes(false), `回切时的可见性序列是 ${JSON.stringify(r.log)}`)
  ok(r.visible === true, `切完之后预览该还显示着:${JSON.stringify(r)}`)
})

// ── 反面:该藏的时候还得藏得住 ────────────────────────────────────────────────
// 「不闪」的实现是把"藏"从 effect 的清理函数里摘掉、只留给早退分支。要是早退分支漏了,
// 表现就是一块摘不掉的原生矩形盖在界面上 —— 比闪一下坏得多,所以下面两条必须同时绿。
await check('FL3', '切到「代码」档 ⇒ 预览视图真的藏起来(不是"永远不藏")', async () => {
  await clearLog()
  await codeTab().click()
  await sleep(500)
  const r = await readLog('first.html')
  ok(r.visible === false, `切到代码档之后预览 view 还显示着:${JSON.stringify(r)}`)
})

await check('FL4', '收起整块右面板 ⇒ 预览视图也藏着(回到预览档再收起)', async () => {
  await page.locator(`.pane--preview .tabbar .tab[data-flip="${rtId}"]`).click()
  await page.waitForSelector('.preview-site__toolbar', { timeout: 5_000 })
  await sleep(300)
  const shown = await readLog('first.html')
  ok(shown.visible === true, `先回到预览档,它该显出来:${JSON.stringify(shown)}`)

  await clearLog()
  await clickPanelToggle(page, '收起预览')
  await sleep(500)
  const r = await readLog('first.html')
  ok(r.visible === false, `右面板收起来了,预览 view 还显示着:${JSON.stringify(r)}`)
})

report()
await app.close()
