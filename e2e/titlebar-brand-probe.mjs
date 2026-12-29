// 顶栏收紧后的三条几何验收 —— 都是**只有真渲染才量得到**的。
//
//   ① 条高:徽章收紧后整条应该是 47px(徽章 38 + padding 4+4 + 1px 下边框)。
//      这个数和 `src/main/index.ts` 的 `trafficLightPosition.y` 强耦合 —— 红黄绿灯画在窗口
//      坐标里、不参与 DOM 布局,CSS 一个字都管不到它,所以这里量到的高度就是那边该对齐的基准。
//   ② 藤线那条 1px 金线**没有被收紧弄糊**。
//      ⚠️ 这条断言的判据换过一次,原因值得记下来:我一开始按"1 CSS px 的线应该正好吃满 dpr 个
//         设备行"来断言,结果**新旧几何都过不了**(dpr 2 下都是 3 行)。逐像素扫过之后发现两件事:
//           · `non-scaling-stroke` 的 1px 线本来就带抗锯齿,dpr 2 下摊在 3 行是常态;
//           · 给 top 一个半像素值**根本不起作用** —— top 从 10.8 扫到 12.6 渲染完全一致,
//             Chromium 把这个绝对定位 SVG 盒子吸附到了整设备像素上。
//         所以判据改成**棘轮**:按峰值归一化的总着墨行数不许比现状差。基线:原 150/top 14 是
//         2.74 行,新 120/top 12 是 2.50 行 —— 收紧之后更锐,不是更糊。
//      ⚠️ 必须在**真 DPR** 下量(dpr: 2)—— 浏览器缩放会骗人(坐标空间对不上)。
//   ③ 右簇那条分组竖线真的画出来了,且四颗面板键的组内间距明显小于组间间距。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/titlebar-brand-probe.mjs

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { check, eq, group, launchApp, ok, report, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const SHOTS = join(process.cwd(), 'e2e', 'shots')
const { app, page } = await launchApp({ seed: defaultSeed(), dpr: 2 })
await sleep(400)

group('顶栏 · 收紧后的几何')

const geom = await page.evaluate(() => {
  const q = (s) => document.querySelector(s)
  const r = (s) => {
    const el = q(s)
    return el ? el.getBoundingClientRect() : null
  }
  return {
    dpr: window.devicePixelRatio,
    bar: r('.titlebar'),
    brand: r('.brand'),
    lockup: r('.brand__lockup'),
    mark: r('.brand__mark'),
    vine: r('.brand__vine'),
    sub: r('.brand__sub'),
    subFont: q('.brand__sub') ? getComputedStyle(q('.brand__sub')).fontSize : null,
    subText: q('.brand__sub')?.textContent ?? null,
    grp: r('.titlebar__grp'),
    // 2026-11-04 起「三颗预设 + 四颗面板开关」合成了一颗布局按钮(App.tsx 的 LayoutPicker),
    // `.titlebar__grp` 那层和分组竖线一并撤了。2026-11-05 布局挪到通知铃铛左边(用户指定),
    // 2026-11-11 布局和铃铛之间插进了「待办」键(.titlebar__tasks,697bd069)——
    // 量右簇末尾那一串图标键:布局 / 待办 / 通知 / 秘书 / 齿轮。
    // ⚠️ 量的是**左缘 + 实际宽度**,不只记 x(按钮宽别写死,理由见 git 历史里这段的前身)。
    // ⚠️ 待办键的 aria-label 随「有没有没对上的时间」变,按类名抓,别按 label。
    tailBtns: ['.titlebar .layoutpick__btn', '.titlebar__tasks', '.titlebar__icon-btn[aria-label="通知"]', '.titlebar__butler-btn', '.titlebar__icon-btn[aria-label="设置"]'].map((s) => {
      const box = q(s)?.getBoundingClientRect()
      return box ? { s, x: box.x, w: box.width } : { s, x: NaN, w: NaN }
    }),
    // 面板开关不许再以任何形式散落在标题栏上(浮层没开时)。
    strayToggles: document.querySelectorAll('.titlebar [role="menuitemcheckbox"], .layoutpick__expanded').length
  }
})

await check('TB1', `条高 = 47px(实测 ${geom.bar?.height}）`, () => {
  ok(geom.bar, '.titlebar 没找到')
  // 允许 ±0.5:边框/子像素。真差了一整像素就说明徽章那一组数没对齐,而那会连带红黄绿灯偏位。
  ok(
    Math.abs(geom.bar.height - 47) <= 0.5,
    `条高 ${geom.bar.height} —— 若这个数变了,src/main/index.ts 的 trafficLightPosition.y 必须同步改`
  )
})

await check('TB2', '徽章 120×38、磁贴 32×32', () => {
  ok(geom.lockup, '.brand__lockup 没找到')
  ok(Math.abs(geom.lockup.width - 120) <= 0.5, `lockup 宽 ${geom.lockup.width}`)
  ok(Math.abs(geom.lockup.height - 38) <= 0.5, `lockup 高 ${geom.lockup.height}`)
  ok(Math.abs(geom.mark.width - 32) <= 0.5, `磁贴 ${geom.mark.width}×${geom.mark.height}`)
})

await check('TB3', '副标保留、字号 10px(下限,再小开始糊)', () => {
  ok(geom.subText && geom.subText.trim().length > 0, '副标不见了 —— 它是用户明确要求保留的')
  ok(geom.subFont === '10px', `副标字号是 ${geom.subFont}`)
  // 底缘和 lockup 底缘齐平:top 28 + 字号 10 = 38
  ok(Math.abs(geom.sub.bottom - geom.lockup.bottom) <= 1.5, `副标底缘 ${geom.sub.bottom} vs lockup ${geom.lockup.bottom}`)
})

// ── ② 金线的物理像素落点 ────────────────────────────────────────────────────
await check('TB4', `藤线那条金线没被收紧弄糊(dpr ${geom.dpr},棘轮 ≤2.6 设备行)`, async () => {
  const v = geom.vine
  ok(v && v.width > 0, '.brand__vine 没找到')
  // 主干在 viewBox y=18,viewBox 是 `0 0 200 34` ⇒ 相对偏移 = 18 × (宽/200)
  const lineY = v.y + 18 * (v.width / 200)
  // 沿一条竖线往下扫,找金线那几行,看它的墨是否集中在**整数个**设备行里。
  const col = await app.evaluate(
    async ({ BrowserWindow }, { x, y }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents
      const img = await wc.capturePage({ x: Math.round(x), y: Math.round(y) - 4, width: 2, height: 10 })
      const size = img.getSize()
      const bmp = img.getBitmap() // BGRA
      const rows = []
      for (let ry = 0; ry < size.height; ry++) {
        const k = (ry * size.width + 0) * 4
        rows.push([bmp[k + 2], bmp[k + 1], bmp[k]])
      }
      return { rows, scaleY: size.height / 10 }
    },
    // 取主干水平线中段的一个 x(避开左梢的圆头与右边的花饰)
    { x: v.x + v.width * 0.62, y: lineY }
  )
  // 金线是 --brand-gold(#a9791f 浅 / #e8c274 暗)压在 --panel 上 ⇒ R 明显大于 B。
  // 用 `R − B` 当墨量,按这一列的**峰值**归一化 —— 这样不依赖具体的底色和主题。
  const ink = col.rows.map(([r, , b]) => Math.max(0, r - b)).map((v) => (v > 12 ? v : 0))
  const peak = Math.max(...ink)
  const rows = ink.filter((v) => v > 0).length
  const spread = peak > 0 ? ink.reduce((a, b) => a + b, 0) / peak : 0
  console.log(
    `      \x1b[2m线心 CSS y≈${lineY.toFixed(2)} · 着墨 ${rows} 行 · 归一化总墨 ${spread.toFixed(2)} 设备行` +
      `(峰值 ${peak};现状基线 2.50,收紧前是 2.74)\x1b[0m`
  )
  ok(peak > 0, '一行金都没扫到 —— x 取错了(要避开左梢圆头与右侧花饰)或颜色判据变了')
  // 棘轮:降了就把这个数改小。往上调必须在这一行写清理由。
  ok(spread <= 2.6, `归一化总墨 ${spread.toFixed(2)} > 2.6 ⇒ 线比现状更糊了`)
})

// ── ③ 右簇分组 ──────────────────────────────────────────────────────────────
await check('TB5', '四块面板在标题栏上只占一颗 30px 的布局按钮,排在待办左边,和待办/铃铛/助理/齿轮同一节奏', () => {
  // 四颗开关"一个不删"(用户 2026-08-17)现在由 layout-preset-probe 的 P5 在浮层里钉着;
  // 这里只钉标题栏这一侧:没有分组层、没有散落的开关、布局按钮就是一颗普通图标键。
  ok(!geom.grp, '.titlebar__grp 又出现了 —— 2026-11-04 已撤掉')
  eq(geom.strayToggles, 0, '标题栏上(浮层外)散落的面板开关 / 摊开的预设')
  const [layout] = geom.tailBtns
  ok(geom.tailBtns.every((b) => Number.isFinite(b.x)), `右簇有按钮没找到:${geom.tailBtns.filter((b) => !Number.isFinite(b.x)).map((b) => b.s).join(', ')}`)
  ok(Math.abs(layout.w - 30) <= 0.5, `布局按钮宽 ${layout.w}(应与 .titlebar__icon-btn 同为 30)`)
  // 顺序:布局 → 待办 → 通知 → 秘书 → 齿轮,左缘严格递增(布局在铃铛左边是用户 2026-11-05 指定的;待办 11-11 插在两者之间)。
  ok(
    geom.tailBtns.every((b, i) => i === 0 || b.x > geom.tailBtns[i - 1].x),
    `顺序不对:${geom.tailBtns.map((b) => `${b.s}@${b.x.toFixed(0)}`).join(' , ')}`
  )
  // 相邻**净**间距(下一颗左缘 − 上一颗右缘):都吃 −6px(图标键之间是 `.titlebar__icon-btn +
  // .titlebar__icon-btn`,布局→待办是 `.layoutpick + .titlebar__icon-btn`),应 ≈4。
  const inner = geom.tailBtns.slice(1).map((b, i) => b.x - (geom.tailBtns[i].x + geom.tailBtns[i].w))
  console.log(`      \x1b[2m布局→待办→通知→助理→齿轮 净间距:${inner.map((n) => n.toFixed(1)).join(' / ')}\x1b[0m`)
  ok(inner.every((n) => Math.abs(n - 4) <= 1), `净间距 ${inner.map((n) => n.toFixed(1)).join('/')} —— 应 ≈4`)
})

// ── 存图(亮/暗各一张,人眼验收用) ─────────────────────────────────────────
mkdirSync(SHOTS, { recursive: true })
for (const theme of ['light', 'dark']) {
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t)
    // ⚠️ 截图时把毛玻璃这一档关掉(data-platform 改成 linux)。后台起的窗口**背后没有桌面**,
    //    vibrancy 只好退化成一块中性灰,于是暗色那张看起来整体发灰、副标几乎看不见 ——
    //    那是抓图的假象,不是真实观感(真机上这条压在 --panel #1f2126 上)。
    //    关掉毛玻璃拿到的是不透明底色那一档,而那本来就是设置里可选的一种真实形态。
    document.documentElement.setAttribute('data-platform', 'linux')
  }, theme)
  await sleep(200)
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage({ x: 0, y: 0, width: 1200, height: 56 })
    return img.resize({ width: 2400, quality: 'best' }).toPNG().toString('base64')
  })
  writeFileSync(join(SHOTS, `titlebar-${theme}.png`), Buffer.from(png, 'base64'))
}
console.log(`\n放大图:${SHOTS}/titlebar-{light,dark}.png`)

await app.close()
process.exit(report() ? 0 : 1)
