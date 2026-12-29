// 现场复现:「点『回到最新』会差一点不到底」(2026-12-24 用户报,截图里长会话正在跑,点完按钮还亮着,
// 末尾那张 Bash 卡只露出一行)。
//
// 形状:长会话过了虚拟化阈值 → 往上翻 → 这期间末尾又进来一批卡片(挂在窗口外,没量过真高,
// 前缀和里按 80px 估)→ 点「回到最新」。末尾那批在这一刻才第一次挂进 DOM,内容总高在接下来
// 几帧里连着变。每一枪都用**新推的一批**:末尾那几行量过一次之后,同一批就再也触发不了。
//
// 根因:scroll 事件比写 scrollTop 晚一帧派发,这中间内容又长高 ≥48px,App.tsx 的 `onLogScroll`
// 就把"内容长了"当成"人翻上去了",解除吸底。J-2 是真流式(修复前 8 枪约中 2 枪),J-3 把那段长高
// 钉死在事件派发之前(修复前必红;它顺带踩出第二条路:换窗口时总高先缩后长,scrollTop 被浏览器
// 夹下来)。J-4 / J-5 守反面:人真往上翻时必须放手。
// `PROBE_ONLY=J-1,J-3` 只跑点名的几条,可以分几个进程并行。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/chat-jumplatest-probe.mjs
import { launchApp, api, group, check, report, ok, until, sleep, pushAgentEvent } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('回到最新 —— 点一下就得真到底')

const ROUNDS = Number(process.env.PROBE_ROUNDS || 8)
const ONLY = process.env.PROBE_ONLY?.split(',')
const want = (id) => !ONLY || ONLY.includes(id)
const BODY = Number(process.env.PROBE_BODY || 1200)
const CMD = Array.from({ length: 14 }, (_, i) => `grep -n "pattern-${i}" some/long/path/file-${i}.md | cut -c1-300;`).join('\n')
const OUT = Array.from({ length: 40 }, (_, i) => `${i}: 输出的第 ${i} 行,交代这一步查到了什么`).join('\n')
const log = [{ id: 1, kind: 'user', text: '第1问:很长的一轮。' }]
for (let b = 0; b < BODY; b++) {
  const id = b + 2
  log.push(
    b % 3 === 0
      ? { id, kind: 'tool', toolUseId: `tu-${b}`, tool: 'Bash', label: 'Bash', argSummary: `第 ${b} 次`, detail: CMD, output: OUT, done: true }
      : { id, kind: 'assistant', text: `第${b}段说明,交代这一步做了什么。` }
  )
}
const TAB = 'huge'
const { app, page } = await launchApp({
  seed: {
    ...defaultSeed(),
    'selena-state.json': {
      version: 1,
      tabs: [{ id: TAB, title: '长会话', model: '', effort: 'medium', mode: 'manual', projectId: 'general', sessionId: null, log }],
      activeTabId: TAB
    }
  }
})

const gap = () =>
  api(page, () => {
    const el = document.querySelector('.chat__body')
    return {
      gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
      sh: el.scrollHeight,
      shown: document.querySelector('.jumplatest')?.classList.contains('is-shown') ?? false,
      rows: document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row').length
    }
  })
await until(async () => (await gap()).rows > 0, { timeout: 30_000, label: '长会话挂出来' })
await sleep(1500)

let seq = 0
const pushBatch = async (n) => {
  for (let i = 0; i < n; i++) {
    const k = ++seq
    await pushAgentEvent(app, { kind: 'assistant-text', runId: TAB, text: `新的第 ${k} 段。\n\n接着往下查。` })
    const base = { kind: 'tool', runId: TAB, toolUseId: `new-${k}`, tool: 'Bash' }
    await pushAgentEvent(app, { ...base, status: 'start', label: 'Bash', argSummary: `新 ${k}`, detail: CMD })
    await pushAgentEvent(app, { ...base, status: 'done', label: 'Bash', output: OUT })
  }
}

/** 滚到离底 `up` 像素处(走真滚轮,和人往上翻同一条路)。 */
const wheelUp = async (up) => {
  const b = await page.locator('.chat__body').boundingBox()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  for (let done = 0; done < up; done += 600) {
    await page.mouse.wheel(0, -600)
    await sleep(20)
  }
  await sleep(250)
}

/** 点按钮,逐帧记:离底多少、总高、以及当帧派发的 scroll 事件看到的离底值。 */
const clickAndTrace = async () => {
  await api(page, () => {
    const el = document.querySelector('.chat__body')
    const t = (window.__tr = [])
    const g = () => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)
    const t0 = performance.now()
    const at = () => Math.round(performance.now() - t0)
    if (window.__onS) el.removeEventListener('scroll', window.__onS)
    window.__onS = () => t.push(`scroll@${at()}:${g()}`)
    el.addEventListener('scroll', window.__onS)
    let last = ''
    const f = () => {
      const s = `${g()}/${el.scrollHeight}`
      if (s !== last) t.push(`f@${at()}:${(last = s)}`)
      if (at() < 700) requestAnimationFrame(f)
    }
    f()
  })
  await page.locator('.jumplatest').click()
  await sleep(750)
  return { ...(await gap()), trace: await api(page, () => window.__tr) }
}

for (const [id, name, live] of [
  ['J-1', '★ 翻上去期间末尾进来一批新卡片,点一下就到底', false],
  ['J-2', '★ 点完那一刻还在往外流字 / 出卡片,也要一直跟在底上', true]
]) {
  if (!want(id)) continue
  await check(id, name, async () => {
    const bad = []
    for (let r = 0; r < ROUNDS; r++) {
      await wheelUp(3000)
      await pushAgentEvent(app, { kind: 'busy', runId: TAB, busy: true })
      await pushBatch(6)
      await sleep(200)
      const before = await gap()
      ok(before.shown && before.gap > 1000, `前置:第 ${r + 1} 枪点之前确实离底(${before.gap}px,按钮${before.shown ? '亮' : '没亮'})`)
      const feeding = live ? (async () => { for (let i = 0; i < 5; i++) { await pushBatch(1); await sleep(60) } })() : null
      const res = await clickAndTrace()
      await feeding
      await sleep(300)
      const end = await gap()
      console.log(`  \x1b[2m第 ${r + 1} 枪:点前离底 ${before.gap},点后 ${end.gap}px,按钮${end.shown ? '还亮着' : '灭'}\n     ${res.trace.slice(0, 24).join(' ')}\x1b[0m`)
      if (end.gap > 2 || end.shown) bad.push(`第 ${r + 1} 枪差 ${end.gap}px`)
      // 归位,别让上一枪的失败态影响下一枪的前置
      await api(page, () => { const el = document.querySelector('.chat__body'); el.scrollTop = el.scrollHeight })
      await sleep(200)
    }
    ok(bad.length === 0, `${ROUNDS} 枪都到底(没到的:${bad.join(';') || '无'})`)
  })
}

const toEnd = async () => {
  await api(page, () => { const el = document.querySelector('.chat__body'); el.scrollTop = el.scrollHeight })
  await sleep(400)
}

if (want('J-3')) await check('J-3', '★ 滚动事件派发之前内容又长了 200px:不能当成人翻上去了', async () => {
  await toEnd()
  await wheelUp(3000)
  ok((await gap()).shown, '前置:翻上去之后按钮亮着')
  // window 捕获阶段早于 React 挂在容器上的那个 onScroll。
  await api(page, () => {
    window.addEventListener('scroll', () => {
      const rows = document.querySelectorAll('.chat__log[data-focus-region="chat"] .chat__row')
      rows[rows.length - 1].style.paddingBottom = '200px'
      const el = document.querySelector('.chat__body')
      window.__seen = el.scrollHeight - el.scrollTop - el.clientHeight
    }, { capture: true, once: true })
  })
  await page.locator('.jumplatest').click()
  await sleep(700)
  const seen = await api(page, () => window.__seen)
  ok(seen >= 48, `前置:事件派发时离底确实过了 48px(${seen})`)
  const end = await gap()
  ok(end.gap <= 2 && !end.shown, `到底了(离底 ${end.gap}px,按钮${end.shown ? '还亮着' : '灭'})`)
})

if (want('J-4')) await check('J-4', '★ 她正在输出时人往上翻:必须放手,不拽回去', async () => {
  await toEnd()
  let on = true
  const feeding = (async () => { while (on) { await pushBatch(1); await sleep(60) } })()
  await sleep(400)
  await wheelUp(1200)
  const a = await gap()
  await sleep(600)
  const b = await gap()
  on = false
  await feeding
  ok(a.gap > 600 && a.shown, `翻上去了(离底 ${a.gap}px,按钮${a.shown ? '亮' : '没亮'})`)
  ok(b.gap >= a.gap && b.shown, `没被拽回底部(${a.gap} → ${b.gap}px)`)
})

if (want('J-5')) await check('J-5', '★ 从底上一小格一小格往上滚:照样滚得走', async () => {
  await toEnd()
  const start = await gap()
  const b = await page.locator('.chat__body').boundingBox()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  for (let i = 0; i < 40; i++) {
    await page.mouse.wheel(0, -20)
    await sleep(25)
  }
  await sleep(600) // 等过"手离开"的那道门槛,再看有没有被拽回去
  const end = await gap()
  ok(start.gap <= 2, `前置:从底上起步(${start.gap}px)`)
  ok(end.gap > 500 && end.shown, `滚了 800px,停在离底 ${end.gap}px,按钮${end.shown ? '亮' : '没亮'}`)
})

await app.close()
report()
