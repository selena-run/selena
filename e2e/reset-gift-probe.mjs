// 重置券礼盒(reset-gift.tsx,2026-11-27 比稿 A2)的真 Electron 验收。
//
// 数据怎么造:主进程那一跳(main/reset-vouchers.ts)在 harness 里恒拿不到凭据 —— profile 的
// claude-home 里没有 `.credentials.json`、Linux 上也不读 keychain —— 所以 IPC 恒答 null,而
// 渲染侧拿到 null 是「保留上一份」。于是往 localStorage 种的那份券单(`selena:reset-vouchers`)
// 会原样留着,状态完全由种子决定。用量 pill 同理(`selena:usage`,见 usage-detail-probe.mjs 的头注)。
//
// 验的是单测够不着的那几件:礼盒真的挂在 pill 右边、两颗等高;五种状态在 DOM 上分得开;
// 礼盒和用量**各开各的浮层**(2026-11-27 拆开:用量浮层里没有券、礼盒浮层里只有券、开一个关另一个);
// 收起浮层后「新」被记成看过(金点消失、写进 localStorage)。
// 截图四套皮(selena 浅/深、倒影皮昼/夜)给人眼过目 —— 「排版要舒展」那类判断机器给不了。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/reset-gift-probe.mjs

import { check, decodePng, eq, group, launchApp, mountAllSkinCss, ok, report, shot, sleep } from './harness.mjs'
import { defaultSeed, skinNamed } from './seeds.mjs'

/** 倒影皮的 id(外观包按显示名查;没装 = null,那两档截图和金色那条跳过)。 */
const INVERT = skinNamed('倒影')

group('重置券礼盒')

const DAY = 86_400_000
const USAGE = {
  available: true,
  subscriptionType: 'team',
  windows: [
    { key: 'five_hour', label: 'Session · 5 小时', utilization: 10, resetsAt: new Date(Date.now() + 3.2e6).toISOString() },
    { key: 'seven_day', label: 'Weekly · 7 天', utilization: 9, resetsAt: new Date(Date.now() + 2.7e8).toISOString() }
  ]
}
const full = (id, endsInDays) => ({ id, kind: 'full', left: 1, endsAt: new Date(Date.now() + endsInDays * DAY).toISOString(), label: 'One full limit reset' })
const fable = (id) => ({ id, kind: 'fable', left: 1, endsAt: new Date(Date.now() + 100 * DAY).toISOString(), label: 'Fable reset' })

/** 五种状态 → 种子(券单 + 看过的 id)。 */
const STATES = {
  new: { vouchers: [full('f1', 14), fable('a'), fable('b')], seen: [] },
  rest: { vouchers: [full('f1', 14), fable('a'), fable('b')], seen: ['f1'] },
  expire: { vouchers: [full('f1', 1.6), fable('a'), fable('b')], seen: ['f1'] },
  fable: { vouchers: [fable('a'), fable('b')], seen: ['f1'] },
  none: { vouchers: [], seen: ['f1'] }
}

const M = await launchApp({ seed: { ...defaultSeed() } })
const page = M.page
await sleep(1200)

async function setState(name, { skin = 'selena', theme = 'dark' } = {}) {
  const st = STATES[name]
  await page.evaluate(
    ([u, v, seen]) => {
      localStorage.setItem('selena:usage', JSON.stringify(u))
      localStorage.setItem('selena:reset-vouchers', JSON.stringify({ vouchers: v, fetchedAt: Date.now() }))
      localStorage.setItem('selena:reset-vouchers-seen', JSON.stringify(seen))
    },
    [USAGE, st.vouchers, st.seen]
  )
  await page.reload()
  await page.waitForSelector('.usage__pill', { timeout: 10_000 })
  // reload 冲掉了上一轮挂的插件皮 CSS,重挂(逐皮改 data-skin 才量得到那套皮)。
  if (skin !== 'selena') await mountAllSkinCss(page)
  await page.evaluate(
    ([s, t]) => {
      document.documentElement.dataset.skin = s
      document.documentElement.dataset.theme = t
    },
    [skin, theme]
  )
  await sleep(700)
}

const giftText = () => page.$eval('.rgift', (e) => e.textContent.replace(/\s+/g, ' ').trim())

await check('rgift-1', '满额刚到账:礼盒在 pill 右边、等高,数字只数满额,竖线后灰字 Fable 2,带金点 + 到账动画', async () => {
  await setState('new')
  const g = await page.$('.rgift')
  ok(g, '礼盒应该出现')
  eq(await page.$eval('.rgift__n', (e) => e.textContent.trim()), '1', '主数字只数满额')
  eq(await page.$eval('.rgift__sub', (e) => e.textContent.trim()), 'Fable 2', '竖线后的 Fable 张数')
  const geo = await page.evaluate(() => {
    const p = document.querySelector('.usage__pill').getBoundingClientRect()
    const r = document.querySelector('.rgift').getBoundingClientRect()
    return { pRight: p.right, gLeft: r.left, pH: p.height, gH: r.height, pTop: p.top, gTop: r.top }
  })
  ok(geo.gLeft > geo.pRight, `礼盒在 pill 右边(pill.right ${geo.pRight} / gift.left ${geo.gLeft})`)
  eq(Math.round(geo.gH), Math.round(geo.pH), '两颗等高')
  eq(Math.round(geo.gTop), Math.round(geo.pTop), '两颗顶对齐')
  ok(await page.$('.rgift .rgift__dot'), '金点')
  ok(await page.$('.rgift.is-arrive'), '挂着到账动画的类')
  await shot(page, 'rgift-new-selena-dark')
})

await check('rgift-2', '平时(看过了):没有金点、没有动画、没有 ⏱', async () => {
  await setState('rest')
  ok(!(await page.$('.rgift__dot')), '不该有金点')
  ok(!(await page.$('.rgift.is-arrive')), '不该有动画类')
  ok(!(await page.$('.rgift__soon')), '不该有 ⏱')
})

await check('rgift-3', '满额将过期:写出「2 天」,不是只靠变色', async () => {
  await setState('expire')
  const t = await giftText()
  ok(/2 天/.test(t), `礼盒上有天数(实测:${t})`)
  ok(await page.$('.rgift.is-soon'), 'is-soon 类')
  await shot(page, 'rgift-expire-selena-dark')
})

await check('rgift-4', '只剩 Fable:礼盒退成全灰、没有主数字', async () => {
  await setState('fable')
  ok(await page.$('.rgift.rgift--quiet'), '全灰那一档')
  const t = await giftText()
  eq(t, 'Fable 2', '只有 Fable 张数')
})

await check('rgift-5', '一张券都没有:礼盒整颗不渲染', async () => {
  await setState('none')
  ok(await page.$('.usage__pill'), 'pill 还在')
  ok(!(await page.$('.rgift')), '礼盒不该出现')
})

await check('rgift-6', '点开礼盒 = 它自己的浮层,只有券那一节;满额行有「新」,Fable 折成一行', async () => {
  await setState('new')
  await page.click('.rgift')
  await page.waitForSelector('.rgift__menu .rvsec', { timeout: 5000 })
  ok(!(await page.$('.rgift__menu .usage__row')), '礼盒浮层里不该有限额窗口')
  ok(!(await page.$('.rgift__menu .usage__detail-toggle')), '礼盒浮层里不该有「详情」')
  eq(await page.$$eval('.usage__menu', (els) => els.length), 1, '只开了一块浮层')
  eq(await page.$eval('.usage__pill', (e) => e.getAttribute('aria-expanded')), 'false', '用量 pill 没跟着展开')
  eq(await page.$eval('.rgift', (e) => e.getAttribute('aria-expanded')), 'true', '礼盒 aria-expanded')
  const geo = await page.evaluate(() => {
    const m = document.querySelector('.rgift__menu').getBoundingClientRect()
    const g = document.querySelector('.rgift').getBoundingClientRect()
    return { mRight: m.right, gRight: g.right, mTop: m.top, gBottom: g.bottom, vw: innerWidth }
  })
  ok(Math.abs(geo.mRight - geo.gRight) <= 1, `浮层右缘对齐礼盒右缘(浮层 ${geo.mRight} / 礼盒 ${geo.gRight})`)
  ok(geo.mTop > geo.gBottom && geo.mRight <= geo.vw, `浮层在礼盒下方、不出视口(${JSON.stringify(geo)})`)
  const h = await page.$eval('.rvsec__h', (e) => e.textContent.replace(/\s+/g, ' ').trim())
  has(h, '满额 1 张')
  ok(await page.$('.rvsec__new'), '满额那行带「新」')
  const other = await page.$eval('.rvsec__other summary', (e) => e.textContent.replace(/\s+/g, ' ').trim())
  ok(/另有 Fable 重置 ×2/.test(other), `Fable 那行(实测:${other})`)
  ok(!(await page.$eval('.rvsec__other', (e) => e.open)), 'Fable 那行默认折着')
  await page.click('.rvsec__other summary')
  await sleep(200)
  const sc = await page.$eval('.rgift__menu', (e) => ({ sh: e.scrollHeight, ch: e.clientHeight }))
  ok(sc.sh <= sc.ch + 1, `默认窗口下浮层不该滚(scrollHeight ${sc.sh} / clientHeight ${sc.ch})`)
  await shot(page, 'rgift-menu-selena-dark')
})

await check('rgift-7', '★ 收起浮层后记成看过:金点消失、localStorage 记下了这张的 id', async () => {
  await page.click('.rgift')
  await sleep(300)
  ok(!(await page.$('.rgift__menu')), '浮层收起了')
  ok(!(await page.$('.rgift__dot')), '金点消失')
  const seen = await page.evaluate(() => JSON.parse(localStorage.getItem('selena:reset-vouchers-seen') ?? 'null'))
  ok(Array.isArray(seen) && seen.includes('f1'), `看过的 id(实测:${JSON.stringify(seen)})`)
})

await check('rgift-6b', '★ 两块浮层互不连带:点用量 pill 只开用量(里面没有券);再点礼盒 → 用量收起、礼盒打开', async () => {
  await setState('rest')
  await page.click('.usage__pill')
  await page.waitForSelector('.usage__menu', { timeout: 5000 })
  ok(!(await page.$('.usage__menu .rvsec')), '用量浮层里不该有券')
  ok(await page.$('.usage__menu .usage__row'), '用量浮层里有限额窗口')
  ok(!(await page.$('.rgift__menu')), '礼盒浮层没开')
  await page.click('.rgift')
  await page.waitForSelector('.rgift__menu', { timeout: 5000 })
  await sleep(200)
  eq(await page.$$eval('.usage__menu', (els) => els.length), 1, '同时只有一块浮层')
  ok(await page.$('.rgift__menu'), '开着的是礼盒那块')
  await page.click('.rgift')
  await sleep(300)
  ok(!(await page.$('.usage__menu')), '全收起')
})

await check('rgift-8', '没有用量数据、手里有券:礼盒照样在、照样能开', async () => {
  const st = STATES.rest
  await page.evaluate(
    ([v, seen]) => {
      localStorage.removeItem('selena:usage')
      localStorage.setItem('selena:reset-vouchers', JSON.stringify({ vouchers: v, fetchedAt: Date.now() }))
      localStorage.setItem('selena:reset-vouchers-seen', JSON.stringify(seen))
    },
    [st.vouchers, st.seen]
  )
  await page.reload()
  await page.waitForSelector('.rgift', { timeout: 10_000 })
  await sleep(2000) // 过了 pill 的 1.5s 占位期
  ok(!(await page.$('.usage__pill')), 'pill 不在(没有用量数据)')
  await page.click('.rgift')
  await page.waitForSelector('.rgift__menu .rvsec', { timeout: 5000 })
  ok(!(await page.$('.rgift__menu .usage__row')), '浮层里没有限额窗口')
  await page.click('.rgift')
  await sleep(300)
})

// 四套皮各截一张标题栏右簇 + 浮层,给人眼过目。
const SHOTS = [['selena', 'light'], ['selena', 'dark'], ...(INVERT ? [[INVERT, 'light'], [INVERT, 'dark']] : [])]
for (const [skin, theme] of SHOTS) {
  for (const st of ['new', 'expire', 'fable']) {
    await setState(st, { skin, theme })
    if (st === 'new') await sleep(2800) // 等到账动画跑完,截的是静止态
    await shot(page, `rgift-${st}-${skin}-${theme}`)
  }
  await setState('expire', { skin, theme })
  // 竖线真画出来了没有 —— 第一版吃 --bw,倒影皮下宽度 0,DOM 全在、截图里一根线都没有。
  // 判据落在像素上:第 0–2 列(线)和第 4 列(padding 里的底)的最大色差 —— 元素左缘落在小数
  // 像素上(实测 left 1039.64),元素截图会把线挪到第 1 列,只采第 0 列四套皮全读 0(第一趟就是)。
  // 再把 background 掐掉量一次当对照,对照必须 ≈ 0,否则这个量具本身分不开「有线」和「没线」。
  await check(`rgift-sep-${skin}-${theme}`, `${skin}/${theme}:Fable 前那根竖线真的画出来了(采像素,带对照)`, async () => {
    const measure = async () => {
      const loc = page.locator('.rgift__sub')
      const box = await loc.boundingBox()
      const img = decodePng(await loc.screenshot())
      const s = img.width / box.width
      const y = Math.round(img.height / 2)
      const b = img.px(Math.round(4 * s), y)
      let max = 0
      for (let x = 0; x <= Math.round(2 * s); x++) {
        const a = img.px(x, y)
        max = Math.max(max, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]))
      }
      return Math.round(max)
    }
    const on = await measure()
    await page.evaluate(() => {
      const st = document.createElement('style')
      st.id = '__nosep'
      st.textContent = '.rgift__sub{background:none!important}'
      document.head.append(st)
    })
    await sleep(100)
    const off = await measure()
    await page.evaluate(() => document.getElementById('__nosep')?.remove())
    ok(off <= 4, `对照(掐掉线)应≈0,实测 ${off}`)
    ok(on >= 15, `线和底的色差应 ≥15,实测 ${on}(对照 ${off})`)
  })
  await page.click('.rgift')
  await page.waitForSelector('.rgift__menu .rvsec', { timeout: 5000 })
  // 金色走哪支:倒影皮的 --brand-gold 是洋红,礼盒在那儿要改走它自己的 --warn 琥珀(用户 2026-11-27)。
  // 拿一个探子元素分别解析 --warn / --brand-gold 成 rgb,再和图标的实际 color 比 —— 只比类名/变量名的话
  // 「写了但被别的规则盖掉」会全绿。两支在 selena 深色下很接近,所以只断言等于期望那支。
  await check(`rgift-color-${skin}-${theme}`, `${skin}/${theme}:礼盒的金用的是${skin === INVERT ? ' --warn 琥珀' : ' --brand-gold'}`, async () => {
    const c = await page.evaluate(() => {
      const rgb = (v) => {
        const p = document.createElement('span')
        p.style.color = v
        document.body.append(p)
        const out = getComputedStyle(p).color
        p.remove()
        return out
      }
      return { ico: getComputedStyle(document.querySelector('.rvsec__ico')).color, warn: rgb('var(--warn)'), gold: rgb('var(--brand-gold)') }
    })
    const want = skin === INVERT ? c.warn : c.gold
    eq(c.ico, want, `图标颜色(${JSON.stringify(c)})`)
    if (skin === INVERT) ok(c.ico !== c.gold, `倒影皮下不该还是洋红 --brand-gold(${c.gold})`)
  })
  await shot(page, `rgift-menu-expire-${skin}-${theme}`)
}

function has(str, sub) {
  ok(str.includes(sub), `「${str}」里应该有「${sub}」`)
}

report()
await M.app.close()
