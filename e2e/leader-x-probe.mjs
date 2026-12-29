// ⌥M x 里和改字无关的那几条:链接(o y O Y m A)、跑手上这个文件(x x)、查词(w d)、单独改一个
// 字符串(x e)—— 端到端。
//
// 单测按的是各自的函数,版面是假的;只有真起一次应用才看得见的是这几件:
//   ① 标签真的贴在链接的字上:对话里的链接、输入框里的网址(textarea 没有逐字的盒子)、Monaco 画出来的
//      那一行、xterm 的格子,四处量位置的办法各不相同;
//   ② 「打开」走到了 shell.openExternal —— 和鼠标点它同一个出口;
//   ③ x x 真的先把没存的字存了,再在文件自己的目录里把它跑起来(目录名、文件名都带空格和引号);
//   ④ x e 放回真的 Monaco,接着 ⌘S 存下去、x x 跑起来的都是放回之后的样子;
//   ⑤ 待办备注(Lexical)里的链接和光标:点一下是放光标,打开得另走一条;
//   ⑥ 键从助理那一页按过来,主窗口里剩着的光标不算数 —— 层是主进程报的,只有真跑才串得起来。
//
// ⚠️ 前缀键走 `webContents.sendInputEvent`(CDP 派发的不经过 before-input-event);
//    打字走 page.keyboard。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/leader-x-probe.mjs

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, clickPanelToggle, openDrawer, panelOpen, pushAgentEvent, report, ok, eq, has, sleep, until, DOC_END, DOC_TOP } from './harness.mjs'
import { defaultSeed, gitProject, tasks } from './seeds.mjs'

group('⌥M x:链接、跑文件、查词、单独改字符串')

const G = gitProject()
const DIR = "it's a dir"
mkdirSync(join(G.dir, DIR))
writeFileSync(join(G.dir, 'aa-links.ts'), '// see https://nodejs.org/api\nconst a = 1\nconst b = "https://go.dev/doc"\n')
writeFileSync(join(G.dir, 'ab-str.ts'), 'const s = "say \\"hi\\"\\n"\n')
writeFileSync(join(G.dir, 'ac-odd.bin2'), 'whatever\n')
writeFileSync(join(G.dir, 'ad-say.sh'), 'echo "old" > said.txt\n')
writeFileSync(join(G.dir, DIR, "say 'hi'.sh"), 'pwd > ran.txt\n')

const A = 'https://www.gnu.org/software/emacs/'
const B = 'https://www.spacemacs.org/doc/'
const C = 'https://orgmode.org/manual/'
const board = tasks()
board.tasks.push({ ...board.tasks[1], id: 't-links', title: 't-links', notes: `看 [手册](${A}) 和 [文档](${B})\n\nserendipity` })

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'tasks.json': board,
    // 家目录里一份 zsh 配置都没有的话,zsh 可能先弹新用户向导,把字吃掉。
    '.zshrc': '',
    'projects.json': G.registry,
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log: [] }],
      activeTabId: 't1'
    }
  }
})
const { page, app } = M
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await app.evaluate(({ shell }) => {
  globalThis.__ext = []
  shell.openExternal = (u) => (globalThis.__ext.push(u), Promise.resolve())
})

const send = (ev) => app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(160)
}
/** ⌥M x 之后那一串。大写 = 带 ⇧。 */
async function x(...keys) {
  await press('m', 'KeyM', ['alt'])
  await afterX(keys)
}
async function afterX(keys) {
  for (const k of ['x', ...keys]) await press(k.toLowerCase(), `Key${k.toUpperCase()}`, k !== k.toLowerCase() ? ['shift'] : [])
  await sleep(200)
}
const typeLabel = async (label) => {
  for (const ch of label) await press(ch, `Key${ch.toUpperCase()}`)
  await sleep(150)
}
/** 这一下之后交给系统浏览器的那些。 */
async function opened(n) {
  const list = () => app.evaluate(() => globalThis.__ext)
  await until(async () => (await list()).length >= n, { label: `打开 ${n} 个`, timeout: 6000 }).catch(() => {})
  const got = await list()
  await app.evaluate(() => void (globalThis.__ext = []))
  return got
}
const echo = () => api(page, () => document.querySelector('.echobar__note')?.textContent ?? '')
/** 每枚标签:字、底下压着的那个链接(没有就是那一处的元素)、在哪块里。 */
const tags = () =>
  api(page, () =>
    [...document.querySelectorAll('.avy__tag')].map((t) => {
      const r = t.getBoundingClientRect()
      const under = document.elementFromPoint(r.left + 2, r.top + r.height / 2)
      return {
        label: t.textContent.trim(),
        link: under?.closest('a[href]')?.getAttribute('href') ?? null,
        in: under?.closest('.monaco-editor') ? 'code' : under?.closest('.xterm') ? 'term' : under?.closest('.chat__input') ? 'input' : under?.closest('.chat__row, .chat__log') ? 'chat' : 'other',
        x: r.left,
        y: r.top
      }
    })
  )
const tagged = async (n = 1) => {
  await until(async () => (await tags()).length >= n, { label: `至少 ${n} 枚标签`, timeout: 5000 }).catch(() => {})
  return tags()
}
const esc = async () => (await press('Escape', 'Escape'), sleep(200))
const input = page.locator('.chat__input[data-active="true"]')
const docPath = () => page.locator('.editor__monaco').first().getAttribute('data-doc-path')
async function openFile(name, dir) {
  const row = () => page.locator(`.ftree__row[data-rel="${dir ? `${dir}/` : ''}${name}"]`)
  if (dir && !(await row().count())) await page.click(`.ftree__row--dir:has-text("${dir}")`)
  await row().click()
  await until(async () => (await docPath().catch(() => ''))?.endsWith(name), { label: `打开 ${name}` })
  await sleep(700)
  await page.locator('.editor__monaco .view-line').first().click()
  await page.keyboard.press(DOC_TOP)
}
const right = async (n) => {
  for (let i = 0; i < n; i++) await page.keyboard.press('ArrowRight')
}

await pushAgentEvent(app, { kind: 'assistant-text', runId: 't1', text: `先看 [手册](${A}),再看 ${B} 。反引号里的 \`${C}\` 也算。` })
await page.waitForSelector(`.chat__row a[href="${C}"]`, { timeout: 8000 })
await clickPanelToggle(page, '展开预览') // 文件树、代码、终端都在那一块
await page.waitForSelector('.ftree__row', { timeout: 8000 })
await input.click()

await check('X1', '★ x O:对话里三个链接各贴一枚,标签正压在链接上,按下去走系统浏览器', async () => {
  await x('O')
  const t = await tagged(3)
  eq(t.map((v) => v.link).join(' '), [A, B, C].join(' '), '每枚标签底下的链接(从上到下、从左到右)')
  await typeLabel(t[1].label)
  eq((await opened(1)).join(' '), B, '打开的')
  eq((await tags()).length, 0, '挑中之后标签收了')
})

await check('X2', '★ x Y 复制地址;Esc 什么都不做', async () => {
  await x('Y')
  const t = await tagged(3)
  await typeLabel(t[2].label)
  await until(async () => (await echo()).includes(C), { label: '底栏说复制了' })
  eq(await app.evaluate(({ clipboard }) => clipboard.readText()), C, '剪贴板')
  await x('Y')
  await tagged(3)
  await esc()
  eq((await tags()).length, 0, 'Esc 之后')
  eq((await opened(1)).length, 0, '没打开东西')
})

await check('X3', '★ x m 连着挑两个,回车一起打开,顺序照挑的', async () => {
  await x('m')
  const t = await tagged(3)
  await typeLabel(t[2].label)
  await typeLabel(t[0].label)
  eq(await page.locator('.avy__tag--on').count(), 2, '挑上的两枚看得出来')
  await press('Return', 'Enter')
  eq((await opened(2)).join(' '), [C, A].join(' '), '打开的')
})

await check('X4', 'x A 不多于五个就直接全开;多于五个先问一句,不答应就一个都不开', async () => {
  await x('A')
  eq((await opened(3)).join(' '), [A, B, C].join(' '), '三个全开')
  await input.fill('https://a1.dev https://a2.dev https://a3.dev https://a4.dev')
  await x('A')
  await page.waitForSelector('.helm', { timeout: 5000 })
  await esc()
  eq((await opened(1)).length, 0, '没答应')
  await input.click()
  await x('A')
  await page.waitForSelector('.helm', { timeout: 5000 })
  await sleep(200)
  await press('Return', 'Enter')
  eq((await opened(7)).length, 7, '答应了全开')
})

await check('X5', '★ 输入框里:x o 打开光标压着的那个,x y 复制它;x O 的标签落在字上', async () => {
  await input.fill('看 https://a1.dev/x 和 https://a2.dev/y')
  await page.keyboard.press('End')
  await x('o')
  eq((await opened(1)).join(' '), 'https://a2.dev/y', 'x o')
  await x('y')
  await until(async () => (await echo()).includes('a2.dev/y'), { label: '说复制了' })
  await x('O')
  const mine = (await tagged(5)).filter((t) => t.in === 'input')
  eq(mine.length, 2, '输入框里两枚')
  ok(mine[1].x - mine[0].x > 60 && Math.abs(mine[1].y - mine[0].y) < 4, `两枚该在同一行、隔开一个网址的宽度(${JSON.stringify(mine)})`)
  await typeLabel(mine[0].label)
  eq((await opened(1)).join(' '), 'https://a1.dev/x', '按标签打开的')
  await input.fill('')
  await x('o')
  has(await echo(), '光标处没有链接', '没有就说')
})

await check('X6', '★ 代码里的网址:标签压在那几个字上;光标停在上面 x o 打开', async () => {
  await openFile('aa-links.ts')
  await x('O')
  const mine = (await tagged(5)).filter((t) => t.in === 'code')
  eq(mine.length, 2, '代码里两枚')
  // 用 Monaco 自己画的字来量:网址头一个字的左边。
  const want = await api(page, () =>
    [...document.querySelectorAll('.editor__monaco .view-line')].flatMap((l) => {
      const walk = document.createTreeWalker(l, NodeFilter.SHOW_TEXT)
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const i = n.data.indexOf('https://')
        if (i < 0) continue
        const r = document.createRange()
        r.setStart(n, i)
        r.setEnd(n, i + 1)
        const b = r.getBoundingClientRect()
        return [{ x: b.left, y: b.top }]
      }
      return []
    }).sort((a, b) => a.y - b.y)
  )
  eq(want.length, 2, '前提:屏幕上找得到那两个网址')
  mine.forEach((t, i) => ok(Math.abs(t.x - want[i].x) < 3 && Math.abs(t.y - want[i].y) < 6, `第 ${i + 1} 枚偏了:${JSON.stringify(t)} 该在 ${JSON.stringify(want[i])}`))
  await typeLabel(mine[1].label)
  eq((await opened(1)).join(' '), 'https://go.dev/doc', '打开的(不带引号)')
  await right(12)
  await x('o')
  eq((await opened(1)).join(' '), 'https://nodejs.org/api', 'x o')
})

await check('X7', 'x w d:mac 上交给系统词典,别处说没有', async () => {
  await page.keyboard.press(DOC_TOP)
  await right(4) // see
  await x('w', 'd')
  const dict = await opened(process.platform === 'darwin' ? 1 : 0)
  if (process.platform === 'darwin') eq(dict.join(' '), 'dict://see', '交给系统的地址')
  else {
    eq(dict.length, 0, '没往外递')
    has(await echo(), '只有 Mac 上能查', '底栏')
  }
})

await check('X8', '★ x e:摊开、改、放回去、接着存,落盘的是转义好的', async () => {
  await openFile('ab-str.ts')
  await right(14)
  await x('e')
  const box = page.locator('.stred__text')
  await box.waitFor({ timeout: 5000 })
  eq(await box.inputValue(), 'say "hi"\n', '去掉转义的样子')
  ok(await box.evaluate((el) => el === document.activeElement), '光标在框里')
  await box.fill('she said "你好"\n\tC:\\x')
  const title = page.locator('.tabbar__tab').count()
  await press('w', 'KeyW', ['meta'])
  ok(await box.isVisible(), '⌘W 关不掉它底下那份')
  has(await echo(), '字符串还没改完', '底栏')
  eq(await page.locator('.tabbar__tab').count(), await title, '标签没少')
  await press('s', 'KeyS', ['meta'])
  await until(async () => !(await box.count()), { label: '⌘S 放回去,框收了' })
  // 光看盘上不够:自动保存 800ms 后也会存。这一记自己存没存,看它说的是哪句。
  await until(async () => (await echo()).startsWith('已保存'), { label: '⌘S 这一记就存了' })
  await until(() => readFileSync(join(G.dir, 'ab-str.ts'), 'utf8').includes('she'), { label: '存下去了' })
  eq(readFileSync(join(G.dir, 'ab-str.ts'), 'utf8'), 'const s = "she said \\"你好\\"\\n\\tC:\\\\x"\n', '盘上的')
  ok(await api(page, () => !!document.activeElement?.closest('.editor__monaco')), '焦点回到代码里')
})

await check('X9', '★ x e 之后一记撤销整段还原;改了又不要,字在剪切历史里', async () => {
  await press('/', 'Slash', ['control'])
  await sleep(300)
  await x('e')
  const box = page.locator('.stred__text')
  await box.waitFor({ timeout: 5000 })
  eq(await box.inputValue(), 'say "hi"\n', '撤销之后又是原来那句')
  await box.fill('改了半天')
  await esc()
  await until(async () => !(await box.count()), { label: 'Esc 收了' })
  has(await echo(), '⌃Y', '底栏说字在哪儿')
  await right(1)
  await page.keyboard.press(DOC_TOP)
  await x('e')
  await sleep(300)
  has(await echo(), '光标处没有字符串', '没有就说')
})

await check('X10', '★ x x:没存的字先存,在文件自己的目录里跑,名字带空格引号也不怕', async () => {
  await openFile("say 'hi'.sh", DIR)
  await page.keyboard.type('echo "https://example.dev/from-term"\n')
  await x('x')
  const out = join(G.dir, DIR, 'ran.txt')
  await until(() => existsSync(out) && readFileSync(out, 'utf8').trim(), { label: '跑起来了', timeout: 20_000 })
  ok(readFileSync(out, 'utf8').trim().endsWith(`/${DIR}`), `跑在它自己的目录里(实际 ${readFileSync(out, 'utf8')})`)
  has(readFileSync(join(G.dir, DIR, "say 'hi'.sh"), 'utf8'), 'from-term', '先存了盘')
  rmSync(out)
  await press('m', 'KeyM', ['alt'])
  await press('c', 'KeyC')
  await press('r', 'KeyR')
  await until(() => existsSync(out), { label: '⌥M c r 又跑了一遍', timeout: 20_000 })
})

await check('X11', '★ 终端里的网址也贴标签,贴在那一格上', async () => {
  const lines = () => api(page, () => [...document.querySelectorAll('.xterm-rows > div')].map((l) => l.textContent))
  await until(async () => (await lines()).some((l) => l.includes('from-term')), { label: '终端里出现那行', timeout: 10_000 }).catch(() => {})
  await sleep(500)
  await x('O')
  const mine = (await tagged(1)).filter((t) => t.in === 'term')
  ok(mine.length >= 1, `终端里该有标签(实际 ${JSON.stringify(await tags())})`)
  await typeLabel(mine.at(-1).label)
  eq((await opened(1)).join(' '), 'https://example.dev/from-term', '打开的')
})

await check('X12', '认不出拿什么跑的明说', async () => {
  await openFile('ac-odd.bin2')
  await x('x')
  await until(async () => (await echo()).includes('不知道 .bin2 文件拿什么跑'), { label: '底栏说清楚', timeout: 5000 })
})

const said = join(G.dir, 'said.txt')
await check('X13', '★ 字符串改到一半按 x x:先放回去、存下去,跑的是改过的', async () => {
  await openFile('ad-say.sh')
  await right(7)
  await x('e')
  const box = page.locator('.stred__text')
  await box.waitFor({ timeout: 5000 })
  await box.fill('new')
  await x('x')
  await until(() => existsSync(said) && readFileSync(said, 'utf8').trim(), { label: '跑起来了', timeout: 20_000 })
  eq(readFileSync(said, 'utf8').trim(), 'new', '跑出来的')
  eq(await box.count(), 0, '框收了')
})

await check('X14', '★ Git 状态页盖着的时候 x x 不去跑底下那份', async () => {
  rmSync(said)
  await press('m', 'KeyM', ['alt'])
  await press('g', 'KeyG')
  await press('s', 'KeyS')
  await page.waitForSelector('.magit-overlay__panel', { timeout: 8000 })
  await sleep(500)
  await x('x')
  has(await echo(), '眼前这一块不是文件', '底栏')
  await sleep(1500)
  ok(!existsSync(said), '没跑')
  await press('q', 'KeyQ')
  await until(async () => !(await page.locator('.magit-overlay__panel').count()), { label: 'q 收了' })
})

await check('X15', '★ 在助理里按 x o / x e:说够不着,主窗口输入框里那个光标处的一个都不动', async () => {
  await input.fill('"https://a1.dev/x"')
  await page.keyboard.press('ArrowLeft')
  await openDrawer(app, page)
  await sleep(600)
  // 前缀一亮焦点就回主窗口,所以只有头一记是从助理那一页送来的。
  const fromButler = async (...keys) => {
    await app.evaluate(({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].contentView.children.filter((c) => c.webContents).at(-1).webContents
      for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
    })
    await sleep(300)
    await afterX(keys)
  }
  await fromButler('o')
  has(await echo(), '助理面板里头的链接够不着', 'x o')
  eq((await opened(1)).length, 0, '没打开输入框里那个')
  await fromButler('e')
  has(await echo(), '助理面板里头的字改不了', 'x e')
  eq(await page.locator('.stred__text').count(), 0, '没弹出框')
})

await check('X16', '★ 待办备注里:链接照样贴标签、打得开;光标处的链接和词都认', async () => {
  await esc()
  // 窗口矮,终端开着的话备注全压在它底下。得赶在待办页之前收:那一页盖得住「布局」的单子。
  if (await panelOpen(page, 'terminal')) await clickPanelToggle(page, '底部终端')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', { kind: 'tasks', taskId: 't-links' }))
  const note = page.locator('.tv-note .tv-mdx-body[contenteditable="true"]')
  await note.locator('a').first().waitFor({ timeout: 15_000 })
  await note.click()
  await page.keyboard.press(DOC_TOP)
  await right(3)
  await opened(0)
  await x('o')
  eq((await opened(1)).join(' '), A, 'x o 打开的')
  await x('O')
  const t = (await tagged(2)).filter((v) => v.link)
  eq(t.map((v) => v.link).join(' '), [A, B].join(' '), '每枚标签底下的链接')
  await typeLabel(t[1].label)
  eq((await opened(1)).join(' '), B, 'x O 打开的')
  await page.keyboard.press(DOC_END)
  await x('w', 'd')
  has(await echo(), process.platform === 'darwin' ? '在系统词典里查「serendipity」' : '只有 Mac 上能查', 'x w d')
  has(await note.innerText(), 'serendipity', '备注里没被打进字')
})

await app.close()
process.exit(report() ? 0 : 1)
