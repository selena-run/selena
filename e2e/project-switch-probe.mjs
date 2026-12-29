// ⌘/ ⌘⇧/ 项目切换器(仿 Cmd+Tab):按住 ⌘ 连敲 `/` 只预览、松开才提交。
//
// 用户原话:「切换项目渲染成本有点高……有点类似 cmd+tab 切换程序的思路」。这条探针钉的是
// 那句话的核心契约 —— **连按 N 次只提交 1 次**,不是 N 次:
//   PS1  按住 ⌘ 敲一下 `/`:HUD 出现,但 pid 还没变(还没提交)
//   PS2  手不松、再敲几下 `/`:HUD 里的高亮跟着挪,pid 全程不变
//   PS3  松开 ⌘:HUD 消失,pid 变成停留的那一项(整个手势只提交这一次)
//   PS4  按住 ⌘ 敲 `/` 后按 Esc:HUD 消失,pid 未变(取消不提交)
//   PS5  (机制锁,仿 shortcut-mods-probe 的 S6,但结论相反)确认 ⌘/ 这条路径**不**
//        preventDefault —— keyUp 两侧都收得到。这是"松开 ⌘ 才提交"能成立的前提:
//        坑①(main/index.ts 头注)是"一旦 preventDefault,keyUp 两侧都收不到",而这条新
//        路径必须绕开那个坑,不然永远等不到提交信号。
//
// HUD 第二版改成"高亮框直接叠在真实标签条上"(project-switch-hud.tsx 头注)——不再自己画
// 一份项目名列表,`hudSelected` 因此读的是 `.projswitch__sr` 那句读屏摘要(「预览切换到 X」),
// 不是某个 `.projswitch__item.is-selected` 节点;PS1/PS2 另外量高亮框自己的矩形是不是真的
// 贴在对应的真实标签上,不是凑巧文字对但位置飘了。
//   PS8  预览中途标题栏别处变宽/变窄(`.ptabs` 居中,会被挤着平移),框要跟着挪过去。
//        起因:e2e 里用量 pill 启动约 2s 后收起(86px → 0),正好撞上 PS2 第三下,整条右移
//        43px,框留在原坐标 —— 修复见 project-switch-hud.tsx 的 useFollowStripMoves。PS8 自己
//        把右侧撑宽造这一下,不靠那个墙钟巧合。
//
// 时序:矩形比对和"HUD 收掉"都是**带截止时间的轮询**,不是睡固定时长采一次。框有 0.12s
// 的 transition,收掉要等目标项目渲染完再淡出 220ms(renderer/project-switch.ts 的
// fadeAfterCommit)—— 睡 300ms 采一次,机器一忙就红在半路上。框真没跟上的话它停在错的
// 地方不会再动,轮询到期照样红,分辨力不受影响。
//
// 注入必须用 sendInputEvent(经过 before-input-event);CDP/Playwright 的按键不经过主进程
// (offline.mjs P7 头注、shortcut-mods-probe.mjs 头注都点过名),没法复现真实的 ⌘ 按住/松开。
//
// 跑法:node e2e/project-switch-probe.mjs

import { launchApp, api, group, check, report, ok, eq, sleep } from './harness.mjs'
import { defaultSeed, projects } from './seeds.mjs'

group('⌘/ ⌘⇧/ 项目切换器 —— 预览再提交')

const P = projects()
const TABS = ['t1'].map((id, i) => ({
  id,
  title: `对话 ${i + 1}`,
  model: '',
  effort: 'medium',
  mode: 'manual',
  projectId: 'pA',
  sessionId: null,
  log: []
}))

  // 这支写死了 mac 键位(⌥M / ⌘… )。非 darwin 上把 defaultKeybindings('darwin') 灌进种子 —— 见 harness 的 macKeys。
const M = await launchApp({
  macKeys: true,
  seed: {
    ...defaultSeed(),
    'projects.json': P.registry,
    'selena-state.json': { version: 1, tabs: TABS, activeTabId: 't1' }
  }
})
await api(M.page, () =>
  localStorage.setItem('selena.openProjects', JSON.stringify(['general', 'pA', 'pB']))
)
await M.page.reload()
await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
await sleep(400)
// 从「日常」起步 —— 标签条顺序是 日常/项目A/项目B(stripOrder:日常固定首位),所以下一个
// 必是 pA、再下一个 pB、再下一个绕回 general。
await M.page.locator('.ptabs__tab--daily').click()
await M.page.waitForSelector('.ptabs__tab--daily.is-active', { timeout: 10_000 })

const cur = () => api(M.page, () => window.api.project.list().then((l) => l.currentProjectId))
const send = (ev) =>
  M.app.evaluate(({ BrowserWindow }, e) => {
    const w = BrowserWindow.getAllWindows()[0]
    w.webContents.sendInputEvent(e)
  }, ev)
// HUD 不再自己画一份项目名列表,选中的是谁只能从读屏摘要「预览切换到 X」里读出来
// (project-switch-hud.tsx 的 `.projswitch__sr`)。
const hudSelected = () =>
  M.page.evaluate(() => {
    const t = document.querySelector('.projswitch__sr')?.textContent?.trim() ?? ''
    return t.startsWith('预览切换到 ') ? t.slice('预览切换到 '.length) : null
  })
const hudCount = () => M.page.locator('.projswitch').count()
// 高亮框是不是真的贴在**预览选中的那个**真实标签上(不是文字对但位置飘了)——不能拿
// `.is-active` 来定位,预览期间 `.is-active` 纹丝不动(还没提交,见 PS1-PS2 的核心契约),
// 只能按 `NAME2ID` 把选中的项目名换回 id,再去标签条里找那个真实节点量矩形。给足够的容差:
// HUD 一侧的宽高来自 style 里的数字,标签一侧来自 getBoundingClientRect,理论上该完全相等,
// 容差只是防同一帧里两次取值之间的 subpixel 抖动。
const NAME2ID = { 日常工作台: 'general', 项目A: 'pA', 项目B: 'pB' }
const closeEnough = (a, b) => Math.abs(a - b) <= 1.5
const hudRectMatchesSelectedTab = async () => {
  const name = await hudSelected()
  const id = NAME2ID[name]
  if (!id) return null
  return M.page.evaluate((pid) => {
    const hud = document.querySelector('.projswitch')
    const tab =
      pid === 'general'
        ? document.querySelector('.ptabs__tab--daily')
        : document.querySelector(`.ptabs [data-flip="${pid}"]`)
    if (!hud || !tab) return null
    const h = hud.getBoundingClientRect()
    const t = tab.getBoundingClientRect()
    return {
      h: { left: h.left, top: h.top, width: h.width, height: h.height },
      t: { left: t.left, top: t.top, width: t.width, height: t.height }
    }
  }, id)
}

/** 轮询到高亮框贴上选中的真实标签(左/上/宽/高都在容差内)或到期,返回最后一次的量值。 */
const settledRect = async (ms = 1000) => {
  const end = Date.now() + ms
  for (;;) {
    const r = await hudRectMatchesSelectedTab()
    const hit =
      r != null &&
      closeEnough(r.h.left, r.t.left) &&
      closeEnough(r.h.top, r.t.top) &&
      closeEnough(r.h.width, r.t.width) &&
      closeEnough(r.h.height, r.t.height)
    if (hit || Date.now() > end) return r
    await sleep(40)
  }
}
/** 轮询到 HUD 从 DOM 里收掉或到期,返回最后一次的个数。 */
const hudGone = async (ms = 2000) => {
  const end = Date.now() + ms
  for (;;) {
    const n = await hudCount()
    if (n === 0 || Date.now() > end) return n
    await sleep(50)
  }
}

const keyDownSlash = (shift = false) =>
  send({ type: 'keyDown', keyCode: '/', code: 'Slash', modifiers: shift ? ['meta', 'shift'] : ['meta'] })
const keyUpSlash = (shift = false) =>
  send({ type: 'keyUp', keyCode: '/', code: 'Slash', modifiers: shift ? ['meta', 'shift'] : ['meta'] })
const keyDownMeta = () => send({ type: 'keyDown', keyCode: 'Meta', modifiers: ['meta'] })
const keyUpMeta = () => send({ type: 'keyUp', keyCode: 'Meta', modifiers: [] })

/** 主进程 / 渲染层各自看到的键盘事件 —— 仿 shortcut-mods-probe 的 watchMain/watchRenderer。 */
const watchMain = () =>
  M.app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    globalThis.__seen = []
    if (globalThis.__off) globalThis.__off()
    const h = (_e, input) => globalThis.__seen.push(`${input.type}:${input.code || input.key}`)
    w.webContents.on('before-input-event', h)
    globalThis.__off = () => w.webContents.off('before-input-event', h)
  })
const watchRenderer = () =>
  api(M.page, () => {
    window.__seen = []
    if (window.__off) window.__off()
    const h = (e) => window.__seen.push(`${e.type}:${e.code}`)
    window.addEventListener('keydown', h, true)
    window.addEventListener('keyup', h, true)
    window.__off = () => {
      window.removeEventListener('keydown', h, true)
      window.removeEventListener('keyup', h, true)
    }
  })

let before = null

await check('PS1', '按住 ⌘ 敲一下 `/`:HUD 出现,选中下一个,但 pid 还没变', async () => {
  before = await cur()
  eq(before, 'general', '起步在日常(前置条件)')
  await keyDownMeta()
  await sleep(200)
  await keyDownSlash()
  await sleep(300)
  eq(await hudCount(), 1, 'HUD 出现了')
  eq(await hudSelected(), '项目A', '选中的是标签条上的下一个')
  eq(await cur(), before, 'pid 还没变 —— 这是预览,不是提交')
  const rects = await settledRect()
  ok(rects != null, '量得到高亮框与「项目A」真实标签,两边都在 DOM 里')
  ok(closeEnough(rects.h.left, rects.t.left) && closeEnough(rects.h.top, rects.t.top), `高亮框叠在真实标签上,不是自己另起一份(实际 ${JSON.stringify(rects)})`)
  ok(closeEnough(rects.h.width, rects.t.width) && closeEnough(rects.h.height, rects.t.height), `高亮框宽高跟真实标签一致(实际 ${JSON.stringify(rects)})`)
  await keyUpSlash()
})

await check('PS2', '手不松、再敲两下 `/`:高亮继续挪,pid 全程不变', async () => {
  await keyDownSlash()
  await sleep(300)
  eq(await hudSelected(), '项目B', '第二下:再往后一个')
  eq(await cur(), before, '第二下之后 pid 仍未变')
  const r2 = await settledRect()
  ok(r2 != null && closeEnough(r2.h.left, r2.t.left), `高亮框跟着挪到了「项目B」的真实标签上(实际 ${JSON.stringify(r2)})`)
  await keyUpSlash()

  await keyDownSlash()
  await sleep(300)
  eq(await hudSelected(), '日常工作台', '第三下:绕回日常(循环,不是卡在末尾)')
  eq(await cur(), before, '第三下之后 pid 仍未变 —— 连按三次,提交次数是 0 次,不是 3 次')
  const r3 = await settledRect()
  ok(r3 != null && closeEnough(r3.h.left, r3.t.left), `高亮框跟着挪回了「日常」的真实标签上(.ptabs__tab--daily)(实际 ${JSON.stringify(r3)})`)
  await keyUpSlash()
})

await check('PS3', '松开 ⌘:HUD 消失,pid 变成停留的那一项(整个手势只提交这一次)', async () => {
  await keyUpMeta()
  eq(await hudGone(), 0, 'HUD 消失了')
  eq(await cur(), 'general', '停在了「日常」——手势最后一次 step 落在的那一项')
})

await check('PS4', '按住 ⌘ 敲 `/` 后按 Esc:HUD 消失,pid 未变(取消不提交)', async () => {
  const pidBefore = await cur()
  await keyDownMeta()
  await sleep(200)
  await keyDownSlash()
  await sleep(300)
  eq(await hudCount(), 1, 'HUD 出现了')
  ok((await hudSelected()) !== null, '选中了某一项')
  await keyUpSlash()
  // Esc 取消同样走 before-input-event(main/index.ts 的 `projectSwitch.active && input.key ===
  // 'Escape'` 分支)—— 必须用 sendInputEvent,page.keyboard.press 是 CDP 合成键,到不了那儿
  // (同本文件头注、shortcut-mods-probe.mjs 头注点过的那条限制)。
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: ['meta'] })
  await sleep(300)
  eq(await hudCount(), 0, 'Esc 之后 HUD 消失')
  eq(await cur(), pidBefore, 'pid 没有变 —— 取消,不是提交')
  await keyUpMeta()
  await sleep(200)
})

await check('PS5', '(机制)⌘/ 这条路径不 preventDefault —— keyUp 两侧都收得到', async () => {
  await watchMain()
  await watchRenderer()
  await keyDownMeta()
  await sleep(200)
  await keyDownSlash()
  await sleep(300)
  await keyUpSlash()
  await keyUpMeta()
  const left = await hudGone()
  const main = await M.app.evaluate(() => globalThis.__seen)
  const renderer = await api(M.page, () => window.__seen)
  ok(
    main.some((s) => s === 'keyUp:MetaLeft' || s === 'keyUp:MetaRight'),
    `主进程该收到 ⌘ 的 keyUp(实际:${main.join(' ')})`
  )
  ok(
    renderer.some((s) => s === 'keyup:MetaLeft' || s === 'keyup:MetaRight'),
    `渲染层同样该收到那记 keyup(实际:${renderer.join(' ') || '(空)'})`
  )
  eq(left, 0, '这次手势也提交/收尾了,不该留着一块 HUD')
})

await check('PS6', '⌘⇧/(反向)接线一致:预览的是上一个,不是下一个', async () => {
  const pidBefore = await cur()
  // PS5 本身是一次完整的"按住→敲一下→松开"手势(为了测 keyUp 是否两侧都收得到),会真的
  // 提交一次:从「日常」按一下 `/` 提交到下一个,即「项目A」。这里从这个真实落点起步,不是
  // 从头假设"没被动过"。
  eq(pidBefore, 'pA', 'PS5 的那次手势已经提交到了项目A(前提条件,不是本条要测的东西)')
  await keyDownMeta()
  await sleep(200)
  await keyDownSlash(true)
  await sleep(300)
  eq(await hudSelected(), '日常工作台', '⇧ 反向:项目A 的上一个是日常(标签条顺序 日常/项目A/项目B)')
  await keyUpSlash(true)
  await keyUpMeta()
  eq(await hudGone(), 0, '松手之后 HUD 收掉了')
  eq(await cur(), 'general', '松手提交到了日常')
})

await check('PS8', '预览中途标题栏右侧变宽,标签条被挤着平移:高亮框跟着挪过去', async () => {
  eq(await cur(), 'general', '起步在日常(PS6 的落点,前置条件)')
  await keyDownMeta()
  await sleep(200)
  await keyDownSlash()
  await sleep(300)
  eq(await hudSelected(), '项目A', '预览到了项目A')
  const r0 = await settledRect()
  ok(r0 != null && closeEnough(r0.h.left, r0.t.left), `撑宽之前框已经贴在项目A 上(实际 ${JSON.stringify(r0)})`)
  // 右侧那一簇撑宽 240px —— 标签条居中,会被挤着左移约一半。先量到它真的挪了(前提),
  // 否则这条绿在"根本没动"上。
  const moved = await M.page.evaluate(async () => {
    const at = () => document.querySelector('.ptabs').getBoundingClientRect().left
    const x0 = at()
    const st = document.createElement('style')
    st.id = '__ps8'
    st.textContent = '.usage-grp{min-width:240px !important}'
    document.head.append(st)
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    return at() - x0
  })
  ok(Math.abs(moved) >= 20, `撑宽之后标签条真的挪了(前提,实际 ${moved.toFixed(1)}px)`)
  const r1 = await settledRect()
  ok(
    r1 != null && closeEnough(r1.h.left, r1.t.left) && closeEnough(r1.h.width, r1.t.width),
    `框跟着挪到了项目A 的新位置(实际 ${JSON.stringify(r1)})`
  )
  await M.page.evaluate(() => document.getElementById('__ps8')?.remove())
  await keyUpSlash()
  await send({ type: 'keyDown', keyCode: 'Escape', code: 'Escape', modifiers: ['meta'] })
  await keyUpMeta()
  eq(await hudGone(), 0, 'Esc 取消后 HUD 收掉')
  eq(await cur(), 'general', '取消,没有提交')
})

await check('PS7', '全程零 CSP 违规、零页面错误', async () => {
  eq(M.cspErrors.length, 0, `CSP 违规${M.cspErrors.length ? `:${M.cspErrors[0]}` : ''}`)
  eq(M.pageErrors.length, 0, `页面错误${M.pageErrors.length ? `:${M.pageErrors[0]}` : ''}`)
})

await M.app.close()
report()
