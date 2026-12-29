// 被 MIN_THINK_MS 往后压的 thinking-stop 只封**它自己**那个思考节点(2026-11-07,复盘 B11)。
//
// App.tsx 的 onEvent 把 thinking-stop 压到「思考中」至少亮满 800ms 才投递。思考块很短、紧跟
// 的工具又很快时,压着的那条 stop 会晚于**下一个请求**的 thinking-start 才进 reducer;原先
// reducer 封的是"最后一个还开着的思考节点" —— 于是下一个请求刚开的「思考中…」被提前写成
// 「思考了 1 秒」,它真正的思考块一来又另起一个点(同一个请求两个思考节点)。
//
// reducer 那层的各种交错在 chat-log.test.ts「延后的 thinking-stop 认身份」里;这支验的是
// **App.tsx 那条接线**:戳是不是在事件到达时、压延迟之前盖上的 —— 单测里是测试自己调
// thinkStamper,接线漏了它照样全绿。
//
// 事件从主进程合成(harness 的 pushAgentEvent,和真 SDK 走同一条 agent:event 通道),零模型调用。
//
// ── 为什么不用固定 sleep 等那条压着的 stop ─────────────────────────────────────
// 修好之后,压着的 stop 落地时屏幕上**什么都不变**(它对不上号,不做事)—— 没有一个正向信号可等,
// 第一版只能 `sleep(1300)` 再读:机器一忙,定时器晚到,读到的是"stop 还没落地"那一刻(假绿或假红
// 都有可能)。现在换成两步,只靠**先后**不靠时长:
//   ① 栅栏:在渲染层排一个定时器,到点时刻不早于那条 stop 的到点时刻、排得又比它晚。同一条定时器
//      队列按(到点时刻, 先后)出队,所以栅栏响的时候 stop 一定已经交给了 intake(进了 FIFO 队列)。
//   ② 哨兵:随后从主进程推一条**不封口、看得见**的事件(标题)。它走同一条 onEvent → intake →
//      FIFO,排在那条 stop 后面;哨兵上了屏,stop 就已经进过 reducer 并提交了。
// 另加一道前提闸:B 的 start 必须在压着的 stop 放出来**之前**就进了队列 —— 不然这一轮压根没造出
// B11 那一格(修没修都绿)。机器太忙、7 条事件没在窗口里送完时它会红,并说清楚是前提不成立。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/think-stop-delay-probe.mjs
//      (无头机器上:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/think-stop-delay-probe.mjs)

import './xvfb.mjs' // ⚠️ 必须第一个 import
import { readFileSync } from 'fs'
import { check, eq, group, launchApp, ok, pushAgentEvent, report, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

// 压住 stop 的时长从 App.tsx 现读,不在这儿抄一个 800:抄的那份和产品分家时(比如调成 1200),
// 栅栏会在压着的 stop 放出来**之前**开门,修没修读到的都是 [false,true] —— 静默假绿。
// 读不到就当场停(还没起应用,不留摊子),别拿猜的数跑。
const MIN_THINK_MS = Number(
  /const MIN_THINK_MS = (\d+)/.exec(readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8'))?.[1]
)
if (!(MIN_THINK_MS > 0)) {
  console.error('App.tsx 里找不到 `const MIN_THINK_MS = <数>` —— 改名或挪走了就同步这支探针的读法,别猜一个数。')
  process.exit(1)
}

group('延后的 thinking-stop 认身份')

const { app, page } = await launchApp({ seed: defaultSeed() })
await page.waitForSelector('.tabbar .tab', { timeout: 15_000 })

/** 第一条标签的 id(= runId),见 bgtask-tab-probe 同一句。 */
const TAB = await page.evaluate(() => document.querySelector('.tabbar .tab')?.dataset.flip ?? '')
if (!TAB) {
  console.error('拿不到标签 id —— 种子里一条对话都没有,后面全是假绿,直接停。')
  await Promise.race([app.close(), sleep(8000)])
  process.exit(1)
}
const push = (ev) => pushAgentEvent(app, { runId: TAB, ...ev })
/** 时间线上的思考节点:每个是不是还在「思考中」(按屏幕先后)。 */
const thinking = () =>
  page.evaluate(() => [...document.querySelectorAll('.chat__row.tl--thinking')].map((el) => el.classList.contains('is-running')))
/** 这条标签此刻显示的标题(哨兵就写在这儿)。 */
const tabTitle = () =>
  page.evaluate((tid) => document.querySelector(`.tabbar .tab[data-flip="${CSS.escape(tid)}"]`)?.getAttribute('aria-label') ?? null, TAB)
/** 推一条哨兵并等它上屏 —— 之后读到的屏幕,已经包含排在它前面的每一条事件。 */
async function sentinel(title) {
  await push({ kind: 'title', title })
  await until(async () => (await tabTitle()) === title, { label: `哨兵「${title}」上屏` })
}

// 渲染层自己的到达时刻(App 的 thinkStartRef 用的也是渲染层 Date.now)。只记、不改事件;这个
// 监听排在 App 那个后面,同一次派发里拿到的是同一条事件。
await page.evaluate((tid) => {
  window.__tsArrive = []
  window.__tsOff = window.api.agent.onEvent((ev) => {
    if (ev.runId === tid) window.__tsArrive.push({ kind: ev.kind, at: Date.now() })
  })
}, TAB)
/** A 的真思考块 start(App 从这一刻起算压多久)、B 的 requesting start,各自几时到的渲染层。 */
const arrivals = () =>
  page.evaluate(() => {
    const rec = window.__tsArrive
    const stopAt = rec.findIndex((e) => e.kind === 'thinking-stop')
    return {
      aStart: rec.slice(0, stopAt).filter((e) => e.kind === 'thinking-start').at(-1)?.at ?? null,
      bStart: stopAt < 0 ? null : (rec.slice(stopAt + 1).find((e) => e.kind === 'thinking-start')?.at ?? null)
    }
  })

await check('TS1', '★ 请求 A 的 stop 被压到请求 B 的 start 之后 ⇒ B 仍在「思考中」,B 的思考块来了也不另起一个点', async () => {
  await push({ kind: 'busy', busy: true })
  // 请求 A:requesting 那条 start + 真思考块那条 start + 一段思考 + stop(这条会被压住)。
  await push({ kind: 'thinking-start' })
  await push({ kind: 'thinking-start' })
  await push({ kind: 'thinking-delta', text: '读一下配置' })
  await push({ kind: 'thinking-stop' })
  // 紧跟一次很快的工具调用,然后请求 B 的 requesting start —— 都要赶在压着的 stop 放出来之前。
  await push({ kind: 'tool', status: 'start', toolUseId: 'tu-ts1', tool: 'Read', label: '读文件' })
  await push({ kind: 'tool', status: 'done', toolUseId: 'tu-ts1', tool: 'Read', label: '读文件' })
  await push({ kind: 'thinking-start' })
  await until(async () => (await thinking()).length === 2, { label: '两个思考节点都画出来' })

  const { aStart, bStart } = await arrivals()
  // 每趟都打出来:哪天它红在前提闸上,先看这个数这几趟是怎么涨上去的。
  console.log(`  \x1b[2mB 的 start 晚 A 的真思考块 start ${bStart - aStart}ms 到渲染层(窗口 ${MIN_THINK_MS}ms)\x1b[0m`)
  ok(aStart != null && bStart != null, `前提:渲染层记到了 A 的 start 与 B 的 start(${aStart} / ${bStart})`)
  // 留 50ms 余量:App 的 Date.now 和这里的同属一次派发,但可能差 1ms 的进位。
  ok(
    bStart - aStart < MIN_THINK_MS - 50,
    `前提:B 的 start 在压着的 stop 放出来之前就进了队列(B 晚 A ${bStart - aStart}ms 到,要 < ${MIN_THINK_MS - 50}ms)` +
      ' —— 不成立说明此刻机器太忙、事件没在窗口里送完,这一轮没造出 B11 那一格,不是回归'
  )

  // ① 栅栏 + ② 哨兵(见文件头):之后读到的屏幕一定已经吃进了那条压着的 stop。
  await page.evaluate(({ at, ms }) => new Promise((done) => setTimeout(done, Math.max(0, at + ms - Date.now()) + 5)), { at: aStart, ms: MIN_THINK_MS })
  await sentinel('哨兵一')
  eq(await thinking(), [false, true], 'A 封着、B 仍在「思考中」(没被 A 的 stop 提前封掉)')

  // B 的真思考块开始:并进 B 那个还开着的节点。
  await push({ kind: 'thinking-start' })
  await sentinel('哨兵二')
  eq(await thinking(), [false, true], '仍然只有两个思考节点(B 没有长出第二个点)')

  // B 自己的 stop 照常封口(它也被压着,这里有正向信号可等)。
  await push({ kind: 'thinking-stop' })
  await until(async () => JSON.stringify(await thinking()) === '[false,false]', { label: 'B 被它自己的 stop 封上' })
  eq(await thinking(), [false, false], 'B 被它自己的 stop 封上')
  await push({ kind: 'busy', busy: false })
})

await page.evaluate(() => window.__tsOff?.())
await report()
await Promise.race([app.close(), sleep(8000)])
