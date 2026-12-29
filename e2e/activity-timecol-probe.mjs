// 待办页右边的时间栏(方案 A + 方案 D 的关联,2026-11-11)—— 真机接线核对。
// 单测(activity-timecol.test.tsx / activity-pending.test.tsx)钉住了各块自己的规则;这里只验
// 单测摸不到的那一段:种一天的分钟时间线 → 主进程切段 → 标题栏琥珀点 → 时间栏画出待对账块 →
// 点块出浮层落账 / 拖块到左边清单的行上落账 → 工时真的进了 tasks.json → 全清了点就灭。
//
// 种的是**昨天**的时间线(今天的话,探针在上午跑时 10 点那段还在未来)。昨天这五段:
// 10:00–10:30 github / 10:30–11:00 离开 / 11:00–11:20 Terminal / 11:20–14:00 离开 / 14:00–14:20 selena。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/activity-timecol-probe.mjs
// 截图(4 套皮 × 深浅):SHOTS=1 时额外写 e2e/shots/timecol-*.png

import { readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, check, group, report, ok, eq, sleep, mountAllSkinCss } from './harness.mjs'
import { defaultSeed, tasks } from './seeds.mjs'

group('待办页时间栏 —— 真机接线核对')

const pad = (n) => String(n).padStart(2, '0')
const y = new Date()
y.setDate(y.getDate() - 1)
const DAY = `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`
const mk = (h, m) => `${DAY}T${pad(h)}:${pad(m)}`
const localIso = (h, m) => new Date(y.getFullYear(), y.getMonth(), y.getDate(), h, m).toISOString()

const lines = []
for (let m = 0; m < 30; m++) lines.push({ m: mk(10, m), k: 'browser', app: 'Google Chrome', host: 'github.com', title: 'Pull requests · selena' })
for (let m = 0; m < 20; m++) lines.push({ m: mk(11, m), k: 'app', app: 'Terminal', bid: 'com.apple.Terminal' })
lines.push({ m: mk(11, 30), k: 'away' })
for (let m = 0; m < 20; m++) lines.push({ m: mk(14, m), k: 'selena', p: 'p-e2e' })

const M = await launchApp({
  seed: { ...defaultSeed(), 'tasks.json': tasks(), [`activity/${DAY}.jsonl`]: lines.map((l) => JSON.stringify(l)).join('\n') + '\n' }
})
const { page, app } = M
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 920))

const tasksJson = () => JSON.parse(readFileSync(join(M.profile, 'tasks.json'), 'utf8'))
/** tasks.json 是防抖写盘,落账后轮询到条件成立(最多 10 秒)。 */
const until = async (f) => {
  const t0 = Date.now()
  while (!f() && Date.now() - t0 < 10_000) await sleep(100)
  return f()
}
const ignoredOfDay = () => {
  const f = join(M.profile, 'activity', 'ignored.json')
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8'))[DAY] ?? []) : null
}
/** 时间栏里的一块待对账:按起止找(aria-label 的写法是「待对账 10:00–10:30,…」)。 */
const pend = (time) => page.locator(`.tc-b.is-pend[aria-label^="待对账 ${time}"]`)
const pendCount = (n) => page.waitForFunction((n) => document.querySelectorAll('.tc-b.is-pend').length === n, n, { timeout: 10_000 })
const bodyHas = (text) => page.waitForFunction((t) => document.body.innerText.includes(t), text, { timeout: 10_000 })

/** 全部皮;第一次截图时才挂插件皮的 CSS(只在 SHOTS 档用到)。 */
let SKINS = null
async function shots(tag) {
  if (!process.env.SHOTS) return
  mkdirSync('e2e/shots', { recursive: true })
  SKINS ??= await mountAllSkinCss(page)
  const was = await page.evaluate(() => [document.documentElement.dataset.skin, document.documentElement.dataset.theme])
  for (const skin of SKINS) {
    for (const theme of ['dark', 'light']) {
      await page.evaluate(
        ([s, th]) => {
          document.documentElement.setAttribute('data-skin', s)
          document.documentElement.setAttribute('data-theme', th)
        },
        [skin, theme]
      )
      await sleep(250)
      await page.screenshot({ path: `e2e/shots/timecol-${tag}-${skin}-${theme}.png` })
    }
  }
  await page.evaluate(([s, th]) => {
    if (s) document.documentElement.setAttribute('data-skin', s)
    if (th) document.documentElement.setAttribute('data-theme', th)
  }, was)
}

await check('T1', '标题栏待办按钮:有没对上的时间 ⇒ 琥珀点 + 提示;点它打开待办页,右边是时间栏', async () => {
  const btn = page.locator('.titlebar__tasks')
  await page.waitForSelector('.titlebar__tasks .titlebar__warn-dot', { timeout: 15_000 })
  eq(await btn.getAttribute('aria-label'), '待办(有没对上的时间)', 'aria-label')
  const title = await btn.getAttribute('title')
  // 2026-11-18:11:20–14:00 那段离开是规则建议丢掉的(160 分钟),不算进「没对上」,另起一句
  ok(title.includes('昨天 4 段') && title.includes('1 小时 40 分') && title.includes('另有 1 段建议丢掉'), `title(实际「${title}」)`)
  await btn.click()
  await page.waitForSelector('.tasks-stage:not(.is-hidden) .tv-side .tc', { timeout: 15_000 })
})

await check('T2', '时间栏翻到昨天:五块待对账,左边清单跟着翻到昨天', async () => {
  await page.locator('.tc-nav[aria-label="前一天"]').click()
  await pendCount(5)
  for (const t of ['10:00–10:30', '10:30–11:00', '11:00–11:20', '11:20–14:00', '14:00–14:20']) eq(await pend(t).count(), 1, `${t} 那一块`)
  // 渲染时间栏不许调模型:reconcile 是点块 / 让秘书猜时才调(这里只能间接看 —— 没有块是 is-open)
  eq(await page.locator('.tc-b.is-open').count(), 0, '没有块被自动打开')
  // 两条泳道本身不画底:曾经泳道的修饰类叫 tc-act,和浮层动作按钮 .tc-act 撞名,整条泳道被画成
  // 一根灰色胶囊(浅色皮最明显)。
  const lanes = await page.evaluate(() =>
    [...document.querySelectorAll('.tc-lane')].map((el) => getComputedStyle(el).backgroundColor)
  )
  eq(lanes, ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'], '泳道底色')
})
await check('T2b', '工作时间铺满第一屏(用户 2026-11-11:高度太高要滑);右栏随窗口变宽', async () => {
  const g = await page.evaluate(() => {
    const tc = document.querySelector('.tc')
    const r = tc.getBoundingClientRect()
    const a = document.querySelector('.tc-axis').getBoundingClientRect()
    return { tcH: tc.clientHeight, top: a.top - r.top, bottom: a.bottom - r.top, side: document.querySelector('.tv-side').getBoundingClientRect().width }
  })
  // 种的五段都在默认工作时间 10:00–19:00 里 → 不折,轴 = 10:00–19:00 整段
  eq(await page.locator('.tc-fold').count(), 0, '工作时间以内的一天不折')
  eq(await page.locator('.tc-hr span').first().innerText(), '10:00', '轴从工作时间开始,不从 09:00 / 00:00')
  ok(g.bottom <= g.tcH, `轴底在第一屏以内(轴底 ${g.bottom} / 列高 ${g.tcH})`)
  ok(g.bottom >= g.tcH - 40, `轴把第一屏铺满了(轴底 ${g.bottom} / 列高 ${g.tcH})`)
  ok(g.side > 420, `右栏比原来的 400px 宽(实际 ${g.side})`)
})
await shots('blocks')

// 2026-11-17:「按秘书猜的确认」一点就落账、看不到猜的是哪几段 → 改成先列出来核对。真模型探针里调不了,
// 在主进程把 reconcile 那条 handler 换成写死的猜测(前两段 → 和设计组对一版 / 回邮件,其余猜不出)。
// 2026-11-18:休息时间里的离开段带规则的「建议丢掉」—— 11:20–14:00 那段离开有 90 分钟落在午休空当里(过半在
// 工作时间外),于是核对这一批是「记 2 段 + 丢 1 段」。
await check('T2c', '「核对助理猜的 3 段」⇒ 浮层逐段列 时间 → 算给谁 / 丢掉,不落账;悬停一行轴上那块亮;「先不」什么都不落', async () => {
  const slots = (await page.evaluate((d) => window.api.activity.timeline(d), DAY)).slots
  eq(slots.length, 5, '待对账段数')
  eq(
    slots.map((s) => s.drop?.why ?? null),
    [null, null, null, '工作时间以外离开电脑', null],
    '只有 11:20–14:00 那段离开带规则的丢弃建议'
  )
  const card = {
    day: DAY,
    segments: slots.map((s, i) => ({ ...s, lark: [], suggestion: i === 0 ? { taskId: 't-a', by: 'model' } : i === 1 ? { taskId: 't-b', by: 'model' } : null }))
  }
  await app.evaluate(({ ipcMain }, c) => {
    ipcMain.removeHandler('activity:reconcile')
    ipcMain.handle('activity:reconcile', async () => c)
  }, card)
  const before = tasksJson().clocks.length
  // 2026-11-18:规则建议丢掉的段不用等秘书,猜之前就有一颗「核对建议丢掉的 1 段」
  eq(await page.locator('.tc-btn', { hasText: '核对建议丢掉的 1 段' }).count(), 1, '猜之前就能核对建议丢掉的')
  await page.locator('.tc-btn', { hasText: '让助理猜' }).click()
  const bulkBtn = page.locator('.tc-btn', { hasText: '核对助理猜的 3 段' })
  await bulkBtn.waitFor({ timeout: 10_000 })
  await bulkBtn.click()
  await page.waitForSelector('.tc-bulk', { timeout: 10_000 })
  const rows = await page.locator('.tc-bulk-list > li').allInnerTexts()
  eq(rows.length, 3, '列出来的段数')
  ok(rows[0].includes('10:00–10:30') && rows[0].includes('和设计组对一版'), `第一行(实际「${rows[0]}」)`)
  ok(rows[1].includes('10:30–11:00') && rows[1].includes('回邮件'), `第二行(实际「${rows[1]}」)`)
  ok(rows[2].includes('11:20–14:00') && rows[2].includes('丢掉 · 工作时间以外离开电脑'), `第三行是丢掉(实际「${rows[2]}」)`)
  ok((await page.locator('.tc-bulk').innerText()).includes('另外 2 段'), '说出没进这一批的 2 段')
  ok((await page.locator('.tc-bulk .tc-btn.is-primary').innerText()).includes('丢 1 段'), '主按钮写着丢几段')
  await page.locator('.tc-bulk-list > li').nth(1).hover()
  await page.waitForFunction(() => document.querySelector('.tc-b.is-pend.is-hot')?.getAttribute('aria-label')?.startsWith('待对账 10:30–11:00'), null, { timeout: 5_000 })
  eq(await page.locator('.tc-b.is-pend.is-hot').count(), 1, '只亮一块')
  // 亮了要看得出来:采真实描边,不只验类名(倒影皮那种皮上只改类名可能是隐形的)
  const ring = (sel) => {
    const c = getComputedStyle(document.querySelector(sel))
    return { w: parseFloat(c.outlineWidth) || 0, style: c.outlineStyle, color: c.outlineColor }
  }
  const [hot, cold] = await page.evaluate((f) => {
    const ring = eval(f)
    return [ring('.tc-b.is-pend.is-hot'), ring('.tc-b.is-pend:not(.is-hot)')]
  }, `(${ring})`)
  ok(hot.w > 0 && hot.style !== 'none' && cold.style === 'none', `亮的那块有一圈环、别的没有(亮 ${JSON.stringify(hot)} / 平 ${JSON.stringify(cold)})`)
  // 亮了还得看得见:浮层不许盖在它上面(第一版往下展开,正好盖住 10:00–11:00 那两块,类名全对、人什么都看不到)
  const [hb, pb] = [await page.locator('.tc-b.is-pend.is-hot').boundingBox(), await page.locator('.tc-bulk').boundingBox()]
  const overlap = hb.x < pb.x + pb.width && pb.x < hb.x + hb.width && hb.y < pb.y + pb.height && pb.y < hb.y + hb.height
  ok(!overlap, `浮层没盖住亮的那块(块 x=${Math.round(hb.x)} y=${Math.round(hb.y)} / 浮层 x=${Math.round(pb.x)}–${Math.round(pb.x + pb.width)} y=${Math.round(pb.y)}–${Math.round(pb.y + pb.height)})`)
  await shots('bulk')
  await page.locator('.tc-bulk .tc-btn', { hasText: '先不' }).click()
  await page.waitForSelector('.tc-bulk', { state: 'detached', timeout: 5_000 })
  eq(await page.locator('.tc-b.is-pend.is-hot').count(), 0, '关了就灭')
  await sleep(500)
  eq(tasksJson().clocks.length, before, '核对浮层开关一趟不落账')
  await pendCount(5)
})

await check('T3', '点 10:00 那块 ⇒ 浮层;「改」挑「看合同」⇒ tasks.json 多一段 10:00–10:30', async () => {
  await pend('10:00–10:30').click()
  await page.waitForSelector('.tc-pop', { timeout: 10_000 })
  ok((await page.locator('.tc-pop-h').innerText()).includes('10:00–10:30'), '浮层标题是这一段')
  await shots('popover')
  await page.locator('.tc-pop [aria-label="改:另挑一件待办"]').click()
  await page.locator('.tc-pop .tv-rc-pick__input').fill('看合同')
  await page.keyboard.press('Enter')
  await pendCount(4)
  ok(await until(() => tasksJson().clocks.some((x) => x.taskId === 't-c')), 't-c 有工时')
  const c = tasksJson().clocks.filter((x) => x.taskId === 't-c')
  eq(c.length, 1, 't-c 的工时条数')
  eq([c[0].start, c[0].end], [localIso(10, 0), localIso(10, 30)], '起止')
  await bodyHas('30 分钟算给了「看合同」')
})

// 2026-11-17:过去的日子只认「排在那天 / 那天完成」,于是昨天记过钟、排在今天的「看合同」不在昨天的清单里,
// 时间栏上点它只落一句「不在这一屏的清单里」。现在:清单多一段「那天记过时间」;真被筛掉了就贴着那块钟弹浮卡。
await check('T3b', '昨天的清单多一段「那天记过时间」,里面有刚记上钟的「看合同」;点轴上它的钟 ⇒ 清单光标到那一行', async () => {
  const sect = page.locator('.tv-sect', { has: page.locator('.tv-sect-h', { hasText: '那天记过时间' }) })
  await sect.waitFor({ timeout: 10_000 })
  eq(await sect.locator('.tv-card[data-tid="t-c"]').count(), 1, '「看合同」在那一段里')
  eq(await page.locator('.tv-stream .tv-card[data-tid="t-c"]').count(), 1, '整条清单里只出现一次')
  ok((await page.locator('.tv-hint').innerText()).includes('那天记过时间的'), '范围说明跟着改')
  await page.locator('.tc-lane.is-led .tc-b[aria-label*="看合同"]').click()
  await page.waitForFunction(() => document.activeElement?.closest?.('.tv-card')?.getAttribute('data-tid') === 't-c', null, { timeout: 5_000 })
  eq(await page.locator('.tp-qd').count(), 0, '清单里找得到 ⇒ 不弹浮卡')
})

await check('T3c', '把「看合同」筛掉再点它的钟 ⇒ 贴着那块钟弹精简浮卡(不再是「不在这一屏」);Esc 只收浮卡', async () => {
  const q = page.locator('.tv-search--head input')
  await q.fill('交周报')
  await page.waitForFunction(() => !document.querySelector('.tv-stream .tv-card[data-tid="t-c"]'), null, { timeout: 5_000 })
  const blk = page.locator('.tc-lane.is-led .tc-b[aria-label*="看合同"]')
  await blk.click()
  const qd = page.locator('.tp-qd[data-qd="t-c"]')
  await qd.waitFor({ timeout: 5_000 })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.tp-qd')).visibility !== 'hidden', null, { timeout: 5_000 })
  ok(!(await page.evaluate(() => document.body.innerText.includes('不在这一屏'))), '没有「不在这一屏」那句')
  // 贴着那块钟:浮卡和钟块纵向有交叠、横向挨着(右栏贴窗口右边,浮卡翻到左边)
  const [b, p] = [await blk.boundingBox(), await qd.boundingBox()]
  ok(p.y <= b.y + b.height && p.y + p.height >= b.y, `纵向贴着(块 y=${Math.round(b.y)} / 浮卡 ${Math.round(p.y)}–${Math.round(p.y + p.height)})`)
  ok(Math.abs(p.x + p.width - b.x) <= 16 || Math.abs(b.x + b.width - p.x) <= 16, `横向挨着(块 x=${Math.round(b.x)}–${Math.round(b.x + b.width)} / 浮卡 x=${Math.round(p.x)}–${Math.round(p.x + p.width)})`)
  await shots('peek')
  await page.keyboard.press('Escape')
  await qd.waitFor({ state: 'detached', timeout: 5_000 })
  eq(await page.locator('.tasks-stage:not(.is-hidden) .tv-side .tc').count(), 1, 'Esc 只收浮卡,待办页和时间栏还在')
  await q.fill('')
  await page.waitForSelector('.tv-stream .tv-card[data-tid="t-c"]', { timeout: 5_000 })
})

// 2026-11-18:记错了要能改 —— 钟块右上角的「改」平时藏着,悬停钟块才显出来(CSS 的 :hover + 兄弟选择器,jsdom 验不了)。
await check('T3d', '悬停「看合同」那块钟 ⇒「改」显出来;点它 ⇒ 改账浮层(改算给… / 退回待对账),Esc 收掉什么都不改', async () => {
  const blk = page.locator('.tc-b.is-clock', { hasText: '看合同' })
  const chip = page.locator('.tc-b-edit[aria-label*="看合同"]')
  eq(await chip.count(), 1, '这块钟有「改」')
  await page.mouse.move(5, 5)
  await sleep(250)
  const op0 = await chip.evaluate((el) => getComputedStyle(el).opacity)
  await blk.hover()
  await sleep(250)
  const op1 = await chip.evaluate((el) => getComputedStyle(el).opacity)
  ok(op0 === '0' && op1 === '1', `平时藏、悬停显(${op0} → ${op1})`)
  const [b, c] = [await blk.boundingBox(), await chip.boundingBox()]
  ok(c.x >= b.x && c.x + c.width <= b.x + b.width + 1 && c.y >= b.y && c.y + c.height <= b.y + b.height + 1, `「改」贴在钟块里(块 ${JSON.stringify(b)} / 改 ${JSON.stringify(c)})`)
  await shots('clock-edit-chip')
  const before = JSON.stringify(tasksJson().clocks)
  await chip.click()
  await page.waitForSelector('.tc-pop', { timeout: 5_000 })
  ok((await page.locator('.tc-pop-h').innerText()).includes('记在「看合同」'), '浮层标题写着记在哪件')
  eq(await page.locator('.tc-pop .tc-act', { hasText: '改算给' }).count(), 1, '有「改算给…」')
  eq(await page.locator('.tc-pop .tc-act', { hasText: '退回待对账' }).count(), 1, '有「退回待对账」')
  await shots('clock-edit')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tc-pop', { state: 'detached', timeout: 5_000 })
  eq(JSON.stringify(tasksJson().clocks), before, '开关一趟不动工时')
})

await check('T4', '11:00 那块「丢掉」⇒ ignored.json 记下,不产生工时', async () => {
  const before = tasksJson().clocks.length
  await pend('11:00–11:20').click()
  await page.locator('.tc-pop [aria-label="丢掉这一段,不算工时"]').click()
  await pendCount(3)
  eq(tasksJson().clocks.length, before, '工时条数不变')
  const ign = ignoredOfDay()
  ok(ign?.some((r) => r.start === localIso(11, 0) && r.end === localIso(11, 20)), `ignored 里有 11:00–11:20(实际 ${JSON.stringify(ign)})`)
})

await check('T5', '把 14:00 那块拖到左边「交周报」那一行:拖着时行上写「松手 = 这 20 分钟算给它」;松手 ⇒ 落账', async () => {
  const row = page.locator('.tv-stream .tv-card[data-tid="t-overdue"]')
  eq(await row.count(), 1, '昨天的清单里有「交周报」')
  const src = await pend('14:00–14:20').boundingBox()
  const dst = await row.boundingBox()
  await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2)
  await page.mouse.down()
  let tip
  try {
    await page.mouse.move(src.x + src.width / 2 - 40, src.y + src.height / 2, { steps: 5 })
    await page.mouse.move(dst.x + dst.width / 2, dst.y + dst.height / 2, { steps: 12 })
    // Playwright 的拖拽模拟只在鼠标动的时候发 dragover(真 Chromium 停着也会每 50ms 发一次):
    // 到了行上再挪两下,不然刚好停在「只发了 dragenter」那一拍,读到的是 null。
    await page.mouse.move(dst.x + dst.width / 2 + 4, dst.y + dst.height / 2, { steps: 2 })
    tip = await row.getAttribute('data-drop')
    if (process.env.SHOTS) await page.screenshot({ path: 'e2e/shots/timecol-drag.png' })
  } finally {
    // 断言失败也得先松开左键,不然后面每一条用例都在「按着左键」的状态下点东西
    await page.mouse.up()
  }
  eq(tip, '松手 = 这 20 分钟算给它', '拖着时的提示')
  await pendCount(2)
  eq(await row.getAttribute('data-drop'), null, '松手后提示清掉')
  ok(await until(() => tasksJson().clocks.some((x) => x.taskId === 't-overdue')), 't-overdue 有工时')
  const c = tasksJson().clocks.filter((x) => x.taskId === 't-overdue')
  eq([c[0].start, c[0].end], [localIso(14, 0), localIso(14, 20)], '起止')
  await bodyHas('20 分钟算给了「交周报」')
})

await check('T6', '选中一条看详情:右边翻成详情,和左边清单 1:1(3:1 时清单显示不全)', async () => {
  await page.locator('.tv-stream .tv-card[data-tid="t-overdue"]').click()
  await page.waitForSelector('.tv-side.is-detail .tv-detail', { timeout: 10_000 })
  await sleep(300)
  const [l, r] = await page.evaluate(() => [
    document.querySelector('.tv-stream').getBoundingClientRect().width,
    document.querySelector('.tv-side').getBoundingClientRect().width
  ])
  ok(Math.abs(l - r) / r < 0.05, `清单 ${Math.round(l)}px / 详情 ${Math.round(r)}px`)
  await shots('detail')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tv-side:not(.is-detail) .tc', { timeout: 10_000 })
})

await check('T7', '剩下两段离开都丢掉(带建议的那段主按钮就是「确认丢掉」)⇒ 最近三天全清了,标题栏的点灭掉', async () => {
  for (const [t, sel] of [
    ['10:30–11:00', '.tc-pop [aria-label="丢掉这一段,不算工时"]'],
    ['11:20–14:00', '.tc-pop .tc-act.is-primary[aria-label="确认:丢掉(工作时间以外离开电脑)"]']
  ]) {
    await pend(t).click()
    await page.locator(sel).click()
    await page.waitForSelector('.tc-pop', { state: 'detached', timeout: 10_000 })
  }
  await pendCount(0)
  await page.waitForSelector('.titlebar__tasks .titlebar__warn-dot', { state: 'detached', timeout: 10_000 })
  eq(await page.locator('.titlebar__tasks').getAttribute('aria-label'), '待办', 'aria-label')
  const pending = await page.evaluate(() => window.api.activity.pending())
  eq(pending.filter((d) => d.segments > 0).length, 0, `pending(实际 ${JSON.stringify(pending)})`)
})

// 2026-11-18:丢错了要能找回。10:30–11:00 是工作时间里没采到的空当(不是建议丢掉的),找回后琥珀点重新亮。
await check('T8', '「已丢掉 3 段」⇒ 浮层逐段列;找回 10:30–11:00 ⇒ ignored.json 拿掉、重新出现一块待对账、标题栏的点重新亮', async () => {
  const link = page.locator('.tc-ign')
  await link.waitFor({ timeout: 10_000 })
  ok((await link.innerText()).includes('已丢掉 3 段 · 3 小时 30 分'), `摘要(实际「${await link.innerText()}」)`)
  await link.click()
  await page.waitForSelector('.tc-bulk', { timeout: 10_000 })
  eq(await page.locator('.tc-bulk-list > li').count(), 3, '列出来的段数')
  await page.locator('.tc-bulk [aria-label="找回 10:30–11:00 这段"]').click()
  await pendCount(1)
  eq(await pend('10:30–11:00').count(), 1, '10:30–11:00 回到轴上')
  const ign = ignoredOfDay()
  ok(ign && !ign.some((r) => r.start === localIso(10, 30)) && ign.length === 2, `ignored 拿掉了那一段(实际 ${JSON.stringify(ign)})`)
  await bodyHas('10:30–11:00 找回来了')
  await page.waitForSelector('.titlebar__tasks .titlebar__warn-dot', { timeout: 10_000 })
  ok((await page.locator('.tc-ign').innerText()).includes('已丢掉 2 段'), '摘要跟着变')
})

await app.close()
report()
