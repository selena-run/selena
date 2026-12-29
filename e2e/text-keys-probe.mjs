// ⌥M x 那一组改字命令 —— 真起一次应用才看得见的那一半。
//
// 改成什么样由 emacs-oracle-probe 逐条跟真 Emacs 对;「接着按」的键在主进程,高亮、撤销、底栏在页面上,
// 两边合不合得拢只有这儿验得到:
//   ① ⌥M x ⇥ 之后一格一格挪,选区一直亮着;换按别的键就收场,那个字照样打进去,不会盖掉选中的;
//   ② 挪完、换完一记 ⌃/ 退到哪儿;
//   ③ 做不了的时候提示面板自己收走,不把键盘占着;
//   ④ ⌥M x a r 在底栏问正则,答完焦点回来;录进宏里,放的时候不再问;
//   ⑤ 代码编辑器里同样这几条;待办备注里能换写法,做不了的说一声;焦点不在能打字的地方也说一声。
//
// ⚠️ 键都走 `webContents.sendInputEvent`(CDP 派发的不经过 before-input-event);往底栏里打字走 page.keyboard。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/text-keys-probe.mjs

import { writeFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, clickPanelToggle, report, ok, eq, has, sleep, until, DOC_TOP } from './harness.mjs'
import { defaultSeed, gitProject, tasks } from './seeds.mjs'

group('⌥M x:挪缩进、对齐、换写法、挪行、拆并括号')

const G = gitProject()
const CODE = 'const fooBar = 1\nconst b = 22\ncall(one, two)\n'
writeFileSync(join(G.dir, 'words.js'), CODE)

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    'tasks.json': tasks(),
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log: [] }],
      activeTabId: 't1'
    }
  }
})
const { page } = M
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const send = (ev) => M.app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  // 不带修饰的字,真键盘后面还跟着一记「打进去了什么」;主进程接走了的话这一记也到不了框里。
  if (keyCode.length === 1 && !modifiers.length) await send({ type: 'char', keyCode })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(160)
}
const codeOf = (k) => ({ '.': 'Period', '/': 'Slash', ',': 'Comma' })[k] ?? (k.length > 1 ? k : /\d/.test(k) ? `Digit${k}` : `Key${k.toUpperCase()}`)
const bare = (...keys) => keys.reduce((p, k) => p.then(() => press(k, codeOf(k))), Promise.resolve())
const ctrl = (k) => press(k, codeOf(k), ['control'])
const right = () => press('Right', 'ArrowRight')
/** ⌥M x,再按后面这几个。 */
async function mx(...keys) {
  await press('m', 'KeyM', ['alt'])
  await bare('x', ...keys)
}

const input = page.locator('.chat__input[data-active="true"]')
/** 框里现在的样子:`|` 是光标,`[` 是选区另一头。 */
const field = () =>
  input.evaluate((el) => {
    const [a, b] = [el.selectionStart, el.selectionEnd]
    const [at, mark] = el.selectionDirection === 'backward' ? [a, b] : [b, a]
    const marks = [[at, '|'], ...(a === b ? [] : [[mark, '[']])].sort((x, y) => y[0] - x[0])
    return marks.reduce((s, [i, ch]) => s.slice(0, i) + ch + s.slice(i), el.value)
  })
async function fill(text, at = text.length) {
  await input.click()
  await input.fill(text)
  await input.evaluate((el, i) => el.setSelectionRange(i, i), at)
}
/** 等它变成要的样子再比:机器忙的时候,键按完页面还没画上。 */
async function becomes(read, want, label) {
  const same = async () => JSON.stringify(await read().catch(() => null)) === JSON.stringify(want)
  await until(same, { label, timeout: 5000 }).catch(() => {})
  eq(await read(), want, `${label}(底栏「${await echo()}」,提示面板「${(await panel()).slice(0, 12)}」)`)
}
const lines = async () => (await code()).split('\n')
const echo = () => api(page, () => document.querySelector('.echobar')?.textContent ?? '')
const panel = () => api(page, () => document.querySelector('.whichkey')?.textContent ?? '')
const gone = (what) => until(async () => !(await panel()), { label: `${what}:提示面板收走`, timeout: 3000 })
const code = () =>
  api(page, () =>
    [...document.querySelectorAll('.editor__monaco .view-line')]
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      .map((l) => l.textContent.replaceAll('\u00a0', ' '))
      .join('\n')
      .trimEnd()
  )

await check('T1', '★ ⌥M x ⇥ → → 挪两格,选区一直亮着;接着打字就收场,字打在光标处,不盖掉那一块', async () => {
  await fill('aa\nbb\ncc', 0)
  await ctrl('x')
  await bare('h') // ⌃X h 全选,光标在开头
  eq(await field(), '|aa\nbb\ncc[', '前提:⌃X h 选中了全部')
  await mx('Tab')
  ok((await panel()).includes('挪缩进'), `该摆出「挪缩进」的提示面板(实际「${await panel()}」)`)
  eq(await field(), '|aa\nbb\ncc[', '⌥M x ⇥ 自己不动字')
  await right()
  await right()
  eq(await field(), '|  aa\n  bb\n  cc[', '两记 → 挪两格,还选着')
  await bare('z')
  await gone('打了别的字')
  eq(await field(), 'z|  aa\n  bb\n  cc', '那个字打在光标处')
  await ctrl('/')
  await ctrl('/')
  eq((await field()).replace(/[|[]/g, ''), 'aa\nbb\ncc', '字一步、挪缩进一步,两记 ⌃/ 就回到原样')
})

await check('T2', '★ 没选中就按 ⌥M x ⇥:底栏说一声,提示面板自己收走', async () => {
  await fill('aa')
  await mx('Tab')
  await gone('没选中')
  has(await echo(), '没有选中文字')
  await bare('z')
  eq(await field(), 'aaz|', '键盘没被占着')
})

await check('T3', '★ ⌥M x i i 接着按 i 轮换;⌥M x i c 直接到位', async () => {
  await fill('fooBar')
  await mx('i', 'i', 'i')
  eq(await field(), 'foo-ba|r', '换到下一种,光标还隔着那么多个字(Emacs 也这样)')
  await bare('i')
  eq((await field()).replace('|', ''), 'Foo_Bar', '接着按 i 再换一种')
  await bare('z')
  await gone('打了别的字')
  has(await field(), 'z', '那个字照样打进去')
  await fill('foo_bar')
  await mx('i', 'c')
  eq((await field()).replace('|', ''), 'fooBar', 'c 是 lowerCamelCase')
})

await check('T4', '★ ⌥M x a r 在底栏问正则,答完焦点回来;录进宏里,放的时候不再问', async () => {
  await fill('a => 1\nlonger => 2', 0)
  await ctrl('x')
  await press('9', 'Digit9', ['shift']) // ⌃X ( 开始录
  await mx('a', 'r')
  await page.waitForSelector('.minibuf__input', { timeout: 5000 })
  await page.keyboard.type('=>')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.minibuf__input', { state: 'detached' })
  await until(async () => (await field()).includes('a      => 1'), { label: '对齐了' })
  ok(await input.evaluate((el) => el === document.activeElement), '焦点回到框里')
  await ctrl('x')
  await press('0', 'Digit0', ['shift']) // ⌃X )
  await fill('bb => 1\nlongest => 2', 0)
  await ctrl('x')
  await bare('e')
  await until(async () => (await field()).includes('bb      => 1'), { label: '宏放出来了,没有停下来问' })
  ok(!(await api(page, () => !!document.querySelector('.minibuf__input'))), '放宏时不再问正则')
  await ctrl('g') // 收掉「接着按 e 再放一遍」:它摘着输入法,下一条要往框里写字
  await gone('⌃G')
})

await check('T5', '★ 代码编辑器里:⌥M x . j j 挪行、⌥M x n 拆括号、⌥M x a a 对齐,各一步撤销', async () => {
  await input.fill('')
  await clickPanelToggle(page, '展开预览')
  await page.click('.ftree__row:has-text("words.js")')
  await until(async () => (await code().catch(() => '')).includes('fooBar'), { label: '打开 words.js' })
  await page.locator('.editor__monaco .view-line').first().click()
  await page.keyboard.press(DOC_TOP)
  await sleep(300)
  await mx('a', 'a')
  await becomes(lines, ['const fooBar = 1', 'const b      = 22', 'call(one, two)'], '等号对齐')
  await ctrl('/')
  await becomes(code, CODE.trimEnd(), '一记 ⌃/ 撤回')
  await mx('.', 'j', 'j')
  await becomes(lines, ['const b = 22', 'call(one, two)', 'const fooBar = 1'], '挪下去两行')
  await ctrl('p')
  await gone('按了别的键')
  await ctrl('e')
  await ctrl('b')
  await mx('n', 'n')
  await becomes(lines, ['const b = 22', 'call(', '  one,', '  two', ')', 'const fooBar = 1'], '⌃P 照常走到上一行,括号里一项一行')
  await bare('n')
  await becomes(lines, ['const b = 22', 'call(one, two)', 'const fooBar = 1'], '再按 n 并回一行')
  await ctrl('g')
  await gone('⌃G')
})

await check('T6', '★ ⌃U 4 ⌥M x ⇥ 直接挪四格;⌃X z 再来一遍,接着按 z 一直来', async () => {
  await fill('aa\nbb', 0)
  await ctrl('x')
  await bare('h')
  await ctrl('u')
  await bare('4')
  await mx('Tab')
  eq(await field(), '|    aa\n    bb', '挪了四格')
  ok(!(await panel()), '给了数就不等方向键')
  await ctrl('x')
  await bare('z')
  eq(await field(), '|        aa\n        bb', '⌃X z 又挪四格')
  await bare('z')
  eq(await field(), '|            aa\n            bb', '接着按 z 还是再来一遍,不是打进去')
  await ctrl('g')
  await gone('⌃G')
})

await check('T7', '★ 焦点不在能打字的地方:说一声在哪儿能用,提示面板自己收走', async () => {
  await page.click('.ftree__row:has-text("words.js")')
  await page.locator('.ftree__row:has-text("words.js")').focus()
  await mx('i', 'i')
  await gone('用不上')
  has(await echo(), '只在')
})

await check('T8', '★ 待办备注里:⌥M x i i 接着轮换、⌃/ 退得回;挪缩进做不了就说一声,键盘不被占着', async () => {
  await M.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', { kind: 'tasks', taskId: 't-a' }))
  const notes = page.locator('.tv-note .tv-mdx-body[contenteditable="true"]')
  await notes.waitFor({ timeout: 15_000 })
  await notes.click()
  await page.keyboard.type('say fooBar')
  await sleep(1200) // 撤销历史按停顿切步,别让换写法和打字并成一步
  const note = () => notes.textContent()
  await mx('i', 'i')
  ok((await panel()).includes('换命名写法'), `该摆出「换命名写法」的提示面板(实际「${await panel()}」)`)
  await bare('i')
  await becomes(note, 'say foo-bar', '换到下一种')
  await bare('i')
  await becomes(note, 'say Foo_Bar', '接着按 i 再换一种')
  await ctrl('/')
  await gone('按了别的键')
  await becomes(note, 'say foo-bar', '一记 ⌃/ 只退最后换的那一次')
  await bare('z')
  await becomes(note, 'say foo-bazr', '光标还隔着那么多个字,那个字照样打进去')
  await mx('Tab')
  await gone('备注里挪不了')
  has(await echo(), '只在')
  await bare('y')
  await becomes(note, 'say foo-bazyr', '键盘没被占着')
})

await M.app.close()
process.exit(report() ? 0 : 1)
