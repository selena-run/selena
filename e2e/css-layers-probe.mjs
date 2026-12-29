// z-index 分层的**命中测试** —— 「模态真的在最上面吗」只有真渲染 + elementFromPoint 答得了。
//
// 三条验证,第 2 条是这个探针存在的理由:
//   ① 正向命中:模态开着时,卡片中心与四角点下去,命中的必须是模态自己。
//   ② **反向命中**:模态开着时**强制显示**秘书抽屉再点一次。常态下 App.tsx 的 `modalUp` 已经
//      把抽屉整个 display:none 掉了(`open={butlerOpen && !modalUp}`)—— 那是一个 JS 绕法在
//      替 CSS 兜底。不强制显示,改前改后都是绿的 = **假绿**,这条断言等于没写。
//      ⚠️ 2026-10-01 起这一条**退休成 skip**,见下面②那段的头注 —— 秘书也挪进了原生
//      `WebContentsView`,和下面这条「原生预览不在这个平面里」是同一件事。
//   ③ 层叠上下文探针:`backdrop-filter` / `transform` / `filter` / `opacity<1` / `isolation`
//      都会造层叠上下文,里面的元素 z-index 再高也出不去自己那一层。必须在**毛玻璃 + 壁纸
//      都开**的组合下跑 —— `.pane--chat` 只有那时才有 backdrop-filter。
//
// ⚠️ 原生 `WebContentsView`(右侧预览、**2026-10-01 起秘书抽屉也是**)**不在这个平面里**:
//    它们画在所有 DOM 之上,z-index 对它们一个字都不管用。让模态盖住预览的唯一机制是
//    App.tsx 的 `overlayUp → previewVisible`;秘书则是 `butlerShown` 经 IPC 告诉主进程
//    "该不该显示"(`window.api?.butlerView.sync(butlerShown)`,main/butler-view.ts 的
//    `setVisible`),同一类 JS 让位,不是 CSS。这个探针管不到它们,别以为绿了就万事大吉。
//
// 跑法:node e2e/css-layers-probe.mjs

import { check, eq, group, launchApp, ok, report, skip, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const P = projects()
// 种一个会话进去:这个探针本身只开设置/通知,但没有会话的话主界面是空项目态,
// `.pane--chat`(第 ③ 组要的那块毛玻璃)根本不存在。
const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})

/** 在若干采样点上问「这里最上面是谁」,返回每点命中的元素链(最内 → 往外 3 层)。 */
const hitsOn = (page, sel) =>
  page.evaluate((s) => {
    const card = document.querySelector(s)
    if (!card) return null
    const b = card.getBoundingClientRect()
    if (b.width < 4 || b.height < 4) return null
    // 中心 + 四角内缩 4px(正好在边框里侧,是最容易被别的浮层压住的地方)
    const pts = [
      ['中心', b.left + b.width / 2, b.top + b.height / 2],
      ['左上', b.left + 4, b.top + 4],
      ['右上', b.right - 4, b.top + 4],
      ['左下', b.left + 4, b.bottom - 4],
      ['右下', b.right - 4, b.bottom - 4]
    ]
    return pts.map(([name, x, y]) => {
      const el = document.elementFromPoint(x, y)
      const chain = []
      for (let n = el, i = 0; n && i < 6; n = n.parentElement, i++) {
        chain.push(`${n.tagName.toLowerCase()}${n.className ? '.' + String(n.className).split(/\s+/)[0] : ''}`)
      }
      return { name, chain }
    })
  }, sel)

/** 命中链里有没有出现模态自己。 */
const inModal = (h) => h.chain.some((c) => c.startsWith('div.perm-card') || c.startsWith('div.perm-overlay'))

// ── .perm-overlay 家族 ──────────────────────────────────────────────────────
//
// 两种走**真交互**开(每种的卡片类名不同,不能只找 .perm-card)。
// ⚠️ 「找文件」(helm,2026-08-17 之前是 `.qopen`)刻意**不**在这里点:它的触发是主进程
//    注册的**全局快捷键**(`shortcut:quick-open`,键位现在是 `⌥M p f`),page.keyboard
//    到不了 before-input-event;而且它还要求当前项目是"代码可达"的。为它造一套
//    sendInputEvent + 真项目不划算 —— 它的层级由第 ④ 组按样式表静态断言
//    (`.helm` 与 `.perm-overlay` 同一档 +1)。
// ⚠️ **权限卡 2026-08-18 起不在这份名单里了**:B1 把它从 `.perm-overlay` 模态改成了长在
//    时间线里的 `.perm-inline`。它现在**应该**被抽屉盖住(它就是一段普通内容),拿这一组
//    去测它等于把"已经修好的事"当成回归。它自己的探针是 e2e/perm-inline-probe.mjs。
const MODALS = [
  { name: '设置', card: '.settings--split', open: async () => {
      await page.locator('.titlebar__icon-btn[aria-label="设置"]').first().click()
      await page.waitForSelector('.settings__navitem', { timeout: 4000 })
    } },
  { name: '通知', card: '.perm-overlay[aria-label="通知"] .settings', open: async () => {
      await page.locator('.titlebar__icon-btn[aria-label="通知"]').first().click()
      await page.waitForSelector('.perm-overlay[aria-label="通知"]', { timeout: 4000 })
    } }
]

/** 关掉当前所有 .perm-overlay,并**确认真的关掉了** —— 不确认的话下一条会被上一张卡挡住,
 *  报出来的错会是"点不到按钮",指向完全错误的方向(第一版就是这么误导人的)。 */
async function closeAll() {
  for (let i = 0; i < 4; i++) {
    const n = await page.evaluate(() => document.querySelectorAll('.perm-overlay, .helm').length)
    if (!n) return
    await page.keyboard.press('Escape')
    await sleep(220)
  }
  const left = await page.evaluate(() =>
    [...document.querySelectorAll('.perm-overlay, .helm')].map((e) => e.getAttribute('aria-label'))
  )
  if (left.length) throw new Error(`Escape 关不掉这些模态:${left.join(', ')}`)
}

group('① 正向命中:模态卡片的五个采样点都命中模态自己')

for (const m of MODALS) {
  await check(`L1·${m.name}`, `${m.name}:五点全在模态上`, async () => {
    await closeAll()
    try {
      await m.open()
    } catch (e) {
      throw new Error(`打不开「${m.name}」—— 触发方式变了,把这个探针一起改(${e.message})`, { cause: e })
    }
    await sleep(250)
    const hits = await hitsOn(page, m.card)
    ok(hits, `卡片 ${m.card} 没渲染出来或尺寸为 0`)
    const bad = hits.filter((h) => !inModal(h))
    eq(
      bad.map((b) => `${b.name} → ${b.chain.slice(0, 3).join(' > ')}`),
      [],
      '这些采样点被别的东西盖住了'
    )
    await closeAll()
  })
}

// ── ② 反向命中(这条才是真正的回归闸,2026-10-01 起退休成 skip) ─────────────
group('② 反向命中:强制显示抽屉后模态仍在最上面')

// ⚠️ Stage 3e 把 `<ButlerHub>` 挪进了独立、透明背景的原生 `WebContentsView`(同 preview 那块
// 站点预览的架构),`.butler-drawer` 这个 DOM 节点已经不在主窗口这份文档里了 —— 这条测试
// 原本靠「强制把 `.butler-drawer` 的 display/visibility/opacity 都改成可见,看 CSS z-index
// 能不能让它盖住模态」来验证反向命中,而这个节点现在根本不存在于 `page` 能 querySelector
// 到的文档里,`document.querySelector('.butler-drawer')` 恒为 null。
//
// 这不是选择器改一下就能机械修复的事:秘书和模态之间"谁盖住谁"从**CSS z-index 竞争**
// 变成了**JS 让位**(`butlerShown` → `window.api.butlerView.sync()` → main 进程
// `ButlerViewManager.setVisible()`),和右侧预览对模态让位的机制(`overlayUp → previewVisible`)
// 是同一类——而上面文件头那句「原生 WebContentsView 不在这个平面里,这个探针管不到它」
// 本来就是为预览写的,现在原样适用在秘书身上。真正要守的回归闸是「模态开着时
// `butlerShown` 必须为假」,那条属于 App.tsx 的产品逻辑(`modalUpNonScratch`),不是这个
// 专门测 CSS 层叠的探针能验的东西,这里只能老实 skip。
skip(
  'L2',
  '抽屉被强制显示时,模态卡片五点仍不被它盖住',
  '助理和预览一样挪进了原生 WebContentsView,`.butler-drawer` 已经不在主窗口文档里,没法再用 CSS z-index 强制显示来测;真正的让位机制是 butlerShown → butlerView.sync(),属于 App.tsx 的产品逻辑而不是这支 CSS 层叠探针能覆盖的'
)

// ── ③ 层叠上下文探针 ────────────────────────────────────────────────────────
group('③ 层叠上下文:用 --z-* 的元素别被祖先关在自己那一层里')

await check('L3', '毛玻璃 + 壁纸都开时,所有分层元素同处一个层叠上下文', async () => {
  // .pane--chat 只有毛玻璃开着才有 backdrop-filter —— 不开这一档等于没验。
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-platform', 'darwin')
    document.documentElement.style.setProperty('--wallpaper-pane', '60%')
    document.documentElement.style.setProperty('--wallpaper-blur', '10px')
  })
  await sleep(200)
  const groups = await page.evaluate(() => {
    // ⚠️ 判据不是"有没有祖先建了层叠上下文" —— 那样必然假红:`.app` 自己就带
    //    `isolation: isolate`(刻意的,给玻璃卡的 backdrop-filter 定采样边界),于是**每个**
    //    分层元素都"被关住",而它们全被关在**同一个**盒子里,相对次序一点没变。
    //    真正的坏法是**两个分层元素落在不同的上下文里** —— 那时比它们的 z-index 毫无意义,
    //    数字调到多大都出不去。所以断言的是:最近的那个上下文只有一个。
    const ctxOf = (el) => {
      for (let n = el.parentElement; n; n = n.parentElement) {
        const p = getComputedStyle(n)
        const why = []
        if (p.transform !== 'none') why.push('transform')
        if (p.filter !== 'none') why.push('filter')
        if (p.backdropFilter && p.backdropFilter !== 'none') why.push('backdrop-filter')
        if (parseFloat(p.opacity) < 1) why.push(`opacity ${p.opacity}`)
        if (p.isolation === 'isolate') why.push('isolation')
        if (p.willChange && /transform|filter|opacity/.test(p.willChange)) why.push(`will-change ${p.willChange}`)
        if (!why.length) continue
        const tag = `${n.tagName.toLowerCase()}${n.className ? '.' + String(n.className).split(/\s+/)[0] : ''}`
        return `${tag}(${why.join(',')})`
      }
      return '<root>'
    }
    const byCtx = {}
    for (const el of document.querySelectorAll('*')) {
      const cs = getComputedStyle(el)
      const z = parseInt(cs.zIndex, 10)
      // 只看真正参与全局排序的(≥ --z-titlebar 的 200);局部层叠的裸数字(-1…8)活在各自
      // 上下文里、跟全局排序无关,不该被这条管。
      if (!Number.isFinite(z) || z < 200) continue
      if (cs.position === 'static') continue
      const key = ctxOf(el)
      const tag = `${el.tagName.toLowerCase()}${el.className ? '.' + String(el.className).split(/\s+/)[0] : ''}(z=${z})`
      ;(byCtx[key] ||= []).push(tag)
    }
    return byCtx
  })
  const keys = Object.keys(groups)
  ok(keys.length > 0, '一个分层元素都没找到 —— 选择器或阈值坏了,这条会是假绿')
  eq(
    keys.length,
    1,
    `分层元素散落在 ${keys.length} 个不同的层叠上下文里,跨组比 z-index 没有意义(解法是**先 portal 到 body**,不是调高数字):\n` +
      keys.map((k) => `  ${k} → ${groups[k].join(', ')}`).join('\n')
  )
})

// ── ④ 档位排序(静态,补上点不到的那几个) ───────────────────────────────────
group('④ 档位排序:按样式表读真实 z-index,钉住相对次序')

await check('L4', '八个浮层的相对次序符合分层表', async () => {
  // 直接从样式表里取,不依赖"这个浮层此刻在屏幕上" —— 灯箱、which-key、快速打开、错误页
  // 都很难在探针里同时摆出来,而它们恰恰是最需要钉住次序的几个。
  //
  // ⚠️ `.butler-drawer` 2026-10-01 起从这张表里除名:它仍然在 styles.css 里设着 z-index
  // (那份 CSS 现在是秘书自己那个独立 WebContentsView 文档在用),但这条规则再也不会和下面
  // 这几个选择器在**同一份文档**里竞争层叠 —— 秘书的可见性现在是 `main/butler-view.ts` 按
  // `butlerShown` 整块 `setVisible()`,和右侧站点预览同一类(那块预览从一开始就没上过这张
  // 表)。留着它比较只是在验证一个和真实渲染无关的历史数字,见文件头和 L2 那段 skip 的注释。
  const z = await page.evaluate(() => {
    const want = ['.titlebar', '.gitmenu', '.perm-overlay', '.helm', '.lightbox', '.linkmenu', '.whichkey', '.errbox--full']
    const out = {}
    const el = document.createElement('div')
    el.style.cssText = 'position:fixed;visibility:hidden'
    document.body.appendChild(el)
    const visit = (rules) => {
      for (const r of rules) {
        if (r.style && r.selectorText) {
          for (const w of want) {
            // 选择器可能是 `.a, .b` 的组合;逐段比。
            if (!r.selectorText.split(',').some((s) => s.trim() === w)) continue
            const raw = r.style.getPropertyValue('z-index')
            if (!raw) continue
            // z-index 现在是 var()/calc(),要让浏览器求值 —— 直接读原文比不了大小。
            el.style.zIndex = raw
            out[w] = parseInt(getComputedStyle(el).zIndex, 10)
          }
        }
        if (r.cssRules && r.cssRules.length) visit(r.cssRules)
      }
    }
    for (const s of document.styleSheets) {
      try {
        visit(s.cssRules)
      } catch {
        /* 跨源 */
      }
    }
    el.remove()
    return out
  })
  const missing = ['.titlebar', '.gitmenu', '.perm-overlay', '.helm', '.lightbox', '.linkmenu', '.whichkey', '.errbox--full'].filter(
    (s) => !Number.isFinite(z[s])
  )
  eq(missing, [], '这些选择器的 z-index 读不到 —— 它们改名或不再设 z-index 了,把这个探针一起改')
  const order = [
    ['.titlebar', '.gitmenu'],
    ['.gitmenu', '.perm-overlay'],
    ['.perm-overlay', '.helm'],
    ['.helm', '.lightbox'],
    ['.lightbox', '.linkmenu'],
    ['.linkmenu', '.whichkey'],
    ['.whichkey', '.errbox--full']
  ]
  const bad = order.filter(([a, b]) => !(z[a] < z[b])).map(([a, b]) => `${a}(${z[a]}) 应低于 ${b}(${z[b]})`)
  eq(bad, [], '层级次序反了')
})

await app.close()
process.exit(report() ? 0 : 1)
