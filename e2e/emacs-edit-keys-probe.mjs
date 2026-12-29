// 断行、照字面插、对调、接上一次剪切、⌥R 到眼前第几行、⌃⌥R、⌥M u / ⌥M ; —— 一记键从主进程走到底。
//
// 改成什么样、光标落哪儿,由 emacs-oracle-probe.mjs 和真 Emacs 逐条对过,那边不起整个应用。这儿看的是只有
// 真应用里才有的三件:
//   ① 主进程和页面怎么交接键盘:⌃Q 等着的时候 ⌃X、Tab、⏎ 都得原样到页面里来,插完马上还回去;
//      ⌥M u 收了前缀键的面板,数字接着打,到下一条命令手里还在;
//   ② 真的排版:⌥R 数的是眼前那几行,软折的也算,而且画面一格都不动;
//   ③ 浏览器和 Monaco 自己也认这几记里的一部分,别做两遍。
//
// ⚠️ 键全走 `webContents.sendInputEvent`(CDP 派发的不经过 before-input-event)。会打出字的那几记还要补一个
//    char 事件,不然分不出「我们插了一个」和「浏览器又插了一个」。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/emacs-edit-keys-probe.mjs

import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, clickPanelToggle, report, ok, eq, has, sleep, until, DOC_TOP } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

group('断行 · 照字面插 · 对调 · 屏内第几行 · ⌥M u')

const G = gitProject()
writeFileSync(join(G.dir, 'words.txt'), 'alpha\nbeta\n')
writeFileSync(join(G.dir, 'code.ts'), 'const a = 1\nconst b = 2\n')
writeFileSync(join(G.dir, 'tall.txt'), Array.from({ length: 300 }, (_, i) => `row ${i + 1}`).join('\n') + '\n')

const log = []
for (let n = 1; n <= 40; n++) log.push({ id: n, kind: n % 8 === 1 ? 'user' : 'assistant', text: `第 ${n} 条。` + '这一条长到会折成好几行。'.repeat(14) })

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log }],
      activeTabId: 't1'
    }
  }
})
const { page } = M
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const send = (ev) => M.app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
const CODES = { ';': 'Semicolon', '/': 'Slash', '-': 'Minus' }
/** 一记键。`char`:这一记平常会打出这个字。 */
async function press(k, modifiers = [], char = '') {
  const code = CODES[k] ?? (/^\d$/.test(k) ? `Digit${k}` : k.length === 1 ? `Key${k.toUpperCase()}` : k)
  await send({ type: 'keyDown', keyCode: k, code, modifiers })
  if (char) await send({ type: 'char', keyCode: char, modifiers })
  await send({ type: 'keyUp', keyCode: k, code, modifiers })
  await sleep(120)
}
const ctrl = (k) => press(k, ['control'])
const alt = (k) => press(k, ['alt'])
const both = (k) => press(k, ['control', 'alt'])
const bare = (k) => press(k, [], k === 'Enter' ? '\r' : k.length === 1 ? k : '')
const digits = async (s) => {
  for (const d of s) await bare(d)
}
/** ⌥M 后面跟这几个键。 */
async function leader(...keys) {
  await alt('m')
  for (const k of keys) await bare(k)
  await sleep(150)
}

const input = page.locator('.chat__input[data-active="true"]')
const fill = async (text, at = 0, end = at) => {
  await input.click()
  await input.fill(text)
  await input.evaluate((el, [a, b]) => el.setSelectionRange(a, b), [at, end])
}
/** 正文,光标那儿画一竖。 */
const shown = () => input.evaluate((el) => `${el.value.slice(0, el.selectionStart)}|${el.value.slice(el.selectionStart)}`)
const echo = () => api(page, () => document.querySelector('.echobar')?.textContent ?? '')
const argHint = () => api(page, () => document.querySelector('.macrobar__arg')?.textContent ?? '')
async function onEcho(part) {
  for (let i = 0; i < 20 && !(await echo()).includes(part); i++) await sleep(100)
  has(await echo(), part, '底栏')
}
const line = async () => Number(await page.locator('.line-numbers.active-line-number').first().textContent({ timeout: 2000 }))
const docPath = () => page.locator('.editor__monaco').first().getAttribute('data-doc-path')
const code = () =>
  api(page, () =>
    [...document.querySelectorAll('.editor__monaco .view-line')]
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      .map((l) => l.textContent.replaceAll('\u00a0', ' '))
      .join('\n')
  )
async function openFile(name) {
  await page.click(`.ftree__row:has-text("${name}")`)
  await until(async () => (await docPath().catch(() => ''))?.endsWith(name), { label: `打开 ${name}` })
  await sleep(700)
  await page.locator('.editor__monaco .view-line').first().click()
  await page.keyboard.press(DOC_TOP)
  await sleep(100)
}
const onDisk = (name) => readFileSync(join(G.dir, name), 'utf8')
/** ⌃X ⌃S,等它真写到盘上。 */
async function save(name, want) {
  await ctrl('x')
  await ctrl('s')
  await until(() => onDisk(name) === want, { timeout: 4000, label: `${name} 存成 ${JSON.stringify(want)}(现在是 ${JSON.stringify(onDisk(name))})` })
}

await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })

// ── ⌥M u / ⌥M ; ─────────────────────────────────────────────────────────────

await check('X1', '★ 编辑器里 ⌥M u 和 ⌃U 一样:打数字、连着乘四、两种混着按', async () => {
  await openFile('tall.txt')
  const from = async (...keys) => {
    await page.keyboard.press(DOC_TOP)
    for (const k of keys) await k()
    await ctrl('n')
    return line()
  }
  const u = () => ctrl('u')
  const mu = () => leader('u')
  eq(await from(u, () => digits('5')), 6, '⌃U 5 ⌃N(对照组)')
  eq(await from(mu, () => digits('5')), 6, '⌥M u 5 ⌃N')
  eq(await from(mu), 5, '⌥M u ⌃N')
  eq(await from(mu, mu), 17, '⌥M u ⌥M u ⌃N')
  eq(await from(u, mu), 17, '⌃U ⌥M u ⌃N')
  eq(await from(mu, u), 17, '⌥M u ⌃U ⌃N')
  eq(await from(mu, () => digits('12')), 13, '⌥M u 1 2 ⌃N')
  ok((await code()).startsWith('row 1\n'), '数字没漏进正文')
})

await check('X2', '★ 输入框里 ⌥M u 3 再打一个字 = 三个;⌥M u 之后跟前缀键里的命令,数字也带得过去', async () => {
  await fill('')
  await leader('u')
  await digits('3')
  has(await argHint(), '3', '底栏说着打到几了')
  await bare('x')
  eq(await shown(), 'xxx|', '⌥M u 3 x')
  await fill('a b c d')
  await leader('u')
  await digits('2')
  await leader('x', 't', 'w') // 对调词,往前带两个
  eq(await shown(), 'b c a| d', '⌥M u 2 ⌥M x t w')
})

await check('X3', '⌥M ; 注释这一行,再按一次放开', async () => {
  await openFile('code.ts')
  await leader(';')
  has(await code(), '// const a = 1', '注释上了')
  await page.keyboard.press(DOC_TOP)
  await leader(';')
  ok((await code()).startsWith('const a = 1'), `放开了(实际 ${await code()})`)
})

// ── ⌃Q ──────────────────────────────────────────────────────────────────────

await check('X4', '★ 输入框里 ⌃Q:Tab 是制表符、⏎ 是换行不是发送、字只插一份,焦点都不走', async () => {
  await fill('ab', 1)
  await ctrl('q')
  await onEcho('照字面插入')
  await bare('Tab')
  eq(await shown(), 'a\t|b', '⌃Q Tab')
  await ctrl('q')
  await bare('Enter')
  eq(await shown(), 'a\t\n|b', '⌃Q ⏎')
  await ctrl('q')
  await bare('x')
  eq(await shown(), 'a\t\nx|b', '⌃Q x')
  await bare('y')
  eq(await shown(), 'a\t\nxy|b', '后面照常打字')
  ok(await input.evaluate((el) => el === document.activeElement), '焦点还在输入框')
  // 等着的时候 ⌃X 是一个字符,不是前缀键;这种框里看不见它,说一声不插。
  await ctrl('q')
  await ctrl('x')
  await onEcho('没有插')
  eq(await shown(), 'a\t\nxy|b', '⌃Q ⌃X')
  ok(!(await api(page, () => document.querySelector('.whichkey__row, .whichkey__cap'))), '没有进前缀键')
})

await check('X5', '★ ⌃Q 打编码:回车只是打完了,不发送;打完直接接着按前缀键也行;⌃X z 再来一次', async () => {
  await fill('')
  await ctrl('q')
  await digits('101')
  await onEcho('「A」')
  await bare('Enter')
  eq(await shown(), 'A|', '⌃Q 1 0 1 ⏎')
  await ctrl('x')
  await bare('z')
  await onEcho('照字面插入')
  await bare('q')
  eq(await shown(), 'Aq|', '⌃X z 又等一记')
  await ctrl('q')
  await digits('102')
  await leader('u')
  await digits('4')
  await bare('.')
  eq(await shown(), 'AqB....|', '⌃Q 1 0 2 之后接 ⌥M u 4 .')
})

await check('X6', '★ 点一下鼠标就不等了,键马上还回来', async () => {
  await fill('ab', 2)
  await ctrl('q')
  await onEcho('照字面插入')
  await input.click()
  await onEcho('不插了')
  await input.evaluate((el) => el.setSelectionRange(2, 2))
  await alt('b')
  eq(await shown(), '|ab', '⌥B 照常按词走')
})

await check('X15', '★ 从 M-x 叫 ⌃Q 也等得住:面板收起、焦点还回输入框之后,Tab 照字面插', async () => {
  await fill('ab', 1)
  await leader('Space')
  await page.waitForSelector('.helm', { timeout: 5000 })
  await page.keyboard.type('quoted-insert')
  await until(async () => (await page.locator('.helm__row .helm__main').first().textContent()) === 'quoted-insert', { label: '搜到 quoted-insert' })
  await page.keyboard.press('Enter')
  await onEcho('照字面插入')
  await sleep(300)
  await bare('Tab')
  eq(await shown(), 'a\t|b', 'M-x quoted-insert ⏎ Tab')
})

await check('X7', '★ 编辑器里控制字符插得进去、存得到盘上,紧接着的 ⌃X ⌃S 照常', async () => {
  await openFile('words.txt')
  await ctrl('q')
  await ctrl('x')
  await ctrl('q')
  await bare('Escape')
  await ctrl('q')
  await bare('Tab')
  await save('words.txt', '\x18\x1b\talpha\nbeta\n')
  await ctrl('/')
  await ctrl('/')
  await ctrl('/')
  await save('words.txt', 'alpha\nbeta\n')
})

// ── ⌃O、对调、接上一次剪切 ──────────────────────────────────────────────────

await check('X8', '★ ⌃O 断开一行,光标不动,只断一行;⌃U 3 断三行', async () => {
  await fill('one two', 3)
  await ctrl('o')
  eq(await shown(), 'one|\n two', '输入框')
  await ctrl('u')
  await digits('3')
  await ctrl('o')
  eq(await shown(), 'one|\n\n\n\n two', '输入框 ⌃U 3')
  await ctrl('/')
  eq((await shown()).replace('|', ''), 'one\n two', '一次撤销退一步')
  await openFile('words.txt')
  await ctrl('o')
  await save('words.txt', '\nalpha\nbeta\n')
  eq(await line(), 1, '编辑器里光标还在第 1 行')
  await ctrl('/')
  await save('words.txt', 'alpha\nbeta\n')
})

await check('X9', '★ ⌃⌥T 对调两段,⌥M x t e / t s / t p 对调段、句、自然段', async () => {
  await fill('f(a) [b] c', 4)
  await both('t')
  eq(await shown(), 'f[b] (a)| c', '⌃⌥T')
  await fill('(a) (b)', 3)
  await leader('x', 't', 'e')
  eq(await shown(), '(b) (a)|', '⌥M x t e')
  await fill('先吃饭。再睡觉。', 4)
  await leader('x', 't', 's')
  eq(await shown(), '再睡觉。先吃饭。|', '⌥M x t s')
  await fill('p1\n\np2\n', 3)
  await leader('x', 't', 'p')
  eq((await shown()).replace('|', ''), 'p2\n\np1\n', '⌥M x t p')
  await fill('(a)', 3)
  await both('t')
  await onEcho('没有两段可以对调')
  eq(await shown(), '(a)|', '换不成:正文和光标不动')
})

await check('X10', '★ ⌃⌥W:走开再剪,粘出来是一条', async () => {
  await fill('aa bb cc')
  await alt('d')
  await bare('End')
  await both('w')
  await onEcho('接成一条')
  await press('Backspace', ['alt'])
  await sleep(200)
  await ctrl('y')
  await sleep(300)
  eq(await shown(), ' bb ccaa|', '往回剪的接在前面')
})

// ── ⌥R ──────────────────────────────────────────────────────────────────────

await check('X11', '★ 输入框里 ⌥R:眼前那几行的中 → 顶 → 底 → 中,框不滚;软折的一行算几行', async () => {
  // 对话输入框只有两三行高,数不出名堂;草稿纸是同一条路,高得多。
  await leader('b', 's')
  const pad = page.locator('.scratch__ta')
  await pad.waitFor({ timeout: 10_000 })
  await pad.fill(Array.from({ length: 60 }, (_, i) => `r${i}`).join('\n'))
  const box = await pad.evaluate((el) => {
    const css = getComputedStyle(el)
    const [pad, bottom] = [parseFloat(css.paddingTop), parseFloat(css.paddingBottom)]
    el.setSelectionRange(60, 60)
    el.scrollTop = Math.round(el.scrollHeight / 3)
    return { h: (el.scrollHeight - pad - bottom) / 60, pad, top: el.scrollTop, view: el.clientHeight, bottom }
  })
  ok(box.h > 0 && box.top > 0, `前提:框滚得动、量得到行高(${JSON.stringify(box)})`)
  // 上下留白也看得见字,所以数的是「整行露在框里」的那几行
  const first = Math.ceil((box.top - box.pad) / box.h - 0.15)
  const at = () => pad.evaluate((el) => [el.value.slice(el.selectionStart).split('\n')[0], el.scrollTop])
  const stops = []
  for (let i = 0; i < 4; i++) {
    await alt('r')
    stops.push(await at())
  }
  const rows = stops.map(([r]) => Number(r.slice(1)))
  eq(stops.map(([, y]) => y), [box.top, box.top, box.top, box.top], '框一格没滚')
  eq(rows[1], first, `最上一行(${JSON.stringify(box)})`)
  const seen = rows[2] - rows[1] + 1
  ok(Math.abs(seen - Math.floor((box.view - box.pad) / box.h)) <= 1, `最下一行:露着 ${seen} 行,框高 ${box.view}、行高 ${box.h}`)
  eq([rows[0], rows[3]], [first + Math.floor(seen / 2), first + Math.floor(seen / 2)], '正中一行')
  await ctrl('u')
  await bare('2')
  await alt('r')
  eq((await at())[0], `r${first + 2}`, '⌃U 2 ⌥R:从 0 数第 2 行')

  await pad.fill('字'.repeat(600))
  const wide = await pad.evaluate((el) => {
    el.setSelectionRange(0, 0)
    el.scrollTop = 0
    const css = getComputedStyle(el)
    const c = document.createElement('canvas').getContext('2d')
    c.font = css.font
    return (el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)) / c.measureText('字').width
  })
  await ctrl('u')
  await bare('2')
  await alt('r')
  eq(await pad.evaluate((el) => [el.selectionStart, el.scrollTop]), [2 * Math.floor(wide), 0], `折下去的第 2 行开头(一行放得下 ${wide} 个字)`)
  await pad.fill('')
  await bare('Escape')
  await sleep(300)
})

await check('X12', '★ 编辑器里 ⌥R:画面一格不动', async () => {
  await openFile('tall.txt')
  await alt('g')
  await bare('g')
  await until(() => api(page, () => !!document.querySelector('.minibuf__prompt')), { label: '底栏问行号' })
  await page.keyboard.type('150')
  await page.keyboard.press('Enter')
  await sleep(400)
  const view = () =>
    api(page, () => {
      const box = document.querySelector('.editor__monaco .monaco-editor').getBoundingClientRect()
      return [...document.querySelectorAll('.editor__monaco .margin .line-numbers')]
        .map((e) => [Number(e.textContent), e.getBoundingClientRect()])
        .filter(([n, r]) => n && r.height && r.top >= box.top - 1 && r.bottom <= box.bottom + 1)
        .map(([n]) => n)
        .sort((a, b) => a - b)
    })
  await ctrl('l')
  await sleep(300)
  const before = await view()
  const [first, last] = [before[0], before[before.length - 1]]
  const stops = []
  for (let i = 0; i < 4; i++) {
    await alt('r')
    await sleep(150)
    stops.push(await line())
  }
  eq(await view(), before, '画面没动')
  const middle = first + Math.floor(before.length / 2)
  eq(stops, [middle, first, last, middle], `眼前是 ${first}–${last}`)
  await ctrl('u')
  await bare('-')
  await bare('2')
  await alt('r')
  eq(await line(), last - 1, '⌃U - 2 ⌥R:倒数第二行')
})

await check('X13', '★ 对话里 ⌥R:光标到眼前正中 / 最上 / 最下,对话不滚;⌃U 1 是第二行', async () => {
  await leader('j', 'c')
  await sleep(300)
  // 真正滚的是对话外面那一层,不是 .chat__log
  await api(page, () => {
    let el = document.querySelector('.chat__log[data-focus-region="chat"]')
    while (el && !(el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement
    window.__scroller = el
    el.scrollTop = el.scrollHeight / 2
  })
  await sleep(600)
  const see = () =>
    api(page, () => {
      const el = window.__scroller
      const box = el.getBoundingClientRect()
      const c = document.querySelector('.pointcaret')?.getBoundingClientRect()
      return { scroll: el.scrollTop, top: box.top, view: box.height, y: c ? c.top - box.top : null, h: c?.height ?? 0 }
    })
  await alt('r')
  await sleep(200)
  const start = await see()
  ok(start.y !== null && start.scroll > 0, `前提:对话里有光标,滚在半路(${JSON.stringify(start)})`)
  await ctrl('f') // 隔一记,下面从正中数起
  const stops = []
  for (let i = 0; i < 4; i++) {
    await alt('r')
    await sleep(150)
    stops.push(await see())
  }
  eq(stops.map((s) => s.scroll), Array(4).fill(start.scroll), '对话没滚')
  const [mid, top, bottom, again] = stops.map((s) => s.y)
  const { view, h } = stops[0]
  // 对话顶上浮着一条说明这一轮的横条,被它盖住的那一截不算「眼前」。
  const covered = await api(page, () => parseFloat(getComputedStyle(window.__scroller.querySelector('.chat__section')).scrollMarginTop))
  ok(covered > 0, `前提:顶上有一截被盖着(${covered})`)
  ok(top >= covered - 1 && top < covered + 3 * h, `最上:离顶 ${top},盖着 ${covered},一行 ${h}`)
  ok(bottom > view - 6 * h && bottom + h <= view + 1, `最下:${bottom},对话高 ${view}`)
  ok(Math.abs(mid - (covered + view) / 2) < 3 * h, `正中:${mid},对话高 ${view},盖着 ${covered}`)
  eq(again, mid, '第四下又回正中')
  await ctrl('u')
  await bare('1')
  await alt('r')
  await sleep(150)
  const second = (await see()).y
  ok(second > top && second < top + 3 * h, `⌃U 1 在最上一行的下一行(${top} → ${second})`)
})

// ── ⌃⌥R ─────────────────────────────────────────────────────────────────────

await check('X14', '★ ⌃⌥R 往上按正则找;找着的时候再按是上一处', async () => {
  await fill('a1 b a2 b a3 b', 14)
  await both('r')
  await onEcho('正则')
  for (const k of ['a', '\\', 'd']) await page.keyboard.type(k)
  await sleep(300)
  const hit = () => api(page, () => [...(CSS.highlights.get('selena-find-on') ?? [])][0]?.startOffset ?? null)
  eq(await hit(), 10, '头一处是最靠后的 a3')
  await both('r')
  await sleep(200)
  eq(await hit(), 5, '再按到 a2')
  await bare('Enter')
  await sleep(200)
  eq(await shown(), 'a1 b |a2 b a3 b', '落定在那一处的开头')
})

await M.app.close()
process.exit(report() ? 0 : 1)
