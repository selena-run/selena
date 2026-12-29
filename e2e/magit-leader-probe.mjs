// 「⌥M g s 到底弹不弹 magit」—— 用户 2026-08-16 报的:**右侧面板关着**的时候按这一串,
// 右侧面板确实开了、左列也切到了代码库管理,但停在经典 SCM 面板上,magit 那层没出来。
//
// ★★ 2026-08-17 这支的 L3 **反过来了一半**。用户报了同一条路上的第二个毛病:「若右侧面板
//    没有打开,会先打开右侧面板,我希望的是无论右侧面板是否打开都直接打开 magit 面板」。
//    于是 magit 那一层从 EditorPane 里提到了 App 根(editor/magit-overlay.tsx),⌥M g s 现在
//    **一个字都不碰右侧面板** —— 所以 L3 里原先那两条「右侧面板开了 / 左列切到 git 了」
//    (当时标着"这一半用户说是好的")现在正是**要断言它们没发生**的东西。
//    ⚠️ 这不是把断言放松:两条从 `ok(…)` 改成 `ok(!…)`,数量一条没少。谁要是把 magit 挪回
//       任何一块 pane 里面,这两条当场红。
//
// 为什么单开一支:这条路要在**面板还没挂载**的状态下按键,而现成那几支(git-panel / magit)
// 开头第一件事就是把编辑器点开、等 `.editor[data-project=…]` 出现 —— 它们量的是"挂好之后
// 怎么用",而这次坏的恰恰是"从没挂过的那一次"。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/magit-leader-probe.mjs
//
// ⚠️ 这里**刻意不设** `SELENA_E2E_FOREGROUND` —— 2026-08-17 建这支时从 close-window-probe
//    抄来过一行,但那支要前台是因为 close 守卫在 BACKGROUND_MODE 下直接 return;这支全程只用
//    `webContents.sendInputEvent` + DOM 断言,后台模式一样走得通(toolbar-probe 是同一手法的
//    先例)。留着那行的代价是每跑一次就在人正在工作的桌面上弹一扇窗、抢一次焦点。
//    实测:去掉之后 4/4 照旧绿。

import { execFileSync } from 'child_process'
import { launchApp, api, group, check, report, ok, eq, sleep, until } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

/** magit 那一层(2026-08-17 起是 `.panes` 的直接子节点,不再 portal)。 */
const MAGIT = '.magit-overlay__panel'
/** 经典 SCM 面板(同一块区域的另一档界面)。 */
const CLASSIC = '.gitpanel__section'
/** which-key 面板 —— 用来确认前缀键真的进了等待态。 */
const WHICHKEY = '.whichkey'
/** 左列切到代码库管理时才有的那个类(editor/index.tsx:1452)。treeMode 没有 data 属性可读。 */
const TREE_GIT = '.editor__tree--split'

group('⌥M g s:右侧面板关着的时候,magit 弹不弹')

const G = gitProject()
// 工作区本来就是脏的(seed 造的)。确认一下:「magit 没弹」和「压根没改动可看」得分得清,
// 而「g s 没动暂存区」这句话,也只有在真有东西可暂存的时候才算数。
const status = execFileSync('git', ['status', '--porcelain'], { cwd: G.dir, encoding: 'utf8' })
console.log(`   仓库改动: ${JSON.stringify(status.trim().split('\n').slice(0, 4))}`)
/** 仓库此刻的样子(暂存区 + 工作区各是什么状态)。⌥M g s 前后必须一字不差。 */
const repoNow = () => execFileSync('git', ['status', '--porcelain'], { cwd: G.dir, encoding: 'utf8' })

  // 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': G.registry,
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pG'])))
// ★ **故意把那个逃生阀设上。** 2026-08-16 之前 `selena.gitUi === 'classic'` 会把 magit
//   一票否决掉 —— 它不进设置页、不进 PersistedState、不写进文档,被设上之后人永远查不出
//   自己为什么按不出 magit(用户报的就是这个形状)。删掉它之后这一行就成了回归闸:
//   有人把它加回来,下面 L3 当场红。
await api(M.page, () => localStorage.setItem('selena.gitUi', 'classic'))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(600)

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)

/** 发一记键(keyDown + keyUp)。modifiers 省略 = 裸键。 */
const press = async (code, keyCode, modifiers = []) => {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(150)
}

/** 此刻屏幕上这三块各在不在。 */
const shot = () =>
  M.page.evaluate(
    ([magit, classic, wk, treeGit]) => ({
      magit: !!document.querySelector(magit),
      classic: !!document.querySelector(classic),
      whichkey: !!document.querySelector(wk),
      // 右侧面板本身开没开 —— 用户描述里"右侧面板中的 git"指的就是它。
      editor: !!document.querySelector('.editor'),
      treeGit: !!document.querySelector(treeGit)
    }),
    [MAGIT, CLASSIC, WHICHKEY, TREE_GIT]
  )

await check('L0', '起手:右侧面板是关着的(这正是用户报的那个起始状态)', async () => {
  const s = await shot()
  console.log(`   起手: ${JSON.stringify(s)}`)
  ok(!s.editor, '右侧面板没开')
  ok(!s.magit, 'magit 没开')
})

await check('L1', '⌥M ⇒ 前缀键进等待态,which-key 面板出来', async () => {
  await press('KeyM', 'm', ['alt'])
  await sleep(300)
  const s = await shot()
  console.log(`   ⌥M 之后: ${JSON.stringify(s)}`)
  ok(s.whichkey, 'which-key 面板出来了(没出来的话后面两记压根不是 leader 的后续键)')
})

await check('L2', '⌥M g ⇒ 下沉到代码库那一组', async () => {
  await press('KeyG', 'g')
  await sleep(300)
  const s = await shot()
  console.log(`   g 之后: ${JSON.stringify(s)}`)
  ok(s.whichkey, '还在等待态(g 是一个组,不是终点)')
})

await check('L3', '★★ ⌥M g s ⇒ magit 那一层必须弹出来', async () => {
  await press('KeyS', 's')
  // 面板是懒挂载的(Suspense + 动态 import),再加上 magit 自己 0.18s 的入场 —— 给足时间。
  await sleep(1500)
  const s = await shot()
  console.log(`   s 之后: ${JSON.stringify(s)}`)

  // ★ 落点该是 magit,不是经典面板。
  //   ⚠️ 这一条是在**逃生阀被设上**的前提下跑的(见上面那句 setItem)—— 键盘明确按的是
  //      magit 的键位,一个看不见的 localStorage 键不该把它一票否决掉。
  ok(s.magit, `magit 那一层没弹出来 —— 停在经典面板上了(classic=${s.classic})`)
  // ★★ 2026-08-17 用户那条:「无论右侧面板是否打开都直接打开 magit 面板」。这两条量的是
  //     **副作用一件都没发生** —— 右侧面板还是关着的,所以左列那个 git 档压根不存在。
  //     `q` 退出之后人就回到按之前的样子(emacs 的 magit-mode-bury-buffer 语义)。
  ok(!s.editor, `右侧面板不该被顺手打开(editor=${s.editor})`)
  ok(!s.treeGit, `左列那个 git 档不该被切(treeGit=${s.treeGit})`)
  // 经典面板同理:它长在右侧面板里,右侧面板没开就不该有。这一条是上面两条的独立复核 ——
  // 它认的是另一个选择器(`.gitpanel__section`),不靠 `.editor` 那一个判据。
  ok(!s.classic, `经典 SCM 面板不该被挂出来(classic=${s.classic})`)
  // ★★ 只是打开来看:和 Spacemacs 的 `SPC g s` 一样,一个字都不许动仓库。
  eq(repoNow(), status, '⌥M g s 之后仓库状态不该变 —— 变了就是它顺手暂存了东西')
})

await check('L4', '★★ 已经开着时再按一次 ⌥M g s:还在状态页上,照样不动仓库', async () => {
  await press('KeyM', 'm', ['alt'])
  await sleep(300)
  await press('KeyG', 'g')
  await press('KeyS', 's')
  await sleep(1000)
  const s = await shot()
  ok(s.magit, 'magit 还该开着')
  ok(await M.page.evaluate(() => !!document.querySelector('.mg-pane--status.is-on')), '键盘该停在状态那一屏')
  eq(repoNow(), status, '再按一次也不该动仓库')
})

// 和 g s 只差一个 ⇧,落点却是动仓库的那条(Spacemacs 的 `SPC g S`)—— 所以这一趟量两头:
// 问的时候一个字都没动,答了才动、而且只动答的那个。从 magit **没挂载**起跳:命令到得比状态页早。
await check('L4b', '★★ magit 没开着时按 ⌥M g S:状态页起来、接着问暂存哪些;答了 long.ts 就只暂存它', async () => {
  const ask = () => M.page.evaluate(() => document.querySelector('.minibuf__prompt')?.textContent ?? '')
  await M.page.locator('.mg-row').first().click()
  await M.page.keyboard.press('q')
  await until(async () => !(await shot()).magit, { label: 'q 把 magit 收掉' })
  await press('KeyM', 'm', ['alt'])
  await sleep(300)
  await press('KeyG', 'g')
  await press('KeyS', 's', ['shift'])
  await until(async () => (await ask()) !== '', { timeout: 10_000, label: '底栏问暂存哪些' })
  ok((await ask()).startsWith('Stage file'), `问的该是暂存哪些(实际「${await ask()}」)`)
  ok((await shot()).magit, '状态页该在底下')
  eq(repoNow(), status, '还没答,仓库不该动')
  await M.page.keyboard.type('long.ts')
  await M.page.keyboard.press('Enter')
  const staged = () => execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: G.dir, encoding: 'utf8' }).trim()
  await until(() => staged() !== '', { timeout: 10_000, label: '暂存落到仓库里' })
  await sleep(500)
  eq(staged(), 'long.ts', '只暂存答的那个')
  // 后面几条还要拿起手那份样子核对。
  execFileSync('git', ['reset', '-q'], { cwd: G.dir })
  eq(repoNow(), status, '放回原样')
})

// ⌃X 站在 magit 里归它自己(分窗、切 buffer 都是 C-x 开头);它键表里没有的串由它交回主进程。
// 必须真键盘:让路发生在主进程的 before-input-event,交回来走的是一次 IPC,单测各只看得见半边。
await check('L5', '★★ 站在 magit 里按 ⌃X 2:是 magit 分窗,不是 Selena 的前缀面板', async () => {
  const panes = () => M.page.evaluate(() => document.querySelectorAll('.mg-pane').length)
  const before = await panes()
  await press('KeyX', 'x', ['control'])
  await sleep(300)
  ok(!(await shot()).whichkey, '⌃X 不该进 Selena 自己的等待态')
  await press('Digit2', '2')
  await sleep(300)
  eq(await panes(), before + 1, '该多出一块窗格')
})

await check('L6', '★★ magit 不认的 ⌃X ⌃F:照样打开「找文件」', async () => {
  await press('KeyX', 'x', ['control'])
  await press('KeyF', 'f', ['control'])
  await sleep(800)
  ok(await M.page.evaluate(() => !!document.querySelector('.helm')), '找文件没开出来')
  eq(repoNow(), status, '一路下来仓库不该有变化')
})

// 收尾。report() 只统计,既不关应用也不退进程。
await M.app.close().catch(() => {})
process.exit(report() ? 0 : 1)
