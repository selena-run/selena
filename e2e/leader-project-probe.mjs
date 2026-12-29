// leader 项目组新加的三条通路 —— 验 2026-09-18:
//   `p d` 关闭当前项目 / `p p` 切换项目(含没打开的)/ `p l` 回到刚才待过的那个。
//
// 为什么非得是**真 Electron**:这条命令跨了五层,而中间三层单测一层都碰不到 ——
//   leader 前缀状态机(主进程) → KEYBIND_CHANNELS → IPC 通道 → preload 的 onSignal
//   → App 里的 closeCurrentProjectRef
// 其中 `KEYBIND_CHANNELS` 是一张 `Partial` 表:漏填一行照样编译通过、设置页里照样列着
// 这条命令,表现只有一个 —— **按下去什么都不发生**。没有任何单测会因此变红。
//
// 这支盯十三件事:
//   T1 which-key 的 `p` 组里列得出 `d 关闭项目`(能看见 ≠ 能按,但看不见的话连试都不会试)
//   T2 闲着的项目:`p d` **一记就关**,而且项目还在「+」菜单里(关闭可逆)
//   T3 有对话在跑:第一记只把标签条上那颗确认按钮亮出来,**项目不能少** —— 这一条是
//      整支探针的重点。判据(projectBusy)有鼠标和键盘两个调用方,分叉之后的表现是
//      "鼠标点会拦、快捷键不拦",而撞上它的时候对话已经被掐断了
//   T4 `p p` 那块面板里**列得出关着的项目** —— 这是 `p d` 和它必须同批交付的理由:
//      ⌘/ ⌘⇧/ 只在标签条上那几个之间绕,关掉之后键盘上再也回不去
//   T5 「日常」按下去**说一句**,不做成静默(没反应的快捷键和坏掉的快捷键,手指分不出来)
//   T7 `p R` 改名 —— 提示里必须写死「文件夹不动」+ 路径;顺带验前缀状态机认不认
//      `shift+<字母>`(这是本仓第一条带 shift 的前缀路径)
//   T6 `p l` 回到**刚才待过的**那个 —— 记的口子是「pid 变了」而不是某一条切换路径,
//      所以这里刻意让它从 `p p` 那条路切过去、再用 ⌘⌥1 走开,验的就是「别的路也算数」
//   T8/T9/T10 `p a` 实现↔测试互跳(2026-09-19)—— 跳过去 / 再按一次跳回来 / 对面不存在
//      时把"它该叫什么"念出来。T9 那条来回是重点:单个方向各自看都对、来回却落到第三个
//      文件,是这条命名规则最容易出的错
//   T11/T12/T13 `p u` / `p c` / `p T`(2026-09-19)—— 一档零条 / 一条 / 两条,对应
//      「说一句」/「直接跑」/「摆出来挑」三条分支。三条**全程收着工具条**:这份命令表
//      同日才从工具条体内提到 App 层,而它原先住在 `{toolbarOpen && …}` 里 —— 收起来
//      的时候压根不存在,这三记键就是死的。展开工具条去测等于把那个洞绕过去。
//
// ⚠️ **T8–T10 必须排在 T11–T13 前面**,而这不是风格问题:T12 会把底部终端弹出来,而
//    终端一旦拿过焦点,`C-x` 这个前缀根就**再也回不来**了 —— 层上报只听 `focusin`
//    (renderer/layer-report.ts:202),持有焦点的节点被卸载时焦点掉回 body **不发**
//    focusin,于是层栈永远停在 `terminal` 上,而 `C-x` 对那一层是让行的
//    (leader.ts 的 LEADER_ROOTS.yieldTo)。这是一个**产品缺陷**,不是探针的问题 ——
//    真机上表现为"开过一次终端之后 C-x C-f 就不好使了"。已记在案,没在这一批里修。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/leader-project-probe.mjs

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, eq, group, has, launchApp, ok, pushAgentEvent, report, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('leader p 组:关项目、切项目、回刚才那个、改名、跑命令')

const P = projects()

// ── 项目A 里种三条命令(T11–T13 用)────────────────────────────────────────────
//
// 三档**刻意不一样多**,因为 `p T` / `p c` / `p u` 的三条分支就是按这个数分的:
//   · build 一条  ⇒ `p c` 不摆面板,直接跑(T12);
//   · test 两条   ⇒ `p T` 摆一块 helm 出来挑(T13);
//   · dev 零条    ⇒ `p u` 说一句话(T11)。不做成静默 —— 没反应的快捷键和坏掉的快捷键,
//     手指分不出来。
//
// body 用 `echo <标记>` 而不是真命令:这支探针要验的是"那一记键有没有把进程起起来",
// 而不是 npm 能不能跑。标记串同时也是 T12 唯一可信的证据(终端里出现它 = 真的跑了)。
const BUILD_MARK = 'SELENA_E2E_BUILD_RAN'
// T8–T10 用:一对**真有对面**的文件,加一个**没有对面**的。
mkdirSync(join(P.dirA, 'src'), { recursive: true })
writeFileSync(join(P.dirA, 'src', 'thing.ts'), 'export const thing = 1\n')
writeFileSync(join(P.dirA, 'src', 'thing.test.ts'), "import { thing } from './thing'\n")
writeFileSync(join(P.dirA, 'src', 'lonely.ts'), 'export const lonely = 2\n')
writeFileSync(
  join(P.dirA, 'package.json'),
  JSON.stringify(
    {
      name: 'e2e-proj-a',
      scripts: {
        build: `echo ${BUILD_MARK}`,
        test: 'echo SELENA_E2E_TEST_UNIT',
        'test:e2e': 'echo SELENA_E2E_TEST_E2E'
      }
    },
    null,
    2
  ) + '\n'
)
const tab = (id, title, projectId) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'default',
  projectId,
  sessionId: null,
  log: []
})

const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [tab('t1', 'A 的对话', 'pA'), tab('t2', 'B 的对话', 'pB')],
      activeTabId: 't1',
    }
  },
  macKeys: true
})

// ── 按键 ──────────────────────────────────────────────────────────────────────
//
// ⚠️ 走主进程的 sendInputEvent,**不是** page.keyboard —— leader 是在主进程的
//    before-input-event 上拦的,Playwright 那条路送进去的键不经过它。
//    (avy-probe.mjs 里同一段的长注释:leader 自 2026-08-15 起是 ⌥M,不是 ⌘M。)
const send = (ev) =>
  app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)

const pressBare = async (keyCode, code) => {
  await send({ type: 'keyDown', keyCode, code, modifiers: [] })
  await send({ type: 'keyUp', keyCode, code, modifiers: [] })
}

/** ⌥M p d —— 一整记「关闭当前项目」。 */
async function pressCloseProject() {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await sleep(150)
  await pressBare('p', 'KeyP')
  await sleep(150)
  await pressBare('d', 'KeyD')
  await sleep(350)
}

/** ⌥M p <k> —— 一整记两段的 leader。`shift` 为真时第二段带 ⇧(`p T` 那种大写路径)。 */
async function pressLeaderP(keyCode, code, shift = false) {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await sleep(150)
  await pressBare('p', 'KeyP')
  await sleep(150)
  if (shift) {
    await send({ type: 'keyDown', keyCode, code, modifiers: ['shift'] })
    await send({ type: 'keyUp', keyCode, code, modifiers: ['shift'] })
  } else {
    await pressBare(keyCode, code)
  }
  await sleep(350)
}

/** ⌥M p p —— 开出「切换项目」那块面板。 */
async function pressSwitchProject() {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await sleep(150)
  await pressBare('p', 'KeyP')
  await sleep(150)
  await pressBare('p', 'KeyP')
  await page.waitForSelector('.helm', { timeout: 4000 })
  await sleep(300)
}

/**
 * 在**已经开着的** helm 里打字并回车。
 *
 * ⚠️ 这一段**必须**走 Playwright 的 page.keyboard,不能用上面那个 sendInputEvent ——
 *    只发 keyDown/keyUp 不会往 `<input>` 里插字符(Electron 那边还要一记 `char` 事件),
 *    表现是"面板开着、一个字也打不进去、回车切到的是第一条"。反过来 leader 那几记又
 *    **必须**走 sendInputEvent(page.keyboard 不经过主进程的 before-input-event)。
 *    两条路各管一段,别合并。
 */
async function typeInHelm(query) {
  await page.keyboard.type(query, { delay: 40 })
  await sleep(300)
  await page.keyboard.press('Enter')
}

/** 标签条上此刻**看得见**的项目名(量的是盒子,不是类名 —— 窄窗口下名字会被 display:none)。 */
const stripNames = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('.ptabs__tab')]
      .filter((el) => el.getBoundingClientRect().width > 0)
      .map((el) => el.querySelector('.ptabs__label')?.textContent ?? '')
  )

await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(500)

await check('T1', 'which-key 的 p 组里列得出「d 关闭项目」', async () => {
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await page.waitForSelector('.whichkey', { timeout: 4000 })
  await sleep(120)
  await pressBare('p', 'KeyP')
  await sleep(250)
  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('.whichkey__cols .whichkey__row')].map((r) => ({
      cap: r.querySelector('.whichkey__cap')?.textContent ?? '',
      name: r.querySelector('.whichkey__name')?.textContent ?? ''
    }))
  )
  const row = rows.find((r) => r.cap === 'd')
  ok(row, `p 组里没有 d 这一格(现有:${rows.map((r) => r.cap).join(' ')})`)
  has(row.name, '关闭项目', 'd 那一格的名字')
  await pressBare('Escape', 'Escape')
  await sleep(200)
})

await check('T2', '闲着的项目:一记就关,而且还留在「+」菜单里', async () => {
  // ⚠️ 开场时标签条上**只有当前项目**(pA)—— `openProjectIds` 在新 profile 上是空的,
  //    由 reconcileOpen 补成 `[currentProjectId]`。项目B 是"注册着但关着"的。
  //    (这支探针第一版就栽在这个前提上:断言了"别的项目还在",而它本来就不在。)
  const before = await stripNames()
  ok(before.includes('项目A'), `开场标签条上没有项目A:${before.join('/')}`)
  ok(before.includes('日常'), `开场标签条上没有日常:${before.join('/')}`)
  await pressCloseProject()
  const after = await stripNames()
  ok(!after.includes('项目A'), `项目A 没被关掉:${after.join('/')}`)
  ok(after.includes('日常'), `把日常也关了:${after.join('/')}`)

  // 关闭可逆的那半边:它必须还在「+」菜单里,而且带着「已关闭」徽标。
  await page.locator('.ptabs__add').click()
  await page.waitForSelector('.picker__menu.ptabs-picker', { timeout: 4000 })
  await sleep(250)
  const rowA = page.locator('.ptabs-picker .picker__row', { hasText: '项目A' })
  eq(await rowA.count(), 1, '关掉之后「+」菜单里找不到项目A 了(那就不是"关闭"是"移出")')
  has(await rowA.innerText(), '已关闭', '项目A 在菜单里的状态')
  await pressBare('Escape', 'Escape')
  await sleep(250)
})

await check('T3', '有对话在跑:第一记只亮确认,项目不能少;第二记才真关', async () => {
  // 先用 `p p` 把项目B 开出来(它开场就是关着的)—— 顺带先走一遍那块面板的"能开能选"。
  await pressSwitchProject()
  await typeInHelm('B')
  await sleep(700)
  const names = await stripNames()
  ok(names.includes('项目B'), `p p 没把项目B 开到标签条上:${names.join('/')}`)
  await pushAgentEvent(app, { kind: 'busy', runId: 't2', busy: true })
  // 标签上那颗 busy 点是同一份 projectSignals 的另一个出口 —— 它亮了就等于信号落定了,
  // 不必再拍一个定时。
  await page.locator('.ptabs__tab', { hasText: '项目B' }).locator('.ptabs__dot--busy').waitFor({ timeout: 10_000 })

  await pressCloseProject()
  const mid = await stripNames()
  ok(mid.includes('项目B'), `有对话在跑,第一记就把项目关了(这正是这支探针存在的理由):${mid.join('/')}`)
  const confirm = page.locator('.ptabs__confirm')
  eq(await confirm.count(), 1, '第一记没有把确认按钮亮出来(键盘那条路和鼠标点 × 分叉了)')
  const box = await confirm.boundingBox()
  ok(box && box.width > 40 && box.height > 10, `确认按钮没有尺寸:${JSON.stringify(box)}`)
  has(await confirm.innerText(), '仍要关闭', '确认按钮的字')

  await pressCloseProject()
  const after = await stripNames()
  ok(!after.includes('项目B'), `第二记没关掉:${after.join('/')}`)
})

await check('T4', 'p p:关掉的项目还在这块面板里,回车能切回去', async () => {
  // ★ 这一条是 `p d` 和 `p p` 必须同批交付的理由:⌘/ ⌘⇧/ 只在标签条上那几个之间绕,
  //   两个项目都关掉之后,没有这块面板的话键盘上再也回不去了。
  await pressSwitchProject()

  const txt = await page.locator('.helm').innerText()
  has(txt, '项目A', '关掉的项目A 不在切换面板里 —— 那它就再也回不去了')
  has(txt, '项目B', '关掉的项目B 不在切换面板里')
  has(txt, '日常', '「日常」不在切换面板里(标签条上它单独钉着,键盘入口没有"钉住"这回事)')
  has(txt, '已关闭', '没有把"关着的"标出来')

  // 打字筛到项目A,回车切过去 —— 它必须**重新回到标签条上**(openProject 而不是
  // switchProject:后者会"切过去了、标签条上却没有它")。
  await typeInHelm('A')
  await sleep(600)
  const strip = await stripNames()
  ok(strip.includes('项目A'), `切过去了但标签条上没有它:${strip.join('/')}`)
  const curName = await page.locator('.ptabs__tab.is-active .ptabs__label').innerText().catch(() => '')
  eq(curName, '项目A', '当前项目没换过去')
})

await check('T5', '「日常」上按下去要说一句,不能静默', async () => {
  // 先切回日常(⌘⌥1),再按 p d。
  await send({ type: 'keyDown', keyCode: '1', code: 'Digit1', modifiers: ['meta', 'alt'] })
  await send({ type: 'keyUp', keyCode: '1', code: 'Digit1', modifiers: ['meta', 'alt'] })
  await sleep(500)
  // 日常没有 ×,这一记本来就该什么都不做 —— 但"什么都不做"和"坏了"在手指上是同一件事,
  // 所以必须留下一句话。
  await pressCloseProject()
  const echo = await page.locator('.echobar__note').innerText()
  has(echo, '日常', '回显区那句话')
  has(echo, '关不掉', '回显区那句话')
})

await check('T6', 'p l:回到刚才待过的那个项目(来路,不是标签条顺序)', async () => {
  // 此刻在日常上,刚才待过的是项目A(T4 切过去的)。
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await sleep(150)
  await pressBare('p', 'KeyP')
  await sleep(150)
  await pressBare('l', 'KeyL')
  await sleep(600)
  const curName = await page
    .locator('.ptabs__tab.is-active .ptabs__label')
    .innerText()
    .catch(() => '')
  eq(curName, '项目A', 'p l 没回到刚才那个项目')
  has(await page.locator('.echobar__note').innerText(), '项目A', '回显区没说回到了哪儿')
})

await check('T7', 'p R:改名只改显示名,提示里必须写死「文件夹不动」', async () => {
  // 此刻在项目A 上(T6 回来的)。`p R` = `p shift+r` —— **本仓第一条带 shift 的前缀路径**,
  // 所以这一记同时也在验前缀状态机认不认 `shift+<字母>`。
  await send({ type: 'keyDown', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await send({ type: 'keyUp', keyCode: 'm', code: 'KeyM', modifiers: ['alt'] })
  await sleep(150)
  await pressBare('p', 'KeyP')
  await sleep(150)
  await send({ type: 'keyDown', keyCode: 'R', code: 'KeyR', modifiers: ['shift'] })
  await send({ type: 'keyUp', keyCode: 'R', code: 'KeyR', modifiers: ['shift'] })
  await page.waitForSelector('.minibuf', { timeout: 4000 })
  await sleep(250)

  // ★ 「文件夹不动」这句话是这条命令的**全部安全边界**:少了它,「重命名项目」读起来
  //   就是"在盘上重命名那个目录",而那件事不可撤销。
  const hint = await page.locator('.minibuf__hint').innerText()
  has(hint, '文件夹不动', '提示里没写「文件夹不动」')
  has(hint, P.dirA, '提示里没给出那个不会动的路径')
  // 预填的是**当前名字**、而且整段选中 —— 多数时候人是要重写它。
  const val = await page.locator('.minibuf input').first().inputValue()
  eq(val, '项目A', '没有预填当前名字')

  await page.keyboard.type('改过名的A', { delay: 40 })
  await page.keyboard.press('Enter')
  await sleep(700)
  const strip = await stripNames()
  ok(strip.includes('改过名的A'), `标签条上没换成新名字:${strip.join('/')}`)
  ok(!strip.includes('项目A'), `旧名字还在:${strip.join('/')}`)

  // 文件夹**真的**没动 —— 从「+」菜单里把路径读回来对一遍(这是"只改显示名"唯一
  // 在界面上看得见的证据)。
  await page.locator('.ptabs__add').click()
  await page.waitForSelector('.picker__menu.ptabs-picker', { timeout: 4000 })
  await sleep(250)
  const row = await page.locator('.ptabs-picker .picker__row', { hasText: '改过名的A' }).innerText()
  has(row, P.dirA, '改完名字之后路径也变了 —— 那就不是"只改显示名"')
  await pressBare('Escape', 'Escape')
  await sleep(200)
})

// ── p a:实现 ↔ 测试互跳 ──────────────────────────────────────────────────────

/**
 * `⌥M p f`(项目里找文件)开出那块 helm,打字回车。用来把"手上那个文件"摆成已知状态。
 *
 * 走真入口而不是直接写 localStorage:`p a` 读的那把钥匙是编辑器的 `doOpen` 写的,
 * 自己灌一个值进去就把"这两头对不对得上"这件事测没了。
 */
async function openFileViaQuickOpen(query) {
  await pressLeaderP('f', 'KeyF')
  await page.waitForSelector('.helm', { timeout: 4000 })
  await sleep(300)
  await typeInHelm(query)
  await sleep(900)
}

/** 文件树上此刻高亮的那一行是哪个文件(项目相对路径);没有就是 null。 */
const selectedRel = () =>
  page.evaluate(() => document.querySelector('.ftree__row.is-selected')?.getAttribute('data-rel') ?? null)

await check('T8', 'p a:从实现跳到它的测试', async () => {
  await openFileViaQuickOpen('src/thing.ts')
  eq(await selectedRel(), 'src/thing.ts', '没先把 src/thing.ts 打开 —— 后面测的就不是 p a 了')

  await pressLeaderP('a', 'KeyA')
  await sleep(600)
  eq(await selectedRel(), 'src/thing.test.ts', 'p a 没跳到测试文件')
  has(await page.locator('.echobar__note').innerText(), 'src/thing.test.ts', '回显区没说跳到了哪儿')
})

await check('T9', '★ 再按一次回到实现 —— 一来一回必须回到原地', async () => {
  // 单个方向各自看都对、来回却到了第三个文件,是这条规则最容易出的错。
  await pressLeaderP('a', 'KeyA')
  await sleep(600)
  eq(await selectedRel(), 'src/thing.ts', '第二记 p a 没回到实现文件')
})

await check('T10', '没有对面时要把"它该叫什么"念出来,而且不替人建', async () => {
  await openFileViaQuickOpen('src/lonely.ts')
  eq(await selectedRel(), 'src/lonely.ts', '没先把 src/lonely.ts 打开')

  await pressLeaderP('a', 'KeyA')
  await sleep(600)
  // 没跳走 —— 手上还是原来那个文件。
  eq(await selectedRel(), 'src/lonely.ts', '对面不存在,却还是跳走了')
  const echo = await page.locator('.echobar__note').innerText()
  has(echo, 'src/lonely.test.ts', '回显区没说出"按这套命名它该叫什么"')
  has(echo, '没找到', '回显区那句话')
})

// ── p T / p c / p u ──────────────────────────────────────────────────────────
//
// ⚠️ 这三条的命令表(`useProjectCommands`)2026-09-19 才从工具条里提到 App 层 ——
//    提之前它住在 `{toolbarOpen && <ProjectToolbar/>}` 体内,**收着工具条的时候根本不存在**。
//    所以下面这三条**全程不展开工具条**:这正是那次重构要守的东西,展开了就测不到。

await check('T11', 'p u:工具条收着也能按,这一档一条都没有时要说一句', async () => {
  // 此刻在项目A 上(T7 改名之后没动过),它的 package.json 里没有任何 dev 档的脚本。
  //
  // ⌘⌥T 把工具条收起来 —— 它默认是开的(panels.ts 里 toolbar 是四块面板里唯一
  // `defaultOpen: true` 的)。**收起来这件事就是 T8–T10 要验的东西本身**:命令表
  // 2026-09-19 之前住在工具条组件体内,收起来的时候这三记键全是死的。
  await send({ type: 'keyDown', keyCode: 't', code: 'KeyT', modifiers: ['meta', 'alt'] })
  await send({ type: 'keyUp', keyCode: 't', code: 'KeyT', modifiers: ['meta', 'alt'] })
  await sleep(450)
  eq(await page.locator('.projbar').count(), 0, '⌘⌥T 没把工具条收起来 —— 后面三条就测不到那个洞了')

  await pressLeaderP('u', 'KeyU')
  await sleep(400)
  const echo = await page.locator('.echobar__note').innerText()
  has(echo, '开发', '回显区那句话没说是哪一档')
  has(echo, '没有', '回显区那句话')
})

await check('T12', 'p c:这一档只有一条 ⇒ 不摆面板,直接跑起来(工具条仍收着)', async () => {
  eq(await page.locator('.projbar').count(), 0, 'T11 之后工具条又开了 —— 这一条就不再测那个洞了')
  await pressLeaderP('c', 'KeyC')
  await sleep(400)
  // ★ 只有一条候选时**不该**摆出选择器 —— 多一次回车就是白按。
  eq(await page.locator('.helm').count(), 0, '只有一条候选还摆了选择器出来')

  // 终端自动弹出来(一次性命令的输出就是它的结果),而且里面真的跑出了那个标记。
  // 这是"那一记键把进程起起来了"唯一不可伪造的证据 —— dock 上多一个标签只能说明
  // 渲染层记了一笔,进程有没有真起来看不出来。
  await page.waitForSelector('.termdock:not(.termdock--hidden)', { timeout: 8000 })
  let seen = ''
  for (let i = 0; i < 40; i++) {
    seen = await page.locator('.termdock').innerText().catch(() => '')
    if (seen.includes(BUILD_MARK)) break
    await sleep(250)
  }
  has(seen, BUILD_MARK, `终端里没跑出构建那条命令(dock 里现在是:${seen.slice(0, 300)})`)
})

await check('T13', 'p T:这一档有两条 ⇒ 摆出来挑,而且 `p shift+t` 这条路径认得出', async () => {
  // `p T` = `p shift+t`,和 `p R` 一样是带 shift 的前缀路径。
  await pressLeaderP('T', 'KeyT', true)
  await page.waitForSelector('.helm', { timeout: 4000 })
  await sleep(300)
  const txt = await page.locator('.helm').innerText()
  // 断言落在 **exec** 那一列上(`meta`)而不是显示名:显示名走 run-labels 那张词表,
  // 哪天词表改了这支探针会红在一个和它无关的地方;而 exec 是 `npm run <脚本名>`,
  // 由上面那份 package.json 直接决定。
  has(txt, 'npm run test', '选择器里没列出第一条测试命令')
  has(txt, 'npm run test:e2e', '选择器里没列出第二条测试命令')
  // 构建那条**不能**在里面 —— 预筛就是这三记键相对「工具条上一排按钮」的全部价值。
  ok(!txt.includes('npm run build'), `测试那一档里混进了构建命令:${txt}`)
  await pressBare('Escape', 'Escape')
  await sleep(250)
})

await page.screenshot({ path: 'e2e/shots/leader-project.png' })
await app.close()
process.exit(report() ? 0 : 1)
