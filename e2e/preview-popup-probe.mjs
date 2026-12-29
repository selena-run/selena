// 预览里的弹窗 —— 统一路由(2026-12-16,规则表在 src/main/web-surfaces.ts)。
//
// 用户报的是「预览页面不支持弹窗」。根因有两处,这支探针各钉一半:
//   · site 预览(原生 WebContentsView):preview.ts 在视图上挂了 `() => deny`,**覆盖**了
//     index.ts 那个全局处理器 —— 于是 target=_blank / window.open 全部一声不响,连外链都不外送;
//   · html 文件预览(iframe):`sandbox="allow-scripts"` 没给 allow-popups,window.open 回 null。
//
// 判据全部读**主进程的真实状态**(窗口数、视图的 URL / DOM、opener 能不能回消息),不读界面
// 文字 —— "标签出现了"不等于"那块视图里真有那一页"。
//
// 分辨力(2026-12-16 逐项变异、各自重 build 实测):
//   · 视图上放回 `setWindowOpenHandler(() => deny)` + iframe 退回 `sandbox="allow-scripts"` → SP2–SP9、HP1 红
//     (HP2 也红,但那是 SP9 没关掉来源标签留下的现场连带,不算它的分辨力);
//   · 只退 sandbox → 只有 HP1 红(window.open 回 null);
//   · 只把预览桥退回"_blank 一律放行" → 只有 HP2 红(同项目链接变成开窗)。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/preview-popup-probe.mjs
// mac 上要前台跑(SP1 看的是键盘归谁,窗口得真的激活):SELENA_E2E_FOREGROUND=1 node e2e/preview-popup-probe.mjs

import { createServer } from 'node:http'
import { writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, clickPanelToggle, eq, group, has, launchApp, ok, panelOpen, report, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('预览里的弹窗:收养成标签 / 子窗 / 外送')

// ── 夹具:一个本机 http 服务,几页互相开窗的页面 ──────────────────────────────────
const PAGES = {
  '/': `<!doctype html><meta charset="utf-8"><title>ROOT</title>
<body><h1>POPUP-ROOT</h1>
<a id="blank" href="/b" target="_blank">本机 _blank</a>
<a id="ext" href="https://example.invalid/x" target="_blank">外链 _blank</a>
<script>window.__msgs=[];addEventListener('message',function(e){window.__msgs.push(String(e.data))})</script>
</body>`,
  '/b': '<!doctype html><meta charset="utf-8"><title>B</title><body><h1>POPUP-B</h1></body>',
  // 开出来以后往 opener 回一句话 —— 收到了才说明 opener 关系没断(OAuth / 支付弹窗靠的就是它)。
  '/c': `<!doctype html><meta charset="utf-8"><title>C</title><body><h1>POPUP-C</h1>
<script>try{window.opener&&window.opener.postMessage('hi-from-c','*')}catch(e){}</script></body>`,
  '/d': `<!doctype html><meta charset="utf-8"><title>D</title><body><h1>POPUP-D</h1>
<script>try{window.opener&&window.opener.postMessage('hi-from-d','*')}catch(e){}</script></body>`
}
const server = createServer((q, res) => {
  const body = PAGES[q.url.split('?')[0]] ?? 'not found'
  res.writeHead(PAGES[q.url] ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
  res.end(body)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const ORIGIN = `http://127.0.0.1:${server.address().port}`

const P = projects()
// html 文件预览那半边的靶子
writeFileSync(
  join(P.dirA, 'pa.html'),
  `<!doctype html><meta charset="utf-8"><title>PA</title><body><div id="box">HTML-PA</div>
<a id="to-pb" href="pb.html" target="_blank">同项目 _blank</a>
<script>window.__opened=null</script></body>`
)
writeFileSync(join(P.dirA, 'pb.html'), '<!doctype html><meta charset="utf-8"><title>PB</title><body><div id="box">HTML-PB</div></body>')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }],
      activeTabId: 't1'
    }
  }
})
const page = M.page
await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pA'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tabbar .tab--code', { timeout: 10_000 })

const siteTabs = () => page.locator('.pane--preview .tabbar .tab:not(.tab--code):not(.tab--notes):not(.tab__new)')

// 外送那一路:把 shell.openExternal 换成记账(不真的去开系统浏览器)。open-with.ts 每次调用都是
// `shell.openExternal(url)`,换掉这个对象上的方法就截得到。
await M.app.evaluate(({ shell }) => {
  globalThis.__ext = []
  shell.openExternal = async (u) => {
    globalThis.__ext.push(u)
  }
})
const externals = () => M.app.evaluate(() => globalThis.__ext.slice())

/** 主进程里所有活着的 webContents 的 URL。 */
const allUrls = () =>
  M.app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((w) => !w.isDestroyed())
      .map((w) => w.getURL())
  )
/** 在 URL 以 `prefix` 开头的那块 webContents 里跑一段 JS(带用户手势,弹窗才放得出来)。 */
const runIn = (prefix, code) =>
  M.app.evaluate(
    async ({ webContents }, a) => {
      const wc = webContents
        .getAllWebContents()
        .filter((w) => !w.isDestroyed())
        .find((w) => w.getURL() === a.prefix || w.getURL().startsWith(a.prefix + '?') || w.getURL() === a.prefix + '/')
      if (!wc) return { __missing: true }
      return wc.executeJavaScript(a.code, true)
    },
    { prefix, code }
  )
/** 键盘此刻在哪块 webContents 里。 */
const focused = () => M.app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL() ?? '')
/** 主窗口以外的 BrowserWindow(子窗)。 */
const childWindows = () =>
  M.app.evaluate(({ BrowserWindow }) => {
    const all = BrowserWindow.getAllWindows()
    const main = all.find((w) => !w.getParentWindow() && w.webContents.getURL().match(/^(file|http):.*index\.html|^http:\/\/localhost/))
    return all
      .filter((w) => w.getParentWindow())
      .map((w) => ({
        url: w.webContents.getURL(),
        parentIsMain: !!main && w.getParentWindow() === main,
        id: w.id
      }))
  })

await check('SP1', '前置:手打地址把本机页面载进 site 预览', async () => {
  await page.locator('.pane--preview .tab__new').click()
  await page.locator('.preview__url-input').fill(`${ORIGIN}/`)
  await page.locator('.preview__url-input').press('Enter')
  await until(async () => (await allUrls()).some((u) => u === `${ORIGIN}/`), { timeout: 15_000, label: '预览视图载入了 /' })
  eq(await siteTabs().count(), 1, 'site 标签数')
  await until(async () => (await focused()) === `${ORIGIN}/`, { timeout: 5000, label: '地址是亲手打的,键盘跟进网页' })
})

await check('SP2', '★ 本机 <a target=_blank> → 收养成右栏新标签,插在来源右边并切过去,视图里真是那一页', async () => {
  const before = await childWindows()
  await runIn(`${ORIGIN}`, 'document.getElementById("blank").click(); 1')
  await until(async () => (await siteTabs().count()) === 2, { timeout: 10_000, label: '多出一个 site 标签' })
  await until(async () => (await allUrls()).includes(`${ORIGIN}/b`), { timeout: 10_000, label: '有一块 webContents 在 /b' })
  const h1 = await runIn(`${ORIGIN}/b`, 'document.querySelector("h1").textContent')
  eq(h1, 'POPUP-B', '/b 那块视图里的正文')
  eq((await childWindows()).length, before.length, '没有多出子窗(是标签,不是窗)')
  // 新标签是第二个、而且是选中的那个
  const active = await page.locator('.pane--preview .tabbar .tab.is-active:not(.tab--code):not(.tab--notes)').count()
  eq(active, 1, '有一个 site 标签处于选中')
  eq(await siteTabs().nth(1).evaluate((n) => n.classList.contains('is-active')), true, '选中的是新插进来的第二个')
})

await check('SP3', '★ 收养来的那块视图挂在主窗口里、而且显示着(不是一块藏起来的视图)', async () => {
  const vis = await until(
    () =>
      M.app.evaluate(({ BrowserWindow }, url) => {
        for (const w of BrowserWindow.getAllWindows()) {
          for (const v of w.contentView.children) {
            if (v.webContents && v.webContents.getURL() === url) {
              const b = v.getBounds()
              return typeof v.getVisible === 'function' ? (v.getVisible() && b.width > 0 ? { b } : null) : { b, unknown: true }
            }
          }
        }
        return null
      }, `${ORIGIN}/b`),
    { timeout: 10_000, label: '/b 的视图可见且有尺寸' }
  )
  ok(vis.b.width > 100 && vis.b.height > 100, `/b 视图的 bounds ${JSON.stringify(vis.b)}`)
})

await check('SP4', '★ window.open(本机) 收养成标签后 opener 还在(页面能往回 postMessage)', async () => {
  // 先切回第一个标签(来源页),再从它那儿开
  await siteTabs().nth(0).click()
  await runIn(`${ORIGIN}`, 'window.__msgs.length=0; window.open("/c"); 1')
  await until(async () => (await allUrls()).includes(`${ORIGIN}/c`), { timeout: 10_000, label: '有一块 webContents 在 /c' })
  const msgs = await until(async () => {
    const m = await runIn(`${ORIGIN}`, 'window.__msgs.slice()')
    return Array.isArray(m) && m.includes('hi-from-c') ? m : null
  }, { timeout: 10_000, label: '来源页收到 /c 的回话' })
  has(msgs.join(','), 'hi-from-c', 'opener 收到的消息')
  eq(await siteTabs().count(), 3, 'site 标签数')
})

await check('SP5', '★ 写了尺寸的 window.open → 子窗,挂在主窗口下面,opener 能回话', async () => {
  await siteTabs().nth(0).click()
  await runIn(`${ORIGIN}`, 'window.__msgs.length=0; window.open("/d","pay","width=420,height=320"); 1')
  const kids = await until(async () => {
    const k = await childWindows()
    return k.find((w) => w.url === `${ORIGIN}/d`) ? k : null
  }, { timeout: 10_000, label: '出现一扇 /d 的子窗' })
  const d = kids.find((w) => w.url === `${ORIGIN}/d`)
  eq(d.parentIsMain, true, '子窗的 parent 是主窗口(点主窗口时不会把它压到底下)')
  await until(async () => {
    const m = await runIn(`${ORIGIN}`, 'window.__msgs.slice()')
    return Array.isArray(m) && m.includes('hi-from-d')
  }, { timeout: 10_000, label: '来源页收到 /d 的回话' })
  eq(await siteTabs().count(), 3, '标签数不变(是窗,不是标签)')
})

await check('SP6', 'window.open() + document.write → 子窗里是写进去的内容', async () => {
  await runIn(`${ORIGIN}`, 'var w=window.open(); w.document.write("<h1>WRITTEN-BLANK</h1>"); w.document.close(); 1')
  const txt = await until(
    () =>
      M.app.evaluate(async ({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.getParentWindow() || w.webContents.getURL() !== 'about:blank') continue
          const t = await w.webContents.executeJavaScript('document.body ? document.body.innerText : ""')
          if (t.includes('WRITTEN-BLANK')) return t
        }
        return null
      }),
    { timeout: 10_000, label: 'about:blank 子窗里有写进去的字' }
  )
  has(txt, 'WRITTEN-BLANK', '子窗正文')
})

await check('SP7', '★ 外链 <a target=_blank> → 交给系统浏览器,不开窗也不开标签', async () => {
  const winsBefore = (await childWindows()).length
  const tabsBefore = await siteTabs().count()
  await runIn(`${ORIGIN}`, 'document.getElementById("ext").click(); 1')
  await until(async () => (await externals()).length > 0, { timeout: 5_000, label: 'openExternal 被调' })
  eq((await externals())[0], 'https://example.invalid/x', '外送的地址')
  await sleep(300)
  eq((await childWindows()).length, winsBefore, '子窗数不变')
  eq(await siteTabs().count(), tabsBefore, '标签数不变')
})

await check('SP8', '收养来的页面自己 window.close() → 右栏那个标签跟着没了', async () => {
  const before = await siteTabs().count()
  await runIn(`${ORIGIN}/c`, 'window.close(); 1')
  await until(async () => (await siteTabs().count()) === before - 1, { timeout: 10_000, label: '标签少了一个' })
  ok(!(await allUrls()).includes(`${ORIGIN}/c`), '/c 那块 webContents 已经不在了')
})

await check('SP9', '关掉来源标签 → 它开的子窗跟着关;收养来的标签留着', async () => {
  // 来源是第一个标签
  const kidsBefore = (await childWindows()).length
  ok(kidsBefore >= 2, `此刻至少两扇子窗(/d + about:blank),实际 ${kidsBefore}`)
  await siteTabs().nth(0).click()
  await page.locator('.pane--preview .tabbar .tab.is-active:not(.tab--code):not(.tab--notes) .tab__close').click()
  await until(async () => (await childWindows()).length === 0, { timeout: 10_000, label: '子窗都关了' })
  ok((await allUrls()).includes(`${ORIGIN}/b`), '/b(收养来的标签)还活着')
})

// ── html 文件预览(iframe)那半边 ──────────────────────────────────────────────────
const editor = '.editor[data-project="pA"]'
const frame = () => page.frameLocator(`${editor} .editor__htmlview`)

await check('HP0', '前置:在「代码」里点开 pa.html', async () => {
  await page.locator('.pane--preview .tabbar .tab--code').click()
  const row = page.locator(`${editor} .ftree__row`, { hasText: 'pa.html' }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await until(async () => (await frame().locator('#box').textContent().catch(() => '')) === 'HTML-PA', {
    timeout: 20_000,
    label: 'pa.html 在 iframe 里画出来了'
  })
})

// ⚠️ 不用 `window.open('')` + `document.write` 验:iframe 是 null 源 sandbox,开出来的子窗继承
// sandbox 并拿到**另一个**不透明源,opener 往里写会被同源策略挡(SecurityError)—— 普通浏览器
// 里一模一样,不是 bug。改成开同项目的另一份 html,判"子窗里真是那一页"。
await check('HP1', '★ iframe 里 window.open(同项目 html) → 子窗里是那一页(以前 allow-popups 缺席,回 null)', async () => {
  const got = await frame()
    .locator('#box')
    .evaluate(() => (window.open('pb.html', '', 'width=300,height=200') ? 'OK' : 'NULL'))
  eq(got, 'OK', 'window.open 的返回值')
  const kid = await until(
    () =>
      M.app.evaluate(async ({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.getParentWindow()) continue
          const t = await w.webContents.executeJavaScript('document.body ? document.body.innerText : ""').catch(() => '')
          if (t.includes('HTML-PB')) {
            return { url: w.webContents.getURL(), api: await w.webContents.executeJavaScript('typeof window.api') }
          }
        }
        return null
      }),
    { timeout: 10_000, label: 'iframe 开的子窗里画出了 pb.html' }
  )
  has(kid.url, 'pb.html', '子窗地址')
  eq(kid.api, 'undefined', '子窗里拿不到 window.api(没继承主窗口的 preload)')
})

await check('HP2', '★ 同项目 <a target=_blank> → 预览原地换到 pb.html,不开窗', async () => {
  const kidsBefore = (await childWindows()).length
  await frame().locator('#to-pb').click()
  await until(async () => (await frame().locator('#box').textContent().catch(() => '')) === 'HTML-PB', {
    timeout: 10_000,
    label: '预览换成了 pb.html'
  })
  eq((await childWindows()).length, kidsBefore, '子窗数不变')
})

await api(page, () => undefined)
report()
server.close()
await M.app.close()
process.exit(process.exitCode ?? 0)
