// ─────────────────────────────────────────────────────────────────────────────
// md 预览里双击一块就地改(「预览页可编辑」阶段 1)—— 真机探针
// ─────────────────────────────────────────────────────────────────────────────
//
// 单测(md-block-edit.test.tsx)跑在 jsdom 里,那儿**没有布局** —— 所以这个功能里最容易坏的
// 几件事在那边一条都验不到,而且坏起来全是静默的:
//
//   · 编辑框到底盖没盖在那一块上。几何算错(clientLeft / scrollTop / scale 三者任一)的表现
//     是"框飘到别处去",而 jsdom 里所有 rect 都是 0,断言恒真;
//   · **缩放之后**还对不对得齐。框自己套了一层同样的 scale,量的是未缩放尺寸 —— 这套换算
//     只有真渲染能证伪;
//   · 双击一张 mermaid 图能不能改它的源码。图是渲染后由后处理换上去的(`pre` → `div.md-mermaid`),
//     而块对齐要在**换完之后**还对得上(md-blocks.ts 里 code 那支放宽到 DIV 就是为了这个);
//   · 改完到底有没有落盘,开着框直接去点别的文件时也一样。
//
// 用法:node e2e/build-if-stale.mjs && node e2e/md-block-edit-probe.mjs

import { mkdtempSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { api, check, eq, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const dir = mkdtempSync(join(tmpdir(), 'selena-mdblock-'))
const DOC = join(dir, 'doc.md')

const MD = [
  '# 块编辑探针靶子',
  '',
  '第一段,双击我应该能改。',
  '',
  '```mermaid',
  'flowchart LR',
  '  A --> B',
  '```',
  '',
  '| 列一 | 列二 |',
  '| --- | --- |',
  '| 1 | 2 |',
  '',
  '收尾一段。',
  ''
].join('\n')
writeFileSync(DOC, MD)
writeFileSync(join(dir, 'other.txt'), '另一份\n')

const disk = () => readFileSync(DOC, 'utf8')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': {
      projects: [{ id: 'pB', name: '块编辑', kind: 'opened', dir }],
      currentProjectId: 'pB'
    },
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pB'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)
await clickPanelToggle(page, '展开预览')
await page.locator('.tab--code').first().click()
await page.waitForSelector('.editor[data-project="pB"]', { timeout: 20_000 })

const EDITOR = '.editor[data-project="pB"]'
const VIEW = `${EDITOR} .editor__mdview`
const BOX = `${EDITOR} .mdview-edit`
const INPUT = `${BOX} .mdview-edit__input`

await page.locator(`${EDITOR} .ftree__row`, { hasText: 'doc.md' }).first().click()
await page.waitForSelector(VIEW, { timeout: 15_000 })
// 图是异步后处理换上去的(dynamic import + mermaid 渲染),等它换完再动手 ——
// 这正是块对齐必须在"换完之后"还成立的那个时刻。
await until(async () => (await page.locator(`${VIEW} .md-mermaid svg`).count()) === 1, {
  label: 'mermaid 图渲出来',
  timeout: 30_000
})

/** 编辑框相对**被编辑那一块**的偏差。几何对不对,全看这三个数。 */
const offsetFrom = (sel) =>
  api(
    page,
    (s) => {
      const box = document.querySelector('.editor .mdview-edit')
      const el = document.querySelector(s)
      if (!box || !el) return null
      const a = box.getBoundingClientRect()
      const b = el.getBoundingClientRect()
      return { dx: a.left - b.left, dy: a.top - b.top, dw: a.width - b.width }
    },
    sel
  )

const dblclick = (sel) => page.locator(sel).first().dblclick()
const value = () => api(page, () => document.querySelector('.editor .mdview-edit__input')?.value ?? null)

await check('MDB-1', '双击段落 ⇒ 框正好盖在那一块上(±1px),里面是原始 markdown', async () => {
  await dblclick(`${VIEW} p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '第一段,双击我应该能改。', '框里的内容')
  const d = await offsetFrom('.editor .editor__mdview p')
  ok(Math.abs(d.dx) <= 1, `左缘对齐(dx=${d.dx})`)
  ok(Math.abs(d.dy) <= 1, `上缘对齐(dy=${d.dy})`)
  ok(Math.abs(d.dw) <= 1, `宽度一致(dw=${d.dw})`)
})

await check('MDB-2', 'Esc ⇒ 框收掉,磁盘一个字节没动', async () => {
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator(BOX).count()) === 0, { label: '框收起' })
  eq(disk(), MD, '文件原封不动')
})

await check('MDB-3', '改完 Ctrl+↩ ⇒ 只有那一块变,其余逐字节不变', async () => {
  await dblclick(`${VIEW} p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await page.locator(INPUT).press('ControlOrMeta+a')
  await page.locator(INPUT).type('第一段被**改写**了。')
  await page.keyboard.press('Control+Enter')
  await until(async () => disk() !== MD, { label: '落盘', timeout: 8_000 })
  eq(disk(), MD.replace('第一段,双击我应该能改。', '第一段被**改写**了。'), '整份文件')
  // 改回去,后面几条按原文量
  await dblclick(`${VIEW} p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await page.locator(INPUT).press('ControlOrMeta+a')
  await page.locator(INPUT).type('第一段,双击我应该能改。')
  await page.keyboard.press('Control+Enter')
  await until(async () => disk() === MD, { label: '改回原文', timeout: 8_000 })
})

await check('MDB-4', '双击 mermaid 图 ⇒ 框里是它的源码(后处理把 pre 换成 div 之后仍然对得上)', async () => {
  await dblclick(`${VIEW} .md-mermaid`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '```mermaid\nflowchart LR\n  A --> B\n```', '框里是图的源码')
  // 开框**不该**把图弄没:正文那一层的 innerHTML 是稳定引用(ui-shared 的 `inner`),
  // setState 不再整片重写。第一版栽在这儿 —— 图被抹回 <pre> 又异步重画,几何量了个空。
  eq(await page.locator(`${VIEW} .md-mermaid svg`).count(), 1, '图还在(没被重画抹掉)')
  const d = await offsetFrom('.editor .editor__mdview .md-mermaid')
  ok(Math.abs(d.dx) <= 1 && Math.abs(d.dy) <= 1, `框盖在图上(dx=${d.dx} dy=${d.dy})`)
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator(BOX).count()) === 0, { label: '框收起' })
})

// ⚠️ 这一条 2026-09-24 **换过判据**。阶段 1 时它验的是"双击表格 ⇒ 拿到整块表格的原文",
//    阶段 2 给表格多切了一层(双击一格只改那一格,见 md-blocks.ts 的 tableCells),于是双击
//    落在 `<td>` 上拿到的就是那一格 —— 旧判据不是坏了,是**被取代了**。整块那条路仍然在
//    (自检没过的表格会退回去),钉它的是 md-block-ops-probe.mjs 的 MBO-5 一族。
await check('MDB-5', '双击表格 ⇒ 落在哪一格就拿哪一格(阶段 2 起)', async () => {
  await dblclick(`${VIEW} table`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  eq(await value(), '2', '框里是那一格')
  await page.keyboard.press('Escape')
  await until(async () => (await page.locator(BOX).count()) === 0, { label: '框收起' })
})

await check('MDB-6', '捏合放大之后,框还盖得准(scale 那套换算唯一的真验证)', async () => {
  // Chromium 把触控板捏合翻译成带 ctrlKey 的 wheel(见 editor/preview-zoom.tsx 文件头)。
  await api(page, () => {
    document
      .querySelector('.editor .editor__mdzoom')
      ?.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, ctrlKey: true, bubbles: true, cancelable: true }))
  })
  await until(
    async () => {
      const s = await api(page, () => {
        const z = document.querySelector('.editor .mdview-zoom')
        return z ? getComputedStyle(z).transform : 'none'
      })
      return s !== 'none' && !s.includes('matrix(1, 0, 0, 1')
    },
    { label: '真的放大了' }
  )
  await dblclick(`${VIEW} p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  const d = await offsetFrom('.editor .editor__mdview p')
  // 放大后允许的误差比 1:1 时略松 —— 缩放本身会带来亚像素。
  ok(Math.abs(d.dx) <= 2, `左缘对齐(dx=${d.dx})`)
  ok(Math.abs(d.dy) <= 2, `上缘对齐(dy=${d.dy})`)
  ok(Math.abs(d.dw) <= 2, `宽度一致(dw=${d.dw})`)
  await page.keyboard.press('Escape')
})

await check('MDB-7', '框开着、改了没存,直接在文件树里点另一个文件 ⇒ 改的那块落了盘', async () => {
  await dblclick(`${VIEW} p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await page.locator(INPUT).press('ControlOrMeta+a')
  await page.locator(INPUT).type('切走之前改的。')
  await page.locator(`${EDITOR} .ftree__row`, { hasText: 'other.txt' }).first().click()
  await page.waitForSelector(`${EDITOR} .editor__monaco`, { timeout: 15_000 })
  await until(async () => disk() !== MD, { label: '落盘', timeout: 8_000 })
  eq(disk(), MD.replace('第一段,双击我应该能改。', '切走之前改的。'), '整份文件')
  eq(readFileSync(join(dir, 'other.txt'), 'utf8'), '另一份\n', '点开的那份一个字没动')
})

await check('MDB-8', '框开着时盘上那份在别处改了 ⇒ 收框写进原来那一块,别处的改动也在', async () => {
  writeFileSync(DOC, MD)
  await page.locator(`${EDITOR} .ftree__row`, { hasText: 'doc.md' }).first().click()
  await page.waitForSelector(`${VIEW} p`, { timeout: 15_000 })
  await dblclick(`${VIEW} p`)
  await page.waitForSelector(INPUT, { timeout: 5_000 })
  await page.locator(INPUT).press('ControlOrMeta+a')
  await page.locator(INPUT).type('框里改的。')
  const elsewhere = '# 别处加的一节\n\n' + MD
  writeFileSync(DOC, elsewhere)
  await until(async () => (await page.locator(VIEW).textContent())?.includes('别处加的一节'), { label: '正文换成盘上的新内容', timeout: 8_000 })
  await page.locator(INPUT).press('Control+Enter')
  await until(async () => disk() !== elsewhere, { label: '落盘', timeout: 8_000 })
  eq(disk(), elsewhere.replace('第一段,双击我应该能改。', '框里改的。'), '整份文件')
})

report()
await M.app.close()
