// UX-1「卡在等你、而 Selena 不在前台」的系统横幅 + Dock 角标 —— 在**真实应用**里验接线。
//
// 判据(发不发 / 发什么 / 撤哪个 key)在 renderer/prompt-banner.ts,单测钉住了;主进程 park 的
// finish 兜底撤销在 main/ipc-context.test.ts;Dock 角标的数(🔔 + 停在卡上等你的对话数)在主进程
// 从 pending 表合成,真 pending 表那一段由 main/system-ipc.test.ts 钉。这支只验单测够不着的那一层:
// App.tsx 里三个订阅(onPermissionRequest / onQuestion / onPromptResolved)真的接上了,在真页面里
// `document.hasFocus()` 读到的就是那块屏的焦点;以及打包后的主进程里 badge:set → Dock 那根线(UB6)。
//
// 怎么看出"叫了 / 撤了":在主进程的 ipcMain 上**多挂一个监听**,记下渲染层送来的
// `notify:show` / `notify:dismiss` / `badge:set`(原来那个监听照常跑 —— 后台模式下
// systemNotify 一条不发,所以桌面上不会真弹横幅;这里量的是渲染层**有没有叫**)。Dock 上真写了
// 几,看主进程 `app.setBadgeCount` 的入参(包一层记账,原函数照调)。
//
// ⚠️ Dock 的「等你」那一半这里**验不到**:卡是合成的,主进程 pending 表里没有它们,而那一半只从
//    pending 表数(第一版是渲染层按标签数、经 badge:set 报上来,复核实测推翻:最后一扇窗关掉后
//    卡在手机上答掉,没有渲染层再报,Dock 挂着幽灵数)。所以 UB1–UB5 不再断言角标;UB6 反过来
//    用这一点钉「渲染层只报 🔔、不再自己加等待数」—— 否则真卡会被数两遍。
//
// 焦点:⚠️ Playwright 默认开着 CDP 的**焦点模拟**(Emulation.setFocusEmulationEnabled),页面里
// `document.hasFocus()` 恒为 true —— 不关掉它,窗口 blur 了也照样读到 true,"失焦"那几格就是在
// 一块自以为有焦点的屏上测(2026-11-07 实测:模拟开着时 blur 之后仍是 true)。所以 `unfocus()`
// 先关模拟、再让窗口 blur,并且等到页面真读到 false;UB0 把这个前提单独量出来。
// ⚠️ 点过页面(答卡)之后焦点回到页面上,而这时再 blur 窗口**不再生效** —— 实测(xvfb):点一下
// 「允许」之后 unfocus 等 3s 也等不到 false。原因没深挖(推测是窗口那一层已经不算 active,blur
// 成了空操作,未验证)。所以要点按钮的那几格排在所有"失焦"格**之后**,顺序是刻意的,别挪。
// "聚焦时不叫"那一格(UB5)不去抢 OS 焦点(会在人正工作的桌面上弹窗,invisible-probe 的 IV7),
// 而是把焦点模拟重新打开 —— 那是 Chromium 自己的"这块屏有焦点"状态,不碰 OS。
//
// 卡是**合成**的(harness 的 pushPermission / 主进程 send agent:question),主进程没有对应的
// pending ⇒ 答了也不会有 `prompt-resolved`。所以这里在主进程挂一个替身:收到
// `agent:permission-response` 就照 park 的 registerPending 回调那样广播一条
// `agent:prompt-resolved`(by:'answered')。中断那条路直接广播 by:'aborted'。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/prompt-banner-probe.mjs

import { check, eq, group, launchApp, ok, pushPermission, report, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const P = projects()
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString()

const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '修登录页', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] },
        { id: 't2', title: '另一条', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
      // 一条未读 warn ⇒ 🔔 = 1。UB6 拿它确认 badge:set → 主进程 → Dock 这根线真通着(只有合成卡的话
      // 这根线断了也是一片 0,看不出来)。
      notifications: [{ id: 'n1', ts: ago(2), title: '飞书没读到', body: '飞书还没授权(或者过期了)。', read: false, level: 'warn' }]
    }
  }
})
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// ── 主进程侧:记账 + 答卡替身 ────────────────────────────────────────────────
await app.evaluate(({ ipcMain, BrowserWindow, app: a }) => {
  const log = []
  globalThis.__ux1 = log
  ipcMain.on('notify:show', (_e, title, body, target, key) => log.push({ ch: 'show', title, body, target, key }))
  ipcMain.on('notify:dismiss', (_e, key) => log.push({ ch: 'dismiss', key }))
  ipcMain.on('badge:set', (_e, n) => log.push({ ch: 'badge', n }))
  // Dock 上真写了几:包一层记账,原函数照调。
  const setBadgeCount = a.setBadgeCount.bind(a)
  a.setBadgeCount = (n) => {
    log.push({ ch: 'dock', n })
    return setBadgeCount(n)
  }
  // 替身:合成卡没有 pending,答了不会有回执。照 park 的 registerPending 回调广播一条。
  ipcMain.on('agent:permission-response', (_e, requestId, decision) => {
    const behavior = decision && typeof decision === 'object' ? decision.behavior : undefined
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.webContents.isDestroyed()) {
        w.webContents.send('agent:prompt-resolved', { requestId, by: 'answered', ...(behavior ? { behavior } : {}) })
      }
    }
  })
})

const calls = () => app.evaluate(() => globalThis.__ux1.slice())
const reset = () => app.evaluate(() => void (globalThis.__ux1.length = 0))
const shows = async () => (await calls()).filter((c) => c.ch === 'show')
const dismisses = async () => (await calls()).filter((c) => c.ch === 'dismiss').map((c) => c.key)
/** 某一路(`badge` = 渲染层报的 🔔 / `dock` = 主进程真写进 Dock 的)最近一次的数,没有过 = null。 */
const last = async (ch) => {
  const b = (await calls()).filter((c) => c.ch === ch)
  return b.length ? b[b.length - 1].n : null
}
const resolved = (requestId, by) =>
  app.evaluate(
    ({ BrowserWindow }, p) => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('agent:prompt-resolved', p)
    },
    { requestId, by }
  )
const pushQuestion = (q) =>
  app.evaluate(({ BrowserWindow }, req) => {
    const w = BrowserWindow.getAllWindows()[0]
    if (w && !w.webContents.isDestroyed()) w.webContents.send('agent:question', req)
  }, q)

const bashReq = (requestId, runId = 't1') => ({
  runId,
  requestId,
  tool: 'Bash',
  title: '运行一个命令',
  summary: 'AI 想在你的项目里运行一个命令。',
  danger: 'normal',
  technical: 'npm test -- --run src/x.test.ts',
  allowAlways: false
})

group('UX-1 · 卡在等你 → 系统横幅 / Dock 角标的接线')

const cdp = await page.context().newCDPSession(page)
/** 真的让出焦点:关掉 Playwright 的焦点模拟,再 blur 窗口,等到页面真读到 false。 */
const unfocus = async () => {
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].blur())
  await until(async () => !(await page.evaluate(() => document.hasFocus())), { timeout: 3000, label: 'document.hasFocus() → false' })
}

await check('UB0', '前提:让出焦点之后这块屏真的没有焦点(不成立的话下面全是假前提)', async () => {
  await unfocus()
  eq(await page.evaluate(() => document.hasFocus()), false, 'unfocus 之后的 document.hasFocus()')
})

await check('UB1', '★ 失焦时来一张权限卡:叫一次横幅,key=perm:<requestId>,标题是对话名,点开回这条对话', async () => {
  await reset()
  await pushPermission(app, bashReq('ub-perm-1'))
  const s = await until(async () => {
    const x = await shows()
    return x.length ? x : null
  }, { timeout: 4000, label: 'notify:show' })
  eq(s.length, 1, 'notify:show 次数')
  eq(s[0].key, 'perm:ub-perm-1', 'eventKey')
  eq(s[0].title, '修登录页', '横幅标题')
  eq(JSON.stringify(s[0].target), JSON.stringify({ kind: 'chat', tabId: 't1' }), '点开去哪')
  // 2026-11-07 起不带命令原文(横幅会上锁屏,命令里常带 token);只说类目。
  eq(s[0].body, '要你放行:运行一个命令', '横幅正文')
  ok(!s[0].body.includes('npm test'), '横幅正文里出现了命令原文')
})

await check('UB2', '澄清卡(另一条对话上):一样叫,标题是那条对话;中断(停一下)时只撤这一张', async () => {
  await reset()
  await pushQuestion({
    runId: 't2',
    requestId: 'ub-ask-1',
    questions: [{ question: '删掉旧的迁移脚本吗?', header: '范围', multiSelect: false, options: [] }]
  })
  const s = await until(async () => {
    const x = await shows()
    return x.length ? x : null
  }, { timeout: 4000, label: 'notify:show(ask)' })
  eq(s[0].key, 'perm:ub-ask-1', 'eventKey')
  eq(s[0].title, '另一条', '横幅标题 = 卡所在的那条对话,不是当前标签')
  eq(s[0].body, '有问题要你答:删掉旧的迁移脚本吗?', '横幅正文')
  await resolved('ub-ask-1', 'aborted')
  await until(async () => (await dismisses()).includes('perm:ub-ask-1'), { timeout: 4000, label: 'dismiss(ask)' }).catch(() => undefined)
  eq(JSON.stringify(await dismisses()), JSON.stringify(['perm:ub-ask-1']), '中断后撤的横幅(只撤这一张)')
})

await check('UB3', '方案确认(ExitPlanMode):正文说「方案等你确认」+ 方案第一行;解决后撤', async () => {
  await reset()
  await pushPermission(app, {
    runId: 't2',
    requestId: 'ub-plan-1',
    tool: 'ExitPlanMode',
    title: '查看执行方案',
    summary: 'AI 已经规划好接下来的步骤,确认后就开始动手。',
    danger: 'normal',
    technical: '# 把登录页拆成三块\n\n1. 先抽出表单\n',
    allowAlways: false
  })
  const s = await until(async () => {
    const x = await shows()
    return x.length ? x : null
  }, { timeout: 4000, label: 'notify:show(plan)' })
  eq(s[0].key, 'perm:ub-plan-1', 'eventKey')
  eq(s[0].title, '另一条', '横幅标题')
  eq(s[0].body, '方案等你确认:把登录页拆成三块', '横幅正文')
  await resolved('ub-plan-1', 'answered')
  await until(async () => (await dismisses()).includes('perm:ub-plan-1'), { timeout: 4000, label: 'dismiss(plan)' }).catch(
    () => undefined
  )
  ok((await dismisses()).includes('perm:ub-plan-1'), '方案解决后没撤横幅')
})

// ── 子 view 焦点 / 失焦补叫(2026-11-07)────────────────────────────────────────
// 页面自己的焦点上面已经让掉了(document.hasFocus() = false)。「窗口仍是前台、焦点在子 view 里」
// 这一态在 xvfb 里没法真造(要一个能抢键盘焦点的原生预览 view,还要窗口管理器配合),所以直接让
// BrowserWindow 发它在那一态下本来就会发的事件:窗口前台 = 'focus',切走 = 'blur'。量的是我们的
// 接线(main/window-active.ts → notify:window-active → App 的 windowActiveRef / 补叫),不是 Electron。
const winEmit = (ev) => app.evaluate(({ BrowserWindow }, e) => void BrowserWindow.getAllWindows()[0].emit(e), ev)
// 时间线上一次只摊 batch[0] 那一张(chat-views.tsx 的 PermissionCard 调用处):UB1 的 ub-perm-1 这时
// 还挂着,新来的权限卡不进 DOM,数卡数读不出它到没到。改用哨兵:同一个 webContents 上随后发一张
// 澄清卡(澄清向导画在权限卡之后,t1 上此时没有别的澄清),IPC 按序到达 —— 哨兵画出来,前面那张
// 权限卡一定已经进了渲染层的 state。哨兵自己也是一张该不该叫的卡,一并断言「不叫」。
const qwizShown = () => page.locator('.perm-inline .perm-card.qwiz').count()

await check('UB7', '★ 焦点在子 view 里(窗口仍是前台、页面自己没焦点):来卡不叫', async () => {
  await reset()
  eq(await page.evaluate(() => document.hasFocus()), false, '前提:页面自己没焦点(没有这一条,这格就退化成 UB5)')
  eq(await qwizShown(), 0, '前提:t1 上此时没有澄清向导(哨兵要靠它从无到有)')
  await winEmit('focus')
  await pushPermission(app, bashReq('ub-perm-v'))
  await pushQuestion({ runId: 't1', requestId: 'ub-ask-sentinel', questions: [{ question: '哨兵', header: '哨兵', multiSelect: false, options: [] }] })
  await until(async () => (await qwizShown()) > 0, { timeout: 4000, label: '哨兵澄清卡画出来' })
  await sleep(300)
  eq(JSON.stringify((await shows()).map((c) => c.key)), '[]', '窗口在前台(焦点在子 view)时叫了的横幅')
  // 收掉哨兵,UB8 的补叫只该看到 ub-perm-v。
  await resolved('ub-ask-sentinel', 'aborted')
  await until(async () => (await qwizShown()) === 0, { timeout: 4000, label: '哨兵收掉' })
})

await check('UB8', '★ 卡还在等时窗口转后台:补叫一次(来卡那一刻窗口在前台、没叫);再转一次不重复,叫过的老卡不重叫', async () => {
  await reset()
  await winEmit('blur')
  const s = await until(async () => {
    const x = await shows()
    return x.length ? x : null
  }, { timeout: 4000, label: '转后台后的补叫' })
  await sleep(300)
  // UB1 那张(ub-perm-1)当时已经叫过,shown 里有,不该再叫;只补叫 UB7 那张没叫过的。
  eq(JSON.stringify((await shows()).map((c) => c.key)), JSON.stringify(['perm:ub-perm-v']), '补叫的 key(只补没叫过的那张)')
  eq(s[0].title, '修登录页', '补叫的标题')
  eq(s[0].body, '要你放行:运行一个命令', '补叫的正文')
  await winEmit('blur')
  await sleep(300)
  eq((await shows()).length, 1, '再转一次后台,横幅总数(不该重复叫)')
  // 收掉这张,别挡 UB4 点「允许」的那张。
  await resolved('ub-perm-v', 'aborted')
  await until(async () => (await dismisses()).includes('perm:ub-perm-v'), { timeout: 4000, label: 'dismiss(ub-perm-v)' })
})

// ⬇ 从这里起要点页面了(焦点会回来),失焦的格子都必须在上面。

await check('UB4', '★ 在桌面上点「允许」答掉:撤同一个 key 的横幅', async () => {
  await page.waitForSelector('.perm-inline .perm-card', { timeout: 4000 })
  await page.locator('.perm-card__actions .btn', { hasText: '允许' }).first().click()
  await until(async () => (await dismisses()).includes('perm:ub-perm-1'), { timeout: 4000, label: 'notify:dismiss' }).catch(
    () => undefined
  )
  ok((await dismisses()).includes('perm:ub-perm-1'), `答完没撤横幅(撤了的:${JSON.stringify(await dismisses())})`)
})

await check('UB5', '对照:同样的卡,页面有焦点时一张都不叫(其余条件全一样,只差焦点)', async () => {
  await reset()
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  ok(await page.evaluate(() => document.hasFocus()), '焦点模拟打开后页面仍读到没焦点 —— 这一格的前提不成立')
  await pushPermission(app, bashReq('ub-perm-2'))
  await page.waitForSelector('.perm-inline .perm-card', { timeout: 4000 })
  await sleep(300)
  eq((await shows()).length, 0, '聚焦时 notify:show 次数')
  await page.locator('.perm-card__actions .btn', { hasText: '拒绝' }).first().click()
  await page.waitForSelector('.perm-inline .perm-card', { state: 'detached', timeout: 4000 })
})

await check('UB6', 'Dock 的线:渲染层只报 🔔,主进程照写;一张卡(主进程 pending 表里没有)不会被渲染层自己加进去', async () => {
  // 重载一次让渲染层重新报 🔔 —— 包记账那会儿它首报早已发过了。
  await reset()
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  // 首次挂载时通知可能还没读进来(先报 0 再报 1),所以等到 1 再读;等不到就让下面的 eq 报出实际值。
  await until(async () => (await last('dock')) === 1, { timeout: 5000, label: 'app.setBadgeCount(1)' }).catch(() => undefined)
  eq(await last('badge'), 1, '渲染层报上来的 🔔(种子里一条未读 warn)')
  eq(await last('dock'), 1, '主进程写进 Dock 的数(🔔 1 + pending 表里 0 条)')
  // 合成卡只到渲染层;Dock 的「等你」那一半只从主进程 pending 表数。渲染层要是又自己把等待的
  // 标签数加进 badge:set(第一版的写法),这里会读到 2 —— 真卡在生产里就会被数两遍。
  await pushPermission(app, bashReq('ub-perm-3'))
  await page.waitForSelector('.perm-inline .perm-card', { timeout: 4000 })
  await sleep(300)
  eq(await last('badge'), 1, '卡出现后渲染层报的数(还是只有 🔔)')
  eq(await last('dock'), 1, '卡出现后 Dock 的数')
})

await app.close()
process.exit(report() ? 0 : 1)
