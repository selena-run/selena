// Stage 4(焦点/快捷键路由)真机覆盖 —— 秘书面板摘成独立 WebContentsView(Stage 1-3e)之后,
// 全局快捷键路由第一次要认识"焦点在秘书自己的原生 view 里"这件事。见交接文档
// 设计文档 和实现计划 splendid-swinging-sparkle
// (已执行完)。这支验证两件结构性的事:
//
//  · BR 组:`shortcut-router.ts` 的 `activeLayers` 从模块级单例改成了按发信方(event.sender.id)
//    分桶的 `layersBySender`——秘书自己的文档开始上报层栈之后,它不该覆盖主窗口自己那桶。
//  · BT 组:秘书这块原生 view 的 `before-input-event` 以前完全不进 `routeShortcut`(连
//    toggle-butler 自己的默认键位都不例外),`index.ts` 新接的 `handleButlerInput` 分流之后,
//    从秘书内部按这记键应该真能触发它。
//  · BF 组(2026-10-04 加):叫她出来 ⇒ 键盘焦点落进她的输入框;**她自己弹出来的那次不抢**。
//    这一组读的是 `webContents.isFocused()`(Electron 里就是 RenderWidgetHostView 的
//    HasFocus()),跨 webContents 可比 —— 它和 DOM 的 activeElement 是两件独立的事,两头都断言。
//  · BK 组:焦点在它里面时,「发送」和「停下回答」(⌃C ⌃C、⌃C ⌃K、M-x)落在助理自己那一页 ——
//    主窗口当前那条对话同时也在写,动到它就红。发和停只记下来,不真的起会话。
//
// **诚实的边界**(踩过的坑见 memory `gesture-probe-boundaries`/`probe-sampling-scope-trap`):
// BR/BT 两组是用 `sendInputEvent`/`page.keyboard` 直接注入到目标 webContents,不模拟真实的
// OS 级焦点转移 —— 只能证明"这一记键发给谁、就按谁的层/路由规则处理",不能证明"用户按那一下
// 时焦点确实在那儿"。
// BF 组不吃这个亏(它不发键,直接读主进程侧的焦点归属),顺带把原先没覆盖的
// `butler-view.ts` `setVisible(false)` 焦点回收也盖住了:BF1 之后 butler=true/main=false,
// BF2 收起后变回 main=true —— 那一跳就是 `hostWebContents()?.focus()`。
//
// cancel-stack 的 Esc 退出链路已经在 cancel-stack-region-probe.mjs 里独立验证过(8/8 绿),
// 这支不重复测——只在全量验证时原样重跑一遍,确认没有被这次改动波及。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/butler-focus-routing-probe.mjs
// mac 上要前台跑(BF1 / BK1 / BK3 量的是键盘归谁,窗口得真的激活):SELENA_E2E_FOREGROUND=1 node e2e/butler-focus-routing-probe.mjs

import { api, check, eq, group, launchApp, ok, openDrawer, butlerPage, expandButlerChat, pushAgentEvent, report, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

// ⚠️ **必须**是这个字面量:主进程 `butler-log.ts` 只认 `runId === BUTLER_RUN_ID`
// (`shared/butler.ts` 里那个真常量),别的 runId 会被原样放过(同 cancel-stack-region-probe.mjs
// 的用法)。
const BUTLER_RUN = '__butler__'

const goto = (app, target) =>
  app.evaluate(({ BrowserWindow }, t) => {
    BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', t)
    return true
  }, target)

/** 发给**主窗口**自己的 webContents(同 cancel-stack-region-probe.mjs 的 send())。 */
const sendToMain = (app, ev) =>
  app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)

/** 默认键位的那个 `mod`:mac 是 ⌘,别处是 ⌃(用例标题里写的 ⌃F / ⌃. 是后一种)。 */
const MOD = [process.platform === 'darwin' ? 'meta' : 'control']

/** find-in-page 的默认键位。 */
async function pressFindOnMain(app) {
  await sendToMain(app, { type: 'keyDown', keyCode: 'f', code: 'KeyF', modifiers: MOD })
  await sendToMain(app, { type: 'keyUp', keyCode: 'f', code: 'KeyF', modifiers: MOD })
}

/** 找秘书自己那块原生 view 的 webContents id —— 这一局没打开过任何 site/doc 预览,
 *  `contentView.children` 里只会有秘书这一个子 view(同 labs/_butler-callback-ipc-probe.mjs
 *  的取法)。 */
const findButlerWcId = (app) =>
  app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const list = w.contentView.children.filter((c) => c !== w.contentView && c.webContents)
    const butler = list[list.length - 1]?.webContents
    return butler ? butler.id : null
  })

/** 直接发给**秘书自己**的 webContents(不是主窗口)——模拟"焦点真的在秘书聊天框里时
 *  按下这记键"。 */
const sendToButler = (app, id, ev) =>
  app.evaluate(({ webContents }, args) => webContents.fromId(args.id)?.sendInputEvent(args.ev), { id, ev })

/** 两份文档各自的**原生键盘焦点**(不是 DOM activeElement)。`webContents.isFocused()` 在
 *  Electron 里读的是 RenderWidgetHostView 的 HasFocus(),跨 webContents 可比。 */
const focusState = (app, butlerId) =>
  app.evaluate(({ BrowserWindow, webContents }, id) => {
    const main = BrowserWindow.getAllWindows()[0].webContents
    const b = id == null ? null : webContents.fromId(id)
    return { main: main.isFocused(), butler: b && !b.isDestroyed() ? b.isFocused() : null }
  }, butlerId)

/** mac 上默认后台跑,窗口没激活,`isFocused()` 两边都是 false —— 那种红不是焦点给错了人。 */
const NOT_ACTIVE =
  process.platform === 'darwin' && process.env.SELENA_E2E_FOREGROUND !== '1'
    ? ';窗口没激活时两边都是 false,这一条要 SELENA_E2E_FOREGROUND=1 前台跑'
    : ''

/** 秘书自己那份文档里的 activeElement 长什么样。 */
const activeInButler = (bp) =>
  api(bp, () => {
    const el = document.activeElement
    return {
      tag: el ? el.tagName : null,
      cls: el && typeof el.className === 'string' ? el.className : null,
      isBarInput: !!(el && el.classList && el.classList.contains('butler-drawer__barinput'))
    }
  })

/**
 * 等抽屉收起/露出 —— **不要**用 `bp.waitForSelector`:
 *   · 收起态是 `.butler-drawer.is-hidden`(`display:none`),Playwright 默认等的是"可见",
 *     永远等不到(实测 10 次都报 `locator resolved to hidden`,超时才红);
 *   · 这块 view 被 `setVisible(false)` 藏起来之后 Electron 会冻掉它的渲染生命周期,而
 *     `waitForFunction` 默认靠 rAF 轮询 —— 在冻住的文档里那口轮询也跟着停。
 * 所以自己拿 `api()` + 定时 sleep 轮询(evaluate 不吃这两样的亏)。
 */
/**
 * 从主进程合成一条 `butler:event` —— **只发给主窗口**:要触发的是 `useButler.ts` 里那段
 * `onChange`(`setButlerSelfOpened` / `setButlerOpen` 都是主窗口的 state),秘书那份文档没有
 * 这个开关。
 *
 * ⚠️ 别用 harness 的 `pushAgentEvent`:那条走的是 `agent:event`(SDK 流),和秘书的
 *    `butler:event` 是两条完全不同的通道 —— 发错了不报错,只是什么都不发生。
 */
const pushButlerEvent = (app, event) =>
  app.evaluate(({ BrowserWindow }, ev) => {
    const w = BrowserWindow.getAllWindows()[0]
    if (w && !w.webContents.isDestroyed()) w.webContents.send('butler:event', ev)
  }, event)

async function waitDrawer(bp, hidden, timeout = 5_000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const got = await api(bp, () => !!document.querySelector('.butler-drawer.is-hidden'))
    if (got === hidden) return
    if (Date.now() > deadline) throw new Error(`waitDrawer(hidden=${hidden}) 等了 ${timeout}ms 没等到`)
    await sleep(100)
  }
}

const focusButlerChatInput = (bp) =>
  api(bp, () =>
    document
      .querySelector('[data-focus-region="butler-chat"] textarea, [data-focus-region="butler-chat"] input')
      ?.focus()
  )

async function openDrawerWithChat(app, page) {
  await openDrawer(app, page)
  const bp = await butlerPage(app)
  await pushAgentEvent(app, { kind: 'assistant-text', runId: BUTLER_RUN, text: '攒一条历史,好让抓手长出来。' })
  await bp.waitForSelector('.butler-drawer__grip', { timeout: 5_000 })
  await expandButlerChat(app)
  return bp
}

group('助理 Stage 4 · 焦点/快捷键路由')

// ═══════════════════════════════════════════════════════════════════════════
// BR 组:层栈按发信方分桶,秘书报的层不会覆盖主窗口自己那桶
// ═══════════════════════════════════════════════════════════════════════════
{
  const M = await launchApp({ seed: defaultSeed() })
  const { app, page } = M

  await check(
    'BR1',
    '★ 助理聊天框聚焦报 butler 层之后,主窗口的 ⌃F 仍然按它自己最后报的 tasks 层路由(不被助理的层报覆盖)',
    async () => {
      // 顺序很关键:先把秘书这套开起来(这中间点标题栏按钮、expandButlerChat 都只碰
      // 秘书自己的文档或主进程 IPC,不会再碰主窗口自己的 DOM 焦点),最后才在主窗口自己的
      // 文档里把焦点钉在 tasks 锚点上 —— 这样"主窗口最后一次上报的层"确定就是 tasks,
      // 不会被后面任何一步意外带偏。
      const bp = await openDrawerWithChat(app, page)
      await focusButlerChatInput(bp)
      await sleep(200)
      const butlerLayerOk = await api(bp, () => !!document.querySelector('[data-focus-region="butler-chat"]'))
      ok(butlerLayerOk, '前提:助理聊天锚点该已经挂载(startLayerReporting 才报得出 butler 层)')

      // 打开待办会把秘书这一层结构性按下去(同 cancel-stack-region-probe.mjs 的 BH3)——
      // 这不影响本条要验的事:main 窗口会不会把 tasks 层报错,只是秘书面板此刻看不见了。
      await goto(app, { kind: 'tasks', taskId: 't-c' })
      await page.waitForSelector('.tasks-stage:not(.is-hidden)', { timeout: 15_000 })
      await api(page, () => document.querySelector('[data-focus-region="tasks"]')?.focus())
      await sleep(250)

      await pressFindOnMain(app)

      // 轮询等结果落定,不用固定 sleep:2026-10-31 一次负载下的跑法读到 {findbars:0,taskFindFocused:false}
      // —— 两样都没发生 = 这记键 300ms 内还没处理完,不是路由错(路由错会开出 `.findbar`)。
      // 判别力不变:bug 路径下焦点永远进不了 tasks 框,3s 等满照样红,而且 findbars 会是 1。
      const readSt = () =>
        api(page, () => ({
          findbars: document.querySelectorAll('.findbar').length,
          taskFindFocused: document.activeElement === document.querySelector('[data-find-input="tasks"]')
        }))
      let st = await readSt()
      for (let t0 = Date.now(); !st.taskFindFocused && st.findbars === 0 && Date.now() - t0 < 3000; ) {
        await sleep(100)
        st = await readSt()
      }
      await sleep(150) // 落定后再补一拍,防"先聚焦、随后又开出 findbar"的双发
      st = await readSt()
      console.log('   BR1:', JSON.stringify(st))
      // findScopeFor(false, layers) 的判据:layers 里有 'tasks' ⇒ 焦点落进待办自己的
      // "搜标题"框、不开悬浮查找栏;只有在 main 窗口这桶被秘书报的 ['global','butler'] 覆盖
      // 掉(= 退回没分桶之前的 bug)时,才会读不到 'tasks'、落到 findScopeFor 兜底的 'chat'
      // 分支,开出一条 `.findbar`。
      eq(st.findbars, 0, `main 窗口该还按自己报的 tasks 层路由,不该开出悬浮查找栏——实际 ${JSON.stringify(st)}`)
      ok(
        st.taskFindFocused,
        `⌃F 该落进待办自己的"搜标题"框 —— 说明 findScopeFor 读到的是 main 自己那桶的 'tasks' 层,没被助理报的 'butler' 顶掉`
      )
    }
  )

  await M.app.close()
}

// ═══════════════════════════════════════════════════════════════════════════
// BT 组:焦点在秘书自己的 webContents 里时,toggle-butler 这记键真能从里面触发
// ═══════════════════════════════════════════════════════════════════════════
{
  const M = await launchApp({ seed: defaultSeed() })
  const { app, page } = M

  await check(
    'BT1',
    '★ 直接发给助理自己 webContents 的 ⌃.(toggle-butler 默认键位)能把面板关掉 —— 证明 handleButlerInput 真的接上了 routeShortcut',
    async () => {
      const bp = await openDrawerWithChat(app, page)
      await focusButlerChatInput(bp)
      await sleep(200)

      const id = await findButlerWcId(app)
      ok(typeof id === 'number', `没找到助理自己的 webContents id,实际 ${id}`)

      // 改前:秘书这块原生 view 的 before-input-event 完全不进 routeShortcut,这记键会被
      // 原样放行,秘书自己的文档也没有任何东西认识 ⌃. ——面板不会关。
      await sendToButler(app, id, { type: 'keyDown', keyCode: '.', code: 'Period', modifiers: MOD })
      await sendToButler(app, id, { type: 'keyUp', keyCode: '.', code: 'Period', modifiers: MOD })
      await sleep(600)

      const hidden = await api(bp, () => !!document.querySelector('.butler-drawer.is-hidden'))
      console.log('   BT1: hidden =', hidden)
      ok(
        hidden,
        `⌃. 该触发 toggle-butler 把面板关掉(focusFirst 把焦点拉回主窗口、再发 shortcut:toggle-butler)——实际 hidden=${hidden}`
      )
    }
  )

  await M.app.close()
}

// ═══════════════════════════════════════════════════════════════════════════
// BF 组:叫她出来 ⇒ 光标落进她的输入框(2026-10-04 用户:「秘书面板触发出来后焦点在输入框中」)
//
// 这件事**两头都要做**,少哪一头都是一个不报错的坏体验:
//   · 原生这头(main 的 `pendingFocus`/`redeemPendingFocus`):秘书是独立的 webContents,
//     不给它 `webContents.focus()`,OS 级键盘焦点还在主窗口上 —— 光标看着在框里,打的字落进
//     主对话。
//   · DOM 这头(秘书文档里 `<ButlerHub>` 的聚焦 effect):不设 activeElement,键盘焦点到了
//     这份文档但没落在输入框上,打字什么也不进。
// 所以 BF1 两样都断言,别只验一头。
//
// BF2 是它的反例,守 2026-08-04 那条规矩:**她自己弹出来的那种不抢键盘**。这位
// (`selfOpened`)在 Stage 3e 把 `<ButlerHub>` 摘进独立文档时断了线、一路默认 false,
// 2026-10-04 经 `butler-view:sync` 接回来 —— 没有 BF2,把原生焦点接上去就等于让她每 30 秒
// 一次的主动露面从用户手里抢走键盘。
// ═══════════════════════════════════════════════════════════════════════════
{
  const M = await launchApp({ seed: defaultSeed() })
  const { app, page } = M

  await check(
    'BF1',
    '★ 点标题栏按钮叫她出来:原生键盘焦点该在助理这块 view 上,且它文档里的 activeElement 是收起态输入框',
    async () => {
      await openDrawer(app, page)
      const bp = await butlerPage(app)
      // 聚焦 effect 挂在 rAF 上,原生那头要等 main 真的 `setVisible(true)` 之后才兑现
      // (藏着的 view 调 focus() 是静默失效的)—— 给两拍。
      await sleep(600)

      const id = await findButlerWcId(app)
      ok(typeof id === 'number', `没找到助理自己的 webContents id,实际 ${id}`)

      const f = await focusState(app, id)
      const a = await activeInButler(bp)
      console.log('   BF1: focus =', JSON.stringify(f), ' active =', JSON.stringify(a))

      ok(
        f.butler === true,
        `助理这块原生 view 该拿到键盘焦点(butler-view.ts 的 redeemPendingFocus)——实际 ${JSON.stringify(f)}${NOT_ACTIVE}`
      )
      ok(
        a.isBarInput,
        `助理文档里的 activeElement 该是 .butler-drawer__barinput(<ButlerHub> 的聚焦 effect)——实际 ${JSON.stringify(a)}`
      )
    }
  )

  await check(
    'BF2',
    '★ 她自己弹出来的那次不抢键盘:原生焦点留在主窗口,助理文档的 activeElement 也不该是输入框',
    async () => {
      const bp = await butlerPage(app)
      const id = await findButlerWcId(app)

      // 先收掉(BF1 刚把它开着)。收起时 main 会把焦点还给主窗口(setVisible(false) 那支)。
      await page.locator('.titlebar__butler-btn').click()
      await waitDrawer(bp, true)
      await sleep(400)
      const before = await focusState(app, id)
      ok(before.butler === false, `前提:收起后助理不该还握着键盘焦点 —— 实际 ${JSON.stringify(before)}`)

      // 合成一次"她自己弹出来":useButler.ts 收到 `attention` 且 `autoOpen` 为真、且原本关着时
      // 会 setButlerSelfOpened(true) + setButlerOpen(true)(两个 setState 在同一个事件里,React
      // 批到同一拍 —— 不会有"先抢了键盘再改判"的闪)。
      await pushButlerEvent(app, {
        kind: 'attention',
        autoOpen: true,
        items: [
          {
            id: 'e2e:self-open:1',
            kind: 'meeting',
            title: '她自己弹出来的那种',
            meta: '这条是端到端用的',
            at: new Date().toISOString()
          }
        ]
      })
      await waitDrawer(bp, false)
      await sleep(600)

      const f = await focusState(app, id)
      const a = await activeInButler(bp)
      console.log('   BF2: focus =', JSON.stringify(f), ' active =', JSON.stringify(a))

      ok(
        f.butler === false,
        `她自弹时不该抢原生键盘焦点(ipc 那边 focusOnShow = open && !selfOpened)——实际 ${JSON.stringify(f)}`
      )
      ok(
        !a.isBarInput,
        `她自弹时 DOM 这头也不该把光标塞进输入框(<ButlerHub selfOpened> 那个 effect 直接 return)——实际 ${JSON.stringify(a)}`
      )
    }
  )

  await M.app.close()
}

// ═══════════════════════════════════════════════════════════════════════════
// BK 组:「发送」「停下回答」在助理里归助理
// ═══════════════════════════════════════════════════════════════════════════
{
  const seed = defaultSeed()
  const M = await launchApp({
    macKeys: true,
    seed: {
      ...seed,
      'selena-state.json': {
        version: 1,
        tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: null, sessionId: null, log: [] }],
        activeTabId: 't1'
      }
    }
  })
  const { app, page } = M
  // 只记,不做:这几条要量的是「交给了谁」。真做的话助理会去起一段会话。
  await app.evaluate(({ ipcMain }) => {
    globalThis.__asked = []
    for (const ch of ['butler:send', 'butler:interrupt', 'agent:interrupt']) {
      ipcMain.removeAllListeners(ch)
      ipcMain.on(ch, (_e, what) => globalThis.__asked.push(ch === 'butler:send' ? [ch, what] : [ch]))
    }
  })
  const asked = () => app.evaluate(() => globalThis.__asked.splice(0))
  const busy = (runId, on) => pushAgentEvent(app, { kind: 'busy', runId, busy: on })

  await openDrawer(app, page)
  const bp = await butlerPage(app)
  await sleep(600)
  const id = await findButlerWcId(app)
  const said = (p) => api(p, () => document.querySelector('.echobar__note')?.textContent ?? '')
  const bar = bp.locator('.butler-drawer__barinput, [data-focus-region="butler-chat"] .butler__input').first()

  /** 在助理里按一记。 */
  const inButler = async (keyCode, code, modifiers) => {
    for (const type of ['keyDown', 'keyUp']) await sendToButler(app, id, { type, keyCode, code, modifiers })
    await sleep(160)
  }
  const inMain = async (keyCode, code, modifiers) => {
    for (const type of ['keyDown', 'keyUp']) await sendToMain(app, { type, keyCode, code, modifiers })
    await sleep(160)
  }
  // ⌃C 只在 mac 上是前缀,主进程每一记当场看 process.platform:别处只在按它那一下换成 darwin(同
  // prefix-roots-probe 的 ctrlC)。后一记从主窗口送 —— 前缀一亮焦点就去了那边。
  const platform = (to) => app.evaluate((_e, p) => void Object.defineProperty(process, 'platform', { value: p, configurable: true }), to)
  const cc = async (k) => {
    if (process.platform !== 'darwin') await platform('darwin')
    await inButler('c', 'KeyC', ['control'])
    if (process.platform !== 'darwin') await platform(process.platform)
    await inMain(k, `Key${k.toUpperCase()}`, ['control'])
    await sleep(300)
  }
  /** 叫出 M-x、打名字、回车。`from` 是在哪一页按的 ⌥X;单子总开在主窗口里。`think` = 开出来之后停多久才打字。 */
  const mx = async (from, name, think = 0) => {
    await from('x', 'KeyX', ['alt'])
    await page.waitForSelector('.helm__input', { timeout: 5_000 })
    await sleep(think)
    await page.keyboard.type(name)
    await until(() => api(page, (n) => document.querySelector('.helm__row.is-active')?.textContent.includes(n), name), { label: `选单里选中「${name}」` })
    await page.keyboard.press('Enter')
    await until(() => api(page, () => !document.querySelector('.helm')), { label: '选单收起' })
    await sleep(900)
  }

  await check('BK1', '★ 对话收着、光标在底下那条里:⌃C ⌃C 把草稿发给助理,焦点回来接着打字', async () => {
    await bar.fill('早上好')
    await cc('c')
    const got = await asked()
    eq(got.map((g) => g[0]).join(), 'butler:send', `只该发给助理(实际 ${JSON.stringify(got)})`)
    ok(String(got[0][1]).includes('早上好'), `发的就是那句(实际 ${JSON.stringify(got)})`)
    ok(await api(bp, () => document.querySelector('.butler-drawer').classList.contains('is-chat')), '发送即摊开对话,同回车')
    const f = await focusState(app, id)
    ok(f.butler === true, `键盘该还给助理(实际 ${JSON.stringify(f)}${NOT_ACTIVE})`)
  })

  await check('BK2', '★ 两边都在写:⌃C ⌃K 只停助理的;它没在写就说一句,也不去停主窗口的', async () => {
    await busy('t1', true)
    await busy(BUTLER_RUN, true)
    await bp.waitForSelector('.butler__stop')
    await cc('k')
    eq((await asked()).join(), 'butler:interrupt', '只停助理的')
    eq(await said(bp), '让助理停下了', '助理面板里该说一声')
    await busy(BUTLER_RUN, false)
    await until(() => api(bp, () => !document.querySelector('.butler__stop')), { label: '助理写完了' })
    await cc('k')
    eq((await asked()).join(), '', '没在写,什么都不停')
    eq(await said(bp), '助理没有在写的回答')
  })

  await check('BK3', '★ 从助理里叫 M-x「停下回答」停的是助理的;单子收起焦点回助理', async () => {
    await busy('t1', true)
    await busy(BUTLER_RUN, true)
    // 手快(助理让位的那段退场动画还没演完就选好了)和手慢(它已经整个藏起来)走的是两条路。
    for (const think of [0, 600]) {
      await mx(inButler, 'stop-answer', think)
      eq((await asked()).join(), 'butler:interrupt', '只停助理的')
      await waitDrawer(bp, false)
      eq(await said(bp), '让助理停下了', '助理面板露出来时这句话还在')
      const f = await focusState(app, id)
      ok(f.butler === true, `停 ${think}ms 再选:键盘该回到助理(实际 ${JSON.stringify(f)}${NOT_ACTIVE})`)
    }
  })

  await check('BK4', '★ 之后在主窗口里叫 M-x「停下回答」:停的是主窗口那条', async () => {
    await page.locator('.chat__input[data-active="true"]').click()
    await mx(inMain, 'stop-answer')
    eq((await asked()).join(), 'agent:interrupt')
  })

  await M.app.close()
}

report()
