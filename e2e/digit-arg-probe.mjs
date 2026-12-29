// ⌃数字 / ⌃- 是数字参数(Emacs 的 C-5、C--)—— 每一块真按一遍。
//
// 单测按的是各自的函数。只有真起一次应用才看得见的是:一记 ⌃5 从主进程出来、落到焦点所在的那块地方、
// 攒进同一份参数,后面那条命令真的走了五下;还有它**没被**谁抢走(切右侧标签、终端、网页)。
//
// 判据尽量写成「⌃3 加一记」和「同一记按三下」落在同一处:不用替每块地方算它该停在第几个像素。
//
// 三趟:mac 键位走全部;把 ⌃数字 绑回右侧标签的人(他绑的优先);不是 mac 的键位(⌃数字还是切对话)。
//
// ⚠️ 键一律走 `webContents.sendInputEvent`(CDP 派发的不经过 before-input-event),字是 keyDown + char + keyUp
//    三件一起发 —— keyDown 被接走时 Chromium 自己会丢掉后面那个 char,和真按一样。组字那一条例外,走调试协议。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/digit-arg-probe.mjs

import { mkdtempSync, realpathSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { slugFor, trackTemp } from './cleanup.mjs'
import { launchApp, api, butlerPage, group, check, clickPanelToggle, openDrawer, openPreviewTab, panelOpen, report, ok, eq, has, lacks, sleep, until, MAC_SELECTION } from './harness.mjs'
import { defaultSeed, gitProject, tasks } from './seeds.mjs'

const CODES = { '-': 'Minus', ',': 'Comma', '.': 'Period', '/': 'Slash', RET: 'Enter', ESC: 'Escape', SPC: 'Space' }
const NAMES = { RET: 'Return', ESC: 'Escape', SPC: 'Space' }
const MODS = { C: 'control', M: 'alt', s: 'meta', S: 'shift' }
const LETTERS = 'abcdefghijklmnopqrstuvwxyz'

/** 起一次应用,连同按键和读屏的那几个小工具。 */
async function open({ mac, keybindings = {}, tabs = 4 }) {
  const G = gitProject()
  writeFileSync(join(G.dir, 'long.md'), Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 段。`).join('\n\n'))
  const profile = trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-digit-')))
  const line = (o) => JSON.stringify(o)
  const past = Object.fromEntries(
    [1, 2, 3, 4, 5].map((i) => {
      const id = `00000000-0000-4000-8000-00000000000${i}`
      const at = new Date(Date.now() - i * 3600_000).toISOString()
      return [
        `claude-home/projects/${slugFor(realpathSync(G.dir))}/${id}.jsonl`,
        [
          line({ type: 'user', uuid: `u-${i}`, parentUuid: null, sessionId: id, cwd: G.dir, timestamp: at, isSidechain: false, userType: 'external', message: { role: 'user', content: `旧对话 ${i}` } }),
          line({ type: 'assistant', uuid: `a-${i}`, parentUuid: `u-${i}`, sessionId: id, cwd: G.dir, timestamp: at, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: '好的。' }] } })
        ].join('\n') + '\n'
      ]
    })
  )
  const log = [{ id: 1, kind: 'user', text: '讲讲' }]
  for (let i = 2; i < 60; i++) log.push({ id: i, kind: 'assistant', text: `第 ${i} 段说明,一行就写完。` })
  const M = await launchApp({
    macKeys: mac,
    chromeArgs: MAC_SELECTION,
    profile,
    seed: {
      ...defaultSeed(),
      ...past,
      '.zshrc': '',
      '.bashrc': "PS1='$ '\n",
      'tasks.json': tasks(),
      'projects.json': G.registry,
      'selena-state.json': {
        version: 1,
        keybindings,
        notifications: [1, 2, 3, 4, 5].map((i) => ({ id: `n${i}`, ts: new Date(Date.now() - i * 60_000).toISOString(), title: `通知 ${i}`, body: '说了一句。', read: false, level: 'warn' })),
        tabs: Array.from({ length: tabs }, (_, i) => ({ id: `t${i + 1}`, title: `对话 ${i + 1}`, model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log })),
        activeTabId: 't1'
      }
    }
  })
  const { app, page } = M
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await sleep(800)

  const mainId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.id)
  let to = mainId
  const send = (ev) => app.evaluate(({ webContents }, a) => webContents.fromId(a.id)?.sendInputEvent(a.ev), { id: to, ev })
  /** 照 Emacs 的写法按一串:`C-5 C-u 3 x`、`M-m t l`、`C-x C-f`。 */
  async function keys(seq, wait = 130) {
    for (const one of seq.split(' ')) {
      const m = /^((?:[CMsS]-)*)(.+)$/.exec(one)
      const modifiers = m[1].split('-').filter(Boolean).map((c) => MODS[c])
      const name = m[2]
      const ev = { keyCode: NAMES[name] ?? name, code: CODES[name] ?? (/^\d$/.test(name) ? `Digit${name}` : name.length === 1 ? `Key${name.toUpperCase()}` : name), modifiers }
      await send({ type: 'keyDown', ...ev })
      if (!modifiers.some((x) => x !== 'shift') && (name.length === 1 || name === 'RET')) await send({ type: 'char', ...ev, keyCode: name === 'RET' ? '\r' : name })
      await send({ type: 'keyUp', ...ev })
      await sleep(wait)
    }
  }
  /** 底栏那一格正攒着的参数。看得见才算:面板盖在上面等于没有。 */
  const hint = (p = page) =>
    api(p, () => {
      const el = document.querySelector('.macrobar__arg')
      if (!el) return ''
      const r = el.getBoundingClientRect()
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return top && (el.contains(top) || top.contains(el)) ? el.textContent : `被盖住:${el.textContent}`
    })
  const strip = (sel) => api(page, (s) => [...document.querySelectorAll(`${s} .tabbar .tab`)].findIndex((t) => t.classList.contains('is-active')) + 1, sel)
  const input = page.locator('.chat__input[data-active="true"]')
  const caret = () => input.evaluate((el) => el.selectionStart)
  const put = async (text, at = text.length) => {
    await input.click()
    await input.fill(text)
    await input.evaluate((el, a) => el.setSelectionRange(a, a), at)
  }
  return { M, app, page, G, keys, send, hint, strip, input, caret, put, aim: (id) => (to = id ?? mainId), chat: () => strip('.pane--chat'), right: () => strip('.pane--preview') }
}

/** 编辑器里光标在第几行。 */
const lineNo = async (page) => Number(await page.locator('.line-numbers.active-line-number').first().textContent({ timeout: 2000 }))
const code = (page) => api(page, () => [...document.querySelectorAll('.editor__monaco .view-line')].map((l) => l.textContent.replaceAll('\u00a0', ' ')).join('\n'))

// ═══ mac 键位 ════════════════════════════════════════════════════════════════
group('⌃数字 是数字参数(mac 键位)')
{
  const S = await open({ mac: true })
  const { M, app, page, keys, send, hint, input, caret, put } = S
  if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
  await page.waitForSelector('.pane--preview .tab--code', { timeout: 10_000 })
  await openPreviewTab(page)
  await sleep(500)

  // ── 输入框 ──
  await check('G1', '★ 输入框:⌃5 x 打五个;⌃1 ⌃2 和 ⌃1 2 都是十二;底栏写着攒到几;左右标签都没动', async () => {
    const at = [await S.chat(), await S.right()]
    await put('')
    await keys('C-5')
    has(await hint(), '5', '底栏')
    await keys('x')
    eq(await input.inputValue(), 'xxxxx', '⌃5 x')
    eq(await hint(), '', '用掉就清')
    await put('')
    await keys('C-1 C-2')
    has(await hint(), '12', '底栏')
    await keys('x')
    eq((await input.inputValue()).length, 12, '⌃1 ⌃2 x')
    await put('')
    await keys('C-1 2 x')
    eq((await input.inputValue()).length, 12, '⌃1 2 x')
    eq([await S.chat(), await S.right()].join(), at.join(), '对话、右侧各在第几个标签')
  })
  await check('G2', '★ 输入框:和 ⌃U 是同一份;⌃- 反着来;⌃0 一个不打;⌃G 作废', async () => {
    for (const [seq, want] of [['C-u 5 C-3 C-b', 47], ['C-5 C-u C-3 C-b', 47], ['C-- C-3 C-f', 97], ['C-3 C-- C-f', 97], ['C-3 C-b', 97], ['C-0 x', 100]]) {
      await put('-'.repeat(100))
      await keys(seq)
      eq(await caret(), want, seq)
    }
    await put('')
    await keys('C-5 C-u 3 x')
    eq(await input.inputValue(), '33333x', '⌃5 ⌃U 之后的数字是要重复的那个字')
    await put('')
    await keys('C-5 C-g')
    eq(await hint(), '', '⌃G 之后底栏')
    await keys('x')
    eq(await input.inputValue(), 'x', '⌃5 ⌃G x')
  })
  await check('G3', '★ 前缀:⌃2 ⌥M t l 换两个标签;按到一半的 ⌃5 说没有绑,不攒', async () => {
    await put('')
    const from = await S.chat()
    await keys('C-2 M-m t l', 250)
    await until(async () => (await S.chat()) === from + 2, { label: '往右两个标签', timeout: 3000 })
    await keys('C-2 M-m t h', 250)
    await until(async () => (await S.chat()) === from, { label: '往左两个标签', timeout: 3000 })
    await put('')
    await keys('M-m C-5', 250)
    eq(await hint(), '', '前缀里的 ⌃5 不攒')
    await keys('x')
    eq(await input.inputValue(), 'x', '接着打的字只有一个')
  })
  await check('G4', '★ ⌥M v 2 还能切右侧标签;⌃1 不切', async () => {
    await keys('M-m v 1', 250)
    await until(async () => (await S.right()) === 1, { label: '右侧第 1 个', timeout: 3000 })
    await keys('M-m v 2', 250)
    await until(async () => (await S.right()) === 2, { label: '右侧第 2 个', timeout: 3000 })
    await put('')
    await keys('C-1 C-g')
    eq(await S.right(), 2, '右侧还在第 2 个')
  })
  await check('G5', '小键盘的数字不是参数:⌃ 按着敲它,后面的字还是一个', async () => {
    await put('')
    await send({ type: 'keyDown', keyCode: 'num5', modifiers: ['control'] })
    await send({ type: 'keyUp', keyCode: 'num5', modifiers: ['control'] })
    await sleep(150)
    eq(await hint(), '', '底栏')
    await keys('x')
    eq(await input.inputValue(), 'x', '一个 x')
  })
  await check('G6', '★ 组字中的 ⌃5 归输入法', async () => {
    await put('')
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: '5', code: 'Digit5', modifiers: 2, windowsVirtualKeyCode: 229 })
    eq(await hint(), '', '组着字不攒')
    await cdp.send('Input.insertText', { text: '你' })
    await sleep(150)
    await keys('x')
    eq(await input.inputValue(), '你x', '上屏之后打一个字就是一个')
  })
  await check('G7', '★ 录宏:⌃3 ⌃F 录进去是三步的量,放一遍再走三格;⌃2 F4 放两遍', async () => {
    await put('0123456789abcdefghij', 0)
    await keys('F3', 300)
    await keys('C-3 C-f')
    eq(await caret(), 3, '录的时候走了三格')
    await keys('F4', 300)
    await keys('F4', 600)
    eq(await caret(), 6, '放一遍')
    await keys('C-2 F4', 800)
    eq(await caret(), 12, '⌃2 F4 再放两遍')
  })
  await check('G8', '★ ⌃H k 答得出 ⌃5 是什么,问完不留参数;⌃H l 里也有它', async () => {
    await put('')
    await keys('C-h k C-5', 300)
    const said = await api(page, () => document.querySelector('.descr__body')?.textContent ?? '')
    has(said, 'digit-argument', '⌃H k ⌃5')
    has(said, '5', '说得出是哪个数')
    await keys('ESC', 200)
    eq(await hint(), '', '只是问,不攒')
    await keys('C-h k C--', 300)
    has(await api(page, () => document.querySelector('.descr__body')?.textContent ?? ''), 'negative-argument', '⌃H k ⌃-')
    await keys('ESC', 200)
    await put('')
    await keys('C-7 C-g C-h l', 300)
    await page.waitForSelector('.helm__row')
    const rows = await page.locator('.helm__row').allTextContents()
    ok(rows.some((r) => r.includes('digit-argument')), `最近按过的键(实际 ${rows.slice(0, 5).join(' | ')})`)
    await keys('C-g')
    await page.waitForSelector('.helm__input', { state: 'detached' })
  })

  // ── 搜索面板 ──
  await check('G9', '★ 搜索面板:⌃3 ⌃N 走三条、⌃3 z 打三个字,底栏那一格看得见;⌃3 ⏎ 给选中的命令', async () => {
    const at = () => api(page, () => [...document.querySelectorAll('.helm__row')].findIndex((r) => r.classList.contains('is-active')))
    await put('0123456789', 0)
    await keys('M-x', 400)
    await page.waitForSelector('.helm__row')
    const from = await at()
    await keys('C-3')
    has(await hint(), '3', '底栏')
    await keys('C-n')
    eq((await at()) - from, 3, '往下走了几条')
    await keys('C-- C-2 C-n')
    eq((await at()) - from, 1, '⌃- ⌃2 ⌃N 往回两条')
    await keys('C-3 z')
    eq(await page.locator('.helm__input').inputValue(), 'zzz', '查询框')
    await page.locator('.helm__input').fill('forward-char')
    await sleep(300)
    await keys('C-3 RET', 400)
    await page.waitForSelector('.helm__input', { state: 'detached' })
    eq(await caret(), 3, '⌥X forward-char 走了三格')
  })

  await check('G24', '★ 从搜索面板叫「重复 N 次」:先问是几,答完回到输入框,下一个字就打那么多遍', async () => {
    await put('')
    await keys('M-x', 400)
    await page.locator('.helm__input').fill('digit-argument')
    await sleep(300)
    await keys('RET', 400)
    const box = page.locator('.minibuf__input')
    await box.waitFor()
    await keys('1 2 RET', 200)
    await box.waitFor({ state: 'detached' })
    has(await hint(), '12', '底栏')
    await keys('x')
    eq(await input.inputValue(), 'x'.repeat(12), '答 12 之后打一个 x')
    eq(await hint(), '', '用掉就清')
    // 「倒着做」不问,选中就等下一条命令。
    await keys('M-x', 400)
    await page.locator('.helm__input').fill('negative-argument')
    await sleep(300)
    await keys('RET', 500)
    has(await hint(), '-', '底栏')
    await keys('C-f')
    eq(await caret(), 11, '⌃F 往回走一格')
  })

  // ── 对话那栏 ──
  await check('G11', '★ 对话:⌃3 ⌃N 和按三下 ⌃N 停在同一处;⌃- ⌃3 ⌃N 回来', async () => {
    const at = () => api(page, () => {
      const s = getSelection()
      const row = (s.focusNode?.nodeType === 3 ? s.focusNode.parentElement : s.focusNode)?.closest?.('.chat__row')
      return row ? `${[...document.querySelectorAll('.chat__row')].indexOf(row)}:${s.focusOffset}` : ''
    })
    await keys('M-m j c', 250)
    await keys('M-S-,', 300)
    const from = await at()
    ok(from, '光标在对话里')
    await keys('C-n C-n C-n')
    const three = await at()
    ok(three !== from, `三下真的走了(${from} → ${three})`)
    await keys('C-p C-p C-p')
    eq(await at(), from, '走回起点')
    await keys('C-3')
    has(await hint(), '3', '底栏')
    await keys('C-n')
    eq(await at(), three, '⌃3 ⌃N')
    await keys('C-- C-3 C-n')
    eq(await at(), from, '⌃- ⌃3 ⌃N')
  })

  await check('G23', '★ 对话翻屏:⌃3 ⌃V 滚三行,和 ⌃U 3 ⌃V 一样;不带数字的滚一屏', async () => {
    const roll = async (seq) => {
      await keys('M-S-,', 400)
      const top = () => api(page, () => document.activeElement?.closest('.chat__body')?.scrollTop ?? -1)
      const from = await top()
      eq(from, 0, '从头滚起')
      await keys(seq, 200)
      await sleep(500)
      return Math.round(await top())
    }
    const three = await roll('C-3 C-v')
    ok(three > 0, `滚动了(${three}px)`)
    eq(three, await roll('C-u 3 C-v'), '⌃3 ⌃V 与 ⌃U 3 ⌃V')
    const page1 = await roll('C-v')
    ok(page1 > three * 2, `一屏比三行多(${page1} 与 ${three})`)
    await keys('M-S-,', 400)
  })

  // ── 代码编辑器、文件树 ──
  await keys('M-m v 1', 250)
  await page.click('.ftree__row:has-text("long.ts")')
  await page.waitForSelector('.pane--preview .editor__monaco .view-line', { timeout: 15_000 })
  await sleep(800)
  await check('G12', '★ 代码编辑器:⌃1 ⌃2 ⌃N 下十二行;⌃- ⌃2 ⌃N 上两行;⌃5 x 五个', async () => {
    await page.locator('.editor__monaco .view-line').first().click()
    const from = await lineNo(page)
    await keys('C-1 C-2')
    has(await hint(), '12', '底栏')
    await keys('C-n')
    eq((await lineNo(page)) - from, 12, '⌃1 ⌃2 ⌃N')
    await keys('C-- C-2 C-n')
    eq((await lineNo(page)) - from, 10, '⌃- ⌃2 ⌃N')
    await keys('C-5 x', 250)
    has(await code(page), 'xxxxx', '⌃5 x')
    await keys('C-/', 250)
    lacks(await code(page), 'x', '一记 ⌃/ 撤回整串')
  })
  // 「转到第几行」是代码编辑器的命令,所以排在这儿
  await check('G10', '★ 底栏问答:⌃2 x 打两个、⌃2 ⌃B 走两格、⌃- ⌃1 ⌃B 往回,攒着时看得见', async () => {
    await page.locator('.editor__monaco .view-line').first().click()
    await keys('M-g g', 300)
    const box = page.locator('.minibuf__input')
    await box.waitFor()
    await keys('C-2')
    has(await hint(), '2', '底栏')
    await keys('x a b c C-2 C-b y')
    eq(await box.inputValue(), 'xxaybc', '⌃2 x a b c ⌃2 ⌃B y')
    await keys('C-- C-1 C-b z')
    eq(await box.inputValue(), 'xxaybzc', '⌃- ⌃1 ⌃B z')
    await keys('C-g', 250)
    await box.waitFor({ state: 'detached' })
    eq(await hint(), '', '收起来之后')
  })

  // ── 文档预览 ──
  await check('G25', '★ 文档预览:⌃3 ⌃V 滚三行,和 ⌃U 3 ⌃V 一样;⌃- ⌃3 ⌃V 滚回来', async () => {
    await page.click('.ftree__row:has-text("long.md")')
    const doc = page.locator('.pane--preview [data-focus-region="doc"]')
    await doc.waitFor({ timeout: 15_000 })
    await until(() => doc.textContent().then((t) => t.includes('第 120 段')), { label: '文档画出来了' })
    await doc.focus()
    const top = async () => {
      await sleep(500)
      return doc.evaluate((el) => Math.max(...[el, ...el.querySelectorAll('*')].map((x) => Math.round(x.scrollTop))))
    }
    eq(await top(), 0, '从头滚起')
    await keys('C-3')
    has(await hint(), '3', '底栏')
    await keys('C-v')
    const three = await top()
    ok(three > 0, `滚动了(${three}px)`)
    await keys('C-- C-3 C-v')
    // Retina 上一屏的高是半像素,滚过去再滚回来会剩 0.5px,取整后差 1
    const near = async (want, what) => {
      const got = await top()
      ok(Math.abs(got - want) <= 1, `${what}:期望 ${want}(±1),实际 ${got}`)
    }
    await near(0, '⌃- ⌃3 ⌃V 滚回来')
    await keys('C-u 3 C-v')
    await near(three, '⌃U 3 ⌃V')
    await page.click('.ftree__row:has-text("long.ts")')
    await page.waitForSelector('.pane--preview .editor__monaco .view-line')
  })

  const rowText = () => api(page, () => document.activeElement?.closest('.ftree__row, .tv-card, .sidebar__item, .butler__notice')?.textContent?.trim().slice(0, 30) ?? '')
  /** 清单里:一记走 n 条 = 按 n 下;反着走回起点。 */
  async function list(name) {
    const from = await rowText()
    ok(from, `${name}:焦点在一行上`)
    await keys('n n')
    const two = await rowText()
    ok(two && two !== from, `${name}:两下真的走了(「${from}」→「${two}」)`)
    await keys('p p')
    eq(await rowText(), from, `${name}:走回起点`)
    await keys('C-2')
    has(await hint(), '2', `${name}:底栏`)
    await keys('n')
    eq(await rowText(), two, `${name}:⌃2 n`)
    await keys('C-- C-2 n')
    eq(await rowText(), from, `${name}:⌃- ⌃2 n`)
    await keys('C-2 C-n')
    eq(await rowText(), two, `${name}:⌃2 ⌃N`)
    await keys('C-u 2 p')
    eq(await rowText(), from, `${name}:⌃U 2 p 照旧`)
  }
  await check('G13', '★ 文件树:⌃2 n 走两行,⌃- ⌃2 n 走回来', async () => {
    await page.locator('.ftree__row[data-rel]').nth(3).focus()
    await list('文件树')
  })

  // ── magit(它自己那份参数)──
  // `n` 在真 magit 里不收参数(magit-section-forward 的 interactive 是空的),按行走的 ⌃N 才收
  await check('G14', '★ Git 状态页:⌃3 ⌃N 和按三下 ⌃N 停在同一行,参数写在它自己那条回显里', async () => {
    const row = () => api(page, () => Math.round(document.querySelector('.mg-pane.is-on .mg-cur')?.getBoundingClientRect().top ?? -1))
    await put('')
    await keys('M-m g s', 300)
    await page.waitForSelector('.mg-pane--status.is-on', { timeout: 10_000 })
    try {
      await until(async () => (await row()) > 0, { label: '光标画出来' })
      await sleep(800)
      const from = await row()
      await keys('C-n C-n C-n', 200)
      const three = await row()
      ok(three > from, `三下真的走了(${from} → ${three})`)
      await keys('C-p C-p C-p', 200)
      eq(await row(), from, '走回起点')
      await keys('C-3', 200)
      has(await api(page, () => document.querySelector('.mg-echo')?.textContent ?? ''), 'C-u 3-', '它自己的回显')
      eq(await hint(), '', '外面那份没攒')
      await keys('C-n', 250)
      eq(await row(), three, '⌃3 ⌃N')
      await keys('C-- C-3 C-n', 250)
      eq(await row(), from, '⌃- ⌃3 ⌃N')
    } finally {
      await keys('q', 500)
    }
    await page.waitForSelector('.magit-overlay__panel', { state: 'detached' })
  })

  // ── 历史栏、通知、待办、备注、草稿纸 ──
  await check('G15', '★ 历史栏:⌃2 n 走两条', async () => {
    await put('')
    await keys('M-m j h', 400)
    await page.waitForSelector('.sidebar__item-main[data-sid]', { timeout: 10_000 })
    await page.locator('.sidebar__item-main[data-sid]').first().focus()
    await list('历史栏')
  })
  await check('G16', '★ 通知中心:⌃2 n 走两条', async () => {
    await put('')
    await keys('M-m a n', 500)
    await page.waitForSelector('.butler__notice', { timeout: 10_000 })
    await keys('n', 200)
    await list('通知中心')
    await keys('q', 400)
  })
  await check('G17', '★ 待办清单:⌃2 n 走两张卡', async () => {
    await put('')
    await keys('M-m a j', 800)
    await page.waitForSelector('.tv-card[data-tid]', { timeout: 10_000 })
    await keys('n', 200)
    await list('待办')
  })
  await check('G18', '★ 待办备注:⌃5 x 五个、⌃2 ⌃B 走两格、⌃2 ⌃P 上两行、⌃1 ⌃K 连换行剪一行', async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', { kind: 'tasks', taskId: 't-a' }))
    const note = page.locator('.tv-note .tv-mdx-body[contenteditable="true"]')
    await note.waitFor({ timeout: 15_000 })
    await note.click()
    const text = () => note.evaluate((el) => [...el.children].map((p) => p.textContent).join('/'))
    await keys('C-5')
    has(await hint(), '5', '底栏')
    await keys('x', 250)
    eq(await text(), 'xxxxx', '⌃5 x')
    await keys('C-2 C-b y', 200)
    eq(await text(), 'xxxyxx', '⌃2 ⌃B y')
    // 备注里不带数字的 ⌃E ⌃A 归系统(Mac 自己会走,Linux 上没有)。带数字的是往下几行的行尾,已经在末行就停在末行
    await keys('C-1 C-e', 200)
    await keys('RET a b RET c d', 200)
    eq(await text(), 'xxxyxx/ab/cd', '三段')
    await keys('C-2 C-p z', 250)
    has(await text(), 'z', '走上去打了一个')
    ok(/^x*z?x*y?x*z?x*\/ab\/cd$/.test(await text()) && (await text()).split('/')[0].includes('z'), `z 该落在第一段(实际 ${await text()})`)
    await keys('C-9 C-b C-1 C-k', 250) // 往回九格就是文头
    eq(await text(), 'ab/cd', '⌃1 ⌃K')
  })
  await check('G19', '★ 草稿纸:⌃4 x 四个、⌃2 ⌃P 上两行', async () => {
    await keys('M-m b s', 300)
    const pad = page.locator('.scratch__ta')
    await pad.waitFor({ timeout: 10_000 })
    await pad.fill('')
    await pad.focus()
    await keys('C-4')
    has(await hint(), '4', '底栏')
    await keys('x', 200)
    eq(await pad.inputValue(), 'xxxx', '⌃4 x')
    await pad.fill('aa\nbb\ncc')
    await pad.evaluate((el) => el.setSelectionRange(8, 8))
    await keys('C-2 C-p', 200)
    eq(await pad.evaluate((el) => el.selectionStart), 2, '⌃2 ⌃P 到第一行同一列')
    await keys('ESC', 400)
  })

  // ── 助理那块独立的 view ──
  await check('G20', '★ 助理的输入框:⌃3 x 三个,它自己的底栏写着', async () => {
    await openDrawer(app, page)
    const B = await butlerPage(app)
    const box = B.locator('textarea:visible').first()
    await box.waitFor({ timeout: 15_000 })
    const url = B.url()
    const id = await app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.id ?? 0, url)
    ok(id > 0, '找得到助理那块 view')
    await app.evaluate(({ webContents }, i) => webContents.fromId(i).focus(), id)
    await box.click()
    await box.fill('')
    S.aim(id)
    try {
      await keys('C-3', 200)
      has(await hint(B), '3', '助理里的底栏')
      await keys('x', 200)
      eq(await box.inputValue(), 'xxx', '⌃3 x')
    } finally {
      S.aim()
    }
    await page.click('.titlebar__butler-btn')
    await sleep(500)
  })

  // ── 终端 ──
  await check('G21', '★ 终端:⌃5 原样给 shell(cat -v 收到 ^]),不攒、不切标签', async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.focus())
    const at = await S.right()
    await keys('M-m j t', 250)
    await page.waitForSelector('.terminal__host .xterm-rows', { timeout: 15_000 })
    await sleep(1500)
    await page.click('.terminal__host')
    await until(() => api(page, () => !!document.activeElement?.closest('.terminal__host')), { label: '焦点在终端里' })
    await page.keyboard.type('cat -v\n')
    await sleep(500)
    await keys('C-5', 200)
    eq(await hint(), '', '终端里不攒')
    await page.keyboard.press('Enter')
    await sleep(400)
    const rows = await api(page, () => [...document.querySelectorAll('.terminal__host .xterm-rows > div')].map((r) => r.textContent.trimEnd()).filter(Boolean))
    has(rows.slice(-1)[0], '^]', `cat -v 收到的(实际 ${JSON.stringify(rows.slice(-3))})`)
    eq(await S.right(), at, '右侧标签没动')
    await page.keyboard.press('Control+c')
  })
  await check('G22', '全程零页面错误', async () => {
    eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
  })
  await M.app.close()
}

// ═══ 自己绑过的照旧 ══════════════════════════════════════════════════════════
group('把 ⌃数字 绑回右侧标签的人:他绑的优先')
{
  const S = await open({ mac: true, keybindings: { 'select-right-tab': 'ctrl+num' } })
  if (!(await panelOpen(S.page, 'right'))) await clickPanelToggle(S.page, '展开预览')
  await S.page.waitForSelector('.pane--preview .tab--code', { timeout: 10_000 })
  await openPreviewTab(S.page)
  await sleep(500)
  await check('U1', '★ ⌃1 / ⌃2 切右侧标签,不攒参数;⌃U 5 还能用', async () => {
    await S.put('')
    await S.keys('C-1', 300)
    eq(await S.right(), 1, '⌃1')
    await S.put('')
    await S.keys('C-2', 300)
    eq(await S.right(), 2, '⌃2')
    eq(await S.hint(), '', '底栏')
    await S.put('')
    await S.keys('x C-u 5 y')
    eq(await S.input.inputValue(), 'xyyyyy', '⌃U 5 y')
  })
  await S.M.app.close()
}

// ═══ 不是 mac 的键位 ═════════════════════════════════════════════════════════
if (process.platform !== 'darwin') {
  group('不是 mac 的键位:Ctrl+数字还是切对话,没有数字参数')
  const S = await open({ mac: false })
  if (!(await panelOpen(S.page, 'right'))) await clickPanelToggle(S.page, '展开预览')
  await S.page.waitForSelector('.pane--preview .tab--code', { timeout: 10_000 })
  await openPreviewTab(S.page)
  await sleep(500)
  await check('L1', '★ Ctrl+Shift+1 不再切右侧标签;Ctrl+0、Ctrl+- 也不攒', async () => {
    const right = await S.right()
    ok(right > 1, `前提:右侧不在第 1 个(实际 ${right})`)
    await S.put('')
    await S.keys('C-S-1', 300)
    eq(await S.right(), right, '右侧没动')
    await S.keys('C-0 C--', 200)
    eq(await S.hint(), '', '底栏')
    await S.keys('x')
    eq(await S.input.inputValue(), 'x', '一个 x')
  })
  await check('L2', '★ Ctrl+3 切到第 3 个对话,不攒;接着打的字只有一个', async () => {
    await S.put('')
    await S.keys('C-3', 400)
    eq(await S.chat(), 3, '第几个对话')
    eq(await S.hint(), '', '底栏')
    await S.put('')
    await S.keys('x')
    eq(await S.input.inputValue(), 'x', '一个 x')
  })
  await S.M.app.close()
}

process.exit(report() ? 0 : 1)
