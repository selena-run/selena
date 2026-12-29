// 藤蔓物理的真机验收:面板落下时,顶篷的茎是不是**真的在逐帧改形**、叶子跟不跟着走、
// 跑完有没有精确还原回原始路径,以及每帧花掉多少 JS 时间。
// 走真实设置界面切到「青藤铺满」,不直接改存档。
//
// ⚠️ 2026-10-04 起绳身/顶篷/联机线搬进了**秘书自己那份文档**(和面板卡同一个
//    WebContentsView,见 butler-standalone.tsx 的文件头),主窗口里只剩 `.bhang__crown`
//    那截连接茎。于是这个探针分两条 page 查:
//      · 真顶篷的逐帧改形、以及跑物理那几帧的 JS 耗时 → `bp`(秘书 page)
//      · 设置里那块调参小舞台 `.vinelab .bhang__canopy` → `M.page`(它还在主窗口里)
//    两者**不能**合成一次 evaluate:裸 `document.querySelector('.bhang__canopy')` 在主窗口
//    里现在只可能命中调参舞台那一份,设置关着的时候则直接是 null —— 探针会安静地全程
//    拿 null、什么都测不到还不报错。
import { launchApp, openDrawer, butlerPage, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const M = await launchApp({ seed: defaultSeed(), dpr: 2 })
const errs = []
M.page.on('pageerror', (e) => errs.push('PAGEERROR: ' + e.message))
await openDrawer(M.app, M.page)
const bp = await butlerPage(M.app)
bp.on('pageerror', (e) => errs.push('BUTLER PAGEERROR: ' + e.message))
await sleep(700)

await M.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
await M.page.waitForSelector('.settings', { timeout: 8000 })
await M.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
await M.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
await M.page.getByRole('radio', { name: '青藤铺满', exact: true }).click()
await sleep(300)

const snap = () =>
  bp.evaluate(() => {
    const c = document.querySelector('.bhang__canopy')
    if (!c) return null
    const stems = [...c.querySelectorAll('path.bh-stem')]
    const orns = [...c.querySelectorAll('use')]
    return {
      stems: stems.map((s) => s.getAttribute('d')),
      orns: orns.map((o) => o.getAttribute('transform')),
    }
  })

// 设置那颗按钮是 toggle,不能无脑点 —— 上一版第二轮就是这么把设置点关了、再也找不到收音机
const openSettings = async () => {
  if (!(await M.page.locator('.perm-overlay[aria-label="设置"]').count())) {
    await M.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
  }
  await M.page.waitForSelector('.settings', { timeout: 8000 })
  await M.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
  await M.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
}
const closeSettings = async () => {
  if (await M.page.locator('.perm-overlay[aria-label="设置"]').count()) {
    await M.page.locator('.perm-overlay[aria-label="设置"] .settings__x').click()
    await M.page.waitForSelector('.perm-overlay[aria-label="设置"]', { state: 'detached', timeout: 8000 })
  }
}

for (const [aLabel, aId] of [['弹落', 'bounce'], ['摆落', 'sway']]) {
  await openSettings()
  await M.page.getByRole('radio', { name: aLabel, exact: true }).click()
  await sleep(250)
  await closeSettings()
  await sleep(2200) // 等这一轮的物理自己跑完

  const rest = await snap()

  // 每帧的 JS 耗时:把 rAF 包一层。物理跑的时候主循环基本只有它,读数够用。
  // ⚠️ 要包的是**秘书那份文档**的 rAF —— 物理循环(useVinePhysics)跟着顶篷一起搬过去了,
  //    继续包主窗口的只会量到主窗口自己那点空转,读数好看但和这里要测的东西无关。
  await bp.evaluate(() => {
    if (window.__rafPatched) { window.__frameTimes = []; return }
    window.__rafPatched = true
    window.__frameTimes = []
    const orig = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = (cb) =>
      orig((t) => {
        const s = performance.now()
        cb(t)
        window.__frameTimes.push(performance.now() - s)
      })
  })

  // 关掉再打开 —— 这一次带着物理跑
  await M.page.locator('.titlebar__butler-btn').click()
  await sleep(500)
  await M.page.locator('.titlebar__butler-btn').click()

  const series = []
  for (let i = 0; i < 16; i++) {
    series.push(await snap())
    await sleep(70)
  }
  await sleep(1800)
  const after = await snap()

  const stemKinds = new Set()
  const ornKinds = new Set()
  for (const s of series) {
    if (!s) continue
    stemKinds.add(s.stems[0])
    ornKinds.add(s.orns[0])
  }
  // 每条茎在整段里的最大位移(拿 d 里的 y 值范围粗略比一下静止态)
  const spread = (d) => {
    const n = (d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
    let lo = Infinity, hi = -Infinity
    for (let i = 1; i < n.length; i += 2) { lo = Math.min(lo, n[i]); hi = Math.max(hi, n[i]) }
    return [lo, hi]
  }
  let maxShift = 0
  for (const s of series) {
    if (!s) continue
    for (let i = 0; i < s.stems.length; i++) {
      const [lo0, hi0] = spread(rest.stems[i])
      const [lo1, hi1] = spread(s.stems[i])
      maxShift = Math.max(maxShift, Math.abs(lo1 - lo0), Math.abs(hi1 - hi0))
    }
  }

  const ft = await bp.evaluate(() => window.__frameTimes.slice())
  const sorted = [...ft].sort((a, b) => a - b)
  const pct = (p) => (sorted.length ? sorted[Math.floor(sorted.length * p)] : 0)

  const restored = JSON.stringify(after) === JSON.stringify(rest)
  if (!restored) {
    // 残留在哪、差多少 —— 只说「不一致」没法查
    for (let i = 0; i < rest.stems.length; i++) {
      if (rest.stems[i] !== after.stems[i]) {
        console.log(`      残留在第 ${i} 条茎:\n        静止 ${rest.stems[i].slice(0, 70)}\n        跑后 ${after.stems[i].slice(0, 70)}`)
        break
      }
    }
    for (let i = 0; i < rest.orns.length; i++) {
      if (rest.orns[i] !== after.orns[i]) {
        console.log(`      残留在第 ${i} 枚叶:  静止 ${rest.orns[i]}  跑后 ${after.orns[i]}`)
        break
      }
    }
  }
  console.log(
    `\n${aId}  茎逐帧改形 ${stemKinds.size}/16 种  叶跟着走 ${ornKinds.size}/16 种` +
      `  峰值形变 ${maxShift.toFixed(1)}px`,
  )
  console.log(
    `      帧耗时 ${ft.length} 帧: 中位 ${pct(0.5).toFixed(2)}ms  p90 ${pct(0.9).toFixed(2)}ms` +
      `  最大 ${(sorted[sorted.length - 1] || 0).toFixed(2)}ms`,
  )
  console.log(`      跑完精确还原: ${restored ? '✓' : '✗ 有残留'}`)
  if (stemKinds.size < 8) console.log('      ✗ 茎几乎没在动 —— 物理没跑起来?')
}

// ── 设置里的调参舞台 ─────────────────────────────────────────────────────────
await openSettings()
const lab = await M.page.locator('.vinelab').count()
console.log(`\n调参舞台: ${lab ? '在' : '✗ 没出现'}`)
if (lab) {
  const box = await M.page.evaluate(() => {
    // ⚠️ 参照物是 scene 不是 stage:stage 是**缩放后**的可视框(420×480 × 0.6),
    //    scene 才是 1:1 的坐标系,藤的所有布局数都在它里面。
    const stage = document.querySelector('.vinelab__scene')
    const st = stage.getBoundingClientRect()
    const cn = document.querySelector('.vinelab .bhang__canopy')
    const cs = getComputedStyle(cn)
    // ⚠️ 量顶篷不能用 getBoundingClientRect:它把**溢出画布的藤**也算进去(垂到卡外那两条
    //    本来就该溢出),量出来永远比布局大一圈,会误判成「跑出容器了」。要的是布局 box。
    const w = parseFloat(cs.width)
    const h = parseFloat(cs.height)
    const left = cn.offsetLeft ?? 0
    const top = parseFloat(cs.top)
    const scene = { w: parseFloat(getComputedStyle(stage).width), h: parseFloat(getComputedStyle(stage).height) }
    // 两侧藤是不是被裁了:量顶篷里所有茎的 x 跨度(含溢出),和 scene 的宽度比
    const ink = (() => {
      let lo = Infinity, hi = -Infinity, top2 = Infinity, bot = -Infinity
      const base = document.querySelector('.vinelab .bhang__canopy').getBoundingClientRect()
      for (const p of document.querySelectorAll('.vinelab .bhang__canopy path.bh-stem, .vinelab .bhang__crown path')) {
        const r = p.getBoundingClientRect()
        if (!r.width && !r.height) continue
        lo = Math.min(lo, r.left); hi = Math.max(hi, r.right)
        top2 = Math.min(top2, r.top); bot = Math.max(bot, r.bottom)
      }
      const s = st.width / scene.w // 缩放比:把视口 px 换回 scene 坐标
      return {
        left: +((lo - st.left) / s).toFixed(1),
        right: +((hi - st.left) / s).toFixed(1),
        top: +((top2 - st.top) / s).toFixed(1),
        bottom: +((bot - st.top) / s).toFixed(1),
        canopyLeft: +((base.left - st.left) / s).toFixed(1),
      }
    })()
    return {
      stage: { w: +st.width.toFixed(1), h: +st.height.toFixed(1) },
      scene,
      canopy: { w: +w.toFixed(1), h: +h.toFixed(1), pos: cs.position },
      // 顶篷的布局 box 要落在 scene 里(position 没被压成 absolute 的话它会飞到窗口右上角)
      inside: cs.position === 'absolute' && left >= -1 && w <= scene.w + 1 && top >= -1,
      ratio: +(w / h).toFixed(3),
      ink,
      // 藤的墨迹要整个落在 scene 里 —— 一边贴边(≤0)就说明被裁了
      uncut: ink.left >= 0 && ink.right <= scene.w && ink.top >= 0,
      sliders: document.querySelectorAll('.vinelab__slider input').length,
      skeleton: document.querySelectorAll('.vinelab__panel .vinelab__sk-rows i, .vinelab__panel .vinelab__sk-avatar').length,
    }
  })
  console.log(
    `      舞台 ${box.stage.w}×${box.stage.h}(缩放后) / scene ${box.scene.w}×${box.scene.h}` +
      `  顶篷 ${box.canopy.w}×${box.canopy.h}(${box.canopy.pos})  在 scene 内=${box.inside ? '✓' : '✗'}` +
      `  滑杆 ${box.sliders} 根  骨架 ${box.skeleton} 块`,
  )
  console.log(
    `      藤的墨迹 x ${box.ink.left}→${box.ink.right} / y ${box.ink.top}→${box.ink.bottom}` +
      `(scene 0→${box.scene.w});顶篷左缘 ${box.ink.canopyLeft}  两侧没被裁=${box.uncut ? '✓' : '✗'}`,
  )
  if (Math.abs(box.ratio - 420 / 230) > 0.02) console.log('      ✗ 顶篷比例不对 —— 会 letterbox 居中,位置全错')
  if (!box.inside) console.log('      ✗ 顶篷跑出 scene 了 —— position:fixed 没被压过去')
  if (!box.uncut) console.log('      ✗ 藤被裁了 —— scene 两侧的余量(--vlab-pad)不够')
  if (!box.skeleton) console.log('      ✗ 面板里没有骨架')

  // 左右布局:舞台和滑杆必须并排,不能折成上下(flex-wrap 一换行就是那样)
  const layout = await M.page.evaluate(() => {
    const p = document.querySelector('.vinelab__preview').getBoundingClientRect()
    const c = document.querySelector('.vinelab__ctrls').getBoundingClientRect()
    return {
      sideBySide: c.left >= p.right - 1 && c.top < p.bottom,
      preview: +p.width.toFixed(1),
      ctrls: +c.width.toFixed(1),
      scale: +(getComputedStyle(document.querySelector('.vinelab')).getPropertyValue('--vlab-s') || 0),
    }
  })
  console.log(
    `      布局: ${layout.sideBySide ? '左右 ✓' : '✗ 折成上下了'}  舞台 ${layout.preview} + 滑杆 ${layout.ctrls}` +
      `  缩放比 ${layout.scale}`,
  )

  // 拖一根滑杆:值要写回去,舞台要重播(茎在动)
  const before = await M.page.evaluate(() => document.querySelector('.vinelab__sval').textContent)
  await M.page.locator('.vinelab__slider input').first().fill('3000')
  await sleep(500)
  const after2 = await M.page.evaluate(() => document.querySelector('.vinelab__sval').textContent)
  const labMoved = new Set()
  for (let i = 0; i < 8; i++) {
    labMoved.add(
      await M.page.evaluate(() => document.querySelector('.vinelab .bhang__canopy path.bh-stem').getAttribute('d')),
    )
    await sleep(60)
  }
  console.log(`      拖滑杆: ${before} → ${after2}  舞台重播时茎改形 ${labMoved.size}/8 种`)
  if (labMoved.size < 4) console.log('      ✗ 舞台没在动 —— 物理没跟着重播?')
  // 藤到底画在哪:茎的 rect 必须落在舞台里,而且要在模拟面板卡片之上
  const where = await M.page.evaluate(() => {
    const st = document.querySelector('.vinelab__stage').getBoundingClientRect()
    const cn = document.querySelector('.vinelab .bhang__canopy').getBoundingClientRect()
    const pn = document.querySelector('.vinelab__panel').getBoundingClientRect()
    const stems = [...document.querySelectorAll('.vinelab .bhang__canopy path.bh-stem')]
    const rs = stems.map((s) => s.getBoundingClientRect()).filter((r) => r.width || r.height)
    const rel = (r) => ({ x: +(r.left - st.left).toFixed(1), y: +(r.top - st.top).toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) })
    const vis = rs.filter((r) => r.bottom > st.top && r.top < st.bottom && r.right > st.left && r.left < st.right)
    return {
      canopy: rel(cn), panel: rel(pn),
      stems: rs.length, visible: vis.length,
      first: rs[0] ? rel(rs[0]) : null,
      // 第一条(横向主藤)在舞台坐标里的位置 —— 应该在顶部一带
      fill: getComputedStyle(stems[0]).fill,
      z: [getComputedStyle(document.querySelector('.vinelab .bhang__canopy')).zIndex,
          getComputedStyle(document.querySelector('.vinelab__panel')).zIndex],
    }
  })
  console.log(`      顶篷@${where.canopy.x},${where.canopy.y}  面板@${where.panel.x},${where.panel.y} ${where.panel.w}×${where.panel.h}`)
  console.log(`      茎 ${where.stems} 条,落在舞台内 ${where.visible} 条;主横藤@${where.first?.x},${where.first?.y} ${where.first?.w}×${where.first?.h}`)
  console.log(`      茎的颜色 ${where.fill}  z-index 顶篷=${where.z[0]} 面板=${where.z[1]}`)

  // 落到位那一刻的样子(动画中途也拍一张,看拱起)
  // ⚠️ 截 .vinelab(整块 800 多高)会翻车:超出视口时 Playwright 先滚再算 box,设置面板
  //    自己还有一层滚动容器,算出来的矩形和实际渲染错位,拍到的是旁边的界面。截舞台本身。
  await M.page.locator('.vinelab__play').click()
  await sleep(240)
  await M.page.locator('.vinelab__stage').screenshot({ path: 'e2e/shots/vinelab-mid.png' })
  await sleep(1600)
  await M.page.locator('.vinelab__stage').screenshot({ path: 'e2e/shots/vinelab-rest.png' })
  // 整块(舞台 + 滑杆)也拍一张:用 page.screenshot + clip,不走 locator ——
  // locator 对超长元素会先滚再算 box,设置面板自己那层滚动容器会让它算歪。
  const r = await M.page.evaluate(() => {
    const b = document.querySelector('.vinelab').getBoundingClientRect()
    return { x: Math.max(0, b.x - 4), y: Math.max(0, b.y - 4), width: b.width + 8, height: Math.min(b.height + 8, 900) }
  })
  await M.page.screenshot({ path: 'e2e/shots/vinelab-full.png', clip: r })
  console.log('      截图: vinelab-mid.png(动画中) / vinelab-rest.png(静止) / vinelab-full.png(整块)')
}

// ── 用户截图里那个 error boundary ────────────────────────────────────────────
// `.errbox` 查的是 App.tsx:8443 那圈 `<ErrorBoundary area="秘书吊挂装饰">`——包的是
// <HangerCord>/<ButlerVine>,这两个 Stage 3e 之后仍然留在主窗口文档里(butler-standalone.tsx
// 头注),查 M.page 没错;真正挪进秘书自己 WebContentsView 的是 <ButlerHub> 本体,不是这一圈。
await closeSettings()
await sleep(600)
const boom = await M.page.evaluate(() => {
  const box = document.querySelector('.errbox')
  return box ? box.textContent.slice(0, 80) : null
})
console.log(`\n助理面板 error boundary: ${boom ? '✗ 炸了 → ' + boom : '没炸 ✓'}`)

console.log('\nJS 错误:', errs.length ? errs : '无')

// ── 调完的参数存不存得住 ─────────────────────────────────────────────────────
// 这条是照着真踩过的坑加的:main/store.ts 的 coerceHanger 原来只留 style/anim,
// vine 落盘前被 coerce 掉 —— 设置里调得再好,重启就回默认。
await openSettings()
await M.page.locator('.vinelab__slider input').first().fill('3000')
await sleep(700)
const saved = await M.page.evaluate(() => document.querySelector('.vinelab__sval').textContent)
await M.app.close()

const M2 = await launchApp({ profile: M.profile })
await openDrawer(M2.app, M2.page)
await M2.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
await M2.page.waitForSelector('.settings', { timeout: 8000 })
await M2.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
await M2.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
const reloaded = await M2.page.evaluate(() => {
  const v = document.querySelector('.vinelab__sval')
  return v ? v.textContent : '(舞台没出现)'
})
console.log(`\n重启后参数: 存的时候 ${saved} → 读回来 ${reloaded}  ${saved === reloaded ? '✓' : '✗ 没存住'}`)
await M2.app.close()
