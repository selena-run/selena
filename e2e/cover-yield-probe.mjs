// 草稿纸、待办、magit 铺满主区时:去开文件、换标签,它先收起(草稿还在);拿文件动手的那些命令,说的
// 不是底下看不见的那个。
//
// 单测按的是「收哪几块」「手上是哪一块」那两张表和各自的执行器。只有真起一次应用才看得见的是:收起来之后
// 露出来的真是要去的那一处、光标没留在看不见的地方,以及盘上那份、剪贴板、废纸篓确实没被碰。
//
// 键一律走 `webContents.sendInputEvent`(CDP 派发的不经过 before-input-event,前缀键收不到)。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/cover-yield-probe.mjs

import { readFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, clickPanelToggle, panelOpen, report, ok, eq, has, sleep, until } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

const NOT_A_FILE = '眼前这一块不是文件'
const TAB = (i) => ({ id: `t${i}`, title: `对话 ${i}`, model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log: [{ id: 1, kind: 'user', text: `第 ${i} 条里问的` }, { id: 2, kind: 'assistant', text: '答了一句。' }] })

async function round(tag, mac) {
  group(`盖着的先让开、底下的不碰(${tag})`)
  const G = gitProject()
  const M = await launchApp({
    macKeys: mac,
    seed: {
      ...defaultSeed(),
      'model-config.json': { ...defaultSeed()['model-config.json'], accountId: 'gateway' },
      'projects.json': G.registry,
      'selena-state.json': { version: 1, tabs: [1, 2, 3].map(TAB), activeTabId: 't1' }
    }
  })
  const { app, page } = M
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  // 自动保存关掉:改了没存的那份要一直没存着,才看得出是谁把它写下去的。
  await page.evaluate(() => localStorage.setItem('selena.editorAutoSave', '0'))
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  const id = (n) => `${tag}${n}`
  const MOD = mac || process.platform === 'darwin' ? 'meta' : 'control'
  const FULL_KEYS = [MOD, 'shift']

  // ── 按键 ────────────────────────────────────────────────────────────────
  const send = (ev) => app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
  const codeOf = (k) => (/^\d$/.test(k) ? `Digit${k}` : /^[a-z]$/.test(k) ? `Key${k.toUpperCase()}` : k)
  async function press(k, modifiers = []) {
    await send({ type: 'keyDown', keyCode: k, code: codeOf(k), modifiers })
    if (k.length === 1 && modifiers.every((m) => m === 'shift')) await send({ type: 'char', keyCode: k, modifiers })
    await send({ type: 'keyUp', keyCode: k, code: codeOf(k), modifiers })
    await sleep(200)
  }
  async function leader(...keys) {
    await press('m', [MOD === 'meta' ? 'alt' : MOD])
    for (const k of keys) await press(k.toLowerCase(), k !== k.toLowerCase() ? ['shift'] : [])
    await sleep(250)
  }
  async function cx(k, modifiers = []) {
    await press('x', ['control'])
    await press(k, modifiers)
    await sleep(250)
  }

  // ── 屏幕上有什么 ────────────────────────────────────────────────────────
  const shown = (sel) => api(page, (s) => !!document.querySelector(s), sel)
  const strip = (sel) =>
    api(page, (s) => {
      const tabs = [...document.querySelectorAll(`${s} .tabbar .tab`)]
      return { n: tabs.length, at: tabs.findIndex((t) => t.classList.contains('is-active')) + 1, titles: tabs.map((t) => t.getAttribute('title') ?? '') }
    }, sel)
  const chats = () => strip('.pane--chat')
  const rights = () => strip('.pane--preview')
  const said = () => api(page, () => document.querySelector('.echobar__note')?.textContent ?? '')
  /** 「代码」那一档开着的是哪个文件。 */
  const codeFile = () => api(page, () => [...document.querySelectorAll('.pane--preview .editor__path')].find((e) => e.getBoundingClientRect().width > 0)?.textContent ?? '')
  /** 光标所在的那一处,此刻真的露在屏幕上吗(没被别的盖着)。 */
  const focusVisible = () =>
    api(page, () => {
      const a = document.activeElement
      if (!a || a === document.body) return true
      const host = a.closest('.editor__monaco, [data-focus-region]') ?? a
      const r = host.getBoundingClientRect()
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return !!top && (host.contains(top) || top.contains(host))
    })
  const disk = (f) => readFileSync(join(G.dir, f), 'utf8')

  // ── 三块盖着的 ──────────────────────────────────────────────────────────
  const COVERS = [
    ['草稿纸', () => leader('b', 's'), '.scratch:not(.is-leaving)'],
    ['待办', () => leader('a', 'j'), '.tasks-stage:not(.is-hidden)'],
    ['magit', () => leader('g', 's'), '[data-focus-region="magit"]']
  ]
  const open = async ([name, go, sel]) => {
    if (!(await shown(sel))) await go()
    await until(() => shown(sel), { label: `${name}打开` })
    await sleep(500)
  }
  const gone = async ([name, , sel], what) => {
    await until(async () => !(await shown(sel)), { label: `${what}:${name}收起`, timeout: 4000 })
    await sleep(300)
    ok(await focusVisible(), `${what}:光标在看得见的地方`)
  }
  const helm = async () => {
    await page.waitForSelector('.helm__input', { timeout: 8000 })
    await sleep(300)
  }
  const pick = async (text) => {
    await page.locator('.helm__input').pressSequentially(text)
    await sleep(500)
  }
  const helmGone = () => page.waitForSelector('.helm', { state: 'detached', timeout: 5000 })
  const input = page.locator('.chat__input[data-active="true"]')
  /** 回到起点:什么都没盖着,第 1 条对话,右侧「代码」,光标在输入框。 */
  const home = async () => {
    for (let i = 0; i < 3 && (await shown('.helm, .minibuf')); i++) await press('Escape')
    for (const [, , sel] of COVERS)
      for (let i = 0; i < 3 && (await shown(sel)); i++) {
        await page.locator(sel).first().click({ position: { x: 5, y: 5 }, force: true }).catch(() => {})
        await press('w', [MOD])
        await sleep(300)
      }
    // 收不起来就快点红,别让一条的毛病拖着后面每条都等满三十秒。
    await page.locator('.pane--preview .tabbar .tab').first().click({ timeout: 3000 })
    await page.locator('.pane--chat .tabbar .tab').first().click({ timeout: 3000 })
    await input.click({ timeout: 3000 })
    await sleep(300)
  }

  // ── 摆场面:三条对话;右侧 = 代码 / 记忆 / 一份单独摊开的文档 ───────────────
  if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
  await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
  await page.click('.ftree__row:has-text("README.md")')
  await page.click('[aria-label="单独摊开成右侧的一个标签页"]')
  await until(async () => (await rights()).titles.some((t) => t.includes('README.md')), { label: '文档标签出来' })
  const DOC = (await rights()).titles.findIndex((t) => t.includes('README.md')) + 1
  await page.locator('.pane--preview .tabbar .tab').first().click()
  await page.click('.ftree__row:has-text("long.ts")')
  await page.waitForSelector('.pane--preview .editor__monaco .view-line', { timeout: 15_000 })
  await sleep(600)

  const DRAFT = '草稿里先记一笔'
  await open(COVERS[0])
  await page.locator('.scratch textarea').first().fill(DRAFT)
  await sleep(700)
  await home()

  await check(id(0), '场面摆好了:三条对话,代码里是 long.ts,没有东西盖着', async () => {
    eq((await chats()).n, 3, '对话数')
    has(await codeFile(), 'long.ts', '开着的文件')
    for (const [name, , sel] of COVERS) ok(!(await shown(sel)), `${name}收着`)
  })

  // ── 草 1:要去别处,盖着的先让开 ─────────────────────────────────────────
  for (const [i, cover] of COVERS.entries()) {
    const [name, , sel] = cover
    const n = (k) => id(`${10 * (i + 1) + k}`)

    await check(n(0), `★ ${name}盖着:⌃X ⌃F 走行只是看一眼,⏎ 选定才收起,露出来的就是那个文件`, async () => {
      await home()
      await open(cover)
      await cx('f', ['control'])
      await helm()
      await pick(`mod-0${i}`)
      await press('n', ['control'])
      await press('p', ['control'])
      ok(await shown(sel), '走行的时候还盖着')
      await press('Enter')
      await helmGone()
      await gone(cover, '⌃X ⌃F')
      await until(async () => (await codeFile()).includes(`mod-0${i}`), { label: '那个文件开着', timeout: 4000 })
      eq((await chats()).at, 1, '对话没动')
    })

    // ⌃X 在 magit 里归它自己(⌃X b、⌃X → 翻的是它的页),从那儿换对话走 ⌥M b b。
    const own = name === 'magit'
    const buffers = () => (own ? leader('b', 'b') : cx('b'))
    await check(n(1), `★ ${name}盖着:${own ? '⌥M b b' : '⌃X b'} 走行、按 Esc 都不收;⏎ 选定一条对话才收,光标进输入框`, async () => {
      await home()
      await open(cover)
      await buffers()
      await helm()
      await press('n', ['control'])
      await press('n', ['control'])
      await press('Escape')
      await helmGone()
      await sleep(300)
      ok(await shown(sel), '没选就退出来,还盖着')
      eq((await chats()).at, 1, '对话没动')
      await buffers()
      await helm()
      await pick('对话 2')
      await press('Enter')
      await helmGone()
      await gone(cover, '选定对话')
      eq((await chats()).at, 2, '换到第 2 个对话')
      ok(await api(page, () => document.activeElement?.matches('.chat__input[data-active="true"]')), '光标在这条对话的输入框里')
    })

    await check(n(2), `★ ${name}盖着:⌥M b b 选一个文件,收起、露出它`, async () => {
      await home()
      await open(cover)
      await leader('b', 'b')
      await helm()
      await pick(`mod-1${i}`)
      await press('Enter')
      await helmGone()
      await gone(cover, '⌥M b b')
      await until(async () => (await codeFile()).includes(`mod-1${i}`), { label: '那个文件开着', timeout: 4000 })
    })

    await check(n(3), own ? `★ ${name}里 ⌃X b / ⌃X → / ⌃X ← 是它自己的:不收起,底下的对话不动` : `★ ${name}盖着:⌃X → / ⌃X ← 换对话,收起`, async () => {
      await home()
      await open(cover)
      if (own) {
        for (const k of ['b', 'Right', 'Left']) {
          await cx(k)
          ok(await shown(sel), `⌃X ${k}:还盖着`)
          eq((await chats()).at, 1, `⌃X ${k}:对话没动`)
        }
        return
      }
      await cx('Right')
      await gone(cover, '⌃X →')
      eq((await chats()).at, 2, '下一个对话')
      await open(cover)
      await cx('Left')
      await gone(cover, '⌃X ←')
      eq((await chats()).at, 1, '上一个对话')
    })

    await check(n(4), `★ ${name}盖着:⌥M v ${DOC} 换右侧标签,收起`, async () => {
      await home()
      await open(cover)
      await leader('v', String(DOC))
      await gone(cover, '⌥M v')
      eq((await rights()).at, DOC, '右侧换过去了')
      eq((await chats()).at, 1, '对话没动')
    })
  }

  await check(id(40), '★ 草稿还在:收起过好几回,字一个没少', async () => {
    await home()
    await open(COVERS[0])
    eq(await page.locator('.scratch textarea').first().inputValue(), DRAFT, '草稿内容')
  })

  await check(id(41), '★ 半屏的草稿纸不收:⌃X → 换了对话,纸还在旁边', async () => {
    await home()
    await open(COVERS[0])
    await page.locator('.scratch textarea').first().click()
    await press('f', FULL_KEYS)
    await until(() => shown('.scratch.is-left, .scratch.is-right'), { label: '变成半屏' })
    await cx('Right')
    eq((await chats()).at, 2, '换到第 2 个对话')
    await sleep(400)
    ok(await shown('.scratch.is-left, .scratch.is-right'), '纸还在')
    // 光标就在纸上时,「手上这个」是纸,不是旁边那个文件。
    await page.locator('.scratch textarea').first().click()
    await leader('f', 'y', 'y')
    eq(await said(), NOT_A_FILE, '光标在纸上')
    await page.locator('.pane--preview .tabbar .tab').first().click()
    await page.locator('.pane--preview .editor__monaco .view-line').first().click()
    await leader('f', 'y', 'y')
    has(await said(), '已复制', '光标在旁边的代码里')
    await page.locator('.scratch textarea').first().click()
    for (let i = 0; i < 3 && !(await shown('.scratch__box.is-full')); i++) await press('f', FULL_KEYS)
    ok(await shown('.scratch__box.is-full'), '收拾:变回铺满')
  })

  // ── 草 2:底下那个文件不碰 ────────────────────────────────────────────────
  // 会动到盘外的那三样换成记账,真按到了也只记一笔。
  await app.evaluate(({ shell }) => {
    globalThis.__touched = []
    for (const k of ['openPath', 'showItemInFolder', 'trashItem']) shell[k] = async (p) => (globalThis.__touched.push(`${k} ${p}`), '')
  })
  const clip = (text) => app.evaluate(({ clipboard }, t) => (t === null ? clipboard.readText() : clipboard.writeText(t)), text)

  for (const [i, cover] of COVERS.entries()) {
    const [name] = cover
    const n = (k) => id(`${10 * (i + 5) + k}`)

    await check(n(0), `★ ${name}盖着:复制路径、改名、删除、复制一份、用别的程序打开、访达 —— 都说不是文件,什么都没动`, async () => {
      await home()
      await open(cover)
      await clip('原来的')
      const wrong = []
      for (const keys of ['f y y', 'f y c', 'f y d', 'f R', 'f d', 'f o', 'f c', 'b f']) {
        await leader(...keys.split(' '))
        const note = await said()
        const asked = await shown('.helm, .minibuf')
        if (asked) await press('Escape')
        if (note !== NOT_A_FILE || asked) wrong.push(`⌥M ${keys}:${asked ? '开了一问' : `「${note}」`}`)
      }
      eq(wrong.join(';'), '', '说得不对的')
      eq(await clip(null), '原来的', '剪贴板')
      eq(JSON.stringify(await app.evaluate(() => globalThis.__touched)), '[]', '盘外的动作')
      ok(await shown(cover[2]), `${name}还开着`)
    })

    await check(n(1), `★ ${name}盖着:⌥M f s / ⌃X ⌃S 不存底下那个改到一半的文件`, async () => {
      await home()
      await page.click('.ftree__row:has-text("long.ts")')
      await until(async () => (await codeFile()).includes('long.ts'), { label: 'long.ts 开着' })
      await sleep(500)
      const mark = `没存的${tag}${i}`
      await page.locator('.pane--preview .editor__monaco .view-line').first().click()
      await page.keyboard.type(mark)
      await sleep(300)
      ok(!disk('long.ts').includes(mark), '前置:没有自己存下去')
      await open(cover)
      if (i === 0) await page.locator('.scratch textarea').first().fill('要存成文件的')
      await sleep(400)
      await leader('f', 's')
      await sleep(400)
      if (i === 0) {
        has(await said(), '存好了', '存的是草稿')
        eq(await page.locator('.scratch textarea').first().inputValue(), '', '草稿纸空了')
      } else {
        eq(await said(), i === 1 ? '待办改了就存,不用按' : `${NOT_A_FILE},没东西可存`, '⌥M f s')
        await press('g', ['control'])
        await open(cover)
        await cx('s', ['control'])
        await sleep(300)
        eq(await said(), i === 1 ? '待办改了就存,不用按' : `${NOT_A_FILE},没东西可存`, '⌃X ⌃S')
      }
      ok(!disk('long.ts').includes(mark), '底下那个没被存')
      // 收起来再按同一串,存的就是它 —— 上面那句才不是白量的。
      await home()
      await leader('f', 's')
      await until(() => disk('long.ts').includes(mark), { label: '没盖着时照样存', timeout: 4000 })
    })
  }

  await check(id(90), '全程零页面错误', async () => {
    eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
  })
  await app.close()
}

const only = process.env.COVER_YIELD_ROUND
if (only !== 'pc') await round('M', true)
// 在 mac 上不灌键位拿到的还是 mac 那套,跑第二遍没有意义。
if (process.platform !== 'darwin' && only !== 'mac') await round('P', false)
report()
