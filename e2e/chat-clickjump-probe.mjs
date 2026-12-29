// 「点一下,画面就跳」——「鼠标拖动的是这一段的轨迹,选中的却是别处」第三轮的新线索
// (2026-09-25 用户:「平时点击经常触发节点内容在界面上跳动,我怀疑节点在某些场景下会居中,
//  尤其是对于内容比较多的节点」)。
//
// 前两轮都收在虚拟化那条路上(扩容那一帧的滚动跳变)。这一轮的三个事实把那条路排除干净了:
//   · 会话**静止**,不在滚,图早画完了;
//   · 选的是一条**超过一屏**的长回复;
//   · 装了带「拖选期间冻结布局」那版之后照旧复现。
//
// 剩下最像的机制是 `.chat__row` 自己:它是 `tabIndex={-1}` 的盒子(chat-views.tsx:5901,
// 消息光标的一格),点它会**原生拿到焦点**,而 focus 带一次隐式的 scroll-into-view。对一条
// 比视口还高的气泡,「把它滚进视野」意味着几千像素的位移 —— 人看到的就是"点一下,内容跳走"。
// 拖选跟着坏是同一件事的下一拍:anchor 定在跳**之前**的布局上,focus 落在跳**之后**的布局上,
// 选区因此横跨那个跳变量,方向还可以是反的。
//
// 这支探针刻意用 4 条消息的小会话(远低于 CHAT_VIRTUALIZE_MIN=900,虚拟化那条路根本不存在),
// 把缺陷从前两轮的结论里摘干净。三种几何各测一遍,因为 `scrollIntoView({block:'nearest'})`
// 对它们的行为是不一样的:
//   J-1 气泡顶边在视口内、底边在视口下方 ⇒ nearest 会去对齐**底边**,位移 = 气泡高度 - 视口高度
//   J-2 气泡上下都探出视口(完全盖住这一屏) ⇒ nearest 规范上不该动
//   J-3 在这条长气泡里往下拖 120px ⇒ 选区就该是那 120px
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-clickjump-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('点一下就跳 —— 超过一屏的长气泡')

/**
 * 语料两档,`PROBE_SHAPE` 切:
 *   · `plain`(对照)—— 纯段落。高度全是同步布局,一挂上就定死。
 *   · `rich`(默认)—— 照用户截图同构:段落 + mermaid 流程图 + 大表格 + 代码块 + 更多段落,
 *     全在**同一条**消息里(用户报的就是"那个节点内容很多,超过一屏")。mermaid 是异步画的,
 *     表格/代码块是同步的,混在一起才有真实那条会话的高度时序。
 */
const SHAPE = process.env.PROBE_SHAPE || 'rich'

const para = (i) =>
  `第 ${i} 段:这一步做了什么、为什么这么做,以及它和上一步的关系——写长一点,好让这一段本身够宽,拖选有地方下手。`

const MERMAID = [
  '```mermaid',
  'flowchart TD',
  '  A[这块面板的键盘光标<br/>= 焦点本身吗] -->|是,焦点落在某一行上| B[有没有哪种状态<br/>会把那一行卸载/换掉]',
  '  A -->|不是,焦点在容器上<br/>光标是 state| C[免疫]',
  '  B -->|有:行内编辑 / 确认态 / 真删| D[卸载之后有人<br/>把焦点接回去吗]',
  '  B -->|没有| C',
  '  D -->|有| C',
  '  D -->|没有| E[焦点掉 body<br/>→ 冒泡 onKeyDown 收不到<br/>→ 层栈塌成 global<br/>→ 整块面板静默哑掉]',
  '```'
].join('\n')

const TABLE = [
  '| 面板 | 光标模型 | 结论 |',
  '| --- | --- | --- |',
  ...Array.from(
    { length: 14 },
    (_, i) => `| 第 ${i} 块面板 | 焦点在行上 | 中(你报的那条)→ 已修,判据见左边那张图 |`
  )
].join('\n')

const CODE = ['```', ...Array.from({ length: 22 }, (_, i) => `b14100c fix(第${i}处): 收尾之后焦点掉在 body 上,整棵树哑掉`), '```'].join(
  '\n'
)

// 顺序照用户那张截图排:正文 → 提交列表(代码块)→ 正文 → 流程图 → 大表格 → 正文 → 代码块 → 正文。
// 他第二次说的落点是"**图的下方**",那一片在截图里就是紧跟着图的那张大表格。
const rich = [
  '## 排查结果',
  '病因是一条结构判据,可以直接当检查表用:',
  ...Array.from({ length: 6 }, (_, i) => para(i)),
  CODE,
  ...Array.from({ length: 6 }, (_, i) => para(50 + i)),
  MERMAID,
  // ⚠️ 图和表格之间必须留两段正文:T-2 要的是"从表格**上面的正文**拖进表格",紧贴着排的话
  //    那一下按在图上,测的就成了另一件事(第一版就是这么红的)。
  ...Array.from({ length: 2 }, (_, i) => para(70 + i)),
  TABLE,
  ...Array.from({ length: 20 }, (_, i) => para(100 + i)),
  CODE,
  ...Array.from({ length: 30 }, (_, i) => para(200 + i))
].join('\n\n')

const plain = Array.from({ length: 160 }, (_, i) => para(i)).join('\n\n')

/**
 * `PROBE_PAD=N` —— 在长气泡**前面**塞 N 条短消息,把总行数推过 `CHAT_VIRTUALIZE_MIN = 900`,
 * 于是这条会话走**虚拟化**:按下鼠标会触发 `selectExpand`(窗口化 → 全量渲染),那一帧上方
 * 垫片从"每行按 80px 估"换成真实高度,整片内容位移几千到几万像素。默认 0 = 不虚拟化。
 *
 * 长气泡刻意排在**最末**:虚拟化的会话打开就吸底,它因此一定在窗口里、量得到也拖得动。
 * 排在中间的话 `placeEl` 会把 scrollTop 跳进从没测量过的区域,虚拟窗口挂出来的行盖不住
 * 视口(2026-09-25 踩过:13 行 × 29px 真高 vs 80px 估算),测的就成了另一个缺陷。
 */
const PAD = Number(process.env.PROBE_PAD || 0)
let nid = 1
const log = [
  { id: nid++, kind: 'user', text: '把 org-agenda 那批命令分析一下' },
  ...Array.from({ length: PAD }, (_, i) => ({
    id: nid++,
    kind: 'assistant',
    text: `历史第 ${i} 条:这一轮做了什么、为什么这么做——占位用,把总行数推过虚拟化那根线。`
  })),
  { id: nid++, kind: 'assistant', text: '先来一条短的,给长气泡留个上邻居。' },
  { id: nid++, kind: 'assistant', text: SHAPE === 'plain' ? plain : rich },
  { id: nid++, kind: 'assistant', text: '再来一条短的,给长气泡留个下邻居。' }
]

const TABS = [
  { id: 'jump', title: '长气泡', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log }
]

const { app, page } = await launchApp({
  seed: { ...defaultSeed(), 'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'jump' } }
})

const SEL = '.chat__log[data-focus-region="chat"] .chat__row'

const rowCount = () => api(page, (s) => document.querySelectorAll(s).length, SEL)

/** 那条长气泡的几何 + 容器几何。`over` = 它比这一屏高出多少。 */
const geom = () =>
  api(
    page,
    (s) => {
      const sc = document.querySelector('.chat__body')
      if (!sc) return null
      const v = sc.getBoundingClientRect()
      const rows = [...document.querySelectorAll(s)].map((el) => ({
        id: el.getAttribute('data-row'),
        h: Math.round(el.getBoundingClientRect().height)
      }))
      const tall = rows.slice().sort((a, b) => b.h - a.h)[0]
      const el = tall && document.querySelector(`.chat__row[data-row="${tall.id}"]`)
      const r = el?.getBoundingClientRect()
      return {
        scrollTop: Math.round(sc.scrollTop),
        scrollHeight: Math.round(sc.scrollHeight),
        viewTop: Math.round(v.top),
        viewH: Math.round(v.height),
        tallId: tall?.id ?? null,
        tallH: tall?.h ?? 0,
        tallTop: r ? Math.round(r.top) : null,
        tallBottom: r ? Math.round(r.bottom) : null,
        over: (tall?.h ?? 0) - Math.round(v.height),
        rows
      }
    },
    SEL
  )

/** 把 `id` 那一行的顶边摆到视口顶下方 `off` 像素处(`off` 为负 = 顶边探到视口上面去)。 */
const place = (id, off) =>
  api(
    page,
    ({ id, off }) => {
      const sc = document.querySelector('.chat__body')
      const el = document.querySelector(`.chat__row[data-row="${id}"]`)
      if (!sc || !el) return null
      const v = sc.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      sc.scrollTop += r.top - v.top - off
      return Math.round(sc.scrollTop)
    },
    { id, off }
  )

const selInfo = () =>
  api(page, () => {
    const s = document.getSelection()
    if (!s || s.rangeCount === 0) return { len: 0, h: 0, top: 0, bottom: 0, anchor: '(没有选区)', focus: '(没有选区)' }
    const r = s.getRangeAt(0)
    const where = (node, offset) => {
      if (!node) return 'null'
      const el = node instanceof Element ? node : node.parentElement
      const row = el?.closest?.('.chat__row')?.getAttribute('data-row')
      const tag =
        node.nodeType === 3 ? `#text(${JSON.stringify((node.textContent ?? '').slice(0, 16))})` : node.nodeName
      const fig = el?.closest?.('.md-mermaid, .md-svgbob')
        ? ' 【落在图里】'
        : el?.closest?.('table')
          ? ' 【在表格里】'
          : el?.closest?.('pre')
            ? ' 【在代码块里】'
            : ''
      return `${tag}@${offset} ${row ? 'row=' + row : '不在任何 row 里'}${fig}`
    }
    const rect = r.getBoundingClientRect()
    return {
      len: s.toString().length,
      h: Math.round(rect.height),
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      anchor: where(s.anchorNode, s.anchorOffset),
      focus: where(s.focusNode, s.focusOffset)
    }
  })

/**
 * 先把上一条用例留下的选区清掉。**不清会串味**:在一个已有选区**里面**按下,Chromium 走的
 * 是"拖拽这段选中的文字"(drag & drop),不是"新建选区" —— 自动滚动因此根本不启动
 * (实测 J-4 前置挂在 0px 上,而单独跑同一条是 3350px)。
 */
const clearSel = () => api(page, () => document.getSelection()?.removeAllRanges())

/** 焦点现在落在谁身上 —— 用来验"点一下是不是把这一整格 focus 了"。 */
const focusInfo = () =>
  api(page, () => {
    const a = document.activeElement
    if (!a) return 'null'
    const row = a.closest?.('.chat__row')?.getAttribute('data-row')
    return `${a.nodeName}${typeof a.className === 'string' && a.className ? '.' + a.className.split(' ')[0] : ''}${row ? ' row=' + row : ''}`
  })

/**
 * **对照档**(`PROBE_NOFIX=1`)—— 运行时把 `styles.css` 那条 `user-select: none` 顶回 `auto`,
 * 等于把这个修法关掉。同一份构建、同一支探针,只翻这一个开关:J-6/J-7 红了才说明绿是修法
 * 挣来的,不是探针自己那几处修正凑出来的(上一轮就在这儿判错过)。
 */
if (process.env.PROBE_NOFIX) {
  await api(page, () => {
    const st = document.createElement('style')
    st.textContent = '.md-mermaid svg, .md-svgbob svg { user-select: auto !important; }'
    document.head.appendChild(st)
  })
  console.log('  \x1b[33m⚠️ 对照档:运行时把 user-select 顶回 auto(= 关掉这个修法)\x1b[0m')
}

await until(async () => (await rowCount()) >= 4, { timeout: 30_000, label: '会话挂出来' })
await sleep(1200)

const g0 = await geom()
console.log(
  `  \x1b[2m一共 ${1 + PAD + 3} 条消息,当前挂载 ${g0.rows.length} 行 —— ${PAD ? '**走虚拟化**(挂载数远小于总数,按下鼠标会触发 selectExpand 扩容)' : '没走虚拟化(远低于 CHAT_VIRTUALIZE_MIN=900)'}\n` +
    `  最高那一格 row=${g0.tallId} 高 ${g0.tallH}px,视口 ${g0.viewH}px —— 比一屏高出 ${g0.over}px\x1b[0m`
)
ok(g0.over > 400, `前置:长气泡要真的比一屏高出一大截(实际高出 ${g0.over}px)`)

await check('J-1', '★ 长气泡顶边在屏内、底边在屏外时点一下,画面不该跳', async () => {
  await place(g0.tallId, 120)
  await sleep(300)
  const before = await geom()
  const x = 200
  const y = before.viewTop + 300
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(40)
  await page.mouse.up()
  await sleep(400)
  const after = await geom()
  console.log(
    `  \x1b[2m在(${x},${y})点一下 —— 那一刻 row=${before.tallId} 顶边 ${before.tallTop} / 底边 ${before.tallBottom}(视口 ${before.viewTop}..${before.viewTop + before.viewH})\n` +
      `   scrollTop ${before.scrollTop} → ${after.scrollTop}(跳了 ${after.scrollTop - before.scrollTop}px)\n` +
      `   焦点现在在:${await focusInfo()}\x1b[0m`
  )
  ok(
    Math.abs(after.scrollTop - before.scrollTop) <= 2,
    `点一下不该滚动(实际滚了 ${after.scrollTop - before.scrollTop}px)`
  )
})

await check('J-2', '长气泡上下都探出视口时点一下,画面不该跳(nearest 规范上本来就不该动)', async () => {
  await place(g0.tallId, -400)
  await sleep(300)
  const before = await geom()
  const y = before.viewTop + 300
  await page.mouse.move(200, y)
  await page.mouse.down()
  await sleep(40)
  await page.mouse.up()
  await sleep(400)
  const after = await geom()
  console.log(
    `  \x1b[2m顶边 ${before.tallTop} / 底边 ${before.tallBottom},视口 ${before.viewTop}..${before.viewTop + before.viewH}\n` +
      `   scrollTop ${before.scrollTop} → ${after.scrollTop}(跳了 ${after.scrollTop - before.scrollTop}px)\x1b[0m`
  )
  ok(
    Math.abs(after.scrollTop - before.scrollTop) <= 2,
    `点一下不该滚动(实际滚了 ${after.scrollTop - before.scrollTop}px)`
  )
})

/**
 * 虚拟化档专用:长气泡要是已经滚出挂载窗口(`.chat__row` 根本不在 DOM 里),先吸到底把它
 * 弄回来 —— 它刻意排在最末,吸底就一定在视口里。不做这一步,后面每个 `placeEl` 都会拿到
 * null,探针会崩在前置上,看不到真正想看的东西。
 */
const ensureTall = async () => {
  const has = await api(page, (id) => !!document.querySelector(`.chat__row[data-row="${id}"]`), g0?.tallId)
  if (has) return
  await api(page, () => {
    const sc = document.querySelector('.chat__body')
    if (sc) sc.scrollTop = sc.scrollHeight
  })
  await sleep(800)
}

/** 把 `sel` 那个元素的顶边摆到视口顶下方 `off` 像素处。 */
const placeEl = (sel, off) =>
  api(
    page,
    ({ sel, off }) => {
      const sc = document.querySelector('.chat__body')
      const el = document.querySelector(sel)
      if (!sc || !el) return null
      const v = sc.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      sc.scrollTop += r.top - v.top - off
      return Math.round(sc.scrollTop)
    },
    { sel, off }
  )

/** 那张 mermaid 图现在在屏幕上的位置 + 高度。 */
const figInfo = () =>
  api(page, () => {
    const el = document.querySelector('.md-mermaid')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height), svg: !!el.querySelector('svg') }
  })

/** 一个点底下是什么 —— 用来自证"这一下确实按在图上/确实没按在图上"。 */
const at = (x, y) =>
  api(
    page,
    ({ x, y }) => {
      const el = document.elementFromPoint(x, y)
      if (!el) return 'null'
      const where = el.closest?.('.md-mermaid')
        ? '【图里】'
        : el.closest?.('table')
          ? '【表格里】'
          : el.closest?.('pre')
            ? '【代码块里】'
            : ''
      return `${where}${el.nodeName}${typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : ''}`
    },
    { x, y }
  )

/** 按下 → 往下拖 `dy` → 松手,回报选区。 */
const dragDown = async (x, y, dy) => {
  await clearSel()
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(40)
  await page.mouse.move(x + 60, y + dy, { steps: 10 })
  await sleep(200)
  await page.mouse.up()
  await sleep(300)
  return selInfo()
}

if (SHAPE !== 'plain') {
  const f0 = await placeEl('.md-mermaid', 120).then(() => sleep(300)).then(figInfo)
  console.log(`  \x1b[2m那张 mermaid 图:高 ${f0?.h}px,svg=${f0?.svg}\x1b[0m`)
  ok(f0 && f0.svg && f0.h > 200, `前置:mermaid 得真画出来了(高 ${f0?.h}px,svg=${f0?.svg})`)
}

await check('J-3', '★ 在纯段落里往下拖 120px(完全避开图),选中的就该是那 120px', async () => {
  // rich 语料里图排在最前面 —— 把它顶到视口上面去,屏幕上就只剩段落了
  await ensureTall()
  if (SHAPE !== 'plain') await placeEl('.md-mermaid', -900)
  else await place(g0.tallId, 120)
  await sleep(300)
  const before = await geom()
  const x = 200
  const y = before.viewTop + 200
  const what = await at(x, y)
  const s = await dragDown(x, y, 120)
  console.log(
    `  \x1b[2m按下点(${x},${y})底下是 ${what}\n   选区:${s.len} 字 / 矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\x1b[0m`
  )
  ok(!what.includes('【图里】'), `前置:这一下不能按在图上(实际 ${what})`)
  ok(s.h <= 200, `选区高度该和拖过的 120px 同量级(实际 ${s.h}px,选中 ${s.len} 字)`)
})

if (SHAPE !== 'plain') {
  await check('J-6', '★ 起手按在 mermaid 图上往下拖 120px,选区不该炸开', async () => {
    await ensureTall()
    await placeEl('.md-mermaid', 40)
    await sleep(300)
    const before = await geom()
    const f = await figInfo()
    const x = 200
    const y = Math.round(f.top + Math.min(120, f.h / 3))
    const what = await at(x, y)
    const s = await dragDown(x, y, 120)
    console.log(
      `  \x1b[2m图在屏幕上 ${f.top}..${f.bottom}(高 ${f.h}px),按下点(${x},${y})底下是 ${what}\n` +
        `   选区:${s.len} 字 / 矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\x1b[0m`
    )
    ok(what.includes('【图里】'), `前置:这一下要真按在图上(实际 ${what})`)
    // 图不参与选区之后,这一下 120px 全程都在图里 ⇒ **压根不该有选区**(和拖一张图片一样)。
    // 断言仍写成"同量级"而不是"必须为 0":万一拖出了图(图矮/拖得长),落在图外文字上的
    // 那一小截选区也是对的,不该判红。
    ok(s.h <= 200, `选区高度该和拖过的 120px 同量级(实际 ${s.h}px,选中 ${s.len} 字)`)
    // 没选区(`len === 0`)就是正确结果本身 —— 只有真做出了选区,才要求两端还在这一格里。
    if (s.len > 0)
      ok(
        !s.anchor.includes('不在任何 row 里') && !s.focus.includes('不在任何 row 里'),
        `选区两端都该还在这一格里(anchor ${s.anchor} / focus ${s.focus})`
      )
  })

  await check('J-7', '★ 从图**上面**的段落往下拖过整张图,选区该和拖过的距离同量级', async () => {
    await ensureTall()
    await placeEl('.md-mermaid', 160)
    await sleep(300)
    const before = await geom()
    const f = await figInfo()
    const x = 200
    const y = Math.round(f.top - 40) // 图上面那一段文字里
    const dy = Math.min(Math.round(f.h + 60), before.viewTop + before.viewH - y - 40)
    const what = await at(x, y)
    const s = await dragDown(x, y, dy)
    console.log(
      `  \x1b[2m图在屏幕上 ${f.top}..${f.bottom}(高 ${f.h}px),从(${x},${y})${what} 往下拖 ${dy}px\n` +
        `   选区:${s.len} 字 / 矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\x1b[0m`
    )
    ok(!what.includes('【图里'), `前置:起手不在图上(实际 ${what})`)
    // ⚠️ 判据**不是** `s.h <= dy`:图不参与选区之后,端点只能停在图外面 —— 划过半张图,
    //    这张图就整个进选区(没有"半张图"这种状态)。所以量的是两头:上沿不许越过按下的
    //    那一点(用户报的就是"往下拖却选中了上面"),下沿不许超过终点再加上被跨过的那张图。
    ok(s.top >= y - 40, `选区不该往上越过按下那一点(按下 y=${y},选区上沿 ${s.top})`)
    ok(
      s.bottom <= y + dy + f.h + 60,
      `选区下沿不该超过终点(${y + dy})加上跨过的那张图(${f.h}px)—— 实际 ${s.bottom}`
    )
    // 这一条才是真正分辨得出修没修的:图里的 <text> 在 DOM 里的先后和它画在哪儿无关
    // (ELK 排完版,画在最下面的边标签完全可能是文档序里的第一个),端点一旦停进去,
    // 选区覆盖的就是"文档序里的一段",跟人划过的那条轨迹没有关系。
    ok(
      !s.anchor.includes('【落在图里】') && !s.focus.includes('【落在图里】'),
      `选区两端都不该停在图内部(anchor ${s.anchor} / focus ${s.focus})`
    )
  })
}

// ── 图**下方**那一片:表格和代码块 ────────────────────────────────────────────
//
// 用户第二次纠正:「我并没有滑过图,我是在图的下方区域滑的」。截图里图下面紧跟着的就是
// 那张大表格,再往下是正文和代码块。这两样各有各的选区语义,而且**一次都没测过**:
//   · `<table>` —— 跨单元格拖选走的是**矩形区域扩展**,不是文本流。起点终点分属不同行列
//     时,浏览器会把两点围出的整片单元格全部圈进去。
//   · `<pre>`   —— 整块是一个格式化上下文,跨它的边界时端点会被推到块的头/尾。
// 三种穿越方式各测一遍:整段在里面 / 从外面进去 / 从里面出来。

/** 把 `sel` 那块摆好,从它内部(或上方)某处往下拖 `dy`,回报落点和选区。 */
const crossDrag = async (sel, placeOff, startOff, dy) => {
  await clearSel()
  await ensureTall()
  await placeEl(sel, placeOff)
  await sleep(300)
  const before = await geom()
  const x = 200
  const y = before.viewTop + startOff
  const what = await at(x, y)
  const s = await dragDown(x, y, dy)
  return { what, s, y, dy }
}

/** 那块东西现在的屏幕几何,用来自证"这一下确实在它里面/外面"。 */
const boxOf = (sel) =>
  api(
    page,
    (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) }
    },
    sel
  )

if (SHAPE !== 'plain') {
  await ensureTall()
  const t0 = await placeEl('table', 60).then(() => sleep(300)).then(() => boxOf('table'))
  console.log(`  \x1b[2m那张表格:高 ${t0?.h}px\x1b[0m`)
  ok(t0 && t0.h > 250, `前置:表格要够高,拖得下 120px(实际 ${t0?.h}px)`)

  await check('T-1', '★ 整段都在表格**内部**往下拖 120px,选中的就该是那 120px', async () => {
    const r = await crossDrag('table', 60, 100, 120)
    console.log(
      `  \x1b[2m按下点底下是 ${r.what}\n   选区:${r.s.len} 字 / 矩形高 ${r.s.h}px\n   anchor: ${r.s.anchor}\n   focus:  ${r.s.focus}\x1b[0m`
    )
    ok(r.what.includes('【表格里】'), `前置:这一下要真按在表格里(实际 ${r.what})`)
    ok(r.s.h <= 220, `选区高度该和拖过的 120px 同量级(实际 ${r.s.h}px,选中 ${r.s.len} 字)`)
    ok(r.s.top >= r.y - 40, `选区不该往上越过按下那一点(按下 y=${r.y},选区上沿 ${r.s.top})`)
  })

  await check('T-2', '★ 从表格**上面**的内容拖进表格 120px,选区不该炸开', async () => {
    const r = await crossDrag('table', 200, 160, 120)
    console.log(
      `  \x1b[2m按下点底下是 ${r.what}\n   选区:${r.s.len} 字 / 矩形高 ${r.s.h}px\n   anchor: ${r.s.anchor}\n   focus:  ${r.s.focus}\x1b[0m`
    )
    ok(!r.what.includes('【表格里】'), `前置:起手要在表格外面(实际 ${r.what})`)
    ok(r.s.h <= 260, `选区高度该和拖过的 120px 同量级(实际 ${r.s.h}px,选中 ${r.s.len} 字)`)
    ok(r.s.top >= r.y - 40, `选区不该往上越过按下那一点(按下 y=${r.y},选区上沿 ${r.s.top})`)
  })

  await check('T-3', '★ 从表格**里面**拖到表格下面 120px,选区不该炸开', async () => {
    await ensureTall()
    const t = await placeEl('table', -200).then(() => sleep(300)).then(() => boxOf('table'))
    const before = await geom()
    // 起手落在表格下半截,拖到它下沿外面
    const startOff = Math.max(40, t.bottom - before.viewTop - 60)
    const r = await crossDrag('table', -200, startOff, 120)
    console.log(
      `  \x1b[2m表格在屏幕上 ${t.top}..${t.bottom},按下点底下是 ${r.what}\n   选区:${r.s.len} 字 / 矩形高 ${r.s.h}px\n   anchor: ${r.s.anchor}\n   focus:  ${r.s.focus}\x1b[0m`
    )
    ok(r.what.includes('【表格里】'), `前置:起手要在表格里(实际 ${r.what})`)
    ok(r.s.h <= 260, `选区高度该和拖过的 120px 同量级(实际 ${r.s.h}px,选中 ${r.s.len} 字)`)
    ok(r.s.top >= r.y - 40, `选区不该往上越过按下那一点(按下 y=${r.y},选区上沿 ${r.s.top})`)
  })

  await check('P-1', '★ 整段都在代码块**内部**往下拖 120px,选中的就该是那 120px', async () => {
    const r = await crossDrag('pre', 60, 100, 120)
    console.log(
      `  \x1b[2m按下点底下是 ${r.what}\n   选区:${r.s.len} 字 / 矩形高 ${r.s.h}px\n   anchor: ${r.s.anchor}\n   focus:  ${r.s.focus}\x1b[0m`
    )
    ok(r.what.includes('【代码块里】'), `前置:这一下要真按在代码块里(实际 ${r.what})`)
    ok(r.s.h <= 220, `选区高度该和拖过的 120px 同量级(实际 ${r.s.h}px,选中 ${r.s.len} 字)`)
    ok(r.s.top >= r.y - 40, `选区不该往上越过按下那一点(按下 y=${r.y},选区上沿 ${r.s.top})`)
  })

  await check('P-2', '★ 从代码块**上面**的正文拖进代码块 120px,选区不该炸开', async () => {
    const r = await crossDrag('pre', 200, 160, 120)
    console.log(
      `  \x1b[2m按下点底下是 ${r.what}\n   选区:${r.s.len} 字 / 矩形高 ${r.s.h}px\n   anchor: ${r.s.anchor}\n   focus:  ${r.s.focus}\x1b[0m`
    )
    ok(!r.what.includes('【代码块里】'), `前置:起手要在代码块外面(实际 ${r.what})`)
    ok(r.s.h <= 260, `选区高度该和拖过的 120px 同量级(实际 ${r.s.h}px,选中 ${r.s.len} 字)`)
    ok(r.s.top >= r.y - 40, `选区不该往上越过按下那一点(按下 y=${r.y},选区上沿 ${r.s.top})`)
  })
}

/**
 * 把画面摆到"图就在下面一点"的位置,并给出一个**落在图上方文字里**的起手 y。
 * 起手点必须自己钉死:靠上一条用例留下的滚动位置会让这一下落到图上,SVG 上按下走的是
 * 原生的图片拖拽,自动滚动根本起不来(实测前置直接挂在 0px 上)。
 */
const anchorAboveFig = async () => {
  await clearSel()
  await ensureTall()
  if (SHAPE === 'plain') await place(g0.tallId, 120)
  else await placeEl('.md-mermaid', 200)
  await sleep(300)
}
const startY = async (before) => {
  if (SHAPE === 'plain') return before.viewTop + 120
  const f = await figInfo()
  return Math.round(f.top - 40)
}

// ── 虚拟化那条路:扩容那一帧的锚点补偿 ────────────────────────────────────────
//
// `PROBE_PAD=1000` 时这条会话走虚拟化。按下鼠标挪过 6px,`selectExpand` 把时间线从"窗口 +
// 按 80px/行估出来的垫片"换成全量渲染 —— 上方内容的真实总高和估算差一个数量级,不补偿的话
// 画面当场位移几千到几万像素。chat-views.tsx 那个 useLayoutEffect 就是干这个的。
// 这一条不测选区,只测**补偿本身**:按下的那一行,扩容前后在屏幕上的位置该没动。

if (PAD) {
  await check('V-1', '★ 虚拟化会话:拖动触发扩容那一帧,按下的那一行不该跑', async () => {
    await clearSel()
    await ensureTall()
    await placeEl('.md-mermaid', -900) // 图顶到屏外,屏幕上是它下面那片(表格/正文)
    await sleep(400)
    const before = await geom()
    const x = 200
    const y = before.viewTop + 200
    const what = await at(x, y)
    const rowBefore = await api(
      page,
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y)?.closest?.('.chat__row')
        if (!el) return null
        return { id: el.getAttribute('data-row'), top: Math.round(el.getBoundingClientRect().top) }
      },
      { x, y }
    )
    ok(rowBefore, `前置:按下点底下要有一行(实际 ${what})`)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await sleep(40)
    await page.mouse.move(x + 8, y + 8, { steps: 3 }) // 过 6px 阈值 ⇒ 扩容
    await sleep(600) // 给补偿的 rAF 循环跑完的时间
    const mid = await geom()
    const topAfter = await api(
      page,
      (id) => {
        const el = document.querySelector(`.chat__row[data-row="${id}"]`)
        return el ? Math.round(el.getBoundingClientRect().top) : null
      },
      rowBefore.id
    )
    await page.mouse.move(x + 60, y + 120, { steps: 8 })
    await sleep(250)
    await page.mouse.up()
    await sleep(300)
    const s = await selInfo()
    console.log(
      `  \x1b[2m按下(${x},${y})${what},那一行是 row=${rowBefore.id},屏幕上 top=${rowBefore.top}\n` +
        `   扩容后 row=${rowBefore.id} 的 top=${topAfter}(跑了 ${topAfter === null ? '——那一行没了' : topAfter - rowBefore.top}px)\n` +
        `   挂载行数 ${before.rows.length} → ${mid.rows.length},scrollTop ${before.scrollTop} → ${mid.scrollTop},scrollHeight ${before.scrollHeight} → ${mid.scrollHeight}\n` +
        `   选区:${s.len} 字 / 矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\x1b[0m`
    )
    ok(topAfter !== null, '扩容之后,按下的那一行还得在 DOM 里')
    ok(
      Math.abs(topAfter - rowBefore.top) <= 30,
      `扩容那一帧按下的那行不该跑(${rowBefore.top} → ${topAfter},跑了 ${topAfter - rowBefore.top}px)`
    )
    ok(s.h <= 300, `选区高度该和拖过的 128px 同量级(实际 ${s.h}px,选中 ${s.len} 字)`)
  })
}

// ── 自动滚动那条路 ─────────────────────────────────────────────────────────────
//
// 用户这一轮选的是「超过一屏」的一段 —— 那就**必须**靠浏览器的拖选自动滚动(按住拖到容器
// 边缘外,它自己一直往下滚)。前面所有探针(含前两轮那些)都是在视口**里面**一点点挪的,
// auto-scroll 这条路一次都没走过。它和这个 app 里那些"自己会改 scrollTop 的东西"(App.tsx
// settle 的 RO/MO 兜底、chat-views 扩容补偿的 rAF 循环)正面撞车,是目前最大的盲区。

/** 在页面里装一个 rAF 采样器,记 `scrollTop` 的轨迹——用来看自动滚动有没有被谁拽回去。 */
const startTrace = () =>
  api(page, () => {
    const sc = document.querySelector('.chat__body')
    window.__trace = []
    const tick = () => {
      window.__trace.push(Math.round(sc.scrollTop))
      window.__traceRaf = requestAnimationFrame(tick)
    }
    tick()
  })

const stopTrace = () =>
  api(page, () => {
    cancelAnimationFrame(window.__traceRaf)
    const t = window.__trace ?? []
    /** 往**回**走的那些帧(自动滚动只会单调往下)——有一帧算一帧,连最大的那一下一起报。 */
    let back = 0
    let worst = 0
    for (let i = 1; i < t.length; i++) {
      const d = t[i] - t[i - 1]
      if (d < -1) {
        back++
        worst = Math.min(worst, d)
      }
    }
    return { frames: t.length, from: t[0], to: t[t.length - 1], back, worst }
  })

await check('J-4', '★ 按住拖到容器下缘外让它自动滚,滚动不该被谁往回拽', async () => {
  await anchorAboveFig()
  const before = await geom()
  const x = 200
  const y = await startY(before)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(40)
  // 拖到容器**下缘外面** —— 这一下才开得起浏览器自己的自动滚动
  await page.mouse.move(x + 60, before.viewTop + before.viewH + 60, { steps: 8 })
  await startTrace()
  await sleep(2500) // 按着不动,让它自己滚
  const t = await stopTrace()
  await page.mouse.up()
  await sleep(300)
  const after = await geom()
  const s = await selInfo()
  console.log(
    `  \x1b[2m按住不放 2.5s:轨迹 scrollTop ${t.from} → ${t.to}(自动滚了 ${t.to - t.from}px)—— 按下那一刻是 ${before.scrollTop},中间夹着一次扩容\n` +
      `   轨迹 ${t.frames} 帧 ${t.from} → ${t.to},往回走的帧 ${t.back} 个,最大一下 ${t.worst}px\n` +
      `   选区:${s.len} 字 / 矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\x1b[0m`
  )
  // ⚠️ 基线取 `t.from`(轨迹第一帧)而**不是** `before.scrollTop`:虚拟化那一档里,按下+拖动
  //    之间夹着一次扩容,前后是两套坐标系(实测 scrollHeight 84062 → 40969),拿扩容前的值
  //    去减扩容后的值会得出"往上滚了三万像素"这种读不出意思的数。
  ok(t.to - t.from > 100, `前置:自动滚动要真的滚起来(实际只滚了 ${t.to - t.from}px)`)
  ok(t.back === 0, `自动滚动期间没有谁把 scrollTop 往回拽(实际有 ${t.back} 帧往回走,最大一下 ${t.worst}px)`)
})

await check('J-5', '★ 自动滚过几屏之后,选区的起点还得是按下的那个地方', async () => {
  await anchorAboveFig()
  const before = await geom()
  const x = 200
  const y = await startY(before)
  // 按下之前先记下这一点底下是哪一段 —— 选区的 anchor 就该锁在它上面
  const at = await api(
    page,
    ({ x, y }) => {
      const r = document.caretRangeFromPoint(x, y)
      return (r?.startContainer?.textContent ?? '').slice(0, 16)
    },
    { x, y }
  )
  await page.mouse.move(x, y)
  await page.mouse.down()
  await sleep(40)
  await page.mouse.move(x + 60, before.viewTop + before.viewH + 60, { steps: 8 })
  await sleep(2500)
  await page.mouse.up()
  await sleep(300)
  const s = await selInfo()
  const head = await api(page, () => (document.getSelection()?.toString() ?? '').slice(0, 16))
  console.log(
    `  \x1b[2m按下那一点底下是 ${JSON.stringify(at)}\n   选区开头是 ${JSON.stringify(head)}\n` +
      `   ${s.len} 字 / 矩形高 ${s.h}px\n   anchor: ${s.anchor}\n   focus:  ${s.focus}\x1b[0m`
  )
  ok(s.anchor.includes(at.slice(0, 8)), `选区起点该锁在按下那一段上(按下处 ${JSON.stringify(at)},实际 anchor ${s.anchor})`)
})

await app.close()
report()
