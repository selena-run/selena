// ⚠️ 2026-11-04 起已失效:四颗面板开关从标题栏挪进了「布局」浮层(App.tsx 的 LayoutPicker),
//    这支脚本按 `.titlebar__icon-btn[aria-pressed]` 找它们,现在一颗都找不到。它是 2026-07 那次
//    图标重绘的一次性对照器,结论已落进 offline.mjs 的 1b/1c,留作历史,不再维护。
// 标题栏图标的**视觉对照器**(不是验收脚本)—— 用户对着 VSCode 的截图说"vscode 的图标是黑色、
// 比较清晰,我们的显得浅",要"参考 vscode 重绘"。这脚本把"浅 + 糊"拆成两个可分别看见的因子:
//
//   ① 颜色:图标此前用 --muted(#6b7280,那是给次要**文字**定的一档)
//   ② 几何:lucide 的 24 网格缩到 16px = ×0.667,线宽 2 → 1.33 CSS px、坐标全成分数,
//      于是一条线摊在 2.67 个物理像素上,两侧都是半透明过渡 —— 这才是"糊"和"看着更浅"的主因
//
// 四格分别是 现状 / 只换色 / 只换几何 / 定稿,同一次运行里注入切换(不必来回改代码重打包)。
// **必须放大看**:1px 的差别在 16px 真实尺寸下肉眼判不了,所以每格同时给真实尺寸 + ×5 的
// 最近邻放大(截图本身是 scale:'device' 的 2 倍图,放大只是把物理像素摊开,不引入新的插值)。
//
// 跑法:node e2e/tools/titlebar-icon-preview.mjs(需要先 npx electron-vite build)
// 产物:e2e/shots/icon-*.png + icon-compare.png(对比大图)

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, sleep } from '../harness.mjs'
import { defaultSeed } from '../seeds.mjs'

const OUT = join(process.cwd(), 'e2e', 'shots')
mkdirSync(OUT, { recursive: true })

// `THEME=dark node e2e/tools/titlebar-icon-preview.mjs` 看深色那一档(token 换了值,几何不变)。
const THEME = process.env.THEME === 'dark' ? 'dark' : 'light'
const M = await launchApp({
  seed: defaultSeed({
    'selena-state.json': { version: 1, tabs: [], activeTabId: null, theme: THEME }
  })
})
await M.page.waitForSelector('.titlebar__icon-btn[aria-pressed]', { timeout: 15_000 })

/** 改前的两枚图标(lucide 24 网格),原样保留在这里供对照 —— 仓库里已经删掉了。 */
const OLD_GEOM = `
  (side, filled) => {
    const split = side === 'left' ? 'M9 3v18' : 'M12 3v18'
    const band = side === 'left'
      ? '<rect x="3" y="3" width="6" height="18" fill="currentColor" stroke="none"/>'
      : '<rect x="12" y="3" width="9" height="18" fill="currentColor" stroke="none"/>'
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
      + ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="' + split + '"/>'
      + (filled ? band : '') + '</svg>'
  }
`

/** 两枚面板按钮:[0] = 左侧栏(对话历史),[1] = 右侧面板(预览)。 */
const panelBtns = () => M.page.locator('.titlebar__icon-btn[aria-pressed]')

/** 把某枚按钮切到想要的开合态(开着 = 图标实心)。 */
async function setPressed(i, want) {
  const btn = panelBtns().nth(i)
  if ((await btn.getAttribute('aria-pressed')) !== String(want)) {
    await btn.click()
    await sleep(400)
  }
}

/** 注入变体:geom='old' 换回 24 网格的旧图形,color='old' 换回 --muted。 */
async function apply({ geom, color }) {
  await M.page.evaluate(
    ({ geom, color, oldGeomSrc }) => {
      document.getElementById('__iconpreview')?.remove()
      if (color === 'old') {
        const st = document.createElement('style')
        st.id = '__iconpreview'
        st.textContent = '.titlebar__icon-btn { color: var(--muted); }'
        document.head.appendChild(st)
      }
      // 几何:直接改 DOM(React 不会自己复原)。⚠️ 原样必须**只在第一次**存,而且存在
      // window 上而不是元素的 data- 上 —— 注入进去的那个 svg 元素身上没有这份 data,
      // 第二次注入就会把"旧几何"当成原样存下来,后面两格于是全都是旧图形(第一版就这么
      // 拍出了四格一模一样的扫描线,像素采样才看出来)。
      const btns = [...document.querySelectorAll('.titlebar__icon-btn[aria-pressed]')]
      const oldGeom = eval(oldGeomSrc)
      window.__origSvgs ??= btns.map((b) => b.querySelector('svg').outerHTML)
      btns.forEach((btn, i) => {
        const svg = btn.querySelector('svg')
        if (!svg) return
        const filled = btn.getAttribute('aria-pressed') === 'true'
        svg.outerHTML = geom === 'old' ? oldGeom(i === 0 ? 'left' : 'right', filled) : window.__origSvgs[i]
      })
    },
    { geom, color, oldGeomSrc: OLD_GEOM }
  )
  await sleep(250)
}

/** 裁到那两枚面板按钮(左=关 / 右=开)。铃铛和齿轮只受颜色影响,占地方却看不出几何差别。 */
async function iconStripBox() {
  return await M.page.evaluate(() => {
    const btns = [...document.querySelectorAll('.titlebar__icon-btn[aria-pressed]')]
    const first = btns[0].getBoundingClientRect()
    const last = btns[btns.length - 1].getBoundingClientRect()
    return {
      x: Math.floor(first.left) - 2,
      y: Math.floor(first.top) - 2,
      width: Math.ceil(last.right - first.left) + 4,
      height: Math.ceil(first.height) + 4
    }
  })
}

const VARIANTS = [
  ['A-now', { geom: 'old', color: 'old' }],
  ['B-color', { geom: 'old', color: 'new' }],
  ['C-geom', { geom: 'new', color: 'old' }],
  ['D-final', { geom: 'new', color: 'new' }]
]
const LABELS = {
  'A-now': '⓪ 改前:24 网格 lucide + --muted(#6b7280)',
  'B-color': '① 只换颜色:仍是 24 网格,色 → --icon(#3a4049)',
  'C-geom': '② 只换几何:16 网格 1px 描边,色仍是 --muted',
  'D-final': '★ 定稿:16 网格 1px + --icon(两条一起换)'
}

// 左=关(只有分隔线)、右=开(实心):一次拍到两种状态。
await setPressed(0, false)
await setPressed(1, true)
const box = await iconStripBox()
console.log('  裁切区(CSS px):', box)

/**
 * 像素采样:横穿"关着"那枚图标的正中一行,报出这一行真正落了多少墨。
 * 眼睛判不了 1px 的差别,而这两个数字直接对应用户的两句抱怨:
 *   * `min` = 这一行最深的那个像素 —— 离墨色越远就越"浅"(线摊开了,没有一个像素拿到满墨);
 *   * `edges` = 每条线占了几个像素 —— 2 就是"糊"(一条线被摊在两个半透明像素上)。
 */
async function inkProfile() {
  const rect = await M.page.evaluate(() => {
    const svg = document.querySelectorAll('.titlebar__icon-btn[aria-pressed]')[0].querySelector('svg')
    const r = svg.getBoundingClientRect()
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
  })
  const { size, bmp } = await M.app.evaluate(async ({ BrowserWindow }, r) => {
    const img = await BrowserWindow.getAllWindows()[0].webContents.capturePage(r)
    return { size: img.getSize(), bmp: img.getBitmap().toString('base64') }
  }, rect)
  const buf = Buffer.from(bmp, 'base64')
  const row = Math.floor(size.height / 2)
  const luma = []
  const rgb = []
  for (let x = 0; x < size.width; x++) {
    const i = (row * size.width + x) * 4 // NativeImage 的 bitmap 是 BGRA
    luma.push(Math.round(0.2126 * buf[i + 2] + 0.7152 * buf[i + 1] + 0.0722 * buf[i]))
    rgb.push(`${buf[i + 2]},${buf[i + 1]},${buf[i]}`)
  }
  const bg = Math.max(...luma)
  // 一段"墨"= 连续几个比背景暗 20 以上的像素
  const runs = []
  let run = 0
  for (const v of luma) {
    if (bg - v > 20) run++
    else if (run) {
      runs.push(run)
      run = 0
    }
  }
  if (run) runs.push(run)
  return { min: Math.min(...luma), bg, edges: runs, row: luma.join(' '), rgb: rgb.join(' | ') }
}

for (const [name, v] of VARIANTS) {
  await apply(v)
  await M.page.screenshot({ path: join(OUT, `icon-${name}${THEME === 'dark' ? '-dark' : ''}.png`), clip: box })
  const p = await inkProfile()
  console.log(`  ✓ icon-${name}.png  最深像素 ${p.min}(底色 ${p.bg})  每条线占 ${p.edges.join('/')} 像素`)
  console.log(`      扫描线:${p.row}`)
}
await apply({ geom: 'new', color: 'new' }) // 复原成定稿

// ⚠️ 这里量的是 **DPR 1**(e2e 的后台窗口就是 1)。用户的屏幕是 Retina(DPR 2),那一档
// 单独用 `--force-device-scale-factor=2` 起一个实例量过:旧几何的线在 2 倍网格上摊成
// 「1/3 + 满 + 满 + 1/3」四个像素(两侧各一道 33% 的浅边 = 那层"糊"),新几何正好 2 个满墨像素。
// 别用 setZoomFactor 代替:缩放后 getBoundingClientRect 与 capturePage 的坐标空间对不上,
// 量到的会是一片纯底色(第一版就这么"验"出了四格全相同)。
await apply({ geom: 'new', color: 'new' })

// ── 拼对比大图 ───────────────────────────────────────────────────────────────
// 内联成 data: URI —— 渲染层 CSP 是 `img-src 'self' data: selena-img:`,file:// 会被直接拦掉。
const ZOOM = 7
const sheet = VARIANTS.map(([name]) => ({
  label: LABELS[name] ?? name,
  data: readFileSync(join(OUT, `icon-${name}${THEME === 'dark' ? '-dark' : ''}.png`)).toString('base64')
}))
await M.page.evaluate(
  // ⚠️ 主题这类 Node 侧的变量必须**当参数传进来**:这个回调是在页面里跑的,直接引用
  // 外面的 THEME 只会在渲染层抛 ReferenceError(拼图整块不出现)。
  ({ items, w, h, zoom, dark }) => {
    const wrap = document.createElement('div')
    wrap.id = '__sheet'
    // 两列两行:一格一格竖排放不下(×7 放大后每格 210px 高,四格就超出 800 的窗口高度)
    wrap.style.cssText = `position:fixed;inset:0;z-index:99999;background:${dark ? '#101114' : '#eceef1'};padding:14px 16px;
      display:grid;grid-template-columns:repeat(2,max-content);gap:12px 22px;
      align-content:start;justify-content:start;overflow:hidden;
      font:12px/1.35 -apple-system,BlinkMacSystemFont,sans-serif;color:${dark ? '#e6e8ec' : '#16151c'}`
    wrap.innerHTML = items
      .map(
        (it) =>
          `<div><div style="font-weight:600;margin:0 0 3px 1px">${it.label}</div>
            <div style="display:flex;align-items:center;gap:14px">
              <img src="data:image/png;base64,${it.data}" style="width:${w}px;height:${h}px;display:block">
              <img src="data:image/png;base64,${it.data}"
                   style="width:${w * zoom}px;height:${h * zoom}px;display:block;
                          image-rendering:pixelated;box-shadow:0 0 0 1px rgba(128,128,128,.35)">
            </div></div>`
      )
      .join('')
    document.body.appendChild(wrap)
  },
  { items: sheet, w: box.width, h: box.height, zoom: ZOOM, dark: THEME === 'dark' }
)
await sleep(500)
const bounds = await M.page.evaluate(() => {
  const last = document.querySelector('#__sheet > div:last-child').getBoundingClientRect()
  return { bottom: Math.ceil(last.bottom), right: Math.ceil(last.right), vh: innerHeight, vw: innerWidth }
})
if (bounds.bottom + 14 > bounds.vh) console.log(`  ⚠️ 超出窗口高度(${bounds.bottom + 14} > ${bounds.vh}),调小 ZOOM`)
await M.page.screenshot({
  path: join(OUT, `icon-compare${THEME === 'dark' ? '-dark' : ''}.png`),
  clip: { x: 0, y: 0, width: Math.min(bounds.right + 16, bounds.vw), height: Math.min(bounds.bottom + 14, bounds.vh) }
})
console.log(`  ✓ icon-compare${THEME === 'dark' ? '-dark' : ''}.png(对比大图)`)

await M.app.close()
