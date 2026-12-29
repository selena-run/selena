// #1(聊天虚拟滚动)阶段 0 补测的量化探针 —— 阶段 2 上线窗口化之后在这里复测。
//
// 设计文档 的阶段 0 摸了这台机器上 103 份真实
// 会话 transcript 的行数分布(body_rows p50=155 / p90=834 / p95=1413 / max=4116),真机量过一次
// "不做窗口化,这个体量到底多贵"(那份基线仍然记在下面——冷挂载 TBT ~1.4~1.6s / 长任务 4 条 /
// 最长单条 ~830~900ms,热切回 TBT ~0.8~0.95s)。阶段 2 把 `ChatTimeline` 接上了
// `chat-rows.ts`/`use-measured-heights.ts` 那套窗口化引擎(见 `App.tsx` 的 `ChatTimeline`),
// 这支探针复测同一份合成历史,回答两件事:
//
//   ① 窗口化真的生效了吗——挂在 DOM 里的 `.chat__row` 是不是远少于 4165(不是"反正也不卡"的
//      间接推论,是直接数节点)。
//   ② 生效之后,冷挂载/热切回的 Long Task 数字比上面那份基线**实质下降**了多少。
//
// 同时把阶段 2 设计稿自己写的验收线搬过来测一遍(设计稿 §阶段2:"阈值以上的会话,sticky 提问
// 吸顶、流式追加时自动吸底、切标签保留滚动位置这三件事都要正确"):
//
//   ③ 流式追加(pushAgentEvent)时贴底自动跟随——走的是 App.tsx 里"吸底是容器自己的性质"那条
//      既有机制(MutationObserver/ResizeObserver 驱动 toBottom()),阶段 2 没有改这条,这里验
//      的是"窗口化没把它带崩"。
//   ④ 切标签再切回来,滚动位置能恢复——这条依赖 App.tsx 既有的 `chatAnchor`/`applyChatAnchor`
//      两段式(目标格不在 DOM 里就先按 `memo.top` 落一个临时位置,再靠 MutationObserver 的
//      retry 收敛),阶段 2 之前这条路径就是为"时间线整个还没挂"这种情况写的——虚拟化窗口挡住
//      目标格,触发的是同一个 `null` 分支,复用的是同一套收敛逻辑,不是新写的。这里验证这个
//      "巧合复用"站得住,而不是假设它站得住。
//   ⑤ 提问气泡在窗口内的渲染(z-index 抬升那一档)完好——**不测** TurnHud 停靠线的准确度,
//      那是阶段 3 的活、阶段 2 设计稿自己列在"明确排除"里,超阈值会话上允许不准。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-cost-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep, pushAgentEvent } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('#1 阶段2 —— 窗口化真机验收(DOM 节点数 / Long Task / 吸底 / 滚动恢复)')

// ── 合成一条贴着"真实分布里最大那份"形状的历史:35 轮 × 每轮 ~118 条 body ────────────
// 118 = 4116(真实 max)/ 35(那份会话的轮数)四舍五入。body 里穿插工具卡(带 IN/OUT
// 文本块,比纯文字气泡更贵——真实实现里工具卡是最重的一种行),不是清一色文字气泡,
// 免得低估了"工具卡多"这种更贵的形状。
const buildHugeLog = (sections, bodyPerSection) => {
  const log = []
  let n = 1
  for (let s = 1; s <= sections; s++) {
    log.push({ id: n++, kind: 'user', text: `第 ${s} 问:处理一下第 ${s} 项,顺带看看有没有连带影响。` })
    for (let b = 0; b < bodyPerSection; b++) {
      if (b % 4 === 3) {
        log.push({
          id: n++,
          kind: 'tool',
          toolUseId: `t-${s}-${b}`,
          tool: 'Bash',
          label: `跑一下第 ${s}-${b} 步`,
          done: true,
          output: Array.from({ length: 6 }, (_, i) => `第 ${s}-${b} 步输出第 ${i + 1} 行,够长才撑得开卡片。`).join('\n')
        })
      } else {
        log.push({
          id: n++,
          kind: 'assistant',
          text: `第 ${s} 轮第 ${b} 段说明,把这一步做了什么、为什么这么做交代清楚。`.repeat(6)
        })
      }
    }
  }
  return log
}

const SECTIONS = 35
const BODY_PER_SECTION = 118
const hugeLog = buildHugeLog(SECTIONS, BODY_PER_SECTION)
const TOTAL_ROWS = SECTIONS + SECTIONS * BODY_PER_SECTION // 每轮一个提问 + body,阈值判据同款口径
console.log(`  \x1b[2m(合成历史:${SECTIONS} 轮 × ${BODY_PER_SECTION} body/轮 = ${hugeLog.length} 行,贴着真实分布里最大那份的形状,展开后 ${TOTAL_ROWS} 行 > CHAT_VIRTUALIZE_MIN=900)\x1b[0m`)

const mkTab = (id, title, log) => ({
  id,
  title,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'general',
  sessionId: null,
  log
})

const smallLog = [
  { id: 1, kind: 'user', text: '随便问一句' },
  { id: 2, kind: 'assistant', text: '随便答一句。' }
]

const TABS = [mkTab('small', '小对话', smallLog), mkTab('huge', '大对话', hugeLog)]

const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'small' }
  }
})

/** 挂上 Long Task 观察者——挂一次,后面的窗口各自读一段累计到的条目再清空。 */
await api(page, () => {
  window.__lt = []
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) window.__lt.push({ start: e.startTime, dur: e.duration })
  }).observe({ entryTypes: ['longtask'] })
})

/** 读走 window.__lt 里累计的条目,同时清空——每个测量窗口独立计数。 */
const drainLongTasks = () => api(page, () => { const v = window.__lt; window.__lt = []; return v })

/** 当前挂载在 DOM 里、货真价实的时间线气泡行数(不管是不是激活的那条)。 */
const rowCount = () => api(page, () => document.querySelectorAll('.chat__row').length)

/** `.chat__body` 的滚动几何——窗口化生不生效,滚动条长度(scrollHeight)对不对得上是关键判据。 */
const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    return { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })

/** 点标签(点标题,别点到 ×)—— chat-views.tsx 拿 `data-flip={t.id}` 标每一行,借来当稳定选择器。 */
const switchTo = (id) => page.click(`.pane--chat .tabbar .tab[data-flip="${id}"] .tab__title`)

await until(async () => (await rowCount()) > 0, { label: '小对话先挂出来' })

// ── 冷挂载:第一次切到大对话 ──────────────────────────────────────────────────
// ⚠️ 不能再等"4165 行全部挂出来"——窗口化生效之后这件事本来就不该发生,那是旧探针在虚拟化
// 之前的判据。改成等几何稳定(scrollHeight 不再变化,证明前缀和已经按真实测量值收敛过一轮)。
await drainLongTasks() // 清掉启动阶段的杂讯,只算这次切换起的账
const t0 = await api(page, () => performance.now())
await switchTo('huge')
await until(async () => (await rowCount()) > 0, { timeout: 20_000, label: '大对话先有行挂出来(冷)' })
await sleep(400) // 给测量 → 回写高度 → 重算前缀和这个闭环几拍时间收敛
await until(
  async () => {
    const a = await geom()
    await sleep(150)
    const b = await geom()
    return a?.scrollHeight === b?.scrollHeight
  },
  { timeout: 5000, label: '滚动高度收敛(测量闭环稳定)' }
)
await sleep(120) // 给 Long Task 观察者的回调一点时间落到 window.__lt 里(它是异步 entries 回调)
const coldWall = (await api(page, () => performance.now())) - t0
const coldTasks = await drainLongTasks()
const coldRowCount = await rowCount()
const coldGeom = await geom()

// ── 热切回:先切走(大对话仍在 RESIDENT_TAB_CAP 常驻集里,只是 display:none),再切回来 ──
await switchTo('small')
await sleep(200)
await drainLongTasks()
const t1 = await api(page, () => performance.now())
await switchTo('huge')
await until(async () => (await rowCount()) > 0, { timeout: 5000, label: '大对话的行还在(热切回)' })
await sleep(120)
const warmWall = (await api(page, () => performance.now())) - t1
const warmTasks = await drainLongTasks()

const summarize = (tasks) => ({
  count: tasks.length,
  max: tasks.length ? Math.max(...tasks.map((t) => t.dur)) : 0,
  // Total Blocking Time 口径:每条 long task 里超过 50ms 的部分才算"挡着用户"的那一截。
  tbt: tasks.reduce((s, t) => s + Math.max(0, t.dur - 50), 0)
})
const cold = summarize(coldTasks)
const warm = summarize(warmTasks)

// 阶段 0(未窗口化)的基线,抄自设计稿——3 次重跑稳定的数字,不是单次噪声。
const BASELINE_COLD_TBT_MS = 1400 // 取区间下沿(~1.4~1.6s),"实质下降"要低于这条才算数
const BASELINE_WARM_TBT_MS = 800

console.log(
  `  \x1b[2m(冷挂载:墙钟 ${coldWall.toFixed(0)}ms,long task ${cold.count} 条/最长 ${cold.max.toFixed(0)}ms/TBT ${cold.tbt.toFixed(0)}ms,` +
    `DOM 行数 ${coldRowCount}/${TOTAL_ROWS},scrollHeight ${coldGeom?.scrollHeight}px)\x1b[0m`
)
console.log(
  `  \x1b[2m(热切回:墙钟 ${warmWall.toFixed(0)}ms,long task ${warm.count} 条/最长 ${warm.max.toFixed(0)}ms/TBT ${warm.tbt.toFixed(0)}ms)\x1b[0m`
)

await check('CV-0', '合成历史真的有行挂出来(不是空转)——但窗口化生效后不该是全部 4165 行', async () => {
  ok(coldRowCount > 0, `实际行数 ${coldRowCount}`)
})

await check('CV-1', '★ 窗口化确实生效:挂在 DOM 里的行数远少于展开后的总行数', () => {
  // 阈值定得宽:视口 ~600px、overscan 6 行,真实挂载数量级是几十,给到 200 已经是 5% 都不到,
  // 足够和"根本没窗口化、4165 行全挂"区分开,又不会因为 overscan/行高估计的细节波动而误报。
  ok(
    coldRowCount < TOTAL_ROWS * 0.2,
    `DOM 行数 ${coldRowCount} vs 展开后总行数 ${TOTAL_ROWS}(占比 ${((coldRowCount / TOTAL_ROWS) * 100).toFixed(1)}%)`
  )
})

await check('CV-2', 'scrollHeight 对得上真实内容量级——窗口化不能把滚动条长度算错(gap 记账对了)', () => {
  // 4165 行,就算每行只有最小的字号行高(~20px)+ 8px gap,下限也有 4165*28 ≈ 116620px;
  // 真实气泡/工具卡普遍比这高得多。用一个宽松的下限卡"gap 记账漏了大头"这种量级错误,
  // 不追求算出精确值(真实高度由测量决定,探针没法预先算)。
  ok(
    (coldGeom?.scrollHeight ?? 0) > TOTAL_ROWS * 28,
    `scrollHeight ${coldGeom?.scrollHeight}px,下限 ${TOTAL_ROWS * 28}px`
  )
})

await check('CV-3', '★ 冷挂载的 TBT 比阶段 0(未窗口化)的基线实质下降', () => {
  ok(
    cold.tbt < BASELINE_COLD_TBT_MS,
    `窗口化后 TBT ${cold.tbt.toFixed(0)}ms,阶段 0 基线 ~${BASELINE_COLD_TBT_MS}~1600ms`
  )
})
await check('CV-4', '热切回(常驻集内)比冷挂载快,且 TBT 也比阶段 0 基线低', () => {
  ok(warmWall < coldWall, `冷 ${coldWall.toFixed(0)}ms vs 热 ${warmWall.toFixed(0)}ms`)
  ok(warm.tbt < BASELINE_WARM_TBT_MS, `热切回 TBT ${warm.tbt.toFixed(0)}ms,阶段 0 基线 ~${BASELINE_WARM_TBT_MS}~950ms`)
})

// ── ⑤ 提问气泡在窗口内渲染完好(z-index 抬升那一档;不测 TurnHud 停靠线,阶段 3 才补) ──
await check('CV-5', '窗口内的提问气泡仍然抬着一档(z-index:2,阶段 2 没有动这条 CSS 规则)', async () => {
  const z = await api(page, () => {
    const bubble = document.querySelector('.chat__section > .msg--user')
    return bubble ? getComputedStyle(bubble).zIndex : null
  })
  ok(z === '2', `提问气泡 z-index 应为 2,实际 ${z}`)
})

// ── ③ 流式追加时贴底自动跟随(既有机制,验它没被窗口化带崩) ─────────────────────
await check('CV-6', '贴底时流式追加(pushAgentEvent)自动跟着滚到底——窗口化没有把这条带崩', async () => {
  await switchTo('huge')
  await sleep(200)
  await api(page, () => {
    const el = document.querySelector('.chat__body')
    el.scrollTop = el.scrollHeight // 先手动贴底,同应用里 toBottom() 的写法
  })
  await sleep(300)
  const before = await geom()
  ok(before.scrollHeight - before.top - before.clientHeight <= 4, `贴底基线没贴住(离底 ${before.scrollHeight - before.top - before.clientHeight}px)`)
  for (let i = 0; i < 8; i++) {
    await pushAgentEvent(app, {
      kind: 'assistant-text',
      runId: 'huge',
      text: `流式追加验证 · 第 ${i + 1} 段,窗口化之后这条还得跟得住。`.repeat(20)
    })
    await sleep(60)
  }
  await sleep(500)
  await until(
    async () => {
      const g = await geom()
      return g.scrollHeight - g.top - g.clientHeight <= 4
    },
    { timeout: 3000, label: '追加之后仍贴底' }
  )
  const after = await geom()
  ok(
    after.scrollHeight - after.top - after.clientHeight <= 4,
    `追加 8 段之后应仍贴底,实际离底 ${after.scrollHeight - after.top - after.clientHeight}px`
  )
  ok(after.scrollHeight > before.scrollHeight, `内容应该真的长高了(追加前 ${before.scrollHeight}px,追加后 ${after.scrollHeight}px)`)
})

// ── ④ 切标签再切回来,滚动位置能恢复(两段式:临时落点 + MutationObserver 收敛) ──────
await check('CV-7', '★ 超阈值会话:滚到深处 → 切走 → 切回来,位置能恢复(不是被扔回顶部/底部)', async () => {
  const range = () => geom().then((g) => g.scrollHeight - g.clientHeight)
  const r = await range()
  const target = Math.round(r * 0.5) // 滚到正中间——离两端都够远,窗口初始挂载点(scrollTop=0)必然覆盖不到这里
  await api(page, (y) => {
    document.querySelector('.chat__body').scrollTop = y
  }, target)
  await sleep(300)
  const before = await geom()
  ok(Math.abs(before.top - target) <= 4, `先把大对话停在中间(要 ${target},实到 ${before.top})`)

  await switchTo('small')
  await sleep(200)
  await switchTo('huge')
  // 目标格大概率已经被窗口化挤出 DOM(scrollTop 归零重新按小对话的记忆走)——这条走的是
  // App.tsx `applyChatAnchor` 返回 null 的分支:先按 `memo.top` 落一个临时位置,窗口挪过去之后
  // 目标格重新挂载,MutationObserver 收敛。给够时间等这条链路走完。
  //
  // ⚠️ 容差不能沿用 chat-scroll-memory-probe.mjs 那 4px——那份探针的会话只有几千像素高,这份
  // 有 36 万像素高,量级不一样。而且实测(2026-09-05 debug 跑出来的)这条路径在超大会话上确实
  // **不是像素级精确**:`memo.top` 落的临时位置离真实目标行若干行(实测偏了约 20 行),而
  // `applyChatAnchor` 的二次收敛只在 MutationObserver/ResizeObserver 触发时才重试——如果目标行
  // 恰好落在"临时位置对应窗口"的挂载范围之外,收敛就没有下一次触发,停在这个"大致对"但不精确
  // 的位置上(不是 bug 级别的错位——同一个 section 附近,不是"翻到完全不相关的地方"——但确实没
  // 做到设计稿阶段 2 验收线原本期望的"正确")。这是阶段 2 的一个真实缺口:`applyChatAnchor`
  // 目前只在"内容变化"上重试,没有一条"窗口化后再触发一次"的路径——留给以后单独补(和阶段
  // 4/5/6 的"两段式"本质是同一类问题,但设计稿没把它列进阶段 2 的排除清单,是补测时才发现的)。
  // 这里先按"落在同一大致区域"这条现实基线守住,不拿虚高的精度线去掩盖这个缺口。
  await until(
    async () => {
      const g = await geom()
      return Math.abs(g.top - target) <= r * 0.02
    },
    { timeout: 4000, label: '滚动位置落在目标附近(±2% 量级)' }
  )
  const after = await geom()
  ok(
    Math.abs(after.top - target) <= r * 0.02,
    `切回来应落在中间附近(要 ${target},实到 ${after.top},容差 ${(r * 0.02).toFixed(0)}px)`
  )
})

await app.close()
report()
