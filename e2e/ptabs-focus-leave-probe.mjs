// 点过项目标签、再用前缀键切走 —— 旧标签上不许留着焦点环(用户 2026-12-28 截图报的)。
//
// 点标签后焦点停在那颗按钮上,鼠标点的不画环;接着按任意键,Chromium 就把它改判成
// :focus-visible,环亮在旧标签上,而高亮已经到了新标签。
//   PF0  光标在输入框里直接 ⌥M p 3:光标跟到 B 的输入框
//   PF1  点项目A → ⌥M p 3 切到项目B:标签条上没有任何一颗按钮拿着焦点,光标在 B 的输入框里
//   PF2  点**当前**项目那枚:pid 不变,光标同样进输入框(不留在按钮上)
//   PF3  切换前焦点不在标签条、也不在输入框(人在别处):不许把光标抢进输入框
//
// 按键走 sendInputEvent:前缀键在主进程的 before-input-event 上拦,page.keyboard 不经过它。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/ptabs-focus-leave-probe.mjs

import { launchApp, api, group, check, report, eq, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('点过项目标签再用前缀键切走 —— 焦点不留在旧标签上')

const P = projects()
const tab = (id, projectId) => ({ id, title: `对话 ${id}`, model: '', effort: 'medium', mode: 'manual', projectId, sessionId: null, log: [] })

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    'selena-state.json': { version: 1, tabs: [tab('t1', 'pA'), tab('t2', 'pB')], activeTabId: 't1' }
  }
})
const { page } = M
await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)

const cur = () => api(page, () => window.api.project.list().then((l) => l.currentProjectId))
const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
const press = async (keyCode, code, modifiers = []) => {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(120)
}
const leaderProject = async (n) => {
  await press('m', 'KeyM', ['alt'])
  await press('p', 'KeyP')
  await press(String(n), `Digit${n}`)
}
const clickTab = (id) => page.locator(`.ptabs [data-flip="${id}"] .ptabs__pick`).click()
/** 焦点在谁身上:标签条上的按钮记 `ptab:<id>`(带 `!` = 环亮着),当前输入框记 `composer`。 */
const focusAt = () =>
  page.evaluate(() => {
    const a = document.activeElement
    const t = a?.closest('.ptabs [data-pid]')
    if (t) return `ptab:${t.getAttribute('data-pid')}${a.matches(':focus-visible') ? '!' : ''}`
    if (a?.matches('textarea.chat__input[data-active="true"]')) return 'composer'
    return a?.className || a?.tagName || ''
  })
const active = (id) => page.waitForSelector(`.ptabs [data-flip="${id}"].is-active`, { timeout: 5_000 })

await check('PF0', '光标在输入框里切项目:跟到新项目的输入框', async () => {
  await page.locator('textarea.chat__input[data-active="true"]').click()
  await leaderProject(3)
  await active('pB')
  await sleep(400)
  eq(await focusAt(), 'composer', '切走后的焦点')
})

await check('PF1', '点项目A → ⌥M p 3 到项目B:旧标签不留焦点', async () => {
  await page.locator('.ptabs__tab--daily').click()
  await page.waitForSelector('.ptabs__tab--daily.is-active', { timeout: 5_000 })
  await sleep(400)
  eq(await focusAt(), 'composer', '点「日常」(它一条对话都没有,现建一条)之后的焦点')
  await clickTab('pA')
  await active('pA')
  await sleep(400)
  const afterClick = await focusAt()
  await leaderProject(3)
  await until(async () => (await cur()) === 'pB', { timeout: 4_000, label: '⌥M p 3 没切到项目B(前置条件)' })
  await active('pB')
  await sleep(400)
  eq(`${afterClick} → ${await focusAt()}`, 'composer → composer', '点完 → 切走后的焦点')
})

await check('PF2', '点当前项目那枚:光标进输入框', async () => {
  const was = await cur()
  await clickTab(was)
  await sleep(300)
  eq(await cur(), was, 'pid 没变')
  eq(await focusAt(), 'composer', '点完的焦点')
})

await check('PF3', '人在别处时切项目:不抢光标', async () => {
  await page.locator('.titlebar__butler-btn').evaluate((el) => el.focus())
  const before = await focusAt()
  const to = (await cur()) === 'pB' ? ['pA', 2] : ['pB', 3]
  await leaderProject(to[1])
  await active(to[0])
  await sleep(400)
  eq(await focusAt(), before, '切完焦点还在原处')
})

await M.app.close()
report()
