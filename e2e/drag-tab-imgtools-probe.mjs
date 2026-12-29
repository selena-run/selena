// 复现用户报的 bug:图标文件从文件树拖到「预览」标签条上(openFileAsTab,不是打开进「代码」
// 的编辑器),摊开成一个独立的「文件预览」标签(FilePreviewPane)之后,浮动工具条上「适配」
// 那颗按钮点了没反应;而同一张图直接在「代码」里点开(EditorPane 自己的 ImageView 挂点,
// image-tools-probe.mjs 的 IT4 已经验过是好的)时能正常切档。
//
// 两条路共用同一个 <ImageView>(editor/image-view.tsx),纯函数层已经在 image-fit.ts 的单测
// 里钉死,所以问题倘若存在,大概率是 FilePreviewPane 这条挂点特有的东西(宿主布局 / 挂载
// 时序 / drop 触发的状态更新节奏)—— 只有真的拖一次、真的点一下才看得出来。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/drag-tab-imgtools-probe.mjs

import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { api, check, eq, group, launchApp, ok, report, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('拖到预览标签条上的图片工具条')

const dir = mkdtempSync(join(tmpdir(), 'selena-e2e-dragimg-'))
mkdirSync(dir, { recursive: true })
// 大图 + **竖长**比例:打开停在「完整显示」时是高度撑到顶(受高吃紧),而「宽度占满」会把
// 宽度撑满、把高度顶穿容器 —— 两档在这个长宽比下算出来的宽度**必须不同**,才是一个立得住的
// "点了有没有反应"判据(方图 2000×1200 会撞见 whole 和 width 数值算出来一样,那样就算按钮没
// 反应,宽度前后也照样一样,是个假阴性)。
writeFileSync(
  join(dir, 'professional.svg'),
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="2400" viewBox="0 0 800 2400">' +
    '<rect width="800" height="2400" fill="#2d6cdf"/><circle cx="400" cy="1200" r="300" fill="#ffd166"/></svg>\n'
)

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: 'pI', name: '拖拽图片', kind: 'opened', dir }],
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

// ── 把文件行拖到「预览」标签条上(和用户手上真实的拖法一样:从文件树拖出来,松手在标签
//    条上)。走真实 HTML5 DragEvent,payload 用应用自己的内部 MIME(file-drag.ts)。
await page.evaluate((relPath) => {
  const row = document.querySelector(`.ftree__row[data-rel="${relPath}"]`)
  if (!row) throw new Error('文件树里找不到这一行:' + relPath)
  const bar = document.querySelector('.pane--preview .tabbar')
  if (!bar) throw new Error('找不到预览标签条')
  const dt = new DataTransfer()
  row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
  const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })
  bar.dispatchEvent(over)
  if (!over.defaultPrevented) throw new Error('dragover 没有 preventDefault —— hasInternalFileDrag 没认出这次拖拽')
  bar.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
  row.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
}, 'professional.svg')
await sleep(300)

const PANE = '.pane--preview .editor:not([data-project])'
const STAGE = `${PANE} .editor__imgstage`
const VIEW = `${PANE} .editor__imgview`
const TOOLS = `${PANE} .imgtools`
const IMG = `${PANE} .imgview__img`
const btns = () => page.locator(`${TOOLS} button`)
const pct = () => page.locator(`${TOOLS} .imgtools__pct`)

await check('DT1', '拖到标签条上确实摊开了一个文件预览标签,图也画出来了', async () => {
  await page.waitForSelector(IMG, { timeout: 15_000 })
  eq(await page.locator(`.pane--preview .tabbar .tab`, { hasText: 'professional.svg' }).count(), 1, '标签条上多了这一个')
  await page.locator(STAGE).hover()
  await sleep(300)
  eq(await btns().count(), 6, '浮动工具条六颗按钮都在')
})

await check('DT2', '「适配」按钮点了之后 title / 图的实际宽度都要变', async () => {
  await page.locator(STAGE).hover()
  await sleep(300)
  const fitPct = Number((await pct().textContent()).replace('%', ''))
  ok(fitPct > 0 && fitPct < 100, `大图打开应停在「完整显示」(实测 ${fitPct}%)`)
  const titleBefore = await btns().nth(0).getAttribute('title')
  ok(titleBefore.includes('现在是「完整显示」'), `点之前:${titleBefore}`)
  const wBefore = await page.locator(IMG).evaluate((el) => el.getBoundingClientRect().width)

  await btns().nth(0).click()
  await sleep(300)

  const titleAfter = await btns().nth(0).getAttribute('title')
  const wAfter = await page.locator(IMG).evaluate((el) => el.getBoundingClientRect().width)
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
  ok(
    titleAfter.includes('现在是「宽度占满」'),
    `⚠️ 点之后 title 没变(还是「${titleAfter}」,点之前是「${titleBefore}」)—— 按钮没反应`
  )
  ok(
    Math.abs(wBefore - wAfter) > 1,
    `⚠️ 图的实际宽度点前点后一样(${wBefore.toFixed(1)}px → ${wAfter.toFixed(1)}px)—— 画面没变`
  )
  ok(Math.abs(iw - vw) <= 1.5, `切到「宽度占满」应等于可用区宽度:图 ${iw.toFixed(1)} vs 可用区 ${vw.toFixed(1)}`)
})

await M.app.close()
report()
