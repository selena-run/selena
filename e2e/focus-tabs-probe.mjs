// ⌘1–9 / ⌘W / ⇧⌘T 跟着焦点所在的那块面板走 —— 每一格都真按一遍,mac 键位与非 mac 键位各一趟。
//
// 单测按的是查表的纯函数和各自的执行器。只有真起一次应用才看得见的是:焦点在原生网页预览、助理那块
// 独立的 view 里时,主进程拿的是不是对的层;换过去之后焦点落在哪儿(接着再按一记 ⌘W 关的就是它);
// 按住修饰键期间焦点换了边,编号跟不跟。
//
// ⚠️ 键一律走 `webContents.sendInputEvent`,发给**焦点所在的那块 view**(CDP 派发的不经过
//    before-input-event)。焦点是真给的,不是假装的:`webContents.focus()` 之后再发。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/focus-tabs-probe.mjs
// mac 上要前台跑(M7 / M8 / M16 / M20 看的是键盘归谁,窗口得真的激活):SELENA_E2E_FOREGROUND=1 node e2e/focus-tabs-probe.mjs

import { createServer } from 'http'
import { launchApp, api, group, check, clickPanelToggle, panelOpen, openDrawer, butlerPage, pushRunUrl, report, ok, eq, has, lacks, sleep, until } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><title>站点</title><body style="height:3000px"><input id="i"><p>一页网页</p></body>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const SITE = `http://127.0.0.1:${server.address().port}/`

const TAB = (i) => ({ id: `t${i}`, title: `对话 ${i}`, model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log: [{ id: 1, kind: 'user', text: `第 ${i} 条里问的` }, { id: 2, kind: 'assistant', text: '答了一句。' }] })

/** 一趟。`mac` = 灌 mac 那套默认键位(别的平台上也按得出来)。 */
async function round(tag, mac) {
  group(`⌘1–9 / ⌘W / ⇧⌘T 跟着焦点走(${tag})`)
  const G = gitProject()
  const M = await launchApp({
    macKeys: mac,
    seed: {
      ...defaultSeed(),
      '.zshrc': '',
      'model-config.json': { ...defaultSeed()['model-config.json'], accountId: 'gateway' },
      'projects.json': G.registry,
      'selena-state.json': { version: 1, tabs: [1, 2, 3].map(TAB), activeTabId: 't1' }
    }
  })
  const { app, page } = M
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  const MOD = mac || process.platform === 'darwin' ? 'meta' : 'control'
  const MODKEY = MOD === 'meta' ? 'Meta' : 'Control'
  const id = (n) => `${tag}${n}`

  // ── 按键 ────────────────────────────────────────────────────────────────
  const mainId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.id)
  const send = (ev, wcId = mainId) => app.evaluate(({ webContents }, a) => webContents.fromId(a.id)?.sendInputEvent(a.ev), { id: wcId, ev })
  const codeOf = (k) => (/^\d$/.test(k) ? `Digit${k}` : /^[a-z]$/.test(k) ? `Key${k.toUpperCase()}` : k)
  async function press(k, modifiers = [], wcId) {
    await send({ type: 'keyDown', keyCode: k, code: codeOf(k), modifiers }, wcId)
    await send({ type: 'keyUp', keyCode: k, code: codeOf(k), modifiers }, wcId)
    await sleep(260)
  }
  const mod = (k, wcId) => press(k, [MOD], wcId)
  const modShift = (k, wcId) => press(k, [MOD, 'shift'], wcId)
  async function leader(...keys) {
    await press('m', [MOD === 'meta' ? 'alt' : MOD])
    for (const k of keys) await press(k.toLowerCase(), k !== k.toLowerCase() ? ['shift'] : [])
    await sleep(200)
  }

  // ── 屏幕上有什么 ────────────────────────────────────────────────────────
  const strip = (sel) =>
    api(page, (s) => {
      const tabs = [...document.querySelectorAll(`${s} .tabbar .tab`)]
      return { n: tabs.length, at: tabs.findIndex((t) => t.classList.contains('is-active')) + 1, titles: tabs.map((t) => t.getAttribute('title') ?? '') }
    }, sel)
  const chats = () => strip('.pane--chat')
  const rights = () => strip('.pane--preview')
  const said = () => api(page, () => document.querySelector('.echobar__note')?.textContent ?? '')
  /** 焦点在哪块区域(主窗口这一侧自己看到的)。 */
  const where = () =>
    api(page, () => {
      const a = document.activeElement
      return a?.closest('[data-focus-region]')?.getAttribute('data-focus-region') ?? a?.closest('[data-layer]')?.getAttribute('data-layer') ?? a?.tagName.toLowerCase() ?? ''
    })
  const lit = (sel) =>
    api(page, (s) => [...document.querySelectorAll(`${s} .tabbar .tabnum`)].filter((n) => n.getBoundingClientRect().width > 0 && +getComputedStyle(n).opacity > 0.5).length, sel)

  // ── 把焦点送过去 ────────────────────────────────────────────────────────
  const input = page.locator('.chat__input[data-active="true"]')
  const mainFocus = () => app.evaluate(({ webContents }, i) => webContents.fromId(i).focus(), mainId)
  const toInput = async () => {
    await mainFocus()
    await input.click()
    await until(async () => (await where()) === 'composer', { label: '焦点在输入框' })
  }
  /** 文件树那层壳是 display: contents,接不住焦点;落到它的行上。 */
  const landOn = (region) =>
    api(page, (r) => {
      const host = document.querySelector(`.pane--preview [data-focus-region="${r}"]`)
      ;(host?.querySelector('.ftree__row') ?? host)?.focus()
    }, region)
  const toRegion = async (region) => {
    await mainFocus()
    await landOn(region)
    await until(async () => (await where()) === region, { label: `焦点在 ${region}` })
  }
  const toEditor = async () => {
    await mainFocus()
    await page.locator('.pane--preview .editor__monaco .view-line').first().click()
    await until(async () => (await where()) === 'code', { label: '焦点在代码里' })
  }
  const siteId = () =>
    until(() => app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL().startsWith(u))?.id ?? 0, SITE), { label: '网页那块 view 起来' })
  const toSite = async () => {
    const wc = await siteId()
    await app.evaluate(({ webContents }, i) => webContents.fromId(i).focus(), wc)
    await until(() => app.evaluate(({ webContents }, i) => webContents.fromId(i).isFocused(), wc), { label: '网页拿到焦点' })
    await sleep(250)
    // 主窗口那边跟着把光标挪到右侧面板上,这一步不许把键盘从网页里拿走。
    ok(await app.evaluate(({ webContents }, i) => webContents.fromId(i).isFocused(), wc), '键盘还在网页里')
    return wc
  }
  /** 点右侧第 n 枚标签(鼠标,不走被测的那条路)。 */
  const clickRight = async (n) => {
    await mainFocus()
    await page.locator('.pane--preview .tabbar .tab').nth(n - 1).click()
    await until(async () => (await rights()).at === n, { label: `右侧换到第 ${n} 枚` })
    await sleep(400)
  }
  const clickChat = async (n) => {
    await mainFocus()
    await page.locator('.pane--chat .tabbar .tab').nth(n - 1).click()
    await until(async () => (await chats()).at === n, { label: `换到第 ${n} 个对话` })
    await sleep(300)
  }

  // ── 摆场面:三条对话;右侧 = 代码 / 记忆 / 网页 / 一份单独摊开的文档 ────────
  if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
  await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
  await page.click('.ftree__row:has-text("README.md")')
  await page.click('[aria-label="单独摊开成右侧的一个标签页"]')
  await until(async () => (await rights()).titles.some((t) => t.includes('README.md')), { label: '文档标签出来' })
  await pushRunUrl(app, { projectId: 'pG', url: SITE })
  await siteId()
  await sleep(600)
  const order = await rights()
  const DOC = order.titles.findIndex((t) => t.includes('README.md')) + 1
  const SITE_AT = order.titles.findIndex((t) => t.startsWith('预览')) + 1
  await clickRight(1)
  await page.click('.ftree__row:has-text("long.ts")')
  await page.waitForSelector('.pane--preview .editor__monaco .view-line', { timeout: 15_000 })
  await sleep(600)

  await check(id(0), '场面摆好了:三条对话,右侧至少四枚(代码、网页、文档都在)', async () => {
    eq((await chats()).n, 3, '对话数')
    ok(order.n >= 3 && DOC > 1 && SITE_AT > 1, `右侧:${order.titles.join(' | ')}`)
  })

  await check(id(1), '焦点在输入框:数字换对话,右侧不动;⌘W 关这条对话,⇧⌘T 找回来', async () => {
    await toInput()
    const r = (await rights()).at
    await mod('2')
    eq((await chats()).at, 2, '换到第 2 个对话')
    ok(r === 1, '右侧原样')
    await toInput()
    await mod('w')
    eq((await chats()).n, 2, '关掉一条')
    has(await said(), '已关闭「对话 2」', '底栏')
    await modShift('t')
    eq((await chats()).n, 3, '找回来了')
    await clickChat(1)
  })

  await check(id(2), '★ 焦点在代码、文件树、文档里:数字换的是右侧那条,对话一条不动', async () => {
    await clickRight(1)
    await toEditor()
    await mod(String(DOC))
    eq((await rights()).at, DOC, '从代码里换到文档那枚')
    eq((await chats()).at, 1, '对话还是第 1 条')
    await toRegion('doc')
    await mod('1')
    eq((await rights()).at, 1, '从文档里换回代码')
    await toRegion('filetree')
    await mod(String(DOC))
    eq((await rights()).at, DOC, '从文件树里换到文档那枚')
    eq((await chats()).at, 1, '对话还是第 1 条')
  })

  await check(id(3), '★ 换过去之后人还在右侧:接着按数字、⌘W 都算右侧的', async () => {
    await clickRight(1)
    await toEditor()
    await mod(String(DOC))
    eq((await rights()).at, DOC, '头一记换到文档')
    await mod('1')
    eq((await rights()).at, 1, '第二记数字也换右侧')
    await mod(String(DOC))
    await mod('w')
    eq((await rights()).n, order.n - 1, '⌘W 关的是右侧那枚')
    eq((await chats()).at, 1, '对话没动')
    eq((await chats()).n, 3, '对话数')
    await modShift('t')
    eq((await rights()).n, order.n, '找回来')
  })

  await check(id(4), '★ 右侧没有第 N 个:说一句,两边都不动', async () => {
    await clickRight(1)
    await toEditor()
    await mod('9')
    eq((await rights()).at, 1, '右侧没动')
    eq((await chats()).at, 1, '对话没动')
    has(await said(), `右侧只有 ${order.n} 个标签`, '底栏')
  })

  await check(id(5), '★ 焦点在代码里按 ⌘W:说「代码」关不掉,右侧和对话都在', async () => {
    await clickRight(1)
    await toEditor()
    await mod('w')
    await sleep(300)
    has(await said(), '「代码」是固定的一档,关不掉', '底栏')
    eq((await chats()).n, 3, '对话数')
    ok(await panelOpen(page, 'right'), '右侧还开着')
  })

  await check(id(6), '★ 焦点在文档里:⌘W 关这枚右侧标签,⇧⌘T 找回来', async () => {
    await clickRight(DOC)
    await toRegion('doc')
    await mod('w')
    eq((await rights()).n, order.n - 1, '右侧少一枚')
    eq((await chats()).n, 3, '对话数')
    await modShift('t')
    eq((await rights()).n, order.n, '右侧找回来')
    eq((await chats()).n, 3, '没有找回对话')
  })

  await check(id(7), '★ 焦点在网页里:数字换右侧;换走之后键盘还在右侧这边', async () => {
    await clickRight(SITE_AT)
    const wc = await toSite()
    await mod('1', wc)
    await sleep(300)
    eq((await rights()).at, 1, '换到代码')
    eq((await chats()).at, 1, '对话没动')
    ok(await app.evaluate(({ webContents }, i) => webContents.fromId(i).isFocused(), mainId), '键盘回到主窗口,没落在一块看不见的 view 上')
    await mod(String(SITE_AT))
    eq((await rights()).at, SITE_AT, '接着按数字,还是右侧')
    eq((await chats()).at, 1, '对话没动')
  })

  await check(id(8), '★ 焦点在网页里连按两下 ⌘W:关网页,第二下不许关到对话', async () => {
    await clickRight(SITE_AT)
    const wc = await toSite()
    await mod('w', wc)
    await sleep(300)
    eq((await rights()).n, order.n - 1, '网页那枚关了')
    await mod('w')
    await sleep(300)
    eq((await chats()).n, 3, '对话数')
    // 收拾:把关掉的都找回来(网页那枚会重新载入,排到末尾)
    await clickRight(1)
    while ((await rights()).n < order.n) {
      const n = (await rights()).n
      await press('t', ['control', 'shift'])
      await sleep(400)
      if ((await rights()).n === n) break
    }
    eq((await rights()).n, order.n, '找回齐了')
  })

  // 「键盘进了网页」会把主窗口的光标也挪到右侧。网页自己刷新、跳转时没人动过键盘,光标得留在正打字的地方。
  await check(id(20), '★ 正在输入框里打字时网页自己重新载入、跳走:光标还在输入框', async () => {
    await clickRight((await rights()).titles.findIndex((t) => t.startsWith('预览')) + 1)
    const wc = await siteId()
    await toInput()
    await app.evaluate(({ webContents }, i) => webContents.fromId(i).reload(), wc)
    await sleep(700)
    eq(await where(), 'composer', '重新载入之后')
    await app.evaluate(({ webContents }, a) => webContents.fromId(a.id).loadURL(a.url), { id: wc, url: `${SITE}next` })
    await sleep(700)
    eq(await where(), 'composer', '跳走之后')
    ok(await app.evaluate(({ webContents }, i) => webContents.fromId(i).isFocused(), mainId), '键盘还在主窗口')
  })

  await check(id(9), '★ 焦点在终端里:⌘W 收起终端、进程不停;数字换对话', async () => {
    await clickPanelToggle(page, '底部终端')
    await page.waitForSelector('.terminal__host', { timeout: 15_000 })
    await sleep(1500)
    await page.click('.terminal__host')
    await until(async () => (await where()) === 'terminal', { label: '焦点在终端' })
    const live = () => app.evaluate(() => process.getActiveResourcesInfo().length)
    ok((await live()) > 0, '应用还活着')
    await mod('2')
    eq((await chats()).at, 2, '数字换对话')
    await page.click('.terminal__host')
    await until(async () => (await where()) === 'terminal', { label: '焦点在终端' })
    await page.keyboard.type('MARK=still-here\n')
    await sleep(400)
    await mod('w')
    await until(async () => !(await panelOpen(page, 'terminal')), { label: '终端收起' })
    eq((await chats()).n, 3, '对话数')
    await clickPanelToggle(page, '底部终端')
    await page.click('.terminal__host')
    await page.keyboard.type('echo "got-$MARK"\n')
    await until(() => api(page, () => (document.querySelector('.xterm-rows')?.textContent ?? '').includes('got-still-here')), { label: '还是那个 shell(变量在)' })
    await clickPanelToggle(page, '底部终端')
    await clickChat(1)
  })

  await check(id(10), '★ 焦点在助理里:数字换对话;⌘W 收起助理,对话一条不少', async () => {
    await openDrawer(app, page)
    const bp = await butlerPage(app)
    const bid = await app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.id, bp.url())
    await app.evaluate(({ webContents }, i) => webContents.fromId(i).focus(), bid)
    await sleep(300)
    await mod('2', bid)
    eq((await chats()).at, 2, '数字换对话')
    await app.evaluate(({ webContents }, i) => webContents.fromId(i).focus(), bid)
    await sleep(200)
    await mod('w', bid)
    await until(() => api(page, () => document.documentElement.dataset.butlerState !== 'open'), { label: '助理收起' })
    eq((await chats()).n, 3, '对话数')
    await clickChat(1)
  })

  for (const [n, name, open, shown] of [
    [11, '待办', () => leader('a', 'j'), '.tasks-stage:not(.is-hidden)'],
    [12, '草稿纸', () => leader('b', 's'), '.scratch'],
    [13, 'magit', () => leader('g', 's'), '[data-focus-region="magit"]']
  ])
    await check(id(n), `★ ${name}盖着:⌘W 收起它;数字换对话,并且让得开`, async () => {
      const up = () => api(page, (s) => !!document.querySelector(s), shown)
      // 从代码里打开:底下留着的焦点在右侧,收起来之后也不许把右侧或者对话关掉一枚。
      await clickRight(1)
      await toEditor()
      await open()
      await until(up, { label: `${name}打开` })
      await sleep(600)
      await mod('w')
      await until(async () => !(await up()), { label: `${name}收起` })
      eq((await chats()).n, 3, '对话数')
      eq((await rights()).n, order.n, '右侧一枚不少')
      await toInput()
      await open()
      await until(up, { label: `${name}又打开` })
      await sleep(600)
      await mod('2')
      eq((await chats()).at, 2, '换到第 2 个对话')
      await until(async () => !(await up()), { label: `${name}让开,看得见换到了哪条` })
      eq((await chats()).n, 3, '对话数')
      await clickChat(1)
    })

  await check(id(14), '★ 明确的入口不看焦点:⌥M t 2 / ⌥M t w 是对话,⌥M v 1 / ⌃⇧W 是右侧,⌘T 是新对话', async () => {
    await clickRight(1)
    await toEditor()
    await leader('t', '2')
    eq((await chats()).at, 2, '⌥M t 2 换对话')
    await clickChat(1)
    await toEditor()
    await leader('t', 'w')
    eq((await chats()).n, 2, '⌥M t w 关对话')
    await toInput()
    await modShift('t')
    eq((await chats()).n, 3, '找回来')
    // 找回来的那条排到了末尾,文档标签跟着它走。
    const names = await page.locator('.pane--chat .tabbar .tab').allTextContents()
    const first = names.findIndex((t) => t.includes('对话 1')) + 1
    ok(first > 0, `对话那排:${names.join(' | ')}`)
    await toEditor()
    await mod('t')
    eq((await chats()).n, 4, '⌘T 恒是新对话')
    await toInput()
    await mod('w')
    eq((await chats()).n, 3, '关掉刚开的那条')
    await clickChat(first)
    await clickRight((await rights()).titles.findIndex((t) => t.includes('README.md')) + 1)
    await toInput()
    await leader('v', '1')
    eq((await rights()).at, 1, '⌥M v 1 换右侧')
    await clickRight((await rights()).n)
    const n = (await rights()).n
    await toInput()
    await press('w', ['control', 'shift'])
    eq((await rights()).n, n - 1, '⌃⇧W 关右侧')
    eq((await chats()).n, 3, '对话数')
  })

  // ── 编号 ────────────────────────────────────────────────────────────────
  const hold = (wcId) => send({ type: 'keyDown', keyCode: MODKEY, code: `${MODKEY}Left`, modifiers: [MOD] }, wcId)
  const letGo = async (wcId) => {
    await send({ type: 'keyUp', keyCode: MODKEY, code: `${MODKEY}Left`, modifiers: [] }, wcId)
    await sleep(300)
  }
  const CHAT = '.pane--chat'
  const RIGHT = '.pane--preview'

  await check(id(15), '★ 按住修饰键:焦点在哪边,编号亮在哪边;按住期间换了边跟着换', async () => {
    await clickRight(1)
    await toInput()
    await hold()
    await sleep(500)
    ok((await lit(CHAT)) > 0, '在输入框:对话那条亮')
    eq(await lit(RIGHT), 0, '右侧不亮')
    await landOn('filetree')
    await sleep(400)
    eq(await lit(CHAT), 0, '焦点进了右侧:对话那条灭')
    ok((await lit(RIGHT)) > 0, '右侧亮')
    await letGo()
    eq((await lit(CHAT)) + (await lit(RIGHT)), 0, '松手全灭')
  })

  await check(id(16), '★ 焦点在网页里按住修饰键:亮的是右侧那条', async () => {
    if (!(await rights()).titles.some((t) => t.startsWith('预览'))) {
      await pushRunUrl(app, { projectId: 'pG', url: SITE })
      await sleep(800)
    }
    const at = (await rights()).titles.findIndex((t) => t.startsWith('预览')) + 1
    await clickRight(at)
    const wc = await toSite()
    await hold(wc)
    await sleep(500)
    ok((await lit(RIGHT)) > 0, '右侧亮')
    eq(await lit(CHAT), 0, '对话那条不亮')
    await letGo(wc)
    eq((await lit(CHAT)) + (await lit(RIGHT)), 0, '松手全灭')
  })

  await check(id(17), '★ 悬停提示:焦点在的那边写直接键,另一边写前缀那串;读屏的也跟着', async () => {
    /** 第 1 枚标签画的那串键,和给读屏的那串。对话那排的提示是自己画的,要真悬上去才有。 */
    const keys = async (sel) => {
      const tab = page.locator(`${sel} .tabbar .tab`).first()
      const aria = (await tab.getAttribute('aria-keyshortcuts')) ?? ''
      const title = await tab.getAttribute('title')
      if (title !== null) return [/\((.+)\)$/.exec(title)?.[1] ?? '', aria]
      await tab.hover()
      const hint = await until(() => api(page, () => document.querySelector('.tabtip__key')?.textContent ?? ''), { label: '对话标签的提示' })
      await page.mouse.move(0, 0)
      await until(() => api(page, () => !document.querySelector('.tabtip')), { label: '提示收起' })
      return [hint.replace(/^\s*\(|\)\s*$/g, ''), aria]
    }
    const direct = /^\S*1$/
    await clickRight(1)
    await toInput()
    let [ct, ck] = await keys(CHAT)
    let [rt, rk] = await keys(RIGHT)
    ok(direct.test(ct), `在输入框:对话标签写直接键(${ct})`)
    ok(/ v 1$/.test(rt), `右侧标签写前缀那串(${rt})`)
    ok(ck.endsWith('+1') && rk === '', `读屏:对话有、右侧没有(${ck} / ${rk})`)
    await toEditor()
    ;[ct, ck] = await keys(CHAT)
    ;[rt, rk] = await keys(RIGHT)
    ok(direct.test(rt), `在代码里:右侧标签写直接键(${rt})`)
    ok(/ t 1$/.test(ct), `对话标签写前缀那串(${ct})`)
    ok(rk.endsWith('+1') && ck === '', `读屏:右侧有、对话没有(${ck} / ${rk})`)
  })

  await check(id(18), '★ 查键(⌃H k)答的就是此刻会执行的那条', async () => {
    const ask = async (k) => {
      await press('h', ['control'])
      await press('k')
      await mod(k)
      const t = await until(() => api(page, () => document.querySelector('.descr__title')?.textContent ?? ''), { label: '说明出来' })
      await press('Escape')
      await sleep(250)
      return t
    }
    await clickRight(1)
    await toEditor()
    has(await ask('w'), '右侧', '在代码里问 ⌘W')
    await toEditor()
    has(await ask('2'), '右侧', '在代码里问 ⌘2')
    await toInput()
    lacks(await ask('w'), '右侧', '在输入框里问 ⌘W')
  })

  await check(id(19), '全程零页面错误', async () => {
    eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
  })
  await app.close()
}

const only = process.env.FOCUS_TABS_ROUND
if (only !== 'pc') await round('M', true)
// 在 mac 上不灌键位拿到的还是 mac 那套,跑第二遍没有意义。
if (process.platform !== 'darwin' && only !== 'mac') await round('P', false)
server.close()
report()
