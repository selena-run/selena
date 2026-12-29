// ⌘⇧T 还原关掉的对话时**顶不顶掉那个空标签**(2026-11-07,复盘 B13)。
//
// 关掉项目里最后一条时 closeTab 会补一个空标签;⌘⇧T 还原时把它原地换掉,免得一来一回多出
// 一条没人要的空对话。原先判"空"只看草稿的**字**(`draftsRef.get(id)?.input`),于是只贴了
// 一张图(或只上传了附件 / 只 @ 了文件)的空标签被当成空的顶掉,图随输入区一起没了。
//
// 判据本身的五种草稿在 src/renderer/src/blank-tab.test.ts 里逐格钉着;这里验的是真 App 里
// 那条链:输入区每次渲染把草稿写回 draftsRef → restoreClosedAt 读它 → 顶掉 / 追加。
//
//   RB1 对照:真空着的空标签仍然被顶掉(别把"永远不顶"当成修好了)
//   RB2 ★ 只贴了图 ⇒ 不顶掉;还原的那条追加在旁边;切回去图还在
//   RB3 对照:只打了字 ⇒ 不顶掉(原本就对的那一格)
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/reopen-blank-draft-probe.mjs
//      (无头机器上:SELENA_E2E_XVFB=1 xvfb-run -a node e2e/reopen-blank-draft-probe.mjs)

import './xvfb.mjs' // ⚠️ 必须第一个 import
import { check, eq, group, launchApp, ok, report, sleep, until } from './harness.mjs'
import { defaultSeed } from './seeds.mjs'

group('⌘⇧T 还原时的空标签')

// macKeys:⌘⇧T 这条键位只在 mac 键位方案里有;发键走 sendInputEvent(见 probe-two-key-paths)。
const M = await launchApp({ seed: defaultSeed(), macKeys: true })
const page = M.page
await page.waitForSelector('.tabbar .tab', { timeout: 15_000 })
await sleep(500)

const send = (ev) => M.app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.sendInputEvent(e), ev)
const reopen = async () => {
  await send({ type: 'keyDown', keyCode: 'T', code: 'KeyT', modifiers: ['meta', 'shift'] })
  await send({ type: 'keyUp', keyCode: 'T', code: 'KeyT', modifiers: ['meta', 'shift'] })
}
/** 对话标签条上的标签 id,按屏幕上的先后。 */
const tabIds = () => page.evaluate(() => [...document.querySelectorAll('.tabbar .tab')].map((t) => t.dataset.flip))
/** 当前那份输入区里的缩略图张数(输入区每个会话一份,先按 data-active 筛;没有当前那份回 -1)。 */
const activeThumbs = () =>
  page.evaluate(() => {
    const f = document.querySelector('.pane__footer[data-active="true"]')
    return f ? f.querySelectorAll('.composer__thumb').length : -1
  })
/** 把当前项目里的标签全关掉 —— 最后一条关掉时 closeTab 会补一个新的空标签,返回它的 id。 */
async function closeAllToBlank() {
  const before = await tabIds()
  for (const id of before) {
    await page.evaluate((tid) => {
      document.querySelector(`.tabbar .tab[data-flip="${CSS.escape(tid)}"] .tab__close`)?.click()
    }, id)
    await sleep(300)
  }
  await until(async () => {
    const now = await tabIds()
    return now.length === 1 && !before.includes(now[0])
  }, { label: '只剩一个新补的空标签' })
  return (await tabIds())[0]
}

await check('RB1', '对照:真空着的空标签 ⇒ 被还原的那条原地顶掉', async () => {
  const closed = (await tabIds())[0]
  const blank = await closeAllToBlank()
  await reopen()
  await until(async () => (await tabIds()).includes(closed), { label: '还原回来' })
  await sleep(300)
  eq(await tabIds(), [closed], '只剩还原回来的那条 —— 空标签被顶掉了')
  ok(!(await tabIds()).includes(blank), `空标签 ${blank} 不在了`)
})

await check('RB2', '★ 空标签里只贴了一张图(没打字)⇒ 不顶掉,还原的那条追加在旁边,图还在', async () => {
  const closed = (await tabIds())[0]
  const blank = await closeAllToBlank()
  const r = await page.evaluate(async () => {
    const ta = document.querySelector('textarea.chat__input[data-active="true"]')
    if (!ta) return { err: 'no active textarea' }
    ta.focus()
    const c = document.createElement('canvas')
    c.width = 64
    c.height = 64
    c.getContext('2d').fillRect(0, 0, 64, 64)
    const blob = await new Promise((done) => c.toBlob(done, 'image/png'))
    const dt = new DataTransfer()
    dt.items.add(new File([blob], 'paste.png', { type: 'image/png' }))
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    ta.dispatchEvent(ev)
    return { value: ta.value }
  })
  eq(r.err, undefined, '找得到输入框')
  await until(async () => (await activeThumbs()) > 0, { label: '缩略图出现' })
  eq(r.value, '', '前提:一个字都没打')
  // 不必另等草稿写回:Composer 是在**渲染函数体里**写 draftsRef 的(chat-views.tsx),缩略图
  // 上了屏那次渲染就已经写进去了。
  await reopen()
  await until(async () => (await tabIds()).includes(closed), { label: '还原回来' })
  await sleep(300)
  eq(await tabIds(), [blank, closed], '空标签还在,还原的那条追加在它后面')
  // 切回那个空标签:图得还在(输入区按 draftsRef 重新挂出来)。
  await page.evaluate((tid) => {
    document.querySelector(`.tabbar .tab[data-flip="${CSS.escape(tid)}"]`)?.click()
  }, blank)
  // 等的是「当前标签换成了空标签」本身。✗ 原先等 `activeThumbs() >= 0` —— 还原回来那条的输入区
  //   也是 0 张,切换还没提交就已经成立,随后那段固定 sleep 一旦不够就会读到别人的输入区(假红)。
  //   标签条的 is-active 和输入区的 data-active 出自同一个 activeId、同一次提交。
  await until(
    async () =>
      (await page.evaluate(() => document.querySelector('.tabbar[aria-label="对话标签"] .tab.is-active')?.dataset.flip ?? null)) === blank,
    { label: '切回空标签' }
  )
  eq(await activeThumbs(), 1, '那张图还在')
})

await check('RB3', '对照:空标签里只打了字 ⇒ 不顶掉', async () => {
  const closed = (await tabIds()).at(-1)
  const blank = await closeAllToBlank()
  await page.locator('textarea.chat__input[data-active="true"]').fill('我在空标签里打的字')
  await sleep(300)
  await reopen()
  await until(async () => (await tabIds()).includes(closed), { label: '还原回来' })
  await sleep(300)
  eq(await tabIds(), [blank, closed], '空标签还在,还原的那条追加在它后面')
})

await report()
await Promise.race([M.app.close(), sleep(8000)])
