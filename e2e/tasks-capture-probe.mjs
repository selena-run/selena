// 记待办 2026-12-18 的真机验收:全局 `⌥M a a` 叫出录入框(记完收回、焦点回原处、撤销条画在外面)、
// `⌥M a j` 跳到待办(从 `j k` 搬来)、录入框里的钟点(带钟点 = 钉住)。提交键照旧:⌘⏎ 加入 / ⌘⇧⏎ 加入并排期。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/tasks-capture-probe.mjs
//
// ⚠️ 前缀键必须走 webContents.sendInputEvent(路由挂在主进程 before-input-event 上);录入框里打字、
//    提交键走 page.keyboard(那是 textarea 自己的 onKeyDown)—— 两条路别混(probe-two-key-paths)。
// ⚠️ 非 mac 上提交键是 Ctrl(组件里判 metaKey || ctrlKey),前缀键是 Ctrl+M(keybind-defaults 的 leader)。

import { launchApp, check, group, report, ok, eq, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const created = new Date(Date.now() - 3 * 86_400_000).toISOString()
const seedTasks = {
  version: 1,
  workflow: { active: ['TODO', 'NEXT'], done: ['DONE'] },
  clocks: [],
  tasks: [{ id: 'k-1', title: '已有的一条', state: 'TODO', tags: [], recurrence: null, createdAt: created, source: { kind: 'manual' } }]
}
const dayAt = (n, h = 0, m = 0) => {
  const d = new Date()
  d.setHours(h, m, 0, 0)
  d.setDate(d.getDate() + n)
  return d.getTime()
}

group('记待办 —— ⌥M a a / 钟点')

const M = await launchApp({ seed: { ...defaultSeed(), 'tasks.json': seedTasks } })
const { page, app } = M
const MAC = process.platform === 'darwin'
const MOD = MAC ? 'Meta' : 'Control'
const LEADER_MOD = MAC ? 'alt' : 'control'
const sendKey = (ev) => app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
async function tap(keyCode, code, modifiers = []) {
  await sendKey({ type: 'keyDown', keyCode, code, modifiers })
  await sendKey({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(120)
}
const leader = async (...keys) => {
  await tap('m', 'KeyM', [LEADER_MOD])
  for (const k of keys) await tap(k, `Key${k.toUpperCase()}`)
}
const list = () => page.evaluate(() => window.api.tasks.list())
const byTitle = async (t) => (await list()).tasks.find((x) => x.title === t)
const stageUp = () => page.locator('.tasks-stage:not(.is-hidden)').count()
const activeIs = (sel) => page.evaluate((s) => document.activeElement?.matches(s) ?? false, sel)
const COMPOSER = '.composer__box textarea'

await page.waitForSelector(COMPOSER, { timeout: 15_000 })
const focusComposer = () => page.evaluate((s) => document.querySelector(s)?.focus(), COMPOSER)

// 「只露录入框」(2026-12-22):层开着但清单整块 visibility:hidden,录入框单独 visible。
// 判据量**实际 computed visibility**,不只看类名 —— 类挂上了、CSS 没生效的话类名判据照样绿。
const vis = (sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? getComputedStyle(el).visibility : 'missing' }, sel)
const captureOnlyShape = async () => {
  eq(await vis('.tasks-stage .tv-body'), 'hidden', '清单不可见')
  eq(await vis('.tasks-stage .tv-head'), 'hidden', '待办 head 不可见')
  eq(await vis('.tasks-stage .tp-qa'), 'visible', '录入框可见')
  eq(await vis('.tasks-stage .tp-qa__ta'), 'visible', '录入框里的输入区可见')
  eq(await page.locator('.titlebar__tasks.is-active').count(), 0, '标题栏待办按钮不亮')
}

await check('G1', '输入框里按 ⌥M a a:只弹录入框(清单不露面),焦点在录入框里', async () => {
  await focusComposer()
  eq(await stageUp(), 0, '起手待办层关着')
  await leader('a', 'a')
  await page.waitForSelector('.tasks-stage.is-capture:not(.is-hidden) .tp-qa textarea', { timeout: 15_000 })
  await until(() => activeIs('.tp-qa__ta'), { label: '焦点在录入框' })
  await captureOnlyShape()
})

await check('G2', '带钟点的一行:预览有图钉 + 钟点;⌘⏎ 加入 → 钉住、钟点对、层收回、焦点回输入框、撤销条在外面', async () => {
  await page.keyboard.type('评审切流方案 ~1h @明天15:00 ^后天 17:30')
  await page.waitForSelector('.tp-qa__row .tv-when.is-pinned', { timeout: 3_000 })
  const when = await page.locator('.tp-qa__row .tv-when.is-pinned').innerText()
  ok(when.includes('15:00'), `预览「${when}」带 15:00`)
  await page.keyboard.press(`${MOD}+Enter`)
  await until(async () => !!(await byTitle('评审切流方案')), { label: '加进去了' })
  const t = await byTitle('评审切流方案')
  eq(new Date(t.scheduled).getTime(), dayAt(1, 15), 'scheduled = 明天 15:00')
  eq(t.pinned, true, 'pinned')
  eq(new Date(t.deadline).getTime(), dayAt(2, 17, 30), 'deadline = 后天 17:30')
  eq(t.scheduledEnd, undefined, '不写 scheduledEnd(写了会被认成会议)')
  await page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached', timeout: 8_000 })
  await until(() => activeIs(COMPOSER), { label: '焦点回到对话输入框' })
  await page.waitForSelector('.tp-toast.is-app', { timeout: 3_000 })
  ok((await page.locator('.tp-toast.is-app').innerText()).includes('加了 1 条'), '外面那条撤销条的文案')
})

await check('G3', '外面那条撤销条能撤', async () => {
  await page.locator('.tp-toast.is-app button').click()
  await until(async () => !(await byTitle('评审切流方案')), { label: '撤掉了' })
})

await check('G4', '⌥M a a 之后 Esc:录入框和待办层一起收回、焦点回原处,草稿留着', async () => {
  await focusComposer()
  await leader('a', 'a')
  await page.waitForSelector('.tasks-stage:not(.is-hidden) .tp-qa textarea', { timeout: 15_000 })
  await until(() => activeIs('.tp-qa__ta'), { label: '焦点在录入框' })
  await page.keyboard.type('先记一笔')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached', timeout: 8_000 })
  await until(() => activeIs(COMPOSER), { label: '焦点回到对话输入框' })
  // 草稿还在:再叫一次,原样回来。
  await leader('a', 'a')
  await page.waitForSelector('.tasks-stage:not(.is-hidden) .tp-qa textarea', { timeout: 15_000 })
  eq(await page.locator('.tp-qa textarea').inputValue(), '先记一笔', '草稿')
})

await check('G4b', '只露录入框时点录入框外面:收起、焦点回原处、草稿留着;再叫一次仍是只露录入框', async () => {
  // 接着 G4:录入框开着(transient)。点主区左上角那片空白。
  const box = await page.locator('.tasks-stage').boundingBox()
  await page.mouse.click(box.x + 30, box.y + 30)
  await page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached', timeout: 8_000 })
  await until(() => activeIs(COMPOSER), { label: '焦点回到对话输入框' })
  await focusComposer()
  await leader('a', 'a')
  await page.waitForSelector('.tasks-stage.is-capture:not(.is-hidden) .tp-qa textarea', { timeout: 15_000 })
  eq(await page.locator('.tp-qa textarea').inputValue(), '先记一笔', '草稿')
  await captureOnlyShape()
})

await check('G4c', '只露录入框时点标题栏待办按钮:摊开成整层、录入框留着;之后 Esc 只收录入框', async () => {
  await page.locator('.titlebar__tasks').click()
  await page.waitForSelector('.tasks-stage:not(.is-capture):not(.is-hidden) .tv-card', { timeout: 8_000 })
  eq(await vis('.tasks-stage .tv-body'), 'visible', '清单露出来了')
  eq(await page.locator('.tp-qa textarea').count(), 1, '录入框还开着')
  eq(await page.locator('.titlebar__tasks.is-active').count(), 1, '标题栏按钮亮了')
  await page.locator('.tp-qa textarea').focus()
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator('.tp-qa').count()) === 0, { label: '录入框收了' })
  await sleep(300)
  eq(await stageUp(), 1, '层还开着(已经不是临时的了)')
})

await check('G5', '待办层本来开着时按 ⌥M a a:加完层留着(只收录入框),撤销条在层里', async () => {
  // 接着 G4c:层是正经开着的。先收掉,再走 ⌥M a j 正经打开层。
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached', timeout: 8_000 })
  await leader('a', 'j')
  await page.waitForSelector('.tasks-stage:not(.is-hidden) .tv-card', { timeout: 15_000 })
  await leader('a', 'a')
  await page.waitForSelector('.tp-qa textarea', { timeout: 5_000 })
  await until(() => activeIs('.tp-qa__ta'), { label: '焦点在录入框' })
  await page.keyboard.press(`${MOD}+Enter`)
  await until(async () => !!(await byTitle('先记一笔')), { label: '⌘⏎ 加入' })
  await sleep(400)
  eq(await stageUp(), 1, '层还开着')
  eq(await page.locator('.tp-toast.is-app').count(), 0, '没往外画')
  eq(await page.locator('.tasks-stage .tp-toast:not(.is-app)').count(), 1, '撤销条在层里')
})

await check('G6', '⌘⇧⏎ = 加入并 AI 排期:切到看板、排期弹层出来;只写日期的不钉', async () => {
  await page.keyboard.press('a')
  await page.waitForSelector('.tp-qa textarea', { timeout: 5_000 })
  await page.keyboard.type('只写日期的 @明天')
  await page.keyboard.press(`${MOD}+Shift+Enter`)
  await until(async () => !!(await byTitle('只写日期的')), { label: '加进去了' })
  const t = await byTitle('只写日期的')
  eq(new Date(t.scheduled).getTime(), dayAt(1), '明天 0 点')
  eq(t.pinned, undefined, '不钉')
  await page.waitForSelector('.tv-pop--ai', { timeout: 5_000 })
})

await check('G7', '普通地开待办(⌥M a j)再 Esc:焦点回到叫它出来的输入框(useLeave 那一拍空档的回归)', async () => {
  // 修之前:App 把焦点还给输入框之后,active 假→真回弹一次,待办的「刚打开」effect 又把焦点停回清单,
  // 层藏起来后掉 body —— 和录入框无关,是 motion.ts useLeave 的老毛病(2026-12-18)。
  await page.keyboard.press('Escape') // 收掉 G6 的排期弹层
  await sleep(200)
  if (await stageUp()) {
    await page.keyboard.press('Escape')
    await page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached', timeout: 8_000 })
  }
  await focusComposer()
  await leader('a', 'j')
  await page.waitForSelector('.tasks-stage:not(.is-hidden)', { timeout: 8_000 })
  // G6 把它留在排期看板上:看板落在今天那列的卡上,清单落在行上。
  await until(() => activeIs('.tasks-stage .tp-card, .tasks-stage .tv-card, .tasks-stage .tv-body'), { label: '焦点进了待办' })
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tasks-stage.is-hidden', { state: 'attached', timeout: 8_000 })
  await sleep(400) // 过了退场时长再看:修之前焦点先在输入框、0.18s 后才掉 body
  ok(await activeIs(COMPOSER), `焦点在输入框(实际 ${await page.evaluate(() => document.activeElement?.className)})`)
})

await check('G8', '只露录入框时 ⌘⇧⏎:摊开成整层看板、排期弹层出来(不收层)', async () => {
  // 接着 G7:层关着、焦点在输入框。
  eq(await stageUp(), 0, '起手待办层关着')
  await leader('a', 'a')
  await page.waitForSelector('.tasks-stage.is-capture:not(.is-hidden) .tp-qa textarea', { timeout: 15_000 })
  await until(() => activeIs('.tp-qa__ta'), { label: '焦点在录入框' })
  await page.keyboard.type('从外面排期 @明天')
  await page.keyboard.press(`${MOD}+Shift+Enter`)
  await until(async () => !!(await byTitle('从外面排期')), { label: '加进去了' })
  await page.waitForSelector('.tv-pop--ai', { timeout: 5_000 })
  await page.waitForSelector('.tasks-stage:not(.is-capture):not(.is-hidden)', { timeout: 3_000 })
  eq(await vis('.tasks-stage .tv-body'), 'visible', '看板露出来了')
})

await app.close()
report()
