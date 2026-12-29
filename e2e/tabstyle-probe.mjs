// 五档标签条样式,每档都在**真实应用**里量一遍 + 各截一张图。
//
// 为什么值得留一支探针:这五档是一套 CSS 覆盖(styles.css「标签条的五种风格」),而它们改的正是
// 那些**平时没人量**的东西 —— 轨的底色、活动标签的面色、圆角、左内边距。三类翻车都不会报错,
// 只会看着不对:
//   ① 左槽跑偏 —— 每档自己写 padding,漏一档就和 `.pane__body` 的 16px 错开(align-probe 只量
//      当前那一档,所以那支探针发现不了"另外四档歪了");
//   ② 轨底色变成不透明 —— `--tabstrip` 里若引用 `var(--bg)`,自定义属性在**声明处**解析,
//      于是 :root 上永远拿到不透明的 #f5f6f8,mac 毛玻璃/壁纸档下轨会糊成一块实心板;
//   ③ 活动标签的面色和它下面那块内容不是同一个色 —— chrome 档的外翻圆角会退成两块贴片。
//
// 判据都取**计算值/盒子位置**,不是类名:属性写对了而实际没生效(被别的规则盖掉、盒模型算错)
// 照样是坏的。
//
// ⚠️ 2026-08-21:①里"预览那条也要对齐"这半句从这天起不再成立 —— `.preview__body` 改成了
//    `padding: 0`(styles.css「Preview pane」那段,右侧装的是整块界面不是卡片,留白会把
//    文件树/html 预览都裁窄一截),右侧内容从此**故意**贴着面板边缘(0),不再跟标签左缘
//    (16)对齐。这条不分五档 —— `.preview__body` 的规则不看 `data-tabstyle`,所以五档
//    「预览」这半句现在**都该**验"贴边",不是"和标签对齐";「对话」半句没受影响,照旧验对齐。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/tabstyle-probe.mjs
//       截图落在 e2e/shots/tabstyle-<档名>.png

import { launchApp, api, group, check, report, ok, shot, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('标签条的五种样式')

const P = projects()
/** 三个对话标签 —— 一个都不够:竖线、间隙、hover 都是**相邻**标签之间的事。 */
const TABS = ['t1', 't2', 't3'].map((id, i) => ({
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
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    // 右侧那条有「代码」「待办」两个固定标签,加上预览标签才是三类都在场。
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1' }
  }
})
await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB'])))
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await clickPanelToggle(M.page, '展开预览')
await M.page.waitForSelector('.pane--preview .tabbar .tab', { timeout: 15_000 })
// 右侧那条得真有一格**可关**的标签 —— TS-safari-close 量的就是它的 ×,而固定的「代码」不渲染 ×。
// c10fccf(预览走"抓到端口才开 tab")之后预览标签不再默认存在,得自己按那颗 `+` 造一格。
// 造完立刻切回「代码」:预览标签激活时右面板交给原生 WebContentsView,`.pane__body` 的左槽
// 量法跟着变,会把上面那条"标签左缘 = 内容左缘"的断言搅浑 —— 而这支探针要测的是标签条样式。
await M.page.locator('.pane--preview .tab__new').click()
await M.page.waitForSelector('.pane--preview .tabbar .tab[title^="预览"]', { timeout: 10_000 })
await M.page.locator('.pane--preview .tab--code').first().click()
await sleep(600)

/** 存档里没写过 tabStyle 时的默认档 —— 必须和 shared/store.ts 的 DEFAULT_TAB_STYLE 一致。 */
const DEFAULT_STYLE = 'safari'
/** 轨要有自己颜色的那几档(非活动标签没有底块,可见性全靠它)。 */
const COLORED_STRIP = new Set(['chrome', 'safari', 'firefox'])

/** 一块面板:标签盒子左缘、内容左缘(padding box)、轨底色、活动标签的面色与圆角。 */
const probe = (paneSel) =>
  api(
    M.page,
    (sel) => {
      const L = (el) => (el ? el.getBoundingClientRect().left : null)
      const pane = document.querySelector(sel)
      if (!pane) return null
      const base = L(pane)
      const bar = pane.querySelector('.tabbar')
      const tab = bar?.querySelector('.tab')
      const active = bar?.querySelector('.tab.is-active')
      const body = pane.querySelector('.pane__body')
      const pad = body ? parseFloat(getComputedStyle(body).paddingLeft) || 0 : null
      const rel = (v) => (v === null || v === undefined ? null : Math.round((v - base) * 100) / 100)
      const cs = active ? getComputedStyle(active) : null
      return {
        tab: rel(L(tab)),
        content: body && pad !== null ? rel(L(body) + pad) : null,
        strip: bar ? getComputedStyle(bar).backgroundColor : null,
        // 面色:2026-09-15 起活动标签自己的 background 是 transparent(见 styles.css「标签条
        // 的滑动指示条」)——填色块挪到了 `.tabbar::before` 上,跟着 cmd+num/点击滑
        // 过去,所以这里要读的是伪元素的计算样式,不是 .tab.is-active 自己的。
        face: bar ? getComputedStyle(bar, '::before').backgroundColor : null,
        paneFace: getComputedStyle(pane).backgroundColor,
        radius: cs?.borderTopLeftRadius ?? null,
        tabs: bar ? bar.querySelectorAll('.tab').length : 0
      }
    },
    paneSel
  )

/** safari 档的关闭按钮:它和别的档不一样 —— 钉在**左侧**、位置与标题长短无关、压在居中的标题上。
 *  三条都得量真的:`left` 写了但被 `right` 盖掉、z-index 写了但父级没有 relative、底色写了
 *  但取到的 token 是半透明的(毛玻璃档下 --tab-face 就是),写对了照样不生效。 */
const closeProbe = (paneSel) =>
  api(
    M.page,
    (sel) => {
      // ⚠️ 不能取第一个 .tab:右侧那条的头两个是「代码」「待办」这类**固定标签**,它们根本不渲染
      //    关闭按钮 —— 直接找第一个带 × 的标签再回推它所属的 .tab。
      const btn = document.querySelector(`${sel} .tabbar .tab .tab__close`)
      const tab = btn?.closest('.tab')
      if (!tab || !btn) return null
      const t = tab.getBoundingClientRect()
      const b = btn.getBoundingClientRect()
      const mid = { x: b.left + b.width / 2, y: b.top + b.height / 2 }
      return {
        offset: Math.round((b.left - t.left) * 100) / 100,
        // 在标签的左半边还是右半边(位置固定的另一面:它不该跟着标题跑)。
        side: mid.x < t.left + t.width / 2 ? 'left' : 'right',
        bg: getComputedStyle(btn).backgroundColor,
        // ★ "层级高于标题" 的地面真相:按钮中心那一点,命中测试打到的是谁。
        //   opacity:0 的元素照样参与命中,所以不用先 hover。
        topAt: document.elementFromPoint(mid.x, mid.y)?.className ?? null
      }
    },
    paneSel
  )

/** 把某一档盖到 <html> 上(设置面板走的是同一个属性,这里省掉点按钮那几步)。 */
const wear = async (style) => {
  await api(M.page, (s) => {
    document.documentElement.dataset.tabstyle = s
  }, style)
  await sleep(350)
}

const rgba = (s) => (s ?? '').match(/[\d.]+/g)?.map(Number) ?? []
/** 完全透明(alpha 0)—— 轨要有颜色的那几档不允许。 */
const isClear = (s) => {
  const v = rgba(s)
  return s === 'transparent' || (v.length === 4 && v[3] === 0)
}
/** 两个色**看得出区别**吗(任一通道差 >2,或 alpha 差 >0.03)。
 *  ⚠️ 刻意不去验「活动标签的面色 == 面板底色」:那条在 mac 毛玻璃档下**本来就不成立** ——
 *     活动标签取的是 --frost-panel(72% 白,styles.css 管它叫 "stronger surface"),面板底是
 *     --frost-veil(46%),两者不等是设计,不是 bug。能两个平台都成立的判据是"活动标签和轨
 *     必须分得出来"。 */
const distinct = (a, b) => {
  const x = rgba(a)
  const y = rgba(b)
  if (x.length < 3 || y.length < 3) return true
  const av = (v) => (v.length === 4 ? v[3] : 1)
  return [0, 1, 2].some((i) => Math.abs(x[i] - y[i]) > 2) || Math.abs(av(x) - av(y)) > 0.03
}

/** 差多少算齐。1px:内容卡片自带 1px 描边(同 align-probe)。 */
const TOL = 1

for (const style of ['safari', 'chrome', 'firefox', 'editor', 'underline']) {
  await check(`TS-${style}`, `★ ${style}:对话标签对齐内容/预览内容贴边,轨与面色都取对了色`, async () => {
    await wear(style)
    const chat = await probe('.pane--chat')
    const prev = await probe('.pane--preview')
    if (!chat || !prev) return ok(false, `${style}:量不到面板`)
    // 截图 + 读数都在断言**之前**:ok() 一旦不成立就抛,后面的断言和截图全不执行 ——
    // 而查一个"看着不对"的样式,图和完整读数正是要看的东西。
    await shot(M.page, `tabstyle-${style}`)
    console.log(`    [${style}] 对话 ${JSON.stringify(chat)}`)
    console.log(`    [${style}] 预览 ${JSON.stringify(prev)}`)

    // ① 左槽 —— 每档自己写 padding,这是唯一会被"顺手改一个数"破掉的地方。
    // 「对话」验的仍是"标签左缘 = 内容左缘"(16 对 16);「预览」2026-08-21 起故意不再对齐
    // (见文件头)——那半句改验"内容贴边"(0),且这条不看 `data-tabstyle`,五档结论一样。
    if (chat.tab === null || chat.content === null) {
      ok(false, `${style}/对话:量不到(tab=${chat.tab} 内容=${chat.content})`)
    } else {
      const d = Math.round((chat.tab - chat.content) * 100) / 100
      ok(Math.abs(d) <= TOL, `${style}/对话:标签左缘 +${chat.tab} vs 内容左缘 +${chat.content}(差 ${d}px)`)
    }
    if (prev.content === null) {
      ok(false, `${style}/预览:量不到内容左缘`)
    } else {
      ok(Math.abs(prev.content) <= TOL, `${style}/预览:内容左缘 +${prev.content}(该贴边 +0)`)
    }

    // ② 轨底色 —— chrome/safari/firefox 的非活动标签没有底块,轨一透它们就退成裸文字。
    if (COLORED_STRIP.has(style)) {
      ok(!isClear(chat.strip), `${style}/对话:轨有自己的底色(${chat.strip})`)
      ok(!isClear(prev.strip), `${style}/预览:轨有自己的底色(${prev.strip})`)
    }

    // ③ 活动标签得跟轨分得出来。underline 档的活动标签**刻意**没有底块(它靠底线),跳过。
    if (style !== 'underline') {
      ok(!isClear(chat.face), `${style}/对话:活动标签有面色(${chat.face})`)
      ok(distinct(chat.face, chat.strip), `${style}/对话:活动标签 ${chat.face} 与轨 ${chat.strip} 分得出来`)
      ok(distinct(prev.face, prev.strip), `${style}/预览:活动标签 ${prev.face} 与轨 ${prev.strip} 分得出来`)
    }

    ok(chat.tabs === 3, `对话那条有 3 个标签(实际 ${chat.tabs})`)
  })
}

await check('TS-safari-close', '★ safari:× 钉在左侧、压在标题之上、底色不透明', async () => {
  await wear('safari')
  for (const [label, sel] of [
    ['对话', '.pane--chat'],
    ['预览', '.pane--preview']
  ]) {
    const c = await closeProbe(sel)
    if (!c) {
      ok(false, `${label}:量不到关闭按钮`)
      continue
    }
    console.log(`    [safari/${label}] × ${JSON.stringify(c)}`)
    // 8px = 与 .tab__fav 同心(padding 10 + 14/2 = 8 + 18/2)。给 1px 容差。
    ok(c.side === 'left' && Math.abs(c.offset - 8) <= 1, `${label}:× 在左侧 +8(实际 ${c.side} +${c.offset})`)
    // ⚠️ 半透明 = 标题从底下透出来两层字叠一起。alpha 必须是 1(rgb(...) 没有第四个数,即 1)。
    const v = rgba(c.bg)
    ok(v.length >= 3 && (v.length < 4 || v[3] === 1), `${label}:× 的底不透明(${c.bg})`)
    ok(/tab__close/.test(c.topAt ?? ''), `${label}:× 中心那点命中的是它自己(实际 ${c.topAt})`)
  }
})

/** 顶栏**项目**标签的 ×。safari 档下它照 .tab__close 的做法压在前缀的文件夹图标上、图标同时
 *  淡出;另外四档留在名字右边、排在流里。
 *  ⚠️ 判据取的是**盒子位置和计算后的 opacity**,不是 `position`/`order` 的声明值:属性写对了
 *     而没生效(父级不是 relative、被 narrow-window 那几条 @container 规则盖掉、:has 选错了
 *     层)照样是坏的。 */
const ptabClose = () =>
  api(M.page, () => {
    // 日常那个标签根本不渲染 × —— 直接找第一个带 × 的,再回推它所属的标签。
    const btn = document.querySelector('.ptabs__tab .ptabs__close')
    const tab = btn?.closest('.ptabs__tab')
    const label = tab?.querySelector('.ptabs__label')
    const ico = tab?.querySelector('.ptabs__ico')
    const sun = document.querySelector('.ptabs__tab--daily .ptabs__ico')
    if (!btn || !tab || !label || !ico || !sun) return null
    const mid = (r) => r.left + r.width / 2
    const midY = (r) => r.top + r.height / 2
    const r2 = (v) => Math.round(v * 100) / 100
    const t = tab.getBoundingClientRect()
    const b = btn.getBoundingClientRect()
    const g = ico.getBoundingClientRect()
    return {
      side: mid(b) < mid(t) ? 'left' : 'right',
      offset: r2(b.left - t.left),
      // × 与文件夹图标**同心**吗(safari 档的全部要求就是这一条,±1px)。两个轴都要量:
      // 横轴靠 left 的算式,纵轴靠"绝对定位子元素的静态位置 = 父级 align-items: center" ——
      // 后者是隐式的,父级的 align-items 一改就悄悄歪掉,而且只歪一两个像素,肉眼未必抓得住。
      offCenter: r2(mid(b) - mid(g)),
      offCenterY: r2(midY(b) - midY(g)),
      // 两个盒子各自的尺寸 —— 同心但一个 16 一个 20,盖上去仍然是错的。
      box: `${r2(b.width)}×${r2(b.height)} vs ico ${r2(g.width)}×${r2(g.height)}`,
      // × 排在名字之前还是之后 —— 另外四档要的是"之后"。
      beforeLabel: b.right <= label.getBoundingClientRect().left,
      // 图标让位了没有。⚠️ 读的是 hover 状态下的计算值,所以调用方必须先 hover。
      icoOpacity: Number(getComputedStyle(ico).opacity),
      // 日常那个标签没有 × —— 它的太阳**不许**跟着淡出,否则就是个空槽。
      sunOpacity: Number(getComputedStyle(sun).opacity)
    }
  })

await check('TS-ptabs-close', '★ 项目标签的 ×:safari 压在文件夹图标上,其余四档留在名字右边', async () => {
  const tab = M.page.locator('.ptabs__tab:has(.ptabs__close)').first()
  for (const style of ['safari', 'chrome', 'firefox', 'editor', 'underline']) {
    await wear(style)
    // × 平时是 opacity 0 的,不 hover 量到的是"没露面时的位置"。
    await tab.hover()
    await sleep(250)
    const c = await ptabClose()
    if (!c) {
      ok(false, `${style}:量不到项目标签的 ×`)
      continue
    }
    console.log(`    [${style}] 项目标签 × ${JSON.stringify(c)}`)
    if (style === 'safari') {
      ok(c.side === 'left', `safari:× 在标签左半边(实际 ${c.side} +${c.offset})`)
      ok(Math.abs(c.offCenter) <= 1, `safari:× 与文件夹图标横向同心(偏 ${c.offCenter}px)`)
      ok(Math.abs(c.offCenterY) <= 1, `safari:× 与文件夹图标纵向同心(偏 ${c.offCenterY}px)`)
      ok(c.icoOpacity === 0, `safari:被压住的文件夹图标让位了(opacity ${c.icoOpacity})`)
      ok(c.sunOpacity === 1, `safari:日常那个标签的太阳不受影响(opacity ${c.sunOpacity})`)
      // 编号亮起来时图标整体右移一格,× 得跟过去(`:has(.ptabs__num.is-on)` 那条)。
      // 直接给 DOM 加类而不是去开设置:要验的是**这条 CSS**,而 is-on 来自 tab-numbers 的
      // 模块级 store —— 从设置绕一圈只是把同一个类名换个来源。
      await api(M.page, () => {
        // ⚠️ 必须是 ptabClose() 量的那一个。`.ptabs__tab .ptabs__num` 的头一个是**日常**的
        //    (它排在最前、而且没有 ×),点亮它这条断言就恒真恒过。
        document.querySelector('.ptabs__tab:has(.ptabs__close) .ptabs__num')?.classList.add('is-on')
      })
      await sleep(300)
      const lit = await ptabClose()
      console.log(`    [safari/编号亮] 项目标签 × ${JSON.stringify(lit)}`)
      ok(
        Math.abs(lit.offCenter) <= 1 && Math.abs(lit.offCenterY) <= 1,
        `safari/编号亮:× 跟着图标右移、仍同心(偏 ${lit.offCenter} / ${lit.offCenterY}px)`
      )
      await api(M.page, () => {
        // ⚠️ 必须是 ptabClose() 量的那一个。`.ptabs__tab .ptabs__num` 的头一个是**日常**的
        //    (它排在最前、而且没有 ×),点亮它这条断言就恒真恒过。
        document.querySelector('.ptabs__tab:has(.ptabs__close) .ptabs__num')?.classList.remove('is-on')
      })
      await sleep(300)
    } else {
      ok(c.side === 'right', `${style}:× 在标签右半边(实际 ${c.side} +${c.offset})`)
      ok(!c.beforeLabel, `${style}:× 排在名字之后`)
      ok(c.icoOpacity === 1, `${style}:文件夹图标照常显示(opacity ${c.icoOpacity})`)
    }
  }
  // 鼠标挪开,别把 hover 态留给后面的断言。
  await M.page.mouse.move(0, 400)
})

// 五档各自都对,还得钉住"没选过的人看到的是哪一档" —— 默认值散落在三处(shared 的
// DEFAULT_TAB_STYLE、main 的 DEFAULT_STATE、index.html 的预置属性),对不上就会启动闪一下。
await check('TS-default', '★ 没存过 tabStyle 时落在默认档(index.html 的预置 = 代码里的默认)', async () => {
  const attr = await api(M.page, () => document.documentElement.getAttribute('data-tabstyle'))
  // 这一支 seed 的 selena-state.json 里没有 tabStyle 字段 —— 所以现在这个值就是"没存过"的结果。
  await M.page.reload()
  await M.page.waitForSelector('.tabbar .tab', { timeout: 15_000 })
  await sleep(500)
  const after = await api(M.page, () => document.documentElement.getAttribute('data-tabstyle'))
  ok(after === DEFAULT_STYLE, `重开之后是默认档 ${DEFAULT_STYLE}(实际 ${after};上一轮盖的是 ${attr})`)
})

// ⚠️ 别忘了 close:harness 没有自动收尾,不关的话 electron 一直挂着、node 也就不退出
// (探针看着像"跑了十分钟还没完",实际早跑完了)。
await M.app.close().catch(() => {})
report()
