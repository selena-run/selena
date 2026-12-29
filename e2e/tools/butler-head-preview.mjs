// 秘书抽屉头部的**视觉预览器**(不是验收脚本)——用户要"先出预览效果再动"。
//
// 结果:2026-07-31 定的是 ⑤(渐隐底 + 月牙徽记),已写进 styles.css;头像 30→40。
// 当场否掉的两版留在 git 历史里:**拱券纹**(读成栅栏,还被行的下边缘切断)与**斜向光泽**
// (读成玻璃上的污渍)。落地后的版式不变式由 offline.mjs 的 H1 守着,不靠这个脚本。
// 想再比新方案时改 VARIANTS 重跑即可 —— 注入的 CSS 一个字都不进仓库。
//
// 为什么在真应用里注入 CSS 而不是另写一个 HTML mockup:这块的观感几乎全由**玻璃材质**决定
// (backdrop-filter、卡缘四层阴影、暗发丝、字色分域),mockup 里复刻不出来,拿它拍板必然翻车。
// 注入的是纯 CSS 变体,拍完即撤,一个字都不落进仓库 —— 定稿的那一版才手写进 styles.css。
//
// 跑法:node e2e/tools/butler-head-preview.mjs(需要先 npx electron-vite build)
// 产物:e2e/shots/head-*.png

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, sleep } from '../harness.mjs'
import { defaultSeed } from '../seeds.mjs'

const OUT = join(process.cwd(), 'e2e', 'shots')
mkdirSync(OUT, { recursive: true })

const M = await launchApp({ seed: defaultSeed() })
await M.page.locator('.titlebar__butler-btn').click()
await M.page.waitForSelector('.butler-brief', { timeout: 8_000 })
await sleep(1200) // 等滑入动画结束,否则量到的是 scale() 中间态

// ── 变体 ─────────────────────────────────────────────────────────────────────
//
// ⚠️ 第一轮的"共同底子"(收紧空白 + 头像放大)**已经落地进 styles.css**,所以这里不再注入。
// 但 ⑤ 也落地了 —— 头部的 ::before(渐隐底)和 ::after(月牙徽记)现在都被占着,新变体必须
// 先把要换掉的那一层重置,否则是在已有图案上叠图案(第一次就这么翻过车:两枚月牙叠在一起)。

/** 把某一层清空(注入的 <style> 在 styles.css 之后,同特异度下后来者胜)。 */
const reset = (layer) => `
.butler-drawer .butler-drawer__head::${layer} {
  background: none;
  opacity: 1;
  -webkit-mask-image: none;
  mask-image: none;
}
`
/** 往某一层写自己的东西(::before/::after 的 content/position 已由 styles.css 给好)。 */
const layer = (which, decl) => `
.butler-drawer .butler-drawer__head::${which} { ${decl} }
`

/** 内联 SVG 图案:`#` 必须写成 %23,`<>` 编码掉;空格保留(仓库里 6260 行那处就是这个写法)。 */
const svg = (body, w = 24, h = 24) =>
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}' viewBox='0 0 ${w} ${h}'%3E${body}%3C/svg%3E")`

// 品牌月牙(= butler-avatar.tsx 的 crescent 预设,同一条 path)
const CRESCENT = svg("%3Cpath d='M20 13.2A8.4 8.4 0 1 1 11.2 3.4 6.6 6.6 0 0 0 20 13.2z' fill='black'/%3E")
// 钥匙:Chatelaine 的字面意思就是"挂着一串钥匙的女管家"。
// ⚠️ 第一版把钥匙环摆在右上角,正好落进卡片的圆角里,被裁成一段弧 —— 读成放大镜。
// 现在斜过来、从右下缘穿出去:被**直边**裁掉一截是"印在材质上",被**圆角**裁掉是残缺。
const KEY = svg(
  "%3Cg fill='none' stroke='black' stroke-width='1.5' stroke-linecap='round'" +
    " transform='rotate(-24 12 12)'%3E" +
    "%3Ccircle cx='16.8' cy='7.2' r='4.2'/%3E%3Cpath d='M13.8 10.2 4.2 19.8'/%3E" +
    "%3Cpath d='M6.6 17.4 9 19.8'/%3E%3Cpath d='M4.4 19.6 6.8 22'/%3E%3C/g%3E"
)
// 星座:一小片四边形星群 + 一颗落单的星。
// ⚠️ 第一版是"四点从左到右连成一条折线",在一个到处是计数和时间的面板里被读成**折线图**
// (自己看截图才发现的)。星座得是闭合的团,不能是单调递增的折线。
const STARS = svg(
  "%3Cg stroke='black' stroke-width='0.7' fill='black'%3E" +
    "%3Cpath d='M18 12 L58 22 L50 48 L12 36 Z' fill='none'/%3E" +
    "%3Ccircle cx='18' cy='12' r='2.4'/%3E%3Ccircle cx='58' cy='22' r='1.9'/%3E" +
    "%3Ccircle cx='50' cy='48' r='2.1'/%3E%3Ccircle cx='12' cy='36' r='1.7'/%3E" +
    "%3Ccircle cx='92' cy='16' r='2.6'/%3E%3C/g%3E",
  110,
  56
)
// 纸纹:feTurbulence 去饱和 = 中性颗粒(信笺/压印的质感,完全没有"形状")。
// ⚠️ 第一版 baseFrequency 0.85 + opacity 0.05:在毛玻璃上**完全看不见**(截图里和"什么都没加"
// 一模一样)。颗粒要粗一档、浓一倍才读得出来 —— 但也就更接近"图片噪点"了,是这一版的取舍。
const GRAIN = svg(
  "%3Cfilter id='g'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.62' numOctaves='3'/%3E" +
    "%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E" +
    "%3Crect width='140' height='140' filter='url(%23g)'/%3E",
  140,
  140
)
// 轨道环:月牙外面一圈极细的椭圆(天体运行,不是装饰边框)
const ORBIT = svg("%3Cellipse cx='60' cy='30' rx='55' ry='21' fill='none' stroke='black' stroke-width='1'/%3E", 120, 60)

/** 已落地的两层,给"只换其中一层"的变体复用。 */
const WASH_PURPLE = 'background: linear-gradient(180deg, rgba(98, 71, 201, 0.085), rgba(98, 71, 201, 0));'
const CREST_MOON = `
  background: ${CRESCENT} no-repeat right -16px center / 72px 72px;
  opacity: 0.055;
  -webkit-mask-image: linear-gradient(90deg, transparent 44%, #000 78%);
  mask-image: linear-gradient(90deg, transparent 44%, #000 78%);
`
/** 母题层的通用左淡出(名字再长也不撞上图案)。 */
const FADE_L = (from = 30, to = 88) => `
  -webkit-mask-image: linear-gradient(90deg, transparent ${from}%, #000 ${to}%);
  mask-image: linear-gradient(90deg, transparent ${from}%, #000 ${to}%);
`

// 以下八版:①-⑥ 保留已落地的渐隐底,只换右边那枚**母题**;⑦⑧ 反过来 —— 母题不动,换**底**。
const VARIANTS = [
  ['S0-current', ''], // 现状(已落地的 ⑤),做对照
  // ① 纸纹压印:完全没有形状,只有材质。最克制的一版。
  ['S1-grain', reset('after') + layer('after', `background: ${GRAIN} repeat center / 140px 140px; opacity: 0.11;`)],
  // ② 对角细刻线:铜版画式的排线,右侧渐入。
  [
    'S2-hatch',
    reset('after') +
      layer(
        'after',
        `background: repeating-linear-gradient(45deg, rgba(22, 21, 28, 0.5) 0 1px, transparent 1px 7px);
         opacity: 0.10;${FADE_L(26, 92)}`
      )
  ],
  // ③ 月相序列:三枚渐小的月牙走向右缘(时间在走 —— 她是替你看着时间的那个人)。
  [
    'S3-phases',
    reset('after') +
      layer(
        'after',
        `background:
           ${CRESCENT} no-repeat right -16px center / 72px 72px,
           ${CRESCENT} no-repeat right 66px center / 26px 26px,
           ${CRESCENT} no-repeat right 102px center / 15px 15px;
         opacity: 0.06;${FADE_L(24, 72)}`
      )
  ],
  // ④ 星座细线:观星者的母题,比月牙更"有内容"但仍是细线。
  [
    'S4-stars',
    reset('after') +
      layer('after', `background: ${STARS} no-repeat right 6px center / 110px 56px; opacity: 0.11;${FADE_L(20, 70)}`)
  ],
  // ⑤ 钥匙徽记:Chatelaine 的字面意思。比月牙更点题,但也更具象。
  [
    'S5-key',
    reset('after') +
      layer(
        'after',
        `background: ${KEY} no-repeat right -10px bottom -14px / 66px 66px; opacity: 0.08;${FADE_L(40, 82)}`
      )
  ],
  // ⑥ 月牙 + 轨道环:同一枚月牙,外面加一圈极细的椭圆轨道。
  [
    'S6-orbit',
    reset('after') +
      layer(
        'after',
        `background:
           ${CRESCENT} no-repeat right -16px center / 72px 72px,
           ${ORBIT} no-repeat right -34px center / 132px 66px;
         opacity: 0.07;${FADE_L(22, 74)}`
      )
  ],
  // ⑦ 烛光渐变:底色从品牌紫走到 --brand-gold(#a9791f)。金色不是我编的 —— 它已经是她的
  //    颜色(输入框聚焦那圈金发丝,注释写着"你对她说话的地方,所以她的颜色来应")。
  //    纵向淡出交给 mask,所以横向换色也不会在下缘留一条硬边。
  [
    'S7-candle',
    layer(
      'before',
      `background: linear-gradient(100deg, rgba(98, 71, 201, 0.13), rgba(169, 121, 31, 0.13));
       -webkit-mask-image: linear-gradient(180deg, #000, transparent);
       mask-image: linear-gradient(180deg, #000, transparent);`
    )
  ],
  // ⑧ 实底色带:不渐隐,整行一层均匀的淡紫。下缘正好落在本来就有的那条发丝线上,
  //    所以这条边是**结构性**的、不是浮着的盒子边 —— 但这一行也就从"修饰"变成了"标题栏"。
  ['S8-band', layer('before', 'background: rgba(98, 71, 201, 0.09);')],
  // ★ 用户选定的组合(2026-07-31 第二轮):⑦ 的底 + ③ 的母题。两者分属两层,所以能直接叠 ——
  //   但**叠在一起的样子谁也没见过**,所以单独拍一张给用户确认,再动 styles.css。
  [
    'FINAL-candle-phases',
    layer(
      'before',
      `background: linear-gradient(100deg, rgba(98, 71, 201, 0.13), rgba(169, 121, 31, 0.13));
       -webkit-mask-image: linear-gradient(180deg, #000, transparent);
       mask-image: linear-gradient(180deg, #000, transparent);`
    ) +
      reset('after') +
      layer(
        'after',
        `background:
           ${CRESCENT} no-repeat right -16px center / 72px 72px,
           ${CRESCENT} no-repeat right 66px center / 26px 26px,
           ${CRESCENT} no-repeat right 102px center / 15px 15px;
         opacity: 0.06;${FADE_L(24, 72)}`
      )
  ]
]

for (const [name, css] of VARIANTS) {
  await M.page.evaluate((c) => {
    document.getElementById('__preview')?.remove()
    if (!c) return
    const el = document.createElement('style')
    el.id = '__preview'
    el.textContent = c
    document.head.appendChild(el)
  }, css)
  await sleep(350)
  const box = await M.page.locator('.butler-drawer').boundingBox()
  await M.page.screenshot({
    path: join(OUT, `head-${name}.png`),
    clip: { x: box.x, y: box.y, width: box.width, height: 190 }
  })
  console.log(`  ✓ head-${name}.png`)
}

// ── 拼一张对比大图 ───────────────────────────────────────────────────────────
// 逐张开六个文件太累。**用 data: URI 内联**而不是 file:// —— 渲染层的 CSP 是
// `img-src 'self' data: selena-img:`,file: 会被直接拦掉(还只报一条 CSP 违规,看着像图坏了)。
const LABELS = {
  'S0-current': '⓪ 现在这样(渐隐底 + 月牙,对照)',
  'S1-grain': '① 纸纹压印 —— 只有材质,没有形状',
  'S2-hatch': '② 对角细刻线 —— 铜版画式排线',
  'S3-phases': '③ 月相序列 —— 三枚渐小的月牙',
  'S4-stars': '④ 星座细线 —— 观星者',
  'S5-key': '⑤ 钥匙徽记 —— Chatelaine 的字面意思',
  'S6-orbit': '⑥ 月牙 + 轨道环',
  'S7-candle': '⑦ 烛光渐变 —— 紫走到品牌金(月牙不变)',
  'S8-band': '⑧ 实底色带 —— 不渐隐,整行均匀淡紫(月牙不变)',
  'FINAL-candle-phases': '★ 你选的组合:⑦ 烛光渐变 + ③ 月相序列'
}
// 只拼这几格(改这一行就能挑要对比谁 —— 全部九格拼一张会超出窗口高度)。
const SHEET_ONLY = process.env.SHEET_ONLY ? process.env.SHEET_ONLY.split(',') : null
const sheet = VARIANTS.filter(([name]) => !SHEET_ONLY || SHEET_ONLY.includes(name)).map(([name]) => ({
  label: LABELS[name] ?? name,
  data: readFileSync(join(OUT, `head-${name}.png`)).toString('base64')
}))

// ⚠️ 每格**只留头部那一行**(裁到 CROP 高)。装饰全在头部,而整张 190px 的图 9 格排下来
// 一定超出窗口高度 —— 覆盖层是 `position:fixed` + overflow:auto,超出的部分是**滚**出去的,
// 不在布局里,于是 clip 怎么算都拍不到(第一次就少了最后两格)。
// 只拼两三格时留全高(190,连问候和条目一起看);九格全拼就必须裁到只剩头部那一行。
const CROP = sheet.length <= 4 ? 190 : 112
await M.page.evaluate(
  ({ items, crop }) => {
    const wrap = document.createElement('div')
    wrap.id = '__sheet'
    wrap.style.cssText = `position:fixed;inset:0;z-index:99999;background:#f2f2f4;
      padding:16px;display:grid;grid-template-columns:repeat(2,430px);gap:12px 18px;
      justify-content:start;align-content:start;
      font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;color:#16151c;overflow:hidden`
    wrap.innerHTML = items
      .map(
        (it) =>
          `<div><div style="font-weight:600;margin:0 0 4px 2px">${it.label}</div>` +
          `<div style="height:${crop}px;overflow:hidden;border-radius:12px;
             box-shadow:0 2px 10px -4px rgba(0,0,0,.25)">` +
          `<img src="data:image/png;base64,${it.data}" style="width:430px;display:block"></div></div>`
      )
      .join('')
    document.body.appendChild(wrap)
  },
  { items: sheet, crop: CROP }
)
await sleep(600)
const sheetBox = await M.page.evaluate(() => {
  const last = document.querySelector('#__sheet > div:last-child').getBoundingClientRect()
  return { bottom: Math.ceil(last.bottom), vh: window.innerHeight }
})
if (sheetBox.bottom + 16 > sheetBox.vh) console.log(`  ⚠️ 拼图超出窗口(${sheetBox.bottom + 16} > ${sheetBox.vh}),调小 CROP`)
await M.page.screenshot({
  path: join(OUT, 'head-compare.png'),
  // 932 = 16 内边距 ×2 + 430 列宽 ×2 + 18 列间距。窗口比它宽,所以必须显式裁,
  // 否则右栏被切掉半列(也踩过一次)。
  clip: { x: 0, y: 0, width: 928, height: Math.min(sheetBox.bottom + 16, sheetBox.vh) }
})
console.log('  ✓ head-compare.png(对比大图)')

await M.app.close()
