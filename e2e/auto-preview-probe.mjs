// 「AI 写完网页 → 右侧自动摊开」的专项验收 —— 在**真实应用**里。
//
// 为什么非要真跑(auto-preview.test.ts 那几个单测覆盖不到的四件事):
//   ① 这条路横跨三个进程:主进程推 `agent:event` → 渲染层攒住 → `preview:load-file`
//      → preload → ipcMain → dirForRequest 解项目 → realpath 闸门 → 原生 view 真的
//      loadURL。单测只验了最前面那一步"这条事件算不算"。
//   ② **时机**。change 只挂在 tool 的 start 事件上,那一刻文件还没落盘;整条功能的正确性
//      取决于"攒到 result 才开"。这件事只有把两条事件分开推、中间断言一次才验得到。
//   ③ **不抢**。用户选的行为是"你正看着代码就别把面板夺走,但 tab 要备好"。这是两个进程
//      之间的状态配合(rightMode 不动 + rightTabs 更新),DOM 上要分两次看。
//   ④ 安静失败。工作区外 / 已被删的文件必须什么都不做,而不是留一个空白「预览」tab ——
//      单测里 loadFile 是个 stub,拒绝逻辑真住在主进程的 isAllowedPreviewUrl 里。
//
// 事件是**合成**的(harness 的 pushAgentEvent,主进程本来就是这么推的,渲染层无从分辨),
// 所以整条不花 token、不碰网络。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/auto-preview-probe.mjs

import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { check, eq, group, launchApp, ok, openPreviewTab, pushAgentEvent, report, shot, sleep, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('预览 · AI 写完网页自动摊开')

const P = projects()

function put(rel, body = `<h1>${rel}</h1>`) {
  const p = join(P.dirA, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
  return p
}

const FIRST = put('first.html')
const SECOND = put('sub/second.html')
const LATER = put('later.html')
const COVERAGE = put('coverage/lcov-report/index.html')
// 项目**之外**的一个 html —— 闸门那条的靶子(dirB 是另一个项目的目录)。
const OUTSIDE = join(P.dirB, 'outside.html')
writeFileSync(OUTSIDE, '<b>OUTSIDE</b>\n')

const M = await launchApp({
  seed: {
    ...defaultSeed(),
    'projects.json': { ...P.registry, currentProjectId: 'pA' },
    'selena-state.json': {
      version: 1,
      tabs: [
        { id: 't1', title: '对话 1', model: '', effort: 'medium', mode: 'manual', projectId: 'pA', sessionId: null, log: [] }
      ],
      activeTabId: 't1',
    }
  }
})
const page = M.page
await page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })

if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
// 预览标签**不再默认存在**(c10fccf),这句会顺手造一格空的 —— 理由见 harness 里那段。
await openPreviewTab(page)

const nameCell = () => page.locator('.preview-site__name')
/** 工具条那格的 title = 载入文件的**全**相对路径(掐短之前的)。没载入过就是 null。 */
const loaded = () => nameCell().getAttribute('title')
const siteTabs = () => page.locator('.pane--preview .tabbar .tab[title^="预览"]')

let seq = 0
/** 一次 Write:合成一条 tool start(带 change,和主进程 fileChangeFor 出来的形状一致)。 */
const wrote = (filePath) =>
  pushAgentEvent(M.app, {
    kind: 'tool',
    runId: 't1',
    toolUseId: `tu${(seq += 1)}`,
    tool: 'Write',
    status: 'start',
    label: '写文件…',
    change: { filePath, created: true, hunks: [{ oldText: '', newText: '<h1>x</h1>' }] }
  })
/** 一轮结束。 */
const roundEnd = () => pushAgentEvent(M.app, { kind: 'result', runId: 't1', ok: true, summary: '' })

// ── P1:时机 —— 写完不开,一轮结束才开 ────────────────────────────────────────

await check('AP1', '★ 只写了、这一轮还没完 → 不加载(change 那一刻文件还没落盘)', async () => {
  await wrote(FIRST)
  await sleep(700)
  eq(await loaded(), null, '这一刻工具条那格')
})

await check('AP2', '一轮结束 → 自动载入刚写的那个,不用点任何东西', async () => {
  await roundEnd()
  await sleep(900)
  eq(await loaded(), 'first.html', '载入的文件')
})

await check('AP3', '★ 一轮里写了两个 → 取最后那个(前面的多半是中间产物)', async () => {
  await wrote(FIRST)
  await wrote(SECOND)
  await roundEnd()
  await sleep(900)
  eq(await loaded(), 'sub/second.html', '载入的文件')
})

// ── P2:哪些不该触发 ────────────────────────────────────────────────────────

await check('AP4', '这一轮只改了源码 → 一动不动', async () => {
  await wrote(join(P.dirA, 'src/App.tsx'))
  await roundEnd()
  await sleep(900)
  eq(await loaded(), 'sub/second.html', '仍是上一轮那个')
})

await check('AP5', '覆盖率报告里的 html 不算生成物(它每跑一次测试就整片重写)', async () => {
  await wrote(COVERAGE)
  await roundEnd()
  await sleep(900)
  eq(await loaded(), 'sub/second.html', '仍是上一轮那个')
})

await check('AP6', '★ 工作区之外的 html:安静地什么都不做,也不留一个空白 tab', async () => {
  const before = await siteTabs().count()
  await wrote(OUTSIDE)
  await roundEnd()
  await sleep(900)
  eq(await loaded(), 'sub/second.html', '仍是上一轮那个')
  eq(await siteTabs().count(), before, '「预览」tab 的个数')
})

// ── P3:不抢 —— 你正看着代码时,备好但不夺 ───────────────────────────────────
//
// ⚠️ 断言分两次看,缺一条都验不到位:光看"还在代码 tab"证明不了 tab 备好了,光看"切回去
// 是新的"证明不了它没抢。

await check('AP7', '★ 正在看代码时 AI 写完网页 → 面板不被夺走', async () => {
  await page.locator('.pane--preview .tab--code').click()
  await page.waitForSelector('.pane--preview .tab--code.is-active', { timeout: 5_000 })
  await wrote(LATER)
  await roundEnd()
  await sleep(1200)
  eq(await page.locator('.pane--preview .tab--code.is-active').count(), 1, '代码 tab 仍是激活的')
  eq(await page.locator('.preview-site__toolbar').count(), 0, '预览工具条(没被切过去就不该在)')
})

await check('AP8', '★ 但 tab 已经备好了 —— 自己切回去,就是刚写的那个', async () => {
  await page.locator('.pane--preview .tabbar .tab[title^="预览"]').click()
  await page.waitForSelector('.preview-site__toolbar', { timeout: 5_000 })
  await sleep(400)
  eq(await loaded(), 'later.html', '载入的文件')
})

// 排版留个底(DOM 层的工具条那一格)。原生预览视图拍不到 —— 见 preview-htmlpick-probe 的 P3。
await shot(page, 'auto-preview')

// 关掉 app 再收尾:少了这一句 node 进程会挂在那儿不退(playwright 还连着 Electron),
// 从外面看像"跑挂了",而其实断言早就跑完了。
await M.app.close()
report()
