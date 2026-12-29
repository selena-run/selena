// ─────────────────────────────────────────────────────────────────────────────
// `light-dark()` 可行性探针 —— 给比稿页 §3 那条取舍取实测数据
// ─────────────────────────────────────────────────────────────────────────────
//
// 要回答的问题:skin 的暗色调色板能不能**只写一份**?
//
// 今天 styles.css 里暗色 token 写了两份(`@media` 一份 + `[data-theme='dark']` 一份),
// 因为 CSS 折不进媒体条件;`styles.lint.test.ts` 的 T2 把「两份逐字一致」立成了断言。
// 每加一个 skin 就要复制一遍这套 —— 这条探针验证 `light-dark()` 能不能把它压成一份。
//
// 四问(每一问都有一个「猜错了会静默坏掉」的坏法,所以必须实测而不是查文档):
//   Q1 `light-dark()` 装在自定义属性里、再 `var()` 到 background —— 解析吗?
//   Q2 装在**阴影**这种复合值的颜色位上呢?(--elev-* 全是这个形状)
//   Q3 `getComputedStyle(root).getPropertyValue('--x')` 读回来的是解析后的色,
//      还是原样的 `light-dark(...)` 字符串?—— §8 那五个 JS 表面(xterm/Monaco/mermaid)
//      要靠这一步拿颜色,读回原样字符串的话它们全得改成读**元素的**计算色。
//   Q4 CSS `if(style(...))` 在这个 Chromium 上可用吗?(非颜色 token 的备选路子)
//
// 用法:node e2e/lightdark-probe.mjs

// ⚠️ **必须是第一个 import**:它在 Linux 上会把整个进程用 xvfb-run 重新 exec 一遍,
//    所以要排在任何有副作用的 import 之前。这支自己起 Electron、不走 harness 的
//    launchApp,正是 xvfb.mjs 文件头点名的那一类。
import './xvfb.mjs'
import { _electron as electron } from 'playwright-core'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const dir = mkdtempSync(join(tmpdir(), 'selena-lightdark-'))

// 真实 styles.css 的形状:token 定义在 :root,使用在后代元素上。
// ⚠️ 这一点是关键 —— light-dark() 按**使用处**元素的 color-scheme 解析,
//    而不是声明处。写成 :root 自己用会验不出真实情况。
const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
:root {
  color-scheme: light;
  --bg: light-dark(#f5f6f8, #17181c);
  --elev-1: 0 1px 3px light-dark(rgba(0, 0, 0, 0.08), rgba(0, 0, 0, 0.4));
  /* 派生档:color-mix 套在 light-dark 外面(--fill-1 / --hover 全是这个形状) */
  --text: light-dark(#1f2328, #e6e8ec);
  --hover: color-mix(in srgb, var(--text) 9%, transparent);

  /* Q5 —— 反过来:color-mix 套在 light-dark **里面**。
     真实用例是 --danger-ring:浅态是 color-mix(… var(--danger) 75% …)、深态是字面 rgba。
     结构分析把这两个判成「不同形状」,但两边都是 <color>,所以 light-dark() 应当吃得下。
     吃得下的话,36 个暗色 token 里真正装不进 light-dark() 的就只剩 2 个。 */
  --danger: #cc3a2e;
  --danger-ring: light-dark(color-mix(in srgb, var(--danger) 75%, transparent), rgba(255, 138, 128, 0.95));

  /* Q6 —— 真·结构性差异的备选路子:CSS if()。
     --elev-3 两态的**几何**就不同(20px/56px vs 18px/52px),--brand-mark-shadow 深态比浅态
     多一层 1px 描边 —— 这两个换的不是颜色而是值的形状,light-dark() 按定义管不了。
     if() 换的是整个值,所以管得了。代价是需要一个 --dark 开关变量(和 color-scheme 并行维护,
     两套真值源)。这一问就是要看这条后路到底通不通。 */
  --dark: 0;
  --elev-3: if(style(--dark: 1): 0 18px 52px rgba(0, 0, 0, 0.55); else: 0 20px 56px rgba(30, 27, 75, 0.22));
}
/* 明暗只翻 color-scheme 这一个属性 —— 这三行是**全 skin 共用一份**的,
   不是每个 skin 各写一遍。这正是要验证的收益。 */
@media (prefers-color-scheme: dark) {
  :root:not([data-theme='light']) { color-scheme: dark; --dark: 1; }
}
:root[data-theme='dark'] { color-scheme: dark; --dark: 1; }
:root[data-theme='light'] { color-scheme: light; --dark: 0; }

#box { background: var(--bg); box-shadow: var(--elev-1); color: var(--text); }
#hov { background: var(--hover); }
#ring { background: var(--danger-ring); }
#elev { box-shadow: var(--elev-3); }
</style></head><body><div id="box">x</div><div id="hov">y</div><div id="ring">z</div><div id="elev">w</div></body></html>`

writeFileSync(join(dir, 'index.html'), HTML)
writeFileSync(
  join(dir, 'main.js'),
  `const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const w = new BrowserWindow({ show: false, width: 400, height: 300 })
  w.loadFile(${JSON.stringify(join(dir, 'index.html'))})
})`
)
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ld-probe', main: 'main.js' }))

const app = await electron.launch({
  args: [dir, '--no-sandbox'],
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }
})
const page = await app.firstWindow()
await page.waitForLoadState('domcontentloaded')

const probe = async (mode) => {
  await page.evaluate((m) => {
    if (m === 'auto') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = m
  }, mode)
  return page.evaluate(() => {
    const root = document.documentElement
    const box = document.getElementById('box')
    const cs = getComputedStyle(box)
    return {
      // Q1 / Q2:使用处的计算值
      background: cs.backgroundColor,
      boxShadow: cs.boxShadow,
      // Q3:从 :root 读自定义属性读回什么
      rawVar: getComputedStyle(root).getPropertyValue('--bg').trim(),
      // 派生档(color-mix 套 light-dark)
      hover: getComputedStyle(document.getElementById('hov')).backgroundColor,
      // Q5:color-mix 套在 light-dark 里面
      ring: getComputedStyle(document.getElementById('ring')).backgroundColor,
      // Q6:CSS if() 换整个值(含几何)
      elev3: getComputedStyle(document.getElementById('elev')).boxShadow
    }
  })
}

const chromium = await app.evaluate(() => process.versions.chrome)
const light = await probe('light')
const dark = await probe('dark')

// Q4:CSS if() 与 light-dark() 的特性检测
const support = await page.evaluate(() => ({
  lightDark: CSS.supports('color', 'light-dark(#fff, #000)'),
  cssIf: CSS.supports('background', 'if(style(--x: 1): red; else: blue)')
}))

console.log('Chromium         :', chromium)
console.log('CSS.supports     :', JSON.stringify(support))
console.log('')
console.log('── 浅态 ─────────────────────────────')
console.log('  Q1 background  :', light.background)
console.log('  Q2 box-shadow  :', light.boxShadow)
console.log('  Q3 读回 --bg   :', JSON.stringify(light.rawVar))
console.log('  派生 --hover   :', light.hover)
console.log('  Q5 danger-ring :', light.ring)
console.log('  Q6 elev-3      :', light.elev3)
console.log('── 深态 ─────────────────────────────')
console.log('  Q1 background  :', dark.background)
console.log('  Q2 box-shadow  :', dark.boxShadow)
console.log('  Q3 读回 --bg   :', JSON.stringify(dark.rawVar))
console.log('  派生 --hover   :', dark.hover)
console.log('  Q5 danger-ring :', dark.ring)
console.log('  Q6 elev-3      :', dark.elev3)
console.log('')

const ok = (label, cond) => console.log(`  ${cond ? '✅' : '❌'} ${label}`)
console.log('── 判据 ─────────────────────────────')
ok('Q1 自定义属性里的 light-dark() 会随明暗解析', light.background !== dark.background)
ok('Q2 阴影的颜色位也跟着翻', light.boxShadow !== dark.boxShadow)
ok('Q3 getPropertyValue 读回的是**未解析**的原文(§8 要改读法)', light.rawVar === dark.rawVar)
ok('派生档(color-mix 套 light-dark)跟着翻', light.hover !== dark.hover)
ok('Q5 color-mix 能当 light-dark 的参数(--danger-ring 不算结构差异)', light.ring !== dark.ring)
ok('Q6 CSS if() 能换整个值,含几何(--elev-3 / --brand-mark-shadow 的后路)', light.elev3 !== dark.elev3)

await app.close()
rmSync(dir, { recursive: true, force: true })
