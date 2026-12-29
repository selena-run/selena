// 切项目时右侧 .html 预览「闪一下浅色」—— 用户 2026-09-03 在**像素 skin** 下报的。
//
// 为什么必须真跑、而且必须逐帧量:
//   · 这块浅色**不是**我们的样式表画的。`.editor__htmlview` 那枚 iframe 自己的底色是
//     `--preview-paper`(点阵档 #fff1e8),而那张纸**必须是浅色**(styles.css 6325 那段:
//     用户文档没设 background 时 Chromium 按黑字渲染,纸一暗就全黑吃黑)。所以"闪"的成因
//     只可能是**子文档那一帧还没交上来**,于是露出了 iframe 元素自己的底。
//   · 单测碰不到:那是 Chromium 合成器的时序,DOM 里什么都没变(`display:none` → 可见)。
//     只有"窗口截图 + 逐帧"才能把它变成数字。
//
// 判据:项目切换前后,预览矩形里**每一帧**都该是文档自己的深色。出现任何一帧浅色 = 闪。
// 靶子页面故意写死深底色(两个项目各一种,见下面 BG_A / BG_B),于是"浅"只可能来自我们这一侧。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/preview-switch-flash-probe.mjs
//   留现场:SELENA_E2E_KEEP=1 ...

import { writeFileSync } from 'fs'
import { join } from 'path'
import { api, check, eq, group, launchApp, ok, report, shot, sleep, until, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('切项目:.html 预览不该闪浅色(像素 skin)')

const P = projects()
// 深色靶子页。`background` 写在 <html> 上(不是只有 body),免得 body 之外那圈露出 iframe 的底
// —— 那样"浅"就成了页面自己的责任,断言会一直红着而 bug 根本不在我们这儿。
//
// ⚠️ 头上那段**故意卡住 300ms**。它不是为了造一个假 bug,而是把真实工况搬进来:用户那份
//    docs/architecture.html 是内联一大坨 SVG 的稿子,从"iframe 有了"到"第一帧画出来"本来就
//    是几百毫秒。靶子页秒开的话,浅纸只露 1~2 帧,探针的灵敏度就取决于这台机器今天快不快 ——
//    那种探针明天会静默地变绿。
// 两个项目的靶子页**底色不一样**(都深,但分得开)。PF9 那条"藏着的面板没盖住可见的那块"
// 只能靠这个区分:两边同色的话,盖住了看到的还是同一个深色 —— 实测那条断言当时对
// "去掉 visibility:hidden" 完全不敏感,原因就是这个。
const BG_A = '#101018' // rgb(16,16,24)
const BG_B = '#071c14' // rgb(7,28,20)
const RGB_A = { r: 16, g: 16, b: 24 }
const DARK = (marker, bg) => `<!doctype html>
<html lang="zh" style="background:${bg}">
  <head>
    <meta charset="utf-8" /><title>${marker}</title>
    <script>
      const t0 = Date.now()
      while (Date.now() - t0 < 300) {}
    </script>
  </head>
  <body style="margin:0;background:${bg};color:#e8e8f0">
    <div id="box" style="height:100vh">${marker}</div>
    <!-- 撑高 = 页面可滚。PF8 拿"滚到 400px 还在不在"当**用户看得见的那一半**判据:
         #run 说的是文档有没有重跑,滚动位置说的是"她翻到的地方还在不在"。 -->
    <div style="height:3000px"></div>
    <!-- 每次**文档执行**都换一个值 —— 用来分辨"藏起来再显示"到底是重新加载了(值变了)
         还是只是合成器补一帧(值不变)。这决定了修法能不能靠 iframe 的 load 事件。 -->
    <div id="run" style="display:none"></div>
    <script>
      document.getElementById('run').textContent = String(Date.now()) + ':' + String(Math.random()).slice(2, 8)
    </script>
  </body>
</html>
`
writeFileSync(join(P.dirA, 'dark.html'), DARK('DARK-A', BG_A))
writeFileSync(join(P.dirB, 'dark.html'), DARK('DARK-B', BG_B))
// 反向靶子:**一点样式都不设**的文档。Chromium 对这种文档按黑字渲染、而 iframe 的画布是
// 透明的 ⇒ 底下那张纸必须是浅色,否则黑字吃黑底。PF7 钉的就是这一条 —— 少了它,把纸改成
// "永远透明"这种最省事的错修法会一路绿着过去。
writeFileSync(join(P.dirA, 'bare.html'), '<!doctype html>\n<html><body><p id="box">BARE-TEXT</p></body></html>\n')

const M = await launchApp({
  // 逐帧分析的前提(harness 的 noThrottle 那段):后台窗口被判遮挡,rAF/合成掉到几 fps,
  // "没抓到闪"就毫无意义了。
  noThrottle: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    // 预览纸在哪套皮下都是浅色,判据(靶子页是深底,出现浅帧 = 闪)都成立。
    'selena-state.json': { version: 1, tabs: [], activeTabId: null, skinId: 'selena' }
  }
})
const page = M.page

await api(page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pA', 'pB'])))
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(800)

const editor = (pid) => `.editor[data-project="${pid}"]`
const frameOf = (pid) => page.frameLocator(`${editor(pid)} .editor__htmlview`)

/** 打开某个项目的「代码」tab 并把 dark.html 点开成预览。 */
async function openDarkPreview(pid) {
  if (!(await panelOpen(page, 'right'))) {
    await clickPanelToggle(page, '展开预览')
  }
  await page.locator('.tab--code').first().click()
  await page.waitForSelector(editor(pid), { timeout: 20_000 })
  const row = page.locator(`${editor(pid)} .ftree__row`, { hasText: 'dark.html' }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await page.waitForSelector(`${editor(pid)} .editor__htmlview`, { timeout: 15_000 })
  await until(async () => (await frameOf(pid).locator('#box').count()) === 1, {
    timeout: 20_000,
    label: `${pid} 的靶子页渲染出来了`
  })
}

const switchTo = (pid) => page.locator(`.ptabs [data-flip="${pid}"]`).click()

/**
 * 预览矩形的中心一小块,采一段时间。**采样循环整段跑在主进程里**(一次 evaluate),
 * 而不是每帧一次 IPC —— 后者的往返本身就有十几毫秒,量不出一段 200ms 的闪。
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

/** 感知亮度(Rec.709)。靶子页 #101018 ≈ 17;点阵档那张纸 #fff1e8 ≈ 246。 */
const lum = (s) => 0.2126 * s.r + 0.7152 * s.g + 0.0722 * s.b
/** 浅色的判线。深底 17 与奶白 246 之间留出极宽的余量 —— 这条线不该需要调。 */
const LIGHT = 110

function printSamples(samples, label) {
  const bright = samples.filter((s) => lum(s) > LIGHT)
  console.log(
    `      ${label}:${samples.length} 采样 / ${samples.at(-1)?.t ?? 0}ms(≈${Math.round(
      (samples.length / Math.max(1, samples.at(-1)?.t ?? 1)) * 1000
    )}/s),浅色帧 ${bright.length}`
  )
  // 只打变化点,一段切换通常就几档亮度。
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
async function previewRect(pid) {
  const box = await page.locator(`${editor(pid)} .editor__htmlview`).boundingBox()
  ok(box && box.width > 100 && box.height > 100, `${pid} 的预览有尺寸:${JSON.stringify(box)}`)
  return {
    x: Math.round(box.x + box.width / 2 - 8),
    y: Math.round(box.y + box.height / 2 - 8),
    width: 16,
    height: 16
  }
}

let rectA = null

await check('PF0', '前置:两个项目各自的 dark.html 都渲染成深色', async () => {
  await openDarkPreview('pA')
  rectA = await previewRect('pA')
  let px = null
  await until(
    async () => {
      px = (await samplePixels(rectA, 30))[0]
      return px && lum(px) <= LIGHT
    },
    { timeout: 20_000, label: `pA 预览中心是深色(现在 rgb(${px?.r},${px?.g},${px?.b}))` }
  )
  await switchTo('pB')
  await openDarkPreview('pB')
  const rectB = await previewRect('pB')
  let pb = null
  await until(
    async () => {
      pb = (await samplePixels(rectB, 30))[0]
      return pb && lum(pb) <= LIGHT
    },
    { timeout: 20_000, label: `pB 预览中心是深色(现在 rgb(${pb?.r},${pb?.g},${pb?.b}))` }
  )
})

await check('PF1', '前置:切走的那块面板是**藏起来**而不是卸载(常驻名额还没满)', async () => {
  eq(await page.locator(editor('pA')).count(), 1, '在 pB 里时 pA 的面板仍在 DOM 里')
  eq(await page.locator(`${editor('pA')}.is-hidden`).count(), 1, 'pA 的面板是 .is-hidden')
  eq(await page.locator(`${editor('pA')} .editor__htmlview`).count(), 1, 'pA 那枚 iframe 也还在')
})

await check('PF2', '★ 切回 pA:预览区一帧浅色都不该有', async () => {
  const run = samplePixels(rectA, 1400)
  await sleep(60)
  await switchTo('pA')
  const samples = await run
  const bright = printSamples(samples, '切回 pA')
  ok(samples.length >= 20, `采到足够的样本(${samples.length})`)
  eq(
    await page.locator(`${editor('pA')}.is-hidden`).count(),
    0,
    '切回来之后 pA 的面板确实可见了(否则这一轮量的是别的东西)'
  )
  eq(bright.length, 0, `没有浅色帧${bright.length ? `,最亮的一帧 rgb(${bright[0].r},${bright[0].g},${bright[0].b})` : ''}`)
})

await check('PF8', '★ 切走再切回:预览文档不该整份重跑(脚本、DOM、计时器都得活着)', async () => {
  // 用户报的是"闪一下浅色";查那一闪时顺手量出来的是更重的一条:**每次切项目预览都重新
  // 加载了一遍**。`#run` 每次文档执行换一个随机值 —— 切走再切回值变了 ⇒ 真的重跑了。
  //
  // 机制(2026-09-04 实测):`editorMountedIds` 是 **MRU 序**的(nextResident:刚用的排最前),
  // 于是每切一次项目那个数组就重排一次,React 按 key 去**移动 DOM 节点** —— 而 iframe 一旦
  // 被摘下来重新插进去,Chromium 必然重新导航(规范如此,和 display:none 无关)。所以下面
  // 那条"DOM 顺序"诊断和 `#run` 是同一件事的两面,一起打出来。
  const domOrder = () =>
    page.locator('.editor[data-project]').evaluateAll((els) => els.map((e) => e.dataset.project).join(','))
  const scrollY = (pid) => frameOf(pid).locator('#box').evaluate((el) => el.ownerDocument.defaultView.scrollY)
  const runOf = (pid) => frameOf(pid).locator('#run').textContent()

  // 页面**加载之后**才发生的改动。`#run` 证明"脚本没重跑",这一条证明"整棵 DOM 还是原来那棵"
  // —— 用户那份稿子里"展开了哪几个面板"就活在这种改动里。
  await frameOf('pA').locator('#box').evaluate((el) => {
    el.textContent = 'MUTATED-AFTER-LOAD'
  })
  await frameOf('pA').locator('#box').evaluate((el) => el.ownerDocument.defaultView.scrollTo(0, 400))
  await until(async () => (await scrollY('pA')) === 400, { timeout: 5000, label: 'pA 的预览滚到了 400px' })
  const before = await runOf('pA')
  const orderBefore = await domOrder()

  await switchTo('pB')
  await sleep(500)
  // ⚠️ 顺序必须在**切到别的项目那一刻**量。只比"切走前"和"切回来后"是量不到的:那两次都是
  //    pA 当前,MRU 序自然一样 —— 第一版就是这么写的,于是这条断言在修复前也是绿的。
  const orderDuring = await domOrder()
  await switchTo('pA')
  await sleep(800)

  const after = await runOf('pA')
  console.log(`      .editor 的 DOM 顺序:${orderBefore} →(在 pB 里)${orderDuring} → ${await domOrder()}`)
  console.log(`      #run:${before} → ${after}(${before === after ? '没重新执行' : '★ 重新执行了'})`)
  eq(orderDuring, orderBefore, '换了当前项目,常驻面板在 DOM 里的顺序也不该变(变了 = iframe 被重新挂接 = 必然重载)')
  eq(after, before, '子文档没有重新执行')
  eq(await frameOf('pA').locator('#box').textContent(), 'MUTATED-AFTER-LOAD', '加载之后改过的 DOM 还在')
  // 用户看得见的那一半:**她翻到的地方还在不在**。上面三条说的是"文档没重跑",这条说的是
  // "布局没被拆掉" —— 两件事,而且**分别有各自的修法**:前者靠 residentRenderOrder(渲染
  // 顺序稳定),后者靠 `.editor.is-hidden` 不再用 display:none(2026-09-04,实测表在那条
  // CSS 规则的注释里)。这条曾经只记录不判断,现在是判据。
  const back = await scrollY('pA')
  console.log(`      切回来之后 iframe 内的滚动位置:400 → ${back}`)
  eq(back, 400, 'iframe 里的滚动位置也留住了(display:none 会把布局连同它一起拆掉)')
  // 上面这条修好之后,"切回来"就**不会再有一次 load** —— 于是那张纸必须自己铺回来,不能
  // 挂在下一次 load 上等着。少了这一条,preview-paper.ts 里"再露面也要等 load"的写法会
  // 一路绿着,而 pdf 那枚(不带 sandbox)从此就是黑底黑字。
  eq(
    await page.locator(`${editor('pA')} .editor__htmlview.is-paper`).count(),
    1,
    '切回来之后那张纸自己铺回来了'
  )
})

// PF8 那条滚动断言是靠"藏起来的面板不再 display:none"成立的,而那个藏法是三条 CSS 属性
// 拼出来的 —— 每一条掉了都换来一个**不同的**坏法,而且都不吵。这一支就钉这三条。
await check('PF9', '★ 换掉 display:none 的代价一条都不许漏(布局 / 遮挡 / 淡入)', async () => {
  const geom = (pid) =>
    page.locator(editor(pid)).evaluate((el) => {
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      return { position: cs.position, visibility: cs.visibility, cv: cs.contentVisibility, w: Math.round(r.width) }
    })

  await switchTo('pA')
  await sleep(500)
  // ⚠️ 参照物是**容器**,不是"另一块面板当前项目时的宽度"。后者是第一版的写法,而它量不到
  //    东西:去掉 absolute 之后两块面板各拿一半 flex 份额 —— 两次测量对称地一起变窄,
  //    `shown.w === activeW` 照样成立。同 PF8 里 orderDuring 那个坑,一模一样的形状。
  const bodyW = await page.locator('.preview__body').evaluate((el) => Math.round(el.clientWidth))
  const activeW = (await geom('pA')).w
  ok(activeW > 100, `当前项目那块面板有正常宽度(${activeW}px / 容器 ${bodyW}px)`)

  // 切回来那一记淡入用事件抓,不用 getAnimations():带 `fill: both` 的动画跑完之后仍然留在
  // getAnimations() 里、currentTime 停在终点 —— 分不出"刚重播过"和"上辈子那次"。
  await page.locator(editor('pA')).evaluate((el) => {
    el.__pfAnim = []
    if (!el.__pfHooked) {
      el.__pfHooked = true
      el.addEventListener('animationstart', (e) => {
        if (e.target === el) el.__pfAnim.push(e.animationName)
      })
    }
  })

  await switchTo('pB')
  await sleep(500)
  const hidden = await geom('pA')
  const shown = await geom('pB')
  console.log(
    `      藏起来的那块:${JSON.stringify(hidden)};可见的那块宽 ${shown.w}px(容器 ${bodyW}px,当前项目时 ${activeW}px)`
  )
  // ① 不占位:少了 `position: absolute`,两块面板会各拿一半 flex 份额,可见的当场被挤窄。
  eq(shown.w, bodyW, '藏起来的面板不占版面(可见那块铺满容器)')
  // ④ 藏着的时候整棵子树**不参与布局**。这是 `content-visibility: hidden` 相对
  //    `visibility: hidden` 唯一多出来的东西,也是选它的全部理由 —— 常驻名额是 4 块,每块里
  //    坐着 Monaco + xterm + 文件树;只有 visibility:hidden 的话,拖一次 sash、拖一次窗口,
  //    看不见的那 3 块要跟着一帧一帧地各重排一遍。
  //
  //    ⚠️⚠️ **不能用 getBoundingClientRect 量**(试过,白试):查被跳过子树的几何**本身**会
  //       强制它排一次版 —— 实测藏着的那枚 iframe 在容器变宽后照样从 384 变成 1025,和只有
  //       visibility:hidden 时一模一样。观测行为吃掉了被观测的性质。
  //       改用 **ResizeObserver**:它是被动通知,不触发布局。实测(e2e/_cv-layout-lab 那次):
  //         content-visibility: hidden → 装上去 0 发、容器变宽 0 发、切回来可见才 1 发
  //         只有 visibility: hidden   → 装上去 1 发、容器一变再来 2 发
  //       两条路差得干干净净,而且方向对得上"到底有没有在排版"。
  const maxBtn = page.locator('.tabbar__max')
  eq(await maxBtn.count(), 1, '前置:右面板那颗「铺满 / 还原」在(这一条要靠它改容器宽度)')
  await page.locator(`${editor('pA')} .editor__htmlview`).evaluate((el) => {
    window.__pfRo?.disconnect()
    window.__pfRoN = 0
    window.__pfRo = new ResizeObserver(() => {
      window.__pfRoN++
    })
    window.__pfRo.observe(el)
  })
  await sleep(400)
  await maxBtn.click()
  await sleep(700)
  // 前置量的是**可见**那块:去查藏着那块的几何就会把上面那条 ⚠️ 犯一遍。
  const widened = (await geom('pB')).w
  await maxBtn.click()
  await sleep(700)
  const roHidden = await page.evaluate(() => window.__pfRoN)
  await switchTo('pA')
  await sleep(700)
  const roShown = await page.evaluate(() => window.__pfRoN)
  console.log(
    `      铺满右面板:可见那块 ${shown.w} → ${widened}px;藏着的那枚 iframe 收到的 ResizeObserver:` +
      `藏着期间 ${roHidden} 发,切回来之后 ${roShown} 发`
  )
  ok(widened > shown.w, `前置:容器真的变宽了(${shown.w} → ${widened}px),否则下面那条什么都没量`)
  eq(roHidden, 0, '藏着期间那棵子树一次布局都没做(ResizeObserver 一发没来)')
  ok(roShown > 0, `切回来之后它重新参与布局了(收到 ${roShown} 发)—— 否则上一条可能只是观察器没装上`)
  // ③ 淡入还在:原先白拿 "display:none → 可见会重播 animation";现在靠 `.is-hidden` 里的
  //    `animation: none`(名字 none → overlay-in 这次变化重新起一次)。
  //    读的就是上面 ④ 那次 `switchTo('pA')` —— 这一整支从头到尾只切回来一次,所以这里应该
  //    **正好一条**;多出来的话说明有人在别处又切了一次,那条断言同样该红。
  const fired = await page.locator(editor('pA')).evaluate((el) => (el.__pfAnim || []).join(','))
  eq(fired, 'overlay-in', `切回来时那记淡入重播了(实际:${fired || '(没有动画)'})`)

  // ② 不遮挡。`content-visibility: hidden` 只跳过**内容**,元素自己那身 `background: var(--panel)`
  //    照画;而藏起来的面板是定位元素,少了 `visibility: hidden` 就是一层底色盖住整块主区。
  //
  //    ⚠️⚠️ **必须在这个方向上量** —— 此刻 pA 可见、pB 藏着。反过来(pA 藏、pB 可见)这条
  //       永远是绿的,而且看着完全像"它压根不画":`.editor` 在 DOM 里按项目 id 排序
  //       (residentRenderOrder),绝对定位元素和 flex 项目**都按树序画** —— 藏着的那块排在
  //       前面时它画在下面,把它底色刷成大红整窗都不动一个像素。实测过,当时差点据此认定
  //       `visibility: hidden` 是多余的。所以这条只在"藏着的那块排在后面"时才有意义。
  //    ⚠️ 判据还必须**对准颜色**,不能只判"够不够深":点阵档的 --panel 是 #14142b(亮度 22)、
  //       靶子页 #101018(亮度 17),两个都远在 LIGHT 线以下。
  const px = (await samplePixels(rectA, 120))[0]
  const near = px && Math.abs(px.r - RGB_A.r) <= 3 && Math.abs(px.g - RGB_A.g) <= 3 && Math.abs(px.b - RGB_A.b) <= 3
  ok(near, `藏着的 pB 没盖住可见的 pA(预览中心 rgb(${px?.r},${px?.g},${px?.b}),该是 pA 那份靶子页 ${BG_A})`)
})

await check('PF3', '★ 再切去 pB:那一侧的预览同样不该闪', async () => {
  // 用 pA 那份矩形:两块面板的几何完全一样(同一格布局)。pB 此刻藏着,而藏着的面板里
  // `.editor__htmlview` 不参与布局(content-visibility: hidden),量不到有意义的矩形。
  const rectB = rectA
  const run = samplePixels(rectB, 1400)
  await sleep(60)
  await switchTo('pB')
  const samples = await run
  const bright = printSamples(samples, '切去 pB')
  ok(samples.length >= 20, `采到足够的样本(${samples.length})`)
  eq(bright.length, 0, `没有浅色帧${bright.length ? `,最亮的一帧 rgb(${bright[0].r},${bright[0].g},${bright[0].b})` : ''}`)
})

// ── 另外两条**必然换一枚新 iframe** 的路径 ───────────────────────────────────────
// 上面 PF2/PF3 走的是"面板还挂着,只是从 display:none 回到可见";而下面这两条是真的换了一枚
// iframe(重新加载),浅纸露出的时长 = 这份文档画出第一帧要多久。用户那份 docs/architecture.html
// 是内联一大坨 SVG 的稿子,几百毫秒起步 —— 这两条才是"看得清清楚楚的一闪"。
await check('PF5', '★ 面板冷挂载(常驻名额被淘汰 / 启动后第一次进项目):预览不该闪浅色', async () => {
  // reload 之后 editorMountedIds 是空的(App 的 state),再进「代码」tab = 一次真正的冷挂载:
  // 懒加载分块 → 恢复上次那个文件 → 要预览票 → 新 iframe 加载。这正是"切到一个面板已经被
  // 淘汰掉的项目"走的同一条路。
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await sleep(600)
  const run = samplePixels(rectA, 2500)
  await sleep(60)
  if (!(await panelOpen(page, 'right'))) {
    await clickPanelToggle(page, '展开预览')
  }
  await page.locator('.tab--code').first().click()
  const samples = await run
  const bright = printSamples(samples, '冷挂载')
  await until(async () => (await frameOf('pB').locator('#box').count()) === 1, {
    timeout: 20_000,
    label: '冷挂载最终渲染出来了(否则上面量的是一块空面板)'
  })
  eq(bright.length, 0, `没有浅色帧${bright.length ? `,最亮的一帧 rgb(${bright[0].r},${bright[0].g},${bright[0].b})` : ''}`)
})

await check('PF6', '★ 磁盘变了 → 切回来自动重载:换 iframe 的那一下也不该闪', async () => {
  // 在别的项目里待着时 `fs:changed` 只记一笔 staleRef,回到前台才 drain(editor/index.tsx 的
  // reshow effect)。若这个文件自己的 mtime 变了,`refreshFromDisk` 会 previewKey++ = 换一枚
  // 新 iframe —— 于是"切回项目"这一下同时也是一次重新加载。
  await switchTo('pA')
  await page.waitForSelector(`${editor('pA')} .editor__htmlview`, { timeout: 20_000 })
  await until(async () => (await frameOf('pA').locator('#box').count()) === 1, {
    timeout: 20_000,
    label: 'pA 的预览就位'
  })
  await switchTo('pB')
  await sleep(300)
  writeFileSync(join(P.dirA, 'dark.html'), DARK('DARK-A2', BG_A))
  await sleep(500) // 让 watcher 那一跳到达(此刻 pA 在后台,只会记一笔 staleRef)
  const run = samplePixels(rectA, 2500)
  await sleep(60)
  await switchTo('pA')
  const samples = await run
  const bright = printSamples(samples, '切回来顺带重载')
  await until(async () => (await frameOf('pA').locator('#box').textContent()) === 'DARK-A2', {
    timeout: 20_000,
    label: '确实重载成了新内容(否则这条量的不是重载那一下)'
  })
  eq(bright.length, 0, `没有浅色帧${bright.length ? `,最亮的一帧 rgb(${bright[0].r},${bright[0].g},${bright[0].b})` : ''}`)
})

await check('PF7', '★ 对侧闸:文档到位之后,那张浅纸必须**铺回来**', async () => {
  // 上面那批全在说"别太早铺纸";少了这一条,最省事的错修法(纸永远透明)会一路全绿。
  // 纸本身是 styles.css `.editor__htmlview` 那段的硬约束:文档没自己的 background 时
  // Chromium 按黑字渲染,纸一暗就全黑吃黑。
  //
  // ⚠️ 这一条**只能量计算样式,不能量像素** —— 2026-09-03 实测的一个反直觉事实:html 预览
  //    这枚 iframe 带 `sandbox="allow-scripts"`(不给 allow-same-origin)⇒ 不透明源 ⇒ 自己
  //    一个渲染 widget,而那个 widget 的基底色是**白的**。于是一份什么样式都不设的文档,
  //    把纸改成 transparent 之后量到的仍然是 rgb(255,255,255)(不是面板的深色,也不是
  //    #fff1e8 那张纸)。像素判据在这条路上天生不敏感 —— 实测那个错修法能骗过它。
  //    纸真正兜的是**另一半**:pdf 那枚不带 sandbox,以及注释里点过名的"哪天给某份稿子
  //    临时开 allow-same-origin"。所以这里钉的是机制:load 之后 `.is-paper` 在,而它带来
  //    的确实是那张浅纸。
  const row = page.locator(`${editor('pA')} .ftree__row`, { hasText: 'bare.html' }).first()
  await row.waitFor({ timeout: 20_000 })
  await row.click()
  await page.waitForSelector(`${editor('pA')} .editor__htmlview`, { timeout: 15_000 })
  await until(async () => (await frameOf('pA').locator('#box').textContent()) === 'BARE-TEXT', {
    timeout: 20_000,
    label: '没样式的靶子页渲染出来了'
  })
  eq(await page.locator(`${editor('pA')} .editor__htmlview.is-paper`).count(), 1, 'load 之后挂上了 is-paper')
  const both = await page.locator(`${editor('pA')} .editor__htmlview`).evaluate((el) => {
    const on = getComputedStyle(el).backgroundColor
    el.classList.remove('is-paper')
    const off = getComputedStyle(el).backgroundColor
    el.classList.add('is-paper')
    return { on, off }
  })
  eq(both.on, 'rgb(255, 241, 232)', '铺着纸时就是点阵档的 --preview-paper(#fff1e8)')
  eq(both.off, 'rgba(0, 0, 0, 0)', '摘掉 is-paper 就是透明 —— 空白那一段看到的是面板自己的底色')
})

await check('PF4', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await shot(page, 'preview-switch-flash')
await M.app.close()
report()
