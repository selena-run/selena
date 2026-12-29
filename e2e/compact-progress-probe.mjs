// 「正在整理记忆… ▓▓▒▒ 43%」那根进度条的验收。
//
// 为什么非要真跑(单测已经把两头都钉住了,这里守的是**中间那一段**):
//  · 事件要从主进程穿过 **preload 的类型守卫**才到得了渲染层,而那道守卫认的是
//    `AGENT_EVENT_KINDS`(shared/agent-events.ts 那张穷尽表)。漏登记一个 kind 的后果是
//    事件被**静默丢掉** —— 编译过、单测全绿、界面上什么都不发生,没有任何一处会报错。
//    这条链只有真跑一次才走得到。
//  · 条子是**按时间自己爬**的(压缩期间 SDK 不上报进度,见 shared/compact-progress),
//    "它真的在动"这件事 jsdom 量不了:那边没有布局引擎,宽度全是 0。这里量真实像素。
//
// 不去真触发一次压缩:那要先把上下文喂到 150K+(烧 token、要网络,而且什么时候压由 CLI 定)。
// 推事件的路子和 token-icon-probe 一样 —— 主进程本来就是这么推的,渲染层无从分辨。
//
// 跑法:node e2e/compact-progress-probe.mjs

import { api, check, eq, group, launchApp, ok, pushAgentEvent, report, shot, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('整理记忆的进度条')

// 固定的 tab id —— 事件按 runId 找 tab,不定死就没法从外面推事件进去。
const TAB = 'e2e-compact-tab'

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': {
      version: 1,
      activeTabId: TAB,
      tabs: [
        {
          id: TAB,
          title: '整理记忆',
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

/** 状态栏此刻的样子:那句话、条子的真实像素宽、百分比读数。 */
const bar = () =>
  api(page, () => {
    const s = document.querySelector('.statusbar')
    if (!s) return null
    const b = s.querySelector('.statusbar__bar')
    const f = s.querySelector('.statusbar__fill')
    return {
      text: s.textContent.replace(/\s+/g, ' ').trim(),
      // 量 fill 的**渲染宽度**而不是它的 style.width —— 后者只证明我们写了个数进去,
      // 证不了这根条子在屏幕上真的有宽度(父级 flex 把它压没了照样是 "43%")。
      trackPx: b ? +b.getBoundingClientRect().width.toFixed(1) : null,
      fillPx: f ? +f.getBoundingClientRect().width.toFixed(1) : null,
      valuenow: b ? Number(b.getAttribute('aria-valuenow')) : null,
      role: b ? b.getAttribute('role') : null
    }
  })

// 一轮跑起来了(busy),然后 CLI 报「开始压缩」。真实序列就是这两条。
await pushAgentEvent(M.app, { kind: 'busy', runId: TAB, busy: true })
await sleep(200)
await pushAgentEvent(M.app, { kind: 'compacting', runId: TAB, active: true })
await sleep(700)

await check('C1', '开始整理 → 状态栏改口,不再说「思考中」', async () => {
  const r = await bar()
  ok(r, '状态栏渲染出来了')
  ok(r.text.includes('正在整理记忆'), `应说明在整理记忆(实际:${r.text})`)
  // ★ 这一条才是用户报的那个体验:压缩要跑几十秒,期间界面只说「AI 正在思考…」,
  //   而她其实在读整段历史写摘要,人只会以为卡死了。
  ok(!r.text.includes('正在思考'), `不该再显示「思考中」那一支(实际:${r.text})`)
  eq(r.role, 'progressbar', '条子有 progressbar 语义(读屏软件念得到)')
  ok(r.trackPx > 0, `条子在屏幕上真有宽度(${r.trackPx}px)`)
  await shot(page, 'compact-progress-start')
})

await check('C2', '条子自己在爬(时间估计 —— 压缩期间 SDK 一条消息都不发)', async () => {
  const a = await bar()
  await sleep(3000)
  const b = await bar()
  ok(b.valuenow > a.valuenow, `读数要往前走(${a.valuenow}% → ${b.valuenow}%)`)
  ok(b.fillPx > a.fillPx, `填充也要跟着变宽(${a.fillPx}px → ${b.fillPx}px)`)
  // 曲线按 eta 标定(默认 150s = 实测 p50,见 shared/compact-progress):3 秒挪不了几个点。
  // 爬太快说明有人把 eta 改小了或改成了线性,那样它会早早顶到 95% 停住 ——
  // 而"停住的条子"正是这个功能要消灭的东西。
  ok(b.valuenow - a.valuenow <= 10, `3 秒内不该窜太多(实际 +${b.valuenow - a.valuenow}%)`)
  await shot(page, 'compact-progress-mid')
})

// 压完了。真实序列:compacting:false → busy:false(reason:compact),顺序见 agent-translate。
const beforeDone = await bar()
await pushAgentEvent(M.app, { kind: 'compacting', runId: TAB, active: false })
await pushAgentEvent(M.app, { kind: 'busy', runId: TAB, busy: false, reason: 'compact' })

// 收工之后连着采样,直到条子从 DOM 上下去(或 2 秒兜底)。两段验收都读这一串:
// 停留期里它得先涨满 100%(C3),停留期一过才准消失(C4)。
const frames = []
const t0 = Date.now()
for (;;) {
  const r = await bar()
  const at = Date.now() - t0
  frames.push({ at, ...(r ?? { trackPx: null, fillPx: null, valuenow: null, text: '' }) })
  if (r === null || r.trackPx === null || at > 2000) break
  await sleep(60)
}
const alive = frames.filter((f) => f.trackPx !== null)
const trace = frames.map((f) => `${f.at}ms:${f.trackPx === null ? '—' : `${f.valuenow}%/${f.fillPx}px`}`).join(' ')

// 系统开了「减弱动态效果」时 Chromium 会把 CSS transition 掐掉,填充是瞬间到位的 ——
// 那不是回归,所以中间态那一条要认这个前提(读数和"停留一下"仍然照验)。
const reducedMotion = await api(page, () => matchMedia('(prefers-reduced-motion: reduce)').matches)

await check('C3', '整理完 → 先涨满 100%,不是直接摘掉', async () => {
  ok(alive.length > 0, `收工那一刻条子该还在(采样:${trace})`)
  // 头几帧可能还是**旧状态** —— pushAgentEvent 返回时那条事件才刚进 IPC,渲染层还没画
  // (实测第 1 帧仍读压缩中的 5%,第 2 帧 63ms 才翻成 100%)。所以找第一个推满的帧,
  // 再要求它来得够早;拿 alive[0] 直接断言就是在赌调度。
  const first = alive.find((f) => f.valuenow === 100)
  const last = alive[alive.length - 1]
  ok(first, `读数要推满 100%(采样:${trace})`)
  ok(first.at < 300, `而且是收工后立刻推满(${first.at}ms 才到,采样:${trace})`)
  ok(first.text.includes('记忆整理好了'), `文案换成收工那句(实际:「${first.text}」)`)
  ok(!first.text.includes('正在整理记忆'), `不该还说在整理(实际:「${first.text}」)`)
  // 真的**涨**过去:最后一帧的填充铺满整条轨道。beforeDone 是压缩中的落点(90% 上下),
  // 它证明这一段不是本来就满的。
  ok(beforeDone.fillPx < beforeDone.trackPx - 1, `压缩中本来没满(${beforeDone.fillPx}/${beforeDone.trackPx}px)`)
  ok(last.fillPx >= last.trackPx - 1, `停留期结束前填充要铺满(${last.fillPx}/${last.trackPx}px)`)
  if (!reducedMotion) {
    // 中间态:CSS 那句 `transition: width .5s linear` 在跑,所以头一帧应当**还在路上**。
    // 少了它就是"读数跳 100 但宽度瞬移",观感和以前的直接摘掉没差别。
    ok(first.fillPx < first.trackPx - 1, `头一帧应还在涨(${first.fillPx}/${first.trackPx}px,采样:${trace})`)
  }
  await shot(page, 'compact-progress-done-full')
})

await check('C4', '停留一下之后 → 条子整个收掉,不留一根停在那儿的', async () => {
  const gone = frames.find((f) => f.trackPx === null)
  ok(gone, `2 秒内条子该下去(采样:${trace})`)
  ok(!gone.text.includes('记忆整理好了'), `那句话也该收掉(实际:「${gone.text}」)`)
  // 下界守的正是"别直接摘掉":一收到收工信号就消失的话,这里会落在 0–100ms。
  ok(gone.at >= 400, `不该秒消失(${gone.at}ms 就没了,采样:${trace})`)
  await shot(page, 'compact-progress-done')
})

await M.app.close()
report()
