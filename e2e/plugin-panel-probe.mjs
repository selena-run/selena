// 插件的右侧面板(方案 设计文档):真插件宿主 + 真主进程 + 真界面走一遍。
// 适用判断、取卡退避、日志拼行、卡的身份这些逻辑各有单测;这里补单测看不见的几截:
//
//   PP1  适用的项目自动出现标签,右侧保持收起、不抢选中;不适用的项目没有这枚
//   PP2  打开面板:卡画出来、日志跟着底部、横向不折行;插件收到 onShow,项目的 remote 里没有令牌
//   PP3  每秒 2000 行灌 5 秒:面板一直能点,界面帧没有长时间卡住,行数封顶、丢弃数写在顶上
//   PP4  往上翻的时候继续灌,看的那一行不动;「回到底部」回得去
//   PP5  确认展开时卡换了 → 确认收起,旧动作没有发出去;没换就能发
//   PP6  杀掉插件宿主:标签留着、写「正在重启」,恢复后卡和日志继续,日志不重复
//   PP7  停用另一个插件(宿主整个重启):这个面板同样恢复
//   PP8  切到别的项目再回来:另一个项目的面板是它自己的卡
//   PP9  关掉标签 → 重载后不再自动出现;从 M-x 打开又回来
//   PP10 每套皮截一张图;日志框的边、丢弃提示、错误行按像素量得出来
//   PP11 点通知:项目开着、项目没开、标签关过,都落到那个面板
//   PP12 点通知打不开:项目不适用、插件停了,落到插件详情页并写明原因
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/plugin-panel-probe.mjs
// Linux 无头:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/plugin-panel-probe.mjs

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, decodePng, eq, group, has, lacks, launchApp, mountAllSkinCss, ok, panelOpen, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed, pluginsOnly, projects, skinModes } from './seeds.mjs'

group('插件的右侧面板')

const ID = 'probe-panel'
const OTHER = 'probe-other'
const TAB = '发布探针'

/** 测试插件。改状态都走卡上的动作;收到过什么记在 storagePath/calls.jsonl,重启后也看得到。 */
const MAIN = `
const { appendFileSync } = require('node:fs')
const { join } = require('node:path')
exports.activate = (ctx) => {
  const note = (what, panel, more) => appendFileSync(join(ctx.storagePath, 'calls.jsonl'), JSON.stringify({ what, id: panel.id, ...more }) + '\\n')
  const st = new Map()
  const of = (p) => { let s = st.get(p.id); if (!s) st.set(p.id, (s = { n: 1, sent: 0, timer: null })); return s }
  ctx.panels.register({
    id: 'release', title: '${TAB}', glyph: '🚀',
    appliesTo: (p) => p.remotes.some((r) => r.url.includes('github.com/acme/')),
    render: (panel) => {
      const s = of(panel)
      return {
        id: 'main', title: panel.project.name + ' 的发布', glyph: '🚀', status: { text: '发布中', tone: 'accent' },
        blocks: [
          { kind: 'rows', rows: [{ k: '版本', v: 'v1.2.' + s.n }, { k: '环境', v: '预发' }] },
          { kind: 'field', name: 'branch', label: '分支', type: 'text', value: 'main' },
          { kind: 'progress', ratio: 0.4, text: '第 2 批,共 5 批' },
          { kind: 'log', id: 'build', title: '构建日志', height: 'fill' }
        ],
        buttons: [
          { id: 'go', label: '继续发布', tone: 'primary', input: { n: s.n }, confirm: { text: '发 v1.2.' + s.n + ' 到线上?', label: '确认发布' } },
          { id: 'bump', label: '换版本', tone: 'ghost', background: true }
        ]
      }
    },
    runAction: (panel, id, input) => {
      const s = of(panel)
      note('action', panel, { action: id, input: input.input })
      const log = panel.log('build')
      if (id === 'bump') { s.n++; panel.refresh() }
      if (id === 'notify') ctx.notify({ title: input.input.title, panel: { panelId: 'release', projectId: panel.project.id } })
      if (id === 'flood') {
        const { perSec, secs } = input.input
        let left = secs * 20
        clearInterval(s.timer)
        s.timer = setInterval(() => {
          let t = ''
          for (let i = 0; i < perSec / 20; i++) t += 'line ' + ++s.sent + ' \\x1b[32mok\\x1b[0m ' + 'x'.repeat(s.sent % 60) + '\\n'
          log.append(t)
          if (--left <= 0) { clearInterval(s.timer); note('flooded', panel, { sent: s.sent }) }
        }, 50)
      }
      return { kind: 'close' }
    },
    onShow: (panel) => {
      note('show', panel, { project: panel.project })
      const s = of(panel)
      if (!s.hello) {
        s.hello = true
        panel.log('build').append('\\x1b[1m开始构建\\x1b[0m\\n\\x1b[31merror: 示例错误\\x1b[0m\\n\\x1b[33mwarn\\x1b[0m [30m] 原样\\n' + 'w'.repeat(400) + '\\n')
      }
    },
    onHide: (panel) => note('hide', panel),
    onClose: (panel) => { note('close', panel); clearInterval(of(panel).timer); st.delete(panel.id) }
  })
}
`
const manifest = (id, name, capabilities) => ({ id, name, version: '1.0.0', engines: { selena: '^0.1.5' }, main: 'main.cjs', capabilities, egress: [], description: 'e2e 夹具' })

const P = projects()
const git = (...a) => execFileSync('git', a, { cwd: P.dirA, stdio: 'ignore' })
git('init', '-q')
git('remote', 'add', 'origin', 'https://bob:sekret-token@github.com/acme/web.git')

const { app, page, profile } = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    [`plugins/${ID}/selena-plugin.json`]: manifest(ID, '面板探针', ['ui.panel', 'project.read', 'notify']),
    [`plugins/${ID}/main.cjs`]: MAIN,
    [`plugins/${OTHER}/selena-plugin.json`]: manifest(OTHER, '旁边的插件', []),
    [`plugins/${OTHER}/main.cjs`]: 'exports.activate = () => {}\n',
    'plugins.json': pluginsOnly([ID, OTHER])
  }
})
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
const reload = async () => {
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 30_000 })
}
await page.evaluate(() => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await reload()

const tab = () => page.locator(`.tab[role="tab"][aria-label="${TAB}"]`)
const pane = () => page.locator('.plugin-panel')
const box = () => page.locator('.integ-log__box')
const state = async (id) => (await page.evaluate(() => window.api.plugins.list())).plugins.find((p) => p.id === id)?.state
const calls = (what) => {
  const f = join(profile, `plugin-data/${ID}/calls.jsonl`)
  if (!existsSync(f)) return []
  return readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => !what || c.what === what)
}
const pick = (name) => page.locator(`.ptabs__pick[aria-label="项目 ${name}"]`).click()
const act = (id, input = {}, projectId = 'pA') =>
  page.evaluate((r) => window.api.plugins.panelAction(r), { integrationId: ID, dialogId: 'main', actionId: id, values: {}, input, panel: `release@${projectId}` })
const snapLog = () => page.evaluate((at) => window.api.plugins.panelLogOpen(at, 'build'), { plugin: ID, panel: 'release', projectId: 'pA' })
const scroll = () => box().evaluate((b) => ({ top: b.scrollTop, gap: b.scrollHeight - b.clientHeight - b.scrollTop, h: b.clientHeight, w: b.scrollWidth, cw: b.clientWidth }))
/** 视口里从上往下第一行完整可见的字。 */
const topRow = () =>
  box().evaluate((b) => {
    const y = b.getBoundingClientRect().top
    for (const r of b.querySelectorAll('.integ-log__pre .integ-log__row')) if (r.getBoundingClientRect().top >= y - 1) return r.textContent
    return null
  })
const lineNo = (s) => Number(/^line (\d+)/.exec(s ?? '')?.[1] ?? NaN)

await check('PP1', '适用的项目自动出现标签,右侧保持收起;不适用的没有', async () => {
  await until(async () => (await state(ID)) === 'active', { timeout: 30_000, label: '插件起来' })
  await until(async () => (await page.evaluate(() => window.api.plugins.panels())).some((v) => v.projectId === 'pA' && v.fit === 'yes'), { timeout: 15_000, label: 'pA 判为适用' })
  await sleep(500)
  eq(await panelOpen(page, 'right'), false, '右侧面板开着')
  await page.locator('.titlebar .layoutpick__btn').click()
  await page.locator('.layoutpick__menu [aria-label="展开预览"]').click()
  await page.locator('.titlebar .layoutpick__btn').click()
  await tab().waitFor({ timeout: 5_000 })
  eq(await tab().getAttribute('aria-selected'), 'false', '自动出现的标签被选中了')
  eq(await tab().locator('.right-tab__glyph').innerText(), '🚀', '标签图标')
  await pick('项目B')
  await sleep(800)
  eq(await tab().count(), 0, '不适用的项目里的标签数')
  await pick('项目A')
  await tab().waitFor({ timeout: 5_000 })
})

await check('PP2', '打开面板:卡、日志、onShow,remote 里没有令牌', async () => {
  await tab().click()
  await pane().locator('.integ-log__row', { hasText: '开始构建' }).first().waitFor({ timeout: 10_000 })
  const t = await pane().innerText()
  has(t, '项目A 的发布', '卡的标题')
  has(t, 'v1.2.1', '版本')
  has(t, '发布中', '标题旁的状态')
  has(t, '[30m] 原样', '正文里写着的方括号没被吃掉')
  const show = calls('show')
  eq(show.length, 1, 'onShow 次数')
  eq(show[0].project.remotes[0].url, 'https://github.com/acme/web.git', 'remote 地址')
  lacks(JSON.stringify(show), 'sekret', '插件收到的东西')
  const s = await scroll()
  ok(s.w > s.cw, `长行横向滚,不折(${s.w} > ${s.cw})`)
  ok(s.h > 120, `日志吃满剩余高度(${s.h}px)`)
  await shot(page, 'plugin-panel-open')
})

await check('PP3', '每秒 2000 行灌 5 秒:界面不卡,行数封顶', async () => {
  await page.evaluate(() => {
    const w = (window.__gaps = { max: 0, over: 0, n: 0, on: true })
    let last = performance.now()
    const f = (t) => { const g = t - last; last = t; w.n++; w.max = Math.max(w.max, g); if (g > 200) w.over++; if (w.on) requestAnimationFrame(f) }
    requestAnimationFrame(f)
  })
  await act('flood', { perSec: 2000, secs: 5 })
  await sleep(2500)
  const mid = await scroll()
  ok(mid.gap <= 40, `灌的时候一直跟着底部(差 ${mid.gap}px)`)
  await until(() => calls('flooded').length === 1, { timeout: 20_000, label: '灌完' })
  const g = await page.evaluate(() => ((window.__gaps.on = false), window.__gaps))
  console.log(`    帧数 ${g.n},最长一帧 ${Math.round(g.max)}ms,超过 200ms 的 ${g.over} 次`)
  ok(g.max < 1000, `最长一帧 ${Math.round(g.max)}ms`)
  const sent = calls('flooded')[0].sent
  await until(async () => lineNo((await box().locator('.integ-log__row').allInnerTexts()).filter((x) => x.startsWith('line')).at(-1)) === sent, { label: '最后一行上屏' })
  const v = await snapLog()
  eq(v.lines.length, 5000, '留着的行数')
  ok(v.dropped > 0, '有丢弃')
  has(await pane().locator('.integ-log__h').innerText(), `前面 ${v.dropped} 行已丢弃`, '顶上的提示')
  ok((await box().locator('.integ-log__row').count()) < 200, '只挂着眼前的行')
})

await check('PP4', '往上翻时继续灌,看的那一行不动;能回到底部', async () => {
  const b = await box().boundingBox()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.wheel(0, -900)
  await sleep(400)
  const before = await topRow()
  ok(lineNo(before) > 0, `顶上那一行:${before}`)
  await act('flood', { perSec: 400, secs: 3 })
  await until(() => calls('flooded').length === 2, { timeout: 15_000, label: '第二次灌完' })
  await sleep(400)
  eq(await topRow(), before, '顶上那一行')
  await shot(page, 'plugin-panel-scrolled-up')
  await pane().locator('.integ-log__down').click()
  await until(async () => (await scroll()).gap <= 2, { label: '回到底部' })
  eq(await pane().locator('.integ-log__down').count(), 0, '「回到底部」按钮')
})

await check('PP5', '确认展开时卡换了 → 收起,旧动作没发出去', async () => {
  await pane().getByRole('button', { name: '继续发布' }).click()
  await pane().locator('.integ-confirm').waitFor({ timeout: 5_000 })
  has(await pane().locator('.integ-confirm').innerText(), 'v1.2.1', '确认里的版本')
  await shot(page, 'plugin-panel-confirm')
  await act('bump')
  await until(async () => (await pane().innerText()).includes('v1.2.2'), { label: '换成新版本' })
  eq(await pane().locator('.integ-confirm').count(), 0, '还展开着的确认')
  eq(calls('action').filter((c) => c.action === 'go').length, 0, '发出去的发布动作')
  await pane().getByRole('button', { name: '继续发布' }).click()
  await pane().getByRole('button', { name: '确认发布' }).click()
  await until(() => calls('action').some((c) => c.action === 'go'), { label: '发布动作到插件' })
  eq(calls('action').find((c) => c.action === 'go').input.n, 2, '发出去的版本')
})

const hostPid = () => app.evaluate(({ app: a }) => a.getAppMetrics().find((m) => m.serviceName === 'Selena Plugin Host' || m.name === 'Selena Plugin Host')?.pid ?? null)
const countHello = async () => (await snapLog())?.lines.filter((l) => l.text.includes('开始构建')).length

await check('PP6', '杀掉插件宿主:写「正在重启」,恢复后继续,日志不重复', async () => {
  const pid = await hostPid()
  ok(pid, '找得到插件宿主进程')
  await page.evaluate(() => {
    window.__down = []
    new MutationObserver(() => { const t = document.querySelector('.plugin-panel > .integ-note')?.textContent; if (t) window.__down.push(t) }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })
  const shows = calls('show').length
  process.kill(pid, 'SIGKILL')
  await until(() => calls('show').length === shows + 1, { timeout: 30_000, label: '重启后补发 onShow' })
  eq(await tab().count(), 1, '标签')
  await until(async () => (await pane().innerText()).includes('v1.2.1'), { label: '取到重启后的新卡' })
  await until(async () => (await pane().locator('.integ-log__row', { hasText: '开始构建' }).count()) === 1, { label: '日志从头来' })
  eq(await countHello(), 1, '「开始构建」的行数')
  eq((await snapLog()).dropped, 0, '丢弃数归零')
  const down = await page.evaluate(() => window.__down)
  ok(down.some((t) => t.includes('正在重启')), `停着的时候写了什么:${JSON.stringify([...new Set(down)])}`)
  ok((await hostPid()) !== pid, '换了进程')
})

await check('PP7', '停用另一个插件:这个面板同样恢复', async () => {
  const pid = await hostPid()
  const shows = calls('show').length
  await page.evaluate((id) => window.api.plugins.setEnabled(id, false), OTHER)
  await until(() => calls('show').length === shows + 1, { timeout: 30_000, label: '补发 onShow' })
  ok((await hostPid()) !== pid, '宿主确实重启了')
  await act('bump')
  await until(async () => (await pane().innerText()).includes('v1.2.2'), { label: '还能刷新' })
  eq(await countHello(), 1, '「开始构建」的行数')
  eq(await pane().locator('.plugin-panel__card[inert]').count(), 0, '还按不动的卡')
})

await check('PP8', '切走再回来:不串项目', async () => {
  await pane().locator('input[type=text]').first().fill('feat/a')
  const hides = calls('hide').length
  await pick('项目B')
  await until(() => calls('hide').length === hides + 1, { label: 'onHide' })
  eq(await pane().count(), 0, '别的项目里的面板')
  // 不适用的项目从插件详情页也能打开。
  await page.locator('[aria-label="设置"]').click()
  await page.locator('.settings__navitem', { hasText: '插件管理' }).first().click()
  const row = page.locator(`[data-plugin-id="${ID}"]`)
  await row.locator('[data-plugin-detail]').click()
  await page.locator('[data-plugin-open-panel="release"]').click()
  await until(async () => (await pane().innerText().catch(() => '')).includes('项目B 的发布'), { timeout: 10_000, label: 'B 的面板' })
  eq(await pane().locator('input[type=text]').first().inputValue(), 'main', 'B 的表单值')
  await pick('项目A')
  await until(async () => (await pane().innerText().catch(() => '')).includes('项目A 的发布'), { label: 'A 的面板' })
})

await check('PP9', '关掉 → 重载后不再自动出现;M-x 打开又回来', async () => {
  const closes = calls('close').length
  await tab().locator('.tab__close').click()
  await until(() => calls('close').length > closes, { label: 'onClose' })
  await until(() => JSON.stringify(JSON.parse(readFileSync(join(profile, 'selena-state.json'), 'utf8')).closedPanels ?? {}).includes(`plugin:${ID}/release`), { label: '「关过的」落盘' })
  await reload()
  await until(async () => (await page.evaluate(() => window.api.plugins.panels())).some((v) => v.projectId === 'pA' && v.fit === 'yes'), { label: '重载后判为适用' })
  await sleep(800)
  eq(await tab().count(), 0, '关过的标签')
  const send = (e) => app.evaluate(({ BrowserWindow }, ev) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(ev), e)
  const press = async (keyCode, code, modifiers = []) => {
    await send({ type: 'keyDown', keyCode, code, modifiers })
    await send({ type: 'keyUp', keyCode, code, modifiers })
  }
  await press('m', 'KeyM', ['alt'])
  await sleep(700)
  await press('Space', 'Space')
  await page.waitForSelector('.helm__input', { timeout: 5_000 })
  await page.keyboard.type('open-plugin-panel')
  await sleep(300)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.minibuf__input', { timeout: 5_000 })
  has(await page.locator('.minibuf__list').innerText(), TAB, '候选')
  await shot(page, 'plugin-panel-mx')
  await page.keyboard.press('Enter')
  await tab().waitFor({ timeout: 5_000 })
  await until(async () => (await pane().innerText().catch(() => '')).includes('项目A 的发布'), { label: '面板打开' })
})

/** 一块截图里离底色最远的那个像素,和它离底色多远。底色 = 出现最多的颜色。 */
function farthest(buf) {
  const img = decodePng(buf)
  const seen = new Map()
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const k = img.px(x, y).slice(0, 3).join()
    seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  const bg = [...seen].sort((a, b) => b[1] - a[1])[0][0].split(',').map(Number)
  let far = { rgb: bg, d: 0 }
  for (const k of seen.keys()) {
    const rgb = k.split(',').map(Number)
    const d = dist(rgb, bg)
    if (d > far.d) far = { rgb, d }
  }
  return { bg, ...far }
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

await check('PP10', '每套皮:日志框和输入框看得出边界,正文和红字看得清、分得开', async () => {
  const skins = await mountAllSkinCss(page)
  const was = await page.evaluate(() => ({ s: document.documentElement.dataset.skin, t: document.documentElement.dataset.theme }))
  const bad = []
  for (const skin of skins) for (const mode of skinModes(skin)) {
    await page.evaluate(([s, t]) => { document.documentElement.dataset.skin = s; document.documentElement.dataset.theme = t }, [skin, mode])
    await sleep(500)
    await shot(page, `plugin-panel-${skin}-${mode}`)
    // 跨过框的上边一条竖线:框外的底色,对框线和框里的底色。
    const edgeOf = async (loc) => {
      const f = await loc.boundingBox()
      const strip = decodePng(await page.screenshot({ clip: { x: Math.round(f.x + f.width / 2), y: Math.round(f.y) - 4, width: 1, height: 9 } }))
      const col = Array.from({ length: strip.height }, (_, y) => strip.px(0, y).slice(0, 3))
      return Math.max(...col.map((c) => dist(c, col[0])))
    }
    const edge = await edgeOf(pane().locator('.integ-log__frame'))
    const input = await edgeOf(pane().locator('input[type=text]').first())
    const rowOf = async (txt) => farthest(await pane().locator('.integ-log__row', { hasText: txt }).locator('span').first().screenshot())
    const plain = await rowOf('开始构建')
    const red = await rowOf('示例错误')
    const apart = dist(plain.rgb, red.rgb)
    console.log(`    ${skin}/${mode}:日志框边 ${edge.toFixed(0)},输入框边 ${input.toFixed(0)},正文对底 ${plain.d.toFixed(0)},红字对底 ${red.d.toFixed(0)},红字对正文 ${apart.toFixed(0)}`)
    if (edge < 8 || input < 8 || plain.d < 150 || red.d < 100 || apart < 40) bad.push(`${skin}/${mode}`)
  }
  await page.evaluate((w) => { document.documentElement.dataset.skin = w.s; document.documentElement.dataset.theme = w.t }, was)
  eq(bad.join(' '), '', '看不清的')
})

// 横幅换成假的:Linux 无头没有通知服务,Mac 上也不该真弹。`show` 只记下来,点击由探针自己发。
await app.evaluate(({ Notification }) => {
  delete process.env.SELENA_BACKGROUND
  globalThis.__banners = []
  Notification.isSupported = () => true
  Notification.prototype.show = function () { globalThis.__banners.push(this) }
})
/** 让插件在 projectId 的面板上发一条通知;回一个「点它」。 */
const banner = async (title, projectId = 'pA') => {
  await act('notify', { title }, projectId)
  await until(() => app.evaluate((_, t) => globalThis.__banners.some((n) => n.title === t), title), { label: `横幅「${title}」` })
  return () => app.evaluate((_, t) => { process.env.SELENA_BACKGROUND = '1'; globalThis.__banners.find((n) => n.title === t).emit('click'); delete process.env.SELENA_BACKGROUND }, title)
}
const shows = async (text) => until(async () => (await pane().innerText().catch(() => '')).includes(text), { timeout: 12_000, label: text })
const settings = () => page.locator('.settings__panel')

await check('PP11', '点通知:项目开着、没开、标签关过,都落到那个面板', async () => {
  const click1 = await banner('项目开着')
  await pick('项目B')
  await page.locator('[aria-label="设置"]').click()
  await settings().waitFor()
  await sleep(300)
  eq(await pane().filter({ hasText: '项目A 的发布' }).count(), 0, '点之前 A 的面板')
  await click1()
  await shows('项目A 的发布')
  await until(async () => (await settings().count()) === 0, { label: '盖着的设置收起' })
  eq(await tab().getAttribute('aria-selected'), 'true', '标签选中')

  const click2 = await banner('标签关过')
  await tab().locator('.tab__close').click()
  await until(async () => (await tab().count()) === 0, { label: '标签关了' })
  await click2()
  await shows('项目A 的发布')

  const click3 = await banner('项目没开')
  await pick('项目B')
  await sleep(300)
  const tabA = page.locator('.ptabs__tab[data-pid="pA"]')
  await tabA.hover()
  await tabA.locator('.ptabs__close').click()
  await until(async () => (await tabA.count()) === 0, { label: '项目A 关了' })
  await until(async () => !(await page.evaluate(() => window.api.plugins.panels())).some((v) => v.projectId === 'pA'), { label: '名单里没有 A' })
  await click3()
  await shows('项目A 的发布')
  eq(await tabA.count(), 1, '项目A 的标签')
})

await check('PP12', '点通知打不开:落到插件详情页并写明原因', async () => {
  const click1 = await banner('不适用', 'pB')
  await pick('项目B')
  // PP8 手动打开过 B 的,PP9 重载后没有了。标签摆着的话点通知就直接打开它,测不到下面这条。
  await until(async () => (await tab().count()) === 0, { label: 'B 没有这枚标签' })
  await pick('项目A')
  await shows('项目A 的发布')
  await click1()
  const page1 = page.locator(`[data-plugin-detail-page="${ID}"]`)
  await page1.waitFor({ timeout: 12_000 })
  has(await page1.locator('[data-plugin-msg]').innerText(), '判断当前项目不适用', '原因')
  await sleep(400)
  await shot(page, 'plugin-panel-notice-why')
  await page1.locator('[data-plugin-open-panel="release"]').click()
  await shows('项目B 的发布')

  await pick('项目A')
  await shows('项目A 的发布')
  const click2 = await banner('停用')
  await page.evaluate((id) => window.api.plugins.setEnabled(id, false), ID)
  await shows('插件已停用')
  await until(async () => (await settings().count()) === 0, { label: '设置收起' })
  const t0 = Date.now()
  await click2()
  await page1.waitFor({ timeout: 12_000 })
  has(await page1.locator('[data-plugin-msg]').innerText(), '停用着', '原因')
  ok(Date.now() - t0 < 5_000, `不用等满十秒(${Date.now() - t0}ms)`)
  await page.locator('[data-plugins-back]').click()
  await page.locator(`[data-plugin-id="${ID}"] [data-plugin-detail]`).waitFor()
  eq(await page.locator('[data-plugin-msg]').count(), 0, '回到列表还挂着的说明')
})

await check('PPE', '全程渲染层没有未捕获异常', async () => {
  eq(JSON.stringify(errors), '[]', '未捕获异常')
})

await app.close()
report()
