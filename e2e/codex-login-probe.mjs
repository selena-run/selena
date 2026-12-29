// ─────────────────────────────────────────────────────────────────────────────
// Codex 订阅账号的登录入口(多引擎方案 §4.7)—— 真实桌面 Selena,对面是一份**假 codex**
// ─────────────────────────────────────────────────────────────────────────────
//
// 真登录要一个 ChatGPT 账号和浏览器授权,探针做不了;这里验的是 Selena 这一侧整条路:
// 设置页问状态 → 点「登录」→ 应用内终端盖在设置弹窗**上面**、键盘输入进得去 → 命令退出 → 状态自己变。
// 假 codex 的 `login status` 照抄 0.179.0 实测的形状(写 stderr、先来一行 WARNING、没登录退出码 1)。
//
// 设了 `SELENA_CODEX_REAL_BIN` 时再拿真二进制核一次「没登录」(HOME 在临时 profile 里,不碰真的 ~/.codex)。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/codex-login-probe.mjs

import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, group, has, launchApp, ok, openSettings, report, shot, skip, until } from './harness.mjs'
import { modelConfig } from './seeds.mjs'
import { trackTemp } from './cleanup.mjs'

const REAL = process.env.SELENA_CODEX_REAL_BIN

// 目录名带空格:登录命令要经 shell,引号漏了这里就红。
const dir = trackTemp(mkdtempSync(join(tmpdir(), 'selena e2e codex-')))
const fake = join(dir, 'codex')
writeFileSync(
  fake,
  `#!/bin/sh
F="${dir}/logged-in"
case "$*" in
  --version) echo "codex-cli 0.179.0" ;;
  "login status")
    echo "WARNING: proceeding, even though we could not create PATH aliases" >&2
    if [ -f "$F" ]; then echo "Logged in using ChatGPT" >&2; else echo "Not logged in" >&2; exit 1; fi ;;
  login) printf 'FAKE-LOGIN code: '; read code; [ "$code" = "e2e-ok" ] && touch "$F" ;;
  *) exit 2 ;;
esac
`
)
chmodSync(fake, 0o755)

const seed = {
  'model-config.json': modelConfig(),
  'accounts.json': {
    accounts: [
      { id: 'subscription', name: 'Claude 订阅', short: '订阅', protocol: 'anthropic', kind: 'subscription', models: {} },
      { id: 'codex-sub', name: 'codex 订阅', short: 'codex', protocol: 'openai', kind: 'subscription', models: {} }
    ]
  }
}

const block = (page, rt = 'codex') => page.locator(`[data-engine="${rt}"]`)
const radio = (page, rt, name) => block(page, rt).locator('.ea__row').filter({ has: page.locator('.ea__acct', { hasText: new RegExp(`^${name}$`) }) }).locator('input[type=radio]')
const waitState = (page, s) => page.locator(`[data-engine="codex"][data-login="${s}"]`).waitFor({ timeout: 10_000 })

async function withApp(bin, fn) {
  process.env.SELENA_CODEX_BIN = bin
  const { app, page } = await launchApp({ seed })
  try {
    await openSettings(page, '模型')
    await fn(page)
  } finally {
    await app.close()
  }
}

group('Codex 登录入口')

await withApp(fake, async (page) => {
  await check('LG1', 'Codex 那块不用点「编辑」就看得到「还没登录」和「登录」;账号列在各自的引擎下面', async () => {
    await waitState(page, 'out')
    has(await block(page).innerText(), '还没登录')
    const names = async (rt) => (await block(page, rt).locator('.ea__acct').allInnerTexts()).join(' / ')
    ok((await names('codex')) === 'codex 订阅', `Codex 块:${await names('codex')}`)
    ok((await names('claude-code')) === 'Claude 订阅', `Claude 块:${await names('claude-code')}`)
    await shot(page, 'codex-login-out')
  })
  await check('LG2', '点「登录」:终端盖在设置弹窗上面,写明是 Selena 开的、不是插件', async () => {
    await block(page).getByRole('button', { name: '登录', exact: true }).click()
    const modal = page.locator('[data-plugin-terminal]')
    await modal.locator('.xterm-screen').waitFor({ timeout: 10_000 })
    const onTop = await page.evaluate(() => {
      const r = document.querySelector('[data-plugin-terminal] .xterm-screen').getBoundingClientRect()
      return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('[data-plugin-terminal]')
    })
    ok(onTop, '终端中心点命中的是终端浮层')
    const text = await modal.innerText()
    has(text, '登录 Codex')
    ok(!text.includes('插件'), '文案里不提插件')
    await page.waitForFunction(() => document.querySelector('[data-plugin-terminal] .xterm-rows')?.textContent?.includes('FAKE-LOGIN'), null, { timeout: 10_000 })
    await shot(page, 'codex-login-term')
  })
  await check('LG3', '在终端里输完、命令退出:那一行自己变成已登录', async () => {
    await page.locator('[data-plugin-terminal] .xterm-screen').click()
    await page.keyboard.type('e2e-ok')
    await page.keyboard.press('Enter')
    await waitState(page, 'in')
    has(await block(page).innerText(), '官方登录 · 已登录')
    await page.locator('[data-plugin-terminal-close]').click()
    await page.locator('[data-plugin-terminal]').waitFor({ state: 'detached', timeout: 5_000 })
    ok(await block(page).isVisible(), '关掉终端后设置弹窗还在')
    await shot(page, 'codex-login-in')
  })
  await check('LG12', '添加账号:官方登录排第一、已有就变灰;填 API key 建出来列在 Codex 下面,不抢默认', async () => {
    await block(page).getByRole('button', { name: '＋ 添加账号' }).click()
    const form = block(page).locator('.ea__form')
    const segs = form.locator('.segmented__btn')
    ok((await segs.first().innerText()) === 'ChatGPT 官方登录 · 已添加' && (await segs.first().isDisabled()), `第一档:${await segs.first().innerText()}`)
    await form.getByLabel('名字').fill('办公网关')
    await form.getByLabel('服务地址').fill('https://gw.example.com/v1')
    await form.scrollIntoViewIfNeeded()
    await shot(page, 'codex-add-account')
    await form.getByRole('button', { name: '添加', exact: true }).click()
    await radio(page, 'codex', '办公网关').waitFor({ timeout: 5_000 })
    ok(!(await radio(page, 'codex', '办公网关').isChecked()) && (await radio(page, 'codex', 'codex 订阅').isChecked()), '默认账号还是原来那个')
    const made = await page.evaluate(async () => (await window.api.account.list()).find((a) => a.name === '办公网关'))
    ok(made?.protocol === 'openai' && made?.baseUrl === 'https://gw.example.com/v1', JSON.stringify(made))
    await shot(page, 'codex-added')
    await radio(page, 'codex', '办公网关').click()
    await until(() => radio(page, 'codex', '办公网关').isChecked(), { label: '默认账号换过去' })
  })
  await check('LG13', 'Claude 的登录框从设置里打开,盖在设置弹窗上面', async () => {
    await block(page, 'claude-code').getByRole('button', { name: '编辑' }).click()
    await block(page, 'claude-code').getByRole('button', { name: '登录 / 换个账号登录' }).click()
    await page.locator('.loginmodal').waitFor({ timeout: 5_000 })
    const onTop = await page.evaluate(() => {
      const r = document.querySelector('.loginmodal').getBoundingClientRect()
      return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.loginmodal')
    })
    ok(onTop, '登录框中心点命中的是登录框')
    await shot(page, 'claude-login-from-settings')
  })
})

group('默认引擎和后台功能选 Codex')

await withApp(fake, async (page) => {
  const def = (rt) => block(page, rt).locator('.ea__default')
  const slot = (name) => page.locator('#set-slots .slot').filter({ has: page.locator('.slot__name', { hasText: new RegExp(`^\\s*${name}\\s*$`) }) })
  const acct = (name) => slot(name).locator('.slot__acct .picker__btn')
  const waitText = (loc, text) => loc.filter({ hasText: text }).first().waitFor({ timeout: 5_000 })

  await check('LG5', 'Codex 设为默认引擎:本机登记出一台 Codex 节点当默认,后台各格跟着换', async () => {
    await waitText(acct('助理'), '订阅')
    await def('codex').click()
    await waitText(acct('助理'), 'codex')
    await waitText(acct('判断要不要回'), 'codex')
    const nodes = await page.evaluate(async () => (await window.api.harness.list()).filter((h) => h.isDefault).map((h) => [h.runtime, h.location]))
    ok(JSON.stringify(nodes) === '[["codex","local"]]', `默认节点:${JSON.stringify(nodes)}`)
    ok((await def('codex').getAttribute('aria-pressed')) === 'true' && (await def('claude-code').getAttribute('aria-pressed')) === 'false', '按下的是 Codex 那颗')
    await def('codex').scrollIntoViewIfNeeded()
    await shot(page, 'codex-global-default')
  })
  await check('LG6', '助理单独选回 Claude:只有这一格变,存下来的是引擎 + 账号;恢复跟随又回到 Codex', async () => {
    await acct('助理').click()
    await shot(page, 'codex-slot-menu')
    await page.locator('.picker__opt').filter({ has: page.locator('.picker__opt-name', { hasText: 'Claude 订阅' }) }).click()
    await waitText(acct('助理'), '订阅')
    await waitText(acct('判断要不要回'), 'codex')
    const saved = await page.evaluate(async () => (await window.api.slotBindings.list()).butler)
    ok(saved?.runtime === 'claude-code' && saved?.accountId === 'subscription', `槽位里存的:${JSON.stringify(saved)}`)
    await shot(page, 'codex-slots')
    await slot('助理').locator('.slot__unpin').click()
    await waitText(acct('助理'), 'codex')
  })
  await check('LG7', 'Claude 块里照样有自己的默认账号,改它不动默认引擎', async () => {
    ok(await radio(page, 'claude-code', 'Claude 订阅').isChecked(), 'Claude 的默认账号是选中的')
    const runtime = await page.evaluate(async () => {
      await window.api.model.setDefaultEngine({ runtime: 'claude-code', accountId: 'subscription' }, true)
      return (await window.api.harness.list()).find((h) => h.isDefault)?.runtime
    })
    ok(runtime === 'codex', `默认引擎还是 Codex(实际 ${runtime})`)
  })
})

if (REAL) {
  await withApp(REAL, async (page) => {
    await check('LG4', '真 codex 二进制、干净 HOME:认得出「没登录」', () => waitState(page, 'out'))
  })

  // 真 codex + 本机假网关(一律回 400,零 token):设置里选了 Codex,请求就得真从 Codex 出去、带那个账号的令牌和模型名。
  const hits = []
  const gw = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      let model = null
      try {
        model = JSON.parse(body).model ?? null
      } catch {}
      hits.push({ path: req.url, auth: req.headers.authorization ?? '', model })
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'probe gateway says no' } }))
    })
  })
  await new Promise((r) => gw.listen(0, '127.0.0.1', r))
  seed['accounts.json'].accounts.push({
    id: 'cx-key',
    name: 'Codex 网关',
    short: 'CXG',
    protocol: 'openai',
    kind: 'gateway',
    baseUrl: `http://127.0.0.1:${gw.address().port}/v1`,
    models: { main: 'probe-main', butler: 'probe-butler', suggestions: 'probe-suggest' }
  })
  const arrived = async (model) => {
    await until(() => hits.some((h) => h.model === model), { timeout: 40_000, label: `假网关收到 ${model}(实际 ${JSON.stringify(hits)})` })
    const h = hits.find((x) => x.model === model)
    ok(h.path.endsWith('/responses') && h.auth === 'Bearer probe-codex-token', `路径和令牌:${JSON.stringify(h)}`)
  }
  await withApp(REAL, async (page) => {
    await page.evaluate(() => window.api.account.setToken('cx-key', 'probe-codex-token'))
    await check('LG8', '默认引擎还是 Claude、只把助理选成 Codex:助理这句话真从 Codex 发出去', async () => {
      const row = page.locator('#set-slots .slot').filter({ has: page.locator('.slot__name', { hasText: /^\s*助理\s*$/ }) })
      await row.locator('.slot__acct .picker__btn').click()
      await page.locator('.picker__opt').filter({ has: page.locator('.picker__opt-name', { hasText: 'Codex 网关' }) }).click()
      await row.locator('.slot__acct .picker__btn', { hasText: 'CXG' }).waitFor({ timeout: 5_000 })
      await page.evaluate(() => window.api.butler.send('你好'))
      await arrived('probe-butler')
    })
    await check('LG9', 'Codex 设为默认引擎:没单独选过的后台功能(今日建议)也从 Codex 发出去', async () => {
      await radio(page, 'codex', 'Codex 网关').click()
      await until(() => radio(page, 'codex', 'Codex 网关').isChecked(), { label: 'Codex 的默认账号换成网关' })
      await block(page).locator('.ea__default').click()
      await page.locator('#set-slots .slot').filter({ hasText: '判断要不要回' }).locator('.slot__acct .picker__btn', { hasText: 'CXG' }).waitFor({ timeout: 5_000 })
      await page.evaluate(() => void window.api.suggestions.today({ refresh: true }))
      await arrived('probe-suggest')
    })
  })
  await withApp(REAL, async (page) => {
    await page.evaluate(() => window.api.account.setToken('cx-key', 'probe-codex-token'))
    await check('LG10', '设置页给 Codex 订阅账号挑模型:点开就列出 Codex 自己报的单子,选了就存下', async () => {
      const row = page.locator('#set-slots .slot').filter({ has: page.locator('.slot__name', { hasText: /^\s*助理\s*$/ }) })
      await row.locator('.slot__acct .picker__btn').click()
      await page.locator('.picker__opt').filter({ has: page.locator('.picker__opt-name', { hasText: 'codex 订阅' }) }).click()
      await row.locator('.slot__acct .picker__btn', { hasText: 'codex' }).waitFor({ timeout: 5_000 })
      await row.locator('.picker__btn').last().click()
      const rows = page.locator('.picker__opt .picker__opt-name')
      await rows.first().waitFor({ timeout: 25_000 })
      await shot(page, 'codex-model-menu')
      const names = await rows.allInnerTexts()
      const real = await page.evaluate(() => window.api.model.engineModels({ runtime: 'codex', accountId: 'codex-sub' }))
      const ids = (real?.models ?? []).map((m) => m.id).filter(Boolean)
      ok(ids.length > 1 && ids.every((id) => names.some((n) => n.includes(id))), `菜单:${names.join(' / ')};Codex 报的:${ids.join(' / ')}`)
      await rows.filter({ hasText: ids[1] }).first().click()
      await until(async () => (await page.evaluate(async () => (await window.api.account.list()).find((a) => a.id === 'codex-sub')?.models?.butler)) === ids[1], { label: '账号上存下选中的模型' })
    })
    await check('LG11', '项目浮层切到 Codex:只换这个项目,新对话真从 Codex 发出去', async () => {
      await page.keyboard.press('Escape')
      await page.locator('#set-slots').waitFor({ state: 'detached', timeout: 5_000 })
      await page.locator('.projbar__engine').click()
      const sel = page.locator('select[aria-label="这个项目用哪个引擎和账号"]')
      await page.locator('.engpop__select:not([disabled])').waitFor({ timeout: 5_000 })
      const opts = await sel.locator('option').allInnerTexts()
      ok(opts.includes('Codex 网关') && opts.includes('codex 订阅'), `下拉:${opts.join(' / ')}`)
      await sel.selectOption('codex|cx-key')
      await page.locator('.engpop [role="status"]').waitFor({ timeout: 5_000 })
      ok((await sel.inputValue()) === 'codex|cx-key', '下拉停在选中的账号')
      await shot(page, 'codex-project-popover')
      const def = await page.evaluate(async () => (await window.api.harness.list()).find((h) => h.isDefault)?.runtime ?? 'claude-code')
      ok(def === 'claude-code', `新项目默认的引擎没被带着换(实际 ${def})`)
      await page.keyboard.press('Escape')
      const box = page.locator('.composer__box textarea').first()
      await box.click()
      await page.keyboard.type('你好')
      await page.keyboard.press('Enter')
      await arrived('probe-main')
      await shot(page, 'codex-project-chat')
    })
  })
  gw.close()
} else for (const id of ['LG4', 'LG8', 'LG9', 'LG10', 'LG11']) skip(id, '真 codex 二进制', '没设 SELENA_CODEX_REAL_BIN')

report()
