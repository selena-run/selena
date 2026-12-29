// 标题栏用量条:所有引擎同一个面板,额度跟着当前项目走。
//
//   UPE1  Claude 项目:条和面板是 Claude 的数
//   UPE2  切到 Codex 项目:换成 Codex 的数,中途没有一刻把一个引擎的数挂在另一个引擎名下
//   UPE3  Codex 面板展开:和 Claude 面板同样的几块,一屏看全,不用滚动
//   UPE4  Codex 的明细真的来自 ~/.codex 的会话日志,金额按 OpenAI 的价目表
//   UPE5  「完整报告」落在 Codex 那一页,能切到 Claude Code
//   UPE6  切回 Claude 项目后,Codex 迟到的回答不会盖上来
//   UPE7  冷启动就停在 Codex 项目:节点能力表到手之前,条上一刻都不许出现 Claude 的数
//
// 额度两条接口(engine-usage / engine-daily-usage)在主进程这一侧换成假数据 —— 真的要登录 Codex;
// 会话日志是真扫(HOME 就是 profile,日志种在 profile/.codex 下)。
//
// 跑法:node e2e/usage-pill-engine-probe.mjs

import { check, eq, group, launchApp, ok, report, shot, sleep, until } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('用量条跟随当前项目的引擎')

const H = 3.6e6
const now = Date.now()
const iso = (t) => new Date(t).toISOString()
const usage = (sub, five, week, off) => ({
  available: true,
  subscriptionType: sub,
  windows: [
    { key: 'five_hour', label: 'Session · 5 小时', utilization: five, resetsAt: iso(now + (2 + off) * H) },
    { key: 'seven_day', label: 'Weekly · 7 天', utilization: week, resetsAt: iso(now + (75 + off) * H) }
  ]
})
/** 两边的数字刻意全不相同,哪个数挂错了名下一眼看得出。 */
const CLAUDE = usage('max', 16, 45, 0)
const CODEX = usage('pro', 71, 33, 1)
const trend = (u) => {
  const resetsAt = Date.parse(u.windows[1].resetsAt)
  const s = resetsAt - 168 * H
  return { v: 1, resetsAt, runs: [{ t0: s + 20 * H, t1: s + 30 * H, u: 12 }, { t0: s + 40 * H, t1: s + 90 * H, u: u.windows[1].utilization }] }
}
const day = (n) => {
  const d = new Date(now - n * 24 * H)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const DAILY = Array.from({ length: 13 }, (_, i) => ({ date: day(i + 1), tokens: 2e6 + ((i * 7) % 5) * 3e6 }))

/** 一段 Codex 会话:每次请求一条 token_count(累计值 + 这一次的)。 */
function rollout(cwd, model, times) {
  const total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 }
  const lines = [
    { type: 'session_meta', payload: { id: 'cx-1', cwd } },
    { type: 'turn_context', payload: { cwd, model } }
  ]
  for (const t of times) {
    const last = { input_tokens: 60_000, cached_input_tokens: 50_000, output_tokens: 2_000, reasoning_output_tokens: 500, total_tokens: 62_000 }
    for (const k of Object.keys(total)) total[k] += last[k]
    lines.push({ timestamp: iso(t), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { ...total }, last_token_usage: last } } })
  }
  return lines.map((l) => JSON.stringify({ timestamp: iso(times[0]), ...l })).join('\n')
}
const [y, m, d] = day(1).split('-')
const claudeLine = JSON.stringify({
  type: 'assistant',
  cwd: '/Users/e2e/workspace/alpha',
  timestamp: iso(now - 26 * H),
  message: { id: 'm1', model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 1000, cache_read_input_tokens: 200_000 } }
})

const P = projects()
const HID = 'cx-local'
const registry = { ...P.registry, projects: P.registry.projects.map((p) => (p.id === 'pB' ? { ...p, harnessId: HID } : p)) }
const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': registry,
    'harnesses.json': {
      harnesses: [
        { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local', builtin: true },
        { id: HID, name: 'Codex', runtime: 'codex', location: 'local' }
      ]
    },
    [`.codex/sessions/${y}/${m}/${d}/rollout-cx-1.jsonl`]: rollout('/Users/e2e/workspace/beta', 'gpt-6.3-astra', [now - 28 * H, now - 27 * H, now - 26 * H]),
    'claude-home/projects/-Users-e2e-workspace-alpha/sess-a.jsonl': claudeLine
  }
})
const page = M.page
await M.app.evaluate(
  ({ ipcMain }, { u, days }) => {
    globalThis.__cx = { delay: 0, asked: 0, answered: 0 }
    const put = (ch, fn) => (ipcMain.removeHandler(ch), ipcMain.handle(ch, fn))
    put('agent:engine-usage', async (_e, projectId) => {
      if (projectId !== 'pB') return null
      globalThis.__cx.asked += 1
      await new Promise((r) => setTimeout(r, globalThis.__cx.delay))
      globalThis.__cx.answered += 1
      return { account: 'codex:own', usage: u, at: Date.now() }
    })
    put('agent:engine-daily-usage', async () => days)
  },
  { u: CODEX, days: DAILY }
)
// 在新页面跑起来之前种,不在旧页面里种:旧页面那次探测(答「没登录」)的回包晚到时会把种好的缓存盖掉。
await page.addInitScript(
  ([u, t, cu, ct]) => {
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB']))
    localStorage.setItem('selena:usage', JSON.stringify(u))
    localStorage.setItem('selena:usage-week-trend', JSON.stringify(t))
    localStorage.setItem('selena:engine-usage:codex:own', JSON.stringify({ at: Date.now() - 60_000, usage: cu }))
    localStorage.setItem('selena:engine-usage-trend:codex:own', JSON.stringify(ct))
  },
  [CLAUDE, trend(CLAUDE), CODEX, trend(CODEX)]
)
await page.reload()
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const label = () => page.evaluate(() => document.querySelector('button.usage__pill')?.getAttribute('aria-label') ?? '')
const goto = async (name, re) => {
  await page.locator('.ptabs__tab', { hasText: name }).click()
  await until(async () => re.test(await label()), { label: `${name} 的用量条` })
}
/** 从现在起,把条上出现过的每一种说法都记下来(连一帧的也算)。 */
const watch = () =>
  page.evaluate(() => {
    window.__seen = new Set()
    const note = () => {
      const t = document.querySelector('button.usage__pill')?.getAttribute('aria-label')
      if (t) window.__seen.add(t)
    }
    note()
    window.__mo?.disconnect()
    window.__mo = new MutationObserver(note)
    window.__mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label'] })
  })
const seen = () => page.evaluate(() => [...window.__seen])
const crossed = (all) => all.filter((t) => (/Codex/.test(t) ? /16%|45%/.test(t) : /71%|33%/.test(t)))
const box = () =>
  page.evaluate(() => {
    const e = document.querySelector('.usage__menu')
    const r = e.getBoundingClientRect()
    const has = (s) => !!e.querySelector(s)
    return {
      title: e.querySelector('.usage__menu-title').textContent.trim(),
      rows: [...e.querySelectorAll('.usage__row-label')].map((x) => x.textContent.trim()),
      blocks: { trend: has('.uzd-tr__line'), cols: has('.uzd__cols'), grid: e.querySelectorAll('.uzd__grid > div').length, link: has('.uzd__link') },
      scrolls: e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1,
      size: `${e.scrollWidth}x${e.scrollHeight} / ${e.clientWidth}x${e.clientHeight}`,
      inside: r.left >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1,
      text: e.textContent.replace(/\s+/g, ' ')
    }
  })
const openDetail = async () => {
  await page.click('button.usage__pill')
  await page.click('.usage__detail-toggle')
  await page.waitForSelector('.usage__detail .uzd__link', { timeout: 25_000 })
  await sleep(300)
  return box()
}

let claudeBox
await check('UPE1', 'Claude 项目:条和面板是 Claude 的数', async () => {
  await goto('项目A', /45%/)
  const t = await label()
  ok(/Claude Code/.test(t) && /16%/.test(t), `条上写明引擎和两窗(实测:${t})`)
  claudeBox = await openDetail()
  ok(/^Claude Code 用量/.test(claudeBox.title), `面板标题(实测:${claudeBox.title})`)
  await shot(page, 'usage-pill-engine-claude')
  await page.keyboard.press('Escape')
})

await check('UPE2', '切到 Codex 项目:换成 Codex 的数,中途没有张冠李戴', async () => {
  await watch()
  await goto('项目B', /71%/)
  const t = await label()
  ok(/Codex/.test(t) && /33%/.test(t), `条上是 Codex 的两窗(实测:${t})`)
  const all = await seen()
  ok(all.length >= 2, `确实录到了切换前后(实测 ${all.length} 种)`)
  eq(crossed(all).join(' | '), '', '一个引擎的数挂在另一个引擎名下')
})

let codexBox
await check('UPE3', 'Codex 面板展开:和 Claude 面板同样的几块,不用滚动', async () => {
  codexBox = await openDetail()
  await shot(page, 'usage-pill-engine-codex')
  ok(/^Codex 用量/.test(codexBox.title), `面板标题(实测:${codexBox.title})`)
  eq(JSON.stringify(codexBox.rows), JSON.stringify(claudeBox.rows), '窗口行的名字')
  eq(JSON.stringify(codexBox.blocks), JSON.stringify(claudeBox.blocks), '展开后的几块')
  for (const [n, b] of [['Claude', claudeBox], ['Codex', codexBox]]) ok(!b.scrolls && b.inside, `${n} 面板一屏看全(内容/可视 ${b.size})`)
})

await check('UPE4', 'Codex 的明细来自 ~/.codex 的会话日志', async () => {
  // 种了 3 次请求、每次 2000 输出;没有「你的用法」那块,型号在完整报告里(UPE5)。
  // 每次请求:没命中缓存的输入 60K − 50K = 10K,输出 2K ⇒ 3 次共 36K。
  ok(/新输入 \+ 输出36 K/.test(codexBox.text), `新输入 + 输出是日志里那 3 次请求加起来的(实测:${codexBox.text.slice(0, 600)})`)
  ok(/OpenAI/.test(codexBox.text) && !/Anthropic|Claude/.test(codexBox.text), '说明按 OpenAI 的价目表,不提 Claude')
  ok(/整个账号/.test(codexBox.text), '每天那格写明是整个账号')
})

await check('UPE5', '「完整报告」落在 Codex,能切到 Claude Code', async () => {
  await page.click('.usage__detail .uzd__link')
  await page.waitForSelector('.settings .uzd__rank-row', { timeout: 25_000 })
  const text = () => page.$eval('.settings', (e) => e.textContent.replace(/\s+/g, ' '))
  ok(/gpt-6\.3-astra/i.test(await text()), '先落在 Codex 那一份')
  await shot(page, 'usage-report-codex')
  await page.locator('.settings button', { hasText: /^Claude Code$/ }).first().click()
  await until(async () => /opus/i.test(await text()), { label: 'Claude Code 那一份' })
  ok(!/gpt-6\.3-astra/i.test(await text()), '换过去之后没有 Codex 的行')
  await page.keyboard.press('Escape')
  await page.waitForSelector('.settings', { state: 'detached', timeout: 8_000 })
})

await check('UPE6', '切回 Claude 项目后,Codex 迟到的回答不会盖上来', async () => {
  await goto('项目A', /45%/)
  await M.app.evaluate(() => Object.assign(globalThis.__cx, { delay: 1500, asked: 0, answered: 0 }))
  await page.locator('.ptabs__tab', { hasText: '项目B' }).click()
  await until(() => M.app.evaluate(() => globalThis.__cx.asked > 0), { label: 'Codex 被问到' })
  await goto('项目A', /45%/)
  await watch()
  await until(() => M.app.evaluate(() => globalThis.__cx.answered > 0), { label: 'Codex 迟到的回答' })
  await sleep(300)
  const all = await seen()
  ok(all.length > 0 && all.every((t) => /Claude Code/.test(t)), `一直是 Claude 的(实测:${all.join(' | ')})`)
})

await check('UPE7', '冷启动停在 Codex 项目:能力表到手之前不挂 Claude 的数', async () => {
  await page.locator('.ptabs__tab', { hasText: '项目B' }).click()
  await goto('项目B', /71%/)
  await M.app.evaluate(({ ipcMain }) => {
    // 能力表拖 1.5 秒,把那个空档撑开到看得见。原处理函数还在,只是晚点答。
    const orig = ipcMain._invokeHandlers.get('harness:caps')
    ipcMain.removeHandler('harness:caps')
    ipcMain.handle('harness:caps', async (...a) => (await new Promise((r) => setTimeout(r, 1500)), orig(...a)))
    globalThis.__cx.delay = 0
  })
  await page.addInitScript(() => {
    window.__seen = new Set()
    new MutationObserver(() => {
      const t = document.querySelector('button.usage__pill')?.getAttribute('aria-label')
      if (t) window.__seen.add(t)
      if (document.querySelector('.usage__pill--ph')) window.__seen.add('(占位)')
      if (document.querySelector('.rgift')) window.__seen.add('(礼盒)')
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label'] })
  })
  await page.reload()
  await until(async () => /71%/.test(await label()), { label: 'Codex 的用量条' })
  const all = await seen()
  ok(all.includes('(占位)'), `空档里画的是占位(实测:${all.join(' | ')})`)
  eq(all.filter((t) => t !== '(占位)' && !/^Codex/.test(t)).join(' | '), '', '出现过的、不是 Codex 的东西')
})

await M.app.close()
report()
