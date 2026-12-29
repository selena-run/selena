// 插件市场(12-21 起并进「设置 → 插件管理」,方案 B)在真应用里走一遍:本机 127.0.0.1 起一个假服务,
// 出两个插件源(/index.json 和 /team/index.json)的索引 + 包。
// 单测(shared/plugin-market.test.ts、main/plugins/market.test.ts)钉住解析 / sha256 / 多源合并 / 钉源;
// 这里补它们看不见的那一截:IPC 真接上、下好的包真进了 stage → 同意卡 → commit、失败时暂存区真是空的、
// 插件源子页的增删改真落盘、「装它的源」真在 commit 时记下。
//
//   PM1 打开插件管理:老格式 {url} 照认;「市场上还有」列出 4 条;只 GET 了一次索引,一个包都没下
//   PM2 要更新 Selena 才能装的(要 API ^9、还带一个不认识的能力):照样列出来写原因,没有安装按钮;详情页写明「列的不全」
//   PM3 包被换过(sha256 对不上):报错带两边的 sha256,没装、暂存区里什么都没留
//   PM4 包对、但包里清单的 id 和市场上写的不一样:「没装」,暂存区清掉
//   PM5 hello:安装 → 同意卡 → 运行中、挪进「已安装」;详情页写「装它的源」;落盘 origin。
//       源上还有一版 9.0.0 这台用不了:装的是能用的那版,不说「已是最新」,也不算「有更新」
//   PM6 插件源子页(⋯ 菜单进):源名 / 条数 / 格式不对的条目;填 http 外网地址被拒,盘上不变
//   PM7 加第二个源(团队源,也发 hello 的新版):只取了新源;挪到最上面(改顺序不重取),hello 仍钉在原来的源上
//       → 没有「升级」;
//       团队源独有的 oncall 出现在列表里并标出源名
//   PM8 停用原来的源:hello 改从团队源出「升级」,同意卡点名「当初是从…装的」;升级后 origin 换成团队源
//   PM9 删掉团队源:确认里点名从它装的 hello 留着;盘上只剩原来的源(停用着)
//   PM10 全程只连过本机假服务,且请求都在预期内;渲染层没有未捕获异常
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/plugin-market-probe.mjs
// Linux 无头:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/plugin-market-probe.mjs

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, eq, group, has, lacks, launchApp, ok, openSettings, pluginsMenu, report, shot, until } from './harness.mjs'
import { defaultSeed, pluginsOnly } from './seeds.mjs'

group('插件市场 —— 本机假源(并进插件管理 · 多源)')

const HELLO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../plugins/public/hello')
const helloManifest = JSON.parse(readFileSync(join(HELLO_DIR, 'selena-plugin.json'), 'utf8'))
// 从清单推,别写死:hello 自己升到同一个号时,「有更新」就永远等不到了(2026-12-24 撞过)。
const V2 = helloManifest.version.replace(/\d+$/, (n) => String(Number(n) + 1))

// ── 打包:和「从文件安装」一样的 .tgz(顶层 package/,同 npm pack)
const work = mkdtempSync(join(tmpdir(), 'selena-market-'))
const pack = (name, manifest) => {
  const dir = join(work, name)
  mkdirSync(join(dir, 'package'), { recursive: true })
  cpSync(join(HELLO_DIR, 'main.cjs'), join(dir, 'package', 'main.cjs'))
  writeFileSync(join(dir, 'package', 'selena-plugin.json'), JSON.stringify(manifest))
  execFileSync('tar', ['-czf', join(dir, 'p.tgz'), '-C', dir, 'package'])
  return readFileSync(join(dir, 'p.tgz'))
}
const PKG = pack('v1', helloManifest)
const PKG2 = pack('v2', { ...helloManifest, version: V2 })
const TAMPERED = Buffer.concat([PKG, Buffer.from([0])])
const sha = (b) => createHash('sha256').update(b).digest('hex')

const ver = (over = {}) => ({
  version: helloManifest.version,
  engines: { selena: '^0.1.0' },
  capabilities: helloManifest.capabilities,
  egress: [],
  url: 'pkgs/hello.tgz',
  sha256: sha(PKG),
  size: PKG.length,
  ...over
})
// 给更新的 Selena 写的版本:下限够不到,还带这一版不认识的能力名。
const tooNew = () => ver({ version: '9.0.0', engines: { selena: '^9.0.0' }, capabilities: [...helloManifest.capabilities, 'holo.deck'] })
const INDEX = {
  schema: 1,
  name: '探针假源',
  plugins: [
    { id: 'hello', name: 'Hello 示例', description: '从市场装的 hello', versions: [ver(), tooNew()] },
    // 登记的是真包的 sha256,实际回的是多一个字节的包。
    { id: 'tampered', name: '被换过的包', versions: [ver({ url: 'pkgs/tampered.tgz' })] },
    // 包和 sha256 都对,但包里的清单 id 是 hello。
    { id: 'liar', name: '清单对不上', versions: [ver()] },
    { id: 'future', name: '未来插件', versions: [tooNew()] },
    { id: 'Bad Id', name: '坏条目', versions: [ver()] }
  ]
}
// 团队源:hello 的新版(版本号更高 —— 钉源要挡住它)+ 一个独有的。相对地址按索引地址解析 → /team/pkgs/...
const INDEX2 = {
  schema: 1,
  name: '团队源',
  plugins: [
    { id: 'hello', name: 'Hello 示例', versions: [ver({ version: V2, url: 'pkgs/hello2.tgz', sha256: sha(PKG2), size: PKG2.length })] },
    { id: 'oncall', name: '值班助手', description: '团队源独有', versions: [ver({ version: '0.3.0', url: 'pkgs/oncall.tgz' })] }
  ]
}

const hits = []
const server = createServer((req, res) => {
  hits.push(req.url)
  const send = (body, type) => {
    res.writeHead(200, { 'content-type': type, 'content-length': body.length })
    res.end(body)
  }
  if (req.url === '/index.json') return send(Buffer.from(JSON.stringify(INDEX)), 'application/json')
  if (req.url === '/team/index.json') return send(Buffer.from(JSON.stringify(INDEX2)), 'application/json')
  if (req.url === '/pkgs/hello.tgz') return send(PKG, 'application/octet-stream')
  if (req.url === '/team/pkgs/hello2.tgz') return send(PKG2, 'application/octet-stream')
  if (req.url === '/pkgs/tampered.tgz') return send(TAMPERED, 'application/octet-stream')
  res.writeHead(404).end()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const BASE = `http://127.0.0.1:${server.address().port}`
const SRC = `${BASE}/index.json`
const SRC2 = `${BASE}/team/index.json`

const A = await launchApp({
  seed: {
    ...defaultSeed(),
    'plugins.json': pluginsOnly([]),
    // 第一版的老格式:单个 url。迁移由 normalizeMarketSettings 认。
    'plugin-market.json': { url: SRC }
  }
})
const { app, page, profile } = A
const stagingDir = join(profile, 'plugins/.staging')
const stagingLeft = () => (existsSync(stagingDir) ? readdirSync(stagingDir) : [])
const mkt = (id) => page.locator(`[data-plugins-section="mkt"] [data-market-id="${id}"]`)
const msg = () => page.locator('[data-plugin-msg]')
const stateOf = async (id) => (await page.evaluate(() => window.api.plugins.list())).plugins.find((p) => p.id === id)
const disk = () => JSON.parse(readFileSync(join(profile, 'plugin-market.json'), 'utf8'))
const pkgHits = () => hits.filter((u) => u.includes('/pkgs/'))
const idxHits = (u) => hits.filter((x) => x === u).length
const srcRow = (u) => page.locator(`[data-market-source="${u}"]`)
const back = () => page.locator('[data-plugins-back]').first().click()

await check('PM1', '打开插件管理:老格式照认;「市场上还有」4 条;只取一次索引,没下包', async () => {
  await openSettings(page, '插件管理')
  await mkt('hello').waitFor({ timeout: 15_000 })
  const ids = await page.locator('[data-plugins-section="mkt"] [data-market-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-market-id')))
  eq(JSON.stringify(ids), JSON.stringify(['hello', 'tampered', 'liar', 'future']), '列表')
  has(await page.locator('[data-open-sources]').innerText(), '1 个源', '「N 个源 ›」链接')
  eq(idxHits('/index.json'), 1, '索引请求次数')
  eq(pkgHits().length, 0, '包请求次数')
  eq(await mkt('hello').locator('[data-market-install]').innerText(), '安装', 'hello 的按钮')
  eq(await page.locator('[data-plugins-filter="mkt"]').innerText(), '可安装 4', '筛选上的计数')
  await shot(page, 'plugin-market-list')
  // ⋯ 菜单开在设置弹窗里面:靠 portal 到 body 才压得住弹窗(弹窗的 z-index 封在 .app 里)。
  // 哪天有人把它改成不 portal,这里读到的就是底下那一行。
  await page.locator('[data-plugins-more]').click()
  await page.locator('[data-plugins-menu="sources"]').waitFor({ timeout: 5_000 })
  const top = await page.locator('[data-plugins-menu="sources"]').evaluate((el) => {
    const r = el.getBoundingClientRect()
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('[data-plugins-menu]')?.getAttribute('data-plugins-menu')
  })
  eq(top, 'sources', '菜单项在最上层(没被设置弹窗盖住)')
  // 浮层有入场动画(AnchoredPopover 的 data-anchored="placed"),播完再截,不然截到半透明的那一帧。
  // fill-mode 是 both,播完的动画还留在 getAnimations() 里 —— 判 playState,不判条数。
  const settled = () =>
    page
      .locator('[data-plugins-menu="sources"]')
      .evaluate((it) => it.closest('[data-anchored]').getAnimations({ subtree: true }).every((a) => a.playState !== 'running'))
  await until(settled, { label: '入场动画播完', timeout: 5_000 })
  await shot(page, 'plugin-market-menu')
  await page.locator('[data-plugins-more]').click()
  await until(async () => (await page.locator('[data-plugins-menu]').count()) === 0, { label: '再点 ⋯ 收起', timeout: 5_000 })
})

await check('PM2', '要更新 Selena 才能装的:照样列着、写原因,没有安装按钮;详情页写明认不出什么', async () => {
  const t = await mkt('future').innerText()
  has(t, '需要更新 Selena', '原因')
  has(t, '9.0.0 或更新', '要哪一版')
  eq(await mkt('future').locator('[data-market-install]').count(), 0, '安装按钮')
  await mkt('future').locator('[data-market-detail]').click()
  const d = page.locator('[data-plugin-detail-page="future"]')
  await d.waitFor({ timeout: 10_000 })
  has(await d.locator('[data-market-unread]').innerText(), 'holo.deck', '点名认不出的能力')
  lacks(await d.innerText(), '它声明不联网', '认不全的时候不替它说不联网')
  await shot(page, 'plugin-market-too-new')
  await back()
})

await check('PM3', '包被换过:sha256 对不上 → 报错带两边的值,没装,暂存区空', async () => {
  await mkt('tampered').locator('[data-market-install]').click()
  const m = mkt('tampered').locator('[data-plugin-msg]')
  await m.waitFor({ timeout: 15_000 })
  has(await m.innerText(), 'sha256 对不上', '报错(挂在那一行底下)')
  await mkt('tampered').locator('details summary', { hasText: '原文' }).click()
  const detail = await mkt('tampered').locator('details', { hasText: '原文' }).innerText()
  has(detail, sha(PKG), '登记值')
  has(detail, sha(TAMPERED), '实际值')
  has(detail, `源:${SRC}`, '点名哪个源')
  eq(pkgHits().filter((u) => u === '/pkgs/tampered.tgz').length, 1, '确实下过那个包')
  eq(await page.locator('[data-plugin-consent]').count(), 0, '没出同意卡')
  eq(await stateOf('tampered'), undefined, '插件表里没有它')
  eq(JSON.stringify(stagingLeft()), '[]', '暂存区')
  await shot(page, 'plugin-market-sha-mismatch')
})

await check('PM4', '包里清单 id 和市场上写的不一样:没装,暂存区清掉', async () => {
  await mkt('liar').locator('[data-market-install]').click()
  await until(async () => (await mkt('liar').locator('[data-plugin-msg]').count()) === 1 && (await msg().innerText()).includes('没装'), {
    label: '「没装」',
    timeout: 15_000
  })
  has(await msg().innerText(), 'hello', '话里点出包里的 id')
  eq(await page.locator('[data-plugin-consent]').count(), 0, '没出同意卡')
  eq(await stateOf('hello'), undefined, 'hello 没被装上')
  eq(JSON.stringify(stagingLeft()), '[]', '暂存区')
})

await check('PM5', 'hello:安装 → 同意卡 → 运行中、挪进「已安装」;详情页写装它的源;落盘 origin', async () => {
  await mkt('hello').locator('[data-market-install]').click()
  const consent = mkt('hello').locator('[data-plugin-consent="hello"]')
  await consent.waitFor({ timeout: 15_000 })
  const t = await consent.innerText()
  has(t, `要安装 ${helloManifest.name} ${helloManifest.version}`, '同意卡标题')
  has(t, 'ui.cards', '同意卡列出包里清单的能力')
  await shot(page, 'plugin-market-consent')
  await consent.locator('.lsp__consent-acts button', { hasText: '安装' }).click()
  await until(async () => (await stateOf('hello'))?.state === 'active', { timeout: 20_000, label: 'hello active' })
  eq((await stateOf('hello')).source, 'installed', '来源')
  ok(existsSync(join(profile, 'plugins/hello/selena-plugin.json')), '落进 plugins/hello/')
  const row = page.locator('[data-plugins-section="inst"] [data-plugin-id="hello"]')
  await row.waitFor({ timeout: 10_000 })
  has(await row.locator('[data-plugin-msg]').innerText(), '安装好了', '成功提示跟着挪到「已安装」那一行')
  eq(await mkt('hello').count(), 0, '「市场上还有」里没有它了')
  eq(await row.locator('[data-market-install]').count(), 0, '已是最新,没有升级按钮')
  eq(JSON.stringify(disk().origin), JSON.stringify({ hello: SRC }), '落盘的 origin')
  await row.locator('[data-plugin-detail]').click()
  const page1 = page.locator('[data-plugin-detail-page="hello"]')
  await page1.waitFor({ timeout: 10_000 })
  has(await page1.locator('[data-market-origin="hello"]').innerText(), '探针假源', '装它的源')
  const d1 = await page1.innerText()
  has(d1, '已是这台能用的最新版', '装的是这台能用的那版')
  has(d1, '市场上的 9.0.0 这台用不了:需要更新 Selena', '更新的那版为什么用不了')
  eq(await page.locator('[data-plugins-section="upd"]').count(), 0, '用不了的新版本不算「有更新」')
  eq(JSON.stringify(stagingLeft()), '[]', '暂存区(下好的包解完就删)')
  await shot(page, 'plugin-market-detail')
  await back()
})

await check('PM6', '插件源子页:源名 / 条数 / 格式不对;http 外网地址被拒,盘上不变', async () => {
  await pluginsMenu(page, 'sources')
  const r = srcRow(SRC)
  await r.waitFor({ timeout: 10_000 })
  const t = await r.innerText()
  has(t, '探针假源', '源名(来自索引的 name)')
  has(t, '4 个插件', '条数')
  has(await r.locator('[data-market-skipped]').innerText(), '1 条格式不对', '跳过的条目')
  eq(await r.locator('[data-source-del]').count(), 1, '非默认源能删')
  await page.locator('[data-source-new]').click()
  const input = page.getByLabel('插件源地址')
  await input.fill('http://plugins.example.com/index.json')
  await input.press('Enter')
  await until(async () => (await page.locator('[data-source-err]').count()) === 1, { label: '拒绝提示', timeout: 5_000 })
  has(await page.locator('[data-source-err]').innerText(), 'https', '拒绝理由')
  eq(JSON.stringify(disk().sources), JSON.stringify([{ url: SRC, enabled: true }]), '落盘的源没变(老格式已迁成 sources[])')
  await shot(page, 'plugin-market-sources-reject')
})

await check('PM7', '加团队源并挪到最上面:只取新源;hello 仍钉在原来的源 → 没有升级;oncall 标出源名', async () => {
  const before = idxHits('/index.json')
  const input = page.getByLabel('插件源地址')
  await input.fill(SRC2)
  await page.locator('[data-source-save]').click()
  await until(async () => (await srcRow(SRC2).getAttribute('data-source-state')) === 'ok', { label: '团队源取到', timeout: 15_000 })
  has(await srcRow(SRC2).innerText(), '团队源', '新源的名字')
  eq(idxHits('/team/index.json'), 1, '团队源索引取了一次')
  eq(idxHits('/index.json'), before, '原来的源没重取(缓存还新)')
  eq(JSON.stringify(disk().sources.map((s) => s.url)), JSON.stringify([SRC, SRC2]), '落盘的顺序(新加的在最后)')
  // 把团队源挪到最上面:按顺序它就该赢 —— hello 还没出「升级」才说明是钉源挡住的,不是顺序碰巧。
  await srcRow(SRC2).locator('[data-source-up]').click()
  await until(async () => JSON.stringify(disk().sources.map((s) => s.url)) === JSON.stringify([SRC2, SRC]), { label: '落盘顺序换了', timeout: 5_000 })
  const order = await page.locator('[data-market-source]').evaluateAll((els) => els.map((e) => e.getAttribute('data-market-source')))
  eq(JSON.stringify(order), JSON.stringify([SRC2, SRC]), '页面上的顺序')
  eq(idxHits('/team/index.json') + idxHits('/index.json'), before + 1, '改顺序不重取')
  await shot(page, 'plugin-market-sources-two')
  await back()
  await mkt('oncall').waitFor({ timeout: 10_000 })
  has(await mkt('oncall').locator('[data-market-row-source]').innerText(), '团队源', 'oncall 标出源名')
  const hello = page.locator('[data-plugin-id="hello"]')
  eq(await hello.locator('[data-market-install]').count(), 0, 'hello 钉在探针假源上,团队源的更高版本不算升级')
  eq(await page.locator('[data-plugins-section="upd"]').count(), 0, '没有「有更新」那一节')
})

await check('PM8', '停用原来的源:hello 改从团队源升级,同意卡点名;升级后 origin 换成团队源', async () => {
  await pluginsMenu(page, 'sources')
  await srcRow(SRC).locator('input[type=checkbox]').uncheck()
  await until(async () => (await srcRow(SRC).getAttribute('data-source-state')) === 'off', { label: '原来的源已停用' })
  eq(disk().sources.find((s) => s.url === SRC)?.enabled, false, '落盘 enabled=false')
  await back()
  const row = page.locator('[data-plugins-section="upd"] [data-plugin-id="hello"]')
  await row.waitFor({ timeout: 10_000 })
  has(await row.innerText(), `${helloManifest.version} → ${V2}`, '行上写 a → b')
  await row.locator('[data-market-install]').click()
  const consent = row.locator('[data-plugin-consent="hello"]')
  await consent.waitFor({ timeout: 15_000 })
  const t = await consent.innerText()
  has(t, `要升级 ${helloManifest.name} ${V2}`, '同意卡标题')
  has(t, `当初是从 ${SRC} 装的`, '同意卡点名原来的源')
  has(t, SRC2, '同意卡点名这次的源')
  await shot(page, 'plugin-market-moved-consent')
  await consent.locator('.lsp__consent-acts button', { hasText: '升级' }).click()
  await until(async () => (await stateOf('hello'))?.version === V2, { timeout: 20_000, label: `hello ${V2}` })
  await until(async () => disk().origin.hello === SRC2, { label: 'origin 换成团队源', timeout: 5_000 })
  ok(pkgHits().includes('/team/pkgs/hello2.tgz'), '包是从团队源下的')
})

await check('PM9', '删团队源:确认里点名 hello 留着;盘上只剩原来的源', async () => {
  await pluginsMenu(page, 'sources')
  await srcRow(SRC2).locator('[data-source-del]').click()
  const ask = srcRow(SRC2).locator('[data-source-ask]')
  await ask.waitFor({ timeout: 5_000 })
  has(await ask.innerText(), `从它装的 ${helloManifest.name} 留着`, '确认里点名')
  await ask.locator('[data-source-del-yes]').click()
  await until(async () => (await srcRow(SRC2).count()) === 0, { label: '团队源那一行没了' })
  eq(JSON.stringify(disk().sources), JSON.stringify([{ url: SRC, enabled: false }]), '盘上的源')
  eq((await stateOf('hello'))?.version, V2, 'hello 还在')
  await back()
  has(await page.locator('[data-market-empty]').innerText(), '插件源都停用了', '列表上的空状态')
})

await check('PM10', '只连过本机假服务,请求都在预期内;渲染层没有未捕获异常', async () => {
  const want = ['/index.json', '/team/index.json', '/pkgs/hello.tgz', '/pkgs/tampered.tgz', '/team/pkgs/hello2.tgz']
  ok(
    hits.every((u) => want.includes(u)),
    `假源收到的请求都在预期内(${JSON.stringify(hits)})`
  )
  eq(A.pageErrors.length, 0, `pageErrors(${A.pageErrors.map((e) => e.message ?? e).join(' | ')})`)
})

await app.close()
server.close()
rmSync(work, { recursive: true, force: true })
report()
