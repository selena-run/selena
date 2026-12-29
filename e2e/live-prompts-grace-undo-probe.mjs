// 关标签宽限期里弹出的真权限卡,⌘⇧T 撤销回来之后得在屏上(2026-11-07,live-prompts 补拉的第二个入口)。
//
// 坏法:closeTab 把 t1 从 tabs 摘掉 → 宽限期里 park 广播的卡,landPerm 找不到对话、只能丢 →
// restoreClosedAt 只还原关闭那一刻的 perms 快照 → 撤销回来屏上没有卡,Dock(主进程 pending 表)却一直是 1,
// 只能去手机上答。修法:restoreClosedAt 撤销成功(那一刀没落下)时,对这条对话再补拉一次
// `agent:live-prompts`(App.tsx 的 backfillPromptsRef,带 runId 只落它自己的卡)。
// G3 是对照:reload 之后 hydrate 那一路补拉也能把同一张卡带回来 —— 证明卡确实一直在 pending 表里。
//
// 卡必须是**真**的(合成卡不进 pending 表,livePrompts() 看不见):自带一个本机假网关
// (127.0.0.1 随机端口,不发真模型请求),真 CLI 走到 Bash → park 弹真卡;网关把那一跳压 DELAY_MS,
// 好让关标签发生在卡弹出之前。宽限期 8s,G1 里卡到达超过 7s 就判结论不可靠(显式红,不是假绿)。
//
// 跑法:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/live-prompts-grace-undo-probe.mjs

import { createServer } from 'http'
import {
  api,
  armPageSink,
  check,
  eq,
  launchApp,
  ok,
  report,
  sleep,
  until
} from './harness.mjs'
import {
  defaultSeed,
  gatewayAccounts,
  projects
} from './seeds.mjs'

const PERM_MARK = 'E2E-GRACE-PERM'
const DELAY_MS = 3000
let permRequestSeenAt = 0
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
      id: `msg_rv_${++seq}`,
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
    ['content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_rv_${seq}`, name, input: {} } }],
    ['content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } }],
    ['message_stop', {}]
  ])

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let j = null
    try {
      j = JSON.parse(body)
    } catch {
      /* ignore */
    }
    if (req.url?.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ input_tokens: 10 }))
    }
    if (!req.url?.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'review gateway' } }))
    }
    const msgs = Array.isArray(j?.messages) ? j.messages : []
    const last = msgs[msgs.length - 1]
    const tools = new Set((j?.tools ?? []).map((t) => t?.name))
    const results = Array.isArray(last?.content) ? last.content.filter((b) => b?.type === 'tool_result') : []
    if (results.length) {
      for (const r of results) toolResults.push(JSON.stringify(r.content))
      return textReply(res, '好了。')
    }
    const all = JSON.stringify(msgs)
    if (tools.has('Bash') && all.includes(PERM_MARK)) {
      permRequestSeenAt = Date.now()
      // 拖一会儿再回 tool_use:让「关标签」先发生,卡在宽限期里才弹出来。
      return setTimeout(
        () => toolReply(res, 'Bash', { command: 'rm -rf ./e2e-grace-dir', description: '删一个目录' }),
        DELAY_MS
      )
    }
    return textReply(res, 'ok')
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const gatewayUrl = `http://127.0.0.1:${server.address().port}`

const P = projects()
const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'model-config.json': { ...defaultSeed()['model-config.json'], accountId: 'gateway' },
    'accounts.json': gatewayAccounts(gatewayUrl),
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '清理构建目录', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] },
        { id: 't2', title: '另一条', model: '', effort: 'medium', mode: 'default', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})

await app.evaluate(({ app: a }) => {
  const log = []
  globalThis.__rvDock = log
  const setBadgeCount = a.setBadgeCount.bind(a)
  a.setBadgeCount = (n) => {
    log.push(n)
    return setBadgeCount(n)
  }
})
const dock = () => app.evaluate(() => globalThis.__rvDock.at(-1) ?? null)
const cards = () => page.locator('.perm-inline .perm-card').count()
const tabPresent = (id) => page.evaluate((v) => !!document.querySelector(`.tabbar [data-flip="${CSS.escape(v)}"]`), id)

await api(page, () => window.api.model.setToken('e2e-fake-token'))

let permReq = null
let closedAt = 0
await check('G0', '前提:t1 在跑时关掉 → 出撤销浮条(进了宽限期)', async () => {
  await api(page, (m) => window.api.agent.send('t1', `${m} 把旧的构建目录清掉`, { projectId: 'pA' }), PERM_MARK)
  // 等网关真收到那一跳(此时 CLI 在等回包,t1 处于在跑),再关。
  await until(() => permRequestSeenAt > 0, { timeout: 60_000, label: '网关收到带暗号的那一跳' })
  await until(
    async () => page.evaluate(() => window.__evs.some((e) => e.runId === 't1' && e.kind === 'busy' && e.busy === true)),
    { timeout: 10_000, label: 't1 busy:true' }
  )
  await page.locator('.tabbar [data-flip="t1"] .tab__close').click()
  closedAt = Date.now()
  await page.waitForSelector('.tabundo', { timeout: 3000 })
  eq(await tabPresent('t1'), false, '关掉之后 t1 还在标签条上')
})

await check('G1', '宽限期里真卡弹出(广播到了渲染层),Dock=1', async () => {
  await until(async () => (await page.evaluate(() => window.__perms.length)) > 0, { timeout: 15_000, label: '真权限卡广播到渲染层' })
  permReq = (await page.evaluate(() => window.__perms))[0]
  eq(permReq.runId, 't1', '卡属于 t1')
  ok(Date.now() - closedAt < 7000, `卡到达时已过 ${Date.now() - closedAt}ms,宽限期 8s 快到了,结论不可靠`)
  await until(async () => (await dock()) === 1, { timeout: 5000, label: 'Dock=1' })
  eq(await page.locator('.tabundo').count(), 1, '浮条还在(仍在宽限期)')
})

await check('G2', '★ 撤销回来:那张卡在屏上、只有一张,Dock 仍是 1', async () => {
  await page.locator('.tabundo__btn').click()
  await until(() => tabPresent('t1'), { timeout: 5000, label: 't1 回到标签条' })
  // 补拉是异步回包:轮询等卡落下,而不是睡固定时长再读。
  await until(async () => (await cards()) >= 1, { timeout: 5000, label: '撤销后权限卡回到屏上' })
  // 落下之后再连读几次,钉住「只有一张」—— 关闭那一刻的 perms 快照和补拉回来的是同一个 requestId,
  // 去重坏了这里会变成 2。
  for (let i = 0; i < 4; i++) {
    await sleep(150)
    eq(await cards(), 1, '撤销后屏上的权限卡数')
  }
  eq(await dock(), 1, '撤销后 Dock(卡仍在 pending 表)')
})

await check('G3', '对照:reload 之后 S3 的补拉把同一张卡带回来', async () => {
  await page.reload()
  await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await armPageSink(page)
  await until(async () => (await cards()) >= 1, { timeout: 10_000, label: '重载后权限卡回来' })
  eq(await dock(), 1, '重载后 Dock')
})

// 收尾:拒掉,让 CLI 收工
try {
  await page.locator('.perm-inline .perm-card__actions .btn', { hasText: '拒绝' }).first().click({ timeout: 5000 })
  await until(async () => (await dock()) === 0, { timeout: 5000, label: 'Dock 回 0' })
} catch (e) {
  console.log('[probe] 收尾拒卡失败:', e?.message)
}
await app.close()
server.close()
process.exit(report() ? 0 : 1)
