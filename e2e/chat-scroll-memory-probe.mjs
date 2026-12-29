// 切走再切回,对话停在你上次读到的地方 —— `npm run e2e:scrollmem`
//
// 用户报「每次我切 tab 时,内容位置会变动」:往上翻着读历史,切一下标签再切回来,位置没了、
// 人被扔回最新一条。成因是 App.tsx 那条切换 effect **无条件吸底**(注释原话「Switching
// conversations re-pins and jumps to that tab's latest message」)—— 它当年是为了"切过去
// 就看到最新"写的,代价是把"我正读到哪"整个丢掉。
//
// 修法:每条对话记一个位置(只在 onLogScroll 里记账,**不能**在切换 effect 的 cleanup 里读
// —— cleanup 跑在 DOM 已经换成新对话之后,读到的是新内容的位置)。
//
// ⚠️ 2026-08-31 这条规则改过两处(用户实测报的),L5/L6 就是为它们加的:
//   ① 记的是**「哪一格 + 偏几像素」,不是 scrollTop**。像素会漂:视口**上方**任何一行改了
//      高度(工具卡从"在跑"变成"跑完带输出"、思考块收拢、图片加载完),同一个 scrollTop
//      指向的就是更早的内容 —— 用户原话「离开时在 B,切回来显示的是 A」。→ L6
//   ② **离开时贴着底的也回原处**,不再"跟到最新"。这期间她又说的那几段算未读,右下角那颗
//      「回到最新」带角标等着 —— 想跟到最新点一下,一步;而跳过去了要往回找,没有一步。→ L5
//
// 两条路要分开测,它们走的是**两套**代码:
//   · 常驻着的(residentIds 里,时间线一直挂在 DOM 里只是 display:none)→ 一帧就能落位;
//   · 被常驻集挤出去过的(RESIDENT_TAB_CAP = 6)→ 切回时时间线要重新挂,目标高度在当帧
//     根本不存在,恢复得挂成待办、由那个 ResizeObserver 每次回调再试一次。L3 专门守后者:
//     它是这次唯一"没有现成通道、新写的"那段,不测等于没验。
//
// ⚠️ 判据一律读 `.chat__body` 的**真实 scrollTop**,不看任何 class/state —— 被测的就是
//    "眼睛看到的位置",拿状态自证是循环论证。

import { check, launchApp, ok, pushAgentEvent, report, section, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

/** 一条几屏高的对话:滚得动,"停在半路"才是个真状态。 */
const buildLog = (rounds, mark) => {
  const log = []
  let n = 1
  for (let i = 1; i <= rounds; i++) {
    log.push({ id: n++, kind: 'user', text: `${mark} 第 ${i} 问` })
    log.push({ id: n++, kind: 'assistant', text: `${mark} 第 ${i} 段回答。`.repeat(40) })
  }
  return log
}

const mkTab = (id, title, rounds = 12) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log: buildLog(rounds, title)
})

// 8 条:前两条给 L1/L2/L4,后面 6 条是 L3 的"挤出常驻集"用的柴火(CAP = 6)。
const TABS = [mkTab('sm-a', 'A'), mkTab('sm-b', 'B'), ...Array.from({ length: 6 }, (_, i) => mkTab(`sm-f${i}`, `F${i}`, 3))]

let { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'sm-a' }
  }
})

/** 当前这一屏的实况:滚到哪、还能滚多少、离底多远。 */
const geom = () =>
  page.evaluate(() => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    return {
      top: Math.round(el.scrollTop),
      range: Math.round(el.scrollHeight - el.clientHeight),
      fromBottom: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)
    }
  })

/**
 * 视口顶边此刻压着的是**哪一格**、偏了多少 —— 按真实 rect 算。
 *
 * 「同一个位置」这件事只有它说得准:内容长高之后 scrollTop 相等恰恰意味着看到的不是同一处
 * (那正是 L6 要抓的 bug)。
 */
const anchor = () =>
  page.evaluate(() => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    const viewTop = el.getBoundingClientRect().top
    for (const r of el.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')) {
      const b = r.getBoundingClientRect()
      if (b.bottom > viewTop) return { row: r.dataset.row, delta: Math.round(b.top - viewTop) }
    }
    return null
  })

/** 点第 i 个会话标签(点标题,别点到 ×)。 */
const switchTo = async (i) => {
  await page.click(`.pane--chat .tabbar .tab >> nth=${i} >> .tab__title`)
  await sleep(300) // 让切换 effect + observer 落位跑完
}

/** 滚到真正的底(和应用里的 toBottom 同一种写法:浏览器自己夹上界)。 */
const toBottom = async () => {
  await page.evaluate(() => {
    const el = document.querySelector('.chat__body')
    el.scrollTop = el.scrollHeight
  })
  await sleep(300)
}

/** 滚到某个位置,并等 onLogScroll 记完账(记账在滚动事件里,是异步的)。 */
const scrollTo = async (top) => {
  await page.evaluate((y) => {
    document.querySelector('.chat__body').scrollTop = y
  }, top)
  await sleep(300)
}

await until(async () => ((await geom())?.range ?? 0) > 400, { label: '对话长到滚得动' })

await section('切走再切回', async () => {
  // ── L1:常驻着的对话,停在半路 ────────────────────────────────────────────
  const range = (await geom()).range
  const parked = Math.round(range * 0.4)
  await scrollTo(parked)
  const before = await geom()
  ok(Math.abs(before.top - parked) <= 2, `先把 A 停在半路(要 ${parked},实到 ${before.top})`)
  ok(before.fromBottom > 48, `这个位置确实离底(离底 ${before.fromBottom}px)`)

  await switchTo(1)
  await switchTo(0)
  await check('L1', '切走再切回,A 还停在原处', async () => {
    const now = await geom()
    ok(Math.abs(now.top - parked) <= 4, `回到 ${parked}(实到 ${now.top})`)
  })

  // ── L2:贴底的对话,切回来照旧在最新 ──────────────────────────────────────
  await switchTo(1)
  const bTop = await geom()
  ok(bTop.fromBottom <= 48, `B 一进来就贴底(离底 ${bTop.fromBottom}px)`)
  await switchTo(0)
  await switchTo(1)
  await check('L2', '一直贴着底的对话,切回来仍在最新', async () => {
    const now = await geom()
    ok(now.fromBottom <= 48, `离底 ${now.fromBottom}px`)
  })

  // ── L3:被常驻集挤出去过的对话,重新挂载后照样回原处 ───────────────────────
  // A 停在半路 → 逐个访问 6 条别的对话(CAP = 6,A 被挤出常驻集,时间线从 DOM 里卸掉)
  // → 切回 A。这一条走的是"挂成待办、由 observer 反复试"那段,和 L1 不是同一条路。
  await switchTo(0)
  await scrollTo(parked)
  for (let i = 2; i < 8; i++) await switchTo(i)
  const evicted = await page.evaluate(() => document.querySelectorAll('.chat__body > *').length)
  await switchTo(0)
  await check('L3', '被常驻集淘汰过、要重新挂时间线的对话,切回来也回原处', async () => {
    ok(evicted > 0, `期间 DOM 里常驻的时间线数 ${evicted}(证明确实换过班)`)
    // 重新挂 + 逐步长高,允许比 L1 宽一点的容差
    await until(async () => Math.abs((await geom()).top - parked) <= 8, {
      timeout: 6000,
      label: '落回原位'
    })
    const now = await geom()
    ok(Math.abs(now.top - parked) <= 8, `回到 ${parked}(实到 ${now.top})`)
  })

  // ── L4:点过「回到最新」就不该再被拽回半路 ────────────────────────────────
  await scrollTo(Math.round(range * 0.3))
  await page.click('.jumplatest')
  await sleep(300)
  await switchTo(1)
  await switchTo(0)
  await check('L4', '点过「回到最新」之后,切回来是最新而不是那个半路位置', async () => {
    const now = await geom()
    ok(now.fromBottom <= 48, `离底 ${now.fromBottom}px`)
  })

  // ── L5:离开时贴着底,这期间她又说了好几段 ⇒ 切回来停在**离开时那一屏** ────────
  // 2026-08-31 用户拍板改的那一条。判据必须是「顶边压着的还是同一格」而**不是** scrollTop:
  // 内容长了之后两者不是一回事。顺带守住「新说的那几段算未读」——「回到最新」得露出来。
  await switchTo(0)
  await toBottom()
  const leftAt = await anchor()
  ok(leftAt?.row, `离开时顶边压着 ${leftAt?.row}`)
  await switchTo(1)
  for (let i = 0; i < 5; i++) {
    await pushAgentEvent(app, { kind: 'assistant-text', runId: 'sm-a', text: `切走之后她又说的第 ${i + 1} 段。`.repeat(30) })
    await sleep(60)
  }
  await sleep(400)
  await switchTo(0)
  await check('L5', '离开时贴底 + 期间又说了几段 ⇒ 切回来停在离开时那一屏(不是最新)', async () => {
    const now = await anchor()
    ok(now?.row === leftAt?.row, `顶边还是那一格(要 ${leftAt?.row},实得 ${now?.row})`)
    ok(Math.abs((now?.delta ?? 0) - (leftAt?.delta ?? 0)) <= 4, `偏移没变(要 ${leftAt?.delta},实得 ${now?.delta})`)
    const g = await geom()
    ok(g.fromBottom > 48, `确实不在最新那一屏(离底 ${g.fromBottom}px)`)
    ok(await page.isVisible('.jumplatest.is-shown'), '「回到最新」露出来了')
  })

  // ── L6:视口**上方**的内容长高 ⇒ 位置不许跟着漂 ────────────────────────────
  // 用户报的那个 bug 的正向断言:工具卡从"在跑"变成"跑完带输出"会在原地长高几十上百像素,
  // 而它就在你视口上方 —— 按 scrollTop 放回去的话,同一个像素值指向的是**更早**的内容。
  const TOOLS = ['t1', 't2', 't3']
  for (const id of TOOLS) {
    await pushAgentEvent(app, { kind: 'tool', runId: 'sm-a', toolUseId: id, tool: 'Bash', status: 'start', label: `跑一下 ${id}…` })
  }
  for (let i = 0; i < 12; i++) {
    await pushAgentEvent(app, { kind: 'assistant-text', runId: 'sm-a', text: `工具卡后面的第 ${i + 1} 段,把卡片顶到视口上方去。`.repeat(30) })
  }
  await sleep(600)
  // 视口顶边要落在**最后一张工具卡下面** —— 卡片长高时才真的在视口"上方"。
  // ⚠️ 别拿"离底多少"去凑(第一版就是这么写的,卡片其实落在视口**里**,长高一点都不漂,
  //    于是旧代码照样通过 = 假绿)。按卡片自己的 rect 算落点,这件事才是确定的。
  //    同时这个落点离底很远 ⇒ 不贴底 ⇒ 测的纯粹是"按像素放回去会漂",不和 L5 的语义改动耦合。
  const below = await page.evaluate(() => {
    const el = document.querySelector('.chat__body')
    const cards = el.querySelectorAll('.chat__log[data-focus-region="chat"] .toolitem')
    const last = cards[cards.length - 1]
    if (!last) return null
    return Math.round(el.scrollTop + last.getBoundingClientRect().bottom - el.getBoundingClientRect().top + 24)
  })
  ok(below !== null, '工具卡画出来了')
  await scrollTo(below)
  const g6 = await geom()
  ok(Math.abs(g6.top - below) <= 2, `停在最后一张工具卡下面(要 ${below},实到 ${g6.top})`)
  ok(g6.fromBottom > 48, `而且离底够远(离底 ${g6.fromBottom}px)`)
  const before6 = await anchor()
  await switchTo(1)
  for (const id of TOOLS) {
    await pushAgentEvent(app, {
      kind: 'tool',
      runId: 'sm-a',
      toolUseId: id,
      tool: 'Bash',
      status: 'done',
      label: `跑一下 ${id}`,
      // ⚠️ **必须是失败的那一支**:失败卡一定摊出 IN/OUT 框,那才是几十上百像素。2026-08-31
      //    第一版用的卡高度只掉一个转圈图标,4px 容差都盖得住,成了假绿(变异验证时旧代码
      //    照样通过才发现)。
      isError: true,
      output: Array.from({ length: 12 }, (_, n) => `${id} 输出第 ${n + 1} 行,够长才撑得开卡片`).join('\n')
    })
    await sleep(60)
  }
  await sleep(500)
  await switchTo(0)
  await check('L6', '切走期间视口上方的工具卡长高了 ⇒ 切回来压着的还是同一句话', async () => {
    ok(before6?.row, `离开时顶边压着 ${before6?.row}`)
    // 失败工具卡的「展开全部」footer 是 is-clipped 那个 class 带出来的,而这个 class 由
    // ClampBody 自己的 ResizeObserver 认出「藏起来时量到 0、真正显示出来才对得上」再补上 ——
    // 那是浏览器自己排的一轮,不在这一帧同步完成。恢复因此也要走同一条「retry 到收敛」的路
    // (同 L3 的 until()),不能指望 switchTo() 那 300ms 里已经落定。
    await until(async () => (await anchor())?.row === before6?.row, { timeout: 3000, label: '顶边落回同一格' })
    const now = await anchor()
    ok(now?.row === before6?.row, `顶边还是那一格(要 ${before6?.row},实得 ${now?.row})`)
    ok(Math.abs((now?.delta ?? 0) - (before6?.delta ?? 0)) <= 4, `偏移没变(要 ${before6?.delta},实得 ${now?.delta})`)
  })
})

await app.close()

// ── 长对话(900 行以上,只挂眼前那几十行)────────────────────────────────────
// 切过来第一帧挂的是哪一段、没挂的估多高,都会让记着的那一格落错地方;行高五花八门才试得出来。
const mixed = (rounds, mark) => {
  const log = []
  let id = 1
  for (let r = 0; r < rounds; r++) {
    log.push({ id: id++, kind: 'user', text: `${mark} 第 ${r} 问` })
    for (let b = 0; b < 8; b++) {
      const k = (r * 8 + b) % 7
      if (k === 2) log.push({ id: id++, kind: 'assistant', text: `${mark} ${r}-${b} 长段。` + '这一段说得比较长,要折好几行才放得下。'.repeat(14) })
      else if (k === 4) log.push({ id: id++, kind: 'assistant', text: `${mark} ${r}-${b} 代码:\n\n\`\`\`ts\n${Array.from({ length: 12 }, (_, i) => `const v${i} = ${i}`).join('\n')}\n\`\`\`` })
      else if (k === 5) log.push(card(id++, `${mark}-${r}-${b}`))
      else log.push({ id: id++, kind: 'assistant', text: `${mark} ${r}-${b} 短句。` })
    }
  }
  // 末尾连着三张工具卡:切回来要晚几帧才长出「展开全部」,这中间量到的离底是假的
  for (let i = 0; i < 3; i++) log.push(card(id++, `${mark}-end-${i}`))
  return log
}
const card = (id, use) => ({
  id, kind: 'tool', toolUseId: use, tool: 'Bash', label: 'Bash', argSummary: use, done: true,
  detail: Array.from({ length: 14 }, (_, i) => `grep -n "p-${i}" some/long/path/file-${i}.md | cut -c1-300;`).join('\n'),
  output: Array.from({ length: 40 }, (_, i) => `${i}: 输出的第 ${i} 行`).join('\n')
})

const long = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': {
      version: 1,
      tabs: [{ ...mkTab('sm-l', '长', 0), log: mixed(110, '长') }, mkTab('sm-s', '短'), ...Array.from({ length: 6 }, (_, i) => mkTab(`sm-g${i}`, `G${i}`, 3))],
      activeTabId: 'sm-l'
    }
  }
})
page = long.page
await until(async () => ((await geom())?.range ?? 0) > 20_000, { timeout: 30_000, label: '长对话挂出来' })
await sleep(1500)

/** 用滚轮滚:人就是这么翻的,而且一路会换窗口。 */
const wheel = async (total, step = 100) => {
  const b = await page.locator('.chat__body').boundingBox()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  for (let left = Math.abs(total); left > 0; left -= step) {
    await page.mouse.wheel(0, Math.sign(total) * Math.min(step, left))
    await sleep(25)
  }
  await sleep(700)
}
const ALL = [1, 2, 3, 4, 5, 6, 7]
/** 切走(经过 `via` 那几条)再切回来,眼前还得是原来那一格,差 2px 以内。 */
const back = async (what, { via = [1], away } = {}) => {
  const a = await anchor()
  const from = await geom()
  for (const i of via) await switchTo(i)
  await away?.()
  await switchTo(0)
  await sleep(1200) // 入场动画、晚几帧才长全的工具卡
  const b = await anchor()
  const to = await geom()
  ok(a?.row && a.row === b?.row && Math.abs(a.delta - b.delta) <= 2, `${what}:走前 #${a?.row} 偏 ${a?.delta}px、离底 ${from.fromBottom},回来 #${b?.row} 偏 ${b?.delta}px、离底 ${to.fromBottom}`)
  return to
}
const shown = () => page.isVisible('.jumplatest.is-shown')

await section('长对话切走再切回', async () => {
  await check('L7', '★ 一路翻到中间(行高都没量过):还停在原来那一行', async () => {
    await wheel(-4000)
    await back('常驻着')
    await back('整个重新挂', { via: ALL })
  })

  await check('L8', '★ 离底只有几十到三百 px:还停在原来那一行,不落到最底', async () => {
    for (const up of [60, 100, 300]) {
      await page.click('.jumplatest')
      await sleep(400)
      await wheel(-up, 30)
      ok((await geom()).fromBottom >= 48, `前置:离开了底(${(await geom()).fromBottom}px)`)
      const a = await back(`上滚 ${up}px,常驻着`)
      const b = await back(`上滚 ${up}px,整个重新挂`, { via: ALL })
      ok(a.fromBottom >= 48 && b.fromBottom >= 48 && (await shown()), `没落到底(${a.fromBottom}、${b.fromBottom}px),「回到最新」亮着`)
    }
  })

  await check('L9', '★ 贴着底走的,回来照旧贴着底', async () => {
    await page.click('.jumplatest')
    await sleep(400)
    for (const via of [[1], ALL]) {
      const { fromBottom } = await back(via === ALL ? '整个重新挂' : '常驻着', { via })
      ok(fromBottom <= 2 && !(await shown()), `离底 ${fromBottom}px`)
    }
  })

  await check('L10', '★ 切走那会儿末尾又长了一大截:还停在原来那一行', async () => {
    await wheel(-300, 30)
    const to = await back('常驻着', {
      away: async () => {
        for (let i = 0; i < 4; i++) await pushAgentEvent(long.app, { kind: 'assistant-text', runId: 'sm-l', text: `切走之后又说的第 ${i} 段。`.repeat(30) })
        await sleep(400)
      }
    })
    ok(to.fromBottom > 300 + 48, `前置:末尾真长了(离底 ${to.fromBottom}px)`)
  })

  await check('L11', '★ 她正说着话,翻上去切走切回:还停在原来那一行', async () => {
    await page.click('.jumplatest')
    await sleep(400)
    let on = true
    const talk = (async () => {
      for (let i = 0; on; i++) {
        await pushAgentEvent(long.app, { kind: 'assistant-delta', runId: 'sm-l', text: i % 12 ? '接着说,' : '\n\n又一段:' })
        await sleep(45)
      }
    })()
    try {
      await sleep(300)
      await wheel(-500)
      await back('离底近')
      await wheel(-2500)
      await back('翻远些')
      await back('整个重新挂', { via: ALL })
    } finally {
      on = false
      await talk
    }
  })
})

await long.app.close()
report()
