// 秘书按钮 ↔ 秘书抽屉之间那道「连接装饰」的视觉预览器(不是验收脚本)。
//
// 地面真相(dpr=2、1280×800 窗口下量的,见 butler-tether-measure.mjs):
//   按钮:x 1132..1162(30×26),底边 y=41.5,中心 x=1147
//   抽屉:x 846..1266(420 宽),顶边 y=58 —— 正好压在标题栏下沿,两者相邻不重叠
//   ⇒ 竖向缝隙只有 16.5px;按钮中心在抽屉**右缘往里 119px** 处(不是贴着右上角)
//   ⇒ 所以现在的 `transform-origin: top right` 召唤动画其实是从"右上角"长出来的,
//     而不是从按钮长出来的 —— 装饰确定之后这一处也该跟着挪到按钮那一点。
//
// ⚠️ 按钮的 x 不是常量:标题栏右侧还有远程药丸 / 用量药丸 / 界面档位开关,它们出现与否会
//    左右平移按钮。所以真做的时候这个 x 得由渲染层量出来写进 CSS 变量(--butler-tether-x),
//    不能在 CSS 里写死。这里预览也是先量再写变量,和真实做法一致。
//
// 第一轮踩到的两个坑(第二轮全部变体都已修掉,别走回头路):
//   ① 装饰落在**标题栏**那 16.5px 带上,而标题栏是近白的,抽屉玻璃在窗格上却是淡紫灰 ——
//      照抄卡片的 `rgba(222,227,227,.8)` 底,在近白背景上直接读成一块**脏灰**,不像玻璃。
//      ⇒ 缝隙里的装饰要往**白**上调(读成受光的玻璃棱),不能照抄卡片的灰底。
//   ② 卡片顶棱那道 `inset 0 1px 0 rgba(255,255,255,.5)` 白发丝会**横穿**装饰的根部,
//      于是尖嘴/隆起看着是"贴"在卡上的另一片东西。⇒ 装饰必须往卡里压 2px 盖掉那一小段,
//      并让自己的白棱接上左右两侧的发丝,才读成同一块玻璃。
//
// 跑法:node e2e/tools/butler-tether-preview.mjs(需要先 npx electron-vite build)
// 产物:e2e/shots/tether-*.png(近景)+ tether-ctx-*.png(整卡上半截)+ tether-sheet.png

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, openDrawer, sleep } from '../harness.mjs'
import { defaultSeed } from '../seeds.mjs'

const OUT = join(process.cwd(), 'e2e', 'shots')
mkdirSync(OUT, { recursive: true })

const M = await launchApp({ seed: defaultSeed(), dpr: 2 })
await openDrawer(M.page)
await sleep(1300) // 等召唤动画走完,免得把动画中间帧当成定稿

// ── 量尺 → 写进 :root 的变量,后面所有变体都只用变量,不写死坐标 ──────────────
const geo = await M.page.evaluate(() => {
  const b = document.querySelector('.titlebar__butler-btn').getBoundingClientRect()
  const d = document.querySelector('.butler-drawer').getBoundingClientRect()
  const root = document.documentElement
  root.style.setProperty('--tx', `${b.x + b.width / 2}px`) // 按钮中心 x
  root.style.setProperty('--t-top', `${b.bottom}px`) // 缝隙上沿 = 按钮底
  root.style.setProperty('--t-gap', `${d.y - b.bottom}px`) // 缝隙高度
  return { cx: b.x + b.width / 2, btnBottom: b.bottom, drawerTop: d.y, gap: d.y - b.bottom }
})
console.log(`  量得:按钮中心 x=${geo.cx}  缝隙 ${geo.btnBottom} → ${geo.drawerTop}(${geo.gap}px)\n`)

// ── 公共:装饰挂在 body 上 ────────────────────────────────────────────────────
// 不能塞进抽屉 —— 抽屉 overflow:hidden 会把伸出卡外的部分整个剪掉。
// z-index 151 = 压在抽屉(150)与标题栏之上,所以能盖掉坑②那道横穿的白发丝。
// 高度统一 = 缝隙 + 2px(往卡里压 2px),各变体只改形状与填充。
const BASE = `
#__tether {
  position: fixed;
  left: var(--tx);
  top: var(--t-top);
  height: calc(var(--t-gap) + 2px);
  z-index: 151;
  pointer-events: none;
  transform: translateX(-50%);
}
`

// 缝隙里的"玻璃":底子往白上调(坑①),仍保留模糊提彩 —— 读成一段受光的玻璃棱。
// 第二轮的 0.62/0.86 太白,在近白标题栏上读成"一块白塑料";压到 0.5/0.8 才像玻璃棱。
const GLASS_LIT = `
  background: linear-gradient(to bottom, rgba(255, 255, 255, 0.5), rgba(234, 236, 244, 0.8));
  -webkit-backdrop-filter: blur(40px) saturate(1.85);
  backdrop-filter: blur(40px) saturate(1.85);`

/** A ─ 玻璃尖嘴:最老实的一版气泡箭头。白底 + 两条斜棱受光,根部压进卡里 2px。
 *  尖端留 3px 不贴按钮 —— 留缝的版本(和 A2 贴上的版本对比着看)。 */
const A_BEAK = `
#__tether {
  width: 22px;
${GLASS_LIT}
  clip-path: polygon(50% 3px, 100% 100%, 0 100%);
  /* drop-shadow 跟着 alpha 形状走,所以这道白光正好落在两条斜棱上 = 玻璃厚度受光;
     根部那条边在卡里面,偏移后被形状自己盖住,不会多出一条横线。 */
  filter: drop-shadow(0 -1px 0 rgba(255, 255, 255, 0.6));
}
`

/** A2 ─ 尖嘴顶到按钮上:尖端往上多伸 3px 咬进按钮的淡紫底。"从这颗按钮长出来"最实,
 *  代价是白尖压在淡紫底上那一小块会有点糊。这一条纯为和 A 二选一。 */
const A2_BEAK_TOUCH = `
#__tether {
  width: 22px;
  top: calc(var(--t-top) - 3px);
  height: calc(var(--t-gap) + 5px);
${GLASS_LIT}
  clip-path: polygon(50% 0, 100% 100%, 0 100%);
  filter: drop-shadow(0 -1px 0 rgba(255, 255, 255, 0.6));
}
`

/** G ─ 顶棱隆起:不做尖角,让卡片上沿在按钮正下方**鼓起**一个椭圆穹顶(liquid glass 那味)。
 *  比尖嘴柔,和"玻璃是软的"这套材质更自洽;没有硬尖端,所以按钮 x 错几像素也不刺眼。
 *  第二轮 46px 宽 + 顶到按钮 = 一颗棉花糖;收到 34px(比按钮窄)并留 3px 才立得住。 */
const G_NUB = `
#__tether {
  width: 34px;
  top: calc(var(--t-top) + 3px);
  height: calc(var(--t-gap) - 1px);
${GLASS_LIT}
  border-radius: 50% 50% 0 0 / 100% 100% 0 0;
  filter: drop-shadow(0 -1px 0 rgba(255, 255, 255, 0.58));
}
`

/** F ─ 按钮同色的壶嘴:装饰不用玻璃色,而用**按钮 is-active 的淡紫**,往下收窄并渐隐进卡里。
 *  它是唯一一版能明确读出"从**这颗**按钮出来的"—— 因为这颗紫只属于那颗按钮。
 *  第二轮是等宽矩形 + 渐隐,读成"按钮下面挂了块紫方块";改成上宽下窄的梯形才像淌下来。 */
const F_TAIL = `
#__tether {
  width: 30px; /* 上口 = 按钮宽 */
  background: linear-gradient(
    to bottom,
    rgba(124, 92, 240, 0.24) 0%,
    rgba(124, 92, 240, 0.13) 60%,
    rgba(124, 92, 240, 0.04) 100%
  );
  /* 上口 30 → 下口 16 的梯形 */
  clip-path: polygon(0 0, 100% 0, 73% 100%, 27% 100%);
}
`

/** B ─ 一根光丝:最克制的一版。1.5px 竖线,从按钮那头淡出、到卡缘这头最亮,落点点一颗小光。
 *  不动卡片几何,窗口再窄、按钮再挪都不会和圆角打架。 */
const B_THREAD = `
#__tether {
  width: 1.5px;
  height: var(--t-gap);
  background: linear-gradient(
    to bottom,
    rgba(140, 130, 190, 0) 0%,
    rgba(120, 108, 180, 0.45) 45%,
    rgba(108, 94, 175, 0.72) 100%
  );
}
#__tether::after {
  content: '';
  position: absolute;
  left: 50%; bottom: -1.5px;
  width: 5px; height: 5px;
  transform: translateX(-50%);
  border-radius: 50%;
  background: rgba(124, 92, 240, 0.8);
  box-shadow: 0 0 7px 1.5px rgba(124, 92, 240, 0.3);
}
`

/** E ─ 隆起 + 光丝:G 的柔穹顶里再穿一根短光丝(穹顶给"同一块玻璃",光丝给方向与灵性)。 */
const E_NUB_THREAD =
  G_NUB +
  `
#__tether::after {
  content: '';
  position: absolute;
  left: 50%; top: 2px; bottom: 3px;
  width: 1.5px;
  transform: translateX(-50%);
  background: linear-gradient(to bottom, rgba(124, 92, 240, 0), rgba(124, 92, 240, 0.5));
}
`

const VARIANTS = [
  ['Z-none', ''],
  ['A-beak', A_BEAK],
  ['A2-beak-touch', A2_BEAK_TOUCH],
  ['G-nub', G_NUB],
  ['F-tail', F_TAIL],
  ['B-thread', B_THREAD],
  ['E-nub-thread', E_NUB_THREAD]
]

const LABELS = {
  'Z-none': 'Z 现状:什么都没有',
  'A-beak': 'A 玻璃尖嘴(留 3px 缝)',
  'A2-beak-touch': 'A2 玻璃尖嘴(顶到按钮上)',
  'G-nub': 'G 顶棱隆起 —— 卡缘鼓个穹顶',
  'F-tail': 'F 按钮壶嘴 —— 按钮的紫往下淌',
  'B-thread': 'B 一根光丝 —— 最克制',
  'E-nub-thread': 'E 隆起 + 光丝'
}

for (const [name, css] of VARIANTS) {
  await M.page.evaluate(
    ({ base, c }) => {
      document.getElementById('__preview')?.remove()
      document.getElementById('__tether')?.remove()
      if (c) {
        const st = document.createElement('style')
        st.id = '__preview'
        st.textContent = base + c
        document.head.appendChild(st)
        const el = document.createElement('div')
        el.id = '__tether'
        document.body.appendChild(el)
      }
    },
    { base: BASE, c: css }
  )
  await sleep(280) // 让 backdrop-filter 采一帧背景

  // 近景:按钮 + 缝隙 + 卡缘,120×62(给 3 倍放大用)
  await M.page.screenshot({
    path: join(OUT, `tether-${name}.png`),
    clip: { x: geo.cx - 60, y: 22, width: 120, height: 62 }
  })
  // 上下文:整个卡片上半截 —— 判"装饰在 420 宽的卡上比例对不对"只能看这张
  await M.page.screenshot({
    path: join(OUT, `tether-ctx-${name}.png`),
    clip: { x: 1032, y: 0, width: 248, height: 152 }
  })
  console.log(`  ✓ tether-${name}.png`)
}

// ── 两张对照表:ctx 表看气质与比例,near 表(2.5 倍放大)看做工 ────────────────
// 一张塞不下七格 —— 窗口 1280×800,超出的部分是滚出去的,截图根本拍不到(seam 那次踩过)。
async function makeSheet(file, key, width, pixelated) {
  const items = VARIANTS.map(([name]) => ({
    label: LABELS[name],
    data: readFileSync(join(OUT, `tether-${key}${name}.png`)).toString('base64')
  }))
  await M.page.evaluate(
    ({ items, width, pixelated }) => {
      document.getElementById('__tether')?.remove()
      document.getElementById('__sheet')?.remove()
      const wrap = document.createElement('div')
      wrap.id = '__sheet'
      wrap.style.cssText = `position:fixed;inset:0;z-index:99999;background:#e9e8ee;padding:10px 12px;
        display:grid;grid-template-columns:repeat(4,max-content);gap:10px 12px;align-content:start;
        font:12.5px/1.35 -apple-system,BlinkMacSystemFont,sans-serif;color:#16151c`
      wrap.innerHTML = items
        .map(
          (it) =>
            `<div><div style="font-weight:600;margin:0 0 3px 1px">${it.label}</div>` +
            `<img src="data:image/png;base64,${it.data}" style="width:${width}px;display:block;
               ${pixelated ? 'image-rendering:pixelated;' : ''}
               border-radius:5px;box-shadow:0 2px 10px -5px rgba(0,0,0,.4)"></div>`
        )
        .join('')
      document.body.appendChild(wrap)
    },
    { items, width, pixelated }
  )
  await sleep(650)
  await M.page.screenshot({ path: join(OUT, file) })
  console.log(`  ✓ ${file}`)
}
await makeSheet('tether-sheet-ctx.png', 'ctx-', 290, false)
await makeSheet('tether-sheet-near.png', '', 300, true)
await M.app.close()
