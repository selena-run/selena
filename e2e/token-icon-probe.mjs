// 「tokens」这个词换成 IconTokens 的专项验收。
//
// 为什么非要真跑:这次改动**全部的风险都在对齐**上。svg 是替换元素、没有基线,
// 混在一行文字里怎么摆全看 CSS —— 而"图标和数字有没有对中"这件事,单测里的 jsdom
// 没有布局引擎,量出来的 getBoundingClientRect 全是 0,根本测不了。
//
// 判据不是"有没有这个 span",是**图标的垂直中线和数字的垂直中线差几个像素**。
//
// 状态栏要有内容得有 tab.usage —— 这里不 mock DOM,而是从主进程推一条真的 `usage`
// 事件(runId = tab id,见 App.tsx:1175),让 React 自己渲染出来,量的才是真链路。
//
// 跑法:node e2e/token-icon-probe.mjs

import { api, check, eq, group, launchApp, ok, pushAgentEvent, report, shot, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('用 IconTokens 替掉「tokens」这个词')

// 固定的 tab id —— 事件按 runId 找 tab,不定死就没法从外面推事件进去。
const TAB = 'e2e-token-tab'

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': {
      version: 1,
      activeTabId: TAB,
      tabs: [
        {
          id: TAB,
          title: '用量',
          model: '',
          effort: 'high',
          mode: 'edit',
          projectId: 'general',
          sessionId: null,
          log: []
        }
      ]
    }
  }
})
const page = M.page
await sleep(1400)

/** 图标中线 - 数字中线。>1px 就是肉眼看得出的歪。 */
const alignOf = (groupSel) =>
  api(page, (sel) => {
    const g = document.querySelector(sel)
    if (!g) return null
    const svg = g.querySelector('svg')
    if (!svg) return null
    // 数字是 <span> 里的裸文本节点 —— 用 Range 量它真实的字形盒子,
    // 不能量 <span> 自己(那是整组的盒子,永远和图标同高,量了等于没量)。
    const num = [...g.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim())
    if (!num) return null
    const r = document.createRange()
    r.selectNode(num)
    const s = svg.getBoundingClientRect()
    const t = r.getBoundingClientRect()
    return {
      delta: +(s.top + s.height / 2 - (t.top + t.height / 2)).toFixed(2),
      iconPx: Math.round(s.width),
      text: num.textContent.trim()
    }
  }, groupSel)

await pushAgentEvent(M.app, {
  kind: 'usage',
  runId: TAB,
  turnTokens: 12400,
  thinkingTokens: 1200,
  sessionTokens: 386000,
  turnCostUsd: 0.004,
  sessionCostUsd: 0.031,
  contextTokens: 42000
})
await sleep(500)

await check('T1', '状态栏:tokens 这个词没了,换成了图标', async () => {
  const r = await api(page, () => {
    const m = document.querySelector('.statusbar__meta')
    return m ? { text: m.textContent.replace(/\s+/g, ' ').trim(), icons: m.querySelectorAll('svg').length } : null
  })
  ok(r, '状态栏渲染出来了')
  eq(r.icons, 2, '两个用量各一枚图标')
  ok(!/tokens?/i.test(r.text), `不再出现「tokens」(实际:${r.text})`)
  ok(r.text.includes('本次') && r.text.includes('本会话'), `限定词还在(${r.text})`)
  ok(r.text.includes('12.4k') && r.text.includes('386k'), '两个数字都在')
})

await check('T2', '状态栏:图标和数字对中(这才是用户看得出的那件事)', async () => {
  const first = await alignOf('.statusbar__tok')
  ok(first, '找得到用量组')
  eq(first.text, '12.4k', '量的是本次那个数')
  eq(first.iconPx, 13, '图标 13px(比正文 16 小一档,配 12px 的字号)')
  ok(Math.abs(first.delta) <= 1, `图标中线与数字中线相差 ${first.delta}px(要 ≤1)`)
  await shot(page, 'token-icon-statusbar')
})

// 思考节点 —— 流式那条(msg__thinking-line)。
// ⚠️ 顺序有讲究:thinking-start 会把**当下**的 usage.thinkingTokens 记成这个节点的基线
//    (chat-log.ts:311 的 tokenStart),节点显示的是"从那以后又想了多少"。所以必须
//    先 start、再推一条 thinkingTokens 更大的 usage —— 反过来 delta 就是 0,
//    `item.tokens` 落成 0(falsy),那个 span 压根不渲染,看着就像"功能没做"。
await pushAgentEvent(M.app, { kind: 'thinking-start', runId: TAB })
await sleep(250)
await pushAgentEvent(M.app, {
  kind: 'usage',
  runId: TAB,
  turnTokens: 12400,
  thinkingTokens: 2400, // 基线 1200 + 1200 = 节点上显示 1.2k
  sessionTokens: 386000,
  turnCostUsd: 0.004,
  sessionCostUsd: 0.031
})
await sleep(1200) // CountUpTokens 是缓动的,等它落定

await check('T3', '思考节点:同样换掉了词,并且也对中', async () => {
  const r = await api(page, () => {
    const n = document.querySelector('.msg__thinking-tokens')
    return n ? { text: n.textContent.replace(/\s+/g, ' ').trim(), icons: n.querySelectorAll('svg').length } : null
  })
  if (!r) {
    // 思考节点是流式态才有 —— 事件序列没走出那个态时如实报出来,别静默跳过。
    ok(false, '没渲染出思考节点(检查 thinking-start / usage 的事件序列)')
    return
  }
  eq(r.icons, 1, '一枚图标')
  ok(!/tokens?/i.test(r.text), `不再出现「tokens」(实际:${r.text})`)
  const a = await alignOf('.msg__thinking-tokens')
  ok(a && Math.abs(a.delta) <= 1, `图标中线与数字中线相差 ${a?.delta}px(要 ≤1)`)
  await shot(page, 'token-icon-thinking')
})

// ⚠️ 量的是**思考节点**那枚图标,不是状态栏那枚 —— 这里换过一次(原来写的是
//    `.statusbar__tok svg rect`,那句从 T3 加进来之后就一直抛
//    「getComputedStyle: parameter 1 is not of type 'Element'」)。原因不在选择器写错:
//    T3 前推的 `thinking-start` 把这个 tab 置成 running,而 running 态的状态栏整条换成
//    「在做什么 · Ns」那一支(App.tsx:7657),`.statusbar__tok` 连同它的 svg **整个不在 DOM 里**,
//    querySelector 回 null,getComputedStyle(null) 当场抛。
//    两条路都行:把 running 停掉再量状态栏,或者就近量思考节点。选后者 —— T3 刚刚确认过
//    这个节点在场,不用再造一轮事件序列;而两处画的本来就是同一个 <IconTokens />,
//    "fill 跟不跟着文字走"这件事在哪一处量都一样。
const iconFill = () =>
  api(page, () => {
    const r = document.querySelector('.msg__thinking-tokens svg rect')
    return r ? getComputedStyle(r).fill : null
  })

await check('T4', '深色下图标跟着文字走(fill: currentColor,不是写死的颜色)', async () => {
  const light = await iconFill()
  ok(light, '找得到思考节点里那枚图标的 rect')
  await api(page, () => (document.documentElement.dataset.theme = 'dark'))
  await sleep(300)
  const dark = await iconFill()
  ok(light !== dark, `浅/深两套色不同(${light} → ${dark})`)
  await shot(page, 'token-icon-dark')
  await api(page, () => delete document.documentElement.dataset.theme)
})

await M.app.close()
report()
