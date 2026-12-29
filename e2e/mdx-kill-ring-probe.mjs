// 备注编辑器(MDXEditor/Lexical)的 emacs 键:杀死环、选区、按词走、大小写、撤销重做 —— 真机核对。
//
// 只测 `src/renderer/src/editor/mdx-emacs-kill.ts` 这一份执行器在真浏览器里走不走得通,规则的
// 细账在同名的单测里(jsdom 没有 `Selection.modify`,放了 mark 再挪光标那条路只有这儿是真的)。
// 没放 mark 时的光标移动已由用户在真机上确认,靠的是浏览器自带行为,这支不测。
//
// ⚠️ 按键走 `M.page.keyboard.press()`,**不走** `webContents.sendInputEvent`——和
//    emacs-keys-probe.mjs 的规矩(那支测的是**主进程** `before-input-event` 路由)不是
//    同一件事。这里的杀死环命令挂在 Lexical 自己的 `KEY_DOWN_COMMAND`(渲染层内部的
//    DOM keydown 监听,`registerCommand` 注册),CDP 派发的键能正常触发它——
//    task-detail-rework-probe.mjs 的 R4/R5 已经这么用过,这支照抄那个前例。
//
// ⚠️ **词边界不在这儿测死**:一个词到哪儿为止是 emacs/word.ts 的 `wordEdge` 定的(输入框同一份),
//    它自己有单测。MK2/MK3 只钉"删掉的那段真的进了剪贴板、顺序对不对";别处用的都是空格
//    隔开的英文单词,规则怎么调都一样。
//
// ⚠️ **打断追加链**:同一个 `lastKind`(kill-ring.ts)是全局单例,连续按 Fn(⌃K/⌥D/…)
//    会自动追加进同一条环。每个用例开头按一次 ⌃F(forward-char,我们不接它,但
//    `handleKeyDown` 会认出它是"识别到了但不是杀死环"从而调用 `noteOtherCommand()`)
//    显式清链,不依赖"上一个用例干净收尾"。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/mdx-kill-ring-probe.mjs

import { launchApp, check, group, report, ok, eq, until, MAC_SELECTION } from './harness.mjs'
import { defaultSeed, tasks } from './seeds.mjs'

group('MDXEditor 备注编辑器 —— emacs 键')

// ⚠️ `macKeys: true`——杀死环这一整族**只有 macOS 有默认键位**(shared/store.ts 里那段
//    `platform === 'darwin' ? {...} : {}`),非 mac 上 ⌃K/⌥D/⌃W/⌥W/⌃Y/⌥Y/⌥⌫ 全部
//    默认解绑。这台跑探针的机器是 Linux,不写这一句,下面每一条用例都会在「这一记键
//    压根没绑」上假红,而不是在真正被测的东西上。
const board = tasks()
board.tasks.push(...['t-mark', 't-case', 't-edge', 't-cross', 't-empty'].map((id) => ({ ...board.tasks[1], id, title: id })))
// MK12 要备注里本来就有代码块。
const CODE = '代码前面 before\n\n```js\nconst a = 1\nconst b = 2\n```\n\n代码后面 after\n\n最后一段 the end'
board.tasks.push(...['t-code-1', 't-code-2'].map((id) => ({ ...board.tasks[1], id, title: id, notes: CODE })))
const M = await launchApp({ macKeys: true, chromeArgs: MAC_SELECTION, seed: { ...defaultSeed(), 'tasks.json': board } })

// MK6 要证明"和别的输入框共用同一个环",别处挑的是草稿纸(`scratch.tsx`,⌥M b s):它自己接了
// 这一族键(`emacsCommandFor(e, 'scratch')` + `runEmacsInField`),不靠别的机制兜着。
// ⚠️ 叫出草稿纸走的是**主进程**的 leader 键路由(`⌥M` 是 before-input-event 这一层认的,
//    CDP 派发的键不经过那条路——同 command-probe.mjs 文件头那条规矩),必须用
//    `webContents.sendInputEvent`,不能用 `page.keyboard.press()`。这和文件头那条
//    "按键走 page.keyboard" 的规矩不矛盾:那条规矩说的是**杀死环命令本身**(Lexical 的
//    `KEY_DOWN_COMMAND`),叫出草稿纸这一步是另一件事(主进程的全局快捷键)。
const LEADER_DELAY = 150
await M.page.evaluate((d) => localStorage.setItem('selena.leaderDelayMs', String(d)), LEADER_DELAY)
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

async function pressLeader() {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
}
async function pressBare(keyCode, code) {
  await send({ type: 'keyDown', keyCode, code, modifiers: [] })
  await send({ type: 'keyUp', keyCode, code, modifiers: [] })
}
/** ⌥M b s —— 叫出草稿纸,焦点直接落在 `.scratch__ta` 上。 */
async function openPad() {
  await pressLeader()
  await M.page.waitForTimeout(LEADER_DELAY + 200)
  await pressBare('b', 'KeyB')
  await M.page.waitForTimeout(200)
  await pressBare('s', 'KeyS')
  await M.page.waitForTimeout(300)
}

const goto = (target) =>
  M.app.evaluate(({ BrowserWindow }, t) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.send('nav:goto', t)
    return true
  }, target)

const notesBody = () => M.page.locator('.tv-note .tv-mdx-body[contenteditable="true"]')
const notesText = () =>
  M.page.evaluate(() => document.querySelector('.tv-note .tv-mdx-body[contenteditable="true"]')?.textContent ?? '')
/** 剪下去的字当场进环,系统剪贴板晚一拍才写:先读走外来的那段再写(kill-ring.ts 的 outbox)。 */
const clip = async () => {
  await M.page.waitForTimeout(80)
  return M.app.evaluate(({ clipboard }) => clipboard.readText())
}
/** ⌃Y 要先去主进程读一次系统剪贴板才落字,按完当场读可能还是空的。等不到就照样往下走,由断言报实际值。 */
const pasted = (want) => until(async () => (await notesText()) === want, { timeout: 3000, interval: 30 }).catch(() => {})

/** 打断追加链,不依赖上一条用例收尾干不干净(见文件头)。 */
const breakChain = () => M.page.keyboard.press('Control+f')

/**
 * 每个种子待办的备注天生是空的(`seeds.mjs` 的 `t()` 没给 `notes` 字段)——用"切到一条
 * 还没用过的待办"当"清空备注"用,比退格清空可靠得多。
 *
 * ⚠️ **弃用过"退格 40 下清空"的写法**:真机跑过,MK3 起就开始出诡异的残留字符(比如该是
 * "hello world" 结果读到"hello world "多一个尾空格),猜测是 Lexical 自己的富文本结构
 * (段落/装饰节点)在"结构已经很浅但反复退格"这种边界情况下的协调时序问题——没有再深挖到
 * 根因,但既然种子本来就给了好些条互不相干的待办,绕开退格、每次需要"干净空白"就换一条
 * 待办,比继续跟这条时序坑纠缠更省事,也更贴近真实用户操作(用户也不会对着同一行猛按退格
 * 清屏,只会翻到别的待办)。
 */
const FRESH_TASK_IDS = ['t-overdue', 't-a', 't-b', 't-c', 't-d', 't-e', 't-repeat', 't-done', 't-mark', 't-case', 't-edge', 't-cross', 't-empty']
let freshCursor = 0
async function freshNotes() {
  if (freshCursor >= FRESH_TASK_IDS.length) throw new Error('FRESH_TASK_IDS 不够用了,加一个新种子待办')
  await goto({ kind: 'tasks', taskId: FRESH_TASK_IDS[freshCursor++] })
  await M.page.waitForSelector('.tv-detail .tv-fields-toggle', { timeout: 15_000 })
  await notesBody().click()
}

/** 切到一条空白待办、打上一段内容(空字符串就是单纯切过去,不打字)。 */
async function setNotes(text) {
  await freshNotes()
  if (text) await M.page.keyboard.type(text)
  await breakChain()
}

await check('MK1', '⌃K 在行首整行剪掉,写进系统剪贴板', async () => {
  await setNotes('第一行内容')
  await M.page.keyboard.press('Home')
  await M.page.keyboard.press('Control+k')
  eq(await notesText(), '', '⌃K 之后该是空行')
  eq(await clip(), '第一行内容', '剪贴板该是整行内容')
})

await check('MK2', '⌥D(kill-word)连按两次追加进同一条,顺序不反', async () => {
  const before = 'alpha beta gamma'
  await setNotes(before)
  await M.page.keyboard.press('Home')
  await M.page.keyboard.press('Alt+d')
  const after1 = await notesText()
  ok(before.endsWith(after1) && after1.length < before.length, `第一下 ⌥D 之后是「${after1}」,该是原文的一个后缀`)
  eq(await clip(), before.slice(0, before.length - after1.length), '第一下剪掉的那段该原样进剪贴板')

  await M.page.keyboard.press('Alt+d')
  const after2 = await notesText()
  ok(before.endsWith(after2) && after2.length < after1.length, `第二下 ⌥D 之后是「${after2}」,该比第一下更短、仍是原文后缀`)
  eq(
    await clip(),
    before.slice(0, before.length - after2.length),
    '两次 ⌥D 该追加成一条,合起来正好是被剪掉的那段前缀(顺序不反)'
  )
})

await check('MK3', '⌥⌫(backward-kill-word)从行尾剪一个词,顺序不反', async () => {
  const before = 'hello world'
  await setNotes(before)
  await M.page.keyboard.press('End')
  await M.page.keyboard.press('Alt+Backspace')
  const after = await notesText()
  ok(before.startsWith(after) && after.length < before.length, `⌥⌫ 之后是「${after}」,该是原文的一个前缀`)
  eq(await clip(), before.slice(after.length), '剪掉的那段(原文后半)该原样进剪贴板')
  // 没选中的 ⌃W 就是 ⌥⌫:接着剪,和上一段拼成一条。
  await M.page.keyboard.press('Control+w')
  eq(await notesText(), '', '没选中的 ⌃W 该往回再剪一个词')
  eq(await clip(), before, '接着剪的该拼在前面')
})

/**
 * 选中单行文字里的 `[from, to)`。全键盘走(Home + →N 下 + ⇧→(to-from)下),不搭
 * DOM Range——`setNotes`/本文件早先版本都踩过同一类坑:脚本立的 `Range` 和 Lexical
 * 自己内部那份选区不是一回事,后者靠浏览器的 `selectionchange` 事件才更新
 * (`Lexical.dev.mjs` 的 `onDocumentSelectionChange`,注册在 `documentSelectionChange`
 * 那个按 document 去重的监听器上)——而 `selectionchange` 相对触发它的按键**是异步的**
 * (MDN 原话也是这样,`setDOMSelectionBaseAndExtent` 那段源码注释也提了一句
 * "this will trigger a selectionchange event, although it will be asynchronous")。
 *
 * ⚠️ 光按完方向键就立刻发杀死环快捷键,读到的可能还是 Lexical **上一次**同步进来的选区
 * (真机复现过:`window.getSelection().toString()` 已经是对的,但 `$getSelection()`
 * 在 Lexical 内部还没追上,`⌥W`/`⌃W` 里 `isCollapsed()` 判成 true,当成没选中)。
 * 方向键之后补一个 `waitForTimeout`——不是随手安神,是特意让出一整个宏任务
 * (`selectionchange` 走的是浏览器任务队列,不是微任务,`awaitedPromise` 那种微任务级的
 * 等待让不出这个队列),等 Lexical 自己的监听器先把 `$getSelection()` 更新完。
 */
async function selectRange(from, to) {
  await M.page.keyboard.press('Home')
  for (let i = 0; i < from; i++) await M.page.keyboard.press('ArrowRight')
  for (let i = 0; i < to - from; i++) await M.page.keyboard.press('Shift+ArrowRight')
  await M.page.waitForTimeout(50)
}

await check('MK4', '⌥W(kill-ring-save)只复制不删;⌃W(kill-region)复制且删', async () => {
  const before = 'select this text'
  const from = before.indexOf('this')
  const to = from + 'this'.length

  await setNotes(before)
  await selectRange(from, to)
  await M.page.keyboard.press('Alt+w')
  eq(await notesText(), before, '⌥W 之后正文不该变')
  eq(await clip(), 'this', '⌥W 该把选中的那段复制进剪贴板')

  await breakChain()
  await selectRange(from, to)
  await M.page.keyboard.press('Control+w')
  eq(await notesText(), 'select  text', '⌃W 之后选中那段该被删掉')
  eq(await clip(), 'this', '⌃W 也该把删掉的那段写进剪贴板')
})

await check('MK5', '⌥Y(yank-pop)把刚粘的那条换成再上一条,不反序', async () => {
  await setNotes('one two')
  await selectRange(0, 3) // "one"
  await M.page.keyboard.press('Control+w')
  await breakChain()

  await setNotes('one two')
  await selectRange(4, 7) // "two"
  await M.page.keyboard.press('Control+w')
  // 此刻环头是 "two",再上一条是 "one"(两次 ⌃W 中间隔了一次 breakChain,不会追加成一条)。

  await setNotes('')
  await M.page.keyboard.press('Control+y')
  await pasted('two')
  eq(await notesText(), 'two', '⌃Y 该粘出环头(最近一次剪的 "two")')

  await M.page.keyboard.press('Alt+y')
  eq(await notesText(), 'one', '⌥Y 该把刚粘的换成再上一条("one")')
})

await check('MK6', '★ 和草稿纸(scratch)共用同一个环:纸上 ⌃W 剪,备注里 ⌃Y 粘得出来', async () => {
  await openPad()
  const ta = M.page.locator('.scratch__ta')
  await ta.fill('') // 上一轮探针可能在纸上留过字(收起不丢弃,见 scratch.tsx)——先清空。
  await M.page.keyboard.type('EXTRABIT')
  await M.page.keyboard.press('Home')
  await M.page.keyboard.press('Shift+End')
  await M.page.keyboard.press('Control+w')
  eq(await ta.inputValue(), '', '草稿纸里 ⌃W 该把刚打的那段剪掉')
  eq(await clip(), 'EXTRABIT', '剪掉的那段该进系统剪贴板')

  // ⚠️ 收起草稿纸的 Esc 也得走 `sendInputEvent`,不能用 `page.keyboard.press()`——
  //    同 command-probe.mjs C19 的规矩:这一下走的是主进程那条全局取消路由,CDP 派发的
  //    键到不了 `before-input-event`,`page.keyboard.press('Escape')` 会悄悄什么都不发生
  //    (纸永远不收,后面 `notesBody().click()` 会被这张纸的遮罩一直挡到超时)。
  //
  // ⚠️ **这儿真机按两下**——不是保险起见:`cancel-stack.ts` 的分级取消里,待办详情面板
  // 是 `SUBPANEL`(35),草稿纸是 `PANEL`(30),`fireCancel()` 按数字从大到小(越内层
  // 越先试)。草稿纸盖在详情面板上面这个事实,分级取消完全不知道——它只认那张静态的
  // 数字表,不认谁在视觉上盖着谁。于是纸开着的时候按 Esc,第一下先让 `tasks.tsx` 的
  // `SUBPANEL` 那条(`select(null)`)抢答,把待办详情收起来(选中态清空);纸自己那条
  // `PANEL` 级的 `onClose` 根本没轮到。真机试出来的:这是这个仓库里**已经存在**的一个
  // bug(和这次的杀死环无关,详情面板的 `SUBPANEL` 档位在 2026-09-07 就有了),不是这次
  // 改动引入的,也不是这次要顺手修的东西——按两下绕过去就够验证杀死环本身了。
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await M.page.waitForTimeout(250)
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: [] })
  await M.page.waitForTimeout(250)

  await setNotes('')
  await M.page.keyboard.press('Control+y')
  await pasted('EXTRABIT')
  eq(await notesText(), 'EXTRABIT', '备注编辑器里 ⌃Y 该粘出草稿纸刚剪掉的那段——同一个环')
})

await check('MK7', '⌃⎵ 放 mark 之后 ⌃F 拉出选区,紧跟着的 ⌃W 剪得到', async () => {
  await setNotes('one two')
  await M.page.keyboard.press('Home')
  await M.page.waitForTimeout(50) // 同 selectRange:等 Lexical 追上方向键
  await M.page.keyboard.press('Control+Space')
  // ⌃F 和 ⌃W 之间**不等** —— 拉选区那一步自己读回来,不靠异步的 `selectionchange`,这儿钉的就是它。
  for (let i = 0; i < 3; i++) await M.page.keyboard.press('Control+f')
  await M.page.keyboard.press('Control+w')
  eq(await notesText(), ' two', '该只剩 mark 到光标之外的那段')
  eq(await clip(), 'one', '剪掉的该是 mark 到光标那段')
})

await check('MK8', '⌥F 按词走、⌥U 变大写,⌃/ 退回去,⌃⇧/ 再做一遍', async () => {
  await setNotes('one two')
  await M.page.keyboard.press('Home')
  await M.page.waitForTimeout(50)
  await M.page.keyboard.press('Alt+f')
  await M.page.keyboard.press('Alt+u')
  eq(await notesText(), 'one TWO', '⌥U 该只改光标后面那个词')
  await M.page.keyboard.press('Control+/')
  eq(await notesText(), 'one two', '⌃/ 该退回改大写之前')
  await M.page.keyboard.press('Control+Shift+/')
  eq(await notesText(), 'one TWO', '⌃⇧/ 该把那一步再做一遍')
})

await check('MK9', '★ mark 在行中间,⌃E 选到行尾、接着 ⌃A 改选到行首 —— mark 还是那一处', async () => {
  // Mac 上浏览器自己的规矩是「选着一段再走到行首 / 行尾,只把那段往外撑」,照它走 ⌃A 会选中整行。
  const picked = () => M.page.evaluate(() => String(getSelection()))
  await setNotes('one two')
  await M.page.keyboard.press('Home') // 没放 mark 时 ⌃A ⌃F 归浏览器:Linux 上一个是全选、一个没反应
  for (let i = 0; i < 3; i++) await M.page.keyboard.press('ArrowRight')
  await M.page.waitForTimeout(50) // 同 selectRange:等 Lexical 追上方向键
  await M.page.keyboard.press('Control+Space')
  await M.page.keyboard.press('Control+e')
  eq(await picked(), ' two', '⌃E 选到行尾')
  await M.page.keyboard.press('Control+a')
  eq(await picked(), 'one', '接着 ⌃A 只选行首到 mark')
  await M.page.keyboard.press('Control+w')
  eq(await notesText(), ' two', '⌃W 剪掉的就是那一段')
})

await check('MK10', '★ 选着时 ⌃P 一步跨过 mark 到上一段,⌃W 剪掉的是跨过去的那段', async () => {
  await setNotes('one two\nthree four')
  await M.page.keyboard.press('Home')
  for (let i = 0; i < 3; i++) await M.page.keyboard.press('ArrowRight')
  await M.page.waitForTimeout(50)
  await M.page.keyboard.press('Control+Space')
  await M.page.keyboard.press('Control+e')
  await M.page.keyboard.press('Control+p')
  const at = await M.page.evaluate(() => {
    const s = getSelection()
    return { picked: String(s).replace(/\s/g, ''), text: s.focusNode.textContent, off: s.focusOffset }
  })
  eq(at, { picked: 'thr', text: 'one two', off: 7 }, '光标到上一段末尾,选着的是中间那段')
  await M.page.keyboard.press('Control+w')
  eq(await notesText(), 'one twoee four', '⌃W 之后剩下的')
  eq(await M.page.evaluate(() => document.querySelectorAll('.tv-note .tv-mdx-body p').length), 1, '两段并成一段')
})

await check('MK11', '★ 标记就在光标这儿时按 ⌃W:一个字不剪,只把标记收起来', async () => {
  await setNotes('one two')
  await M.page.keyboard.press('End')
  await M.page.waitForTimeout(50)
  await M.page.keyboard.press('Control+Space')
  await M.page.keyboard.press('Control+w')
  eq(await notesText(), 'one two', '第一下 ⌃W 不剪')
  await M.page.keyboard.press('Control+w')
  eq(await notesText(), 'one ', '标记收起来之后,再按一下才往回剪一个词')
})

await check('MK12', '★ 标记挨着代码块:⌃A 再 ⌃N 先停在标记上,接着打字不碰代码块;再按一下到下一段', async () => {
  /** 打开那条备注,点到「代码后面」的第 4 个字后头,放 mark,⌃A ⌃N。 */
  const start = async (taskId) => {
    await goto({ kind: 'tasks', taskId })
    await until(() => M.page.evaluate(() => !!document.querySelector('.tv-note .tv-mdx-body .cm-editor')), { label: '代码块画出来' })
    const at = await M.page.evaluate(() => {
      const root = document.querySelector('.tv-note .tv-mdx-body[contenteditable="true"]')
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = w.nextNode(); n; n = w.nextNode())
        if (n.data === '代码后面 after') {
          n.parentElement.scrollIntoView({ block: 'center' })
          const r = document.createRange()
          r.setStart(n, 4)
          const b = r.getClientRects()[0]
          return { x: b.left + 0.5, y: b.top + b.height / 2 }
        }
    })
    await M.page.mouse.click(at.x, at.y)
    await M.page.waitForTimeout(80) // 同 selectRange:等 Lexical 追上
    await M.page.keyboard.press('Control+Space')
    await M.page.keyboard.press('Control+a')
    eq((await ends()).focus, ['代码后面 after', 0], '前提:⌃A 到这一段的开头')
    await M.page.keyboard.press('Control+n')
  }
  const ends = () =>
    M.page.evaluate(() => {
      const s = getSelection()
      return { focus: [s.focusNode.textContent, s.focusOffset], anchor: [s.anchorNode.textContent, s.anchorOffset] }
    })
  const paras = () => M.page.evaluate(() => [...document.querySelectorAll('.tv-note .tv-mdx-body > p')].map((p) => p.textContent))
  const hasCode = () => M.page.evaluate(() => document.querySelector('.tv-note .tv-mdx-body .cm-editor')?.textContent.includes('const a = 1') ?? false)

  await start('t-code-1')
  eq(await ends(), { focus: ['代码后面 after', 4], anchor: ['代码后面 after', 4] }, '停在标记上')
  await M.page.keyboard.type('x')
  await M.page.waitForTimeout(80)
  eq([await paras(), await hasCode()], [['代码前面 before', '代码后面x after', '最后一段 the end'], true], '字打在标记那儿,代码块还在')

  await start('t-code-2')
  await M.page.keyboard.press('Control+n')
  const past = await ends()
  eq([past.focus[0], past.anchor], ['最后一段 the end', ['代码后面 after', 4]], '再按一下到下一段,另一头还在标记')
  await M.page.keyboard.press('Control+w')
  await M.page.waitForTimeout(80)
  eq(await hasCode(), true, '⌃W 剪的是中间那段,代码块还在')
})

await M.app.close()
process.exit(report() ? 0 : 1)
