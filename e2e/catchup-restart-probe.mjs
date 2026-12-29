// 重启之后,桌面上看得见「上次窗口关着时手机上聊的那些」—— 零 token。
//
// 2026-12-10 修的那件事:关窗 → 手机上聊 → 重启电脑 → 开窗,桌面只剩关窗前的旧内容;手机新开的
// 那段对话在桌面上是一片空白(上下文接得上,缺的是显示)。修法是 main 把冷底稿之后的主对话事件
// 落盘(`tab-journal.json`,见 src/main/tab-journal.ts),开窗补齐时回放,且等 hydrate 落地之后
// 才落(见 renderer/src/catch-up.ts 的 landBacklog)。
//
// 这支钉的是单测摸不到的那段**接线**:真 main 读盘 → 真 IPC → App.tsx → 真 reducer → 屏幕上的字,
// 外加「落过一次盘日志就清空」。直接种一份「上一个进程留下的」日志,等价于重启那一刻的盘面。
//
// ⚠️ 它**不**钉 landBacklog 那道「等 hydrate」的闸:实测把闸拆掉这里照样 8/8(今天 hydrate 的回包
//    碰巧总是先到,见 catch-up.ts)。那道闸的分辨力在 renderer/src/catch-up.test.ts 里。
//
// 跑法:node e2e/build-if-stale.mjs && SELENA_E2E_XVFB=1 xvfb-run -a node e2e/catchup-restart-probe.mjs
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, api, check, group, report, ok, eq, sleep } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

const COLD_Q = '冷底稿里的问题-7f3a'
const COLD_A = '冷底稿里的回答-7f3a'
const PHONE_Q = '关窗后手机上问的-7f3a'
const PHONE_A = '关窗后她在手机上答的-7f3a'
const STUB_Q = '手机新开那段的问题-7f3a'
const STUB_A = '手机新开那段的回答-7f3a'

const state = (activeTabId) => ({
  version: 1,
  theme: 'dark',
  allowLocationWeather: false,
  uiMode: 'expert',
  activeTabId,
  tabs: [
    {
      id: 't1',
      title: '桌面那条',
      projectId: 'general',
      model: '',
      effort: 'high',
      mode: 'edit',
      sessionId: 's-t1',
      log: [
        { id: 1, kind: 'user', text: COLD_Q },
        { id: 2, kind: 'assistant', text: COLD_A }
      ]
    }
  ]
})

const journal = {
  version: 1,
  truncated: false,
  events: [
    { kind: 'busy', runId: 't1', busy: true },
    { kind: 'user', runId: 't1', text: PHONE_Q },
    { kind: 'assistant-text', runId: 't1', text: PHONE_A },
    { kind: 'busy', runId: 't1', busy: false },
    { kind: 'busy', runId: 'tab-r-7f3a', busy: true },
    { kind: 'user', runId: 'tab-r-7f3a', text: STUB_Q },
    { kind: 'assistant-text', runId: 'tab-r-7f3a', text: STUB_A }
    // ← tab-r-7f3a 死在半路(没有 busy:false):读回来时 main 替它补一条收工
  ]
}

const stubs = [{ id: 'tab-r-7f3a', projectId: 'general', createdAt: new Date().toISOString(), sessionId: 's-r', title: '手机新开的' }]

const chatText = (page) => api(page, () => document.querySelector('.chat__body')?.innerText ?? '')
const count = (hay, needle) => hay.split(needle).length - 1

async function waitText(page, needle, ms = 15_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if ((await chatText(page)).includes(needle)) return true
    await sleep(200)
  }
  return false
}

group('A · 桌面已有的那条:冷底稿之后接上关窗时聊的')
{
  const C = await launchApp({
    seed: { ...defaultSeed(), 'selena-state.json': state('t1'), 'tab-journal.json': journal, 'remote-tabs.json': stubs }
  })
  const page = C.page
  await page.waitForSelector('.chat__body', { timeout: 20_000 })
  const coldSeen = await waitText(page, COLD_Q)
  await waitText(page, PHONE_A, 5_000)
  const text = await chatText(page)

  await check('CR1', '对照:冷底稿那段画出来了(选择器是对的)', () => ok(coldSeen && text.includes(COLD_A), text.slice(0, 300)))
  await check('CR2', '关窗时手机上那一问一答出现了', () => ok(text.includes(PHONE_Q) && text.includes(PHONE_A), text.slice(0, 600)))
  await check('CR3', '顺序:冷底稿在前,补回来的接在后面', () => ok(text.indexOf(COLD_A) < text.indexOf(PHONE_Q) && text.indexOf(PHONE_Q) < text.indexOf(PHONE_A)))
  await check('CR4', '每句只出现一次(applyEvent 不幂等,补两遍就是画两遍)', () =>
    eq([count(text, COLD_Q), count(text, PHONE_Q), count(text, PHONE_A)], [1, 1, 1])
  )
  // 落过一次盘,冷底稿就追上了 ⇒ 日志清空;否则下次重启又补一遍
  await sleep(1500)
  const path = join(C.profile, 'tab-journal.json')
  const disk = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
  await check('CR5', '落盘之后 tab-journal.json 清空了', () => eq(disk?.events?.length, 0))
  await C.app.close()
}

group('B · 手机新开、还没认领过的那段:不再是一片空白')
{
  const C = await launchApp({
    seed: { ...defaultSeed(), 'selena-state.json': state('t1'), 'tab-journal.json': journal, 'remote-tabs.json': stubs }
  })
  const page = C.page
  await page.waitForSelector('.chat__body', { timeout: 20_000 })
  await waitText(page, COLD_Q)
  // ⚠️ 不能靠种 `activeTabId` 直接选中它:main 的 loadState 只认 `tabs[]` 里有的 id(存根是 hydrate
  //    时才并进来的),种了也会被校回 null。点标签条上那一枚。
  const stubTab = page.locator('.tabbar [role="tab"][aria-label="手机新开的"]')
  await check('CR6a', '存根认领成了一枚标签(标题是手机上生成的那个)', async () => eq(await stubTab.count(), 1))
  await stubTab.click()
  await waitText(page, STUB_A)
  const text = await chatText(page)
  await check('CR6', '认领来的存根上画出了那一问一答', () => ok(text.includes(STUB_Q) && text.includes(STUB_A), text.slice(0, 600)))
  await check('CR7', '没串台:桌面那条的内容不在这儿', () => ok(!text.includes(PHONE_Q) && !text.includes(COLD_Q)))
  // 「死在半路那一路被补了 busy:false、不挂着转圈」不在这儿钉:没有稳定的 DOM 标记可采,猜一个
  // 选择器只会恒绿。那条由 catch-up.test.ts(main 补收工)+ chat-log.test.ts(reducer 收掉)钉。
  await C.app.close()
}

report()
