// 掉落/摆动**过程中**,连接藤蔓的下端必须始终咬住面板顶边。
//
// 这条是用户实拍出来的回归:早先「绕按钮的圈」和「跨缝隙的那一段」画成一整条,
// 圈要抓在按钮上所以整株都不能动,而面板是往下掉的 —— 于是掉落途中接口当场断开。
// 现在拆成两段(bhang__crown 不动 / bhang__link 跟着拉伸),这个脚本守着它别再断。
//
// ⚠️ 量的是**面板的变换矩阵 translateY**,不是包围盒:摆落那版面板是转过的,
//    拿包围盒去算需要的拉伸量会被旋转带偏,读出来的误差全是假的。
// ⚠️ link 的关键帧数值就是这个脚本量出来的(前 30% 每 5% 一个停靠点)——
//    改动画时机之后必须重跑它重新取数,别照面板的关键帧手推:
//    两条曲线在关键帧**之间**的插值不一样,只对齐端点会差出 2~3px。
//
// 跑法:node e2e/tools/butler-hanger-frames.mjs(需要先 npm run build)

// 掉落/摆动过程中,连接茎的下端必须始终咬住面板顶边 —— 断开就是用户实拍到的那个 bug。
import { launchApp, openDrawer, sleep, clickPanelToggle } from '../harness.mjs'
import { defaultSeed } from '../seeds.mjs'
const M = await launchApp({ seed: defaultSeed(), dpr: 2 })
await openDrawer(M.page)
await sleep(900)
// 必须走真实设置界面切到「青藤铺满」—— 只改根元素的 data 属性不会让 React 渲染那几层
await M.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
await M.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
await M.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
await M.page.getByRole('radio', { name: '青藤铺满', exact: true }).click()
await sleep(300)
await M.page.locator('.perm-overlay[aria-label="设置"] .settings__x').click()
await M.page.waitForSelector('.perm-overlay[aria-label="设置"]', { state: 'detached', timeout: 8000 })
await sleep(600)

async function freeze(anim, ms) {
  await M.page.evaluate(({ anim, t }) => {
    const r = document.documentElement
    r.dataset.hangerAnim = ''
    void document.body.offsetWidth
    let st = document.getElementById('__f')
    if (!st) { st = document.createElement('style'); st.id = '__f'; document.head.appendChild(st) }
    // ⚠️ 茎的动画 2026-08-12 起挂在 `.bhang__link-stem`(内层)上,不是容器 —— 容器那层要留给
    //    别的形变。冻结的选择器漏了它的话,茎会照常跑完,量到的 k 全是 1。
    st.textContent = `.butler-drawer.is-open, .butler-drawer.is-open ~ .bhang__link .bhang__link-stem,
      .butler-drawer.is-open ~ .bhang__canopy {
      animation-play-state: paused !important; animation-delay: -${t}ms !important; }`
    void document.body.offsetWidth
    r.dataset.hangerAnim = anim
  }, { anim, t: ms })
  await sleep(90)
  return await M.page.evaluate(() => {
    // 直接读面板的变换矩阵取 translateY —— 摆动那版面板是转过的,包围盒的 top 不等于位移,
    // 拿包围盒算需要的拉伸量会被旋转带偏。
    const cs = getComputedStyle(document.querySelector('.butler-drawer'))
    const m = cs.transform.match(/matrix\(([^)]+)\)/)
    const ty = m ? parseFloat(m[1].split(',')[5]) : 0
    const l = document.querySelector('.bhang__link')
    const stem = document.querySelector('.bhang__link-stem')
    const lcs = getComputedStyle(stem)
    const lm = lcs.transform.match(/matrix\(([^)]+)\)/)
    const k = lm ? parseFloat(lm[1].split(',')[3]) : 1
    // 静止长度**现读**:它是两态的(工具条打开时缝 35.5 ⇒ 30.5,收起时 16.5 ⇒ 11.5)。
    // 写死 11.46 的话,工具条开着那一态量出来的"应该的 k"整整差 2.65 倍。
    return { ty: +ty.toFixed(2), k: +k.toFixed(3), op: +lcs.opacity, L0: +parseFloat(getComputedStyle(l).height).toFixed(2) }
  })
}
// 两态各量一遍 —— 缝的长度由项目工具条的开合决定(--butler-top 58 / 77),而茎的拉伸量是
// 按**自己的静止长度**换算的,同一套关键帧套不了两个长度。
for (const bar of ['open', 'closed']) {
  if (bar === 'closed') {
    await clickPanelToggle(M.page, '项目工具条')
    await sleep(500)
  }
  console.log(`\n══════ 工具条${bar === 'open' ? '打开' : '收起'} ══════`)
  for (const [anim, dur] of [['bounce', 620], ['sway', 860]]) {
    console.log(`\n── ${anim} ── 面板位移 ty / 现在的拉伸 k / 应该的 k / 误差(px)`)
    const rows = []
    let worst = 0
    let L0 = 0
    // 前段每 5% 一个停靠点(两条曲线在关键帧之间的插值不一样,只对齐端点会差出 2~3px)。
    for (let f = 0; f <= 1.0001; f += 0.05) {
      const r = await freeze(anim, Math.round(dur * f))
      L0 = r.L0
      const need = Math.max(0, (r.L0 + r.ty) / r.L0)
      const errPx = +((r.k - need) * r.L0).toFixed(2)
      if (r.op > 0.45) worst = Math.max(worst, Math.abs(errPx))
      rows.push({ f: +(f * 100).toFixed(0), need: +need.toFixed(3), k: r.k, errPx, op: r.op })
      console.log(`  ${String((f * 100).toFixed(0)).padStart(3)}%  ty=${String(r.ty).padStart(7)}  k=${String(r.k).padStart(6)}  应${String(need.toFixed(3)).padStart(6)}  误差${String(errPx).padStart(6)}  ${r.op.toFixed(2)}`)
    }
    console.log(`  → 静止长度 ${L0}px · 可见期间最大误差 ${worst.toFixed(2)}px  ${worst < 0.8 ? '✓ 咬住了' : '✗ 还差'}`)
    console.log('  建议关键帧(每 5% 一个,前段的插值差就是靠密度补的):')
    console.log('    ' + rows.map((r) => `${r.f}% { scaleY(${r.need.toFixed(3)}) }`).join('  '))
  }
}
await M.page.evaluate(() => document.getElementById('__f')?.remove())
await M.app.close()
