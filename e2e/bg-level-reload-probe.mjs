// 「重载之后,在跑 / 后台还有活的对话全熄了」—— 真 CLI、真后台任务、真重载,在**真实应用**里验。
//
// 洞(2026-12-01 用户实测):更新后懒加载扑空 → 根错误边界 →「重新载入」,两条对话名下好几件
// 还在跑的后台活,从标签慢转、悬停提示、项目条「活跃」上同时消失。三处都只读渲染层的
// `Tab.bgTasks` / `Tab.running`,两样都不落盘;`bg-tasks` 成员不变 SDK 就不再发,`busy` 一轮只发
// 开跑那一条;`catchUp` 对同一个 webContents 的重载什么都不补。补法:hydrate 完问一次主进程
// `agent:live-levels`(run-busy.ts / bg-work.ts 一直在广播口旁听着记),落点在 live-levels.ts。
//
// ── 为什么非要真 CLI ─────────────────────────────────────────────────────────
// harness 的 pushAgentEvent 是 `wc.send` 直发,**绕过了主进程的 broadcast()** —— bg-work / run-busy
// 根本听不见它。拿它造一条 bg-tasks,重载后主进程快照是空的,这支永远红(或者反过来,在别的写法下
// 永远绿),跟被测代码无关。所以起一个**本机假网关**(同 live-prompts-reload-probe),回一段
// `Bash run_in_background` 的 tool_use,真 CLI 真起一个后台 `sleep 611`,真发
// `background_tasks_changed`,经真的 broadcast() 到两边。
//
// ── 判据 ────────────────────────────────────────────────────────────────────
// BL0 前提:后台那一档真亮了 —— 这一轮已经收工(只剩后台活),标签是 `.tab__loader--bg`、悬停文字里
//     有这件活的描述、项目条是 busy 点。
// BL0b 前提:主进程看门狗那一发补拍已经打过(见那一格的 ⚠️ —— 不先等它,BL1 不修也绿)。
// BL1 ★ 重载之后三处都回来了。不修的话这一格三条全红(重载后 SDK 不会因为界面换了就重发电平)。
// BL2 ★ 一轮**正在跑、但一声不吭**(网关把请求压住,没有任何流式事件能触发渲染层的自愈)时重载
//     → 标签是前台那一档转圈(`.tab__loader` 而非 `--bg`)。
//
// 变异验证(2026-12-01 真跑过):App.tsx hydrate 里补拉回来的电平不落地
// (`.then((levels) => void [levels, landLiveLevels])`)重新 build →
//   2/4:BL0、BL0b 绿,BL1、BL2 都是「等超时:重载后标签档位」。修好的 4/4。
//   没有 BL0b 那一格时,同一个变异体 BL1 是**绿**的(看门狗兜底,见那一格的 ⚠️)。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a sh -c 'node e2e/build-if-stale.mjs && node e2e/bg-level-reload-probe.mjs'

import { execFileSync } from 'child_process'
import { createServer } from 'http'
import { api, armPageSink, check, eq, has, launchApp, ok, report, sleep, until } from './harness.mjs'
import { defaultSeed, gatewayAccounts, projects } from './seeds.mjs'

const BG_MARK = 'E2E-BG-LEVEL'
const HOLD_MARK = 'E2E-HOLD-TURN'
/** 后台命令。数字是暗号:收尾按它 pkill,别和这台机器上别的 sleep 撞。 */
const BG_CMD = 'sleep 611'
const BG_DESC = 'E2E 后台睡一会儿'
const HOLD_MS = 25_000

/** 不经 shell 调 pkill:经 `sh -c` 的话 sh 自己的命令行里也有这串,会把自己打掉(踩过)。 */
const killBg = () => {
  try {
    execFileSync('pkill', ['-f', BG_CMD])
  } catch {
    /* 没有匹配的进程时退出码 1 —— 正常 */
  }
}
killBg()

// ── 本机假网关(Anthropic Messages API 的 SSE 形状,只够 CLI 走完一轮)────────────────────
let seq = 0
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  res.end()
}
const msgStart = () => [
  'message_start',
  {
    message: {
      id: `msg_e2e_${++seq}`,
      type: 'message',
      role: 'assistant',
      model: 'e2e-gateway-model',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 }
    }
  }
]
const textReply = (res, text) =>
  sse(res, [
    msgStart(),
    ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
    ['message_stop', {}]
  ])
const toolReply = (res, name, input) =>
  sse(res, [
    msgStart(),
    ['content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_e2e_${seq}`, name, input: {} } }],
    ['content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } }],
    ['message_stop', {}]
  ])

/** 压住的那一跳是什么时候打到网关的(BL2 要等它到了再重载;0 = 还没到)。放行时刻 = 它 + HOLD_MS。 */
let holdArrivedAt = 0
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let j = null
    try {
      j = JSON.parse(body)
    } catch {
      /* 非 JSON 的请求一律按下面的 404 / 'ok' 走 */
    }
    if (req.url?.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ input_tokens: 10 }))
    }
    if (!req.url?.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'e2e 假网关只认 /v1/messages' } }))
    }
    const msgs = Array.isArray(j?.messages) ? j.messages : []
    const last = msgs[msgs.length - 1]
    const tools = new Set((j?.tools ?? []).map((t) => t?.name))
    const hasResult = Array.isArray(last?.content) && last.content.some((b) => b?.type === 'tool_result')
    if (hasResult) return textReply(res, '好了,后台在跑。')
    // 认**最后出现**的那个暗号(第二轮的历史里还躺着第一轮的暗号);暗号不一定在最后一条消息里
    // (CLI 会在后面附一块环境上下文),所以对整份 messages 找 —— 同 live-prompts-reload-probe。
    const all = JSON.stringify(msgs)
    const bgAt = all.lastIndexOf(BG_MARK)
    const holdAt = all.lastIndexOf(HOLD_MARK)
    if (tools.has('Bash') && bgAt >= 0 && bgAt > holdAt)
      return toolReply(res, 'Bash', { command: BG_CMD, description: BG_DESC, run_in_background: true })
    if (holdAt >= 0 && holdAt > bgAt && tools.has('Bash')) {
      holdArrivedAt = Date.now()
      // 一个字节都不回,压满 HOLD_MS:这段时间里渲染层收不到任何「正在产出」的事件,自愈点不亮,
      // 标签转不转只看 hydrate 之后那次补拉。
      return void setTimeout(() => textReply(res, '压完了。'), HOLD_MS)
    }
    return textReply(res, 'ok')
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const gatewayUrl = `http://127.0.0.1:${server.address().port}`

// ── 应用 ─────────────────────────────────────────────────────────────────────
const P = projects()
const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'model-config.json': { ...defaultSeed()['model-config.json'], accountId: 'gateway' },
    'accounts.json': gatewayAccounts(gatewayUrl),
    'selena-state.json': {
      version: 1,
      tabs: [{ id: 't1', title: '后台跑点东西', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] }],
      activeTabId: 't1'
    }
  }
})

const TAB = '.tabbar .tab[data-flip="t1"]'
/** 标签此刻是哪一档:'bg' / 'run' / 'idle'。读 DOM 而不是状态 —— 用户看到的就是这个。 */
const tabState = () =>
  page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return '屏上没有 t1 这条标签'
    if (el.querySelector('.tab__loader--bg')) return 'bg'
    if (el.querySelector('.tab__loader')) return 'run'
    return 'idle'
  }, TAB)
const tabHint = () => page.evaluate((sel) => document.querySelector(sel)?.getAttribute('aria-description') ?? '', TAB)
const projBusy = () => page.locator('.ptabs__dot--busy').count()

async function reload() {
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await page.waitForSelector(TAB, { timeout: 15_000 })
  await armPageSink(page)
}
/** 先等到 want,再连读 6 次(间隔 250ms)都是它才算稳。 */
async function stable(read, want, label) {
  await until(async () => JSON.stringify(await read()) === JSON.stringify(want), { timeout: 10_000, label })
  for (let i = 0; i < 6; i++) {
    await sleep(250)
    eq(await read(), want, `${label}(第 ${i + 1} 次复读)`)
  }
}

await api(page, () => window.api.model.setToken('e2e-fake-token'))
// 全放行:后台 `sleep` 万一被判成要问的那一档,这支就卡在一张没人点的卡上。按 tabId 记、不要活会话。
await api(page, () => window.api.agent.setAllowAll('t1', true))

try {
  await check('BL0', '前提:真后台任务亮起来了 —— 这一轮收工后标签是后台档、悬停有描述、项目条 busy', async () => {
    await api(page, (m) => window.api.agent.send('t1', `${m} 在后台跑个命令`, { projectId: 'pA' }), BG_MARK)
    await until(async () => (await tabState()) === 'bg', { timeout: 60_000, label: '标签进入后台档(这一轮收工 + bg-tasks 非空)' })
    await stable(tabState, 'bg', '收工后标签档位')
    has(await tabHint(), BG_DESC, '悬停文字里列出这件后台活')
    ok((await projBusy()) > 0, '项目条上有 busy 点')
  })

  // ⚠️ 这一格是 BL1 有没有分辨力的命门,别删。主进程有一把 bg-resync 看门狗(agent-bg-resync.ts):
  //    主循环闲着、后台有活、静默满 60s(加速档 3s)就 `reinitialize()` 补拍一次,CLI 回一份快照 ——
  //    重载**之后**那一发会顺手把熄掉的标签点亮,于是不修也绿(变异体实测:注掉补拉,BL1 照样绿、
  //    用时从 1.7s 拉到 3.0s,多出来的就是等那一发)。但它**每个静默期只打一发**,下一次 `busy:true`
  //    才续额度。用户 2026-12-01 那次重载离 bg-tasks 已经两分钟,那一发早打过了 —— 所以这里先等它
  //    打完(t1 收到第二份 bg-tasks = 补拍回来的那份),再重载,复现的才是现场那个状态。
  await check('BL0b', '前提:看门狗那一发已经打过(补拍快照到了),重载之后不会再有人替补拉兜底', async () => {
    const bgFrames = () => page.evaluate(() => window.__evs.filter((e) => e.kind === 'bg-tasks' && e.runId === 't1').length)
    await until(async () => (await bgFrames()) >= 2, { timeout: 20_000, label: 't1 收到补拍回来的第二份 bg-tasks' })
    eq(await tabState(), 'bg', '补拍之后标签仍是后台档')
  })

  await check('BL1', '★ 重载之后:标签仍是后台档、悬停仍列出这件活、项目条仍是 busy', async () => {
    await reload()
    await stable(tabState, 'bg', '重载后标签档位')
    has(await tabHint(), BG_DESC, '重载后悬停文字里列出这件后台活')
    ok((await projBusy()) > 0, '重载后项目条上有 busy 点')
  })

  await check('BL2', '★ 一轮正在跑但一声不吭(网关压住)时重载 → 标签是前台转圈', async () => {
    holdArrivedAt = 0
    await api(page, (m) => window.api.agent.send('t1', `${m} 想一会儿`, { projectId: 'pA' }), HOLD_MARK)
    await until(() => holdArrivedAt > 0, { timeout: 30_000, label: '压住的那一跳打到了网关' })
    await until(async () => (await tabState()) === 'run', { timeout: 10_000, label: '重载前标签是前台档' })
    await reload()
    // 必须赶在网关放行(HOLD_MS)之前读完:放行之后的 text_delta 会让渲染层自愈,那时再绿不说明问题。
    await stable(tabState, 'run', '重载后标签档位')
    const used = Date.now() - holdArrivedAt
    ok(used < HOLD_MS - 2_000, `读数赶在网关放行之前(压住后第 ${used}ms 读完,放行在第 ${HOLD_MS}ms)`)
  })
} finally {
  killBg()
}

await app.close()
server.close()
process.exit(report() ? 0 : 1)
