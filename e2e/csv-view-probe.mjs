// ─────────────────────────────────────────────────────────────────────────────
// csv 表格视图(editor/csv-view.tsx)—— 真机探针,四套皮各跑一遍
// ─────────────────────────────────────────────────────────────────────────────
//
// jsdom 那两份测试(csv-table.test.ts / csv-view.test.tsx)验不到的,全是**布局**:
//
//   · 行高:窗口算术按 序号 × 行高 摆位置,行高是从探针行量的。探针和真实行要是量出两个数
//     (某套皮给真实行加了 padding、探针没吃到),表现是越往下滚越错位 —— jsdom 里行高恒 0。
//   · 表头和每一行读的是同一个 `--csv-cols`,列应该上下对齐。`ch` 跟着字体走,点阵皮下是另一个数。
//   · 两个 sticky:竖着滚表头钉在顶上,横着滚行号钉在左边。
//   · 倒影皮的 `--bw` 是 0:表头那条线在那套皮下没了,表头得靠底色和正文分开 —— 采真实颜色。
//
// 用法:node e2e/build-if-stale.mjs && node e2e/csv-view-probe.mjs
//       截图落在 .selena-out/csv-<皮>.png

import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { api, check, eq, launchApp, ok, report, sleep, until, clickPanelToggle } from './harness.mjs'
import { defaultSeed, repoSkins } from './seeds.mjs'

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', '.selena-out')
mkdirSync(OUT, { recursive: true })

const dir = mkdtempSync(join(tmpdir(), 'selena-csv-'))
const N = 5000
// 靶子:中文表头、带逗号和换行的引号字段、一列数字、一列很长的说明(要被夹到上限)、
// 再垫 8 列让整张表比面板宽 —— 不宽就测不到横向 sticky。
const lines = ['编号,姓名,城市,金额,说明,' + Array.from({ length: 8 }, (_, i) => `扩展列${i + 1}`).join(',')]
for (let i = 0; i < N; i++) {
  lines.push(
    [
      i + 1,
      `用户${(i * 7919) % 1000}`,
      i % 3 === 0 ? '"北京, 朝阳"' : '上海',
      ((i * 37.13) % 9999).toFixed(2),
      i === 1 ? '"第一行\n第二行"' : `这是一段比较长的说明文字，用来测列宽上限 ${i}`,
      ...Array.from({ length: 8 }, (_, k) => `v${i}-${k}`)
    ].join(',')
  )
}
writeFileSync(join(dir, 'data.csv'), lines.join('\n'))

const EDITOR = '.editor[data-project="pC"]'
const VIEW = `${EDITOR} .csvview`

async function runSkin(skinId) {
  const M = await launchApp({
    seed: {
      ...defaultSeed(),
      'projects.json': { projects: [{ id: 'pC', name: 'csv', kind: 'opened', dir }], currentProjectId: 'pC' },
      'selena-state.json': { version: 1, tabs: [], activeTabId: null, skinId, allowLocationWeather: false }
    }
  })
  const page = M.page
  try {
    await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pC'])))
    await page.reload()
    await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
    await sleep(800)
    await clickPanelToggle(page, '展开预览')
    await page.locator('.tab--code').first().click()
    await page.waitForSelector(EDITOR, { timeout: 20_000 })
    await page.locator(`${EDITOR} .ftree__row`, { hasText: 'data.csv' }).first().click()
    await page.waitForSelector(VIEW, { timeout: 15_000 })
    await until(async () => (await page.locator(`${VIEW} .csvview__row:not(.csvview__head):not(.csvview__probe)`).count()) > 5, {
      label: '表格挂出数据行'
    })
    await sleep(400)

    const geo = () =>
      api(page, () => {
        const v = document.querySelector('.editor[data-project="pC"] .csvview')
        const box = v.querySelector('.csvview__scroll')
        const head = v.querySelector('.csvview__head')
        const rows = [...v.querySelectorAll('.csvview__grid > .csvview__row:not(.csvview__head)')]
        const probe = v.querySelector('.csvview__probe')
        const rect = (el) => el.getBoundingClientRect()
        const lefts = (row) => [...row.children].map((c) => Math.round(rect(c).left))
        const bg = (el) => getComputedStyle(el).backgroundColor
        return {
          rowCount: rows.length,
          probeH: rect(probe).height,
          rowHs: rows.slice(0, 5).map((r) => rect(r).height),
          headLefts: lefts(head),
          rowLefts: lefts(rows[0]),
          boxTop: rect(box).top,
          boxLeft: rect(box).left,
          headTop: rect(head).top,
          numLeft: rect(rows[0].firstElementChild).left,
          scrollW: box.scrollWidth,
          clientW: box.clientWidth,
          headBg: bg(head),
          editorBg: bg(v.closest('.editor')),
          headBorder: getComputedStyle(head).borderBottomWidth,
          firstNums: rows.slice(0, 3).map((r) => r.firstElementChild.textContent),
          // 行号 = 原文件里的行号;窗口里第一行的 top 相对于表头底边应该正好是 (行号-1-窗口起点)×行高
          rowTops: rows.slice(0, 3).map((r) => rect(r).top),
          headBottom: rect(head).bottom,
          scrollTop: box.scrollTop
        }
      })

    const tag = `[${skinId}]`
    const g0 = await geo()

    await check(`CSV-1${tag}`, '只挂一窗;探针行高 = 真实行高', async () => {
      ok(g0.rowCount < 80, `DOM 里只有 ${g0.rowCount} 行(总共 ${N})`)
      for (const h of g0.rowHs) ok(Math.abs(h - g0.probeH) < 0.5, `行高 ${h} 和探针 ${g0.probeH} 一致`)
    })

    await check(`CSV-2${tag}`, '表头和数据行的列左边缘逐列对齐', async () => {
      eq(g0.headLefts.length, g0.rowLefts.length, '列数一样')
      g0.headLefts.forEach((x, i) => ok(Math.abs(x - g0.rowLefts[i]) <= 1, `第 ${i} 列:表头 ${x} / 行 ${g0.rowLefts[i]}`))
    })

    await check(`CSV-3${tag}`, '表头和正文分得开(不靠 --bw 那条线也行)', async () => {
      ok(g0.headBg !== g0.editorBg || g0.headBorder !== '0px', `表头底 ${g0.headBg} / 面板底 ${g0.editorBg} / 底线 ${g0.headBorder}`)
    })

    await page.screenshot({ path: join(OUT, `csv-${skinId}.png`) })

    await check(`CSV-4${tag}`, '竖着滚 3000 行:表头钉在顶上,窗口跟着走,行位置和行号对得上', async () => {
      await api(page, () => {
        const box = document.querySelector('.editor[data-project="pC"] .csvview__scroll')
        box.scrollTop = 3000 * 30
      })
      await sleep(300)
      const g = await geo()
      ok(Math.abs(g.headTop - g.boxTop) <= 1, `表头 top ${g.headTop} ≈ 滚动盒 top ${g.boxTop}`)
      const nums = g.firstNums.map(Number)
      ok(nums[0] > 2900, `窗口挪到了第 ${nums[0]} 行附近`)
      // 位置算术:行号 k 的行,它在内容里的 top = 表头高 + (k-1)×行高;减去 scrollTop 就是视口里的位置。
      const rowH = g.probeH
      const headH = g.headBottom - g.headTop
      for (let i = 0; i < nums.length; i++) {
        const want = g.boxTop + headH + (nums[i] - 1) * rowH - g.scrollTop
        ok(Math.abs(g.rowTops[i] - want) <= 1, `第 ${nums[i]} 行 top ${g.rowTops[i].toFixed(1)} ≈ 算出来的 ${want.toFixed(1)}`)
      }
    })

    await check(`CSV-5${tag}`, '横着滚到底:行号那一格钉在左边', async () => {
      ok(g0.scrollW > g0.clientW, `表比面板宽(${g0.scrollW} > ${g0.clientW}),横向滚动才有得测`)
      await api(page, () => {
        const box = document.querySelector('.editor[data-project="pC"] .csvview__scroll')
        box.scrollLeft = box.scrollWidth
      })
      await sleep(300)
      const g = await geo()
      ok(Math.abs(g.numLeft - g.boxLeft) <= 1, `行号 left ${g.numLeft} ≈ 滚动盒 left ${g.boxLeft}`)
      await page.screenshot({ path: join(OUT, `csv-${skinId}-scrolled.png`) })
    })

    await check(`CSV-6${tag}`, '点「金额」两下 = 降序,第一行是最大值,滚动位置不用管', async () => {
      await api(page, () => {
        const box = document.querySelector('.editor[data-project="pC"] .csvview__scroll')
        box.scrollTop = 0
        box.scrollLeft = 0
      })
      await sleep(200)
      const sortBtn = page.locator(`${VIEW} .csvview__sort`, { hasText: '金额' })
      await sortBtn.click()
      await sortBtn.click()
      await sleep(300)
      const top = await api(page, () =>
        [...document.querySelectorAll('.editor[data-project="pC"] .csvview__grid > .csvview__row:not(.csvview__head)')]
          .slice(0, 3)
          .map((r) => Number(r.children[4].textContent))
      )
      ok(top[0] >= top[1] && top[1] >= top[2], `前三行金额降序:${top.join(' / ')}`)
      ok(top[0] > 9990, `第一行是最大的那批(${top[0]})`)
      const aria = await api(page, () =>
        document.querySelectorAll('.editor[data-project="pC"] .csvview__head [role="columnheader"]')[4].getAttribute('aria-sort')
      )
      eq(aria, 'descending', 'aria-sort')
      await page.screenshot({ path: join(OUT, `csv-${skinId}-sorted.png`) })
    })
  } finally {
    await M.app.close()
  }
}

for (const skin of repoSkins()) await runSkin(skin)
report()
