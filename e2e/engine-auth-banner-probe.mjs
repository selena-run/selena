// 登录失效时说的是哪个引擎,由那段对话的引擎定。
//
//   EAB1  停在 Codex 项目、本机没登录 Claude:不查 Claude 登录、不挂「Claude 账号没连上」、不问 Claude 额度
//   EAB2  Codex 登录失效:不弹 Claude 登录框,挂一条说 Codex 的横幅,按钮落到「节点」页
//   EAB3  切到 Claude 项目:才查一次登录并挂 Claude 那条,Codex 那条不跟过来;开始问 Claude 额度
//   EAB4  切回 Codex 项目:Claude 那条收起、Codex 那条还在;Codex 跑通一轮后自己收起
//
// 跑法:node e2e/engine-auth-banner-probe.mjs

import { check, eq, group, has, launchApp, ok, pushAgentEvent, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('登录横幅跟着引擎走')

const P = projects()
const HID = 'cx-local'
const tab = (id, projectId) => ({ id, title: id, model: '', effort: 'medium', mode: 'manual', projectId, sessionId: null, log: [] })
const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, projects: P.registry.projects.map((p) => (p.id === 'pB' ? { ...p, harnessId: HID } : p)), currentProjectId: 'pB' },
    'harnesses.json': {
      harnesses: [
        { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local', builtin: true },
        { id: HID, name: '我的 Codex', runtime: 'codex', location: 'local' }
      ]
    },
    'selena-state.json': { version: 1, tabs: [tab('ta', 'pA'), tab('tb', 'pB')], activeTabId: 'tb' }
  }
})
const page = M.page
await M.app.evaluate(({ ipcMain }) => {
  globalThis.__n = { precheck: 0, usage: 0 }
  const put = (ch, fn) => (ipcMain.removeHandler(ch), ipcMain.handle(ch, fn))
  put('auth:precheck', async () => ((globalThis.__n.precheck += 1), { likelyLoggedIn: false }))
  put('agent:usage', async () => ((globalThis.__n.usage += 1), null))
})
// 换掉主进程那两个口子之后重载一次:要数的是「一启动就停在 Codex 项目」时发了几次。
await page.addInitScript(() => {
  localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB']))
  localStorage.removeItem('selena:usage')
})
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const asked = () => M.app.evaluate(() => ({ ...globalThis.__n }))
const banners = () => page.evaluate(() => [...document.querySelectorAll('.heal')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.textContent.replace(/\s+/g, ' ').trim()))
const modalOpen = () => page.evaluate(() => !!document.querySelector('.loginmodal'))
const goto = (name) => page.locator('.ptabs__tab', { hasText: name }).click()

await check('EAB1', 'Codex 项目:不查 Claude 登录、不挂 Claude 横幅、不问 Claude 额度', async () => {
  await until(async () => /项目B/.test(await page.locator('.ptabs__tab.is-active, .ptabs__tab[aria-selected="true"]').first().textContent()), { label: '停在项目B' })
  await sleep(2500)
  eq(await asked(), { precheck: 0, usage: 0 }, '主进程被问的次数')
  eq(await banners(), [], '横幅')
})

await check('EAB2', 'Codex 登录失效:不弹 Claude 登录框,横幅说的是 Codex,按钮落到「节点」页', async () => {
  await pushAgentEvent(M.app, { kind: 'auth-required', runId: 'tb', runtime: 'codex' })
  await until(async () => (await banners()).length === 1, { label: 'Codex 横幅' })
  const [b] = await banners()
  has(b, 'Codex 没登录', '横幅')
  has(b, '我的 Codex', '点名到节点')
  ok(!/Claude/.test(b), `横幅里不该有 Claude:${b}`)
  ok(!(await modalOpen()), '不该弹 Claude 登录框')
  await shot(page, 'engine-auth-banner-codex')
  await page.locator('.heal__btn', { hasText: '去「节点」页' }).click()
  await page.waitForSelector('#set-harness-list', { timeout: 5000 })
  await page.keyboard.press('Escape')
  await until(async () => !(await page.locator('#set-harness-list').count()), { label: '设置关上' })
})

await check('EAB3', '切到 Claude 项目:查一次登录、挂 Claude 那条;Codex 那条不跟过来', async () => {
  await goto('项目A')
  await until(async () => (await banners()).some((t) => t.includes('Claude 账号没连上')), { label: 'Claude 横幅' })
  eq((await banners()).length, 1, '只有这一条')
  const n = await asked()
  eq(n.precheck, 1, '只查一次登录')
  ok(n.usage >= 1, 'Claude 项目上开始问额度')
})

await check('EAB4', '切回 Codex 项目:Claude 那条收起;跑通一轮后 Codex 那条自己收起', async () => {
  await goto('项目B')
  await until(async () => (await banners()).every((t) => !t.includes('Claude 账号')), { label: 'Claude 横幅收起' })
  eq((await banners()).length, 1, 'Codex 那条还在')
  await pushAgentEvent(M.app, { kind: 'usage', runId: 'tb', turnTokens: 1200, sessionTokens: 1200, contextTokens: 1200 })
  await until(async () => (await banners()).length === 0, { label: 'Codex 横幅收起' })
})

await M.app.close()
report()
