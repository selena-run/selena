// 项目从 Claude 换到 Codex 之后,老对话的模型菜单按「下一句真正由谁跑」画。
//
//   ESC1  会话还开着:单子、编辑模式都是 Claude 的,钉着的模型不动,提示说还开在 Claude 上
//   ESC2  会话没了(重启过、被回收):单子、编辑模式换成 Codex 的,旧模型清掉,提示说下一句是新对话
//
// 会话还在不在、有哪些模型都由换掉的主进程回包给,不起真引擎。
// 跑法:node e2e/engine-switched-chat-probe.mjs

import { check, eq, group, has, lacks, launchApp, report, shot, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('换过引擎的老对话')

const P = projects()
const HID = 'cx-local'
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
    'selena-state.json': {
      version: 1,
      tabs: [
        {
          id: 'tb', title: '老对话', model: 'opus', effort: 'medium', mode: 'auto', projectId: 'pB', runtime: 'claude-code',
          sessionId: '11111111-2222-4333-8444-555555555555', log: [{ id: 1, kind: 'user', text: '之前用 Claude 聊的' }]
        }
      ],
      activeTabId: 'tb'
    }
  }
})
const page = M.page
await page.addInitScript(() => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))

/** 换掉主进程的两个回包再重载:`live` = 此刻活着的会话。 */
async function reloadWith(live) {
  await M.app.evaluate(({ ipcMain }, live) => {
    const put = (ch, fn) => (ipcMain.removeHandler(ch), ipcMain.handle(ch, fn))
    globalThis.__asked = []
    put('agent:live-sessions', async () => live)
    put('agent:models', async (_e, tabId, _acct, runtime) => {
      if (tabId === 'tb') globalThis.__asked.push(runtime)
      return runtime === 'codex'
        ? [{ id: '', name: 'Default', desc: 'x' }, { id: 'gpt-probe', name: 'GPT Probe', desc: 'x' }]
        : [{ id: '', name: 'Default', desc: 'x' }, { id: 'opus', name: 'Opus Probe', desc: 'x' }]
    })
  }, live)
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
}
const asked = () => M.app.evaluate(() => [...new Set(globalThis.__asked)])
/** 打开模型菜单,等到单子里出现 `name`,把菜单读出来。 */
async function openMenu(name) {
  const menu = page.locator('.picker__menu--model:visible')
  await page.locator('.picker__btn[aria-label^="模型:"]:visible').first().click()
  await menu.waitFor({ timeout: 5000 })
  await until(async () => (await menu.textContent()).includes(name), { label: `单子里有 ${name}` })
  return { all: await menu.textContent(), note: await menu.locator('.picker__menu-note').textContent() }
}

await check('ESC1', '会话还开在 Claude 上:菜单整个是 Claude 的', async () => {
  await reloadWith([{ runId: 'tb', runtime: 'claude-code' }])
  const m = await openMenu('Opus Probe')
  await shot(page, 'engine-switched-still')
  has(m.note, '还开在 Claude Code 上', '提示')
  lacks(m.all, 'GPT Probe', '单子')
  has(m.all, '智能', '编辑模式')
  eq(await asked(), ['claude-code'], '问的是哪个引擎的单子')
})

await check('ESC2', '会话没了:菜单换成 Codex 的,旧模型清掉', async () => {
  await reloadWith([])
  const m = await openMenu('GPT Probe')
  await shot(page, 'engine-switched-handover')
  has(m.note, '下一句会是一段新的对话', '提示')
  has(m.note, '换回 Claude Code', '提示里给回头路')
  lacks(m.all, 'Opus Probe', '单子')
  eq(await asked(), ['codex'], '问的是哪个引擎的单子')
  await until(async () => (await page.locator('body').textContent()).includes('之前钉着的模型「opus」'), { label: 'opus 被清掉并说明' })
})

await M.app.close()
report()
