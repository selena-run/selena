// 输入框的「放大」(照微信那颗角标)+「⌘⏎ 换行」(照主流 IM 的约定)—— 在**真实应用**里
// 验四个状态、两条收起的路(右键 / ⌘E),Esc 失焦,和不用展开就能换行的那记键。
// 跑法:node e2e/build-if-stale.mjs && node e2e/composer-big-probe.mjs
//
// **零 token**:model-config 指着 DEAD_GATEWAY(seeds.mjs),CB10 那一记发送只到"提问气泡
// 落进时间线"为止,后面连不上任何模型。而"气泡有没有落下来"恰恰就是这条测试要的全部。
//
// 单测(src/renderer/src/composer-expand.test.tsx)钉的是那一格共享状态和三句提示的派生;
// 钉不住的恰恰是这个功能的全部手感,而且每一条的坏法都**不报错**:
//
//  ① 「展开后回车换行」。它要走 textarea 的 onKeyDown → eventSignature → 和 kbNow['send']
//     比 → 让路。链上任何一环错了,症状是**按回车把半句话发出去了** —— 一条发出去的消息
//     收不回来,而这正是微信这个设计要防的事。jsdom 里没有真的按键分发,量不到。
//  ② 「Esc 让输入框失焦」(2026-12-15 起;此前 Esc 是收起放大态)。它是 textarea onKeyDown 里的
//     兜底,排在取消链(捕获阶段的 window 监听)之后、@候选列表那支之后 —— "谁先吃掉这一记
//     Esc"只有真 DOM 里才成立。坏法:Esc 又把框收起来了 / 焦点还留在框里,都不报错。
//  ③ 「右键收起」拦的是 contextmenu 的默认动作,收起态又必须**不拦**(那时右键得是系统菜单)。
//  ④ 常态那颗角标必须**几乎看不见**、鼠标停上去必须换成明确的图标。两者是靠 CSS 的 opacity
//     叠着换的 —— 选择器写错(比如把 hover 挂在 span 上)不会有任何报错,只会让这颗角标
//     永远停在淡的那一版:功能在,但没人看得出它能按。
//  ⑤ 常态那道弧必须**和框的右上圆角同心贴合**(CB1b)。它是 border 画的、半径写成
//     `calc(var(--r-md) - 1px)` —— 谁哪天动了框的圆角、或者把它挪回居中,视觉上就是
//     "一道漂在角边上的弧",而 CSS 不会为此报任何错。第一版就是这么错的(用户看图指出)。
//  ⑥ 「收起态下 ⌘⏎ 也能换行」(CB11,2026-09-10 补)。和 ①同一种坏法:链上判错一步,
//     症状同样是"半句话发出去了",jsdom 里同样量不到。
//  ⑦ 「折叠态 + 框空着按发送键**不再**展开」(CB12,2026-12-15 改)。展开的键盘入口只剩 ⌘E
//     (CB15-17);这条钉的是那条旧改派真删干净了 —— 留着的话空框回车框会突然变高。
//  ⑧ 「⌘⇧⏎ 不管展没展开都能发送、发完自动折叠」(CB13,2026-09-15 补)。和 ①⑥同一种坏法:
//     链上排错位置(forceSend 分支必须排在 `swallowSend` 吞回车之前,不然放大态下这记键
//     会被误吞成换行),症状同样是"按了却没发出去",jsdom 里同样量不到。自动折叠那半句
//     (`handleSend`/`confirmResend` 里那行 `setComposerBig(false)`)反过来是"该收却没收"——
//     两种坏法都不报错,只有真发一条、真看 `.chat__input` 的 class 才量得出来。
//
// ⚠️ CB10(真发一条)刻意放在后半:发送会把这条会话推进 running、并在连不上网关之后留下
//    错误态。它不该影响前面任何一条的判据。CB11 排在 CB10 之后,借用它已经确认过的
//    「收起态」起点,不用再重开一次会话。CB12/CB13 接着 CB11 的收起态继续走。

import { check, eq, group, launchApp, ok, report, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('输入框放大 · 微信那颗角标(CB1-CB17,含 CB1b)')

const P = projects()

const mkTab = (id, title) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'pA',
  sessionId: null,
  log: []
})

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      // 两条会话:放大态是**所有会话共用一格**,一条会话测不出这件事(CB5)。
      tabs: [mkTab('t1', '对话 1'), mkTab('t2', '对话 2')],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.chat__input[data-active="true"]', { timeout: 20_000 })

/** 当前这条会话的输入框。每个会话各有一份真实 textarea,靠 data-active 挑出台上那个。 */
const input = () => page.locator('.chat__input[data-active="true"]')
/** 台上那份输入区右上角的角标(`.composer__box` 是它的定位锚)。 */
const badge = () => page.locator('.composer__box:has(.chat__input[data-active="true"]) .composer__grow')
const isBig = () => page.locator('.chat__input[data-active="true"].is-big').count().then((n) => n > 0)
const value = () => page.evaluate(() => document.querySelector('.chat__input[data-active="true"]')?.value ?? null)
const height = () =>
  page.evaluate(() =>
    Math.round(document.querySelector('.chat__input[data-active="true"]').getBoundingClientRect().height)
  )
/**
 * 常态那道弧和输入框右上圆角的**几何关系** —— 这是"同心"唯一量得出来的判据。
 *
 * 弧是用 border 画的(不是图标),于是几个数就能钉死它:两个方向的内缩量必须相等
 * (否则弧是斜着偏出去的),而它的圆角必须正好等于`框的圆角 - 内缩量` —— 这就是同心。
 * 内缩量本身还得留出一道看得见的缝(贴死在边框上就读成"边框加粗了",见 styles.css)。
 */
const cornerFit = () =>
  page.evaluate(() => {
    const box = [...document.querySelectorAll('.composer__box')].find(
      (b) => b.querySelector('.chat__input[data-active="true"]') !== null
    )
    const ta = box.querySelector('.chat__input[data-active="true"]')
    const arc = box.querySelector('.composer__grow-idle')
    const t = ta.getBoundingClientRect()
    const a = arc.getBoundingClientRect()
    const cs = getComputedStyle(arc)
    const px = (v) => Math.round(parseFloat(v) * 100) / 100
    return {
      dTop: Math.round((a.top - t.top) * 100) / 100,
      dRight: Math.round((t.right - a.right) * 100) / 100,
      arcR: px(cs.borderTopRightRadius),
      taR: px(getComputedStyle(ta).borderTopRightRadius),
      w: px(cs.borderTopWidth)
    }
  })
/** 那两枚叠着的东西此刻各自的不透明度:{ idle: 常态那道淡弧, hot: hover 的 ⤢/⤡ }。 */
const glyphAlpha = () =>
  page.evaluate(() => {
    const box = [...document.querySelectorAll('.composer__box')].find(
      (b) => b.querySelector('.chat__input[data-active="true"]') !== null
    )
    const read = (sel) => Number(getComputedStyle(box.querySelector(sel)).opacity)
    return { idle: read('.composer__grow-idle'), hot: read('.composer__grow-hot') }
  })
/** 点第 i 个会话标签(点标题,别点到 ×)。 */
const switchTo = (i) => page.click(`.pane--chat .tabbar .tab >> nth=${i} >> .tab__title`)
/** 两枚图标的对调有 --dur-1 的转场;量之前先让它跑完,否则读到的是半路的值。 */
const settleGlyphs = () => sleep(300)
/** 焦点此刻是不是台上那份输入框。 */
const inputFocused = () =>
  page.evaluate(() => document.activeElement === document.querySelector('.chat__input[data-active="true"]'))

let collapsedH = 0

await check('CB1', '图1 · 常态:角标在那儿,但淡到几乎看不见', async () => {
  eq(await badge().count(), 1, '台上的角标个数')
  ok(!(await isBig()), '开局是收起态')
  const a = await glyphAlpha()
  ok(a.idle > 0 && a.idle <= 0.4, `常态那道弧看得见但很淡(实际 ${a.idle})`)
  eq(a.hot, 0, 'hover 那枚图标此刻完全透明')
  collapsedH = await height()
  ok(collapsedH > 0, `收起态框高(实际 ${collapsedH}px)`)
})

await check('CB1b', '★ 那道弧和框的右上圆角同心,而且留着一道看得见的缝', async () => {
  const f = await cornerFit()
  // 两个方向缩一样多 —— 不等就是斜着偏出去,那正是"贴歪了"的样子。
  eq(f.dTop, f.dRight, `两个方向的内缩量(上 ${f.dTop}px / 右 ${f.dRight}px)`)
  // 同心的充要条件。写死数字会跟 --r-md 脱钩,所以拿框自己的圆角减去实测的内缩量来比。
  eq(f.arcR, f.taR - f.dTop, `弧的圆角(框的是 ${f.taR}px,内缩 ${f.dTop}px)`)
  // 那道缝:1px(= 只避开边框)时和圆角紧挨着,整段读成"边框在这儿加粗了" —— 返工过一次。
  ok(f.dTop >= 3, `离框边的距离够读出"这儿另有个东西"(实际 ${f.dTop}px)`)
  eq(f.w, 2, '弧的粗细')
})

await check('CB2', '图2 · 鼠标停到角标上:换成明确的展开图标,提示说的是「换行」', async () => {
  await badge().hover()
  await settleGlyphs()
  const a = await glyphAlpha()
  eq(a.hot, 1, 'hover 图标已经全不透明')
  eq(a.idle, 0, '常态那道弧让位')
  const tip = await badge().getAttribute('title')
  ok(tip.includes('展开') && tip.includes('换行'), `角标提示(实际「${tip}」)`)
  ok(tip.includes('Enter'), `提示点名了发送键(默认就是回车)(实际「${tip}」)`)
})

await check('CB3', '图3 · 点一下就展开:框变高,占位符原地把回车的新意思讲出来', async () => {
  await badge().click()
  ok(await isBig(), '进了放大态')
  const h = await height()
  ok(h > collapsedH * 1.5, `框真的高了(收起 ${collapsedH}px → 放大 ${h}px)`)
  const ph = await input().getAttribute('placeholder')
  ok(ph.includes('换行') && ph.includes('右键'), `占位符(实际「${ph}」)`)
  ok(!ph.includes('Esc'), `占位符不再说 Esc 能收起(实际「${ph}」)`)
  const tip = await badge().getAttribute('title')
  ok(tip.includes('收起') && tip.includes('发送'), `角标提示翻了面(实际「${tip}」)`)
})

await check('CB4', '图4 · 鼠标移开:只剩那道淡弧,但框还是放大的', async () => {
  // 移到时间线上去 —— 一个确实不在角标上的地方。
  await page.locator('.chat__body').hover()
  await settleGlyphs()
  const a = await glyphAlpha()
  eq(a.hot, 0, 'hover 图标缩回去了')
  ok(a.idle > 0, `那道淡弧回来了(实际 ${a.idle})`)
  ok(await isBig(), '放大态没被鼠标移开影响')
})

await check('CB5', '★ 放大态下回车**只换行**,一个字都发不出去', async () => {
  await input().click()
  await input().fill('第一行')
  await page.keyboard.press('Enter')
  await page.keyboard.type('第二行')
  eq(await value(), '第一行\n第二行', '输入框里的正文')
  // 真发出去的话:输入框会被清空、时间线上会多一条提问气泡。两条都不许发生。
  eq(await page.locator('.msg--user').count(), 0, '时间线上的提问条数')
})

await check('CB6', '★ 放大是所有会话共用的一格 —— 切个标签,对话区不会忽高忽低', async () => {
  await switchTo(1)
  await page.waitForFunction(
    () => document.querySelector('.chat__input[data-active="true"]')?.value === '',
    undefined,
    { timeout: 10_000 }
  )
  ok(await isBig(), '切过去的那条也是放大态')
  await switchTo(0)
  await page.waitForFunction(
    () => document.querySelector('.chat__input[data-active="true"]')?.value?.startsWith('第一行') === true,
    undefined,
    { timeout: 10_000 }
  )
  eq(await value(), '第一行\n第二行', '切回来草稿还在(放大态没把它冲掉)')
})

await check('CB7', '右键收起(占位符上写着的第一条路)', async () => {
  await input().click({ button: 'right' })
  ok(!(await isBig()), '回到收起态')
})

await check('CB8', '★ 放大态下 Esc 只让输入框失焦,不收起(2026-12-15 用户定的)', async () => {
  await badge().click()
  ok(await isBig(), '先展开')
  await input().click()
  // 自己写一段,不借 CB5 的草稿:CB6 红在切回之前时,这里站的是另一条空会话。
  await input().fill('写到一半\n第二行')
  ok(await inputFocused(), '前提:焦点在输入框里')
  await page.keyboard.press('Escape')
  ok(!(await inputFocused()), 'Esc 之后焦点离开了输入框')
  ok(await isBig(), '框还是放大的 —— 收起归 ⌘E / 右键')
  eq(await value(), '写到一半\n第二行', '正文原样')
})

await check('CB9', '★ @候选列表开着时那记 Esc 归列表 —— 焦点不许跟着丢', async () => {
  ok(await isBig(), '接着 CB8 的放大态')
  await input().click()
  await input().fill('看看 @notes')
  await page.waitForSelector('.mention__menu', { timeout: 15_000 })
  await page.keyboard.press('Escape')
  eq(await page.locator('.mention__menu').count(), 0, '这一记 Esc 收掉了候选列表')
  ok(await inputFocused(), '焦点还在输入框里(它该由下一记 Esc 离开)')
  await page.keyboard.press('Escape')
  ok(!(await inputFocused()), '再来一记才失焦')
  ok(await isBig(), '两记 Esc 下来框始终是放大的')
  // 给 CB10 留收起态起点。
  await input().click({ button: 'right' })
  ok(!(await isBig()), '右键收起')
})

await check('CB10', '★ 收起之后回车立刻恢复成发送', async () => {
  await input().click()
  await input().fill('这条要真发出去')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.msg--user').length > 0, undefined, { timeout: 15_000 })
  eq(await value(), '', '发完输入框清空了')
})

await check('CB11', '★ 收起态下 ⌘⏎ 也能换行 —— 不用先展开输入框(IM 那个约定,用户 2026-09-10 要的)', async () => {
  ok(!(await isBig()), '开局仍是收起态(CB10 收尾时没展开)')
  // 这套 e2e 跑在 Linux/Xvfb 下(memory「真 Electron e2e 自己跑就行」),modEnterSig 在
  // 非 mac 上落地成 Ctrl+Enter;真在 mac 上应该按 Meta+Enter,两条路走的是同一段逻辑
  // (isMac 只决定这记键**长什么样**,不决定它**做什么**)。
  await input().click()
  await input().fill('第一行')
  await page.keyboard.press('Control+Enter')
  await page.keyboard.type('第二行')
  eq(await value(), '第一行\n第二行', '两行都在正文里,没被这一记回车打断')
  eq(await page.locator('.msg--user').count(), 1, '没有新气泡冒出来(CB10 发的那条还在,数量不该多)')
  const tip = await input().getAttribute('title')
  ok(tip.includes('Ctrl') && tip.includes('换行'), `title 里点名了这条路(实际「${tip}」)`)
})

// ⌘E 的派发:必须走 webContents.sendInputEvent。路由挂在主进程 before-input-event 上,
// page.keyboard(CDP)派发的按键到不了那儿(command-probe.mjs 文首)。用 page.keyboard 发的话
// 会**假红**(主进程压根没看见),而不是验到了什么。mod 跟平台:非 mac 默认是 ctrl。
const MOD = process.platform === 'darwin' ? 'meta' : 'control'
const sendKey = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
async function pressModE() {
  await sendKey({ type: 'keyDown', keyCode: 'e', code: 'KeyE', modifiers: [MOD] })
  await sendKey({ type: 'keyUp', keyCode: 'e', code: 'KeyE', modifiers: [MOD] })
  await sleep(250)
}
/** 换焦点之后等层栈上报到主进程(layer-report 走 focusin → IPC),不等的话主进程还按旧层判。 */
const settleLayers = () => sleep(300)

await check('CB12', '★ 折叠态下框空着按发送键**不再**展开(2026-12-15 删掉;展开只认 ⌘E)', async () => {
  ok(!(await isBig()), '开局仍是收起态(CB11 收尾时没展开)')
  // focus() 而不是 click():没登录的环境里 CB10 那次真发送会弹出「登录 Claude」浮层,挡 click。
  await input().focus()
  await input().fill('')
  const before = await page.locator('.msg--user').count()
  await page.keyboard.press('Enter')
  await sleep(200)
  ok(!(await isBig()), '空框回车之后仍是收起态')
  eq(await page.locator('.msg--user').count(), before, '空框也没发出任何东西')
})

await check(
  'CB13',
  '★ 展开态下 ⌘⇧⏎(此环境是 Ctrl+Shift+Enter)也能发送,而且发完自动收回折叠态(2026-09-15 用户要的)',
  async () => {
    await input().focus()
    await settleLayers()
    await pressModE()
    ok(await isBig(), '先用 ⌘E 展开')
    await input().fill('展开态也能用键盘发')
    const before = await page.locator('.msg--user').count()
    await page.keyboard.press('Control+Shift+Enter')
    await page.waitForFunction((n) => document.querySelectorAll('.msg--user').length > n, before, {
      timeout: 15_000
    })
    eq(await value(), '', '发完输入框清空了')
    ok(!(await isBig()), '发完自动收回折叠态,不用再手动收')
  }
)

await check('CB14', '★ 折叠态下 Esc 同样只是失焦,不会展开', async () => {
  ok(!(await isBig()), '接着 CB13 收尾的那次(发完自动折叠,框也清空了)')
  await input().focus()
  await page.keyboard.press('Escape')
  ok(!(await isBig()), 'Esc 没有把它展开')
  ok(!(await inputFocused()), 'Esc 之后焦点离开了输入框')
})

// ── ⌘E(toggle-composer-big,2026-12-15)── 派发方式见 CB12 上面 pressModE 的注释。

await check('CB15', '★ 输入框里按 ⌘E(此环境 Ctrl+E):展开 → 再按收起,正文和焦点都不动', async () => {
  ok(!(await isBig()), '开局是收起态(接着 CB14)')
  // focus() 而不是 click():理由见 CB12。
  await input().focus()
  await input().fill('写到一半')
  await settleLayers()
  await pressModE()
  ok(await isBig(), '按一下展开了')
  eq(await value(), '写到一半', '正文原样')
  ok(await inputFocused(), '焦点还在输入框里')
  await pressModE()
  ok(!(await isBig()), '再按一下收起了')
  eq(await value(), '写到一半', '正文原样')
  ok(await inputFocused(), '焦点还在输入框里')
  // ⚠️ 不能只看"展开了":这一记要是同时漏给了 textarea,非 mac 上 Ctrl+E 会被 emacs 绑定
  //    (用户自己录的话)或浏览器拿去做别的,正文会变。上面两次 value 比对钉着这一点。
})

await check('CB16', '★ 焦点在对话记录里按 ⌘E:展开,并且光标被送进输入框(用户 2026-12-15 定的)', async () => {
  ok(!(await isBig()), '开局是收起态(接着 CB15)')
  await page.evaluate(() => document.querySelector('.chat__log[data-focus-region="chat"]')?.focus())
  await settleLayers()
  ok(!(await inputFocused()), '前提:焦点确实不在输入框里')
  await pressModE()
  ok(await isBig(), '展开了')
  ok(await inputFocused(), '光标进了输入框 —— 展开就是要写,不用再 ⌘I')
  await pressModE()
  ok(!(await isBig()), '框里再按一下收起了')
})

await check('CB17', '角标提示和放大态占位符里念出这条键(按实际绑定画,不写死)', async () => {
  const tip = await badge().getAttribute('title')
  ok(/Ctrl\+?E|⌘E/.test(tip), `收起态的角标提示带了键帽(实际「${tip}」)`)
  await pressModE()
  ok(await isBig(), '展开了')
  const ph = await input().getAttribute('placeholder')
  ok(/Ctrl\+?E|⌘E/.test(ph) && ph.includes('右键'), `占位符两条收起的路都在(实际「${ph}」)`)
  ok(!ph.includes('Esc'), `占位符不提 Esc(实际「${ph}」)`)
  await pressModE()
  ok(!(await isBig()), '收回去,不留状态给后面')
})

// 收尾见 align-probe 尾部那段:`report()` 只打印,不关 app —— 少了下面两句进程会挂着不退。
report()
await M.app.close()
process.exit(process.exitCode ?? 0)
