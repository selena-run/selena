// 插件化第 3 期新开的契约,在真宿主 + 真界面上各走一遍。单测(bridge / host-runtime / integrations.test)
// 各自钉住了一层,这里补的是它们看不见的那一截:插件真在 utilityProcess 里调、主进程真收下、界面真画出来。
//
// 夹具插件 probe-contracts 声明 ui.cards / jobs / bash.policy / askpass.provider / tasks.mirror / terminal.open,
// activate 里把策略、后台任务、镜像待办一次推完,再登记一个自己占设置页的集成(settingsPage + 扩块集)。
//
//   CT1 插件运行中;镜像同步真落了一条(sync 回 added=1);后台任务出现在「秘书 → 后台任务」,标着来自插件
//   CT2 插件详情里有「权限策略」一节:红线 / 说明 / 输入步骤各一条,文案是插件给的
//   CT3 镜像待办:待办池里有、来源是插件给的名字;详情里标题是只读文本 + 「只读 ⓘ」,没有标题输入框
//   CT4 设置左栏多出插件自己那一页,上面是它的卡;唯一的集成自己占了页,「集成」页整页不画
//   CT5 设置搜索插件声明的条目 → 切到那一页、滚到 section 锚点(is-found)
//   CT6 扩块集:section / list / progress / tags 都画出来;list 项上的按钮把 itemId 送回插件
//   CT7 后台按钮跑着的时候自己 aria-busy,卡上别的按钮照常能按、结果照常回来
//   CT8 terminal.open:浮层弹出、写明来自哪个插件;点「关闭」→ 插件拿到 reason=closed;
//       命令自己退出的那次 → 浮层上写退出码,插件拿到 reason=exit、code=3
//   CT9 llm.ask 走用户给「插件」那一格挑的账号、花费记在那一格(验收第 ③ 条):探针起一个本机 http 当网关,
//       种第二个网关账号指着它、在渲染层设令牌、把「插件」格绑到它(和设置页用的同一条 IPC)。默认账号仍是
//       订阅 —— 绑定没生效的话请求根本到不了这台网关。零 token:网关回 400,CLI 当场结束。
//       判据:请求带着那个账号的令牌和它给「插件」格配的模型;台账 plugin 那行 +1;设置 → 模型「插件」行显示
//   CT10 关掉插件:那一页、权限策略、后台任务一起消失;插件起了没收的子进程(sleep)也被主进程收掉
//        (宿主登记 pid、宿主退出后主进程回收,host-children.ts —— 单测看不见宿主入口那一截接线)
//   CT11 全程渲染层没有未捕获异常
//
// 不在这里验的:attention 的 run 按钮(抽屉在秘书独立 view 里,单测 + c1d596c2 已覆盖)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/plugins-contracts-probe.mjs
// Linux 无头:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/plugins-contracts-probe.mjs

import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { check, eq, group, has, launchApp, lacks, ok, openSettings, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed, gatewayAccounts, pluginsOnly } from './seeds.mjs'

group('插件(第 3 期)—— 新契约在真宿主上')

// CT9 的假网关:记下每个请求,一律回 400(CLI 收到就结束这一趟,不重试、不花钱)。
const gwHits = []
const gw = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let model = null
    try {
      model = JSON.parse(body).model ?? null
    } catch {}
    gwHits.push({ method: req.method, path: req.url, auth: req.headers.authorization ?? '', apiKey: req.headers['x-api-key'] ?? '', model })
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'probe gateway says no' } }))
  })
})
await new Promise((r) => gw.listen(0, '127.0.0.1', r))
const GW_URL = `http://127.0.0.1:${gw.address().port}`
const GW_TOKEN = 'probe-plugin-token-e2e'
const GW_MODEL = 'probe-plugin-model'

const ID = 'probe-contracts'
const NAME = '探针契约'
const PAGE = '契约'

const MAIN = `
const fs = require('node:fs')
const path = require('node:path')
exports.activate = async (ctx) => {
  const recFile = path.join(ctx.storagePath, 'rec.json')
  const out = (k, v) => {
    let o = {}
    try { o = JSON.parse(fs.readFileSync(recFile, 'utf8')) } catch {}
    o[k] = v
    fs.writeFileSync(recFile, JSON.stringify(o))
  }
  ctx.bashPolicy.set({
    redlines: [{ id: 'danger', program: 'probe-danger', reason: '探针红线:这条会动线上' }],
    notes: [{ id: 'login', pattern: '^probe-login (\\\\S+)', note: '会登录 {1}' }]
  })
  // 故意不在 deactivate 里收:宿主退出后要靠主进程回收(CT10)。
  out('kid', require('node:child_process').spawn('sleep', ['300'], { stdio: 'ignore' }).pid)
  ctx.askpass.set([{ id: 'mfa', program: 'probe-mfa', env: 'PROBE_MFA', kind: 'mfa', host: 'probe.example' }])
  ctx.jobs.register([{ id: 'tick', name: '探针心跳', description: '每 60 分钟写一次心跳', everyMin: 60, run: () => out('job', Date.now()) }])
  const at = new Date(Date.now() + 3600e3)
  const end = new Date(at.getTime() + 1800e3)
  out('mirror', await ctx.mirror.sync({
    kind: 'probe-mtg', label: '探针会', event: true, noun: '会议', ownerName: '探针日历',
    items: [{ externalId: 'm1', title: '探针镜像会议', scheduled: at.toISOString(), scheduledEnd: end.toISOString(), tags: ['探针'], notes: '第一次的备注' }]
  }))
  const st = { picked: '', quick: 0, slow: '没跑过' }
  const card = () => ({
    integrationId: '${ID}',
    id: 'settings',
    title: '${NAME}',
    blocks: [
      { kind: 'progress', ratio: 0.5, text: '一半了' },
      { kind: 'section', title: '探针清单', anchor: 'probe-list' },
      { kind: 'list', items: [
        { id: 'it-1', title: '第一项', buttons: [{ id: 'pick', label: '选它' }] },
        { id: 'it-2', title: '第二项', sub: '第二项的说明', buttons: [{ id: 'pick', label: '选它' }] }
      ] },
      { kind: 'tags', name: 'tg', items: [{ value: '甲' }, { value: '乙' }] },
      { kind: 'note', text: '选了:' + (st.picked || '无') + ' · 快的:' + st.quick + ' · 慢的:' + st.slow }
    ],
    buttons: [
      { id: 'slow', label: '慢慢跑', background: true },
      { id: 'quick', label: '快的' },
      { id: 'term', label: '开终端' },
      { id: 'term-exit', label: '开会退出的终端' },
      { id: 'ask', label: '问模型' }
    ]
  })
  ctx.integration.register({
    name: '${NAME}',
    glyph: '契',
    settingsPage: { name: '${PAGE}', index: [{ label: '探针清单', anchor: 'probe-list', alias: 'qiyue-list' }] },
    settings: async () => card(),
    runAction: async (req) => {
      if (req.actionId === 'pick') st.picked = String(req.input && req.input.itemId)
      else if (req.actionId === 'quick') st.quick++
      else if (req.actionId === 'slow') {
        st.slow = '跑着'
        await new Promise((r) => setTimeout(r, 5000))
        st.slow = '跑完'
      } else if (req.actionId === 'term' || req.actionId === 'term-exit') {
        const opts = req.actionId === 'term'
          ? { title: '探针终端', command: 'sleep 120' }
          : { title: '探针终端', command: 'echo probe-bye; exit 3' }
        ctx.terminal.open(opts).then((r) => out(req.actionId, r), (e) => out(req.actionId, { error: String(e && e.message) }))
      } else if (req.actionId === 'ask') {
        ctx.llm.ask('探针问一句', { timeoutMs: 60000 }).then((r) => out('ask', { ok: true, text: r }), (e) => out('ask', { error: String(e && e.message) }))
      }
      return { kind: 'dialog', dialog: card() }
    }
  })
  ctx.integration.setState({ connected: true })
}
`

const seed = {
  ...defaultSeed(),
  [`plugins/${ID}/selena-plugin.json`]: {
    id: ID,
    name: NAME,
    version: '1.0.0',
    engines: { selena: '^0.1.0' },
    main: 'main.cjs',
    capabilities: ['ui.cards', 'jobs', 'bash.policy', 'askpass.provider', 'tasks.mirror', 'terminal.open', 'llm.ask'],
    egress: [],
    description: '第 3 期契约探针'
  },
  [`plugins/${ID}/main.cjs`]: MAIN,
  // 第二个网关账号指着探针的假网关,只给「插件」格配模型。默认账号不动(= 订阅)。
  'accounts.json': {
    accounts: [
      ...gatewayAccounts().accounts,
      { id: 'probe-gw', name: '探针网关', short: '探针', protocol: 'anthropic', kind: 'gateway', baseUrl: GW_URL, models: { plugin: GW_MODEL } }
    ]
  },
  // 自带插件关掉:「集成」页藏不藏、搜索命中几条,都建立在「只有这一个集成」上。
  'plugins.json': pluginsOnly([ID])
}

const A = await launchApp({ seed })
const { app, page, profile } = A
const snap = () => page.evaluate(() => window.api.plugins.list())
const stateOf = async (id) => (await snap()).plugins.find((p) => p.id === id)
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const recFile = join(profile, `plugin-data/${ID}/rec.json`)
const rec = () => (existsSync(recFile) ? JSON.parse(readFileSync(recFile, 'utf8')) : {})
const navItem = (name) => page.locator('.settings__navitem:not(.settings__navitem--hit)', { hasText: name })
const card = () => page.locator(`#set-integ-${ID}`)
const closeSettings = async () => {
  await page.keyboard.press('Escape')
  await until(() => page.locator('.settings__navitem').count().then((n) => n === 0), { label: '设置关掉' })
}
const goto = (target) =>
  app.evaluate(({ BrowserWindow }, t) => {
    BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', t)
    return true
  }, target)

await check('CT1', '插件运行中;镜像同步落了一条;后台任务挂在助理页、标着来自插件', async () => {
  await until(async () => (await stateOf(ID))?.state === 'active', { timeout: 20_000, label: `${ID} active` })
  await until(() => rec().mirror != null, { timeout: 10_000, label: 'mirror.sync 回包' })
  eq(rec().mirror.added, 1, 'sync 回的 added')
  ok(alive(rec().kid), `插件起的 sleep 活着(pid ${rec().kid})`)
  await openSettings(page, '助理')
  const row = page.locator('.butler__jobrow', { hasText: '探针心跳' })
  await row.waitFor({ timeout: 10_000 })
  has(await row.innerText(), `来自插件「${NAME}」`, '后台任务那一行')
  await closeSettings()
})

await check('CT2', '插件详情「权限策略」:红线 / 说明 / 输入步骤各一条', async () => {
  await openSettings(page, '插件')
  const row = page.locator(`[data-plugin-id="${ID}"]`)
  await row.waitFor({ timeout: 10_000 })
  await row.locator('[data-plugin-detail]').click()
  const pol = row.locator('[data-plugin-contrib="policy"]')
  await pol.waitFor({ timeout: 10_000 })
  eq(await pol.locator('[data-policy-kind="redline"]').count(), 1, '红线条数')
  eq(await pol.locator('[data-policy-kind="note"]').count(), 1, '说明条数')
  eq(await pol.locator('[data-policy-kind="askpass"]').count(), 1, '输入步骤条数')
  const t = await pol.innerText()
  has(t, '探针红线:这条会动线上', '红线的 reason')
  has(t, 'PROBE_MFA_HELPER', '输入步骤的 helper 变量名')
  await shot(page, 'plugins-contracts-policy')
  await closeSettings()
})

await check('CT3', '镜像待办:待办池里有;详情里标题只读', async () => {
  const snapT = await page.evaluate(() => window.api.tasks.list())
  const t = snapT.tasks.find((x) => x.title === '探针镜像会议')
  ok(t, `待办池里有「探针镜像会议」(实际 ${snapT.tasks.length} 条)`)
  eq(t.mirror?.ownerName, '探针日历', 'mirror.ownerName')
  await goto({ kind: 'tasks', taskId: t.id })
  await page.waitForSelector('.tv-detail', { timeout: 15_000 })
  await until(() => page.locator('.tv-detail .tv-title-ro').count().then((n) => n === 1), { label: '只读标题', timeout: 10_000 })
  has(await page.locator('.tv-detail .tv-title-ro').innerText(), '探针镜像会议', '只读标题')
  eq(await page.locator('.tv-detail .tv-d-ro').count(), 1, '「只读 ⓘ」')
  eq(await page.locator('.tv-detail .tv-title-in').count(), 0, '标题输入框')
  await shot(page, 'plugins-contracts-mirror')
})

await check('CT4', `设置左栏多出「${PAGE}」页;唯一的集成自己占了页,「集成」页就不画`, async () => {
  await openSettings(page)
  await navItem(PAGE).first().waitFor({ timeout: 10_000 })
  const names = await page.locator('.settings__navitem:not(.settings__navitem--hit)').allInnerTexts()
  const i = names.indexOf(PAGE)
  ok(i >= 0, `左栏有「${PAGE}」(实际 ${JSON.stringify(names)})`)
  eq(names.indexOf('集成'), -1, `「集成」页(左栏 ${JSON.stringify(names)})`)
  await navItem(PAGE).first().click()
  await until(async () => (await card().count()) === 1 && (await card().innerText()).includes('探针清单'), { label: '那一页上是插件的卡', timeout: 10_000 })
})

await check('CT5', '设置搜索插件声明的条目 → 切页、滚到 section 锚点', async () => {
  // 先切走,证明跳转真换了页。
  await navItem('通用').first().click()
  await until(() => card().count().then((n) => n === 0), { label: '切走后卡不在' })
  await page.locator('.settings__search').fill('qiyue-list')
  const hit = page.locator('.settings__navitem--hit')
  await hit.first().waitFor({ timeout: 5_000 })
  eq(await hit.count(), 1, '命中条数')
  has(await hit.first().innerText(), PAGE, '命中项写着落在哪一页')
  await hit.first().click()
  const anchor = page.locator(`[id="integ:${ID}:probe-list"]`)
  await anchor.waitFor({ timeout: 5_000 })
  await until(() => anchor.evaluate((el) => el.classList.contains('is-found')), { label: 'section 标上 is-found', timeout: 3_000 })
  eq(await page.locator('.settings__navitem.is-active').innerText(), PAGE, '左栏选中的页')
})

await check('CT6', '扩块集画出来;list 项上的按钮把 itemId 送回插件', async () => {
  const c = card()
  eq(await c.locator('.integ-section').count(), 1, 'section')
  eq(await c.locator('.integ-progress').count(), 1, 'progress')
  eq(await c.locator('.integ-tag').count(), 2, 'tags 两枚')
  const items = c.locator('.integ-list__i')
  eq(await items.count(), 2, 'list 两项')
  await items.nth(1).locator('button', { hasText: '选它' }).click()
  await until(async () => (await c.innerText()).includes('选了:it-2'), { label: '插件收到 itemId=it-2', timeout: 5_000 })
  await shot(page, 'plugins-contracts-blocks')
})

await check('CT7', '后台按钮跑着:自己 aria-busy,别的按钮照常能按', async () => {
  const c = card()
  const slow = c.locator('button', { hasText: '慢慢跑' })
  await slow.click()
  await until(async () => (await slow.getAttribute('aria-busy')) === 'true', { label: '慢慢跑 aria-busy', timeout: 3_000 })
  await c.locator('button', { hasText: '快的' }).click()
  await until(async () => (await c.innerText()).includes('快的:1'), { label: '快的那一趟回来了', timeout: 3_000 })
  // 「快的」回来的时候慢的还在跑:证明不是排在慢的后面。
  eq(await slow.getAttribute('aria-busy'), 'true', '快的回来时慢慢跑还忙着')
  has(await c.innerText(), '慢的:跑着', '卡上慢的状态')
  await until(async () => (await c.innerText()).includes('慢的:跑完'), { label: '慢的跑完', timeout: 10_000 })
  ok((await slow.getAttribute('aria-busy')) !== 'true', '跑完后不再 aria-busy')
})

await check('CT8', 'terminal.open:浮层写明来源;关掉 → closed;命令自己退出 → exit/3', async () => {
  const c = card()
  await c.locator('button', { hasText: /^开终端$/ }).click()
  const ov = page.locator(`[data-plugin-terminal="${ID}"]`)
  await ov.waitFor({ timeout: 10_000 })
  has(await ov.getAttribute('aria-label'), `来自插件「${NAME}」`, '浮层的可访问名')
  has(await ov.innerText(), `插件「${NAME}」打开的`, '浮层说明')
  await shot(page, 'plugins-contracts-terminal')
  await ov.locator('[data-plugin-terminal-close]').click()
  await until(() => ov.count().then((n) => n === 0), { label: '浮层收起' })
  await until(() => rec().term != null, { label: 'open() 回包', timeout: 10_000 })
  eq(rec().term.reason, 'closed', '关掉时 reason')

  await c.locator('button', { hasText: '开会退出的终端' }).click()
  await ov.waitFor({ timeout: 10_000 })
  await until(() => ov.locator('[data-plugin-terminal-exit]').count().then((n) => n === 1), { label: '浮层上写出退出', timeout: 10_000 })
  eq(await ov.locator('[data-plugin-terminal-exit]').getAttribute('data-plugin-terminal-exit'), '3', '浮层上的退出码')
  await until(() => rec()['term-exit'] != null, { label: 'open() 回包(退出那次)', timeout: 10_000 })
  eq(rec()['term-exit'].reason, 'exit', '自己退出时 reason')
  eq(rec()['term-exit'].code, 3, '退出码')
  await ov.locator('[data-plugin-terminal-close]').click()
  await until(() => ov.count().then((n) => n === 0), { label: '浮层收起(退出那次)' })
})

await check('CT9', 'llm.ask 走「插件」格绑的账号,花费记在那一格', async () => {
  const spendOf = () => page.evaluate(async () => (await window.api.model.spend()).plugin ?? [])
  const calls = (rows) => rows.reduce((n, r) => n + r.calls, 0)
  const before = calls(await spendOf())
  eq(gwHits.length, 0, '绑定之前假网关一个请求都没收到')
  await page.evaluate(async ([id, tok]) => {
    await window.api.account.setToken(id, tok)
    await window.api.slotBindings.patch('plugin', { accountId: id })
  }, ['probe-gw', GW_TOKEN])
  const c = card()
  await c.locator('button', { hasText: '问模型' }).click()
  await until(() => rec().ask != null, { label: 'llm.ask 回包', timeout: 60_000 })
  const hits = gwHits.filter((h) => h.method === 'POST' && h.path.startsWith('/v1/messages'))
  ok(hits.length > 0, `假网关收到了 /v1/messages(实际 ${JSON.stringify(gwHits.map((h) => `${h.method} ${h.path}`))})`)
  ok(hits.some((h) => h.model === GW_MODEL), `请求的模型是这个账号给「插件」格配的(实际 ${JSON.stringify(hits.map((h) => h.model))})`)
  ok(hits.every((h) => h.auth === `Bearer ${GW_TOKEN}`), `请求带着这个账号的令牌(实际 ${JSON.stringify(hits.map((h) => h.auth))})`)
  await until(async () => calls(await spendOf()) === before + 1, { label: '台账 plugin 那行 +1', timeout: 10_000 })
  await navItem('模型').first().click()
  const row = page.locator('.slot', { has: page.locator('.slot__name', { hasText: /^插件$/ }) })
  await row.waitFor({ timeout: 10_000 })
  await until(async () => (await row.locator('.slot__spend').count()) === 1, { label: '「插件」行显示用量', timeout: 10_000 })
  has(await row.locator('.slot__spend').innerText(), `${before + 1} 次`, '「插件」行的次数')
  ok(await row.evaluate((el) => el.classList.contains('is-pinned')), '「插件」行是绑定了账号的样子')
  await shot(page, 'plugins-contracts-llm-spend')
})

await check('CT10', '关掉插件:那一页、权限策略、后台任务一起消失', async () => {
  await navItem('插件').first().click()
  const row = page.locator(`[data-plugin-id="${ID}"]`)
  await row.waitFor({ timeout: 10_000 })
  await row.locator('input[type=checkbox]').first().uncheck()
  await until(async () => (await stateOf(ID))?.state === 'disabled', { label: `${ID} disabled` })
  await until(() => navItem(PAGE).count().then((n) => n === 0), { label: `「${PAGE}」页消失` })
  const st = await stateOf(ID)
  ok(!st.contributions?.policy, `快照里不再有策略(${JSON.stringify(st.contributions?.policy ?? null)})`)
  await navItem('助理').first().click()
  await page.locator('.butler__jobrow').first().waitFor({ timeout: 10_000 })
  lacks((await page.locator('.butler__jobrow').allInnerTexts()).join('\n'), '探针心跳', '后台任务列表')
  await closeSettings()
  await until(() => !alive(rec().kid), { timeout: 5_000, label: `插件留下的 sleep(pid ${rec().kid})被收掉` })
})

await check('CT11', '渲染层没有未捕获异常', async () => {
  await sleep(200)
  eq(A.pageErrors.length, 0, `pageErrors(${A.pageErrors.map((e) => e.message ?? e).join(' | ')})`)
})

await app.close()
gw.close()
if (rec().kid && alive(rec().kid)) process.kill(rec().kid, 'SIGKILL')
report()
