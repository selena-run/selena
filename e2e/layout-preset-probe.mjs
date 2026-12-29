// 标题栏那颗「布局预设」下拉(E 组)—— `node e2e/layout-preset-probe.mjs`
//
// 单测(src/shared/layouts.test.ts)钉的是**那张表的八处接线**:命令注册了没、名字有没有、
// 前缀键配了没。它一个像素都看不见。这支探针补的正是看得见的那一半,而两条断言都是
// 用户 2026-08-18 当场报出来的形状:
//
//   P2 **下拉被秘书整个盖住**(用户原话:「希望像点击设置那样秘书面板消失」)。
//      根因不是 z-index —— `.butler-drawer` 是 150、`.picker__menu` 比它低,而秘书
//      **就是从标题栏那颗头像垂下来的**,和所有向下展开的下拉共占同一片。修法是让她
//      为标题栏下拉让位:`butlerShown = butlerOpen && !modalUp && !titlebarPopover`
//      (App.tsx)。判据用 `elementFromPoint` 而不是读 CSS —— 「谁在最上面」只有
//      命中测试答得了(同 css-layers-probe 的立场)。
//
//   P4 让位必须是**借的不是抢的**:关掉下拉,秘书要自己滑回来。少了这条,一个
//      "开下拉时把她 setButlerOpen(false)" 的错误实现也能让 P2 全绿。
//
// P1 / P3 顺带把 E 组的主路径钉上(按钮上写的是当前布局、选一条四块面板真的照摆),
// 那两条从前只有单测,没人验过它在真窗口里连不连得通。

import { check, eq, group, launchApp, ok, report, sleep, clickPanelToggle } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

const P = projects()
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

// 2026-11-04 起标题栏只剩一颗「布局」图标按钮(三预设 + 四开关都在它的浮层里),
// 10-22 那次"够宽就摊开、按钮 display:none"整段撤了 —— 不用再把窗口收窄才看得见它。
await page.locator('.layoutpick__btn').waitFor({ state: 'visible', timeout: 8000 })

const pickBtn = page.locator('.layoutpick__btn')
const menu = page.locator('.layoutpick__menu')
/** 按名字点一条预设。 */
const presetRows = page.locator('.layoutpick__menu [role="menuitemradio"]')
const panelRows = page.locator('.layoutpick__menu [role="menuitemcheckbox"]')
const choose = (label) => presetRows.filter({ hasText: label }).first().click()

/** 四块面板此刻的开合 —— 读布局按钮上的 data-panel-*(浮层关着也读得到),
 *  并且**对着真实 DOM 交叉核一遍**:属性和面板本身对不上的话,这个读数就是在自说自话。 */
const panelsNow = () =>
  page.evaluate(() => {
    const b = document.querySelector('.titlebar .layoutpick__btn')
    const attr = (id) => String(b?.getAttribute(`data-panel-${id}`) === '1')
    const real = {
      toolbar: String(!!document.querySelector('.projbar')),
      right: String(!!document.querySelector('.pane--preview'))
    }
    const out = { toolbar: attr('toolbar'), terminal: attr('terminal'), history: attr('history'), right: attr('right') }
    for (const k of Object.keys(real)) {
      if (real[k] !== out[k]) out[k] = `属性说 ${out[k]}、DOM 说 ${real[k]}`
    }
    return out
  })

/** 秘书此刻**占不占屏幕**。Stage 3e 起她活在独立的 WebContentsView 里,这份主窗口
 *  文档里根本没有 `.butler-drawer` 这个元素了,查不了 display/尺寸 —— 改用 App.tsx 同步到
 *  `<html data-butler-state>` 的状态位代理('open' = 显示,'hidden'/'leaving' = 不显示),
 *  这正是驱动 `butlerView.sync()` 那条 IPC 链路的同一个 butlerShown 布尔值的镜像。 */
const butlerNow = () =>
  page.evaluate(() => {
    const state = document.documentElement.dataset.butlerState
    return { state, shown: state === 'open' }
  })

/** 下拉的五个采样点上,最上面的是不是它自己。 */
const menuHits = () =>
  page.evaluate(() => {
    const m = document.querySelector('.layoutpick__menu')
    if (!m) return null
    const b = m.getBoundingClientRect()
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
      for (let n = el, i = 0; n && i < 5; n = n.parentElement, i++) {
        chain.push(`${n.tagName.toLowerCase()}${n.className ? '.' + String(n.className).split(/\s+/)[0] : ''}`)
      }
      return { name, mine: Boolean(el && m.contains(el)), chain }
    })
  })

group('① 按钮上写的是此刻这套布局')

await check('P1', '按钮读得出当前布局;不对应任何预设时写「自定」', async () => {
  await page.waitForSelector('.layoutpick__btn', { timeout: 8000 })
  const before = await pickBtn.getAttribute('aria-label')
  ok(before?.startsWith('布局:'), `按钮的 aria-label 应以「布局:」开头,现在是「${before}」`)
  // 摆成「全开」,按钮必须跟着变 —— 这条同时验了 matchLayout 在真状态上跑得通。
  await pickBtn.click()
  await menu.waitFor({ timeout: 4000 })
  eq(await presetRows.count(), 3, '三条预设都在(浮层里没有「自定」这一项)')
  await choose('全开')
  await sleep(400)
  eq(await pickBtn.getAttribute('aria-label'), '布局:全开', '选完「全开」按钮就该写「全开」')
  // 单独翻一块 ⇒ 这套开合不再对应任何预设。
  await clickPanelToggle(page, '底部终端')
  await sleep(400)
  eq(await pickBtn.getAttribute('aria-label'), '布局:自定', '手动动过一块之后写「自定」')
})

group('② 下拉不许被助理盖住(用户 2026-08-18 报的那条)')

await check('P2', '助理开着时点布局预设:她让位,下拉五点全命中它自己', async () => {
  await page.locator('.titlebar__butler-btn').click()
  await page.waitForSelector('html[data-butler-state="open"]', { timeout: 5000 })
  await sleep(600) // 出场动画
  const up = await butlerNow()
  // 这一句是防假绿的闸:她要是本来就没显示出来,下面那条断言等于没写。
  ok(up.shown, `先得让助理真的处于显示状态(现在 state=${up.state})`)

  await pickBtn.click()
  await menu.waitFor({ timeout: 4000 })
  await sleep(350)
  const gone = await butlerNow()
  ok(!gone.shown, `下拉开着时助理该让位(现在 state=${gone.state})`)
  // ⚠️ 2026-10-01 起 `.butler-drawer` 活在独立的原生 WebContentsView 里(Stage 3e),
  // 不再是主窗口这份文档的 DOM 节点 —— `elementFromPoint` 天生看不到它,哪怕让位失败、
  // 她视觉上仍然盖在下拉上面,这份命中测试也测不出来(和 css-layers-probe.mjs 的 L2
  // 是同一类"挪进独立文档后命中测试失效"的缺口)。她那一半的证据已经改由上面的
  // state 翻转(butlerShown → data-butler-state)来扛;这条命中测试现在只还能守住
  // "没有同文档里的别的东西挡住下拉"这个更窄的范围。
  const hits = await menuHits()
  ok(hits, '下拉没渲染出来或尺寸为 0')
  const bad = hits.filter((h) => !h.mine)
  eq(bad.map((b) => `${b.name} → ${b.chain.slice(0, 3).join(' > ')}`), [], '这些采样点被别的东西盖住了')
})

group('③ 选一条,四块面板真的照它摆')

await check('P3', '「专注」四块全收、「全开」四块全开 —— 走的是真按钮不是内部状态', async () => {
  await choose('专注')
  await sleep(500)
  eq(await panelsNow(), { toolbar: 'false', terminal: 'false', history: 'false', right: 'false' }, '「专注」= 四块全收')
  await pickBtn.click()
  await menu.waitFor({ timeout: 4000 })
  await choose('全开')
  await sleep(500)
  eq(await panelsNow(), { toolbar: 'true', terminal: 'true', history: 'true', right: 'true' }, '「全开」= 四块全开')
})

group('④ 让位是借的不是抢的')

await check('P4', '下拉一关助理自己滑回来(她的开合状态没被下拉改掉)', async () => {
  // ⚠️ 不能接着 P3 的现场验 —— P3 最后选的是「全开」,它**展开了右侧面板**,而
  //    `usePanels({ right: (open) => { if (open) yieldRightPane() } })`(App.tsx:974-979)
  //    本来就写着「展开右侧面板就收秘书」。那时她是真被关掉了(aria-expanded=false),
  //    不是让位 —— 拿那个现场当"让位没还回来"判红是冤枉。(2026-08-18 第一版就踩了这个。)
  //    所以重新摆一次:开她 → 开下拉 → **Esc 关下拉**(不选任何预设,不碰面板)→ 她回来。
  await page.locator('.titlebar__butler-btn').click()
  await page.waitForSelector('html[data-butler-state="open"]', { timeout: 5000 })
  await sleep(600)
  ok((await butlerNow()).shown, '先把她摆回屏幕上')
  await pickBtn.click()
  await menu.waitFor({ timeout: 4000 })
  await sleep(350)
  ok(!(await butlerNow()).shown, '下拉开着她照旧让位')
  await page.keyboard.press('Escape')
  await sleep(700)
  const back = await butlerNow()
  // 不成立的时候光说 state 不是 open 没法定位是哪一环:是她自己被关了(aria-expanded)、
  // 下拉还开着(菜单没卸载)、还是有别的模态占着(modalUp)。几样一起打出来。
  // `.butler-drawer` 已经不在这份文档里了(Stage 3e),所以不再查它的 className,
  // 直接读驱动可见性的那颗状态位。
  const why = await page.evaluate(() => ({
    butlerExpanded: document.querySelector('.titlebar__butler-btn')?.getAttribute('aria-expanded'),
    butlerState: document.documentElement.dataset.butlerState,
    menuStillThere: Boolean(document.querySelector('.layoutpick__menu')),
    anyPickerMenu: document.querySelectorAll('.picker__menu').length,
    modals: [...document.querySelectorAll('.settings, .lightbox, .magit-overlay, .helm')].map((n) => n.className)
  }))
  ok(back.shown, `下拉关掉后助理要滑回来(现在 state=${back.state};实况 ${JSON.stringify(why)})`)
  eq(await page.locator('.titlebar__butler-btn').getAttribute('aria-expanded'), 'true', '她的开合状态从头到尾都是「开」')
  // 收尾:再点一次把她关掉,免得后面加用例的人踩到一块半透明的玻璃。
  await page.locator('.titlebar__butler-btn').click()
  await sleep(500)
})

group('⑤ 四颗开关在浮层里(2026-11-04 从标题栏挪进来)')

await check('P5', '浮层里四颗开关齐全;点一颗不收浮层、只翻那一块,按钮图标跟着变', async () => {
  // 从「专注」起步,四块全收 —— 下面每一步该变什么都算得出来。
  await pickBtn.click()
  await menu.waitFor({ timeout: 4000 })
  await choose('专注')
  await sleep(400)
  const iconOf = () => page.locator('.titlebar .layoutpick__btn svg').evaluate((s) => s.innerHTML)
  const icon0 = await iconOf()

  await pickBtn.click()
  await menu.waitFor({ timeout: 4000 })
  // 用户 2026-08-17:"四颗开关一个不删"。现在钉在浮层里。
  eq(await panelRows.count(), 4, '浮层里的面板开关数')
  eq(
    await panelRows.evaluateAll((ns) => ns.map((n) => n.getAttribute('aria-checked'))),
    ['false', 'false', 'false', 'false'],
    '「专注」下四颗都是关着的'
  )
  await page.locator('.layoutpick__menu [aria-label="底部终端"]').click()
  await sleep(400)
  ok((await menu.count()) === 1, '点开关之后浮层该留着(方便连着调几块)')
  eq(await page.locator('.layoutpick__menu [aria-label="底部终端"]').getAttribute('aria-checked'), 'true', '终端那一行翻成开')
  eq(await panelsNow(), { toolbar: 'false', terminal: 'true', history: 'false', right: 'false' }, '只翻了终端那一块')
  eq(await pickBtn.getAttribute('aria-label'), '布局:自定', '只开终端不对应任何预设')
  // 判据的分辨力:同一颗按钮,前后两张图必须不同 —— 图标要是只认三条预设,「自定」会画成空框 = 和「专注」一样。
  ok((await iconOf()) !== icon0, '按钮图标没跟着开合变(「自定」被画成了「专注」那张图?)')
  await page.locator('.layoutpick__menu [aria-label="底部终端"]').click()
  await sleep(300)
  eq(await iconOf(), icon0, '翻回去,图标也回到「专注」那张')
  await pickBtn.click()
  await menu.waitFor({ state: 'detached', timeout: 4000 })
})

await app.close()
process.exit(report() ? 0 : 1)
