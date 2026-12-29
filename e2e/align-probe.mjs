// 标签条与它下面那块内容的**左缘对不对齐**。
//
// 用户 2026-08-12 报的:「代码/待办/预览 tab 与下方内容左边缘没对齐」。根子是 `.tabbar` 的
// 左内边距(6px)和 `.pane__body` 的左槽(16px)是两个独立写下的数 —— 实测差 10px:
//
//     .tabbar            +0     ← 面板左缘取 0
//     tab 盒子           +6     ← 激活标签那圈描边停在这儿
//     tab 图标           +17
//     .pane__body        +0(padding-left 16px)
//     编辑器卡片/待办/预览 +16    ← 内容真正开始的地方
//
// 为什么值得留一支探针:CSS 里那两个数**离得很远**(6470 行上下 vs 6700 行上下),谁改一处
// 都不会想起另一处,而歪 10px 是那种"看着不舒服但说不出哪儿不对"的毛病 —— 没有量尺就只能
// 靠眼睛,而眼睛在 review 里是不出勤的。
//
// 判据是**盒子的左缘**(getBoundingClientRect().left),不是类名、不是 computed padding:
// 后两者对了而位置没跟上(被别的规则盖掉、盒模型算错)照样是歪的。容差 1px —— 内容卡片
// 自己带 1px 描边,而"描边算不算在内"这件事在两个方向上都不该让断言变红。
//
// ⚠️ 2026-08-21:右侧「代码/文件」面板的这条等式被**故意**打破了 —— 见 styles.css
//    「Preview pane」那段:`.preview__body` 改成 `padding: 0`(右侧装的是整块界面不是卡片,
//    留 16px 白边等于把窗口边缘让出去,html 预览的正文/文件树都被裁窄一截,这是用户同一天
//    按截图指出的另一个问题)。从那次改动起,右侧内容**理应**贴到面板边缘(0),不再跟
//    标签左缘(16)对齐 —— AL1 因此改验"贴边",别再验一个已经被有意打破的等式;
//    对话那条(AL3)的内容仍然留在 16px 的槽里,没有跟着变,照旧验等式。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/align-probe.mjs

import { launchApp, api, group, check, report, ok, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('标签条与内容的左缘')

const P = projects()
const TABS = [
  {
    id: 't1',
    title: '对话 1',
    model: '',
    effort: 'medium',
    mode: 'manual',
    projectId: 'pA',
    sessionId: null,
    log: []
  }
]

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    // 右侧那条要有「代码」这个固定标签才量得到。
    // (从前这儿还有「待办」一档,G 组 2026-08-18 拆走了 —— 见下面 AL2 的位置。)
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1' }
  }
})
// 「已打开的项目」是渲染层的 localStorage 状态,起来后写一次再刷新(同 offline.mjs 的做法)。
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await clickPanelToggle(M.page, '展开预览')
await M.page.waitForSelector('.pane--preview .tabbar .tab', { timeout: 15_000 })
await sleep(600)

/**
 * 一块面板里:标签盒子的左缘、内容的左缘,都换算成"离面板左缘多少"。
 *
 * 「内容的左缘」取的是**滚动区的 padding box 左缘**(`.pane__body` 的 rect.left + padding-left)——
 * 那才是内容真正开始的地方。⚠️ 别拿 `.pane__body` 自己的 rect.left:那是 **border box**,
 * 等于面板左缘、永远是 +0,拿它当基准会得出"标签歪了 16px"的结论,而实际歪的是这条判据
 * (第一版就这么栽了一次)。
 *
 * `contentSel` 是可选的第二道:那一档里真有一块看得见的卡片(编辑器 / 待办)时,连它一起验 ——
 * padding 对了而卡片自己带 margin 的话,人眼看到的仍然是歪的。
 */
const gaps = (paneSel, contentSel) =>
  api(
    M.page,
    ([pSel, cSel]) => {
      const L = (el) => (el ? el.getBoundingClientRect().left : null)
      const pane = document.querySelector(pSel)
      if (!pane) return null
      const base = L(pane)
      const bar = pane.querySelector('.tabbar')
      const tab = bar?.querySelector('.tab')
      const body = pane.querySelector('.pane__body')
      const pad = body ? parseFloat(getComputedStyle(body).paddingLeft) || 0 : null
      const card = cSel ? pane.querySelector(cSel) : null
      const rel = (v) => (v === null || v === undefined ? null : Math.round((v - base) * 100) / 100)
      return {
        tab: rel(L(tab)),
        content: body && pad !== null ? rel(L(body) + pad) : null,
        card: rel(L(card)),
        what: card?.className ?? null
      }
    },
    [paneSel, contentSel]
  )

/** 差多少算齐。1px:内容卡片自带 1px 描边(见文件头)。 */
const TOL = 1

const near = (g, label) => {
  if (!g) return ok(false, `${label}:量不到那块面板`)
  if (g.tab === null || g.content === null) return ok(false, `${label}:量不到(tab=${g.tab} 内容=${g.content})`)
  const d = Math.round((g.tab - g.content) * 100) / 100
  ok(Math.abs(d) <= TOL, `${label}:标签左缘 +${g.tab} vs 内容左缘 +${g.content}(差 ${d}px,容差 ${TOL})`)
  if (g.card === null) return
  const dc = Math.round((g.tab - g.card) * 100) / 100
  ok(Math.abs(dc) <= TOL, `${label}:标签左缘 +${g.tab} vs 那块卡片 +${g.card}(差 ${dc}px)`)
}

await check('AL1', '★ 右侧面板「代码」:内容贴着面板左缘(2026-08-21 起故意不再跟标签左缘对齐)', async () => {
  await M.page.locator('.pane--preview .tab--code').first().click()
  await M.page.waitForSelector('.pane--preview .editor', { timeout: 20_000 })
  await sleep(400)
  const g = await gaps('.pane--preview', '.editor')
  if (!g) return ok(false, '代码:量不到那块面板')
  if (g.content === null) return ok(false, `代码:量不到内容左缘(content=${g.content})`)
  // `.preview__body` 的 16px padding 已经在这次改动里去掉了,内容(.pane__body 的 padding
  // box)理应贴着面板边缘 = +0,不是 +16。给 1px 容差(同文件头理由)。
  ok(Math.abs(g.content) <= TOL, `代码:内容左缘 +${g.content}(该贴边 +0)`)
  if (g.card === null) return
  ok(Math.abs(g.card) <= TOL, `代码:那块卡片(.editor)左缘 +${g.card}(该贴边 +0)`)
})

// AL2 原本量「右侧面板「待办」」那一档。**G 组(2026-08-18)把待办从这条标签条上拆走了** ——
// 它现在是铺满主区的 `.tasks-stage`,和标签条一点关系都没有,这条断言的对象已经不存在。
// 刻意不改写成"量新那一层的左缘":那一层是 `inset: 0` 铺满,上面根本没有标签条要对齐。

// 两条标签条共用同一个 `.tabbar`,所以修好一边另一边只可能是**一起**对或一起歪 ——
// 这条钉的就是"别拿 `.pane--preview .tabbar` 去偷偷只修右边那条"。
await check('AL3', '★ 对话那条标签条也照同一条规矩(两条共用 .tabbar,别只修一边)', async () => {
  near(await gaps('.pane--chat', null), '对话')
})

// ⚠️ `report()` **不收摊子** —— 它只打印。2026-08-18 第一次真跑全量时这支挂死了 21 分钟:
//    断言全绿、汇总也打印了,但 Electron 的连接还挂在事件环上,node 永不退出。而在此之前
//    它从没被自动跑过(不在旧 `e2e:all` 那 21 支里),所以没人看见。
//    同一形状的还有 composer-big / phone-newproj / preview-htmlpick 三支,一起补的。
//    现在由 invisible-probe 的 IV9 守着:探针里必须有能让进程终止的收尾。
report()
await M.app.close()
process.exit(process.exitCode ?? 0)
