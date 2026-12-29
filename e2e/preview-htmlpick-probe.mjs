// 「载入最新产物」扫全树 + 旁边那颗 ▾ 的专项验收 —— 在**真实应用**里。
//
// 为什么非要真跑(latest-html.test.ts 那 23 个单测覆盖不到的四件事):
//   ① 扫盘是真的读盘,而且跨三个进程:渲染层点按钮 → preload → ipcMain 的
//      `preview:load-latest` → dirForRequest 解出项目目录 → findLatestHtml。
//      单测里 root 是 mkdtemp 造的,这里要在真 IPC + 真项目注册表上再走一遍。
//   ② 相对路径从主进程走到工具条那一格,中间过了 shortRelPath 的掐短。任何一段掉链子
//      都是"那格显示的不是你载入的东西"。
//   ③ ▾ 的数据源是另一条 IPC(`preview:list-html`),和 ① 共用扫描但各走各的 handler。
//   ④ **原生预览让位**:菜单向下展开进预览区,而 WebContentsView 永远画在 HTML 之上。
//      这条只能从机制侧断言 —— 见 P4 的注释,截图是**验不了**的。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/preview-htmlpick-probe.mjs

import { mkdirSync, writeFileSync, utimesSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, has, lacks, launchApp, ok, openPreviewTab, report, shot, sleep, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('预览 · 载入最新产物扫全树 + 候选下拉')

const P = projects()

// ── 把 A 项目摆成一个"到处都是 html"的形状 ──────────────────────────────────
// mtime 全部显式钉死:连着写两个文件常落在同一毫秒,靠写入顺序断"谁更新"会随机失败。
const T = Math.floor(Date.now() / 1000)
function put(rel, agoSec, body = `<h1>${rel}</h1>`) {
  const p = join(P.dirA, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
  utimesSync(p, T - agoSec, T - agoSec)
}

put('old-root.html', 9000)                       // 顶层,最旧 —— 改之前只有它能被找到
put('design-mockups/2026-07/hanger.html', 60)    // 子目录,最新 ⇒ 主按钮应该选它
put('dist/report/index.html', 600)               // dist **不该**被跳过(产物就住这儿)
put('src/tpl/index.html', 3000)
// 两个干扰项:mtime 都比谁都新,但必须一个都不出现。
put('coverage/lcov-report/index.html', 1)
put('dist/mac-arm64/Selena.app/Contents/Resources/app/out/renderer/index.html', 1)

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// 预览面板得是展开的 —— 默认收着的话下面全都点不到。
// 面板本身:收起时那颗开关叫「展开预览」,展开后它变成「收起预览」—— 按标签判断,
// 别按 aria-pressed(两个状态下它都在,label 才是那个真状态)。
if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
// 面板默认落在「代码」tab 上,而预览标签 c10fccf 之后**默认不存在** —— 这句会顺手造一格
// 空的再切过去(理由见 harness 里 openPreviewTab 那段)。
await openPreviewTab(page)

const mainBtn = () => page.locator('.htmlpick-group__main')
const caret = () => page.locator('.htmlpick__btn')
const menu = () => page.locator('.htmlpick__menu')
const opts = () => page.locator('.htmlpick__menu .picker__opt')
const nameCell = () => page.locator('.preview-site__name')

/**
 * 点开 ▾ 并等到候选**真的填进去**。
 *
 * ⚠️ 光等 `.htmlpick__menu` 出现是不够的:菜单是同步渲染的空壳,里面的条目要等
 * `preview:list-html` 那条 IPC 回来才有 —— 于是"菜单在了、`.picker__opt` 是 0 条"。
 * 实测就是这样红的(H4「候选条数 = 0」)。更坏的是后果会**传染**:H4 一抛异常,它末尾那句
 * Escape 就没执行,菜单一直开着,下一处 `caret().click()` 变成"把它关掉",再 waitFor 菜单
 * 就是死等 5 秒 —— 整支探针崩在最后那张截图上,而真正坏掉的是十行之前。
 */
const openMenu = async () => {
  await caret().click()
  await page.waitForSelector('.htmlpick__menu .picker__opt', { timeout: 5_000 })
}

// ── P1:主按钮扫的是整棵树 ───────────────────────────────────────────────────

await check('H1', '「载入最新产物」找到子目录里最新的那个(不是顶层那个旧的)', async () => {
  await mainBtn().click()
  await sleep(600)
  const txt = await nameCell().textContent()
  // 掐短成「…/父目录/文件名」,所以断言的是后两段。
  has(txt, 'hanger.html', '工具条那格')
  has(txt, '2026-07', '掐短后仍保留父目录')
  lacks(txt, 'old-root', '不该选顶层那个旧的')
})

await check('H2', '完整路径挂在 title 上(掐短的那截悬停能看回来)', async () => {
  const title = await nameCell().getAttribute('title')
  eq(title, 'design-mockups/2026-07/hanger.html', 'title 的全路径')
})

await check('H3', 'coverage 与 .app 包内部一个都没被选中 —— 它们的 mtime 比谁都新', async () => {
  const txt = await nameCell().textContent()
  lacks(txt, 'lcov', '不该是覆盖率报告')
  lacks(txt, 'Selena.app', '不该是打包好的 app 内部')
})

// ── P2:▾ 的候选列表 ────────────────────────────────────────────────────────

await check('H4', '点 ▾ 出菜单,新的在前', async () => {
  await openMenu()
  const rows = await opts().evaluateAll((ns) => ns.map((n) => n.textContent))
  ok(rows.length >= 4, `候选条数 = ${rows.length}`)
  has(rows[0], 'hanger.html', '第一条(最新)')
  has(rows[1], 'index.html', '第二条')
  has(rows[1], 'dist/report', '第二条的目录')
})

await check('H5', '候选里不含 coverage / .app 包内部', async () => {
  const all = (await opts().evaluateAll((ns) => ns.map((n) => n.textContent))).join(' | ')
  lacks(all, 'lcov', '候选列表')
  lacks(all, 'Selena.app', '候选列表')
  lacks(all, 'coverage', '候选列表')
})

await check('H6', '每条都带相对时间', async () => {
  const t = await page.locator('.htmlpick__time').first().textContent()
  ok(/刚刚|分钟前|小时前|天前|周前/.test(t ?? ''), `时间格式 = ${t}`)
})

// ⚠️ 这条是被**截图**逼出来的。第一版 CSS 写的是 right: 0,菜单从 ▾ 往左长 300px,
// 正好越过预览面板左边界;.pane 是 overflow: hidden,于是每条的文件名(display: block,
// 从左起排)整条被切没,只剩靠右的时间还看得见。
// 上面 H4/H5 全绿 —— 它们读的是 textContent,**DOM 里文字一直都在**,被裁掉的是像素。
// 所以光靠文本断言验不出这类事故,得直接量几何。
await check('H11', '★ 菜单整个落在预览面板内(不被面板边界裁掉)', async () => {
  const m = await menu().boundingBox()
  const pane = await page.locator('.pane--preview').boundingBox()
  ok(m && pane, '两个盒子都拿到了')
  ok(m.x >= pane.x - 1, `菜单左缘 ${Math.round(m.x)} ≥ 面板左缘 ${Math.round(pane.x)}`)
  ok(m.x + m.width <= pane.x + pane.width + 1, `菜单右缘 ${Math.round(m.x + m.width)} ≤ 面板右缘 ${Math.round(pane.x + pane.width)}`)
  // 文件名那一格必须真的有可见宽度 —— 被裁时它是 0。
  const n = await page.locator('.htmlpick__name').first().boundingBox()
  ok(n.width > 40, `文件名格宽度 = ${Math.round(n.width)}px`)
  ok(n.x >= pane.x - 1, `文件名左缘 ${Math.round(n.x)} 在面板内`)
})

// ── P3:原生预览让位 ────────────────────────────────────────────────────────
//
// ⚠️ **这条只能这么验。** 右侧预览是 WebContentsView —— 一个独立的原生 view,不在窗口
// 的 webContents 里。所以 `page.screenshot()` 和 `webContents.capturePage()` **都拍不到
// 它**,截图上菜单永远是"好好的",哪怕用户眼里它被盖得一干二净。
// 真相在那条 `preview:sync` 上:菜单一开 previewVisible 就该翻 false,主进程收到
// visible=false 之后 setVisible(false)。这里挂一个额外的 ipcMain 监听器把它录下来
// (ipcMain.on 允许多个监听器,不影响原来那个 handler)。

await M.app.evaluate(({ ipcMain }) => {
  globalThis.__syncs = []
  ipcMain.on('preview:sync', (_e, viewId, _rect, visible) => {
    globalThis.__syncs.push({ viewId, visible })
  })
})

await check('H7', '★ 菜单一开,原生预览让位(preview:sync 的 visible → false)', async () => {
  // 先关再开,好让监听器录到"开"这一次的完整过程。
  await page.keyboard.press('Escape')
  await sleep(400)
  await M.app.evaluate(() => { globalThis.__syncs.length = 0 })
  await openMenu()
  await sleep(500)
  const syncs = await M.app.evaluate(() => globalThis.__syncs)
  ok(syncs.length > 0, `菜单打开后收到 ${syncs.length} 条 preview:sync`)
  eq(syncs.at(-1).visible, false, '最后一条 sync 的 visible')
})

await check('H8', '菜单一关,预览回来', async () => {
  await M.app.evaluate(() => { globalThis.__syncs.length = 0 })
  await page.keyboard.press('Escape')
  await sleep(600)
  const syncs = await M.app.evaluate(() => globalThis.__syncs)
  ok(syncs.length > 0, `菜单关闭后收到 ${syncs.length} 条 preview:sync`)
  eq(syncs.at(-1).visible, true, '最后一条 sync 的 visible')
})

// ── P4:挑一条,真的切过去 ──────────────────────────────────────────────────

await check('H9', '点候选里的第二条 → 载入的是它(走 load-file,不重扫)', async () => {
  await openMenu()
  await opts().nth(1).click()
  await sleep(600)
  eq(await menu().count(), 0, '选完菜单应关掉')
  const title = await nameCell().getAttribute('title')
  eq(title, 'dist/report/index.html', '载入的文件')
  has(await nameCell().textContent(), 'index.html', '工具条那格')
})

await check('H10', '选完之后菜单里的"最新"仍是 hanger —— 列表按 mtime,不按"刚点过"', async () => {
  await openMenu()
  const rows = await opts().evaluateAll((ns) => ns.map((n) => n.textContent))
  has(rows[0], 'hanger.html', '第一条')
  await page.keyboard.press('Escape')
})

// 排版留个底(DOM 层的:菜单宽度、分体按钮的贴合、两行文字的层次)。
// 注意它拍不到原生视图 —— 遮挡与否看 H7/H8,不看这张图。
await openMenu()
await sleep(300)
await shot(page, 'preview-htmlpick')

await api(page, () => undefined)
// 收尾见 align-probe 尾部那段:`report()` 只打印,不关 app —— 少了下面两句进程会挂着不退。
report()
await M.app.close()
process.exit(process.exitCode ?? 0)
