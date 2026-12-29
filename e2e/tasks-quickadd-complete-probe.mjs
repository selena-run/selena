// 记待办录入框的行内补全(2026-11-13)真机探针:`+项目 #标签 @日期 ^截止` 在光标下弹候选。
// 候选排序 / 日期解析 / 「已打全」判据由 renderer/src/task-quickadd-complete.test.ts 钉;
// 这里验的是只有真 DOM + 真按键才看得见的那半边:菜单贴不贴光标、⌃N/⌃P、Tab、⏎ 的两种行为、
// Esc 先关菜单再收录入框、鼠标点选不失焦、补完之后预览里真的认出了项目。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/tasks-quickadd-complete-probe.mjs

import { launchApp, check, report, ok, eq, shot, sleep, until, mountAllSkinCss } from './harness.mjs'
import { defaultSeed, skinNamed } from './seeds.mjs'

const created = new Date(Date.now() - 3 * 86_400_000).toISOString()
const t = (id, title, extra = {}) => ({ id, title, state: 'TODO', tags: [], recurrence: null, createdAt: created, source: { kind: 'manual' }, ...extra })
const seedTasks = {
  version: 1,
  workflow: { active: ['TODO', 'NEXT', 'WAITING', 'SOMEDAY'], done: ['DONE', 'CANCELLED'] },
  clocks: [],
  tasks: [
    // 多云迁移 3 条、SRE 2 条(其中一条来自日历镜像 tags)、成本治理 0 条 → 菜单顺序就是这个。
    t('a1', '写 B 区切流方案', { userTags: ['多云迁移', '文档'] }),
    t('a2', '迁移演练', { userTags: ['多云迁移', '文档'] }),
    t('a3', '调研 KEDA', { userTags: ['多云迁移', '复盘'], state: 'DONE' }),
    t('b1', '巡检证书', { userTags: ['SRE'] }),
    t('b2', '值班', { tags: ['SRE'] })
  ]
}
const sched = {
  projects: [
    { tag: '多云迁移', color: '#5b7fd6' },
    { tag: 'SRE', color: '#3f9e8a' },
    { tag: '成本治理', color: '#c0803a' }
  ],
  byTitle: {},
  workSpans: [{ start: 540, end: 1020 }]
}

const M = await launchApp({ seed: { ...defaultSeed(), 'tasks.json': seedTasks, 'task-sched.json': sched } })
const { page, app } = M
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 920))
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('nav:goto', { kind: 'tasks' }))
await page.waitForSelector('.tasks-stage:not(.is-hidden) .tv-card', { timeout: 15_000 })

const TA = '.tp-qa textarea'
const val = () => page.locator(TA).inputValue()
const menuOpen = async () => (await page.locator('.tp-qc').count()) === 1
const opts = () => page.$$eval('.tp-qc__opt', (els) => els.map((e) => ({ text: (e.querySelector('.tp-pill span, .tp-qc__name')?.textContent ?? '').replace(/^#/, ''), kind: e.dataset.kind, meta: e.querySelector('.tp-qc__meta')?.textContent ?? '', on: e.classList.contains('is-active') })))
const activeText = async () => (await opts()).find((o) => o.on)?.text
async function reset(text = '') {
  await page.locator(TA).fill(text)
  await page.locator(TA).focus()
  await page.evaluate((s) => {
    const ta = document.querySelector(s)
    ta.setSelectionRange(ta.value.length, ta.value.length)
  }, TA)
}

await check('C1', 'a 打开录入框,敲 + 在光标下弹项目,按总条数排(含已完成、含日历镜像)', async () => {
  await page.locator('.tv-card').first().focus()
  await page.keyboard.press('a')
  await page.waitForSelector(TA, { timeout: 3_000 })
  await page.keyboard.type('巡检 nginx\n测试 +')
  await until(menuOpen, { label: '菜单出来' })
  const o = await opts()
  eq(o.map((x) => x.text).join(','), '多云迁移,SRE,成本治理', '顺序')
  eq(o.map((x) => x.meta).join(','), '3 条,2 条,0 条', '条数')
  eq(o[0].on, true, '默认高亮第一条')
  // 位置:贴着第二行(光标那一行)的下沿,左边在「测试 」之后而不是输入框左边。
  // 量之前等打开动画走完:菜单位置是在动画里(敲 + 那一拍)算的、之后不再重算,所以动画里算歪了
  // 的话停下来照样是歪的 —— 等完再量,量的是「算出来的位置」而不是「缩放中的样子」。
  await until(() => page.evaluate(() => document.querySelector('.tp-qa').getAnimations().every((a) => a.playState === 'finished')), { label: '打开动画走完' })
  const g = await page.evaluate((s) => {
    const ta = document.querySelector(s).getBoundingClientRect()
    const m = document.querySelector('.tp-qc').getBoundingClientRect()
    const lh = parseFloat(getComputedStyle(document.querySelector(s)).lineHeight)
    const cs = getComputedStyle(document.querySelector(s))
    const pt = parseFloat(cs.paddingTop)
    // 「+」该在的横坐标 = 左内边距 + 「测试 」用输入框自己的字体量出来的宽度。菜单左边比它让 8px
    // (= 选项的左内边距,让候选的字和 `+` 对齐)。
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    const plusX = parseFloat(cs.paddingLeft) + ctx.measureText('测试 ').width
    return { dx: m.left - ta.left, plusX, top: m.top - ta.top, line2Bottom: pt + 2 * lh }
  }, TA)
  ok(Math.abs(g.dx + 8 - g.plusX) <= 3, `菜单左边 ${g.dx.toFixed(1)}px + 8 应≈「+」的位置 ${g.plusX.toFixed(1)}px(打开动画里算歪过,见 fab 的 menuPos 注释)`)
  ok(Math.abs(g.top - g.line2Bottom) <= 6, `菜单顶 ${g.top.toFixed(1)} 贴第二行下沿 ${g.line2Bottom}`)
  await shot(page, 'qa-complete-plus')
})

await check('C2', '⌃N/⌃P 选,Tab 补全:整词换掉 + 补空格,菜单收起,预览认出项目', async () => {
  await page.keyboard.press('Control+n')
  eq(await activeText(), 'SRE', '⌃N 到第二条')
  await page.keyboard.press('Control+n')
  await page.keyboard.press('Control+n')
  eq(await activeText(), '成本治理', '到底钳住不环绕')
  await page.keyboard.press('Control+p')
  eq(await activeText(), 'SRE', '⌃P 回去')
  await page.keyboard.press('ArrowUp')
  eq(await activeText(), '多云迁移', '↑ 同义')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Tab')
  eq(await val(), '巡检 nginx\n测试 +SRE ', '补全结果')
  eq(await menuOpen(), false, '补完收起')
  eq(await page.evaluate((s) => document.activeElement === document.querySelector(s), TA), true, 'Tab 没把焦点带走')
  eq(await page.evaluate((s) => document.querySelector(s).selectionStart, TA), '巡检 nginx\n测试 +SRE '.length, '光标在空格后')
  await page.keyboard.type('x')
  await until(async () => (await page.locator('.tp-qa__row .tp-pill', { hasText: 'SRE' }).count()) === 1, { label: '预览里那行挂上 SRE 胶囊' })
})

await check('C3', '已打全时 ⏎ 照常换行(+SRE⏎ 是上下文行写法),菜单显示「已打全」', async () => {
  await reset('')
  await page.keyboard.type('+SRE')
  await until(menuOpen, { label: '菜单出来' })
  const o = await opts()
  eq(o.length, 1, '精确同名不挂「新建」')
  eq(o[0].meta, '已打全', '提示')
  await page.keyboard.press('Enter')
  eq(await val(), '+SRE\n', '换行了,没被吃')
  eq(await menuOpen(), false, '新行上没有菜单')
})

await check('C4', '没打全时 ⏎ 补全(拼音 +dy → 多云迁移),不换行', async () => {
  await reset('')
  await page.keyboard.type('切流 +dy')
  await until(menuOpen, { label: '菜单出来' })
  const o = await opts()
  eq(o.map((x) => `${x.kind}:${x.text}`).join(','), 'project:多云迁移,new:dy', '拼音命中 + 底部新建')
  await page.keyboard.press('Enter')
  eq(await val(), '切流 +多云迁移 ', '补全,没换行')
})

await check('C5', 'Esc 先关菜单(录入框还在),同一个记号不再自己弹回来;再 Esc 才收起', async () => {
  await reset('')
  await page.keyboard.type('写文档 #')
  await until(menuOpen, { label: '标签菜单出来' })
  eq((await opts()).map((x) => `${x.text}${x.meta}`).join(','), '文档2,复盘1', '只收 userTags、剔掉项目、按次数')
  await page.keyboard.press('Escape')
  await sleep(150)
  eq(await menuOpen(), false, '菜单关了')
  eq(await page.locator('.tp-qa').count(), 1, '录入框还在')
  await page.keyboard.type('复')
  await until(menuOpen, { label: '多打一个字菜单回来' })
  eq(await activeText(), '复盘', '按新查询过滤')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator('.tp-qa').count()) === 0, { label: '第二下 Esc 收起录入框' })
  await page.keyboard.press('a')
  await page.waitForSelector(TA, { timeout: 3_000 })
  eq(await val(), '写文档 #复', '草稿保留')
})

await check('C6', '@ 日期:右列给解析后的日子;^ 不早于同一行的计划日', async () => {
  await reset('')
  await page.keyboard.type('交接 @')
  await until(menuOpen, { label: '日期菜单' })
  const now = new Date()
  const md = (d) => `${d.getMonth() + 1}-${d.getDate()}`
  const o = await opts()
  eq(o.slice(0, 3).map((x) => x.text).join(','), '今天,明天,后天', '前三条')
  ok(o[0].meta.startsWith(md(now)), `今天的右列「${o[0].meta}」以 ${md(now)} 开头`)
  await page.keyboard.type('明天 ^')
  await until(async () => (await page.locator('.tp-qc__head').count()) === 1, { label: '截止菜单带抬头' })
  const head = await page.locator('.tp-qc__head').innerText()
  ok(head.includes('18:00'), `抬头「${head}」说明 18:00`)
  const texts = (await opts()).map((x) => x.text)
  ok(!texts.includes('今天'), `截止候选 ${texts.join(',')} 不该有早于计划日的「今天」`)
})

await check('C7', '鼠标点选:不失焦、补进去', async () => {
  await reset('')
  await page.keyboard.type('评审 +')
  await until(menuOpen, { label: '菜单' })
  await page.locator('.tp-qc__opt', { hasText: '成本治理' }).click()
  eq(await val(), '评审 +成本治理 ', '点选结果')
  eq(await page.evaluate((s) => document.activeElement === document.querySelector(s), TA), true, '焦点还在输入框')
})

await check('C8', '词中间的不弹:C++ / a+b / 提醒运维@', async () => {
  await reset('')
  await page.keyboard.type('升级 C++ a+b 提醒运维@')
  await sleep(150)
  eq(await menuOpen(), false, '没有菜单')
})

// ── 截图(人眼看)── 他日常用倒影皮深色
await check('C9', '鼠标停在菜单会长出来的地方不动:高亮仍是第一条(不被 hover 抢走)', async () => {
  await reset('巡检 nginx 证书 ~30m @明天\n测试 +')
  await until(menuOpen, { label: '菜单' })
  const box = await page.locator('.tp-qc__opt').nth(1).boundingBox()
  await reset('巡检 nginx 证书 ~30m @明天\n测试 ')
  await page.mouse.move(box.x + 40, box.y + box.height / 2)
  await page.keyboard.type('+')
  await until(menuOpen, { label: '菜单又出来,长在鼠标底下' })
  await sleep(100)
  eq(await activeText(), '多云迁移', '高亮没被停着的鼠标抢走')
  await page.mouse.move(box.x + 50, box.y + box.height / 2)
  eq(await activeText(), 'SRE', '鼠标真动了才跟')
  await page.keyboard.press('ArrowUp')
})
// 插件皮的 CSS 先全挂上,逐皮改 data-skin 才截得到那套皮;没装的跳过。
await mountAllSkinCss(page)
const INVERT = skinNamed('倒影')
const QA_SHOTS = [[INVERT, 'dark'], [INVERT, null], ['selena', 'dark']].filter(([s]) => s)
for (const [skin, theme] of QA_SHOTS) {
  await page.evaluate(
    ([s, th]) => {
      document.documentElement.setAttribute('data-skin', s)
      if (th) document.documentElement.setAttribute('data-theme', th)
      else document.documentElement.removeAttribute('data-theme')
    },
    [skin, theme]
  )
  await sleep(300)
  await shot(page, `qa-complete-${skin}${theme ? `-${theme}` : ''}`)
}
await reset('整理 oncall 交接 ~1h @周')
await until(menuOpen, { label: '日期菜单' })
await sleep(200)
await shot(page, `qa-complete-date-${QA_SHOTS.at(-1)[0]}`)

await app.close()
report()
