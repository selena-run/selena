// 图片 / SVG 预览那条浮动工具条 —— 真机验收(2026-09-24)。
//
// 为什么非要真跑(jsdom 那份 image-view.test.tsx 已经把状态机逐条验过了):
//   ① **浮条的显隐整条在 CSS 里**。`opacity: 0` + `.editor__imgstage:hover` 反选,jsdom 不
//      跑层叠也不跑 hover —— 那份单测能证明六颗按钮在 DOM 里,证明不了"鼠标不进去时它是藏着
//      的、进去了它就出来"。这正是用户点名要的那个交互。
//   ② **`align-items: safe center` 只有真排版才成立**。图放大到比面板大时,普通的 `center`
//      会把左上角推到滚动区之外、永远滚不到;`safe` 的整个作用就是在溢出时退回 start 对齐。
//      判据写成:放大到溢出之后把 scrollLeft 归 0,图的左边缘必须**落在容器可视区里面**。
//      这条在 jsdom 里恒真(那儿 rect 全是 0),只有真 Chromium 能分辨。
//   ③ 九枚新图标是**新画的**,谁都没在屏幕上看过 —— 这里出几张图给人判。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/image-tools-probe.mjs

import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { api, check, eq, group, launchApp, ok, report, shot, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('图片预览工具条')

const dir = mkdtempSync(join(tmpdir(), 'selena-e2e-imgtools-'))
mkdirSync(dir, { recursive: true })
// 一枚**小**图标:整张放得下 ⇒ 按用户拍的板,打开就该是 1:1,不该被自动撑满。
writeFileSync(
  join(dir, 'icon.svg'),
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<rect x="2" y="2" width="20" height="20" fill="none" stroke="#4a7" stroke-width="2"/>' +
    '<path d="M6 12h12M12 6v12" stroke="#4a7" stroke-width="2"/></svg>\n'
)
// 一张**大**图:放不下 ⇒ 打开停在「完整显示」。
writeFileSync(
  join(dir, 'big.svg'),
  '<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1200" viewBox="0 0 2000 1200">' +
    '<rect width="2000" height="1200" fill="#2d6cdf"/><circle cx="1000" cy="600" r="380" fill="#ffd166"/></svg>\n'
)
/** 现生成一张纯色 PNG(8 位 RGB)。 */
function solidPng(w, h, rgb) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: w }, () => Buffer.from(rgb))])
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
// 一张真 PNG(位图那条分支,和 svg 那条是两个挂点)。103×92,同样是"放得下"的小图。
writeFileSync(join(dir, 'small.png'), solidPng(103, 92, [74, 170, 119]))

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: 'pI', name: '图片工具条', kind: 'opened', dir }],
      currentProjectId: 'pI'
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pI'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)
await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
await page.waitForSelector('.editor[data-project="pI"]', { timeout: 20_000 })

const EDITOR = '.editor[data-project="pI"]'
const STAGE = `${EDITOR} .editor__imgstage`
const VIEW = `${EDITOR} .editor__imgview`
const TOOLS = `${EDITOR} .imgtools`
const IMG = `${EDITOR} .imgview__img`

const btns = () => page.locator(`${TOOLS} button`)
/**
 * 点浮条上第 i 颗按钮 —— 走 **DOM 派发**,不走真实指针。
 *
 * 藏着的时候浮条是 `pointer-events: none`(不然一条看不见的条会挡住底下的图),所以真实点击
 * 必须先让 `:hover` 成立。而 xvfb 下合成鼠标事件到 `:hover` 生效之间**有不确定的延迟** ——
 * 实测同一条断言两趟分别花了 3.4s 和 14s(Playwright 一直在重试 "imgview intercepts pointer
 * events"),第三处直接 30s 超时。那是环境的账,不是产品的:
 *   · "藏着 / 浮出来"这件事由 IT2 用真实 hover + computed opacity 验;
 *   · "浮出来之后真的点得到"由 IT4 里那一次真实 click 验;
 * 其余用例关心的是**点完之后状态对不对**,没必要每一下都再赌一次 hover 的时序。
 */
const tap = (i) => btns().nth(i).dispatchEvent('click')
/**
 * 把鼠标挪一下,逼 Chromium 重算 `:hover`。
 *
 * ⚠️ **切完档之后浮条会自己消失**,哪怕鼠标一直停在图片上 —— DOM 一变(图的尺寸换了、
 *    按钮的图标换了),`:hover` 不会自动重新求值,要等下一次真实的鼠标事件。第一版 IT8 就
 *    栽在这儿:截出来的四张图里有三张是"透过一条 opacity:0 的浮条拍到的图片本身"。
 *    这条对真人没影响(手一直在动),但探针里每次要拍浮条都得先 poke 一下。
 */
const poke = async () => {
  const b = await page.locator(STAGE).boundingBox()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.move(b.x + b.width / 2 + 1, b.y + b.height / 2 + 1)
  await sleep(250)
}
const pct = () => page.locator(`${TOOLS} .imgtools__pct`)
const open = async (name) => {
  await page.locator(`${EDITOR} .ftree__row`, { hasText: name }).first().click()
  await page.waitForSelector(IMG, { timeout: 15_000 })
  await until(async () => (await pct().textContent()) !== '', { label: `${name} 量到尺寸` })
  // 开图时浮条会自己露一次脸(1.6s),等它睡回去再判 hover —— 否则"藏着"那一条会假绿。
  await sleep(2000)
}

await check('IT1', '小图标打开就是 1:1,不被自动撑满', async () => {
  await open('icon.svg')
  eq((await pct().textContent()).trim(), '100%', '读数')
  const w = await page.locator(IMG).evaluate((el) => el.getBoundingClientRect().width)
  eq(Math.round(w), 24, '屏幕上的宽度(px)')
})

await check('IT2', '浮条平时藏着,鼠标进到图片区域才现', async () => {
  const opacity = () => page.locator(TOOLS).evaluate((el) => Number(getComputedStyle(el).opacity))
  ok((await opacity()) < 0.05, `没碰它时该是藏着的(实测 opacity=${await opacity()})`)
  await page.locator(STAGE).hover()
  await until(async () => (await opacity()) > 0.95, { label: '浮条浮出来' })
  ok(true, 'hover 之后浮出来了')
  await shot(page, 'imgtools-icon-hover')
})

await check('IT3', '六颗按钮都画得出来(九枚新图标不是空的)', async () => {
  eq(await btns().count(), 6, '按钮数')
  const inked = await page.locator(`${TOOLS} button svg`).evaluateAll((els) =>
    els.map((s) => s.querySelectorAll('rect, path, circle').length)
  )
  ok(
    inked.length >= 5 && inked.every((n) => n > 0),
    `每颗按钮的 svg 里都得有笔画(实测各自 ${inked.join('/')} 个图元)`
  )
})

await check('IT4', '大图打开停在「完整显示」,适配档能循环切', async () => {
  await open('big.svg')
  // ⚠️ 点浮条上的按钮**必须先 hover**:藏着的时候它是 `pointer-events: none`(不然一条看不见
  //    的条会挡住底下的图)。Playwright 的可点性检查发生在鼠标移进去**之前**,那一刻
  //    elementFromPoint 命中的还是 `.editor__imgview` —— 表现是"按钮明明可见却点不到"。
  //    真人用鼠标是连续移动的,进到图片区域那一下浮条就已经浮出来了,所以这只是探针的账。
  await page.locator(STAGE).hover()
  const fit = Number((await pct().textContent()).replace('%', ''))
  ok(fit > 0 && fit < 100, `完整显示应当是缩小的(实测 ${fit}%)`)
  const title = () => btns().nth(0).getAttribute('title')
  ok((await title()).includes('现在是「完整显示」'), `适配档 title:${await title()}`)
  // 这一下是**真实点击**(整份探针唯一的一次):验"浮出来之后真的点得到"。
  await btns().nth(0).click()
  await sleep(300)
  ok((await title()).includes('现在是「宽度占满」'), `切一下之后:${await title()}`)
  // 宽度占满 = 图的宽度正好等于可用区(允许 1px 的取整误差)
  const [iw, vw] = await page.evaluate(
    ([a, b]) => {
      const img = document.querySelector(a)
      const view = document.querySelector(b)
      const cs = getComputedStyle(view)
      return [
        img.getBoundingClientRect().width,
        view.clientWidth - Number.parseFloat(cs.paddingLeft) - Number.parseFloat(cs.paddingRight)
      ]
    },
    [IMG, VIEW]
  )
  ok(Math.abs(iw - vw) <= 1.5, `宽度占满:图宽 ${iw.toFixed(1)} vs 可用区 ${vw.toFixed(1)}`)
  await page.locator(STAGE).hover()
  await shot(page, 'imgtools-big-fitwidth')

  // 图标画的是**当前**档,不是"点下去会变成什么"(用户 2026-09-24 纠的:三态循环按钮的通例
  // 是显示当前状态)。判据故意不碰具体的 path 数据 —— 字形微调不该让探针变红 —— 只认设计
  // 意图本身:「宽度占满」那枚的内部笔画必然是横的,「高度占满」必然是竖的,「完整显示」是
  // 对角线因而接近方的。量矢量组里那几笔的包围盒宽高比即可,三档下必须各就各位。
  // ⚠️ 上一版(画下一档)在这里会错位成 1.8 / 0.71 / 1.0 —— 第一条断言立刻红,这正是要拦的。
  const inkRatio = () =>
    btns()
      .nth(0)
      .evaluate((b) => {
        // 矢量组的第一个子元素是外框 rect,三枚完全一样、没有区分度;内部笔画全是 path。
        const paths = [...b.querySelectorAll('svg .glyph--v path')]
        if (!paths.length) return null
        const bb = paths.map((p) => p.getBBox())
        const w = Math.max(...bb.map((r) => r.x + r.width)) - Math.min(...bb.map((r) => r.x))
        const h = Math.max(...bb.map((r) => r.y + r.height)) - Math.min(...bb.map((r) => r.y))
        return h > 0.001 ? w / h : null
      })
  const rWidth = await inkRatio()
  ok(rWidth != null, '量得到矢量组的笔画(默认皮下 .glyph--v 是显示的那组)')
  ok(rWidth > 1.4, `停在「宽度占满」时图标应当是横的(实测宽高比 ${rWidth?.toFixed(2)})`)
  await tap(0)
  await sleep(300)
  const rHeight = await inkRatio()
  ok(rHeight < 0.85, `停在「高度占满」时图标应当是竖的(实测宽高比 ${rHeight?.toFixed(2)})`)
  await tap(0)
  await sleep(300)
  const rWhole = await inkRatio()
  ok(
    rWhole > 0.85 && rWhole < 1.4,
    `停在「完整显示」时图标应当接近方的(实测宽高比 ${rWhole?.toFixed(2)})`
  )
  // 在某个适配档上就高亮 —— 放大之后这一位会灭,是"画面还跟不跟着面板走"的唯一指示。
  ok(
    (await btns().nth(0).getAttribute('class')).includes('is-active'),
    '停在适配档上时适配按钮该是高亮的'
  )
})

await check('IT5', '放大到溢出之后,左上角滚得到(align-items: safe center)', async () => {
  await open('icon.svg')
  await page.locator(STAGE).hover()
  // 一路点到顶(16 倍),24px 的图标变 384px —— 比面板还是小,所以先切「宽度占满」再加档
  await tap(0) // 完整显示 → 宽度占满(这一下就已经撑满宽)
  await sleep(200)
  for (let i = 0; i < 4; i++) {
    if (await btns().nth(3).isDisabled()) break
    await tap(3)
    await sleep(150)
  }
  const m = await page.evaluate(
    ([a, b]) => {
      const img = document.querySelector(a)
      const view = document.querySelector(b)
      view.scrollLeft = 0
      view.scrollTop = 0
      const i = img.getBoundingClientRect()
      const v = view.getBoundingClientRect()
      return { over: view.scrollWidth - view.clientWidth, dx: i.left - v.left, dy: i.top - v.top }
    },
    [IMG, VIEW]
  )
  ok(m.over > 0, `得先真的溢出才谈得上滚(可滚 ${m.over}px)`)
  // 不 safe 的话图会被居中、左边缘顶到容器左边之外(dx 是个负数),而那一段滚不回来。
  ok(m.dx >= -1, `滚到头时图的左边缘该在可视区里(实测 dx=${m.dx.toFixed(1)}px)`)
  ok(m.dy >= -1, `上边缘同理(实测 dy=${m.dy.toFixed(1)}px)`)
  // 手动加过档之后就不在任何适配档上了(mode='free'),高亮必须灭 —— 这一位是"画面尺寸还
  // 跟不跟着面板走"的唯一指示,常亮的话等于没有。
  ok(
    !(await btns().nth(0).getAttribute('class')).includes('is-active'),
    '手动放大之后适配按钮该灭掉'
  )
  await shot(page, 'imgtools-zoomed-topleft')
})

await check('IT6', '底色三态切得动(棋盘 → 浅 → 深)', async () => {
  await open('icon.svg')
  await page.locator(STAGE).hover()
  const cls = () => page.locator(VIEW).getAttribute('class')
  ok((await cls()).includes('editor__imgview--checker'), '默认棋盘')
  await tap(4)
  await sleep(200)
  ok((await cls()).includes('editor__imgview--light'), `点一下 → 浅底(${await cls()})`)
  await shot(page, 'imgtools-bg-light')
  await tap(4)
  await sleep(200)
  ok((await cls()).includes('editor__imgview--dark'), `再点一下 → 深底(${await cls()})`)
  await shot(page, 'imgtools-bg-dark')
})

await check('IT7', '位图那条分支:工具条在,原图尺寸报到 bar 上', async () => {
  await open('small.png')
  eq(await btns().count(), 6, '按钮数')
  const note = await page.locator(`${EDITOR} .editor__note`).first().textContent()
  ok(note.includes('103×92'), `bar 上那行小字应当带原图尺寸(实测「${note.trim()}」)`)
  eq((await pct().textContent()).trim(), '100%', '小图 1:1')
  await page.locator(STAGE).hover()
  await shot(page, 'imgtools-png')
})

// 九枚新图标单独出一张大图给人判 —— 16px 的字形在整屏截图里看不出笔画。
// dpr 由 launchApp 定(默认 1),这里靠 locator.screenshot() 只截浮条那一条,放大看得清。
await check('IT8', '把工具条本身和适配三态各出一张图', async () => {
  await open('big.svg')
  await page.locator(STAGE).hover()
  const bar = page.locator(TOOLS)
  await poke()
  await bar.screenshot({ path: 'e2e/shots/imgtools-bar-whole.png' })
  await tap(0)
  await poke()
  await bar.screenshot({ path: 'e2e/shots/imgtools-bar-width.png' })
  await tap(0)
  await poke()
  await bar.screenshot({ path: 'e2e/shots/imgtools-bar-height.png' })
  await tap(5)
  await poke()
  await bar.screenshot({ path: 'e2e/shots/imgtools-bar-pixelated.png' })
  // 最后一张给的是**对照**:手动加一档,适配那颗的高亮灭掉。高亮差多少肉眼分得清,
  // 只有这张图能回答(倒影皮的 accent 和 text 是同一支蓝,见 styles.css 的 ⚠️)。
  await tap(3)
  await poke()
  await bar.screenshot({ path: 'e2e/shots/imgtools-bar-free.png' })
  ok(true, '五张图已出')
})

await M.app.close()
report()
