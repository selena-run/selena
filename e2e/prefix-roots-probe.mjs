// ⌃H / ⌃C / ⌥G / ⌥S / ⌃X r / ⌃X ⌃L 这几棵前缀树,和逐个替换 —— 端到端。
//
// 单测按的是状态机和各自的函数;只有真起一次应用才看得见的是这几件:
//   ① 主进程真的为这几个根进等待态,而且那一记**没有漏进正文**(⌃H 从前是退格,⌥G / ⌥S 在 mac
//      上打得出 © / ß)—— 吞没吞只有 before-input-event 那一层说得准;
//   ② 一串键走到底之后,落点在真的编辑器上:行号、滚动、存盘、重开;
//   ③ 逐个替换问话期间,答的 y / n 不落进正文,走完一记 ⌃/ 整轮撤掉。
//
// ⌃C 那棵(C1 起)只在 mac 上是前缀,别处 ⌃C 是复制。主进程在**每一记**当场看 process.platform,所以
// 别的平台上把它换成 darwin、按完那一记 ⌃C 就换回来,走的是同一段代码;换得这么短,是因为起终端、
// 起 agent 也看它。渲染层那份 platform 换不掉,这几条不碰靠它的东西(提示上画的是 ⌃ 还是 Ctrl)。
// 有几块面板的 ⌃C 是它们自己的:终端(中断)、magit、⌥M / 的搜索面板、批量编辑。那几支各自的探针用
// page.keyboard,绕过主进程,看不出 ⌃C 有没有被前缀截走 —— 所以在这儿重按一遍。
//
// ⚠️ 前缀键走 `webContents.sendInputEvent`(CDP 派发的不经过 before-input-event);
//    打字和答 y / n 走 page.keyboard。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/prefix-roots-probe.mjs

import { execFileSync } from 'child_process'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { launchApp, api, group, check, clickPanelToggle, pushAgentEvent, report, ok, eq, has, sleep, until, DOC_TOP } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'

group('前缀树:⌃H ⌃C ⌥G ⌥S ⌃X r ⌃X ⌃L,逐个替换')

const G = gitProject()
const git = (...a) => execFileSync('git', a, { cwd: G.dir, stdio: 'pipe' })
git('branch', 'side')
git('stash', 'push', '-q', '-m', '先放一边', 'mod-39.ts')
const WORDS = 'alpha one\nalpha two\nalpha three\nalpha four\n'
writeFileSync(join(G.dir, 'words.txt'), WORDS)

// 三条提问,每条后面垫够高 —— ⌃C ⌃P / ⌃C ⌃N 才有得翻。
const LOG = []
for (let q = 1; q <= 3; q++) {
  LOG.push({ id: LOG.length + 1, kind: 'user', text: `第 ${q} 问` })
  for (let i = 0; i < 12; i++) LOG.push({ id: LOG.length + 1, kind: 'assistant', text: `第 ${q} 轮第 ${i} 段说明。` })
}

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    // 终端那几条要往登录 shell 里打字。家目录里一份 zsh 配置都没有的话,zsh 可能先弹新用户向导,把字吃掉。
    '.zshrc': '',
    // 连不上的网关:发得出去,没有真回复,也不弹登录框。
    'model-config.json': { ...defaultSeed()['model-config.json'], accountId: 'gateway' },
    'projects.json': G.registry,
    'selena-state.json': {
      version: 1,
      // 右侧标签默认没有数字键。C6 要一条「按住 ⌃ 会亮编号」的标签条,才看得出松手之后灭没灭。
      keybindings: { 'select-right-tab': 'ctrl+num' },
      tabs: [{ id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pG', sessionId: null, log: LOG }],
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
const ctrl = (k) => press(k, /[a-z]/.test(k) ? `Key${k.toUpperCase()}` : 'Slash', ['control'])
const alt = (k) => press(k, `Key${k.toUpperCase()}`, ['alt'])
const bare = (k) => press(k, `Key${k.toUpperCase()}`)

const input = page.locator('.chat__input[data-active="true"]')
const echo = () => api(page, () => document.querySelector('.echobar__note')?.textContent ?? '')
const which = () => api(page, () => document.querySelectorAll('.whichkey__row, .whichkey__cap').length > 0)
const prompt = () => api(page, () => document.querySelector('.minibuf__prompt')?.textContent ?? '')
const line = async () => Number(await page.locator('.line-numbers.active-line-number').first().textContent())
const docPath = () => page.locator('.editor__monaco').first().getAttribute('data-doc-path')
/** 编辑器里看得见的那几行。Monaco 画空格用的是 nbsp。 */
const code = () =>
  api(page, () =>
    [...document.querySelectorAll('.editor__monaco .view-line')]
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      .map((l) => l.textContent.replaceAll('\u00a0', ' '))
      .join('\n')
  )
const esc = async () => {
  await press('Escape', 'Escape')
  await sleep(250)
}
async function openFile(name) {
  await page.click(`.ftree__row:has-text("${name}")`)
  await until(async () => (await docPath().catch(() => ''))?.endsWith(name), { label: `打开 ${name}` })
  await sleep(700)
  await page.locator('.editor__monaco .view-line').first().click()
  await page.keyboard.press(DOC_TOP)
}

await check('P1', '★ 输入框里 ⌃H:出帮助那一层,字一个没少;再按 ⌃H 全列出来', async () => {
  await input.click()
  await input.fill('hello')
  await ctrl('h')
  await sleep(1100)
  ok(await which(), '⌃H 之后该有提示面板')
  eq(await input.inputValue(), 'hello', '⌃H 从前是退格 —— 现在不许删字')
  await esc()
  eq(await input.inputValue(), 'hello', '取消之后正文还是原样')
})

await check('P2', '⌃H k 问一记键:弹出说明;⌃H c 只在底栏答一行', async () => {
  await ctrl('h')
  await bare('k')
  await until(() => api(page, () => !!document.querySelector('.descr__prompt')), { label: '等你按那一记' })
  await ctrl('f')
  await until(() => api(page, () => !!document.querySelector('.descr__title')), { label: '说明出来' })
  await esc()
  ok(!(await api(page, () => !!document.querySelector('.descr'))), 'Esc 收起说明')
  await ctrl('h')
  await bare('c')
  await sleep(300)
  await ctrl('f')
  await sleep(400)
  ok(!(await api(page, () => !!document.querySelector('.descr__title'))), '⌃H c 不弹说明块')
  ok((await echo()).length > 0, `底栏该有一行(实际「${await echo()}」)`)
  eq(await input.inputValue(), 'hello', '问键的那几记都没进正文')
})

await check('P3', '★ 输入框里 ⌥G / ⌥S:只出提示面板,字不进正文', async () => {
  await input.click()
  for (const k of ['g', 's']) {
    await alt(k)
    await sleep(1100)
    ok(await which(), `⌥${k.toUpperCase()} 之后该有提示面板`)
    await esc()
  }
  eq(await input.inputValue(), 'hello', '正文原样')
  await input.fill('')
})

await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 10_000 })

await check('P4', '★ ⌃U 200 ⌥G g 不问直接跳;⌥G g 输 120:8 跳过去', async () => {
  await openFile('long.ts')
  await ctrl('u')
  for (const d of ['2', '0', '0']) await press(d, `Digit${d}`)
  await alt('g')
  await bare('g')
  await sleep(500)
  eq(await prompt(), '', '给了数字就不该再问')
  eq(await line(), 200, '光标该到第 200 行')
  await alt('g')
  await bare('g')
  await until(async () => (await prompt()).includes('第几行'), { label: '底栏问行号' })
  await page.keyboard.type('120:8')
  await page.keyboard.press('Enter')
  await sleep(500)
  eq(await line(), 120, '光标该到第 120 行')
})

await check('P5', '★ ⌃X r m 记一枚代码书签,走开之后 ⌃X r b 跳得回来', async () => {
  await ctrl('x')
  await bare('r')
  await bare('m')
  await until(async () => (await prompt()).includes('书签叫什么'), { label: '底栏问名字' })
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('mark-120')
  await page.keyboard.press('Enter')
  await sleep(400)
  has(await echo(), 'mark-120', '底栏说记下了')
  await openFile('words.txt')
  await ctrl('x')
  await bare('r')
  await bare('b')
  await until(async () => (await prompt()).includes('哪一枚'), { label: '底栏问跳哪枚' })
  await page.keyboard.press('Enter')
  await until(async () => (await docPath())?.endsWith('long.ts'), { label: '换回 long.ts' })
  await sleep(700)
  eq(await line(), 120, '光标落在记的那一行')
})

await check('P6', '⌃X r l 列出来,⌥⇧D 删掉', async () => {
  await ctrl('x')
  await bare('r')
  await bare('l')
  await page.waitForSelector('.helm__row', { timeout: 8000 })
  has(await api(page, () => document.querySelector('.helm__row').textContent), 'mark-120', '那一枚在列表里')
  await press('d', 'KeyD', ['alt', 'shift'])
  await sleep(500)
  await esc()
  ok(!(await api(page, () => !!document.querySelector('.helm'))), '列表收了')
  await ctrl('x')
  await bare('r')
  await bare('b')
  await sleep(400)
  has(await echo(), '还没有书签', '删完就没有了')
})

await check('P7', '★ ⌃X ⌃L:改动 / 分支 / 开着的 / 放一边的都列得出来', async () => {
  await ctrl('x')
  await ctrl('l')
  await page.waitForSelector('.helm__row', { timeout: 8000 })
  await sleep(1200)
  const heads = await api(page, () => [...document.querySelectorAll('.helm__src .nm')].map((e) => e.textContent.trim()))
  // 先收面板再断言:这一条红了,不该连累后面点编辑器的几条。
  await esc()
  // 「分支」那段后面还带着「· 现在在 main」,比开头。
  for (const h of ['改动的文件', '分支', '已打开的', '放一边的改动'])
    ok(heads.some((x) => x.startsWith(h)), `少了「${h}」这一段(实际 ${heads.join(' / ')})`)
})

await check('P8', '★ 逐个替换:y 换 n 跳过,答的字不进正文;走完一记 ⌃/ 整轮撤掉', async () => {
  await openFile('words.txt')
  await press('5', 'Digit5', ['control', 'alt', 'shift'])
  await until(async () => (await prompt()).includes('换掉什么'), { label: '第一问' })
  await page.keyboard.type('alpha')
  await page.keyboard.press('Enter')
  await until(async () => (await prompt()).includes('换成'), { label: '第二问' })
  await page.keyboard.type('omega')
  await page.keyboard.press('Enter')
  await until(async () => (await echo()).includes('1/4'), { label: '开始一处处问' })
  await page.keyboard.press('y')
  await page.keyboard.press('n')
  await sleep(150)
  await page.keyboard.press('Space')
  await sleep(150)
  has(await echo(), 'y 换', '空格不算「换」,只把能按什么说出来')
  await page.keyboard.press('!')
  await sleep(400)
  has(await echo(), '换了 3 处', '走完报个数')
  eq((await code()).trimEnd(), 'omega one\nalpha two\nomega three\nomega four', '换的、跳过的都对,答的字没进正文')
  await ctrl('/')
  await sleep(300)
  eq((await code()).trimEnd(), WORDS.trimEnd(), '一记撤销回到替换之前')
})

await check('P9', '★ 编辑器里 ⌥G / ⌥S:只出提示面板,正文不动', async () => {
  for (const k of ['g', 's']) {
    await alt(k)
    await sleep(1100)
    ok(await which(), `⌥${k.toUpperCase()} 之后该有提示面板`)
    await esc()
  }
  eq((await code()).trimEnd(), WORDS.trimEnd(), '正文原样')
})

// ── ⌃C ──────────────────────────────────────────────────────────────────────

const platform = (to) => M.app.evaluate((_e, p) => void Object.defineProperty(process, 'platform', { value: p, configurable: true }), to)
/** 一记 ⌃C。只有它按下去那一刻要看平台。 */
async function ctrlC() {
  if (process.platform !== 'darwin') await platform('darwin')
  await ctrl('c')
  if (process.platform !== 'darwin') await platform(process.platform)
}
const cc = async (k) => {
  await ctrlC()
  await ctrl(k)
}
const focusIn = (sel) => api(page, (s) => !!document.activeElement?.closest(s), sel)
/** 前缀没有截走这记 ⌃C:提示面板不出来(它按住约一秒才摊开),底栏也没说「没有绑定」。 */
async function notPrefix(where) {
  await sleep(1100)
  ok(!(await which()), `${where}里的 ⌃C 是它自己的,不该弹出前缀面板`)
}

await check('C1', '★ 输入框里 ⌃C:出提示面板,字没进正文也没被复制走', async () => {
  await M.app.evaluate(({ clipboard }) => clipboard.writeText('别动我'))
  await input.click()
  await input.fill('ship it')
  await page.keyboard.press('ControlOrMeta+a')
  await ctrlC()
  await sleep(1100)
  ok(await which(), '⌃C 之后该有提示面板')
  await esc()
  eq(await input.inputValue(), 'ship it', '正文原样')
  eq(await M.app.evaluate(({ clipboard }) => clipboard.readText()), '别动我', '剪贴板没动')
})

/** 光标在对话里的哪一条上。 */
const rowAtPoint = () =>
  api(page, () => {
    const n = getSelection().focusNode
    return (n?.nodeType === 3 ? n.parentElement : n)?.closest?.('.chat__row')?.textContent.trim().slice(0, 40) ?? ''
  })
await check('C2', '★ 从输入框按 ⌃C ⌃P 往上翻提问,⌃C ⌃N 往下', async () => {
  const seen = []
  for (const k of ['p', 'p', 'n']) {
    await cc(k)
    await sleep(500)
    seen.push(await rowAtPoint())
  }
  const at = seen.map((t) => Number(/第 (\d) 问/.exec(t)?.[1]))
  ok(at[0] > 1 && at[1] === at[0] - 1 && at[2] === at[0], `该是往上两条、再往下一条(实际 ${JSON.stringify(seen)})`)
})

// 先停、后发:「正在写」是推进来的,真发过一句之后网关是死的,那一轮随时会自己结束,抢在停下前头。
await check('C3', '★ ⌃C ⌃K 让它停下,⌃C ⌃C 发送', async () => {
  await input.click()
  await input.fill('')
  await pushAgentEvent(M.app, { kind: 'busy', runId: 't1', busy: true })
  await page.waitForSelector('.composer__send.is-stop')
  await cc('k')
  has(await echo(), '让它停下了', '底栏')
  await pushAgentEvent(M.app, { kind: 'busy', runId: 't1', busy: false })
  await page.waitForSelector('.composer__send:not(.is-stop)')

  await input.fill('ship it')
  await cc('c')
  await until(async () => (await input.inputValue()) === '', { label: '⌃C ⌃C 发出去,输入框空了' })
  ok(await api(page, () => [...document.querySelectorAll('.chat__row')].some((r) => r.textContent.includes('ship it'))), '对话里有刚发的那句')
})

await check('C4', '★ ⌃C c 记待办:录入框出来、光标在里面;Esc 收掉', async () => {
  await input.click()
  await ctrlC()
  await bare('c')
  await until(() => focusIn('.tp-qa__ta'), { label: '光标在录入框里' })
  eq(await page.locator('.tp-qa__ta').inputValue(), '', '按的那个 c 没进录入框')
  await esc()
  await until(async () => !(await page.locator('.tp-qa__ta').count()), { label: '录入框收了' })
})

await check('C5', '★ ⌃C a 到待办:整层打开,焦点在里面', async () => {
  await input.click()
  await ctrlC()
  await bare('a')
  await page.waitForSelector('.tasks-stage:not(.is-hidden):not(.is-capture)')
  await until(() => focusIn('[data-focus-region="tasks"]'), { label: '焦点在待办里' })
  await esc()
  await page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached' })
})

/** 右侧那排标签上亮着几个数字角标。 */
const badges = () =>
  api(page, () => [...document.querySelectorAll('.pane--preview .tabbar .tabnum')].filter((n) => n.getBoundingClientRect().width > 0 && +getComputedStyle(n).opacity > 0.5).length)
await check('C6', '★ 右侧标签绑成 ⌃数字:按住 ⌃ 亮出编号;就着这记 ⌃ 按完 ⌃C ⌃P 松手,编号灭掉', async () => {
  await input.click()
  await send({ type: 'keyDown', keyCode: 'Control', code: 'ControlLeft', modifiers: ['control'] })
  await sleep(600)
  ok((await badges()) > 0, '前提:按住 ⌃ 亮了')
  if (process.platform !== 'darwin') await platform('darwin')
  for (const k of ['c', 'p']) {
    await send({ type: 'keyDown', keyCode: k, code: `Key${k.toUpperCase()}`, modifiers: ['control'] })
    await sleep(80)
    await send({ type: 'keyUp', keyCode: k, code: `Key${k.toUpperCase()}`, modifiers: ['control'] })
    await sleep(80)
  }
  if (process.platform !== 'darwin') await platform(process.platform)
  await send({ type: 'keyUp', keyCode: 'Control', code: 'ControlLeft', modifiers: [] })
  await sleep(400)
  eq(await badges(), 0, '松手之后还亮着的')
})

await check('C7', '★ 终端里 ⌃C 是中断:sleep 100 立刻停下,提示符回来', async () => {
  const flag = join(G.dir, 'after-int')
  await alt('m')
  await bare('j')
  await bare('t')
  await page.waitForSelector('.terminal__host', { timeout: 15_000 })
  await sleep(1500)
  await page.click('.terminal__host')
  await until(() => focusIn('.terminal__host'), { label: '焦点在终端里' })
  await page.keyboard.type('sleep 100\n')
  await sleep(800)
  await ctrlC()
  await notPrefix('终端')
  await page.keyboard.type(`touch '${flag}'\n`)
  await until(() => existsSync(flag), { label: '后一条命令跑了(= sleep 真的被打断)', timeout: 8000 })
})

await check('C8', '★ magit 里 ⌃C ⌃C 是它自己的总菜单', async () => {
  await input.click()
  await alt('m')
  await bare('g')
  await bare('s')
  await page.waitForSelector('.magit .mg-row', { timeout: 20_000 })
  await until(() => focusIn('.magit'), { label: '焦点在 magit 里' })
  await ctrlC()
  await notPrefix(' magit ')
  await ctrl('c')
  await until(() => api(page, () => document.querySelector('.magit__transient')?.dataset.menu === 'magit-dispatch'), { label: 'magit 的总菜单' })
  await ctrl('g')
  await bare('q')
  await until(async () => !(await page.locator('.magit').count()), { label: 'magit 收了' })
})

await check('C9', '★ ⌥M / 里 ⌃C ⌃E 摊开来改,改完 ⌃C ⌃C 写回文件', async () => {
  await alt('m')
  await press('/', 'Slash')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await page.locator('.helm__input').fill('alpha two')
  await until(async () => (await page.locator('.helm__row').count()) > 0, { label: '搜到了', timeout: 15_000 })
  await sleep(300)
  await ctrlC()
  await notPrefix('搜索面板')
  await ctrl('e')
  await page.waitForSelector('.agedit .monaco-editor .view-line', { timeout: 30_000 })
  await until(() => focusIn('.agedit .monaco-editor'), { label: '焦点在正文里' })
  await page.keyboard.press('End')
  await page.keyboard.type(' ok')
  await ctrlC()
  await notPrefix('批量编辑')
  await ctrl('c')
  await page.locator('.agedit').waitFor({ state: 'detached', timeout: 8000 })
  eq(readFileSync(join(G.dir, 'words.txt'), 'utf8'), WORDS.replace('alpha two', 'alpha two ok'), '写进文件了')
})

await M.app.close()
process.exit(report() ? 0 : 1)
