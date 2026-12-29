// S3「Dock 角标指向重开窗口看不到的卡」—— 真卡、真重载、真答,在**真实应用**里验。
//
// 洞(2026-11-07 交叉复核):Dock = 🔔 + 主进程 pending 表里在等你的对话数(main/dock-badge.ts)。
// 可三种卡只在 park() 那一下 broadcast 一次;卡不落盘(toPersistedTab 不存 perms/asks/plan),
// catchUp 只补 agent:event,渲染层也没有地方去拉。于是重开窗口 / 重载之后,Dock 说「1 在等你」,
// 屏上一张卡都没有 —— agent 停在那儿等一个永远看不见的问题。会被误读的计数比没有计数更坏。
// 补法:新渲染层 hydrate 完问一次 `agent:live-prompts`,按 requestId 幂等落到 tabs 上
// (renderer/live-prompts.ts;主进程那条在 agent-ipc.ts)。
//
// ── 卡为什么必须是真的 ───────────────────────────────────────────────────────
// harness 的 pushPermission 是**合成**卡:直接 webContents.send,主进程 pending 表里没有它。
// 这支要验的恰恰是「pending 表里有、屏上没有」,合成卡在这里一律假绿(重载后补拉回来是空的,
// 而 Dock 那一半也不会亮)。所以起一个**本机假网关**(127.0.0.1 随机端口,不发任何真模型请求):
// 种一个 kind:'gateway' 的账号指过来,真 CLI 子进程就会打到这儿;网关回一段 tool_use,CLI 走到
// canUseTool → 真 park → 真 pending。
//   · 权限卡用 `rm -rf ./e2e-live-prompt-dir`:删目录是 shouldForceAsk 那一档,一定弹卡。
//     (`touch` 之类会被自动放行,一张卡都不出 —— 原型阶段踩过。)目录本来就不存在,cwd 是
//     seeds.projects() 建的临时目录;这里点的是「拒绝」,命令根本不会跑。
//   · 澄清卡用 AskUserQuestion:agent.ts 的 canUseTool 把它转给 requestAnswer → park(CH.agent.question)。
//
// ── 判据 ────────────────────────────────────────────────────────────────────
// LP0 前提:卡是真的 —— Dock 写成了 1(只有 pending 表里有它才会亮,合成卡不会)。
// LP1 重载后卡回来了、只有一张、就是原来那张,Dock 仍是 1(角标和屏对得上)。
//     「只有一张」读的是渲染层**状态**(时间线组件的 props.perms,就是 tab.perms 原样),不是数 DOM:
//     同 requestId 的重复项在 DOM 上本来就只画队首一张(permBatch 不合并 Bash / 红线项),答掉时
//     answerPerm 按 requestId 一起滤掉 —— 数 DOM 永远是 1,判不出重复。
// LP2 同一张卡再被广播一次(park 的轮询补投 / 往返途中那次广播就长这样)→ 状态里仍是一份。
// LP3 能答:点「拒绝」→ 卡消失、Dock 回 0(pending 表清了 = 主进程真收到并认了这次答复),
//     而且 CLI 拿到了决定(网关收到了带 tool_result 的下一跳)。
// LP4/LP5 澄清卡同一套:重载后回来、只有一份;选一个选项点「完成」,CLI 拿到的答案里有那个选项。
//
// ⚠️ 不靠 sleep 判「没有第二张」:先 until 等到值出现,再连读几次确认它稳住(stable)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/live-prompts-reload-probe.mjs

import { createServer } from 'http'
import { api, armPageSink, check, eq, has, launchApp, ok, report, sleep, until } from './harness.mjs'
import { defaultSeed, gatewayAccounts, projects } from './seeds.mjs'

// ── 本机假网关(Anthropic Messages API 的 SSE 形状,只够 CLI 走完一轮)────────────────────
const PERM_MARK = 'E2E-LIVE-PERM'
const ASK_MARK = 'E2E-LIVE-ASK'
const ASK_PICK = '只删 build'
/** 每一跳带回来的 tool_result 正文 —— 「CLI 拿到了决定」看这里。 */
const toolResults = []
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
const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => (typeof b?.text === 'string' ? b.text : textOf(b?.content))).join('\n') : ''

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
    const results = Array.isArray(last?.content) ? last.content.filter((b) => b?.type === 'tool_result') : []
    if (results.length) {
      for (const r of results) toolResults.push(textOf(r.content))
      return textReply(res, '好了。')
    }
    // 认**最后出现**的那个暗号:第二轮的历史里还躺着第一轮的暗号。⚠️ 不能只看最后一条消息 ——
    // 第一轮那一跳的最后一条是 CLI 附的「# Environment …」上下文块,暗号在它前面(实测踩过,
    // 那一跳于是回了 'ok',卡一张都没出)。秘书 / 待办分类那些后台请求两个暗号都不含,回 'ok'。
    const all = JSON.stringify(msgs)
    const permAt = all.lastIndexOf(PERM_MARK)
    const askAt = all.lastIndexOf(ASK_MARK)
    if (tools.has('Bash') && permAt >= 0 && permAt > askAt)
      return toolReply(res, 'Bash', { command: 'rm -rf ./e2e-live-prompt-dir', description: '删一个目录' })
    if (tools.has('AskUserQuestion') && askAt >= 0 && askAt > permAt)
      return toolReply(res, 'AskUserQuestion', {
        questions: [
          {
            question: '删哪一层?',
            header: '范围',
            multiSelect: false,
            options: [
              { label: ASK_PICK, description: '只清构建产物' },
              { label: '整个目录', description: '连源文件一起' }
            ]
          }
        ]
      })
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
      tabs: [{ id: 't1', title: '清理构建目录', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] }],
      activeTabId: 't1',
    }
  }
})

// Dock 上真写了几:包一层记账,原函数照调(同 prompt-banner-probe 的 UB6)。
await app.evaluate(({ app: a }) => {
  const log = []
  globalThis.__lpDock = log
  const setBadgeCount = a.setBadgeCount.bind(a)
  a.setBadgeCount = (n) => {
    log.push(n)
    return setBadgeCount(n)
  }
})
const dock = () => app.evaluate(() => globalThis.__lpDock.at(-1) ?? null)
const cards = () => page.locator('.perm-inline .perm-card').count()
/**
 * 渲染层**状态**里排着哪些卡:从卡的 DOM 往上找到时间线组件,读它的 props.perms / props.asks
 * (App.tsx 里就是 `perms={t.perms}` / `asks={t.asks}` 原样传下去的)。找不到时返回字符串而不是
 * null —— 让 eq 把「探针读不到状态」原样报出来,别和「没有卡」混成一种结果。
 */
const queued = () =>
  page.evaluate(() => {
    const el = document.querySelector('.perm-inline')
    if (!el) return '屏上没有 .perm-inline'
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
    for (let f = key ? el[key] : null; f; f = f.return) {
      const p = f.memoizedProps
      if (p && Array.isArray(p.perms) && Array.isArray(p.asks)) return { perms: p.perms.map((x) => x.requestId), asks: p.asks.map((x) => x.requestId) }
    }
    return '读不到时间线组件的 perms/asks(组件结构变了?)'
  })
/** 先等到 want,再连读 6 次(间隔 250ms)都是它才算稳 —— 第二份如果要来,就在这段里来。 */
async function stable(read, want, label) {
  await until(async () => JSON.stringify(await read()) === JSON.stringify(want), { timeout: 10_000, label })
  for (let i = 0; i < 6; i++) {
    await sleep(250)
    eq(await read(), want, `${label}(第 ${i + 1} 次复读)`)
  }
}
async function reload() {
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await armPageSink(page)
}

await api(page, () => window.api.model.setToken('e2e-fake-token'))

let permReq = null
await check('LP0', '前提:真 CLI 经假网关走到 canUseTool,pending 表里有一张真权限卡(Dock=1),屏上一张', async () => {
  await api(page, (m) => window.api.agent.send('t1', `${m} 把旧的构建目录清掉`, { projectId: 'pA' }), PERM_MARK)
  await until(async () => (await page.evaluate(() => window.__perms.length)) > 0, { timeout: 60_000, label: '真权限卡广播到渲染层' })
  permReq = (await page.evaluate(() => window.__perms))[0]
  eq(permReq.tool, 'Bash', '卡的工具')
  await stable(cards, 1, '屏上的卡数')
  // 只有主进程 pending 表里有这张卡,Dock 才会是 1 —— 合成卡在这一格会停在 0/没写过。
  await until(async () => (await dock()) === 1, { timeout: 5000, label: 'Dock=1' })
})

await check('LP1', '重载之后卡回来了:只有一张、就是原来那张,Dock 仍是 1(角标和屏对得上)', async () => {
  ok(permReq, '没有 LP0 的卡,这一格无从谈起')
  await reload()
  await until(async () => (await cards()) >= 1, { timeout: 10_000, label: '重载后权限卡回到时间线' })
  await stable(cards, 1, '重载后屏上的卡数')
  await stable(queued, { perms: [permReq.requestId], asks: [] }, '重载后 tab.perms')
  eq(await page.locator('.perm-inline .perm-card__title').first().innerText(), permReq.title, '卡标题')
  // 渲染层重载时会重报一次 🔔(=0),主进程拿 🔔 + pending 重算 —— 仍是 1 才说明卡还在等。
  eq(await dock(), 1, '重载后 Dock')
})

await check('LP2', '同一张卡再被广播一次(park 轮询补投的样子)→ 状态里仍是一份', async () => {
  ok(permReq, '没有 LP0 的卡,这一格无从谈起')
  await app.evaluate(({ BrowserWindow }, payload) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('agent:permission-request', payload)
  }, permReq)
  // 先确认这一份**真的到了**渲染层(sink 收到),否则「仍是一份」可能只是还没到。
  await until(async () => (await page.evaluate(() => window.__perms.length)) > 0, { timeout: 5000, label: '补投那一份到达渲染层' })
  await stable(queued, { perms: [permReq.requestId], asks: [] }, '补投之后 tab.perms')
})

await check('LP3', '能答:点「拒绝」→ 卡消失、Dock 回 0,CLI 拿到了这次决定', async () => {
  ok(permReq, '没有 LP0 的卡,这一格无从谈起')
  const before = toolResults.length
  await page.locator('.perm-inline .perm-card__actions .btn', { hasText: '拒绝' }).first().click()
  await page.waitForSelector('.perm-inline .perm-card', { state: 'detached', timeout: 5000 })
  await until(async () => (await dock()) === 0, { timeout: 5000, label: 'Dock 回 0(pending 表清了)' })
  await until(() => toolResults.length > before, { timeout: 30_000, label: 'CLI 带着 tool_result 打回网关' })
  // 这一轮收工,下一格才能起新一轮。
  await until(async () => page.evaluate(() => window.__evs.some((e) => e.kind === 'busy' && e.busy === false && e.turnEnd)), {
    timeout: 30_000,
    label: '第一轮收工(busy:false turnEnd)'
  })
  await stable(cards, 0, '答完之后屏上的卡数')
})

let askReq = null
await check('LP4', '澄清卡:真 park → 重载后回来、只有一份,Dock 仍是 1', async () => {
  await page.evaluate(() => {
    window.__asks = []
    window.api.agent.onQuestion((q) => window.__asks.push(q))
  })
  await api(page, (m) => window.api.agent.send('t1', `${m} 先问我删哪一层`, { projectId: 'pA' }), ASK_MARK)
  await until(async () => (await page.evaluate(() => window.__asks.length)) > 0, { timeout: 60_000, label: '真澄清卡广播到渲染层' })
  askReq = (await page.evaluate(() => window.__asks))[0]
  await until(async () => (await dock()) === 1, { timeout: 5000, label: 'Dock=1' })
  await reload()
  await until(async () => (await cards()) >= 1, { timeout: 10_000, label: '重载后澄清卡回到时间线' })
  await stable(queued, { perms: [], asks: [askReq.requestId] }, '重载后 tab.asks')
  has(await page.locator('.perm-inline .perm-card.qwiz').first().innerText(), '删哪一层?', '澄清卡正文')
  eq(await dock(), 1, '重载后 Dock')
})

await check('LP5', '澄清卡能答:选一项点「完成」→ 卡消失、Dock 回 0,CLI 拿到的答案里有那一项', async () => {
  ok(askReq, '没有 LP4 的卡,这一格无从谈起')
  const before = toolResults.length
  await page.locator('.perm-inline .q-option', { hasText: ASK_PICK }).first().click()
  await page.locator('.perm-inline .perm-card__actions .btn', { hasText: '完成' }).first().click()
  await page.waitForSelector('.perm-inline .perm-card', { state: 'detached', timeout: 5000 })
  await until(async () => (await dock()) === 0, { timeout: 5000, label: 'Dock 回 0' })
  await until(() => toolResults.length > before, { timeout: 30_000, label: 'CLI 带着答案打回网关' })
  has(toolResults.slice(before).join('\n'), ASK_PICK, 'CLI 收到的 tool_result')
})

await app.close()
server.close()
process.exit(report() ? 0 : 1)
