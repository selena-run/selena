// ⇧⌘W 到底断在哪一环 —— 用户 2026-08-15 报的「cmd+shift+w 没有关闭窗口的效果,但会失焦」,
// 以及 2026-08-16 报的「测试过程中关闭窗口会有系统弹窗」。同一个守卫的两个毛病。
//
// 这一记要走完四环才算数,每一环坏了都是同一个现象(窗口还在),所以必须一环一环量:
//   ① NSMenu 收到加速键          ← **这一环量不了**,sendInputEvent 到不了 NSMenu
//   ② role:'close' 拿得到窗口     ← BrowserWindow.getFocusedWindow() 是不是 null
//   ③ window.close() 触发 'close' ← 主进程那个守卫收得到吗
//   ④ 守卫问出来的那句话看得见吗  ← **这一环终于量得到了**,见下
//
// ── ④ 换了实现,也就换了量法(2026-08-16 下午)──────────────────────────────────
// 从前那句确认是 `dialog.showMessageBox` 弹的**系统面板**,这一环于是只能隔着 macOS 辅助
// 功能 API 去数 NSWindow 的 sheet。上午的结论是「量不到,留给人眼」,两条路都撞了墙:
//    ㈠ **AX 树数 sheet**:osascript 得先进「辅助功能」白名单,否则整棵树读不出来
//       (这台机器就没进,报 -1719),而读不出来和"真的没有 sheet"长得一模一样。
//    ㈡ **恢复真 dialog 自己弹一次**:结果由"抢没抢到焦点"决定,同一份代码两种结局 ——
//       抢到时 NSAlert 挂不住、Electron 立刻回 `{response:1}`(框根本没上屏);抢不到时
//       它**真的 runModal**,主进程 message loop 被 modal session 占死,此后每一次
//       playwright evaluate 全部超时,整支探针挂住不退。
//
// 下午这句话改由**界面自己**说了(renderer/overlays.tsx 的 CloseConfirm),于是 ④ 变成
// 一次普通的 DOM 断言:框在不在、看不看得见、有没有被别的东西盖住、默认焦点落在哪颗按钮上、
// 点了之后窗口关没关。全部确定、不要任何系统权限、也不会把主进程锁死。
// **这是换成应用内框顺带买到的东西**,不是附带损失 —— 值得单独记一笔。
//
// ⚠️ 原生框没删,它降级成了**兜底**:渲染层死了 / 白屏了 / 没在 CLOSE_ACK_MS 内应声才上。
//    那条路平时根本走不到,也就最容易悄悄坏掉 —— C7 专门量它。
//
// ⚠️ **桩装上去就不再还原**(上面 ㈡):这一支从此只跟 `dialog.showMessageBox` 的桩打交道,
//    真 NSAlert 一次都不许弹出来。
//
// ⚠️ **必须前台跑**:SELENA_BACKGROUND=1 下 close 守卫第一行就 `return`(close-guard.test.ts
//    钉着那条),量到的会是"窗口干脆利落地关掉了"——一个漂亮的假绿。所以这里自己把
//    SELENA_E2E_FOREGROUND 打开,**在 import harness 之前**(那一行是模块级读的)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/close-window-probe.mjs
//   (会有一扇窗真的弹出来十几秒,中间挂上几次确认框 —— 探针自己点掉它们;最后那一条 C4
//    会把窗口真的关掉,所以它**刻意排在最末**,排中间会把后面几条拖成「Target page… has
//    been closed」的假红。)

process.env.SELENA_E2E_FOREGROUND = '1'

const { launchApp, group, check, report, ok, eq, sleep, macOnly } = await import('./harness.mjs')
const { defaultSeed } = await import('./seeds.mjs')

// 四环里有两环是 macOS 独有的(NSMenu 收加速键、⇧⌘W 这条 role:'close' 的菜单语义),
// 而整支的题目就是"⇧⌘W 断在哪一环"。灌 mac 键位治不了这个 —— 断的那两环在 Linux 上
// 压根不存在。2026-08-31 在 colima VM 里实测 3/9。
macOnly('题目是 ⇧⌘W 断在 NSMenu / role:close 哪一环 —— 那两环是 macOS 独有的,不是键位问题')

/** 主进程那边的 `CLOSE_ACK_MS`(main/index.ts)。超时兜底那条要等过它。 */
const ACK_MS = 1500
/** 入场动画(`--dur-2`)跑完再量 opacity,否则量到的是淡入中的一帧。 */
const ANIM_MS = 500

const OVERLAY = '[data-close-confirm]'
const CANCEL = '[data-close-confirm-cancel]'
const OKBTN = '[data-close-confirm-ok]'

group('⇧⌘W:关窗这条路断在哪一环')

const M = await launchApp({ seed: defaultSeed() })
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
// ⚠️ Playwright 起的 Electron **默认拿不到 key window**(它不激活应用),而
// `role:'close'` 的入参就是 `BrowserWindow.getFocusedWindow()` —— 不抢焦点的话 C2 必红,
// 而那是探针自己的假红,不是被测的那个 bug。steal:true 是唯一能在 macOS 上真抢过来的路。
// 抢不到也接着往下跑:C3 会兜底传窗口,后面几环的信息比 C2 的绿灯值钱。
let focusTries = []
for (let i = 0; i < 5; i++) {
  const st = await M.app.evaluate(({ app, BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    app.focus({ steal: true })
    w.show()
    w.focus()
    return { focused: w.isFocused(), visible: w.isVisible(), min: w.isMinimized() }
  })
  focusTries.push(`${i}:focused=${st.focused} visible=${st.visible} min=${st.min}`)
  if (st.focused) break
  await sleep(400)
}
console.log('   抢焦点:', focusTries.join('  '))

// ── 环 ②之前:先问 Electron 自己「菜单点下去到底走哪一步」──────────────────────
// 全靠记忆猜 lib/browser/api/menu-item.ts 会猜错版本。把那个函数的源码打出来,
// 一眼就能看出它用的是我们传进去的窗口,还是它自己去 BrowserWindow.getFocusedWindow()。
const clickSrc = await M.app.evaluate(({ Menu }) => {
  const win = Menu.getApplicationMenu()?.items.find((i) => i.label === '窗口')
  // ⚠️ 按 **label** 找,不能按 `role === 'close'` —— 2026-08-17 那一项刻意去掉了 role
  //    (带 role 时动作走 roles.execute,没 key window 就是彻底的 no-op;见 menu.ts)。
  const close = win?.submenu?.items.find((i) => i.label === '关闭窗口')
  // selector 是这里的关键:execute() 返回 false 之后,darwin 上就靠它走
  // `sendActionToFirstResponder` —— 那是一条**完全不同**的路(AppKit 响应链,
  // 不是 window.close()),没有第一响应者时它静默失败。
  const dump = (i) => `${i.role ?? i.label}${i.selector ? ' selector=' + i.selector : ''}`
  return {
    src: String(close?.click ?? '(没有)'),
    selector: close?.selector ?? null,
    sibling: (win?.submenu?.items ?? []).map(dump).join(' / '),
    electron: process.versions.electron
  }
})
console.log(`   Electron ${clickSrc.electron} 的 MenuItem#click:`)
console.log(clickSrc.src.slice(0, 1200).replace(/^/gm, '     '))
console.log(`   role:close 的 selector = ${JSON.stringify(clickSrc.selector)}`)
console.log(`   「窗口」档全体: ${clickSrc.sibling}`)

/**
 * 从菜单点一下「关闭窗口」—— 这就是 NSMenu 点下去之后 Electron 走的那一步
 * (lib/browser/api/menu-item.ts:item.click(event, focusedWindow, focusedWebContents))。
 *
 * ⚠️ **兜底用 getAllWindows()[0]**:探针环境本身就可能抢不到 key window(见 C2),
 *    而这里要量的是"拿到窗口之后这条路通不通"。两件事分开,否则一个环境问题会把
 *    后面几环的信息全遮住。
 */
const clickCloseMenuItem = () =>
  M.app.evaluate(({ BrowserWindow, Menu }) => {
    const w = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    Menu.getApplicationMenu()
      .items.find((i) => i.label === '窗口')
      .submenu.items.find((i) => i.label === '关闭窗口')
      .click(undefined, w, w?.webContents)
    return !!w
  })

/** 主进程里还剩几扇窗。窗口没了时给 -1 而不是抛 —— 抛出去会把真信息遮成一句读不出属性的报错。 */
const windowCount = () =>
  M.app
    .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    .catch(() => -1)

/** 探针的记账本(装在主进程里)。 */
const probeState = () => M.app.evaluate(() => ({ ...globalThis.__closeProbe })).catch(() => null)

// ── 环 ②:菜单项本身 ────────────────────────────────────────────────────────────
// role:'close' 的实现是 `windowMethod(BrowserWindow.getFocusedWindow())`,而 execute()
// 在 focusedWindow 为 null 时**什么都不做、也不报错** —— 那正好是"按了没反应"的形状。
await check('C1', '菜单里那一档确实是 ⌥⌘W 且可用', async () => {
  const info = await M.app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu()
    if (!menu) return { err: '没有应用菜单' }
    const win = menu.items.find((i) => i.label === '窗口')
    if (!win?.submenu) return { err: '没有「窗口」这一档' }
    const close = win.submenu.items.find((i) => i.label === '关闭窗口')
    if (!close) return { err: '「窗口」里没有「关闭窗口」这一项' }
    return { accel: close.accelerator ?? null, enabled: close.enabled, visible: close.visible }
  })
  ok(!info.err, info.err ?? '菜单结构对')
  // ⚠️ 写死是有意的:换键必须有人当场知道。**不许换回 Shift+Cmd+W** —— 那一记 Electron
  //    三处都收不到(e2e/nsmenu-probe.mjs 的实测表),close-guard.test.ts 有一条专门钉它。
  eq(info.accel, 'Alt+Cmd+W', '加速键')
  ok(info.enabled, '菜单项 enabled')
  ok(info.visible, '菜单项 visible')
})

// ── 环 ②:role:'close' 拿不拿得到窗口 ──────────────────────────────────────────
// ⚠️ **抢不到焦点不报红。** `getFocusedWindow()` 是不是 null 由"这台机器此刻谁在前台"
//    决定,和代码无关 —— 同一份代码 2026-08-16 跑出过两种结果(抢到 / 五次全 false)。
//    真正要留住的信息是"焦点没了会怎样",而那件事由 C6 对照组独立量着(role:minimize
//    在同一条 execute 路径上整条接不住),不靠这一条。所以这里:拿得到就顺带验它是主窗口,
//    拿不到就把事实打出来 —— 那正是 ⇧⌘W 要带 click 兜底的现场。
await check('C2', '环 ②:getFocusedWindow() 拿不拿得到窗口(click 兜底的那个入参)', async () => {
  const r = await M.app.evaluate(({ BrowserWindow }) => {
    const focused = BrowserWindow.getFocusedWindow()
    return {
      hasFocused: !!focused,
      sameAsMain: focused ? focused.id === BrowserWindow.getAllWindows()[0].id : false,
      winCount: BrowserWindow.getAllWindows().length,
      closable: BrowserWindow.getAllWindows()[0].isClosable()
    }
  })
  ok(r.closable, '窗口 isClosable')
  if (r.hasFocused) {
    ok(r.sameAsMain, 'getFocusedWindow() 就是主窗口')
  } else {
    console.log(
      `   ⚠️ getFocusedWindow() = null(窗口数 ${r.winCount})—— 探针抢不到焦点。` +
        '这恰好复现了用户那个现场:此时 role:close 的 execute 整条接不住,全靠 click 兜底。'
    )
  }
})

// ── 环 ③:守卫收到了吗,以及**它问出去的是哪一种框** ────────────────────────────
await check('C3', '★★ 触发菜单的 close ⇒ 守卫收到,而且问的是应用内的框(不是系统弹窗)', async () => {
  await M.app.evaluate(({ BrowserWindow, dialog }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const p = { close: 0, nativeCalls: 0, lastOpts: null }
    globalThis.__closeProbe = p
    // 这个监听器**排在主进程那个之后** —— preventDefault 不阻止后续监听器,所以数得到。
    w.on('close', () => p.close++)
    // ⚠️ 桩装上去就**不再还原**(见文件头)。真 NSAlert 抢不到焦点时会 runModal 卡死主进程。
    // ⚠️ 两种签名都要认:`showMessageBox(options)` 和 `showMessageBox(parentWindow, options)`。
    //    守卫这边用的是前者(不挂 parent,否则是这扇透明无标题栏窗口上看不见的 sheet),
    //    写死取第二个参数的话桩会读到 undefined —— 而那和「压根没弹」长得一模一样。
    dialog.showMessageBox = (a, b) => {
      const opts = b ?? a
      p.nativeCalls++
      p.lastOpts = {
        buttons: opts?.buttons ?? null,
        message: opts?.message ?? null,
        hasParent: b !== undefined
      }
      return Promise.resolve({ response: 0, checkboxChecked: false }) // 取消
    }
  })

  ok(await clickCloseMenuItem(), '有窗口可传给 click')
  await sleep(600)
  let seen = await probeState()
  console.log(`   菜单路径: close=${seen.close} 原生框=${seen.nativeCalls}`)

  // 菜单那条路没走通的话,**直接 w.close()** 再量一次 —— 这一步把"role 执行链断了"和
  // "close 守卫本身有问题"分开。两者的现象一模一样(窗口还在),不分开就永远在猜。
  if (seen.close === 0) {
    await M.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await sleep(600)
    seen = await probeState()
    console.log(`   直调 close(): close=${seen.close} 原生框=${seen.nativeCalls}`)
    ok(seen.close === 1, '断点在 role 执行链:menu.click 不触发 close,直调 close() 走通了')
  }
  eq(seen.close, 1, 'close 事件次数')
  // ★ 这一条就是「测试过程中关闭窗口会有系统弹窗」那个报告的闸。原生框只归兜底,
  //   常规路径碰它一次都算回归。
  eq(seen.nativeCalls, 0, '★ 常规路径一次原生框都不许弹')
  // 「问出去了」的证据 —— 框真的到了渲染层。
  await M.page.waitForSelector(OVERLAY, { timeout: 3000 })
  eq(await windowCount(), 1, '正在问的时候窗口当然还在')
})

// ── 环 ④:那句话人看得见吗 ──────────────────────────────────────────────────────
// 上午写的是「这一环量不到,留给人眼」。换成应用内框之后它变成了几条确定的 DOM 断言,
// 而且连"默认焦点落在哪颗按钮上"这种以前根本够不着的东西都量得了。
await check('C8', '★★ 应用内确认框:真的画在屏幕上,而且默认落点是「取消」', async () => {
  await sleep(ANIM_MS) // 等入场动画(--dur-2)跑完,否则量到的是淡入中的一帧
  const box = await M.page.locator(OVERLAY).boundingBox()
  ok(box && box.width > 0 && box.height > 0, `框有实际尺寸(实际 ${JSON.stringify(box)})`)

  const view = await M.page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return { err: '框不在 DOM 里' }
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    // 正中那个点上**最上面**的元素是不是框自己 —— 被别的浮层盖住时这一条会红。
    // (右侧预览那块 WebContentsView 盖不到这里:它画在 DOM 之外,靠 App 的 modalUp
    //  在弹窗期间让它退场 —— close-guard.test.ts 钉着 closeAsk 必须进 modalUp 那条。)
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    const active = document.activeElement
    return {
      opacity: Number(cs.opacity),
      display: cs.display,
      visibility: cs.visibility,
      coversCenter: !!top && (el === top || el.contains(top)),
      // 系统面板是弹在窗口外的独立 NSWindow;这个框必须**长在页面里**。
      inViewport:
        r.top >= -1 && r.left >= -1 && r.bottom <= innerHeight + 1 && r.right <= innerWidth + 1,
      activeIsCancel: !!active?.hasAttribute?.('data-close-confirm-cancel'),
      activeTag: active ? `${active.tagName}.${active.className}` : null,
      hasOk: !!el.querySelector('[data-close-confirm-ok]'),
      text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 140)
    }
  }, OVERLAY)
  console.log(`   框: ${JSON.stringify(view)}`)

  ok(!view.err, view.err ?? '框在 DOM 里')
  ok(view.display !== 'none' && view.visibility !== 'hidden', '框没被藏起来')
  ok(view.opacity > 0.9, `框已经淡入完(opacity=${view.opacity})`)
  ok(view.inViewport, '框整个落在窗口里(它是应用内的一层,不是弹在窗口外的系统面板)')
  ok(view.coversCenter, '框的正中没有被别的东西盖住')
  ok(view.hasOk, '有「关闭窗口」那颗')
  // ★ 防误触的闸。原生框那边是 defaultId: 0 / cancelId: 0,这边是"焦点真的落在取消上" ——
  //   只让它长得像默认项没有用:焦点不在框里的话,那一记回车会落回底下的输入框,
  //   而人以为自己在回答这个框。
  ok(view.activeIsCancel, `默认焦点在「取消」上(实际 ${view.activeTag})`)
})

await check('C9', '★ 按「取消」:框收掉、窗口还在,而且下一次照样问得出来', async () => {
  await M.page.click(CANCEL)
  await M.page.waitForSelector(OVERLAY, { state: 'detached', timeout: 3000 })
  eq(await windowCount(), 1, '取消之后窗口还在')
  eq((await probeState()).nativeCalls, 0, '全程一次原生框都没弹')

  // 「问过一次之后还问不问」。旗没放下的话窗口会从"关不掉"变成"连问都不问就关不掉" ——
  // 比原来更糟的形状,而且没有任何报错。
  await clickCloseMenuItem()
  await M.page.waitForSelector(OVERLAY, { timeout: 3000 })
  ok(true, '第二次触发照样问得出来(closeAsking 放下了)')
  await M.page.click(CANCEL)
  await M.page.waitForSelector(OVERLAY, { state: 'detached', timeout: 3000 })
})

// ── 兜底那条路:渲染层不应声时会怎样 ────────────────────────────────────────────
// 平时根本走不到,所以它是这次改动里**最容易悄悄坏掉**的一条 —— 而它一坏,后果正好是
// 这个守卫存在的意义所反对的两件事之一:要么窗口关不掉也问不出来,要么没问就关了。
await check('C7', '★★ 渲染层没应声 ⇒ 退回原生框;原生框也弹不出来 ⇒ 窗口必须还在', async () => {
  // 掐掉发问那一条消息 = 渲染层永远收不到、也就永远不会 ack。这比在页面里改 window.api
  // 可靠得多:contextBridge 暴露出去的对象在渲染层根本改不动。
  await M.app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    const origSend = wc.send.bind(wc)
    globalThis.__restoreSend = () => {
      wc.send = origSend
    }
    wc.send = (channel, ...args) => {
      if (channel === 'close-guard:ask') return // 装作渲染层白屏 / 这条消息丢了
      origSend(channel, ...args)
    }
    globalThis.__closeProbe.nativeCalls = 0
    BrowserWindow.getAllWindows()[0].close()
  })
  await sleep(ACK_MS + 800) // 计时器是 ACK_MS,多给点余量
  const p = await probeState()
  console.log(`   超时之后: 原生框=${p.nativeCalls} 按钮=${p.lastOpts?.buttons?.join('/')}`)
  eq(p.nativeCalls, 1, '超时之后退回了原生框')
  eq(p.lastOpts?.buttons?.join('/'), '取消/关闭窗口', '兜底框的按钮')
  // ★ 传了 parent 就是 window-modal sheet,而这扇窗是 hiddenInset + 透明背景 + vibrancy ——
  //   那上面的 sheet 用户根本看不见(2026-08-15 的现场:「没有关闭窗口的效果,但会失焦」)。
  //   close-guard.test.ts 那条同名断言扫的是源码文本,这一条是**运行时真的接到了几个参数**。
  eq(p.lastOpts?.hasParent, false, '兜底框不许挂 parent')
  eq(await windowCount(), 1, '兜底框答「取消」⇒ 窗口还在')
  eq(await M.page.locator(OVERLAY).count(), 0, '这一轮渲染层压根没收到发问,应用内的框不该出现')

  // 换成一个**直接 reject** 的桩,量最坏的那条路:连兜底框都弹不出来。
  // 2026-08-16 上午 e2e 抓到过:那时 catch 里写着"宁可关掉,也不要一扇关不掉的窗",于是
  // 整扇窗一声不吭地消失了 —— 所有对话、面板、预览一起没,连那句"要关吗"都没问出口。
  // 两害相权:"这一次没关掉"可逆(再按一次),"没问就关了"不可逆。
  await M.app.evaluate(({ BrowserWindow, dialog }) => {
    const p2 = globalThis.__closeProbe
    p2.rejects = 0
    dialog.showMessageBox = () => {
      p2.rejects++
      return Promise.reject(new Error('探针:装作弹不出来'))
    }
    BrowserWindow.getAllWindows()[0].close()
  })
  await sleep(ACK_MS + 800)
  const r = await probeState()
  console.log(`   reject 之后: 调用=${r.rejects} 窗口数=${await windowCount()}`)
  eq(r.rejects, 1, '兜底框确实被调了并 reject')
  eq(await windowCount(), 1, '★★ 弹不出来时窗口必须还在(不许"没问就关了")')

  // 把发问那条消息接回去,并交回一个"点取消"的桩,让后面的用例从干净状态开始。
  await M.app.evaluate(({ dialog }) => {
    globalThis.__restoreSend?.()
    const p3 = globalThis.__closeProbe
    dialog.showMessageBox = (a, b) => {
      const opts = b ?? a
      p3.nativeCalls++
      p3.lastOpts = { buttons: opts?.buttons ?? null, hasParent: b !== undefined }
      return Promise.resolve({ response: 0, checkboxChecked: false })
    }
  })
})

// ── 环 ①:一记真的 ⌥⌘W,端到端 ────────────────────────────────────────────────
// 关窗挂在主进程的 before-input-event 上(index.ts 的 routeShortcut,紧跟在 leader 等待态
// 之后),所以**真机走的和这里走的是同一条路**:一记真键 → 守卫 → 框上屏。
//
// ⚠️ 这里的"真键"仍是 `sendInputEvent`,它**到不了 NSMenu / Chromium 那一截** ——
//    「这一记键在真机上能不能走到主进程」由 e2e/nsmenu-probe.mjs 单独量(那支发真 CGEvent)。
//    2026-08-17 就是靠那一支才发现 ⇧⌘W 根本到不了主进程,而这一条当时是绿的。
//    **两支缺一不可**:这一条量的是"到了主进程之后对不对",那一支量的是"到不到得了"。
//
// ⚠️ 断言方向:⌥⌘W **必须**被主进程吞掉(不再进渲染进程)。它要是又落到渲染层了,
//    说明 routeShortcut 那一支没接住。
await check('C5', '★★ 一记真的 ⌥⌘W ⇒ 主进程接住 + 确认框上屏(端到端)', async () => {
  // C7 刚让原生框弹过一次,这里要量的是"这一记走没走应用内那条",先把账归零。
  await M.app.evaluate(() => {
    globalThis.__closeProbe.nativeCalls = 0
  })
  await M.page.evaluate(() => {
    globalThis.__keyLog = []
    // 冒泡末端 —— 此刻该 preventDefault 的都已经动过手了。
    window.addEventListener('keydown', (e) => {
      globalThis.__keyLog.push({
        sig: `${e.metaKey ? 'M' : ''}${e.shiftKey ? 'S' : ''}${e.altKey ? 'A' : ''}-${e.code}`,
        prevented: e.defaultPrevented
      })
    })
  })
  const send = (ev) =>
    M.app.evaluate(({ BrowserWindow }, e) => {
      BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
    }, ev)
  const press = async (code, keyCode, modifiers) => {
    await send({ type: 'keyDown', keyCode, code, modifiers })
    await send({ type: 'keyUp', keyCode, code, modifiers })
    await sleep(120)
  }
  // ⚠️ 对照组不能省。只发被测那一记的话,"日志里没有它"既可能是主进程接住了、也可能是整条
  //    sendInputEvent 链路压根没通 —— 分不开。F13 没人要,必然原样落地。
  await press('F13', 'F13', [])
  await press('KeyW', 'w', ['meta', 'alt'])
  const log = await M.page.evaluate(() => globalThis.__keyLog)
  console.log('   渲染层收到的 keydown:', JSON.stringify(log))

  const f13 = log.find((l) => l.sig === '-F13')
  ok(f13 && !f13.prevented, `对照组 F13 原样落地(实际 ${JSON.stringify(f13 ?? null)})`)
  ok(
    !log.some((l) => l.sig === 'MA-KeyW'),
    '⌥⌘W 被主进程接住了 —— 它要是落到渲染层,就说明 routeShortcut 那一支没接住,' +
      '而那时能不能关窗又回去看 NSMenu 的脸色了'
  )

  // ★ 整条链的终点。从前那条路上**永远量不到**这一环,现在量得到了。
  await M.page.waitForSelector(OVERLAY, { timeout: 3000 })
  eq(await windowCount(), 1, '还没回答,窗口一扇都不许少')
  eq((await probeState()).nativeCalls, 0, '走的是应用内那个框,不是原生兜底')

  // 收掉,别把框留给后面几条。
  await M.page.click(CANCEL)
  await M.page.waitForSelector(OVERLAY, { state: 'detached', timeout: 3000 })
})

// ── 对照组:同一条 execute 路径上,role:'minimize' 走不走得通 ──────────────────
// C3 量到 role:'close' 的 click **什么都不做**,但那有两种读法:①`roleList['close']` 这一项
// 在 Electron 39 里是死的;②JS 层的 click 模拟压根代表不了真机(比如缺 key window)。
// 分不开就没法下结论。minimize 和 close 走的是同一个 `roles.execute()`、同样是 windowMethod,
// 用户又亲手验过 ⌘M 真能缩进 Dock —— 它是这里唯一合格的对照组。
await check('C6', '★★ 对照组:同一条 execute 路径上 role:minimize 生效吗', async () => {
  const r = await M.app.evaluate(({ BrowserWindow, Menu }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const item = (role) =>
      Menu.getApplicationMenu()
        .items.find((i) => i.label === '窗口')
        .submenu.items.find((i) => i.role === role)
    if (!w) return { gone: true, hasItem: !!item('minimize') }
    const before = w.isMinimized()
    item('minimize').click(undefined, w, w.webContents)
    return { before, after: w.isMinimized(), hasItem: !!item('minimize') }
  })
  await sleep(400)
  // 窗口可能已经不在了,读不到就报 null,别抛 —— 抛出去会把真相遮住。
  const now = await M.app.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMinimized() ?? null
  )
  console.log(`   minimize: before=${r.before} 同步后=${r.after} 400ms 后=${now}`)
  console.log(
    `   ⇒ execute 在这个环境里${r.after || now ? '接得住' : '整条接不住'}(窗口不是 key window)` +
      `${r.after || now ? '' : ' —— 这正是「关闭窗口」要带 click 兜底的理由'}`
  )
  await M.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.restore())
  // ⚠️ 这一条**刻意只断言"这一项存在"**,不断言 minimize 真的缩下去了。
  //    2026-08-16 实测它是红的 —— 但那不是 bug:探针环境抢不到 key window(见 C2),
  //    `roles.execute` 对 windowMethod 那一族整条接不住。它的价值全在上面那行 console:
  //    它是 C3 的对照组,证明 C3 之前的红是**环境**造成的、不是 role:'close' 特有的毛病
  //    (曾据此差点把 role 整个拆掉,那会白白丢掉真机上的原生行为)。
  //    C6 红 + C3 绿 = click 兜底真的在兜 —— 这两条要一起读。
  ok(r.hasItem, '「窗口」档里有 role:minimize')
})

// ── 守卫的 happy path:确认「关闭窗口」之后,窗口必须真的关掉 ────────────────────
// ⚠️ **位置是刻意的**:这一条真的会把窗口关掉,排在中间会把 C5/C6 拖成
//    「Target page… has been closed」的假红 —— 一条红顺带毁掉后面所有环的信息。
//
// 它是 C3/C8/C9(取消)、C7(兜底)之外的第三条路。守卫要是把"确认"那一支写反,
// 前面几条照样全绿 —— 而用户会得到一扇**永远关不掉**的窗。
await check('C4', '★★ 按「关闭窗口」⇒ 整扇窗真的关掉', async () => {
  // ⚠️ 账本要清零:C7 那一轮**故意**弹过一次兜底框,不清零的话下面那条"没弹过原生框"
  //    读到的是上一条的账,红得毫无道理(2026-08-16 实测踩到)。
  await M.app.evaluate(() => {
    globalThis.__closeProbe.nativeCalls = 0
  })
  await clickCloseMenuItem()
  await M.page.waitForSelector(OVERLAY, { timeout: 3000 })
  // 点完这一下页面就没了,click 自己可能以「Target closed」落地 —— 那是**成功**的形状,
  // 不是失败,所以吞掉它,用窗口数说话。
  await M.page.click(OKBTN).catch(() => {})
  await sleep(900)
  const n = await windowCount()
  console.log(`   确认之后窗口数=${n}`)
  eq(n, 0, '确认「关闭窗口」之后整扇窗真的关掉了')
  const p = await probeState()
  eq(p?.nativeCalls ?? 0, 0, '这一路也没弹过原生框')
})

// 收尾。⚠️ `report()` 只统计,**既不关应用也不退进程** —— 漏掉 close 的话 node 会挂着不退
// (2026-08-16 就这么挂了 5 分钟才被 kill;仓库里其它探针的收尾都是这两行,照抄)。
// 窗口正常情况下已经在 C4 里关掉了,destroy 循环因此多半一个都销毁不到 —— 留着是为了
// C4 万一没关成(守卫回归)时,别把一扇挂着确认框的窗留在屏幕上。
await M.app
  .evaluate(({ BrowserWindow }) => {
    for (const w of BrowserWindow.getAllWindows()) w.destroy()
  })
  .catch(() => {})
await M.app.close().catch(() => {})
process.exit(report() ? 0 : 1)
