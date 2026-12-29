// 待办里照 org-agenda 的几串键,端到端:⌃C ⌃O 开链接、z / ⌃C ⌃Z 写备注、⌃C ⌃D 改截止、录入框里 ⌃C ⌃K 放弃。
//
// 单测在 task-commands.test.tsx。只有真起一次应用才看得见的是这几件:
//   ① ⌃C 前缀真的把第二记送到待办(主进程路由 → 渲染层),焦点在清单、详情、备注、录入框里都算;
//   ② 备注编辑器真的接住了光标:长备注滚到底、末尾是代码块 / 表格也落得进去、紧接着打的字不丢;
//   ③ 会议链接只交给系统浏览器,底栏、最近按过的键、M-x 历史、落盘的日志里都没有它(可能带登录票据);
//   ④ ⌥M a a 临时叫出来的录入框:放弃之后层收掉、撤销画在外面、点了整个拿回来。
//
// ⌃C 只在 mac 上是前缀,别处把主进程的 process.platform 换成 darwin、按完那一记就换回来(同 prefix-roots-probe)。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/tasks-org-keys-probe.mjs

import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative } from 'path'
import { launchApp, api, group, check, report, ok, eq, has, lacks, shot, sleep, until } from './harness.mjs'
import { defaultSeed, meetingTask } from './seeds.mjs'

group('待办:⌃C ⌃O / ⌃Z / ⌃D / ⌃K')

const TICKET = 'e2eTICKET7f3a'
const MEET = `https://meet.example.com/j/1?ticket=${TICKET}`
const LONG = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段,垫高用的。`).join('\n\n')
const today = new Date()
today.setHours(23, 30, 0, 0)
const task = (id, title, over = {}) => ({
  id,
  title,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: new Date(Date.now() - 86_400_000).toISOString(),
  scheduled: today.toISOString(),
  source: { kind: 'manual' },
  ...over
})
const seedTasks = {
  version: 1,
  workflow: { active: ['TODO', 'NEXT'], done: ['DONE'] },
  clocks: [],
  tasks: [
    meetingTask(6, { id: 'k-meet', sourceInfo: `${MEET} · 三楼` }),
    task('k-long', '备注很长', { notes: LONG }),
    task('k-code', '末尾是代码块', { notes: '先看这段\n\n```js\nconst a = 1\n```' }),
    task('k-table', '末尾是表格', { notes: '| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |' }),
    task('k-empty', '还没写备注'),
    task('k-link', '备注里有链接', { notes: '看 [文档](https://docs.example.com/a) 和 https://docs.example.com/b' })
  ]
}

const M = await launchApp({ macKeys: true, seed: { ...defaultSeed(), 'tasks.json': seedTasks } })
const { page, app } = M
const logs = []
page.on('console', (m) => logs.push(m.text()))
const COMPOSER = '.composer__box textarea'
await page.waitForSelector(COMPOSER, { timeout: 15_000 })
await app.evaluate(({ shell }) => {
  globalThis.__opened = []
  shell.openExternal = async (u) => void globalThis.__opened.push(u)
})
const opened = () => app.evaluate(() => globalThis.__opened)

// 底栏说过的每一句都记下来:一闪而过的也算说过。
await api(page, () => {
  window.__said = []
  let last = ''
  new MutationObserver(() => {
    const t = document.querySelector('.echobar__note')?.textContent ?? ''
    if (t && t !== last) window.__said.push(t)
    last = t
  }).observe(document.body, { childList: true, subtree: true, characterData: true })
})
const echo = () => api(page, () => document.querySelector('.echobar__note')?.textContent ?? '')
const echoHas = (part) => until(async () => (await echo()).includes(part), { timeout: 4_000, label: `底栏说「${part}」` })

const send = (ev) => app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
async function press(keyCode, code, modifiers = []) {
  await send({ type: 'keyDown', keyCode, code, modifiers })
  await send({ type: 'keyUp', keyCode, code, modifiers })
  await sleep(120)
}
const key = (k, modifiers) => press(k, `Key${k.toUpperCase()}`, modifiers)
const platform = (to) => app.evaluate((_e, p) => void Object.defineProperty(process, 'platform', { value: p, configurable: true }), to)
/** ⌃C 再加一记 ⌃k。 */
async function cc(k) {
  if (process.platform !== 'darwin') await platform('darwin')
  await key('c', ['control'])
  if (process.platform !== 'darwin') await platform(process.platform)
  await key(k, ['control'])
}
const leader = async (...ks) => {
  await key('m', ['alt'])
  for (const k of ks) await key(k)
}

const list = () => api(page, () => window.api.tasks.list().then((s) => s.tasks))
const byId = async (id) => (await list()).find((t) => t.id === id)
const focusRow = (id) => api(page, (i) => document.querySelector(`.tasks-stage [data-tid="${i}"]`)?.focus(), id)
const at = () =>
  api(page, () => {
    const a = document.activeElement
    if (a?.closest('.tv-note')) return 'notes'
    if (a?.matches('.tp-qa__ta')) return 'capture'
    if (a?.matches('.composer__box textarea')) return 'composer'
    return a?.closest('[data-tid]')?.getAttribute('data-tid') ?? a?.className ?? ''
  })
const landed = (where) => until(async () => (await at()) === where, { timeout: 4_000, label: `光标落在 ${where}` })
const esc = () => page.keyboard.press('Escape')

await leader('a', 'j')
await page.waitForSelector('.tasks-stage:not(.is-hidden) [data-tid="k-meet"]', { timeout: 15_000 })

await check('O1', '★ 光标停在会议上按 ⌃C ⌃O:会议链接交给系统浏览器,底栏只说打开了会议链接', async () => {
  await focusRow('k-meet')
  await cc('o')
  await until(async () => (await opened()).length === 1, { label: 'shell.openExternal 被叫到' })
  eq((await opened())[0], MEET, '交出去的就是会议链接')
  await echoHas('打开了会议链接')
})

await check('O2', '普通待办开备注里第一个链接;没有链接就说没有', async () => {
  await focusRow('k-link')
  await cc('o')
  await until(async () => (await opened()).length === 2, { label: '又开了一个' })
  eq((await opened())[1], 'https://docs.example.com/a', '备注里第一个')
  await echoHas('打开了备注里的链接')
  await focusRow('k-empty')
  await cc('o')
  await echoHas('这一条里没有链接')
  eq((await opened()).length, 2, '没再开')
})

await check('Z1', '★ z:光标落在长备注末尾,滚到看得见;紧接着打的字接在后面,z 自己没进去', async () => {
  await focusRow('k-long')
  await page.keyboard.press('z')
  await landed('notes')
  await page.keyboard.type('补一句')
  const seen = await api(page, () => {
    const r = getSelection().getRangeAt(0).getBoundingClientRect()
    const box = document.querySelector('.tv-note').getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, boxTop: box.top, boxBottom: Math.min(box.bottom, innerHeight) }
  })
  ok(seen.top >= seen.boxTop && seen.bottom <= seen.boxBottom + 1, `光标该在眼前(${JSON.stringify(seen)})`)
  await shot(page, 'tasks-org-keys-notes')
  await until(async () => (await byId('k-long')).notes?.endsWith('垫高用的。补一句'), { timeout: 6_000, label: '接在末尾、存下了' })
  await esc()
  await landed('k-long')
})

await check('Z2', '★ 一口气按 z 接着打字:一个都不丢,也没变成清单上的键', async () => {
  await focusRow('k-empty')
  await page.keyboard.press('z')
  await page.keyboard.type('hao\nma')
  await until(async () => (await byId('k-empty')).notes?.trim() === 'hao\n\nma', { timeout: 6_000 }).catch(async () => {
    eq((await byId('k-empty')).notes, 'hao\n\nma', '备注')
  })
  await landed('notes')
  eq(await page.locator('.tp-qa').count(), 0, '`a` 没去开录入框')
  await esc()
  await landed('k-empty')
})

for (const [id, name, tail, open] of [
  ['k-code', '代码块', '```', () => page.keyboard.press('z')],
  ['k-table', '表格', '| 2 |', () => cc('z')]
])
  await check(`Z3-${id}`, `备注末尾是${name}:光标进得去,打的字存得下,原来的内容还在`, async () => {
    await focusRow(id)
    await open()
    await page.keyboard.type('o')
    await landed('notes')
    await sleep(200)
    await page.keyboard.type('k')
    await until(async () => (await byId(id)).notes?.includes('ok'), { timeout: 6_000, label: '存下了' }).catch(() => {})
    const after = (await byId(id)).notes
    console.log(`  ${JSON.stringify(after)}`)
    has(after, '\n\nok', '打的字自成一段')
    has(after.replace(/\s+/g, ' '), tail.replace(/\s+/g, ' '), `${name}还在`)
    await shot(page, `tasks-org-keys-${id}`)
    await esc()
    if ((await at()) === 'notes') await esc()
    await landed(id)
  })

await check('Z4', '备注停在「Markdown 源码」那一档:一样到末尾', async () => {
  await focusRow('k-long')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.tv-detail .tv-note .tv-mdx-body')
  await page.locator('.tv-note [role="radio"]').last().click()
  await page.waitForSelector('.tv-note .cm-content')
  await focusRow('k-long')
  await page.keyboard.press('z')
  await landed('notes')
  await page.keyboard.type('源码')
  await until(async () => (await byId('k-long')).notes?.trim().endsWith('补一句源码'), { timeout: 6_000, label: '接在末尾、存下了' })
  await page.locator('.tv-note [role="radio"]').first().click()
  await esc()
  await sleep(200)
  if (await page.locator('.tv-detail').count()) await esc()
})

await check('D1', '★ ⌃C ⌃D:光标那行弹时间选择器,改的是截止;Esc 收掉、光标回那一行', async () => {
  await focusRow('k-empty')
  await cc('d')
  await page.waitForSelector('.wp-pop')
  await echoHas('的截止时间')
  await shot(page, 'tasks-org-keys-deadline')
  const before = (await byId('k-empty')).scheduled
  await page.locator('.wp-pop .wp-quick button').first().click()
  await until(async () => !!(await byId('k-empty')).deadline, { label: '截止存下了' })
  eq((await byId('k-empty')).scheduled, before, '计划日没动')
  await esc()
  await until(async () => !(await page.locator('.wp-pop').count()), { label: '选择器收了' })
  await landed('k-empty')
})

await check('D2', '会议:⌃C ⌃D 和 s 都不弹,说归源头管', async () => {
  for (const go of [() => cc('d'), () => page.keyboard.press('s')]) {
    await focusRow('k-empty')
    await focusRow('k-meet')
    await go()
    await echoHas('归它的源头管')
    eq(await page.locator('.wp-pop').count(), 0, '没弹')
    await sleep(300)
  }
})

await check('K1', '★ 录入框里 ⌃C ⌃K:清空收起,给「撤销」;点了字和光标都回来', async () => {
  await focusRow('k-empty')
  await page.keyboard.press('a')
  await landed('capture')
  await page.keyboard.type('买牛奶 @')
  await page.waitForSelector('.tp-qc')
  await cc('k')
  await until(async () => !(await page.locator('.tp-qa').count()), { label: '收起了' })
  eq(await page.locator('.tp-fab__dot').count(), 0, '没留草稿')
  await landed('k-empty')
  await shot(page, 'tasks-org-keys-discarded')
  await page.getByRole('button', { name: '撤销' }).click()
  await landed('capture')
  eq(await page.locator('.tp-qa__ta').inputValue(), '买牛奶 @', '字回来了')
  eq(await page.locator('.tp-qa__ta').evaluate((t) => t.selectionStart), 5, '光标也回来了')
})

await check('K2', '⌃C ⌃C 加入;框底写得下 mac 上那句长提示', async () => {
  // 这台机器上渲染层不当自己是 mac,提示是短的那句 —— 换成长的量一次有没有把按钮挤出去。
  const w = await api(page, () => {
    const keys = document.querySelector('.tp-qa__foot .tp-qa__keys')
    keys.textContent = '⌘⏎ / ⌃C ⌃C 加入 · ⌘⇧⏎ 加入并排期 · Esc 收起 · ⌃C ⌃K 放弃'
    const foot = keys.parentElement
    return { foot: foot.clientWidth, need: foot.scrollWidth, lines: Math.round(keys.getBoundingClientRect().height / parseFloat(getComputedStyle(keys).fontSize)) }
  })
  await shot(page, 'tasks-org-keys-foot')
  ok(w.need <= w.foot, `不许溢出(${JSON.stringify(w)})`)
  await page.keyboard.press('Backspace')
  await cc('c')
  await until(async () => (await list()).some((t) => t.title === '买牛奶'), { label: '加进去了' })
})

await check('K2b', '录入框开着,从终端切回待办:光标落进框里', async () => {
  await focusRow('k-empty')
  await page.keyboard.press('a')
  await landed('capture')
  await page.keyboard.type('写到一半')
  await leader('j', 't')
  await until(() => api(page, () => !!document.activeElement?.closest('.termpanel')), { timeout: 15_000, label: '光标到了终端' })
  await api(page, () => window.api.shortcuts.runCommand('other-panel'))
  await landed('capture')
  eq(await page.locator('.tp-qa__ta').inputValue(), '写到一半', '草稿还在')
  await cc('k')
  await landed('k-empty')
  await api(page, () => window.api.shortcuts.runCommand('toggle-terminal'))
  await until(async () => !(await page.locator('.termpanel:not(.termpanel--hidden)').count()), { label: '终端收了' })
  await focusRow('k-empty')
})

await check('K3', '★ ⌥M a a 临时叫出来的:⌃C ⌃K 连层一起收、光标回输入框;点外面那条「撤销」整个拿回来', async () => {
  await esc()
  await until(async () => !(await page.locator('.tasks-stage:not(.is-hidden)').count()), { label: '待办收了' }).catch(() => esc())
  await page.locator(COMPOSER).click()
  await leader('a', 'a')
  await landed('capture')
  await page.keyboard.type('先记一笔')
  await cc('k')
  await until(async () => !(await page.locator('.tasks-stage:not(.is-hidden)').count()), { label: '层收了' })
  await landed('composer')
  await shot(page, 'tasks-org-keys-away')
  await page.getByRole('button', { name: '撤销' }).click()
  await landed('capture')
  eq(await page.locator('.tp-qa__ta').inputValue(), '先记一笔', '字回来了')
  ok(await page.locator('.tasks-stage.is-capture').count(), '还是只露录入框的样子')
  await esc()
  await landed('composer')
})

await check('F1', '⌘F 没有搜索框可去的时候说一句:只露着录入框、看板上', async () => {
  await leader('a', 'a')
  await landed('capture')
  await key('f', ['meta'])
  await echoHas('这会儿没有搜索框')
  eq(await at(), 'capture', '光标没被带走')
  await esc()
  await landed('composer')
  await leader('a', 'j')
  await landed('k-empty').catch(() => focusRow('k-empty'))
  await key('f', ['meta'])
  await until(() => api(page, () => document.activeElement?.matches('[data-find-input="tasks"]')), { label: '清单上照旧进搜标题那个框' })
  await esc()
  await page.keyboard.press('Shift+V')
  await page.waitForSelector('.tp-card')
  await page.locator('.tp-card').first().focus()
  await until(async () => !(await echo()).includes('没有搜索框'), { timeout: 12_000, label: '上一句过去了' })
  await key('f', ['meta'])
  await echoHas('这会儿没有搜索框')
  await page.keyboard.press('Shift+V')
  await page.waitForSelector('.tasks-stage [data-tid="k-meet"]')
  await focusRow('k-meet')
})

await check('S1', '★ 票据哪儿都没留下:底栏、最近按过的键、控制台、落盘的文件', async () => {
  const said = await api(page, () => window.__said)
  ok(said.includes('打开了会议链接'), `底栏那句得真录到了(${JSON.stringify(said)})`)
  lacks(said.join('\n'), TICKET, '底栏说过的')
  lacks(said.join('\n'), 'http', '底栏说过的')
  await key('h', ['control'])
  await key('l')
  await until(() => api(page, () => /task-open-link/.test(document.body.innerText)), { label: '「最近按过的键」列出了开链接那一记' })
  lacks(await api(page, () => document.querySelector('[class*="helm"]')?.textContent ?? ''), TICKET, '最近按过的键')
  await esc()
  lacks(logs.join('\n'), TICKET, '控制台')
  lacks(await api(page, () => JSON.stringify({ ...localStorage })), TICKET, 'localStorage')
  const hits = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile() && statSync(p).size < 20_000_000 && readFileSync(p).includes(TICKET)) hits.push(relative(M.profile, p))
    }
  }
  walk(M.profile)
  console.log(`  含票据的文件:${JSON.stringify(hits)}`)
  eq(hits.filter((f) => !/^tasks[^/]*\.json/.test(f)).join(' '), '', '除了待办自己的存档')
})

eq(M.pageErrors.length, 0, `页面错误 ${M.pageErrors.join(' | ')}`)
await app.close()
report()
