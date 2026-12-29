// 「方案被误关掉之后还能不能点回来」的专项验收 —— 在**真实应用**里。
//
// 起因是一个真实的死局:ExitPlanMode 的方案摊在右侧那个「方案」标签里,而正文当时就存在
// 那个标签对象上。× 掉标签 = 正文一起没了,可 SDK 那一端还卡在等这一答 —— 屏幕上既没有
// 卡片也没有标签,那一轮再也点不动,只能中断。现在正文挂在会话上(`tab.plan`),标签只是
// 一个视图,于是有两条回去的路:输入框上那条提示条、时间线里那张「查看执行方案」。
//
// 顺带钉住同一族的第二个坑:右面板的默认档是**代码**(rightSelOf),方案到了只把
// `activeRightId` 指过去 —— 面板还显示着代码,方案等于没露面。这里的选择是「备好但不夺」
// (同 auto-preview 的 AP7/AP8),由提示条来说"有东西在等你"。
//
// 为什么非要真跑(单测覆盖不到的):`planWaiting` 取决于**三处 DOM 状态的配合** —— 右侧
// 标签条、右面板此刻显示的是代码/待办还是预览、以及输入框上那条提示;任何一处渲染顺序或
// CSS 变了,逻辑再对也照样点不回来。
//
// 权限请求是**合成**的(harness 的 pushPermission,主进程本来就是这么推的),所以整条不花
// token、不碰网络。⚠️ 合成的这条在主进程没有 pending,「批准」点下去只是把这边收掉。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/plan-reopen-probe.mjs

import { check, eq, group, launchApp, ok, pushAgentEvent, pushPermission, report, shot, sleep, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('方案 · 关掉之后点得回来')

const P = projects()

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'plan', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

const FIRST_MD = '# 我打算这么做\n\n1. 先看一眼 App.tsx\n2. 再改样式\n'
const SECOND_MD = '# 改过的方案\n\n1. 只改样式,不动 App.tsx\n'

let planSeq = 0
const sendPlan = (markdown) =>
  pushPermission(M.app, {
    runId: 't1',
    requestId: `perm-plan-${(planSeq += 1)}`,
    tool: 'ExitPlanMode',
    title: '查看执行方案',
    summary: 'AI 已经规划好接下来的步骤,确认后就开始动手。',
    danger: 'normal',
    technical: markdown,
    allowAlways: false
  })

const planView = () => page.locator('.planview')
const planDoc = () => page.locator('.planview__doc')
const peek = () => page.locator('.planpeek')
const docTab = () => page.locator('.pane--preview .tabbar .tab[title^="方案"]')
const approveBtn = () => page.locator('.planview__actions .btn:not(.btn--ghost)')

// 右面板收着的话先展开(标题栏那颗)—— 后面几条都在数标签条里的东西。
if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
await page.waitForSelector('.pane--preview .tabbar', { timeout: 10_000 })

// ── P1:方案到了,而你正看着代码 ─────────────────────────────────────────────

await check('PR1', '★ 右面板停在「代码」上时方案到了 → 不夺面板,但标签备好、提示条出现', async () => {
  await page.locator('.pane--preview .tab--code').click()
  await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 5_000 })
  await sendPlan(FIRST_MD)
  await sleep(600)
  eq(await page.locator('.pane--preview .tab--code.is-active').count(), 1, '代码标签仍是激活的')
  eq(await docTab().count(), 1, '「方案」标签个数(备好了)')
  eq(await peek().count(), 1, '提示条')
})

await check('PR2', '点提示条 → 从代码面板直接摊开方案正文', async () => {
  await peek().click()
  await page.waitForSelector('.planview__doc', { timeout: 10_000 })
  ok((await planDoc().innerText()).includes('我打算这么做'), '方案正文里有标题这一行')
  eq(await page.locator('.pane--preview .tab--code.is-active').count(), 0, '代码标签(已经不是激活的)')
  eq(await peek().count(), 0, '提示条(方案就在眼前时该收起)')
})

// ── P2:误关 —— 这次修的就是这里 ─────────────────────────────────────────────

await check('PR3', '★ × 掉「方案」标签 → 正文没丢,提示条把它顶回来', async () => {
  await docTab().locator('.tab__close').click()
  await sleep(400)
  eq(await docTab().count(), 0, '「方案」标签个数(确实关掉了)')
  eq(await planView().count(), 0, '方案正文(视图确实没了)')
  eq(await peek().count(), 1, '提示条')
})

await check('PR4', '★ 点提示条 → 方案原样回来,批准/调整都还在', async () => {
  await peek().click()
  await page.waitForSelector('.planview__doc', { timeout: 10_000 })
  ok((await planDoc().innerText()).includes('再改样式'), '正文和关掉之前是同一份')
  eq(await approveBtn().count(), 1, '「批准方案」按钮')
  eq(await peek().count(), 0, '提示条')
})

// ── P3:决定之后就不该再催 ───────────────────────────────────────────────────

await check('PR5', '批准之后:方案标记为已批准,再关掉它也不会再弹提示条', async () => {
  await approveBtn().click()
  await sleep(500)
  const doc = docTab()
  ok((await doc.count()) === 1, '批准后「方案」标签仍在(只是跳回了预览)')
  await doc.click()
  await page.waitForSelector('.planview__decided', { timeout: 5_000 })
  await doc.locator('.tab__close').click()
  await sleep(400)
  eq(await peek().count(), 0, '提示条(已经决定过了,不该再催)')
})

// ── P4:调整后的新方案 —— 一份新的到了照样摊得开(既有行为,回归用)───────────

await check('PR6', '再来一份新方案 → 覆盖旧的那份,标签重新摊开、按钮回来', async () => {
  await sendPlan(SECOND_MD)
  await page.waitForSelector('.planview__doc', { timeout: 10_000 })
  ok((await planDoc().innerText()).includes('只改样式'), '正文是新那份')
  eq(await docTab().count(), 1, '「方案」标签个数(仍只有一个)')
  eq(await approveBtn().count(), 1, '「批准方案」按钮(新的一份又要决定了)')
})

// ── P5:第二条回去的路 —— 时间线里那张「查看执行方案」 ────────────────────────
//
// ExitPlanMode 本来就会在时间线上留一行(agent-translate 没有把它压掉),它是唯一一个
// 「在原来的位置」点回去的锚 —— 决定过的方案关掉之后,只剩它。

await check('PR7', '★ 时间线里那张「查看执行方案」→ 点它把方案摊回右侧', async () => {
  await pushAgentEvent(M.app, {
    kind: 'tool',
    runId: 't1',
    toolUseId: 'tu-plan-1',
    tool: 'ExitPlanMode',
    status: 'start',
    label: '查看执行方案'
  })
  const link = page.locator('.toolitem button[title="在右侧重新打开这份方案"]')
  await link.waitFor({ timeout: 10_000 })
  // 先把方案标签关掉,证明它是"重新建一个",不是"刚好还开着"。
  await docTab().locator('.tab__close').click()
  await sleep(300)
  eq(await docTab().count(), 0, '「方案」标签(先关掉)')
  await link.click()
  await page.waitForSelector('.planview__doc', { timeout: 10_000 })
  ok((await planDoc().innerText()).includes('只改样式'), '摊开的是会话里最近那份方案')
})

await shot(page, 'plan-reopen')

await M.app.close()
report()
