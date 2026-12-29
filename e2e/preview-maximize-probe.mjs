// 右侧面板**铺满整块主区**(2026-09-04 用户要的:用满屏幕空间读文档,密集的架构图在半屏
// 面板里看不清)。
//
// ── 为什么必须真跑,单测钉不住 ────────────────────────────────────────────────
// 这一层的三条实现约束全是**几何 + 层叠**的,而那两样 jsdom 一个都不算:
//
//  ① **真的铺满了吗。** 判据是 `.pane--preview` 的矩形 === `.panes` 的矩形。CSS 里那条
//     `position:absolute; inset:0` 只有在**锚对了**(`.panes` 有 `position: relative`)
//     才成立 —— 锚错了它会一路往上找定位祖先,而那个 bug 在开壁纸的机器上才现形
//     (`.pane--preview` 的 backdrop-filter 会造包含块,magit 2026-08-14 被这条坑过)。
//     jsdom 的 getBoundingClientRect 恒回全 0,这条在那儿是永真的。
//
//  ② **没盖住标题栏。** 铺满层盖的是 `.panes`,不是整个窗口。写成 `fixed` 会把标题栏一起
//     盖掉,而那上面挂着项目切换和用量药丸 —— 表现是"标题栏不见了",不报错。
//     判据用 `elementFromPoint` 打标题栏中心:命中的必须还是标题栏那棵树。
//
//  ③ **magit / 待办仍然盖得住它。** z-index 那条静态断言在 styles.lint.test.ts 里
//     (`--z-maximized` < `--z-modal`),但"数字对"和"叠出来对"是两件事:层叠上下文一旦
//     被中间某个 transform / backdrop-filter 截断,z-index 再低也可能反过来赢。这里真开
//     一次 magit,拿 elementFromPoint 看主区中心到底是谁。
//
// 顺带钉一条**行为**:铺满时那根分隔条不该还在(拖了也只会改一个看不见的 flex 比例)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/preview-maximize-probe.mjs
//      (无头机器上:xvfb-run -a node e2e/preview-maximize-probe.mjs)

import './xvfb.mjs' // ⚠️ 必须第一个 import
import { check, eq, group, launchApp, ok, report, shot, until, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('右侧面板铺满')

const P = projects()
const M = await launchApp({ seed: defaultSeed({ 'projects.json': P.registry }) })

/** 主区、右侧面板、分隔条此刻的几何 + 铺满态。 */
const probe = () =>
  M.page.evaluate(() => {
    const box = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
    }
    const pane = document.querySelector('.pane--preview')
    return {
      panes: box('.panes'),
      preview: box('.pane--preview'),
      isMax: !!pane?.classList.contains('is-max'),
      pressed: document.querySelector('.tabbar__max')?.getAttribute('aria-pressed') ?? null,
      sashes: document.querySelectorAll('.pane__sash').length,
      // 2026-10-29:铺满时让高度的是项目工具条,右侧标签条常驻。
      toolbar: document.querySelectorAll('.projbar').length,
      // 标签条"看得见且点得着":有高度、不透明、正中那一点命中的是它自己(不是被别的盖住、
      // 也不是 pointer-events:none 让穿过去)。只验 DOM 在不在的话,旧版收起态也是全绿。
      tabbar: (() => {
        const el = document.querySelector('.pane--preview .tabbar')
        if (!el) return null
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return {
          h: Math.round(r.height),
          opacity: getComputedStyle(el).opacity,
          hit: !!hit?.closest('.pane--preview .tabbar')
        }
      })(),
      // 层叠:铺满之后,主区正中那一点命中的是谁?
      centerAt: (() => {
        const r = document.querySelector('.panes')?.getBoundingClientRect()
        if (!r) return null
        const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return el?.closest('.magit-overlay') ? 'magit'
          : el?.closest('.tasks-stage') ? 'tasks'
          : el?.closest('.pane--preview') ? 'preview'
          : el?.closest('.pane--chat') ? 'chat'
          : (el?.className ?? null)
      })()
    }
  })

await check('PM1', '展开右侧面板,常态下它只占右半边', async () => {
  await M.page.locator('.ptabs__tab', { hasText: '项目A' }).locator('.ptabs__pick').click()
  await clickPanelToggle(M.page, '展开预览')
  await until(async () => await M.page.locator('.pane--preview').count(), { label: '右侧面板出现' })
  const s = await probe()
  ok(s.preview.w > 100, `面板有实际宽度(${s.preview.w}px)`)
  // 常态:面板明显窄于主区(对话区占着另一半)。留 40px 余量,不去猜 chatFrac 的具体值。
  ok(
    s.preview.w < s.panes.w - 40,
    `常态下面板窄于主区(面板 ${s.preview.w} vs 主区 ${s.panes.w})`
  )
  eq(s.isMax, false, '还没铺满')
  eq(s.pressed, 'false', '按钮的 aria-pressed 是 false')
  eq(s.sashes, 1, '分隔条在')
  eq(s.toolbar, 1, '项目工具条在(默认开)')
  await shot(M.page, 'premax-normal')
})

await check('PM2', '点那颗按钮 ⇒ 面板矩形 === 主区矩形(锚对了才可能相等)', async () => {
  await M.page.locator('.tabbar__max').click()
  await until(async () => (await probe()).isMax, { label: '面板挂上 .is-max' })
  const s = await probe()
  // ⚠️ 逐边比,不只比面积:锚错到别的定位祖先时宽高可能碰巧接近,但 x/y 一定漂。
  eq(s.preview.x, s.panes.x, '左缘对齐主区')
  eq(s.preview.y, s.panes.y, '上缘对齐主区')
  eq(s.preview.w, s.panes.w, '宽度等于主区')
  eq(s.preview.h, s.panes.h, '高度等于主区')
  eq(s.pressed, 'true', 'aria-pressed 翻成 true')
  eq(s.sashes, 0, '铺满时分隔条整条不渲染(留着就是一根拖了没反应的条子)')
  eq(s.centerAt, 'preview', '主区中心命中的是预览面板')
  eq(s.toolbar, 0, '铺满时项目工具条收起')
  ok(s.tabbar && s.tabbar.h > 20, `标签条有高度(${s.tabbar?.h}px)`)
  eq(s.tabbar?.opacity, '1', '标签条不透明 —— 不再是"碰顶边才浮出"')
  eq(s.tabbar?.hit, true, '标签条正中点得着(鼠标没碰过顶边)')
  await shot(M.page, 'premax-maximized')
})

await check('PM3', '没盖住标题栏 —— 它盖的是 .panes,不是整个窗口', async () => {
  const hit = await M.page.evaluate(() => {
    const bar = document.querySelector('.titlebar')
    if (!bar) return { found: false }
    const r = bar.getBoundingClientRect()
    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return { found: true, inTitlebar: !!el?.closest('.titlebar'), tag: el?.tagName.toLowerCase() ?? null }
  })
  ok(hit.found, '找得到标题栏')
  ok(
    hit.inTitlebar,
    `标题栏中心命中的仍是标题栏那棵树(实为 <${hit.tag}>)—— 写成 position:fixed 会在这里红`
  )
})

await check('PM4', '双击标签条**空白处**也切;双击标签本身不切', async () => {
  // 先还原,好让这条从"没铺满"起步(它验的是双击能不能**切**,不是能不能关)。
  await M.page.locator('.tabbar__max').click()
  await until(async () => !(await probe()).isMax, { label: '先回到常态' })
  // ⚠️ 必须在还原**之后**量:还原会把项目工具条放回来,整块主区往下推一排,铺满态下量的 y
  //    会点到工具条上。
  await until(async () => (await probe()).toolbar === 1, { label: '工具条回来' })
  const bar = await M.page.locator('.pane--preview .tabbar').first().boundingBox()
  // 空白处 = 标签条右端、那颗按钮左边一点。标签从左边排,右端必是空白。
  const btn = await M.page.locator('.tabbar__max').boundingBox()
  await M.page.mouse.dblclick(Math.round(btn.x - 12), Math.round(bar.y + bar.height / 2))
  await until(async () => (await probe()).isMax, { label: '双击空白处铺满' })
  ok(true, '双击空白处铺满了')

  // 双击一枚**标签**:第一记单击会切标签,第二记不该再把面板还原。
  // 这是这个手势唯一真正的风险 —— 详见 App.tsx 那个 onDoubleClick 上的 ⚠️。
  const tab = M.page.locator('.pane--preview .tabbar .tab').first()
  await tab.dblclick()
  await M.page.waitForTimeout(250)
  eq((await probe()).isMax, true, '双击标签本身**不**改变铺满态(手势只认空白区)')
})

await check('PM5', '再点一次还原,面板缩回右半边、分隔条回来', async () => {
  await M.page.locator('.tabbar__max').click()
  await until(async () => !(await probe()).isMax, { label: '.is-max 摘掉' })
  const s = await probe()
  ok(s.preview.w < s.panes.w - 40, `缩回右半边(面板 ${s.preview.w} vs 主区 ${s.panes.w})`)
  eq(s.sashes, 1, '分隔条回来了')
  eq(s.pressed, 'false', 'aria-pressed 翻回 false')
  eq(s.toolbar, 1, '还原后项目工具条回来(铺满前是开着的)')
  await shot(M.page, 'premax-restored')
})

/** 回到「右侧开着、没铺满、工具条开着」。PM5b / PM5c 的断言中途红了也要走这一趟 —— 不然右侧停在
 *  关着的状态,PM6 找不到铺满按钮跟着红,而红的原因和 PM6 要验的东西毫无关系。 */
async function backToNormal() {
  if (!(await panelOpen(M.page, 'right'))) {
    await clickPanelToggle(M.page, '展开预览')
    await until(async () => await M.page.locator('.pane--preview').count(), { label: '右侧面板回来' })
  }
  if ((await probe()).isMax) {
    await M.page.locator('.tabbar__max').click()
    await until(async () => !(await probe()).isMax, { label: '还原' })
  }
  if (!(await panelOpen(M.page, 'toolbar'))) {
    await clickPanelToggle(M.page, '项目工具条')
    await until(async () => (await probe()).toolbar === 1, { label: '工具条放回来' })
  }
}

await check('PM5b', '铺满前工具条本来就收着 ⇒ 还原后仍然收着', async () => {
  try {
    await clickPanelToggle(M.page, '项目工具条')
    await until(async () => (await probe()).toolbar === 0, { label: '手动收起工具条' })
    await M.page.locator('.tabbar__max').click()
    await until(async () => (await probe()).isMax, { label: '铺满' })
    await M.page.locator('.tabbar__max').click()
    await until(async () => !(await probe()).isMax, { label: '还原' })
    await M.page.waitForTimeout(250)
    eq((await probe()).toolbar, 0, '没有被替他打开')
  } finally {
    // 收尾放进 finally(2026-11-07):原先收尾写在断言后面,断言一红就不收,工具条停在收着、
    // 面板可能停在铺满,PM5c 的「起点:工具条开着」跟着红 —— 红的原因和 PM5c 要验的无关。
    await backToNormal()
  }
})

// 2026-11-07(B8):铺满着、铺满前工具条开着,这时选「专注」—— 预设关掉右侧面板 ⇒ 铺满
// 结束 ⇒ 让位那条按记账把工具条当场放了回来,按钮写「自定」。jsdom 那份在
// usePanels.test.tsx;这里验的是真 App 里 effect 与 apply() 的先后真的是那个样子。
await check('PM5c', '铺满时选「专注」⇒ 预设说了算:工具条不被放回来;再开右侧、再还原,工具条仍收着', async () => {
  const btn = M.page.locator('.titlebar .layoutpick__btn')
  try {
    eq(await panelOpen(M.page, 'toolbar'), true, '起点:工具条开着')
    await M.page.locator('.tabbar__max').click()
    await until(async () => (await probe()).isMax, { label: '铺满' })
    eq(await panelOpen(M.page, 'toolbar'), false, '前提:铺满替他收了工具条')
    await btn.click()
    await M.page.locator('.layoutpick__menu').waitFor({ timeout: 5_000 })
    await M.page.locator('.layoutpick__menu [role="menuitemradio"]').filter({ hasText: '专注' }).first().click()
    await M.page.locator('.layoutpick__menu').waitFor({ state: 'detached', timeout: 5_000 })
    // 原 bug 是 layout effect 在**下一帧之前**就把工具条放回来;等足一段再读,别抢在它前面读到假绿。
    await M.page.waitForTimeout(400)
    const s = await probe()
    eq(await panelOpen(M.page, 'toolbar'), false, '工具条仍收着(按钮上的 data-panel-toolbar)')
    eq(s.toolbar, 0, '工具条仍收着(DOM 里没有 .projbar)')
    eq(await panelOpen(M.page, 'right'), false, '右侧面板关了')
    eq(await btn.getAttribute('aria-label'), '布局:专注', '按钮写「专注」,不是「自定」')
    // 铺满偏好没被预设动过 ⇒ 再开右侧是直接铺满着出来;还原之后工具条是预设定下的「收」。
    await clickPanelToggle(M.page, '展开预览')
    await until(async () => (await probe()).isMax, { label: '右侧以铺满态回来' })
    await M.page.locator('.tabbar__max').click()
    await until(async () => !(await probe()).isMax, { label: '还原' })
    await M.page.waitForTimeout(250)
    eq(await panelOpen(M.page, 'toolbar'), false, '还原后工具条没被替他打开')
  } finally {
    await backToNormal()
  }
})

// ⚠️ **这条必须排最后**:magit 一开就整个盖住主区,后面任何一条要点标签条的断言都会被它
//    挡住(Playwright 报 "intercepts pointer events")。第一版探针把它放在中间,PM5/PM6 就
//    是这么红的 —— 而且红的原因和被测的东西毫无关系。
await check('PM6', 'magit 仍然盖得住铺满的面板(z-index 数字对 ≠ 叠出来对)', async () => {
  await M.page.locator('.tabbar__max').click()
  await until(async () => (await probe()).isMax, { label: '铺满' })
  // 不猜键位:走主进程的命令通道(和 M-x 同一条路),它不挑焦点。
  await M.page.evaluate(() => window.api.shortcuts.runCommand('git-branch'))
  await until(async () => (await probe()).centerAt === 'magit', { label: 'magit 盖上来', timeout: 15_000 })
  const s = await probe()
  eq(s.centerAt, 'magit', '铺满状态下 magit 仍然在最上面')
  eq(s.isMax, true, 'magit 不动铺满这一位(两者互不干涉)')
  await shot(M.page, 'premax-magit-over')
})

await report()
await M.app.close()
