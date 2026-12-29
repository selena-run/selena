// 标签编号的专项验收(方案 B:按住修饰键才浮现)。
//
// 为什么非要真跑:这个特性的全部行为都长在**真实键盘事件**上 —— 按住 ⌘ 时渲染层收不收得到
// 只有修饰键、没有字符键的 keydown?松开时 keyup 会不会漏?这两件事静态推理说不清,而漏了
// 任何一件的表现都是"数字亮着不灭"或"永远不亮"。
//
// 判据刻意是**算出来的 opacity**,不是"有没有 is-on 类":熄灭状态是 opacity:0 的真元素(浮层,
// 宽度恒 17px —— 2026-12-11 之前它是流内 width:0 的一格,那时判的是宽度),类名对了但 opacity
// 没跟上就等于用户看不见。
// ⚠️ 按住要满 150ms 才亮(tab-numbers.tsx 的 SHOW_DELAY_MS):每处「按下 → 读亮没亮」
//    都等 SHOW_MS;「松手 → 读灭没灭」不用等那么久,灭是立刻的。
//
// 跑法:node e2e/tabnum-probe.mjs(需要先 npx electron-vite build)

import { launchApp, api, group, check, report, ok, eq, openPreviewTab, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('标签编号 —— 按住 ⌘ / ⌘⌥ 才浮现')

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
    // 右侧那条的固定标签只有「代码」。
    // (从前这儿写的是「代码」和「待办」两个 —— 待办 2026-08-18 搬成铺满主区的一层,
    //  不在标签条上了,右侧那条要数到第 2 号得自己开一格预览标签,见下面 openPreviewTab。)
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1' }
  }
})
// 「已打开的项目」是渲染层的 localStorage 状态,起来后写一次再刷新(同 offline.mjs 的做法)。
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await clickPanelToggle(M.page, '展开预览')
await M.page.waitForSelector('.pane--preview .tabbar .tab', { timeout: 15_000 })
// 右侧那条得有第 2 格,编号的顺序才是可观察的 —— 只剩「代码」一格时只能验到"亮了 1 个"。
// 开一格空预览标签把第 2 号造出来。
await openPreviewTab(M.page)
await M.page.locator('.pane--preview .tab--code').first().click()
await sleep(400)
/** 编号亮在哪一排跟着焦点走,所以每条用例都先把焦点放好。 */
const toChat = () => M.page.locator('.chat__input:visible').first().click()
const toRight = () => M.page.locator('.pane--preview .tab--code').first().click()
await toChat()

/** 按下修饰键到「读亮没亮」之间要等多久:150ms 门槛 + 余量(亮起不过渡)。 */
const SHOW_MS = 600

/** 一条标签条上「真的看得见」的编号:有宽度且算出来的 opacity > 0.5 才算。 */
const widths = (strip) =>
  M.page.evaluate((sel) => {
    const nums = [...document.querySelectorAll(`${sel} .tabnum`)]
    const seen = (n) => n.getBoundingClientRect().width > 0 && +getComputedStyle(n).opacity > 0.5
    return {
      total: nums.length,
      visible: nums.filter(seen).length,
      lit: nums.filter((n) => n.classList.contains('is-lit')).length,
      text: nums.map((n) => n.textContent).join('')
    }
  }, strip)

const CHAT = '.pane--chat .tabbar'
const RIGHT = '.pane--preview .tabbar'
const PROJ = '.ptabs'

/** 按住修饰键 → 读三条 → 松开(不管断言成不成,键都要放掉,否则污染后面的用例)。 */
async function holding(keys, fn) {
  for (const k of keys) await M.page.keyboard.down(k)
  await sleep(SHOW_MS)
  try {
    return await fn()
  } finally {
    for (const k of [...keys].reverse()) await M.page.keyboard.up(k)
    await sleep(250)
  }
}

await check('N1', '什么都不按:三条标签条一个编号都看不见', async () => {
  for (const [sel, name] of [[CHAT, '对话'], [RIGHT, '右侧'], [PROJ, '项目']]) {
    const w = await widths(sel)
    ok(w.total > 0, `${name}条上有编号槽(实际 ${w.total} 个)`)
    eq(w.visible, 0, `${name}条上看得见的编号`)
  }
})

await check('N2', '按住 ⌘:只有对话那条亮起来', async () => {
  const seen = await holding(['Meta'], async () => ({
    chat: await widths(CHAT),
    right: await widths(RIGHT),
    proj: await widths(PROJ)
  }))
  ok(seen.chat.visible >= 3, `对话条亮起的编号(实际 ${seen.chat.visible} 个)`)
  eq(seen.chat.lit, seen.chat.visible, '亮起的都带金色键帽(is-lit)')
  eq(seen.chat.text.slice(0, 3), '123', '编号从 1 数起')
  eq(seen.right.visible, 0, '右侧条不该亮')
  eq(seen.proj.visible, 0, '项目条不该亮')
})

// 右侧那一族没有默认键(mac 上 ⌃数字 是数字参数),按住 ⌃ 就谁都不该亮:亮了等于告诉人「⌃2 切第 2 个」。
// 右侧的号数得对不对由 N11 从主进程那条通道推着看。
await check('N3', '按住 ⌃:三条标签条都不亮', async () => {
  const seen = await holding(['Control'], async () => [await widths(CHAT), await widths(RIGHT), await widths(PROJ)])
  ok(seen[1].total >= 2, `前提:右侧条上有编号槽(实际 ${seen[1].total} 个)`)
  eq(seen.map((w) => w.visible).join(), '0,0,0', '对话、右侧、项目条上亮起的编号')
})

await check('N4', '按住 ⌘⌥:只有项目条亮,日常是第 1 号', async () => {
  const seen = await holding(['Meta', 'Alt'], async () => ({
    proj: await widths(PROJ),
    chat: await widths(CHAT),
    right: await widths(RIGHT)
  }))
  ok(seen.proj.visible >= 3, `项目条亮起的编号(实际 ${seen.proj.visible} 个,日常 + 两个项目)`)
  eq(seen.proj.text.slice(0, 3), '123', '日常 = 1,后面按标签顺序')
  eq(seen.chat.visible, 0, '对话条不该亮')
  eq(seen.right.visible, 0, '右侧条不该亮')
})

// ⌘ 那一族说的是**焦点所在那一边**的标签(shared/focus-tabs.ts)。固定的「代码」「记忆」也占号。
await check('N18', '焦点在右侧时按住 ⌘:只有右侧那条亮,按过数字键松手照样灭', async () => {
  await toRight()
  await M.page.keyboard.down('Meta')
  await sleep(SHOW_MS)
  const seen = { chat: await widths(CHAT), right: await widths(RIGHT), proj: await widths(PROJ) }
  await M.page.keyboard.press('2')
  await sleep(250)
  await M.page.keyboard.up('Meta')
  await sleep(300)
  const left = (await widths(RIGHT)).visible
  await toChat()
  ok(seen.right.visible >= 2, `右侧条亮起的编号(实际 ${seen.right.visible} 个)`)
  eq(seen.right.lit, seen.right.visible, '亮起的都带金色键帽(is-lit)')
  eq(seen.right.text.slice(0, 2), '12', '「代码」占第 1 号,后面接着数')
  eq(`${seen.chat.visible} ${seen.proj.visible}`, '0 0', '对话条、项目条不该亮')
  eq(left, 0, '松手后右侧条上残留的编号')
})

await check('N5', '松开就灭 —— 不留一条亮着', async () => {
  for (const sel of [CHAT, RIGHT, PROJ]) eq((await widths(sel)).visible, 0, `${sel} 上残留的编号`)
})

// ⚠️ 只测「数字键不会把编号卡住」这一半:CDP 派发的按键**不经过主进程**,所以这里那记 ⌘3
// 并不会真的切标签(真跑时会),焦点也就不会被挪走。切完之后的行为归 N13。
await check('N9', '按住 ⌘ 期间按了数字键,松手后编号照样全灭', async () => {
  await M.page.keyboard.down('Meta')
  await sleep(SHOW_MS)
  ok((await widths(CHAT)).visible > 0, '按住时先亮起来')
  await M.page.keyboard.press('3')
  await sleep(250)
  await M.page.keyboard.up('Meta')
  await sleep(300)
  eq((await widths(CHAT)).visible, 0, '松手后对话条上残留的编号')
})

// 用户报的「切完编号赖着不走」,根因是**渲染层收不到那记 keyup** —— 切标签把焦点送进了
// 原生预览视图。修法是让主进程来数(它的 before-input-event 挂在每一个 view 上)。
// Playwright 注入的按键总能到渲染层,所以那一幕没法靠按键复现;这里从**主进程**推真实的
// 那条频道,和真跑时一模一样。
const pushMods = (fam) =>
  M.app.evaluate(({ BrowserWindow }, f) => {
    const w = BrowserWindow.getAllWindows()[0]
    if (w && !w.webContents.isDestroyed()) w.webContents.send('shortcut:mods-family', f)
  }, fam)

await check('N11', '主进程那条通道:说按住就亮,说松开就立刻灭', async () => {
  await pushMods('right')
  await sleep(SHOW_MS)
  ok((await widths(RIGHT)).visible > 0, '主进程说「按住的是右侧那族」→ 亮')
  // 固定的「代码」也占号,预览标签接着往下数。
  eq((await widths(RIGHT)).text.slice(0, 2), '12', '「代码」占第 1 号,预览标签接第 2 号')
  eq((await widths(CHAT)).visible, 0, '别的条不受影响')
  await pushMods('')
  await sleep(300)
  eq((await widths(RIGHT)).visible, 0, '主进程说「都松开了」→ 灭')
})

// 不变式:数字在不在 **只等于**「修饰键此刻还按着吗」。「刚切完一个标签」不是熄灭的理由 ——
// 手还按着就得留着,好接着按下一个号(这是用户明确要的:曾经有一版切完就灭,被否了)。
await check('N13', '切完标签、手还按着 → 数字留着;松手才灭', async () => {
  const fireSwitch = (channel, n) =>
    M.app.evaluate(
      ({ BrowserWindow }, [c, i]) => {
        const w = BrowserWindow.getAllWindows()[0]
        if (w && !w.webContents.isDestroyed()) w.webContents.send(c, i)
      },
      [channel, n]
    )
  for (const [fam, sel, channel] of [
    ['chat', CHAT, 'shortcut:select-tab'],
    ['right', RIGHT, 'shortcut:select-right-tab'],
    ['project', PROJ, 'shortcut:select-project']
  ]) {
    await pushMods(fam)
    await sleep(SHOW_MS)
    ok((await widths(sel)).visible > 0, `${fam}:按住时亮着`)
    await fireSwitch(channel, 2) // 切到第 2 个,但一直没松手
    await sleep(300)
    ok((await widths(sel)).visible > 0, `${fam}:切完之后仍然按着 → 数字不许消失`)
    await pushMods('') // 这才是松手
    await sleep(300)
    eq((await widths(sel)).visible, 0, `${fam}:松手之后残留的编号`)
  }
})

// ★ 用户连报三次的那一幕,这条是它的自动化复现 —— 全套里唯一走**主进程真键盘路径**的用例。
//
// 关键在注入方式:`sendInputEvent` 是从浏览器进程注进去的,**经过** before-input-event
// (CDP/Playwright 的按键不经过,所以 N2/N9 那些只验得到渲染层那一半)。
// 于是这条能验到最要命的那个事实:一旦 routeShortcut 在 before-input-event 里 preventDefault
// 掉 ⌘2 的 keyDown,**之后所有 keyUp 就再也不来了**(keyDown 照旧来)—— 松手谁都看不见,
// 数字只能永远挂着。修法是那三条 family 快捷键发了 IPC 但**不** preventDefault,
// 拦页面的活儿交给渲染层捕获阶段(tab-numbers 的 swallow)。
await check('N14', '真键盘路径:⌘2 切完仍按着 → 数字留着;松开 ⌘ → 立刻灭', async () => {
  const send = (ev) =>
    M.app.evaluate(({ BrowserWindow }, e) => {
      const w = BrowserWindow.getAllWindows()[0]
      w.webContents.sendInputEvent(e)
    }, ev)
  // 先看清主进程到底收到了哪些事件 —— keyUp 一旦缺席,这条用例的意义就全在这行断言上。
  await M.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    globalThis.__seen = []
    w.webContents.on('before-input-event', (_e, input) =>
      globalThis.__seen.push(`${input.type}:${input.code || input.key}`)
    )
  })
  await toChat() // N13 刚在右侧换过标签,光标还在那边

  await send({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] })
  await sleep(SHOW_MS)
  ok((await widths(CHAT)).visible > 0, '按住 ⌘ → 对话条亮起')

  await send({ type: 'keyDown', keyCode: '2', modifiers: ['meta'] }) // 切到第 2 个对话
  await sleep(300)
  ok((await widths(CHAT)).visible > 0, '切完了但手还按着 → 数字必须还在')

  await send({ type: 'keyUp', keyCode: '2', modifiers: ['meta'] })
  await send({ type: 'keyUp', keyCode: 'Meta', modifiers: [] })
  await sleep(350)
  const seen = await M.app.evaluate(() => globalThis.__seen)
  ok(
    seen.some((s) => s === 'keyUp:MetaLeft'),
    `主进程必须收得到松手那一记(实际收到:${seen.join(' ')})`
  )
  eq((await widths(CHAT)).visible, 0, '松开 ⌘ 之后残留的编号')
})

// N14 把「拦住页面」这半边活儿从主进程搬到了渲染层的捕获阶段。这条守着那半边:主进程
// 不再 preventDefault 之后,只剩渲染层那个 swallow 挡着页面。漏了的话用户每按一次
// ⌘N 切标签,输入框里就多一个字符。
//
// ⌘2 本身不产生字符,下面那记 `char` 是**人为注入**的 —— 它代表「万一有字符落下来」。
// 少了它,这条就只在验「切完编号会灭」(那是 N13 的活),不再守 swallow。
await check('N15', '⌘2 切标签的同时,输入框里不许多出一个字符', async () => {
  const send = (ev) =>
    M.app.evaluate(({ BrowserWindow }, e) => {
      const w = BrowserWindow.getAllWindows()[0]
      w.webContents.sendInputEvent(e)
    }, ev)
  // ⚠️ **必须挑可见的那一个**,不能用 `.first()`。输入框是**每条对话各有一个**,
  //    非当前那条整个 `.pane__footer` 挂着 `display:none`(App.tsx 的 pane__footer)。
  //    `.first()` 拿到的恒是第一条对话的那个,而这条用例前面的 N13/N14 已经把当前
  //    对话切到第 2 条了 —— 于是 click 对着一个 0×0 的元素干等 30 秒。
  //    这不是本条要验的东西,却会让它永远红着(2026-08-16 揪出来的)。
  const box = M.page.locator('.chat__input:visible').first()
  await box.click()
  await box.fill('你好')
  await send({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] })
  await sleep(150)
  await send({ type: 'keyDown', keyCode: '2', modifiers: ['meta'] })
  await sleep(250)
  await send({ type: 'char', keyCode: '™', modifiers: ['meta'] }) // 「万一有字符落下来」
  await sleep(200)
  await send({ type: 'keyUp', keyCode: '2', modifiers: ['meta'] })
  await send({ type: 'keyUp', keyCode: 'Meta', modifiers: [] })
  await sleep(300)
  eq(await box.inputValue(), '你好', '输入框内容(不该被 ⌘2 污染)')
  eq((await widths(CHAT)).visible, 0, '松手后对话条上残留的编号')
})

await check('N12', '鼠标一动也是一道熄灭闸 —— 任何一路漏了松手都不留死结', async () => {
  await pushMods('chat')
  await sleep(SHOW_MS)
  ok((await widths(CHAT)).visible > 0, '先亮着')
  // 不带修饰键的一次鼠标移动:等价于「用户松手后动了下鼠标」。
  await M.page.mouse.move(600, 300)
  await sleep(300)
  eq((await widths(CHAT)).visible, 0, '动过鼠标之后不该还亮着')
})

// 2026-12-11 用户报「按住 ⌘ 时 tab 编号出现,宽度会变化非常不方便」—— 编号从流内一格改成浮层。
// 这条守的就是那句话本身:按住前后,每个标签的 left/width、标题左缘**一个像素都不许动**。
// 分辨力:流内那版实测对话条最多移 48px、右侧条 12px、项目条 63px(e2e/labs/_tabnum-overlay-shot.mjs),
// 把 .tabnum 改回 position:static 这条立刻红。
await check('N16', '按住修饰键编号亮起时,三条标签条的标签宽度/位置/标题一个像素都不动', async () => {
  const geom = (sel, tab, title) =>
    M.page.evaluate(
      ([s, t, ti]) => {
        const bar = document.querySelector(s)
        const r0 = bar.getBoundingClientRect()
        return [...bar.querySelectorAll(t)].map((el) => {
          const r = el.getBoundingClientRect()
          const tr = el.querySelector(ti)?.getBoundingClientRect()
          return [r.left - r0.left, r.width, tr ? tr.left - r0.left : 0].map((v) => Math.round(v * 10) / 10)
        })
      },
      [sel, tab, title]
    )
  for (const [fam, sel, tab, title] of [
    ['chat', CHAT, '.tab', '.tab__title'],
    ['right', RIGHT, '.tab', '.tab__title'],
    ['project', '.ptabs__scroll', '.ptabs__tab', '.ptabs__label']
  ]) {
    await pushMods('')
    await sleep(300)
    const idle = await geom(sel, tab, title)
    await pushMods(fam)
    await sleep(SHOW_MS)
    ok((await widths(fam === 'project' ? PROJ : sel)).visible > 0, `${fam}:先确认真的亮了(否则零位移是假绿)`)
    const held = await geom(sel, tab, title)
    await pushMods('')
    await sleep(300)
    eq(JSON.stringify(held), JSON.stringify(idle), `${fam}:按住前后每个标签的 [left, width, 标题left]`)
  }
})

// 150ms 门槛的真键盘那一半(纯时序在 tab-numbers.test.tsx 用假时钟钉死了;这里验它在真窗口里
// 真的生效 —— 「⌘C 那个 ⌘」不再让编号闪一下)。
await check('N17', '按住 ⌘ 不到 150ms 不亮;等待期间按了 ⌘C,这一轮就不亮', async () => {
  await M.page.keyboard.down('Meta')
  await sleep(60)
  eq((await widths(CHAT)).visible, 0, '按下 60ms 时还不该亮')
  await M.page.keyboard.press('c')
  await sleep(SHOW_MS)
  eq((await widths(CHAT)).visible, 0, '等待期间按过 ⌘C → 这一轮不亮')
  await M.page.keyboard.up('Meta')
  await sleep(250)
  await M.page.keyboard.down('Meta')
  await sleep(SHOW_MS)
  ok((await widths(CHAT)).visible > 0, '松手重按、按满 150ms → 亮')
  await M.page.keyboard.up('Meta')
  await sleep(250)
  eq((await widths(CHAT)).visible, 0, '松手后残留的编号')
})

await check('N6', '第 10 个标签起不给编号(宁可没有,也不写按不出来的号)', async () => {
  // 开到 12 个对话标签,再按住 ⌘ 数一遍:编号槽本身就只应存在 9 个。
  const newTab = M.page.locator('.tab__new').first()
  for (let i = 0; i < 9; i++) await newTab.click()
  await M.page.waitForFunction(() => document.querySelectorAll('.pane--chat .tabbar .tab').length >= 12, {
    timeout: 15_000
  })
  const seen = await holding(['Meta'], () => widths(CHAT))
  const tabs = await M.page.locator(`${CHAT} .tab`).count()
  ok(tabs >= 12, `对话标签数(实际 ${tabs} 个)`)
  eq(seen.total, 9, '编号槽只到 9')
  eq(seen.visible, 9, '亮起 9 个')
  eq(seen.text, '123456789', '编号内容')
})

await check('N7', '开了「始终显示标签编号」:常驻可见,但不带金色键帽', async () => {
  await api(M.page, () => {
    // 直接改持久化状态 + 刷新,等价于用户在设置里勾上那一项(设置面板的点击路径由 offline 覆盖)。
    return window.api.store.load().then((s) => window.api.store.save({ ...s, showTabNumbers: true }))
  })
  await M.page.reload()
  await M.page.waitForSelector('.pane--chat .tabbar .tab', { timeout: 15_000 })
  await sleep(400)
  const chat = await widths(CHAT)
  ok(chat.visible > 0, `常驻显示的编号(实际 ${chat.visible} 个)`)
  eq(chat.lit, 0, '没按键时不该有金色键帽')
  const lit = await holding(['Meta'], () => widths(CHAT))
  eq(lit.lit, lit.visible, '按住 ⌘ 时同一批编号升级成金色键帽')
})

await check('N8', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()
report()
