// 面板、项目、搜索、文件、标签那几组补上的键 —— 端到端。
//
// 单测各管一段(方向怎么挑、搜索怎么收窄、问路径那几步),下面这些只有真起一次应用才看得见:
//   ① **⌥M w 加方向键**走的是屏幕上的位置:每一块的选择器对不对、量到的框对不对,jsdom 里
//      全是 0×0;落点对不对也要看真焦点。
//   ② **⌥M w ⇥** 靠的是「光标到过哪几块」,点过去的那次由焦点上报记下来,不经过命令。
//   ③ 主进程真的按得出这些路径 —— 方向键、⇥、⌃ 加方向键都是第一次出现在前缀里。
//   ④ 只搜点名的几个文件:helm → preload → IPC → 目录遍历,断一处都是「搜出整个项目」。
//
// 按键走 `webContents.sendInputEvent`(前缀键在主进程的 before-input-event 上);往已经聚焦的
// 输入框里打字才用 page.keyboard。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/panel-keys-probe.mjs

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { api, check as run, eq, group, has, launchApp, ok, report, sleep, until } from './harness.mjs'
import { defaultSeed, pluginsOnly, projects } from './seeds.mjs'

group('面板 / 项目 / 搜索 / 文件 / 标签那几组补上的键')

const P = projects()
const put = (rel, text) => {
  mkdirSync(join(P.dirA, rel, '..'), { recursive: true })
  writeFileSync(join(P.dirA, rel), text)
}
// NEEDLE 四个文件都有:开着的两个、同目录没开的一个、别处的一个。范围收窄错了,多出来的那几行一眼看见。
put('src/one.ts', 'export const a = 1\nexport const b = "NEEDLE one"\n')
put('src/two.ts', 'export const c = "NEEDLE two"\n')
put('src/unopened.ts', 'export const d = "NEEDLE unopened"\n')
put('other/far.ts', 'export const e = "NEEDLE far"\n')
put('doc.md', '# 标题\n\n正文\n')
put('src/gone.ts', 'export const f = 1\n')
// GBK 的「名字」。
put('src/gbk.ts', Buffer.concat([Buffer.from('export const g = "'), Buffer.from([0xc3, 0xfb, 0xd7, 0xd6]), Buffer.from('"\n')]))

const tab = (id, title, sessionId = null) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'pA',
  sessionId,
  log: []
})

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    // 换风格包那条要有第二套可换。
    'plugins.json': pluginsOnly(['hello-skin'], [resolve(fileURLToPath(import.meta.url), '../../plugins/public/hello-skin')]),
    'selena-state.json': { version: 1, tabs: [tab('t1', '第一条', '11111111-1111-4111-8111-111111111111'), tab('t2', '第二条')], activeTabId: 't1' }
  }
})
const { page, app } = M
// 自动保存关掉:开着的话停手 0.8 秒就存了,「没存的改动」那几条量不到东西。它只在挂载时读一次。
await page.evaluate(() => localStorage.setItem('selena.editorAutoSave', '0'))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn')
await sleep(800)

const send = (ev) =>
  app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)

const CODE = { '/': 'Slash', '=': 'Equal', '-': 'Minus', 0: 'Digit0', Tab: 'Tab', Escape: 'Escape' }
/** 一记键:`'w'`、`'C-x'`、`'S-c'`、`'Left'`。 */
async function key(spec) {
  const mods = { 'C-': 'control', 'S-': 'shift', 'M-': 'alt' }
  const modifiers = []
  let k = spec
  while (mods[k.slice(0, 2)]) {
    modifiers.push(mods[k.slice(0, 2)])
    k = k.slice(2)
  }
  const code = CODE[k] ?? (/^[a-z]$/.test(k) ? `Key${k.toUpperCase()}` : `Arrow${k}`)
  await send({ type: 'keyDown', keyCode: k, code, modifiers })
  await send({ type: 'keyUp', keyCode: k, code, modifiers })
  await sleep(120)
}
const keys = async (line) => {
  for (const k of line.split(' ')) await key(k)
  await sleep(350)
}

/** 光标在哪一块。 */
const at = () =>
  api(page, () => {
    const el = document.activeElement
    const where = [
      ['历史', '.sidebar'],
      ['文件树', '.editor__tree'],
      ['终端', '.termdock'],
      ['草稿纸', '.scratch'],
      ['右侧', '.pane--preview'],
      ['对话', '.pane--chat']
    ].find(([, sel]) => el?.closest(sel))
    return where?.[0] ?? `哪块都不在(${el?.tagName}.${el?.className})`
  })
const said = () => api(page, () => document.querySelector('.echobar__note')?.textContent ?? '')
const helm = () =>
  api(page, () => ({
    name: document.querySelector('.helm__prompt')?.textContent ?? '',
    rows: [...document.querySelectorAll('.helm__row .helm__main')].map((e) => e.textContent.trim())
  }))
/** 打一个词,等它搜完。 */
async function search(q) {
  await page.keyboard.type(q)
  await until(async () => (await helm()).rows.length > 0, { label: `搜「${q}」落地` })
  await sleep(250)
  return [...new Set((await helm()).rows.map((r) => r.replace(/:\d+$/, '')))].sort()
}
const esc = async () => {
  await key('Escape')
  await sleep(250)
}
/** 编辑器里开着的是哪份。title 第二行是「点击:在文件树中定位」。 */
const opened = () =>
  api(page, () => document.querySelector('.editor[data-project="pA"] .editor__path')?.getAttribute('title')?.split('\n')[0] ?? '')
/** ⌥M p f 开一个文件。 */
async function open(name) {
  await keys('M-m p f')
  await page.waitForSelector('.helm__input', { timeout: 8000 })
  await page.keyboard.type(name)
  await sleep(500)
  await page.keyboard.press('Enter')
  await until(async () => (await opened()).endsWith(name), { label: `${name} 打开了` })
  await sleep(500)
}
/** 一条验收。上一条红在半路时它的面板还开着,盖住后面几条会一起带红 —— 开头先收掉,红的才是真红的那条。 */
const check = (id, name, fn) =>
  run(id, name, async () => {
    for (let i = 0; i < 3 && ((await seen('.helm')) || (await seen('.minibuf__input'))); i++) await esc()
    await fn()
  })
const clip = () => app.evaluate(({ clipboard }) => clipboard.readText())
const seen = (sel) => api(page, (s) => [...document.querySelectorAll(s)].some((e) => e.getBoundingClientRect().width > 0), sel)
const clocks = () => JSON.parse(readFileSync(join(M.profile, 'tasks.json'), 'utf8')).clocks

await check('K1', '对照组:⌥M w 那一层列得出方向键和 ⇥', async () => {
  await key('M-m')
  await key('w')
  await sleep(1200)
  const caps = await api(page, () => [...document.querySelectorAll('.whichkey__cap')].map((e) => e.textContent))
  await esc()
  for (const k of ['←', '↓', '↑', '→', process.platform === 'darwin' ? '⇥' : 'Tab'])
    ok(caps.includes(k), `面板组里该有 ${k}(实际 ${caps.join(' ')})`)
})

await check('K2', '★ ⌥M w /:右侧没开时打开它', async () => {
  // 对照:起手右侧是收着的,不然下面那句等于没验。
  if (await seen('.panes > .pane--preview')) await keys('M-m w r')
  ok(!(await seen('.panes > .pane--preview')), '前置:右侧收着')
  await keys('M-m w /')
  await until(() => seen('.panes > .pane--preview'), { label: '右侧开了' })
})

// 「代码」那一格一次只摆一份,所以另一份单独摊成标签。
await open('two.ts')
await page.locator('.ftree__row', { hasText: 'two.ts' }).click({ button: 'right' })
await page.getByText('在新标签页中打开', { exact: true }).click()
await sleep(500)
await open('one.ts')

await check('K3', '★★ ⌥M w ← / →:按屏幕上的位置一块一块挪,到头说一句', async () => {
  if (!(await seen('.panes > .sidebar'))) await keys('M-m w l')
  await keys('M-m 0')
  eq(await at(), '文件树', '⌥M 0 到文件树')
  // 四块各在哪儿,由屏幕说了算 —— 照量到的左边界排,再看按出来的次序跟不跟它一致。
  const left = await api(page, () =>
    [
      ['历史', '.panes > .sidebar'],
      ['对话', '.panes > .pane--chat'],
      ['文件树', '.editor__tree'],
      ['右侧', '.panes > .pane--preview .monaco-editor']
    ]
      .map(([n, s]) => [n, [...document.querySelectorAll(s)].find((e) => e.getBoundingClientRect().width > 0)])
      .map(([n, el]) => [n, el.getBoundingClientRect().left])
      .sort((a, b) => a[1] - b[1])
      .map(([n]) => n)
  )
  eq(left.length, 4, '前置:四块都在屏幕上')
  for (let i = 0; i < 4 && (await at()) !== left[0]; i++) await keys('M-m w Left')
  eq(await at(), left[0], '一路往左,停在最左边那块')
  await keys('M-m w Left')
  eq(await at(), left[0], '再往左没有了,光标不动')
  has(await said(), '左边没有面板了', '底栏')
  for (const want of left.slice(1)) {
    await keys('M-m w Right')
    eq(await at(), want, `往右一块(次序 ${left.join(' → ')})`)
  }
  await keys('M-m w h')
  eq(await at(), left[2], 'h 和 ← 一样')
})

await check('K4', '★★ ⌥M w ↓ / ↑:下去是终端,上来回到刚才那块', async () => {
  await keys('M-m j t')
  await until(async () => (await at()) === '终端', { label: '终端开了' })
  await keys('M-m w Up')
  const back = await at()
  ok(back !== '终端', `往上离开了终端(实际 ${back})`)
  eq(back, '文件树', '上面并排好几块,去刚才待的那块')
  await keys('M-m w j')
  eq(await at(), '终端', 'j 和 ↓ 一样')
  await keys('M-m w Down')
  has(await said(), '下边没有面板了', '底栏')
  await keys('M-m w k')
  eq(await at(), '文件树', 'k 和 ↑ 一样')
})

await check('K5', '★★ ⌥M w ⇥:在两块之间来回;用鼠标点过去的也算', async () => {
  await keys('M-m w Tab')
  eq(await at(), '终端', '回到刚才的终端')
  await keys('M-m w Tab')
  eq(await at(), '文件树', '再按回来')
  await page.locator('.chat__input[data-active="true"]').click()
  await sleep(300)
  eq(await at(), '对话', '前置:点进对话')
  await keys('M-m w Tab')
  eq(await at(), '文件树', '点过去之前待的那块')
  await keys('M-m w Tab')
  eq(await at(), '对话', '再按回到点过的对话')
})

await check('K6', '★ ⌥M p r:列的是打开过的,正看着的排最后', async () => {
  await keys('M-m p r')
  const h = await helm()
  eq(h.name, '最近打开的文件', '面板名')
  eq(h.rows.join(' '), 'two.ts one.ts', '两份,没打开过的不在')
  await esc()
})

await check('K7', '★★ ⌥M s b:只搜开着的那两个', async () => {
  await keys('M-m s b')
  has((await helm()).name, '开着的 2 个文件', '面板名说清范围')
  eq((await search('NEEDLE')).join(' '), 'src/one.ts src/two.ts', '命中的文件')
  await esc()
})

await check('K8', '★★ ⌥M s d:只搜手上这个文件的目录', async () => {
  await keys('M-m s d')
  has((await helm()).name, 'src', '面板名说清是哪个目录')
  eq((await search('NEEDLE')).join(' '), 'src/one.ts src/two.ts src/unopened.ts', '命中的文件')
  await esc()
})

await check('K9', '★ ⌥M f y c / f y d:复制「路径:行:列」和所在目录', async () => {
  await page.locator('.pane--preview .view-line:visible').nth(1).click({ position: { x: 2, y: 5 } })
  await page.keyboard.press('Home')
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight')
  await keys('M-m f y c')
  eq(await clip(), `${join(P.dirA, 'src', 'one.ts')}:2:4`, '行、列都从 1 数')
  await keys('M-m f y d')
  eq(await clip(), `${join(P.dirA, 'src')}/`, '所在目录')
})

await check('K10', '★★ ⌥M f c:复制一份,没存的改动也在里头,人留在原处', async () => {
  await page.keyboard.type('ZZ')
  ok(!readFileSync(join(P.dirA, 'src/one.ts'), 'utf8').includes('ZZ'), '前置:盘上那份还没变')
  await keys('M-m f c')
  const box = page.locator('.minibuf__input')
  await box.waitFor({ timeout: 5000 })
  eq(await box.inputValue(), 'src/one.ts', '起手填着它自己的路径')
  await box.fill('src/copied/one-copy.ts')
  await page.keyboard.press('Enter')
  const to = join(P.dirA, 'src', 'copied', 'one-copy.ts')
  await until(async () => (await helm()).rows.join(' ') === 'src/copied/', { label: '还没有这个目录,先问一句' })
  ok(!existsSync(to), '还没答应,什么都没建')
  await page.keyboard.press('Enter')
  await until(() => existsSync(to), { label: '那份文件写出来了' })
  has(readFileSync(to, 'utf8'), 'expZZort const b', '写的是编辑器里此刻的字')
  eq(await opened(), 'src/one.ts', '还在原来那份')
  await until(async () => (await said()).includes('已复制一份到 src/copied/one-copy.ts'), { label: '底栏说复制到哪儿了' })
})

await check('K10b', '★★ ⌥M f c 撞上已有的先问;答应了真的盖掉', async () => {
  await keys('M-m f c')
  await page.locator('.minibuf__input').fill('src/unopened.ts')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.helm', { timeout: 5000 })
  await sleep(300)
  has(readFileSync(join(P.dirA, 'src/unopened.ts'), 'utf8'), 'NEEDLE unopened', '还没答应,没动它')
  await page.keyboard.press('Enter')
  await until(() => readFileSync(join(P.dirA, 'src/unopened.ts'), 'utf8').includes('NEEDLE one'), { label: '盖掉了' })
})

await check('K10c', '★ ⌥M s b 搜的是盘上那份:有没存的改动,结果旁边会说;存了就不说', async () => {
  const note = async () => {
    await keys('M-m s b')
    await search('NEEDLE')
    const n = await api(page, () => {
      const el = document.querySelector('.helm__echo')
      const r = el?.getBoundingClientRect()
      return { text: el?.textContent ?? '', seen: !!el?.contains(document.elementFromPoint(r.left + 4, r.top + r.height / 2)) }
    })
    await esc()
    return n
  }
  const n = await note()
  has(n.text, 'one.ts 有没存的改动', '面板那一行')
  ok(n.seen, '没被别的盖住')
  await keys('C-x C-s')
  await until(() => readFileSync(join(P.dirA, 'src/one.ts'), 'utf8').includes('ZZ'), { label: '存下去了' })
  eq((await note()).text, '', '存了之后')
})

await check('K10d', '★ ⌥M f c 遇上不是 UTF-8 的文件:不问路径,直说,指向「复制副本」', async () => {
  // 排在存过之后:手上有没存的改动时,换一个文件会先问一句。
  await open('gbk.ts')
  await keys('M-m f c')
  await until(async () => (await said()).includes('不是 UTF-8'), { label: '底栏说为什么不行' })
  ok(!(await seen('.minibuf__input')), '没有往下问')
  await open('one.ts')
})

await check('K11', '★ ⌥M b f:在访达里显示手上这个文件', async () => {
  await app.evaluate(({ shell }) => {
    globalThis.__shown = []
    shell.showItemInFolder = (p) => void globalThis.__shown.push(p)
  })
  await keys('M-m b f')
  eq((await app.evaluate(() => globalThis.__shown)).join(' '), realpathSync(join(P.dirA, 'src', 'one.ts')), '交给系统的路径(mac 上 /var 是 /private/var 的软链接)')
  await until(async () => (await said()).includes('在访达里显示 src/one.ts'), { label: '底栏说了' })
})

await check('K11b', '★ ⌥M b f:开着的那份已经不在盘上了,照实说', async () => {
  await open('gone.ts')
  rmSync(join(P.dirA, 'src/gone.ts'))
  await keys('M-m b f')
  await until(async () => (await said()).includes('盘上找不到「src/gone.ts」'), { label: '底栏说盘上没有' })
  eq((await app.evaluate(() => globalThis.__shown)).length, 1, '没再去碰访达')
  await open('one.ts')
})

await check('K12', '★★ ⌃X ⌃+ / ⌃0:字号变了,接着只按 + 还在变', async () => {
  const size = () =>
    page.locator('.pane--preview .view-line:visible').first().evaluate((el) => getComputedStyle(el).fontSize)
  const s0 = await size()
  await keys('C-x C-=')
  const s1 = await size()
  ok(parseFloat(s1) > parseFloat(s0), `大了一号(${s0} → ${s1})`)
  await keys('=')
  const s2 = await size()
  ok(parseFloat(s2) > parseFloat(s1), `接着只按 =,再大一号(${s1} → ${s2})`)
  await esc()
  await keys('C-x C-0')
  eq(await size(), s0, '⌃X ⌃0 还原')
  await esc()
})

await check('K13', '★ ⌃X ⌃→ / ⌃←:换标签', async () => {
  const active = () => api(page, () => document.querySelector('.pane--chat .tabbar .tab.is-active')?.textContent ?? '')
  await page.locator('.chat__input[data-active="true"]').click()
  has(await active(), '第一条', '前置')
  await keys('C-x C-Right')
  has(await active(), '第二条', '下一个')
  await keys('C-x C-Left')
  has(await active(), '第一条', '上一个')
})

await check('K14', '★ ⌃X t r:改标签的名字', async () => {
  await keys('C-x t r')
  const box = page.locator('.minibuf__input')
  await box.waitFor({ timeout: 5000 })
  eq(await box.inputValue(), '第一条', '框里填着现在的名字')
  await box.fill('改过的名字')
  await page.keyboard.press('Enter')
  await until(async () => (await said()).includes('改成了「改过的名字」'), { label: '底栏说改好了' })
})

await check('K15', '★ ⌥M j w:跳字(和 ⌘J 一样)', async () => {
  await keys('M-m j w')
  ok(await seen('.avy__hint'), '跳字的提示条出来了')
  await esc()
})

await check('K16', '★★ ⌥M a o C i / C c:开始计时;取消先问,答应了记录也不留', async () => {
  const n = clocks().length
  await keys('M-m a o S-c i')
  eq((await helm()).name, '开始计时', '先挑哪一条')
  await page.keyboard.type('看合同')
  await sleep(300)
  await page.keyboard.press('Enter')
  await until(() => clocks().length === n + 1, { label: '多了一段计时' })
  has(await said(), '开始给「看合同」计时', '底栏')
  await keys('M-m a o S-c c')
  eq(clocks().length, n + 1, '还没答应,记录还在')
  await page.keyboard.press('Enter')
  await until(() => clocks().length === n, { label: '记录删掉了' })
})

await check('K17', '★ ⌥M T n:换一套风格包,接着按 n 还在换', async () => {
  const skin = () => api(page, () => document.documentElement.dataset.skin ?? '')
  const s0 = await skin()
  await keys('M-m S-t n')
  const s1 = await skin()
  ok(s1 !== s0, `换了(${s0} → ${s1},底栏「${await said()}」)`)
  await keys('n')
  ok((await skin()) !== s1, '接着按 n 又换了')
  await esc()
})

await check('K18', '★★ 待办盖着的时候:⌥M w ↓ / ↑ 在它和终端之间走;⌥M f c 不去动盖在底下的文件', async () => {
  const inTasks = () => api(page, () => !!document.activeElement?.closest('.tasks-stage'))
  await keys('M-m a j')
  await until(inTasks, { label: '光标在待办里' })
  await keys('M-m f c')
  has(await said(), '不是文件', '底栏')
  ok(!(await seen('.minibuf__input')), '没有问路径')
  await keys('M-m w Down')
  eq(await at(), '终端', '下面是终端')
  await keys('M-m w Up')
  ok(await inTasks(), '上来还是待办')
})

/** 光标在文件树里,而且那一行真的露在最上面 —— 只看焦点,被整块盖住的树也算数。 */
const onVisibleTree = () =>
  api(page, () => {
    const row = document.activeElement?.closest('.ftree__row')
    const r = row?.getBoundingClientRect()
    return !!row && row.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
  })

await check('K19', '★★ ⌥M 0:待办、magit、草稿纸铺满时,盖着的先让开,光标落在看得见的文件树上', async () => {
  const covers = [
    ['待办', ['M-m a j'], ['.tasks-stage']],
    ['magit', ['M-m g s'], ['.magit-overlay']],
    ['草稿纸', ['M-m b s'], ['.scratch__box']],
    ['草稿纸叠着 magit', ['M-m g s', 'M-m b s'], ['.magit-overlay', '.scratch__box']]
  ]
  // 起手什么都没盖着。
  await keys('M-m 0')
  await until(onVisibleTree, { label: '前置:文件树露着' })
  for (const [name, open, layers] of covers) {
    for (const [i, line] of open.entries()) {
      await keys(line)
      await until(() => seen(layers[i]), { label: `前置:${layers[i]} 铺开了` })
    }
    await sleep(500)
    await keys('M-m 0')
    await until(async () => !(await seen(layers.join(', '))), { label: `${name}:收起了` })
    ok(await onVisibleTree(), `${name}:光标在看得见的文件树上(光标在${await at()})`)
  }
  // 占半边的:右半边正好压着右侧,得让;左半边没压着,留着。终端开着时那半张纸也还在(留白只算顶部那一截)。
  ok(await seen('.termdock:not(.termdock--hidden)'), '前置:终端开着')
  const half = (side) => api(page, (s) => document.querySelector('.scratch')?.classList.contains(s) === true, side)
  for (const side of ['is-right', 'is-left']) {
    await keys('M-m b s')
    for (let i = 0; i < 3 && !(await half(side)); i++) {
      await page.locator('.scratch button[title*="左半屏"]').first().click()
      await sleep(500)
    }
    ok(await half(side), `前置:草稿纸占半边(${side})`)
    await page.locator('.scratch__ta:visible').first().click()
    await keys('M-m 0')
    await sleep(700)
    ok(await onVisibleTree(), `草稿纸 ${side}:光标在看得见的文件树上(光标在${await at()})`)
    eq(await seen('.scratch__box'), side === 'is-left', `${side} 的草稿纸还在不在`)
  }
  await keys('M-m b s')
  if (await seen('.scratch__box')) await keys('C-x 0')
  ok(!(await seen('.scratch__box')), '收尾:草稿纸收起')
  await open('doc.md')
  await page.locator('.pane--preview [data-doc-fullscreen]:visible').first().click()
  await until(() => seen('.is-docfull'), { label: '文档全屏了' })
  await keys('M-m 0')
  await until(onVisibleTree, { label: '文档退了全屏,光标在文件树' })
})

await check('K20', '★★ ⌥M 0:单独打开的文件标签有没存的改动,先存上再走;存不上就留在原地', async () => {
  const disk = () => readFileSync(join(P.dirA, 'src/two.ts'), 'utf8')
  const type = async (text) => {
    await page.locator('.pane--preview .tab', { hasText: 'two.ts' }).first().click()
    await page.locator('.pane--preview .view-line:visible').first().click({ position: { x: 2, y: 5 } })
    await page.keyboard.press('Home')
    await page.keyboard.type(text)
    ok(!disk().includes(text), '前置:还没存')
  }
  await type('KEEP')
  await keys('M-m 0')
  await until(() => disk().startsWith('KEEP'), { label: '存上了' })
  await until(onVisibleTree, { label: '光标在文件树' })
  // 盘上那份被别处改过:写不进去。这时候走掉,标签一卸载,这几个字就没有露着的地方了。
  await type('MINE')
  writeFileSync(join(P.dirA, 'src/two.ts'), '// 别处改的\n')
  await keys('M-m 0')
  await until(async () => (await said()).includes('没存上 src/two.ts'), { label: '底栏说没存上' })
  eq(await at(), '右侧', '光标还在那个标签里')
  has(await api(page, () => [...document.querySelectorAll('.pane--preview .view-line')].map((e) => e.textContent).join('\n')), 'MINE', '改到一半的字还在眼前')
  eq(disk(), '// 别处改的\n', '盘上那份没被盖掉')
})

await app.close()
process.exit(report() ? 0 : 1)
