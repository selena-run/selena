// 把前缀键**录成 ⌘M** 之后,窗口还会不会缩进 Dock。
//
// ⚠️ **2026-08-15 这支探针换了前提。** 2026-08-12 到 08-15 之间 ⌘M 是**默认**前缀键
//    (那时 ⌘ 扮演 Emacs 的 Meta),这支探针量的是"默认键位能不能用"。现在 ⌥ 接过了
//    Meta,默认前缀键是 **⌥M**,⌘M 整个还给了系统的「最小化」——
//    于是这里量的东西降了一级,但**没有消失**:⌘M 仍然是设置页里明摆着的第二个选项
//    (settings.tsx 录到它会提示「⌘M 原本是系统的「最小化」,在 Selena 里会被这条盖掉」,
//    RESERVED_SIGNATURES 只警告、不拦死)。那句提示是一张**支票**,这支探针就是去兑现它的:
//    真按下去,窗口到底缩不缩。
//
//    所以种子里直接把 `keybindings.leader` 写成 `meta+m` —— 模拟"用户在设置页选了这一档"。
//    默认那一档(⌥M)的覆盖在 whichkey-probe 全套里,不在这儿重复。
//
// 这一整条能成立的机制是:`before-input-event` 里 `preventDefault()` 会把**菜单加速键**
// 一起吃掉(Electron 文档的原话;本仓 ⌘⌥H 那次也是这么栽的)。机制要是不成立,表现是
// 「按一下前缀键,窗口没了」—— 那已经不是"少一个快捷键",是这个选项压根不能选。
//
// ⚠️ **必须在窗口真的上屏的情况下验**:whichkey-probe 全套跑在 SELENA_BACKGROUND=1 下,
//    那儿窗口从来没被 show 过,minimize 本身是空操作 —— 36 条全绿证明不了这一条。
//    所以这支探针自己把 SELENA_E2E_FOREGROUND 打开(harness 见到它就不设 BACKGROUND_MODE),
//    **在 import harness 之前设**:那一行是模块级读的。
//
// 判据两条,缺一条都能假绿:
//   ① `win.isMinimized()` 为假 —— 菜单那一记真被吃掉了;
//   ② 同一记之后**等待态真的进去了** —— 否则"没最小化"也可能只是因为这一记压根没送到。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/leader-minimize-probe.mjs
//   (会有一个窗口真的弹出来几秒 —— 这支探针的全部意义就在那几秒里。)

process.env.SELENA_E2E_FOREGROUND = '1'

const { launchApp, api, group, check, report, ok, eq, sleep } = await import('./harness.mjs')
const { defaultSeed } = await import('./seeds.mjs')

group('前缀键录成 ⌘M:菜单的「最小化」抢得下来吗')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': {
      version: 1,
      tabs: [],
      activeTabId: null,
      // ★ 这就是"用户在设置页把 leader 录成了 ⌘M"。默认值是 `alt+m`。
      keybindings: { leader: 'meta+m' }
    }
  }
})
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(600)

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

const pressM = async (mod) => {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: [mod] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: [mod] })
}

const winState = () =>
  M.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    return { minimized: w.isMinimized(), visible: w.isVisible() }
  })

const panelHeight = () =>
  api(M.page, () => {
    const el = document.querySelector('.whichkey')
    return el ? Math.round(el.getBoundingClientRect().height) : 0
  })

await check('LM0', '前提:这支探针真的把窗口摆上屏了(否则下面那条什么都没验)', async () => {
  const s = await winState()
  ok(s.visible, '窗口该是可见的 —— SELENA_E2E_FOREGROUND 没生效的话这条就红')
  ok(!s.minimized, '起来时不该是最小化的')
})

await check('LM1', '★ 按 ⌘M:窗口**没有**缩进 Dock,而且等待态真的进去了', async () => {
  await pressM('meta')
  // 最小化是窗口动画,给它足够时间真的发生(等太短的话"还没缩下去"会被读成"没缩")。
  await sleep(1200)
  const s = await winState()
  ok(!s.minimized, '窗口被最小化了 —— preventDefault 没吃掉菜单加速键,⌘M 这一档不能选')
  // ② 这一记真的送到了前缀状态机:提示面板浮出来(默认停顿 ~400ms,上面已经等了 1.2s)。
  const panel = await panelHeight()
  ok(panel > 0, `提示面板该看得见(实际高 ${panel})—— 为 0 说明这一记压根没进等待态`)
})

await check('LM2', '再按一记 ⌘M = 关掉(开关),窗口仍然在', async () => {
  await pressM('meta')
  await sleep(800)
  const s = await winState()
  ok(!s.minimized, '第二记把窗口最小化了')
  const panel = await api(M.page, () => document.querySelectorAll('.whichkey').length)
  eq(panel, 0, '第二记该把面板关掉')
})

// ★ 对照组:键位是**替换**,不是叠加。
//
// 少了这条,LM1 在"种子里那行 keybindings 根本没被读进去"的情况下……其实会红(默认 ⌥M 时
// ⌘M 不弹面板)。所以它证的不是 LM1,而是另一件事:选了 ⌘M 这一档之后,**⌥M 就不再是前缀键**。
// 两个都能用的话表现是"设置页选了什么都一样",而那种坏法从 LM1 里看不出来。
await check('LM3', '对照组:选了 ⌘M 这一档之后,⌥M 不再弹提示面板', async () => {
  await pressM('alt')
  await sleep(1000)
  const panel = await panelHeight()
  eq(panel, 0, `⌥M 也弹出了面板(高 ${panel})—— 键位成了叠加,设置页那一档等于没选`)
  const s = await winState()
  ok(!s.minimized, '⌥M 把窗口最小化了 —— 这不该发生')
})

// ⚠️ close 必须在 report 之前,而且不能漏 —— report() 不接参数、也不关应用(它只统计)。
// 漏掉时表现极具迷惑性:4/4 连同耗时统计**全都打印出来了**,然后 node 再也不退出
// (Electron 还活着,事件循环空不了)。2026-08-16 就这么挂了 21 分钟,而它其实 4.6s 就跑完了。
// 这支尤其容易中招:它是**前台档**(SELENA_E2E_FOREGROUND),窗口真的上了屏,而 macOS 上
// `window-all-closed` 故意不 quit(index.ts:1110)—— 没人关它就一直挂着。
await M.app.close()
process.exit(report() ? 0 : 1)
