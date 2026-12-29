// 待办详情编辑体验优化(2026-09-18)三处改动的真机验证 —— 只是这次改动的一次性核对,
// 不是长期回归覆盖(Ctrl+N/P 的行为已经有 tasks-search.test.tsx 的单测钉住)。
//
// 跑法:node e2e/build-if-stale.mjs && node e2e/task-detail-rework-probe.mjs

import { launchApp, check, group, report, ok, eq } from './harness.mjs'
import { defaultSeed, tasks } from './seeds.mjs'

group('待办详情编辑体验优化 —— 真机核对')

let M = await launchApp({ seed: { ...defaultSeed(), 'tasks.json': tasks() } })
const profile = M.profile

// `goto`/`notesBody` 读的是外层这个 `let M`——R3 会整个关掉重开一份实例(同一个 profile),
// 之后这两个都得落在新的那份上,不能在重开之前就把 `M.page` 的值定死。
const goto = (target) =>
  M.app.evaluate(({ BrowserWindow }, t) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.send('nav:goto', t)
    return true
  }, target)
const notesBody = () => M.page.locator('.tv-note .tv-mdx-body[contenteditable="true"]')

await goto({ kind: 'tasks', taskId: 't-c' })
// 就绪判据用 `.tv-fields-toggle`,不用 `.tv-title-in`:2026-09-18 那次「折叠按钮挪进
// 头一行、标题也折进同一档」之后,标题在收起态下根本不渲染——R3 就是等着重开后仍是
// 收起态,这时 title-in 永远等不到。
await M.page.waitForSelector('.tv-detail .tv-fields-toggle', { timeout: 15_000 })

await check('R1', '默认展开:字段区和折叠按钮都在,按钮文案是「收起」', async () => {
  eq(await M.page.locator('.tv-fields').count(), 1, '.tv-fields 存在')
  const btn = M.page.locator('.tv-fields-toggle')
  eq(await btn.count(), 1, '折叠按钮存在')
  ok((await btn.innerText()).includes('收起'), `按钮文案(实际「${await btn.innerText()}」)`)
})

await check('R2', '点一下收起:字段区消失,编辑器区跟着变高', async () => {
  const noteBefore = await M.page.locator('.tv-note').boundingBox()
  await M.page.locator('.tv-fields-toggle').click()
  await M.page.waitForFunction(() => !document.querySelector('.tv-fields'), undefined, { timeout: 5_000 })
  eq(await M.page.locator('.tv-fields').count(), 0, '.tv-fields 该没了')
  ok((await M.page.locator('.tv-fields-toggle').innerText()).includes('展开'), '按钮文案该换成「展开」')
  const noteAfter = await M.page.locator('.tv-note').boundingBox()
  ok(noteAfter.height > noteBefore.height, `编辑器该变高(前 ${noteBefore.height} → 后 ${noteAfter.height})`)
})

await check('R3', '重开一份指向同一 profile 的实例后,记住的还是「收起」', async () => {
  // localStorage 落在 profile 的 partition 里,**不在** tasks.json —— 真要证明"记住了",
  // 得关了重开一份指向同一个 profile 的窗口(同 dual-instance-tasks-probe.mjs 的路数),
  // 而不是简单 reload(reload 之后 `nav:goto` 那条消息很容易在渲染层监听器重新挂上之前
  // 就发过去,白白丢了,和"记没记住"这件事本身没关系)。
  await M.app.close()
  M = await launchApp({ profile })
  await goto({ kind: 'tasks', taskId: 't-c' })
  await M.page.waitForSelector('.tv-detail .tv-fields-toggle', { timeout: 15_000 })
  eq(await M.page.locator('.tv-fields').count(), 0, '重开后 .tv-fields 仍该是收起的')
  // 复原,免得污染下面几条用例的布局假设
  await M.page.locator('.tv-fields-toggle').click()
  await M.page.waitForFunction(() => document.querySelector('.tv-fields'), undefined, { timeout: 5_000 })
})

await check('R4', '编辑器里 ⌃N 不该把焦点抢去列表、也不该被 preventDefault 挡下', async () => {
  await notesBody().click()
  await M.page.keyboard.type('第一行\n第二行')
  const before = await M.page.evaluate(() => document.activeElement?.className ?? null)
  await M.page.keyboard.press('Control+n')
  const after = await M.page.evaluate(() => document.activeElement?.className ?? null)
  eq(after, before, '焦点(className)按下 ⌃N 前后该是同一个元素')
  ok(
    (await M.page.locator('.tv-card.is-sel .tv-title').first().innerText()).includes('看合同'),
    '选中的待办不该被 ⌃N 切走'
  )
})

await check('R5', '高亮按钮:选中文字点高亮,背景变色;markdown 里落的是 ==文字==', async () => {
  await M.page.evaluate(() => {
    const root = document.querySelector('.tv-note .tv-mdx-body[contenteditable="true"]')
    const sel = window.getSelection()
    sel.removeAllRanges()
    const range = document.createRange()
    range.selectNodeContents(root)
    sel.addRange(range)
  })
  await M.page.locator('[aria-label="Highlight"]').click()
  await M.page.waitForFunction(() => document.querySelector('.tv-mdx-highlight'), undefined, { timeout: 5_000 })
  eq(await M.page.locator('.tv-mdx-highlight').count() > 0, true, '选区该套上 .tv-mdx-highlight')

  await M.page.locator('[aria-label="Source mode"]').click()
  await M.page.waitForSelector('.tv-note textarea, .tv-note .cm-content', { timeout: 5_000 }).catch(() => {})
  const src = await M.page.evaluate(() => document.querySelector('.tv-note')?.innerText ?? '')
  ok(src.includes('=='), `源码模式该看到 ==文字== 语法(实际抓到的文本:${JSON.stringify(src.slice(0, 200))})`)

  await M.page.locator('[aria-label="Rich text"]').click()
  await M.page.waitForSelector('.tv-mdx-highlight', { timeout: 5_000 })
  ok(await M.page.locator('.tv-mdx-highlight').count() > 0, '切回富文本,高亮还在')
})

await check('R6', '顺带补的四个工具栏按钮都渲染出来了', async () => {
  for (const label of ['Strikethrough', 'Superscript', 'Subscript', 'Inline code format']) {
    const n = await M.page.locator(`[aria-label="${label}"]`).count()
    ok(n > 0, `工具栏里有「${label}」(实际 ${n} 个)`)
  }
})

await M.app.close()
report()
