// 秘书面板「开合那一下」的**逐帧**形变 —— 零 token。
//
// 为什么要有这一支,而 butler-split-probe 不够:那支量的是**落点**(动画跑完之后各块多高),
// 而用户 2026-08-13 报的是**过程**:"一顿一顿的""突然的抖动(整体增长再缩小,或者相反)"。
// 落点全对、过程照样难看 —— 两者是两回事,所以量法也得换成沿时间轴采样。
//
// ⚠️ **面板整高由一条 WAAPI 动画驱动**(settings.tsx 里那段),四个子块**没有** height 过渡、
//    开合那一刻一步到位。这不是随便选的写法,是量出来的 —— 子块各挂过渡的那一版有三个治不了的坑:
//      · 面板顶着 `max-height`:收起时看板要长 569px、面板只有 176px 余量 ⇒ 面板的行程在**前
//        134ms** 就走完,剩下 415ms 里面还在动、外面一动不动("啪一下然后卡住",span 134/550)。
//      · `height: auto → 56px` 在 `__sheet` 上**压根不插值**:keyframes 实测 `[0:auto → 1:56px]`,
//        整个过渡期间它等于自己的内容高(421→442),**最后一帧**才掉到 56 —— 单帧 386px。
//      · `auto → 0` 在 `__info` 上起点取的是**内在**高度(806)而不是被 flex 压过的**实际**高度
//        (569),于是第一帧先窜 237px。
//    换成"只让卡自己动"之后:单帧最大跳幅 60 → 15px,burst 13.8 → 2.8,收起的 span 134 → 500ms。
//    ⚠️ 别再给那四块加回 transition,也别用 class 去临时压过渡(React 拥有 className,手加的类
//       会在翻 `is-chat` 那一次渲染里被擦掉 —— 走过这条弯路,记在 settings.tsx 那段注释里)。
//
// ⚠️ 徽章行是开合链上**唯一还留着自己动画**的子块(2026-08-13 用户 #2:「展开时快到顶部它才
//    展示,折叠时它先消失」)。它能动是因为端点是 `0 ↔ 28px` 的确定像素,不是 `auto`。它和卡由
//    settings.tsx **同一处**启动、共用同一份测量与同一口时钟 —— BM5a/BM5b 就是钉这件事的,
//    直接问 `getAnimations()` 要 duration 和 currentTime(而不是钉采样出来的 span,见 BM5 注释)。
//
// 判据四条,都是从用户那句话直译过来的:
//   MJ  单帧最大跳幅(px)。"一顿"的直接读数 —— 一帧跳掉几十 px 就是肉眼的一顿。
//   REV 方向反转次数。"整体增长再缩小,或者相反"就是它:一次开合里面板高度该是单调的,
//       反转 ≥1 次就是抖。(阈值 1.5px:低于它是布局的亚像素噪音,不是人眼看得见的反向。)
//   STALL 最长停滞(ms)。动画还在跑、面板高度却连着好几帧不动 —— 那是"顿"的另一半:
//       某一块先跳完了、剩下的还在慢慢爬,中间那段读起来像卡住。
//   GAP 最大帧间隔(ms)。这条量的是**掉帧**(和 CSS 写法无关的性能账):height 动画会让整卡
//       每帧重排 + backdrop-filter 重算,>32ms 就是真丢帧,再好的曲线也救不回来。
//
// ⚠️ 必须 `noThrottle: true`。后台窗口(SELENA_BACKGROUND=1)默认会被 Chromium 降频,
//    不摘那三个开关采出来的帧间隔是 ~100ms+,MJ/GAP 全是假数。
import { rmSync } from 'node:fs'
import { launchApp, butlerPage, check, group, report, ok, eq, sleep, pushAgentEvent } from './harness.mjs'
import { butler, gatewayAccounts, modelConfig, laterToday, tasks } from './seeds.mjs'

const BUTLER_RUN = '__butler__'

/** 看板有内容、对话有历史 —— 开合的幅度才够大,过程里的毛病才现形。 */
const seed = () => ({
  'model-config.json': modelConfig(),
  'accounts.json': gatewayAccounts(),
  'butler.json': butler({
    attention: { autoOpen: true, meetingLeadMin: 10, taskLeadMin: 120, larkStaleMin: 0 }
  }),
  'tasks.json': tasks({
    tasks: Array.from({ length: 6 }, (_, i) => ({
      id: `t-morph-${i}`,
      title: `开合探针用的第 ${i + 1} 件事`,
      state: 'TODO',
      tags: [],
      recurrence: null,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      scheduled: laterToday(10 + i * 8),
      source: { kind: 'manual' }
    }))
  })
})

/**
 * 装上 rAF 采样器。之后每一帧把卡和四个子块的高度记进 window.__morph。
 *
 * ⚠️ 停/开用**代号**而不是一个布尔 `__morphStop`。布尔版有竞态:`harvest()` 置 true 之后,上一个
 *    循环**还有一次 rAF 回调在路上**;如果下一条用例的 `sample()` 先把它置回 false,那个回调醒来
 *    看见 false ⇒ 继续排下一帧 ⇒ **两个循环同时往同一个数组里写**。表现是每个时间戳出现两遍,
 *    于是 `frames` 翻倍、`mean` 减半、burst 凭空涨一倍(实测收起那条报 5.2,去重后 2.6)。
 *    代号一变,老循环无论何时醒来都只会退出。
 */
const sample = (page) =>
  page.evaluate(() => {
    window.__morphGen = (window.__morphGen ?? 0) + 1
    const gen = window.__morphGen
    window.__morph = []
    const card = document.querySelector('.butler-drawer')
    const q = (s) => document.querySelector(s)
    const h = (el) => (el ? Math.round(el.getBoundingClientRect().height * 100) / 100 : 0)
    const tick = (t) => {
      if (window.__morphGen !== gen) return
      window.__morph.push([
        Math.round(t * 100) / 100,
        h(card),
        h(q('.butler-drawer__info')),
        h(q('.butler-drawer__sheet')),
        h(q('.butler-drawer__sheetbar')),
        h(q('.butler-drawer__badges'))
      ])
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })

/** 停采样并把序列取回来。 */
const harvest = async (page) => {
  const rows = await page.evaluate(() => {
    window.__morphGen = (window.__morphGen ?? 0) + 1 // 代号一变,采样循环下次醒来自己退出
    return window.__morph
  })
  return rows.map(([t, card, info, sheet, sheetbar, badges]) => ({ t, card, info, sheet, sheetbar, badges }))
}

/**
 * 从序列里算出四条读数。
 *
 * ⚠️ 只在**动窗**内算:序列两头必然各有一截完全静止的帧(点击前 / 落点之后),把它们算进
 *    STALL 的话每一次都会报出一个几百 ms 的假停滞。动窗 = 第一次动到最后一次动。
 */
const metrics = (rows, key = 'card') => {
  const v = rows.map((r) => r[key])
  const t = rows.map((r) => r.t)
  const moved = []
  for (let i = 1; i < v.length; i++) if (Math.abs(v[i] - v[i - 1]) > 0.5) moved.push(i)
  if (!moved.length) return { frames: rows.length, moving: 0, span: 0, maxJump: 0, burst: 0, reversals: 0, stall: 0, gap: 0, from: v[0], to: v[v.length - 1], peak: Math.max(...v), trough: Math.min(...v) }
  const a = moved[0] - 1
  const b = moved[moved.length - 1]
  let maxJump = 0
  let gap = 0
  let reversals = 0
  let stall = 0
  let lastDir = 0
  let stallStart = t[a]
  for (let i = a + 1; i <= b; i++) {
    const d = v[i] - v[i - 1]
    maxJump = Math.max(maxJump, Math.abs(d))
    gap = Math.max(gap, t[i] - t[i - 1])
    if (Math.abs(d) > 1.5) {
      const dir = Math.sign(d)
      if (lastDir !== 0 && dir !== lastDir) reversals++
      lastDir = dir
      stall = Math.max(stall, t[i] - stallStart)
      stallStart = t[i]
    }
  }
  const span = t[b] - t[a]
  const frames = b - a
  // 平均每帧该走多少 —— 分母用**走过的总路程**(Σ|Δ|),不是净位移。
  // ⚠️ 一度用净位移,于是"叠加"那条(先长后收、起点=终点)净位移为 0 ⇒ mean 0 ⇒ burst 恒为 0,
  //    那条 burst 断言等于什么都没判(实测一直绿)。路程在单向时等于净位移,读数不变。
  let path = 0
  for (let i = a + 1; i <= b; i++) path += Math.abs(v[i] - v[i - 1])
  const mean = frames > 0 ? path / frames : 0
  return {
    frames: rows.length,
    moving: frames,
    span: Math.round(span * 10) / 10,
    maxJump: Math.round(maxJump * 10) / 10,
    // burst:峰值单帧跳幅 ÷ 平均单帧跳幅。**这是"一顿"的量纲无关读数** —— 幅度大小、时长长短
    // 都会同时放大 maxJump 和 mean,只有"某一帧比邻帧快出一截"才推高这个比。
    // 完全匀速 = 1.0;ease-in-out(0.4,0,0.2,1) ≈ 1.8;重尾 ease-out(0.32,0.72,0,1) ≈ 6。
    burst: mean > 0 ? Math.round((maxJump / mean) * 10) / 10 : 0,
    reversals,
    stall: Math.round(stall * 10) / 10,
    gap: Math.round(gap * 10) / 10,
    from: v[a],
    to: v[b],
    peak: Math.max(...v.slice(a, b + 1)),
    trough: Math.min(...v.slice(a, b + 1))
  }
}

/** CSS 里声明的开合时长(ms)。判「动完了却还在跑」要拿它当分母。 */
const declaredDur = (page) =>
  page.evaluate(() => {
    const v = getComputedStyle(document.querySelector('.butler-drawer')).getPropertyValue('--butler-morph-dur').trim()
    return v.endsWith('ms') ? parseFloat(v) : parseFloat(v) * 1000
  })

/** `MORPH_DUMP=1` 时把逐帧原始值打出来 —— 汇总读数说"有一跳",原始值才说得出跳在哪一块。 */
const dump = (tag, rows) => {
  if (!process.env.MORPH_DUMP) return
  console.log(`     ── ${tag} 逐帧(t / 卡 / 看板 / 抽屉 / bar / 徽章)`)
  let prev = null
  for (const r of rows) {
    const d = prev === null ? 0 : Math.round((r.card - prev) * 10) / 10
    if (process.env.MORPH_DUMP !== 'all' && prev !== null && Math.abs(d) < 0.4) {
      prev = r.card
      continue
    }
    console.log(
      `       ${String(r.t).padStart(9)} ${String(r.card).padStart(7)} (${d > 0 ? '+' : ''}${d})` +
        ` ${String(r.info).padStart(7)} ${String(r.sheet).padStart(7)} ${String(r.sheetbar).padStart(6)} ${String(r.badges).padStart(6)}`
    )
    prev = r.card
  }
}

const show = (label, m) =>
  console.log(
    `     ${label.padEnd(10)} ${String(m.from).padStart(6)} → ${String(m.to).padEnd(6)}` +
      ` 峰${String(m.peak).padStart(6)} 谷${String(m.trough).padStart(6)}` +
      ` | 动窗 ${String(m.span).padStart(6)}ms/${String(m.moving).padStart(3)}帧` +
      ` MJ ${String(m.maxJump).padStart(6)} BURST ${String(m.burst).padStart(5)} REV ${m.reversals} STALL ${String(m.stall).padStart(6)} GAP ${String(m.gap).padStart(5)}`
  )

/**
 * 帧间隔的清洁门槛(ms)。**这条不是判据,是判据的前提。**
 *
 * 60Hz 下正常帧间隔 ~16.7ms。这台机器上跑套件时另一个会话可能同时在 build/跑测试,实测帧间隔
 * 会飙到 180ms —— 那种采样里"单帧跳了 100px"说的是**掉帧**,不是动画粗暴,拿它去判 burst 就是
 * 一条随机变红的假红(2026-08-13 真的报出来过一次:同一份代码,清洁那轮 burst 1.9、脏那轮 6.3)。
 * 所以脏采样一律重采,重采不到就明说"这台机器现在太忙,量不了",别给一个骗人的数。
 */
const FRAME_CLEAN_MS = 34

/**
 * 反复采样直到拿到一份**干净**的(帧间隔没爆)。`act` 负责触发一次形变并等它跑完;
 * `reset` 负责把状态弄回去好再来一次。返回 { rows, card, tries, clean }。
 */
const cleanSample = async (page, act, reset, tries = 4) => {
  let last = null
  for (let i = 1; i <= tries; i++) {
    await sample(page)
    await act()
    const rows = await harvest(page)
    const card = metrics(rows)
    last = { rows, card, tries: i, clean: card.gap <= FRAME_CLEAN_MS }
    if (last.clean) return last
    console.log(`     (第 ${i} 次采样帧间隔 ${card.gap}ms > ${FRAME_CLEAN_MS} —— 掉帧了,重采)`)
    if (reset) await reset()
    await sleep(600)
  }
  return last
}

/**
 * 等开合链上所有**有限、时间轴驱动**的动画跑完(滤法同 butler-split-probe 的 geometry)。
 *
 * ⚠️ 必须**循环**等,不能只 await 一轮 `finished`。卡自己那条 WAAPI 动画在每次重渲染时会被
 *    取消 + 重建(见 settings.tsx 那段),而**被取消的动画,`finished` 立刻 settle**
 *    (reject,被 catch 吃掉)⇒ 只等一轮的话,取消的那一瞬间这里就返回了,采样在动画跑到
 *    一半时被掐断。实测因此报出"面板只动了 216ms / 声明 550ms"这种假红,而真相是还在动。
 *    所以每轮之后再看一眼有没有新的在跑,直到真的静下来。
 */
const settleAnim = (page) =>
  page.evaluate(async () => {
    const card = document.querySelector('.butler-drawer')
    if (!card) return
    const live = () =>
      card
        .getAnimations({ subtree: true })
        .filter(
          (a) =>
            a.timeline === document.timeline &&
            a.effect?.getComputedTiming().iterations !== Infinity &&
            a.playState === 'running'
        )
    // 上限 60 轮 × 每轮最多 120ms ≈ 7s:够任何一次开合(550ms)连着被打断十几次,又不会挂死。
    for (let i = 0; i < 60; i++) {
      const running = live()
      if (!running.length) return
      await Promise.race([
        Promise.all(running.map((a) => a.finished.catch(() => {}))),
        new Promise((r) => setTimeout(r, 120))
      ])
    }
  })

group('助理面板 · 开合的逐帧形变')

const A = await launchApp({ seed: seed(), noThrottle: true })
// ⚠️ 2026-10-01 起 `.butler-drawer` 活在秘书自己的 WebContentsView 里(Stage 3e)——
//    这支探针从头到尾量的都是那张卡的内部形变,全文把 `A.page` 换成这个 `bp`。
const bp = await butlerPage(A.app)

await bp.waitForSelector('.butler-drawer.is-open', { timeout: 45_000 })
await bp.waitForSelector('.butler__attn-row', { timeout: 10_000 })
// 对话得有几段历史,展开的幅度才够大(也才长得出抓手)。
for (let i = 0; i < 5; i++) {
  await pushAgentEvent(A.app, {
    kind: 'assistant-text',
    runId: BUTLER_RUN,
    text: `第 ${i + 1} 段:这是为了把对话撑到有一定高度而推进来的一段话,长度接近真实的一段回答。`
  })
}
await bp.waitForSelector('.butler-drawer__grip', { timeout: 5_000 })
await settleAnim(bp)
await sleep(400)

// 判据的分母走 CSS 里那个变量(--butler-morph-dur),不写死 —— 改时长时这支探针要跟着走,
// 而不是变成一片假红。
const dur = await declaredDur(bp)
console.log(`   (CSS 声明的开合时长:${dur}ms)`)

// ⚠️ 两个都必须**幂等**(已经是目标态就 no-op)。它们既当"触发"又当"重采前的复位",
//    而 cleanSample 的重试次数是不定的 —— 不幂等的话上一条用例的落点决定下一条能不能跑,
//    实测就摔过一次:BM1 重采一轮后停在对话态,BM2 开头再 expand 一次,点到的是**展开态那个
//    装饰用的 <span> 抓手**,而热区按钮盖在它上面 ⇒ Playwright 报「intercepts pointer events」
//    等满 30 秒。(顺带:那条报错本身正好证明热区按钮确实盖在最上层。)
const expand = async () => {
  if (await bp.locator('.butler-drawer.is-chat').count()) return
  await bp.locator('.butler-drawer__grip').click()
  await bp.waitForSelector('.butler-drawer.is-chat', { timeout: 5_000 })
  await settleAnim(bp)
  await sleep(250)
}
const collapse = async () => {
  if (!(await bp.locator('.butler-drawer.is-chat').count())) return
  await bp.locator('.butler-drawer__sheetbar').click()
  await bp.waitForSelector('.butler-drawer.is-open:not(.is-chat)', { timeout: 5_000 })
  await settleAnim(bp)
  await sleep(250)
}

await check('BM1', '展开:面板整高单调、匀速、不掉帧', async () => {
  const { rows, card, tries, clean } = await cleanSample(bp, expand, collapse)
  show('卡', card)
  show('看板', metrics(rows, 'info'))
  show('抽屉', metrics(rows, 'sheet'))
  show('bar', metrics(rows, 'sheetbar'))
  show('徽章行', metrics(rows, 'badges'))
  dump('BM1 展开', rows)
  ok(clean, `采到一份不掉帧的样本(${tries} 次里;最大帧间隔 ${card.gap}ms —— 脏的话下面几条都不作数)`)
  ok(card.reversals === 0, `展开时面板高度的方向反转次数(实际 ${card.reversals} —— 反转就是用户说的"增长再缩小")`)
  // 2.9 = 今天量到的 2.5–2.7 再留一格。历史读数:5.2–6.3(重尾曲线 + badges 走自己的 .26s
  // + bar 压根没动)→ 3.1(治好不同步,但还有 max-height 夹断)→ 2.5(卡自己动)。
  ok(card.burst <= 2.9, `展开时的 burst(实际 ${card.burst};1.0=匀速,ease-in-out≈1.8,重尾 ease-out≈6)`)
  ok(card.span >= dur * 0.55, `展开时面板真正在动的时长(实际 ${card.span}ms / 声明 ${dur}ms —— 太短 = 动完了还在跑,读成"啪一下然后卡住")`)
})

await check('BM2', '收起:同上,且和展开一个节奏', async () => {
  await expand()
  const { rows, card, tries, clean } = await cleanSample(bp, collapse, expand)
  show('卡', card)
  show('看板', metrics(rows, 'info'))
  show('抽屉', metrics(rows, 'sheet'))
  show('bar', metrics(rows, 'sheetbar'))
  show('徽章行', metrics(rows, 'badges'))
  dump('BM2 收起', rows)
  ok(clean, `采到一份不掉帧的样本(${tries} 次里;最大帧间隔 ${card.gap}ms)`)
  ok(card.reversals === 0, `收起时面板高度的方向反转次数(实际 ${card.reversals})`)
  // 两条和展开**同档** —— 对称本来就是这次要拿到的东西之一。
  // (夹断没治之前这里只能判 span >= 0.2×dur、burst 干脆不敢判:面板行程被压到 ~150ms、
  //  8–17 帧,采样落点差一帧读数就差一倍,实测在 2.2 和 4.9 之间飘。现在 500/550ms、30 帧。)
  ok(card.burst <= 2.9, `收起时的 burst(实际 ${card.burst})`)
  ok(card.span >= dur * 0.55, `收起时面板真正在动的时长(实际 ${card.span}ms / 声明 ${dur}ms)`)
})

await check('BM3', '叠加:展开跑到一半就收起,不出现反向甩一下', async () => {
  const half = async () => {
    await bp.locator('.butler-drawer__grip').click()
    await bp.waitForSelector('.butler-drawer.is-chat', { timeout: 5_000 })
    await sleep(Math.round(dur * 0.35)) // 展开正跑到 1/3 上
    await bp.locator('.butler-drawer__sheetbar').click()
    await bp.waitForSelector('.butler-drawer.is-open:not(.is-chat)', { timeout: 5_000 })
    await settleAnim(bp)
    await sleep(250)
  }
  const { rows, card, tries, clean } = await cleanSample(bp, half, null)
  show('卡', card)
  dump('BM3 叠加', rows)
  ok(clean, `采到一份不掉帧的样本(${tries} 次里;最大帧间隔 ${card.gap}ms)`)
  // 这一次方向**本来就该**反转一次(先长后收),所以判的不是 0 而是"只有一次"。
  ok(card.reversals <= 1, `叠加时的方向反转次数(实际 ${card.reversals};先长后收 = 1 次是应该的,更多次就是甩)`)
  // 反向那一下**必然**有一个速度不连续(任何反转都有),所以 burst 的门槛比单向宽一档;
  // 判的是"反向不是甩" —— 甩的特征是反向的第一帧就跳掉一大截。
  // 4.4:反向那一下必然有一个速度不连续(任何反转都有),所以比单向的 2.9 松一档。
  // 治好之前这里是 9.4–13.8 —— 那不是"反转本身",是收起那半段被夹断之后的甩。
  ok(card.burst <= 4.4, `叠加时的 burst(实际 ${card.burst};反转会抬高它,但不该像"甩"那样)`)
})

/**
 * 内容增长:展开态里进新内容,面板一帧一帧长高。
 *
 * ⚠️ 驱动方式换成了**工具事件**,不是 `assistant-text`。原因实测过:连续几条 assistant-text +
 *    同一个 runId 会被并进**同一条**消息、同一个 `.butler__sec`(推 3 条 `.butler__msg` 只从
 *    5 变到 6),面板在采样窗口里一帧都不动 —— 那时判什么都是在判一个不存在的动画,这条用例
 *    因此一度被挂起。工具事件每一对 start/done 生出自己的一节,面板才真的长。
 */
await check('BM4', '内容增长:展开态里进新内容,面板一帧一帧长', async () => {
  await expand()
  let n = 0
  const cardH = () => bp.evaluate(() => document.querySelector('.butler-drawer').getBoundingClientRect().height)
  const grow = async () => {
    const before = await cardH()
    for (let i = 0; i < 4; i++) {
      const base = { kind: 'tool', runId: BUTLER_RUN, toolUseId: `bm4-${n}`, tool: 'Bash' }
      await pushAgentEvent(A.app, { ...base, status: 'start', label: `查一下第 ${++n} 件事…` })
      await pushAgentEvent(A.app, { ...base, status: 'done', label: `查一下第 ${n} 件事`, output: 'ok' })
      await settleAnim(bp)
      await sleep(450)
      if ((await cardH()) - before > 2) return
    }
  }
  const { rows, card, tries, clean } = await cleanSample(bp, grow, null)
  show('卡', card)
  dump('BM4 内容增长', rows)
  ok(clean, `采到一份不掉帧的样本(${tries} 次里;最大帧间隔 ${card.gap}ms)`)
  ok(card.moving > 0, `新内容真的把面板撑高了(动了 ${card.moving} 帧,${card.from} → ${card.to})`)
  ok(card.reversals === 0, `内容增长时的方向反转次数(实际 ${card.reversals})`)
  // 走的是 `.butler__sec` 那条重尾曲线(同时长、不同曲线),峰值比开合陡一些,门槛松一档。
  ok(card.burst <= 3.4, `内容增长时的 burst(实际 ${card.burst})`)
})

/**
 * 用户 2026-08-13 的两条诉求,直接钉在**动画对象**上,而不是钉在采样出来的 span 上。
 *
 * ⚠️ 为什么不用 span 判:一块只动 28px 的东西(徽章行),尾巴上每帧位移早早掉到 0.5px 以下,
 *    "动窗"就提前结束了 —— 实测卡 516ms、徽章行 433ms,而两者的 `duration` 都是 550。
 *    那个差是**测量的下限**,不是不同步。问 `getAnimations()` 要 duration / currentTime 才是真相。
 *
 * 判两件:
 *   ① #1「多个子动画时长相同」—— 开合那一刻在跑的每一条,duration 必须是同一个数(= CSS 里
 *      声明的 --butler-morph-dur)。
 *   ② #2「徽章行不许先跑或后到」—— 它必须**在跑**,而且进度和卡差不超过一帧。
 *      用户报的原话:「展开时快到顶部它才展示,折叠时它先消失」,根因就是它当时压根没动画。
 */
const liveMorph = (page) =>
  page.evaluate(() => {
    const card = document.querySelector('.butler-drawer')
    const badges = document.querySelector('.butler-drawer__badges')
    return card
      .getAnimations({ subtree: true })
      .filter((a) => a.timeline === document.timeline && a.playState === 'running')
      .filter((a) => {
        const t = a.effect?.target
        // 只看开合链上的:卡自己 + 徽章行。(录音球呼吸、时间线淡入那些是无关的常驻动画。)
        return t === card || t === badges
      })
      .map((a) => ({
        who: a.effect.target === card ? 'card' : 'badges',
        dur: a.effect.getComputedTiming().duration,
        at: Math.round(Number(a.currentTime ?? 0))
      }))
  })

for (const [label, act] of [
  ['展开', async () => { await collapse(); await sleep(500); await bp.locator('.butler-drawer__grip').click() }],
  ['收起', async () => { await expand(); await sleep(500); await bp.locator('.butler-drawer__sheetbar').click() }]
]) {
  await check(`BM5${label === '展开' ? 'a' : 'b'}`, `${label}:卡和徽章行同一口时钟(时长相同、进度同步)`, async () => {
    await act()
    // 停在动画中段再问 —— 太早两条都还没建起来,太晚短的那条已经收尾。
    await sleep(Math.round(dur * 0.4))
    const live = await liveMorph(bp)
    console.log('     ', JSON.stringify(live))
    ok(live.length >= 2, `开合中途卡和徽章行都在跑(实际在跑 ${live.length} 条:${live.map((x) => x.who).join('/')})`)
    const card = live.find((x) => x.who === 'card')
    const badges = live.find((x) => x.who === 'badges')
    ok(!!card && !!badges, '两条分别是卡和徽章行')
    if (card && badges) {
      eq(badges.dur, card.dur, '徽章行与卡的动画时长')
      eq(card.dur, dur, `动画时长 = CSS 里声明的 --butler-morph-dur`)
      ok(
        Math.abs(badges.at - card.at) <= 20,
        `两条的进度差(实际 ${Math.abs(badges.at - card.at)}ms —— 一帧 ~17ms,超过就是没一起起跑)`
      )
    }
    await settleAnim(bp)
    await sleep(250)
  })
}

await A.app.close()
rmSync(A.profile, { recursive: true, force: true })

report()
