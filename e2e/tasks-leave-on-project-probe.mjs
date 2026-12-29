// 待办那一层开着时点标题栏上的项目 —— 要去的是项目,待办得让开(用户 2026-11-26 报的)。
//
// 待办是盖在主区上的**全局**层(App.tsx `.tasks-stage`),不跟项目走;标题栏的项目标签条露在
// 它外面能点。原先点了只切 pid,眼前还是待办。四条入口各钉一条:
//   TL1  点**当前**项目那枚标签:pid 不变,但待办收起(switchProject 原地 return,pid effect 接不住)
//   TL2  点**别的**项目标签:切过去 + 待办收起
//   TL3  ⌘⌥N 键盘切项目(不经标签条回调,走 useProjects 里的 commit):同样收起
//   TL4  收起不是卸载:再开待办,之前填的搜索词还在(常驻挂载那条承诺)
//   TL5  全程零 CSP 违规、零页面错误
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/tasks-leave-on-project-probe.mjs

import { launchApp, api, group, check, report, eq, ok, sleep, until, closeTasksStage } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('待办开着时点项目 —— 待办让开')

const P = projects()
const TABS = [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }]

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1' }
  }
})
const { page } = M
await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)
await page.locator('.ptabs__tab--daily').click()
await page.waitForSelector('.ptabs__tab--daily.is-active', { timeout: 10_000 })

const cur = () => api(page, () => window.api.project.list().then((l) => l.currentProjectId))
const tasksUp = () => page.locator('.tasks-stage:not(.is-hidden)').count()
// ⚠️ 每条用例从"待办确实是**刚开的**"起步:标题栏那颗是**开关**,上一条红了留着待办开着时
//    直接点它 = 把它关掉,后面「收起了」就成了这一下的功劳 —— 对照跑旧代码时 TL2 因此假绿过。
//    所以先用 Esc 那条正规出口收干净,再点开,并核 aria-pressed 真的是开。
const openTasks = async () => {
  await closeTasksStage(page)
  // 不能等 `.is-hidden`:第一次打开之前这一层根本没挂载(`tasksMounted` 为假)。
  await until(async () => (await tasksUp()) === 0, { timeout: 4_000, label: 'Esc 没把待办收掉(前置条件)' })
  await page.locator('.titlebar__tasks').click()
  await page.waitForSelector('.tasks-stage:not(.is-hidden):not(.is-leaving)', { timeout: 10_000 })
  eq(await page.locator('.titlebar__tasks').getAttribute('aria-pressed'), 'true', '待办开着(前置条件)')
}
const waitHidden = (what) =>
  until(async () => (await tasksUp()) === 0, { timeout: 4_000, label: `${what}之后待办层没收起` })
const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)

await check('TL1', '点当前项目那枚标签:pid 不变,待办收起', async () => {
  eq(await cur(), 'general', '起步在日常(前置条件)')
  await openTasks()
  await page.locator('.ptabs__tab--daily').click()
  await waitHidden('点当前项目')
  eq(await cur(), 'general', 'pid 没变')
})

await check('TL2', '点别的项目标签:切过去 + 待办收起', async () => {
  await openTasks()
  await page.locator('.ptabs [data-flip="pA"] .ptabs__pick').click()
  await waitHidden('点项目A')
  await until(async () => (await cur()) === 'pA', { timeout: 4_000, label: 'pid 没切到 pA' })
})

// ⌘⌥N 走主进程快捷键 → selectProjectByIndex → jumpAndFlash → useProjects 的 commit,
// 一路不经过标签条那两个回调 —— 钉的是 App 里"pid 变了就收"那条 effect。
// (没用 ⌘/:它要等"松开 ⌘"才提交,而 project-switch-probe 的 PS2/3 在 xvfb 下就等不到那一下。)
await check('TL3', '⌘⌥N 键盘切项目(不经标签条):同样收起', async () => {
  await openTasks()
  eq(await cur(), 'pA', '起步在项目A(TL2 留下的)')
  await send({ type: 'keyDown', keyCode: '3', code: 'Digit3', modifiers: ['meta', 'alt'] })
  await send({ type: 'keyUp', keyCode: '3', code: 'Digit3', modifiers: ['meta', 'alt'] })
  await until(async () => (await cur()) === 'pB', { timeout: 4_000, label: '⌘⌥3 没切到项目B(前置条件)' })
  await waitHidden('⌘⌥3 切项目')
})

await check('TL4', '收起不是卸载:再开待办,搜索词还在', async () => {
  await openTasks()
  const box = page.locator('.tasks-stage .tv-search--head input').first()
  await box.fill('留着我')
  await page.locator('.ptabs__tab--daily').click()
  await waitHidden('点日常')
  await openTasks()
  eq(await page.locator('.tasks-stage .tv-search--head input').first().inputValue(), '留着我', '搜索框内容')
  ok((await page.locator('.tasks-stage').count()) === 1, '只挂着一份待办层')
})

await check('TL5', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()
report()
