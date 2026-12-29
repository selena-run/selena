// 🔔 通知中心:角标只数「还要你处理的」+ 面板顶上不许有说不出理由的空白 —— **零 token**。
//
// 为什么要单独一个探针,而不是塞进 offline 套件:这两件事的地面真相都在**渲染层的几何与
// 状态**上,而 offline 套件里现成的那条(用例 31)只问"到点通知有几条、是不是秘书口吻",
// 对下面两件事完全不敏感:
//   ① 角标数的是 `badgeCount`(未读且 warn 以上),不是"所有未读"。曾经铃铛数全部未读、
//      dock 数 warn 以上 —— 两套规则,于是每结束一轮对话铃铛就 +1,常年挂两位数,真出事
//      那一条淹在里面。这里种 4 条(2 条「任务完成」info + 2 条 warn)直接读角标上的数字。
//   ② 「我看过了」≠「我办完了」:打开面板只清掉纯记账的那些,还挂在「需要你关注」里的
//      (带 src 且仍在列表里)保持未读、继续亮着,并在行内标一枚「待处理」。
//   ③ 面板标题下面到第一条通知之间的空白 —— 用户截图圈出来的就是它(原来那里有一行只装
//      一个右对齐按钮的空行)。用 `getBoundingClientRect` 量,别靠肉眼。
//
// 种子:一场 6 分钟后开始的会 ⇒ 「需要你关注」里必有 `meeting:<taskId>`(会议提前量默认
// 5 分钟…… 用 6 分钟这个值是 G9 组验过的:必落在任何提前量内)。带这个 src 的那条通知
// 就是"还没办掉"的那条;另一条 warn(飞书没读到)没有 src,代表"看过就算清掉"。
import { rmSync } from 'node:fs'
import { launchApp, check, group, report, ok, eq, butlerPage } from './harness.mjs'
import { defaultSeed, meetingTask, tasks } from './seeds.mjs'

group('🔔 角标只数要你处理的 + 面板顶上不留空白(NB1-NB4)')

const MEETING_SRC = 'meeting:imp:acme-calendar:e2e-1'
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString()

/** 持久化状态里只放通知 —— 其余字段缺了由 main 的 coerce 补默认值(那条路本身有单测)。 */
const state = {
  version: 1,
  notifications: [
    { id: 'n1', ts: ago(1), title: '会议快开始了:架构评审', body: '助理提醒你一声。', read: false, level: 'warn', src: MEETING_SRC },
    { id: 'n2', ts: ago(2), title: '飞书没读到', body: '飞书还没授权(或者过期了)。', read: false, level: 'warn' },
    { id: 'n3', ts: ago(3), title: '任务完成', body: '做个网站 · 本轮已完成', read: false, level: 'info' },
    { id: 'n4', ts: ago(4), title: '预览出错', body: '网站预览出现错误', read: false, level: 'info' }
  ]
}

const A = await launchApp({
  seed: { ...defaultSeed(), 'tasks.json': tasks({ tasks: [meetingTask(6)] }), 'selena-state.json': state }
})

const badge = async () => {
  const el = A.page.locator('.titlebar__butler .titlebar__badge-dot')
  return (await el.count()) === 0 ? 0 : Number((await el.first().innerText()).trim())
}

await check('NB1', '角标只数 warn:2 条 info(任务完成/预览出错)一个都不算', async () => {
  await A.page.waitForSelector('.titlebar__butler', { timeout: 20_000 })
  eq(await badge(), 2, '铃铛角标')
})

await check('NB2', '打开面板:记账类清掉,还没办掉的那条继续亮着(看过 ≠ 办完)', async () => {
  await A.page.locator('[aria-label="通知"]').click()
  await A.page.waitForSelector('.butler__list--notices', { timeout: 5_000 })
  // 「需要你关注」要等注意力那一跳把会议算进来(冷启动 5s 静默补算,同 G9a 给足 45s)——
  // 列表还没到的话 markSeen 眼里这条就没有"还挂着"的凭据,会被当成记账清掉。
  await A.page.waitForSelector('.butler__notice-pending', { timeout: 45_000 })
  const pending = await A.page.locator('.butler__notice-pending').count()
  eq(pending, 1, '标「待处理」的条数')
  const row = A.page.locator('.butler__notice').filter({ hasText: '架构评审' })
  ok((await row.count()) === 1, '带 src 的那条还在列表里')
  eq(await badge(), 1, '打开面板后的角标(只剩没办掉的那条)')
})

await check('NB3', '标题下面没有空白带:第一条通知紧跟分隔线(≤ 一层内边距)', async () => {
  const gap = await A.page.evaluate(() => {
    const head = document.querySelector('.settings__head')
    const first = document.querySelector('.butler__list--notices .butler__notice')
    if (!head || !first) return null
    return Math.round(first.getBoundingClientRect().top - head.getBoundingClientRect().bottom)
  })
  ok(gap !== null, '面板里应有标题与第一条通知')
  // 正文的内边距是 18px;原来那一行(空行 + 右对齐按钮)会让这个数变成 50 以上。
  ok(gap <= 24, `标题到第一条通知的空白应 ≤24px(实际 ${gap}px)`)
  // 「全部清空」必须还在(它被挪进了标题行,不是被删了)。
  const inHead = await A.page.locator('.settings__head-actions button', { hasText: '全部清空' }).count()
  eq(inHead, 1, '标题行里的「全部清空」')
})

await check('NB4', '把那场会「知道了」→ 它从列表消失,对应通知自动从角标里扣掉', async () => {
  // 通知面板是模态的,先关掉再去右侧抽屉点「知道了」。
  // Stage 3e 起秘书面板活在自己的 WebContentsView 里,`.butler-drawer`/`.butler__attn-row`
  // 不在主窗口这份文档里了,要用 butlerPage() 找出她的那份文档才能点到内容。
  await A.page.locator('.settings__x').first().click()
  const bp = await butlerPage(A.app)
  await bp.waitForSelector('.butler__attn-row', { timeout: 45_000 })
  await bp.locator('.butler__attn-row', { hasText: '架构评审' }).locator('button', { hasText: '知道了' }).first().click()
  await A.page.waitForFunction(
    () => {
      const el = document.querySelector('.titlebar__butler .titlebar__badge-dot')
      return el === null || el.textContent.trim() === '0'
    },
    undefined,
    { timeout: 15_000 }
  )
  eq(await badge(), 0, '办掉之后的角标')
})

await A.app.close()
rmSync(A.profile, { recursive: true, force: true })
report()
