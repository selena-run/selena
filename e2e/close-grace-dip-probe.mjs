// ─────────────────────────────────────────────────────────────────────────────
// 关掉一条**正在输出**的对话,到底还给不给宽限期 —— 守的是 2026-10-21 那次事故。
// ─────────────────────────────────────────────────────────────────────────────
//
// 事故长这样:一条正在思考/输出的对话,点 × 之后**当场就没了** —— 没有浮条、没有撤销,
// session 连同它的后台活一起死。
//
// 病根不在宽限期本身(那套一直在),在**判据**:`needsCloseGrace` 原先只认 `running`,
// 而 `running` 是喂输入框的电平,它**刻意宁可误清** —— 一轮中途至少三条路会把它打成 false
// (SDK 的 `session_state_changed: idle`、自动压缩的 `compact_result`、关项目那次兜底),
// 靠"下一条产出事件把它抬回来"自愈(chat-log 的 `applyEvent`)。误清的那一瞬间,正好就是
// 人看着「思考中…」伸手去关的那一瞬间。
//
// 单测(close-grace.test.ts / chat-log.test.ts)验的是判据和盖章逻辑;这里验的是**整条链路
// 在真 Electron 里真的走通了**:事件进来 → 标签真的变成"看着闲着的" → 点 × → 浮条真的出来。
//
// ── 为什么必须有 D1 那个对照组 ────────────────────────────────────────────────
// 只有"正在跑 ⇒ 有浮条"这一条的话,把 `needsCloseGrace` 改成 `return true` 也全绿,而那是个
// 更坏的产品(每关一条闲对话都要白等 8 秒、每次都弹一条浮条)。所以**先**验"真闲着的关掉
// 不该有浮条",再验"电平塌陷的关掉必须有"。两条一起才有分辨力。
//
// 跑法:`SELENA_E2E_XVFB=1 xvfb-run -a node e2e/close-grace-dip-probe.mjs`

import { check, eq, group, launchApp, ok, report, pushAgentEvent, shot, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const { app, page } = await launchApp({ seed: defaultSeed() })
await page.waitForSelector('.tabbar .tab', { timeout: 15_000 })

/** 当前条上第一枚标签的 id(= runId)。`data-flip` 就是它,见 chat-views 的 TabBar。 */
const firstTabId = () => page.evaluate(() => document.querySelector('.tabbar .tab')?.dataset.flip ?? '')

/**
 * 这枚标签左边那个状态位在不在。
 *
 * `.tab__fav` 整个盒子只在"要人回答 / running / 后台有活"时才渲染(chat-views:200),所以
 * **它不在 = 这条标签在人眼里就是一条闲着的对话**。靶子就靠这一条自证:没有它,"电平塌陷"
 * 这个前提是我嘴上说的,不是量出来的。
 */
const favGone = (id) =>
  page.evaluate((v) => !document.querySelector(`[data-flip="${CSS.escape(v)}"] .tab__fav`), id)

/** 浮条此刻在不在。 */
const undoShown = () => page.locator('.tabundo').count().then((n) => n > 0)

const closeTab = (id) => page.locator(`[data-flip="${id}"] .tab__close`).click()

// ── D1 对照组:真闲着的,关掉就该当场没,别打扰人 ────────────────────────────
group('对照组:真结束的对话关掉不该有浮条')

await check('D1', '★★ busy→产出→result→busy:false(真结束)⇒ 关掉**没有**浮条', async () => {
  const id = await firstTabId()
  ok(id, '拿不到标签 id —— 后面全是假绿')
  await pushAgentEvent(app, { kind: 'busy', runId: id, busy: true })
  await pushAgentEvent(app, { kind: 'assistant-delta', runId: id, text: '答完了。' })
  // `result` 是「这一轮真结束」唯一权威的信号 —— 它会把那枚"她还在产出"的时刻清掉。
  await pushAgentEvent(app, { kind: 'result', runId: id, ok: true, summary: 'done' })
  await pushAgentEvent(app, { kind: 'busy', runId: id, busy: false })
  await sleep(200)
  ok(await favGone(id), '真结束之后标签上还挂着状态位 —— 靶子不对')

  await closeTab(id)
  await sleep(1200) // 浮条是同一帧 setState 出来的;给足时间,出来了就一定采得到
  eq(await undoShown(), false, '真闲着的对话关掉之后浮条的有无')
})

// ── D2 回归本体:电平被误清,但她还在产出 ────────────────────────────────────
group('回归:一轮中间电平被误清,关掉仍然要欠一刀')

await check('D2', '★★★ busy→思考中→busy:false(没有 reason 的 idle)⇒ 关掉**必须**有浮条', async () => {
  const id = await firstTabId()
  ok(id, '拿不到标签 id')
  await pushAgentEvent(app, { kind: 'busy', runId: id, busy: true })
  await pushAgentEvent(app, { kind: 'thinking-delta', runId: id, text: '让我想想…' })
  // ★ 事故现场:SDK 的 session_state_changed:idle 在**一轮中间**清掉电平,没有 reason 可打。
  //   她其实还在跑 —— 下一条产出事件会把电平抬回来,但那是几秒之后的事。
  await pushAgentEvent(app, { kind: 'busy', runId: id, busy: false })
  await sleep(200)
  // 靶子自证:此刻标签在人眼里和一条闲对话**一模一样**,这正是人会随手关掉它的原因。
  ok(await favGone(id), '电平没被清掉 —— 这一轮根本没复现事故,D2 绿了也不算数')

  await closeTab(id)
  await page.waitForSelector('.tabundo', { timeout: 3_000 })
  const text = await page.evaluate(() => document.querySelector('.tabundo__text')?.textContent ?? '')
  ok(text.includes('正在跑'), `浮条文案没说清牺牲了什么:「${text}」`)
  await shot(page, 'close-grace-dip-undo')
})

await app.close()
process.exit(report() ? 0 : 1)
