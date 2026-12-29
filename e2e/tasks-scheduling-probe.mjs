// 待办排期(2026-11-09)真机验收探针:项目列 / 今天容量条 / e 估时 / a 录入框 / 排期看板
// (拖放、⌥ 键、跨天续段)/ AI 草案(主进程 planDraft 换成桩,不碰模型)/ 理由气泡不改卡片尺寸,
// 末尾四套皮各截一组图给人眼看。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/tasks-scheduling-probe.mjs
//
// ⚠️ 渲染层的时钟钉在今天 08:30(page.clock):§7 之后今天的容量从此刻往后算,跟着真实钟点跑的话
//    晚上跑「今天」就是 0。工作时间段种成 09:00–17:00(= 原来的 8h),原有的报数都不用改。
// ⚠️ AI 那段换掉的是 `tasks:plan-draft` 的 ipcMain handler —— 验的是渲染层拿到草案之后的整条路
//    (草案条、草案卡、气泡、应用、撤销);模型输入的白名单 / 剥 URL 由 shared/task-plan.test.ts 钉。

import { launchApp, check, group, report, ok, eq, shot, sleep, until, mountAllSkinCss } from './harness.mjs'
import { defaultSeed, skinNamed } from './seeds.mjs'

const WORKFLOW = { active: ['TODO', 'NEXT', 'WAITING', 'SOMEDAY'], done: ['DONE', 'CANCELLED'] }
const dayMs = (n = 0) => {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + n)
  return d
}
/** 从今天起第 n 个工作日(n=0 → 今天,若今天是周末则是下周一)。 */
const workday = (n) => {
  const d = dayMs(0)
  let k = -1
  for (;;) {
    const w = d.getDay()
    if (w !== 0 && w !== 6) k++
    if (k === n) return new Date(d)
    d.setDate(d.getDate() + 1)
  }
}
const at = (d, h, m = 0) => {
  const x = new Date(d)
  x.setHours(h, m, 0, 0)
  return x.toISOString()
}
const D0 = workday(0)
const D1 = workday(1)
const D2 = workday(2)
const created = new Date(Date.now() - 3 * 86_400_000).toISOString()
const t = (id, title, extra = {}) => ({ id, title, state: 'TODO', tags: [], recurrence: null, createdAt: created, source: { kind: 'manual' }, ...extra })

const seedTasks = {
  version: 1,
  workflow: WORKFLOW,
  clocks: [],
  tasks: [
    t('p-1', '写 B 区切流方案', { userTags: ['多云迁移'], scheduled: D0.toISOString(), effortMin: 120, rank: 1024 }),
    t('p-2', '巡检证书', { userTags: ['SRE'], tags: ['巡检'], scheduled: D0.toISOString(), effortMin: 60, rank: 2048 }),
    t('p-span', '迁移演练', { userTags: ['多云迁移'], scheduled: D1.toISOString(), spanDays: 2, effortMin: 600 }),
    // 带钟点、钉住的(§7 pinned)—— 看板上 📌。B6 给它设预估,列头「剩」要跟着少(用户 2026-11-09 截图)。
    t('p-t', '走财务流程', { scheduled: at(D2, 10, 30), pinned: true }),
    t('q-1', '整理 oncall 交接文档', { effortMin: 60 }),
    // 挂了两个项目标签:行首只放第一个,后面跟「+1」(比稿页 §项目列)。
    t('q-2', '调研 KEDA', { userTags: ['多云迁移', 'SRE'] }),
    t('m-1', '架构评审', {
      tags: ['会议'],
      scheduled: at(D0, 14),
      scheduledEnd: at(D0, 15),
      sourceInfo: '会议室 A · https://meet.example.com/j/e2e123?login_token=SECRET',
      source: { kind: 'acme-calendar', externalId: 'e2e-m1' }
    })
  ]
}
const sched = {
  projects: [
    { tag: '多云迁移', color: '#5b7fd6' },
    { tag: 'SRE', color: '#3f9e8a' }
  ],
  byTitle: {},
  workSpans: [{ start: 540, end: 1020 }]
}
const sameDay = (iso, d) => iso != null && new Date(iso).toDateString() === d.toDateString()
/** 渲染层的「此刻」:今天 h:m。只改 Date,定时器照走;改完要有一次重渲染才生效(now 是每次渲染现取的)。 */
const fakeNow = (h, m = 0) => {
  const d = new Date()
  d.setHours(h, m, 0, 0)
  return d
}

group('待办排期 —— 真机验收')

const M = await launchApp({ seed: { ...defaultSeed(), 'tasks.json': seedTasks, 'task-sched.json': sched } })
const { page, app } = M
await page.clock.setFixedTime(fakeNow(8, 30))
await page.setViewportSize?.({ width: 1400, height: 900 }).catch(() => {})
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setSize(1440, 920)
})
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', { kind: 'tasks' }))
await page.waitForSelector('.tasks-stage:not(.is-hidden) .tv-card', { timeout: 15_000 })

const list = () => page.evaluate(() => window.api.tasks.list())
const task = async (id) => (await list()).tasks.find((x) => x.id === id)
const focusEl = (sel) => page.evaluate((s) => document.querySelector(s)?.focus(), sel)
const activeTid = () => page.evaluate(() => document.activeElement?.dataset?.tid ?? document.activeElement?.className ?? null)

// ── 清单 ────────────────────────────────────────────────────────────────────
await check('L1', '行首项目列:p-1 显示「多云迁移」胶囊,行内标签不再重复它', async () => {
  const pill = await page.locator('.tv-card[data-tid="p-1"] .tv-pcol .tp-pill').innerText()
  ok(pill.includes('多云迁移'), `胶囊文字「${pill}」`)
  const tags = await page.locator('.tv-card[data-tid="p-1"] .tv-tag').allInnerTexts()
  ok(!tags.some((x) => x.includes('多云迁移')), `行内标签 ${JSON.stringify(tags)} 不该再有项目标签`)
  eq(await page.locator('.tv-card[data-tid="q-2"] .tv-pcol').count(), 1, '没项目的行也占着那一列(对齐)')
})

let listLeft = ''
await check('L2', '今天的容量条:8h − 会 1h − 活 3h = 剩 4h', async () => {
  const cap = page.locator('.tv-sect-cap')
  eq(await cap.count(), 1, '只挂一条')
  const txt = (await cap.innerText()).replace(/\s+/g, ' ')
  ok(txt.includes('会 1h'), `文字「${txt}」含 会 1h`)
  ok(txt.includes('活 3h'), `文字「${txt}」含 活 3h`)
  listLeft = await cap.locator('.tp-left').innerText()
  eq(listLeft, '剩 4h', '剩余')
})

await check('L3', '同一天只排了日期的两条按 rank 排(p-1 在 p-2 前)', async () => {
  const ids = await page.$$eval('.tv-stream .tv-card[data-tid]', (els) => els.map((e) => e.dataset.tid))
  ok(ids.indexOf('p-1') >= 0 && ids.indexOf('p-1') < ids.indexOf('p-2'), `顺序 ${ids.join(',')}`)
})

await check('L4', 'e 弹出预估快选,按 4 = 2h 写盘,焦点回到那一行', async () => {
  await focusEl('.tv-card[data-tid="p-2"]')
  await page.keyboard.press('e')
  await page.waitForSelector('.tv-pop--eff', { timeout: 3_000 })
  await page.keyboard.press('4')
  await until(async () => (await task('p-2'))?.effortMin === 120, { label: 'p-2 effortMin=120' })
  await until(async () => (await activeTid()) === 'p-2', { label: '焦点回到 p-2' })
  await until(async () => (await page.locator('.tv-sect-cap .tp-left').innerText()) === '剩 3h', { label: '容量跟着变成 剩 3h' })
  listLeft = '剩 3h'
})

// ── 录入框 ──────────────────────────────────────────────────────────────────
let addedIds = []
await check('F1', 'a 打开录入框,两行带记号的待办 ⌃⏎ 一次加进去,带上项目/估时/计划日', async () => {
  await focusEl('.tv-card[data-tid="p-1"]')
  await page.keyboard.press('a')
  await page.waitForSelector('.tp-qa textarea', { timeout: 3_000 })
  eq(await page.evaluate(() => document.activeElement?.classList.contains('tp-qa__ta')), true, '焦点在输入框')
  await page.keyboard.type('+SRE\n巡检 nginx 证书 ~30m @明天\n写周报 !A ~1h')
  await until(async () => (await page.locator('.tp-qa__row').count()) === 2, { label: '预览两行' })
  const before = (await list()).tasks.length
  await page.keyboard.press('Control+Enter')
  await until(async () => (await list()).tasks.length === before + 2, { label: '多了两条' })
  const all = (await list()).tasks
  const a = all.find((x) => x.title === '巡检 nginx 证书')
  const b = all.find((x) => x.title === '写周报')
  ok(a && b, '两条都在')
  eq(a.effortMin, 30, '巡检 effortMin')
  ok((a.userTags ?? []).includes('SRE'), `巡检 userTags ${JSON.stringify(a.userTags)} 含 SRE(上下文行)`)
  eq(new Date(a.scheduled).getTime(), dayMs(1).getTime(), '@明天 = 明天 0 点')
  eq(b.priority, 'A', '写周报 优先级')
  eq(b.effortMin, 60, '写周报 effortMin')
  addedIds = [a.id, b.id]
  await page.waitForSelector('.tp-toast', { timeout: 3_000 })
  eq(await page.locator('.tp-qa').count(), 0, '加完收起')
  ok((await page.locator('.tp-toast').innerText()).includes('加了 2 条'), '撤销条文案')
})

await check('F2', '撤销条的「撤销」把这一批硬删掉', async () => {
  await page.locator('.tp-toast button').click()
  await until(async () => !(await list()).tasks.some((x) => addedIds.includes(x.id)), { label: '两条都没了' })
})

await check('F3', 'Esc 收起录入框、草稿保留(FAB 角标显示行数)', async () => {
  await focusEl('.tv-card[data-tid="p-1"]')
  await page.keyboard.press('a')
  await page.waitForSelector('.tp-qa textarea')
  await page.keyboard.type('先记一笔')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tp-fab', { timeout: 3_000 })
  eq(await page.locator('.tp-fab__dot').innerText(), '1', '角标')
  ok((await page.evaluate(() => document.activeElement?.tagName)) !== 'BODY', '焦点没掉 body')
  await page.locator('.tp-fab').click()
  eq(await page.locator('.tp-qa textarea').inputValue(), '先记一笔', '草稿还在')
  await page.locator('.tp-qa textarea').fill('')
  await page.keyboard.press('Escape')
})

await check('L5', '两个项目标签的行:胶囊 + 「+1」,悬停说出另一个', async () => {
  const more = page.locator('.tv-card[data-tid="q-2"] .tv-pcol .tv-pmore')
  eq(await more.innerText(), '+1', '「+1」')
  ok((await more.getAttribute('title')).includes('SRE'), '悬停说出 SRE')
  eq(await page.locator('.tv-card[data-tid="p-1"] .tv-pmore').count(), 0, '单项目的行没有 +N')
})

await check('L6', '项目列宽跟着设置走(7.2em → 10em),改回来复原', async () => {
  const w = () => page.locator('.tv-card[data-tid="p-1"] .tv-pcol').evaluate((e) => e.getBoundingClientRect().width)
  const fs = await page.locator('.tv-card[data-tid="p-1"] .tv-pcol').evaluate((e) => parseFloat(getComputedStyle(e).fontSize))
  const w0 = await w()
  await page.evaluate(() => window.api.tasks.setSchedPrefs({ pcolEm: 10 }))
  await until(async () => Math.abs((await w()) - w0 - 2.8 * fs) < 2, { label: `列宽 +2.8em(原 ${w0}px,字号 ${fs}px)` })
  await page.evaluate(() => window.api.tasks.setSchedPrefs({ pcolEm: 7.2 }))
  await until(async () => Math.abs((await w()) - w0) < 1, { label: '改回 7.2em 复原' })
})

await check('L7', '筛选浮层里右键一个标签 = 设成项目;toast 的撤销还原', async () => {
  await page.locator('.tv-filtbtn').click()
  const chip = page.locator('.tv-pop .tv-chip', { hasText: '#巡检' })
  await chip.waitFor({ timeout: 3_000 })
  await chip.click({ button: 'right' })
  await until(async () => (await page.evaluate(() => window.api.tasks.schedPrefs())).projects.some((p) => p.tag === '巡检'), { label: '巡检 成了项目' })
  await until(async () => (await page.locator('.tv-pop .tv-chip .tp-pill', { hasText: '巡检' }).count()) === 1, { label: 'chip 变成项目胶囊' })
  // 只数浮层里的:清单顶上的项目快筛条里,「全部」没筛时就是亮着的。
  eq(await page.locator('.tv-pop .tv-chip.is-on').count(), 0, '右键没顺手筛上它')
  eq(await page.locator('.tv-active').count(), 0, '清单上没有「正在筛」')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.tp-toast')
  await page.locator('.tp-toast button').click()
  await until(async () => !(await page.evaluate(() => window.api.tasks.schedPrefs())).projects.some((p) => p.tag === '巡检'), { label: '撤销后不再是项目' })
})

await check('L8', '详情里有预估的:「已计时 0m · 还剩 2h」(两半同一种时长写法,不写 0:00)', async () => {
  await page.locator('.tv-card[data-tid="p-1"] .tv-title').click()
  const row = page.locator('.tp-spent')
  await row.waitFor({ timeout: 3_000 })
  eq((await row.innerText()).replace(/\s+/g, ' '), '0m · 还剩 2h', '已计时那行')
  await page.locator('.tv-card[data-tid="q-2"] .tv-title').click()
  await until(async () => (await page.locator('.tp-spent').count()) === 0, { label: '没预估的那条没有这一行' })
  await page.locator('.tv-card[data-tid="q-2"] .tv-title').click()
  await until(async () => (await page.locator('.tv-card.is-sel').count()) === 0, { label: '详情收起' })
})

await shot(page, 'sched-list')

// ── 看板 ────────────────────────────────────────────────────────────────────
const col = (d) => `.tp-day[data-zone="${d.getTime()}"]`
const idsIn = (sel) => page.$$eval(`${sel} .tp-card`, (els) => els.map((e) => (e.dataset.bid ?? `cont:${e.querySelector('.tp-card__t')?.textContent}`)))

await check('B1', '⇧V 进「排期」看板:五列 + 待排池;p-span 在第二天起、第三天有续段', async () => {
  await focusEl('.tv-body')
  await page.keyboard.press('Shift+V')
  await page.waitForSelector('.tp-board', { timeout: 3_000 })
  eq(await page.locator('.tp-day').count(), 5, '五个工作日列')
  const pool = await idsIn('.tp-pool')
  ok(pool.includes('q-1') && pool.includes('q-2'), `待排 ${pool}`)
  eq((await idsIn(col(D0))).join(','), 'p-1,p-2', '今天那列')
  ok((await idsIn(col(D1))).includes('p-span'), '第二天起头')
  eq(await page.locator(`${col(D2)} .tp-card.is-cont`).count(), 1, '第三天有一张续段')
  // 滑块按量出来的位置画,只看类名 / aria 的话这两条恒绿:视图开关要滑到「排期」;
  // 「看几周」那组是切过来才挂上的,useSegIndicator 的 key 不跟着变的话量不到、宽度是 0。
  const seg = await page.evaluate(() =>
    ['.tv-head .tv-view', '.tv-head .tv-seg[aria-label="看几周"]'].map((sel) => {
      const box = document.querySelector(sel)
      const on = box?.querySelector('[aria-checked="true"]')
      return {
        txt: on?.textContent,
        got: [box?.style.getPropertyValue('--seg-x'), box?.style.getPropertyValue('--seg-w')],
        want: on ? [`${on.offsetLeft}px`, `${on.offsetWidth}px`] : null
      }
    })
  )
  eq(seg.map((s) => s.txt), ['排期', '1 周'], '两组的选中格')
  eq(seg[0].got, seg[0].want, '视图开关的滑块落在「排期」上')
  eq(seg[1].got, seg[1].want, '「看几周」的滑块落在「1 周」上')
})

await check('B8', '悬停跨天那件事:各段一起浮起(is-sib),头段写「→ 下一天」;估时按天均分', async () => {
  const head = page.locator(`${col(D1)} .tp-card[data-bid="p-span"]`)
  // 用户 2026-11-09「按天均分吧」:10h 跨两天 → 每段 5h。旧规则(前一天吃满)会是 8h / 2h。
  const effs = await page.locator('.tp-card[data-span="p-span"] .tp-card__eff').allInnerTexts()
  eq(effs.map((x) => x.replace(/\s+/g, ' ')).join(' | '), '≈5h / 10h | ≈5h / 10h', '两段各 5h')
  const go = await head.locator('.tp-card__go').innerText()
  ok(/^→ 周./.test(go), `头段箭头「${go}」`)
  ok(/^← 周./.test(await page.locator(`${col(D2)} .tp-card.is-cont .tp-card__go`).first().innerText()), '续段写「← 前一天」')
  await head.hover()
  await until(async () => (await page.locator('.tp-card.is-sib').count()) === 2, { label: '两段都 is-sib' })
  await page.mouse.move(5, 5)
  await until(async () => (await page.locator('.tp-card.is-sib').count()) === 0, { label: '移开后都落下' })
})

await check('B2', '看板今天那列的「剩」与清单那条一致', async () => {
  eq(await page.locator(`${col(D0)} .tp-left`).innerText(), listLeft, '同一个 dayLoads')
})

await check('B1b', '只有日期的卡按工作时间段估钟点(≈),会议那段绕开', async () => {
  const clk = (id) => page.locator(`${col(D0)} .tp-card[data-bid="${id}"] .tp-card__clk`).innerText()
  eq(await clk('p-1'), '≈ 09:00–11:00', 'p-1 估计')
  eq(await clk('p-2'), '≈ 11:00–13:00', 'p-2 估计')
  eq(await page.locator(`${col(D0)} .tp-card__clk.is-est`).count(), 2, '两张都是估计(淡)')
  eq(await page.locator(`${col(D2)} .tp-card[data-bid="p-t"] .tp-card__clk`).innerText(), '10:30–11:30', '钉住的照写着的钟点(预估没写按 1h 画)')
  eq(await page.locator(`${col(D0)} .tp-restamp`).count(), 0, '没有可重排的 → 不出「按现在重排」')
})

await check('B3', '把 q-1 从待排拖到今天最上面:写 09:00 + 比 p-1 小的 rank;整列未钉住的跟着写钟点', async () => {
  const src = page.locator('.tp-pool .tp-card[data-bid="q-1"]')
  const dst = page.locator(`${col(D0)} .tp-card[data-bid="p-1"]`)
  await src.dragTo(dst, { targetPosition: { x: 20, y: 4 } })
  await until(async () => (await task('q-1'))?.scheduled != null, { label: 'q-1 有了日期', timeout: 5_000 })
  const q = await task('q-1')
  const p = await task('p-1')
  eq(q.scheduled, at(D0, 9), 'q-1 写成今天 09:00')
  ok(q.rank < p.rank, `q-1 rank ${q.rank} < p-1 rank ${p.rank}`)
  eq(p.scheduled, at(D0, 10), 'p-1 顺带写成 10:00(§7.4-2)')
  eq((await task('p-2')).scheduled, at(D0, 12), 'p-2 顺带写成 12:00')
  await until(async () => (await idsIn(col(D0))).join(',') === 'q-1,p-1,p-2', { label: '画面顺序 q-1,p-1,p-2' })
  await page.waitForSelector('.tp-toast')
  const toast = await page.locator('.tp-toast').innerText()
  ok(toast.includes('09:00') && toast.includes('顺带重排了 2 条'), `toast「${toast}」`)
})

await check('B4', '⌥↓ 在当天往后挪一位;⌥→ 换到下一天;⌥⇧→ 跨两天;⌥0 放回待排', async () => {
  await focusEl(`${col(D0)} .tp-card[data-bid="q-1"]`)
  await page.keyboard.press('Alt+ArrowDown')
  await until(async () => (await idsIn(col(D0))).join(',') === 'p-1,q-1,p-2', { label: '⌥↓ 后 p-1,q-1,p-2' })
  await until(async () => (await activeTid()) === 'q-1', { label: '焦点跟着 q-1' })
  await page.keyboard.press('Alt+ArrowRight')
  await until(async () => sameDay((await task('q-1')).scheduled, D1), { label: 'q-1 到第二天' })
  await until(async () => (await activeTid()) === 'q-1', { label: '焦点仍在 q-1' })
  await page.keyboard.press('Alt+Shift+ArrowRight')
  await until(async () => (await task('q-1')).spanDays === 2, { label: 'q-1 跨两天' })
  await until(async () => (await page.locator(`${col(D2)} .tp-card.is-cont`).count()) === 2, { label: '第三天多一张续段' })
  await page.keyboard.press('Alt+0')
  await until(async () => (await task('q-1')).scheduled == null, { label: 'q-1 回待排' })
  const q = await task('q-1')
  ok(q.spanDays == null && q.rank == null, `跨天/rank 清掉(${q.spanDays}/${q.rank})`)
})

// §7.1-6:没钉住的钟点过了不在后台自动改,只标「原定」;今天那列「按现在重排」才写。
await check('R1', '到了 11:32:p-1 标「原定 09:00」,今天那列出「按现在重排」;点了从 11:35 起重写,撤销还原', async () => {
  if (D0.toDateString() !== new Date().toDateString()) return // 周末跑:看板上没有「今天」那列
  const before = { p1: (await task('p-1')).scheduled, p2: (await task('p-2')).scheduled }
  await page.clock.setFixedTime(fakeNow(11, 32))
  await page.evaluate(() => window.api.tasks.update('q-2', { notes: 'tick' })) // 推一次快照 → 重渲染取新 now
  const stale = page.locator(`${col(D0)} .tp-card[data-bid="p-1"] .tp-card__clk`)
  await until(async () => (await stale.innerText()) === '原定 09:00', { label: 'p-1 原定 09:00' })
  eq(await stale.evaluate((e) => e.classList.contains('is-warn')), true, '警示色')
  const bar = page.locator(`${col(D0)} .tp-restamp`)
  await until(async () => (await bar.count()) === 1, { label: '出「按现在重排」' })
  ok((await bar.innerText()).includes('2 条'), `会变几条「${await bar.innerText()}」`)
  await bar.locator('button').click()
  await until(async () => (await task('p-1')).scheduled === at(D0, 11, 35), { label: 'p-1 → 11:35' })
  // 上一条(B4 的 ⌥0)的 toast 可能还挂着 —— 等到换成这一条。
  const rt = page.locator('.tp-toast', { hasText: '按现在重排' })
  await until(async () => (await rt.count()) === 1, { label: '「按现在重排」的 toast' })
  ok((await rt.innerText()).includes('按现在重排了今天 2 条'), `toast「${await rt.innerText()}」`)
  await rt.locator('button').click()
  await until(async () => (await task('p-1')).scheduled === before.p1 && (await task('p-2')).scheduled === before.p2, { label: '撤销还原' })
})
// 时钟拨回放外面(同 Q1 的还原):R1 一抛就走不到 check 末尾,后面 A1 会按 11:32 算今天,一个 bug 报四处红。
await page.clock.setFixedTime(fakeNow(8, 30))
await page.evaluate(() => window.api.tasks.update('q-2', { notes: null }))
// (不判按钮收起:B4 把 q-1 挪走后 p-1 11:00 结束、p-2 12:00 开始,中间空着,重排会把 p-2 提到 11:00 —— 按钮在是对的。)
await until(async () => !(await page.locator(`${col(D0)} .tp-card[data-bid="p-1"] .tp-card__clk`).innerText()).includes('原定'), { label: '回到 08:30,p-1 不再是「原定」' })

await check('B5', '钉住的(日历会议)不在卡片里,只进列头会议摘要', async () => {
  eq(await page.locator('.tp-card[data-bid="m-1"]').count(), 0, '会议不是卡片')
  ok((await page.locator(`${col(D0)} .tp-meets__sum`).innerText()).includes('1 场会'), '列头摘要')
})

await check('B6', '带钟点的 📌 卡设了预估,那列的「活 / 剩」当场跟着变', async () => {
  const card = `${col(D2)} .tp-card[data-bid="p-t"]`
  eq(await page.locator(`${card} .tp-card__pin`).count(), 1, 'p-t 是钉住的')
  // 「剩」在标题行、「会 / 活」在容量条下面那行 —— 两处拼起来读。
  const lbl = async () =>
    `${await page.locator(`${col(D2)} .tp-day__h`).innerText()} | ${await page.locator(`${col(D2)} .tp-cap__lbl`).innerText()}`
  const before = await lbl()
  await focusEl(card)
  await page.keyboard.press('e')
  await page.waitForSelector('.tv-pop--eff', { timeout: 3_000 })
  // B4 的 ⌥0 刚过去不到 1.5s —— 看板那条「挪完把焦点追回被挪的卡」曾在这个窗口里把弹层的
  // 焦点抢回 q-1,数字键落空。焦点必须在弹层里,而且是给 p-t 开的。
  await until(async () => page.evaluate(() => !!document.activeElement?.closest('.tv-pop--eff')), { label: '焦点在预估弹层里' })
  await sleep(200)
  ok(await page.evaluate(() => !!document.activeElement?.closest('.tv-pop--eff')), '过一会儿焦点还在弹层里(没被抢回 q-1)')
  await page.keyboard.press('3') // 1h
  await until(async () => (await task('p-t'))?.effortMin === 60, { label: 'p-t effortMin=60' })
  // 第三天原有:p-span 按天均分的那一份 600 / 2 = 5h。加上 1h → 活 6h、剩 2h。
  await until(async () => /活 6h/.test(await lbl()) && /剩 2h/.test(await lbl()), { label: `列头变成 活 6h · 剩 2h(之前「${before.replace(/\s+/g, ' ')}」)` })
  // 带钟点的卡悬停:出和 AI 气泡同款的气泡(不是浏览器原生 title —— 用户把那个当成了「AI 气泡没出来」)。
  eq(await page.locator(card).getAttribute('title'), null, '没有原生 title')
  await page.locator(card).hover()
  await page.waitForSelector('.tp-whytip', { timeout: 2_000 })
  const tipTxt = await page.locator('.tp-whytip').innerText()
  ok(tipTxt.includes('钉住的') && tipTxt.includes('仍然钉住'), `气泡说清钉住的规矩「${tipTxt.replace(/\s+/g, ' ')}」`)
  await page.mouse.move(5, 5)
  await until(async () => (await page.locator('.tp-whytip').count()) === 0, { label: '气泡收起' })
})

// 用户 2026-11-09 两轮:「排期无法拖动调整」→「带有精确时间的本来就是我写的,现在我拖动,修改时间的意图很明确,
// 没有必要锁定」。§7(2026-11-11):钉住的照样能拖,钟点 = 落点前一条的结束,仍然钉住;toast 撤销还原。
const undoToast = async () => {
  await page.waitForSelector('.tp-toast')
  await page.locator('.tp-toast button').click()
  await until(async () => (await task('p-t')).scheduled === at(D2, 10, 30), { label: '撤销 → 回到第三天 10:30', timeout: 5_000 })
  await until(async () => (await page.locator(`${col(D2)} .tp-card[data-bid="p-t"] .tp-card__pin`).count()) === 1, { label: '画面上又是 📌' })
}
await check('B7', '钉住的卡拖到前一天、迁移演练下面:钟点 = 演练那份(5h)结束 14:00,仍钉住;撤销还原', async () => {
  const src = page.locator(`${col(D2)} .tp-card[data-bid="p-t"]`)
  eq(await src.getAttribute('draggable'), 'true', 'p-t 可拖')
  await src.dragTo(page.locator(`${col(D1)} .tp-zone`), { targetPosition: { x: 40, y: 200 } })
  await until(async () => (await task('p-t')).scheduled === at(D1, 14), { label: 'p-t 落成第二天 14:00', timeout: 5_000 })
  eq((await task('p-t')).pinned, true, '仍然钉住')
  await until(async () => (await idsIn(col(D1))).includes('p-t'), { label: '画面上在第二天那列' })
  eq(await page.locator(`${col(D1)} .tp-card[data-bid="p-t"] .tp-card__pin`).count(), 1, '还是 📌')
  await page.waitForSelector('.tp-toast')
  const toast = await page.locator('.tp-toast').innerText()
  ok(toast.includes('钉在') && toast.includes('14:00'), `toast「${toast}」`)
  await undoToast()
})

await check('B7b', '同一天里也能拖:p-t 拖到 q-1 下面 = 第三天里排在 q-1 后', async () => {
  // 第三天的可排序摞里先放一张 q-1(从待排拖过去),再把 p-t 拖到它下面。
  await page.locator('.tp-pool .tp-card[data-bid="q-1"]').dragTo(page.locator(`${col(D2)} .tp-zone`), { targetPosition: { x: 40, y: 200 } })
  // 第三天:演练续段 5h 先占(09:00–10:30 · 11:30–15:00,绕开钉住的 10:30),q-1 排在钉住那条后面 → 15:00。
  await until(async () => (await task('q-1')).scheduled === at(D2, 15), { label: 'q-1 到第三天 15:00', timeout: 5_000 })
  const q1 = page.locator(`${col(D2)} .tp-card[data-bid="q-1"]`)
  await q1.waitFor()
  const box = await q1.boundingBox()
  await page.locator(`${col(D2)} .tp-card[data-bid="p-t"]`).dragTo(q1, { targetPosition: { x: 20, y: box.height - 3 } })
  // p-t 挪走后续段一口气 09:00–14:00,q-1 14:00,p-t 跟在后面 15:00、仍钉住。
  await until(async () => (await task('p-t')).scheduled === at(D2, 15), { label: 'p-t 落成第三天 15:00', timeout: 5_000 })
  eq((await task('p-t')).pinned, true, '仍然钉住')
  const [p, q] = [await task('p-t'), await task('q-1')]
  ok(p.rank > q.rank, `p-t rank ${p.rank} > q-1 rank ${q.rank}`)
  await until(async () => {
    const ids = (await idsIn(col(D2))).filter((x) => x === 'p-t' || x === 'q-1')
    return ids.join(',') === 'q-1,p-t'
  }, { label: '画面顺序 q-1 在 p-t 前' })
  await undoToast()
  // q-1 放回待排(后面 A1 按「没定日期的 2 条」报数)。
  await focusEl(`${col(D2)} .tp-card[data-bid="q-1"]`)
  await page.keyboard.press('Alt+0')
  await until(async () => (await task('q-1')).scheduled == null, { label: 'q-1 回待排' })
})

// 用户 2026-11-09 截图:两周模式下今天 11 张卡,第一周那一行被平分封顶,卡片溢出压到第二周那一行上。
await check('B9', '两周模式:卡多的那天把那一行撑高,卡片不压到下一周那一行上', async () => {
  const extra = []
  for (let i = 0; i < 10; i++) {
    extra.push((await page.evaluate((iso) => window.api.tasks.add({ title: `塞满今天 ${Math.random().toString(36).slice(2, 6)}`, scheduled: iso, effortMin: 15 }), D0.toISOString())).id)
  }
  await page.locator('.tv-seg[aria-label="看几周"] button', { hasText: '2 周' }).click()
  await until(async () => (await page.locator('.tp-day').count()) === 10, { label: '十个工作日列' })
  await until(async () => (await page.locator(`${col(D0)} .tp-card`).count()) >= 12, { label: '今天那列挂满' })
  const geo = await page.evaluate((sel) => {
    const days = [...document.querySelectorAll('.tp-day')]
    const d0 = document.querySelector(sel)
    const cards = [...d0.querySelectorAll('.tp-card')]
    const last = cards.at(-1).getBoundingClientRect().bottom
    const colBottom = d0.getBoundingClientRect().bottom
    const row2Top = Math.min(...days.slice(5).map((d) => d.getBoundingClientRect().top))
    return { last, colBottom, row2Top }
  }, col(D0))
  ok(geo.last <= geo.colBottom + 1, `今天最后一张卡底 ${geo.last} ≤ 列底 ${geo.colBottom}`)
  ok(geo.last <= geo.row2Top + 1, `今天最后一张卡底 ${geo.last} ≤ 第二周那一行顶 ${geo.row2Top}`)
  await shot(page, 'sched-board-2w-full')
  await page.locator('.tv-seg[aria-label="看几周"] button', { hasText: '1 周' }).click()
  await until(async () => (await page.locator('.tp-day').count()) === 5, { label: '回到一周' })
  // 少卡的时候列照样拉到底(行高下限换成 max-content 后,上限 auto 还得让 stretch 生效)。
  const fill = await page.evaluate(() => {
    const days = document.querySelector('.tp-days').getBoundingClientRect()
    const d = document.querySelectorAll('.tp-day')[1].getBoundingClientRect()
    return { daysBottom: days.bottom, dayBottom: d.bottom, daysH: days.height }
  })
  // 软删再硬删:软删的进回收站、还在快照里(弹层的算式会滤掉,实测软删就够),硬删只为档案干净。
  // 注意 ok() 抛了就走不到这儿 —— 上面几何断言红的时候,后面 A1 的「已固定」会多出这 10 × 15m。
  for (const id of extra) {
    const r = await page.evaluate((x) => window.api.tasks.remove(x), id)
    ok(r.ok, `临时卡 ${id} 软删 ${JSON.stringify(r)}`)
    await page.evaluate((x) => window.api.tasks.removePermanent(x), id)
  }
  await until(async () => (await page.locator(`${col(D0)} .tp-card`).count()) <= 3, { label: '临时卡撤掉' })
  await until(async () => (await page.evaluate(() => window.api.tasks.list())).tasks.filter((t) => t.title.startsWith('塞满今天')).length === 0, { label: '快照里没了临时卡' })
  ok(fill.dayBottom >= fill.daysBottom - 2, `一周、卡少:列底 ${fill.dayBottom} 拉到看板底 ${fill.daysBottom}(高 ${fill.daysH})`)
})

// 用户 2026-11-09:排期里点卡片,完整详情占了大量面积(看板被挤成横向滚动、一屏一天半),只要一个简单的;
// 选了比稿页的方案 A —— 贴卡的精简浮卡,看板一个像素不让。
await check('Q1', '看板点卡片:贴卡浮卡、看板不被压;字段可改、备注只读两行;Esc / 点空白关;方向键跟着走;完整详情 ↗ 拉开右侧侧栏、看板不丢', async () => {
  await page.evaluate(() => window.api.tasks.update('p-1', { notes: '## 背景\n先和 DBA 对一下 [切换窗口](https://docs.example.com/a?login_token=SECRET) 再出初稿' }))
  const cardSel = `${col(D0)} .tp-card[data-bid="p-1"]`
  const daysW0 = await page.evaluate(() => document.querySelector('.tp-days').getBoundingClientRect().width)
  await page.locator(cardSel).click()
  await page.waitForSelector('.tp-qd[data-qd="p-1"]', { timeout: 3_000 })
  await until(async () => (await page.evaluate(() => getComputedStyle(document.querySelector('.tp-qd')).visibility)) === 'visible', { label: '浮卡量好位置' })
  eq(await page.locator('.tv-detail').count(), 0, '看板模式不开完整详情')
  eq(await page.locator('.tasksv.is-split').count(), 0, '没进 split')
  const geo = await page.evaluate((sel) => {
    const c = document.querySelector(sel).getBoundingClientRect()
    const q = document.querySelector('.tp-qd').getBoundingClientRect()
    return { daysW: document.querySelector('.tp-days').getBoundingClientRect().width, c: [c.left, c.right, c.top, c.bottom], q: [q.left, q.right, q.top, q.bottom] }
  }, cardSel)
  eq(geo.daysW, daysW0, '看板宽度一点不变')
  const [cl, cr] = geo.c
  const [ql, qr] = geo.q
  ok(ql >= cr || qr <= cl, `浮卡不压在被点的卡上(卡 ${cl}–${cr},浮卡 ${ql}–${qr})`)
  const qd = page.locator('.tp-qd')
  const note = await qd.locator('.tp-qd__note').innerText()
  ok(note.includes('先和 DBA 对一下 切换窗口 再出初稿'), `备注预览「${note}」`)
  ok(!note.includes('http') && !note.includes('SECRET') && !note.includes('##'), '预览里没有链接地址 / markdown 记号')
  eq(await qd.locator('.mdxeditor, [contenteditable="true"]').count(), 0, '没有备注编辑器')
  // 字段真能改:预估 1h、优先级 #A。
  await qd.locator('.tv-frow', { hasText: '预估' }).getByRole('button', { name: '1h', exact: true }).click()
  await until(async () => (await task('p-1')).effortMin === 60, { label: 'p-1 预估写成 1h' })
  await qd.locator('.tv-prio-pick', { hasText: '#A' }).click()
  await until(async () => (await task('p-1')).priority === 'A', { label: 'p-1 优先级 #A' })
  // 方向键:浮卡跟着光标换到下一张。
  await focusEl(cardSel)
  await page.keyboard.press('ArrowDown')
  const next = await page.evaluate(() => document.activeElement?.dataset?.bid ?? null)
  ok(next && next !== 'p-1', `光标走到下一张(${next})`)
  await until(async () => (await page.locator(`.tp-qd[data-qd="${next}"]`).count()) === 1, { label: '浮卡跟着换' })
  // Esc 关,焦点还在看板的卡上(没掉到 body —— 掉了下一记 Esc 会关掉整个待办)。
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator('.tp-qd').count()) === 0, { label: 'Esc 关浮卡' })
  eq(await page.evaluate(() => document.activeElement?.dataset?.bid ?? document.activeElement?.tagName), next, '焦点留在那张卡上')
  eq(await page.locator('.tp-board').count(), 1, '看板还在(Esc 只关了浮卡)')
  // 点看板空白处关。
  await page.locator(cardSel).click()
  await page.waitForSelector('.tp-qd[data-qd="p-1"]', { timeout: 3_000 })
  const blank = await page.evaluate(() => {
    const d = [...document.querySelectorAll('.tp-day')].at(-1).getBoundingClientRect()
    return { x: d.left + d.width / 2, y: d.bottom - 20 }
  })
  await page.mouse.click(blank.x, blank.y)
  await until(async () => (await page.locator('.tp-qd').count()) === 0, { label: '点空白关浮卡' })
  // 完整详情 ↗:切清单、选中同一条、右边是完整详情。
  await page.locator(cardSel).click()
  await page.waitForSelector('.tp-qd[data-qd="p-1"]', { timeout: 3_000 })
  await page.evaluate(() => Promise.all(document.querySelector('.tp-qd').getAnimations().map((a) => a.finished)))
  // 芯片排(预估 / 跨天)和标签同一行:芯片块在标签右边、顶在标签底之上。不这么管的话 .tv-frow 的
  // flex-wrap 会把整块甩到标签下一行(实测预估行 67px)。
  const pillRows = await page.evaluate(() =>
    [...document.querySelectorAll('.tp-qd .tv-frow')].filter((r) => r.querySelector(':scope > .tp-pills')).map((r) => {
      const k = r.querySelector('.tv-frow__k').getBoundingClientRect()
      const p = r.querySelector(':scope > .tp-pills').getBoundingClientRect()
      return { k: r.querySelector('.tv-frow__k').textContent, kRight: Math.round(k.right), kBottom: Math.round(k.bottom), pLeft: Math.round(p.left), pTop: Math.round(p.top), h: Math.round(r.getBoundingClientRect().height) }
    })
  )
  ok(pillRows.length >= 2, `浮卡里带芯片的行 ${pillRows.length} 行(预估、跨天)`)
  for (const r of pillRows) ok(r.pLeft > r.kRight && r.pTop < r.kBottom, `「${r.k}」芯片跟标签同一行 ${JSON.stringify(r)}`)
  await shot(page, 'sched-quick-detail')
  // 完整详情 ↗:不切视图(用户 2026-11-09:切去清单会丢掉看板),看板右边拉开固定宽的侧栏,带备注。
  await page.locator('.tp-qd__full').click()
  await until(async () => (await page.locator('.tv-detail .tv-title-in').count()) === 1, { label: '看板右边出完整详情侧栏' })
  eq(await page.locator('.tp-board').count(), 1, '看板还在(没切去清单)')
  eq(await page.locator('.tp-qd').count(), 0, '侧栏开了浮卡就收')
  eq(await page.locator('.tv-detail .tv-title-in').inputValue(), (await task('p-1')).title, '侧栏是同一条')
  await until(async () => (await page.locator('.tv-detail').innerText()).includes('DBA'), { label: '侧栏里有备注' })
  // 「五天都在」要在窄一点的窗口判:1440 宽时日列本来就有 ~150,下限降不降都不滚,判据没有分辨力
  // (变异检验实测)。1240 = 比稿页标的那档:旧下限 150 会横向滚,112 不会。
  // ⚠️ 用 setViewportSize,不是 BrowserWindow.setSize —— 开头那句 setViewportSize 把视口钉在 1400 了,改窗口改不动 innerWidth。
  await page.setViewportSize({ width: 1240, height: 900 })
  await until(async () => (await page.evaluate(() => window.innerWidth)) === 1240, { label: '视口缩到 1240' })
  await sleep(200)
  const side = await page.evaluate(() => {
    const d = document.querySelector('.tv-detail').getBoundingClientRect()
    const days = document.querySelector('.tp-days')
    const dr = days.getBoundingClientRect()
    const cols = [...document.querySelectorAll('.tp-day')].map((x) => Math.round(x.getBoundingClientRect().right))
    return { w: Math.round(d.width), sw: days.scrollWidth, cw: days.clientWidth, daysRight: Math.round(dr.right), cols, detailLeft: Math.round(d.left) }
  })
  ok(Math.abs(side.w - 340) <= 2, `侧栏固定 340 宽:${side.w}`)
  ok(side.sw <= side.cw + 1 && side.cols.every((r) => r <= side.daysRight + 1), `一周五天都还在视野里、不横向滚 ${JSON.stringify(side)}`)
  ok(side.daysRight <= side.detailLeft + 1, `看板在侧栏左边、不被盖 ${JSON.stringify(side)}`)
  await page.setViewportSize({ width: 1400, height: 900 })
  await until(async () => (await page.evaluate(() => window.innerWidth)) === 1400, { label: '视口回 1400' })
  await sleep(200)
  // 侧栏里没有东西伸出右沿被裁(.tv-d-inner 的 width:100% + margin-left:8px 曾经整块宽出 8px,切掉「累计计时」)。
  // 编辑器工具栏不算:那是 mdxeditor 自己的横向滚动条。
  const clipped = await page.evaluate(() => {
    const box = document.querySelector('.tv-detail').getBoundingClientRect()
    return [...document.querySelectorAll('.tv-detail *')]
      .filter((e) => !e.closest('[role="toolbar"], .mdxeditor-toolbar, [class*="toolbar"]'))
      .filter((e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().right > box.right + 1)
      .slice(0, 4)
      .map((e) => `${e.tagName.toLowerCase()}.${[...e.classList].join('.')} r=${Math.round(e.getBoundingClientRect().right)}>${Math.round(box.right)}`)
  })
  eq(clipped.join(' | '), '', '侧栏里没有伸出右沿被裁的东西')
  // 只等按时间走的:字段区底边那道渐隐跟着滚动位置走(styles.css 的 tv-more),它的 finished 永远不会来。
  await page.evaluate(() =>
    Promise.all(
      document
        .querySelector('.tv-detail')
        .getAnimations({ subtree: true })
        .filter((a) => a.timeline === document.timeline)
        .map((a) => a.finished)
    )
  )
  await shot(page, 'sched-board-side')
  // 侧栏开着点别的卡:侧栏换内容,不弹浮卡。
  const other = await page.evaluate(() => [...document.querySelectorAll('.tp-days .tp-card[data-bid]')].map((x) => x.dataset.bid).find((id) => id !== 'p-1'))
  await page.locator(`.tp-days .tp-card[data-bid="${other}"]`).first().click()
  await until(async () => (await page.locator('.tv-detail .tv-title-in').inputValue()) === (await task(other)).title, { label: '侧栏跟着换到别的卡' })
  eq(await page.locator('.tp-qd').count(), 0, '侧栏开着不弹浮卡')
  // Esc 收侧栏,看板宽度回原样;再点卡回到浮卡(侧栏是要看备注时才拉开的,不粘住)。
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator('.tv-detail').count()) === 0, { label: 'Esc 收起侧栏' })
  await until(async () => (await page.evaluate(() => document.querySelector('.tp-days').getBoundingClientRect().width)) === daysW0, { label: '看板宽度回原样' })
  await page.locator(cardSel).click()
  await page.waitForSelector('.tp-qd[data-qd="p-1"]', { timeout: 3_000 })
  eq(await page.locator('.tv-detail').count(), 0, '再点卡回到浮卡、不是侧栏')
  await page.locator('.tp-qd__x').click()
  await until(async () => (await page.locator('.tp-qd').count()) === 0, { label: '× 关浮卡' })
})
// 还原成种子值(后面 A1 的容量算式按种子算)。放在 check 外面:Q1 里 ok() 一抛就走不到 check 末尾,
// A1 的「已固定 📌」会跟着多出 p-1 改过的那几小时 —— 一个 bug 报两处红(变异检验时实际撞到过)。
await page.evaluate(() => window.api.tasks.update('p-1', { notes: null, effortMin: 120, priority: null }))
await until(async () => (await task('p-1')).effortMin === 120, { label: 'p-1 还原' })
if ((await page.locator('.tp-board').count()) === 0) {
  await page.locator('.tv-head .tv-view button', { hasText: '排期' }).click()
  await page.waitForSelector('.tp-board', { timeout: 3_000 })
}
if ((await page.locator('.tp-qd').count()) > 0) await page.locator('.tp-qd__x').click()
if ((await page.locator('.tv-detail').count()) > 0) await page.locator('.tv-detail .tv-d-x').click()
if ((await page.evaluate(() => window.innerWidth)) !== 1400) await page.setViewportSize({ width: 1400, height: 900 })

await check('S1', '跨天几段卡之间有连接线:贴卡右沿出、左沿进,竖段走在两列之间的缝里、圆角拐弯,颜色 = 项目色;两端有端点、不被卡片挡;悬停加粗', async () => {
  // 读一根线:path 的起止点(滚动容器内容坐标)、有没有圆角、竖段横坐标、颜色,和两段卡的实际边。
  const read = (id) =>
    page.evaluate((id) => {
      const host = document.querySelector('.tp-days')
      const p = host.querySelector(`.tp-links path[data-link="${id}"]`)
      if (!p) return null
      const hr = host.getBoundingClientRect()
      const ox = host.scrollLeft - hr.left
      const oy = host.scrollTop - hr.top
      const segs = [...host.querySelectorAll(`.tp-card[data-span="${id}"]`)].sort((a, b) => a.dataset.seg - b.dataset.seg)
      const [ra, rb] = segs.map((e) => e.getBoundingClientRect())
      const d = p.getAttribute('d')
      const nums = d.match(/-?[\d.]+/g).map(Number)
      const v = /V/.test(d) ? Number(/A[\d.]+ [\d.]+ 0 0 \d ([\d.]+)/.exec(d)[1]) : null
      return {
        d,
        segs: segs.length,
        start: [nums[0], nums[1]],
        endX: nums.at(-1),
        a: { right: ra.right + ox, top: ra.top + oy },
        b: { left: rb.left + ox, top: rb.top + oy },
        v,
        arcs: (d.match(/A/g) ?? []).length,
        stroke: getComputedStyle(p).stroke,
        stripe: getComputedStyle(segs[0], '::before').backgroundColor,
        w: getComputedStyle(p).strokeWidth,
        // 端点:两颗圆的屏幕框(换成内容坐标)、填色,以及有没有和任何一张卡片的框重叠(线层在卡片底下,
        // 重叠的那部分就被卡片挡住了 —— 用户要的是看得见的端点)。
        ends: [...p.parentElement.querySelectorAll('circle[data-end]')].map((c) => {
          const r = c.getBoundingClientRect()
          const hidden = [...host.querySelectorAll('.tp-card')].some((k) => {
            const q = k.getBoundingClientRect()
            return r.right > q.left + 0.5 && r.left < q.right - 0.5 && r.bottom > q.top + 0.5 && r.top < q.bottom - 0.5
          })
          return { end: c.dataset.end, cx: (r.left + r.right) / 2 + ox, cy: (r.top + r.bottom) / 2 + oy, w: r.width, fill: getComputedStyle(c).fill, hidden }
        })
      }
    }, id)
  // ① 种子里的迁移演练:两段都在各自列的第一张 → 一条横线。
  const s = await read('p-span')
  ok(s && s.segs === 2, `迁移演练两段卡、有线 ${JSON.stringify(s)}`)
  ok(!/[AV]/.test(s.d), `同高 → 横线:${s.d}`)
  ok(Math.abs(s.start[0] - s.a.right) <= 1 && Math.abs(s.endX - s.b.left) <= 1, `贴着前段右沿出、后段左沿进 ${JSON.stringify(s)}`)
  eq(s.stroke, s.stripe, '线的颜色 = 卡片色条(项目色)')
  // ② p-1 改成跨两天:续段排在周二列最上面,前段在周一会议下面 → 不同高,横 · 竖 · 横 + 两个圆角。
  await page.evaluate(() => window.api.tasks.update('p-1', { spanDays: 2 }))
  await until(async () => (await read('p-1'))?.segs === 2, { label: 'p-1 两段 + 连接线' })
  await sleep(300)
  const b = await read('p-1')
  ok(b.arcs === 2 && b.v !== null, `不同高 → 两个圆角拐弯:${b.d}`)
  ok(b.v > b.a.right + 1 && b.v < b.b.left - 1, `竖段在两列之间的缝里:${b.a.right} < ${b.v} < ${b.b.left}`)
  ok(Math.abs(b.start[0] - b.a.right) <= 1 && Math.abs(b.endX - b.b.left) <= 1, `两端贴卡 ${JSON.stringify(b)}`)
  eq(b.stroke, b.stripe, 'p-1 的线是它自己的项目色')
  // 端点(用户 2026-11-10):出点、进点各一颗,项目色,和线端同高,整颗露在缝里。
  eq(b.ends.map((e) => e.end).join(','), 'out,in', '两颗端点')
  for (const e of b.ends) {
    eq(e.fill, b.stripe, `端点 ${e.end} 是项目色`)
    ok(e.w >= 4, `端点 ${e.end} 看得见(宽 ${e.w})`)
    ok(!e.hidden, `端点 ${e.end} 不被卡片挡 ${JSON.stringify(e)}`)
  }
  const [eo, ei] = b.ends
  ok(Math.abs(eo.cy - b.start[1]) <= 1 && eo.cx > b.a.right, `出点那颗贴着前段右沿、和线头同高 ${JSON.stringify(eo)}`)
  ok(ei.cx < b.b.left, `进点那颗贴着后段左沿 ${JSON.stringify(ei)}`)
  ok(s.ends.length === 2 && s.ends.every((e) => !e.hidden), `横线那根也有两颗端点 ${JSON.stringify(s.ends)}`)
  await shot(page, 'sched-board-links')
  // ③ 悬停那件事:线加粗。
  const w0 = parseFloat(b.w)
  await page.locator(`${col(D0)} .tp-card[data-bid="p-1"]`).hover()
  await until(async () => parseFloat((await read('p-1')).w) > w0, { label: '悬停加粗' })
  await page.mouse.move(5, 5)
})
// 还原放外面(同 Q1):A1 的容量算式按种子算,p-1 跨着两天的话第二天会多吃 p-1 的那份。
await page.evaluate(() => window.api.tasks.update('p-1', { spanDays: null }))
await until(async () => (await task('p-1')).spanDays == null, { label: 'p-1 回单天' })
await until(async () => (await page.locator('.tp-links path[data-link="p-1"]').count()) === 0, { label: '回单天后线没了' })

await shot(page, 'sched-board')

// ── AI 草案(主进程 handler 换桩) ───────────────────────────────────────────
await app.evaluate(({ ipcMain }) => {
  ipcMain.removeHandler('tasks:plan-draft')
  ipcMain.handle('tasks:plan-draft', async (_e, req) => {
    globalThis.__lastPlanReq = req
    await new Promise((r) => setTimeout(r, 400))
    return {
      ok: true,
      days: req.days,
      items: [
        { id: 'q-1', day: 2, span: 1, rank: 0, why: '周三会少,先把交接文档写完,周四的演练要用' },
        { id: 'q-2', day: -1, span: 1, rank: 0, why: '没估时、也不急,这两周放不下' }
      ],
      reserve: { 0: 60 },
      reserveWhy: '周一下午面试',
      model: 'stub-model'
    }
  })
})

let wed = 0
await check('A1', 'AI 排期弹层:报数、生成草案 → 草案条 + 草案卡,还没写盘', async () => {
  await page.locator('.tv-head .tp-btn--ai').click()
  await page.waitForSelector('.tv-pop--ai', { timeout: 3_000 })
  const txt = await page.locator('.tv-pop--ai').innerText()
  ok(/没定日期的\s*2 条/.test(txt), `弹层报数「${txt.slice(0, 200)}」`)
  // 比稿页那笔逐行的账:容量 − 会议(场数) − 已固定 📌 = 可排。
  const math = (await page.locator('.tv-pop--ai .tp-math').innerText()).replace(/\s+/g, ' ')
  ok(/\d+ 个工作日的工作时间 \d+h/.test(math), `第一行「${math}」`)
  ok(/− 会议 \S+\(\d+ 场,重叠的先合并\)/.test(math), '会议行带场数')
  // 期间默认「本周」= 今天起到周五,天数跟着星期几变(第一版写死 24h,只在周一成立 —— 周二跑就红)。
  // 种子的会议 / 📌 都在 D0..D2,不随天数变:可排 = 天数 × 8h − 1h − 15h。
  const nDays = Number(/(\d+) 个工作日/.exec(math)?.[1])
  ok(/− 会议 1h\(1 场.*− 已固定 📌 15h/.test(math) && new RegExp(`= 可排 ${nDays * 8 - 16}h\\s?;要排 2 条`).test(math), `📌 行 + 结果行(${nDays} 天 → 可排 ${nDays * 8 - 16}h)「${math}」`)
  await page.locator('.tv-pop--ai .tp-btn--ai').click()
  await page.waitForSelector('.tp-draftbar', { timeout: 5_000 })
  const req = await app.evaluate(() => globalThis.__lastPlanReq)
  wed = new Date(`${req.days[2]}T00:00:00`).getTime()
  ok((await page.locator('.tp-draftbar').innerText()).includes('草案'), '草案条')
  eq(await page.locator(`.tp-day[data-zone="${wed}"] .tp-card.is-draft[data-bid="q-1"]`).count(), 1, 'q-1 草案卡在第三天')
  eq((await task('q-1')).scheduled ?? null, null, '还没写盘')
  // 池里放不下的那条也只走气泡,卡上只有 ✦ 记号(用户 2026-11-09:理由一律不上卡)。
  const pq2 = page.locator('.tp-pool .tp-card[data-bid="q-2"]')
  eq(await pq2.locator('.tp-card__ai').count(), 1, '池卡有 ✦ 记号')
  eq(await page.locator('.tp-board .tp-card .tp-card__why').count(), 0, '任何卡里都没有内联理由')
  const p0 = await pq2.boundingBox()
  await pq2.hover()
  await page.waitForSelector('.tp-whytip', { timeout: 2_000 })
  ok((await page.locator('.tp-whytip').innerText()).includes('放不下'), '池卡气泡文字')
  eq(JSON.stringify(await pq2.boundingBox()), JSON.stringify(p0), '池卡悬停前后 boundingBox')
  await page.mouse.move(5, 5)
  await until(async () => (await page.locator('.tp-whytip').count()) === 0, { label: '气泡收起' })
})

await check('A2', '悬停草案卡:出理由气泡,卡片尺寸纹丝不动(用户 2026-11-09 定)', async () => {
  const card = page.locator(`.tp-day[data-zone="${wed}"] .tp-card[data-bid="q-1"]`)
  const b0 = await card.boundingBox()
  await card.hover()
  await page.waitForSelector('.tp-whytip', { timeout: 2_000 })
  await sleep(200)
  const b1 = await card.boundingBox()
  eq(JSON.stringify(b1), JSON.stringify(b0), '悬停前后 boundingBox')
  ok((await page.locator('.tp-whytip').innerText()).includes('交接文档'), '气泡文字')
  eq(await page.locator('.tp-card .tp-card__why', { hasText: '交接文档' }).count(), 0, '卡片里没有内联理由')
  await shot(page, 'sched-draft-whytip')
  await page.mouse.move(5, 5)
})

await check('A3', '应用排期写盘;「撤销」整批回滚', async () => {
  await page.locator('.tp-draftbar .tp-btn--pri').click()
  await until(async () => sameDay((await task('q-1')).scheduled, new Date(wed)), { label: 'q-1 写到第三天' })
  // 应用连钟点一起写(§7):演练续段 + 钉住的 10:30 之后 → 15:00。
  eq((await task('q-1')).scheduled, at(new Date(wed), 15), 'q-1 带钟点 15:00')
  // 快照推送比 updateMany 的回包先到 —— 草案条晚一拍变,等它。
  await until(async () => (await page.locator('.tp-draftbar').innerText()).includes('已应用'), {
    label: '草案条变「已应用」',
    timeout: 3_000
  })
  console.log(`      \x1b[2m草案条:${(await page.locator('.tp-draftbar').innerText()).replace(/\s+/g, ' ')}\x1b[0m`)
  eq((await task('q-2')).scheduled ?? null, null, 'q-2 留在待排,没被清/没被排')

  // 用户 2026-11-09:「点『应用』之后,把 AI 理由存下来,我希望后续可以看到」。
  const note = (await task('q-1')).planNote
  eq(note?.why, '周三会少,先把交接文档写完,周四的演练要用', 'q-1 的 planNote.why 落盘')
  const wd = new Date(wed)
  eq(note?.day, `${wd.getFullYear()}-${String(wd.getMonth() + 1).padStart(2, '0')}-${String(wd.getDate()).padStart(2, '0')}`, 'planNote.day = AI 排的那天(本地)')
  eq((await task('q-2')).planNote ?? null, null, '没排上的那条不存理由')
  // 草案收起之后,应用过的卡照样悬停出理由(气泡头换成「AI 排在这儿 · 几号应用」),卡上留一颗淡 ✦。
  const applied = page.locator(`.tp-day[data-zone="${wed}"] .tp-card[data-bid="q-1"]`)
  await until(async () => (await applied.locator('.tp-card__ai.is-saved').count()) === 1, { label: '应用过的卡有淡 ✦' })
  await applied.hover()
  await page.waitForSelector('.tp-whytip', { timeout: 2_000 })
  const tipText = await page.locator('.tp-whytip').innerText()
  ok(tipText.includes('AI 排在这儿') && tipText.includes('交接文档'), `应用后的气泡:${tipText.replace(/\s+/g, ' ')}`)
  await page.mouse.move(5, 5)
  // 浮卡(看板里点卡片出的精简详情)里有一行「AI 理由」。
  await applied.click()
  await until(async () => (await page.locator('.tp-qd .tp-whyrow').count()) === 1, { label: '浮卡出「AI 理由」' })
  ok((await page.locator('.tp-qd .tp-whyrow').innerText()).includes('交接文档'), '浮卡里的理由文字')
  await applied.click()
  await until(async () => (await page.locator('.tp-qd').count()) === 0, { label: '再点一次收起浮卡' })

  await page.locator('.tp-draftbar .tp-btn', { hasText: '撤销' }).click()
  await until(async () => (await task('q-1')).scheduled == null, { label: 'q-1 回滚到没日期' })
  eq((await task('q-1')).planNote ?? null, null, '撤销连理由一起撤')
})

// 用户 2026-11-20:周末只是一条窄的,要能点开看完整一周(比稿设计文档 方案 ③)。
await check('W1', '周末条:列头「周末 ›」+ 项目色点;点开 = 周六 / 周日两整列、q-2 在周六;⌥← 到周五、⌥→ 回周六;‹ 收起;开关记住', async () => {
  const zones = await page.$$eval('.tp-days > .tp-day', (els) => els.map((e) => Number(e.dataset.zone)))
  eq(zones.length, 5, '收起时一行五个工作日列')
  const fri = new Date(zones[4])
  const sat = new Date(fri)
  sat.setDate(sat.getDate() + 1)
  const sun = new Date(fri)
  sun.setDate(sun.getDate() + 2)
  // q-2 挂了「多云迁移」(#5b7fd6)→ 周六;再加一条没项目的到周日。
  await page.evaluate((iso) => window.api.tasks.updateMany([{ id: 'q-2', patch: { scheduled: iso } }]), sat.toISOString())
  const extra = (await page.evaluate((iso) => window.api.tasks.add({ title: '周日修自行车', scheduled: iso }), sun.toISOString())).id
  const dots = () =>
    page.$$eval('.tp-wkend .tp-wkend__grp', (gs) => gs.map((g) => [...g.querySelectorAll('i')].map((i) => i.style.getPropertyValue('--pc').trim())))
  await until(async () => JSON.stringify(await dots()) === JSON.stringify([['#5b7fd6'], ['var(--muted)']]), { label: '六一个项目色点、日一个 muted 点' })
  eq((await page.locator('.tp-wkend__open').innerText()).trim(), '周末', '列头按钮写「周末」')
  await shot(page, 'sched-board-wkend-closed')

  await page.locator('.tp-wkend__open').click()
  await until(async () => (await page.locator('.tp-day.is-wkend').count()) === 2, { label: '展开成两列周末' })
  eq(await page.evaluate(() => localStorage.getItem('selena.tasks.boardWeekendOpen')), '1', '展开记进 localStorage')
  eq(await page.locator('.tp-wkend').count(), 0, '窄条没了')
  const w = await page.evaluate(
    ([f, s]) => [f, s].map((z) => Math.round(document.querySelector(`.tp-day[data-zone="${z}"]`).getBoundingClientRect().width)),
    [fri.getTime(), sat.getTime()]
  )
  ok(Math.abs(w[0] - w[1]) <= 1, `周六和周五一样宽(${w[1]} vs ${w[0]})`)
  const satCol = `.tp-day[data-zone="${sat.getTime()}"]`
  await until(async () => (await page.locator(`${satCol} .tp-card[data-bid="q-2"]`).count()) === 1, { label: 'q-2 在周六那列' })
  eq(await page.locator(`${satCol} .tp-cap`).count(), 0, '周末列不画容量条')
  await shot(page, 'sched-board-wkend-open')

  await focusEl(`${satCol} .tp-card[data-bid="q-2"]`)
  await page.keyboard.press('Alt+ArrowLeft')
  await until(async () => sameDay((await task('q-2')).scheduled, fri), { label: '⌥← 从周六到周五(不是掉回待排)' })
  await until(async () => (await activeTid()) === 'q-2', { label: '焦点跟着 q-2' })
  await page.keyboard.press('Alt+ArrowRight')
  await until(async () => sameDay((await task('q-2')).scheduled, sat), { label: '⌥→ 从周五到周六' })

  await page.locator('.tp-wkend__fold').click()
  await until(async () => (await page.locator('.tp-wkend').count()) === 1, { label: '‹ 收起回窄条' })
  eq(await page.evaluate(() => localStorage.getItem('selena.tasks.boardWeekendOpen')), '0', '收起记进 localStorage')
  eq(await page.locator('.tp-day').count(), 5, '回到五列')

  // 复原:q-2 回待排(后面截图要和原来一样),临时那条硬删。
  await page.evaluate(() => window.api.tasks.updateMany([{ id: 'q-2', patch: { scheduled: null, rank: null, spanDays: null } }]))
  await page.evaluate((x) => window.api.tasks.remove(x), extra)
  await page.evaluate((x) => window.api.tasks.removePermanent(x), extra)
  await until(async () => (await task('q-2')).scheduled == null, { label: 'q-2 回待排' })
})

// ── 每套皮截图(人眼看) ─────────────────────────────────────────────────────
// 插件皮的 CSS 先全挂上,逐皮改 data-skin 才截得到那套皮。
for (const skin of await mountAllSkinCss(page)) {
  await page.evaluate((v) => document.documentElement.setAttribute('data-skin', v), skin)
  await sleep(300)
  await shot(page, `sched-board-${skin}`)
}
// 深色:他日常用的是倒影皮深色(2026-11-09 截图),比稿页也截过这一档,两边要能并排比。
const INVERT = skinNamed('倒影')
for (const skin of [INVERT, 'selena'].filter(Boolean)) {
  await page.evaluate((v) => {
    document.documentElement.setAttribute('data-skin', v)
    document.documentElement.setAttribute('data-theme', 'dark')
  }, skin)
  await sleep(300)
  await shot(page, `sched-board-${skin}-dark`)
  // 和比稿页逐项对的量具(e2e/labs/_sched-style-sample.mjs 量的是比稿页那一份)。
  if (skin === INVERT && process.env.SAMPLE_STYLES) {
    console.log(
      await page.evaluate(() => {
        const pick = (sel, props) => {
          const el = document.querySelector(sel)
          if (!el) return `${sel}: (没有)`
          const cs = getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return `${sel} [${Math.round(r.width)}×${Math.round(r.height)}]\n` + props.map((p) => `    ${p}: ${cs.getPropertyValue(p)}`).join('\n')
        }
        const BOX = ['background-color', 'box-shadow', 'border-right', 'border-top', 'padding']
        const TXT = ['font-size', 'font-weight', 'color', 'line-height']
        return [
          pick('.tasksv', BOX),
          pick('.tp-board', BOX),
          pick('.tp-pool', BOX),
          pick('.tp-day:not(.is-wkend)', [...BOX, 'min-height']),
          pick('.tp-wkend, .tp-day.is-wkend', BOX),
          pick('.tp-card:not(.is-cont)', [...BOX, 'border-radius', 'margin']),
          pick('.tp-card__t', TXT),
          pick('.tp-card__m', TXT),
          pick('.tp-card__eff', TXT),
          pick('.tp-day__h', TXT),
          pick('.tp-day__h b', TXT),
          pick('.tp-left', TXT),
          pick('.tp-cap', ['height', 'background-color', 'border-radius', 'margin']),
          pick('.tp-cap__lbl', [...TXT, 'margin-bottom']),
          pick('.tp-meets__sum', TXT),
          pick('.tp-card .tp-pill', [...BOX, ...TXT, 'border-radius'])
        ].join('\n')
      })
    )
  }
}
await page.evaluate(() => {
  document.documentElement.setAttribute('data-skin', 'selena')
  document.documentElement.removeAttribute('data-theme')
})

await app.close()
report()
