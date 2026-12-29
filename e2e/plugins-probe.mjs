// 插件化第 1a 期的验收探针:真 utilityProcess、真设置页。单测(src/main/plugins/manager.test.ts)
// 用的是进程内假宿主,这里补的是它看不见的那一层:out/main/plugin-host.js 真能起、真能 require 插件、
// ctx.secrets 真走到主进程加密落盘、宿主真崩了主进程和窗口照常。
//
//   PL1 种好的 hello 插件:宿主起来,hello 在设置页显示「运行中」;它 activate 里写的文件真落在
//       plugin-data/hello/ 下,secrets 往返的值对、plugin-secrets.json 里是密文不是原文。
//       给更新的 Selena 写的 toonew(最低版本够不到、还带不认识的能力)写「需要更新 Selena」,不说清单无效
//   PL2 设置页上关掉 hello → 「已关闭」、插件进程停;再打开 → 回到「运行中」(新 pid)
//   PL3 「从目录安装」(对话框打桩):同意卡列出能力/出口 → 点「安装」→ 新插件运行中,文件进了 plugins/<id>/
//   PL4 「从 .tgz 安装」一个 hello 的新版本(npm pack 那种 package/ 前缀):同意卡是「升级」、只列新增的能力
//   PL5 卸载 PL3 装的那个(详情页里卸):行消失、详情页自己回列表、plugins/<id>/ 删掉、plugin-data/<id>/ 留着
//   PL5b 同一个 id 有两份:加一个更旧的 hello 本地目录 → 用本地目录那份;在详情页卸掉没在用的已安装那份,
//        文件删了、hello 照样开着跑着(开关是同 id 共用的,不能被带着关掉)
//   PL6 启用一个 activate 里直接 process.exit(7) 的插件:宿主崩;它被隔离且原因写明退出码;
//       主进程照常(ping、窗口可点);退避重启后 hello 回到运行中
//   PL7 全程渲染层没有未捕获异常
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/plugins-probe.mjs
// Linux 无头:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/plugins-probe.mjs

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, eq, group, has, launchApp, lacks, ok, openSettings, pluginsMenu, report, shot, until } from './harness.mjs'
import { defaultSeed, pluginsOnly } from './seeds.mjs'

group('插件(第 1a 期)—— 真宿主进程冒烟')

const manifest = (id, extra = {}) => ({
  id,
  name: id,
  version: '1.0.0',
  engines: { selena: '^0.1.0' },
  main: 'main.cjs',
  capabilities: [],
  egress: [],
  ...extra
})

// hello:activate 里 secrets 往返一次,把结果写进 storagePath —— 探针读这个文件,证明代码真在宿主里跑过。
const HELLO_MAIN = `
const fs = require('node:fs')
const path = require('node:path')
exports.activate = async (ctx) => {
  await ctx.secrets.set('token', 'plain-secret-e2e')
  const back = await ctx.secrets.get('token')
  fs.writeFileSync(path.join(ctx.storagePath, 'activated.json'), JSON.stringify({ pid: process.pid, back, at: Date.now() }))
  ctx.log.info('hello 起来了')
}
`
const CRASHY_MAIN = `exports.activate = () => { process.exit(7) }`
const EMPTY_MAIN = `exports.activate = () => {}`

const seed = {
  ...defaultSeed(),
  'plugins/hello/selena-plugin.json': manifest('hello', { capabilities: ['secrets'], description: '探针用的 hello' }),
  'plugins/hello/main.cjs': HELLO_MAIN,
  'plugins/crashy/selena-plugin.json': manifest('crashy'),
  'plugins/crashy/main.cjs': CRASHY_MAIN,
  'plugins/toonew/selena-plugin.json': manifest('toonew', { engines: { selena: '^9.0.0' }, capabilities: ['holo.deck'] }),
  'plugins/toonew/main.cjs': EMPTY_MAIN,
  // 自带插件(dev 下的本地插件组,见 scripts/plugin-roots.mjs)默认是开的 —— 这里一律关掉。
  // 这个探针的断言建立在「宿主里只有我种的这几个」上:PL2 关掉 hello 要看到宿主停(idle),
  // 自带插件开着宿主永远停不下来。
  'plugins.json': pluginsOnly(['hello'])
}

const A = await launchApp({ seed })
const { app, page, profile } = A
const snap = () => page.evaluate(() => window.api.plugins.list())
const row = (id) => page.locator(`[data-plugin-id="${id}"]`)
const stateOf = async (id) => (await snap()).plugins.find((p) => p.id === id)
const stubDialog = (p) =>
  app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, p)

await check('PL1', '宿主起来,hello 运行中;activate 真跑过,secrets 加密落盘', async () => {
  await until(async () => (await stateOf('hello'))?.state === 'active', { timeout: 20_000, label: 'hello active' })
  const s = await snap()
  eq(s.host.state, 'running', '宿主状态')
  ok(typeof s.host.pid === 'number' && s.host.pid > 0, `宿主 pid(${s.host.pid})`)
  const f = join(profile, 'plugin-data/hello/activated.json')
  ok(existsSync(f), 'plugin-data/hello/activated.json 存在')
  const rec = JSON.parse(readFileSync(f, 'utf8'))
  eq(rec.back, 'plain-secret-e2e', 'secrets 往返的值')
  eq(rec.pid, s.host.pid, '写文件的进程就是快照里的宿主 pid')
  const secrets = readFileSync(join(profile, 'plugin-secrets.json'), 'utf8')
  has(secrets, '"hello"', '密钥按插件 id 分桶')
  lacks(secrets, 'plain-secret-e2e', '密钥文件里')
  await openSettings(page, '插件')
  await row('hello').waitFor({ timeout: 10_000 })
  eq(await row('hello').getAttribute('data-plugin-state'), 'active', '设置页上 hello 的状态')
  eq(await row('crashy').getAttribute('data-plugin-state'), 'disabled', '设置页上 crashy 的状态')
  const old = await row('toonew').innerText()
  has(old, '需要更新 Selena', 'toonew 那一行的原因')
  has(old, '9.0.0 或更新', 'toonew 要哪一版')
  lacks(old, '清单无效', 'toonew 那一行')
  await shot(page, 'plugins-settings-initial')
})

let pid1 = 0
await check('PL2', '设置页开关:关 → 已关闭且宿主停;开 → 运行中、新 pid', async () => {
  pid1 = (await snap()).host.pid
  await row('hello').locator('input[type=checkbox]').uncheck()
  await until(async () => (await row('hello').getAttribute('data-plugin-state')) === 'disabled', { label: 'hello disabled' })
  await until(async () => (await snap()).host.state === 'idle', { label: 'host idle' })
  await row('hello').locator('input[type=checkbox]').check()
  await until(async () => (await row('hello').getAttribute('data-plugin-state')) === 'active', { timeout: 20_000, label: 'hello active again' })
  const pid2 = (await snap()).host.pid
  ok(pid2 && pid2 !== pid1, `重启后 pid 换了(${pid1} → ${pid2})`)
})

await check('PL3', '从目录安装:同意卡 → 安装 → 运行中', async () => {
  const src = join(profile, 'src-empty')
  mkdirSync(src, { recursive: true })
  writeFileSync(
    join(src, 'selena-plugin.json'),
    JSON.stringify(manifest('empty', { egress: [{ host: 'example.invalid', when: '从不', why: '探针' }] }))
  )
  writeFileSync(join(src, 'main.cjs'), EMPTY_MAIN)
  await stubDialog(src)
  await pluginsMenu(page, 'dir')
  const card = page.locator('[data-plugin-consent="empty"]')
  await card.waitFor({ timeout: 10_000 })
  const text = await card.innerText()
  has(text, '要安装 empty 1.0.0', '同意卡标题')
  has(text, 'example.invalid', '同意卡列出出口')
  has(text, '装了就是信任', '同意卡的信任说明')
  await card.locator('button', { hasText: '安装' }).click()
  await until(async () => (await stateOf('empty'))?.state === 'active', { timeout: 20_000, label: 'empty active' })
  ok(existsSync(join(profile, 'plugins/empty/selena-plugin.json')), '装进了 plugins/empty/')
  ok(!existsSync(join(profile, 'plugins/.staging')) || execFileSync('ls', [join(profile, 'plugins/.staging')]).toString().trim() === '', 'staging 清空了')
})

await check('PL4', '从 .tgz 升级 hello:同意卡是「升级」,只列新增能力', async () => {
  const pkg = join(profile, 'src-hello2/package')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'selena-plugin.json'), JSON.stringify(manifest('hello', { version: '1.1.0', capabilities: ['secrets', 'tasks.read'] })))
  writeFileSync(join(pkg, 'main.cjs'), HELLO_MAIN)
  const tgz = join(profile, 'hello-1.1.0.tgz')
  execFileSync('tar', ['-czf', tgz, '-C', join(profile, 'src-hello2'), 'package'])
  await stubDialog(tgz)
  await pluginsMenu(page, 'archive')
  const card = page.locator('[data-plugin-consent="hello"]')
  await card.waitFor({ timeout: 10_000 })
  const text = await card.innerText()
  has(text, '要升级 hello 1.1.0', '同意卡标题')
  has(text, '1.0.0', '同意卡写出已装版本')
  has(text, 'tasks.read', '新增的能力')
  has(text, '新增能力', '那一行的标题')
  eq(await card.locator('[data-consent-caps]').getAttribute('data-consent-caps'), 'tasks.read', '「新增能力」只有新的那个(secrets 是已同意过的)')
  await card.locator('button', { hasText: '升级' }).click()
  try {
    await until(async () => {
      const h = await stateOf('hello')
      return h?.version === '1.1.0' && h.state === 'active'
    }, { timeout: 20_000, label: 'hello 1.1.0 active' })
  } catch (e) {
    const msg = await page.locator('[data-plugin-msg]').allInnerTexts()
    throw new Error(`${e.message}\n快照:${JSON.stringify((await snap()).plugins.map((p) => [p.id, p.source, p.version, p.state, p.problem]))}\n页面提示:${JSON.stringify(msg)}`, { cause: e })
  }
})

await check('PL5', '卸载:行消失、目录删掉、数据目录留着', async () => {
  // 卸载在详情页里(12-21 方案 B):列表那一行点「详情」下钻,详情页根节点同样带 data-plugin-id。
  await row('empty').locator('[data-plugin-detail]').click()
  await page.locator('[data-plugin-detail-page="empty"]').waitFor({ timeout: 10_000 })
  await row('empty').locator('.mcp__del', { hasText: '卸载' }).click()
  await row('empty').locator('.mcp__add-actions button', { hasText: '卸载' }).click()
  await until(async () => !(await stateOf('empty')), { timeout: 20_000, label: 'empty gone' })
  // list() 是直接 invoke,比 changed 广播先看到新状态;DOM 要等广播到了才变,所以等,不直接读。
  await until(async () => (await row('empty').count()) === 0, { label: '设置页里 empty 那一行消失' })
  // 详情页里的插件没了(市场上也没有)→ 自己回列表。
  await page.locator('[data-plugins-section="inst"]').waitFor({ timeout: 10_000 })
  ok(!existsSync(join(profile, 'plugins/empty')), 'plugins/empty/ 已删')
  ok(existsSync(join(profile, 'plugin-data/empty')), 'plugin-data/empty/ 留着')
})

await check('PL5b', '同一个 id 两份:本地目录那份在用;卸掉没在用的已安装那份,hello 照样开着', async () => {
  const src = join(profile, 'src-hello-dev')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'selena-plugin.json'), JSON.stringify(manifest('hello', { version: '0.9.0', capabilities: ['secrets'] })))
  writeFileSync(join(src, 'main.cjs'), HELLO_MAIN)
  await stubDialog(src)
  await pluginsMenu(page, 'dev')
  const card = page.locator('[data-plugin-consent="hello"]')
  await card.waitFor({ timeout: 10_000 })
  has(await card.innerText(), '会盖过已装的 1.1.0', '同意卡点名会盖过哪份')
  await card.locator('.lsp__consent-acts button').last().click()
  const used = async () => (await snap()).plugins.find((p) => p.id === 'hello' && !p.shadowed)
  await until(async () => (await used())?.source === 'dev' && (await used()).state === 'active', { timeout: 20_000, label: '本地目录那份在跑' })
  eq((await used()).version, '0.9.0', '在用的版本(更旧,但本地目录优先)')

  await page.locator('[data-plugin-detail="hello"]').click()
  const detail = page.locator('[data-plugin-detail-page="hello"]')
  const other = detail.locator('[data-plugin-other="installed"]')
  await other.waitFor({ timeout: 10_000 })
  has(await other.innerText(), '已安装的 1.1.0 没在用', '详情页「另一份」')
  await shot(page, 'plugins-other-copy')
  await other.locator('button', { hasText: '卸载' }).first().click()
  await other.locator('.mcp__add-actions button', { hasText: '卸载' }).click()
  await until(async () => (await snap()).plugins.filter((p) => p.id === 'hello').length === 1, { timeout: 20_000, label: '已安装那份没了' })
  ok(!existsSync(join(profile, 'plugins/hello')), 'plugins/hello/ 已删')
  eq((await used()).source, 'dev', '留下的是本地目录那份')
  eq(JSON.parse(readFileSync(join(profile, 'plugins.json'), 'utf8')).enabled.hello, true, 'hello 的开关没动')
  await until(async () => (await used())?.state === 'active', { timeout: 20_000, label: 'hello 照样在跑' })
  await until(async () => (await other.count()) === 0, { label: '「另一份」那一行没了' })
  await page.locator('[data-plugins-back]').first().click()
})

await check('PL6', '插件把宿主弄崩:被隔离、原因写明;主进程照常;别的插件重启后回来', async () => {
  const before = (await snap()).host.crashes
  await row('crashy').locator('input[type=checkbox]').check()
  await until(async () => (await stateOf('crashy'))?.problem?.kind === 'host', { timeout: 20_000, label: 'crashy quarantined' })
  const c = await stateOf('crashy')
  eq(c.state, 'failed', 'crashy 状态')
  has(c.problem.message, '退出码 7', '隔离原因')
  const s = await snap()
  eq(s.host.crashes, before + 1, '崩溃计数')
  eq(s.host.lastExit?.code, 7, 'lastExit.code')
  // 主进程照常:IPC 往返、窗口还能点(切到别的设置页再切回来)。
  eq(await page.evaluate(() => window.api.ping()), 'pong', '主进程 ping')
  await until(async () => (await stateOf('hello'))?.state === 'active', { timeout: 20_000, label: 'hello back after backoff' })
  await until(async () => (await row('crashy').getAttribute('data-plugin-state')) === 'failed', { label: 'crashy row failed' })
  has(await row('crashy').innerText(), '退出码 7', '设置页上 crashy 那一行')
  await shot(page, 'plugins-settings-crashed')
  // 关掉 crashy:不再崩,宿主保持运行。
  await row('crashy').locator('input[type=checkbox]').uncheck()
  await until(async () => (await stateOf('crashy'))?.state === 'disabled', { label: 'crashy disabled' })
  eq((await snap()).host.state, 'running', '关掉凶手之后宿主状态')
})

await check('PL7', '渲染层没有未捕获异常', async () => {
  eq(A.pageErrors.length, 0, `pageErrors(${A.pageErrors.map((e) => e.message ?? e).join(' | ')})`)
})

await app.close()
report()
