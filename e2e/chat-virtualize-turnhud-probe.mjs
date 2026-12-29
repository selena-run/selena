// 阶段 3(聊天虚拟滚动)—— TurnHud 停靠线改用虚拟化引擎的偏移量模型之后的真机验收。
//
// 设计文档 阶段 2 上线时明确把 TurnHud 停靠线的
// 准确度排除在验收范围外("超阈值会话上允许不准",见 chat-virtualize-cost-probe.mjs 的 ⑤)。
// 阶段 3 把这条补上:App.tsx 里 `chatVirtualSnapshots` 那张表由活跃且过阈值的 `<ChatTimeline>`
// 发布"像素前缀和 + 每个 section 的起始行下标",TurnHud 优先用它算(`sectionAtOffset`,见
// chat-rows.ts),不再要求每个 section 都是真实 DOM 节点。
//
// 这支探针要证的不是"性能变好"(那是 cost-probe 的活),是**正确性**——具体是这一条:
//
//   旧算法对 `log.querySelectorAll(':scope > .chat__section')` 做二分,虚拟滚动开启后这个
//   NodeList 只是**窗口内已挂载**的子集,二分返回的 `hit` 是这个子集里的**相对位置**
//   (0..挂载数-1),但调用方拿它直接当**绝对** section 下标去查 `sections[idx]`——会话一长、
//   挂载数远小于总轮数,旧算法在深处滚动时报出来的轮次会被死死摁在"挂载数"这个天花板以内,
//   和真实所在的轮次对不上。阶段 3 的修法(对前缀和数组二分,不依赖谁挂没挂载)天然不受这个
//   天花板限制——TH-1 就是直接量这件事:深处滚动时,报出来的轮次下标必须**大于**当前挂载的
//   section 数,这是区分"修好了"和"还是老算法"的关键判据,不是间接推论。
//
// 同时守住两条既有契约,证明这次改造没有把它们带坏:
//   ① 会话开头(scrollTop < HUD_TOP_QUIET)横条仍然不画——虚拟化开着的时候也一样。
//   ② 阈值以下的会话(没有走 `chatVirtualSnapshots` 分支)老的 rect 二分分支原样保留、
//      结果和一份独立算出来的几何 oracle 对得上——这是"新分支只是多加一条 if,没有动旧代码"
//      的直接证据,不是看 diff 猜的。
//
//   ③ TH-5(2026-12-09):偏移量分支和几何 oracle 在**段首正好压线**的位置也对得上。前缀和从
//      第 0 行起算、停靠线从滚动区 padding-top 起算,中间差的那一截(手账皮 .chat__log 的
//      padding-top 20)以前被当成 0,TH-1/TH-2 那种松判据看不出来。带 --skin=<手账皮的 id> 跑才有这一截。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/chat-virtualize-turnhud-probe.mjs [--skin=<皮 id>]

import { launchApp, api, group, check, report, ok, until, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('#1 阶段3 —— TurnHud 停靠线用偏移量模型算,不再要求 section 已挂载')

// HUD_LEAD 抄自 App.tsx 的同名常量——这里是故意抄的,不是偷懒:TH-3(旧路径回归)要独立
// 重算一遍老算法的结果去对比,抄错了这条测试才会显出问题(常量改了这里也得跟着改,和
// App.tsx 头注里"这几个数字互相锁着"是同一件事)。
const HUD_LEAD = 40
const SKIN = (process.argv.find((a) => a.startsWith('--skin=')) ?? '--skin=').slice(7) || undefined

// ── 合成两条历史:一条过阈值(走新的偏移量分支),一条不过阈值(走老的 rect 分支) ──────
// 每一轮的提问都以「第 N 问」开头且不换行、不超 40 字(HUD_SUMMARY_MAX),不会被 hudClip
// 截断丢字——这样横条上 `.turnhud__label` 的文本能唯一还原出 TurnHud 认为"现在第几轮"。
const buildLog = (sections, bodyPerSection) => {
  const log = []
  let n = 1
  for (let s = 1; s <= sections; s++) {
    log.push({ id: n++, kind: 'user', text: `第 ${s} 问:处理一下第 ${s} 项,顺带看看有没有连带影响。` })
    for (let b = 0; b < bodyPerSection; b++) {
      log.push({ id: n++, kind: 'assistant', text: `第 ${s} 轮第 ${b} 段说明,交代这一步做了什么。`.repeat(4) })
    }
  }
  return log
}

const HUGE_SECTIONS = 40
const HUGE_BODY = 30
const hugeLog = buildLog(HUGE_SECTIONS, HUGE_BODY)
const HUGE_TOTAL_ROWS = HUGE_SECTIONS + HUGE_SECTIONS * HUGE_BODY // 展开后行数,阈值判据同款口径
console.log(
  `  \x1b[2m(大对话:${HUGE_SECTIONS} 轮 × ${HUGE_BODY} body/轮,展开后 ${HUGE_TOTAL_ROWS} 行 > CHAT_VIRTUALIZE_MIN=900 → 走偏移量分支)\x1b[0m`
)

const MED_SECTIONS = 8
const MED_BODY = 15
const medLog = buildLog(MED_SECTIONS, MED_BODY)
const MED_TOTAL_ROWS = MED_SECTIONS + MED_SECTIONS * MED_BODY
console.log(
  `  \x1b[2m(中对话:${MED_SECTIONS} 轮 × ${MED_BODY} body/轮,展开后 ${MED_TOTAL_ROWS} 行 < 900 → 走老的 rect 二分分支)\x1b[0m`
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

const smallLog = [
  { id: 1, kind: 'user', text: '随便问一句' },
  { id: 2, kind: 'assistant', text: '随便答一句。' }
]

const TABS = [mkTab('small', '小对话', smallLog), mkTab('huge', '大对话', hugeLog), mkTab('med', '中对话', medLog)]

const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 'small', ...(SKIN ? { skinId: SKIN, theme: 'light' } : {}) }
  }
})

/** 点标签(点标题,别点到 ×)—— 借 `data-flip={t.id}` 当稳定选择器,和 cost-probe 同款写法。 */
const switchTo = (id) => page.click(`.pane--chat .tabbar .tab[data-flip="${id}"] .tab__title`)

/** `.chat__body` 的滚动几何。 */
const geom = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    if (!el) return null
    return { top: Math.round(el.scrollTop), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })

/** 挂在 DOM 里、活跃的那份 `.chat__log` 底下的 section 数(不看 display:none 的常驻标签页)。 */
const mountedSectionCount = () =>
  api(page, () => document.querySelectorAll('.chat__log[data-focus-region="chat"] > .chat__section').length)

/** 横条这一刻显示的摘要文本;没有横条(idx===null)时是 null。 */
const hudLabel = () =>
  api(page, () => document.querySelector('.turnhud .turnhud__sum .turnhud__label')?.textContent ?? null)

/** 从「第 N 问...」的摘要文本里还原出 TurnHud 认为的 section 下标(0-based)。 */
const parseIdx = (label) => {
  if (!label) return null
  const m = label.match(/第\s*(\d+)\s*问/)
  return m ? Number(m[1]) - 1 : null
}

/** 把 `.chat__body` 滚到 `frac`(0~1)那个高度,等一拍 watchPark 的 rAF 心跳追上来。 */
const scrollToFrac = async (frac) => {
  const g = await geom()
  const target = Math.round((g.scrollHeight - g.clientHeight) * frac)
  await api(page, (y) => { document.querySelector('.chat__body').scrollTop = y }, target)
  await sleep(300)
  return target
}

await until(async () => (await mountedSectionCount()) >= 0, { label: '小对话先起来' })

// ══════════════════════ 大对话:走偏移量分支 ══════════════════════════════════════
await switchTo('huge')
await until(async () => (await mountedSectionCount()) > 0, { timeout: 20_000, label: '大对话先挂出一些 section' })
// 等测量 → 回写高度 → 重算前缀和这个闭环收敛(和 cost-probe 同款判据:scrollHeight 不再变)。
await until(
  async () => {
    const a = await geom()
    await sleep(150)
    const b = await geom()
    return a?.scrollHeight === b?.scrollHeight
  },
  { timeout: 5000, label: '大对话滚动高度收敛' }
)

await check('TH-0', '会话开头(scrollTop=0)横条不画——虚拟化开着也一样(HUD_TOP_QUIET)', async () => {
  await api(page, () => { document.querySelector('.chat__body').scrollTop = 0 })
  await sleep(250)
  const label = await hudLabel()
  ok(label === null, `scrollTop=0 时横条应不画,实际读到 "${label}"`)
})

await check(
  'TH-1',
  '★ 深处滚动:报出来的轮次下标 > 当前挂载的 section 数——区分"修好了"和"还在用挂载位置当绝对下标"的关键判据',
  async () => {
    await scrollToFrac(0.85)
    await until(async () => (await hudLabel()) !== null, { timeout: 3000, label: '深处滚动后横条画出来' })
    const label = await hudLabel()
    const idx = parseIdx(label)
    const mounted = await mountedSectionCount()
    ok(idx !== null, `没能从横条文本 "${label}" 解出轮次下标`)
    ok(
      mounted < HUGE_SECTIONS * 0.5,
      `这一步的前提是"挂载数远小于总轮数"——挂载数 ${mounted}/总轮数 ${HUGE_SECTIONS},不满足就测不出旧 bug`
    )
    ok(
      idx > mounted - 1,
      `报出来的轮次下标(${idx})应该大于挂载数(${mounted})减一——如果 idx <= 挂载数-1,` +
        `说明算法仍然是"把挂载子集里的相对位置当绝对下标用"那套旧 bug`
    )
    // 顺带核一下量级对不对——滚到 85% 处,报出来的轮次也该在后半段附近(宽松容差,
    // 不同 section 高度不完全一致,这里不追求精确匹配)。
    ok(
      idx >= HUGE_SECTIONS * 0.6,
      `滚到 85% 处,报出来的轮次(${idx})该落在后半段附近(总轮数 ${HUGE_SECTIONS}),实际偏低`
    )
  }
)

await check('TH-2', '横条下标随滚动位置单调不减,且首尾跨度覆盖大半个会话(松散的线性对照)', async () => {
  const fracs = [0.1, 0.35, 0.6, 0.9]
  const idxs = []
  for (const f of fracs) {
    await scrollToFrac(f)
    await until(async () => (await hudLabel()) !== null, { timeout: 3000, label: `滚到 ${f} 处横条画出来` })
    idxs.push(parseIdx(await hudLabel()))
  }
  for (let i = 1; i < idxs.length; i++) {
    ok(idxs[i] >= idxs[i - 1], `下标应单调不减,实际 ${idxs.join(' → ')}`)
  }
  ok(
    idxs[idxs.length - 1] - idxs[0] >= HUGE_SECTIONS * 0.4,
    `首尾跨度应覆盖大半个会话(总轮数 ${HUGE_SECTIONS}),实际 ${idxs[0]} → ${idxs[idxs.length - 1]}`
  )
})

await check(
  'TH-5',
  '★ 段首压线 ±4/±12px:偏移量分支和几何 oracle 逐点一致(第 0 行离停靠线那一截要算进去)',
  async () => {
    await scrollToFrac(0.5)
    await until(async () => (await hudLabel()) !== null, { timeout: 3000, label: '滚到中间横条画出来' })
    // 几何 oracle:挂载着的段里,段首已经越过 line + HUD_LEAD 的最后一段(data-sec 是绝对下标)
    const oracle = () =>
      api(page, (lead) => {
        const root = document.querySelector('.chat__body')
        const log = root.querySelector('.chat__log[data-focus-region="chat"]')
        const line = root.getBoundingClientRect().top + (parseFloat(getComputedStyle(root).paddingTop) || 0)
        let hit = null
        for (const s of log.querySelectorAll(':scope > .chat__section'))
          if (s.getBoundingClientRect().top < line + lead) hit = Number(s.dataset.sec)
        return hit
      }, HUD_LEAD)
    // 把某一段的段首摆到停靠线 + d 处
    const park = (sec, d) =>
      api(
        page,
        ([sec, d, lead]) => {
          const root = document.querySelector('.chat__body')
          const s = root.querySelector(`.chat__log[data-focus-region="chat"] > .chat__section[data-sec="${sec}"]`)
          if (!s) return false
          const line = root.getBoundingClientRect().top + (parseFloat(getComputedStyle(root).paddingTop) || 0)
          root.scrollTop += s.getBoundingClientRect().top - (line + lead + d)
          return true
        },
        [sec, d, HUD_LEAD]
      )
    const mid = await api(page, () => {
      const secs = [...document.querySelectorAll('.chat__log[data-focus-region="chat"] > .chat__section')]
      return Number(secs[secs.length >> 1].dataset.sec)
    })
    // 一段 30 块很高,下一段常常不在窗口里:先按半屏往那边滚,直到它挂出来
    const bring = async (sec) => {
      for (let i = 0; i < 40; i++) {
        const where = await api(page, (sec) => {
          const root = document.querySelector('.chat__body')
          const secs = [...root.querySelectorAll('.chat__log[data-focus-region="chat"] > .chat__section')].map((x) => Number(x.dataset.sec))
          if (secs.includes(sec)) return 0
          const dir = sec > Math.max(...secs) ? 1 : -1
          root.scrollTop += dir * root.clientHeight * 0.6
          return dir
        }, sec)
        if (where === 0) return true
        await sleep(120)
      }
      return false
    }
    const bad = []
    for (const sec of [mid, mid + 1]) {
      for (const d of [-12, -4, 4, 12]) {
        ok(await bring(sec), `第 ${sec} 段滚不进窗口`)
        ok(await park(sec, d), `第 ${sec} 段没挂载,摆不了位置`)
        await sleep(250)
        await park(sec, d) // 开窗换页后几何会挪一点,再摆一次
        await sleep(250)
        const got = parseIdx(await hudLabel())
        const want = await oracle()
        if (got !== want) bad.push(`第 ${sec} 段段首在线${d < 0 ? '上' : '下'} ${Math.abs(d)}px:横条 ${got},oracle ${want}`)
      }
    }
    ok(bad.length === 0, `偏移量分支和几何不一致(${SKIN ?? '默认皮'}):\n      ${bad.join('\n      ')}`)
  }
)

// ══════════════════════ 中对话:走老的 rect 二分分支(回归) ═══════════════════════
await switchTo('med')
await until(async () => (await mountedSectionCount()) === MED_SECTIONS, {
  timeout: 5000,
  label: '中对话没过阈值,应该全量挂载'
})

await check('TH-3', '会话开头(scrollTop=0)横条不画——阈值以下(老分支)同一条契约', async () => {
  await api(page, () => { document.querySelector('.chat__body').scrollTop = 0 })
  await sleep(250)
  const label = await hudLabel()
  ok(label === null, `scrollTop=0 时横条应不画,实际读到 "${label}"`)
})

await check(
  'TH-4',
  '★ 阈值以下:横条下标和一份独立算出来的几何 oracle 对得上——证明新分支没有动老代码',
  async () => {
    await scrollToFrac(0.5)
    await until(async () => (await hudLabel()) !== null, { timeout: 3000, label: '中对话滚到中间横条画出来' })
    const label = await hudLabel()
    const idx = parseIdx(label)
    // 独立重算一遍 TurnHud 老分支自己的算法(对 `.chat__section` 的 rect 二分)——不复用
    // App.tsx 的任何函数,纯粹从 DOM geometry 现场量,和被测代码没有共享实现。
    const oracle = await api(page, (lead) => {
      const root = document.querySelector('.chat__body')
      const log = root.querySelector('.chat__log[data-focus-region="chat"]')
      const secs = Array.from(log.querySelectorAll(':scope > .chat__section'))
      const rootRect = root.getBoundingClientRect()
      const paddingTop = parseFloat(getComputedStyle(root).paddingTop) || 0
      const line = rootRect.top + paddingTop
      const probe = line + lead
      let hit = -1
      for (let i = 0; i < secs.length; i++) {
        if (secs[i].getBoundingClientRect().top < probe) hit = i
      }
      return hit < 0 ? null : hit
    }, HUD_LEAD)
    ok(idx === oracle, `横条报的下标(${idx})应等于独立几何 oracle 算出来的(${oracle})`)
  }
)

await app.close()
report()
