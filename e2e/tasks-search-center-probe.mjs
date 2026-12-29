// 待办 head 上的搜标题框**居中**(用户 2026-12-09 报"偏右了")。
//
// 11-14 为了治"切日 / 周 / 全部框左右跳"把它挪到右边贴「筛选」;这次换成左右两组等分剩余宽度,
// 两头都要:
//   SC1  宽窗口(1440 / 1600)下:框的中心 = head 的中心(±1px),日 / 周 / 全部 + 离开今天四态都是
//   SC2  每档宽度下四态的框**右沿**一致(不跳 —— 11-14 那条教训)。门槛(1420)以下退回贴「筛选」,
//        挤的时候框会缩、左沿会动,但右沿钉住;门槛以上整个框都不动(SC1 已含)
//   SC3  各档宽度下:框不和左组最后一颗叠、「筛选」「回收站」都完整落在 head 里(没被挤出去)
//   SC4  排期视图:「AI 排期」仍靠右、左组没被撑歪
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/tasks-search-center-probe.mjs

import { launchApp, group, check, report, eq, ok, sleep, until, closeTasksStage } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('待办 · 搜标题居中')

const M = await launchApp({ seed: defaultSeed() })
const { page } = M
await page.waitForSelector('.titlebar__tasks', { timeout: 15_000 })
await closeTasksStage(page)
await page.locator('.titlebar__tasks').click()
await page.waitForSelector('.tasks-stage:not(.is-hidden):not(.is-leaving) .tv-head .tv-search--head', { timeout: 10_000 })

const geo = () =>
  page.evaluate(() => {
    const r = (el) => (el ? el.getBoundingClientRect() : null)
    const head = document.querySelector('.tasks-stage .tv-head')
    const s = r(head.querySelector('.tv-search--head'))
    const h = r(head)
    const cs = getComputedStyle(head)
    const inner = { l: h.left + parseFloat(cs.paddingLeft), r: h.right - parseFloat(cs.paddingRight) }
    const lKids = [...head.querySelectorAll('.tv-head__l > *')].map(r)
    const lEnd = Math.max(...lKids.map((k) => k.right))
    const f = r(head.querySelector('.tv-filtbtn'))
    const t = r(head.querySelector('.tv-trashbtn'))
    const lbl = head.querySelector('.tv-when-lbl')
    return {
      headC: (inner.l + inner.r) / 2,
      inner,
      s: s && { x: s.left, w: s.width, c: s.left + s.width / 2, top: s.top + s.height / 2 },
      lEnd,
      f: f && { l: f.left, r: f.right, top: f.top + f.height / 2 },
      kids: [...head.querySelectorAll('.tv-head__l > *, .tv-head__r, .tv-head__l')].map((k) => `${k.className.split(' ')[0]}:${Math.round(k.getBoundingClientRect().left)}+${Math.round(k.getBoundingClientRect().width)}@${Math.round(k.getBoundingClientRect().top)}`).join(' '),
      t: t && { l: t.left, r: t.right },
      lblClipped: lbl ? lbl.scrollWidth > lbl.clientWidth + 1 : null,
      headH: h.height
    }
  })

const seg = (label) => page.locator('.tasks-stage .tv-seg button', { hasText: label }).first().click()
const STATES = [
  ['日', async () => seg('日')],
  ['周', async () => seg('周')],
  ['全部', async () => seg('全部')],
  [
    '日·离开今天',
    async () => {
      await seg('日')
      await page.locator('.tasks-stage .tv-nav button[aria-label="下一个"]').click()
      await page.waitForSelector('.tasks-stage .tv-today', { timeout: 4_000 })
    }
  ]
]
const resetOff = async () => {
  if (await page.locator('.tasks-stage .tv-today').count()) await page.locator('.tasks-stage .tv-today').click()
}

const rows = []
for (const W of [1600, 1440, 1280, 1100, 900, 700, 500]) {
  await page.setViewportSize({ width: W, height: 900 })
  await sleep(150)
  for (const [name, go] of STATES) {
    await resetOff()
    await go()
    await sleep(120)
    rows.push({ W, name, ...(await geo()) })
  }
  await resetOff()
}
console.log('W\tstate\tsearch.x\tsearch.w\toffCenter\tgap(lEnd→s)\tfilter.r/inner.r\tlblClipped\theadH')
for (const g of rows)
  console.log(
    [g.W, g.name, g.s.x.toFixed(1), g.s.w.toFixed(1), (g.s.c - g.headC).toFixed(1), (Math.abs(g.s.top - g.f.top) < 4 ? (g.s.x - g.lEnd).toFixed(1) : 'own-row'), `${g.t.r.toFixed(1)}/${g.inner.r.toFixed(1)}`, g.lblClipped, g.headH.toFixed(0), g.W <= 700 ? g.kids : ''].join('\t')
  )

const at = (W) => rows.filter((g) => g.W === W)

await check('SC1', '1440 / 1600 宽四态:框中心 = head 中心', async () => {
  for (const g of [...at(1440), ...at(1600)]) ok(Math.abs(g.s.c - g.headC) <= 1, `${g.name}:偏离中心 ${(g.s.c - g.headC).toFixed(1)}px`)
})

await check('SC2', '每档宽度四态:框右沿一致(切档不跳)', async () => {
  for (const W of [1600, 1440, 1280, 1100, 900, 700]) {
    const rs = at(W).map((g) => Math.round(g.s.x + g.s.w))
    eq(new Set(rs).size, 1, `${W} 宽四态右沿 = ${rs.join(' / ')}`)
  }
})

await check('SC3', '各宽度:框不叠左组、「筛选」「回收站」完整在 head 里', async () => {
  for (const g of rows) {
    if (Math.abs(g.s.top - g.f.top) < 4) ok(g.s.x - g.lEnd >= 6, `${g.W}·${g.name}:框和左组最后一颗只隔 ${(g.s.x - g.lEnd).toFixed(1)}px`)
    ok(g.t.r <= g.inner.r + 0.5, `${g.W}·${g.name}:回收站右边 ${g.t.r.toFixed(1)} 越出 head ${g.inner.r.toFixed(1)}`)
    ok(g.f.l >= g.inner.l, `${g.W}·${g.name}:筛选被挤出左边`)
  }
})

await check('SC4', '排期视图:「AI 排期」靠右', async () => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.locator('.tasks-stage .tv-view button[role="radio"]', { hasText: '排期' }).click()
  await page.waitForSelector('.tasks-stage .tp-btn--ai', { timeout: 6_000 })
  await sleep(150)
  const g = await page.evaluate(() => {
    const head = document.querySelector('.tasks-stage .tv-head')
    const cs = getComputedStyle(head)
    const ai = head.querySelector('.tp-btn--ai').getBoundingClientRect()
    return { aiR: ai.right, innerR: head.getBoundingClientRect().right - parseFloat(cs.paddingRight), h: head.getBoundingClientRect().height }
  })
  console.log('board', g)
  ok(Math.abs(g.aiR - g.innerR) <= 1, `AI 排期右边 ${g.aiR} vs head 内沿 ${g.innerR}`)
  await page.locator('.tasks-stage .tv-view button[role="radio"]', { hasText: '清单' }).click()
})

await M.app.close()
report()
