// ⌘Q 每次都确认一次(UX-2 ①;11-07 拍板「拦一次」,11-11 改成和关窗一样每次都问)—— 真 Electron 里验。
//
// 主进程那一半(main/quit-guard.ts + index.ts 的 before-quit 第零段):有对话在跑 / 有卡在等 /
// 有输入框带草稿时正文带计数;三样都没有也问,正文说「没有……」。默认项都是「取消」。
// 草稿只住在渲染层,靠渲染层在数变了时推上来(renderer/draft-report.ts)。单测钉了判据和状态机
// (quit-guard.test.ts),这一支钉的是**真接上了**:渲染层的草稿真的到了主进程、before-quit 真的
// 被拦下、取消后应用真的还活着、确认后真的退了。
//
// ── 框画在哪(2026-11-11 起)────────────────────────────────────────────────
// 有主窗口时,框是**应用内的那张卡**(overlays.tsx 的 QuitConfirm,和关窗那句同一块 GuardConfirm),
// 主进程发 quit-ask → 渲染层画出来后回 quit-showing(ACK)→ 人点了回 quit-answer。
// 原生 NSAlert 只是退路:没有主窗口 / 渲染层崩了 / 1.5s 内没 ACK(index.ts 的 QUIT_ACK_MS)。
// 所以这一支的主路径**读 DOM、点按钮**;`dialog.showMessageBox` 照样装桩(真 NSAlert 会 runModal
// 把主进程占死),但要求它在 QC1~QC7 里**一次都没被调** —— 被调了说明退路误触发,用户看到的
// 又是那个不好看的系统框。QC8 专门造"渲染层不 ACK",验退路真的接得住。
//
// ── 怎么造"用户按了 ⌘Q" ────────────────────────────────────────────────────
// 点应用菜单里 role:'quit' 那一项(item.click())—— 和菜单栏「Selena → 退出」是同一个对象,
// 它走 Electron roles.execute('quit') ⇒ app.quit() ⇒ before-quit。真 ⌘Q 在 macOS 上走的是
// NSApp terminate: ⇒ applicationShouldTerminate ⇒ 同一个 before-quit;两条路在 before-quit
// 汇合,被测的东西全在那之后。⚠️ 量不到的那一环是 NSMenu 收加速键本身(close-window-probe
// 文首同一个结论:sendInputEvent 到不了 NSMenu)。菜单里找不到那一项时退回裸 app.quit()
// 并打一行字 —— 两条路进的是同一个 before-quit。
//
// ── 判据 ────────────────────────────────────────────────────────────────────
// QC1 有草稿 ⇒ 应用内的框出来了、只有一个、焦点落在「取消」上、标题/正文带「1 个输入框有草稿」;原生框 0 次
// QC2 框开着时再按两次 ⌘Q ⇒ 不叠第二个框
// QC3 点「取消」⇒ 框收起、应用还活着、草稿还在、焦点还回输入框
// QC4 秘书面板的输入框也算:再放一段 ⇒ 正文是「2 个输入框有草稿」;按 Esc = 取消
// QC5 点「退出」⇒ 应用真的退了(若模拟器那条再触发的 before-quit 又问了一次,框会挂住、退不掉 → 红在这)
// QC6 没草稿、没在跑、没卡 ⇒ 照样弹框,正文是「没有……」;取消 ⇒ 还活着,再按点退出 ⇒ 真退
// QC7 打过字又清空 ⇒ 正文是「没有……」、不提草稿(删除那条也报到了主进程,数没卡在 1)
// QC8 渲染层不 ACK ⇒ 1.5s 后退回原生框(默认/取消项都是「取消」、不挂父窗口),页面里那张卡被收掉;
//     原生框答「取消」⇒ 还活着
// QC9 (非 macOS)关最后一扇窗 = 退出 ⇒ 关窗那张卡用 ⌘Q 那套计数和后果(「关掉窗口并退出 Selena?」、
//     「1 个输入框有草稿」、按钮「关闭并退出」);Esc 取消还活着;确认后真退,而且不再弹 ⌘Q 那句
//     (window-all-closed 走 'last-window-closed' 豁免)。macOS 上关窗应用留着、e2e 又默认后台模式
//     (关窗守卫第一行放行),那一档的文案只在单测里钉(quit-guard.test.ts 的 planCloseConfirm)。
//
// ⚠️ 必须在 import harness 之前打开 SELENA_E2E_QUIT_GUARD:harness 默认给每个实例设
//    SELENA_QUIT_GUARD=0(否则别的探针收尾时输入框里有字就会挂在框上),这一支要它开着。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/quit-confirm-probe.mjs

process.env.SELENA_E2E_QUIT_GUARD = '1'

const { readFileSync, existsSync } = await import('node:fs')
const { join } = await import('node:path')
const { launchApp, check, skip, report, ok, eq, has, sleep, until, openDrawer, butlerPage } = await import('./harness.mjs')
const { defaultSeed, noAttention } = await import('./seeds.mjs')

const INPUT = '.chat__input[data-active="true"]'
const BUTLER_INPUT = '.butler-drawer__barinput'
/** 正在台上的那张(退场动画那一小段带 .is-leaving,还在 DOM 里但已经答完了)。 */
const DLG = '[data-quit-confirm]:not(.is-leaving)'
/** 渲染层推草稿数是"数变了 → 攒到微任务 → 一条 IPC",实际亚毫秒;给足余量,不靠它卡判据。 */
const REPORT_MS = 400
/** 应用真退出要多久。正常 1~3s;收尾里有落盘、杀子进程。 */
const EXIT_MS = 20_000
/** = index.ts 的 QUIT_ACK_MS。 */
const ACK_MS = 1_500
const NOTHING = '没有在跑的对话、在等你答的卡或没发出去的草稿。' // = quit-guard.ts 的 QUIT_DETAIL_NOTHING

// 秘书不自己弹出来(不然她那一路可能起一轮对话,把「对话在跑」也混进正文)。
const seed = () => defaultSeed({ 'butler.json': noAttention() })

/**
 * 原生框装桩。`mode`:'hold' = 框一直开着等 `release()`;数字 = 150ms 后按那个下标作答。
 * 每次被调都往 profile 里追加一行 —— 应用退出之后也读得到"到底弹没弹"。
 */
async function stubDialog(app, logFile) {
  await app.evaluate(({ dialog }, file) => {
    const fs = process.getBuiltinModule('node:fs')
    globalThis.__qc = { calls: [], mode: 0, release: null }
    dialog.showMessageBox = (...args) => {
      const hasParent = args.length > 1
      const opts = (hasParent ? args[1] : args[0]) ?? {}
      const { signal, ...rest } = opts
      const rec = { ...rest, hasParent, hasSignal: signal != null }
      globalThis.__qc.calls.push(rec)
      fs.appendFileSync(file, JSON.stringify(rec) + '\n')
      const mode = globalThis.__qc.mode
      if (mode === 'hold') {
        return new Promise((resolve) => {
          globalThis.__qc.release = (response) => resolve({ response, checkboxChecked: false })
        })
      }
      return new Promise((resolve) => setTimeout(() => resolve({ response: mode, checkboxChecked: false }), 150))
    }
  }, logFile)
}

const setMode = (app, mode) => app.evaluate((_e, m) => (globalThis.__qc.mode = m), mode)
const readLog = (file) =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []

/** 页面里那张框此刻长什么样(没有就是 null)。 */
const readDlg = (page) =>
  page.evaluate((sel) => {
    const all = document.querySelectorAll(sel)
    const d = all[0]
    if (!d) return null
    const t = (s) => d.querySelector(s)?.textContent?.trim() ?? null
    const a = document.activeElement
    return {
      count: all.length,
      role: d.getAttribute('role'),
      title: t('.perm-card__title'),
      summary: t('.perm-card__summary'),
      intro: t('.perm-card__intro'),
      ok: t('[data-quit-confirm-ok]'),
      cancel: t('[data-quit-confirm-cancel]'),
      focusOnCancel: a?.hasAttribute('data-quit-confirm-cancel') ?? false
    }
  }, DLG)
const waitDlg = (page, label) =>
  until(async () => (await readDlg(page)) != null, { timeout: 5_000, label })
/** 等 DOM 里一张都不剩(连退场那张也走完)。 */
const waitNoDlg = (page, label) =>
  until(async () => (await page.locator('[data-quit-confirm]').count()) === 0, { timeout: 5_000, label })

/**
 * 点框里的按钮。点「退出」时应用会立刻开始退,放进 setTimeout 里点,让这次 evaluate 先回来。
 */
const clickIn = (page, which) =>
  page.evaluate((s) => {
    const b = document.querySelector(`[data-quit-confirm]:not(.is-leaving) [data-quit-confirm-${s}]`)
    if (!b) return false
    setTimeout(() => b.click(), 30)
    return true
  }, which)

/**
 * 和 ⌘Q 同一条路:点应用菜单里 role:'quit' 那一项。放进 setTimeout 里点 —— 不弹框时应用会
 * 立刻开始退,让这次 evaluate 先把"点的是哪条路"带回来,别和退出抢。
 */
const fireQuit = (app) =>
  app.evaluate(({ Menu, app: a }) => {
    const find = (menu) => {
      for (const it of menu?.items ?? []) {
        if (it.role === 'quit') return it
        const sub = find(it.submenu)
        if (sub) return sub
      }
      return null
    }
    const item = find(Menu.getApplicationMenu())
    setTimeout(() => (item ? item.click() : a.quit()), 50)
    return item ? 'menu' : 'app.quit'
  })

let pathNoted = false
async function quitAndNote(app) {
  const via = await fireQuit(app)
  if (!pathNoted) {
    console.log(`   触发退出走的是:${via === 'menu' ? '应用菜单 role:quit 那一项' : '裸 app.quit()(菜单里没找到 role:quit)'}`)
    pathNoted = true
  }
}

/** 等应用进程真的没了。 */
function exited(app) {
  const proc = app.process()
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), EXIT_MS)
    proc.once('exit', () => {
      clearTimeout(t)
      resolve(true)
    })
  })
}

/**
 * 收尾。⚠️ 不能裸 `app.close()`:它走的就是 app.quit() ⇒ before-quit —— 断言红了、应用还活着时,
 * 守卫会照常问,close() 就永远等下去(变异验证时真挂过,整支探针超时没有任何输出)。
 * 先把原生桩改成答「退出」并放掉正开着的框、点掉页面里的框,再给 close() 限时,超时就直接杀进程。
 */
async function closeHard(app, page) {
  // ⚠️ 进来就把进程对象拿住:close() 之后再调 app.process() 会在 Playwright 里抛(连接已拆)。
  const proc = app.process()
  await app
    .evaluate(() => {
      if (!globalThis.__qc) return
      globalThis.__qc.mode = 1
      globalThis.__qc.release?.(1)
    })
    .catch(() => {})
  const gone = exited(app)
  const closing = app.close().catch(() => {})
  // close() 触发的那次 before-quit 会在页面里再画一张框,替它点掉。
  for (let i = 0; i < 20 && proc.exitCode === null && proc.signalCode === null; i++) {
    await clickIn(page, 'ok').catch(() => {})
    await sleep(250)
  }
  await Promise.race([closing, sleep(10_000)])
  if (!(await Promise.race([gone, sleep(100).then(() => false)]))) proc.kill('SIGKILL')
}

// ── 实验组:有草稿 ────────────────────────────────────────────────────────────
{
  const M = await launchApp({ seed: seed() })
  const LOG = join(M.profile, 'quit-asks.jsonl')
  await stubDialog(M.app, LOG)
  await M.page.waitForSelector(INPUT, { timeout: 15_000 })
  let alive = true

  await check('QC1', '有草稿 ⇒ ⌘Q 弹应用内的框:焦点在「取消」、正文带计数;原生框一次没弹', async () => {
    await M.page.fill(INPUT, 'quit-probe 没发出去的这句')
    await sleep(REPORT_MS)
    await quitAndNote(M.app)
    await waitDlg(M.page, '应用内的确认框没出来(before-quit 没被拦?quit-ask 没送到?)')
    // 等过 ACK 时限再读:退路要是误触发,原生桩会在这期间被调。
    await sleep(ACK_MS + 300)
    const d = await readDlg(M.page)
    console.log('   框:', JSON.stringify(d))
    eq(d?.count, 1, '页面里框的个数')
    eq(d?.role, 'dialog', 'role')
    eq(d?.title, '退出 Selena?', '标题')
    has(d?.summary ?? '', '1 个输入框有草稿', '正文第一行')
    has(d?.intro ?? '', '草稿不会保存', '正文第二行(后果)')
    eq(d?.cancel, '取消', '取消按钮')
    eq(d?.ok, '退出', '退出按钮')
    eq(d?.focusOnCancel, true, '焦点落在「取消」上(回车 = 取消)')
    eq(readLog(LOG).length, 0, '原生框被调的次数(退路不该触发)')
  })

  await check('QC2', '框开着时再按两次 ⌘Q ⇒ 不叠第二个框', async () => {
    await quitAndNote(M.app)
    await quitAndNote(M.app)
    await sleep(600)
    eq((await readDlg(M.page))?.count, 1, '页面里框的个数')
    eq(readLog(LOG).length, 0, '原生框被调的次数')
  })

  await check('QC3', '点「取消」⇒ 框收起、应用还活着、草稿还在、焦点还回输入框', async () => {
    ok(await clickIn(M.page, 'cancel'), '找到了「取消」按钮')
    await waitNoDlg(M.page, '点了取消框没收起来')
    await sleep(800)
    eq(M.app.process().exitCode, null, '进程退出码(null = 还活着)')
    const wins = await M.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length)
    ok(wins >= 1, `窗口还在(实际 ${wins} 扇)`)
    eq(await M.page.inputValue(INPUT), 'quit-probe 没发出去的这句', '输入框里的草稿')
    eq(await M.page.evaluate((s) => document.activeElement?.matches(s) ?? false, INPUT), true, '焦点还回了输入框')
  })

  await check('QC4', '助理面板的输入框也算 ⇒ 「2 个输入框有草稿」;按 Esc = 取消', async () => {
    await openDrawer(M.app, M.page)
    const bp = await butlerPage(M.app)
    await bp.locator(BUTLER_INPUT).fill('给助理的半句话')
    await sleep(REPORT_MS)
    await quitAndNote(M.app)
    await waitDlg(M.page, '第二次确认框没出来')
    const d = await readDlg(M.page)
    console.log('   框:', JSON.stringify({ summary: d?.summary }))
    has(d?.summary ?? '', '2 个输入框有草稿', '正文')
    await M.page.keyboard.press('Escape')
    await waitNoDlg(M.page, '按了 Esc 框没收起来')
    await sleep(800)
    eq(M.app.process().exitCode, null, 'Esc 之后还活着')
    eq(readLog(LOG).length, 0, '原生框被调的次数')
  })

  await check('QC5', '点「退出」⇒ 应用真的退了', async () => {
    await quitAndNote(M.app)
    await waitDlg(M.page, '第三次确认框没出来')
    const gone = exited(M.app)
    ok(await clickIn(M.page, 'ok'), '找到了「退出」按钮')
    ok(await gone, `${EXIT_MS}ms 内应用没退出(若是又问了一次,框会挂在那等人答)`)
    alive = false
    eq(readLog(LOG).length, 0, '整轮原生框被调的次数')
  })

  if (alive) await closeHard(M.app, M.page)
}

// ── 什么都没有:照样问 ────────────────────────────────────────────────────────
{
  const M = await launchApp({ seed: seed() })
  const LOG = join(M.profile, 'quit-asks.jsonl')
  await stubDialog(M.app, LOG)
  await M.page.waitForSelector(INPUT, { timeout: 15_000 })
  let alive = true

  await check('QC6', '没草稿、没在跑、没卡 ⇒ 照样弹框(正文「没有……」);取消还活着,再点退出才真退', async () => {
    await sleep(REPORT_MS)
    await quitAndNote(M.app)
    await waitDlg(M.page, '什么都没有时确认框没出来')
    const d = await readDlg(M.page)
    console.log('   框:', JSON.stringify({ title: d?.title, summary: d?.summary, intro: d?.intro }))
    eq(d?.title, '退出 Selena?', '标题')
    eq(d?.summary, NOTHING, '正文')
    eq(d?.intro, null, '没有第二行')
    eq(d?.focusOnCancel, true, '焦点落在「取消」上')
    ok(await clickIn(M.page, 'cancel'), '找到了「取消」按钮')
    await waitNoDlg(M.page, '点了取消框没收起来')
    await sleep(800)
    eq(M.app.process().exitCode, null, '取消之后还活着')
    await quitAndNote(M.app)
    await waitDlg(M.page, '第二次确认框没出来')
    const gone = exited(M.app)
    ok(await clickIn(M.page, 'ok'), '找到了「退出」按钮')
    const ok1 = await gone
    alive = !ok1
    ok(ok1, `${EXIT_MS}ms 内应用没退出`)
    eq(readLog(LOG).length, 0, '原生框被调的次数')
  })

  if (alive) await closeHard(M.app, M.page)
}

// ── 打过字又清空:问,但不提草稿 ─────────────────────────────────────────────
{
  const M = await launchApp({ seed: seed() })
  const LOG = join(M.profile, 'quit-asks.jsonl')
  await stubDialog(M.app, LOG)
  await M.page.waitForSelector(INPUT, { timeout: 15_000 })
  let alive = true

  await check('QC7', '打过字又清空 ⇒ 正文是「没有……」、不提草稿(删掉那条也报到了主进程)', async () => {
    await M.page.fill(INPUT, '写了又删')
    await sleep(REPORT_MS)
    await M.page.fill(INPUT, '')
    await sleep(REPORT_MS)
    await quitAndNote(M.app)
    await waitDlg(M.page, '确认框没出来')
    const d = await readDlg(M.page)
    eq(d?.summary, NOTHING, '正文')
    const gone = exited(M.app)
    ok(await clickIn(M.page, 'ok'), '找到了「退出」按钮')
    const ok1 = await gone
    alive = !ok1
    ok(ok1, `${EXIT_MS}ms 内应用没退出`)
    eq(readLog(LOG).length, 0, '原生框被调的次数')
  })

  if (alive) await closeHard(M.app, M.page)
}

// ── 退路:渲染层不 ACK ⇒ 原生框接手 ─────────────────────────────────────────
{
  const M = await launchApp({ seed: seed() })
  const LOG = join(M.profile, 'quit-asks.jsonl')
  await stubDialog(M.app, LOG)
  await M.page.waitForSelector(INPUT, { timeout: 15_000 })
  let alive = true

  await check('QC8', '渲染层不 ACK ⇒ 1.5s 后退回原生框、页面里的卡被收掉;原生框答「取消」⇒ 还活着', async () => {
    await M.page.fill(INPUT, '退路这一支的草稿')
    await sleep(REPORT_MS)
    // 造"渲染层画了但 ACK 没回来":吞掉主进程这一次登记的 quit-showing 监听(quit-answer 照常登记)。
    await M.app.evaluate(({ ipcMain }) => {
      const orig = ipcMain.on
      globalThis.__qcRestoreOn = () => (ipcMain.on = orig)
      ipcMain.on = function (ch, fn) {
        if (ch === 'close-guard:quit-showing') return this
        return orig.call(this, ch, fn)
      }
    })
    await setMode(M.app, 'hold')
    const t0 = Date.now()
    await quitAndNote(M.app)
    await waitDlg(M.page, '应用内的框根本没画出来(那就测不到"画了但没 ACK")')
    await until(async () => readLog(LOG).length >= 1, { timeout: ACK_MS + 3_000, label: '等不到 ACK 也没退回原生框' })
    const waited = Date.now() - t0
    await M.app.evaluate(() => globalThis.__qcRestoreOn?.())
    console.log(`   ${waited}ms 后退回原生框`)
    ok(waited >= ACK_MS - 100, `退路不该早于 ACK 时限触发(实际 ${waited}ms)`)
    const c = readLog(LOG).at(-1)
    console.log('   原生框:', JSON.stringify({ message: c.message, detail: c.detail, buttons: c.buttons, defaultId: c.defaultId, cancelId: c.cancelId }))
    eq(c.buttons?.[c.defaultId], '取消', '默认项(回车)')
    eq(c.buttons?.[c.cancelId], '取消', '取消项(Esc)')
    eq(c.hasParent, false, '不挂父窗口')
    eq(c.hasSignal, true, '带 abort signal(关机时能收)')
    has(c.detail, '1 个输入框有草稿', '正文')
    await waitNoDlg(M.page, '退回原生框后页面里那张卡没收掉(人会看到两个框)')
    await M.app.evaluate(() => globalThis.__qc.release?.(0))
    await sleep(1_200)
    eq(M.app.process().exitCode, null, '原生框答取消后还活着')
    eq(await M.page.inputValue(INPUT), '退路这一支的草稿', '草稿还在')
    eq(readLog(LOG).length, 1, '原生框只弹了这一次')
  })

  if (alive) await closeHard(M.app, M.page)
}

// ── 关窗:非 macOS 上关最后一扇窗就是退出 ─────────────────────────────────────
if (process.platform === 'darwin') {
  skip('QC9', '关最后一扇窗 = 退出', 'macOS 上关窗应用留着,且 e2e 默认后台模式、关窗守卫不问')
} else {
  const M = await launchApp({ seed: seed() })
  const LOG = join(M.profile, 'quit-asks.jsonl')
  await stubDialog(M.app, LOG)
  await M.page.waitForSelector(INPUT, { timeout: 15_000 })
  let alive = true
  const CLOSE = '[data-close-confirm]:not(.is-leaving)'
  const readClose = () =>
    M.page.evaluate((sel) => {
      const d = document.querySelector(sel)
      if (!d) return null
      const t = (s) => d.querySelector(s)?.textContent?.trim() ?? null
      return {
        title: t('.perm-card__title'),
        summary: t('.perm-card__summary'),
        intro: t('.perm-card__intro'),
        ok: t('[data-close-confirm-ok]'),
        focusOnCancel: document.activeElement?.hasAttribute('data-close-confirm-cancel') ?? false
      }
    }, CLOSE)
  const closeWin = () =>
    M.app.evaluate(({ BrowserWindow }) => {
      setTimeout(() => BrowserWindow.getAllWindows()[0]?.close(), 30)
    })

  await check('QC9', '关最后一扇窗 = 退出 ⇒ 关窗卡用 ⌘Q 的计数和后果;确认后真退、不再问第二句', async () => {
    await M.page.fill(INPUT, '关窗这一支的草稿')
    await sleep(REPORT_MS)
    await closeWin()
    await until(async () => (await readClose()) != null, { timeout: 5_000, label: '关窗确认没出来' })
    await sleep(ACK_MS + 300)
    const d = await readClose()
    console.log('   关窗框:', JSON.stringify(d))
    eq(d?.title, '关掉窗口并退出 Selena?', '标题')
    eq(d?.summary, '1 个输入框有草稿。', '正文第一行(和 ⌘Q 那句同一套计数)')
    eq(d?.intro, '退出后草稿不会保存。', '正文第二行(和 ⌘Q 那句同一个后果)')
    eq(d?.ok, '关闭并退出', '确认按钮')
    eq(d?.focusOnCancel, true, '焦点落在「取消」上')
    eq(readLog(LOG).length, 0, '原生框被调的次数')
    await M.page.keyboard.press('Escape')
    await until(async () => (await M.page.locator('[data-close-confirm]').count()) === 0, { timeout: 5_000, label: 'Esc 没收起关窗框' })
    await sleep(600)
    eq(M.app.process().exitCode, null, 'Esc 之后还活着')
    await closeWin()
    await until(async () => (await readClose()) != null, { timeout: 5_000, label: '第二次关窗确认没出来' })
    const gone = exited(M.app)
    ok(
      await M.page.evaluate(() => {
        const b = document.querySelector('[data-close-confirm]:not(.is-leaving) [data-close-confirm-ok]')
        if (b) setTimeout(() => b.click(), 30)
        return !!b
      }),
      '找到了「关闭并退出」按钮'
    )
    const ok1 = await gone
    alive = !ok1
    ok(ok1, `${EXIT_MS}ms 内应用没退出(若是又弹了 ⌘Q 那句,它会挂在那等人答)`)
    eq(readLog(LOG).length, 0, '原生框被调的次数')
  })

  if (alive) await closeHard(M.app, M.page)
}

process.exit(report() ? 0 : 1)
