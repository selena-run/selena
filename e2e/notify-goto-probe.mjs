// 点了系统通知,界面真的切过去了吗 —— **零 token**。
//
// 这条链路被刻意切成两半来验,因为**中间那一刀是 OS**:横幅是系统在画的,e2e 点不到它
// (同 notify.test.ts 文件头那句)。所以:
//   * 主进程那半(窗口叫到前台 / 关着窗时存下来补投 / `app` 档不发导航)→ main/nav.test.ts;
//   * 渲染层这半(preload 的守卫 + `navigateTo` 的四个落点)→ 就是这份探针。
//     它从主进程往窗口发一条 `nav:goto`,和用户真点横幅时 `navigateTo` 发的是同一条消息。
//
// 为什么单测钉不住这半边:
//   ① **跨项目切 tab**。「切到 tab-B」牵着两个状态(当前项目 + activeId),而 App 里有个
//      effect 专门把"不属于当前项目的 activeId"拨回去 —— 两者不在同一次提交里落地的话,
//      表现就是点了通知界面闪一下又回原处。那个 effect 只在真 React 里跑。
//   ② **待办要定位到那一条**。TasksPane 的选中态 + 时间窗都是它自己的内部状态,只有真的
//      把面板挂起来才看得出"那一条被摆到了眼前"。
//   ③ **守卫**。脏载荷必须被挡在渲染层门口,而"挡住了"的样子恰恰是**界面什么都没发生** ——
//      这种"什么都没发生"只有对着真界面才断言得了。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/notify-goto-probe.mjs

import { rmSync } from 'node:fs'
import { launchApp, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed, projects, tasks } from './seeds.mjs'

group('通知点开就切到对应内容(NG1-NG5)')

const P = projects()

// 两段对话,**分属两个项目** —— 跨项目那一跳是这条路上最容易错的地方(见文件头 ①)。
const state = {
  version: 1,
  activeTabId: 'tab-A',
  tabs: [
    { id: 'tab-A', title: '改预览', projectId: 'pA', log: [{ id: 1, kind: 'user', text: '把首页那张图换掉' }] },
    { id: 'tab-B', title: '查报警', projectId: 'pB', log: [{ id: 1, kind: 'user', text: '这条报警在判断什么' }] }
  ]
}

const M = await launchApp({
  seed: { ...defaultSeed(), 'tasks.json': tasks(), 'projects.json': P.registry, 'selena-state.json': state }
})

/** 主进程往窗口发一条导航 —— 用户点横幅时 main/nav.ts 发的就是这一条。 */
const goto = (target) =>
  M.app.evaluate(({ BrowserWindow }, t) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.send('nav:goto', t)
    return true
  }, target)

const activeTabName = () => M.page.locator('.tabbar .tab.is-active .tab__title').first().innerText()
const activeProject = () => M.page.locator('.ptabs__tab.is-active').first().innerText()

await check('NG1', '开局:停在项目A 的「改预览」上(对照组)', async () => {
  await M.page.waitForSelector('.tabbar .tab.is-active', { timeout: 20_000 })
  ok((await activeTabName()).includes('改预览'), `当前对话(实际 ${await activeTabName()})`)
  ok((await activeProject()).includes('项目A'), `当前项目(实际 ${await activeProject()})`)
})

await check('NG2', '「某段对话跑完了」→ 切到那段对话,**连项目一起切**', async () => {
  await goto({ kind: 'chat', tabId: 'tab-B' })
  await M.page.waitForFunction(
    () => document.querySelector('.tabbar .tab.is-active .tab__title')?.textContent?.includes('查报警'),
    undefined,
    { timeout: 15_000 }
  )
  // 项目没跟着切的话,那个纠正 effect 会把 activeId 拨回项目A 的 tab —— 上面那句就等不到。
  ok((await activeProject()).includes('项目B'), `当前项目(实际 ${await activeProject()})`)
})

await check('NG3', '「需要你关注」→ 摊开助理抽屉', async () => {
  ok((await M.page.locator('html[data-butler-state="open"]').count()) === 0, '开局抽屉是收着的')
  await goto({ kind: 'butler' })
  await M.page.waitForSelector('html[data-butler-state="open"]', { timeout: 15_000 })
})

await check('NG4', '「到点了」→ 待办视图上屏,**并且那一条被选中**(不是只把面板打开)', async () => {
  await goto({ kind: 'tasks', taskId: 't-c' })
  await M.page.waitForSelector('.tasks-stage:not(.is-hidden)', { timeout: 15_000 })
  await M.page.waitForSelector('.tv-card.is-sel', { timeout: 15_000 })
  const sel = await M.page.locator('.tv-card.is-sel .tv-title').first().innerText()
  eq(sel.trim(), '看合同', '被选中的待办')
  // 详情面板跟着摊开 —— 那才是能对这条待办做点什么的地方。
  eq(await M.page.locator('.tv-detail').count(), 1, '详情面板')
})

await check('NG5', '脏载荷被挡在门口:界面纹丝不动', async () => {
  // 四种脏法:原型链上的键、缺字段、根本不是对象、字段类型不对。
  //
  // ⚠️ 最后那条(`taskId` 是个数字)是这条测试的**牙齿**:前三条即使守卫失灵也会落进渲染层
  // 那个穷尽 switch 的 `default` 里、什么都不做,断言不出区别;而 `taskId: 42` 一旦放行就会
  // 去选一条不存在的待办 —— 详情面板当场关掉、选中态消失,下面两句立刻红。
  await goto({ kind: 'constructor' })
  await goto({ kind: 'chat' })
  await goto('butler')
  await goto({ kind: 'tasks', taskId: 42 })
  // 给它一点时间"跳错"(不给的话这条测试等于什么都没验)。
  await M.page.waitForTimeout(600)
  eq((await M.page.locator('.tv-card.is-sel .tv-title').first().innerText()).trim(), '看合同', '仍选中那条待办')
  ok((await activeTabName()).includes('查报警'), `仍停在原来那段对话(实际 ${await activeTabName()})`)
})

await M.app.close()
rmSync(M.profile, { recursive: true, force: true })
report()
