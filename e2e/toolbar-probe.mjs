// 顶部「项目工具条」的专项验收 —— 在**真实应用**里,用一个 functree 形状的项目。
//
// 为什么非要真跑(单测覆盖不到的四件事):
//   ① 面板注册链路跨三个进程:panels.ts 的表 → 主进程 routeShortcut → preload 的
//      onTogglePanel → usePanels 的 localStorage。⌘⌥T 通不通,只有真按一次才知道。
//   ② 扫盘是真的读盘:functree 的布局(**没有根 package.json**、脚本在 frontend/、
//      Makefile 用前置行 `## name : doc`)在单测里是 mkdtemp 造的,这里要在真 IPC 上再走一遍。
//   ③ 中文名从「作者写的 ## 说明」走到按钮上,中间过了 shared → main → preload → React,
//      任何一段掉链子都是"按钮上是英文"。
//   ④ 两步确认、⚠、终端 tab、退出码 —— 全是渲染出来的真 DOM 与真进程。
//
// 跑法:node e2e/toolbar-probe.mjs

import { chmodSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, clickPanelToggle, eq, group, has, lacks, launchApp, ok, panelOpen, report, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('项目工具条 —— 第四块面板 / 自动发现 / 中文名')

const P = projects()

// ── 把 A 项目做成 functree 的形状 ────────────────────────────────────────────
// 三个关键点一个都不能少:根上**没有** package.json、脚本在 frontend/、说明写在前置行。
const MAKEFILE = [
  'SHELL := /bin/bash',
  '.PHONY: deploy deploy-dev deploy-fe build clean',
  '',
  '## deploy    : 部署线上机(web-prod-01) 的 后端+agent',
  'deploy: build',
  '\t@bash scripts/deploy.sh backend prod',
  '',
  '## deploy-dev: 部署开发机(dev-box-01) 的 后端+agent',
  'deploy-dev:',
  '\t@echo DEPLOY-DEV-OK',
  '',
  '## deploy-fe : 部署线上机(web-prod-01) 的 前端',
  'deploy-fe: build',
  '\t@bash scripts/deploy.sh frontend prod',
  '',
  '## build     : 打包 agent + 编译 backend',
  'build:',
  '\t@echo BUILD-OK',
  '',
  '## clean     : 清理本地构建产物',
  'clean:',
  '\t@echo CLEAN-OK'
].join('\n')
const writeMakefile = (text = MAKEFILE) => writeFileSync(join(P.dirA, 'Makefile'), text)
writeMakefile()
mkdirSync(join(P.dirA, 'frontend'), { recursive: true })
writeFileSync(
  join(P.dirA, 'frontend', 'package.json'),
  JSON.stringify({ scripts: { 'serve:dev': 'FT_ENV=dev vite', build: 'vite build' } }, null, 2)
)
writeFileSync(join(P.dirA, 'dev.sh'), '#!/usr/bin/env bash\n# 本地开发编排\necho DEV-SH-OK\n')
chmodSync(join(P.dirA, 'dev.sh'), 0o755)
// 这两个必须一条都发现不到。
mkdirSync(join(P.dirA, 'node_modules', 'x'), { recursive: true })
writeFileSync(join(P.dirA, 'node_modules', 'x', 'package.json'), JSON.stringify({ scripts: { evilpkg: 'echo NO' } }))
mkdirSync(join(P.dirA, 'a', 'b', 'c'), { recursive: true })
writeFileSync(join(P.dirA, 'a', 'b', 'c', 'package.json'), JSON.stringify({ scripts: { toodeep: 'echo NO' } }))

  // 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const labelsOnBar = () => M.page.$$eval('.projbar__btn .projbar__label', (ns) => ns.map((n) => n.textContent))
const popLabels = () => M.page.$$eval('.runpop__label', (ns) => ns.map((n) => n.textContent))
const popExecs = () => M.page.$$eval('.runpop__exec', (ns) => ns.map((n) => n.textContent))

// ── ① 面板本身 ───────────────────────────────────────────────────────────────

// ⚠️ 2026-11-04 起四颗面板开关收进了标题栏「布局」按钮的浮层(App.tsx 的 LayoutPicker)。
//    开关状态读按钮上的 data-panel-toolbar(panelOpen),点击走 clickPanelToggle ——
//    两个都在 harness.mjs。浮层里那一行和工具条那块 section 仍然共用 aria-label「项目工具条」,
//    clickPanelToggle 已经把定位限定在 .layoutpick__menu 里。
const toolbarOn = () => panelOpen(M.page, 'toolbar').then((v) => String(v))

await check('T1', '起来就有工具条,布局按钮上记着「工具条开着」', async () => {
  await M.page.waitForSelector('.projbar', { timeout: 15_000 })
  eq(await toolbarOn(), 'true', '开关按下态')
})

await check('T1b', '浮层里四颗开关的顺序是 上 → 下 → 左 → 右', async () => {
  await M.page.locator('.titlebar .layoutpick__btn').click()
  await M.page.locator('.layoutpick__menu').waitFor({ timeout: 5_000 })
  const order = await M.page.$$eval('.layoutpick__menu [role="menuitemcheckbox"]', (ns) =>
    ns.map((n) => n.getAttribute('aria-label'))
  )
  await M.page.locator('.titlebar .layoutpick__btn').click()
  await M.page.locator('.layoutpick__menu').waitFor({ state: 'detached', timeout: 5_000 })
  eq(order, ['项目工具条', '底部终端', '对话历史', '展开预览'], '开关顺序')
})

/**
 * 从**主进程**注入一记真按键。
 *
 * ⚠️ 不能用 `page.keyboard.press()`:那是往渲染层注入合成事件,**到不了主进程的
 * `before-input-event`** —— 而面板快捷键整条链路就长在那上面。对照实测过:早就存在的
 * ⌘⌥B 用 page.keyboard 同样一动不动(三种按法都试了),所以那不是功能坏了,是探针够不着。
 *
 * `sendInputEvent` 走的是 Chromium 真正的输入管线,`before-input-event` 会照常触发,
 * 于是「签名对不对得上、routeShortcut 认不认、preload 传不传、usePanels 收不收」这一整条
 * 跨进程的路才算真的验过。
 */
const pressNative = (app, keyCode) =>
  app.evaluate(({ BrowserWindow }, kc) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    wc.focus()
    wc.sendInputEvent({ type: 'keyDown', keyCode: kc, modifiers: ['cmd', 'alt'] })
    wc.sendInputEvent({ type: 'keyUp', keyCode: kc, modifiers: ['cmd', 'alt'] })
  }, keyCode)

await check('T2', '★ ⌘⌥T 真的走通了主进程 before-input-event 那条链路', async () => {
  // 先拿对照组确认这套注入手法本身是有效的 —— ⌘⌥B 是早就在用的底部终端。
  const termBefore = await M.page.locator('.termdock:not(.termdock--hidden)').count()
  await pressNative(M.app, 'b')
  await sleep(400)
  ok(
    (await M.page.locator('.termdock:not(.termdock--hidden)').count()) !== termBefore,
    '对照组 ⌘⌥B 有反应(说明注入手法有效,下面那条才有意义)'
  )
  await pressNative(M.app, 'b') // 收回去,别影响后面

  await sleep(200)
  await pressNative(M.app, 't')
  await sleep(400)
  eq(await M.page.locator('.projbar').count(), 0, '⌘⌥T 之后工具条')
  eq(await toolbarOn(), 'false', '⌘⌥T 之后布局按钮上记的状态')

  await pressNative(M.app, 't')
  await M.page.waitForSelector('.projbar', { timeout: 5000 })
  eq(await toolbarOn(), 'true', '再按一次又展开')
})

await check('T3', '开关能收放,且状态活过刷新(localStorage)', async () => {
  await clickPanelToggle(M.page, '项目工具条')
  await sleep(250)
  eq(await M.page.locator('.projbar').count(), 0, '收起后工具条')
  eq(await toolbarOn(), 'false', '收起后开关')
  await M.page.reload()
  await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await sleep(500)
  eq(await M.page.locator('.projbar').count(), 0, '刷新后仍然记得是收起的')
  await clickPanelToggle(M.page, '项目工具条')
  await M.page.waitForSelector('.projbar', { timeout: 5000 })
  eq(await toolbarOn(), 'true', '再展开后开关')
})

// ── ② 发现 + 中文名 ─────────────────────────────────────────────────────────

await check('T4', '★ 中文名直接来自 Makefile 里作者写的 ## 说明', async () => {
  await M.page.waitForFunction(() => document.querySelectorAll('.projbar__btn').length > 0, { timeout: 10_000 })
  const bar = await labelsOnBar()
  ok(
    bar.some((l) => l.startsWith('部署线上机')),
    `条上有「部署线上机」(实际:${bar.join(' / ')})`
  )
  ok(bar.some((l) => l.startsWith('部署开发机')), '条上有「部署开发机」')
})

await check('T5', '★ functree 的布局:根上没有 package.json,serve:dev 在 frontend/', async () => {
  await M.page.locator('.projbar__more').click()
  await M.page.waitForSelector('.runpop', { timeout: 5000 })
  const execs = await popExecs()
  const all = await popLabels()
  ok(
    execs.some((e) => e.includes('frontend/') && e.includes('serve:dev')),
    `发现了 frontend/ 里的 serve:dev(实际:${execs.join(' | ')})`
  )
  ok(all.includes('开发服务'), `frontend 那条走词表合成成「开发服务」(实际:${all.join(' / ')})`)
  ok(all.includes('本地开发编排'), '根上 dev.sh 的说明取自脚本头注释')
})

await check('T6', '★ 撞名消歧 —— deploy 与 deploy-fe 的说明第一小句一模一样', async () => {
  const all = await popLabels()
  ok(all.includes('部署线上机 (deploy)'), `「部署线上机 (deploy)」(实际:${all.join(' / ')})`)
  ok(all.includes('部署线上机 (deploy-fe)'), '「部署线上机 (deploy-fe)」')
})

await check('T7', '该丢的一条都没进来(node_modules / 深度>2 / SHELL:= / .PHONY)', async () => {
  const all = (await popLabels()).join(' ')
  const execs = (await popExecs()).join(' ')
  lacks(execs, 'evilpkg', 'node_modules 里的 script')
  lacks(execs, 'toodeep', '深度 >2 的 script')
  lacks(all, 'SHELL', 'SHELL := 那一行')
  lacks(all, 'PHONY', '.PHONY 那一行')
})

await check('T8', '★ 改名之后锁住(自动命名不再碰它),「恢复自动命名」能解开', async () => {
  // ⚠️ **按 data-cmd-id 定位,不能按文字**:一进入改名态,标签文字就被输入框取代了
  // (placeholder 不算 textContent),按 hasText 找的那一行当场就不见了。
  const row = M.page.locator('[data-cmd-id="make::deploy-dev"]')
  await row.locator('.runpop__act[aria-label="更多"]').click()
  await M.page.locator('.runpop__mi', { hasText: '改名' }).first().click()
  const input = row.locator('.runpop__rename')
  await input.waitFor({ timeout: 5000 })
  await input.fill('发测试')
  await input.press('Enter')
  await M.page.waitForFunction(
    () => document.querySelector('[data-cmd-id="make::deploy-dev"] .runpop__label')?.textContent === '发测试',
    { timeout: 5000 }
  )
  eq(await row.locator('.runpop__lock').count(), 1, '改过名的那行带一枚锁')

  // ★ 锁住之后,把 Makefile 的说明换成完全不同的一句 —— 按钮名必须一个字都不动。
  // (新说明刻意写短:docLabel 的上限是 20 个显示宽度,超了会截成「…」,那样断言就得跟着算。)
  writeMakefile(MAKEFILE.replace('部署开发机(dev-box-01) 的 后端+agent', '换了一句'))
  await M.page.locator('.runpop__rescan').click()
  await sleep(700)
  eq(
    await M.page.locator('[data-cmd-id="make::deploy-dev"] .runpop__label').textContent(),
    '发测试',
    '★ 说明变了之后的按钮名(必须还是他改的那个)'
  )

  await row.locator('.runpop__act[aria-label="更多"]').click()
  await M.page.locator('.runpop__mi', { hasText: '恢复自动命名' }).first().click()
  await M.page.waitForFunction(
    () => document.querySelector('[data-cmd-id="make::deploy-dev"] .runpop__label')?.textContent === '换了一句',
    { timeout: 5000 }
  )
  // 还原,后面几条还要用原来那几个名字。
  writeMakefile()
  await M.page.locator('.runpop__rescan').click()
  await M.page.waitForFunction(
    () => document.querySelector('[data-cmd-id="make::deploy-dev"] .runpop__label')?.textContent === '部署开发机',
    { timeout: 5000 }
  )
})

await check('T8b', '自己加一条命令,能跑、能删', async () => {
  await M.page.locator('.runpop__add-open').click()
  const ins = M.page.locator('.runpop__add-in')
  await ins.nth(0).fill('起本地全栈')
  await ins.nth(1).fill('./dev.sh')
  await M.page.locator('.runpop__add-ok').click()
  await M.page.waitForFunction(
    () => [...document.querySelectorAll('.runpop__label')].some((n) => n.textContent === '起本地全栈'),
    { timeout: 5000 }
  )
  const id = await M.page.locator('.runpop__row', { hasText: '起本地全栈' }).first().getAttribute('data-cmd-id')
  ok(id.startsWith('custom:'), `自定义命令的 id 带前缀(实际 ${id})`)

  await M.page.locator(`[data-cmd-id="${id}"] .runpop__act[aria-label="更多"]`).click()
  await M.page.locator('.runpop__mi', { hasText: '删除这条' }).first().click()
  await M.page.locator('.runpop__mi', { hasText: '确认删除' }).first().click()
  await M.page.waitForFunction(
    () => ![...document.querySelectorAll('.runpop__label')].some((n) => n.textContent === '起本地全栈'),
    { timeout: 5000 }
  )
})

// T9 原本量「指为本项目的预览命令之后,它就从条上消失」。**这件事整个不存在了** ——
// c10fccf(I4)删掉了 isPreview 字段和 DevServerManager:现在**每条**长驻命令跑起来都会被
// 嗅监听端口、自己长出一个预览标签,不再挑一条出来特殊对待,那个菜单项也一并删了
// (见 run-popover.tsx:169 那条注释)。所以这里不是"断言要跟着改",而是被测的行为没了。
//
// 换上来的新行为(pty 抓到端口 → 开预览标签)现在有自己的一支:**preview-chain-probe.mjs**
// (2026-08-19),真起一路 pty 走完整链路。这里不重复,只留这条指路 —— 那支还顺带覆盖
// 「自己加一条命令」的另一半(档位判定 dev/build 决定嗅不嗅),和上面 T8b 是同一个入口。

// ── ③ 两步确认 ───────────────────────────────────────────────────────────────

await check('T10', '★ 生产部署:带 ⚠、要两步、4 秒不动自己撤销', async () => {
  const prod = M.page.locator('.projbar__btn', { hasText: '部署线上机' }).first()
  has(await prod.textContent(), '⚠', '生产那颗的文案')
  await prod.click()
  await sleep(200)
  has(await prod.textContent(), '确认', '第一次点之后的文案')
  ok(await prod.evaluate((el) => el.classList.contains('is-confirm')), '进了警示态')
  await sleep(4400)
  lacks(await prod.textContent(), '确认', '4 秒后的文案')
})

// ── ④ 真跑一条 ───────────────────────────────────────────────────────────────

await check('T11', '★ 一次性命令:自动弹终端、长出 tab、跑完打 ✓', async () => {
  await M.page.locator('.projbar__btn', { hasText: '部署开发机' }).first().click()
  await M.page.waitForSelector('.termdock:not(.termdock--hidden)', { timeout: 10_000 })
  await M.page.waitForSelector('.docktabs', { timeout: 10_000 })
  const tabs = await M.page.$$eval('.docktab', (ns) => ns.map((n) => n.textContent))
  ok(tabs.length >= 2, `tab 条上有 shell + 这条命令(实际:${tabs.join(' | ')})`)
  ok(tabs.some((t) => t.includes('部署开发机')), '命令那个 tab 在')

  // Makefile 里是 `@echo DEPLOY-DEV-OK`,退出码 0。
  await M.page.waitForFunction(
    () => [...document.querySelectorAll('.docktab')].some((n) => n.classList.contains('is-ok')),
    { timeout: 25_000 }
  )
  eq((await M.page.locator('.projbar__btn .projbar__outcome').first().textContent()).trim(), '✓', '条上的结论')
})

await check('T12', '★ 输出留在主进程的环形缓冲里(重载后补屏靠它)', async () => {
  // ⚠️ 不读 xterm 的 DOM:它渲染到 canvas,innerText 拿到的是空白。读 `terminal.replay`
  // —— 那既是真正的输出来源,也正是重载之后补屏走的那条路。
  const backlog = await api(M.page, () => window.api.terminal.replay('run-pA-make::deploy-dev'))
  has(backlog, 'DEPLOY-DEV-OK', '主进程缓冲里的输出')
})

await check('T13', '★ 停一条长驻命令:画的是「已停止」,不是绿勾', async () => {
  // 这是本功能里代价最高的那个单点错误:pty 被信号杀死时 exitCode 常常是 0,而
  // kill() 是 dispose-first 的、根本不发 exit —— 两个坑叠起来就是"点停止,界面说部署成功"。
  await M.page.locator('.runpop, .projbar').first().waitFor()
  const before = await api(M.page, () => document.querySelectorAll('.docktab').length)
  // 用那条长驻的(frontend 的 serve:dev)。它默认没钉在条上,这里钉一下 —— 下面要点条上那颗按钮。
  // (从前这儿还得先「取消预览身份」它才回得到条上;那个身份 c10fccf 删了,见上面 T9 的位置。)
  await M.page.locator('.projbar__more').click()
  await M.page.waitForSelector('.runpop', { timeout: 5000 })
  const row = M.page.locator('.runpop__row', { hasText: '开发服务' }).first()
  // 幂等地钉上:已经钉着就别点(那一下是**取消**钉住,条上反而没了)。
  if ((await row.locator('.runpop__pin').getAttribute('aria-pressed')) !== 'true') {
    await row.locator('.runpop__pin').click()
    await sleep(300)
  }
  await M.page.keyboard.press('Escape')
  await sleep(300)

  await M.page.locator('.projbar__btn', { hasText: '开发服务' }).first().click()
  await M.page.waitForFunction((n) => document.querySelectorAll('.docktab').length > n, before, { timeout: 10_000 })
  // 长驻的按钮跑起来变「停止…」
  const stopBtn = M.page.locator('.projbar__btn', { hasText: '停止开发服务' })
  await stopBtn.first().waitFor({ timeout: 10_000 })
  await stopBtn.first().click()
  await M.page.waitForFunction(
    () =>
      [...document.querySelectorAll('.docktab')].some(
        (n) => n.textContent.includes('开发服务') && n.getAttribute('title') === '已停止'
      ),
    { timeout: 10_000 }
  )
  const tab = M.page.locator('.docktab', { hasText: '开发服务' }).first()
  ok(!(await tab.evaluate((el) => el.classList.contains('is-ok'))), '★ 停掉的那条**不能**是绿勾')
  ok(await tab.evaluate((el) => el.classList.contains('is-fail')), '画成"没成功"')
})

await check('T14', '整趟下来没有 CSP 违规、没有页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()
report()
