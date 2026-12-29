// 吊挂装饰的真机验收:三种吊法 × 两种落法,走**真实的设置界面**去切,不直接改存档。
//
// ⚠️ 2026-10-01 起(Stage 3e)`.butler-drawer` 和它里面的 `.bhang-rig`(孔口/绳结)活在秘书
//    自己的独立 WebContentsView 里;**2026-10-04 又把 `.bhang`(绳身)/`.bhang__canopy`
//    (藤顶篷)/`.blink-cable`(联机线)一并搬了进去**(「绳子与面板放在一个进程主体中」)。
//    主窗口里现在只剩两样东西:`.bhang__crown`(连接茎,它骑在标题栏那颗按钮上、不跟着卡走,
//    搬过去会把按钮变成死区)和 `data-hanger`/`data-hanger-anim`/`--bh-x`/`--bh-hang` 这几个
//    根状态(useHangerAnchor 仍在 App.tsx 里算)。
//    下面 inspect() 因此拆成两次 evaluate(main page 一次、秘书 page 一次),凡是要跨文档比较
//    坐标的地方(drawerLeft/cordCx 对 btnCx),都先用 viewBounds() 量出秘书这块原生 view 在
//    主窗口坐标系里的偏移,换算到同一个坐标系再比——这是坐标系拼接,不是改判据本身。
//    反过来,顶篷对头像/题注那组判据现在**两边都在秘书文档里**,直接比本地坐标,不再换算。
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { launchApp, openDrawer, butlerPage, sleep, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const OUT = join(process.cwd(), 'e2e', 'shots')
mkdirSync(OUT, { recursive: true })

const M = await launchApp({ seed: defaultSeed(), dpr: 2 })
const errs = []
M.page.on('pageerror', (e) => errs.push('PAGEERROR: ' + e.message))

// ⚠️ 2026-10-04:工具条(项目工具条)默认开(shared/panels.ts `defaultOpen: true`),开着时
// `data-toolbar='1'` 把主窗口的 `--butler-top` 从 58 推到 77(styles.css:2824),但秘书独立
// WebContentsView 的纵向位置由 main/butler-view.ts 的 `TOP_MARGIN` 算,**写死 58**、不跟
// 这两态走(那段头注明说是 v1 范围外的已知欠账)。工具条不关的话,主窗口这边顶篷类装饰
// 按 77 的假设画,秘书卡实际停在 58——两边对不上,量出来是"藤压到头像"的假阳性,不是
// Stage 3e 引入的新 bug,是跟一个已知的、故意搁置的欠账撞在一起。量几何前先关掉它,
// 让两边的假设一致。
if (await panelOpen(M.page, 'toolbar')) {
  await clickPanelToggle(M.page, '项目工具条')
}

await openDrawer(M.app, M.page)
await sleep(900)

/** 秘书那块原生 WebContentsView 在主窗口内容区坐标系里的偏移(x/y)。 */
async function viewBounds() {
  return M.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    for (const v of win.contentView.children) {
      try {
        const wc = v.webContents
        if (wc && !wc.isDestroyed() && wc.id !== win.webContents.id) {
          const b = v.getBounds()
          if (b.width > 0 && b.height > 0) return { x: b.x, y: b.y }
        }
      } catch {
        /* 可能正在销毁 */
      }
    }
    return { x: 0, y: 0 }
  })
}

/** 把整个窗口(含所有原生 view 叠起来的最终合成结果)截一块矩形 —— Playwright 的
 *  page.screenshot() 只画**那一个 webContents 自己**的内容,秘书这块是另一个独立的
 *  webContents,叠在主窗口上面的部分不会出现在主窗口 page 的截图里;BrowserWindow.capturePage()
 *  是原生合成后的结果,两边都在。 */
async function windowScreenshot(path, clip) {
  const b64 = await M.app.evaluate(async ({ BrowserWindow }, clip) => {
    const win = BrowserWindow.getAllWindows()[0]
    const img = await win.capturePage(clip)
    return img.toPNG().toString('base64')
  }, clip)
  writeFileSync(path, Buffer.from(b64, 'base64'))
}

await M.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
await M.page.waitForSelector('.settings', { timeout: 8000 })
await M.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
await M.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
console.log('设置里找到「吊挂装饰」一节 ✓')

/** 主窗口那一半:按钮、连接茎的几何 + 根上的 data-hanger/--bh-* 状态。
 *  绳身/顶篷**不在这儿了**(2026-10-04 搬进秘书文档),别往回加。 */
async function inspectMain() {
  return await M.page.evaluate(() => {
    const root = document.documentElement
    const btn = document.querySelector('.titlebar__butler-btn').getBoundingClientRect()
    return {
      hanger: root.dataset.hanger, anim: root.dataset.hangerAnim,
      varX: getComputedStyle(root).getPropertyValue('--bh-x').trim(),
      varHang: getComputedStyle(root).getPropertyValue('--bh-hang').trim(),
      btnCx: +(btn.x + btn.width / 2).toFixed(1), btnBottom: +btn.bottom.toFixed(1),
      zCrown: (() => { const e = document.querySelector('.bhang__crown')
        return e ? getComputedStyle(e).zIndex : '0' })(),
      riser: (() => { const e = document.querySelector('.bhang__crown'); if (!e) return null
        if (getComputedStyle(e).display === 'none') return 'hidden'
        const b = e.getBoundingClientRect()
        return { cx: +(b.x + b.width / 2).toFixed(1), top: +b.y.toFixed(1), bottom: +b.bottom.toFixed(1),
                 w: +b.width.toFixed(1), h: +b.height.toFixed(1) } })()
    }
  })
}

/** 秘书自己文档那一半:抽屉本体 + 孔口/绳结(`.bhang-rig`)+ 绳身/顶篷。
 *  这里所有的矩形都是**那块原生 view 的本地坐标**,要和主窗口的数比就加 viewBounds()。 */
async function inspectSecretary() {
  const bp = await butlerPage(M.app)
  return await bp.evaluate(() => {
    const r = (s) => { const e = document.querySelector(s); if (!e) return null
      if (getComputedStyle(e).display === 'none') return 'hidden'
      const b = e.getBoundingClientRect(); return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1), cx: +(b.x + b.width / 2).toFixed(1), bottom: +b.bottom.toFixed(1) } }
    const drawerEl = document.querySelector('.butler-drawer')
    const drawer = drawerEl.getBoundingClientRect()
    const cs = getComputedStyle(drawerEl)
    const rig = document.querySelector('.butler-drawer > .bhang-rig')
    const av = document.querySelector('.butler-drawer__avatar').getBoundingClientRect()
    const contentRight = document.querySelector('.butler-drawer__id').getBoundingClientRect().right + 12
    const cord = r('.bhang')
    const canopyEl = document.querySelector('.bhang__canopy')
    const canopy = r('.bhang__canopy')
    return {
      drawerLeftLocal: +drawer.x.toFixed(1), drawerTopLocal: +drawer.y.toFixed(1),
      masked: cs.maskImage !== 'none',
      rigPos: rig ? getComputedStyle(rig).position : 'MISSING',
      holes: document.querySelectorAll('.butler-drawer > .bhang-rig .bhang-rig__hole:not([style*="none"])').length,
      knots: [...document.querySelectorAll('.bhang-rig__knot')].filter((e) => getComputedStyle(e).display !== 'none').length,
      headPad: getComputedStyle(document.querySelector('.butler-drawer__head')).paddingTop,
      avatarLeft: av.left,
      avatarTopLocal: av.top,
      contentRight,
      cordCxLocal: cord === 'hidden' ? 'hidden' : cord?.cx ?? null,
      canopy: canopy === 'hidden' ? 'hidden' : canopy ? `${canopy.w}x${canopy.h}` : null,
      zCanopy: canopy === 'hidden' || !canopy ? '0' : getComputedStyle(canopyEl).zIndex,
      // ⚠️ 2026-10-04 新判据,替掉原来的「顶篷 z > 连接茎 z」:那两者现在在**两份文档**里,
      //    比它们的 z-index 是没有意义的绿——原生 view 永远画在主窗口 DOM 之上,顶篷压住
      //    连接茎已经由架构保证了。真正会坏、也真的坏过的是**同一份文档内**顶篷和卡的层序:
      //    2026-10-01 把 `.butler-drawer` 的 z 从 --z-drawer(400)提到 --z-popover(600),
      //    顶篷(402)和插件皮连接线的插座(401)就被卡整个盖住了,而头部还在为一株看不见
      //    的藤付 28px 的 padding。styles.css 里 `:root[data-butler-doc]` 那条把卡压回 400。
      zDrawer: cs.zIndex,
      // 顶篷每一段 path/use 的矩形(秘书 view 的本地坐标系)——直接按「是否压在头部内容上/
      // 多深」的判据筛,不用再跟 viewBounds() 换算了(头像/题注也在这同一份文档里)。
      canopyPaths: (() => {
        if (!canopyEl || getComputedStyle(canopyEl).display === 'none') return null
        return [...canopyEl.querySelectorAll('path, use')].map((c) => {
          const b = c.getBoundingClientRect()
          return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, w: b.width, h: b.height }
        })
      })()
    }
  })
}

/** 量一遍:锚点有没有对准按钮、孔是不是真扣通的、该显的零件在不在。两份文档各量各的,
 *  跨文档比较的两处(drawerLeft / cordCx 对 btnCx)用 viewBounds() 的偏移拼。 */
async function inspect() {
  const vb = await viewBounds()
  const main = await inspectMain()
  const sec = await inspectSecretary()
  // 藤版让出的那条带够不够:量**头部内容那一段 x**(头像 + 题注)里藤垂到多深,
  // 和头像顶边比。整幅顶篷的最低点不能当判据 —— 中段的垂须和右缘垂出卡外的两条
  // 底下本来就没有内容。头部的 padding-top 就是照这个数定的(见 styles.css)。
  let vine = null
  if (sec.canopy && sec.canopy !== 'hidden' && sec.canopyPaths) {
    let deepest = 0
    for (const c of sec.canopyPaths) {
      if (c.w === 0 && c.h === 0) continue
      if (c.h > 60) continue // 垂出卡外的长藤不参与
      if (c.left >= sec.contentRight || c.right <= sec.avatarLeft) continue // 不压在头部内容上
      const depth = c.bottom - sec.drawerTopLocal
      if (depth > deepest) deepest = depth
    }
    vine = { overHead: +deepest.toFixed(1), avatarTop: +(sec.avatarTopLocal - sec.drawerTopLocal).toFixed(1) }
  }
  return {
    hanger: main.hanger, anim: main.anim, varX: main.varX, varHang: main.varHang,
    btnCx: main.btnCx, btnBottom: main.btnBottom,
    drawerLeft: +(sec.drawerLeftLocal + vb.x).toFixed(1), drawerTop: +(sec.drawerTopLocal + vb.y).toFixed(1),
    masked: sec.masked,
    // 绳身现在量的是 view 的本地 x,加偏移换回主窗口坐标系才能和按钮中心比
    cordCx: sec.cordCxLocal === 'hidden' || sec.cordCxLocal === null
      ? sec.cordCxLocal : +(sec.cordCxLocal + vb.x).toFixed(1),
    canopy: sec.canopy,
    rigPos: sec.rigPos,
    zCanopy: sec.zCanopy, zDrawer: sec.zDrawer, zCrown: main.zCrown,
    riser: main.riser,
    holes: sec.holes, knots: sec.knots, headPad: sec.headPad,
    vine
  }
}

/** 「没渲染」(null)和「藏起来」('hidden')都算不出场 */
const gone = (v) => v === null || v === undefined || v === 'hidden'

const STYLES = [['单孔单结', 'k1'], ['双孔穿绳', 'k3'], ['青藤铺满', 'v3']]
const ANIMS = [['弹落', 'bounce'], ['摆落', 'sway']]
let fail = 0
for (const [sLabel, sId] of STYLES) {
  await M.page.getByRole('radio', { name: sLabel, exact: true }).click()
  await sleep(420)
  for (const [aLabel, aId] of ANIMS) {
    await M.page.getByRole('radio', { name: aLabel, exact: true }).click()
    await sleep(300)
    // 关掉设置再量 —— 设置一开秘书面板就让位(is-hidden),rect 全是 0
    await M.page.locator('.perm-overlay[aria-label="设置"] .settings__x').click()
    await M.page.waitForSelector('.perm-overlay[aria-label="设置"]', { state: 'detached', timeout: 8000 })
    // ⚠️ 1000 而不是原来的 520(2026-10-04,别调回去):摆落那版的入场动画是 **0.86s**
    // (`bh-sway-panel`),520ms 量到的是还在转的那一帧。而 rect 带 transform、`--bh-hang`
    // 不带,于是 `hangOk` 那条差出 1.1px 判红。
    // 为什么以前 520 够:在把 `data-hanger-anim` 接到秘书文档之前(见 shared/api/channels.ts
    // `hangerSync` 头注),那批 `:root[data-hanger-anim=…]` 选择器在秘书文档里**永远不匹配**,
    // 卡实际跑的一直是老的 `butler-summon`(0.34s)—— 这条探针当年绿,绿在一个 bug 上。
    await sleep(1000)
    const g = await inspect()
    const dxA = gone(g.cordCx) ? 0 : +(g.cordCx - g.btnCx).toFixed(1)
    const hangOk = Math.abs(parseFloat(g.varHang) - (g.btnCx - g.drawerLeft)) < 0.6
    const ok =
      g.hanger === sId && g.anim === aId &&
      (sId === 'v3'
        ? !g.masked && g.canopy && g.canopy !== 'hidden' &&
          // 连接茎那一株必须在,而且画布要**正对按钮**、顶边在按钮底上方 35px。
          // 那个 35 是这一层的命门:画布里 y=35 就是按钮底边,所以 y=51.5 才落在面板顶边上;
          // 早先按画布底边去对按钮底边,整层高 9px,绕按钮的圈怎么调都套不准。
          // 圈内部的走位不在这儿量 —— 生成器自己保证「茎压按钮 0 / 茎压角标 0」(见 butler-vine-gen.py)。
          !gone(g.riser) && Math.abs(g.riser.cx - g.btnCx) < 0.6 &&
          Math.abs(g.riser.top - (g.btnBottom - 35)) < 0.6 &&
          Math.abs(g.riser.w - 56) < 0.6 && Math.abs(g.riser.h - 54) < 0.6 &&
          // 顶篷必须压在**同文档的卡本体**之上。茎在另一份文档里(主窗口),原生 view
          // 天然画在它上面,那条关系已经不需要、也没法用 z-index 验——见 inspectSecretary()
          // 里 zDrawer 那段头注记的 2026-10-01 回归。
          Number(g.zCanopy) > Number(g.zDrawer) &&
          // 让出的带要够,但也别白让:藤压不到头像/题注,又不多空出一屏内容(2026-08-04 就是
          // 白让了 25px,头像被压下去、看板少一段内容)。上限松一点,留给字号变化的余量。
          g.vine && g.vine.overHead < g.vine.avatarTop && g.vine.avatarTop - g.vine.overHead < 14
        : g.masked && gone(g.canopy) && g.rigPos === 'absolute' && Math.abs(dxA) < 0.6) &&
      hangOk
    if (!ok) fail++
    console.log(
      `${ok ? '✓' : '✗'} ${sId}/${aId}  遮罩=${g.masked ? '有孔' : '无'} 顶篷=${gone(g.canopy) ? '—' : g.canopy}` +
      ` 绳身对按钮偏差=${gone(g.cordCx) ? '—' : dxA}  --bh-hang=${g.varHang}(应 ${(g.btnCx - g.drawerLeft).toFixed(1)})` +
      ` 结数=${g.knots} 让出=${g.headPad}` +
      (g.vine ? ` 藤压到${g.vine.overHead}/头像顶${g.vine.avatarTop}(净空${(g.vine.avatarTop - g.vine.overHead).toFixed(1)})` : '') +
      (gone(g.riser) ? '' : ` 连接茎 x偏${(g.riser.cx - g.btnCx).toFixed(1)} 顶边${(g.riser.top - (g.btnBottom - 35)).toFixed(1)}(应 0) ${g.riser.w}x${g.riser.h} 层序 顶篷${g.zCanopy}>卡${g.zDrawer}(茎另一份文档里,z=${g.zCrown})`))
    // 量完再把设置开回来,好切下一档
    await M.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
    await M.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
    await M.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
  }
  await M.page.locator('.perm-overlay[aria-label="设置"] .settings__x').click()
  await M.page.waitForSelector('.perm-overlay[aria-label="设置"]', { state: 'detached', timeout: 8000 })
  await sleep(450)
  const bp0 = await butlerPage(M.app)
  await bp0.evaluate(() => {
    const d = document.querySelector('.butler-drawer')
    d.classList.remove('is-open'); void d.offsetWidth; d.classList.add('is-open')
  })
  await sleep(1000)
  // ⚠️ 抽屉本体在秘书 view 里,但绳身/顶篷贴在主窗口上,两者是 Electron 原生合成出来的同一块
  // 屏幕区域 —— 截这一张要用 windowScreenshot()(BrowserWindow.capturePage(),见文件头),
  // 不能用 M.page.screenshot()(只画得出主窗口自己 webContents 的内容,秘书那半会是空的)。
  const bLocal = await bp0.locator('.butler-drawer').boundingBox()
  const vb = await viewBounds()
  const b = { x: bLocal.x + vb.x, y: bLocal.y + vb.y, width: bLocal.width, height: bLocal.height }
  await windowScreenshot(join(OUT, `hanger-${sId}.png`),
    { x: Math.round(b.x - 30), y: 0, width: Math.round(b.width + 44), height: 300 })
  console.log(`  ✓ hanger-${sId}.png`)
  await M.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
  await M.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
  await M.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
}

// 面板收起来,装饰必须跟着消失(之前 CSS 特异性打架,藤会一直挂在标题栏底下)
//
// ⚠️ 2026-10-04:`hiddenOnSecretary` 原来靠查秘书自己文档里 `.butler-drawer` 有没有
//    `is-hidden` 类。摘成独立 WebContentsView 之后,"收起"真正发生在**原生那一层**
//    (`ButlerViewManager.setVisible(false)`),`is-hidden` 只是跟着 `butler-view:sync` 落地
//    的一个附带结果——它在不在,证明不了那块 view 在屏幕上还占不占地方。改成跟
//    `_butler-scratch-order-probe.mjs` 的 `butlerNativeVisible()` 同一个判据:直接问主进程
//    这块原生 view 自己 `getVisible()`。装饰的残留照旧查 DOM(它们确实是 React 卸的)。
for (const [sLabel, sId] of STYLES) {
  await M.page.getByRole('radio', { name: sLabel, exact: true }).click()
  await sleep(250)
  await M.page.locator('.perm-overlay[aria-label="设置"] .settings__x').click()
  await M.page.waitForSelector('.perm-overlay[aria-label="设置"]', { state: 'detached', timeout: 8000 })
  await sleep(400)
  await M.page.keyboard.press('Escape') // 收起秘书面板
  await sleep(600)
  // 秘书 view 自己是否可见问主进程;残留分两份文档查:`.bhang`/`.bhang__canopy` 在秘书
  // 文档里(2026-10-04 搬的),`.bhang__crown` 还在主窗口。
  //
  // ⚠️ 秘书那块 view 被 setVisible(false) 之后**渲染生命周期是冻住的**(CSS 动画停、
  //    ResizeObserver 排队),但 JS 和 DOM 查询照常——这里查的是 React 有没有把装饰卸掉
  //    (open=false → 三个组件都 return null),不是查它画没画,所以冻住不影响判据。
  const secretaryVisible = await M.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const kids = w.contentView.children.filter((c) => c !== w.contentView && c.webContents)
    const last = kids[kids.length - 1]
    return last ? last.getVisible() : null
  })
  const bpLeft = await butlerPage(M.app)
  const left = {
    ...(await bpLeft.evaluate(() => {
      const vis = (s) => [...document.querySelectorAll(s)].filter((e) => getComputedStyle(e).display !== 'none').length
      return { cord: vis('.bhang'), canopy: vis('.bhang__canopy'), cable: vis('.blink-cable') }
    })),
    riser: await M.page.evaluate(
      () => [...document.querySelectorAll('.bhang__crown')].filter((e) => getComputedStyle(e).display !== 'none').length
    )
  }
  const clean = secretaryVisible === false &&
    left.cord === 0 && left.canopy === 0 && left.cable === 0 && left.riser === 0
  if (!clean) fail++
  console.log(`${clean ? '✓' : '✗'} ${sId} 收起后:助理 view 可见=${secretaryVisible}` +
    ` 残留 绳身${left.cord} 顶篷${left.canopy} 联机线${left.cable} 连接茎${left.riser}`)
  await openDrawer(M.app, M.page)
  await sleep(400)
  await M.page.locator('.titlebar__icon-btn[aria-label="设置"]').click()
  await M.page.locator('.settings__nav .settings__navitem', { hasText: '助理' }).first().click()
  await M.page.waitForSelector('[id$="hanger"]', { timeout: 8000 })
}

// 重启保持:最后选的是 v3 + 摆落,复用同一个 profile 再起一次
await M.page.getByRole('radio', { name: '青藤铺满', exact: true }).click()
await M.page.getByRole('radio', { name: '摆落', exact: true }).click()
await sleep(1200) // 等持久化落盘
console.log('\nconsole/page errors:', errs.length ? errs : '(none)')
await M.app.close()

const M2 = await launchApp({ seed: {}, profile: M.profile, dpr: 2 })
await openDrawer(M2.app, M2.page)
await sleep(700)
// data-hanger/data-hanger-anim 挂在主窗口自己的 documentElement 上(useHangerAnchor,见文件头),
// 不在秘书的独立文档里 —— 这两行照旧查 M2.page,不用 butlerPage()。
const after = await M2.page.evaluate(() => ({
  hanger: document.documentElement.dataset.hanger,
  anim: document.documentElement.dataset.hangerAnim
}))
const kept = after.hanger === 'v3' && after.anim === 'sway'
console.log(`${kept ? '✓' : '✗'} 重启后还是 ${after.hanger}/${after.anim}(应 v3/sway)`)
await M2.app.close()
console.log(fail === 0 && kept ? '\n全部通过' : `\n有 ${fail} 组不对${kept ? '' : ' + 重启没保持'}`)
