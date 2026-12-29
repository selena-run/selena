// 跳转环**按项目分桶**:⌥, / ⌥. 不许把你带到另一个项目里去。
//
// 用户 2026-09-09 报的:「当前的前进、后退是全局的,很容易回退到其他项目下,我希望是
// 控制在项目范围内」。环原先是 App 里**一条**全局的 `jumpRef`,而本仓的采集点多得是
// (⌘P、点通知、从改动列表进编辑器、文档里点链接),于是切过一次项目之后往回按两下就掉到
// 上一个项目的文件里 —— 还连带 `landOnSite` 里那句 `switchProject` 走一趟 IPC 把整块界面
// 换掉。修法是环按 `JumpSite.projectId` 分桶(renderer/emacs/jump-ring.ts 顶上的 ③)。
//
// ── 为什么这条非得上真机 ────────────────────────────────────────────────────
// 分桶那一层是纯函数,jump-ring.test.ts 已经把它钉住了。这支探针问的是**另外三件**单测
// 碰不到的事:
//   ① 那一组 ←→ 按钮的死活跟着**切项目**变 —— 它由 App 的 `jumpEnds` state 画,而切项目
//      时环一个字节都没动(所以必须有一个 `useEffect([pid])` 去重算)。漏了它的表现是:
//      按钮亮着,点下去只回显一句"没有更早的位置了"。
//   ② 键盘那条路(⌥, 走主进程的 shortcut-router 再回渲染层)和按钮那条路共用 `jumpStep`,
//      而**按钮 disabled 的时候只有键盘按得动** —— "硬按也不许跨项目"只能在这儿验。
//   ③ 两个项目的 EditorPane 是**同时挂载**的(切走的那块是 display:none),"回到 A 之后
//      A 自己的历史还在"这件事依赖那个常驻,单测里没有这个结构。
//
// 判据一律是**用户能看见的东西**:那一组按钮在不在、顶部地址(外壳的 data-doc-path)是哪
// 一份、当前项目是哪个、回显那一句说了什么。不去读 `jumpRef` —— 读了就变成"实现照镜子"。
//
// ⓘ 末尾的 JR5 严格说不属于"分桶"这个题目,是**中间那颗钟的小菜单**(2026-09-10)。搭在这儿
//   的理由:那张菜单要求环里真的走过两处,而这支探针前面四条恰好把这个现场搭好了 ——
//   另起一支探针等于把 JR0–JR1 那套(建项目、开预览、点链接)再抄一遍。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/jump-ring-project-scope-probe.mjs
//   留现场:SELENA_E2E_KEEP=1 ...

import { writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('跳转环按项目分桶:前进/后退不许跨项目')

const P = projects()

/** 靶子页越简单越好 —— 这支探针不量像素,只看"地址跳到哪儿了"。 */
const PAGE = (marker, extra = '') => `<!doctype html>
<html lang="zh">
  <head><meta charset="utf-8" /><title>${marker}</title></head>
  <body style="margin:0;background:#101018;color:#e8e8f0">
    <div id="box">${marker}</div>
    ${extra}
  </body>
</html>
`
// 项目 A:a.html 里有一条指向 b.html 的链接 —— 点它 = 一次跨文件跳转,环里于是有了一条。
writeFileSync(join(P.dirA, 'a.html'), PAGE('A-ONE', '<p><a id="to-b" href="b.html">去 B</a></p>'))
writeFileSync(join(P.dirA, 'b.html'), PAGE('A-TWO'))
// 项目 B:只有一份,**它自己那一桶天然是空的** —— 这正是要守的那一幕。
writeFileSync(join(P.dirB, 'bb.html'), PAGE('B-ONE'))

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    'selena-state.json': { version: 1, tabs: [], activeTabId: null, theme: 'dark' }
  }
})
const page = M.page

// 两个项目都得在标签条上 —— 切项目走的是 UI(`.ptabs__pick`),而不是 project.setCurrent:
// 后者只改主进程那边的"当前项目",渲染层的 `pid` 不会跟着动(offline.mjs 的 P3 记着这条)。
await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pA', 'pB'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)

const pane = (pid) => `.editor[data-project="${pid}"]`
/** 外壳上的 `data-doc-path` = 「这块面板此刻在看哪份文件」(顶部地址那一份,也是环的采集点)。 */
const docPath = (pid) => page.locator(`${pane(pid)} .editor__htmlzoom`).getAttribute('data-doc-path')
/** 那一组 ←→ 三颗。**两头都走不动时整组不画**(jump-nav.tsx 里那句 return null)—— 所以
 *  「这一组在不在」本身就是"这个项目的环空不空"的可见判据,比读 disabled 更接近用户看到的。 */
const nav = (pid) => page.locator(`${pane(pid)} .jumpnav`)
const navBtn = (pid, i) => nav(pid).locator('button').nth(i)
const echo = () => page.locator('.echobar__note').textContent().catch(() => '')

/** 切到某个项目,并等它那块面板真的露出来。 */
async function toProject(pid, name) {
  await page.locator('.ptabs__tab', { hasText: name }).locator('.ptabs__pick').click()
  // 切项目之后右侧那条 tab 栏要重新点一次「代码」(同 offline.mjs 的 P3/P4)。
  await page.locator('.tab--code').first().click()
  await until(
    async () =>
      await page.evaluate((sel) => {
        const el = document.querySelector(sel)
        return !!el && getComputedStyle(el).display !== 'none'
      }, pane(pid)),
    { timeout: 20_000, label: `${name} 那块编辑器面板露出来了` }
  )
}

/** 在某个项目的文件树里打开一份 html,并等它在 iframe 里画出来。 */
async function openPreview(pid, name, marker) {
  const row = page.locator(`${pane(pid)} .ftree__row`, { hasText: name }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await page.waitForSelector(`${pane(pid)} .editor__htmlview`, { timeout: 15_000 })
  await until(
    async () => (await page.frameLocator(`${pane(pid)} .editor__htmlview`).locator('#box').textContent()) === marker,
    { timeout: 20_000, label: `${name} 在 iframe 里画出来了` }
  )
}

/**
 * ⌥, / ⌥. —— **必须走 `sendInputEvent`**:CDP / Playwright 派发的按键不经过
 * before-input-event,主进程的 shortcut-router 整个不会被触发(同 command-probe.mjs 顶上
 * 那条)。keyCode 写 `,` 而不是 ⌥, 合成出来的 `≤`:sendInputEvent 不做字形合成,而渲染层
 * 的 keySignature 在 alt 下本来就从 `code` 回取。
 */
async function pressJump(key) {
  for (const type of ['keyDown', 'char', 'keyUp']) {
    await M.app.evaluate(({ BrowserWindow }, e) => {
      BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
    }, { type, keyCode: key, modifiers: ['alt'] })
  }
  await sleep(500)
}

const currentPid = () => api(page, () => window.api.project.list()).then((l) => l.currentProjectId)

await check('JR0', '前置:项目 A 里点一条跨文件链接 —— 环里有东西了,那一组按钮出现', async () => {
  await clickPanelToggle(page, '展开预览')
  await page.locator('.tab--code').first().click()
  await openPreview('pA', 'a.html', 'A-ONE')
  eq(await nav('pA').count(), 0, '还没跳过任何一次 ⇒ 这一组压根不画')
  await page.frameLocator(`${pane('pA')} .editor__htmlview`).locator('#to-b').click()
  await until(async () => (await docPath('pA')) === 'b.html', { timeout: 20_000, label: '地址跟到 b.html' })
  await nav('pA').waitFor({ timeout: 10_000 })
  ok(!(await navBtn('pA', 0).isDisabled()), '← 活了')
})

await check('JR1', '项目内照旧走得动:← 回 a.html,→ 再回 b.html', async () => {
  await navBtn('pA', 0).click()
  await until(async () => (await docPath('pA')) === 'a.html', { timeout: 20_000, label: '← 回到 a.html' })
  await navBtn('pA', 2).click()
  await until(async () => (await docPath('pA')) === 'b.html', { timeout: 20_000, label: '→ 回到 b.html' })
})

await check('JR2', '★ 切到项目 B:那一组按钮**整组消失**(B 自己那一桶是空的)', async () => {
  await toProject('pB', '项目B')
  await openPreview('pB', 'bb.html', 'B-ONE')
  eq(await docPath('pB'), 'bb.html', 'B 里看的是 bb.html')
  // 修之前:环是全局一条,A 里那次跳转让它非空 ⇒ 这一组照样画在 B 的工具条上,而且 ← 是亮的。
  eq(await nav('pB').count(), 0, 'B 的工具条上没有 ←→ 这一组')
})

await check('JR3', '★★ 键盘硬按 ⌥, 也跨不过去 —— 项目、文档都不动,而且**说一句**', async () => {
  await pressJump(',')
  eq(await currentPid(), 'pB', '当前项目还是 B(修之前会被 landOnSite 切回 A)')
  eq(await docPath('pB'), 'bb.html', 'B 眼前那份文档没被换掉')
  ok(
    (await echo()).includes('这个项目里没有更早的位置了'),
    '回显说的是"这个项目里"没有 —— 不点出项目的话,读起来像是环被谁清空了'
  )
  // A 那块面板是常驻挂载的(display:none),顺手确认它也没被偷偷换掉。
  eq(await docPath('pA'), 'b.html', 'A 那块面板停在离开时那一份')
})

await check('JR4', '★ 切回项目 A:A 自己的历史还在,而且走的还是 A 的文件', async () => {
  await toProject('pA', '项目A')
  await nav('pA').waitFor({ timeout: 10_000 })
  ok(!(await navBtn('pA', 0).isDisabled()), '← 又活了(切项目只是换了一桶,A 那桶没被动过)')
  await pressJump(',')
  await until(async () => (await docPath('pA')) === 'a.html', { timeout: 20_000, label: '⌥, 回到 a.html' })
  eq(await currentPid(), 'pA', '没被带去别的项目')
})

await check('JR5', '★ 中间那颗钟点开的是**贴着它**的小菜单,选一条就跳(2026-09-10)', async () => {
  // 用户:「前进后退中间那个历史按钮,点击后弹出一个小菜单选择吧,这样更方便,当前还要将
  // 鼠标移动到下方操作」。这一条只有真机验得了 —— 单测(jump-nav.test.tsx)能钉"菜单画了
  // 几行、点了调谁",**钉不住"它到底贴在哪儿"**:定位是 AnchoredPopover 量完真实尺寸再
  // clamp 进视口的,jsdom 里所有 rect 都是 0。而"贴不贴着钟"正是他抱怨的那件事本身。
  // 此刻(JR4 之后)A 那桶摊平是 [a.html(此处), b.html(→1)],菜单里最近的在最上 ⇒ 第一行是 b。
  const clock = navBtn('pA', 1)
  await clock.click()
  const menu = page.locator('.jumpmenu')
  await menu.waitFor({ timeout: 10_000 })
  const rows = menu.locator('.jumpmenu__row')
  eq(await rows.count(), 2, '两条位置都在单子上')
  const first = await rows.nth(0).textContent()
  console.log(`      \x1b[2m第一行:「${first}」\x1b[0m`)
  ok(/b\.html/.test(first) && /→1/.test(first), `最上一行是"往前一格"那条(「${first}」)`)
  ok(/此处/.test(await rows.nth(1).textContent()), '第二行标着「此处」')

  // ★ 贴着钟,不是在窗口下沿(helm 那张就在下沿 —— 这一条红了就等于回到他抱怨的原状)。
  const b = await clock.boundingBox()
  const m = await menu.boundingBox()
  const win = await api(page, () => ({ h: window.innerHeight }))
  console.log(
    `      \x1b[2m钟底 ${Math.round(b.y + b.height)}px → 菜单顶 ${Math.round(m.y)}px(窗高 ${win.h}px)\x1b[0m`
  )
  ok(Math.abs(m.y - (b.y + b.height)) <= 12, `菜单顶紧跟着钟底(差 ${Math.round(m.y - b.y - b.height)}px)`)
  ok(m.y < win.h / 2, '整块在窗口上半 —— 手不用挪到下面去')

  // 选一条 = 真的跳过去(和 helm 里回车、和按 → 是同一个 jumpTake)。
  await rows.nth(0).click()
  await until(async () => (await docPath('pA')) === 'b.html', { timeout: 20_000, label: '选了 b.html 就跳过去了' })
  eq(await page.locator('.jumpmenu').count(), 0, '跳完菜单收起')
})

report()
// 收尾要显式关 —— 不关的话 electron 那个进程活着,node 的事件循环空不掉,探针跑完了却不退出。
await M.app.close()
