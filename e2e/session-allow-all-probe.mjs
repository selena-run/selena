// 会话级「全放行」开关(设计文档)在**真实应用**里验。
//
// ── 为什么非要真跑 ─────────────────────────────────────────────────────────
// 放行点、结卡、广播的单测在 src/main/session-allow-all.test.ts;那边的 pending 表、广播都是
// 真的,但"CLI 真走到 canUseTool → 真 park → 开关一拨卡被撤、CLI 真拿到 allow"这一整圈,
// 和"面板多一行之后订阅账号那 5 行还放不放得下"这类布局,只有真应用量得到。
//   · 卡必须是真的:harness 的 pushPermission 是合成卡,主进程 pending 表里没有它,开关
//     结卡那一步对它是空操作 —— 用它验 AA2 一定假绿。所以照 live-prompts-reload-probe
//     起一个本机假网关(127.0.0.1 随机端口,不发任何真模型请求)。
//   · 权限卡用 `rm -rf ./e2e-allow-all-dir`:删目录是 shouldForceAsk 那一档,一定弹卡。
//     目录不存在、cwd 是 seeds.projects() 建的临时目录 —— 放行之后真跑了也是空操作。
//
// ── 判据 ────────────────────────────────────────────────────────────────────
// 布局(每套皮各起一次,订阅账号种子):
//   AL1 面板里有「全放行」那一行、开关在面板盒子之内;**订阅账号那几行不滚**(列表
//       scrollHeight ≤ clientHeight)—— 钉死区多了一行,`.picker__menu--model` 的上限
//       没跟着抬就会把列表挤出滚动条(styles.css 那段 2026-09-03/04 的注释)。
//   AL2 模型键「仔细」后面那辆摩托:看得见(有尺寸、有不透明的颜色)。
//   AL3 标签上那辆摩托:同上,而且只有开着的那个标签有。
//   AL4 ≤700px 摘掉摩托前的分隔点;宽窗下分隔点在。
// 行为(网关账号):
//   AA1 对照组:开关关着,权限卡照弹(没有这一格,AA2/AA3 的"没弹卡"可能只是根本没走到权限)。
//   AA2 卡停着时拨开 → 卡被撤、Dock 回 0、CLI 拿到 allow 真往下走;时间线有「已开启全放行」。
//   AA3 开着再来一张 → 一张都不弹(__perms 不涨),CLI 照样拿到结果。
//   AA4 重载窗口 → 摩托还在(渲染层重载后补拉 `agent:allow-all-list`)。
//   AA5 拨关 → 摩托没了、时间线有「已关闭全放行」、下一张卡照弹。
//   AA6 开着的时候退出、同一个 profile 重启 → 关着(D4),落盘的 selena-state.json 里没有 allowAll。
//
// ⚠️ ExitPlanMode 照问(D2)不在这支里验:它要先真进 plan 档,假网关得再模拟一整段
//    EnterPlanMode 往返;放行点那一行的判断由单测钉(session-allow-all.test.ts 的 SA2)。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/session-allow-all-probe.mjs

import { createServer } from 'http'
import { readFileSync } from 'fs'
import { join } from 'path'
import { api, armPageSink, check, eq, group, has, lacks, launchApp, ok, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed, gatewayAccounts, projects, repoSkins } from './seeds.mjs'

const MODEL_BTN = '.picker__btn[aria-label^="模型:"]'
const MENU = '.picker__menu--model'

// ════════════════════════════ 布局:四套皮各一遍 ════════════════════════════
group('全放行 · 布局(四套皮)')

/** 一枚摩托的读数:盒子尺寸、可见的那组 glyph、字色。 */
const readMoto = (page, sel) =>
  api(page, (s) => {
    const host = document.querySelector(s)
    const svg = host?.querySelector('svg')
    if (!svg) return null
    const r = svg.getBoundingClientRect()
    const groups = [...svg.querySelectorAll('.glyph--v')].filter((g) => getComputedStyle(g).display !== 'none')
    // 插件皮按 `data-glyph` 换图:整颗 svg 铺 currentColor 底 + mask,子元素全藏。这时「那一组」就是 mask 本身。
    const cs = getComputedStyle(svg)
    const mask = (cs.maskImage || cs.webkitMaskImage || 'none') !== 'none'
    return {
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
      visible: [...groups.map(() => 'vector'), ...(mask ? ['mask'] : [])],
      color: getComputedStyle(svg).color
    }
  }, sel)
/** `rgb(…)` / `rgba(…, a)` 的 alpha —— 透明的颜色画出来就是隐形。 */
const alphaOf = (c) => {
  const m = /rgba?\(([^)]+)\)/.exec(c ?? '')
  if (!m) return 0
  const p = m[1].split(/[ ,/]+/).filter(Boolean)
  return p.length >= 4 ? Number(p[3]) : 1
}

for (const skinId of repoSkins()) {
  const { app, page } = await launchApp({
    seed: {
      ...defaultSeed(),
      'selena-state.json': {
        version: 1,
        skinId,
        tabs: [
          { id: 't1', title: '对话 1', model: '', effort: 'high', mode: 'default', projectId: null, sessionId: null, log: [] },
          { id: 't2', title: '对话 2', model: '', effort: 'high', mode: 'default', projectId: null, sessionId: null, log: [] }
        ],
        activeTabId: 't1'
      }
    }
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await sleep(1000)

  await check(`AL1-${skinId}`, `[${skinId}] 面板里有全放行那一行,订阅账号的模型列表不滚`, async () => {
    await page.locator(MODEL_BTN).first().click()
    await page.waitForSelector(`${MENU} .picker__aa`, { timeout: 5000 })
    await sleep(250)
    const measure = () =>
      api(page, (MENU) => {
        const menu = document.querySelector(MENU)
        const list = menu.querySelector('.picker__list')
        const row = menu.querySelector('.picker__aa')
        const div = row.previousElementSibling
        const sw = row.querySelector('.mcprow__sw')
        const mr = menu.getBoundingClientRect()
        const rr = row.getBoundingClientRect()
        const mt = (el) => parseFloat(getComputedStyle(el).marginTop) + parseFloat(getComputedStyle(el).marginBottom)
        return {
          listClient: list.clientHeight,
          listScroll: list.scrollHeight,
          menuClient: menu.clientHeight,
          menuScroll: menu.scrollHeight,
          menuMax: parseFloat(getComputedStyle(menu).maxHeight),
          listMax: parseFloat(getComputedStyle(list).maxHeight),
          // 这一行连同上面那条分隔线一共吃掉多少竖向空间(含外边距)
          block: Math.round(rr.height + mt(row) + (div ? div.getBoundingClientRect().height + mt(div) : 0)),
          rowInside: rr.top >= mr.top - 0.5 && rr.bottom <= mr.bottom + 0.5,
          checked: sw.getAttribute('aria-checked'),
          text: row.textContent
        }
      }, MENU)
    const assertFits = (m, state) => {
      console.log(`      [${skinId}·${state}] 列表 ${m.listClient}/${m.listScroll} · 面板 ${m.menuClient}/${m.menuScroll} · 那一行连分隔线 ${m.block}px`)
      ok(m.rowInside, `${state}:那一行完整落在面板盒子里(没被 overflow:hidden 裁掉)`)
      ok(m.listScroll <= m.listClient, `${state}:模型列表不该出滚动条(scrollHeight ${m.listScroll} vs clientHeight ${m.listClient})`)
      ok(m.menuScroll <= m.menuClient, `${state}:面板本身不该溢出(scrollHeight ${m.menuScroll} vs clientHeight ${m.menuClient})`)
      // 光"现在不滚"不够:styles.css 那段 2026-09-04 的注释要求列表能分到的上限比订阅单子多 ≥44px,
      // 吃得下别的平台 CJK 字宽多折一行。列表能分到的 = min(列表自己的上限, 面板上限 − 钉死区)。
      const room = Math.min(m.listMax, m.menuMax - (m.menuClient - m.listClient))
      ok(room - m.listScroll >= 44, `${state}:列表余量 ≥44px(能分到 ${room},单子 ${m.listScroll},余 ${room - m.listScroll})`)
    }
    const off = await measure()
    has(off.text, '狂飙模式', '那一行的文字')
    eq(off.checked, 'false', '开关初始关着')
    // 先点开关(真点,走 onAllowAllChange → IPC → 主进程 → 广播回来),再断布局 ——
    // 断言先挂的话后面 AL2/AL3 会因为"没开"连坐红,读不出真问题。开着时说明文字更长,两态都量。
    await page.locator(`${MENU} .picker__aa .mcprow__sw`).click()
    await until(async () => (await page.locator(`${MENU} .picker__aa .mcprow__sw`).getAttribute('aria-checked')) === 'true', {
      timeout: 5000,
      label: '开关经主进程广播回来变成开'
    })
    await sleep(150)
    const on = await measure()
    await shot(page, `allow-all-${skinId}-menu`)
    await page.keyboard.press('Escape')
    await sleep(250)
    assertFits(off, '关')
    assertFits(on, '开')
  })

  await check(`AL2-${skinId}`, `[${skinId}] 模型键「仔细」后面那辆摩托看得见`, async () => {
    const r = await readMoto(page, `${MODEL_BTN} .picker__btn-aa`)
    console.log(`      [${skinId}] 键上摩托`, JSON.stringify(r))
    ok(r, '模型键上有 .picker__btn-aa svg')
    ok(r.w > 0 && r.h > 0, '有尺寸')
    ok(r.visible.length === 1, `恰好一组 glyph 可见(${r.visible.join(',')})`)
    ok(alphaOf(r.color) > 0.3, `颜色不透明(${r.color})`)
    const order = await api(page, (s) => [...document.querySelector(s).children].map((c) => c.className || c.tagName), MODEL_BTN)
    const iEffort = order.findIndex((c) => String(c).includes('picker__btn-effort'))
    const iMoto = order.findIndex((c) => String(c).includes('picker__btn-aa'))
    ok(iEffort >= 0 && iMoto > iEffort, `摩托在「仔细」后面(${order.join(' | ')})`)
    has(await page.locator(MODEL_BTN).first().getAttribute('aria-label'), '狂飙模式开着', '模型键的 aria-label')
  })

  await check(`AL3-${skinId}`, `[${skinId}] 标签上的摩托:只有开着的那个标签有,看得见`, async () => {
    eq(await page.locator('.tab .tab__aa').count(), 1, '带摩托的标签数')
    const r = await readMoto(page, '.tab .tab__aa')
    console.log(`      [${skinId}] 标签摩托`, JSON.stringify(r))
    ok(r && r.w > 0 && r.h > 0, '有尺寸')
    ok(r.visible.length === 1, `恰好一组 glyph 可见(${r.visible.join(',')})`)
    ok(alphaOf(r.color) > 0.3, `颜色不透明(${r.color})`)
    await shot(page, `allow-all-${skinId}-1280`)
  })

  await check(`AL4-${skinId}`, `[${skinId}] ≤700px 摘掉摩托前的分隔点,宽窗下在`, async () => {
    const sepShown = () => api(page, (s) => getComputedStyle(document.querySelector(`${s} .picker__btn-sep--aa`)).display !== 'none', MODEL_BTN)
    eq(await sepShown(), true, '1280 宽时分隔点')
    await page.setViewportSize({ width: 680, height: 800 })
    await until(async () => (await sepShown()) === false, { timeout: 3000, label: '680 宽时分隔点摘掉' })
    const row = await api(page, () => {
      const r = document.querySelector('.composer__row')
      return r ? { overflow: r.scrollWidth - Math.round(r.getBoundingClientRect().width) } : null
    })
    ok(row && row.overflow <= 0, `680 宽时 composer 那一行不溢出(溢出 ${row?.overflow}px)`)
    await shot(page, `allow-all-${skinId}-680`)
    await page.setViewportSize({ width: 1280, height: 800 })
  })

  await app.close()
}

// ════════════════════════════ 行为:真卡、真 CLI ════════════════════════════
group('全放行 · 行为(本机假网关)')

const PERM_MARK = 'E2E-AA-PERM'
const toolResults = []
/** 已经回过 tool_use 的暗号。 */
const served = new Set()
let round = 0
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
      /* 非 JSON 的请求按下面 404 / 'ok' 走 */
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
      for (const r of results) toolResults.push({ text: textOf(r.content), isError: r.is_error === true })
      return textReply(res, '好了。')
    }
    // 每轮发一个带序号的暗号(E2E-AA-PERM-1/2/3),没回过 tool_use 的那个才回。⚠️ 不能只看最后一条
    // 消息 —— CLI 会在用户那句后面再附一段「# Environment …」(live-prompts-reload-probe 踩过);
    // 也不能只看"有没有暗号" —— 历史里躺着上一轮的。秘书 / 分类那些后台请求不含暗号,回 'ok'。
    const fresh = [...JSON.stringify(msgs).matchAll(new RegExp(`${PERM_MARK}-\\d+`, 'g'))].map((m) => m[0]).find((m) => !served.has(m))
    if (tools.has('Bash') && fresh) {
      served.add(fresh)
      return toolReply(res, 'Bash', { command: 'rm -rf ./e2e-allow-all-dir', description: '删一个目录' })
    }
    return textReply(res, 'ok')
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const gatewayUrl = `http://127.0.0.1:${server.address().port}`

const P = projects()
const behaviorSeed = {
  ...defaultSeed(),
  'projects.json': { ...P.registry, currentProjectId: 'pA' },
  'model-config.json': { ...defaultSeed()['model-config.json'], accountId: 'gateway' },
  'accounts.json': gatewayAccounts(gatewayUrl),
  'selena-state.json': {
    version: 1,
    tabs: [{ id: 't1', title: '清理构建目录', model: '', effort: 'high', mode: 'default', projectId: 'pA', sessionId: null, log: [] }],
    activeTabId: 't1'
  }
}
let L = await launchApp({ seed: behaviorSeed })
await L.app.evaluate(({ app: a }) => {
  const log = []
  globalThis.__aaDock = log
  const setBadgeCount = a.setBadgeCount.bind(a)
  a.setBadgeCount = (n) => {
    log.push(n)
    return setBadgeCount(n)
  }
})
const dock = () => L.app.evaluate(() => globalThis.__aaDock.at(-1) ?? null)
const cards = () => L.page.locator('.perm-inline .perm-card').count()
const permCount = () => L.page.evaluate(() => window.__perms.length)
const motoOnTab = () => L.page.locator('.tab .tab__aa').count()
const noticeTexts = () => L.page.evaluate(() => window.__evs.filter((e) => e.kind === 'notice').map((e) => e.text))
const turnEnds = () => L.page.evaluate(() => window.__evs.filter((e) => e.kind === 'busy' && e.busy === false && e.turnEnd).length)
async function stable(read, want, label) {
  await until(async () => JSON.stringify(await read()) === JSON.stringify(want), { timeout: 10_000, label })
  for (let i = 0; i < 6; i++) {
    await sleep(250)
    eq(await read(), want, `${label}(第 ${i + 1} 次复读)`)
  }
}
const sendPerm = (what) => api(L.page, ([m, w]) => window.api.agent.send('t1', `${m} ${w}`, { projectId: 'pA' }), [`${PERM_MARK}-${++round}`, what])
const setSwitch = async (on) => {
  await L.page.locator(MODEL_BTN).first().click()
  await L.page.waitForSelector(`${MENU} .picker__aa`, { timeout: 5000 })
  const sw = L.page.locator(`${MENU} .picker__aa .mcprow__sw`)
  if ((await sw.getAttribute('aria-checked')) !== String(on)) await sw.click()
  await until(async () => (await sw.getAttribute('aria-checked')) === String(on), { timeout: 5000, label: `开关变成 ${on ? '开' : '关'}` })
  await L.page.keyboard.press('Escape')
  await sleep(200)
}

await api(L.page, () => window.api.model.setToken('e2e-fake-token'))

await check('AA1', '对照组:开关关着,真权限卡照弹', async () => {
  await sendPerm('第一轮')
  await until(async () => (await permCount()) > 0, { timeout: 60_000, label: '真权限卡广播到渲染层' })
  eq((await L.page.evaluate(() => window.__perms))[0].tool, 'Bash', '卡的工具')
  await stable(cards, 1, '屏上的卡数')
  await until(async () => (await dock()) === 1, { timeout: 5000, label: 'Dock=1(pending 表里真有它)' })
  eq(await motoOnTab(), 0, '关着时标签上没有摩托')
})

await check('AA2', '卡停着时拨开 → 卡被撤、Dock 回 0、CLI 拿到 allow;时间线有「已开启狂飙模式」', async () => {
  const before = toolResults.length
  const ends = await turnEnds()
  await setSwitch(true)
  await page_waitDetached()
  await until(async () => (await dock()) === 0, { timeout: 5000, label: 'Dock 回 0' })
  await until(() => toolResults.length > before, { timeout: 30_000, label: 'CLI 带着 tool_result 打回网关' })
  const r = toolResults.slice(before)
  ok(r.every((x) => !x.isError), `tool_result 不是被拒(${JSON.stringify(r)})`)
  await until(async () => (await turnEnds()) > ends, { timeout: 30_000, label: '这一轮收工' })
  eq(await motoOnTab(), 1, '标签上出现摩托')
  ok((await noticeTexts()).some((t) => t.includes('已开启狂飙模式')), '时间线有「已开启狂飙模式」')
  await stable(cards, 0, '屏上的卡数')
})
async function page_waitDetached() {
  await L.page.waitForSelector('.perm-inline .perm-card', { state: 'detached', timeout: 5000 })
}

await check('AA3', '开着再来一张 → 一张都不弹,CLI 照样拿到结果', async () => {
  const before = toolResults.length
  const perms0 = await permCount()
  const ends = await turnEnds()
  await sendPerm('第二轮')
  await until(() => toolResults.length > before, { timeout: 60_000, label: 'CLI 带着 tool_result 打回网关' })
  ok(toolResults.slice(before).every((x) => !x.isError), 'tool_result 不是被拒')
  await until(async () => (await turnEnds()) > ends, { timeout: 30_000, label: '这一轮收工' })
  eq(await permCount(), perms0, '这一轮渲染层收到的权限卡数(应为 0 张新的)')
  await stable(cards, 0, '屏上的卡数')
})

await check('AA4', '重载窗口 → 摩托还在(补拉 agent:allow-all-list)', async () => {
  await L.page.reload()
  await L.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await armPageSink(L.page)
  await until(async () => (await motoOnTab()) === 1, { timeout: 5000, label: '重载后标签摩托回来' })
  eq(await L.page.locator(`${MODEL_BTN} .picker__btn-aa`).count(), 1, '重载后模型键摩托')
})

await check('AA5', '拨关 → 摩托没了、时间线有「已关闭狂飙模式」、下一张卡照弹', async () => {
  await setSwitch(false)
  await until(async () => (await motoOnTab()) === 0, { timeout: 5000, label: '标签摩托消失' })
  eq(await L.page.locator(`${MODEL_BTN} .picker__btn-aa`).count(), 0, '模型键摩托消失')
  ok((await noticeTexts()).some((t) => t.includes('已关闭狂飙模式')), '时间线有「已关闭狂飙模式」')
  const perms0 = await permCount()
  await sendPerm('第三轮')
  await until(async () => (await permCount()) > perms0, { timeout: 60_000, label: '关掉后权限卡照弹' })
  await stable(cards, 1, '屏上的卡数')
  // 答掉,别让 CLI 挂着等到退出
  await L.page.locator('.perm-inline .perm-card__actions .btn', { hasText: '拒绝' }).first().click()
  await page_waitDetached()
})

await check('AA6', '开着退出、同一 profile 重启 → 关着(D4),落盘的 state 里没有 allowAll', async () => {
  await setSwitch(true)
  eq(await motoOnTab(), 1, '退出前开着')
  // 等 state 真写过盘(持久化是节流的)再关
  await sleep(1500)
  const profile = L.profile
  await L.app.close()
  const st = readFileSync(join(profile, 'selena-state.json'), 'utf8')
  lacks(st, 'allowAll', '落盘的 selena-state.json')
  L = await launchApp({ seed: {}, profile })
  await L.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  await sleep(1500)
  eq(await motoOnTab(), 0, '重启后标签摩托')
  eq(await api(L.page, () => window.api.agent.allowAllList()), [], '主进程的开关表')
})

await L.app.close()
server.close()
process.exit(report() ? 0 : 1)
