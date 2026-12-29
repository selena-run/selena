// 第三方插件样例 plugins/public/hello 走一遍**第三方作者会走的那条路**:设置 → 插件管理 → ⋯ →「添加本地开发目录…」
// 选中仓库里那个目录(免构建,原样加载),在真宿主 + 真设置页上看它说的几件事都成立。
// 单测(plugins/public/hello/hello.test.ts)用假 ctx 钉住插件自己的逻辑;这里补的是它看不见的那一截:
// 清单真被 Selena 收下、main.cjs 真在 utilityProcess 里 require 得起来、声明式卡真画出来、按回车真交回插件。
//
//   HP1 「添加本地开发目录」→ 同意卡写「添加本地目录」、列出 tools / ui.cards、写明不联网 → 点下去,hello 运行中,
//       来源是「本地目录」,目录就是仓库里那一份(没被拷走)
//   HP2 插件详情:会话工具 greet,标「只读」
//   HP3 设置左栏多出「Hello」页,上面是它的卡;填称呼按回车(submitOnEnter)→ 卡上回「已保存」,
//       值真落进 plugin-data/hello/config.json(不是仓库目录)
//   HP4 设置搜索插件声明的条目 → 切到那一页、滚到 section 锚点
//   HP5 全程渲染层没有未捕获异常
//
// 不在这里验的:模型真调 greet(要烧 token;代理 MCP 那一跳由 bridge.test / integrations-probe 覆盖,greet 本身由单测覆盖)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/hello-plugin-probe.mjs
// Linux 无头:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/hello-plugin-probe.mjs

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, eq, group, has, launchApp, ok, openSettings, pluginsMenu, report, shot, until } from './harness.mjs'
import { defaultSeed, pluginsOnly } from './seeds.mjs'

group('第三方插件样例 hello —— 本地开发目录加载')

const ID = 'hello'
const HELLO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../plugins/public/hello')
if (!existsSync(join(HELLO_DIR, 'selena-plugin.json'))) throw new Error(`样例不在:${HELLO_DIR}`)

const seed = {
  ...defaultSeed(),
  // 自带插件一律关掉:「设置左栏多出一页」「搜索命中一条」都建立在「只有 hello 这一个集成」上。
  'plugins.json': pluginsOnly([])
}

const A = await launchApp({ seed })
const { app, page, profile } = A
const snap = () => page.evaluate(() => window.api.plugins.list())
const stateOf = async (id) => (await snap()).plugins.find((p) => p.id === id)
const row = () => page.locator(`[data-plugin-id="${ID}"]`)
const navItem = (name) => page.locator('.settings__navitem:not(.settings__navitem--hit)', { hasText: name })
const card = () => page.locator(`#set-integ-${ID}`)
const cfgFile = join(profile, `plugin-data/${ID}/config.json`)

await check('HP1', '「添加本地开发目录」→ 同意卡 → hello 运行中,来源是本地目录', async () => {
  await openSettings(page, '插件')
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, HELLO_DIR)
  await pluginsMenu(page, 'dev')
  const consent = page.locator(`[data-plugin-consent="${ID}"]`)
  await consent.waitFor({ timeout: 10_000 })
  const t = await consent.innerText()
  has(t, '要添加本地目录 Hello 示例 0.1.1', '同意卡标题')
  has(t, 'tools', '同意卡列出能力 tools')
  has(t, 'ui.cards', '同意卡列出能力 ui.cards')
  has(t, '不联网', '同意卡写明不联网')
  await shot(page, 'hello-plugin-consent')
  await consent.locator('.lsp__consent-acts button', { hasText: '添加本地目录' }).click()
  await until(async () => (await stateOf(ID))?.state === 'active', { timeout: 20_000, label: 'hello active' })
  const p = await stateOf(ID)
  eq(p.source, 'dev', '来源')
  eq(resolve(p.dir), HELLO_DIR, '目录就是仓库里那一份')
  ok(!existsSync(join(profile, `plugins/${ID}`)), '没被拷进 plugins/(本地目录原地加载)')
})

await check('HP2', '插件详情:会话工具 greet(只读)', async () => {
  await row().waitFor({ timeout: 10_000 })
  await row().locator('[data-plugin-detail]').click()
  const tools = row().locator('[data-plugin-contrib="tools"]')
  await tools.waitFor({ timeout: 10_000 })
  const t = await tools.innerText()
  has(t, 'greet', '工具名')
  has(t, '只读', '读写分类')
})

await check('HP2b', '「Hello」页在左栏「插件」组里(接在「插件管理」后面 —— 市场 12-21 起并进了插件管理);详情页上「设置」一点就切过去', async () => {
  await navItem('Hello').first().waitFor({ timeout: 10_000 })
  // 左栏按 DOM 顺序读:组标题和页名交错。「插件」组 = 「插件管理」+ 各插件页,「集成」兜底页不在了。
  const seq = await page.locator('.settings__nav > .settings__navgroup, .settings__nav > .settings__navitem').evaluateAll((els) =>
    els.map((e) => (e.classList.contains('settings__navgroup') ? `#${e.textContent}` : e.textContent))
  )
  const g = seq.indexOf('#插件')
  ok(g >= 0, `左栏有「插件」组(实际 ${JSON.stringify(seq)})`)
  eq(JSON.stringify(seq.slice(g + 1, g + 3)), JSON.stringify(['插件管理', 'Hello']), '「插件」组前两页')
  eq(seq.indexOf('插件市场'), -1, `「插件市场」不再单独一页(左栏 ${JSON.stringify(seq)})`)
  eq(seq.indexOf('集成'), -1, `「集成」页(左栏 ${JSON.stringify(seq)})`)
  const conn = seq.slice(seq.indexOf('#连接') + 1, seq.findIndex((x, i) => i > seq.indexOf('#连接') && x.startsWith('#')))
  ok(!conn.includes('插件管理') && !conn.includes('Hello'), `「连接」组里不再有插件(实际 ${JSON.stringify(conn)})`)
  await shot(page, 'hello-plugin-nav')
  await row().locator(`[data-plugin-open-page="${ID}"]`).click()
  await until(async () => (await page.locator('.settings__navitem.is-active').innerText()) === 'Hello' && (await card().count()) === 1, {
    label: '切到 Hello 页',
    timeout: 10_000
  })
})

await check('HP3', '设置左栏「Hello」页;填称呼按回车 → 已保存、落进 plugin-data', async () => {
  await navItem('Hello').first().waitFor({ timeout: 10_000 })
  await navItem('Hello').first().click()
  // 卡先以「读取中…」出现,插件的 settings() 回来才换成内容 —— 只等 count 会读到占位(变异实测踩过)。
  await until(async () => (await card().count()) === 1 && (await card().innerText()).includes('mcp__plugin_hello__greet'), {
    label: 'Hello 页上是插件的卡(写着工具全名)',
    timeout: 10_000
  })
  const input = card().locator('input[type=text]').first()
  await input.fill('云海')
  await input.press('Enter')
  await until(async () => (await card().innerText()).includes('已保存'), { label: '卡上回「已保存」', timeout: 10_000 })
  ok(existsSync(cfgFile), 'plugin-data/hello/config.json 存在')
  eq(JSON.parse(readFileSync(cfgFile, 'utf8')).name, '云海', '落盘的称呼')
  ok(!existsSync(join(HELLO_DIR, 'config.json')), '仓库里的插件目录没被写')
  await shot(page, 'hello-plugin-settings')
})

await check('HP4', '设置搜索插件声明的条目 → 切页、滚到锚点', async () => {
  await navItem('通用').first().click()
  await until(() => card().count().then((n) => n === 0), { label: '切走后卡不在' })
  await page.locator('.settings__search').fill('Hello 示例的称呼')
  const hit = page.locator('.settings__navitem--hit')
  await hit.first().waitFor({ timeout: 5_000 })
  eq(await hit.count(), 1, '命中条数')
  await hit.first().click()
  const anchor = page.locator(`[id="integ:${ID}:name"]`)
  await anchor.waitFor({ timeout: 5_000 })
  await until(() => anchor.evaluate((el) => el.classList.contains('is-found')), { label: 'section 标上 is-found', timeout: 3_000 })
  eq(await page.locator('.settings__navitem.is-active').innerText(), 'Hello', '左栏选中的页')
})

await check('HP5', '渲染层没有未捕获异常', async () => {
  eq(A.pageErrors.length, 0, `pageErrors(${A.pageErrors.map((e) => e.message ?? e).join(' | ')})`)
})

await app.close()
report()
