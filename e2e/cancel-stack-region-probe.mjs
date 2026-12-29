// **查找栏 / 管家聊天抽屉 vs 待办详情** —— cancel-stack.ts 的 region 标真机覆盖。
//
// 背景见 设计文档:`find-bar.tsx`/`butler-hub.tsx`
// 的 `useCancelable(CANCEL_LEVEL.PANEL, ...)` 都登记在 `PANEL=30`,而待办详情登记在
// `SUBPANEL=35`(tasks.tsx)。`fireCancel()` 的数字表本身"数字越大先试",如果没有 region 标,
// 只要待办详情开着(`selectedId` 非空),不管此刻焦点在哪儿,Esc 都会先关掉待办详情 ——
// 这份文档描述的正是这个风险,2026-09-21 已经给两处都打上了第四参 region 标
// (`'find-bar'`/`'butler-chat'`),`cancel-stack.test.ts` 用 `registerCancel` 直接测过
// `fireCancel()` 这个纯函数在给定 region 输入下的行为对不对。
//
// 这支补的是**单测测不到的那一环**:真实 DOM 里 `data-focus-region` 真的按预期时机
// 挂上/摘下,而且两块浮层真的能**同时**挂载在真实页面上 —— 单测里那套输入是手写的,
// 不能证明"这两种浮层在真实应用里到底会不会同时出现在屏幕上"。
//
// ── 两个场景的结论完全不同,分成两组 ──────────────────────────────────────────
//   FB 组(查找栏):真实存在的风险。⌘F 开栏这件事只改 `find` state,不碰 `tasksOpen`/
//   `selectedId`;openTasks() 也不碰 `find` —— 两者互不干扰,**能**同时挂载。
//   BH 组(管家聊天抽屉):读代码 + 真机核对下来,这个风险**不成立**——`openTasks()`
//   无条件 `setButlerOpen(false)`,反过来 `butlerOpen` 变真的那条 effect 无条件
//   `setTasksOpen(false)`,而且 `butlerShown` 的 `modalUp` 判据把 `tasksUp`(含退场那
//   0.18s)也算了进去 —— 两块面板在这个应用里是**结构性互斥**的,不可能同时出现在屏幕上,
//   Esc 判反这件事根本没有发生的舞台。BH 组测的就是这条互斥关系本身。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/cancel-stack-region-probe.mjs

import { api, check, eq, group, launchApp, ok, openDrawer, butlerPage, expandButlerChat, pushAgentEvent, report, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const goto = (app, target) =>
  app.evaluate(({ BrowserWindow }, t) => {
    BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', t)
    return true
  }, target)

const send = (app, ev) =>
  app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)

/** find-in-page 的默认键位:mac 是 ⌘F,别处是 ⌃F(同 findbar-probe.mjs)。主进程 before-input-event
 *  路由,只能走 sendInputEvent,`page.keyboard` 那条派发不经过它。 */
const FIND_MOD = [process.platform === 'darwin' ? 'meta' : 'control']
const pressFind = (app) => send(app, { type: 'keyDown', keyCode: 'f', code: 'KeyF', modifiers: FIND_MOD }).then(() =>
  send(app, { type: 'keyUp', keyCode: 'f', code: 'KeyF', modifiers: FIND_MOD })
)

group('cancel-stack region 标 · 查找栏 / 管家抽屉 vs 待办详情')

// ═══════════════════════════════════════════════════════════════════════════
// FB 组:查找栏 + 待办详情**同时挂载**,焦点在查找栏里,Esc 该关查找栏、待办详情原样留着
// ═══════════════════════════════════════════════════════════════════════════
{
  const M = await launchApp({ seed: defaultSeed() })
  const page = M.page

  await page.waitForSelector('.composer__box textarea', { timeout: 15_000 })
  await sleep(300)

  await check('FB1', '⌃F 在对话上开出查找栏,焦点落进栏里', async () => {
    await api(page, () => document.querySelector('.composer__box textarea')?.focus())
    await pressFind(M.app)
    await page.waitForSelector('.findbar__input', { timeout: 5_000 })
    await sleep(150)
    const focused = await api(page, () => document.activeElement?.className ?? '')
    ok(String(focused).includes('findbar__input'), `开栏后焦点该在查找框,实际 class=${focused}`)
  })

  await check('FB2', '查找栏开着时叫出待办详情(nav:goto taskId):两块**同时**挂载,谁都没被顶掉', async () => {
    await goto(M.app, { kind: 'tasks', taskId: 't-c' })
    await page.waitForSelector('.tv-detail', { timeout: 15_000 })
    await sleep(300)
    const st = await api(page, () => ({
      findbarCount: document.querySelectorAll('.findbar').length,
      tasksStageOpen: !!document.querySelector('.tasks-stage:not(.is-hidden)'),
      hasDetail: !!document.querySelector('.tv-detail'),
      selectedTitle: document.querySelector('.tv-card.is-sel .tv-title')?.textContent ?? null
    }))
    console.log('   FB2:', JSON.stringify(st))
    eq(st.findbarCount, 1, '查找栏没被待办详情的出现顶掉')
    ok(st.tasksStageOpen && st.hasDetail, '待办详情真的开出来了(前提没搭起来,后面测的就是别的东西)')
    ok(!!st.selectedTitle && st.selectedTitle.includes('看合同'), `选中的该是 t-c「看合同」,实际 ${st.selectedTitle}`)
  })

  await check('FB3', '★ 焦点回到查找栏,按 Esc:关的是查找栏,不是待办详情(原 bug 的判据)', async () => {
    // 待办详情此刻铺在查找栏视觉上面(tasks-stage 铺满主区),鼠标点不穿它 —— 用 .focus()
    // 直接把焦点送回查找框,同 _floater-front-focus-probe.mjs 里点回草稿纸输入框的路数。
    await api(page, () => document.querySelector('.findbar__input')?.focus())
    await sleep(200)
    const before = await api(page, () => document.activeElement?.className ?? '')
    ok(String(before).includes('findbar__input'), `前置:焦点该在查找框,实际 ${before}`)

    await page.keyboard.press('Escape')
    await sleep(400)

    const after = await api(page, () => ({
      findbarGone: document.querySelectorAll('.findbar').length === 0,
      tasksStageStillOpen: !!document.querySelector('.tasks-stage:not(.is-hidden)'),
      detailStillThere: !!document.querySelector('.tv-detail'),
      selectedTitle: document.querySelector('.tv-card.is-sel .tv-title')?.textContent ?? null
    }))
    console.log('   FB3:', JSON.stringify(after))
    ok(after.findbarGone, '查找栏该被这记 Esc 关掉')
    ok(
      after.tasksStageStillOpen && after.detailStillThere && !!after.selectedTitle,
      `待办详情不该被误关(原 bug:SUBPANEL(35) > PANEL(30) 恒先试,没有 region 标时会先关详情)—— 实际 ${JSON.stringify(after)}`
    )
  })

  await check('FB4', '再按一次 Esc:这次才轮到待办详情收起(确认上一步不是"详情压根没登记取消"这种假阳性)', async () => {
    await api(page, () => document.querySelector('[data-focus-region="tasks"]')?.focus())
    await sleep(150)
    await page.keyboard.press('Escape')
    await sleep(300)
    const st = await api(page, () => ({
      detailGone: !document.querySelector('.tv-detail'),
      tasksStageStillOpen: !!document.querySelector('.tasks-stage:not(.is-hidden)')
    }))
    console.log('   FB4:', JSON.stringify(st))
    ok(st.detailGone, '焦点在待办自己的锚点上时,Esc 该收起详情')
    ok(st.tasksStageStillOpen, '收起详情不等于关掉整块面板(SUBPANEL 比 PANEL 内一档)')
  })

  await M.app.close()
}

// ═══════════════════════════════════════════════════════════════════════════
// BH 组:管家聊天抽屉 —— 验证它和待办详情**结构性互斥**,原文风险的舞台根本不存在
// ═══════════════════════════════════════════════════════════════════════════
{
  // ⚠️ **必须**是这个字面量:主进程 `butler-log.ts` 只认 `runId === BUTLER_RUN_ID`
  // (`shared/butler.ts` 里那个真常量,值是 `'__butler__'`),别的 runId 会被原样放过 ——
  // 事件压根不会被叠进秘书那条流,`.butler-drawer__grip` 也就永远长不出来
  // (同 butler-summon-probe.mjs 的用法)。
  const BUTLER_RUN = '__butler__'
  const M = await launchApp({ seed: defaultSeed() })
  const page = M.page

  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

  await check('BH1', '先开出一条待办详情', async () => {
    await goto(M.app, { kind: 'tasks', taskId: 't-c' })
    await page.waitForSelector('.tv-detail', { timeout: 15_000 })
    const open = await api(page, () => !!document.querySelector('.tasks-stage:not(.is-hidden)'))
    ok(open, '前置:待办面板该是开着的')
  })

  // ⚠️ `.butler-drawer`/`[data-focus-region="butler-chat"]` Stage 3e 起活在秘书自己的
  // WebContentsView 里,不再是 `page`(主窗口文档)够得着的东西——下面 BH2/BH2b/BH3 分两份
  // document 各查各的,再合成一个对象,别再用 `api(page, …)` 摸它们,会静默查空。
  let bp
  await check('BH2', '★ 叫出管家聊天抽屉:App.tsx 的 butlerOpen effect 无条件关掉待办,不是"盖在上面"', async () => {
    // 抽屉要能拉开对话态(chatOpen=true,PANEL 那条 cancel 才会登记),得先有历史消息
    // 才长得出抓手 —— 同 butler-summon-probe.mjs 的前提。
    // ⚠️ 顺序不能反:`pushAgentEvent` 是从主进程当场广播给**此刻存在的**所有 webContents
    // (harness.mjs `getAllWebContents()`),不是写进一份秘书自己挂载时会补读的持久化历史——
    // 秘书 view 是懒创建的(第一次开抽屉才 `attach()`),这一局此前从没开过管家,此刻还不
    // 存在,先推事件等于推给了空气。必须先 `openDrawer()` 把 view 建出来,再推消息。
    await openDrawer(M.app, page)
    bp = await butlerPage(M.app)
    await pushAgentEvent(M.app, { kind: 'assistant-text', runId: BUTLER_RUN, text: '攒一条历史,好让抓手长出来。' })
    await bp.waitForSelector('.butler-drawer__grip', { timeout: 5_000 })
    await expandButlerChat(M.app)
    await sleep(300)
    const bst = await api(bp, () => ({
      butlerChatOpen: !!document.querySelector('.butler-drawer.is-chat'),
      butlerRegionMounted: !!document.querySelector('[data-focus-region="butler-chat"]')
    }))
    const st = {
      ...bst,
      // ⚠️ `tasksStageOpen` 才是 SUBPANEL 那条 useCancelable 的 `enabled` 判据(App.tsx 里
      // `active={tasksUp}` = `tasksOpen || tasksLeaving`)—— 它假,SUBPANEL 就已经从
      // cancel-stack 里摘掉了,不管 `.tv-detail` 这个 DOM 节点是死是活。
      // `.tv-detail` 本身**不**是判据:待办那一层是"常驻挂载"的设计(收起只是 CSS 隐藏,
      // `selectedId` 原样留着、下次开面板直接回到原处),这里量到它还在 DOM 里是**预期行为**,
      // 不是"两层叠着"的证据 —— 记一笔留着,方便报错时看清楚到底是什么状态。
      ...(await api(page, () => ({
        tasksStageOpen: !!document.querySelector('.tasks-stage:not(.is-hidden)'),
        detailNodeStillMounted: !!document.querySelector('.tv-detail')
      })))
    }
    console.log('   BH2:', JSON.stringify(st))
    ok(st.butlerChatOpen && st.butlerRegionMounted, '前提:管家聊天抽屉真的展开了、region 锚点也挂上了')
    ok(
      !st.tasksStageOpen,
      `管家抽屉一开,待办那一层该被结构性按下去(tasksUp=false ⇒ SUBPANEL 那条 cancel 也跟着摘掉)——实际 ${JSON.stringify(st)}` +
        '(如果这条断言炸了,说明两者能同时"活"在 cancel-stack 上,原文那个 Esc 判反风险就是真的,得回去照 find-bar 那样补 Esc 断言)'
    )
  })

  await check('BH2b', '此刻按 Esc:收的是管家聊天(看板态),待办不会被牵连、也没有诡异地重新冒出来', async () => {
    await api(bp, () => document.querySelector('[data-focus-region="butler-chat"] textarea, [data-focus-region="butler-chat"] input')?.focus())
    await sleep(150)
    // ⚠️ 焦点真落在秘书自己的文档里(上面那句 focus() 就是在 bp 上下的),Esc 必须也发到
    // bp —— Playwright 的 keyboard.press 走 CDP 打给具体那份文档,不跟着 OS 级焦点路由,
    // 发到 page(主窗口)等于谁都没在听(同 butler-split-probe.mjs BS5 那次踩的坑)。
    await bp.keyboard.press('Escape')
    await sleep(400)
    const st = {
      ...(await api(bp, () => ({
        butlerChatOpen: !!document.querySelector('.butler-drawer.is-chat'),
        butlerShown: !document.querySelector('.butler-drawer.is-hidden')
      }))),
      ...(await api(page, () => ({
        tasksStageOpen: !!document.querySelector('.tasks-stage:not(.is-hidden)')
      })))
    }
    console.log('   BH2b:', JSON.stringify(st))
    ok(!st.butlerChatOpen && st.butlerShown, `Esc 该只把聊天收回看板态,面板本身还开着——实际 ${JSON.stringify(st)}`)
    ok(!st.tasksStageOpen, `待办不该被这记 Esc 顺带牵连出来——实际 ${JSON.stringify(st)}`)
  })

  await check('BH3', '反过来:管家抽屉开着时叫出待办,抽屉该被同一条互斥关掉', async () => {
    // BH2b 把它收回了看板态(is-open,不带 is-chat)——这一条只要求"面板还开着",
    // 不要求还在对话态。
    const before = await api(bp, () => !document.querySelector('.butler-drawer.is-hidden'))
    ok(before, '前置:管家面板该还开着')
    await goto(M.app, { kind: 'tasks', taskId: 't-c' })
    await page.waitForSelector('.tv-detail', { timeout: 15_000 })
    await sleep(300)
    const st = {
      ...(await api(page, () => ({
        tasksStageOpen: !!document.querySelector('.tasks-stage:not(.is-hidden)'),
        detailThere: !!document.querySelector('.tv-detail')
      }))),
      ...(await api(bp, () => ({
        butlerShown: !document.querySelector('.butler-drawer.is-hidden')
      })))
    }
    console.log('   BH3:', JSON.stringify(st))
    ok(st.tasksStageOpen && st.detailThere, '待办详情这次该正常开出来')
    ok(!st.butlerShown, `openTasks() 该把管家按下去(display:none)—— 实际 ${JSON.stringify(st)}`)
  })

  await M.app.close()
}

report()
