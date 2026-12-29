// 跳转、搜索、多光标、按括号剪 —— 真起一次应用才看得见的那一半。
//
// 单测按的是各自的函数;这儿验的是一记键从主进程走到底之后,光标、焦点、滚动真的落在哪儿:
//   ① ⌥, 回来先放光标再滚(从前只滚,光标留在原地);⌥. 从输入框打开「路径:行号」,再 ⌥, 回到框里原处;
//   ② 对话里 ⌥P / ⌥N 走上下一条提问;⌃⌥V 滚另一侧,自己的光标和焦点不动;
//   ③ 输入框里 ⌃R 边打边找,命中画得出来、⌥S W 只找整词、⌃G 回原处;
//   ④ 编辑器里 ⌃⇧. 加光标、⌃⌥K 剪一段括号,一记 ⌃/ 撤回;
//   ⑤ 对话里 ⌃R 选中一条:面板借走焦点再还回来,出发的地方记成了标记,⌃X ⌃X、⌃U ⌃⎵ 都用得上。
//
// ⚠️ 带修饰的键走 `webContents.sendInputEvent`(CDP 派发的不经过 before-input-event),打字走 page.keyboard。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/emacs-nav-probe.mjs

import { writeFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, clickPanelToggle, report, ok, eq, has, sleep, until, DOC_TOP } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

group('跳转 · 搜索 · 多光标 · 括号')

const G = gitProject()
const WORDS = 'foo one\nfoo two\nfoobar foo\n(a [b] c) tail\n'
writeFileSync(join(G.dir, 'words.txt'), WORDS)

const log = []
for (let s = 1, n = 1; s <= 4; s++) {
  log.push({ id: n++, kind: 'user', text: `第 ${s} 问:处理一下第 ${s} 项。` })
  for (let b = 0; b < 12; b++) log.push({ id: n++, kind: 'assistant', text: `第 ${s} 轮第 ${b} 段说明,交代这一步做了什么。` })
}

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
async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(160)
}
const codeOf = (k) => ({ ',': 'Comma', '.': 'Period', '/': 'Slash', Space: 'Space' })[k] ?? `Key${k.toUpperCase()}`
const ctrl = (k) => press(k, codeOf(k), ['control'])
const alt = (k) => press(k, codeOf(k), ['alt'])
const both = (k, ...more) => press(k, codeOf(k), ['control', 'alt', ...more])
const bare = (k) => press(k, codeOf(k))

const input = page.locator('.chat__input[data-active="true"]')
const caret = () => input.evaluate((el) => el.selectionStart)
const echo = () => api(page, () => document.querySelector('.echobar')?.textContent ?? '')
const prompt = () => api(page, () => document.querySelector('.minibuf__prompt')?.textContent ?? '')
const line = async () => Number(await page.locator('.line-numbers.active-line-number').first().textContent({ timeout: 2000 }))
const docPath = () => page.locator('.editor__monaco').first().getAttribute('data-doc-path')
const topLine = () =>
  api(page, () => Math.min(...[...document.querySelectorAll('.editor__monaco .line-numbers')].map((e) => Number(e.textContent)).filter(Boolean)))
const code = () =>
  api(page, () =>
    [...document.querySelectorAll('.editor__monaco .view-line')]
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      .map((l) => l.textContent.replaceAll('\u00a0', ' '))
      .join('\n')
  )
/** 光标在对话里的哪一条上。 */
const rowAtPoint = () =>
  api(page, () => {
    const n = getSelection().focusNode
    return (n?.nodeType === 3 ? n.parentElement : n)?.closest?.('.chat__row')?.textContent.trim().slice(0, 40) ?? ''
  })
/** 搜索正停在第几个字上 —— 搜着的时候框里的光标还没动(落定才动),看画出来的那一处。 */
const hitAt = () => api(page, () => [...(CSS.highlights.get('selena-find-on') ?? [])][0]?.startOffset ?? null)
async function openFile(name) {
  await page.click(`.ftree__row:has-text("${name}")`)
  await until(async () => (await docPath().catch(() => ''))?.endsWith(name), { label: `打开 ${name}` })
  await sleep(700)
  await page.locator('.editor__monaco .view-line').first().click()
  await page.keyboard.press(DOC_TOP)
}
async function gotoLine(n) {
  await alt('g')
  await bare('g')
  await until(async () => (await prompt()).includes('第几行'), { label: '底栏问行号' })
  await page.keyboard.type(String(n))
  await page.keyboard.press('Enter')
  await sleep(500)
}

await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })

await check('N1', '★ ⌥G g 跳两回,⌥, 光标真的落回前一处', async () => {
  await openFile('long.ts')
  await gotoLine('200:4')
  await gotoLine('60')
  eq(await line(), 60, '光标该到第 60 行')
  await alt(',')
  await sleep(700)
  eq(await line(), 200, '⌥, 回到 200 行 —— 从前只滚画面,光标还留在 60 行')
})

await check('N2', '★ 输入框里光标停在 long.ts:150 上按 ⌥.,打开到那一行;⌥, 回到框里原来的位置', async () => {
  await input.click()
  await input.fill('看一下 long.ts:150 这儿')
  await input.evaluate((el) => el.setSelectionRange(8, 8))
  await alt('.')
  await until(async () => (await line().catch(() => 0)) === 150, { label: '光标到 150 行' })
  await alt(',')
  await sleep(700)
  ok(await input.evaluate((el) => el === document.activeElement), '焦点该回到输入框')
  eq(await caret(), 8, '框里的光标回到原处')
})

await check('N3', '★ 焦点在输入框,⌃⌥V 滚的是右侧代码;光标、焦点都不动', async () => {
  const before = await topLine()
  await both('v')
  await sleep(600)
  const after = await topLine()
  ok(after > before + 5, `右侧该往下滚一屏(${before} → ${after})`)
  ok(await input.evaluate((el) => el === document.activeElement), '焦点还在输入框')
  await both('v', 'shift')
  await sleep(600)
  ok((await topLine()) < after, '⌃⌥⇧V 滚回来')
  await input.fill('')
})

await check('N4', '★ 对话里 ⌥P 一条条往上走提问,⌥N 往下;到头说一声', async () => {
  await page.locator('.chat__row', { hasText: '第 4 轮第 11 段' }).first().click()
  const seen = []
  for (let i = 0; i < 3; i++) {
    await alt('p')
    await sleep(500)
    seen.push(await rowAtPoint())
  }
  ok(seen.every((t, i) => t.includes(`第 ${4 - i} 问`)), `该依次是第 4、3、2 问(实际 ${JSON.stringify(seen)})`)
  await alt('n')
  await sleep(500)
  has(await rowAtPoint(), '第 3 问', '⌥N 往下一条')
  await alt('n')
  await alt('n')
  await sleep(500)
  ok((await echo()).length > 0, '走过最后一条,底栏该说一声')
})

await check('N5', '★ 输入框里 ⌃R 边打边找:命中画得出来,⌥S W 只找整词,⌃G 回原处', async () => {
  await input.click()
  await input.fill('foo one foobar two')
  await input.evaluate((el) => el.setSelectionRange(18, 18))
  await ctrl('r')
  await page.keyboard.type('foo')
  await sleep(300)
  has(await echo(), 'foo', '底栏写着在找什么')
  ok(await api(page, () => !!document.querySelector('.field-hits')), '命中该画出来')
  eq(await hitAt(), 8, '往上第一处是 foobar 那个')
  await alt('s')
  await bare('w')
  await sleep(300)
  has(await echo(), '整词', '底栏写着只找整词')
  await ctrl('r')
  await sleep(300)
  eq(await hitAt(), 0, '整词就只剩开头那个 foo')
  await ctrl('g')
  await sleep(300)
  eq(await caret(), 18, '⌃G 回原处')
  ok(!(await api(page, () => !!document.querySelector('.field-hits'))), '退出就清掉')
  eq(await input.inputValue(), 'foo one foobar two', '字一个没动')
  await input.fill('')
})

await check('N8', '★ 对话里 ⌃R 选中一条之后:⌃X ⌃X 选到出发的地方,⌥W 拿得走,⌃U ⌃⎵ 回得去', async () => {
  await page.locator('.chat__row', { hasText: '第 4 轮第 11 段' }).first().click()
  await press('.', 'Period', ['alt', 'shift']) // 点一下不挪光标,它还停在 N4 走到的那条
  await ctrl('r')
  await page.waitForSelector('.helm__input')
  await page.keyboard.type('10')
  await sleep(300)
  await press('Return', 'Enter')
  await page.waitForSelector('.helm__input', { state: 'detached' })
  await sleep(300)
  has(await rowAtPoint(), '第 4 轮第 10 段', '光标到了选中的那条')
  await ctrl('x')
  await ctrl('x')
  const picked = await api(page, () => String(getSelection()))
  ok(picked.startsWith('10 段') && picked.includes('第 4 轮第 11 段'), `从选中的那处选到出发的地方(实际「${picked}」)`)
  await alt('w')
  await sleep(300)
  const flat = (t) => t.replace(/\s+/g, '')
  eq(flat(await M.app.evaluate(({ clipboard }) => clipboard.readText())), flat(picked), '⌥W 复制的就是亮着的那段')
  await ctrl('u')
  await ctrl('Space')
  has(await rowAtPoint(), '第 4 轮第 10 段', '⌃U ⌃⎵ 回到标记那儿')
})

await check('N6', '★ 编辑器里 ⌃⇧. 连加两个光标一起改;一记 ⌃/ 撤回', async () => {
  await openFile('words.txt')
  for (let i = 0; i < 3; i++) await press('.', 'Period', ['control', 'shift'])
  await page.keyboard.type('X')
  await sleep(300)
  eq((await code()).trimEnd(), WORDS.replace(/\bfoo\b/g, 'X').trimEnd(), '三处整词 foo 一起换,foobar 不动')
  await ctrl('/')
  await sleep(300)
  eq((await code()).trimEnd(), WORDS.trimEnd(), '撤回')
  await press('Escape', 'Escape')
})

await check('N7', '★ ⌃⌥K 剪掉一整段括号,⌃Y 贴回来', async () => {
  await gotoLine(4)
  await both('k')
  await sleep(300)
  eq((await code()).split('\n')[3], ' tail', '括号里外一起没了')
  await ctrl('y')
  await sleep(400)
  eq((await code()).trimEnd(), WORDS.trimEnd(), '贴回来一字不差')
})

await M.app.close()
process.exit(report() ? 0 : 1)
