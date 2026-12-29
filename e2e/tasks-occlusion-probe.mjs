// 待办铺满主区时的两处遮挡:
//   ① 标题栏的下拉(布局)向下展开,被待办 / 草稿纸那一层盖住 —— 标题栏自成一层(z 200),里面的单子
//      再高也越不过主区浮层(≤ --z-modal - 1)。改法:下拉开着时把 `.titlebar` 抬到 --z-modal。
//   ② 窗口矮、终端开着时,详情里「状态 / 计划 / 标签」那几行不肯缩,备注被挤成 0 高、裁在终端后面。
//
// 判据一律「这个点最上面是谁」(elementFromPoint)加几何,不看类名在不在 —— 被盖住 / 被裁掉的东西,
// DOM 里照样好好的。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/tasks-occlusion-probe.mjs

import { launchApp, group, check, report, ok, eq, shot, sleep, until, clickPanelToggle, panelOpen, mountAllSkinCss } from './harness.mjs'
import { defaultSeed, meetingTask } from './seeds.mjs'

group('待办铺满时:标题栏下拉不被盖住、备注不被挤没')

const today = new Date()
today.setHours(23, 30, 0, 0)
const LONG_INFO = Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 条议程:把上一轮的结论过一遍,定下一步谁来做`).join('\n')
const seedTasks = {
  version: 1,
  workflow: { active: ['TODO', 'NEXT', 'WAITING'], done: ['DONE', 'CANCELLED'] },
  clocks: [],
  tasks: [
    {
      id: 'o-plain',
      title: '字段很多的一条',
      state: 'TODO',
      tags: ['写作', '复盘'],
      recurrence: null,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      scheduled: today.toISOString(),
      notes: Array.from({ length: 30 }, (_, i) => `备注第 ${i + 1} 段。`).join('\n\n'),
      source: { kind: 'manual' }
    },
    meetingTask(30, { id: 'o-meet', sourceInfo: LONG_INFO }),
    // 没排日子的一条:看板那条侧栏从待排池里点开(今天可能是周末,日列会收着)。
    {
      id: 'o-pool',
      title: '待排的一条',
      state: 'TODO',
      tags: [],
      recurrence: null,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      scheduled: null,
      notes: Array.from({ length: 30 }, (_, i) => `备注第 ${i + 1} 段。`).join('\n\n'),
      source: { kind: 'manual' }
    }
  ]
}

const M = await launchApp({ macKeys: true, seed: { ...defaultSeed(), 'tasks.json': seedTasks } })
const { page, app } = M
await page.waitForSelector('.composer__box textarea', { timeout: 15_000 })
const size = async (w, h) => {
  await app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setContentSize(s.w, s.h), { w, h })
  await until(() => page.evaluate((s) => innerWidth === s.w && innerHeight === s.h, { w, h }), { label: `窗口 ${w}×${h}` })
}
const goto = (t) => app.evaluate(({ BrowserWindow }, x) => BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', x), t)
const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

await size(1280, 800)
if (!(await panelOpen(page, 'terminal'))) await clickPanelToggle(page, '底部终端')
await page.waitForSelector('.termdock:not(.termdock--hidden)', { timeout: 10_000 })

/** 单子里每一行的中心,此刻最上面是不是它自己。返回被盖住的那几行。 */
const covered = () =>
  page.evaluate(() => {
    const menu = document.querySelector('.layoutpick__menu')
    if (!menu) return ['单子没开']
    return [...menu.querySelectorAll('.picker__opt')].flatMap((el) => {
      const b = el.getBoundingClientRect()
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
      return el.contains(hit) ? [] : [`${el.innerText.split('\n')[0]} ← ${hit?.className || hit?.tagName}`]
    })
  })
const LAYOUT_BTN = '.titlebar .layoutpick__btn'
const z = () =>
  page.evaluate(() => ({
    bar: Number(getComputedStyle(document.querySelector('.titlebar')).zIndex),
    modal: Number(getComputedStyle(document.documentElement).getPropertyValue('--z-modal'))
  }))

// ── ① 标题栏下拉 ─────────────────────────────────────────────────────────────
await goto({ kind: 'tasks' })
await page.waitForSelector('.tasks-stage:not(.is-hidden) .tv-card', { timeout: 15_000 })
const barClosed = (await z()).bar

await check('O1', '待办开着,点「布局」:七行全露在外面,点得着', async () => {
  await page.locator(LAYOUT_BTN).click()
  await page.waitForSelector('.layoutpick__menu', { timeout: 4_000 })
  await shot(page, 'tasks-occl-layout')
  eq((await covered()).join(' | '), '', '被盖住的行')
  eq(await page.locator('.layoutpick__menu .picker__opt').count(), 7, '三条预设 + 四块面板')
})

await check('O2', '每套皮下都一样', async () => {
  const bad = []
  const was = await page.evaluate(() => document.documentElement.dataset.skin)
  for (const id of await mountAllSkinCss(page)) {
    await page.evaluate((s) => document.documentElement.setAttribute('data-skin', s), id)
    await frame()
    const c = await covered()
    if (c.length) bad.push(`${id}: ${c.join(' | ')}`)
  }
  await page.evaluate((s) => document.documentElement.setAttribute('data-skin', s), was)
  eq(bad.join('\n'), '', '哪套皮下被盖住')
})

await check('O3', '单子里那颗「终端」真点得到:点一下收、再点一下开,单子不收', async () => {
  // force 不行:要的就是「真鼠标落下去的是它」。
  const row = page.locator('.layoutpick__menu [aria-label="底部终端"]')
  await row.click({ timeout: 4_000 })
  eq(await panelOpen(page, 'terminal'), false, '终端收起来了')
  await row.click({ timeout: 4_000 })
  eq(await panelOpen(page, 'terminal'), true, '终端又开了')
  eq(await page.locator('.layoutpick__menu').count(), 1, '单子还开着')
})

await check('O4', '单子还开着时弹设置:设置照样盖住标题栏和单子', async () => {
  // 用 DOM 的 click():不派发 pointerdown,单子就不会先自己收掉 —— 要的正是两样同时在。
  await page.evaluate(() => document.querySelector('.titlebar [aria-label="设置"]').click())
  await page.waitForSelector('.perm-overlay', { timeout: 5_000 })
  const r = await page.evaluate(() => {
    const at = (el) => {
      const b = el.getBoundingClientRect()
      return !!document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)?.closest('.perm-overlay')
    }
    return { menu: !!document.querySelector('.layoutpick__menu'), bar: at(document.querySelector('.titlebar .brand')), pick: at(document.querySelector('.layoutpick__btn')) }
  })
  ok(r.menu, '前提:单子还开着(否则这条什么都没验)')
  ok(r.bar && r.pick, `设置的遮罩该盖住标题栏(品牌 ${r.bar}、布局按钮 ${r.pick})`)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.perm-overlay', { state: 'detached', timeout: 5_000 })
})

await check('O5', '单子收掉,标题栏的层级还原', async () => {
  if (await page.locator('.layoutpick__menu').count()) await page.keyboard.press('Escape')
  await page.waitForSelector('.layoutpick__menu', { state: 'detached', timeout: 4_000 })
  const { bar, modal } = await z()
  eq(bar, barClosed, '收掉后的 z-index')
  ok(bar < modal, `平时该低于 --z-modal(${bar} / ${modal})`)
})

// ── ② 备注 ───────────────────────────────────────────────────────────────────
/** 备注的正文区露出来多高(和详情栏、终端都裁过),正中最上面是不是它;上面那几行还能不能滚到底。 */
const geom = () =>
  page.evaluate(() => {
    const q = (s) => document.querySelector(s)
    const col = q('.tv-detail').getBoundingClientRect()
    const term = q('.termdock:not(.termdock--hidden)')?.getBoundingClientRect()
    const floor = Math.min(col.bottom, term && term.height > 0 ? term.top : innerHeight)
    const body = q('.tv-note .tv-mdx-body[contenteditable="true"]')
    const box = body.closest('.mdxeditor').getBoundingClientRect()
    const bar = q('.tv-note .mdxeditor-toolbar').getBoundingClientRect()
    const top = Math.max(bar.bottom, col.top)
    const bottom = Math.min(box.bottom, floor)
    const hit = bottom > top ? document.elementFromPoint(box.left + box.width / 2, (top + bottom) / 2) : null
    const meta = q('.tv-d-meta')
    const inner = q('.tv-d-inner')
    return {
      seen: Math.round(bottom - top),
      own: !!hit?.closest('.tv-note'),
      more: getComputedStyle(meta).getPropertyValue('--tv-more').trim(),
      tools: Math.round(bar.height),
      metaOver: meta.scrollHeight - meta.clientHeight,
      metaH: Math.round(meta.getBoundingClientRect().height),
      colOver: inner.scrollHeight - inner.clientHeight,
      title: q('.tv-d-head').getBoundingClientRect().top >= col.top - 1
    }
  })
const openDetail = async (id) => {
  await goto({ kind: 'tasks', taskId: id })
  await page.waitForFunction(
    (t) => document.querySelector('.tv-detail .tv-title-in')?.value === t || document.querySelector('.tv-detail .tv-title-ro')?.textContent === t,
    seedTasks.tasks.find((x) => x.id === id).title,
    { timeout: 10_000 }
  )
  await page.waitForSelector('.tv-note .tv-mdx-body[contenteditable="true"]', { timeout: 10_000 })
  if (!(await page.locator('.tv-fields').count())) await page.locator('.tv-fields-toggle').click()
  await sleep(350) // detail-in 那段滑入
}
const MIN = 80 // 上内边距 12 + 三行字(14px × 1.65)

for (const [k, id, what] of [
  ['N1', 'o-plain', '普通待办'],
  ['N2', 'o-meet', '会议(多一块会议信息)']
]) {
  await check(k, `1280×800、终端开着、字段展开:${what}的备注看得见、写得了`, async () => {
    await openDetail(id)
    const g = await geom()
    await shot(page, `tasks-occl-note-${id}`)
    ok(g.seen >= MIN, `备注正文露出 ${g.seen}px,至少要 ${MIN}`)
    ok(g.own, '正中那一点最上面该是备注')
    ok(g.title, '标题那一行还在')
    eq(g.colOver, 0, '这个尺寸字段和备注各滚各的就够,整列不该再套一条滚动条')
    ok(g.metaOver > 0 && g.more === '32px', `下面还有字段,底边该渐隐(还有 ${g.metaOver}px,渐隐 ${g.more})`)
  })
}

await check('N2b', '每套皮下备注都露得出来', async () => {
  await openDetail('o-plain')
  const bad = []
  const was = await page.evaluate(() => document.documentElement.dataset.skin)
  for (const id of await mountAllSkinCss(page)) {
    await page.evaluate((s) => document.documentElement.setAttribute('data-skin', s), id)
    await frame()
    const g = await geom()
    if (g.seen < MIN || !g.own) bad.push(`${id}: 露出 ${g.seen}px,归它 ${g.own}`)
    await shot(page, `tasks-occl-skin-${id}`)
  }
  await page.evaluate((s) => document.documentElement.setAttribute('data-skin', s), was)
  eq(bad.join('\n'), '', '哪套皮下备注太矮')
})

await check('N3', '被压短的那几行滚得到底,最后一行「来源」露得出来', async () => {
  const r = await page.evaluate(async () => {
    const line = document.querySelector('.tv-src-line')
    line.scrollIntoView({ block: 'nearest' })
    const meta = document.querySelector('.tv-d-meta')
    meta.scrollTop = meta.scrollHeight
    await new Promise((f) => requestAnimationFrame(() => requestAnimationFrame(f)))
    const b = line.getBoundingClientRect()
    return {
      on: !!document.elementFromPoint(b.left + 12, b.top + b.height / 2)?.closest('.tv-src-line'),
      more: getComputedStyle(meta).getPropertyValue('--tv-more').trim()
    }
  })
  ok(r.on, '「来源」行够不着')
  eq(r.more, '0px', '到底了就不该再渐隐')
})

await check('N3b', '光标在清单上按 z:字段区缩着,备注照样拿到光标、插入点在眼里', async () => {
  await openDetail('o-plain')
  await page.evaluate(() => document.querySelector('.tasks-stage .tv-card[data-tid="o-plain"], .tasks-stage .tv-card.is-sel')?.focus())
  await page.keyboard.press('z')
  await page.waitForFunction(() => !!document.activeElement?.closest('.tv-mdx-body'), null, { timeout: 4_000 })
  await frame()
  const r = await page.evaluate(() => {
    const c = getSelection().getRangeAt(0).cloneRange()
    const el = c.startContainer.nodeType === 3 ? c.startContainer.parentElement : c.startContainer
    const b = el.getBoundingClientRect()
    return { text: el.closest('p')?.textContent, top: !!document.elementFromPoint(b.left + 6, b.top + b.height / 2)?.closest('.tv-mdx-body') }
  })
  eq(r.text, '备注第 30 段。', '停在末尾那一段')
  ok(r.top, '那一段看得见')
})

await check('N4', '再矮(1280×620):字段和备注都留着能用的高度,装不下的整列滚得到', async () => {
  await size(1280, 620)
  await openDetail('o-plain')
  const g = await geom()
  ok(g.metaH >= 80, `字段那几行只剩 ${g.metaH}px`)
  await page.evaluate(() => document.querySelector('.tv-note').scrollIntoView({ block: 'end' }))
  await frame()
  const after = await geom()
  await shot(page, 'tasks-occl-note-620')
  ok(after.seen >= MIN && after.own, `滚到底之后备注露出 ${after.seen}px(归它:${after.own})`)
})

await check('N5', '高窗口、终端收着:和以前一样,字段全摊开、备注吃掉剩下的,没有多余的滚动', async () => {
  await size(1280, 1000)
  // 用终端自己头上的 ×,不经过标题栏的单子 —— 那是 O 组在验的事,别让它连累这条。
  if (await panelOpen(page, 'terminal')) await page.locator('.termdock [aria-label="关闭终端"]').first().click({ timeout: 4_000 })
  await openDetail('o-plain')
  const g = await geom()
  eq(g.metaOver, 0, '字段那一段不该能滚')
  eq(g.colOver, 0, '整列不该能滚')
  eq(g.more, '0px', '没有更多就不渐隐')
  ok(g.seen > 300, `备注该拿到大头(实际 ${g.seen})`)
})

await check('N6', '1280×800、终端开着:排期看板右边那条 340 宽的侧栏,备注一样看得见', async () => {
  await size(1280, 800)
  if (!(await panelOpen(page, 'terminal'))) await clickPanelToggle(page, '底部终端')
  await page.locator('.tv-head .tv-view button', { hasText: '排期' }).click()
  await page.locator('.tp-pool .tp-card[data-bid="o-pool"]').click({ timeout: 5_000 })
  await page.locator('.tp-qd__full').click({ timeout: 5_000 })
  await page.waitForSelector('.tasksv.is-board.is-split .tv-note .tv-mdx-body[contenteditable="true"]', { timeout: 5_000 })
  if (!(await page.locator('.tv-detail .tv-fields').count())) await page.locator('.tv-fields-toggle').click()
  await sleep(350)
  const g = await geom()
  await shot(page, 'tasks-occl-note-board')
  ok(g.seen >= MIN && g.own, `备注正文露出 ${g.seen}px(工具条 ${g.tools}px,归它:${g.own})`)
  ok(g.metaH >= 80, `字段那几行只剩 ${g.metaH}px`)
})

eq(M.pageErrors.length, 0, `页面错误 ${M.pageErrors.join(' | ')}`)
await app.close()
report()
