// 等待态期间把输入法摘掉(leader-ime.ts)—— 真 Electron 里核对。
//
// 中文输入法开着时,前缀键之后的那一记裸键会被 IME 吃掉:macOS 上 IME 在 NSView 那一层就消费了按键,
// Chromium 拦不住。唯一的杠杆是让焦点元素**不再是文本输入上下文**,三种能打字的地方三种摘法:输入框设
// 只读、代码编辑器把 `editContext` 置空、富文本设 `user-modify`。这儿问三件事:
//   ① 摘着的时候,浏览器进程收到的输入类型真的是 0(NONE)吗。mac 上 `-inputContext` 看的就是它,而它
//      是跨平台的,从 Chromium 自己的 trace(类别 `ime`)里读得到;
//   ② 焦点、光标、撤销历史、正打到一半的拼音,有没有被弄坏;
//   ③ 退出之后,是不是立刻就能接着打字、接着组字。
//
// ⚠️ 真输入法注不进来,NSView 那一层只能真人按。这里的「组字」是调试协议的 `Input.imeSetComposition`:
//    它走的是渲染进程收组字消息的那条路,摘着就该一个字都进不去 —— 每条都带着「没摘时进得去」的对照。
// ⚠️ 前缀键走 `webContents.sendInputEvent`(先过主进程的 before-input-event),不能用 page.keyboard。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/ime-park-probe.mjs

import { readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, clickPanelToggle, eq, group, has, launchApp, report, sleep, until } from './harness.mjs'
import { defaultSeed, gitProject, tasks } from './seeds.mjs'

group('等待态里输入法摘得掉,退出就还')

const G = gitProject()
// 第三行的 vq 是给 ⌘J 找的:v 开头的拼音没有,界面上的中文撞不出第二处来。
const LINES = ['hello world', 'one two three four five', 'vqtarget here']
writeFileSync(join(G.dir, 'ime.txt'), LINES.join('\n') + '\n')
const board = tasks()
const NOTE = '- 第一条\n- 第二条\n\nabc 正文\n\n```js\nlet a = 1\n```\n'
board.tasks.push({ ...board.tasks[1], id: 't-note', title: '备注', notes: NOTE })

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    'tasks.json': board,
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log: [] }],
      activeTabId: 't1'
    }
  }
})
const { app, page } = M
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

// ── 手上的几样 ──────────────────────────────────────────────────────────────

const inMain = (fn, arg) =>
  app.evaluate(({ BrowserWindow }, [src, a]) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    return new Function('wc', 'a', `return (${src})(wc, a)`)(wc, a)
  }, [String(fn), arg])
/** 主进程会接走的键:只有 keydown / keyup。 */
async function press(keyCode, code, modifiers = []) {
  await inMain((wc, e) => {
    wc.sendInputEvent({ type: 'keyDown', ...e })
    wc.sendInputEvent({ type: 'keyUp', ...e })
  }, { keyCode, code, modifiers })
  await sleep(180)
}
const codeOf = (k) => ({ ';': 'Semicolon', '/': 'Slash' })[k] ?? `Key${k.toUpperCase()}`
const bare = (k) => press(k, codeOf(k))
const ctrl = (k) => press(k, codeOf(k), ['control'])
const alt = (k) => press(k, codeOf(k), ['alt'])
/** 退出等待态。待办详情里 Esc 还有别的意思,统一用它。 */
const quit = () => ctrl('g')
/** 打一个真的会落字的键。 */
async function type(ch) {
  await inMain((wc, keyCode) => {
    for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode })
  }, ch)
  await sleep(120)
}
const cdp = async (method, params) => {
  await inMain((wc, [method, params]) => {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    return wc.debugger.sendCommand(method, params)
  }, [method, params])
  await sleep(80)
}
/** 拼音打到一半是什么样;空串 = 取消。 */
const compose = (text) => cdp('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
const commit = (text) => cdp('Input.insertText', { text })
/** ABC 键盘上的 ⌥U:先来一记 key 是 Dead 的 keydown,紧跟着是「把 ¨ 放进组字」那条消息,中间不等。 */
async function deadU() {
  await inMain((wc) => {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Dead', code: 'KeyU', modifiers: 1, windowsVirtualKeyCode: 85 })
    return wc.debugger.sendCommand('Input.imeSetComposition', { text: '¨', selectionStart: 1, selectionEnd: 1 })
  })
  await sleep(40)
}

/** 做这件事期间,浏览器进程依次收到了哪几种输入类型。0 = NONE,14 = 多行输入框,15 = 可编辑区。 */
async function inputTypes(act) {
  await app.evaluate(({ contentTracing }) => contentTracing.startRecording({ included_categories: ['ime'] }))
  await sleep(120)
  await act()
  await sleep(250)
  const file = await app.evaluate(({ contentTracing }) => contentTracing.stopRecording())
  const trace = JSON.parse(readFileSync(file, 'utf8'))
  rmSync(file) // Chromium 把它留在系统临时目录里,没人收
  return trace.traceEvents.filter((e) => e.name === 'TextInputManager::UpdateTextInputState')
    .sort((a, b) => a.ts - b.ts)
    .map((e) => parseInt(Object.entries(e.args).find(([k]) => k.startsWith('text_input_state'))[1], 10))
}

/** 记住此刻焦点在谁身上、它的 EditContext 是哪个,从这一刻起数焦点丢过几次。 */
const mark = () =>
  api(page, () => {
    const el = document.activeElement
    Object.assign(window, { __el: el, __ctx: el.editContext ?? null, __lost: 0 })
    window.__count ??= (window.addEventListener('focusout', () => window.__lost++, true), true)
  })
/** 和 mark 那一刻比。 */
const now = () =>
  api(page, () => {
    const el = document.activeElement
    const box = window.__el
    return {
      焦点没动: el === box && window.__lost === 0,
      有输入法: box.editContext !== undefined && box.matches('.native-edit-context')
        ? box.editContext !== null && box.editContext === window.__ctx
        : box.isContentEditable
          ? !box.style.getPropertyValue('-webkit-user-modify')
          : !box.readOnly
    }
  })
const OFF = { 焦点没动: true, 有输入法: false }
const ON = { 焦点没动: true, 有输入法: true }

const code = () =>
  api(page, () =>
    [...document.querySelectorAll('.editor__monaco .view-line')]
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      .map((l) => l.textContent.replaceAll('\u00a0', ' '))
      .slice(0, 3)
      .join('\n')
  )
/** 挪光标的键 mac 上是另一套(那边 Home / End 只滚画面)。 */
const [TOP, HOME, END] = process.platform === 'darwin' ? ['Meta+ArrowUp', 'Meta+ArrowLeft', 'Meta+ArrowRight'] : ['Control+Home', 'Home', 'End']
/** 光标放到第几行第几格。先退干净:前一条红在半路的话,它的等待态会把这一条的键接走。 */
async function caretAt(line, column) {
  await quit()
  await page.keyboard.press(TOP)
  for (let i = 1; i < line; i++) await page.keyboard.press('ArrowDown')
  for (let i = 0; i < column; i++) await page.keyboard.press('ArrowRight')
  await sleep(120)
}
/** 撤到文件原来的样子 —— 顺带就是「撤销历史没断」的证据。 */
async function undoAll() {
  for (let i = 0; i < 12 && (await code()) !== LINES.join('\n'); i++) await ctrl('/')
  eq(await code(), LINES.join('\n'), '一路撤回去,该是文件原来的样子')
}

/** 拼音打到一半按 ⌘J:输入法先留着,选完字再摘;Esc 退得掉,退出接着打字。`read` 读这一处此刻的字。 */
async function jumpWhileComposing(read) {
  await mark()
  await compose('ni')
  await press('j', 'KeyJ', ['meta'])
  await page.waitForSelector('.avy')
  eq(JSON.stringify(await now()), JSON.stringify(ON), '还在选字:')
  await commit('你')
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '选完了:')
  has(await read(), '你', '选的那个字')
  await press('Escape', 'Escape')
  eq(await page.locator('.avy').count(), 0, 'Esc 之后还开着的浮层')
  eq(JSON.stringify(await now()), JSON.stringify(ON), '退出之后:')
  await type('X')
  has(await read(), '你X', '接着打')
}

// ── 前提:三种摘法各自的代价 ─────────────────────────────────────────────────

const bareCost = await page.evaluate(async () => {
  /** 够不够格拿焦点,Chromium 要等到画下一帧才重判。 */
  const painted = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const out = {}
  const ta = document.createElement('textarea')
  ta.value = '你好世界'
  document.body.appendChild(ta)
  ta.focus()
  ta.setSelectionRange(2, 2)
  ta.readOnly = true
  await painted()
  out.输入框摘了 = [document.activeElement === ta, ta.selectionStart]
  ta.readOnly = false
  await painted()
  out.输入框还了 = [document.activeElement === ta, ta.selectionStart]
  ta.remove()

  const rich = async (tabIndex) => {
    const ce = document.createElement('div')
    ce.setAttribute('contenteditable', 'true')
    ce.textContent = 'hello'
    document.body.appendChild(ce)
    ce.focus()
    getSelection().setBaseAndExtent(ce.firstChild, 2, ce.firstChild, 2)
    if (tabIndex) ce.tabIndex = -1
    ce.style.setProperty('-webkit-user-modify', 'read-only')
    await painted()
    const kept = [document.activeElement === ce, getSelection().focusOffset, ce.isContentEditable]
    ce.remove()
    return kept
  }
  out.富文本摘了 = await rich(true)
  out.富文本不补tabindex = (await rich(false))[0]
  return out
})
console.log('  实测:', JSON.stringify(bareCost))

await check('I1', '输入框设只读:焦点和光标不动,还回去也不动', async () => {
  eq(JSON.stringify([bareCost.输入框摘了, bareCost.输入框还了]), '[[true,2],[true,2]]', '[焦点还在, 光标]')
})

await check('I2', '富文本设 user-modify:焦点和光标不动;没有 tabindex 的不先补一个,焦点会掉', async () => {
  eq(JSON.stringify(bareCost.富文本摘了), '[true,2,true]', '[焦点还在, 光标, isContentEditable]')
  eq(bareCost.富文本不补tabindex, false, '不补 tabindex 时焦点还在吗 —— 哪天在了,那一句就可以拿掉')
})

// ── 输入框 ──────────────────────────────────────────────────────────────────

await check('I3', '输入框里 ⌥M:输入类型变成 0,退出变回来', async () => {
  const input = page.locator('.chat__input[data-active="true"]')
  await input.click()
  await mark()
  const seen = await inputTypes(() => alt('m'))
  eq(seen.at(-1), 0, `摘着时的输入类型(依次收到 ${seen})`)
  eq(JSON.stringify(await now()), JSON.stringify(OFF))
  eq((await inputTypes(quit)).at(-1), 14, '退出之后')
  eq(JSON.stringify(await now()), JSON.stringify(ON))
})

await check('I4', '输入框里拼音打到一半按 ⌘J:选完字才摘,Esc 退得掉', async () => {
  const input = page.locator('.chat__input[data-active="true"]')
  await input.click()
  await jumpWhileComposing(() => input.inputValue())
  await input.fill('')
})

await check('I18', '★ 输入框里录一段字,⌃X e 放得出来,接着按 e 再放一遍', async () => {
  const input = page.locator('.chat__input[data-active="true"]')
  await input.click()
  await press('F3', 'F3')
  for (const ch of ['a', 'b']) await type(ch)
  await press('F4', 'F4')
  eq(await input.inputValue(), 'ab', '录的时候打的')
  await mark()
  await ctrl('x')
  await bare('e')
  await until(async () => (await input.inputValue()) === 'abab', { timeout: 3000, interval: 50, label: '放一遍' })
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '停在「接着按 e」里:')
  await bare('e')
  await until(async () => (await input.inputValue()) === 'ababab', { timeout: 3000, interval: 50, label: '再放一遍' })
  await quit()
  eq(JSON.stringify(await now()), JSON.stringify(ON), '退出之后:')
  await input.fill('')
})

await check('I21', '★ 输入框里拼音打到一半,框里的字被代码换掉(发送、换草稿):后面的键照常有反应', async () => {
  const input = page.locator('.chat__input[data-active="true"]')
  await input.click()
  await mark()
  await compose('ni')
  // 这样换掉之后浏览器不再当它在组字,却一声不吭,等不到 compositionend。
  await api(page, () => {
    const el = document.activeElement
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '')
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await press('Meta', 'MetaLeft', ['meta']) // 人手按 ⌘J,⌘ 总是先单独到一记
  await press('j', 'KeyJ', ['meta'])
  eq(await page.locator('.avy').count(), 1, '⌘J 开起来了')
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '开着时:')
  await press('Escape', 'Escape')
  eq(await page.locator('.avy').count(), 0, 'Esc 退得掉')
  eq(JSON.stringify(await now()), JSON.stringify(ON), '退出之后:')
  await input.fill('')
})

// ── 代码编辑器 ──────────────────────────────────────────────────────────────

await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })
await page.click('.ftree__row:has-text("ime.txt")')
await until(async () => (await page.locator('.editor__monaco').first().getAttribute('data-doc-path').catch(() => ''))?.endsWith('ime.txt'), { label: '打开 ime.txt' })
await sleep(700)
await page.locator('.editor__monaco .view-line').first().click()

await check('I5', '★ 代码编辑器里 ⌥M:输入类型 0、焦点不动、组字进不去;退出立刻接着打字、组字', async () => {
  await caretAt(1, 5)
  await mark()
  eq(await api(page, () => window.__el.matches('.native-edit-context')), true, '焦点该在 Monaco 收字的那块上')
  const seen = await inputTypes(() => alt('m'))
  eq(seen.at(-1), 0, `摘着时的输入类型(依次收到 ${seen})`)
  eq(JSON.stringify(await now()), JSON.stringify(OFF))
  await compose('w')
  await compose('')
  await commit('我')
  eq(await code(), LINES.join('\n'), '摘着的时候,输入法那边来什么都进不了代码')

  await bare('w')
  has(await page.locator('.whichkey__prefix').textContent(), 'w', '那一记字母走到前缀面板')
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '下沉一层照旧摘着:')
  eq((await inputTypes(quit)).at(-1), 15, '退出之后的输入类型')
  eq(JSON.stringify(await now()), JSON.stringify(ON), '还的该是同一个 EditContext:')

  await type('X')
  eq((await code()).split('\n')[0], 'helloX world', '退出之后的第一个字')
  await compose('ni')
  eq((await code()).split('\n')[0], 'helloXni world', '拼音照常显示在代码里(也是上面那条「进不去」的对照)')
  await commit('你')
  eq((await code()).split('\n')[0], 'helloX你 world', '上屏')
  await undoAll()
})

await check('I6', '其余几个前缀键都一样:⌃X ⌃H ⌥G ⌥S,mac 上还有 ⌃C', async () => {
  await caretAt(1, 5)
  await mark()
  const roots = { '⌃X': () => ctrl('x'), '⌃H': () => ctrl('h'), '⌥G': () => alt('g'), '⌥S': () => alt('s') }
  if (process.platform === 'darwin') roots['⌃C'] = () => ctrl('c') // 别的平台上 ⌃C 就是复制(shared/leader.ts)
  for (const [name, go] of Object.entries(roots)) {
    await go()
    eq(JSON.stringify(await now()), JSON.stringify(OFF), `${name} 按下之后:`)
    await quit()
    eq(JSON.stringify(await now()), JSON.stringify(ON), `${name} 退出之后:`)
  }
  eq(await code(), LINES.join('\n'), '代码一个字没动')
})

await check('I7', '★ 拼音打到一半按 ⌥M:不摘,那半截还是半截', async () => {
  await caretAt(1, 5)
  await mark()
  await compose('ni')
  await alt('m')
  eq(JSON.stringify(await now()), JSON.stringify(ON))
  await quit()
  await compose('nih')
  eq((await code()).split('\n')[0], 'hellonih world', '被强行上屏的话会是 helloninih')
  await compose('')
  eq((await code()).split('\n')[0], LINES[0], '取消组字')
  await compose('ni')
  await alt('m')
  await commit('你')
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '等待态里把字选完了,那一刻补摘:')
  await bare('w')
  has(await page.locator('.whichkey__prefix').textContent(), 'w', '接着按的字母走到前缀面板')
  await quit()
  eq((await code()).split('\n')[0], 'hello你 world', '选的字在')
  await undoAll()
})

await check('I19', '★ 拼音打到一半按 ⌃N ⌃K:归输入法(翻候选),正文的光标和字都不动', async () => {
  // mac 上被输入法收走的键照样有一记 keydown,只是 keyCode 是 229、`isComposing` 不一定是真的。
  const viaIme = (k) => cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: codeOf(k), modifiers: 2, windowsVirtualKeyCode: 229 })
  await caretAt(1, 5)
  await compose('ni')
  await viaIme('n')
  await viaIme('k')
  eq((await code()).split('\n')[0], 'helloni world', '还在选字')
  await commit('你')
  await type('X')
  eq(await code(), ['hello你X world', ...LINES.slice(1)].join('\n'), '选的字落在原处')
  await undoAll()
  await caretAt(1, 5)
  await viaIme('k')
  eq((await code()).split('\n')[0], 'hello', '(对照)没在组字时,同一条消息是会执行的')
  await undoAll()
})

await check('I8', '★ 代码编辑器里 ⌘J:打的两个字母不进代码,跳完立刻能打字', async () => {
  await caretAt(1, 5)
  await mark()
  await press('j', 'KeyJ', ['meta'])
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '⌘J 之后:')
  await bare('v')
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '打了第一个字母,接着等第二个:')
  await compose('q')
  await compose('')
  eq(await code(), LINES.join('\n'), '代码没动')
  await bare('q')
  await sleep(300)
  eq(JSON.stringify(await now()), JSON.stringify(ON), '跳完:')
  await type('X')
  eq((await code()).split('\n')[2], 'Xvqtarget here', '光标到了那个词前面')
  await undoAll()
})

await check('I20', '★ ⌘J 开着时按 ⌘Z、切走窗口再回来:输入法照旧摘着', async () => {
  await caretAt(1, 5)
  await mark()
  await press('j', 'KeyJ', ['meta'])
  await press('z', 'KeyZ', ['meta'])
  eq(await page.locator('.avy').count(), 1, '⌘Z 之后浮层还开着')
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '⌘Z 之后:')
  // 调试协议下页面一直自认拿着焦点,真切窗口收不到这几条,只好照着发。
  await api(page, () => {
    window.dispatchEvent(new Event('blur'))
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '回来之后:')
  await bare('v')
  await compose('q')
  await compose('')
  eq(await code(), LINES.join('\n'), '代码没动')
  await press('Escape', 'Escape')
  eq(JSON.stringify(await now()), JSON.stringify(ON), '退出之后:')
})

await check('I9', '代码编辑器里拼音打到一半按 ⌘J:同样选完字才摘', async () => {
  await caretAt(1, 5)
  await jumpWhileComposing(code)
  await undoAll()
})

await check('I10', '★ ⌥M h k 问键:等着的那一记也不经过输入法', async () => {
  await caretAt(1, 5)
  await mark()
  for (const step of [() => alt('m'), () => bare('h'), () => bare('k')]) await step()
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '等着问的那一记:')
  await alt('f')
  eq((await now()).有输入法, true, '答完就还')
  eq(await code(), LINES.join('\n'), '代码没动')
  await quit()
  await page.locator('.editor__monaco .view-line').first().click()
})

await check('I11', '★ ⌃X z 连按:命令照常改代码,中间一直摘着;不认的那个字退出并且打进去', async () => {
  await caretAt(2, 0)
  await alt('d')
  eq((await code()).split('\n')[1], ' two three four five', '⌥D 剪一个词')
  await mark()
  await ctrl('x')
  await bare('z')
  eq((await code()).split('\n')[1], ' three four five', '⌃X z 再来一次')
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '停在连按态里:')
  await bare('z')
  eq((await code()).split('\n')[1], ' four five', '只按 z 又来一次')
  eq(JSON.stringify(await now()), JSON.stringify(OFF), '做完照旧摘着:')
  await type('q')
  eq((await code()).split('\n')[1], 'q four five', '退出的那个字自己打进去了')
  eq(JSON.stringify(await now()), JSON.stringify(ON))
  await undoAll()
})

await check('I12', '★ 绑着命令的死键(⌥U)不把 ¨ 留在代码里', async () => {
  await caretAt(1, 0)
  await mark()
  await deadU()
  eq((await code()).split('\n')[0], 'HELLO world', '⌥U 之后')
  await until(async () => (await now()).有输入法, { timeout: 2000, interval: 20, label: '摘掉的输入法还回来' })
  eq(JSON.stringify(await now()), JSON.stringify(ON))
  await compose('¨')
  has(await code(), '¨', '(对照)没有那记死键,同一条组字消息是进得去的')
  await compose('')
  await undoAll()
})

// ── 待办备注(富文本)────────────────────────────────────────────────────────

const note = () => api(page, () => document.querySelector('.tv-note .tv-mdx-body')?.innerText ?? '')
await inMain((wc) => wc.send('nav:goto', { kind: 'tasks', taskId: 't-note' }))
await page.waitForSelector('.tv-note .tv-mdx-body[contenteditable="true"]', { timeout: 15_000 })
await sleep(500)

await check('I13', '备注里的死键同样:⌥U 照常大写,不留 ¨', async () => {
  await page.locator('.tv-note .tv-mdx-body p').first().click()
  await page.keyboard.press(HOME)
  await sleep(120) // 编辑器听到浏览器的光标动了,才认得出光标处是哪个词
  await mark()
  const before = await note()
  await deadU()
  eq(await note(), before.replace('abc', 'ABC'), '⌥U 之后')
  await until(async () => (await now()).有输入法, { timeout: 2000, interval: 20, label: '摘掉的输入法还回来' })
  eq(JSON.stringify(await now()), JSON.stringify(ON))
})

for (const [id, name, where, before, mid, after] of [
  ['I14', '★ 待办备注里 ⌥M', '.tv-note .tv-mdx-body p', '正文', '正文ni', '正文你X'],
  ['I15', '备注的列表里', '.tv-note .tv-mdx-body li', '第一条', '第一条ni', '第一条你X'],
  ['I16', '备注的代码块里(里面是另一个编辑器)', '.tv-note .cm-line', 'let a = 1', 'let a = 1ni', 'let a = 1你X']
])
  await check(id, `${name}:输入类型 0、焦点不动、组字进不去;退出立刻接着打字、组字`, async () => {
    await page.locator(where).first().click()
    await page.keyboard.press(END)
    await mark()
    const whole = await note()
    has(whole, before, '备注')
    const seen = await inputTypes(() => alt('m'))
    eq(seen.at(-1), 0, `摘着时的输入类型(依次收到 ${seen})`)
    eq(JSON.stringify(await now()), JSON.stringify(OFF))
    await compose('w')
    await compose('')
    await commit('我')
    eq(await note(), whole, '摘着的时候,输入法那边来什么都进不去')
    eq((await inputTypes(quit)).at(-1), 15, '退出之后的输入类型')
    eq(JSON.stringify(await now()), JSON.stringify(ON))
    await compose('ni')
    has(await note(), mid, '拼音照常显示')
    await commit('你')
    await type('X')
    has(await note(), after, '上屏,接着打')
  })

await check('I17', '★ 备注里拼音打到一半按 ⌘J:选完字才摘,Esc 退得掉', async () => {
  await page.locator('.tv-note .tv-mdx-body p').first().click()
  await page.keyboard.press(END)
  await jumpWhileComposing(note)
})

await M.app.close()
process.exit(report() ? 0 : 1)
