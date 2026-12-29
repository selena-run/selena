// helm-mini(⌥M b b)—— **一个框找任何东西**。这支探针守的是"多源"这件事本身。
//
// 为什么必须真跑(单测覆盖不到的那几件):
//   ① **源顺序恒定**。每个源自己的形状在 helm-sources.test.ts 里(23 条),但"五个源摆在
//      同一块面板上、从上到下是哪个次序"只有真渲染才看得见 —— 而顺序正是这块面板的
//      空间记忆:顺序一变,肌肉记忆里的"往下按三下就是文件"当场作废,而且**不报错**。
//   ② **空的源不占位**。渲染层有一句 `rows.length === 0 && !pending → return null`,
//      于是"最近关掉的"在你关掉第一条对话之前根本不画。这条既是特性也是陷阱:
//      验顺序时如果不先把那一档造出来,量到的就是一个偶然为真的短序列。
//   ③ **空查询串的截断**(IDLE_MAX = 6)。五个源叠在一块 46vh 的面板里,文件源摊开一百行
//      的话后面两档就被挤到屏幕外面 —— 而"被挤出去"和"根本没有这一档"在屏幕上长得一模一样。
//      判据取抬头那行字:`6 · 还有 N 条没列`。静默截断是句假话(HelmSource.overflow)。
//   ④ **同一个源在两个入口里是同一串动作**(renderer/emacs/helm.ts 的纪律 ③)。「文件」源同时挂在
//      `C-x C-f` 和 helm-mini 上,两处各拼一份的话迟早出现"这个入口里能 @ 进对话、那个
//      入口里不能"。判据:两处按 ⌃Z 之后那几个动作的文字**逐字相同**。
//   ⑤ **⌥M r l / ⌥M / 这两条路由真的通**。它们和 ⌥M b b 共用一条 IPC 通道
//      (`shortcut:helm-command`,载荷是 action id),漏接一个分支的表现是"按了没反应"。
//
// ⚠️ 三条入口一律走 `app.evaluate + webContents.sendInputEvent`:前缀键在**主进程**的
//    before-input-event 上,page.keyboard(CDP)那条路根本到不了它(见 emacs-keys-probe 文件头)。
//    往已经聚焦的输入框里打字才用 page.keyboard。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/helm-mini-probe.mjs

import { mkdirSync, realpathSync, writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, report, settleAnimations, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('helm-mini · 一个框找任何东西')

const P = projects()

// 文件源要**明显超过** IDLE_MAX(6),不然"截断报数"那条量的是一个恒真的等式。
mkdirSync(join(P.dirA, 'src'), { recursive: true })
//
// ⚠️ 名字/查询串**必须带数字**(2026-10-31):命令源按拼音做子序列匹配,纯字母的「zeta」会散着
//    命中 transpose-chars 那句描述「对调光标两侧的**字**(打**成** **t**eh 时**按**…)」(zi→z、
//    cheng→e、teh→t、an→a)—— N6/N7 的前置"只剩文件那一档"因此恒红。拼音里不会出现数字。
for (let i = 0; i < 24; i++) writeFileSync(join(P.dirA, 'src', `zeta9-${i}.ts`), `export const z = ${i}\n`)

// ── 历史对话那一档的种子 ──────────────────────────────────────────────────────
//
// 会话记录的落点是 `<userData>/claude-home/projects/${cwd 里的非字母数字全换成 '-'}/${uuid}.jsonl`
// (SDK 的 `listSessions({dir})`;编码规则是 `replace(/[^a-zA-Z0-9]/g,'-')` —— 0.3.308 上
//  复核过仍在,但**落点会随版本漂**:0.3.259 只在 `sdk.mjs`,0.3.308 起 `core-*.mjs` 里也有
//  一份,而那个文件名带内容 hash。要重新定位就 grep 这个正则本身,别照着文件名找。)
// 种在 profile 里造出来的就是这个应用能看见的**全部**历史 —— 既碰不到用户真实的对话记录,
// 数字也完全可预期。
//
// ⚠️ **不是 `~/.claude/projects/`(2026-09-18 修正)**。`main/index.ts:104` 启动时无条件设
//    `CLAUDE_CONFIG_DIR=<userData>/claude-home`(claude-auth.ts 的 initClaudeConfigDir),
//    CLI/SDK 的会话落点完全跟着这个 env 走、**不回落 HOME**。种错地方的表现正是这支
//    自己下面写着的那句:"历史对话那一档整个不出现",而空的源在渲染层是 `return null`
//    —— 屏幕上和"这个源不存在"一模一样,N2/N3/N4/N6/N7 就这么红着。
//
// ⚠️ **必须先 realpath**。SDK 在算目录名之前对 cwd 做了一次 `realpath`,而 macOS 上
//    `mkdtemp(tmpdir())` 给的是 `/var/folders/…`、真身是 `/private/var/folders/…` ——
//    差这一步的表现是"历史对话那一档整个不出现",而空的源在渲染层是 `return null`,
//    所以屏幕上和"这个源不存在"长得一模一样,一句报错都没有(第一次就栽在这儿)。
//
// 标题从 `aiTitle` 取(`customTitle` > `aiTitle` > lastPrompt > 首条提问)。文件名必须是
// 一个合法 uuid:sessionId 是从文件名解析的,不合法的整个文件会被跳过(不报错,就是不出现)。
const slug = realpathSync(P.dirA).replace(/[^a-zA-Z0-9]/g, '-')
const sessionLine = (aiTitle) =>
  JSON.stringify({
    type: 'user',
    cwd: P.dirA,
    aiTitle,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: '帮我看看这个' }
  })

  // 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    [`claude-home/projects/${slug}/11111111-1111-4111-8111-111111111111.jsonl`]:
      sessionLine('三个月前那条对话'),
    [`claude-home/projects/${slug}/22222222-2222-4222-8222-222222222222.jsonl`]:
      sessionLine('另一条老对话'),
    'selena-state.json': {
      version: 1,
      // 三条对话,标题**刻意不含 zeta9 / git** —— 后面几条用例靠"只有某一个源命中"来把
      // 面板收成单源,标题里混进查询串会让那些断言量到别的东西。
      //
      // ⚠️ 三条**都**带同一段记录:N3 会关掉当时活跃的那一条,而 N8 要在**剩下的**那条
      //    里 swoop 找「北极星」。只给 t1 的话 N8 会在一条空对话上找,红得像 swoop 坏了。
      tabs: [1, 2, 3].map((n) => ({
        id: `t${n}`,
        title: `对话 ${n}`,
        model: '',
        effort: 'medium',
        mode: 'manual',
        projectId: 'pA',
        sessionId: null,
        log: [
          { id: 1, kind: 'user', text: '关键的那个问题' },
          { id: 2, kind: 'assistant', text: '铺垫的一行\n北极星就在这一行上\n收尾的一行' }
        ]
      })),
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
// 历史那一档是异步读盘的(useHistory 挂载时 loadSessions),给它一拍。
await sleep(800)

// ── 注入通道 ─────────────────────────────────────────────────────────────────

const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e)
  }, ev)

/** 一记带修饰键的按键(按下 + 松开)。 */
async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(40)
}

/**
 * 关干净。
 *
 * ⚠️ 一记 Escape 不一定关得掉 —— Esc 在 helm 里是两档的(动作态先退回候选)。上一条用例
 * 如果停在动作态,单按一下只是退回来。按到它真没了为止(helm-probe 的 closeHelm 同理由)。
 */
async function closeHelm() {
  for (let i = 0; i < 4 && (await page.locator('.helm').count()); i++) {
    await page.keyboard.press('Escape')
    await sleep(150)
  }
  await eq(await page.locator('.helm').count(), 0, '前置:上一条用例的面板已经关干净')
}

/** ⌥M b b —— 开 helm-mini(2026-12-19 从 ⌥M a 搬来,a 让给了待办组)。keyCode 写 `m` 而不是合成字形 `µ`:sendInputEvent 不做字形合成。 */
async function openMini() {
  await closeHelm()
  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('b', 'KeyB')
  await sleep(150)
  await press('b', 'KeyB')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await page.waitForSelector('.helm__row', { timeout: 8000 })
  // 收尾这记不是保险是必需:`.helm` 有 overlay-in/layer-in,动画途中盒子还在往上走,
  // 那会儿量到的 y 和稳定之后差几个像素(helm-probe H2/H3 栽过)。
  await settleAnimations(page, '.helm')
}

/** 从上到下每个源抬头的名字 —— 这块面板的空间记忆就是这个数组。 */
const srcNames = () =>
  api(page, () => [...document.querySelectorAll('.helm__src .nm')].map((e) => e.textContent.trim()))

/** 某个源抬头右端那个数(截断时是「6 · 还有 N 条没列」)。 */
const srcCount = (name) =>
  api(page, (nm) => {
    const head = [...document.querySelectorAll('.helm__src')].find(
      (e) => e.querySelector('.nm')?.textContent.trim() === nm
    )
    return head ? head.querySelector('.n').textContent.trim() : null
  }, name)

/** 某个源底下画出来的行数。 */
const rowsUnder = (name) =>
  api(page, (nm) => {
    const g = [...document.querySelectorAll('.helm__group')].find(
      (e) => e.querySelector('.helm__src .nm')?.textContent.trim() === nm
    )
    return g ? g.querySelectorAll('.helm__row').length : -1
  }, name)

const inputY = () =>
  api(page, () => Math.round(document.querySelector('.helm__input').getBoundingClientRect().top))

// ─────────────────────────────────────────────────────────────────────────────
// N1 对照组 —— ⌥M b b 开出来的是 helm-mini
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一条红了说明注入通道 / 前缀树 / 通道分发里有一处断了,下面每一条都不用看。永远放第一条。
await check('N1', '对照组:⌥M b b 开出 helm-mini', async () => {
  await openMini()
  eq(await page.locator('.helm__prompt').textContent(), 'helm-mini', '输入行最左那个名字')
  ok((await page.locator('.helm__row').count()) > 0, '列得出东西')
})

// ─────────────────────────────────────────────────────────────────────────────
// N2 ★★ 源顺序恒定 —— 按"离你多近"排,不按字母也不按条数
// ─────────────────────────────────────────────────────────────────────────────
//
// 打开的对话 → 文件 → 最近关掉的 → 历史对话 → 命令(→ 新建对话)。照 helm-mini:Buffers 之后
// 就是 Recentf。这里还没关过任何对话,所以
// 「最近关掉的」不占位(渲染层对空源 return null)—— 那一档由 N3 单独接上。
await check('N2', '★★ 五源里此刻有四档,次序是「打开的对话 / 文件 / 历史对话 / 命令」', async () => {
  await openMini()
  const names = await srcNames()
  eq(names.length, 4, `此刻该有四档(实际 ${JSON.stringify(names)})`)
  eq(JSON.stringify(names.slice(0, 3)), JSON.stringify(['打开的对话', '文件', '历史对话']), '前三档的次序')
  // 命令那一档的抬头带着一个会变的数(层栈说了算),所以只能验形状 —— 而这个数正是
  // 这块面板与「找文件」最本质的差别:它只列**此刻真能执行**的。
  ok(/^命令 · 此刻可执行 \d+$/.test(names[3]), `第四档的抬头(实际「${names[3]}」)`)
})

// ─────────────────────────────────────────────────────────────────────────────
// N3 ★ 关掉一条对话之后,「最近关掉的」插在第三位
// ─────────────────────────────────────────────────────────────────────────────
//
// 两件事一起验:那一档真的会出现(⌘⇧T 的数据源就是它),以及它**插在正确的位置** ——
// 顺序是写死的常量,不是"谁先有数据谁在前"。
await check('N3', '★ 关掉一条对话:「最近关掉的」出现在第三档,其余次序不变', async () => {
  await closeHelm()
  // ⌥M t w —— 关掉当前这条对话(对话标签组)。刻意不用 helm 里的「关掉」动作:
  // 那条路由由 helm 自己的动作串负责,这里要的只是**把一条对话关掉**这个前置状态。
  await press('m', 'KeyM', ['alt'])
  await sleep(200)
  await press('t', 'KeyT')
  await sleep(150)
  await press('w', 'KeyW')
  await sleep(500)

  await openMini()
  const names = await srcNames()
  eq(names[0], '打开的对话', '第一档')
  eq(names[1], '文件', '第二档')
  eq(names[2], '最近关掉的', '第三档')
  eq(names[3], '历史对话', '第四档')
  ok(names[4].startsWith('命令'), `第五档(实际「${names[4]}」)`)
  eq(await rowsUnder('最近关掉的'), 1, '刚关掉那一条')
  eq(await rowsUnder('打开的对话'), 2, '还开着的两条')
})

// ─────────────────────────────────────────────────────────────────────────────
// N4 ★★ 空查询串时文件 / 命令各只列 6 条,而且**把截掉的条数说出来**
// ─────────────────────────────────────────────────────────────────────────────
//
// 光画 6 行等于说"就这些了",而那是句假话(项目里有 24 个 zeta9-*.ts,命令有几十条)。
await check('N4', '★★ 文件与命令各只列 6 条,抬头写着还有多少没列', async () => {
  await openMini()
  eq(await rowsUnder('文件'), 6, '文件源画出来的行数')
  const fileHead = await srcCount('文件')
  ok(/^6 · 还有 \d+ 条没列$/.test(fileHead), `文件抬头(实际「${fileHead}」)`)
  ok(Number(fileHead.match(/还有 (\d+)/)[1]) > 10, `没列的条数要真是一大截(实际「${fileHead}」)`)

  const cmdName = (await srcNames()).find((n) => n.startsWith('命令'))
  eq(await rowsUnder(cmdName), 6, '命令源画出来的行数')
  const cmdHead = await srcCount(cmdName)
  ok(/^6 · 还有 \d+ 条没列$/.test(cmdHead), `命令抬头(实际「${cmdHead}」)`)
})

// ─────────────────────────────────────────────────────────────────────────────
// N5 ★ 打了字那个上限就不再生效 —— 它管的是"还没打字",不是"命中太多"
// ─────────────────────────────────────────────────────────────────────────────
//
// 顺带把 helm 的立身之本再量一次:跨源筛选、行数大变,**输入行的 y 一个像素都不动**
// (用户 2026-08-17 报的那条毛病就是这个)。
await check('N5', '★ 打「zeta9」:文件源摊开到 6 条以上,输入行的 y 不动', async () => {
  await openMini()
  const y = await inputY()
  await page.locator('.helm__input').type('zeta9')
  await sleep(400)
  const n = await rowsUnder('文件')
  ok(n > 6, `文件源命中(实际 ${n} 条)—— idleLimit 只管空查询串`)
  eq(await srcCount('文件'), String(n), '打了字之后抬头就是纯条数,不再报截断')
  eq(await inputY(), y, '输入行的 y')
})

// ─────────────────────────────────────────────────────────────────────────────
// N6 ★★ 同一个源在两个入口里是同一串动作(纪律 ③)
// ─────────────────────────────────────────────────────────────────────────────
//
// 「文件」源同时挂在 `C-x C-f` 和 helm-mini 上。两处各拼一份的话,迟早出现"这个入口里
// 能 @ 进对话、那个入口里不能" —— 而那种毛病没有任何报错,只有用户按下去才发现。
await check('N6', '★★ 「文件」源的动作串:helm-mini 里和 C-x C-f 里逐字相同', async () => {
  const actions = async () => {
    await page.keyboard.press('Control+z')
    await sleep(250)
    const got = await api(page, () =>
      [...document.querySelectorAll('.helm__act')].map((e) => e.querySelector('.an').textContent.trim())
    )
    await page.keyboard.press('Escape')
    await sleep(150)
    return got
  }

  // ① C-x C-f 那个入口(随便哪一行都是文件或目录,动作同一串)。
  await closeHelm()
  await press('x', 'KeyX', ['control'])
  await sleep(250)
  await press('f', 'KeyF', ['control'])
  await page.waitForSelector('.helm__row', { timeout: 8000 })
  const viaFind = await actions()
  await closeHelm()

  // ② helm-mini 里 —— 先把面板筛成只剩文件那一档,高亮才一定落在文件上。
  await openMini()
  await page.locator('.helm__input').type('zeta9')
  await sleep(400)
  eq(JSON.stringify(await srcNames()), JSON.stringify(['文件', '新建对话']), '前置:高亮一定落在文件那一档(它在前)')
  const viaMini = await actions()

  ok(viaFind.length === 7, `前置:文件源该有七条动作(实际 ${JSON.stringify(viaFind)})`)
  eq(JSON.stringify(viaMini), JSON.stringify(viaFind), '两个入口里的动作串')
})

// ─────────────────────────────────────────────────────────────────────────────
// N7 ★ ⌥M r l —— 把上一块原样开回来,**打到一半的查询串一起**
// ─────────────────────────────────────────────────────────────────────────────
//
// resume 恢复的是"你打到一半的那次搜索",不是那次搜索的结果(候选是重新问的)。
// 判据必须包含查询串:只验"面板又开了"的话,把 resume 写成"再开一次 helm-mini"也能绿。
await check('N7', '★ ⌥M r l 把 helm-mini 连同查询串「zeta9」一起开回来', async () => {
  await openMini()
  await page.locator('.helm__input').type('zeta9')
  await sleep(300)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.helm', { state: 'detached', timeout: 4000 })

  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('r', 'KeyR')
  await sleep(150)
  await press('l', 'KeyL')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await sleep(300)
  eq(await page.locator('.helm__prompt').textContent(), 'helm-mini', '开回来的是同一块')
  eq(await page.locator('.helm__input').inputValue(), 'zeta9', '查询串')
  eq(JSON.stringify(await srcNames()), JSON.stringify(['文件', '新建对话']), '候选是重新问的,筛的结果一致')
})

// ─────────────────────────────────────────────────────────────────────────────
// N8 ★★ ⌥M c s —— swoop 的第三个入口,也是**唯一不挑焦点**的那个
// ─────────────────────────────────────────────────────────────────────────────
//
// 另外两个入口(裸键 `/` 和 ⌃S)都要求焦点已经在对话记录里。这一条走命令表,所以从
// 输入框里也开得出来 —— 这正是它存在的理由。判据:先把焦点摁进 composer 再按。
// (2026-11-11 前它在 ⌥M /;顶层 `/` 让给了项目全文搜 helm-ag,见 leader.ts。)
await check('N8', '★★ 焦点在输入框里时,⌥M c s 照样开得出 swoop', async () => {
  await closeHelm()
  // ⚠️ 必须带 `[data-active="true"]`:每条对话都渲染一份输入框(不活跃的 display:none
  //    藏着),不筛的话 querySelector 拿到的是藏起来的那份,focus() 静默失效。
  await api(page, () =>
    document.querySelector('textarea.chat__input[data-active="true"]').focus({ preventScroll: true })
  )
  await sleep(150)
  const focused = await api(page, () => document.activeElement?.className ?? '')
  ok(focused.includes('chat__input'), `前置:焦点在输入框上(实际「${focused}」)`)

  await press('m', 'KeyM', ['alt'])
  await sleep(220)
  await press('c', 'KeyC')
  await sleep(150)
  await press('s', 'KeyS')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await sleep(250)
  eq(await page.locator('.helm__prompt').textContent(), 'swoop', '开出来的是 swoop')

  await page.locator('.helm__input').type('北极星')
  await sleep(400)
  ok((await page.locator('.helm__row').count()) > 0, '在这条对话里找得到「北极星」')
  await closeHelm()
})

// ─────────────────────────────────────────────────────────────────────────────
// N9 ★★ 当前那条排最后(回车 = 切回上一条);⇥ 预览、Esc 切回原来那条
// ─────────────────────────────────────────────────────────────────────────────
//
// 这两条是 helm-mini 用起来像 Emacs 的关键。预览会切标签,而切标签平时要把焦点送进输入框 ——
// 送走了的话 helm 就打不进字了,所以焦点单独验。
const activeTab = () => api(page, () => document.querySelector('.pane--chat .tabbar .tab.is-active')?.getAttribute('data-flip') ?? null)
const activeRow = () => api(page, () => document.querySelector('.helm__row.is-active .helm__main')?.textContent.trim() ?? null)
const tabRows = () =>
  api(page, () => [...document.querySelectorAll('.helm__group')][0]?.querySelectorAll('.helm__row .helm__main') && [...document.querySelectorAll('.helm__group')[0].querySelectorAll('.helm__row .helm__main')].map((e) => e.textContent.trim()))
await check('N9', '★★ 当前对话排最后;⇥ 预览另一条而面板不关、焦点不丢;Esc 切回来', async () => {
  await closeHelm()
  const home = await activeTab()
  ok(home, `前置:认得出当前标签(${home})`)
  await openMini()
  const rows = await tabRows()
  eq(rows.length, 2, `还开着两条(${JSON.stringify(rows)})`)
  eq(rows[1], `对话 ${home.slice(1)}`, '当前那条在最后')
  const other = rows[0]
  eq(await activeRow(), other, '一开就停在上一条上')
  await page.keyboard.press('Tab')
  await until(async () => (await activeTab()) !== home, { label: '⇥ 切过去了' })
  await sleep(500)
  eq(await page.locator('.helm').count(), 1, '面板还开着')
  ok(await api(page, () => document.activeElement?.classList.contains('helm__input') ?? false), '焦点还在 helm 输入框')
  await page.keyboard.press('Escape')
  await sleep(500)
  eq(await activeTab(), home, 'Esc 之后回到原来那条')

  await openMini()
  await page.keyboard.press('Enter')
  await sleep(500)
  ok((await activeTab()) !== home, '回车 = 切到上一条')
})

await check('N10', '★ `@词` 按对话内容筛;没有同名的就给「新建对话」', async () => {
  await openMini()
  await page.keyboard.type('@北极星')
  await sleep(400)
  eq((await tabRows()).length, 2, '两条对话里都有这个词')
  await page.keyboard.press('Control+k')
  await page.keyboard.type('@没有这个词')
  await sleep(400)
  ok(!(await srcNames()).includes('打开的对话'), '内容里没有 ⇒ 那一档空着')
  await page.keyboard.press('Control+k')
  await page.keyboard.type('zz91 新起的名字')
  await sleep(400)
  eq(JSON.stringify(await srcNames()), JSON.stringify(['新建对话']), '只剩新建')
  await page.keyboard.press('Enter')
  await sleep(600)
  const t = await api(page, () => document.querySelector('.pane--chat .tabbar .tab.is-active .tab__title')?.textContent.trim())
  eq(t, 'zz91 新起的名字', '新对话的标题')
})

await M.app.close()
process.exit(report() ? 0 : 1)
