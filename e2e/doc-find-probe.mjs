// ⌘F 在**右面板那份文档**上(md 文件预览 / 方案)—— 真机探针。
//
// ── 它守的是哪条 bug ─────────────────────────────────────────────────────────
// 2026-09-14 用户报:「在预览页按 cmd+f,输入框出现在会话面板」。查下来不是竞态、也不是
// 焦点抢不到 —— 是这条路**当初就没接**:md / 方案 标签一个 `data-focus-region` 都没有,
// 于是主进程收到的层栈是 `['global']`,`findScopeFor` 落到最后那条默认的 `chat`,查找栏
// 老老实实地开在了会话面板上,一行报错都没有。
//
// ── 为什么单测不够 ──────────────────────────────────────────────────────────
// 这条链**跨三个进程边界**,而单测每一段都能单独绿着:
//   ① 真实按键 → 主进程 `before-input-event` → `routeShortcut` 算出 scope;
//   ② scope 是按**渲染层上报的层栈**算的,而层栈来自 `document.activeElement` ——
//      「那块 `<div>` 真的能拿到焦点吗」只有真浏览器答得了(jsdom 里 focus() 从不失败,
//      少写 `tabIndex={-1}` 在单测里一样绿);
//   ③ 栏开出来之后**它自己的输入框**会抢走焦点 —— 输入框若落在区域锚点外面,层栈当场
//      掉回 global,于是"再按一记 ⌘F"会跑去会话面板另开一条。这一条只有连着按两次才看得见。
// 三段里任何一段错,表现都是同一句「查找框弹在会话面板上」。
//
// ⚠️ 这台探针机是 Linux,ctrl+f 顶替 macOS 的 cmd+f(同 e2e/findbar-probe.mjs 的头注)。
// ⚠️ 键必须用 `sendInputEvent` 发:主进程的 `before-input-event` 只看得见真实输入事件,
//    CDP / page.keyboard 那条路它一个字都收不到。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/doc-find-probe.mjs

import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, eq, has, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const dir = mkdtempSync(join(tmpdir(), 'selena-docfind-'))
// 正文里刻意放三处「照月」(标题一处、段落两处),用来核对 `3/17` 那个分数确实数对了 ——
// 分数错了不报错,只是变成一句假话,而人正照着它决定还要不要按下一个。
writeFileSync(
  join(dir, 'doc.md'),
  ['# 照月的那一章', '', '第一段里有一个照月。', '', '第二段里还有一个照月。', '', '这一段一个都没有。', ''].join('\n')
)
// 第二份 —— C4 专用:「代码」tab 那块面板是常驻的,换文件时容器节点原地不动。
writeFileSync(join(dir, '另一份.md'), ['# 第二份', '', '这里也有一个照月。', ''].join('\n'))
// html 预览那一枝(H 组)。同样刻意三处「照月」,另外**藏起来两处** —— 那两处不许算进
// 分数里(稿子里"收起来的侧栏""没选中的那一页 tab"是常态,数进去的话按 ⏎ 过去什么都没有)。
// 中间垫一段很高的空白:第三处落在首屏之外,用来看"当前那个命中要滚进视野"。
writeFileSync(
  join(dir, 'page.html'),
  [
    '<!doctype html><html><head><meta charset="utf-8"><title>照月页</title></head>',
    '<body style="margin:0;font:16px/1.6 sans-serif">',
    '<h1>照月的那一页</h1>',
    '<p>第一段里有一个照月。</p>',
    '<div style="display:none"><p>藏起来的照月</p><p>还有一个照月</p></div>',
    '<div style="height:3000px">很高的一段空白</div>',
    '<p id="tail">最后一段里还有一个照月。</p>',
    '</body></html>'
  ].join('\n')
)

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { projects: [{ id: 'pD', name: '文档', kind: 'opened', dir }], currentProjectId: 'pD' },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pD'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)

const DOC = '.pane--preview [data-focus-region="doc"]'

/** 往**此刻真的拿着焦点**的那个 webContents 上发一记 ctrl+f。不替它决定发给谁。 */
async function pressFind() {
  await M.app.evaluate(({ webContents }) => {
    const target = webContents.getAllWebContents().find((wc) => wc.isFocused())
    const ev = (type) => ({ type, keyCode: 'f', code: 'KeyF', modifiers: ['control'] })
    target?.sendInputEvent(ev('keyDown'))
    target?.sendInputEvent(ev('keyUp'))
  })
  await sleep(400)
}

/** 查找栏此刻挂在谁底下 —— 这就是用户口中那句「弹在会话面板上」的机读版本。 */
const barHome = () =>
  api(page, () => {
    const bar = document.querySelector('.findbar')
    if (!bar) return null
    return {
      region: bar.closest('[data-focus-region]')?.getAttribute('data-focus-region') ?? '(不在任何区域里)',
      inDoc: !!bar.closest('.pane--preview [data-focus-region="doc"]'),
      inChat: !!bar.closest('.chat, .pane--chat'),
      placeholder: bar.querySelector('input')?.getAttribute('placeholder') ?? ''
    }
  })

await check('P1', '把一份 md 单独摊到右侧标签条上(文件树右键 →「在新标签页中打开」,真实入口)', async () => {
  await clickPanelToggle(page, '展开预览')
  await page.locator('.tab--code').first().click()
  await page.waitForSelector('.editor[data-project="pD"]', { timeout: 20_000 })
  await page.locator('.editor[data-project="pD"] .ftree__row', { hasText: 'doc.md' }).first().click({ button: 'right' })
  await page.getByText('在新标签页中打开', { exact: true }).click()
  await page.waitForSelector(DOC, { timeout: 15_000 })
})

await check('P2', '★ 文档一摊出来就接住了焦点 —— 没有它,层栈塌成 ["global"],后面全白搭', async () => {
  const where = await api(page, () => ({
    region: document.activeElement?.closest?.('[data-focus-region]')?.getAttribute('data-focus-region') ?? null,
    tag: document.activeElement?.tagName ?? null
  }))
  console.log(`   活动元素:${JSON.stringify(where)}`)
  eq(where.region, 'doc', '焦点不在 doc 区域里(检查 tabIndex={-1} 和 useDocRegion 那个回调 ref)')
})

await check('P3', '★★★ 按 ctrl+f —— 查找栏开在**这份文档**上,不是会话面板', async () => {
  await pressFind()
  const home = await barHome()
  console.log(`   查找栏:${JSON.stringify(home)}`)
  ok(home, '压根没开出查找栏')
  ok(home.inDoc, `★ 复现了那条 bug:栏开在 region=${home.region} 上(inChat=${home.inChat})`)
  has(home.placeholder, '这份文档', '文案还是别处那一档(scope 没传对)')
})

await check('P4', '★ 分数是真数出来的 —— 三处「照月」', async () => {
  await page.locator('.findbar__input').fill('照月')
  await until(async () => (await page.locator('.findbar__count').innerText()).includes('/'), {
    timeout: 5000,
    label: '等防抖跑完那一趟查找'
  })
  const count = (await page.locator('.findbar__count').innerText()).trim()
  console.log(`   分数:${count}`)
  has(count, '3', '命中数不是 3 —— data-row 打漏了(flatten 只认这个属性)')
})

await check('P5', '★★ 栏开着时再按一记 ctrl+f:仍然是这一条,不会跳去会话面板另开一条', async () => {
  // 这一条守的是"栏的输入框必须落在 doc 锚点**里面**"。落在外面的话,autoFocus 一抢焦点
  // 层栈就掉回 global,这一记会被判成 chat —— 表现是这条栏原地消失、会话面板上多一条。
  await pressFind()
  const home = await barHome()
  console.log(`   再按一次之后:${JSON.stringify(home)}`)
  ok(home?.inDoc, `第二记 ⌘F 把栏挪走了:region=${home?.region}`)
  eq(await page.locator('.findbar').count(), 1, '同一时刻不该有两条查找栏')
})

await check('P6', '★ Esc 收起之后焦点交还文档 —— 再按 ctrl+f 还得开在这儿', async () => {
  await page.keyboard.press('Escape')
  await sleep(300)
  eq(await page.locator('.findbar').count(), 0, 'Esc 没关掉')
  const where = await api(
    page,
    () => document.activeElement?.closest?.('[data-focus-region]')?.getAttribute('data-focus-region') ?? null
  )
  console.log(`   Esc 之后焦点落在:${where}`)
  eq(where, 'doc', '焦点掉出 doc 区域了(onClose 里那句 focusRegion("doc") 没生效)')

  await pressFind()
  const home = await barHome()
  console.log(`   重新开栏:${JSON.stringify(home)}`)
  ok(home?.inDoc, `重开的栏跑去了 region=${home?.region}`)
})

// ─────────────────────────────────────────────────────────────────────────────
// 第二轮(同一天):「代码」tab 里那份**渲染出来的 md**。
//
// 用户在第一轮上线后立刻报「代码查看里的预览还是不行」—— 同一条洞的另一半:那块地方报的
// 是 `editor` 层,而 `findScopeFor` 里没有 editor 这一支,照样落到默认的 `chat`。
// 这里额外守两件第一轮没有的事:
//   · 这块面板是**常驻**的(每个项目一块,不活跃的 display:none 藏着)⇒ 同一时刻只许有
//     一个 `[data-focus-region="doc"]`,否则 driver 会把高亮画在看不见的那块上;
//   · 从一份 md 换到另一份时容器节点**原地不动** ⇒ 焦点得靠 useDocRegion 的 key 重新武装,
//     不然第二份 md 上 ⌘F 又落回会话面板。
// ─────────────────────────────────────────────────────────────────────────────

await check('C1', '切回「代码」tab,在文件树里点开那份 md(鼠标点 —— 焦点会落在树行上,正是用户那一幕)', async () => {
  await page.locator('.tab--code').first().click()
  await page.locator('.editor[data-project="pD"] .ftree__row', { hasText: 'doc.md' }).first().click()
  await page.waitForSelector('.editor__doc[data-focus-region="doc"]', { timeout: 15_000 })
})

await check('C2', '★ 全 DOM 只有一个 doc 锚点 —— 常驻面板(display:none 那几块)一个都不许挂', async () => {
  const n = await page.locator('[data-focus-region="doc"]').count()
  console.log(`   doc 锚点个数:${n}`)
  eq(n, 1, '多于一个:driver 与 focusRegion 取的都是 querySelector 的第一个,会画到看不见的面板上')
})

await check('C3', '★★★ 按 ctrl+f —— 开在这份 md 上,不是会话面板', async () => {
  await pressFind()
  const home = await barHome()
  console.log(`   查找栏:${JSON.stringify(home)}`)
  ok(home?.inDoc, `★ 复现了用户第二次报的那条:栏开在 region=${home?.region} 上`)
  await page.locator('.findbar__input').fill('照月')
  await until(async () => (await page.locator('.findbar__count').innerText()).includes('/'), {
    timeout: 5000,
    label: '等防抖跑完那一趟查找'
  })
  const count = (await page.locator('.findbar__count').innerText()).trim()
  console.log(`   分数:${count}`)
  has(count, '3', '命中数不是 3')
  await page.keyboard.press('Escape')
  await sleep(300)
})

await check('C4', '★★ 换到**另一份** md:容器节点原地不动,焦点仍要重新武装(useDocRegion 的 key)', async () => {
  await page.locator('.editor[data-project="pD"] .ftree__row', { hasText: '另一份.md' }).first().click()
  await until(async () => (await page.locator('.editor__mdview').innerText()).includes('第二份'), {
    timeout: 10_000,
    label: '等第二份 md 渲染出来'
  })
  const where = await api(
    page,
    () => document.activeElement?.closest?.('[data-focus-region]')?.getAttribute('data-focus-region') ?? null
  )
  console.log(`   换文件之后焦点落在:${where}`)
  eq(where, 'doc', '★ key 没起作用 —— 第二份 md 上 ⌘F 会落回会话面板')
  await pressFind()
  const home = await barHome()
  console.log(`   查找栏:${JSON.stringify(home)}`)
  ok(home?.inDoc, `栏开在 region=${home?.region} 上`)
})

// ─────────────────────────────────────────────────────────────────────────────
// 第三轮(2026-09-15):**html 预览**。
//
// 和上面两组同一条链路(层栈 → findScopeFor → 开栏),但"找"那一步底下完全换了一套:
// 那是一枚 `sandbox="allow-scripts"` 的 iframe —— **不透明源**,渲染层读不到它一个文本节点,
// 而且 Chromium 把它放进了**独立的渲染进程**(OOPIF,2026-09-14 那支一次性探针量的)。
// 于是查找在墙那边做(shared/preview-bridge.ts 注进去的那段脚本),这边只递 `(q,i)`、收两个数。
//
// ⚠️ 这一组有**单测钉不住的三件事**,全在这儿:
//   ① 层栈 —— 焦点点进 iframe 内部之后父窗口的 activeElement 变成那个 `<iframe>` 元素,
//      它必须仍然落在 doc 锚点里面(所以那层 `.editor__doc` 外壳不能少);
//   ② 战果是**跨进程异步**回来的 —— 单测里是同一个 jsdom,真机上要过一趟 postMessage;
//   ③ 高亮是画在**另一个 document 的 CSS.highlights 注册表**里的,只有钻进那个 frame 才看得见。
// ─────────────────────────────────────────────────────────────────────────────

/** 钻进 html 预览那个子框架里问一句话(OOPIF,只有主进程这条路进得去)。 */
const inFrame = (expr) =>
  M.app.evaluate(({ BrowserWindow }, src) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    const walk = (f) => {
      if (!f) return null
      if (f !== wc.mainFrame && (f.url || '').includes('page.html')) return f
      for (const c of f.frames ?? []) {
        const hit = walk(c)
        if (hit) return hit
      }
      return null
    }
    const frame = walk(wc.mainFrame)
    if (!frame) return { ok: false, why: '没找到 page.html 那个子框架' }
    return frame.executeJavaScript(src).then((v) => ({ ok: true, v }))
  }, expr)

await check('H1', '在文件树里点开那份 html —— 外面得套着那层 doc 外壳', async () => {
  await page.locator('.editor[data-project="pD"] .ftree__row', { hasText: 'page.html' }).first().click()
  await page.waitForSelector('.editor__doc[data-focus-region="doc"] iframe.editor__htmlview', { timeout: 20_000 })
  await sleep(1200) // iframe 加载 + 桥脚本跑起来
  eq(
    await page.locator('[data-focus-region="doc"]').count(),
    1,
    '同一时刻多于一个 doc 锚点 —— driver 取的是第一个'
  )
})

await check('H2a', '★★★ 焦点从 doc 外壳出发点进 iframe,再按 ctrl+f —— 栏开在这份 html 上(2026-12-04 用户报「没出搜索框」)', async () => {
  // 真实的那条路:点开 html → useDocRegion 把焦点放在 `.editor__doc` 外壳上 → 人点一下页面。
  // 父文档的事件序是 focusout(div)【此刻 activeElement=body,报了 global】→ window.blur
  // 【此刻才是 iframe】→ 不再有 focusin。只靠 focusin/focusout 的话层栈卡在 global,
  // find-in-page 在 global 层不可发,主进程放行,这记键落进 iframe 什么都不发生。
  // H2/H3 之前没抓到,而且是**假绿**:C4 开的那条 md 查找栏一直没关,H1 换成 html 之后它还挂在
  // doc 区域里 —— H3 那记 ctrl+f 其实没被路由,barHome() 读到的是那条旧栏。所以这里先关掉
  // 残留的栏,并在发键前钉死「此刻一条栏都没有」(同 fixture-props-up-the-bug 那条教训)。
  if ((await page.locator('.findbar').count()) > 0) {
    await page.locator('.findbar__input').press('Escape')
    await until(async () => (await page.locator('.findbar').count()) === 0, { timeout: 3000, label: '等残留的栏收起' })
  }
  await page.locator('.editor__doc[data-focus-region="doc"]').focus()
  eq(
    await api(page, () => document.activeElement?.getAttribute?.('data-focus-region') ?? null),
    'doc',
    '前提:焦点该在 doc 外壳上'
  )
  const box = await page.locator('iframe.editor__htmlview').boundingBox()
  await page.mouse.click(box.x + box.width / 2, box.y + 40)
  await sleep(300)
  eq(await api(page, () => document.activeElement?.tagName ?? null), 'IFRAME', '焦点没真进 iframe,这一条不算数')
  eq(await page.locator('.findbar').count(), 0, '前提:发键前不该已经开着一条栏(否则读到的是旧栏,假绿)')
  await pressFind()
  const home = await barHome()
  console.log(`   查找栏:${JSON.stringify(home)}`)
  ok(home?.inDoc, `★ 复现:${home ? `栏开在 region=${home.region} 上` : '压根没开出查找栏(层栈卡在 global)'}`)
  if (home) {
    await page.locator('.findbar__input').press('Escape')
    await until(async () => (await page.locator('.findbar').count()) === 0, { timeout: 3000, label: '等栏收起' })
  }
})

await check('H2', '★ 焦点点进 iframe **内部**之后,层栈仍然报 doc(父窗口的 activeElement 是那个 iframe 元素)', async () => {
  const box = await page.locator('iframe.editor__htmlview').boundingBox()
  await page.mouse.click(box.x + box.width / 2, box.y + 40)
  await sleep(300)
  const where = await api(page, () => ({
    tag: document.activeElement?.tagName ?? null,
    region: document.activeElement?.closest?.('[data-focus-region]')?.getAttribute('data-focus-region') ?? null
  }))
  console.log(`   父窗口 activeElement:${JSON.stringify(where)}`)
  eq(where.tag, 'IFRAME', '焦点没真进去,后面几条不算数')
  eq(where.region, 'doc', '★ 那层 .editor__doc 外壳没套上 —— 少了它这一记 ⌘F 会落回会话面板')
})

await check('H3', '★★★ 按 ctrl+f:栏开在这份 html 上,而且分数是**墙那边**数出来的 3', async () => {
  await pressFind()
  const home = await barHome()
  console.log(`   查找栏:${JSON.stringify(home)}`)
  ok(home?.inDoc, `栏开在 region=${home?.region} 上(inChat=${home?.inChat})`)
  await page.locator('.findbar__input').fill('照月')
  await until(async () => (await page.locator('.findbar__count').innerText()).includes('/'), {
    timeout: 8000,
    label: '等那趟跨进程查找回来(防抖 120ms + 一趟 postMessage)'
  })
  const count = (await page.locator('.findbar__count').innerText()).trim()
  console.log(`   分数:${count}`)
  eq(count, '1/3', '★ 藏在 display:none 里那两处不许算进来;`at` 从 1 数')
})

await check('H4', '★★ 高亮真的画在了那份文档里(在另一个 document 的 CSS.highlights 注册表里)', async () => {
  const r = await inFrame(`(() => {
    const on = CSS.highlights.get('selena-find-on')
    const all = CSS.highlights.get('selena-find')
    return { on: on ? on.size : -1, all: all ? all.size : -1 }
  })()`)
  console.log(`   iframe 里的高亮:${JSON.stringify(r)}`)
  ok(r.ok, r.why)
  eq(r.v.on, 1, '当前那一个没画(::highlight(selena-find-on) 那层)')
  eq(r.v.all, 2, '其余两个没画(3 个命中减去当前那一个)')
})

await check('H5', '★ 按 ⏎ 走到第 3 个 —— 它在首屏之外,那份文档要滚过去', async () => {
  const before = await inFrame('(document.scrollingElement||document.documentElement).scrollTop')
  await page.locator('.findbar__input').press('Enter')
  await page.locator('.findbar__input').press('Enter')
  await until(async () => (await page.locator('.findbar__count').innerText()).trim() === '3/3', {
    timeout: 8000,
    label: '等走到第 3 个'
  })
  const after = await inFrame('(document.scrollingElement||document.documentElement).scrollTop')
  console.log(`   scrollTop:${before.v} → ${after.v}`)
  ok(after.v > before.v + 100, '★ 一格都没滚 —— reveal() 那支没生效,而人只看见数字在动')
})

await check('H6', '★ Esc 收起 ⇒ 墙那边的高亮也得摘掉(不然页面上黄着一片,人会去点它)', async () => {
  await page.keyboard.press('Escape')
  await sleep(500)
  eq(await page.locator('.findbar').count(), 0, 'Esc 没关掉')
  const r = await inFrame(`(() => {
    const on = CSS.highlights.get('selena-find-on')
    const all = CSS.highlights.get('selena-find')
    return { on: on ? on.size : -1, all: all ? all.size : -1 }
  })()`)
  console.log(`   收起之后:${JSON.stringify(r.v)}`)
  eq(r.v.on, -1, '高亮没摘干净(findstop 没送到)')
  eq(r.v.all, -1, '高亮没摘干净(findstop 没送到)')
})

await check('H7', '★ 右侧**单独一个 html 标签**(FilePreviewPane,另一份渲染体)也是同一条路', async () => {
  // H1–H6 走的是「代码」tab 那块常驻面板(editor/index.tsx)。右侧标签用的是另一个组件
  // (editor/monaco-views.tsx 的 FilePreviewPane),两处各有一份 html 渲染分支 —— 只改一处
  // 的表现是"从文件树点开能搜,单独摊成标签就不能",而这两条路在界面上长得一模一样。
  await page
    .locator('.editor[data-project="pD"] .ftree__row', { hasText: 'page.html' })
    .first()
    .click({ button: 'right' })
  await page.getByText('在新标签页中打开', { exact: true }).click()
  await page.waitForSelector(`${DOC} iframe.editor__htmlview`, { timeout: 20_000 })
  await sleep(1200)
  await pressFind()
  const home = await barHome()
  console.log(`   查找栏:${JSON.stringify(home)}`)
  ok(home?.inDoc, `栏开在 region=${home?.region} 上`)
  await page.locator('.findbar__input').fill('照月')
  await until(async () => (await page.locator('.findbar__count').innerText()).includes('/'), {
    timeout: 8000,
    label: '等那趟跨进程查找回来'
  })
  const count = (await page.locator('.findbar__count').innerText()).trim()
  console.log(`   分数:${count}`)
  eq(count, '1/3', '右侧标签这条路上的分数不对')
})

// ⓘ 「⌘S / ⌘N 在 doc 层照旧按得动」这条**不在这儿测** —— 它是主进程 canFire 的事,渲染层
//   读不到那个判据。钉在 keymap.test.ts 的 `isCommandActive('save-file', ['global','doc'])` 上。
//   记在这里是因为它是这次改动最容易留下的倒退:人在读一份 md 时活跃层从 editor 翻成了 doc。

report()
await M.app.close()
