// html 预览**换文件**那一下:地址要跟上、跳转环要走得动、而且不许白闪一下。
//
// 用户 2026-09-09 报的三条,是同一处代码的三个面:
//   1. 点 index.html 里指向另一份文件的链接,顶部地址还写着 index.html;
//   2. 后退 / 前进时颜色有时会变成浅色(当前是深色主题);
//   3. 从 index 点进架构图,← 回得到 index,→ 却进不去架构图。
//
// ── 第 2 条:量出来的结论和当初的猜测**不一样**,原样记在这儿 ──────────────────
// 猜的是:「换一枚 iframe」= 一枚全新的 frame,在子文档交出第一帧之前没有内容可显示,
// 露出来的是那块白(styles.css `.editor__htmlview` 那段记的 PF7:不透明源那个渲染 widget
// 的基底色是白的);改成「只换 src」走同一枚 frame 的导航就没有那段白。
//
// **实测两者一模一样。** 2026-09-09 在这支探针上做了变异验证(把 doOpen 里那句收成"只有
// 同一个文件才换 key",再改回无条件换,各跑一轮):
//   · 深色主题下**两种都是 0 帧浅色** —— 那段空白露的是面板自己的深底 rgb(31,33,38)
//     (iframe 元素的 background 是 transparent,而 `color-scheme: dark` 从 `:root` 一路
//     继承到它身上,于是新文档那一段的画布也是深的);
//   · 主题是 `auto` 而 OS 是浅色时,**两种都是 ~234ms 的纯白**(rgb(255,255,255))——
//     那是继承来的 `color-scheme: light`,和换不换元素毫无关系。
// 所以 NF1/NF2 里那条"0 帧浅色"**不是**第 2 条的回归闸(它在修之前就是绿的),它守的是
// 另一件事:别有人把那张浅纸提前铺上、或者把 iframe 的 transparent 底改回浅色。
// 第 2 条真正修掉的那一半在 **NF4**:同一份文档里前后跳原先会整份重开一遍。
//
// 判据:换文件的整段过程里,预览矩形的**每一帧**都该是文档自己的深色。任何一帧浅色 = 闪。
// 靶子页故意写死深底色(两份各一种,分得开),于是"浅"只可能来自我们这一侧。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/preview-nav-flash-probe.mjs
//   留现场:SELENA_E2E_KEEP=1 ...

import { writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, report, sleep, until, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('html 预览换文件:地址跟上、环走得动、不许白闪')

const P = projects()

// 两份深色靶子页,`a.html` 里有一条指向 `b.html` 的链接。
//
// ⚠️ 头上那段**故意卡住 300ms**。它不是为了造一个假 bug,而是把真实工况搬进来:用户那份
//    architecture 的稿子是内联一大坨 SVG 的,从"iframe 有了"到"第一帧画出来"本来就是几百
//    毫秒。靶子页秒开的话白帧只露 1~2 帧,探针的灵敏度就取决于这台机器今天快不快 ——
//    那种探针明天会静默地变绿。
// ⚠️ `background` 写在 `<html>` 上(不止 body),免得 body 之外那圈露出 frame 的基底色 ——
//    那样"浅"就成了页面自己的责任,断言会一直红着而 bug 根本不在我们这儿。
const BG_A = '#101018' // rgb(16,16,24)
const BG_B = '#071c14' // rgb(7,28,20)
const DARK = (marker, bg, extra = '') => `<!doctype html>
<html lang="zh" style="background:${bg}">
  <head>
    <meta charset="utf-8" /><title>${marker}</title>
    <script>
      const t0 = Date.now()
      while (Date.now() - t0 < 300) {}
    </script>
  </head>
  <body style="margin:0;background:${bg};color:#e8e8f0">
    <div id="box" style="height:60vh">${marker}</div>
    ${extra}
    <h2 id="sec-9" style="margin-top:1600px">第九节</h2>
    <div style="height:2000px"></div>
    <!-- 每次**文档执行**都换一个值 —— 用来分辨"是一次真的重新加载"还是"只补了一帧"。 -->
    <div id="run" style="display:none"></div>
    <script>
      document.getElementById('run').textContent = String(Date.now()) + ':' + String(Math.random()).slice(2, 8)
    </script>
  </body>
</html>
`
writeFileSync(
  join(P.dirA, 'a.html'),
  DARK(
    'DARK-A',
    BG_A,
    // 两条链接:一条光跳文件,一条带 `#` —— 后者钉的是"那一跳带的锚点活过这次导航"。
    '<p><a id="to-b" href="b.html">去 B</a></p>\n    <p><a id="to-b-sec" href="b.html#sec-9">去 B 的第九节</a></p>'
  )
)
writeFileSync(
  join(P.dirA, 'b.html'),
  DARK(
    'DARK-B',
    BG_B,
    // **同一份文件里**的锚点 —— NF4 靠它在一份文档里造出两个位置(那一档不该有任何导航)。
    '<p><a id="to-sec" href="#sec-9">去第九节</a></p>'
  )
)

const M = await launchApp({
  // 逐帧分析的前提(harness 的 noThrottle 那段):后台窗口被判遮挡,rAF/合成掉到几 fps,
  // "没抓到闪"就毫无意义了。
  noThrottle: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    // ⚠️ **`theme` 必须显式钉成 dark**,这是用户报第 2 条时的处境("当前是深色主题")。
    //    'auto' 在 xvfb 下跟的是**浅色** OS ⇒ `:root` 上是 `color-scheme: light`,而那个属性
    //    是**继承**的、一路继承到 iframe 元素上 —— 于是那枚 frame 在新文档画出第一帧之前
    //    露的是纯白。种成 auto 的话这支探针量的是浅色主题下的行为,而那不是用户的处境。
    'selena-state.json': { version: 1, tabs: [], activeTabId: null, theme: 'dark' }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pA'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)

const editor = '.editor[data-project="pA"]'
const frame = () => page.frameLocator(`${editor} .editor__htmlview`)
/** 外壳上的 `data-doc-path` = 「这块面板此刻在看哪份文件」(跳转环的采集点,也是顶部地址那一份)。 */
const docPath = () => page.locator(`${editor} .editor__htmlzoom`).getAttribute('data-doc-path')
const runId = () => frame().locator('#run').textContent()

/** 打开某个文件并等它在 iframe 里画出来。 */
async function openPreview(name, marker) {
  const row = page.locator(`${editor} .ftree__row`, { hasText: name }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await page.waitForSelector(`${editor} .editor__htmlview`, { timeout: 15_000 })
  await until(async () => (await frame().locator('#box').textContent()) === marker, {
    timeout: 20_000,
    label: `${name} 在 iframe 里画出来了`
  })
}

/**
 * 预览矩形的中心一小块,采一段时间。**采样循环整段跑在主进程里**(一次 evaluate),
 * 而不是每帧一次 IPC —— 后者的往返本身就有十几毫秒,量不出一段 200ms 的闪。
 * (和 preview-switch-flash-probe.mjs 里那份是同一段;两支探针问的是**不同的**成因,
 *  共用一个工具文件不值得为它多开一个模块。)
 */
const samplePixels = (rect, ms) =>
  M.app.evaluate(
    async ({ BrowserWindow }, arg) => {
      const w = BrowserWindow.getAllWindows()[0]
      const out = []
      const t0 = Date.now()
      while (Date.now() - t0 < arg.ms) {
        const img = await w.webContents.capturePage(arg.rect)
        const b = img.toBitmap() // BGRA
        let r = 0
        let g = 0
        let bl = 0
        for (let i = 0; i < b.length; i += 4) {
          bl += b[i]
          g += b[i + 1]
          r += b[i + 2]
        }
        const n = b.length / 4 || 1
        out.push({ t: Date.now() - t0, r: Math.round(r / n), g: Math.round(g / n), b: Math.round(bl / n) })
      }
      return out
    },
    { rect, ms }
  )

/** 感知亮度(Rec.709)。靶子页 #101018 ≈ 17;frame 的基底白 = 255。 */
const lum = (s) => 0.2126 * s.r + 0.7152 * s.g + 0.0722 * s.b
/** 浅色的判线。深底 17 与纯白 255 之间留出极宽的余量 —— 这条线不该需要调。 */
const LIGHT = 110

function printSamples(samples, label) {
  const bright = samples.filter((s) => lum(s) > LIGHT)
  console.log(
    `      ${label}:${samples.length} 采样 / ${samples.at(-1)?.t ?? 0}ms(≈${Math.round(
      (samples.length / Math.max(1, samples.at(-1)?.t ?? 1)) * 1000
    )}/s),浅色帧 ${bright.length}`
  )
  let prev = null
  for (const s of samples) {
    const l = Math.round(lum(s))
    if (prev !== null && Math.abs(l - prev) < 8) continue
    prev = l
    console.log(`        +${String(s.t).padStart(4)}ms  lum=${String(l).padStart(3)}  rgb(${s.r},${s.g},${s.b})`)
  }
  return bright
}

/** 采样矩形:预览 iframe 的正中一小块(整数 DIP,和 getBoundingClientRect 同一坐标空间)。 */
async function previewRect() {
  const box = await page.locator(`${editor} .editor__htmlview`).boundingBox()
  ok(box && box.width > 100 && box.height > 100, `预览有尺寸:${JSON.stringify(box)}`)
  return {
    x: Math.round(box.x + box.width / 2 - 8),
    y: Math.round(box.y + box.height / 2 - 8),
    width: 16,
    height: 16
  }
}

let rect = null

await check('NF0', '前置:a.html 渲染成深色,而且那座桥活着', async () => {
  // 右侧面板可能是收起来的(默认布局)—— 收着的时候那排 tab 压根不在 DOM 里。
  if (!(await panelOpen(page, 'right'))) {
    await clickPanelToggle(page, '展开预览')
  }
  await page.locator('.tab--code').first().click()
  await page.waitForSelector(editor, { timeout: 20_000 })
  await openPreview('a.html', 'DARK-A')
  rect = await previewRect()
  let px = null
  await until(
    async () => {
      px = (await samplePixels(rect, 30))[0]
      return px && lum(px) <= LIGHT
    },
    { timeout: 20_000, label: `预览中心是深色(现在 rgb(${px?.r},${px?.g},${px?.b}))` }
  )
  // 属性在不在 = 注进去那段桥脚本报过话没有(整段在 shared/preview-bridge.ts)。下面每一条
  // 都建立在它之上 —— 桥没活的话跨文件那一跳压根不会被拦下来,而那种失败该在这儿说清楚。
  await until(
    async () => (await page.locator(`${editor} .editor__htmlzoom[data-doc-anchor]`).count()) === 1,
    { timeout: 15_000, label: '桥报过第一条位置(外壳上出现了 data-doc-anchor)' }
  )
  eq(await docPath(), 'a.html', '外壳指着 a.html')
})

await check('NF1', '★ iframe 里点指向另一份文件的链接:地址跟着换,而且**一帧浅色都没有**', async () => {
  // 用户报的第 1 条 + 第 2 条。这一跳在修之前是 iframe **自己**跳走的:画面是对的,但外面
  // 那层(顶部地址、文件树选中、跳转环)全停在 a.html 上 —— 静默,没有任何报错。
  const before = await runId()
  // 给这枚 iframe 元素盖个戳 —— 只是诊断:打出来"换文件到底换没换元素"。**不当断言**,
  // 因为逐帧量下来两种走法的画面一模一样(见文件头那段变异验证)。
  await page.locator(`${editor} .editor__htmlview`).evaluate((el) => {
    el.dataset.nfStamp = 'same-element'
  })
  const run = samplePixels(rect, 1800)
  await sleep(60)
  await frame().locator('#to-b').click()
  await until(async () => (await docPath()) === 'b.html', { timeout: 20_000, label: '外壳换成了 b.html' })
  console.log(
    `      换文件之后那枚 iframe:${
      (await page.locator(`${editor} .editor__htmlview[data-nf-stamp]`).count()) === 1
        ? '还是原来那一枚(只改了 src)'
        : '★ 被换掉了(一枚全新的 frame)'
    }`
  )
  await until(async () => (await frame().locator('#box').textContent()) === 'DARK-B', {
    timeout: 20_000,
    label: 'b.html 画出来了'
  })
  const samples = await run
  const bright = printSamples(samples, '点链接跨文件')
  ok(samples.length >= 20, `采到足够的样本(${samples.length})`)
  ok((await runId()) !== before, '确实是一次真的导航(#run 换了值),不是原地没动')
  eq(
    bright.length,
    0,
    `没有浅色帧${bright.length ? `,最亮的一帧 rgb(${bright[0].r},${bright[0].g},${bright[0].b})` : ''}`
  )
})

await check('NF2', '★ 跳转环跨文件走得动:← 回 a.html,→ 再回 b.html(两趟都不许闪)', async () => {
  // 用户报的第 3 条。工具条上那两颗箭头和 ⌥, / ⌥. 是同一个函数(App 的 jumpStep)。
  // 工具条上那一簇是**三颗**:← / 🕐(走过的位置)/ →(jump-nav.tsx)。环两头都空时整簇不画,
  // 所以这一条本身也顺带钉住"跨文件那一跳真的入了环"。
  const nav = page.locator(`${editor} .jumpnav button`)
  await until(async () => (await nav.count()) === 3, { timeout: 15_000, label: '工具条上那一簇箭头出现了' })

  const runA = samplePixels(rect, 1800)
  await sleep(60)
  await nav.first().click()
  await until(async () => (await docPath()) === 'a.html', { timeout: 20_000, label: '← 回到了 a.html' })
  const brightBack = printSamples(await runA, '← 回 a.html')
  eq(brightBack.length, 0, '后退那一趟没有浅色帧')

  const runB = samplePixels(rect, 1800)
  await sleep(60)
  await nav.last().click()
  await until(async () => (await docPath()) === 'b.html', {
    timeout: 20_000,
    label: '→ 又进得去 b.html(修之前这一步进不去 —— 那一跳压根没入环)'
  })
  const brightFwd = printSamples(await runB, '→ 回 b.html')
  eq(brightFwd.length, 0, '前进那一趟没有浅色帧')
})

await check('NF3', '★ 链接带的 `#` 活过这次导航 —— 落到那一节上,不是停在文档开头', async () => {
  // 拦下点击、换成一次正常的"打开这份文件"之后,那个 `#sec-9` 就不再由浏览器自己兑现了 ——
  // 它必须由桥的父侧存住、在新那份文档报第一条话时补一条 goto(html-doc-bridge 的 landRef)。
  await openPreview('a.html', 'DARK-A')
  await until(
    async () => (await page.locator(`${editor} .editor__htmlzoom[data-doc-anchor]`).count()) === 1,
    { timeout: 15_000, label: '桥又活了' }
  )
  await frame().locator('#to-b-sec').click()
  await until(async () => (await docPath()) === 'b.html', { timeout: 20_000, label: '换到了 b.html' })
  await until(
    async () => {
      const y = await frame()
        .locator('#box')
        .evaluate((el) => el.ownerDocument.defaultView.scrollY)
      return y > 200
    },
    { timeout: 20_000, label: 'b.html 滚到了第九节(不是停在 0)' }
  )
})

await check('NF4', '★ **同一份文档**里前后跳:一次导航都不该发生(用户报的第 2 条的另一半)', async () => {
  // restoreSite 原先是无条件 `openFile` ⇒ 同一份文档里的两处之间跳来跳去也整份重开一遍
  // (「代码」tab 那块每次打开都换一枚 iframe = 一次真的重新加载:滚动位置、页面里的
  // JS 状态、计时器全清零)。而那两处的差别只是"哪一节",本来一次导航都不需要 ——
  // 位置由 goto 那条路负责。修法是"已经摊在眼前的那份文档不再 open 一遍"(jump-sites 的
  // showingSite)。判据用 `#run`:值没换 = 文档没重跑 = 一次导航都没发生。
  //
  // 造两个位置:此刻在 b.html 的第九节(NF3 落下来的),再点一条**同文件内**的锚点链接
  // —— 桥把那一下报成 `nav: true`,父侧于是把"离开前那一处"押进环。然后 ← 回去。
  await frame()
    .locator('#box')
    .evaluate((el) => el.ownerDocument.defaultView.scrollTo(0, 0))
  await frame().locator('#to-sec').click()
  await until(
    async () =>
      (await page.locator(`${editor} .editor__htmlzoom`).getAttribute('data-doc-anchor')) === 'sec-9',
    { timeout: 15_000, label: '桥报上来"我在 sec-9"(同文件锚点跳转入了环)' }
  )
  const before = await runId()
  const nav = page.locator(`${editor} .jumpnav button`)
  const run = samplePixels(rect, 1200)
  await sleep(60)
  await nav.first().click() // ← 回到同一份文档里的上一处
  const samples = await run
  const bright = printSamples(samples, '同一份文档里 ←')
  eq(await docPath(), 'b.html', '还在同一份文件上')
  eq(await runId(), before, '文档没有重新执行(值一换就说明白白重新导航了一次)')
  eq(bright.length, 0, '同一份文档里的跳转当然也不该有浅色帧')
})

process.exit(report() ? 0 : 1)
