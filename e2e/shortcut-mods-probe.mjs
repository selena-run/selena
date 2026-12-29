// ⌘ 那一族的标签编号:**按了别的全局快捷键之后**还熄不熄?
//
// 用户报的:「⌘/ 切项目 / ⌘. 切秘书之后,标签上的数字不消失」。这是 N14 那个坑的第二次
// 发作 —— 主进程一旦在 before-input-event 里 preventDefault 掉这记 keyDown,**之后所有
// keyUp 就再也不来了**,松开 ⌘ 谁都看不见,编号只能一直挂着(直到用户动一下鼠标,那道
// 兜底闸才把它灭掉)。N14 只给那几族数字键拆了引信,⌘. ⌘W ⌘T… 这些
// global 快捷键还照旧 preventDefault,于是同一幕原样重演。
//
// N14 的修法(不 preventDefault、改由渲染层捕获阶段吞)在这一族**用不了**:⌘W 是 macOS
// 默认菜单的「关闭窗口」加速键,不抢下来就会真的关掉整扇窗;而焦点落在原生预览视图里时,
// 渲染层根本没有机会吞。所以这一族的修法是**命中即熄灭**(routeShortcut 返回 true 之后
// 立刻 clearMods)—— 宁可早灭一步。
//
// 于是每条用例都量两件事,一条锁机制、一条锁行为:
//   ① keyUp 确实缺席      —— 这个坑真实存在的证据。哪天 Electron 改了行为,这条先红,
//                            那时才可以考虑把 clearMods 那道兜底简化掉。
//   ② 松手后编号为 0      —— 用户看到的那件事。
//
// 判据与 tabnum-probe 一致:有宽度且算出来的 opacity > 0.5 —— 用户看得见才算亮。
// 按住满 150ms 才亮(tab-numbers.tsx 的 SHOW_DELAY_MS),所以「按下 → 读亮」都等 SHOW_MS。
// 注入必须用 sendInputEvent(经过 before-input-event);CDP/Playwright 的按键不经过主进程,
// 复现不出这一幕。全程不动鼠标 —— 鼠标那道兜底闸会把这个 bug 掩盖掉。
//
// 跑法:node e2e/shortcut-mods-probe.mjs

import { launchApp, api, group, check, report, ok, eq, openPreviewTab, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('全局快捷键之后,⌘ 的标签编号还熄不熄')

const P = projects()
const TABS = ['t1', 't2', 't3'].map((id, i) => ({
  id,
  title: `对话 ${i + 1}`,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'pA',
  sessionId: null,
  log: []
}))

  // 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1' }
  }
})
await api(M.page, () =>
  localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB']))
)
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)

const CHAT = '.pane--chat .tabbar'
const RIGHT = '.pane--preview .tabbar'
const SHOW_MS = 600

const widths = (strip) =>
  M.page.evaluate((sel) => {
    const nums = [...document.querySelectorAll(`${sel} .tabnum`)]
    return {
      total: nums.length,
      visible: nums.filter((n) => n.getBoundingClientRect().width > 0 && +getComputedStyle(n).opacity > 0.5).length
    }
  }, strip)

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

/** 主进程这一侧到底收到了哪些键盘事件 —— keyUp 缺席是这条探针的核心证据。 */
const watchMain = () =>
  M.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    globalThis.__seen = []
    if (globalThis.__off) globalThis.__off()
    const h = (_e, input) => globalThis.__seen.push(`${input.type}:${input.code || input.key}`)
    w.webContents.on('before-input-event', h)
    globalThis.__off = () => w.webContents.off('before-input-event', h)
  })

/** 渲染层这一侧收不收得到那记 keyup(它自己也挂着一路监听)。 */
const watchRenderer = () =>
  api(M.page, () => {
    window.__seen = []
    if (window.__off) window.__off()
    const h = (e) => window.__seen.push(`${e.type}:${e.code}`)
    window.addEventListener('keydown', h, true)
    window.addEventListener('keyup', h, true)
    window.__off = () => {
      window.removeEventListener('keydown', h, true)
      window.removeEventListener('keyup', h, true)
    }
  })

/**
 * 按住 ⌘ → 敲一记全局快捷键 → 松开。回来的是「松手之后编号还剩几个」+ 两侧看到的事件。
 * 全程不动鼠标 —— 鼠标那道兜底闸会掩盖这个 bug(真实使用里用户就是键盘连着按的)。
 */
async function afterShortcut(keyCode, code, strip = CHAT) {
  await watchMain()
  await watchRenderer()
  await send({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] })
  await sleep(SHOW_MS)
  const lit = (await widths(strip)).visible
  await send({ type: 'keyDown', keyCode, code, modifiers: ['meta'] })
  await sleep(350)
  await send({ type: 'keyUp', keyCode, code, modifiers: ['meta'] })
  await send({ type: 'keyUp', keyCode: 'Meta', modifiers: [] })
  await sleep(400)
  return {
    lit,
    left: (await widths(CHAT)).visible + (await widths(RIGHT)).visible,
    main: await M.app.evaluate(() => globalThis.__seen),
    renderer: await api(M.page, () => window.__seen)
  }
}

await check('S1', '基线:按住 ⌘ 什么都不敲,松手就灭', async () => {
  await watchMain()
  await send({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] })
  await sleep(SHOW_MS)
  ok((await widths(CHAT)).visible > 0, '按住 ⌘ → 对话条亮起')
  await send({ type: 'keyUp', keyCode: 'Meta', modifiers: [] })
  await sleep(350)
  eq((await widths(CHAT)).visible, 0, '松手后残留的编号')
})

await check('S2', '⌘/ 切项目之后,松开 ⌘ → 编号必须灭', async () => {
  const r = await afterShortcut('/', 'Slash')
  ok(r.lit > 0, `按住 ⌘ 时先亮起来(实际 ${r.lit} 个)`)
  eq(r.left, 0, '松开 ⌘ 之后残留的编号')
})

await check('S3', '⌘. 切助理之后,松开 ⌘ → 编号必须灭', async () => {
  const r = await afterShortcut('.', 'Period')
  ok(r.lit > 0, `按住 ⌘ 时先亮起来(实际 ${r.lit} 个)`)
  eq(r.left, 0, '松开 ⌘ 之后残留的编号')
})

await check('S4', '⌘T 新建标签之后同样要灭(同一族坑,别只修看得见的那两个)', async () => {
  const r = await afterShortcut('t', 'KeyT')
  ok(r.lit > 0, `按住 ⌘ 时先亮起来(实际 ${r.lit} 个)`)
  eq(r.left, 0, '松开 ⌘ 之后残留的编号')
})

// ★ 这条锁的是**机制**,不是行为:上面三条之所以需要「命中即熄灭」,前提正是这里量到的事实。
// 它红了不代表功能坏了 —— 代表 Chromium/Electron 改了行为、keyUp 又回来了,那时才可以重新
// 讨论要不要留 clearMods(而且 tab-numbers 的不变式可以恢复成原来那句)。
//
// 拿 ⌘T 量,不拿 ⌘/:切项目是「按住连按、松手才提交」,主进程本来就放行它那一记,keyUp 照来。
await check('S6', '(机制)拦下 ⌘T 的 keyDown 之后,keyUp 两侧都收不到', async () => {
  const r = await afterShortcut('t', 'KeyT')
  ok(
    !r.main.some((s) => s.startsWith('keyUp:')),
    `主进程看到的事件里不该有任何 keyUp(实际:${r.main.join(' ')})`
  )
  ok(
    !r.renderer.some((s) => s.startsWith('keyup:')),
    `渲染层同样收不到(实际:${r.renderer.join(' ') || '(空)'})`
  )
})

// 「命中即熄灭」换来的唯一体感变化:⌘T 之后即便手还按着 ⌘,数字也灭了。这条量的是
// **它不是死结** —— 接着按 ⌘1(family 分支,不 preventDefault)照样切标签,而且编号会重新
// 亮起来(trackMods 那时看到 lastModsFamily 已被清空、fam 仍是 chat,于是再推一次)。
await check('S7', '灭了之后不是死结:手没松、接着按 ⌘1 → 编号重新亮起', async () => {
  await send({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] })
  await sleep(SHOW_MS)
  ok((await widths(CHAT)).visible > 0, '按住 ⌘ 先亮')
  await send({ type: 'keyDown', keyCode: 't', code: 'KeyT', modifiers: ['meta'] })
  await sleep(350)
  eq((await widths(CHAT)).visible, 0, '⌘T 之后当场熄灭(手还按着)')
  await send({ type: 'keyDown', keyCode: '1', code: 'Digit1', modifiers: ['meta'] })
  await sleep(SHOW_MS) // 熄灭后重新起表:本族数字不取消计时,150ms 后回来
  ok((await widths(CHAT)).visible > 0, '手没松、又按了 ⌘1 → 编号必须回来')
  await send({ type: 'keyUp', keyCode: '1', code: 'Digit1', modifiers: ['meta'] })
  await send({ type: 'keyUp', keyCode: 'Meta', modifiers: [] })
  await sleep(350)
  eq((await widths(CHAT)).visible, 0, '这次松手是真的 keyUp(⌘1 不 preventDefault)→ 灭')
})

// 焦点在右侧时 ⌘ 说的是右侧那排,⌘W 关掉一枚之后焦点还会挪一次 —— 按住期间焦点换边要重算亮哪一排,
// 而松手那一记已经收不到了:重算时还当 ⌘ 按着,两排里总有一排再也灭不掉。
await check('S8', '焦点在右侧按 ⌘W 关掉一枚之后,松开 ⌘ → 两排编号都要灭', async () => {
  await clickPanelToggle(M.page, '展开预览')
  await M.page.waitForSelector(`${RIGHT} .tab`, { timeout: 15_000 })
  await openPreviewTab(M.page)
  await sleep(400)
  const n = await M.page.locator(`${RIGHT} .tab`).count()
  await M.page.locator(`${RIGHT} .tab`).last().click()
  await sleep(300)
  const r = await afterShortcut('w', 'KeyW', RIGHT)
  ok(r.lit > 0, `按住 ⌘ 时先亮起来(实际 ${r.lit} 个)`)
  eq(await M.page.locator(`${RIGHT} .tab`).count(), n - 1, '右侧标签数')
  eq(r.left, 0, '松开 ⌘ 之后残留的编号')
})

await check('S5', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()
report()
