// 「鼠标点标签切换后,活动标签的胶囊(滑动指示条)和标签本身错位」的专项复现。
//
// 用户 2026-09-24 报的:鼠标点着切标签会看到胶囊压在邻居身上,而 ⌘+数字 切就不会。
//
// 怀疑的机制(这支探针要证/证伪的就是它):
//   `.tab` 在 styles.css 里挂着 `transition: margin …, padding-left …`,而 safari 档的
//   `.tab.is-active` 有 `margin: 0 6px`(倒影皮是 `padding-left: 18px`)。
//   `useTabIndicator` 的 layout effect 在**过渡刚起跑那一刻**量 `offsetLeft/offsetWidth`,
//   量到的是**起点几何**(margin 还是 0)——于是 `--tab-ind-x` 比标签最终落点小 6px,胶囊
//   永久停在标签左边 6px 处,压到左邻居身上。
//   ⌘+数字 之所以看不出来:按住 ⌘ 会让每个标签的 `.tabnum` 从 0 宽长到 17px,`.tab` 的盒子
//   尺寸变了 ⇒ `useTabIndicator` 里那个 ResizeObserver 触发 ⇒ 松手后又量了一遍,那时 margin
//   过渡早就跑完了,量到的是终值,于是自己归位。
//   (2026-12-11 起 `.tabnum` 改成不占位的浮层,按住 ⌘ 不再改 `.tab` 的盒子 —— 这条旁证只对
//    当年的布局成立。)
//
// 判据全部取**几何**(offsetLeft/offsetWidth vs --tab-ind-x/--tab-ind-w),不是类名/计算样式:
// 变量写了、类名对了而位置差 6px,正是用户看见的那个病。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/tab-ind-click-probe.mjs

import { launchApp, api, group, check, report, ok, eq, sleep, shot, skip } from './harness.mjs'
import { defaultSeed, projects, skinNamed } from './seeds.mjs'

group('标签滑动指示条 —— 鼠标点击后的落点')

const P = projects()
/** 四个标签:要有"左邻居"可压,也要有第 2/第 3 这种非首位的活动标签(首位不吃左 margin)。 */
const TABS = ['t1', 't2', 't3', 't4'].map((id, i) => ({
  id,
  title: `对话 ${i + 1}`,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'pA',
  sessionId: null,
  log: []
}))

const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1' }
  }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await M.page.waitForSelector('.pane--chat .tabbar .tab', { timeout: 15_000 })
await sleep(600)

const CHAT = '.pane--chat .tabbar'

/** 指示条变量 vs 活动标签真实盒子 + 和每个非活动标签的重叠量。 */
const snap = (sel) =>
  api(
    M.page,
    (s) => {
      const bar = document.querySelector(s)
      if (!bar) return null
      const on = bar.querySelector(':scope > .tab.is-active')
      if (!on) return null
      const num = (v) => (v ? parseFloat(v) : 0)
      const indX = num(bar.style.getPropertyValue('--tab-ind-x'))
      const indW = num(bar.style.getPropertyValue('--tab-ind-w'))
      // 非活动标签里"被胶囊压到"的最大重叠像素。∩ 取的是 offset 坐标系(和指示条同参照系)。
      let worst = 0
      let worstTitle = ''
      for (const el of bar.querySelectorAll(':scope > .tab:not(.is-active)')) {
        const a = Math.max(indX, el.offsetLeft)
        const b = Math.min(indX + indW, el.offsetLeft + el.offsetWidth)
        if (b - a > worst) {
          worst = b - a
          worstTitle = el.querySelector('.tab__title')?.textContent ?? ''
        }
      }
      const plus = bar.querySelector(':scope > .tab__new')
      const plusOverlap = plus
        ? Math.min(indX + indW, plus.offsetLeft + plus.offsetWidth) - Math.max(indX, plus.offsetLeft)
        : null
      return {
        title: on.querySelector('.tab__title')?.textContent ?? '',
        indX,
        indW,
        left: on.offsetLeft,
        width: on.offsetWidth,
        dx: Math.round((indX - on.offsetLeft) * 100) / 100,
        dw: Math.round((indW - on.offsetWidth) * 100) / 100,
        overlap: Math.round(worst * 100) / 100,
        overlapWith: worstTitle,
        plusOverlap: plusOverlap === null ? null : Math.round(Math.max(0, plusOverlap) * 100) / 100,
        marginLeft: getComputedStyle(on).marginLeft,
        tabstyle: document.documentElement.dataset.tabstyle ?? '(未设)',
        skin: document.documentElement.dataset.skin ?? '(未设)'
      }
    },
    sel
  )

/** 点第 n 个(1 起)对话标签,等过渡彻底跑完(--dur-3 = 280ms)再量。 */
async function clickTab(n) {
  await M.page.locator(`${CHAT} .tab`).nth(n - 1).click()
  await sleep(900)
  return snap(CHAT)
}

await check('TI0', '起手式:第 1 个标签活动时,胶囊和标签严丝合缝', async () => {
  const s = await snap(CHAT)
  ok(s, '量到了指示条')
  console.log(`    档位 tabstyle=${s.tabstyle} skin=${s.skin} margin-left=${s.marginLeft}`)
  console.log(`    ${JSON.stringify(s)}`)
  ok(Math.abs(s.dx) <= 1, `胶囊左缘与标签左缘的差(实际 ${s.dx}px)`)
  ok(Math.abs(s.dw) <= 1, `胶囊宽与标签宽的差(实际 ${s.dw}px)`)
})

await check('TI1', '鼠标点第 2 个标签:过渡跑完后胶囊应当落在标签上', async () => {
  const s = await clickTab(2)
  console.log(`    ${JSON.stringify(s)}`)
  ok(Math.abs(s.dx) <= 1, `胶囊左缘与标签左缘的差(实际 ${s.dx}px,margin-left=${s.marginLeft})`)
  ok(Math.abs(s.dw) <= 1, `胶囊宽与标签宽的差(实际 ${s.dw}px)`)
})

await check('TI2', '鼠标点第 3 个标签:胶囊不该压在任何一个非活动标签上', async () => {
  const s = await clickTab(3)
  console.log(`    ${JSON.stringify(s)}`)
  await shot(M.page, 'tab-ind-click-3rd')
  eq(s.overlap, 0, `与「${s.overlapWith}」的重叠像素`)
  eq(s.plusOverlap, 0, '与「+」按钮的重叠像素')
})

await check('TI3', '按住 ⌘ 再松开(编号浮现→收起)之后,胶囊是否自己归位', async () => {
  const before = await snap(CHAT)
  await M.page.keyboard.down('Meta')
  await sleep(400)
  await M.page.keyboard.up('Meta')
  await sleep(600)
  const after = await snap(CHAT)
  console.log(`    按之前 dx=${before.dx} dw=${before.dw} → 松手后 dx=${after.dx} dw=${after.dw}`)
  ok(Math.abs(after.dx) <= 1, `松手后胶囊左缘与标签左缘的差(实际 ${after.dx}px)`)
})

/** 键盘路径的对照:用户说 ⌘+数字 切就看不出错位,这一条是去证/证伪那个差别。 */
await check('TI5', '键盘 ⌘1 / ⌘4 切换:落点和鼠标点击是不是同一套', async () => {
  for (const n of [1, 4, 2]) {
    await M.page.keyboard.down('Meta')
    await M.page.keyboard.press(`Digit${n}`)
    await M.page.keyboard.up('Meta')
    await sleep(900)
    const s = await snap(CHAT)
    console.log(`    ⌘${n} → ${JSON.stringify(s)}`)
  }
  const s = await snap(CHAT)
  ok(Math.abs(s.dx) <= 1, `键盘切换后胶囊左缘与标签左缘的差(实际 ${s.dx}px)`)
})

// ── 和用户截图同构的场景:长标题(标签顶到 max-width 200)+ 标签条溢出滚动 ──────────
await check('TI6', '长标题 + 溢出滚动:点中间一个标签,胶囊落在哪儿', async () => {
  const LONG = ['展开收起思考全文无效', '示美化方案', '标签条重叠排查', '预览端口选择器', '月历今天圆环', '拖拽排序落点']
  await api(
    M.page,
    (titles) =>
      window.api.store.load().then((s) =>
        window.api.store.save({
          ...s,
          tabs: titles.map((title, i) => ({
            id: `L${i + 1}`,
            title,
            model: '',
            effort: 'medium',
            mode: 'manual',
            projectId: 'pA',
            sessionId: null,
            log: []
          })),
          activeTabId: 'L1'
        })
      ),
    LONG
  )
  await M.page.reload()
  await M.page.waitForSelector('.pane--chat .tabbar .tab', { timeout: 15_000 })
  await sleep(800)
  const geom = await api(M.page, () => {
    const bar = document.querySelector('.pane--chat .tabbar')
    return { scrollW: bar.scrollWidth, clientW: bar.clientWidth, scrollLeft: bar.scrollLeft }
  })
  console.log(`    标签条 scrollWidth=${geom.scrollW} clientWidth=${geom.clientW}(溢出 ${geom.scrollW - geom.clientW}px)`)
  await M.page.locator(`${CHAT} .tab`).nth(3).click()
  await sleep(900)
  const s = await snap(CHAT)
  console.log(`    ${JSON.stringify(s)}`)
  await shot(M.page, 'tab-ind-long-titles')
  ok(Math.abs(s.dx) <= 1, `胶囊左缘与标签左缘的差(实际 ${s.dx}px)`)
  eq(s.overlap, 0, `与「${s.overlapWith}」的重叠像素`)
})

await check('TI7', '标签自己的位移确实还在播(交给了 FLIP,不是变成瞬移)', async () => {
  await M.page.locator(`${CHAT} .tab`).nth(1).click()
  await sleep(600)
  // 不 await:要在动画**跑着的时候**采样(FLIP 走 --dur-3 = 280ms)。
  const clicking = M.page.locator(`${CHAT} .tab`).nth(3).click()
  await sleep(90)
  const mid = await api(M.page, () =>
    [...document.querySelectorAll('.pane--chat .tabbar [data-flip]')]
      .map((el) => getComputedStyle(el).transform)
      .filter((t) => t && t !== 'none')
  )
  await clicking
  await sleep(600)
  const settled = await api(M.page, () =>
    [...document.querySelectorAll('.pane--chat .tabbar [data-flip]')]
      .map((el) => getComputedStyle(el).transform)
      .filter((t) => t && t !== 'none')
  )
  console.log(`    动画途中有位移的元素 ${mid.length} 个:${mid.slice(0, 3).join(' | ')}`)
  ok(mid.length > 0, `切换途中至少有一个标签正在 translate(实际 ${mid.length} 个)`)
  eq(settled.length, 0, '停稳之后还残留 transform 的元素个数')
})

await check('TI4', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()

// ── 倒影皮:花橙竖条(.tabbar::after,ind-x + 9px)与 safari 档钉在左侧的 ×(left: 8px)──
//
// 用户截图里胶囊左边那颗"彩色圆"就是这两样叠在一起:× 的圆底 + 从它上面压过去的橙竖条
// (`.tabbar::after` 带 z-index: 2,而 × 在 z-index:1 的活动标签里 ⇒ 竖条永远在上面)。
// 只有**鼠标**路径会显形 —— safari 档的活动标签平时 `.tab__close { opacity: 0 }`,点完
// 指针留在标签上才 hover 出来;⌘+数字 切换时指针不在标签上,所以看不见。
//
// 竖条和那 18px 的 padding 都是倒影皮自己的 CSS:没装那套皮这一段整个跳过。
const INVERT = skinNamed('倒影')
if (!INVERT) {
  for (const [id, name] of [
    ['DY1', '倒影皮 + 鼠标点标签:× 显形之后和花橙竖条不该叠在一起'],
    ['DY2', '键盘路径的对照:指针移开后 × 藏起来、竖条回来'],
    ['DY3', '胶囊偏 6px 之后,花橙竖条会不会贴到「转圈」那颗图标上']
  ])
    skip(id, name, '这份仓库里没装倒影皮')
  report()
  process.exit()
}
const D = await launchApp({
  dpr: 2, // 3px 的竖条要给人看,得有两倍图
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    'selena-state.json': {
      version: 1,
      skinId: INVERT,
      theme: 'dark',
      // ⚠️ 标题必须**长到顶住 `.tab` 的 max-width: 200px** —— 这是能不能复现的分水岭:
      //    倒影皮给活动标签加的 `padding-left: 18px` 在标签宽度自由时会真的把盒子撑宽
      //    8px,于是 `useTabIndicator` 里那个 ResizeObserver 每帧都被触发、过渡最后一帧
      //    顺手量到终值,偏移自己就没了(短标题 = 假绿)。顶到 max-width 之后 padding 只
      //    压缩标题、不改盒宽,RO 一次都不响,那 6px 就永久留在那儿。
      tabs: TABS.map((t, i) => ({ ...t, title: `${'展开收起思考全文无效'}${i + 1}` })),
      activeTabId: 't1'
    }
  }
})
await api(D.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await D.page.reload()
await D.page.waitForSelector('.pane--chat .tabbar .tab', { timeout: 15_000 })
await sleep(800)

/** 竖条(几何全靠变量算:伪元素拿不到 rect)与 × 的横向区间,以及 × 此刻的真实可见度。 */
const markVsClose = () =>
  api(D.page, () => {
    const bar = document.querySelector('.pane--chat .tabbar')
    const on = bar?.querySelector(':scope > .tab.is-active')
    if (!bar || !on) return null
    const indX = parseFloat(bar.style.getPropertyValue('--tab-ind-x') || '0')
    const cs = getComputedStyle(bar, '::after')
    const mark = { left: indX + 9, width: parseFloat(cs.width) || 0 }
    const btn = on.querySelector('.tab__close')
    const close = { left: on.offsetLeft + btn.offsetLeft, width: btn.offsetWidth }
    const hit = Math.min(mark.left + mark.width, close.left + close.width) - Math.max(mark.left, close.left)
    return {
      mark,
      close,
      // ⚠️ 判据必须采**真实 opacity**,不能只看几何:修法是"× 显形时竖条让位",竖条的
      //    坐标一个像素都没动,光量重叠会永远是红的;光量类名/规则在不在又会永远是绿的。
      markOpacity: parseFloat(cs.opacity),
      closeOpacity: parseFloat(getComputedStyle(btn).opacity),
      markZ: cs.zIndex,
      closeZ: getComputedStyle(btn).zIndex,
      overlap: Math.round(Math.max(0, hit) * 100) / 100
    }
  })

await check('DY1', '倒影皮 + 鼠标点标签:× 显形之后和花橙竖条不该叠在一起', async () => {
  await D.page.locator(`${CHAT} .tab`).nth(2).click()
  await sleep(900)
  // 指针留在标签上 —— 这正是鼠标路径与键盘路径唯一的区别。
  await sleep(300) // 让位是淡出(--dur-2),等它走完再采
  const r = await markVsClose()
  console.log(`    ${JSON.stringify(r)}`)
  await shot(D.page, 'tab-invert-close-vs-mark')
  // 局部大图:3px 的竖条在 1280 宽的整页图里看不出来,给人看要截标签条自己。
  await D.page.locator(`${CHAT} .tab.is-active`).screenshot({ path: 'e2e/shots/tab-invert-active-hover.png' })
  // 指针再往左挪到 × 自己身上 —— 那时它才带上 hover 底色(`text 14%` 混不透明底),
  // 也就是用户截图里那颗"蓝橙圆"的样子。
  await D.page.locator(`${CHAT} .tab.is-active .tab__close`).hover()
  await sleep(300)
  await D.page.locator(`${CHAT} .tab.is-active`).screenshot({ path: 'e2e/shots/tab-invert-active-closehover.png' })
  ok(r.closeOpacity > 0, `× 此刻可见(opacity ${r.closeOpacity})`)
  // 两条出路都算过:要么几何上根本不碰,要么碰了但不同时显形。
  ok(
    r.overlap === 0 || r.markOpacity === 0,
    `叠着 ${r.overlap}px 时竖条得让位(实际 markOpacity=${r.markOpacity}, closeOpacity=${r.closeOpacity})`
  )
})

await check('DY2', '键盘路径的对照:指针移开后 × 藏起来、竖条回来', async () => {
  await D.page.mouse.move(640, 500)
  await sleep(500)
  const r = await markVsClose()
  console.log(`    ${JSON.stringify(r)}`)
  await D.page.locator(`${CHAT} .tab.is-active`).screenshot({ path: 'e2e/shots/tab-invert-active-nohover.png' })
  eq(r.closeOpacity, 0, '指针移开后 × 的 opacity')
  // 让位不能变成"从此不显示" —— 这半条和上面那条一样重要。
  eq(r.markOpacity, 1, '指针移开后花橙竖条的 opacity')
})

await check('DY3', '胶囊偏 6px 之后,花橙竖条会不会贴到「转圈」那颗图标上', async () => {
  // ⚠️ 必须先造出 dx=+6 的那一态:上一个活动标签**不是第 1 个**时误差才不被 first-child
  //    抵消(见 TI1/TI2 的对照)。这也是用户那边的常态 —— 他是在中间几个标签之间点来点去。
  await D.page.locator(`${CHAT} .tab`).nth(1).click()
  await sleep(600)
  await D.page.locator(`${CHAT} .tab`).nth(3).click()
  await sleep(900)
  await D.page.mouse.move(640, 500) // 指针移开:用户说重叠在移开后依然在
  await sleep(300)
  // 活动标签此刻不忙,`.tab__fav` 不在 DOM 里 —— **不造节点**(插进去会把标签撑宽 21px,
  // 量的就不是原来那个布局了),改按公式算它会落在哪儿:`.tabnum` 是绝对定位的浮层、不参与
  // 排版,它就是 `.tab` 里第一个流内元素 ⇒ 左缘就是 padding-left,宽 14px。
  const r = await api(D.page, () => {
    const bar = document.querySelector('.pane--chat .tabbar')
    const on = bar.querySelector(':scope > .tab.is-active')
    const cs = getComputedStyle(on)
    const indX = parseFloat(bar.style.getPropertyValue('--tab-ind-x') || '0')
    const mark = { left: indX + 9, width: parseFloat(getComputedStyle(bar, '::after').width) || 0 }
    const box = { left: on.offsetLeft + parseFloat(cs.paddingLeft), width: 14 }
    const hit = Math.min(mark.left + mark.width, box.left + box.width) - Math.max(mark.left, box.left)
    return {
      dx: indX - on.offsetLeft,
      // 这 14px 的构成:旧活动标签同时退掉 `margin: 0 6px`(safari)和 `padding-left: 18px`
      // (倒影皮,标签宽度没顶到 max-width 时它真的撑盒子)—— 后面所有标签左移 20px,
      // 而新活动标签自己只吃回 6px 的左 margin。量在过渡起点 ⇒ 差值全留在指示条上。
      tabs: [...bar.querySelectorAll(':scope > .tab')].map((t) => `${t.offsetLeft}+${t.offsetWidth}`).join(' '),
      activePad: cs.paddingLeft,
      activeMargin: `${cs.marginLeft}/${cs.marginRight}`,
      activeMaxed: on.offsetWidth >= 200,
      mark,
      fav: box,
      // 净距:>0 = 还隔着这么多像素,<=0 = 贴上了/压上去了
      gap: Math.round((box.left - (mark.left + mark.width)) * 100) / 100,
      overlap: Math.round(Math.max(0, hit) * 100) / 100
    }
  })
  console.log(`    ${JSON.stringify(r)}`)
  ok(r.gap >= 4, `花橙竖条到转圈图标的净距(实际 ${r.gap}px,胶囊偏移 dx=${r.dx}px)`)
})

await D.app.close()
report()
