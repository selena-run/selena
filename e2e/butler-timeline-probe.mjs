// 「秘书抽屉的时间线 = 主对话那一条」+「停一下」—— **零 token** 的几何探针 + 截图。
//
// 断的是四件静态读代码断不了的事:
//   ① 每条画出来的消息都在**一行 `.tl`** 上、行首一颗节点 —— `.tl` 的竖轨全靠
//      `.tl + .tl` 相邻和 `:last-child`,包漏一个、或给返回 null 的条目也包一层,
//      轨就断在中间 / 多出一颗指向空气的点,而类型和单测都不会响;
//   ② 轨和点**贴左**、内容吃满右边 —— 这是用户提的原话("节点和连接线尽可能靠左,
//      给右侧内容留下足够空间"),量的是 tl__body 占了这一行多少宽;
//   ③ 一节的**最后一行不许再往下垂一截轨**(`:last-child::after` 得真的生效)——
//      伪元素只能问 getComputedStyle,肉眼在截图上也未必看得出那 8px;
//   ④ 「停一下」在**对话最下面**、且点下去真的把 `butler:interrupt` 发到主进程。
//      判据取在**主进程收到**那一刻,不是"按钮存在" —— 抽屉此前压根没有这个入口,
//      她办事时你停不下来,而"按钮画出来了但没接线"和没有按钮一样糟。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/butler-timeline-probe.mjs
// 截图落在 e2e/shots/butler-timeline-{drawer,chat}.png。

import {
  launchApp,
  butlerPage,
  check,
  group,
  report,
  ok,
  eq,
  expandButlerChat,
  openDrawer,
  pushAgentEvent,
  shot,
  sleep
} from './harness.mjs'
import { butler, defaultSeed, modelConfig, noAttention } from './seeds.mjs'

const BUTLER_RUN = '__butler__'

group('助理抽屉 · 时间线 + 停一下')

const A = await launchApp({
  // 2 倍像素网格:节点 7px、轨 1.5px,1 倍屏下抗锯齿糊成一团,截图看不出对错
  dpr: 2,
  seed: {
    ...defaultSeed(),
    'model-config.json': modelConfig(),
    'butler.json': butler({ attention: noAttention() })
  }
})

/** 在主进程挂一只耳朵,记下渲染层有没有真的把 `butler:interrupt` 发过来。 */
await A.app.evaluate(({ ipcMain }) => {
  globalThis.__interrupts = 0
  ipcMain.on('butler:interrupt', () => (globalThis.__interrupts += 1))
})

await A.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await openDrawer(A.app, A.page)
// ⚠️ 2026-10-01 起 `.butler-drawer` 活在秘书自己的 WebContentsView 里(Stage 3e)——
//    这支探针从头到尾量的都是那张卡的内部几何,全文把 `A.page` 换成这个 `bp`。
const bp = await butlerPage(A.app)

// 一整轮:你问 → 她想 → 她办事(成/败各一件)→ 她答 → 你再问一句极短的
await pushAgentEvent(A.app, { kind: 'busy', runId: BUTLER_RUN, busy: true })
await pushAgentEvent(A.app, { kind: 'user', runId: BUTLER_RUN, text: '明天有什么会?' })
await pushAgentEvent(A.app, { kind: 'thinking-start', runId: BUTLER_RUN })
await pushAgentEvent(A.app, { kind: 'thinking-stop', runId: BUTLER_RUN })
for (const status of ['start', 'done']) {
  await pushAgentEvent(A.app, {
    kind: 'tool',
    runId: BUTLER_RUN,
    toolUseId: 't1',
    tool: 'mcp__probe__agenda',
    status,
    label: '查日程',
    ...(status === 'done' ? { output: '10:10 早会 · 15:00 评审' } : {})
  })
}
// ⚠️ done 必须配一条 start:applyEvent 是按 toolUseId 去**找已有的那张卡**封口的,
// 单发 done 会被静默丢掉(探针第一版就这么少画了一行,还以为是渲染的锅)。
for (const status of ['start', 'done']) {
  await pushAgentEvent(A.app, {
    kind: 'tool',
    runId: BUTLER_RUN,
    toolUseId: 't2',
    tool: 'WebFetch',
    status,
    label: '访问网址',
    ...(status === 'done' ? { output: '连不上', isError: true } : {})
  })
}
await pushAgentEvent(A.app, { kind: 'assistant-text', runId: BUTLER_RUN, text: '两场:上午 10:10 早会,下午 15:00 评审。' })
await pushAgentEvent(A.app, { kind: 'user', runId: BUTLER_RUN, text: '好' })
await bp.waitForSelector('.butler-drawer .tl', { timeout: 10_000 })
await sleep(400)

/** 量整条时间线:每节的行、节点、内容框,外加「停一下」的位置。全是视口坐标。 */
const geom = await bp.evaluate(() => {
  const chat = document.querySelector('.butler-drawer .butler__chat--flow')
  const box = (n) => {
    const r = n.getBoundingClientRect()
    return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height }
  }
  const stop = document.querySelector('.butler-drawer .butler__stop')
  return {
    chat: box(chat),
    secs: [...chat.querySelectorAll('.butler__sec')].map((sec) => ({
      // 用户问句(靠右的那只气泡)不在轨上 —— 和主对话一样
      user: sec.querySelector('.butler__msg--user') ? box(sec.querySelector('.butler__msg--user')) : null,
      userAlign: sec.querySelector('.butler__msg--user') ? getComputedStyle(sec.querySelector('.butler__msg--user')).alignSelf : null,
      // 一节里 .tl 必须是**亲兄弟**,轨才连得起来
      tlAreSiblings: [...sec.children].filter((c) => c.classList.contains('tl')).length === sec.querySelectorAll('.tl').length,
      lastChildIsTl: sec.lastElementChild?.classList.contains('tl') ?? false,
      rows: [...sec.querySelectorAll(':scope > .tl')].map((row, i, all) => ({
        cls: row.className,
        node: box(row.querySelector(':scope > .tl__node')),
        body: box(row.querySelector(':scope > .tl__body')),
        // 竖轨的两截是伪元素 —— 只能问 computed style
        before: getComputedStyle(row, '::before').display,
        after: getComputedStyle(row, '::after').display,
        isFirst: i === 0,
        isLast: i === all.length - 1
      }))
    })),
    stop: stop ? box(stop) : null,
    // 工具行的那颗小圆点必须让位给轨上的节点(一行两颗点 = 同一个状态说两遍)
    toolDots: [...document.querySelectorAll('.butler-drawer .butler__chat--flow .butler__tool-dot')].filter(
      (d) => getComputedStyle(d).display !== 'none'
    ).length
  }
})

const rows = geom.secs.flatMap((s) => s.rows)

await check('TL1', '每条消息都在一行 .tl 上、行首一颗节点,且同一节里是亲兄弟', () => {
  ok(rows.length >= 5, `时间线行数(实际 ${rows.length})`)
  for (const s of geom.secs) {
    ok(s.tlAreSiblings, '一节里的 .tl 全是亲兄弟(轨靠相邻选择器连,隔一层就断)')
    for (const r of s.rows) ok(r.node.w > 0 && r.node.h > 0, `${r.cls} 的节点画出来了`)
  }
})

await check('TL2', '轨和点贴着左缘,右边整片留给内容', () => {
  for (const r of rows) {
    const nodeCenter = r.node.l + r.node.w / 2 - geom.chat.l
    ok(nodeCenter <= 10, `节点中心离左缘 ${nodeCenter.toFixed(1)}px(≤10)`)
    const share = r.body.w / geom.chat.w
    ok(share >= 0.9, `内容占这一行 ${(share * 100).toFixed(1)}%(≥90%)`)
  }
  // 同一列:所有节点的 x 必须一致,否则轨读起来是折的
  const xs = rows.map((r) => Math.round(r.node.l))
  eq(new Set(xs).size, 1, `所有节点在同一列(实际 ${JSON.stringify([...new Set(xs)])})`)
})

await check('TL3', '轨:一节里首行不往上接、末行不往下垂,中间都接上', () => {
  for (const s of geom.secs) {
    for (const r of s.rows) {
      eq(r.before, r.isFirst ? 'none' : 'block', `${r.cls} 的上半截轨(首行 ${r.isFirst})`)
      if (r.isLast) eq(r.after, 'none', `${r.cls} 是末行,不许再往下垂一截`)
      else ok(r.after !== 'none', `${r.cls} 的下半截轨要接到下一行`)
    }
    ok(s.lastChildIsTl, '一节的最后一个元素必须是 .tl,否则 :last-child::after 落空')
  }
})

await check('TL4', '你的问句仍旧靠右,且不占轨(轨只串她做的事)', () => {
  const withUser = geom.secs.filter((s) => s.user)
  ok(withUser.length >= 2, `带问句的节(实际 ${withUser.length})`)
  for (const s of withUser) eq(s.userAlign, 'flex-end', '问句靠右')
})

await check('TL5', '工具行不再自带小圆点(状态只由轨上那颗节点说一次)', () => {
  eq(geom.toolDots, 0, '可见的 .butler__tool-dot 个数')
})

// 截图在点「停一下」**之前**拍:点完鼠标还悬在按钮上,拍到的就是 hover 态 ——
// 而这一枚平时长什么样才是要看的那件事。
await shot(bp, 'butler-timeline')
await bp.locator('.butler-drawer').screenshot({ path: 'e2e/shots/butler-timeline-drawer.png' })
// ⚠️ 这一张必须先把对话**拉开**再拍。抽屉打开后的默认相是**看板态**,而看板态下
//    `.butler-drawer__sheet.has-thumbs > .butler-drawer__chat` 被挪到 `top: 100%`
//    (styles.css:3173)—— 元素在、几何也量得到(上面 TL1–TL5 就是这么量的),但它在
//    可视区外,`locator.screenshot()` 只会一直"retrying scroll into view"直到 30 秒超时,
//    然后整支探针崩在这一句上。拉开对话才是这张图本来要拍的那个相。
await expandButlerChat(A.app)
await bp.locator('.butler-drawer__chat').screenshot({ path: 'e2e/shots/butler-timeline-chat.png' })

await check('TL6', '「停一下」在对话最下面,点下去主进程真的收到 butler:interrupt', async () => {
  ok(geom.stop, '她在办事时,「停一下」要出现')
  const lastRow = rows[rows.length - 1]
  ok(geom.stop.t >= lastRow.body.b - 1, `按钮在最新那句下面(按钮 y=${geom.stop.t.toFixed(1)} ≥ 末行底 ${lastRow.body.b.toFixed(1)})`)
  await bp.locator('.butler-drawer .butler__stop').click()
  await sleep(200)
  eq(await A.app.evaluate(() => globalThis.__interrupts), 1, '主进程收到的 butler:interrupt 次数')
})

// 暗色也拍一张。⚠️ 用 emulateMedia 而**不是**手写 data-theme:抽屉那张玻璃卡的深色材质
// 只挂在 `@media (prefers-color-scheme: dark)` 下(没配 [data-theme] 那一路),手写属性只翻
// 全局 token、玻璃还是浅的 —— 那时截出来的是一张现实中不存在的混合态。
// ⚠️ 对 `bp` 调用,不是 `A.page`:emulateMedia 是按 Playwright Page(= 这块 webContents
// 自己的 CDP 会话)生效的,`.butler-drawer` 现在活在秘书自己的文档里,A.page 那边设置
// 不会传过来。
await bp.emulateMedia({ colorScheme: 'dark' })
await sleep(300)
await bp.locator('.butler-drawer').screenshot({ path: 'e2e/shots/butler-timeline-drawer-dark.png' })
await bp.emulateMedia({ colorScheme: 'light' })

// 她停下来之后:「停一下」必须跟着消失(否则那枚按钮就成了摆设)
await pushAgentEvent(A.app, { kind: 'busy', runId: BUTLER_RUN, busy: false })
await sleep(300)
await check('TL7', '不办事了,「停一下」跟着收走', async () => {
  eq(await bp.locator('.butler-drawer .butler__stop').count(), 0, '停止按钮个数')
})

await A.app.close()
report()
