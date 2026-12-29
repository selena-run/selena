// 下拉浮层的**不透明度** —— 每套皮 × 两个平台 × 两态。
//
// ── 这一支守的是哪个洞 ───────────────────────────────────────────────────────
// 2026-09-13 用户报「用量弹窗是透明的,底下的文字全透出来」(倒影皮,mac)。病因不是色值
// 写错,是一次**变量作用域劫持**:
//
//   styles.css:977
//     :root[data-platform='darwin'] .picker__menu, .mention__menu, .rewind__menu {
//       --panel-alt: var(--frost-popover-alt);   ← 在菜单元素**自己身上**改写这支 token
//       background: var(--frost-popover);
//       backdrop-filter: saturate(1.6) blur(24px);
//     }
//
// 那一行对它自己是对的(菜单里"行悬停"要读成一层薄染,不是一块不透明板)。但它把
// `--panel-alt` 在这个作用域里的含义从「次级面」换成了「悬停染色 8% 白」。而倒影皮插件的 CSS
// 的浮层挖底写的是 `background: var(--panel-alt)` —— 两条 specificity 都是 (0,3,0),皮后
// 加载 ⇒ **赢了 `background` 属性,读的却是对方声明的变量**,解析成 α=0.08,近乎全透明。
// 这套皮还顺手关掉了 backdrop-filter(形态 B 不要毛玻璃),连模糊都不剩。
//
// 三个特征决定了只能用运行时探针:
//   ① 读 CSS 看不出来 —— 两个文件里各一条,单看都对;
//   ② **本机(Linux)永远复现不出来** —— `data-platform` 不是 darwin,变量老实继承;
//   ③ 没有任何报错,只是"看起来透"。
//
// 判据不是"一律不许透":selena 在 mac 上就是 α=0.92 + blur(24px),那是**故意**的毛玻璃。
// 判据是 —— **要么实心,要么有模糊兜着且 α ≥ 0.85**。α=0.08 两条都不占。
//
// ⚠️ 平台靠运行时改 `documentElement.dataset.platform` 切。frost 那一整块是纯 CSS 属性
//    选择器,只认这个属性,所以这么切是**忠实的**;切不出来的只有它背后真正的原生 vibrancy
//    材质,而那恰恰就是"透出来的东西"本身,不影响判定 background 是不是透明。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/skin-popover-opacity-probe.mjs

import './xvfb.mjs' // ⚠️ 必须第一个 import
import { check, group, launchApp, mountAllSkinCss, ok, report } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('下拉浮层 · 不透明度(四套皮 × 两平台 × 两态)')

// 这三个类名**必须和 styles.css:977 那条选择器的名单一字不差**。那边加一个,这里就要加 ——
// 加进那条选择器就等于"这个类的 --panel-alt 会被改写",正是本探针要盯的那件事。
const MENUS = ['picker__menu', 'mention__menu', 'rewind__menu']

/** α < 1 但允许的组合,每条都要有理由。键是 `platform/skin/theme`。 */
const SHEER_OK = new Map([
  [
    'darwin/selena/dark',
    'mac 毛玻璃是 Selena 的设计:α=0.92 + saturate(1.6) blur(24px)(styles.css:929/977)'
  ],
  ['darwin/selena/light', '同上,浅态 --frost-popover 是 rgba(250,250,251,0.9)(styles.css:906)']
])

const { app, page } = await launchApp({
  seed: defaultSeed({
    'selena-state.json': { version: 1, allowLocationWeather: false, skinId: 'selena', theme: 'dark' }
  })
})
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
// 全部皮(内置 + 外观包);插件皮的 CSS 先全挂上,逐皮改 data-skin 才量得到那套皮。
const SKINS = await mountAllSkinCss(page)

const rows = await page.evaluate(
  ({ SKINS, MENUS }) => {
    const root = document.documentElement
    const was = { platform: root.dataset.platform, skin: root.dataset.skin, theme: root.dataset.theme }
    const out = []
    // 造一个和真菜单同结构的探针挂进 body。真菜单要有数据才开得出来(用量下拉要账号额度、
    // @提及要项目文件),而这里要量的是**纯 CSS 的解析结果** —— 同样的类名就是同样的层叠。
    const host = document.createElement('div')
    host.className = 'picker'
    const menu = document.createElement('div')
    host.appendChild(menu)
    document.body.appendChild(host)
    for (const platform of ['linux', 'darwin']) {
      root.dataset.platform = platform
      for (const skin of SKINS) {
        root.dataset.skin = skin
        for (const theme of ['light', 'dark']) {
          root.dataset.theme = theme
          for (const m of MENUS) {
            menu.className = m
            const cs = getComputedStyle(menu)
            out.push({
              platform,
              skin,
              theme,
              menu: m,
              bg: cs.backgroundColor,
              blur: cs.backdropFilter ?? 'none'
            })
          }
        }
      }
    }
    host.remove()
    Object.assign(root.dataset, was)
    return out
  },
  { SKINS, MENUS }
)

/** 从 computed 的 `rgb()` / `rgba()` / `color(srgb …)` 里抠 alpha。没有 alpha 分量 ⇒ 1。 */
function alphaOf(s) {
  const m = /\(([^)]+)\)/.exec(s)
  if (!m) return 1
  const parts = m[1].split(/[,/]/).map((x) => x.trim()).filter(Boolean)
  const last = parts[parts.length - 1]
  // rgb(a b c) 三段 = 不透明;rgba(a,b,c,d) 或 color(srgb a b c / d) 四段起才有 alpha
  if (parts.length < 4) return 1
  return last.endsWith('%') ? parseFloat(last) / 100 : parseFloat(last)
}

check('SP1', '下拉浮层要么实心、要么(有模糊 + α ≥ 0.85);α=0.08 那种透底是红', () => {
  const bad = []
  for (const r of rows) {
    const a = alphaOf(r.bg)
    if (a >= 0.999) continue
    const key = `${r.platform}/${r.skin}/${r.theme}`
    const blurred = r.blur && r.blur !== 'none'
    if (SHEER_OK.has(key) && blurred && a >= 0.85) continue
    bad.push(
      `${key} .${r.menu}:α=${a.toFixed(2)} bg=${r.bg} blur=${blurred ? r.blur : '无'}` +
      (SHEER_OK.has(key) ? '(在白名单里,但不满足「有模糊 + α ≥ 0.85」)' : '')
    )
  }
  const sheer = rows.filter((r) => alphaOf(r.bg) < 0.999).length
  console.log(`      量了 ${rows.length} 个组合;非实心 ${sheer} 个(白名单允许的毛玻璃),越界 ${bad.length} 个`)
  ok(bad.length === 0, `没有透底的浮层\n        ${bad.join('\n        ') || '(无)'}`)
})

check('SP2', '每套皮在 mac 上都真的给了浮层一个自己的底(不是继承 Selena 那块灰紫玻璃)', () => {
  // 这一条和 SP1 是两件事:SP1 管"透不透",这条管"是不是这套皮的色"。三套自定义皮在 mac 上
  // 都覆盖了 --frost-popover;漏覆盖的症状不是透,是**菜单还是 Selena 的灰紫**,同样静默。
  const base = rows.filter((r) => r.platform === 'darwin' && r.skin === 'selena')
  const bad = []
  for (const r of rows.filter((x) => x.platform === 'darwin' && x.skin !== 'selena')) {
    const ref = base.find((b) => b.theme === r.theme && b.menu === r.menu)
    if (ref && ref.bg === r.bg) bad.push(`${r.skin}/${r.theme} .${r.menu} 的底和 Selena 一模一样(${r.bg})`)
  }
  ok(bad.length === 0, `三套皮各有自己的浮层底\n        ${bad.join('\n        ') || '(无)'}`)
})

await app.close()
report()
