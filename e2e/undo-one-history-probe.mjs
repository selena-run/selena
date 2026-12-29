// 输入框里 ⌘Z 和 ⌃/ 是同一条撤销历史 —— 真 Electron 核对。
//
// 单测(undo-routes.test.tsx、undo-ring.test.ts)里的事件都是按录下来的次序手工派的;浏览器自己那份
// 历史什么时候动、动的是哪个框、emoji / 听写 / 重音字母 / 拖着字挪位置各派哪些事件,只有这儿是真的。
//
// ⚠️ 按键全走 sendInputEvent:和真人按键一条路,先过主进程的 before-input-event 再到页面。
//    page.keyboard 会跳过主进程那一层。
// ⚠️ 「浏览器自己起的」用 webContents.undo() 造:它和 mac 上菜单落到浏览器那份历史是同一个入口。重做造不出来 ——
//    撤的那步是我们拦下来做的,它那份里没有东西可重做,什么事件都不派。
// ⚠️ ⌘Z 在 mac 上先到页面还是先到菜单、菜单里点的,只能真机按:nsmenu-probe.mjs 的 N6 / N7。
//
// ── mac 上有两处和别处不一样(下面的 MAC)──────────────────────────────────────
//   · Ctrl+Z 在 mac 上不是撤销,浏览器和代码编辑器都不认:所有「几路都走一遍」的用例少这一路;
//   · 密码框、代码编辑器、对照组那三条借它走的是「浏览器 / 编辑器自己的撤销」,mac 上换成同一件事的
//     另一个起头:浏览器那份用 webContents.undo() / redo(),编辑器用它自己的 ⌘Z。浏览器收到 Ctrl+Z 之后
//     做的就是同一条编辑命令,派同样的 beforeinput、翻同一份历史;不一样的只有前面少一记 keydown ——
//     而那记 keydown 归谁接,mac 上本来就不是这个答案。
// `SELENA_E2E_AS_MAC=1`:在 Linux 上走一遍 mac 那几条分支,只为证明这段脚本没写错。
//
// 最后一组是**对照**:把这几个键和 beforeinput 藏起来不让页面看见,浏览器自己那份历史就照原样动 ——
// 证明前面量的那几件坏事真会发生,不是造不出来所以才绿。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/undo-one-history-probe.mjs

import { writeFileSync } from 'fs'
import { join } from 'path'
import { api, butlerPage, check, clickPanelToggle, eq, group, has, launchApp, ok, openDrawer, pushAgentEvent, report, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('输入框的撤销:⌘Z 和 ⌃/ 一条历史')
const MAC = process.platform === 'darwin' || process.env.SELENA_E2E_AS_MAC === '1'

const P = projects()
writeFileSync(join(P.dirA, 'undo.ts'), 'const a = 1\n')
const tab = (id) => ({ id, title: id, model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] })
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    // 连不上的网关:发得出去,没有真回复,也不弹登录框。
    'model-config.json': { ...defaultSeed()['model-config.json'], accountId: 'gateway' },
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': { version: 1, tabs: [tab('t1'), tab('t2')], activeTabId: 't1' }
  }
})
const { app, page } = M
await page.addInitScript((asMac) => {
  // Monaco 认 ⌘ 还是 Ctrl 看的是 UA。假扮 mac 的那一趟要它也按 mac 来。
  if (asMac) Object.defineProperty(navigator, 'userAgent', { value: navigator.userAgent.replace('X11; Linux', 'Macintosh; Intel') })
  // 对照组的开关:开着时撤销那几个键和 beforeinput 谁也看不见,浏览器自己的动作照旧。
  // ⚠️ 改完那记 input 要放行:藏掉的话 React 不知道值变了,一重画就按旧的写回去,像没撤过。
  const hide = (e) => {
    const undoish = e.type === 'keydown' ? /^z$/i.test(e.key) && (e.ctrlKey || e.metaKey) : /^history/.test(e.inputType ?? '')
    if (window.__asBefore && undoish) e.stopImmediatePropagation()
  }
  for (const type of ['keydown', 'beforeinput']) window.addEventListener(type, hide, true)
}, MAC && process.platform !== 'darwin')
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// ── 手上的几样 ──────────────────────────────────────────────────────────────

/** 往哪个页面送键:主窗口,或者秘书那块。 */
let at = page
/** 两块的网址一模一样,只能按「是不是窗口自己那个」认。 */
const inPage = (fn, arg) =>
  app.evaluate(({ BrowserWindow, webContents }, [main, url, src, a]) => {
    const own = BrowserWindow.getAllWindows().map((w) => w.webContents)
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url && own.includes(w) === main)
    return new Function('wc', 'a', `return (${src})(wc, a)`)(wc, a)
  }, [at === page, at.url(), String(fn), arg])

async function press(keyCode, modifiers = []) {
  await inPage((wc, [keyCode, modifiers]) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }, [keyCode, modifiers])
  await sleep(45)
}
async function type(text) {
  await inPage((wc, text) => {
    for (const keyCode of text) for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode })
  }, text)
  await sleep(80)
}
/** 调试协议:组字、emoji 面板那样一次塞一段字。 */
const cdp = async (method, params) => {
  await inPage((wc, [method, params]) => {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    return wc.debugger.sendCommand(method, params)
  }, [method, params])
  await sleep(60)
}

/** 走到撤销的每一路。 */
const WAYS = {
  '⌃/': { undo: () => press('/', ['control']), redo: () => press('/', ['control', 'shift']) },
  '⌘Z': { undo: () => press('z', ['meta']), redo: () => press('z', ['meta', 'shift']) },
  '⌃⇧- / ⌥⇧-': { undo: () => press('-', ['control', 'shift']), redo: () => press('-', ['alt', 'shift']) },
  ...(!MAC && { 'mac 以外的 Ctrl+Z': { undo: () => press('z', ['control']), redo: () => press('z', ['control', 'shift']) } }),
  浏览器自己起的: { undo: () => inPage((wc) => wc.undo()).then(() => sleep(60)), redo: () => press('/', ['control', 'shift']) },
  菜单: {
    undo: () => inPage((wc) => wc.send('shortcut:edit-undo', 'undo')).then(() => sleep(60)),
    redo: () => inPage((wc) => wc.send('shortcut:edit-undo', 'redo')).then(() => sleep(60))
  }
}
/** Ctrl+Z 那一路,mac 上没有:名单里去掉它。 */
const waysHere = (names) => names.filter((n) => WAYS[n])
let turn = 0
const each = Object.values(WAYS)
WAYS['几路混着按'] = { undo: () => each[turn++ % each.length].undo(), redo: () => each[turn++ % each.length].redo() }

const COMPOSER = '.chat__input[data-active="true"]'
const PAD = '.scratch__ta'
const look = (sel) => at.evaluate((s) => ((el) => `${el.value.slice(0, el.selectionStart)}|${el.value.slice(el.selectionStart)}`)(document.querySelector(s)), sel)
const value = (sel) => at.evaluate((s) => document.querySelector(s).value, sel)
const echo = () => at.evaluate(() => document.querySelector('.echobar__note')?.textContent ?? '')
/** 换一段内容(外部写值,历史从这儿重新开始),光标摆好。 */
async function reset(sel, text = '', caret = text.length) {
  await at.evaluate(([s, t, c]) => {
    const el = document.querySelector(s)
    Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set.call(el, t)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.focus()
    el.setSelectionRange(c, c)
  }, [sel, text, caret])
}

/** 打字 → ⌃K → 打字 → ⌃Y → ⌃J 换行,再一步步撤到底、多撤一下、一步步重做回来、多重做一下。 */
async function walk(sel, way) {
  await reset(sel)
  await type('alpha beta')
  for (let i = 0; i < 5; i++) await press('Left')
  await press('k', ['control'])
  await type('XY')
  await press('y', ['control'])
  await until(async () => (await value(sel)) === 'alphaXY beta', { label: `⌃Y 粘出来(${await value(sel)})` })
  await press('j', ['control'])
  const seen = [await look(sel)]
  for (const cmd of ['undo', 'redo'])
    for (let i = 0; i < 6; i++) {
      await way[cmd]()
      seen.push(await look(sel))
      if (i === 5) seen.push(await echo())
    }
  return seen
}
const UP = ['alphaXY beta|', 'alphaXY|', 'alpha|', 'alpha| beta', '|', '|', '没有可以撤销的改动了']
const DOWN = ['alpha beta|', 'alpha|', 'alphaXY|', 'alphaXY beta|', 'alphaXY beta\n|', 'alphaXY beta\n|', '没有可以重做的改动了']

// ── 一条历史 ────────────────────────────────────────────────────────────────

await check('UH1', '通道通:真按键进了输入框', async () => {
  await page.locator(COMPOSER).click()
  await type('abc')
  eq(await look(COMPOSER), 'abc|', '输入框')
})

for (const [name, way] of Object.entries(WAYS))
  await check('UH2', `★ 输入框 · ${name}:打字、⌃K、⌃Y、⌃J 一步步撤到底再重做回来`, async () => {
    eq(await walk(COMPOSER, way), ['alphaXY beta\n|', ...UP, ...DOWN], '每一步')
  })

/** 换到第 n 段对话(⌘1 / ⌘2),光标进它的输入框。 */
async function chat(n) {
  await press(String(n), ['meta'])
  await sleep(250)
  await page.locator(COMPOSER).focus()
}
/** 给眼下这个输入框起个名字,换走了还找得到它。 */
const nameIt = (name) => page.evaluate(([s, n]) => void (window[n] = document.querySelector(s)), [COMPOSER, name])
const named = (name) => page.evaluate((n) => window[n].value, name)

await check('UH4', '★ 换到另一段对话再撤:不去动前一段藏着的草稿;换回来还能接着撤自己的', async () => {
  for (const [name, way] of Object.entries(WAYS)) {
    await chat(1)
    await reset(COMPOSER)
    await nameIt('__first')
    await type('draft one')
    await chat(2)
    await reset(COMPOSER)
    ok(await page.evaluate((s) => window.__first !== document.querySelector(s), COMPOSER), '前提:换了一个输入框')
    await way.undo()
    eq([await named('__first'), await value(COMPOSER), await echo()], ['draft one', '', '没有可以撤销的改动了'], `${name}:第二段空着时撤`)
    await type('two')
    await way.undo()
    await way.undo()
    eq([await named('__first'), await value(COMPOSER)], ['draft one', ''], `${name}:第二段撤到头还接着撤`)
    await chat(1)
    await way.undo()
    eq(await value(COMPOSER), '', `${name}:换回第一段,撤它自己的`)
    await way.redo()
    eq(await value(COMPOSER), 'draft one', `${name}:重做`)
  }
})

// ── 组字、拖放、替换……各是不是一步 ─────────────────────────────────────────────

/** 做一件事,看记成了几步、撤一步之后剩什么。 */
const EDGES = [
  ['一次进来好几个字(emoji 面板、听写)', 'ab|', () => cdp('Input.insertText', { text: '👍🏽好的' }), 'ab👍🏽好的|'],
  ['粘贴', 'ab|', async () => (await app.evaluate(({ clipboard }) => clipboard.writeText('粘的')), inPage((wc) => wc.paste())), 'ab粘的|'],
  ['替换掉选中的词(拼写更正派的就是这种)', '[teh] cat', () => inPage((wc) => wc.replace('the')), 'the| cat'],
  [
    '组字换掉前一个字母(长按选重音)',
    'cafe|',
    async () => {
      await cdp('Input.imeSetComposition', { text: 'é', selectionStart: 1, selectionEnd: 1, replacementStart: 3, replacementEnd: 4 })
      await cdp('Input.insertText', { text: 'é' })
    },
    'café|'
  ],
  [
    '组字:拼音打一半不算,落定算一步',
    '去|',
    async () => {
      for (const text of ['n', 'ni', 'nih', 'niha', 'nihao']) await cdp('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
      await cdp('Input.insertText', { text: '你好' })
    },
    '去你好|'
  ],
  ['拖着一段字挪位置', '[move] this one', dragToEnd, null]
]

/** 把选中的那段拖到这一行最后。 */
async function dragToEnd() {
  const p = await page.evaluate((s) => {
    const el = document.querySelector(s)
    const c = getComputedStyle(el)
    const g = document.createElement('canvas').getContext('2d')
    g.font = c.font
    const b = el.getBoundingClientRect()
    const x = b.left + parseFloat(c.paddingLeft)
    return { x: x + g.measureText(el.value.slice(0, el.selectionEnd)).width / 2, y: b.top + parseFloat(c.paddingTop) + parseFloat(c.fontSize) * 0.7, end: x + g.measureText(el.value).width }
  }, COMPOSER)
  await page.mouse.move(p.x, p.y)
  await page.mouse.down()
  await sleep(250) // mac 上的 Chromium 要在选中的字上按住 150ms 才算拖,不够就当成点一下
  await page.mouse.move(p.x + 20, p.y, { steps: 4 })
  await page.mouse.move(p.end + 6, p.y, { steps: 8 })
  await page.mouse.up()
  await sleep(150)
}

for (const [name, from, act, to] of EDGES)
  await check('UH5', `★ ${name}:一步,⌘Z 撤得干净,重做回得来`, async () => {
    const text = from.replace(/[[\]|]/g, '')
    await reset(COMPOSER, text)
    const [a, b] = from.includes('[') ? [from.indexOf('['), from.indexOf(']') - 1] : [text.length, text.length]
    await page.evaluate(([s, a, b]) => document.querySelector(s).setSelectionRange(a, b), [COMPOSER, a, b])
    await act()
    const after = await look(COMPOSER)
    if (to) eq(after, to, '做完')
    else ok(after.replace('|', '') !== text, `真的改了(${after})`)
    await WAYS['⌘Z'].undo()
    eq(await value(COMPOSER), text, '撤一步')
    await WAYS['⌘Z'].undo()
    eq(await echo(), '没有可以撤销的改动了', '只有这一步')
    await WAYS['⌘Z'].redo()
    eq(await value(COMPOSER), after.replace('|', ''), '重做')
  })

await check('UH6', '★ Tab 采用灰字是一步', async () => {
  await chat(1)
  await reset(COMPOSER)
  await pushAgentEvent(app, { runId: 't1', kind: 'prompt-suggestion', text: '再跑一遍测试' })
  await page.waitForSelector('.chat__input.has-ghost[data-active="true"]')
  await press('Tab')
  eq(await value(COMPOSER), '再跑一遍测试', '采用了')
  await WAYS['⌘Z'].undo()
  eq(await value(COMPOSER), '', '撤一步')
})

await check('UH7', '★ 组字中按 ⌘Z、⌃/、点菜单:不撤,字接着组;落定之后撤的是整个词', async () => {
  await reset(COMPOSER)
  await type('base ')
  await cdp('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
  for (const name of waysHere(['⌘Z', '⌃/', 'mac 以外的 Ctrl+Z', '浏览器自己起的', '菜单'])) {
    await WAYS[name].undo()
    eq(await value(COMPOSER), 'base ni', `${name} 之后`)
  }
  await cdp('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
  await cdp('Input.insertText', { text: '你好' })
  eq(await value(COMPOSER), 'base 你好', '落定')
  await WAYS['⌘Z'].undo()
  eq(await value(COMPOSER), 'base ', '撤掉整个词')
})

// ── 别的框 ──────────────────────────────────────────────────────────────────

await check('UH8', '★ 撤的那处不在眼前:滚过去', async () => {
  const text = Array.from({ length: 300 }, (_, i) => `第 ${i} 行`).join('\n')
  await reset(COMPOSER, text, 3)
  await type('Q')
  await press('.', ['alt', 'shift']) // 到文末。mac 上没有 Ctrl+End
  const top = () => page.evaluate((s) => document.querySelector(s).scrollTop, COMPOSER)
  ok((await top()) > 500, `前提:滚到底了(${await top()})`)
  await WAYS['⌘Z'].undo()
  eq(await value(COMPOSER), text, '撤掉了')
  ok((await top()) < 60, `该滚回第一行,实际 ${await top()}`)
  await reset(COMPOSER)

  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input id="probe-in" style="position:fixed;top:0;left:0;width:200px;z-index:9999">'))
  const ONE = '#probe-in'
  const left = () => page.evaluate((s) => document.querySelector(s).scrollLeft, ONE)
  await reset(ONE, 'word '.repeat(60), 3)
  await type('Q')
  await page.evaluate((s) => (document.querySelector(s).scrollLeft = 9999), ONE)
  ok((await left()) > 500, `前提:滚到右边了(${await left()})`)
  await WAYS['⌘Z'].undo()
  eq(await value(ONE), 'word '.repeat(60), '单行框撤掉了')
  ok((await left()) < 60, `单行框该滚回最左,实际 ${await left()}`)
  await reset(ONE, 'word '.repeat(60), 150)
  await type('Q')
  await page.evaluate((s) => (document.querySelector(s).scrollLeft = 0), ONE)
  await WAYS['⌘Z'].undo()
  const l = await left()
  ok(l > 300, `单行框中间那处也得露出来,实际 ${l}`)
  await page.evaluate((s) => document.querySelector(s).remove(), ONE)
})

await check('UH9', '★ 草稿纸:同一条', async () => {
  await press('m', ['alt'])
  await sleep(400)
  await press('b')
  await sleep(250)
  await press('s')
  await page.waitForSelector(PAD, { timeout: 10_000 })
  await sleep(200)
  try {
    for (const [name, way] of Object.entries(WAYS)) eq(await walk(PAD, way), ['alphaXY beta\n|', ...UP, ...DOWN], name)
  } finally {
    await reset(PAD)
    await press('Escape')
  }
})

await check('UH11', '★ 秘书:同一条', async () => {
  await openDrawer(app, page)
  at = await butlerPage(app)
  try {
    const BAR = '.butler-drawer__barinput'
    await at.locator(BAR).focus()
    // 收起时那一行里 ⌃J 不换行,也没有底栏那行字 —— 只对框里的,少那一步。
    const [up, down] = [UP.slice(1, -1), DOWN.slice(0, 4)]
    for (const [name, way] of Object.entries(WAYS))
      eq((await walk(BAR, way)).filter((x) => x.includes('|')), ['alphaXY beta|', ...up, '|', ...down, 'alphaXY beta|', 'alphaXY beta|'], name)
    await reset(BAR)
  } finally {
    at = page
    await page.locator('.titlebar__butler-btn').click()
    await inPage((wc) => wc.focus()); await sleep(100)
  }
})

const PW = '#probe-pw'
// mac 的密码框里按 ⌘Z,没人接,落到菜单上 —— 就是「菜单」那一路,所以少了 Ctrl+Z 不缺什么。
await check('UH12', '★ 密码框:Ctrl+Z、菜单撤的是它自己那几步;它没得撤了,也不去动输入框的草稿', async () => {
  await reset(COMPOSER)
  await type('draft')
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input id="probe-pw" type="password" style="position:fixed;top:0;left:0;z-index:9999">'))
  for (const name of waysHere(['mac 以外的 Ctrl+Z', '浏览器自己起的', '菜单'])) {
    await page.locator(PW).focus()
    await type('12')
    await WAYS[name].undo()
    eq([await value(PW), await value(COMPOSER)], ['', 'draft'], `${name}:撤密码框的`)
    await WAYS[name].undo()
    eq([await value(PW), await value(COMPOSER), await echo()], ['', 'draft', '没有可以撤销的改动了'], `${name}:没得撤了`)
  }
  await page.evaluate((s) => document.querySelector(s).remove(), PW)
})

await check('UH13', '★ 代码编辑器:⌃/、它自己的 Ctrl+Z、菜单,本来就是一条', async () => {
  await clickPanelToggle(page, '展开预览')
  await page.click('.ftree__row:has-text("undo.ts")')
  await page.waitForSelector('.editor__monaco .monaco-editor .view-line', { timeout: 20_000 })
  await sleep(800)
  await page.locator('.editor__monaco .view-line').first().click()
  await press(',', ['alt', 'shift']) // 到文首。mac 上没有 Ctrl+Home
  const line = () => page.evaluate(() => document.querySelector('.editor__monaco .view-line').textContent.replaceAll('\u00a0', ' '))
  // 编辑器自己的撤销键:mac 上是 ⌘Z,别处是 Ctrl+Z。
  for (const name of ['⌃/', MAC ? '⌘Z' : 'mac 以外的 Ctrl+Z', '菜单']) {
    await press('k', ['control'])
    await until(async () => (await line()).trim() === '', { label: '⌃K 剪掉一行' })
    await type('x')
    for (const want of ['', 'const a = 1']) {
      await WAYS[name].undo()
      await sleep(100)
      eq((await line()).replace('\u200b', ''), want, name)
    }
  }
})

await check('UH10', '★ 底栏的输入框:⌘Z 撤得回 ⌃K', async () => {
  await press('g', ['alt'])
  await sleep(300)
  await press('g')
  const MB = '.minibuf__input'
  await page.waitForSelector(MB)
  await page.locator(MB).focus()
  await type('123')
  await press('Left')
  await press('k', ['control'])
  eq(await value(MB), '12', '⌃K')
  await WAYS['⌘Z'].undo()
  eq(await value(MB), '123', '⌘Z')
  await WAYS['⌘Z'].redo()
  eq(await value(MB), '12', '⌘⇧Z')
  await press('Escape')
})

await check('UH3', '★ 发送之后:哪一路撤、重做,都不把发出去的话翻回来', async () => {
  await chat(2)
  for (const [name, way] of Object.entries(WAYS)) {
    await sendOne()
    for (const cmd of ['undo', 'undo', 'redo', 'redo']) {
      await way[cmd]()
      eq(await value(COMPOSER), '', `${name} 的 ${cmd} 之后`)
    }
  }
})

/** 写一句发出去。⚠️ 分两步写:只有一步的话历史里存的是空框,就算没作废也翻不回那句话,这条就白测了。 */
async function sendOne() {
  await reset(COMPOSER)
  await cdp('Input.insertText', { text: 'hello' })
  await type('!')
  eq(await value(COMPOSER), 'hello!', '前提:进框了')
  await press('Enter')
  await until(async () => (await value(COMPOSER)) === '', { label: '发出去了' })
}

// ── 对照:浏览器自己那份历史照原样动,前面说的坏事真会发生 ────────────────────────

// 藏起来的那记 beforeinput 之后,Ctrl+Z 和 webContents.undo() 在浏览器里是同一条命令(见文首)。
const browser = (cmd) => () => inPage((wc, c) => wc[c](), cmd).then(() => sleep(60))
const native = MAC ? { undo: browser('undo'), redo: browser('redo') } : WAYS['mac 以外的 Ctrl+Z']
await check('UH14', '对照:放给浏览器自己撤,会把发出去的话重做回来、光标不在框里也改草稿、撤不回 ⌃K', async () => {
  await page.evaluate(() => void (window.__asBefore = true))
  await chat(1)
  await sendOne()
  for (const cmd of ['undo', 'undo', 'undo', 'redo', 'redo', 'redo']) await native[cmd]()
  has(await value(COMPOSER), 'hello', '发出去的话回来了')

  await reset(COMPOSER)
  await type('draft one')
  await page.evaluate(() => document.activeElement.blur())
  await native.undo()
  ok((await value(COMPOSER)) !== 'draft one', '光标不在框里,草稿也被改了')

  await reset(COMPOSER)
  await type('keep')
  await press('Left')
  await press('k', ['control'])
  for (let i = 0; i < 3; i++) await native.undo()
  eq(await value(COMPOSER), 'kee', '⌃K 剪掉的、更早打的都撤不动')
  await page.evaluate(() => void (window.__asBefore = false))
})

await app.close()
process.exit(report() ? 0 : 1)
