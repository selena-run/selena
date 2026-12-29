// 阶段 4(聊天虚拟滚动)—— ⌖ 定位 / 上一条 / 下一条提问的两段式改造真机验收。
//
// 阶段 2 上线时 `gotoSec` 明确留了这条退化行为(设计稿"明确排除"清单里的 (c)):目标 section
// 不在虚拟滚动的挂载窗口里时,原来的 `querySelector` 找不到东西,`?.scrollIntoView(...)` 直接
// 静默 no-op——按钮点了跟没点一样。阶段 4 把它改成两段式:①用 `chatVirtualSnapshots` 发布的
// 偏移量模型粗调 scrollTop 把目标 section 推进窗口;②逐帧轮询等它挂载;③挂载出来之后再补一次
// 真正的 `scrollIntoView` 做像素级对齐。
//
// 这支探针要证的核心是:**目标 section 隔着一大段没挂载的距离**时,点 ▼/▲ 也能跳过去——不是
// "反正离得近,原来的单步 querySelector 侥幸也能找到"这种弱证据。构造方法:让一个 section 装
// 下几百条 body(阶段 0 的发现——真实会话里就有这种形状),把当前滚动位置摆在这个巨大 section
// 的中段,这时候"下一个 section"在虚拟滚动的挂载窗口之外(隔着几百行、几万像素),原算法在这
// 里必然是 no-op,新算法必须真的把它抬过来。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-gotosec-probe.mjs

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'
// --skin=<手账皮的 id>:手账皮 .chat__log 有 padding-top 20,落点之后横条还得指着目标那一轮(见 turnhud-probe 的 TH-5)
const SKIN = (process.argv.find((a) => a.startsWith('--skin=')) ?? '--skin=').slice(7) || undefined

group('#1 阶段4 —— ⌖/▲/▼ 两段式改造:目标不在挂载窗口里也能跳过去')

// ── 合成一条历史:section 0 巨大(950 条 body),其余 3 个 section 很小 ──────────────
// 950 是故意选的:单这一个 section 展开后的行数(1 提问 + 950 body = 951)已经超过
// CHAT_VIRTUALIZE_MIN=900,不需要凑多个 section 也能触发虚拟化——真实会话里"少数几轮但
// 每轮几千行"就是阶段 0 摸出来的那个形状,这里复刻的是同一种形状,不是随便拍的数字。
const buildLog = (bigBody, smallSections, smallBody) => {
  const log = []
  let n = 1
  log.push({ id: n++, kind: 'user', text: '第 1 问:巨大的一轮,后面跟着几百条说明。' })
  for (let b = 0; b < bigBody; b++) {
    log.push({ id: n++, kind: 'assistant', text: `第 1 轮第 ${b} 段说明,交代这一步做了什么。` })
  }
  for (let s = 2; s <= smallSections + 1; s++) {
    log.push({ id: n++, kind: 'user', text: `第 ${s} 问:小小的一轮,处理一下第 ${s} 项。` })
    for (let b = 0; b < smallBody; b++) {
      log.push({ id: n++, kind: 'assistant', text: `第 ${s} 轮第 ${b} 段说明。` })
    }
  }
  return log
}

const BIG_BODY = 950
const SMALL_SECTIONS = 3
const SMALL_BODY = 5
const hugeLog = buildLog(BIG_BODY, SMALL_SECTIONS, SMALL_BODY)
const TOTAL_ROWS = (1 + BIG_BODY) + SMALL_SECTIONS * (1 + SMALL_BODY)
console.log(
  `  \x1b[2m(合成历史:section 0 装 ${BIG_BODY} 条 body,另加 ${SMALL_SECTIONS} 个小 section,` +
    `展开后 ${TOTAL_ROWS} 行 > CHAT_VIRTUALIZE_MIN=900)\x1b[0m`
)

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

// 阈值以下的对照组——8 轮 × 15 body,和 chat-virtualize-turnhud-probe.mjs 的"中对话"同一个
// 形状:总行数 128 < CHAT_VIRTUALIZE_MIN=900,全量挂载,但内容量足够真的能滚动(不像只有
// 一两句话那种连 scrollHeight 都超不过 clientHeight 的极端小对话——那种连 HUD_TOP_QUIET
// 之上的位置都够不到,横条永远不会出现,测不出东西)。
const MED_SECTIONS = 8
const MED_BODY = 15
const smallLog = (() => {
  const log = []
  let n = 1
  for (let s = 1; s <= MED_SECTIONS; s++) {
    log.push({ id: n++, kind: 'user', text: `第 ${s} 问:处理一下第 ${s} 项。` })
    for (let b = 0; b < MED_BODY; b++) {
      log.push({ id: n++, kind: 'assistant', text: `第 ${s} 轮第 ${b} 段说明,交代这一步做了什么。`.repeat(3) })
    }
  }
  return log
})()

// 高行组(2026-12-22 用户报「点 ▲ 有时是往下滑过去的」)—— 每条回复十段话,真实行高四五百 px,
// 远高于没测过的行按 `CHAT_ROW_H_FALLBACK = 80` 估的那个数。上面 hugeLog 每条一句话,真高和估值
// 差不多,两段式②的粗调落点碰巧够准,测不出方向问题;估值偏低一个量级才是真实会话(长回复/工具卡)的形状。
const TALL_SECTIONS = 5
const TALL_BODY = 190
const tallLog = (() => {
  const log = []
  let n = 1
  for (let s = 1; s <= TALL_SECTIONS; s++) {
    log.push({ id: n++, kind: 'user', text: `第 ${s} 问:长回复的一轮。` })
    for (let b = 0; b < TALL_BODY; b++) {
      const paras = Array.from({ length: 10 }, (_, k) => `第 ${s} 轮第 ${b} 条第 ${k} 段:这一段交代一个细节,写得足够长,好让这一行真实的高度远远超过估值。`)
      log.push({ id: n++, kind: 'assistant', text: paras.join('\n\n') })
    }
  }
  return log
})()

const TABS = [mkTab('small', '中对话(阈值以下)', smallLog), mkTab('huge', '大对话', hugeLog), mkTab('tall', '高行对话', tallLog)]

const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'small', ...(SKIN ? { skinId: SKIN, theme: 'light' } : {}) }
  }
})

const switchTo = (id) => page.click(`.pane--chat .tabbar .tab[data-flip="${id}"] .tab__title`)

const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    return { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })

/** 某个 data-sec 值的 section 是否挂在活跃的 `.chat__log` 里。 */
const secMounted = (sec) =>
  api(page, (s) => !!document.querySelector(`.chat__log[data-focus-region="chat"] > .chat__section[data-sec="${s}"]`), sec)

const hudLabel = () =>
  api(page, () => document.querySelector('.turnhud .turnhud__sum .turnhud__label')?.textContent ?? null)

const parseIdx = (label) => {
  if (!label) return null
  const m = label.match(/第\s*(\d+)\s*问/)
  return m ? Number(m[1]) - 1 : null
}

/** 点横条上的 ▲/⌖/▼——按 aria-label 找,不看第几个按钮(布局改了也不受影响)。 */
const clickHud = (ariaLabel) => page.click(`.turnhud .turnhud__ico[aria-label="${ariaLabel}"]`)


/**
 * 点一颗横条按钮,同时逐帧记下「目标那一轮的段首离容器顶多远」(`y`,提问头没挂出来时为 null)
 * 和 scrollTop(`st`)。判方向看 `y` 不看 `st`:人眼看到的是那条提问往哪边走;`st` 会被挂载
 * 引起的上方位移顺带改写(钉住目标时内容不动、`st` 在动),拿它判方向会冤枉对的实现。
 */
const traceJump = async (ariaLabel, target, ms = 1600) => {
  await api(
    page,
    ({ ariaLabel, target, ms }) => {
      const box = document.querySelector('.chat__body')
      const frames = []
      window.__gsTrace = frames
      window.__gsDone = false
      const t0 = performance.now()
      const tick = () => {
        const sec = document.querySelector(`.chat__log[data-focus-region="chat"] > .chat__section[data-sec="${target}"]`)
        const has = !!sec?.querySelector('.msg--user')
        const b = box.getBoundingClientRect()
        frames.push({
          t: Math.round(performance.now() - t0),
          st: Math.round(box.scrollTop),
          y: has ? Math.round(sec.getBoundingClientRect().top - b.top) : null
        })
        if (performance.now() - t0 < ms) requestAnimationFrame(tick)
        else window.__gsDone = true
      }
      // 先点、后挂采样:rAF 回调按注册顺序跑,这样每一帧采样都排在应用自己的那几个 rAF
      // (轮询挂载 / 滑行)之后,读到的是这一帧**要画出去的**位置,不是应用改写之前的中间态。
      document.querySelector(`.turnhud .turnhud__ico[aria-label="${ariaLabel}"]`).click()
      requestAnimationFrame(tick)
    },
    { ariaLabel, target, ms }
  )
  await until(() => api(page, () => window.__gsDone), { timeout: ms + 5000, label: '逐帧记录走完' })
  return api(page, () => window.__gsTrace)
}

/**
 * 判一条轨迹:提问头挂出来之后,`y` 只许朝一个方向走(▲ 是从上方滑下来 ⇒ 不减;▼ 是从下方
 * 升上来 ⇒ 不增),最后停在 scroll-margin-top 的 48px 上。返回第一处反向的帧,没有就 null。
 */
const DOCK = 48
const firstReversal = (frames, dir) => {
  const ys = frames.filter((f) => f.y != null)
  for (let i = 1; i < ys.length; i++) {
    const d = ys[i].y - ys[i - 1].y
    if (dir === 'up' ? d < -1 : d > 1) return { at: i, prev: ys[i - 1], cur: ys[i] }
  }
  return null
}
const fmtTrace = (frames) =>
  frames
    .filter((f, i) => i === 0 || f.st !== frames[i - 1].st || f.y !== frames[i - 1].y)
    .map((f) => `${f.t}ms st=${f.st} y=${f.y}`)
    .join(' | ')

await until(async () => (await geom()) !== null, { label: '小对话先起来' })

// ══════════════════════ 大对话:section 0 有 950 条 body ══════════════════════════
await switchTo('huge')
// 只等"挂出了任何一段":开在底部时手账皮的小段更高,窗口够不着 section 0 的尾巴(默认皮够得着)。
// GS-0 滚到中段时 section 0 一定挂着,那条前置判据照旧守。
await until(async () => await api(page, () => !!document.querySelector('.chat__log[data-focus-region="chat"] > .chat__section')), {
  timeout: 20_000,
  label: '大对话挂出第一段'
})
await until(
  async () => {
    const a = await geom()
    await sleep(150)
    const b = await geom()
    return a?.scrollHeight === b?.scrollHeight
  },
  { timeout: 5000, label: '大对话滚动高度收敛' }
)

await check(
  'GS-0',
  '前置条件:滚到 section 0 中段之后,section 1(下一轮)确实不在挂载窗口里',
  async () => {
    const g = await geom()
    const mid = Math.round((g.scrollHeight - g.clientHeight) * 0.5)
    await api(page, (y) => { document.querySelector('.chat__body').scrollTop = y }, mid)
    await sleep(300)
    ok(await secMounted(0), 'section 0 应该仍然挂着(我们就滚在它中段)')
    ok(
      !(await secMounted(1)),
      'section 1 这时候应该还没挂载——不然后面 ▼ 的跳转就测不出两段式起没起作用'
    )
    const label = await hudLabel()
    ok(parseIdx(label) === 0, `横条这时候应该指着第 1 问(section 0),实际读到 "${label}"`)
  }
)

await check(
  'GS-1',
  '★ 点「▼ 下一条提问」:目标 section 1 隔着几百行没挂载,也能跳过去(两段式生效)',
  async () => {
    const before = await geom()
    await clickHud('跳到下一条提问')
    // 粗调 scrollTop 是同步的,但挂载要等虚拟化窗口重算 + React 提交,给够帧数轮询的时间;
    // scrollIntoView 的 smooth 动画本身也要走几百毫秒。
    await until(async () => await secMounted(1), { timeout: 3000, label: '点▼之后 section 1 挂载出来' })
    await sleep(500) // 等 smooth scrollIntoView 动画走完、TurnHud 的 watchPark 心跳追上来
    const label = await hudLabel()
    ok(parseIdx(label) === 1, `点▼之后横条应该指向第 2 问(section 1),实际读到 "${label}"`)
    const after = await geom()
    // section 1 紧跟在 950 条 body 的 section 0 后面,该在展开后序列的 ~98% 处——落点应该
    // 明显比出发点(50%)更靠后,而且贴着整条内容的尾部附近(不是随便挪了几十像素那种小动作,
    // 是真的跨过了一大段没挂载的距离)。
    ok(after.top > before.top, `这一跳应该让 scrollTop 变大,实际从 ${before.top}px 到 ${after.top}px`)
    ok(
      after.top > after.scrollHeight * 0.85,
      `section 1 该落在内容尾部附近(~98%),实际 scrollTop ${after.top}px / scrollHeight ${after.scrollHeight}px`
    )
  }
)

await check(
  'GS-2',
  '★ 点「▲ 上一条提问」:从 section 1 跳回隔着几百行的 section 0,也能跳过去',
  async () => {
    await clickHud('跳到上一条提问')
    await until(async () => await secMounted(0), { timeout: 3000, label: '点▲之后 section 0 挂载出来' })
    await sleep(500)
    // 落点应该是 section 0 的开头(它的提问行)——不用 TurnHud 的 idx 判(scrollTop 落在
    // 接近 0 的地方时 HUD_TOP_QUIET 会把横条收起来,那是另一条独立契约,不在这里测),
    // 直接量 section 0 的提问行几何位置:应该贴在容器顶部附近(scroll-margin-top 对齐)。
    const rect = await api(page, () => {
      const box = document.querySelector('.chat__body')
      const sec = document.querySelector('.chat__log[data-focus-region="chat"] > .chat__section[data-sec="0"]')
      const user = sec?.querySelector('.msg--user')
      if (!box || !user) return null
      const b = box.getBoundingClientRect()
      const u = user.getBoundingClientRect()
      return { top: u.top - b.top }
    })
    ok(rect !== null, 'section 0 的提问行应该找得到')
    // scroll-margin-top:48px、停靠线附近还有 HUD_LEAD 一类偏移——不追求精确到像素,
    // 只守"确实落在容器顶部附近这个大致区域",和 chat-virtualize-cost-probe.mjs 的
    // CV-7 同一个精神(±一屏都不到的松散容差)。
    ok(rect.top >= -10 && rect.top < 200, `section 0 的提问行应该贴着容器顶部附近,实际偏移 ${rect?.top}px`)
  }
)


// ══════════════ 高行对话:真实行高远超估值,▲/▼ 的动画方向和落点(2026-12-22) ══════════════
await check('GS-4', '★ 高行会话点 ▲:提问头从上方滑进停靠线,全程不反向(不先落到下面再往下找)', async () => {
  await switchTo('tall')
  await until(async () => await api(page, () => !!document.querySelector('.chat__log[data-focus-region="chat"] > .chat__section')), {
    timeout: 20_000,
    label: '高行对话挂出第一段'
  })
  await until(
    async () => {
      const a = await geom()
      await sleep(200)
      const b = await geom()
      return a?.scrollHeight === b?.scrollHeight && a?.top === b?.top
    },
    { timeout: 8000, label: '高行对话滚动收敛' }
  )
  const idx = parseIdx(await hudLabel())
  ok(idx === TALL_SECTIONS - 1, `开在底部时横条应该指着最后一轮,实际 ${idx}`)
  ok(!(await secMounted(idx - 1)) || !(await api(page, (s) => !!document.querySelector(`.chat__section[data-sec="${s}"] .msg--user`), idx - 1)),
    '前置条件:上一轮的提问头这时不该挂着(否则走的是快路径,测不到两段式)')
  const frames = await traceJump('跳到上一条提问', idx - 1)
  const rev = firstReversal(frames, 'up')
  const last = frames[frames.length - 1]
  ok(frames.some((f) => f.y != null), `目标提问头始终没挂出来:${fmtTrace(frames)}`)
  ok(!rev, `提问头挂出来之后往反方向走了(${JSON.stringify(rev)}):${fmtTrace(frames)}`)
  ok(last.y != null && Math.abs(last.y - DOCK) <= 3, `最后应停在停靠线 ${DOCK}px,实际 ${last.y}:${fmtTrace(frames)}`)
})

await check('GS-5', '★ 高行会话点 ▼:提问头从下方升到停靠线,全程不反向', async () => {
  const idx = parseIdx(await hudLabel())
  const frames = await traceJump('跳到下一条提问', idx + 1)
  const rev = firstReversal(frames, 'down')
  const last = frames[frames.length - 1]
  ok(frames.some((f) => f.y != null), `目标提问头始终没挂出来:${fmtTrace(frames)}`)
  ok(!rev, `提问头挂出来之后往反方向走了(${JSON.stringify(rev)}):${fmtTrace(frames)}`)
  ok(last.y != null && Math.abs(last.y - DOCK) <= 3, `最后应停在停靠线 ${DOCK}px,实际 ${last.y}:${fmtTrace(frames)}`)
})

await check('GS-6', '★ 高行会话回到最后一轮后再点 ▲:同样不反向、落点准', async () => {
  const idx = parseIdx(await hudLabel())
  const frames = await traceJump('跳到上一条提问', idx - 1)
  const rev = firstReversal(frames, 'up')
  const last = frames[frames.length - 1]
  ok(!rev, `反向(${JSON.stringify(rev)}):${fmtTrace(frames)}`)
  ok(last.y != null && Math.abs(last.y - DOCK) <= 3, `落点 ${last.y}:${fmtTrace(frames)}`)
})

// ══════════════════ 中对话(阈值以下):非虚拟化,老的单步快路径不能被这次改动带崩 ══════
await check('GS-3', '阈值以下(未虚拟化):▼ 的单步快路径原样可用,没被两段式的新分支带崩', async () => {
  await switchTo('small')
  await until(async () => (await geom()) !== null, { label: '中对话先起来' })
  // 切标签回来这一刻可能还有"贴底"一类既有机制在异步收敛滚动位置(和这次改动无关,阶段 2
  // 验收就记过这条),先等它自己稳定,再设我们要的位置——不然设完立刻读,读到的可能是被那条
  // 异步逻辑事后覆盖过的值。
  await until(
    async () => {
      const a = await geom()
      await sleep(120)
      const b = await geom()
      return a?.top === b?.top
    },
    { timeout: 2000, label: '中对话滚动位置先稳下来' }
  )
  // 横条在 scrollTop < HUD_TOP_QUIET(24) 时不画(见 App.tsx 同名常量的头注)——滚到一个
  // 刚过这条线、但仍然停在第 1 问范围内的位置,横条才画得出来,▼ 按钮才有得点。设完之后
  // 再核一遍它真的停住了(不是设完又被别的逻辑弹回去)。
  await api(page, () => { document.querySelector('.chat__body').scrollTop = 40 })
  await sleep(200)
  const settled = await geom()
  ok(settled.top === 40, `设 scrollTop=40 之后应该停在那儿,实际 ${settled.top}px(可能被别的逻辑弹回去了)`)
  const label0 = await hudLabel()
  ok(parseIdx(label0) === 0, `起手应该停在第 1 问,实际读到 "${label0}"`)
  await clickHud('跳到下一条提问')
  // 等 smooth scrollIntoView 走完,别写死 400ms:手账皮行更高,同一跳要滚 952px(默认皮 566px),
  // 400ms 时还在半路。落点本身两套皮一样(段首在停靠线下 32px)。等不到就照常落到下面的断言上报红。
  await until(async () => parseIdx(await hudLabel()) === 1, { timeout: 3000, label: '点▼后横条换到第 2 问' }).catch(() => {})
  const label = await hudLabel()
  ok(parseIdx(label) === 1, `未虚拟化会话点▼应该跳到第 2 问,实际读到 "${label}"`)
})

await app.close()
report()
