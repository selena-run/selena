// 顶部项目标签条:装不下的时候**横向滚**,而不是被右侧那簇盖住。
//
// 用户 2026-08-13 报的原形:六个项目时用量药丸压在最后一个项目名(「falcon-5…」)上。
// 那不是画错色也不是 z-index —— 是标题栏三列网格的定轨顺序:中列 `auto` 先按 max-content
// 吃满,两侧 `1fr` 分剩下的,于是右簇拿到的格子比它自己窄、`justify-self: end` 又压不动,
// 只能向左溢出。所以这支探针量的是**几何**(两块的矩形有没有交集),不是截图像素。
//
// 四个宽度档:1440(常用)、1100(半屏)、820(窄)、520(接近最小 450)。
//
// ⚠️ 「第 N 个项目」是 `meta+alt+num`,那一族住在**主进程**的 before-input-event 上 ——
//    必须走 webContents.sendInputEvent,Playwright 派发的键到不了那儿(同 avy-probe 的告诫)。
//
// ⚠️ **这支只在 macOS 上跑**(2026-08-31 起,见下面的 macOnly)。它问的每一句都是
//    「这些标签**装不装得下**」,而答案完全由 UI 字体的字宽决定 —— 那是没法搬进 Linux VM 的
//    一类判据,详见 harness.mjs 的 macOnly 注释。
//
// 跑法:node e2e/ptabs-scroll-probe.mjs
import { launchApp, api, check, group, report, ok, eq, sleep, macOnly } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

// 判据是「装得下 / 装不下」,而那取决于 UI 字体量出来的标签宽度。styles.css 的 body 栈
// (`-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', …`)在 Linux 上一支都没有,
// 整条塌到 DejaVu Sans。上面那六个项目名全是拉丁,而拉丁那半实测差 **−3.1%**
// (13px 下 'Selena Project':mac 87.2344 / VM 84.5625)—— 刚好够把结论翻过去:
// 2026-08-31 在 colima VM 里实测,S5 的「1100px 这一档确实溢出了」量出来是 `710 > 710`,
// 卡在等号上;S4b 的「标签比视口宽」也不成立。同一份代码在 mac 上 rc=0。
macOnly('判据是标签装不装得下 —— 由 UI 字体字宽决定,Linux 上 body 栈整条塌到 DejaVu Sans(拉丁窄 3.1%),量出来的是另一支字体的答案')

const P = projects()
// 6 个项目 —— 用户截图里就是这个量级(日常 + 5 个)。名字用真实长度,短名撑不出溢出。
const registry = {
  projects: [
    P.registry.projects[0],
    { id: 'p1', name: 'selena', kind: 'opened', dir: P.dirA },
    { id: 'p2', name: 'ops-mcp', kind: 'opened', dir: P.dirB },
    { id: 'p3', name: 'FuncTree', kind: 'opened', dir: P.dirA },
    { id: 'p4', name: 'falcon-5-web', kind: 'opened', dir: P.dirB },
    { id: 'p5', name: 'web-frontend', kind: 'opened', dir: P.dirA },
    { id: 'p6', name: 'orders-alert-api', kind: 'opened', dir: P.dirB }
  ],
  currentProjectId: 'p1'
}

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': registry,
    'selena-state.json': { version: 1, tabs: [], activeTabId: null }
  }
})
// 「已打开」只住在渲染层的 localStorage 里(main 没有读者)—— 写一次再刷新 = "用户上次开着这些"。
await api(M.page, () =>
  localStorage.setItem(
    'selena.openProjects',
    JSON.stringify(['general', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6'])
  )
)
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const setWidth = async (w) => {
  await M.app.evaluate(({ BrowserWindow }, width) => {
    const win = BrowserWindow.getAllWindows()[0]
    const b = win.getBounds()
    win.setBounds({ ...b, width, height: 860 })
  }, w)
  await sleep(400) // 容器查询 + ResizeObserver 落地
}

/** 标签条 / 右簇 / 左簇的矩形 + 滚动区的度量,一次读回来。 */
const geom = () =>
  M.page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const { left, right, width } = el.getBoundingClientRect()
      return { left: Math.round(left), right: Math.round(right), width: Math.round(width) }
    }
    const box = document.querySelector('.ptabs__scroll')
    return {
      left: r('.titlebar__left'),
      strip: r('.ptabs'),
      right: r('.titlebar__right'),
      scroll: box
        ? {
            clientWidth: Math.round(box.clientWidth),
            scrollWidth: Math.round(box.scrollWidth),
            scrollLeft: Math.round(box.scrollLeft),
            // 竖滚动条一根都不许有(条只有 28px 高)
            clientHeight: Math.round(box.clientHeight),
            scrollHeight: Math.round(box.scrollHeight),
            cls: box.className
          }
        : null,
      // 「+」必须永远看得见 —— 它是去别的项目/新建的唯一入口
      add: r('.ptabs__add'),
      tabs: [...document.querySelectorAll('.ptabs__tab')].map((el) => ({
        name: el.querySelector('.ptabs__label')?.textContent ?? '',
        active: el.classList.contains('is-active'),
        offsetLeft: el.offsetLeft,
        offsetWidth: el.offsetWidth
      }))
    }
  })

const overlap = (a, b) => (a && b ? Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) : 0)

/** 一记带修饰键的键 —— 「第 N 个项目」是 `meta+alt+num`,而这一族住在**主进程**的
 *  before-input-event 上,CDP / Playwright 派发的键根本到不了那儿(见 avy-probe 的告诫)。 */
const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)
async function pressNth(n) {
  const ev = { keyCode: String(n), code: `Digit${n}`, modifiers: ['meta', 'alt'] }
  await send({ ...ev, type: 'keyDown' })
  await send({ ...ev, type: 'keyUp' })
}

group('几何:标签条不碰左右两簇')

for (const w of [1440, 1100, 820]) {
  await check(`G${w}`, `窗口 ${w}px:标签条与左簇/右簇零重叠`, async () => {
    await setWidth(w)
    const g = await geom()
    eq(overlap(g.strip, g.right), 0, `与右侧控件簇的重叠(strip ${g.strip?.left}-${g.strip?.right} / right ${g.right?.left}-${g.right?.right})`)
    eq(overlap(g.strip, g.left), 0, '与左侧品牌簇的重叠')
    ok(g.add && g.add.width > 0, `「+」看得见(宽 ${g.add?.width}px)`)
    ok(g.strip.width > 0, `标签条本身没被压成 0(实际 ${g.strip.width}px)`)
  })
}

// 520px(接近窗口最小值 450)单独一条:这一档**装不下**,而且和标签条无关 —— 左簇 + 右簇
// 两块自己加起来就超过可用宽度,右簇里全是 `flex: none` 的图标按钮、压不动,只能向左溢出。
// 所以这里守的不是"零重叠"(做不到),而是"项目切换器没有整个消失"。
await check('G520', '窗口 520px:顶栏本来就装不下,但切换器与「+」必须还在', async () => {
  await setWidth(520)
  const g = await geom()
  const avail = g.right.right - g.left.left
  ok(
    g.left.width + g.right.width > avail,
    `左簇 ${g.left.width} + 右簇 ${g.right.width} > 可用 ${avail} —— 这一档的重叠与标签条无关`
  )
  // 中列有 136px 下限,但 `.ptabs` 自己是 hug-content 的 —— 这一档条上只剩当前标签 + 「+」
  // (`@container titlebar (max-width: 520px)` 把非当前标签整个收走),所以量的是"够放下它俩"。
  ok(g.strip.width >= 100, `标签条没被算成 0(实际 ${g.strip.width}px)`)
  ok(g.add && g.add.width > 0, '「+」还在')
})

group('滚动:装不下就滚,滚动条不占地方')

await check('S1', '1920px:七个标签装得下,不该出现滚动', async () => {
  await setWidth(1920)
  const g = await geom()
  eq(g.tabs.length, 7, '平铺的标签数(日常 + 6 个项目,上限 8)')
  ok(g.scroll.scrollWidth <= g.scroll.clientWidth + 1, `无溢出(${g.scroll.scrollWidth} ≤ ${g.scroll.clientWidth})`)
  ok(!/is-cut/.test(g.scroll.cls), `两端不该有渐隐(class = ${g.scroll.cls})`)
})

await check('S2', '820px:装不下 ⇒ 真的可滚,且右端有渐隐提示', async () => {
  await setWidth(820)
  const g = await geom()
  ok(g.scroll.scrollWidth > g.scroll.clientWidth, `内容比视口宽(${g.scroll.scrollWidth} > ${g.scroll.clientWidth})`)
  ok(/is-cut-end/.test(g.scroll.cls), `右端渐隐亮着(class = ${g.scroll.cls})`)
  ok(!/is-cut-start/.test(g.scroll.cls), '在最左端时左侧不该渐隐')
  eq(g.scroll.scrollHeight, g.scroll.clientHeight, '竖向不许溢出(否则会长出竖滚动条)')
})

await check('S3', '竖向滚轮映射成横向滚动(鼠标用户唯一的滚法)', async () => {
  await setWidth(820)
  const before = (await geom()).scroll.scrollLeft
  const box = await M.page.locator('.ptabs__scroll')
  await box.hover()
  await M.page.mouse.wheel(0, 240)
  await sleep(300)
  const g = await geom()
  ok(g.scroll.scrollLeft > before, `滚轮后 scrollLeft 变大(${before} → ${g.scroll.scrollLeft})`)
  ok(/is-cut-start/.test(g.scroll.cls), `滚出去之后左端渐隐亮起(class = ${g.scroll.cls})`)
})

await check('S4', '⌘⌥7 切到最后一个项目:标签自己滚进视野', async () => {
  await setWidth(1100)
  // 先滚回最左,确保最后一个标签确实在视野外
  await M.page.evaluate(() => {
    document.querySelector('.ptabs__scroll').scrollTo({ left: 0, behavior: 'auto' })
  })
  await sleep(200)
  const before = await geom()
  const last = before.tabs[before.tabs.length - 1]
  ok(
    last.offsetLeft + last.offsetWidth > before.scroll.scrollLeft + before.scroll.clientWidth,
    `切之前最后一个标签在视野外(${last.offsetLeft + last.offsetWidth} > ${before.scroll.clientWidth})`
  )
  // 第 7 个标签(日常是第 1 个)
  await pressNth(7)
  await sleep(900) // 切项目 + smooth 滚动
  const g = await geom()
  const active = g.tabs.find((t) => t.active)
  ok(!!active, '有一个标签是 is-active')
  eq(active.name, 'orders-alert-api', '切到的是第 7 个')
  ok(
    active.offsetLeft >= g.scroll.scrollLeft - 1 &&
      active.offsetLeft + active.offsetWidth <= g.scroll.scrollLeft + g.scroll.clientWidth + 1,
    `当前标签完整落在视野内(标签 ${active.offsetLeft}-${active.offsetLeft + active.offsetWidth} / 视野 ${g.scroll.scrollLeft}-${g.scroll.scrollLeft + g.scroll.clientWidth})`
  )
})

await check('S4b', '视口比标签还窄时:左对齐(先露编号和名字,不是只剩一个 ×)', async () => {
  // 820px 这一档中列只有 ~140px、而标签有 152px —— 怎么滚都露不全。这时候方向就是全部:
  // 右对齐会把编号 + 图标 + 名字全滚出去,只留一个关闭叉。
  await setWidth(820)
  await M.page.evaluate(() => document.querySelector('.ptabs__scroll').scrollTo({ left: 0, behavior: 'auto' }))
  await sleep(200)
  await pressNth(5)
  await sleep(900)
  const g = await geom()
  const active = g.tabs.find((t) => t.active)
  ok(active.offsetWidth > g.scroll.clientWidth, `这一档确实装不下(标签 ${active.offsetWidth} > 视口 ${g.scroll.clientWidth})`)
  ok(
    Math.abs(g.scroll.scrollLeft - (active.offsetLeft - 16)) <= 2,
    `左对齐并留 16px 余量(scrollLeft ${g.scroll.scrollLeft} ≈ ${active.offsetLeft - 16})`
  )
})

await check('S5', '标签不再被压扁:溢出了也是完整宽度(只是滚出去)', async () => {
  // 对照必须挑**同一档名字宽度**的两个窗口宽:名字的 72px 上限由
  // `@container titlebar (max-width: 900px)` 管,跨过那条线量出来的差值是省略号、不是 flex 收缩。
  // 1920 装得下、1100 装不下(实测 851 > 420),旧的 `flex: 0 1 auto` 会在后者把每个标签都咬窄。
  await setWidth(1920)
  const roomy = (await geom()).tabs
  await setWidth(1100)
  const g = await geom()
  ok(g.scroll.scrollWidth > g.scroll.clientWidth, `1100px 这一档确实溢出了(${g.scroll.scrollWidth} > ${g.scroll.clientWidth})`)
  for (const t of roomy) {
    const same = g.tabs.find((x) => x.name === t.name)
    eq(same.offsetWidth, t.offsetWidth, `「${t.name || '日常'}」的宽度在两档下一致(没被 flex 咬掉)`)
  }
})

await M.app.close()
report()
